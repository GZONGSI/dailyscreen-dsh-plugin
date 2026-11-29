"""本机多连接 Core 服务：一条数据目录只运行一个实例，Web 与 Desktop 各自连入。

传输形态是 `127.0.0.1` 上的动态端口 + JSONL 帧（一行一帧，大小上限沿用
protocol.MAX_FRAME_BYTES）。每条连接先 `hello` 核对凭据、协议、实例和实际
数据目录；业务请求进入有界队列，由一个分发循环调用现有 Core Interface。
握手、收发与心跳在连接线程里独立推进，长查询不会让连接失联。

生命周期（见 docs/architecture/shared-core.md）：

- 只有最后一条连接也断开并经过空闲等待后，才停止领取新的定时任务、明确拒收
  新业务，再给已受理请求留出结算时间；
- 空闲等待期间重连仍回到同一实例；
- 进入最终关闭后，新连接收到 `core-closing`，由宿主等旧进程释放 OS 锁后启动继任实例；
- 收尾时停止监听、只清理本实例的连接记录、保留有界诊断日志，最后才释放锁（由 __main__ 负责）。
"""

from __future__ import annotations

import json
import os
import queue
import secrets
import socket
import sys
import threading
import time
from pathlib import Path
from typing import Any

from . import endpoint, protocol
from .core import Core
from .dispatch import Dispatcher
from .transport import ProtocolError, decode_frame, encode_frame

RUNNING = "running"
DRAINING = "draining"


def _now_monotonic() -> float:
    return time.monotonic()


class _ConnectionWriter:
    """一条连接的有界出站队列 + 独立写线程：慢客户端不阻塞业务分发。"""

    def __init__(self, sock: socket.socket, *, max_frames: int) -> None:
        self._socket = sock
        self._queue: queue.Queue[bytes | None] = queue.Queue(maxsize=max_frames)
        self._thread = threading.Thread(target=self._run, name="dailyscreen-core-writer", daemon=True)
        self._closed = False

    def start(self) -> None:
        self._thread.start()

    def offer(self, payload: bytes) -> bool:
        """入队一帧；出站队列已满时返回 False（调用方应按故障连接收尾）。"""
        try:
            self._queue.put_nowait(payload)
        except queue.Full:
            return False
        return True

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self._queue.put_nowait(None)
        except queue.Full:
            pass

    def _run(self) -> None:
        while True:
            payload = self._queue.get()
            if payload is None:
                return
            try:
                self._socket.sendall(payload)
            except OSError:
                return


class _Connection:
    """一条已接受的本机连接；握手成功后才登记到服务。"""

    def __init__(self, server: "CoreServer", sock: socket.socket, address: tuple[str, int]) -> None:
        self.server = server
        self._socket = sock
        self.address = address
        self._reader = sock.makefile("rb")
        self._writer = _ConnectionWriter(sock, max_frames=server.connection_queue + 8)
        self._closed = False
        self._close_lock = threading.Lock()
        self._registered = False
        self.pending = 0
        self.client: dict[str, Any] = {}
        self.connection_id: str | None = None
        self.profile_key: str | None = None
        self.host_key: str | None = None
        self.label: str | None = None
        self.resumed = False
        #: 同一 Profile 的新连接接续了本连接的身份：本 socket 不再负责断开结算。
        self._superseded = False
        self._read_thread = threading.Thread(target=self._read_loop, name="dailyscreen-core-conn", daemon=True)

    # --- 线程 ---

    def start(self) -> None:
        self._writer.start()
        self._read_thread.start()

    def _read_loop(self) -> None:
        try:
            self._socket.settimeout(self.server.handshake_seconds)
            hello = self._read_frame(handshake=True)
            if hello is None:
                return
            if not self._handshake(hello):
                return
            self._socket.settimeout(self.server.connection_idle_seconds)
            while not self._closed:
                frame = self._read_frame()
                if frame is None:
                    return
                if not self._handle(frame):
                    return
        except (ProtocolError, OSError, ValueError) as error:
            self.server._log(f"连接 {self._peer()} 断开：{error}")
        finally:
            self.close()

    def _read_frame(self, *, handshake: bool = False) -> dict[str, Any] | None:
        try:
            raw = self._reader.readline(protocol.MAX_FRAME_BYTES + 2)
        except (socket.timeout, TimeoutError):
            if handshake:
                self._reject(protocol.ERR_HANDSHAKE_TIMEOUT, "连接建立后没有在期限内发送 hello")
            else:
                self.server._log(f"连接 {self._peer()} 心跳超时，按断开收尾")
            return None
        if not raw:
            return None
        if len(raw) > protocol.MAX_FRAME_BYTES:
            self._reject(protocol.ERR_PROTOCOL, "帧超过单帧上限（疑似缺少换行或帧过大）")
            return None
        try:
            return decode_frame(raw)
        except ProtocolError as error:
            self._reject(protocol.ERR_PROTOCOL, str(error))
            return None

    # --- 握手与请求 ---

    def _handshake(self, frame: dict[str, Any]) -> bool:
        if frame.get("method") != protocol.HELLO_METHOD:
            self._reject(protocol.ERR_HANDSHAKE_TIMEOUT, "第一条帧必须是 hello")
            return False
        protocol_value = frame.get("protocol")
        if protocol_value != protocol.PROTOCOL_VERSION:
            self._reject(
                protocol.ERR_PROTOCOL_MISMATCH,
                f"Core 协议版本 {protocol.PROTOCOL_VERSION} 与调用方的 {protocol_value!r} 不相交",
            )
            return False
        token = frame.get("token")
        if not isinstance(token, str) or not secrets.compare_digest(token, self.server.token):
            self._reject(protocol.ERR_INVALID_TOKEN, "连接凭据与当前 Core 实例不匹配；请重新读取数据目录的连接记录")
            return False
        requested_dir = frame.get("dataDir")
        if not isinstance(requested_dir, str) or not endpoint.same_data_dir(requested_dir, self.server.data_dir):
            self._reject(protocol.ERR_DIR_MISMATCH, "连接记录与请求方指向的数据目录不是同一实际路径")
            return False
        expected = frame.get("instanceId")
        if isinstance(expected, str) and expected != "" and expected != self.server.instance_id:
            self._reject(protocol.ERR_INSTANCE_MISMATCH, f"数据目录当前实例是 {self.server.instance_id}，不是 {expected}")
            return False
        client = frame.get("client")
        self.client = client if isinstance(client, dict) else {}
        rejection = self.server._register(self)
        if rejection is not None:
            code, message = rejection
            self._reject(code, message)
            return False
        rejection = self._bind_identity()
        if rejection is not None:
            self._reject(*rejection)
            return False
        self._send(self.server._ready_frame(self))
        self.server._log(
            f"连接 {self._peer()} 已握手（{self.client.get('kind', 'unknown')}，pid {self.client.get('pid', '?')}，"
            f"profile {self.label or '未知'}）"
        )
        return True

    def _bind_identity(self) -> tuple[str, str] | None:
        """解析宿主声明的 Profile 与可恢复连接身份；返回需拒绝握手的原因。"""
        self.host_key = _client_text(self.client.get("hostKey"))
        self.profile_key = _client_text(self.client.get("profileKey"))
        self.label = _client_text(self.client.get("label"))
        resume = self.client.get("resume")
        if self.profile_key is None and not isinstance(resume, dict):
            # 旧宿主/维护探针没有 Profile：不创建协作连接身份，业务仍可正常转发。
            self.connection_id = None
            self.resumed = False
            return None
        try:
            # 身份登记与旧 socket 关闭必须原子看待：若允许旧连接在新 socket
            # 登记前先触发断线结算，新连接会刚接回身份就被标记为断线。
            with self.server._lock:
                try:
                    opened = self.server.core.open_host_connection(self.client)
                except Exception as error:  # 连接身份是协作增强，多数失败仍要能继续业务
                    code = getattr(error, "code", None)
                    if code == protocol.ERR_CONNECTION_IN_USE:
                        # 同一 Profile 已有活跃/宽限期内的连接：明确拒绝新身份，让宿主稍后重试。
                        return (str(code), str(error))
                    self.server._log(f"连接身份登记失败：{type(error).__name__}: {error}")
                    opened = None
                if isinstance(opened, dict):
                    self.connection_id = opened.get("connectionId")
                    self.resumed = bool(opened.get("resumed"))
                    if self.connection_id is not None:
                        # 先登记新 socket，再关闭旧 socket：旧连接的关闭路径必须能看到
                        # 同一身份仍有活跃承载者，不能把新连接提前结算掉。
                        self.server._register_identity(self)
                        self.server._log(
                            f"连接 {self._peer()} 协作身份 {self.connection_id}"
                            f"（profile {self.profile_key or '无'}，resumed={self.resumed}）"
                        )
                        if opened.get("superseded") is True:
                            self.server._supersede_identity(self.connection_id, self)
                else:
                    self.connection_id = None
                    self.resumed = False
        finally:
            if self.connection_id is not None:
                # 等待期间可能有旧连接关闭并推迟了结算；登记完成后重试一次。
                self.server._maybe_close_identity(self.connection_id)
        return None

    def context(self) -> dict[str, Any] | None:
        """交给业务分发的宿主上下文；没有身份时不伪造。"""
        if self.connection_id is None and self.profile_key is None and self.host_key is None:
            return None
        return {
            "connectionId": self.connection_id,
            "hostKey": self.host_key,
            "profileKey": self.profile_key,
            "label": self.label,
        }

    def _handle(self, frame: dict[str, Any]) -> bool:
        """处理一帧；返回 False 表示停止读取这条连接。"""
        method = frame.get("method")
        transport_id = frame.get("id")
        if method == protocol.PING_METHOD:
            self._send(
                {
                    "id": transport_id,
                    "ok": True,
                    "result": {
                        "pong": True,
                        "instanceId": self.server.instance_id,
                        "connections": self.server.connection_count(),
                        "queueDepth": self.server.pending_total(),
                        "state": self.server.state,
                        "uptimeMs": self.server.uptime_ms(),
                    },
                }
            )
            return True
        if method == protocol.SHUTDOWN_METHOD:
            self._send({"id": transport_id, "ok": True, "result": {"stopped": True}})
            self.server.request_shutdown("客户端请求关闭")
            return False
        self.server.submit(self, frame)
        return True

    # --- 发送与收尾 ---

    def _send(self, frame: dict[str, Any]) -> None:
        payload = encode_frame(frame)
        if len(payload) > protocol.MAX_FRAME_BYTES:
            payload = encode_frame(
                {
                    "id": frame.get("id", ""),
                    "ok": False,
                    "error": {
                        "code": protocol.ERR_RESPONSE_TOO_LARGE,
                        "message": "这次结果超过单帧上限；请缩小分页或换更小的范围重试",
                    },
                }
            )
        if not self._writer.offer(payload):
            self.server._log(f"连接 {self._peer()} 出站队列已满，按故障连接收尾")
            self.close()

    def _reject(self, code: str, message: str) -> None:
        """握手阶段直接阻塞写一帧错误再关：此时还没有业务写线程在跑。"""
        payload = encode_frame(
            {
                "type": protocol.STARTUP_ERROR_TYPE,
                "protocol": protocol.PROTOCOL_VERSION,
                "error": {"code": code, "message": message},
            }
        )
        try:
            self._socket.sendall(payload)
        except OSError:
            pass
        self.close()

    def close(self) -> None:
        # 读、写、分发三个线程都可能触发收尾；只允许一个线程真正执行清理，
        # 否则连接计数会被重复扣减，误判成「最后一端已离开」而提前收尾。
        # 每条连接（包括握手被拒或首帧畸形的）都必须从服务记录里移除；登记计数
        # 只在 _drop 中按是否登记过归还，避免未登记的连接永久留在 _connections。
        with self._close_lock:
            if self._closed:
                return
            self._closed = True
            self._writer.close()
            try:
                self._socket.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                self._socket.close()
            except OSError:
                pass
            self.server._drop(self)

    def _peer(self) -> str:
        return f"{self.address[0]}:{self.address[1]}"


class CoreServer:
    """一个数据目录上的 Core 服务；实例生命周期与进程相同。"""

    def __init__(
        self,
        core: Core,
        data_dir: Path,
        *,
        run_version: str = "",
        instance_id: str | None = None,
        token: str | None = None,
        log: endpoint.DiagnosticsLog | None = None,
        idle_seconds: float = protocol.DEFAULT_IDLE_SECONDS,
        settle_seconds: float = protocol.DEFAULT_SETTLE_SECONDS,
        handshake_seconds: float = protocol.DEFAULT_HANDSHAKE_SECONDS,
        connection_idle_seconds: float = protocol.DEFAULT_CONNECTION_IDLE_SECONDS,
        connection_queue: int = protocol.DEFAULT_CONNECTION_QUEUE,
        total_queue: int = protocol.DEFAULT_TOTAL_QUEUE,
        max_connections: int = protocol.DEFAULT_MAX_CONNECTIONS,
    ) -> None:
        self.core = core
        self.data_dir = Path(data_dir)
        self.run_version = run_version
        self.instance_id = instance_id or endpoint.new_instance_id()
        self.token = token or endpoint.new_token()
        self.idle_seconds = idle_seconds
        self.settle_seconds = settle_seconds
        self.handshake_seconds = handshake_seconds
        self.connection_idle_seconds = connection_idle_seconds
        self.connection_queue = connection_queue
        self.total_queue = total_queue
        self.max_connections = max_connections
        self.state = RUNNING
        self.port: int | None = None

        self._log_sink = log or endpoint.DiagnosticsLog(self.data_dir)
        self._dispatcher = Dispatcher(core, log=self._log, hello_result=self._ready_frame)
        self._listener: socket.socket | None = None
        self._connections: dict[int, _Connection] = {}
        #: 同一协作连接身份当前仍存在的 socket；全部关闭且队列清空后才通知 Core。
        self._identity_connections: dict[str, set[_Connection]] = {}
        self._lock = threading.RLock()
        self._settle = threading.Condition(self._lock)
        #: 从进入 DRAINING 起算的单一结算截止时刻；最终清理复用同一期限，
        #: 不能在第一轮到期后又重新等一个完整期限（两轮会超过宿主的冷启动等待）。
        self._settle_deadline: float | None = None
        self._registered = 0
        self._pending_total = 0
        self._queue: queue.Queue[tuple[_Connection, dict[str, Any]] | None] = queue.Queue()
        self._dispatch_thread = threading.Thread(target=self._dispatch_loop, name="dailyscreen-core-dispatch", daemon=True)
        self._monitor_thread = threading.Thread(target=self._monitor_loop, name="dailyscreen-core-lifecycle", daemon=True)
        self._drain_thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._started = _now_monotonic()
        self._last_change = _now_monotonic()
        self._exit_code = 0
        self._closed = False

    # --- 启动 ---

    def prepare(self) -> None:
        """绑定回环动态端口并发布连接记录；失败时由 __main__ 写启动失败记录。"""
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind(("127.0.0.1", 0))
        listener.listen(self.max_connections)
        listener.settimeout(0.25)
        self._listener = listener
        address = listener.getsockname()
        self.port = int(address[1])
        record = {
            "kind": "dailyscreen-core",
            "protocol": protocol.PROTOCOL_VERSION,
            "instanceId": self.instance_id,
            "dataDir": endpoint.canonical_data_dir(self.data_dir),
            "host": "127.0.0.1",
            "port": self.port,
            "token": self.token,
            "pid": os.getpid(),
            "startedAt": endpoint.utc_stamp(),
            "runVersion": self.run_version,
            "python": sys.version.split()[0],
            "schemaVersion": self.core.schema_version,
            "capabilities": list(protocol.CAPABILITIES),
        }
        endpoint.publish_endpoint(self.data_dir, record)
        self.state = RUNNING
        self._started = _now_monotonic()
        self._last_change = self._started
        self._log(
            f"Core {self.instance_id} 已发布连接记录：127.0.0.1:{self.port}，"
            f"协议 {protocol.PROTOCOL_VERSION}，版本 {self.run_version or '未知'}"
        )
        self._dispatch_thread.start()
        self._monitor_thread.start()

    # --- 主循环 ---

    def serve(self) -> int:
        """接受连接直到收尾；返回进程退出码（0 = 正常收尾）。"""
        try:
            self._accept_loop()
        except Exception as error:  # 接受循环异常也必须走统一收尾
            self._log(f"接受连接失败：{type(error).__name__}: {error}")
            self._exit_code = 1
        finally:
            self._shutdown()
        return self._exit_code

    def _accept_loop(self) -> None:
        while not self._stop.is_set():
            listener = self._listener
            if listener is None:
                break
            try:
                client, address = listener.accept()
            except (socket.timeout, TimeoutError):
                continue
            except OSError:
                break
            client.settimeout(None)
            connection = _Connection(self, client, address)
            with self._lock:
                self._connections[id(connection)] = connection
            connection.start()

    # --- 请求队列 ---

    def submit(self, connection: _Connection, frame: dict[str, Any]) -> None:
        """把一帧业务请求放进有界队列；满了就明确告诉这一端繁忙。

        拒绝响应必须在释放服务锁之后再发：`_send` 在出站队列满时会关闭这条连接，
        而连接关闭路径要拿 `_lock` 摘除记录。若持锁调用 `_send`，就会和另一个
        正在关闭连接的线程形成「服务锁 → 连接锁」与「连接锁 → 服务锁」的互等，
        最后连另一条健康连接也拿不到服务锁。

        返回繁忙/收尾原因时只记录错误形状，真正发送放到临界区外；接受请求则先
        占用一次 pending 配额，再把帧放入队列。
        """
        rejection: dict[str, str] | None = None
        with self._lock:
            if self.state != RUNNING:
                rejection = {
                    "code": protocol.ERR_CORE_DRAINING,
                    "message": "Core 正在结算最后一端离开后的已受理工作，暂不接受新业务；请稍后重试",
                }
            elif connection.pending >= self.connection_queue:
                rejection = {
                    "code": protocol.ERR_BUSY,
                    "message": f"这条连接还有 {connection.pending} 个请求在处理；请稍后重试或减少并发",
                }
            elif self._pending_total >= self.total_queue:
                rejection = {
                    "code": protocol.ERR_BUSY,
                    "message": "Core 当前排队请求已达上限；请稍后重试",
                }
            else:
                connection.pending += 1
                self._pending_total += 1
        if rejection is not None:
            connection._send(_error_frame(frame.get("id", ""), rejection["code"], rejection["message"]))
            return
        self._queue.put((connection, frame))

    def _dispatch_loop(self) -> None:
        while True:
            item = self._queue.get()
            if item is None:
                return
            connection, frame = item
            try:
                outcome = self._dispatcher.dispatch(frame, context=connection.context())
                if outcome.reply is not None:
                    connection._send(outcome.reply)
            except Exception as error:  # 单帧失败不得拖垮唯一的分发线程
                self._log(f"分发失败：{type(error).__name__}: {error}")
                try:
                    connection._send(
                        _error_frame(frame.get("id", ""), protocol.ERR_INTERNAL, f"{type(error).__name__}: {error}")
                    )
                except Exception:
                    # 连接本身已不可用；计数仍要在下面归还
                    pass
            finally:
                with self._lock:
                    connection.pending -= 1
                    self._pending_total -= 1
                    self._settle_check()
                # 连接可能先于已受理队列关闭：等这条身份的全部 socket 关闭且
                # 已入队帧执行完，才允许 Core 开始宽限结算。
                if connection.connection_id is not None:
                    self._maybe_close_identity(connection.connection_id)

    def _settle_check(self) -> None:
        """调用方已持有锁；队列清空时唤醒等待结算的收尾线程。"""
        if self._pending_total == 0:
            self._settle.notify_all()

    # --- 生命周期 ---

    def _monitor_loop(self) -> None:
        while not self._stop.wait(0.2):
            if self._maybe_idle_shutdown():
                return
            with self._lock:
                if self.state != RUNNING:
                    return

    def _maybe_idle_shutdown(self) -> bool:
        """空闲到期就进入收尾；判定与状态切换在同一临界区里完成。

        旧实现分两次取锁：先在锁内确认 `_registered == 0`，再在锁外调用
        `request_shutdown`。这中间可能有一条 TCP 连接完成握手并收到 `ready`，
        却随即被这次空闲判定推进 DRAINING 并断开。现在「仍 RUNNING、没有登记
        连接、空闲到期、切成 DRAINING」是一个不可分割的判定，握手要么先登记
        （计数 > 0，本次不收尾），要么后到（`_register` 收到 core-closing）。

        返回 True 表示本次调用把状态推进到了 DRAINING；不睡眠，便于测试直接调用。
        """
        with self._lock:
            if self.state != RUNNING or self._registered > 0:
                return False
            idle_for = _now_monotonic() - self._last_change
            if idle_for < self.idle_seconds:
                return False
            self._log(f"最后一条连接离开已 {idle_for:.1f}s，进入空闲收尾")
            if not self._begin_drain_locked("最后一条连接离开后的空闲等待结束"):
                return False
        self._after_drain_started()
        return True

    def request_shutdown(self, reason: str) -> None:
        """开始收尾：更明确地拒收新业务，等已受理工作结算后再停止监听。

        监听在结算期间保持打开，新来的宿主会收到 `core-closing` 并去等旧进程
        释放锁；已有连接上的新业务收到 `core-draining`。
        """
        with self._lock:
            if not self._begin_drain_locked(reason):
                return
        self._after_drain_started()

    def _begin_drain_locked(self, reason: str) -> bool:
        """调用方必须持有 `self._lock`：RUNNING → DRAINING 的检查与切换是原子的。"""
        if self.state != RUNNING:
            return False
        self.state = DRAINING
        self._settle_deadline = _now_monotonic() + self.settle_seconds
        self._log(f"开始收尾：{reason}")
        return True

    def _after_drain_started(self) -> None:
        """状态已进入 DRAINING 后（不持锁）暂停调度并启动唯一的结算线程。"""
        try:
            self.core.begin_drain()
        except Exception as error:  # 收尾不能因为暂停调度失败而中止
            self._log(f"暂停定时任务失败：{type(error).__name__}: {error}")
        with self._lock:
            if self._drain_thread is None:
                self._drain_thread = threading.Thread(
                    target=self._await_settle, name="dailyscreen-core-drain", daemon=True
                )
                self._drain_thread.start()

    def _await_settle(self) -> None:
        """等已受理请求结算（有上限），再进入最终关闭并停止监听。"""
        self._wait_settle()
        self._stop.set()
        self._close_listener()
        self._log("已停止监听，等待最终清理")

    def _wait_settle(self) -> bool:
        """等待在途请求结算；使用进入 DRAINING 时确定的同一个总期限。"""
        with self._settle:
            if self._settle_deadline is None:
                self._settle_deadline = _now_monotonic() + self.settle_seconds
            deadline = self._settle_deadline
            while self._pending_total > 0:
                remaining = deadline - _now_monotonic()
                if remaining <= 0:
                    self._log(
                        f"结算期限 {self.settle_seconds:.0f}s 内仍有 {self._pending_total} 个请求在途；"
                        "保留现场后退出，由业务记录按类型恢复"
                    )
                    return False
                # 分发线程结算一笔就会 notify，收尾不必等满整个期限。
                self._settle.wait(remaining)
        return True

    def _close_listener(self) -> None:
        listener = self._listener
        self._listener = None
        if listener is None:
            return
        try:
            listener.close()
        except OSError:
            pass

    def _shutdown(self) -> None:
        if self._closed:
            return
        self._closed = True
        started_drain = False
        with self._lock:
            if self.state == RUNNING:
                started_drain = self._begin_drain_locked("服务退出")
            if self._settle_deadline is None:
                self._settle_deadline = _now_monotonic() + self.settle_seconds
        if started_drain:
            try:
                self.core.begin_drain()
            except Exception as error:
                self._log(f"暂停定时任务失败：{type(error).__name__}: {error}")
        self._stop.set()
        self._close_listener()
        drain = self._drain_thread
        if drain is not None and drain.is_alive():
            drain.join(timeout=1.0)
        self._wait_settle()
        with self._settle:
            settled = self._pending_total == 0
            connections = list(self._connections.values())
        for connection in connections:
            connection.close()
        self._queue.put(None)
        if not settled and self._dispatch_thread.is_alive():
            # 分发线程仍卡在一个 Core 调用里：直接结束进程，避免并发关闭 SQLite。
            # 端点记录先清掉，OS 锁随进程退出释放；异常收尾用非零退出码。
            try:
                endpoint.clear_endpoint(self.data_dir, self.instance_id)
                self._log("分发线程未在期限内结束；退出进程由 OS 释放数据目录锁")
                if sys.stderr is not None:
                    sys.stderr.flush()
            finally:
                os._exit(1)
        if self._dispatch_thread.is_alive():
            self._dispatch_thread.join(timeout=2.0)
        endpoint.clear_endpoint(self.data_dir, self.instance_id)
        self._log(
            f"Core {self.instance_id} 收尾完成："
            f"活动连接 {len(connections)}（已关闭），剩余在途 {self._pending_total}"
        )

    # --- 查询 ---

    def connection_count(self) -> int:
        with self._lock:
            return self._registered

    def pending_total(self) -> int:
        with self._lock:
            return self._pending_total

    def uptime_ms(self) -> int:
        return int((_now_monotonic() - self._started) * 1000)

    # --- 内部 ---

    def _register(self, connection: _Connection) -> tuple[str, str] | None:
        """握手成功后登记连接；返回拒绝原因（如有）。"""
        with self._lock:
            if self.state == DRAINING:
                # 收尾期间的新连接由宿主等到旧实例释放锁后再启动继任实例。
                return (protocol.ERR_CORE_CLOSING, "Core 正在收尾；请等旧实例释放数据目录后重连")
            if self._registered >= self.max_connections:
                return (protocol.ERR_TOO_MANY_CONNECTIONS, f"Core 同时只接受 {self.max_connections} 条连接")
            self._registered += 1
            connection._registered = True
            self._last_change = _now_monotonic()
        return None

    def _drop(self, connection: _Connection) -> None:
        """移除连接记录；只有登记过的连接才归还登记计数并刷新空闲起点。

        握手被拒或首帧畸形的连接从未登记到 `_registered`，但它们仍在
        `_connections` 里，必须由这里一并移除，否则会永久泄漏。
        """
        with self._lock:
            self._connections.pop(id(connection), None)
            registered = connection._registered
            if registered:
                connection._registered = False
                if self._registered > 0:
                    self._registered -= 1
                self._last_change = _now_monotonic()
        if registered:
            self._log(f"连接 {connection._peer()} 已断开（剩余 {self.connection_count()} 条）")
        if connection.connection_id is not None:
            self._maybe_close_identity(connection.connection_id)

    # --- 协作连接身份 -----------------------------------------------------

    def _register_identity(self, connection: _Connection) -> None:
        assert connection.connection_id is not None
        with self._lock:
            self._identity_connections.setdefault(connection.connection_id, set()).add(connection)

    def _supersede_identity(self, connection_id: str, keep: _Connection) -> None:
        """同一 Profile 的新连接接续身份：关闭旧 socket，旧连接不再触发结算。"""
        with self._lock:
            stale = [
                connection
                for connection in self._identity_connections.get(connection_id, set())
                if connection is not keep and not connection._superseded
            ]
            for connection in stale:
                connection._superseded = True
        for connection in stale:
            self._log(f"连接 {connection._peer()} 由同一 Profile 的新连接接续")
            connection.close()
        self._maybe_close_identity(connection_id)

    def _maybe_close_identity(self, connection_id: str) -> None:
        """全部承载该身份的 socket 已关闭且已受理帧执行完，才通知 Core 进入宽限。

        断开时间必须晚于最后一条已受理帧的执行：否则结算可能在队列仍执行时把
        还没登记的在途写入当成失败。
        """
        notify = False
        with self._lock:
            connections = self._identity_connections.get(connection_id)
            if connections is None:
                return
            for connection in list(connections):
                if connection._superseded and connection._closed and connection.pending == 0:
                    connections.discard(connection)
            if not connections:
                self._identity_connections.pop(connection_id, None)
                return
            if any(not connection._closed for connection in connections):
                return
            if any(connection.pending > 0 for connection in connections):
                return
            self._identity_connections.pop(connection_id, None)
            notify = True
        if not notify:
            return
        try:
            self.core.close_host_connection(connection_id)
        except Exception as error:  # 结算失败由启动核对兜底
            self._log(f"连接身份结算登记失败：{type(error).__name__}: {error}")

    def _ready_frame(self, connection: _Connection | None = None) -> dict[str, Any]:
        frame = {
            "type": protocol.READY_TYPE,
            "protocol": protocol.PROTOCOL_VERSION,
            "instanceId": self.instance_id,
            "pid": os.getpid(),
            "dataDir": endpoint.canonical_data_dir(self.data_dir),
            "dbPath": str(self.core.storage.db_path),
            "schemaVersion": self.core.schema_version,
            "python": sys.version.split()[0],
            "runVersion": self.run_version,
            "startedAt": self.core.started_at,
            "capabilities": list(protocol.CAPABILITIES),
            "connections": self.connection_count(),
        }
        if connection is not None and connection.connection_id is not None:
            frame["connectionId"] = connection.connection_id
            frame["resumed"] = connection.resumed
            token = self.core.host_connection_token(connection.connection_id)
            if token is not None:
                frame["resumeToken"] = token
        return frame

    def _log(self, message: str) -> None:
        self._log_sink.write(f"[dailyscreen-core] {message}")


def _error_frame(transport_id: Any, code: str, message: str) -> dict[str, Any]:
    return {
        "id": transport_id if isinstance(transport_id, str) else "",
        "ok": False,
        "error": {"code": code, "message": message},
    }


def _client_text(raw: Any) -> str | None:
    """宿主声明的身份字段：只接受有界非空字符串，不把任意对象写进日志/DB。"""
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    return text[:200] if text else None

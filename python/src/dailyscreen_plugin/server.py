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

from . import data_management, endpoint, maintenance, protocol, runtime_record
from .core import Core
from .dispatch import Dispatcher
from .transport import ProtocolError, decode_frame, encode_frame

RUNNING = "running"
DRAINING = "draining"

#: abort 回包已入队后再关闭冻结期间的无身份连接，避免在响应发送前断开。
DEFERRED_CLOSE_DELAY_SECONDS = 0.2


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
        self._maintenance_request = threading.Lock()
        self._registered = False
        self.pending = 0
        self.client: dict[str, Any] = {}
        self.adapter_capabilities: list[str] = []
        self.connection_id: str | None = None
        self.resume_token: str | None = None
        self.profile_key: str | None = None
        self.host_key: str | None = None
        self.label: str | None = None
        self.resumed = False
        #: 本条连接协商出的协议版本；ready 帧与维护兼容性核对都按它。
        self.protocol_version = protocol.PROTOCOL_VERSION
        #: 宿主声明支持的完整协议集合；协商只取交集，但维护兼容性要看全集。
        self.declared_protocols: list[int] = [protocol.PROTOCOL_VERSION]
        #: 宿主在 hello 里声明的必需能力；缺一项就拒绝握手。
        self.required_capabilities: list[str] = []
        #: 本条连接所在宿主包版本；维护兼容性核对读它。
        self.host_version: str | None = None
        #: 同一 Profile 的新连接接续了本连接的身份：本 socket 不再负责断开结算。
        self._superseded = False
        #: 冻结期间握手没有登记协作身份；恢复后关闭这条连接，让宿主带身份重连。
        self.deferred_identity = False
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
            # An Adapter sends no pings when this Core doesn't advertise heartbeat.
            self._socket.settimeout(
                self.server.connection_idle_seconds if "heartbeat" in self.server.capabilities else None
            )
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
        raw_protocols = frame.get("protocols")
        requested: list[int] = []
        if isinstance(raw_protocols, list):
            requested = [value for value in raw_protocols if isinstance(value, int)]
        if not requested:
            single = frame.get("protocol")
            if isinstance(single, int):
                requested = [single]
        self.declared_protocols = sorted(set(requested)) or [protocol.PROTOCOL_VERSION]
        common = sorted(set(self.server.supported_protocols) & set(requested))
        if not common:
            self._reject(
                protocol.ERR_PROTOCOL_MISMATCH,
                f"协议版本不相交：Core 支持 {list(self.server.supported_protocols)}，调用方支持 {requested}",
                details={
                    "supportedProtocols": list(self.server.supported_protocols),
                    "clientProtocols": requested,
                    "runVersion": self.server.run_version,
                },
            )
            return False
        self.protocol_version = common[-1]
        required_raw = frame.get("requiredCapabilities")
        required = [value for value in required_raw if isinstance(value, str)] if isinstance(required_raw, list) else []
        self.required_capabilities = required
        features = frame.get("adapterCapabilities")
        if isinstance(features, list):
            self.adapter_capabilities = [name for name in features if isinstance(name, str)]
        missing = [name for name in required if name not in self.server.capabilities]
        if missing:
            self._reject(
                protocol.ERR_CAPABILITY_MISSING,
                f"Core 缺少本端必需能力：{'、'.join(missing)}；可用能力 {list(self.server.capabilities)}",
                details={
                    "missing": missing,
                    "capabilities": list(self.server.capabilities),
                    "supportedProtocols": list(self.server.supported_protocols),
                    "runVersion": self.server.run_version,
                },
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
        self.host_version = _client_text(self.client.get("version"))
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
            f"version {self.host_version or '?'}，协议 {self.protocol_version}，profile {self.label or '未知'}）"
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
            stale = self.server._bind_identity(self)
        except Exception as error:
            if getattr(error, "code", None) == protocol.ERR_CONNECTION_IN_USE:
                return (protocol.ERR_CONNECTION_IN_USE, str(error))
            self.server._log(f"连接身份登记失败：{type(error).__name__}: {error}")
            return (protocol.ERR_INTERNAL, "Core 暂时无法登记 Profile 协作身份，请稍后重试")
        for connection in stale:
            self.server._log(f"连接 {connection._peer()} 由同一 Profile 的新连接接续")
            connection.close()
        if self.connection_id is not None:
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
                        "runVersion": self.server.run_version,
                        "connections": self.server.connection_count(),
                        "queueDepth": self.server.pending_total(),
                        "state": self.server.state,
                        "frozen": getattr(self.server.core, "frozen", False),
                        "uptimeMs": self.server.uptime_ms(),
                    },
                }
            )
            return True
        if method == protocol.SHUTDOWN_METHOD:
            self._send({"id": transport_id, "ok": True, "result": {"stopped": True}})
            self.server.request_shutdown("客户端请求关闭")
            return False
        if method == protocol.MAINTENANCE_METHOD:
            if frame.get("action") in ("native-begin", "native-end"):
                try:
                    result = self.server.native_operation(self, frame["action"], frame.get("input"))
                    self._send({"id": transport_id, "ok": True, "result": result})
                except maintenance.MaintenanceError as error:
                    self._send(_error_frame(transport_id, error.code, str(error)))
                return True
            if not self._maintenance_request.acquire(blocking=False):
                self._send(_error_frame(transport_id, protocol.ERR_MAINTENANCE_BUSY, "这条连接已有维护请求在执行"))
                return True
            if not self.server.begin_maintenance_request():
                self._maintenance_request.release()
                self._send(_error_frame(transport_id, protocol.ERR_MAINTENANCE_BUSY, "Core 正在收尾"))
                return True
            threading.Thread(
                target=self._handle_maintenance, args=(frame, transport_id),
                name="dailyscreen-core-maintenance", daemon=True,
            ).start()
            return True
        self.server.submit(self, frame)
        return True

    def _handle_maintenance(self, frame: dict[str, Any], transport_id: Any) -> None:
        """显式维护动作：串行执行，回包形状与业务响应一致。"""
        action = frame.get("action")
        payload = frame.get("input") if isinstance(frame.get("input"), dict) else {}
        try:
            result = self.server.maintenance(self, action, payload)
            reply = {"id": transport_id, "ok": True, "result": result}
        except maintenance.MaintenanceError as error:
            reply = _error_frame(transport_id, error.code, str(error))
        except Exception as error:  # 维护动作异常也必须给出可核对原因
            self.server._log(f"维护动作失败：{type(error).__name__}: {error}")
            reply = _error_frame(transport_id, protocol.ERR_MAINTENANCE_FAILED, f"{type(error).__name__}: {error}")
        finally:
            self._maintenance_request.release()
            self.server.finish_maintenance_request()
        self._send(reply)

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

    def _reject(self, code: str, message: str, details: dict[str, Any] | None = None) -> None:
        """握手阶段直接阻塞写一帧错误再关：此时还没有业务写线程在跑。"""
        payload = {
            "type": protocol.STARTUP_ERROR_TYPE,
            "protocol": protocol.PROTOCOL_VERSION,
            "error": {"code": code, "message": message},
        }
        if details is not None:
            payload["details"] = details
        try:
            self._socket.sendall(encode_frame(payload))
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
        supported_protocols: tuple[int, ...] | None = None,
        capabilities: tuple[str, ...] | None = None,
        owner_grace_seconds: float = protocol.DEFAULT_OWNER_GRACE_SECONDS,
        owner_lease_seconds: float = protocol.DEFAULT_OWNER_LEASE_SECONDS,
    ) -> None:
        self.core = core
        self.data_dir = Path(data_dir)
        self.run_version = run_version
        self.supported_protocols = supported_protocols or protocol.SUPPORTED_PROTOCOLS
        #: 本 Core 声明的能力；测试/隔离验收可用环境变量收缩，真实版本用默认集合。
        self.capabilities = capabilities or protocol.CAPABILITIES
        self.instance_id = instance_id or endpoint.new_instance_id()
        self.token = token or endpoint.new_token()
        self.idle_seconds = idle_seconds
        self.settle_seconds = settle_seconds
        self.handshake_seconds = handshake_seconds
        self.connection_idle_seconds = connection_idle_seconds
        self.connection_queue = connection_queue
        self.total_queue = total_queue
        self.max_connections = max_connections
        self.owner_grace_seconds = max(0.0, owner_grace_seconds)
        self.owner_lease_seconds = max(0.0, owner_lease_seconds)
        self.state = RUNNING
        self.port: int | None = None

        self._log_sink = log or endpoint.DiagnosticsLog(self.data_dir)
        self._dispatcher = Dispatcher(core, log=self._log, hello_result=self._ready_frame)
        self._listener: socket.socket | None = None
        self._connections: dict[int, _Connection] = {}
        #: 同一协作连接身份当前仍存在的 socket；全部关闭且队列清空后才通知 Core。
        self._identity_connections: dict[str, set[_Connection]] = {}
        self._identity_lock = threading.Lock()
        #: 冻结期间关闭的连接身份；中止并恢复写入后再补写断线记录。
        self._deferred_identity_closes: set[str] = set()
        #: 进行中的维护发起端；用于拒绝另一端越权交班，以及发起端失联后自动恢复。
        self._maintenance_watch: dict[str, Any] | None = None
        self._owner_absent_since: float | None = None
        self._maintenance_seen_at: float | None = None
        self._lock = threading.RLock()
        self._maintenance_lock = threading.Lock()
        self._cleaning = False
        self._maintenance_target: dict[str, Any] | None = None
        self._next_shared_config_check = 0.0
        self._settle = threading.Condition(self._lock)
        #: 从进入 DRAINING 起算的单一结算截止时刻；最终清理复用同一期限，
        #: 不能在第一轮到期后又重新等一个完整期限（两轮会超过宿主的冷启动等待）。
        self._settle_deadline: float | None = None
        self._registered = 0
        self._pending_total = 0
        self._maintenance_pending = 0
        # An Adapter reserves Core's write boundary while it applies and confirms a DSH action.
        self._native_operations: dict[_Connection, set[str]] = {}
        self._native_disconnected: dict[_Connection, float] = {}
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
            "pid": os.getpid(),
            "startedAt": endpoint.utc_stamp(),
            "runVersion": self.run_version,
            "python": sys.version.split()[0],
            "schemaVersion": self.core.schema_version,
            "capabilities": list(self.capabilities),
            "supportedProtocols": list(self.supported_protocols),
        }
        endpoint.publish_endpoint(self.data_dir, record, self.token)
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
            if connection._closed or connection._superseded:
                return
            if self.state != RUNNING:
                rejection = {
                    "code": protocol.ERR_CORE_DRAINING,
                    "message": "Core 正在结算最后一端离开后的已受理工作，暂不接受新业务；请稍后重试",
                }
            elif self._cleaning:
                rejection = {"code": protocol.ERR_MAINTENANCE_BUSY, "message": "正在清理数据，请稍后重试"}
            elif connection.deferred_identity and not getattr(self.core, "frozen", False):
                rejection = {
                    "code": protocol.ERR_CORE_CLOSING,
                    "message": "维护已结束，请带 Profile 身份重新连接 Core",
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
                    finished_identity = connection.connection_id if connection._closed and connection.pending == 0 else None
                # 连接可能先于已受理队列关闭：等这条身份的全部 socket 关闭且
                # 已入队帧执行完，才允许 Core 开始宽限结算。
                if finished_identity is not None:
                    self._maybe_close_identity(finished_identity)

    def _settle_check(self) -> None:
        """调用方已持有锁；队列清空时唤醒等待结算的收尾线程。"""
        if self._pending_total == 0:
            self._settle.notify_all()

    # --- 生命周期 ---

    def _monitor_loop(self) -> None:
        while not self._stop.wait(0.2):
            self._maintenance_tick()
            now = _now_monotonic()
            if now >= self._next_shared_config_check:
                self._next_shared_config_check = now + 1
                if self._maintenance_lock.acquire(blocking=False):
                    try:
                        record = runtime_record.read_record(self.data_dir)
                        with self._lock:
                            if self.state == RUNNING:
                                self._apply_shared_config(record)
                    finally:
                        self._maintenance_lock.release()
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
            native_pending = self._native_operations_pending()
            if self.state != RUNNING or self._registered > 0 or self._maintenance_lock.locked():
                return False
            idle_for = _now_monotonic() - self._last_change
            if idle_for < self.idle_seconds or native_pending:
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
            while self._pending_total or self._maintenance_pending:
                remaining = deadline - _now_monotonic()
                if remaining <= 0:
                    self._log(
                        f"结算期限 {self.settle_seconds:.0f}s 内仍有 "
                        f"{self._pending_total} 个业务和 {self._maintenance_pending} 个维护请求在途；"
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
        settled = self._wait_settle()
        if self._monitor_thread.is_alive():
            remaining = max(0.0, (self._settle_deadline or _now_monotonic()) - _now_monotonic())
            self._monitor_thread.join(timeout=remaining)
        with self._settle:
            maintenance_pending = self._maintenance_pending
            connections = list(self._connections.values())
        if (
            self._monitor_thread.is_alive()
            or maintenance_pending
            or (not settled and self._dispatch_thread.is_alive())
        ):
            # 仍有写入线程：直接结束进程，避免关闭 SQLite 或提前释放数据目录锁。
            # 端点记录先清掉，OS 锁随进程退出释放；异常收尾用非零退出码。
            try:
                endpoint.clear_endpoint(self.data_dir, self.instance_id)
                self._log("业务或维护线程未在期限内结束；退出进程由 OS 释放数据目录锁")
                if sys.stderr is not None:
                    sys.stderr.flush()
            finally:
                os._exit(1)
        for connection in connections:
            connection.close()
        self._queue.put(None)
        if self._dispatch_thread.is_alive():
            self._dispatch_thread.join(timeout=2.0)
        endpoint.clear_endpoint(self.data_dir, self.instance_id)
        self._log(
            f"Core {self.instance_id} 收尾完成："
            f"活动连接 {len(connections)}（已关闭），剩余在途 {self._pending_total}"
        )

    # --- 维护切换 ---------------------------------------------------------

    def native_operation(self, connection: _Connection, action: str, payload: Any) -> dict[str, Any]:
        operation_id = payload.get("operationId") if isinstance(payload, dict) else None
        if not isinstance(operation_id, str) or not 1 <= len(operation_id) <= 64:
            raise maintenance.MaintenanceError(protocol.ERR_INVALID_INPUT, "缺少原生操作标识")
        with self._settle:
            if action == "native-end":
                operations = self._native_operations.get(connection)
                if operations is not None:
                    operations.discard(operation_id)
                    if not operations:
                        self._native_operations.pop(connection, None)
                        self._native_disconnected.pop(connection, None)
                    self._settle.notify_all()
                return {"released": True}
            if self.state != RUNNING or self._cleaning or connection._closed or getattr(self.core, "frozen", False):
                raise maintenance.MaintenanceError(
                    protocol.ERR_MAINTENANCE_BUSY, "Core 正在维护或收尾，原生操作仍待执行"
                )
            operations = self._native_operations.setdefault(connection, set())
            if len(operations) >= self.connection_queue and operation_id not in operations:
                raise maintenance.MaintenanceError(protocol.ERR_MAINTENANCE_BUSY, "原生操作繁忙，请稍后重试")
            operations.add(operation_id)
            return {"reserved": True}

    def _native_operations_pending(self) -> bool:
        """Called under _lock. Closed sockets retain the guard through an Agent idle wait."""
        now = _now_monotonic()
        for connection, deadline in tuple(self._native_disconnected.items()):
            if now >= deadline:
                del self._native_operations[connection]
                del self._native_disconnected[connection]
        return bool(self._native_operations)

    def begin_maintenance_request(self) -> bool:
        with self._settle:
            if self.state != RUNNING:
                return False
            self._maintenance_pending += 1
            return True

    def finish_maintenance_request(self) -> None:
        with self._settle:
            self._maintenance_pending -= 1
            self._settle.notify_all()

    def maintenance(
        self, connection: _Connection, action: Any, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """显式维护动作；同一实例上的动作串行执行。

        动作走独立帧而不是业务命令：冻结之后业务写入会被拒绝，但维护仍要能继续
        备份和交班。阶段写入数据目录的运行记录，中断后由下一个进程按记录继续。
        """
        if action == "data-management" and self._maintenance_lock.locked():
            data_management.busy()
        with self._maintenance_lock:
            if action == "status":
                return self._maintenance_status(connection)
            if self.state != RUNNING:
                raise maintenance.MaintenanceError(
                    protocol.ERR_MAINTENANCE_BUSY, "Core 正在收尾，不能再执行维护动作"
                )
            if action == "data-management":
                with self._lock:
                    writing = "token" in payload
                    if (self.core.frozen or connection._closed or connection._superseded
                            or writing and (self._pending_total or self._native_operations_pending())):
                        data_management.busy()
                    self._cleaning = writing
                try:
                    return data_management.manage(self.core, connection, payload)
                finally:
                    with self._lock:
                        self._cleaning = False
            if action == "freeze":
                return self._maintenance_freeze(payload, connection)
            if action == "backup":
                return self._maintenance_backup(connection)
            if action == "handover":
                return self._maintenance_handover(payload, connection)
            if action == "abort":
                return self._maintenance_abort(connection)
            raise maintenance.MaintenanceError(
                protocol.ERR_INVALID_INPUT,
                f"未知维护动作 {action!r}；支持 status/freeze/backup/handover/abort",
            )

    # --- 维护归属与失联看护 ------------------------------------------------

    def _owner_fields(self, connection: _Connection) -> dict[str, Any]:
        client = getattr(connection, "client", None)
        client = client if isinstance(client, dict) else {}
        return {
            "pid": client.get("pid") if isinstance(client.get("pid"), int) else os.getpid(),
            "hostKey": connection.host_key,
            "profileKey": connection.profile_key,
        }

    def _owner_of(self, connection: _Connection) -> dict[str, Any]:
        """本次维护发起端的稳定身份；用于禁止另一端越权交班/中止。"""
        return {
            "instanceId": self.instance_id,
            **self._owner_fields(connection),
            "label": connection.label,
            "at": endpoint.utc_stamp(),
        }

    @staticmethod
    def _same_owner(left: dict[str, Any], right: dict[str, Any]) -> bool:
        for key in ("hostKey", "profileKey"):
            if left.get(key) != right.get(key):
                return False
        # 没有 Profile 身份的维护探针按实例与 PID 认领，避免同机两个旧端互相冒用。
        if left.get("profileKey") is None and left.get("hostKey") is None:
            return left.get("pid") == right.get("pid")
        return True

    @staticmethod
    def _owner_label(owner: dict[str, Any]) -> str:
        label = owner.get("label")
        if isinstance(label, str) and label.strip() != "":
            return label
        profile = owner.get("profileKey")
        return profile if isinstance(profile, str) and profile != "" else "未知宿主"

    def _owner_online(self, owner: Any) -> bool:
        """发起端是否仍有一条已登记连接；无 owner 的旧记录不算在线。"""
        if not isinstance(owner, dict):
            return False
        with self._lock:
            for connection in self._connections.values():
                if not connection._registered or connection._closed:
                    continue
                if self._same_owner(owner, self._owner_fields(connection)):
                    return True
        return False

    def _require_owner(
        self, state: dict[str, Any] | None, connection: _Connection, *, action: str
    ) -> None:
        owner = (state or {}).get("owner")
        if not isinstance(owner, dict):
            return  # 旧记录没有归属：保留原有可操作性。
        if self._same_owner(owner, self._owner_of(connection)):
            return
        raise maintenance.MaintenanceError(
            protocol.ERR_MAINTENANCE_BUSY,
            f"维护{action}由 {self._owner_label(owner)} 发起；请由发起端继续，或先中止这次切换",
        )

    def _maintenance_tick(self) -> None:
        """发起端失联后自动解除冻结，避免另一端永久无法写入。

        `freeze` 帧可能因宿主崩溃或连接断开永远等不到 `abort`。这里在后台看护：
        只有在冻结/已备份阶段、发起端不再有登记连接、且过了宽限期时，才原地恢复
        业务；若后台线程仍停不下来，则让旧进程退出，由宿主重连时启动新的 Core。
        """
        if not self._maintenance_lock.acquire(blocking=False):
            return
        try:
            watch = self._maintenance_watch
            if watch is None or not getattr(self.core, "frozen", False):
                return
            phase = watch.get("phase")
            if phase not in ("frozen", "backed-up"):
                return
            owner = watch.get("owner")
            now = _now_monotonic()
            owner_online = self._owner_online(owner)
            if owner_online:
                self._owner_absent_since = None
                if self._maintenance_seen_at is None:
                    self._maintenance_seen_at = now
                if now - self._maintenance_seen_at < self.owner_lease_seconds:
                    return
                reason = "维护发起端在线但长期未推进切换，自动恢复业务"
            else:
                if self._owner_absent_since is None:
                    self._owner_absent_since = now
                    return
                if now - self._owner_absent_since < self.owner_grace_seconds:
                    return
                reason = "维护发起端已断开，自动恢复业务"
            try:
                result = self._maintenance_abort_owner_lost(reason)
            except Exception as error:
                self._log(f"维护发起端失联后的自动恢复失败：{type(error).__name__}: {error}")
                return
            self._log(
                f"{reason}：{'已恢复业务' if result.get('thawed') else '需要重启 Core'}"
            )
        finally:
            self._maintenance_lock.release()

    def _maintenance_abort_owner_lost(self, reason: str) -> dict[str, Any]:
        """看护线程专用：不要求调用者与 owner 相同，直接走中止流程。"""
        record = runtime_record.read_record(self.data_dir)
        state = runtime_record.maintenance_of(record)
        if state is None or state.get("phase") not in ("frozen", "backed-up"):
            self._maintenance_watch = None
            return {"thawed": True}
        stamp = endpoint.utc_stamp()
        updated = dict(state)
        updated.update({
            "phase": "rolled-back",
            "updatedAt": stamp,
            "rollback": {
                "at": stamp,
                "reason": reason,
                "restoredBackup": False,
            },
        })
        runtime_record.update_record(
            self.data_dir, lambda record_value: record_value.__setitem__("maintenance", updated)
        )
        with self._lock:
            self._maintenance_target = None
        self._apply_shared_config(record)
        thawed = self.core.thaw()
        self._maintenance_watch = None
        self._owner_absent_since = None
        self._maintenance_seen_at = None
        if thawed:
            self._flush_deferred_identity_closes()
            self._close_deferred_connections()
        else:
            threading.Thread(
                target=self._abort_restart, name="dailyscreen-core-abort-restart", daemon=True
            ).start()
        return {"thawed": thawed}

    def _flush_deferred_identity_closes(self) -> None:
        """恢复写入后补写冻结期间断开的协作连接；失败只影响下一次启动核对。"""
        with self._identity_lock:
            deferred = list(self._deferred_identity_closes)
            self._deferred_identity_closes.clear()
            for connection_id in deferred:
                if any(
                    not peer._closed
                    for peer in self._identity_connections.get(connection_id, ())
                ):
                    continue
                try:
                    self.core.close_host_connection(connection_id)
                except Exception as error:
                    self._log(f"补写冻结期间断线记录失败：{type(error).__name__}: {error}")

    def _apply_shared_config(self, record: dict[str, Any]) -> None:
        enabled = runtime_record.shared_market_auto(record)
        if enabled is None and runtime_record.market_auto_conflict(record):
            self.core.configure_directory_market_auto(False, conflict=True)
        elif enabled is not None:
            self.core.configure_directory_market_auto(enabled)

    def _close_deferred_connections(self, *, delay: float = 0.0) -> None:
        """恢复后关闭冻结期间无身份握手的连接，让宿主带 Profile 身份重连。"""
        if delay > 0:
            time.sleep(delay)
        with self._lock:
            deferred = [
                connection for connection in self._connections.values()
                if connection.deferred_identity and not connection._closed
            ]
        for connection in deferred:
            connection.close()

    def _maintenance_status(self, connection: _Connection | None = None) -> dict[str, Any]:
        record = runtime_record.read_record(self.data_dir)
        state = record.get("maintenance")
        owner = state.get("owner") if isinstance(state, dict) else None
        # 发起端持续读取状态即视为仍在推进；看护线程据此区分“慢切换”和“宿主已经卡死”。
        if (
            connection is not None
            and isinstance(owner, dict)
            and self._same_owner(owner, self._owner_of(connection))
        ):
            self._maintenance_seen_at = _now_monotonic()
        with self._lock:
            clients = [
                {
                    "kind": item.client.get("kind"),
                    "version": item.host_version,
                    "pid": item.client.get("pid"),
                    "hostKey": item.host_key,
                    "profileKey": item.profile_key,
                    "label": item.label,
                    "protocols": list(item.declared_protocols),
                    "requiredCapabilities": list(item.required_capabilities),
                    "adapterCapabilities": list(item.adapter_capabilities),
                    "protocol": item.protocol_version,
                }
                for item in self._connections.values()
                if item._registered
            ]
            pending = self._pending_total
        state = record.get("maintenance")
        owner = state.get("owner") if isinstance(state, dict) else None
        return {
            "state": self.state,
            "frozen": getattr(self.core, "frozen", False),
            "instanceId": self.instance_id,
            "pid": os.getpid(),
            "runVersion": self.run_version,
            "schemaVersion": self.core.schema_version,
            "protocol": protocol.PROTOCOL_VERSION,
            "supportedProtocols": list(self.supported_protocols),
            "capabilities": list(self.capabilities),
            "clients": clients,
            "pending": pending,
            "current": record.get("current"),
            "versions": record.get("versions"),
            "maintenance": state,
            "shared": record.get("shared"),
        }

    def _maintenance_freeze(self, payload: dict[str, Any], connection: _Connection) -> dict[str, Any]:
        record = runtime_record.read_record(self.data_dir)
        current = runtime_record.maintenance_of(record)
        phase = current.get("phase") if current is not None else None
        if self.state != RUNNING:
            raise maintenance.MaintenanceError(
                protocol.ERR_MAINTENANCE_STATE, "Core 正在收尾，不能再开始维护切换"
            )
        if phase in ("handover", "migrating", "self-checking"):
            raise maintenance.MaintenanceError(
                protocol.ERR_MAINTENANCE_STATE, f"另一个维护切换仍在阶段 {phase}，不能重复冻结"
            )
        owner = self._owner_of(connection)
        if getattr(self.core, "frozen", False):
            existing_owner = (current or {}).get("owner")
            if (
                isinstance(existing_owner, dict)
                and not self._same_owner(existing_owner, owner)
                and self._owner_online(existing_owner)
            ):
                raise maintenance.MaintenanceError(
                    protocol.ERR_MAINTENANCE_BUSY,
                    f"另一个在线宿主（{self._owner_label(existing_owner)}）发起的维护冻结仍在进行",
                )
            # 幂等：重复冻结只回报当前冻结状态，不重复停线程，也不阻塞等待结算。
            return {
                "frozen": True,
                "phase": phase,
                "owner": existing_owner,
                "settled": self.pending_total() == 0,
                "pending": self.pending_total(),
                "maintenance": current,
                **self.core.freeze_status(),
            }
        target = payload.get("target")
        if not isinstance(target, dict) or not isinstance(target.get("version"), str):
            raise maintenance.MaintenanceError(
                protocol.ERR_INVALID_INPUT, "冻结需要提供目标运行版本（target.version）"
            )
        source = record.get("current")
        if not isinstance(source, dict):
            source = {"version": self.run_version, "schemaVersion": self.core.schema_version}
        freeze = getattr(self.core, "freeze_for_maintenance", None)
        if freeze is None:
            raise maintenance.MaintenanceError(
                protocol.ERR_MAINTENANCE_STATE, "当前 Core 不支持维护冻结"
            )
        started_at = endpoint.utc_stamp()
        state = {
            "phase": "frozen",
            "reason": payload.get("reason") if isinstance(payload.get("reason"), str) else "user",
            "owner": owner,
            "source": source,
            "target": target,
            "startedAt": started_at,
            "updatedAt": endpoint.utc_stamp(),
            "backup": None,
            "backupDir": None,
            "resumeBoundary": None,
            "failure": None,
        }

        def mutate(record_value: dict[str, Any]) -> None:
            record_value["maintenance"] = state

        versions = record.get("versions") or {}
        candidate = versions.get(target["version"])
        if versions and (not isinstance(candidate, dict) or candidate.get("ready") is not True):
            raise maintenance.MaintenanceError(
                protocol.ERR_RUN_VERSION_UNAVAILABLE, f"目标版本尚未准备：{target['version']}"
            )
        # Hold the same locks as identity registration and transport admission while
        # establishing the writer boundary and checking the actual connected clients.
        with self._identity_lock, self._lock:
            if self._native_operations_pending():
                raise maintenance.MaintenanceError(
                    protocol.ERR_MAINTENANCE_BUSY, "原生会话正在挂起或继续，请在操作结算后重试维护"
                )
            for peer in self._connections.values():
                if peer._registered and not peer._closed:
                    problem = self._compatibility_problem(peer, candidate)
                    if problem is not None:
                        raise maintenance.MaintenanceError(protocol.ERR_MAINTENANCE_INCOMPATIBLE, problem)
            runtime_record.update_record(self.data_dir, mutate)
            self._maintenance_target = candidate
            self.core.begin_maintenance_freeze()
            self._maintenance_watch = dict(state)
            self._owner_absent_since = None
            self._maintenance_seen_at = _now_monotonic()
        stopped = freeze()
        pending = self.pending_total()
        self._log(
            f"维护冻结：暂停调度与后台写入；待结算 {pending} 个请求，后台线程"
            f"{'已停止' if all(bool(value) for key, value in stopped.items() if key.endswith('Stopped')) else '未全部停止'}"
        )
        # 结算不再阻塞这条维护请求：宿主按 `status.pending` 轮询，避免冻结帧本身
        # 等到请求超时，留下一个没有发起端的冻结。
        return {
            "frozen": True,
            "phase": "frozen",
            "owner": owner,
            "settled": pending == 0,
            "pending": pending,
            "maintenance": state,
            **stopped,
        }

    def _maintenance_backup(self, connection: _Connection) -> dict[str, Any]:
        record = runtime_record.read_record(self.data_dir)
        current = runtime_record.maintenance_of(record)
        phase = current.get("phase") if current is not None else None
        if not getattr(self.core, "frozen", False):
            raise maintenance.MaintenanceError(
                protocol.ERR_MAINTENANCE_STATE, "必须先冻结业务写入，才能取得一致备份"
            )
        if phase not in ("frozen", "backed-up"):
            raise maintenance.MaintenanceError(
                protocol.ERR_MAINTENANCE_STATE, f"维护阶段 {phase!r} 不能备份"
            )
        self._require_owner(current, connection, action="备份")
        stopped = self.core.freeze_status()
        if self.pending_total() or not all(
            stopped.get(name) is True
            for name in ("monitoringStopped", "marketStopped", "collaborationStopped")
        ):
            raise maintenance.MaintenanceError(
                protocol.ERR_MAINTENANCE_BUSY, "已受理请求仍在结算或后台写入线程尚未停止"
            )
        if phase == "backed-up" and current is not None and isinstance(current.get("backupDir"), str):
            return {
                "phase": "backed-up",
                "backupDir": current["backupDir"],
                "backup": current.get("backup"),
                "already": True,
            }
        # 冻结保留的手工监控队列必须在快照前落成失败事实；否则交班关闭进程时
        # 才写库，会让备份与迁移后的数据库不一致。
        abandon = getattr(self.core.monitoring, "abandon_queued", None)
        if callable(abandon):
            abandoned = int(abandon())
            if abandoned > 0:
                self._log(f"维护备份前把 {abandoned} 条未开始的手工监控受理标记为失败")
        try:
            backup = maintenance.create_backup(
                self.data_dir,
                self.core.storage.db_path,
                label="switch",
            )
        except maintenance.MaintenanceError as error:
            maintenance.record_failure(
                self.data_dir, "backup", error.code, str(error), keep_phase=True
            )
            raise
        summary = {
            key: backup[key]
            for key in ("at", "dbBytes", "dbSha256", "schemaVersion", "receipts", "originals")
        }
        state = dict(current or {})
        state.update({
            "phase": "backed-up",
            "backupDir": backup["backupDir"],
            "backup": summary,
            "updatedAt": endpoint.utc_stamp(),
        })
        runtime_record.update_record(
            self.data_dir, lambda record_value: record_value.__setitem__("maintenance", state)
        )
        self._maintenance_watch = dict(state)
        self._maintenance_seen_at = _now_monotonic()
        self._log(
            f"维护备份完成：{backup['backupDir']}（{summary['dbBytes']} B，"
            f"{summary['receipts']} 条回执，schema {summary['schemaVersion']}）"
        )
        return {"phase": "backed-up", "backupDir": backup["backupDir"], "backup": summary}

    def _maintenance_handover(self, payload: dict[str, Any], connection: _Connection) -> dict[str, Any]:
        record = runtime_record.read_record(self.data_dir)
        current = runtime_record.maintenance_of(record)
        phase = current.get("phase") if current is not None else None
        if current is None:
            raise maintenance.MaintenanceError(
                protocol.ERR_MAINTENANCE_STATE, "没有进行中的维护切换"
            )
        self._require_owner(current, connection, action="交班")
        if phase == "handover":
            return {
                "phase": "handover",
                "target": current.get("target"),
                "backupDir": current.get("backupDir"),
                "instanceId": self.instance_id,
                "runVersion": self.run_version,
                "already": True,
            }
        if phase != "backed-up":
            raise maintenance.MaintenanceError(
                protocol.ERR_MAINTENANCE_STATE, f"维护阶段 {phase!r} 不能交班；必须先完成一致备份"
            )
        target = payload.get("target")
        if target is not None and target != current.get("target"):
            raise maintenance.MaintenanceError(
                protocol.ERR_MAINTENANCE_STATE, "交班目标必须与冻结时核验的版本一致"
            )
        state = dict(current)
        state.update({"phase": "handover", "updatedAt": endpoint.utc_stamp()})
        runtime_record.update_record(
            self.data_dir, lambda record_value: record_value.__setitem__("maintenance", state)
        )
        self._maintenance_watch = None
        self._owner_absent_since = None
        self._maintenance_seen_at = None
        self._log(
            f"维护交班：目标版本 {state.get('target', {}).get('version', '?')}；"
            f"备份 {state.get('backupDir')}；本实例退出后由候选取得同一把锁"
        )
        # 回包会先入队；收尾在独立线程里稍后开始，避免在发送前关闭连接。
        threading.Thread(
            target=self._handover_shutdown, name="dailyscreen-core-handover", daemon=True
        ).start()
        return {
            "phase": "handover",
            "target": state.get("target"),
            "backupDir": state.get("backupDir"),
            "instanceId": self.instance_id,
            "runVersion": self.run_version,
        }

    def _maintenance_abort(self, connection: _Connection) -> dict[str, Any]:
        """中止尚未交班的维护切换：恢复业务写入、后台任务并留下已回退阶段。

        发起端在线时只有它能中止；发起端已失联（宿主崩溃或连接断开）时允许另
        一端接管，避免冻结永久占住数据目录。后台线程未能全部停止时不能假装恢复，
        返回 `restartRequired` 并由调用方让旧进程退出，由宿主重启 Core。
        """
        if not getattr(self.core, "frozen", False):
            raise maintenance.MaintenanceError(protocol.ERR_MAINTENANCE_STATE, "当前没有进行中的维护冻结")
        record = runtime_record.read_record(self.data_dir)
        state = runtime_record.maintenance_of(record)
        phase = state.get("phase") if state is not None else None
        if phase in ("handover", "migrating", "self-checking"):
            raise maintenance.MaintenanceError(
                protocol.ERR_MAINTENANCE_STATE, f"维护阶段 {phase!r} 已进入交班/迁移，不能中止"
            )
        owner = (state or {}).get("owner")
        took_over = False
        if isinstance(owner, dict) and not self._same_owner(owner, self._owner_of(connection)):
            if self._owner_online(owner):
                raise maintenance.MaintenanceError(
                    protocol.ERR_MAINTENANCE_BUSY,
                    f"维护由在线宿主（{self._owner_label(owner)}）发起；请由发起端中止，或等它断开后再接管",
                )
            took_over = True
        stamp = endpoint.utc_stamp()
        updated = dict(state or {})
        updated.update({
            "phase": "rolled-back",
            "updatedAt": stamp,
            "rollback": {
                "at": stamp,
                "reason": "发起端已断开，由另一端中止" if took_over else "维护动作中止",
                "restoredBackup": False,
            },
        })
        runtime_record.update_record(
            self.data_dir, lambda record_value: record_value.__setitem__("maintenance", updated)
        )
        with self._lock:
            self._maintenance_target = None
        self._apply_shared_config(record)
        thawed = self.core.thaw()
        self._maintenance_watch = None
        self._owner_absent_since = None
        self._maintenance_seen_at = None
        if thawed:
            self._flush_deferred_identity_closes()
            threading.Thread(
                target=self._close_deferred_connections,
                kwargs={"delay": DEFERRED_CLOSE_DELAY_SECONDS},
                name="dailyscreen-core-deferred-close",
                daemon=True,
            ).start()
            self._log("维护切换已中止：恢复业务写入与后台任务")
        else:
            self._log("维护切换已中止，但后台线程未全部停止：退出进程，由宿主重启 Core 恢复")
            threading.Thread(
                target=self._abort_restart, name="dailyscreen-core-abort-restart", daemon=True
            ).start()
        return {
            "frozen": not thawed,
            "thawed": thawed,
            "phase": "rolled-back",
            "tookOver": took_over,
            "restartRequired": not thawed,
            "scheduling": "已恢复行情自动补取与监控" if thawed else "需要重启 Core 后恢复",
        }

    def _abort_restart(self) -> None:
        time.sleep(0.2)
        self.request_shutdown("维护中止需要重启 Core 恢复后台任务")

    def _handover_shutdown(self) -> None:
        time.sleep(0.2)
        self.request_shutdown("运行版本切换交接")

    def _wait_pending_settle(self) -> bool:
        """冻结后等已受理请求结算；使用进入收尾时相同的单一期限语义。"""
        deadline = _now_monotonic() + self.settle_seconds
        with self._settle:
            while self._pending_total > 0:
                remaining = deadline - _now_monotonic()
                if remaining <= 0:
                    return False
                self._settle.wait(remaining)
            return True

    # --- 查询 -------------------------------------------------------------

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
            problem = self._compatibility_problem(connection, self._maintenance_target)
            if problem is not None:
                return (protocol.ERR_MAINTENANCE_INCOMPATIBLE, problem)
            if self._registered >= self.max_connections:
                return (protocol.ERR_TOO_MANY_CONNECTIONS, f"Core 同时只接受 {self.max_connections} 条连接")
            self._registered += 1
            connection._registered = True
            self._last_change = _now_monotonic()
        return None

    @staticmethod
    def _compatibility_problem(connection: _Connection, candidate: dict[str, Any] | None) -> str | None:
        if candidate is None:
            return None
        protocols = candidate.get("protocols") or ()
        capabilities = candidate.get("capabilities") or ()
        required = connection.required_capabilities or protocol.REQUIRED_CAPABILITIES
        if (
            not set(connection.declared_protocols).intersection(protocols)
            or any(capability not in capabilities for capability in required)
        ):
            label = connection.label or connection.client.get("label") or "未知宿主"
            return f"{label} 的协议或必需能力与目标版本 {candidate.get('version')} 不兼容"
        if "runtime-credential" in capabilities and "runtime-credential" not in connection.adapter_capabilities:
            label = connection.label or connection.client.get("label") or "未知宿主"
            return f"请先更新 {label} 的插件以读取新 Core 的用户运行凭据"
        return None

    def _drop(self, connection: _Connection) -> None:
        """移除连接记录；只有登记过的连接才归还登记计数并刷新空闲起点。

        握手被拒或首帧畸形的连接从未登记到 `_registered`，但它们仍在
        `_connections` 里，必须由这里一并移除，否则会永久泄漏。
        """
        with self._lock:
            self._connections.pop(id(connection), None)
            if connection in self._native_operations:
                self._native_disconnected[connection] = _now_monotonic() + 20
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

    def _bind_identity(self, connection: _Connection) -> list[_Connection]:
        # SQLite 登记/断开串行，业务队列和心跳不持有此锁。
        with self._identity_lock:
            if getattr(self.core, "frozen", False):
                connection.deferred_identity = True
                return []
            opened = self.core.open_host_connection(connection.client)
            connection_id = opened["connectionId"]
            connection.connection_id = connection_id
            connection.resume_token = opened["token"]
            connection.resumed = bool(opened.get("resumed"))
            connections = self._identity_connections.setdefault(connection_id, set())
            with self._lock:
                stale = [peer for peer in connections if not peer._superseded and not peer._closed]
                for peer in stale:
                    peer._superseded = True
                connections.add(connection)
            # close() 会回到身份结算路径，必须在锁外关闭旧 socket。
            return stale

    def _maybe_close_identity(self, connection_id: str) -> None:
        """全部承载该身份的 socket 已关闭且已受理帧执行完，才通知 Core 进入宽限。

        断开时间必须晚于最后一条已受理帧的执行：否则结算可能在队列仍执行时把
        还没登记的在途写入当成失败。
        """
        with self._identity_lock:
            connections = self._identity_connections.get(connection_id)
            if connections is None:
                return
            with self._lock:
                connections.difference_update([
                    peer for peer in connections if peer._superseded and peer._closed and peer.pending == 0
                ])
                if any(not peer._closed or peer.pending > 0 for peer in connections):
                    return
            if getattr(self.core, "frozen", False):
                # 冻结期间不写断线记录：这条写入不在备份里，会让摘要校验拒绝恢复。
                # 维护中止时再补写；交班则由候选启动核对接管。
                self._deferred_identity_closes.add(connection_id)
                self._identity_connections.pop(connection_id, None)
                return
            try:
                self.core.close_host_connection(connection_id)
            except Exception as error:
                self._log(f"连接身份结算登记失败：{type(error).__name__}: {error}")
                return
            self._identity_connections.pop(connection_id, None)

    def _ready_frame(self, connection: _Connection | None = None) -> dict[str, Any]:
        selected = connection.protocol_version if connection is not None else protocol.PROTOCOL_VERSION
        frame = {
            "type": protocol.READY_TYPE,
            "protocol": selected,
            "supportedProtocols": list(self.supported_protocols),
            "instanceId": self.instance_id,
            "pid": os.getpid(),
            "dataDir": endpoint.canonical_data_dir(self.data_dir),
            "dbPath": str(self.core.storage.db_path),
            "schemaVersion": self.core.schema_version,
            "python": sys.version.split()[0],
            "runVersion": self.run_version,
            "startedAt": self.core.started_at,
            "capabilities": list(self.capabilities),
            "connections": self.connection_count(),
        }
        if connection is not None and connection.connection_id is not None:
            frame["connectionId"] = connection.connection_id
            frame["resumed"] = connection.resumed
            token = connection.resume_token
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

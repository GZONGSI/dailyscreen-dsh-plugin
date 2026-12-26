"""本机 TCP Core：连接记录、握手、多连接、心跳、有界队列与空闲收尾。

真实进程用例核对宿主实际会遇到的进程边界与记录清理；进程内用例用可控的
阻塞 Core 覆盖「长查询不阻塞心跳」「队列满明确繁忙」与「关闭期间拒收」。
"""

from __future__ import annotations

import json
import os
import socket
import sys
import tempfile
import threading
import time
import unittest
from contextlib import closing
from pathlib import Path
from typing import Any
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dailyscreen_plugin import protocol  # noqa: E402
from dailyscreen_plugin.server import DRAINING, RUNNING, CoreServer, _Connection  # noqa: E402
from dailyscreen_plugin.worker_lock import WorkerLock  # noqa: E402
from support.tcp_client import CoreConnection, CoreProcess, _pid_alive, read_endpoint  # noqa: E402


class _FakeStorage:
    def __init__(self, data_dir: Path) -> None:
        self.db_path = Path(data_dir) / "dailyscreen.sqlite3"


class _BlockingCore:
    """可控 Core：`read()` 阻塞到测试放行，用来观察心跳与队列行为。"""

    def __init__(self, data_dir: Path) -> None:
        self.data_dir = Path(data_dir)
        self.storage = _FakeStorage(data_dir)
        self.schema_version = 1
        self.started_at = "2026-11-28T00:00:00+00:00"
        self.started = threading.Event()
        self.gate = threading.Event()
        self.drained = threading.Event()
        self.opened_connections = 0
        self.closed_connections: list[str] = []

    # --- 协作连接身份（只验证断开结算时点，不碰真实 SQLite） ---

    def open_host_connection(self, client: dict[str, Any]) -> dict[str, Any]:
        self.opened_connections += 1
        return {
            "connectionId": f"conn-test-{self.opened_connections}",
            "token": f"token-{self.opened_connections}",
            "resumed": False,
        }

    def close_host_connection(self, connection_id: str) -> None:
        self.closed_connections.append(connection_id)

    def read(
        self,
        kind: str,
        payload: dict[str, Any] | None = None,
        context: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        self.started.set()
        if not self.gate.wait(10):
            raise AssertionError("测试没有放行阻塞的 Core 读取")
        return {"kind": kind}

    def execute(
        self,
        request_id: str,
        actor: Any,
        command: dict[str, Any],
        context: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        return {"requestId": request_id, "status": "committed", "receipt": {}, "result": {}}

    def receipt(self, request_id: str) -> dict[str, Any]:
        return {"receipt": {}, "result": {}}

    def begin_drain(self) -> None:
        self.drained.set()


class _ServerHarness:
    """进程内 Core 服务 + 真实回环连接。"""

    def __init__(self, data_dir: Path, **options: Any) -> None:
        self.data_dir = data_dir
        self.core = _BlockingCore(data_dir)
        defaults: dict[str, Any] = {
            "run_version": "test-version",
            "idle_seconds": 0.25,
            "settle_seconds": 5.0,
            "connection_idle_seconds": 10.0,
            "connection_queue": 2,
            "total_queue": 4,
        }
        defaults.update(options)
        self.server = CoreServer(self.core, data_dir, **defaults)
        self.server.prepare()
        self.record = read_endpoint(data_dir)
        self.thread = threading.Thread(target=self.server.serve, daemon=True)
        self.thread.start()

    def connect(self, client: dict[str, Any] | None = None) -> CoreConnection:
        return CoreConnection.connect(self.record, client=client)

    def close(self) -> None:
        self.core.gate.set()
        self.server.request_shutdown("测试收尾")
        self.thread.join(timeout=20)


class TcpCoreRealProcessTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name) / "data"
        self.processes: list[CoreProcess] = []

    def tearDown(self) -> None:
        for process in self.processes:
            process.close()

    def start(self, **env: str) -> CoreProcess:
        process = CoreProcess(self.data_dir, env_extra=env)
        self.processes.append(process)
        return process

    def wait_endpoint(self, process: CoreProcess) -> dict[str, Any]:
        return process.endpoint()

    def test_endpoint_published_with_instance_and_token(self) -> None:
        process = self.start()
        record = self.wait_endpoint(process)
        self.assertEqual(record["protocol"], protocol.PROTOCOL_VERSION)
        self.assertTrue(record["instanceId"].startswith("core-"))
        self.assertEqual(record["dataDir"], str(self.data_dir.resolve()))
        self.assertEqual(record["pid"], process.core_pid())
        self.assertEqual(record["runVersion"], "test-version")
        self.assertEqual(record["host"], "127.0.0.1")
        self.assertGreater(record["port"], 0)
        self.assertGreaterEqual(len(record["token"]), 32)
        published = json.loads((self.data_dir / protocol.ENDPOINT_FILE).read_text(encoding="utf-8"))
        self.assertNotIn("token", published)
        self.assertIs(published["runtimeCredential"], True)

        with closing(process.connect()) as connection:
            ready = connection.ready
            self.assertEqual(ready["instanceId"], record["instanceId"])
            self.assertEqual(ready["protocol"], protocol.PROTOCOL_VERSION)
            self.assertEqual(ready["pid"], record["pid"])
            self.assertEqual(ready["capabilities"], list(protocol.CAPABILITIES))
            self.assertEqual(ready["runVersion"], "test-version")

    def test_two_connections_share_facts_and_keep_their_own_responses(self) -> None:
        process = self.start()
        with closing(process.connect(client={"kind": "web"})) as web, closing(
            process.connect(client={"kind": "desktop"})
        ) as desktop:
            first = web.execute("shared-1", "smoke.echo", {"message": "两端共用"})
            self.assertEqual(first["result"]["status"], "committed")
            receipt = desktop.request(
                {"id": "r1", "method": "receipt", "requestId": "shared-1"}
            )
            self.assertTrue(receipt["ok"], receipt)
            self.assertEqual(receipt["result"]["result"]["echo"], "两端共用")

            # 交错发送：每条连接的响应必须只回到自己的连接。
            web.send({"id": "web-1", "method": "read", "kind": "system.status"})
            desktop.send({"id": "desktop-1", "method": "read", "kind": "system.status"})
            web_reply = web.next_frame()
            desktop_reply = desktop.next_frame()
            self.assertEqual(web_reply["id"], "web-1")
            self.assertEqual(desktop_reply["id"], "desktop-1")
            self.assertEqual(web_reply["result"]["workerPid"], process.core_pid())
            self.assertEqual(desktop_reply["result"]["workerPid"], process.core_pid())

    def test_handshake_rejects_bad_credentials_and_mismatches(self) -> None:
        process = self.start()
        record = self.wait_endpoint(process)
        other_dir = Path(self._tmp.name) / "other"
        other_dir.mkdir()

        cases: list[tuple[str, dict[str, Any]]] = [
            ("wrong-token", {"token": "0" * 64}),
            ("wrong-protocol", {"protocol": protocol.PROTOCOL_VERSION + 1}),
            ("wrong-dir", {"dataDir": str(other_dir.resolve())}),
            ("wrong-instance", {"instanceId": "core-not-current"}),
        ]
        for label, override in cases:
            with self.subTest(label=label), closing(
                socket.create_connection(("127.0.0.1", record["port"]), timeout=10)
            ) as sock:
                sock.settimeout(10)
                connection = CoreConnection(sock, {})
                hello = {
                    "id": "hello",
                    "method": "hello",
                    "protocol": protocol.PROTOCOL_VERSION,
                    "token": record["token"],
                    "dataDir": record["dataDir"],
                    **override,
                }
                connection.send(hello)
                frame = connection.next_frame()
                self.assertEqual(frame.get("type"), protocol.STARTUP_ERROR_TYPE)
                self.assertIn(
                    frame["error"]["code"],
                    {
                        protocol.ERR_INVALID_TOKEN,
                        protocol.ERR_PROTOCOL_MISMATCH,
                        protocol.ERR_DIR_MISMATCH,
                        protocol.ERR_INSTANCE_MISMATCH,
                    },
                )

        # 被拒绝的连接不影响正常宿主继续使用同一实例。
        with closing(process.connect()) as connection:
            self.assertEqual(connection.ping()["ok"], True)

    def test_idle_shutdown_clears_endpoint_log_and_lock(self) -> None:
        process = self.start(DAILYSCREEN_CORE_IDLE_SECONDS="0.3")
        record = self.wait_endpoint(process)
        with closing(process.connect()) as connection:
            self.assertTrue(_pid_alive(record["pid"]))
            self.assertTrue(connection.ping()["ok"])
        code = process.wait(timeout=30)
        self.assertEqual(code, 0)
        self.assertFalse(_pid_alive(process.process.pid), "Popen 仍持有句柄，子进程已经退出")
        self.assertFalse((self.data_dir / protocol.ENDPOINT_FILE).exists())
        self.assertFalse((self.data_dir / "worker.lock").exists())
        log = (self.data_dir / protocol.LOG_FILE).read_text(encoding="utf-8")
        self.assertIn("收尾完成", log)
        self.assertIn(record["instanceId"], log)

    def test_reconnect_during_idle_wait_returns_to_the_same_instance(self) -> None:
        process = self.start(DAILYSCREEN_CORE_IDLE_SECONDS="1.5")
        record = self.wait_endpoint(process)
        with closing(process.connect()) as connection:
            instance = connection.ready["instanceId"]
        time.sleep(0.4)
        # 空闲等待期间连接记录仍指向同一实例，重连不需要重新启动。
        self.assertTrue((self.data_dir / protocol.ENDPOINT_FILE).exists())
        with closing(process.connect()) as again:
            self.assertEqual(again.ready["instanceId"], instance)
        self.assertEqual(process.wait(timeout=30), 0)

    def test_connection_idle_timeout_closes_silent_connection(self) -> None:
        process = self.start(DAILYSCREEN_CORE_CONNECTION_IDLE_SECONDS="0.4", DAILYSCREEN_CORE_IDLE_SECONDS="5")
        with closing(process.connect()) as connection:
            with self.assertRaises((EOFError, AssertionError, OSError)):
                connection.next_frame(timeout=5)
        process.shutdown()

    def test_connection_without_heartbeat_survives_the_heartbeat_idle_limit(self) -> None:
        process = self.start(
            DAILYSCREEN_CORE_CAPABILITIES="read,execute,receipt",
            DAILYSCREEN_CORE_CONNECTION_IDLE_SECONDS="0.2",
        )
        with closing(process.connect()) as connection:
            self.assertNotIn("heartbeat", connection.ready["capabilities"])
            time.sleep(0.4)
            self.assertTrue(connection.read("system.status")["ready"])
        process.shutdown()

    @unittest.skipUnless(os.name == "nt", "Windows 的文件共享语义")
    def test_guard_owner_retries_publication_when_old_record_is_temporarily_in_use(self) -> None:
        self.data_dir.mkdir(parents=True)
        record = self.data_dir / protocol.WORKER_LOCK
        record.write_text("{}", encoding="utf-8")
        original_replace = Path.replace
        attempts = 0

        def busy_once(source, target):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise PermissionError("旧记录正在被读取")
            return original_replace(source, target)

        with mock.patch.object(Path, "replace", autospec=True, side_effect=busy_once):
            with closing(WorkerLock(self.data_dir)):
                self.assertEqual(attempts, 2)
                self.assertEqual(json.loads(record.read_text(encoding="utf-8"))["pid"], os.getpid())

    def test_second_process_reports_lock_loser_and_recovers_after_stale_exit(self) -> None:
        winner = self.start()
        record = self.wait_endpoint(winner)

        loser = CoreProcess(self.data_dir, env_extra={"DAILYSCREEN_STARTUP_ATTEMPT": "loser-attempt"})
        code = loser.wait(timeout=30)
        self.assertEqual(code, 1)
        failure = loser.failure()
        self.assertIsNotNone(failure)
        assert failure is not None
        self.assertEqual(failure["attempt"], "loser-attempt")
        self.assertEqual(failure["code"], protocol.ERR_DATA_DIR_BUSY)
        self.assertIn("旧版插件", failure["message"])
        loser.close()

        # 正常退出后同一目录可以启动新实例，实例 ID 必须变化。
        self.assertEqual(winner.shutdown(), 0)
        replacement = CoreProcess(self.data_dir, env_extra={"DAILYSCREEN_RUN_VERSION": "test-version"})
        self.processes.append(replacement)
        new_record = replacement.endpoint()
        self.assertNotEqual(new_record["instanceId"], record["instanceId"])


class TcpCoreInProcessTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name) / "data"
        self.harness = _ServerHarness(self.data_dir)
        self.addCleanup(self.harness.close)

    def test_ping_is_answered_while_business_dispatch_is_busy(self) -> None:
        busy = self.harness.connect(client={"kind": "web"})
        self.addCleanup(busy.close)
        busy.send({"id": "slow", "method": "read", "kind": "system.status"})
        self.assertTrue(self.harness.core.started.wait(5))

        idle = self.harness.connect(client={"kind": "desktop"})
        self.addCleanup(idle.close)
        pinged = idle.ping()
        self.assertTrue(pinged["ok"], pinged)
        self.assertEqual(pinged["result"]["state"], "running")
        self.assertEqual(pinged["result"]["queueDepth"], 1)

        self.harness.core.gate.set()
        reply = busy.next_frame()
        self.assertEqual(reply["id"], "slow")
        self.assertTrue(reply["ok"], reply)

    def test_full_connection_queue_returns_busy_without_blocking_other_host(self) -> None:
        first = self.harness.connect()
        self.addCleanup(first.close)
        first.send({"id": "slow-1", "method": "read", "kind": "system.status"})
        self.assertTrue(self.harness.core.started.wait(5))
        # connection_queue=2：排队中的请求达到上限后，新请求立刻得到 busy。
        first.send({"id": "queued-2", "method": "read", "kind": "system.status"})
        first.send({"id": "over-3", "method": "read", "kind": "system.status"})
        over = first.next_frame()
        self.assertEqual(over["id"], "over-3", "超限的请求应当立刻得到繁忙")
        self.assertFalse(over["ok"])
        self.assertEqual(over["error"]["code"], protocol.ERR_BUSY)

        other = self.harness.connect()
        self.addCleanup(other.close)
        self.assertTrue(other.ping()["ok"])

        self.harness.core.gate.set()
        replies = {first.next_frame()["id"] for _ in range(2)}
        self.assertEqual(replies, {"slow-1", "queued-2"})

    def test_draining_rejects_new_connections_and_waits_for_inflight(self) -> None:
        connection = self.harness.connect()
        connection.send({"id": "slow", "method": "read", "kind": "system.status"})
        self.assertTrue(self.harness.core.started.wait(5))
        record = self.harness.record
        connection.close()
        deadline = time.monotonic() + 10
        while self.harness.server.state != DRAINING and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertEqual(self.harness.server.state, DRAINING)
        # 服务先在锁内拒绝新请求，释放锁后才调用 begin_drain。
        self.assertTrue(self.harness.core.drained.wait(5), "结算在途请求前必须暂停定时任务")

        with closing(socket.create_connection(("127.0.0.1", record["port"]), timeout=10)) as sock:
            sock.settimeout(10)
            late = CoreConnection(sock, {})
            late.send(
                {
                    "id": "hello",
                    "method": "hello",
                    "protocol": protocol.PROTOCOL_VERSION,
                    "token": record["token"],
                    "dataDir": record["dataDir"],
                }
            )
            frame = late.next_frame()
            self.assertEqual(frame.get("type"), protocol.STARTUP_ERROR_TYPE)
            self.assertEqual(frame["error"]["code"], protocol.ERR_CORE_CLOSING)

        self.harness.core.gate.set()
        self.harness.thread.join(timeout=20)
        self.assertFalse(self.harness.thread.is_alive())
        self.assertFalse((self.data_dir / protocol.ENDPOINT_FILE).exists())

    def test_idle_decision_keeps_running_with_registered_connection(self) -> None:
        connection = self.harness.connect()
        self.addCleanup(connection.close)
        self.harness.server._last_change = time.monotonic() - 60.0

        self.assertFalse(self.harness.server._maybe_idle_shutdown())
        self.assertEqual(self.harness.server.state, RUNNING)
        self.assertEqual(self.harness.server.connection_count(), 1)

    def test_idle_decision_drains_when_no_connection_is_registered(self) -> None:
        # 持锁调用，模拟监视线程拿锁的同一时刻；避免后台监视线程先做出同样判定。
        with self.harness.server._lock:
            self.harness.server._last_change = time.monotonic() - 60.0
            self.assertTrue(self.harness.server._maybe_idle_shutdown())
            self.assertEqual(self.harness.server.state, DRAINING)
        self.assertTrue(self.harness.core.drained.is_set(), "进入空闲收尾时必须先暂停定时任务")
        self.assertIsNotNone(self.harness.server._drain_thread)

    def test_rejected_handshakes_are_removed_from_connection_records(self) -> None:
        healthy = self.harness.connect()
        self.addCleanup(healthy.close)
        record = self.harness.record
        for _ in range(5):
            with closing(socket.create_connection(("127.0.0.1", int(record["port"])), timeout=10)) as sock:
                sock.settimeout(10)
                rejected = CoreConnection(sock, {})
                rejected.send(
                    {
                        "id": "hello",
                        "method": "hello",
                        "protocol": protocol.PROTOCOL_VERSION,
                        "token": "0" * 64,
                        "dataDir": record["dataDir"],
                    }
                )
                frame = rejected.next_frame()
                self.assertEqual(frame.get("type"), protocol.STARTUP_ERROR_TYPE)
                self.assertEqual(frame["error"]["code"], protocol.ERR_INVALID_TOKEN)

        # 连接可能读完拒绝帧后稍晚才在服务端收尾；用有界等待而不是固定 sleep。
        deadline = time.monotonic() + 5.0
        while (
            self.harness.server.connection_count() != 1
            or len(self.harness.server._connections) != 1
        ) and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(self.harness.server.connection_count(), 1, "被拒绝的握手不得占用登记计数")
        self.assertEqual(len(self.harness.server._connections), 1, "被拒绝的握手连接必须从记录中移除")


class TcpCoreConnectionSettlementTest(unittest.TestCase):
    """断开结算必须等这条连接已受理的帧执行完，否则会把在途写入提前判失败。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)

    def test_close_waits_for_accepted_frames_before_notifying_core(self) -> None:
        harness = _ServerHarness(Path(self._tmp.name) / "data", settle_seconds=5.0)
        try:
            connection = harness.connect(
                client={"kind": "test", "profileKey": "profile-a", "label": "宿主 A"}
            )
            connection_id = connection.ready.get("connectionId")
            self.assertIsInstance(connection_id, str)
            connection.send({"id": "slow", "method": "read", "kind": "system.status"})
            self.assertTrue(harness.core.started.wait(5.0), "阻塞读取应当已被分发线程领取")
            connection.close()
            time.sleep(0.3)
            self.assertEqual(
                harness.core.closed_connections,
                [],
                "连接 socket 已关闭，但已受理的帧还没执行完，不能开始宽限结算",
            )
            harness.core.gate.set()
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline and not harness.core.closed_connections:
                time.sleep(0.02)
            self.assertEqual(harness.core.closed_connections, [connection_id])
        finally:
            harness.core.gate.set()
            harness.close()


class TcpCoreQueueLockTest(unittest.TestCase):
    """繁忙回包不能在持有服务锁时等待连接关闭锁。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name) / "data"
        self.core = _BlockingCore(self.data_dir)
        self.server = CoreServer(self.core, self.data_dir, settle_seconds=1.0)
        self.connections: list[_Connection] = []
        self.sockets: list[socket.socket] = []

    def tearDown(self) -> None:
        for connection in self.connections:
            connection.close()
            connection._reader.close()
        for sock in self.sockets:
            sock.close()

    def _connection(self, peer_port: int) -> _Connection:
        left, right = socket.socketpair()
        self.sockets.append(right)
        connection = _Connection(self.server, left, ("127.0.0.1", peer_port))
        self.connections.append(connection)
        with self.server._lock:
            self.server._connections[id(connection)] = connection
        return connection

    def test_replacing_socket_does_not_hold_service_lock_or_accept_old_frames(self) -> None:
        old = self._connection(1)
        successor = self._connection(2)
        healthy = self._connection(3)
        self.core.open_host_connection = lambda client: {"connectionId": "same", "token": "latest", "resumed": True}
        old.client = successor.client = {"profileKey": "same-profile"}
        self.assertIsNone(old._bind_identity())

        old._close_lock.acquire()
        thread = threading.Thread(target=successor._bind_identity, daemon=True)
        try:
            thread.start()
            deadline = time.monotonic() + 2
            while not old._superseded and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertTrue(old._superseded)
            self.assertTrue(thread.is_alive())
            self.assertTrue(self.server._lock.acquire(timeout=1))
            self.server._lock.release()
            self.server.submit(old, {"id": "too-late", "method": "read"})
            self.server.submit(healthy, {"id": "healthy", "method": "read"})
            self.assertEqual(self.server.pending_total(), 1)
            self.assertEqual(old.pending, 0)
        finally:
            old._close_lock.release()
            thread.join(timeout=2)
        self.assertFalse(thread.is_alive())
        self.assertEqual(self.core.closed_connections, [])
        successor.close()
        self.assertEqual(self.core.closed_connections, ["same"])

    def test_disconnect_is_saved_before_checking_resume(self) -> None:
        old, successor = self._connection(1), self._connection(2)
        closed = threading.Event()
        allow_close = threading.Event()
        events: list[str] = []

        def open_identity(client: dict[str, Any]) -> dict[str, Any]:
            events.append("open")
            return {"connectionId": "same", "token": "latest", "resumed": len(events) > 1}

        def close_identity(connection_id: str) -> None:
            closed.set()
            allow_close.wait(3)
            events.append("close")

        self.core.open_host_connection = open_identity
        self.core.close_host_connection = close_identity
        old.client = successor.client = {"profileKey": "same-profile"}
        self.assertIsNone(old._bind_identity())
        closing = threading.Thread(target=old.close, daemon=True)
        opening = threading.Thread(target=successor._bind_identity, daemon=True)
        closing.start()
        try:
            self.assertTrue(closed.wait(2))
            opening.start()
            opening.join(timeout=0.2)
            self.assertEqual(events, ["open"])
        finally:
            allow_close.set()
            closing.join(timeout=2)
            if opening.ident is not None:
                opening.join(timeout=2)
        self.assertEqual(events, ["open", "close", "open"])

    def test_busy_close_does_not_block_other_connection_on_service_lock(self) -> None:
        first = self._connection(1)
        second = self._connection(2)
        # first 的出站队列已满：submit 的繁忙回包会进入 close()，并停在
        # _close_lock 上；此时另一条连接仍必须能拿到服务锁。
        first.pending = self.server.connection_queue

        class RejectingWriter:
            def offer(self, payload: bytes) -> bool:
                return False

            def close(self) -> None:
                return None

        first._writer = RejectingWriter()  # type: ignore[assignment]

        first._close_lock.acquire()
        try:
            first_submit = threading.Thread(
                target=self.server.submit, args=(first, {"id": "busy", "method": "read"})
            )
            first_submit.start()
            time.sleep(0.2)
            self.assertTrue(first_submit.is_alive(), "first 应当停在连接关闭路径")

            second_submit = threading.Thread(
                target=self.server.submit,
                args=(second, {"id": "healthy", "method": "read", "kind": "system.status"}),
            )
            second_submit.start()
            second_submit.join(timeout=2.0)
            self.assertFalse(
                second_submit.is_alive(),
                "单条连接关闭时，另一条连接不能被服务锁挡住",
            )
            self.assertEqual(self.server.pending_total(), 1)
            self.assertEqual(self.server._queue.qsize(), 1)
        finally:
            first._close_lock.release()
            first_submit.join(timeout=5.0)


class TcpCoreSettleDeadlineTest(unittest.TestCase):
    """结算总期限只从进入 DRAINING 起算一次，最终清理不得再等一轮。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name) / "data"
        self.core = _BlockingCore(self.data_dir)
        self.server = CoreServer(self.core, self.data_dir, settle_seconds=0.4)

    def test_final_cleanup_reuses_drain_deadline(self) -> None:
        # 没有分发线程消费：模拟接近期限仍未结算的在途请求。
        self.server._pending_total = 1
        self.server.request_shutdown("测试收尾")
        drain = self.server._drain_thread
        self.assertIsNotNone(drain)
        assert drain is not None
        drain.join(timeout=3.0)
        self.assertFalse(drain.is_alive())

        started = time.monotonic()
        self.server._shutdown()
        elapsed = time.monotonic() - started
        self.assertLess(
            elapsed,
            0.2,
            f"第一轮结算期限到期后，最终清理又等了 {elapsed:.2f}s；总期限不能被重置",
        )


class TcpCoreIdleRaceTest(unittest.TestCase):
    """空闲判定与握手登记并发时的不变量：拿到 ready 的连接绝不被同一次判定收尾。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)

    def test_idle_decision_never_drains_a_connection_that_just_registered(self) -> None:
        for round_index in range(10):
            with self.subTest(round=round_index):
                harness = _ServerHarness(
                    Path(self._tmp.name) / f"race-{round_index}" / "data",
                    # 监视线程先不参与判定，由测试在同一位置并发触发；收尾结算期留足
                    # 窗口，让先进入 DRAINING 时那条连接能收到 core-closing。
                    idle_seconds=3600.0,
                    settle_seconds=5.0,
                )
                try:
                    self._run_race_round(harness)
                finally:
                    harness.core.gate.set()
                    harness.close()

    def _run_race_round(self, harness: _ServerHarness) -> None:
        # 先让分发线程卡在一个已受理请求上：空闲判定一旦进入 DRAINING，结算期
        # 保持监听与已接受连接可用，握手方因此总能收到 core-closing。
        busy = harness.connect(client={"kind": "race-busy"})
        busy.send({"id": "slow", "method": "read", "kind": "system.status"})
        self.assertTrue(harness.core.started.wait(5), "阻塞 Core 读取没有开始")
        busy.close()
        deadline = time.monotonic() + 5.0
        while harness.server.connection_count() != 0 and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(harness.server.connection_count(), 0)
        while harness.server._connections and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertFalse(harness.server._connections)

        harness.server._last_change = time.monotonic() - 60.0
        harness.server.idle_seconds = 0.05

        record = harness.record
        race_socket = socket.create_connection(("127.0.0.1", int(record["port"])), timeout=10)
        race_socket.settimeout(10)
        client = CoreConnection(race_socket, {})
        try:
            # 等 accept 循环真正接收这条连接（尚未发送 hello、尚未登记）。
            deadline = time.monotonic() + 5.0
            while not harness.server._connections and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertTrue(harness.server._connections, "服务端没有接受竞态连接")

            barrier = threading.Barrier(2)
            outcome: dict[str, Any] = {}

            def handshake() -> None:
                barrier.wait(timeout=10)
                try:
                    client.send(self._hello_frame(record))
                    outcome["frame"] = client.next_frame(timeout=10)
                except (EOFError, OSError, AssertionError) as error:
                    outcome["error"] = error

            thread = threading.Thread(target=handshake, name="race-handshake", daemon=True)
            thread.start()
            try:
                barrier.wait(timeout=10)
                drained = harness.server._maybe_idle_shutdown()
            finally:
                thread.join(timeout=15)
            self.assertFalse(thread.is_alive(), "握手线程没有在期限内结束")

            frame = outcome.get("frame")
            if frame is not None and frame.get("type") == protocol.READY_TYPE:
                # 握手先登记：同一次空闲判定必须看到计数 > 0 并保持 RUNNING。
                self.assertEqual(
                    harness.server.state,
                    RUNNING,
                    "刚完成握手的连接不能被同一次空闲判定推进 DRAINING",
                )
                self.assertFalse(drained)
            else:
                # 空闲判定先进入 DRAINING：这条握手必须被明确拒绝为 core-closing。
                self.assertEqual(harness.server.state, DRAINING, "握手失败只能发生在已进入收尾的实例")
                self.assertIsNotNone(frame, f"进入收尾时必须先收到 core-closing：{outcome.get('error')!r}")
                assert frame is not None
                self.assertEqual(frame.get("type"), protocol.STARTUP_ERROR_TYPE)
                self.assertEqual(frame["error"]["code"], protocol.ERR_CORE_CLOSING)
        finally:
            client.close()

    @staticmethod
    def _hello_frame(record: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": "hello",
            "method": "hello",
            "protocol": protocol.PROTOCOL_VERSION,
            "token": record["token"],
            "dataDir": record["dataDir"],
            "instanceId": record["instanceId"],
            "client": {"kind": "race", "pid": os.getpid(), "version": "test"},
        }


if __name__ == "__main__":
    unittest.main()

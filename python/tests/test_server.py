"""本机 TCP Core：连接记录、握手、多连接、心跳、有界队列与空闲收尾。

真实进程用例核对宿主实际会遇到的进程边界与记录清理；进程内用例用可控的
阻塞 Core 覆盖「长查询不阻塞心跳」「队列满明确繁忙」与「关闭期间拒收」。
"""

from __future__ import annotations

import json
import socket
import sys
import tempfile
import threading
import time
import unittest
from contextlib import closing
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dailyscreen_plugin import protocol  # noqa: E402
from dailyscreen_plugin.server import DRAINING, CoreServer  # noqa: E402
from support.tcp_client import CoreConnection, CoreProcess  # noqa: E402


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
        self.drained = False

    def read(self, kind: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        self.started.set()
        if not self.gate.wait(10):
            raise AssertionError("测试没有放行阻塞的 Core 读取")
        return {"kind": kind}

    def execute(self, request_id: str, actor: Any, command: dict[str, Any]) -> dict[str, Any]:
        return {"requestId": request_id, "status": "committed", "receipt": {}, "result": {}}

    def receipt(self, request_id: str) -> dict[str, Any]:
        return {"receipt": {}, "result": {}}

    def begin_drain(self) -> None:
        self.drained = True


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
        self.record = json.loads((data_dir / protocol.ENDPOINT_FILE).read_text(encoding="utf-8"))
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
            self.assertTrue(connection.ping()["ok"])
        code = process.wait(timeout=30)
        self.assertEqual(code, 0)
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
        self.assertTrue(self.harness.core.drained, "进入收尾时必须先暂停定时任务")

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


if __name__ == "__main__":
    unittest.main()

"""握手协商：协议集合、必需能力与可选能力。

Core 与宿主不再要求协议版本完全相等：两端各自声明支持的集合，取交集最高项；
必需能力缺一项就明确拒绝并列出缺口，可选能力缺失只影响对应入口。这里用真实
Core 服务与回环 socket 核对线上帧形状，而不是只测纯函数。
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
from dailyscreen_plugin.core import Core  # noqa: E402
from dailyscreen_plugin.server import RUNNING, CoreServer  # noqa: E402
from support.tcp_client import read_endpoint  # noqa: E402


class NegotiationTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name) / "data"
        self.core = Core(self.data_dir, start_background=False, market_auto=False)
        self.core.begin_business()
        self.addCleanup(self.core.close)
        self.server = CoreServer(
            self.core,
            self.data_dir,
            run_version="negotiation",
            idle_seconds=30.0,
            settle_seconds=2.0,
            capabilities=("read", "execute", "receipt", "heartbeat", "multi-connection"),
        )
        self.server.prepare()
        self.record = read_endpoint(self.data_dir)
        self.thread = threading.Thread(target=self.server.serve, daemon=True)
        self.thread.start()
        self.addCleanup(self._stop)

    def _stop(self) -> None:
        try:
            self.server.request_shutdown("测试收尾")
        except Exception:
            pass
        self.thread.join(timeout=10)

    def handshake(self, **overrides: Any) -> tuple[dict[str, Any], socket.socket]:
        sock = socket.create_connection(("127.0.0.1", int(self.record["port"])), timeout=10)
        sock.settimeout(10)
        frame: dict[str, Any] = {
            "id": "hello",
            "method": "hello",
            "protocol": protocol.PROTOCOL_VERSION,
            "token": self.record["token"],
            "dataDir": self.record["dataDir"],
            "instanceId": self.record["instanceId"],
            "client": {"kind": "test", "pid": 1, "version": "0.0.0"},
        }
        frame.update(overrides)
        sock.sendall((json.dumps(frame, ensure_ascii=False) + "\n").encode("utf-8"))
        buffer = b""
        deadline = time.monotonic() + 10
        while b"\n" not in buffer:
            if time.monotonic() > deadline:
                sock.close()
                raise AssertionError("握手没有响应")
            chunk = sock.recv(65536)
            if not chunk:
                sock.close()
                raise AssertionError("握手连接被关闭")
            buffer += chunk
        return json.loads(buffer.split(b"\n", 1)[0]), sock

    def test_protocol_sets_negotiate_highest_common_version(self) -> None:
        reply, sock = self.handshake(protocols=[1, 2])
        with closing(sock):
            self.assertEqual(reply["type"], protocol.READY_TYPE, reply)
            self.assertEqual(reply["protocol"], 2)
            self.assertEqual(reply["supportedProtocols"], list(protocol.SUPPORTED_PROTOCOLS))
            # 维护兼容性核对要看宿主声明的完整集合，不能只看协商出的最高项：
            # 宿主声明 [1, 2] 时，仅支持协议 1 的兼容候选仍可接替。
            sock.sendall(
                (json.dumps({
                    "id": "status",
                    "method": "maintenance",
                    "action": "status",
                }, ensure_ascii=False) + "\n").encode("utf-8")
            )
            buffer = b""
            deadline = time.monotonic() + 10
            while b"\n" not in buffer:
                self.assertLess(time.monotonic(), deadline, "维护状态没有响应")
                chunk = sock.recv(65536)
                self.assertTrue(chunk, "维护状态连接被关闭")
                buffer += chunk
            status = json.loads(buffer.split(b"\n", 1)[0])
            self.assertTrue(status["ok"], status)
            clients = status["result"]["clients"]
            self.assertEqual(len(clients), 1)
            self.assertEqual(clients[0]["protocols"], [1, 2])
            self.assertEqual(clients[0]["protocol"], 2)

    def test_disjoint_protocol_is_a_reported_startup_error(self) -> None:
        reply, sock = self.handshake(protocols=[1, 3])
        with closing(sock):
            self.assertEqual(reply["type"], protocol.STARTUP_ERROR_TYPE, reply)
            self.assertEqual(reply["error"]["code"], protocol.ERR_PROTOCOL_MISMATCH)
            self.assertEqual(reply["details"]["supportedProtocols"], list(protocol.SUPPORTED_PROTOCOLS))
            self.assertEqual(reply["details"]["clientProtocols"], [1, 3])
            self.assertEqual(reply["details"]["runVersion"], "negotiation")

    def test_missing_required_capability_names_the_gap(self) -> None:
        reply, sock = self.handshake(protocols=[2], requiredCapabilities=["read", "version-switch"])
        with closing(sock):
            self.assertEqual(reply["type"], protocol.STARTUP_ERROR_TYPE, reply)
            self.assertEqual(reply["error"]["code"], protocol.ERR_CAPABILITY_MISSING)
            self.assertEqual(reply["details"]["missing"], ["version-switch"])
            self.assertNotIn("version-switch", reply["details"]["capabilities"])

    def test_optional_capability_missing_still_connects(self) -> None:
        reply, sock = self.handshake(protocols=[2], requiredCapabilities=["read", "execute", "receipt"])
        with closing(sock):
            self.assertEqual(reply["type"], protocol.READY_TYPE, reply)
            self.assertNotIn("version-switch", reply["capabilities"])
            self.assertEqual(self.server.state, RUNNING)


if __name__ == "__main__":
    unittest.main()

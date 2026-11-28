"""worker 主循环：握手、一帧一答、坏输入不拖垮进程、断开即收尾。"""

from __future__ import annotations

import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from dailyscreen_plugin import protocol  # noqa: E402
from dailyscreen_plugin.core import Core  # noqa: E402
from dailyscreen_plugin.transport import encode_frame  # noqa: E402
from dailyscreen_plugin.worker import Worker  # noqa: E402


class _BrokenStream:
    """模拟宿主已经关闭管道。"""

    def write(self, _data: bytes) -> int:
        raise BrokenPipeError("管道已关闭")

    def flush(self) -> None:
        raise BrokenPipeError("管道已关闭")


class WorkerTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name) / "data"
        self.core = Core(self.data_dir)
        self.addCleanup(self.core.close)

    def _run(self, frames: list[dict] | bytes) -> tuple[int, list[dict], str]:
        payload = frames if isinstance(frames, bytes) else b"".join(encode_frame(f) for f in frames)
        stdout = io.BytesIO()
        stderr = io.StringIO()
        code = Worker(self.core, stdin=io.BytesIO(payload), stdout=stdout, stderr=stderr).serve()
        replies = [json.loads(line) for line in stdout.getvalue().decode("utf-8").splitlines()]
        return code, replies, stderr.getvalue()

    def test_handshake_then_eof_exits_cleanly(self) -> None:
        code, replies, stderr = self._run([])
        self.assertEqual(code, 0)
        self.assertEqual(len(replies), 1)
        ready = replies[0]
        self.assertEqual(ready["type"], protocol.READY_TYPE)
        self.assertEqual(ready["protocol"], protocol.PROTOCOL_VERSION)
        self.assertEqual(ready["dataDir"], str(self.data_dir))
        self.assertEqual(ready["capabilities"], list(protocol.CAPABILITIES))
        self.assertIn("stdin EOF", stderr)

    def test_request_reply_correlation(self) -> None:
        code, replies, _ = self._run(
            [
                {"id": "t1", "method": "read", "kind": "system.status"},
                {"id": "t2", "method": "execute", "requestId": "req-1", "actor": {"id": "tester"}, "command": {"name": "smoke.echo", "input": {"message": "hi"}}},
                {"id": "t3", "method": "receipt", "requestId": "req-1"},
                {"id": "t4", "method": "shutdown"},
            ]
        )
        self.assertEqual(code, 0)
        self.assertEqual(replies[0]["type"], protocol.READY_TYPE)
        self.assertEqual([reply["id"] for reply in replies[1:]], ["t1", "t2", "t3", "t4"])
        self.assertTrue(replies[1]["ok"])
        self.assertTrue(replies[2]["ok"])
        self.assertEqual(replies[2]["result"]["status"], "committed")
        self.assertEqual(replies[3]["result"]["receipt"]["requestId"], "req-1")
        self.assertEqual(replies[4]["result"], {"stopped": True})

    def test_frame_without_id_gets_a_protocol_error(self) -> None:
        # 没有 id 就无法关联一问一答：回一条 id 为空的协议错误，但进程继续服务。
        code, replies, stderr = self._run(
            [{"method": "read", "kind": "system.status"}, {"id": "t1", "method": "read", "kind": "system.status"}]
        )
        self.assertEqual(code, 0)
        self.assertEqual([reply["id"] for reply in replies[1:]], ["", "t1"])
        self.assertEqual(replies[1]["error"]["code"], protocol.ERR_PROTOCOL)
        self.assertTrue(replies[2]["ok"])
        self.assertIn("缺少 id", stderr)

    def test_bad_frame_fails_the_process_with_protocol_error(self) -> None:
        code, replies, _ = self._run(b'{"id":"t1",\n')
        self.assertEqual(code, 3)
        self.assertEqual(replies[-1]["error"]["code"], protocol.ERR_PROTOCOL)

    def test_domain_error_does_not_stop_the_loop(self) -> None:
        code, replies, _ = self._run(
            [
                {"id": "t1", "method": "no.such.method"},
                {"id": "t2", "method": "read", "kind": "system.status"},
            ]
        )
        self.assertEqual(code, 0)
        self.assertEqual(replies[1]["error"]["code"], protocol.ERR_UNKNOWN_METHOD)
        self.assertTrue(replies[2]["ok"])

    def test_oversized_response_becomes_an_error_frame_instead_of_killing_the_worker(self) -> None:
        big = {"padding": "x" * (protocol.MAX_FRAME_BYTES + 1024)}
        with mock.patch.object(self.core, "read", side_effect=[big, {"small": True}]):
            code, replies, stderr = self._run(
                [
                    {"id": "t1", "method": "read", "kind": "system.status"},
                    {"id": "t2", "method": "read", "kind": "system.status"},
                ]
            )
        self.assertEqual(code, 0)
        self.assertEqual(replies[1]["id"], "t1")
        self.assertEqual(replies[1]["error"]["code"], protocol.ERR_RESPONSE_TOO_LARGE)
        # 一帧超限只影响这一帧：worker 继续服务，宿主不必重启它。
        self.assertTrue(replies[2]["ok"])
        self.assertIn("响应超限", stderr)

    def test_closed_stdout_is_treated_as_disconnect(self) -> None:
        worker = Worker(self.core, stdin=io.BytesIO(b"{}"), stdout=_BrokenStream(), stderr=io.StringIO())
        self.assertEqual(worker.serve(), 0)


if __name__ == "__main__":
    unittest.main()

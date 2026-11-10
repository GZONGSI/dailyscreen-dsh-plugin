"""Core 的组合面：读、执行、回执，以及重启后事实仍然一致。"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from dailyscreen_plugin import protocol  # noqa: E402
from dailyscreen_plugin.core import MAX_MESSAGE_CHARS, Core, CoreError  # noqa: E402
from dailyscreen_plugin.storage import SCHEMA_VERSION  # noqa: E402


class CoreTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name) / "data"
        self.core = Core(self.data_dir)
        self.addCleanup(self.core.close)

    def test_status_reports_worker_identity_and_empty_store(self) -> None:
        status = self.core.read("system.status")
        self.assertTrue(status["ready"])
        self.assertEqual(status["protocol"], protocol.PROTOCOL_VERSION)
        self.assertEqual(status["workerPid"], os.getpid())
        self.assertEqual(status["dataDir"], str(self.data_dir))
        self.assertEqual(status["schemaVersion"], SCHEMA_VERSION)
        self.assertEqual(status["receipts"], 0)

    def test_execute_commits_receipt_and_replays_same_request(self) -> None:
        command = {"name": "smoke.echo", "input": {"message": "你好"}}
        first = self.core.execute("req-1", "tester", command)
        self.assertEqual(first["status"], "committed")
        self.assertEqual(first["result"]["echo"], "你好")
        self.assertEqual(first["receipt"]["requestId"], "req-1")
        self.assertEqual(first["receipt"]["commandName"], "smoke.echo")
        self.assertEqual(first["receipt"]["actorId"], "tester")

        second = self.core.execute("req-1", "tester", command)
        self.assertEqual(second["status"], "replayed")
        self.assertEqual(second["result"]["echo"], "你好")
        self.assertEqual(second["receipt"]["createdAt"], first["receipt"]["createdAt"])
        self.assertEqual(self.core.read("system.status")["receipts"], 1)

    def test_same_request_id_with_other_content_is_refused(self) -> None:
        self.core.execute("req-dup", "tester", {"name": "smoke.echo", "input": {"message": "原内容"}})

        with self.assertRaises(CoreError) as changed_input:
            self.core.execute("req-dup", "tester", {"name": "smoke.echo", "input": {"message": "改掉"}})
        self.assertEqual(changed_input.exception.code, protocol.ERR_REQUEST_CONFLICT)

        with self.assertRaises(CoreError) as changed_actor:
            self.core.execute("req-dup", "other", {"name": "smoke.echo", "input": {"message": "原内容"}})
        self.assertEqual(changed_actor.exception.code, protocol.ERR_REQUEST_CONFLICT)

        self.assertEqual(self.core.read("system.status")["receipts"], 1)

    def test_receipt_readback_and_missing_receipt(self) -> None:
        with self.assertRaises(CoreError) as missing:
            self.core.receipt("nope")
        self.assertEqual(missing.exception.code, protocol.ERR_RECEIPT_NOT_FOUND)

        self.core.execute("req-2", "tester", {"name": "smoke.echo", "input": {"message": "x"}})
        found = self.core.receipt("req-2")
        self.assertEqual(found["receipt"]["requestId"], "req-2")
        self.assertEqual(found["result"]["echo"], "x")

    def test_invalid_calls_are_rejected_with_codes(self) -> None:
        cases = (
            ("", {"name": "smoke.echo"}, protocol.ERR_INVALID_REQUEST_ID),
            ("req-3", {"name": ""}, protocol.ERR_INVALID_COMMAND),
            ("req-3", {"name": "missing.command"}, protocol.ERR_UNKNOWN_COMMAND),
            ("req-4", {"name": "smoke.echo", "input": {"message": "x" * (MAX_MESSAGE_CHARS + 1)}}, protocol.ERR_INVALID_INPUT),
            ("req-5", {"name": "smoke.echo", "input": {"message": 42}}, protocol.ERR_INVALID_INPUT),
        )
        for request_id, command, expected in cases:
            with self.subTest(command=command), self.assertRaises(CoreError) as caught:
                self.core.execute(request_id, "tester", command)
            self.assertEqual(caught.exception.code, expected)

        with self.assertRaises(CoreError) as unknown_kind:
            self.core.read("market.quotes")
        self.assertEqual(unknown_kind.exception.code, protocol.ERR_UNKNOWN_READ_KIND)

    def test_facts_survive_worker_restart(self) -> None:
        command = {"name": "smoke.echo", "input": {"message": "persist"}}
        self.core.execute("req-6", "tester", command)
        self.core.close()

        restarted = Core(self.data_dir)
        self.addCleanup(restarted.close)
        replayed = restarted.execute("req-6", "tester", command)
        self.assertEqual(replayed["status"], "replayed")
        self.assertEqual(replayed["result"]["echo"], "persist")
        self.assertEqual(replayed["receipt"]["actorId"], "tester")
        self.assertEqual(restarted.read("system.status")["receipts"], 1)


    def test_close_releases_only_its_own_worker_lock(self) -> None:
        lock = self.data_dir / protocol.WORKER_LOCK
        lock.write_text(json.dumps({"pid": os.getpid(), "hostPid": 1}), encoding="utf-8")
        self.core.close()
        self.assertFalse(lock.exists(), "worker 退出时应清掉自己的锁")

        foreign = Core(self.data_dir)
        self.addCleanup(foreign.close)
        lock.write_text(json.dumps({"pid": os.getpid() + 100000, "hostPid": 1}), encoding="utf-8")
        foreign.close()
        self.assertTrue(lock.exists(), "别的进程的锁不能被误删")


if __name__ == "__main__":
    unittest.main()

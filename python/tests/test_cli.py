"""真实进程边界：`python -m dailyscreen_plugin` 的自检与协议往返。"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src"
sys.path.insert(0, str(SRC))

from dailyscreen_plugin import protocol  # noqa: E402

ARGS = [sys.executable, "-m", "dailyscreen_plugin"]


def _env() -> dict[str, str]:
    return {**os.environ, "PYTHONPATH": str(SRC), "PYTHONIOENCODING": "utf-8"}


class CliTest(unittest.TestCase):
    def test_check_without_data_dir_names_the_missing_input(self) -> None:
        proc = subprocess.run(
            [*ARGS, "--check"], capture_output=True, text=True, encoding="utf-8", env=_env(), timeout=120
        )
        self.assertEqual(proc.returncode, 2, proc.stderr)
        report = json.loads(proc.stdout)
        self.assertFalse(report["ok"])
        self.assertTrue(report["reasons"])

    def test_check_reports_ready_for_writable_dir(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp) / "data"
            proc = subprocess.run(
                [*ARGS, "--check", "--data-dir", str(data_dir)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                env=_env(),
                timeout=120,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            report = json.loads(proc.stdout)
            self.assertTrue(report["ok"], report["reasons"])
            self.assertEqual(report["dataDir"], str(data_dir))
            self.assertTrue(report["writable"])
            self.assertTrue(report["sqliteOk"])


class ProtocolLoopTest(unittest.TestCase):
    def test_concurrent_start_and_recovery_after_forced_exit(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp) / "data"
            args = [*ARGS, "--stdio", "--data-dir", str(data_dir)]
            processes: list[subprocess.Popen[str]] = []

            def start() -> subprocess.Popen[str]:
                proc = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=subprocess.PIPE, text=True, encoding="utf-8", env=_env())
                processes.append(proc)
                return proc

            try:
                first, second = start(), start()
                frames = [(proc, self._read(proc)) for proc in (first, second)]
                ready = [(proc, frame) for proc, frame in frames if frame["type"] == "ready"]
                self.assertEqual(len(ready), 1, frames)
                loser, error = next((proc, frame) for proc, frame in frames if frame["type"] == "startup-error")
                self.assertEqual(error["error"]["code"], "data-dir-busy")
                self.assertEqual(loser.wait(timeout=10), 1)
                winner, frame = ready[0]
                lock = data_dir / protocol.WORKER_LOCK
                self.assertEqual(json.loads(lock.read_text(encoding="utf-8"))["pid"], frame["pid"])
                winner.kill()
                winner.wait(timeout=10)
                replacement = start()
                self.assertEqual(self._read(replacement)["type"], "ready")
                assert replacement.stdin is not None
                replacement.stdin.close()
                self.assertEqual(replacement.wait(timeout=10), 0)
                self.assertFalse(lock.exists())
            finally:
                for proc in processes:
                    if proc.poll() is None:
                        proc.kill()
                        proc.wait(timeout=10)
                    for stream in (proc.stdin, proc.stdout, proc.stderr):
                        if stream is not None:
                            stream.close()

    def test_execute_then_replay_then_eof_exit(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp) / "data"
            proc = subprocess.Popen(
                [*ARGS, "--stdio", "--data-dir", str(data_dir)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                env=_env(),
            )
            try:
                ready = self._read(proc)
                self.assertEqual(ready["type"], "ready")
                self.assertEqual(ready["dataDir"], str(data_dir))

                self._write(proc, {"id": "t1", "method": "execute", "requestId": "req-1", "actor": {"id": "tester"}, "command": {"name": "smoke.echo", "input": {"message": "跨进程"}}})
                first = self._read(proc)
                self.assertTrue(first["ok"], first)
                self.assertEqual(first["result"]["status"], "committed")
                self.assertEqual(first["result"]["result"]["echo"], "跨进程")

                # 同一个 requestId 同一份内容：重放既成事实，不重复执行
                self._write(proc, {"id": "t2", "method": "execute", "requestId": "req-1", "actor": {"id": "tester"}, "command": {"name": "smoke.echo", "input": {"message": "跨进程"}}})
                second = self._read(proc)
                self.assertEqual(second["result"]["status"], "replayed")
                self.assertEqual(second["result"]["result"]["echo"], "跨进程")

                # 同一个 requestId 换了内容：必须拒绝，绝不悄悄改写事实
                self._write(proc, {"id": "t3", "method": "execute", "requestId": "req-1", "actor": {"id": "tester"}, "command": {"name": "smoke.echo", "input": {"message": "第二次"}}})
                conflict = self._read(proc)
                self.assertFalse(conflict["ok"], conflict)
                self.assertEqual(conflict["error"]["code"], protocol.ERR_REQUEST_CONFLICT)

                # 关闭 stdin 等于宿主"优雅收尾"：worker 读到 EOF 后自己退出
                proc.stdin.close()
                self.assertEqual(proc.wait(timeout=120), 0)
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=30)
                for stream in (proc.stdout, proc.stderr):
                    if stream is not None:
                        stream.close()

    @staticmethod
    def _write(proc: subprocess.Popen[str], frame: dict) -> None:
        assert proc.stdin is not None
        proc.stdin.write(json.dumps(frame, ensure_ascii=False) + "\n")
        proc.stdin.flush()

    @staticmethod
    def _read(proc: subprocess.Popen[str]) -> dict:
        assert proc.stdout is not None
        line = proc.stdout.readline()
        if not line:
            raise AssertionError("worker 没有回帧就退出了")
        return json.loads(line)


if __name__ == "__main__":
    unittest.main()

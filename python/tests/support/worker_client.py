"""测试用的真实 worker 客户端：按宿主同样的 JSONL 帧驱动 `python -m dailyscreen_plugin`。

只用于测试：把 worker 当成一个真实子进程启动，读取它的握手帧与响应帧，
这样恢复用例核对的是宿主实际会走的那条协议与进程边界。
"""

from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any

PYTHON_SRC = Path(__file__).resolve().parents[2] / "src"


class WorkerProcess:
    """一个受管 worker 子进程；`request()` 发一帧并等它自己的响应帧。"""

    def __init__(
        self,
        data_dir: Path,
        *,
        script: Path | None = None,
        env_extra: dict[str, str] | None = None,
        timeout: float = 60.0,
    ) -> None:
        env = dict(os.environ)
        env["PYTHONPATH"] = str(PYTHON_SRC)
        env["PYTHONIOENCODING"] = "utf-8"
        env["PYTHONUNBUFFERED"] = "1"
        env.pop("DAILYSCREEN_NOW", None)
        env.update(env_extra or {})
        argv = (
            [sys.executable, "-m", "dailyscreen_plugin", "--stdio", "--data-dir", str(data_dir)]
            if script is None
            else [sys.executable, str(script), str(data_dir)]
        )
        self.timeout = timeout
        self.stderr_lines: list[str] = []
        self._frames: queue.Queue[dict[str, Any] | None] = queue.Queue()
        self.process = subprocess.Popen(
            argv,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            cwd=str(PYTHON_SRC.parents[1]),
        )
        threading.Thread(target=self._pump_stdout, daemon=True).start()
        threading.Thread(target=self._pump_stderr, daemon=True).start()

    def _pump_stdout(self) -> None:
        assert self.process.stdout is not None
        for line in self.process.stdout:
            if line.strip():
                self._frames.put(json.loads(line.decode("utf-8")))
        self._frames.put(None)

    def _pump_stderr(self) -> None:
        assert self.process.stderr is not None
        for line in self.process.stderr:
            self.stderr_lines.append(line.decode("utf-8", "replace").rstrip())

    def next_frame(self, timeout: float | None = None) -> dict[str, Any]:
        frame = self._frames.get(timeout=timeout if timeout is not None else self.timeout)
        if frame is None:
            raise EOFError(f"worker 已退出（exitCode={self.process.poll()}）\n" + "\n".join(self.stderr_lines[-10:]))
        return frame

    def send(self, frame: dict[str, Any]) -> None:
        assert self.process.stdin is not None
        self.process.stdin.write((json.dumps(frame, ensure_ascii=False) + "\n").encode("utf-8"))
        self.process.stdin.flush()

    def ready(self) -> dict[str, Any]:
        frame = self.next_frame()
        if frame.get("type") != "ready":
            raise AssertionError(f"第一帧不是握手：{frame}")
        return frame

    def request(self, frame: dict[str, Any], timeout: float | None = None) -> dict[str, Any]:
        self.send(frame)
        reply = self.next_frame(timeout)
        if reply.get("id") != frame.get("id"):
            raise AssertionError(f"响应帧的 id 与请求不一致：{reply}")
        return reply

    def close(self) -> int | None:
        try:
            if self.process.stdin is not None:
                self.process.stdin.close()
        except OSError:
            pass
        try:
            code = self.process.wait(timeout=15)
        except subprocess.TimeoutExpired:
            self.process.kill()
            code = self.process.wait(timeout=10)
        for stream in (self.process.stdout, self.process.stderr):
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass
        return code

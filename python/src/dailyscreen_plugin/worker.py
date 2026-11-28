"""stdio 测试与离线入口：握手 → 逐帧分发 → EOF/关闭请求收尾。

生产入口是本机 TCP Core（server.py）；两者复用 dispatch.Dispatcher 的同一套
业务语义。stdio 入口只用于进程级测试、故障注入和离线核对，因此它天然只有
一个客户端，也不需要握手凭据。
"""

from __future__ import annotations

import os
import sys
from typing import Any, BinaryIO

from . import endpoint, protocol
from .core import Core
from .dispatch import Dispatcher
from .transport import FrameWriter, ProtocolError, ResponseTooLarge, iter_frames


class Worker:
    """把 Core 接到 stdin/stdout 上。"""

    def __init__(
        self,
        core: Core,
        *,
        stdin: BinaryIO | None = None,
        stdout: BinaryIO | None = None,
        stderr: Any | None = None,
        run_version: str | None = None,
        instance_id: str | None = None,
    ) -> None:
        self._core = core
        self._input = stdin if stdin is not None else sys.stdin.buffer
        self._writer = FrameWriter(stdout if stdout is not None else sys.stdout.buffer)
        self._stderr = stderr if stderr is not None else sys.stderr
        self._instance_id = instance_id or endpoint.new_instance_id()
        self._run_version = run_version if run_version is not None else os.environ.get("DAILYSCREEN_RUN_VERSION", "")
        self._dispatcher = Dispatcher(core, log=self._log, hello_result=self._ready_frame)

    def _log(self, message: str) -> None:
        print(f"[dailyscreen-core] {message}", file=self._stderr, flush=True)

    def serve(self) -> int:
        """跑主循环；返回进程退出码（0 = 正常收尾）。"""
        try:
            self._write_ready()
            for frame in iter_frames(self._input):
                outcome = self._dispatcher.dispatch(frame)
                if outcome.reply is not None:
                    self._write(outcome.reply)
                if outcome.stop:
                    self._log("收到 shutdown，正常退出")
                    return 0
        except ProtocolError as error:
            self._log(f"协议违例：{error}")
            self._write(
                {
                    "id": "",
                    "ok": False,
                    "error": {"code": protocol.ERR_PROTOCOL, "message": str(error)},
                }
            )
            return 3
        except (BrokenPipeError, ConnectionResetError):
            self._log("stdout 已被关闭，按断开收尾")
            return 0
        self._log("stdin EOF，正常退出")
        return 0

    def _write(self, frame: dict[str, Any]) -> None:
        try:
            self._writer.write(frame)
        except ResponseTooLarge as error:
            # 结果装不进一帧：回一条可读的错误，继续服务而不是被宿主重启。
            self._log(f"响应超限：{error}")
            self._writer.write(
                {
                    "id": frame.get("id", ""),
                    "ok": False,
                    "error": {
                        "code": protocol.ERR_RESPONSE_TOO_LARGE,
                        "message": (
                            f"这次结果有 {error.size} 字节，超过单帧 {error.limit} 字节上限；"
                            "请缩小分页或换更小的范围重试"
                        ),
                    },
                }
            )

    def _ready_frame(self) -> dict[str, Any]:
        return {
            "type": protocol.READY_TYPE,
            "protocol": protocol.PROTOCOL_VERSION,
            "instanceId": self._instance_id,
            "pid": os.getpid(),
            "dataDir": endpoint.canonical_data_dir(self._core.data_dir),
            "dbPath": str(self._core.storage.db_path),
            "schemaVersion": self._core.schema_version,
            "python": sys.version.split()[0],
            "runVersion": self._run_version,
            "startedAt": self._core.started_at,
            "capabilities": list(protocol.CAPABILITIES),
            "connections": 1,
        }

    def _write_ready(self) -> None:
        self._writer.write(self._ready_frame())

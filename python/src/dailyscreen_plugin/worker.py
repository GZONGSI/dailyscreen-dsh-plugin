"""worker 主循环：握手 → 逐帧分发 → EOF/关闭请求收尾。

一次只处理一帧，所有副作用都是本地的短事务；单帧失败只回错误帧，
不允许把 worker 拖垮（否则宿主必须重启进程才能继续工作）。
"""

from __future__ import annotations

import os
import sys
from typing import Any, BinaryIO

from . import protocol
from .core import Core, CoreError
from .transport import FrameWriter, ProtocolError, ResponseTooLarge, iter_frames

#: 错误帧里的文本上限：异常原文再长也不能把错误帧自己撑爆。
MAX_ERROR_CHARS = 500


def _clip(text: str) -> str:
    return text if len(text) <= MAX_ERROR_CHARS else text[:MAX_ERROR_CHARS] + "…"


class Worker:
    """把 Core 接到 stdin/stdout 上。"""

    def __init__(
        self,
        core: Core,
        *,
        stdin: BinaryIO | None = None,
        stdout: BinaryIO | None = None,
        stderr: Any | None = None,
    ) -> None:
        self._core = core
        self._input = stdin if stdin is not None else sys.stdin.buffer
        self._writer = FrameWriter(stdout if stdout is not None else sys.stdout.buffer)
        self._stderr = stderr if stderr is not None else sys.stderr

    def _log(self, message: str) -> None:
        print(f"[dailyscreen-core] {message}", file=self._stderr, flush=True)

    def serve(self) -> int:
        """跑主循环；返回进程退出码（0 = 正常收尾）。"""
        try:
            self._write_ready()
            for frame in iter_frames(self._input):
                if self._dispatch(frame):
                    self._log("收到 shutdown，正常退出")
                    return 0
        except ProtocolError as error:
            self._log(f"协议违例：{error}")
            self._writer.write(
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

    def _write_ready(self) -> None:
        self._writer.write(
            {
                "type": protocol.READY_TYPE,
                "protocol": protocol.PROTOCOL_VERSION,
                "pid": os.getpid(),
                "dataDir": str(self._core.data_dir),
                "dbPath": str(self._core.storage.db_path),
                "schemaVersion": self._core.schema_version,
                "python": sys.version.split()[0],
                "capabilities": list(protocol.CAPABILITIES),
            }
        )

    def _dispatch(self, frame: dict[str, Any]) -> bool:
        """处理一帧；返回 True 表示该收尾退出。"""
        # 传输 id 只负责关联一问一答；业务身份是另一层的 requestId，两者不可混用。
        transport_id = frame.get("id")
        if not isinstance(transport_id, str) or not transport_id:
            # 没有 id 就无法关联传输：只记日志，不回帧，绝不猜是哪次调用。
            self._log(f"忽略缺少 id 的帧：{sorted(frame)}")
            return False

        method = frame.get("method")
        try:
            if method == "read":
                result = self._core.read(str(frame.get("kind", "")), frame.get("input"))
            elif method == "execute":
                # Actor 由 Host 从真实调用填入：人工是字符串，Agent 是带 session/input/
                # toolCall 的字典。这里原样交给 Core，由它决定可信身份与冲突检查。
                actor = frame.get("actor")
                command = frame.get("command")
                result = self._core.execute(
                    frame.get("requestId", ""),
                    actor if isinstance(actor, (dict, str)) else "",
                    command if isinstance(command, dict) else {},
                )
            elif method == "receipt":
                result = self._core.receipt(frame.get("requestId", ""))
            elif method == "shutdown":
                self._writer.write({"id": transport_id, "ok": True, "result": {"stopped": True}})
                return True
            else:
                raise CoreError(protocol.ERR_UNKNOWN_METHOD, f"未知方法 {method!r}")
        except CoreError as error:
            self._writer.write(
                {"id": transport_id, "ok": False, "error": {"code": error.code, "message": _clip(error.message)}}
            )
            return False
        except Exception as error:  # 单帧失败不得拖垮 worker
            self._log(f"内部错误：{type(error).__name__}: {error}")
            self._writer.write(
                {
                    "id": transport_id,
                    "ok": False,
                    "error": {
                        "code": protocol.ERR_INTERNAL,
                        "message": _clip(f"{type(error).__name__}: {error}"),
                    },
                }
            )
            return False

        try:
            self._writer.write({"id": transport_id, "ok": True, "result": result})
        except ResponseTooLarge as error:
            # 结果装不进一帧：回一条可读的错误，worker 继续服务而不是被宿主重启。
            self._log(f"响应超限：{error}")
            self._writer.write(
                {
                    "id": transport_id,
                    "ok": False,
                    "error": {
                        "code": protocol.ERR_RESPONSE_TOO_LARGE,
                        "message": _clip(
                            f"这次结果有 {error.size} 字节，超过单帧 {error.limit} 字节上限；"
                            "请缩小分页或换更小的范围重试"
                        ),
                    },
                }
            )
        return False

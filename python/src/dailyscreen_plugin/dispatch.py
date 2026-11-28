"""一帧业务请求的分发：stdio 测试入口与本机 TCP 连接复用同一份实现。

这里只做传输无关的请求 → Core 调用 → 响应帧转换；连接的有界队列、心跳、
连接身份与收尾都留在各自的传输层，避免两套入口在业务语义上分叉。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable

from . import protocol
from .core import Core, CoreError

#: 错误帧里的文本上限：异常原文再长也不能把错误帧自己撑爆。
MAX_ERROR_CHARS = 500

#: 一帧分发的结果：`reply` 是要写回的响应帧，`stop` 表示调用方应有序收尾。
@dataclass(frozen=True)
class DispatchOutcome:
    reply: dict[str, Any] | None
    stop: bool = False


def clip(text: str) -> str:
    """截断错误文本，避免异常信息把帧撑爆。"""
    return text if len(text) <= MAX_ERROR_CHARS else text[:MAX_ERROR_CHARS] + "…"


class Dispatcher:
    """把业务帧交给 Core；单帧失败只回错误帧，不拖垮进程。"""

    def __init__(
        self,
        core: Core,
        *,
        log: Callable[[str], None] | None = None,
        hello_result: Callable[[], dict[str, Any]] | None = None,
    ) -> None:
        self._core = core
        self._log = log or (lambda _message: None)
        self._hello_result = hello_result

    def dispatch(
        self, frame: dict[str, Any], *, context: dict[str, Any] | None = None
    ) -> DispatchOutcome:
        """处理一帧；返回响应帧与是否应结束服务。"""
        # 传输 id 只负责关联一问一答；业务身份是另一层的 requestId，两者不可混用。
        transport_id = frame.get("id")
        if not isinstance(transport_id, str) or not transport_id:
            # 没有 id 就无法关联传输：只记日志，绝不猜是哪次调用。
            self._log(f"忽略缺少 id 的帧：{sorted(frame)}")
            return DispatchOutcome(
                {
                    "id": "",
                    "ok": False,
                    "error": {"code": protocol.ERR_PROTOCOL, "message": "帧缺少非空 id"},
                }
            )

        # stdio 入口没有 TCP 握手；测试可以把同样的宿主上下文直接放进帧。
        call_context = context if isinstance(context, dict) else frame.get("context")
        method = frame.get("method")
        context_kwargs = {} if call_context is None else {"context": call_context}
        try:
            if method == "read":
                result = self._core.read(
                    str(frame.get("kind", "")), frame.get("input"), **context_kwargs
                )
            elif method == "execute":
                # Actor 由 Host 从真实调用填入：人工是字符串，Agent 是带 session/input/
                # toolCall 的字典。这里原样交给 Core，由它决定可信身份与冲突检查。
                actor = frame.get("actor")
                command = frame.get("command")
                result = self._core.execute(
                    frame.get("requestId", ""),
                    actor if isinstance(actor, (dict, str)) else "",
                    command if isinstance(command, dict) else {},
                    **context_kwargs,
                )
            elif method == "receipt":
                result = self._core.receipt(frame.get("requestId", ""))
            elif method == protocol.PING_METHOD:
                result = self._ping_result()
            elif method == protocol.HELLO_METHOD:
                # stdio 入口没有连接记录可核对；返回与 ready 同形的握手信息供测试使用。
                result = self._hello_result() if self._hello_result is not None else {"handshake": True}
            elif method == protocol.SHUTDOWN_METHOD:
                return DispatchOutcome({"id": transport_id, "ok": True, "result": {"stopped": True}}, stop=True)
            else:
                raise CoreError(protocol.ERR_UNKNOWN_METHOD, f"未知方法 {method!r}")
        except CoreError as error:
            return DispatchOutcome(self._error(transport_id, error.code, error.message))
        except Exception as error:  # 单帧失败不得拖垮服务
            self._log(f"内部错误：{type(error).__name__}: {error}")
            return DispatchOutcome(
                self._error(transport_id, protocol.ERR_INTERNAL, f"{type(error).__name__}: {error}")
            )
        return DispatchOutcome({"id": transport_id, "ok": True, "result": result})

    def _ping_result(self) -> dict[str, Any]:
        return {"pong": True}

    @staticmethod
    def _error(transport_id: str, code: str, message: str) -> dict[str, Any]:
        return {"id": transport_id, "ok": False, "error": {"code": code, "message": clip(message)}}

"""一次 Core 调用来自哪条宿主连接与哪个 Profile。

Core 服务在分发一帧时设置；协作、浏览位置等按宿主隔离的模块读取它。
`contextvars` 让同一线程内的命令/读取拿到同一份上下文，不把宿主身份塞进
业务载荷或回执指纹（换端重放同一 requestId 仍读回同一份事实）。
"""

from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, replace
from typing import Iterator


def _optional_id(raw: object) -> str | None:
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    return text or None


@dataclass(frozen=True)
class RequestContext:
    """传输连接、宿主 Profile 与可读标签。"""

    connection_id: str | None = None
    host_key: str | None = None
    profile_key: str | None = None
    label: str | None = None

    @classmethod
    def from_raw(cls, raw: object) -> "RequestContext":
        if not isinstance(raw, dict):
            return cls()
        return cls(
            connection_id=_optional_id(raw.get("connectionId")),
            host_key=_optional_id(raw.get("hostKey")),
            profile_key=_optional_id(raw.get("profileKey")),
            label=_optional_id(raw.get("label")),
        )

    sidebar: bool = False

    def for_surface(self, payload):
        return replace(self, sidebar=True) if (payload or {}).get("surface") == "session" else self

    @property
    def viewer(self) -> str | None:
        """浏览位置按宿主 Profile 保存；没有身份时沿用旧单行。"""
        key = self.host_key or self.profile_key
        return (key or '') + '/session' if self.sidebar else key


_EMPTY = RequestContext()
_CURRENT: ContextVar[RequestContext] = ContextVar("dailyscreen_request_context", default=_EMPTY)


def current_context() -> RequestContext:
    return _CURRENT.get()


@contextmanager
def use_context(context: RequestContext) -> Iterator[None]:
    token = _CURRENT.set(context)
    try:
        yield
    finally:
        _CURRENT.reset(token)

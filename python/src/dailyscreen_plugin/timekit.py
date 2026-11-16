"""时间约定：业务日期按北京时间，落库时间戳统一用 UTC。

导入日在来源首次受理时固定一次（见 `spec.md` 的写入与恢复契约），
所以这里只提供"把某一刻换算成北京日期"和"写成与 JS `toISOString()` 同形的 UTC 串"。
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime, timedelta, timezone

#: 北京时间（UTC+8）；中国大陆不实行夏令时，固定偏移即可。
BEIJING = timezone(timedelta(hours=8), name="Asia/Shanghai")


def beijing_now() -> datetime:
    """当前时刻（带时区），业务默认时钟。"""
    return datetime.now(BEIJING)


def fixed_clock(text: str) -> Callable[[], datetime]:
    """固定时钟：测试与跨日用例用 `DAILYSCREEN_NOW` 钉住"现在"。

    只接受带时区的 ISO 时刻；不带时区的值会被拒绝，避免把本地时间当北京时间。
    """
    moment = datetime.fromisoformat(text)
    if moment.tzinfo is None:
        raise ValueError(f"固定时钟必须带时区（例如 2026-11-16T09:00:00+08:00）：{text}")
    return lambda: moment


def utc_stamp(moment: datetime) -> str:
    """把某个时刻写成 UTC ISO-8601（毫秒 + Z）。"""
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + (
        f"{moment.astimezone(timezone.utc).microsecond // 1000:03d}Z"
    )


def beijing_day(moment: datetime) -> str:
    """某个时刻对应的北京时间日期（`YYYY-MM-DD`）。"""
    return moment.astimezone(BEIJING).date().isoformat()

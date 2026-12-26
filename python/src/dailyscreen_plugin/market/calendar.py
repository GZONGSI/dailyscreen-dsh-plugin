"""交易日历与目标交易日：行情完整性与更新范围都以此为准。

目标交易日是「最新已收盘交易日」：交易日历含未来交易日，因此当天未到收盘时点
（16:30）时回落到上一交易日；非交易日回落到最近一个已过去交易日，不把周末与
节假日当成「缺少当天日线」。没有可信日历时只按工作日回落，并明确标注不可信。
"""

from __future__ import annotations

from collections.abc import Iterable
from datetime import date, datetime, time, timedelta

#: 本产品尝试更新的时点：北京时间 16:30 之后当天才算已收盘交易日。
CLOSE_AT = time(16, 30)

TARGET_CALENDAR = "calendar"
TARGET_FALLBACK = "weekday_fallback"


def latest_closed_trade_date(
    now: datetime, trade_dates: Iterable[date], close_at: time = CLOSE_AT
) -> date | None:
    today = now.date()
    best: date | None = None
    for day in trade_dates:
        if day > today:
            continue
        if day == today and now.time() < close_at:
            continue
        if best is None or day > best:
            best = day
    return best


def previous_weekday(now: datetime, close_at: time = CLOSE_AT) -> date:
    day = now.date() if now.time() >= close_at else now.date() - timedelta(days=1)
    while day.weekday() >= 5:
        day -= timedelta(days=1)
    return day


def previous_trade_date(day: date, trade_dates: Iterable[date]) -> date | None:
    earlier = [entry for entry in trade_dates if entry < day]
    return max(earlier) if earlier else None


def resolve_target(
    now: datetime,
    trade_dates: Iterable[date],
    covered_months: set[str] | None = None,
) -> tuple[date, str, bool]:
    """返回 (目标交易日, 来源, 日历是否可信)。"""
    resolved = latest_closed_trade_date(now, trade_dates)
    if covered_months is not None:
        # 从候选交易日到今天必须连续覆盖月份，跨月缺口不可推断为休市。
        current = (
            resolved.replace(day=1) if resolved is not None else now.date().replace(day=1)
        )
        while current <= now.date():
            if current.strftime("%Y-%m") not in covered_months:
                return max(previous_weekday(now), resolved or date.min), TARGET_FALLBACK, False
            current = (current.replace(day=28) + timedelta(days=4)).replace(day=1)
    if resolved is not None:
        return resolved, TARGET_CALENDAR, True
    return previous_weekday(now), TARGET_FALLBACK, False


def automatic_slot(now: datetime, *, startup: bool, hour=16, attempts=7) -> int | None:
    """自动更新时点：0 为当日启动补更，1–7 为 16:30 起的晚间整点轮次。

    16:30 只是本产品尝试更新的时点，不保证供应商此时数据已就绪；22:30 后不再
    自动尝试，仍可手动更新。调度判断是纯函数，便于固定时钟复现。
    """
    from ..timekit import BEIJING

    local = now.astimezone(BEIJING)
    minutes = local.hour * 60 + local.minute
    close_minutes = CLOSE_AT.hour * 60 + CLOSE_AT.minute
    if minutes > 22 * 60 + 30:
        return None
    if minutes < close_minutes:
        return 0 if startup else None
    first = hour * 60 + 30
    if minutes < first or minutes >= first + attempts * 60:
        return None
    # 固定实际时刻对应的槽位，中途修改策略也不会重复运行同一轮。
    return (minutes - close_minutes) // 60 + 1

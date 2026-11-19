"""规范序列的周期聚合与分页：日/周/月共用同一份已保存日线。

周按 ISO 周（周一起）分组，月按自然月分组；聚合后的日期取该组最后一个实际
交易日，不伪造休市日。OHLC 取首开、最高、最低、末收，量与额求和；换手率不能
跨日相加，聚合后保留 `None`，统计仍读取逐日真实值。
"""

from __future__ import annotations

from datetime import date, timedelta

from .models import Bar, MarketDataError, PERIODS


def period_start(day: date, period: str) -> date:
    """一根 K 线所属周期的第一天；聚合与「看更早」游标共用同一口径。"""
    if period == "week":
        return day - timedelta(days=day.weekday())
    if period == "month":
        return day.replace(day=1)
    if period == "day":
        return day
    raise MarketDataError(f"不支持的周期 {period!r}；支持 day / week / month")


def aggregate(bars: list[Bar], period: str) -> list[Bar]:
    if period not in PERIODS:
        raise MarketDataError(f"不支持的周期 {period!r}；支持 day / week / month")
    if period == "day" or not bars:
        return list(bars)
    buckets: list[tuple[object, list[Bar]]] = []
    current_key: object = None
    current: list[Bar] = []
    for bar in bars:
        key = period_start(bar.trade_date, period)
        if current and key != current_key:
            buckets.append((current_key, current))
            current = []
        current_key = key
        current.append(bar)
    if current:
        buckets.append((current_key, current))

    merged: list[Bar] = []
    for _, group in buckets:
        first, last = group[0], group[-1]
        merged.append(
            Bar(
                security_id=last.security_id,
                trade_date=last.trade_date,
                open=first.open,
                high=max(item.high for item in group),
                low=min(item.low for item in group),
                close=last.close,
                volume_lots=sum(item.volume_lots for item in group),
                amount_yuan=(
                    sum(item.amount_yuan for item in group if item.amount_yuan is not None)
                    if any(item.amount_yuan is not None for item in group)
                    else None
                ),
                turnover_pct=None,
            )
        )
    return merged


def window(bars: list[Bar], limit: int) -> tuple[list[Bar], bool]:
    """取最后 `limit` 根；`earlier` 表示更早还有数据，可用于「看更早」。"""
    if limit <= 0:
        raise MarketDataError("limit 必须是正整数")
    if len(bars) <= limit:
        return list(bars), False
    return bars[-limit:], True

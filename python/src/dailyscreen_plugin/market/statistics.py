"""区间业务统计：只读已保存的规范序列与真实换手率。

统计必须和图表使用同一份序列，并如实给出：
- 请求范围与实际采用范围（首末已保存行情日）；
- 交易日历上应有但缺失的日期，不用 0 或前值填补；
- 复权口径、来源和序列版本由调用方（MarketService）补充，不在这里猜。
"""

from __future__ import annotations

import math
from datetime import date

from .models import Bar, Turnover

MAX_MISSING_LISTED = 60


def _round(value: float | None, digits: int = 4) -> float | None:
    return None if value is None else round(value, digits)


def _mean(values: list[float]) -> float | None:
    return sum(values) / len(values) if values else None


def compute_statistics(
    bars: list[Bar],
    turnover: list[Turnover],
    trade_dates: list[date],
    *,
    requested_start: date | None,
    requested_end: date | None,
) -> dict[str, object]:
    """按已保存数据计算区间统计；缺失就是缺失，不估算。"""
    start = requested_start or (bars[0].trade_date if bars else None)
    end = requested_end or (bars[-1].trade_date if bars else None)
    if start is not None and end is not None and start > end:
        raise ValueError("统计起始日不能晚于结束日")
    scoped = [
        item
        for item in bars
        if (start is None or item.trade_date >= start)
        and (end is None or item.trade_date <= end)
    ]
    actual_start = scoped[0].trade_date if scoped else None
    actual_end = scoped[-1].trade_date if scoped else None
    # 覆盖按请求区间判定：首尾缺日必须计入；实际采用范围另由 actualStart/End 表示。
    coverage_start = start
    coverage_end = end
    expected = [
        day
        for day in trade_dates
        if (coverage_start is None or day >= coverage_start)
        and (coverage_end is None or day <= coverage_end)
    ]
    present = {item.trade_date for item in scoped}
    expected_set = set(expected)
    covered_in_calendar = sum(1 for day in expected if day in present)
    missing = [day for day in expected if day not in present]
    turnover_days = {
        point.trade_date
        for point in turnover
        if point.trade_date in expected_set
    }
    in_range_turnover = [
        point.pct
        for point in turnover
        if (coverage_start is None or point.trade_date >= coverage_start)
        and (coverage_end is None or point.trade_date <= coverage_end)
    ]

    result: dict[str, object] = {
        "requestedStart": None if start is None else start.isoformat(),
        "requestedEnd": None if end is None else end.isoformat(),
        "actualStart": None if actual_start is None else actual_start.isoformat(),
        "actualEnd": None if actual_end is None else actual_end.isoformat(),
        "coverage": {
            "expectedDays": len(expected),
            "coveredDays": covered_in_calendar,
            "missingDays": len(missing),
            "missingDates": [day.isoformat() for day in missing[:MAX_MISSING_LISTED]],
            "missingTruncated": len(missing) > MAX_MISSING_LISTED,
            "turnoverCoveredDays": len(turnover_days),
            "turnoverExpectedDays": len(expected),
        },
        "metrics": None,
        "reason": None,
    }
    if not scoped:
        result["reason"] = "所选范围内没有已保存的行情；请先更新该证券。"
        return result

    first, last = scoped[0], scoped[-1]
    volumes = [item.volume_lots for item in scoped]
    amounts = [item.amount_yuan for item in scoped if item.amount_yuan is not None]
    highs = [item.high for item in scoped]
    lows = [item.low for item in scoped]
    metrics: dict[str, object] = {
        "startClose": _round(first.close, 2),
        "endClose": _round(last.close, 2),
        "returnPct": (
            _round((last.close / first.close - 1.0) * 100.0)
            if first.close > 0 and math.isfinite(first.close) and math.isfinite(last.close)
            else None
        ),
        "high": _round(max(highs), 2),
        "highDate": scoped[highs.index(max(highs))].trade_date.isoformat(),
        "low": _round(min(lows), 2),
        "lowDate": scoped[lows.index(min(lows))].trade_date.isoformat(),
        "avgVolumeLots": _round(_mean(volumes), 2),
        "avgAmountYuan": _round(_mean(amounts), 2),
        "avgTurnoverPct": _round(_mean(in_range_turnover), 4),
        "barCount": len(scoped),
    }
    result["metrics"] = metrics
    if missing:
        result["reason"] = f"按交易日历有 {len(missing)} 个交易日缺少已保存行情。"
    if not turnover_days:
        result["reason"] = (
            (result["reason"] + " " if result["reason"] else "")
            + "该区间没有已保存的真实换手率。"
        )
    return result

"""仅提供价量读数。入选门槛、阶段划分和信号在规则中组合。"""

import math
from . import builtin

FIT = {"slope": "slopePct", "residual": "residualPct"}
WINDOW = {*FIT, "windowReturn", "halfVolume"}
CYCLE = dict(
    peak="元", low="元", peakDate="日期", lowDate="日期", age="交易日", depthPct="%", progressPct="%"
)


def volume_ratio(bars):
    half = len(bars) // 2
    for row in bars[:half] + bars[-half:]:
        if row.volume is None or not math.isfinite(row.volume) or row.volume < 0:
            return None, f"{row.date} 缺少有效成交量"
    base = math.fsum(b.volume for b in bars[:half])
    if not base:
        return None, f"{bars[half - 1].date} 前半窗均量为零"
    return math.fsum(b.volume for b in bars[-half:]) / base, None


def cycle(rows, h, limit, truncated):
    """当前有效前高、回撤起点和修复进度。平价不重置低点，收复后次日重新寻找前高。"""
    start = builtin.cycle_start(rows, h, limit, truncated)
    if isinstance(start, dict):
        return start
    peak = low = None
    values = {}
    for i in range(start + h - 1, len(rows)):
        bar = rows[i]
        if peak is not None and i - peak > limit:
            peak = None
        if i == len(rows) - 1:
            values = dict(coverageFrom=rows[start].date, truncated=truncated or start > 0, depthPct=0)
        if peak is not None:
            if low is None or bar.close < rows[low].close:
                low = i
            price = rows[peak].close
            if i == len(rows) - 1 and rows[low].close < price:
                floor = rows[low].close
                values.update(
                    peak=price,
                    peakDate=rows[peak].date,
                    age=i - peak,
                    low=floor,
                    lowDate=rows[low].date,
                    depthPct=100 * (price - floor) / price,
                    progressPct=100 * (bar.close - floor) / (price - floor),
                )
            if bar.close >= price:
                peak = None
        if peak is None and bar.close == max(b.close for b in rows[i - h + 1 : i + 1]):
            peak, low = i, None
    return values

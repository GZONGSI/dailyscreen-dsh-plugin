"""三条内置规则。输入按核实的交易日对齐，空位仍然占一个交易日。"""

from __future__ import annotations

import math
from dataclasses import dataclass

# 计算语义变化时递增。发布身份和后台检查签名均包含此版本。
ALGORITHM_VERSION = 3

DEFAULTS = {
    "volumeMove": dict(baseDays=10, singlePct=3, pairPct=4.5, multiple=1.5, extremeDays=20),
    "steadyRise": dict(days=20, slopePct=0.3, residualPct=2, shrink=0.8, expand=1.2),
    "drawdownRepair": dict(peakDays=20, maxDays=60, depthPct=8, reboundPct=25, nearPct=80),
}


@dataclass(frozen=True)
class Day:
    date: str
    close: float | None
    volume: float | None
    gap: str | None = None


def reached(value, threshold):
    # 仅容纳等价浮点运算的尾差，绝不用展示精度判定。
    if not math.isfinite(value) or not math.isfinite(threshold):
        raise ValueError("读数或门槛非有限数")
    return value >= threshold or math.isclose(value, threshold, rel_tol=1e-12, abs_tol=1e-12)


def unknown(status, day, detail):
    return dict(status=status, matched=None, changed=None, reason=f"{day} {detail}", readings={})


def gap_at(day):
    if day.gap == "suspended":
        return unknown("suspended", day.date, "停牌，等待复牌后形成完整窗口")
    if day.gap == "insufficient":
        return unknown("insufficient", day.date, "早于首根日线，需积累样本")
    if day.gap or day.close is None:
        return unknown("missing", day.date, "日线或复权依据缺失，请补行情")
    if not math.isfinite(day.close) or day.close <= 0:
        return unknown("error", day.date, "收盘价异常，请核对复权行情")
    return None


def window_gap(rows, size, *, truncated=False):
    for row in reversed(rows[-size:]):
        if problem := gap_at(row):
            return problem
    if len(rows) < size:
        if truncated:
            return unknown("calendar", rows[0].date, f"连续交易日历仅覆盖 {len(rows)} 日，需补足 {size} 日")
        return unknown("insufficient", rows[0].date, f"起仅有 {len(rows)} 日，需补足 {size} 个交易日")
    return None


def evaluate_volume_window(rows, k, p, *, truncated=False):
    n = p["baseDays"]
    if problem := window_gap(rows, n + k, truncated=truncated):
        return problem
    bars = rows[-n - k :]
    for row in bars:
        if row.volume is None:
            return unknown("missing", row.date, "成交量缺失，请补行情")
        if not math.isfinite(row.volume) or row.volume < 0:
            return unknown("error", row.date, "成交量异常，请核对行情")
    base = math.fsum(b.volume for b in bars[:n]) / n
    if base <= 0:
        return unknown("error", bars[n - 1].date, "基准均量为零，请核对成交量")
    multiple = math.fsum(b.volume for b in bars[n:]) / k / base
    pct = 100 * (bars[-1].close - bars[n - 1].close) / bars[n - 1].close
    # 允许将幅度门槛降为零，但平盘没有涨跌方向。
    hit = pct != 0 and reached(abs(pct), p["singlePct" if k == 1 else "pairPct"]) and reached(multiple, p["multiple"])
    return dict(
        status="evaluated",
        matched=hit,
        returnPct=pct,
        multiple=multiple,
        direction=("up" if pct > 0 else "down") if hit else None,
    )


def trend_fit(bars):
    n = len(bars)
    mid = (n - 1) / 2
    y = [math.log(b.close) for b in bars]
    mean = math.fsum(y) / n
    beta = math.fsum((i - mid) * (v - mean) for i, v in enumerate(y)) / (n * (n * n - 1) / 12)
    alpha = mean - beta * mid
    slope = 100 * math.expm1(beta)
    residual = 100 * math.sqrt(math.fsum((v - alpha - beta * i) ** 2 for i, v in enumerate(y)) / n)
    return dict(slopePct=slope, residualPct=residual, intercept=alpha, beta=beta)


def possible_peak_indices(bars, h, limit):
    """截断前可能存在更高的前高，最多再压制 limit 日。只追踪末日前仍可能有效的前高。"""
    peaks = {None}
    for i, day in enumerate(bars[:-1]):
        high = day.close == max(b.close for b in bars[max(0, i - h + 1) : i + 1])
        # 不足 H 日时，未知前史可能使可见的新高失去资格。
        next_peaks = set()
        for j in peaks:
            if j is not None and i - j <= limit and day.close < bars[j].close:
                next_peaks.add(j)
            else:
                if high:
                    next_peaks.add(i)
                if not high or i + 1 < h:
                    next_peaks.add(None)
        if i < limit:
            # 缺口前最后一日为前高时，今天仍可能被它压制。
            next_peaks.add(None)
        peaks = next_peaks
    return {j if j is not None and len(bars) - 1 - j <= limit else None for j in peaks}


def cycle_start(rows, h, limit, truncated):
    if problem := window_gap(rows, h, truncated=truncated):
        return problem
    # 最老的有效前高仍可能在 T-D，确认它还需其前 H-1 日。
    needed = h + limit
    if truncated and len(rows) < needed:
        return unknown("calendar", rows[0].date, f"前日历覆盖未知，需补足 {needed} 个交易日以确认调整周期")
    start = 0
    uncertain = truncated
    for i in range(len(rows) - h - 1, -1, -1):
        if problem := gap_at(rows[i]):
            if len(rows) - i - 1 < needed and problem["status"] != "insufficient":
                problem["reason"] += "，无法还原前高及已到达阶段"
                return problem
            start = i + 1
            uncertain = problem["status"] != "insufficient"
            break
    if uncertain:
        peaks = possible_peak_indices(rows[start:], h, limit)
        if len(peaks) != 1:
            return unknown("missing", rows[start].date, "前史缺失，无法确定局部新高是否被原前高压制")
    return start

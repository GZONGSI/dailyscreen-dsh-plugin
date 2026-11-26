"""六条监控规则的确定性计算（ADR 0004）。

输入是 Market 正式读取视图在读取事务结束后交给监控的那份规范前复权日线；
这里不读库、不联网，因此同样的输入始终得到同样的结果。每条规则返回
`dataStatus == evaluated` 时才判断命中；数据不足与缺少评估时归类证据分别返回
`insufficient` / `unknown`，工作台据此区分「没有命中」与「无法判断」。

覆盖说明按规则实际使用的指标与窗口判断：R1 从入选日收盘起算；R2/R3/R5/R9
需要目标日及之前的完整交易日窗口；R6 需要组内成员同一窗口的收盘价。调用方把
Market 交易日历生成的 `required_dates` 传入时，证券缺少其中任一天就记数据不足，
不再用更早的日线凑根数。
"""

from __future__ import annotations

import math
import statistics
from datetime import date
from typing import Any

from ..market.models import Bar

from .models import (
    DATA_EVALUATED,
    DATA_INSUFFICIENT,
    DATA_UNKNOWN,
    SUBJECT_GROUP,
    SUBJECT_SECURITY,
)


def _bar_on(bars: list[Bar], target: date) -> tuple[int, Bar] | None:
    for index in range(len(bars) - 1, -1, -1):
        if bars[index].trade_date == target:
            return index, bars[index]
        if bars[index].trade_date < target:
            break
    return None


def _bars_between(bars: list[Bar], start: date, end: date) -> list[Bar]:
    return [item for item in bars if start <= item.trade_date <= end]


def _target_bar(
    bars: list[Bar],
    target: date,
    *,
    purpose: str = "",
    coverage: dict[str, object] | None = None,
) -> tuple[int, Bar] | dict[str, Any]:
    """评估交易日的 bar；缺失时返回统一的数据不足结果。

    R1 的 target 判定只多一句用途说明与基准日覆盖，R2/R3/R5/R9 再要求目标日之前
    的完整窗口（`_window_context`）；两处共用同一段缺失判定。
    """
    found = _bar_on(bars, target)
    if found is None:
        return _insufficient(
            reason=f"缺少评估日 {target.isoformat()} 的行情{purpose}。",
            coverage=coverage,
        )
    return found


def _window_context(
    bars: list[Bar],
    target: date,
    window: int,
    *,
    unit: str,
    purpose: str,
    required_dates: list[date] | None = None,
) -> tuple[Bar, list[Bar]] | dict[str, Any]:
    """目标日 bar 与其前 window 根 bars；缺失时直接返回数据不足结果。

    先核对目标日与交易日历要求的日期，再取根数：缺窗口内任一天时明确说明
    缺哪一天，而不是让更早的日线补足根数。
    """
    found = _target_bar(bars, target)
    if isinstance(found, dict):
        return found
    gap = _required_gap(bars, required_dates)
    if gap is not None:
        return gap
    index, current = found
    previous = bars[max(0, index - window) : index]
    if len(previous) < window:
        return _insufficient(
            reason=f"评估日前不足 {window} 个交易日的{unit}，{purpose}。",
            coverage={"barsBefore": len(previous), "window": window},
        )
    return current, previous


def _round(value: float | None, digits: int = 2) -> float | None:
    return None if value is None else round(float(value), digits)


def _thresholds(params: dict[str, object]) -> dict[str, object]:
    return {key: params[key] for key in sorted(params)}


def _insufficient(
    *, reason: str, measurements: dict[str, object] | None = None, coverage: dict[str, object] | None = None
) -> dict[str, Any]:
    return {
        "matched": False,
        "direction": None,
        "dataStatus": DATA_INSUFFICIENT,
        "measurements": measurements or {},
        "thresholds": {},
        "coverage": coverage or {},
        "reasons": [reason],
    }


def insufficient_result(
    *, reason: str, measurements: dict[str, object] | None = None, coverage: dict[str, object] | None = None
) -> dict[str, Any]:
    """监控侧（例如交易日历不足）构造与规则一致的数据不足结果。"""
    return _insufficient(reason=reason, measurements=measurements, coverage=coverage)


def _required_gap(
    bars: list[Bar], required_dates: list[date] | None
) -> dict[str, Any] | None:
    """按交易日历检查证券是否缺少规则实际使用的任一交易日。

    `required_dates` 为 None 表示调用方不提供日期集合（纯计算测试）；提供时
    缺少任意一天就记为数据不足，不再用更早的日线凑足窗口。
    """
    if required_dates is None:
        return None
    present = {item.trade_date for item in bars}
    missing = [day for day in required_dates if day not in present]
    if not missing:
        return None
    shown = "、".join(day.isoformat() for day in missing[:10])
    suffix = "" if len(missing) <= 10 else f" 等 {len(missing)} 个成交日"
    return _insufficient(
        reason=f"缺少 {shown}{suffix} 的行情，无法按完整交易日窗口判断。",
        coverage={
            "missingDates": [day.isoformat() for day in missing],
            "requiredDays": len(required_dates),
        },
    )


def _evaluated(
    *,
    matched: bool,
    direction: str | None,
    measurements: dict[str, object],
    thresholds: dict[str, object],
    coverage: dict[str, object],
    reasons: list[str] | None = None,
) -> dict[str, Any]:
    return {
        "matched": matched,
        "direction": direction,
        "dataStatus": DATA_EVALUATED,
        "measurements": measurements,
        "thresholds": thresholds,
        "coverage": coverage,
        "reasons": reasons or [],
    }


# --- R1 入选后走得稳 -------------------------------------------------------


def evaluate_r1(
    *,
    bars: list[Bar],
    target: date,
    params: dict[str, object],
    selection_dates: list[str],
    state: str | None,
    evidence_known: bool,
    required_dates: list[date] | None = None,
) -> dict[str, Any]:
    """入选日收盘起算的累计涨幅与收盘最大回撤。

    范围与归类证据由调用方先判断：只有当时属于暂不关注 / 稍后处理 / 已清理的入选
    股票会进入计算。缺少当时证据时标为 unknown，不猜测当时状态。`required_dates`
    是入选基准日至评估日的全部交易日；缺少任一天就没有完整的累计口径，记为
    数据不足，而不是跳过缺失日继续计算。
    """
    window = int(params["window"])
    min_return = float(params["minReturnPct"])
    max_drawdown = float(params["maxDrawdownPct"])
    thresholds = _thresholds(params)
    if not evidence_known:
        return {
            "matched": False,
            "direction": None,
            "dataStatus": DATA_UNKNOWN,
            "measurements": {"state": state},
            "thresholds": thresholds,
            "coverage": {},
            "reasons": ["缺少评估时已生效的归类证据，无法判断是否属于本规则范围。"],
        }
    usable_dates = [item for item in selection_dates if item <= target.isoformat()]
    if not usable_dates:
        return _insufficient(reason="评估日前没有入选记录，无法确定基准收盘。")
    baseline_date = date.fromisoformat(max(usable_dates))
    baseline = next(
        (item for item in bars if item.trade_date == baseline_date),
        None,
    )
    if baseline is None or baseline.close <= 0:
        return _insufficient(
            reason=f"缺少入选日 {baseline_date.isoformat()} 的收盘行情，无法确定基准。",
            coverage={"baselineDate": baseline_date.isoformat()},
        )
    target_found = _target_bar(
        bars,
        target,
        purpose="，无法计算累计表现",
        coverage={"baselineDate": baseline_date.isoformat()},
    )
    if isinstance(target_found, dict):
        return target_found
    gap = _required_gap(bars, required_dates)
    if gap is not None:
        return gap
    _, target_bar = target_found
    used = _bars_between(bars, baseline_date, target)
    elapsed = max(len(used) - 1, 0)
    if used and used[0].trade_date != baseline_date:
        return _insufficient(reason="基准日与评估日之间缺少基准收盘，无法按入选日收盘计算。")
    if elapsed < window:
        return _insufficient(
            reason=f"入选后只经过 {elapsed} 个交易日，未满观察窗口 {window} 个交易日。",
            measurements={"baselineDate": baseline_date.isoformat(), "elapsedDays": elapsed},
            coverage={"baselineDate": baseline_date.isoformat(), "targetDate": target.isoformat()},
        )
    closes = [item.close for item in used]
    peak = closes[0]
    worst = 0.0
    worst_date = used[0].trade_date
    for item in used[1:]:
        peak = max(peak, item.close)
        drawdown = (peak - item.close) / peak if peak > 0 else 0.0
        if drawdown > worst:
            worst = drawdown
            worst_date = item.trade_date
    cumulative = (target_bar.close / baseline.close - 1.0) * 100.0
    drawdown_pct = worst * 100.0
    matched = cumulative >= min_return and drawdown_pct <= max_drawdown
    reasons: list[str] = []
    if cumulative < min_return:
        reasons.append(f"累计涨幅 {cumulative:.2f}% 低于下限 {min_return:.2f}%。")
    if drawdown_pct > max_drawdown:
        reasons.append(f"期间收盘最大回撤 {drawdown_pct:.2f}% 超过上限 {max_drawdown:.2f}%。")
    return _evaluated(
        matched=matched,
        direction="up" if matched else None,
        measurements={
            "baselineDate": baseline_date.isoformat(),
            "baselineClose": _round(baseline.close),
            "targetClose": _round(target_bar.close),
            "elapsedDays": elapsed,
            "returnPct": _round(cumulative),
            "maxDrawdownPct": _round(drawdown_pct),
            "maxDrawdownDate": worst_date.isoformat(),
        },
        thresholds=thresholds,
        coverage={
            "baselineDate": baseline_date.isoformat(),
            "targetDate": target.isoformat(),
            "barsUsed": len(used),
            "expectedBars": elapsed + 1,
        },
        reasons=reasons,
    )


# --- R2 创近期新高或新低 ---------------------------------------------------


def evaluate_r2(
    *, bars: list[Bar], target: date, params: dict[str, object],
    required_dates: list[date] | None = None,
) -> dict[str, Any]:
    window = int(params["window"])
    context = _window_context(
        bars,
        target,
        window,
        unit="收盘价",
        purpose="无法判断是否突破",
        required_dates=required_dates,
    )
    if isinstance(context, dict):
        return context
    current, previous = context
    prior_high = max(item.close for item in previous)
    prior_low = min(item.close for item in previous)
    direction = "up" if current.close > prior_high else "down" if current.close < prior_low else None
    reasons: list[str] = []
    if direction is None:
        reasons.append(
            f"收盘 {current.close:.2f} 仍在前期区间 {prior_low:.2f}..{prior_high:.2f} 内。"
        )
    return _evaluated(
        matched=direction is not None,
        direction=direction,
        measurements={
            "close": _round(current.close),
            "priorHigh": _round(prior_high),
            "priorLow": _round(prior_low),
            "windowDays": window,
        },
        thresholds=_thresholds(params),
        coverage={"barsBefore": len(previous), "window": window},
        reasons=reasons,
    )


# --- R3 放量上涨或下跌 -----------------------------------------------------


def evaluate_r3(
    *, bars: list[Bar], target: date, params: dict[str, object],
    required_dates: list[date] | None = None,
) -> dict[str, Any]:
    window = int(params["window"])
    ratio = float(params["volumeRatio"])
    change_threshold = float(params["changePct"])
    context = _window_context(
        bars,
        target,
        window,
        unit="成交量",
        purpose="无法比较均量",
        required_dates=required_dates,
    )
    if isinstance(context, dict):
        return context
    current, previous = context
    average_volume = sum(item.volume_lots for item in previous) / len(previous)
    previous_close = previous[-1].close
    if previous_close <= 0:
        return _insufficient(reason="前一交易日收盘价不可用，无法计算涨跌幅。")
    change_pct = (current.close / previous_close - 1.0) * 100.0
    volume_ratio = current.volume_lots / average_volume if average_volume > 0 else math.inf
    matched_volume = volume_ratio >= ratio
    direction = None
    if matched_volume and change_pct >= change_threshold:
        direction = "up"
    elif matched_volume and change_pct <= -change_threshold:
        direction = "down"
    reasons: list[str] = []
    if not matched_volume:
        reasons.append(f"成交量为前期均量的 {volume_ratio:.2f} 倍，低于 {ratio:.2f} 倍。")
    elif direction is None:
        reasons.append(f"涨跌幅 {change_pct:.2f}% 未达到同向 {change_threshold:.2f}%。")
    return _evaluated(
        matched=direction is not None,
        direction=direction,
        measurements={
            "close": _round(current.close),
            "changePct": _round(change_pct),
            "volumeLots": _round(current.volume_lots),
            "averageVolumeLots": _round(average_volume),
            "volumeRatio": _round(volume_ratio if not math.isinf(volume_ratio) else None),
            "windowDays": window,
        },
        thresholds=_thresholds(params),
        coverage={"barsBefore": len(previous), "window": window, "previousClose": _round(previous_close)},
        reasons=reasons,
    )


# --- R5 回撤后修复 ---------------------------------------------------------


def evaluate_r5(
    *, bars: list[Bar], target: date, params: dict[str, object],
    required_dates: list[date] | None = None,
) -> dict[str, Any]:
    window = int(params["window"])
    drawdown_threshold = float(params["drawdownPct"])
    repair_threshold = float(params["repairPct"])
    context = _window_context(
        bars,
        target,
        window,
        unit="收盘价",
        purpose="无法判断阶段回撤",
        required_dates=required_dates,
    )
    if isinstance(context, dict):
        return context
    current, previous = context
    peak = max(item.close for item in previous)
    peak_index = max(range(len(previous)), key=lambda position: previous[position].close)
    after_peak = previous[peak_index:]
    if not after_peak:
        return _insufficient(reason="阶段高点之后没有收盘价，无法判断回撤。")
    low = min(after_peak, key=lambda item: item.close)
    drawdown_pct = (peak - low.close) / peak * 100.0 if peak > 0 else 0.0
    repair_pct = (current.close / low.close - 1.0) * 100.0 if low.close > 0 else 0.0
    previous_close = previous[-1].close
    rising = current.close > previous_close
    matched = (
        drawdown_pct >= drawdown_threshold
        and repair_pct >= repair_threshold
        and rising
    )
    reasons: list[str] = []
    if drawdown_pct < drawdown_threshold:
        reasons.append(f"阶段回撤 {drawdown_pct:.2f}% 未达到 {drawdown_threshold:.2f}%。")
    if repair_pct < repair_threshold:
        reasons.append(f"低点后修复 {repair_pct:.2f}% 未达到 {repair_threshold:.2f}%。")
    if not rising:
        reasons.append("评估日收盘没有高于前一交易日，尚未形成修复。")
    return _evaluated(
        matched=matched,
        direction="up" if matched else None,
        measurements={
            "peakClose": _round(peak),
            "peakDate": previous[peak_index].trade_date.isoformat(),
            "lowClose": _round(low.close),
            "lowDate": low.trade_date.isoformat(),
            "close": _round(current.close),
            "drawdownPct": _round(drawdown_pct),
            "repairPct": _round(repair_pct),
            "windowDays": window,
        },
        thresholds=_thresholds(params),
        coverage={"barsBefore": len(previous), "window": window},
        reasons=reasons,
    )


# --- R9 波动收窄后突破 -----------------------------------------------------


def _bollinger(bars: list[Bar], window: int) -> tuple[float, float, float] | None:
    if len(bars) < window:
        return None
    closes = [item.close for item in bars[-window:]]
    mean = sum(closes) / window
    variance = sum((value - mean) ** 2 for value in closes) / window
    deviation = math.sqrt(variance)
    return mean, mean + 2 * deviation, mean - 2 * deviation


def evaluate_r9(
    *, bars: list[Bar], target: date, params: dict[str, object],
    required_dates: list[date] | None = None,
) -> dict[str, Any]:
    window = int(params["window"])
    lookback = int(params["lookback"])
    bandwidth_threshold = float(params["bandwidthPct"])
    target_bar = _target_bar(bars, target)
    if isinstance(target_bar, dict):
        return target_bar
    gap = _required_gap(bars, required_dates)
    if gap is not None:
        return gap
    index, current = target_bar
    history = bars[:index]
    if len(history) < window + lookback:
        return _insufficient(
            reason=f"评估日前不足 {window + lookback} 个交易日的收盘价，无法判断带宽低位。",
            coverage={"barsBefore": len(history), "window": window, "lookback": lookback},
        )
    # 前一日（不含评估日）的布林带是突破参照；带宽低位只看突破前 lookback 天。
    prior = history[-window:]
    band = _bollinger(prior, window)
    if band is None:
        return _insufficient(reason="布林带窗口不足。")
    _, upper, lower = band
    widths: list[float] = []
    start = len(history) - lookback
    for position in range(start, len(history)):
        window_bars = history[position - window + 1 : position + 1]
        current_band = _bollinger(window_bars, window)
        if current_band is None:
            continue
        mean, band_upper, band_lower = current_band
        widths.append((band_upper - band_lower) / mean * 100.0 if mean > 0 else 0.0)
    if not widths:
        return _insufficient(reason="带宽低位窗口内没有可计算的布林带。")
    narrowest = min(widths)
    direction = "up" if current.close > upper else "down" if current.close < lower else None
    narrow = narrowest <= bandwidth_threshold
    matched = narrow and direction is not None
    reasons: list[str] = []
    if not narrow:
        reasons.append(f"近期最窄布林带宽 {narrowest:.2f}% 高于低位阈值 {bandwidth_threshold:.2f}%。")
    elif direction is None:
        reasons.append("收盘未突破前一日布林上轨或下轨。")
    return _evaluated(
        matched=matched,
        direction=direction if narrow else None,
        measurements={
            "close": _round(current.close),
            "upper": _round(upper),
            "lower": _round(lower),
            "minBandwidthPct": _round(narrowest),
            "windowDays": window,
            "lookbackDays": lookback,
        },
        thresholds=_thresholds(params),
        coverage={
            "barsBefore": len(history),
            "window": window,
            "lookback": lookback,
            "bandwidthSamples": len(widths),
        },
        reasons=reasons,
    )


# --- R6 观察组普遍走强或转弱 -----------------------------------------------


def evaluate_r6(
    *,
    group_id: str,
    group_name: str,
    members: list[dict[str, Any]],
    params: dict[str, object],
    window_start: date | None,
    window_end: date,
) -> dict[str, Any]:
    """组内方向广度与涨跌幅中位数；覆盖不足时明确记为数据不足。

    `members` 每项是 `{securityId, bars, name}`，成员范围由调用方固定（首次评估
    的成员后续补数重评沿用）。窗口按市场交易日历统一：`window_start` 是
    `window_end` 之前第 `window+1` 个交易日，成员只有在这两个边界日都有日线才
    参与计算；停牌、缺目标日 bar 或窗口起点缺 bar 的成员计入 missing。
    """
    window = int(params["window"])
    minimum = int(params["minCoverage"])
    up_breadth = float(params["upBreadthPct"])
    down_breadth = float(params["downBreadthPct"])
    up_median = float(params["upMedianPct"])
    down_median = float(params["downMedianPct"])
    returns: list[float] = []
    missing: list[str] = []
    matched_members: list[dict[str, Any]] = []
    coverage: dict[str, Any] = {
        "groupTotal": len(members),
        "evaluable": 0,
        "missing": len(members),
        "missingSecurityIds": [],
        "windowDays": window,
        "windowStart": None if window_start is None else window_start.isoformat(),
        "windowEnd": window_end.isoformat(),
    }
    if window_start is None:
        coverage["missingSecurityIds"] = [
            str(member["securityId"]) for member in members
        ][:50]
        return _insufficient(
            reason="市场交易日历不足以确定组内统一窗口的起点，无法判断组内方向。",
            coverage=coverage,
        )
    for member in members:
        bars: list[Bar] = member["bars"]
        start_bar = _bar_on(bars, window_start)
        end_bar = _bar_on(bars, window_end)
        if start_bar is None or end_bar is None or start_bar[1].close <= 0:
            missing.append(str(member["securityId"]))
            continue
        change = (end_bar[1].close / start_bar[1].close - 1.0) * 100.0
        returns.append(change)
        matched_members.append(
            {"securityId": member["securityId"], "name": member.get("name", ""), "returnPct": _round(change)}
        )
    coverage["evaluable"] = len(returns)
    coverage["missing"] = len(missing)
    coverage["missingSecurityIds"] = missing[:50]
    if len(returns) < minimum:
        return _insufficient(
            reason=(
                f"组内可评估成员 {len(returns)} 只，少于覆盖下限 {minimum} 只，"
                "无法判断组内方向。"
            ),
            measurements={"members": matched_members[:100]},
            coverage=coverage,
        )
    positive = sum(1 for value in returns if value > 0)
    negative = sum(1 for value in returns if value < 0)
    flat = len(returns) - positive - negative
    breadth_up = positive / len(returns) * 100.0
    median = statistics.median(returns)
    direction = None
    if breadth_up >= up_breadth and median >= up_median:
        direction = "up"
    elif breadth_up <= down_breadth and median <= down_median:
        direction = "down"
    reasons: list[str] = []
    if direction is None:
        reasons.append(
            f"上涨占比 {breadth_up:.1f}%、涨跌幅中位数 {median:.2f}%，未达到走强或转弱条件。"
        )
    return _evaluated(
        matched=direction is not None,
        direction=direction,
        measurements={
            "groupTotal": len(members),
            "evaluable": len(returns),
            "positive": positive,
            "negative": negative,
            "flat": flat,
            "breadthUpPct": _round(breadth_up),
            "medianReturnPct": _round(median),
            "groupName": group_name,
            "groupId": group_id,
            "windowStart": window_start.isoformat(),
            "windowEnd": window_end.isoformat(),
            "members": matched_members[:100],
        },
        thresholds=_thresholds(params),
        coverage=coverage,
        reasons=reasons,
    )


RULE_EVALUATORS = {
    "R2": evaluate_r2,
    "R3": evaluate_r3,
    "R5": evaluate_r5,
    "R9": evaluate_r9,
}

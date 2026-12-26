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


def unknown(status, day, detail, **values):
    return dict(status=status, matched=None, changed=None, reason=f"{day} {detail}", measurements=values)


def rule_result(reason, *, matched, signal, **values):
    """matched 表示当日符合，signal 表示触发信号。旧发布和接口沿用 changed 字段。"""
    return dict(status="evaluated", matched=matched, changed=signal, reason=reason, measurements=values)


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


def evaluate_volume_move(rows, p, *, truncated=False):
    one, two = (evaluate_volume_window(rows, k, p, truncated=truncated) for k in (1, 2))
    values = dict(single=one, pair=two, extreme=None)
    size = p["extremeDays"] + 1
    if not window_gap(rows, size):
        past = [row.close for row in rows[-size:-1]]
        close = rows[-1].close
        values["extreme"] = "high" if close > max(past) else "low" if close < min(past) else "none"
    if one["matched"]:
        direction = one["direction"]
        reason = "单日达标"
        if two["matched"] and two["direction"] != direction:
            direction = "upThenDown" if direction == "down" else "downThenUp"
            reason = "双窗方向变化"
        elif two["matched"]:
            reason = "双窗同向达标"
        elif two["matched"] is None:
            reason += "，两日方向未知，" + two["reason"]
        return rule_result(reason, matched=True, signal=True, direction=direction, **values)
    if not two["matched"]:
        for window in (one, two):
            if window["matched"] is None:
                return {**window, "measurements": values}
        return rule_result("两个窗口均未同时达到涨跌幅和放量要求", matched=False, signal=False, **values)

    direction = values["direction"] = two["direction"]
    if one["matched"] is None:
        return rule_result("两日达标，单日未知，" + one["reason"], matched=True, signal=None, **values)
    # 昨日单日优先，双窗冲突时也不使用两日方向。
    for k in (1, 2):
        previous = evaluate_volume_window(rows[:-1], k, p, truncated=truncated)
        if previous["matched"] is None:
            return rule_result("两日达标，昨日方向未知，" + previous["reason"], matched=True, signal=None, **values)
        if previous["matched"]:
            reverse = previous["direction"] != direction
            return rule_result(
                "两日方向反转" if reverse else "两日同向延续",
                matched=True,
                signal=reverse,
                previousDirection=previous["direction"],
                **values,
            )
    return rule_result("两日首次达标", matched=True, signal=True, **values)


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


def evaluate_trend_window(bars, p):
    fit = trend_fit(bars)
    return reached(fit["slopePct"],p["slopePct"]) and reached(p["residualPct"],fit["residualPct"]), fit


def evaluate_steady_rise(rows, p, *, truncated=False):
    n = p["days"]
    if problem := window_gap(rows, n, truncated=truncated):
        return problem
    bars = rows[-n:]
    hit, values = evaluate_trend_window(bars, p)
    half = n // 2
    values.update(
        returnPct=100 * (bars[-1].close / bars[0].close - 1),
        volumeRatio=None,
        volumeClass="unknown",
        streak=0,
    )
    if all(
        b.volume is not None and math.isfinite(b.volume) and b.volume >= 0 for b in bars[:half] + bars[-half:]
    ):
        base = math.fsum(b.volume for b in bars[:half])
        if base:
            ratio = math.fsum(b.volume for b in bars[-half:]) / base
            values.update(
                volumeRatio=ratio,
                volumeClass=(
                    "expand"
                    if reached(ratio, p["expand"])
                    else "flat"
                    if reached(ratio, p["shrink"])
                    else "shrink"
                ),
            )
    if not hit:
        previous = rows[-n - 1 : -1]
        exited = None if len(previous) < n or window_gap(previous, n) else evaluate_trend_window(previous, p)[0]
        return rule_result(
            "退出稳步上升" if exited else "斜率或残差波动率未达标", matched=False, signal=False, exited=exited, **values
        )

    streak = 1
    gap = f"{rows[0].date} 前缺少历史，请补齐日线和交易日历"
    for end in range(len(rows) - 1, n - 1, -1):
        window = rows[end - n : end]
        if problem := gap_at(window[0]):
            gap = problem["reason"]
            break
        if evaluate_trend_window(window, p)[0]:
            streak += 1
            continue
        values.update(streak=streak, streakTruncated=False)
        if streak > 1:
            return rule_result("持续符合", matched=True, signal=False, **values)
        for i in range(end - 1, n - 1, -1):
            earlier = rows[i - n : i]
            if not window_gap(earlier, n) and evaluate_trend_window(earlier, p)[0]:
                return rule_result("重新进入", matched=True, signal=True, **values)
        return rule_result("可核实历史内首次进入", matched=True, signal=True, **values)
    values.update(streak=streak, streakTruncated=True, streakGap=gap)
    return rule_result(
        "持续符合，连续天数仅计已知区间" if streak > 1 else "当前符合，昨日窗口不足，需补历史",
        matched=True,
        signal=False if streak > 1 else None,
        **values,
    )


@dataclass
class RepairCycle:
    peak: Day | None = None
    low: Day | None = None
    age: int = 0
    highest: int = 0

    def step(self, day, qualifies, p):
        """每个交易日只前进一步。先结算老周期，再为次日留下新前高。"""
        if self.peak:
            self.age += 1
            if self.age > p["maxDays"]:
                self.peak = None
        result = rule_result("尚无达到回撤门槛的调整", matched=False, signal=False)
        if self.peak:
            if self.low is None or day.close < self.low.close:
                self.low, self.highest = day, 0
            a, low = self.peak.close, self.low.close
            depth = 100 * (a - low) / a
            values = dict(
                peakDate=self.peak.date, peak=a, lowDate=self.low.date, low=low, age=self.age, depthPct=depth
            )
            if low < a and reached(depth, p["depthPct"]):
                progress = 100 * (day.close - low) / (a - low)
                stage = sum(reached(progress, t) for t in (p["reboundPct"], p["nearPct"], 100))
                new_stage = stage > self.highest
                self.highest = max(self.highest, stage)
                name = ("未达初步反弹", "初步反弹", "接近前高", "收复前高")[stage]
                result = rule_result(
                    name if new_stage or not stage else name + "，本轮已到达",
                    matched=stage > 0,
                    signal=new_stage,
                    stage=stage,
                    highestStage=self.highest,
                    progressPct=progress,
                    **values,
                )
            elif low < a:
                result = rule_result("回撤深度不足", matched=False, signal=False, **values)
            if day.close >= a:
                self.peak = None
        if not self.peak and qualifies:
            self.peak, self.low, self.age, self.highest = day, None, 0, 0
        return result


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


def evaluate_drawdown_repair(rows, p, *, truncated=False):
    h = p["peakDays"]
    start = cycle_start(rows, h, p["maxDays"], truncated)
    if isinstance(start,dict):
        return start
    cycle = RepairCycle()
    for i in range(start + h - 1, len(rows)):
        day = rows[i]
        result = cycle.step(day, day.close == max(b.close for b in rows[i - h + 1 : i + 1]), p)
    result["measurements"].update(coverageFrom=rows[start].date, truncated=truncated or start > 0)
    return result


def evaluate_rules(rows, params=DEFAULTS, *, truncated=False):
    results = {}
    for key, compute in (
        ("volumeMove", evaluate_volume_move),
        ("steadyRise", evaluate_steady_rise),
        ("drawdownRepair", evaluate_drawdown_repair),
    ):
        if key not in params:
            continue
        try:
            results[key] = compute(rows, params[key], truncated=truncated)
        except (ArithmeticError, ValueError) as exc:
            results[key] = unknown("error", rows[-1].date, f"计算异常，请核对行情与参数 ({exc})")
    return results

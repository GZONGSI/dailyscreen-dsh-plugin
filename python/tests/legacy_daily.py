"""升级前的三榜计算样本，仅用于独立对照新计算图与历史读取结果。"""

import math
from dataclasses import dataclass

from dailyscreen_plugin.monitoring.builtin import (
    DEFAULTS, Day, cycle_start, evaluate_volume_window, gap_at, reached, trend_fit, unknown, window_gap,
)


def rule_result(reason, *, matched, signal, **values):
    """matched 表示当日符合，signal 表示触发信号。旧发布和接口沿用 changed 字段。"""
    return dict(status="evaluated", matched=matched, changed=signal, reason=reason, measurements=values)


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

"""新版计算图到原三榜发布格式的适配层。符合和信号仅取自图，旧发布无需转换。"""

import math
from ..domain import DomainError
from . import builtin, rule_graphs
from .composition import Evaluation, Program


def compile_rules(params):
    return {k: Program(d, params[k]) for k, d in rule_graphs.BUILTIN.items() if k in params}


def trend(e, out, values, i):
    n = e.program.params["days"]
    if out["matched"] is None:
        return builtin.window_gap(e.bars, n, truncated=e.truncated)
    streak = out["readings"]["streak"]
    m = dict(
        e.fits[i, n],
        returnPct=values["returnPct"],
        volumeRatio=values["volumeRatio"],
        volumeClass={"量缩": "shrink", "量增": "expand", "量平": "flat"}.get(
            out["measurements"]["type"], "unknown"
        ),
        streak=streak["value"],
    )
    reason = out["reason"]
    if out["matched"]:
        m["streakTruncated"] = bool(streak["reason"])
        if m["streakTruncated"]:
            m["streakGap"] = (
                f"{e.bars[0].date} 前缺少历史，请补齐日线和交易日历"
                if i + 1 - m["streak"] < n
                else streak["reason"]
            )
            reason = (
                "持续符合，连续天数仅计已知区间" if m["streak"] > 1 else "当前符合，昨日窗口不足，需补历史"
            )
    else:
        m["exited"] = out["measurements"]["previous"]
        reason = "退出稳步上升" if m["exited"] else "斜率或残差波动率未达标"
    return dict(status="evaluated", reason=reason, measurements=m)


def repair(e, out, values, i):
    p = e.program.params
    data = e.cycles[i, p["peakDays"], p["maxDays"]]
    if "status" in data:
        return data
    m = dict(data)
    if not m["depthPct"]:
        del m["depthPct"]
        reason = "尚无达到回撤门槛的调整"
    elif not out["tests"]["depth"]:
        m.pop("progressPct")
        reason = "回撤深度不足"
    else:
        m.update(stage=values["stage"], highestStage=values["highestStage"])
        reason = out["measurements"]["type"]
        if out["matched"] and not out["changed"]:
            reason += "，本轮已到达"
    return dict(status="evaluated", reason=reason, measurements=m)


def volume(e, out, values, i):
    def window(key, j):
        hit = e.at(e.program.lookup("group", key), j).value
        if hit is None:
            n = 1 if key == "single" else 2
            size = n + e.program.params["baseDays"]
            rows = e.bars[: j + 1]
            if issue := builtin.window_gap(rows, size, truncated=e.truncated):
                return issue
            for row in rows[-size:]:
                if row.volume is None:
                    return builtin.unknown("missing", row.date, "成交量缺失，请补行情")
                if not math.isfinite(row.volume) or row.volume < 0:
                    return builtin.unknown("error", row.date, "成交量异常，请核对行情")
            return builtin.unknown("error", rows[-n - 1].date, "基准均量为零，请核对成交量")
        pct = e.at(e.program.readings[key + "returnPct"], j).value
        ratio = e.at(e.program.readings[key + "multiple"], j).value
        return dict(
            status="evaluated",
            matched=hit,
            returnPct=pct,
            multiple=ratio,
            direction=("up" if pct > 0 else "down") if hit else None,
        )

    one, two = (window(k, i) for k in ("single", "pair"))
    m = dict(
        single=one, pair=two, extreme={"新高": "high", "新低": "low", "区间内": "none"}.get(values["extreme"])
    )
    if out["matched"] is None:
        gap = one if one["matched"] is None else two
        return dict(gap, measurements=m)
    reason = "两个窗口均未同时达到涨跌幅和放量要求"
    if out["matched"]:
        m["direction"] = {"先涨后跌": "upThenDown", "先跌后涨": "downThenUp", "上涨": "up", "下跌": "down"}[
            out["measurements"]["type"]
        ]
        if one["matched"]:
            reason = "单日达标"
            if two["matched"]:
                reason = "双窗同向达标" if one["direction"] == two["direction"] else "双窗方向变化"
            elif two["matched"] is None:
                reason += "，两日方向未知，" + two["reason"]
        elif one["matched"] is None:
            reason = "两日达标，单日未知，" + one["reason"]
        else:
            reason = "两日首次达标"
            for key in ("single", "pair"):
                prev = window(key, i - 1)
                if prev["matched"] is None:
                    reason = "两日达标，昨日方向未知，" + prev["reason"]
                    break
                if prev["matched"]:
                    m["previousDirection"] = prev["direction"]
                    reason = "两日方向反转" if out["changed"] else "两日同向延续"
                    break
    return dict(status="evaluated", reason=reason, measurements=m)


FORMATS = dict(steadyRise=trend, volumeMove=volume, drawdownRepair=repair)


def evaluate(programs, rows, truncated=False):
    results = {}
    for key, program in programs.items():
        try:
            e = Evaluation(program, rows, truncated=truncated)
            out = e.result()
            values = {k: v["value"] for k, v in out["readings"].items()}
            out.update(FORMATS[key](e, out, values, len(rows) - 1))
            results[key] = out
        except (ArithmeticError, ValueError, DomainError) as exc:
            results[key] = builtin.unknown("error", rows[-1].date, f"计算异常，请核对行情与参数 ({exc})")
    return results

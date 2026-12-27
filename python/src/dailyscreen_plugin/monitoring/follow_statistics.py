"""后续目标按完整的同口径收盘窗口核对，不完整时不能推断未达到。"""

from collections import defaultdict
from statistics import median

from .builtin import reached
from .composition import number
from .models import invalid


def thresholds(payload):
    gain, drop = payload.get("gain", 5), payload.get("drop", 5)
    if not number(gain) or gain <= 0 or not number(drop) or not 0 < drop <= 100:
        raise invalid("涨幅须大于零，回撤幅度须大于零且不超过 100%")
    return gain, drop


def cycle_fields(spec, params):
    """只有同一版价格周期指标、同一窗口的明确输出才有可核对的参照。"""
    parts = defaultdict(dict)
    for row in spec.get("readings", []):
        expr = row["expr"]
        if not isinstance(expr, list) or expr[:3] != ["ref", "priceCycle", 1]:
            continue
        args = {
            k: params.get(v[1:]) if isinstance(v, str) and v.startswith("$") else v
            for k, v in expr[4].items()
        }
        parts[args.get("h"), args.get("limit")][expr[3]] = row["id"]
    required = {"peakDate", "lowDate", "age", "peak", "low", "progressPct"}
    usable = [
        (limit, keys) for (_, limit), keys in parts.items() if number(limit) and required <= keys.keys()
    ]
    return usable[0] if len(usable) == 1 else None


def reference(fields, readings):
    limit, keys = fields
    data = {name: readings.get(key, {}).get("value") for name, key in keys.items()}
    if (
        not data["peakDate"]
        or not data["lowDate"]
        or any(not number(data[k]) for k in ("age", "peak", "low", "progressPct"))
    ):
        return None
    peak, low = data["peak"], data["low"]
    if peak <= low or low <= 0:
        return None
    # 用留存的修复进度复原判定日收盘，按相同比例换至本次复权基准。
    close = low + (peak - low) * data["progressPct"] / 100
    if close <= 0:
        return None
    return dict(
        peakDate=data["peakDate"],
        lowDate=data["lowDate"],
        daysLeft=limit - data["age"],
        peak=peak / close,
        low=low / close,
    )


def touches(bars, targets, cycle):
    gain, drop = targets
    hits = {}
    high = first = bars[0].close
    if cycle and reached(1, cycle["peak"]):
        hits["recovery"] = dict(status="判定日已收复", date=bars[0].date, days=0)
    for i, b in enumerate(bars[1:], 1):
        high = max(high, b.close)
        change = 100 * (b.close / first - 1)
        loss = 100 * (high - b.close) / high
        for key, value, target in (("gain", change, gain), ("drop", loss, drop)):
            if key not in hits and reached(value, target):
                hits[key] = dict(status="达到", date=b.date, days=i, value=value)
        if cycle and "recovery" not in hits:
            if i > cycle["daysLeft"]:
                status = "周期到期"
            elif not reached(b.close / first, cycle["low"]):
                status = "新低重置"
            elif reached(b.close / first, cycle["peak"]):
                status = "达到"
            else:
                continue
            hits["recovery"] = dict(status=status, date=b.date, days=i)
    if cycle:
        hits.setdefault("recovery", dict(status="窗口内未达到"))
        hits["recovery"].update(
            peakDate=cycle["peakDate"],
            lowDate=cycle["lowDate"],
            reference=cycle["peak"] * first,
            remaining=cycle["daysLeft"],
        )
    return hits


def report(targets, cycles, selected, paths, measure):
    result = []
    for key, target in (("gain", targets[0]), ("drop", targets[1]), ("recovery", None)):
        if key == "recovery" and not cycles:
            continue
        groups = defaultdict(list)
        elapsed = []
        for i in selected:
            path = paths[i]
            hit = path.get("touches", {}).get(key)
            if hit:
                status = hit["status"]
                if status == "达到":
                    elapsed.append(hit["days"])
            elif "excluded" in path:
                status = path["excluded"]
            elif key == "recovery":
                status = "无可核对周期"
            else:
                status = "窗口内未达到"
            groups[status].append(i)
        result.append(
            dict(
                id=key,
                target=target,
                medianDays=median(elapsed) if elapsed else None,
                rows=[dict(name=name, measure=measure(ids)) for name, ids in groups.items()],
            )
        )
    return result

"""在每天的完整候选里先排名，后续窗口只用于评价已经确定的名单。"""

from .models import invalid


def ordered(candidates, descending):
    """先固定证券身份顺序，再稳定排序。空值永远排在最后。"""
    ids = sorted(candidates)
    available = (sid for sid in ids if candidates[sid] is not None)
    result = sorted(available, key=candidates.get, reverse=descending)
    result.extend(sid for sid in ids if candidates[sid] is None)
    return result


def compare(table, columns, days, samples, payload, measure, ranked):
    cap = payload.get("capacity", 10)
    direction = payload.get("direction", "desc")
    if type(cap) is not int or cap < 1 or direction not in ("asc", "desc"):
        raise invalid("请核对每日阅读名额与方向")
    defaults = set(table.sorts.values())
    if len(defaults) != 1:
        return dict(reason="没有统一的默认排序，请选择一个方案版本回算。")
    default, order = defaults.pop()
    options = {c["id"]: c for c in columns if c["numeric"]}
    base = next((c for c in columns if c["id"] == default), None)
    if not base or order not in ("asc", "desc") or base["reason"]:
        return dict(reason="原排序缺少可比读数。可改看表现概览或选择一个版本回算。")
    if not options:
        return dict(reason="没有可供对照的数值读数，仍可查看基础表现。")
    key = payload.get("rankBy")
    alt = options.get(key) if isinstance(key, str) else None
    if not alt:
        alt = next((col for k, col in options.items() if k != default), next(iter(options.values())))
        if not key and alt["id"] == default:
            direction = "desc" if order == "asc" else "asc"
    field = alt["id"]
    all_rows = [[], []]
    inside, enters, exits = [], [], []
    daily = []

    def group(ids):
        result = measure(ids)
        ranked.append(result["group"])
        return result

    def top(data):
        return [i for i in data if samples[i]["rank"]["before"] <= cap]

    kind = payload.get("list", "changed")
    for day in reversed(days):
        if day.get("missing"):
            continue
        members = {samples[i]["securityId"]: i for i in day[kind]}
        orders = []
        for n, (col, desc) in enumerate(((default, order == "desc"), (field, direction == "desc"))):
            values = {sid: table.data[i].get(col) for sid, i in members.items()}
            sequence = [members[sid] for sid in ordered(values, desc)]
            all_rows[n].extend(sequence)
            orders.append(sequence)
            name = ("before", "after")[n]
            for pos, i in enumerate(sequence, 1):
                rank = samples[i].setdefault("rank", dict(capacity=cap))
                rank[name] = pos
                rank[name + "Value"] = table.data[i].get(col)
        a, b = orders
        same = top(b[:cap])
        added = [i for i in b[:cap] if samples[i]["rank"]["before"] > cap]
        removed = [i for i in a[:cap] if samples[i]["rank"]["after"] > cap]
        inside.extend(same)
        enters.extend(added)
        exits.extend(removed)
        daily.append(
            dict(
                date=day["date"],
                total=len(a),
                selected=min(cap, len(a)),
                same=len(same),
                added=len(added),
                before=group(a)["group"],
                after=group(b)["group"],
            )
        )

    def summary(ids, side):
        levels = [[], [], []]
        for i in ids:
            levels[min(2, (samples[i]["rank"][side] - 1) // cap)].append(i)
        return [group(layer) for layer in levels]

    before = summary(all_rows[0], "before")
    after = summary(all_rows[1], "after")
    a, b = before[0]["median"], after[0]["median"]
    return dict(
        capacity=cap,
        default=base,
        defaultDirection=order,
        alternative=alt,
        direction=direction,
        warning="原对照读数不可比，已切换至可用读数。" if key and key != field else None,
        before=before,
        after=after,
        delta=b - a if a is not None and b is not None else None,
        kept=group(inside),
        added=group(enters),
        removed=group(exits),
        days=daily,
    )

"""一次逐日比较生成可分页的交集、漏选和全名单差异。"""

from collections import Counter, defaultdict
from itertools import combinations

from . import board_statistics as stats, boards, builtin, daily, parameters, statistics_window
from .composition import number
from .models import invalid
from .ranking_statistics import ordered

DIFFERENCES = {
    "kept": "保留",
    "added": "新增",
    "removed": "退出",
    "neither": "均未进入",
    "enteredScope": "进入范围",
    "leftScope": "离开范围",
    "unknown": "无法判断",
}


def inputs(conn, data):
    from .hub import plans

    mode = data.get("mode", "actual")
    kind = data.get("list", "changed")
    method = data.get("comparison", "coverage")
    keys = data.get("planIds")
    fixed = data.get("versions")
    if (
        mode not in ("actual", "replay")
        or kind not in ("matched", "changed")
        or method not in ("coverage", "versions")
        or not isinstance(keys, list)
        or not all(isinstance(k, str) for k in keys)
        or len(set(keys)) != len(keys)
    ):
        raise invalid("请核对方案、来源和名单")
    if fixed is not None:
        if (
            method != "versions"
            or mode != "replay"
            or len(keys) != 1
            or not isinstance(fixed, list)
            or len(fixed) != 2
            or not all(type(v) is int and v > 0 for v in fixed)
            or fixed[0] == fixed[1]
        ):
            raise invalid("请选择同一方案的两个不同版本回算")
    elif method == "versions" and len(keys) != 2:
        raise invalid("请选择两个方案对照完整名单")
    elif len(keys) < 2:
        raise invalid("请至少选两个不同方案，核对来源和名单")
    catalog = plans(conn)
    if set(keys) - catalog.keys():
        raise invalid("选择的方案已变化")
    configs = []
    if fixed is not None:
        (key,) = keys
        for v in fixed:
            versions, config = parameters.get(conn, v, key=key)
            config[key]["enabled"] = True
            configs.append((versions, config))
        # 每侧按索引区分，保留原方案身份。
        keys = [key, key]
    elif mode == "replay":
        versions, config = parameters.get(conn)
        configs.append(({k: versions[k] for k in keys}, {k: dict(config[k], enabled=True) for k in keys}))
    reports = [dict(id=k, name=catalog[k]["name"], versions=[], definitions=[]) for k in keys]
    return keys, configs, reports


def frames_at(core, now, day, keys, configs):
    with core.storage.transaction(read_only=True) as conn:
        if not configs:
            frames = boards.published(conn, day, None, keys)
            return [frames.get(k) for k in keys]
        pools = {}
        captured = [
            daily.capture_config(conn, day.isoformat(), now, versions, config, pools=pools)
            for versions, config in configs
        ]
    if len(captured) == 1:
        frames = boards.computed_frames(captured[0])
        return [frames[k] for k in keys]
    return [boards.computed_frames(c)[k] for k, c in zip(keys, captured)]


def describe(report, part, label, kind):
    key = report["id"]
    v = part["version"]
    if v not in report["versions"]:
        report["versions"].append(v)
        report["definitions"].append(dict(plan=boards.original_plan(key, part), dates=[], count=0))
    definition = report["definitions"][report["versions"].index(v)]
    definition["dates"].append(label)
    definition["count"] += sum(row[kind] is True for row in part["rows"].values())
    return dict(
        id=key,
        version=v,
        evaluationId=part.get("evaluationId"),
        ruleVersion=definition["plan"]["ruleVersion"],
    )


def partition(frames, kind):
    rows = [part["rows"] for part in frames]
    # 动态成员的历史缺口不能据以断言当日一定在组外。固定名单按留存成员判断。
    incomplete = [
        part["rows"]
        for part in frames
        if part["coverage"].get("scopeWarning")
        and part["params"].get("plan", {}).get("scope", {}).get("kind", "pool") in ("pool", "group")
    ]
    all_ids = set.union(*(set(cells) for cells in rows))
    shared = set.intersection(*(set(cells) for cells in rows))
    known = {
        sid
        for sid in shared
        if all(c[sid][kind] is not None and not c[sid]["scope"].get("scopeGap") for c in rows)
    }
    missing = all_ids - shared
    uncertain = {sid for sid in missing if any(sid not in cells for cells in incomplete)}
    return known, missing - uncertain, (shared - known) | uncertain


def rank_day(reports, frames, known, unknown, kind, capacity):
    from .review import ranking

    chosen = defaultdict(list)
    ranks = []
    for n, (report, part) in enumerate(zip(reports, frames)):
        cells = part["rows"]
        uncertain = len(unknown.intersection(cells))
        report["outside"] += len(cells) - len(known) - uncertain
        report["unknown"] += uncertain
        for field in ("matched", "changed"):
            report[field] += sum(cells[sid][field] is True for sid in known)
        value, desc = ranking(dict(part, ruleKey=report["id"]))
        candidates = {sid: value(cells[sid]["readings"]) for sid in known if cells[sid][kind] is True}
        report["eligible"] += len(candidates)
        order = ordered(candidates, desc)
        ranks.append({sid: dict(rank=rank, sortValue=candidates[sid]) for rank, sid in enumerate(order, 1)})
        for sid in order[:capacity]:
            chosen[sid].append(n)
    return chosen, ranks


def selections_for(day_indices, chosen, ranks, target, reports, outcomes, groups, sources, label, capacity):
    """保留原有按方案翻页入口，同时把共同范围中的证券日只登记一次。"""
    for n, (rep, order, source) in enumerate(zip(reports, ranks, sources)):

        def sample(sid):
            return dict(
                date=label,
                securityId=sid,
                version=source["version"],
                evaluationId=source["evaluationId"],
                sortValue=order.get(sid, {}).get("sortValue"),
                **outcomes[sid],
            )

        for sid, rank in order.items():
            if rank["rank"] > capacity:
                break
            rep["selected"].append(dict(sample(sid), rank=rank["rank"]))
        for sid in sorted(target):
            idx = day_indices[sid]
            if n in chosen.get(sid, ()):
                groups[f"hit:{n}"].append(idx)
                if len(chosen[sid]) == 1:
                    groups[f"only:{n}"].append(idx)
            else:
                reason = "超出阅读名额" if sid in order else "未进入所选名单"
                groups[("over:" if sid in order else "absent:") + str(n)].append(idx)
                rep["missed"].append(dict(sample(sid), reason=reason))
    for sid, selected in chosen.items():
        idx = day_indices[sid]
        groups["combined"].append(idx)
        for n in selected:
            groups[f"pair:{n}:{n}"].append(idx)
            if len(selected) > 1:
                reports[n]["overlap"] += 1
        for a, b in combinations(selected, 2):
            groups[f"pair:{a}:{b}"].append(idx)
    for sid in sorted(target):
        groups["hits" if sid in chosen else "missAll"].append(day_indices[sid])


def compare_days(core, data, now, end):
    kind = data.get("list", "changed")
    version_diff = data.get("comparison") == "versions"
    capacity = data.get("capacity", 10)
    horizon = data.get("horizon", 5)
    gain = data.get("gain", 5)
    if (
        type(horizon) is not int
        or horizon < 1
        or not version_diff
        and (type(capacity) is not int or capacity < 1 or not number(gain))
    ):
        raise invalid("请核对每日名额、后续交易日数和涨幅门槛")
    with core.storage.transaction(read_only=True) as conn:
        keys, configs, reports = inputs(conn, data)
        floor, calendar = daily.calendar(conn, end, now)
        days, observation = statistics_window.interval(calendar, floor, data, horizon)
        periods = daily.suspensions(conn)
    if not version_diff:
        for rep in reports:
            rep.update(
                selected=[], missed=[], matched=0, changed=0, unknown=0, outside=0, eligible=0, overlap=0
            )
    missing = []
    scope_warnings = []
    excluded = Counter()
    members = []
    sources = {}
    groups = defaultdict(list)
    series = {}
    unique = set()
    events = {}

    def outcome(sid, i):
        if i + horizon >= len(observation):
            return dict(excluded="未到期")
        if sid not in series:
            with core.storage.transaction(read_only=True) as conn:
                series[sid] = daily.timeline(conn, sid, observation, periods[sid])[0]
        return stats.path_result(series[sid][i : i + horizon + 1])

    for i, day in enumerate(days):
        label = day.isoformat()
        yield dict(stage="逐日比较", done=i, total=len(days))
        frames = frames_at(core, now, day, keys, configs)
        absent = [k for k, part in zip(keys, frames) if part is None]
        if absent:
            missing.append(dict(date=label, plans=absent))
            continue
        sources[label] = [describe(r, f, label, kind) for r, f in zip(reports, frames)]
        for rep, part in zip(reports, frames):
            if warning := part["coverage"].get("scopeWarning"):
                scope_warnings.append(
                    dict(date=label, name=rep["name"], version=part["version"], reason=warning)
                )
        rows = [f["rows"] for f in frames]
        known, outside, unknown = partition(frames, kind)
        chosen, ranks = (
            ({}, []) if version_diff else rank_day(reports, frames, known, unknown, kind, capacity)
        )
        unique.update(chosen)
        indices = {}
        outcomes = {}
        for sid in sorted(known | outside | unknown):
            index = indices[sid] = len(members)
            member = dict(securityId=sid, date=label, dayIndex=i)
            if version_diff:
                group = (
                    "unknown"
                    if sid in unknown
                    else statistics_window.difference(rows[0].get(sid), rows[1].get(sid), kind)
                )
                member["reason"] = DIFFERENCES[group]
                groups[group].append(index)
            else:
                member["ranks"] = [order.get(sid) for order in ranks]
                if sid in outside:
                    member["reason"] = "范围外"
                    groups["outside"].append(index)
                elif sid in unknown:
                    member["reason"] = "判断未知"
                    groups["unknown"].append(index)
                else:
                    member["reason"] = f"入选 {len(chosen.get(sid, ()))} 个方案"
            members.append(member)
            if sid not in known:
                continue
            groups["common"].append(index)
            event = events[index] = outcomes[sid] = outcome(sid, i)
            if "returnPct" in event:
                groups["available"].append(index)
            else:
                groups["incomplete"].append(index)
                excluded[event["excluded"]] += 1
        if not version_diff:
            targets = {
                sid
                for sid, v in outcomes.items()
                if "returnPct" in v and builtin.reached(v["returnPct"], gain)
            }
            groups["targets"].extend(indices[s] for s in sorted(targets))
            selections_for(
                indices, chosen, ranks, targets, reports, outcomes, groups, sources[label], label, capacity
            )

    names = core.catalog.names_for(sorted({s["securityId"] for s in members}))
    for member in members:
        member["name"] = names.get(member["securityId"], member["securityId"])
    result = dict(
        start=days[0].isoformat(),
        end=days[-1].isoformat(),
        targetDate=end.isoformat(),
        mode=data.get("mode", "actual"),
        list=kind,
        horizon=horizon,
        plans=reports,
        subjectDays=len(groups["common"]),
        available=len(groups["available"]),
        excluded=excluded,
        missing=missing,
        scopeWarnings=scope_warnings,
        dates=list(sources),
        comparison="versions" if version_diff else "coverage",
    )
    if not version_diff:
        for n, rep in enumerate(reports):
            for row in rep["selected"] + rep["missed"]:
                row["name"] = names.get(row["securityId"], row["securityId"])
            perf = stats.summarize(rep["selected"])
            perf.pop("samples")
            rep.update(
                performance=perf,
                covered=len(groups[f"hit:{n}"]),
                securities=len({r["securityId"] for r in rep["selected"]}),
            )
        readings = len(groups["combined"])
        result.update(
            capacity=capacity,
            gain=gain,
            targetHits=len(groups["targets"]),
            repeated=sum(len(r["selected"]) for r in reports) - readings,
            readings=readings,
            securities=len(unique),
        )
    result["groups"] = {k: len(indices) for k, indices in groups.items()}
    if data.get("paged"):
        result.update(members=members, sources=sources, selections=groups, events=events)
    return result


def summary(session, result):
    # 兼容已有的「按方案已选 / 漏选」索引顺序。新的交叉分组按证券日指向同一条记录。
    legacy = session["legacy"] = []
    for plan in result["plans"]:
        for name in ("selected", "missed"):
            if name in plan:
                rows = plan[name]
                plan[name] = dict(offset=len(legacy), length=len(rows))
                legacy.extend(rows)
    session["primary"] = result["horizon"]
    session["events"] = {result["horizon"]: result.pop("events")}
    session["samples"] = result.pop("members")
    session["sources"] = result.pop("sources")
    session["groups"] = result.pop("selections")


def proof(core, session, payload):
    index, side = payload["proof"], payload.get("side")
    if type(index) is not int or not 0 <= index < len(session["samples"]):
        raise invalid("请选择本次比较中的样本")
    sample = session["samples"][index]
    day = sample["date"]
    plans = session["sources"][day]
    if type(side) is not int or not 0 <= side < len(plans):
        raise invalid("请选择本次比较中的方案")
    source = plans[side]
    from .statistics_samples import read_evidence

    return read_evidence(core, session, sample, source["id"], source, allow_outside=True)["before"]

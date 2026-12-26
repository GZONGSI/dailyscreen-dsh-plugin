"""今日关注按证券合并来源，订阅是读取时的过滤条件，不改发布或跟踪。"""

from collections import defaultdict
from datetime import date
import json

from . import boards, daily, parameters as p, tracking, tracking_rules as tr
from .models import normalize_date


def today(core, conn, now, data):
    day = data.get("targetDate") or p.latest(conn, now)
    reasons = defaultdict(list)
    plans = tracks = 0
    frames = {}
    if day:
        current = date.fromisoformat(normalize_date(day, "判定日"))
        daily.calendar(conn, current, now)
        frames = boards.published(conn, current, None, None)
        rules = tr.Rules(conn)
        for key, frame in sorted(frames.items()):
            row = conn.execute("SELECT body FROM hub_preferences WHERE id=?", (key,)).fetchone()
            subscriptions = json.loads(row[0])["events"] if row else ["changed"]
            if not subscriptions:
                continue
            plan = boards.original_plan(key, frame)
            outputs = tr.outputs(rules.program(plan))
            for sid, item in frame["rows"].items():
                for event in subscriptions:
                    value = (
                        item.get(event)
                        if event in ("matched", "changed")
                        else item.get("public", {}).get(event)
                    )
                    if value is not True or event not in outputs:
                        continue
                    ref = outputs[event]
                    label = ref["name"]
                    note = (
                        item["reason"] if event in ("matched", "changed") else ref.get("description") or label
                    )
                    reasons[sid].append(
                        dict(
                            kind="plan",
                            planId=key,
                            planVersion=plan["version"],
                            ruleId=plan["ruleId"],
                            ruleVersion=plan["ruleVersion"],
                            evaluationId=frame["evaluationId"],
                            name=plan["name"],
                            event=event,
                            label=label,
                            reason=note,
                            matched=item["matched"],
                            readings=item.get("readings", {}),
                            classification=boards.kind(key, item),
                        )
                    )
                    plans += 1
        batches = {}
        for bid, sid, raw in conn.execute(
            """SELECT batch_id,security_id,t.body FROM track_steps t
                JOIN track_batches b ON b.id=t.batch_id WHERE b.subscribed=1 AND t.day=? AND t.status!='waiting'
                ORDER BY batch_id,security_id""",
            (day,),
        ):
            if bid not in batches:
                batches[bid] = tracking.get(conn, bid)
            batch = batches[bid]
            step = json.loads(raw)
            if step["status"] in batch["events"]:
                reasons[sid].append(
                    dict(
                        kind="track",
                        batchId=bid,
                        name=batch["goal"],
                        start=batch["start"],
                        event=step["status"],
                        planId=batch.get("planId"),
                        reason=step["reason"],
                        step=step,
                    )
                )
                tracks += 1
    names = core.catalog.names_for(list(reasons))
    items = [
        dict(securityId=sid, name=names.get(sid, sid), reasons=rows) for sid, rows in sorted(reasons.items())
    ]
    return dict(
        targetDate=day,
        items=items,
        published=len(frames),
        counts=dict(
            plans=plans,
            tracks=tracks,
            securities=len(items),
            multiple=sum(len(v) > 1 for v in reasons.values()),
        ),
    )


def ranking(frame):
    plan = frame["params"].get("plan", {})
    key = plan.get("ruleId", frame.get("ruleKey"))
    if key == "volumeMove":

        def multiple(m):
            return max((m[k]["multiple"] for k in ("single", "pair") if m[k].get("matched")), default=None)

        return multiple, True
    if key == "steadyRise":
        return lambda m: m.get("residualPct"), False
    if key == "drawdownRepair":
        return lambda m: m.get("progressPct"), True
    display = frame["params"]["custom"]["display"]
    return lambda m: m["values"][display["sort"]]["value"] if m.get("values") else None, display[
        "direction"
    ] == "desc"


def compare(core, data):
    """相同名额、相同可判断范围。未满期和缺口不进入有后续证据的分母。"""
    from . import board_statistics as stats
    from .models import invalid
    from .composition import number
    from .hub import plans

    now = core._clock()
    mode = data.get("mode", "actual")
    keys = data.get("planIds")
    capacity = data.get("capacity", 10)
    horizon = data.get("horizon", 5)
    gain = data.get("gain", 5)
    kind = data.get("list", "changed")
    if (
        mode not in ("actual", "replay")
        or kind not in ("matched", "changed")
        or not isinstance(keys, list)
        or not all(isinstance(k, str) for k in keys)
        or len(set(keys)) != len(keys)
        or len(keys) < 2
    ):
        raise invalid("请至少选两个不同方案，核对来源和名单")
    if (
        type(capacity) is not int
        or capacity < 1
        or type(horizon) is not int
        or horizon < 1
        or not number(gain)
    ):
        raise invalid("请核对每日名额、后续交易日数和涨幅门槛")
    with core.storage.transaction(read_only=True) as conn:
        catalog = plans(conn)
        if set(keys) - catalog.keys():
            raise invalid("选择的方案已变化")
        end = date.fromisoformat(normalize_date(data.get("targetDate") or p.latest(conn, now), "截止日"))
        _, days = daily.calendar(conn, end, now)
        start = normalize_date(data.get("start") or days[max(0, len(days) - 20)].isoformat(), "统计起日")
        if start > days[-1].isoformat() or start < days[0].isoformat():
            raise invalid("请核对统计区间和交易日历")
        stamp = stats.snapshot_signature(conn, end)
        periods = daily.suspensions(conn)
    reports = {
        k: dict(
            id=k,
            name=catalog[k]["name"],
            selected=[],
            missed=[],
            matched=0,
            changed=0,
            unknown=0,
            outside=0,
            versions=[],
            eligible=0,
            overlap=0,
        )
        for k in keys
    }
    missing = []
    subject_days = available = target_hits = repeated = readings = 0
    excluded = defaultdict(int)
    series = {}
    unique = set()

    def outcome(sid, i):
        if i + horizon >= len(days):
            return dict(excluded="未到期")
        if sid not in series:
            with core.storage.transaction(read_only=True) as conn:
                series[sid] = daily.timeline(conn, sid, days, periods[sid])[0]
        return stats.path_result(series[sid][i : i + horizon + 1])

    for i, day in enumerate(days):
        label = day.isoformat()
        if label < start:
            continue
        if mode == "actual":
            with core.storage.transaction(read_only=True) as conn:
                frames = boards.published(conn, day, None, None)
        else:
            frames = {k: boards.frame(core.storage, day, now, catalog[k]["version"], only=k)[k] for k in keys}
        if not all(k in frames for k in keys):
            missing.append(dict(date=label, plans=[k for k in keys if k not in frames]))
            continue
        known = set.intersection(
            *(
                {
                    sid
                    for sid, r in frames[k]["rows"].items()
                    if r[kind] is not None and not r["scope"].get("scopeGap")
                }
                for k in keys
            )
        )
        subject_days += len(known)
        outcomes = {sid: outcome(sid, i) for sid in sorted(known)}
        benchmark = {sid for sid, v in outcomes.items() if "returnPct" in v and v["returnPct"] >= gain}
        available += sum("returnPct" in v for v in outcomes.values())
        for v in outcomes.values():
            if "excluded" in v:
                excluded[v["excluded"]] += 1
        target_hits += len(benchmark)
        reads = defaultdict(list)
        for key in keys:
            part = frames[key]
            rep = reports[key]
            part["ruleKey"] = key
            if part["version"] not in rep["versions"]:
                rep["versions"].append(part["version"])
            cells = part["rows"]
            rep["outside"] += len(cells) - len(known)
            rep["unknown"] += sum(r[kind] is None for r in cells.values())
            for field in ("matched", "changed"):
                rep[field] += sum(cells[sid][field] is True for sid in known)
            value, desc = ranking(part)
            candidates = {
                sid: value(cells[sid]["measurements"]) for sid in sorted(known) if cells[sid][kind] is True
            }
            rep["eligible"] += len(candidates)
            ranked = sorted(
                (s for s, v in candidates.items() if v is not None), key=candidates.get, reverse=desc
            )
            ranked.extend(s for s, v in candidates.items() if v is None)
            selected = set(ranked[:capacity])

            def sample(sid):
                return dict(
                    securityId=sid,
                    date=label,
                    evaluationId=part.get("evaluationId"),
                    version=part["version"],
                    sortValue=candidates.get(sid),
                    **outcomes[sid],
                )

            for rank, sid in enumerate(ranked[:capacity], 1):
                reads[sid].append(key)
                unique.add(sid)
                rep["selected"].append(dict(sample(sid), rank=rank))
            for sid in sorted(benchmark - selected):
                rep["missed"].append(
                    dict(sample(sid), reason="超出阅读名额" if sid in candidates else "未进入所选名单")
                )
        readings += len(reads)
        for sid, ids in reads.items():
            if len(ids) > 1:
                repeated += len(ids) - 1
                for key in ids:
                    reports[key]["overlap"] += 1
    stats.check_snapshot(core, stamp)
    names = core.catalog.names_for(
        sorted(unique | {x["securityId"] for r in reports.values() for x in r["missed"]})
    )
    for rep in reports.values():
        for entry in rep["selected"] + rep["missed"]:
            entry["name"] = names.get(entry["securityId"], entry["securityId"])
        perf = stats.summarize(rep["selected"])
        perf.pop("samples")
        rep.update(
            performance=perf,
            covered=target_hits - len(rep["missed"]),
            securities=len({r["securityId"] for r in rep["selected"]}),
        )
    return dict(
        start=start,
        targetDate=end.isoformat(),
        mode=mode,
        list=kind,
        capacity=capacity,
        horizon=horizon,
        gain=gain,
        plans=list(reports.values()),
        subjectDays=subject_days,
        available=available,
        excluded=excluded,
        targetHits=target_hits,
        missing=missing,
        repeated=repeated,
        readings=readings,
        securities=len(unique),
    )

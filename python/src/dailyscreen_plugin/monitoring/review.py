"""今日关注按证券合并来源，订阅是读取时的过滤条件，不改发布或跟踪。"""

from collections import defaultdict
from datetime import date
import json

from . import boards, daily, parameters as p, readings, tracking, tracking_rules as tr
from .models import invalid, normalize_date
from .rule_graphs import BUILTIN


def trends(conn, days, ids):
    """只为屏内证券读取到判定日为止的价量。前端用同一日线摘要核对发布与跟踪依据。"""
    if not isinstance(ids, list) or len(ids) > 24 or not all(isinstance(s, str) and s for s in ids):
        raise invalid("一次最多查看 24 只证券的走势")
    periods = daily.suspensions(conn)
    result = {}
    for sid in dict.fromkeys(ids):
        rows, basis = daily.timeline(conn, sid, days, periods[sid])
        result[sid] = dict(
            digest=basis["digest"],
            bars=[[b.date, b.close, b.volume] for b in rows[-24:]],
        )
    return result


def plan_events(rule_id, events):
    """内置规则的公开项与名单同义。旧设置勾选两种时，全部符合已经包含当天信号。"""
    if rule_id not in BUILTIN:
        return events
    if "matched" in events or "hit" in events:
        return ["matched"]
    return ["changed"] if "changed" in events or "signal" in events else []


def display_settings(conn, now, data, plans):
    """只读当天的名单和批次变化。浏览器用证券身份合并预览，切换选项不用再查库。"""
    day = data.get("targetDate") or p.latest(conn, now)
    if day:
        day = normalize_date(day, "判定日")
        daily.calendar(conn, date.fromisoformat(day), now)
    saved = {k: json.loads(body)["events"] for k, body in conn.execute("SELECT id,body FROM hub_preferences")}
    sources = {}
    for key, plan in plans.items():
        events = plan_events(plan["ruleId"], saved.get(key, ["changed"]))
        sources[key] = dict(id=key, events=events, hits={}, published=False)
    for key, eid in conn.execute("SELECT rule_key,evaluation_id FROM daily_current WHERE target_date=?", (day,)):
        if key not in sources:
            continue
        sources[key]["published"] = True
        hits = sources[key]["hits"]
        for sid, changed, matched, public in conn.execute(
            """SELECT security_id,json_extract(outcome,'$.changed'),json_extract(outcome,'$.matched'),
                      json_extract(outcome,'$.public') FROM daily_outcomes WHERE evaluation_id=?""", (eid,)
        ):
            if changed:
                hits.setdefault("changed", []).append(sid)
            if matched:
                hits.setdefault("matched", []).append(sid)
            if public and plans[key]["ruleId"] not in BUILTIN:
                for event, value in json.loads(public).items():
                    if value is True:
                        hits.setdefault(event, []).append(sid)

    batches = {}
    for bid, start, goal, source, subscribed in conn.execute(
        """SELECT id,start,json_extract(body,'$.goal'),json_extract(body,'$.source'),subscribed
           FROM track_batches ORDER BY start DESC,created_at DESC,id"""
    ):
        batches[bid] = dict(batchId=bid, start=start, goal=goal, source=source, subscribed=bool(subscribed),
                            events=saved.get(bid, list(tracking.CHANGES)), hits={})
    for bid, sid, status in conn.execute(
        "SELECT batch_id,security_id,status FROM track_steps WHERE day=? AND status!='waiting'", (day,)
    ):
        batches[bid]["hits"].setdefault(status, []).append(sid)
    return dict(targetDate=day, plans=list(sources.values()), batches=list(batches.values()))


def today(core, conn, now, data):
    day = data.get("targetDate") or p.latest(conn, now)
    brief = data.get("brief") is True
    reasons = defaultdict(list)
    plans = tracks = 0
    frames = {}
    if day:
        current = date.fromisoformat(normalize_date(day, "判定日"))
        daily.calendar(conn, current, now)
        saved = {
            key: json.loads(body).get("events", [])
            for key, body in conn.execute("SELECT id,body FROM hub_preferences")
        }
        frames = boards.published(conn, current, None, None, subscriptions=saved)
        rules = tr.Rules(conn)
        for key, frame in sorted(frames.items()):
            subscriptions = saved.get(key, ["changed"])
            if not subscriptions:
                continue
            plan = boards.original_plan(key, frame)
            subscriptions = plan_events(plan["ruleId"], subscriptions)
            program = rules.program(plan)
            outputs = tr.outputs(program)
            columns = program.d.get("display", {}).get("columns", []) if program else []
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
                            digest=item.get("basis", {}).get("digest"),
                            name=plan["name"],
                            event=event,
                            label=label,
                            reason=note,
                            matched=item["matched"],
                            readings=(
                                {k: v for k, v in item.get("readings", {}).items() if k in columns}
                                if brief and program else item.get("readings", {})
                            ),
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
                batches[bid] = tracking.get(conn, bid, include_origin=False)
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
                        step=(
                            {k: step[k] for k in ("status", "stage", "stageName", "lock", "basis", "confirm", "invalidate") if k in step}
                            if brief else step
                        ),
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
    if key in BUILTIN:
        display = BUILTIN[key]["display"]
        column = display["sort"]
    else:
        custom = frame["params"]["custom"]
        display = custom["display"]
        column = readings.column(custom, display["sort"])
    return lambda values: values.get(column, {}).get("value"), display["direction"] == "desc"


def compare(core, data):
    """相同名额、相同可判断范围。未满期和缺口不进入有后续证据的分母。"""
    from . import board_statistics as stats, comparison_statistics, statistics_window

    if "cursor" in data:
        return stats.advance(core, dict(data, ruleKey=None))
    now = core._clock()
    with core.storage.transaction(read_only=True) as conn:
        latest = p.latest(conn, now)
        end = date.fromisoformat(normalize_date(data.get("targetDate") or latest, "截止日"))
        statistics_window.check_cutoff(end,latest)
        stamp = stats.snapshot_signature(conn, end)

    steps = comparison_statistics.compare_days(core, data, now, end)
    return stats.paginate(core, None, data, stamp, steps, comparison_statistics.summary)

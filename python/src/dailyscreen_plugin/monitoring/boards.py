"""三榜与统计共用的历史截面。原发布只从固定结果读取，统一版本回算不写库。"""

from __future__ import annotations

import json
from bisect import bisect_left
from collections import defaultdict
from datetime import date

from ..market import store as market
from ..statistics.store import current_groups
from . import builtin, daily, pages, parameters as p, readings
from .models import invalid, normalize_date

BOARD = "monitoring.daily.board"
STATISTICS = "monitoring.daily.statistics"


def frame(storage, day, now, version=None, *, selected=None, only=None, evaluation_id=None, adjust=None):
    if evaluation_id is not None and (not isinstance(evaluation_id, str) or not evaluation_id.startswith("daily-")):
        raise invalid("旧版监控引用已退役，请重新选择三榜发布")
    if evaluation_id is not None and version is not None:
        raise invalid("已固定发布的查询不能同时指定回算版本")
    with storage.transaction(read_only=True) as conn:
        if version is None:
            if adjust is not None:
                raise invalid("临时调整请指定回算版本")
            return published(conn, day, evaluation_id, only)
        key = only or selected
        versions, config = p.get(conn)
        versions = {k: v for k, v in versions.items() if k in builtin.DEFAULTS}
        chosen, values = p.get(conn, version, key=key)
        if only:
            versions, config = chosen, values
            config[key]["enabled"] = True
        else:
            # 其它榜以各自现行参数作对照，不套用本榜版本号。
            versions.update(chosen)
            config.update(values)
            config[key]["enabled"] = True
        if adjust is not None:
            config = p.patch(config,{key:adjust},conn=conn)
            config[key]["enabled"] = True
        captured = daily.capture_config(conn, day.isoformat(), now, versions, config)
    return computed_frames(captured)


def computed_frames(captured):
    versions, params, coverage, results = daily.compute_config(captured)
    return {
        k: dict(version=versions[k], params=params[k], coverage=coverage[k], source="replay",
                rows={item["securityId"]: item for item in items})
        for k, items in results.items()
    }


def published(conn, day, evaluation_id, only, *, subscriptions=None):
    if isinstance(only, str):
        only = (only,)
    result = {}
    for eid, definition in conn.execute(
        """SELECT e.evaluation_id,e.definition FROM daily_evaluations e
        LEFT JOIN daily_current c ON e.target_date=c.target_date AND e.rule_key=c.rule_key
        WHERE e.target_date=? AND e.evaluation_id=coalesce(?,c.evaluation_id)""",
        (day.isoformat(), evaluation_id),
    ):
        meta = json.loads(definition)
        key = meta["ruleKey"]
        if only and key not in only:
            continue
        # 今日关注大多只订阅信号。先排除没发信号的证券，公开状态仍按各自的订阅判定。
        events = subscriptions.get(key, ["changed"]) if subscriptions is not None else None
        if events == []:
            # 仍计作一次发布，未订阅的名单不需要读取整份证券证据。
            result[key] = dict(**meta, evaluationId=eid, rows={})
            continue
        condition = ""
        if events == ["changed"]:
            condition = " AND json_extract(outcome,'$.changed')=1"
        elif events == ["matched"]:
            condition = " AND json_extract(outcome,'$.matched')=1"
        rows = {
            sid: readings.load(raw, meta)
            for sid, raw in conn.execute(
                "SELECT security_id,outcome FROM daily_outcomes WHERE evaluation_id=?" + condition, (eid,)
            )
        }
        result[key] = dict(**meta, evaluationId=eid, rows=rows)
    return result


def kind(key, item):
    key = item.get("ruleId", key)
    if item.get("status") == "insufficient":
        return "样本不足"
    if not item["matched"]:
        return "未知" if item["matched"] is None else "未符合"
    label = item.get("label")
    if key == "volumeMove" and label in ("先涨后跌", "先跌后涨"):
        return "方向变化"
    return label or "符合"


def volume_signal_label(item, bars, params):
    """仅补充榜单说明。单日达标必触发信号，原发布没有保存昨日方向。"""
    m = item.get("details", {})
    if not m.get("single", {}).get("matched"):
        if item["changed"] is None:
            return "信号未知"
        if not item["changed"]:
            return "持续"
        return "转向" if m.get("previousDirection") else "新进入"
    if len(bars) < 2:
        return "前值未知"
    for size in (1, 2):
        previous = builtin.evaluate_volume_window(bars[:-1], size, params)
        if previous["matched"] is None:
            return "前值未知"
        if previous["matched"]:
            direction = item["readings"].get("singleDirection", {}).get("value")
            if direction is None:
                return "方向未知"
            return "同向再触发" if readings.MOVE[previous["direction"]] == direction else "转向"
    return "新进入"


def matches_group(group, ids):
    if not group:
        return True
    if ids is None:
        return False
    if group == "@observed":
        return bool(ids)
    if group == "@unobserved":
        return not ids
    return group in ids


def matches_board_filters(item, key, filters, names):
    sid = item["securityId"]
    scope = item["scope"]
    return (
        filters.get("query", "").strip().casefold() in (sid + names.get(sid, "")).casefold()
        and matches_group(filters.get("group"), scope.get("groupIds"))
        and (not filters.get("state") or filters["state"] == (scope["classification"] or "unknown"))
        and (not filters.get("kind") or filters["kind"] == kind(key, item))
    )


def original_plan(key, part):
    params = part["params"]
    if "plan" in params:
        return params["plan"]
    custom = params.get("custom")
    return dict(id=key,version=part["version"],name=custom["name"] if custom else p.RULES[key][0],
                ruleId=key,ruleVersion=part["version"] if custom else 1,
                params={k:v for k,v in params.items() if k not in ("custom","importDays","enabled")},
                scope=dict(kind="pool"),schedule="close",enabled=True,stages=[])


def condition_members(definition, rows):
    """只更改入选所用的条件，不改当日读数、公开状态或发布的原结论。"""
    from .composition import logic
    groups=[g for g in definition.get("groups",[]) if not g.get("paused")]
    tests=[c for g in groups for c in g["conditions"] if not c.get("paused")]
    def decide(values,omit=None,allow=None):
        result = []
        for g in groups:
            parts = [values.get(c["id"]) for c in g["conditions"] if not c.get("paused")
                     and c["id"]!=omit and (allow is None or c["id"] in allow)]
            if parts:
                hit=logic(g.get("mode","all"),parts)
                result.append(not hit if g.get("exclude") and hit is not None else hit)
        return logic(definition.get("mode","all"),result)
    seen=set()
    for c in tests:
        k = c["id"]
        seen.add(k)
        near = [sid for sid,r in rows.items() if r["matched"] is False
                and decide(r.get("tests",{}),omit=k) is True]
        passed = [sid for sid,r in rows.items() if r.get("tests",{}).get(k) is True]
        remaining = [sid for sid,r in rows.items() if decide(r.get("tests",{}),allow=seen) is True]
        yield c, near, passed, remaining


def breakdown(definition, rows):
    near = {}
    funnel = []
    for c, missing, passed, remaining in condition_members(definition, rows):
        near[c["id"]] = set(missing)
        funnel.append(dict(id=c["id"], name=c["name"], near=len(missing),
                           passed=len(passed), remaining=len(remaining)))
    return near,funnel


def selected_slice(key,rows,definition,slice_id):
    near,funnel = breakdown(definition,rows) if any("tests" in r for r in rows.values()) else ({},[])
    public = [dict(id=item["id"],name=item["name"],kind=item["kind"],
                   count=sum(r.get("public",{}).get(item["id"]) is True for r in rows.values()))
              for item in definition.get("public",[])]
    def matches(sid,item):
        if slice_id == "focus":
            return False  # 统计回查只读取明确指定的证券，避免携带同时入选的整份名单。
        if slice_id=="scope":
            return True
        if slice_id == "insufficient":
            return item["status"] == "insufficient"
        if slice_id == "unknown":
            return item["matched"] is None and item["status"] != "insufficient"
        if slice_id=="changed":
            return item["changed"] is True
        if slice_id.startswith("near:"):
            return sid in near.get(slice_id[5:],())
        if slice_id.startswith("public:"):
            return item.get("public",{}).get(slice_id[7:]) is True
        return item["matched"] is True
    return matches,funnel,public


def published_counts(conn, target, *, exclude=None):
    """只取其他方案的页签数字，避免解析整日全部发布及逐项证据。"""
    return {
        key: dict(subjects=n, matched=matched, changed=changed, evaluated=evaluated, insufficient=short)
        for key, n, matched, changed, evaluated, short in conn.execute(
            """SELECT c.rule_key, count(o.security_id),
                      count(CASE WHEN json_extract(o.outcome, '$.matched')=1 THEN 1 END),
                      count(CASE WHEN json_extract(o.outcome, '$.changed')=1 THEN 1 END),
                      count(json_extract(o.outcome, '$.matched')),
                      count(CASE WHEN json_extract(o.outcome,'$.status')='insufficient' THEN 1 END)
               FROM daily_current c LEFT JOIN daily_outcomes o USING(evaluation_id)
               WHERE c.target_date=? AND c.rule_key IS NOT ? GROUP BY c.rule_key""",
            (target, exclude),
        )
    }


def with_chart(item, rid, params, window, bars, basis):
    """更正过的行情不覆盖原判定。走势、方向说明与日线摘要必须一致。"""
    size = window or {
        "volumeMove": 15,
        "steadyRise": params.get("days", 20),
        "drawdownRepair": (item["readings"].get("age", {}).get("value") or 15) + 5,
    }.get(rid, params.get("custom", {}).get("display", {}).get("chart", 60))
    chart = []
    if item["basis"]["digest"] == basis["digest"]:
        chart = [[b.date, b.close, b.volume] for b in bars[-size:]]
    row = dict(item, chart=chart)
    if rid == "volumeMove" and item["matched"]:
        row["moveChange"] = volume_signal_label(item, bars[-params["baseDays"] - 3:] if chart else [], params)
    return row


def membership_changes(conn, core, key, part):
    """略过重复名单。每个方案只缓存最近查过的一份对照，筛选和翻页复用。"""
    from .publications import members

    identity = part["evaluationId"]
    cached = core.monitoring.last_changes.get(key)
    if cached and cached[0] == identity:
        return cached[1]
    after = {sid for sid, row in part["rows"].items() if row["matched"] is True}
    result = None
    stamp = None
    for prior, at, current in conn.execute(
        """SELECT old.evaluation_id, old.published_at, cur.published_at
           FROM daily_evaluations cur JOIN daily_evaluations old
           ON old.rule_key=cur.rule_key AND old.target_date=cur.target_date
           WHERE cur.evaluation_id=? AND old.rowid<cur.rowid ORDER BY old.rowid DESC""",
        (identity,),
    ):
        before, _ = members(conn, prior)
        if before != after:
            result = dict(previousAt=at, currentAt=stamp or current,
                          added=sorted(after - before), removed=sorted(before - after),
                          names=core.catalog.names_for(sorted(before ^ after)))
            break
        stamp = at
    core.monitoring.last_changes[key] = (identity, result)
    return result


def sample_reason(item, rid, params, days):
    """沿用原评估的行情起点和窗口，历史名单不读取最新日线推算样本。"""
    first = item["basis"].get("firstDate")
    field = {"steadyRise": "days", "drawdownRepair": "peakDays"}.get(rid)
    if first and field and first >= days[0].isoformat():
        available = len(days) - bisect_left(days, date.fromisoformat(first))
        required = params[field]
        if available < required:
            return f"已有 {available}/{required} 个交易日，还需 {required - available} 个交易日"
    return "样本不足，待积累足够的交易日后评估"


def board(conn, core, key, days, frames, payload, *, inputs=None):
    counts = {}
    for rule, part in frames.items():
        rows = part["rows"].values()
        counts[rule] = dict(
            matched=sum(r["matched"] is True for r in rows),
            changed=sum(r["changed"] is True for r in rows),
            subjects=len(rows),
            evaluated=sum(r["matched"] is not None for r in rows),
            insufficient=sum(r["status"] == "insufficient" for r in rows),
        )
    part = frames.get(key)
    rid = part["params"].get("plan", {}).get("ruleId", key) if part else key
    rows = part["rows"] if part else {}
    from .rule_graphs import BUILTIN
    definition = BUILTIN.get(rid) or (part["params"].get("custom",{}).get("definition") if part else None) or {}
    matches,funnel,public = selected_slice(key,rows,definition,payload.get("slice") or "matched")
    names = core.catalog.names_for(list(rows))
    groups = current_groups(conn)
    current = defaultdict(list)
    for sid, gid, star in conn.execute("SELECT security_id,group_id,starred FROM observation_memberships"):
        current[sid].append(("★ " if star else "") + groups.get(gid, gid))
    items = []
    for sid, item in rows.items():
        for gid in item["scope"].get("groupIds") or []:
            groups.setdefault(gid, gid)
        if not matches(sid,item) and sid != payload.get("focus"):
            continue
        if item["status"] == "insufficient":
            item = dict(item, reason=sample_reason(item, rid, part["params"], days))
        items.append(dict(
            item, name=names.get(sid, sid), kind=kind(key, item), chart=[],
            fitDays=part["params"]["days"] if rid == "steadyRise" else None,
            currentGroups=current[sid],
        ))
    paged = payload.get("paged") and len(items) > pages.PAGE_SIZE
    if items and not paged:
        periods = daily.suspensions(conn)
        for i, item in enumerate(items):
            sid = item["securityId"]
            bars, basis = inputs[sid][1:] if inputs is not None else daily.timeline(conn, sid, days, periods[sid])
            items[i] = with_chart(item, rid, part["params"], payload.get("chartDays"), bars, basis)
    gaps = []
    for sid, row in rows.items():
        if row["matched"] is not None or row["status"] == "insufficient":
            continue
        status = row["status"]
        reason = row["reason"]
        if rid == "drawdownRepair" and status == "missing" and row["basis"].get("calendarTruncated"):
            required = part["params"]["peakDays"] + part["params"]["maxDays"]
            covered = part["coverage"]["tradeDays"]
            if part["params"]["peakDays"] <= covered < required and "日历" in reason:
                status = "calendar"
                reason = f"连续交易日历仅覆盖 {covered} 日，确认调整周期至少需 {required} 日"
        gaps.append(dict(securityId=sid, status=status, reason=reason))
    result = dict(
        counts=counts,
        items=items, funnel=funnel, public=public,
        groups=groups,
        custom=part["params"].get("custom") if part else None,
        meta=dict({k: v for k, v in part.items() if k != "rows"},plan=original_plan(key,part)) if part else None,
        gaps=gaps,
    )
    if paged:
        return pages.index(core, result, chart=(days, rid, part["params"], payload.get("chartDays")))
    return result


def read(core, operation, payload, *, trial=None):
    from . import board_statistics, history, statistics_window

    window = payload.get("chartDays", 0)
    if type(window) is not int or window not in (0, 20, 60, 120, 250):
        raise invalid("请核对走势图窗口")
    key = payload.get("ruleKey")
    if not isinstance(key, str):
        raise invalid("请选择榜单")
    if "slice" in payload and not isinstance(payload["slice"],str):
        raise invalid("请核对查看范围")
    if "adjust" in payload and payload.get("version") is None:
        raise invalid("临时调整请指定回算版本")
    now = core._clock()
    if operation == STATISTICS and "cursor" in payload:
        return board_statistics.advance(core, payload)
    with core.storage.transaction(read_only=True) as conn:
        from . import custom
        archive = custom.records(conn)
        versions, configs = p.get(conn)
        if key not in versions:
            raise invalid("请选择已有榜单")
        customs = {k: dict(name=row["definition"]["name"], enabled=row["enabled"], version=v)
                   for k, chain in archive.items() for v, row in [next(iter(chain.items()))]}
        customs.update({k: dict(name=v["plan"]["name"], enabled=v["enabled"], version=versions[k])
                        for k, v in configs.items() if k not in p.DEFAULTS and "plan" in v})
        latest = p.latest(conn, now)
        target = payload.get("targetDate") or latest
        job = history.progress(history.load(conn), key)
        job["calendar"] = None
        status = core.monitoring.calendar_status
        if status and job["state"] != "paused":
            peers = (p.DEFAULTS.keys() | customs.keys()) - {key}
            target_days = p.lookback(conn, reserve=True, exclude=peers)
            if status["covered"] < target_days:
                job["calendar"] = dict(status, minimum=p.lookback(conn, exclude=peers), target=target_days)
        if not target:
            return dict(customs=customs, latest=None, dates=[], publishedDates=[], job=job, counts={}, items=[], groups={}, meta=None, gaps=[])
        end = date.fromisoformat(normalize_date(target, "targetDate"))
        floor, days = daily.calendar(conn, end, now)
        version = payload.get("version")
        if operation == STATISTICS:
            statistics_window.check_cutoff(end, latest)
            stamp = board_statistics.snapshot_signature(conn, end)
        elif trial is not None:
            stamp, inputs, frame_data = trial
            history.verify_inputs(conn, now, stamp)
            result = board(conn, core, key, days, {key: frame_data}, payload, inputs=inputs)
            result["counts"].update(published_counts(conn, target, exclude=key))
        elif version is not None:
            stamp = history.signature(conn, latest)
        else:
            # 读取正式发布时，榜单、前值和走势图共用同一事务。
            frames = frame(core.storage, end, now, only=key, evaluation_id=payload.get("evaluationId"))
            result = board(conn, core, key, days, frames, payload)
            if not payload.get("evaluationId"):
                result["counts"].update(published_counts(conn, target, exclude=key))
                if key in frames and "slice" in payload:
                    result["changes"] = membership_changes(conn, core, key, frames[key])
        months = market.calendar_months(conn)
        dates = [
            d.isoformat()
            for d in market.trade_dates(conn, end=max(end, date.fromisoformat(latest or target)))
            if d.isoformat()[:7] in months
        ]
        calendar = dict(
            customs=customs,
            targetDate=target,
            latest=latest,
            dates=dates,
            publishedDates=[row[0] for row in conn.execute(
                "SELECT target_date FROM daily_current WHERE rule_key=? AND target_date<=? ORDER BY target_date",
                (key, latest or target),
            )],
            job=job,
        )
    if operation == STATISTICS:
        return board_statistics.report(core, now, key, days, floor, payload, stamp)
    if version is not None and trial is None:
        frames = frame(core.storage, end, now, version, selected=key, evaluation_id=payload.get("evaluationId"),
                       only=key if "adjust" in payload else None, adjust=payload.get("adjust"))
        with core.storage.transaction(read_only=True) as conn:
            history.verify_inputs(conn, now, stamp)
            result = board(conn, core, key, days, frames, payload)
            if "adjust" in payload:
                result["counts"].update(published_counts(conn, target, exclude=key))
    if result["meta"]:
        result["meta"]["ruleId"] = result["meta"]["params"].get("plan", {}).get("ruleId", key)
    return dict(**calendar, **result)

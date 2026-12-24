"""三榜与统计共用的历史截面。原发布只从固定结果读取，统一版本回算不写库。"""

from __future__ import annotations

import json
from collections import defaultdict
from datetime import date

from ..market import store as market
from ..market.models import SUSPENSION_CONTINUOUS
from ..statistics.store import current_groups
from . import daily, parameters as p
from .models import invalid, normalize_date

BOARD = "monitoring.daily.board"
STATISTICS = "monitoring.daily.statistics"


def frame(conn, day, now, version=None, *, only=None, evaluation_id=None):
    if evaluation_id is not None and (not isinstance(evaluation_id, str) or not evaluation_id.startswith("daily-")):
        raise invalid("旧版监控引用已退役，请重新选择三榜发布")
    if evaluation_id is not None and version is not None:
        raise invalid("已固定发布的查询不能同时指定回算版本")
    if version is not None:
        number, config = p.get(conn, version)
        params = p.enabled(config)
        if only:
            params = {only: {k: v for k, v in config[only].items() if k != "enabled"}}
        coverage, inputs = daily.snapshot(conn, day, now, config["common"]["importDays"])
        return {
            k: dict(
                version=number,
                params=params[k],
                coverage=coverage,
                source="replay",
                rows={item["securityId"]: item for item in items},
            )
            for k, items in daily.calculate(inputs, params).items()
        }
    result = {}
    for eid, definition in conn.execute(
        """SELECT e.evaluation_id,e.definition FROM daily_evaluations e
        LEFT JOIN daily_current c ON e.target_date=c.target_date AND e.rule_key=c.rule_key
        WHERE e.target_date=? AND e.evaluation_id=coalesce(?,c.evaluation_id)""",
        (day.isoformat(), evaluation_id),
    ):
        meta = json.loads(definition)
        key = meta["ruleKey"]
        if only and key != only:
            continue
        rows = {
            sid: json.loads(raw)
            for sid, raw in conn.execute(
                "SELECT security_id,outcome FROM daily_outcomes WHERE evaluation_id=?", (eid,)
            )
        }
        result[key] = dict(**meta, evaluationId=eid, rows=rows)
    return result


def kind(key, item):
    m = item["measurements"]
    if not item["matched"]:
        return "未知" if item["matched"] is None else "未符合"
    if key == "volumeMove":
        return {"up": "上涨", "down": "下跌"}.get(m["direction"], "方向变化")
    if key == "steadyRise":
        return {"shrink": "量缩", "expand": "量增", "flat": "量平"}.get(m["volumeClass"], "量能未知")
    return ["未达标", "初步反弹", "接近前高", "收复前高"][m["stage"]]


def matches(item, key, filters, names):
    sid = item["securityId"]
    scope = item["scope"]
    return (
        filters.get("query", "").strip().casefold() in (sid + names.get(sid, "")).casefold()
        and (not filters.get("group") or filters["group"] in (scope.get("groupIds") or []))
        and (not filters.get("state") or filters["state"] == (scope["classification"] or "unknown"))
        and (not filters.get("kind") or filters["kind"] == kind(key, item))
    )


def suspensions(conn):
    periods = defaultdict(list)
    for item in market.suspension_history(conn):
        if item.kind == SUSPENSION_CONTINUOUS:
            periods[item.security_id].append(item)
    return periods


def board(conn, core, now, key, days, frames, payload):
    counts = {}
    for rule, part in frames.items():
        rows = part["rows"].values()
        counts[rule] = dict(
            matched=sum(r["matched"] is True for r in rows),
            changed=sum(r["changed"] is True for r in rows),
            subjects=len(rows),
            evaluated=sum(r["matched"] is not None for r in rows),
        )
    part = frames.get(key)
    rows = part["rows"] if part else {}
    names = core.catalog.names_for(list(rows))
    periods = suspensions(conn)
    groups = current_groups(conn)
    current = defaultdict(list)
    for sid, gid, star in conn.execute("SELECT security_id,group_id,starred FROM observation_memberships"):
        current[sid].append(("★ " if star else "") + groups.get(gid, gid))
    items = []
    for sid, item in rows.items():
        for gid in item["scope"].get("groupIds") or []:
            groups.setdefault(gid, gid)
        if not item["matched"] and sid != payload.get("focus"):
            continue
        m = item["measurements"]
        size = {
            "volumeMove": 15,
            "steadyRise": part["params"].get("days", 20),
            "drawdownRepair": m.get("age", 15) + 5,
        }[key]
        bars, basis = daily.timeline(conn, sid, days, periods[sid])
        chart = []
        if item["basis"]["digest"] == basis["digest"]:
            chart = [[b.date, b.close, b.volume] for b in bars[-size:]]
        items.append(
            dict(
                **item,
                name=names.get(sid, sid),
                kind=kind(key, item),
                chart=chart,
                currentGroups=current[sid],
            )
        )
    gaps = []
    for sid, row in rows.items():
        if row["matched"] is not None:
            continue
        status = row["status"]
        reason = row["reason"]
        if key == "drawdownRepair" and status == "missing" and row["basis"].get("calendarTruncated"):
            required = part["params"]["peakDays"] + part["params"]["maxDays"]
            covered = part["coverage"]["tradeDays"]
            if part["params"]["peakDays"] <= covered < required and "日历" in reason:
                status = "calendar"
                reason = f"连续交易日历仅覆盖 {covered} 日，确认调整周期至少需 {required} 日"
        gaps.append(dict(securityId=sid, status=status, reason=reason))
    return dict(
        counts=counts,
        items=items,
        groups=groups,
        meta={k: v for k, v in part.items() if k != "rows"} if part else None,
        gaps=gaps,
    )


def read(core, operation, payload):
    from . import board_statistics, history

    key = payload.get("ruleKey")
    if key not in tuple(p.DEFAULTS):
        raise invalid("请选择内置榜单")
    now = core._clock()
    with core.storage.transaction(read_only=True) as conn:
        if operation == STATISTICS and "cursor" in payload:
            return board_statistics.advance(conn, core, payload)
        latest = p.latest(conn, now)
        target = payload.get("targetDate") or latest
        job = history.progress(history.load(conn))
        job["calendar"] = core.monitoring.calendar_status
        if not target:
            return dict(latest=None, dates=[], publishedDates=[], job=job, counts={}, items=[], groups={}, meta=None, gaps=[])
        end = date.fromisoformat(normalize_date(target, "targetDate"))
        floor, days = daily.calendar(conn, end, now)
        version = payload.get("version")
        if operation == STATISTICS:
            return board_statistics.report(conn, core, now, key, days, floor, payload)
        frames = frame(conn, end, now, version, evaluation_id=payload.get("evaluationId"))
        months = market.calendar_months(conn)
        dates = [
            d.isoformat()
            for d in market.trade_dates(conn, end=max(end, date.fromisoformat(latest or target)))
            if d.isoformat()[:7] in months
        ]
        return dict(
            targetDate=target,
            latest=latest,
            dates=dates,
            publishedDates=[row[0] for row in conn.execute(
                "SELECT target_date FROM daily_current WHERE rule_key=? AND target_date<=? ORDER BY target_date",
                (key, latest or target),
            )],
            job=job,
            **board(conn, core, now, key, days, frames, payload),
        )

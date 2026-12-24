"""参数版本、只读回算及可中断的逐日补算。后台沿用 MonitoringService 的线程和事务。"""

from __future__ import annotations

import json
from datetime import date

from ..market import store as market
from ..timekit import beijing_day, utc_stamp
from ..domain import DomainError
from . import builtin, daily, parameters as p
from .models import invalid, normalize_date


def load(conn):
    row = conn.execute("SELECT state FROM daily_work").fetchone()
    return json.loads(row[0]) if row else dict(start=None, signature=None, dates=[], total=0, paused=False)


def save(conn, job):
    conn.execute(
        "INSERT INTO daily_work VALUES(1,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state",
        (daily._json(job),),
    )


def progress(job):
    dates = job["dates"]
    state = "paused" if job["paused"] else "failed" if job.get("error") else "running" if dates else "idle"
    return dict(
        state=state,
        total=job["total"],
        done=job["total"] - len(dates),
        nextDate=dates[0] if dates else None,
        error=job.get("error"),
        start=job["start"],
    )


def prepare_change(conn, now, payload):
    preview = p.preview(conn, payload)
    if not preview["diff"] and "restore" not in payload:
        raise invalid("配置未变化")
    target = p.latest(conn, now)
    inputs = signature(conn, target)
    data = daily.compute_config(conn, target, now, preview["version"] + 1, preview["config"]) if target else None
    return preview, target, inputs, data


def verify_inputs(conn, now, expected):
    if signature(conn, p.latest(conn, now)) != expected:
        raise DomainError("state-conflict", "计算期间行情、监控范围或参数版本已变化，请刷新后重试")


def change(core, request, payload, *, control=False):
    if request.actor.kind not in ("human", "business"):
        raise invalid("会话改参请通过已核验的业务计划执行")
    now = request.now
    stamp = utc_stamp(now)
    if not control:
        if request.actor.kind == "business":
            prepared = request.prepared_change
            if isinstance(prepared, DomainError):
                raise prepared
            if not prepared:
                raise invalid("请重新核对改参计划")
        else:
            with core.storage.transaction(read_only=True) as conn:
                prepared = prepare_change(conn, now, payload)
    with core.storage.transaction() as conn:
        job = load(conn)
        if control:
            if payload == {"action": "calendar"}:
                if job["paused"]:
                    raise invalid("补算已暂停，请先在三榜参数中继续补算")
                result = dict(**progress(job), calendarRequested=True)
            elif payload in ({"action": "pause"}, {"action": "resume"}):
                job.update(paused=payload["action"] == "pause", error=None)
                save(conn, job)
                result = progress(job)
            else:
                raise invalid("请指定 pause、resume 或 calendar")
        else:
            preview, target, inputs, data = prepared
            verify_inputs(conn, now, inputs)
            version = preview["version"] + 1
            effective = target or beijing_day(now)
            source = "conversation" if request.actor.kind == "business" else "workbench"
            conn.execute(
                "INSERT INTO daily_versions VALUES(?,?,?,?,?,?,?)",
                (
                    version,
                    effective,
                    daily._json(preview["config"]),
                    daily._json(preview["diff"]),
                    stamp,
                    source,
                    payload.get("reason", ""),
                ),
            )
            if not job["start"]:
                first = conn.execute("SELECT min(target_date) FROM daily_current").fetchone()[0]
                job["start"] = min(first or effective, effective)
            save(conn, job)
            result = dict(
                version=version,
                source=source,
                diff=preview["diff"],
                effectiveDate=effective,
                reevaluation="waiting" if not target else "published",
            )
            if target:
                result.update(
                    daily.publish(conn, target, stamp, data, "parameters")
                )
                if not result["evaluations"]:
                    result["reevaluation"] = "disabled"
        core.storage.record_receipt_in(
            conn,
            request_id=request.request_id,
            actor_id=request.actor_id,
            fingerprint=request.fingerprint,
            command_name=p.CONTROL if control else p.APPLY,
            status="committed",
            created_at=stamp,
            result=result,
        )
    if control and payload["action"] == "calendar":
        core.monitoring.retry_calendar()
    return result


def query(core, kind, payload):
    now = core._clock()
    with core.storage.transaction(read_only=True) as conn:
        if kind == p.CATALOG:
            if payload:
                raise invalid("参数目录不接受额外字段")
            return dict(**p.catalog(conn, now), job=progress(load(conn)))
        if kind == p.PREVIEW:
            return dict(**p.preview(conn, payload), targetDate=p.latest(conn, now))
        return trial(conn, now, payload)


def trial(conn, now, payload):
    if set(payload) - {"targetDate", "start", "version", "variants", "ruleKey", "securityIds", "datesOnly"}:
        raise invalid("未知试算字段")
    target = normalize_date(payload.get("targetDate") or p.latest(conn, now), "targetDate")
    start = normalize_date(payload.get("start", target), "start")
    if start > target:
        raise invalid("开始日期晚于结束日期")
    version, base = p.get(conn, payload.get("version"))
    variants = payload.get("variants", [])
    if not isinstance(variants, list):
        raise invalid("variants 必须为参数组数组")
    configs = [base] + [p.patch(base, v) for v in variants]
    key = payload.get("ruleKey")
    if key is not None and key not in tuple(p.DEFAULTS):
        raise invalid("请选择内置规则")
    ids = payload.get("securityIds")
    if ids is not None and (not isinstance(ids, list) or not all(isinstance(s, str) for s in ids)):
        raise invalid("无效证券范围")
    allowed = set(ids) if ids is not None else None
    floor, days = daily.calendar(conn, date.fromisoformat(target), now)
    if date.fromisoformat(start) < floor:
        raise invalid("区间内交易日历不完整，请先补齐日历")
    if payload.get("datesOnly") is True:
        return dict(version=version, dates=[day.isoformat() for day in days if day.isoformat() >= start])
    reports = []
    for day in days:
        if day.isoformat() < start:
            continue
        # 期限改变时仍用同一份行情，按各自期限还原范围。
        limit = max(c["common"]["importDays"] for c in configs)
        coverage, inputs = daily.snapshot(conn, day, now, limit, allowed=allowed)
        populations = {limit: inputs}
        summaries = []
        for config in configs:
            period = config["common"]["importDays"]
            if period not in populations:
                members, _ = daily.scope_at(conn, floor, [d for d in days if d <= day], period)
                populations[period] = {
                    sid: (members[sid], rows, basis)
                    for sid, (_, rows, basis) in inputs.items()
                    if sid in members
                }
            params = p.enabled(config)
            if key:
                params = {key: params[key]} if key in params else {}
            results = daily.calculate(populations[period], params)
            summary = {}
            for name in [key] if key else p.DEFAULTS:
                items = results.get(name, [])
                hits = {r["securityId"] for r in items if r["matched"]}
                original = set(summaries[0][name]["matched"]) if summaries else hits
                summary[name] = dict(
                    enabled=name in params,
                    subjects=len(items),
                    importDays=period,
                    matched=sorted(hits),
                    changed=[r["securityId"] for r in items if r["changed"]],
                    unknown=[r["securityId"] for r in items if r["matched"] is None],
                    intersection=sorted(original & hits),
                    added=sorted(hits - original),
                    removed=sorted(original - hits),
                )
            summaries.append(summary)
        reports.append(dict(targetDate=day.isoformat(), coverage=coverage, variants=summaries))
    return dict(source="simulation" if variants else "replay", version=version, configs=configs, days=reports)


def signature(conn, latest):
    counts = conn.execute("""SELECT (SELECT max(rowid) FROM daily_selections),
        (SELECT max(id) FROM candidate_history),(SELECT max(id) FROM observation_membership_events),
        (SELECT max(version) FROM daily_versions),(SELECT max(rowid) FROM market_suspensions)""").fetchone()
    return daily._digest([builtin.ALGORITHM_VERSION, market.signature(conn), latest, list(counts)])


def process(service, conn):
    """每轮先核对最新日，只在发布时取写锁。未提交的日期留在队首供恢复。"""
    now = service._clock()
    with service._tx(conn):
        job = load(conn)
        latest = p.latest(conn, now)
        if not latest or job["paused"]:
            return False
        sig = signature(conn, latest)
        if job["signature"] != sig:
            if not job["start"]:
                first = conn.execute("SELECT min(target_date) FROM daily_current").fetchone()[0]
                job["start"] = first or latest
            days = market.trade_dates(
                conn, start=date.fromisoformat(job["start"]), end=date.fromisoformat(latest)
            )
            dates = [day.isoformat() for day in reversed(days)]
            job.update(signature=sig, dates=dates, total=len(dates), error=None)
            save(conn, job)
        if not job["dates"]:
            return False
        target = job["dates"][0]
    try:
        with service._tx(conn, read_only=True):
            data = daily.compute(conn, target, now)
        with service._tx(conn):
            current = load(conn)
            if current["paused"] or service._stop.is_set() or not service._auto_check:
                return False
            if current != job or signature(conn, p.latest(conn, now)) != sig:
                return True
            daily.publish(conn, target, utc_stamp(now), data, "actual" if target == latest else "backfill")
            job["dates"].pop(0)
            job["error"] = None
            save(conn, job)
        return bool(job["dates"])
    except Exception as exc:
        with service._tx(conn):
            if load(conn) == job:
                job["error"] = str(exc)
                save(conn, job)
        raise

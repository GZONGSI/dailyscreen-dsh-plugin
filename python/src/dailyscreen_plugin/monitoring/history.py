"""参数版本、只读回算及可中断的逐日补算。后台沿用 MonitoringService 的线程和事务。"""

from __future__ import annotations

import json
from datetime import date

from ..market import store as market
from ..timekit import beijing_day, utc_stamp
from .. import policies
from ..domain import DomainError
from . import builtin, daily, parameters as p
from .models import invalid, normalize_date


DEFAULT_POLICY = dict(auto=True, backfill=True, importDays=policies.DEFAULT_IMPORT_DAYS)


def policy(conn):
    row = conn.execute("SELECT json_extract(state, '$.policy') FROM daily_work").fetchone()
    value = json.loads(row[0]) if row and row[0] else DEFAULT_POLICY.copy()
    if value["importDays"] not in policies.CHOICES["importDays"]:
        value["importDays"] = policies.DEFAULT_IMPORT_DAYS
    return value


def load(conn):
    row = conn.execute("SELECT state FROM daily_work").fetchone()
    state = json.loads(row[0]) if row else {}
    keys, config = p.get(conn)
    if "rules" in state:
        for k in keys:
            job=state["rules"].setdefault(k, dict(signature=None, dates=[], total=0, paused=False))
            plan = config[k].get("plan")
            if plan and (not plan["enabled"] or plan["schedule"]=="manual"):
                job.update(signature=None,dates=[],total=0,error=None,limited=False)
        return state
    start = state.pop("start", None)
    return dict(start=start, rules={
        k: dict({"signature": None, "dates": [], "total": 0, "paused": False}, **state)
        for k in keys
    })


def paused(state):
    return {k for k, job in state["rules"].items() if job["paused"]}


def save(conn, job):
    conn.execute(
        "INSERT INTO daily_work VALUES(1,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state",
        (daily._json(job),),
    )


def progress(state, key):
    job = state["rules"][key]
    dates = job["dates"]
    status = "paused" if job["paused"] else "failed" if job.get("error") else "running" if dates else "idle"
    policy = state.get("policy", DEFAULT_POLICY)
    if status == "running" and (job.get("limited") or not policy["auto"] or (not policy["backfill"] and len(dates) < job["total"])):
        status = "waiting"
    return dict(
        state=status,
        total=job["total"],
        done=job["total"] - len(dates),
        nextDate=dates[0] if dates else None,
        error=job.get("error"),
        start=state["start"],
    )


def original_versions(payload, preview):
    if "restore" in payload:
        return {payload["ruleKey"]: 1 if payload["restore"] == "default" else payload["restore"]}
    return preview["versions"]


def capture_change(conn, now, payload):
    preview = p.preview(conn, payload)
    if not preview["diff"] and "restore" not in payload:
        raise invalid("配置未变化")
    target = p.latest(conn, now)
    versions = {k: v + 1 for k, v in preview["versions"].items()}
    inputs = signature(conn, target, preview["config"])
    captured = daily.capture_config(conn, target, now, versions, preview["config"], original=original_versions(payload, preview)) if target else None
    return preview, target, inputs, captured


def prepare_change(storage, now, payload):
    with storage.transaction(read_only=True) as conn:
        preview, target, inputs, captured = capture_change(conn, now, payload)
    release = daily.publication(storage.connection, target, daily.compute_config(captured)) if captured else None
    return preview, target, inputs, release


def verify_inputs(conn, now, expected, keys=None):
    if signature(conn, p.latest(conn, now), keys) != expected:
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
            prepared = prepare_change(core.storage, now, payload)
    with core.storage.transaction() as conn:
        job = load(conn)
        if control:
            key = payload.get("ruleKey")
            action = payload.get("action")
            if key not in tuple(job["rules"]) or set(payload) != {"ruleKey", "action"}:
                raise invalid("请选择补算榜单")
            part = job["rules"][key]
            if action == "calendar":
                if part["paused"]:
                    raise invalid("补算已暂停，请先在本榜参数中继续补算")
                result = dict(**progress(job, key), calendarRequested=True)
            elif action in ("pause", "resume"):
                part.update(paused=action == "pause", error=None)
                save(conn, job)
                result = progress(job, key)
            else:
                raise invalid("请指定 pause、resume 或 calendar")
        else:
            preview, target, inputs, data = prepared
            versions = {k: v + 1 for k, v in preview["versions"].items()}
            verify_inputs(conn, now, inputs, preview["config"])
            effective = target or beijing_day(now)
            source = "conversation" if request.actor.kind == "business" else "workbench"
            for key, number in versions.items():
                record = dict(ruleKey=key, version=number, values=preview["config"][key])
                diff = [item for item in preview["diff"] if item["ruleKey"] == key]
                if key not in p.DEFAULTS:
                    from . import custom, indicators
                    row = custom.revise(conn, key, original_versions(payload, preview)[key], record["values"],
                                        source, payload.get("reason", ""), diff)
                    indicators.persist(conn, {(key, number): row}, stamp)
                    continue
                conn.execute(
                    "INSERT INTO daily_versions(effective,config,diff,created_at,source,reason) VALUES(?,?,?,?,?,?)",
                    (effective, daily._json(record), daily._json(diff), stamp, source, payload.get("reason", "")),
                )
            if not job["start"]:
                first = conn.execute("SELECT min(target_date) FROM daily_current").fetchone()[0]
                job["start"] = min(first or effective, effective)
            save(conn, job)
            result = dict(
                versions=versions,
                **(dict(version=next(iter(versions.values()))) if len(versions) == 1 else {}),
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
    if kind == p.TRIAL:
        return trial(core.storage, now, payload)
    with core.storage.transaction(read_only=True) as conn:
        if kind == p.CATALOG:
            if set(payload) - {"ruleKey"}:
                raise invalid("参数目录只接受榜单")
            key = payload.get("ruleKey")
            result = p.catalog(conn, now, key)
            state = load(conn)
            if key:
                result["job"] = progress(state, key)
            else:
                result["jobs"] = {k: progress(state, k) for k in state["rules"]}
            return result
        return dict(**p.preview(conn, payload), targetDate=p.latest(conn, now))


def trial_plan(conn, now, payload):
    if set(payload) - {"targetDate", "start", "version", "variants", "ruleKey", "securityIds", "datesOnly", "dayOffset", "snapshot"}:
        raise invalid("未知试算字段")
    target = normalize_date(payload.get("targetDate") or p.latest(conn, now), "targetDate")
    start = normalize_date(payload.get("start", target), "start")
    if start > target:
        raise invalid("开始日期晚于结束日期")
    key = payload.get("ruleKey")
    if not key and payload.get("version") not in (None, 1):
        raise invalid("指定版本时请选择榜单")
    versions, base = p.get(conn, payload.get("version"), key=key)
    variants = payload.get("variants", [])
    if not isinstance(variants, list):
        raise invalid("variants 必须为参数组数组")
    configs = [base] + [p.patch(base, v, conn=conn) for v in variants]
    ids = payload.get("securityIds")
    if ids is not None and (not isinstance(ids, list) or not all(isinstance(s, str) for s in ids)):
        raise invalid("无效证券范围")
    allowed = set(ids) if ids is not None else None
    floor, days = daily.calendar(conn, date.fromisoformat(target), now)
    if date.fromisoformat(start) < floor:
        raise invalid("区间内交易日历不完整，请先补齐日历")
    dates = [day for day in days if day.isoformat() >= start]
    stamp = signature(conn, target, versions)
    snapshot = daily._digest([stamp, start, configs, sorted(allowed) if allowed is not None else None])
    if payload.get("snapshot", snapshot) != snapshot:
        raise invalid("试算依据已变化，请从头重新试算")
    return versions, configs, allowed, dates, stamp, snapshot


def trial(storage, now, payload):
    """按交易日固定各档共同输入。续算不持有连接，也不依赖上次请求的权限。"""
    with storage.transaction(read_only=True) as conn:
        versions, configs, allowed, dates, stamp, snapshot = trial_plan(conn, now, payload)
    key = payload.get("ruleKey")
    version = versions[key] if key else None
    if payload.get("datesOnly") is True:
        return dict(version=version, dates=[day.isoformat() for day in dates], snapshot=snapshot)
    offset = payload.get("dayOffset")
    if "dayOffset" in payload:
        if type(offset) is not int or not 0 <= offset < len(dates) or (offset and not payload.get("snapshot")):
            raise invalid("请按原试算依据及交易日进度继续")
    target = dates[-1].isoformat()
    reports = []
    for day in dates if offset is None else [dates[offset]]:
        with storage.transaction(read_only=True) as conn:
            if signature(conn, target, versions) != stamp:
                raise invalid("试算依据已变化，请从头重新试算")
            periods = {k: policies.import_days(conn, day.isoformat(), values) for k, values in configs[0].items()}
            pools = {}
            contexts = [daily.capture_config(conn, day.isoformat(), now, versions, config,
                                             allowed=allowed, pools=pools) for config in configs]
        summaries = []
        for config, ctx in zip(configs, contexts):
            _, params, coverages, results = daily.compute_config(ctx)
            summary = {}
            for name in config:
                period = periods[name]
                coverage = coverages.get(name, dict(importDays=period))
                items = results.get(name, [])
                hits = {r["securityId"] for r in items if r["matched"]}
                original = set(summaries[0][name]["matched"]) if summaries else hits
                summary[name] = dict(
                    enabled=name in params,
                    subjects=len(items),
                    importDays=period,
                    coverage=coverage,
                    matched=sorted(hits),
                    changed=[r["securityId"] for r in items if r["changed"]],
                    unknown=[r["securityId"] for r in items if r["matched"] is None],
                    intersection=sorted(original & hits),
                    added=sorted(hits - original),
                    removed=sorted(original - hits),
                )
            summaries.append(summary)
        reports.append(dict(targetDate=day.isoformat(), coverage=summaries[0][key]["coverage"] if key else None, variants=summaries))
    result = dict(versions=versions, source="simulation" if len(configs) > 1 else "replay",
                  version=version, configs=[p.editable(c) for c in configs], days=reports)
    if offset is not None:
        result.update(snapshot=snapshot, total=len(dates), targetDate=target)
    return result


def signature(conn, latest, keys=None):
    counts = conn.execute("""SELECT (SELECT max(rowid) FROM daily_selections),
        (SELECT max(id) FROM candidate_history),(SELECT max(id) FROM observation_membership_events)""").fetchone()
    versions, config = p.get(conn)
    selected = {k: versions[k] for k in (keys or versions)}
    # 行情补数或清理缺口时，序列头尚未变化也不能复用旧的完整性结论。
    bars = conn.execute("SELECT count(*) FROM market_raw_bars").fetchone()[0]
    data = [builtin.ALGORITHM_VERSION, market.signature(conn), latest, list(counts), selected, bars]
    if any("plan" in config[k] for k in selected):
        data.append("schedule-v2")  # 丢弃升级前按当前运行期生成的旧队列。
    if latest and (scope := policies.scope(conn, latest)) != policies.SCOPE:
        data.append(scope)
    if selected.keys() - p.DEFAULTS.keys():
        data.append(list(map(tuple, conn.execute("SELECT id,version FROM indicator_versions WHERE json_extract(body,'$.status')='fault' ORDER BY id,version"))))
    return daily._digest(data)


def scheduled_dates(conn, key, dates):
    # 倒序处理日期，和 parameters.get 一样取当日已生效的最高版本。
    versions = iter(conn.execute(
        "SELECT effective,body FROM plan_versions WHERE id=? ORDER BY version DESC", (key,)
    ))
    effective, raw = next(versions, ("", None))
    plan = json.loads(raw) if raw else None
    scheduled = []
    tracking = False
    for day in dates:
        while effective > day:
            effective, raw = next(versions, ("", None))
            plan = json.loads(raw) if raw else None
        # 迁移前的旧榜没有方案行，仍由原榜配置判定。
        if plan and (not plan["enabled"] or plan["schedule"] != "close" or not p.in_period(plan, day)):
            continue
        scheduled.append(day)
        if plan and plan.get("trigger"):
            tracking = True
    return scheduled, tracking


def process(service, conn):
    """每轮先核对最新日，只在发布时取写锁。未提交的日期留在队首供恢复。"""
    now = service._clock()
    from . import tracking as rounds

    latest = p.latest(conn, now)
    if not latest or not policy(conn)["auto"] or market.active_run(conn):
        return False
    # 暂停方案阻止新扫描，已发起的等待仍沿用原方法逐日结算。
    progress = rounds.prepare(conn, latest)
    with service._tx(conn):
        job = load(conn)
        settings = job.get("policy", DEFAULT_POLICY)
        if not settings["auto"] or market.active_run(conn):
            return False
        if latest != p.latest(conn, now) or progress.stale(conn):
            return True
        progress.apply(conn)
        if paused(job) == set(job["rules"]):
            return False
        if not job["start"]:
            first = conn.execute("SELECT min(target_date) FROM daily_current").fetchone()[0]
            job["start"] = first or latest
        rules = job["rules"]
        tracking = policies.get(conn, "tracking")
        floor = None
        if tracking["depth"]:
            recent = market.trade_dates(conn, end=date.fromisoformat(latest))
            if recent:
                floor = recent[max(0, len(recent) - tracking["depth"])].isoformat()
        pool = list(conn.execute("""SELECT (SELECT max(rowid) FROM daily_selections),
            (SELECT max(id) FROM candidate_history),(SELECT max(id) FROM observation_membership_events)""").fetchone())
        versions, current_config = p.get(conn)
        basis = {"date": latest, "market": market.signature(conn), "pool": pool,
                 "scope": policies.scope(conn, latest), "algorithm": builtin.ALGORITHM_VERSION}
        from . import custom
        archive = custom.records(conn)
        pending = {}
        changed = False
        for key, part in rules.items():
            plan = current_config.get(key, {}).get("plan")
            if part["paused"] or key not in versions or plan and (not plan["enabled"] or plan["schedule"] != "close"):
                continue
            sig = signature(conn, latest, [key])
            inputs = dict(basis, version=versions.get(key))
            prior = part.get("inputs")
            if prior != inputs:
                part["inputs"] = inputs
                changed = True
            if part["signature"] != sig:
                # 仅对允许的变化重新排队。手工评估始终按完整输入核验。
                trigger = (tracking["newDay"] if not prior else
                           prior["version"] != inputs["version"] or prior["algorithm"] != inputs["algorithm"]
                           or tracking["newDay"] and prior["date"] != latest
                           or tracking["poolChange"] and (prior["pool"] != pool or prior["scope"] != inputs["scope"])
                           or tracking["corrections"] and prior["date"] == latest and prior["market"] != inputs["market"]
                           or prior == inputs)
                if not trigger:
                    part["signature"] = sig
                    changed = True
                    continue
                days = market.trade_dates(conn, start=date.fromisoformat(job["start"]), end=date.fromisoformat(latest))
                first = custom.effective(archive[key][1]) if key in archive else job["start"]
                if plan and key not in (*archive, *p.DEFAULTS):
                    first = conn.execute("SELECT MIN(effective) FROM plan_versions WHERE id=?", (key,)).fetchone()[0]
                dates = [day.isoformat() for day in reversed(days) if day.isoformat() >= first]
                if plan:
                    dates, has_trigger = scheduled_dates(conn, key, dates)
                    if has_trigger and settings["backfill"]:
                        # 同一证券每天是否可以另起一轮，取决于上一交易日的进度。
                        ready = [d for d in dates if not floor or d>=floor]
                        dates = list(reversed(ready)) + [d for d in dates if floor and d<floor]
                part.update(signature=sig, dates=dates, total=len(dates), error=None)
                changed = True
            limited = bool(part["dates"] and floor and part["dates"][0] < floor)
            if limited != part.get("limited", False):
                part["limited"] = limited
                changed = True
            if not limited and part["dates"] and not part.get("error") and (settings["backfill"] or part["dates"][0] == latest):
                pending[key] = part["dates"][0]
        if changed:
            save(conn, job)
        if not pending:
            return False
        target = max(pending.values())
        keys = [k for k in rules if pending.get(k) == target]
    try:
        errors = {}
        with service._tx(conn, read_only=True):
            captured = daily.capture(conn, target, now, keys, errors=errors)
        data = daily.compute_config(captured)
        errors.update(daily.calculation_errors(data))
        if errors:
            data = tuple({k: v for k, v in group.items() if k not in errors} for group in data)
        release = daily.publication(conn, target, data)
        with service._tx(conn):
            current = load(conn)
            if service._stop.is_set() or not service._auto_check or market.active_run(conn):
                return False
            if release[1].stale(conn) or current != job or any(signature(conn, p.latest(conn, now), [k]) != rules[k]["signature"] for k in keys):
                return True
            # 单榜失败留在队首。不能只删结果，否则 publish 会把失败当成停用。
            if errors:
                for k, message in errors.items():
                    rules[k]["error"] = message
                    keys.remove(k)
            daily.publish(conn, target, utc_stamp(now), release, "actual" if target == latest else "backfill")
            for k in keys:
                rules[k]["dates"].pop(0)
            save(conn, job)
        return settings["backfill"] and any(rules[k]["dates"] and not rules[k].get("error") for k in pending)
    except Exception as exc:
        with service._tx(conn):
            if load(conn) == job:
                for k in keys:
                    rules[k]["error"] = str(exc)
                save(conn, job)
        raise

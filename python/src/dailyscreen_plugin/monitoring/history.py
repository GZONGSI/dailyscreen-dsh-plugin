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


DEFAULT_POLICY = dict(auto=True, backfill=True, importDays=60)


def policy(conn):
    row = conn.execute("SELECT json_extract(state, '$.policy') FROM daily_work").fetchone()
    return json.loads(row[0]) if row and row[0] else DEFAULT_POLICY.copy()


def update_policy(conn, value, expected):
    if (not isinstance(value, dict) or value.keys() != DEFAULT_POLICY.keys()
            or type(value["auto"]) is not bool or type(value["backfill"]) is not bool
            or type(value["importDays"]) is not int or value["importDays"] not in (0, 5, 10, 20, 30, 60, 120, 250)):
        raise invalid("请核对自动评估、历史补算和跟踪期限")
    if policy(conn) != expected:
        raise DomainError("state-conflict", "统计监控设置已变化，请重新读取后确认")
    job = load(conn)
    job["policy"] = value
    save(conn, job)


def load(conn):
    row = conn.execute("SELECT state FROM daily_work").fetchone()
    state = json.loads(row[0]) if row else {}
    from . import custom
    keys = [*p.DEFAULTS, *custom.records(conn)]
    if "rules" in state:
        for k in keys:
            state["rules"].setdefault(k, dict(signature=None, dates=[], total=0, paused=False))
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
    return preview, target, inputs, daily.compute_config(captured) if captured else None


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
    configs = [base] + [p.patch(base, v) for v in variants]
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
    periods = {values["importDays"] for config in configs for values in config.values()}
    reports = []
    for day in dates if offset is None else [dates[offset]]:
        with storage.transaction(read_only=True) as conn:
            if signature(conn, target, versions) != stamp:
                raise invalid("试算依据已变化，请从头重新试算")
            populations = {n: daily.snapshot(conn, day, now, n, allowed=allowed) for n in periods}
            contexts = [{name: daily.context(conn, day, now, values["importDays"],
                            populations[values["importDays"]][1], versions, {name: values})
                         for name, values in config.items() if values["enabled"]} for config in configs]
        summaries = []
        for config, ctx in zip(configs, contexts):
            params = p.enabled(config)
            summary = {}
            for name in config:
                period = config[name]["importDays"]
                coverage, inputs = populations[period]
                results = daily.calculate(inputs, {name: params[name]}, *ctx[name]) if name in params else {}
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
                  version=version, configs=configs, days=reports)
    if offset is not None:
        result.update(snapshot=snapshot, total=len(dates), targetDate=target)
    return result


def signature(conn, latest, keys=None):
    counts = conn.execute("""SELECT (SELECT max(rowid) FROM daily_selections),
        (SELECT max(id) FROM candidate_history),(SELECT max(id) FROM observation_membership_events)""").fetchone()
    versions, _ = p.get(conn)
    selected = {k: versions[k] for k in (keys or versions)}
    data = [builtin.ALGORITHM_VERSION, market.signature(conn), latest, list(counts), selected]
    if latest and (scope := policies.scope(conn, latest)) != policies.SCOPE:
        data.append(scope)
    if selected.keys() - p.DEFAULTS.keys():
        data.append(list(map(tuple, conn.execute("SELECT id,version FROM indicator_versions WHERE json_extract(body,'$.status')='fault' ORDER BY id,version"))))
    return daily._digest(data)


def process(service, conn):
    """每轮先核对最新日，只在发布时取写锁。未提交的日期留在队首供恢复。"""
    now = service._clock()
    with service._tx(conn):
        job = load(conn)
        latest = p.latest(conn, now)
        settings = job.get("policy", DEFAULT_POLICY)
        if not settings["auto"] or not latest or paused(job) == set(job["rules"]):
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
        versions, _ = p.get(conn)
        basis = {"date": latest, "market": market.signature(conn), "pool": pool,
                 "scope": policies.scope(conn, latest), "algorithm": builtin.ALGORITHM_VERSION}
        from . import custom
        archive = custom.records(conn)
        pending = {}
        changed = False
        for key, part in rules.items():
            if part["paused"]:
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
                dates = [day.isoformat() for day in reversed(days) if day.isoformat() >= first]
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
        # 异常依赖只阻止本榜的新计算，保留已有发布。
        if archive:
            versions, config = p.get(conn, day=target)
            for k in list(keys):
                if k in archive and config[k]["enabled"]:
                    try:
                        custom.capture(conn, versions, {k: config[k]})
                    except DomainError as exc:
                        rules[k]["error"] = str(exc)
                        keys.remove(k)
                        save(conn, job)
            if not keys:
                return any(not rules[k].get("error") for k in pending)
    try:
        with service._tx(conn, read_only=True):
            captured = daily.capture(conn, target, now, keys)
        data = daily.compute_config(captured)
        with service._tx(conn):
            current = load(conn)
            if service._stop.is_set() or not service._auto_check:
                return False
            if current != job or any(signature(conn, p.latest(conn, now), [k]) != rules[k]["signature"] for k in keys):
                return True
            # 单榜失败留在队首。不能只删结果，否则 publish 会把失败当成停用。
            errors = daily.calculation_errors(data)
            if errors:
                data = tuple({k: v for k, v in group.items() if k not in errors} for group in data)
                for k, message in errors.items():
                    rules[k]["error"] = message
                    keys.remove(k)
            daily.publish(conn, target, utc_stamp(now), data, "actual" if target == latest else "backfill")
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

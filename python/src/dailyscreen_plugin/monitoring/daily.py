"""按交易日冻结范围和已提交行情，三条规则独立标识，整次请求原子发布。"""

from __future__ import annotations

import hashlib
import json
from bisect import bisect_left
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta

from .. import policies
from ..classification.models import PENDING_STATE
from ..domain import DomainError
from ..market import store as market
from ..market.calendar import latest_closed_trade_date
from ..market.models import MarketDataError, SUSPENSION_CONTINUOUS
from ..statistics.store import legacy_observation_gap
from ..timekit import BEIJING, utc_stamp
from . import builtin, parameters, readings
from .models import invalid, normalize_date

RUN = "monitoring.daily.evaluate"
READ = "monitoring.daily.results"


def _json(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, allow_nan=False, separators=(",", ":"))


def _digest(value):
    return hashlib.sha256(_json(value).encode()).hexdigest()


def calendar(conn, target, now):
    """只取截至目标日、完整月份连续覆盖的一段，不从个股日线推断交易日。"""
    start, days = market.calendar_window(conn, target)
    if not days:
        raise invalid(f"{target} 交易日历覆盖未知，请先补齐该月日历")
    if latest_closed_trade_date(now.astimezone(BEIJING), days) != target:
        raise invalid(f"{target} 不是已收盘的交易日")
    return start, days


def scope_at(conn, start, days, limit, selection=None):
    settings = policies.scope(conn, days[-1].isoformat())
    target = days[-1]
    cutoff = utc_stamp(datetime.combine(target + timedelta(days=1), datetime.min.time(), BEIJING))
    gap = legacy_observation_gap(conn)
    membership_known = not gap or gap < cutoff
    groups = defaultdict(set)
    for sid, gid, action in conn.execute(
        "SELECT security_id, group_id, event FROM observation_membership_events "
        "WHERE acted_at < ? ORDER BY acted_at, id",
        (cutoff,),
    ):
        if action == "join":
            groups[sid].add(gid)
        elif action == "leave":
            groups[sid].discard(gid)

    imports = dict(
        conn.execute(
            "SELECT security_id, MAX(import_date) FROM daily_selections WHERE import_date <= ? "
            "GROUP BY security_id",
            (target.isoformat(),),
        )
    )
    states = {}
    for sid, rev, has_history, state in conn.execute(
        """SELECT c.security_id, c.revision,
           EXISTS(SELECT 1 FROM candidate_history h WHERE h.candidate_id=c.candidate_id),
           (SELECT to_state FROM candidate_history h WHERE h.candidate_id=c.candidate_id
            AND acted_at < ? ORDER BY acted_at DESC, id DESC LIMIT 1)
           FROM candidates c WHERE first_seen_at < ?""",
        (cutoff, cutoff),
    ):
        states[sid] = state or (PENDING_STATE if not rev or has_history else None)

    scope = {}
    kind = (selection or {}).get("kind", "pool")
    universe = set(selection["securityIds"]) if kind == "fixed" else imports.keys() | groups.keys() | states.keys()
    for sid in sorted(universe):
        selected = imports.get(sid)
        age = first = None
        active = False
        if selected:
            day = date.fromisoformat(selected)
            if day >= start:
                pos = bisect_left(days, day)
                age, first = len(days) - pos, days[pos].isoformat()
                active = age <= limit
            elif len(days) <= limit:
                active = None
            if limit == policies.UNLIMITED:
                active = True
        if not settings['imports']:
            active = False
        member = settings['observed'] and bool(groups[sid])
        reason = None
        if kind == "pool":
            if not settings['dismissed'] and states.get(sid) == 'dismissed':
                continue
            if active is False and not member:
                continue
            if not member and active is None:
                reason = f"无法核实 {selected} 导入期限，请补交易日历"
        elif kind == "group":
            if selection["groupId"] not in groups[sid]:
                continue
            if not membership_known:
                reason = f"{target} 观察组历史不完整"
        elif kind == "state" and states.get(sid) != selection["state"]:
            continue
        scope[sid] = dict(
            lastImport=selected,
            firstTradeDate=first,
            importAge=age,
            importActive=active,
            groupIds=sorted(groups[sid]) if membership_known else None,
            knownGroupIds=sorted(groups[sid]) if not membership_known else None,
            classification=states.get(sid),
            scopeGap=reason,
            classificationGap=None if states.get(sid) else f"{target} 缺少归类依据，请核对处理记录",
        )
    return scope, None if membership_known else f"{target} 观察组历史不完整，请核对 {gap} 前的成员记录"


def timeline(conn, sid, days, suspensions):
    head = market.series_head(conn, sid)
    basis = dict(adjust="qfq", anchorDate=days[-1].isoformat(), seriesVersion=None)
    prices = {}
    if head:
        basis.update(
            seriesVersion=head["seriesVersion"],
            source=head["source"],
            firstDate=head["firstDate"],
            calendarTruncated=head["firstDate"] < days[0].isoformat(),
        )
        try:
            prices, basis["anchorFactor"] = market.closing_series(conn, sid, days[0], days[-1])
        except MarketDataError as exc:
            basis["adjustError"] = str(exc)
    rows = []
    for day in days:
        label = day.isoformat()
        if bar := prices.get(day):
            rows.append(builtin.Day(label, *bar))
        else:
            gap = "missing"
            if any(s.covers(day) for s in suspensions):
                gap = "suspended"
            elif head and label < head["firstDate"]:
                gap = "insufficient"
            rows.append(builtin.Day(label, None, None, gap))
    basis["digest"] = _digest([(r.date, str(r.close), str(r.volume), r.gap) for r in rows])
    return rows, basis


def suspensions(conn):
    periods = defaultdict(list)
    for item in market.suspension_history(conn):
        if item.kind == SUSPENSION_CONTINUOUS:
            periods[item.security_id].append(item)
    return periods


def snapshot(conn, target, now, limit=None, *, allowed=None, selection=None):
    if limit is None:
        limit = policies.import_days(conn, target.isoformat())
    start, days = calendar(conn, target, now)
    scope, warning = scope_at(conn, start, days, limit, selection)
    periods = suspensions(conn)
    inputs = {}
    for sid, facts in scope.items():
        if allowed is not None and sid not in allowed:
            continue
        rows, basis = timeline(conn, sid, days, periods[sid])
        inputs[sid] = (facts, rows, basis)
    coverage = dict(
        calendarFrom=start.isoformat(),
        tradeDays=len(days),
        importDays=limit,
        calendarDigest=_digest([d.isoformat() for d in days]),
        scopeWarning=warning,
    )
    return coverage, inputs


def context(conn, day, now, legacy, inputs, versions, params):
    from . import custom
    plans = custom.capture(conn, versions, params)
    if not plans:
        return ()
    return plans, business_snapshots(conn, day, now, legacy, inputs)


def business_snapshots(conn, day, now, legacy, inputs):
    from . import custom
    start, days = calendar(conn, day, now)
    snapshots = [custom.facts(conn, day, {sid: v[0] for sid, v in inputs.items()}, None)]
    if len(days) > 1:
        prior = policies.import_days(conn, days[-2].isoformat(), legacy)
        snapshots.append(custom.facts(conn, days[-2], *scope_at(conn, start, days[:-1], prior)))
    return snapshots


def calculate(inputs, params, plans=None, snapshots=None):
    from ..domain import DomainError
    from . import custom, assembly
    programs = assembly.compile_rules(params)
    results = {key: [] for key in params}
    for sid, (facts, rows, basis) in inputs.items():
        if facts["scopeGap"]:
            outcomes = {key: builtin.unknown("business", rows[-1].date, facts["scopeGap"]) for key in params}
        else:
            outcomes = assembly.evaluate(programs, rows, truncated=basis.get("calendarTruncated", False))
            cache = {(0, k, tuple(sorted(params[k].items()))): v for k, v in outcomes.items()} if plans else {}
            for key, plan in (plans or {}).items():
                try:
                    outcomes[key] = custom.evaluate(plan, sid, rows, snapshots, basis.get("calendarTruncated", False), cache)
                except (ArithmeticError, ValueError, DomainError) as exc:
                    outcomes[key] = builtin.unknown("error", rows[-1].date, f"计算异常 {exc}")
        for key, outcome in outcomes.items():
            results[key].append(dict(securityId=sid, scope=facts, basis=basis, **outcome))
    return results


def capture(conn, target, now, keys=None, *, errors=None):
    versions, config = parameters.get(conn, day=target)
    if keys is not None:
        versions = {k: versions[k] for k in keys}
    if errors is None:
        return capture_config(conn, target, now, versions, config)
    calendar(conn, date.fromisoformat(target), now)
    # 逐方案核对引用，但同期限、同范围只冻结一次行情。
    pools, active, groups = {}, {}, []
    for key, version in list(versions.items()):
        try:
            _, selected, parts = capture_config(conn, target, now, {key:version}, config, pools=pools)
        except DomainError as exc:
            errors[key] = str(exc)
            del versions[key]
        else:
            active.update(selected)
            groups.extend(parts)
    return versions, active, groups


def capture_config(conn, target, now, versions, config, *, original=None, allowed=None, pools=None):
    active = parameters.enabled({k: config[k] for k in versions})
    day = date.fromisoformat(target)
    if not active:
        calendar(conn, day, now)
    # 相同期限只读一次。返回的输入不持有连接或游标。
    groups = []
    shared = policies.scope(conn, target).get("importDays")
    by_period = defaultdict(dict)
    if pools is None:
        pools = {}
    for key, values in active.items():
        if "plan" in values:
            from . import plan_runtime
            groups.append(plan_runtime.capture(conn, day, now, values["plan"], pools, allowed=allowed))
            continue
        legacy = config[key].get("importDays", policies.DEFAULT_IMPORT_DAYS)
        by_period[shared or legacy, legacy][key] = values
    for (limit, legacy), group in by_period.items():
        if limit not in pools:
            pools[limit] = snapshot(conn, day, now, limit, allowed=allowed)
        info, inputs = pools[limit]
        ctx = context(conn, day, now, {"importDays": legacy}, inputs, original or versions, group)
        groups.append((group, info, inputs, ctx))
    return versions, active, groups


def compute_config(captured):
    """从已固定的输入计算。调用方须先结束读取事务。"""
    versions, active, groups = captured
    coverage, results = {}, {}
    for group, info, inputs, ctx in groups:
        coverage.update(dict.fromkeys(group, info))
        if isinstance(ctx, dict):
            from . import plan_runtime
            key, = group
            results[key] = plan_runtime.evaluate(inputs, ctx)
            if ctx.get("custom"):
                active[key] = dict(active[key], custom=ctx["custom"])
            continue
        results.update(calculate(inputs, group, *ctx))
        if ctx:
            for key, (meta, _, _) in ctx[0].items():
                active[key] = dict(active[key], custom=meta)
    return versions, active, coverage, results


def calculation_errors(data):
    errors = {}
    for key, items in data[3].items():
        for row in items:
            if row["status"] == "error":
                errors[key] = f"{key} · {row['securityId']} · {row['reason']}"
                break
    return errors


def publication(conn, target, data, archive=None):
    from . import tracking

    return data, tracking.prepare(conn, target, data, archive)


def publish(conn, target, stamp, prepared, source):
    data, progress = prepared
    if errors := calculation_errors(data):
        raise invalid("评估失败，保留上次发布：" + "；".join(errors.values()))
    versions, active, coverages, results = data
    for key in versions.keys() - active.keys():
        if conn.execute("SELECT 1 FROM plan_versions WHERE id=?", (key,)).fetchone():
            continue
        conn.execute("DELETE FROM daily_current WHERE target_date=? AND rule_key=?", (target, key))
    from . import tracking
    progress.apply(conn)
    published = []
    for key, items in results.items():
        version, coverage = versions[key], coverages[key]
        definition = dict(
            ruleKey=key, targetDate=target, version=version, params=active[key], coverage=coverage,
            algorithmVersion=builtin.ALGORITHM_VERSION,
        )
        # 未来新增的日线会推进整条行情序列版本，不能因此重发此前未变的交易日。
        bases = [
            (r["securityId"], r["scope"], {k: v for k, v in r["basis"].items() if k != "seriesVersion"})
            for r in items
        ]
        include_results = key not in builtin.DEFAULTS or "plan" in active[key]
        if include_results:
            bases.append([(r["readings"], r.get("tests"), r.get("priorMatch"), r.get("priorReadings"),
                           r.get("label"), r.get("details"), r["matched"], r["changed"]) for r in items])
            if "plan" in active[key]:
                # 当日先加入又移出时，期末成员和入选条件都可能不变，公开事件却已变更。
                bases.append([(r.get("outputs"), r.get("previousPublic"), r.get("businessEvent"),
                               r.get("evidence"), r.get("signal")) for r in items])
            from . import indicators
            plan = active[key].get("plan", {})
            if not plan or "custom" in active[key] and active[key]["custom"]["definition"].get("kind") != "rule":
                indicators.record_usage(conn, plan.get("ruleId", key), plan.get("ruleVersion", version), target)
        identity = "daily-" + _digest([definition, bases])
        old = conn.execute(
            """SELECT e.definition, e.evaluation_id FROM daily_current c JOIN daily_evaluations e USING(evaluation_id)
               WHERE c.target_date=? AND c.rule_key=?""",
            (target, key),
        ).fetchone()
        origin = source
        if old:
            previous = json.loads(old[0])
            previous.pop("source", None)
            if previous["version"] == version:
                origin = "correction"
            if include_results and old[1] != identity and previous == definition:
                if readings.same_legacy_results(conn, old[1], definition, items):
                    identity = old[1]
        definition["source"] = origin
        inserted = conn.execute(
            """INSERT INTO daily_evaluations(evaluation_id,target_date,rule_key,published_at,definition)
            VALUES(?,?,?,?,?) ON CONFLICT(evaluation_id) DO NOTHING""",
            (identity, target, key, stamp, _json(definition)),
        )
        if inserted.rowcount:
            conn.executemany(
                "INSERT INTO daily_outcomes(evaluation_id,security_id,outcome) VALUES(?,?,?)",
                ((identity, item["securityId"], _json(item)) for item in items),
            )
        else:
            origin = json.loads(
                conn.execute(
                    "SELECT definition FROM daily_evaluations WHERE evaluation_id=?", (identity,)
                ).fetchone()[0]
            ).get("source", "actual")
        conn.execute(
            """INSERT INTO daily_current(target_date,rule_key,evaluation_id) VALUES(?,?,?)
            ON CONFLICT(target_date,rule_key) DO UPDATE SET evaluation_id=excluded.evaluation_id
            WHERE evaluation_id!=excluded.evaluation_id""",
            (target, key, identity),
        )
        published.append(
            dict(
                ruleKey=key,
                evaluationId=identity,
                source=origin,
                version=version,
                subjects=len(items),
                matched=sum(r["matched"] is True for r in items),
                changed=sum(r["changed"] is True for r in items),
            )
        )
        if key in progress.starts:
            tracking.begin_automatic(conn, target, stamp, active[key]["plan"], identity, items, progress.starts[key])
    return dict(targetDate=target, evaluations=published)


def prepare_run(storage, now, payload, *, preview=False):
    key = payload.get("ruleKey")
    if set(payload) - {"targetDate", "ruleKey"} or (key is not None and not isinstance(key, str)):
        raise invalid("每日评估只接受交易日及可选榜单")
    keys = [key] if key else None
    target = normalize_date(payload.get("targetDate"), "targetDate")
    with storage.transaction(read_only=True) as conn:
        from . import history

        latest = parameters.latest(conn, now)
        if key is not None and key not in parameters.get(conn)[0]:
            raise invalid("未知榜单")
        first = history.load(conn)["start"] or conn.execute("SELECT min(target_date) FROM daily_current").fetchone()[0] or latest
        if not first or not latest or target > latest:
            raise invalid("没有可用的正式行情，请先更新行情")
        if target < first:
            raise invalid("上线前的交易日仅支持统一回算，不能发布为正式结果")
        signature = history.signature(conn, latest, keys)
        errors = {}
        captured = capture(conn, target, now, keys, errors=errors if not key else None)
    data = compute_config(captured)
    if not key:
        for failed, message in calculation_errors(data).items():
            errors[failed] = message
            for part in data:
                part.pop(failed, None)
    if not preview:
        data = publication(storage.connection, target, data)
    return target, latest, signature, data, errors, keys


def run(storage, request, payload):
    from . import history
    prepared = request.prepared_change
    if isinstance(prepared, DomainError):
        raise prepared
    inputs = {k:v for k,v in payload.items() if k!="snapshot"}
    target, latest, signature, data, errors, keys = prepared or prepare_run(storage,request.now,inputs)
    if "snapshot" in payload and payload["snapshot"]!=_digest([signature,target,inputs.get("ruleKey")]):
        raise DomainError("state-conflict","正式评估的依据已变化，请重新核对")
    stamp = utc_stamp(request.now)
    with storage.transaction() as conn:
        history.verify_inputs(conn, request.now, signature, keys)
        result = publish(conn, target, stamp, data, "actual" if target == latest else "backfill")
        if errors:
            result["errors"] = errors
        storage.record_receipt_in(
            conn,
            request_id=request.request_id,
            actor_id=request.actor_id,
            fingerprint=request.fingerprint,
            command_name=RUN,
            status="committed",
            created_at=stamp,
            result=result,
        )
    return result


def _brief(items):
    """按正式发布的读数分开统计持续符合、新进入和信号。没有前值不能推断首次。"""
    matched = [r for r in items if r["matched"] is True]
    signals = [r for r in items if r["changed"] is True]
    entered = sum(r.get("priorMatch") is False for r in matched)
    continued = sum(r.get("priorMatch") is True for r in matched)

    def direction(row):
        return row["readings"].get("direction", {}).get("value")

    # 示例如有多个方向优先各取一只，其余按证券代码补齐，避免把代码顺序当成强度。
    choices = {}
    for r in signals + matched:
        choices.setdefault(r["securityId"], r)
    diverse = {}
    for r in choices.values():
        diverse.setdefault(direction(r) or r.get("label"), r)
    examples = list(dict.fromkeys([r["securityId"] for r in diverse.values()] + list(choices)))[:3]
    return dict(
        subjects=len(items), matched=len(matched), changed=len(signals),
        unknown=sum(r["matched"] is None for r in items),
        signalUnknown=sum(r["changed"] is None for r in items),
        entered=entered, continued=continued, priorUnknown=len(matched) - entered - continued,
        matchedDirections=Counter(direction(r) or "未标方向" for r in matched),
        signalDirections=Counter(direction(r) or "未标方向" for r in signals),
        signalLabels=Counter(r.get("label") or "未标注" for r in signals),
        examples=[dict(securityId=sid, matched=choices[sid]["matched"], changed=choices[sid]["changed"],
                       direction=direction(choices[sid]), label=choices[sid].get("label")) for sid in examples],
    )


def read(storage, payload):
    target = normalize_date(payload.get("targetDate"), "targetDate")
    if set(payload) - {"targetDate", "ruleKey", "securityId", "evaluationId", "securityIds", "history", "summary", "matchedOffset", "brief", "itemOffset", "itemLimit"}:
        raise invalid("未知的每日评估查询字段")
    allowed = payload.get("securityIds")
    if allowed is not None and (
        not isinstance(allowed, list) or not all(isinstance(s, str) for s in allowed)
    ):
        raise invalid("无效的证券范围")
    key, sid, identity = (payload.get(k) for k in ("ruleKey", "securityId", "evaluationId"))
    if key is not None and not isinstance(key, str):
        raise invalid("未知榜单")
    for field in (sid, identity):
        if field is not None and (not isinstance(field, str) or not field.strip()):
            raise invalid("securityId 和 evaluationId 须为非空字符串")
    if identity and not identity.startswith("daily-"):
        raise invalid("旧版监控引用已退役，请重新选择三榜发布")
    offset = payload.get("matchedOffset")
    if offset is not None and (not identity or type(offset) is not int or offset < 0 or allowed is not None or sid):
        raise invalid("请指定一次原发布及有效的起始行")
    page = "itemLimit" in payload or "itemOffset" in payload
    start, limit = payload.get("itemOffset", 0), payload.get("itemLimit", 3)
    if page and (not identity or type(start) is not int or start < 0 or type(limit) is not int
                 or not 1 <= limit <= 10 or payload.get("brief")):
        raise invalid("分页读取日评明细需要 evaluationId，itemLimit 取 1 至 10")
    evaluations = []
    with storage.transaction(read_only=True) as conn:
        if key is not None and key not in parameters.get(conn)[0]:
            raise invalid("未知榜单")
        for row in conn.execute(
            """SELECT e.* FROM daily_evaluations e LEFT JOIN daily_current c
               ON c.target_date=e.target_date AND c.rule_key=e.rule_key
               WHERE e.target_date=? AND (? OR e.evaluation_id=COALESCE(?, c.evaluation_id))
               AND (? IS NULL OR e.rule_key=?) ORDER BY e.rowid""",
            (target, payload.get("history") is True and identity is None, identity, key, key),
        ):
            if offset is not None:
                ids = conn.execute(
                    """SELECT security_id FROM daily_outcomes WHERE evaluation_id=?
                       AND json_extract(outcome,'$.matched')=1 ORDER BY security_id LIMIT 50 OFFSET ?""",
                    (identity, offset),
                )
                return dict(securityIds=[r[0] for r in ids])
            meta = json.loads(row["definition"])
            if payload.get("summary") is True:
                if allowed is not None or sid:
                    raise invalid("发布摘要不支持指定证券")
                counts = conn.execute(
                    """SELECT count(*), total(json_extract(outcome,'$.matched')),
                       total(json_extract(outcome,'$.changed')) FROM daily_outcomes WHERE evaluation_id=?""",
                    (row["evaluation_id"],),
                ).fetchone()
                evaluations.append(dict(
                    evaluationId=row["evaluation_id"], publishedAt=row["published_at"],
                    ruleKey=meta["ruleKey"], source=meta["source"], version=meta["version"],
                    algorithmVersion=meta.get("algorithmVersion", 1),
                    subjects=counts[0], matched=int(counts[1]), changed=int(counts[2]),
                ))
                continue
            items = [
                readings.load(r[0], meta)
                for r in conn.execute(
                    "SELECT outcome,security_id FROM daily_outcomes WHERE evaluation_id=? AND (? IS NULL OR security_id=?) "
                    "ORDER BY security_id",
                    (row["evaluation_id"], sid, sid),
                )
                if allowed is None or r[1] in allowed
            ]
            if payload.get("brief") is True:
                evaluations.append(dict(
                    evaluationId=row["evaluation_id"], publishedAt=row["published_at"],
                    ruleKey=meta["ruleKey"], source=meta["source"], version=meta["version"], **_brief(items),
                ))
                continue
            if page:
                meta.update(total=len(items), offset=start,
                            nextOffset=start + limit if start + limit < len(items) else None)
                items = items[start:start + limit]
            evaluations.append(
                dict(
                    **meta,
                    evaluationId=row["evaluation_id"],
                    publishedAt=row["published_at"],
                    items=items,
                )
            )
    if offset is not None:
        raise invalid("找不到指定发布")
    return dict(targetDate=target, evaluations=evaluations)

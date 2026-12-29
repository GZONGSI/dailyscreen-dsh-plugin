"""投研中枢。方案是运行单位，规则与指标只提供可复用的定义。"""

import json
from copy import deepcopy
from uuid import uuid4
from datetime import date, timedelta
from typing import NamedTuple

from ..classification.models import CANDIDATE_STATES
from ..domain import DomainError
from ..market import store as market
from ..market.calendar import latest_closed_trade_date
from ..statistics.store import current_groups
from ..timekit import BEIJING, beijing_day, utc_stamp
from . import creation, custom, daily, history, parameters as p
from .models import invalid, normalize_date
from . import studio, studio_templates, tracking

READ = "monitoring.daily.hub"
WRITE = "monitoring.daily.commit"


def rules(conn, archive=None):
    result = []
    for key, d in studio.rule_graphs.BUILTIN.items():
        result.append(
            dict(studio.describe(deepcopy(d), 1, studio.Program(d)), kind="builtin", formula=p.RULES[key][1])
        )
    for key, versions in custom.records(conn).items():
        for v, row in versions.items():
            params = p.enabled({key: dict(custom.values(row), enabled=True)})[key]
            result.append(
                dict(
                    id=key,
                    version=v,
                    name=row["definition"]["name"],
                    kind="legacy",
                    params=params,
                    formula=row["report"]["conditions"],
                    fields=custom.fields(row),
                    definition=studio.rule_graphs.legacy(row),
                )
            )
    if archive is None:
        archive = studio.load(conn)
    for (_, version), d in archive.items():
        if d["kind"] == "rule":
            result.append(studio.describe(d, version, studio.Program(d, archive=archive)))
    return result


def plans(conn):
    """沿用旧榜的版本链，旧自定义规则只有实际启用过才作为默认方案。"""
    versions, configs = p.get(conn)
    archive = custom.records(conn)
    result = {}
    for key, values in configs.items():
        if "plan" in values:
            result[key] = values["plan"]
            continue
        v = versions[key]
        if key in archive:
            if (
                not any(row["enabled"] for row in archive[key].values())
                and not conn.execute(
                    "SELECT 1 FROM daily_evaluations WHERE rule_key=? LIMIT 1", (key,)
                ).fetchone()
            ):
                continue
            name = archive[key][v]["definition"]["name"]
        else:
            name = p.RULES[key][0]
        result[key] = dict(
            id=key,
            version=v,
            name=name,
            enabled=values["enabled"],
            ruleId=key,
            ruleVersion=v if key in archive else 1,
            params=p.enabled({key: dict(values, enabled=True)})[key],
            scope=dict(kind="pool"),
            schedule="close",
            stages=[],
        )
    return result


def market_clock(conn, now):
    """用已核实的日历判断应有收盘日，不能用已有行情反推休市。"""
    local = now.astimezone(BEIJING)
    today = local.date()
    first, dates = market.calendar_window(conn, today)
    if today.isoformat()[:7] not in market.calendar_months(conn):
        return dict(today=today.isoformat(), session="unknown", missingMonth=today.isoformat()[:7])
    expected = latest_closed_trade_date(local, dates)
    session = "rest" if today not in dates else "closed" if expected == today else "beforeClose"
    if not expected:
        missing = (first - timedelta(days=1)).isoformat()[:7]
        return dict(today=today.isoformat(), session=session, missingMonth=missing)
    return dict(today=today.isoformat(), session=session, expected=expected.isoformat())


def catalog(conn, now):
    latest = p.latest(conn, now)
    months = market.calendar_months(conn)
    dates = [
        d.isoformat()
        for d in market.trade_dates(conn)
        if latest and d.isoformat() <= latest and d.isoformat()[:7] in months
    ]
    preferences = {key: json.loads(body) for key, body in conn.execute("SELECT id,body FROM hub_preferences")}
    return dict(
        plans=list(plans(conn).values()),
        rules=rules(conn),
        groups=current_groups(conn),
        templates=deepcopy(studio_templates.TEMPLATES),
        metrics=deepcopy(studio.metrics(conn)),
        preferences=preferences,
        latest=latest,
        dates=dates,
        calendarMonths=sorted(months),
        marketClock=market_clock(conn, now),
    )


def query(core, data):
    if data.get("op") == "page":
        from . import pages

        return dict(items=pages.read(core, data))
    if data.get("op") == "previewRun":
        return preview_run(core, data)
    if data.get("op") in ("previewPlan", "previewUpgrade"):
        if data["op"] == "previewPlan":
            result = preview_plan(core, data)
            previews = [result]
        else:
            from . import upgrades

            result = upgrades.prepare(core, core._clock(), data)[0]
            previews = result["items"]
        # 只给可展开的差异名单补简称。多份方案共用一份，不带入写入快照。
        ids = [sid for row in previews for kind, members in row.get("diff", {}).items()
               if kind != "other" for sid in members]
        if ids:
            result["names"] = core.catalog.names_for(ids)
        return result
    if data.get("op") == "compare":
        from . import review

        return review.compare(core, data)
    if data.get("op") == "metric":
        return studio.profile(core, data)
    if data.get("op") in ("previewDefinition", "inspectRule"):
        if data.get("paged"):
            from . import pages

            if data["op"] == "inspectRule":
                return pages.inspect(core, data)
            return pages.index(core, studio.preview(core, data))
        return studio.preview(core, data)
    with core.storage.transaction(read_only=True) as conn:
        if data.get("op") == "planHistory":
            from . import publications

            return publications.read(conn, core._clock(), data, core.catalog)
        if data.get("op") == "trends":
            from . import review

            day = date.fromisoformat(normalize_date(data.get("targetDate"), "判定日"))
            _, dates = daily.calendar(conn, day, core._clock())
            return review.trends(conn, dates, data.get("securityIds"))
        if data.get("op") in ("today", "todaySettings"):
            from . import review

            if data["op"] == "todaySettings":
                return review.display_settings(conn, core._clock(), data, plans(conn))

            return review.today(core, conn, core._clock(), data)
        if data.get("op") == "trackTemplate":
            return tracking.template(conn, data.get("batchId"))
        if data.get("op") == "previewTrack":
            return tracking.preview(core, conn, core._clock(), data.get("track"))
        if data.get("op") == "tracking":
            return tracking.report(core, conn, core._clock(), data)
        if data.get("op") == "catalog":
            if data.get("brief") is True:
                return dict(
                    latest=p.latest(conn, core._clock()), marketClock=market_clock(conn, core._clock()),
                    groups=current_groups(conn),
                    plans=[{k: r[k] for k in ("id", "name", "version", "ruleId", "enabled")}
                           for r in plans(conn).values()],
                    metrics=[{k: r[k] for k in ("id", "name", "version", "params", "units")}
                             for r in studio.metrics(conn)],
                )
            # 目录和轮询基线必须属于同一份快照，否则初次进入会漏读或重复读。
            return dict(catalog(conn, core._clock()), publishedSignature=core.monitoring.published_signature(conn))
    raise invalid("未知投研查询")


def scope_for(core, conn, scope):
    if not isinstance(scope, dict):
        raise invalid("请指定研究范围")
    kind = scope.get("kind")
    if kind == "pool":
        return dict(kind=kind)
    if kind == "group" and scope.get("groupId") in current_groups(conn):
        return dict(kind=kind, groupId=scope["groupId"])
    if kind == "state" and scope.get("state") in CANDIDATE_STATES:
        return dict(kind=kind, state=scope["state"])
    if kind == "fixed":
        ids = scope.get("securityIds")
        if not isinstance(ids, list) or not ids or not all(isinstance(s, str) for s in ids):
            raise invalid("请核对固定名单")
        unknown = set(ids) - core.catalog.names_for(ids).keys()
        if unknown:
            raise invalid("未识别的证券 " + "、".join(sorted(unknown)))
        if not creation.label(scope.get("source")):
            raise invalid("请注明名单来源")
        return dict(
            kind=kind,
            securityIds=list(dict.fromkeys(ids)),
            source=scope["source"],
            selectedAt=normalize_date(scope.get("selectedAt"), "选取日"),
        )
    raise invalid("请核对观察组或归类范围")


def checked_plan(core, conn, draft, *, archive=None):
    if not isinstance(draft, dict) or not creation.label(draft.get("name")):
        raise invalid("请填写方案名称")
    rid, rv = draft.get("ruleId"), draft.get("ruleVersion")
    rule = next((r for r in rules(conn, archive) if r["id"] == rid and r["version"] == rv), None)
    if not rule or type(rv) is not int:
        raise invalid("请核对规则及版本")
    key = draft.get("id")
    old = None
    if key is not None:
        if not isinstance(key, str):
            raise invalid("无效的方案身份")
        old = plans(conn).get(key)
        if not old or type(draft.get("version")) is not int or old["version"] != draft["version"]:
            raise DomainError("state-conflict", "方案版本已变化，请刷新后重新核对")
    if not isinstance(draft.get("params", {}), dict):
        raise invalid("方案参数须为名称和值")
    params = dict(rule["params"])
    if rule["kind"] == "studio":
        program = studio.Program(rule["definition"], draft.get("params", {}), archive or studio.load(conn))
        params = program.params
        if draft.get("enabled") and not program.active:
            raise invalid("没有有效入选条件，只能试算研究范围")
    elif draft.get("params"):
        params = p.patch({rid: params}, {rid: draft["params"]})[rid]
    enabled, schedule = draft.get("enabled", False), draft.get("schedule", "close")
    if type(enabled) is not bool or schedule not in ("manual", "close"):
        raise invalid("请选择启停状态及运行方式")
    plan = dict(
        id=key or "plan-" + uuid4().hex,
        version=old["version"] + 1 if old else 1,
        name=draft["name"].strip(),
        ruleId=rid,
        ruleVersion=rv,
        params=params,
        enabled=enabled,
        schedule=schedule,
        scope=scope_for(core, conn, draft.get("scope")),
        stages=[],
    )
    for field in ("start", "end"):
        if draft.get(field):
            plan[field] = normalize_date(draft[field], "运行期限")
    if plan.get("start", "") > plan.get("end", "9999-12-31"):
        raise invalid("运行开始日期不能晚于结束日期")
    if draft.get("stages") or draft.get("trigger"):
        from . import tracking_rules as tr

        bank = tr.Rules(conn, archive)
        plan["stages"] = tr.stages(bank, plan, draft.get("stages", []))
        if draft.get("trigger"):
            plan["trigger"] = tr.trigger(bank, plan, draft["trigger"])
        if draft.get("goal"):
            if not creation.label(draft["goal"]):
                raise invalid("请填写跟踪目标")
            plan["goal"] = draft["goal"].strip()
    if old and archive is None and (rid, rv) != (old["ruleId"], old["ruleVersion"]):
        check_subscriptions(conn, plan)
    if old and dict(plan, version=old["version"]) == old:
        raise invalid("方案没有变化")
    return plan


def check_subscriptions(conn, plan):
    from . import tracking_rules as tr

    saved = conn.execute("SELECT body FROM hub_preferences WHERE id=?", (plan["id"],)).fetchone()
    if saved:
        available = tr.outputs(tr.Rules(conn).program(plan))
        missing = set(json.loads(saved[0])["events"]) - available.keys()
        if missing:
            raise invalid(
                "关注事件 " + "、".join(sorted(missing)) + " 失效，请先在今日关注取消订阅或在升级时改绑"
            )


def configuration(plan):
    return dict(plan["params"], enabled=plan["enabled"], plan=plan)


def preview_counts(items):
    return dict(
        subjects=len(items),
        matched=sum(r["matched"] is True for r in items),
        changed=sum(r["changed"] is True for r in items),
        unknown=sum(r["matched"] is None for r in items),
        insufficient=sum(r["status"] == "insufficient" for r in items),
    )


def preview_run(core, data):
    key = data.get("ruleKey")
    if not isinstance(key, str) or set(data) - {"op", "ruleKey", "targetDate"} or not data.get("targetDate"):
        raise invalid("请指定正式评估的方案和日期，不接受受限名单")
    target, _, signature, prepared, _, _ = daily.prepare_run(
        core.storage, core._clock(), dict(ruleKey=key, targetDate=data["targetDate"]), preview=True
    )
    if errors := daily.calculation_errors(prepared):
        raise invalid("评估失败，保留上次发布：" + "；".join(errors.values()))
    _, active, _, rows = prepared
    if key not in active:
        raise invalid("当日方案未启用或不在运行期内")
    return dict(
        snapshot=daily._digest([signature, target, key]),
        targetDate=target,
        ruleKey=key,
        plan=active[key].get("plan"),
        **preview_counts(rows[key]),
    )


def snapshot(conn, now, data):
    return daily._digest(
        [
            history.signature(conn, p.latest(conn, now)),
            data["plan"],
            data.get("targetDate"),
            tracking.active_count(conn, data["plan"].get("id")),
            list(map(tuple, conn.execute("SELECT id,MAX(version) FROM indicator_versions GROUP BY id"))),
            list(map(tuple, conn.execute("SELECT id,MAX(version) FROM studio_versions GROUP BY id"))),
        ]
    )


class TuningBaseline(NamedTuple):
    key: tuple
    pools: dict
    matches: list


def preview_plan(core, data):
    from . import pages, plan_runtime

    now = core._clock()
    nested = core.storage.connection.in_transaction
    with core.storage.transaction(read_only=True) as conn:
        plan = checked_plan(core, conn, data.get("plan"))
        before = plans(conn).get(plan["id"])
        target = data.get("targetDate") or p.latest(conn, now)
        result = dict(
            snapshot=snapshot(conn, now, data),
            targetDate=target,
            before=before,
            after=plan,
            activeRounds=tracking.active_count(conn, plan["id"]),
        )
        if not target:
            return result
        day = date.fromisoformat(normalize_date(target, "判定日"))
        board = data.get("board")
        baseline = key = None
        if board is not None:
            if not isinstance(board, dict) or not before or set(board) - {"slice", "chartDays", "paged"}:
                raise invalid("请核对试调的方案和名单")
            stamp = history.signature(conn, p.latest(conn, now))
            # 看板连续调参只保留上一份同日、同范围的日线和原判定。新值每次都重算。
            if not nested and before["scope"] == plan["scope"]:
                key = (pages.revision(conn), stamp, target, before["id"])
                cached = core.monitoring.tuning_baseline
                if cached and cached.key == key:
                    baseline = cached
        pools = baseline.pools.copy() if baseline else {}
        capture = plan_runtime.capture(conn, day, now, plan, pools)
        original = plan_runtime.capture(conn, day, now, before, pools) if before and not baseline else None

    def evaluate(frozen):
        _, _, inputs, ctx = frozen
        rows = plan_runtime.evaluate(inputs, ctx)
        if error := next((r for r in rows if r["status"] == "error"), None):
            raise invalid(error["reason"])
        return rows

    items = evaluate(capture)
    result.update(preview_counts(items))
    if before:
        previous = baseline.matches if baseline else evaluate(original)
        result["diff"] = compare(previous, items)
    if board is not None:
        # 看板试调和差异共用一次冻结。保留被试调方案的版本，试算不生成发布。
        from . import boards

        _, coverage, inputs, context = capture
        if key and not baseline:
            # 大范围长历史试算用完即释放，避免让常驻 Core 持有数年全市场日线。
            if len(inputs) * coverage["tradeDays"] <= 100_000:
                matches = [dict(securityId=r["securityId"], matched=r["matched"]) for r in previous]
                core.monitoring.tuning_baseline = TuningBaseline(key, pools, matches)
            else:
                core.monitoring.tuning_baseline = None
        # 对外结果不能与留存的行情输入共用可编辑的字典。
        for item in items:
            item["scope"] = deepcopy(item["scope"])
            item["basis"] = item["basis"].copy()
        base = dict(plan, version=before["version"])
        params = dict(plan["params"], plan=base)
        if context.get("custom"):
            params["custom"] = context["custom"]
        frame = dict(
            version=base["version"], params=params, coverage=coverage.copy(), source="replay",
            rows={item["securityId"]: item for item in items},
        )
        request = dict(board, targetDate=target, ruleKey=plan["id"])
        result["board"] = boards.read(core, boards.BOARD, request, trial=(stamp, inputs, frame))
    return result


def compare(before, after):
    left, right = ({r["securityId"]: r["matched"] for r in rows} for rows in (before, after))
    diff = dict(
        added=[],
        removed=[],
        kept=[],
        unknown=[],
        other=[],
        scopeAdded=sorted(right.keys() - left.keys()),
        scopeRemoved=sorted(left.keys() - right.keys()),
    )
    for sid in sorted(left.keys() & right.keys()):
        a, b = left[sid], right[sid]
        key = (
            "unknown"
            if None in (a, b)
            else "kept"
            if a and b
            else "added"
            if b
            else "removed"
            if a
            else "other"
        )
        diff[key].append(sid)
    return diff


def prepare(core, now, data):
    with core.storage.transaction(read_only=True) as conn:
        plan = checked_plan(core, conn, data.get("plan"))
        if "snapshot" in data and data["snapshot"] != snapshot(conn, now, data):
            raise DomainError("state-conflict", "试算依据已变化，请重新核对")
        target = p.latest(conn, now)
        stamp = history.signature(conn, target)
        key = plan["id"]
        run = plan["enabled"] and target and p.in_period(plan, target) and plan["schedule"] == "close"
        captured = (
            daily.capture_config(conn, target, now, {key: plan["version"]}, {key: configuration(plan)})
            if run
            else None
        )
    release = daily.publication(core.storage.connection, target, daily.compute_config(captured)) if captured else None
    return plan, stamp, target, release


def publish(conn, now, source, prepared):
    plan, signature, target, computed = prepared
    history.verify_inputs(conn, now, signature)
    check_subscriptions(conn, plan)
    stamp = utc_stamp(now)
    effective = target or beijing_day(now)
    conn.execute(
        "INSERT INTO plan_versions VALUES(?,?,?,?,?,?)",
        (plan["id"], plan["version"], effective, daily._json(plan), stamp, source),
    )
    result = dict(plan=plan, effectiveDate=effective, evaluations=[])
    if computed:
        result.update(daily.publish(conn, target, stamp, computed, "parameters"))
    return result


def preferences(conn, data, available=None):
    key = data.get("id")
    if available is None:
        available = plans(conn)
    if not isinstance(key, str) or key not in available:
        raise invalid("方案不存在")
    row = conn.execute("SELECT body FROM hub_preferences WHERE id=?", (key,)).fetchone()
    settings = json.loads(row[0]) if row else dict(favorite=True, events=["changed"])
    if "favorite" in data:
        if type(data["favorite"]) is not bool:
            raise invalid("请选择是否常用")
        settings["favorite"] = data["favorite"]
    if "events" in data:
        events = data["events"]
        from . import tracking_rules as tr

        choices = tr.outputs(tr.Rules(conn).program(available[key]))
        if not isinstance(events, list) or any(not isinstance(e, str) or e not in choices for e in events):
            raise invalid("请核对规则公开的关注事件")
        settings["events"] = list(dict.fromkeys(events))
    conn.execute(
        "INSERT INTO hub_preferences VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
        (key, daily._json(settings)),
    )
    return dict(id=key, **settings)


def save_display_settings(conn, data):
    """只写本次改动的来源，沿用各入口的校验，在同一事务提交。"""
    changes, batches = data.get("plans", []), data.get("batches", [])
    if not isinstance(changes, list) or not isinstance(batches, list):
        raise invalid("请核对今日关注显示设置")
    available = plans(conn)
    for change in changes:
        if not isinstance(change, dict) or set(change) != {"id", "events"}:
            raise invalid("请选择方案及显示内容")
        preferences(conn, change, available)
    for batch in batches:
        if not isinstance(batch, dict) or set(batch) != {"batchId", "events", "subscribed"}:
            raise invalid("请选择跟踪批次及显示内容")
        tracking.preferences(conn, batch)
    return dict(plans=len(changes), batches=len(batches))


def commit(core, request, data):
    if request.actor.kind not in ("human", "business"):
        raise invalid("请通过已核对的业务计划提交")
    op = data.get("op")
    prepared = request.prepared_change
    if isinstance(prepared, DomainError):
        raise prepared
    if prepared is None and op == "savePlan":
        prepared = prepare(core, request.now, data)
    if op == "upgrade":
        from . import upgrades

        prepared = prepared or upgrades.prepare(core, request.now, data, commit=True)
    if op == "advanceTracks":
        latest = p.latest(core.storage.connection, request.now)
        progress = tracking.prepare(core.storage.connection, latest)
    with core.storage.transaction() as conn:
        source = "conversation" if request.actor.kind == "business" else "workbench"
        if op == "savePlan":
            result = publish(conn, request.now, source, prepared)
        elif op == "upgrade":
            result = upgrades.publish(conn, request.now, source, data, prepared)
        elif op == "startTrack":
            result = tracking.start(core, conn, request.now, data)
        elif op == "advanceTracks":
            if latest != p.latest(conn, request.now):
                raise DomainError("state-conflict", "最近交易日已变化，请重新推进")
            result = dict(advanced=progress.apply(conn), targetDate=latest)
        elif op == "stopTrack":
            result = tracking.stop(conn, request.now, data)
        elif op == "followTrack":
            result = tracking.preferences(conn, data)
        elif op == "saveTodaySettings":
            result = save_display_settings(conn, data)
        elif op == "preferences":
            result = preferences(conn, data)
        elif op == "saveDefinition":
            result = studio.save(conn, data, request.now, utc_stamp(request.now))
        else:
            raise invalid("未知投研操作")
        core.storage.record_receipt_in(
            conn,
            request_id=request.request_id,
            command_name=WRITE,
            actor_id=request.actor_id,
            status="committed",
            created_at=utc_stamp(request.now),
            fingerprint=request.fingerprint,
            result=result,
        )
        return result

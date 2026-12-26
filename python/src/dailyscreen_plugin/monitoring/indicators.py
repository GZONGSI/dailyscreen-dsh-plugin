"""指标和引用它的规则按版本整体发布。写入仅从会话业务计划或 Core 内部进入。"""

from copy import deepcopy
from datetime import date
import json
from time import monotonic

from .. import policies
from . import daily, parameters
from .admission import digest, identity, names, normalize, verify
from .formula import CATALOG, TREND, Series, compile_formula
from .models import invalid, normalize_date

READ = "monitoring.daily.indicators"


def load(conn):
    return {(key, v): json.loads(body) for key, v, body in conn.execute(
        "SELECT id,version,body FROM indicator_versions ORDER BY id,version")}


def heads(rows):
    current = {}
    for key, v in rows:
        current[key] = max(v, current.get(key, 0))
    return current


def refs(expr):
    if isinstance(expr, list):
        if expr[0] == "ref":
            yield expr
        else:
            for child in expr[1:]:
                yield from refs(child)


def definition_refs(d):
    if "measures" in d:
        for m in d["measures"]:
            if "ref" in m:
                yield m["ref"]
    else:
        yield from refs(d["formula"])


def dependencies(row):
    return {(ref[1], ref[2]) for ref in definition_refs(row["definition"])}


def affected(rows, roots):
    """逐层找到直接和间接引用，历史查询保留旧版本。"""
    seen = set(roots)
    while True:
        layer = {k for k, row in rows.items() if k not in seen and dependencies(row) & seen}
        if not layer:
            return seen - roots
        seen.update(layer)


def describe(key, row):
    return dict(id=key[0], version=key[1], name=row["definition"]["name"], kind=row["kind"],
                status=row["status"], enabled=row.get("enabled"), usage=row.get("usage"))


def version_row(d, rows, deadline, *, previous=None):
    if "measures" in d:
        from .creation import rule_row
        return dict(rule_row(d, rows, previous["enabled"], existing=True),
                    baseParams=previous.get("baseParams", {}), baseVersion=previous.get("baseVersion"))
    report = verify(d, rows, deadline, existing=bool(previous))
    result = dict(kind="indicator", definition=d, status="active", report=report)
    if previous:
        if previous["status"] == "archived":
            result["status"] = "archived"
        if previous["kind"] == "rule":
            threshold = previous["threshold"]
            result.update(kind="rule", enabled=previous["enabled"], threshold=threshold,
                          matches=[k for k, r in report["real"].items()
                                   if r["value"] is not None and r["value"] >= threshold])
    return result


def save_rule(conn, definition, threshold, enabled, stamp):
    """供规则模块保存单项数值门槛，保留引用和启停状态。无会话直接写入口。"""
    rows = load(conn)
    d = normalize(definition)
    key = d["id"]
    current = heads(rows)
    if key in current or type(threshold) not in (int, float) or type(enabled) is not bool:
        raise invalid("规则标识或参数无效")
    row = version_row(d, rows, monotonic()+1)
    if any(rows[k]["kind"] != "indicator" or current[k[0]] != k[1] for k in dependencies(row)):
        raise invalid("请使用当前准入指标")
    if not dependencies(row):
        raise invalid("缺少引用")
    row.update(kind="rule", enabled=enabled, threshold=threshold)
    persist(conn, {(key, 1): row}, stamp)


def record_usage(conn, key, version, day):
    """正式结果发布在同一事务内记录使用区间，试算不调用。"""
    rows = load(conn)
    row = rows[key, version]
    if "measures" in row["definition"]:
        from .creation import validate
        validate(row["definition"], rows, existing=True)
    else:
        compile_formula(row["definition"], rows, existing=True)
    if row["status"] == "fault":
        raise invalid("异常版本暂停计算")
    usage = row.get("usage", [day, day])
    row["usage"] = [min(usage[0], day), max(usage[1], day)]
    replace(conn, (key, version), row)


def replace(conn, key, row):
    conn.execute("UPDATE indicator_versions SET body=? WHERE id=? AND version=?",
                 (json.dumps(row, ensure_ascii=False), *key))


def persist(conn, batch, stamp):
    for key, row in batch.items():
        if "measures" in row["definition"]:
            from .custom import freeze
            row = dict(row)
            freeze(conn, row, stamp, load(conn).get((key[0], key[1]-1), {}))
        conn.execute("INSERT INTO indicator_versions VALUES(?,?,?)",
                     (*key, json.dumps(dict(row, verifiedAt=stamp), ensure_ascii=False)))


def candidate(rows, d, base):
    d = normalize(d)
    deadline = monotonic() + 1.5
    key = d["id"]
    current = heads(rows)
    old = current.get(key)
    if old and base is None:
        row = rows[key, old]
        if row["kind"] == "indicator" and row["status"] == "active" and row["definition"] == d:
            compile_formula(d, rows, existing=True)
            return {}, describe((key, old), row)
    if old != base or (old and type(base) is not int):
        raise invalid(f"{key} 当前版本为 {old}，请核对 baseVersion")
    if old and rows[key, old]["kind"] != "indicator":
        raise invalid("不能用指标覆盖规则")
    first = version_row(d, rows, deadline)
    for dep, version in dependencies(first):
        if rows[dep, version]["kind"] != "indicator" or version != current[dep]:
            raise invalid(f"请使用当前准入的指标版本 {dep} v{current[dep]}")
    for other, v in current.items():
        row = rows[other, v]
        if row["kind"] != "indicator" or other == key:
            continue
        if identity(d) == identity(row["definition"]):
            if row["status"] != "active":
                raise invalid(f"同定义 {other} v{v} 已归档或异常，请先核对")
            return {}, describe((other, v), row)
        if names(d) & names(row["definition"]):
            raise invalid(f"名称或别名与 {other} v{v} 冲突，请核对定义")
    if old:
        prior = rows[key, old]
        if prior["definition"] == d and prior["status"] == "active":
            return {}, describe((key, old), prior)
        if prior["definition"]["unit"] != d["unit"]:
            raise invalid("升级不能改变输出单位")
    batch = {(key, (old or 0)+1): first}
    if not old:
        return batch, None
    # 恢复旧规则后，当前定义可以锁定更早的依赖。同步按身份追踪，历史档案仍按精确版本查询。
    live = {k: rows[k, v] for k, v in current.items()}
    deps = {k: {dep for dep, _ in dependencies(r)} for k, r in live.items()}
    pending = set()
    while layer := {k for k in live if deps[k] & (pending | {key})} - pending:
        pending.update(layer)
    if len(pending) > 32:
        raise invalid("影响范围超过 32 项")
    changed = {key}
    while pending:
        ready = sorted(k for k in pending if not deps[k] & pending)
        if not ready:
            raise invalid("循环依赖")
        for k in ready:
            prior = live[k]
            if prior["status"] == "fault":
                raise invalid(f"{k} 已异常，需单独修复")
            derived = deepcopy(prior["definition"])
            for ref in definition_refs(derived):
                if ref[1] in changed:
                    ref[2] = current[ref[1]] + 1
            batch[k, current[k]+1] = version_row(derived, rows | batch, deadline, previous=prior)
            pending.remove(k)
            changed.add(k)
    return batch, None


def plan(conn, item, now, *, compare=False):
    from . import history
    if set(item) - {"action", "indicator"} or not isinstance(item.get("indicator"), dict):
        raise invalid("请指定 indicator")
    spec = item["indicator"]
    rows = load(conn)
    op = spec.get("op", "save")
    before = dict(snapshot=digest([[*k, r] for k, r in rows.items()]))
    if op == "save":
        if set(spec) - {"op", "definition", "baseVersion"}:
            raise invalid("未知入库字段")
        d = spec.get("definition")
        batch, reuse = candidate(rows, d, spec.get("baseVersion"))
        if reuse:
            return None
        impact = []
        for (key, v), row in batch.items():
            old = rows.get((key, v-1))
            impact.append(dict(id=key, name=row["definition"]["name"], version=v,
                               before=old and old["definition"], after=row["definition"],
                               oldTrial=old and old["report"]["real"], trial=row["report"]["real"],
                               enabled=row.get("enabled"), matches=row.get("matches")))
        if any("measures" in row["definition"] for row in batch.values()):
            target = parameters.latest(conn, now)
            before["inputs"] = history.signature(conn, target)
            if compare:
                compare_rules(conn, now, target, rows, batch, impact)
        important = bool(spec.get("baseVersion"))
        args = dict(op=op, batch=[[k, v, r] for (k, v), r in batch.items()])
    else:
        key, v = spec.get("id"), spec.get("version")
        if (op not in ("archive", "fault", "delete") or set(spec) - {"op", "id", "version", "reason"}
                or not isinstance(key, str) or type(v) is not int or (key, v) not in rows):
            raise invalid("请指定有效的指标操作、身份和版本")
        row = rows[key, v]
        if row["kind"] != "indicator":
            raise invalid("请选择指标")
        related = affected(rows, {(key, v)})
        if op == "delete":
            family = {k for k in rows if k[0] == key}
            if v != heads(rows)[key] or affected(rows, family) or any(rows[k].get("usage") for k in family):
                raise invalid("只能从最新版删除从未引用且无正式使用记录的试验指标")
            related = family
        elif row["status"] == "fault":
            raise invalid("异常版本只能通过新版修复")
        reason = spec.get("reason", "")
        if not isinstance(reason, str) or (op == "fault" and not reason.strip()):
            raise invalid("请说明异常原因")
        impact = [describe(k, rows[k]) for k in sorted(related | {(key, v)})]
        args = dict(op=op, id=key, version=v, reason=reason)
        important = True
    objects = [dict(kind="monitoring-rule" if i.get("enabled") is not None else "indicator", id=i["id"])
               for i in impact]
    return dict(item=item, before=before, important=important, args=args, key=["indicator"],
                objects=objects, command="indicator", effect=dict(operation=op, impact=impact))


def compare_rules(conn, now, target, rows, batch, impact):
    """审批前按同一天的跟踪范围对照受影响的组合规则，不产生正式发布。"""
    from . import custom
    from ..domain import DomainError

    pools = {}
    for item in impact:
        key, v = item["id"], item["version"]
        if "measures" not in item["after"]:
            continue
        prior = rows[key, v-1]
        if not target:
            item.update(oldTrial="暂无正式行情", trial="暂无正式行情")
            continue
        limit = policies.import_days(conn, target, prior)
        period = limit, prior.get("importDays", policies.DEFAULT_IMPORT_DAYS)
        if period not in pools:
            day = date.fromisoformat(target)
            _, inputs = daily.snapshot(conn, day, now, limit)
            pools[period] = inputs, daily.business_snapshots(conn, day, now, prior, inputs)
        inputs, snapshots = pools[period]
        pending = batch[key, v]
        for name, number, row in (("oldTrial", v-1, prior), ("trial", v, pending)):
            params = {key: custom.values(row)}
            try:
                plans = custom.capture(conn, {key: number}, params, rows=rows | batch)
            except DomainError as exc:
                if name == "trial":
                    raise
                item[name] = "原版暂停计算：" + str(exc)
                continue
            outcomes = daily.calculate(inputs, params, plans, snapshots)[key]
            error = next((r["reason"] for r in outcomes if r["status"] == "error"), None)
            if error:
                raise invalid(f"{key} 试算失败：{error}")
            item[name] = dict(判定日=target, 范围=len(outcomes), 符合=sum(r["matched"] is True for r in outcomes),
                              信号=sum(r["changed"] is True for r in outcomes),
                              缺口=sum(r["matched"] is None for r in outcomes))


def apply(conn, args, stamp):
    op = args["op"]
    if op == "save":
        batch = {(k, v): r for k, v, r in args["batch"]}
        persist(conn, batch, stamp)
        return dict(versions=[describe(k, r) for k, r in batch.items()])
    key = args["id"], args["version"]
    if op == "delete":
        conn.execute("DELETE FROM indicator_versions WHERE id=?", (key[0],))
    else:
        row = load(conn)[key]
        row.update(status="fault" if op == "fault" else "archived", reason=args["reason"], changedAt=stamp)
        replace(conn, key, row)
    return dict(operation=op, id=key[0], version=key[1])


def query(core, data):
    spec = data.get("indicator", {})
    if set(data) - {"indicator", "securityId", "securityIds", "targetDate"}:
        raise invalid("未知试算字段")
    if not isinstance(spec, dict) or set(spec) - {"definition", "baseVersion", "id", "version", "search", "window"}:
        raise invalid("未知指标查询字段")
    with core.storage.transaction(read_only=True) as conn:
        rows = load(conn)
        current = heads(rows)
        faults = {k for k, r in rows.items() if r["status"] == "fault"}
        paused = faults | affected(rows, faults)
        key = spec.get("id")
        if "definition" in spec and set(spec) - {"definition", "baseVersion", "window"}:
            raise invalid("验证请只提交定义、原版本与试算窗口")
        if "definition" in spec:
            batch, reuse = candidate(rows, spec["definition"], spec.get("baseVersion"))
            result = dict(candidate=[dict(id=k, version=v, **r) for (k, v), r in batch.items()], reuse=reuse)
            d = (rows[reuse["id"], reuse["version"]] if reuse else next(iter(batch.values())))["definition"]
        elif key is not None:
            if set(spec) - {"id", "window", "version"}:
                raise invalid("档案只接受 id、version、window")
            if not isinstance(key, str) or key not in current:
                raise invalid("指标不存在")
            v = spec.get("version", current[key])
            if type(v) is not int or (key, v) not in rows:
                raise invalid("版本不存在")
            row = rows[key, v]
            d = row["definition"]
            if "measures" in d and "securityId" in data:
                raise invalid("组合规则请在创造工作台试算")
            result = dict(**row, version=v, paused=(key, v) in paused,
                          history=[describe(k, r) for k, r in rows.items() if k[0] == key],
                          references=[describe(k, rows[k]) for k in sorted(affected(rows, {(key, v)}))])
            if "securityId" in data and ((key, v) in paused or row["status"] != "active"):
                raise invalid("异常或归档版本不供新试算")
        else:
            if set(spec) - {"search"} or "securityId" in data:
                raise invalid("试算请指定 id 或 definition")
            term = str(spec.get("search", "")).casefold()
            items = []
            for k, v in current.items():
                row = rows[k, v]
                if "search" not in spec and (row["status"] != "active" or (k, v) in paused):
                    continue
                d = row["definition"]
                if row["kind"] == "indicator" and term in json.dumps(d, ensure_ascii=False).casefold():
                    items.append(dict(**describe((k, v), row), definition=d, paused=(k, v) in paused, minBars=row["report"]["minBars"]))
            return dict(catalog=CATALOG, example=TREND, items=items)
        sid = data.get("securityId")
        if sid is not None:
            allowed = data.get("securityIds")
            if not isinstance(sid, str) or not sid or (allowed is not None and (
                    not isinstance(allowed, list) or sid not in allowed)):
                raise invalid("证券不在本次研究范围")
            if "window" in spec and type(spec["window"]) is not int:
                raise invalid("窗口须为整数")
            now = core._clock()
            target = normalize_date(data.get("targetDate") or parameters.latest(conn, now), "date")
            _, days = daily.calendar(conn, date.fromisoformat(target), now)
            compiled = compile_formula(d, rows, spec.get("window"), existing=key is not None)
            timeline, basis = daily.timeline(conn, sid, days[-compiled[1]:], daily.suspensions(conn)[sid])
            actual = Series([r.close for r in timeline]).result(compiled)
            result["trial"] = dict(securityId=sid, date=target, basis=basis, minBars=compiled[1],
                                   gaps=[r.date for r in timeline if r.gap], **actual)
        return result

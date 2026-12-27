"""单日规则对照。行情和业务事实截到判定日，后续表现单独读取。"""

from copy import deepcopy
from datetime import date, datetime, timedelta
import math
import re
from statistics import median

from .. import policies
from ..statistics.store import current_groups
from ..timekit import BEIJING, utc_stamp
from . import board_statistics, builtin, daily, history, indicators, parameters, rule_library
from .admission import digest
from .formula import TREND, Series, compile_formula
from .models import invalid, normalize_date
from .readings import unit_name

READ = "monitoring.daily.creation"
APPLY = "monitoring.daily.publish"
OPS = {"gt": ">", "gte": "≥", "lt": "<", "lte": "≤", "eq": "="}
METRICS = {
    "return": ("涨跌幅", "%", "100 × (期末收盘 ÷ 期初收盘 − 1)"),
    "volume": ("日均成交量", "手", "窗口内成交量合计 ÷ 交易日数"),
    "volumeRatio": ("缩量比", "倍", "近三日均量 ÷ 此前十日均量，越小表示缩量越明显"),
    "member": ("属于观察组", "是/否", "按判定日组成员记录，属于指定组为 1"),
    "imports": ("累计入选天数", "天", "截至当日，按导入日期去重计数"),
    "dismissed": ("曾被暂不关注", "次", "截至当日，归类历史中进入暂不关注的次数"),
    "rising": ("连续上涨", "是/否", "窗口内每日收盘高于前一交易日为 1，否则为 0"),
}


def example(key, name, measures, conditions, base=None):
    return dict(id=key, name=name, base=base, join="all", measures=measures, conditions=conditions,
                display=dict(columns=list(range(len(measures))), sort=0, direction="desc", chart=60, type=name))


def examples(rows):
    current = indicators.heads(rows)
    v = current.get(TREND["id"], 1)
    trend = dict(ref=["ref", TREND["id"], v, 20, "value"])
    pullback = example("pullback", "缩量回踩", [
        dict(metric="return", window=20, offset=3), dict(metric="return", window=3),
        dict(metric="volume", window=3), dict(metric="volume", window=10, offset=3), dict(metric="volumeRatio")],
        [[0, "gt", 15], [1, "gte", -6], [1, "lte", -3], [2, "lt", {"column": 3, "factor": 0.7}]])
    pullback["display"].update(sort=4, direction="asc")
    return [
        example("smooth", "顺畅上升", [trend], [[0, "gte", 0.4]], "steadyRise"),
        pullback,
        example("returning", "反复入选后上升", [trend, dict(metric="imports"), dict(metric="dismissed")],
                [[0, "gte", 0.4], [1, "gte", 2], [2, "gte", 1]]),
        example("fiveDays", "连续五日上涨", [dict(metric="rising", window=5)], [[0, "eq", 1]]),
    ]


def integer(value, low, high):
    return type(value) is int and low <= value <= high


def number(value):
    return type(value) in (int, float) and abs(value) <= 1e12


def label(value):
    return isinstance(value, str) and 0 < len(value.strip()) <= 48 and not re.search(r"[<>\x00-\x1f]", value)


def measure(m, rows, existing):
    if not isinstance(m, dict) or not integer(m.get("offset", 0), 0, 250):
        raise invalid("时间偏移须为 0～250 个已过去的交易日")
    if "ref" in m:
        ref = m["ref"]
        if (set(m) - {"ref", "offset"} or not isinstance(ref, list) or len(ref) != 5 or ref[0] != "ref"
                or not isinstance(ref[1], str) or not integer(ref[2], 1, 10**9) or ref[4] != "value"):
            raise invalid("引用须指定指标身份、版本、窗口和 value")
        key, version, n = ref[1:4]
        row = rows.get((key, version))
        if not row or row["kind"] != "indicator" or row["status"] == "fault" or (
                not existing and (row["status"] != "active" or indicators.heads(rows)[key] != version)):
            raise invalid(f"{key} v{version} 不可引用，请核对最新准入版本")
        d = row["definition"]
        if ("window" in d) != (n is not None):
            raise invalid("请按指标参数目录锁定窗口")
        compiled = compile_formula(d, rows, n, existing=True)
        info = dict(**d, version=version, minBars=compiled[1])
        if n is not None:
            info["window"] = n
        return info, compiled
    key = m.get("metric")
    if key == "member" and set(m) == {"metric", "groupId"} and label(m["groupId"]):
        name, unit, formula = METRICS[key]
        return dict(name=name+" "+m["groupId"], unit=unit, formula=formula, version=1, meaning=formula, limits="组历史缺失时不可判定"), None
    if key == "member" or not isinstance(key, str) or key not in METRICS or set(m) - {"metric", "offset", "window"}:
        raise invalid("未知测量，请使用目录指标")
    name, unit, formula = METRICS[key]
    n = m.get("window")
    if key == "volumeRatio":
        if n is not None:
            raise invalid("缩量比固定使用近 3 日与此前 10 日")
        return dict(name=name, unit=unit, formula=formula, version=1, minBars=13,
                    meaning=formula, limits="仅适用 3 日与此前 10 日，基准为零时不可计算"), None
    if key in ("imports", "dismissed"):
        if n is not None or m.get("offset"):
            raise invalid("业务事实仅支持判定日累计口径")
    elif not integer(n, 1, 250):
        raise invalid("窗口须为 1～250 个交易日")
    return dict(name=name, unit=unit, formula=formula, window=n, version=1,
                meaning=formula, limits="按判定日可得记录，缺失不补零"), None


def validate(d, rows, existing=False, *, locked=()):
    if (not isinstance(d, dict) or set(d) != {"id", "name", "base", "join", "measures", "conditions", "display"}
            or not isinstance(d["id"], str) or not re.fullmatch("[a-zA-Z][a-zA-Z0-9_]{0,47}", d["id"])
            or d["id"] in builtin.DEFAULTS or d["id"] == TREND["id"] or not label(d["name"])
            or d["base"] not in (None, *builtin.DEFAULTS) or d["join"] not in ("all", "any")):
        raise invalid("请使用独立的自定义 ID、名称、合法原榜和组合方式，不可覆盖内置规则")
    ms, conditions, display = d["measures"], d["conditions"], d["display"]
    if not isinstance(ms, list) or not 1 <= len(ms) <= 12 or not isinstance(conditions, list) or not 1 <= len(conditions) <= 16:
        raise invalid("每条规则支持 1～12 个指标和 1～16 个条件")
    fields = [measure(m, rows, existing or m in locked) for m in ms]

    def index(i):
        return integer(i, 0, len(ms)-1)

    for c in conditions:
        if not isinstance(c, list) or len(c) != 3 or not index(c[0]) or c[1] not in tuple(OPS):
            raise invalid("条件须为 [列序号, 比较符, 数值或对照列]")
        r = c[2]
        if isinstance(r, dict):
            if (set(r) != {"column", "factor"} or not index(r["column"]) or not number(r["factor"])
                    or fields[c[0]][0]["unit"] != fields[r["column"]][0]["unit"]):
                raise invalid("对照列须同单位并指定倍数")
        elif not number(r):
            raise invalid("门槛须为有限数值")
    if (not isinstance(display, dict) or set(display) != {"columns", "sort", "direction", "chart", "type"}
            or not isinstance(display["columns"], list) or not display["columns"]
            or not all(index(i) for i in display["columns"]) or len(set(display["columns"])) != len(display["columns"])
            or not index(display["sort"]) or display["direction"] not in ("asc", "desc")
            or type(display["chart"]) is not int or display["chart"] not in (20, 60, 120, 250)
            or not label(display["type"])):
        raise invalid("仅支持有效指标列、单列排序、20/60/120/250 日收盘走势和纯文本类型名")
    return fields


def caption(m, info):
    name = info["name"] + (f" {info['window']} 日" if info.get("window") else "")
    return name + (f"（截至 {m['offset']} 日前）" if m.get("offset") else "")


def explain(d, fields):
    labels = [caption(m, info) for m, (info, _) in zip(d["measures"], fields)]
    clauses = []
    for i, op, right in d["conditions"]:
        value = labels[right["column"]] + f" × {right['factor']}" if isinstance(right, dict) else str(right)
        if not isinstance(right, dict) and fields[i][0]["unit"] == "%":
            value += "%"
        clauses.append(f"{labels[i]} {OPS[op]} {value}")
    prefix = parameters.RULES[d["base"]][0] + " 且 " if d["base"] else ""
    return prefix + "（" + (" 且 " if d["join"] == "all" else " 或 ").join(clauses) + "）"


def business_facts(conn, target):
    cutoff = utc_stamp(datetime.combine(target + timedelta(days=1), datetime.min.time(), BEIJING))
    imports = dict(conn.execute("SELECT security_id,count(DISTINCT import_date) FROM daily_selections "
                                "WHERE import_date<=? GROUP BY security_id", (target.isoformat(),)))
    dismissed = dict(conn.execute(
        "SELECT c.security_id,count(*) FROM candidate_history h JOIN candidates c USING(candidate_id) "
        "WHERE h.to_state='dismissed' AND h.acted_at<? GROUP BY c.security_id", (cutoff,)))
    return imports, dismissed


def reading(m, compiled, bars, series, facts):
    pos = len(bars)-1-m.get("offset", 0)
    if compiled:
        result = series.result(compiled, pos)
        if m["ref"][1] == TREND["id"] and result["value"] is not None:
            closes = series.prices[pos-m["ref"][3]:pos+1]
            result.update(net=closes[-1]-closes[0], path=math.fsum(abs(b-a) for a, b in zip(closes, closes[1:])))
        return result
    key = m["metric"]
    if key == "member":
        return (dict(value=int(m["groupId"] in facts["groups"])) if facts.get("groups") is not None
                else dict(value=None, reason="观察组历史不完整"))
    if key in facts:
        return dict(value=facts[key]) if facts[key] is not None else dict(value=None, reason="归类历史不完整")
    if key == "volumeRatio":
        recent, prior = [reading(dict(metric="volume", window=n, offset=offset + m.get("offset", 0)),
                                 None, bars, series, facts) for n, offset in ((3, 0), (10, 3))]
        if recent["value"] is None or not prior["value"]:
            return dict(value=None, reason=recent.get("reason") or prior.get("reason") or "基准均量为零")
        return dict(value=recent["value"]/prior["value"])
    length = m["window"] + int(key != "volume")
    if pos+1 < length:
        return dict(value=None, reason=f"需要 {length} 根，只有 {max(0,pos+1)} 根")
    sample = bars[pos-length+1:pos+1]
    for bar in sample:
        if bar.gap or (bar.volume is None if key == "volume" else not bar.close):
            return dict(value=None, reason=f"{bar.date} 行情缺失或停牌")
    if key == "volume":
        return dict(value=math.fsum(b.volume for b in sample)/length)
    if key == "rising":
        return dict(value=int(all(b.close > a.close for a, b in zip(sample, sample[1:]))))
    return dict(value=100*(sample[-1].close/sample[0].close-1))


def compare(a, op, b):
    if a is None or b is None:
        return None
    return {"gt": not builtin.reached(b, a), "lt": not builtin.reached(a, b),
            "gte": builtin.reached(a, b), "lte": builtin.reached(b, a),
            "eq": math.isclose(a, b, rel_tol=1e-12, abs_tol=1e-12)}[op]


def evaluate(d, fields, bars, series, facts, base):
    readings = {}
    for i, (m, (info, compiled)) in enumerate(zip(d["measures"], fields)):
        result = reading(m, compiled, bars, series, facts)
        end = len(bars) - 1 - m.get("offset", 0)
        width = info.get("minBars")
        if "window" in m:
            width = m["window"] + int(m["metric"] != "volume")
        start = end + 1 - width if width else -1
        readings[f"v{i}"] = dict(result, unit=unit_name(info["unit"]),
                                 start=bars[start].date if start >= 0 else None,
                                 end=bars[end].date if end >= 0 else None)
    checks = []
    for col, op, r in d["conditions"]:
        if isinstance(r, dict):
            other = readings[f"v{r['column']}"]["value"]
            r = None if other is None else r["factor"] * other
        checks.append(compare(readings[f"v{col}"]["value"], op, r))
    if d["join"] == "all":
        matched = False if False in checks else None if None in checks else True
    else:
        matched = True if True in checks else None if None in checks else False
    if base is not True:
        matched = base
    return dict(readings=readings, tests={f"test{i}": v for i, v in enumerate(checks)}, matched=matched)


def trial(core, conn, now, target, d, fields, allowed=None, previous=None):
    versions, config = parameters.get(conn)
    base = d["base"]
    limit = policies.import_days(conn, target.isoformat(), previous)
    # 旧档案可能只有锁定数值，不能用今天的版本号标记历史条件。
    base_version = versions.get(base)
    params = None
    if base:
        if previous:
            base_version = previous.get("baseVersion")
            params = previous.get("baseParams") or builtin.DEFAULTS[base]
        else:
            params = parameters.enabled({base: dict(config[base], enabled=True)})[base]
    from . import assembly
    programs = assembly.compile_rules({base: params}) if base else {}
    info, pool = daily.snapshot(conn, target, now, limit, allowed=allowed)
    imports, dismissed = business_facts(conn, target)
    original = previous and previous["definition"]
    rows = indicators.load(conn) if original else {}
    old_fields = validate(original, rows, existing=True) if original else None
    names = core.catalog.names_for(list(pool))
    latest = parameters.latest(conn, now)
    _, days = daily.calendar(conn, date.fromisoformat(latest), now)
    future = [day for day in days if day >= target][:6]
    periods = daily.suspensions(conn)
    items = []
    for sid, (scope, bars, basis) in pool.items():
        baseline = True
        reason = scope["scopeGap"]
        if reason:
            baseline = None
        elif base:
            outcome = assembly.evaluate(programs, bars, truncated=basis.get("calendarTruncated", False))[base]
            baseline = outcome["matched"]
            if baseline is None:
                reason = outcome["reason"]
        facts = dict(groups=scope["groupIds"], imports=imports.get(sid, 0), dismissed=None if scope["classificationGap"] else dismissed.get(sid, 0))
        series = Series(b.close for b in bars)
        result = evaluate(d, fields, bars, series, facts, baseline)
        before = evaluate(original, old_fields, bars, series, facts, baseline)["matched"] if original else baseline
        if before is None or result["matched"] is None:
            group = "gap"
        elif result["matched"]:
            group = "kept" if before else "added"
        else:
            group = "removed" if before else "other"
        forward = dict(excluded="未到期或后续日历不足")
        if len(future) == 6 and future[0] == target:
            forward = board_statistics.path_result(daily.timeline(conn, sid, future, periods[sid])[0])
        items.append(dict(securityId=sid, name=names.get(sid, sid), before=before, group=group,
                          reason=reason, forward=forward, **result))
    counts = {k: sum(r["group"] == k for r in items) for k in ("kept", "added", "removed", "gap", "other")}
    counts.update(before=sum(r["before"] is True for r in items), after=sum(r["matched"] is True for r in items),
                  total=len(items))
    performance = {}
    for key in ("before", "after", "kept", "added", "removed"):
        selected = [r for r in items if (r["before"] if key == "before" else
                    r["matched"] if key == "after" else r["group"] == key)]
        valid = [r["forward"]["returnPct"] for r in selected if "returnPct" in r["forward"]]
        performance[key] = dict(total=len(selected), valid=len(valid), median=median(valid) if valid else None)
    sort = d["display"]["sort"]
    direction = 1 if d["display"]["direction"] == "asc" else -1
    def order(item):
        value = item["readings"][f"v{sort}"]["value"]
        return value is None, direction * (value or 0), item["securityId"]
    items.sort(key=order)
    return dict(targetDate=target.isoformat(), importDays=limit, coverage=info, counts=counts, performance=performance,
                baseVersion=base_version, parameters=params, items=items,
                core=rule_library.core(base, base_version, params) if base else None,
                before=explain(original, old_fields) if original else parameters.RULES[base][0] if base else "跟踪范围全部",
                after=explain(d, fields), fields=[f for f, _ in fields])

def rule_row(d, rows, enabled, existing=False):
    fields = validate(d, rows, existing)
    return dict(kind="rule", definition=d, status="active", enabled=enabled,
                report=dict(conditions=explain(d, fields), real={},
                            minBars=max((f.get("minBars") or f.get("window") or 1) +
                                        m.get("offset", 0) + int(m.get("metric") in ("return", "rising"))
                                        for m, (f, _) in zip(d["measures"], fields))))


def prepare(conn, spec):
    if not isinstance(spec, dict) or set(spec) - {"definition", "version", "op", "date", "snapshot", "indicator"}:
        raise invalid("请提供规则定义、日期与原版本")
    d = spec.get("definition")
    rows = indicators.load(conn)
    pending = {}
    if not isinstance(d, dict) or not isinstance(d.get("id"), str) or not isinstance(d.get("measures"), list):
        raise invalid("请提供规则身份和指标列表")
    refs = [m["ref"][1] for m in d["measures"]
            if isinstance(m, dict) and isinstance(m.get("ref"), list) and len(m["ref"]) == 5]
    temporary = spec.get("indicator", TREND)
    if "indicator" in spec and (not isinstance(temporary, dict) or temporary.get("id") not in refs):
        raise invalid("临时指标须由本条规则直接引用")
    if "indicator" in spec or (TREND["id"] in refs and TREND["id"] not in indicators.heads(rows)):
        pending, reuse = indicators.candidate(rows, temporary, None)
        if reuse:
            raise invalid(f"请复用 {reuse['id']} v{reuse['version']}")
        rows.update(pending)
    # 未改动的既有测量保留锁定引用。新增测量仍需使用当前准入版本。
    key = d["id"]
    version = indicators.heads(rows).get(key, 0)
    previous = rows.get((key, version))
    if not integer(spec.get("version", 0), 0, 10**9) or spec.get("version", 0) != version:
        raise invalid("规则版本已变化，请重新读取并试算")
    if previous and (previous["kind"] != "rule" or "measures" not in previous["definition"]
                     or previous["definition"]["base"] != d["base"]):
        raise invalid("不能覆盖指标或替换规则核心，请另建规则")
    fields = validate(d, rows, locked=previous["definition"]["measures"] if previous else ())
    op = spec.get("op", "save")
    if op not in ("save", "enable", "disable"):
        raise invalid("未知规则操作")
    if op == "disable" and (not previous or not previous["enabled"] or previous["definition"] != d):
        raise invalid("停用只能使用当前启用的原版定义")
    return d, fields, rows, pending, previous, version


def signature(conn, now, spec, rows, allowed):
    return digest([history.signature(conn, parameters.latest(conn, now)), list(rows.values()),
                   history.policy(conn)["importDays"],
                   {k: v for k, v in spec.items() if k != "snapshot"}, allowed])


def remember(cache, key, value):
    cache.pop(key, None)
    cache[key] = value
    if len(cache) > 32:
        cache.pop(next(iter(cache)))


def query(core, data):
    from ..collaboration import business
    sid = data.get("sessionId")
    if sid is not None and (not isinstance(sid, str) or not sid):
        raise invalid("会话身份无效")
    key = business.session_key(sid) if sid else "*"
    with core.storage.transaction(read_only=True) as conn:
        mode = business.get_mode(conn, key)
        draft = core.creation_drafts.get(key)
        if draft:
            spec = draft["rule"]
            version = conn.execute("SELECT max(version) FROM indicator_versions WHERE id=?",
                                   (spec["definition"]["id"],)).fetchone()[0]
            if (version or 0) != spec.get("version", 0):
                core.creation_drafts.pop(key, None)
                draft = None
        if "rule" not in data:
            if data.get("poll"):
                return dict(mode=mode, draft=draft)
            rows = indicators.load(conn)
            return dict(mode=mode, draft=draft, **rule_library.catalog(conn, rows, METRICS), examples=examples(rows),
                        latest=parameters.latest(conn, core._clock()), groups=current_groups(conn), metrics=METRICS, operators=OPS)
        spec = data["rule"]
        now = core._clock()
        d, fields, rows, pending, previous, version = prepare(conn, spec)
        allowed = data.get("securityIds")
        if allowed is not None and (not isinstance(allowed, list) or not all(isinstance(s, str) for s in allowed)):
            raise invalid("研究范围无效")
        target = normalize_date(spec.get("date") or parameters.latest(conn, now), "date")
        result = trial(core, conn, now, date.fromisoformat(target), d, fields, allowed, previous)
        snapshot = signature(conn, now, spec, rows, allowed)
        result.update(mode=mode, snapshot=snapshot, admission=bool(pending),
                      admissionName=next((r["definition"]["name"] for r in pending.values()), None), restricted=allowed is not None,
                      previous=previous and previous["definition"], version=version,
                      wasEnabled=bool(previous and previous["enabled"]))
        if data.get("export"):
            if spec.get("snapshot") != snapshot:
                raise invalid("试算依据已变化，请核对日期、范围和版本后重新导出")
            return dict(markdown=comparison_report(result, d, snapshot, utc_stamp(now)), snapshot=snapshot)
        summary = {k: result[k] for k in ("counts", "targetDate", "before", "after", "importDays", "baseVersion",
                                          "parameters", "admission", "admissionName", "wasEnabled", "previous")}
        if allowed is None and mode != "read":
            remember(core.creation_previews, (key, snapshot), summary)
        if data.get("share") and sid:
            remember(core.creation_drafts, key, dict(rule=deepcopy(spec), snapshot=snapshot, securityIds=allowed))
        return result


def plan(core, conn, item, sid):
    from ..collaboration import business
    if set(item) != {"action", "rule"}:
        raise invalid("规则须单独提交")
    spec = item["rule"]
    d, _, rows, pending, previous, version = prepare(conn, spec)
    key = business.session_key(sid) if sid else "*"
    snapshot = signature(conn, core._clock(), spec, rows, None)
    summary = core.creation_previews.get((key, snapshot))
    if not summary or spec.get("snapshot") != snapshot:
        raise invalid("请重新核对完整跟踪范围、日期、行情和版本后确认")
    enabled = spec.get("op") == "enable"
    if previous and d == previous["definition"] and enabled == previous["enabled"]:
        raise invalid("规则内容与启停状态均未改变")
    row = rule_row(d, rows, enabled, existing=bool(previous))
    row.update(baseParams=summary["parameters"] or {}, baseVersion=summary["baseVersion"])
    batch = [*[[k, v, r] for (k, v), r in pending.items()], [d["id"], version+1, row]]
    effect = dict(**summary, enabled=enabled, version=version+1, definition=d)
    return dict(item=item, before=dict(snapshot=snapshot), important=True, key=["custom", d["id"]],
                command="indicator", args=dict(op="save", batch=batch), effect=effect,
                objects=[dict(kind="monitoring-rule", id=d["id"])])


def publish(core, request, data):
    from ..collaboration import business
    if request.actor.kind != "human" or set(data) - {"sessionId", "rule"}:
        raise invalid("会话变更请使用完整业务计划")
    sid = data.get("sessionId")
    if sid is not None and (not isinstance(sid, str) or not sid):
        raise invalid("会话身份无效")
    with core.storage.transaction() as conn:
        if business.get_mode(conn, business.session_key(sid) if sid else "*") == "read":
            raise invalid("只读研究不能保存或启停规则")
        change = plan(core, conn, dict(action="custom", rule=data.get("rule")), sid)
        result = indicators.apply(conn, change["args"], utc_stamp(request.now))
        core.storage.record_receipt_in(conn, request_id=request.request_id, command_name=APPLY,
                                       actor_id=request.actor_id, status="committed", created_at=utc_stamp(request.now),
                                       fingerprint=request.fingerprint, result=result)
        return result


def comparison_report(result, d, snapshot, stamp):
    """仅从同一份只读回放结果生成，不能让会话另填名单或改变统计分母。"""
    def text(value):
        return re.sub(r"[\r\n|\[\]`*_]|<(?=\S)", " ", str(value))

    def fmt(value):
        return "—" if value is None else f"{value:.4f}"

    counts = result["counts"]
    lines = [
        "# " + text(d["name"]) + " · 规则比较", "",
        f"生成于 {stamp}，判定日 {result['targetDate']}，规则原版 {result['version'] or '新建'}。",
        ("导入股票长期跟踪，" if result["importDays"] == policies.UNLIMITED else f"导入股票跟踪 {result['importDays']} 个交易日，")
        + "按判定日监控范围，"
        + ("取本次引用交集，" if result["restricted"] else "") + f"共 {counts['total']} 只。",
        f"原条件 {text(result['before'])}。试验条件 {text(result['after'])}。",
        "内置参数版本 " + str(result["baseVersion"] or "无") + " · " + text(result["parameters"] or "无"),
        "指标 " + "、".join(text(caption(m, f)) + f" v{f['version']}（{f['unit']}）"
                         for m, f in zip(d["measures"], result["fields"])),
        f"缺口 {counts['gap']} 只。未到期、停牌或行情缺失不计入后续表现，历史样本不代表未来收益。",
        str(result["coverage"].get("scopeWarning") or ""), "",
        "| 分组 | 数量 | 后 5 日有效数 | 涨跌中位数 (%) |", "|---|---:|---:|---:|",
    ]
    labels = dict(before="原规则", after="试验规则", added="新增", removed="排除", kept="保留", gap="缺口", other="均未入选")
    for key, group in result["performance"].items():
        lines.append(f"| {labels[key]} | {group['total']} | {group['valid']} | {fmt(group['median'])} |")
    lines.extend(["", "| 证券 | 分组 | 按指标顺序的读数 | 后 5 日 (%) |", "|---|---|---|---:|"])
    for r in result["items"]:
        readings = "、".join(text(v.get("reason") or fmt(v["value"])) for v in r["readings"].values())
        forward = r["forward"]
        lines.append(f"| {text(r['name'])} {r['securityId']} | {labels[r['group']]} | {readings} | "
                     + str(forward.get("excluded") or fmt(forward.get("returnPct"))) + " |")
    return "\n".join(lines + ["", "试算依据 " + snapshot, ""])

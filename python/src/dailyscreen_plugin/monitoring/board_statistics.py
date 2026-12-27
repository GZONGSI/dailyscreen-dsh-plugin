"""股日覆盖、同日重叠、规则转移及事件等权的后续表现。"""

from __future__ import annotations

import json
from time import monotonic
from uuid import uuid4

from collections import Counter, defaultdict
from functools import lru_cache
from statistics import mean, median

from . import boards, builtin, daily
from . import follow_statistics, ranking_statistics, reading_statistics, statistics_samples, statistics_window
from .condition_statistics import Conditions, definition
from .models import invalid

HORIZONS = (5, 10, 20, 30, 60, 120)
GAPS = {
    "calendar": "交易日历不足",
    "missing": "行情缺失",
    "suspended": "停牌",
    "insufficient": "样本期不足",
    "error": "计算异常",
    "business": "业务依据不足",
}


def path_result(bars):
    peak = valley = high = bars[0]
    worst = 0
    for b in bars:
        if b.close is None or b.close <= 0 or b.gap:
            return dict(excluded=GAPS.get(b.gap, "行情缺失"), gapDate=b.date)
        if b.close > high.close:
            high = b
        drop = 100 * (high.close - b.close) / high.close
        if drop > worst:
            peak, valley, worst = high, b, drop
    return dict(
        returnPct=100 * (bars[-1].close / bars[0].close - 1),
        drawdown=worst,
        peak=peak.date,
        valley=valley.date,
        startPrice=bars[0].close,
        endPrice=bars[-1].close,
        endDate=bars[-1].date,
    )


def summarize(rows):
    valid = [r for r in rows if "returnPct" in r]
    relative = [r for r in valid if r.get("relative") is not None]
    returns = [r["returnPct"] for r in valid]
    drops = [r["drawdown"] for r in valid]
    return dict(
        samples=rows,
        count=len(valid),
        stocks=len({r["securityId"] for r in valid}),
        excluded=Counter(r["excluded"] for r in rows if "excluded" in r),
        mean=mean(returns) if valid else None,
        median=median(returns) if valid else None,
        positive=sum(v > 0 for v in returns) if valid else None,
        medianDrawdown=median(drops) if valid else None,
        worstDrawdown=max(drops, default=None),
        benchmark=median(r["benchmark"] for r in relative) if relative else None,
        relative=median(r["relative"] for r in relative) if relative else None,
        relativeCount=len(relative),
    )


def performance(storage, days, events, horizons, primary, paths, targets, cycles):
    periods = daily.suspensions(storage.connection)

    @lru_cache(None)
    def bars(sid):
        with storage.transaction(read_only=True) as conn:
            return daily.timeline(conn, sid, days, periods[sid])[0]

    result = {}
    for h in horizons:
        rows = []
        for pos, (i, (pool, selected, extra, warning)) in enumerate(events.items()):
            yield dict(stage=f"{h} 日表现", done=pos, total=len(events))
            members = extra if h == primary else selected
            if not members:
                continue
            mature = i + h < len(days)
            outcomes = (
                {sid: path_result(bars(sid)[i : i + h + 1]) for sid, known in pool.items() if known}
                if mature
                else {}
            )
            values = [o["returnPct"] for o in outcomes.values() if "returnPct" in o]
            benchmark = median(values) if values and not warning and len(outcomes) == len(pool) else None
            for sid, idx in members.items():
                outcome = outcomes.get(sid, dict(excluded="业务依据不足" if mature else "未到期"))
                relative = (
                    outcome["returnPct"] - benchmark
                    if "returnPct" in outcome and benchmark is not None
                    else None
                )
                event = dict(
                    index=idx,
                    securityId=sid,
                    **outcome,
                    benchmark=benchmark,
                    relative=relative,
                    pool=len(pool),
                    available=len(values),
                )
                if h == primary:
                    paths[idx] = event
                    if targets and sid in selected and "returnPct" in event:
                        event["touches"] = follow_statistics.touches(
                            bars(sid)[i : i + h + 1], targets, cycles.get(idx)
                        )
                if sid in selected:
                    rows.append(event)
        result[h] = summarize(rows)
    return result


VERSION_CHANGE = object()


def transition(key, item, params, next_item):
    if next_item is VERSION_CHANGE:
        return "跨版不可比"
    if not next_item or next_item["matched"] is None:
        return "出范围或缺数据"
    if key == "volumeMove":
        if not next_item["matched"]:
            return "不再触发"
        return "同类" if boards.kind(key, item) == boards.kind(key, next_item) else "改变类型"
    if next_item["matched"]:
        return "持续"
    m = next_item["readings"]
    if any(m.get(k, {}).get("value") is None for k in ("slopePct", "residualPct")):
        return "出范围或缺数据"
    slope = not builtin.reached(m["slopePct"]["value"], params["slopePct"])
    noise = not builtin.reached(params["residualPct"], m["residualPct"]["value"])
    return "两项同时退出" if slope and noise else "斜率不足" if slope else "波动超限"


def repair_progress(m, goal, limit, following):
    if m["stage"]["value"] >= goal:
        return "已跳级达到", 0
    for elapsed, r in following:
        if m["age"]["value"] + elapsed > limit:
            return "超期", None
        if r is VERSION_CHANGE:
            return "跨版不可比", None
        if not r or r["matched"] is None:
            return "出范围或缺数据", None
        n = r["readings"]
        if n.get("peakDate", {}).get("value") != m["peakDate"]["value"]:
            return "周期中断", None
        if n.get("lowDate", {}).get("value") != m["lowDate"]["value"]:
            return "新低重置", None
        if (n.get("stage", {}).get("value") or 0) >= goal:
            return "达到", elapsed
    return "未结束", None


def calculate(core, now, key, days, floor, payload):
    horizons = payload.get("horizons", [5, 10, 20])
    if (
        not isinstance(horizons, list)
        or not horizons
        or any(type(h) != int or h not in HORIZONS for h in horizons)
    ):
        raise invalid("请选择 5、10、20、30、60、120 日")
    horizons = sorted(set(horizons))
    primary = 5 if 5 in horizons else horizons[0]
    days, observation = statistics_window.interval(days, floor, payload, primary)
    version = payload.get("version")
    filters = payload.get("filters", {})
    if not isinstance(filters, dict) or not all(isinstance(v, str) for v in filters.values()):
        raise invalid("请核对筛选条件")
    view = payload.get("view", "overview")
    adjust = payload.get("adjust")
    selected_list = payload.get("list", "changed")
    if selected_list not in ("matched", "changed") or view not in ("overview", "conditions", "ranking"):
        raise invalid("请核对分析视图及名单")
    if adjust is not None:
        view = "conditions"
    conditions = Conditions(adjust) if view == "conditions" else None
    table = reading_statistics.ReadingTable()
    targets = follow_statistics.thresholds(payload) if view == "overview" else None
    cycles = {}
    cycle_keys = {}
    frames = statistics_window.capture_days(core, key, now, days, version, adjust, view == "overview")
    versions = {}

    @lru_cache(12)
    def comparable(i, v):
        # 历史实际的后续状态必须来自原发布。换版时单列，固定版回算仍可连续比较。
        next_part = boards.frame(core.storage, observation[i], now, version, only=key).get(key)
        if not next_part:
            return {}
        if next_part["version"] != v:
            warnings.append(
                f"{observation[i]} 使用方案 v{next_part['version']}，与判定日 v{v} 跨版不可比。可选定版本统一回算。"
            )
            return None
        return next_part["rows"]

    def subsequent(i, v, sid):
        rows = comparable(i, v)
        return VERSION_CHANGE if rows is None else rows.get(sid)

    samples = []
    groups = defaultdict(lambda: defaultdict(list))
    daily_counts = []
    events = {}
    durations = defaultdict(list)
    signal_counts = Counter()
    kinds = set()
    warnings = []
    if not payload.get("start") and len(days) < payload.get("period", 20):
        warnings.append(f"可用连续交易日历不足，实际只覆盖 {len(days)} 个判定日。")
    for i, (day, (frame, alternative)) in enumerate(zip(days, frames)):
        yield dict(stage="信号与转移", done=i, total=len(days))
        part = frame.get(key)
        label = day.isoformat()
        if part is None:
            daily_counts.append(dict(date=label, missing=True))
            continue
        if warning := part["coverage"].get("scopeWarning"):
            warnings.append(warning)
        hits = []
        selected = {}
        indices = {}
        matched = []
        assessed = []
        subjects = []
        parts = defaultdict(list)
        v = part["version"]
        params = part["params"]
        rule = params.get("plan", {}).get("ruleId", key)
        pool = part["rows"]
        names = core.catalog.names_for(list(pool))
        plan = boards.original_plan(key, part)
        if v not in versions:
            spec = definition(plan, part)
            versions[v] = dict(plan=plan, fields=spec.get("params", {}), dates=[], count=0)
            cycle_keys[v] = follow_statistics.cycle_fields(spec, plan["params"])
        versions[v]["dates"].append(label)
        for sid, item in pool.items():
            kind = boards.kind(key, item)
            kinds.add(kind)
            if not boards.matches_board_filters(item, key, filters, names):
                continue
            idx = len(samples)
            subjects.append(idx)
            indices[sid] = idx
            samples.append(
                dict(
                    date=label,
                    dayIndex=i,
                    matched=item["matched"],
                    changed=item["changed"],
                    securityId=sid,
                    name=names.get(sid, sid),
                    version=v,
                    ruleId=rule,
                    ruleVersion=plan["ruleVersion"],
                    evaluationId=part.get("evaluationId"),
                    kind=kind,
                    reason=item["reason"],
                )
            )
            if item[selected_list] is True:
                selected[sid] = idx
                if targets and cycle_keys[v]:
                    cycles[idx] = follow_statistics.reference(cycle_keys[v], item["readings"])
            if item["changed"] is None:
                groups["uncertain"]["信号未知"].append(idx)
            if item["changed"]:
                hits.append((sid, idx))
                signal_counts[sid] += 1
                parts[kind].append(idx)
                groups["classification"][item["scope"]["classification"] or "unknown"].append(idx)
                for other in builtin.DEFAULTS:
                    if other == key:
                        continue
                    peer = frame.get(other, {}).get("rows", {}).get(sid)
                    state = peer["matched"] if peer else None
                    groups[other][{True: "重叠", False: "未重叠", None: "未知"}[state]].append(idx)
            if item["matched"] is None:
                if item["status"] == "insufficient":
                    groups["insufficient"]["样本不足"].append(idx)
                else:
                    groups["gaps"][GAPS.get(item["status"], "未知")].append(idx)
                continue
            assessed.append(idx)
            if rule not in builtin.DEFAULTS:
                if item["matched"]:
                    groups["命中类型"][kind].append(idx)
                    state = {False: "新进入", True: "持续符合", None: "前值未知"}[item.get("priorMatch")]
                    groups["条件变化"][state].append(idx)
                elif item.get("priorMatch") is True:
                    groups["条件变化"]["退出"].append(idx)
            if not item["matched"]:
                continue
            matched.append(idx)
            if view != "overview":
                continue
            m = item["readings"]
            if rule == "steadyRise":
                streak = m.get("streak", {}).get("value")
                bucket = (
                    "前史未知"
                    if streak is None
                    else "1 日"
                    if streak == 1
                    else "2–5 日"
                    if streak <= 5
                    else "6–10 日"
                    if streak <= 10
                    else "11 日以上"
                )
                if item.get("details", {}).get("streakTruncated"):
                    bucket += "（前史截断）"
                groups["streak"][bucket].append(idx)
            if rule == "steadyRise" or (rule == "volumeMove" and item["changed"]):
                outcome = (
                    "未到次日"
                    if i + 1 == len(observation)
                    else transition(rule, item, params, subsequent(i + 1, v, sid))
                )
                groups["趋势次日" if rule == "steadyRise" else kind + "次日"][outcome].append(idx)
            if rule == "drawdownRepair" and item["changed"]:
                for origin, goal, title in (
                    (1, 2, "初步 → 接近或收复"),
                    (1, 3, "初步 → 收复"),
                    (2, 3, "接近 → 收复"),
                ):
                    if m.get("stage", {}).get("value") != origin:
                        continue
                    if any(m.get(k, {}).get("value") is None for k in ("age", "peakDate", "lowDate")):
                        groups[title]["出范围或缺数据"].append(idx)
                        continue
                    following = ((j - i, subsequent(j, v, sid)) for j in range(i + 1, len(observation)))
                    outcome, elapsed = repair_progress(m, goal, params["maxDays"], following)
                    groups[title][outcome].append(idx)
                    if elapsed is not None:
                        durations[title].append(dict(index=idx, days=elapsed))
        if conditions:
            conditions.collect(plan, part, alternative, label, indices)
        table.collect(
            plan,
            part,
            label,
            {sid: idx for sid, idx in indices.items() if pool[sid]["matched"] is not None}
            if conditions
            else selected,
        )
        versions[v]["count"] += len(selected)
        if selected or conditions:
            scope = {s: not r["scope"].get("scopeGap") for s, r in pool.items()}
            events[i] = (
                scope,
                selected,
                indices if conditions else selected,
                part["coverage"].get("scopeWarning"),
            )
        daily_counts.append(
            dict(
                date=label,
                version=v,
                ruleVersion=plan["ruleVersion"],
                evaluationId=part.get("evaluationId"),
                source=part.get("source", "actual"),
                subjects=subjects,
                assessed=assessed,
                matched=matched,
                changed=[idx for _, idx in hits],
                parts=parts,
            )
        )
    comparable.cache_clear()
    repeats = [
        idx
        for d in daily_counts
        for idx in d.get("changed", [])
        if signal_counts[samples[idx]["securityId"]] > 1
    ]
    paths = {}
    metrics = yield from performance(
        core.storage, observation, events, horizons, primary, paths, targets, cycles
    )
    selections = {}
    measure = statistics_samples.measure_groups(samples, paths, selections)
    columns = table.columns()
    indices = list(table.data)
    analysis = dict(columns=columns)
    if conditions:
        mature = days[: max(0, len(observation) - primary)]
        analysis.update(conditions.report(measure, samples, mature))
    if view == "overview":
        analysis["periods"] = reading_statistics.periods(
            daily_counts, payload.get("unit", "week"), selected_list, measure
        )
        analysis["follow"] = follow_statistics.report(targets, cycles, indices, paths, measure)
    if view == "ranking":
        analysis["ranked"] = []
        analysis["ranking"] = ranking_statistics.compare(
            table, columns, daily_counts, samples, payload, measure, analysis["ranked"]
        )
    else:
        analysis["breakdown"] = reading_statistics.breakdown(
            table, columns, samples, indices, payload.get("breakdown", {}), bool(conditions), measure
        )
    return dict(
        targetDate=observation[-1].isoformat(),
        primary=primary,
        list=selected_list,
        versions=list(versions.values()),
        selections=selections,
        paths=paths,
        **analysis,
        start=days[0].isoformat(),
        end=days[-1].isoformat(),
        version=version,
        days=daily_counts,
        samples=samples,
        groups=groups,
        stocks=len(signal_counts),
        kinds=sorted(kinds),
        repeat=repeats,
        durations=durations,
        warnings=warnings,
        performance=metrics,
    )


# 每日独立取快照、事务外计算。分页和最终交付时校验，避免混用不同时间的输入。
def report(core, now, key, days, floor, payload, stamp):
    steps = calculate(core, now, key, days, floor, payload)
    return paginate(core, key, payload, stamp, steps, summary)


def paginate(core, key, payload, stamp, steps, summarize_page):
    """统计和方案比较共用分段计算、快照检查与按索引取样。"""
    if not payload.get("paged"):
        # 本地只读回放直接消费同一个迭代器。
        try:
            while True:
                next(steps)
        except StopIteration as end:
            check_snapshot(core, stamp)
            return end.value

    sessions = core.monitoring.statistics_sessions
    while len(sessions) >= 4:
        sessions.pop(next(iter(sessions)))
    token = uuid4().hex
    sessions[token] = dict(steps=steps, signature=stamp, ruleKey=key, summarize=summarize_page)
    return advance(core, dict(cursor=token))


def snapshot_signature(conn, end):
    from .history import signature

    ids = conn.execute(
        "SELECT evaluation_id FROM daily_current WHERE target_date<=? ORDER BY target_date,rule_key",
        (end.isoformat(),),
    )
    return end, signature(conn, end.isoformat()), daily._digest([r[0] for r in ids])


def check_snapshot(core, stamp):
    with core.storage.transaction(read_only=True) as conn:
        if snapshot_signature(conn, stamp[0]) != stamp:
            raise invalid("统计期间输入已变化，请重新查询")


def summary(session, result):
    session["samples"] = result.pop("samples")
    result["securities"] = [s["securityId"] for s in session["samples"]]
    session["events"] = {}
    for h, column in result["performance"].items():
        rows = column.pop("samples")
        session["events"][h] = {r["index"]: r for r in rows}
        column["valid"] = [r["index"] for r in rows if not r.get("excluded")]
        column["relativeIds"] = [r["index"] for r in rows if r.get("relative") is not None]
        column["excludedIds"] = [r["index"] for r in rows if r.get("excluded")]
    statistics_samples.register(session, result)


def advance(core, payload):
    sessions = core.monitoring.statistics_sessions
    token = payload["cursor"]
    if not isinstance(token, str):
        raise invalid("统计查询编号无效")
    session = sessions.get(token)
    if session and payload.get("ruleKey", session["ruleKey"]) != session["ruleKey"]:
        raise invalid("请选择原统计榜单")
    if payload.get("cancel"):
        sessions.pop(token, None)
        return dict(cancelled=True)
    if not session:
        raise invalid("统计快照已释放，请重新查询")
    if "steps" in session:
        deadline = monotonic() + 0.15
        try:
            check_snapshot(core, session["signature"])
            for _ in range(10):
                try:
                    progress = next(session["steps"])
                except StopIteration as end:
                    check_snapshot(core, session["signature"])
                    session.pop("steps")
                    session.pop("summarize")(session, end.value)
                    # 极长区间的索引本身也可能超过单帧，按字符分段传送同一份摘要。
                    session["text"] = json.dumps(end.value, ensure_ascii=False, separators=(",", ":"))
                    break
                if monotonic() >= deadline:
                    break
            if "steps" in session:
                return dict(cursor=token, progress=progress)
        except Exception:
            sessions.pop(token)
            raise
    if "proof" in payload:
        if session["ruleKey"] is None:
            from . import comparison_statistics

            return comparison_statistics.proof(core, session, payload)
        return statistics_samples.proof(core, session, payload["proof"])
    if "group" in payload:
        return statistics_samples.sample_page(session, payload)
    if "indices" in payload:
        indices = payload["indices"]
        samples = session.get("legacy", session["samples"])
        if (
            not isinstance(indices, list)
            or len(indices) > 50
            or any(type(i) is not int or not 0 <= i < len(samples) for i in indices)
        ):
            raise invalid("每次最多读取 50 个有效样本")
        if "legacy" in session:
            return dict(rows=[samples[i] for i in indices])
        events = session["events"].get(payload.get("horizon"), {})
        return dict(rows=[dict(**samples[i], event=events.get(i)) for i in indices])
    offset = payload.get("offset", 0)
    text = session.get("text", "")
    if type(offset) is not int or not 0 <= offset < len(text):
        raise invalid("统计摘要位置无效")
    end = offset + 160_000
    if end >= len(text):
        session.pop("text")
    return dict(cursor=token, chunk=text[offset:end], next=end if end < len(text) else None)

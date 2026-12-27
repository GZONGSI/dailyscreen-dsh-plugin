"""股日覆盖、同日重叠、规则转移及事件等权的后续表现。"""

from __future__ import annotations

import json
from time import monotonic
from uuid import uuid4

from collections import Counter, defaultdict
from datetime import date
from functools import lru_cache
from statistics import mean, median

from . import boards, builtin, daily
from .models import invalid, normalize_date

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


def performance(storage, days, events, horizons):
    periods = daily.suspensions(storage.connection)

    @lru_cache(None)
    def bars(sid):
        with storage.transaction(read_only=True) as conn:
            return daily.timeline(conn, sid, days, periods[sid])[0]

    result = {}
    for h in horizons:
        rows = []
        for pos, (i, (pool, signals, warning)) in enumerate(events.items()):
            yield dict(stage=f"{h} 日表现", done=pos, total=len(events))
            if i + h >= len(days):
                rows.extend(dict(index=idx, securityId=sid, excluded="未到期") for sid, idx in signals)
                continue
            outcomes = {
                sid: path_result(bars(sid)[i : i + h + 1])
                for sid, r in pool.items()
                if not r["scope"]["scopeGap"]
            }
            values = [o["returnPct"] for o in outcomes.values() if "returnPct" in o]
            benchmark = median(values) if values and not warning and len(outcomes) == len(pool) else None
            for sid, idx in signals:
                outcome = outcomes[sid]
                relative = (
                    outcome["returnPct"] - benchmark
                    if "returnPct" in outcome and benchmark is not None
                    else None
                )
                rows.append(
                    dict(
                        index=idx,
                        securityId=sid,
                        **outcome,
                        benchmark=benchmark,
                        relative=relative,
                        pool=len(pool),
                        available=len(values),
                    )
                )
        result[h] = summarize(rows)
    return result


def transition(key, item, params, next_item):
    if not next_item or next_item["matched"] is None:
        return "出范围或缺数据"
    if key == "volumeMove":
        if not next_item["matched"]:
            return "不再触发"
        return "同类" if boards.kind(key, item) == boards.kind(key, next_item) else "改变类型"
    if next_item["matched"]:
        return "持续"
    m = next_item["readings"]
    slope = not builtin.reached(m["slopePct"]["value"], params["slopePct"])
    noise = not builtin.reached(params["residualPct"], m["residualPct"]["value"])
    return "两项同时退出" if slope and noise else "斜率不足" if slope else "波动超限"


def repair_progress(m, goal, limit, following):
    if m["stage"]["value"] >= goal:
        return "已跳级达到", 0
    for elapsed, r in following:
        if m["age"]["value"] + elapsed > limit:
            return "超期", None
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
    if payload.get("start"):
        start = date.fromisoformat(normalize_date(payload["start"], "start"))
        if start < floor or start > days[-1]:
            raise invalid("请选择已覆盖的统计区间，或先补齐交易日历")
        days = [d for d in days if d >= start]
    else:
        period = payload.get("period", 20)
        if type(period) != int or period <= 0:
            raise invalid("交易日数须为正整数")
        days = days[-period:]
    version = payload.get("version")
    filters = payload.get("filters", {})
    if not isinstance(filters, dict) or not all(isinstance(v, str) for v in filters.values()):
        raise invalid("请核对筛选条件")
    frames = []
    for i, day in enumerate(days):
        # 其它榜仅参与同日重叠，不留其完整逐股测量值。
        frame = boards.frame(core.storage, day, now, version, selected=key)
        for peer, part in frame.items():
            for sid, row in part["rows"].items():
                if peer != key:
                    part["rows"][sid] = {"matched": row["matched"]}
                else:
                    row.pop("basis", None)
        frames.append(frame)
        yield dict(stage="每日截面", done=i + 1, total=len(days))
    ids = {sid for frame in frames if key in frame for sid in frame[key]["rows"]}
    names = core.catalog.names_for(sorted(ids))

    @lru_cache(None)
    def comparable(i, v):
        part = frames[i].get(key)
        if not part:
            return {}
        if part["version"] != v:
            part = boards.frame(core.storage, days[i], now, v, only=key)[key]
        return part["rows"]

    samples = []
    groups = defaultdict(lambda: defaultdict(list))
    daily_counts = []
    events = {}
    durations = defaultdict(list)
    signal_counts = Counter()
    warnings = []
    for i, (day, frame) in enumerate(zip(days, frames)):
        yield dict(stage="信号与转移", done=i, total=len(days))
        part = frame.get(key)
        label = day.isoformat()
        if part is None:
            daily_counts.append(dict(date=label, missing=True))
            continue
        if warning := part["coverage"].get("scopeWarning"):
            warnings.append(warning)
        hits = []
        matched = []
        assessed = []
        subjects = []
        parts = defaultdict(list)
        v = part["version"]
        params = part["params"]
        rule = params.get("plan", {}).get("ruleId", key)
        pool = part["rows"]
        for sid, item in pool.items():
            if not boards.matches_board_filters(item, key, filters, names):
                continue
            idx = len(samples)
            subjects.append(idx)
            kind = boards.kind(key, item)
            samples.append(
                dict(
                    date=label,
                    securityId=sid,
                    name=names.get(sid, sid),
                    version=v,
                    evaluationId=part.get("evaluationId"),
                    kind=kind,
                    reason=item["reason"],
                )
            )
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
                    if item["changed"] is not None:
                        groups["条件变化"]["新进入" if item["changed"] else "持续符合"].append(idx)
                elif item.get("priorMatch") is True:
                    groups["条件变化"]["退出"].append(idx)
            if not item["matched"]:
                continue
            matched.append(idx)
            m = item["readings"]
            if item["changed"] is None:
                groups["uncertain"]["信号未知"].append(idx)
            if rule == "steadyRise":
                streak = m["streak"]["value"]
                bucket = (
                    "1 日"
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
            if rule == "steadyRise" or (rule == "volumeMove" and item["changed"]):
                outcome = (
                    "未到次日"
                    if i + 1 == len(days)
                    else transition(rule, item, params, comparable(i + 1, v).get(sid))
                )
                groups["趋势次日" if rule == "steadyRise" else kind + "次日"][outcome].append(idx)
            if rule == "drawdownRepair" and item["changed"]:
                for origin, goal, title in (
                    (1, 2, "初步 → 接近或收复"),
                    (1, 3, "初步 → 收复"),
                    (2, 3, "接近 → 收复"),
                ):
                    if m["stage"]["value"] != origin:
                        continue
                    following = ((j - i, comparable(j, v).get(sid)) for j in range(i + 1, len(days)))
                    outcome, elapsed = repair_progress(m, goal, params["maxDays"], following)
                    groups[title][outcome].append(idx)
                    if elapsed is not None:
                        durations[title].append(dict(index=idx, days=elapsed))
        if hits:
            events[i] = (pool, hits, part["coverage"].get("scopeWarning"))
        daily_counts.append(
            dict(
                date=label,
                version=v,
                source=part.get("source", "actual"),
                subjects=subjects,
                assessed=assessed,
                matched=matched,
                changed=[idx for _, idx in hits],
                parts=parts,
            )
        )
    comparable.cache_clear()
    frames.clear()
    repeats = [idx for _, hits, _ in events.values() for sid, idx in hits if signal_counts[sid] > 1]
    return dict(
        start=days[0].isoformat(),
        end=days[-1].isoformat(),
        version=version,
        days=daily_counts,
        samples=samples,
        groups=groups,
        stocks=len(signal_counts),
        repeat=repeats,
        durations=durations,
        warnings=warnings,
        performance=(yield from performance(core.storage, days, events, horizons)),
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
    if "indices" in payload:
        indices = payload["indices"]
        samples = session["samples"]
        if not isinstance(indices, list) or len(indices) > 50 or any(
            type(i) is not int or not 0 <= i < len(samples) for i in indices
        ):
            raise invalid("每次最多读取 50 个有效样本")
        if "events" not in session:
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

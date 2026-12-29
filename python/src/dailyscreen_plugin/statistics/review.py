"""个人选股复盘。先冻结当时可见的成员和决定，再沿同一交易日历计算后续表现。"""

from __future__ import annotations

from bisect import bisect_left
from collections import defaultdict
from datetime import date, datetime, time, timedelta

from .. import protocol
from ..domain import DomainError, canonical_json, scoped_security_ids, sha256_text
from ..imports import store as imports
from ..market import store as market
from ..market.calendar import CLOSE_AT
from ..monitoring import board_statistics, daily
from ..timekit import BEIJING, utc_stamp
from . import store
from .models import invalid, normalize_choice, normalize_date, normalize_optional_id, page_bounds

HORIZONS = (5, 10, 20)
# 盘中决定可用当日收盘作起点。CLOSE_AT 是插件确认日线可用的时点。
SESSION_END = time(15)


def _as_of(value):
    try:
        if isinstance(value, str) and len(value) == 10:
            day = date.fromisoformat(value)
            if day.isoformat() == value:
                return datetime.combine(day, time.max, BEIJING)
        if isinstance(value, str) and value[10:11] == "T" and value[13:14] == ":":
            instant = datetime.fromisoformat(value)
            if instant.tzinfo:
                return instant.astimezone(BEIJING)
    except (ValueError, OverflowError):
        pass
    raise invalid("asOf 需要 YYYY-MM-DD 或带时区的 ISO 时刻，如 2026-09-01T14:30:00+08:00")


def _members(conn, batch_id, ids, until):
    """整批取原始来源，显式名单保留缺少记录者。只用截止时已发布的入选。"""
    info = {}
    if batch_id:
        batch = imports.get_batch(conn, batch_id)
        if not batch or batch["status"] != "published":
            raise DomainError(protocol.ERR_NOT_FOUND, "未找到已发布批次")
        selected = {r[0]: r[1] for r in conn.execute(
            "SELECT security_id, created_at FROM selection_sources WHERE batch_id=? AND created_at<=?",
            (batch_id, until),
        ) if ids is None or r[0] in ids}
        if not selected:
            raise DomainError(protocol.ERR_NOT_FOUND, "该批次在请求时点没有范围内的导入证券")
        info = {k: batch[k] for k in ("batchId", "name", "importDate", "receivedAt", "sourceDigest")}
        info.update(sourceKind=batch["kind"], batchTotal=batch["recognizedCount"])
    else:
        selected = dict.fromkeys(ids)
    params = (canonical_json(sorted(selected)), until)
    days = defaultdict(dict)
    for sid, day, stamp, count in conn.execute(
        """SELECT d.security_id, d.import_date, d.created_at, COUNT(s.batch_id) FROM daily_selections d
           LEFT JOIN selection_sources s ON s.security_id=d.security_id AND s.import_date=d.import_date
                                        AND s.created_at<=?2
           WHERE d.security_id IN (SELECT value FROM json_each(?1)) AND d.created_at<=?2
           GROUP BY d.security_id, d.import_date ORDER BY d.import_date""", params,
    ):
        days[sid][day] = (stamp, count)

    candidates = {row["security_id"]: row for row in conn.execute(
        """SELECT security_id, first_seen_at, last_action_at FROM candidates
           WHERE security_id IN (SELECT value FROM json_each(?)) AND first_seen_at<=?""", params,
    )}
    actions = defaultdict(list)
    for sid, stamp, action, before, state, request in conn.execute(
        """SELECT c.security_id, h.acted_at, h.action, h.from_state, h.to_state, h.request_id
           FROM candidate_history h JOIN candidates c ON c.candidate_id=h.candidate_id
           WHERE c.security_id IN (SELECT value FROM json_each(?)) AND h.acted_at<=?
           ORDER BY h.acted_at, h.id""", params,
    ):
        actions[sid].append(dict(state=state, before=before, action=action, actedAt=stamp, requestId=request))

    gap = store.legacy_observation_gap(conn)
    known = not gap or until >= gap
    groups = defaultdict(dict)
    if known:
        for sid, gid, name, event, stamp in conn.execute(
            """SELECT security_id, group_id, group_name, event, acted_at FROM observation_membership_events
               WHERE security_id IN (SELECT value FROM json_each(?)) AND acted_at<=? ORDER BY acted_at, id""",
            params,
        ):
            if event == "join":
                groups[sid][gid] = dict(groupId=gid, name=name, joinedAt=stamp)
            else:
                groups[sid].pop(gid, None)

    rows = []
    for sid in sorted(selected):
        sources = days[sid]
        day = info.get("importDate") or next(reversed(sources), None)
        first = next(iter(sources), None)
        onset, count = sources.get(day, (None, 0))
        stamp = selected[sid] or onset
        # 同日追加来源前做出的决定属于沿用。之后再次跨日入选的操作不归给这一次。
        following = min((s for d, (s, _) in sources.items() if d != day and s > stamp), default=None)
        events = actions[sid]
        last = events[-1] if events else None
        episode = [a for a in events if stamp and a["actedAt"] >= stamp
                   and (not following or a["actedAt"] < following) and a["action"] != "reopened"]
        decision = next((a for a in episode if a["state"] in ("observed", "dismissed")), None)
        candidate = candidates.get(sid)
        missing = not candidate or not stamp or (not last and candidate["last_action_at"]
                                                  and candidate["last_action_at"] <= until)
        state = "unknown" if missing else last["state"] if last else "pending"
        rows.append(dict(
            securityId=sid, selectedAt=stamp, selectedOn=day, firstSelectedOn=first, sourceCount=count,
            firstSelectedAt=min((s for s, _ in sources.values()), default=None),
            selection=("first" if day == first else "repeat") if day else "unknown",
            firstAction=episode[0] if episode else None, firstDecision=decision,
            classification=last, state=state, carried=bool(last and stamp and last["actedAt"] < stamp),
            nextSelectedAt=following,
            reopenedAt=[a["actedAt"] for a in events if stamp and a["actedAt"] >= stamp
                        and a["action"] == "reopened"],
            pendingSince=(last["actedAt"] if last else candidate["first_seen_at"]) if state == "pending" else None,
            historyGap="no-recorded-classification-by-as-of" if missing else None,
            groups=list(groups[sid].values()) if known else None,
        ))
    info.update(unknownClassification=sum(r["state"] == "unknown" for r in rows),
                unknownObservation=0 if known else len(rows), observationGap=gap)
    return info, rows


def _after_close(moment):
    return moment.date() + timedelta(days=int(moment.time() >= SESSION_END))


def _groups(row, group_by, basis):
    if group_by == "none":
        return []
    if group_by == "observation":
        if row["groups"] is None:
            return ["unknown"]
        return [g["groupId"] for g in row["groups"]] or ["ungrouped"]
    if group_by == "selection":
        return [row["selection"]]
    if basis == "firstDecision":
        return [row["firstDecision"]["state"] if row["firstDecision"] else "undecided"]
    state = row["state"]
    if row["carried"]:
        return [f"carried:{state}"]
    if row["nextSelectedAt"] and row["classification"] and row["classification"]["actedAt"] >= row["nextSelectedAt"]:
        return [f"reselected:{state}"]
    return [state]


def _summary(rows):
    windows = {}
    for h in HORIZONS:
        stats = board_statistics.summarize([dict(securityId=r["securityId"], **r["windows"][str(h)]) for r in rows])
        valid = stats["count"]
        windows[str(h)] = dict(
            raw=len(rows), valid=valid, excluded=stats["excluded"], positive=stats["positive"],
            positiveRatePct=100 * stats["positive"] / valid if valid else None,
            medianReturnPct=stats["median"], medianDrawdownPct=stats["medianDrawdown"],
            worstDrawdownPct=stats["worstDrawdown"],
        )
    return windows


def _performance(conn, rows, basis, group_by, cutoff, end, now):
    through = min(end, now.date() - timedelta(days=int(now.time() < CLOSE_AT)))
    start = cutoff.date() if basis == "signal" else _after_close(cutoff)
    if basis == "firstDecision":
        for row in rows:
            decision = row["firstDecision"]
            row["start"] = _after_close(_as_of(decision["actedAt"])) if decision else None
        start = min((r["start"] for r in rows if r["start"]), default=start)

    months = market.calendar_months(conn)
    days = [day for day in market.trade_dates(conn, start=start, end=through)
            if day.isoformat()[:7] in months]
    periods = daily.suspensions(conn)
    by_group = defaultdict(list)
    calendars = {}

    def calendar(first):
        # 只沿连续已知月份前进。后面缺日历不影响已经到期的短窗口。
        if first > through:
            return [], "未到期"
        month = first.replace(day=1)
        while month <= through and month.isoformat()[:7] in months:
            month = (month + timedelta(days=32)).replace(day=1)
        stop = bisect_left(days, month)
        dates = days[bisect_left(days, first):stop][:HORIZONS[-1] + 1]
        reason = "交易日历不足" if month <= through else "未到期"
        if basis == "signal" and (not dates or dates[0] != first):
            if first <= through and first.isoformat()[:7] in months:
                raise invalid("信号判定日必须是交易日")
            return [], reason
        return dates, reason

    for row in rows:
        first = row.pop("start", start)
        if first not in calendars:
            calendars[first] = calendar(first) if first else ([], "无本次留弃决定")
        dates, reason = calendars[first]
        bars, prices = [], None
        if dates:
            # 所有证券共用同一前复权锚点。仅列出所需交易日，末尾锚点不参与窗口计算。
            timeline = dates + ([days[-1]] if dates[-1] != days[-1] else [])
            bars, prices = daily.timeline(conn, row["securityId"], timeline, periods[row["securityId"]])
            # 监控试算的该标记表示曾有更早的价格，本次主动截取窗口，不能当作缺日历。
            prices.pop("calendarTruncated", None)
        row.update(day0=dates[0].isoformat() if dates else None, day0Price=bars[0].close if bars else None,
                   prices=prices, windows={}, groupKeys=_groups(row, group_by, basis))
        for h in HORIZONS:
            if len(dates) <= h:
                outcome = dict(excluded=reason)
            elif prices.get("adjustError"):
                outcome = dict(excluded="复权依据不足")
            else:
                outcome = board_statistics.path_result(bars[:h + 1])
                outcome["endDate"] = dates[h].isoformat()
            row["windows"][str(h)] = outcome
        for key in row["groupKeys"]:
            by_group[key].append(row)
    labels = {}
    if group_by == "observation":
        # 名称取自入组记录。组后来可能改名或删除，仍按稳定的组 ID 分组。
        for g in sorted((g for row in rows for g in row["groups"] or []), key=lambda g: g["joinedAt"]):
            labels[g["groupId"]] = g["name"]
    return dict(
        basis=basis, groupBy=group_by, groupNames=labels, end=end.isoformat(), through=through.isoformat(),
        day0=rows[0]["day0"] if basis != "firstDecision" else None,
        adjust="qfq", anchorDate=days[-1].isoformat() if days else None,
        overall=_summary(rows), groups={key: _summary(items) for key, items in sorted(by_group.items())},
    )


def read(core, payload, *, performance):
    ids = scoped_security_ids(payload)
    batch_id = normalize_optional_id(payload.get("batchId"), "batchId")
    if not performance and not batch_id:
        raise invalid("请选择批次 batchId")
    if not ids and (ids is not None or not batch_id or payload.get("research") is not True):
        raise invalid("请指定已发布的完整批次或非空证券清单")
    as_of = payload.get("asOf")
    cutoff = _as_of(as_of)
    offset, limit = page_bounds(payload, default=20, maximum=100)
    snapshot = payload.get("snapshot")
    if performance and offset and not snapshot:
        raise invalid("请携带首页 snapshot 继续读取表现")
    basis = normalize_choice(payload.get("basis", "cutoff"), ("cutoff", "firstDecision", "signal"), "basis")
    group_by = normalize_choice(payload.get("groupBy", "none" if basis == "signal" else "classification"),
                                ("classification", "selection", "observation", "none"), "groupBy")
    if basis == "signal" and (batch_id or group_by != "none" or len(as_of) != 10):
        raise invalid("信号只接受已核实的固定清单与判定日，不使用批次或日末分组")
    if basis == "firstDecision" and group_by == "observation":
        raise invalid("首次留弃不能按后来的观察关系分组，请用共同截止 cutoff")
    with core.storage.transaction(read_only=True) as conn:
        if basis == "signal":
            info, rows = {}, [dict(securityId=sid) for sid in sorted(ids)]
        else:
            info, rows = _members(conn, batch_id, ids, utc_stamp(cutoff))
        names = core.catalog.names_for([r["securityId"] for r in rows])
        for row in rows:
            row["name"] = names.get(row["securityId"], "")
        info.update(asOf=as_of, timeZone="Asia/Shanghai", total=len(rows),
                    scope=dict(kind="batch" if ids is None else "intersection" if batch_id else "list"))
        if performance:
            end = date.fromisoformat(normalize_date(payload.get("end"), "end"))
            now = core._clock().astimezone(BEIJING)
            if end < cutoff.date() or cutoff.date() > now.date():
                raise invalid("请使用不晚于今天和行情截止日 end 的 asOf")
            info.update(_performance(conn, rows, basis, group_by, cutoff, end, now))
    stamp = sha256_text(canonical_json([info, rows]))
    if snapshot is not None and snapshot != stamp:
        raise DomainError(protocol.ERR_STATE_CONFLICT, "复盘依据或范围已变化，请从首页重新读取")
    if performance and payload.get("brief") is True:
        return dict(**info, snapshot=stamp, detailAvailable=bool(rows))
    return dict(**info, snapshot=stamp, offset=offset, limit=limit,
                nextOffset=offset + limit if offset + limit < len(rows) else None,
                items=rows[offset:offset + limit])

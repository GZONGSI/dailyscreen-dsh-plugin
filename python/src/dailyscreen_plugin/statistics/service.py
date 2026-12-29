"""业务统计的只读查询（工单 04）。

三类统计共用同一日期范围与日/周/月分桶，每条查询在一个只读快照里完成：

- **导入**：成功发布批次、去重证券、按日去重导入、首次/跨日再次导入、区间内多日导入、
  来源行与批次内重复行；同日多来源保留来源批次可回溯。
- **归类**：按操作发生日统计成功动作与涉及证券（含周末），并回放各周期实际截止日
  的候选状态分布；「入队」取候选首次入队日，「重新入队」取处理记录里的 reopened。
- **观察组**：按关系加入/移出事件回放各周期期末成员与全体去重证券数，区分跨组移动
  与观察范围净变化；删除组保留当时组名与移出事件。

数据只来自已保存的业务记录与操作回执；早于覆盖起点的期末状态返回 `null`（未知），
界面据此说明历史缺口。图表、汇总与明细都用本模块计算出的同一条件。
"""

from __future__ import annotations

import sqlite3
from datetime import date, datetime, time, timedelta
from typing import Any, Callable

from ..classification.models import (
    CLEARED_STATE,
    DISMISSED_STATE,
    LATER_STATE,
    OBSERVED_STATE,
    PENDING_STATE,
    SKIPPED_STATE,
)
from ..domain import canonical_json, scoped_security_ids
from ..securities import SecurityCatalog
from ..storage import Storage
from ..timekit import BEIJING, utc_stamp
from . import store
from .models import (
    CLASSIFICATION_ACTIONS,
    CLASSIFICATION_KINDS,
    IMPORT_METRICS,
    MAX_GROUPS,
    MAX_OBSERVATION_GROUP_ROWS,
    OBSERVATION_KINDS,
    READ_BUSINESS,
    READ_CLASSIFICATION_ITEMS,
    READ_IMPORT_ITEMS,
    READ_OBSERVATION_ITEMS,
    READ_SECURITY_HISTORY,
    STATE_KEYS_WITH_OTHER,
    beijing_date,
    build_periods,
    invalid,
    normalize_choice,
    normalize_date,
    normalize_granularity,
    normalize_optional_id,
    normalize_range,
    page_bounds,
)

__all__ = [
    "READ_BUSINESS",
    "READ_CLASSIFICATION_ITEMS",
    "READ_IMPORT_ITEMS",
    "READ_OBSERVATION_ITEMS",
    "READ_SECURITY_HISTORY",
    "StatisticsService",
]

#: `candidate_history.action` 到统计动作名的映射；未列出的状态迁移归入 other。
_ACTION_BY_HISTORY = {
    "later": "later",
    "dismissed": "dismissed",
    "reclassified": "reclassified",
    "observed": "observed",
    "skipped": "skipped",
    "left_groups": "left_groups",
    "reopened": "reopened",
    "cleared": "cleared",
}

_STATE_KEYS = {
    PENDING_STATE: "pending",
    LATER_STATE: "later",
    DISMISSED_STATE: "dismissed",
    CLEARED_STATE: "cleared",
    OBSERVED_STATE: "observed",
    SKIPPED_STATE: "skipped",
}


#: 归类图表把这几类动作合并成「其他动作」；点该柱必须打开同一组动作，而不是全部动作。
_OTHER_ACTION_KEYS = ("reclassified", "skipped", "left_groups", "other")


def _scope_items(conn, items, payload, *, batches=False):
    """按会话实际授权范围过滤后再计数、分页。批次的原始计数仍指整批。"""
    ids = scoped_security_ids(payload or {})
    if ids is None:
        return items
    if not batches:
        return [item for item in items if item.get("securityId") in ids]
    counts = dict(conn.execute(
        """SELECT batch_id, COUNT(*) FROM selection_sources
           WHERE security_id IN (SELECT value FROM json_each(?)) GROUP BY batch_id""",
        (canonical_json(sorted(ids)),),
    ))
    return [dict(item, scopeCount=counts[item["batchId"]]) for item in items if item["batchId"] in counts]


def _empty_states() -> dict[str, int]:
    return {key: 0 for key in STATE_KEYS_WITH_OTHER}


def _empty_actions() -> dict[str, int]:
    return {key: 0 for key in (*CLASSIFICATION_ACTIONS, "other")}


def _split_security(security_id: str) -> tuple[str, str]:
    code, _, exchange = security_id.partition(".")
    return code, exchange


def _day_before(day: str) -> str:
    return (date.fromisoformat(day) - timedelta(days=1)).isoformat()


def _utc_bound_after(day: str) -> str:
    """北京日期 `day` 结束后的 UTC 上界（开区间），用于 `< bound` 比较。"""
    moment = datetime.combine(
        date.fromisoformat(day) + timedelta(days=1), time(0, 0), tzinfo=BEIJING
    )
    return utc_stamp(moment)


def _utc_day_start(day: str) -> str:
    """北京日期 `day` 00:00 的 UTC 时间戳；与迁移写入的缺口时刻同形可直接比较。"""
    return _utc_bound_after(_day_before(day))


def _observation_activity_known(start: str, gap_stamp: str | None) -> bool:
    return gap_stamp is None or _utc_day_start(start) >= gap_stamp


def _observation_start(
    dated: list[tuple[str | None, dict[str, Any]]], gap_stamp: str | None
) -> str | None:
    return beijing_date(gap_stamp) or min((day for day, _ in dated if day is not None), default=None)


def _period_index(periods: list[dict[str, Any]], day: str | None) -> int | None:
    if day is None:
        return None
    for period in periods:
        if period["start"] <= day <= period["end"]:
            return int(period["index"])
    return None


def _dated_events(events: list[dict[str, Any]]) -> list[tuple[str | None, dict[str, Any]]]:
    """事件只保留「北京日期 + 内容」；回放按日期比较，时间戳无需反复解析。"""
    return [(beijing_date(entry["actedAt"]), entry) for entry in events]


def _replay_relations(
    dated: list[tuple[str | None, dict[str, Any]]], day: str
) -> dict[tuple[str, str], str]:
    """回放到 `day` 当日结束时的关系：`(组, 证券)` → 加入时刻。

    `acted_at` 为空的旧关系起点未知，按「始终在组内」处理（返回空串）；
    移出事件直接移除关系。统计的期末成员、跨组移动与观察明细共用这一份回放，
    避免不同入口对「什么时候算在组内」给出不同答案。
    """
    state: dict[tuple[str, str], str] = {}
    for entry_day, entry in dated:
        if entry_day is not None and entry_day > day:
            continue
        key = (entry["groupId"], entry["securityId"])
        if entry["event"] == "join":
            state[key] = entry["actedAt"] or ""
        else:
            state.pop(key, None)
    return state


def _grouped_from_active(active: dict[tuple[str, str], str]) -> dict[str, set[str]]:
    grouped: dict[str, set[str]] = {}
    for group_id, security_id in active:
        grouped.setdefault(security_id, set()).add(group_id)
    return grouped


def _group_name_snapshots(
    events: list[dict[str, Any]], current: dict[str, str]
) -> dict[str, str]:
    """组名快照：事件按写入顺序覆盖旧名，当前组名最后覆盖。"""
    names: dict[str, str] = {}
    for entry in events:
        if entry["groupName"]:
            names[entry["groupId"]] = entry["groupName"]
    names.update(current)
    return names


def _operation_groups(
    in_range: list[tuple[str, dict[str, Any]]]
) -> list[list[tuple[str, dict[str, Any]]]]:
    """把范围内事件按「同一次操作 + 同一证券」分组，保留首次出现顺序。

    `request_id` 为空的历史事件无法归组，各自作为一次操作；正常操作的一条命令
    对同一证券加入/移出多个组时共用一个 `request_id`，必须整体应用后再比较组集合。
    """
    operations: dict[tuple[str, str], list[tuple[str, dict[str, Any]]]] = {}
    for day, entry in in_range:
        request_id = str(entry.get("requestId") or "")
        key = (request_id, entry["securityId"]) if request_id else ("", f"{id(entry)}")
        operations.setdefault(key, []).append((day, entry))
    return list(operations.values())


def _moved_in_range(
    events: list[dict[str, Any]], start: str, end: str
) -> list[dict[str, Any]]:
    """范围内发生了跨组移动的证券：期初与期末都在观察范围但组集合不同。

    期初取范围开始前一天的组集合；范围内才第一次加入的证券，以**整次操作完成后**
    的组集合作为基准：同一请求首次同时加入 A、B 只是扩大观察范围，不是换组。
    只统计期末仍在观察范围的证券；移出观察范围属于净变化，不混进跨组移动。
    """
    dated = _dated_events(events)
    before = _grouped_from_active(_replay_relations(dated, _day_before(start)))
    in_range = [
        (day, entry)
        for day, entry in dated
        if day is not None and start <= day <= end
    ]
    running: dict[str, set[str]] = {security_id: set(groups) for security_id, groups in before.items()}
    first_formed: dict[str, set[str]] = {}
    changed_at: dict[str, str] = {}
    for operation in _operation_groups(in_range):
        security_id = operation[0][1]["securityId"]
        previous_groups = running.get(security_id, set())
        groups = set(previous_groups)
        for _, entry in operation:
            if entry["event"] == "join":
                groups.add(entry["groupId"])
            else:
                groups.discard(entry["groupId"])
        if groups:
            running[security_id] = groups
        else:
            running.pop(security_id, None)
        if security_id not in before and security_id not in first_formed and groups:
            first_formed[security_id] = set(groups)
        base = before.get(security_id) if security_id in before else first_formed.get(security_id)
        if base is not None and groups != previous_groups:
            changed_at[security_id] = operation[-1][0]
    moved = []
    for security_id, final_groups in running.items():
        base = before.get(security_id) if security_id in before else first_formed.get(security_id)
        if base is not None and base != final_groups:
            moved.append(
                {
                    "securityId": security_id,
                    "fromGroups": base,
                    "toGroups": final_groups,
                    "changedAt": changed_at.get(security_id, start),
                }
            )
    return moved


class StatisticsService:
    """业务统计的只读入口；构造时复用同一个 Storage、证券名单与时钟。"""

    def __init__(
        self,
        storage: Storage,
        catalog: SecurityCatalog,
        clock: Callable[[], datetime],
    ) -> None:
        self._storage = storage
        self._catalog = catalog
        self._clock = clock

    def read_security_history(self, payload: dict | None = None) -> dict[str, Any]:
        data = payload or {}
        sid = normalize_optional_id(data.get("securityId"), "securityId")
        if not sid:
            raise invalid("请选择证券")
        end = normalize_date(data.get("end"), "截止日")
        ids = scoped_security_ids(data)
        if ids is not None and sid not in ids:
            raise invalid("证券不在指定范围内")
        offset,limit = page_bounds(data)
        with self._storage.transaction(read_only=True) as conn:
            events = list(store.security_events(conn, sid, end, _utc_bound_after(end)))
            first = conn.execute("SELECT first_seen_at FROM candidates WHERE security_id=?", (sid,)).fetchone()
            gap = store.legacy_observation_gap(conn)
        for event in events:
            event.setdefault("day", beijing_date(event["at"]))
            if event["kind"] == "classification":
                event["action"] = _ACTION_BY_HISTORY.get(event["action"], "other")
                for key in ("before","after"):
                    if event[key] is not None:
                        event[key] = _STATE_KEYS.get(event[key], "other")
        events.sort(key=lambda e: (e["day"] or "", e["at"] or "", e["kind"], e["id"]), reverse=True)
        return dict(securityId=sid,end=end,total=len(events),offset=offset,limit=limit,
                    classificationFrom=beijing_date(first[0]) if first else None,
                    observationGap=beijing_date(gap) if gap else None,
                    items=events[offset:offset+limit])

    # --- 汇总 ---

    def read_business(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        start, end = normalize_range(payload)
        granularity = normalize_granularity((payload or {}).get("granularity", "day"))
        group_id = normalize_optional_id((payload or {}).get("groupId"), "groupId")
        periods = build_periods(start, end, granularity)
        with self._storage.transaction(read_only=True) as conn:
            imports = self._import_view(conn, start, end, periods)
            classification = self._classification_view(conn, start, end, periods)
            observation = self._observation_view(conn, start, end, periods, group_id)
        return {
            "range": {"start": start, "end": end},
            "granularity": granularity,
            "groupId": group_id,
            "periods": periods,
            "generatedAt": utc_stamp(self._clock()),
            "import": imports,
            "classification": classification,
            "observation": observation,
            "nextStep": (
                "切换日、周、月对照活动量与期末状态；点统计数字或图表项查看构成它的"
                "批次、证券与业务动作。"
            ),
        }

    # --- 导入 ---

    def _import_view(
        self, conn: sqlite3.Connection, start: str, end: str, periods: list[dict[str, Any]]
    ) -> dict[str, Any]:
        batches = store.published_batches(conn, start, end)
        duplicates = store.batch_duplicate_counts(conn, start, end)
        daily = store.selection_daily_counts(conn, start, end)
        sources = store.source_daily_counts(conn, start, end)
        multi_source = store.same_day_multi_source_counts(conn, start, end)
        first_on = store.first_selections(conn)
        selection_days = store.selection_day_counts(conn, start, end)
        selection_rows = store.selection_rows(conn, start, end)

        series = [
            {
                "periodKey": period["key"],
                "batches": 0,
                "securities": 0,
                "selections": 0,
                "firstSelections": 0,
                "repeatSelections": 0,
                "sameDayMultiSource": 0,
                "sources": 0,
                "duplicateRows": 0,
            }
            for period in periods
        ]
        seen_securities: list[set[str]] = [set() for _ in periods]
        totals = {
            "batches": 0,
            "selections": 0,
            "firstSelections": 0,
            "repeatSelections": 0,
            "sameDayMultiSource": 0,
            "sources": 0,
            "duplicateRows": 0,
        }
        for batch in batches:
            index = _period_index(periods, batch["importDate"])
            if index is None:
                continue
            series[index]["batches"] += 1
            totals["batches"] += 1
            rows = duplicates.get(batch["batchId"], {}).get("count", 0)
            series[index]["duplicateRows"] += rows
            totals["duplicateRows"] += rows
        for entry in daily:
            index = _period_index(periods, entry["importDate"])
            if index is None:
                continue
            series[index]["selections"] += entry["selections"]
            totals["selections"] += entry["selections"]
        for row in selection_rows:
            index = _period_index(periods, row["importDate"])
            if index is None:
                continue
            seen_securities[index].add(row["securityId"])
            first = first_on.get(row["securityId"])
            if first == row["importDate"]:
                series[index]["firstSelections"] += 1
                totals["firstSelections"] += 1
            elif first is not None and first < row["importDate"]:
                series[index]["repeatSelections"] += 1
                totals["repeatSelections"] += 1
        for day, count in sources.items():
            index = _period_index(periods, day)
            if index is None:
                continue
            series[index]["sources"] += count
            totals["sources"] += count
        for day, count in multi_source.items():
            index = _period_index(periods, day)
            if index is None:
                continue
            series[index]["sameDayMultiSource"] += count
            totals["sameDayMultiSource"] += count

        for index in range(len(series)):
            series[index]["securities"] = len(seen_securities[index])
        coverage = self._import_coverage(conn)
        totals["securities"] = len(selection_days)
        totals["multiSelections"] = sum(1 for days in selection_days.values() if days >= 2)
        return {
            "totals": totals,
            "series": series,
            "coverage": coverage,
        }

    def _import_coverage(self, conn: sqlite3.Connection) -> dict[str, Any]:
        row = conn.execute(
            "SELECT MIN(import_date) AS first, MAX(import_date) AS last FROM import_batches"
        ).fetchone()
        first = row["first"] if row is not None else None
        last = row["last"] if row is not None else None
        if first is None:
            return {
                "start": None,
                "end": None,
                "complete": True,
                "note": "还没有导入批次；导入统计从第一次成功发布开始。",
            }
        return {
            "start": first,
            "end": last,
            "complete": True,
            "note": f"依据已保存的导入批次与按日去重导入；记录覆盖 {first} 至 {last}。",
        }

    # --- 归类 ---

    def _effective_first_days(
        self, candidates: list[dict[str, Any]]
    ) -> dict[str, str | None]:
        """候选实际进入待归类池的北京日期：取候选创建（发布）时刻。

        导入日可能早于发布：问财链接次日补录时，导入业务日仍是受理日，但候选直到
        补录发布才真正入队。统计与明细按候选实际入队日归属，不把它提前到受理日；
        跨午夜发布时也同样落在实际发布的日历日。候选创建时刻缺失的旧记录返回
        `None`，不计入任何周期。
        """
        return {
            candidate["candidateId"]: beijing_date(candidate["firstSeenAt"])
            for candidate in candidates
        }

    def _classification_view(
        self, conn: sqlite3.Connection, start: str, end: str, periods: list[dict[str, Any]]
    ) -> dict[str, Any]:
        candidates = store.candidates(conn)
        history = store.candidate_history(conn, _utc_bound_after(end))
        by_candidate: dict[str, list[dict[str, Any]]] = {}
        for entry in history:
            day = beijing_date(entry["actedAt"])
            entry["day"] = day
            if day is not None:
                by_candidate.setdefault(entry["candidateId"], []).append(entry)
        first_seen = self._effective_first_days(candidates)
        evidence_days = [day for day in first_seen.values() if day is not None]
        evidence_days.extend(
            day for entry in history if (day := beijing_date(entry["actedAt"])) is not None
        )
        earliest_import = conn.execute(
            "SELECT MIN(import_date) AS first FROM import_batches"
        ).fetchone()["first"]
        if earliest_import is not None:
            # 第一次导入受理之前不可能有候选：受理日当天队列为空是已知的 0，
            # 次日补录也不会把候选提前到受理日。
            evidence_days.append(str(earliest_import))
        coverage_start = min(evidence_days) if evidence_days else None
        coverage_end = max(evidence_days) if evidence_days else None

        series = [
            {
                "periodKey": period["key"],
                "actions": 0,
                "securities": 0,
                "byAction": _empty_actions(),
                "enqueued": 0,
                "states": None,
                "stateTotal": None,
            }
            for period in periods
        ]
        seen_by_bucket: list[set[str]] = [set() for _ in periods]
        totals = {
            "actions": 0,
            "securities": 0,
            "byAction": _empty_actions(),
            "enqueued": 0,
        }
        for candidate_id, day in first_seen.items():
            if day is None:
                continue
            index = _period_index(periods, day)
            if index is None:
                continue
            series[index]["enqueued"] += 1
            totals["enqueued"] += 1
        for entry in history:
            day = entry["day"]
            index = _period_index(periods, day)
            if index is None:
                continue
            action = _ACTION_BY_HISTORY.get(str(entry["action"]), "other")
            series[index]["actions"] += 1
            series[index]["byAction"][action] += 1
            seen_by_bucket[index].add(str(entry["candidateId"]))
            totals["actions"] += 1
            totals["byAction"][action] += 1

        end_states, end_total = self._states_at(candidates, by_candidate, end, first_seen)
        if coverage_start is not None and end < coverage_start:
            end_states, end_total = None, None
        for index, period in enumerate(periods):
            states, state_total = self._states_at(
                candidates, by_candidate, period["end"], first_seen
            )
            if coverage_start is not None and period["end"] < coverage_start:
                states, state_total = None, None
            series[index]["states"] = states
            series[index]["stateTotal"] = state_total
            series[index]["securities"] = len(seen_by_bucket[index])
        totals["securities"] = len(
            {
                str(entry["candidateId"])
                for entry in history
                if _period_index(periods, entry["day"]) is not None
            }
        )
        totals["states"] = end_states
        totals["stateTotal"] = end_total

        if coverage_start is None:
            complete = True
            note = "还没有候选记录；期末状态为 0。"
        elif coverage_start > start:
            complete = False
            note = f"候选与处理记录从 {coverage_start} 起；更早周期的期末状态未知。"
        else:
            complete = True
            note = f"依据候选首次入队与处理记录回放期末状态；记录覆盖 {coverage_start} 至 {coverage_end}。"
        return {
            "totals": totals,
            "series": series,
            "coverage": {
                "start": coverage_start,
                "end": coverage_end,
                "complete": complete,
                "note": note,
            },
        }

    @staticmethod
    def _states_at(
        candidates: list[dict[str, Any]],
        by_candidate: dict[str, list[dict[str, Any]]],
        day: str,
        first_days: dict[str, str | None],
    ) -> tuple[dict[str, int], int]:
        """回放到 `day` 当日结束时的候选状态分布；早于候选首次入队的不计入。"""
        states = _empty_states()
        total = 0
        for candidate in candidates:
            first_seen = first_days.get(candidate["candidateId"])
            if first_seen is None or first_seen > day:
                continue
            # 候选创建时一律是待归类；之后的状态按处理记录逐条回放。
            state = PENDING_STATE
            for entry in by_candidate.get(candidate["candidateId"], []):
                if entry["day"] is None or entry["day"] > day:
                    continue
                state = str(entry["toState"])
            states[_STATE_KEYS.get(state, "other")] += 1
            total += 1
        return states, total

    # --- 观察组 ---

    def _observation_view(
        self,
        conn: sqlite3.Connection,
        start: str,
        end: str,
        periods: list[dict[str, Any]],
        group_id: str | None,
    ) -> dict[str, Any]:
        events = store.membership_events(conn)
        current = store.current_groups(conn)
        if group_id is not None:
            events = [entry for entry in events if entry["groupId"] == group_id]
        group_names = _group_name_snapshots(
            events,
            {
                current_id: name
                for current_id, name in current.items()
                if group_id is None or current_id == group_id
            },
        )
        group_order = [
            current_id for current_id in current if group_id is None or current_id == group_id
        ]
        group_order.extend(sorted(gid for gid in group_names if gid not in group_order))
        truncated = len(group_order) > MAX_GROUPS
        group_order = group_order[:MAX_GROUPS]
        # 分桶逐组带行会乘上周期数；超过帧预算时只在汇总保留组行，避免响应撑爆协议帧。
        group_rows_omitted = len(group_order) * len(periods) > MAX_OBSERVATION_GROUP_ROWS

        dated = _dated_events(events)
        known_days = [day for day, _ in dated if day is not None]
        gap_stamp = store.legacy_observation_gap(conn)
        gap_day = beijing_date(gap_stamp)
        coverage_end = max(known_days) if known_days else None
        coverage_start = _observation_start(dated, gap_stamp)

        def is_unknown(day: str) -> bool:
            return gap_day is not None and day < gap_day

        series: list[dict[str, Any]] = []
        group_totals: dict[str, dict[str, Any]] = {
            current_id: {
                "groupId": current_id,
                "name": group_names.get(current_id, current_id),
                "deleted": current_id not in current,
                "joins": 0,
                "leaves": 0,
                "net": 0,
                "endMembers": None,
            }
            for current_id in group_order
        }
        for period in periods:
            joins = 0
            leaves = 0
            bucket: dict[str, dict[str, int]] = {
                current_id: {"joins": 0, "leaves": 0} for current_id in group_order
            }
            for entry_day, entry in dated:
                if entry_day is None or not (period["start"] <= entry_day <= period["end"]):
                    continue
                if entry["reason"] == "legacy":
                    continue
                group = entry["groupId"]
                if entry["event"] == "join":
                    joins += 1
                    if group in bucket:
                        bucket[group]["joins"] += 1
                elif entry["event"] == "leave":
                    leaves += 1
                    if group in bucket:
                        bucket[group]["leaves"] += 1
            end_active = _replay_relations(dated, period["end"])
            start_active = _replay_relations(dated, _day_before(period["start"]))
            end_grouped = _grouped_from_active(end_active)
            start_grouped = _grouped_from_active(start_active)
            end_known = not is_unknown(period["end"])
            start_known = not is_unknown(_day_before(period["start"]))
            flows_known = _observation_activity_known(period["start"], gap_stamp)
            moved = 0
            if group_id is None and flows_known:
                moved = len(_moved_in_range(events, period["start"], period["end"]))
            member_rows = []
            for entry_group in group_order:
                counts = bucket[entry_group]
                row = group_totals[entry_group]
                row["joins"] += counts["joins"]
                row["leaves"] += counts["leaves"]
                row["net"] = row["joins"] - row["leaves"]
                if group_rows_omitted:
                    continue
                end_members = sum(
                    1 for active_group, _ in end_active if active_group == entry_group
                )
                member_rows.append(
                    {
                        "groupId": entry_group,
                        "name": group_names.get(entry_group, entry_group),
                        "deleted": entry_group not in current,
                        "joins": counts["joins"] if flows_known else None,
                        "leaves": counts["leaves"] if flows_known else None,
                        "net": counts["joins"] - counts["leaves"] if flows_known else None,
                        "endMembers": end_members if end_known else None,
                    }
                )
            series.append(
                {
                    "periodKey": period["key"],
                    "joins": joins if flows_known else None,
                    "leaves": leaves if flows_known else None,
                    "net": joins - leaves if flows_known else None,
                    "endMembers": len(end_active) if end_known else None,
                    "endSecurities": len(end_grouped) if end_known else None,
                    "startSecurities": len(start_grouped) if start_known else None,
                    "netSecurities": (
                        len(end_grouped) - len(start_grouped)
                        if start_known and end_known
                        else None
                    ),
                    "movedSecurities": (
                        (0 if not end_known else moved) if flows_known else None
                    ),
                    "groups": member_rows,
                }
            )

        end_active = _replay_relations(dated, end)
        start_active = _replay_relations(dated, _day_before(start))
        end_grouped = _grouped_from_active(end_active)
        start_grouped = _grouped_from_active(start_active)
        end_known = not is_unknown(end)
        start_known = not is_unknown(_day_before(start))
        flows_known = _observation_activity_known(start, gap_stamp)
        for row in group_totals.values():
            row["endMembers"] = (
                None
                if not end_known
                else sum(1 for active_group, _ in end_active if active_group == row["groupId"])
            )
            if not flows_known:
                row["joins"] = None
                row["leaves"] = None
                row["net"] = None
        moved_total = 0
        if group_id is None and flows_known:
            moved_total = len(_moved_in_range(events, start, end))
        totals_joins = sum(entry["joins"] or 0 for entry in series)
        totals_leaves = sum(entry["leaves"] or 0 for entry in series)

        if gap_day is not None:
            if coverage_end is not None:
                coverage_end = max(coverage_end, gap_day)
            complete = flows_known
            note = (
                f"观察关系事件从升级时刻 {gap_day} 起完整记录；"
                + (
                    "范围内加入、移出与期末成员均可核对。"
                    if complete
                    else "更早周期的加入/移出与期末成员未知。"
                )
            )
        elif coverage_start is None:
            complete = True
            note = "该范围还没有观察关系记录。"
        else:
            complete = True
            note = (
                "依据观察关系加入/移出事件回放期末成员；"
                f"首末关系事件为 {coverage_start} 至 {coverage_end}。"
            )
        return {
            "totals": {
                "joins": totals_joins if flows_known else None,
                "leaves": totals_leaves if flows_known else None,
                "net": totals_joins - totals_leaves if flows_known else None,
                "endMembers": len(end_active) if end_known else None,
                "endSecurities": len(end_grouped) if end_known else None,
                "startSecurities": len(start_grouped) if start_known else None,
                "netSecurities": (
                    len(end_grouped) - len(start_grouped)
                    if start_known and end_known
                    else None
                ),
                "movedSecurities": moved_total if flows_known else None,
                "groups": list(group_totals.values()),
            },
            "series": series,
            "coverage": {
                "start": coverage_start,
                "end": coverage_end,
                "complete": complete,
                "note": note,
            },
            "groupsTruncated": truncated,
            "groupsSeriesOmitted": group_rows_omitted,
        }

    # --- 明细：导入 ---

    def read_import_items(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        start, end = normalize_range(payload)
        metric = normalize_choice((payload or {}).get("metric"), IMPORT_METRICS, "metric")
        offset, limit = page_bounds(payload)
        with self._storage.transaction(read_only=True) as conn:
            items = self._import_items(conn, start, end, metric)
            items = _scope_items(conn, items, payload, batches=metric == "batches")
        return {
            "metric": metric,
            "range": {"start": start, "end": end},
            "items": items[offset : offset + limit],
            "total": len(items),
            "offset": offset,
            "limit": limit,
            "nextStep": "明细与汇总使用同一日期范围与分桶口径；可从这里打开批次或证券。",
        }

    def _import_items(
        self, conn: sqlite3.Connection, start: str, end: str, metric: str
    ) -> list[dict[str, Any]]:
        if metric == "batches":
            duplicates = store.batch_duplicate_counts(conn, start, end)
            return [
                {
                    "kind": "batch",
                    **batch,
                    "duplicateRows": duplicates.get(batch["batchId"], {}).get("count", 0),
                }
                for batch in store.published_batches(conn, start, end)
            ]
        if metric == "duplicates":
            rows = store.duplicate_stock_rows(conn, start, end)
            names = self._names([row["securityId"] for row in rows if row["securityId"]])
            items = []
            for row in rows:
                code, _ = _split_security(row["securityId"] or f"{row['code']}.?")
                items.append(
                    {
                        "kind": "duplicate",
                        **row,
                        "code": code,
                        "name": names.get(row["securityId"] or "", ""),
                    }
                )
            return items
        if metric == "sources":
            sources = store.sources_by_selection(conn, start, end)
            names = self._names([security_id for security_id, _ in sources])
            items = []
            for security_id, day in sorted(
                sources.keys(), key=lambda key: (key[1], key[0])
            ):
                entries = sources[(security_id, day)]
                code, _ = _split_security(security_id)
                for entry in entries:
                    items.append(
                        {
                            "kind": "source",
                            "importDate": day,
                            "securityId": security_id,
                            "code": code,
                            "name": names.get(security_id, ""),
                            "batchId": entry["batchId"],
                            "sourceName": entry["sourceName"],
                        }
                    )
            return items
        if metric == "multi-selections":
            selection_days = store.selection_day_counts(conn, start, end)
            picked = {sid for sid, days in selection_days.items() if days >= 2}
            if not picked:
                return []
            first_on = store.first_selections(conn)
            sources = store.sources_by_selection(conn, start, end)
            rows = store.selection_rows(conn, start, end)
            dates: dict[str, set[str]] = {}
            source_counts: dict[str, int] = {}
            for row in rows:
                security_id = row["securityId"]
                if security_id not in picked:
                    continue
                dates.setdefault(security_id, set()).add(row["importDate"])
                source_counts[security_id] = source_counts.get(security_id, 0) + len(
                    sources.get((security_id, row["importDate"]), [])
                )
            names = self._names(list(picked))
            items = []
            for security_id in sorted(picked):
                code, _ = _split_security(security_id)
                items.append(
                    {
                        "kind": "security",
                        "securityId": security_id,
                        "code": code,
                        "name": names.get(security_id, ""),
                        "dates": sorted(dates.get(security_id, set())),
                        "selectionCount": len(dates.get(security_id, set())),
                        "firstSelectedOn": first_on.get(security_id),
                        "sourceCount": source_counts.get(security_id, 0),
                    }
                )
            return items

        if metric == "securities":
            selection_days = store.selection_day_counts(conn, start, end)
            first_on = store.first_selections(conn)
            sources = store.sources_by_selection(conn, start, end)
            rows = store.selection_rows(conn, start, end)
            dates: dict[str, set[str]] = {}
            source_counts: dict[str, int] = {}
            for row in rows:
                security_id = row["securityId"]
                dates.setdefault(security_id, set()).add(row["importDate"])
                source_counts[security_id] = source_counts.get(security_id, 0) + len(
                    sources.get((security_id, row["importDate"]), [])
                )
            names = self._names(list(dates))
            items = []
            for security_id in sorted(dates):
                code, _ = _split_security(security_id)
                items.append(
                    {
                        "kind": "security",
                        "securityId": security_id,
                        "code": code,
                        "name": names.get(security_id, ""),
                        "dates": sorted(dates[security_id]),
                        "selectionCount": selection_days.get(security_id, 0),
                        "firstSelectedOn": first_on.get(security_id),
                        "sourceCount": source_counts.get(security_id, 0),
                    }
                )
            return items
        if metric == "multi-source":
            selection_days = store.selection_day_counts(conn, start, end)
            first_on = store.first_selections(conn)
            sources = store.sources_by_selection(conn, start, end)
            rows = store.selection_rows(conn, start, end)
            names = self._names([row["securityId"] for row in rows])
            items = []
            for row in rows:
                security_id = row["securityId"]
                day_sources = sources.get((security_id, row["importDate"]), [])
                if len(day_sources) < 2:
                    continue
                code, _ = _split_security(security_id)
                items.append(
                    {
                        "kind": "selection",
                        "importDate": row["importDate"],
                        "securityId": security_id,
                        "code": code,
                        "name": names.get(security_id, ""),
                        "firstSelectedOn": first_on.get(security_id),
                        "selectionCount": selection_days.get(security_id, 0),
                        "sourceCount": len(day_sources),
                        "sources": day_sources,
                    }
                )
            return items

        # selections / first-selections / repeat-selections 共用每日入选明细。
        first_on = store.first_selections(conn)
        selection_days = store.selection_day_counts(conn, start, end)
        sources = store.sources_by_selection(conn, start, end)
        rows = store.selection_rows(conn, start, end)
        names = self._names([row["securityId"] for row in rows])
        items = []
        for row in rows:
            first = first_on.get(row["securityId"])
            if metric == "first-selections" and first != row["importDate"]:
                continue
            if metric == "repeat-selections" and not (
                first is not None and first < row["importDate"]
            ):
                continue
            security_id = row["securityId"]
            code, _ = _split_security(security_id)
            items.append(
                {
                    "kind": "selection",
                    "importDate": row["importDate"],
                    "securityId": security_id,
                    "code": code,
                    "name": names.get(security_id, ""),
                    "firstSelectedOn": first,
                    "selectionCount": selection_days.get(security_id, 0),
                    "sourceCount": len(sources.get((security_id, row["importDate"]), [])),
                    "sources": sources.get((security_id, row["importDate"]), []),
                }
            )
        return items

    # --- 明细：归类 ---

    def read_classification_items(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        start, end = normalize_range(payload)
        kind = normalize_choice(
            (payload or {}).get("kind", "actions"), CLASSIFICATION_KINDS, "kind"
        )
        offset, limit = page_bounds(payload)
        action = normalize_optional_id((payload or {}).get("action"), "action")
        state = normalize_optional_id((payload or {}).get("state"), "state")
        if kind == "actions" and action is not None:
            normalize_choice(action, (*CLASSIFICATION_ACTIONS, "other"), "action")
        if kind == "states" and state is not None:
            normalize_choice(state, STATE_KEYS_WITH_OTHER, "state")
        if kind == "backlog" and state is not None:
            raise invalid("期末待归类明细不接受 state；请直接读 backlog")
        state_at = normalize_date((payload or {}).get("stateAt") or end, "stateAt")
        if state_at > end:
            raise invalid("stateAt 不能晚于统计结束日")

        with self._storage.transaction(read_only=True) as conn:
            if kind == "actions":
                items = self._classification_action_items(conn, start, end, action)
            elif kind == "states":
                items = self._classification_state_items(
                    conn, state_at, (state,) if state is not None else None
                )
            elif kind == "backlog":
                items = self._classification_state_items(
                    conn, state_at, ("pending", "later")
                )
            elif kind == "securities":
                items = self._classification_security_items(conn, start, end)
            else:
                items = self._classification_enqueued_items(conn, start, end)
            items = _scope_items(conn, items, payload)
        return {
            "kind": kind,
            "range": {"start": start, "end": end},
            "action": action,
            "state": state,
            "stateAt": state_at,
            "items": items[offset : offset + limit],
            "total": len(items),
            "offset": offset,
            "limit": limit,
            "nextStep": (
                "动作按操作发生日归集（含周末）；期末状态与待归类清单按所选周期的"
                "实际截止日回放，与图表同一口径。"
            ),
        }

    def _classification_action_items(
        self, conn: sqlite3.Connection, start: str, end: str, action: str | None
    ) -> list[dict[str, Any]]:
        history = store.candidate_history(conn, _utc_bound_after(end))
        candidates = {
            candidate["candidateId"]: candidate for candidate in store.candidates(conn)
        }
        names = self._names(
            [
                candidates[entry["candidateId"]]["securityId"]
                for entry in history
                if entry["candidateId"] in candidates and _is_within(entry, start, end)
            ]
        )
        items = []
        for entry in history:
            day = beijing_date(entry["actedAt"])
            if day is None or not (start <= day <= end):
                continue
            key = _ACTION_BY_HISTORY.get(str(entry["action"]), "other")
            if action == "other":
                if key not in _OTHER_ACTION_KEYS:
                    continue
            elif action is not None and key != action:
                continue
            candidate = candidates.get(entry["candidateId"])
            security_id = candidate["securityId"] if candidate is not None else ""
            code, _ = _split_security(security_id)
            items.append(
                {
                    "kind": "action",
                    "candidateId": entry["candidateId"],
                    "securityId": security_id,
                    "code": code,
                    "name": names.get(security_id, ""),
                    "action": key,
                    "fromState": entry["fromState"],
                    "toState": entry["toState"],
                    "actedAt": entry["actedAt"],
                    "actorId": entry["actorId"],
                }
            )
        items.sort(key=lambda item: (item["actedAt"], item["candidateId"]))
        return items

    def _classification_state_items(
        self, conn: sqlite3.Connection, day: str, states: tuple[str, ...] | None
    ) -> list[dict[str, Any]]:
        candidates = store.candidates(conn)
        first_days = self._effective_first_days(candidates)
        history = store.candidate_history(conn, _utc_bound_after(day))
        by_candidate: dict[str, list[dict[str, Any]]] = {}
        for entry in history:
            entry_day = beijing_date(entry["actedAt"])
            if entry_day is not None:
                by_candidate.setdefault(entry["candidateId"], []).append(entry)
        names = self._names([candidate["securityId"] for candidate in candidates])
        items = []
        for candidate in candidates:
            first_seen = first_days.get(candidate["candidateId"])
            if first_seen is None or first_seen > day:
                continue
            current = PENDING_STATE
            since = first_seen
            for entry in by_candidate.get(candidate["candidateId"], []):
                if entry_day := beijing_date(entry["actedAt"]):
                    if entry_day > day:
                        continue
                    current = str(entry["toState"])
                    since = entry_day
            key = _STATE_KEYS.get(current, "other")
            if states is not None and key not in states:
                continue
            security_id = candidate["securityId"]
            code, _ = _split_security(security_id)
            items.append(
                {
                    "kind": "state",
                    "candidateId": candidate["candidateId"],
                    "securityId": security_id,
                    "code": code,
                    "name": names.get(security_id, ""),
                    "state": key,
                    "rawState": current,
                    "since": since,
                    "queueOrder": candidate["queueOrder"],
                }
            )
        items.sort(key=lambda item: (item["queueOrder"], item["securityId"]))
        return items

    def _classification_security_items(
        self, conn: sqlite3.Connection, start: str, end: str
    ) -> list[dict[str, Any]]:
        """期间有成功动作的证券：每只一行，与汇总的「涉及证券」同口径。"""
        history = store.candidate_history(conn, _utc_bound_after(end))
        candidates = {candidate["candidateId"]: candidate for candidate in store.candidates(conn)}
        grouped: dict[str, dict[str, Any]] = {}
        for entry in history:
            day = beijing_date(entry["actedAt"])
            if day is None or not (start <= day <= end):
                continue
            current = grouped.setdefault(
                entry["candidateId"],
                {
                    "actions": 0,
                    "lastAction": "other",
                    "lastActedAt": entry["actedAt"],
                },
            )
            current["actions"] += 1
            current["lastAction"] = _ACTION_BY_HISTORY.get(str(entry["action"]), "other")
            current["lastActedAt"] = entry["actedAt"]
        names = self._names(
            [
                candidates[candidate_id]["securityId"]
                for candidate_id in grouped
                if candidate_id in candidates
            ]
        )
        items = []
        for candidate_id, summary in grouped.items():
            candidate = candidates.get(candidate_id)
            security_id = "" if candidate is None else candidate["securityId"]
            code, _ = _split_security(security_id)
            items.append(
                {
                    "kind": "security",
                    "candidateId": candidate_id,
                    "securityId": security_id,
                    "code": code,
                    "name": names.get(security_id, ""),
                    "actions": summary["actions"],
                    "lastAction": summary["lastAction"],
                    "lastActedAt": summary["lastActedAt"],
                    "state": "" if candidate is None else candidate["state"],
                }
            )
        items.sort(key=lambda item: (item["lastActedAt"], item["securityId"]))
        return items

    def _classification_enqueued_items(
        self, conn: sqlite3.Connection, start: str, end: str
    ) -> list[dict[str, Any]]:
        """期间首次入队的候选：每只一行，期末状态按周期实际截止日回放。"""
        candidates = store.candidates(conn)
        first_days = self._effective_first_days(candidates)
        states = {
            item["candidateId"]: item
            for item in self._classification_state_items(conn, end, None)
        }
        names = self._names([candidate["securityId"] for candidate in candidates])
        items = []
        for candidate in candidates:
            first_seen = first_days.get(candidate["candidateId"])
            if first_seen is None or not (start <= first_seen <= end):
                continue
            security_id = candidate["securityId"]
            code, _ = _split_security(security_id)
            state = states.get(candidate["candidateId"])
            items.append(
                {
                    "kind": "enqueued",
                    "candidateId": candidate["candidateId"],
                    "securityId": security_id,
                    "code": code,
                    "name": names.get(security_id, ""),
                    "firstSeen": first_seen,
                    "state": None if state is None else state["state"],
                    "queueOrder": candidate["queueOrder"],
                }
            )
        items.sort(key=lambda item: (item["firstSeen"], item["queueOrder"]))
        return items

    # --- 明细：观察组 ---

    def read_observation_items(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        start, end = normalize_range(payload)
        kind = normalize_choice((payload or {}).get("kind"), OBSERVATION_KINDS, "kind")
        group_id = normalize_optional_id((payload or {}).get("groupId"), "groupId")
        offset, limit = page_bounds(payload)
        state_at = normalize_date((payload or {}).get("stateAt") or end, "stateAt")
        if state_at > end:
            raise invalid("stateAt 不能晚于统计结束日")
        with self._storage.transaction(read_only=True) as conn:
            events = store.membership_events(conn)
            scoped = events
            if group_id is not None:
                scoped = [entry for entry in events if entry["groupId"] == group_id]
            gap = store.legacy_observation_gap(conn)
            if kind == "members":
                gap_day = beijing_date(gap)
                known = gap_day is None or state_at >= gap_day
            else:
                known = _observation_activity_known(start, gap)
            if not known:
                items = []
            elif kind == "moved":
                items = self._observation_moved_items(scoped, start, end, group_id)
            elif kind == "members":
                items = self._observation_member_items(scoped, state_at, group_id, store.current_groups(conn))
            else:
                items = self._observation_event_items(scoped, start, end, kind, store.current_groups(conn))
            items = _scope_items(conn, items, payload)
        return {
            "kind": kind,
            "range": {"start": start, "end": end},
            "groupId": group_id,
            "stateAt": state_at,
            "items": items[offset : offset + limit],
            "total": len(items) if known else None,
            "offset": offset,
            "limit": limit,
            "nextStep": (
                "加入/移出按操作发生日归集；跨组移动只统计期末仍在观察范围的证券；"
                "期末成员按所选周期实际截止日回放。"
                if known else "所选日期早于可核对的观察历史。请缩小到有记录的区间。"
            ),
        }

    def _observation_event_items(
        self,
        events: list[dict[str, Any]],
        start: str,
        end: str,
        kind: str,
        current: dict[str, str],
    ) -> list[dict[str, Any]]:
        wanted = "join" if kind == "joins" else "leave"
        picked = [
            entry
            for entry in events
            if entry["event"] == wanted
            and entry["reason"] != "legacy"
            and (day := beijing_date(entry["actedAt"])) is not None
            and start <= day <= end
        ]
        names = self._names([entry["securityId"] for entry in picked])
        items = []
        for entry in picked:
            code, _ = _split_security(entry["securityId"])
            items.append(
                {
                    "kind": "event",
                    "event": entry["event"],
                    "groupId": entry["groupId"],
                    "groupName": entry["groupName"]
                    or current.get(entry["groupId"], entry["groupId"]),
                    "groupDeleted": entry["groupId"] not in current,
                    "securityId": entry["securityId"],
                    "code": code,
                    "name": names.get(entry["securityId"], ""),
                    "reason": entry["reason"],
                    "actedAt": entry["actedAt"],
                    "actorId": entry["actorId"],
                }
            )
        items.sort(key=lambda item: (item["actedAt"], item["securityId"]))
        return items

    def _observation_member_items(
        self,
        events: list[dict[str, Any]],
        day: str,
        group_id: str | None,
        current: dict[str, str],
    ) -> list[dict[str, Any]]:
        """某一期末仍在观察范围的证券：每只一行，带你仍在的组与加入时间。

        与汇总的 `endSecurities` 使用同一份关系回放；单组视图只列该组的关系。
        这样点期末人数、折线点或饼图扇区都能落到实际证券，而不是只切时点。
        """
        active = _replay_relations(_dated_events(events), day)
        group_names = _group_name_snapshots(events, current)
        by_security: dict[str, dict[str, str]] = {}
        for (entry_group, security_id), joined_at in active.items():
            if group_id is not None and entry_group != group_id:
                continue
            by_security.setdefault(security_id, {})[entry_group] = joined_at
        names = self._names(list(by_security))
        items = []
        for security_id, groups in by_security.items():
            code, _ = _split_security(security_id)
            joined = [stamp for stamp in groups.values() if stamp]
            items.append(
                {
                    "kind": "member",
                    "securityId": security_id,
                    "code": code,
                    "name": names.get(security_id, ""),
                    "groups": [
                        {
                            "groupId": entry_group,
                            "name": group_names.get(entry_group, entry_group),
                            "deleted": entry_group not in current,
                        }
                        for entry_group in sorted(groups)
                    ],
                    "joinedAt": min(joined) if joined else None,
                }
            )
        items.sort(
            key=lambda item: (
                item["joinedAt"] is None,
                item["joinedAt"] or "",
                item["securityId"],
            )
        )
        return items

    def _observation_moved_items(
        self,
        events: list[dict[str, Any]],
        start: str,
        end: str,
        group_id: str | None,
    ) -> list[dict[str, Any]]:
        if group_id is not None:
            return []
        moved = _moved_in_range(events, start, end)
        names = {entry["groupId"]: entry["groupName"] for entry in events}
        security_names = self._names([entry["securityId"] for entry in moved])
        items = []
        for entry in moved:
            security_id = entry["securityId"]
            code, _ = _split_security(security_id)
            items.append(
                {
                    "kind": "moved",
                    "securityId": security_id,
                    "code": code,
                    "name": security_names.get(security_id, ""),
                    "fromGroups": [
                        {"groupId": gid, "name": names.get(gid) or gid}
                        for gid in sorted(entry["fromGroups"])
                    ],
                    "toGroups": [
                        {"groupId": gid, "name": names.get(gid) or gid}
                        for gid in sorted(entry["toGroups"])
                    ],
                    "changedAt": entry["changedAt"],
                }
            )
        items.sort(key=lambda item: (item["changedAt"], item["securityId"]))
        return items

    # --- 共用 ---

    def _names(self, security_ids: list[str]) -> dict[str, str]:
        return self._catalog.names_for([security_id for security_id in security_ids if security_id])


def _is_within(entry: dict[str, Any], start: str, end: str) -> bool:
    day = beijing_date(entry["actedAt"])
    return day is not None and start <= day <= end

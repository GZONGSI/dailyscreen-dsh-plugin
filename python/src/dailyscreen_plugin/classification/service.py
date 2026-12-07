"""候选归类服务：队列、筛选、状态门、处理记录与人工浏览路径。

规则提取自 Lite ``classification/service.py`` 与 ``classification/path.py``：

- 一只股票最多一个候选项；按证券身份与北京时间导入日记录每日入选；
- 未处理的候选跨日再次入选时合并且保留原队位与状态；已处理项再次入选回到队尾；
- 人工动作与浏览是两步：动作只报事实并落回执，导航另发命令沿持久化路径前进；
- 未处理池的顺序只由「稍后处理」「主动重新归类」「再次入选」改变；点选和搜索不排队；
- 浏览路径记录本轮实际访问步骤，结束卡（``END_STEP``）也是可回看、可恢复的一步。

读取不改变浏览位置；需要修补失效步骤时由命令负责落库。动作与回执同一事务提交。
"""

from __future__ import annotations

import sqlite3
from datetime import datetime
from typing import Any

from .. import protocol
from ..domain import DomainError, canonical_json, scoped_security_ids, sha256_text
from ..market import store as market_store
from ..notes import store as note_store
from ..notes.models import NOTE_PAGE
from ..observation import store as observation_store
from ..observation.performance import latest_observation_quotes
from ..securities import SecurityCatalog
from ..storage import Storage
from ..timekit import utc_stamp
from . import path, store
from .models import (
    ACTIONS,
    DISMISSED_STATE,
    HISTORY_ACTIONS,
    HISTORY_OBSERVED,
    MAX_CANDIDATE_ACTION_ITEMS,
    MAX_CLEANUP_POOL_ROWS,
    MAX_QUEUE_ROWS,
    OBSERVED_STATE,
    PENDING_STATE,
    PROCESSED_STATES,
    SORT_COLUMNS,
    TARGET_STATES,
    UNPROCESSED_STATES,
    invalid,
    normalize_filters,
    normalize_import_date,
    normalize_result,
    normalize_search,
    normalize_sort,
    state_counts,
    state_rank,
    state_scope,
)

COMMAND_ACT = "candidate.act"
COMMAND_NAVIGATE = "candidate.navigate"
COMMAND_VIEW = "candidate.view"
COMMAND_FILTER = "candidate.filter"
COMMAND_CLEANUP = "candidate.cleanup"
COMMAND_RESTART = "candidate.restart"
READ_CLEANUP_POOL = "candidate.cleanup-pool"
DETAIL_PAGE = 100


def public_browse_result(result: dict[str, Any]) -> dict[str, Any]:
    """读回升级前的浏览回执，仍沿用当时的列表与位置。"""
    if "pending" not in result:
        return result
    projected = dict(result)
    pending = projected.pop("pending")
    current = projected["current"]
    projected["pendingTotal"] = len(pending)
    projected["pendingPosition"] = next(
        (index for index, item in enumerate(pending, 1) if current and item["candidateId"] == current["candidateId"]),
        None,
    )
    if current:
        projected["current"] = {
            **current,
            **{key: current[key][:DETAIL_PAGE] for key in ("selections", "sources", "history")},
            "groupIds": current.get("groupIds", []),
            "groups": current.get("groups", []),
            "notes": current.get("notes", []),
            "noteTotal": current.get("noteTotal", len(current.get("notes", []))),
            "notesOffset": current.get("notesOffset", 0),
            "notesLimit": current.get("notesLimit", NOTE_PAGE),
            "moreNotes": current.get("moreNotes", False),
            "evidenceLimit": DETAIL_PAGE,
            "evidenceOffset": 0,
            "moreEvidence": any(len(current[key]) > DETAIL_PAGE for key in ("selections", "sources", "history")),
        }
    projected["filters"] = normalize_filters(projected["filters"])
    projected["selectionToken"] = sha256_text(canonical_json(
        [(item["candidateId"], item["revision"]) for item in projected["items"]]
    ))
    return projected


class ClassificationService:
    """一个数据目录一个实例；事务边界与 Core 的时钟一起注入。"""

    def __init__(self, storage: Storage, catalog: SecurityCatalog, *, clock) -> None:
        self._storage = storage
        self._catalog = catalog
        self._clock = clock

    # --- 读取 ---

    def read_queue(
        self, payload: dict[str, Any] | None = None, *, viewer: str | None = None
    ) -> dict[str, Any]:
        payload = payload or {}
        limit = _int(payload.get("limit"), "limit", 1, MAX_QUEUE_ROWS, MAX_QUEUE_ROWS)
        offset = _int(payload.get("offset"), "offset", 0, 1_000_000, 0)
        allowed = scoped_security_ids(payload)
        with self._storage.transaction(read_only=True) as conn:
            if allowed is not None:
                return self._scoped_queue(conn, allowed, payload, limit=limit, offset=offset)
            state = self._load_state(conn, persist=False, viewer=viewer)
            return self._workspace(conn, state, limit=limit, offset=offset)

    def _scoped_queue(
        self, conn: sqlite3.Connection, allowed: set[str], payload: dict[str, Any],
        *, limit: int, offset: int,
    ) -> dict[str, Any]:
        filters = normalize_filters(payload.get("filters"))
        sort = normalize_sort(payload.get("sort"))
        search = normalize_search(payload.get("search"))
        states = payload.get("states", [])
        if not isinstance(states, list) or any(not isinstance(state, str) for state in states):
            raise invalid("states 必须是候选状态数组")
        state = {"filters": filters, "search": search, "result": None}
        rows = [
            row for row in self._rows(conn)
            if row["securityId"] in allowed and (not states or row["state"] in states)
        ]
        rows = self._matching_rows(state, rows)
        page = self._ordered(rows, sort)[offset : offset + limit]
        return {
            "items": [self._row_view(row) for row in page],
            "total": len(rows), "offset": offset, "limit": limit,
            "filters": filters, "search": search, "sort": sort, "resultFilter": None,
        }

    def read_detail(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        payload = payload or {}
        candidate_id = _candidate_id(payload.get("candidateId"))
        offset = _int(payload.get("offset"), "offset", 0, 1_000_000, 0)
        with self._storage.transaction(read_only=True) as conn:
            detail = self._detail(conn, candidate_id, offset=offset)
        if detail is None:
            raise DomainError(protocol.ERR_NOT_FOUND, f"候选项不存在：{candidate_id}")
        return detail

    def read_security_detail(self, payload: dict[str, Any]) -> dict[str, Any]:
        security_id = _candidate_id(payload.get("securityId"), field="securityId")
        offset = _int(payload.get("offset"), "offset", 0, 1_000_000, 0)
        with self._storage.transaction(read_only=True) as conn:
            candidate = store.candidate_by_security(conn, security_id)
            if candidate is None:
                raise DomainError(protocol.ERR_NOT_FOUND, f"证券尚未导入：{security_id}")
            detail = self._detail_view(conn, candidate, offset=offset, include_quote=False)
            quote = latest_observation_quotes(
                conn, [security_id], market_store.trade_dates(conn), market_store.calendar_months(conn),
            ).get(security_id) if offset == 0 else None
        fields = (
            "securityId", "candidateId", "name", "code", "state", "viewedAt", "revision", "groups",
            "exchange", "groupIds", "notes", "noteTotal", "notesLimit",
            "firstSelectedOn", "lastSelectedOn", "sourceCount", "selections", "sources", "history",
            "evidenceOffset", "evidenceLimit", "moreEvidence",
        )
        result = {field: detail[field] for field in fields}
        if offset == 0:
            result["closingQuote"] = quote
        return result

    def read_cleanup_pool(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """只读地预览「清理待归类池」会选中哪些候选（与清理命令同一规则）。"""
        payload = payload or {}
        import_date = normalize_import_date(payload.get("importDate"))
        with self._storage.transaction(read_only=True) as conn:
            pool = store.cleanup_candidates(conn, import_date)
        items = [
            {"candidateId": candidate["candidateId"], "securityId": candidate["securityId"]}
            for candidate in pool[:MAX_CLEANUP_POOL_ROWS]
        ]
        return {
            "items": items,
            "total": len(pool),
            "truncated": len(pool) > MAX_CLEANUP_POOL_ROWS,
            "importDate": import_date,
        }

    # --- 命令 ---

    def view(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
        *,
        viewer: str | None = None,
    ) -> dict[str, Any]:
        """手动打开候选卡：截断前进分支后把目标作为新的一步追加，并标记已查看。"""
        candidate_id = _candidate_id(payload.get("candidateId"))
        expected_revision = payload.get("expectedRevision")
        if expected_revision is not None:
            expected_revision = _int(expected_revision, "expectedRevision", 0, 1_000_000_000, None)
        with self._storage.transaction() as conn:
            state = self._load_state(conn, persist=True, now=now, viewer=viewer)
            if expected_revision is not None and expected_revision != state["navigationRevision"]:
                raise DomainError(protocol.ERR_STATE_CONFLICT, "浏览位置已变化，请刷新后打开候选")
            candidate = store.candidate(conn, candidate_id)
            if candidate is None:
                raise DomainError(protocol.ERR_NOT_FOUND, f"候选项不存在：{candidate_id}")
            self._jump(conn, state, candidate_id, now)
            state["navigationRevision"] += 1
            store.save_view_state(conn, state, utc_stamp(now), viewer)
            result = self._workspace(conn, state, moved=True)
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_VIEW, result, now)
            return result

    def filter_view(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
        *,
        viewer: str | None = None,
    ) -> dict[str, Any]:
        """改筛选、搜索、结果范围或排序：条件变化开启新一轮并落到范围首项。"""
        with self._storage.transaction() as conn:
            state = self._load_state(conn, persist=True, now=now, viewer=viewer)
            before = (state["filters"], state["search"], state["result"])
            if "filters" in payload:
                state["filters"] = normalize_filters(payload.get("filters"))
            if "filterPatch" in payload:
                patch = payload["filterPatch"]
                if not isinstance(patch, dict) or "filters" in payload:
                    raise invalid("filterPatch 必须是对象，且不能与 filters 同时提交")
                state["filters"] = normalize_filters({**state["filters"], **patch})
            if "search" in payload:
                state["search"] = normalize_search(payload.get("search"))
            if "result" in payload:
                state["result"] = normalize_result(payload.get("result"))
            if "sort" in payload:
                state["sort"] = normalize_sort(payload.get("sort"))
            scopes = state["filters"]["scopes"]
            if state["result"] is not None and "processed" not in scopes:
                if "result" in payload:
                    raise invalid("result 只在已处理范围内可用")
                # 切到待归类时清掉结果条件，避免串范围。
                state["result"] = None
            if before != (state["filters"], state["search"], state["result"]):
                self._reset_position(state)
                state["roundStartedAt"] = utc_stamp(now)
                self._settle(conn, state, now)
            state["navigationRevision"] += 1
            store.save_view_state(conn, state, utc_stamp(now), viewer)
            result = self._workspace(conn, state, moved=True)
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_FILTER, result, now)
            return result

    def navigate(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
        *,
        viewer: str | None = None,
    ) -> dict[str, Any]:
        """沿持久化路径前后移动；到路径末端才寻找尚未查看的待归类候选。"""
        direction = payload.get("direction")
        if direction not in ("previous", "next"):
            raise invalid("direction 必须是 previous 或 next")
        expected_cursor = _int(payload.get("expectedCursor"), "expectedCursor", -1, 1_000_000, None)
        expected_revision = _int(
            payload.get("expectedRevision"), "expectedRevision", 0, 1_000_000_000, None
        )
        with self._storage.transaction() as conn:
            state = self._load_state(conn, persist=True, now=now, viewer=viewer)
            if state["cursor"] != expected_cursor or state["navigationRevision"] != expected_revision:
                # 迟到或重复的导航：不改动位置，只回报当前真实位置。
                result = self._workspace(conn, state, moved=False)
                self._record(conn, request_id, actor_id, fingerprint, COMMAND_NAVIGATE, result, now)
                return result
            moved = self._step_in(conn, state, direction, now)
            if moved:
                state["navigationRevision"] += 1
            store.save_view_state(conn, state, utc_stamp(now), viewer)
            result = self._workspace(conn, state, moved=moved)
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_NAVIGATE, result, now)
            return result

    def restart(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
        *,
        viewer: str | None = None,
    ) -> dict[str, Any]:
        """结束本轮并从当前筛选重新落位（结束卡上的「开始新一轮」）。"""
        with self._storage.transaction() as conn:
            state = self._load_state(conn, persist=True, now=now, viewer=viewer)
            self._reset_position(state)
            state["roundStartedAt"] = utc_stamp(now)
            self._settle(conn, state, now)
            state["navigationRevision"] += 1
            store.save_view_state(conn, state, utc_stamp(now), viewer)
            result = self._workspace(conn, state, moved=True)
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_RESTART, result, now)
            return result

    def act(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
        *,
        viewer: str | None = None,
    ) -> dict[str, Any]:
        """逐项执行归类动作：可预期的业务失败逐项返回，其余异常回滚整批。

        单股与批量共用同一入口：状态门、版本核对、处理记录与队列位置只有一份实现。
        """
        action = payload.get("action")
        if action not in ACTIONS:
            raise invalid(f"action 必须是 {', '.join(ACTIONS)} 之一")
        items = _action_items(payload.get("items"))
        with self._storage.transaction() as conn:
            state = self._load_state(conn, persist=True, now=now, viewer=viewer)
            stamp = utc_stamp(now)
            results: list[dict[str, Any]] = []
            observed = store.observed_ids(conn) if action in ("dismiss", "skip") else set()
            later: list[str] = []
            reclassified: list[str] = []
            for item in items:
                candidate_id = item["candidateId"]
                code, exchange = _split_id(candidate_id)
                name = self._name(candidate_id)
                candidate = store.candidate(conn, candidate_id)
                if candidate is None:
                    results.append(
                        _result(candidate_id, code, name, error=(
                            protocol.ERR_NOT_FOUND, "候选项已不存在，请刷新队列"
                        ))
                    )
                    continue
                if candidate["revision"] != item["expectedRevision"]:
                    results.append(
                        _result(
                            candidate_id,
                            code,
                            name,
                            candidate=candidate,
                            error=(
                                protocol.ERR_STATE_CONFLICT,
                                "候选状态已变化（当前"
                                f"「{_state_label(candidate['state'])}」），请刷新后重试",
                            ),
                        )
                    )
                    continue
                gate = _gate(action, candidate["state"])
                is_observed = candidate["securityId"] in observed
                if gate is None and action == "dismiss" and is_observed:
                    gate = (protocol.ERR_STATE_CONFLICT, "证券仍在观察组，请使用观察组的跳过操作")
                if gate is not None:
                    results.append(
                        _result(candidate_id, code, name, candidate=candidate, error=gate)
                    )
                    continue
                if action == "skip" and is_observed:
                    target, history = OBSERVED_STATE, HISTORY_OBSERVED
                else:
                    effective_action = "dismiss" if action == "skip" else action
                    target, history = TARGET_STATES[effective_action], HISTORY_ACTIONS[effective_action]
                store.update_candidate(
                    conn,
                    candidate_id,
                    state=target,
                    last_action_at=stamp,
                    last_action=history,
                )
                store.record_history(
                    conn,
                    candidate_id,
                    action=history,
                    from_state=candidate["state"],
                    to_state=target,
                    acted_at=stamp,
                    actor_id=actor_id,
                    request_id=request_id,
                )
                updated = store.candidate(conn, candidate_id)
                results.append(_result(candidate_id, code, name, candidate=updated))
                if action == "later":
                    later.append(candidate_id)
                elif action == "reclassify":
                    reclassified.append(candidate_id)
            if later:
                start = store.next_queue_order(conn)
                store.set_queue_orders(conn, [(start + index, cid) for index, cid in enumerate(later)])
            if reclassified:
                edge = conn.execute("SELECT COALESCE(MIN(queue_order), 0) AS edge FROM candidates").fetchone()
                start = int(edge["edge"]) - len(reclassified)
                store.set_queue_orders(
                    conn, [(start + index, cid) for index, cid in enumerate(reclassified)]
                )
            if later or reclassified:
                store.renumber_queue(conn)
            succeeded = sum(1 for row in results if row["success"])
            result = {
                "requestId": request_id,
                "action": action,
                "results": results,
                "succeeded": succeeded,
                "failed": len(results) - succeeded,
                "nextStep": _act_next_step(action, succeeded, len(results) - succeeded),
            }
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_ACT, result, now)
            return result

    def cleanup(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
        *,
        viewer: str | None = None,
    ) -> dict[str, Any]:
        """把待归类池清出为「已清理」；保留导入、来源与处理记录。"""
        import_date = normalize_import_date(payload.get("importDate"))
        with self._storage.transaction() as conn:
            pool = store.cleanup_candidates(conn, import_date)
            if "expectedCandidateIds" in payload:
                expected = scoped_security_ids({"securityIds": payload["expectedCandidateIds"]}) or set()
                if expected != {candidate["candidateId"] for candidate in pool}:
                    raise DomainError(protocol.ERR_STATE_CONFLICT, "待归类池已变化，请重新读取后再清理")
            state = self._load_state(conn, persist=True, now=now, viewer=viewer)
            stamp = utc_stamp(now)
            cleared = 0
            for candidate in pool:
                store.update_candidate(
                    conn,
                    candidate["candidateId"],
                    state="cleared",
                    last_action_at=stamp,
                    last_action="cleared",
                )
                store.record_history(
                    conn,
                    candidate["candidateId"],
                    action="cleared",
                    from_state=candidate["state"],
                    to_state="cleared",
                    acted_at=stamp,
                    actor_id=actor_id,
                    request_id=request_id,
                )
                cleared += 1
            result = {
                "requestId": request_id,
                "cleared": cleared,
                "importDate": import_date,
                "nextStep": (
                    f"已清理 {cleared} 只待归类候选；导入、来源与处理记录仍然保留。"
                    if cleared
                    else "待归类池里没有可清理的候选。"
                ),
            }
            store.save_view_state(conn, state, stamp, viewer)
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_CLEANUP, result, now)
            return result

    # --- 浏览状态 ---

    @staticmethod
    def _record(
        conn: sqlite3.Connection,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        command_name: str,
        result: dict[str, Any],
        now: datetime,
    ) -> None:
        """浏览位置/动作事实与回执同一事务提交；重放读回同一份结果。"""
        Storage.record_receipt_in(
            conn,
            request_id=request_id,
            command_name=command_name,
            actor_id=actor_id,
            status="committed",
            created_at=utc_stamp(now),
            fingerprint=fingerprint,
            result=result,
        )

    def _load_state(
        self,
        conn: sqlite3.Connection,
        *,
        persist: bool,
        now: datetime | None = None,
        viewer: str | None = None,
    ) -> dict[str, Any]:
        raw = store.view_state(conn, viewer)
        seeded = False
        if raw is None and viewer is not None:
            # 旧库的单行浏览状态是各端第一次打开时的初始位置；之后各自保存。
            raw = store.view_state(conn)
            seeded = True
        filters = normalize_filters(None if raw is None else raw["filters"])
        sort = normalize_sort(None if raw is None else raw["sort"])
        steps = () if raw is None else tuple(raw["path"])
        cursor = -1 if raw is None else int(raw["cursor"])
        revision = 0 if raw is None else int(raw["navigationRevision"])
        existing = {candidate["candidateId"] for candidate in store.candidates(conn)}
        repaired_steps, repaired_cursor, changed = path.normalize(
            steps, cursor, exists=lambda cid: cid in existing
        )
        state = {
            "filters": filters,
            "search": "" if raw is None else str(raw["search"]),
            "result": None if raw is None else raw["result"],
            "sort": sort,
            "path": repaired_steps,
            "cursor": repaired_cursor,
            "roundStartedAt": None if raw is None else raw["roundStartedAt"],
            "navigationRevision": revision,
        }
        if persist:
            if changed or raw is None or seeded:
                store.save_view_state(conn, state, utc_stamp(now or self._clock()), viewer)
        return state

    @staticmethod
    def _reset_position(state: dict[str, Any]) -> None:
        state["path"] = ()
        state["cursor"] = -1

    def _settle(self, conn: sqlite3.Connection, state: dict[str, Any], now: datetime) -> None:
        """落到当前筛选范围的首项；没有匹配项就是空状态。

        落位等同打开首项，因此和手动打开一样标记已查看（Lite 的落位规则）；
        切页签不会留下一个从未展示过却算「已查看」的候选。
        """
        state["path"] = ()
        state["cursor"] = -1
        rows = self._rows(conn)
        candidates = self._matching_rows(state, rows)
        ordered = self._ordered(candidates, state["sort"])
        if not ordered:
            return
        self._jump(conn, state, ordered[0]["candidateId"], now)

    def _jump(
        self, conn: sqlite3.Connection, state: dict[str, Any], candidate_id: str, now: datetime
    ) -> None:
        steps, cursor = path.jump_to(state["path"], state["cursor"], candidate_id)
        state["path"] = steps
        state["cursor"] = cursor
        if state["roundStartedAt"] is None:
            state["roundStartedAt"] = utc_stamp(now)
        store.mark_viewed(conn, candidate_id, utc_stamp(now))

    def _step_in(
        self, conn: sqlite3.Connection, state: dict[str, Any], direction: str, now: datetime
    ) -> bool:
        existing = {candidate["candidateId"] for candidate in store.candidates(conn)}
        current = self._current_id(state)
        if direction == "previous":
            index = path.previous_position(
                state["path"],
                state["cursor"],
                exists=lambda cid: cid in existing,
                current_candidate_id=current,
            )
            if index is None:
                return False
            self._open_step(conn, state, index, now)
            return True
        index = path.next_position(
            state["path"],
            state["cursor"],
            exists=lambda cid: cid in existing,
            current_candidate_id=current,
        )
        if index is not None:
            self._open_step(conn, state, index, now)
            return True
        rows = self._rows(conn)
        candidate_id = self._next_unviewed(rows, state)
        if candidate_id is None:
            state["path"], state["cursor"] = path.append_end(state["path"], state["cursor"])
            return True
        self._jump(conn, state, candidate_id, now)
        return True

    def _open_step(
        self, conn: sqlite3.Connection, state: dict[str, Any], index: int, now: datetime
    ) -> None:
        state["cursor"] = index
        step = state["path"][index]
        if step == path.END_STEP:
            return
        if state["roundStartedAt"] is None:
            state["roundStartedAt"] = utc_stamp(now)
        store.mark_viewed(conn, step, utc_stamp(now))

    @staticmethod
    def _current_id(state: dict[str, Any]) -> str | None:
        cursor = state["cursor"]
        if cursor < 0 or cursor >= len(state["path"]):
            return None
        step = state["path"][cursor]
        return None if step == path.END_STEP else step

    @staticmethod
    def _at_end(state: dict[str, Any]) -> bool:
        cursor = state["cursor"]
        return 0 <= cursor < len(state["path"]) and state["path"][cursor] == path.END_STEP

    def _next_unviewed(self, rows: list[dict[str, Any]], state: dict[str, Any]) -> str | None:
        seen = set(path.candidate_steps(state["path"]))
        matching = self._matching_rows(state, rows)
        for row in self._ordered(matching, state["sort"]):
            if row["state"] in UNPROCESSED_STATES and row["candidateId"] not in seen:
                return row["candidateId"]
        return None

    def _has_next(self, rows: list[dict[str, Any]], state: dict[str, Any]) -> bool:
        if not self._at_end(state):
            return True
        existing = {row["candidateId"] for row in rows}
        forward = path.next_position(
            state["path"],
            state["cursor"],
            exists=lambda cid: cid in existing,
            current_candidate_id=self._current_id(state),
        )
        return forward is not None or self._next_unviewed(rows, state) is not None

    # --- 筛选与排序 ---

    def _matching_rows(
        self, state: dict[str, Any], rows: list[dict[str, Any]], *, ignore_scope: bool = False,
    ) -> list[dict[str, Any]]:
        return [
            match for row in rows
            if (match := self._matching_row(state, row, ignore_scope=ignore_scope)) is not None
        ]

    def _matching_row(
        self, state: dict[str, Any], row: dict[str, Any], *, ignore_scope: bool,
    ) -> dict[str, Any] | None:
        filters = state["filters"]
        if not ignore_scope:
            scope = state_scope(row["state"])
            if scope not in filters["scopes"]:
                return None
            if state["result"] is not None and row["state"] != state["result"]:
                return None
        observation = filters["observation"]
        if observation != "all" and row["observed"] != (observation == "member"):
            return None
        search = state["search"].strip().casefold()
        if search and search not in row["code"].casefold() and search not in row["name"].casefold():
            return None
        start = filters["importDate"]
        kinds = filters["selectionKinds"]
        if start is None:
            if len(kinds) == 1:
                # 未指定日期时，沿用按累计入选次数筛选的口径。
                kind = "repeat" if row["selectionCount"] > 1 else "first" if row["selectionCount"] == 1 else None
                if kind not in kinds:
                    return None
            return row
        end = filters.get("importDateEnd", start)
        for entry in reversed(row["selections"]):
            day = entry["importDate"]
            kind = "first" if day == row["firstSelectedOn"] else "repeat"
            if start <= day <= end and kind in kinds:
                return {**row, "matchedSelectedOn": day}
        return None

    def _ordered(self, rows: list[dict[str, Any]], sort: dict[str, str]) -> list[dict[str, Any]]:
        column = sort["column"]
        direction = sort["direction"]
        if column not in SORT_COLUMNS or column == "queue":
            return sorted(rows, key=lambda row: (row["queueOrder"], row["securityId"]))
        if column == "state":
            return sorted(
                rows,
                key=lambda row: (state_rank(row["state"], row["viewedAt"] is not None), row["queueOrder"]),
                reverse=direction == "desc",
            )
        if column == "lastSelectedOn":
            column = "matchedSelectedOn" if rows and "matchedSelectedOn" in rows[0] else column
        present = [row for row in rows if row[column] is not None]
        missing = [row for row in rows if row[column] is None]
        present.sort(key=lambda row: row[column], reverse=direction == "desc")
        return present + missing

    # --- 装配 ---

    def _rows(self, conn: sqlite3.Connection) -> list[dict[str, Any]]:
        """轻量行：渲染列表与筛选所需字段；来源明细与处理记录只进详情。"""
        candidates = store.candidates(conn)
        selections = store.selections(conn)
        source_map = store.sources(conn)
        observed = store.observed_ids(conn)
        names = self._catalog.names_for([candidate["securityId"] for candidate in candidates])
        quotes = market_store.latest_closes(conn, [candidate["securityId"] for candidate in candidates])
        rows = []
        for candidate in candidates:
            candidate_id = candidate["candidateId"]
            picks = selections.get(candidate_id, [])
            rows.append({
                **self._base_view(
                    candidate,
                    selections=picks,
                    source_count=len(source_map.get(candidate_id, [])),
                    name=names.get(candidate["securityId"], ""),
                    observed=candidate["securityId"] in observed,
                ),
                **quotes.get(candidate["securityId"], {"close": None, "changePct": None, "quoteTradeDate": None}),
            })
        return rows

    @staticmethod
    def _base_view(
        candidate: dict[str, Any],
        *,
        selections: list[dict[str, Any]],
        source_count: int,
        name: str,
        observed: bool,
    ) -> dict[str, Any]:
        """列表行与详情共用的字段：身份、名称、入选日期与来源数只有这一份算法。"""
        code, exchange = _split_id(candidate["securityId"])
        return {
            **candidate,
            "code": code,
            "exchange": exchange,
            "name": name,
            "observed": observed,
            "selections": selections,
            "selectionCount": len(selections),
            "firstSelectedOn": selections[0]["importDate"] if selections else None,
            "lastSelectedOn": selections[-1]["importDate"] if selections else None,
            "sourceCount": source_count,
        }

    def _detail(self, conn: sqlite3.Connection, candidate_id: str, *, offset: int = 0) -> dict[str, Any] | None:
        candidate = store.candidate(conn, candidate_id)
        if candidate is None:
            return None
        return self._detail_view(conn, candidate, offset=offset)

    def _detail_view(
        self, conn: sqlite3.Connection, candidate: dict[str, Any], *, offset: int, include_quote: bool = True
    ) -> dict[str, Any]:
        candidate_id = candidate["candidateId"]
        selections = store.selections(conn).get(candidate_id, [])
        source_map = store.sources(conn).get(candidate_id, [])
        batches = store.batches(conn)
        history = store.history(conn, candidate_id, DETAIL_PAGE + 1, offset)
        names = self._catalog.names_for([candidate["securityId"]])
        groups = observation_store.groups_for_security(conn, candidate["securityId"])
        notes_total = note_store.count_for_security(conn, candidate["securityId"])
        notes = note_store.read_page(conn, candidate["securityId"], NOTE_PAGE)
        base = self._base_view(
            candidate,
            selections=selections,
            source_count=len(source_map),
            name=names.get(candidate["securityId"], ""),
            observed=bool(groups),
        )
        sources = []
        for entry in source_map[offset : offset + DETAIL_PAGE]:
            batch = batches.get(entry["batchId"], {})
            sources.append(
                {
                    "batchId": entry["batchId"],
                    "name": batch.get("name", ""),
                    "kind": batch.get("kind", ""),
                    "status": batch.get("status", ""),
                    "importDate": entry["importDate"],
                    "receivedAt": batch.get("receivedAt", ""),
                    "createdAt": entry["createdAt"],
                }
            )
        if include_quote:
            quotes = market_store.latest_closes(conn, [candidate["securityId"]])
            base.update(quotes.get(candidate["securityId"], {"close": None, "changePct": None, "quoteTradeDate": None}))
        return {
            **base,
            "groupIds": [group["groupId"] for group in groups],
            "groups": groups,
            "notes": notes,
            "noteTotal": notes_total,
            "notesOffset": 0,
            "notesLimit": NOTE_PAGE,
            "moreNotes": notes_total > len(notes),
            "selections": selections[offset : offset + DETAIL_PAGE],
            "sources": sources,
            "history": history[:DETAIL_PAGE],
            "evidenceOffset": offset,
            "evidenceLimit": DETAIL_PAGE,
            "moreEvidence": max(len(selections), len(source_map)) > offset + DETAIL_PAGE or len(history) > DETAIL_PAGE,
        }

    def _workspace(
        self,
        conn: sqlite3.Connection,
        state: dict[str, Any],
        *,
        limit: int = 100,
        offset: int = 0,
        moved: bool | None = None,
    ) -> dict[str, Any]:
        rows = self._rows(conn)
        matching = self._matching_rows(state, rows)
        ordered = self._ordered(matching, state["sort"])
        total = len(ordered)
        page = ordered[offset : offset + limit]
        pending = [
            row["candidateId"]
            for row in self._ordered(rows, state["sort"])
            if row["state"] in UNPROCESSED_STATES
        ]
        dates = sorted(
            {entry["importDate"] for row in rows for entry in row["selections"]},
            reverse=True,
        )
        baseline = self._matching_rows(state, rows, ignore_scope=True)
        counts = state_counts(row["state"] for row in baseline)
        current_id = self._current_id(state)
        current = self._detail(conn, current_id) if current_id else None
        in_filter = current is not None and any(
            row["candidateId"] == current["candidateId"] for row in ordered
        )
        round_stats = {
            "viewed": len(path.candidate_steps(state["path"])),
            "processed": sum(
                1
                for cid in path.candidate_steps(state["path"])
                if (found := next((row for row in rows if row["candidateId"] == cid), None)) is not None
                and found["state"] not in UNPROCESSED_STATES
            ),
            "remaining": sum(1 for row in rows if row["state"] in UNPROCESSED_STATES),
        }
        payload: dict[str, Any] = {
            "items": [self._row_view(row) for row in page],
            "pendingPosition": pending.index(current_id) + 1 if current_id in pending else None,
            "pendingTotal": len(pending),
            "total": total,
            "selectionToken": sha256_text(canonical_json([(row["candidateId"], row["revision"]) for row in ordered])),
            "skipActionSupported": True,
            "limit": limit,
            "offset": offset,
            "dates": dates,
            "filters": state["filters"],
            "search": state["search"],
            "result": state["result"],
            "sort": state["sort"],
            "current": current,
            "cursor": state["cursor"],
            "navigationRevision": state["navigationRevision"],
            "ended": self._at_end(state),
            "inFilter": in_filter,
            "hasNext": self._has_next(rows, state),
            "counts": counts,
            "round": round_stats,
            "nextStep": _queue_next_step(current, ordered, state, counts),
        }
        if moved is not None:
            payload["moved"] = moved
        return payload

    @staticmethod
    def _row_view(row: dict[str, Any]) -> dict[str, Any]:
        """去掉只供筛选使用的内部字段，保持界面行形状稳定。"""
        payload = {
            key: row[key]
            for key in (
                "candidateId",
                "securityId",
                "code",
                "exchange",
                "name",
                "observed",
                "state",
                "queueOrder",
                "firstSeenAt",
                "lastActionAt",
                "lastAction",
                "viewedAt",
                "revision",
                "firstSelectedOn",
                "lastSelectedOn",
                "selectionCount",
                "sourceCount",
                "close",
                "changePct",
                "quoteTradeDate",
            )
        }
        if "matchedSelectedOn" in row:
            payload["matchedSelectedOn"] = row["matchedSelectedOn"]
        return payload

    def _name(self, candidate_id: str) -> str:
        code, _ = _split_id(candidate_id)
        return self._catalog.names_for([candidate_id]).get(candidate_id, code)


def _action_items(raw: object) -> list[dict[str, Any]]:
    if not isinstance(raw, list) or not raw:
        raise invalid("items 必须是非空数组")
    if len(raw) > MAX_CANDIDATE_ACTION_ITEMS:
        raise invalid(f"一次最多处理 {MAX_CANDIDATE_ACTION_ITEMS} 只股票")
    items = []
    seen: set[str] = set()
    for entry in raw:
        if not isinstance(entry, dict):
            raise invalid("items 的每一项必须是对象")
        candidate_id = _candidate_id(entry.get("candidateId"))
        if candidate_id in seen:
            raise invalid(f"items 里重复出现候选项：{candidate_id}")
        seen.add(candidate_id)
        expected = entry.get("expectedRevision")
        if isinstance(expected, bool) or not isinstance(expected, int) or expected < 0:
            raise invalid("expectedRevision 必须是非负整数")
        items.append({"candidateId": candidate_id, "expectedRevision": expected})
    return items


def _candidate_id(raw: object, *, field: str = "candidateId") -> str:
    if not isinstance(raw, str) or not raw.strip() or len(raw) > 64:
        raise invalid(f"{field} 必须是非空字符串（最多 64 字符）")
    return raw.strip()


def _int(raw: object, name: str, low: int, high: int, default: int | None) -> int:
    if raw is None:
        if default is None:
            raise invalid(f"缺少 {name}")
        return default
    if isinstance(raw, bool) or not isinstance(raw, int):
        raise invalid(f"{name} 必须是整数")
    if raw < low or raw > high:
        raise invalid(f"{name} 必须在 {low}..{high} 之间")
    return raw


def _split_id(security_id: str) -> tuple[str, str]:
    code, _, exchange = security_id.partition(".")
    return code, exchange


def _gate(action: str, state: str) -> tuple[str, str] | None:
    """状态门：返回 (错误码, 说明) 或 None。"""
    if action == "reclassify":
        if state in UNPROCESSED_STATES:
            return (protocol.ERR_STATE_CONFLICT, "已在待归类池，无需重新归类")
        return None
    if state not in UNPROCESSED_STATES:
        if action == "later":
            return (protocol.ERR_STATE_CONFLICT, "已处理的候选项不能稍后处理")
        return (protocol.ERR_STATE_CONFLICT, "已处理的候选项需要先主动重新归类，才能再次归类")
    return None


def _result(
    candidate_id: str,
    code: str,
    name: str,
    *,
    candidate: dict[str, Any] | None = None,
    error: tuple[str, str] | None = None,
) -> dict[str, Any]:
    return {
        "candidateId": candidate_id,
        "code": code,
        "name": name,
        "success": error is None,
        "state": None if candidate is None else candidate["state"],
        "revision": None if candidate is None else candidate["revision"],
        "error": None if error is None else {"code": error[0], "message": error[1]},
    }


def _state_label(state: str) -> str:
    return {
        PENDING_STATE: "待归类",
        "later": "稍后处理",
        DISMISSED_STATE: "暂不关注",
        "cleared": "已清理",
        "observed": "已观察",
        "skipped": "已跳过",
    }.get(state, state)


def _act_next_step(action: str, succeeded: int, failed: int) -> str:
    if failed:
        return (
            f"{failed} 只没有处理：状态已变化或当前状态不允许该动作。"
            "请刷新队列后重试失败的项。"
        )
    if action == "reclassify":
        return f"已重新归类 {succeeded} 只，队列位置调到队首，历次处理记录保留。"
    return f"已处理 {succeeded} 只。"


def _queue_next_step(
    current: dict[str, Any] | None,
    ordered: list[dict[str, Any]],
    state: dict[str, Any],
    counts: dict[str, int],
) -> str:
    if not ordered and not current:
        if counts["unprocessed"] == 0 and counts["processed"] == 0:
            return "还没有候选：先在「导入」里提交一个来源，发布成功后这里会出现待归类候选。"
        return "当前筛选没有匹配的候选；可以调整筛选或清除条件。"
    if current is None and ordered:
        return "从左侧选择一只股票开始归类。"
    return "完成本次归类或稍后处理后会沿本轮路径前进；到路径末端显示本轮结束。"

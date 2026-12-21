"""候选归类服务：工作队列、筛选、状态门、处理记录与两轮恢复。

规则来自 [Spec Q1–Q14、Q19–Q46](../../.scratch/2026-12-13-stock-chart-navigation/spec.md)：

- 工作队列是**固定名单**：应用筛选或排序、开始最新归类、进入下一轮时重新生成；
  归类期间成员和顺序不变，状态、观察关系、行情和查看标记照常更新（Q7）；
- 默认工作队列取最近一个有效导入日的全部候选，按当日首次有效导入批次倒序、
  同批按代码升序（Q19/Q43）；界面不提供整库浏览入口（摘要的历史积压入口除外）；
- 每轮只有一个当前位置，前进、回退按相邻位置移动，不跳过已查看项（Q1/Q3）；
- 只有当前股票的单股归类决定成功后才自动前进；队尾按 Q25/Q26 决定自动进入
  下一轮、提示「继续处理」或提示完成；
- 每个宿主 Profile 保存当前轮和至多一份上一轮快照，支持双向切换（Q9/Q27/Q28/Q30）；
- 查看标记只属于所属工作队列，打开详情才标记（Q11/Q12）。

读取不改变位置；需要建立队列时由读取命令补一次生成。动作、队列位置与回执在
同一事务提交。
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
from ..observation.performance import add_group_start_dates, latest_observation_quotes
from ..securities import SecurityCatalog
from ..storage import Storage
from ..timekit import beijing_day, utc_stamp
from . import queue, store
from .models import (
    ACTIONS,
    BACKLOG_WARNING_THRESHOLD,
    DEFAULT_FILTERS,
    DEFAULT_SORT,
    HISTORY_ACTIONS,
    MAX_CANDIDATE_ACTION_ITEMS,
    MAX_QUEUE_ROWS,
    OBSERVED_STATE,
    PENDING_STATE,
    SORT_COLUMNS,
    TARGET_STATES,
    UNPROCESSED_STATES,
    invalid,
    normalize_filters,
    normalize_search,
    normalize_sort,
    state_rank,
)

COMMAND_ACT = "candidate.act"
COMMAND_NAVIGATE = "candidate.navigate"
COMMAND_VIEW = "candidate.view"
COMMAND_FILTER = "candidate.filter"
COMMAND_START = "candidate.start"
COMMAND_ROUND = "candidate.round"
# 工作台（人工）actor；Agent 写入用会话身份，不能凭它触发 Q29 追加。
WEB_ACTOR = "web-panel"
DETAIL_PAGE = 100
DEFAULT_PAGE = 100
SCROLL_HINT = 2


def public_browse_result(result: dict[str, Any]) -> dict[str, Any]:
    """读回浏览回执：旧版把整份待归类池放进 ``pending``，重放时只投影当前事实。"""
    if "pending" not in result:
        return result
    projected = dict(result)
    projected.pop("pending", None)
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
        now = self._clock()
        if allowed is not None or payload.get("research") is True:
            with self._storage.transaction(read_only=True) as conn:
                return self._scoped_queue(conn, allowed, payload, limit=limit, offset=offset)
        with self._storage.transaction(read_only=True) as conn:
            raw = store.view_state(conn, viewer)
            if raw is not None and raw["queue"] is not None:
                state = self._state_from_raw(conn, raw)
                result = self._workspace(conn, state, limit=limit, offset=offset, now=now)
                result["initialized"] = True
                return result
        with self._storage.transaction() as conn:
            state = self._load_state(conn, persist=True, now=now, viewer=viewer)
            result = self._workspace(conn, state, limit=limit, offset=offset, now=now)
            # 这次读取才建立工作队列：导入页的「开始归类」据此直接生成最新队列（Q21）。
            result["initialized"] = False
            return result

    def _scoped_queue(
        self, conn: sqlite3.Connection, allowed: set[str] | None, payload: dict[str, Any],
        *, limit: int, offset: int,
    ) -> dict[str, Any]:
        """研究查询可明确限定证券集合：不读写工作队列位置。"""
        filters = normalize_filters(payload.get("filters"))
        sort = normalize_sort(payload.get("sort"))
        search = normalize_search(payload.get("search"))
        states = payload.get("states", [])
        if not isinstance(states, list) or any(not isinstance(state, str) for state in states):
            raise invalid("states 必须是候选状态数组")
        rows = [
            row for row in self._rows(conn)
            if (allowed is None or row["securityId"] in allowed) and (not states or row["state"] in states)
        ]
        matching = self._matching(rows, filters, search=search, today=beijing_day(self._clock()))
        ordered = self._ordered(matching, sort)
        page = ordered[offset : offset + limit]
        return {
            "items": [self._row_view(row) for row in page],
            "total": len(ordered), "offset": offset, "limit": limit,
            "filters": filters, "search": search, "sort": sort,
        }

    def read_detail(
        self, payload: dict[str, Any] | None = None, *, viewer: str | None = None
    ) -> dict[str, Any]:
        payload = payload or {}
        candidate_id = _candidate_id(payload.get("candidateId"))
        offset = _int(payload.get("offset"), "offset", 0, 1_000_000, 0)
        with self._storage.transaction(read_only=True) as conn:
            detail = self._detail(conn, candidate_id, offset=offset)
            if detail is None:
                raise DomainError(protocol.ERR_NOT_FOUND, f"候选项不存在：{candidate_id}")
            raw = store.view_state(conn, viewer)
            state = self._state_from_raw(conn, raw) if raw is not None and raw["queue"] is not None else None
            if state is not None:
                active = state["queue"][state["queue"]["phase"]]
                detail["viewed"] = candidate_id in queue.viewed_set(active)
            else:
                detail["viewed"] = False
        return detail

    def read_security_detail(self, payload: dict[str, Any]) -> dict[str, Any]:
        security_id = _candidate_id(payload.get("securityId"), field="securityId")
        offset = _int(payload.get("offset"), "offset", 0, 1_000_000, 0)
        with self._storage.transaction(read_only=True) as conn:
            candidate = store.candidate_by_security(conn, security_id)
            if candidate is None:
                raise DomainError(protocol.ERR_NOT_FOUND, f"证券尚未导入：{security_id}")
            if payload.get("records") == "imports":
                return {"offset": offset, "limit": 10, **store.import_days(conn, security_id, offset, 10)}
            if payload.get("records") == "observation":
                changes = observation_store.membership_changes(conn, security_id)
                return {"offset": offset, "limit": 15, "total": len(changes), "changes": changes[offset:offset + 15]}
            detail = self._detail_view(conn, candidate, offset=offset, include_quote=False)
            if offset == 0:
                days = market_store.trade_dates(conn)
                months = market_store.calendar_months(conn)
                add_group_start_dates(detail["groups"], days, months)
                quote = latest_observation_quotes(conn, [security_id], days, months).get(security_id)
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

    # --- 命令 ---

    @staticmethod
    def _mark_viewed(conn: sqlite3.Connection, active: queue.Round, candidate_id: str, now: datetime) -> None:
        """同步记录本轮已查看标记和证券的最近查看时间。"""
        queue.mark_viewed(active, candidate_id)
        store.mark_viewed(conn, candidate_id, utc_stamp(now))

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
        """在当前工作队列内定位一只股票（列表点选、前进/回退之外的显式定位）。"""
        candidate_id = _candidate_id(payload.get("candidateId"))
        expected_revision = _optional_int(payload.get("expectedRevision"), "expectedRevision")
        compact = payload.get("compact") is True
        with self._storage.transaction() as conn:
            state = self._load_state(conn, persist=True, now=now, viewer=viewer)
            if expected_revision is not None and expected_revision != state["navigationRevision"]:
                raise DomainError(protocol.ERR_STATE_CONFLICT, "工作队列位置已变化，请刷新后定位")
            active = self._active(state)
            members = active["members"]
            if candidate_id not in members:
                raise DomainError(
                    protocol.ERR_NOT_FOUND,
                    f"{candidate_id} 不在当前工作队列；查找仅限当前队列，整库请用工作台全局搜索",
                )
            queue.open_at(active, members.index(candidate_id))
            self._mark_viewed(conn, active, candidate_id, now)
            state["navigationRevision"] += 1
            store.save_view_state(conn, state, utc_stamp(now), viewer)
            # 回执就是界面要采用的下一页：定位可能跨页，按新位置所在页返回，
            # 避免前端再读一次同一页或在跨页时先跳回第一页。
            result = self._workspace(conn, state, now=now, offset=None, light=compact)
            if compact:
                result["compact"] = True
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
        """应用筛选/排序（重新生成工作队列）或只改队列内查找（不生成新队列）。"""
        with self._storage.transaction() as conn:
            state = self._load_state(conn, persist=True, now=now, viewer=viewer)
            before_filters = dict(state["filters"])
            before_sort = dict(state["sort"])
            if "filters" in payload:
                state["filters"] = normalize_filters(payload.get("filters"))
            if "filterPatch" in payload:
                patch = payload["filterPatch"]
                if not isinstance(patch, dict) or "filters" in payload:
                    raise invalid("filterPatch 必须是对象，且不能与 filters 同时提交")
                state["filters"] = normalize_filters({**state["filters"], **patch})
            if "sort" in payload:
                state["sort"] = normalize_sort(payload.get("sort"))
            refresh = payload.get("refresh", False)
            if not isinstance(refresh, bool):
                raise invalid("refresh 必须是布尔值")
            regenerated = (
                state["filters"] != before_filters
                or state["sort"] != before_sort
                or state["queue"] is None
                # 摘要入口再次点击时按最新状态重新生成成员（Q10）。
                or refresh
            )
            state["navigationRevision"] += 1
            if regenerated:
                state["search"] = ""
                self._generate(conn, state, now=now)
            if "search" in payload:
                search = normalize_search(payload.get("search"))
                active = self._active(state)
                data = state["queue"]
                if search and not state["search"]:
                    data["searchOrigin"] = queue.current_id(active)
                elif not search and state["search"]:
                    origin = data.pop("searchOrigin", None)
                    if origin in active["members"]:
                        queue.open_at(active, active["members"].index(origin))
                if search != state["search"]:
                    data["selectionRevision"] = state["navigationRevision"]
                state["search"] = search
            store.save_view_state(conn, state, utc_stamp(now), viewer)
            result = self._workspace(conn, state, now=now, offset=0 if regenerated else None)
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
        """沿固定名单前后移动一位；到边界停住，不跳过、不换轮。"""
        direction = payload.get("direction")
        if direction not in ("previous", "next"):
            raise invalid("direction 必须是 previous 或 next")
        mark_viewed = payload.get("markViewed", False)
        if not isinstance(mark_viewed, bool):
            raise invalid("markViewed 必须是布尔值")
        expected_cursor = _optional_int(payload.get("expectedCursor"), "expectedCursor")
        expected_revision = _optional_int(payload.get("expectedRevision"), "expectedRevision")
        compact = payload.get("compact") is True
        with self._storage.transaction() as conn:
            state = self._load_state(conn, persist=True, now=now, viewer=viewer)
            active = self._active(state)
            if (
                expected_revision is not None and expected_revision != state["navigationRevision"]
            ) or (expected_cursor is not None and expected_cursor != active["cursor"]):
                # 迟到或重复的导航：不改动位置，只回报当前真实位置与所在页。
                result = self._workspace(conn, state, now=now, offset=None, moved=False, light=compact)
                if compact:
                    result["compact"] = True
                self._record(conn, request_id, actor_id, fingerprint, COMMAND_NAVIGATE, result, now)
                return result
            moved = queue.move(active, direction)
            if moved:
                # 只有界面确实打开了详情（card 模式）时才标记已查看（Q12）。
                if mark_viewed and (current := queue.current_id(active)) is not None:
                    self._mark_viewed(conn, active, current, now)
                state["navigationRevision"] += 1
            store.save_view_state(conn, state, utc_stamp(now), viewer)
            result = self._workspace(conn, state, now=now, offset=None, moved=moved, light=compact)
            if compact:
                result["compact"] = True
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_NAVIGATE, result, now)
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

        单股与批量共用同一入口：状态门、版本核对、处理记录只有一份实现。
        只有**当前股票**的单股动作成功后才按 Q35 自动前进。
        """
        action = payload.get("action")
        if action not in ACTIONS:
            raise invalid(f"action 必须是 {', '.join(ACTIONS)} 之一")
        mode = payload.get("mode", "batch")
        if mode not in ("single", "batch"):
            raise invalid("mode 必须是 single 或 batch")
        mark_viewed = payload.get("markViewed", False)
        if not isinstance(mark_viewed, bool):
            raise invalid("markViewed 必须是布尔值")
        items = _action_items(payload.get("items"))
        with self._storage.transaction() as conn:
            state = self._load_state(conn, persist=True, now=now, viewer=viewer)
            active = self._active(state)
            stamp = utc_stamp(now)
            results: list[dict[str, Any]] = []
            observed = store.observed_ids(conn) if action == "dismiss" else set()
            for item in items:
                candidate_id = item["candidateId"]
                code, _ = _split_id(candidate_id)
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
                saved = state["queue"].get("completedStates", {})
                if action == "reclassify" and candidate_id in saved and actor_id == WEB_ACTOR:
                    # 用户主动重新归类才解除旧结果。跨日已重开的股票不重复写处理记录。
                    del saved[candidate_id]
                    if candidate["state"] in UNPROCESSED_STATES:
                        results.append(_result(candidate_id, code, name, candidate=candidate))
                        continue
                gate = _gate(action, candidate["state"])
                if gate is None and action == "dismiss" and candidate["securityId"] in observed:
                    gate = (protocol.ERR_STATE_CONFLICT, "证券仍在观察组，请使用「移出观察」完成归类")
                if gate is not None:
                    results.append(_result(candidate_id, code, name, candidate=candidate, error=gate))
                    continue
                target = TARGET_STATES[action]
                history = HISTORY_ACTIONS[action]
                store.update_candidate(
                    conn, candidate_id, state=target, last_action_at=stamp, last_action=history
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
            advance = self._after_actions(
                conn, state, action, results, now=now, single=mode == "single",
                user_initiated=actor_id == WEB_ACTOR, mark_viewed=mark_viewed,
            )
            store.save_view_state(conn, state, stamp, viewer)
            result = {
                "requestId": request_id,
                "action": action,
                "results": results,
                "succeeded": sum(1 for row in results if row["success"]),
                "failed": sum(1 for row in results if not row["success"]),
                "nextStep": _act_next_step(action, results),
                "advance": advance,
            }
            # 自动前进后的当前页：跨页时直接给出新页，同页时与当前页一致，
            # 正常单股决定不需要再读一次队列（03c）。
            result["queue"] = self._workspace(conn, state, now=now, offset=None)
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_ACT, result, now)
            return result

    def start(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
        *,
        viewer: str | None = None,
    ) -> dict[str, Any]:
        """开始最新归类：清除条件、恢复默认排序并生成最近有效导入日的队列（Q21/Q23）。"""
        with self._storage.transaction() as conn:
            state = self._load_state(conn, persist=True, now=now, viewer=viewer)
            state["filters"] = _default_filters()
            state["sort"] = dict(DEFAULT_SORT)
            state["search"] = ""
            state["navigationRevision"] += 1
            self._generate(conn, state, now=now)
            store.save_view_state(conn, state, utc_stamp(now), viewer)
            result = self._workspace(conn, state, now=now, offset=0)
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_START, result, now)
            return result

    def round(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
        *,
        viewer: str | None = None,
    ) -> dict[str, Any]:
        """轮次切换：生成下一轮、回看上一轮、返回当前轮（Q25–Q29）。"""
        action = payload.get("action")
        if action not in ("next", "continue", "previous", "return"):
            raise invalid("action 必须是 next、continue、previous 或 return")
        with self._storage.transaction() as conn:
            state = self._load_state(conn, persist=True, now=now, viewer=viewer)
            data = state["queue"]
            active = self._active(state)
            if action in ("next", "continue"):
                if data["phase"] != "current":
                    raise DomainError(protocol.ERR_STATE_CONFLICT, "回看上一轮期间不能生成下一轮")
                if active["members"] and active["cursor"] != len(active["members"]) - 1:
                    raise DomainError(protocol.ERR_STATE_CONFLICT, "只有队尾才能进入下一轮")
                self._next_round(conn, state)
            elif action == "previous":
                if data["previous"] is None:
                    raise DomainError(protocol.ERR_STATE_CONFLICT, "没有可回看的上一轮")
                if data["phase"] == "previous":
                    raise DomainError(protocol.ERR_STATE_CONFLICT, "已经在回看上一轮；可以返回当前轮")
                data["phase"] = "previous"
                data["append"] = []
            else:
                if data["phase"] != "previous":
                    raise DomainError(protocol.ERR_STATE_CONFLICT, "当前已经在当前轮")
                self._return_to_current(conn, state)
            self._round_changed(state)
            store.save_view_state(conn, state, utc_stamp(now), viewer)
            result = self._workspace(conn, state, now=now, offset=None)
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_ROUND, result, now)
            return result

    # --- 决策后的前进（单股动作与观察动作共用） ---

    def after_decision(
        self,
        conn: sqlite3.Connection,
        candidate_id: str,
        *,
        now: datetime,
        viewer: str | None = None,
        advance: bool = True,
        mark_viewed: bool = False,
    ) -> dict[str, Any] | None:
        """一只股票成功完成归类后的位置处理，供 Observation 在同一事务里调用。

        只有目标就是当前股票的单股决定才前进；批量与非当前股不改位置（Q35）。
        回看上一轮期间只在本轮名单内前进，不触发下一轮（Q28）。Agent 写入不改人工
        队列位置，由调用方传 `advance=False`。
        """
        if not advance:
            return None
        raw = store.view_state(conn, viewer)
        if raw is None or raw["queue"] is None:
            return None
        state = self._state_from_raw(conn, raw)
        if queue.current_id(self._active(state)) != candidate_id:
            return None
        advance = self._advance_after_decision(conn, state, candidate_id, viewed_at=now if mark_viewed else None)
        store.save_view_state(conn, state, utc_stamp(now), viewer)
        return {
            "advance": advance,
            "queue": self._workspace(conn, state, now=now, offset=None),
        }

    def _advance_after_decision(
        self, conn: sqlite3.Connection, state: dict[str, Any], candidate_id: str, *, viewed_at: datetime | None
    ) -> dict[str, Any] | None:
        active = self._active(state)
        if queue.current_id(active) != candidate_id:
            # 非当前股票：只更新业务状态，不改变位置与查看标记（Q35）。
            return None
        revision = state["navigationRevision"]
        advance = self._advance_current(conn, state)
        if viewed_at is not None and state["navigationRevision"] != revision:
            # 自动换轮时应标记新一轮的首只，保留上一轮的查看快照。
            active = self._active(state)
            current = queue.current_id(active)
            if current is not None and current not in queue.viewed_set(active):
                self._mark_viewed(conn, active, current, viewed_at)
        return advance

    def _advance_current(self, conn: sqlite3.Connection, state: dict[str, Any]) -> dict[str, Any]:
        data = state["queue"]
        active = self._active(state)
        if data["phase"] == "previous":
            # 回看期间只沿原名单前进，停在末只也不换轮。
            if queue.move(active, "next"):
                state["navigationRevision"] += 1
            return {"kind": "previous"}
        left = queue.remaining(active, self._state_of(conn, data))
        # 最后一只待归类证券可能在队列中间。完成时保留位置，不打开或标记下一只。
        if left == 0:
            active["continue"] = False
            return {"kind": "done", "remaining": 0}
        started = active.get("startedRemaining")
        started = left if not isinstance(started, int) else started
        if queue.move(active, "next"):
            state["navigationRevision"] += 1
            return {"kind": "next"}
        # 队尾仍有待归类证券：自动换轮或提示继续处理。
        if left < started:
            self._next_round(conn, state)
            self._round_changed(state)
            return {"kind": "round", "remaining": left}
        active["continue"] = True
        return {"kind": "continue", "remaining": left}

    def _after_actions(
        self,
        conn: sqlite3.Connection,
        state: dict[str, Any],
        action: str,
        results: list[dict[str, Any]],
        *,
        now: datetime,
        single: bool = False,
        user_initiated: bool = True,
        mark_viewed: bool = False,
    ) -> dict[str, Any] | None:
        """批量/单股动作结束后的位置：只处理成功的项。

        `single` 由界面显式声明；批量里只有一只（或 Agent 写入）不自动前进（Q5/Q35）。
        """
        data = state["queue"]
        succeeded = [row["candidateId"] for row in results if row["success"]]
        if data["phase"] == "previous" and action == "reclassify" and user_initiated:
            for candidate_id in succeeded:
                if candidate_id in data["previous"]["members"] and candidate_id not in data["append"]:
                    data["append"].append(candidate_id)
        if action == "reclassify" or not single:
            return None
        if len(results) == 1 and succeeded:
            return self._advance_after_decision(
                conn, state, succeeded[0], viewed_at=now if mark_viewed and user_initiated else None,
            )
        return None

    # --- 队列生成与轮次 ---

    def _generate(
        self, conn: sqlite3.Connection, state: dict[str, Any], *, now: datetime
    ) -> None:
        rows = self._rows(conn, quotes=self._quote_sort(state["sort"]))
        scoped = self._scope(rows, state["filters"])
        matching = self._matching(scoped, state["filters"], search="", today=beijing_day(now))
        ordered = self._ordered(matching, state["sort"])
        members = [row["candidateId"] for row in ordered]
        remaining = sum(1 for row in ordered if row["state"] in UNPROCESSED_STATES)
        current = queue.new_round(members, started_remaining=remaining)
        if members:
            queue.open_at(current, 0)
        state["queue"] = {
            "current": current, "previous": None, "phase": "current", "append": [],
            "selectionRevision": state["navigationRevision"],
        }

    @staticmethod
    def _round_changed(state: dict[str, Any]) -> None:
        # 查找起点和勾选只属于切换前的名单。
        state["search"] = ""
        state["queue"].pop("searchOrigin", None)
        state["navigationRevision"] += 1
        state["queue"]["selectionRevision"] = state["navigationRevision"]

    def _next_round(self, conn: sqlite3.Connection, state: dict[str, Any]) -> None:
        """把当前轮里仍待归类的证券按原顺序收成下一轮，旧轮保存为上一轮快照（Q8/Q27）。"""
        data = state["queue"]
        current = data["current"]
        state_of = self._state_of(conn, data)
        members = queue.remaining_members(current, state_of)
        new_round = queue.new_round(members, started_remaining=len(members))
        if members:
            queue.open_at(new_round, 0)
        data["previous"] = current
        data["current"] = new_round
        data["phase"] = "current"
        data["append"] = []

    def _return_to_current(self, conn: sqlite3.Connection, state: dict[str, Any]) -> None:
        """返回当前轮：把本次回看期间重新归类、仍待归类且不在当前轮的证券追加到末尾（Q29）。"""
        data = state["queue"]
        current = data["current"]
        state_of = self._state_of(conn, data)
        current["members"] = queue.append_candidates(
            current["members"], data.get("append", []), state_of
        )
        data["phase"] = "current"
        data["append"] = []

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
        if raw is None or raw["queue"] is None:
            # 首次升级或首次打开：不带入旧浏览路径和全局查看标记，生成最新默认工作队列（Q45）。
            state = self._initial_state()
            self._generate(conn, state, now=now or self._clock())
            if persist:
                store.save_view_state(conn, state, utc_stamp(now or self._clock()), viewer)
            return state
        return self._state_from_raw(conn, raw)

    def _state_from_raw(self, conn: sqlite3.Connection, raw: dict[str, Any]) -> dict[str, Any]:
        exists = store.candidate_ids(conn)
        data = raw["queue"] if isinstance(raw["queue"], dict) else {}
        current = queue.normalize_round(data.get("current"), exists=lambda cid: cid in exists)
        previous = queue.normalize_round(data.get("previous"), exists=lambda cid: cid in exists)
        phase = "previous" if data.get("phase") == "previous" and previous is not None else "current"
        append = data.get("append")
        appended = [item for item in append if isinstance(item, str)] if isinstance(append, list) else []
        return {
            "filters": normalize_filters(raw["filters"]),
            "search": str(raw["search"] or ""),
            "sort": normalize_sort(raw["sort"]),
            "queue": {
                "current": current or queue.new_round([]),
                "previous": previous,
                "phase": phase,
                "append": appended,
                "searchOrigin": data.get("searchOrigin"),
                "selectionRevision": data.get("selectionRevision", 0),
                "completedStates": store.completed_states(conn, data, current["members"], raw["updatedAt"]) if current else {},
            },
            "navigationRevision": int(raw["navigationRevision"]),
        }

    @staticmethod
    def _initial_state() -> dict[str, Any]:
        return {
            "filters": _default_filters(),
            "search": "",
            "sort": dict(DEFAULT_SORT),
            "queue": {
                "current": queue.new_round([]),
                "previous": None,
                "phase": "current",
                "append": [],
            },
            "navigationRevision": 0,
        }

    @staticmethod
    def _active(state: dict[str, Any]) -> dict[str, Any]:
        return state["queue"][state["queue"]["phase"]]

    def _state_of(self, conn: sqlite3.Connection, data: dict[str, Any]) -> queue.StateOf:
        """成员当前状态；不在候选表里的成员按已不存在处理。"""
        states = {row["candidateId"]: row["state"] for row in store.candidates(conn)}
        states.update(data.get("completedStates", {}))
        return lambda candidate_id: states.get(candidate_id)

    # --- 筛选与排序 ---

    def _scope(self, rows: list[dict[str, Any]], filters: dict[str, object]) -> list[dict[str, Any]]:
        """无日期且非整库入口时，工作队列只取最近一个有效导入日的候选（Q19）。"""
        if filters["importDate"] is not None or filters["library"]:
            return rows
        latest = max(
            (entry["importDate"] for row in rows for entry in row["selections"]), default=None
        )
        if latest is None:
            return []
        return [row for row in rows if row["lastSelectedOn"] == latest]

    def _matching(
        self, rows: list[dict[str, Any]], filters: dict[str, object], *, search: str, today: str
    ) -> list[dict[str, Any]]:
        states = filters["states"]
        observation = filters["observation"]
        start = filters["importDate"]
        end = filters.get("importDateEnd", start)
        backlog = filters["backlog"]
        needle = search.strip().casefold()
        matched: list[dict[str, Any]] = []
        for row in rows:
            if row["state"] not in states:
                continue
            if backlog and not _is_backlog(row, today):
                continue
            if observation != "all" and row["observed"] != (observation == "member"):
                continue
            if needle and needle not in row["code"].casefold() and needle not in row["name"].casefold():
                continue
            if start is not None:
                days = [entry["importDate"] for entry in row["selections"] if start <= entry["importDate"] <= end]
                if not days:
                    continue
                row = {**row, "matchedSelectedOn": days[-1]}
            matched.append(row)
        return matched

    def _ordered(self, rows: list[dict[str, Any]], sort: dict[str, str]) -> list[dict[str, Any]]:
        column = sort["column"]
        direction = sort["direction"]
        if column not in SORT_COLUMNS or column == "queue":
            return self._base_order(rows)
        if column == "state":
            ordered = sorted(
                rows, key=lambda row: (state_rank(row["state"]), row["code"], row["securityId"])
            )
            return list(reversed(ordered)) if direction == "desc" else ordered
        if column == "lastSelectedOn" and rows and "matchedSelectedOn" in rows[0]:
            column = "matchedSelectedOn"
        if column == "name":
            present = [row for row in rows if row["name"]]
            missing = [row for row in rows if not row["name"]]
            present.sort(key=lambda row: (row["name"], row["code"]), reverse=direction == "desc")
            return present + missing
        if column == "code":
            return sorted(rows, key=lambda row: (row["code"], row["exchange"]), reverse=direction == "desc")
        if column == "observed":
            ordered = sorted(rows, key=lambda row: (bool(row["observed"]), row["code"]))
            return list(reversed(ordered)) if direction == "desc" else ordered
        present = [row for row in rows if row.get(column) is not None]
        missing = [row for row in rows if row.get(column) is None]
        present.sort(key=lambda row: (row[column], row["code"]), reverse=direction == "desc")
        return present + missing

    @staticmethod
    def _base_order(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """默认顺序：最近入选日的新批次在前，同批按代码升序（Q43）。

        每个候选取它最近一次有效导入的批次（`daily_selections` 同日只记首次导入），
        因此同日重复导入不会改变它的位置；归类状态与查看标记不参与。
        """
        by_code = sorted(rows, key=lambda row: (row["code"], row["exchange"]))
        return sorted(
            by_code,
            key=lambda row: (
                row["lastSelectedOn"] or "",
                row["lastSelectedAt"] or "",
                row["lastBatchId"] or "",
            ),
            reverse=True,
        )

    # --- 装配 ---

    @staticmethod
    def _quote_sort(sort: dict[str, str]) -> bool:
        return sort["column"] in ("close", "changePct")

    def _rows(self, conn: sqlite3.Connection, *, quotes: bool = True) -> list[dict[str, Any]]:
        """轻量行：渲染列表与筛选所需字段；来源明细与处理记录只进详情。"""
        candidates = store.candidates(conn)
        selections = store.selections(conn)
        source_counts = store.source_counts(conn)
        observed = store.observed_ids(conn)
        names = self._catalog.names_for([candidate["securityId"] for candidate in candidates])
        prices = market_store.latest_closes(conn, [candidate["securityId"] for candidate in candidates]) if quotes else {}
        rows = []
        for candidate in candidates:
            candidate_id = candidate["candidateId"]
            picks = selections.get(candidate_id, [])
            rows.append({
                **self._base_view(
                    candidate,
                    selections=picks,
                    source_count=source_counts.get(candidate["securityId"], 0),
                    name=names.get(candidate["securityId"], ""),
                    observed=candidate["securityId"] in observed,
                ),
                **prices.get(candidate["securityId"], {"close": None, "changePct": None, "quoteTradeDate": None}),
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
        latest = selections[-1] if selections else None
        return {
            **candidate,
            "code": code,
            "exchange": exchange,
            "name": name,
            "observed": observed,
            "selections": selections,
            "selectionCount": len(selections),
            "firstSelectedOn": selections[0]["importDate"] if selections else None,
            "lastSelectedOn": latest["importDate"] if latest else None,
            "lastSelectedAt": latest["selectedAt"] if latest else None,
            "lastBatchId": latest["batchId"] if latest else None,
            "sourceCount": source_count,
        }

    def _detail(self, conn: sqlite3.Connection, candidate_id: str, *, offset: int = 0) -> dict[str, Any] | None:
        candidate = store.candidate(conn, candidate_id)
        if candidate is None:
            return None
        detail = self._detail_view(conn, candidate, offset=offset)
        if offset == 0 and detail["groups"]:
            add_group_start_dates(detail["groups"], market_store.trade_dates(conn), market_store.calendar_months(conn))
        return detail

    def _detail_view(
        self, conn: sqlite3.Connection, candidate: dict[str, Any], *, offset: int, include_quote: bool = True
    ) -> dict[str, Any]:
        candidate_id = candidate["candidateId"]
        security_id = candidate["securityId"]
        selections = store.selections(conn, security_id).get(security_id, [])
        source_map = store.sources(conn, security_id).get(security_id, [])
        batches = store.batches(conn, security_id)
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

    def _light_rows(self, conn: sqlite3.Connection, *, needle: str) -> list[dict[str, Any]]:
        """导航/查看回执用的轻量行：只要计数、查找与摘要用到的列，不取行情与名字投影。

        `_rows` 的最大开销是给全库取最新收盘（2,000 只约 30 ms）；导航不改变任何
        列表行，回执只回报位置与当前证券，所以这里不去碰它（Q10 的摘要计数仍算全）。
        """
        candidates = store.candidates(conn)
        selections = store.selections(conn)
        names = self._catalog.names_for([row["securityId"] for row in candidates]) if needle else {}
        rows: list[dict[str, Any]] = []
        for candidate in candidates:
            picks = selections.get(candidate["candidateId"], [])
            code, _ = _split_id(candidate["securityId"])
            rows.append({
                **candidate,
                "code": code,
                "name": names.get(candidate["securityId"], ""),
                "selections": picks,
                "lastSelectedOn": picks[-1]["importDate"] if picks else None,
            })
        return rows

    def _workspace(
        self,
        conn: sqlite3.Connection,
        state: dict[str, Any],
        *,
        limit: int = DEFAULT_PAGE,
        offset: int | None = 0,
        now: datetime | None = None,
        moved: bool | None = None,
        light: bool = False,
    ) -> dict[str, Any]:
        """工作队列快照。`light` 不构建本页行（items 为空），其余字段与完整读取一致。

        只给导航/查看这类不改成员、不改状态的回执用；客户端按 `compact` 合并位置。
        """
        now = now or self._clock()
        needle = state["search"].strip().casefold()
        rows = (
            self._light_rows(conn, needle=needle)
            if light
            else self._rows(conn, quotes=self._quote_sort(state["sort"]))
        )
        by_id = {row["candidateId"]: row for row in rows}
        data = state["queue"]
        # 只改变工作队列的展示。全库积压、独立个股查询和新队列仍使用最新业务状态。
        saved = data.get("completedStates", {})
        for cid, decision in saved.items():
            if cid in by_id:
                by_id[cid] = {**by_id[cid], "state": decision}
        phase = data["phase"]
        active = data[phase]
        members = [member for member in active["members"] if member in by_id]
        viewed = queue.viewed_set(active)
        filtered = [
            by_id[member]
            for member in members
            if not needle
            or needle in by_id[member]["code"].casefold()
            or needle in by_id[member]["name"].casefold()
        ]
        total = len(filtered)
        if offset is None:
            offset = self._page_of(filtered, queue.current_id(active), limit)
        page = filtered[offset : offset + limit]
        if light:
            items = []
        else:
            if not self._quote_sort(state["sort"]):
                prices = market_store.latest_closes(conn, [row["securityId"] for row in page])
                page = [
                    {**row, **prices.get(row["securityId"], {"close": None, "changePct": None, "quoteTradeDate": None})}
                    for row in page
                ]
            items = [{**self._row_view(row), "viewed": row["candidateId"] in viewed} for row in page]
        current_id = queue.current_id(active)
        current = self._detail(conn, current_id) if current_id else None
        if current is not None:
            current["viewed"] = current_id in viewed
            if current_id in saved:
                current["state"] = saved[current_id]
        stats = {member: by_id[member] for member in members}
        state_of = lambda candidate_id: (  # noqa: E731 - 成员状态只有这一处投影
            by_id[candidate_id]["state"] if candidate_id in by_id else None
        )
        counts = queue.counts(active, stats, phase=phase)
        current_round = queue.counts(data["current"], {
            member: by_id[member] for member in data["current"]["members"] if member in by_id
        }, phase="current")
        previous = data["previous"]
        backlog = self._backlog(rows, now)
        tail = queue.tail(active, state_of, phase=phase)
        remaining = counts["unprocessed"]
        if phase == "current":
            next_round = {"remaining": remaining} if tail and tail["kind"] == "next-round" else None
        else:
            next_round = None
        hints = [
            by_id[member]["securityId"]
            for member in members[active["cursor"] + 1 : active["cursor"] + 1 + SCROLL_HINT]
            if member in by_id
        ]
        payload: dict[str, Any] = {
            "items": items,
            "total": total,
            "queueTotal": len(members),
            "offset": offset,
            "limit": limit,
            "initialized": True,
            "filters": state["filters"],
            "search": state["search"],
            "sort": state["sort"],
            "current": current,
            "position": queue.position(active),
            "view": phase,
            "counts": counts,
            "summary": {"queue": current_round, "backlog": backlog},
            "previousRound": _round_brief(previous, state_of),
            "currentRound": _round_brief(data["current"], state_of) if phase == "previous" else None,
            "tail": tail,
            "nextRound": next_round,
            "finished": remaining == 0,
            "hasPrevious": isinstance(active["cursor"], int) and active["cursor"] > 0,
            "hasNext": isinstance(active["cursor"], int) and 0 <= active["cursor"] < len(members) - 1,
            "inFilter": current_id is not None and any(row["candidateId"] == current_id for row in filtered),
            "latestImportDate": None,
            "latestImportTotal": 0,
            "dates": sorted({entry["importDate"] for row in rows for entry in row["selections"]}, reverse=True),
            "navigationRevision": state["navigationRevision"],
            "selectionRevision": data["selectionRevision"],
            "selectionToken": sha256_text(canonical_json(
                [(member, by_id[member]["revision"]) for member in members]
            )),
            "nextSecurityIds": hints,
            "nextStep": _next_step(
                phase, current, total, counts, tail, state["filters"]
            ),
        }
        latest = payload["dates"][0] if payload["dates"] else None
        payload["latestImportDate"] = latest
        if latest is not None:
            payload["latestImportTotal"] = sum(
                1 for row in rows if row["lastSelectedOn"] == latest
            )
        if moved is not None:
            payload["moved"] = moved
        return payload

    @staticmethod
    def _page_of(rows: list[dict[str, Any]], current_id: str | None, limit: int) -> int:
        if current_id is None:
            return 0
        for index, row in enumerate(rows):
            if row["candidateId"] == current_id:
                return (index // limit) * limit
        return 0

    def _backlog(self, rows: Any, now: datetime) -> dict[str, Any]:
        """历史积压：全库最近一次有效入选日早于今天且仍待归类的证券（Q10/Q22）。"""
        today = beijing_day(now)
        pending = later = 0
        for row in rows:
            if not _is_backlog(row, today):
                continue
            if row["state"] == PENDING_STATE:
                pending += 1
            else:
                later += 1
        total = pending + later
        return {
            "total": total,
            "pending": pending,
            "later": later,
            "warn": total > BACKLOG_WARNING_THRESHOLD,
            "threshold": BACKLOG_WARNING_THRESHOLD,
            "today": today,
        }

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
                "firstSeenAt",
                "lastActionAt",
                "lastAction",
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


def _default_filters() -> dict[str, Any]:
    return {
        "states": list(DEFAULT_FILTERS["states"]),
        "observation": DEFAULT_FILTERS["observation"],
        "importDate": None,
        "library": False,
        "backlog": False,
    }


def _is_backlog(row: dict[str, Any], today: str) -> bool:
    """历史积压的唯一判定：仍待归类，且最近一次有效入选日早于今天（Q10）。"""
    if row["state"] not in UNPROCESSED_STATES:
        return False
    latest = row["lastSelectedOn"]
    return latest is not None and latest < today


def _round_brief(round_: queue.Round | None, state_of: queue.StateOf) -> dict[str, Any] | None:
    if round_ is None:
        return None
    return {
        "total": len(round_.get("members", [])),
        "remaining": queue.remaining(round_, state_of),
        "position": queue.position(round_),
    }


def _next_step(
    phase: str,
    current: dict[str, Any] | None,
    total: int,
    counts: dict[str, Any],
    tail: dict[str, Any] | None,
    filters: dict[str, object],
) -> str:
    if phase == "previous":
        return "正在回看上一轮；这里的改动会保留，点「返回当前轮」继续处理当前任务。"
    if total == 0:
        if counts["total"] > 0:
            return "当前查找没有匹配的证券；清除查找可恢复完整的队列名单和位置。"
        if filters.get("library"):
            return "整库范围没有匹配的证券；可以调整筛选或恢复默认队列。"
        return "当前条件下没有候选；导入并发布选股结果后会生成新的默认工作队列。"
    if tail is not None and tail["kind"] == "done":
        return "当前工作队列已完成：本轮所有成员都已归类。"
    if tail is not None and tail["kind"] == "next-round":
        return f"末只已归类，队列里仍有 {tail['remaining']} 只待归类；可以进入下一轮。"
    if tail is not None and tail["kind"] == "continue":
        return f"末只已标记，队列里仍有 {tail['remaining']} 只待归类；点「继续处理」集中处理它们。"
    if current is None:
        return "从左侧队列选择一只股票开始归类。"
    return "完成当前股票的单股归类决定后会自动前进；「上一个」「下一个」只改变位置。"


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


def _optional_int(raw: object, name: str) -> int | None:
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 0 or raw > 1_000_000_000:
        raise invalid(f"{name} 必须是非负整数")
    return raw


def _split_id(security_id: str) -> tuple[str, str]:
    code, _, exchange = security_id.partition(".")
    return code, exchange


def _gate(action: str, state: str) -> tuple[str, str] | None:
    """状态门：返回 (错误码, 说明) 或 None。"""
    if action == "reclassify":
        if state in UNPROCESSED_STATES:
            return (protocol.ERR_STATE_CONFLICT, "已在待归类，无需重新归类")
        return None
    if state not in UNPROCESSED_STATES:
        return (protocol.ERR_STATE_CONFLICT, "已归类的候选项需要先重新归类，才能再次处理")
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
        PENDING_STATE: "待决定",
        "later": "稍后处理",
        "dismissed": "暂不关注",
        "cleared": "已清理",
        OBSERVED_STATE: "已观察",
    }.get(state, state)


def _act_next_step(action: str, results: list[dict[str, Any]]) -> str:
    succeeded = sum(1 for row in results if row["success"])
    failed = len(results) - succeeded
    if failed:
        return (
            f"{failed} 只没有处理：状态已变化或当前状态不允许该动作。"
            "请刷新队列后重试失败的项。"
        )
    labels = {
        "later": "稍后处理",
        "dismiss": "暂不关注",
        "reclassify": "重新归类",
        "clear": "清理",
    }
    return f"已{labels.get(action, action)} {succeeded} 只；队列顺序与当前位置保持原样。"

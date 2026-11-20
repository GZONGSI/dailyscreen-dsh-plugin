"""协作服务：交付、输入依据、手动挂起、在途写入与人工/Agent 冲突裁决。

职责边界（见 docs/architecture.md 第 4 节）：

- 只保存 DSH 没有的领域事实：显式关联、每条输入固定的范围与授权、挂起标记、
  已领取且尚未结算的写入、人工请求与同对象在途写入相撞时的待裁决请求；
- Session 队列、执行、模型审批与子代理创建仍归 DSH；这里不复制会话正文；
- 已提交的业务事实永不回滚；冲突只对「已领取且仍在途」的同对象写入成立；
- 任何「等待在途结算」都只回报状态，不阻塞 worker；Host 等到结算后再调
  ``collaboration.conflict.commit``。

人工优先收尾会在一个外层事务里重放人工命令并更新冲突状态：命令实现自己的短事务
在 `Storage.transaction()` 里变成 SAVEPOINT，因此回执、业务事实与冲突状态一起提交。
"""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Callable
from datetime import datetime
from typing import Any

from .. import protocol
from ..classification import store as classification_store
from ..classification.models import UNPROCESSED_STATES
from ..domain import DomainError
from ..notes import store as note_store
from ..observation import store as observation_store
from ..storage import Storage
from ..timekit import utc_stamp
from . import store
from .models import (
    MAX_SCOPE_LABEL,
    MAX_WRITE_OBJECTS,
    build_delivery_draft,
    invalid,
    new_conflict_id,
    new_delivery_id,
    new_input_id,
    new_token,
    normalize_choice,
    normalize_conflict_state_filter,
    normalize_delivery_label,
    normalize_id,
    normalize_message_id,
    normalize_object_refs,
    normalize_optional_text,
    normalize_reason,
    normalize_reference,
    normalize_request_id,
    normalize_scope,
    normalize_session_id,
    normalize_settle_status,
    normalize_token,
    normalize_tool_call_id,
)

COMMAND_DELIVER = "collaboration.deliver"
COMMAND_INPUT_BIND = "collaboration.input.bind"
COMMAND_CHILD_REGISTER = "collaboration.child.register"
COMMAND_WRITE_BEGIN = "collaboration.write.begin"
COMMAND_WRITE_SETTLE = "collaboration.write.settle"
COMMAND_HOLD = "collaboration.hold"
COMMAND_RESUME = "collaboration.resume"
COMMAND_CONFLICT_CHOOSE = "collaboration.conflict.choose"
COMMAND_CONFLICT_COMMIT = "collaboration.conflict.commit"

READ_OVERVIEW = "collaboration.overview"
READ_SESSION = "collaboration.session"
READ_INPUT = "collaboration.input"
READ_CONFLICTS = "collaboration.conflicts"

#: 人工领域写入：命中同对象在途 Agent 写入时先登记冲突，而不是直接提交。
HUMAN_WRITE_COMMANDS = frozenset(
    (
        "candidate.act",
        "candidate.cleanup",
        "observation.observe",
        "observation.skip",
        "observation.leave",
        "observation.membership.save",
        "note.create",
        "note.update",
        "note.delete",
    )
)

_CONFLICT_ACTIVE_STATES = ("pending", "awaiting-agent")

#: 人工命令的中文摘要，只用于工作台/工具展示。
_HUMAN_ACTIONS = {
    "candidate.act": "人工归类",
    "candidate.cleanup": "人工清理待归类池",
    "observation.observe": "人工加入观察",
    "observation.skip": "人工跳过候选",
    "observation.leave": "人工移出观察组",
    "observation.membership.save": "人工保存观察关系",
    "note.create": "人工新建笔记",
    "note.update": "人工修改笔记",
    "note.delete": "人工删除笔记",
}


class CollaborationService:
    """一个数据目录一个实例；时钟与领域命令执行器由 Core 注入。"""

    def __init__(
        self,
        storage: Storage,
        *,
        clock,
        run_command: Callable[..., dict[str, Any]],
    ) -> None:
        self._storage = storage
        self._clock = clock
        # 收尾必须走同一命令实现；由 Core 传入在调用方事务里执行命令的函数。
        self._run_command = run_command

    # --- 读取 ---

    def read_overview(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """工作台协作面板：已关联会话、待裁决冲突与在途写入。"""
        with self._storage.transaction(read_only=True) as conn:
            sessions = [
                store.session_projection(conn, row["session_id"])
                for row in store.session_rows(conn)
            ]
            conflicts = [store.conflict_view(conflict) for conflict in store.active_conflicts(conn)]
            writes = [store.write_view(write) for write in store.inflight_writes(conn)]
        return {"sessions": sessions, "conflicts": conflicts, "writes": writes}

    def read_session(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        payload = payload or {}
        session_id = normalize_session_id(payload.get("sessionId"))
        with self._storage.transaction(read_only=True) as conn:
            session = store.session_projection(conn, session_id)
            if session is None:
                raise DomainError(
                    protocol.ERR_SESSION_NOT_LINKED, f"会话尚未关联 DailyScreen：{session_id}"
                )
            return {
                "session": session,
                "deliveries": store.deliveries_for_session(conn, session_id),
                "inputs": store.inputs_for_session(conn, session_id),
                "writes": [
                    store.write_view(write) for write in store.writes_for_session(conn, session_id)
                ],
                "conflicts": [
                    store.conflict_view(conflict)
                    for conflict in store.conflicts(conn, session_id=session_id, limit=200)
                ],
            }

    def read_input(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """按原生消息读回这条输入固定采用的依据；找不到返回 null 而不是报错。"""
        payload = payload or {}
        with self._storage.transaction(read_only=True) as conn:
            if payload.get("inputId") is not None:
                found = store.input_by_id(conn, normalize_id(payload.get("inputId"), "inputId"))
            else:
                session_id = normalize_session_id(payload.get("sessionId"))
                native_message_id = normalize_message_id(payload.get("nativeMessageId"))
                found = store.input_by_message(conn, session_id, native_message_id)
        return {"input": found}

    def read_conflicts(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        payload = payload or {}
        state = normalize_conflict_state_filter(payload.get("state"))
        session_id = payload.get("sessionId")
        if session_id is not None:
            session_id = normalize_session_id(session_id)
        limit = payload.get("limit", 100)
        if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1 or limit > 500:
            raise invalid("limit 必须在 1..500 之间")
        with self._storage.transaction(read_only=True) as conn:
            conflicts = store.conflicts(
                conn, session_id=session_id, state=state, limit=limit
            )
        return {"conflicts": [store.conflict_view(conflict) for conflict in conflicts]}

    # --- 交付与输入依据 ---

    def deliver(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        """登记一次交付：规范化范围、生成标记与草稿正文，并关联目标 Session。"""
        session_id = normalize_session_id(payload.get("sessionId"))
        scope = normalize_scope(payload.get("scope"))
        reference = normalize_reference(payload.get("reference"), scope)
        label = normalize_delivery_label(payload.get("label"))
        title = normalize_optional_text(payload.get("title"), "title", MAX_SCOPE_LABEL)
        stamp = utc_stamp(now)
        with self._storage.transaction() as conn:
            existing = store.delivery_by_request(conn, request_id)
            if existing is not None:
                result = {
                    "delivery": existing,
                    "session": store.session_projection(conn, session_id),
                }
                self._record(conn, request_id, actor_id, fingerprint, COMMAND_DELIVER, result, now)
                return result
            store.ensure_session(conn, session_id, linked_at=stamp, title=title)
            token = new_token()
            delivery = store.insert_delivery(
                conn,
                delivery_id=new_delivery_id(),
                request_id=request_id,
                session_id=session_id,
                scope=scope,
                reference=reference,
                label=label,
                token=token,
                draft_text=build_delivery_draft(label, scope, token),
                created_at=stamp,
            )
            result = {
                "delivery": delivery,
                "session": store.session_projection(conn, session_id),
            }
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_DELIVER, result, now)
            return result

    def bind_input(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        """原生发送后按标记绑定输入：固定交付的范围/引用，并授予委派写入权。"""
        session_id = normalize_session_id(payload.get("sessionId"))
        native_message_id = normalize_message_id(payload.get("nativeMessageId"))
        token = normalize_token(payload.get("token"))
        stamp = utc_stamp(now)
        with self._storage.transaction() as conn:
            if store.session_row(conn, session_id) is None:
                raise DomainError(
                    protocol.ERR_SESSION_NOT_LINKED, f"会话尚未关联 DailyScreen：{session_id}"
                )
            delivery = store.delivery_by_token(conn, token)
            if delivery is None:
                raise DomainError(
                    protocol.ERR_DELIVERY_NOT_FOUND,
                    f"没有与标记 {token} 对应的交付；请发送交付时生成的草稿",
                )
            if delivery["sessionId"] != session_id:
                raise DomainError(
                    protocol.ERR_TOKEN_MISMATCH, "这个输入依据标记属于另一个会话，不能在此绑定"
                )
            existing = store.input_by_message(conn, session_id, native_message_id)
            if existing is not None:
                if existing["deliveryId"] != delivery["deliveryId"]:
                    raise DomainError(
                        protocol.ERR_TOKEN_MISMATCH, "这条原生输入已经绑定了另一份交付"
                    )
                result = {"input": existing}
                self._record(conn, request_id, actor_id, fingerprint, COMMAND_INPUT_BIND, result, now)
                return result
            if delivery["state"] == "delegated":
                raise DomainError(
                    protocol.ERR_TOKEN_MISMATCH,
                    "这份交付已经绑定到另一条原生输入；同一条草稿只能发送一次",
                )
            input_row = store.insert_input(
                conn,
                input_id=new_input_id(),
                session_id=session_id,
                native_message_id=native_message_id,
                delivery_id=delivery["deliveryId"],
                parent_input_id=None,
                scope=delivery["scope"],
                reference=delivery["reference"],
                authorization={
                    "kind": "delegation",
                    "actorId": actor_id,
                    "delegatedAt": stamp,
                },
                created_at=stamp,
            )
            store.mark_delivery_delegated(
                conn,
                delivery["deliveryId"],
                input_id=input_row["inputId"],
                native_message_id=native_message_id,
            )
            result = {"input": input_row}
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_INPUT_BIND, result, now)
            return result

    def register_child(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        """登记原生子会话：确定父输入范围；父尚未委派时先登记、scope 为 null（只读）。

        登记时父会话已有已绑定输入就固定用它；没有则先成功登记，等父委派后由下一次
        登记或子会话第一次写入按父会话当前已绑定输入固定，之后不再漂移。
        """
        parent_session_id = normalize_session_id(payload.get("parentSessionId"))
        child_session_id = normalize_session_id(payload.get("childSessionId"))
        if parent_session_id == child_session_id:
            raise invalid("父子会话不能是同一个 Session")
        run_id = normalize_optional_text(payload.get("runId"), "runId", 200)
        provider = normalize_optional_text(payload.get("provider"), "provider", 100)
        local = payload.get("local", False)
        if not isinstance(local, bool):
            raise invalid("local 必须是布尔值")
        stamp = utc_stamp(now)
        with self._storage.transaction() as conn:
            if store.session_row(conn, parent_session_id) is None:
                raise DomainError(
                    protocol.ERR_SESSION_NOT_LINKED,
                    f"父会话尚未关联 DailyScreen：{parent_session_id}",
                )
            child = store.session_row(conn, child_session_id)
            if child is not None and child["parent_session_id"] not in (
                None,
                parent_session_id,
            ):
                raise DomainError(
                    protocol.ERR_CONFLICT_STATE,
                    "这个子会话已经登记到另一个父会话；不能借登记扩大既有范围",
                )
            parent_input = self._child_parent_input(conn, child)
            if parent_input is None:
                # 登记时父尚未委派：保留父子关系，子会话只读；第一次写入时再固定范围。
                parent_input = store.latest_input_for_session(conn, parent_session_id)
            store.ensure_session(conn, child_session_id, linked_at=stamp)
            store.set_child_link(
                conn,
                child_session_id,
                parent_session_id=parent_session_id,
                parent_input_id=None if parent_input is None else parent_input["inputId"],
                run_id=run_id,
                provider=provider,
                local=local,
            )
            result = {
                "session": store.session_projection(conn, child_session_id),
                "scope": None if parent_input is None else parent_input["scope"],
                "parentSessionId": parent_session_id,
                "parentInputId": None if parent_input is None else parent_input["inputId"],
            }
            self._record(
                conn, request_id, actor_id, fingerprint, COMMAND_CHILD_REGISTER, result, now
            )
            return result

    # --- 在途写入 ---

    def begin_write(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        """领域写入前登记在途行：校验关联、挂起、输入依据与对象范围。"""
        domain_request_id = normalize_request_id(payload.get("requestId"))
        if domain_request_id == request_id:
            raise invalid(
                "write.begin 的 execute requestId 必须与领域命令 requestId 不同："
                "两者共用一个回执身份会让领域命令无法再提交"
            )
        session_id = normalize_session_id(payload.get("sessionId"))
        input_id = normalize_id(payload.get("inputId"), "inputId")
        tool_call_id = normalize_tool_call_id(payload.get("toolCallId"))
        objects = normalize_object_refs(payload.get("objects"))
        stamp = utc_stamp(now)
        with self._storage.transaction() as conn:
            session = store.session_row(conn, session_id)
            if session is None:
                raise DomainError(
                    protocol.ERR_SESSION_NOT_LINKED, f"会话尚未关联 DailyScreen：{session_id}"
                )
            existing = store.write_row(conn, domain_request_id)
            if existing is not None:
                if (
                    existing["sessionId"] != session_id
                    or existing["inputId"] != input_id
                    or existing["toolCallId"] != tool_call_id
                    or existing["objects"] != objects
                ):
                    raise DomainError(
                        protocol.ERR_REQUEST_CONFLICT,
                        f"领域 requestId={domain_request_id!r} 已经登记过另一组写入对象",
                    )
                result = {"write": store.write_view(existing)}
                self._record(conn, request_id, actor_id, fingerprint, COMMAND_WRITE_BEGIN, result, now)
                return result
            if session["hold_state"] == "held":
                raise DomainError(
                    protocol.ERR_SESSION_HELD,
                    f"会话已手动挂起：{session['hold_reason'] or '未说明原因'}；继续后再写入",
                )
            scope = self._write_scope(conn, session, input_id)
            allowed = {item["securityId"] for item in scope["securities"]}
            for entry in objects:
                security_id = self._object_security_id(conn, entry)
                if security_id not in allowed:
                    raise DomainError(
                        protocol.ERR_OUT_OF_SCOPE,
                        f"对象 {entry['id']}（{security_id}）不在本次输入固定的范围内；"
                        "请缩小到交付时选中的证券",
                    )
            for entry in objects:
                pending = store.active_conflict_for_object(conn, entry["kind"], entry["id"])
                if pending is not None:
                    raise DomainError(
                        protocol.ERR_CONFLICT_PENDING,
                        f"对象 {entry['id']} 正在等待人工裁决（冲突 {pending['conflictId']}）；"
                        "裁决完成前不能发起新的写入",
                    )
            write = store.insert_write(
                conn,
                request_id=domain_request_id,
                session_id=session_id,
                input_id=input_id,
                tool_call_id=tool_call_id,
                objects=objects,
                started_at=stamp,
            )
            result = {"write": store.write_view(write)}
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_WRITE_BEGIN, result, now)
            return result

    def settle_write(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        """领域写入结束后标记真实结果；已结算的同状态重试保持幂等。"""
        domain_request_id = normalize_request_id(payload.get("requestId"))
        status = normalize_settle_status(payload.get("status"))
        note = normalize_optional_text(payload.get("note"), "note", 500)
        stamp = utc_stamp(now)
        with self._storage.transaction() as conn:
            existing = store.write_row(conn, domain_request_id)
            if existing is None:
                raise DomainError(
                    protocol.ERR_NOT_FOUND,
                    f"没有领域 requestId={domain_request_id!r} 的在途写入记录",
                )
            if existing["state"] in ("committed", "failed") and existing["state"] != status:
                raise DomainError(
                    protocol.ERR_STATE_CONFLICT,
                    f"写入已经按 {existing['state']} 结算，不能改记为 {status}",
                )
            write = (
                existing
                if existing["state"] == status
                else store.settle_write(
                    conn, domain_request_id, state=status, settled_at=stamp, note=note
                )
            )
            result = {"write": store.write_view(write)}
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_WRITE_SETTLE, result, now)
            return result

    # --- 手动挂起 ---

    def hold(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        """持久挂起：拦住新的领域写入；原生暂停/队列由 Host 负责。"""
        session_id = normalize_session_id(payload.get("sessionId"))
        reason = normalize_reason(payload.get("reason"))
        with self._storage.transaction() as conn:
            if store.session_row(conn, session_id) is None:
                raise DomainError(
                    protocol.ERR_SESSION_NOT_LINKED, f"会话尚未关联 DailyScreen：{session_id}"
                )
            store.hold_session(conn, session_id, reason, utc_stamp(now))
            result = {"session": store.session_projection(conn, session_id)}
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_HOLD, result, now)
            return result

    def resume(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        """显式继续：解除领域挂起，原生队列按宿主实际状态继续处理。"""
        session_id = normalize_session_id(payload.get("sessionId"))
        with self._storage.transaction() as conn:
            session = store.session_row(conn, session_id)
            if session is None:
                raise DomainError(
                    protocol.ERR_SESSION_NOT_LINKED, f"会话尚未关联 DailyScreen：{session_id}"
                )
            if session["hold_state"] != "held":
                raise DomainError(
                    protocol.ERR_STATE_CONFLICT, "会话当前没有挂起，无需继续"
                )
            store.release_session(conn, session_id, utc_stamp(now))
            result = {"session": store.session_projection(conn, session_id)}
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_RESUME, result, now)
            return result

    # --- 人工与 Agent 写入冲突 ---

    def detect_human_conflict(
        self,
        *,
        request_id: str,
        actor_id: str,
        session_id: str | None,
        command_name: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any] | None:
        """人工领域写入前检查同对象在途 Agent 写入；命中则登记 pending 冲突。

        只登记，不写回执、不提交：原人工请求保留在冲突行里，裁决后才能重放或作废。
        """
        with self._storage.transaction() as conn:
            active = store.active_conflict_for_human_request(conn, request_id)
            if active is not None:
                return store.conflict_view(active)
            objects, truncated = self._human_objects(conn, command_name, payload)
            for entry in objects:
                writes = [
                    write
                    for write in store.inflight_for_object(conn, entry["kind"], entry["id"])
                    if write["sessionId"] != (session_id or "")
                ]
                if not writes:
                    continue
                agent = writes[0]
                conflict = store.insert_conflict(
                    conn,
                    conflict_id=new_conflict_id(),
                    object_kind=entry["kind"],
                    object_id=entry["id"],
                    agent_session_id=agent["sessionId"],
                    agent_write_request_id=agent["requestId"],
                    agent_input_id=agent["inputId"],
                    agent_tool_call_id=agent["toolCallId"],
                    human_request_id=request_id,
                    human_actor_id=actor_id,
                    human_command=command_name,
                    human_input=payload,
                    human_summary=self._human_summary(
                        command_name, entry, truncated=truncated
                    ),
                    created_at=utc_stamp(now),
                )
                return store.conflict_view(conflict)
        return None

    def choose_conflict(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        """裁决：Agent 优先作废人工请求；人工优先等待结算或立即按最新事实提交。"""
        conflict_id = normalize_id(payload.get("conflictId"), "conflictId")
        choice = normalize_choice(payload.get("choice"))
        stamp = utc_stamp(now)
        failure: DomainError | None = None
        result: dict[str, Any] | None = None
        with self._storage.transaction() as conn:
            conflict = store.conflict_row(conn, conflict_id)
            if conflict is None:
                raise DomainError(
                    protocol.ERR_CONFLICT_NOT_FOUND, f"冲突不存在：{conflict_id}"
                )
            if choice == "agent":
                if conflict["state"] == "agent-wins":
                    result = {
                        "conflict": store.conflict_view(conflict),
                        "inflight": [],
                        "session": store.session_projection(conn, conflict["agentSessionId"]),
                    }
                elif conflict["state"] in ("human-wins", "abandoned"):
                    raise DomainError(
                        protocol.ERR_CONFLICT_STATE,
                        f"冲突已经结束（{conflict['state']}），不能再选择 Agent 优先",
                    )
                else:
                    store.set_conflict_state(
                        conn,
                        conflict_id,
                        state="agent-wins",
                        decided_at=stamp,
                        note="已选择 Agent 优先，这次人工请求作废，Agent 按原任务继续。",
                    )
                    self._release_conflict_hold(conn, conflict, stamp)
                    result = {
                        "conflict": store.conflict_view(store.conflict_row(conn, conflict_id)),
                        "inflight": [],
                        "session": store.session_projection(conn, conflict["agentSessionId"]),
                    }
            else:
                if conflict["state"] in ("agent-wins", "abandoned"):
                    raise DomainError(
                        protocol.ERR_CONFLICT_STATE,
                        f"冲突已经结束（{conflict['state']}），不能再选择人工优先",
                    )
                if conflict["state"] == "human-wins":
                    result = self._conflict_answer(conn, conflict)
                else:
                    inflight = store.inflight_for_object(
                        conn, conflict["objectKind"], conflict["objectId"]
                    )
                    if conflict["state"] == "pending":
                        store.set_conflict_state(
                            conn,
                            conflict_id,
                            state="awaiting-agent",
                            decided_at=stamp,
                            note="等待在途 Agent 写入结算后，按最新事实提交人工动作。",
                        )
                    session = self._hold_agent_session(
                        conn,
                        conflict["agentSessionId"],
                        reason=f"冲突 {conflict_id} 等待人工收尾",
                        now=now,
                    )
                    if inflight:
                        current = store.conflict_row(conn, conflict_id)
                        result = {
                            "conflict": store.conflict_view(current),
                            "inflight": [store.write_view(write) for write in inflight],
                            "session": session,
                        }
                    else:
                        try:
                            finished, session, receipt = self._complete_human_win(
                                conn, conflict, now
                            )
                        except DomainError as error:
                            store.set_conflict_note(
                                conn,
                                conflict_id,
                                f"人工优先提交失败：{error.message}（{error.code}）",
                            )
                            failure = error
                        else:
                            result = {
                                "conflict": finished,
                                "inflight": [],
                                "session": session,
                                "receipt": receipt,
                            }
            if result is not None:
                self._record(
                    conn, request_id, actor_id, fingerprint, COMMAND_CONFLICT_CHOOSE, result, now
                )
        if failure is not None:
            raise failure
        assert result is not None
        return result

    def commit_conflict(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        """人工优先收尾：确认无在途、刷新过期版本，并经同一命令实现提交。"""
        conflict_id = normalize_id(payload.get("conflictId"), "conflictId")
        stamp = utc_stamp(now)
        failure: DomainError | None = None
        result: dict[str, Any] | None = None
        with self._storage.transaction() as conn:
            conflict = store.conflict_row(conn, conflict_id)
            if conflict is None:
                raise DomainError(
                    protocol.ERR_CONFLICT_NOT_FOUND, f"冲突不存在：{conflict_id}"
                )
            if conflict["state"] == "agent-wins":
                raise DomainError(
                    protocol.ERR_CONFLICT_STATE, "已经选择 Agent 优先，这次人工请求已作废"
                )
            if conflict["state"] == "human-wins":
                existing = self._storage.get_receipt(conflict["humanRequestId"])
                if existing is None:
                    raise DomainError(
                        protocol.ERR_CONFLICT_STATE,
                        "冲突已标记人工优先，但按原 requestId 读不到回执",
                    )
                outcome = self._run_command(
                    conflict["humanRequestId"],
                    conflict["humanActorId"],
                    conflict["humanCommand"],
                    conflict["humanInput"],
                    now,
                    verify=False,
                )
                result = {
                    "conflict": store.conflict_view(conflict),
                    "session": store.session_projection(conn, conflict["agentSessionId"]),
                    "receipt": self._receipt_outcome(outcome),
                }
            elif conflict["state"] != "awaiting-agent":
                raise DomainError(
                    protocol.ERR_CONFLICT_STATE,
                    "还没有选择人工优先；先调用 collaboration.conflict.choose",
                )
            else:
                inflight = store.inflight_for_object(
                    conn, conflict["objectKind"], conflict["objectId"]
                )
                if inflight:
                    pending = "、".join(write["requestId"] for write in inflight)
                    raise DomainError(
                        protocol.ERR_AGENT_STILL_WRITING,
                        f"同对象仍有在途 Agent 写入未结算：{pending}；结算后再收尾",
                    )
                try:
                    finished, session, receipt = self._complete_human_win(
                        conn, conflict, now
                    )
                except DomainError as error:
                    store.set_conflict_note(
                        conn,
                        conflict_id,
                        f"人工优先提交失败：{error.message}（{error.code}）",
                    )
                    failure = error
                else:
                    result = {"conflict": finished, "session": session, "receipt": receipt}
            if result is not None:
                self._record(
                    conn, request_id, actor_id, fingerprint, COMMAND_CONFLICT_COMMIT, result, now
                )
        if failure is not None:
            raise failure
        assert result is not None
        return result

    # --- 内部 ---

    def _complete_human_win(
        self, conn: sqlite3.Connection, conflict: dict[str, Any], now: datetime
    ) -> tuple[dict[str, Any], dict[str, Any] | None, dict[str, Any]]:
        """重放人工命令并落 human-wins；调用方持有外层事务。

        原请求若已被上次收尾提交（进程在回执与冲突状态之间中断），按原身份读回复执
        而不是再次执行；否则先刷新过期版本再走同一命令实现。
        """
        existing = self._storage.get_receipt(conflict["humanRequestId"])
        if existing is not None:
            outcome = self._run_command(
                conflict["humanRequestId"],
                conflict["humanActorId"],
                conflict["humanCommand"],
                conflict["humanInput"],
                now,
                verify=False,
            )
        else:
            refreshed = self._refresh_human_payload(
                conn, conflict["humanCommand"], conflict["humanInput"]
            )
            outcome = self._run_command(
                conflict["humanRequestId"],
                conflict["humanActorId"],
                conflict["humanCommand"],
                refreshed,
                now,
            )
        error = self._human_result_error(conflict["humanCommand"], outcome.get("result") or {})
        if error is not None:
            # 批量命令的预期业务失败逐项返回、不抛异常；人工优先收尾必须把这种
            # 「一项都没成功」当成真实失败，不能把冲突标成 human-wins。
            raise DomainError(error[0], error[1])
        note = "人工动作已按最新事实提交；相关会话已挂起。"
        result = outcome.get("result") or {}
        failed = result.get("failed")
        if isinstance(failed, int) and failed > 0:
            note += f" 其中 {failed} 只未通过状态校验，详见回执。"
        store.set_conflict_state(
            conn,
            conflict["conflictId"],
            state="human-wins",
            decided_at=utc_stamp(now),
            note=note,
        )
        session = self._hold_agent_session(
            conn,
            conflict["agentSessionId"],
            reason=f"冲突 {conflict['conflictId']} 人工优先已提交",
            now=now,
        )
        updated = store.conflict_row(conn, conflict["conflictId"])
        assert updated is not None
        return store.conflict_view(updated), session, self._receipt_outcome(outcome)

    def _refresh_human_payload(
        self, conn: sqlite3.Connection, command: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """按当前事实刷新人工载荷里过期的 expectedRevision / expectedGroups。"""
        refreshed = json.loads(json.dumps(payload, ensure_ascii=False))
        if command == "candidate.act":
            items = refreshed.get("items")
            if isinstance(items, list):
                for item in items:
                    if not isinstance(item, dict):
                        continue
                    candidate_id = item.get("candidateId")
                    if not isinstance(candidate_id, str):
                        continue
                    candidate = classification_store.candidate(conn, candidate_id)
                    if candidate is not None:
                        item["expectedRevision"] = candidate["revision"]
        elif command in ("observation.observe", "observation.skip", "observation.leave"):
            candidate_id = refreshed.get("candidateId")
            candidate = (
                classification_store.candidate(conn, candidate_id)
                if isinstance(candidate_id, str)
                else None
            )
            if candidate is not None:
                refreshed["expectedRevision"] = candidate["revision"]
                if command != "observation.skip":
                    group_ids = self._payload_group_ids(refreshed)
                    current = observation_store.membership_ids(
                        conn, candidate["securityId"]
                    )
                    refreshed["expectedGroups"] = self._group_revisions(
                        conn, [*current, *group_ids]
                    )
        elif command == "observation.membership.save":
            security_id = refreshed.get("securityId")
            if isinstance(security_id, str):
                current = observation_store.membership_ids(conn, security_id)
                group_ids = self._payload_group_ids(refreshed)
                refreshed["expectedGroups"] = self._group_revisions(
                    conn, [*current, *group_ids]
                )
        elif command in ("note.update", "note.delete"):
            note_id = refreshed.get("noteId")
            note = note_store.get(conn, note_id) if isinstance(note_id, str) else None
            if note is not None:
                refreshed["expectedRevision"] = note["revision"]
        return refreshed

    @staticmethod
    def _payload_group_ids(payload: dict[str, Any]) -> list[str]:
        raw = payload.get("groupIds")
        if not isinstance(raw, list):
            return []
        return [str(item).strip() for item in raw if isinstance(item, str) and item.strip()]

    @staticmethod
    def _group_revisions(
        conn: sqlite3.Connection, group_ids: list[str]
    ) -> list[dict[str, Any]]:
        groups = observation_store.group_map(conn)
        return [
            {"groupId": group_id, "revision": groups[group_id]["revision"]}
            for group_id in dict.fromkeys(group_ids)
            if group_id in groups
        ]

    def _conflict_answer(
        self, conn: sqlite3.Connection, conflict: dict[str, Any]
    ) -> dict[str, Any]:
        return {
            "conflict": store.conflict_view(conflict),
            "inflight": [
                store.write_view(write)
                for write in store.inflight_for_object(
                    conn, conflict["objectKind"], conflict["objectId"]
                )
            ],
            "session": store.session_projection(conn, conflict["agentSessionId"]),
        }

    def _release_conflict_hold(
        self, conn: sqlite3.Connection, conflict: dict[str, Any], at: str
    ) -> None:
        """Agent 优先时解除本冲突造成的挂起；同会话还有其他待裁决冲突就保持挂起。"""
        session = store.session_row(conn, conflict["agentSessionId"])
        if session is None or session["hold_state"] != "held":
            return
        if not (session["hold_reason"] or "").startswith(f"冲突 {conflict['conflictId']}"):
            return
        others = [
            other
            for other in store.active_conflicts(conn, limit=500)
            if other["agentSessionId"] == conflict["agentSessionId"]
            and other["conflictId"] != conflict["conflictId"]
        ]
        if others:
            return
        store.release_session(conn, conflict["agentSessionId"], at)

    def _hold_agent_session(
        self,
        conn: sqlite3.Connection,
        session_id: str,
        *,
        reason: str,
        now: datetime,
    ) -> dict[str, Any] | None:
        if store.session_row(conn, session_id) is None:
            return None
        store.hold_session(conn, session_id, reason, utc_stamp(now))
        return store.session_projection(conn, session_id)

    @staticmethod
    def _receipt_outcome(outcome: dict[str, Any]) -> dict[str, Any]:
        return {
            "requestId": outcome["requestId"],
            "status": outcome["status"],
            "receipt": outcome["receipt"],
            "result": outcome["result"],
        }

    @staticmethod
    def _human_result_error(
        command: str, result: dict[str, Any]
    ) -> tuple[str, str] | None:
        """从「逐项返回失败」的命令结果里取出真实错误。

        `candidate.act` 的预期业务失败不抛异常；只有一项都没成功时才算收尾失败。
        部分成功仍是已提交事实，冲突按 human-wins 处理并在 note 里说明。
        """
        if command != "candidate.act":
            return None
        rows = result.get("results")
        if not isinstance(rows, list) or not rows:
            return None
        succeeded = sum(1 for row in rows if isinstance(row, dict) and row.get("success"))
        if succeeded > 0:
            return None
        for row in rows:
            if not isinstance(row, dict):
                continue
            error = row.get("error")
            if isinstance(error, dict) and error.get("code"):
                return (str(error["code"]), str(error.get("message") or "人工动作未通过校验"))
        return (protocol.ERR_STATE_CONFLICT, "人工动作一项都没有提交")

    def _write_scope(
        self, conn: sqlite3.Connection, session: sqlite3.Row, input_id: str
    ) -> dict[str, Any]:
        """这条输入真正采用的范围：直接绑定的输入，或已登记子会话的父输入。

        子会话两种 inputId 都接受：父输入 ID（Host 从 child.register 取得）或本次
        子执行的真实 inputId；范围一律取登记的父输入，越界对象仍由调用方拒绝。
        登记时父尚未委派（parent_input_id 为 null）的子会话，第一次写入时才固定
        父输入范围，之后不再漂移。
        """
        parent_input_id = session["parent_input_id"]
        parent_input: dict[str, Any] | None = None
        if parent_input_id:
            parent_input = store.input_by_id(conn, parent_input_id)
            if parent_input is None:
                raise DomainError(
                    protocol.ERR_INPUT_MISSING,
                    f"子会话的父输入依据已不存在：{parent_input_id}",
                )
            if input_id == parent_input_id:
                return parent_input["scope"]
        elif session["parent_session_id"]:
            return self._lazy_child_parent_input(conn, session)["scope"]
        input_row = store.input_by_id(conn, input_id)
        if input_row is not None:
            if input_row["sessionId"] != session["session_id"]:
                raise DomainError(
                    protocol.ERR_INPUT_MISSING,
                    f"输入 {input_id} 不属于会话 {session['session_id']}",
                )
            authorization = input_row["authorization"] or {}
            if authorization.get("kind") not in ("delegation", "child"):
                raise DomainError(
                    protocol.ERR_INPUT_NOT_READY, f"输入 {input_id} 的授权依据不完整"
                )
            return input_row["scope"]
        if parent_input is not None:
            return parent_input["scope"]
        raise DomainError(
            protocol.ERR_INPUT_NOT_READY,
            "这条输入还没有固定的领域依据；只有显式委派或已登记的子会话才能写入",
        )

    @staticmethod
    def _child_parent_input(
        conn: sqlite3.Connection, child: sqlite3.Row | None
    ) -> dict[str, Any] | None:
        """已登记子会话已固定的父输入；未绑定或父输入已不存在时返回 None。"""
        if child is None or child["parent_input_id"] is None:
            return None
        return store.input_by_id(conn, child["parent_input_id"])

    def _lazy_child_parent_input(
        self, conn: sqlite3.Connection, session: sqlite3.Row
    ) -> dict[str, Any]:
        """父尚未委派时先登记的子会话：首次写入按父当前已绑定输入固定范围。"""
        parent_session_id = session["parent_session_id"]
        parent_input = (
            store.latest_input_for_session(conn, parent_session_id)
            if parent_session_id
            else None
        )
        if parent_input is None:
            raise DomainError(
                protocol.ERR_INPUT_NOT_READY,
                "父会话还没有已绑定的输入依据；子会话当前只能只读，等父委派后再写入",
            )
        store.set_child_parent_input(conn, session["session_id"], parent_input["inputId"])
        return parent_input

    @staticmethod
    def _object_security_id(
        conn: sqlite3.Connection, entry: dict[str, str]
    ) -> str:
        if entry["kind"] == "security":
            return entry["id"]
        if entry["kind"] == "candidate":
            candidate = classification_store.candidate(conn, entry["id"])
            if candidate is None:
                raise DomainError(
                    protocol.ERR_NOT_FOUND, f"候选项不存在：{entry['id']}"
                )
            return candidate["securityId"]
        note = note_store.get(conn, entry["id"])
        if note is None:
            raise DomainError(protocol.ERR_NOT_FOUND, f"笔记不存在：{entry['id']}")
        return note["securityId"]

    @staticmethod
    def _human_objects(
        conn: sqlite3.Connection, command: str, payload: dict[str, Any]
    ) -> tuple[list[dict[str, str]], bool]:
        """人工命令影响的业务对象：冲突只对同 (kind, id) 的在途写入成立。

        第二个返回值表示批量对象被截断（目前只有 ``candidate.cleanup``：待归类池
        可能超过一次写入上限），用于在冲突摘要里说明只检查了前 N 个。
        """
        if not isinstance(payload, dict):
            return [], False
        if command == "candidate.cleanup":
            return CollaborationService._cleanup_objects(conn, payload)
        if command == "candidate.act":
            items = payload.get("items")
            if not isinstance(items, list):
                return [], False
            objects = []
            for item in items:
                if not isinstance(item, dict):
                    continue
                candidate_id = item.get("candidateId")
                if isinstance(candidate_id, str) and candidate_id.strip():
                    objects.append({"kind": "candidate", "id": candidate_id.strip()})
            return objects, False
        if command in ("observation.observe", "observation.skip", "observation.leave"):
            candidate_id = payload.get("candidateId")
            if isinstance(candidate_id, str) and candidate_id.strip():
                return [{"kind": "candidate", "id": candidate_id.strip()}], False
            return [], False
        if command in ("observation.membership.save", "note.create"):
            security_id = payload.get("securityId")
            if isinstance(security_id, str) and security_id.strip():
                return [{"kind": "security", "id": security_id.strip()}], False
            return [], False
        if command in ("note.update", "note.delete"):
            note_id = payload.get("noteId")
            if isinstance(note_id, str) and note_id.strip():
                return [{"kind": "note", "id": note_id.strip()}], False
            return [], False
        return [], False

    @staticmethod
    def _cleanup_objects(
        conn: sqlite3.Connection, payload: dict[str, Any]
    ) -> tuple[list[dict[str, str]], bool]:
        """清理池展开：与 Core 清理命令一致（待归类池，可选按导入日过滤），按身份排序。"""
        pool = [
            candidate
            for candidate in classification_store.candidates(conn)
            if candidate["state"] in UNPROCESSED_STATES
        ]
        raw_date = payload.get("importDate")
        if raw_date is not None:
            if not isinstance(raw_date, str) or not raw_date.strip():
                # 日期非法时不猜范围：让清理命令自己给出 invalid-input。
                return [], False
            import_date = raw_date.strip()
            selections = classification_store.selections(conn)
            pool = [
                candidate
                for candidate in pool
                if any(
                    entry["importDate"] == import_date
                    for entry in selections.get(candidate["candidateId"], [])
                )
            ]
        pool.sort(key=lambda candidate: candidate["securityId"])
        truncated = len(pool) > MAX_WRITE_OBJECTS
        objects = [
            {"kind": "candidate", "id": candidate["candidateId"]}
            for candidate in pool[:MAX_WRITE_OBJECTS]
        ]
        return objects, truncated

    @staticmethod
    def _human_summary(
        command: str, entry: dict[str, str], *, truncated: bool = False
    ) -> str:
        action = _HUMAN_ACTIONS.get(command, command)
        summary = f"{action}：{entry['kind']} {entry['id']}"
        if truncated:
            summary += f"（前 {MAX_WRITE_OBJECTS} 个对象）"
        return summary

    @staticmethod
    def _record(
        conn: sqlite3.Connection,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        command: str,
        result: dict[str, Any],
        now: datetime,
    ) -> None:
        Storage.record_receipt_in(
            conn,
            request_id=request_id,
            command_name=command,
            actor_id=actor_id,
            status="committed",
            created_at=utc_stamp(now),
            fingerprint=fingerprint,
            result=result,
        )

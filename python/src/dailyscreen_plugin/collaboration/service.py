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
import threading
import time
from collections.abc import Callable
from contextlib import contextmanager
from datetime import datetime
from typing import Any, Iterator

from .. import protocol
from ..classification import store as classification_store
from ..domain import DomainError, canonical_json, request_fingerprint
from ..notes import store as note_store
from ..observation import store as observation_store
from ..request_context import current_context
from ..storage import Storage
from ..timekit import utc_stamp
from . import store
from .models import (
    MAX_ID_CHARS,
    MAX_SCOPE_LABEL,
    MAX_WRITE_OBJECTS,
    build_context_ref_line,
    build_delivery_draft,
    invalid,
    new_binding_id,
    new_conflict_id,
    new_delivery_id,
    new_input_id,
    new_ref_id,
    new_token,
    normalize_choice,
    normalize_conflict_state_filter,
    normalize_context_ref,
    normalize_context_refs,
    normalize_delivery_label,
    normalize_id,
    normalize_message_id,
    normalize_object_refs,
    normalize_optional_text,
    normalize_page_object,
    normalize_reason,
    normalize_reference,
    normalize_reference_conditions,
    normalize_reference_label,
    normalize_request_id,
    normalize_scope,
    normalize_session_id,
    normalize_settle_status,
    normalize_token,
    normalize_tool_call_id,
    reference_digest,
)

COMMAND_DELIVER = "collaboration.deliver"
COMMAND_INPUT_BIND = "collaboration.input.bind"
COMMAND_REFERENCE_FIX = "collaboration.reference.fix"
COMMAND_REFERENCE_BIND = "collaboration.reference.bind"
COMMAND_CHILD_REGISTER = "collaboration.child.register"
COMMAND_WRITE_BEGIN = "collaboration.write.begin"
COMMAND_WRITE_SETTLE = "collaboration.write.settle"
COMMAND_HOLD = "collaboration.hold"
COMMAND_RESUME = "collaboration.resume"
COMMAND_NATIVE_HOLD_SETTLE = "collaboration.native-hold.settle"
COMMAND_SESSION_CLAIM = "collaboration.session.claim"
COMMAND_CONFLICT_CHOOSE = "collaboration.conflict.choose"
COMMAND_CONFLICT_COMMIT = "collaboration.conflict.commit"

READ_OVERVIEW = "collaboration.overview"
READ_SESSION = "collaboration.session"
READ_INPUT = "collaboration.input"
READ_CONTEXT = "collaboration.context"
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
        "observation.star.set",
        "note.create",
        "note.update",
        "note.delete",
        "monitoring.rule.update",
    )
)

_CONFLICT_ACTIVE_STATES = ("pending", "awaiting-agent")


def _ordered_bindings(
    bindings: list[dict[str, Any]], ref_ids: list[str]
) -> list[dict[str, Any]]:
    """按请求里的引用顺序返回绑定；同一条消息已绑定的其他引用不属于本次结果。"""
    by_ref = {binding["contextRef"]: binding for binding in bindings}
    return [by_ref[ref_id] for ref_id in ref_ids if ref_id in by_ref]


#: 人工命令的中文摘要，只用于工作台/工具展示。
_HUMAN_ACTIONS = {
    "candidate.act": "人工归类",
    "candidate.cleanup": "人工清理待归类池",
    "observation.observe": "人工加入观察",
    "observation.skip": "人工跳过候选",
    "observation.leave": "人工移出观察组",
    "observation.membership.save": "人工保存观察关系",
    "observation.star.set": "人工设置组内星标",
    "note.create": "人工新建笔记",
    "note.update": "人工修改笔记",
    "note.delete": "人工删除笔记",
    "monitoring.rule.update": "人工调整监控规则",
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
        self._grace_seconds = protocol.DEFAULT_CONNECTION_GRACE_SECONDS
        self._monotonic = time.monotonic
        self._disconnect_deadlines: dict[str, float] = {}
        # 连接登记/结算来自连接线程与维护线程，不能碰分发循环持有的主连接。
        self._aux_lock = threading.Lock()
        self._aux_connection: sqlite3.Connection | None = None

    @contextmanager
    def _aux_transaction(self) -> Iterator[sqlite3.Connection]:
        """连接身份相关的短事务走独立 SQLite 连接，避免跨线程 SAVEPOINT。"""
        with self._aux_lock:
            if self._aux_connection is None:
                self._aux_connection = self._storage.connect_worker()
            conn = self._aux_connection
            conn.execute("BEGIN IMMEDIATE")
            try:
                yield conn
                conn.execute("COMMIT")
            except BaseException:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise

    def close(self) -> None:
        with self._aux_lock:
            connection = self._aux_connection
            self._aux_connection = None
        if connection is not None:
            connection.close()

    # --- 宿主连接身份 -----------------------------------------------------

    def open_connection(self, client: dict[str, Any]) -> dict[str, Any]:
        """握手时登记/恢复一条宿主连接；返回稳定连接 ID 与续期凭据。

        同一 Profile 同时只允许一条尚未结算的协作连接：
        - 带有效 resumeToken 的握手接回原身份；旧 socket 若仍活跃，由服务层关闭。
        - 没有有效凭据时，活跃连接或宽限期内的断线连接会拒绝新身份；宽限到期
          先按真实回执结算旧连接，再发新身份。
        """
        profile_key = _client_text(client.get("profileKey"))
        label = _client_text(client.get("label"))
        resume = client.get("resume")
        now = self._clock()
        stamp = utc_stamp(now)
        with self._aux_transaction() as conn:
            if isinstance(resume, dict):
                resume_id = _client_text(resume.get("connectionId"))
                token = _client_text(resume.get("token"))
                if resume_id is not None and token is not None:
                    row = store.connection_row(conn, resume_id)
                    if (
                        row is not None
                        and row["state"] != "settled"
                        and row["token"] == token
                        and row["profile_key"] in (None, profile_key)
                    ):
                        if row["state"] == "active":
                            # 旧 socket 还没有被 Core 判定断开（例如宿主重启得很快）：
                            # 同一身份接续，换发凭据；服务层随后关闭旧 socket。
                            store.resume_connection(conn, resume_id, token, profile_key, stamp)
                            fresh = new_token()
                            store.rotate_connection_token(
                                conn, resume_id, token=fresh, at=stamp, host_label=label
                            )
                            return {
                                "connectionId": row["connection_id"],
                                "token": fresh,
                                "resumed": True,
                                "superseded": True,
                            }
                        if self._within_grace(resume_id):
                            resumed = store.resume_connection(
                                conn, resume_id, token, profile_key, stamp
                            )
                            if resumed is not None:
                                self._disconnect_deadlines.pop(resume_id, None)
                                return {
                                    "connectionId": resumed["connection_id"],
                                    "token": resumed["token"],
                                    "resumed": True,
                                }
            existing = (
                store.connection_for_profile(conn, profile_key)
                if profile_key is not None
                else None
            )
            if existing is not None:
                if existing["state"] == "active" or self._within_grace(existing["connection_id"]):
                    raise DomainError(
                        protocol.ERR_CONNECTION_IN_USE,
                        "同一 Profile 已有一条协作连接，或旧连接仍在重连宽限期；"
                        "请稍后重试，或由原连接带着 resumeToken 接回",
                    )
                # 宽限期已过：先按真实回执结算旧连接的在途写入，再发新身份。
            self._settle_expired_connections(conn, now, profile_key)
            connection_id = f"conn-{new_token()[:16]}"
            token = new_token()
            row = store.open_connection(
                conn,
                connection_id=connection_id,
                profile_key=profile_key,
                host_label=label,
                token=token,
                at=stamp,
            )
            return {"connectionId": row["connection_id"], "token": token, "resumed": False}

    def close_connection(self, connection_id: str) -> None:
        """连接断开：只标记该身份；宽限到期后再结算它登记的在途写入。"""
        with self._aux_transaction() as conn:
            if store.disconnect_connection(conn, connection_id, utc_stamp(self._clock())):
                self._disconnect_deadlines[connection_id] = self._monotonic() + self._grace_seconds

    def reconcile_connections(self) -> None:
        """Core 启动核对：上个进程的活动连接已没有 socket，统一转入宽限结算。

        不立即按回执结算：同一宿主可能在宽限内用原 resumeToken 接回身份；到期后
        仍由 `settle_expired` 按真实回执结算并允许新的协作连接接续。
        """
        with self._aux_transaction() as conn:
            store.disconnect_active_connections(conn, utc_stamp(self._clock()))
            deadline = self._monotonic() + self._grace_seconds
            self._disconnect_deadlines = dict.fromkeys(store.disconnected_connection_ids(conn), deadline)

    def _within_grace(self, connection_id: str) -> bool:
        return self._monotonic() < self._disconnect_deadlines.get(connection_id, 0.0)

    def _settle_expired_connections(
        self, conn: sqlite3.Connection, now: datetime, profile_key: str | None
    ) -> None:
        for connection_id in store.disconnected_connection_ids(conn, profile_key=profile_key):
            if self._within_grace(connection_id):
                continue
            self._settle_connection(conn, connection_id, now)
            store.mark_connection_settled(conn, connection_id, utc_stamp(now))
            self._disconnect_deadlines.pop(connection_id, None)

    def _settle_connection(
        self, conn: sqlite3.Connection, connection_id: str, now: datetime
    ) -> None:
        """按原 requestId 的真实回执结算一条断线连接登记的在途写入。"""
        stamp = utc_stamp(now)
        for write in store.inflight_writes(conn):
            if write.get("connectionId") != connection_id:
                continue
            receipt = conn.execute(
                "SELECT 1 FROM receipts WHERE request_id = ?", (write["requestId"],)
            ).fetchone()
            store.settle_write(
                conn,
                write["requestId"],
                state="committed" if receipt is not None else "failed",
                settled_at=stamp,
                note=(
                    "连接宽限期结束：领域回执已存在，按已提交结算。"
                    if receipt is not None
                    else "连接宽限期结束：没有领域回执，按未提交结算。"
                ),
            )

    def settle_expired(self) -> None:
        """维护线程调用：结算宽限已过的断线连接。"""
        now = self._clock()
        with self._aux_transaction() as conn:
            self._settle_expired_connections(conn, now, None)

    # --- 读取 ---

    def read_overview(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """工作台协作面板：已关联会话、待裁决冲突、在途写入与事实版本。"""
        with self._storage.transaction(read_only=True) as conn:
            current = current_context().profile_key
            projections = [
                projection
                for projection in (
                    store.session_projection_any(conn, row["session_id"])
                    for row in store.session_rows(conn)
                )
                if projection is not None
            ]
            sessions = [session for session in projections if session["ownerProfileKey"] in (None, current)]
            remote_sessions = [
                session for session in projections
                if current is not None and session["ownerProfileKey"] not in (None, current)
            ]
            conflicts = [store.conflict_view(conflict) for conflict in store.active_conflicts(conn)]
            writes = [store.write_view(write) for write in store.inflight_writes(conn)]
            facts_revision = self._storage.receipt_revision()
        return {
            "sessions": sessions,
            "remoteSessions": remote_sessions,
            "conflicts": conflicts,
            "writes": writes,
            "factsRevision": facts_revision,
        }

    def read_session(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        payload = payload or {}
        session_id = normalize_session_id(payload.get("sessionId"))
        with self._storage.transaction(read_only=True) as conn:
            session = store.session_projection(conn, session_id)
            if session is None:
                raise DomainError(
                    protocol.ERR_SESSION_NOT_LINKED, f"会话尚未关联 DailyScreen：{session_id}"
                )
            native = session["sessionId"]
            deliveries = store.deliveries_for_session(conn, session_id)
            inputs = store.inputs_for_session(conn, session_id)
            writes = store.writes_for_session(conn, session_id)
            for item in (*deliveries, *inputs, *writes):
                item["sessionId"] = native
            return {
                "session": session,
                "deliveries": deliveries,
                "inputs": inputs,
                "claimMessageIds": (
                    store.claim_message_ids(conn, session["sessionKey"]) if session["ownerProfileKey"] is None else []
                ),
                "writes": [
                    store.write_view(write) for write in writes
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
                if found is not None and payload.get("sessionId") is not None:
                    session_id = normalize_session_id(payload.get("sessionId"))
                    session = store.session_row(conn, session_id)
                    if session is None:
                        raise DomainError(protocol.ERR_SESSION_NOT_LINKED, "会话尚未关联")
                    self._write_scope(conn, session, found["inputId"])
            else:
                session_id = normalize_session_id(payload.get("sessionId"))
                native_message_id = normalize_message_id(payload.get("nativeMessageId"))
                found = store.input_by_message(conn, session_id, native_message_id)
        return {"input": found}

    def read_context(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """按消息或引用读回只读依据；找不到绑定给空数组，不把普通查询当成错误。

        读取键可组合：`refId`（可单独使用）优先于 `contextRef`；两者都给出时必须是
        同一条引用。给出引用时返回它的全部绑定（可按 `nativeMessageId` 收窄）与完整
        `reference`；只给会话时只返回绑定。按消息收窄时只有该消息确实绑定了这条引用
        才返回 `reference`，Host 据此判断这条输入没有采用它。引用不存在或不属于该
        会话时返回 `context-unavailable`，Host 据此给 GET 路由 404。
        """
        payload = payload or {}
        session_id = normalize_optional_text(
            payload.get("sessionId"), "sessionId", MAX_ID_CHARS
        )
        native_message_id = normalize_optional_text(
            payload.get("nativeMessageId"), "nativeMessageId", MAX_ID_CHARS
        )
        ref_id = (
            None
            if payload.get("refId") is None
            else normalize_context_ref(payload.get("refId"), "refId")
        )
        context_ref = (
            None
            if payload.get("contextRef") is None
            else normalize_context_ref(payload.get("contextRef"), "contextRef")
        )
        if ref_id is not None and context_ref is not None and ref_id != context_ref:
            raise invalid("refId 与 contextRef 必须是同一条引用")
        target_ref = ref_id if ref_id is not None else context_ref
        with self._storage.transaction(read_only=True) as conn:
            if target_ref is not None:
                reference = store.reference_row(conn, target_ref)
                session_key = (
                    store.resolve_session(conn, session_id, current_context().profile_key)
                    if session_id is not None
                    else None
                )
                if reference is None or (
                    session_id is not None and reference["sessionKey"] != session_key
                ):
                    raise DomainError(
                        protocol.ERR_CONTEXT_UNAVAILABLE,
                        f"页面对象引用 {target_ref} 不存在或不属于会话 "
                        f"{session_id or '（未指定）'}",
                    )
                bindings = store.bindings_for_reference(
                    conn, target_ref, native_message_id
                )
                return {
                    "sessionId": reference["sessionId"],
                    "nativeMessageId": native_message_id,
                    "reference": (
                        reference
                        if native_message_id is None or bindings
                        else None
                    ),
                    "bindings": bindings,
                }
            if session_id is None or store.session_row(conn, session_id) is None:
                # 还没绑定过任何引用的会话/消息不是错误，读取工具只回报空依据。
                return {
                    "sessionId": session_id,
                    "nativeMessageId": native_message_id,
                    "reference": None,
                    "bindings": [],
                }
            bindings = (
                store.bindings_for_message(conn, session_id, native_message_id)
                if native_message_id is not None
                else store.bindings_for_session(conn, session_id)
            )
            return {
                "sessionId": session_id,
                "nativeMessageId": native_message_id,
                "reference": None,
                "bindings": bindings,
            }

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

    def reconcile_writes(self) -> list[dict[str, Any]]:
        """启动核对：把上次进程遗留的 inflight 写入按真实回执结算。

        有回执说明领域命令已提交（进程在提交与结算之间中断）→ committed；没有回执
        说明领域命令没有执行完 → failed。只更新写入行本身，不回滚已提交的业务事实，
        也不替领域命令补写回执；旧进程来不及结算的写入不能一直拦住人工操作。
        """
        stamp = utc_stamp(self._clock())
        settled: list[dict[str, Any]] = []
        with self._storage.transaction() as conn:
            for write in store.inflight_writes(conn):
                receipt = self._storage.get_receipt(write["requestId"])
                if receipt is not None:
                    state = "committed"
                    note = "重启核对：领域回执已存在，按已提交结算。"
                else:
                    state = "failed"
                    note = "重启核对：没有领域回执，按未提交结算。"
                settled.append(
                    store.settle_write(
                        conn,
                        write["requestId"],
                        state=state,
                        settled_at=stamp,
                        note=note,
                    )
                )
        return settled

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
            session = store.session_row(conn, session_id)
            _require_claimed(session)
            if session is not None:
                self._check_child_scope(conn, session, scope)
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
            session = store.session_row(conn, session_id)
            if session is None:
                raise DomainError(
                    protocol.ERR_SESSION_NOT_LINKED, f"会话尚未关联 DailyScreen：{session_id}"
                )
            _require_claimed(session)
            delivery = store.delivery_by_token(conn, token)
            if delivery is None:
                raise DomainError(
                    protocol.ERR_DELIVERY_NOT_FOUND,
                    f"没有与标记 {token} 对应的交付；请发送交付时生成的草稿",
                )
            if delivery["sessionKey"] != session["session_id"]:
                raise DomainError(
                    protocol.ERR_TOKEN_MISMATCH, "这个输入依据标记属于另一个会话，不能在此绑定"
                )
            parent_input_id = self._check_child_scope(conn, session, delivery["scope"])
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
                parent_input_id=parent_input_id,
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

    # --- 原生页面对象引用 ---

    def fix_reference(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        """插入页面时固定只读引用：分配 refId、生成模型可见标签并幂等保存。

        同一会话内 (object, conditions, label) 内容摘要相同就复用同一条引用：用户
        反复插入同一个对象不会产生多个 refId，正文里的标记始终指向同一条事实。会话
        尚未关联时按 deliver 的方式登记，让它之后能被工具访问。
        """
        session_id = normalize_session_id(payload.get("sessionId"))
        page_object = normalize_page_object(payload.get("object"))
        conditions = normalize_reference_conditions(payload.get("conditions"))
        label = normalize_reference_label(payload.get("label"))
        digest = reference_digest(page_object, conditions, label)
        stamp = utc_stamp(now)
        with self._storage.transaction() as conn:
            _require_claimed(store.session_row(conn, session_id))
            store.ensure_session(conn, session_id, linked_at=stamp)
            reference = store.reference_by_digest(conn, session_id, digest)
            if reference is None:
                reference = store.insert_reference(
                    conn,
                    ref_id=new_ref_id(),
                    session_id=session_id,
                    object=page_object,
                    conditions=conditions,
                    label=label,
                    digest=digest,
                    created_at=stamp,
                )
            result = {
                "reference": reference,
                "serialized": build_context_ref_line(reference),
            }
            self._record(
                conn, request_id, actor_id, fingerprint, COMMAND_REFERENCE_FIX, result, now
            )
            return result

    def bind_references(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        """原生消息发送后按消息幂等绑定引用；重复调用返回同一组绑定。

        每条引用必须存在且属于该会话，否则 ``context-unavailable``：原生会话继续，
        读取工具据此告诉用户这条输入没有采用任何页面对象依据。
        """
        session_id = normalize_session_id(payload.get("sessionId"))
        native_message_id = normalize_message_id(payload.get("nativeMessageId"))
        context_refs = normalize_context_refs(payload.get("contextRefs"))
        stamp = utc_stamp(now)
        with self._storage.transaction() as conn:
            _require_claimed(store.session_row(conn, session_id))
            session_key = store.resolve_session(conn, session_id, current_context().profile_key)
            for ref_id in context_refs:
                reference = store.reference_row(conn, ref_id)
                if (
                    reference is None
                    or session_key is None
                    or reference["sessionKey"] != session_key
                ):
                    raise DomainError(
                        protocol.ERR_CONTEXT_UNAVAILABLE,
                        f"页面对象引用 {ref_id} 不存在或不属于会话 {session_id}",
                    )
            for ref_id in context_refs:
                if store.binding_row(conn, session_id, native_message_id, ref_id) is None:
                    store.insert_binding(
                        conn,
                        binding_id=new_binding_id(),
                        session_id=session_id,
                        native_message_id=native_message_id,
                        ref_id=ref_id,
                        bound_at=stamp,
                    )
            result = {
                "bindings": _ordered_bindings(
                    store.bindings_for_message(conn, session_id, native_message_id),
                    context_refs,
                )
            }
            self._record(
                conn, request_id, actor_id, fingerprint, COMMAND_REFERENCE_BIND, result, now
            )
            return result

    def register_child(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        """登记原生子会话：确定父输入范围。

        `parentInputId` 由 Host 从 `child.register` 的返回或父输入绑定结果传入：它
        必须属于父会话；父本身是子会话时，也接受父登记的 parent_input_id（嵌套）。
        已固定的父输入不能换成另一个（会扩大范围），null 可以升级为给定值。没有任何
        显式父输入时保持只读，绝不回退到「父会话最近一条已绑定输入」。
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
        requested_parent_input = normalize_optional_text(
            payload.get("parentInputId"), "parentInputId", MAX_ID_CHARS
        )
        stamp = utc_stamp(now)
        with self._storage.transaction() as conn:
            parent = store.session_row(conn, parent_session_id)
            if parent is None:
                raise DomainError(
                    protocol.ERR_SESSION_NOT_LINKED,
                    f"父会话尚未关联 DailyScreen：{parent_session_id}",
                )
            child = store.session_row(conn, child_session_id)
            _require_claimed(parent)
            _require_claimed(child)
            if child is not None and child["parent_session_id"] not in (
                None,
                parent["session_id"],
            ):
                raise DomainError(
                    protocol.ERR_CONFLICT_STATE,
                    "这个子会话已经登记到另一个父会话；不能借登记扩大既有范围",
                )
            fixed_parent_input_id = child["parent_input_id"] if child is not None else None
            if fixed_parent_input_id is not None:
                if (
                    requested_parent_input is not None
                    and requested_parent_input != fixed_parent_input_id
                ):
                    raise DomainError(
                        protocol.ERR_CONFLICT_STATE,
                        "这个子会话已经固定到另一个父输入；不能换成别的输入扩大范围",
                    )
                parent_input = store.input_by_id(conn, fixed_parent_input_id)
                if parent_input is None:
                    raise DomainError(
                        protocol.ERR_INPUT_MISSING,
                        f"子会话的父输入依据已不存在：{fixed_parent_input_id}",
                    )
            elif requested_parent_input is not None:
                parent_input = self._resolve_parent_input(
                    conn, parent, requested_parent_input
                )
            else:
                # 没有显式父输入：先保持只读；父委派后必须带 parentInputId 重新登记。
                parent_input = None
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

    def _resolve_parent_input(
        self, conn: sqlite3.Connection, parent: sqlite3.Row, input_id: str
    ) -> dict[str, Any]:
        """显式父输入：属于父会话的输入，或父自己登记的父输入（嵌套委派）。"""
        candidate = store.input_by_id(conn, input_id)
        if candidate is not None and candidate["sessionKey"] == parent["session_id"]:
            self._check_child_scope(conn, parent, candidate["scope"])
            return candidate
        if parent["parent_input_id"] == input_id:
            inherited = store.input_by_id(conn, input_id)
            if inherited is not None:
                return inherited
        raise DomainError(
            protocol.ERR_INPUT_MISSING,
            f"父输入 {input_id} 不属于父会话 {parent['session_id']}；不能借登记扩大范围",
        )

    @staticmethod
    def _check_child_scope(
        conn: sqlite3.Connection, session: sqlite3.Row, scope: dict[str, Any]
    ) -> str | None:
        """直接交付给子会话的输入，只能采用其登记父输入的子集。"""
        if not session["parent_session_id"]:
            return None
        parent_id = session["parent_input_id"]
        parent = None if parent_id is None else store.input_by_id(conn, parent_id)
        if parent is None:
            raise DomainError(protocol.ERR_INPUT_NOT_READY, "子会话尚未固定父输入，无法交付子范围")
        allowed = {entry["securityId"] for entry in parent["scope"]["securities"]}
        if any(entry["securityId"] not in allowed for entry in scope["securities"]):
            raise DomainError(protocol.ERR_OUT_OF_SCOPE, "子会话的交付范围超出了已固定的父输入")
        return parent_id

    # --- 在途写入 ---

    def check_agent_scope(
        self,
        *,
        actor_kind: str,
        session_id: str | None,
        input_id: str | None,
        security_id: str | None = None,
        group_id: str | None = None,
        monitoring: bool = False,
    ) -> None:
        """Core 对 Agent 命令的独立授权核验：人工调用直接放行。

        Host 在调用领域工具前已经执行 `write.begin`；这里再做一次 Core 侧核验，
        防止绕过 Host 的直接调用：会话必须已关联、输入依据固定、对象在范围内，
        规则管理还要求单独授予的 `monitoring` 范围。
        """
        if actor_kind != "agent":
            return
        if not session_id or not input_id:
            raise DomainError(
                protocol.ERR_OUT_OF_SCOPE,
                "Agent 写入需要固定的会话与输入依据；请从工作台委派后再操作",
            )
        with self._storage.transaction(read_only=True) as conn:
            session = store.session_row(conn, session_id)
            if session is None:
                raise DomainError(
                    protocol.ERR_SESSION_NOT_LINKED,
                    f"会话尚未关联 DailyScreen：{session_id}",
                )
            scope = self._write_scope(conn, session, input_id)
        if monitoring and scope.get("kind") != "monitoring":
            raise DomainError(
                protocol.ERR_OUT_OF_SCOPE,
                "规则管理需要单独授予的 monitoring 范围；本次输入没有该授权",
            )
        allowed = {item["securityId"] for item in scope.get("securities", [])}
        if security_id is not None and security_id not in allowed:
            raise DomainError(
                protocol.ERR_OUT_OF_SCOPE,
                f"证券 {security_id} 不在本次输入固定的范围内",
            )
        delegated_group = scope.get("groupId")
        if group_id is not None and delegated_group != group_id:
            # 没有组委派（groupId 为 null）不是「覆盖所有组」：证券范围/其他委派
            # 不能对任意观察组加星或写入。
            raise DomainError(
                protocol.ERR_OUT_OF_SCOPE,
                f"目标观察组 {group_id} 不在本次委派范围"
                f"（{delegated_group or '本次输入没有组委派'}）内",
            )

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
            _require_claimed(session)
            session_key = session["session_id"]
            existing = store.write_row(conn, domain_request_id)
            if existing is not None:
                self._verify_write_identity(existing, session_key, input_id, objects)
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
                if entry["kind"] == "monitoring-rule":
                    if scope.get("kind") != "monitoring":
                        raise DomainError(
                            protocol.ERR_OUT_OF_SCOPE,
                            "规则管理需要单独授予的 monitoring 范围；本次输入没有该授权",
                        )
                    continue
                if entry["kind"] == "observation-group":
                    delegated_group = scope.get("groupId")
                    if delegated_group != entry["id"]:
                        raise DomainError(
                            protocol.ERR_OUT_OF_SCOPE,
                            f"目标观察组 {entry['id']} 不在本次委派范围"
                            f"（{delegated_group or '本次输入没有组委派'}）内",
                        )
                    continue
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
                session_id=session_key,
                input_id=input_id,
                tool_call_id=tool_call_id,
                objects=objects,
                started_at=stamp,
                connection_id=current_context().connection_id,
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

    def verify_begin_identity(
        self, request_id: str, actor_id: str, payload: dict[str, Any]
    ) -> None:
        """`collaboration.write.begin` 命中既有回执时核对「是不是同一次登记」。

        `request_id` 是外层 `write.begin:<domain>` 身份；真正的写入行按
        `payload.requestId`（领域请求）查。只比较会话、输入与对象：toolCallId 是传输
        细节，换一次工具调用重试必须读回同一条写入。变更由 Core 转成 request-conflict。
        """
        domain_request_id = payload.get("requestId")
        if not isinstance(domain_request_id, str) or not domain_request_id.strip():
            raise invalid("requestId 必须是非空字符串")
        with self._storage.transaction(read_only=True) as conn:
            write = store.write_row(conn, domain_request_id.strip())
            if write is None:
                raise DomainError(
                    protocol.ERR_REQUEST_CONFLICT,
                    f"领域 requestId={domain_request_id!r} 没有已登记的写入行；请换一个 requestId",
                )
            session_id = normalize_session_id(payload.get("sessionId"))
            session_key = store.resolve_session(
                conn, session_id, current_context().profile_key
            )
        if session_key is None:
            raise DomainError(
                protocol.ERR_SESSION_NOT_LINKED, f"会话尚未关联 DailyScreen：{session_id}"
            )
        input_id = normalize_id(payload.get("inputId"), "inputId")
        objects = normalize_object_refs(payload.get("objects"))
        self._verify_write_identity(write, session_key, input_id, objects)

    @staticmethod
    def _verify_write_identity(
        write: dict[str, Any], session_id: str, input_id: str, objects: list[dict[str, str]]
    ) -> None:
        # toolCallId 是传输身份。原请求结果未知时可重试，终态失败后须重新确认业务动作。
        if (
            write["sessionKey"] != session_id
            or write["inputId"] != input_id
            or write["objects"] != objects
        ):
            raise DomainError(
                protocol.ERR_REQUEST_CONFLICT,
                f"领域 requestId={write['requestId']!r} 已经登记过另一组写入对象；"
                "请换一个 requestId 重新登记",
            )
        if write["state"] == "failed":
            raise DomainError(
                protocol.ERR_STATE_CONFLICT,
                "原写入已按失败结算。请重新读取对象与版本，确认后提交新请求。",
            )

    # --- 手动挂起 ---

    def _hold_target(self, conn: sqlite3.Connection, session_id: str, payload: dict[str, Any]) -> sqlite3.Row:
        key = normalize_optional_text(payload.get("sessionKey"), "sessionKey", MAX_ID_CHARS + 32)
        if key is None:
            session = store.session_row(conn, session_id) or store.foreign_session(
                conn, session_id, current_context().profile_key
            )
        else:
            session = store.session_row_raw(conn, key)
        if session is None or (session["native_session_id"] or session["session_id"]) != session_id:
            raise DomainError(protocol.ERR_SESSION_NOT_LINKED, f"未找到指定的协作会话：{session_id}")
        return session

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
            session = self._hold_target(conn, session_id, payload)
            session_key = session["session_id"]
            stamp = utc_stamp(now)
            store.hold_session(conn, session_key, reason, stamp)
            # 任意端都能发起挂起：Core 立即约束业务写入，原生暂停等所属端执行。
            store.set_native_hold(
                conn,
                session_key,
                "pending",
                at=stamp,
                intent_id=new_token(),
                note="Core 已挂起业务写入；等待会话所属端执行原生挂起。",
            )
            result = {"session": store.session_projection_any(conn, session_key)}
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
            session = self._hold_target(conn, session_id, payload)
            if session["hold_state"] != "held":
                raise DomainError(
                    protocol.ERR_STATE_CONFLICT, "会话当前没有挂起，无需继续"
                )
            key = session["session_id"]
            store.release_session(conn, key, utc_stamp(now))
            store.set_native_hold(
                conn,
                key,
                "release-pending",
                at=utc_stamp(now),
                intent_id=new_token(),
                note="业务写入已恢复；等待会话所属端结束原生占位。",
            )
            result = {"session": store.session_projection_any(conn, key)}
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_RESUME, result, now)
            return result

    def claim_session(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        """认领一条旧包留下的无归属会话；调用方须已在宿主核验原生会话存在。"""
        session_id = normalize_session_id(payload.get("sessionId"))
        title = normalize_optional_text(payload.get("title"), "title", MAX_SCOPE_LABEL)
        profile_key = current_context().profile_key
        if profile_key is None:
            raise DomainError(
                protocol.ERR_SESSION_NOT_OWNED, "当前连接没有 Profile 身份，不能认领旧会话"
            )
        with self._storage.transaction() as conn:
            existing = store.session_row(conn, session_id)
            if existing is None:
                existing = store.session_by_native(conn, session_id)
            if existing is None:
                raise DomainError(
                    protocol.ERR_SESSION_NOT_LINKED, f"会话尚未关联 DailyScreen：{session_id}"
                )
            owner = existing["profile_key"]
            if owner is not None and owner != profile_key:
                raise DomainError(
                    protocol.ERR_CLAIM_CONFLICT,
                    "这条原生会话已由另一个 Profile 认领；本端按自己的会话身份独立继续。",
                )
            evidence = payload.get("evidence")
            observed_message = evidence.get("nativeMessageId") if isinstance(evidence, dict) else None
            if owner is None and observed_message not in store.claim_message_ids(conn, existing["session_id"]):
                store.mark_ambiguous(
                    conn,
                    existing["session_id"],
                    "未在当前宿主历史中核对到与旧库对应的原生消息",
                    utc_stamp(now),
                )
                result = {
                    "session": store.session_projection_any(conn, existing["session_id"]),
                    "claimed": False,
                    "reason": "缺少与旧库对应的原生消息证据；保留历史并暂停原生写入。",
                }
                self._record(
                    conn, request_id, actor_id, fingerprint, COMMAND_SESSION_CLAIM, result, now
                )
                return result
            if not store.claim_session(
                conn,
                existing["session_id"],
                profile_key,
                current_context().label,
            ):
                raise DomainError(
                    protocol.ERR_CLAIM_CONFLICT,
                    "这条原生会话已由另一个 Profile 认领；本端按自己的会话身份独立继续。",
                )
            if title is not None:
                store.set_session_title(conn, existing["session_id"], title)
            result = {
                "session": store.session_projection(conn, existing["session_id"]),
                "claimed": True,
            }
            self._record(
                conn, request_id, actor_id, fingerprint, COMMAND_SESSION_CLAIM, result, now
            )
            return result

    def settle_native_hold(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        """所属端回报原生挂起/继续的实际结果；Core 据此更新意图状态。"""
        session_id = normalize_session_id(payload.get("sessionId"))
        intent_id = normalize_id(payload.get("intentId"), "intentId")
        applied = payload.get("applied")
        if not isinstance(applied, bool):
            raise invalid("applied 必须是 true 或 false")
        note = normalize_optional_text(payload.get("note"), "note", MAX_SCOPE_LABEL)
        with self._storage.transaction() as conn:
            session = store.session_row(conn, session_id)
            if session is None:
                raise DomainError(
                    protocol.ERR_SESSION_NOT_LINKED, f"会话尚未关联 DailyScreen：{session_id}"
                )
            owner = session["profile_key"]
            profile_key = current_context().profile_key
            if owner != profile_key or (owner is None and session["claim_state"] == "ambiguous"):
                raise DomainError(
                    protocol.ERR_SESSION_NOT_OWNED,
                    "只有会话所属 Profile 能回报原生挂起结果",
                )
            intent_state = session["native_hold_state"]
            if intent_id != session["native_hold_intent_id"] or intent_state not in ("pending", "release-pending"):
                return {"session": store.session_projection_any(conn, session["session_id"])}
            state = intent_state if not applied else "applied" if intent_state == "pending" else "none"
            store.set_native_hold(
                conn,
                session["session_id"],
                state,
                at=utc_stamp(now),
                intent_id=intent_id,
                note=note if applied else note or session["native_hold_note"],
            )
            result = {"session": store.session_projection(conn, session["session_id"])}
            self._record(
                conn, request_id, actor_id, fingerprint, COMMAND_NATIVE_HOLD_SETTLE, result, now
            )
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
        fingerprint: str,
        now: datetime,
    ) -> dict[str, Any] | None:
        """人工领域写入前检查同对象在途 Agent 写入；命中则登记 pending 冲突。

        只登记，不写回执、不提交：原人工请求保留在冲突行里，裁决后才能重放或作废。
        一次人工请求命中多个对象的在途写入时仍只建一条冲突，保存全部对象与全部写入；
        对象列表也包含当前没有在途写入、但这次人工请求仍会提交的对象：裁决期间相关
        Agent 不能抢先在那些对象上写入，收尾也必须等它们没有在途写入。
        同 requestId 重试必须逐字节核对原始身份（command/actor/payload 指纹），
        已是终态（agent-wins/abandoned）的请求明确拒绝，不能借重试重新提交。
        """
        with self._storage.transaction() as conn:
            existing = store.conflict_for_human_request(conn, request_id)
            if existing is not None:
                if existing["state"] in _CONFLICT_ACTIVE_STATES:
                    if not self._same_human_request(
                        existing, command_name, actor_id, payload, fingerprint
                    ):
                        raise DomainError(
                            protocol.ERR_REQUEST_CONFLICT,
                            f"requestId={request_id!r} 已经登记了另一组人工请求内容；"
                            "请换一个 requestId 重新提交",
                        )
                    return store.conflict_view(existing)
                if existing["state"] in ("agent-wins", "abandoned"):
                    raise DomainError(
                        protocol.ERR_REQUEST_CONFLICT,
                        f"requestId={request_id!r} 的人工请求已被裁决作废；"
                        "请换一个 requestId 重新提交",
                    )
                # human-wins 且已有回执时 Core.execute 会在进入这里之前重放；
                # 读不到回执只能说明数据状态异常，不能重新提交。
                raise DomainError(
                    protocol.ERR_CONFLICT_STATE,
                    f"requestId={request_id!r} 的冲突已经是 {existing['state']}，"
                    "但按原 requestId 读不到回执",
                )
            objects, truncated = self._human_objects(conn, command_name, payload)
            actor_session_key = (
                store.resolve_session(conn, session_id, current_context().profile_key)
                if session_id is not None
                else None
            )
            # 去重但保留第一次出现的顺序；这次人工请求涉及的全部对象都进入冲突，
            # 不只保存当前撞上写入的那几个。
            all_objects = list(
                {(entry["kind"], entry["id"]): entry for entry in objects}.values()
            )
            conflicted: list[dict[str, str]] = []
            writes: dict[str, dict[str, Any]] = {}
            for entry in all_objects:
                hits = [
                    write
                    for write in store.inflight_for_object(conn, entry["kind"], entry["id"])
                    if (
                        write["sessionKey"] != actor_session_key
                        if actor_session_key is not None
                        else write["sessionId"] != (session_id or "")
                    )
                ]
                if not hits:
                    continue
                conflicted.append(entry)
                for write in hits:
                    writes.setdefault(write["requestId"], write)
            if not writes:
                return None
            agent_writes = list(writes.values())
            primary = agent_writes[0]
            conflict = store.insert_conflict(
                conn,
                conflict_id=new_conflict_id(),
                object_kind=conflicted[0]["kind"],
                object_id=conflicted[0]["id"],
                agent_session_id=primary["sessionKey"],
                agent_write_request_id=primary["requestId"],
                agent_input_id=primary["inputId"],
                agent_tool_call_id=primary["toolCallId"],
                human_request_id=request_id,
                human_actor_id=actor_id,
                human_command=command_name,
                human_input=payload,
                human_fingerprint=fingerprint,
                objects=all_objects,
                agent_writes=[
                    {
                        "requestId": write["requestId"],
                        "sessionId": write["sessionId"],
                        "sessionKey": write["sessionKey"],
                        "inputId": write["inputId"],
                        "toolCallId": write["toolCallId"],
                    }
                    for write in agent_writes
                ],
                human_summary=self._human_summary(
                    command_name, all_objects, truncated=truncated
                ),
                created_at=utc_stamp(now),
            )
            return store.conflict_view(conflict)

    @staticmethod
    def _same_human_request(
        conflict: dict[str, Any],
        command_name: str,
        actor_id: str,
        payload: dict[str, Any],
        fingerprint: str,
    ) -> bool:
        """同 requestId 的重试是否仍是原载荷；旧行没有指纹时逐字段比较。"""
        recorded = conflict.get("humanFingerprint") or ""
        if recorded:
            return recorded == fingerprint
        return (
            conflict["humanCommand"] == command_name
            and conflict["humanActorId"] == actor_id
            and canonical_json(conflict["humanInput"] or {}) == canonical_json(payload)
        )

    def choose_conflict(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        """裁决：Agent 优先作废人工请求；人工优先等待结算或立即按最新事实提交。

        一个冲突可能涉及多个对象/多条 Agent 写入：人工优先挂起全部相关会话并返回全部
        在途写入；Agent 优先释放全部相关会话（同会话还有其他待裁决冲突则保持挂起）。
        """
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
                    result = self._agent_wins_answer(conn, conflict)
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
                    self._release_conflict_holds(conn, conflict, stamp)
                    current = store.conflict_row(conn, conflict_id)
                    assert current is not None
                    result = self._agent_wins_answer(conn, current)
            else:
                if conflict["state"] in ("agent-wins", "abandoned"):
                    raise DomainError(
                        protocol.ERR_CONFLICT_STATE,
                        f"冲突已经结束（{conflict['state']}），不能再选择人工优先",
                    )
                if conflict["state"] == "human-wins":
                    result = self._conflict_answer(conn, conflict)
                else:
                    inflight = store.inflight_for_objects(conn, conflict["objects"])
                    if conflict["state"] == "pending":
                        store.set_conflict_state(
                            conn,
                            conflict_id,
                            state="awaiting-agent",
                            decided_at=stamp,
                            note="等待在途 Agent 写入结算后，按最新事实提交人工动作。",
                        )
                    sessions = self._hold_conflict_sessions(
                        conn,
                        conflict,
                        reason=f"冲突 {conflict_id} 等待人工收尾",
                        now=now,
                    )
                    if inflight:
                        current = store.conflict_row(conn, conflict_id)
                        assert current is not None
                        result = {
                            "conflict": store.conflict_view(current),
                            "inflight": [store.write_view(write) for write in inflight],
                            "session": sessions[0] if sessions else None,
                            "sessions": sessions,
                        }
                    else:
                        try:
                            finished, sessions, receipt = self._complete_human_win(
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
                                "session": sessions[0] if sessions else None,
                                "sessions": sessions,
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
        """人工优先收尾：确认全部对象无在途、按最新事实提交，并挂起全部相关会话。"""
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
                    digest=self._human_fingerprint(conflict),
                    context=current_context(),
                )
                sessions = self._conflict_session_projections(conn, conflict)
                result = {
                    "conflict": store.conflict_view(conflict),
                    "session": sessions[0] if sessions else None,
                    "sessions": sessions,
                    "receipt": self._receipt_outcome(outcome),
                }
            elif conflict["state"] != "awaiting-agent":
                raise DomainError(
                    protocol.ERR_CONFLICT_STATE,
                    "还没有选择人工优先；先调用 collaboration.conflict.choose",
                )
            else:
                inflight = store.inflight_for_objects(conn, conflict["objects"])
                if inflight:
                    pending = "、".join(write["requestId"] for write in inflight)
                    raise DomainError(
                        protocol.ERR_AGENT_STILL_WRITING,
                        f"同对象仍有在途 Agent 写入未结算：{pending}；结算后再收尾",
                    )
                try:
                    finished, sessions, receipt = self._complete_human_win(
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
                        "session": sessions[0] if sessions else None,
                        "sessions": sessions,
                        "receipt": receipt,
                    }
            if result is not None:
                self._record(
                    conn, request_id, actor_id, fingerprint, COMMAND_CONFLICT_COMMIT, result, now
                )
        if failure is not None:
            raise failure
        assert result is not None
        return result

    # --- 内部 ---

    @staticmethod
    def _human_fingerprint(conflict: dict[str, Any]) -> str:
        """人工请求的原始身份指纹；旧行没有保存时按原载荷重算。"""
        recorded = conflict.get("humanFingerprint") or ""
        if recorded:
            return recorded
        return request_fingerprint(
            conflict["humanActorId"],
            conflict["humanCommand"],
            conflict["humanInput"] or {},
        )

    def _complete_human_win(
        self, conn: sqlite3.Connection, conflict: dict[str, Any], now: datetime
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any]]:
        """重放人工命令并落 human-wins；调用方持有外层事务。

        原请求若已被上次收尾提交（进程在回执与冲突状态之间中断），按原身份读回复执
        而不是再次执行；否则先刷新过期版本再走同一命令实现。两种情况都以冲突行保存的
        原始请求指纹记回执：刷新 `expectedRevision`/`expectedGroups` 只是按最新事实
        重校验，不改变「这是同一个人工请求」的身份。
        """
        human_fingerprint = self._human_fingerprint(conflict)
        existing = self._storage.get_receipt(conflict["humanRequestId"])
        if existing is not None:
            outcome = self._run_command(
                conflict["humanRequestId"],
                conflict["humanActorId"],
                conflict["humanCommand"],
                conflict["humanInput"],
                now,
                digest=human_fingerprint,
                context=current_context(),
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
                digest=human_fingerprint,
                context=current_context(),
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
        sessions = self._hold_conflict_sessions(
            conn,
            conflict,
            reason=f"冲突 {conflict['conflictId']} 人工优先已提交",
            now=now,
        )
        updated = store.conflict_row(conn, conflict["conflictId"])
        assert updated is not None
        return store.conflict_view(updated), sessions, self._receipt_outcome(outcome)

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
        elif command == "observation.star.set":
            group_id = refreshed.get("groupId")
            group = (
                observation_store.group(conn, group_id)
                if isinstance(group_id, str)
                else None
            )
            if group is not None:
                refreshed["expectedRevision"] = group["revision"]
        elif command == "monitoring.rule.update":
            rule_key = refreshed.get("ruleKey")
            if isinstance(rule_key, str):
                from ..monitoring import store as monitoring_store

                current = monitoring_store.rule(conn, rule_key)
                if current is not None:
                    refreshed["expectedVersion"] = current["version"]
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

    def _agent_wins_answer(
        self, conn: sqlite3.Connection, conflict: dict[str, Any]
    ) -> dict[str, Any]:
        """Agent 优先的结果：人工请求作废，不带在途清单，只回报全部相关会话。"""
        sessions = self._conflict_session_projections(conn, conflict)
        return {
            "conflict": store.conflict_view(conflict),
            "inflight": [],
            "session": sessions[0] if sessions else None,
            "sessions": sessions,
        }

    def _conflict_answer(
        self, conn: sqlite3.Connection, conflict: dict[str, Any]
    ) -> dict[str, Any]:
        """冲突的完整投影：全部对象的在途写入与全部相关会话。"""
        sessions = self._conflict_session_projections(conn, conflict)
        return {
            "conflict": store.conflict_view(conflict),
            "inflight": [
                store.write_view(write)
                for write in store.inflight_for_objects(conn, conflict["objects"])
            ],
            "session": sessions[0] if sessions else None,
            "sessions": sessions,
        }

    @staticmethod
    def _conflict_session_ids(conflict: dict[str, Any]) -> list[str]:
        keys = map(store.conflict_write_key, conflict["agentWrites"])
        return list(dict.fromkeys(key for key in keys if key))

    def _conflict_session_projections(
        self, conn: sqlite3.Connection, conflict: dict[str, Any]
    ) -> list[dict[str, Any]]:
        sessions = []
        for session_id in self._conflict_session_ids(conflict):
            # 冲突保存的是内部键；这里不能按当前裁决者的 Profile 再解析一次，
            # 否则两个 Profile 同名时会读到裁决者自己的会话。
            projection = store.session_projection_any(conn, session_id)
            if projection is not None:
                sessions.append(projection)
        return sessions

    def _hold_conflict_sessions(
        self,
        conn: sqlite3.Connection,
        conflict: dict[str, Any],
        *,
        reason: str,
        now: datetime,
    ) -> list[dict[str, Any]]:
        sessions = []
        for session_id in self._conflict_session_ids(conflict):
            projection = self._hold_agent_session(
                conn, session_id, reason=reason, now=now
            )
            if projection is not None:
                sessions.append(projection)
        return sessions

    def _release_conflict_holds(
        self, conn: sqlite3.Connection, conflict: dict[str, Any], at: str
    ) -> None:
        """Agent 优先时解除本冲突建立的全部相关会话挂起；仍有待裁决冲突就保持挂起。

        只释放挂起原因指向本冲突的占位：同一会话后来可能因另一个已经 human-wins 的
        冲突保持挂起，那次人工优先的结果不能被当前这条 agent-wins 顺手解除。
        """
        prefix = f"冲突 {conflict['conflictId']}"
        for session_id in self._conflict_session_ids(conflict):
            session = store.session_row_raw(conn, session_id)
            if session is None or session["hold_state"] != "held":
                continue
            if not (session["hold_reason"] or "").startswith(prefix):
                continue
            others = [
                other
                for other in store.active_conflicts_for_session(conn, session_id)
                if other["conflictId"] != conflict["conflictId"]
            ]
            if others:
                continue
            store.release_session(conn, session_id, at)
            # 裁决改回 Agent 优先：所属端可能已经执行过原生挂起，让它结束占位。
            if session["native_hold_state"] in ("pending", "applied"):
                store.set_native_hold(
                    conn,
                    session_id,
                    "release-pending",
                    at=at,
                    intent_id=new_token(),
                    note="冲突改判 Agent 优先，业务挂起已解除；等待会话所属端结束原生占位。",
                )

    def _hold_agent_session(
        self,
        conn: sqlite3.Connection,
        session_id: str,
        *,
        reason: str,
        now: datetime,
    ) -> dict[str, Any] | None:
        row = store.session_row_raw(conn, session_id)
        if row is None:
            return None
        key = row["session_id"]
        stamp = utc_stamp(now)
        store.hold_session(conn, key, reason, stamp)
        store.set_native_hold(
            conn,
            key,
            "pending",
            at=stamp,
            intent_id=new_token(),
            note="冲突裁决已挂起业务写入；等待会话所属端执行原生挂起。",
        )
        return store.session_projection_any(conn, key)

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
        登记时没有显式父输入的子会话保持只读：不回退到父会话「最近一条」输入，
        必须带 parentInputId 重新登记后才能写入。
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
            if input_row["sessionKey"] != session["session_id"]:
                raise DomainError(
                    protocol.ERR_INPUT_MISSING,
                    f"输入 {input_id} 不属于会话 {session['session_id']}",
                )
            authorization = input_row["authorization"] or {}
            if authorization.get("kind") not in ("delegation", "child"):
                raise DomainError(
                    protocol.ERR_INPUT_NOT_READY, f"输入 {input_id} 的授权依据不完整"
                )
            self._check_child_scope(conn, session, input_row["scope"])
            return input_row["scope"]
        if parent_input is not None:
            return parent_input["scope"]
        raise DomainError(
            protocol.ERR_INPUT_NOT_READY,
            "这条输入还没有固定的领域依据；只有显式委派或已登记的子会话才能写入",
        )

    @staticmethod
    def _lazy_child_parent_input(
        conn: sqlite3.Connection, session: sqlite3.Row
    ) -> dict[str, Any]:
        """父尚未固定输入的子会话：只读，必须带 parentInputId 重新登记后才能写入。"""
        raise DomainError(
            protocol.ERR_INPUT_NOT_READY,
            "子会话还没有登记的父输入依据；请用 child.register 的 parentInputId"
            " 固定父输入后再写入",
        )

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
        if command in ("observation.membership.save", "note.create", "observation.star.set"):
            security_id = payload.get("securityId")
            if isinstance(security_id, str) and security_id.strip():
                objects = [{"kind": "security", "id": security_id.strip()}]
                if command == "observation.star.set":
                    group_id = payload.get("groupId")
                    if isinstance(group_id, str) and group_id.strip():
                        objects.append({"kind": "observation-group", "id": group_id.strip()})
                return objects, False
            return [], False
        if command == "monitoring.rule.update":
            rule_key = payload.get("ruleKey")
            if isinstance(rule_key, str) and rule_key.strip():
                return [{"kind": "monitoring-rule", "id": rule_key.strip()}], False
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
        """清理池展开：与清理命令、`candidate.cleanup-pool` 共用同一选择规则。"""
        raw_date = payload.get("importDate")
        if raw_date is not None:
            if not isinstance(raw_date, str) or not raw_date.strip():
                # 日期非法时不猜范围：让清理命令自己给出 invalid-input。
                return [], False
            import_date: str | None = raw_date.strip()
        else:
            import_date = None
        pool = classification_store.cleanup_candidates(conn, import_date)
        truncated = len(pool) > MAX_WRITE_OBJECTS
        objects = [
            {"kind": "candidate", "id": candidate["candidateId"]}
            for candidate in pool[:MAX_WRITE_OBJECTS]
        ]
        return objects, truncated

    @staticmethod
    def _human_summary(
        command: str, objects: list[dict[str, str]], *, truncated: bool = False
    ) -> str:
        action = _HUMAN_ACTIONS.get(command, command)
        if len(objects) == 1:
            summary = f"{action}：{objects[0]['kind']} {objects[0]['id']}"
        else:
            first = objects[0]
            summary = f"{action}：{len(objects)} 个对象（{first['kind']} {first['id']} 等）"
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


def _client_text(raw: object) -> str | None:
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    return text[:200] if text else None


def _require_claimed(session: sqlite3.Row | None) -> None:
    if session is not None and session["profile_key"] is None and (
        session["claim_state"] == "ambiguous" or current_context().profile_key is not None
    ):
        raise DomainError(
            protocol.ERR_SESSION_AMBIGUOUS,
            "旧会话的归属待确认；请在能读到原会话历史的宿主打开协作面板后再试",
        )

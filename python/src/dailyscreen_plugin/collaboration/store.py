"""协作 Module 的 SQL：Session、交付、输入依据、在途写入与冲突。

短事务由调用方持有；这里只做行读写与 wire 投影。范围/引用/授权/对象列表存规范
JSON（`domain.canonical_json`），投影时解析回 camelCase 结构；时间列一律是 UTC 文本。
"""

from __future__ import annotations

import json
import sqlite3
from typing import Any

from ..domain import canonical_json

_SESSION_COLUMNS = (
    "session_id, title, linked_at, hold_state, hold_reason, held_at, released_at,"
    " parent_session_id, parent_input_id, run_id, provider, local"
)
_DELIVERY_COLUMNS = (
    "delivery_id, request_id, session_id, scope_json, reference_json, label, token,"
    " draft_text, created_at, state, input_id, native_message_id"
)
_INPUT_COLUMNS = (
    "input_id, session_id, native_message_id, delivery_id, parent_input_id,"
    " scope_json, reference_json, authorization_json, created_at"
)
_WRITE_COLUMNS = (
    "request_id, session_id, input_id, tool_call_id, object_kind, object_id,"
    " objects_json, state, started_at, settled_at, settle_note"
)
_CONFLICT_COLUMNS = (
    "conflict_id, object_kind, object_id, agent_session_id, agent_write_request_id,"
    " agent_input_id, agent_tool_call_id, human_request_id, human_actor_id, human_command,"
    " human_input_json, human_fingerprint, objects_json, agent_writes_json, human_summary,"
    " state, created_at, decided_at, note"
)
_REFERENCE_COLUMNS = (
    "ref_id, session_id, object_kind, object_id, object_json, conditions_json,"
    " label, digest, created_at"
)
_BINDING_COLUMNS = "binding_id, session_id, native_message_id, ref_id, bound_at"


def _loads(text: str | None) -> Any:
    return None if text in (None, "") else json.loads(text)


def _one(conn: sqlite3.Connection, sql: str, params: tuple[object, ...]) -> sqlite3.Row | None:
    return conn.execute(sql, params).fetchone()


def _count(conn: sqlite3.Connection, sql: str, params: tuple[object, ...]) -> int:
    row = conn.execute(sql, params).fetchone()
    return int(row[0] if row is not None else 0)


# --- Session -----------------------------------------------------------


def session_row(conn: sqlite3.Connection, session_id: str) -> sqlite3.Row | None:
    return _one(conn, f"SELECT {_SESSION_COLUMNS} FROM collab_sessions WHERE session_id = ?", (session_id,))


def session_rows(conn: sqlite3.Connection) -> list[sqlite3.Row]:
    return conn.execute(
        f"SELECT {_SESSION_COLUMNS} FROM collab_sessions ORDER BY linked_at ASC, session_id ASC"
    ).fetchall()


def ensure_session(
    conn: sqlite3.Connection, session_id: str, *, linked_at: str, title: str | None = None
) -> None:
    """登记会话关联；已存在时只更新可展示标题，不改首次关联时间与挂起状态。"""
    conn.execute(
        "INSERT OR IGNORE INTO collab_sessions (session_id, title, linked_at, hold_state, local)"
        " VALUES (?, ?, ?, 'none', 0)",
        (session_id, title, linked_at),
    )
    if title is not None:
        conn.execute("UPDATE collab_sessions SET title = ? WHERE session_id = ?", (title, session_id))


def set_child_link(
    conn: sqlite3.Connection,
    session_id: str,
    *,
    parent_session_id: str,
    parent_input_id: str | None,
    run_id: str | None,
    provider: str | None,
    local: bool,
) -> None:
    """把子会话关联到父输入的范围；子会话本身仍由原生父子关系创建。"""
    conn.execute(
        "UPDATE collab_sessions SET parent_session_id = ?, parent_input_id = ?,"
        " run_id = ?, provider = ?, local = ? WHERE session_id = ?",
        (parent_session_id, parent_input_id, run_id, provider, 1 if local else 0, session_id),
    )


def hold_session(conn: sqlite3.Connection, session_id: str, reason: str, at: str) -> None:
    row = session_row(conn, session_id)
    if row is None:
        return
    held_at = row["held_at"] if row["hold_state"] == "held" and row["held_at"] else at
    conn.execute(
        "UPDATE collab_sessions SET hold_state = 'held', hold_reason = ?, held_at = ?,"
        " released_at = NULL WHERE session_id = ?",
        (reason, held_at, session_id),
    )


def release_session(conn: sqlite3.Connection, session_id: str, at: str) -> None:
    conn.execute(
        "UPDATE collab_sessions SET hold_state = 'released', released_at = ?"
        " WHERE session_id = ? AND hold_state = 'held'",
        (at, session_id),
    )


def children(conn: sqlite3.Connection, session_id: str) -> list[str]:
    rows = conn.execute(
        "SELECT session_id FROM collab_sessions WHERE parent_session_id = ?"
        " ORDER BY linked_at ASC, session_id ASC",
        (session_id,),
    ).fetchall()
    return [row["session_id"] for row in rows]


def session_projection(conn: sqlite3.Connection, session_id: str) -> dict[str, Any] | None:
    row = session_row(conn, session_id)
    return None if row is None else _session(row, conn)


def _session(row: sqlite3.Row, conn: sqlite3.Connection) -> dict[str, Any]:
    session_id = row["session_id"]
    return {
        "sessionId": session_id,
        "title": row["title"],
        "linkedAt": row["linked_at"],
        "hold": {
            "state": row["hold_state"],
            "reason": row["hold_reason"],
            "heldAt": row["held_at"],
            "releasedAt": row["released_at"],
        },
        "parentSessionId": row["parent_session_id"],
        **({"childDelegation": {
            "parentInputId": row["parent_input_id"],
            "runId": row["run_id"] or "",
            "provider": row["provider"] or "",
            "local": bool(row["local"]),
        }} if row["parent_session_id"] is not None else {}),
        "children": children(conn, session_id),
        "deliveryCount": _count(
            conn, "SELECT COUNT(*) FROM collab_deliveries WHERE session_id = ?", (session_id,)
        ),
        "inputCount": _count(
            conn, "SELECT COUNT(*) FROM collab_inputs WHERE session_id = ?", (session_id,)
        ),
        "inflightWrites": _count(
            conn,
            "SELECT COUNT(*) FROM collab_writes WHERE session_id = ? AND state = 'inflight'",
            (session_id,),
        ),
        "pendingConflicts": pending_conflicts_for_session(conn, session_id),
    }


# --- 交付 --------------------------------------------------------------


def delivery_by_token(conn: sqlite3.Connection, token: str) -> dict[str, Any] | None:
    row = _one(conn, f"SELECT {_DELIVERY_COLUMNS} FROM collab_deliveries WHERE token = ?", (token,))
    return None if row is None else _delivery(row)


def delivery_by_request(conn: sqlite3.Connection, request_id: str) -> dict[str, Any] | None:
    row = _one(
        conn, f"SELECT {_DELIVERY_COLUMNS} FROM collab_deliveries WHERE request_id = ?", (request_id,)
    )
    return None if row is None else _delivery(row)


def insert_delivery(
    conn: sqlite3.Connection,
    *,
    delivery_id: str,
    request_id: str,
    session_id: str,
    scope: dict[str, Any],
    reference: dict[str, Any],
    label: str,
    token: str,
    draft_text: str,
    created_at: str,
) -> dict[str, Any]:
    conn.execute(
        "INSERT INTO collab_deliveries (delivery_id, request_id, session_id, scope_json,"
        " reference_json, label, token, draft_text, created_at, state)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft')",
        (
            delivery_id,
            request_id,
            session_id,
            canonical_json(scope),
            canonical_json(reference),
            label,
            token,
            draft_text,
            created_at,
        ),
    )
    delivery = delivery_by_request(conn, request_id)
    assert delivery is not None
    return delivery


def mark_delivery_delegated(
    conn: sqlite3.Connection, delivery_id: str, *, input_id: str, native_message_id: str
) -> None:
    conn.execute(
        "UPDATE collab_deliveries SET state = 'delegated', input_id = ?, native_message_id = ?"
        " WHERE delivery_id = ?",
        (input_id, native_message_id, delivery_id),
    )


def deliveries_for_session(conn: sqlite3.Connection, session_id: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        f"SELECT {_DELIVERY_COLUMNS} FROM collab_deliveries WHERE session_id = ?"
        " ORDER BY created_at DESC, delivery_id DESC",
        (session_id,),
    ).fetchall()
    return [_delivery(row) for row in rows]


def _delivery(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "deliveryId": row["delivery_id"],
        "sessionId": row["session_id"],
        "scope": _loads(row["scope_json"]),
        "reference": _loads(row["reference_json"]),
        "label": row["label"],
        "token": row["token"],
        "draftText": row["draft_text"],
        "createdAt": row["created_at"],
        "state": row["state"],
        "inputId": row["input_id"],
        "nativeMessageId": row["native_message_id"],
    }


# --- 输入依据 -----------------------------------------------------------


def input_by_message(
    conn: sqlite3.Connection, session_id: str, native_message_id: str
) -> dict[str, Any] | None:
    row = _one(
        conn,
        f"SELECT {_INPUT_COLUMNS} FROM collab_inputs"
        " WHERE session_id = ? AND native_message_id = ?",
        (session_id, native_message_id),
    )
    return None if row is None else _input(row)


def input_by_id(conn: sqlite3.Connection, input_id: str) -> dict[str, Any] | None:
    row = _one(conn, f"SELECT {_INPUT_COLUMNS} FROM collab_inputs WHERE input_id = ?", (input_id,))
    return None if row is None else _input(row)


def insert_input(
    conn: sqlite3.Connection,
    *,
    input_id: str,
    session_id: str,
    native_message_id: str,
    delivery_id: str | None,
    parent_input_id: str | None,
    scope: dict[str, Any],
    reference: dict[str, Any] | None,
    authorization: dict[str, Any],
    created_at: str,
) -> dict[str, Any]:
    conn.execute(
        "INSERT INTO collab_inputs (input_id, session_id, native_message_id, delivery_id,"
        " parent_input_id, scope_json, reference_json, authorization_json, created_at)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            input_id,
            session_id,
            native_message_id,
            delivery_id,
            parent_input_id,
            canonical_json(scope),
            None if reference is None else canonical_json(reference),
            canonical_json(authorization),
            created_at,
        ),
    )
    stored = input_by_id(conn, input_id)
    assert stored is not None
    return stored


def inputs_for_session(conn: sqlite3.Connection, session_id: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        f"SELECT {_INPUT_COLUMNS} FROM collab_inputs WHERE session_id = ?"
        " ORDER BY created_at DESC, input_id DESC",
        (session_id,),
    ).fetchall()
    return [_input(row) for row in rows]


def _input(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "inputId": row["input_id"],
        "sessionId": row["session_id"],
        "nativeMessageId": row["native_message_id"],
        "deliveryId": row["delivery_id"],
        "parentInputId": row["parent_input_id"],
        "scope": _loads(row["scope_json"]),
        "reference": _loads(row["reference_json"]),
        "authorization": _loads(row["authorization_json"]),
        "createdAt": row["created_at"],
    }


# --- 在途写入 -----------------------------------------------------------


def write_row(conn: sqlite3.Connection, request_id: str) -> dict[str, Any] | None:
    row = _one(conn, f"SELECT {_WRITE_COLUMNS} FROM collab_writes WHERE request_id = ?", (request_id,))
    return None if row is None else _write(row)


def insert_write(
    conn: sqlite3.Connection,
    *,
    request_id: str,
    session_id: str,
    input_id: str,
    tool_call_id: str | None,
    objects: list[dict[str, str]],
    started_at: str,
) -> dict[str, Any]:
    first = objects[0]
    conn.execute(
        "INSERT INTO collab_writes (request_id, session_id, input_id, tool_call_id, object_kind,"
        " object_id, objects_json, state, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'inflight', ?)",
        (
            request_id,
            session_id,
            input_id,
            tool_call_id,
            first["kind"],
            first["id"],
            canonical_json(objects),
            started_at,
        ),
    )
    stored = write_row(conn, request_id)
    assert stored is not None
    return stored


def settle_write(
    conn: sqlite3.Connection,
    request_id: str,
    *,
    state: str,
    settled_at: str,
    note: str | None,
) -> dict[str, Any]:
    conn.execute(
        "UPDATE collab_writes SET state = ?, settled_at = ?, settle_note = ? WHERE request_id = ?",
        (state, settled_at, note, request_id),
    )
    stored = write_row(conn, request_id)
    assert stored is not None
    return stored


def writes_for_session(conn: sqlite3.Connection, session_id: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        f"SELECT {_WRITE_COLUMNS} FROM collab_writes WHERE session_id = ?"
        " ORDER BY started_at DESC, request_id DESC",
        (session_id,),
    ).fetchall()
    return [_write(row) for row in rows]


def inflight_writes(conn: sqlite3.Connection, session_id: str | None = None) -> list[dict[str, Any]]:
    if session_id is None:
        rows = conn.execute(
            f"SELECT {_WRITE_COLUMNS} FROM collab_writes WHERE state = 'inflight'"
            " ORDER BY started_at ASC, request_id ASC"
        ).fetchall()
    else:
        rows = conn.execute(
            f"SELECT {_WRITE_COLUMNS} FROM collab_writes"
            " WHERE state = 'inflight' AND session_id = ?"
            " ORDER BY started_at ASC, request_id ASC",
            (session_id,),
        ).fetchall()
    return [_write(row) for row in rows]


def inflight_for_object(
    conn: sqlite3.Connection, object_kind: str, object_id: str
) -> list[dict[str, Any]]:
    """同对象的在途写入；对象列表存在 JSON 里，数据量小，按行过滤即可。"""
    return inflight_for_objects(conn, [{"kind": object_kind, "id": object_id}])


def inflight_for_objects(
    conn: sqlite3.Connection, objects: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """任一对象被这条在途写入涉及就算命中（一次写入可覆盖多个对象）。"""
    wanted = {(entry["kind"], entry["id"]) for entry in objects}
    return [
        write
        for write in inflight_writes(conn)
        if any((entry["kind"], entry["id"]) in wanted for entry in write["objects"])
    ]


def write_view(write: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in write.items() if key != "objects"}


def _write(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "requestId": row["request_id"],
        "sessionId": row["session_id"],
        "inputId": row["input_id"],
        "toolCallId": row["tool_call_id"],
        "objectKind": row["object_kind"],
        "objectId": row["object_id"],
        "objects": _loads(row["objects_json"]) or [],
        "state": row["state"],
        "startedAt": row["started_at"],
        "settledAt": row["settled_at"],
    }


# --- 冲突 --------------------------------------------------------------


def conflict_row(conn: sqlite3.Connection, conflict_id: str) -> dict[str, Any] | None:
    row = _one(
        conn, f"SELECT {_CONFLICT_COLUMNS} FROM collab_conflicts WHERE conflict_id = ?", (conflict_id,)
    )
    return None if row is None else _conflict(row)


def insert_conflict(
    conn: sqlite3.Connection,
    *,
    conflict_id: str,
    object_kind: str,
    object_id: str,
    agent_session_id: str,
    agent_write_request_id: str,
    agent_input_id: str,
    agent_tool_call_id: str | None,
    human_request_id: str,
    human_actor_id: str,
    human_command: str,
    human_input: dict[str, Any],
    human_fingerprint: str,
    objects: list[dict[str, str]],
    agent_writes: list[dict[str, Any]],
    human_summary: str,
    created_at: str,
) -> dict[str, Any]:
    """登记一条待裁决冲突。

    主字段（object_kind/object_id 与 agent_*）保留首个对象与首条写入，供旧读取方与
    索引继续使用；`objects_json`/`agent_writes_json` 保存这次冲突涉及的全部对象与
    全部在途写入，批量裁决和提交前检查都以完整列表为准。
    """
    conn.execute(
        "INSERT INTO collab_conflicts (conflict_id, object_kind, object_id, agent_session_id,"
        " agent_write_request_id, agent_input_id, agent_tool_call_id, human_request_id,"
        " human_actor_id, human_command, human_input_json, human_fingerprint, objects_json,"
        " agent_writes_json, human_summary, state, created_at)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
        (
            conflict_id,
            object_kind,
            object_id,
            agent_session_id,
            agent_write_request_id,
            agent_input_id,
            agent_tool_call_id,
            human_request_id,
            human_actor_id,
            human_command,
            canonical_json(human_input),
            human_fingerprint,
            canonical_json(objects),
            canonical_json(agent_writes),
            human_summary,
            created_at,
        ),
    )
    stored = conflict_row(conn, conflict_id)
    assert stored is not None
    return stored


def set_conflict_state(
    conn: sqlite3.Connection,
    conflict_id: str,
    *,
    state: str,
    decided_at: str | None = None,
    note: str | None = None,
) -> None:
    row = conflict_row(conn, conflict_id)
    if row is None:
        return
    decided = row["decidedAt"] if row["decidedAt"] and decided_at is None else decided_at
    conn.execute(
        "UPDATE collab_conflicts SET state = ?, decided_at = ?, note = ? WHERE conflict_id = ?",
        (state, decided, note, conflict_id),
    )


def set_conflict_note(conn: sqlite3.Connection, conflict_id: str, note: str | None) -> None:
    conn.execute(
        "UPDATE collab_conflicts SET note = ? WHERE conflict_id = ?", (note, conflict_id)
    )


def conflicts(
    conn: sqlite3.Connection,
    *,
    session_id: str | None = None,
    state: str | None = None,
    limit: int = 100,
) -> list[dict[str, Any]]:
    """冲突投影，最近在前。

    会话过滤按完整的 `agentWrites` 判断（批量冲突可能由多个会话的写入触发），
    不能只看主字段里的第一个会话。
    """
    query = f"SELECT {_CONFLICT_COLUMNS} FROM collab_conflicts"
    params: list[object] = []
    if state is not None:
        query += " WHERE state = ?"
        params.append(state)
    query += " ORDER BY created_at DESC, conflict_id DESC"
    rows = [_conflict(row) for row in conn.execute(query, params).fetchall()]
    if session_id is not None:
        rows = [
            conflict
            for conflict in rows
            if any(write["sessionId"] == session_id for write in conflict["agentWrites"])
        ]
    return rows[:limit]


def active_conflicts(conn: sqlite3.Connection, limit: int = 100) -> list[dict[str, Any]]:
    return [
        conflict
        for conflict in conflicts(conn, limit=limit)
        if conflict["state"] in ("pending", "awaiting-agent")
    ]


def active_conflict_for_object(
    conn: sqlite3.Connection, object_kind: str, object_id: str
) -> dict[str, Any] | None:
    for conflict in conflicts(conn, limit=500):
        if conflict["state"] not in ("pending", "awaiting-agent"):
            continue
        if any(
            entry["kind"] == object_kind and entry["id"] == object_id
            for entry in conflict["objects"]
        ):
            return conflict
    return None


def conflict_for_human_request(
    conn: sqlite3.Connection, request_id: str
) -> dict[str, Any] | None:
    """同 requestId 登记过的冲突（任何状态）；身份核对与终态重试都看这一条。"""
    for conflict in conflicts(conn, limit=500):
        if conflict["humanRequestId"] == request_id:
            return conflict
    return None


def active_conflicts_for_session(
    conn: sqlite3.Connection, session_id: str, limit: int = 500
) -> list[dict[str, Any]]:
    """与某会话有关且仍待裁决的冲突；写入引用在 JSON 里，按完整列表判断。"""
    return [
        conflict
        for conflict in conflicts(conn, limit=limit)
        if conflict["state"] in ("pending", "awaiting-agent")
        and any(write["sessionId"] == session_id for write in conflict["agentWrites"])
    ]


def pending_conflicts_for_session(conn: sqlite3.Connection, session_id: str) -> int:
    return len(active_conflicts_for_session(conn, session_id))


def conflict_view(conflict: dict[str, Any]) -> dict[str, Any]:
    """wire 投影：人工请求的完整入参、操作者与请求指纹留在库里供收尾重放，不进入展示投影。"""
    return {
        key: value
        for key, value in conflict.items()
        if key not in ("humanActorId", "humanInput", "humanFingerprint")
    }


def _conflict(row: sqlite3.Row) -> dict[str, Any]:
    # 旧行（schema 13 之前）没有完整对象/写入列表：回退到主对象与主写入字段。
    objects = _loads(row["objects_json"]) or [
        {"kind": row["object_kind"], "id": row["object_id"]}
    ]
    agent_writes = _loads(row["agent_writes_json"]) or [
        {
            "requestId": row["agent_write_request_id"],
            "sessionId": row["agent_session_id"],
            "inputId": row["agent_input_id"],
            "toolCallId": row["agent_tool_call_id"],
        }
    ]
    return {
        "conflictId": row["conflict_id"],
        "objectKind": row["object_kind"],
        "objectId": row["object_id"],
        "agentSessionId": row["agent_session_id"],
        "agentWriteRequestId": row["agent_write_request_id"],
        "agentInputId": row["agent_input_id"],
        "agentToolCallId": row["agent_tool_call_id"],
        "humanRequestId": row["human_request_id"],
        "humanActorId": row["human_actor_id"],
        "humanCommand": row["human_command"],
        "humanInput": _loads(row["human_input_json"]),
        "humanFingerprint": row["human_fingerprint"] or "",
        "objects": objects,
        "agentWrites": agent_writes,
        "humanSummary": row["human_summary"],
        "state": row["state"],
        "createdAt": row["created_at"],
        "decidedAt": row["decided_at"],
        "note": row["note"],
    }


# --- 原生页面对象引用 ---------------------------------------------------


def reference_row(conn: sqlite3.Connection, ref_id: str) -> dict[str, Any] | None:
    row = _one(
        conn, f"SELECT {_REFERENCE_COLUMNS} FROM collab_references WHERE ref_id = ?", (ref_id,)
    )
    return None if row is None else _reference(row)


def reference_by_digest(
    conn: sqlite3.Connection, session_id: str, digest: str
) -> dict[str, Any] | None:
    """同一会话内同一内容摘要的引用；重复插入页面时返回同一条。"""
    row = _one(
        conn,
        f"SELECT {_REFERENCE_COLUMNS} FROM collab_references"
        " WHERE session_id = ? AND digest = ?",
        (session_id, digest),
    )
    return None if row is None else _reference(row)


def insert_reference(
    conn: sqlite3.Connection,
    *,
    ref_id: str,
    session_id: str,
    object: dict[str, Any],
    conditions: dict[str, Any],
    label: str,
    digest: str,
    created_at: str,
) -> dict[str, Any]:
    conn.execute(
        "INSERT INTO collab_references (ref_id, session_id, object_kind, object_id,"
        " object_json, conditions_json, label, digest, created_at)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            ref_id,
            session_id,
            object["kind"],
            object["id"],
            canonical_json(object),
            canonical_json(conditions),
            label,
            digest,
            created_at,
        ),
    )
    stored = reference_row(conn, ref_id)
    assert stored is not None
    return stored


def _reference(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "refId": row["ref_id"],
        "sessionId": row["session_id"],
        "object": _loads(row["object_json"]),
        "conditions": _loads(row["conditions_json"]),
        "label": row["label"],
        "fixedAt": row["created_at"],
    }


def binding_row(
    conn: sqlite3.Connection, session_id: str, native_message_id: str, ref_id: str
) -> sqlite3.Row | None:
    row = _one(
        conn,
        f"SELECT {_BINDING_COLUMNS} FROM collab_reference_bindings"
        " WHERE session_id = ? AND native_message_id = ? AND ref_id = ?",
        (session_id, native_message_id, ref_id),
    )
    return None if row is None else row


def insert_binding(
    conn: sqlite3.Connection,
    *,
    binding_id: str,
    session_id: str,
    native_message_id: str,
    ref_id: str,
    bound_at: str,
) -> None:
    """幂等插入绑定：同 (session, message, ref) 已存在时保留首次绑定时刻。"""
    conn.execute(
        "INSERT OR IGNORE INTO collab_reference_bindings"
        " (binding_id, session_id, native_message_id, ref_id, bound_at)"
        " VALUES (?, ?, ?, ?, ?)",
        (binding_id, session_id, native_message_id, ref_id, bound_at),
    )


def bindings_for_message(
    conn: sqlite3.Connection, session_id: str, native_message_id: str
) -> list[dict[str, Any]]:
    rows = conn.execute(
        f"SELECT {_BINDING_COLUMNS} FROM collab_reference_bindings"
        " WHERE session_id = ? AND native_message_id = ?"
        " ORDER BY bound_at ASC, rowid ASC",
        (session_id, native_message_id),
    ).fetchall()
    return _bindings(conn, rows)


def bindings_for_reference(
    conn: sqlite3.Connection, ref_id: str, native_message_id: str | None = None
) -> list[dict[str, Any]]:
    """一条引用被哪些原生消息采用；可按消息再收窄。"""
    query = f"SELECT {_BINDING_COLUMNS} FROM collab_reference_bindings WHERE ref_id = ?"
    params: tuple[object, ...] = (ref_id,)
    if native_message_id is not None:
        query += " AND native_message_id = ?"
        params += (native_message_id,)
    query += " ORDER BY bound_at ASC, rowid ASC"
    return _bindings(conn, conn.execute(query, params).fetchall())


def bindings_for_session(conn: sqlite3.Connection, session_id: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        f"SELECT {_BINDING_COLUMNS} FROM collab_reference_bindings WHERE session_id = ?"
        " ORDER BY bound_at ASC, rowid ASC",
        (session_id,),
    ).fetchall()
    return _bindings(conn, rows)


def _bindings(
    conn: sqlite3.Connection, rows: list[sqlite3.Row]
) -> list[dict[str, Any]]:
    """绑定投影：每条都带完整引用；同一引用只解析一次。"""
    references: dict[str, dict[str, Any]] = {}
    bindings: list[dict[str, Any]] = []
    for row in rows:
        ref_id = row["ref_id"]
        reference = references.get(ref_id)
        if reference is None:
            reference = reference_row(conn, ref_id)
            if reference is None:
                continue
            references[ref_id] = reference
        bindings.append(
            {
                "contextRef": ref_id,
                "sessionId": row["session_id"],
                "nativeMessageId": row["native_message_id"],
                "reference": reference,
                "boundAt": row["bound_at"],
            }
        )
    return bindings


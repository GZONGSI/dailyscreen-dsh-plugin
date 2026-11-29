"""协作 Module 的 SQL：Session、交付、输入依据、在途写入与冲突。

短事务由调用方持有；这里只做行读写与 wire 投影。范围/引用/授权/对象列表存规范
JSON（`domain.canonical_json`），投影时解析回 camelCase 结构；时间列一律是 UTC 文本。
"""

from __future__ import annotations

import json
import secrets
import sqlite3
from typing import Any

from ..domain import canonical_json

_SESSION_COLUMNS = (
    "session_id, native_session_id, profile_key, host_label, claim_state,"
    " native_hold_state, native_hold_at, native_hold_note, native_hold_intent_id, title, linked_at,"
    " hold_state, hold_reason, held_at, released_at,"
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
    " objects_json, state, started_at, settled_at, settle_note, connection_id"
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


def _current_profile() -> str | None:
    from ..request_context import current_context

    return current_context().profile_key


def _resolve(
    conn: sqlite3.Connection,
    session_id: str,
    *,
    create: bool = False,
    linked_at: str = "",
    title: str | None = None,
    host_label: str | None = None,
) -> str | None:
    """把业务层传入的原生 ID 解析成内部键；已是内部键时原样返回。

    Profile 从当前调用的请求上下文读取：同一段服务代码在两端调用时各自落到
    自己的会话记录，不把 Profile 塞进业务载荷或回执身份。
    """
    raw = session_row_raw(conn, session_id)
    if raw is not None:
        owner = raw["profile_key"]
        profile = _current_profile()
        if owner is None or profile is None or owner == profile:
            return session_id
    return resolve_session(
        conn,
        session_id,
        _current_profile(),
        create=create,
        linked_at=linked_at,
        title=title,
        host_label=host_label,
    )


def session_row_raw(conn: sqlite3.Connection, session_id: str) -> sqlite3.Row | None:
    return _one(conn, f"SELECT {_SESSION_COLUMNS} FROM collab_sessions WHERE session_id = ?", (session_id,))


# --- Session -----------------------------------------------------------


def session_row(conn: sqlite3.Connection, session_id: str) -> sqlite3.Row | None:
    key = _resolve(conn, session_id)
    return None if key is None else session_row_raw(conn, key)


def native_session_id(conn: sqlite3.Connection, session_id: str) -> str:
    """内部会话键对应的宿主可见 ID；老记录没有独立列时就是内部键本身。"""
    row = conn.execute(
        "SELECT native_session_id FROM collab_sessions WHERE session_id = ?", (session_id,)
    ).fetchone()
    return str(row[0]) if row is not None and row[0] else session_id


def session_rows(conn: sqlite3.Connection) -> list[sqlite3.Row]:
    return conn.execute(
        f"SELECT {_SESSION_COLUMNS} FROM collab_sessions ORDER BY linked_at ASC, session_id ASC"
    ).fetchall()


def resolve_session(
    conn: sqlite3.Connection,
    native_id: str,
    profile_key: str | None,
    *,
    create: bool = False,
    linked_at: str = "",
    title: str | None = None,
    host_label: str | None = None,
) -> str | None:
    """把宿主看到的原生 Session ID 解析成 Core 内部键。

    - 同一 Profile 同一原生 ID 复用一条记录；
    - 旧包留下的无归属记录由第一个能核验它的 Profile 认领（原子 UPDATE）；
    - 另一个 Profile 使用相同原生 ID 时创建独立内部键（带 Profile 后缀），
      两个会话的交付、输入、写入与挂起各自隔离；
    - `create=False` 时找不到就返回 None，由调用方按未关联处理。
    """
    if not isinstance(native_id, str) or native_id == "":
        return None
    if profile_key is None:
        if session_row_raw(conn, native_id) is not None:
            return native_id
        if not create:
            return None
        conn.execute(
            "INSERT INTO collab_sessions (session_id, native_session_id, claim_state, title,"
            " linked_at, hold_state, local) VALUES (?, ?, 'unclaimed', ?, ?, 'none', 0)",
            (native_id, native_id, title, linked_at),
        )
        return native_id
    row = conn.execute(
        "SELECT session_id FROM collab_sessions WHERE native_session_id = ? AND profile_key = ?",
        (native_id, profile_key),
    ).fetchone()
    if row is not None:
        return str(row["session_id"])
    legacy = conn.execute(
        "SELECT session_id FROM collab_sessions WHERE session_id = ? AND profile_key IS NULL",
        (native_id,),
    ).fetchone()
    if legacy is not None:
        # 旧记录先保留为无归属，等宿主核验后显式认领；不能由第一个写入者顺带占有。
        return str(legacy["session_id"])
    if not create:
        return None
    internal = native_id
    if session_row_raw(conn, internal) is not None:
        suffix = profile_key[-10:] if len(profile_key) >= 10 else profile_key
        internal = f"{native_id}@{suffix}"
        counter = 1
        while session_row_raw(conn, internal) is not None:
            internal = f"{native_id}@{suffix}-{counter}"
            counter += 1
    conn.execute(
        "INSERT INTO collab_sessions (session_id, native_session_id, profile_key, host_label,"
        " claim_state, title, linked_at, hold_state, local) VALUES (?, ?, ?, ?, 'owned', ?, ?, 'none', 0)",
        (internal, native_id, profile_key, host_label, title, linked_at),
    )
    return internal


def ensure_session(
    conn: sqlite3.Connection,
    session_id: str,
    *,
    linked_at: str,
    title: str | None = None,
    profile_key: str | None = None,
    host_label: str | None = None,
) -> str:
    """登记会话关联；已存在时只更新可展示标题，不改首次关联时间与挂起状态。"""
    key = resolve_session(
        conn,
        session_id,
        profile_key if profile_key is not None else _current_profile(),
        create=True,
        linked_at=linked_at,
        title=title,
        host_label=host_label,
    )
    assert key is not None
    if title is not None:
        conn.execute("UPDATE collab_sessions SET title = ? WHERE session_id = ?", (title, key))
    return key


def claim_session(
    conn: sqlite3.Connection, session_id: str, profile_key: str, host_label: str | None
) -> bool:
    """显式认领一条无归属旧会话；已被其他 Profile 认领时不覆盖。"""
    row = session_row(conn, session_id)
    if row is None or row["profile_key"] not in (None, profile_key):
        return False
    conn.execute(
        "UPDATE collab_sessions SET profile_key = ?, host_label = ?, claim_state = 'owned'"
        " WHERE session_id = ? AND (profile_key IS NULL OR profile_key = ?)",
        (profile_key, host_label, session_id, profile_key),
    )
    return True


def mark_ambiguous(conn: sqlite3.Connection, session_id: str, note: str, at: str) -> None:
    conn.execute(
        "UPDATE collab_sessions SET claim_state = 'ambiguous', native_hold_note = ?"
        " WHERE session_id = ? AND claim_state <> 'owned'",
        (note, session_id),
    )


def claim_message_ids(conn: sqlite3.Connection, session_key: str) -> list[str]:
    return [row[0] for row in conn.execute(
        "SELECT native_message_id FROM collab_inputs WHERE session_id = ?"
        " UNION SELECT native_message_id FROM collab_reference_bindings WHERE session_id = ?",
        (session_key, session_key),
    ) if row[0]]


def set_native_hold(
    conn: sqlite3.Connection, session_id: str, state: str, *, at: str, intent_id: str,
    note: str | None = None,
) -> None:
    conn.execute(
        "UPDATE collab_sessions SET native_hold_state = ?, native_hold_at = ?, native_hold_note = ?,"
        " native_hold_intent_id = ?"
        " WHERE session_id = ?",
        (state, at, note, intent_id, session_id),
    )


def set_session_title(conn: sqlite3.Connection, session_id: str, title: str) -> None:
    key = _resolve(conn, session_id)
    if key is None:
        return
    conn.execute("UPDATE collab_sessions SET title = ? WHERE session_id = ?", (title, key))


def set_child_link(    conn: sqlite3.Connection,
    session_id: str,
    *,
    parent_session_id: str,
    parent_input_id: str | None,
    run_id: str | None,
    provider: str | None,
    local: bool,
) -> None:
    """把子会话关联到父输入的范围；子会话本身仍由原生父子关系创建。"""
    child = _resolve(conn, session_id)
    parent = _resolve(conn, parent_session_id)
    if child is None or parent is None:
        return
    conn.execute(
        "UPDATE collab_sessions SET parent_session_id = ?, parent_input_id = ?,"
        " run_id = ?, provider = ?, local = ? WHERE session_id = ?",
        (parent, parent_input_id, run_id, provider, 1 if local else 0, child),
    )


def hold_session(conn: sqlite3.Connection, session_id: str, reason: str, at: str) -> None:
    key = session_id if session_row_raw(conn, session_id) is not None else _resolve(conn, session_id)
    if key is None:
        return
    row = session_row_raw(conn, key)
    if row is None:
        return
    held_at = row["held_at"] if row["hold_state"] == "held" and row["held_at"] else at
    conn.execute(
        "UPDATE collab_sessions SET hold_state = 'held', hold_reason = ?, held_at = ?,"
        " released_at = NULL WHERE session_id = ?",
        (reason, held_at, key),
    )


def release_session(conn: sqlite3.Connection, session_id: str, at: str) -> None:
    key = session_id if session_row_raw(conn, session_id) is not None else _resolve(conn, session_id)
    if key is None:
        return
    conn.execute(
        "UPDATE collab_sessions SET hold_state = 'released', released_at = ?"
        " WHERE session_id = ? AND hold_state = 'held'",
        (at, key),
    )


def children(conn: sqlite3.Connection, session_id: str) -> list[str]:
    rows = conn.execute(
        "SELECT session_id FROM collab_sessions WHERE parent_session_id = ?"
        " ORDER BY linked_at ASC, session_id ASC",
        (session_id,),
    ).fetchall()
    return [row["session_id"] for row in rows]


def session_by_native(conn: sqlite3.Connection, native_id: str) -> sqlite3.Row | None:
    """按宿主可见 ID 找记录（不区分 Profile）；只用于认领/诊断。"""
    return _one(
        conn,
        f"SELECT {_SESSION_COLUMNS} FROM collab_sessions WHERE native_session_id = ?"
        " ORDER BY linked_at ASC, session_id ASC LIMIT 1",
        (native_id,),
    )


def foreign_session(
    conn: sqlite3.Connection, native_id: str, profile_key: str | None
) -> sqlite3.Row | None:
    """另一端唯一拥有的同名会话；用于跨端发起挂起/继续，不授予本端写入。

    同一 Profile 自己已有记录时由正常解析命中，不走这里；只有一条外部记录
    且本端没有同名记录时才允许引用，避免同 ID 隔离后误操作另一端的会话。
    """
    if profile_key is None:
        return None
    own = conn.execute(
        "SELECT 1 FROM collab_sessions WHERE native_session_id = ? AND profile_key = ?",
        (native_id, profile_key),
    ).fetchone()
    if own is not None:
        return None
    rows = conn.execute(
        f"SELECT {_SESSION_COLUMNS} FROM collab_sessions"
        " WHERE native_session_id = ? AND profile_key IS NOT NULL AND profile_key <> ?",
        (native_id, profile_key),
    ).fetchall()
    return rows[0] if len(rows) == 1 else None


def session_projection_any(conn: sqlite3.Connection, session_id: str) -> dict[str, Any] | None:
    """按内部键投影（overview 诊断用）：不按当前 Profile 收窄。"""
    row = session_row_raw(conn, session_id)
    return None if row is None else _session(row, conn)


def session_projection(conn: sqlite3.Connection, session_id: str) -> dict[str, Any] | None:
    row = session_row_raw(conn, session_id)
    profile = _current_profile()
    if row is not None and row["profile_key"] not in (None, profile):
        row = None
    if row is None:
        row = session_row(conn, session_id)
    return None if row is None else _session(row, conn)


def _session(row: sqlite3.Row, conn: sqlite3.Connection) -> dict[str, Any]:
    session_id = row["session_id"]
    native = row["native_session_id"] or session_id
    parent_key = row["parent_session_id"]
    return {
        "sessionId": native,
        "sessionKey": session_id,
        "ownerProfileKey": row["profile_key"],
        "ownerLabel": row["host_label"],
        "claimState": row["claim_state"],
        "nativeHold": {
            "state": row["native_hold_state"],
            "intentId": row["native_hold_intent_id"],
            "at": row["native_hold_at"],
            "note": row["native_hold_note"],
        },
        "title": row["title"],
        "linkedAt": row["linked_at"],
        "hold": {
            "state": row["hold_state"],
            "reason": row["hold_reason"],
            "heldAt": row["held_at"],
            "releasedAt": row["released_at"],
        },
        "parentSessionId": (
            native_session_id(conn, parent_key) if parent_key is not None else None
        ),
        "parentSessionKey": parent_key,
        **({"childDelegation": {
            "parentInputId": row["parent_input_id"],
            "runId": row["run_id"] or "",
            "provider": row["provider"] or "",
            "local": bool(row["local"]),
        }} if parent_key is not None else {}),
        "children": [native_session_id(conn, child) for child in children(conn, session_id)],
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
    return None if row is None else _delivery(row, conn)


def delivery_by_request(conn: sqlite3.Connection, request_id: str) -> dict[str, Any] | None:
    row = _one(
        conn, f"SELECT {_DELIVERY_COLUMNS} FROM collab_deliveries WHERE request_id = ?", (request_id,)
    )
    return None if row is None else _delivery(row, conn)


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
    key = _resolve(conn, session_id)
    if key is None:
        raise ValueError(f"会话尚未关联：{session_id}")
    conn.execute(
        "INSERT INTO collab_deliveries (delivery_id, request_id, session_id, scope_json,"
        " reference_json, label, token, draft_text, created_at, state)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft')",
        (
            delivery_id,
            request_id,
            key,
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
    key = _resolve(conn, session_id)
    if key is None:
        return []
    rows = conn.execute(
        f"SELECT {_DELIVERY_COLUMNS} FROM collab_deliveries WHERE session_id = ?"
        " ORDER BY created_at DESC, delivery_id DESC",
        (key,),
    ).fetchall()
    return [_delivery(row, conn) for row in rows]


def _delivery(row: sqlite3.Row, conn: sqlite3.Connection) -> dict[str, Any]:
    return {
        "deliveryId": row["delivery_id"],
        # 宿主只认原生会话 ID；内部键只用于本模块与冲突定位。
        "sessionId": native_session_id(conn, row["session_id"]),
        "sessionKey": row["session_id"],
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
    key = _resolve(conn, session_id)
    if key is None:
        return None
    row = _one(
        conn,
        f"SELECT {_INPUT_COLUMNS} FROM collab_inputs"
        " WHERE session_id = ? AND native_message_id = ?",
        (key, native_message_id),
    )
    return None if row is None else _input(row, conn)


def input_by_id(conn: sqlite3.Connection, input_id: str) -> dict[str, Any] | None:
    row = _one(conn, f"SELECT {_INPUT_COLUMNS} FROM collab_inputs WHERE input_id = ?", (input_id,))
    return None if row is None else _input(row, conn)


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
    key = _resolve(conn, session_id)
    if key is None:
        raise ValueError(f"会话尚未关联：{session_id}")
    conn.execute(
        "INSERT INTO collab_inputs (input_id, session_id, native_message_id, delivery_id,"
        " parent_input_id, scope_json, reference_json, authorization_json, created_at)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            input_id,
            key,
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
    key = _resolve(conn, session_id)
    if key is None:
        return []
    rows = conn.execute(
        f"SELECT {_INPUT_COLUMNS} FROM collab_inputs WHERE session_id = ?"
        " ORDER BY created_at DESC, input_id DESC",
        (key,),
    ).fetchall()
    return [_input(row, conn) for row in rows]


def _input(row: sqlite3.Row, conn: sqlite3.Connection) -> dict[str, Any]:
    return {
        "inputId": row["input_id"],
        "sessionId": native_session_id(conn, row["session_id"]),
        "sessionKey": row["session_id"],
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
    return None if row is None else _write(row, conn)


def insert_write(
    conn: sqlite3.Connection,
    *,
    request_id: str,
    session_id: str,
    input_id: str,
    tool_call_id: str | None,
    objects: list[dict[str, str]],
    started_at: str,
    connection_id: str | None = None,
) -> dict[str, Any]:
    first = objects[0]
    key = _resolve(conn, session_id)
    if key is None:
        raise ValueError(f"会话尚未关联：{session_id}")
    conn.execute(
        "INSERT INTO collab_writes (request_id, session_id, input_id, tool_call_id, object_kind,"
        " object_id, objects_json, state, started_at, connection_id)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, 'inflight', ?, ?)",
        (
            request_id,
            key,
            input_id,
            tool_call_id,
            first["kind"],
            first["id"],
            canonical_json(objects),
            started_at,
            connection_id,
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
    key = _resolve(conn, session_id)
    if key is None:
        return []
    rows = conn.execute(
        f"SELECT {_WRITE_COLUMNS} FROM collab_writes WHERE session_id = ?"
        " ORDER BY started_at DESC, request_id DESC",
        (key,),
    ).fetchall()
    return [_write(row, conn) for row in rows]


def inflight_writes(conn: sqlite3.Connection, session_id: str | None = None) -> list[dict[str, Any]]:
    if session_id is None:
        rows = conn.execute(
            f"SELECT {_WRITE_COLUMNS} FROM collab_writes WHERE state = 'inflight'"
            " ORDER BY started_at ASC, request_id ASC"
        ).fetchall()
    else:
        key = _resolve(conn, session_id)
        if key is None:
            return []
        rows = conn.execute(
            f"SELECT {_WRITE_COLUMNS} FROM collab_writes"
            " WHERE state = 'inflight' AND session_id = ?"
            " ORDER BY started_at ASC, request_id ASC",
            (key,),
        ).fetchall()
    return [_write(row, conn) for row in rows]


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


def _write(row: sqlite3.Row, conn: sqlite3.Connection) -> dict[str, Any]:
    return {
        "requestId": row["request_id"],
        "sessionId": native_session_id(conn, row["session_id"]),
        "sessionKey": row["session_id"],
        "inputId": row["input_id"],
        "toolCallId": row["tool_call_id"],
        "objectKind": row["object_kind"],
        "objectId": row["object_id"],
        "objects": _loads(row["objects_json"]) or [],
        "state": row["state"],
        "startedAt": row["started_at"],
        "settledAt": row["settled_at"],
        "connectionId": row["connection_id"],
    }


# --- 冲突 --------------------------------------------------------------


def conflict_row(conn: sqlite3.Connection, conflict_id: str) -> dict[str, Any] | None:
    row = _one(
        conn, f"SELECT {_CONFLICT_COLUMNS} FROM collab_conflicts WHERE conflict_id = ?", (conflict_id,)
    )
    return None if row is None else _conflict(row, conn)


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
    rows = [_conflict(row, conn) for row in conn.execute(query, params).fetchall()]
    if session_id is not None:
        key = _resolve(conn, session_id)
        if key is None:
            return []
        rows = [
            conflict
            for conflict in rows
            if any(conflict_write_key(write) == key for write in conflict["agentWrites"])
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
    """与某会话有关且仍待裁决的冲突；写入引用在 JSON 里，按完整列表判断。

    调用方传的是内部会话键（会话投影/冲突行里的身份），不能再次按当前 Profile
    解析：同名原生 ID 的另一端会话会被解析到本端自己的记录上。
    """
    key = session_id if session_row_raw(conn, session_id) is not None else _resolve(conn, session_id)
    if key is None:
        return []
    return [
        conflict
        for conflict in conflicts(conn, limit=limit)
        if conflict["state"] in ("pending", "awaiting-agent")
        and any(conflict_write_key(write) == key for write in conflict["agentWrites"])
    ]


def pending_conflicts_for_session(conn: sqlite3.Connection, session_id: str) -> int:
    return len(active_conflicts_for_session(conn, session_id))


def conflict_write_key(write: dict[str, Any]) -> str:
    """冲突里保存的会话内部键。

    schema 27 之前的旧行没有 `sessionKey`，其 `sessionId` 就是内部键；新行
    `sessionId` 是宿主可见的原生 ID，`sessionKey` 才是内部键。
    """
    return str(write.get("sessionKey") or write.get("sessionId") or "")


def conflict_view(conflict: dict[str, Any]) -> dict[str, Any]:
    """wire 投影：人工请求的完整入参、操作者与请求指纹留在库里供收尾重放，不进入展示投影。"""
    return {
        key: value
        for key, value in conflict.items()
        if key not in ("humanActorId", "humanInput", "humanFingerprint")
    }


def _conflict(row: sqlite3.Row, conn: sqlite3.Connection) -> dict[str, Any]:
    # 旧行（schema 13 之前）没有完整对象/写入列表：回退到主对象与主写入字段。
    objects = _loads(row["objects_json"]) or [
        {"kind": row["object_kind"], "id": row["object_id"]}
    ]
    agent_session_key = row["agent_session_id"]
    agent_writes = _loads(row["agent_writes_json"]) or [
        {
            "requestId": row["agent_write_request_id"],
            "sessionId": row["agent_session_id"],
            "sessionKey": row["agent_session_id"],
            "inputId": row["agent_input_id"],
            "toolCallId": row["agent_tool_call_id"],
        }
    ]
    return {
        "conflictId": row["conflict_id"],
        "objectKind": row["object_kind"],
        "objectId": row["object_id"],
        # 宿主可见的原生 ID；内部键只留在 agentWrites 的 sessionKey 中。
        "agentSessionId": native_session_id(conn, agent_session_key),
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
    return None if row is None else _reference(row, conn)


def reference_by_digest(
    conn: sqlite3.Connection, session_id: str, digest: str
) -> dict[str, Any] | None:
    """同一会话内同一内容摘要的引用；重复插入页面时返回同一条。"""
    key = _resolve(conn, session_id)
    if key is None:
        return None
    row = _one(
        conn,
        f"SELECT {_REFERENCE_COLUMNS} FROM collab_references"
        " WHERE session_id = ? AND digest = ?",
        (key, digest),
    )
    return None if row is None else _reference(row, conn)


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
    key = _resolve(conn, session_id)
    if key is None:
        raise ValueError(f"会话尚未关联：{session_id}")
    conn.execute(
        "INSERT INTO collab_references (ref_id, session_id, object_kind, object_id,"
        " object_json, conditions_json, label, digest, created_at)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            ref_id,
            key,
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


def _reference(row: sqlite3.Row, conn: sqlite3.Connection | None = None) -> dict[str, Any]:
    key = row["session_id"]
    return {
        "refId": row["ref_id"],
        "sessionId": native_session_id(conn, key) if conn is not None else key,
        "sessionKey": key,
        "object": _loads(row["object_json"]),
        "conditions": _loads(row["conditions_json"]),
        "label": row["label"],
        "fixedAt": row["created_at"],
    }


def binding_row(
    conn: sqlite3.Connection, session_id: str, native_message_id: str, ref_id: str
) -> sqlite3.Row | None:
    key = _resolve(conn, session_id)
    if key is None:
        return None
    row = _one(
        conn,
        f"SELECT {_BINDING_COLUMNS} FROM collab_reference_bindings"
        " WHERE session_id = ? AND native_message_id = ? AND ref_id = ?",
        (key, native_message_id, ref_id),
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
    key = _resolve(conn, session_id)
    if key is None:
        return
    conn.execute(
        "INSERT OR IGNORE INTO collab_reference_bindings"
        " (binding_id, session_id, native_message_id, ref_id, bound_at)"
        " VALUES (?, ?, ?, ?, ?)",
        (binding_id, key, native_message_id, ref_id, bound_at),
    )


def bindings_for_message(
    conn: sqlite3.Connection, session_id: str, native_message_id: str
) -> list[dict[str, Any]]:
    key = _resolve(conn, session_id)
    if key is None:
        return []
    rows = conn.execute(
        f"SELECT {_BINDING_COLUMNS} FROM collab_reference_bindings"
        " WHERE session_id = ? AND native_message_id = ?"
        " ORDER BY bound_at ASC, rowid ASC",
        (key, native_message_id),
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
    key = _resolve(conn, session_id)
    if key is None:
        return []
    rows = conn.execute(
        f"SELECT {_BINDING_COLUMNS} FROM collab_reference_bindings WHERE session_id = ?"
        " ORDER BY bound_at ASC, rowid ASC",
        (key,),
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
                "sessionId": native_session_id(conn, row["session_id"]),
                "sessionKey": row["session_id"],
                "nativeMessageId": row["native_message_id"],
                "reference": reference,
                "boundAt": row["bound_at"],
            }
        )
    return bindings


# --- 宿主连接身份 -------------------------------------------------------


def connection_row(conn: sqlite3.Connection, connection_id: str) -> sqlite3.Row | None:
    return _one(
        conn,
        "SELECT connection_id, profile_key, host_label, token, state, opened_at,"
        " last_seen_at, disconnected_at, settled_at, resume_count"
        " FROM collab_connections WHERE connection_id = ?",
        (connection_id,),
    )


def connection_for_profile(conn: sqlite3.Connection, profile_key: str) -> sqlite3.Row | None:
    """该 Profile 尚未结算的协作连接；同一 Profile 同时最多一条。"""
    return _one(
        conn,
        "SELECT connection_id, profile_key, host_label, token, state, opened_at,"
        " last_seen_at, disconnected_at, settled_at, resume_count"
        " FROM collab_connections WHERE profile_key = ? AND state <> 'settled'"
        " ORDER BY opened_at DESC LIMIT 1",
        (profile_key,),
    )


def rotate_connection_token(
    conn: sqlite3.Connection,
    connection_id: str,
    *,
    token: str,
    at: str,
    host_label: str | None,
) -> sqlite3.Row:
    """接续同一连接身份时换发新凭据；旧 socket 随新握手失效。"""
    conn.execute(
        "UPDATE collab_connections SET token = ?, host_label = ?, state = 'active',"
        " disconnected_at = NULL, last_seen_at = ? WHERE connection_id = ?",
        (token, host_label, at, connection_id),
    )
    row = connection_row(conn, connection_id)
    assert row is not None
    return row


def disconnect_active_connections(conn: sqlite3.Connection, at: str) -> int:
    """Core 启动核对：上个进程留下的活动连接已没有 socket，统一进入宽限结算。

    不立刻按回执结算：宿主可能在这段时间里用原 resumeToken 接回同一身份；
    宽限到期后仍由 `settle_expired` 按真实回执结算。
    """
    cursor = conn.execute(
        "UPDATE collab_connections SET state = 'disconnected', disconnected_at = ?"
        " WHERE state = 'active'",
        (at,),
    )
    return int(cursor.rowcount or 0)


def resume_connection(
    conn: sqlite3.Connection, connection_id: str, token: str, profile_key: str | None, at: str
) -> sqlite3.Row | None:
    """宽限内按原凭据接回同一连接身份；跨 Profile 或凭据不符不接。"""
    row = connection_row(conn, connection_id)
    if row is None or row["token"] != token:
        return None
    if row["profile_key"] not in (None, profile_key):
        return None
    if row["state"] == "settled":
        return None
    conn.execute(
        "UPDATE collab_connections SET state = 'active', disconnected_at = NULL,"
        " last_seen_at = ?, resume_count = resume_count + 1,"
        " profile_key = COALESCE(profile_key, ?) WHERE connection_id = ?",
        (at, profile_key, connection_id),
    )
    return connection_row(conn, connection_id)


def open_connection(
    conn: sqlite3.Connection,
    *,
    connection_id: str,
    profile_key: str | None,
    host_label: str | None,
    token: str,
    at: str,
) -> sqlite3.Row:
    conn.execute(
        "INSERT INTO collab_connections (connection_id, profile_key, host_label, token, state,"
        " opened_at, last_seen_at) VALUES (?, ?, ?, ?, 'active', ?, ?)"
        " ON CONFLICT(connection_id) DO UPDATE SET profile_key = excluded.profile_key,"
        " host_label = excluded.host_label, token = excluded.token, state = 'active',"
        " opened_at = excluded.opened_at, last_seen_at = excluded.last_seen_at,"
        " disconnected_at = NULL, settled_at = NULL",
        (connection_id, profile_key, host_label, token, at, at),
    )
    row = connection_row(conn, connection_id)
    assert row is not None
    return row


def disconnect_connection(conn: sqlite3.Connection, connection_id: str, at: str) -> bool:
    return conn.execute(
        "UPDATE collab_connections SET state = 'disconnected', disconnected_at = ?"
        " WHERE connection_id = ? AND state = 'active'",
        (at, connection_id),
    ).rowcount != 0


def disconnected_connection_ids(
    conn: sqlite3.Connection, *, profile_key: str | None = None
) -> list[str]:
    query = "SELECT connection_id FROM collab_connections WHERE state = 'disconnected'"
    params: tuple[object, ...] = ()
    if profile_key is not None:
        query += " AND profile_key = ?"
        params += (profile_key,)
    return [row["connection_id"] for row in conn.execute(query, params)]


def mark_connection_settled(conn: sqlite3.Connection, connection_id: str, at: str) -> None:
    conn.execute(
        "UPDATE collab_connections SET state = 'settled', settled_at = ?"
        " WHERE connection_id = ?",
        (at, connection_id),
    )


def new_connection_token() -> str:
    return secrets.token_hex(16)


"""个股笔记的持久化读写：按证券归属、跨导入日期与入口共用。"""

from __future__ import annotations

import sqlite3
from typing import Any


def _note(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "noteId": row["note_id"],
        "securityId": row["security_id"],
        "body": row["body"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
        "revision": int(row["revision"]),
    }


def list_for_security(conn: sqlite3.Connection, security_id: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT note_id, security_id, body, created_at, updated_at, revision"
        " FROM notes WHERE security_id = ?"
        " ORDER BY updated_at DESC, note_id DESC",
        (security_id,),
    ).fetchall()
    return [_note(row) for row in rows]


def get(conn: sqlite3.Connection, note_id: str) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT note_id, security_id, body, created_at, updated_at, revision"
        " FROM notes WHERE note_id = ?",
        (note_id,),
    ).fetchone()
    return None if row is None else _note(row)


def insert(conn: sqlite3.Connection, *, note_id: str, security_id: str, body: str, at: str) -> dict[str, Any]:
    conn.execute(
        "INSERT INTO notes (note_id, security_id, body, created_at, updated_at, revision)"
        " VALUES (?, ?, ?, ?, ?, 1)",
        (note_id, security_id, body, at, at),
    )
    note = get(conn, note_id)
    assert note is not None
    return note


def update_body(
    conn: sqlite3.Connection, note_id: str, body: str, updated_at: str
) -> dict[str, Any]:
    conn.execute(
        "UPDATE notes SET body = ?, updated_at = ?, revision = revision + 1 WHERE note_id = ?",
        (body, updated_at, note_id),
    )
    note = get(conn, note_id)
    assert note is not None
    return note


def delete(conn: sqlite3.Connection, note_id: str) -> None:
    conn.execute("DELETE FROM notes WHERE note_id = ?", (note_id,))

"""观察组与成员关系的持久化读写（短事务由调用方持有）。"""

from __future__ import annotations

import sqlite3
from typing import Any

_GROUP_COLUMNS = """
    g.group_id, g.name, g.is_default, g.revision, g.created_at,
    (SELECT COUNT(*) FROM observation_memberships m WHERE m.group_id = g.group_id) AS member_count
"""


def _group(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "groupId": row["group_id"],
        "name": row["name"],
        "isDefault": bool(row["is_default"]),
        "revision": int(row["revision"]),
        "createdAt": row["created_at"],
        "memberCount": int(row["member_count"]),
    }


def groups(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute(
        f"SELECT {_GROUP_COLUMNS} FROM observation_groups g"
        " ORDER BY g.is_default DESC, g.created_at ASC, g.rowid ASC"
    ).fetchall()
    return [_group(row) for row in rows]


def group(conn: sqlite3.Connection, group_id: str) -> dict[str, Any] | None:
    row = conn.execute(
        f"SELECT {_GROUP_COLUMNS} FROM observation_groups g WHERE g.group_id = ?",
        (group_id,),
    ).fetchone()
    return None if row is None else _group(row)


def group_by_name(conn: sqlite3.Connection, name: str) -> dict[str, Any] | None:
    row = conn.execute(
        f"SELECT {_GROUP_COLUMNS} FROM observation_groups g WHERE g.name = ?",
        (name,),
    ).fetchone()
    return None if row is None else _group(row)


def groups_for_security(conn: sqlite3.Connection, security_id: str) -> list[dict[str, Any]]:
    """该证券当前所属的现存组，带组版本与组内星标；详情与关系编辑共用。"""
    rows = conn.execute(
        f"""
        SELECT {_GROUP_COLUMNS}, m.starred, m.star_reason
        FROM observation_groups g
        JOIN observation_memberships m ON m.group_id = g.group_id
        WHERE m.security_id = ?
        ORDER BY g.is_default DESC, g.created_at ASC, g.rowid ASC
        """,
        (security_id,),
    ).fetchall()
    return [
        {**_group(row), "starred": bool(row["starred"]), "reason": row["star_reason"]}
        for row in rows
    ]


def group_map(conn: sqlite3.Connection) -> dict[str, dict[str, Any]]:
    return {row["groupId"]: row for row in groups(conn)}


def create_group(
    conn: sqlite3.Connection, *, group_id: str, name: str, created_at: str
) -> dict[str, Any]:
    conn.execute(
        "INSERT INTO observation_groups (group_id, name, is_default, revision, created_at, updated_at)"
        " VALUES (?, ?, 0, 0, ?, ?)",
        (group_id, name, created_at, created_at),
    )
    row = group(conn, group_id)
    assert row is not None
    return row


def rename_group(conn: sqlite3.Connection, group_id: str, name: str, updated_at: str) -> None:
    conn.execute(
        "UPDATE observation_groups SET name = ?, revision = revision + 1, updated_at = ?"
        " WHERE group_id = ?",
        (name, updated_at, group_id),
    )


def delete_group(conn: sqlite3.Connection, group_id: str) -> list[str]:
    """删除组与该组关系，返回受影响的证券；其他组、处理状态与笔记不动。"""
    rows = conn.execute(
        "SELECT security_id FROM observation_memberships WHERE group_id = ?",
        (group_id,),
    ).fetchall()
    conn.execute("DELETE FROM observation_memberships WHERE group_id = ?", (group_id,))
    conn.execute("DELETE FROM observation_groups WHERE group_id = ?", (group_id,))
    return [row["security_id"] for row in rows]


def memberships(conn: sqlite3.Connection, security_id: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT group_id, created_at, starred, star_reason FROM observation_memberships"
        " WHERE security_id = ? ORDER BY created_at ASC, rowid ASC",
        (security_id,),
    ).fetchall()
    return [
        {
            "groupId": row["group_id"],
            "createdAt": row["created_at"],
            "starred": bool(row["starred"]),
            "reason": row["star_reason"],
        }
        for row in rows
    ]


def membership_ids(conn: sqlite3.Connection, security_id: str) -> list[str]:
    return [entry["groupId"] for entry in memberships(conn, security_id)]


def membership_map(conn: sqlite3.Connection) -> dict[str, list[str]]:
    rows = conn.execute(
        "SELECT security_id, group_id FROM observation_memberships"
        " ORDER BY security_id ASC, created_at ASC, rowid ASC"
    ).fetchall()
    grouped: dict[str, list[str]] = {}
    for row in rows:
        grouped.setdefault(row["security_id"], []).append(row["group_id"])
    return grouped


def star_map(conn: sqlite3.Connection) -> dict[str, list[dict[str, Any]]]:
    """每一组关系上的星标与理由；观察列表按证券带出，不改变关系本身。"""
    rows = conn.execute(
        "SELECT security_id, group_id, starred, star_reason FROM observation_memberships"
        " ORDER BY security_id ASC, created_at ASC, rowid ASC"
    ).fetchall()
    grouped: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        grouped.setdefault(row["security_id"], []).append(
            {
                "groupId": row["group_id"],
                "starred": bool(row["starred"]),
                "reason": row["star_reason"],
            }
        )
    return grouped


def set_star(
    conn: sqlite3.Connection,
    security_id: str,
    group_id: str,
    *,
    starred: bool,
    reason: str | None,
    changed_at: str,
) -> dict[str, Any] | None:
    """在已存在的观察关系上保存星标与理由；返回变更前的值。

    `None` 表示关系不存在（调用方据此返回 not-found）。组版本推进由调用方在同一事务
    里完成，迟到请求才能按原版本识别出来。
    """
    row = conn.execute(
        "SELECT starred, star_reason FROM observation_memberships"
        " WHERE security_id = ? AND group_id = ?",
        (security_id, group_id),
    ).fetchone()
    if row is None:
        return None
    before = {"starred": bool(row["starred"]), "reason": row["star_reason"]}
    conn.execute(
        "UPDATE observation_memberships SET starred = ?, star_reason = ?"
        " WHERE security_id = ? AND group_id = ?",
        (1 if starred else 0, reason, security_id, group_id),
    )
    return before


def record_star_event(
    conn: sqlite3.Connection,
    *,
    group_id: str,
    security_id: str,
    starred: bool,
    reason: str | None,
    before_starred: bool,
    before_reason: str | None,
    acted_at: str,
    actor_id: str,
    request_id: str,
) -> None:
    conn.execute(
        "INSERT INTO observation_star_events"
        " (group_id, security_id, starred, reason, before_starred, before_reason,"
        "  acted_at, actor_id, request_id)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            group_id,
            security_id,
            1 if starred else 0,
            reason,
            1 if before_starred else 0,
            before_reason,
            acted_at,
            actor_id,
            request_id,
        ),
    )


def observed_ids(conn: sqlite3.Connection) -> set[str]:
    return {row["security_id"] for row in conn.execute("SELECT DISTINCT security_id FROM observation_memberships")}


def _bump(conn: sqlite3.Connection, group_ids: list[str], updated_at: str) -> None:
    for group_id in dict.fromkeys(group_ids):
        conn.execute(
            "UPDATE observation_groups SET revision = revision + 1, updated_at = ?"
            " WHERE group_id = ?",
            (updated_at, group_id),
        )


def bump_group(conn: sqlite3.Connection, group_id: str, updated_at: str) -> None:
    """关系内容（含星标）变化时推进组版本；跨入口的过期请求据此识别。"""
    _bump(conn, [group_id], updated_at)


def add_memberships(
    conn: sqlite3.Connection, security_id: str, group_ids: list[str], added_at: str
) -> list[str]:
    """只增加关系；返回实际新增的组。已有关系保留原加入时间。"""
    changed: list[str] = []
    for group_id in group_ids:
        cursor = conn.execute(
            "INSERT OR IGNORE INTO observation_memberships (security_id, group_id, created_at)"
            " VALUES (?, ?, ?)",
            (security_id, group_id, added_at),
        )
        if cursor.rowcount == 1:
            changed.append(group_id)
    if changed:
        _bump(conn, changed, added_at)
    return changed


def remove_memberships(
    conn: sqlite3.Connection, security_id: str, group_ids: list[str], removed_at: str
) -> list[str]:
    changed: list[str] = []
    for group_id in group_ids:
        cursor = conn.execute(
            "DELETE FROM observation_memberships WHERE security_id = ? AND group_id = ?",
            (security_id, group_id),
        )
        if cursor.rowcount == 1:
            changed.append(group_id)
    if changed:
        _bump(conn, changed, removed_at)
    return changed


def set_memberships(
    conn: sqlite3.Connection, security_id: str, group_ids: list[str], changed_at: str
) -> tuple[list[str], list[str]]:
    """整组替换；保留的关系沿用加入时间。返回 (实际新增, 实际移出)。"""
    existing = [entry["groupId"] for entry in memberships(conn, security_id)]
    removed = [group_id for group_id in existing if group_id not in group_ids]
    added = [group_id for group_id in group_ids if group_id not in existing]
    for group_id in removed:
        conn.execute(
            "DELETE FROM observation_memberships WHERE security_id = ? AND group_id = ?",
            (security_id, group_id),
        )
    for group_id in added:
        conn.execute(
            "INSERT OR IGNORE INTO observation_memberships (security_id, group_id, created_at)"
            " VALUES (?, ?, ?)",
            (security_id, group_id, changed_at),
        )
    _bump(conn, [*removed, *added], changed_at)
    return added, removed


def observed_stocks(
    conn: sqlite3.Connection, group_id: str | None
) -> list[dict[str, Any]]:
    """观察列表：按证券去重。单组视图取组内加入时间，汇总视图取最近一次。"""
    if group_id is None:
        rows = conn.execute(
            "SELECT security_id, MAX(created_at) AS joined_at, MAX(rowid) AS join_order"
            " FROM observation_memberships GROUP BY security_id"
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT security_id, created_at AS joined_at, rowid AS join_order"
            " FROM observation_memberships WHERE group_id = ?",
            (group_id,),
        ).fetchall()
    groups_by_security = membership_map(conn)
    stars_by_security = star_map(conn)
    candidates = {
        row["security_id"]: row
        for row in conn.execute(
            "SELECT security_id, state, revision, viewed_at FROM candidates"
        ).fetchall()
    }
    stocks = []
    for row in rows:
        security_id = row["security_id"]
        candidate = candidates.get(security_id)
        if candidate is None:
            continue
        stocks.append(
            {
                "securityId": security_id,
                "groupIds": groups_by_security.get(security_id, []),
                "groupStars": stars_by_security.get(security_id, []),
                "joinedAt": row["joined_at"] or "",
                "joinOrder": int(row["join_order"] or 0),
                "state": candidate["state"],
                "revision": int(candidate["revision"]),
                "viewedAt": candidate["viewed_at"],
            }
        )
    return stocks


def view_state(conn: sqlite3.Connection) -> dict[str, Any]:
    row = conn.execute(
        "SELECT group_id, sort, current_security_id, navigation_revision"
        " FROM observation_view WHERE id = 1"
    ).fetchone()
    if row is None:
        return {
            "groupId": None,
            "sort": "joined",
            "currentSecurityId": None,
            "navigationRevision": 0,
        }
    return {
        "groupId": row["group_id"],
        "sort": row["sort"] or "joined",
        "currentSecurityId": row["current_security_id"],
        "navigationRevision": int(row["navigation_revision"]),
    }


def save_view_state(conn: sqlite3.Connection, state: dict[str, Any], updated_at: str) -> None:
    conn.execute(
        "UPDATE observation_view SET group_id = ?, sort = ?, current_security_id = ?,"
        " navigation_revision = ?, updated_at = ? WHERE id = 1",
        (
            state["groupId"],
            state["sort"],
            state["currentSecurityId"],
            state["navigationRevision"],
            updated_at,
        ),
    )

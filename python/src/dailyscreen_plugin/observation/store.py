"""观察组与成员关系的持久化读写（短事务由调用方持有）。"""

from __future__ import annotations

import json
import sqlite3
from itertools import groupby
from typing import Any

from ..classification.models import OBSERVED_STATE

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
        SELECT {_GROUP_COLUMNS}, m.starred, m.star_reason, m.created_at AS joined_at
        FROM observation_groups g
        JOIN observation_memberships m ON m.group_id = g.group_id
        WHERE m.security_id = ?
        ORDER BY g.is_default DESC, g.created_at ASC, g.rowid ASC
        """,
        (security_id,),
    ).fetchall()
    return [
        {**_group(row), "starred": bool(row["starred"]), "reason": row["star_reason"], "joinedAt": row["joined_at"] or None}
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


def delete_group(
    conn: sqlite3.Connection,
    group_id: str,
    *,
    removed_at: str = "",
    actor_id: str = "",
    request_id: str = "",
) -> list[str]:
    """删除组与该组关系，返回受影响的证券；其他组、处理状态与笔记不动。

    关系删除前先写移出事件（快照组名）：统计在工作台删除组后仍能按周期
    回放该组当时的成员与移出，而不是只看到一条消失的当前关系。
    """
    rows = conn.execute(
        "SELECT security_id FROM observation_memberships WHERE group_id = ?",
        (group_id,),
    ).fetchall()
    affected = [row["security_id"] for row in rows]
    existing = group(conn, group_id)
    name = "" if existing is None else str(existing["name"])
    for security_id in affected:
        record_membership_event(
            conn,
            group_id=group_id,
            group_name=name,
            security_id=security_id,
            event=EVENT_LEAVE,
            reason=REASON_GROUP_DELETE,
            acted_at=removed_at,
            actor_id=actor_id,
            request_id=request_id,
        )
    conn.execute("DELETE FROM observation_memberships WHERE group_id = ?", (group_id,))
    conn.execute("DELETE FROM observation_groups WHERE group_id = ?", (group_id,))
    return affected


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
) -> dict[str, Any] | None:
    """仅切换星标，不写理由。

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
    if before["starred"] == starred:
        return before
    conn.execute(
        "UPDATE observation_memberships SET starred = ?"
        " WHERE security_id = ? AND group_id = ?",
        (1 if starred else 0, security_id, group_id),
    )
    return before


def record_star_event(
    conn: sqlite3.Connection,
    *,
    group_id: str,
    security_id: str,
    starred: bool,
    before_starred: bool,
    acted_at: str,
    actor_id: str,
    request_id: str,
) -> None:
    conn.execute(
        "INSERT INTO observation_star_events"
        " (group_id, security_id, starred, before_starred,"
        "  acted_at, actor_id, request_id)"
        " VALUES (?, ?, ?, ?, ?, ?, ?)",
        (
            group_id,
            security_id,
            1 if starred else 0,
            1 if before_starred else 0,
            acted_at,
            actor_id,
            request_id,
        ),
    )


def observed_ids(conn: sqlite3.Connection) -> set[str]:
    return {row["security_id"] for row in conn.execute("SELECT DISTINCT security_id FROM observation_memberships")}


#: 观察关系事件类型与原因：业务统计按这些事实回放各周期的期初/期末成员。
EVENT_JOIN = "join"
EVENT_LEAVE = "leave"
REASON_OBSERVE = "observe"
REASON_MEMBERSHIP_SAVE = "membership.save"
REASON_LEAVE = "leave"
REASON_GROUP_DELETE = "group.delete"
REASON_LEGACY = "legacy"


def record_membership_event(
    conn: sqlite3.Connection,
    *,
    group_id: str,
    group_name: str,
    security_id: str,
    event: str,
    reason: str,
    acted_at: str,
    actor_id: str = "",
    request_id: str = "",
) -> None:
    """追加一条观察关系事件；只增不改，供周期统计回放。

    `acted_at` 是 UTC 时间戳；旧关系没有加入时间时为空串，统计按「起点未知但当前
    仍在组内」处理，不把它算进某个具体周期的新增。
    """
    conn.execute(
        "INSERT INTO observation_membership_events"
        " (group_id, group_name, security_id, event, reason, acted_at, actor_id, request_id)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (group_id, group_name, security_id, event, reason, acted_at, actor_id, request_id),
    )


def group_names(conn: sqlite3.Connection, group_ids: list[str]) -> dict[str, str]:
    """组名快照；事件里保留当时的名字，删除组后统计仍能显示它。"""
    wanted = list(dict.fromkeys(group_ids))
    if not wanted:
        return {}
    placeholders = ", ".join("?" for _ in wanted)
    rows = conn.execute(
        f"SELECT group_id, name FROM observation_groups WHERE group_id IN ({placeholders})",
        wanted,
    ).fetchall()
    return {row["group_id"]: row["name"] for row in rows}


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
    conn: sqlite3.Connection,
    security_id: str,
    group_ids: list[str],
    added_at: str,
    *,
    actor_id: str = "",
    request_id: str = "",
    reason: str = REASON_OBSERVE,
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
        names = group_names(conn, changed)
        for group_id in changed:
            record_membership_event(
                conn,
                group_id=group_id,
                group_name=names.get(group_id, ""),
                security_id=security_id,
                event=EVENT_JOIN,
                reason=reason,
                acted_at=added_at,
                actor_id=actor_id,
                request_id=request_id,
            )
    return changed


def remove_memberships(
    conn: sqlite3.Connection,
    security_id: str,
    group_ids: list[str],
    removed_at: str,
    *,
    actor_id: str = "",
    request_id: str = "",
    reason: str = REASON_LEAVE,
) -> list[str]:
    changed: list[str] = []
    names = group_names(conn, group_ids)
    for group_id in group_ids:
        cursor = conn.execute(
            "DELETE FROM observation_memberships WHERE security_id = ? AND group_id = ?",
            (security_id, group_id),
        )
        if cursor.rowcount == 1:
            changed.append(group_id)
            record_membership_event(
                conn,
                group_id=group_id,
                group_name=names.get(group_id, ""),
                security_id=security_id,
                event=EVENT_LEAVE,
                reason=reason,
                acted_at=removed_at,
                actor_id=actor_id,
                request_id=request_id,
            )
    if changed:
        _bump(conn, changed, removed_at)
    return changed


def set_memberships(
    conn: sqlite3.Connection,
    security_id: str,
    group_ids: list[str],
    changed_at: str,
    *,
    actor_id: str = "",
    request_id: str = "",
) -> tuple[list[str], list[str]]:
    """整组替换；保留的关系沿用加入时间。返回 (实际新增, 实际移出)。"""
    existing = [entry["groupId"] for entry in memberships(conn, security_id)]
    removed = [group_id for group_id in existing if group_id not in group_ids]
    added = [group_id for group_id in group_ids if group_id not in existing]
    names = group_names(conn, [*removed, *added])
    for group_id in removed:
        conn.execute(
            "DELETE FROM observation_memberships WHERE security_id = ? AND group_id = ?",
            (security_id, group_id),
        )
        record_membership_event(
            conn,
            group_id=group_id,
            group_name=names.get(group_id, ""),
            security_id=security_id,
            event=EVENT_LEAVE,
            reason=REASON_MEMBERSHIP_SAVE,
            acted_at=changed_at,
            actor_id=actor_id,
            request_id=request_id,
        )
    for group_id in added:
        conn.execute(
            "INSERT OR IGNORE INTO observation_memberships (security_id, group_id, created_at)"
            " VALUES (?, ?, ?)",
            (security_id, group_id, changed_at),
        )
        record_membership_event(
            conn,
            group_id=group_id,
            group_name=names.get(group_id, ""),
            security_id=security_id,
            event=EVENT_JOIN,
            reason=REASON_MEMBERSHIP_SAVE,
            acted_at=changed_at,
            actor_id=actor_id,
            request_id=request_id,
        )
    _bump(conn, [*removed, *added], changed_at)
    return added, removed


def membership_changes(conn: sqlite3.Connection, security_id: str) -> list[dict[str, Any]]:
    """同一请求中的加入和移出合并在一行，组名取操作时快照。"""
    events = conn.execute(
        "SELECT id, group_name, event, acted_at, reason, request_id"
        " FROM observation_membership_events WHERE security_id = ? ORDER BY acted_at DESC, id DESC",
        (security_id,),
    )
    changes = []
    active = len(membership_ids(conn, security_id))
    for _, rows in groupby(events, lambda row: row["request_id"] or row["id"]):
        joined, left = [], []
        for event in rows:
            names = joined if event["event"] == EVENT_JOIN else left
            names.append(event["group_name"] or "未记录组名")
        active += len(left) - len(joined)
        changes.append({
            "cycleStart": active == 0,
            "at": event["acted_at"], "joined": joined, "left": left,
            "deleted": event["reason"] == REASON_GROUP_DELETE,
            "legacy": event["reason"] == REASON_LEGACY,
        })
    return changes


def observation_cycles(
    conn: sqlite3.Connection, ids: set[str],
) -> dict[str, list[tuple[str, str | None, int]]]:
    """按证券回放观察周期，记录开始、结束和加入顺序。同一请求的换组只判断最终归属。"""
    events = conn.execute(
        "SELECT id, security_id, group_id, event, acted_at, request_id"
        " FROM observation_membership_events WHERE security_id IN (SELECT value FROM json_each(?))"
        " ORDER BY security_id, acted_at, id", (json.dumps(list(ids)),),
    )
    result = {}
    for sid, rows in groupby(events, lambda row: row["security_id"]):
        active: set[str] = set()
        cycles = []
        for _, changes in groupby(rows, lambda row: row["request_id"] or row["id"]):
            observed = bool(active)
            for event in changes:
                if event["event"] == EVENT_JOIN:
                    active.add(event["group_id"])
                else:
                    active.discard(event["group_id"])
            if active and not observed:
                cycles.append((event["acted_at"], None, event["id"]))
            elif observed and not active:
                start, _, order = cycles[-1]
                cycles[-1] = (start, event["acted_at"], order)
        if active:
            result[sid] = cycles
    return result


def observed_stocks(
    conn: sqlite3.Connection, group_id: str | None
) -> list[dict[str, Any]]:
    """观察列表：按证券去重。单组视图取组内加入时间，汇总视图在计算表现时使用本轮起点，旧数据缺事件时取最早现存关系。"""
    if group_id is None:
        rows = conn.execute(
            "SELECT security_id, MIN(created_at) AS joined_at, MIN(rowid) AS join_order"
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


def viewer_state(conn: sqlite3.Connection, viewer_key: str) -> dict[str, Any] | None:
    """当前观察范围与导航版本；各范围的排序与位置另存 ``observation_scope_views``。

    `viewer_key` 是空串时对应当前没有宿主 Profile 的调用（stdio、测试与离线核对），
    迁移会把旧单行 `observation_view` 复制到这一行。
    """
    row = conn.execute(
        "SELECT group_id, navigation_revision FROM observation_views WHERE viewer_key = ?",
        (viewer_key,),
    ).fetchone()
    if row is None:
        return None
    return {"groupId": row["group_id"], "navigationRevision": int(row["navigation_revision"])}


def save_viewer_state(
    conn: sqlite3.Connection, viewer_key: str, state: dict[str, Any], updated_at: str
) -> None:
    conn.execute(
        "INSERT INTO observation_views (viewer_key, group_id, sort, current_security_id,"
        " navigation_revision, updated_at) VALUES (?, ?, 'joined', NULL, ?, ?)"
        " ON CONFLICT(viewer_key) DO UPDATE SET group_id = excluded.group_id,"
        " navigation_revision = excluded.navigation_revision, updated_at = excluded.updated_at",
        (viewer_key, state["groupId"], state["navigationRevision"], updated_at),
    )


def scope_state(
    conn: sqlite3.Connection, viewer_key: str, scope_key: str
) -> dict[str, Any] | None:
    """某个观察范围（组标识，空串为全部观察证券）自己的排序与当前证券。"""
    row = conn.execute(
        "SELECT sort, current_security_id FROM observation_scope_views"
        " WHERE viewer_key = ? AND scope_key = ?",
        (viewer_key, scope_key),
    ).fetchone()
    if row is None:
        return None
    return {"sort": row["sort"] or "joined", "currentSecurityId": row["current_security_id"]}


def save_scope_state(
    conn: sqlite3.Connection,
    viewer_key: str,
    scope_key: str,
    *,
    sort: str,
    current_security_id: str | None,
    updated_at: str,
) -> None:
    conn.execute(
        "INSERT INTO observation_scope_views"
        " (viewer_key, scope_key, sort, current_security_id, updated_at)"
        " VALUES (?, ?, ?, ?, ?)"
        " ON CONFLICT(viewer_key, scope_key) DO UPDATE SET sort = excluded.sort,"
        " current_security_id = excluded.current_security_id, updated_at = excluded.updated_at",
        (viewer_key, scope_key, sort, current_security_id, updated_at),
    )


def delete_scope_state(conn: sqlite3.Connection, scope_key: str) -> None:
    """删除观察组时清掉所有 Profile 中该范围的位置记录（Q38）。"""
    conn.execute("DELETE FROM observation_scope_views WHERE scope_key = ?", (scope_key,))


def delete_plan(
    conn: sqlite3.Connection, group_id: str
) -> tuple[dict[str, int], list[str]]:
    """删除组的影响面（Q18）：数量摘要与将「已观察」改为「暂不关注」的证券。

    只读同一事务内的当前关系与候选状态；预览与删除命令共用这份结果，不各算一套。
    """
    rows = conn.execute(
        """
        SELECT m.security_id, c.state,
               (SELECT COUNT(*) FROM observation_memberships o
                 WHERE o.security_id = m.security_id) AS total
        FROM observation_memberships m
        LEFT JOIN candidates c ON c.security_id = m.security_id
        WHERE m.group_id = ?
        ORDER BY m.rowid ASC
        """,
        (group_id,),
    ).fetchall()
    exit_all = [row for row in rows if row["total"] == 1]
    dismissed = [
        row["security_id"] for row in exit_all if row["state"] == OBSERVED_STATE
    ]
    return (
        {
            "memberCount": len(rows),
            "otherGroupCount": len(rows) - len(exit_all),
            "exitAllCount": len(exit_all),
            "observedToDismissed": len(dismissed),
        },
        dismissed,
    )

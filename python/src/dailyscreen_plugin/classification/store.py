"""候选归类与工作队列的持久化读写（短事务由调用方持有）。

候选项身份即证券身份：一只股票最多一个候选项。候选状态与处理记录是业务事实；
工作队列（固定名单、当前位置、查看标记、上一轮快照）是按宿主 Profile 保存的浏览
状态，不参与业务判断。``queue_order`` 只用于新候选项的稳定插入序号，导航顺序由
工作队列自己保存。
"""

from __future__ import annotations

import json
import sqlite3
from typing import Any

from .models import HISTORY_REOPENED, LIST_SORT_COLUMNS, UNPROCESSED_STATES

_CANDIDATE_COLUMNS = (
    "candidate_id, security_id, state, queue_order, first_seen_at,"
    " last_action_at, action_result, viewed_at, revision"
)


def candidate(conn: sqlite3.Connection, candidate_id: str) -> dict[str, Any] | None:
    row = conn.execute(
        f"SELECT {_CANDIDATE_COLUMNS} FROM candidates WHERE candidate_id = ?", (candidate_id,)
    ).fetchone()
    return None if row is None else _to_candidate(row)


def candidate_by_security(conn: sqlite3.Connection, security_id: str) -> dict[str, Any] | None:
    """证券身份即候选身份；共用详情与观察关系按证券读取同一条候选。"""
    row = conn.execute(
        f"SELECT {_CANDIDATE_COLUMNS} FROM candidates WHERE security_id = ?", (security_id,)
    ).fetchone()
    return None if row is None else _to_candidate(row)


def candidates(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute(
        f"SELECT {_CANDIDATE_COLUMNS} FROM candidates ORDER BY queue_order ASC, security_id ASC"
    ).fetchall()
    return [_to_candidate(row) for row in rows]


def observed_ids(conn: sqlite3.Connection) -> set[str]:
    return {row["security_id"] for row in conn.execute("SELECT DISTINCT security_id FROM observation_memberships")}


def pending_classification_ids(conn: sqlite3.Connection) -> set[str]:
    """待归类（待决定、稍后处理）的证券；供其他模块安排处理先后。"""
    marks = ",".join("?" for _ in UNPROCESSED_STATES)
    return {
        str(row[0])
        for row in conn.execute(
            f"select security_id from candidates where state in ({marks})",
            UNPROCESSED_STATES,
        )
    }


def _to_candidate(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "candidateId": row["candidate_id"],
        "securityId": row["security_id"],
        "state": row["state"],
        "queueOrder": int(row["queue_order"]),
        "firstSeenAt": row["first_seen_at"],
        "lastActionAt": row["last_action_at"],
        "lastAction": row["action_result"],
        "viewedAt": row["viewed_at"],
        "revision": int(row["revision"]),
    }


def candidate_ids(conn: sqlite3.Connection) -> set[str]:
    return {row[0] for row in conn.execute("SELECT candidate_id FROM candidates")}


def source_counts(conn: sqlite3.Connection) -> dict[str, int]:
    return dict(conn.execute("SELECT security_id, count(*) FROM selection_sources GROUP BY security_id"))


def selections(conn: sqlite3.Connection, security_id: str | None = None) -> dict[str, list[dict[str, Any]]]:
    """每个候选的每日入选（按日期升序）；供队列排序、摘要与详情使用。"""
    rows = conn.execute(
        "SELECT security_id, import_date, batch_id, created_at FROM daily_selections"
        + (" WHERE security_id = ?" if security_id is not None else "")
        + " ORDER BY security_id ASC, import_date ASC",
        (security_id,) if security_id is not None else (),
    ).fetchall()
    grouped: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        grouped.setdefault(row["security_id"], []).append(
            {
                "importDate": row["import_date"],
                "batchId": row["batch_id"],
                "selectedAt": row["created_at"],
            }
        )
    return grouped


def import_days(conn: sqlite3.Connection, security_id: str, offset: int, limit: int) -> dict[str, Any]:
    """导入记录按日期分页，同日各批次一起展示。"""
    total = conn.execute(
        "SELECT COUNT(*) FROM daily_selections WHERE security_id = ?", (security_id,)
    ).fetchone()[0]
    rows = conn.execute(
        """
        SELECT s.import_date, b.batch_id, b.source_name, b.source_kind, b.received_at
        FROM selection_sources s JOIN import_batches b ON b.batch_id = s.batch_id
        WHERE s.security_id = ? AND s.import_date IN (
            SELECT import_date FROM daily_selections WHERE security_id = ?
            ORDER BY import_date DESC LIMIT ? OFFSET ?
        )
        ORDER BY s.import_date DESC, b.received_at DESC, s.rowid DESC
        """,
        (security_id, security_id, limit, offset),
    )
    days = {}
    for row in rows:
        days.setdefault(row["import_date"], []).append({
            "batchId": row["batch_id"], "name": row["source_name"],
            "kind": row["source_kind"], "receivedAt": row["received_at"],
        })
    return {"total": total, "days": [{"date": day, "batches": items} for day, items in days.items()]}


def sources(conn: sqlite3.Connection, security_id: str | None = None) -> dict[str, list[dict[str, Any]]]:
    """每个候选的来源证据（按追加时间升序）。"""
    rows = conn.execute(
        "SELECT security_id, batch_id, import_date, created_at FROM selection_sources"
        + (" WHERE security_id = ?" if security_id is not None else "")
        + " ORDER BY security_id ASC, created_at ASC, batch_id ASC",
        (security_id,) if security_id is not None else (),
    ).fetchall()
    grouped: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        grouped.setdefault(row["security_id"], []).append(
            {
                "batchId": row["batch_id"],
                "importDate": row["import_date"],
                "createdAt": row["created_at"],
            }
        )
    return grouped


def batches(conn: sqlite3.Connection, security_id: str | None = None) -> dict[str, dict[str, Any]]:
    """来源批次的可读摘要，按批次身份索引。"""
    rows = conn.execute(
        "SELECT batch_id, source_kind, source_name, status, received_at FROM import_batches"
        + (" WHERE batch_id IN (SELECT batch_id FROM selection_sources WHERE security_id = ?)"
           if security_id is not None else ""),
        (security_id,) if security_id is not None else (),
    ).fetchall()
    return {
        row["batch_id"]: {
            "name": row["source_name"],
            "kind": row["source_kind"],
            "status": row["status"],
            "receivedAt": row["received_at"],
        }
        for row in rows
    }


def history(conn: sqlite3.Connection, candidate_id: str, limit: int, offset: int) -> list[dict[str, Any]]:
    """当前候选的处理记录，最近在前。"""
    rows = conn.execute(
        "SELECT candidate_id, action, from_state, to_state, acted_at, actor_id"
        " FROM candidate_history WHERE candidate_id = ? ORDER BY id DESC LIMIT ? OFFSET ?",
        (candidate_id, limit, offset),
    ).fetchall()
    return [
        {
            "action": row["action"],
            "fromState": row["from_state"],
            "toState": row["to_state"],
            "actedAt": row["acted_at"],
            "actorId": row["actor_id"],
        }
        for row in rows
    ]


def update_candidate(
    conn: sqlite3.Connection,
    candidate_id: str,
    *,
    state: str,
    last_action_at: str,
    last_action: str,
) -> None:
    """写入一次人工动作：状态、处理结果与版本同一语句推进。"""
    conn.execute(
        "UPDATE candidates SET state = ?, last_action_at = ?, action_result = ?,"
        " revision = revision + 1 WHERE candidate_id = ?",
        (state, last_action_at, last_action, candidate_id),
    )


def mark_viewed(conn: sqlite3.Connection, candidate_id: str, viewed_at: str) -> None:
    """旧版全局查看时间：只为观察等其他入口保留，候选队列不再据此判断已查看。"""
    conn.execute("UPDATE candidates SET viewed_at = ? WHERE candidate_id = ?", (viewed_at, candidate_id))


def record_history(
    conn: sqlite3.Connection,
    candidate_id: str,
    *,
    action: str,
    from_state: str | None,
    to_state: str,
    acted_at: str,
    actor_id: str,
    request_id: str,
) -> None:
    conn.execute(
        "INSERT INTO candidate_history"
        " (candidate_id, action, from_state, to_state, acted_at, actor_id, request_id)"
        " VALUES (?, ?, ?, ?, ?, ?, ?)",
        (candidate_id, action, from_state, to_state, acted_at, actor_id, request_id),
    )


def next_queue_order(conn: sqlite3.Connection) -> int:
    row = conn.execute("SELECT COALESCE(MAX(queue_order), 0) + 1 AS next FROM candidates").fetchone()
    return int(row["next"])


def set_queue_orders(conn: sqlite3.Connection, orders: list[tuple[int, str]]) -> None:
    conn.executemany("UPDATE candidates SET queue_order = ? WHERE candidate_id = ?", orders)


def renumber_queue(conn: sqlite3.Connection) -> None:
    """把队列插入序号归一为 1..N，保持现有相对顺序。"""
    rows = conn.execute(
        "SELECT candidate_id FROM candidates ORDER BY queue_order ASC, security_id ASC"
    ).fetchall()
    conn.executemany(
        "UPDATE candidates SET queue_order = ? WHERE candidate_id = ?",
        [(index + 1, row["candidate_id"]) for index, row in enumerate(rows)],
    )


def completed_states(
    conn: sqlite3.Connection, data: dict[str, Any], members: list[str], updated_at: str
) -> dict[str, str]:
    """只保留已完成队列中被跨日导入重新打开的原归类结果。"""
    saved = dict(data.get("completedStates", {}))
    if not members:
        return saved
    # 旧版本只有工作队列保存时间。新队列用历史序号，避免同毫秒的操作互相覆盖。
    checkpoint = data.get("historyId")
    if checkpoint is None:
        checkpoint = conn.execute(
            "SELECT coalesce(max(id), 0) FROM candidate_history WHERE acted_at <= ?", (updated_at,)
        ).fetchone()[0]
    if not conn.execute(
        "SELECT 1 FROM candidate_history WHERE id > ? AND action = ? LIMIT 1", (checkpoint, HISTORY_REOPENED)
    ).fetchone():
        return saved
    # 其他入口也可能在两次浏览之间作出决定。按事件顺序判断导入前是否已完成，
    # 不能用导入后的待归类数反推，也不能把未完成队列中的重复入选忽略掉。
    ids = set(members)
    events = [row for row in conn.execute(
        "SELECT candidate_id, action, from_state, to_state FROM candidate_history WHERE id > ? ORDER BY id",
        (checkpoint,),
    ) if row[0] in ids]
    states = {cid: state for cid, state in conn.execute("SELECT candidate_id, state FROM candidates") if cid in ids}
    for cid, _, before, _ in reversed(events):
        states[cid] = before
    states.update(saved)
    pending = {cid for cid, state in states.items() if state in UNPROCESSED_STATES}
    for cid, action, before, after in events:
        if cid in saved:
            continue
        if action == HISTORY_REOPENED and not pending:
            saved[cid] = before
        elif after in UNPROCESSED_STATES:
            pending.add(cid)
        else:
            pending.discard(cid)
    return saved


def view_state(conn: sqlite3.Connection, viewer_key: str | None = None) -> dict[str, Any] | None:
    """读取一个宿主 Profile 的工作队列；没有该行时返回 None。

    旧单行 `classification_view` 只服务没有宿主身份的入口（stdio / 旧客户端）。
    ``queue`` 为 None 表示这个 Profile 还没有建立过工作队列：由 service 生成默认队列。
    """
    columns = "filters_json, search, sort_json, queue_json, navigation_revision, updated_at"
    if viewer_key is None:
        row = conn.execute(f"SELECT {columns} FROM classification_view WHERE id = 1").fetchone()
    else:
        row = conn.execute(
            f"SELECT {columns} FROM classification_views WHERE viewer_key = ?", (viewer_key,)
        ).fetchone()
    if row is None:
        return None
    sort = json.loads(row["sort_json"])
    if sort.get("listColumn") in LIST_SORT_COLUMNS:
        sort = {"column": sort["listColumn"], "direction": sort["direction"]}
    queue = json.loads(row["queue_json"]) if row["queue_json"] else None
    return {
        "filters": json.loads(row["filters_json"]),
        "search": row["search"],
        "sort": sort,
        "queue": queue,
        "updatedAt": row["updated_at"],
        "navigationRevision": int(row["navigation_revision"]),
    }


def save_view_state(
    conn: sqlite3.Connection,
    state: dict[str, Any],
    updated_at: str,
    viewer_key: str | None = None,
) -> None:
    state["queue"]["historyId"] = conn.execute("SELECT coalesce(max(id), 0) FROM candidate_history").fetchone()[0]
    values = (
        json.dumps(state["filters"], ensure_ascii=False, sort_keys=True),
        state["search"],
        json.dumps(state["sort"], ensure_ascii=False, sort_keys=True),
        json.dumps(state["queue"], ensure_ascii=False, sort_keys=True),
        state["navigationRevision"],
        updated_at,
    )
    if viewer_key is None:
        conn.execute(
            "UPDATE classification_view SET filters_json = ?, search = ?, sort_json = ?,"
            " queue_json = ?, navigation_revision = ?, updated_at = ? WHERE id = 1",
            values,
        )
        return
    conn.execute(
        "INSERT INTO classification_views (viewer_key, filters_json, search, sort_json,"
        " queue_json, navigation_revision, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
        " ON CONFLICT(viewer_key) DO UPDATE SET filters_json = excluded.filters_json,"
        " search = excluded.search, sort_json = excluded.sort_json,"
        " queue_json = excluded.queue_json,"
        " navigation_revision = excluded.navigation_revision, updated_at = excluded.updated_at",
        (viewer_key, *values),
    )

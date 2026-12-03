"""候选归类与浏览位置的持久化读写（短事务由调用方持有）。

候选项身份即证券身份：一只股票最多一个候选项。队列顺序由 ``queue_order`` 决定；
``revision`` 每次人工动作加一，用于识别过期动作。处理记录与浏览状态各一张表：
前者是业务事实，后者是人工浏览位置，不与业务判断混在一起。
"""

from __future__ import annotations

import json
import sqlite3
from typing import Any

from .models import LIST_SORT_COLUMNS, UNPROCESSED_STATES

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


def cleanup_candidates(
    conn: sqlite3.Connection, import_date: str | None = None
) -> list[dict[str, Any]]:
    """清理池对象的唯一选择规则：待归类（pending/later），按 securityId 排序。

    指定导入日时只保留当天进入过每日入选的候选（`daily_selections`）；清理命令、
    `candidate.cleanup-pool` 只读与协作冲突展开都调用这一处，避免三处各写一套
    排序/过滤而在「读到的池」与「实际清掉的池」之间漂移。
    """
    pool = [candidate for candidate in candidates(conn) if candidate["state"] in UNPROCESSED_STATES]
    if import_date is not None:
        selection_map = selections(conn)
        pool = [
            candidate
            for candidate in pool
            if any(
                entry["importDate"] == import_date
                for entry in selection_map.get(candidate["candidateId"], [])
            )
        ]
    pool.sort(key=lambda candidate: candidate["securityId"])
    return pool


def observed_ids(conn: sqlite3.Connection) -> set[str]:
    return {row["security_id"] for row in conn.execute("SELECT DISTINCT security_id FROM observation_memberships")}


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


def selections(conn: sqlite3.Connection) -> dict[str, list[dict[str, Any]]]:
    """每个候选的每日入选（按日期升序）；供队列「首次/再次入选」与详情使用。"""
    rows = conn.execute(
        "SELECT security_id, import_date, batch_id, created_at FROM daily_selections"
        " ORDER BY security_id ASC, import_date ASC"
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


def first_selection_dates(conn: sqlite3.Connection, security_ids: list[str]) -> dict[str, str]:
    dates = {}
    for offset in range(0, len(security_ids), 800):
        batch = security_ids[offset : offset + 800]
        marks = ",".join("?" for _ in batch)
        rows = conn.execute(
            f"select security_id, min(import_date) from daily_selections where security_id in ({marks}) group by security_id",
            batch,
        )
        dates.update(rows)
    return dates


def sources(conn: sqlite3.Connection) -> dict[str, list[dict[str, Any]]]:
    """每个候选的来源证据（按追加时间升序）。"""
    rows = conn.execute(
        "SELECT security_id, batch_id, import_date, created_at FROM selection_sources"
        " ORDER BY security_id ASC, created_at ASC, batch_id ASC"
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


def batches(conn: sqlite3.Connection) -> dict[str, dict[str, Any]]:
    """来源批次的可读摘要，按批次身份索引。"""
    rows = conn.execute(
        "SELECT batch_id, source_kind, source_name, status, received_at FROM import_batches"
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
    """把队位归一为 1..N，保持现有相对顺序。

    主动重新归类会用 ``min - 1`` 把目标调到队首，长期使用会出现 0 或负数；队位是
    内部排序依据，归一后既保持顺序，也让读取投影与诊断保持可读的连续序号。
    """
    rows = conn.execute(
        "SELECT candidate_id FROM candidates ORDER BY queue_order ASC, security_id ASC"
    ).fetchall()
    conn.executemany(
        "UPDATE candidates SET queue_order = ? WHERE candidate_id = ?",
        [(index + 1, row["candidate_id"]) for index, row in enumerate(rows)],
    )


def view_state(conn: sqlite3.Connection, viewer_key: str | None = None) -> dict[str, Any] | None:
    """读取一个宿主的浏览位置；没有宿主键时沿用旧单行。

    `viewer_key` 行不存在返回 None，由 service 决定是否用旧单行初始化；
    这样旧库的浏览状态可以成为两端首次打开的初始位置。
    """
    if viewer_key is None:
        row = conn.execute("SELECT * FROM classification_view WHERE id = 1").fetchone()
    else:
        row = conn.execute(
            "SELECT * FROM classification_views WHERE viewer_key = ?", (viewer_key,)
        ).fetchone()
    if row is None:
        return None
    sort = json.loads(row["sort_json"])
    if sort.get("listColumn") in LIST_SORT_COLUMNS:
        sort = {"column": sort["listColumn"], "direction": sort["direction"]}
    return {
        "filters": json.loads(row["filters_json"]),
        "search": row["search"],
        "result": row["result"],
        "sort": sort,
        "path": tuple(json.loads(row["path_json"])),
        "cursor": int(row["cursor"]),
        "roundStartedAt": row["round_started_at"],
        "navigationRevision": int(row["navigation_revision"]),
    }


def save_view_state(
    conn: sqlite3.Connection,
    state: dict[str, Any],
    updated_at: str,
    viewer_key: str | None = None,
) -> None:
    sort = state["sort"]
    if sort["column"] in LIST_SORT_COLUMNS:
        # 回退旧 Core 时仍能打开候选页，并按队列顺序显示。
        sort = {"column": "queue", "direction": sort["direction"], "listColumn": sort["column"]}
    values = (
        json.dumps(state["filters"], ensure_ascii=False, sort_keys=True),
        state["search"],
        state["result"],
        json.dumps(sort, ensure_ascii=False, sort_keys=True),
        json.dumps(list(state["path"]), ensure_ascii=False),
        state["cursor"],
        state["roundStartedAt"],
        state["navigationRevision"],
        updated_at,
    )
    if viewer_key is None:
        conn.execute(
            "UPDATE classification_view SET filters_json = ?, search = ?, result = ?, sort_json = ?,"
            " path_json = ?, cursor = ?, round_started_at = ?, navigation_revision = ?, updated_at = ?"
            " WHERE id = 1",
            values,
        )
        return
    conn.execute(
        "INSERT INTO classification_views (viewer_key, filters_json, search, result, sort_json,"
        " path_json, cursor, round_started_at, navigation_revision, updated_at)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        " ON CONFLICT(viewer_key) DO UPDATE SET filters_json = excluded.filters_json,"
        " search = excluded.search, result = excluded.result, sort_json = excluded.sort_json,"
        " path_json = excluded.path_json, cursor = excluded.cursor,"
        " round_started_at = excluded.round_started_at,"
        " navigation_revision = excluded.navigation_revision, updated_at = excluded.updated_at",
        (viewer_key, *values),
    )

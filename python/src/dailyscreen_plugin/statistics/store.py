"""业务统计的只读 SQL：只取业务事实，分桶与期末回放在服务层完成。

所有查询都在调用方打开的只读事务里执行；这里不写库，也不做跨查询的推断。
导入按已保存的 `import_date` 归集；归类与观察关系事件按 UTC 时间戳读取，
由服务层换算成北京日期后分桶。
"""

from __future__ import annotations

import sqlite3
from typing import Any

# --- 导入 ---


def published_batches(conn: sqlite3.Connection, start: str, end: str) -> list[dict[str, Any]]:
    """成功发布的批次（同一批次身份重试/确认仍只有一行）。"""
    rows = conn.execute(
        "SELECT batch_id, request_id, import_date, source_name, source_kind, declared_total,"
        " parsed_count, unique_count, recognized_count, skipped_count, new_count,"
        " merged_count, reopened_count, completed_at"
        " FROM import_batches"
        " WHERE status = 'published' AND import_date BETWEEN ? AND ?"
        " ORDER BY import_date, received_at, batch_id",
        (start, end),
    ).fetchall()
    return [
        {
            "batchId": row["batch_id"],
            "requestId": row["request_id"],
            "importDate": row["import_date"],
            "sourceName": row["source_name"],
            "sourceKind": row["source_kind"],
            "declaredTotal": row["declared_total"],
            "parsedCount": int(row["parsed_count"]),
            "uniqueCount": int(row["unique_count"]),
            "recognizedCount": int(row["recognized_count"]),
            "skippedCount": int(row["skipped_count"]),
            "newCount": int(row["new_count"]),
            "mergedCount": int(row["merged_count"]),
            "reopenedCount": int(row["reopened_count"]),
            "completedAt": row["completed_at"],
        }
        for row in rows
    ]


def batch_duplicate_counts(
    conn: sqlite3.Connection, start: str, end: str
) -> dict[str, dict[str, int]]:
    """每个批次的批次内重复行数；按 `batch_id` 索引。"""
    rows = conn.execute(
        "SELECT b.batch_id, COUNT(*) AS total"
        " FROM batch_stocks s"
        " JOIN import_batches b ON b.batch_id = s.batch_id"
        " WHERE b.status = 'published' AND s.outcome = 'duplicate'"
        " AND b.import_date BETWEEN ? AND ?"
        " GROUP BY b.batch_id",
        (start, end),
    ).fetchall()
    return {row["batch_id"]: {"count": int(row["total"])} for row in rows}


def selection_daily_counts(
    conn: sqlite3.Connection, start: str, end: str
) -> list[dict[str, Any]]:
    """按导入日统计每日入选行数与去重证券数。"""
    rows = conn.execute(
        "SELECT import_date, COUNT(*) AS selections, COUNT(DISTINCT security_id) AS securities"
        " FROM daily_selections WHERE import_date BETWEEN ? AND ?"
        " GROUP BY import_date",
        (start, end),
    ).fetchall()
    return [
        {
            "importDate": row["import_date"],
            "selections": int(row["selections"]),
            "securities": int(row["securities"]),
        }
        for row in rows
    ]


def source_daily_counts(conn: sqlite3.Connection, start: str, end: str) -> dict[str, int]:
    """按导入日统计来源证据行数（同一证券同日的每个来源各计一行）。"""
    rows = conn.execute(
        "SELECT import_date, COUNT(*) AS total FROM selection_sources"
        " WHERE import_date BETWEEN ? AND ? GROUP BY import_date",
        (start, end),
    ).fetchall()
    return {row["import_date"]: int(row["total"]) for row in rows}


def same_day_multi_source_counts(conn: sqlite3.Connection, start: str, end: str) -> dict[str, int]:
    """按导入日统计「同一证券至少两个来源」的证券数。"""
    rows = conn.execute(
        "SELECT import_date, COUNT(*) AS total FROM ("
        "  SELECT security_id, import_date FROM selection_sources"
        "  WHERE import_date BETWEEN ? AND ?"
        "  GROUP BY security_id, import_date HAVING COUNT(*) > 1"
        ") GROUP BY import_date",
        (start, end),
    ).fetchall()
    return {row["import_date"]: int(row["total"]) for row in rows}


def first_selections(conn: sqlite3.Connection) -> dict[str, str]:
    """每只证券的最早入选日（全局；用于判断首次与跨日再次入选）。"""
    rows = conn.execute(
        "SELECT security_id, MIN(import_date) AS first_on FROM daily_selections"
        " GROUP BY security_id"
    ).fetchall()
    return {row["security_id"]: row["first_on"] for row in rows}


def selection_rows(conn: sqlite3.Connection, start: str, end: str) -> list[dict[str, Any]]:
    """范围内的每日入选行（每只证券每天一行）。"""
    rows = conn.execute(
        "SELECT security_id, import_date, batch_id, created_at FROM daily_selections"
        " WHERE import_date BETWEEN ? AND ? ORDER BY import_date, security_id",
        (start, end),
    ).fetchall()
    return [
        {
            "securityId": row["security_id"],
            "importDate": row["import_date"],
            "batchId": row["batch_id"],
            "createdAt": row["created_at"],
        }
        for row in rows
    ]


def sources_by_selection(
    conn: sqlite3.Connection, start: str, end: str
) -> dict[tuple[str, str], list[dict[str, str]]]:
    """(证券, 导入日) → 来源批次与来源名，供同日多来源追溯。"""
    rows = conn.execute(
        "SELECT s.security_id, s.import_date, s.batch_id, b.source_name"
        " FROM selection_sources s"
        " LEFT JOIN import_batches b ON b.batch_id = s.batch_id"
        " WHERE s.import_date BETWEEN ? AND ?"
        " ORDER BY s.import_date, s.security_id, s.batch_id",
        (start, end),
    ).fetchall()
    grouped: dict[tuple[str, str], list[dict[str, str]]] = {}
    for row in rows:
        grouped.setdefault((row["security_id"], row["import_date"]), []).append(
            {"batchId": row["batch_id"], "sourceName": row["source_name"] or ""}
        )
    return grouped


def selection_day_counts(
    conn: sqlite3.Connection, start: str, end: str
) -> dict[str, int]:
    """范围内每只证券的入选天数（用于「区间内多次入选」）。"""
    rows = conn.execute(
        "SELECT security_id, COUNT(DISTINCT import_date) AS days FROM daily_selections"
        " WHERE import_date BETWEEN ? AND ? GROUP BY security_id",
        (start, end),
    ).fetchall()
    return {row["security_id"]: int(row["days"]) for row in rows}


def duplicate_stock_rows(
    conn: sqlite3.Connection, start: str, end: str
) -> list[dict[str, Any]]:
    """批次内重复行的明细；只含成功发布的批次。"""
    rows = conn.execute(
        "SELECT b.batch_id, b.import_date, b.source_name, s.row_no, s.label, s.raw_code,"
        " s.normalized_code, s.security_id, s.reason"
        " FROM batch_stocks s JOIN import_batches b ON b.batch_id = s.batch_id"
        " WHERE b.status = 'published' AND s.outcome = 'duplicate'"
        " AND b.import_date BETWEEN ? AND ?"
        " ORDER BY b.import_date, b.batch_id, s.row_no",
        (start, end),
    ).fetchall()
    return [
        {
            "importDate": row["import_date"],
            "batchId": row["batch_id"],
            "sourceName": row["source_name"],
            "rowNo": int(row["row_no"]),
            "label": row["label"],
            "rawCode": row["raw_code"],
            "code": row["normalized_code"],
            "securityId": row["security_id"],
            "reason": row["reason"],
        }
        for row in rows
    ]


# --- 归类 ---


def candidates(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT candidate_id, security_id, state, queue_order, first_seen_at"
        " FROM candidates ORDER BY queue_order, security_id"
    ).fetchall()
    return [
        {
            "candidateId": row["candidate_id"],
            "securityId": row["security_id"],
            "state": row["state"],
            "queueOrder": int(row["queue_order"]),
            "firstSeenAt": row["first_seen_at"],
        }
        for row in rows
    ]


def candidate_history(conn: sqlite3.Connection, until: str) -> list[dict[str, Any]]:
    """截至 `until`（UTC 上界）的全部处理记录，按写入顺序读取；用于期末回放。"""
    rows = conn.execute(
        "SELECT id, candidate_id, action, from_state, to_state, acted_at, actor_id"
        " FROM candidate_history WHERE acted_at < ? ORDER BY acted_at, id",
        (until,),
    ).fetchall()
    return [
        {
            "id": int(row["id"]),
            "candidateId": row["candidate_id"],
            "action": row["action"],
            "fromState": row["from_state"],
            "toState": row["to_state"],
            "actedAt": row["acted_at"],
            "actorId": row["actor_id"],
        }
        for row in rows
    ]


# --- 观察组 ---


def membership_events(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    """全部观察关系事件；由服务层按北京日期回放。

    `requestId` 用来把同一次操作里对同一证券的多条事件合成一步，避免「首次同时
    加入两组」被第一条事件当成一次换组。
    """
    rows = conn.execute(
        "SELECT group_id, group_name, security_id, event, reason, acted_at, actor_id, request_id"
        " FROM observation_membership_events ORDER BY acted_at, id"
    ).fetchall()
    return [
        {
            "groupId": row["group_id"],
            "groupName": row["group_name"],
            "securityId": row["security_id"],
            "event": row["event"],
            "reason": row["reason"],
            "actedAt": row["acted_at"],
            "actorId": row["actor_id"],
            "requestId": row["request_id"],
        }
        for row in rows
    ]


def security_events(conn: sqlite3.Connection, sid: str, end: str, until: str):
    """同日多批保留来源批次。操作时间使用 UTC 上界，导入以导入日为准。"""
    for row in conn.execute(
        """SELECT s.import_date, b.batch_id, b.source_name, b.received_at
           FROM selection_sources s JOIN import_batches b ON b.batch_id=s.batch_id
           WHERE s.security_id=? AND s.import_date<=? AND b.status='published'""",
        (sid,end),
    ):
        yield dict(kind="import", day=row[0], id=row[1], name=row[2], at=row[3])
    for row in conn.execute(
        """SELECT h.id, h.acted_at, h.action, h.from_state, h.to_state
           FROM candidate_history h JOIN candidates c ON c.candidate_id=h.candidate_id
           WHERE c.security_id=? AND h.acted_at<?""",
        (sid,until),
    ):
        yield dict(kind="classification", id=row[0], at=row[1], action=row[2], before=row[3], after=row[4])
    for row in conn.execute(
        """SELECT id, acted_at, event, group_name, reason, group_id
           FROM observation_membership_events WHERE security_id=? AND acted_at<?""",
        (sid,until),
    ):
        yield dict(kind="observation", id=row[0], at=row[1], event=row[2], name=row[3], reason=row[4], groupId=row[5])


def current_groups(conn: sqlite3.Connection) -> dict[str, str]:
    rows = conn.execute("SELECT group_id, name FROM observation_groups ORDER BY created_at, rowid").fetchall()
    return {row["group_id"]: row["name"] for row in rows}


def legacy_observation_gap(conn: sqlite3.Connection) -> str | None:
    """可完整回放的起始时刻；覆盖完整的库没有该标记。"""
    row = conn.execute(
        "SELECT legacy_gap_until FROM observation_event_coverage WHERE id = 1"
    ).fetchone()
    return None if row is None else str(row["legacy_gap_until"])

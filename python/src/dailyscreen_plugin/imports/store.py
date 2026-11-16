"""导入受理与批次的 SQL。

只做行与数据形状之间的搬运；事务边界与业务判断在服务层。
"""

from __future__ import annotations

import json
import sqlite3
from typing import Any

from .models import (
    MAX_MESSAGE_CHARS,
    AcceptedSource,
    BatchDraft,
    BatchStock,
    SourceDeclaration,
    clip_for_display,
    clip_read_as,
)

#: 每个数据目录只有一份导入草稿：它是"选股结果交接"的落点，也是用户正在编辑的那份。
DRAFT_ID = "default"


def _batch_row(row: sqlite3.Row) -> dict[str, Any]:
    keys = row.keys()
    return {
        "batchId": row["batch_id"],
        "requestId": row["request_id"],
        "position": row["position"],
        "kind": row["source_kind"],
        "name": row["source_name"],
        "sourceRef": row["source_ref"],
        "sourceDigest": row["content_digest"],
        "importDate": row["import_date"],
        "receivedAt": row["received_at"],
        "status": row["status"],
        "declaredTotal": row["declared_total"],
        "parsedCount": row["parsed_count"],
        "uniqueCount": row["unique_count"],
        "recognizedCount": row["recognized_count"],
        "skippedCount": row["skipped_count"],
        "newCount": row["new_count"],
        "mergedCount": row["merged_count"],
        "reopenedCount": row["reopened_count"],
        "errorCode": row["error_code"],
        # 旧批次可能存着很长的错误文本：读出来时统一截断，绝不让它撑爆一帧。
        "errorMessage": (
            None if row["error_message"] is None else clip_for_display(row["error_message"], MAX_MESSAGE_CHARS)
        ),
        "completedAt": row["completed_at"],
        # 读法里的值同样来自来源（例如代码列表头）：旧批次也要按回显上限读回。
        "readAs": clip_read_as(json.loads(row["structure_json"] or "{}")),
        "selection": json.loads(row["selection_json"] or "{}") if "selection_json" in keys else {},
        "resolved": json.loads(row["resolved_json"] or "{}") if "resolved_json" in keys else {},
    }


def insert_request(
    conn: sqlite3.Connection,
    *,
    request_id: str,
    command: str,
    actor_id: str,
    fingerprint: str,
    import_date: str,
    created_at: str,
) -> None:
    conn.execute(
        "INSERT INTO import_requests (request_id, command, actor_id, fingerprint, import_date, created_at)"
        " VALUES (?, ?, ?, ?, ?, ?)",
        (request_id, command, actor_id, fingerprint, import_date, created_at),
    )


def get_request(conn: sqlite3.Connection, request_id: str) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT request_id, command, actor_id, fingerprint, import_date, created_at"
        " FROM import_requests WHERE request_id = ?",
        (request_id,),
    ).fetchone()
    if row is None:
        return None
    return {
        "requestId": row["request_id"],
        "command": row["command"],
        "actorId": row["actor_id"],
        "fingerprint": row["fingerprint"],
        "importDate": row["import_date"],
        "createdAt": row["created_at"],
    }


def command_owner(conn: sqlite3.Connection, request_id: str) -> str | None:
    """这个 requestId 已经被哪条命令受理（没有则 None）。"""
    row = conn.execute(
        "SELECT command FROM import_requests WHERE request_id = ?", (request_id,)
    ).fetchone()
    return None if row is None else str(row["command"])


def insert_sources(conn: sqlite3.Connection, request_id: str, sources: list[AcceptedSource]) -> None:
    conn.executemany(
        "INSERT INTO import_sources"
        " (request_id, position, kind, source_name, staging_id, content_digest, archive_name)"
        " VALUES (?, ?, ?, ?, ?, ?, ?)",
        [
            (
                request_id,
                source.position,
                source.declaration.kind,
                source.declaration.name,
                source.declaration.staging_id,
                source.digest,
                source.archive_name,
            )
            for source in sources
        ],
    )


def list_sources(conn: sqlite3.Connection, request_id: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT position, kind, source_name, staging_id, content_digest, archive_name"
        " FROM import_sources WHERE request_id = ? ORDER BY position",
        (request_id,),
    ).fetchall()
    return [
        {
            "position": row["position"],
            "declaration": SourceDeclaration(
                kind=row["kind"], name=row["source_name"], staging_id=row["staging_id"]
            ),
            "digest": row["content_digest"],
            "archiveName": row["archive_name"],
        }
        for row in rows
    ]


def archive_names(conn: sqlite3.Connection) -> set[str]:
    rows = conn.execute("SELECT archive_name FROM import_sources").fetchall()
    return {str(row["archive_name"]) for row in rows}


def get_source(conn: sqlite3.Connection, request_id: str, position: int) -> dict[str, Any] | None:
    """受理记录里的一份来源：类型、名称、原件文件名与内容摘要。"""
    row = conn.execute(
        "SELECT position, kind, source_name, staging_id, content_digest, archive_name"
        " FROM import_sources WHERE request_id = ? AND position = ?",
        (request_id, position),
    ).fetchone()
    if row is None:
        return None
    return {
        "position": row["position"],
        "declaration": SourceDeclaration(
            kind=row["kind"], name=row["source_name"], staging_id=row["staging_id"]
        ),
        "digest": row["content_digest"],
        "archiveName": row["archive_name"],
    }


# --- 草稿与交接 ---


def get_draft(conn: sqlite3.Connection) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT body, revision, updated_at FROM import_drafts WHERE draft_id = ?", (DRAFT_ID,)
    ).fetchone()
    if row is None:
        return None
    return {"body": row["body"], "revision": int(row["revision"]), "updatedAt": row["updated_at"]}


def put_draft(conn: sqlite3.Connection, *, body: str, revision: int, updated_at: str) -> None:
    conn.execute(
        "INSERT INTO import_drafts (draft_id, body, revision, updated_at) VALUES (?, ?, ?, ?)"
        " ON CONFLICT(draft_id) DO UPDATE SET body = excluded.body,"
        " revision = excluded.revision, updated_at = excluded.updated_at",
        (DRAFT_ID, body, revision, updated_at),
    )


def insert_handoff(
    conn: sqlite3.Connection, *, handoff_id: str, source: str, codes: list[str], created_at: str
) -> None:
    conn.execute(
        "INSERT INTO import_handoffs (handoff_id, source, codes, created_at) VALUES (?, ?, ?, ?)",
        (handoff_id, source, json.dumps(codes, ensure_ascii=False), created_at),
    )


def _handoff_row(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "handoffId": row["handoff_id"],
        "source": row["source"],
        "codes": json.loads(row["codes"]),
        "createdAt": row["created_at"],
        "appliedAt": row["applied_at"],
        "appliedMode": row["applied_mode"],
        "appliedRevision": row["applied_revision"],
    }


def get_handoff(conn: sqlite3.Connection, handoff_id: str) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT * FROM import_handoffs WHERE handoff_id = ?", (handoff_id,)
    ).fetchone()
    return None if row is None else _handoff_row(row)


def pending_handoff(conn: sqlite3.Connection) -> dict[str, Any] | None:
    """最近一次还没处理的交接；有它就说明用户需要决定怎么处理新交接。"""
    row = conn.execute(
        "SELECT * FROM import_handoffs WHERE applied_at IS NULL"
        " ORDER BY created_at DESC, rowid DESC LIMIT 1"
    ).fetchone()
    return None if row is None else _handoff_row(row)


def supersede_pending_handoffs(conn: sqlite3.Connection, *, applied_at: str, revision: int) -> int:
    """新的交接到达时，把还没处理的那次记为 superseded；返回被取代的条数。

    只保留一次待处理交接，就不存在"旧的那次永远处理不了"的情况；被取代的事实照样留在库里。
    """
    cursor = conn.execute(
        "UPDATE import_handoffs SET applied_at = ?, applied_mode = 'superseded', applied_revision = ?"
        " WHERE applied_at IS NULL",
        (applied_at, revision),
    )
    return int(cursor.rowcount)


def mark_handoff_applied(
    conn: sqlite3.Connection,
    handoff_id: str,
    *,
    mode: str,
    revision: int,
    applied_at: str,
) -> None:
    conn.execute(
        "UPDATE import_handoffs SET applied_at = ?, applied_mode = ?, applied_revision = ?"
        " WHERE handoff_id = ? AND applied_at IS NULL",
        (applied_at, mode, revision, handoff_id),
    )


def verified_uploads(conn: sqlite3.Connection, request_id: str) -> set[tuple[int, str]]:
    rows = conn.execute(
        "SELECT position, staging_id FROM import_verified_uploads WHERE request_id = ?",
        (request_id,),
    )
    return {(row["position"], row["staging_id"]) for row in rows}


def record_verified_uploads(
    conn: sqlite3.Connection, request_id: str, uploads: set[tuple[int, str]]
) -> None:
    conn.executemany(
        "INSERT INTO import_verified_uploads (request_id, position, staging_id) VALUES (?, ?, ?)",
        [(request_id, position, staging_id) for position, staging_id in uploads],
    )


def _structure_json(value: dict[str, Any] | None) -> str:
    return json.dumps(value or {}, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def _batch_values(draft: BatchDraft) -> tuple[Any, ...]:
    """批次行里会随解析/确认变化的那些字段（insert 与 update 共用同一个顺序）。"""
    return (
        draft.status,
        draft.declared_total,
        draft.parsed_count,
        draft.unique_count,
        draft.recognized_count,
        draft.skipped_count,
        draft.new_count,
        draft.merged_count,
        draft.reopened_count,
        draft.error_code,
        draft.error_message,
        draft.completed_at,
        draft.source_digest,
        _structure_json(draft.structure),
        _structure_json(draft.selection),
        _structure_json(draft.resolved),
    )


#: 这些列与 `_batch_values` 的返回值必须一一对应（同一个顺序）；一处改就两处一起改。
_BATCH_MUTABLE_COLUMNS = (
    "status",
    "declared_total",
    "parsed_count",
    "unique_count",
    "recognized_count",
    "skipped_count",
    "new_count",
    "merged_count",
    "reopened_count",
    "error_code",
    "error_message",
    "completed_at",
    "content_digest",
    "structure_json",
    "selection_json",
    "resolved_json",
)


def insert_batch(conn: sqlite3.Connection, draft: BatchDraft) -> None:
    conn.execute(
        "INSERT INTO import_batches"
        " (batch_id, request_id, position, source_kind, source_name, source_ref,"
        "  import_date, received_at,"
        f"  {', '.join(_BATCH_MUTABLE_COLUMNS)})"
        f" VALUES ({', '.join('?' for _ in range(8 + len(_BATCH_MUTABLE_COLUMNS)))})",
        (
            draft.batch_id,
            draft.request_id,
            draft.position,
            draft.kind,
            draft.name,
            draft.source_ref,
            draft.import_date,
            draft.received_at,
            *_batch_values(draft),
        ),
    )
    _write_batch_stocks(conn, draft)


def update_batch(conn: sqlite3.Connection, draft: BatchDraft) -> None:
    """在原批次内确认/重试：沿用原批次身份、来源与导入日，只改这次真的读出来的结果。"""
    assignments = ", ".join(f"{column} = ?" for column in _BATCH_MUTABLE_COLUMNS)
    conn.execute(
        f"UPDATE import_batches SET {assignments} WHERE batch_id = ?",
        (*_batch_values(draft), draft.batch_id),
    )
    conn.execute("DELETE FROM batch_stocks WHERE batch_id = ?", (draft.batch_id,))
    _write_batch_stocks(conn, draft)


def _write_batch_stocks(conn: sqlite3.Connection, draft: BatchDraft) -> None:
    conn.executemany(
        "INSERT INTO batch_stocks"
        " (batch_id, row_no, position, label, raw_code, normalized_code, outcome, security_id, reason, effect)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
            (
                draft.batch_id,
                index,
                stock.position,
                stock.label,
                stock.raw_code,
                stock.normalized_code,
                stock.outcome,
                stock.security_id,
                stock.reason,
                stock.effect,
            )
            for index, stock in enumerate(draft.stocks)
        ],
    )


def batches_for_request(conn: sqlite3.Connection, request_id: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT * FROM import_batches WHERE request_id = ? ORDER BY position", (request_id,)
    ).fetchall()
    return [_batch_row(row) for row in rows]


def get_batch(conn: sqlite3.Connection, batch_id: str) -> dict[str, Any] | None:
    row = conn.execute("SELECT * FROM import_batches WHERE batch_id = ?", (batch_id,)).fetchone()
    return None if row is None else _batch_row(row)


def list_batches(
    conn: sqlite3.Connection, limit: int, offset: int = 0
) -> tuple[list[dict[str, Any]], int]:
    rows = conn.execute(
        "SELECT * FROM import_batches ORDER BY received_at DESC, rowid DESC LIMIT ? OFFSET ?",
        (limit, offset),
    ).fetchall()
    total = conn.execute("SELECT COUNT(*) AS total FROM import_batches").fetchone()["total"]
    return [_batch_row(row) for row in rows], int(total)


def candidate_rows(
    conn: sqlite3.Connection, limit: int, offset: int
) -> tuple[list[dict[str, Any]], int]:
    """待归类候选（按队位先进先出）与每日入选/来源摘要。"""
    rows = conn.execute(
        "SELECT c.candidate_id, c.security_id, c.state, c.queue_order, c.first_seen_at,"
        " (SELECT MAX(import_date) FROM daily_selections ds WHERE ds.security_id = c.security_id)"
        "   AS last_selected_on,"
        " (SELECT COUNT(*) FROM selection_sources ss WHERE ss.security_id = c.security_id)"
        "   AS source_count"
        " FROM candidates c ORDER BY c.queue_order ASC, c.candidate_id ASC LIMIT ? OFFSET ?",
        (limit, offset),
    ).fetchall()
    total = conn.execute("SELECT COUNT(*) AS total FROM candidates").fetchone()["total"]
    return (
        [
            {
                "candidateId": row["candidate_id"],
                "securityId": row["security_id"],
                "state": row["state"],
                "queueOrder": row["queue_order"],
                "firstSeenAt": row["first_seen_at"],
                "lastSelectedOn": row["last_selected_on"],
                "sourceCount": row["source_count"],
            }
            for row in rows
        ],
        int(total),
    )


def batch_stocks(
    conn: sqlite3.Connection, batch_id: str, limit: int, offset: int
) -> tuple[list[BatchStock], int]:
    rows = conn.execute(
        "SELECT position, label, raw_code, normalized_code, outcome, security_id, reason, effect"
        " FROM batch_stocks WHERE batch_id = ? ORDER BY row_no LIMIT ? OFFSET ?",
        (batch_id, limit, offset),
    ).fetchall()
    total = conn.execute(
        "SELECT COUNT(*) AS total FROM batch_stocks WHERE batch_id = ?", (batch_id,)
    ).fetchone()["total"]
    stocks = [
        BatchStock(
            position=row["position"],
            label=row["label"],
            raw_code=row["raw_code"],
            normalized_code=row["normalized_code"],
            outcome=row["outcome"],
            security_id=row["security_id"],
            reason=row["reason"],
            effect=row["effect"],
        )
        for row in rows
    ]
    return stocks, int(total)


def incomplete_requests(conn: sqlite3.Connection, limit: int) -> list[dict[str, Any]]:
    """已受理但还没有回执（即还有来源没结束）的请求。"""
    rows = conn.execute(
        "SELECT r.request_id, r.created_at, r.import_date, r.actor_id"
        " FROM import_requests r"
        " LEFT JOIN receipts e ON e.request_id = r.request_id"
        " WHERE e.request_id IS NULL"
        " ORDER BY r.created_at DESC, r.rowid DESC LIMIT ?",
        (limit,),
    ).fetchall()
    return [
        {
            "requestId": row["request_id"],
            "createdAt": row["created_at"],
            "importDate": row["import_date"],
            "actorId": row["actor_id"],
        }
        for row in rows
    ]

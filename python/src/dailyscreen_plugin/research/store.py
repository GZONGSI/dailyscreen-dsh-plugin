"""Research 的 SQLite 索引：快照元数据、成果版本索引与未完成的发布。

完整数据与成果正文放在固定文件里；数据库只保存可查询的索引、摘要、内容摘要与
证据引用。这样文件可以按固定位置读取和核对，列表/比较不需要把整份文档塞进一帧。
"""

from __future__ import annotations

import json
import sqlite3
from typing import Any


def _loads(text: str | None) -> Any:
    if not text:
        return None
    try:
        return json.loads(text)
    except ValueError:
        return None


def _dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def _one(conn: sqlite3.Connection, sql: str, params: tuple[object, ...]) -> sqlite3.Row | None:
    return conn.execute(sql, params).fetchone()


def _count(conn: sqlite3.Connection, sql: str, params: tuple[object, ...]) -> int:
    row = conn.execute(sql, params).fetchone()
    return 0 if row is None else int(row[0])


# --- 快照 -----------------------------------------------------------------


def insert_snapshot(conn: sqlite3.Connection, record: dict[str, Any]) -> None:
    conn.execute(
        "INSERT INTO research_snapshots"
        " (snapshot_id, request_id, actor_id, label, captured_at, requested_start, requested_end,"
        "  adjust, adjust_label, securities_json, summary_json, metadata_json, data_file,"
        "  data_digest, row_count)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            record["snapshotId"],
            record["requestId"],
            record["actorId"],
            record["label"] or "",
            record["capturedAt"],
            record["requestedStart"],
            record["requestedEnd"],
            record["adjust"],
            record["adjustLabel"],
            _dumps(record["securities"]),
            _dumps(record["summary"]),
            _dumps(record["metadata"]),
            record["dataFile"],
            record["dataDigest"],
            record["rowCount"],
        ),
    )


def snapshot_row(conn: sqlite3.Connection, snapshot_id: str) -> dict[str, Any] | None:
    row = _one(conn, "SELECT * FROM research_snapshots WHERE snapshot_id = ?", (snapshot_id,))
    return None if row is None else _snapshot(row)


def snapshot_by_request(conn: sqlite3.Connection, request_id: str) -> dict[str, Any] | None:
    row = _one(conn, "SELECT * FROM research_snapshots WHERE request_id = ?", (request_id,))
    return None if row is None else _snapshot(row)


def snapshot_rows(
    conn: sqlite3.Connection,
    *,
    limit: int,
    offset: int,
    snapshot_ids: list[str] | None = None,
) -> list[dict[str, Any]]:
    if snapshot_ids is not None and not snapshot_ids:
        return []
    where, params = _in_clause("snapshot_id", snapshot_ids)
    rows = conn.execute(
        "SELECT * FROM research_snapshots"
        f" WHERE {where}"
        " ORDER BY captured_at DESC, snapshot_id DESC LIMIT ? OFFSET ?",
        (*params, limit, offset),
    ).fetchall()
    return [_snapshot(row) for row in rows]


def snapshot_total(conn: sqlite3.Connection, snapshot_ids: list[str] | None = None) -> int:
    if snapshot_ids is not None and not snapshot_ids:
        return 0
    where, params = _in_clause("snapshot_id", snapshot_ids)
    return _count(conn, f"SELECT COUNT(*) FROM research_snapshots WHERE {where}", params)


def _snapshot(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "snapshotId": row["snapshot_id"],
        "requestId": row["request_id"],
        "actorId": row["actor_id"],
        "label": row["label"],
        "capturedAt": row["captured_at"],
        "requestedStart": row["requested_start"],
        "requestedEnd": row["requested_end"],
        "adjust": row["adjust"],
        "adjustLabel": row["adjust_label"],
        "securities": _loads(row["securities_json"]) or [],
        "summary": _loads(row["summary_json"]) or {},
        "metadata": _loads(row["metadata_json"]) or {},
        "dataFile": row["data_file"],
        "dataDigest": row["data_digest"],
        "rowCount": int(row["row_count"]),
    }


# --- 成果 -----------------------------------------------------------------


def insert_artifact_version(conn: sqlite3.Connection, record: dict[str, Any]) -> None:
    conn.execute(
        "INSERT INTO research_artifact_versions"
        " (artifact_id, version, snapshot_id, session_id, input_id, title, change_note,"
        "  claims_count, charts_count, evidence_count, sources_json, methods_json, file,"
        "  digest, status, error, created_at)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            record["artifactId"],
            record["version"],
            record["snapshotId"],
            record["sessionId"],
            record["inputId"],
            record["title"],
            record["changeNote"],
            record["claimsCount"],
            record["chartsCount"],
            record["evidenceCount"],
            _dumps(record["sources"]),
            _dumps(record["methods"]),
            record["file"],
            record["digest"],
            record.get("status", "published"),
            record.get("error"),
            record["createdAt"],
        ),
    )


def upsert_artifact(
    conn: sqlite3.Connection,
    *,
    artifact_id: str,
    title: str,
    version: int,
    snapshot_id: str,
    created_at: str,
) -> None:
    conn.execute(
        "INSERT INTO research_artifacts"
        " (artifact_id, title, latest_version, latest_snapshot_id, created_at, updated_at)"
        " VALUES (?, ?, ?, ?, ?, ?)"
        " ON CONFLICT (artifact_id) DO UPDATE SET"
        "  title = excluded.title,"
        "  latest_version = MAX(research_artifacts.latest_version, excluded.latest_version),"
        "  latest_snapshot_id = excluded.latest_snapshot_id,"
        "  updated_at = excluded.updated_at",
        (artifact_id, title, version, snapshot_id, created_at, created_at),
    )


def artifact_row(conn: sqlite3.Connection, artifact_id: str) -> dict[str, Any] | None:
    row = _one(conn, "SELECT * FROM research_artifacts WHERE artifact_id = ?", (artifact_id,))
    return None if row is None else _artifact(row)


def latest_version(conn: sqlite3.Connection, artifact_id: str) -> int | None:
    row = _one(conn, "SELECT MAX(version) FROM research_artifact_versions WHERE artifact_id = ?", (artifact_id,))
    return None if row is None or row[0] is None else int(row[0])


def version_row(
    conn: sqlite3.Connection, artifact_id: str, version: int | None
) -> dict[str, Any] | None:
    if version is None:
        row = conn.execute(
            "SELECT * FROM research_artifact_versions WHERE artifact_id = ?"
            " ORDER BY version DESC LIMIT 1",
            (artifact_id,),
        ).fetchone()
    else:
        row = _one(
            conn,
            "SELECT * FROM research_artifact_versions WHERE artifact_id = ? AND version = ?",
            (artifact_id, version),
        )
    return None if row is None else _version(row)


def version_rows(conn: sqlite3.Connection, artifact_id: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT * FROM research_artifact_versions WHERE artifact_id = ? ORDER BY version ASC",
        (artifact_id,),
    ).fetchall()
    return [_version(row) for row in rows]


def artifact_rows(
    conn: sqlite3.Connection,
    *,
    limit: int,
    offset: int,
    snapshot_ids: list[str] | None = None,
) -> list[dict[str, Any]]:
    if snapshot_ids is not None and not snapshot_ids:
        return []
    where, params = _in_clause(
        "snapshot_id", snapshot_ids, alias="v"
    )
    rows = conn.execute(
        "SELECT a.*,"
        " (SELECT COUNT(*) FROM research_artifact_versions v2 WHERE v2.artifact_id = a.artifact_id)"
        "   AS version_count,"
        " (SELECT MAX(v3.version) FROM research_artifact_versions v3 WHERE v3.artifact_id = a.artifact_id)"
        "   AS max_version"
        " FROM research_artifacts a"
        f" WHERE EXISTS (SELECT 1 FROM research_artifact_versions v"
        f"   WHERE v.artifact_id = a.artifact_id AND {where})"
        " ORDER BY a.updated_at DESC, a.artifact_id DESC LIMIT ? OFFSET ?",
        (*params, limit, offset),
    ).fetchall()
    return [_artifact(row) for row in rows]


def artifact_total(conn: sqlite3.Connection, snapshot_ids: list[str] | None = None) -> int:
    if snapshot_ids is not None and not snapshot_ids:
        return 0
    where, params = _in_clause(
        "snapshot_id", snapshot_ids, alias="v"
    )
    return _count(
        conn,
        "SELECT COUNT(*) FROM research_artifacts a"
        " WHERE EXISTS (SELECT 1 FROM research_artifact_versions v"
        f"   WHERE v.artifact_id = a.artifact_id AND {where})",
        params,
    )


def all_version_rows(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute("SELECT * FROM research_artifact_versions ORDER BY artifact_id, version").fetchall()
    return [_version(row) for row in rows]


def mark_version_missing(conn: sqlite3.Connection, artifact_id: str, version: int, error: str) -> None:
    conn.execute(
        "UPDATE research_artifact_versions SET status = 'missing', error = ?"
        " WHERE artifact_id = ? AND version = ?",
        (error, artifact_id, version),
    )


def _artifact(row: sqlite3.Row) -> dict[str, Any]:
    keys = row.keys()
    return {
        "artifactId": row["artifact_id"],
        "title": row["title"],
        "latestVersion": int(row["latest_version"]),
        "latestSnapshotId": row["latest_snapshot_id"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
        "versionCount": int(row["version_count"]) if "version_count" in keys else None,
        "maxVersion": int(row["max_version"]) if "max_version" in keys else None,
    }


def _version(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "artifactId": row["artifact_id"],
        "version": int(row["version"]),
        "snapshotId": row["snapshot_id"],
        "sessionId": row["session_id"],
        "inputId": row["input_id"],
        "title": row["title"],
        "changeNote": row["change_note"],
        "claimsCount": int(row["claims_count"]),
        "chartsCount": int(row["charts_count"]),
        "evidenceCount": int(row["evidence_count"]),
        "sources": _loads(row["sources_json"]) or [],
        "methods": _loads(row["methods_json"]) or [],
        "file": row["file"],
        "digest": row["digest"],
        "status": row["status"],
        "error": row["error"],
        "createdAt": row["created_at"],
    }


# --- 未完成的发布 ---------------------------------------------------------


def insert_pending(conn: sqlite3.Connection, record: dict[str, Any]) -> None:
    conn.execute(
        "INSERT OR REPLACE INTO research_publishes"
        " (request_id, artifact_id, version, file, digest, actor_id, fingerprint, result_json, created_at)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            record["requestId"],
            record["artifactId"],
            record["version"],
            record["file"],
            record["digest"],
            record["actorId"],
            record["fingerprint"],
            _dumps(record["result"]),
            record["createdAt"],
        ),
    )


def pending_rows(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute("SELECT * FROM research_publishes ORDER BY created_at").fetchall()
    return [
        {
            "requestId": row["request_id"],
            "artifactId": row["artifact_id"],
            "version": int(row["version"]),
            "file": row["file"],
            "digest": row["digest"],
            "actorId": row["actor_id"],
            "fingerprint": row["fingerprint"],
            "result": _loads(row["result_json"]) or {},
            "createdAt": row["created_at"],
        }
        for row in rows
    ]


def delete_pending(conn: sqlite3.Connection, request_id: str) -> None:
    conn.execute("DELETE FROM research_publishes WHERE request_id = ?", (request_id,))


def _in_clause(
    column: str,
    values: list[str] | None,
    *,
    alias: str = "",
) -> tuple[str, tuple[object, ...]]:
    """可选白名单条件；`values is None` 表示不限制。"""
    prefix = f"{alias}." if alias else ""
    if values is None:
        return "1 = 1", ()
    placeholders = ",".join("?" for _ in values)
    return f"{prefix}{column} IN ({placeholders})", tuple(values)

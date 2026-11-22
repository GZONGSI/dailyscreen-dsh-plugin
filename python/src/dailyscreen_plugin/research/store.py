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


# --- 共享知识与方法 -------------------------------------------------------


def insert_knowledge_version(conn: sqlite3.Connection, record: dict[str, Any]) -> None:
    conn.execute(
        "INSERT INTO research_knowledge_versions"
        " (kind, name, version, status, title, description, body, scope_json,"
        "  sources_json, cases_json, author_json, digest, request_id, created_at)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            record["kind"],
            record["name"],
            record["version"],
            record["status"],
            record["title"],
            record["description"],
            record["body"],
            _dumps(record["scope"]),
            _dumps(record["sources"]),
            _dumps(record["cases"]),
            _dumps(record["author"]),
            record["digest"],
            record["requestId"],
            record["createdAt"],
        ),
    )


def upsert_knowledge_index(
    conn: sqlite3.Connection,
    *,
    kind: str,
    name: str,
    version: int,
    status: str,
    title: str,
    description: str,
    created_at: str,
) -> None:
    conn.execute(
        "INSERT INTO research_knowledge"
        " (kind, name, latest_version, status, title, description, created_at, updated_at)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
        " ON CONFLICT (kind, name) DO UPDATE SET"
        "  latest_version = MAX(research_knowledge.latest_version, excluded.latest_version),"
        "  status = excluded.status,"
        "  title = excluded.title,"
        "  description = excluded.description,"
        "  updated_at = excluded.updated_at",
        (kind, name, version, status, title, description, created_at, created_at),
    )


def knowledge_index(conn: sqlite3.Connection, kind: str, name: str) -> dict[str, Any] | None:
    row = _one(
        conn,
        "SELECT * FROM research_knowledge WHERE kind = ? AND name = ?",
        (kind, name),
    )
    return None if row is None else _knowledge_index(row)


def knowledge_version_row(
    conn: sqlite3.Connection, kind: str, name: str, version: int | None
) -> dict[str, Any] | None:
    if version is None:
        row = conn.execute(
            "SELECT * FROM research_knowledge_versions WHERE kind = ? AND name = ?"
            " ORDER BY version DESC LIMIT 1",
            (kind, name),
        ).fetchone()
    else:
        row = _one(
            conn,
            "SELECT * FROM research_knowledge_versions WHERE kind = ? AND name = ? AND version = ?",
            (kind, name, version),
        )
    return None if row is None else _knowledge_version(row)


def knowledge_versions(conn: sqlite3.Connection, kind: str, name: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT * FROM research_knowledge_versions WHERE kind = ? AND name = ? ORDER BY version ASC",
        (kind, name),
    ).fetchall()
    return [_knowledge_version(row) for row in rows]


def knowledge_version_count(conn: sqlite3.Connection, kind: str, name: str) -> int:
    return _count(
        conn,
        "SELECT COUNT(*) FROM research_knowledge_versions WHERE kind = ? AND name = ?",
        (kind, name),
    )


def knowledge_history(
    conn: sqlite3.Connection, kind: str, name: str, *, limit: int
) -> list[dict[str, Any]]:
    """历史版本元数据（不含正文）；最新在前取一页，再按版本升序返回。"""
    rows = conn.execute(
        "SELECT version, status, title, digest, created_at FROM research_knowledge_versions"
        " WHERE kind = ? AND name = ? ORDER BY version DESC LIMIT ?",
        (kind, name, limit),
    ).fetchall()
    return [_knowledge_history(row) for row in reversed(rows)]


def knowledge_history_count(conn: sqlite3.Connection, kind: str, name: str) -> int:
    return _count(
        conn,
        "SELECT COUNT(*) FROM research_knowledge_versions WHERE kind = ? AND name = ?",
        (kind, name),
    )


def knowledge_rows(
    conn: sqlite3.Connection,
    *,
    kind: str | None,
    query: str | None,
    include_disabled: bool,
    limit: int,
    offset: int,
) -> list[dict[str, Any]]:
    where, params = _knowledge_where(kind, query, include_disabled)
    rows = conn.execute(
        "SELECT * FROM research_knowledge"
        f" WHERE {where}"
        " ORDER BY updated_at DESC, kind, name LIMIT ? OFFSET ?",
        (*params, limit, offset),
    ).fetchall()
    return [_knowledge_index(row) for row in rows]


def knowledge_total(
    conn: sqlite3.Connection,
    *,
    kind: str | None,
    query: str | None,
    include_disabled: bool,
) -> int:
    where, params = _knowledge_where(kind, query, include_disabled)
    return _count(conn, f"SELECT COUNT(*) FROM research_knowledge WHERE {where}", params)


def _knowledge_where(
    kind: str | None, query: str | None, include_disabled: bool
) -> tuple[str, tuple[object, ...]]:
    clauses: list[str] = []
    params: list[object] = []
    if kind is not None:
        clauses.append("kind = ?")
        params.append(kind)
    if not include_disabled:
        clauses.append("status = 'active'")
    if query:
        like = f"%{query}%"
        clauses.append("(name LIKE ? OR title LIKE ? OR description LIKE ?)")
        params.extend([like, like, like])
    return (" AND ".join(clauses) if clauses else "1 = 1"), tuple(params)


def disable_knowledge(conn: sqlite3.Connection, kind: str, name: str, version: int, updated_at: str) -> None:
    """停用最新版本：版本正文保留，索引状态改为 disabled。"""
    conn.execute(
        "UPDATE research_knowledge_versions SET status = 'disabled'"
        " WHERE kind = ? AND name = ? AND version = ?",
        (kind, name, version),
    )
    conn.execute(
        "UPDATE research_knowledge SET status = 'disabled', updated_at = ?"
        " WHERE kind = ? AND name = ? AND latest_version = ?",
        (updated_at, kind, name, version),
    )


def insert_adoption(conn: sqlite3.Connection, record: dict[str, Any]) -> None:
    conn.execute(
        "INSERT INTO research_knowledge_adoptions"
        " (adoption_id, kind, name, version, content_digest, session_id, input_id, actor_id,"
        "  tool_call_id, scope_json, sources_json, cases_json, identity, request_id, adopted_at)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            record["adoptionId"],
            record["kind"],
            record["name"],
            record["version"],
            record["contentDigest"],
            record["sessionId"],
            record["inputId"],
            record["actorId"],
            record["toolCallId"],
            _dumps(record["scope"]),
            _dumps(record["sources"]),
            _dumps(record["cases"]),
            record["identity"],
            record["requestId"],
            record["adoptedAt"],
        ),
    )


def adoption_for_input(
    conn: sqlite3.Connection,
    session_id: str,
    input_id: str,
    kind: str,
    name: str,
    version: int,
) -> dict[str, Any] | None:
    row = _one(
        conn,
        "SELECT * FROM research_knowledge_adoptions"
        " WHERE session_id = ? AND input_id = ? AND kind = ? AND name = ? AND version = ?",
        (session_id, input_id, kind, name, version),
    )
    return None if row is None else _adoption(row)


def adoptions_for_knowledge(
    conn: sqlite3.Connection, kind: str, name: str, *, limit: int
) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT * FROM research_knowledge_adoptions WHERE kind = ? AND name = ?"
        " ORDER BY adopted_at DESC, adoption_id DESC LIMIT ?",
        (kind, name, limit),
    ).fetchall()
    return [_adoption(row) for row in rows]


def adoption_count(conn: sqlite3.Connection, kind: str, name: str) -> int:
    return _count(
        conn,
        "SELECT COUNT(*) FROM research_knowledge_adoptions WHERE kind = ? AND name = ?",
        (kind, name),
    )


def _knowledge_index(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "kind": row["kind"],
        "name": row["name"],
        "latestVersion": int(row["latest_version"]),
        "status": row["status"],
        "title": row["title"],
        "description": row["description"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def _knowledge_version(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "kind": row["kind"],
        "name": row["name"],
        "version": int(row["version"]),
        "status": row["status"],
        "title": row["title"],
        "description": row["description"],
        "body": row["body"],
        "scope": _loads(row["scope_json"]) or {},
        "sources": _loads(row["sources_json"]) or [],
        "cases": _loads(row["cases_json"]) or [],
        "author": _loads(row["author_json"]) or {},
        "digest": row["digest"],
        "requestId": row["request_id"],
        "createdAt": row["created_at"],
    }


def _knowledge_history(row: sqlite3.Row) -> dict[str, Any]:
    """历史目录：只留版本选择需要的元数据，正文与引用按明确版本读取。"""
    return {
        "version": int(row["version"]),
        "status": row["status"],
        "title": row["title"],
        "digest": row["digest"],
        "createdAt": row["created_at"],
    }


def _adoption(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "adoptionId": row["adoption_id"],
        "kind": row["kind"],
        "name": row["name"],
        "version": int(row["version"]),
        "contentDigest": row["content_digest"],
        "sessionId": row["session_id"],
        "inputId": row["input_id"],
        "actorId": row["actor_id"],
        "toolCallId": row["tool_call_id"],
        "scope": _loads(row["scope_json"]) or {},
        "sources": _loads(row["sources_json"]) or [],
        "cases": _loads(row["cases_json"]) or [],
        "identity": row["identity"],
        "requestId": row["request_id"],
        "adoptedAt": row["adopted_at"],
    }

"""业务事实的持久化：每个数据目录一份 SQLite 文件，WAL + 短事务。

设计约束（见 docs/architecture.md）：写入必须可靠、schema 版本单调，
Core 只做短事务，不做长连接里的大批量搬运。
"""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

DB_FILENAME = "dailyscreen.sqlite3"
SCHEMA_VERSION = 2

_SCHEMA_V1 = (
    """
    CREATE TABLE receipts (
      request_id   TEXT PRIMARY KEY,
      command_name TEXT NOT NULL,
      actor_id     TEXT NOT NULL,
      status       TEXT NOT NULL,
      created_at   TEXT NOT NULL,
      result_json  TEXT NOT NULL
    )
    """,
    "CREATE INDEX receipts_created_at ON receipts (created_at)",
)

#: 每个版本号对应把库从 `版本号 - 1` 推进到 `版本号` 的语句。
_MIGRATIONS: dict[int, tuple[str, ...]] = {
    2: ("ALTER TABLE receipts ADD COLUMN fingerprint TEXT NOT NULL DEFAULT ''",),
}


class StorageError(RuntimeError):
    """数据目录或 schema 层面的不可恢复错误。"""


class Storage:
    """一件 SQLite 文件的门面：迁移、回执读写、关闭。"""

    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._connection = sqlite3.connect(
            str(db_path), isolation_level=None, check_same_thread=False
        )
        self._connection.row_factory = sqlite3.Row
        # WAL 让读写不互相阻塞；synchronous=FULL 让已提交的回执在断电后仍可读。
        self._connection.execute("PRAGMA journal_mode=WAL")
        self._connection.execute("PRAGMA foreign_keys=ON")
        self._connection.execute("PRAGMA synchronous=FULL")
        self._connection.execute("PRAGMA busy_timeout=5000")
        self.schema_version = 0

    @contextmanager
    def _transaction(self) -> Iterator[sqlite3.Connection]:
        """一个短写事务；异常一律回滚，绝不留半成品事实。"""
        self._connection.execute("BEGIN IMMEDIATE")
        try:
            yield self._connection
            self._connection.execute("COMMIT")
        except BaseException:
            if self._connection.in_transaction:
                self._connection.execute("ROLLBACK")
            raise

    def migrate(self) -> int:
        """把 schema 推进到 SCHEMA_VERSION 并返回当前版本。

        版本只许单调前进：库里的版本高于本进程支持的版本时直接失败，
        避免旧代码写坏新库。
        """
        with self._transaction() as conn:
            conn.execute("CREATE TABLE IF NOT EXISTS schema_meta (version INTEGER NOT NULL)")
            row = conn.execute("SELECT version FROM schema_meta").fetchone()
            if row is None:
                for statement in _SCHEMA_V1:
                    conn.execute(statement)
                version = 1
                conn.execute("INSERT INTO schema_meta (version) VALUES (?)", (version,))
            else:
                version = int(row["version"])
                if version > SCHEMA_VERSION:
                    raise StorageError(
                        f"数据库 schema 版本 {version} 高于本插件支持的 {SCHEMA_VERSION}；"
                        "请升级插件，或为当前版本配置独立数据目录"
                    )
            while version < SCHEMA_VERSION:
                target = version + 1
                for statement in _MIGRATIONS.get(target, ()):
                    conn.execute(statement)
                conn.execute("UPDATE schema_meta SET version = ?", (target,))
                version = target
            self.schema_version = version
            return version

    def record_receipt(
        self,
        *,
        request_id: str,
        command_name: str,
        actor_id: str,
        status: str,
        created_at: str,
        fingerprint: str,
        result: dict[str, Any],
    ) -> tuple[dict[str, Any], bool]:
        """写入一条回执；返回 (行, 是否本次插入)。

        同一个 requestId 的第二次写入不覆盖既存事实：`INSERT OR IGNORE`
        之后读回原行，调用方据此区分 committed / replayed。
        """
        payload = json.dumps(result, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
        with self._transaction() as conn:
            cursor = conn.execute(
                "INSERT OR IGNORE INTO receipts"
                " (request_id, command_name, actor_id, status, created_at, fingerprint, result_json)"
                " VALUES (?, ?, ?, ?, ?, ?, ?)",
                (request_id, command_name, actor_id, status, created_at, fingerprint, payload),
            )
            inserted = cursor.rowcount == 1
        row = self.get_receipt(request_id)
        if row is None:
            raise StorageError(f"回执 {request_id!r} 写入后无法读回")
        return row, inserted

    def get_receipt(self, request_id: str) -> dict[str, Any] | None:
        """按 requestId 读回回执（含已解析的 result 与请求指纹）。"""
        row = self._connection.execute(
            "SELECT request_id, command_name, actor_id, status, created_at, fingerprint, result_json"
            " FROM receipts WHERE request_id = ?",
            (request_id,),
        ).fetchone()
        if row is None:
            return None
        return {
            "requestId": row["request_id"],
            "commandName": row["command_name"],
            "actorId": row["actor_id"],
            "status": row["status"],
            "createdAt": row["created_at"],
            "fingerprint": row["fingerprint"],
            "result": json.loads(row["result_json"]),
        }

    def count_receipts(self) -> int:
        """已提交的回执总数，供状态页显示。"""
        row = self._connection.execute("SELECT COUNT(*) AS total FROM receipts").fetchone()
        return int(row["total"])

    def close(self) -> None:
        """收尾：先落 WAL 再关闭连接。"""
        try:
            self._connection.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        except sqlite3.Error:
            pass
        self._connection.close()

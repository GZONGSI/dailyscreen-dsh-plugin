"""维护切换的一致性备份、自检与恢复。

切换运行版本前，旧 Core 在持锁状态下用 SQLite backup API 取一份一致副本，并把
导入原件一并复制；候选取得同一把锁后迁移、自检。自检只读业务库、只写维护记录，
不做原件清理、不启动行情或监控写入。只有 `resumed` 阶段被持久化之后，新业务与
后台写入才允许开始。

中断恢复的判据只有两条：维护记录里的持久阶段，以及「备份之后是否又产生了回执」。
`receipts` 相同说明冻结仍然有效、没有新的业务写入，才允许自动恢复匹配备份；否则
保留现场并让用户确认，绝不静默覆盖后来提交的数据。
"""

from __future__ import annotations

import hashlib
import json
import shutil
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from . import protocol, runtime_record
from .storage import DB_FILENAME

#: 随业务库一起保留的原件目录（行情缓存是可重建的派生数据，不进备份）。
ORIGINAL_DIRS = ("imports", "staging")

#: 备份完整性摘要在 manifest 里的字段名。
MANIFEST_FILE = "backup.json"


class MaintenanceError(RuntimeError):
    """维护动作失败；`code` 直接进入启动失败记录与面板。"""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def _stamp() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def record_failure(data_dir: Path, stage: str, code: str, message: str) -> None:
    """把迁移、自检或回退失败写进维护记录；阶段、备份位置和原因留给面板。

    记录写不进去时只丢这条诊断：原始失败仍由 `core-startup.json` 与 stderr 报告。
    """
    stamp = _utc_now()

    def mutate(record: dict[str, Any]) -> None:
        state = dict(runtime_record.maintenance_of(record) or {})
        state.update({
            "phase": "failed",
            "updatedAt": stamp,
            "failure": {"stage": stage, "code": code, "message": message, "at": stamp},
        })
        record["maintenance"] = state

    try:
        runtime_record.update_record(Path(data_dir), mutate)
    except OSError:
        pass


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _receipts(db_path: Path) -> int:
    connection = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
    try:
        row = connection.execute("SELECT COUNT(*) FROM receipts").fetchone()
    finally:
        connection.close()
    return int(row[0]) if row is not None else 0


def receipt_count(db_path: Path) -> int:
    """现有业务库的回执数；库不存在或读不到时为 0（调用方另有 schema 判断）。"""
    try:
        return _receipts(Path(db_path))
    except (OSError, sqlite3.Error):
        return 0


def schema_version(db_path: Path) -> int | None:
    try:
        connection = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
        try:
            row = connection.execute("SELECT version FROM schema_meta").fetchone()
        finally:
            connection.close()
    except (OSError, sqlite3.Error):
        return None
    if row is None:
        return None
    try:
        return int(row[0])
    except (TypeError, ValueError):
        return None


def copy_originals(data_dir: Path, backup_dir: Path) -> dict[str, Any]:
    """把导入原件从数据目录复制到备份目录；返回逐目录的文件数与字节数。"""
    report: dict[str, Any] = {}
    for name in ORIGINAL_DIRS:
        source = Path(data_dir) / name
        if not source.is_dir():
            continue
        target = backup_dir / name
        target.mkdir(parents=True, exist_ok=True)
        files = 0
        total = 0
        for entry in sorted(source.iterdir()):
            if not entry.is_file():
                continue
            destination = target / entry.name
            shutil.copy2(entry, destination)
            files += 1
            total += destination.stat().st_size
        report[name] = {"files": files, "bytes": total}
    return report


def create_backup(data_dir: Path, db_path: Path, *, label: str = "switch") -> dict[str, Any]:
    """取一份一致的数据库副本并复制导入原件；返回可持久化的备份描述。

    用独立的只读连接调用 SQLite backup API 复制已提交快照，不直接复制文件，因此
    WAL 与并发读取不会产生撕裂副本。调用方必须先冻结写入并等待已受理工作结算。
    """
    data_dir = Path(data_dir)
    db_path = Path(db_path)
    backup_dir = data_dir / protocol.BACKUPS_DIR / f"{label}-{_stamp()}"
    backup_dir.mkdir(parents=True, exist_ok=False)
    copied_db = backup_dir / DB_FILENAME
    try:
        source = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
        try:
            destination = sqlite3.connect(str(copied_db))
            try:
                source.backup(destination)
            finally:
                destination.close()
        finally:
            source.close()
    except (OSError, sqlite3.Error) as error:
        raise MaintenanceError(
            protocol.ERR_MAINTENANCE_FAILED,
            f"无法复制数据库到备份目录：{error}",
        ) from error

    originals = copy_originals(data_dir, backup_dir)
    manifest = {
        "at": _utc_now(),
        "label": label,
        "dataDir": str(data_dir.resolve()),
        "dbPath": str(copied_db),
        "dbBytes": copied_db.stat().st_size,
        "dbSha256": _sha256(copied_db),
        "schemaVersion": schema_version(copied_db),
        "receipts": receipt_count(copied_db),
        "originals": originals,
    }
    (backup_dir / MANIFEST_FILE).write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    manifest["backupDir"] = str(backup_dir)
    return manifest


def read_manifest(backup_dir: Path | str) -> dict[str, Any] | None:
    """读取备份描述；缺失或损坏时为 None。"""
    try:
        raw = json.loads((Path(backup_dir) / MANIFEST_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return raw if isinstance(raw, dict) else None


def verify_no_new_writes(backup: dict[str, Any], db_path: Path) -> tuple[bool, str]:
    """备份之后是否出现新的业务写入。

    回执是业务事实的持久身份：同一份备份之后回执数不变，说明没有新的成功写入；
    数量增加说明冻结失效或另有写入者，此时不能自动恢复旧副本。
    """
    expected = backup.get("receipts")
    if not isinstance(expected, int):
        return False, "备份记录缺少回执数，无法证明冻结之后没有新增写入"
    current = receipt_count(db_path)
    if current != expected:
        return False, f"备份后有 {current - expected} 条新回执，不能自动覆盖当前数据"
    return True, "备份之后没有新的回执"


def restore_backup(data_dir: Path, backup_dir: Path, db_path: Path) -> dict[str, Any]:
    """把匹配备份恢复到数据目录；调用方必须已持有数据目录锁且没有活动 Core。

    数据库按文件覆盖，原件按备份内容覆盖同名文件。恢复前核对摘要，避免恢复一份
    写坏的备份；恢复动作幂等，重复执行得到同一份数据。
    """
    manifest = read_manifest(backup_dir)
    if manifest is None:
        raise MaintenanceError(protocol.ERR_MAINTENANCE_FAILED, "备份目录缺少可读的备份记录")
    source_db = Path(backup_dir) / DB_FILENAME
    if not source_db.is_file():
        raise MaintenanceError(protocol.ERR_MAINTENANCE_FAILED, "备份目录缺少数据库副本")
    expected_digest = manifest.get("dbSha256")
    if isinstance(expected_digest, str) and expected_digest != _sha256(source_db):
        raise MaintenanceError(protocol.ERR_MAINTENANCE_FAILED, "备份数据库的摘要与备份记录不一致")
    db_path = Path(db_path)
    for suffix in ("", "-wal", "-shm"):
        candidate = Path(str(db_path) + suffix)
        if candidate.exists():
            candidate.unlink()
    shutil.copy2(source_db, db_path)
    for name in ORIGINAL_DIRS:
        source = Path(backup_dir) / name
        if not source.is_dir():
            continue
        target = Path(data_dir) / name
        target.mkdir(parents=True, exist_ok=True)
        for entry in source.iterdir():
            if entry.is_file():
                shutil.copy2(entry, target / entry.name)
    return manifest


def self_check(data_dir: Path, version_dir: Path, *, expected_schema: int) -> dict[str, Any]:
    """切换候选的自检：只读业务库与运行文件，不启动业务写入。

    检查项都是用户在失败时能据此定位的结论：数据库完整、schema 到位、随包证券
    名单与模块入口存在、原件目录可读。任何写入（原件清理、行情、监控）都不在这里
    发生，因此自检期间不会改变备份所代表的数据。
    """
    data_dir = Path(data_dir)
    version_dir = Path(version_dir)
    db_path = data_dir / DB_FILENAME
    checks: list[dict[str, Any]] = []

    integrity = "missing"
    schema = None
    receipts = 0
    if db_path.is_file():
        try:
            connection = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
            try:
                row = connection.execute("PRAGMA integrity_check").fetchone()
                integrity = str(row[0]) if row is not None else "missing"
                version_row = connection.execute("SELECT version FROM schema_meta").fetchone()
                schema = int(version_row[0]) if version_row is not None else None
                receipts = int(connection.execute("SELECT COUNT(*) FROM receipts").fetchone()[0])
            finally:
                connection.close()
        except (OSError, sqlite3.Error) as error:
            checks.append({"name": "database", "ok": False, "detail": f"无法只读打开业务库：{error}"})
            integrity = "error"
    else:
        checks.append({"name": "database", "ok": False, "detail": f"业务库不存在：{db_path}"})

    if integrity != "error":
        checks.append({
            "name": "integrity",
            "ok": integrity == "ok",
            "detail": f"SQLite integrity_check={integrity}",
        })
        checks.append({
            "name": "schema",
            "ok": schema == expected_schema,
            "detail": f"schema {schema!r}，目标 {expected_schema}",
        })

    module_entry = version_dir / "python" / "src" / "dailyscreen_plugin" / "__main__.py"
    checks.append({
        "name": "module",
        "ok": module_entry.is_file(),
        "detail": f"运行版本模块入口 {module_entry}",
    })
    snapshot = version_dir / "resources" / "securities.json"
    checks.append({
        "name": "securities",
        "ok": snapshot.is_file() and snapshot.stat().st_size > 0,
        "detail": f"证券名单快照 {snapshot}",
    })
    originals = data_dir / "imports"
    readable = True
    try:
        if originals.is_dir():
            list(originals.iterdir())
    except OSError as error:
        readable = False
        checks.append({"name": "originals", "ok": False, "detail": f"原件目录不可读：{error}"})
    if readable:
        checks.append({"name": "originals", "ok": True, "detail": f"原件目录 {originals}"})

    return {
        "ok": all(check["ok"] for check in checks),
        "checks": checks,
        "schemaVersion": schema,
        "receipts": receipts,
        "at": _utc_now(),
    }

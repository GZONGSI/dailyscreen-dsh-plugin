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
import os
import secrets
import shutil
import sqlite3
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from . import protocol, runtime_record
from .storage import DB_FILENAME, Storage

#: 随业务库一起保留的原件目录（行情缓存是可重建的派生数据，不进备份）。
ORIGINAL_DIRS = ("imports", "staging")

#: 备份完整性摘要在 manifest 里的字段名。
MANIFEST_FILE = "backup.json"

#: 恢复动作在维护记录里的字段名；中断后按阶段续跑，不重新删当前库。
RESTORE_FIELD = "restore"

#: 数据库文件旁的临时/旧文件后缀；恢复成功后清理，失败时用于回滚。
RESTORE_STAGES = ("prepared", "renamed", "installed")

MISSING_MANIFEST_MESSAGE = "备份目录缺少可读的备份记录"


class MaintenanceError(RuntimeError):
    """维护动作失败；`code` 直接进入启动失败记录与面板。"""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def _stamp() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def record_failure(
    data_dir: Path, stage: str, code: str, message: str, *, keep_phase: bool = False
) -> None:
    """把迁移、自检或回退失败写进维护记录；阶段、备份位置和原因留给面板。

    记录写不进去时只丢这条诊断：原始失败仍由 `core-startup.json` 与 stderr 报告。
    """
    stamp = _utc_now()

    def mutate(record: dict[str, Any]) -> None:
        state = dict(runtime_record.maintenance_of(record) or {})
        state.update({
            "updatedAt": stamp,
            "failure": {"stage": stage, "code": code, "message": message, "at": stamp},
        })
        if not keep_phase:
            state["phase"] = "failed"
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


def _readonly_uri(db_path: Path) -> str:
    """SQLite 只读 URI；用 as_uri 转义目录里的空格、`#`、`%` 等字符。"""
    return f"{Path(db_path).expanduser().resolve().as_uri()}?mode=ro"


def _receipts(db_path: Path) -> int:
    connection = sqlite3.connect(_readonly_uri(db_path), uri=True)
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
        connection = sqlite3.connect(_readonly_uri(db_path), uri=True)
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


def copy_originals(
    data_dir: Path, backup_dir: Path
) -> tuple[dict[str, Any], dict[str, dict[str, str]]]:
    """复制原件和受理前暂存，记录文件数、字节数及已复制内容的摘要。"""
    report: dict[str, Any] = {}
    digests: dict[str, dict[str, str]] = {}
    for name in ORIGINAL_DIRS:
        source = Path(data_dir) / name
        if not source.is_dir():
            continue
        target = backup_dir / name
        target.mkdir(parents=True, exist_ok=True)
        files = 0
        total = 0
        digests[name] = {}
        for entry in sorted(source.iterdir()):
            if not entry.is_file():
                continue
            destination = target / entry.name
            shutil.copy2(entry, destination)
            files += 1
            total += destination.stat().st_size
            digests[name][entry.name] = _sha256(destination)
        report[name] = {"files": files, "bytes": total}
    return report, digests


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
        source = sqlite3.connect(_readonly_uri(db_path), uri=True)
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

    try:
        originals, original_digests = copy_originals(data_dir, backup_dir)
        _verify_import_archives(copied_db, original_digests.get("imports", {}))
    except (OSError, sqlite3.Error) as error:
        raise MaintenanceError(protocol.ERR_MAINTENANCE_FAILED, f"无法验证备份中的导入原件：{error}") from error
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
        "originalDigests": original_digests,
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


def snapshot_digest(db_path: Path) -> str | None:
    """当前业务库的一致快照摘要；库不存在或读不到时返回 None。

    只看回执数会漏掉协作连接登记、后台投影等非回执写入，也会把「库已经读不到」
    误当成零条回执。这里用 SQLite backup API 取一份只读快照并计算摘要：快照与
    备份文件逐字节一致，才说明两次备份之间没有任何已提交变化。
    """
    db_path = Path(db_path)
    if not db_path.is_file():
        return None
    handle, temporary = tempfile.mkstemp(prefix="dailyscreen-verify-", suffix=".sqlite3", dir=str(db_path.parent))
    os.close(handle)
    try:
        source = sqlite3.connect(_readonly_uri(db_path), uri=True)
        try:
            destination = sqlite3.connect(temporary)
            try:
                source.backup(destination)
            finally:
                destination.close()
        finally:
            source.close()
        return _sha256(Path(temporary))
    except (OSError, sqlite3.Error):
        return None
    finally:
        try:
            Path(temporary).unlink(missing_ok=True)
        except OSError:
            pass


def verify_interrupted_migration(
    db_path: Path, backup_dir: Path, backup_digest: str
) -> str | None:
    """Rebuild the expected frozen snapshot when migration committed before its checkpoint."""
    source = backup_dir / DB_FILENAME
    try:
        if _sha256(source) != backup_digest:
            return None
        with tempfile.TemporaryDirectory(prefix="dailyscreen-migration-", dir=db_path.parent) as root:
            replay = Path(root) / DB_FILENAME
            shutil.copy2(source, replay)
            storage = Storage(replay)
            try:
                storage.migrate()
            finally:
                storage.close()
            expected = snapshot_digest(replay)
            actual = snapshot_digest(db_path)
            return actual if actual is not None and actual == expected else None
    except (OSError, RuntimeError, sqlite3.Error):
        return None


def verify_no_new_writes(
    backup: dict[str, Any], db_path: Path, *, migrated_digest: str | None = None
) -> tuple[bool, str]:
    """备份之后是否出现新的数据库写入。

    以备份清单里的数据库摘要为准：重新取一份当前库快照，内容逐字节一致才允许
    自动覆盖。回执数只用于补充说明，不能单独作为判据——协作连接登记、行情缓存
    投影等写入不产生回执；当前库读不到时也必须拒绝，而不是当成零条回执放行。
    """
    expected = backup.get("dbSha256")
    if not isinstance(expected, str) or expected == "":
        return False, "备份记录缺少数据库摘要，无法证明冻结之后没有新增写入"
    current = snapshot_digest(Path(db_path))
    if current is None:
        return False, "当前业务库无法读取或不存在，无法证明没有新增写入，不能自动覆盖"
    if current != expected and current != migrated_digest:
        expected_receipts = backup.get("receipts")
        current_receipts = receipt_count(Path(db_path))
        detail = (
            f"备份后回执 {expected_receipts!r} → {current_receipts} 条"
            if isinstance(expected_receipts, int)
            else "回执数不可读"
        )
        return False, f"备份之后数据库内容已变化（{detail}），不能自动覆盖当前数据"
    return True, "当前库与已确认的冻结快照一致"


def _restore_state(data_dir: Path) -> dict[str, Any] | None:
    record = runtime_record.read_record(Path(data_dir))
    state = runtime_record.maintenance_of(record) or {}
    restore = state.get(RESTORE_FIELD)
    return restore if isinstance(restore, dict) else None


def restore_in_progress(data_dir: Path) -> dict[str, Any] | None:
    """读取未完成的恢复动作；启动恢复据此从同一份备份续跑。"""
    return _restore_state(Path(data_dir))


def _set_restore_state(data_dir: Path, restore: dict[str, Any] | None) -> None:
    def mutate(record: dict[str, Any]) -> None:
        state = dict(runtime_record.maintenance_of(record) or {})
        if restore is None:
            state.pop(RESTORE_FIELD, None)
        else:
            state.setdefault("phase", "failed")
            state[RESTORE_FIELD] = restore
        state["updatedAt"] = _utc_now()
        record["maintenance"] = state

    runtime_record.update_record(Path(data_dir), mutate)


def _restore_temp(db_path: Path, token: str) -> Path:
    return db_path.with_name(f"{db_path.name}.restore-{token}.tmp")


def _previous_paths(db_path: Path, token: str) -> dict[str, str]:
    return {suffix or "db": str(db_path.with_name(f"{db_path.name}{suffix}.pre-restore-{token}")) for suffix in ("", "-wal", "-shm")}


def _remove_files(paths: dict[str, str] | None) -> None:
    for value in (paths or {}).values():
        try:
            Path(value).unlink(missing_ok=True)
        except OSError:
            pass


def _verify_import_archives(db: Path, digests: dict[str, str]) -> None:
    # 只核验已完成的备份快照，避免只读连接重建或修改 WAL/SHM。
    wal = db.with_name(db.name + "-wal")
    if wal.exists() and wal.stat().st_size:
        raise OSError("备份仍有未结算的 WAL")
    connection = sqlite3.connect(_readonly_uri(db) + "&immutable=1", uri=True)
    try:
        columns = {row[1] for row in connection.execute("PRAGMA table_info(import_sources)")}
        if {"archive_name", "content_digest"}.issubset(columns):
            for name, expected in connection.execute("SELECT archive_name, content_digest FROM import_sources"):
                if digests.get(name) != expected:
                    raise OSError(f"数据库引用的原件 {name} 缺失或摘要不符")
    finally:
        connection.close()


def _verified_originals(backup_dir: Path, manifest: dict[str, Any]) -> dict[str, dict[str, str]]:
    stats = manifest.get("originals")
    if not isinstance(stats, dict):
        raise OSError("备份缺少原件清单")
    digests: dict[str, dict[str, str]] = {}
    for name in ORIGINAL_DIRS:
        source = Path(backup_dir) / name
        if name not in stats:
            if source.exists():
                raise OSError(f"备份原件目录 {name} 未登记在清单中")
            continue
        expected = stats[name]
        entries = [entry for entry in source.iterdir() if entry.is_file()]
        if not isinstance(expected, dict) or (
            len(entries) != expected.get("files")
            or sum(entry.stat().st_size for entry in entries) != expected.get("bytes")
        ):
            raise OSError(f"备份原件目录 {name} 的文件数或大小与清单不符")
        digests[name] = {entry.name: _sha256(entry) for entry in entries}
    # Older backups already carry totals. New backups also verify each file's content.
    if "originalDigests" in manifest and manifest["originalDigests"] != digests:
        raise OSError("备份原件的文件名或摘要与清单不符")
    _verify_import_archives(backup_dir / DB_FILENAME, digests.get("imports", {}))
    return digests


def _copy_originals(
    data_dir: Path, backup_dir: Path, digests: dict[str, dict[str, str]]
) -> None:
    for name, entries in digests.items():
        source = backup_dir / name
        target = Path(data_dir) / name
        target.mkdir(parents=True, exist_ok=True)
        for filename, digest in entries.items():
            temporary = target / f".{filename}.restore-{secrets.token_hex(4)}"
            try:
                shutil.copy2(source / filename, temporary)
                if _sha256(temporary) != digest:
                    raise OSError(f"复制期间备份原件 {name}/{filename} 已变化")
                os.replace(temporary, target / filename)
            finally:
                temporary.unlink(missing_ok=True)


def _rollback_restore(db_path: Path, previous: dict[str, str], temp: Path) -> None:
    """把已移走的当前库文件放回原位；恢复失败时优先保住现有数据。"""
    installed = Path(previous.get("db", "")) if previous.get("db") else None
    # 数据库可能已经被备份副本替换，用保留文件原子覆盖。
    try:
        if installed is not None and installed.is_file():
            os.replace(installed, db_path)
        for suffix in ("-wal", "-shm"):
            old = Path(previous.get(suffix, "")) if previous.get(suffix) else None
            target = Path(str(db_path) + suffix)
            if old is not None and old.is_file():
                os.replace(old, target)
    except OSError:
        # 回滚本身失败时保留剩余文件与恢复标记，下一次启动继续处理。
        raise
    if temp != Path(""):
        temp.unlink(missing_ok=True)


def _rollback_renamed_restore(
    data_dir: Path,
    db_path: Path,
    existing: dict[str, Any] | None,
    *,
    reason: str,
) -> bool:
    """备份不可用时把 stage=renamed 的当前库放回；返回是否做过回滚。"""
    if existing is None or existing.get("stage") not in ("prepared", "renamed"):
        return False
    try:
        _restore_originals_after_failure(data_dir, db_path, existing)
    except OSError as error:
        raise MaintenanceError(
            protocol.ERR_MAINTENANCE_FAILED,
            f"{reason}，且无法把当前数据库放回：{error}",
        ) from error
    return True


def _restore_originals_after_failure(
    data_dir: Path, db_path: Path, restore: dict[str, Any],
) -> None:
    if restore.get("stage") != "rolling-back":
        _set_restore_state(data_dir, {**restore, "stage": "rolling-back", "at": _utc_now()})
    _rollback_restore(db_path, dict(restore["previous"]), Path(restore["temp"]))
    _set_restore_state(data_dir, None)


def restore_backup(data_dir: Path, backup_dir: Path, db_path: Path) -> dict[str, Any]:
    """把匹配备份恢复到数据目录；调用方必须已持有数据目录锁且没有活动 Core。

    恢复先写同目录临时副本并核对摘要，再原子替换当前库；复制失败不会先删当前库。
    替换前把当前库、WAL 与 SHM 改名保留，替换失败可回滚。阶段写入维护记录，
    恢复复制本身中断后下一次启动仍能从同一份完好备份续跑。
    """
    data_dir = Path(data_dir)
    backup_dir = Path(backup_dir)
    db_path = Path(db_path)
    existing = _restore_state(data_dir)
    if existing is not None and existing.get("stage") == "rolling-back":
        _restore_originals_after_failure(data_dir, db_path, existing)
        raise MaintenanceError(
            protocol.ERR_MAINTENANCE_FAILED, "已把原数据库放回，请重试核对当前库与备份"
        )
    manifest = read_manifest(backup_dir)
    if manifest is None:
        _rollback_renamed_restore(
            data_dir, db_path, existing, reason="备份记录不可读"
        )
        raise MaintenanceError(protocol.ERR_MAINTENANCE_FAILED, MISSING_MANIFEST_MESSAGE)
    source_db = backup_dir / DB_FILENAME
    if not source_db.is_file():
        _rollback_renamed_restore(
            data_dir, db_path, existing, reason="备份数据库缺失"
        )
        raise MaintenanceError(protocol.ERR_MAINTENANCE_FAILED, "备份目录缺少数据库副本")
    expected_digest = manifest.get("dbSha256")
    if not isinstance(expected_digest, str) or expected_digest != _sha256(source_db):
        _rollback_renamed_restore(
            data_dir, db_path, existing, reason="备份数据库摘要不一致"
        )
        raise MaintenanceError(protocol.ERR_MAINTENANCE_FAILED, "备份数据库的摘要与备份记录不一致")

    if existing is not None and existing.get("backupDir") not in (None, str(backup_dir)):
        raise MaintenanceError(
            protocol.ERR_MAINTENANCE_FAILED,
            f"已有一份未完成的恢复指向 {existing.get('backupDir')!r}，不能改用另一份备份",
        )
    try:
        original_digests = _verified_originals(backup_dir, manifest)
    except (OSError, sqlite3.Error) as error:
        _rollback_renamed_restore(data_dir, db_path, existing, reason=str(error))
        raise MaintenanceError(protocol.ERR_MAINTENANCE_FAILED, str(error)) from error
    stage = existing.get("stage") if existing is not None else None
    token = str(existing.get("token")) if existing is not None and existing.get("token") else secrets.token_hex(8)
    temp = Path(existing.get("temp", "")) if existing is not None and existing.get("temp") else _restore_temp(db_path, token)
    previous = dict(existing.get("previous") or {}) if existing is not None else {}
    if not previous:
        previous = _previous_paths(db_path, token)

    if stage == "installed":
        current = snapshot_digest(db_path)
        if current != expected_digest:
            # 已经替换过的数据库又被外部改动/删除：不能把它当成“复制未完成”再覆盖，
            # 否则会把保留的原始库文件也冲掉。清掉恢复标记避免每次启动重复尝试；
            # 保留当前库与 `.pre-restore-*` 文件，并给出人工处理的下一步。
            previous_db = (existing or {}).get("previous", {}).get("db")
            _set_restore_state(data_dir, None)
            raise MaintenanceError(
                protocol.ERR_MAINTENANCE_FAILED,
                "已恢复的数据库与备份摘要不一致；已保留当前库"
                + (f"与原始副本 {previous_db}" if isinstance(previous_db, str) and previous_db else "")
                + "，请人工确认采用哪一份后再启动",
            )

    # 阶段一：准备一份经过摘要核对的本目录临时副本；复制失败不动当前库。
    if stage not in ("renamed", "installed"):
        if stage == "prepared" and temp.is_file() and _sha256(temp) == expected_digest:
            pass
        else:
            try:
                temp.unlink(missing_ok=True)
                shutil.copy2(source_db, temp)
                with temp.open("rb+") as stream:
                    os.fsync(stream.fileno())
            except OSError as error:
                temp.unlink(missing_ok=True)
                _set_restore_state(data_dir, None)
                raise MaintenanceError(
                    protocol.ERR_MAINTENANCE_FAILED,
                    f"无法复制备份数据库到临时文件：{error}",
                ) from error
            if _sha256(temp) != expected_digest:
                temp.unlink(missing_ok=True)
                _set_restore_state(data_dir, None)
                raise MaintenanceError(protocol.ERR_MAINTENANCE_FAILED, "临时数据库摘要与备份记录不一致")
            _set_restore_state(data_dir, {
                "backupDir": str(backup_dir),
                "stage": "prepared",
                "token": token,
                "temp": str(temp),
                "previous": previous,
                "at": _utc_now(),
            })
            stage = "prepared"

    # 阶段二：把当前库、WAL、SHM 移到保留名；移动失败就回滚已移走的文件。
    if stage == "prepared":
        try:
            for suffix in ("", "-wal", "-shm"):
                key = suffix or "db"
                candidate = Path(str(db_path) + suffix)
                target = Path(previous[key])
                if candidate.exists():
                    if target.exists():
                        raise OSError(f"当前文件与保留文件同时存在：{candidate}")
                    os.replace(candidate, target)
            _set_restore_state(data_dir, {
                "backupDir": str(backup_dir),
                "stage": "renamed",
                "token": token,
                "temp": str(temp),
                "previous": previous,
                "at": _utc_now(),
            })
            stage = "renamed"
        except OSError as error:
            try:
                restore = _restore_state(data_dir)
                if restore is not None:
                    _restore_originals_after_failure(data_dir, db_path, restore)
            except OSError:
                # Preserve the journal and any remaining original files for retry.
                pass
            raise MaintenanceError(
                protocol.ERR_MAINTENANCE_FAILED,
                f"无法移开当前数据库，恢复未执行：{error}",
            ) from error

    # 阶段三：安装备份副本；失败时把当前库文件放回原位。
    if stage == "renamed":
        try:
            if temp.is_file():
                if _sha256(temp) != expected_digest:
                    raise OSError("临时数据库副本摘要与备份记录不一致")
                os.replace(temp, db_path)
            elif not db_path.is_file() or _sha256(db_path) != expected_digest:
                raise OSError("临时数据库副本已不存在，当前库也和备份不一致")
            _set_restore_state(data_dir, {
                "backupDir": str(backup_dir),
                "stage": "installed",
                "token": token,
                "temp": str(temp),
                "previous": previous,
                "at": _utc_now(),
            })
            stage = "installed"
        except OSError as error:
            try:
                restore = _restore_state(data_dir)
                if restore is not None:
                    _restore_originals_after_failure(data_dir, db_path, restore)
            except OSError:
                # 回滚也失败：保留恢复标记与旧文件，下一次启动继续尝试。
                pass
            raise MaintenanceError(
                protocol.ERR_MAINTENANCE_FAILED,
                f"无法安装备份数据库，当前数据已保留：{error}",
            ) from error

    # 阶段四：复制原件并清理保留文件。原件复制失败时保留标记，下次续跑。
    try:
        _copy_originals(data_dir, backup_dir, original_digests)
    except OSError as error:
        _set_restore_state(data_dir, {
            "backupDir": str(backup_dir),
            "stage": "installed",
            "token": token,
            "temp": str(temp),
            "previous": previous,
            "at": _utc_now(),
        })
        raise MaintenanceError(
            protocol.ERR_MAINTENANCE_FAILED,
            f"数据库已恢复，但导入原件复制未完成：{error}；请稍后重试恢复",
        ) from error
    _remove_files(previous)
    _set_restore_state(data_dir, None)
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
            connection = sqlite3.connect(_readonly_uri(db_path), uri=True)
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

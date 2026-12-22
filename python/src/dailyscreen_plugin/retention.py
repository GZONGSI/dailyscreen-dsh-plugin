"""成功切换后，轮换本数据目录生成的自动备份和已登记 Core。"""

from __future__ import annotations

import json
import re
import shutil
import stat
import sys
from pathlib import Path

from . import maintenance, protocol, runtime_record
from .storage import DB_FILENAME


def _managed_dir(root: Path, folder: Path) -> bool:
    # 只接受数据目录下两级普通目录，排除符号链接和 Windows 联接点。
    if folder.parent.parent != root or folder.resolve() != folder:
        return False
    for part in (folder.parent, folder):
        info = part.lstat()
        if not stat.S_ISDIR(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            return False
    return True


def _old_backups(root: Path, state: dict) -> list[Path]:
    backups = []
    for folder in sorted((root / protocol.BACKUPS_DIR).glob("switch-*"), reverse=True):
        if not re.fullmatch(r"switch-\d{8}T\d{12}Z", folder.name) or not _managed_dir(root, folder):
            continue
        meta = maintenance.read_manifest(folder)
        db = folder / DB_FILENAME
        if (
            meta and meta.get("label") == "switch" and meta.get("dataDir") == str(root)
            and meta.get("dbPath") == str(db) and db.is_file() and db.stat().st_size == meta.get("dbBytes")
        ):
            backups.append(folder)
    return [p for p in backups[3:] if str(p) != state.get("backupDir")]


def _old_versions(root: Path, record: dict, state: dict) -> list[Path]:
    current = record["current"]
    source = (state.get("source") or {}).get("version")
    candidates = []
    for key, entry in record["versions"].items():
        if key == current["version"] or not re.fullmatch(r"[0-9A-Za-z][0-9A-Za-z._-]*", key):
            continue
        folder = root / protocol.VERSIONS_DIR / key
        prepared = entry.get("preparedAt")
        if (
            entry.get("dir") != str(folder) or entry.get("version") != key or not entry.get("ready")
            or not prepared or prepared >= current["preparedAt"] or not folder.is_dir()
            or not _managed_dir(root, folder)
        ):
            continue
        try:
            meta = json.loads((folder / "version.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(meta, dict) and meta.get("version") == key and meta.get("ready") is True:
            candidates.append((key == source, prepared, folder))
    # 实际交班来源优先于只准备过的候选。切换期间新登记的版本留到下一轮。
    return [folder for _, _, folder in sorted(candidates, reverse=True)[2:]]


def cleanup_plan(root: Path, record: dict) -> list[Path]:
    state = runtime_record.maintenance_of(record) or {}
    current = runtime_record.current_of(record) or {}
    if (
        state.get("phase") != "resumed" or not current.get("preparedAt")
        or (state.get("resumeBoundary") or {}).get("version") != current.get("version")
        or current.get("dir") != str(root / protocol.VERSIONS_DIR / current["version"])
    ):
        return []
    return _old_backups(root, state) + _old_versions(root, record, state)


def cleanup_after_switch(data_dir: Path) -> None:
    """与宿主准备候选共用运行记录锁。清理失败不影响已恢复的业务。"""
    root = data_dir.resolve()

    def prune(record: dict) -> None:
        for folder in cleanup_plan(root, record):
            try:
                shutil.rmtree(folder)
            except OSError as error:
                print(f"[dailyscreen-core] 未能清理 {folder}，{error}", file=sys.stderr)
                continue
            if folder.parent.name == protocol.VERSIONS_DIR:
                del record["versions"][folder.name]

    try:
        runtime_record.update_record(root, prune)
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as error:
        print(f"[dailyscreen-core] 跳过历史清理，{error}", file=sys.stderr)

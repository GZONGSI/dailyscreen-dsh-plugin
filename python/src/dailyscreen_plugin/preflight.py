"""启动自检：把"为什么还不能跑"变成具体、可核对的原因。

宿主在拉起 worker 之前会先跑 `python -m dailyscreen_plugin --check`，
把结论原样显示在准备页面，所以这里的每条 reason 都必须是给用户看的句子。
"""

from __future__ import annotations

import sqlite3
import sys
import tempfile
from pathlib import Path
from typing import Any

from . import protocol
from .securities import DEFAULT_SNAPSHOT, SecurityCatalog, SnapshotError
from .storage import DB_FILENAME

#: 与 pyproject.toml 的 requires-python 保持一致。
MIN_PYTHON = (3, 11)


def collect_environment(data_dir: Path) -> dict[str, Any]:
    """检查解释器、数据目录与 SQLite，返回可直接序列化为 JSON 的结论。"""
    reasons: list[str] = []
    if sys.version_info < MIN_PYTHON:
        wanted = ".".join(str(part) for part in MIN_PYTHON)
        reasons.append(f"Python 版本 {sys.version.split()[0]} 低于要求的 {wanted}")

    writable = True
    try:
        data_dir.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=data_dir, prefix=".dailyscreen-write-probe-") as probe:
            probe.write(b"ok")
    except OSError as error:
        writable = False
        reasons.append(f"数据目录不可写：{error}")

    sqlite_ok = True
    db_path = data_dir / DB_FILENAME
    try:
        # 在数据目录里开一个一次性库，等于在真实盘位上验证 WAL 是否可用。
        with tempfile.TemporaryDirectory(dir=str(data_dir) if writable else None) as tmp:
            connection = sqlite3.connect(str(Path(tmp) / "probe.sqlite3"))
            connection.execute("PRAGMA journal_mode=WAL")
            connection.close()
        if db_path.exists():
            existing = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
            existing.execute("SELECT COUNT(*) FROM sqlite_master").fetchone()
            existing.close()
    except (sqlite3.Error, OSError) as error:
        sqlite_ok = False
        reasons.append(f"SQLite 不可用：{error}")

    # 证券名单是随包分发的只读参考数据：缺了导入就无法识别证券，属于准备未完成。
    securities_count = 0
    securities_ok = True
    try:
        securities_count = len(SecurityCatalog.load())
    except SnapshotError as error:
        securities_ok = False
        reasons.append(f"{error}；请重新安装完整插件包")
    except OSError as error:
        securities_ok = False
        reasons.append(f"证券名单快照无法读取：{error}")

    return {
        "ok": not reasons,
        "reasons": reasons,
        "python": sys.version.split()[0],
        "executable": sys.executable,
        "implementation": sys.implementation.name,
        "sqlite": sqlite3.sqlite_version,
        "protocol": protocol.PROTOCOL_VERSION,
        "protocols": list(protocol.SUPPORTED_PROTOCOLS),
        "capabilities": list(protocol.CAPABILITIES),
        "dataDir": str(data_dir),
        "dbPath": str(db_path),
        "dbExists": db_path.exists(),
        "writable": writable,
        "sqliteOk": sqlite_ok,
        "securities": securities_count,
        "securitiesOk": securities_ok,
        "securitiesPath": str(DEFAULT_SNAPSHOT),
    }

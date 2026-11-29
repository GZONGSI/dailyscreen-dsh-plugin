"""数据目录的运行记录：当前运行版本、已准备版本、目录级共享配置与维护阶段。

一个数据目录只有一个活动 Core，两端宿主读同一份记录：日常连接、断线重连和
冷启动都遵循这里的 `current` 版本与解释器，而不是各自插件包的版本。维护切换
先在 `maintenance` 里留下冻结、备份、交班、迁移与恢复接单边界，中断后据此决定
继续迁移还是回到原版本；阶段和备份位置也可从状态接口读回。

文件由宿主（准备候选版本、登记目录配置主张）与 Core（切换成功后确认当前版本、
维护阶段）共同读写。写入一律先写临时文件再原子替换；读取对缺失字段、旧版本和
半写文件保持宽容，让调用方回到「没有记录」而不是把宿主拖进异常。
"""

from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from . import protocol

#: 记录格式版本；字段只增不减，旧字段保留供回退读取。
RECORD_SCHEMA = 1


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def runtime_path(data_dir: Path | str) -> Path:
    return Path(data_dir) / protocol.RUNTIME_FILE


def _default_record(data_dir: Path | str) -> dict[str, Any]:
    return {
        "schema": RECORD_SCHEMA,
        "dataDir": str(Path(data_dir).expanduser().resolve()),
        "current": None,
        "versions": {},
        "shared": {
            "marketAuto": None,
            "confirmed": False,
            "autoConfirmed": False,
            "claims": {},
        },
        "maintenance": None,
        "updatedAt": utc_now(),
    }


def _text(value: Any) -> str | None:
    return value if isinstance(value, str) and value.strip() != "" else None


def _dict(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def normalize(raw: Any, data_dir: Path | str) -> dict[str, Any]:
    """把磁盘上的任意形状收敛成可安全读写的记录；缺失项用默认值补齐。"""
    record = _default_record(data_dir)
    if not isinstance(raw, dict):
        return record
    if isinstance(raw.get("schema"), int):
        record["schema"] = raw["schema"]
    if _text(raw.get("updatedAt")) is not None:
        record["updatedAt"] = raw["updatedAt"]
    current = raw.get("current")
    if isinstance(current, dict) and _text(current.get("version")) is not None:
        record["current"] = current
    versions = raw.get("versions")
    if isinstance(versions, dict):
        record["versions"] = {
            key: value for key, value in versions.items()
            if isinstance(key, str) and key != "" and isinstance(value, dict)
        }
    shared_raw = raw.get("shared")
    if isinstance(shared_raw, dict):
        shared = record["shared"]
        market_auto = shared_raw.get("marketAuto")
        if isinstance(market_auto, bool):
            shared["marketAuto"] = market_auto
        shared["confirmed"] = shared_raw.get("confirmed") is True
        if shared_raw.get("autoConfirmed") is True:
            shared["autoConfirmed"] = True
        if _text(shared_raw.get("confirmedBy")) is not None:
            shared["confirmedBy"] = shared_raw["confirmedBy"]
        claims = shared_raw.get("claims")
        if isinstance(claims, dict):
            shared["claims"] = {
                key: value for key, value in claims.items()
                if isinstance(key, str) and key != "" and isinstance(value, dict)
            }
    maintenance = raw.get("maintenance")
    if isinstance(maintenance, dict) and _text(maintenance.get("phase")) is not None:
        record["maintenance"] = maintenance
    return record


def read_record(data_dir: Path | str) -> dict[str, Any]:
    """读取运行记录；缺失或损坏时返回空记录（不抛错）。"""
    try:
        raw = json.loads(runtime_path(data_dir).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return _default_record(data_dir)
    return normalize(raw, data_dir)


def write_record(data_dir: Path | str, record: dict[str, Any]) -> None:
    """原子写回运行记录；目录不可写时抛 OSError，由调用方决定如何报告。"""
    record = dict(record)
    record["schema"] = RECORD_SCHEMA
    record["dataDir"] = str(Path(data_dir).expanduser().resolve())
    record["updatedAt"] = utc_now()
    target = runtime_path(data_dir)
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_name(f"{target.name}.{os.getpid()}.tmp")
    temporary.write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(temporary, target)


def update_record(
    data_dir: Path | str,
    mutate: Callable[[dict[str, Any]], None],
) -> dict[str, Any]:
    """读—改—原子写回；`mutate` 就地修改记录。"""
    record = read_record(data_dir)
    mutate(record)
    write_record(data_dir, record)
    return record


# --- 版本条目 ---------------------------------------------------------------


def current_of(record: dict[str, Any]) -> dict[str, Any] | None:
    current = record.get("current")
    return current if isinstance(current, dict) else None


def current_version(record: dict[str, Any]) -> str | None:
    current = current_of(record)
    return _text(current.get("version")) if current is not None else None


def maintenance_of(record: dict[str, Any]) -> dict[str, Any] | None:
    maintenance = record.get("maintenance")
    return maintenance if isinstance(maintenance, dict) else None


def maintenance_phase(record: dict[str, Any]) -> str | None:
    maintenance = maintenance_of(record)
    return _text(maintenance.get("phase")) if maintenance is not None else None


def shared_market_auto(record: dict[str, Any]) -> bool | None:
    shared = record.get("shared")
    if not isinstance(shared, dict) or shared.get("confirmed") is not True:
        return None
    value = shared.get("marketAuto")
    return value if isinstance(value, bool) else None

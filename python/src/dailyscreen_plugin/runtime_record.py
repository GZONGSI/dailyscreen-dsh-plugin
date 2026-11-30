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

import errno
import json
import os
import secrets
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterator

from . import protocol

#: 记录格式版本；字段只增不减，旧字段保留供回退读取。
RECORD_SCHEMA = 1

#: 跨进程锁目录名；与宿主 `src/host/run-versions.ts` 保持一致。
LOCK_DIR = "core-runtime.lock"
LOCK_OWNER = "owner-"
LOCK_TIMEOUT_SECONDS = 1.5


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


def _process_alive(pid: Any) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    if os.name == "nt":
        # CPython implements positive-PID os.kill(pid, 0) with TerminateProcess on Windows.
        import _winapi

        try:
            handle = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, pid)
        except OSError as error:
            return error.winerror != 87  # ERROR_INVALID_PARAMETER: this PID does not exist
        try:
            return _winapi.WaitForSingleObject(handle, 0) == _winapi.WAIT_TIMEOUT
        finally:
            _winapi.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def _remove_empty_lock(lock_dir: Path) -> None:
    try:
        lock_dir.rmdir()
    except OSError:
        # A contender may already have published its non-empty directory.
        pass


def _reap_dead_owner(lock_dir: Path) -> None:
    try:
        owners = list(lock_dir.iterdir())
        for owner in owners:
            if owner.name.startswith(LOCK_OWNER):
                pid = int(owner.name.removeprefix(LOCK_OWNER).split("-", 1)[0])
                if not _process_alive(pid):
                    owner.unlink(missing_ok=True)
    except (OSError, ValueError):
        return
    _remove_empty_lock(lock_dir)


@contextmanager
def runtime_lock(data_dir: Path | str) -> Iterator[None]:
    """取得运行记录的跨进程锁；锁内读取最新记录再写回。

    只做原子替换只能保证文件不撕裂，不能防止宿主与 Core 各拿旧快照互相覆盖。
    原子发布已含唯一拥有者文件的目录。只删除失效进程自己的文件，随后尝试删除
    空目录，多个清理者不会误移走后来者的锁。
    """
    lock_dir = Path(data_dir) / LOCK_DIR
    lock_dir.parent.mkdir(parents=True, exist_ok=True)
    token = f"{os.getpid()}-{secrets.token_hex(8)}"
    owner_name = f"{LOCK_OWNER}{token}"
    staged = lock_dir.with_name(f"{lock_dir.name}.pending-{token}")
    staged.mkdir()
    published = False
    try:
        (staged / owner_name).touch()
        deadline = time.monotonic() + LOCK_TIMEOUT_SECONDS
        while True:
            try:
                staged.rename(lock_dir)
                published = True
                break
            except OSError as error:
                if not isinstance(error, FileExistsError) and not lock_dir.is_dir():
                    if error.errno not in (errno.EACCES, errno.ENOTEMPTY, errno.EPERM):
                        raise
                _reap_dead_owner(lock_dir)
                if time.monotonic() >= deadline:
                    raise OSError(
                        f"运行记录正被另一个进程修改（{lock_dir}），本次未写入；请稍后重试"
                    ) from error
                time.sleep(0.02)
        yield
    finally:
        owned = lock_dir if published else staged
        (owned / owner_name).unlink(missing_ok=True)
        _remove_empty_lock(owned)


def _write_record_unlocked(data_dir: Path | str, record: dict[str, Any]) -> None:
    record = dict(record)
    record["schema"] = RECORD_SCHEMA
    record["dataDir"] = str(Path(data_dir).expanduser().resolve())
    record["updatedAt"] = utc_now()
    target = runtime_path(data_dir)
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_name(f"{target.name}.{os.getpid()}.{secrets.token_hex(4)}.tmp")
    temporary.write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(temporary, target)


def write_record(data_dir: Path | str, record: dict[str, Any]) -> None:
    """原子写回整份记录；只用于初始化与测试。

    正常修改请用 `update_record`，否则调用方用旧快照覆盖并发写入时，锁只能防止
    文件撕裂，不能替它保留别人的字段。
    """
    with runtime_lock(data_dir):
        _write_record_unlocked(data_dir, record)


def update_record(
    data_dir: Path | str,
    mutate: Callable[[dict[str, Any]], None],
) -> dict[str, Any]:
    """读—改—原子写回；读取在锁内完成，不会覆盖并发写入。"""
    with runtime_lock(data_dir):
        record = read_record(data_dir)
        mutate(record)
        _write_record_unlocked(data_dir, record)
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


def market_auto_conflict(record: dict[str, Any]) -> bool:
    shared = record.get("shared") or {}
    if shared.get("confirmed") is True:
        return False
    claims = shared.get("claims") or {}
    values = {
        claim.get("marketAuto")
        for claim in claims.values()
        if isinstance(claim.get("marketAuto"), bool)
    }
    return len(values) > 1

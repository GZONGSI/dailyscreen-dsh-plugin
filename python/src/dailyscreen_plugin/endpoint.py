"""Core 在数据目录里发布的连接记录、启动失败记录与有界诊断日志。

一个数据目录只允许一个活动 Core；Web 与 Desktop 都靠这里记录的本机地址与
一次性凭据找到同一实例。记录只在数据库完成打开与启动恢复、监听也已建立后
原子发布；收尾时只删除本实例自己的记录，避免误删继任实例的地址。
"""

from __future__ import annotations

import hashlib
import json
import os
import secrets
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from . import protocol


def _stamp(moment: datetime | None = None) -> str:
    return (moment or datetime.now(timezone.utc)).isoformat()


def utc_stamp() -> str:
    """当前 UTC 时刻的 ISO 文本（与宿主诊断时间同一形状）。"""
    return _stamp()


def canonical_data_dir(value: Path) -> str:
    """实际规范路径：解析符号链接/目录联接，用于识别「不同写法、同一目录」。"""
    return str(Path(value).expanduser().resolve())


def same_data_dir(left: str | Path, right: str | Path) -> bool:
    """按实际路径比较（Windows 大小写不敏感）；调用方拿到的目录可能带不同写法。"""
    left_text = canonical_data_dir(Path(left))
    right_text = canonical_data_dir(Path(right))
    if os.name == "nt":
        return left_text.casefold() == right_text.casefold()
    return left_text == right_text


def new_instance_id() -> str:
    """Core 实例 ID：重连后仍相同才代表还是同一个实例。"""
    return "core-" + secrets.token_hex(8)


def new_token() -> str:
    """一条数据目录的连接凭据；由宿主与 Core 的本机握手使用，不进入业务库。"""
    return secrets.token_hex(32)


def _atomic_write(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(temporary, path)


def credential_path(canonical_dir: str) -> Path:
    if os.name == "nt":
        local = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
        base = local.parent / "LocalLow" / "DailyScreen"
    else:
        runtime = Path(os.environ.get("XDG_RUNTIME_DIR", ""))
        base = (runtime if runtime.is_absolute() else Path.home() / ".local" / "state") / "dailyscreen"
    key = hashlib.sha256(canonical_dir.encode("utf-8")).hexdigest()
    return base / "run" / f"{key}.json"


def _publish_credential(record: dict[str, Any], token: str) -> None:
    path = credential_path(record["dataDir"])
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = path.with_name(f".{path.name}.{secrets.token_hex(6)}.tmp")
    try:
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump({"instanceId": record["instanceId"], "token": token}, stream)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def _clear_credential(record: dict[str, Any]) -> None:
    if record.get("runtimeCredential") is not True or not isinstance(record.get("dataDir"), str):
        return
    path = credential_path(record["dataDir"])
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(value, dict) and value.get("instanceId") == record.get("instanceId"):
            path.unlink(missing_ok=True)
    except (OSError, ValueError):
        return


def read_endpoint(data_dir: Path) -> dict[str, Any] | None:
    """读取当前连接记录；缺失或损坏一律按不存在处理（宿主重查会重新启动候选）。"""
    try:
        raw = (data_dir / protocol.ENDPOINT_FILE).read_text(encoding="utf-8")
        value = json.loads(raw)
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def publish_endpoint(data_dir: Path, record: dict[str, Any], token: str) -> None:
    """先写当前用户的凭据，再原子发布可供其他 Profile 发现的地址。"""
    published = {**record, "runtimeCredential": True}
    _publish_credential(published, token)
    try:
        _atomic_write(Path(data_dir) / protocol.ENDPOINT_FILE, published)
    except OSError:
        _clear_credential(published)
        raise


def clear_endpoint(data_dir: Path, instance_id: str) -> bool:
    """只清理本实例的记录；继任实例已经发布新地址时绝不动它。"""
    current = read_endpoint(data_dir)
    if current is None or current.get("instanceId") != instance_id:
        return False
    try:
        (Path(data_dir) / protocol.ENDPOINT_FILE).unlink(missing_ok=True)
    except OSError:
        return False
    _clear_credential(current)
    return True


def write_startup_failure(
    data_dir: Path,
    *,
    code: str,
    message: str,
    attempt: str,
    duration_seconds: float,
    instance_id: str,
) -> None:
    """候选启动失败留下可核对的原因；宿主按本次启动凭据认领，不会误用别人的失败。"""
    payload = {
        "at": utc_stamp(),
        "pid": os.getpid(),
        "attempt": attempt,
        "instanceId": instance_id,
        "code": code,
        "message": message,
        "durationMs": max(0, int(duration_seconds * 1000)),
        "dataDir": canonical_data_dir(Path(data_dir)),
    }
    try:
        _atomic_write(Path(data_dir) / protocol.STARTUP_FILE, payload)
    except OSError:
        # 诊断记录写不进去不能让原本要报告的启动失败变成另一个异常。
        pass


class DiagnosticsLog:
    """有界诊断日志：写 `core.log`，超过上限时轮换一份 `.1`，绝不无界增长。"""

    def __init__(self, data_dir: Path, *, max_bytes: int = 512 * 1024) -> None:
        self._path = Path(data_dir) / protocol.LOG_FILE
        self._max_bytes = max_bytes
        self._lock = threading.Lock()

    def write(self, message: str) -> None:
        line = f"{utc_stamp()} {message}".rstrip() + "\n"
        with self._lock:
            try:
                size = self._path.stat().st_size if self._path.exists() else 0
                if size + len(line.encode("utf-8")) > self._max_bytes:
                    rotated = self._path.with_name(self._path.name + ".1")
                    os.replace(self._path, rotated)
                with self._path.open("a", encoding="utf-8") as stream:
                    stream.write(line)
            except OSError:
                # 日志只是诊断材料，目录不可写时业务仍应被报告为可启动。
                pass

    def tail(self, max_lines: int = 20) -> list[str]:
        """最近若干行（测试与宿主诊断共用）；缺失时返回空列表。"""
        try:
            raw = self._path.read_bytes()[-64 * 1024 :]
        except OSError:
            return []
        lines = [line for line in raw.decode("utf-8", "replace").splitlines() if line.strip()]
        return lines[-max_lines:]



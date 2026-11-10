"""领域 Core：只读查询、命令执行与回执的组合面。

这一层不碰 stdin/stdout，也不认识 HTTP：它只接收已经校验过的调用意图，
把业务事实写进 SQLite 并用回执回答"这件事到底有没有落库"。
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from . import protocol
from .storage import DB_FILENAME, Storage

#: 冒烟命令的输入长度上限，避免把大段文本塞进一帧。
MAX_MESSAGE_CHARS = 2000


def utcnow() -> str:
    """UTC ISO-8601（毫秒 + Z），与 TypeScript 的 `toISOString()` 同形。"""
    now = datetime.now(timezone.utc)
    return now.strftime("%Y-%m-%dT%H:%M:%S.") + f"{now.microsecond // 1000:03d}Z"


def fingerprint(actor_id: str, name: str, payload: dict[str, Any]) -> str:
    """按规范内容算请求指纹：同身份不同内容必须能被认出来。"""
    canonical = json.dumps(
        {"actorId": actor_id, "command": {"input": payload, "name": name}},
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


class CoreError(Exception):
    """带错误码的业务错误；传输层把它映射成 `{ok: false, error}` 帧。"""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class Core:
    """一个数据目录一个 Core 实例，生命周期与 worker 进程相同。"""

    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.storage = Storage(data_dir / DB_FILENAME)
        self.schema_version = self.storage.migrate()
        self.started_at = utcnow()
        self._commands: dict[str, Any] = {"smoke.echo": self._command_smoke_echo}

    def read(self, kind: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """处理 `read` 请求；目前只有 `system.status`。"""
        del payload
        if kind not in protocol.READ_KINDS:
            raise CoreError(
                protocol.ERR_UNKNOWN_READ_KIND,
                f"未知的只读查询 {kind!r}；支持：{', '.join(protocol.READ_KINDS)}",
            )
        return {
            "ready": True,
            "protocol": protocol.PROTOCOL_VERSION,
            "dataDir": str(self.data_dir),
            "dbPath": str(self.storage.db_path),
            "schemaVersion": self.schema_version,
            "python": sys.version.split()[0],
            "workerPid": os.getpid(),
            "startedAt": self.started_at,
            "receipts": self.storage.count_receipts(),
        }

    def execute(self, request_id: str, actor_id: str, command: dict[str, Any]) -> dict[str, Any]:
        """执行一条命令并落回执；同一个 requestId 只产生一条事实。"""
        if not isinstance(request_id, str) or not request_id:
            raise CoreError(protocol.ERR_INVALID_REQUEST_ID, "requestId 必须是非空字符串")

        name = command.get("name")
        if not isinstance(name, str) or not name:
            raise CoreError(protocol.ERR_INVALID_COMMAND, "command.name 必须是非空字符串")
        handler = self._commands.get(name)
        if handler is None:
            raise CoreError(
                protocol.ERR_UNKNOWN_COMMAND,
                f"未知命令 {name!r}；已登记：{', '.join(sorted(self._commands))}",
            )
        payload = command.get("input") or {}
        if not isinstance(payload, dict):
            raise CoreError(protocol.ERR_INVALID_INPUT, "command.input 必须是 JSON 对象")

        digest = fingerprint(actor_id, name, payload)
        existing = self.storage.get_receipt(request_id)
        if existing is not None:
            self._assert_same_request(request_id, existing, digest)
            return {
                "requestId": request_id,
                "status": "replayed",
                "receipt": self._public_receipt(existing),
                "result": existing["result"],
            }

        result = handler(payload)
        row, inserted = self.storage.record_receipt(
            request_id=request_id,
            command_name=name,
            actor_id=actor_id,
            status="committed",
            created_at=utcnow(),
            fingerprint=digest,
            result=result,
        )
        if inserted:
            return {
                "requestId": request_id,
                "status": "committed",
                "receipt": self._public_receipt(row),
                "result": row["result"],
            }
        # 并发下别人先写了同一个 requestId：按既存事实回答，但内容不符就是冲突。
        self._assert_same_request(request_id, row, digest)
        return {
            "requestId": request_id,
            "status": "replayed",
            "receipt": self._public_receipt(row),
            "result": row["result"],
        }

    def receipt(self, request_id: str) -> dict[str, Any]:
        """按 requestId 读回既存事实。"""
        if not isinstance(request_id, str) or not request_id:
            raise CoreError(protocol.ERR_INVALID_REQUEST_ID, "requestId 必须是非空字符串")
        row = self.storage.get_receipt(request_id)
        if row is None:
            raise CoreError(protocol.ERR_RECEIPT_NOT_FOUND, f"没有 requestId={request_id!r} 的回执")
        return {"receipt": self._public_receipt(row), "result": row["result"]}

    def close(self) -> None:
        """收尾：让 SQLite 落盘、关闭，并交还 worker 锁。"""
        self.storage.close()
        self._release_worker_lock()

    def _release_worker_lock(self) -> None:
        """删掉属于自己的 `worker.lock`。

        宿主被强杀时来不及走停用流程，但 worker 自己会收到 stdin EOF 正常退出，
        所以由 worker 兜底清理，避免数据目录里留下陈旧锁。
        """
        lock = self.data_dir / protocol.WORKER_LOCK
        try:
            recorded = json.loads(lock.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return
        except (OSError, ValueError):
            return
        if isinstance(recorded, dict) and recorded.get("pid") == os.getpid():
            lock.unlink(missing_ok=True)

    @staticmethod
    def _assert_same_request(request_id: str, row: dict[str, Any], digest: str) -> None:
        """同身份必须是同一件事；空指纹来自旧库，按未知处理（放行重放）。"""
        recorded = row.get("fingerprint") or ""
        if recorded and recorded != digest:
            raise CoreError(
                protocol.ERR_REQUEST_CONFLICT,
                f"requestId={request_id!r} 已经用于另一份内容；请换一个 requestId 重新提交",
            )

    @staticmethod
    def _public_receipt(row: dict[str, Any]) -> dict[str, Any]:
        return {
            "requestId": row["requestId"],
            "commandName": row["commandName"],
            "actorId": row["actorId"],
            "status": row["status"],
            "createdAt": row["createdAt"],
        }

    def _command_smoke_echo(self, payload: dict[str, Any]) -> dict[str, Any]:
        """最小跨进程验证命令：回显输入并带上真实 worker 身份。"""
        message = payload.get("message", "")
        if not isinstance(message, str):
            raise CoreError(protocol.ERR_INVALID_INPUT, "input.message 必须是字符串")
        if len(message) > MAX_MESSAGE_CHARS:
            raise CoreError(
                protocol.ERR_INVALID_INPUT, f"input.message 不得超过 {MAX_MESSAGE_CHARS} 字符"
            )
        return {
            "command": "smoke.echo",
            "echo": message,
            "workerPid": os.getpid(),
            "protocol": protocol.PROTOCOL_VERSION,
            "dataDir": str(self.data_dir),
            "executedAt": utcnow(),
        }

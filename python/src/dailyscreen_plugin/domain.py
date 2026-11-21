"""领域共用的小工具：带错误码的业务异常与请求指纹。

指纹按规范 JSON（键排序、紧凑分隔符、保留非 ASCII）计算，跨进程重启与跨语言都能
得到同一个值；业务身份（requestId）与传输 id 是两件事，这里只处理前者。
"""

from __future__ import annotations

import hashlib
import json
from typing import Any


class DomainError(Exception):
    """带错误码的业务错误；传输层把它映射成 `{ok: false, error}` 帧。"""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def scoped_security_ids(payload: dict[str, Any]) -> set[str] | None:
    """只读查询可按固定交付范围限制证券；省略时仍走普通工作台查询。"""
    if "securityIds" not in payload:
        return None
    ids = payload["securityIds"]
    if not isinstance(ids, list) or len(ids) > 500 or any(
        not isinstance(item, str) or not item for item in ids
    ):
        raise DomainError("invalid-input", "securityIds 必须是最多 500 个证券身份的数组")
    return set(ids)


def canonical_json(value: Any) -> str:
    """规范 JSON：键排序、紧凑分隔、非 ASCII 原样保留。"""
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def request_fingerprint(actor_id: str, command_name: str, payload: dict[str, Any]) -> str:
    """按规范内容算请求指纹：同身份不同内容必须能被认出来。"""
    return sha256_text(
        canonical_json({"actorId": actor_id, "command": {"input": payload, "name": command_name}})
    )

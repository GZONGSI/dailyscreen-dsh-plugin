"""个股笔记的领域常量与输入校验。"""

from __future__ import annotations

from ..domain import DomainError
from ..protocol import ERR_INVALID_INPUT

#: 单条笔记正文上限；防止一帧里塞进无界文本。
MAX_NOTE_CHARS = 10000
#: 一次详情/笔记页返回的笔记条数；更早记录由 `note.list` 按 offset 读取。
NOTE_PAGE = 20
#: 单次读取的笔记页上限。
MAX_NOTE_PAGE = 50


def invalid(message: str) -> DomainError:
    return DomainError(ERR_INVALID_INPUT, message)


def normalize_note_body(raw: object) -> str:
    if not isinstance(raw, str):
        raise invalid("笔记内容必须是字符串")
    body = raw.strip()
    if not body:
        raise invalid("笔记内容不能为空")
    if len(body) > MAX_NOTE_CHARS:
        raise invalid(f"笔记内容不能超过 {MAX_NOTE_CHARS} 个字符")
    return body


def normalize_note_id(raw: object) -> str:
    if not isinstance(raw, str) or not raw.strip() or len(raw) > 64:
        raise invalid("noteId 必须是非空字符串（最多 64 字符）")
    return raw.strip()


def normalize_security_id(raw: object) -> str:
    if not isinstance(raw, str) or not raw.strip() or len(raw) > 64:
        raise invalid("securityId 必须是非空字符串（最多 64 字符）")
    return raw.strip()


def normalize_note_revision(raw: object) -> int:
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 0:
        raise invalid("expectedRevision 必须是非负整数")
    return raw

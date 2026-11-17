"""个股笔记服务：快捷新增、编辑与删除。

笔记只保存当前正文与最近保存时间；编辑覆盖正文、删除即删除，不留修订历史。
写笔记只动笔记，不改变候选处理状态、不切换当前证券、不推进观察浏览位置。
写入与回执在同一事务提交；编辑/删除核对读取时的版本，过期操作返回
``state-conflict``，界面保留输入供用户处理。
"""

from __future__ import annotations

import sqlite3
import uuid
from datetime import datetime
from typing import Any

from .. import protocol
from ..classification import store as classification_store
from ..domain import DomainError
from ..storage import Storage
from ..timekit import utc_stamp
from . import store
from .models import (
    NOTE_PAGE,
    MAX_NOTE_PAGE,
    normalize_note_body,
    normalize_note_id,
    normalize_note_revision,
    normalize_security_id,
)

COMMAND_CREATE = "note.create"
COMMAND_UPDATE = "note.update"
COMMAND_DELETE = "note.delete"


class NoteService:
    def __init__(self, storage: Storage, *, clock) -> None:
        self._storage = storage
        self._clock = clock

    def read_page(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """按证券分页读取笔记：详情首屏只带第一页，更早记录按 offset 读取。"""
        payload = payload or {}
        security_id = normalize_security_id(payload.get("securityId"))
        offset = payload.get("offset", 0)
        limit = payload.get("limit", NOTE_PAGE)
        if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0 or offset > 1_000_000:
            raise DomainError(protocol.ERR_INVALID_INPUT, "offset 必须在 0..1000000 之间")
        if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1 or limit > MAX_NOTE_PAGE:
            raise DomainError(protocol.ERR_INVALID_INPUT, f"limit 必须在 1..{MAX_NOTE_PAGE} 之间")
        with self._storage.transaction(read_only=True) as conn:
            if classification_store.candidate_by_security(conn, security_id) is None:
                raise DomainError(
                    protocol.ERR_NOT_FOUND,
                    f"股票未经导入与识别，不能读取笔记：{security_id}",
                )
            notes = store.list_for_security(conn, security_id, limit + 1, offset)
            total = store.count_for_security(conn, security_id)
        return {
            "securityId": security_id,
            "notes": notes[:limit],
            "total": total,
            "offset": offset,
            "limit": limit,
            "more": len(notes) > limit,
        }

    def create(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        security_id = normalize_security_id(payload.get("securityId"))
        body = normalize_note_body(payload.get("body"))
        stamp = utc_stamp(now)
        with self._storage.transaction() as conn:
            if classification_store.candidate_by_security(conn, security_id) is None:
                raise DomainError(
                    protocol.ERR_NOT_FOUND,
                    f"股票未经导入与识别，不能记录笔记：{security_id}",
                )
            note = store.insert(
                conn,
                note_id=f"note-{uuid.uuid4().hex[:12]}",
                security_id=security_id,
                body=body,
                at=stamp,
            )
            result = {
                "requestId": request_id,
                "note": note,
                "nextStep": "笔记已保存；归类状态与观察关系保持不变。",
            }
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_CREATE, result, now)
            return result

    def update(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        note_id = normalize_note_id(payload.get("noteId"))
        body = normalize_note_body(payload.get("body"))
        expected = normalize_note_revision(payload.get("expectedRevision"))
        stamp = utc_stamp(now)
        with self._storage.transaction() as conn:
            note = store.get(conn, note_id)
            if note is None:
                raise DomainError(protocol.ERR_NOT_FOUND, f"笔记不存在：{note_id}")
            if note["revision"] != expected:
                raise DomainError(
                    protocol.ERR_STATE_CONFLICT,
                    "笔记已在其他入口修改；你的输入仍保留，请重新读取后再决定。",
                )
            if note["body"] == body:
                result = {
                    "requestId": request_id,
                    "note": note,
                    "nextStep": "笔记内容没有变化。",
                }
            else:
                updated = store.update_body(conn, note_id, body, stamp)
                result = {
                    "requestId": request_id,
                    "note": updated,
                    "nextStep": "笔记已更新；归类状态与观察关系保持不变。",
                }
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_UPDATE, result, now)
            return result

    def delete(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        note_id = normalize_note_id(payload.get("noteId"))
        expected = normalize_note_revision(payload.get("expectedRevision"))
        with self._storage.transaction() as conn:
            note = store.get(conn, note_id)
            if note is None:
                raise DomainError(protocol.ERR_NOT_FOUND, f"笔记不存在：{note_id}")
            if note["revision"] != expected:
                raise DomainError(
                    protocol.ERR_STATE_CONFLICT,
                    "笔记已在其他入口修改；请重新读取后再删除。",
                )
            store.delete(conn, note_id)
            result = {
                "requestId": request_id,
                "deleted": note_id,
                "nextStep": "笔记已删除；归类状态与观察关系保持不变。",
            }
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_DELETE, result, now)
            return result

    def _record(
        self,
        conn: sqlite3.Connection,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        command: str,
        result: dict[str, Any],
        now: datetime,
    ) -> None:
        Storage.record_receipt_in(
            conn,
            request_id=request_id,
            command_name=command,
            actor_id=actor_id,
            status="committed",
            created_at=utc_stamp(now),
            fingerprint=fingerprint,
            result=result,
        )

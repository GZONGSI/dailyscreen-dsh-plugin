"""导入草稿与选股结果交接。

草稿是用户正在编辑的那份代码清单（可能来自粘贴，也可能来自一次交接）；
交接到达时**不直接改草稿、也不发布候选**：它作为一条待处理的交接留在那里，
由用户决定替换、追加还是保留当前编辑。只有用户明确提交（把草稿作为文本来源
走正常导入）才会识别并发布候选。

规则要点：
- 草稿按修订号保存：保存时带上自己读到的修订，别处改过就返回 `state-conflict`，
  让用户重新载入后决定，绝不静默覆盖正在编辑的内容。
- 交接只收股票代码（保留前导零），重复代码按首次出现去重；来源标签只用于说明。
- 交接与草稿都只保存文本，代码的识别与去重仍由导入服务负责。
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from .. import protocol
from ..domain import DomainError, sha256_text
from ..storage import Storage
from ..timekit import utc_stamp
from . import store
from .models import MAX_CODE_LINES, MAX_DRAFT_CHARS

COMMAND_WRITE = "import.draft.write"
COMMAND_HANDOFF = "import.draft.handoff"
COMMAND_APPLY = "import.draft.apply"

#: 交接来源标签的显示上限（“问财结果”这类短说明）。
MAX_SOURCE_LABEL = 40

#: 交接回执里带几个代码作预览；完整代码仍由用户决定是否进入草稿。
HANDOFF_PREVIEW_LIMIT = 8

MODES = ("replace", "append", "keep")


def _line_count(body: str) -> int:
    return sum(1 for line in body.splitlines() if line.strip())


def _draft_summary(body: str, revision: int, updated_at: str) -> dict[str, Any]:
    """回执与界面用的摘要：不带正文，正文按修订从 `import.draft` 读。"""
    return {"revision": revision, "updatedAt": updated_at, "lineCount": _line_count(body)}


def _handoff_view(*, handoff_id: str, source: str, codes: list[str], created_at: str,
                  applied_at: str | None = None, applied_mode: str | None = None) -> dict[str, Any]:
    """交接的对外形状；存储读回与新建/处理后的回执都用这一份。"""
    return {
        "handoffId": handoff_id,
        "source": source,
        "codeCount": len(codes),
        # 只回前几个代码，让草稿卡能显示“预填了什么”；正文仍以草稿为准。
        "codePreview": codes[:HANDOFF_PREVIEW_LIMIT],
        "createdAt": created_at,
        "appliedAt": applied_at,
        "appliedMode": applied_mode,
    }


class DraftService:
    """一个数据目录一份草稿；写入都在短事务里，回执与写入同事务提交。"""

    def __init__(self, storage: Storage) -> None:
        self._storage = storage

    # --- 读取 ---

    def read(self) -> dict[str, Any]:
        conn = self._storage.connection
        draft = store.get_draft(conn)
        handoff = store.pending_handoff(conn)
        return {
            "draft": (
                None
                if draft is None
                else {
                    "body": draft["body"],
                    "revision": draft["revision"],
                    "updatedAt": draft["updatedAt"],
                    "lineCount": _line_count(draft["body"]),
                }
            ),
            "handoff": (
                None
                if handoff is None
                else _handoff_view(
                    handoff_id=handoff["handoffId"],
                    source=handoff["source"],
                    codes=handoff["codes"],
                    created_at=handoff["createdAt"],
                    applied_at=handoff["appliedAt"],
                    applied_mode=handoff["appliedMode"],
                )
            ),
            "nextStep": _next_step(draft, handoff),
        }

    # --- 写入 ---

    def write(
        self, *, request_id: str, actor_id: str, fingerprint: str, payload: dict[str, Any], now: datetime
    ) -> dict[str, Any]:
        """保存草稿：带上自己读到的修订号，别处改过就明确冲突。"""
        body = payload.get("body")
        if not isinstance(body, str):
            raise DomainError(protocol.ERR_INVALID_INPUT, "body 必须是字符串")
        if len(body) > MAX_DRAFT_CHARS:
            raise DomainError(protocol.ERR_INVALID_INPUT, f"草稿最多 {MAX_DRAFT_CHARS} 个字符")
        expected = _require_revision(payload.get("expectedRevision"))
        with self._storage.transaction() as conn:
            revision = self._revision(conn)
            if expected != revision:
                raise _revision_conflict(revision)
            next_revision = revision + 1
            updated_at = utc_stamp(now)
            store.put_draft(conn, body=body, revision=next_revision, updated_at=updated_at)
            result = {
                "requestId": request_id,
                "draft": _draft_summary(body, next_revision, updated_at),
                "nextStep": "草稿已保存；只有明确提交才会识别并发布候选。",
            }
            self._record_receipt(conn, request_id, actor_id, fingerprint, now, COMMAND_WRITE, result)
        return result

    def handoff(
        self, *, request_id: str, actor_id: str, fingerprint: str, payload: dict[str, Any], now: datetime
    ) -> dict[str, Any]:
        """接收一次选股结果交接，可预填空草稿；候选仍须用户提交。"""
        codes = _read_codes(payload.get("codes"))
        source = payload.get("source", "选股结果交接")
        if not isinstance(source, str) or not source.strip() or len(source.strip()) > MAX_SOURCE_LABEL:
            raise DomainError(protocol.ERR_INVALID_INPUT, f"source 必须是 1..{MAX_SOURCE_LABEL} 个字符的说明")
        prefill = payload.get("prefillIfEmpty", False)
        if not isinstance(prefill, bool):
            raise DomainError(protocol.ERR_INVALID_INPUT, "prefillIfEmpty 必须是布尔值")
        handoff_id = f"handoff:{sha256_text(request_id)}"
        with self._storage.transaction() as conn:
            created_at = utc_stamp(now)
            current = store.get_draft(conn)
            revision = current["revision"] if current is not None else 0
            # 只保留一次待处理交接：新的交接会取代还没处理的那次（记为 superseded，不悄悄丢掉）。
            superseded = store.supersede_pending_handoffs(
                conn, applied_at=created_at, revision=revision
            )
            store.insert_handoff(
                conn,
                handoff_id=handoff_id,
                source=source.strip(),
                codes=codes,
                created_at=created_at,
            )
            prefilled = prefill and (current is None or not current["body"].strip())
            if prefilled:
                body = "\n".join(codes)
                store.put_draft(conn, body=body, revision=revision + 1, updated_at=created_at)
                store.mark_handoff_applied(
                    conn, handoff_id, mode="replace", revision=revision + 1, applied_at=created_at
                )
            next_step = (
                "代码已预填到草稿；只有明确提交才会识别并发布候选。"
                if prefilled else "交接已登记；请在草稿里选择替换、追加还是保留当前编辑。"
            )
            result = {
                "requestId": request_id,
                "handoff": _handoff_view(
                    handoff_id=handoff_id, source=source.strip(), codes=codes, created_at=created_at,
                    applied_at=created_at if prefilled else None, applied_mode="replace" if prefilled else None,
                ),
                "nextStep": (
                    ("先前一次未处理的交接已被这次取代；")
                    if superseded
                    else ""
                )
                + next_step,
            }
            self._record_receipt(conn, request_id, actor_id, fingerprint, now, COMMAND_HANDOFF, result)
        return result

    def apply(
        self, *, request_id: str, actor_id: str, fingerprint: str, payload: dict[str, Any], now: datetime
    ) -> dict[str, Any]:
        """用户决定怎么处理这次交接：替换草稿、追加到草稿，或保留当前编辑。"""
        handoff_id = payload.get("handoffId")
        if not isinstance(handoff_id, str) or not handoff_id:
            raise DomainError(protocol.ERR_INVALID_INPUT, "handoffId 必须是非空字符串")
        mode = payload.get("mode")
        if mode not in MODES:
            raise DomainError(protocol.ERR_INVALID_INPUT, f"mode 必须是 {' / '.join(MODES)} 之一")
        expected = _require_revision(payload.get("expectedRevision"))
        with self._storage.transaction() as conn:
            handoff = store.get_handoff(conn, handoff_id)
            if handoff is None:
                raise DomainError(protocol.ERR_NOT_FOUND, f"没有交接 {handoff_id!r}")
            if handoff["appliedAt"] is not None:
                raise DomainError(protocol.ERR_STATE_CONFLICT, "这次交接已经处理过了；刷新草稿后再操作")
            revision = self._revision(conn)
            if expected != revision:
                raise _revision_conflict(revision)
            current = store.get_draft(conn)
            body = current["body"] if current is not None else ""
            updated_at = utc_stamp(now)
            if mode == "replace":
                body = "\n".join(handoff["codes"])
            elif mode == "append":
                # 追加只补草稿里还没有的行：同一只股票不会因为两次交接重复出现。
                existing = {line.strip() for line in body.splitlines() if line.strip()}
                extra = [code for code in handoff["codes"] if code not in existing]
                body = "\n".join(part for part in (body.strip(), "\n".join(extra)) if part)
            if len(body) > MAX_DRAFT_CHARS:
                raise DomainError(protocol.ERR_INVALID_INPUT, f"草稿最多 {MAX_DRAFT_CHARS} 个字符")
            next_revision = revision if mode == "keep" else revision + 1
            if mode != "keep" or current is None:
                store.put_draft(conn, body=body, revision=next_revision, updated_at=updated_at)
            store.mark_handoff_applied(conn, handoff_id, mode=mode, revision=next_revision, applied_at=updated_at)
            result = {
                "requestId": request_id,
                "handoff": _handoff_view(
                    handoff_id=handoff_id,
                    source=handoff["source"],
                    codes=handoff["codes"],
                    created_at=handoff["createdAt"],
                    applied_at=updated_at,
                    applied_mode=mode,
                ),
                "draft": _draft_summary(body, next_revision, updated_at),
                "nextStep": (
                    "已保留当前编辑；这次交接没有改动草稿。"
                    if mode == "keep"
                    else "草稿已更新；只有明确提交才会识别并发布候选。"
                ),
            }
            self._record_receipt(conn, request_id, actor_id, fingerprint, now, COMMAND_APPLY, result)
        return result

    # --- 内部 ---

    def _revision(self, conn) -> int:
        draft = store.get_draft(conn)
        return 0 if draft is None else draft["revision"]

    def _record_receipt(
        self,
        conn,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        now: datetime,
        command: str,
        result: dict[str, Any],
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


def _require_revision(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise DomainError(protocol.ERR_INVALID_INPUT, "expectedRevision 必须是 0 起的整数")
    return value


def _revision_conflict(revision: int) -> DomainError:
    return DomainError(
        protocol.ERR_STATE_CONFLICT,
        f"草稿已经在别处改过（当前修订 {revision}）；请重新载入草稿后再保存，别把它覆盖掉",
    )


def _read_codes(value: Any) -> list[str]:
    """交接只收股票代码：去空白、去空行、按首次出现去重，保留前导零。"""
    if not isinstance(value, list) or not value:
        raise DomainError(protocol.ERR_INVALID_INPUT, "codes 必须是至少包含 1 个代码的数组")
    if len(value) > MAX_CODE_LINES:
        raise DomainError(protocol.ERR_INVALID_INPUT, f"一次交接最多 {MAX_CODE_LINES} 个代码")
    codes: list[str] = []
    seen: set[str] = set()
    for raw in value:
        if not isinstance(raw, str):
            raise DomainError(protocol.ERR_INVALID_INPUT, "codes 的每一项都必须是字符串")
        code = raw.strip()
        if not code:
            continue
        if len(code) > 32:
            raise DomainError(protocol.ERR_INVALID_INPUT, "每个代码必须是 1..32 个字符的字符串")
        if code in seen:
            continue
        seen.add(code)
        codes.append(code)
    if not codes:
        raise DomainError(protocol.ERR_INVALID_INPUT, "codes 里没有有效的代码")
    return codes


def _next_step(draft: dict[str, Any] | None, handoff: dict[str, Any] | None) -> str:
    if handoff is not None:
        return (
            f"有新的选股结果交接（{handoff['source']}，{len(handoff['codes'])} 个代码）："
            "选择替换草稿、追加到草稿，或保留当前编辑后再继续。"
        )
    if draft is None:
        return "还没有代码草稿：可以直接粘贴代码，或接收一次选股结果交接。"
    return f"草稿已保存（修订 {draft['revision']}，{_line_count(draft['body'])} 行）；只有明确提交才会发布候选。"

"""导入服务：受理 → 解析 → 识别 → 逐来源短事务发布 → 回执。

关键契约（见 `.scratch/2026-11-10-first-release/spec.md#写入与恢复契约`）：
- 受理先于任何批次：固定请求身份、操作者、北京时间导入日与每个来源的内容摘要，
  原件复制到 `imports/<批次身份>.src`，之后上传暂存可以正常清理；
- 每来源独立成批、各自一个短事务；一个来源失败（含原件丢失或被改写）不影响同一请求的其他来源；
- 回执与最后一批业务事实同事务提交；响应丢失后按原 requestId 读回或续跑；
- 同身份换命令、操作者、内容或解析参数返回 `request-conflict`；身份只看受理摘要，
  上传暂存引用只是上传位置，同内容换一个引用重传仍算同一次提交；
- 批次内确认（选工作表/代码列、补录链接代码）与重试都**在原批次内**完成：沿用原来源、
  原原件与原导入日，只把这次实际读出来的结果记在同一个批次身份上。
"""

from __future__ import annotations

import os
import re
import sqlite3
import time
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Sequence

from .. import protocol
from ..domain import DomainError, canonical_json, sha256_bytes, sha256_text
from ..securities import Security, SecurityCatalog
from ..storage import Storage
from ..timekit import BEIJING, beijing_day, utc_stamp
from . import store
from .csv_parser import parse_csv
from .decoding import decode_bytes
from .errors import ParseFailed, Rejected, UnsupportedFormat
from .models import (
    AWAITING_STATUSES,
    DEFAULT_STOCK_PAGE,
    MAX_CODE_LINES,
    MAX_MESSAGE_CHARS,
    MAX_RECENT_BATCHES,
    MAX_RESOLVE_STEPS,
    MAX_SOURCE_BYTES,
    MAX_SUPPLEMENT_CHARS,
    MAX_SOURCES,
    MAX_STOCK_PAGE,
    MAX_TOTAL_BYTES,
    OUTCOME_DUPLICATE,
    OUTCOME_IMPORTED,
    OUTCOME_SKIPPED,
    STATUS_ALL_UNKNOWN,
    STATUS_AWAITING_CONFIRMATION,
    STATUS_AWAITING_SELECTION,
    STATUS_EMPTY,
    STATUS_PUBLISHED,
    STATUS_REJECTED,
    AcceptedSource,
    BatchDraft,
    BatchStock,
    ParseOptions,
    ParseOutcome,
    ParsedCandidate,
    SourceDeclaration,
    clip_for_display,
    clip_read_as,
)
from .publishing import publish_selections
from .text_parser import parse_text
from .xlsx import parse_xlsx

COMMAND_NAME = "import.submit"
RESOLVE_COMMAND = "import.resolve"
RETRY_COMMAND = "import.retry"
RECEIVE_HANDOFF = "import.handoff.receive"
REMOVE_HANDOFF = "import.handoff.remove"

#: 上传暂存 id 与原件文件名的形状：都是数据目录里的普通文件名，不接受路径。
STAGING_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
HANDOFF_ID_RE = re.compile(r"handoff-[0-9a-f]{56}")
ARCHIVE_NAME_RE = re.compile(r"^[0-9a-f]{32}\.src$")
KIND_RE = re.compile(r"^[a-z][a-z0-9-]{0,19}$")

#: 本版本实际能解析的来源类型；其余按格式不支持落成被拒批次。
SUPPORTED_KINDS = ("csv", "text", "xlsx", "link")

#: 链接来源在自动读取（工单 04）之前要先补录代码才能发布。
LINK_KIND = "link"

#: 上传暂存超过这个时长仍未受理，视为遗留文件。
STAGING_TTL_SECONDS = 24 * 60 * 60

MAX_SOURCE_NAME = 200
DEFAULT_LIMIT_BATCHES = 20
DEFAULT_LIMIT_REQUESTS = 10
MAX_LIMIT_REQUESTS = 50

#: 原件不可用时的原因；批次结果和下一步都按这几种说清楚。
ARCHIVE_ERRORS = {
    "source-missing": "受理时保存的原件已丢失，无法继续这个来源",
    "source-corrupt": "受理时保存的原件与登记摘要不一致，无法继续这个来源",
    "source-unreadable": "受理时保存的原件暂时读不出来（可能被其他程序占用），无法继续这个来源",
}


def public_import_result(result: dict[str, Any]) -> dict[str, Any]:
    """旧回执也按当前回显上限返回，保留首次提交的事实和下一步。"""
    sources = []
    for source in result["sources"]:
        summary = {**source, "readAs": clip_read_as(source["readAs"])}
        error = source["error"]
        if error is not None:
            message = error["message"]
            clipped = clip_for_display(message, MAX_MESSAGE_CHARS)
            summary["error"] = {**error, "message": clipped}
            if error["code"] in ARCHIVE_ERRORS:
                summary["nextStep"] = _archive_next_step(error["code"], clipped)
            elif summary["nextStep"].startswith(message):
                summary["nextStep"] = clipped + summary["nextStep"][len(message):]
        sources.append(summary)
    return {**result, "sources": sources}


def source_archive_name(request_id: str, position: int) -> str:
    """来源原件的固定文件名：只看请求与来源位置，不看内容。"""
    return f"{sha256_text(f'{request_id}\u0000{position}')[:32]}.src"


def _require_int(value: Any, *, name: str, low: int, high: int, default: int) -> int:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int):
        raise DomainError(protocol.ERR_INVALID_INPUT, f"{name} 必须是整数")
    if value < low or value > high:
        raise DomainError(protocol.ERR_INVALID_INPUT, f"{name} 必须在 {low}..{high} 之间")
    return value


def _read_handoff_codes(value: Any) -> list[str]:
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


def _request_conflict(request_id: str, detail: str) -> DomainError:
    return DomainError(
        protocol.ERR_REQUEST_CONFLICT,
        f"requestId={request_id!r}：{detail}；请换一个 requestId 重新提交",
    )


@dataclass(frozen=True)
class SettleContext:
    """一次提交从受理到续跑都不变的事实；逐来源处理只读它。

    `fingerprint` 是受理身份（操作者 + 命令 + 每个来源的类型、名称与内容摘要），
    同时作为回执身份：上传引用不参与，同内容换引用重传也能读回同一份回执。
    """

    request_id: str
    actor_id: str
    fingerprint: str
    import_date: str
    received_at: str
    now: datetime


@dataclass(frozen=True)
class SourceFacts:
    """一个批次的固定事实：身份、来源声明、原导入日与接收时刻。

    批次内确认与重试都沿用这些事实——只在原批次里改"这次真的读出来了什么"。
    """

    batch_id: str
    request_id: str
    position: int
    kind: str
    name: str
    source_ref: str
    source_digest: str
    import_date: str
    received_at: str


@dataclass(frozen=True)
class RecordedSource:
    """受理记录里的一份来源，加上这次重新上传的字节（内容已核对过）。

    `position`/`digest` 来自受理记录：身份只看首次受理时固定的事实。
    """

    record: dict[str, Any]
    declaration: SourceDeclaration
    staged: bytes | None

    @property
    def position(self) -> int:
        return int(self.record["position"])

    @property
    def digest(self) -> str:
        return str(self.record["digest"])


class ImportService:
    """一个数据目录一个实例；方法内部只开短事务，不做长事务搬运。"""

    def __init__(self, storage: Storage, catalog: SecurityCatalog, data_dir: Path) -> None:
        self._storage = storage
        self._catalog = catalog
        self._staging_dir = data_dir / "staging"
        self._imports_dir = data_dir / "imports"

    # --- 启动对账 ---

    def prune(self) -> dict[str, int]:
        """只回收写入临时文件和过期暂存。重置后的空库不能证明未引用文件归本插件。"""
        removed_archives = 0
        if self._imports_dir.is_dir() and self._imports_dir.resolve() == self._imports_dir.absolute():
            for entry in self._imports_dir.iterdir():
                if entry.is_file() and re.fullmatch(r"[0-9a-f]{32}\.src\.tmp", entry.name):
                    entry.unlink(missing_ok=True)
                    removed_archives += 1
        removed_staging = 0
        if self._staging_dir.is_dir() and self._staging_dir.resolve() == self._staging_dir.absolute():
            cutoff = time.time() - STAGING_TTL_SECONDS
            for entry in self._staging_dir.iterdir():
                if entry.is_file() and re.fullmatch(r"[0-9a-f]{32}", entry.name) and entry.stat().st_mtime < cutoff:
                    entry.unlink(missing_ok=True)
                    removed_staging += 1
        return {"archives": removed_archives, "staging": removed_staging}

    # --- 受理与执行 ---

    def list_handoffs(self) -> dict[str, Any]:
        return {"sources": store.pending_handoffs(self._storage.connection)}

    def receive_handoff(
        self, *, request_id: str, actor_id: str, fingerprint: str, payload: dict[str, Any], now: datetime
    ) -> dict[str, Any]:
        codes = _read_handoff_codes(payload.get("codes"))
        name = payload.get("source")
        if not isinstance(name, str) or not name.strip() or len(name.strip()) > MAX_SOURCE_NAME:
            raise DomainError(protocol.ERR_INVALID_INPUT, f"交接来源须为 1 至 {MAX_SOURCE_NAME} 字的说明")
        staging_id = f"handoff-{sha256_text(request_id)[:56]}"
        received_at = utc_stamp(now)
        handoff = {"stagingId": staging_id, "name": name.strip(), "codeCount": len(codes), "receivedAt": received_at}
        result = {"requestId": request_id, "handoff": handoff, "nextStep": f"已加入待提交，共 {len(codes)} 个代码。"}
        with self._storage.transaction() as conn:
            if len(store.pending_handoffs(conn)) >= MAX_SOURCES:
                raise DomainError(protocol.ERR_STATE_CONFLICT, "待提交的问财结果已满，请先处理已有来源")
            store.insert_pending_handoff(
                conn, staging_id=staging_id, name=handoff["name"], body="\n".join(codes),
                code_count=len(codes), received_at=received_at,
            )
            Storage.record_receipt_in(
                conn, request_id=request_id, command_name=RECEIVE_HANDOFF, actor_id=actor_id,
                status="committed", created_at=received_at, fingerprint=fingerprint, result=result,
            )
        return result

    def remove_handoffs(
        self, *, request_id: str, actor_id: str, fingerprint: str, payload: dict[str, Any], now: datetime
    ) -> dict[str, Any]:
        staging_ids = payload.get("stagingIds")
        if (
            not isinstance(staging_ids, list) or not 1 <= len(staging_ids) <= MAX_SOURCES
            or any(not isinstance(key, str) or HANDOFF_ID_RE.fullmatch(key) is None for key in staging_ids)
        ):
            raise DomainError(protocol.ERR_INVALID_INPUT, "请选择要移除的问财交接")
        with self._storage.transaction() as conn:
            removed = sum(store.delete_pending_handoff(conn, key) for key in dict.fromkeys(staging_ids))
            result = {"requestId": request_id, "removed": removed, "nextStep": "待提交列表已更新。"}
            Storage.record_receipt_in(
                conn, request_id=request_id, command_name=REMOVE_HANDOFF, actor_id=actor_id,
                status="committed", created_at=utc_stamp(now), fingerprint=fingerprint, result=result,
            )
        return result

    def command_owner(self, request_id: str) -> str | None:
        return store.command_owner(self._storage.connection, request_id)

    def request_state(self, request_id: str) -> dict[str, Any] | None:
        """按 requestId 读回导入受理/批次进度；没有受理记录返回 None。"""
        with self._storage.transaction(read_only=True) as conn:
            accepted = store.get_request(conn, request_id)
            if accepted is None:
                return None
            batches = store.batches_for_request(conn, request_id)
            sources = store.list_sources(conn, request_id)
        return {
            "kind": "import",
            "state": "publishing" if len(batches) < len(sources) else "accepted",
            "importDate": accepted.get("importDate") or accepted.get("import_date"),
            "acceptedSources": len(sources),
            "completedBatches": len(batches),
            "batches": [
                {
                    "batchId": batch.get("batchId"),
                    "status": batch.get("status"),
                    "error": batch.get("error"),
                }
                for batch in batches
            ],
        }

    def submit(
        self,
        *,
        request_id: str,
        actor_id: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        """处理一次 `import.submit`；同身份可重复调用（读回或续跑）。"""
        declarations = self._declarations(payload)
        existing = store.get_request(self._storage.connection, request_id)
        if existing is not None:
            recorded = self._verify_sources(existing, actor_id, declarations)
            accepted = [self._restore_source(source) for source in recorded]
            result = self._settle(
                SettleContext(
                    request_id=request_id,
                    actor_id=actor_id,
                    fingerprint=existing["fingerprint"],
                    import_date=existing["importDate"],
                    received_at=existing["createdAt"],
                    now=now,
                ),
                accepted,
            )
            # 续跑成功后，这次重新上传的暂存副本也可以清理了（原件另有副本）。
            self._delete_staging(accepted)
            return result

        accepted, import_date, received_at = self._accept(
            request_id=request_id,
            actor_id=actor_id,
            declarations=declarations,
            now=now,
        )
        return self._settle(
            SettleContext(
                request_id=request_id,
                actor_id=actor_id,
                fingerprint=self._acceptance_fingerprint(actor_id, accepted),
                import_date=import_date,
                received_at=received_at,
                now=now,
            ),
            accepted,
        )

    def verify_identity(self, request_id: str, actor_id: str, payload: dict[str, Any]) -> None:
        """有回执时的身份核对：按受理摘要判断是不是同一次提交。

        通用请求指纹包含整份入参（含上传引用），而上传引用只是上传位置：同内容换一个
        引用重传必须仍能读回已提交效果。这里只比受理身份，内容变了照样冲突。
        """
        declarations = self._declarations(payload)
        recorded = store.get_request(self._storage.connection, request_id)
        if recorded is None:
            raise _request_conflict(request_id, "已经属于另一次提交")
        self._verify_sources(recorded, actor_id, declarations)

    def _accept(
        self,
        *,
        request_id: str,
        actor_id: str,
        declarations: list[SourceDeclaration],
        now: datetime,
    ) -> tuple[list[AcceptedSource], str, str]:
        """受理：先把原件读到内存（缺一不可），再原子写副本并在同一事务登记。"""
        contents: list[bytes] = []
        handoff_ids: list[str] = []
        total_bytes = 0
        for declaration in declarations:
            key = declaration.staging_id
            if HANDOFF_ID_RE.fullmatch(key):
                handoff = store.get_pending_handoff(self._storage.connection, key)
                if handoff is None:
                    raise DomainError(protocol.ERR_STATE_CONFLICT, "该问财交接已移除或受理，请重新读取待提交来源")
                name, body = handoff
                if declaration.kind != "text" or declaration.name != name:
                    raise DomainError(protocol.ERR_INVALID_INPUT, "问财交接的来源类型或名称与登记信息不一致")
                data = body.encode("utf-8")
                handoff_ids.append(key)
            else:
                staging = self._staging_path(key)
                if not staging.is_file():
                    raise DomainError(
                        protocol.ERR_STAGING_MISSING,
                        f"来源 {declaration.name} 的上传原件已不在（可能已清理）；请重新选择文件后再提交",
                    )
                data = staging.read_bytes()
            if len(data) > MAX_SOURCE_BYTES:
                raise DomainError(
                    protocol.ERR_INVALID_INPUT,
                    f"来源 {declaration.name} 超过 {MAX_SOURCE_BYTES // (1024 * 1024)}MB 上限",
                )
            total_bytes += len(data)
            if total_bytes > MAX_TOTAL_BYTES:
                raise DomainError(
                    protocol.ERR_INVALID_INPUT,
                    f"一次提交的来源总大小超过 {MAX_TOTAL_BYTES // (1024 * 1024)}MB 上限，请分几次提交",
                )
            contents.append(data)

        accepted: list[AcceptedSource] = []
        for position, (declaration, data) in enumerate(zip(declarations, contents)):
            archive_name = source_archive_name(request_id, position)
            self._write_archive(archive_name, data)
            accepted.append(
                AcceptedSource(
                    position=position,
                    declaration=declaration,
                    digest=sha256_bytes(data),
                    archive_name=archive_name,
                    content=data,
                )
            )

        import_date = beijing_day(now)
        created_at = utc_stamp(now)
        fingerprint = self._acceptance_fingerprint(actor_id, accepted)
        with self._storage.transaction() as conn:
            for handoff_id in handoff_ids:
                if not store.delete_pending_handoff(conn, handoff_id):
                    raise DomainError(protocol.ERR_STATE_CONFLICT, "该问财交接已移除或受理，请重新读取待提交来源")
            store.insert_request(
                conn,
                request_id=request_id,
                command=COMMAND_NAME,
                actor_id=actor_id,
                fingerprint=fingerprint,
                import_date=import_date,
                created_at=created_at,
            )
            store.insert_sources(conn, request_id, accepted)
        # 受理事实已落库，原件另有副本：上传暂存可以正常清理。
        self._delete_staging(accepted)
        return accepted, import_date, created_at

    def _verify_sources(
        self, request: dict[str, Any], actor_id: str, declarations: list[SourceDeclaration]
    ) -> list[RecordedSource]:
        """核对重传内容，在清理暂存前记下已验证的新引用。"""
        request_id = request["requestId"]
        if request["command"] != COMMAND_NAME or request["actorId"] != actor_id:
            raise _request_conflict(request_id, "已经属于另一次提交")
        conn = self._storage.connection
        records = store.list_sources(conn, request_id)
        if len(records) != len(declarations):
            raise _request_conflict(request_id, "来源数量与首次受理不一致")
        verified = store.verified_uploads(conn, request_id)
        new_uploads: set[tuple[int, str]] = set()
        sources: list[RecordedSource] = []
        for record, declaration in zip(records, declarations):
            recorded = record["declaration"]
            if (declaration.kind, declaration.name) != (recorded.kind, recorded.name):
                raise _request_conflict(request_id, "来源类型或名称与首次受理不一致")
            if HANDOFF_ID_RE.fullmatch(recorded.staging_id) or HANDOFF_ID_RE.fullmatch(declaration.staging_id):
                if declaration.staging_id != recorded.staging_id:
                    raise _request_conflict(request_id, "问财交接与首次受理不一致")
                sources.append(RecordedSource(record=record, declaration=declaration, staged=None))
                continue
            ref = (record["position"], declaration.staging_id)
            known = declaration.staging_id == recorded.staging_id or ref in verified
            staged = self._staged_bytes(declaration.staging_id)
            if staged is not None:
                if sha256_bytes(staged) != record["digest"]:
                    raise _request_conflict(request_id, "来源内容与首次受理不一致")
                if not known:
                    new_uploads.add(ref)
            elif not known:
                raise _request_conflict(
                    request_id,
                    "这次重新上传的暂存已不在，无法核对内容；请重新选择文件后再提交",
                )
            sources.append(RecordedSource(record=record, declaration=declaration, staged=staged))
        if self._acceptance_fingerprint(actor_id, sources) != request["fingerprint"]:
            raise _request_conflict(request_id, "来源内容或解析参数与首次受理不一致")
        if new_uploads:
            with self._storage.transaction() as write_conn:
                store.record_verified_uploads(write_conn, request_id, new_uploads)
        return sources

    def _restore_source(self, source: RecordedSource) -> AcceptedSource:
        """复原一份来源的内容；丢失、被改写或读不出来的原件只让这一份落成可查的失败。

        请求还没结束时重新上传同一份文件（摘要一致），就用它补回原件继续这一份；
        已经写过回执的请求按原身份只读回结论，不再改动事实。
        """
        record = source.record
        content, error = self._read_archive(record["archiveName"], record["digest"])
        if content is None and source.staged is not None:
            try:
                self._write_archive(record["archiveName"], source.staged)
                content, error = source.staged, None
            except OSError:
                error = "source-unreadable"
        return AcceptedSource(
            position=record["position"],
            declaration=source.declaration,
            digest=record["digest"],
            archive_name=record["archiveName"],
            content=content,
            archive_error=error,
        )

    def _settle(self, context: SettleContext, accepted: list[AcceptedSource]) -> dict[str, Any]:
        """逐来源处理没有批次的来源；最后一个短事务连同回执一起提交。"""
        finished = {
            batch["position"]
            for batch in store.batches_for_request(self._storage.connection, context.request_id)
        }
        pending = [source for source in accepted if source.position not in finished]
        if not pending:
            result = self._result(context.request_id, context.import_date)
            with self._storage.transaction() as conn:
                self._write_receipt(conn, context, result)
            return result
        for index, source in enumerate(pending):
            self._settle_source(context, source, final=index == len(pending) - 1)
        return self._result(context.request_id, context.import_date)

    def _settle_source(self, context: SettleContext, source: AcceptedSource, *, final: bool) -> None:
        """一个来源的短事务：解析在事务外，发布与批次事实在事务内。

        `final` 为真时，回执与这批事实同一事务提交。
        """
        completed_at = utc_stamp(context.now)
        draft, recognized = self._draft_from_source(context, source, completed_at)
        with self._storage.transaction() as conn:
            draft = self._publish_into(conn, draft, recognized)
            store.insert_batch(conn, draft)
            if final:
                self._write_receipt(
                    conn,
                    context,
                    self._result(context.request_id, context.import_date, conn=conn),
                )

    def _draft_from_source(
        self, context: SettleContext, source: AcceptedSource, completed_at: str
    ) -> tuple[BatchDraft, list[Security]]:
        """受理后第一次结算一个来源：链接先停在待确认，其余按声明类型解析。"""
        facts = SourceFacts(
            batch_id=source.batch_id,
            request_id=context.request_id,
            position=source.position,
            kind=source.declaration.kind,
            name=source.declaration.name,
            source_ref=source.archive_name,
            source_digest=source.digest,
            import_date=context.import_date,
            received_at=context.received_at,
        )
        if not source.readable:
            code = source.archive_error or "source-missing"
            return self._draft_from_archive_error(facts, completed_at, code), []
        content = source.content or b""
        if facts.kind == LINK_KIND:
            return self._draft_awaiting_link(facts, completed_at, _decode_link(content, facts.name)), []
        try:
            outcome = self._parse(facts.kind, content, facts.name)
        except Rejected as rejected:
            return self._draft_from_rejection(facts, completed_at, rejected), []
        return self._draft_from_outcome(facts, completed_at, outcome)

    def _publish_into(
        self, conn: sqlite3.Connection, draft: BatchDraft, recognized: list[Security]
    ) -> BatchDraft:
        """发布候选与每日入选，并把发布影响回填到逐股明细（同一事务内）。"""
        if draft.status not in (STATUS_PUBLISHED, STATUS_ALL_UNKNOWN) or not draft.stocks:
            return draft
        published = publish_selections(
            conn,
            securities=recognized,
            batch_id=draft.batch_id,
            import_date=draft.import_date,
            published_at=draft.completed_at or draft.received_at,
            request_id=draft.request_id,
        )
        return replace(
            draft,
            stocks=tuple(
                replace(stock, effect=published.effects.get(stock.security_id or ""))
                if stock.security_id is not None and stock.outcome == OUTCOME_IMPORTED
                else stock
                for stock in draft.stocks
            ),
            new_count=published.counts.new,
            merged_count=published.counts.merged,
            reopened_count=published.counts.reopened,
        )

    def _write_receipt(self, conn: sqlite3.Connection, context: SettleContext, result: dict[str, Any]) -> None:
        """回执与业务事实同事务：调用方必须传入当前事务的连接。"""
        Storage.record_receipt_in(
            conn,
            request_id=context.request_id,
            command_name=COMMAND_NAME,
            actor_id=context.actor_id,
            status="committed",
            created_at=utc_stamp(context.now),
            fingerprint=context.fingerprint,
            result=result,
        )

    def _base_draft(
        self, facts: SourceFacts, completed_at: str, *, resolved: dict[str, Any] | None = None
    ) -> BatchDraft:
        """一个批次的公共事实；具体状态与计数由各自的 `_draft_from_*` 填。"""
        return BatchDraft(
            batch_id=facts.batch_id,
            request_id=facts.request_id,
            position=facts.position,
            kind=facts.kind,
            name=facts.name,
            source_ref=facts.source_ref,
            source_digest=facts.source_digest,
            import_date=facts.import_date,
            received_at=facts.received_at,
            completed_at=completed_at,
            status=STATUS_REJECTED,
            declared_total=None,
            parsed_count=0,
            unique_count=0,
            recognized_count=0,
            skipped_count=0,
            new_count=0,
            merged_count=0,
            reopened_count=0,
            error_code=None,
            error_message=None,
            resolved=resolved or {},
        )

    def _draft_from_archive_error(self, facts: SourceFacts, completed_at: str, code: str) -> BatchDraft:
        return replace(
            self._base_draft(facts, completed_at),
            status=STATUS_REJECTED,
            error_code=code,
            error_message=ARCHIVE_ERRORS[code],
        )

    def _draft_awaiting_link(self, facts: SourceFacts, completed_at: str, url: str) -> BatchDraft:
        """链接来源已受理，但自动读取（工单 04）之前要先把这次结果里的代码补录进来。"""
        return replace(
            self._base_draft(facts, completed_at),
            status=STATUS_AWAITING_CONFIRMATION,
            error_code="link-needs-codes",
            error_message="链接来源需要补录代码后才能发布",
            structure={"kind": LINK_KIND, "url": clip_for_display(url), "mode": "补录"},
            selection={"kind": LINK_KIND, "needs": "codes", "url": clip_for_display(url)},
        )

    def _draft_from_rejection(self, facts: SourceFacts, completed_at: str, rejected: Rejected) -> BatchDraft:
        """需要选择时停在待选择；普通失败落成被拒批次。"""
        selection = rejected.selection()
        return replace(
            self._base_draft(facts, completed_at),
            status=STATUS_AWAITING_SELECTION if selection is not None else STATUS_REJECTED,
            error_code=rejected.code,
            error_message=rejected.message,
            structure=rejected.structure,
            selection=selection,
        )

    def _draft_from_outcome(
        self,
        facts: SourceFacts,
        completed_at: str,
        outcome: ParseOutcome,
        *,
        resolved: dict[str, Any] | None = None,
        extra_structure: dict[str, str] | None = None,
    ) -> tuple[BatchDraft, list[Security]]:
        """把读出来的候选变成待落库的批次事实：真实零结果、无代码、全未识别各自可辨认。"""
        structure = {**outcome.structure, **(extra_structure or {})}
        base = self._base_draft(facts, completed_at, resolved=resolved)
        if outcome.declared_total == 0:
            return (
                replace(
                    base,
                    status=STATUS_EMPTY,
                    declared_total=0,
                    error_code="empty-source",
                    error_message="来源没有任何记录（真实零结果）",
                    structure=structure,
                ),
                [],
            )
        if not outcome.candidates:
            return (
                replace(
                    base,
                    status=STATUS_REJECTED,
                    declared_total=outcome.declared_total,
                    error_code="no-codes",
                    error_message="未从来源中解析出任何股票代码",
                    structure=structure,
                ),
                [],
            )

        stocks, recognized = self._classify(outcome.candidates)
        skipped = sum(1 for stock in stocks if stock.outcome == OUTCOME_SKIPPED)
        all_unknown = not recognized
        return (
            replace(
                base,
                status=STATUS_ALL_UNKNOWN if all_unknown else STATUS_PUBLISHED,
                declared_total=outcome.declared_total,
                parsed_count=len(outcome.candidates),
                unique_count=len(recognized) + skipped,
                recognized_count=len(recognized),
                skipped_count=skipped,
                error_code="all-securities-unknown" if all_unknown else None,
                error_message="未导入任何股票：全部未识别" if all_unknown else None,
                stocks=stocks,
                structure=structure,
            ),
            recognized,
        )

    def _parse(
        self, kind: str, content: bytes, name: str, options: ParseOptions | None = None
    ) -> ParseOutcome:
        """按声明类型解析；解析器之外的意外异常也收敛成该来源的失败。"""
        if kind not in SUPPORTED_KINDS:
            raise UnsupportedFormat(
                f"暂不支持的来源格式 {kind!r}；支持 CSV、文本、XLSX 与链接来源"
            )
        try:
            if kind == "csv":
                return parse_csv(content, source_name=name, options=options)
            if kind == "text":
                return parse_text(content, source_name=name, options=options)
            return parse_xlsx(content, source_name=name, options=options)
        except Rejected:
            raise
        except Exception as error:  # noqa: BLE001 - 解析器意外异常不能拖垮同一请求的其他来源
            raise ParseFailed(f"{name} 读取失败：{type(error).__name__}") from error

    def _classify(
        self, candidates: tuple[ParsedCandidate, ...]
    ) -> tuple[tuple[BatchStock, ...], list[Security]]:
        """按权威证券库识别候选；批次内重复与未识别都保留逐行原因。"""
        stocks: list[BatchStock] = []
        recognized: list[Security] = []
        seen: set[str] = set()
        catalog = self._catalog.copy()
        for index, candidate in enumerate(candidates):
            security = catalog.lookup(candidate.normalized_code, candidate.market)
            identity = security.security_id if security is not None else f"unknown:{candidate.normalized_code}"
            # 回显截断只影响展示：身份仍按全文判定，完整内容以保存的原件为准。
            common = {
                "position": index,
                "label": candidate.position,
                "raw_code": clip_for_display(candidate.raw_code),
                "normalized_code": clip_for_display(candidate.normalized_code),
            }
            if identity in seen:
                stocks.append(
                    BatchStock(**common, outcome=OUTCOME_DUPLICATE, security_id=security.security_id if security else None, reason="批次内重复")
                )
                continue
            seen.add(identity)
            if security is None:
                stocks.append(
                    BatchStock(**common, outcome=OUTCOME_SKIPPED, reason="未在权威证券库中识别")
                )
                continue
            recognized.append(security)
            stocks.append(
                BatchStock(**common, outcome=OUTCOME_IMPORTED, security_id=security.security_id)
            )
        return tuple(stocks), recognized

    # --- 批次内确认与重试 ---

    def resolve(
        self, *, request_id: str, actor_id: str, fingerprint: str, payload: dict[str, Any], now: datetime
    ) -> dict[str, Any]:
        """选工作表、选代码列或补录链接代码：在原批次内继续，沿用原来源与导入日。"""
        batch_id, sheet, column_index, codes = _read_resolve_input(payload)
        return self._act(
            request_id=request_id,
            actor_id=actor_id,
            fingerprint=fingerprint,
            now=now,
            batch_id=batch_id,
            action="resolve",
            sheet=sheet,
            column_index=column_index,
            codes=codes,
        )

    def retry(
        self, *, request_id: str, actor_id: str, fingerprint: str, payload: dict[str, Any], now: datetime
    ) -> dict[str, Any]:
        """从受理时保留的原件重试一个被拒绝的批次。"""
        batch_id = _read_batch_id(payload, field="batchId")
        return self._act(
            request_id=request_id,
            actor_id=actor_id,
            fingerprint=fingerprint,
            now=now,
            batch_id=batch_id,
            action="retry",
            sheet=None,
            column_index=None,
            codes=None,
        )

    def _act(
        self,
        *,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        now: datetime,
        batch_id: str,
        action: str,
        sheet: str | None,
        column_index: int | None,
        codes: str | None,
    ) -> dict[str, Any]:
        """一个批次动作：解析在事务外，批次事实与回执在同一事务里提交。"""
        conn = self._storage.connection
        batch = store.get_batch(conn, batch_id)
        if batch is None:
            raise DomainError(protocol.ERR_NOT_FOUND, f"没有批次 {batch_id!r}")
        _assert_action_state(batch, action)
        source = store.get_source(conn, batch["requestId"], batch["position"])
        if source is None:
            raise DomainError(protocol.ERR_NOT_FOUND, "受理记录里找不到这份来源；请把同一份文件作为新的来源重新提交")
        content, archive_error = self._read_archive(source["archiveName"], source["digest"])
        if content is None:
            raise DomainError(
                protocol.ERR_STATE_CONFLICT,
                _archive_blocked_next_step(archive_error or "source-missing"),
            )

        resolved = dict(batch["resolved"] or {})
        options = dict(resolved.get("options") or {})
        if sheet is not None:
            options["sheet"] = sheet
        if column_index is not None:
            options["code_column"] = column_index
        lines = _code_lines(codes) if codes is not None else []
        if action == "resolve" and batch["kind"] == LINK_KIND and not lines:
            raise DomainError(
                protocol.ERR_INVALID_INPUT, "链接来源需要把这次查询结果里的代码补录进来后才能发布"
            )
        if batch["kind"] != LINK_KIND and lines:
            # 补录只属于链接来源：别的来源必须按它们的原件解析，才能与保留的原件一致。
            raise DomainError(protocol.ERR_INVALID_INPUT, "补录代码只用于链接来源；其他来源请选择工作表或代码列")
        if action == "resolve" and batch["kind"] != LINK_KIND and sheet is None and column_index is None:
            raise DomainError(protocol.ERR_INVALID_INPUT, "需要选择工作表或代码列")
        resolved = _record_step(
            resolved,
            action=action,
            request_id=request_id,
            now=now,
            sheet=sheet,
            column_index=column_index,
            lines=lines,
        )

        facts = SourceFacts(
            batch_id=batch["batchId"],
            request_id=batch["requestId"],
            position=batch["position"],
            kind=batch["kind"],
            name=batch["name"],
            source_ref=batch["sourceRef"],
            source_digest=batch["sourceDigest"],
            import_date=batch["importDate"],
            received_at=batch["receivedAt"],
        )
        completed_at = utc_stamp(now)
        parse_kind = "text" if lines else batch["kind"]
        parse_content = "\n".join(lines).encode("utf-8") if lines else content
        parse_name = f"{batch['name']}（补录代码）" if lines else batch["name"]
        extra = {"supplemented": "true"} if lines else None
        recognized: list[Security] = []
        if action == "retry" and batch["kind"] == LINK_KIND:
            draft = replace(
                self._draft_awaiting_link(facts, completed_at, _decode_link(content, facts.name)),
                resolved=resolved,
            )
        else:
            try:
                outcome = self._parse(parse_kind, parse_content, parse_name, ParseOptions(**options))
            except Rejected as rejected:
                draft = replace(self._draft_from_rejection(facts, completed_at, rejected), resolved=resolved)
            else:
                draft, recognized = self._draft_from_outcome(
                    facts, completed_at, outcome, resolved=resolved, extra_structure=extra
                )

        with self._storage.transaction() as write_conn:
            draft = self._publish_into(write_conn, draft, recognized)
            store.update_batch(write_conn, draft)
            updated = store.get_batch(write_conn, batch_id) or {}
            result = self._action_result(action, request_id, updated)
            Storage.record_receipt_in(
                write_conn,
                request_id=request_id,
                command_name=RETRY_COMMAND if action == "retry" else RESOLVE_COMMAND,
                actor_id=actor_id,
                status="committed",
                created_at=completed_at,
                fingerprint=fingerprint,
                result=result,
            )
        return result

    def _action_result(self, action: str, request_id: str, batch: dict[str, Any]) -> dict[str, Any]:
        """批次动作的回执结果：实际状态、原导入日与下一步；逐股明细另行读取。"""
        summary = {**self._summary(batch), "selection": batch["selection"] or None, "resolved": batch["resolved"] or {}}
        return {
            "action": action,
            "requestId": request_id,
            "batchId": batch["batchId"],
            "importDate": batch["importDate"],
            "outcome": "awaiting" if batch["status"] in AWAITING_STATUSES else "resolved",
            "batch": summary,
            "nextStep": summary["nextStep"],
        }

    # --- 读取 ---

    def list_batches(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        payload = payload or {}
        limit = _require_int(
            payload.get("limit"),
            name="limit",
            low=1,
            high=MAX_RECENT_BATCHES,
            default=DEFAULT_LIMIT_BATCHES,
        )
        offset = _require_int(payload.get("offset"), name="offset", low=0, high=1_000_000, default=0)
        batches, total = store.list_batches(self._storage.connection, limit, offset)
        return {"batches": [self._summary(batch) for batch in batches], "total": total, "limit": limit, "offset": offset}

    def batch_detail(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        payload = payload or {}
        batch_id = payload.get("batchId")
        if not isinstance(batch_id, str) or not batch_id:
            raise DomainError(protocol.ERR_INVALID_INPUT, "batchId 必须是非空字符串")
        batch = store.get_batch(self._storage.connection, batch_id)
        if batch is None:
            raise DomainError(protocol.ERR_NOT_FOUND, f"没有批次 {batch_id!r}")
        limit = _require_int(
            payload.get("limit"), name="limit", low=1, high=MAX_STOCK_PAGE, default=DEFAULT_STOCK_PAGE
        )
        offset = _require_int(
            payload.get("offset"), name="offset", low=0, high=1_000_000, default=0
        )
        stocks, total = store.batch_stocks(self._storage.connection, batch_id, limit, offset)
        names = self._catalog.names_for([stock.security_id for stock in stocks if stock.security_id])
        detail = self._summary(batch)
        detail["stocks"] = [
            {
                "label": stock.label,
                "rawCode": clip_for_display(stock.raw_code),
                "normalizedCode": clip_for_display(stock.normalized_code),
                "outcome": stock.outcome,
                "securityId": stock.security_id,
                "code": (stock.security_id or "").partition(".")[0] or None,
                "exchange": (stock.security_id or "").partition(".")[2] or None,
                "name": names.get(stock.security_id or "", ""),
                "reason": stock.reason,
                "effect": stock.effect,
            }
            for stock in stocks
        ]
        detail["stockTotal"] = total
        detail["limit"] = limit
        detail["offset"] = offset
        # 待选择/待确认的选项与最小预览、以及已经确认过的实际选择，只在明细里给出。
        detail["selection"] = batch["selection"] or None
        detail["resolved"] = batch["resolved"] or {}
        return detail

    def research_batch(self, payload: dict[str, Any]) -> dict[str, Any]:
        batch_id = _read_batch_id(payload)
        as_of = payload.get("asOf")
        try:
            day = datetime.strptime(as_of, "%Y-%m-%d")
            if day.date().isoformat() != as_of:
                raise ValueError()
            cutoff = utc_stamp(day.replace(tzinfo=BEIJING) + timedelta(days=1))
        except (TypeError, ValueError, OverflowError) as exc:
            raise DomainError(protocol.ERR_INVALID_INPUT, "asOf 必须是 YYYY-MM-DD") from exc
        ids = payload.get("securityIds")
        if not isinstance(ids, list) or not ids or any(not isinstance(item, str) for item in ids):
            raise DomainError(protocol.ERR_INVALID_INPUT, "需要已授权的证券范围")
        offset = _require_int(payload.get("offset"), name="offset", low=0, high=1_000_000, default=0)
        limit = _require_int(payload.get("limit"), name="limit", low=1, high=100, default=20)
        conn = self._storage.connection
        batch = store.get_batch(conn, batch_id)
        rows, total = store.research_members(conn, batch_id, ids, cutoff, limit, offset)
        if batch is None or total == 0:
            raise DomainError(protocol.ERR_NOT_FOUND, "该批次在请求时点没有已授权的导入证券")
        names = self._catalog.names_for([row["security_id"] for row in rows])
        return {
            "batchId": batch_id, "name": batch["name"], "importDate": batch["importDate"],
            "receivedAt": batch["receivedAt"], "sourceDigest": batch["sourceDigest"],
            "asOf": as_of, "timeZone": "Asia/Shanghai",
            "total": total, "offset": offset, "limit": limit,
            "nextOffset": offset + len(rows) if offset + len(rows) < total else None,
            "items": [
                {
                    "securityId": row["security_id"], "name": names.get(row["security_id"], ""),
                    "selectedAt": row["created_at"], "classification": (
                        {"state": row["to_state"], "before": row["from_state"], "action": row["action"],
                         "actedAt": row["acted_at"], "requestId": row["request_id"]}
                        if row["acted_at"] else None
                    ),
                    "pendingSince": row["created_at"] if not row["acted_at"]
                    and row["first_seen_at"] == row["created_at"] else None,
                    "historyGap": "no-recorded-classification-by-as-of" if not row["acted_at"]
                    and row["first_seen_at"] != row["created_at"] else None,
                }
                for row in rows
            ],
        }

    def list_requests(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        payload = payload or {}
        limit = _require_int(
            payload.get("limit"),
            name="limit",
            low=1,
            high=MAX_LIMIT_REQUESTS,
            default=DEFAULT_LIMIT_REQUESTS,
        )
        conn = self._storage.connection
        requests: list[dict[str, Any]] = []
        for row in store.incomplete_requests(conn, limit):
            batches = {batch["position"]: batch for batch in store.batches_for_request(conn, row["requestId"])}
            sources = []
            for record in store.list_sources(conn, row["requestId"]):
                batch = batches.get(record["position"])
                sources.append(
                    {
                        "position": record["position"],
                        "kind": record["declaration"].kind,
                        "name": record["declaration"].name,
                        "stagingId": record["declaration"].staging_id,
                        "contentDigest": record["digest"],
                        "batchId": batch["batchId"] if batch else None,
                        "status": batch["status"] if batch else "unfinished",
                    }
                )
            unfinished = sum(1 for source in sources if source["batchId"] is None)
            requests.append(
                {
                    **row,
                    "sources": sources,
                    "nextStep": (
                        f"还有 {unfinished} 个来源没有结束；用原 requestId 继续会从没有批次的来源接着处理。"
                        if unfinished
                        else "所有来源都已有批次结果；再提交一次会补写回执并读回结果。"
                    ),
                }
            )
        return {"requests": requests, "total": len(requests)}


    # --- 结果形状 ---

    def _result(
        self, request_id: str, import_date: str, *, conn: sqlite3.Connection | None = None
    ) -> dict[str, Any]:
        connection = conn if conn is not None else self._storage.connection
        batches = store.batches_for_request(connection, request_id)
        accepted = store.list_sources(connection, request_id)
        return {
            "requestId": request_id,
            "importDate": import_date,
            "sources": [self._summary(batch) for batch in batches],
            "complete": len(batches) == len(accepted),
            "nextStep": _request_next_step(batches, len(accepted)),
        }

    def _summary(self, batch: dict[str, Any]) -> dict[str, Any]:
        return {
            "batchId": batch["batchId"],
            "requestId": batch["requestId"],
            "position": batch["position"],
            "kind": batch["kind"],
            "name": batch["name"],
            "status": batch["status"],
            "importDate": batch["importDate"],
            "receivedAt": batch["receivedAt"],
            "completedAt": batch["completedAt"],
            "sourceRef": batch["sourceRef"],
            "sourceDigest": batch["sourceDigest"],
            "readAs": batch["readAs"],
            "counts": {
                "declared": batch["declaredTotal"],
                "parsed": batch["parsedCount"],
                "unique": batch["uniqueCount"],
                "recognized": batch["recognizedCount"],
                "skipped": batch["skippedCount"],
                "new": batch["newCount"],
                "merged": batch["mergedCount"],
                "reopened": batch["reopenedCount"],
            },
            "error": (
                None
                if batch["errorCode"] is None
                else {"code": batch["errorCode"], "message": batch["errorMessage"] or ""}
            ),
            "detailAvailable": batch["parsedCount"] > 0,
            # 只有"原件暂时读不出来"这类环境问题值得从原件重试；解析/解码失败重试也是同一个结论，
            # 原件丢失或被改写则只能作为新的来源重新提交。
            "retryable": batch["status"] == STATUS_REJECTED and batch["errorCode"] == "source-unreadable",
            "nextStep": _batch_next_step(batch),
        }

    # --- 文件 ---

    def _staging_path(self, staging_id: str) -> Path:
        if not STAGING_ID_RE.match(staging_id):
            raise DomainError(protocol.ERR_INVALID_INPUT, "stagingId 不合法")
        return self._staging_dir / staging_id

    def _staged_bytes(self, staging_id: str) -> bytes | None:
        """这次提交里重新上传的字节；暂存已清理（续跑常态）时为 None。"""
        path = self._staging_path(staging_id)
        return path.read_bytes() if path.is_file() else None

    def _write_archive(self, archive_name: str, data: bytes) -> None:
        """先写同目录临时文件再替换：崩溃不会留下半份原件。"""
        self._imports_dir.mkdir(parents=True, exist_ok=True)
        target = self._imports_dir / archive_name
        temporary = target.with_name(f"{target.name}.tmp")
        temporary.write_bytes(data)
        os.replace(temporary, target)

    def _read_archive(self, archive_name: str, expected_digest: str) -> tuple[bytes | None, str | None]:
        """读原件；丢了、被改写或读不出来都只影响这一份，不抛到整次请求。

        返回 `(内容, 不可用原因)`：能读时原因为 None；文件被占用、权限不足等
        `OSError` 按 `source-unreadable` 处理（Windows 上另一个进程独占打开就会这样）。
        """
        if not ARCHIVE_NAME_RE.match(archive_name or ""):
            return None, "source-missing"
        path = self._imports_dir / archive_name
        try:
            content = path.read_bytes()
        except FileNotFoundError:
            return None, "source-missing"
        except OSError:
            return None, "source-unreadable"
        if sha256_bytes(content) != expected_digest:
            return None, "source-corrupt"
        return content, None

    def _delete_staging(self, sources: list[AcceptedSource]) -> None:
        for source in sources:
            if HANDOFF_ID_RE.fullmatch(source.declaration.staging_id):
                continue
            try:
                (self._staging_dir / source.declaration.staging_id).unlink(missing_ok=True)
            except OSError:
                # 清理失败不影响已受理事实；启动对账会再清一次。
                pass

    # --- 身份 ---

    def _acceptance_fingerprint(
        self, actor_id: str, sources: Sequence[AcceptedSource | RecordedSource]
    ) -> str:
        """受理身份：操作者 + 命令 + 每个来源的类型、名称与内容摘要。

        上传暂存引用（stagingId）不参与身份——它只是上传位置，换一个引用重传同样的内容
        不算"换了来源"；内容摘要变了才算。
        """
        return sha256_text(
            canonical_json(
                {
                    "actorId": actor_id,
                    "command": COMMAND_NAME,
                    "sources": [
                        {
                            "position": source.position,
                            "kind": source.declaration.kind,
                            "name": source.declaration.name,
                            "digest": source.digest,
                        }
                        for source in sources
                    ],
                }
            )
        )

    def _declarations(self, payload: dict[str, Any]) -> list[SourceDeclaration]:
        raw_sources = payload.get("sources")
        if not isinstance(raw_sources, list) or not raw_sources:
            raise DomainError(protocol.ERR_INVALID_INPUT, "sources 必须是至少包含 1 个来源的数组")
        if len(raw_sources) > MAX_SOURCES:
            raise DomainError(protocol.ERR_INVALID_INPUT, f"一次最多提交 {MAX_SOURCES} 个来源")
        declarations: list[SourceDeclaration] = []
        for raw in raw_sources:
            if not isinstance(raw, dict):
                raise DomainError(protocol.ERR_INVALID_INPUT, "sources 的每一项必须是对象")
            kind = raw.get("kind")
            name = raw.get("name")
            staging_id = raw.get("stagingId")
            if not isinstance(kind, str) or not KIND_RE.match(kind):
                raise DomainError(protocol.ERR_INVALID_INPUT, "来源 kind 不合法")
            if not isinstance(name, str) or not name.strip() or len(name) > MAX_SOURCE_NAME:
                raise DomainError(protocol.ERR_INVALID_INPUT, f"来源名称必须是 1..{MAX_SOURCE_NAME} 个字符的字符串")
            if not isinstance(staging_id, str) or not STAGING_ID_RE.match(staging_id):
                raise DomainError(protocol.ERR_INVALID_INPUT, "来源 stagingId 不合法")
            declarations.append(
                SourceDeclaration(kind=kind, name=name.strip(), staging_id=staging_id)
            )
        if len({declaration.staging_id for declaration in declarations}) != len(declarations):
            raise DomainError(protocol.ERR_INVALID_INPUT, "同一个上传原件不能在一个请求里重复引用")
        return declarations


def _decode_link(content: bytes, name: str) -> str:
    """链接来源的原件就是那一行 URL；解不开时留空，由界面提示重新提交。"""
    try:
        return decode_bytes(content).text.strip()
    except Rejected:
        return ""


def _code_lines(codes: str) -> list[str]:
    """补录/交接的代码行：去掉空行与首尾空白；前导零原样保留。"""
    return [line.strip() for line in codes.replace("\r\n", "\n").splitlines() if line.strip()]


def _read_batch_id(payload: dict[str, Any], *, field: str = "batchId") -> str:
    value = payload.get(field)
    if not isinstance(value, str) or not value:
        raise DomainError(protocol.ERR_INVALID_INPUT, f"{field} 必须是非空字符串")
    return value


def _read_resolve_input(payload: dict[str, Any]) -> tuple[str, str | None, int | None, str | None]:
    """确认动作的入参：批次身份 + 工作表名 / 代码列下标 / 补录代码（三者至少一个）。"""
    batch_id = _read_batch_id(payload)
    sheet = payload.get("sheet")
    if sheet is not None and (not isinstance(sheet, str) or not sheet.strip()):
        raise DomainError(protocol.ERR_INVALID_INPUT, "sheet 必须是非空字符串（工作表名）")
    column_index = payload.get("columnIndex")
    if column_index is not None:
        if isinstance(column_index, bool) or not isinstance(column_index, int) or not 0 <= column_index <= 1_000:
            raise DomainError(protocol.ERR_INVALID_INPUT, "columnIndex 必须是 0 起、不超过 1000 的整数")
    codes = payload.get("codes")
    if codes is not None:
        if not isinstance(codes, str) or not codes.strip():
            raise DomainError(protocol.ERR_INVALID_INPUT, "codes 必须是非空字符串")
        if len(codes) > MAX_SUPPLEMENT_CHARS:
            raise DomainError(protocol.ERR_INVALID_INPUT, f"补录代码最多 {MAX_SUPPLEMENT_CHARS} 个字符")
        if len(_code_lines(codes)) > MAX_CODE_LINES:
            raise DomainError(protocol.ERR_INVALID_INPUT, f"补录代码最多 {MAX_CODE_LINES} 行")
    return batch_id, (sheet.strip() if isinstance(sheet, str) else None), column_index, codes


def _assert_action_state(batch: dict[str, Any], action: str) -> None:
    """只有待选择/待确认的批次可以确认，只有被拒绝的批次可以从原件重试。"""
    if action == "retry":
        if batch["status"] != STATUS_REJECTED:
            raise DomainError(
                protocol.ERR_STATE_CONFLICT,
                f"批次当前状态为 {batch['status']}；只有被拒绝的批次可以从保留的原件重试",
            )
        return
    if batch["status"] not in AWAITING_STATUSES:
        raise DomainError(
            protocol.ERR_STATE_CONFLICT,
            f"批次当前状态为 {batch['status']}；只有待选择或待确认的批次需要确认",
        )


def _record_step(
    resolved: dict[str, Any],
    *,
    action: str,
    request_id: str,
    now: datetime,
    sheet: str | None,
    column_index: int | None,
    lines: list[str],
) -> dict[str, Any]:
    """把这次的实际选择记到批次上：选项累积，步骤只留最近几次（一帧装得下）。"""
    options = dict(resolved.get("options") or {})
    if sheet is not None:
        options["sheet"] = sheet
    if column_index is not None:
        options["code_column"] = column_index
    step: dict[str, Any] = {"action": action, "at": utc_stamp(now), "requestId": request_id}
    if sheet is not None:
        step["sheet"] = sheet
    if column_index is not None:
        step["codeColumn"] = column_index
    if lines:
        step["codeLines"] = len(lines)
        step["codesDigest"] = sha256_text(canonical_json(lines))[:12]
    steps = (list(resolved.get("steps") or []) + [step])[-MAX_RESOLVE_STEPS:]
    return {"options": options, "steps": steps}


def _batch_next_step(batch: dict[str, Any]) -> str:
    """批次结果页的下一步：每句话都要说清现在是什么、用户能做什么。"""
    status = batch["status"]
    if status == STATUS_PUBLISHED:
        return (
            f"已发布 {batch['recognizedCount']} 只"
            f"（新增 {batch['newCount']}、合并 {batch['mergedCount']}、重新归类 {batch['reopenedCount']}）；"
            "可以查看逐股明细，或点「开始归类」。"
        )
    if status == STATUS_EMPTY:
        return "来源里没有任何记录（真实零结果）；这个来源不用处理，可以继续提交其他来源。"
    if status == STATUS_ALL_UNKNOWN:
        return "来源里的代码都不在权威证券名单中；核对代码列后重新选择文件提交。"
    if status == STATUS_AWAITING_CONFIRMATION:
        return (
            "链接来源已受理，链接本身保存在原件里；"
            "把这次查询结果里的代码补录进来并确认后，会按原导入日期发布。"
        )
    if status == STATUS_AWAITING_SELECTION:
        return f"{batch['errorMessage']}；在批次里确认工作表或代码列后会原批次继续，沿用原来源与导入日。"
    if batch["errorCode"] == "source-unreadable":
        return (
            f"{batch['errorMessage']}；关掉占用这份文件的程序后，可以从原件重试这一份，"
            "其他来源不受影响。"
        )
    if batch["errorCode"] in ARCHIVE_ERRORS:
        return _archive_next_step(batch["errorCode"], batch["errorMessage"])
    return f"{batch['errorMessage']}；这个来源没有发布，修正来源后用新的请求重新选择文件提交。"


def _archive_blocked_next_step(code: str) -> str:
    """原件读不出来时的下一步：能就地解决的就地解决，不能的重新提交。"""
    if code == "source-unreadable":
        return f"{ARCHIVE_ERRORS[code]}；关掉占用这份文件的程序后再重试这个批次，其他来源不受影响"
    return f"{ARCHIVE_ERRORS[code]}；用新的请求重新选择同一份文件导入这一份即可，其他来源不受影响"


def _archive_next_step(code: str, message: str) -> str:
    if code == "source-unreadable":
        return (
            f"{message}；关掉占用这份文件的程序后，可以从原件重试这一份，"
            "这次提交的其他来源不受影响。"
        )
    # 失败批次已结算，按原身份重放只会读回这条结论。
    return (
        f"{message}；重新选择同一份文件、在导入页重新提交（新的请求），"
        "就会把这一份导入进来，其他来源已经结束、不受影响。"
    )


def _request_next_step(batches: list[dict[str, Any]], accepted_count: int) -> str:
    """整次提交的一句话结论。"""
    if len(batches) < accepted_count:
        return f"{accepted_count - len(batches)} 个来源还没有结果；用原 requestId 重试会从这些来源接着处理。"
    labels = (
        (STATUS_PUBLISHED, "已发布"),
        (STATUS_EMPTY, "真实零结果"),
        (STATUS_ALL_UNKNOWN, "全部未识别"),
        (STATUS_REJECTED, "被拒绝"),
        (STATUS_AWAITING_SELECTION, "待选择代码列"),
        (STATUS_AWAITING_CONFIRMATION, "待确认"),
    )
    tallies: dict[str, int] = {}
    for batch in batches:
        tallies[batch["status"]] = tallies.get(batch["status"], 0) + 1
    parts = [f"{tallies.get(status, 0)} 个{label}" for status, label in labels if tallies.get(status, 0)]
    summary = "、".join(parts) if parts else "没有来源"
    return f"{accepted_count} 个来源已结束：{summary}。"

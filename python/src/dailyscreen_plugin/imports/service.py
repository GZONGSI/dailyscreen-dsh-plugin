"""导入服务：受理 → 解析 → 识别 → 逐来源短事务发布 → 回执。

关键契约（见 `.scratch/2026-11-10-first-release/spec.md#写入与恢复契约`）：
- 受理先于任何批次：固定请求身份、操作者、北京时间导入日与每个来源的内容摘要，
  原件复制到 `imports/<批次身份>.src`，之后上传暂存可以正常清理；
- 每来源独立成批、各自一个短事务；一个来源失败（含原件丢失或被改写）不影响同一请求的其他来源；
- 回执与最后一批业务事实同事务提交；响应丢失后按原 requestId 读回或续跑；
- 同身份换命令、操作者、内容或解析参数返回 `request-conflict`；身份只看受理摘要，
  上传暂存引用只是上传位置，同内容换一个引用重传仍算同一次提交。
"""

from __future__ import annotations

import os
import re
import sqlite3
import time
from dataclasses import dataclass, replace
from datetime import datetime
from pathlib import Path
from typing import Any, Sequence

from .. import protocol
from ..domain import DomainError, canonical_json, sha256_bytes, sha256_text
from ..securities import Security, SecurityCatalog
from ..storage import Storage
from ..timekit import beijing_day, utc_stamp
from . import store
from .csv_parser import parse_csv
from .errors import AmbiguousColumns, ParseFailed, Rejected, UnsupportedFormat
from .models import (
    DEFAULT_STOCK_PAGE,
    MAX_MESSAGE_CHARS,
    MAX_RECENT_BATCHES,
    MAX_SOURCE_BYTES,
    MAX_SOURCES,
    MAX_STOCK_PAGE,
    MAX_TOTAL_BYTES,
    OUTCOME_DUPLICATE,
    OUTCOME_IMPORTED,
    OUTCOME_SKIPPED,
    STATUS_ALL_UNKNOWN,
    STATUS_AWAITING_SELECTION,
    STATUS_EMPTY,
    STATUS_PUBLISHED,
    STATUS_REJECTED,
    AcceptedSource,
    BatchDraft,
    BatchStock,
    ParseOutcome,
    ParsedCandidate,
    SourceDeclaration,
    clip_for_display,
    clip_read_as,
)
from .publishing import publish_selections

COMMAND_NAME = "import.submit"

#: 上传暂存 id 与原件文件名的形状：都是数据目录里的普通文件名，不接受路径。
STAGING_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
ARCHIVE_NAME_RE = re.compile(r"^[0-9a-f]{32}\.src$")
KIND_RE = re.compile(r"^[a-z][a-z0-9-]{0,19}$")

#: 本版本实际能解析的来源类型；其余按格式不支持落成被拒批次（后续工单补齐）。
SUPPORTED_KINDS = ("csv",)

#: 上传暂存超过这个时长仍未受理，视为遗留文件。
STAGING_TTL_SECONDS = 24 * 60 * 60

MAX_SOURCE_NAME = 200
MAX_LIMIT_CANDIDATES = 200
DEFAULT_LIMIT_BATCHES = 20
DEFAULT_LIMIT_CANDIDATES = 50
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
        """启动对账：清掉没有被受理记录引用的原件，以及过期的上传暂存。"""
        removed_archives = 0
        if self._imports_dir.is_dir():
            referenced = store.archive_names(self._storage.connection)
            for entry in self._imports_dir.iterdir():
                if entry.is_file() and entry.name not in referenced:
                    entry.unlink(missing_ok=True)
                    removed_archives += 1
        removed_staging = 0
        if self._staging_dir.is_dir():
            cutoff = time.time() - STAGING_TTL_SECONDS
            for entry in self._staging_dir.iterdir():
                if entry.is_file() and entry.stat().st_mtime < cutoff:
                    entry.unlink(missing_ok=True)
                    removed_staging += 1
        return {"archives": removed_archives, "staging": removed_staging}

    # --- 受理与执行 ---

    def command_owner(self, request_id: str) -> str | None:
        return store.command_owner(self._storage.connection, request_id)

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
        total_bytes = 0
        for declaration in declarations:
            staging = self._staging_path(declaration.staging_id)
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
        content, error = self._read_archive(record["archiveName"])
        if content is not None and sha256_bytes(content) != record["digest"]:
            content, error = None, "source-corrupt"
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
        draft, recognized = self._draft(context, source, completed_at)
        with self._storage.transaction() as conn:
            published = publish_selections(
                conn,
                securities=recognized,
                batch_id=draft.batch_id,
                import_date=context.import_date,
                published_at=completed_at,
            )
            draft = replace(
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
            store.insert_batch(conn, draft)
            if final:
                self._write_receipt(
                    conn,
                    context,
                    self._result(context.request_id, context.import_date, conn=conn),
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

    def _draft(
        self,
        context: SettleContext,
        source: AcceptedSource,
        completed_at: str,
    ) -> tuple[BatchDraft, list[Security]]:
        """把来源内容变成待落库的批次事实；解析与识别都在事务外完成。"""
        common = {
            "batch_id": source.batch_id,
            "request_id": context.request_id,
            "position": source.position,
            "kind": source.declaration.kind,
            "name": source.declaration.name,
            "source_ref": source.archive_name,
            "source_digest": source.digest,
            "import_date": context.import_date,
            "received_at": context.received_at,
            "completed_at": completed_at,
        }
        empty_counts: dict[str, Any] = {
            "declared_total": None,
            "parsed_count": 0,
            "unique_count": 0,
            "recognized_count": 0,
            "skipped_count": 0,
            "new_count": 0,
            "merged_count": 0,
            "reopened_count": 0,
        }

        if not source.readable:
            code = source.archive_error or "source-missing"
            return (
                BatchDraft(
                    **common,
                    **empty_counts,
                    status=STATUS_REJECTED,
                    error_code=code,
                    error_message=ARCHIVE_ERRORS[code],
                ),
                [],
            )

        try:
            outcome = self._parse(source)
        except Rejected as rejected:
            return (
                BatchDraft(
                    **common,
                    **empty_counts,
                    status=STATUS_AWAITING_SELECTION if isinstance(rejected, AmbiguousColumns) else STATUS_REJECTED,
                    error_code=rejected.code,
                    error_message=rejected.message,
                    structure=rejected.structure,
                ),
                [],
            )

        if outcome.declared_total == 0:
            return (
                BatchDraft(
                    **common,
                    **{**empty_counts, "declared_total": 0},
                    status=STATUS_EMPTY,
                    error_code="empty-source",
                    error_message="来源没有任何记录（真实零结果）",
                    structure=outcome.structure,
                ),
                [],
            )
        if not outcome.candidates:
            return (
                BatchDraft(
                    **common,
                    **{**empty_counts, "declared_total": outcome.declared_total},
                    status=STATUS_REJECTED,
                    error_code="no-codes",
                    error_message="未从来源中解析出任何股票代码",
                    structure=outcome.structure,
                ),
                [],
            )

        stocks, recognized = self._classify(outcome.candidates)
        skipped = sum(1 for stock in stocks if stock.outcome == OUTCOME_SKIPPED)
        all_unknown = not recognized
        return (
            BatchDraft(
                **common,
                **{
                    **empty_counts,
                    "declared_total": outcome.declared_total,
                    "parsed_count": len(outcome.candidates),
                    "unique_count": len(recognized) + skipped,
                    "recognized_count": len(recognized),
                    "skipped_count": skipped,
                },
                status=STATUS_ALL_UNKNOWN if all_unknown else STATUS_PUBLISHED,
                error_code="all-securities-unknown" if all_unknown else None,
                error_message="未导入任何股票：全部未识别" if all_unknown else None,
                stocks=stocks,
                structure=outcome.structure,
            ),
            recognized,
        )

    def _parse(self, source: AcceptedSource) -> ParseOutcome:
        """按声明类型解析；解析器之外的意外异常也收敛成该来源的失败。"""
        kind = source.declaration.kind
        if kind not in SUPPORTED_KINDS:
            raise UnsupportedFormat(
                f"暂不支持的来源格式 {kind!r}；本版本先支持 CSV（文本、XLSX 与链接在后续工单提供）"
            )
        try:
            return parse_csv(source.content or b"", source_name=source.declaration.name)
        except Rejected:
            raise
        except Exception as error:  # noqa: BLE001 - 解析器意外异常不能拖垮同一请求的其他来源
            raise ParseFailed(f"{source.declaration.name} 读取失败：{type(error).__name__}") from error

    def _classify(
        self, candidates: tuple[ParsedCandidate, ...]
    ) -> tuple[tuple[BatchStock, ...], list[Security]]:
        """按权威证券库识别候选；批次内重复与未识别都保留逐行原因。"""
        stocks: list[BatchStock] = []
        recognized: list[Security] = []
        seen: set[str] = set()
        for index, candidate in enumerate(candidates):
            security = self._catalog.lookup(candidate.normalized_code, candidate.market)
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
        return detail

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

    def candidate_queue(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        payload = payload or {}
        limit = _require_int(
            payload.get("limit"),
            name="limit",
            low=1,
            high=MAX_LIMIT_CANDIDATES,
            default=DEFAULT_LIMIT_CANDIDATES,
        )
        offset = _require_int(payload.get("offset"), name="offset", low=0, high=1_000_000, default=0)
        rows, total = store.candidate_rows(self._storage.connection, limit, offset)
        names = self._catalog.names_for([row["securityId"] for row in rows])
        items = []
        for row in rows:
            security_id = row["securityId"]
            code, _, exchange = security_id.partition(".")
            items.append(
                {
                    **row,
                    "code": code,
                    "exchange": exchange,
                    "name": names.get(security_id, ""),
                }
            )
        return {"items": items, "total": total, "limit": limit, "offset": offset}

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

    def _read_archive(self, archive_name: str) -> tuple[bytes | None, str | None]:
        """读原件；丢了、被改写或读不出来都只影响这一份，不抛到整次请求。

        返回 `(内容, 不可用原因)`：能读时原因为 None；文件被占用、权限不足等
        `OSError` 按 `source-unreadable` 处理（Windows 上另一个进程独占打开就会这样）。
        """
        if not ARCHIVE_NAME_RE.match(archive_name or ""):
            return None, "source-missing"
        path = self._imports_dir / archive_name
        try:
            return path.read_bytes(), None
        except FileNotFoundError:
            return None, "source-missing"
        except OSError:
            return None, "source-unreadable"

    def _delete_staging(self, sources: list[AcceptedSource]) -> None:
        for source in sources:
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
    if status == STATUS_AWAITING_SELECTION:
        return f"{batch['errorMessage']}；请只保留一列股票代码后重新提交。"
    if batch["errorCode"] in ARCHIVE_ERRORS:
        return _archive_next_step(batch["errorCode"], batch["errorMessage"])
    return f"{batch['errorMessage']}；这个来源没有发布，修正后重新选择文件提交。"


def _archive_next_step(code: str, message: str) -> str:
    if code == "source-unreadable":
        return (
            f"{message}；先关掉占用这份文件的程序，再重新选择同一份文件提交，"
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
    )
    tallies: dict[str, int] = {}
    for batch in batches:
        tallies[batch["status"]] = tallies.get(batch["status"], 0) + 1
    parts = [f"{tallies.get(status, 0)} 个{label}" for status, label in labels if tallies.get(status, 0)]
    summary = "、".join(parts) if parts else "没有来源"
    return f"{accepted_count} 个来源已结束：{summary}。"

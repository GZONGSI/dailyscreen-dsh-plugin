"""Research 服务：固定输入快照、结构化成果版本、比较与精确选区续谈。

职责边界（见 docs/architecture.md 第 6 节与 ADR 0001）：

- 固定输入保存采集时点已保存的规范序列、统计口径、覆盖/缺失、单位、来源与版本；
  之后的行情更新、筛选变化不改变已发布内容。
- 成果正文、论断、图表数据与数据引用在采用时一起固定；版本文件先完整写入暂存位置，
  再原子发布到固定路径，最后登记索引与回执。发布意图落库后再发布文件，重启时能
  区分「已发布未登记」「未发布」和「响应丢失」。
- 选区身份是「成果 + 版本 + 对象稳定标识」，不是标题或行号位置；精确续谈通过 05
  的交付契约把解析出的选区交给指定原生会话，实际发送仍由用户完成。

本模块不执行任意脚本，也不承诺复算；编辑模型生成的正文只在采用时校验结构与引用。
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import sqlite3
from datetime import date
from pathlib import Path
from typing import Any, Protocol

from .. import protocol
from ..collaboration import store as collaboration_store
from ..collaboration.service import COMMAND_DELIVER, CollaborationService
from ..domain import DomainError, canonical_json, request_fingerprint, sha256_bytes, sha256_text
from ..market import models as market_models
from ..market.service import MarketService
from ..securities import SecurityCatalog
from ..storage import Storage
from ..timekit import utc_stamp
from . import models, store

COMMAND_CAPTURE = "research.capture"
COMMAND_ADOPT = "research.artifact.adopt"
COMMAND_FOLLOWUP = "research.followup"

READ_SNAPSHOTS = "research.snapshots"
READ_SNAPSHOT = "research.snapshot"
READ_SNAPSHOT_DATA = "research.snapshot.data"
READ_ARTIFACTS = "research.artifacts"
READ_ARTIFACT = "research.artifact"
READ_SELECTION = "research.selection"
READ_COMPARE = "research.compare"

#: 成果文件读取的硬上限；数据文件超过它说明数据目录被替换或损坏。
MAX_DATA_FILE_BYTES = 64 * 1024 * 1024
#: 对照视图里每张图保留的行数；更多行在各版本阅读入口查看。
COMPARE_CHART_ROWS = 40
#: 重启清理未发布暂存的宽限期。
STAGING_TTL_SECONDS = 24 * 60 * 60

_SNAPSHOT_NEXT_STEP = "在「成果」页把固定输入交给指定会话，由会话基于它采用结构化成果。"
_ARTIFACT_NEXT_STEP = "可在「成果」页切换版本、比较两版，或把某张图/某条论断/某行数据交给会话续谈。"


class ArtifactMethodBinder(Protocol):
    """成果采用时核对共享方法/知识引用的窄接口；由 KnowledgeService 实现。"""

    def bind_artifact_methods(
        self, actor: object, methods: list[dict[str, Any]]
    ) -> list[dict[str, Any]]: ...


class ResearchService:
    """一个数据目录一个实例；文件与 SQLite 索引由同一个 worker 串行维护。"""

    def __init__(
        self,
        storage: Storage,
        catalog: SecurityCatalog,
        market: MarketService,
        clock,
        *,
        data_dir: Path,
        collaboration: CollaborationService,
    ) -> None:
        self._storage = storage
        self._catalog = catalog
        self._market = market
        self._clock = clock
        self._collaboration = collaboration
        self._data_dir = Path(data_dir)
        self._snapshots_dir = self._data_dir / "snapshots"
        self._artifacts_dir = self._data_dir / "artifacts"
        self._staging_dir = self._artifacts_dir / ".staging"
        # 工单 07：成果 methods[] 里引用已发布的共享方法时，由 Knowledge 核对实际采用
        # 记录并补上 adoptionId/内容摘要；未接线时保持 06 的声明字段行为。
        self._knowledge: ArtifactMethodBinder | None = None

    def attach_knowledge(self, knowledge: ArtifactMethodBinder) -> None:
        self._knowledge = knowledge

    # --- 启动核对 ---------------------------------------------------------

    def recover(self) -> dict[str, Any]:
        """启动核对：恢复已发布未登记的成果，清理未发布文件，标记丢失的成果文件。

        不以「文件存在」推断成功：暂存文件必须先与发布意图的摘要一致，才补登记
        索引与回执；不一致或文件不存在时只清理发布意图与暂存，等待原身份重试。
        """
        staged_cleaned = self._cleanup_staging()
        snapshots_cleaned = self._cleanup_orphan_snapshots()
        recovered: list[dict[str, Any]] = []
        abandoned: list[str] = []
        with self._storage.transaction(read_only=True) as conn:
            pending = store.pending_rows(conn)
        for record in pending:
            path = self._resolve(record["file"])
            if path.is_file() and sha256_bytes(path.read_bytes()) == record["digest"]:
                self._register_recovered_version(record)
                recovered.append(
                    {"requestId": record["requestId"], "artifactId": record["artifactId"], "version": record["version"]}
                )
            else:
                self._discard_staging(record["file"])
                with self._storage.transaction() as conn:
                    store.delete_pending(conn, record["requestId"])
                abandoned.append(record["requestId"])
        missing = self._mark_missing_versions()
        return {
            "recovered": recovered,
            "abandoned": abandoned,
            "missing": missing,
            "stagedCleaned": staged_cleaned,
            "snapshotsCleaned": snapshots_cleaned,
        }

    def _register_recovered_version(self, record: dict[str, Any]) -> None:
        """已发布文件但索引/回执未提交：按发布意图补登记，并记回原身份的回执。"""
        result = record["result"] if isinstance(record["result"], dict) else {}
        created_at = record["createdAt"]
        with self._storage.transaction() as conn:
            if store.version_row(conn, record["artifactId"], record["version"]) is None:
                store.upsert_artifact(
                    conn,
                    artifact_id=record["artifactId"],
                    title=str(result.get("title", "")),
                    version=record["version"],
                    snapshot_id=str(result.get("snapshotId", "")),
                    created_at=created_at,
                )
                store.insert_artifact_version(
                    conn,
                    {
                        "artifactId": record["artifactId"],
                        "version": record["version"],
                        "snapshotId": str(result.get("snapshotId", "")),
                        "sessionId": result.get("sessionId"),
                        "inputId": result.get("inputId"),
                        "title": str(result.get("title", "")),
                        "changeNote": result.get("changeNote"),
                        "claimsCount": int(result.get("claimsCount", 0)),
                        "chartsCount": int(result.get("chartsCount", 0)),
                        "evidenceCount": int(result.get("evidenceCount", 0)),
                        "sources": result.get("sources") if isinstance(result.get("sources"), list) else [],
                        "methods": result.get("methods") if isinstance(result.get("methods"), list) else [],
                        "file": record["file"],
                        "digest": record["digest"],
                        "status": "published",
                        "createdAt": created_at,
                    },
                )
            store.delete_pending(conn, record["requestId"])
            self._storage.record_receipt_in(
                conn,
                request_id=record["requestId"],
                command_name=COMMAND_ADOPT,
                actor_id=record["actorId"],
                status="committed",
                created_at=created_at,
                fingerprint=record["fingerprint"],
                result=result,
            )

    def _mark_missing_versions(self) -> list[dict[str, Any]]:
        """已登记但文件丢失/摘要不符：标记缺失，读取时给出可定位原因，不当作成功。"""
        with self._storage.transaction(read_only=True) as conn:
            versions = store.all_version_rows(conn)
        missing: list[dict[str, Any]] = []
        for version in versions:
            if version["status"] != "published":
                continue
            path = self._resolve(version["file"])
            reason: str | None = None
            if not path.is_file():
                reason = "成果文件已不存在，不能当作完整成果"
            elif sha256_bytes(path.read_bytes()) != version["digest"]:
                reason = "成果文件内容与发布摘要不一致，不能当作完整成果"
            if reason is None:
                continue
            with self._storage.transaction() as conn:
                store.mark_version_missing(conn, version["artifactId"], version["version"], reason)
            missing.append(
                {"artifactId": version["artifactId"], "version": version["version"], "reason": reason}
            )
        return missing

    def _cleanup_staging(self) -> int:
        """清理超过宽限期仍没有发布意图的暂存文件。"""
        try:
            entries = list(self._staging_dir.iterdir())
        except FileNotFoundError:
            return 0
        cutoff = self._clock().timestamp() - STAGING_TTL_SECONDS
        removed = 0
        for entry in entries:
            try:
                if entry.is_file() and entry.stat().st_mtime < cutoff:
                    entry.unlink()
                    removed += 1
            except OSError:
                continue
        return removed

    def _cleanup_orphan_snapshots(self) -> int:
        """启动清理：没有索引行的快照目录与残留的 `.pending` 文件都不算可读结果。

        固定输入的发布顺序是「写完整文件 → 登记索引与回执」；两步之间进程中断会留下
        没有索引的快照文件。启动时没有并发写入，可以把它们全部清掉；已登记快照的
        `.pending` 临时文件同样清理。
        """
        if not self._snapshots_dir.is_dir():
            return 0
        try:
            with self._storage.transaction(read_only=True) as conn:
                indexed = {
                    str(row[0]).split("/")[1]
                    for row in conn.execute("SELECT data_file FROM research_snapshots")
                    if "/" in str(row[0])
                }
        except sqlite3.Error:
            return 0
        removed = 0
        for entry in list(self._snapshots_dir.iterdir()):
            try:
                if entry.is_file() and entry.name.endswith(".pending"):
                    entry.unlink()
                    removed += 1
                    continue
                if not entry.is_dir():
                    continue
                for stale in entry.glob("*.pending"):
                    stale.unlink()
                    removed += 1
                if entry.name not in indexed:
                    shutil.rmtree(entry)
                    removed += 1
            except OSError:
                continue
        return removed

    # --- 固定输入 ---------------------------------------------------------

    def capture(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now,
        *,
        receipt: tuple[str, str, str] | None = None,
    ) -> dict[str, Any]:
        """从统计入口固定输入：完整数据与采集时点、口径、覆盖写入同一快照。"""
        normalized = models.normalize_capture(payload)
        if not normalized["label"]:
            normalized["label"] = self._default_label(normalized["securities"])
        with self._storage.transaction(read_only=True) as conn:
            existing = store.snapshot_by_request(conn, request_id)
        if existing is not None:
            result = self._snapshot_result(existing)
            if receipt is not None:
                self._record_receipt(receipt, COMMAND_CAPTURE, result)
            return result
        datasets = [
            self._market.snapshot_dataset(
                security_id, normalized["start"], normalized["end"]
            )
            for security_id in normalized["securities"]
        ]
        snapshot_id = models.new_snapshot_id()
        captured_at = utc_stamp(now)
        document, metadata, summary, row_count = self._snapshot_document(
            snapshot_id,
            normalized,
            datasets,
            captured_at,
        )
        data_file = f"snapshots/{snapshot_id}/data.json"
        digest = self._publish_snapshot_file(data_file, document)
        record = {
            "snapshotId": snapshot_id,
            "requestId": request_id,
            "actorId": actor_id,
            "label": normalized["label"],
            "capturedAt": captured_at,
            "requestedStart": normalized["start"].isoformat() if normalized["start"] else None,
            "requestedEnd": normalized["end"].isoformat() if normalized["end"] else None,
            "adjust": document["adjust"],
            "adjustLabel": document["adjustLabel"],
            "securities": [item["securityId"] for item in metadata["securities"]],
            "summary": summary,
            "metadata": metadata,
            "dataFile": data_file,
            "dataDigest": digest,
            "rowCount": row_count,
        }
        result = self._snapshot_result(record)
        try:
            with self._storage.transaction() as conn:
                store.insert_snapshot(conn, record)
                if receipt is not None:
                    self._storage.record_receipt_in(
                        conn,
                        request_id=receipt[0],
                        command_name=COMMAND_CAPTURE,
                        actor_id=receipt[1],
                        status="committed",
                        created_at=captured_at,
                        fingerprint=receipt[2],
                        result=result,
                    )
        except BaseException:
            self._discard_path(self._resolve(data_file))
            raise
        return result

    def _snapshot_document(
        self,
        snapshot_id: str,
        normalized: dict[str, Any],
        datasets: list[dict[str, Any]],
        captured_at: str,
    ) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any], int]:
        securities: list[dict[str, Any]] = []
        data_securities: list[dict[str, Any]] = []
        totals = {"securities": len(datasets), "bars": 0, "turnoverRows": 0, "availableSecurities": 0}
        aggregate: dict[str, Any] = {
            "expectedDays": 0,
            "coveredDays": 0,
            "missingDays": 0,
            "missingDates": [],
            "missingTruncated": False,
            "turnoverCoveredDays": 0,
            "turnoverExpectedDays": 0,
        }
        limitations: list[str] = []
        actual_starts: list[str] = []
        actual_ends: list[str] = []
        for dataset in datasets:
            bars = list(dataset["bars"])
            if len(bars) > models.MAX_SNAPSHOT_BARS:
                raise DomainError(
                    protocol.ERR_INVALID_INPUT,
                    f"{dataset['securityId']} 在请求范围内有 {len(bars)} 根日线，"
                    f"超过单次固定输入上限 {models.MAX_SNAPSHOT_BARS} 根；请缩小日期范围",
                )
            coverage = dataset["coverage"]
            for key in ("expectedDays", "coveredDays", "missingDays", "turnoverCoveredDays", "turnoverExpectedDays"):
                aggregate[key] = int(aggregate[key]) + int(coverage.get(key) or 0)
            for missing_day in coverage.get("missingDates") or []:
                if missing_day not in aggregate["missingDates"]:
                    aggregate["missingDates"].append(missing_day)
            if coverage.get("missingTruncated"):
                aggregate["missingTruncated"] = True
            totals["bars"] = int(totals["bars"]) + len(bars)
            totals["turnoverRows"] = int(totals["turnoverRows"]) + len(dataset["turnover"])
            if dataset["available"]:
                totals["availableSecurities"] = int(totals["availableSecurities"]) + 1
            if dataset["actualStart"]:
                actual_starts.append(dataset["actualStart"])
            if dataset["actualEnd"]:
                actual_ends.append(dataset["actualEnd"])
            reason = dataset.get("reason")
            if reason and reason not in limitations:
                limitations.append(str(reason))
            metadata_item = {
                "securityId": dataset["securityId"],
                "code": dataset["code"],
                "exchange": dataset["exchange"],
                "name": dataset["name"],
                "available": dataset["available"],
                "requestedStart": dataset["requestedStart"],
                "requestedEnd": dataset["requestedEnd"],
                "appliedStart": dataset["appliedStart"],
                "appliedEnd": dataset["appliedEnd"],
                "actualStart": dataset["actualStart"],
                "actualEnd": dataset["actualEnd"],
                "barCount": len(bars),
                "turnoverCount": len(dataset["turnover"]),
                "source": dataset["source"],
                "seriesVersion": dataset["seriesVersion"],
                "calendar": dataset["calendar"],
                "coverage": coverage,
                "statistics": {
                    "requestedStart": dataset["appliedStart"],
                    "requestedEnd": dataset["appliedEnd"],
                    "actualStart": dataset["actualStart"],
                    "actualEnd": dataset["actualEnd"],
                    "coverage": coverage,
                    "metrics": dataset["metrics"],
                    "reason": reason,
                },
            }
            securities.append(metadata_item)
            data_securities.append(
                {
                    "securityId": dataset["securityId"],
                    "code": dataset["code"],
                    "exchange": dataset["exchange"],
                    "name": dataset["name"],
                    "source": dataset["source"],
                    "seriesVersion": dataset["seriesVersion"],
                    "adjust": dataset["adjust"],
                    "adjustLabel": dataset["adjustLabel"],
                    "requestedStart": dataset["requestedStart"],
                    "requestedEnd": dataset["requestedEnd"],
                    "appliedStart": dataset["appliedStart"],
                    "appliedEnd": dataset["appliedEnd"],
                    "actualStart": dataset["actualStart"],
                    "actualEnd": dataset["actualEnd"],
                    "coverage": coverage,
                    "calendar": dataset["calendar"],
                    "metrics": dataset["metrics"],
                    "reason": reason,
                    "bars": bars,
                    "turnover": dataset["turnover"],
                }
            )
        missing_dates = list(dict.fromkeys(aggregate["missingDates"]))
        aggregate["missingDates"] = missing_dates[:60]
        aggregate["missingTruncated"] = bool(aggregate["missingTruncated"]) or len(missing_dates) > 60
        calendar_covered = all(item["calendar"]["covered"] for item in securities) if securities else False
        calendar_from = min((item["calendar"]["from"] for item in securities if item["calendar"]["from"]), default=None)
        calendar_to = max((item["calendar"]["to"] for item in securities if item["calendar"]["to"]), default=None)
        applied_starts = [item["appliedStart"] for item in securities if item["appliedStart"]]
        applied_ends = [item["appliedEnd"] for item in securities if item["appliedEnd"]]
        document = {
            "snapshotId": snapshot_id,
            "capturedAt": captured_at,
            "label": normalized["label"],
            "adjust": market_models.ADJUST_QFQ,
            "adjustLabel": market_models.ADJUST_LABEL,
            "units": dict(models.UNITS),
            "requested": {
                "start": normalized["start"].isoformat() if normalized["start"] else None,
                "end": normalized["end"].isoformat() if normalized["end"] else None,
            },
            "securities": data_securities,
        }
        summary = {
            "actualStart": min(actual_starts) if actual_starts else None,
            "actualEnd": max(actual_ends) if actual_ends else None,
            "appliedStart": min(applied_starts) if applied_starts else None,
            "appliedEnd": max(applied_ends) if applied_ends else None,
            "totals": totals,
            "coverage": aggregate,
            "units": dict(models.UNITS),
            "dataPreview": {
                "limit": models.SNAPSHOT_PREVIEW_BARS,
                "totalBars": totals["bars"],
                "truncated": int(totals["bars"]) > models.SNAPSHOT_PREVIEW_BARS,
            },
        }
        metadata = {
            "applied": {
                "securities": [item["securityId"] for item in securities],
                "start": summary["appliedStart"],
                "end": summary["appliedEnd"],
                "label": normalized["label"],
            },
            "securities": securities,
            "calendar": {"covered": calendar_covered, "from": calendar_from, "to": calendar_to},
            "limitations": limitations,
            "units": dict(models.UNITS),
            "adjust": market_models.ADJUST_QFQ,
            "adjustLabel": market_models.ADJUST_LABEL,
        }
        return document, metadata, summary, int(totals["bars"])

    def _publish_snapshot_file(self, relative: str, document: dict[str, Any]) -> str:
        payload = canonical_json(document).encode("utf-8")
        if len(payload) > MAX_DATA_FILE_BYTES:
            raise DomainError(
                protocol.ERR_INVALID_INPUT,
                f"固定输入文件有 {len(payload) // (1024 * 1024)}MB，超过可读上限；"
                "请减少证券数或缩小日期范围",
            )
        target = self._resolve(relative)
        target.parent.mkdir(parents=True, exist_ok=True)
        temporary = target.with_name(target.name + ".pending")
        try:
            with open(temporary, "wb") as handle:
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, target)
        except OSError as error:
            self._discard_path(temporary)
            raise DomainError(
                protocol.ERR_FILE_WRITE_FAILED,
                f"固定输入文件没有完整写入，未登记快照：{error}",
            ) from error
        return sha256_bytes(payload)

    def _default_label(self, security_ids: list[str]) -> str:
        names = self._catalog.names_for(security_ids)
        if len(security_ids) == 1:
            security_id = security_ids[0]
            code, _, _ = security_id.partition(".")
            return f"{code} {names.get(security_id, '').strip()}".strip()
        return f"统计固定输入 · {len(security_ids)} 只"

    # --- 固定输入读取 -----------------------------------------------------

    def read_snapshots(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        data = payload or {}
        offset, limit = models.normalize_page(data, default=20, maximum=100)
        allow = models.normalize_snapshot_ids(data.get("snapshotIds"))
        with self._storage.transaction(read_only=True) as conn:
            rows = store.snapshot_rows(conn, limit=limit, offset=offset, snapshot_ids=allow)
            total = store.snapshot_total(conn, allow)
        return {
            "items": [self._snapshot_list_item(row) for row in rows],
            "total": total,
            "offset": offset,
            "limit": limit,
            "nextStep": _SNAPSHOT_NEXT_STEP if total else "先在个股详情的区间统计里固定本次输入。",
        }

    def read_snapshot(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        data = payload or {}
        snapshot_id = models.snapshot_id(data.get("snapshotId"))
        preview_limit = data.get("previewLimit", models.SNAPSHOT_PREVIEW_BARS)
        if isinstance(preview_limit, bool) or not isinstance(preview_limit, int) or not 1 <= preview_limit <= 60:
            raise models.invalid("previewLimit 必须在 1..60 之间")
        allow = models.normalize_snapshot_ids(data.get("snapshotIds"))
        with self._storage.transaction(read_only=True) as conn:
            row = store.snapshot_row(conn, snapshot_id)
        if row is None:
            raise DomainError(protocol.ERR_SNAPSHOT_NOT_FOUND, f"没有这个固定输入：{snapshot_id}")
        self._assert_allow(row["snapshotId"], allow)
        document = self._load_snapshot_data(row)
        items: list[dict[str, Any]] = []
        by_id = {item["securityId"]: item for item in row["metadata"].get("securities", [])}
        for security in document["securities"]:
            meta = by_id.get(security["securityId"], {})
            bars = security["bars"]
            shown = bars[-preview_limit:] if preview_limit < len(bars) else bars
            turnover = security["turnover"]
            items.append(
                {
                    **meta,
                    "preview": {
                        "limit": preview_limit,
                        "bars": shown,
                        "totalBars": len(bars),
                        "truncated": len(bars) > len(shown),
                        "note": (
                            f"预览只显示最近 {len(shown)} 根；完整数据共 {len(bars)} 根，"
                            "用 dailyscreen_research 的 action=data 按页取得。"
                            if len(bars) > len(shown)
                            else None
                        ),
                        "turnover": turnover[-3:],
                        "totalTurnoverRows": len(turnover),
                    },
                }
            )
        return {
            "snapshot": {**self._snapshot_list_item(row), "metadata": row["metadata"]},
            "securities": items,
            "dataDigest": row["dataDigest"],
            "nextStep": _SNAPSHOT_NEXT_STEP,
        }

    def read_snapshot_data(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        data = payload or {}
        snapshot_id = models.snapshot_id(data.get("snapshotId"))
        security_id = data.get("securityId")
        if not isinstance(security_id, str) or not security_id.strip():
            raise models.invalid("securityId 必须是非空字符串")
        security_id = security_id.strip()
        offset, limit = models.normalize_page(
            data, default=models.SNAPSHOT_DATA_PAGE, maximum=models.MAX_SNAPSHOT_DATA_PAGE
        )
        allow = models.normalize_snapshot_ids(data.get("snapshotIds"))
        with self._storage.transaction(read_only=True) as conn:
            row = store.snapshot_row(conn, snapshot_id)
        if row is None:
            raise DomainError(protocol.ERR_SNAPSHOT_NOT_FOUND, f"没有这个固定输入：{snapshot_id}")
        self._assert_allow(row["snapshotId"], allow)
        document = self._load_snapshot_data(row)
        security = next(
            (item for item in document["securities"] if item["securityId"] == security_id), None
        )
        if security is None:
            raise DomainError(
                protocol.ERR_INVALID_INPUT,
                f"{security_id} 不在固定输入 {snapshot_id} 的证券范围内",
            )
        bars = security["bars"]
        page = bars[offset : offset + limit]
        return {
            "snapshotId": snapshot_id,
            "securityId": security_id,
            "code": security["code"],
            "name": security["name"],
            "adjust": security["adjust"],
            "adjustLabel": security["adjustLabel"],
            "units": dict(models.UNITS),
            "source": security["source"],
            "seriesVersion": security["seriesVersion"],
            "actualStart": security["actualStart"],
            "actualEnd": security["actualEnd"],
            "coverage": security["coverage"],
            "total": len(bars),
            "offset": offset,
            "limit": limit,
            "more": offset + len(page) < len(bars),
            "bars": page,
            "turnover": (
                [
                    point
                    for point in security["turnover"]
                    if page[0]["date"] <= point["date"] <= page[-1]["date"]
                ]
                if page
                else []
            ),
            "dataDigest": row["dataDigest"],
            "truncated": offset + len(page) < len(bars),
        }

    # --- 成果采用 ---------------------------------------------------------

    def adopt(
        self,
        request_id: str,
        actor,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now,
        *,
        receipt: tuple[str, str, str] | None = None,
    ) -> dict[str, Any]:
        """采用一份结构化成果：校验引用与归属后发布文件，再登记索引与回执。"""
        if len(canonical_json(payload).encode("utf-8")) > models.MAX_ADOPT_BYTES:
            raise models.invalid(
                f"成果请求超过 {models.MAX_ADOPT_BYTES // 1024}KB；请减少图表行数或正文长度"
            )
        normalized = models.normalize_artifact(payload)
        with self._storage.transaction(read_only=True) as conn:
            snapshot = store.snapshot_row(conn, normalized["snapshotId"])
        if snapshot is None:
            raise DomainError(
                protocol.ERR_SNAPSHOT_NOT_FOUND,
                f"成果引用的固定输入不存在：{normalized['snapshotId']}",
            )
        document_data = self._load_snapshot_data(snapshot)
        self._authorize_adopt(actor, snapshot["snapshotId"])
        self._validate_references(normalized, snapshot, document_data)
        if self._knowledge is not None and normalized["methods"]:
            # 成果只能引用本条输入实际采用、且仍是当前有效版本的共享方法/知识。
            normalized["methods"] = self._knowledge.bind_artifact_methods(
                actor, normalized["methods"]
            )
        sources = self._merge_sources(normalized["sources"], snapshot, document_data)
        artifact_id = normalized["artifactId"] or models.new_artifact_id()
        with self._storage.transaction(read_only=True) as conn:
            existing_artifact = (
                None if normalized["artifactId"] is None else store.artifact_row(conn, artifact_id)
            )
        if normalized["artifactId"] is not None and existing_artifact is None:
            raise DomainError(
                protocol.ERR_ARTIFACT_NOT_FOUND,
                f"要修订的成果不存在：{artifact_id}；新建成果时不要传 artifactId",
            )
        version = int(existing_artifact["latestVersion"]) + 1 if existing_artifact else 1
        created_at = utc_stamp(now)
        objects = self._object_index(normalized)
        basis = self._basis(snapshot, document_data)
        document = {
            "artifactId": artifact_id,
            "version": version,
            "snapshotId": snapshot["snapshotId"],
            "title": normalized["title"],
            "body": normalized["body"],
            "changeNote": normalized["changeNote"],
            "createdAt": created_at,
            "basis": basis,
            "claims": normalized["claims"],
            "charts": normalized["charts"],
            "evidence": normalized["evidence"],
            "sources": sources,
            "methods": normalized["methods"],
            "objects": objects,
        }
        text = canonical_json(document)
        digest = sha256_text(text)
        file_relative = f"artifacts/{artifact_id}/v{version}.json"
        session_id = getattr(actor, "session_id", None)
        input_id = getattr(actor, "input_id", None)
        result = {
            "artifactId": artifact_id,
            "version": version,
            "status": "published",
            "title": normalized["title"],
            "snapshotId": snapshot["snapshotId"],
            "sessionId": session_id,
            "inputId": input_id,
            "changeNote": normalized["changeNote"],
            "createdAt": created_at,
            "claimsCount": len(normalized["claims"]),
            "chartsCount": len(normalized["charts"]),
            "evidenceCount": len(normalized["evidence"]),
            "sources": sources,
            "methods": normalized["methods"],
            "snapshot": self._snapshot_list_item(snapshot),
            "unreferencedClaims": sum(1 for claim in normalized["claims"] if not claim["evidenceRefs"]),
            "nextStep": _ARTIFACT_NEXT_STEP,
        }
        with self._storage.transaction() as conn:
            store.insert_pending(
                conn,
                {
                    "requestId": request_id,
                    "artifactId": artifact_id,
                    "version": version,
                    "file": file_relative,
                    "digest": digest,
                    "actorId": actor_id,
                    "fingerprint": fingerprint,
                    "result": result,
                    "createdAt": created_at,
                },
            )
        try:
            self._publish_artifact_file(file_relative, text, digest)
        except BaseException:
            # 文件没发布成功：删除发布意图，原身份重试会重新生成；不留下永远的 pending。
            with self._storage.transaction() as conn:
                store.delete_pending(conn, request_id)
            raise
        # 索引登记成功才写回执；登记失败时保留发布意图，让重启按文件摘要补登记，
        # 文件本身不回滚（下一次重试会覆盖同一版本文件）。
        with self._storage.transaction() as conn:
            store.upsert_artifact(
                conn,
                artifact_id=artifact_id,
                title=normalized["title"],
                version=version,
                snapshot_id=snapshot["snapshotId"],
                created_at=created_at,
            )
            store.insert_artifact_version(
                conn,
                {
                    "artifactId": artifact_id,
                    "version": version,
                    "snapshotId": snapshot["snapshotId"],
                    "sessionId": session_id,
                    "inputId": input_id,
                    "title": normalized["title"],
                    "changeNote": normalized["changeNote"],
                    "claimsCount": len(normalized["claims"]),
                    "chartsCount": len(normalized["charts"]),
                    "evidenceCount": len(normalized["evidence"]),
                    "sources": sources,
                    "methods": normalized["methods"],
                    "file": file_relative,
                    "digest": digest,
                    "status": "published",
                    "createdAt": created_at,
                },
            )
            store.delete_pending(conn, request_id)
            if receipt is not None:
                self._storage.record_receipt_in(
                    conn,
                    request_id=receipt[0],
                    command_name=COMMAND_ADOPT,
                    actor_id=receipt[1],
                    status="committed",
                    created_at=created_at,
                    fingerprint=receipt[2],
                    result=result,
                )
        return result

    def _publish_artifact_file(self, relative: str, text: str, digest: str) -> None:
        target = self._resolve(relative)
        target.parent.mkdir(parents=True, exist_ok=True)
        self._staging_dir.mkdir(parents=True, exist_ok=True)
        staged = self._staged_file(relative)
        payload = text.encode("utf-8")
        try:
            with open(staged, "wb") as handle:
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            if sha256_bytes(payload) != digest:
                raise DomainError(protocol.ERR_FILE_WRITE_FAILED, "成果暂存文件摘要不一致")
            os.replace(staged, target)
        except DomainError:
            self._discard_path(staged)
            raise
        except OSError as error:
            self._discard_path(staged)
            raise DomainError(
                protocol.ERR_FILE_WRITE_FAILED,
                f"成果文件没有完整写入，未发布：{error}",
            ) from error

    def _staged_file(self, relative: str) -> Path:
        """发布暂存文件名：按目标固定版本路径派生，重试覆盖同一份暂存。"""
        return self._staging_dir / f"{sha256_text(relative)[:32]}.json"

    def _discard_staging(self, relative: str) -> None:
        self._discard_path(self._staged_file(relative))

    def _authorize_adopt(self, actor, snapshot_id: str) -> None:
        """成果只能由已委派输入采用，且固定输入必须是本条输入采用的快照。"""
        input_row = self.require_linked_input(actor)
        fixed = fixed_snapshot_ids(input_row["reference"])
        if snapshot_id not in fixed:
            raise DomainError(
                protocol.ERR_SNAPSHOT_NOT_FIXED,
                f"固定输入 {snapshot_id} 不是这条输入采用的依据；"
                "请从工作台把该快照交给这个会话并发送草稿",
            )

    def require_linked_input(self, actor):
        """核对调用者是已关联、未挂起会话的固定输入，并返回该输入行。

        研究与共享知识/方法的写入共用这一授权依据（05 的接管契约）：模型参数里的
        sessionId/inputId 不被信任，身份由 Host 从真实执行上下文填入。
        """
        session_id = getattr(actor, "session_id", None)
        input_id = getattr(actor, "input_id", None)
        if not input_id or not session_id:
            raise DomainError(
                protocol.ERR_INPUT_MISSING,
                "采用成果需要已委派的原生会话输入；请把固定输入交给目标会话，"
                "在原生输入区发送带输入依据的草稿后再采用",
            )
        with self._storage.transaction(read_only=True) as conn:
            input_row = collaboration_store.input_by_id(conn, input_id)
            if input_row is None:
                raise DomainError(
                    protocol.ERR_INPUT_MISSING,
                    f"这条输入没有固定的领域依据：{input_id}",
                )
            session = collaboration_store.session_row(conn, session_id)
            if session is None:
                raise DomainError(
                    protocol.ERR_SESSION_NOT_LINKED, f"会话尚未关联 DailyScreen：{session_id}"
                )
            # 直接输入必须属于本会话；子会话也可以使用 05 登记的父输入（范围继承），
            # 但父输入必须确实是这个子会话登记的 parent_input_id。
            inherited = (
                input_row["sessionId"] != session_id
                and session["parent_session_id"] == input_row["sessionId"]
                and session["parent_input_id"] == input_id
            )
            if input_row["sessionId"] != session_id and not inherited:
                raise DomainError(
                    protocol.ERR_INPUT_MISSING,
                    f"输入 {input_id} 不属于会话 {session_id}",
                )
            if session["hold_state"] == "held":
                raise DomainError(
                    protocol.ERR_SESSION_HELD,
                    f"会话已手动挂起：{session['hold_reason'] or '未说明原因'}；继续后再写入",
                )
        return input_row

    def _validate_references(
        self,
        normalized: dict[str, Any],
        snapshot: dict[str, Any],
        document: dict[str, Any],
    ) -> None:
        """核对论断/图表引用的证据确实存在于固定输入，且证券与日期归属正确。"""
        security_ids = {
            item["securityId"] for item in snapshot["metadata"].get("securities", [])
        }
        bars_by_security = {
            item["securityId"]: {bar["date"] for bar in item["bars"]}
            for item in document["securities"]
        }
        evidence_by_id = {item["evidenceId"]: item for item in normalized["evidence"]}
        for item in normalized["evidence"]:
            if item["kind"] == "snapshot":
                continue
            security_id = item["securityId"]
            if security_id not in security_ids:
                raise DomainError(
                    protocol.ERR_INVALID_INPUT,
                    f"证据 {item['evidenceId']} 的证券 {security_id} 不在固定输入的范围内",
                )
            if item["kind"] == "snapshot.row" and item["date"] not in bars_by_security.get(security_id, set()):
                raise DomainError(
                    protocol.ERR_INVALID_INPUT,
                    f"证据 {item['evidenceId']} 的日期 {item['date']} 不在固定输入的行情里",
                )
        for chart in normalized["charts"]:
            evidence = evidence_by_id[chart["evidenceRef"]]
            if evidence["kind"] == "snapshot":
                continue
            dates = bars_by_security.get(evidence["securityId"], set())
            iso_categories = [value for value in chart["categories"] if _looks_like_date(value)]
            unknown = [value for value in iso_categories if value not in dates]
            if unknown:
                raise DomainError(
                    protocol.ERR_INVALID_INPUT,
                    f"图表 {chart['chartId']} 的日期 {unknown[0]} 不在固定输入的行情里",
                )
            if evidence["kind"] == "snapshot.row" and evidence["date"] not in chart["categories"]:
                raise DomainError(
                    protocol.ERR_INVALID_INPUT,
                    f"图表 {chart['chartId']} 没有包含证据 {evidence['evidenceId']} 所在的数据行",
                )

    def _merge_sources(
        self,
        declared: list[dict[str, str]],
        snapshot: dict[str, Any],
        document: dict[str, Any],
    ) -> list[dict[str, str]]:
        """实际采用的来源：声明的来源 + 固定输入里每只证券的市场来源版本。"""
        merged: list[dict[str, str]] = []
        seen: set[tuple[str, str, str]] = set()

        def add(item: dict[str, str]) -> None:
            key = (item["kind"], item["name"], item.get("version", ""))
            if key in seen:
                return
            seen.add(key)
            merged.append({"kind": item["kind"], "name": item["name"], "version": item.get("version", "")})

        for item in declared:
            add(item)
        for security in document["securities"]:
            if not security.get("source"):
                continue
            add(
                {
                    "kind": "market",
                    "name": str(security["source"]),
                    "version": f"series-v{security.get('seriesVersion') or 0}",
                }
            )
        return merged

    def _basis(self, snapshot: dict[str, Any], document: dict[str, Any]) -> dict[str, Any]:
        return {
            "snapshotId": snapshot["snapshotId"],
            "label": snapshot["label"],
            "capturedAt": snapshot["capturedAt"],
            "requested": {
                "start": snapshot["requestedStart"],
                "end": snapshot["requestedEnd"],
            },
            "actual": {
                "start": snapshot["summary"].get("actualStart"),
                "end": snapshot["summary"].get("actualEnd"),
            },
            "adjust": snapshot["adjust"],
            "adjustLabel": snapshot["adjustLabel"],
            "units": document["units"],
            "securityCount": len(document["securities"]),
            "barCount": sum(len(item["bars"]) for item in document["securities"]),
            "securities": [
                {
                    "securityId": item["securityId"],
                    "code": item["code"],
                    "name": item["name"],
                    "actualStart": item["actualStart"],
                    "actualEnd": item["actualEnd"],
                    "barCount": len(item["bars"]),
                    "source": item["source"],
                    "seriesVersion": item["seriesVersion"],
                }
                for item in document["securities"]
            ],
            "coverage": snapshot["summary"].get("coverage"),
            "limitations": snapshot["metadata"].get("limitations", []),
        }

    @staticmethod
    def _object_index(normalized: dict[str, Any]) -> list[dict[str, Any]]:
        """对象稳定标识索引：阅读入口按它渲染可引用的图/论断/数据行。"""
        objects: list[dict[str, Any]] = []
        for claim in normalized["claims"]:
            objects.append(
                {
                    "objectKind": "claim",
                    "objectId": claim["claimId"],
                    "label": claim["text"][:120],
                }
            )
        for chart in normalized["charts"]:
            objects.append(
                {
                    "objectKind": "chart",
                    "objectId": chart["chartId"],
                    "label": chart["title"],
                }
            )
            for index, category in enumerate(chart["categories"]):
                objects.append(
                    {
                        "objectKind": "row",
                        "objectId": models.row_object_id(chart["chartId"], index),
                        "label": f"{chart['title']} · {category}",
                    }
                )
        return objects

    # --- 成果读取 ---------------------------------------------------------

    def read_artifacts(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        data = payload or {}
        offset, limit = models.normalize_page(data, default=20, maximum=100)
        allow = models.normalize_snapshot_ids(data.get("snapshotIds"))
        with self._storage.transaction(read_only=True) as conn:
            rows = store.artifact_rows(conn, limit=limit, offset=offset, snapshot_ids=allow)
            total = store.artifact_total(conn, allow)
            versions = {row["artifactId"]: store.version_rows(conn, row["artifactId"]) for row in rows}
        items = []
        for row in rows:
            items.append(
                {
                    "artifact": self._artifact_projection(row),
                    "versions": [self._version_projection(item) for item in versions[row["artifactId"]]],
                }
            )
        return {
            "items": items,
            "total": total,
            "offset": offset,
            "limit": limit,
            "nextStep": _ARTIFACT_NEXT_STEP if total else "先在关联会话里基于固定输入采用一份成果。",
        }

    def read_artifact(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        data = payload or {}
        artifact_id = models.artifact_id(data.get("artifactId"))
        version = models.normalize_version(data.get("version"))
        allow = models.normalize_snapshot_ids(data.get("snapshotIds"))
        with self._storage.transaction(read_only=True) as conn:
            index = store.version_row(conn, artifact_id, version)
            artifact = store.artifact_row(conn, artifact_id)
        if index is None:
            raise DomainError(
                protocol.ERR_ARTIFACT_NOT_FOUND,
                f"没有这个成果版本：{artifact_id} v{version if version is not None else 'latest'}",
            )
        self._assert_allow(index["snapshotId"], allow)
        document = self._load_artifact_document(index)
        return {
            "artifact": document,
            "index": self._version_projection(index),
            "versions": self._versions_for(artifact_id),
            "nextStep": _ARTIFACT_NEXT_STEP,
        }

    def _versions_for(self, artifact_id: str) -> list[dict[str, Any]]:
        with self._storage.transaction(read_only=True) as conn:
            rows = store.version_rows(conn, artifact_id)
        return [self._version_projection(row) for row in rows]

    def read_compare(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        data = payload or {}
        artifact_id = models.artifact_id(data.get("artifactId"))
        left = models.normalize_version(data.get("left"), "left")
        right = models.normalize_version(data.get("right"), "right")
        if left is None or right is None:
            raise models.invalid("对照需要两个明确版本：left 与 right")
        if left == right:
            raise models.invalid("对照的两个版本不能相同")
        allow = models.normalize_snapshot_ids(data.get("snapshotIds"))
        with self._storage.transaction(read_only=True) as conn:
            left_index = store.version_row(conn, artifact_id, left)
            right_index = store.version_row(conn, artifact_id, right)
        if left_index is None or right_index is None:
            raise DomainError(
                protocol.ERR_ARTIFACT_NOT_FOUND,
                f"成果 {artifact_id} 的对照版本不存在（v{left} / v{right}）",
            )
        self._assert_allow(left_index["snapshotId"], allow)
        self._assert_allow(right_index["snapshotId"], allow)
        left_doc = self._load_artifact_document(left_index)
        right_doc = self._load_artifact_document(right_index)
        return {
            "artifactId": artifact_id,
            "title": left_doc["title"] if left_doc["title"] else right_doc["title"],
            "left": self._comparison_document(left_doc),
            "right": self._comparison_document(right_doc),
            "differences": _differences(left_doc, right_doc),
            "nextStep": "两版各自的内容与依据见左右两侧；完整图表数据可在阅读入口切换版本查看。",
        }

    def read_selection(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        data = payload or {}
        selection = models.normalize_selection(data)
        allow = models.normalize_snapshot_ids(data.get("snapshotIds"))
        resolved = self.resolve_selection(selection, allow)
        return {"selection": resolved, "nextStep": "确认选区后交给目标会话继续讨论；实际发送由你在原生输入区完成。"}

    def resolve_selection(
        self,
        selection: dict[str, Any],
        allowed_snapshots: list[str] | None = None,
    ) -> dict[str, Any]:
        """按成果版本与对象稳定标识解析选区；找不到时给出可定位原因。"""
        with self._storage.transaction(read_only=True) as conn:
            index = store.version_row(conn, selection["artifactId"], selection["version"])
        if index is None:
            raise DomainError(
                protocol.ERR_ARTIFACT_NOT_FOUND,
                f"成果 {selection['artifactId']} 没有第 {selection['version']} 版",
            )
        self._assert_allow(index["snapshotId"], allowed_snapshots)
        document = self._load_artifact_document(index)
        kind = selection["objectKind"]
        object_id = selection["objectId"]
        base = {
            "artifactId": document["artifactId"],
            "version": document["version"],
            "title": document["title"],
            "snapshotId": document["snapshotId"],
            "createdAt": document["createdAt"],
            "objectKind": kind,
            "objectId": object_id,
            "sources": document["sources"],
            "methods": document["methods"],
            "basis": document["basis"],
        }
        if kind == "claim":
            claim = next(
                (item for item in document["claims"] if item["claimId"] == object_id), None
            )
            if claim is None:
                raise DomainError(
                    protocol.ERR_SELECTION_INVALID,
                    f"第 {document['version']} 版没有论断 {object_id}；请重新选择",
                )
            evidence = [item for item in document["evidence"] if item["evidenceId"] in claim["evidenceRefs"]]
            return {
                **base,
                "objectLabel": claim["text"][:120],
                "claim": claim,
                "evidence": evidence,
            }
        if kind == "row":
            parsed = models.parse_row_object_id(object_id)
            chart = None
            row_index = -1
            if parsed is not None:
                chart_id, row_index = parsed
                chart = next(
                    (item for item in document["charts"] if item["chartId"] == chart_id), None
                )
            if chart is None or not 0 <= row_index < len(chart["categories"]):
                raise DomainError(
                    protocol.ERR_SELECTION_INVALID,
                    f"第 {document['version']} 版没有数据行 {object_id}；请重新选择",
                )
            category = chart["categories"][row_index]
            evidence = next(
                (item for item in document["evidence"] if item["evidenceId"] == chart["evidenceRef"]),
                None,
            )
            return {
                **base,
                "objectLabel": f"{chart['title']} · {category}",
                "row": {
                    "chartId": chart["chartId"],
                    "chartTitle": chart["title"],
                    "rowIndex": row_index,
                    "category": category,
                    "series": [
                        {"label": item["label"], "unit": item["unit"], "value": item["values"][row_index]}
                        for item in chart["series"]
                    ],
                    "evidenceRef": chart["evidenceRef"],
                },
                "evidence": [] if evidence is None else [evidence],
            }
        chart = next(
            (item for item in document["charts"] if item["chartId"] == object_id), None
        )
        if chart is None:
            raise DomainError(
                protocol.ERR_SELECTION_INVALID,
                f"第 {document['version']} 版没有图表 {object_id}；请重新选择",
            )
        evidence = next(
            (item for item in document["evidence"] if item["evidenceId"] == chart["evidenceRef"]),
            None,
        )
        return {
            **base,
            "objectLabel": chart["title"],
            "chart": chart,
            "evidence": [] if evidence is None else [evidence],
        }

    # --- 精确续谈 ---------------------------------------------------------

    def followup(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now,
    ) -> dict[str, Any]:
        """把成果版本里的选区交给指定会话：通过 05 的交付契约生成原生草稿。"""
        session_id = payload.get("sessionId")
        if not isinstance(session_id, str) or not session_id.strip():
            raise models.invalid("sessionId 必须是非空字符串")
        session_id = session_id.strip()
        selection = models.normalize_selection(payload)
        resolved = self.resolve_selection(selection)
        with self._storage.transaction(read_only=True) as conn:
            snapshot = store.snapshot_row(conn, resolved["snapshotId"])
        if snapshot is None:
            raise DomainError(
                protocol.ERR_SNAPSHOT_NOT_FOUND,
                f"成果引用的固定输入不存在：{resolved['snapshotId']}",
            )
        securities = [
            {"securityId": item["securityId"], "code": item["code"], "name": item["name"]}
            for item in snapshot["metadata"].get("securities", [])
        ]
        if not securities:
            raise DomainError(protocol.ERR_SNAPSHOT_CORRUPT, "固定输入没有可交付的证券")
        scope = {
            "kind": "security" if len(securities) == 1 else "securities",
            "label": _clip_label(f"{resolved['title']} v{resolved['version']}"),
            "securities": securities,
            "filters": None,
            "groupId": None,
        }
        label = _clip_label(
            f"成果续谈 · {models.object_kind_text(selection['objectKind'])} {resolved['objectLabel']}"
        )
        reference = {
            "source": "artifact",
            "applied": None,
            "securityCount": len(securities),
            "securities": securities,
            "artifact": {
                "artifactId": resolved["artifactId"],
                "version": resolved["version"],
                "objectKind": selection["objectKind"],
                "objectId": selection["objectId"],
                "objectLabel": resolved["objectLabel"],
                "title": resolved["title"],
                "snapshotId": resolved["snapshotId"],
            },
        }
        inner_payload = {
            "sessionId": session_id,
            "scope": scope,
            "reference": reference,
            "label": label,
        }
        inner_request = "followup:" + sha256_text(
            canonical_json(
                {
                    "requestId": request_id,
                    "sessionId": session_id,
                    "selection": selection,
                }
            )
        )[:32]
        inner_fingerprint = request_fingerprint(actor_id, COMMAND_DELIVER, inner_payload)
        delivery_result = self._collaboration.deliver(
            inner_request, actor_id, inner_fingerprint, inner_payload, now
        )
        return {
            "requestId": request_id,
            "delivery": delivery_result["delivery"],
            "session": delivery_result["session"],
            "draftText": delivery_result["delivery"]["draftText"],
            "artifact": {
                "artifactId": resolved["artifactId"],
                "version": resolved["version"],
                "title": resolved["title"],
            },
            "selection": {
                "objectKind": selection["objectKind"],
                "objectId": selection["objectId"],
                "objectLabel": resolved["objectLabel"],
            },
            "nextStep": "草稿已填入目标会话；核对后由你在原生输入区发送。",
        }

    # --- 文件与投影 -------------------------------------------------------

    def _load_snapshot_data(self, row: dict[str, Any]) -> dict[str, Any]:
        document = self._load_json(row["dataFile"], row["dataDigest"])
        if not isinstance(document.get("securities"), list):
            raise DomainError(protocol.ERR_SNAPSHOT_CORRUPT, "固定输入文件结构不完整")
        return document

    def _load_artifact_document(self, index: dict[str, Any]) -> dict[str, Any]:
        if index["status"] != "published":
            raise DomainError(
                protocol.ERR_ARTIFACT_FILE_MISSING,
                index["error"] or "成果未发布完成，不能作为成功结果阅读",
            )
        document = self._load_json(index["file"], index["digest"], kind="artifact")
        document["status"] = index["status"]
        document["createdAt"] = document.get("createdAt") or index["createdAt"]
        return document

    def _load_json(self, relative: str, digest: str, kind: str = "snapshot") -> dict[str, Any]:
        path = self._resolve(relative)
        try:
            if path.stat().st_size > MAX_DATA_FILE_BYTES:
                raise DomainError(
                    protocol.ERR_SNAPSHOT_CORRUPT if kind == "snapshot" else protocol.ERR_ARTIFACT_CORRUPT,
                    "固定文件超过可读取上限",
                )
            raw = path.read_bytes()
        except FileNotFoundError as error:
            code = protocol.ERR_SNAPSHOT_FILE_MISSING if kind == "snapshot" else protocol.ERR_ARTIFACT_FILE_MISSING
            raise DomainError(code, "固定文件已不存在，不能当作完整结果") from error
        except OSError as error:
            code = protocol.ERR_SNAPSHOT_FILE_MISSING if kind == "snapshot" else protocol.ERR_ARTIFACT_FILE_MISSING
            raise DomainError(code, f"固定文件无法读取：{error}") from error
        if sha256_bytes(raw) != digest:
            code = protocol.ERR_SNAPSHOT_CORRUPT if kind == "snapshot" else protocol.ERR_ARTIFACT_CORRUPT
            raise DomainError(code, "固定文件内容与发布摘要不一致，不能当作完整结果")
        try:
            value = json.loads(raw)
        except ValueError as error:
            code = protocol.ERR_SNAPSHOT_CORRUPT if kind == "snapshot" else protocol.ERR_ARTIFACT_CORRUPT
            raise DomainError(code, "固定文件不是合法 JSON") from error
        if not isinstance(value, dict):
            code = protocol.ERR_SNAPSHOT_CORRUPT if kind == "snapshot" else protocol.ERR_ARTIFACT_CORRUPT
            raise DomainError(code, "固定文件结构不完整")
        return value

    def _resolve(self, relative: str) -> Path:
        path = (self._data_dir / relative).resolve()
        root = self._data_dir.resolve()
        if root not in path.parents and path != root:
            raise DomainError(protocol.ERR_SNAPSHOT_CORRUPT, "固定文件路径越出数据目录")
        return path

    @staticmethod
    def _discard_path(path: Path) -> None:
        try:
            path.unlink()
        except OSError:
            pass

    def _assert_allow(self, snapshot_id: str, allowed: list[str] | None) -> None:
        if allowed is None:
            return
        if snapshot_id not in allowed:
            raise DomainError(
                protocol.ERR_SNAPSHOT_NOT_FIXED,
                f"固定输入 {snapshot_id} 不是这条会话采用的依据；请从工作台把快照交给该会话",
            )

    def _record_receipt(
        self, receipt: tuple[str, str, str], command: str, result: dict[str, Any]
    ) -> None:
        with self._storage.transaction() as conn:
            self._storage.record_receipt_in(
                conn,
                request_id=receipt[0],
                command_name=command,
                actor_id=receipt[1],
                status="committed",
                created_at=utc_stamp(self._clock()),
                fingerprint=receipt[2],
                result=result,
            )

    def _snapshot_list_item(self, row: dict[str, Any]) -> dict[str, Any]:
        metadata = row["metadata"]
        summary = row["summary"]
        return {
            "snapshotId": row["snapshotId"],
            "label": row["label"],
            "capturedAt": row["capturedAt"],
            "requested": {"start": row["requestedStart"], "end": row["requestedEnd"]},
            "actual": {
                "start": summary.get("actualStart"),
                "end": summary.get("actualEnd"),
            },
            "applied": {
                "start": summary.get("appliedStart"),
                "end": summary.get("appliedEnd"),
            },
            "adjust": row["adjust"],
            "adjustLabel": row["adjustLabel"],
            "units": summary.get("units", dict(models.UNITS)),
            "securityCount": len(row["securities"]),
            "barCount": int(row["rowCount"]),
            "securities": [
                {
                    "securityId": item["securityId"],
                    "code": item["code"],
                    "name": item["name"],
                    "available": item.get("available", True),
                    "actualStart": item.get("actualStart"),
                    "actualEnd": item.get("actualEnd"),
                    "barCount": item.get("barCount", 0),
                    "source": item.get("source"),
                    "seriesVersion": item.get("seriesVersion"),
                    "reason": item.get("statistics", {}).get("reason") if isinstance(item.get("statistics"), dict) else None,
                }
                for item in metadata.get("securities", [])
            ],
            "totals": summary.get("totals"),
            "coverage": summary.get("coverage"),
            "calendar": metadata.get("calendar"),
            "limitations": metadata.get("limitations", []),
            "dataPreview": summary.get("dataPreview"),
        }

    def _snapshot_result(self, row: dict[str, Any]) -> dict[str, Any]:
        item = self._snapshot_list_item(row)
        return {
            **item,
            "requestId": row["requestId"],
            "nextStep": _SNAPSHOT_NEXT_STEP,
        }

    @staticmethod
    def _artifact_projection(row: dict[str, Any]) -> dict[str, Any]:
        return {
            "artifactId": row["artifactId"],
            "title": row["title"],
            "latestVersion": row["latestVersion"],
            "latestSnapshotId": row["latestSnapshotId"],
            "createdAt": row["createdAt"],
            "updatedAt": row["updatedAt"],
            "versionCount": row.get("versionCount"),
        }

    @staticmethod
    def _version_projection(row: dict[str, Any]) -> dict[str, Any]:
        return {
            "artifactId": row["artifactId"],
            "version": row["version"],
            "snapshotId": row["snapshotId"],
            "title": row["title"],
            "changeNote": row["changeNote"],
            "claimsCount": row["claimsCount"],
            "chartsCount": row["chartsCount"],
            "evidenceCount": row["evidenceCount"],
            "sources": row["sources"],
            "methods": row["methods"],
            "status": row["status"],
            "error": row["error"],
            "createdAt": row["createdAt"],
        }

    @staticmethod
    def _comparison_document(document: dict[str, Any]) -> dict[str, Any]:
        charts = []
        for chart in document.get("charts", []):
            row_count = len(chart.get("categories", []))
            truncated = row_count > COMPARE_CHART_ROWS
            charts.append(
                {
                    **chart,
                    "categories": chart["categories"][:COMPARE_CHART_ROWS],
                    "series": [
                        {**item, "values": item["values"][:COMPARE_CHART_ROWS]}
                        for item in chart["series"]
                    ],
                    "rowCount": row_count,
                    "truncated": truncated,
                }
            )
        return {**document, "charts": charts}


def fixed_snapshot_ids(reference: object) -> set[str]:
    """本条输入固定的快照：交付快照，或成果续谈携带的快照。"""
    fixed: set[str] = set()
    if not isinstance(reference, dict):
        return fixed
    snapshot = reference.get("snapshot")
    if isinstance(snapshot, dict) and isinstance(snapshot.get("snapshotId"), str):
        fixed.add(str(snapshot["snapshotId"]))
    artifact = reference.get("artifact")
    if isinstance(artifact, dict) and isinstance(artifact.get("snapshotId"), str):
        fixed.add(str(artifact["snapshotId"]))
    return fixed


def _looks_like_date(value: str) -> bool:
    return len(value) == 10 and value[4] == "-" and value[7] == "-" and value[:4].isdigit()


def _clip_label(value: str) -> str:
    text = value.strip()
    return text if len(text) <= models.MAX_LABEL_CHARS else text[: models.MAX_LABEL_CHARS - 1] + "…"


def _differences(left: dict[str, Any], right: dict[str, Any]) -> dict[str, Any]:
    def by_id(items: list[dict[str, Any]], key: str) -> dict[str, dict[str, Any]]:
        return {str(item[key]): item for item in items}

    def collection_diff(
        left_items: list[dict[str, Any]],
        right_items: list[dict[str, Any]],
        key: str,
        *,
        chart: bool = False,
    ) -> list[dict[str, Any]]:
        left_map = by_id(left_items, key)
        right_map = by_id(right_items, key)
        result: list[dict[str, Any]] = []
        for object_id in sorted(set(left_map) | set(right_map)):
            before, after = left_map.get(object_id), right_map.get(object_id)
            if before is None:
                result.append({"id": object_id, "status": "added"})
                continue
            if after is None:
                result.append({"id": object_id, "status": "removed"})
                continue
            entry: dict[str, Any] = {
                "id": object_id,
                "status": "same" if canonical_json(before) == canonical_json(after) else "changed",
            }
            if entry["status"] == "changed":
                if chart:
                    entry["titleChanged"] = before.get("title") != after.get("title")
                    entry["rowsChanged"] = before.get("categories") != after.get("categories")
                    entry["valuesChanged"] = (
                        canonical_json([item["values"] for item in before.get("series", [])])
                        != canonical_json([item["values"] for item in after.get("series", [])])
                    )
                    if not (
                        entry["titleChanged"] or entry["rowsChanged"] or entry["valuesChanged"]
                    ):
                        entry["evidenceChanged"] = before.get("evidenceRef") != after.get("evidenceRef")
                else:
                    entry["before"] = before.get("text")
                    entry["after"] = after.get("text")
            result.append(entry)
        return result

    return {
        "titleChanged": left.get("title") != right.get("title"),
        "bodyChanged": left.get("body") != right.get("body"),
        "snapshotChanged": left.get("snapshotId") != right.get("snapshotId"),
        "claims": collection_diff(left.get("claims", []), right.get("claims", []), "claimId"),
        "charts": collection_diff(left.get("charts", []), right.get("charts", []), "chartId", chart=True),
        "evidence": collection_diff(left.get("evidence", []), right.get("evidence", []), "evidenceId"),
        "sourcesChanged": left.get("sources") != right.get("sources"),
        "methodsChanged": left.get("methods") != right.get("methods"),
    }

"""监控运行、发布、查询与周期复盘（ADR 0004/0005 的 Core 半体）。

一条评估的身份由「规则版本 + 实际对象范围 + 评估区间 + 实际使用的数据摘要」确定：
同一依据重跑读回已有结果；数据补齐或更正后发布新结果并归入原评估交易日，旧结果
保留给已留存的复盘。读取一律走 Market 已提交的行情视图，计算在读取事务结束后进行。
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
import sys
import threading
import time
import uuid
from contextlib import contextmanager
from datetime import date, datetime, timedelta
from typing import Any

from .. import protocol
from ..classification import store as classification_store
from ..domain import DomainError, canonical_json
from ..market import store as market_store
from ..market.service import MarketService
from ..observation import store as observation_store
from ..securities import SecurityCatalog
from ..storage import Storage
from ..timekit import BEIJING, utc_stamp
from . import rules as rule_functions
from . import store
from .models import (
    DATA_EVALUATED,
    DATA_INSUFFICIENT,
    DATA_UNKNOWN,
    EVALUATION_SUPERSEDED,
    HITS_PAGE,
    MAX_HITS_PAGE,
    MAX_PENDING_DAYS,
    MAX_REVIEWS_PAGE,
    REVIEWS_PAGE,
    RULE_KEYS,
    RULE_LABELS,
    SUBJECT_GROUP,
    SUBJECT_SECURITY,
    check_range,
    make_result_id,
    normalize_date,
    normalize_enabled,
    normalize_note,
    normalize_optional_date,
    normalize_params,
    normalize_result_ids,
    normalize_review_filters,
    normalize_review_label,
    normalize_revision,
    normalize_rule_key,
    normalize_rule_keys,
    normalize_scope,
    page_bounds,
    stale,
)

COMMAND_RUN = "monitoring.run"
COMMAND_RULE_UPDATE = "monitoring.rule.update"
COMMAND_REVIEW_SAVE = "monitoring.review.save"
COMMAND_HIT_VIEW = "monitoring.hit.view"

READ_STATUS = "monitoring.status"
READ_HITS = "monitoring.hits"
READ_HIT = "monitoring.hit"
READ_RULES = "monitoring.rules"
READ_REVIEWS = "monitoring.reviews"
READ_REVIEW = "monitoring.review"

#: 评估读取行情时需要向前覆盖的最大自然日；参数上限（窗口 250 + 回看 500）
#: 对应约 3 年交易日，留出节假日与停牌余量。
MAX_LOOKBACK_DAYS = 1500


def _digest(value: object) -> str:
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def _bars_digest(bars: list[Any]) -> str:
    parts = [f"{item.trade_date.isoformat()}|{item.close:.4f}|{item.volume_lots:.2f}" for item in bars]
    return hashlib.sha256("\n".join(parts).encode("utf-8")).hexdigest()


def _day_cutoff(target_date: str) -> str:
    """目标交易日北京时间结束时刻的 UTC 串；用于重建「评估当时」的归类证据。"""
    end = datetime.fromisoformat(f"{target_date}T23:59:59").replace(tzinfo=BEIJING)
    return utc_stamp(end)


def _new_id(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:12]}"


class MonitoringService:
    """一个数据目录一个实例；与 Market 共用 SQLite，评估在读取事务之后计算。"""

    def __init__(
        self,
        storage: Storage,
        catalog: SecurityCatalog,
        market: MarketService,
        clock,
        *,
        auto_check: bool = True,
        check_interval: float = 30.0,
    ) -> None:
        self._storage = storage
        self._catalog = catalog
        self._market = market
        self._clock = clock
        self._auto_check = auto_check
        self._check_interval = check_interval
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._run_lock = threading.Lock()
        stamp = utc_stamp(self._clock())
        with storage.transaction() as conn:
            store.ensure_default_rules(conn, stamp)
            store.stale_runs(conn, stamp)

    # --- 生命周期 ---

    def start(self) -> None:
        """启动到期检查线程。

        监控与业务请求分别使用独立的 SQLite 连接（与 Market 后台线程同一模式），
        后台检查不会与请求处理共用主连接，也不会阻塞业务请求。
        """
        if not self._auto_check or self._thread is not None:
            return
        self._thread = threading.Thread(target=self._scheduler, name="monitoring-check", daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._stop.set()
        self._wake.set()
        thread = self._thread
        self._thread = None
        if thread is not None and thread.is_alive():
            thread.join(timeout=3.0)

    def request_check(self) -> None:
        """Market 发布新行情后唤醒一次到期检查；不阻塞发布方。"""
        self._wake.set()

    def _scheduler(self) -> None:
        conn = self._storage.connect_worker()
        try:
            # 启动时先等一小会，让 Market 的启动轮次先登记；之后按间隔/唤醒检查。
            if self._stop.wait(2.0):
                return
            while not self._stop.is_set():
                try:
                    self.check_due(conn=conn)
                except Exception as exc:  # 后台检查失败不能拖垮 worker
                    print(
                        f"[dailyscreen-core] 监控到期检查失败：{type(exc).__name__}: {exc}",
                        file=sys.stderr,
                        flush=True,
                    )
                self._wake.wait(self._check_interval)
                self._wake.clear()
        finally:
            conn.close()

    def check_due(self, *, conn: sqlite3.Connection | None = None) -> dict[str, Any] | None:
        """评估到期或待补周期；已有相同依据时不重复产生结果。"""
        if not self._run_lock.acquire(blocking=False):
            return None
        try:
            due = self._due_dates(conn=conn)
            if not due:
                return None
            return self._run(
                trigger="auto", target_dates=due, rule_keys=list(RULE_KEYS), conn=conn
            )
        finally:
            self._run_lock.release()

    def _tx(
        self, conn: sqlite3.Connection | None, *, read_only: bool = False
    ):
        """主连接用 Storage 的嵌套保存点；后台专用连接自己开短事务。"""
        if conn is None:
            return self._storage.transaction(read_only=read_only)

        @contextmanager
        def managed():  # type: ignore[no-untyped-def]
            conn.execute("BEGIN" if read_only else "BEGIN IMMEDIATE")
            try:
                yield conn
                conn.execute("COMMIT")
            except BaseException:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise

        return managed()

    # --- 读取 ---

    def read_status(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        now = self._clock()
        with self._storage.transaction(read_only=True) as conn:
            market_signature = market_store.signature(conn)
            latest_target = _latest_market_date(conn)
            latest_run = store.latest_finished_run(conn)
            rules = _rules_with_versions(conn)
            evaluated_dates = store.published_dates(conn)
            pending = self._pending_dates(conn, latest_target)
            latest_evaluated = evaluated_dates[0] if evaluated_dates else None
        reasons: list[str] = []
        if latest_target is None:
            reasons.append("还没有已提交的行情，监控暂时没有可评估的交易日。")
        elif latest_evaluated is None:
            reasons.append("行情已就绪，但还没有发布过监控结果；可立即评估。")
        elif pending:
            reasons.append(
                f"有 {len(pending)} 个交易日待评估，后台会自动检查；也可立即评估。"
            )
        return {
            "latestTargetDate": latest_target,
            "latestEvaluatedDate": latest_evaluated,
            "evaluatedDates": evaluated_dates,
            "rules": rules,
            "lastRun": latest_run,
            "pendingDates": pending,
            "marketSignature": market_signature,
            "nextStep": reasons[0] if reasons else "监控结果均基于当前已提交行情。",
            "checkedAt": utc_stamp(now),
        }

    def read_rules(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        with self._storage.transaction(read_only=True) as conn:
            return {"rules": _rules_with_versions(conn), "nextStep": "调整参数会生成新版本，后续运行使用新版本。"}

    def read_hits(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        data = payload or {}
        offset, limit = page_bounds(data, MAX_HITS_PAGE, HITS_PAGE)
        requested_date = normalize_optional_date(data.get("date"), "date")
        rule_key = None if data.get("ruleKey") in (None, "") else normalize_rule_key(data.get("ruleKey"))
        security_id = _optional_text(data.get("securityId"))
        group_id = _optional_text(data.get("groupId"))
        include_viewed = data.get("includeViewed", True)
        if not isinstance(include_viewed, bool):
            raise DomainError(protocol.ERR_INVALID_INPUT, "includeViewed 必须是 true 或 false")
        with self._storage.transaction(read_only=True) as conn:
            dates = store.published_dates(conn)
            target_date = requested_date or (dates[0] if dates else None)
            if target_date is None:
                return _empty_hits(None, dates, "no-evaluation", offset, limit)
            if target_date not in dates:
                return _empty_hits(target_date, dates, "no-evaluation", offset, limit)
            evaluations = store.published_for_date(conn, target_date)
            if rule_key is not None:
                evaluations = [row for row in evaluations if row["ruleKey"] == rule_key]
            if not evaluations:
                return _empty_hits(target_date, dates, "no-evaluation", offset, limit)
            views = store.views_for_date(conn, target_date)
            results: list[dict[str, Any]] = []
            for evaluation in evaluations:
                results.extend(store.results_for_evaluation(conn, evaluation["evaluationId"]))
            names = self._security_names(conn)
            groups = _group_names(conn)
            hits = _merge_hits(
                results,
                evaluations,
                views=views,
                names=names,
                groups=groups,
                security_id=security_id,
                group_id=group_id,
                include_viewed=include_viewed,
            )
            totals = _rule_totals(results, evaluations)
            no_matched = not hits
            insufficient = all(row["evaluated"] == 0 for row in totals)
        # 已浏览只补 viewedAt，不参与排序：看过一条提示不应改变它在列表里的位置。
        hits.sort(key=lambda row: row["subjectId"])
        empty_reason = None
        if no_matched:
            empty_reason = "insufficient-coverage" if insufficient else "no-hits"
        page = hits[offset : offset + limit]
        return {
            "date": target_date,
            "dates": dates,
            "hits": page,
            "total": len(hits),
            "offset": offset,
            "limit": limit,
            "totals": {"subjects": len(hits), "rules": totals},
            "emptyReason": empty_reason,
            "nextStep": _hits_next_step(target_date, len(hits), empty_reason),
        }

    def read_hit(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        data = payload or {}
        target_date = normalize_date(data.get("date"), "date")
        subject_kind = data.get("subjectKind", SUBJECT_SECURITY)
        if subject_kind not in (SUBJECT_SECURITY, SUBJECT_GROUP):
            raise DomainError(protocol.ERR_INVALID_INPUT, "subjectKind 必须是 security 或 group")
        subject_id = _optional_text(data.get("subjectId"))
        if subject_id is None:
            raise DomainError(protocol.ERR_INVALID_INPUT, "需要 subjectId")
        with self._storage.transaction(read_only=True) as conn:
            evaluations = store.published_for_date(conn, target_date)
            evidence: list[dict[str, Any]] = []
            matched_any = False
            previous: list[dict[str, Any]] = []
            for evaluation in evaluations:
                for result in store.results_for_evaluation(conn, evaluation["evaluationId"]):
                    if result["subjectKind"] != subject_kind or result["subjectId"] != subject_id:
                        continue
                    if not result["matched"]:
                        continue
                    matched_any = True
                    evidence.append(
                        {
                            "resultId": make_result_id(
                                evaluation["evaluationId"], subject_kind, subject_id
                            ),
                            "ruleKey": evaluation["ruleKey"],
                            "ruleVersion": evaluation["ruleVersion"],
                            "evaluationId": evaluation["evaluationId"],
                            "direction": result["direction"],
                            "measurements": result["measurements"],
                            "thresholds": result["thresholds"],
                            "coverage": result["coverage"],
                            "reasons": result["reasons"],
                            "dataStatus": result["dataStatus"],
                        }
                    )
                    prior = store.previous_result(
                        conn,
                        rule_key=evaluation["ruleKey"],
                        subject_kind=subject_kind,
                        subject_id=subject_id,
                        before_date=target_date,
                    )
                    if prior is not None:
                        previous.append(_previous_view(prior))
            if not matched_any:
                raise DomainError(
                    protocol.ERR_NOT_FOUND,
                    f"评估日 {target_date} 没有 {subject_id} 的命中依据",
                )
            names = self._security_names(conn)
            groups = _group_names(conn)
            views = store.views_for_date(conn, target_date)
            row = _merge_hits(
                [
                    {
                        "subjectKind": subject_kind,
                        "subjectId": subject_id,
                        "matched": True,
                        "direction": item["direction"],
                        "dataStatus": item["dataStatus"],
                        "evaluationId": item["evaluationId"],
                        "measurements": item["measurements"],
                        "thresholds": item["thresholds"],
                        "coverage": item["coverage"],
                        "reasons": item["reasons"],
                    }
                    for item in evidence
                ],
                [
                    {
                        "ruleKey": item["ruleKey"],
                        "ruleVersion": item["ruleVersion"],
                        "evaluationId": item["evaluationId"],
                        "targetDate": target_date,
                        "summary": {},
                    }
                    for item in evidence
                ],
                views=views,
                names=names,
                groups=groups,
                security_id=subject_id if subject_kind == SUBJECT_SECURITY else None,
                group_id=subject_id if subject_kind == SUBJECT_GROUP else None,
                include_viewed=True,
            )[0]
            row["evidence"] = evidence
            market = self._market_context(conn, subject_id if subject_kind == SUBJECT_SECURITY else None)
            reviewed_by = _reviews_for_subject(conn, target_date, subject_kind, subject_id)
        return {
            **row,
            "market": market,
            "previous": previous,
            "reviewedBy": reviewed_by,
            "nextStep": "可附上原生引用继续分析，或在该观察组的个股详情里设置星标。",
        }

    def read_reviews(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        offset, limit = page_bounds(payload, MAX_REVIEWS_PAGE, REVIEWS_PAGE)
        with self._storage.transaction(read_only=True) as conn:
            items, total = store.reviews_page(conn, offset, limit)
        return {
            "items": items,
            "total": total,
            "offset": offset,
            "limit": limit,
            "nextStep": "留存复盘会固定当次采用的结果；之后补数或新版本仍按这些结果读回。",
        }

    def read_review(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        review_id = _optional_text((payload or {}).get("reviewId"))
        if review_id is None:
            raise DomainError(protocol.ERR_INVALID_INPUT, "需要 reviewId")
        with self._storage.transaction(read_only=True) as conn:
            review = store.review_row(conn, review_id)
            if review is None:
                raise DomainError(protocol.ERR_NOT_FOUND, f"没有复盘：{review_id}")
            refs = store.review_result_refs(conn, review_id)
            evaluation_ids = list(dict.fromkeys(ref["evaluationId"] for ref in refs))
            rows = store.results_for_evaluations(conn, evaluation_ids)
            wanted = {(ref["evaluationId"], ref["subjectKind"], ref["subjectId"]) for ref in refs}
            selected = [
                row
                for row in rows
                if (row["evaluationId"], row["subjectKind"], row["subjectId"]) in wanted
                and row["matched"]
            ]
            names = self._security_names(conn)
            groups = _group_names(conn)
            evaluations = {
                row["evaluationId"]: {
                    "ruleKey": row["ruleKey"],
                    "ruleVersion": row["ruleVersion"],
                    "evaluationId": row["evaluationId"],
                    "targetDate": row["targetDate"],
                    "summary": {},
                }
                for row in rows
            }
            hits: list[dict[str, Any]] = []
            # 留存范围可能跨多个评估日：按「评估日 + 主体」逐日合并，同一天的多条
            # 规则仍合成一行（ADR 0004 的合并只限同日），跨日不合并。
            for day in sorted({row["targetDate"] for row in selected}):
                day_rows = [row for row in selected if row["targetDate"] == day]
                day_evaluations = [
                    evaluation
                    for evaluation in evaluations.values()
                    if evaluation["targetDate"] == day
                ]
                day_hits = _merge_hits(
                    day_rows,
                    day_evaluations,
                    views=store.views_for_date(conn, day),
                    names=names,
                    groups=groups,
                    security_id=None,
                    group_id=None,
                    include_viewed=True,
                )
                for hit in day_hits:
                    hit["isNew"] = False
                hits.extend(day_hits)
        hits.sort(key=lambda row: (row["targetDate"], row["subjectId"]))
        return {
            "review": review,
            "results": hits,
            "nextStep": "以上结果按留存时固定的结果 ID 读回，不受之后补数或新版本影响。",
        }

    # --- 命令 ---

    def run(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        target_date = normalize_optional_date(payload.get("targetDate"), "targetDate")
        rule_keys = normalize_rule_keys(payload.get("ruleKeys"))
        pending_days = payload.get("pendingDays")
        if pending_days is not None and (
            isinstance(pending_days, bool) or not isinstance(pending_days, int) or not 1 <= pending_days <= 30
        ):
            raise DomainError(protocol.ERR_INVALID_INPUT, "pendingDays 必须在 1..30 之间")
        if not self._run_lock.acquire(blocking=False):
            raise stale("监控正在评估；请稍后刷新结果，不会重复发布")
        try:
            if target_date is not None:
                self._check_trade_date(target_date)
                target_dates = [target_date]
            else:
                target_dates = self._due_dates(pending_days=pending_days or MAX_PENDING_DAYS)
                if not target_dates:
                    latest = self._latest_market_date()
                    if latest is None:
                        result = {
                            "requestId": request_id,
                            "status": "no-data",
                            "targetDates": [],
                            "runs": [],
                            "nextStep": "还没有已提交的行情；更新行情后再评估监控。",
                        }
                        self._record(conn=None, request_id=request_id, actor_id=actor_id,
                                     fingerprint=fingerprint, command=COMMAND_RUN,
                                     result=result, now=now)
                        return result
                    result = {
                        "requestId": request_id,
                        "status": "up-to-date",
                        "targetDates": [],
                        "runs": [],
                        "nextStep": f"最近交易日 {latest} 已按当前行情与规则版本评估；补数或调整规则后会重新评估。",
                    }
                    self._record(conn=None, request_id=request_id, actor_id=actor_id,
                                 fingerprint=fingerprint, command=COMMAND_RUN,
                                 result=result, now=now)
                    return result
            run_result = self._run(
                trigger="manual",
                target_dates=target_dates,
                rule_keys=rule_keys,
                now=now,
                receipt=(request_id, actor_id, fingerprint),
            )
            return run_result
        finally:
            self._run_lock.release()

    def rule_update(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        rule_key = normalize_rule_key(payload.get("ruleKey"))
        expected = normalize_revision(payload.get("expectedVersion"))
        note = normalize_note(payload.get("note"))
        stamp = utc_stamp(now)
        with self._storage.transaction() as conn:
            current = store.rule(conn, rule_key)
            if current is None:
                raise DomainError(protocol.ERR_NOT_FOUND, f"没有规则：{rule_key}")
            if current["version"] != expected:
                raise stale(
                    f"{rule_key} 已是第 {current['version']} 版；请重新读取后再调整"
                )
            before = {
                "version": current["version"],
                "enabled": current["enabled"],
                "params": current["params"],
                "scope": current["scope"],
            }
            enabled = (
                normalize_enabled(payload.get("enabled"))
                if "enabled" in payload
                else current["enabled"]
            )
            params = normalize_params(rule_key, payload.get("params"), current["params"])
            scope = normalize_scope(rule_key, payload.get("scope"), current["scope"])
            if rule_key == "R6" and scope.get("groupIds"):
                missing = _missing_groups(conn, scope["groupIds"])
                if missing:
                    raise DomainError(
                        protocol.ERR_NOT_FOUND, f"观察组不存在：{missing[0]}"
                    )
            version = current["version"] + 1
            store.insert_rule_version(
                conn,
                rule_key=rule_key,
                version=version,
                enabled=enabled,
                params=params,
                scope=scope,
                note=note,
                actor_id=actor_id,
                request_id=request_id,
                created_at=stamp,
            )
            updated = store.rule(conn, rule_key)
            assert updated is not None
            result = {
                "requestId": request_id,
                "rule": updated,
                "before": before,
                "nextStep": (
                    f"已生成 {rule_key}「{RULE_LABELS[rule_key]}」第 {version} 版；"
                    "后续运行使用新版本，已发布结果与已留存复盘不变。"
                ),
            }
            self._record_conn(conn, request_id, actor_id, fingerprint, COMMAND_RULE_UPDATE, result, now)
            return result

    def hit_view(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        target_date = normalize_date(payload.get("targetDate"), "targetDate")
        subject_kind = payload.get("subjectKind", SUBJECT_SECURITY)
        if subject_kind not in (SUBJECT_SECURITY, SUBJECT_GROUP):
            raise DomainError(protocol.ERR_INVALID_INPUT, "subjectKind 必须是 security 或 group")
        subject_id = _optional_text(payload.get("subjectId"))
        if subject_id is None:
            raise DomainError(protocol.ERR_INVALID_INPUT, "需要 subjectId")
        stamp = utc_stamp(now)
        with self._storage.transaction() as conn:
            published = store.published_for_date(conn, target_date)
            if not published:
                raise DomainError(
                    protocol.ERR_NOT_FOUND, f"评估日 {target_date} 还没有已发布的监控结果"
                )
            viewed_at = store.mark_viewed(
                conn,
                target_date=target_date,
                subject_kind=subject_kind,
                subject_id=subject_id,
                actor_id=actor_id,
                viewed_at=stamp,
            )
            result = {
                "requestId": request_id,
                "targetDate": target_date,
                "subjectKind": subject_kind,
                "subjectId": subject_id,
                "viewedAt": viewed_at,
                "nextStep": "已记录浏览；该提示仍留在原评估日列表中。",
            }
            self._record_conn(conn, request_id, actor_id, fingerprint, COMMAND_HIT_VIEW, result, now)
            return result

    def review_save(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        start_date = normalize_date(payload.get("startDate"), "startDate")
        end_date = normalize_date(payload.get("endDate"), "endDate")
        start_date, end_date = check_range(start_date, end_date)
        filters = normalize_review_filters(payload)
        result_ids = normalize_result_ids(payload.get("resultIds"))
        label = normalize_review_label(payload.get("label")) or f"{start_date} 至 {end_date} 复盘"
        stamp = utc_stamp(now)
        with self._storage.transaction() as conn:
            if result_ids:
                selected_evaluations, selected_results = _results_by_explicit_ids(
                    conn, result_ids, start_date, end_date
                )
            else:
                evaluations = store.evaluations_in_range(
                    conn, start=start_date, end=end_date, rule_key=filters["ruleKey"]
                )
                selected_evaluations = []
                selected_results = []
                for evaluation in evaluations:
                    results = store.results_for_evaluation(conn, evaluation["evaluationId"])
                    filtered = _filter_results(
                        results,
                        security_id=filters["securityId"],
                        group_id=filters["groupId"],
                    )
                    if not filtered:
                        continue
                    selected_evaluations.append(evaluation)
                    selected_results.extend(filtered)
            matched = [row for row in selected_results if row["matched"]]
            summary = _review_summary(selected_evaluations, selected_results)
            if not matched and not selected_results:
                raise DomainError(
                    protocol.ERR_NOT_FOUND,
                    "所选范围内还没有可留存的监控结果；先评估或放宽筛选后再试。",
                )
            review_id = _new_id("monreview")
            store.insert_review(
                conn,
                review_id=review_id,
                request_id=request_id,
                actor_id=actor_id,
                label=label,
                start_date=start_date,
                end_date=end_date,
                filters=filters,
                summary=summary,
                result_count=len(matched),
                created_at=stamp,
            )
            seen: set[tuple[str, str, str]] = set()
            for row in matched:
                key = (row["evaluationId"], row["subjectKind"], row["subjectId"])
                if key in seen:
                    continue
                seen.add(key)
                store.insert_review_result(
                    conn,
                    review_id=review_id,
                    evaluation_id=row["evaluationId"],
                    subject_kind=row["subjectKind"],
                    subject_id=row["subjectId"],
                )
            review = store.review_row(conn, review_id)
            assert review is not None
            result = {
                "requestId": request_id,
                "review": review,
                "nextStep": (
                    f"已留存复盘「{label}」，固定 {len(matched)} 条命中；"
                    "之后补数或发布新版本不改变这次读回。"
                    if matched
                    else f"已留存复盘「{label}」，本次范围内没有命中；可继续浏览其他区间。"
                ),
            }
            self._record_conn(conn, request_id, actor_id, fingerprint, COMMAND_REVIEW_SAVE, result, now)
            return result

    # --- 运行内部 ---

    def _run(
        self,
        *,
        trigger: str,
        target_dates: list[str],
        rule_keys: list[str],
        now: datetime | None = None,
        conn: sqlite3.Connection | None = None,
        receipt: tuple[str, str, str] | None = None,
    ) -> dict[str, Any]:
        """跑一轮评估并结算运行状态。

        正常评估路径把 `monitoring.run` 回执与 `finish_run` 放进同一个短事务：
        回执写失败时整轮结算回滚，调用方重试只会读回已发布的结果。`no-data` /
        `up-to-date` 没有业务写入，仍由 `run` 单独记录；后台到期检查不传 receipt。
        """
        stamp = utc_stamp(now or self._clock())
        started = time.perf_counter()
        run_id = _new_id("monrun")
        market_signature = self._market_signature_using(conn)
        with self._tx(conn) as managed:
            store.insert_run(
                managed,
                run_id=run_id,
                trigger=trigger,
                target_dates=target_dates,
                rule_keys=rule_keys,
                market_signature=market_signature,
                started_at=stamp,
            )
        evaluations: list[dict[str, Any]] = []
        failures: list[str] = []
        published_any = False
        with self._tx(conn, read_only=True) as managed:
            enabled = {row["ruleKey"] for row in store.rules(managed) if row["enabled"]}
        try:
            for target_date in target_dates:
                for rule_key in rule_keys:
                    if rule_key not in enabled:
                        continue
                    try:
                        summary = self._evaluate_rule(
                            run_id=run_id,
                            rule_key=rule_key,
                            target_date=target_date,
                            now=now,
                            conn=conn,
                        )
                    except DomainError as exc:
                        failures.append(f"{rule_key} {target_date}: {exc.message}")
                        continue
                    except Exception as exc:  # 单条规则失败不影响其他规则
                        failures.append(f"{rule_key} {target_date}: {type(exc).__name__}: {exc}")
                        continue
                    evaluations.append(summary)
                    if summary["status"] == "published":
                        published_any = True
        except BaseException:
            # 未预料的异常：只把本轮按失败收尾，不写 monitoring.run 回执，让调用方重试。
            with self._tx(conn) as managed:
                store.finish_run(
                    managed,
                    run_id,
                    status="failed",
                    message="评估未完成，按失败收尾。",
                    finished_at=utc_stamp(self._clock() if now is None else now),
                    elapsed_ms=round((time.perf_counter() - started) * 1000),
                )
            raise
        status = "success"
        if failures:
            status = "partial" if evaluations else "failed"
        elif not published_any and evaluations:
            status = "up-to-date"
        message = _run_message(evaluations, failures)
        finished = utc_stamp(self._clock() if now is None else now)
        if not evaluations and failures:
            result: dict[str, Any] = {
                "status": "partial",
                "targetDates": target_dates,
                "runs": [
                    {
                        "runId": run_id,
                        "trigger": trigger,
                        "status": "failed",
                        "targetDates": target_dates,
                        "evaluations": [],
                    }
                ],
                "nextStep": failures[0],
            }
        else:
            result = {
                "status": "evaluated" if published_any else "up-to-date",
                "targetDates": target_dates,
                "runs": [
                    {
                        "runId": run_id,
                        "trigger": trigger,
                        "status": "partial" if failures else "success",
                        "targetDates": target_dates,
                        "evaluations": evaluations,
                    }
                ],
                "nextStep": _run_next_step(published_any, failures, evaluations),
            }
        if receipt is not None:
            result = {"requestId": receipt[0], **result}
        with self._tx(conn) as managed:
            store.finish_run(
                managed,
                run_id,
                status=status,
                message=message,
                finished_at=finished,
                elapsed_ms=round((time.perf_counter() - started) * 1000),
            )
            if receipt is not None:
                self._record_conn(
                    managed, *receipt, COMMAND_RUN, result, now or self._clock()
                )
        return result

    def _evaluate_rule(
        self,
        *,
        run_id: str,
        rule_key: str,
        target_date: str,
        now: datetime | None,
        conn: sqlite3.Connection | None = None,
    ) -> dict[str, Any]:
        stamp = utc_stamp(now or self._clock())
        target = date.fromisoformat(target_date)
        with self._tx(conn, read_only=True) as managed:
            config = store.rule(managed, rule_key)
            if config is None:
                raise DomainError(protocol.ERR_NOT_FOUND, f"没有规则：{rule_key}")
            if not config["enabled"]:
                return _skipped_summary(rule_key, config["version"], target_date, "规则已停用。")
            group_scopes = (
                self._prepare_group_scopes(managed, rule_key, target_date, config)
                if rule_key == "R6"
                else []
            )
            r1_subjects = (
                self._r1_subjects(managed, config, target_date, date_cutoff=_day_cutoff(target_date))
                if rule_key == "R1"
                else []
            )
            scope_ids = (
                sorted({item["securityId"] for item in r1_subjects})
                if rule_key == "R1"
                else sorted({security_id for scope in group_scopes for security_id in scope["members"]})
                if rule_key == "R6"
                else market_store.scope_ids(managed)
            )
            names = self._security_names(managed)
            start = self._load_start(rule_key, target, r1_subjects)
            window_start = (
                _window_start_date(managed, target, int(config["params"]["window"]))
                if rule_key == "R6"
                else None
            )
        # 空范围也发布空评估：评估日、空结果原因与待评估判断都以已发布事实为准，
        # 否则同一交易日会被 `_due_dates/_pending_dates` 反复当成待评估。
        # 取舍：范围后续出现（新候选、新组员）依赖行情更新、规则版本变化或显式
        # targetDate 运行重新评估该日；这里不为空范围加轮询重算。
        empty_scope = not scope_ids and not group_scopes
        view = self._market.read_monitoring_bars(
            scope_ids, start=start, end=target, conn=conn
        )
        securities = view["securities"]
        scope, outcomes = self._compute(
            rule_key=rule_key,
            config=config,
            target_date=target_date,
            r1_subjects=r1_subjects,
            group_scopes=group_scopes,
            securities=securities,
            names=names,
            window_start=window_start,
        )
        scope_digest, input_digest, interval = _evaluation_identity_parts(
            rule_key, scope, securities, target_date
        )
        identity = _digest(
            {
                "ruleKey": rule_key,
                "ruleVersion": config["version"],
                "targetDate": target_date,
                "scopeDigest": scope_digest,
                "inputDigest": input_digest,
            }
        )
        summary = _outcome_summary(outcomes)
        coverage = {
            "targetDate": target_date,
            "marketTargetDate": view.get("targetTradeDate"),
            "calendarAvailable": view.get("calendarAvailable"),
            "subjects": len(outcomes),
            "evaluable": summary["evaluable"],
            "insufficient": summary["insufficient"],
            "unknown": summary["unknown"],
        }
        if empty_scope:
            coverage["scopeNote"] = "没有可评估对象；已发布空评估并记为覆盖不足。"
        with self._tx(conn) as managed:
            existing = store.evaluation_by_identity(managed, identity)
            if existing is not None:
                # 数据更正后又回退到旧输入：恢复旧评估为发布，同日新发布降级，
                # 避免工作台继续展示按已不存在的更正数据算出的结果。
                if existing["status"] == EVALUATION_SUPERSEDED:
                    store.republish(
                        managed,
                        rule_key=rule_key,
                        target_date=target_date,
                        evaluation_id=existing["evaluationId"],
                    )
                return {
                    "ruleKey": rule_key,
                    "ruleVersion": config["version"],
                    "targetDate": target_date,
                    "status": "reused",
                    "evaluationId": existing["evaluationId"],
                    "subjects": existing["summary"].get("subjects", len(outcomes)),
                    "evaluable": existing["summary"].get("evaluable", 0),
                    "matched": existing["summary"].get("matched", 0),
                    "insufficient": existing["summary"].get("insufficient", 0),
                    "reason": None,
                }
            evaluation_id = _new_id("monev")
            store.insert_evaluation(
                managed,
                evaluation_id=evaluation_id,
                run_id=run_id,
                rule_key=rule_key,
                rule_version=config["version"],
                target_date=target_date,
                scope_digest=scope_digest,
                input_digest=input_digest,
                identity=identity,
                interval_start=interval["start"],
                interval_end=interval["end"],
                scope=scope,
                coverage=coverage,
                summary=summary,
                created_at=stamp,
            )
            for position, outcome in enumerate(outcomes):
                result = outcome["result"]
                store.insert_result(
                    managed,
                    evaluation_id=evaluation_id,
                    position=position,
                    subject_kind=outcome["subjectKind"],
                    subject_id=outcome["subjectId"],
                    matched=result["matched"],
                    direction=result["direction"],
                    measurements=result["measurements"],
                    thresholds=result["thresholds"],
                    coverage=result["coverage"],
                    reasons=result["reasons"],
                    data_status=result["dataStatus"],
                )
            store.supersede_previous(
                managed,
                rule_key=rule_key,
                target_date=target_date,
                new_id=evaluation_id,
            )
            for scope_row in group_scopes:
                if scope_row.get("fixed"):
                    continue
                store.insert_group_scope(
                    managed,
                    rule_key=rule_key,
                    target_date=target_date,
                    group_id=scope_row["groupId"],
                    members=scope_row["members"],
                    digest=scope_row["digest"],
                    created_at=stamp,
                )
        return {
            "ruleKey": rule_key,
            "ruleVersion": config["version"],
            "targetDate": target_date,
            "status": "insufficient" if summary["evaluable"] == 0 else "published",
            "evaluationId": evaluation_id,
            "subjects": summary["subjects"],
            "evaluable": summary["evaluable"],
            "matched": summary["matched"],
            "insufficient": summary["insufficient"],
            "reason": None if summary["evaluable"] else "没有可评估对象；已记录覆盖原因。",
        }

    def _compute(
        self,
        *,
        rule_key: str,
        config: dict[str, Any],
        target_date: str,
        r1_subjects: list[dict[str, Any]],
        group_scopes: list[dict[str, Any]],
        securities: dict[str, Any],
        names: dict[str, str],
        window_start: date | None = None,
    ) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        target = date.fromisoformat(target_date)
        params = config["params"]
        outcomes: list[dict[str, Any]] = []
        if rule_key == "R1":
            scope_securities = sorted({item["securityId"] for item in r1_subjects})
            for subject in sorted(r1_subjects, key=lambda item: item["securityId"]):
                bars = _bars_until(securities.get(subject["securityId"], {}).get("bars", []), target)
                result = rule_functions.evaluate_r1(
                    bars=bars,
                    target=target,
                    params=params,
                    selection_dates=subject["selectionDates"],
                    state=subject["state"],
                    evidence_known=subject["known"],
                )
                outcomes.append(
                    _outcome(SUBJECT_SECURITY, subject["securityId"], result)
                )
            scope = {"subjectKind": SUBJECT_SECURITY, "securities": scope_securities}
            return scope, outcomes
        if rule_key == "R6":
            groups_scope = []
            for group in group_scopes:
                members = []
                for security_id in group["members"]:
                    entry = securities.get(security_id, {})
                    bars = _bars_until(entry.get("bars", []), target)
                    members.append(
                        {"securityId": security_id, "bars": bars, "name": names.get(security_id, "")}
                    )
                result = rule_functions.evaluate_r6(
                    group_id=group["groupId"],
                    group_name=group["name"],
                    members=members,
                    params=params,
                    window_start=window_start,
                    window_end=target,
                )
                outcomes.append(_outcome(SUBJECT_GROUP, group["groupId"], result))
                groups_scope.append(
                    {"groupId": group["groupId"], "members": group["members"], "digest": group["digest"]}
                )
            scope = {"subjectKind": SUBJECT_GROUP, "groups": groups_scope}
            return scope, outcomes
        scope_securities = sorted(securities.keys())
        evaluator = rule_functions.RULE_EVALUATORS[rule_key]
        for security_id in scope_securities:
            bars = _bars_until(securities.get(security_id, {}).get("bars", []), target)
            result = evaluator(bars=bars, target=target, params=params)
            outcomes.append(_outcome(SUBJECT_SECURITY, security_id, result))
        return {"subjectKind": SUBJECT_SECURITY, "securities": scope_securities}, outcomes

    def _r1_subjects(
        self,
        conn: sqlite3.Connection,
        config: dict[str, Any],
        target_date: str,
        *,
        date_cutoff: str,
    ) -> list[dict[str, Any]]:
        rows = conn.execute(
            "SELECT c.candidate_id, c.security_id, c.state, c.revision, c.first_seen_at,"
            " MAX(s.import_date) AS last_selected"
            " FROM candidates c JOIN daily_selections s ON s.security_id = c.security_id"
            " WHERE c.first_seen_at <= ? AND s.import_date <= ?"
            " GROUP BY c.candidate_id",
            (date_cutoff, target_date),
        ).fetchall()
        history: dict[str, list[sqlite3.Row]] = {}
        for row in conn.execute(
            "SELECT candidate_id, to_state, acted_at FROM candidate_history"
            " WHERE acted_at <= ? ORDER BY candidate_id ASC, id ASC",
            (date_cutoff,),
        ).fetchall():
            history.setdefault(row["candidate_id"], []).append(row)
        totals: dict[str, int] = {}
        for row in conn.execute(
            "SELECT candidate_id, COUNT(*) AS n FROM candidate_history GROUP BY candidate_id"
        ).fetchall():
            totals[row["candidate_id"]] = int(row["n"])
        states = [str(item) for item in config["params"].get("states", [])]
        subjects: list[dict[str, Any]] = []
        for row in rows:
            before = history.get(row["candidate_id"])
            if before:
                state = before[-1]["to_state"]
                known = True
            elif totals.get(row["candidate_id"], 0) == 0 and int(row["revision"]) == 0:
                # 从未有过动作：导入即待归类，可以确定当时状态。
                state = "pending"
                known = True
            elif totals.get(row["candidate_id"], 0) == 0:
                state = None
                known = False
            else:
                # 有动作但都发生在评估日之后：评估当时仍是导入后的初始状态。
                state = "pending"
                known = True
            if known and state not in states:
                continue
            subjects.append(
                {
                    "securityId": row["security_id"],
                    "candidateId": row["candidate_id"],
                    "state": state,
                    "known": known,
                    "selectionDates": [str(row["last_selected"])],
                }
            )
        return subjects

    def _prepare_group_scopes(
        self,
        conn: sqlite3.Connection,
        rule_key: str,
        target_date: str,
        config: dict[str, Any],
    ) -> list[dict[str, Any]]:
        wanted = [str(item) for item in config["scope"].get("groupIds", [])]
        groups = observation_store.groups(conn)
        known = {row["groupId"]: row for row in groups}
        selected = [known[group_id] for group_id in wanted if group_id in known] if wanted else groups
        scopes = []
        for group in selected:
            fixed = store.group_scope(conn, rule_key, target_date, group["groupId"])
            if fixed is not None:
                members = [str(item) for item in fixed["members"]]
                scopes.append(
                    {
                        "groupId": group["groupId"],
                        "name": group["name"],
                        "members": members,
                        "digest": fixed["digest"],
                        "fixed": True,
                    }
                )
                continue
            members = sorted(
                row["securityId"]
                for row in observation_store.observed_stocks(conn, group["groupId"])
            )
            scopes.append(
                {
                    "groupId": group["groupId"],
                    "name": group["name"],
                    "members": members,
                    "digest": _digest({"groupId": group["groupId"], "members": members}),
                    "fixed": False,
                }
            )
        return scopes

    def _load_start(self, rule_key: str, target: date, r1_subjects: list[dict[str, Any]]) -> date:
        if rule_key == "R1" and r1_subjects:
            earliest = min(
                date.fromisoformat(subject["selectionDates"][0])
                for subject in r1_subjects
            )
            return earliest - timedelta(days=10)
        return target - timedelta(days=MAX_LOOKBACK_DAYS)

    # --- 到期判断 ---

    def _due_dates(
        self, pending_days: int = MAX_PENDING_DAYS, *, conn: sqlite3.Connection | None = None
    ) -> list[str]:
        with self._tx(conn, read_only=True) as managed:
            latest = _latest_market_date(managed)
            if latest is None:
                return []
            due = _pending_trade_days(managed, latest, pending_days)
            if due is None:
                return []
            # 数据补数或更正后：同一评估日的最新数据签名不同，重新评估最近一日，
            # 新结果归入原评估交易日并把旧发布标为 superseded。
            if latest not in due:
                signature = market_store.signature(managed)
                last = store.latest_finished_run(managed)
                if last is None or last.get("marketSignature") != signature:
                    due.append(latest)
            return sorted(set(due))

    def _pending_dates(self, conn: sqlite3.Connection, latest: str | None) -> list[str]:
        if latest is None:
            return []
        return _pending_trade_days(conn, latest, MAX_PENDING_DAYS) or []

    def _check_trade_date(self, target_date: str) -> None:
        with self._storage.transaction(read_only=True) as conn:
            trade_days = {row.isoformat() for row in market_store.trade_dates(conn)}
            stored = conn.execute(
                "SELECT 1 FROM market_raw_bars WHERE trade_date = ? LIMIT 1", (target_date,)
            ).fetchone()
        # 本地日历只覆盖最近月份；更早的历史按实际已提交行情判断是否可评估。
        if trade_days and target_date not in trade_days and stored is None:
            raise DomainError(
                protocol.ERR_INVALID_INPUT, f"{target_date} 没有已提交行情或交易日历覆盖"
            )

    def _latest_market_date(self) -> str | None:
        with self._storage.transaction(read_only=True) as conn:
            return _latest_market_date(conn)

    def _market_signature_using(self, conn: sqlite3.Connection | None) -> str | None:
        with self._tx(conn, read_only=True) as managed:
            return market_store.signature(managed)

    def _security_names(self, conn: sqlite3.Connection) -> dict[str, str]:
        ids = market_store.scope_ids(conn)
        return self._catalog.names_for(ids)

    def _market_context(self, conn: sqlite3.Connection, security_id: str | None) -> dict[str, Any]:
        if security_id is None:
            return {
                "firstDate": None,
                "latestDate": None,
                "seriesVersion": None,
                "adjust": "qfq",
                "adjustLabel": "前复权",
            }
        head = market_store.series_head(conn, security_id)
        return {
            "firstDate": None if head is None else head["firstDate"],
            "latestDate": None if head is None else head["latestDate"],
            "seriesVersion": None if head is None else head["seriesVersion"],
            "adjust": "qfq",
            "adjustLabel": "前复权",
        }

    # --- 回执 ---

    def _record(
        self,
        conn: sqlite3.Connection | None,
        *,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        command: str,
        result: dict[str, Any],
        now: datetime,
    ) -> None:
        if conn is not None:
            self._record_conn(conn, request_id, actor_id, fingerprint, command, result, now)
            return
        with self._tx(None) as managed:
            self._record_conn(managed, request_id, actor_id, fingerprint, command, result, now)

    def _record_conn(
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


# --- 纯函数辅助 -----------------------------------------------------------


def _pending_trade_days(
    conn: sqlite3.Connection, latest: str, limit: int
) -> list[str] | None:
    """最近 limit 个交易日里尚未按当前规则版本完整发布的日期。

    没有任何启用规则时返回 None：调用方据此区分「无需评估」与「已全部评估」。
    """
    trade_days = [row.isoformat() for row in market_store.trade_dates(conn)]
    rules = [row for row in store.rules(conn) if row["enabled"]]
    if not rules:
        return None
    enabled = [row["ruleKey"] for row in rules]
    versions = {row["ruleKey"]: row["version"] for row in rules}
    pending: list[str] = []
    for day in [item for item in trade_days if item <= latest][-limit:]:
        published = {row["ruleKey"]: row for row in store.published_for_date(conn, day)}
        if any(rule_key not in published for rule_key in enabled):
            pending.append(day)
            continue
        # 最新交易日上，规则版本调整后应使用新版本重新评估；历史日期不追溯。
        if day == latest and any(
            published[rule_key]["ruleVersion"] != versions[rule_key]
            for rule_key in enabled
        ):
            pending.append(day)
    return pending


def _latest_market_date(conn: sqlite3.Connection) -> str | None:
    row = conn.execute("SELECT MAX(latest_date) AS latest FROM market_series").fetchone()
    return None if row is None or row["latest"] is None else str(row["latest"])


def _window_start_date(conn: sqlite3.Connection, target: date, window: int) -> date | None:
    """评估日之前第 window+1 个交易日；日历不足以确定时返回 None。"""
    days = market_store.trade_dates(conn, end=target)
    if len(days) < window + 1:
        return None
    return days[-window - 1]


def _rules_with_versions(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    result = []
    for rule in store.rules(conn):
        result.append({**rule, "versions": store.rule_versions(conn, rule["ruleKey"])})
    return result


def _optional_text(raw: object) -> str | None:
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise DomainError(protocol.ERR_INVALID_INPUT, "参数必须是字符串")
    text = raw.strip()
    return text or None


def _missing_groups(conn: sqlite3.Connection, group_ids: list[str]) -> list[str]:
    known = {row["groupId"] for row in observation_store.groups(conn)}
    return [group_id for group_id in group_ids if group_id not in known]


def _group_names(conn: sqlite3.Connection) -> dict[str, str]:
    return {row["groupId"]: row["name"] for row in observation_store.groups(conn)}


def _bars_until(bars: list[Any], target: date) -> list[Any]:
    return [item for item in bars if item.trade_date <= target]


def _outcome(subject_kind: str, subject_id: str, result: dict[str, Any]) -> dict[str, Any]:
    return {"subjectKind": subject_kind, "subjectId": subject_id, "result": result}


def _outcome_summary(outcomes: list[dict[str, Any]]) -> dict[str, Any]:
    evaluable = matched = insufficient = unknown = 0
    for outcome in outcomes:
        result = outcome["result"]
        status = result["dataStatus"]
        if status == DATA_EVALUATED:
            evaluable += 1
            if result["matched"]:
                matched += 1
        elif status == DATA_UNKNOWN:
            unknown += 1
        else:
            insufficient += 1
    return {
        "subjects": len(outcomes),
        "evaluable": evaluable,
        "matched": matched,
        "insufficient": insufficient,
        "unknown": unknown,
    }


def _evaluation_identity_parts(
    rule_key: str,
    scope: dict[str, Any],
    securities: dict[str, Any],
    target_date: str,
) -> tuple[str, str, dict[str, str | None]]:
    if rule_key == "R6":
        scope_digest = _digest(scope)
        members = [
            security_id
            for group in scope.get("groups", [])
            for security_id in group.get("members", [])
        ]
    else:
        scope_digest = _digest({"subjectKind": scope.get("subjectKind"), "ids": scope.get("securities", [])})
        members = list(scope.get("securities", []))
    parts = []
    first_dates: list[str] = []
    latest_dates: list[str] = []
    for security_id in sorted(set(members)):
        entry = securities.get(security_id, {})
        bars = _bars_until(entry.get("bars", []), date.fromisoformat(target_date))
        if bars:
            first_dates.append(bars[0].trade_date.isoformat())
            latest_dates.append(bars[-1].trade_date.isoformat())
        # 身份只取规则实际使用的日线内容，不取序列版本号：数据更正后又回退到
        # 同一批日线时，重新评估应命中旧身份并恢复旧发布，而不是再发一版。
        parts.append(
            {
                "securityId": security_id,
                "bars": _bars_digest(bars),
            }
        )
    input_digest = _digest(parts)
    interval = {
        "start": min(first_dates) if first_dates else None,
        "end": max(latest_dates) if latest_dates else None,
    }
    return scope_digest, input_digest, interval


def _results_by_explicit_ids(
    conn: sqlite3.Connection, result_ids: list[str], start_date: str, end_date: str
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """按显式结果 ID 反推本次固定的评估与结果；越界或非命中明确报错。

    结果 ID 来自浏览时读到的命中依据；之后同日发布了新评估也不影响旧结果，
    复盘固定的正是用户当时看到的那些行。
    """
    rows = {row["resultId"]: row for row in store.results_by_ids(conn, result_ids)}
    missing = [result_id for result_id in result_ids if result_id not in rows]
    if missing:
        raise DomainError(
            protocol.ERR_NOT_FOUND,
            f"没有监控结果：{missing[0]}；请重新浏览命中结果后再留存。",
        )
    selected = [rows[result_id] for result_id in result_ids]
    for row in selected:
        if not start_date <= row["targetDate"] <= end_date:
            raise DomainError(
                protocol.ERR_INVALID_INPUT,
                f"结果 {row['resultId']} 的评估日 {row['targetDate']} 不在所选范围内",
            )
        if not row["matched"]:
            raise DomainError(
                protocol.ERR_INVALID_INPUT,
                f"结果 {row['resultId']} 不是命中结果，不能留存",
            )
    evaluations = list(
        {
            row["evaluationId"]: {
                "ruleKey": row["ruleKey"],
                "ruleVersion": row["ruleVersion"],
                "evaluationId": row["evaluationId"],
                "targetDate": row["targetDate"],
                "summary": {},
            }
            for row in selected
        }.values()
    )
    return evaluations, selected


def _merge_hits(
    results: list[dict[str, Any]],
    evaluations: list[dict[str, Any]],
    *,
    views: dict[tuple[str, str], str],
    names: dict[str, str],
    groups: dict[str, str],
    security_id: str | None,
    group_id: str | None,
    include_viewed: bool,
) -> list[dict[str, Any]]:
    evaluation_by_id = {row["evaluationId"]: row for row in evaluations}
    merged: dict[tuple[str, str], dict[str, Any]] = {}
    for row in results:
        if not row["matched"]:
            continue
        subject_kind = row["subjectKind"]
        subject = row["subjectId"]
        if security_id is not None and not (subject_kind == SUBJECT_SECURITY and subject == security_id):
            continue
        if group_id is not None and not (subject_kind == SUBJECT_GROUP and subject == group_id):
            continue
        key = (subject_kind, subject)
        entry = merged.setdefault(
            key,
            {
                "targetDate": evaluation_by_id[row["evaluationId"]]["targetDate"],
                "subjectKind": subject_kind,
                "subjectId": subject,
                "securityId": subject if subject_kind == SUBJECT_SECURITY else None,
                "groupId": subject if subject_kind == SUBJECT_GROUP else None,
                "code": None,
                "exchange": None,
                "name": "",
                "direction": None,
                "ruleKeys": [],
                "viewedAt": None,
                "isNew": False,
                "evidence": [],
                "_directions": set(),
            },
        )
        evaluation = evaluation_by_id.get(row["evaluationId"], {})
        rule_key = evaluation.get("ruleKey")
        entry["evidence"].append(
            {
                "resultId": make_result_id(row["evaluationId"], subject_kind, subject),
                "ruleKey": rule_key,
                "ruleVersion": evaluation.get("ruleVersion"),
                "evaluationId": row["evaluationId"],
                "direction": row["direction"],
                "measurements": row["measurements"],
                "thresholds": row["thresholds"],
                "coverage": row["coverage"],
                "reasons": row["reasons"],
                "dataStatus": row["dataStatus"],
            }
        )
        if rule_key is not None and rule_key not in entry["ruleKeys"]:
            entry["ruleKeys"].append(rule_key)
        if row["direction"] is not None:
            entry["_directions"].add(row["direction"])
        if subject_kind == SUBJECT_SECURITY:
            code, _, exchange = subject.partition(".")
            entry["code"] = code
            entry["exchange"] = exchange
            entry["name"] = names.get(subject, "")
        else:
            entry["name"] = groups.get(subject, subject)
    hits: list[dict[str, Any]] = []
    for (subject_kind, subject), entry in merged.items():
        viewed_at = views.get((subject_kind, subject))
        directions = entry.pop("_directions")
        entry["direction"] = (
            "up" if directions == {"up"} else "down" if directions == {"down"} else "mixed"
        )
        entry["viewedAt"] = viewed_at
        entry["isNew"] = viewed_at is None
        entry["ruleKeys"] = [rule for rule in RULE_KEYS if rule in entry["ruleKeys"]]
        entry["evidence"].sort(key=lambda item: RULE_KEYS.index(item["ruleKey"]))
        if include_viewed or viewed_at is None:
            hits.append(entry)
    return hits


def _rule_totals(
    results: list[dict[str, Any]], evaluations: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    by_rule: dict[str, dict[str, Any]] = {}
    for evaluation in evaluations:
        by_rule[evaluation["ruleKey"]] = {
            "ruleKey": evaluation["ruleKey"],
            "ruleVersion": evaluation["ruleVersion"],
            "evaluated": 0,
            "matched": 0,
            "insufficient": 0,
            "unknown": 0,
        }
    for row in results:
        evaluation = next(
            (item for item in evaluations if item["evaluationId"] == row["evaluationId"]),
            None,
        )
        if evaluation is None:
            continue
        totals = by_rule[evaluation["ruleKey"]]
        if row["dataStatus"] == DATA_EVALUATED:
            totals["evaluated"] += 1
            if row["matched"]:
                totals["matched"] += 1
        elif row["dataStatus"] == DATA_UNKNOWN:
            totals["unknown"] += 1
        else:
            totals["insufficient"] += 1
    return [by_rule[key] for key in RULE_KEYS if key in by_rule]


def _empty_hits(
    date_text: str | None,
    dates: list[str],
    reason: str,
    offset: int,
    limit: int,
) -> dict[str, Any]:
    return {
        "date": date_text,
        "dates": dates,
        "hits": [],
        "total": 0,
        "offset": offset,
        "limit": limit,
        "totals": {"subjects": 0, "rules": []},
        "emptyReason": reason,
        "nextStep": "还没有任何已发布的监控结果；先确认行情已提交，再立即评估。",
    }


def _hits_next_step(target_date: str, count: int, empty_reason: str | None) -> str:
    if empty_reason == "insufficient-coverage":
        return (
            f"{target_date} 的评估已完成，但可评估对象不足；"
            "核对行情覆盖后再看，或调整规则的窗口与覆盖下限。"
        )
    if empty_reason == "no-hits":
        return f"{target_date} 已按当前规则评估，没有新的命中；历史提示仍保留在各自评估日。"
    if count:
        return "点击一条提示查看逐规则依据；看过后它仍留在原评估日列表。"
    return "选择另一个已评估日期，或立即评估最新交易日。"


def _filter_results(
    results: list[dict[str, Any]],
    *,
    security_id: str | None,
    group_id: str | None,
) -> list[dict[str, Any]]:
    filtered = []
    for row in results:
        if security_id is not None and not (
            row["subjectKind"] == SUBJECT_SECURITY and row["subjectId"] == security_id
        ):
            continue
        if group_id is not None and not (
            row["subjectKind"] == SUBJECT_GROUP and row["subjectId"] == group_id
        ):
            continue
        filtered.append(row)
    return filtered


def _review_summary(
    evaluations: list[dict[str, Any]], results: list[dict[str, Any]]
) -> dict[str, Any]:
    dates = sorted({row["targetDate"] for row in evaluations})
    by_rule: dict[str, dict[str, Any]] = {}
    for evaluation in evaluations:
        by_rule.setdefault(
            evaluation["ruleKey"],
            {
                "ruleKey": evaluation["ruleKey"],
                "ruleVersion": evaluation["ruleVersion"],
                "evaluable": 0,
                "matched": 0,
                "insufficient": 0,
            },
        )
    for row in results:
        evaluation = next(
            (item for item in evaluations if item["evaluationId"] == row["evaluationId"]),
            None,
        )
        if evaluation is None:
            continue
        summary = by_rule[evaluation["ruleKey"]]
        if row["dataStatus"] == DATA_EVALUATED:
            summary["evaluable"] += 1
            if row["matched"]:
                summary["matched"] += 1
        else:
            summary["insufficient"] += 1
    return {"dates": dates, "rules": [by_rule[key] for key in RULE_KEYS if key in by_rule]}


def _previous_view(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "ruleKey": row["ruleKey"],
        "targetDate": row["targetDate"],
        "matched": row["matched"],
        "direction": row["direction"],
        "measurements": row["measurements"],
    }


def _reviews_for_subject(
    conn: sqlite3.Connection,
    target_date: str,
    subject_kind: str,
    subject_id: str,
) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT DISTINCT rv.review_id, rv.label, rv.created_at"
        " FROM monitor_review_results rr"
        " JOIN monitor_reviews rv ON rv.review_id = rr.review_id"
        " JOIN monitor_evaluations e ON e.evaluation_id = rr.evaluation_id"
        " WHERE e.target_date = ? AND rr.subject_kind = ? AND rr.subject_id = ?"
        " ORDER BY rv.created_at DESC",
        (target_date, subject_kind, subject_id),
    ).fetchall()
    return [
        {"reviewId": row["review_id"], "label": row["label"], "createdAt": row["created_at"]}
        for row in rows
    ]


def _skipped_summary(
    rule_key: str, version: int, target_date: str, reason: str
) -> dict[str, Any]:
    return {
        "ruleKey": rule_key,
        "ruleVersion": version,
        "targetDate": target_date,
        "status": "reused",
        "evaluationId": "",
        "subjects": 0,
        "evaluable": 0,
        "matched": 0,
        "insufficient": 0,
        "reason": reason,
    }


def _run_message(evaluations: list[dict[str, Any]], failures: list[str]) -> str:
    if failures:
        return "部分规则未能评估：" + "；".join(failures[:3])
    if not evaluations:
        return "没有需要评估的规则。"
    published = sum(1 for item in evaluations if item["status"] == "published")
    reused = sum(1 for item in evaluations if item["status"] == "reused")
    matched = sum(int(item.get("matched") or 0) for item in evaluations)
    return f"评估 {len(evaluations)} 项：新发布 {published}，读回已有 {reused}，命中 {matched}。"


def _run_next_step(
    published: bool, failures: list[str], evaluations: list[dict[str, Any]]
) -> str:
    if failures and not evaluations:
        return failures[0]
    if failures:
        return "部分规则未完成：" + failures[0]
    if not published:
        return "相同规则依据已经评估过，直接读回已有结果。"
    return "新结果已归入对应评估交易日；工作台按最新有效结果展示。"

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
    EVALUATION_PUBLISHED,
    EVALUATION_SUPERSEDED,
    HITS_PAGE,
    MAX_HITS_EVALUATION_IDS,
    MAX_HITS_GROUP_IDS,
    MAX_HITS_PAGE,
    MAX_HITS_SECURITY_IDS,
    MAX_MONITOR_DATES,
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
    normalize_id_list,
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
READ_GRID = "monitoring.grid"
READ_RULES = "monitoring.rules"
READ_REVIEWS = "monitoring.reviews"
READ_REVIEW = "monitoring.review"
READ_SIGNAL = "monitoring.signal"
READ_DATES = "monitoring.dates"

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
        defer_recovery: bool = False,
    ) -> None:
        self._storage = storage
        self._catalog = catalog
        self._market = market
        self._clock = clock
        self._auto_check = auto_check
        self._auto_check_default = auto_check
        self._check_interval = check_interval
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._run_lock = threading.Lock()
        #: 手工运行队列与同 requestId 的在途受理。受理时先写一条 queued 运行
        #: 记录（runId 因此可找回），队列只保存待执行的意图；评估与回执仍由
        #: 后台线程按正常事务写入。
        self._queue_lock = threading.Lock()
        self._queue: list[dict[str, Any]] = []
        self._pending: dict[str, dict[str, Any]] = {}
        self._preserve_queue = False
        self._recovery_done = False
        if not defer_recovery:
            self.recover_startup()

    def recover_startup(self) -> None:
        """启动收尾：补齐默认规则并把上次中断的运行按持久记录标为待核对。

        维护自检阶段推迟这一步：只有恢复接单边界持久化之后才允许监控写入。
        重复调用幂等。
        """
        if self._recovery_done:
            return
        self._recovery_done = True
        stamp = utc_stamp(self._clock())
        with self._storage.transaction() as conn:
            store.ensure_default_rules(conn, stamp)
            store.stale_runs(conn, stamp)

    # --- 生命周期 ---

    def start(self) -> None:
        """启动后台线程：消费手工运行队列，并（按需）检查到期周期。

        监控与业务请求分别使用独立的 SQLite 连接（与 Market 后台线程同一模式），
        后台运行不会与请求处理共用主连接，也不会阻塞业务请求。`auto_check=False`
        只是关掉定时到期检查，手工运行的队列仍由同一线程消费。
        """
        if self._thread is not None:
            return
        if self._stop.is_set():
            return
        self._thread = threading.Thread(target=self._scheduler, name="monitoring-check", daemon=True)
        self._thread.start()

    def pause_auto(self) -> None:
        """收尾前停止自动检查到期/待补周期；已受理的手工轮次仍按原路径结算。"""
        self._auto_check = False

    def close(self, *, preserve_queue: bool = False) -> bool:
        """停止后台线程：默认把未开始的受理结算为失败。

        `preserve_queue=True` 用于维护冻结：已受理但尚未开始的手工轮次留在队列里，
        由 `resume()` 继续消费；真正关闭 Core 时才放弃它们。
        """
        self._preserve_queue = preserve_queue
        self._stop.set()
        self._wake.set()
        abandoned: list[str] = []
        with self._queue_lock:
            if not preserve_queue:
                abandoned = [job["run_id"] for job in self._queue]
                self._queue.clear()
                self._pending.clear()
        if not preserve_queue:
            self._abandon_queued(abandoned)
        thread = self._thread
        if thread is not None and thread.is_alive():
            # 单条规则的计算不可中断；这里只等它在规则/日期之间看到停止标志后收尾。
            thread.join(timeout=3.0)
            if thread.is_alive():
                return False
        self._thread = None
        return True

    def resume(self) -> bool:
        """维护中止后恢复手工队列与自动检查。

        `close()` 会永久置位停止标志；只有确认旧线程已经退出后才重建，避免在旧线程
        仍写库时又启动第二个消费者。返回 False 表示需要重启 Core 才能安全恢复。
        """
        thread = self._thread
        if thread is not None and thread.is_alive():
            return False
        self._preserve_queue = False
        self._stop.clear()
        self._auto_check = self._auto_check_default
        self._thread = None
        self.start()
        return self._thread is not None and self._thread.is_alive()

    def abandon_queued(self) -> int:
        """把尚未开始的手工受理结算为失败；维护备份前调用，返回处理条数。

        冻结为了支持 abort 会先保留队列；一旦决定取备份并交班，队列里的受理必须
        先落成失败事实再进入快照，否则备份后关闭进程还会写库，导致备份与当前库
        不一致。abort 分支不调用这里，队列会由 `resume()` 继续消费。
        """
        with self._queue_lock:
            abandoned = [job["run_id"] for job in self._queue]
            self._queue.clear()
            self._pending.clear()
        self._abandon_queued(abandoned)
        return len(abandoned)

    def _abandon_queued(self, run_ids: list[str]) -> None:
        """把 worker 关闭时尚未开始的受理写成失败事实，保留可找回的 runId。"""
        if not run_ids:
            return
        with self._storage.transaction() as conn:
            store.fail_runs(
                conn,
                run_ids=run_ids,
                finished_at=utc_stamp(self._clock()),
                message="worker 正在关闭，这一轮尚未开始执行；可用原 requestId 重新受理。",
            )

    def request_check(self) -> None:
        """Market 发布新行情后唤醒一次到期检查；不阻塞发布方。"""
        self._wake.set()

    def _scheduler(self) -> None:
        conn = self._storage.connect_worker()
        try:
            # 启动时先等一小会，让 Market 的启动轮次先登记；手工运行入队会提前唤醒。
            if self._wake.wait(2.0):
                self._wake.clear()
            if self._stop.is_set():
                return
            while not self._stop.is_set():
                try:
                    # 自动检查先跑、手工受理随后按 FIFO 执行：手工轮次总是本轮最后一个
                    # 结束的 run，工作台按 lastRun.runId 判断受理轮次完成时不会错过它。
                    if self._auto_check and not self._stop.is_set():
                        self.check_due(conn=conn)
                    self._drain_queue(conn)
                except Exception as exc:  # 后台检查失败不能拖垮 worker
                    print(
                        f"[dailyscreen-core] 监控后台运行失败：{type(exc).__name__}: {exc}",
                        file=sys.stderr,
                        flush=True,
                    )
                self._wake.wait(self._check_interval)
                self._wake.clear()
        finally:
            if not self._preserve_queue:
                with self._queue_lock:
                    self._queue.clear()
                    self._pending.clear()
            conn.close()

    def _drain_queue(self, conn: sqlite3.Connection) -> None:
        """按 FIFO 消费本轮已受理的手工运行；停止标志置位后不再开始新的一轮。"""
        while not self._stop.is_set():
            # 先取得运行锁再出队：排队中的受理在 `monitoring.status.queued` 里如实
            # 可见，不会因为在等运行锁而暂时从队列消失。
            with self._run_lock:
                if self._stop.is_set():
                    return
                with self._queue_lock:
                    job = self._queue.pop(0) if self._queue else None
                if job is None:
                    return
                try:
                    self._run(
                        trigger="manual",
                        target_dates=job["target_dates"],
                        rule_keys=job["rule_keys"],
                        run_id=job["run_id"],
                        conn=conn,
                        receipt=(job["request_id"], job["actor_id"], job["fingerprint"]),
                    )
                except Exception as exc:
                    print(
                        f"[dailyscreen-core] 手工监控运行失败（{job['run_id']}）："
                        f"{type(exc).__name__}: {exc}",
                        file=sys.stderr,
                        flush=True,
                    )
                    with self._tx(conn) as managed:
                        store.fail_runs(
                            managed,
                            run_ids=[job["run_id"]],
                            finished_at=utc_stamp(self._clock()),
                            message="评估未能结算；请按原请求核对或重试。",
                        )
                finally:
                    with self._queue_lock:
                        self._pending.pop(job["request_id"], None)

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
            latest_target = self._market.latest_trade_date(conn)
            latest_run = store.latest_finished_run(conn)
            rules = _rules_with_versions(conn)
            evaluated_dates = store.published_dates(conn)
            pending = self._pending_dates(conn, latest_target)
            latest_evaluated = evaluated_dates[0] if evaluated_dates else None
            run_state = self._pending_run_state(conn)
            recent_runs = store.recent_runs(conn, limit=5)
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
            "recentRuns": recent_runs,
            "running": run_state["running"],
            "queued": run_state["queued"],
            "pendingDates": pending,
            "marketSignature": market_signature,
            "nextStep": reasons[0] if reasons else "监控结果均基于当前已提交行情。",
            "checkedAt": utc_stamp(now),
        }

    def _pending_run_state(self, conn: sqlite3.Connection) -> dict[str, Any]:
        """正在运行/排队中的轮次：未结算的 run 行，与内存队列一一对应。

        受理时已经写入 `queued` 运行记录，所以这里不再额外加进程内队列长度，
        否则同一条受理会被重复计数。已被线程取走的轮次由 `_run` 标为 running。
        """
        unfinished = store.unfinished_runs(conn)
        running_rows = [row for row in unfinished if row["status"] == "running"]
        queued = sum(1 for row in unfinished if row["status"] == "queued")
        running = None
        if running_rows:
            row = running_rows[-1]
            running = {
                "runId": row["runId"],
                "trigger": row["trigger"],
                "targetDates": row["targetDates"],
                "startedAt": row["startedAt"],
            }
            # 正常只有一行正在运行；异常残留的额外行按排队数如实报告。
            queued += max(0, len(running_rows) - 1)
        return {"running": running, "queued": queued}

    def read_signal(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """监控发布状态摘要：工作台据此判断是否需要回读结果，不返回大列表。

        `publishedSignature` 覆盖已发布评估的固定身份、最近一个「产生发布」的轮次
        结束时刻与规则版本：同一依据重跑（只读回旧结果）不改变发布签名，发布新
        结果或调整规则才会变化。`latestRunFinishedAt` 单独报告最近完成轮次，
        供运行进度展示。
        """
        now = self._clock()
        with self._storage.transaction(read_only=True) as conn:
            rows = conn.execute(
                "SELECT evaluation_id, rule_key, target_date, status"
                " FROM monitor_evaluations WHERE status = ?"
                " ORDER BY target_date ASC, rule_key ASC",
                (EVALUATION_PUBLISHED,),
            ).fetchall()
            evaluations = [
                [row["evaluation_id"], row["rule_key"], row["target_date"], row["status"]]
                for row in rows
            ]
            latest_evaluated = (
                max(str(row["target_date"]) for row in rows) if rows else None
            )
            # 只有真正产出已发布结果的轮次才参与发布签名：补数后重跑读回旧结果
            # 不应让工作台误以为有新的发布；轮次进度由 latestRunFinishedAt 报告。
            published_finished = conn.execute(
                "SELECT MAX(r.finished_at) AS finished FROM monitor_evaluations e"
                " JOIN monitor_runs r ON r.run_id = e.run_id WHERE e.status = ?",
                (EVALUATION_PUBLISHED,),
            ).fetchone()["finished"]
            latest_run = store.latest_finished_run(conn)
            rules_digest = _rules_digest(conn)
            rules_version = _rules_version(conn)
        signature = _digest(
            {
                "evaluations": evaluations,
                "publishedRunFinishedAt": published_finished,
                "rules": rules_digest,
            }
        )
        return {
            "publishedSignature": signature,
            "latestEvaluatedDate": latest_evaluated,
            "latestRunFinishedAt": None if latest_run is None else latest_run["finishedAt"],
            "rulesVersion": rules_version,
            "checkedAt": utc_stamp(now),
        }

    def read_dates(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """已发布评估日列表（倒序）：可按范围收窄，超过上限时如实标记截断。"""
        data = payload or {}
        start = normalize_optional_date(data.get("start"), "start")
        end = normalize_optional_date(data.get("end"), "end")
        if start is not None and end is not None and start > end:
            raise DomainError(protocol.ERR_INVALID_INPUT, "起始日不能晚于结束日")
        limit = data.get("limit", MAX_MONITOR_DATES)
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= MAX_MONITOR_DATES:
            raise DomainError(
                protocol.ERR_INVALID_INPUT, f"limit 必须在 1..{MAX_MONITOR_DATES} 之间"
            )
        with self._storage.transaction(read_only=True) as conn:
            dates, truncated = store.published_dates_range(
                conn, start=start, end=end, limit=limit
            )
        return {"dates": dates, "start": start, "end": end, "truncated": truncated}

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
        # 「提供了这一维」与「没有提供」不同：空数组表示这一维不允许任何主体，
        # Host 的证券委派会显式传 groupIds=[]，组提示据此排除在范围外。
        security_ids = (
            None
            if data.get("securityIds") is None
            else normalize_id_list(
                data.get("securityIds"), "securityIds", MAX_HITS_SECURITY_IDS
            )
        )
        group_ids = (
            None
            if data.get("groupIds") is None
            else normalize_id_list(data.get("groupIds"), "groupIds", MAX_HITS_GROUP_IDS)
        )
        evaluation_ids = normalize_id_list(
            data.get("evaluationIds"), "evaluationIds", MAX_HITS_EVALUATION_IDS
        )
        include_viewed = data.get("includeViewed", True)
        if not isinstance(include_viewed, bool):
            raise DomainError(protocol.ERR_INVALID_INPUT, "includeViewed 必须是 true 或 false")
        with self._storage.transaction(read_only=True) as conn:
            # 最近 60 个评估日只用于导航；历史日期仍按自身是否有发布读取。
            dates = store.published_dates(conn)
            target_date = requested_date or (dates[0] if dates else None)
            if evaluation_ids:
                # 固定评估读取：不限发布状态，日期缺省时取这些评估自己的评估日。
                evaluations = store.evaluations_by_ids(conn, evaluation_ids)
                _require_evaluations(evaluation_ids, evaluations)
                if requested_date is None:
                    target_date = max(row["targetDate"] for row in evaluations)
                evaluations = [
                    row for row in evaluations if row["targetDate"] == target_date
                ]
            else:
                if target_date is None:
                    return _empty_hits(None, dates, "no-evaluation", offset, limit)
                evaluations = store.published_for_date(conn, target_date)
            if rule_key is not None:
                evaluations = [row for row in evaluations if row["ruleKey"] == rule_key]
            if not evaluations:
                return _empty_hits(target_date, dates, "no-evaluation", offset, limit)
            views = store.views_for_date(conn, target_date)
            previous_matches = store.latest_previous_results(conn, target_date)
            results: list[dict[str, Any]] = []
            for evaluation in evaluations:
                results.extend(store.results_for_evaluation(conn, evaluation["evaluationId"]))
            # 委派范围在合并、分页与统计之前生效：Host 不会因先分页再过滤漏报。
            results = _filter_scope_results(
                results, security_ids=security_ids, group_ids=group_ids
            )
            names = self._security_names(conn)
            groups = _group_names(conn)
            hits = _merge_hits(
                results,
                evaluations,
                views=views,
                previous_matches=previous_matches,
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

    def read_grid(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """某个评估日的逐主体逐规则评估事实（矩阵与逐项核对用）。

        `hits` 只合并命中行，答不了「这一格是不是已评估未命中」。这里按已发布评估
        读出每条规则对每个主体的实际结果；R6 的组内成员清单会整段放大响应，只保留
        计数与方向广度等读数列。单元格没有结果时由界面按主体类型与规则范围区分
        「未评估」和「不适用」，Core 不替它猜。
        """
        data = payload or {}
        requested_date = normalize_optional_date(data.get("date"), "date")
        rule_key = (
            None
            if data.get("ruleKey") in (None, "")
            else normalize_rule_key(data.get("ruleKey"))
        )
        with self._storage.transaction(read_only=True) as conn:
            dates = store.published_dates(conn)
            target_date = requested_date or (dates[0] if dates else None)
            if target_date is None:
                return _empty_grid(None)
            evaluations = store.published_for_date(conn, target_date)
            if rule_key is not None:
                evaluations = [row for row in evaluations if row["ruleKey"] == rule_key]
            if not evaluations:
                return _empty_grid(target_date)
            names = self._security_names(conn)
            groups = _group_names(conn)
            subjects: dict[tuple[str, str], dict[str, Any]] = {}
            cells: list[dict[str, Any]] = []
            rules: list[dict[str, Any]] = []
            for evaluation in evaluations:
                counts = {"evaluated": 0, "matched": 0, "insufficient": 0, "unknown": 0}
                for result in store.results_for_evaluation(conn, evaluation["evaluationId"]):
                    if result["dataStatus"] == DATA_EVALUATED:
                        counts["evaluated"] += 1
                    elif result["dataStatus"] == DATA_UNKNOWN:
                        counts["unknown"] += 1
                    else:
                        counts["insufficient"] += 1
                    if result["matched"]:
                        counts["matched"] += 1
                    subject_kind = result["subjectKind"]
                    subject_id = result["subjectId"]
                    key = (subject_kind, subject_id)
                    if key not in subjects:
                        subjects[key] = _grid_subject(
                            subject_kind, subject_id, names, groups
                        )
                    cells.append(
                        {
                            "subjectKind": subject_kind,
                            "subjectId": subject_id,
                            "ruleKey": evaluation["ruleKey"],
                            "ruleVersion": evaluation["ruleVersion"],
                            "matched": result["matched"],
                            "direction": result["direction"],
                            "dataStatus": result["dataStatus"],
                            "measurements": _grid_measurements(result["measurements"]),
                            "thresholds": result["thresholds"],
                            "coverage": result["coverage"],
                            "reasons": result["reasons"],
                        }
                    )
                rules.append(
                    {
                        "ruleKey": evaluation["ruleKey"],
                        "ruleVersion": evaluation["ruleVersion"],
                        **counts,
                    }
                )
        ordered = sorted(subjects.values(), key=lambda row: (row["subjectKind"], row["subjectId"]))
        return {
            "date": target_date,
            "rules": rules,
            "subjects": ordered,
            "cells": cells,
            "nextStep": (
                "矩阵只展示已发布的逐项评估；空格表示该主体不在这一规则的评估范围。"
            ),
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
        evaluation_ids = normalize_id_list(
            data.get("evaluationIds"), "evaluationIds", MAX_HITS_EVALUATION_IDS
        )
        with self._storage.transaction(read_only=True) as conn:
            fixed = bool(evaluation_ids)
            if fixed:
                # 固定读取允许已 superseded 的评估：浏览时看到的依据不因之后补数而改变。
                evaluations = store.evaluations_by_ids(conn, evaluation_ids)
                _require_evaluations(evaluation_ids, evaluations)
                evaluations = [
                    row for row in evaluations if row["targetDate"] == target_date
                ]
                if not evaluations:
                    raise DomainError(
                        protocol.ERR_NOT_FOUND,
                        f"评估日 {target_date} 没有指定的评估；请核对 evaluationIds",
                    )
            else:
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
                previous_matches=store.latest_previous_results(conn, target_date),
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
            "fixed": fixed,
            "market": market,
            "previous": previous,
            "reviewedBy": reviewed_by,
            "nextStep": (
                "以上依据按固定评估读回，补数或新版本不改变这些测量值。"
                if fixed
                else "可附上原生引用继续分析，或在该观察组的个股详情里设置星标。"
            ),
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
                    previous_matches={},
                    names=names,
                    groups=groups,
                    security_id=None,
                    group_id=None,
                    include_viewed=True,
                )
                for hit in day_hits:
                    hit["isNew"] = False
                    hit["newRuleKeys"] = []
                hits.extend(day_hits)
        hits.sort(key=lambda row: (row["targetDate"], row["subjectId"]))
        return {
            "review": review,
            "results": hits,
            "nextStep": "以上结果按留存时固定的结果 ID 读回，不受之后补数或新版本影响。",
        }

    # --- 命令 ---

    def request_state(self, request_id: str) -> dict[str, Any] | None:
        """按受理身份读回监控轮次；重开后确认已受理任务而不是猜成功。"""
        with self._storage.transaction(read_only=True) as conn:
            run = store.run_for_request(conn, request_id)
        if run is None:
            return None
        return {
            "kind": "monitoring",
            "state": run.get("status") or "unknown",
            "runId": run.get("runId"),
            "phase": run.get("phase"),
            "message": run.get("message"),
        }

    def check_request_identity(self, request_id: str, command: str, fingerprint: str) -> None:
        """监控受理占用请求身份，关闭或重启后也不能被不同内容复用。"""
        with self._storage.transaction(read_only=True) as conn:
            accepted = store.request_fingerprint(conn, request_id)
        if accepted is not None and (command != COMMAND_RUN or accepted != fingerprint):
            raise DomainError(
                protocol.ERR_REQUEST_CONFLICT,
                f"requestId={request_id!r} 已用于一份监控评估；请换一个 requestId",
            )

    def run(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any] | None:
        """按需运行：同步只校验参数并算出到期日，再把本轮交给后台线程。

        立即返回受理结果；回执由后台线程在 `finish_run` 同一事务写入，因此
        stdin 在长评估期间仍可读取、取消和关闭请求。没有到期日或没有行情时
        不写业务事实，直接记录回执并返回原有结果。

        同一 `requestId` 先核对是否已在队列或运行中，再判断有没有待评估日期：
        否则后台自动评估补齐日期后，原请求的重试会提前写成 `up-to-date` 回执，
        而原任务仍在队列里。受理轮次先落一条 `queued` 运行记录，worker 关闭或
        进程中断后仍可按 `status.lastRun` 找回该 `runId`（不会只存在于内存）。
        """
        target_date = normalize_optional_date(payload.get("targetDate"), "targetDate")
        rule_keys = normalize_rule_keys(payload.get("ruleKeys"))
        pending_days = payload.get("pendingDays")
        if pending_days is not None and (
            isinstance(pending_days, bool) or not isinstance(pending_days, int) or not 1 <= pending_days <= 30
        ):
            raise DomainError(protocol.ERR_INVALID_INPUT, "pendingDays 必须在 1..30 之间")
        # 已受理身份必须先于「还有没有到期日」判断：到期日可能被后台自动评估补齐，
        # 但原请求并未结算，重试只能读回同一受理结果。
        with self._queue_lock:
            pending = self._pending.get(request_id)
            if pending is not None:
                if pending["fingerprint"] != fingerprint:
                    raise DomainError(
                        protocol.ERR_REQUEST_CONFLICT,
                        f"requestId={request_id!r} 已经用于另一份监控运行；请换一个 requestId",
                    )
                return pending["result"]
            # 后台可能在 Core 查回执之后、进入本方法之前已经完成原请求。
            if self._storage.get_receipt(request_id) is not None:
                return None  # Core 按原身份回放刚提交的回执。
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
        run_id = _new_id("monrun")
        accepted = {
            "requestId": request_id,
            "status": "accepted",
            "targetDates": target_dates,
            "runId": run_id,
            "nextStep": (
                f"已受理评估 {len(target_dates)} 个交易日（{run_id}）；"
                "可继续浏览，完成后按 monitoring.status 与最新发布结果读取。"
            ),
        }
        # 入队与运行记录在同一临界区内完成：`status` 立即能看到 queued 轮次，
        # 且不会出现「已返回 runId 但数据库里还没有这一轮」的窗口。
        with self._queue_lock:
            with self._storage.transaction() as conn:
                store.insert_run(
                    conn,
                    run_id=run_id,
                    trigger="manual",
                    target_dates=target_dates,
                    rule_keys=rule_keys,
                    market_signature=None,
                    started_at=utc_stamp(now),
                    status="queued",
                    phase="queued",
                    request_id=request_id,
                    fingerprint=fingerprint,
                )
            self._queue.append(
                {
                    "run_id": run_id,
                    "request_id": request_id,
                    "actor_id": actor_id,
                    "fingerprint": fingerprint,
                    "target_dates": target_dates,
                    "rule_keys": rule_keys,
                }
            )
            self._pending[request_id] = {"fingerprint": fingerprint, "result": accepted}
        self._wake.set()
        return accepted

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
            # 保存浏览当时看到的证据摘要：之后补数新增原因或方向变化时，
            # 当前摘要与它不同就重新标为「新增」。
            evidence: list[tuple[str, str | None, list[str]]] = []
            for evaluation in published:
                for row in store.results_for_evaluation(conn, evaluation["evaluationId"]):
                    if (
                        row["subjectKind"] == subject_kind
                        and row["subjectId"] == subject_id
                        and row["matched"]
                    ):
                        evidence.append(
                            (evaluation["ruleKey"], row["direction"], row["reasons"])
                        )
            evidence_digest = _evidence_digest(evidence) if evidence else None
            viewed_at = store.mark_viewed(
                conn,
                target_date=target_date,
                subject_kind=subject_kind,
                subject_id=subject_id,
                actor_id=actor_id,
                viewed_at=stamp,
                evidence_digest=evidence_digest,
            )
            result = {
                "requestId": request_id,
                "targetDate": target_date,
                "subjectKind": subject_kind,
                "subjectId": subject_id,
                "viewedAt": viewed_at,
                "evidenceDigest": evidence_digest,
                "nextStep": "已记录浏览；该日前如有补数新增原因或方向变化，会再次标为新增。",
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
        run_id: str | None = None,
    ) -> dict[str, Any]:
        """跑一轮评估并结算运行状态。

        正常评估路径把 `monitoring.run` 回执与 `finish_run` 放进同一个短事务：
        回执写失败时整轮结算回滚，调用方重试只会读回已发布的结果。`no-data` /
        `up-to-date` 没有业务写入，仍由 `run` 单独记录；后台到期检查不传 receipt。
        `run_id` 由异步受理时生成，后台线程据此接续同一轮；停止标志在两个规则/
        日期之间检查，关闭时把已开始的一轮按 failed/partial 提前收尾。
        """
        stamp = utc_stamp(now or self._clock())
        started = time.perf_counter()
        run_id = run_id or _new_id("monrun")
        market_signature = self._market_signature_using(conn)
        with self._tx(conn) as managed:
            if store.run_row(managed, run_id) is None:
                store.insert_run(
                    managed,
                    run_id=run_id,
                    trigger=trigger,
                    target_dates=target_dates,
                    rule_keys=rule_keys,
                    market_signature=market_signature,
                    started_at=stamp,
                )
            else:
                # 受理时已写入 queued 行：开始执行时接续这一行并记录本轮行情签名，
                # 不另插一行（工作台与回执都按同一个 runId 读回）。
                store.start_run(
                    managed,
                    run_id,
                    started_at=stamp,
                    market_signature=market_signature,
                )
        evaluations: list[dict[str, Any]] = []
        failures: list[str] = []
        published_any = False
        stopped = False
        with self._tx(conn, read_only=True) as managed:
            enabled = {row["ruleKey"] for row in store.rules(managed) if row["enabled"]}
        try:
            for target_date in target_dates:
                if self._stop.is_set():
                    stopped = True
                    break
                for rule_key in rule_keys:
                    if self._stop.is_set():
                        stopped = True
                        break
                    if rule_key not in enabled:
                        continue
                    try:
                        summary = self._evaluate_rule(
                            run_id=run_id,
                            rule_key=rule_key,
                            target_date=target_date,
                            now=now,
                            market_signature=market_signature,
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
                if stopped:
                    break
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
        if stopped:
            failures.append("worker 正在关闭，本轮在规则/日期之间提前结束。")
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
        market_signature: str | None,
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
            window = int(config["params"]["window"]) if rule_key == "R6" else None
        # 空范围也发布空评估：评估日、空结果原因与待评估判断都以已发布事实为准，
        # 否则同一交易日会被 `_due_dates/_pending_dates` 反复当成待评估。
        # 取舍：范围后续出现（新候选、新组员）依赖行情更新、规则版本变化或显式
        # targetDate 运行重新评估该日；这里不为空范围加轮询重算。
        empty_scope = not scope_ids and not group_scopes
        required_days: int | None = None
        calendar_from: date | None = None
        if rule_key == "R1":
            baselines = [
                date.fromisoformat(max(day for day in subject["selectionDates"] if day <= target_date))
                for subject in r1_subjects
                if any(day <= target_date for day in subject["selectionDates"])
            ]
            calendar_from = min(baselines) if baselines else None
        elif rule_key == "R6":
            required_days = int(config["params"]["window"]) + 1
        elif rule_key == "R9":
            required_days = (
                int(config["params"]["window"]) + int(config["params"]["lookback"]) + 1
            )
        else:
            required_days = int(config["params"]["window"]) + 1
        view = self._market.read_monitoring_bars(
            scope_ids,
            start=start,
            end=target,
            window=window,
            required_days=required_days,
            calendar_from=calendar_from,
            conn=conn,
        )
        securities = view["securities"]
        trade_dates = [date.fromisoformat(text) for text in view.get("tradeDates", [])]
        window_start = (
            date.fromisoformat(view["windowStart"]) if view.get("windowStart") else None
        )
        scope, outcomes = self._compute(
            rule_key=rule_key,
            config=config,
            target_date=target_date,
            r1_subjects=r1_subjects,
            group_scopes=group_scopes,
            securities=securities,
            names=names,
            window_start=window_start,
            trade_dates=trade_dates,
        )
        scope_digest, input_digest, interval, calendar_digest, window_start_text = (
            _evaluation_identity_parts(
                rule_key,
                scope,
                securities,
                target_date,
                trade_dates=trade_dates,
                window_start=window_start,
            )
        )
        identity = _digest(
            {
                "ruleKey": rule_key,
                "ruleVersion": config["version"],
                "targetDate": target_date,
                "scopeDigest": scope_digest,
                "inputDigest": input_digest,
                "calendarDigest": calendar_digest,
                "windowStart": window_start_text,
            }
        )
        summary = _outcome_summary(outcomes)
        coverage = {
            "targetDate": target_date,
            "marketTargetDate": view.get("targetTradeDate"),
            "calendarAvailable": view.get("calendarAvailable"),
            "calendarCovered": view.get("calendarCovered"),
            "tradeDateSource": view.get("tradeDateSource"),
            "tradeDays": len(trade_dates),
            "subjects": len(outcomes),
            "evaluable": summary["evaluable"],
            "insufficient": summary["insufficient"],
            "unknown": summary["unknown"],
        }
        if rule_key == "R6":
            coverage["windowStart"] = None if window_start is None else window_start.isoformat()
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
                # 同一依据重跑读回也代表「按当前行情核对过」：更新签名后待补判断
                # 不会因为全局行情变化而每轮重复检查这一天。
                store.mark_evaluation_checked(
                    managed, existing["evaluationId"], market_signature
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
                checked_signature=market_signature,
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
        trade_dates: list[date] | None = None,
    ) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        target = date.fromisoformat(target_date)
        params = config["params"]
        # 交易日列表来自 Market 同一份读取视图：日历完整时用日历，未缓存完整
        # 月份时退回本次已提交日线的日期并集（见 MarketService.read_monitoring_bars）。
        days = trade_dates or []
        trade_day_set = set(days)
        outcomes: list[dict[str, Any]] = []
        if rule_key == "R1":
            scope_securities = sorted({item["securityId"] for item in r1_subjects})
            for subject in sorted(r1_subjects, key=lambda item: item["securityId"]):
                bars = _bars_until(securities.get(subject["securityId"], {}).get("bars", []), target)
                usable = [item for item in subject["selectionDates"] if item <= target_date]
                required: list[date] | None = None
                calendar_gap: dict[str, Any] | None = None
                if usable:
                    baseline = date.fromisoformat(max(usable))
                    if target not in trade_day_set or not any(
                        baseline <= day <= target for day in days
                    ):
                        calendar_gap = rule_functions.insufficient_result(
                            reason=(
                                "读取视图不足以确定入选基准日到评估日的全部交易日，"
                                "无法按完整区间判断；补全交易日历或行情后再评估。"
                            ),
                            coverage={
                                "baselineDate": baseline.isoformat(),
                                "targetDate": target.isoformat(),
                                "calendarCovered": False,
                            },
                        )
                    else:
                        required = [day for day in days if baseline <= day <= target]
                result = calendar_gap or rule_functions.evaluate_r1(
                    bars=bars,
                    target=target,
                    params=params,
                    selection_dates=subject["selectionDates"],
                    state=subject["state"],
                    evidence_known=subject["known"],
                    required_dates=required,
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
        count = (
            int(params["window"]) + int(params["lookback"]) + 1
            if rule_key == "R9"
            else int(params["window"]) + 1
        )
        required = _window_required_dates(days, target, count)
        if required is None:
            gap = rule_functions.insufficient_result(
                reason=(
                    f"读取视图不足以确定评估日及之前共 {count} 个交易日，"
                    "无法按完整窗口判断；补全交易日历或行情后再评估。"
                ),
                coverage={
                    "requiredDays": count,
                    "targetDate": target.isoformat(),
                    "calendarCovered": False,
                },
            )
            for security_id in scope_securities:
                outcomes.append(_outcome(SUBJECT_SECURITY, security_id, dict(gap)))
            return {"subjectKind": SUBJECT_SECURITY, "securities": scope_securities}, outcomes
        evaluator = rule_functions.RULE_EVALUATORS[rule_key]
        for security_id in scope_securities:
            bars = _bars_until(securities.get(security_id, {}).get("bars", []), target)
            result = evaluator(
                bars=bars, target=target, params=params, required_dates=required
            )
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
            latest = self._market.latest_trade_date(managed)
            if latest is None:
                return []
            return self._due_plan(managed, latest, pending_days)

    def _due_plan(
        self, conn: sqlite3.Connection, latest: str, pending_days: int
    ) -> list[str]:
        """最近 `pending_days` 个交易日的待评估集合。

        除了「缺规则发布」的日期，行情变化后还要重评已发布但可评估=0、
        有数据不足或未知的日期：补一个更早的缺行情日后，那一期的命中/覆盖
        必须重新计算，不能只重跑最新日。

        是否已处理按「这条已发布评估最近一次核对时的行情签名」判断，而不是看
        进程里最近一次结束的轮次：一次无关的手动评估（或失败轮次）也会结束得
        很晚，不能因此把同一签名下仍待补的日期当成已处理。
        """
        pending = self._pending_trade_days(conn, latest, pending_days)
        if pending is None:
            return []
        due = set(pending)
        signature = market_store.signature(conn)
        enabled = [row["ruleKey"] for row in store.rules(conn) if row["enabled"]]
        if not enabled:
            return sorted(due)
        recent = self._recent_trade_days(conn, latest, pending_days)
        if not recent:
            return sorted(due)
        # 已发布评估 → 它最近一次核对时的行情签名。只有签名仍是当前值的评估
        # 才算已处理；重跑读回同一依据时也会更新这个签名。
        published_signatures = store.published_check_signatures(
            conn, start=recent[0], end=latest
        )
        for day in recent:
            if day in due:
                continue
            for evaluation in store.published_for_date(conn, day):
                if evaluation["ruleKey"] not in enabled:
                    continue
                summary = evaluation["summary"]
                if (
                    int(summary.get("evaluable", 0)) == 0
                    or int(summary.get("insufficient", 0)) > 0
                    or int(summary.get("unknown", 0)) > 0
                ) and published_signatures.get((day, evaluation["ruleKey"])) != signature:
                    due.add(day)
                    break
        # 最新日的全部启用规则都必须来自当前签名：数据补数或更正后重新评估并按
        # 原评估日发布，新结果取代同日旧发布。
        latest_published = {
            evaluation["ruleKey"]: evaluation
            for evaluation in store.published_for_date(conn, latest)
        }
        if any(
            rule_key not in latest_published
            or published_signatures.get((latest, rule_key)) != signature
            for rule_key in enabled
        ):
            due.add(latest)
        return sorted(due)

    def _recent_trade_days(
        self, conn: sqlite3.Connection, latest: str, limit: int
    ) -> list[str]:
        days = self._market.trade_dates(
            conn, end=date.fromisoformat(latest), limit=limit
        )
        return [day.isoformat() for day in days]

    def _pending_trade_days(
        self, conn: sqlite3.Connection, latest: str, limit: int
    ) -> list[str] | None:
        """最近 limit 个交易日里尚未按当前规则版本完整发布的日期。

        没有任何启用规则时返回 None：调用方据此区分「无需评估」与「已全部评估」。
        """
        trade_days = [
            day.isoformat() for day in self._market.trade_dates(conn)
        ]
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

    def _pending_dates(self, conn: sqlite3.Connection, latest: str | None) -> list[str]:
        if latest is None:
            return []
        return self._due_plan(conn, latest, MAX_PENDING_DAYS)

    def _check_trade_date(self, target_date: str) -> None:
        day = date.fromisoformat(target_date)
        trade_days = self._market.trade_dates()
        stored = self._market.has_bar_on(day)
        # 本地日历只覆盖最近月份；更早的历史按实际已提交行情判断是否可评估。
        if trade_days and day not in trade_days and not stored:
            raise DomainError(
                protocol.ERR_INVALID_INPUT, f"{target_date} 没有已提交行情或交易日历覆盖"
            )

    def _latest_market_date(self) -> str | None:
        return self._market.latest_trade_date()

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


def _window_required_dates(
    trade_dates: list[date], target: date, count: int
) -> list[date] | None:
    """评估日及之前共 count 个交易日（含目标日）；视图不足时返回 None。

    None 表示无法确定窗口，调用方应记数据不足，不能用更早的日线凑根数。
    """
    usable = [day for day in trade_dates if day <= target]
    if len(usable) < count or usable[-1] != target:
        return None
    return usable[-count:]


def _rules_with_versions(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    result = []
    for rule in store.rules(conn):
        result.append({**rule, "versions": store.rule_versions(conn, rule["ruleKey"])})
    return result


def _rules_digest(conn: sqlite3.Connection) -> str:
    """规则版本摘要：只看生效版本，不把参数/范围整份塞进发布签名。"""
    return _digest([[rule["ruleKey"], rule["version"]] for rule in store.rules(conn)])


def _rules_version(conn: sqlite3.Connection) -> int:
    """六条规则当前版本的组合标识（如全为第 1 版 → 111111）。

    只用于显示与变化比较；精确的身份比较仍以 `_rules_digest` 为准。
    """
    versions = [str(int(rule["version"])) for rule in store.rules(conn)]
    return int("".join(versions) or "0")


def _require_evaluations(
    evaluation_ids: list[str], evaluations: list[dict[str, Any]]
) -> None:
    """按固定 ID 读取时，不存在的评估要明确报错，而不是静默当成空结果。"""
    found = {row["evaluationId"] for row in evaluations}
    missing = [evaluation_id for evaluation_id in evaluation_ids if evaluation_id not in found]
    if missing:
        raise DomainError(
            protocol.ERR_NOT_FOUND,
            f"没有监控评估：{missing[0]}；请核对 evaluationIds",
        )


def _filter_scope_results(
    results: list[dict[str, Any]],
    *,
    security_ids: list[str] | None,
    group_ids: list[str] | None,
) -> list[dict[str, Any]]:
    """在生成命中之前按固定范围收窄结果；分页与统计都基于这份过滤后的集合。

    `None` 表示调用方没有按这一维过滤；空数组表示这一维不包含任何主体（例如
    证券委派显式传 `groupIds: []`，组提示就不在范围内）。
    """
    if security_ids is None and group_ids is None:
        return results
    wanted_security = None if security_ids is None else set(security_ids)
    wanted_group = None if group_ids is None else set(group_ids)
    filtered = []
    for row in results:
        if row["subjectKind"] == SUBJECT_SECURITY:
            if wanted_security is not None and row["subjectId"] not in wanted_security:
                continue
        elif wanted_group is not None and row["subjectId"] not in wanted_group:
            continue
        filtered.append(row)
    return filtered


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
    *,
    trade_dates: list[date] | None = None,
    window_start: date | None = None,
) -> tuple[str, str, dict[str, str | None], str | None, str | None]:
    """评估身份拆分：范围、实际日线、评估区间日历摘要与 R6 窗口起点。

    评估区间内的交易日摘要让交易日历更正（例如某日实际休市）改变身份：即使
    R6 的窗口起点数字相同，只要区间交易日集合变了，也不会读回旧评估。
    """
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
    target = date.fromisoformat(target_date)
    for security_id in sorted(set(members)):
        entry = securities.get(security_id, {})
        bars = _bars_until(entry.get("bars", []), target)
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
    interval_start = min(first_dates) if first_dates else None
    if rule_key == "R6" and window_start is not None:
        # R6 实际只用两个边界日：评估区间从窗口起点算起。
        interval_start = window_start.isoformat()
    interval = {
        "start": interval_start,
        "end": max(latest_dates) if latest_dates else None,
    }
    calendar_digest = None
    if interval_start is not None:
        start_day = date.fromisoformat(interval_start)
        calendar_dates = [
            day.isoformat()
            for day in (trade_dates or [])
            if start_day <= day <= target
        ]
        if calendar_dates:
            calendar_digest = _digest(calendar_dates)
    window_start_text = (
        window_start.isoformat() if rule_key == "R6" and window_start is not None else None
    )
    return scope_digest, input_digest, interval, calendar_digest, window_start_text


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


def _evidence_digest(items: list[tuple[str, str | None, list[str]]]) -> str:
    """主体当前证据摘要：规则、方向与 reasons 集合，不含测量值。

    用于判断「已浏览后补数是否改变依据」：只改了测量值而规则/方向/reasons 不变，
    仍视为已读；新增规则、方向变化或 reasons 变化则重新标新。
    """
    parts = sorted(
        (
            {"ruleKey": rule_key, "direction": direction, "reasons": sorted(reasons)}
            for rule_key, direction, reasons in items
        ),
        key=lambda item: RULE_KEYS.index(item["ruleKey"]),
    )
    return _digest(parts)


def _merge_hits(
    results: list[dict[str, Any]],
    evaluations: list[dict[str, Any]],
    *,
    views: dict[tuple[str, str], dict[str, Any]],
    previous_matches: dict[tuple[str, str, str], dict[str, Any]],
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
                "newRuleKeys": [],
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
        view = views.get((subject_kind, subject))
        viewed_at = None if view is None else view.get("viewedAt")
        saved_digest = None if view is None else view.get("evidenceDigest")
        directions = entry.pop("_directions")
        entry["direction"] = (
            "up" if directions == {"up"} else "down" if directions == {"down"} else "mixed"
        )
        entry["viewedAt"] = viewed_at
        entry["ruleKeys"] = [rule for rule in RULE_KEYS if rule in entry["ruleKeys"]]
        entry["evidence"].sort(key=lambda item: RULE_KEYS.index(item["ruleKey"]))
        current_digest = _evidence_digest(
            [
                (item["ruleKey"], item["direction"], item["reasons"])
                for item in entry["evidence"]
            ]
        )
        # 相对前一次同规则结果（含未命中）：没有前次=新命中；上次未命中后再次
        # 命中=新命中；方向或 reasons 集合变化=新增原因。
        changed: list[str] = []
        for item in entry["evidence"]:
            prior = previous_matches.get(
                (item["ruleKey"], subject_kind, subject)
            )
            if (
                prior is None
                or not prior["matched"]
                or prior["direction"] != item["direction"]
                or sorted(prior["reasons"]) != sorted(item["reasons"])
            ):
                changed.append(item["ruleKey"])
        if viewed_at is None:
            # 未浏览：只有新命中或变化才标新；连续同向命中不每天重复提醒。
            is_new = bool(changed)
        elif saved_digest is None:
            # 升级前的已浏览行没有证据摘要：只有确实变化才重新标新。
            is_new = bool(changed)
        else:
            # 已浏览：补数新增原因/方向变化时按当前摘要重新变新。
            is_new = saved_digest != current_digest
        entry["isNew"] = is_new
        if is_new:
            if not changed:
                changed = [rule for rule in RULE_KEYS if rule in entry["ruleKeys"]]
            entry["newRuleKeys"] = changed
        else:
            entry["newRuleKeys"] = []
        # 「只看新增」不能把已浏览后补数产生的新依据藏起来：这些行虽然已有
        # viewedAt，但当前证据已不同于保存的摘要，仍应出现在新增列表里。
        if include_viewed or viewed_at is None or is_new:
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


def _empty_grid(target_date: str | None) -> dict[str, Any]:
    return {
        "date": target_date,
        "rules": [],
        "subjects": [],
        "cells": [],
        "nextStep": "所选评估日还没有已发布的评估结果；先确认行情已提交，再立即评估。",
    }


def _grid_subject(
    subject_kind: str,
    subject_id: str,
    names: dict[str, str],
    groups: dict[str, str],
) -> dict[str, Any]:
    if subject_kind == SUBJECT_SECURITY:
        code, _, exchange = subject_id.partition(".")
        return {
            "subjectKind": subject_kind,
            "subjectId": subject_id,
            "securityId": subject_id,
            "groupId": None,
            "code": code,
            "exchange": exchange,
            "name": names.get(subject_id, ""),
        }
    return {
        "subjectKind": subject_kind,
        "subjectId": subject_id,
        "securityId": None,
        "groupId": subject_id,
        "code": None,
        "exchange": None,
        "name": groups.get(subject_id, subject_id),
    }


def _grid_measurements(measurements: dict[str, Any]) -> dict[str, Any]:
    """矩阵读数列：去掉 R6 的成员明细，避免一屏矩阵带上整组清单。"""
    return {
        key: value
        for key, value in measurements.items()
        if key != "members"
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

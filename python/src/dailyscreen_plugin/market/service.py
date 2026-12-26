"""Market 更新协调与业务投影：一次更新从登记、采集到按实际覆盖收尾。

规则要点（对应工单 03 与 architecture）：

- 更新范围是已导入候选与观察中的证券；单股更新只处理这一只，不改变范围；
- 目标是最新已收盘交易日的完整日线：抓取截止取目标交易日，不取盘中今天；
- 长下载、解压与来源调用发生在数据库写事务之外；逐股短事务发布，失败保留旧数据；
- 同一时间只允许一个更新；重复触发返回进行中的轮次，不并发写同一数据；
- 采集结束不等于数据完整：终态按交易日历、停复牌与最新行情共同判定；
- 自动轮次按北京时间 16:30–22:30 每小时一次、白天启动补更；同一时点只执行一次；
- 取消与进程中断都按真实已保存结果收尾，已发布行情与序列版本保持可读。
"""

from __future__ import annotations

import sqlite3
import threading
import time
import uuid
from concurrent.futures import Future
from collections.abc import Iterator
from contextlib import contextmanager, nullcontext
from datetime import date, datetime, timedelta
from typing import Any

from .. import protocol
from ..classification import store as classification_store
from ..domain import DomainError
from ..securities import SecurityCatalog
from ..storage import Storage
from .. import policies
from ..timekit import BEIJING, utc_stamp
from . import models, security_lists, store
from .adjust import build_qfq, ensure_covered
from .calendar import (
    TARGET_CALENDAR,
    automatic_slot,
    previous_trade_date,
    resolve_target,
)
from .config import MarketSources
from .models import (
    STATUS_PENDING,
    STATUS_SUSPENDED,
    STATUS_UNCONFIRMED,
    STATUS_UPDATED,
    Bar,
    MarketDataError,
    Suspension,
)
from .series import aggregate, period_start, window
from .statistics import compute_statistics

COMMAND_REFRESH = "market.refresh"
COMMAND_CANCEL = "market.cancel"

READ_STATUS = "market.status"
READ_SERIES = "market.series"
READ_ANALYSIS = "market.analysis"
READ_STATISTICS = "market.statistics"
READ_UPDATE = "market.update"

RUN_RUNNING = "running"
RUN_QUEUED = "queued"
RUN_SUCCESS = "success"
RUN_PARTIAL = "partial"
RUN_FAILED = "failed"
RUN_CANCELLED = "cancelled"

ITEM_OK = "ok"
ITEM_FAILED = "failed"
ITEM_NO_DATA = "no_data"

AUTO_WINDOW_LABEL = "16:30–22:30 每小时补取，22:30 最后一轮；白天启动补更"

#: 这些全量补取先处理待归类股票，再在后台继续处理其余股票；单股与显式名单保持原顺序。
PENDING_FIRST_TRIGGERS = ("manual", "auto", "retry")


def _sid_parts(security_id: str) -> tuple[str, str]:
    code, _, exchange = security_id.partition(".")
    return code, exchange


def _sources_text(sources: list[str]) -> str | None:
    """把换手率实际来源拼成可读字段；没有已保存换手率时返回 null。"""
    return "、".join(sources) if sources else None


def _state_label(state: str) -> str:
    return {
        STATUS_UPDATED: "已更新",
        STATUS_SUSPENDED: "全天停牌",
        STATUS_PENDING: "待补齐",
        STATUS_UNCONFIRMED: "状态待确认",
    }.get(state, state)


class UpdateCancelled(Exception):
    """本轮收到取消，余下来源调用不再发起。"""


class MarketService:
    """一个数据目录一个实例；后台更新线程与工作台读取共享同一 SQLite 文件。"""

    def __init__(
        self,
        storage: Storage,
        catalog: SecurityCatalog,
        clock,
        *,
        data_dir,
        sources: MarketSources,
        history_start: date = models.HISTORY_START,
        auto_enabled: bool = False,
        auto_interval: float = 60.0,
        run_inline: bool = False,
        defer_recovery: bool = False,
    ) -> None:
        self._storage = storage
        self._catalog = catalog
        security_lists.restore(storage.connection, catalog)
        self._clock = clock
        self.data_dir = data_dir
        self.sources = sources
        self.history_start = history_start
        self.auto_enabled = auto_enabled
        self._auto_interval = auto_interval
        self._run_inline = run_inline
        self._auto_enabled_default = auto_enabled
        self._start_lock = threading.RLock()
        self.cleanup_revision = uuid.uuid4().hex
        self._threads_lock = threading.Lock()
        self._cancel_events: dict[str, threading.Event] = {}
        self._priority_published: dict[str, list[str] | bool] = {}
        #: 所有已启动、尚未退出的行情后台轮次。
        #: 一轮在 finally 里领取排队轮次时会启动下一轮，旧线程此时还没返回。
        self._threads: set[threading.Thread] = set()
        self._shutdown = threading.Event()
        self._scheduler: MarketScheduler | None = None
        self._startup_done = False
        #: 行情发布完成后的监听器；监控用它检查到期或待补周期，不改变 Market 结果。
        self.update_listener = None
        self.calendar_requirement = None
        #: 维护自检期间推迟启动收尾；恢复接单边界持久化后由 begin_business 调用。
        self._recovery_done = False
        if not defer_recovery:
            self.recover_startup()

    def recover_startup(self) -> None:
        """启动收尾：把上次中断的逐股轮次按持久记录接回或标失败。

        只有维护切换的自检会推迟它：自检阶段不允许行情写入，接单边界写好后
        再由 `Core.begin_business()` 补做。重复调用是幂等的。
        """
        if self._recovery_done:
            return
        self._recovery_done = True
        # 构造期只做一次收尾，也用独立连接；后台线程与请求线程从不共用事务连接。
        conn = self._connect()
        try:
            with self._transaction(conn):
                store.requeue_interrupted_stock_runs(conn)
                store.fail_stale_runs(conn, finished_at=utc_stamp(self._clock()))
        finally:
            conn.close()

    # ------------------------------------------------------------------ 生命周期

    def start(self) -> None:
        self._start_queued_run()
        if self.auto_enabled and self._scheduler is None:
            self._scheduler = MarketScheduler(self, self._clock, interval=self._auto_interval)
            self._scheduler.start()

    def set_update_listener(self, listener, *, calendar_requirement=None) -> None:
        """注册行情发布完成后的回调（监控到期检查）；失败不影响 Market。"""
        self.update_listener = listener
        self.calendar_requirement = calendar_requirement

    def _notify_update_listener(self) -> None:
        listener = self.update_listener
        if listener is None:
            return
        try:
            listener()
        except Exception as exc:
            print(
                f"[dailyscreen-core] 行情发布后的监听器失败：{type(exc).__name__}: {exc}",
                file=sys.stderr,
                flush=True,
            )

    def pause_auto(self) -> None:
        """收尾前停止领取新的自动补取时点；已在执行的轮次照常结算。

        调度线程可能正在登记轮次。暂停只发停止通知，统一由 ``close()`` 等待，
        避免占用请求的结算期限。
        """
        self.auto_enabled = False
        scheduler = self._scheduler
        if scheduler is not None:
            scheduler.request_stop()

    def close(self) -> bool:
        """停止调度与后台轮次，并取消尚未开始的采集。

        返回 True 表示后台线程已不再存活（没启动过也算）；False 表示它在 join
        期限内仍在写库，此时调用方必须保留 SQLite 数据目录锁。行情调度线程与
        采集线程都写库，任何一个没停都不能返回 True。
        """
        # 领取轮次的锁可能正被等待 SQLite 的线程持有。只在短临界区内禁止
        # 新线程启动并取得快照，收尾不等待业务锁。
        with self._threads_lock:
            self._shutdown.set()
            threads = list(self._threads)
        for event in list(self._cancel_events.values()):
            event.set()
        scheduler = self._scheduler
        if scheduler is not None and scheduler.stop():
            self._scheduler = None
        deadline = time.monotonic() + 3.0
        for thread in threads:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            if thread.is_alive():
                thread.join(timeout=remaining)
        scheduler_alive = scheduler is not None and scheduler.is_alive()
        return not scheduler_alive and all(not thread.is_alive() for thread in threads)

    def resume(self) -> bool:
        """维护中止后恢复自动补取调度与排队轮次。

        与 `MonitoringService.resume()` 相同，只在旧线程确实退出后清掉 shutdown
        标志；返回 False 表示仍有后台写入线程，必须由宿主重启 Core 才能安全接单。
        """
        with self._threads_lock:
            if any(thread.is_alive() for thread in self._threads):
                return False
            self._shutdown.clear()
        self.auto_enabled = self._auto_enabled_default
        if self.auto_enabled and self._scheduler is None:
            self._scheduler = MarketScheduler(self, self._clock, interval=self._auto_interval)
            self._scheduler.start()
        self._start_queued_run()
        return True

    def configure_auto(self, enabled: bool, *, frozen: bool = False) -> None:
        """Apply the shared directory setting without interrupting an accepted round."""
        self._auto_enabled_default = enabled
        if frozen or self._shutdown.is_set():
            return
        self.auto_enabled = enabled
        scheduler = self._scheduler
        if not enabled and scheduler is not None:
            scheduler.request_stop()
        if enabled and (scheduler is None or not scheduler.is_alive()):
            self._scheduler = MarketScheduler(self, self._clock, interval=self._auto_interval)
            self._scheduler.start()

    # ------------------------------------------------------------------ 读取

    def read_status(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        data = payload or {}
        stock_group = data.get("stockGroup")
        if stock_group is not None and stock_group not in ("pending", "unconfirmed"):
            raise DomainError(protocol.ERR_INVALID_INPUT, "stockGroup 必须是 pending 或 unconfirmed")
        offset = self._integer(data.get("stockOffset"), 0, 0, 1_000_000)
        limit = self._integer(
            data.get("stockLimit"),
            models.STATUS_STOCK_PAGE,
            1,
            models.MAX_STATUS_STOCK_PAGE,
        )
        now = self._clock()
        with self._read() as conn:
            scope = store.scope_ids(conn)
            heads = {row["securityId"]: row for row in store.series_rows(conn)}
            months = store.calendar_months(conn)
            calendar_rows = store.calendar_month_rows(conn)
            trade_days = store.trade_dates(conn)
            snapshot = store.latest_snapshot(conn, only_ok=False)
            snapshot_ok = store.latest_snapshot(conn, only_ok=True)
            history = store.recent_runs(conn, 10)
            options = policies.get(conn, "quotes")
            rounds = store.auto_rounds(conn, now.astimezone(BEIJING).date().isoformat())
            catalog_states = security_lists.read_states(conn)
            last_run = store.active_run(conn) or store.queued_run(conn) or store.latest_finished_run(conn)
            if last_run and last_run["status"] == RUN_RUNNING:
                priority = self._priority_published.get(last_run["runId"])
                if priority:
                    last_run["priorityPublished"] = priority
            failure_map = store.unresolved_failures(conn)
            turnover_latest = store.turnover_latest(conn, scope)
            suspension_history = store.suspension_history(conn)
            target, target_source, calendar_available = resolve_target(
                now, trade_days, months
            )
            judged = self._stored_judgments(
                conn, scope, target, trade_days, heads, snapshot_ok, calendar_available, suspension_history
            )
            turnover_window = self._turnover_window(trade_days, target)
            turnover_pending = self._turnover_pending(
                scope, heads, turnover_window, snapshot_ok, suspension_history, conn=conn
            )
            retry_ids = set(self._retry_stock_ids(judged, heads, turnover_pending, failure_map))
        trusted = (
            calendar_available
            and snapshot_ok is not None
            and snapshot_ok["targetTradeDate"] == target.isoformat()
        )
        names = self._catalog.names_for(scope)
        turnover_missing = set(turnover_pending)
        stocks = []
        for security_id in scope:
            code, exchange = _sid_parts(security_id)
            state, reason = judged[security_id]
            head = heads.get(security_id)
            needs_retry = security_id in retry_ids
            if state not in (STATUS_PENDING, STATUS_UPDATED, STATUS_SUSPENDED):
                coverage_group = "unconfirmed"
            else:
                coverage_group = "pending" if needs_retry or state == STATUS_PENDING else "covered"
            stocks.append(
                {
                    "securityId": security_id,
                    "code": code,
                    "exchange": exchange,
                    "name": names.get(security_id, ""),
                    "state": state,
                    "coverageGroup": coverage_group,
                    "latestDate": None if head is None else head["latestDate"],
                    "reason": reason,
                    "source": None if head is None else head["source"],
                    "lastError": failure_map.get(security_id),
                    "needsRetry": needs_retry,
                    "turnoverPending": security_id in turnover_missing,
                }
            )
        pending = [stock for stock in stocks if stock["state"] in (STATUS_PENDING, STATUS_UNCONFIRMED)]
        rank = {"pending": 0, "unconfirmed": 1, "covered": 2}
        stocks.sort(key=lambda stock: (rank[stock["coverageGroup"]], not stock["needsRetry"], stock["securityId"]))
        coverage_counts = dict.fromkeys(rank, 0)
        exceptions: dict[str, list[dict[str, Any]]] = {"pending": [], "unconfirmed": []}
        for stock in stocks:
            group = stock["coverageGroup"]
            coverage_counts[group] += 1
            if group in exceptions and len(exceptions[group]) < 6:
                exceptions[group].append(stock)
        if last_run is not None and last_run["currentSecurity"] is not None:
            last_run["currentSecurityName"] = names.get(last_run["currentSecurity"])
        matching_stocks = (
            stocks if stock_group is None else [stock for stock in stocks if stock["coverageGroup"] == stock_group]
        )
        if stock_group is not None and offset >= len(matching_stocks):
            offset = max(0, (len(matching_stocks) - 1) // limit * limit)
        page = matching_stocks[offset : offset + limit]
        items = self._status_items(
            scope=scope,
            catalog_item=security_lists.status_item(
                self._catalog, catalog_states, target, enabled=self.sources.securities is not None,
            ),
            calendar_available=calendar_available,
            calendar_rows=calendar_rows,
            target=target,
            target_source=target_source,
            snapshot=snapshot,
            trusted=trusted,
            stocks=stocks,
            pending=pending,
            turnover_window=turnover_window,
            turnover_pending=turnover_pending,
            last_run=last_run,
        )
        retry_sources = self._unfinished_shared_sources(now, target, months, snapshot) if scope else []
        catalog_due = self.sources.securities is not None and bool(security_lists.due_markets(catalog_states, target))
        if catalog_due:
            retry_sources.append("securities")
        slot = automatic_slot(now, startup=options["fill"] and not self._startup_done,
                              hour=options["hour"], attempts=options["attempts"])
        return {
            "targetTradeDate": target.isoformat(),
            "targetSource": target_source,
            "calendarAvailable": calendar_available,
            "adjust": models.ADJUST_QFQ,
            "adjustLabel": models.ADJUST_LABEL,
            "scopeCount": len(scope),
            "cleanupRevision": self.cleanup_revision,
            "scopeLabel": "全部已导入与观察中的证券",
            "stocks": page,
            "stockTotal": len(stocks),
            "stockOffset": offset,
            "stockLimit": limit,
            "stocksHasMore": offset + len(page) < len(matching_stocks),
            **({"stockGroup": stock_group} if stock_group is not None else {}),
            "pendingCount": len(pending),
            "coverageCounts": coverage_counts,
            "exceptions": exceptions,
            "retryCount": len(retry_ids),
            "retrySources": retry_sources,
            "items": items,
            "lastRun": last_run,
            "history": history,
            "auto": {
                "enabled": self.auto_enabled,
                "window": policies.window(options),
                "slot": slot,
                "startupPending": not self._startup_done,
                "rounds": rounds,
                "completable": bool(scope) or catalog_due,
                "reason": self._auto_reason(slot, len(pending), len(turnover_pending), retry_sources),
            },
            "turnover": {
                "windowDays": len(turnover_window),
                "windowStart": turnover_window[0].isoformat() if turnover_window else None,
                "windowEnd": turnover_window[-1].isoformat() if turnover_window else None,
                "pendingCount": len(turnover_pending),
                "pendingSecurityIds": turnover_pending[:50],
                "latestDate": max(
                    (row["latestDate"] for row in turnover_latest.values()), default=None
                ),
                "source": next(
                    (row["source"] for row in turnover_latest.values() if row["source"]),
                    None,
                ),
            },
            "sourceLabel": self.sources.label,
            "nextStep": self._status_next_step(pending, turnover_pending, retry_sources),
        }

    def _load_market_series(
        self,
        conn: sqlite3.Connection,
        security_id: str,
        *,
        start: date | None,
        end: date | None,
        daily_limit: int | None = None,
    ) -> dict[str, Any]:
        """装载一次只读行情：日线、因子、换手率、目标日与时效判定。

        `read_series` 与 `read_analysis` 共用这份装载，避免复权锚点、近期缺失判定
        和来源口径在两条读取路径上分叉；聚合与统计仍由调用方在读取事务外完成。
        """
        head = store.series_head(conn, security_id)
        trade_days = store.trade_dates(conn)
        months = store.calendar_months(conn)
        target, target_source, calendar_available = resolve_target(
            self._clock(), trade_days, months
        )
        daily_total = original_first = None
        if daily_limit is not None and head is not None:
            page = store.daily_page(conn, security_id, start, end, daily_limit)
            daily_total, original_first, start = page.total, page.first, page.load_from
        if head is None:
            raw: list[Bar] = []
            factors: list[models.Factor] = []
            up_to_date = False
        else:
            raw = store.raw_bars(conn, security_id, start=start, end=end)
            factors = store.factors(conn, security_id)
            up_to_date = (
                head["latestDate"] >= target.isoformat()
                and not self._missing_recent(
                    conn,
                    security_id,
                    head,
                    target,
                    trade_days,
                    self._snapshot(conn, only_ok=True),
                    tuple(store.suspension_history(conn)),
                )
            )
        return {
            "head": head,
            "trade_days": trade_days,
            "months": months,
            "target": target,
            "target_source": target_source,
            "calendar_available": calendar_available,
            "raw": raw,
            "factors": factors,
            "daily_total": daily_total,
            "original_first": original_first,
            "turnover": store.turnover(
                conn, security_id,
                start=start.isoformat() if daily_limit and start else None,
                end=end.isoformat() if daily_limit and end else None,
            ),
            "turnover_sources": store.turnover_sources(conn, security_id),
            "up_to_date": up_to_date,
        }

    def read_series(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        data = payload or {}
        adjust = data.get("adjust", models.ADJUST_QFQ)
        if adjust not in (models.ADJUST_QFQ, "raw"):
            raise DomainError(protocol.ERR_INVALID_INPUT, "adjust 必须是 qfq 或 raw")
        adjust_label = "不复权" if adjust == "raw" else models.ADJUST_LABEL
        security_id = self._require_security_id(data.get("securityId"))
        period = data.get("period") or "day"
        if period not in models.PERIODS:
            raise DomainError(
                protocol.ERR_INVALID_INPUT,
                f"period 必须是 {' / '.join(models.PERIODS)} 之一",
            )
        limit = self._integer(data.get("limit"), models.SERIES_PAGE, 1, models.MAX_SERIES_PAGE)
        before = self._optional_date(data.get("before"), "before")
        start = self._optional_date(data.get("start"), "start")
        end = before - timedelta(days=1) if before is not None else None
        with self._read() as conn:
            loaded = self._load_market_series(
                conn, security_id, start=start, end=end, daily_limit=limit if period == "day" else None
            )
        head = loaded["head"]
        target = loaded["target"]
        target_source = loaded["target_source"]
        calendar_available = loaded["calendar_available"]
        up_to_date = loaded["up_to_date"]
        if head is None:
            return {
                "securityId": security_id,
                "available": False,
                "reason": "行情暂未取得；导入、候选归类与笔记不受影响。",
                "adjust": adjust,
                "adjustLabel": adjust_label,
                "period": period,
                "bars": [],
                "earlierAvailable": False,
                "targetTradeDate": target.isoformat(),
                "targetSource": target_source,
                "calendarAvailable": calendar_available,
            }
        try:
            # 分页不能掩盖请求范围起点缺少复权因子的问题：窗口读只看到首屏部分，
            # 仍按原始范围的第一根核对覆盖（整段读取时 build_qfq 自己也会核对）。
            if adjust != "raw" and loaded["original_first"]:
                ensure_covered(loaded["factors"], loaded["original_first"])
            adjusted = loaded["raw"] if adjust == "raw" else build_qfq(
                loaded["raw"],
                loaded["factors"],
                anchor_date=date.fromisoformat(head["latestDate"]),
            )
        except MarketDataError as exc:
            return {
                "securityId": security_id,
                "available": False,
                "reason": f"已保存行情无法按前复权口径读取：{exc}",
                "adjust": models.ADJUST_QFQ,
                "adjustLabel": models.ADJUST_LABEL,
                "period": period,
                "bars": [],
                "earlierAvailable": False,
                "targetTradeDate": target.isoformat(),
                "targetSource": target_source,
                "calendarAvailable": calendar_available,
            }
        merged = aggregate(adjusted, period)
        shown, earlier = window(merged, limit)
        turnover_by_day = {
            point.trade_date: point.pct for point in loaded["turnover"]
        }
        next_before = self._next_before(shown, period) if shown else None
        return {
            "securityId": security_id,
            "available": bool(shown),
            "reason": None if shown else "所选范围内没有已保存的行情。",
            "adjust": adjust,
            "adjustLabel": adjust_label,
            "period": period,
            "source": head["source"],
            "turnoverSource": _sources_text(loaded["turnover_sources"]),
            "seriesVersion": head["seriesVersion"],
            "firstDate": head["firstDate"],
            "latestDate": head["latestDate"],
            "targetTradeDate": target.isoformat(),
            "targetSource": target_source,
            "calendarAvailable": calendar_available,
            "upToDate": loaded["up_to_date"],
            "bars": [
                {
                    **item.as_dict(),
                    "turnoverPct": (
                        turnover_by_day.get(item.trade_date) if period == "day" else None
                    ),
                }
                for item in shown
            ],
            "total": loaded["daily_total"] if period == "day" else len(merged),
            "earlierAvailable": earlier,
            "previousBarDate": merged[-limit - 1].trade_date.isoformat() if earlier else None,
            "nextBefore": next_before,
            "nextStep": (
                "单股更新可补齐最新交易日；失败时保留已保存的行情。"
                if not up_to_date
                else "可继续选择更早区间或查看区间统计。"
            ),
        }

    def read_analysis(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """一次只读查询：日线窗口、区间统计与覆盖来自同一份已保存行情。

        与图表/统计入口共用原始日线、前复权口径与覆盖判定；不触发更新、不写库。
        `before` 只移动返回的 K 线窗口：`requested`/`applied`/`actual`、区间统计与
        `window.total` 始终描述请求范围，分页不会改变这些事实。
        """
        data = payload or {}
        security_id = self._require_security_id(data.get("securityId"))
        start = self._optional_date(data.get("start"), "start")
        end = self._optional_date(data.get("end"), "end")
        self._check_stat_range(start, end)
        period = data.get("period") or "day"
        if period not in models.PERIODS:
            raise DomainError(
                protocol.ERR_INVALID_INPUT,
                f"period 必须是 {' / '.join(models.PERIODS)} 之一",
            )
        limit = self._integer(data.get("limit"), models.SERIES_PAGE, 1, models.MAX_SERIES_PAGE)
        before = self._optional_date(data.get("before"), "before")
        with self._read() as conn:
            loaded = self._load_market_series(
                conn, security_id, start=start, end=end
            )
        head = loaded["head"]
        trade_days = loaded["trade_days"]
        months = loaded["months"]
        target = loaded["target"]
        target_source = loaded["target_source"]
        calendar_available = loaded["calendar_available"]
        up_to_date = loaded["up_to_date"]
        turnover = loaded["turnover"]
        code, exchange = _sid_parts(security_id)
        result: dict[str, Any] = {
            "securityId": security_id,
            "code": code,
            "exchange": exchange,
            "name": self._catalog.names_for([security_id]).get(security_id, ""),
            "available": False,
            "reason": None,
            "adjust": models.ADJUST_QFQ,
            "adjustLabel": models.ADJUST_LABEL,
            "period": period,
            "requested": {
                "start": start.isoformat() if start else None,
                "end": end.isoformat() if end else None,
            },
            "applied": {"start": None, "end": None},
            "actual": {"start": None, "end": None},
            "source": None if head is None else head["source"],
            "turnoverSource": _sources_text(loaded["turnover_sources"]),
            "seriesVersion": None if head is None else head["seriesVersion"],
            "firstDate": None if head is None else head["firstDate"],
            "latestDate": None if head is None else head["latestDate"],
            # 行情数据实际截至日取本次采用范围的最后一天；复权失败或区间无行情时
            # 保持 null，不能拿全历史最新日冒充本次分析的数据。
            "marketDataAsOf": None,
            "targetTradeDate": target.isoformat(),
            "targetSource": target_source,
            "calendarAvailable": calendar_available,
            "upToDate": up_to_date,
            "bars": [],
            "window": {
                "returned": 0,
                "limit": limit,
                "total": 0,
                "earlierAvailable": False,
                "nextBefore": None,
                "actualStart": None,
                "actualEnd": None,
            },
            "statistics": self._empty_statistics(None),
            "reasons": [],
        }
        if head is None:
            result["reason"] = "行情暂未取得；导入、候选归类与笔记不受影响。"
            result["statistics"] = self._empty_statistics(
                "该证券还没有已保存的行情；请先更新。"
            )
            result["reasons"] = [result["reason"], result["statistics"]["reason"]]
            return result
        try:
            adjusted = build_qfq(
                loaded["raw"],
                loaded["factors"],
                anchor_date=date.fromisoformat(head["latestDate"]),
            )
        except MarketDataError as exc:
            result["reason"] = f"已保存行情无法按前复权口径读取：{exc}"
            result["marketDataAsOf"] = None
            result["statistics"] = self._empty_statistics(result["reason"])
            result["reasons"] = [result["reason"]]
            return result
        merged = aggregate(adjusted, period)
        # `before` 是排他游标：先按日线截断再聚合，与 read_series 的查询边界一致，
        # 不会拼出重复或残缺的周/月 K 线。
        cursor = (
            adjusted
            if before is None
            else [item for item in adjusted if item.trade_date < before]
        )
        shown, earlier = window(aggregate(cursor, period), limit)
        first_day = date.fromisoformat(head["firstDate"])
        latest_day = date.fromisoformat(head["latestDate"])
        # 与工作台区间统计相同的默认范围：未指定开始时用缓存日历能完整判定的最近
        # 一段时间（不足时退回 180 天），未指定结束时用已保存的最新日。这样 Agent
        # 不传日期时看到的统计口径与工作台一致，而不是悄悄统计全部历史。
        applied_end = end or latest_day
        calendar_floor = self._calendar_floor(trade_days, months, applied_end)
        applied_start = start or max(
            first_day,
            calendar_floor or (applied_end - timedelta(days=180)),
        )
        if applied_start > applied_end:
            # 请求范围完全落在已保存行情之外：按「区间无行情」返回，不构造反向范围。
            statistics = self._empty_statistics("所选范围内没有已保存的行情。")
        else:
            statistics = self._enrich_coverage(
                compute_statistics(
                    adjusted,
                    turnover,
                    trade_days,
                    requested_start=applied_start,
                    requested_end=applied_end,
                ),
                months,
                trade_days,
            )
        turnover_by_day = {point.trade_date: point.pct for point in turnover}
        available = statistics.get("metrics") is not None
        reason = None if available else (
            statistics.get("reason") or "所选范围内没有已保存的行情。"
        )
        # 行情数据截至日取本次分析实际范围里的最后一天，而不是该证券在全历史上
        # 的最新一天：请求 2025 年区间时不能标成 2026 年的数据。
        market_as_of = statistics.get("actualEnd")
        result.update(
            {
                "available": available,
                "reason": reason,
                "marketDataAsOf": market_as_of,
                "applied": {
                    "start": statistics.get("requestedStart"),
                    "end": statistics.get("requestedEnd"),
                },
                "actual": {
                    "start": statistics.get("actualStart"),
                    "end": statistics.get("actualEnd"),
                },
                "bars": [
                    {
                        **item.as_dict(),
                        "turnoverPct": (
                            turnover_by_day.get(item.trade_date)
                            if period == "day"
                            else None
                        ),
                    }
                    for item in shown
                ],
                "window": {
                    "returned": len(shown),
                    "limit": limit,
                    "total": len(merged),
                    "earlierAvailable": earlier,
                    "nextBefore": self._next_before(shown, period) if shown else None,
                    "actualStart": shown[0].trade_date.isoformat() if shown else None,
                    "actualEnd": shown[-1].trade_date.isoformat() if shown else None,
                },
                "statistics": {
                    "actualStart": statistics.get("actualStart"),
                    "actualEnd": statistics.get("actualEnd"),
                    "coverage": statistics.get("coverage"),
                    "metrics": statistics.get("metrics"),
                    "reason": statistics.get("reason"),
                },
            }
        )
        reasons: list[str] = []
        for item in (result["reason"], statistics.get("reason")):
            if item and item not in reasons:
                reasons.append(item)
        result["reasons"] = reasons
        return result

    def read_monitoring_bars(
        self,
        security_ids: list[str],
        *,
        start: date,
        end: date,
        window: int | None = None,
        required_days: int | None = None,
        calendar_from: date | None = None,
        conn: sqlite3.Connection | None = None,
    ) -> dict[str, Any]:
        """监控专用只读行情视图：一次读取事务内取出已提交日线，再在事务外复权。

        与工作台图表/统计共用同一份原始日线、因子、交易日历与覆盖判定；不做任何
        网络采集或写入。`conn` 供监控后台线程传入自己的连接，避免与请求处理共用
        同一条 SQLite 连接。返回按证券分组的规范前复权日线、实际首末日与序列版本，
        以及评估区间内的交易日 `tradeDates`、已缓存完整月份 `calendarMonths` 和
        （给 R6 时）`window` 对应的窗口起点 `windowStart`；监控规则在读取事务结束后
        只使用这一份视图计算，不再另开读事务查询窗口。

        `required_days`/`calendar_from` 只用于判断日历是否覆盖规则真正会用到的窗口：
        调用方可能从很久以前开始读取日线，但规则只需要评估日之前的 `required_days`
        个交易日。日历未覆盖所需窗口时退回本次日线的日期并集，避免把“日历还没缓存
        到那么早”误判成所有证券都数据不足。覆盖按窗口本身判断，而不是按自然日
        估算的范围：窗口外的月份没有缓存，不影响窗口内已知交易日的完整性。
        """
        ids = list(dict.fromkeys(security_ids))
        with self._monitoring_read(conn) as reader:
            heads = {security_id: store.series_head(reader, security_id) for security_id in ids}
            raw = {
                security_id: store.raw_bars(reader, security_id, start=start, end=end)
                for security_id in ids
            }
            factors = {security_id: store.factors(reader, security_id) for security_id in ids}
            trade_days = store.trade_dates(reader)
            suspensions = tuple(store.suspension_history(reader))
            calendar_months = store.calendar_months(reader)
            target, target_source, calendar_available = resolve_target(
                self._clock(), trade_days, calendar_months
            )
        suspension_by_security: dict[str, list[Suspension]] = {}
        for item in suspensions:
            suspension_by_security.setdefault(item.security_id, []).append(item)
        # 只核对规则实际需要的日期范围：先用量到的交易日历倒推窗口起点。日历不足
        # 以确定窗口起点时无法确认窗口完整，退回已提交日线并集（无法识别全市场
        # 都缺的那一天，但不会把窗口外未缓存的月份当成窗口缺口）。
        coverage_start: date | None = None
        if required_days is not None:
            until_end = [day for day in trade_days if day <= end]
            if len(until_end) >= required_days and until_end[-1] == end:
                coverage_start = until_end[-required_days]
        elif calendar_from is not None:
            coverage_start = max(calendar_from, start)
        calendar_covered = (
            coverage_start is not None
            and self._calendar_covers(set(calendar_months), coverage_start, end)
        )
        interval_trade_days = [day for day in trade_days if start <= day <= end]
        securities: dict[str, Any] = {}
        for security_id in ids:
            head = heads[security_id]
            suspended = any(
                item.start_date <= end and (item.end_date is None or item.end_date >= start)
                for item in suspension_by_security.get(security_id, [])
            )
            if head is None:
                securities[security_id] = {
                    "securityId": security_id,
                    "available": False,
                    "reason": "行情暂未取得；监控无法评估该证券。",
                    "bars": [],
                    "firstDate": None,
                    "latestDate": None,
                    "seriesVersion": None,
                    "source": None,
                    "suspended": suspended,
                    "adjust": models.ADJUST_QFQ,
                    "adjustLabel": models.ADJUST_LABEL,
                }
                continue
            try:
                bars = build_qfq(
                    raw[security_id],
                    factors[security_id],
                    anchor_date=date.fromisoformat(head["latestDate"]),
                )
                reason = None if bars else "所选范围内没有已保存的行情。"
            except MarketDataError as exc:
                bars = []
                reason = f"已保存行情无法按前复权口径读取：{exc}"
            securities[security_id] = {
                "securityId": security_id,
                "available": bool(bars),
                "reason": reason,
                "bars": bars,
                "firstDate": head["firstDate"],
                "latestDate": head["latestDate"],
                "seriesVersion": head["seriesVersion"],
                "source": head["source"],
                "suspended": suspended,
                "adjust": models.ADJUST_QFQ,
                "adjustLabel": models.ADJUST_LABEL,
            }
        # 在未缓存的月份用已提交日线补充交易日，保留已知日历上的缺口。
        effective_days = interval_trade_days
        if not calendar_covered:
            inferred_days = {
                bar.trade_date
                for node in securities.values()
                for bar in node.get("bars", [])
                if bar.trade_date.isoformat()[:7] not in calendar_months
            }
            effective_days = sorted(set(interval_trade_days) | inferred_days)
        window_start = None
        if window is not None:
            until_end = [day for day in effective_days if day <= end]
            if len(until_end) >= window + 1 and until_end[-1] == end:
                window_start = until_end[-window - 1]
        return {
            "targetTradeDate": target.isoformat(),
            "targetSource": target_source,
            "calendarAvailable": calendar_available,
            "calendarCovered": calendar_covered,
            "requestedStart": start.isoformat(),
            "requestedEnd": end.isoformat(),
            "tradeDates": [day.isoformat() for day in effective_days],
            "tradeDateSource": "calendar" if calendar_covered else "bars",
            "tradeDays": [day.isoformat() for day in trade_days],
            "calendarMonths": sorted(calendar_months),
            "windowStart": None if window_start is None else window_start.isoformat(),
            "securities": securities,
        }

    def latest_trade_date(self, conn: sqlite3.Connection | None = None) -> str | None:
        """已提交行情的最新日期；监控据此判断最近评估日，不自己查行情表。"""
        with self._calendar_read(conn) as reader:
            return store.latest_trade_date(reader)

    def trade_dates(
        self,
        conn: sqlite3.Connection | None = None,
        *,
        end: date | None = None,
        limit: int | None = None,
    ) -> list[date]:
        """已缓存交易日历的交易日（升序）；`limit` 取不晚于 `end` 的最近 N 个。"""
        with self._calendar_read(conn) as reader:
            days = store.trade_dates(reader, end=end)
        if limit is None:
            return days
        if limit <= 0:
            return []
        return days[-limit:]

    def window_start(
        self,
        target: date,
        window: int,
        conn: sqlite3.Connection | None = None,
    ) -> date | None:
        """`target` 之前第 `window+1` 个交易日。

        日历不足以确定窗口或 `target` 不在日历内时返回 None；调用方据此记为
        数据不足，不拿更早的日线凑窗口。
        """
        with self._calendar_read(conn) as reader:
            days = store.trade_dates(reader, end=target)
        if len(days) < window + 1 or days[-1] != target:
            return None
        return days[-window - 1]

    def has_bar_on(
        self,
        day: date | str,
        *,
        security_id: str | None = None,
        conn: sqlite3.Connection | None = None,
    ) -> bool:
        """指定证券（缺省时任一只）在该日是否有已提交日线；监控判断目标日可评估。"""
        text = day.isoformat() if isinstance(day, date) else day
        with self._calendar_read(conn) as reader:
            if security_id is None:
                row = reader.execute(
                    "select 1 from market_raw_bars where trade_date = ? limit 1", (text,)
                ).fetchone()
            else:
                row = reader.execute(
                    "select 1 from market_raw_bars where security_id = ? and trade_date = ?"
                    " limit 1",
                    (security_id, text),
                ).fetchone()
        return row is not None

    @contextmanager
    def _calendar_read(
        self, conn: sqlite3.Connection | None
    ) -> Iterator[sqlite3.Connection]:
        """交易日历/覆盖查询：调用方已有事务时复用连接，否则开一份只读快照。"""
        if conn is not None:
            yield conn
            return
        with self._read() as reader:
            yield reader

    @contextmanager
    def _monitoring_read(self, conn: sqlite3.Connection | None) -> Iterator[sqlite3.Connection]:
        """监控读取事务：后台线程用自己的连接，主线程沿用 `_read()` 快照。"""
        if conn is None:
            with self._read() as reader:
                yield reader
            return
        conn.execute("BEGIN")
        try:
            yield conn
            conn.execute("COMMIT")
        except BaseException:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise

    @staticmethod
    def _next_before(shown: list[Bar], period: str) -> str:
        """「看更早」排他游标：统一返回当前页首根所属周期的起点。

        查询侧再减一天作为 `before` 的排他上界：日线得到前一日，周/月得到
        上一个完整周期，既不会跳过一天，也不会拼出重复或残缺的周期 K 线。
        """
        return period_start(shown[0].trade_date, period).isoformat()

    @staticmethod
    def _check_stat_range(requested_start: date | None, requested_end: date | None) -> None:
        if requested_start is not None and requested_end is not None:
            if requested_start > requested_end:
                raise DomainError(protocol.ERR_INVALID_INPUT, "统计起始日不能晚于结束日")
            if (requested_end - requested_start).days > models.MAX_STAT_RANGE_DAYS:
                raise DomainError(
                    protocol.ERR_INVALID_INPUT,
                    f"统计范围不得超过 {models.MAX_STAT_RANGE_DAYS} 天",
                )

    def _enrich_coverage(
        self,
        result: dict[str, Any],
        months: set[str],
        trade_days: list[date],
    ) -> dict[str, Any]:
        """按交易日历与换手率窗口补充覆盖说明；区间统计与一次性分析共用。

        `result` 是 `compute_statistics` 的返回值：原地补充 `calendarCovered`、
        `calendarFrom`/`calendarTo` 与相应原因。日历或换手率没有覆盖的日期如实
        说明，不用 0 或当前股本估算填补。
        """
        coverage = result["coverage"]
        start = (
            date.fromisoformat(result["requestedStart"])
            if result.get("requestedStart")
            else None
        )
        end = (
            date.fromisoformat(result["requestedEnd"])
            if result.get("requestedEnd")
            else None
        )
        calendar_covered = (
            self._calendar_covers(months, start, end) if start and end else False
        )
        coverage["calendarCovered"] = calendar_covered
        coverage["calendarFrom"] = trade_days[0].isoformat() if trade_days else None
        coverage["calendarTo"] = trade_days[-1].isoformat() if trade_days else None
        if not calendar_covered and start is not None and end is not None:
            note = (
                "交易日历只覆盖 "
                f"{trade_days[0] if trade_days else '无记录'} — {trade_days[-1] if trade_days else '无记录'}"
                "，更早区间的应有交易日无法完整判定；已保存行情与统计仍按实际数据计算。"
            )
            result["reason"] = (
                f"{result['reason']} {note}" if result.get("reason") else note
            )
        if coverage["turnoverCoveredDays"] < coverage["expectedDays"]:
            note = (
                "换手率只保存最近 "
                f"{models.TURNOVER_WINDOW_DAYS} 个交易日的真实值；更早日期没有已保存换手率，未用当前股本估算。"
            )
            result["reason"] = (
                f"{result['reason']} {note}" if result.get("reason") else note
            )
        return result

    @staticmethod
    def _empty_statistics(reason: str | None) -> dict[str, Any]:
        """没有任何可读行情时的统计形状：覆盖与指标为空，不用 0 或估算值填补。"""
        return {
            "actualStart": None,
            "actualEnd": None,
            "coverage": {
                "expectedDays": 0,
                "coveredDays": 0,
                "missingDays": 0,
                "missingDates": [],
                "missingTruncated": False,
                "turnoverCoveredDays": 0,
                "turnoverExpectedDays": 0,
                "calendarCovered": False,
                "calendarFrom": None,
                "calendarTo": None,
            },
            "metrics": None,
            "reason": reason,
        }

    def _statistics_bundle(
        self,
        security_id: str,
        requested_start: date | None,
        requested_end: date | None,
    ) -> dict[str, Any]:
        """一次读取统计所需的规范序列、覆盖与来源；工作台统计与固定输入共用。

        范围字段分开保存：`userStart`/`userEnd` 是调用方请求，`appliedStart`/`appliedEnd`
        是统计真正采用的范围（缺省时由已保存行情推算）。`adjusted` 是全量前复权序列
        （尚未按请求范围截断），`turnover` 是全部已保存真实换手率。
        """
        with self._read() as conn:
            head = store.series_head(conn, security_id)
            trade_days = store.trade_dates(conn)
            months = store.calendar_months(conn)
            raw = store.raw_bars(conn, security_id) if head is not None else []
            factors = store.factors(conn, security_id) if head is not None else []
            turnover = store.turnover(conn, security_id)
        now = self._clock()
        target, _target_source, _calendar_available = resolve_target(now, trade_days, months)
        name = self._catalog.names_for([security_id]).get(security_id, "")
        code, exchange = _sid_parts(security_id)
        bundle: dict[str, Any] = {
            "securityId": security_id,
            "code": code,
            "exchange": exchange,
            "name": name,
            "adjust": models.ADJUST_QFQ,
            "adjustLabel": models.ADJUST_LABEL,
            "source": None if head is None else head["source"],
            "seriesVersion": None if head is None else head["seriesVersion"],
            "targetTradeDate": target.isoformat(),
            "upToDate": False if head is None else head["latestDate"] >= target.isoformat(),
            "userStart": requested_start.isoformat() if requested_start else None,
            "userEnd": requested_end.isoformat() if requested_end else None,
            "appliedStart": requested_start.isoformat() if requested_start else None,
            "appliedEnd": requested_end.isoformat() if requested_end else None,
            "actualStart": None,
            "actualEnd": None,
            "coverage": {
                "expectedDays": 0,
                "coveredDays": 0,
                "missingDays": 0,
                "missingDates": [],
                "missingTruncated": False,
                "turnoverCoveredDays": 0,
                "turnoverExpectedDays": 0,
            },
            "metrics": None,
            "reason": "该证券还没有已保存的行情；请先在个股详情或数据中心更新。",
            "adjusted": [],
            "turnover": turnover,
            "head": head,
        }
        if head is None:
            return bundle
        adjusted = build_qfq(
            raw, factors, anchor_date=date.fromisoformat(head["latestDate"])
        )
        end = requested_end or date.fromisoformat(head["latestDate"])
        calendar_floor = self._calendar_floor(trade_days, months, end)
        start = requested_start or max(
            date.fromisoformat(head["firstDate"]),
            calendar_floor or (end - timedelta(days=180)),
        )
        result = compute_statistics(
            adjusted,
            turnover,
            trade_days,
            requested_start=start,
            requested_end=end,
        )
        result = self._enrich_coverage(result, months, trade_days)
        coverage = result["coverage"]
        bundle.update(
            {
                "appliedStart": result["requestedStart"],
                "appliedEnd": result["requestedEnd"],
                "actualStart": result["actualStart"],
                "actualEnd": result["actualEnd"],
                "coverage": coverage,
                "metrics": result["metrics"],
                "reason": result["reason"],
                "adjusted": adjusted,
            }
        )
        return bundle

    def snapshot_dataset(
        self,
        security_id: str,
        requested_start: date | None,
        requested_end: date | None,
    ) -> dict[str, Any]:
        """固定输入用：统计入口采用同一份已保存序列、复权口径与覆盖判定。

        只读已保存行情，不触发更新；返回请求范围、实际首末日、覆盖/缺失、单位、
        来源与序列版本，以及该范围内的完整日线与真实换手率。
        """
        self._check_stat_range(requested_start, requested_end)
        bundle = self._statistics_bundle(security_id, requested_start, requested_end)
        start = date.fromisoformat(bundle["appliedStart"]) if bundle["appliedStart"] else None
        end = date.fromisoformat(bundle["appliedEnd"]) if bundle["appliedEnd"] else None
        scoped = [
            item
            for item in bundle["adjusted"]
            if (start is None or item.trade_date >= start)
            and (end is None or item.trade_date <= end)
        ]
        turnover = [
            {"date": point.trade_date.isoformat(), "pct": round(point.pct, 4)}
            for point in bundle["turnover"]
            if (start is None or point.trade_date >= start)
            and (end is None or point.trade_date <= end)
        ]
        turnover_by_day = {
            point.trade_date: point.pct for point in bundle["turnover"]
        }
        coverage = bundle["coverage"]
        return {
            "securityId": security_id,
            "code": bundle["code"],
            "exchange": bundle["exchange"],
            "name": bundle["name"],
            "adjust": bundle["adjust"],
            "adjustLabel": bundle["adjustLabel"],
            "source": bundle["source"],
            "seriesVersion": bundle["seriesVersion"],
            "targetTradeDate": bundle["targetTradeDate"],
            "upToDate": bundle["upToDate"],
            "requestedStart": bundle["userStart"],
            "requestedEnd": bundle["userEnd"],
            "appliedStart": bundle["appliedStart"],
            "appliedEnd": bundle["appliedEnd"],
            "actualStart": bundle["actualStart"],
            "actualEnd": bundle["actualEnd"],
            "coverage": coverage,
            "metrics": bundle["metrics"],
            "reason": bundle["reason"],
            "available": bool(scoped),
            "calendar": {
                "covered": coverage.get("calendarCovered"),
                "from": coverage.get("calendarFrom"),
                "to": coverage.get("calendarTo"),
            },
            "turnoverWindowDays": models.TURNOVER_WINDOW_DAYS,
            "bars": [
                {
                    **item.as_dict(),
                    "turnoverPct": (
                        None
                        if turnover_by_day.get(item.trade_date) is None
                        else round(turnover_by_day[item.trade_date], 4)
                    ),
                }
                for item in scoped
            ],
            "turnover": turnover,
        }

    def read_statistics(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        data = payload or {}
        security_id = self._require_security_id(data.get("securityId"))
        requested_start = self._optional_date(data.get("start"), "start")
        requested_end = self._optional_date(data.get("end"), "end")
        self._check_stat_range(requested_start, requested_end)
        bundle = self._statistics_bundle(security_id, requested_start, requested_end)
        if bundle["head"] is None:
            return {
                "securityId": security_id,
                "code": bundle["code"],
                "exchange": bundle["exchange"],
                "name": bundle["name"],
                "adjust": models.ADJUST_QFQ,
                "adjustLabel": models.ADJUST_LABEL,
                "source": None,
                "seriesVersion": None,
                "requestedStart": bundle["userStart"],
                "requestedEnd": bundle["userEnd"],
                "actualStart": None,
                "actualEnd": None,
                "coverage": bundle["coverage"],
                "metrics": None,
                "reason": bundle["reason"],
            }
        return {
            "securityId": security_id,
            "code": bundle["code"],
            "exchange": bundle["exchange"],
            "name": bundle["name"],
            "adjust": models.ADJUST_QFQ,
            "adjustLabel": models.ADJUST_LABEL,
            "source": bundle["source"],
            "seriesVersion": bundle["seriesVersion"],
            "targetTradeDate": bundle["targetTradeDate"],
            "upToDate": bundle["upToDate"],
            "requestedStart": bundle["appliedStart"],
            "requestedEnd": bundle["appliedEnd"],
            "actualStart": bundle["actualStart"],
            "actualEnd": bundle["actualEnd"],
            "coverage": bundle["coverage"],
            "metrics": bundle["metrics"],
            "reason": bundle["reason"],
            "nextStep": "换一个日期范围可重新统计；统计只读取已保存行情，不触发更新。",
        }

    def read_update(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        data = payload or {}
        offset = self._integer(data.get("itemOffset"), 0, 0, 1_000_000)
        limit = self._integer(
            data.get("itemLimit"),
            models.UPDATE_ITEM_PAGE,
            1,
            models.MAX_UPDATE_ITEM_PAGE,
        )
        with self._read() as conn:
            run_id = str(data.get("runId") or "")
            run = store.run_row(conn, run_id) if run_id else None
            active = store.active_run(conn)
            if not run_id:
                run = active or store.queued_run(conn) or store.latest_finished_run(conn)
            total = store.run_item_count(conn, run["runId"]) if run is not None else 0
            items = (
                store.run_items(conn, run["runId"], offset=offset, limit=limit)
                if run is not None
                else []
            )
            history = store.recent_runs(conn, 10)
        names = self._catalog.names_for([item["securityId"] for item in items])
        for item in items:
            item["name"] = names.get(item["securityId"])
        return {
            "run": run,
            "items": items,
            "itemTotal": total,
            "itemOffset": offset,
            "itemLimit": limit,
            "itemsHasMore": offset + len(items) < total,
            "active": active is not None,
            "history": history,
            "nextStep": (
                "更新进行中；可继续浏览与编辑，取消只结束尚未开始的采集。"
                if active is not None
                else "可在数据中心发起更新，或在个股详情更新当前证券。"
            ),
        }

    # ------------------------------------------------------------------ 命令

    def _research_targets(self, conn, ids: list[str], target: date, used: list[str]):
        known = self._catalog.names_for(ids)
        pending = set(self._pending_ids(list(known), target, conn=conn))
        # 与更新执行阶段一致，日线齐全但换手率缺失也需要补取。
        heads = {row["securityId"]: row for row in store.series_rows(conn)}
        pending.update(self._turnover_pending(
            list(known), heads, self._turnover_window(self._trade_days(conn), target),
            self._snapshot(conn), tuple(store.suspension_history(conn)), conn=conn,
        ))
        inflight = store.inflight_targets(conn, target)
        needed = [sid for sid in ids if sid in pending and sid not in inflight]
        exceeded = bool(needed) and len(set(needed).union(used)) > 200
        return needed, {
            "targetDate": target.isoformat(),
            "unresolved": [sid for sid in ids if sid not in known],
            "covered": [sid for sid in ids if sid in known and sid not in pending],
            "inflight": {sid: inflight[sid] for sid in ids if sid in pending and sid in inflight},
            "requested": [] if exceeded else needed,
            "requiresApproval": exceeded,
            "needed": needed,
            "missingCount": len(needed),
        }

    def refresh(
        self,
        payload: dict[str, Any] | None,
        *,
        now: datetime,
        receipt: tuple[str, str, str] | None = None,
        authorized_research: bool = False,
    ) -> dict[str, Any]:
        data = payload or {}
        mode = str(data.get("mode") or "manual")
        research = mode == "research"
        if research:
            mode = "new"  # 复用指定集合的排队、合并、恢复和采集路径。
        if mode not in ("manual", "auto", "single", "retry", "new"):
            raise DomainError(
                protocol.ERR_INVALID_INPUT,
                "mode 必须是 manual / auto / single / retry / new",
            )
        security_ids: list[str]
        if mode == "single":
            security_id = self._require_security_id(data.get("securityId"))
            scope = self._scope()
            if security_id not in scope:
                raise DomainError(
                    protocol.ERR_STATE_CONFLICT,
                    "该证券不在已导入或观察范围内；请先导入后再更新",
                )
            security_ids = [security_id]
        elif mode == "new":
            raw_ids = data.get("securityIds")
            if not isinstance(raw_ids, list) or not raw_ids:
                raise DomainError(protocol.ERR_INVALID_INPUT, "securityIds 必须是非空数组")
            scope = set() if research else set(self._scope())
            security_ids = []
            for raw in raw_ids:
                security_id = self._require_security_id(raw)
                if not research and security_id not in scope:
                    raise DomainError(
                        protocol.ERR_STATE_CONFLICT,
                        f"{security_id} 不在已导入范围内；不能为新证券触发补取",
                    )
                if security_id not in security_ids:
                    security_ids.append(security_id)
        elif mode == "retry":
            security_ids, retry_sources = self._retry_plan(now)
            if not security_ids and not retry_sources:
                return self._receipt_result(
                    {
                        "status": "up-to-date",
                        "reason": "没有失败或未完成的行情项。",
                        "run": None,
                        "nextStep": "行情已补齐；可在数据中心查看覆盖。",
                    },
                    now=now,
                    receipt=receipt,
                )
        else:
            security_ids = self._scope()
        if mode == "new" and not security_ids:
            return self._receipt_result(
                {
                    "status": "up-to-date",
                    "reason": "本次没有新发布的证券。",
                    "run": None,
                    "nextStep": "无需补取；可在数据中心查看覆盖。",
                },
                now=now,
                receipt=receipt,
            )
        estimated_target = self._resolve_stored_target(now)
        self._start_queued_run()
        slot: int | None = None
        with self._start_lock:
            with self._write() as conn:
                details = {}
                if research:
                    security_ids, details = self._research_targets(
                        conn, security_ids, estimated_target, data.get("used", [])
                    )
                    if authorized_research:
                        details.update(requiresApproval=False, requested=security_ids)
                    if details["requiresApproval"] or not security_ids:
                        status = ("approval-required" if details["requiresApproval"] else
                                  "already-running" if details["inflight"] else
                                  "unresolved" if details["unresolved"] else "up-to-date")
                        result = {**details, "status": status, "run": None,
                                  "nextStep": "超过免问范围，请按本次任务核对计划。" if details["requiresApproval"]
                                  else "请按证券核对已有覆盖、在途轮次和未识别项。"}
                        self._record_receipt(conn, now=now, receipt=receipt, result=result)
                        return result
                active = store.active_run(conn)
                waiting = store.queued_run(conn) if active is None else None
                if active is not None or waiting is not None:
                    same_single = (
                        mode == "single" and active is not None and active["trigger"] == "single"
                        and not active["cancelRequested"]
                        and active["targetDate"] == estimated_target.isoformat()
                        and store.run_covers(conn, active["runId"], security_ids[0])
                    )
                    if mode in ("single", "new") and not same_single:
                        queued = self._queue_run(conn, mode, security_ids, now, estimated_target)
                        result = {
                            "runId": queued["runId"], "status": RUN_QUEUED, "run": queued,
                            "queuedSecurityIds": security_ids,
                            "nextStep": "已排队，当前轮结束后开始，可按本轮编号查看进度。",
                        }
                    else:
                        current = active or waiting
                        result = {
                            "runId": current["runId"], "status": "already-running", "run": current,
                            "nextStep": "已有更新在进行；完成后读取实际结果。",
                        }
                    result.update(details)
                    self._record_receipt(conn, now=now, receipt=receipt, result=result)
                    return result
                if mode == "auto":
                    options = policies.get(conn, "quotes")
                    if options["observedOnly"]:
                        security_ids = [r[0] for r in conn.execute(
                            "SELECT DISTINCT security_id FROM observation_memberships ORDER BY security_id")]
                    slot = automatic_slot(now, startup=options["fill"] and not self._startup_done,
                              hour=options["hour"], attempts=options["attempts"])
                    if slot is None:
                        result = {
                            "status": "not-due",
                            "reason": "当前不在自动补取时段；可手动更新。",
                            "run": None,
                            "nextStep": policies.window(options) + "；仍可手动更新。",
                        }
                        self._record_receipt(conn, now=now, receipt=receipt, result=result)
                        return result
                    catalog_due = bool(self._catalog_due(conn, estimated_target))
                    if not security_ids and not catalog_due:
                        result = {
                            "status": "up-to-date",
                            "reason": "还没有已导入或观察中的证券，无需自动补取。",
                            "run": None,
                            "nextStep": "先在导入工作区发布候选，再更新行情。",
                        }
                        self._record_receipt(conn, now=now, receipt=receipt, result=result)
                        return result
                    pending_ids = self._pending_ids(
                        security_ids, estimated_target, conn=conn
                    )
                    if not catalog_due and not pending_ids and not self._unfinished_shared_sources(
                        now, estimated_target, store.calendar_months(conn), self._snapshot(conn)
                    ):
                        heads = {
                            row["securityId"]: row for row in store.series_rows(conn)
                        }
                        window_days = self._turnover_window(
                            self._trade_days(conn), estimated_target
                        )
                        snapshot = self._snapshot(conn)
                        turnover_pending = self._turnover_pending(
                            security_ids,
                            heads,
                            window_days,
                            snapshot,
                            tuple(store.suspension_history(conn)),
                            conn=conn,
                        )
                        if not turnover_pending:
                            result = {
                                "status": "up-to-date",
                                "reason": "本轮需要的行情、换手率、交易日历与状态快照都已是最新。",
                                "run": None,
                                "nextStep": "无需补取；可在数据中心查看覆盖。",
                            }
                            self._record_receipt(
                                conn, now=now, receipt=receipt, result=result
                            )
                            return result
                catalog_only = self.sources.securities is not None and not security_ids and not store.scope_ids(conn)
                if catalog_only and not self._catalog_due(conn, estimated_target):
                    result = {
                        "status": "up-to-date", "run": None,
                        "nextStep": "证券名单已是本交易日最新，无需补取。",
                    }
                    self._record_receipt(conn, now=now, receipt=receipt, result=result)
                    return result
                run_id = f"market-{uuid.uuid4().hex[:12]}"
                started_at = utc_stamp(now)
                if mode == "auto" and (
                    slot is None
                    or not store.claim_auto_round(
                        conn,
                        run_date=now.astimezone(BEIJING).date().isoformat(),
                        slot=slot,
                        run_id=run_id,
                        started_at=started_at,
                    )
                ):
                    result = {
                        "status": "not-due",
                        "reason": "本时点的自动补取已经执行过。",
                        "run": None,
                        "nextStep": "可手动更新，或等待下一个整点。",
                    }
                    self._record_receipt(conn, now=now, receipt=receipt, result=result)
                    return result
                store.insert_run(
                    conn,
                    {
                        "runId": run_id,
                        "trigger": mode,
                        "scope": "securities" if catalog_only else mode,
                        "status": RUN_RUNNING,
                        "phase": "prepare",
                        "targetDate": estimated_target.isoformat(),
                        "total": 0,
                        "startedAt": started_at,
                        "message": "已登记更新；正在准备数据。",
                    },
                )
                store.insert_run_targets(conn, run_id, security_ids)
                run = store.run_row(conn, run_id)
                result = {
                    "runId": run_id,
                    "status": "started",
                    "run": run,
                    "slot": slot,
                    "nextStep": (
                        "已开始更新；界面、取消和普通会话仍可响应，完成后按实际覆盖读取结果。"
                        if not self._run_inline
                        else "更新已结束，可在数据中心查看结果。"
                    ),
                }
                result.update(details)
                # 登记与回执同事务：回执写失败时这一轮也回滚，原请求重放只会登记一次。
                self._record_receipt(conn, now=now, receipt=receipt, result=result)
            self._launch_run(run_id, mode, security_ids, now)
        return result

    def _queue_run(
        self, conn: sqlite3.Connection, mode: str, security_ids: list[str], now: datetime, target: date,
    ) -> dict[str, Any]:
        queued = store.queued_run(
            conn, mode=mode, security_id=security_ids[0] if mode == "single" else None
        )
        if queued is not None:
            store.insert_run_targets(conn, queued["runId"], security_ids)
            return queued
        run_id = f"market-{uuid.uuid4().hex[:12]}"
        store.insert_run(conn, {
            "runId": run_id, "trigger": mode, "scope": mode, "status": RUN_QUEUED,
            "phase": "queued", "targetDate": target.isoformat(), "startedAt": utc_stamp(now),
            "message": "已排队，正在等待当前轮次结束。",
        })
        store.insert_run_targets(conn, run_id, security_ids)
        return store.run_row(conn, run_id)

    def _launch_run(
        self, run_id: str, mode: str, security_ids: list[str], now: datetime,
    ) -> None:
        event = threading.Event()
        context = {
            "run_id": run_id, "mode": mode, "security_ids": security_ids,
            "force": mode == "single", "now": now, "event": event,
        }
        if self._run_inline:
            self._cancel_events[run_id] = event
            self._execute(**context)
            return
        thread = threading.Thread(
            target=self._run_background, kwargs=context, name=f"dailyscreen-{run_id}", daemon=True
        )
        with self._threads_lock:
            if self._shutdown.is_set():
                return
            self._cancel_events[run_id] = event
            self._threads.add(thread)
            try:
                thread.start()
            except RuntimeError:
                self._threads.discard(thread)
                self._cancel_events.pop(run_id, None)
                raise

    def _run_background(self, **context) -> None:
        """后台轮次入口：结束后把自己移出写线程集合，供 close() 精确等待。"""
        try:
            self._execute(**context)
        finally:
            with self._threads_lock:
                self._threads.discard(threading.current_thread())

    def cancel(
        self,
        payload: dict[str, Any] | None,
        *,
        now: datetime,
        receipt: tuple[str, str, str] | None = None,
    ) -> dict[str, Any]:
        data = payload or {}
        run_id = str(data.get("runId") or "")
        with self._start_lock:
            with self._write() as conn:
                run = store.run_row(conn, run_id) if run_id else store.active_run(conn)
                if run is None:
                    raise DomainError(protocol.ERR_NOT_FOUND, "没有可取消的行情更新")
                if run["status"] == RUN_QUEUED:
                    store.update_run(
                        conn, run["runId"], status=RUN_CANCELLED, phase="finish", cancel_requested=1,
                        finished_at=utc_stamp(now), message="已取消排队，未开始采集。",
                    )
                    result = {
                        "runId": run["runId"], "status": "cancelled",
                        "run": store.run_row(conn, run["runId"]), "nextStep": "已取消排队。",
                    }
                elif run["status"] != RUN_RUNNING:
                    result = {
                        "runId": run["runId"],
                        "status": "not-running",
                        "run": run,
                        "nextStep": "该轮已经结束；按实际结果查看覆盖与失败原因。",
                    }
                else:
                    store.update_run(
                        conn,
                        run["runId"],
                        cancel_requested=1,
                        message="正在取消：已保存的结果保留，尚未开始的采集不再请求。",
                    )
                    run = store.run_row(conn, run["runId"])
                    result = {
                        "runId": run["runId"],
                        "status": "cancelling",
                        "run": run,
                        "nextStep": "等待当前请求返回后按真实已完成结果收尾；可继续浏览其他页面。",
                    }
                self._record_receipt(
                    conn,
                    now=now,
                    receipt=receipt,
                    result=result,
                    command=COMMAND_CANCEL,
                )
            if result["status"] == "cancelling":
                event = self._cancel_events.get(run["runId"])
                if event is not None:
                    event.set()
            return result

    def _receipt_result(
        self,
        result: dict[str, Any],
        *,
        now: datetime,
        receipt: tuple[str, str, str] | None,
    ) -> dict[str, Any]:
        """没有业务写入的提前返回：单独短事务写回执，仍由同一个请求身份读回。"""
        if receipt is None:
            return result
        with self._write() as conn:
            self._record_receipt(conn, now=now, receipt=receipt, result=result)
        return result

    def _record_receipt(
        self,
        conn: sqlite3.Connection,
        *,
        now: datetime,
        receipt: tuple[str, str, str] | None,
        result: dict[str, Any],
        command: str = COMMAND_REFRESH,
    ) -> None:
        if receipt is None:
            return
        request_id, actor_id, fingerprint = receipt
        inserted = Storage.record_receipt_in(
            conn,
            request_id=request_id,
            command_name=command,
            actor_id=actor_id,
            status="committed",
            created_at=utc_stamp(now),
            fingerprint=fingerprint,
            result=result,
        )
        if not inserted:
            raise DomainError(
                protocol.ERR_REQUEST_CONFLICT,
                f"requestId={request_id!r} 已经被另一条命令占用；请换一个 requestId",
            )

    def auto_tick(self) -> dict[str, Any] | None:
        """调度线程调用：到时点且确有未完成内容时启动一轮，否则什么也不做。"""
        if self._shutdown.is_set() or not self.auto_enabled:
            return None
        now = self._clock()
        try:
            result = self.refresh({"mode": "auto"}, now=now)
        except Exception:  # 调度失败不应杀死线程，下一分钟再判断
            return None
        self._startup_done = True
        return result

    # ------------------------------------------------------------------ 更新执行

    def _catalog_due(self, conn: sqlite3.Connection, target: date) -> list[str]:
        if self.sources.securities is None:
            return []
        return security_lists.due_markets(security_lists.read_states(conn), target)

    def _update_security_lists(
        self, conn: sqlite3.Connection, run_id: str, target: date, event: threading.Event,
    ) -> bool:
        source = self.sources.securities
        if source is None:
            return True
        markets = self._catalog_due(conn, target)
        if not markets:
            return True
        self._update_run(conn, run_id, target_date=target.isoformat(), phase="securities")
        complete = True
        for market in markets:
            self._check_cancelled(event)
            try:
                fetched = source.security_list(market, check_cancelled=lambda: self._check_cancelled(event))
                rows = security_lists.checked_market(self._catalog, market, fetched)
            except Exception as exc:  # 单个市场的数据源故障不会中断其他市场。
                self._check_cancelled(event)
                with self._transaction(conn):
                    security_lists.record_failure(
                        conn, market, utc_stamp(self._clock()), source.source_ids[market], str(exc)[:240],
                    )
                complete = False
                continue
            self._check_cancelled(event)
            with self._transaction(conn):
                security_lists.record_success(
                    conn, market, rows, target, utc_stamp(self._clock()), source.source_ids[market],
                )
            self._catalog.publish(rows)
        return complete

    def _execute(
        self,
        *,
        run_id: str,
        mode: str,
        security_ids: list[str],
        force: bool,
        now: datetime,
        event: threading.Event,
    ) -> None:
        started_perf = time.perf_counter()
        conn = self._connect()
        calendar_ok = True
        status_ok = True
        catalog_ok = True
        turnover_failed = 0
        try:
            self._check_cancelled(event)
            previous_items = store.run_item_progress(conn, run_id)
            processed = [item["security_id"] for item in previous_items]
            failed = sum(item["status"] == ITEM_FAILED for item in previous_items)
            no_data = sum(item["status"] == ITEM_NO_DATA for item in previous_items)
            next_position = max((item["position"] for item in previous_items), default=-1) + 1
            update_catalog = mode in ("manual", "retry", "auto") and self.sources.securities is not None
            run = store.run_row(conn, run_id)
            if update_catalog and run is not None and run["scope"] == "securities":
                target, _, _ = resolve_target(now, store.trade_dates(conn), store.calendar_months(conn))
                catalog_ok = self._update_security_lists(conn, run_id, target, event)
                self._finish_run(
                    conn, run_id, status=RUN_SUCCESS if catalog_ok else RUN_PARTIAL,
                    message="证券名单已更新。" if catalog_ok else "部分市场名单未更新，继续使用已有名单。",
                    elapsed_ms=round((time.perf_counter() - started_perf) * 1000),
                )
                return
            target, _target_source, calendar_ok = self._ensure_calendar(conn, now, event)
            if previous_items and run is not None and run["targetDate"] is not None:
                target = date.fromisoformat(run["targetDate"])
            self._check_cancelled(event)
            if update_catalog:
                catalog_ok = self._update_security_lists(conn, run_id, target, event)
            self._update_run(conn, run_id, target_date=target.isoformat(), phase="status")
            status_ok = self._ensure_status(conn, target, now)
            # 登记时已经固定本轮覆盖范围；执行期间新发布的证券走待补队列。
            completed = set(processed)
            requested = [security_id for security_id in security_ids if security_id not in completed]
            trade_days = self._trade_days(conn)
            snapshot = self._snapshot(conn)
            history = tuple(store.suspension_history(conn))
            if force:
                targets = requested
            else:
                # 重试的 requested 已经只含失败/未完成项；不能再按覆盖过滤一次，
                # 否则「来源失败但日线日期仍是目标日」的证券会被跳过并以零目标报成功。
                daily_pending = (
                    requested
                    if mode == "retry"
                    else self._needs_update(conn, requested, target)
                )
                # 日线已是最新、但真实换手率窗口仍缺日的股票也要进入同一轮。
                heads = {row["securityId"]: row for row in store.series_rows(conn)}
                window_days = self._turnover_window(trade_days, target)
                turnover_pending = set(
                    self._turnover_pending(
                        requested,
                        heads,
                        window_days,
                        snapshot,
                        history,
                        conn=conn,
                    )
                )
                # 两类欠账共用受理时的顺序：待归类股票及其换手率欠账都排在前面。
                needed = set(daily_pending)
                targets = [
                    security_id
                    for security_id in requested
                    if security_id in needed
                    or (security_id in turnover_pending and security_id in heads)
                ]
            total = len(processed) + len(targets)
            self._update_run(
                conn,
                run_id,
                total=total,
                done=len(processed),
                failed=failed,
                skipped=max(len(security_ids) - total, 0),
                phase="quotes",
            )
            # 日包准备会一次读取整批成员；先准备并发布待归类股票，再准备其余股票，
            # 否则排序不会让待归类股票更早拿到新行情。准备失败时仍按原逻辑使用已校验缓存。
            batches = self._update_batches(conn, targets, mode=mode)
            position = next_position
            with self.sources.daily.batch_scope(targets) if len(batches) > 1 else nullcontext():
                for index, batch in enumerate(batches):
                    if event.is_set() or self._shutdown.is_set():
                        break
                    if index == 1:
                        # 首批逐股事务均已提交。大批次只发失效标记，避免轮询重复携带长名单。
                        self._priority_published[run_id] = batches[0] if len(batches[0]) <= 100 else True
                    prepare_error: str | None = None
                    self._update_run(
                        conn,
                        run_id,
                        message="正在准备通达信日线；期间界面、取消与普通会话仍可响应。",
                    )
                    try:
                        self.sources.daily.prepare(
                            target,
                            securities=batch,
                            force=force,
                            check_cancelled=lambda: self._check_cancelled(event),
                        )
                    except UpdateCancelled:
                        raise
                    except Exception as exc:
                        prepare_error = f"通达信日线准备失败，使用已校验缓存：{exc}"
                    self._check_cancelled(event)
                    self._update_run(conn, run_id, message="日线已准备，开始逐股读取行情。")
                    for security_id in batch:
                        if event.is_set() or self._shutdown.is_set():
                            break
                        self._update_run(conn, run_id, current_security=security_id, phase="quotes")
                        item = self._update_one(
                            conn,
                            security_id,
                            target,
                            force=force,
                            prepare_error=prepare_error,
                            trade_days=trade_days,
                            snapshot=snapshot,
                            history=history,
                        )
                        processed.append(security_id)
                        if item["status"] == ITEM_FAILED:
                            failed += 1
                        elif item["status"] == ITEM_NO_DATA:
                            no_data += 1
                        if not event.is_set() and not self._shutdown.is_set():
                            self._update_run(conn, run_id, phase="turnover")
                            try:
                                missing = self._update_turnover(
                                    conn, security_id, target, trade_days, snapshot, history
                                )
                                turnover_error = None if not missing else (
                                    "缺少换手率：" + "、".join(day.isoformat() for day in missing[:5])
                                )
                            except Exception as exc:
                                turnover_error = f"换手率来源失败：{exc}"
                            if turnover_error:
                                if item["status"] == ITEM_OK:
                                    turnover_failed += 1
                                item["status"] = ITEM_FAILED
                                item["message"] = "；".join(
                                    part for part in (item["message"], turnover_error[:240]) if part
                                )
                        with self._transaction(conn):
                            store.insert_run_item(conn, run_id, position, item)
                            position += 1
                            store.update_run(
                                conn,
                                run_id,
                                done=len(processed),
                                failed=failed + turnover_failed,
                                current_security=None,
                            )
            self._update_run(conn, run_id, phase="finish")
            heads = {row["securityId"]: row for row in store.series_rows(conn)}
            recent = self._recent_trade_days(trade_days, target)
            bar_days = (
                store.bar_dates_between(conn, recent[0], target) if recent else {}
            )
            judged = self._judge(
                processed,
                target=target,
                trusted=self._trusted(conn, target),
                snapshot=self._snapshot(conn, only_ok=True),
                latest=store.latest_dates(conn, processed) if processed else {},
                trade_days=trade_days,
                first_dates={
                    security_id: head["firstDate"]
                    for security_id, head in heads.items()
                },
                bar_days=bar_days,
                history=history,
            ) if processed else {}
            pending = sum(
                1 for state, _ in judged.values() if state in (STATUS_PENDING, STATUS_UNCONFIRMED)
            )
            turnover_pending = 0
            if processed:
                turnover_pending = len(
                    self._turnover_pending(
                        processed,
                        heads,
                        self._turnover_window(trade_days, target),
                        snapshot,
                        history,
                        conn=conn,
                    )
                )
            if event.is_set() or self._shutdown.is_set():
                status = RUN_CANCELLED
            elif not processed:
                status = RUN_SUCCESS if calendar_ok and status_ok and catalog_ok else RUN_PARTIAL
            elif failed + no_data == len(processed):
                status = RUN_FAILED
            elif failed or pending or not calendar_ok or not status_ok or not catalog_ok or turnover_pending or turnover_failed:
                status = RUN_PARTIAL
            else:
                status = RUN_SUCCESS
            ok_count = len(processed) - failed - no_data - turnover_failed
            message = (
                f"成功 {ok_count} 只，失败 {failed + turnover_failed} 只（保留可用数据），"
                f"无数据 {no_data} 只，未补齐 {pending + turnover_pending} 只。"
            )
            if not processed:
                message = "本轮未发起逐股更新。" + ("交易日历或状态快照未更新完整。" if not (calendar_ok and status_ok) else "")
            if not catalog_ok:
                message += " 部分市场名单未更新，继续使用已有名单。"
            if status == RUN_CANCELLED:
                message += " 已按取消请求停止，尚未开始的采集没有发出。"
            self._finish_run(
                conn,
                run_id,
                status=status,
                message=message,
                elapsed_ms=round((time.perf_counter() - started_perf) * 1000),
            )
        except UpdateCancelled:
            self._finish_run(
                conn, run_id, status=RUN_CANCELLED,
                message="已取消，尚未开始的来源请求没有发出。",
                elapsed_ms=round((time.perf_counter() - started_perf) * 1000),
            )
        except BaseException as exc:  # 未预期异常也要落终态，不能留下永久进行中
            self._finish_run(
                conn,
                run_id,
                status=RUN_FAILED,
                message=f"更新异常：{type(exc).__name__}: {exc}",
                elapsed_ms=round((time.perf_counter() - started_perf) * 1000),
            )
        finally:
            self._priority_published.pop(run_id, None)
            self._cancel_events.pop(run_id, None)
            conn.close()
            self._start_queued_run()
            # 轮次结束（含失败/取消）都唤醒监控到期检查：扫描已提交行情与新签名，
            # 由监控自己决定发布新评估还是读回已有结果。
            self._notify_update_listener()

    def _start_queued_run(self) -> None:
        """一个更新通道。启动时和本轮结束后，领取最早受理的轮次。"""
        with self._start_lock:
            if self._shutdown.is_set():
                return
            with self._read() as conn:
                if store.queued_run(conn) is None:
                    return
            with self._write() as conn:
                if store.active_run(conn) is not None:
                    return
                queued = store.queued_run(conn)
                if queued is None:
                    return
                run_id = queued["runId"]
                security_ids = store.run_targets(conn, run_id)
                resuming = queued["phase"] == "resume"
                now = (
                    datetime.fromisoformat(queued["startedAt"]).astimezone(BEIJING)
                    if resuming else self._clock()
                )
                store.update_run(
                    conn, run_id, status=RUN_RUNNING, phase="prepare", started_at=utc_stamp(now),
                    message="正在继续上次更新。" if resuming else "已开始更新；正在读取交易日历与状态。",
                )
            self._launch_run(run_id, queued["trigger"], security_ids, now)

    def _update_one(
        self,
        conn: sqlite3.Connection,
        security_id: str,
        target: date,
        *,
        force: bool,
        prepare_error: str | None,
        trade_days: list[date],
        snapshot: dict[str, Any] | None,
        history: tuple[Suspension, ...] = (),
    ) -> dict[str, Any]:
        started = time.perf_counter()
        head = store.series_head(conn, security_id)
        latest_before = head["latestDate"] if head is not None else None
        code, exchange = _sid_parts(security_id)
        if head is None or force:
            start = self.history_start
        else:
            start = max(
                self.history_start,
                date.fromisoformat(head["latestDate"]) - timedelta(days=10),
            )
            # 近期有缺口时从最早缺口重取，不能只按「最新日期前 10 天」假定连续。
            missing_before = self._missing_recent(
                conn, security_id, head, target, trade_days, snapshot, history
            )
            if missing_before:
                start = min(start, missing_before[0])
        missing_after: list[date] = []
        try:
            capture = self.sources.daily.fetch(
                code=code, exchange=exchange, start=start, end=target
            )
            bars = [
                Bar(
                    security_id=security_id,
                    trade_date=item.trade_date,
                    open=item.open,
                    high=item.high,
                    low=item.low,
                    close=item.close,
                    volume_lots=item.volume_lots,
                    amount_yuan=item.amount_yuan,
                )
                for item in capture.bars
            ]
            models.validate_bars(bars, start, target)
            if not bars:
                raise MarketDataError("来源没有该股票在所需区间的日线，保留旧行情")
            with self._transaction(conn):
                result = store.publish(
                    conn,
                    security_id=security_id,
                    bars=bars,
                    factors=capture.factors,
                    source=capture.source,
                    fetched_at=utc_stamp(self._clock()),
                    target=target,
                    artifacts=capture.artifacts,
                )
                refreshed_head = store.series_head(conn, security_id)
                missing_after = (
                    self._missing_recent(
                        conn,
                        security_id,
                        refreshed_head,
                        target,
                        trade_days,
                        snapshot,
                        history,
                    )
                    if refreshed_head is not None
                    else []
                )
                # `checked_through` 停在最早缺口前：只有连续核对到目标日才算完成，
                # 否则「重试未完成项」会误判为已是最新。
                checked = target
                if missing_after:
                    first_day = date.fromisoformat(result["firstDate"])
                    checked = max(
                        previous_trade_date(missing_after[0], trade_days) or first_day,
                        first_day,
                    )
                store.set_checked_through(conn, security_id, checked)
        except Exception as exc:
            return self._item(
                security_id,
                ITEM_FAILED,
                str(exc),
                latest_before=latest_before,
                latest_after=latest_before,
                started=started,
                start=start,
            )
        latest_after = result["latestDate"]
        message = prepare_error
        if missing_after:
            shown = "、".join(day.isoformat() for day in missing_after[:5])
            suffix = f"缺少 {len(missing_after)} 个交易日行情：{shown}"
            message = "；".join(part for part in (message, suffix) if part)
        if latest_after < target.isoformat():
            suffix = f"最新行情 {latest_after}，目标 {target} 尚待补齐"
            message = "；".join(part for part in (message, suffix) if part)
        return self._item(
            security_id,
            ITEM_OK if not missing_after else ITEM_FAILED,
            message,
            source=result.get("source"),
            latest_before=latest_before,
            latest_after=latest_after,
            started=started,
            start=start,
        )

    def _item(
        self,
        security_id: str,
        status: str,
        message: str | None,
        *,
        source: str | None = None,
        latest_before: str | None = None,
        latest_after: str | None = None,
        started: float,
        start: date | None = None,
    ) -> dict[str, Any]:
        return {
            "securityId": security_id,
            "status": status,
            "message": None if message is None else message[:400],
            "source": source,
            "tradeDate": latest_after,
            "latestBefore": latest_before,
            "latestAfter": latest_after,
            "elapsedMs": round((time.perf_counter() - started) * 1000),
            "requestStart": start.isoformat() if start else None,
        }

    def _update_turnover(
        self,
        conn: sqlite3.Connection,
        security_id: str,
        target: date,
        trade_days: list[date],
        snapshot: dict[str, Any] | None,
        history: tuple[Suspension, ...] = (),
    ) -> list[date]:
        window_days = self._turnover_window(trade_days, target)
        head = store.series_head(conn, security_id)
        if head is None or not window_days:
            return []
        required = self._required_turnover_days(
            security_id, head, window_days, snapshot, history
        )
        if not required:
            return []
        saved = store.turnover_dates(conn, [security_id], required).get(
            security_id, set()
        )
        missing = self._missing_turnover(required, saved)
        if not missing:
            return []
        code, exchange = _sid_parts(security_id)
        points = self.sources.turnover.turnover(
            code=code, exchange=exchange, start=missing[0], end=target
        )
        models.validate_turnover(points, missing[0], target)
        with self._transaction(conn):
            store.save_turnover(
                conn,
                security_id,
                points,
                source=getattr(
                    self.sources.turnover, "last_source", self.sources.turnover.source_id
                ),
                fetched_at=utc_stamp(self._clock()),
            )
        return self._missing_turnover(required, saved | {point.trade_date for point in points})

    # ------------------------------------------------------------------ 内部：日历与状态

    def fill_calendar_month(self, conn, day, stop):
        """监控补历史月，不发起证券更新。慢请求只取数据，停机后不能再写库。"""
        key = day.isoformat()[:7]
        result = Future()
        source = self.sources.calendar

        def fetch():
            try:
                result.set_result(source.month(day.year, day.month))
            except Exception as exc:
                result.set_exception(exc)

        threading.Thread(target=fetch, name="market-calendar", daemon=True).start()
        while not result.done():
            if stop.wait(0.1):
                return
        if stop.is_set():
            return
        with self._transaction(conn):
            if key in store.calendar_months(conn):
                return
            month = result.result()
            if month.month != key or not month.trade_dates:
                raise ValueError(f"{key} 交易日历为空或月份不符")
            store.replace_calendar_month(
                conn, key, month.trade_dates, source=month.source, updated_at=utc_stamp(self._clock())
            )

    def _ensure_calendar(
        self, conn: sqlite3.Connection, now: datetime, event: threading.Event
    ) -> tuple[date, str, bool]:
        local = now.astimezone(BEIJING)
        current = local.date().replace(day=1)
        previous = current - timedelta(days=1)
        months = store.calendar_months(conn)
        errors: list[str] = []
        def requested_months():
            yield previous
            yield current
            if not self.calendar_requirement:
                return
            # 只为已启用规则补足连续前史。额外月份失败不影响本轮日线更新。
            needed = self.calendar_requirement(conn)
            cursor = previous.replace(day=1)
            while len(store.calendar_window(conn, local.date())[1]) < needed:
                if not {previous.isoformat()[:7], current.isoformat()[:7]} <= store.calendar_months(conn):
                    break
                cursor = (cursor - timedelta(days=1)).replace(day=1)
                yield cursor
                if cursor.strftime("%Y-%m") not in store.calendar_months(conn):
                    break

        for day in requested_months():
            self._check_cancelled(event)
            key = day.strftime("%Y-%m")
            # 当前月每次更新都重取，历史月只在缺失时补；失败保留可信旧缓存。
            if key in months and day != current:
                continue
            try:
                month = self.sources.calendar.month(day.year, day.month)
            except Exception as exc:
                if day in (previous, current):
                    errors.append(f"{key}: {exc}")
                with self._transaction(conn):
                    store.record_calendar_failure(
                        conn,
                        key,
                        source=self.sources.calendar.source_id,
                        message=str(exc),
                        updated_at=utc_stamp(now),
                    )
            else:
                with self._transaction(conn):
                    store.replace_calendar_month(
                        conn,
                        month.month,
                        month.trade_dates,
                        source=month.source,
                        updated_at=utc_stamp(now),
                    )
        months = store.calendar_months(conn)
        days = store.trade_dates(conn)
        target, source, trusted = resolve_target(now, days, months)
        ok = not errors and source == TARGET_CALENDAR
        return target, source, ok

    def _ensure_status(
        self, conn: sqlite3.Connection, target: date, now: datetime
    ) -> bool:
        snapshot_id = f"status-{uuid.uuid4().hex[:12]}"
        try:
            # 查询目标交易日当天的停牌区间，而不是「现在」的清单：周末/周一运行时
            # 也能保留目标日实际有效的连续停牌证据。
            snapshot = self.sources.status.snapshot(for_date=target)
        except Exception as exc:
            failed = models.StatusSnapshot(
                target_trade_date=target,
                source=self.sources.status.source_id,
                calendar_source=None,
                covered_markets=(),
                uncovered_markets=(),
                suspensions=(),
                ok=False,
                message=str(exc),
            )
            with self._transaction(conn):
                store.insert_snapshot(
                    conn,
                    failed,
                    snapshot_id=snapshot_id,
                    created_at=utc_stamp(now),
                )
                store.prune_snapshots(conn)
            return False
        snapshot = models.StatusSnapshot(
            target_trade_date=target,
            source=snapshot.source,
            calendar_source=snapshot.calendar_source,
            covered_markets=snapshot.covered_markets,
            uncovered_markets=snapshot.uncovered_markets,
            suspensions=snapshot.suspensions,
            ok=snapshot.ok,
            message=snapshot.message,
        )
        with self._transaction(conn):
            store.insert_snapshot(
                conn,
                snapshot,
                snapshot_id=snapshot_id,
                created_at=utc_stamp(now),
            )
            store.prune_snapshots(conn)
        return snapshot.ok

    # ------------------------------------------------------------------ 内部：判定

    def _judge(
        self,
        security_ids: list[str],
        *,
        target: date,
        trusted: bool,
        snapshot: dict[str, Any] | None,
        latest: dict[str, str],
        trade_days: list[date],
        first_dates: dict[str, str] | None = None,
        bar_days: dict[str, set[date]] | None = None,
        history: tuple[Suspension, ...] = (),
    ) -> dict[str, tuple[str, str | None]]:
        judged: dict[str, tuple[str, str | None]] = {}
        suspensions = tuple(snapshot["suspensions"]) if snapshot is not None else ()
        covered = tuple(snapshot["coveredMarkets"]) if snapshot is not None else ()
        recent = self._recent_trade_days(trade_days, target)
        for security_id in security_ids:
            latest_day = latest.get(security_id)
            first_date = (first_dates or {}).get(security_id)
            missing = self._missing_recent_from(
                security_id,
                first_date,
                recent,
                (bar_days or {}).get(security_id, set()),
                snapshot,
                history,
            )
            missing_note = (
                f"日线缺 {len(missing)} 个交易日："
                + "、".join(day.isoformat() for day in missing[:5])
                if missing
                else None
            )
            market_status = self._market_status(
                security_id, target, suspensions, covered, trusted
            )
            if latest_day is not None and latest_day >= target.isoformat():
                if missing_note is not None:
                    judged[security_id] = (STATUS_PENDING, missing_note)
                else:
                    judged[security_id] = (STATUS_UPDATED, None)
                continue
            if market_status == STATUS_SUSPENDED:
                suspension = self._covering_suspension(security_id, target, suspensions)
                expected = (
                    previous_trade_date(suspension.start_date, trade_days)
                    if suspension is not None
                    else None
                )
                if expected is not None and (
                    latest_day is None or latest_day < expected.isoformat()
                ):
                    reason = (
                        f"停牌前行情缺失：最后行情 {latest_day or '无'}，"
                        f"停牌起 {suspension.start_date}"
                    )
                    judged[security_id] = (
                        STATUS_PENDING,
                        "；".join(part for part in (reason, missing_note) if part),
                    )
                elif missing_note is not None:
                    judged[security_id] = (
                        STATUS_PENDING,
                        f"全天停牌，最后行情 {latest_day or '无'}；{missing_note}",
                    )
                else:
                    judged[security_id] = (
                        STATUS_SUSPENDED,
                        f"全天停牌，最后行情 {latest_day or '无'}",
                    )
                continue
            if market_status == "trading":
                reason = (
                    f"最新行情 {latest_day}，落后目标交易日 {target}"
                    if latest_day
                    else "暂无行情"
                )
                judged[security_id] = (
                    STATUS_PENDING,
                    "；".join(part for part in (reason, missing_note) if part),
                )
                continue
            judged[security_id] = (
                STATUS_UNCONFIRMED,
                "未补齐，状态待确认"
                if latest_day
                else "缺行情且状态无法确认（未补齐，状态待确认）",
            )
        return judged

    @staticmethod
    def _market_status(
        security_id: str,
        target: date,
        suspensions: tuple[Suspension, ...],
        covered: tuple[str, ...],
        trusted: bool,
    ) -> str:
        if not trusted:
            return STATUS_UNCONFIRMED
        if MarketService._covering_suspension(security_id, target, suspensions) is not None:
            return STATUS_SUSPENDED
        exchange = security_id.partition(".")[2]
        if exchange not in covered:
            return STATUS_UNCONFIRMED
        return "trading"

    @staticmethod
    def _covering_suspension(
        security_id: str, target: date, suspensions: tuple[Suspension, ...]
    ) -> Suspension | None:
        for suspension in suspensions:
            if suspension.security_id != security_id:
                continue
            if suspension.kind == models.SUSPENSION_CONTINUOUS and suspension.covers(target):
                return suspension
        return None

    @staticmethod
    def _suspended(
        snapshot: dict[str, Any] | None,
        security_id: str,
        day: date,
        history: tuple[Suspension, ...] = (),
    ) -> bool:
        intervals = tuple(snapshot["suspensions"]) if snapshot is not None else ()
        for suspension in (*history, *intervals):
            if suspension.security_id != security_id:
                continue
            if suspension.kind != models.SUSPENSION_CONTINUOUS:
                continue
            if suspension.covers(day):
                return True
        return False

    # ------------------------------------------------------------------ 内部：覆盖与目标

    def _update_batches(
        self, conn: sqlite3.Connection, targets: list[str], *, mode: str
    ) -> list[list[str]]:
        """全量补取先准备、先发布待归类股票，其余股票随后在同一后台轮次继续。

        分批只改变处理顺序，不改变受理时登记的更新范围。显式指定的单股和新证券
        名单保持原顺序；没有待归类目标时仍一次准备整批。
        """
        if not targets:
            return []
        if mode not in PENDING_FIRST_TRIGGERS:
            return [targets]
        pending = classification_store.pending_classification_ids(conn)
        priority = [security_id for security_id in targets if security_id in pending]
        rest = [security_id for security_id in targets if security_id not in pending]
        return [batch for batch in (priority, rest) if batch]

    def _scope(self) -> list[str]:
        with self._read() as conn:
            return store.scope_ids(conn)

    def _resolve_stored_target(self, now: datetime) -> date:
        with self._read() as conn:
            months = store.calendar_months(conn)
            days = store.trade_dates(conn)
        target, _, _ = resolve_target(now, days, months)
        return target

    def _pending_ids(
        self,
        security_ids: list[str],
        target: date,
        *,
        conn: sqlite3.Connection | None = None,
    ) -> list[str]:
        if conn is not None:
            return self._needs_update(conn, security_ids, target)
        with self._read() as read_conn:
            return self._needs_update(read_conn, security_ids, target)

    def _retry_plan(self, now: datetime) -> tuple[list[str], list[str]]:
        """逐股欠账和共享来源各自判断。仅共享来源欠账时本轮没有逐股目标。"""
        with self._read() as conn:
            scope = store.scope_ids(conn)
            trade_days = self._trade_days(conn)
            months = store.calendar_months(conn)
            target, _, calendar_available = resolve_target(now, trade_days, months)
            heads = {row["securityId"]: row for row in store.series_rows(conn)}
            window_days = self._turnover_window(trade_days, target)
            snapshot = self._snapshot(conn)
            snapshot_ok = self._snapshot(conn, only_ok=True)
            retry_sources = self._unfinished_shared_sources(now, target, months, snapshot) if scope else []
            if self._catalog_due(conn, target):
                retry_sources.append("securities")
            history = tuple(store.suspension_history(conn))
            judged = self._stored_judgments(
                conn, scope, target, trade_days, heads, snapshot_ok, calendar_available, history
            )
            turnover_ids = self._turnover_pending(
                scope, heads, window_days, snapshot_ok, history, conn=conn
            )
            failed = store.unresolved_failures(conn)
        return self._retry_stock_ids(judged, heads, turnover_ids, failed), retry_sources

    def _stored_judgments(self, conn, scope, target, trade_days, heads, snapshot, calendar_available, history):
        recent = self._recent_trade_days(trade_days, target)
        return self._judge(
            scope,
            target=target,
            trusted=calendar_available and snapshot is not None and snapshot["targetTradeDate"] == target.isoformat(),
            snapshot=snapshot,
            latest={key: head["latestDate"] for key, head in heads.items()},
            trade_days=trade_days,
            first_dates={key: head["firstDate"] for key, head in heads.items()},
            bar_days=store.bar_dates_between(conn, recent[0], target) if recent else {},
            history=history,
        )

    @staticmethod
    def _retry_stock_ids(
        judged: dict[str, tuple[str, str | None]], heads: dict[str, dict[str, Any]],
        turnover: list[str], failed: dict[str, str],
    ) -> list[str]:
        # 停牌前覆盖完整可视为完成。未知停复牌本身只触发共享数据检查。
        quotes = (key for key, (state, _) in judged.items() if state == STATUS_PENDING)
        turnover_targets = (key for key in turnover if key in heads or judged[key][0] != STATUS_UNCONFIRMED)
        return list(dict.fromkeys([
            *quotes, *turnover_targets, *(key for key in failed if key in judged),
        ]))

    @staticmethod
    def _unfinished_shared_sources(
        now: datetime,
        target: date,
        months: set[str],
        snapshot: dict[str, Any] | None,
    ) -> list[str]:
        current_month = now.astimezone(BEIJING).date().replace(day=1)
        expected = {current_month.strftime("%Y-%m"), (current_month - timedelta(days=1)).strftime("%Y-%m")}
        unfinished = []
        if not expected.issubset(months):
            unfinished.append("calendar")
        if snapshot is None or not snapshot["ok"] or snapshot["targetTradeDate"] != target.isoformat():
            unfinished.append("marketStatus")
        return unfinished

    def _needs_update(
        self, conn: sqlite3.Connection, security_ids: list[str], target: date
    ) -> list[str]:
        heads = {row["securityId"]: row for row in store.series_rows(conn)}
        trade_days = self._trade_days(conn)
        recent = self._recent_trade_days(trade_days, target)
        snapshot = self._snapshot(conn)
        history = tuple(store.suspension_history(conn))
        bar_days = (
            store.bar_dates_between(conn, recent[0], target) if recent else {}
        )
        result: list[str] = []
        for security_id in security_ids:
            head = heads.get(security_id)
            if (
                head is None
                or head["latestDate"] < target.isoformat()
                or head["checkedThrough"] < target.isoformat()
            ):
                result.append(security_id)
                continue
            if self._missing_recent_from(
                security_id,
                head["firstDate"],
                recent,
                bar_days.get(security_id, set()),
                snapshot,
                history,
            ):
                result.append(security_id)
        return result

    @staticmethod
    def _recent_trade_days(trade_days: list[date], target: date) -> list[date]:
        past = [day for day in trade_days if day <= target]
        return past[-models.RECENT_TRADE_DAYS :]

    def _missing_recent(
        self,
        conn: sqlite3.Connection,
        security_id: str,
        head: dict[str, Any] | None,
        target: date,
        trade_days: list[date],
        snapshot: dict[str, Any] | None,
        history: tuple[Suspension, ...],
    ) -> list[date]:
        if head is None:
            return []
        recent = self._recent_trade_days(trade_days, target)
        expected = self._expected_days(
            security_id, head["firstDate"], recent, snapshot, history
        )
        if not expected:
            return []
        saved = store.bar_dates(
            conn, security_id, start=expected[0], end=expected[-1]
        )
        return [day for day in expected if day not in saved]

    def _missing_recent_from(
        self,
        security_id: str,
        first_date: str | None,
        recent: list[date],
        saved: set[date],
        snapshot: dict[str, Any] | None,
        history: tuple[Suspension, ...],
    ) -> list[date]:
        expected = self._expected_days(
            security_id, first_date, recent, snapshot, history
        )
        return [day for day in expected if day not in saved]

    def _expected_days(
        self,
        security_id: str,
        first_date: str | None,
        recent: list[date],
        snapshot: dict[str, Any] | None,
        history: tuple[Suspension, ...],
    ) -> list[date]:
        if first_date is None or not recent:
            return []
        first = date.fromisoformat(first_date)
        return [
            day
            for day in recent
            if day >= first and not self._suspended(snapshot, security_id, day, history)
        ]

    def _turnover_window(self, trade_days: list[date], target: date) -> list[date]:
        past = [day for day in trade_days if day <= target]
        return past[-models.TURNOVER_WINDOW_DAYS :]

    def _required_turnover_days(
        self,
        security_id: str,
        head: dict[str, Any],
        window_days: list[date],
        snapshot: dict[str, Any] | None,
        history: tuple[Suspension, ...],
    ) -> list[date]:
        return self._expected_days(
            security_id, head["firstDate"], window_days, snapshot, history
        )

    @staticmethod
    def _missing_turnover(required: list[date], saved: set[date]) -> list[date]:
        return [day for day in required if day not in saved]

    def _turnover_pending(
        self,
        security_ids: list[str],
        heads: dict[str, dict[str, Any]],
        window_days: list[date],
        snapshot: dict[str, Any] | None,
        history: tuple[Suspension, ...] = (),
        *,
        conn: sqlite3.Connection | None = None,
    ) -> list[str]:
        if not security_ids or not window_days:
            return []
        if conn is not None:
            saved = store.turnover_dates(conn, security_ids, window_days)
        else:
            with self._read() as read_conn:
                saved = store.turnover_dates(read_conn, security_ids, window_days)
        pending = []
        for security_id in security_ids:
            head = heads.get(security_id)
            if head is None:
                pending.append(security_id)
                continue
            required = self._required_turnover_days(
                security_id, head, window_days, snapshot, history
            )
            if self._missing_turnover(required, saved.get(security_id, set())):
                pending.append(security_id)
        return pending

    @staticmethod
    def _calendar_floor(
        trade_days: list[date], months: set[str], end: date
    ) -> date | None:
        """已缓存完整月份里、不晚于结束日的最早月份第一天；用于默认统计范围。"""
        covered = sorted(
            key for key in months if key <= end.strftime("%Y-%m")
        )
        if not covered:
            return None
        year, month = (int(part) for part in covered[0].split("-"))
        return date(year, month, 1)

    @staticmethod
    def _calendar_covers(months: set[str], start: date, end: date) -> bool:
        cursor = start.replace(day=1)
        while cursor <= end:
            if cursor.strftime("%Y-%m") not in months:
                return False
            cursor = (cursor.replace(day=28) + timedelta(days=4)).replace(day=1)
        return True

    def _trade_days(self, conn: sqlite3.Connection) -> list[date]:
        return store.trade_dates(conn)

    def _snapshot(
        self, conn: sqlite3.Connection, *, only_ok: bool = False
    ) -> dict[str, Any] | None:
        return store.latest_snapshot(conn, only_ok=only_ok)

    def _trusted(self, conn: sqlite3.Connection, target: date) -> bool:
        months = store.calendar_months(conn)
        snapshot = store.latest_snapshot(conn, only_ok=True)
        return (
            target.strftime("%Y-%m") in months
            and snapshot is not None
            and snapshot["targetTradeDate"] == target.isoformat()
        )

    # ------------------------------------------------------------------ 内部：状态文案

    def _status_items(
        self,
        *,
        scope: list[str],
        catalog_item: dict[str, Any],
        calendar_available: bool,
        calendar_rows: list[dict[str, Any]],
        target: date,
        target_source: str,
        snapshot: dict[str, Any] | None,
        trusted: bool,
        stocks: list[dict[str, Any]],
        pending: list[dict[str, Any]],
        turnover_window: list[date],
        turnover_pending: list[str],
        last_run: dict[str, Any] | None,
    ) -> list[dict[str, Any]]:
        items = [catalog_item]
        months = [row["month"] for row in calendar_rows if row["status"] == "ok"]
        if calendar_available:
            calendar_state = "ok"
            calendar_message = (
                f"目标交易日 {target}（{ '交易日历' if target_source == TARGET_CALENDAR else '工作日回落' }）；"
                f"已缓存完整月份：{'、'.join(months) or '无'}"
            )
        else:
            calendar_state = "unknown" if months else "failed"
            calendar_message = (
                f"最近月份未完整缓存，目标交易日按工作日回落为 {target}；"
                f"已缓存完整月份：{'、'.join(months) or '无'}"
            )
        items.append(
            {
                "key": "calendar",
                "label": "交易日历",
                "state": calendar_state,
                "message": calendar_message,
            }
        )
        if snapshot is None:
            status_state, status_message = "unknown", "尚无股票状态快照"
        elif not snapshot["ok"]:
            status_state = "failed"
            status_message = snapshot.get("message") or "状态获取失败，保留上次快照"
        elif trusted:
            status_state = "ok"
            covered = "、".join(snapshot["coveredMarkets"]) or "无"
            status_message = f"{snapshot['targetTradeDate']} 已更新（覆盖 {covered}）"
            if snapshot["uncoveredMarkets"]:
                status_message += f"，{'、'.join(snapshot['uncoveredMarkets'])} 状态未知"
        else:
            status_state = "unknown"
            status_message = snapshot.get("message") or "状态快照尚未覆盖目标交易日，缺失行情记状态待确认"
        items.append(
            {"key": "marketStatus", "label": "股票状态", "state": status_state, "message": status_message}
        )
        if not stocks:
            quotes_state, quotes_message = "ok", "更新范围内暂无股票"
        elif not pending:
            quotes_state, quotes_message = "ok", "日线已覆盖最近已收盘交易日"
        elif len(pending) == len(stocks):
            quotes_state, quotes_message = "failed", f"{len(pending)} 只股票尚未补齐"
        else:
            quotes_state, quotes_message = "partial", f"仍有 {len(pending)} 只股票待更新"
        if last_run is not None and last_run["status"] == RUN_RUNNING:
            quotes_state, quotes_message = "running", "更新进行中"
        items.append({"key": "quotes", "label": "日线", "state": quotes_state, "message": quotes_message})
        if not turnover_window:
            turnover_state, turnover_message = "unknown", "缺少交易日历，无法判断换手率窗口"
        elif not turnover_pending:
            turnover_state, turnover_message = "ok", "最近20个交易日的真实换手率已覆盖"
        else:
            turnover_state = "partial"
            turnover_message = f"最近20个交易日窗口内仍有 {len(turnover_pending)} 只待补齐，保留已有资料"
        items.append(
            {"key": "turnover", "label": "日换手率", "state": turnover_state, "message": turnover_message}
        )
        return items

    @staticmethod
    def _auto_reason(
        slot: int | None, pending: int, turnover_pending: int, retry_sources: list[str],
    ) -> str:
        if slot is None:
            return "当前不在自动补取时段"
        if not pending and not turnover_pending and not retry_sources:
            return "当前没有未补齐的行情"
        reason = f"下次自动补取时点可用；待补齐 {pending} 只，换手率待补齐 {turnover_pending} 只"
        if retry_sources:
            reason += f"，共享来源待补齐 {len(retry_sources)} 项"
        return reason

    @staticmethod
    def _status_next_step(
        pending: list[dict[str, Any]], turnover_pending: list[str], retry_sources: list[str],
    ) -> str:
        if pending:
            return "在数据中心发起更新，或在个股详情更新当前证券；失败项可单独重试。"
        if retry_sources:
            return "可在数据中心补齐缺失的共享数据。"
        if turnover_pending:
            return "日线已覆盖；可在数据中心重试未完成的真实换手率。"
        return "行情已覆盖最近已收盘交易日；可查看个股图表或区间统计。"

    # ------------------------------------------------------------------ 内部：工具

    def _connect(self) -> sqlite3.Connection:
        return self._storage.connect_worker()

    def _check_cancelled(self, event: threading.Event) -> None:
        if event.is_set() or self._shutdown.is_set():
            raise UpdateCancelled()

    @contextmanager
    def _read(self) -> Iterator[sqlite3.Connection]:
        """一次读取一条独立连接和快照：不与请求线程或调度线程共用事务状态。"""
        conn = self._connect()
        try:
            conn.execute("BEGIN")
            yield conn
            conn.execute("COMMIT")
        except BaseException:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()

    @contextmanager
    def _write(self) -> Iterator[sqlite3.Connection]:
        """一次短写入一条独立连接；退出时提交，异常整体回滚。"""
        conn = self._connect()
        try:
            with self._transaction(conn):
                yield conn
        finally:
            conn.close()

    @contextmanager
    def _transaction(self, conn: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
        conn.execute("BEGIN IMMEDIATE")
        try:
            yield conn
            conn.execute("COMMIT")
        except BaseException:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise

    def _update_run(self, conn: sqlite3.Connection, run_id: str, **fields: Any) -> None:
        with self._transaction(conn):
            store.update_run(conn, run_id, **fields)

    def _finish_run(
        self,
        conn: sqlite3.Connection,
        run_id: str,
        *,
        status: str,
        message: str,
        elapsed_ms: int,
    ) -> None:
        with self._transaction(conn):
            run = store.run_row(conn, run_id)
            if run is not None and run["cancelRequested"] and status != RUN_CANCELLED:
                status = RUN_CANCELLED
                message = "已取消，已保存的数据保留。"
            store.update_run(
                conn, run_id, status=status, phase="finish", message=message,
                finished_at=utc_stamp(self._clock()), elapsed_ms=elapsed_ms, current_security=None,
            )

    @staticmethod
    def _require_security_id(raw: object) -> str:
        text = str(raw or "").strip()
        if not text or "." not in text:
            raise DomainError(protocol.ERR_INVALID_INPUT, "securityId 必须是 `代码.交易所`")
        code, _, exchange = text.partition(".")
        if not code or exchange not in ("SH", "SZ", "BJ"):
            raise DomainError(protocol.ERR_INVALID_INPUT, "securityId 的交易所必须是 SH / SZ / BJ")
        return text

    @staticmethod
    def _integer(raw: object, fallback: int, minimum: int, maximum: int) -> int:
        if raw is None:
            return fallback
        if isinstance(raw, bool) or not isinstance(raw, int):
            raise DomainError(protocol.ERR_INVALID_INPUT, "分页参数必须是整数")
        if raw < minimum or raw > maximum:
            raise DomainError(protocol.ERR_INVALID_INPUT, f"分页参数必须在 {minimum}..{maximum} 之间")
        return raw

    @staticmethod
    def _optional_date(raw: object, name: str) -> date | None:
        if raw is None or raw == "":
            return None
        try:
            return date.fromisoformat(str(raw))
        except ValueError as exc:
            raise DomainError(protocol.ERR_INVALID_INPUT, f"{name} 必须是 YYYY-MM-DD") from exc


class MarketScheduler:
    """进程内轻量调度：每分钟判断一次自动时点，不引入常驻系统服务。"""

    def __init__(
        self, service: MarketService, clock, *, interval: float = 60.0, join_timeout: float = 3.0
    ) -> None:
        self._service = service
        self._clock = clock
        self._interval = interval
        self._join_timeout = join_timeout
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if self._thread is not None:
            return
        self._stop.clear()

        def loop() -> None:
            while not self._stop.is_set():
                self._service.auto_tick()
                if self._stop.wait(self._interval):
                    break

        self._thread = threading.Thread(target=loop, name="dailyscreen-market-scheduler", daemon=True)
        self._thread.start()

    def request_stop(self) -> None:
        self._stop.set()

    def stop(self) -> bool:
        """停止调度；返回线程是否真的退出。

        不能在 join 超时后清掉 `_thread`：调度线程可能正在 `auto_tick()` 里写库，
        丢掉引用会让 `MarketService.close()` 误以为行情后台都已停止并释放目录锁。
        """
        self.request_stop()
        thread = self._thread
        if thread is not None:
            thread.join(timeout=self._join_timeout)
            if thread.is_alive():
                return False
            self._thread = None
        return True

    def is_alive(self) -> bool:
        thread = self._thread
        return thread is not None and thread.is_alive()

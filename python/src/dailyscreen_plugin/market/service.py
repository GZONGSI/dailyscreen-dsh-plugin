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
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import date, datetime, timedelta
from typing import Any

from .. import protocol
from ..domain import DomainError
from ..securities import SecurityCatalog
from ..storage import Storage
from ..timekit import BEIJING, utc_stamp
from . import models, store
from .adjust import build_qfq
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
from .series import aggregate, window
from .statistics import compute_statistics

COMMAND_REFRESH = "market.refresh"
COMMAND_CANCEL = "market.cancel"

READ_STATUS = "market.status"
READ_SERIES = "market.series"
READ_STATISTICS = "market.statistics"
READ_UPDATE = "market.update"

RUN_RUNNING = "running"
RUN_SUCCESS = "success"
RUN_PARTIAL = "partial"
RUN_FAILED = "failed"
RUN_CANCELLED = "cancelled"

ITEM_OK = "ok"
ITEM_FAILED = "failed"
ITEM_NO_DATA = "no_data"

AUTO_WINDOW_LABEL = "16:30–22:30 每小时补取，22:30 最后一轮；白天启动补更"


def _sid_parts(security_id: str) -> tuple[str, str]:
    code, _, exchange = security_id.partition(".")
    return code, exchange


def _state_label(state: str) -> str:
    return {
        STATUS_UPDATED: "已更新",
        STATUS_SUSPENDED: "全天停牌",
        STATUS_PENDING: "待补齐",
        STATUS_UNCONFIRMED: "状态待确认",
    }.get(state, state)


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
    ) -> None:
        self._storage = storage
        self._catalog = catalog
        self._clock = clock
        self.data_dir = data_dir
        self.sources = sources
        self.history_start = history_start
        self.auto_enabled = auto_enabled
        self._auto_interval = auto_interval
        self._run_inline = run_inline
        self._start_lock = threading.Lock()
        self._cancel_events: dict[str, threading.Event] = {}
        self._pending_lock = threading.Lock()
        self._pending_new: list[str] = []
        self._thread: threading.Thread | None = None
        self._shutdown = threading.Event()
        self._scheduler: MarketScheduler | None = None
        self._startup_done = False
        with self._storage.transaction() as conn:
            store.fail_stale_runs(conn, finished_at=utc_stamp(self._clock()))

    # ------------------------------------------------------------------ 生命周期

    def start(self) -> None:
        if self.auto_enabled and self._scheduler is None:
            self._scheduler = MarketScheduler(self, self._clock, interval=self._auto_interval)
            self._scheduler.start()

    def close(self) -> None:
        self._shutdown.set()
        for event in self._cancel_events.values():
            event.set()
        scheduler = self._scheduler
        self._scheduler = None
        if scheduler is not None:
            scheduler.stop()
        thread = self._thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=3.0)

    # ------------------------------------------------------------------ 读取

    def read_status(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        now = self._clock()
        with self._storage.transaction(read_only=True) as conn:
            scope = store.scope_ids(conn)
            latest = store.latest_dates(conn, scope)
            heads = {row["securityId"]: row for row in store.series_rows(conn)}
            months = store.calendar_months(conn)
            calendar_rows = store.calendar_month_rows(conn)
            trade_days = store.trade_dates(conn)
            snapshot = store.latest_snapshot(conn, only_ok=False)
            snapshot_ok = store.latest_snapshot(conn, only_ok=True)
            history = store.recent_runs(conn, 10)
            rounds = store.auto_rounds(conn, now.astimezone(BEIJING).date().isoformat())
            last_run = history[0] if history else None
            failure_map: dict[str, str] = {}
            if last_run is not None and last_run["status"] != RUN_RUNNING:
                failure_map = {
                    item["securityId"]: item["message"] or "更新失败"
                    for item in store.run_items(conn, last_run["runId"])
                    if item["status"] == ITEM_FAILED
                }
            turnover_latest = store.turnover_latest(conn, scope)
            suspension_history = store.suspension_history(conn)
        target, target_source, calendar_available = resolve_target(now, trade_days, months)
        trusted = (
            calendar_available
            and snapshot_ok is not None
            and snapshot_ok["targetTradeDate"] == target.isoformat()
        )
        names = self._catalog.names_for(scope)
        judged = self._judge(
            scope,
            target=target,
            trusted=trusted,
            snapshot=snapshot_ok,
            latest=latest,
            trade_days=trade_days,
        )
        stocks = []
        for security_id in scope:
            code, exchange = _sid_parts(security_id)
            state, reason = judged[security_id]
            head = heads.get(security_id)
            stocks.append(
                {
                    "securityId": security_id,
                    "code": code,
                    "exchange": exchange,
                    "name": names.get(security_id, ""),
                    "state": state,
                    "latestDate": latest.get(security_id),
                    "reason": reason,
                    "source": None if head is None else head["source"],
                    "lastError": failure_map.get(security_id),
                }
            )
        pending = [stock for stock in stocks if stock["state"] in (STATUS_PENDING, STATUS_UNCONFIRMED)]
        turnover_window = self._turnover_window(trade_days, target)
        turnover_pending = self._turnover_pending(
            scope, heads, turnover_window, snapshot_ok, suspension_history
        )
        items = self._status_items(
            scope=scope,
            catalog_count=len(self._catalog),
            catalog_source=self._catalog.source,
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
        slot = automatic_slot(now, startup=not self._startup_done)
        return {
            "targetTradeDate": target.isoformat(),
            "targetSource": target_source,
            "calendarAvailable": calendar_available,
            "adjust": models.ADJUST_QFQ,
            "adjustLabel": models.ADJUST_LABEL,
            "scopeCount": len(scope),
            "scopeLabel": "全部已导入与观察中的证券",
            "stocks": stocks,
            "pendingCount": len(pending),
            "items": items,
            "lastRun": last_run,
            "history": history,
            "auto": {
                "enabled": self.auto_enabled,
                "window": AUTO_WINDOW_LABEL,
                "slot": slot,
                "startupPending": not self._startup_done,
                "rounds": rounds,
                "completable": bool(scope),
                "reason": self._auto_reason(slot, len(pending), len(turnover_pending)),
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
            "nextStep": self._status_next_step(pending, turnover_pending),
        }

    def read_series(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        data = payload or {}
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
        now = self._clock()
        with self._storage.transaction(read_only=True) as conn:
            head = store.series_head(conn, security_id)
            trade_days = store.trade_dates(conn)
            months = store.calendar_months(conn)
            if head is None:
                raw: list[Bar] = []
                turnover_points = []
            else:
                end = before - timedelta(days=1) if before is not None else None
                raw = store.raw_bars(conn, security_id, start=start, end=end)
                factors = store.factors(conn, security_id)
                turnover_points = store.turnover(conn, security_id)
        target, target_source, calendar_available = resolve_target(now, trade_days, months)
        if head is None:
            return {
                "securityId": security_id,
                "available": False,
                "reason": "行情暂未取得；导入、候选归类与笔记不受影响。",
                "adjust": models.ADJUST_QFQ,
                "adjustLabel": models.ADJUST_LABEL,
                "period": period,
                "bars": [],
                "earlierAvailable": False,
                "targetTradeDate": target.isoformat(),
                "targetSource": target_source,
                "calendarAvailable": calendar_available,
            }
        try:
            adjusted = build_qfq(
                raw, factors, anchor_date=date.fromisoformat(head["latestDate"])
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
        turnover_by_day = {point.trade_date: point.pct for point in turnover_points}
        next_before = self._next_before(shown, period) if shown else None
        return {
            "securityId": security_id,
            "available": bool(shown),
            "reason": None if shown else "所选范围内没有已保存的行情。",
            "adjust": models.ADJUST_QFQ,
            "adjustLabel": models.ADJUST_LABEL,
            "period": period,
            "source": head["source"],
            "seriesVersion": head["seriesVersion"],
            "firstDate": head["firstDate"],
            "latestDate": head["latestDate"],
            "targetTradeDate": target.isoformat(),
            "targetSource": target_source,
            "calendarAvailable": calendar_available,
            "upToDate": head["latestDate"] >= target.isoformat(),
            "bars": [
                {
                    **item.as_dict(),
                    "turnoverPct": (
                        turnover_by_day.get(item.trade_date) if period == "day" else None
                    ),
                }
                for item in shown
            ],
            "total": len(merged),
            "earlierAvailable": earlier,
            "nextBefore": next_before,
            "nextStep": (
                "单股更新可补齐最新交易日；失败时保留已保存的行情。"
                if head["latestDate"] < target.isoformat()
                else "可继续选择更早区间或查看区间统计。"
            ),
        }

    @staticmethod
    def _next_before(shown: list[Bar], period: str) -> str:
        """「看更早」游标：周/月按完整周期起点，避免页边界拼出残缺 K 线。"""
        first = shown[0].trade_date
        if period == "week":
            return (first - timedelta(days=first.weekday())).isoformat()
        if period == "month":
            return first.replace(day=1).isoformat()
        return (first - timedelta(days=1)).isoformat()

    def read_statistics(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        data = payload or {}
        security_id = self._require_security_id(data.get("securityId"))
        requested_start = self._optional_date(data.get("start"), "start")
        requested_end = self._optional_date(data.get("end"), "end")
        if requested_start is not None and requested_end is not None:
            if requested_start > requested_end:
                raise DomainError(protocol.ERR_INVALID_INPUT, "统计起始日不能晚于结束日")
            if (requested_end - requested_start).days > models.MAX_STAT_RANGE_DAYS:
                raise DomainError(
                    protocol.ERR_INVALID_INPUT,
                    f"统计范围不得超过 {models.MAX_STAT_RANGE_DAYS} 天",
                )
        with self._storage.transaction(read_only=True) as conn:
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
        if head is None:
            return {
                "securityId": security_id,
                "code": code,
                "exchange": exchange,
                "name": name,
                "adjust": models.ADJUST_QFQ,
                "adjustLabel": models.ADJUST_LABEL,
                "source": None,
                "seriesVersion": None,
                "requestedStart": requested_start.isoformat() if requested_start else None,
                "requestedEnd": requested_end.isoformat() if requested_end else None,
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
            }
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
        calendar_covered = self._calendar_covers(months, start, end)
        coverage = result["coverage"]
        if isinstance(coverage, dict):
            coverage["calendarCovered"] = calendar_covered
            coverage["calendarFrom"] = (
                trade_days[0].isoformat() if trade_days else None
            )
            coverage["calendarTo"] = trade_days[-1].isoformat() if trade_days else None
        if not calendar_covered:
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
        return {
            "securityId": security_id,
            "code": code,
            "exchange": exchange,
            "name": name,
            "adjust": models.ADJUST_QFQ,
            "adjustLabel": models.ADJUST_LABEL,
            "source": head["source"],
            "seriesVersion": head["seriesVersion"],
            "targetTradeDate": target.isoformat(),
            "upToDate": head["latestDate"] >= target.isoformat(),
            **result,
            "nextStep": "换一个日期范围可重新统计；统计只读取已保存行情，不触发更新。",
        }

    def read_update(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        data = payload or {}
        with self._storage.transaction(read_only=True) as conn:
            run_id = str(data.get("runId") or "")
            run = store.run_row(conn, run_id) if run_id else None
            active = store.active_run(conn)
            if run is None:
                run = active or (store.recent_runs(conn, 1) or [None])[0]
            items = store.run_items(conn, run["runId"]) if run is not None else []
            history = store.recent_runs(conn, 10)
        return {
            "run": run,
            "items": items,
            "active": active is not None,
            "history": history,
            "nextStep": (
                "更新进行中；可继续浏览与编辑，取消只结束尚未开始的采集。"
                if active is not None
                else "可在数据中心发起更新，或在个股详情更新当前证券。"
            ),
        }

    # ------------------------------------------------------------------ 命令

    def refresh(self, payload: dict[str, Any] | None, *, now: datetime) -> dict[str, Any]:
        data = payload or {}
        mode = str(data.get("mode") or "manual")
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
            scope = set(self._scope())
            security_ids = []
            for raw in raw_ids:
                security_id = self._require_security_id(raw)
                if security_id not in scope:
                    raise DomainError(
                        protocol.ERR_STATE_CONFLICT,
                        f"{security_id} 不在已导入范围内；不能为新证券触发补取",
                    )
                if security_id not in security_ids:
                    security_ids.append(security_id)
        elif mode == "retry":
            security_ids = self._retry_ids(now)
            if not security_ids:
                return {
                    "status": "up-to-date",
                    "reason": "没有失败或未完成的行情项。",
                    "run": None,
                    "nextStep": "行情已补齐；可在数据中心查看覆盖。",
                }
        else:
            security_ids = self._scope()
        if mode == "new" and not security_ids:
            return {
                "status": "up-to-date",
                "reason": "本次没有新发布的证券。",
                "run": None,
                "nextStep": "无需补取；可在数据中心查看覆盖。",
            }
        with self._start_lock:
            with self._storage.transaction() as conn:
                active = store.active_run(conn)
                if active is not None:
                    if mode == "new":
                        self._queue_new(security_ids)
                    return {
                        "runId": active["runId"],
                        "status": "already-running",
                        "run": active,
                        "nextStep": (
                            "已有更新在进行；新证券已排队，当前轮结束后会补取。"
                            if mode == "new"
                            else "已有更新在进行；完成后读取真实结果，不重复启动相同更新。"
                        ),
                    }
            estimated_target = self._resolve_stored_target(now)
            slot: int | None = None
            if mode == "auto":
                slot = automatic_slot(now, startup=not self._startup_done)
                if slot is None:
                    return {
                        "status": "not-due",
                        "reason": "当前不在自动补取时段；可手动更新。",
                        "run": None,
                        "nextStep": "16:30–22:30 每小时自动补取；截止后仍可手动更新。",
                    }
                if not security_ids:
                    return {
                        "status": "up-to-date",
                        "reason": "还没有已导入或观察中的证券，无需自动补取。",
                        "run": None,
                        "nextStep": "先在导入工作区发布候选，再更新行情。",
                    }
                pending_ids = self._pending_ids(security_ids, estimated_target)
                if not pending_ids and self._steps_current(now, estimated_target):
                    with self._storage.transaction(read_only=True) as conn:
                        heads = {row["securityId"]: row for row in store.series_rows(conn)}
                        window_days = self._turnover_window(
                            self._trade_days(conn), estimated_target
                        )
                        snapshot = self._snapshot(conn)
                    turnover_pending = self._turnover_pending(
                        security_ids, heads, window_days, snapshot, store.suspension_history(conn) if conn is not None else ()
                    )
                    if not turnover_pending:
                        return {
                            "status": "up-to-date",
                            "reason": "本轮需要的行情、换手率、交易日历与状态快照都已是最新。",
                            "run": None,
                            "nextStep": "无需补取；可在数据中心查看覆盖。",
                        }
            run_id = f"market-{uuid.uuid4().hex[:12]}"
            started_at = utc_stamp(now)
            with self._storage.transaction() as conn:
                active = store.active_run(conn)
                if active is not None:
                    if mode == "new":
                        self._queue_new(security_ids)
                    return {
                        "runId": active["runId"],
                        "status": "already-running",
                        "run": active,
                        "nextStep": "已有更新在进行；完成后读取真实结果。",
                    }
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
                    return {
                        "status": "not-due",
                        "reason": "本时点的自动补取已经执行过。",
                        "run": None,
                        "nextStep": "可手动更新，或等待下一个整点。",
                    }
                store.insert_run(
                    conn,
                    {
                        "runId": run_id,
                        "trigger": mode,
                        "scope": mode,
                        "status": RUN_RUNNING,
                        "phase": "prepare",
                        "targetDate": estimated_target.isoformat(),
                        "total": 0,
                        "startedAt": started_at,
                        "message": "已登记更新；正在读取交易日历与状态。",
                    },
                )
            context = {
                "run_id": run_id,
                "mode": mode,
                "security_ids": security_ids,
                "force": mode == "single",
                "now": now,
            }
            if self._run_inline:
                self._execute(**context)
            else:
                thread = threading.Thread(
                    target=self._execute,
                    kwargs=context,
                    name=f"dailyscreen-market-{run_id}",
                    daemon=True,
                )
                self._thread = thread
                thread.start()
            with self._storage.transaction(read_only=True) as conn:
                run = store.run_row(conn, run_id)
            return {
                "runId": run_id,
                "status": "started",
                "run": run,
                "slot": slot,
                "nextStep": (
                    "已开始更新；界面、取消和普通会话仍可响应，完成后按实际覆盖读取结果。"
                    if not self._run_inline
                    else "更新已结束；请读取数据中心结果与逐股明细。"
                ),
            }

    def cancel(self, payload: dict[str, Any] | None, *, now: datetime) -> dict[str, Any]:
        data = payload or {}
        run_id = str(data.get("runId") or "")
        with self._storage.transaction() as conn:
            run = store.run_row(conn, run_id) if run_id else store.active_run(conn)
            if run is None:
                raise DomainError(protocol.ERR_NOT_FOUND, "没有可取消的行情更新")
            if run["status"] != RUN_RUNNING:
                return {
                    "runId": run["runId"],
                    "status": "not-running",
                    "run": run,
                    "nextStep": "该轮已经结束；按实际结果查看覆盖与失败原因。",
                }
            store.update_run(
                conn,
                run["runId"],
                cancel_requested=1,
                message="正在取消：已保存的结果保留，尚未开始的采集不再请求。",
            )
            run = store.run_row(conn, run["runId"])
        event = self._cancel_events.get(run["runId"]) if run is not None else None
        if event is not None:
            event.set()
        return {
            "runId": run["runId"] if run else run_id,
            "status": "cancelling",
            "run": run,
            "nextStep": "等待当前请求返回后按真实已完成结果收尾；可继续浏览其他页面。",
        }

    def auto_tick(self) -> dict[str, Any] | None:
        """调度线程调用：到时点且确有未完成内容时启动一轮，否则什么也不做。"""
        if self._shutdown.is_set():
            return None
        now = self._clock()
        try:
            result = self.refresh({"mode": "auto"}, now=now)
        except Exception:  # 调度失败不应杀死线程，下一分钟再判断
            return None
        self._startup_done = True
        return result

    # ------------------------------------------------------------------ 更新执行

    def _execute(
        self,
        *,
        run_id: str,
        mode: str,
        security_ids: list[str],
        force: bool,
        now: datetime,
    ) -> None:
        event = threading.Event()
        self._cancel_events[run_id] = event
        started_perf = time.perf_counter()
        conn = self._connect()
        calendar_ok = True
        status_ok = True
        turnover_errors: list[str] = []
        processed: list[str] = []
        failed = 0
        no_data = 0
        try:
            target, target_source, calendar_ok = self._ensure_calendar(conn, now)
            self._update_run(conn, run_id, target_date=target.isoformat(), phase="status")
            status_ok = self._ensure_status(conn, target, now)
            if mode == "single":
                requested = security_ids
            elif mode in ("auto", "retry", "new"):
                requested = security_ids
            else:
                requested = store.scope_ids(conn)
            if force:
                targets = requested
            else:
                targets = self._needs_update(conn, requested, target)
                # 日线已是最新、但真实换手率窗口仍缺日的股票也要进入同一轮。
                heads = {row["securityId"]: row for row in store.series_rows(conn)}
                window_days = self._turnover_window(self._trade_days(conn), target)
                snapshot = self._snapshot(conn)
                turnover_pending = set(
                    self._turnover_pending(
                        requested,
                        heads,
                        window_days,
                        snapshot,
                        tuple(store.suspension_history(conn)),
                        conn=conn,
                    )
                )
                targets.extend(
                    security_id
                    for security_id in turnover_pending
                    if security_id not in targets and security_id in heads
                )
            skipped = len(requested) - len(targets)
            self._update_run(
                conn,
                run_id,
                total=len(targets),
                skipped=max(skipped, 0),
                phase="quotes",
            )
            prepare_error: str | None = None
            if targets:
                self._update_run(
                    conn,
                    run_id,
                    message="正在下载或校验完整日包；期间界面、取消与普通会话仍可响应。",
                )
                try:
                    self.sources.daily.prepare(target)
                except Exception as exc:
                    prepare_error = f"完整日包准备失败，使用已校验缓存：{exc}"
                self._update_run(conn, run_id, message="日包已准备，开始逐股读取行情。")
            for index, security_id in enumerate(targets):
                if event.is_set() or self._shutdown.is_set():
                    break
                self._update_run(conn, run_id, current_security=security_id)
                item = self._update_one(
                    conn, security_id, target, force=force, prepare_error=prepare_error
                )
                processed.append(security_id)
                if item["status"] == ITEM_FAILED:
                    failed += 1
                elif item["status"] == ITEM_NO_DATA:
                    no_data += 1
                with self._transaction(conn):
                    store.insert_run_item(conn, run_id, index, item)
                    store.update_run(
                        conn,
                        run_id,
                        done=len(processed),
                        failed=failed,
                        current_security=None,
                    )
            if processed and not event.is_set():
                self._update_run(conn, run_id, phase="turnover")
                trade_days = self._trade_days(conn)
                snapshot = self._snapshot(conn)
                history = tuple(store.suspension_history(conn))
                for security_id in processed:
                    if event.is_set() or self._shutdown.is_set():
                        break
                    try:
                        self._update_turnover(
                            conn, security_id, target, trade_days, snapshot, history
                        )
                    except Exception as exc:
                        turnover_errors.append(f"{security_id}: {exc}")
            self._update_run(conn, run_id, phase="finish")
            judged = self._judge(
                processed,
                target=target,
                trusted=self._trusted(conn, target),
                snapshot=self._snapshot(conn, only_ok=True),
                latest=store.latest_dates(conn, processed) if processed else {},
                trade_days=self._trade_days(conn),
            ) if processed else {}
            pending = sum(
                1 for state, _ in judged.values() if state in (STATUS_PENDING, STATUS_UNCONFIRMED)
            )
            turnover_pending = 0
            if processed:
                heads = {row["securityId"]: row for row in store.series_rows(conn)}
                turnover_pending = len(
                    self._turnover_pending(
                        processed,
                        heads,
                        self._turnover_window(self._trade_days(conn), target),
                        self._snapshot(conn),
                        tuple(store.suspension_history(conn)),
                        conn=conn,
                    )
                )
            if event.is_set() or self._shutdown.is_set():
                status = RUN_CANCELLED
            elif not processed:
                status = RUN_SUCCESS if (calendar_ok and status_ok) else RUN_PARTIAL
            elif failed + no_data == len(processed):
                status = RUN_FAILED
            elif failed or pending or not calendar_ok or not status_ok or turnover_pending or turnover_errors:
                status = RUN_PARTIAL
            else:
                status = RUN_SUCCESS
            ok_count = len(processed) - failed - no_data
            message = (
                f"成功 {ok_count} 只，失败 {failed} 只（保留旧数据），"
                f"无数据 {no_data} 只，未补齐 {pending + turnover_pending} 只。"
            )
            if not processed:
                message = "本次无需补取日线。" + ("交易日历或状态快照未更新完整。" if not (calendar_ok and status_ok) else "")
            if turnover_errors:
                message += f"换手率失败 {len(turnover_errors)} 只：" + "；".join(turnover_errors[:3])
            if status == RUN_CANCELLED:
                message += " 已按取消请求停止，尚未开始的采集没有发出。"
            self._finish_run(
                conn,
                run_id,
                status=status,
                message=message,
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
            self._cancel_events.pop(run_id, None)
            conn.close()
            self._drain_pending_new()

    def _queue_new(self, security_ids: list[str]) -> None:
        with self._pending_lock:
            self._pending_new = list(dict.fromkeys([*self._pending_new, *security_ids]))

    def _drain_pending_new(self) -> None:
        """当前轮结束后补取更新期间新发布的证券；队列只保留尚未处理的证券。"""
        with self._pending_lock:
            queued = self._pending_new
            self._pending_new = []
        if not queued or self._shutdown.is_set():
            return
        try:
            self.refresh({"mode": "new", "securityIds": queued}, now=self._clock())
        except Exception:
            pass

    def _update_one(
        self,
        conn: sqlite3.Connection,
        security_id: str,
        target: date,
        *,
        force: bool,
        prepare_error: str | None,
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
        if latest_after < target.isoformat():
            suffix = f"最新行情 {latest_after}，目标 {target} 尚待补齐"
            message = "；".join(part for part in (message, suffix) if part)
        return self._item(
            security_id,
            ITEM_OK,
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
            "message": message,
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
    ) -> None:
        window_days = self._turnover_window(trade_days, target)
        head = store.series_head(conn, security_id)
        if head is None or not window_days:
            return
        first_date = date.fromisoformat(head["firstDate"])
        required = [
            day
            for day in window_days
            if day >= first_date and not self._suspended(snapshot, security_id, day, history)
        ]
        if not required:
            return
        stored = store.turnover(
            conn, security_id, start=required[0].isoformat(), end=required[-1].isoformat()
        )
        saved = {point.trade_date for point in stored}
        missing = [day for day in required if day not in saved]
        if not missing:
            return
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

    # ------------------------------------------------------------------ 内部：日历与状态

    def _ensure_calendar(
        self, conn: sqlite3.Connection, now: datetime
    ) -> tuple[date, str, bool]:
        local = now.astimezone(BEIJING)
        current = local.date().replace(day=1)
        previous = current - timedelta(days=1)
        months = store.calendar_months(conn)
        errors: list[str] = []
        for day in (previous, current):
            key = day.strftime("%Y-%m")
            # 当前月每次更新都重取，历史月只在缺失时补；失败保留可信旧缓存。
            if key in months and day != current:
                continue
            try:
                month = self.sources.calendar.month(day.year, day.month)
            except Exception as exc:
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
    ) -> dict[str, tuple[str, str | None]]:
        judged: dict[str, tuple[str, str | None]] = {}
        suspensions = tuple(snapshot["suspensions"]) if snapshot is not None else ()
        covered = tuple(snapshot["coveredMarkets"]) if snapshot is not None else ()
        for security_id in security_ids:
            latest_day = latest.get(security_id)
            market_status = self._market_status(
                security_id, target, suspensions, covered, trusted
            )
            if latest_day is not None and latest_day >= target.isoformat():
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
                    judged[security_id] = (
                        STATUS_PENDING,
                        f"停牌前行情缺失：最后行情 {latest_day or '无'}，停牌起 {suspension.start_date}",
                    )
                else:
                    judged[security_id] = (
                        STATUS_SUSPENDED,
                        f"全天停牌，最后行情 {latest_day or '无'}",
                    )
                continue
            if market_status == "trading":
                judged[security_id] = (
                    STATUS_PENDING,
                    f"最新行情 {latest_day}，落后目标交易日 {target}" if latest_day else "暂无行情",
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

    def _scope(self) -> list[str]:
        with self._storage.transaction(read_only=True) as conn:
            return store.scope_ids(conn)

    def _resolve_stored_target(self, now: datetime) -> date:
        with self._storage.transaction(read_only=True) as conn:
            months = store.calendar_months(conn)
            days = store.trade_dates(conn)
        target, _, _ = resolve_target(now, days, months)
        return target

    def _pending_ids(self, security_ids: list[str], target: date) -> list[str]:
        with self._storage.transaction(read_only=True) as conn:
            latest = store.latest_dates(conn, security_ids)
        return [
            security_id
            for security_id in security_ids
            if latest.get(security_id, "") < target.isoformat()
        ]

    def _retry_ids(self, now: datetime) -> list[str]:
        """只重试失败或未完成项：行情落后、状态待确认与换手率缺日。"""
        target = self._resolve_stored_target(now)
        scope = self._scope()
        ids = self._pending_ids(scope, target)
        with self._storage.transaction(read_only=True) as conn:
            heads = {row["securityId"]: row for row in store.series_rows(conn)}
            window_days = self._turnover_window(self._trade_days(conn), target)
            snapshot = self._snapshot(conn)
            history = tuple(store.suspension_history(conn))
            latest_runs = store.recent_runs(conn, 1)
            failed = (
                [
                    item["securityId"]
                    for item in store.run_items(conn, latest_runs[0]["runId"])
                    if item["status"] == ITEM_FAILED
                ]
                if latest_runs
                else []
            )
        turnover_ids = self._turnover_pending(scope, heads, window_days, snapshot, history)
        scope_set = set(scope)
        return list(
            dict.fromkeys(
                [
                    *ids,
                    *turnover_ids,
                    *(security_id for security_id in failed if security_id in scope_set),
                ]
            )
        )

    def _steps_current(self, now: datetime, target: date) -> bool:
        with self._storage.transaction(read_only=True) as conn:
            months = store.calendar_months(conn)
            snapshot = store.latest_snapshot(conn, only_ok=True)
        local = now.astimezone(BEIJING).date()
        expected = {local.replace(day=1).strftime("%Y-%m")}
        previous = (local.replace(day=1) - timedelta(days=1)).strftime("%Y-%m")
        expected.add(previous)
        if not expected.issubset(months):
            return False
        return (
            snapshot is not None
            and snapshot["targetTradeDate"] == target.isoformat()
        )

    def _needs_update(
        self, conn: sqlite3.Connection, security_ids: list[str], target: date
    ) -> list[str]:
        heads = {row["securityId"]: row for row in store.series_rows(conn)}
        return [
            security_id
            for security_id in security_ids
            if security_id not in heads
            or heads[security_id]["latestDate"] < target.isoformat()
            or heads[security_id]["checkedThrough"] < target.isoformat()
        ]

    def _turnover_window(self, trade_days: list[date], target: date) -> list[date]:
        past = [day for day in trade_days if day <= target]
        return past[-models.TURNOVER_WINDOW_DAYS :]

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
            counts = store.turnover_coverage(conn, security_ids, window_days)
        else:
            with self._storage.transaction(read_only=True) as read_conn:
                counts = store.turnover_coverage(read_conn, security_ids, window_days)
        pending = []
        for security_id in security_ids:
            head = heads.get(security_id)
            if head is None:
                pending.append(security_id)
                continue
            first = date.fromisoformat(head["firstDate"])
            required = [
                day
                for day in window_days
                if day >= first and not self._suspended(snapshot, security_id, day, history)
            ]
            if counts.get(security_id, 0) < len(required):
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
        catalog_count: int,
        catalog_source: dict[str, str],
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
        effective = catalog_source.get("effective_trade_date") or "未知"
        items: list[dict[str, Any]] = [
            {
                "key": "securities",
                "label": "证券库",
                "state": "ok" if catalog_count else "unknown",
                "message": f"随包证券名单 {catalog_count} 只（生效 {effective}）",
            }
        ]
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
    def _auto_reason(slot: int | None, pending: int, turnover_pending: int) -> str | None:
        if slot is None:
            return "当前不在 16:30–22:30 自动补取时段"
        if not pending and not turnover_pending:
            return "当前没有未补齐的行情"
        return f"下次自动补取时点可用；待补齐 {pending} 只，换手率待补齐 {turnover_pending} 只"

    @staticmethod
    def _status_next_step(pending: list[dict[str, Any]], turnover_pending: list[str]) -> str:
        if pending:
            return "在数据中心发起更新，或在个股详情更新当前证券；失败项可单独重试。"
        if turnover_pending:
            return "日线已覆盖；可在数据中心重试未完成的真实换手率。"
        return "行情已覆盖最近已收盘交易日；可查看个股图表或区间统计。"

    # ------------------------------------------------------------------ 内部：工具

    def _connect(self) -> sqlite3.Connection:
        return self._storage.connect_worker()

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
        self._update_run(
            conn,
            run_id,
            status=status,
            phase="finish",
            message=message,
            finished_at=utc_stamp(self._clock()),
            elapsed_ms=elapsed_ms,
            current_security=None,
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

    def __init__(self, service: MarketService, clock, *, interval: float = 60.0) -> None:
        self._service = service
        self._clock = clock
        self._interval = interval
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

    def stop(self) -> None:
        self._stop.set()
        thread = self._thread
        if thread is not None:
            thread.join(timeout=3)
            self._thread = None

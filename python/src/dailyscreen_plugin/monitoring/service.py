"""每日评估后台。补算队列和进度随业务库持久化。"""

import sqlite3
import sys
import threading
import time
from datetime import date, timedelta
from contextlib import contextmanager

from ..market import store as market
from ..market.calendar import CLOSE_AT
from ..timekit import BEIJING
from . import daily, history, parameters


class MonitoringService:
    def __init__(self, storage, clock, *, auto_check=True, check_interval=30.0, fill_month=None):
        self._storage = storage
        self._auto_check = auto_check
        self._auto_check_default = auto_check
        self._check_interval = check_interval
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._run_lock = threading.Lock()
        self._clock = clock
        self.statistics_sessions = {}
        self.result_pages = {}
        self.tuning_baseline = None
        self.last_changes = {}
        self._scope_window = (0.0, 0.0)
        self._fill_month = fill_month
        self._retry = threading.Event()
        self._retry_at = 0.0
        self.calendar_status = None

    def signal(self):
        with self._storage.transaction(read_only=True) as conn:
            return dict(running=self._run_lock.locked(), publishedSignature=self.published_signature(conn))

    def published_signature(self, conn):
        current = conn.execute("SELECT evaluation_id FROM daily_current ORDER BY target_date,rule_key")
        ids = [row[0] for row in current]
        state = history.load(conn)
        job = {k: history.progress(state, k) for k in state["rules"]}
        version = conn.execute("SELECT max(version) FROM daily_versions").fetchone()[0]
        hub = tuple(conn.execute("SELECT MAX(rowid),(SELECT MAX(rowid) FROM studio_versions) FROM plan_versions").fetchone())
        rounds = tuple(conn.execute("""SELECT (SELECT MAX(rowid) FROM track_steps),
            (SELECT COUNT(*) FROM track_steps WHERE status='gap'),
            (SELECT COUNT(*) FROM track_steps WHERE status='stopped'),
            (SELECT group_concat(id || subscribed) FROM track_batches)""").fetchone())
        preferences = list(map(tuple, conn.execute("SELECT id,body FROM hub_preferences ORDER BY id")))
        revisions = list(map(tuple, conn.execute(
            "SELECT id,max(version) FROM indicator_versions WHERE json_type(body,'$.definition.measures')='array' GROUP BY id")))
        # 跨日、到达收盘门槛、行情先于方案发布或日历补齐时也要唤醒可见工作台。
        now = self._clock().astimezone(BEIJING)
        clock = (now.date().isoformat(), now.time() >= CLOSE_AT, market.latest_trade_date(conn),
                 sorted(market.calendar_months(conn)), [d.isoformat() for d in market.trade_dates(conn)])
        return daily._digest(
            [ids, version, revisions, job, state.get('policy'), self.calendar_status, hub, preferences, rounds, clock])

    def start(self):
        if self._thread is None and not self._stop.is_set() and self._auto_check:
            self._thread = threading.Thread(target=self._scheduler, name="monitoring-check", daemon=True)
            self._thread.start()

    def pause_auto(self):
        self._auto_check = False

    def close(self):
        self._stop.set()
        self._wake.set()
        if self._thread is not None and self._thread.is_alive():
            self._thread.join(timeout=3.0)
            if self._thread.is_alive():
                return False
        self._thread = None
        return True

    def resume(self):
        if self._thread is not None and self._thread.is_alive():
            return False
        self._stop.clear()
        self._auto_check = self._auto_check_default
        self.start()
        return not self._auto_check or self._thread is not None and self._thread.is_alive()

    def request_check(self, *, scope=False):
        # 连续归类只触发一次评估。持续操作时最多等待 45 秒，其他触发仍即时处理。
        if scope:
            now = time.monotonic()
            due, limit = self._scope_window
            if due <= now:
                limit = now + 45
            self._scope_window = (min(now + 12, limit), limit)
        else:
            self._scope_window = (0.0, 0.0)
        self._wake.set()

    def retry_calendar(self):
        self._retry.set()
        self.request_check()

    def _check_calendar(self, conn):
        """从最近行情日向前补齐连续月份。断网降频重试，不因后台逐日补算反复请求。"""
        if not self._fill_month:
            return
        last = market.latest_trade_date(conn)
        excluded = history.paused(history.load(conn))
        target = parameters.lookback(conn, reserve=True, exclude=excluded)
        if not last or not target:
            self.calendar_status = None
            return
        now = self._clock().astimezone(BEIJING)
        closed = now.date() if now.time() >= CLOSE_AT else now.date() - timedelta(days=1)
        end = min(date.fromisoformat(last), closed)
        minimum = parameters.lookback(conn, exclude=excluded)
        retry = self._retry.is_set()
        self._retry.clear()
        while self._auto_check and not self._stop.is_set() and (retry or history.policy(conn)["auto"]):
            start, days = market.calendar_window(conn, end)
            if len(days) >= target:
                self.calendar_status = None
                return
            missing = start - timedelta(days=1) if start.isoformat()[:7] in market.calendar_months(conn) else start
            month = missing.isoformat()[:7]
            status = dict(month=month, covered=len(days), minimum=minimum, target=target)
            if (not retry and self.calendar_status and self.calendar_status.get("error")
                    and self.calendar_status["month"] == month and time.monotonic() < self._retry_at):
                return
            if history.paused(history.load(conn)) != excluded or market.active_run(conn):
                self.calendar_status = None
                return
            self.calendar_status = status
            try:
                self._fill_month(conn, missing, self._stop)
            except Exception as exc:
                self.calendar_status = dict(status, error=str(exc))
                self._retry_at = time.monotonic() + 900
                return

    def _scheduler(self):
        conn = self._storage.connect_worker()
        try:
            self._wake.wait(2.0)
            while not self._stop.is_set():
                self._wake.clear()
                delay = self._scope_window[0] - time.monotonic()
                if delay > 0:
                    self._wake.wait(delay)
                    continue
                if self._auto_check and self._run_lock.acquire(blocking=False):
                    try:
                        if history.policy(conn)["auto"] or self._retry.is_set():
                            self._check_calendar(conn)
                        else:
                            self.calendar_status = None
                        if self._stop.is_set() or not self._auto_check:
                            break
                        if history.process(self, conn):
                            self._wake.set()
                    except Exception as exc:
                        print(f"[dailyscreen-core] 每日补算失败：{exc}", file=sys.stderr, flush=True)
                    finally:
                        self._run_lock.release()
                self._wake.wait(self._check_interval)
        finally:
            conn.close()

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

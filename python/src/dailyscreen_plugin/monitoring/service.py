"""每日评估后台。补算队列和进度随业务库持久化。"""

import sqlite3
import sys
import threading
from contextlib import contextmanager

from . import daily, history


class MonitoringService:
    def __init__(self, storage, clock, *, auto_check=True, check_interval=30.0):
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

    def signal(self):
        with self._storage.transaction(read_only=True) as conn:
            current = conn.execute("SELECT evaluation_id FROM daily_current ORDER BY target_date,rule_key")
            ids = [row[0] for row in current]
            job = history.progress(history.load(conn))
            version = conn.execute("SELECT max(version) FROM daily_versions").fetchone()[0]
            return dict(running=self._run_lock.locked(), publishedSignature=daily._digest([ids, version, job]))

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

    def request_check(self):
        self._wake.set()

    def _scheduler(self):
        conn = self._storage.connect_worker()
        try:
            self._wake.wait(2.0)
            while not self._stop.is_set():
                self._wake.clear()
                if self._auto_check and self._run_lock.acquire(blocking=False):
                    try:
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

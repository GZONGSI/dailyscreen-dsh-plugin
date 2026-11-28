"""Core.close() 的收尾契约：后台写入线程没停下就不能关闭 SQLite。

真实 Core 会把监控与行情后台线程都关掉再关闭主连接；这里用 `Core.__new__`
的替身直接验证失败分支，不构造真实数据库或调度器。
"""

from __future__ import annotations

import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dailyscreen_plugin.core import Core  # noqa: E402
from dailyscreen_plugin.monitoring.service import MonitoringService  # noqa: E402


class _FakeCloser:
    """记录 close 调用次数，并返回「线程是否已停止」。"""

    def __init__(self, stopped: bool = True) -> None:
        self.stopped = stopped
        self.calls = 0

    def close(self) -> bool:
        self.calls += 1
        return self.stopped


class CoreCloseContractTest(unittest.TestCase):
    def _core(
        self, *, monitoring_stopped: bool = True, market_stopped: bool = True
    ) -> Core:
        core = Core.__new__(Core)
        core.monitoring = _FakeCloser(monitoring_stopped)  # type: ignore[assignment]
        core.market = _FakeCloser(market_stopped)  # type: ignore[assignment]
        core.storage = _FakeCloser(True)  # type: ignore[assignment]
        return core

    def test_monitoring_writer_timeout_keeps_storage_open(self) -> None:
        core = self._core(monitoring_stopped=False)

        self.assertFalse(core.close())
        self.assertEqual(core.market.calls, 1, "行情后台线程也必须尝试停止")
        self.assertEqual(core.monitoring.calls, 1)
        self.assertEqual(core.storage.calls, 0, "后台线程仍存活时绝不能关闭 SQLite")

    def test_market_writer_timeout_keeps_storage_open(self) -> None:
        core = self._core(market_stopped=False)

        self.assertFalse(core.close())
        self.assertEqual(core.monitoring.calls, 1)
        self.assertEqual(core.market.calls, 1)
        self.assertEqual(core.storage.calls, 0)

    def test_stopped_writers_close_storage(self) -> None:
        core = self._core()

        self.assertTrue(core.close())
        self.assertEqual(core.monitoring.calls, 1)
        self.assertEqual(core.market.calls, 1)
        self.assertEqual(core.storage.calls, 1)

    def test_repeated_close_retries_storage_after_writers_stop(self) -> None:
        core = self._core(monitoring_stopped=False)

        self.assertFalse(core.close())
        core.monitoring.stopped = True
        self.assertTrue(core.close())
        self.assertEqual(core.storage.calls, 1, "线程停下后第二次收尾仍可关闭一次 SQLite")

    def test_monitoring_close_keeps_track_of_timed_out_writer(self) -> None:
        monitor = MonitoringService.__new__(MonitoringService)
        monitor._stop = threading.Event()
        monitor._wake = threading.Event()
        monitor._queue_lock = threading.Lock()
        monitor._queue = []
        monitor._pending = {}
        monitor._abandon_queued = Mock()
        writer = Mock()
        writer.is_alive.return_value = True
        monitor._thread = writer

        self.assertFalse(monitor.close())
        self.assertFalse(monitor.close())
        self.assertIs(monitor._thread, writer)
        writer.is_alive.return_value = False
        self.assertTrue(monitor.close())
        self.assertIsNone(monitor._thread)


if __name__ == "__main__":
    unittest.main()

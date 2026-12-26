"""行情更新、覆盖、图表序列与统计的行为测试。

状态经正式导入发布候选后，用固定时钟与固定样本来源走同一更新流程；期望值是
手写字面量。生产来源的联网核对不在本文件内（见工单 03 验收记录）。
"""

from __future__ import annotations

import json
import sys
import tempfile
import threading
import time
import unittest
from dataclasses import replace
from datetime import date, datetime, timedelta
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dailyscreen_plugin import protocol  # noqa: E402
from dailyscreen_plugin.core import Core  # noqa: E402
from dailyscreen_plugin.market.calendar import automatic_slot  # noqa: E402
from dailyscreen_plugin.market.service import MarketScheduler  # noqa: E402
from dailyscreen_plugin.market.http import RangeUnsupported  # noqa: E402
from dailyscreen_plugin.market.sources import TdxDailySource  # noqa: E402
from test_classification_service import CATALOG, StepClock, beijing  # noqa: E402

HOLIDAYS = {
    date(2026, 1, 1), date(2026, 1, 2),
    date(2026, 2, 16), date(2026, 2, 17), date(2026, 2, 18), date(2026, 2, 19),
    date(2026, 2, 20), date(2026, 2, 23),
    date(2026, 4, 6),
    date(2026, 5, 1), date(2026, 5, 4), date(2026, 5, 5),
    date(2026, 6, 19),
    date(2026, 9, 25),
    date(2026, 10, 1), date(2026, 10, 2), date(2026, 10, 5), date(2026, 10, 6),
    date(2026, 10, 7), date(2026, 10, 8),
}


def trade_days(start: date, end: date) -> list[date]:
    days, cursor = [], start
    while cursor <= end:
        if cursor.weekday() < 5 and cursor not in HOLIDAYS:
            days.append(cursor)
        cursor += timedelta(days=1)
    return days


def month_payload(year: int, month: int) -> dict:
    import calendar

    rows = []
    for day in range(1, calendar.monthrange(year, month)[1] + 1):
        current = date(year, month, day)
        rows.append(
            {
                "jyrq": current.isoformat(),
                "jybz": "1" if current.weekday() < 5 and current not in HOLIDAYS else "0",
            }
        )
    return {"data": rows, "nowdate": "2026-11-16"}


def build_fixture(
    path: Path,
    *,
    start: date = date(2026, 1, 5),
    through: date = date(2026, 11, 13),
    fail: set[str] | None = None,
    omit: dict[str, set[date]] | None = None,
    counts: dict[str, int] | None = None,
) -> None:
    """生成与生产响应同形的固定样本：日线、因子、换手率、日历与停复牌。

    `counts` 只保留每只证券最近的若干交易日，用来精确构造 400/401 根边界样本。
    """
    fail = fail or set()
    omit = omit or {}
    bars_days = trade_days(start, through)
    series = {}
    for position, security_id in enumerate(("000001.SZ", "600000.SH")):
        skipped = omit.get(security_id, set())
        wanted = counts.get(security_id) if counts is not None else None
        selected = bars_days[-wanted:] if wanted is not None else bars_days
        rows = []
        for index, day in enumerate(selected):
            if day in skipped:
                continue
            close = round(10.0 + position + index * 0.01, 2)
            rows.append(
                {
                    "date": day.isoformat(),
                    "open": round(close - 0.05, 2),
                    "high": round(close + 0.1, 2),
                    "low": round(close - 0.1, 2),
                    "close": close,
                    "volumeLots": 1000 + index,
                    "amountYuan": 1_000_000 + index * 1000,
                }
            )
        turnover = [
            {
                "date": day.isoformat(),
                "pct": round(1.0 + (index % 10) * 0.1, 2),
            }
            for index, day in enumerate(selected)
            if day >= date(2026, 9, 1)
        ]
        series[security_id] = {
            "source": "tdx.raw+sina.qfq-factor",
            "bars": rows,
            "factors": [
                {"date": "2016-01-01", "factor": 1.0},
                {"date": "2026-06-01", "factor": 2.0},
            ],
            "turnover": turnover,
        }
        if security_id in fail:
            series[security_id]["fail"] = "日线来源失败（固定样本）"
    payload = {
        "source": "fixture.market",
        "series": series,
        "calendarMonths": {
            "2026-01": month_payload(2026, 1),
            "2026-02": month_payload(2026, 2),
            "2026-03": month_payload(2026, 3),
            "2026-04": month_payload(2026, 4),
            "2026-05": month_payload(2026, 5),
            "2026-06": month_payload(2026, 6),
            "2026-07": month_payload(2026, 7),
            "2026-08": month_payload(2026, 8),
            "2026-09": month_payload(2026, 9),
            "2026-10": month_payload(2026, 10),
            "2026-11": month_payload(2026, 11),
        },
        "suspensions": [],
    }
    path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")


class MarketTestBase(unittest.TestCase):
    clock_start = "2026-11-16T09:00:00+08:00"
    fixture_kwargs: dict = {}

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name) / "data"
        self.fixture = Path(self._tmp.name) / "market-fixture.json"
        build_fixture(self.fixture, **self.fixture_kwargs)
        self.clock = StepClock(beijing(self.clock_start))
        self.core = self._open()
        self.addCleanup(self._close)

    def _open(self) -> Core:
        return Core(
            self.data_dir,
            clock=self.clock,
            catalog=CATALOG,
            market_fixture=self.fixture,
            market_run_inline=True,
            # 保持本轮行情刷新写入的日历范围，避免监控在两次读取之间补入更早月份。
            monitoring_auto=False,
        )

    def _close(self) -> None:
        self.core.close()

    def restart(self) -> None:
        self.core.close()
        self.core = self._open()

    def command(self, name: str, input: dict) -> dict:
        import uuid

        return self.core.execute(
            f"market-test-{name}-{uuid.uuid4().hex[:8]}",
            "web-panel",
            {"name": name, "input": input},
        )["result"]

    def import_codes(self, codes: list[str]) -> dict:
        from test_classification_service import stage

        content = "代码\n" + "".join(f"{code}\n" for code in codes)
        staging_id = stage(self.core, content)
        return self.core.execute(
            "market-test-import",
            "web-panel",
            {
                "name": "import.submit",
                "input": {
                    "sources": [
                        {"kind": "csv", "name": "watchlist.csv", "stagingId": staging_id}
                    ]
                },
            },
        )["result"]

    def refresh(self, mode: str = "manual", **extra) -> dict:
        return self.command("market.refresh", {"mode": mode, **extra})

    def status(self) -> dict:
        return self.core.read("market.status")


class MarketSchedulerShutdownTest(MarketTestBase):
    def test_scheduler_thread_still_writing_keeps_market_close_false(self):
        """调度线程也能登记自动轮次；它没退出时不能报告后台写入已停止。"""
        service = self.core.market
        service.pause_auto()
        entered = threading.Event()
        release = threading.Event()

        def blocking_tick():
            with service._start_lock:
                entered.set()
                release.wait(5)
            return None

        service.auto_tick = blocking_tick  # type: ignore[method-assign]
        scheduler = MarketScheduler(service, self.clock, interval=60.0, join_timeout=0.1)
        service._scheduler = scheduler  # type: ignore[attr-defined]
        scheduler.start()
        self.assertTrue(entered.wait(2), "调度线程应当进入 auto_tick")

        try:
            self.assertFalse(
                service.close(),
                "auto_tick 仍持有写库路径时，close() 不能返回 True",
            )
            self.assertFalse(release.is_set())
            release.set()
            self.assertTrue(service.close(), "调度线程退出后再次收尾才可释放目录锁")
        finally:
            release.set()
            service.close()

    def test_tracked_run_threads_are_all_joined(self):
        """一轮在 finally 中领取下一轮时，旧线程仍须被 close() 等待。"""
        service = self.core.market
        service.pause_auto()
        first_entered = threading.Event()
        release = threading.Event()

        def slow_execute(**context):
            first_entered.set()
            release.wait(30)

        service._execute = slow_execute  # type: ignore[attr-defined]
        service._run_inline = False
        service._launch_run("run-old", "manual", ["000001.SZ"], self.clock())
        self.assertTrue(first_entered.wait(2))
        service._launch_run("run-new", "manual", ["000001.SZ"], self.clock())
        try:
            self.assertFalse(service.close(), "两个采集线程都还在时不能报告已停止")
            release.set()
            self.assertTrue(service.close())
        finally:
            release.set()
            service.close()


class MarketStatusAndUpdateTest(MarketTestBase):
    def test_research_only_fetches_missing_directory_matches(self):
        ids = ["000001.SZ", "600000.SH", "000001.SH", "000001.SZ"]
        before = self.core.market._scope()
        result = self.refresh("research", securityIds=ids)
        self.assertEqual(result["requested"], ids[:2])
        self.assertEqual(result["unresolved"], ["000001.SH"])
        self.assertEqual(self.core.market._scope(), before)
        self.assertEqual(self.core.read("market.update", {"runId": result["runId"]})["run"]["done"], 2)
        again = self.refresh("research", securityIds=ids[:2])
        self.assertEqual(again["covered"], ids[:2])
        self.assertEqual(again["requested"], [])

    def test_research_excludes_already_scheduled_and_does_not_cancel_shared_run(self):
        from unittest.mock import patch
        service = self.core.market
        with patch.object(service, "_launch_run"):
            active = self.refresh("research", securityIds=["000001.SZ"])
            queued = self.refresh("research", securityIds=["000001.SZ", "600000.SH"])
            self.assertEqual(queued["requested"], ["600000.SH"])
            again = self.refresh("research", securityIds=["000001.SZ", "600000.SH"])
            self.assertEqual(again["inflight"], {"000001.SZ": active["runId"], "600000.SH": queued["runId"]})
            self.assertFalse(again["requested"])
            self.assertFalse(self.core.read("market.update", {"runId": active["runId"]})["run"]["cancelRequested"])

    def test_research_threshold_counts_actual_gaps_and_prior_requests(self):
        from dailyscreen_plugin.securities import SecurityCatalog
        catalog = SecurityCatalog.load()
        ids = [row.security_id for row in catalog.search("")[:201]]
        service = self.core.market
        service._catalog = catalog
        with service._read() as conn:
            for n in (199, 200, 201):
                _, plan = service._research_targets(conn, ids[:n], self.clock().date(), [])
                self.assertEqual(plan["requiresApproval"], n > 200)
            _, split = service._research_targets(conn, ids[199:], self.clock().date(), ids[:199])
            self.assertTrue(split["requiresApproval"])
            self.assertEqual(split["needed"], ids[199:])
            _, empty = service._research_targets(conn, [], self.clock().date(), ids)
            self.assertFalse(empty["requiresApproval"])
        self.assertEqual(self.refresh("research", securityIds=ids)["status"], "approval-required")

    def test_full_research_requires_owner_and_only_consumes_original_plan(self):
        from dailyscreen_plugin.core import CoreError
        self.import_codes(["000001"])
        actor = dict(id="s", kind="agent", sessionId="s", toolCallId="refresh")
        owner = dict(id="business-owner", kind="human")

        def manage(op, **extra):
            return self.core.execute("req-" + op, owner if op == "allow" else actor, {
                "name": "business.manage", "input": dict(sessionId="s", task="t", op=op, **extra)
            })["result"]

        manage("queue", message="m")
        manage("start", message="m")
        plan = manage("plan", intent="specified", source="全量行情", market={"full": True})
        request = "market-" + plan["id"]
        refresh = {"name": "market.refresh", "input": {"mode": "manual", "businessPlan": plan["id"]}}
        with self.assertRaises(CoreError):
            self.core.execute(request, actor, refresh)
        manage("allow", planId=plan["id"])
        with self.assertRaises(CoreError):
            self.core.execute("other", actor, refresh)
        first = self.core.execute(request, actor, refresh)
        self.assertEqual(first["status"], "committed")
        self.assertEqual(self.core.execute(request, actor, refresh)["status"], "replayed")
        state = self.core.read("business.state", {"sessionId": "s"})["plan"]
        self.assertEqual(state["status"], "submitted")
        self.assertEqual(state["market"]["requestId"], request)

    def test_status_before_update_reports_fallback_and_unknown_states(self):
        self.import_codes(["000001", "600000"])
        status = self.status()
        self.assertEqual(status["targetTradeDate"], "2026-11-13")
        self.assertEqual(status["targetSource"], "weekday_fallback")
        self.assertFalse(status["calendarAvailable"])
        self.assertEqual(status["scopeCount"], 2)
        self.assertEqual([stock["state"] for stock in status["stocks"]], ["unconfirmed", "unconfirmed"])
        self.assertEqual(status["items"][1]["key"], "calendar")

    def test_day_paging_matches_full_history_with_anchor_and_turnover(self):
        from dailyscreen_plugin.market import store
        self.import_codes(["000001"])
        self.refresh()
        for adjust in ("qfq", "raw"):
            for bounds in ({}, {"before": "2026-10-09"}, {"start": "2026-02-02", "before": "2026-05-08"}):
                query = dict(securityId="000001.SZ", period="day", adjust=adjust, **bounds)
                full = self.core.read("market.series", dict(query, limit=1000))
                for limit in (1, 5, full["total"] - 1, full["total"]):
                    with mock.patch.object(store, "raw_bars", wraps=store.raw_bars) as read:
                        page = self.core.read("market.series", dict(query, limit=limit))
                    self.assertEqual(page["total"], full["total"])
                    self.assertEqual(page["bars"], full["bars"][-limit:])
                    earlier = limit < full["total"]
                    self.assertEqual(page["earlierAvailable"], earlier)
                    previous = full["bars"][-limit - 1]["date"] if earlier else None
                    self.assertEqual(page["previousBarDate"], previous)
                    self.assertIn(previous or page["bars"][0]["date"], [call.kwargs["start"].isoformat() for call in read.call_args_list if call.kwargs.get("start")])

    def test_manual_update_publishes_qfq_series_and_metadata(self):
        self.import_codes(["000001", "600000"])
        result = self.refresh()
        self.assertEqual(result["status"], "started")
        run = self.core.read("market.update", {"runId": result["runId"]})["run"]
        self.assertEqual(run["status"], "success")
        self.assertEqual(run["done"], 2)
        self.assertEqual(run["failed"], 0)
        status = self.status()
        self.assertEqual(status["targetSource"], "calendar")
        self.assertTrue(status["calendarAvailable"])
        self.assertEqual([stock["state"] for stock in status["stocks"]], ["updated", "updated"])
        self.assertEqual(status["pendingCount"], 0)
        self.assertEqual(status["items"][0]["state"], "ok")
        self.assertEqual(status["items"][1]["state"], "ok")

        series = self.core.read(
            "market.series",
            {"securityId": "000001.SZ", "period": "day", "limit": 5},
        )
        self.assertTrue(series["available"])
        self.assertEqual(series["adjust"], "qfq")
        self.assertEqual(series["bars"][-1]["date"], "2026-11-13")
        self.assertTrue(series["upToDate"])
        self.assertEqual(series["total"], len(trade_days(date(2026, 1, 5), date(2026, 11, 13))))
        self.assertTrue(series["earlierAvailable"])
        # 锚点是最新因子 2.0：2026-01 的原始收盘价 10.00 变为 20.00。
        self.assertEqual(series["bars"][-1]["close"], round(10.0 + 0.01 * (series["total"] - 1), 2))
        first = self.core.read(
            "market.series",
            {"securityId": "000001.SZ", "period": "day", "limit": 1000, "before": "2026-01-07"},
        )
        self.assertEqual(first["bars"][0]["close"], 20.0)
        self.assertEqual(first["bars"][0]["date"], "2026-01-05")
        raw_week = self.core.read("market.series", {
            "securityId": "000001.SZ", "period": "week", "adjust": "raw", "limit": 1,
            "before": "2026-01-12",
        })
        self.assertEqual((raw_week["adjust"], raw_week["adjustLabel"]), ("raw", "不复权"))
        self.assertEqual(raw_week["bars"][0]["close"], 10.04)

        weekly = self.core.read(
            "market.series", {"securityId": "000001.SZ", "period": "week", "limit": 10}
        )
        self.assertEqual(weekly["period"], "week")
        self.assertLess(weekly["total"], series["total"])
        self.assertIsNotNone(weekly["nextBefore"])
        earlier = self.core.read(
            "market.series",
            {"securityId": "000001.SZ", "period": "week", "limit": 10, "before": weekly["nextBefore"]},
        )
        self.assertTrue(earlier["bars"])
        self.assertLess(earlier["bars"][-1]["date"], weekly["bars"][0]["date"])
        self.assertFalse(
            {bar["date"] for bar in earlier["bars"]} & {bar["date"] for bar in weekly["bars"]},
            "按周期起点分页时不应出现重复或残缺的周 K 线",
        )
        self.assertIsNotNone(series["bars"][-1]["turnoverPct"])
        monthly = self.core.read(
            "market.series", {"securityId": "000001.SZ", "period": "month", "limit": 12}
        )
        self.assertEqual(monthly["bars"][-1]["date"], "2026-11-13")
        self.assertEqual(monthly["total"], 11)

    def test_statistics_read_saved_series_and_show_missing_dates(self):
        build_fixture(
            self.fixture,
            omit={"600000.SH": {date(2026, 11, 10)}},
        )
        self.import_codes(["000001", "600000"])
        self.refresh()
        stats = self.core.read(
            "market.statistics",
            {"securityId": "600000.SH", "start": "2026-11-09", "end": "2026-11-13"},
        )
        self.assertEqual(stats["actualStart"], "2026-11-09")
        self.assertEqual(stats["actualEnd"], "2026-11-13")
        self.assertEqual(stats["coverage"]["expectedDays"], 5)
        self.assertEqual(stats["coverage"]["coveredDays"], 4)
        self.assertEqual(stats["coverage"]["missingDates"], ["2026-11-10"])
        self.assertEqual(stats["coverage"]["turnoverCoveredDays"], 5)
        self.assertIsNotNone(stats["metrics"])
        self.assertEqual(stats["source"], "tdx.raw+sina.qfq-factor")

        wider = self.core.read(
            "market.statistics",
            {"securityId": "600000.SH", "start": "2026-01-05", "end": "2026-11-13"},
        )
        self.assertFalse(wider["coverage"]["calendarCovered"])
        self.assertLessEqual(wider["coverage"]["coveredDays"], wider["coverage"]["expectedDays"])
        self.assertIn("交易日历只覆盖", wider["reason"])

    def test_failure_keeps_last_good_series_and_reports_actual_date(self):
        self.import_codes(["000001", "600000"])
        self.refresh()
        before = self.core.read("market.series", {"securityId": "600000.SH", "limit": 1})
        build_fixture(self.fixture, fail={"600000.SH"})
        result = self.refresh("single", securityId="600000.SH")
        self.assertEqual(result["status"], "started")
        run = self.core.read("market.update", {"runId": result["runId"]})["run"]
        self.assertEqual(run["status"], "failed")
        items = self.core.read("market.update", {"runId": result["runId"]})["items"]
        self.assertEqual(items[0]["status"], "failed")
        self.assertIn("来源失败", items[0]["message"])
        self.assertEqual(items[0]["latestAfter"], "2026-11-13")
        after = self.core.read("market.series", {"securityId": "600000.SH", "limit": 1})
        self.assertEqual(after["bars"], before["bars"])
        status = self.status()
        stock = next(row for row in status["stocks"] if row["securityId"] == "600000.SH")
        self.assertEqual(stock["state"], "updated")
        self.assertEqual(stock["latestDate"], "2026-11-13")

        # 恢复来源后「重试未完成项」必须真的处理这一只，不能以零目标报成功。
        build_fixture(self.fixture)
        self.refresh("single", securityId="000001.SZ")
        self.assertEqual(self.status()["retryCount"], 1)
        retry = self.refresh("retry")
        retry_update = self.core.read("market.update", {"runId": retry["runId"]})
        retry_run = retry_update["run"]
        self.assertEqual(retry_run["status"], "success")
        self.assertEqual(retry_run["total"], 1)
        self.assertEqual(retry_run["done"], 1)
        self.assertEqual(
            [(item["securityId"], item["status"]) for item in retry_update["items"]],
            [("600000.SH", "ok")],
        )
        self.assertEqual(retry_update["items"][0]["latestAfter"], "2026-11-13")

    def test_retry_after_source_failure_advances_to_new_trading_day(self):
        self.import_codes(["000001", "600000"])
        self.refresh()
        build_fixture(self.fixture, fail={"600000.SH"})
        failed = self.refresh("single", securityId="600000.SH")
        failed_run = self.core.read("market.update", {"runId": failed["runId"]})["run"]
        self.assertEqual(failed_run["status"], "failed")
        self.assertEqual(
            self.core.read("market.series", {"securityId": "600000.SH", "limit": 1})[
                "latestDate"
            ],
            "2026-11-13",
        )

        # 第二个交易日：先让另一只证券走到新目标日，失败的那只仍停在 13 日；
        # 恢复来源后「重试未完成项」必须只处理它，并把实际行情推进到 16 日。
        self.clock.value = beijing("2026-11-17T09:00:00+08:00")
        build_fixture(self.fixture, through=date(2026, 11, 16))
        forward = self.refresh("single", securityId="000001.SZ")
        forward_run = self.core.read("market.update", {"runId": forward["runId"]})["run"]
        self.assertEqual(forward_run["status"], "success")
        self.assertEqual(
            self.core.read("market.series", {"securityId": "000001.SZ", "limit": 1})[
                "latestDate"
            ],
            "2026-11-16",
        )

        retry = self.refresh("retry")
        retry_update = self.core.read("market.update", {"runId": retry["runId"]})
        retry_run = retry_update["run"]
        self.assertEqual(retry_run["status"], "success")
        self.assertEqual(retry_run["total"], 1)
        self.assertEqual(retry_run["done"], 1)
        self.assertEqual(
            [(item["securityId"], item["status"]) for item in retry_update["items"]],
            [("600000.SH", "ok")],
        )
        self.assertEqual(retry_update["items"][0]["latestAfter"], "2026-11-16")
        series = self.core.read("market.series", {"securityId": "600000.SH", "limit": 1})
        self.assertEqual(series["latestDate"], "2026-11-16")
        self.assertEqual(series["bars"][-1]["date"], "2026-11-16")
        self.assertEqual(self.status()["pendingCount"], 0)

    def test_restart_marks_interrupted_run_failed_but_keeps_data(self):
        self.import_codes(["000001", "600000"])
        self.refresh()
        with self.core.storage.transaction() as conn:
            conn.execute(
                "insert into market_runs (run_id, trigger, scope, status, phase, started_at)"
                " values ('stale-run','manual','manual','running','quotes','2026-11-16T08:00:00.000Z')"
            )
        self.restart()
        update = self.core.read("market.update", {"runId": "stale-run"})
        self.assertEqual(update["run"]["status"], "failed")
        self.assertIn("进程中断", update["run"]["message"])
        series = self.core.read("market.series", {"securityId": "000001.SZ", "limit": 1})
        self.assertTrue(series["available"])


class MarketMonitoringReadTest(MarketTestBase):
    """监控使用的交易日历/窗口查询留在一个 Market 读视图里（工单 03 第二轮评审）。"""

    def test_monitoring_read_view_and_calendar_queries(self) -> None:
        self.import_codes(["000001"])
        result = self.refresh()
        run = self.core.read("market.update", {"runId": result["runId"]})["run"]
        self.assertEqual(run["status"], "success")

        market = self.core.market
        self.assertEqual(market.latest_trade_date(), "2026-11-13")
        self.assertEqual(
            market.trade_dates(end=date(2026, 11, 13), limit=3),
            [date(2026, 11, 11), date(2026, 11, 12), date(2026, 11, 13)],
        )
        self.assertEqual(market.window_start(date(2026, 11, 13), 5), date(2026, 11, 6))
        self.assertIsNone(market.window_start(date(2026, 11, 13), 1000))
        self.assertTrue(market.has_bar_on("2026-11-13"))
        self.assertTrue(market.has_bar_on(date(2026, 11, 13), security_id="000001.SZ"))
        self.assertFalse(market.has_bar_on("2026-11-13", security_id="600000.SH"))

        view = market.read_monitoring_bars(
            ["000001.SZ"],
            start=date(2026, 11, 1),
            end=date(2026, 11, 13),
            window=5,
        )
        self.assertEqual(view["targetTradeDate"], "2026-11-13")
        self.assertEqual(view["tradeDates"][-1], "2026-11-13")
        self.assertEqual(view["tradeDates"][0], "2026-11-02")
        self.assertEqual(view["windowStart"], "2026-11-06")
        self.assertIn("2026-11", view["calendarMonths"])
        self.assertEqual(view["securities"]["000001.SZ"]["latestDate"], "2026-11-13")


class MarketAutoScheduleTest(MarketTestBase):
    clock_start = "2026-11-16T17:00:00+08:00"
    fixture_kwargs = {"through": date(2026, 11, 16)}

    def test_automatic_slot_rules(self):
        self.assertIsNone(automatic_slot(beijing("2026-11-16T22:31:00+08:00"), startup=False))
        self.assertEqual(automatic_slot(beijing("2026-11-16T16:29:00+08:00"), startup=True), 0)
        self.assertIsNone(automatic_slot(beijing("2026-11-16T16:29:00+08:00"), startup=False))
        self.assertEqual(automatic_slot(beijing("2026-11-16T16:30:00+08:00"), startup=False), 1)
        self.assertEqual(automatic_slot(beijing("2026-11-16T20:45:00+08:00"), startup=False), 5)
        self.assertEqual(automatic_slot(beijing("2026-11-16T22:30:00+08:00"), startup=False), 7)

    def test_auto_round_runs_once_per_slot_and_skips_when_complete(self):
        self.import_codes(["000001", "600000"])
        first = self.refresh("auto")
        self.assertEqual(first["status"], "started")
        run = self.core.read("market.update", {"runId": first["runId"]})["run"]
        self.assertEqual(run["status"], "success")
        self.clock.advance(hours=1)
        second = self.refresh("auto")
        self.assertEqual(second["status"], "up-to-date")
        status = self.status()
        self.assertEqual(status["auto"]["rounds"][0]["slot"], 1)


class MarketImportBackfillTest(MarketTestBase):
    def _open(self) -> Core:
        return Core(
            self.data_dir,
            clock=self.clock,
            catalog=CATALOG,
            market_fixture=self.fixture,
            market_run_inline=False,
            market_fetch_on_import=True,
        )

    def setting(self, key, value):
        import uuid
        return self.core.execute(str(uuid.uuid4()), {"kind": "human", "id": "business-owner"}, {
            "name": "settings.update", "input": {"key": key, "value": value}
        })

    def test_settings_upgrade_independent_import_and_no_session(self):
        self.assertTrue(self.core.read("settings.get")["fetchOnImport"])
        self.setting("defaultMode", "read")
        self.assertEqual(self.core.read("business.state", {"sessionId": "future"})["mode"], "read")
        with self.core.storage.transaction(read_only=True) as conn:
            self.assertEqual(conn.execute("SELECT session_key FROM business_modes").fetchall()[0][0], "*")
            self.assertEqual(conn.execute("SELECT count(*) FROM business_tasks").fetchone()[0], 0)
        self.setting("fetchOnImport", False)
        self.setting("inheritImport", True)
        self.restart()
        self.assertFalse(self.core.read("settings.get")["fetchOnImport"])
        self.import_codes(["000001"])
        self.assertIsNone(self.core.read("market.update")["run"])
        self.command("market.refresh", {"mode": "manual"})
        self.assertIsNotNone(self.core.read("market.update")["run"])

    def test_import_split_does_not_follow_schedule_or_run_in_conflict(self):
        from dailyscreen_plugin.core import CoreError
        with self.assertRaises(CoreError):
            self.command("settings.update", {"key": "defaultMode", "value": "auto"})
        self.setting("inheritImport", True)
        self.core.configure_directory_market_auto(False, conflict=True)
        self.assertFalse(self.core.read("settings.get")["fetchOnImport"])
        self.core.configure_directory_market_auto(False)
        self.assertTrue(self.core.read("settings.get")["fetchOnImport"])
        self.assertFalse(self.core.read("settings.get")["scheduled"])

    def test_import_publishes_and_backfills_without_blocking_classification(self):
        started = __import__("time").perf_counter()
        self.import_codes(["000001", "600000"])
        self.assertLess(__import__("time").perf_counter() - started, 2.0, "导入不应等待行情下载")

        deadline = __import__("time").monotonic() + 5.0
        run = None
        while __import__("time").monotonic() < deadline:
            update = self.core.read("market.update")
            run = update["run"]
            if run is not None and run["status"] != "running":
                break
            __import__("time").sleep(0.02)
        self.assertIsNotNone(run)
        assert run is not None
        self.assertEqual(run["trigger"], "new")
        self.assertEqual(run["status"], "success")
        status = self.status()
        self.assertEqual([stock["state"] for stock in status["stocks"]], ["updated", "updated"])


class MarketCatalogUpdateTest(MarketTestBase):
    clock_start = "2026-11-16T17:00:00+08:00"

    def test_update_publishes_new_codes_and_failed_market_keeps_previous_list(self):
        from test_classification_service import stage

        def import_new_code():
            return self.command("import.submit", {
                "sources": [{
                    "kind": "csv", "name": "new.csv", "stagingId": stage(self.core, "代码\n000010\n"),
                }],
            })["sources"][0]

        data = json.loads(self.fixture.read_text(encoding="utf-8"))
        data["securityLists"] = {
            "SZ": [{"code": "000010", "name": "新增测试证券", "board": "main"}],
            "SH": [{"code": "600000", "name": "浦发银行", "board": "main"}],
            "BJ": "北交所暂时不可用",
        }
        self.fixture.write_text(json.dumps(data), encoding="utf-8")
        self.restart()
        self.assertEqual(import_new_code()["counts"]["recognized"], 0)
        self.assertEqual(self.refresh("auto")["status"], "started")
        self.assertEqual(import_new_code()["counts"]["recognized"], 1)
        state = self.status()
        self.assertIn("securities", state["retrySources"])
        self.assertIn("北交所沿用", next(row["message"] for row in state["items"] if row["key"] == "securities"))

        self.restart()
        self.assertEqual(import_new_code()["counts"]["recognized"], 1)
        self.assertEqual(self.core.catalog.lookup("000001").name, "平安银行")
        data["securityLists"] = {
            "SZ": "同一交易日已成功，不再读取",
            "SH": "同一交易日已成功，不再读取",
            "BJ": [{"code": "920999", "name": "北交所测试证券", "board": "beijing"}],
        }
        self.fixture.write_text(json.dumps(data), encoding="utf-8")
        self.refresh("retry")
        self.assertIsNotNone(self.core.catalog.lookup("920999"))
        self.assertNotIn("securities", self.status()["retrySources"])
        self.clock.advance(days=1)
        data["securityLists"]["SH"] = [{"code": "600000", "name": "浦发银行", "board": "main"}]
        self.fixture.write_text(json.dumps(data), encoding="utf-8")
        self.refresh()
        self.assertIn("深市沿用2026-11-16名单", next(row["message"] for row in self.status()["items"] if row["key"] == "securities"))
        self.restart()
        self.assertEqual(import_new_code()["counts"]["recognized"], 1)


class ListedSecuritiesSourceTest(unittest.TestCase):
    def test_beijing_reads_only_beijing_a_shares_from_the_disclosure_index(self):
        from dailyscreen_plugin.market.security_sources import ListedSecuritiesSource

        stock_list = [
            {"code": "920025", "category": "A股", "zwjc": "凯达重工"},
            {"code": "001246", "category": "A股", "zwjc": "力勤资源"},
            {"code": "200002", "category": "B股", "zwjc": "万科B"},
            {"code": "920000", "category": "指数", "zwjc": "指数示例"},
        ]
        response = json.dumps({"stockList": stock_list}).encode()
        rows = ListedSecuritiesSource(get=lambda url, timeout: response).security_list(
            "BJ", check_cancelled=lambda: None,
        )
        self.assertEqual([(row.security_id, row.name) for row in rows], [("920025.BJ", "凯达重工")])


class MarketReviewRegressionTest(MarketTestBase):
    def test_retry_keeps_a_stock_without_confirmed_market_status_out_of_the_plan(self):
        data = json.loads(self.fixture.read_text(encoding="utf-8"))
        source = data["series"]["000001.SZ"]
        data["coveredMarkets"] = ["SZ"]
        data["uncoveredMarkets"] = ["SH"]
        data["series"]["300750.SZ"] = {**source, "bars": source["bars"][:-1]}
        data["series"]["600000.SH"]["turnover"] = data["series"]["600000.SH"]["turnover"][:-1]
        self.fixture.write_text(json.dumps(data), encoding="utf-8")
        self.import_codes(["000001", "300750", "600000", "600519"])
        self.refresh("new", securityIds=["000001.SZ", "300750.SZ", "600000.SH"])

        status = self.core.read("market.status", {"stockLimit": 1})
        self.assertEqual(status["coverageCounts"], {"covered": 1, "pending": 2, "unconfirmed": 1})
        self.assertEqual(status["retryCount"], 2)
        self.assertEqual(
            [row["securityId"] for row in status["exceptions"]["unconfirmed"]],
            ["600519.SH"],
        )
        self.assertFalse(status["exceptions"]["unconfirmed"][0]["needsRetry"])
        self.assertEqual(status["stocks"][0]["coverageGroup"], "pending")
        second_pending = self.core.read(
            "market.status", {"stockLimit": 1, "stockOffset": 1, "stockGroup": "pending"}
        )
        self.assertEqual(second_pending["stocks"], status["exceptions"]["pending"][1:2])
        self.assertFalse(second_pending["stocksHasMore"])
        unconfirmed = self.core.read(
            "market.status", {"stockLimit": 1, "stockOffset": 6, "stockGroup": "unconfirmed"}
        )
        self.assertEqual(unconfirmed["stockGroup"], "unconfirmed")
        self.assertEqual(unconfirmed["stockOffset"], 0)
        self.assertEqual(unconfirmed["stocks"], status["exceptions"]["unconfirmed"])
        self.assertEqual(unconfirmed["coverageCounts"], status["coverageCounts"])

        data["series"]["300750.SZ"] = source
        data["series"]["600000.SH"]["turnover"] = source["turnover"]
        self.fixture.write_text(json.dumps(data), encoding="utf-8")
        retry = self.refresh("retry")
        update = self.core.read("market.update", {"runId": retry["runId"]})
        self.assertEqual({row["securityId"] for row in update["items"]}, {"300750.SZ", "600000.SH"})
        self.assertEqual(self.status()["coverageCounts"], {"covered": 3, "pending": 0, "unconfirmed": 1})
        self.assertEqual(self.status()["retryCount"], 0)

    def test_confirmed_full_day_suspension_counts_as_covered(self):
        build_fixture(self.fixture, omit={"000001.SZ": {date(2026, 11, 13)}})
        data = json.loads(self.fixture.read_text(encoding="utf-8"))
        data["suspensions"] = [{
            "securityId": "000001.SZ", "kind": "continuous",
            "start": "2026-11-13", "end": "2026-11-13", "reason": "固定样本停牌",
        }]
        self.fixture.write_text(json.dumps(data), encoding="utf-8")
        self.import_codes(["000001"])
        self.refresh()
        status = self.status()
        self.assertEqual(status["stocks"][0]["state"], "suspended")
        self.assertEqual(status["coverageCounts"], {"covered": 1, "pending": 0, "unconfirmed": 0})
        self.assertEqual(status["retryCount"], 0)

    def test_second_update_advances_saved_series(self):
        build_fixture(self.fixture, through=date(2026, 11, 12))
        self.import_codes(["000001", "600000"])
        self.refresh()
        first = self.core.read("market.series", {"securityId": "000001.SZ", "limit": 1})
        self.assertEqual(first["latestDate"], "2026-11-12")
        version = first["seriesVersion"]

        # 同一只股票已有行情后再发布新交易日：不能因 artifacts 二次解码而整轮回滚。
        build_fixture(self.fixture, through=date(2026, 11, 13))
        second = self.refresh()
        update = self.core.read("market.update", {"runId": second["runId"]})
        run = update["run"]
        self.assertEqual(run["status"], "success")
        self.assertEqual(run["done"], 2)
        by_security = {item["securityId"]: item for item in update["items"]}
        self.assertEqual(set(by_security), {"000001.SZ", "600000.SH"})
        for security_id, item in by_security.items():
            self.assertEqual(item["status"], "ok", security_id)
            self.assertEqual(item["latestAfter"], "2026-11-13", security_id)
        after = self.core.read("market.series", {"securityId": "000001.SZ", "limit": 1})
        self.assertEqual(after["latestDate"], "2026-11-13")
        self.assertEqual(after["bars"][-1]["date"], "2026-11-13")
        self.assertGreater(after["seriesVersion"], version)
        self.assertEqual(self.status()["pendingCount"], 0)

    def test_refresh_does_not_share_foreground_transaction_connection(self):
        self.import_codes(["000001", "600000"])
        outcome: dict[str, object] = {}

        def run_in_thread() -> None:
            try:
                outcome["result"] = self.core.market.refresh(
                    {"mode": "manual"}, now=self.clock()
                )
            except BaseException as exc:  # 线程里的异常带回主线程断言
                outcome["error"] = exc

        # 前台事务持有写锁时，后台登记必须走自己的连接并等待，而不是复用同一条
        # `BEGIN` 连接触发嵌套事务错误。
        with self.core.storage.transaction():
            thread = threading.Thread(target=run_in_thread)
            thread.start()
            time.sleep(0.3)
        thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertNotIn("error", outcome, outcome.get("error"))
        result = outcome.get("result")
        assert isinstance(result, dict)
        self.assertEqual(result["status"], "started")
        run = self.core.read("market.update", {"runId": result["runId"]})["run"]
        self.assertEqual(run["status"], "success")

    def test_failed_receipt_rolls_back_run_registration(self):
        from dailyscreen_plugin.storage import Storage

        self.import_codes(["000001", "600000"])
        request_id = "market-receipt-atomic"
        command = {"name": "market.refresh", "input": {"mode": "manual"}}
        with mock.patch.object(
            Storage, "record_receipt_in", side_effect=RuntimeError("injected")
        ):
            with self.assertRaises(RuntimeError):
                self.core.execute(request_id, "web-panel", command)
        with self.core.storage.transaction(read_only=True) as conn:
            runs = conn.execute("select count(*) from market_runs").fetchone()[0]
            receipts = conn.execute(
                "select count(*) from receipts where request_id=?", (request_id,)
            ).fetchone()[0]
        self.assertEqual(runs, 0, "回执写失败时轮次登记必须一起回滚")
        self.assertEqual(receipts, 0)

        result = self.core.execute(request_id, "web-panel", command)
        self.assertEqual(result["status"], "committed")
        self.assertEqual(result["result"]["status"], "started")
        with self.core.storage.transaction(read_only=True) as conn:
            runs = conn.execute("select count(*) from market_runs").fetchone()[0]
            targets = conn.execute(
                "select count(*) from market_run_targets where run_id=?",
                (result["result"]["runId"],),
            ).fetchone()[0]
        self.assertEqual(runs, 1, "原请求重放只登记一轮")
        self.assertEqual(targets, 2)
        replayed = self.core.execute(request_id, "web-panel", command)
        self.assertEqual(replayed["status"], "replayed")
        self.assertEqual(replayed["result"]["runId"], result["result"]["runId"])
        with self.core.storage.transaction(read_only=True) as conn:
            runs = conn.execute("select count(*) from market_runs").fetchone()[0]
        self.assertEqual(runs, 1)

    def test_single_update_of_other_security_is_queued_not_reported_as_success(self):
        self.import_codes(["000001", "600000"])
        self.refresh()
        with self.core.storage.transaction() as conn:
            conn.execute(
                "insert into market_runs (run_id, trigger, scope, status, phase, started_at)"
                " values ('active-a','single','single','running','quotes','2026-11-16T08:00:00.000Z')"
            )
            conn.execute(
                "insert into market_run_targets (run_id, security_id) values ('active-a','000001.SZ')"
            )
        command = {"name": "market.refresh", "input": {"mode": "single", "securityId": "600000.SH"}}
        from dailyscreen_plugin.storage import Storage

        with mock.patch.object(Storage, "record_receipt_in", side_effect=RuntimeError("injected")):
            with self.assertRaisesRegex(RuntimeError, "injected"):
                self.core.execute("queued-stock", "web-panel", command)
        with self.core.storage.transaction(read_only=True) as conn:
            self.assertEqual(conn.execute("select count(*) from market_runs where status='queued'").fetchone()[0], 0)
        result = self.core.execute("queued-stock", "web-panel", command)["result"]
        self.assertEqual(result["status"], "queued")
        self.assertNotEqual(result["runId"], "active-a")
        self.assertEqual(result["queuedSecurityIds"], ["600000.SH"])
        duplicate = self.core.execute("queued-stock-again", "web-panel", command)["result"]
        self.assertEqual(duplicate["runId"], result["runId"])
        self.restart()
        replay = self.core.execute("queued-stock", "web-panel", command)
        self.assertEqual(replay["status"], "replayed")
        self.assertEqual(replay["result"]["runId"], result["runId"])
        updated = self.core.read("market.update", {"runId": result["runId"]})
        self.assertEqual(updated["run"]["status"], "success")
        self.assertEqual(updated["run"]["trigger"], "single")
        self.assertEqual(updated["run"]["done"], 1)
        self.assertEqual(
            [(item["securityId"], item["status"], item["latestAfter"]) for item in updated["items"]],
            [("600000.SH", "ok", "2026-11-13")],
        )

    def test_interrupted_new_run_keeps_completed_items_and_target_day(self):
        from dailyscreen_plugin.market import store

        self.import_codes(["000001", "600000"])
        first = self.refresh("single", securityId="000001.SZ")
        saved = self.core.read("market.update", {"runId": first["runId"]})
        run_id = "interrupted-new-two-stocks"
        started_at = saved["run"]["startedAt"]
        with self.core.storage.transaction() as conn:
            store.insert_run(conn, {
                "runId": run_id, "trigger": "new", "scope": "new", "status": "running",
                "phase": "quotes", "targetDate": "2026-11-13", "total": 2, "done": 1,
                "startedAt": started_at,
            })
            store.insert_run_targets(conn, run_id, ["000001.SZ", "600000.SH"])
            store.insert_run_item(conn, run_id, 0, saved["items"][0])

        self.clock.advance(hours=8)
        build_fixture(self.fixture, through=date(2026, 11, 16))
        self.restart()
        update = self.core.read("market.update", {"runId": run_id})
        run = update["run"]
        self.assertEqual((run["status"], run["total"], run["done"], run["skipped"]), ("success", 2, 2, 0))
        self.assertEqual(run["startedAt"], started_at)
        self.assertEqual(run["targetDate"], "2026-11-13")
        self.assertEqual(update["items"][0], saved["items"][0])
        self.assertEqual(update["items"][1]["securityId"], "600000.SH")
        self.assertEqual(update["items"][1]["latestAfter"], "2026-11-13")
        with self.core.storage.transaction(read_only=True) as conn:
            rows = conn.execute(
                "select security_id, position from market_run_items where run_id=? order by position",
                (run_id,),
            )
            self.assertEqual([tuple(row) for row in rows], [("000001.SZ", 0), ("600000.SH", 1)])

    def test_single_refresh_forces_only_the_requested_member(self):
        self.import_codes(["000001", "600000"])
        daily = self.core.market.sources.daily
        with mock.patch.object(daily, "prepare", wraps=daily.prepare) as prepare:
            self.refresh("single", securityId="000001.SZ")
        self.assertEqual(prepare.call_args.kwargs["securities"], ["000001.SZ"])
        self.assertTrue(prepare.call_args.kwargs["force"])

    def test_cancel_during_package_download_stops_before_next_read(self):
        self.import_codes(["000001"])
        market = self.core.market
        def unsupported(url, start, end, timeout):
            raise RangeUnsupported("测试强制整包回退")

        daily = TdxDailySource(self.data_dir, range_http=unsupported, range_retry_delay=0)
        daily.package.write_bytes(b"previous")
        market.sources = replace(market.sources, daily=daily)
        meta = mock.MagicMock()
        meta.__enter__.return_value.status = 200
        meta.__enter__.return_value.read.return_value = b'HSJDAY_SOFT_TIME="2026-11-13"'
        package = mock.MagicMock()
        response = package.__enter__.return_value
        response.status = 200
        response.headers = {"Content-Length": "1000000"}
        reads = []

        def read(size):
            reads.append(size)
            if len(reads) == 1:
                market.cancel({}, now=self.clock())
                return b"partial"
            return b""

        response.read.side_effect = response.read1.side_effect = read
        with mock.patch("urllib.request.urlopen", side_effect=[meta, meta, package]) as open_url:
            result = market.refresh({"mode": "manual"}, now=self.clock())
        run = self.core.read("market.update", {"runId": result["runId"]})["run"]
        self.assertEqual(len(reads), 1, "取消后不得发起下一次网络读取")
        self.assertLessEqual(open_url.call_args.kwargs["timeout"], 10)
        self.assertEqual((run["status"], run["done"]), ("cancelled", 0))
        self.assertEqual(daily.package.read_bytes(), b"previous")
        self.assertFalse((self.data_dir / "hsjday.zip.part").exists())

    def test_cancel_requested_before_update_thread_starts(self):
        self.import_codes(["000001", "600000"])
        self.core.market._run_inline = False
        captured: list[threading.Thread] = []

        class CapturingThread(threading.Thread):
            def start(self) -> None:  # 先不启动，模拟后台线程尚未初始化
                captured.append(self)

        with mock.patch(
            "dailyscreen_plugin.market.service.threading.Thread", CapturingThread
        ):
            result = self.core.market.refresh({"mode": "manual"}, now=self.clock())
        self.assertEqual(result["status"], "started")
        run_id = result["runId"]
        self.assertIn(run_id, self.core.market._cancel_events)
        cancelled = self.core.market.cancel({"runId": run_id}, now=self.clock())
        self.assertEqual(cancelled["status"], "cancelling")
        self.assertTrue(self.core.market._cancel_events[run_id].is_set())

        with (
            mock.patch.object(self.core.market.sources.calendar, "month") as calendar,
            mock.patch.object(self.core.market.sources.status, "snapshot") as snapshots,
        ):
            captured[0].run()
        calendar.assert_not_called()
        snapshots.assert_not_called()
        run = self.core.read("market.update", {"runId": run_id})["run"]
        self.assertEqual(run["status"], "cancelled")
        self.assertEqual(run["done"], 0, "取消请求必须在线程首个采集前生效")

    def test_cancel_mark_and_receipt_commit_together(self):
        from dailyscreen_plugin.storage import Storage

        self.import_codes(["000001", "600000"])
        with self.core.storage.transaction() as conn:
            conn.execute(
                "insert into market_runs (run_id, trigger, scope, status, phase, started_at)"
                " values ('cancel-atomic','manual','manual','running','quotes','2026-11-16T08:00:00.000Z')"
            )
        request_id = "market-cancel-atomic"
        with mock.patch.object(
            Storage, "record_receipt_in", side_effect=RuntimeError("injected")
        ):
            with self.assertRaises(RuntimeError):
                self.core.execute(
                    request_id,
                    "web-panel",
                    {"name": "market.cancel", "input": {"runId": "cancel-atomic"}},
                )
        with self.core.storage.transaction(read_only=True) as conn:
            flag = conn.execute(
                "select cancel_requested from market_runs where run_id='cancel-atomic'"
            ).fetchone()[0]
        self.assertEqual(flag, 0, "回执写失败时取消标记不能单独留下")

        replayed = self.core.execute(
            request_id,
            "web-panel",
            {"name": "market.cancel", "input": {"runId": "cancel-atomic"}},
        )
        self.assertEqual(replayed["result"]["status"], "cancelling")
        with self.core.storage.transaction(read_only=True) as conn:
            flag = conn.execute(
                "select cancel_requested from market_runs where run_id='cancel-atomic'"
            ).fetchone()[0]
        self.assertEqual(flag, 1)

    def test_daily_gap_fails_run_and_retry_fills_it(self):
        build_fixture(
            self.fixture, through=date(2026, 11, 13), omit={"600000.SH": {date(2026, 11, 10)}}
        )
        self.import_codes(["000001", "600000"])
        first = self.refresh()
        run = self.core.read("market.update", {"runId": first["runId"]})
        gap_item = next(item for item in run["items"] if item["securityId"] == "600000.SH")
        self.assertEqual(gap_item["status"], "failed")
        self.assertIn("2026-11-10", gap_item["message"] or "")
        self.assertEqual(run["run"]["status"], "partial")
        status = self.status()
        stock = next(row for row in status["stocks"] if row["securityId"] == "600000.SH")
        self.assertEqual(stock["state"], "pending")
        self.assertIn("2026-11-10", stock["reason"] or "")

        # 完整来源重试：只补这一只，发布后覆盖恢复为完整。
        build_fixture(self.fixture, through=date(2026, 11, 13))
        retry = self.refresh("retry")
        retry_run = self.core.read("market.update", {"runId": retry["runId"]})["run"]
        self.assertEqual(retry_run["total"], 1)
        self.assertEqual(retry_run["status"], "success")
        after = self.core.read("market.series", {"securityId": "600000.SH", "limit": 2})
        self.assertEqual(
            [bar["date"] for bar in after["bars"]], ["2026-11-12", "2026-11-13"]
        )
        self.assertEqual(self.status()["pendingCount"], 0)

    def test_status_and_run_items_are_paged_below_frame_limit(self):
        self.import_codes(["000001", "600000"])
        self.refresh()
        with self.core.storage.transaction() as conn:
            conn.executemany(
                "insert into candidates (candidate_id, security_id, state, queue_order, first_seen_at)"
                " values (?,?,'pending',?, '2026-11-16T00:00:00.000Z')",
                [
                    (f"synthetic-{index}", f"{100000 + index:06d}.SZ", index)
                    for index in range(1, 5552)
                ],
            )
        status = self.status()
        self.assertEqual(status["stockTotal"], 5553)
        self.assertEqual(len(status["stocks"]), 200)
        self.assertTrue(status["stocksHasMore"])
        self.assertLess(
            len(json.dumps(status, ensure_ascii=False).encode("utf-8")),
            protocol.MAX_FRAME_BYTES,
            "数据中心状态响应必须小于一帧 JSONL 上限",
        )
        second = self.core.read(
            "market.status", {"stockLimit": 1, "stockOffset": 1}
        )
        self.assertEqual(second["stockTotal"], 5553)
        self.assertEqual(len(second["stocks"]), 1)
        self.assertNotEqual(second["stocks"][0]["securityId"], status["stocks"][0]["securityId"])

        update = self.core.read("market.update", {"itemLimit": 1, "itemOffset": 0})
        self.assertEqual(update["itemTotal"], 2)
        self.assertEqual(len(update["items"]), 1)
        self.assertTrue(update["itemsHasMore"])
        tail = self.core.read("market.update", {"itemLimit": 1, "itemOffset": 1})
        self.assertFalse(tail["itemsHasMore"])
        self.assertNotEqual(tail["items"][0]["securityId"], update["items"][0]["securityId"])

    def test_daily_cursor_does_not_skip_a_day(self):
        self.import_codes(["000001", "600000"])
        self.refresh()
        latest = self.core.read("market.series", {"securityId": "000001.SZ", "limit": 3})
        self.assertEqual(latest["bars"][-1]["date"], "2026-11-13")
        earlier = self.core.read(
            "market.series",
            {"securityId": "000001.SZ", "limit": 3, "before": latest["nextBefore"]},
        )
        self.assertEqual(earlier["bars"][-1]["date"], "2026-11-10")
        self.assertLess(earlier["bars"][-1]["date"], latest["bars"][0]["date"])

    def test_statistics_coverage_includes_first_and_last_missing_days(self):
        build_fixture(
            self.fixture,
            through=date(2026, 11, 13),
            omit={"600000.SH": {date(2026, 11, 10), date(2026, 11, 13)}},
        )
        self.import_codes(["000001", "600000"])
        self.refresh()
        stats = self.core.read(
            "market.statistics",
            {"securityId": "600000.SH", "start": "2026-11-09", "end": "2026-11-13"},
        )
        self.assertEqual(stats["actualEnd"], "2026-11-12")
        self.assertEqual(stats["coverage"]["expectedDays"], 5)
        self.assertEqual(stats["coverage"]["coveredDays"], 3)
        self.assertEqual(stats["coverage"]["missingDates"], ["2026-11-10", "2026-11-13"])

    def test_turnover_missing_day_is_not_masked_by_suspended_day(self):
        build_fixture(self.fixture, through=date(2026, 11, 13))
        payload = json.loads(self.fixture.read_text(encoding="utf-8"))
        payload["suspensions"] = [
            {
                "securityId": "600000.SH",
                "kind": "continuous",
                "start": "2026-11-11",
                "end": "2026-11-11",
                "reason": "固定样本停牌",
            }
        ]
        self.fixture.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        self.import_codes(["000001", "600000"])
        self.refresh()
        with self.core.storage.transaction() as conn:
            conn.execute(
                "delete from market_turnover where security_id='600000.SH' and trade_date='2026-11-10'"
            )
        status = self.status()
        self.assertEqual(status["turnover"]["pendingCount"], 1)
        self.assertEqual(status["turnover"]["pendingSecurityIds"], ["600000.SH"])
        self.assertEqual(status["retryCount"], 1)
        self.assertTrue(status["stocks"][0]["turnoverPending"])

    def test_turnover_only_failure_is_visible_and_retryable_for_the_stock(self):
        payload = json.loads(self.fixture.read_text(encoding="utf-8"))
        rows = payload["series"]["600000.SH"]["turnover"]
        payload["series"]["600000.SH"]["turnover"] = [
            row for row in rows if row["date"] != "2026-11-10"
        ]
        self.fixture.write_text(json.dumps(payload), encoding="utf-8")
        self.import_codes(["000001", "600000"])
        run_id = self.refresh()["runId"]
        update = self.core.read("market.update", {"runId": run_id})
        self.assertEqual(update["run"]["status"], "partial")
        failed = next(item for item in update["items"] if item["securityId"] == "600000.SH")
        self.assertEqual(failed["status"], "failed")
        self.assertIn("2026-11-10", failed["message"])
        status = self.status()
        self.assertEqual(status["pendingCount"], 0)
        self.assertEqual(status["retryCount"], 1)
        self.assertTrue(status["stocks"][0]["needsRetry"])
        page = self.core.read("market.status", {"stockLimit": 1})
        self.assertEqual(page["coverageCounts"], {"covered": 1, "pending": 1, "unconfirmed": 0})
        self.assertEqual([item["securityId"] for item in page["stocks"]], ["600000.SH"])
        build_fixture(self.fixture)
        retry = self.refresh("retry")
        updated = self.core.read("market.update", {"runId": retry["runId"]})
        self.assertEqual(updated["run"]["status"], "success")
        self.assertEqual([(x["securityId"], x["status"]) for x in updated["items"]], [("600000.SH", "ok")])
        self.assertEqual(self.status()["retryCount"], 0)

    def test_retry_repairs_failed_shared_sources_without_refetching_covered_stocks(self):
        self.import_codes(["000001"])
        self.refresh()
        fixture = json.loads(self.fixture.read_text(encoding="utf-8"))
        for error_key, source in (("statusError", "marketStatus"), ("calendarError", "calendar")):
            with self.subTest(source=source):
                self.fixture.write_text(
                    json.dumps({**fixture, error_key: "固定样本来源失败"}), encoding="utf-8",
                )
                failed = self.refresh()
                update = self.core.read("market.update", {"runId": failed["runId"]})
                self.assertEqual(update["run"]["status"], "partial")
                status = self.status()
                self.assertEqual(status["retryCount"], 0)
                self.assertIn(source, status["retrySources"])
                self.assertEqual(status["coverageCounts"], {"covered": 1, "pending": 0, "unconfirmed": 0})

                self.fixture.write_text(json.dumps(fixture), encoding="utf-8")
                with mock.patch.object(self.core.market.sources.daily, "fetch") as daily:
                    result = self.refresh("retry")
                daily.assert_not_called()
                self.assertEqual(result["status"], "started")
                retried = self.core.read("market.update", {"runId": result["runId"]})
                self.assertEqual(retried["run"]["status"], "success")
                self.assertEqual(retried["items"], [])
                self.assertEqual(self.status()["retrySources"], [])
                self.assertEqual(self.refresh("retry")["status"], "up-to-date")


class MarketPendingFirstTest(MarketTestBase):
    """全量补取先处理待归类股票，再让其余股票在同一个后台轮次继续。"""

    def _add_third_security(self) -> None:
        data = json.loads(self.fixture.read_text(encoding="utf-8"))
        data["series"]["000002.SZ"] = data["series"]["000001.SZ"]
        self.fixture.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

    def _set_state(self, security_id: str, state: str) -> None:
        with self.core.storage.transaction() as conn:
            conn.execute(
                "update candidates set state=? where security_id=?", (state, security_id)
            )

    def test_priority_signal_is_visible_before_remaining_download(self):
        self.import_codes(["000001", "600000"])
        self._set_state("000001.SZ", "dismissed")
        daily = self.core.market.sources.daily
        prepare = daily.prepare
        seen = []

        def observe(*args, **kwargs):
            seen.append(self.status()["lastRun"])
            return prepare(*args, **kwargs)

        with mock.patch.object(daily, "prepare", side_effect=observe):
            self.refresh()
        self.assertEqual(len(seen), 2)
        self.assertNotIn("priorityPublished", seen[0])
        self.assertEqual(seen[1]["status"], "running")
        self.assertEqual(seen[1]["done"], 1)
        self.assertEqual(seen[1]["priorityPublished"], ["600000.SH"])
        self.assertNotIn("priorityPublished", self.status()["lastRun"])

    def test_manual_update_prepares_pending_classification_stocks_first(self):
        self._add_third_security()
        self.import_codes(["000001", "000002", "600000"])
        # 待决定和稍后处理都属于待归类；已归类的 000001 即使代码更靠前也排在后面。
        self._set_state("000001.SZ", "dismissed")
        self._set_state("600000.SH", "later")
        daily = self.core.market.sources.daily
        original_fetch = daily.fetch
        fetched: list[str] = []

        def record_fetch(**kwargs):
            fetched.append(f"{kwargs['code']}.{kwargs['exchange']}")
            return original_fetch(**kwargs)

        with (
            mock.patch.object(daily, "prepare", wraps=daily.prepare) as prepare,
            mock.patch.object(daily, "fetch", side_effect=record_fetch),
        ):
            result = self.refresh()
        self.assertEqual(
            [call.kwargs["securities"] for call in prepare.call_args_list],
            [["000002.SZ", "600000.SH"], ["000001.SZ"]],
        )
        self.assertEqual(fetched, ["000002.SZ", "600000.SH", "000001.SZ"])
        update = self.core.read("market.update", {"runId": result["runId"]})
        self.assertEqual(update["run"]["status"], "success")
        self.assertEqual((update["run"]["done"], update["run"]["total"]), (3, 3))
        self.assertEqual([item["securityId"] for item in update["items"]], fetched)

    def test_auto_update_uses_the_same_pending_first_batches(self):
        build_fixture(self.fixture, through=date(2026, 11, 16))
        self._add_third_security()
        self.import_codes(["000001", "000002", "600000"])
        self._set_state("000001.SZ", "observed")
        self._set_state("000002.SZ", "pending")
        self._set_state("600000.SH", "later")
        self.clock.value = beijing("2026-11-16T17:00:00+08:00")
        daily = self.core.market.sources.daily
        with mock.patch.object(daily, "prepare", wraps=daily.prepare) as prepare:
            result = self.refresh("auto")
        self.assertEqual(result["status"], "started")
        self.assertEqual(
            [call.kwargs["securities"] for call in prepare.call_args_list],
            [["000002.SZ", "600000.SH"], ["000001.SZ"]],
        )
        update = self.core.read("market.update", {"runId": result["runId"]})
        self.assertEqual(update["run"]["status"], "success")
        self.assertEqual(update["run"]["done"], 3)

    def test_retry_update_uses_pending_first_batches(self):
        build_fixture(self.fixture, fail={"000001.SZ", "600000.SH"})
        self._add_third_security()
        self.import_codes(["000001", "000002", "600000"])
        failed = self.core.read("market.update", {"runId": self.refresh()["runId"]})
        self.assertEqual(
            (failed["run"]["status"], failed["run"]["done"], failed["run"]["failed"]),
            ("failed", 3, 3),
        )

        # 重试的候选顺序是 000001、000002、600000；待归类目标仍须先于已归类目标。
        self._set_state("000001.SZ", "dismissed")
        self._set_state("000002.SZ", "pending")
        self._set_state("600000.SH", "later")
        build_fixture(self.fixture)
        self._add_third_security()
        daily = self.core.market.sources.daily
        original_fetch = daily.fetch
        fetched: list[str] = []

        def record_fetch(**kwargs):
            fetched.append(f"{kwargs['code']}.{kwargs['exchange']}")
            return original_fetch(**kwargs)

        with (
            mock.patch.object(daily, "prepare", wraps=daily.prepare) as prepare,
            mock.patch.object(daily, "fetch", side_effect=record_fetch),
        ):
            result = self.refresh("retry")
        self.assertEqual(
            [call.kwargs["securities"] for call in prepare.call_args_list],
            [["000002.SZ", "600000.SH"], ["000001.SZ"]],
        )
        self.assertEqual(fetched, ["000002.SZ", "600000.SH", "000001.SZ"])
        update = self.core.read("market.update", {"runId": result["runId"]})
        self.assertEqual(update["run"]["status"], "success")
        self.assertEqual((update["run"]["done"], update["run"]["total"]), (3, 3))
        self.assertEqual([item["securityId"] for item in update["items"]], fetched)

    def test_cancel_after_priority_batch_leaves_remaining_stocks_unstarted(self):
        self._add_third_security()
        self.import_codes(["000001", "000002", "600000"])
        self._set_state("000001.SZ", "dismissed")
        self._set_state("600000.SH", "later")
        daily = self.core.market.sources.daily
        original_fetch = daily.fetch
        fetched: list[str] = []

        def fetch_then_cancel(**kwargs):
            security_id = f"{kwargs['code']}.{kwargs['exchange']}"
            fetched.append(security_id)
            capture = original_fetch(**kwargs)
            if security_id == "600000.SH":
                self.core.market.cancel({}, now=self.clock())
            return capture

        with (
            mock.patch.object(daily, "prepare", wraps=daily.prepare) as prepare,
            mock.patch.object(daily, "fetch", side_effect=fetch_then_cancel),
        ):
            result = self.refresh()
        self.assertEqual(
            [call.kwargs["securities"] for call in prepare.call_args_list],
            [["000002.SZ", "600000.SH"]],
        )
        self.assertEqual(fetched, ["000002.SZ", "600000.SH"])
        update = self.core.read("market.update", {"runId": result["runId"]})
        self.assertEqual(
            (update["run"]["status"], update["run"]["done"], update["run"]["total"]),
            ("cancelled", 2, 3),
        )
        self.assertEqual([item["securityId"] for item in update["items"]], fetched)

    def test_prepare_failure_in_priority_batch_does_not_leak_to_the_remaining_batch(self):
        self._add_third_security()
        self.import_codes(["000001", "000002", "600000"])
        self._set_state("000001.SZ", "dismissed")
        self._set_state("600000.SH", "later")
        daily = self.core.market.sources.daily
        original_prepare = daily.prepare
        original_fetch = daily.fetch
        prepared: list[list[str]] = []
        fetched: list[str] = []

        def prepare_first_batch_without_package(target, **kwargs):
            prepared.append(list(kwargs["securities"]))
            if len(prepared) == 1:
                raise RuntimeError("首日包准备失败（注入）")
            return original_prepare(target, **kwargs)

        def record_fetch(**kwargs):
            fetched.append(f"{kwargs['code']}.{kwargs['exchange']}")
            return original_fetch(**kwargs)

        with (
            mock.patch.object(
                daily, "prepare", side_effect=prepare_first_batch_without_package
            ),
            mock.patch.object(daily, "fetch", side_effect=record_fetch),
        ):
            result = self.refresh()
        self.assertEqual(
            prepared, [["000002.SZ", "600000.SH"], ["000001.SZ"]]
        )
        self.assertEqual(fetched, ["000002.SZ", "600000.SH", "000001.SZ"])
        update = self.core.read("market.update", {"runId": result["runId"]})
        self.assertEqual(update["run"]["status"], "success")
        self.assertEqual((update["run"]["done"], update["run"]["total"]), (3, 3))
        self.assertEqual([item["status"] for item in update["items"]], ["ok"] * 3)
        self.assertTrue(
            all("使用已校验缓存" in item["message"] for item in update["items"][:2])
        )
        self.assertNotIn("使用已校验缓存", update["items"][2]["message"] or "")

    def test_explicit_new_security_list_keeps_its_requested_order(self):
        self._add_third_security()
        self.import_codes(["000001", "000002", "600000"])
        self._set_state("000001.SZ", "dismissed")
        daily = self.core.market.sources.daily
        with mock.patch.object(daily, "prepare", wraps=daily.prepare) as prepare:
            self.refresh("new", securityIds=["000001.SZ", "600000.SH"])
        self.assertEqual(
            [call.kwargs["securities"] for call in prepare.call_args_list],
            [["000001.SZ", "600000.SH"]],
        )


class MarketValidationTest(MarketTestBase):
    def test_series_rejects_unknown_period_and_bad_dates(self):
        from dailyscreen_plugin.core import CoreError

        self.import_codes(["000001"])
        with self.assertRaises(CoreError):
            self.core.read(
                "market.series", {"securityId": "000001.SZ", "period": "quarter"}
            )
        with self.assertRaises(CoreError):
            self.core.read(
                "market.statistics", {"securityId": "000001.SZ", "start": "2026-11-10", "end": "2026-11-01"}
            )

    def test_single_update_requires_imported_security(self):
        from dailyscreen_plugin.core import CoreError

        self.import_codes(["000001"])
        with self.assertRaises(CoreError):
            self.refresh("single", securityId="600519.SH")


def legacy_daily_page(conn, security_id, start, end, limit):
    """旧版整段读取：把窗口定位退回「从请求起点读全量」，作为等价基线。

    工单 03d 要求同一快照下对照旧版与新版。这里不改产品代码的分支，只在测试里
    让装载读完整区间，后续复权、聚合、窗口与换手率映射仍走同一实现。
    """
    from dailyscreen_plugin.market import store

    rows = store.raw_bars(conn, security_id, start=start, end=end)
    first = rows[0].trade_date if rows else None
    return store.DailyPage(len(rows), first, first if first is not None else start)


class SeriesWindowEquivalenceTest(MarketTestBase):
    """工单 03d：按窗口读取与旧版整段读取逐字段等价（同一快照、同一入口）。"""

    fixture_kwargs = {
        "start": date(2024, 1, 2),
        # 停牌窗口：日历仍有交易日，但该股没有日线，聚合与「前一根」都不能补。
        "omit": {"000001.SZ": {date(2025, 6, 2), date(2025, 6, 3), date(2025, 6, 4)}},
    }

    def setUp(self) -> None:
        super().setUp()
        self.import_codes(["000001", "600000"])
        self.refresh()

    def legacy(self, query: dict) -> dict:
        from dailyscreen_plugin.market import store

        with mock.patch.object(store, "daily_page", legacy_daily_page):
            return self.core.read("market.series", dict(query))

    def assert_equivalent(self, query: dict) -> dict:
        page = self.core.read("market.series", dict(query))
        reference = self.legacy(query)
        # 逐字段比较整份响应：交易日、开高低收、量额、换手率、空值、前一根、
        # 总量、版本、时效与下一页游标都必须在同一快照上一致。
        self.assertEqual(page, reference)
        return page

    def test_day_windows_match_legacy_for_adjustments_and_ranges(self):
        for adjust in ("qfq", "raw"):
            for bounds in (
                {},
                {"before": "2026-09-01"},
                {"start": "2025-01-02", "before": "2026-03-02"},
            ):
                for limit in (1, 5, 250, 400, 401, 600):
                    query = {
                        "securityId": "000001.SZ",
                        "period": "day",
                        "adjust": adjust,
                        "limit": limit,
                        **bounds,
                    }
                    with self.subTest(adjust=adjust, bounds=bounds, limit=limit):
                        self.assert_equivalent(query)

    def test_day_window_boundary_matches_full_history(self):
        full = self.core.read(
            "market.series",
            {"securityId": "000001.SZ", "period": "day", "adjust": "qfq", "limit": 1000},
        )
        self.assertGreater(full["total"], 600)
        page = self.core.read(
            "market.series",
            {"securityId": "000001.SZ", "period": "day", "adjust": "qfq", "limit": 400},
        )
        self.assertEqual(page["total"], full["total"])
        self.assertEqual(page["bars"], full["bars"][-400:])
        self.assertTrue(page["earlierAvailable"])
        self.assertEqual(page["previousBarDate"], full["bars"][-401]["date"])
        self.assertEqual(page["nextBefore"], page["bars"][0]["date"])

        everything = self.core.read(
            "market.series",
            {"securityId": "000001.SZ", "period": "day", "adjust": "qfq", "limit": 1000},
        )
        self.assertEqual(everything["bars"], full["bars"])
        self.assertFalse(everything["earlierAvailable"])
        self.assertIsNone(everything["previousBarDate"])

    def test_week_and_month_windows_keep_full_period_aggregation(self):
        for period in ("week", "month"):
            for adjust in ("qfq", "raw"):
                for bounds in ({}, {"before": "2026-08-01"}, {"start": "2024-06-03", "before": "2026-02-02"}):
                    full = self.core.read("market.series", {
                        "securityId": "000001.SZ", "period": period, "adjust": adjust,
                        "limit": 1000, **bounds,
                    })
                    for limit in (1, 3, 10, 50):
                        query = {
                            "securityId": "000001.SZ", "period": period, "adjust": adjust,
                            "limit": limit, **bounds,
                        }
                        with self.subTest(period=period, adjust=adjust, bounds=bounds, limit=limit):
                            page = self.assert_equivalent(query)
                            self.assertEqual(page["bars"], full["bars"][-limit:])
                            self.assertEqual(page["total"], full["total"])
                            self.assertEqual(
                                page["earlierAvailable"], full["total"] > limit,
                                "周/月线按完整周期聚合后判断是否还有更早周期",
                            )
                            if page["earlierAvailable"]:
                                self.assertEqual(page["previousBarDate"], full["bars"][-limit - 1]["date"])

    def test_history_paging_chain_reconstructs_the_same_bars_once(self):
        full = self.core.read(
            "market.series",
            {"securityId": "000001.SZ", "period": "day", "adjust": "qfq", "limit": 1000},
        )
        self.assertGreater(full["total"], 600)
        collected: list[dict] = []
        before: str | None = None
        pages = 0
        while True:
            query = {
                "securityId": "000001.SZ", "period": "day", "adjust": "qfq",
                "limit": 100, **({"before": before} if before is not None else {}),
            }
            page = self.assert_equivalent(query)
            pages += 1
            collected = page["bars"] + collected
            if not page["earlierAvailable"]:
                break
            before = page["nextBefore"]
            self.assertIsNotNone(before)
            self.assertLess(pages, 20, "分页链应当终止")
        self.assertEqual(pages, 8)
        self.assertEqual(collected, full["bars"])
        dates = [bar["date"] for bar in collected]
        self.assertEqual(dates, sorted(set(dates)), "跨页拼接不重复、不遗漏、按日期升序")

    def test_suspension_factor_and_missing_turnover_are_preserved(self):
        query = {
            "securityId": "000001.SZ", "period": "day", "adjust": "qfq",
            "start": "2025-01-02", "limit": 400,
        }
        page = self.assert_equivalent(query)
        dates = [bar["date"] for bar in page["bars"]]
        self.assertNotIn("2025-06-02", dates, "停牌日没有补出日线")
        self.assertNotIn("2025-06-03", dates)
        self.assertNotIn("2025-06-04", dates)
        self.assertEqual(len(dates), len(set(dates)))

        raw = self.core.read("market.series", {**query, "adjust": "raw"})
        qfq_by_date = {bar["date"]: bar for bar in page["bars"]}
        raw_by_date = {bar["date"]: bar for bar in raw["bars"]}
        before_factor = [day for day in dates if day < "2026-06-01"][-1]
        after_factor = [day for day in dates if day >= "2026-06-01"][0]
        # 锚点取最新一根的因子 2.0：更早的 1.0 区间按 anchor/factor 放大两倍。
        self.assertAlmostEqual(
            qfq_by_date[before_factor]["close"], raw_by_date[before_factor]["close"] * 2.0, places=2,
        )
        self.assertAlmostEqual(
            qfq_by_date[after_factor]["close"], raw_by_date[after_factor]["close"], places=2,
        )
        # 换手率只保存最近 20 个交易日；其余 K 线保留空值，不用 0 补。
        self.assertIsNone(qfq_by_date[before_factor]["turnoverPct"])
        self.assertIsNotNone(qfq_by_date[dates[-1]]["turnoverPct"])

    def test_short_ranges_keep_actual_length(self):
        short = self.assert_equivalent({
            "securityId": "000001.SZ", "period": "day", "adjust": "qfq",
            "start": "2026-11-02", "limit": 400,
        })
        self.assertLess(len(short["bars"]), 400)
        self.assertGreater(len(short["bars"]), 0)
        self.assertEqual(short["total"], len(short["bars"]))
        self.assertFalse(short["earlierAvailable"])

        empty = self.assert_equivalent({
            "securityId": "000001.SZ", "period": "day", "adjust": "qfq",
            "start": "2023-01-02", "before": "2023-02-01", "limit": 400,
        })
        self.assertFalse(empty["available"])
        self.assertEqual(empty["bars"], [])
        self.assertEqual(empty["total"], 0)
        self.assertFalse(empty["earlierAvailable"])
        self.assertIsNone(empty["previousBarDate"])


class ExactRootWindowTest(MarketTestBase):
    """400 根与 401 根样本：前者没有更早数据，后者刚好还能再取 1 根。"""

    fixture_kwargs = {
        "start": date(2024, 1, 2),
        "counts": {"000001.SZ": 400, "600000.SH": 401},
    }

    def setUp(self) -> None:
        super().setUp()
        self.import_codes(["000001", "600000"])
        self.refresh()

    def read(self, security_id: str, limit: int) -> dict:
        return self.core.read(
            "market.series",
            {"securityId": security_id, "period": "day", "adjust": "qfq", "limit": limit},
        )

    def test_400_roots_reads_exactly_400_without_earlier(self):
        page = self.read("000001.SZ", 400)
        self.assertEqual(page["total"], 400)
        self.assertEqual(len(page["bars"]), 400)
        self.assertFalse(page["earlierAvailable"])
        self.assertIsNone(page["previousBarDate"])
        self.assertEqual(page["nextBefore"], page["bars"][0]["date"])

    def test_401_roots_reads_latest_400_and_exactly_one_earlier(self):
        full = self.read("600000.SH", 1000)
        self.assertEqual(full["total"], 401)
        page = self.read("600000.SH", 400)
        self.assertEqual(page["total"], 401)
        self.assertEqual(len(page["bars"]), 400)
        self.assertTrue(page["earlierAvailable"])
        self.assertEqual(page["bars"], full["bars"][-400:])
        self.assertEqual(page["previousBarDate"], full["bars"][0]["date"])
        self.assertEqual(page["nextBefore"], page["bars"][0]["date"])

        # 再读更早一页只补 1 根，不重复也不遗漏。
        earlier = self.core.read("market.series", {
            "securityId": "600000.SH", "period": "day", "adjust": "qfq",
            "limit": 400, "before": page["nextBefore"],
        })
        self.assertEqual(earlier["bars"], full["bars"][:1])
        self.assertFalse(earlier["earlierAvailable"])

    def test_exact_root_windows_match_legacy(self):
        from dailyscreen_plugin.market import store

        for security_id in ("000001.SZ", "600000.SH"):
            for limit in (1, 399, 400, 401):
                query = {"securityId": security_id, "period": "day", "adjust": "qfq", "limit": limit}
                page = self.core.read("market.series", dict(query))
                with mock.patch.object(store, "daily_page", legacy_daily_page):
                    reference = self.core.read("market.series", dict(query))
                self.assertEqual(page, reference)


if __name__ == "__main__":
    unittest.main()

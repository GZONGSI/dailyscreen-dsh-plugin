"""行情更新、覆盖、图表序列与统计的行为测试。

状态经正式导入发布候选后，用固定时钟与固定样本来源走同一更新流程；期望值是
手写字面量。生产来源的联网核对不在本文件内（见工单 03 验收记录）。
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from datetime import date, datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dailyscreen_plugin.core import Core  # noqa: E402
from dailyscreen_plugin.market.calendar import automatic_slot  # noqa: E402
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
    through: date = date(2026, 11, 13),
    fail: set[str] | None = None,
    omit: dict[str, set[date]] | None = None,
) -> None:
    """生成与生产响应同形的固定样本：日线、因子、换手率、日历与停复牌。"""
    fail = fail or set()
    omit = omit or {}
    bars_days = trade_days(date(2026, 1, 5), through)
    series = {}
    for position, security_id in enumerate(("000001.SZ", "600000.SH")):
        skipped = omit.get(security_id, set())
        rows = []
        for index, day in enumerate(bars_days):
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
            for index, day in enumerate(bars_days)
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


class MarketStatusAndUpdateTest(MarketTestBase):
    def test_status_before_update_reports_fallback_and_unknown_states(self):
        self.import_codes(["000001", "600000"])
        status = self.status()
        self.assertEqual(status["targetTradeDate"], "2026-11-13")
        self.assertEqual(status["targetSource"], "weekday_fallback")
        self.assertFalse(status["calendarAvailable"])
        self.assertEqual(status["scopeCount"], 2)
        self.assertEqual([stock["state"] for stock in status["stocks"]], ["unconfirmed", "unconfirmed"])
        self.assertEqual(status["items"][1]["key"], "calendar")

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

        # 恢复来源后「重试未完成项」只应处理失败/未完成的这一只，而不是全范围重抓。
        build_fixture(self.fixture)
        retry = self.refresh("retry")
        retry_run = self.core.read("market.update", {"runId": retry["runId"]})["run"]
        self.assertIn(retry_run["status"], ("success", "partial"))
        self.assertLessEqual(retry_run["total"], 1)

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


if __name__ == "__main__":
    unittest.main()

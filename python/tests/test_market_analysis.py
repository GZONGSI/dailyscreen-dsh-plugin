"""一次性只读分析的读取测试：日线窗口、区间统计与覆盖来自同一份已保存行情。

期望值来自 `test_market_service.build_fixture` 的固定样本：日线从 2026-01-05 到
2026-11-13 共 207 个交易日，000001.SZ 收盘价从 10.00 起每个交易日 +0.01（成交量
1000 手起每日 +1）；前复权锚点是 2026-11-13 生效的因子 2.0，因此 2026-06-01 之前
的收盘价翻倍（首根 20.00）。换手率只保存最近 20 个交易日（2026-10-19 起），交易日
历只缓存按三榜前史补齐的五个月（2026-07 至 2026-11）。读取不触发更新、不写库。
"""

from __future__ import annotations

import sys
import unittest
from datetime import date
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dailyscreen_plugin import protocol  # noqa: E402
from dailyscreen_plugin.core import CoreError  # noqa: E402
from dailyscreen_plugin.market.models import MarketDataError  # noqa: E402
from test_market_service import MarketTestBase, build_fixture  # noqa: E402

FIRST_DAY = "2026-01-05"
LAST_DAY = "2026-11-13"
TOTAL_BARS = 207


class MarketAnalysisReadTest(MarketTestBase):
    def analysis(self, **payload) -> dict:
        return self.core.read("market.analysis", payload)

    def test_analysis_returns_window_statistics_and_coverage_together(self):
        self.import_codes(["000001"])
        self.refresh()
        result = self.analysis(securityId="000001.SZ")

        self.assertTrue(result["available"])
        self.assertIsNone(result["reason"])
        self.assertEqual(result["securityId"], "000001.SZ")
        self.assertEqual(result["code"], "000001")
        self.assertEqual(result["exchange"], "SZ")
        self.assertEqual(result["name"], "平安银行")
        self.assertEqual(result["adjust"], "qfq")
        self.assertEqual(result["adjustLabel"], "前复权")
        self.assertEqual(result["period"], "day")
        self.assertEqual(result["requested"], {"start": None, "end": None})
        # 未指定日期时与工作台区间统计采用同一默认范围（缓存日历能完整判定的
        # 最早月份到最新已保存日），而不是统计全部历史。
        self.assertEqual(result["applied"], {"start": "2026-07-01", "end": LAST_DAY})
        self.assertEqual(result["actual"], {"start": "2026-07-01", "end": LAST_DAY})
        self.assertEqual(result["source"], "tdx.raw+sina.qfq-factor")
        self.assertEqual(result["turnoverSource"], "fixture.market")
        self.assertGreaterEqual(result["seriesVersion"], 1)
        self.assertEqual(result["firstDate"], FIRST_DAY)
        self.assertEqual(result["latestDate"], LAST_DAY)
        self.assertEqual(result["marketDataAsOf"], LAST_DAY)
        self.assertEqual(result["targetTradeDate"], LAST_DAY)
        self.assertTrue(result["calendarAvailable"])
        self.assertTrue(result["upToDate"])

        self.assertEqual(result["window"]["total"], TOTAL_BARS)
        self.assertEqual(result["window"]["returned"], TOTAL_BARS)
        self.assertEqual(result["window"]["limit"], 250)
        self.assertEqual(result["window"]["actualStart"], FIRST_DAY)
        self.assertEqual(result["window"]["actualEnd"], LAST_DAY)
        self.assertFalse(result["window"]["earlierAvailable"])
        # 与 read_series 同口径：窗口非空就给出当前页首根所属周期的起点游标。
        self.assertEqual(result["window"]["nextBefore"], FIRST_DAY)

        self.assertEqual(len(result["bars"]), TOTAL_BARS)
        self.assertEqual(result["bars"][0]["date"], FIRST_DAY)
        # 锚点因子 2.0：2026-06-01 之前的原始收盘价 10.00 按前复权口径翻倍。
        self.assertEqual(result["bars"][0]["close"], 20.0)
        self.assertEqual(result["bars"][0]["volumeLots"], 1000.0)
        self.assertIsNone(result["bars"][0]["turnoverPct"])
        self.assertEqual(result["bars"][-1]["date"], LAST_DAY)
        self.assertEqual(result["bars"][-1]["close"], 12.06)
        self.assertEqual(result["bars"][-1]["volumeLots"], 1206.0)
        self.assertEqual(result["bars"][-1]["turnoverPct"], 1.6)

        statistics = result["statistics"]
        self.assertEqual(statistics["actualStart"], "2026-07-01")
        self.assertEqual(statistics["actualEnd"], LAST_DAY)
        self.assertEqual(statistics["metrics"]["barCount"], 91)
        self.assertEqual(statistics["metrics"]["endClose"], 12.06)
        # 覆盖按已缓存交易日历判定：2026-07 至 2026-11 是完整月份。
        coverage = statistics["coverage"]
        self.assertTrue(coverage["calendarCovered"])
        self.assertEqual(coverage["calendarFrom"], "2026-07-01")
        self.assertEqual(coverage["calendarTo"], "2026-11-30")
        self.assertEqual(coverage["expectedDays"], 91)
        self.assertEqual(coverage["coveredDays"], 91)
        self.assertEqual(coverage["missingDays"], 0)
        self.assertEqual(coverage["turnoverCoveredDays"], 20)
        self.assertEqual(coverage["turnoverExpectedDays"], 91)
        self.assertFalse(any("交易日历只覆盖" in reason for reason in result["reasons"]))
        self.assertTrue(any("换手率只保存最近" in reason for reason in result["reasons"]))
        self.assertEqual(result["reasons"], [statistics["reason"]])

    def test_default_statistics_match_workbench_statistics(self):
        """没有日期参数时，Agent 看到的统计必须与工作台同一个默认口径。"""
        self.import_codes(["000001"])
        self.refresh()
        analysis = self.analysis(securityId="000001.SZ")
        workbench = self.core.read("market.statistics", {"securityId": "000001.SZ"})

        self.assertEqual(analysis["statistics"]["metrics"], workbench["metrics"])
        self.assertEqual(analysis["statistics"]["actualStart"], workbench["actualStart"])
        self.assertEqual(analysis["statistics"]["actualEnd"], workbench["actualEnd"])
        self.assertEqual(
            analysis["statistics"]["coverage"]["expectedDays"],
            workbench["coverage"]["expectedDays"],
        )
        self.assertEqual(
            analysis["statistics"]["coverage"]["missingDates"],
            workbench["coverage"]["missingDates"],
        )
        self.assertEqual(analysis["actual"], {
            "start": workbench["actualStart"],
            "end": workbench["actualEnd"],
        })
        # 行情截至日描述本次采用范围，不是证券在全历史上的最新日。
        self.assertEqual(analysis["marketDataAsOf"], workbench["actualEnd"])

    def test_range_outside_saved_market_data_is_unavailable_without_as_of(self):
        self.import_codes(["000001"])
        self.refresh()
        result = self.analysis(
            securityId="000001.SZ", start="2025-01-01", end="2025-06-01"
        )

        self.assertFalse(result["available"])
        self.assertIsNone(result["marketDataAsOf"])
        self.assertEqual(result["bars"], [])
        self.assertEqual(result["actual"], {"start": None, "end": None})
        self.assertIsNone(result["statistics"]["metrics"])
        self.assertTrue(result["reason"])

    def test_pagination_uses_exclusive_cursor_and_keeps_total_and_statistics(self):
        self.import_codes(["000001"])
        self.refresh()
        first = self.analysis(securityId="000001.SZ", limit=3)
        self.assertEqual(
            [bar["date"] for bar in first["bars"]],
            ["2026-11-11", "2026-11-12", "2026-11-13"],
        )
        self.assertEqual(first["window"]["returned"], 3)
        self.assertEqual(first["window"]["total"], TOTAL_BARS)
        self.assertEqual(first["window"]["actualStart"], "2026-11-11")
        self.assertTrue(first["window"]["earlierAvailable"])
        self.assertEqual(first["window"]["nextBefore"], "2026-11-11")

        second = self.analysis(
            securityId="000001.SZ", limit=3, before=first["window"]["nextBefore"]
        )
        self.assertEqual(
            [bar["date"] for bar in second["bars"]],
            ["2026-11-06", "2026-11-09", "2026-11-10"],
        )
        self.assertLess(second["bars"][-1]["date"], first["bars"][0]["date"])
        self.assertFalse(
            {bar["date"] for bar in second["bars"]}
            & {bar["date"] for bar in first["bars"]},
            "排他游标分页不应出现重复 K 线",
        )
        self.assertTrue(second["window"]["earlierAvailable"])
        self.assertEqual(second["window"]["nextBefore"], "2026-11-06")
        # 游标只移动窗口：请求范围、总数与区间统计不因分页变化。
        self.assertEqual(second["window"]["total"], first["window"]["total"])
        self.assertEqual(second["requested"], first["requested"])
        self.assertEqual(second["applied"], first["applied"])
        self.assertEqual(second["actual"], first["actual"])
        self.assertEqual(second["statistics"], first["statistics"])

    def test_partial_coverage_reports_missing_dates_without_fill(self):
        build_fixture(self.fixture, omit={"600000.SH": {date(2026, 11, 10)}})
        self.import_codes(["000001", "600000"])
        self.refresh()
        result = self.analysis(
            securityId="600000.SH", start="2026-11-09", end="2026-11-13"
        )

        self.assertTrue(result["available"])
        self.assertEqual(result["requested"], {"start": "2026-11-09", "end": "2026-11-13"})
        self.assertEqual(result["applied"], {"start": "2026-11-09", "end": "2026-11-13"})
        self.assertEqual(result["actual"], {"start": "2026-11-09", "end": "2026-11-13"})
        self.assertEqual(
            [bar["date"] for bar in result["bars"]],
            ["2026-11-09", "2026-11-11", "2026-11-12", "2026-11-13"],
        )
        self.assertNotIn("2026-11-10", [bar["date"] for bar in result["bars"]])
        self.assertEqual(result["bars"][0]["close"], 13.02)

        coverage = result["statistics"]["coverage"]
        self.assertEqual(coverage["expectedDays"], 5)
        self.assertEqual(coverage["coveredDays"], 4)
        self.assertGreaterEqual(coverage["missingDays"], 1)
        self.assertEqual(coverage["missingDates"], ["2026-11-10"])
        self.assertTrue(coverage["calendarCovered"])
        self.assertEqual(result["statistics"]["metrics"]["barCount"], 4)
        self.assertIn("缺少已保存行情", result["statistics"]["reason"])
        # 近期缺口与 read_series 的时效判定一致：不能报告已是最新。
        self.assertFalse(result["upToDate"])

    def test_adjustment_failure_keeps_market_data_as_of_null(self):
        """复权失败时没有实际采用的数据，不能把全历史最新日当成截至日。"""
        self.import_codes(["000001"])
        self.refresh()
        with mock.patch(
            "dailyscreen_plugin.market.service.build_qfq",
            side_effect=MarketDataError("因子缺失"),
        ):
            result = self.analysis(
                securityId="000001.SZ", start="2026-10-09", end="2026-10-15"
            )

        self.assertFalse(result["available"])
        self.assertIsNone(result["marketDataAsOf"])
        self.assertEqual(result["actual"], {"start": None, "end": None})
        self.assertEqual(result["applied"], {"start": None, "end": None})
        self.assertEqual(result["bars"], [])
        self.assertIsNone(result["statistics"]["metrics"])
        self.assertIn("无法按前复权口径读取", result["reason"])
        self.assertEqual(result["latestDate"], LAST_DAY)

    def test_security_without_saved_market_data_is_unavailable(self):
        self.import_codes(["600000"])
        result = self.analysis(securityId="600000.SH")

        self.assertFalse(result["available"])
        self.assertTrue(result["reason"])
        self.assertEqual(result["requested"], {"start": None, "end": None})
        for section in ("applied", "actual"):
            self.assertEqual(result[section], {"start": None, "end": None})
        self.assertIsNone(result["source"])
        self.assertIsNone(result["seriesVersion"])
        self.assertIsNone(result["firstDate"])
        self.assertIsNone(result["latestDate"])
        self.assertIsNone(result["marketDataAsOf"])
        self.assertFalse(result["upToDate"])
        self.assertEqual(result["bars"], [])
        self.assertEqual(result["window"]["returned"], 0)
        self.assertEqual(result["window"]["total"], 0)
        self.assertIsNone(result["window"]["actualStart"])
        self.assertIsNone(result["window"]["actualEnd"])
        self.assertIsNone(result["statistics"]["actualStart"])
        self.assertIsNone(result["statistics"]["actualEnd"])
        self.assertIsNone(result["statistics"]["metrics"])
        self.assertEqual(result["statistics"]["coverage"]["missingDates"], [])
        self.assertEqual(
            result["reasons"], [result["reason"], result["statistics"]["reason"]]
        )
        self.assertEqual(result["targetTradeDate"], LAST_DAY)

    def test_read_is_pure_and_does_not_trigger_a_market_update(self):
        self.import_codes(["600000"])
        with (
            mock.patch.object(self.core.market.sources.daily, "prepare") as prepare,
            mock.patch.object(self.core.market.sources.daily, "fetch") as fetch,
        ):
            result = self.analysis(securityId="600000.SH")
        prepare.assert_not_called()
        fetch.assert_not_called()
        self.assertFalse(result["available"])
        self.assertIsNone(self.core.read("market.update")["run"])

    def test_invalid_analysis_input_raises_invalid_input(self):
        self.import_codes(["000001"])
        for payload in (
            {"securityId": "600000"},
            {"securityId": "600000.HK"},
            {"securityId": "000001.SZ", "start": "2026-11-10", "end": "2026-11-01"},
            {"securityId": "000001.SZ", "period": "quarter"},
            {"securityId": "000001.SZ", "start": "2026-13-01"},
            {"securityId": "000001.SZ", "limit": 0},
        ):
            with self.subTest(payload=payload):
                with self.assertRaises(CoreError) as raised:
                    self.core.read("market.analysis", payload)
                self.assertEqual(raised.exception.code, protocol.ERR_INVALID_INPUT)

    def test_analysis_read_kind_is_registered(self):
        # 协议名单与 Core 分派都要认得这个只读种类，Host 才能按名字调用。
        self.assertIn("market.analysis", protocol.READ_KINDS)
        self.import_codes(["000001"])
        self.assertEqual(
            self.analysis(securityId="000001.SZ")["securityId"], "000001.SZ"
        )

    def test_weekly_period_matches_series_read(self):
        self.import_codes(["000001"])
        self.refresh()
        full = self.analysis(securityId="000001.SZ", period="week", limit=1000)
        series = self.core.read(
            "market.series", {"securityId": "000001.SZ", "period": "week", "limit": 1000}
        )
        self.assertEqual(full["period"], "week")
        self.assertEqual(full["bars"], series["bars"])
        self.assertEqual(full["window"]["total"], series["total"])
        self.assertEqual(len(full["bars"]), 44)
        self.assertEqual(full["bars"][-1]["date"], LAST_DAY)
        # 周期聚合后的换手率不能跨日相加，保留 None；统计仍按逐日真实值计算，
        # 且与工作台一样默认采用缓存日历覆盖的最近区间。
        self.assertIsNone(full["bars"][-1]["turnoverPct"])
        self.assertEqual(full["statistics"]["metrics"]["barCount"], 91)
        self.assertEqual(full["applied"], {"start": "2026-07-01", "end": LAST_DAY})

        start = "2026-06-01"
        bounded = self.analysis(
            securityId="000001.SZ", period="week", start=start, limit=1000
        )
        bounded_series = self.core.read(
            "market.series",
            {"securityId": "000001.SZ", "period": "week", "start": start, "limit": 1000},
        )
        self.assertEqual(bounded["bars"], bounded_series["bars"])
        self.assertEqual(bounded["window"]["total"], bounded_series["total"])
        self.assertEqual(bounded["applied"]["start"], start)
        self.assertEqual(bounded["statistics"]["metrics"]["barCount"], TOTAL_BARS - 95)


if __name__ == "__main__":
    unittest.main()

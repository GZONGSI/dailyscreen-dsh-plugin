"""行情序列口径：前复权、周/月聚合成交、分页与统计。

这些是 Market 的业务事实：单位、复权锚点、聚合规则和覆盖口径都在这里固定，
来源适配与界面只消费同一份规范序列。
"""

from __future__ import annotations

import unittest
from datetime import date

from dailyscreen_plugin.market.adjust import build_qfq
from dailyscreen_plugin.market.models import Bar, Factor, MarketDataError, Turnover
from dailyscreen_plugin.market.series import aggregate, window
from dailyscreen_plugin.market.statistics import compute_statistics


def bar(day: str, *, open_: float, high: float, low: float, close: float,
        volume: float = 1000.0, amount: float | None = 1_000_000.0) -> Bar:
    return Bar(
        security_id="600000.SH",
        trade_date=date.fromisoformat(day),
        open=open_,
        high=high,
        low=low,
        close=close,
        volume_lots=volume,
        amount_yuan=amount,
    )


class QfqAdjustmentTest(unittest.TestCase):
    def test_qfq_uses_latest_factor_as_anchor(self):
        bars = [
            bar("2024-01-02", open_=10.0, high=10.4, low=9.8, close=10.0),
            bar("2024-01-03", open_=10.2, high=10.8, low=10.1, close=10.5),
        ]
        factors = [
            Factor(date(2023, 1, 1), 2.0),
            Factor(date(2024, 1, 3), 1.0),
        ]
        adjusted = build_qfq(bars, factors)
        self.assertEqual([item.close for item in adjusted], [5.0, 10.5])
        self.assertEqual([item.open for item in adjusted], [5.0, 10.2])
        self.assertEqual([item.high for item in adjusted], [5.2, 10.8])
        self.assertEqual([item.volume_lots for item in adjusted], [1000.0, 1000.0])
        self.assertEqual([item.amount_yuan for item in adjusted], [1_000_000.0, 1_000_000.0])
        self.assertEqual([item.trade_date for item in adjusted], [date(2024, 1, 2), date(2024, 1, 3)])

    def test_factor_must_cover_first_bar(self):
        bars = [bar("2024-01-02", open_=10.0, high=10.4, low=9.8, close=10.0)]
        factors = [Factor(date(2024, 1, 3), 1.0)]
        with self.assertRaises(MarketDataError):
            build_qfq(bars, factors)

    def test_factor_series_must_be_sorted_unique_positive(self):
        bars = [bar("2024-01-02", open_=10.0, high=10.4, low=9.8, close=10.0)]
        with self.assertRaises(MarketDataError):
            build_qfq(bars, [Factor(date(2024, 1, 3), 1.0), Factor(date(2024, 1, 1), 2.0)])
        with self.assertRaises(MarketDataError):
            build_qfq(bars, [Factor(date(2024, 1, 1), 0.0)])


class PeriodAggregationTest(unittest.TestCase):
    def test_week_groups_by_monday_and_uses_last_trade_date(self):
        bars = [
            bar("2026-11-16", open_=10.0, high=11.0, low=9.9, close=10.5, volume=100.0, amount=1000.0),
            bar("2026-11-17", open_=10.5, high=12.0, low=10.2, close=11.5, volume=200.0, amount=2000.0),
            bar("2026-11-20", open_=11.5, high=11.8, low=9.0, close=9.5, volume=300.0, amount=3000.0),
            bar("2026-11-23", open_=9.6, high=10.0, low=9.4, close=9.9, volume=50.0, amount=500.0),
        ]
        weekly = aggregate(bars, "week")
        self.assertEqual(len(weekly), 2)
        first = weekly[0]
        self.assertEqual(first.trade_date, date(2026, 11, 20))
        self.assertEqual((first.open, first.high, first.low, first.close), (10.0, 12.0, 9.0, 9.5))
        self.assertEqual((first.volume_lots, first.amount_yuan), (600.0, 6000.0))
        self.assertEqual(weekly[1].trade_date, date(2026, 11, 23))

    def test_month_groups_by_calendar_month(self):
        bars = [
            bar("2026-10-30", open_=1.0, high=1.2, low=0.9, close=1.1),
            bar("2026-11-02", open_=1.1, high=1.3, low=1.0, close=1.2),
            bar("2026-11-30", open_=1.2, high=1.4, low=1.1, close=1.3),
        ]
        monthly = aggregate(bars, "month")
        self.assertEqual([item.trade_date for item in monthly], [date(2026, 10, 30), date(2026, 11, 30)])
        self.assertEqual((monthly[1].open, monthly[1].high, monthly[1].low, monthly[1].close),
                         (1.1, 1.4, 1.0, 1.3))

    def test_day_is_identity(self):
        bars = [bar("2026-11-16", open_=1.0, high=1.1, low=0.9, close=1.0)]
        self.assertEqual(aggregate(bars, "day"), bars)

    def test_unknown_period_rejected(self):
        with self.assertRaises(MarketDataError):
            aggregate([], "quarter")


class WindowTest(unittest.TestCase):
    def test_window_returns_last_page_and_earlier_flag(self):
        bars = [bar(f"2026-11-{day:02}", open_=1.0, high=1.0, low=1.0, close=1.0) for day in (10, 11, 12)]
        shown, earlier = window(bars, 2)
        self.assertEqual([item.trade_date.day for item in shown], [11, 12])
        self.assertTrue(earlier)
        shown, earlier = window(bars, 10)
        self.assertEqual(len(shown), 3)
        self.assertFalse(earlier)


class StatisticsTest(unittest.TestCase):
    def test_statistics_make_coverage_and_metrics_explicit(self):
        bars = [
            bar("2026-11-16", open_=10.0, high=11.0, low=9.5, close=10.0, volume=100.0, amount=1000.0),
            bar("2026-11-17", open_=10.0, high=10.8, low=9.8, close=10.5, volume=200.0, amount=2000.0),
            bar("2026-11-19", open_=10.5, high=11.5, low=10.2, close=11.0, volume=300.0, amount=3000.0),
        ]
        turnover = [
            Turnover(date(2026, 11, 16), 1.5),
            Turnover(date(2026, 11, 17), 2.0),
            Turnover(date(2026, 11, 19), 2.5),
        ]
        calendar = [date(2026, 11, 16), date(2026, 11, 17), date(2026, 11, 18), date(2026, 11, 19)]
        result = compute_statistics(
            bars, turnover, calendar,
            requested_start=date(2026, 11, 16), requested_end=date(2026, 11, 20),
        )
        self.assertEqual(result["actualStart"], "2026-11-16")
        self.assertEqual(result["actualEnd"], "2026-11-19")
        self.assertEqual(result["coverage"]["expectedDays"], 4)
        self.assertEqual(result["coverage"]["coveredDays"], 3)
        self.assertEqual(result["coverage"]["missingDates"], ["2026-11-18"])
        self.assertEqual(result["coverage"]["turnoverCoveredDays"], 3)
        self.assertAlmostEqual(result["metrics"]["returnPct"], 10.0)
        self.assertEqual(result["metrics"]["startClose"], 10.0)
        self.assertEqual(result["metrics"]["endClose"], 11.0)
        self.assertEqual(result["metrics"]["high"], 11.5)
        self.assertEqual(result["metrics"]["low"], 9.5)
        self.assertAlmostEqual(result["metrics"]["avgVolumeLots"], 200.0)
        self.assertAlmostEqual(result["metrics"]["avgAmountYuan"], 2000.0)
        self.assertAlmostEqual(result["metrics"]["avgTurnoverPct"], 2.0)

    def test_statistics_without_bars_keeps_missing_semantics(self):
        result = compute_statistics(
            [], [],
            [date(2026, 11, 16), date(2026, 11, 17)],
            requested_start=date(2026, 11, 16), requested_end=date(2026, 11, 17),
        )
        self.assertIsNone(result["metrics"])
        self.assertEqual(result["coverage"]["coveredDays"], 0)
        self.assertEqual(result["coverage"]["missingDates"], ["2026-11-16", "2026-11-17"])
        self.assertIn("没有已保存的行情", result["reason"])


if __name__ == "__main__":
    unittest.main()

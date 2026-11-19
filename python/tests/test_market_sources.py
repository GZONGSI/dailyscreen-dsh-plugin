"""行情来源适配的离线核对：真实响应形状、单位换算与失败语义。

深交所日历使用 Lite 留存的真实 2026-09 月响应（`fixtures/szse-calendar-2026-09.json`，
来源 `https://www.szse.cn/api/report/exchange/onepersistenthour/monthList`）；其余来源
用与实盘同形的合成响应精确覆盖边界。真实联网结果记录在工单 03 验收记录中。
"""

from __future__ import annotations

import io
import json
import struct
import sys
import tempfile
import unittest
import zipfile
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from dailyscreen_plugin.market.models import MarketDataError, MarketSourceError  # noqa: E402
from dailyscreen_plugin.market.sources import (  # noqa: E402
    EastmoneyStatusSource,
    EastmoneyTurnoverSource,
    SzseCalendarSource,
    TdxDailySource,
    TencentTurnoverSource,
    parse_calendar_month,
    parse_day,
    parse_factors,
    parse_suspensions,
)

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def record(day: int, open_: int, high: int, low: int, close: int, amount: float,
           volume: int, reserved: int) -> bytes:
    return struct.pack("<IIIIIfII", day, open_, high, low, close, amount, volume, reserved)


class FactorAndDayParserTest(unittest.TestCase):
    def test_parse_factors_units_and_validation(self):
        payload = 'var sh600519qfq={"total":2,"data":[{"d":"2026-06-26","f":"1.0"},{"d":"2024-06-19","f":"1.5"}]};'
        factors = parse_factors(payload)
        self.assertEqual([item.trade_date for item in factors], [date(2024, 6, 19), date(2026, 6, 26)])
        self.assertEqual([item.factor for item in factors], [1.5, 1.0])
        with self.assertRaises(MarketSourceError):
            parse_factors('var x={"total":2,"data":[{"d":"2026-06-26","f":"1.0"}]};')
        with self.assertRaises(MarketSourceError):
            parse_factors('var x={"total":1,"data":[{"d":"2026-06-26","f":"0"}]};')
        with self.assertRaises(MarketSourceError):
            parse_factors("not-json")

    def test_parse_day_converts_cents_and_lots_and_volume_overflow(self):
        payload = (
            record(20260901, 1168, 1196, 1165, 1192, 1807254400.0, 152316453, 65536)
            + record(20260902, 2345, 2400, 2300, 2380, 1200.5, 123, 0xC36400AB)
        )
        bars = parse_day(payload, date(2026, 9, 1), date(2026, 9, 2))
        self.assertEqual(len(bars), 2)
        first, second = bars
        self.assertEqual((first.open, first.high, first.low, first.close), (11.68, 11.96, 11.65, 11.92))
        self.assertAlmostEqual(first.volume_lots, 1523164.53)
        self.assertAlmostEqual(first.amount_yuan, 1807254400.0)
        # 新编码：低 8 位是成交量的高位，再换算成手。
        self.assertAlmostEqual(second.volume_lots, (123 * 100 + 0xAB) / 100)

    def test_parse_day_rejects_bad_length_and_order(self):
        with self.assertRaises(MarketSourceError):
            parse_day(b"x", date(2026, 9, 1), date(2026, 9, 2))
        payload = record(20260902, 1, 1, 1, 1, 0, 1, 0) + record(20260901, 1, 1, 1, 1, 0, 1, 0)
        with self.assertRaises(MarketSourceError):
            parse_day(payload, date(2026, 9, 1), date(2026, 9, 2))


class TdxPackageTest(unittest.TestCase):
    def _package(self) -> bytes:
        member = (
            record(20261117, 1168, 1196, 1165, 1192, 1807254400.0, 152316453, 65536)
            + record(20261118, 1192, 1200, 1180, 1195, 900000.0, 1000, 0)
        )
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            archive.writestr("sh/lday/sh600519.day", member)
            archive.writestr("sh/lday/sh600000.day", member)
        return buffer.getvalue()

    def test_prepare_uses_version_and_fetch_returns_capture(self):
        package = self._package()

        def http(url: str, timeout: float) -> bytes:
            if "_hsjdayinfo" in url:
                return b'/*modified*/ window.HSJDAY_SOFT_TIME="2026-11-18 15:59:04";'
            if "hsjday.zip" in url:
                return package
            if "qfq.js" in url:
                return b'var sh600519qfq={"total":1,"data":[{"d":"2016-01-01","f":"1.0"}]};'
            raise AssertionError(url)

        with tempfile.TemporaryDirectory() as directory:
            source = TdxDailySource(Path(directory), http=http)
            source.prepare(date(2026, 11, 18))
            manifest = source.manifest()
            self.assertEqual(manifest["date"], "2026-11-18")
            self.assertEqual(manifest["version"], "2026-11-18 15:59:04")
            capture = source.fetch(
                code="600519", exchange="SH",
                start=date(2026, 11, 17), end=date(2026, 11, 18),
            )
            self.assertEqual(capture.source, "tdx.raw+sina.qfq-factor")
            self.assertEqual(len(capture.bars), 2)
            self.assertEqual(capture.bars[0].security_id, "600519.SH")
            self.assertEqual(capture.factors[0].factor, 1.0)

    def test_prepare_rejects_inconsistent_package(self):
        def http(url: str, timeout: float) -> bytes:
            if "_hsjdayinfo" in url:
                return b'window.HSJDAY_SOFT_TIME="2026-11-18 15:59:04";'
            buffer = io.BytesIO()
            with zipfile.ZipFile(buffer, "w") as archive:
                archive.writestr("sh/lday/sh600519.day", record(20200101, 1, 1, 1, 1, 0, 1, 0))
            return buffer.getvalue()

        with tempfile.TemporaryDirectory() as directory:
            source = TdxDailySource(Path(directory), http=http)
            with self.assertRaises(MarketSourceError):
                source.prepare(date(2026, 11, 18))


class CalendarParserTest(unittest.TestCase):
    def test_real_szse_month_payload(self):
        payload = json.loads((FIXTURES / "szse-calendar-2026-09.json").read_text(encoding="utf-8"))
        month = parse_calendar_month(payload, 2026, 9, "szse.monthList")
        self.assertEqual(len(month.trade_dates), 21)
        self.assertIn(date(2026, 9, 21), month.trade_dates)
        self.assertNotIn(date(2026, 9, 25), month.trade_dates)  # 中秋节休市

    def test_calendar_source_uses_month_param(self):
        payload = (FIXTURES / "szse-calendar-2026-09.json").read_bytes()
        seen: list[str] = []

        def http(url: str, timeout: float) -> bytes:
            seen.append(url)
            return payload

        source = SzseCalendarSource(http=http)
        month = source.month(2026, 9)
        self.assertEqual(month.month, "2026-09")
        self.assertIn("month=2026-09", seen[0])

    def test_incomplete_month_is_rejected(self):
        payload = json.loads((FIXTURES / "szse-calendar-2026-09.json").read_text(encoding="utf-8"))
        payload["data"] = payload["data"][:10]
        with self.assertRaises(MarketSourceError):
            parse_calendar_month(payload, 2026, 9, "szse.monthList")


class TencentAndEastmoneyTest(unittest.TestCase):
    def test_tencent_turnover_reads_real_percentage_and_checks_overlap(self):
        seen: list[str] = []

        def http(url: str, timeout: float) -> bytes:
            seen.append(url)
            row = ["2026-11-18", "10.51", "10.49", "10.57", "10.38", "1302189", {}, "0.78", "136298.04", "0.00", "0.00"]
            payload = {"code": 0, "data": {"sh600519": {"day": [row]}}}
            return f"kline_day2026={json.dumps(payload)};".encode()

        source = TencentTurnoverSource(http=http)
        points = source.turnover(code="600519", exchange="SH", start=date(2026, 11, 1), end=date(2026, 11, 19))
        self.assertEqual(len(points), 1)
        self.assertEqual(points[0].pct, 0.78)  # 原始字段已是百分比，不除以 100
        self.assertIn("param=sh600519%2Cday", seen[0])

    def test_eastmoney_turnover_reads_column_10(self):
        def http(url: str, timeout: float) -> bytes:
            row = "2026-11-18,10.51,10.49,10.57,10.38,1302189,1362980400.0,1.2,0.5,0.1,0.78"
            return json.dumps({"rc": 0, "data": {"klines": [row]}}).encode()

        points = EastmoneyTurnoverSource(http=http).turnover(
            code="600519", exchange="SH", start=date(2026, 11, 1), end=date(2026, 11, 19)
        )
        self.assertEqual(len(points), 1)
        self.assertEqual(points[0].pct, 0.78)

    def test_suspension_rows_map_kind_and_market(self):
        payload = {
            "success": True,
            "result": {
                "pages": 1,
                "data": [
                    {
                        "SECURITY_CODE": "600567",
                        "SUSPEND_START_DATE": "2026-11-19 00:00:00",
                        "SUSPEND_END_TIME": None,
                        "SUSPEND_EXPIRE": "连续停牌",
                        "SUSPEND_REASON": "刊登重要公告",
                        "TRADE_MARKET": "上交所主板",
                        "PREDICT_RESUME_DATE": None,
                        "SECUCODE": "600567.SH",
                    },
                    {
                        "SECURITY_CODE": "000001",
                        "SUSPEND_START_DATE": "2026-11-17 00:00:00",
                        "SUSPEND_END_TIME": "2026-11-17 00:00:00",
                        "SUSPEND_EXPIRE": "盘中停牌",
                        "SUSPEND_REASON": "临时停牌",
                        "TRADE_MARKET": "深交所主板",
                        "PREDICT_RESUME_DATE": None,
                        "SECUCODE": "000001.SZ",
                    },
                ],
            },
        }
        suspensions = parse_suspensions(payload)
        self.assertEqual([item.security_id for item in suspensions], ["600567.SH", "000001.SZ"])
        self.assertEqual([item.kind for item in suspensions], ["continuous", "intraday"])
        self.assertEqual(suspensions[0].start_date, date(2026, 11, 19))
        self.assertIsNone(suspensions[0].end_date)

    def test_status_source_pages_and_requires_datetime_filter(self):
        calls: list[str] = []

        def http(url: str, timeout: float) -> bytes:
            calls.append(url)
            rows = [{
                "SECURITY_CODE": "600567",
                "SUSPEND_START_DATE": "2026-11-19 00:00:00",
                "SUSPEND_EXPIRE": "连续停牌",
                "TRADE_MARKET": "上交所主板",
            }]
            return json.dumps({"success": True, "result": {"pages": 1, "data": rows}}).encode()

        snapshot = EastmoneyStatusSource(http=http).snapshot(for_date=date(2026, 11, 19))
        self.assertEqual(len(snapshot.suspensions), 1)
        self.assertIn("DATETIME", calls[0].replace("%27", "'"))
        self.assertIn("2026-11-19", calls[0])


if __name__ == "__main__":
    unittest.main()

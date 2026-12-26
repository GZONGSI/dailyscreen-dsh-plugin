"""行情来源适配的离线核对：真实响应形状、单位换算与失败语义。

深交所日历使用 Lite 留存的真实 2026-09 月响应（`fixtures/szse-calendar-2026-09.json`，
来源 `https://www.szse.cn/api/report/exchange/onepersistenthour/monthList`）；其余来源
用与实盘同形的合成响应精确覆盖边界。真实联网结果记录在工单 03 验收记录中。
"""

from __future__ import annotations

import hashlib
import io
import json
import struct
import sys
import tempfile
import unittest
import urllib.error
import zipfile
import zlib
from datetime import date
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from dailyscreen_plugin.market.http import (  # noqa: E402
    RangeResponse,
    RangeUnsupported,
    urllib_range_get,
)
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


def _tdx_member_package() -> tuple[bytes, dict[str, bytes]]:
    """与生产包同形的 DEFLATE 单卷 ZIP；额外不可压缩成员让尾部不是整个包。"""
    first = (
        record(20261117, 1168, 1196, 1165, 1192, 1807254400.0, 152316453, 65536)
        + record(20261118, 1192, 1200, 1180, 1195, 900000.0, 1000, 0)
    )
    second = record(20261118, 1000, 1020, 990, 1010, 123400.0, 5000, 0)
    third = record(20261118, 2000, 2010, 1990, 2005, 567800.0, 8000, 0)
    members = {
        "sh/lday/sh600519.day": first,
        "sh/lday/sh600000.day": second,
        "sz/lday/sz000001.day": third,
    }
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, payload in members.items():
            archive.writestr(name, payload)
        archive.writestr("unused/padding.bin", b"\xa5" * 300_000, compress_type=zipfile.ZIP_STORED)
    return buffer.getvalue(), members


class _RangeServer:
    """在内存 ZIP 上提供真实闭区间响应；可切换成单成员 CRC 损坏。"""

    def __init__(self, payload: bytes) -> None:
        self.payload = payload
        self.corrupt_crc: str | None = None
        self.calls: list[tuple[int, int]] = []
        self.bytes = 0

    def _body(self) -> bytes:
        if self.corrupt_crc is None:
            return self.payload
        data = bytearray(self.payload)
        position = data.find(b"PK\x01\x02")
        while position >= 0:
            name_len = struct.unpack_from("<H", data, position + 28)[0]
            name = bytes(data[position + 46:position + 46 + name_len]).decode("utf-8")
            if name == self.corrupt_crc:
                data[position + 16] ^= 0xFF
                return bytes(data)
            position = data.find(b"PK\x01\x02", position + 46 + name_len)
        raise AssertionError(f"ZIP 中没有成员 {self.corrupt_crc}")

    def __call__(self, url: str, start: int, end: int, timeout: float) -> RangeResponse:
        body = self._body()
        chunk = body[start:end + 1]
        if len(chunk) != end - start + 1:
            raise AssertionError("测试区间超出包范围")
        self.calls.append((start, end))
        self.bytes += len(chunk)
        return RangeResponse(data=chunk, total=len(body), etag='"test-etag"', last_modified=None)


def _offline_http(url: str, timeout: float) -> bytes:
    if "_hsjdayinfo" in url:
        return b'window.HSJDAY_SOFT_TIME="2026-11-18 15:59:04";'
    if "qfq.js" in url:
        return b'var sh600519qfq={"total":1,"data":[{"d":"2016-01-01","f":"1.0"}]};'
    raise AssertionError(url)


class TdxSparseMemberTest(unittest.TestCase):
    target = date(2026, 11, 18)

    def test_batches_share_version_directory_and_commit_both_members(self):
        server = _RangeServer(_tdx_member_package()[0])
        http = mock.Mock(side_effect=_offline_http)
        with tempfile.TemporaryDirectory() as directory:
            source = TdxDailySource(Path(directory), http=http, range_http=server)
            with source.batch_scope(["600519.SH", "000001.SZ"]):
                source.prepare(self.target, securities=["600519.SH"])
                first = source.fetch(code="600519", exchange="SH", start=self.target, end=self.target)
                self.assertEqual(len(first.bars), 1)
                source.prepare(self.target, securities=["000001.SZ"])
            self.assertEqual(sum("_hsjdayinfo" in c.args[0] for c in http.call_args_list), 1)
            self.assertEqual(server.calls.count((0, 0)), 1)
            self.assertEqual(set(source.selected_manifest()["members"]), {"600519.SH", "000001.SZ"})
            self.assertEqual(len(list((Path(directory) / "tdx-members").iterdir())), 1)

    def test_second_batch_failure_or_cancel_keeps_previous_verified_cache(self):
        server = _RangeServer(_tdx_member_package()[0])
        with tempfile.TemporaryDirectory() as directory:
            source = TdxDailySource(Path(directory), http=_offline_http, range_http=server, range_attempts=1)
            source.prepare(self.target, securities=["000001.SZ"])
            previous = source.selected_manifest()
            source._http = lambda url, timeout: _offline_http(url, timeout).replace(b"15:59", b"17:00")
            for cancel in (True, False):
                with source.batch_scope(["600519.SH", "000001.SZ"]):
                    source.prepare(self.target, securities=["600519.SH"])
                    if not cancel:
                        with mock.patch.object(source, "_range_http", side_effect=MarketSourceError("断网")):
                            with self.assertRaisesRegex(MarketSourceError, "断网"):
                                source.prepare(self.target, securities=["000001.SZ"])
                        capture = source.fetch(code="000001", exchange="SZ", start=self.target, end=self.target)
                        self.assertEqual(capture.artifacts["packageVersion"], previous["version"])
                self.assertEqual(source.selected_manifest(), previous)
                self.assertEqual(len(list((Path(directory) / "tdx-members").iterdir())), 1)

    def test_partial_cache_checks_version_before_publishing_priority(self):
        server = _RangeServer(_tdx_member_package()[0])
        with tempfile.TemporaryDirectory() as directory:
            source = TdxDailySource(Path(directory), http=_offline_http, range_http=server)
            source.prepare(self.target, securities=["600519.SH"])
            source._http = lambda url, timeout: _offline_http(url, timeout).replace(b"15:59", b"17:00")
            with source.batch_scope(["600519.SH", "000001.SZ"]):
                source.prepare(self.target, securities=["600519.SH"])
                first = source.fetch(code="600519", exchange="SH", start=self.target, end=self.target)
                source.prepare(self.target, securities=["000001.SZ"])
                second = source.fetch(code="000001", exchange="SZ", start=self.target, end=self.target)
            self.assertEqual(first.artifacts["packageVersion"], "2026-11-18 17:00:04")
            self.assertEqual(first.artifacts["packageVersion"], second.artifacts["packageVersion"])
            with mock.patch.object(source, "_http", side_effect=AssertionError("全命中不应联网")):
                with source.batch_scope(["600519.SH", "000001.SZ"]):
                    source.prepare(self.target, securities=["600519.SH"])
                    source.prepare(self.target, securities=["000001.SZ"])

    def test_selected_prepare_fetches_only_requested_members_and_keeps_raw_semantics(self):
        package, members = _tdx_member_package()
        server = _RangeServer(package)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = TdxDailySource(
                root, http=_offline_http, range_http=server, range_retry_delay=0,
            )
            source.prepare(self.target, securities=["600519.SH", "000001.SZ"])
            manifest = source.selected_manifest()
            self.assertEqual(manifest["version"], "2026-11-18 15:59:04")
            self.assertEqual(manifest["packageBytes"], len(package))
            self.assertEqual(set(manifest["members"]), {"600519.SH", "000001.SZ"})
            self.assertEqual(manifest["absent"], [])
            self.assertEqual(manifest["errors"], {})
            self.assertEqual(len(list((root / "tdx-members").iterdir())), 1)
            self.assertFalse(source.package.exists())
            self.assertFalse((root / "package.json").exists())
            downloaded = sum(end - start + 1 for start, end in server.calls)
            self.assertEqual(downloaded, server.bytes)
            self.assertLess(downloaded, len(package) - 150_000)
            self.assertNotIn((0, len(package) - 1), server.calls)

            capture = source.fetch(
                code="600519", exchange="SH", start=date(2026, 11, 17), end=self.target,
            )
            self.assertEqual(capture.source, "tdx.raw+sina.qfq-factor")
            self.assertEqual([bar.close for bar in capture.bars], [11.92, 11.95])
            self.assertAlmostEqual(capture.bars[0].volume_lots, 1523164.53)
            self.assertEqual(capture.bars[0].amount_yuan, 1807254400.0)
            self.assertEqual([factor.factor for factor in capture.factors], [1.0])
            raw = members["sh/lday/sh600519.day"]
            self.assertEqual(capture.artifacts["tdxPackageMode"], "members")
            self.assertIsNone(capture.artifacts["tdxPackageSha"])
            self.assertEqual(capture.artifacts["tdxMemberSha"], hashlib.sha256(raw).hexdigest())
            self.assertEqual(capture.artifacts["tdxMemberCrc32"], zlib.crc32(raw) & 0xFFFFFFFF)
            with self.assertRaisesRegex(MarketSourceError, "尚未包含 600000.SH"):
                source.fetch(code="600000", exchange="SH", start=self.target, end=self.target)

    def test_selected_cache_is_incremental_and_force_only_refreshes_requested(self):
        package, _ = _tdx_member_package()
        server = _RangeServer(package)
        metadata_calls: list[str] = []

        def http(url: str, timeout: float) -> bytes:
            if "_hsjdayinfo" in url:
                metadata_calls.append(url)
            return _offline_http(url, timeout)

        with zipfile.ZipFile(io.BytesIO(package)) as archive:
            offsets = {item.filename: item.header_offset for item in archive.infolist()}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = TdxDailySource(root, http=http, range_http=server, range_retry_delay=0)
            source.prepare(self.target, securities=["600519.SH"])
            self.assertEqual(len(metadata_calls), 1)
            unchanged_calls = len(server.calls)
            source.prepare(self.target, securities=["600519.SH"])
            self.assertEqual((len(metadata_calls), len(server.calls)), (1, unchanged_calls))

            source.prepare(self.target, securities=["600519.SH", "000001.SZ"])
            self.assertEqual(len(metadata_calls), 2)
            incremental = server.calls[unchanged_calls:]
            self.assertTrue(any(
                start == offsets["sz/lday/sz000001.day"] and end > start
                for start, end in incremental
            ))
            self.assertFalse(any(
                start == offsets["sh/lday/sh600519.day"] and end > start
                for start, end in incremental
            ))
            manifest = source.selected_manifest()
            self.assertEqual(set(manifest["members"]), {"600519.SH", "000001.SZ"})
            original_member = (root / manifest["dir"] / "600519.SH.day").read_bytes()

            before_force = len(server.calls)
            source.prepare(self.target, securities=["000001.SZ"], force=True)
            forced = server.calls[before_force:]
            self.assertTrue(any(
                start == offsets["sz/lday/sz000001.day"] and end > start
                for start, end in forced
            ))
            self.assertFalse(any(
                start == offsets["sh/lday/sh600519.day"] and end > start
                for start, end in forced
            ))
            refreshed = source.selected_manifest()
            self.assertEqual(set(refreshed["members"]), {"600519.SH", "000001.SZ"})
            self.assertEqual((root / refreshed["dir"] / "600519.SH.day").read_bytes(), original_member)
            self.assertEqual(len(list((root / "tdx-members").iterdir())), 1)

    def test_corrupt_member_is_isolated_then_retried_and_disk_cache_is_checked(self):
        package, _ = _tdx_member_package()
        server = _RangeServer(package)
        server.corrupt_crc = "sh/lday/sh600519.day"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = TdxDailySource(root, http=_offline_http, range_http=server, range_retry_delay=0)
            source.prepare(self.target, securities=["600519.SH", "000001.SZ"])
            manifest = source.selected_manifest()
            self.assertEqual(set(manifest["members"]), {"000001.SZ"})
            self.assertIn("CRC", manifest["errors"]["600519.SH"])
            self.assertEqual(len(source.fetch(
                code="000001", exchange="SZ", start=self.target, end=self.target,
            ).bars), 1)
            with self.assertRaisesRegex(MarketSourceError, "CRC.*600519.SH"):
                source.fetch(code="600519", exchange="SH", start=self.target, end=self.target)

            with zipfile.ZipFile(io.BytesIO(package)) as archive:
                offsets = {item.filename: item.header_offset for item in archive.infolist()}
            before_retry = len(server.calls)
            server.corrupt_crc = None
            source.prepare(self.target, securities=["600519.SH", "000001.SZ"])
            retried = server.calls[before_retry:]
            self.assertTrue(any(
                start == offsets["sh/lday/sh600519.day"] and end > start
                for start, end in retried
            ))
            self.assertFalse(any(
                start == offsets["sz/lday/sz000001.day"] and end > start
                for start, end in retried
            ))
            recovered = source.selected_manifest()
            self.assertEqual(recovered["errors"], {})
            self.assertEqual(set(recovered["members"]), {"600519.SH", "000001.SZ"})
            self.assertEqual(len(source.fetch(
                code="600519", exchange="SH", start=self.target, end=self.target,
            ).bars), 1)

            cached = root / recovered["dir"] / "000001.SZ.day"
            tampered = cached.read_bytes()
            cached.write_bytes(tampered[:-1] + bytes([tampered[-1] ^ 0x01]))
            with self.assertRaisesRegex(MarketSourceError, "精简日线成员校验失败：000001.SZ"):
                source.fetch(code="000001", exchange="SZ", start=self.target, end=self.target)

    def test_retry_repairs_only_damaged_cached_member(self):
        package, members = _tdx_member_package()
        server = _RangeServer(package)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = TdxDailySource(root, http=_offline_http, range_http=server)
            ids = ["600519.SH", "000001.SZ"]
            source.prepare(self.target, securities=ids)
            raw = members["sh/lday/sh600519.day"]
            for damaged in (raw[:-1], bytes(len(raw))):
                cached = root / source.selected_manifest()["dir"] / "600519.SH.day"
                cached.write_bytes(damaged)
                server.calls.clear()
                source.prepare(self.target, securities=ids)
                self.assertEqual(len(server.calls), 4)  # 探测、尾部、目录、单个成员
                restored = root / source.selected_manifest()["dir"] / "600519.SH.day"
                self.assertEqual(restored.read_bytes(), raw)

    def test_same_version_retries_lagging_member_and_keeps_its_history(self):
        package, members = _tdx_member_package()
        server = _RangeServer(package)
        with tempfile.TemporaryDirectory() as directory:
            source = TdxDailySource(Path(directory), http=_offline_http, range_http=server)
            buffer = io.BytesIO()
            with zipfile.ZipFile(buffer, "w") as archive:
                for name, raw in members.items():
                    archive.writestr(name, raw[:-32] if "600519" in name else raw)
            server.payload = buffer.getvalue()
            ids = ["600519.SH", "000001.SZ"]
            source.prepare(self.target, securities=ids)
            def dates():
                capture = source.fetch(code="600519", exchange="SH", start=date(2026, 11, 17), end=self.target)
                return [bar.trade_date for bar in capture.bars]

            self.assertEqual(dates(), [date(2026, 11, 17)])
            server.payload = package
            server.calls.clear()
            source.prepare(self.target, securities=ids)
            self.assertEqual(dates(), [date(2026, 11, 17), self.target])
            self.assertEqual(len(server.calls), 4)

    def test_bad_local_header_is_isolated_without_full_download(self):
        package, _ = _tdx_member_package()
        server = _RangeServer(b"BAD!" + package[4:])
        with tempfile.TemporaryDirectory() as directory:
            source = TdxDailySource(Path(directory), http=_offline_http, range_http=server)
            source.prepare(self.target, securities=["600519.SH", "000001.SZ"])
            manifest = source.selected_manifest()
            self.assertIn("本地头", manifest["errors"]["600519.SH"])
            self.assertEqual(set(manifest["members"]), {"000001.SZ"})

    def test_bad_directory_preserves_cache_without_full_download(self):
        package, _ = _tdx_member_package()
        server = _RangeServer(package)
        with tempfile.TemporaryDirectory() as directory:
            source = TdxDailySource(Path(directory), http=_offline_http, range_http=server)
            source.prepare(self.target, securities=["600519.SH"])
            previous = source.selected_manifest()
            server.payload = package.replace(b"PK\x01\x02", b"BAD!", 1)
            with self.assertRaisesRegex(MarketSourceError, "中央目录"):
                source.prepare(self.target, securities=["000001.SZ"])
            self.assertEqual(source.selected_manifest(), previous)

    def test_range_unsupported_falls_back_to_full_package_and_switches_artifacts(self):
        package, _ = _tdx_member_package()
        counts = {"meta": 0, "full": 0}

        def http(url: str, timeout: float) -> bytes:
            if "_hsjdayinfo" in url:
                counts["meta"] += 1
                return _offline_http(url, timeout)
            if "hsjday.zip" in url:
                counts["full"] += 1
                return package
            return _offline_http(url, timeout)

        def unsupported(url: str, start: int, end: int, timeout: float) -> RangeResponse:
            raise RangeUnsupported("服务器忽略 Range")

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = TdxDailySource(root, http=http, range_http=unsupported, range_retry_delay=0)
            source.prepare(self.target, securities=["600519.SH"])
            self.assertEqual(counts, {"meta": 2, "full": 1})
            self.assertIsNone(source.selected_manifest())
            self.assertEqual(source.package.read_bytes(), package)
            self.assertEqual(source.manifest()["sha256"], hashlib.sha256(package).hexdigest())
            self.assertFalse((root / "tdx-members").exists())
            capture = source.fetch(
                code="600000", exchange="SH", start=self.target, end=self.target,
            )
            self.assertEqual(len(capture.bars), 1)
            self.assertEqual(capture.artifacts["tdxPackageMode"], "full")
            self.assertEqual(capture.artifacts["tdxPackageSha"], hashlib.sha256(package).hexdigest())
            self.assertIsNone(capture.artifacts["tdxMemberSha"])
            self.assertIsNone(capture.artifacts["tdxMemberCrc32"])

    def test_transient_range_error_retries_and_exhausted_attempts_keep_old_cache(self):
        package, _ = _tdx_member_package()
        server = _RangeServer(package)
        state = {"attempts": 0}

        def flaky(url: str, start: int, end: int, timeout: float) -> RangeResponse:
            state["attempts"] += 1
            if state["attempts"] == 1:
                raise MarketSourceError("临时断线")
            return server(url, start, end, timeout)

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = TdxDailySource(
                root, http=_offline_http, range_http=flaky,
                range_retry_delay=0, range_attempts=2,
            )
            source.prepare(self.target, securities=["600519.SH"])
            self.assertEqual(state["attempts"], len(server.calls) + 1)
            previous = source.selected_manifest()
            self.assertEqual(set(previous["members"]), {"600519.SH"})

            failing = {"attempts": 0}

            def unavailable(url: str, start: int, end: int, timeout: float) -> RangeResponse:
                failing["attempts"] += 1
                raise MarketSourceError("持续断线")

            unavailable_source = TdxDailySource(
                root, http=_offline_http, range_http=unavailable,
                range_retry_delay=0, range_attempts=2,
            )
            with self.assertRaisesRegex(MarketSourceError, "区间读取失败：持续断线"):
                unavailable_source.prepare(self.target, securities=["600519.SH"], force=True)
            self.assertEqual(failing["attempts"], 2)
            self.assertEqual(unavailable_source.selected_manifest(), previous)
            self.assertEqual(len(list((root / "tdx-members").iterdir())), 1)
            self.assertEqual(len(unavailable_source.fetch(
                code="600519", exchange="SH", start=self.target, end=self.target,
            ).bars), 1)

    def test_cancel_during_sparse_directory_keeps_old_cache_and_cleans_staging(self):
        package, _ = _tdx_member_package()
        server = _RangeServer(package)
        state = {"cancel": False}

        class Cancelled(Exception):
            pass

        def cancelled_range(url: str, start: int, end: int, timeout: float) -> RangeResponse:
            response = server(url, start, end, timeout)
            if len(server.calls) == 2:
                state["cancel"] = True
            return response

        def check_cancelled() -> None:
            if state["cancel"]:
                raise Cancelled

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = TdxDailySource(
                root, http=_offline_http, range_http=cancelled_range, range_retry_delay=0,
            )
            with self.assertRaises(Cancelled):
                source.prepare(
                    self.target, securities=["600519.SH"], check_cancelled=check_cancelled,
                )
            self.assertEqual(len(server.calls), 2)
            self.assertIsNone(source.selected_manifest())
            members_root = root / "tdx-members"
            self.assertTrue(not members_root.exists() or not list(members_root.iterdir()))


class HttpRangeTest(unittest.TestCase):
    @staticmethod
    def _response(status: int, headers: dict[str, str], data: bytes):
        response = mock.MagicMock()
        response.status = status
        response.headers = headers
        response.read.return_value = data
        context = mock.MagicMock()
        context.__enter__.return_value = response
        return context, response

    def test_range_get_checks_request_and_returns_identity(self):
        context, response = self._response(
            206,
            {
                "Content-Range": "bytes 10-12/100",
                "ETag": '"v1"',
                "Last-Modified": "Mon, 01 Jan 2026 00:00:00 GMT",
            },
            b"xyz",
        )
        with mock.patch("urllib.request.urlopen", return_value=context) as open_url:
            result = urllib_range_get("https://example.test/days.zip", 10, 12, 3.5)
        request = open_url.call_args.args[0]
        self.assertEqual(request.get_header("Range"), "bytes=10-12")
        self.assertEqual(open_url.call_args.kwargs["timeout"], 3.5)
        response.read.assert_called_once_with(4)
        self.assertEqual(
            (result.data, result.total, result.etag, result.last_modified),
            (b"xyz", 100, '"v1"', "Mon, 01 Jan 2026 00:00:00 GMT"),
        )

    def test_range_get_rejects_non_range_or_mismatched_or_short_response(self):
        cases = [
            (200, {"Content-Length": "100"}, b"...", "HTTP 200"),
            (206, {"Content-Range": "bytes 11-12/100"}, b"xy", "不一致"),
            (206, {"Content-Range": "bytes 10-12/12"}, b"xyz", "不一致"),
            (206, {}, b"xyz", "Content-Range"),
            (206, {"Content-Range": "bytes 10-12/100"}, b"xy", "长度不符"),
        ]
        for status, headers, data, message in cases:
            with self.subTest(status=status, headers=headers, data=data):
                context, _ = self._response(status, headers, data)
                with mock.patch("urllib.request.urlopen", return_value=context):
                    with self.assertRaisesRegex(
                        RangeUnsupported if message != "长度不符" else MarketSourceError,
                        message,
                    ):
                        urllib_range_get("https://example.test/days.zip", 10, 12, 3.5)

    def test_range_get_maps_http_416_to_fallback_signal(self):
        rejection = urllib.error.HTTPError(
            "https://example.test/days.zip", 416, "Range Not Satisfiable", {}, None,
        )
        with mock.patch("urllib.request.urlopen", side_effect=rejection):
            with self.assertRaisesRegex(RangeUnsupported, "HTTP 416"):
                urllib_range_get("https://example.test/days.zip", 10, 12, 3.5)
        rejection.close()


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

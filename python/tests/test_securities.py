"""证券名单：随包快照能被加载，识别按代码与显式市场判定。"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from dailyscreen_plugin.securities import DEFAULT_SNAPSHOT, SecurityCatalog  # noqa: E402


class PackagedSnapshotTest(unittest.TestCase):
    def test_packaged_snapshot_is_usable(self) -> None:
        catalog = SecurityCatalog.load()
        self.assertGreaterEqual(len(catalog), 5000)
        self.assertEqual(DEFAULT_SNAPSHOT.name, "securities.json")
        # 提取来源：Lite `data/securities/initial_snapshot.json`（有效交易日 2026-08-28）
        self.assertEqual(catalog.source.get("effective_trade_date"), "2026-08-28")

    def test_lookup_respects_explicit_market(self) -> None:
        catalog = SecurityCatalog.load()
        pingan = catalog.lookup("000001")
        assert pingan is not None
        self.assertEqual((pingan.security_id, pingan.name), ("000001.SZ", "平安银行"))
        self.assertIsNone(catalog.lookup("000001", "SH"))
        self.assertIsNotNone(catalog.lookup("000001", "SZ"))
        self.assertIsNone(catalog.lookup("999999"))

    def test_names_for_known_ids(self) -> None:
        catalog = SecurityCatalog.load()
        self.assertEqual(catalog.names_for(["600000.SH", "300750.SZ"]), {"600000.SH": "浦发银行", "300750.SZ": "宁德时代"})


if __name__ == "__main__":
    unittest.main()

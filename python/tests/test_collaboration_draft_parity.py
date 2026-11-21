"""草稿正文与标记解析的跨语言一致性。

TS `buildDeliveryDraft` 与 Python `build_delivery_draft` 必须逐字符一致：同一交付
可能由 Core 生成正文、由 Host 兜底展示，两边说法不同会让用户和模型看到两份范围。
夹具 `tests/fixtures/collaboration-draft.json` 同时被 `tests/collaboration-contract.test.ts`
读取；这里只做纯函数核对，不碰数据库。
"""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python" / "src"))

from dailyscreen_plugin.collaboration import models  # noqa: E402

FIXTURE = ROOT / "tests" / "fixtures" / "collaboration-draft.json"


class DraftParityTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cases = json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]

    def test_draft_text_matches_shared_fixture(self) -> None:
        for case in self.cases:
            with self.subTest(case=case["name"]):
                scope = models.normalize_scope(case["scope"])
                reference = (
                    None
                    if "reference" not in case
                    else models.normalize_reference(case["reference"], scope)
                )
                self.assertEqual(
                    models.build_delivery_draft(case["label"], scope, case["token"], reference),
                    case["expected"],
                )

    def test_describe_scope_matches_ts(self) -> None:
        case = self.cases[1]
        scope = models.normalize_scope(case["scope"])
        self.assertEqual(models.describe_scope(scope), "候选/观察列表 · 候选列表 2 只 · 2 只")

    def test_parse_token_takes_first_valid_marker(self) -> None:
        self.assertIsNone(models.parse_delivery_token("无标记的普通聊天"))
        self.assertEqual(
            models.parse_delivery_token("输入依据 dsi_0123456789abcdef 后面还有 dsi_fedcba9876543210"),
            "dsi_0123456789abcdef",
        )
        self.assertIsNone(models.parse_delivery_token("dsi_0123456789ABCDEF 大写不算"))
        self.assertIsNone(models.parse_delivery_token("dsi_0123456789abcde 少一位不算"))


if __name__ == "__main__":
    unittest.main()

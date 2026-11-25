"""原生页面对象引用的序列化与提取跨语言一致性（工单 01，ADR 0002）。

TS `buildContextRefLine` / `contextRefIds` 与 Python 的同名实现必须逐字符一致：
插入时 Core 与 Host 都会生成这行标签，正文里的标记之后还要按同一规则解析回同一个
`dsref_`。夹具 `tests/fixtures/collaboration-reference.json` 同时被
`tests/collaboration-contract.test.ts` 读取；这里只核对纯函数与常量，不碰数据库。
"""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python" / "src"))

from dailyscreen_plugin import protocol  # noqa: E402
from dailyscreen_plugin.collaboration import models  # noqa: E402

FIXTURE = ROOT / "tests" / "fixtures" / "collaboration-reference.json"
COLLABORATION_TS = ROOT / "src" / "contracts" / "collaboration.ts"
FIXED_REF_ID = "dsref_0123456789ab"


class ReferenceParityTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        fixture = json.loads(FIXTURE.read_text(encoding="utf-8"))
        cls.cases = fixture["cases"]
        cls.extract_cases = fixture["extract"]

    def test_reference_line_matches_shared_fixture(self) -> None:
        for case in self.cases:
            with self.subTest(case=case["name"]):
                self.assertEqual(
                    models.build_context_ref_line(
                        {
                            "refId": FIXED_REF_ID,
                            "object": case["object"],
                            "label": case["label"],
                        }
                    ),
                    case["serialized"],
                )

    def test_fixture_objects_and_conditions_are_valid_input_shapes(self) -> None:
        # 夹具的形状就是 wire 形状：Core 的规范化不许改写它们，否则 fix 结果与
        # Host 的序列化输入会对不上。
        for case in self.cases:
            with self.subTest(case=case["name"]):
                self.assertEqual(
                    models.normalize_page_object(case["object"]), case["object"]
                )
                self.assertEqual(
                    models.normalize_reference_conditions(case["conditions"]),
                    case["conditions"],
                )
                self.assertEqual(models.normalize_reference_label(case["label"]), case["label"])

    def test_escaping_only_covers_tag_breaking_characters(self) -> None:
        line = models.build_context_ref_line(
            {
                "refId": FIXED_REF_ID,
                "object": {"kind": "security", "id": "000530.SZ"},
                "label": 'A&B <测试> 000530.SZ "引号"',
            }
        )
        self.assertIn(
            'label="A&amp;B &lt;测试&gt; 000530.SZ &quot;引号&quot;"',
            line,
        )
        self.assertNotIn("&amp;amp;", line, "不重复转义 &")

    def test_extract_distinct_ref_ids_matches_fixture(self) -> None:
        for case in self.extract_cases:
            with self.subTest(case=case["name"]):
                self.assertEqual(models.context_ref_ids(case["text"]), case["refs"])

    def test_is_context_ref_shape(self) -> None:
        self.assertTrue(models.is_context_ref(FIXED_REF_ID))
        self.assertFalse(models.is_context_ref("dsref_0123456789a"))
        self.assertFalse(models.is_context_ref("dsref_0123456789AB"))
        self.assertFalse(models.is_context_ref("dsi_0123456789ab"))

    def test_generated_ids_match_contract_shape(self) -> None:
        for _ in range(16):
            ref_id = models.new_ref_id()
            self.assertTrue(models.is_context_ref(ref_id), ref_id)
            self.assertEqual(len(ref_id), len("dsref_") + models.CONTEXT_REF_LENGTH)

    def test_contract_constants_and_error_code_match_ts(self) -> None:
        source = COLLABORATION_TS.read_text(encoding="utf-8")
        self.assertIn(
            f"export const CONTEXT_REF_PREFIX = '{models.CONTEXT_REF_PREFIX}'", source
        )
        self.assertIn(
            f"export const CONTEXT_REF_LENGTH = {models.CONTEXT_REF_LENGTH}", source
        )
        self.assertIn(f"export const CONTEXT_REF_TAG = '{models.CONTEXT_REF_TAG}'", source)
        self.assertIn("contextUnavailable: 'context-unavailable'", source)
        self.assertEqual(protocol.ERR_CONTEXT_UNAVAILABLE, "context-unavailable")

    def test_commands_and_reads_are_registered(self) -> None:
        # Host 按这些名字接线：命令走 execute，读取走 read。
        for command in (
            "collaboration.reference.fix",
            "collaboration.reference.bind",
        ):
            with self.subTest(command=command):
                self.assertIn(command, protocol.COMMANDS)
        self.assertIn("collaboration.context", protocol.READ_KINDS)


if __name__ == "__main__":
    unittest.main()

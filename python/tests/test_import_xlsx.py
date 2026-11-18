"""XLSX 解析：真实问财工作簿、多工作表、多代码列、前导零显示格式与公式缓存。

真实样本 `wencai-new-high-120d.xlsx` 来自 Lite 留存的原件（`data/runtime/archives/`，
查询"创120日新高，上市满1年"）；`szse-a-share-list-20261118.xlsx` 是深交所官网
A 股列表导出（同一张表同时有 A 股代码与 B 股代码）；其余三份是精确构造的边界样本，
生成脚本见 `scripts/samples/make-xlsx-samples.py`。期望值是独立的字面量。
"""

from __future__ import annotations

import io
import sys
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from dailyscreen_plugin.imports.errors import AmbiguousColumns, AmbiguousSheets, ParseFailed  # noqa: E402
from dailyscreen_plugin.imports.models import ParseOptions  # noqa: E402
from dailyscreen_plugin.imports.xlsx import parse_xlsx  # noqa: E402

SAMPLES = Path(__file__).resolve().parents[2] / "resources" / "samples" / "xlsx"


def sample(name: str) -> bytes:
    return (SAMPLES / name).read_bytes()


def codes_of(outcome) -> list[str]:
    return [candidate.normalized_code for candidate in outcome.candidates]


def workbook_with_rows(rows: str) -> bytes:
    with zipfile.ZipFile(io.BytesIO(sample("formula-no-cache.xlsx"))) as template:
        result = io.BytesIO()
        with zipfile.ZipFile(result, "w", compression=zipfile.ZIP_DEFLATED) as workbook:
            for name in template.namelist():
                if name == "xl/worksheets/sheet1.xml":
                    xml = (
                        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
                        f"<sheetData>{rows}</sheetData></worksheet>"
                    )
                    workbook.writestr(name, xml.encode("utf-8"))
                else:
                    workbook.writestr(name, template.read(name))
    return result.getvalue()


class RealWorkbookTest(unittest.TestCase):
    def test_reads_the_real_wencai_export_row_for_row(self) -> None:
        outcome = parse_xlsx(sample("wencai-new-high-120d.xlsx"), source_name="wencai-new-high-120d.xlsx")

        self.assertEqual(outcome.structure["sheet"], "选股结果")
        self.assertEqual(outcome.structure["sheet_count"], "1")
        self.assertEqual(outcome.structure["code_column"], "股票代码")
        # 末行是问财导出的来源声明（其余列填了字面量 undefined）：不算数据行。
        self.assertEqual(outcome.declared_total, 100)
        self.assertEqual(len(outcome.candidates), 100)
        self.assertEqual(
            [candidate.raw_code for candidate in outcome.candidates[:3]],
            ["300931.SZ", "300192.SZ", "688203.SH"],
        )
        self.assertEqual(
            [candidate.normalized_code for candidate in outcome.candidates[:3]],
            ["300931", "300192", "688203"],
        )
        self.assertEqual(outcome.candidates[0].position, "第2行")
        # 显式写出市场的写法保留在原值里，逐股身份仍按代码判定。
        self.assertEqual(outcome.candidates[0].market, "SZ")

    def test_reads_the_38_row_acceptance_export(self) -> None:
        outcome = parse_xlsx(
            sample("wencai-new-high-20261118.xlsx"), source_name="wencai-new-high-20261118.xlsx"
        )
        self.assertEqual(outcome.structure["sheet"], "选股结果")
        self.assertEqual(outcome.structure["code_column"], "股票代码")
        self.assertEqual(outcome.declared_total, 38)
        self.assertEqual(len(outcome.candidates), 38)
        self.assertEqual(codes_of(outcome)[:2], ["002148", "301288"])
        self.assertEqual(codes_of(outcome)[-1], "301395")


class RealAmbiguousWorkbookTest(unittest.TestCase):
    def test_real_szse_export_asks_to_choose_a_or_b_share_column(self) -> None:
        # 深交所官网导出的 A 股列表：同一张表里 A 股代码与 B 股代码都形似代码。
        with self.assertRaises(AmbiguousColumns) as caught:
            parse_xlsx(sample("szse-a-share-list-20261118.xlsx"))

        error = caught.exception
        self.assertEqual(error.code, "ambiguous-code-column")
        selection = error.selection()
        self.assertEqual(selection["kind"], "column")
        self.assertEqual([option["value"] for option in selection["options"]], ["4", "9"])
        self.assertEqual([option["label"] for option in selection["options"]], ["A股代码", "B股代码"])
        self.assertIn("2905", selection["options"][0]["detail"])
        self.assertIn("33", selection["options"][1]["detail"])

        outcome = parse_xlsx(
            sample("szse-a-share-list-20261118.xlsx"), options=ParseOptions(code_column=4)
        )
        self.assertEqual(outcome.structure["sheet"], "A股列表")
        self.assertEqual(outcome.structure["code_column"], "A股代码")
        self.assertEqual(outcome.declared_total, 2905)
        self.assertEqual(len(outcome.candidates), 2905)
        self.assertEqual(codes_of(outcome)[:2], ["000001", "000002"])
        self.assertEqual(codes_of(outcome)[-1], "302132")
        self.assertEqual(outcome.candidates[0].position, "第2行")


class SheetSelectionTest(unittest.TestCase):
    def test_two_non_empty_sheets_need_a_choice(self) -> None:
        with self.assertRaises(AmbiguousSheets) as caught:
            parse_xlsx(sample("two-sheets.xlsx"))

        error = caught.exception
        self.assertEqual(error.code, "ambiguous-sheet")
        selection = error.selection()
        self.assertEqual(selection["kind"], "sheet")
        self.assertEqual([option["value"] for option in selection["options"]], ["说明", "候选"])
        self.assertEqual(selection["preview"]["headers"][0], "第1列")
        self.assertEqual(selection["preview"]["rows"][0][0], "本次候选在第二个工作表")

    def test_chosen_sheet_is_read(self) -> None:
        outcome = parse_xlsx(sample("two-sheets.xlsx"), options=ParseOptions(sheet="候选"))
        self.assertEqual(outcome.structure["sheet"], "候选")
        self.assertEqual(codes_of(outcome), ["000001", "600519"])
        self.assertEqual(outcome.declared_total, 2)
        # 多个工作表时位置带工作表名，明细里能看出是哪张表。
        self.assertEqual(outcome.candidates[0].position, "候选!第2行")

    def test_unknown_sheet_is_rejected_with_the_name(self) -> None:
        with self.assertRaises(ParseFailed):
            parse_xlsx(sample("two-sheets.xlsx"), options=ParseOptions(sheet="没有这个表"))


class ColumnSelectionTest(unittest.TestCase):
    def test_two_code_columns_need_a_choice(self) -> None:
        with self.assertRaises(AmbiguousColumns) as caught:
            parse_xlsx(sample("two-code-columns.xlsx"))

        selection = caught.exception.selection()
        self.assertEqual(selection["kind"], "column")
        self.assertEqual([option["value"] for option in selection["options"]], ["0", "1"])
        self.assertEqual([option["label"] for option in selection["options"]], ["股票代码", "证券代码"])

    def test_numeric_code_keeps_leading_zeros_after_choosing_the_column(self) -> None:
        outcome = parse_xlsx(sample("two-code-columns.xlsx"), options=ParseOptions(code_column=0))
        self.assertEqual([candidate.raw_code for candidate in outcome.candidates], ["000001", "600519"])
        self.assertEqual(codes_of(outcome), ["000001", "600519"])

    def test_second_code_column_can_be_chosen_explicitly(self) -> None:
        outcome = parse_xlsx(sample("two-code-columns.xlsx"), options=ParseOptions(code_column=1))
        self.assertEqual([candidate.raw_code for candidate in outcome.candidates], ["600000.SH", "600519.SH"])
        self.assertEqual(codes_of(outcome), ["600000", "600519"])

    def test_out_of_range_column_is_rejected(self) -> None:
        with self.assertRaises(ParseFailed):
            parse_xlsx(sample("two-code-columns.xlsx"), options=ParseOptions(code_column=9))


class FormulaCacheTest(unittest.TestCase):
    def test_formula_without_cache_is_reported_with_next_step(self) -> None:
        with self.assertRaises(ParseFailed) as caught:
            parse_xlsx(sample("formula-no-cache.xlsx"))
        self.assertIn("公式", caught.exception.message)
        self.assertIn("缓存", caught.exception.message)

    def test_only_uncached_formula_is_not_an_empty_workbook(self) -> None:
        data = workbook_with_rows('<row r="1"><c r="A1"><f>1</f></c></row>')
        with self.assertRaisesRegex(ParseFailed, "公式.*缓存"):
            parse_xlsx(data)

    def test_oversized_sheet_is_rejected_instead_of_publishing_a_prefix(self) -> None:
        rows = [
            f'<row r="{index}"><c r="A{index}" t="inlineStr"><is><t>000001</t></is></c></row>'
            for index in range(1, 20_001)
        ]
        rows.append('<row r="20001"><c r="A20001" t="inlineStr"><is><t>600519</t></is></c></row>')
        with self.assertRaisesRegex(ParseFailed, "超过 20000 行"):
            parse_xlsx(workbook_with_rows("".join(rows)))


class UnreadableFileTest(unittest.TestCase):
    def test_not_a_workbook_fails_without_crashing(self) -> None:
        for data in (b"code\n000001\n", b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\0" * 64):
            with self.subTest(prefix=data[:4]):
                with self.assertRaises(ParseFailed):
                    parse_xlsx(data)


if __name__ == "__main__":
    unittest.main()

"""CSV 解析的领域测试：分隔符、编码、表头与代码列、前导零与边界。

样本直接取自 Lite 已确认的 CSV 规则（`backend/tests/test_csv_parser.py` 等），
期望值是独立写下的字面量，不复算被测函数的判断。
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from dailyscreen_plugin.imports.codes import normalize_code  # noqa: E402
from dailyscreen_plugin.imports.csv_parser import detect_delimiter, parse_csv  # noqa: E402
from dailyscreen_plugin.imports.errors import AmbiguousColumns, DecodeFailed, ParseFailed  # noqa: E402
from dailyscreen_plugin.imports.models import ParseOptions, ParseOutcome  # noqa: E402
from dailyscreen_plugin.imports.text_parser import parse_text  # noqa: E402


def codes_of(outcome: ParseOutcome) -> list[str]:
    return [candidate.normalized_code for candidate in outcome.candidates]


class NormalizeCodeTest(unittest.TestCase):
    def test_keeps_leading_zeros_and_accepts_market_marks(self) -> None:
        cases = {
            "000001": ("000001", None, True),
            '"600000"': ("600000", None, True),
            "600000.SH": ("600000", "SH", True),
            "sz000001": ("000001", "SZ", True),
            "sh.600000": ("600000", "SH", True),
            "300750.sz": ("300750", "SZ", True),
            "920001-BJ": ("920001", "BJ", True),
        }
        for raw, expected in cases.items():
            with self.subTest(raw=raw):
                normalized = normalize_code(raw)
                self.assertEqual(
                    (normalized.code, normalized.market, normalized.valid), expected
                )

    def test_refuses_to_guess_other_shapes(self) -> None:
        for raw in ("1", "00001", "6000001", "ABC001", "600000.XX", ""):
            with self.subTest(raw=raw):
                self.assertFalse(normalize_code(raw).valid)


class DelimiterTest(unittest.TestCase):
    def test_sniffs_the_delimiters_lite_confirmed(self) -> None:
        cases = {
            "代码,名称\n000001,平安银行\n": ",",
            "代码;名称\n000001;平安银行\n": ";",
            "代码\t名称\n000001\t平安银行\n": "\t",
            "代码|名称\n000001|平安银行\n": "|",
        }
        for text, expected in cases.items():
            with self.subTest(delimiter=expected):
                self.assertEqual(detect_delimiter(text), expected)

    def test_falls_back_to_comma(self) -> None:
        self.assertEqual(detect_delimiter("000001\n"), ",")


class CsvParseTest(unittest.TestCase):
    def test_reads_comma_csv_with_header_and_keeps_leading_zeros(self) -> None:
        data = "代码,名称\n000001,平安银行\n600000,浦发银行\n".encode("utf-8")
        outcome = parse_csv(data, source_name="a.csv")
        self.assertEqual(codes_of(outcome), ["000001", "600000"])
        self.assertEqual(outcome.declared_total, 2)
        self.assertEqual(outcome.structure["encoding"], "utf-8")
        self.assertEqual(outcome.structure["delimiter"], ",")
        self.assertEqual(outcome.structure["code_column"], "代码")
        self.assertEqual([candidate.position for candidate in outcome.candidates], ["第2行", "第3行"])

    def test_reads_semicolon_tab_and_pipe_files(self) -> None:
        for delimiter in (";", "\t", "|"):
            with self.subTest(delimiter=delimiter):
                text = f"股票代码{delimiter}名称\n000001{delimiter}平安银行\n300750{delimiter}宁德时代\n"
                outcome = parse_csv(text.encode("utf-8"))
                self.assertEqual(codes_of(outcome), ["000001", "300750"])

    def test_reads_gbk_and_utf8_bom(self) -> None:
        gbk = "代码,名称\n000001,平安银行\n".encode("gbk")
        outcome = parse_csv(gbk)
        self.assertEqual(outcome.structure["encoding"], "gbk")
        self.assertEqual(codes_of(outcome), ["000001"])

        bom = "代码,名称\n600000,浦发银行\n".encode("utf-8-sig")
        outcome = parse_csv(bom)
        self.assertEqual(outcome.structure["encoding"], "utf-8-sig")
        self.assertEqual(codes_of(outcome), ["600000"])

    def test_undecodable_bytes_are_a_decode_failure(self) -> None:
        from dailyscreen_plugin.imports.errors import DecodeFailed

        with self.assertRaises(DecodeFailed):
            parse_csv("代码,名称\n000001,平安银行\n".encode("utf-16"))

    def test_code_column_falls_back_to_content_ratio(self) -> None:
        # 没有表头别名的列名，但第二列全是形似代码的值
        data = "序号,标的,备注\n1,000001,甲\n2,600000,乙\n".encode("utf-8")
        outcome = parse_csv(data)
        self.assertEqual(codes_of(outcome), ["000001", "600000"])
        self.assertEqual(outcome.structure["code_column"], "标的")

    def test_amount_column_is_not_taken_as_code_column(self) -> None:
        # 成交额（元）恰好是 6 位数字，但列名表示金额：不能自动采用
        data = "代码,成交额(元)\n000001,123456\n".encode("utf-8")
        outcome = parse_csv(data)
        self.assertEqual(codes_of(outcome), ["000001"])
        self.assertEqual(outcome.structure["code_column"], "代码")

    def test_two_code_like_columns_need_a_choice(self) -> None:
        data = "代码,证券代码\n000001,600000\n".encode("utf-8")
        with self.assertRaises(AmbiguousColumns) as caught:
            parse_csv(data)
        self.assertEqual(caught.exception.code, "ambiguous-code-column")

    def test_no_code_like_column_is_a_parse_failure(self) -> None:
        with self.assertRaises(ParseFailed):
            parse_csv("名称,备注\n平安银行,甲\n".encode("utf-8"))

    def test_header_only_and_blank_files_are_real_zero_results(self) -> None:
        for data in ("代码,名称\n", "\n\n", ""):
            with self.subTest(data=data):
                outcome = parse_csv(data.encode("utf-8"))
                self.assertEqual(outcome.candidates, ())
                self.assertEqual(outcome.declared_total, 0)

    def test_rows_without_a_code_are_skipped_but_counted(self) -> None:
        data = "代码,名称\n000001,平安银行\n,空行\n600000,浦发银行\n".encode("utf-8")
        outcome = parse_csv(data)
        self.assertEqual(codes_of(outcome), ["000001", "600000"])
        self.assertEqual(outcome.declared_total, 3)

    def test_source_credit_footer_is_removed(self) -> None:
        data = "代码,名称\n000001,平安银行\n600000,浦发银行\n数据来源：问财\n".encode("utf-8")
        outcome = parse_csv(data)
        self.assertEqual(outcome.declared_total, 2)
        self.assertEqual(codes_of(outcome), ["000001", "600000"])

    def test_explicit_market_suffix_is_preserved_for_identity(self) -> None:
        data = "code\n000001.SZ\n600000.SH\n".encode("utf-8")
        outcome = parse_csv(data)
        self.assertEqual(codes_of(outcome), ["000001", "600000"])


class TextParseTest(unittest.TestCase):
    """纯代码文本与粘贴表格：两种入口分开，不互相混同（Lite `text_parser.py` 规则）。"""

    def test_pure_code_text_is_not_treated_as_a_table(self) -> None:
        outcome = parse_text("000001\n600519\n300750\n")
        self.assertEqual(outcome.structure["input_mode"], "pure_codes")
        self.assertEqual(codes_of(outcome), ["000001", "600519", "300750"])
        self.assertEqual(outcome.declared_total, 3)
        self.assertEqual([candidate.position for candidate in outcome.candidates], ["第1行", "第2行", "第3行"])

    def test_pure_code_text_refuses_to_scan_a_non_code_line(self) -> None:
        with self.assertRaises(ParseFailed):
            parse_text("000001\n股票名称\n600519\n")

    def test_pasted_tab_table_selects_the_code_column(self) -> None:
        outcome = parse_text("股票代码\t名称\n000001\t平安银行\n600519\t贵州茅台\n")
        self.assertEqual(codes_of(outcome), ["000001", "600519"])
        self.assertEqual(outcome.structure["input_mode"], "table")
        self.assertEqual(outcome.structure["delimiter"], "\t")
        self.assertEqual(outcome.structure["code_column"], "股票代码")
        self.assertEqual(outcome.declared_total, 2)

    def test_pasted_table_with_whitespace_delimiter(self) -> None:
        outcome = parse_text("代码 名称\n000001 平安银行\n")
        self.assertEqual(codes_of(outcome), ["000001"])
        self.assertEqual(outcome.structure["delimiter"], "whitespace")

    def test_pasted_text_footer_is_removed_before_mode_detection(self) -> None:
        # 问财页面复制出来的内容常带一行来源声明：纯代码与表格都要先去掉它。
        pure = parse_text("000001\n600519\n数据来源：问财\n")
        self.assertEqual(codes_of(pure), ["000001", "600519"])
        table = parse_text("股票代码\t名称\n000001\t平安银行\n数据来源：问财\n")
        self.assertEqual(table.declared_total, 1)

    def test_two_code_columns_need_a_choice_with_options_and_preview(self) -> None:
        with self.assertRaises(AmbiguousColumns) as caught:
            parse_text("代码\t证券代码\n000001\t600000\n000002\t600519\n")
        error = caught.exception
        self.assertEqual(error.code, "ambiguous-code-column")
        self.assertEqual([option["value"] for option in error.selection()["options"]], ["0", "1"])
        self.assertEqual(error.selection()["preview"]["rows"][0], ["000001", "600000"])

    def test_a_chosen_column_is_applied(self) -> None:
        outcome = parse_text(
            "代码\t证券代码\n000001\t600000\n",
            options=ParseOptions(code_column=1),
        )
        self.assertEqual(codes_of(outcome), ["600000"])
        self.assertEqual(outcome.structure["code_column"], "证券代码")

    def test_gbk_pasted_text_is_decoded(self) -> None:
        outcome = parse_text("代码\t名称\n000001\t平安银行\n".encode("gbk"))
        self.assertEqual(outcome.structure["encoding"], "gbk")
        self.assertEqual(codes_of(outcome), ["000001"])

    def test_blank_text_is_a_real_zero_result(self) -> None:
        outcome = parse_text("  \n\n")
        self.assertEqual(outcome.candidates, ())
        self.assertEqual(outcome.declared_total, 0)

    def test_sample_files_match_their_documented_results(self) -> None:
        # 随包样本（resources/samples/text/）的预期写在同目录 README 里，这里按文件核对。
        samples = Path(__file__).resolve().parents[2] / "resources" / "samples" / "text"
        pure = parse_text((samples / "pure-codes.txt").read_bytes(), source_name="pure-codes.txt")
        self.assertEqual(codes_of(pure), ["000001", "600519", "300750"])
        self.assertEqual(pure.structure["input_mode"], "pure_codes")
        table = parse_text((samples / "pasted-table.txt").read_bytes(), source_name="pasted-table.txt")
        self.assertEqual(codes_of(table), ["000001", "600000"])
        self.assertEqual(table.declared_total, 2)
        self.assertEqual(table.structure["delimiter"], "\t")
        self.assertEqual(table.structure["code_column"], "股票代码")


if __name__ == "__main__":
    unittest.main()

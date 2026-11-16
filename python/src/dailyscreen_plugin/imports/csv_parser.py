"""CSV 文本解析（提取自 Lite `imports/parsers/csv_parser.py`）。

只用标准库 csv；编码、分隔符与代码列识别走共享表格核心，输出带原始位置的候选。
解析失败时把已经读到的读法（编码、分隔符等）挂在错误上，结果页仍能说明来源是怎么读的。
"""

from __future__ import annotations

import csv
import io

from .decoding import decode_bytes
from .errors import ParseFailed, Rejected
from .models import ParseOptions, ParseOutcome
from .tabular import build_candidates, make_table, select_code_column, strip_source_credit_footer

#: Lite 已确认的常用分隔符：逗号、分号、制表符、竖线。
DELIMITERS = ",;\t|"


def detect_delimiter(text: str) -> str:
    """按样本嗅探分隔符；嗅探失败时退回逗号。"""
    sample = text[:8192]
    try:
        return csv.Sniffer().sniff(sample, delimiters=DELIMITERS).delimiter
    except csv.Error:
        return ","


def parse_csv(
    data: bytes, *, source_name: str = "", options: ParseOptions | None = None
) -> ParseOutcome:
    """把 CSV 内容解析成候选列表（真实零结果返回空候选，不报错）。"""
    decoded = decode_bytes(data)
    text = decoded.text
    structure: dict[str, str] = {"encoding": decoded.encoding, "source_name": source_name}
    if not text.strip():
        return ParseOutcome(candidates=(), declared_total=0, structure=structure)

    try:
        delimiter = detect_delimiter(text)
        structure["delimiter"] = delimiter
        try:
            raw_rows = [list(row) for row in csv.reader(io.StringIO(text), delimiter=delimiter)]
        except csv.Error as error:
            label = "制表符" if delimiter == "\t" else delimiter
            raise ParseFailed(f"CSV 无法按 {label} 读取：{error}") from error
        table = make_table(strip_source_credit_footer(raw_rows))
        if not table.rows:
            # 仅表头或全空：真实零结果
            return ParseOutcome(candidates=(), declared_total=0, structure=structure)

        code_column = select_code_column(
            table, chosen=options.code_column if options is not None else None
        )
        structure["code_column"] = table.column_label(code_column)
        structure["column_index"] = str(code_column)
        structure["has_header"] = "true" if table.has_header else "false"
        return ParseOutcome(
            candidates=build_candidates(table, code_column),
            declared_total=len(table.rows),
            structure=structure,
        )
    except Rejected as error:
        error.structure = dict(structure)
        raise

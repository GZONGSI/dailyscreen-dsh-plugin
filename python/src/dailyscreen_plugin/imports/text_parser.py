"""纯文本与粘贴表格解析（提取自 Lite `imports/parsers/text_parser.py`）。

两种入口分得很清楚，不互相混同：
- 纯代码模式：每一行都是一个股票代码，出现非代码行即明确报错，不扫描正文数字；
- 表格模式：使用逗号/分号/制表符/竖线或空白分隔的多列文本，走共享代码列识别。

有意差异：粘贴内容常带问财的"数据来源：…"尾行，这里与 CSV/XLSX 一样先去掉它，
再判断模式；否则纯代码模式会把这一行当成非法代码，表格模式也会多算一行。
"""

from __future__ import annotations

import csv
import io

from .csv_parser import DELIMITERS, detect_delimiter
from .codes import normalize_code
from .decoding import decode_bytes
from .errors import ParseFailed, Rejected
from .models import ParseOptions, ParseOutcome, ParsedCandidate
from .tabular import (
    build_candidates,
    clean_cell,
    find_header_columns,
    is_code_like,
    is_source_credit,
    make_table,
    select_code_column,
    strip_source_credit_footer,
)

#: 纯代码模式下每行的位置标签（行号按粘贴文本的可见行计）。
PURE_CODES_MODE = "pure_codes"
TABLE_MODE = "table"


def _build_rows(lines: list[str], structure: dict[str, str]) -> list[list[str]]:
    """有分隔符就按 CSV 读，否则按空白拆列（Lite 的粘贴表格规则）。"""
    joined = "\n".join(lines)
    if any(delimiter in joined for delimiter in DELIMITERS):
        delimiter = detect_delimiter(joined)
        structure["delimiter"] = delimiter
        return [list(row) for row in csv.reader(io.StringIO(joined), delimiter=delimiter)]
    structure["delimiter"] = "whitespace"
    return [line.split() for line in lines]


def _parse_pure_codes(lines: list[str], structure: dict[str, str]) -> ParseOutcome:
    """每行一个代码；出现别的内容就明确失败，不去正文里找数字。"""
    structure["input_mode"] = PURE_CODES_MODE
    candidates = []
    for index, line in enumerate(lines, start=1):
        if not is_code_like(line):
            raise ParseFailed(
                f"第 {index} 行不是可识别的股票代码；纯代码文本不会在正文里猜代码，"
                "请删掉非代码内容或改用粘贴表格",
            )
        normalized = normalize_code(line)
        candidates.append(
            ParsedCandidate(
                raw_code=line,
                normalized_code=normalized.code,
                position=f"第{index}行",
                market=normalized.market,
            )
        )
    return ParseOutcome(candidates=tuple(candidates), declared_total=len(lines), structure=structure)


def parse_text(
    data: bytes | str, *, source_name: str = "", options: ParseOptions | None = None
) -> ParseOutcome:
    """解析粘贴或键入的文本块；空内容按真实零结果返回。"""
    if isinstance(data, bytes):
        decoded = decode_bytes(data)
        text, encoding = decoded.text, decoded.encoding
    else:
        text, encoding = data, "text"
    structure: dict[str, str] = {"encoding": encoding, "source_name": source_name, "input_mode": TABLE_MODE}
    lines = [line for line in (raw.strip() for raw in text.replace("\r\n", "\n").splitlines()) if line]
    # 来源声明要在判断分隔符与模式之前删掉：一行没有制表符的尾注会把嗅探带偏。
    while lines and is_source_credit([lines[-1]]):
        lines.pop()
    if not lines:
        return ParseOutcome(candidates=(), declared_total=0, structure=structure)

    rows = strip_source_credit_footer(_build_rows(lines, structure))
    if not rows:
        return ParseOutcome(candidates=(), declared_total=0, structure=structure)
    if all(len(row) == 1 for row in rows) and not _first_row_names_code_column(rows[0]):
        return _parse_pure_codes([row[0] for row in rows], structure)

    table = make_table(rows)
    if not table.rows:
        return ParseOutcome(candidates=(), declared_total=0, structure=structure)
    try:
        code_column = select_code_column(
            table, chosen=options.code_column if options is not None else None
        )
    except Rejected as error:
        error.structure = dict(structure)
        raise
    structure["code_column"] = table.column_label(code_column)
    structure["column_index"] = str(code_column)
    structure["has_header"] = "true" if table.has_header else "false"
    return ParseOutcome(
        candidates=build_candidates(table, code_column),
        declared_total=len(table.rows),
        structure=structure,
    )


def _first_row_names_code_column(row: list[str]) -> bool:
    """首行只有一个单元格，但它明确写着"股票代码"时仍按表格读（否则会被当纯代码）。"""
    return bool(find_header_columns(tuple(clean_cell(cell) for cell in row)))

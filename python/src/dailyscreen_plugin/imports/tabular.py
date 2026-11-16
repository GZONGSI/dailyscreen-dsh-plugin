"""表格解析核心（提取自 Lite `imports/parsers/tabular.py`）。

CSV、粘贴表格与 XLSX 共用同一套业务规则：先判断表头，再在"列内容中代码占比
足够"的列里选代码列；多列同时符合时返回需要选择，而不是猜一个。价格、序号等即使
命中证券库也不因数值形状被当作代码列。

需要选择时给界面的是**可选项 + 最小预览**：选项只列举真正能选的列，预览最多 5 行、
12 列，保证一次响应装得进一帧。
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

from .codes import normalize_code
from .errors import AmbiguousColumns, ParseFailed
from .models import MAX_PREVIEW_COLUMNS, MAX_PREVIEW_ROWS, ParsedCandidate, clip_for_display

#: 表头明确表示"股票代码"的别名，命中即可直接确定代码列。
#: 不收录单独的"股票"：该列名常指向名称列，宁可让代码列按内容比例兜底判断。
CODE_HEADER_ALIASES = {
    "代码",
    "股票代码",
    "证券代码",
    "证券代号",
    "code",
    "symbol",
    "ticker",
    "security code",
    "securitycode",
    "stockcode",
    "stock code",
    "ts_code",
    "tscode",
    "wind代码",
}

#: 明确表示"非股票代码"语义的列名：即使内容恰好是 6 位数字，也不自动采用。
NON_CODE_HEADER_ALIASES = {
    "序号",
    "编号",
    "排序",
    "数量",
    "成交额",
    "成交金额",
    "成交额(元)",
    "成交额(万)",
    "成交量",
    "金额",
    "价格",
    "最新价",
    "收盘价",
    "开盘价",
    "最高价",
    "最低价",
    "涨跌幅",
    "涨幅",
    "跌幅",
    "换手率",
    "总市值",
    "流通市值",
    "市盈率",
    "市净率",
    "日期",
    "时间",
    "no",
    "no.",
    "index",
    "amount",
    "price",
    "close",
    "open",
    "high",
    "low",
    "volume",
    "turnover",
    "pe",
    "pb",
    "date",
}

#: 列内容里形似代码的占比下限。
MIN_CODE_RATIO = 0.6

#: 歧义提示最多列举几列：列名来自来源，不能把成千上万个名字拼进一条消息。
MAX_LISTED_COLUMNS = 5

_SOURCE_CREDIT = re.compile(r"^数据来源(?:于)?\s*[:：]\s*\S", re.IGNORECASE)


def listed_columns(table: "Table", columns: list[int]) -> str:
    """把列号写成一句可读的提示；超过上限只列举前几列并给出总数。"""
    labels = [table.column_label(column) for column in columns[:MAX_LISTED_COLUMNS]]
    text = "、".join(labels)
    return text if len(columns) <= MAX_LISTED_COLUMNS else f"{text} 等 {len(columns)} 列"


def preview(table: "Table", *, columns: list[int] | None = None) -> dict[str, Any]:
    """最小预览：前几行与前几列（超长单元格照回显上限截断）。

    `columns` 给定时只预览这些列；界面用它说明"这几列里到底放了什么"。
    """
    width = table.width
    visible = list(range(width)) if columns is None else [column for column in columns if column < width]
    shown = visible[:MAX_PREVIEW_COLUMNS]
    headers = [table.column_label(column) for column in shown]
    rows = [
        [clip_for_display(row[column]) if column < len(row) else "" for column in shown]
        for row in table.rows[:MAX_PREVIEW_ROWS]
    ]
    return {"headers": headers, "rows": rows, "width": width}


def column_options(
    table: "Table", columns: list[int], *, detail: str | None = None
) -> list[dict[str, str]]:
    """列选项：值用 0 起的下标（跨语言稳定），标签用来源里的列名。"""
    options: list[dict[str, str]] = []
    for column in columns:
        ratio = _column_ratio(table, column)
        options.append(
            {
                "value": str(column),
                "label": table.column_label(column),
                "detail": detail
                if detail is not None
                else f"{ratio[1]} 个形似代码的值，占比 {ratio[0]:.0%}",
            }
        )
    return options


def _column_ratio(table: "Table", column: int) -> tuple[float, int]:
    total = 0
    codes = 0
    for row in table.rows:
        if column < len(row) and row[column]:
            total += 1
            if is_code_like(row[column]):
                codes += 1
    return (codes / total if total else 0.0, codes)


def _ambiguous_columns(
    table: "Table", message: str, columns: list[int], *, detail: str | None
) -> AmbiguousColumns:
    error = AmbiguousColumns(message, code="ambiguous-code-column")
    error.kind = "column"
    error.options = column_options(table, columns, detail=detail)
    error.preview = preview(table, columns=columns)
    return error


@dataclass(frozen=True)
class Table:
    """规整后的表格：可选表头与数据行（全部按字符串保存）。"""

    header: tuple[str, ...]
    rows: tuple[tuple[str, ...], ...]
    has_header: bool
    first_data_line: int

    @property
    def width(self) -> int:
        return max((len(row) for row in self.rows), default=len(self.header))

    def column_label(self, column: int) -> str:
        if self.has_header and column < len(self.header) and self.header[column]:
            return clip_for_display(self.header[column])
        return f"第{column + 1}列"


def clean_cell(value: object) -> str:
    return ("" if value is None else str(value)).strip().strip('"').strip("'")


#: 问财导出会用字面量 `undefined`/`null` 填充其余列：它们不是数据，不参与"是否独占一行"。
_PLACEHOLDERS = {"undefined", "null"}


def is_source_credit(cells: list[str]) -> bool:
    """一行的有效内容只有一个单元格、且是"数据来源：…"时，视为来源声明而不是数据。"""
    values = [
        clean_cell(cell)
        for cell in cells
        if clean_cell(cell) and clean_cell(cell).lower() not in _PLACEHOLDERS
    ]
    return len(values) == 1 and bool(_SOURCE_CREDIT.match(values[0]))


def strip_source_credit_footer(rows: list[list[str]]) -> list[list[str]]:
    """移除文件末尾独占一行的来源声明，不吞掉中间的异常数据行。"""
    end = len(rows)
    while end and not any(clean_cell(cell) for cell in rows[end - 1]):
        end -= 1
    while end and is_source_credit(rows[end - 1]):
        end -= 1
    return rows[:end]


def is_code_like(value: str) -> bool:
    return normalize_code(value).valid


def find_header_columns(row: tuple[str, ...]) -> list[int]:
    """返回所有列名明确表示"股票代码"的列号，保留出现顺序。"""
    normalized = [clean_cell(cell).lower() for cell in row]
    aliases = {alias.replace(" ", "") for alias in CODE_HEADER_ALIASES}
    return [index for index, cell in enumerate(normalized) if cell.replace(" ", "") in aliases]


def row_is_header(row: tuple[str, ...]) -> tuple[bool, int | None]:
    """判断首行是否为表头；返回 (是否表头, 命中别名的列号)。"""
    alias_columns = find_header_columns(row)
    if alias_columns:
        return True, alias_columns[0]
    normalized = [clean_cell(cell) for cell in row]
    has_code = any(is_code_like(cell) for cell in normalized)
    has_text = any(cell and not is_code_like(cell) for cell in normalized)
    if not has_code and has_text:
        return True, None
    return False, None


def make_table(raw_rows: list[list[str]]) -> Table:
    """把原始行规整为 Table：丢弃全空行，并按需识别表头。"""
    rows = [tuple(clean_cell(cell) for cell in row) for row in raw_rows if any(clean_cell(cell) for cell in row)]
    if not rows:
        return Table(header=(), rows=(), has_header=False, first_data_line=1)
    has_header, _ = row_is_header(rows[0])
    if has_header:
        return Table(header=rows[0], rows=tuple(rows[1:]), has_header=True, first_data_line=2)
    return Table(header=(), rows=tuple(rows), has_header=False, first_data_line=1)


def is_non_code_label(label: str) -> bool:
    text = clean_cell(label).lower().replace(" ", "")
    return text in {alias.replace(" ", "") for alias in NON_CODE_HEADER_ALIASES}


def code_ratios(table: Table) -> list[tuple[int, float, int]]:
    """每列的（列号、形似代码占比、形似代码个数），只保留占比达标的列。"""
    ratios: list[tuple[int, float, int]] = []
    for column in range(table.width):
        total = 0
        codes = 0
        for row in table.rows:
            if column < len(row):
                cell = row[column]
                if cell:
                    total += 1
                    if is_code_like(cell):
                        codes += 1
        ratio = codes / total if total else 0.0
        if codes > 0 and ratio >= MIN_CODE_RATIO:
            ratios.append((column, ratio, codes))
    return ratios


def select_code_column(table: Table, *, chosen: int | None = None) -> int:
    """确定代码列；明确不了时抛 `AmbiguousColumns` 或 `ParseFailed`。

    `chosen` 是用户在批次内确认过的列号（0 起）：给定时直接采用，不再重新判断。
    """
    if chosen is not None:
        if 0 <= chosen < max(table.width, 1):
            return chosen
        raise ParseFailed(f"选择的代码列超出范围：第 {chosen + 1} 列")

    header_columns = find_header_columns(table.header) if table.has_header else []
    if len(header_columns) > 1:
        raise _ambiguous_columns(
            table,
            "存在多个明确的股票代码列：" + listed_columns(table, header_columns),
            header_columns,
            detail="列名明确指示股票代码",
        )
    if header_columns:
        return header_columns[0]

    ratios = code_ratios(table)
    if not ratios:
        if table.width == 1:
            return 0
        raise ParseFailed("无法在来源中确定股票代码列")

    eligible = [
        (column, ratio, codes)
        for column, ratio, codes in ratios
        if not (table.has_header and is_non_code_label(table.header[column] if column < len(table.header) else ""))
    ]
    if not eligible:
        raise _ambiguous_columns(
            table,
            "内容形似股票代码的列名表示其他含义：" + listed_columns(table, [column for column, _, _ in ratios]),
            [column for column, _, _ in ratios],
            detail="列名指示非代码语义；如确为股票代码请手动选择",
        )
    if len(eligible) > 1:
        raise _ambiguous_columns(
            table,
            "存在多个候选股票代码列：" + listed_columns(table, [column for column, _, _ in eligible]),
            [column for column, _, _ in eligible],
            detail=None,
        )
    return eligible[0][0]


def build_candidates(table: Table, code_column: int) -> tuple["ParsedCandidate", ...]:
    """按代码列取出候选：保留原始值、规范化代码、显式市场与位置。"""
    candidates: list[ParsedCandidate] = []
    for offset, row in enumerate(table.rows):
        line = table.first_data_line + offset
        raw_value = row[code_column] if code_column < len(row) else ""
        if not raw_value:
            continue
        normalized = normalize_code(raw_value)
        candidates.append(
            ParsedCandidate(
                raw_code=raw_value,
                normalized_code=normalized.code if normalized.valid else raw_value,
                position=f"第{line}行",
                market=normalized.market if normalized.valid else None,
            )
        )
    return tuple(candidates)

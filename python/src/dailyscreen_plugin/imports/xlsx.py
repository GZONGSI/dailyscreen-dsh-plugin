"""XLSX 读取与解析（业务规则提取自 Lite `imports/parsers/xlsx_parser.py`）。

规则与取舍：
- 只读 `.xlsx`/`.xlsm` 的包内 XML（标准库 `zipfile` + `xml`），不引入 openpyxl：
  插件随包分发源码、运行时不联网安装依赖，读取面只需要"工作表、单元格文本、显示格式"。
- 数值单元格按 Excel 的显示格式还原文本：`000000` 这类纯零占位会补回前导零，
  其余整数按整数展示；代码身份仍按文本判定。
- 公式单元格若没有缓存值，明确失败并说明下一步，不把缺失/陈旧缓存当成权威代码。
- 多个非空工作表需要用户选择；工作簿本身的问题（损坏、旧版 `.xls`）只让这一个来源失败。
"""

from __future__ import annotations

import io
import re
import zipfile
from dataclasses import dataclass, replace
from xml.etree import ElementTree as ET

from .errors import AmbiguousSheets, ParseFailed, Rejected
from .models import (
    MAX_ECHO_CHARS,
    MAX_PREVIEW_COLUMNS,
    MAX_PREVIEW_ROWS,
    MAX_SELECTION_OPTIONS,
    ParseOptions,
    ParseOutcome,
    clip_for_display,
)
from .tabular import build_candidates, make_table, select_code_column, strip_source_credit_footer

_MAIN = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
_ZERO_FORMAT = re.compile(r"^0+$")
_COLUMN_REF = re.compile(r"^([A-Za-z]+)(\d+)$")

#: 单个工作表的解压大小与行数上限：20 MiB 的 xlsx 解开后可能很大，先挡住再解析。
MAX_SHEET_XML_BYTES = 64 * 1024 * 1024
MAX_SHEET_ROWS = 20_000


@dataclass(frozen=True)
class Sheet:
    """一张工作表：文本化的行、公式无缓存的列号、是否因上限被截断。"""

    name: str
    rows: tuple[tuple[str, ...], ...]
    formula_columns: frozenset[int]
    truncated: bool

    @property
    def has_content(self) -> bool:
        return self.truncated or bool(self.formula_columns) or any(any(cell for cell in row) for row in self.rows)


@dataclass(frozen=True)
class Workbook:
    """读出来的工作簿；`non_empty` 只保留真有内容的表，空表不参与选择。"""

    sheets: tuple[Sheet, ...]

    @property
    def non_empty(self) -> tuple[Sheet, ...]:
        return tuple(sheet for sheet in self.sheets if sheet.has_content)


def _text(element: ET.Element | None) -> str:
    if element is None:
        return ""
    return "".join(node.text or "" for node in element.iter(f"{_MAIN}t"))


def _attribute(element: ET.Element, name: str) -> str | None:
    """按本地名取属性：关系命名空间在 strict OOXML 与普通 OOXML 里不一样。"""
    for key, value in element.attrib.items():
        if key == name or key.endswith(f"}}{name}"):
            return value
    return None


def _column_index(reference: str | None) -> int | None:
    match = _COLUMN_REF.match(reference or "")
    if match is None:
        return None
    index = 0
    for character in match.group(1).upper():
        index = index * 26 + (ord(character) - 64)
    return index - 1


def _read_shared_strings(archive: zipfile.ZipFile) -> tuple[str, ...]:
    try:
        data = archive.read("xl/sharedStrings.xml")
    except KeyError:
        return ()
    root = ET.fromstring(data)
    return tuple(_text(item) for item in root.iter(f"{_MAIN}si"))


def _read_cell_formats(archive: zipfile.ZipFile) -> tuple[str | None, ...]:
    """单元格样式下标 → 数字格式代码（只关心前导零这类纯零占位格式）。"""
    try:
        data = archive.read("xl/styles.xml")
    except KeyError:
        return ()
    root = ET.fromstring(data)
    codes: dict[str, str] = {}
    for node in root.iter(f"{_MAIN}numFmt"):
        identifier = node.get("numFmtId")
        if identifier is not None:
            codes[identifier] = node.get("formatCode") or ""
    formats: list[str | None] = []
    cell_xfs = root.find(f"{_MAIN}cellXfs")
    for node in () if cell_xfs is None else cell_xfs:
        # 只收 cellXfs 下的样式定义：cellStyleXfs 是另一层，混用会让下标错位。
        formats.append(codes.get(node.get("numFmtId") or "0"))
    return tuple(formats)


def _format_number(raw: str, format_code: str | None) -> str:
    """按显示格式还原数值：纯零占位补前导零，其余整数直接展示，非整数保持原样。"""
    try:
        value = float(raw)
    except ValueError:
        return raw
    if not value.is_integer():
        return raw
    integer = int(value)
    code = (format_code or "").strip()
    if _ZERO_FORMAT.match(code):
        return str(integer).zfill(len(code))
    return str(integer)


def _cell_text(cell: ET.Element, shared: tuple[str, ...], formats: tuple[str | None, ...]) -> tuple[str, bool]:
    """一个单元格的文本；第二个返回值表示"公式且没有缓存值"。"""
    kind = cell.get("t")
    raw = cell.findtext(f"{_MAIN}v") or ""
    if cell.find(f"{_MAIN}f") is not None and raw == "":
        return "", True
    if kind == "inlineStr":
        return _text(cell.find(f"{_MAIN}is")), False
    if kind == "s":
        try:
            index = int(raw)
        except ValueError:
            return "", False
        return (shared[index] if 0 <= index < len(shared) else ""), False
    if raw == "":
        return "", False
    if kind in (None, "n"):
        style = cell.get("s") or "0"
        format_code = formats[int(style)] if style.isdigit() and int(style) < len(formats) else None
        return _format_number(raw, format_code), False
    return raw, False


def _read_sheet(
    archive: zipfile.ZipFile,
    name: str,
    target: str,
    shared: tuple[str, ...],
    formats: tuple[str | None, ...],
) -> Sheet:
    info = archive.getinfo(target)
    if info.file_size > MAX_SHEET_XML_BYTES:
        raise ParseFailed("工作表内容过大，无法在插件内解析；请只保留需要的列与行后重新上传")
    root = ET.fromstring(archive.read(target))
    rows: list[tuple[str, ...]] = []
    formula_columns: set[int] = set()
    truncated = False
    for row_node in root.iter(f"{_MAIN}row"):
        if len(rows) >= MAX_SHEET_ROWS:
            truncated = True
            break
        cells: dict[int, str] = {}
        for cell in row_node.iter(f"{_MAIN}c"):
            column = _column_index(cell.get("r"))
            if column is None:
                continue
            text, missing_cache = _cell_text(cell, shared, formats)
            if missing_cache:
                formula_columns.add(column)
            cells[column] = text
        width = max(cells) + 1 if cells else 0
        rows.append(tuple(cells.get(column, "") for column in range(width)))
    return Sheet(name=name, rows=tuple(rows), formula_columns=frozenset(formula_columns), truncated=truncated)


def _sheet_targets(archive: zipfile.ZipFile) -> dict[str, str]:
    try:
        data = archive.read("xl/_rels/workbook.xml.rels")
    except KeyError:
        return {}
    root = ET.fromstring(data)
    targets: dict[str, str] = {}
    for node in root:
        identifier = _attribute(node, "Id")
        target = node.get("Target") or ""
        if identifier is None or target == "":
            continue
        cleaned = target.lstrip("/")
        targets[identifier] = cleaned if cleaned.startswith("xl/") else f"xl/{cleaned}"
    return targets


def read_workbook(data: bytes) -> Workbook:
    """读出工作簿里所有工作表的文本行；结构损坏时明确失败。"""
    try:
        archive = zipfile.ZipFile(io.BytesIO(data))
    except (zipfile.BadZipFile, OSError) as error:
        raise ParseFailed("无法读取 XLSX 文件，请确认它没有损坏（旧版 .xls 请另存为 .xlsx 后重新上传）") from error
    with archive:
        try:
            workbook_root = ET.fromstring(archive.read("xl/workbook.xml"))
            targets = _sheet_targets(archive)
            shared = _read_shared_strings(archive)
            formats = _read_cell_formats(archive)
        except (KeyError, ET.ParseError, zipfile.BadZipFile, OSError) as error:
            raise ParseFailed("XLSX 缺少必要部件或结构损坏，请用 Excel 重新另存为 .xlsx 后上传") from error
        sheets: list[Sheet] = []
        for node in workbook_root.iter(f"{_MAIN}sheet"):
            name = node.get("name") or ""
            target = targets.get(_attribute(node, "id") or "")
            if target is None:
                continue
            try:
                sheets.append(
                    _read_sheet(archive, name=name, target=target, shared=shared, formats=formats)
                )
            except (KeyError, ET.ParseError, zipfile.BadZipFile, OSError) as error:
                raise ParseFailed(f"工作表「{name}」无法读取，请用 Excel 重新另存为 .xlsx 后上传") from error
        return Workbook(sheets=tuple(sheets))


def _sheet_preview(sheet: Sheet) -> dict[str, object]:
    """工作表选择用的小预览：按原始网格展示前几行，不做表头判断。"""
    width = max((len(row) for row in sheet.rows), default=0)
    shown = min(width, MAX_PREVIEW_COLUMNS)
    return {
        "headers": [f"第{index + 1}列" for index in range(shown)],
        "rows": [
            [clip_for_display(row[index], MAX_ECHO_CHARS) if index < len(row) else "" for index in range(shown)]
            for row in sheet.rows[:MAX_PREVIEW_ROWS]
        ],
        "width": width,
    }


def parse_xlsx(
    data: bytes, *, source_name: str = "", options: ParseOptions | None = None
) -> ParseOutcome:
    """解析 XLSX；工作表或代码列不唯一时抛出带选项与预览的待选择错误。"""
    workbook = read_workbook(data)
    non_empty = workbook.non_empty
    structure: dict[str, str] = {"source_name": source_name, "sheet_count": str(len(workbook.sheets))}
    if not non_empty:
        return ParseOutcome(candidates=(), declared_total=0, structure=structure)

    selected = options.sheet if options is not None else None
    if selected is None:
        if len(non_empty) > 1:
            error = AmbiguousSheets(
                "工作簿有多个非空工作表：" + "、".join(sheet.name for sheet in non_empty[:MAX_SELECTION_OPTIONS])
            )
            error.kind = "sheet"
            error.options = [
                {"value": sheet.name, "label": sheet.name, "detail": f"{len(sheet.rows)} 行"}
                for sheet in non_empty[:MAX_SELECTION_OPTIONS]
            ]
            error.preview = _sheet_preview(non_empty[0])
            raise error.attach(structure)
        selected = non_empty[0].name

    sheet = next((candidate for candidate in workbook.sheets if candidate.name == selected), None)
    if sheet is None:
        raise ParseFailed(f"选择的工作表不存在：{selected}")
    structure["sheet"] = selected
    if sheet.truncated:
        raise ParseFailed(
            f"工作表「{selected}」超过 {MAX_SHEET_ROWS} 行；请拆分成多个文件后重新上传"
        ).attach(structure)

    rows = strip_source_credit_footer([list(row) for row in sheet.rows])
    table = make_table(rows)
    if not table.rows:
        if sheet.formula_columns:
            raise ParseFailed(
                f"工作表「{selected}」有公式单元格且没有缓存值，内容无法可靠读取；"
                "请在 Excel 里把代码列改为数值后重新上传（不运行公式）"
            )
        return ParseOutcome(candidates=(), declared_total=0, structure=structure)

    try:
        code_column = select_code_column(
            table, chosen=options.code_column if options is not None else None
        )
    except Rejected as error:
        raise error.attach(structure)
    if code_column in sheet.formula_columns:
        raise ParseFailed(
            f"工作表「{selected}」的代码列里有公式且没有可信缓存值；"
            "请在 Excel 里把代码列改为数值后重新上传（不运行公式）"
        )
    structure["code_column"] = table.column_label(code_column)
    structure["column_index"] = str(code_column)
    structure["has_header"] = "true" if table.has_header else "false"
    candidates = build_candidates(table, code_column)
    if len(workbook.sheets) > 1:
        candidates = tuple(
            replace(candidate, position=f"{selected}!{candidate.position}") for candidate in candidates
        )
    return ParseOutcome(
        candidates=candidates,
        declared_total=len(table.rows),
        structure=structure,
    )

"""生成随包分发的 XLSX 边界样本（提交产物，测试运行时只读这些文件）。

真实文件（问财导出的 `wencai-new-high-120d.xlsx`）来自 Lite 留存的原件，见同目录
`README.md`；这里只生成"真实样本里没有、但业务必须精确覆盖"的边界：多工作表、
多个代码列、数值单元格的前导零显示格式、公式无缓存。

运行时读取 XLSX 只依赖标准库；本脚本只在需要重新生成样本时使用，因此允许用
openpyxl（本机 Python 已安装）写出更接近真实 Excel 的结构。

用法：`python scripts/samples/make-xlsx-samples.py`
"""

from __future__ import annotations

from pathlib import Path

from openpyxl import Workbook

OUT = Path(__file__).resolve().parents[2] / "resources" / "samples" / "xlsx"


def two_sheets() -> None:
    """两个非空工作表：必须让用户选，不能擅自取第一个。"""
    workbook = Workbook()
    notes = workbook.active
    notes.title = "说明"
    notes.append(["本次候选在第二个工作表"])
    notes.append(["数据来源：问财"])
    codes = workbook.create_sheet("候选")
    codes.append(["股票代码"])
    codes.append(["000001"])
    codes.append(["600519"])
    workbook.save(OUT / "two-sheets.xlsx")


def two_code_columns() -> None:
    """两个明确写着代码的列；数值列用 000000 显示格式，读出来必须保留前导零。"""
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "选股结果"
    sheet.append(["股票代码", "证券代码", "名称", "现价(元)"])
    for value, symbol, name, price in (
        (1, "600000.SH", "浦发银行", 8.5),
        (600519, "600519.SH", "贵州茅台", 1500.0),
    ):
        sheet.append([value, symbol, name, price])
        sheet.cell(row=sheet.max_row, column=1).number_format = "000000"
    workbook.save(OUT / "two-code-columns.xlsx")


def formula_without_cache() -> None:
    """代码列有公式且没有缓存值：必须明确失败并说明下一步，不能当成空单元格丢掉。"""
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "选股结果"
    sheet.append(["股票代码"])
    sheet.append(["=1+0"])
    sheet.append(["600519"])
    workbook.save(OUT / "formula-no-cache.xlsx")


def two_sheets_two_code_columns() -> None:
    """两个非空工作表 + 第二个表里两个代码列：先选工作表，再选列。"""
    workbook = Workbook()
    notes = workbook.active
    notes.title = "说明"
    notes.append(["候选在第二个工作表"])
    sheet = workbook.create_sheet("候选")
    sheet.append(["股票代码", "证券代码", "名称"])
    sheet.append(["000001", "600000.SH", "甲"])
    sheet.append(["600519", "600519.SH", "乙"])
    workbook.save(OUT / "two-sheets-two-code-columns.xlsx")


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    two_sheets()
    two_code_columns()
    two_sheets_two_code_columns()
    formula_without_cache()
    for path in sorted(OUT.glob("*.xlsx")):
        print(f"{path.name}  {path.stat().st_size} bytes")


if __name__ == "__main__":
    main()

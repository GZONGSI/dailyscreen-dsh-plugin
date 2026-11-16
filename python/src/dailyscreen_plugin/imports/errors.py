"""导入模块的错误类型。

`Rejected` 表示某个来源不能发布，但**不影响同一请求的其他来源**，会落成被拒批次；
整次请求不成立的情况（原件丢失、身份冲突）由服务层抛 `DomainError`。

其中"需要用户选择才能继续"的一类（多工作表、多代码列）另带可展示的选项与最小预览：
批次停在待选择，用户在原批次里确认后继续，不判为失败。
"""

from __future__ import annotations

from typing import Any


class Rejected(Exception):
    """一个来源不能发布；`code` 与 `message` 会原样显示在批次结果里。

    `structure` 记录解析器已经读到的事实（编码、分隔符等），即使这个来源最终没有发布，
    结果页也能说清"它是怎么被读出来的"。`kind`/`options`/`preview` 只在需要用户选择时填写。
    """

    code = "import-rejected"

    def __init__(self, message: str, *, code: str | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.structure: dict[str, str] = {}
        #: 需要选择时是 `sheet` 或 `column`；普通失败为 None。
        self.kind: str | None = None
        #: 可选项：`[{"value": ..., "label": ..., "detail": ...}]`，值都是字符串。
        self.options: list[dict[str, str]] = []
        #: 最小预览：`{"headers": [...], "rows": [[...]], "width": 实际列数}`。
        self.preview: dict[str, Any] | None = None
        if code is not None:
            self.code = code

    def selection(self) -> dict[str, Any] | None:
        """待选择时给界面与存储用的形状；普通失败返回 None。"""
        if self.kind is None:
            return None
        value: dict[str, Any] = {"kind": self.kind, "message": self.message, "options": list(self.options)}
        if self.preview is not None:
            value["preview"] = self.preview
        return value

    def attach(self, structure: dict[str, str]) -> "Rejected":
        """把解析器已经读到的读法挂到错误上，再抛给服务层。"""
        self.structure = dict(structure)
        return self


class UnsupportedFormat(Rejected):
    """本版本还不支持的来源格式。"""

    code = "unsupported-format"


class DecodeFailed(Rejected):
    """按 UTF-8 / GBK 都解不开的文件。"""

    code = "decode-failed"


class ParseFailed(Rejected):
    """表格结构无法解析（字段超限、不是表格、公式没有可信缓存等）。"""

    code = "parse-failed"


class AmbiguousColumns(Rejected):
    """无法自动确定股票代码列；批次停在待选择，等用户确认列。"""

    code = "ambiguous-code-column"


class AmbiguousSheets(Rejected):
    """工作簿里有多个非空工作表；批次停在待选择，等用户确认工作表。"""

    code = "ambiguous-sheet"

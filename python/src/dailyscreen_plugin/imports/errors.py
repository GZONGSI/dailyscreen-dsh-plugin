"""导入模块的错误类型。

`Rejected` 表示某个来源不能发布，但**不影响同一请求的其他来源**，会落成被拒批次；
整次请求不成立的情况（原件丢失、身份冲突）由服务层抛 `DomainError`。
"""

from __future__ import annotations


class Rejected(Exception):
    """一个来源不能发布；`code` 与 `message` 会原样显示在批次结果里。

    `structure` 记录解析器已经读到的事实（编码、分隔符等），即使这个来源最终没有发布，
    结果页也能说清"它是怎么被读出来的"。
    """

    code = "import-rejected"

    def __init__(self, message: str, *, code: str | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.structure: dict[str, str] = {}
        if code is not None:
            self.code = code


class UnsupportedFormat(Rejected):
    """本版本还不支持的来源格式（XLSX、文本、链接由后续工单提供）。"""

    code = "unsupported-format"


class DecodeFailed(Rejected):
    """按 UTF-8 / GBK 都解不开的文件。"""

    code = "decode-failed"


class ParseFailed(Rejected):
    """表格结构无法解析（字段超限、不是表格等）。"""

    code = "parse-failed"


class AmbiguousColumns(Rejected):
    """无法自动确定股票代码列；批次停在待选择，等用户确认列。"""

    code = "ambiguous-code-column"

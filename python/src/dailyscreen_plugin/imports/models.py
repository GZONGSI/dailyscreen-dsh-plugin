"""导入的数据形状与业务常量。

这些类型只描述业务事实，不携带数据库行或文件句柄；服务层负责把它们与存储行互换。
"""

from __future__ import annotations

from dataclasses import dataclass, field

#: 批次状态。四态之外另有"待选择"（多个工作表/代码列）与"待确认"（链接来源补录）。
STATUS_PUBLISHED = "published"
STATUS_EMPTY = "empty"
STATUS_ALL_UNKNOWN = "all_unknown"
STATUS_REJECTED = "rejected"
STATUS_AWAITING_SELECTION = "awaiting_selection"
STATUS_AWAITING_CONFIRMATION = "awaiting_confirmation"

#: 需要用户在原批次里做一次选择才能继续的状态。
AWAITING_STATUSES = (STATUS_AWAITING_SELECTION, STATUS_AWAITING_CONFIRMATION)

#: 批次内逐行结果。
OUTCOME_IMPORTED = "imported"
OUTCOME_DUPLICATE = "duplicate"
OUTCOME_SKIPPED = "skipped"

#: 逐行发布影响：新增、合并、重新归类、仅追加来源。
EFFECT_NEW = "new"
EFFECT_MERGED = "merged"
EFFECT_REOPENED = "reopened"
EFFECT_SOURCE_ONLY = "source_only"

#: 一次提交的上限：来源数、单来源字节数与总字节数（一次读进内存，必须封顶）。
MAX_SOURCES = 30
MAX_SOURCE_BYTES = 20 * 1024 * 1024
MAX_TOTAL_BYTES = 40 * 1024 * 1024

#: 逐股明细的分页上限（一次响应必须能装进一帧）。
DEFAULT_STOCK_PAGE = 100
MAX_STOCK_PAGE = 500

#: 最近批次列表的上限。
MAX_RECENT_BATCHES = 50

#: 待选择时给用户看的选项与预览上限：一帧要装得下，选项只列举真正可选的那些。
MAX_SELECTION_OPTIONS = 20
MAX_PREVIEW_ROWS = 5
MAX_PREVIEW_COLUMNS = 12

#: 一次补录/草稿的代码行数与正文字符上限：够用又不会把一帧撑爆。
MAX_CODE_LINES = 5_000
MAX_SUPPLEMENT_CHARS = 50_000

#: 一个批次的解析选项累积条目上限（先选工作表、再选代码列）。
MAX_RESOLVE_STEPS = 5


#: 回显来源文本的上限：一整页明细要装得进一帧，完整内容以保存的原件为准。
MAX_ECHO_CHARS = 40

#: 错误/提示文本的上限：消息要能说清原因和下一步，但绝不能因为一段异常文本撑爆一帧。
MAX_MESSAGE_CHARS = 200


def clip_for_display(value: str, limit: int = MAX_ECHO_CHARS) -> str:
    """回显用：超长文本截断并标记；逐股身份仍按全文判定，原件保留完整内容。"""
    return value if len(value) <= limit else value[:limit] + "…"


def clip_read_as(structure: dict[str, str]) -> dict[str, str]:
    return {key: clip_for_display(str(value)) for key, value in structure.items()}


@dataclass(frozen=True)
class ParsedCandidate:
    """来源里的一行代码：原始值、规范化值、显式市场与所在位置。"""

    raw_code: str
    normalized_code: str
    position: str
    market: str | None = None


@dataclass(frozen=True)
class ParseOutcome:
    """一次解析的结论。

    `declared_total` 是来源声明的记录行数（用于区分"真实零结果"与"解析不出代码"）；
    `structure` 记录实际读法（编码、分隔符、代码列），供结果页与问题定位核对。
    """

    candidates: tuple[ParsedCandidate, ...]
    declared_total: int
    structure: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class ParseOptions:
    """用户在批次内确认过的解析选项：工作表名与代码列下标（0 起）。

    同一批次里可以先选工作表、再选代码列；每次确认都把已选的选项累积下来，
    所以"原件 + 累积选项"才是这一批次当前的实际读法。
    """

    sheet: str | None = None
    code_column: int | None = None


@dataclass(frozen=True)
class SourceDeclaration:
    """调用方声明的一个来源：类型、显示名与上传暂存引用。"""

    kind: str
    name: str
    staging_id: str


@dataclass(frozen=True)
class AcceptedSource:
    """受理后固定的一个来源：声明、内容摘要、原件文件名与内容是否可读。

    `content` 为 None 表示这个来源的原件不可用，`archive_error` 说明原因：
    原件丢失（`source-missing`）或内容与登记摘要不一致（`source-corrupt`）。
    """

    position: int
    declaration: SourceDeclaration
    digest: str
    archive_name: str
    content: bytes | None
    archive_error: str | None = None

    @property
    def readable(self) -> bool:
        return self.content is not None

    @property
    def batch_id(self) -> str:
        """批次身份与原件文件名同源：`<批次身份>.src`。"""
        return self.archive_name.removesuffix(".src")


@dataclass(frozen=True)
class BatchStock:
    """批次明细的一行：来源位置、代码、识别结果与本次发布影响。"""

    position: int
    label: str
    raw_code: str
    normalized_code: str
    outcome: str
    security_id: str | None = None
    reason: str | None = None
    effect: str | None = None


@dataclass(frozen=True)
class BatchDraft:
    """准备落库的批次事实；发布影响（新增/合并/重新归类）在事务内回填。"""

    batch_id: str
    request_id: str
    position: int
    kind: str
    name: str
    source_ref: str
    source_digest: str
    import_date: str
    received_at: str
    status: str
    declared_total: int | None
    parsed_count: int
    unique_count: int
    recognized_count: int
    skipped_count: int
    new_count: int
    merged_count: int
    reopened_count: int
    error_code: str | None
    error_message: str | None
    completed_at: str | None
    stocks: tuple[BatchStock, ...] = ()
    #: 实际读法（编码/分隔符/代码列/是否有表头），供结果页与问题定位核对。
    structure: dict[str, str] = field(default_factory=dict)
    #: 需要用户选择时的选项与最小预览（工作表/代码列/补录链接代码）。
    selection: dict | None = None
    #: 已经确认过的解析选项与确认记录：确认沿用原来源与导入日，只记录实际选择。
    resolved: dict = field(default_factory=dict)

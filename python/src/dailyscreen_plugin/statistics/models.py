"""业务统计的范围、分桶与分页约定（工单 04）。

统计口径（见 docs/architecture.md#监控中的业务统计）：

- 日期一律按北京时间自然日归集；导入用已保存的 `import_date`，归类与观察组
  用操作发生时刻换算到北京日期（含周末）；
- 周是周一至周日，月是自然月；范围只覆盖部分周/月时，分桶保留实际起止日；
- 只读查询在一个快照里计算，图表、汇总与明细用同一组条件。

本模块只做输入校验与纯计算，不碰数据库。
"""

from __future__ import annotations

from datetime import date, datetime, timedelta

from ..domain import DomainError
from ..protocol import ERR_INVALID_INPUT
from ..timekit import BEIJING

#: 只读查询种类；Core 分发表、Host 路由与协议常量共用同一组名字。
READ_BUSINESS = "stats.business"
READ_IMPORT_ITEMS = "stats.import.items"
READ_CLASSIFICATION_ITEMS = "stats.classification.items"
READ_OBSERVATION_ITEMS = "stats.observation.items"
READ_SECURITY_HISTORY = "stats.security.history"

#: 统计粒度：自然日、周一至周日、自然月。
GRANULARITIES = ("day", "week", "month")

#: 导入统计可点开明细的指标；与工作台「点数字看构成」一一对应。
IMPORT_METRICS = (
    "batches",
    "selections",
    "securities",
    "first-selections",
    "repeat-selections",
    "multi-selections",
    "multi-source",
    "sources",
    "duplicates",
)

#: 归类明细的读取方式：期间动作、某一期末的状态、期末待归类/稍后处理、
#: 期间涉及的证券、期间首次入队的候选。
CLASSIFICATION_KINDS = ("actions", "states", "backlog", "securities", "enqueued")

#: 归类动作名（`candidate_history.action`）；`reopened` 是导入跨日再次入选后重新入队，
#: `cleared` 是主动清理出待归类池。
CLASSIFICATION_ACTIONS = (
    "later",
    "dismissed",
    "reclassified",
    "observed",
    "skipped",
    "left_groups",
    "reopened",
    "cleared",
)

#: 期末状态分布采用的业务状态；`other` 兜住未来/未知状态，避免静默丢数。
STATE_KEYS = ("pending", "later", "dismissed", "cleared", "observed", "skipped")
STATE_KEYS_WITH_OTHER = (*STATE_KEYS, "other")

#: 观察组明细可点开的构成：加入、移出、跨组移动、某一期末仍在观察的证券。
OBSERVATION_KINDS = ("joins", "leaves", "moved", "members")

#: 一次查询的日期范围上限：起止日间隔与周期复盘逐日浏览的上限一致（最多 400 天差）。
MAX_RANGE_DAYS = 400
#: 一次明细查询的单页默认值与上限。
DEFAULT_PAGE = 50
MAX_PAGE = 200
#: 观察组统计最多列出的组数；个人数据规模下的明确上限，超出按组数说明截断。
MAX_GROUPS = 50
#: 观察组每条分桶携带的组行预算。日粒度 400 天 × 50 组的明细会超过协议单帧上限，
#: 超过预算时只保留汇总里的组行，分桶不逐个带组（界面提示缩小范围）。
MAX_OBSERVATION_GROUP_ROWS = 3000


def invalid(message: str) -> DomainError:
    return DomainError(ERR_INVALID_INPUT, message)


def normalize_date(raw: object, label: str) -> str:
    """校验 `YYYY-MM-DD` 并归一化；与监控读取共用同一条日期口径。"""
    if not isinstance(raw, str):
        raise invalid(f"{label} 必须是 YYYY-MM-DD")
    try:
        parsed = date.fromisoformat(raw)
    except ValueError as error:
        raise invalid(f"{label} 不是有效日期") from error
    return parsed.isoformat()


def normalize_range(payload: dict | None) -> tuple[str, str]:
    """读取起止日：两者必填，起点不得晚于终点，范围不超过 `MAX_RANGE_DAYS` 天。"""
    data = payload or {}
    start = normalize_date(data.get("start"), "start")
    end = normalize_date(data.get("end"), "end")
    if start > end:
        raise invalid("起始日不能晚于结束日")
    span = (date.fromisoformat(end) - date.fromisoformat(start)).days
    if span > MAX_RANGE_DAYS:
        raise invalid(f"日期范围最多 {MAX_RANGE_DAYS} 天；请缩小范围后重试")
    return start, end


def normalize_granularity(raw: object) -> str:
    if raw not in GRANULARITIES:
        raise invalid(f"granularity 必须是 {'、'.join(GRANULARITIES)} 之一")
    return str(raw)


def normalize_optional_id(raw: object, label: str) -> str | None:
    if raw is None or raw == "":
        return None
    if not isinstance(raw, str):
        raise invalid(f"{label} 必须是字符串")
    text = raw.strip()
    return None if text == "" else text


def normalize_choice(raw: object, allowed: tuple[str, ...], label: str) -> str:
    if raw not in allowed:
        raise invalid(f"{label} 必须是 {'、'.join(allowed)} 之一")
    return str(raw)


def page_bounds(payload: dict | None, *, default: int = DEFAULT_PAGE, maximum: int = MAX_PAGE) -> tuple[int, int]:
    data = payload or {}
    offset = data.get("offset", 0)
    limit = data.get("limit", default)
    if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
        raise invalid("offset 必须是非负整数")
    if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= maximum:
        raise invalid(f"limit 必须在 1..{maximum} 之间")
    return offset, limit


def _label(day: date, granularity: str) -> str:
    if granularity == "month":
        return f"{day.year:04d}-{day.month:02d}"
    return f"{day.month:02d}-{day.day:02d}"


def build_periods(start: str, end: str, granularity: str) -> list[dict]:
    """把日期范围切成统计桶，返回实际起止日与是否被范围截断。"""
    first = date.fromisoformat(start)
    last = date.fromisoformat(end)
    periods: list[dict] = []
    if granularity == "day":
        cursor = first
        while cursor <= last:
            periods.append(
                {
                    "key": cursor.isoformat(),
                    "label": _label(cursor, granularity),
                    "start": cursor.isoformat(),
                    "end": cursor.isoformat(),
                    "partial": False,
                    "index": len(periods),
                }
            )
            cursor += timedelta(days=1)
        return periods

    if granularity == "week":
        cursor = first - timedelta(days=first.weekday())
    else:
        cursor = first.replace(day=1)
    while cursor <= last:
        if granularity == "week":
            bucket_end = cursor + timedelta(days=6)
            next_start = bucket_end + timedelta(days=1)
        else:
            next_start = (
                date(cursor.year + 1, 1, 1)
                if cursor.month == 12
                else date(cursor.year, cursor.month + 1, 1)
            )
            bucket_end = next_start - timedelta(days=1)
        actual_start = max(cursor, first)
        actual_end = min(bucket_end, last)
        partial = actual_start != cursor or actual_end != bucket_end
        if granularity == "week":
            label = f"{_label(actual_start, granularity)}~{_label(actual_end, granularity)}"
        elif partial:
            # 自然月被范围截断时把实际起止日写进标签，图表轴与提示都看得到。
            label = (
                f"{cursor.year:04d}-{cursor.month:02d}"
                f"（{actual_start.month:02d}-{actual_start.day:02d}~"
                f"{actual_end.month:02d}-{actual_end.day:02d}）"
            )
        else:
            label = _label(cursor, granularity)
        periods.append(
            {
                "key": cursor.isoformat(),
                "label": label,
                "start": actual_start.isoformat(),
                "end": actual_end.isoformat(),
                "partial": partial,
                "index": len(periods),
            }
        )
        cursor = next_start
    return periods


def beijing_date(stamp: str | None) -> str | None:
    """UTC 时间戳 → 北京日期；空值或不可解析时返回 None（起点未知）。"""
    if not stamp:
        return None
    try:
        parsed = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return None
    return parsed.astimezone(BEIJING).date().isoformat()

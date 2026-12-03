"""候选归类的领域常量与输入校验。

候选项状态、处理动作、筛选与排序的取值集中在这里：Core 写入、HTTP 路由和界面
都用同一套名字，避免三处各写一份字符串。状态含义沿用 Lite：

- ``pending`` 待归类；``later`` 稍后处理（仍在待归类池，但在队尾）；
- ``dismissed`` 暂不关注；``cleared`` 主动清理出待归类池；
- ``observed`` 表示完成归类并保留观察，``skipped`` 保留旧观察动作的记录。
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from datetime import date

from ..domain import DomainError
from ..protocol import ERR_INVALID_INPUT

PENDING_STATE = "pending"
LATER_STATE = "later"
DISMISSED_STATE = "dismissed"
CLEARED_STATE = "cleared"
OBSERVED_STATE = "observed"
SKIPPED_STATE = "skipped"

#: 待归类池：还没有完成本次归类。稍后处理仍属于未处理，只是排在队尾。
UNPROCESSED_STATES = (PENDING_STATE, LATER_STATE)
#: 已处理：离开待归类池；再次入选会重新进入待归类。
PROCESSED_STATES = (DISMISSED_STATE, CLEARED_STATE, OBSERVED_STATE, SKIPPED_STATE)

#: dismiss 保留给已有调用方。工作台使用 skip，按当前观察关系完成归类。
ACTIONS = ("later", "dismiss", "reclassify", "skip")

#: 动作 → 写入后的状态；`reclassify` 复用待归类。
TARGET_STATES = {
    "later": LATER_STATE,
    "dismiss": DISMISSED_STATE,
    "reclassify": PENDING_STATE,
}

#: 动作在 `candidate_history.action` 里的名字。
HISTORY_DISMISSED = "dismissed"
HISTORY_OBSERVED = "observed"
HISTORY_SKIPPED = "skipped"
HISTORY_LEFT_GROUPS = "left_groups"
HISTORY_ACTIONS = {
    "later": "later",
    "dismiss": HISTORY_DISMISSED,
    "reclassify": "reclassified",
}

LIST_SORT_COLUMNS = ("close", "changePct", "observed")
SORT_COLUMNS = ("queue", "code", "name", "firstSeenAt", "lastSelectedOn", "sourceCount", "state", *LIST_SORT_COLUMNS)
SORT_DIRECTIONS = ("asc", "desc")
SELECTION_KINDS = ("first", "repeat")
SCOPES = ("unprocessed", "processed")
OBSERVATION_FILTERS = ("all", "member", "nonmember")

DEFAULT_FILTERS = {
    "importDate": None,
    "selectionKinds": ["first", "repeat"],
    "scopes": ["unprocessed", "processed"],
    "observation": "all",
}
DEFAULT_SORT = {"column": "queue", "direction": "asc"}

#: 一次批量动作最多涉及的候选数；与 TS 侧 `MAX_CANDIDATE_ACTION_ITEMS` 一致。
MAX_CANDIDATE_ACTION_ITEMS = 500
#: `candidate.cleanup-pool` 一次最多返回的候选数；与写入对象上限（500）一致。
MAX_CLEANUP_POOL_ROWS = 500
#: 搜索词上限；与 TS 侧 `MAX_CANDIDATE_SEARCH_CHARS` 一致。
MAX_CANDIDATE_SEARCH_CHARS = 100
#: 一次队列读取最多装配的行数（个人数据规模下的明确上限）。
MAX_QUEUE_ROWS = 1000
def invalid(message: str) -> DomainError:
    return DomainError(ERR_INVALID_INPUT, message)


def normalize_import_date(raw: object) -> str | None:
    """校验 `YYYY-MM-DD` 导入日或 null。"""
    if raw is None:
        return None
    if not isinstance(raw, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", raw):
        raise invalid("importDate 必须是 YYYY-MM-DD 或 null")
    try:
        date.fromisoformat(raw)
    except ValueError as error:
        raise invalid("importDate 不是有效日期") from error
    return raw


def normalize_filters(raw: object) -> dict[str, object]:
    """校验并归一化已应用条件；缺省值来自 `DEFAULT_FILTERS`。"""
    if raw is None:
        return dict(DEFAULT_FILTERS)
    if not isinstance(raw, dict):
        raise invalid("filters 必须是 JSON 对象")
    import_date = normalize_import_date(raw.get("importDate"))
    end = normalize_import_date(raw.get("importDateEnd"))
    if end is not None and (import_date is None or end < import_date):
        raise invalid("导入日期区间必须有开始日期，结束日期不能早于开始日期")
    kinds = _choice_list(raw.get("selectionKinds"), SELECTION_KINDS, "selectionKinds")
    scopes = _choice_list(raw.get("scopes"), SCOPES, "scopes")
    observation = raw.get("observation", "all")
    if observation not in OBSERVATION_FILTERS:
        raise invalid("observation 必须是 all、member 或 nonmember")
    filters = {"importDate": import_date, "selectionKinds": kinds, "scopes": scopes, "observation": observation}
    if end is not None and end != import_date:
        filters["importDateEnd"] = end
    return filters


def normalize_sort(raw: object) -> dict[str, str]:
    if raw is None:
        return dict(DEFAULT_SORT)
    if not isinstance(raw, dict):
        raise invalid("sort 必须是 JSON 对象")
    column = raw.get("column", "queue")
    direction = raw.get("direction", "asc")
    if column not in SORT_COLUMNS:
        raise invalid(f"sort.column 必须是 {', '.join(SORT_COLUMNS)} 之一")
    if direction not in SORT_DIRECTIONS:
        raise invalid("sort.direction 必须是 asc 或 desc")
    return {"column": column, "direction": direction}


def normalize_result(raw: object) -> str | None:
    if raw is None:
        return None
    if raw not in PROCESSED_STATES:
        raise invalid(f"result 必须是 {', '.join(PROCESSED_STATES)} 之一或 null")
    return str(raw)


def normalize_search(raw: object) -> str:
    if raw is None:
        return ""
    if not isinstance(raw, str):
        raise invalid("search 必须是字符串")
    search = raw.strip()
    if len(search) > MAX_CANDIDATE_SEARCH_CHARS:
        raise invalid(f"search 不得超过 {MAX_CANDIDATE_SEARCH_CHARS} 字符")
    return search


def _choice_list(raw: object, allowed: tuple[str, ...], name: str) -> list[str]:
    if raw is None:
        return list(allowed)
    if not isinstance(raw, list) or not raw:
        raise invalid(f"{name} 必须是非空数组")
    if any(value not in allowed for value in raw):
        raise invalid(f"{name} 只能取 {', '.join(allowed)}")
    return [value for value in allowed if value in raw]


def state_scope(state: str) -> str:
    """候选当前状态属于哪个页签；未知状态按已处理展示。"""
    return "unprocessed" if state in UNPROCESSED_STATES else "processed"


def state_rank(state: str, viewed: bool) -> int:
    """状态排序用的稳定等级：未查看的待归类最前，已清理最后。"""
    if state == PENDING_STATE:
        return 1 if viewed else 0
    order = {LATER_STATE: 2, DISMISSED_STATE: 3, OBSERVED_STATE: 4, SKIPPED_STATE: 5, CLEARED_STATE: 6}
    return order.get(state, 7)


def state_counts(states: Iterable[str]) -> dict[str, int]:
    counts = {"unprocessed": 0, "processed": 0}
    for state in states:
        counts[state_scope(state)] += 1
    return counts

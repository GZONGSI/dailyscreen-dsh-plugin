"""候选归类的领域常量与输入校验。

候选状态、处理动作、筛选与排序的取值集中在这里：Core 写入、HTTP 路由和界面
都用同一套名字，避免三处各写一份字符串。状态按 [Spec Q13/Q14] 只保留五项：

- ``pending`` 待决定；``later`` 稍后处理。两类合称**待归类**。
- ``observed`` 已观察；``dismissed`` 暂不关注；``cleared`` 已清理。三类合称**已归类**。

旧版「已跳过」不再是独立结果：升级时按是否仍有观察关系转换为「已观察」或
「暂不关注」，既往处理记录保留原文（见 schema v31 迁移）。
"""

from __future__ import annotations

import re
from datetime import date

from ..domain import DomainError
from ..protocol import ERR_INVALID_INPUT

PENDING_STATE = "pending"
LATER_STATE = "later"
DISMISSED_STATE = "dismissed"
CLEARED_STATE = "cleared"
OBSERVED_STATE = "observed"
#: 旧版状态，只用于升级迁移与历史回放；新写入不会再产生。
LEGACY_SKIPPED_STATE = "skipped"
#: 兼容统计/历史回放读取的名字；语义等同 `LEGACY_SKIPPED_STATE`。
SKIPPED_STATE = LEGACY_SKIPPED_STATE

#: 待归类：还没有完成本次归类；稍后处理仍属于待归类。
UNPROCESSED_STATES = (PENDING_STATE, LATER_STATE)
#: 已归类：本次归类已经结束。
PROCESSED_STATES = (OBSERVED_STATE, DISMISSED_STATE, CLEARED_STATE)
#: 界面可筛、摘要可统计的全部状态（Q24 / Q13）。
CANDIDATE_STATES = (PENDING_STATE, LATER_STATE, OBSERVED_STATE, DISMISSED_STATE, CLEARED_STATE)

#: 单股与批量共用的状态写入动作；观察关系动作在 Observation 模块。
ACTIONS = ("later", "dismiss", "reclassify", "clear")

#: 动作 → 写入后的状态。
TARGET_STATES = {
    "later": LATER_STATE,
    "dismiss": DISMISSED_STATE,
    "reclassify": PENDING_STATE,
    "clear": CLEARED_STATE,
}

#: 动作在 `candidate_history.action` 里的名字。
HISTORY_ACTIONS = {
    "later": "later",
    "dismiss": "dismissed",
    "reclassify": "reclassified",
    "clear": "cleared",
}
#: 观察关系动作写入的处理记录名（由 Observation 模块使用）。
HISTORY_OBSERVED = "observed"
HISTORY_LEFT_GROUPS = "left_groups"
HISTORY_REOPENED = "reopened"

LIST_SORT_COLUMNS = ("close", "changePct", "observed")
SORT_COLUMNS = ("queue", "code", "name", "firstSeenAt", "lastSelectedOn", "sourceCount", "state", *LIST_SORT_COLUMNS)
SORT_DIRECTIONS = ("asc", "desc")
OBSERVATION_FILTERS = ("all", "member", "nonmember")

#: 默认条件 = 最近一个有效导入日的全部候选、五种状态、默认队列顺序（Q19/Q43）。
DEFAULT_FILTERS = {
    "states": list(CANDIDATE_STATES),
    "observation": "all",
    "importDate": None,
    "library": False,
    "backlog": False,
}
DEFAULT_SORT = {"column": "queue", "direction": "asc"}

#: 一次批量动作最多涉及的候选数；与 TS 侧 `MAX_CANDIDATE_ACTION_ITEMS` 一致。
MAX_CANDIDATE_ACTION_ITEMS = 500
#: 搜索词上限；与 TS 侧 `MAX_CANDIDATE_SEARCH_CHARS` 一致。
MAX_CANDIDATE_SEARCH_CHARS = 100
#: 一次队列读取最多装配的行数（个人数据规模下的明确上限）。
MAX_QUEUE_ROWS = 1000
#: 历史积压超过该数量时摘要按钮使用红色警示底色（Q10）。
BACKLOG_WARNING_THRESHOLD = 100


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
    states = _choice_list(raw.get("states"), CANDIDATE_STATES, "states")
    observation = raw.get("observation", "all")
    if observation not in OBSERVATION_FILTERS:
        raise invalid("observation 必须是 all、member 或 nonmember")
    library = raw.get("library", False)
    if not isinstance(library, bool):
        raise invalid("library 必须是布尔值")
    backlog = raw.get("backlog", False)
    if not isinstance(backlog, bool):
        raise invalid("backlog 必须是布尔值")
    filters = {
        "states": states,
        "observation": observation,
        "importDate": import_date,
        "library": library,
        "backlog": backlog,
    }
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


def state_rank(state: str) -> int:
    """状态排序用的稳定等级：待决定、稍后处理、已观察、暂不关注、已清理。"""
    return {
        PENDING_STATE: 0,
        LATER_STATE: 1,
        OBSERVED_STATE: 2,
        DISMISSED_STATE: 3,
        CLEARED_STATE: 4,
    }.get(state, 5)

"""观察组、成员关系与观察浏览位置的领域常量与输入校验。

规则沿用 Lite ``observations/service.py``：组只有创建、改名与删除，没有归档；
一只股票可属于多个组；观察关系与候选处理状态相互独立，只有显式的组合动作
（加入/保留观察、跳过、移出观察组）才改变处理状态。
"""

from __future__ import annotations

import re
from collections.abc import Iterable

from ..domain import DomainError
from ..protocol import ERR_INVALID_INPUT, ERR_STATE_CONFLICT

MAX_GROUP_NAME = 30
MAX_GROUP_IDS = 50
MAX_GROUP_REVISIONS = 200
GROUP_PAGE = 200
STOCK_PAGE = 100
DEFAULT_SORT = "joined"

#: 组内关注理由上限；与 TS 侧星标界面一致。空串与 null 都表示没有理由。
MAX_STAR_REASON = 200

OBSERVATION_SORTS = (
    "joined", "joined_asc", "name", "name_desc", "code", "code_desc",
    "close", "close_desc", "changePct", "changePct_desc", "performance", "performance_desc",
)

#: 工作台一次证券查找最多返回的行数；只查已导入证券，不引入全市场搜索。
MAX_SEARCH_ROWS = 20
MAX_SEARCH_CHARS = 100


def invalid(message: str) -> DomainError:
    return DomainError(ERR_INVALID_INPUT, message)


def stale(message: str) -> DomainError:
    return DomainError(ERR_STATE_CONFLICT, message)


def normalize_name(raw: object) -> str:
    """组名：折叠空白后 1–30 个字符；与 Lite 的可见名称规则一致。"""
    if not isinstance(raw, str):
        raise invalid("观察组名称必须是字符串")
    name = re.sub(r"\s+", " ", raw.strip())
    if not name:
        raise invalid("观察组名称不能为空")
    if len(name) > MAX_GROUP_NAME:
        raise invalid(f"观察组名称不能超过 {MAX_GROUP_NAME} 个字符")
    return name


def normalize_id(raw: object, label: str) -> str:
    if not isinstance(raw, str) or not raw.strip() or len(raw) > 64:
        raise invalid(f"{label} 必须是非空字符串（最多 64 字符）")
    return raw.strip()


def normalize_group_ids(raw: object, *, allow_empty: bool = True) -> list[str]:
    """组标识列表：去重并保留用户选择顺序；空列表表示退出全部组。"""
    if raw is None:
        raw = []
    if not isinstance(raw, list):
        raise invalid("groupIds 必须是数组")
    if len(raw) > MAX_GROUP_IDS:
        raise invalid(f"一次最多涉及 {MAX_GROUP_IDS} 个观察组")
    if not allow_empty and not raw:
        raise invalid("请至少选择一个观察组")
    selected: list[str] = []
    for value in raw:
        group_id = normalize_id(value, "groupId")
        if group_id not in selected:
            selected.append(group_id)
    return selected


def normalize_sort(raw: object) -> str:
    if raw is None:
        return DEFAULT_SORT
    if raw not in OBSERVATION_SORTS:
        raise invalid(f"sort 必须是 {', '.join(OBSERVATION_SORTS)} 之一")
    return str(raw)


def normalize_revision(raw: object, label: str = "expectedRevision") -> int:
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 0:
        raise invalid(f"{label} 必须是非负整数")
    return raw


def normalize_optional_revision(raw: object) -> int | None:
    return None if raw is None else normalize_revision(raw)


def page_bounds(payload: dict | None, maximum: int) -> tuple[int, int]:
    payload = payload or {}
    offset = normalize_revision(payload.get("offset", 0), "offset")
    limit = normalize_revision(payload.get("limit", maximum), "limit")
    if offset > 1_000_000 or not 1 <= limit <= maximum:
        raise invalid(f"offset 必须在 0..1000000 之间，limit 必须在 1..{maximum} 之间")
    return offset, limit


def normalize_group_revisions(raw: object, group_ids: Iterable[str]) -> dict[str, int]:
    """读取要核对的组版本；缺一个受影响组的版本就拒绝，避免盲写。"""
    required = list(dict.fromkeys(group_ids))
    if raw is None:
        if required:
            raise invalid("expectedGroups 必须包含每个受影响观察组的版本")
        return {}
    if not isinstance(raw, list):
        raise invalid("expectedGroups 必须是数组")
    if len(raw) > MAX_GROUP_REVISIONS:
        raise invalid(f"expectedGroups 最多 {MAX_GROUP_REVISIONS} 项")
    revisions: dict[str, int] = {}
    for entry in raw:
        if not isinstance(entry, dict):
            raise invalid("expectedGroups 的每一项必须是对象")
        group_id = normalize_id(entry.get("groupId"), "expectedGroups.groupId")
        revisions[group_id] = normalize_revision(entry.get("revision"), "expectedGroups.revision")
    missing = [group_id for group_id in required if group_id not in revisions]
    if missing:
        raise invalid(f"缺少观察组「{missing[0]}」的版本")
    return revisions


def normalize_query(raw: object) -> str:
    if not isinstance(raw, str):
        raise invalid("query 必须是字符串")
    query = raw.strip()
    if not query:
        raise invalid("查找内容不能为空")
    if len(query) > MAX_SEARCH_CHARS:
        raise invalid(f"查找内容不能超过 {MAX_SEARCH_CHARS} 个字符")
    return query


def normalize_star(raw: object) -> bool:
    """星标目标状态只能是明确的布尔值，不接受字符串。"""
    if not isinstance(raw, bool):
        raise invalid("starred 必须是 true 或 false")
    return raw


def normalize_star_reason(raw: object) -> str | None:
    """可选关注理由：折叠首尾空白，空串按没有理由处理；最多 200 字符。"""
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise invalid("reason 必须是字符串或 null")
    reason = re.sub(r"\s+", " ", raw.strip())
    if not reason:
        return None
    if len(reason) > MAX_STAR_REASON:
        raise invalid(f"关注理由不能超过 {MAX_STAR_REASON} 个字符")
    return reason

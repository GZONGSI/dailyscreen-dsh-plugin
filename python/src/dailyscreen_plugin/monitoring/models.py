"""监控规则的领域常量、默认配置与输入校验（ADR 0004）。

六条规则共用同一套版本化配置、评估身份与发布链路；每条规则自己的参数在这里
集中声明允许的键与范围，避免界面、Host 与 Core 三处各写一份阈值规则。

R1 的范围按「评估时已经生效的归类证据」判断：只有当时是暂不关注 / 稍后处理 /
已清理的入选股票才进入范围；缺少当时证据的证券与可评估证券分开计数。
"""

from __future__ import annotations

from datetime import date

from ..domain import DomainError
from ..protocol import ERR_INVALID_INPUT, ERR_STATE_CONFLICT

RULE_KEYS = ("R1", "R2", "R3", "R5", "R6", "R9")

RULE_LABELS = {
    "R1": "入选后走得稳",
    "R2": "创近期新高或新低",
    "R3": "放量上涨或下跌",
    "R5": "回撤后修复",
    "R6": "观察组普遍走强或转弱",
    "R9": "波动收窄后突破",
}

#: R1 允许纳入的归类状态；「未列为重点」在本实现里以非观察状态表达。
R1_SCOPE_STATES = ("later", "dismissed", "cleared", "skipped", "pending", "observed")

#: 默认参数（v1）。R1 的窗口与阈值来自 9 月 30 日真实批次的试算起点：
#: 累计涨幅 ≥ 5%、收盘最大回撤 ≤ 6%，观察第 10 个交易日。
DEFAULT_PARAMS: dict[str, dict[str, object]] = {
    "R1": {
        "window": 10,
        "minReturnPct": 5.0,
        "maxDrawdownPct": 6.0,
        "states": ["later", "dismissed", "cleared"],
    },
    "R2": {"window": 20},
    "R3": {"window": 5, "volumeRatio": 1.8, "changePct": 2.0},
    "R5": {"window": 20, "drawdownPct": 8.0, "repairPct": 4.0},
    "R6": {
        "window": 5,
        "upBreadthPct": 60.0,
        "downBreadthPct": 40.0,
        "upMedianPct": 2.0,
        "downMedianPct": -2.0,
        "minCoverage": 3,
    },
    "R9": {"window": 20, "lookback": 60, "bandwidthPct": 10.0},
}

DEFAULT_SCOPES: dict[str, dict[str, object]] = {rule_key: {} for rule_key in RULE_KEYS}
DEFAULT_SCOPES["R6"] = {"groupIds": []}

#: 参数键的取值范围与类型；`number` 含整数值、`percent` 允许负数、`count` 为正整数。
_FIELD_KINDS: dict[str, dict[str, str]] = {
    "R1": {
        "window": "count",
        "minReturnPct": "percent",
        "maxDrawdownPct": "percent",
        "states": "states",
    },
    "R2": {"window": "count"},
    "R3": {"window": "count", "volumeRatio": "ratio", "changePct": "percent"},
    "R5": {"window": "count", "drawdownPct": "percent", "repairPct": "percent"},
    "R6": {
        "window": "count",
        "upBreadthPct": "percent",
        "downBreadthPct": "percent",
        "upMedianPct": "percent",
        "downMedianPct": "percent",
        "minCoverage": "count",
    },
    "R9": {"window": "count", "lookback": "count", "bandwidthPct": "percent"},
}

MAX_WINDOW = 250
MAX_LOOKBACK = 500
MAX_GROUPS = 200
MAX_RULE_NOTE = 200
MAX_REVIEW_LABEL = 60
MAX_REVIEW_RANGE_DAYS = 400
#: 一次复盘最多固定多少条已浏览结果；超过说明客户端把整页/整轮都塞进来了。
MAX_REVIEW_RESULTS = 1000
HITS_PAGE = 50
MAX_HITS_PAGE = 200
REVIEWS_PAGE = 20
MAX_REVIEWS_PAGE = 100
#: 提示读取可按固定范围收窄：Host 在分页之前把委派范围交给 Core，避免先分页
#: 后过滤漏报。评估 ID 只用于按固定结果回读，允许包含已 superseded 的评估。
MAX_HITS_SECURITY_IDS = 1000
MAX_HITS_GROUP_IDS = 200
MAX_HITS_EVALUATION_IDS = 500
#: `monitoring.dates` 一次最多返回多少个已发布评估日；默认全部（上限内）。
MAX_MONITOR_DATES = 400

#: 一次启动/行情变化检查最多补评估的交易日数；更早的历史由按需评估补齐。
MAX_PENDING_DAYS = 5

#: 评估主体种类；R6 以组为主体，其余以证券为主体。
SUBJECT_SECURITY = "security"
SUBJECT_GROUP = "group"

#: 主体数据状态：可评估、数据不足、缺少评估时归类证据。
DATA_EVALUATED = "evaluated"
DATA_INSUFFICIENT = "insufficient"
DATA_UNKNOWN = "unknown"

#: 一条评估的发布状态；新发布的同一 (rule_key, target_date) 会把旧发布标为 superseded。
EVALUATION_PUBLISHED = "published"
EVALUATION_SUPERSEDED = "superseded"

#: 监控结果的固定身份：`评估ID:主体种类:主体ID`。复盘按它固定当次浏览到的结果，
#: 之后补数或发布新版本都不改变读回内容。
RESULT_ID_SEPARATOR = ":"


def make_result_id(evaluation_id: str, subject_kind: str, subject_id: str) -> str:
    return f"{evaluation_id}{RESULT_ID_SEPARATOR}{subject_kind}{RESULT_ID_SEPARATOR}{subject_id}"


def parse_result_id(raw: str) -> tuple[str, str, str] | None:
    """解析固定结果身份；格式不对返回 None（由存在性核对统一报 not-found）。"""
    parts = raw.split(RESULT_ID_SEPARATOR)
    if len(parts) != 3:
        return None
    evaluation_id, subject_kind, subject_id = parts
    if not evaluation_id or subject_kind not in (SUBJECT_SECURITY, SUBJECT_GROUP) or not subject_id:
        return None
    return evaluation_id, subject_kind, subject_id


def invalid(message: str) -> DomainError:
    return DomainError(ERR_INVALID_INPUT, message)


def stale(message: str) -> DomainError:
    return DomainError(ERR_STATE_CONFLICT, message)


def normalize_rule_key(raw: object) -> str:
    if not isinstance(raw, str) or raw not in RULE_KEYS:
        raise invalid(f"ruleKey 必须是 {', '.join(RULE_KEYS)} 之一")
    return raw


def normalize_rule_keys(raw: object) -> list[str]:
    """规则子集：去重并保留 R1..R9 的稳定顺序；缺省表示全部。"""
    if raw is None:
        return list(RULE_KEYS)
    if not isinstance(raw, list) or not raw:
        raise invalid("ruleKeys 必须是非空数组")
    selected = [normalize_rule_key(item) for item in raw]
    return [rule_key for rule_key in RULE_KEYS if rule_key in selected]


def normalize_date(raw: object, label: str) -> str:
    if not isinstance(raw, str):
        raise invalid(f"{label} 必须是 YYYY-MM-DD")
    try:
        parsed = date.fromisoformat(raw)
    except ValueError as error:
        raise invalid(f"{label} 不是有效日期") from error
    return parsed.isoformat()


def normalize_optional_date(raw: object, label: str) -> str | None:
    if raw is None or raw == "":
        return None
    return normalize_date(raw, label)


def normalize_revision(raw: object, label: str = "expectedVersion") -> int:
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 1:
        raise invalid(f"{label} 必须是正整数")
    return raw


def normalize_enabled(raw: object) -> bool:
    if not isinstance(raw, bool):
        raise invalid("enabled 必须是 true 或 false")
    return raw


def page_bounds(payload: dict | None, maximum: int, default: int) -> tuple[int, int]:
    data = payload or {}
    offset = data.get("offset", 0)
    limit = data.get("limit", default)
    if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0 or offset > 1_000_000:
        raise invalid("offset 必须在 0..1000000 之间")
    if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= maximum:
        raise invalid(f"limit 必须在 1..{maximum} 之间")
    return offset, limit


def normalize_note(raw: object) -> str | None:
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise invalid("note 必须是字符串或 null")
    text = raw.strip()
    if not text:
        return None
    if len(text) > MAX_RULE_NOTE:
        raise invalid(f"note 不能超过 {MAX_RULE_NOTE} 个字符")
    return text


def normalize_params(rule_key: str, raw: object, base: dict[str, object]) -> dict[str, object]:
    """按规则声明的键合并参数；未知键忽略，类型与范围在写入前校验。"""
    if raw is None:
        return dict(base)
    if not isinstance(raw, dict):
        raise invalid("params 必须是 JSON 对象")
    allowed = _FIELD_KINDS[rule_key]
    merged = dict(base)
    for key, value in raw.items():
        if key not in allowed:
            continue
        kind = allowed[key]
        if kind == "states":
            merged[key] = _normalize_states(value)
        elif kind == "count":
            merged[key] = _normalize_int(value, key, 1, MAX_WINDOW)
        elif kind == "ratio":
            merged[key] = _normalize_number(value, key, 0.1, 100.0)
        else:
            merged[key] = _normalize_number(value, key, -1000.0, 1000.0)
    return merged


def _normalize_states(raw: object) -> list[str]:
    if not isinstance(raw, list) or not raw:
        raise invalid("states 必须是非空数组")
    selected: list[str] = []
    for value in raw:
        if not isinstance(value, str) or value not in R1_SCOPE_STATES:
            raise invalid(f"states 只能取 {', '.join(R1_SCOPE_STATES)}")
        if value not in selected:
            selected.append(value)
    return selected


def _normalize_int(raw: object, label: str, low: int, high: int) -> int:
    if isinstance(raw, bool) or not isinstance(raw, int) or not low <= raw <= high:
        raise invalid(f"{label} 必须是 {low}..{high} 的整数")
    return raw


def _normalize_number(raw: object, label: str, low: float, high: float) -> float:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise invalid(f"{label} 必须是数字")
    value = float(raw)
    if not low <= value <= high:
        raise invalid(f"{label} 必须在 {low}..{high} 之间")
    return value


def normalize_scope(rule_key: str, raw: object, base: dict[str, object]) -> dict[str, object]:
    """规则范围：目前只有 R6 的观察组列表；空列表表示全部观察组。"""
    if raw is None:
        return dict(base)
    if not isinstance(raw, dict):
        raise invalid("scope 必须是 JSON 对象")
    merged = dict(base)
    if rule_key == "R6" and "groupIds" in raw:
        value = raw.get("groupIds")
        if not isinstance(value, list) or len(value) > MAX_GROUPS:
            raise invalid(f"scope.groupIds 必须是最多 {MAX_GROUPS} 项的数组")
        groups: list[str] = []
        for item in value:
            if not isinstance(item, str) or not item.strip() or len(item) > 64:
                raise invalid("scope.groupIds 的每一项必须是非空字符串")
            if item.strip() not in groups:
                groups.append(item.strip())
        merged["groupIds"] = groups
    return merged


def normalize_review_filters(payload: dict[str, object]) -> dict[str, object]:
    rule_key = payload.get("ruleKey")
    normalized_rule = None if rule_key in (None, "") else normalize_rule_key(rule_key)
    group_id = payload.get("groupId")
    security_id = payload.get("securityId")
    if group_id not in (None, "") and (not isinstance(group_id, str) or len(group_id) > 64):
        raise invalid("groupId 必须是字符串或 null")
    if security_id not in (None, "") and (
        not isinstance(security_id, str) or len(security_id) > 64
    ):
        raise invalid("securityId 必须是字符串或 null")
    return {
        "ruleKey": normalized_rule,
        "groupId": None if group_id in (None, "") else group_id.strip(),
        "securityId": None if security_id in (None, "") else security_id.strip(),
    }


def normalize_review_label(raw: object) -> str:
    if raw is None:
        return ""
    if not isinstance(raw, str):
        raise invalid("label 必须是字符串")
    label = raw.strip()
    if len(label) > MAX_REVIEW_LABEL:
        raise invalid(f"label 不能超过 {MAX_REVIEW_LABEL} 个字符")
    return label


def normalize_result_ids(raw: object) -> list[str]:
    """复盘可选的结果 ID 列表：非空时才按显式结果固定，空数组表示沿用筛选回退。"""
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise invalid("resultIds 必须是字符串数组")
    ids: list[str] = []
    for position, item in enumerate(raw):
        if not isinstance(item, str):
            raise invalid(f"resultIds[{position}] 必须是字符串")
        text = item.strip()
        if not text:
            raise invalid(f"resultIds[{position}] 不能为空")
        if text not in ids:
            ids.append(text)
    if len(ids) > MAX_REVIEW_RESULTS:
        raise invalid(f"resultIds 一次最多 {MAX_REVIEW_RESULTS} 项")
    return ids


def normalize_id_list(raw: object, label: str, maximum: int) -> list[str]:
    """固定身份数组：去重、最多 `maximum` 项；缺省表示不按这一维过滤。"""
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise invalid(f"{label} 必须是字符串数组")
    if len(raw) > maximum:
        raise invalid(f"{label} 一次最多 {maximum} 项")
    ids: list[str] = []
    for position, item in enumerate(raw):
        if not isinstance(item, str):
            raise invalid(f"{label}[{position}] 必须是字符串")
        text = item.strip()
        if not text:
            raise invalid(f"{label}[{position}] 不能为空")
        if len(text) > 64:
            raise invalid(f"{label}[{position}] 过长")
        if text not in ids:
            ids.append(text)
    return ids


def check_range(start: str, end: str) -> tuple[str, str]:
    if start > end:
        raise invalid("起始日不能晚于结束日")
    if (date.fromisoformat(end) - date.fromisoformat(start)).days > MAX_REVIEW_RANGE_DAYS:
        raise invalid(f"复盘范围不得超过 {MAX_REVIEW_RANGE_DAYS} 天")
    return start, end


def direction_text(direction: str | None) -> str:
    return "走强" if direction == "up" else "转弱" if direction == "down" else "变化"

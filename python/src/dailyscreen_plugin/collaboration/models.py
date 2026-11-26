"""协作 Module 的 wire 类型规范化：范围、引用、交付标记与草稿正文。

契约真源是 `src/contracts/collaboration.ts`（camelCase）；本文件逐字段对齐它，
只做输入校验与稳定生成，不读数据库。草稿正文必须与 TS 的 `buildDeliveryDraft`
逐字符一致：用户、模型和 Host 看到同一段文字，唯一的机器可读部分是 `dsi_...`
标记，Host 在原生发送后用它绑定输入。

边界：这里不判断对象是否在业务库中存在，也不判断会话挂起与授权；那些需要
SQL 的事实由 `store.py`/`service.py` 负责。
"""

from __future__ import annotations

import re
import secrets
import uuid

from ..domain import DomainError, canonical_json, sha256_text
from ..protocol import ERR_INVALID_INPUT, ERR_TOKEN_MISMATCH

#: 一次交付最多固定的证券数；超出时交付被拒绝，提示缩小选区。
MAX_SCOPE_SECURITIES = 500
#: 交付标签上限（进入草稿正文与工作台列表）。
MAX_DELIVERY_LABEL = 80
#: 范围标签上限；只用于工作台回显，不进入草稿正文。
MAX_SCOPE_LABEL = 200
#: 原生 Session、消息与工具调用 ID 由宿主生成；放宽长度但仍有界。
MAX_ID_CHARS = 200
#: 证券代码/名称的展示上限（代码前导零必须原样保留）。
MAX_CODE_CHARS = 64
MAX_NAME_CHARS = 100
#: 一次写入登记最多涉及的业务对象数；与工具 schema、交付范围上限（500）一致。
MAX_WRITE_OBJECTS = 500
#: 挂起原因上限。
MAX_HOLD_REASON_CHARS = 200
#: 草稿里列举证券的上限；更多的交给 `dailyscreen_read kind=scope`。
DRAFT_LIST_SECURITIES = 12

DELIVERY_TOKEN_PREFIX = "dsi_"
DELIVERY_TOKEN_LENGTH = 16
DELIVERY_TOKEN_PATTERN = re.compile(
    rf"{DELIVERY_TOKEN_PREFIX}[0-9a-f]{{{DELIVERY_TOKEN_LENGTH}}}"
)
DELIVERY_DRAFT_HEADLINE = "DailyScreen 委派"

# --- 原生页面对象引用（工单 01，ADR 0002） -------------------------------

#: 引用 id 前缀与长度；插入页面时由 Core 分配，之后在正文里始终是同一个 id。
CONTEXT_REF_PREFIX = "dsref_"
CONTEXT_REF_LENGTH = 12
CONTEXT_REF_SOURCE = rf"{CONTEXT_REF_PREFIX}[0-9a-f]{{{CONTEXT_REF_LENGTH}}}"
#: 引用 id 的完整形状；读取时形状不合法按 invalid-input 拒绝。
CONTEXT_REF_ID_PATTERN = re.compile(rf"^{CONTEXT_REF_SOURCE}$")
#: 序列化进消息正文的标签名；只认 `ref` 属性，其余属性供模型阅读。
CONTEXT_REF_TAG = "dailyscreen-context"
#: 正文里出现的引用标记；与 TS `CONTEXT_REF_PATTERN` 逐字符一致。
CONTEXT_REF_PATTERN = re.compile(
    rf'<{CONTEXT_REF_TAG}\b[^>]*?\bref="({CONTEXT_REF_SOURCE})"'
)
#: 一次绑定消息最多固定的引用数；超出说明输入状态异常，交给用户重试。
MAX_CONTEXT_REFS = 16
#: 引用标签上限；引用可带页面标题，与交付标签（80）不同。
MAX_REFERENCE_LABEL = 200

#: 引用可指向的页面对象种类；工单 01 只用个股。
PAGE_OBJECT_KINDS = ("security", "candidate", "observation-group")
#: 引用插入时的来源页面，只作依据，不参与范围判定。
PAGE_REFERENCE_SOURCES = (
    "security-detail",
    "candidate-list",
    "observation-list",
    "monitoring-hits",
)

SCOPE_KINDS = ("security", "securities", "observation-group", "monitoring")
#: 交付来源：三个证券入口、工单 06 的固定输入/成果选区续谈，以及监控规则调整。
DELIVERY_SOURCES = (
    "security-detail",
    "candidate-list",
    "observation-list",
    "research-snapshot",
    "artifact",
    "monitoring-rules",
)
RESEARCH_SNAPSHOT_SOURCE = "research-snapshot"
ARTIFACT_SOURCE = "artifact"
SELECTION_OBJECT_KINDS = ("chart", "claim", "row")
WRITE_OBJECT_KINDS = (
    "candidate",
    "security",
    "note",
    "observation-group",
    "monitoring-rule",
)
WRITE_STATES = ("inflight", "committed", "failed")
SETTLE_STATUSES = ("committed", "failed")
CONFLICT_CHOICES = ("agent", "human")
CONFLICT_STATES = ("pending", "agent-wins", "awaiting-agent", "human-wins", "abandoned")
#: 工作台可应用的候选入选类型；与 classification 的首次/再次入选语义一致。
SELECTION_KINDS = ("first", "repeat")
#: 工作台可应用的观察关系筛选。
OBSERVATION_FILTERS = ("all", "member", "nonmember")
#: 工作台可应用的候选结果筛选（暂不关注/已清理）；只作交付依据，不参与范围判定。
CANDIDATE_RESULTS = ("dismissed", "cleared")


def invalid(message: str) -> DomainError:
    return DomainError(ERR_INVALID_INPUT, message)


def _text(raw: object, label: str, max_chars: int) -> str:
    if not isinstance(raw, str):
        raise invalid(f"{label} 必须是字符串")
    text = raw.strip()
    if not text:
        raise invalid(f"{label} 不能为空")
    if len(text) > max_chars:
        raise invalid(f"{label} 不能超过 {max_chars} 个字符")
    return text


def normalize_optional_text(raw: object, label: str, max_chars: int) -> str | None:
    """可空文本：缺省、null 与空串都按「没有」处理，避免两种空值形状流出。"""
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise invalid(f"{label} 必须是字符串或 null")
    text = raw.strip()
    if not text:
        return None
    if len(text) > max_chars:
        raise invalid(f"{label} 不能超过 {max_chars} 个字符")
    return text


def normalize_id(raw: object, label: str) -> str:
    return _text(raw, label, MAX_ID_CHARS)


def normalize_session_id(raw: object) -> str:
    return _text(raw, "sessionId", MAX_ID_CHARS)


def normalize_message_id(raw: object) -> str:
    return _text(raw, "nativeMessageId", MAX_ID_CHARS)


def normalize_request_id(raw: object) -> str:
    return _text(raw, "requestId", 128)


def normalize_tool_call_id(raw: object) -> str | None:
    return normalize_optional_text(raw, "toolCallId", MAX_ID_CHARS)


def normalize_delivery_label(raw: object) -> str:
    return _text(raw, "label", MAX_DELIVERY_LABEL)


def normalize_reason(raw: object) -> str:
    return _text(raw, "reason", MAX_HOLD_REASON_CHARS)


def normalize_token(raw: object) -> str:
    """交付标记：`dsi_` + 16 位小写十六进制；格式不对按 token-mismatch 拒绝。"""
    if not isinstance(raw, str) or DELIVERY_TOKEN_PATTERN.fullmatch(raw.strip()) is None:
        raise DomainError(
            ERR_TOKEN_MISMATCH,
            f"输入依据标记必须是 {DELIVERY_TOKEN_PREFIX} 加 {DELIVERY_TOKEN_LENGTH} 位十六进制",
        )
    return raw.strip()


def parse_delivery_token(text: str) -> str | None:
    """从原生消息正文里取第一个固定依据标记；取不到就是普通聊天。"""
    match = DELIVERY_TOKEN_PATTERN.search(text)
    return None if match is None else match.group(0)


def new_token() -> str:
    return DELIVERY_TOKEN_PREFIX + uuid.uuid4().hex[:DELIVERY_TOKEN_LENGTH]


def new_delivery_id() -> str:
    return f"delivery-{uuid.uuid4().hex[:12]}"


def new_input_id() -> str:
    return f"input-{uuid.uuid4().hex[:12]}"


def new_conflict_id() -> str:
    return f"conflict-{uuid.uuid4().hex[:12]}"


# --- 原生页面对象引用（工单 01） -----------------------------------------


def new_ref_id() -> str:
    """分配一条引用的 id：`dsref_` + 12 位小写十六进制。"""
    return CONTEXT_REF_PREFIX + secrets.token_hex(CONTEXT_REF_LENGTH // 2)


def new_binding_id() -> str:
    return f"binding-{secrets.token_hex(6)}"


def is_context_ref(value: object) -> bool:
    """判断引用 id 形状是否合法；不合法时读取按无法读取处理。"""
    return isinstance(value, str) and CONTEXT_REF_ID_PATTERN.fullmatch(value) is not None


def normalize_context_ref(raw: object, label: str = "contextRef") -> str:
    """引用 id：`dsref_` + 12 位小写十六进制；形状不对按 invalid-input 拒绝。"""
    if not isinstance(raw, str) or CONTEXT_REF_ID_PATTERN.fullmatch(raw.strip()) is None:
        raise invalid(
            f"{label} 必须是 {CONTEXT_REF_PREFIX} 加 {CONTEXT_REF_LENGTH} 位十六进制"
        )
    return raw.strip()


def normalize_context_refs(raw: object) -> list[str]:
    """一次绑定里的引用 id：保序去重、1..16 个；调用方按这个顺序返回绑定。"""
    if not isinstance(raw, list) or not raw:
        raise invalid("contextRefs 必须是非空数组")
    refs: list[str] = []
    for position, entry in enumerate(raw):
        ref_id = normalize_context_ref(entry, f"contextRefs[{position}]")
        if ref_id not in refs:
            refs.append(ref_id)
    if len(refs) > MAX_CONTEXT_REFS:
        raise invalid(f"contextRefs 一次最多 {MAX_CONTEXT_REFS} 个引用")
    return refs


def normalize_page_object(raw: object) -> dict[str, object]:
    """引用固定的页面对象身份；`id` 含交易所且保留代码前导零。"""
    if not isinstance(raw, dict):
        raise invalid("object 必须是对象")
    kind = raw.get("kind")
    if kind not in PAGE_OBJECT_KINDS:
        raise invalid(f"object.kind 必须是 {', '.join(PAGE_OBJECT_KINDS)} 之一")
    return {
        "kind": kind,
        "id": _text(raw.get("id"), "object.id", MAX_ID_CHARS),
        "code": normalize_optional_text(raw.get("code"), "object.code", MAX_CODE_CHARS),
        "name": normalize_optional_text(raw.get("name"), "object.name", MAX_NAME_CHARS),
    }


def normalize_reference_conditions(raw: object) -> dict[str, object]:
    """插入时固定的对象与条件：之后页面筛选变化不改变这条引用。"""
    if not isinstance(raw, dict):
        raise invalid("conditions 必须是对象")
    source = raw.get("source")
    if source not in PAGE_REFERENCE_SOURCES:
        raise invalid(
            f"conditions.source 必须是 {', '.join(PAGE_REFERENCE_SOURCES)} 之一"
        )
    return {
        "source": source,
        "filters": normalize_filters(raw.get("filters")),
        "groupId": normalize_optional_text(
            raw.get("groupId"), "conditions.groupId", MAX_ID_CHARS
        ),
    }


def normalize_reference_label(raw: object) -> str:
    return _text(raw, "label", MAX_REFERENCE_LABEL)


def reference_digest(
    page_object: dict[str, object],
    conditions: dict[str, object],
    label: str,
) -> str:
    """同会话同 (object, conditions, label) 的内容摘要；相同内容复用同一条引用。"""
    return sha256_text(
        canonical_json({"object": page_object, "conditions": conditions, "label": label})
    )


def escape_context_attribute(value: str) -> str:
    """只转义会破坏标签的四个字符；与 TS `escapeContextAttribute` 一致。"""
    return (
        value.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def build_context_ref_line(reference: dict[str, object]) -> str:
    """生成模型可见的引用标签；与 TS `buildContextRefLine` 逐字符一致。"""
    page_object = reference["object"]
    assert isinstance(page_object, dict)
    object_text = f"{page_object['kind']}:{page_object['id']}"
    label = escape_context_attribute(str(reference["label"]))
    return (
        f'<{CONTEXT_REF_TAG} ref="{reference["refId"]}"'
        f' object="{object_text}" label="{label}" />'
    )


def context_ref_ids(text: str) -> list[str]:
    """从消息正文取出不同的引用 id（保持首次出现顺序）。"""
    found: list[str] = []
    for match in CONTEXT_REF_PATTERN.finditer(text):
        ref_id = match.group(1)
        if ref_id not in found:
            found.append(ref_id)
    return found


# --- 范围与引用 ---------------------------------------------------------


def _normalize_security(raw: object, position: int) -> dict[str, str]:
    if not isinstance(raw, dict):
        raise invalid(f"securities[{position}] 必须是对象")
    security_id = _text(raw.get("securityId"), f"securities[{position}].securityId", MAX_ID_CHARS)
    code = _text(raw.get("code"), f"securities[{position}].code", MAX_CODE_CHARS)
    name = _text(raw.get("name"), f"securities[{position}].name", MAX_NAME_CHARS)
    return {"securityId": security_id, "code": code, "name": name}


def normalize_securities(raw: object, label: str = "securities") -> list[dict[str, str]]:
    if not isinstance(raw, list):
        raise invalid(f"{label} 必须是数组")
    if len(raw) > MAX_SCOPE_SECURITIES:
        raise invalid(f"{label} 一次最多 {MAX_SCOPE_SECURITIES} 只证券")
    securities: list[dict[str, str]] = []
    seen: set[str] = set()
    for position, entry in enumerate(raw):
        security = _normalize_security(entry, position)
        if security["securityId"] in seen:
            raise invalid(f"{label} 里重复出现证券：{security['securityId']}")
        seen.add(security["securityId"])
        securities.append(security)
    return securities


def normalize_filters(raw: object) -> dict[str, object] | None:
    """交付条件：只保留契约里的字段，未知字段忽略；没有有效条件时返回 null。"""
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise invalid("filters 必须是对象或 null")
    filters: dict[str, object] = {}
    if raw.get("importDate") is not None:
        if not isinstance(raw.get("importDate"), str):
            raise invalid("filters.importDate 必须是字符串或 null")
        filters["importDate"] = raw["importDate"]
    if raw.get("states") is not None:
        states = raw["states"]
        if not isinstance(states, list) or any(not isinstance(item, str) for item in states):
            raise invalid("filters.states 必须是字符串数组")
        filters["states"] = list(states)
    if raw.get("scope") is not None:
        scope = raw["scope"]
        if scope not in ("unprocessed", "processed"):
            raise invalid("filters.scope 必须是 unprocessed、processed 或 null")
        filters["scope"] = scope
    if raw.get("search") is not None:
        if not isinstance(raw.get("search"), str):
            raise invalid("filters.search 必须是字符串或 null")
        filters["search"] = raw["search"]
    if raw.get("sort") is not None:
        if not isinstance(raw.get("sort"), str):
            raise invalid("filters.sort 必须是字符串或 null")
        filters["sort"] = raw["sort"]
    if raw.get("groupId") is not None:
        if not isinstance(raw.get("groupId"), str):
            raise invalid("filters.groupId 必须是字符串或 null")
        filters["groupId"] = raw["groupId"]
    if raw.get("selectionKinds") is not None:
        kinds = raw["selectionKinds"]
        if not isinstance(kinds, list) or any(
            not isinstance(item, str) or item not in SELECTION_KINDS for item in kinds
        ):
            raise invalid(
                f"filters.selectionKinds 必须是 {'/'.join(SELECTION_KINDS)} 组成的数组"
            )
        filters["selectionKinds"] = list(kinds)
    if raw.get("observation") is not None:
        observation = raw["observation"]
        if observation not in OBSERVATION_FILTERS:
            raise invalid(
                f"filters.observation 必须是 {'、'.join(OBSERVATION_FILTERS)} 或 null"
            )
        filters["observation"] = observation
    if raw.get("result") is not None:
        result = raw["result"]
        if result not in CANDIDATE_RESULTS:
            raise invalid(
                f"filters.result 必须是 {'、'.join(CANDIDATE_RESULTS)} 或 null"
            )
        filters["result"] = result
    if raw.get("monitoring") is not None:
        filters["monitoring"] = _normalize_monitoring_filter(raw.get("monitoring"))
    return filters or None


def _normalize_monitoring_filter(raw: object) -> dict[str, object]:
    """监控提示来源的固定依据：评估日、实际采用的规则与结果 ID。

    只作为引用/读取依据，不参与写入范围判定；形状不对按 invalid-input 拒绝。
    """
    if not isinstance(raw, dict):
        raise invalid("filters.monitoring 必须是对象或 null")
    target = raw.get("targetDate")
    if not isinstance(target, str) or re.fullmatch(r"\d{4}-\d{2}-\d{2}", target) is None:
        raise invalid("filters.monitoring.targetDate 必须是 YYYY-MM-DD")
    rule_keys = raw.get("ruleKeys")
    if not isinstance(rule_keys, list) or any(not isinstance(item, str) for item in rule_keys):
        raise invalid("filters.monitoring.ruleKeys 必须是字符串数组")
    if len(rule_keys) > 10:
        raise invalid("filters.monitoring.ruleKeys 最多 10 项")
    evaluation_ids = raw.get("evaluationIds")
    if evaluation_ids is None:
        evaluation_ids = []
    if not isinstance(evaluation_ids, list) or any(
        not isinstance(item, str) for item in evaluation_ids
    ):
        raise invalid("filters.monitoring.evaluationIds 必须是字符串数组")
    if len(evaluation_ids) > 20:
        raise invalid("filters.monitoring.evaluationIds 最多 20 项")
    return {
        "targetDate": target,
        "ruleKeys": list(dict.fromkeys(rule_keys)),
        "evaluationIds": list(dict.fromkeys(evaluation_ids)),
    }


def normalize_scope(raw: object) -> dict[str, object]:
    """固定范围：种类、标签、证券快照与当时已应用的条件。"""
    if not isinstance(raw, dict):
        raise invalid("scope 必须是对象")
    kind = raw.get("kind")
    if kind not in SCOPE_KINDS:
        raise invalid(f"scope.kind 必须是 {', '.join(SCOPE_KINDS)} 之一")
    label = _text(raw.get("label"), "scope.label", MAX_SCOPE_LABEL)
    securities = normalize_securities(raw.get("securities"), "scope.securities")
    return {
        "kind": kind,
        "label": label,
        "securities": securities,
        "filters": normalize_filters(raw.get("filters")),
        "groupId": normalize_optional_text(raw.get("groupId"), "scope.groupId", MAX_ID_CHARS),
    }


def normalize_reference(raw: object, scope: dict[str, object]) -> dict[str, object]:
    """交付引用：对象快照与当时条件，必须与 scope 指向同一批证券、同一组条件。

    工单 06 的两种研究交付额外固定：快照身份（`snapshot`）或成果版本与选区身份
    （`artifact`）。它们是本条输入可读取/采用的固定依据，后续切换工作台版本或发布
    新版本不改变已交付引用。
    """
    if not isinstance(raw, dict):
        raise invalid("reference 必须是对象")
    source = raw.get("source")
    if source not in DELIVERY_SOURCES:
        raise invalid(f"reference.source 必须是 {', '.join(DELIVERY_SOURCES)} 之一")
    securities = normalize_securities(raw.get("securities"), "reference.securities")
    security_count = raw.get("securityCount")
    if isinstance(security_count, bool) or not isinstance(security_count, int) or security_count < 0:
        raise invalid("reference.securityCount 必须是非负整数")
    scope_ids = sorted(item["securityId"] for item in scope["securities"])
    reference_ids = sorted(item["securityId"] for item in securities)
    if security_count != len(securities) or scope_ids != reference_ids:
        raise invalid("reference 必须与 scope 固定同一批证券（securityCount 等于证券数）")
    applied = normalize_filters(raw.get("applied"))
    if applied != scope["filters"]:
        raise invalid("reference.applied 必须与 scope.filters 是同一组条件")
    normalized: dict[str, object] = {
        "source": source,
        "applied": applied,
        "securityCount": security_count,
        "securities": securities,
    }
    if source == RESEARCH_SNAPSHOT_SOURCE:
        normalized["snapshot"] = _reference_snapshot(raw.get("snapshot"))
    elif source == ARTIFACT_SOURCE:
        normalized["artifact"] = _reference_artifact(raw.get("artifact"))
    return normalized


def _reference_snapshot(raw: object) -> dict[str, object]:
    if not isinstance(raw, dict):
        raise invalid("reference.snapshot 必须是对象（含 snapshotId）")
    snapshot_id = _text(raw.get("snapshotId"), "reference.snapshot.snapshotId", 128)
    if not snapshot_id.startswith("snap-"):
        raise invalid("reference.snapshot.snapshotId 必须以 snap- 开头")
    captured = raw.get("capturedAt")
    if captured is not None and not isinstance(captured, str):
        raise invalid("reference.snapshot.capturedAt 必须是字符串或 null")
    return {"snapshotId": snapshot_id, "capturedAt": captured}


def _reference_artifact(raw: object) -> dict[str, object]:
    if not isinstance(raw, dict):
        raise invalid("reference.artifact 必须是对象（含成果版本与选区）")
    artifact_id = _text(raw.get("artifactId"), "reference.artifact.artifactId", 128)
    if not artifact_id.startswith("artifact-"):
        raise invalid("reference.artifact.artifactId 必须以 artifact- 开头")
    version = raw.get("version")
    if isinstance(version, bool) or not isinstance(version, int) or version < 1:
        raise invalid("reference.artifact.version 必须是 >= 1 的整数")
    object_kind = raw.get("objectKind")
    if object_kind not in SELECTION_OBJECT_KINDS:
        raise invalid(
            f"reference.artifact.objectKind 必须是 {', '.join(SELECTION_OBJECT_KINDS)} 之一"
        )
    object_id = _text(raw.get("objectId"), "reference.artifact.objectId", 64)
    title = _text(raw.get("title"), "reference.artifact.title", MAX_SCOPE_LABEL)
    snapshot_id = _text(raw.get("snapshotId"), "reference.artifact.snapshotId", 128)
    if not snapshot_id.startswith("snap-"):
        raise invalid("reference.artifact.snapshotId 必须以 snap- 开头")
    object_label = normalize_optional_text(
        raw.get("objectLabel"), "reference.artifact.objectLabel", MAX_SCOPE_LABEL
    )
    return {
        "artifactId": artifact_id,
        "version": version,
        "objectKind": object_kind,
        "objectId": object_id,
        "objectLabel": object_label,
        "title": title,
        "snapshotId": snapshot_id,
    }


# --- 写入对象 -----------------------------------------------------------


def normalize_object_refs(raw: object) -> list[dict[str, str]]:
    """一次写入涉及的业务对象；kind 决定对象身份，id 由命令载荷解析。"""
    if not isinstance(raw, list) or not raw:
        raise invalid("objects 必须是非空数组")
    if len(raw) > MAX_WRITE_OBJECTS:
        raise invalid(f"objects 一次最多 {MAX_WRITE_OBJECTS} 个")
    objects: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for position, entry in enumerate(raw):
        if not isinstance(entry, dict):
            raise invalid(f"objects[{position}] 必须是对象")
        kind = entry.get("kind")
        if kind not in WRITE_OBJECT_KINDS:
            raise invalid(f"objects[{position}].kind 必须是 {', '.join(WRITE_OBJECT_KINDS)} 之一")
        object_id = _text(entry.get("id"), f"objects[{position}].id", MAX_ID_CHARS)
        key = (kind, object_id)
        if key in seen:
            continue
        seen.add(key)
        objects.append({"kind": kind, "id": object_id})
    return objects


def normalize_settle_status(raw: object) -> str:
    if raw not in SETTLE_STATUSES:
        raise invalid(f"status 必须是 {', '.join(SETTLE_STATUSES)} 之一")
    return str(raw)


def normalize_choice(raw: object) -> str:
    if raw not in CONFLICT_CHOICES:
        raise invalid("choice 必须是 agent 或 human")
    return str(raw)


def normalize_conflict_state_filter(raw: object) -> str | None:
    if raw is None:
        return None
    if raw not in CONFLICT_STATES:
        raise invalid(f"state 必须是 {', '.join(CONFLICT_STATES)} 之一")
    return str(raw)


# --- 草稿正文（必须与 TS buildDeliveryDraft 逐字符一致） ------------------


def scope_kind_text(scope: dict[str, object]) -> str:
    if scope.get("kind") == "security":
        return "个股详情"
    if scope.get("kind") == "observation-group":
        return "观察组"
    if scope.get("kind") == "monitoring":
        return "监控规则"
    return "候选/观察列表"


def range_kind_text(scope: dict[str, object], reference: object = None) -> str:
    """草稿里的范围说法：研究交付不冒充候选/观察列表。"""
    if isinstance(reference, dict):
        source = reference.get("source")
        if source == RESEARCH_SNAPSHOT_SOURCE:
            return "固定输入"
        if source == ARTIFACT_SOURCE:
            return "成果范围"
    return scope_kind_text(scope)


def _selection_kind_text(kind: object) -> str:
    return {"chart": "图表", "claim": "论断", "row": "数据行"}.get(str(kind), "对象")


def reference_text(reference: object) -> list[str]:
    """研究交付的固定依据行；普通证券交付返回空列表。"""
    if not isinstance(reference, dict):
        return []
    snapshot = reference.get("snapshot")
    if isinstance(snapshot, dict) and isinstance(snapshot.get("snapshotId"), str):
        captured = snapshot.get("capturedAt")
        suffix = f"（采集于 {captured}）" if isinstance(captured, str) and captured else ""
        return [f"固定输入：{snapshot['snapshotId']}{suffix}"]
    artifact = reference.get("artifact")
    if isinstance(artifact, dict) and isinstance(artifact.get("artifactId"), str):
        object_label = artifact.get("objectLabel")
        label = f"「{object_label}」" if isinstance(object_label, str) and object_label else ""
        return [
            f"成果：{artifact['artifactId']} 第 {artifact.get('version')} 版 · "
            f"{_selection_kind_text(artifact.get('objectKind'))}{label}"
        ]
    return []


def filters_text(filters: object) -> str | None:
    if filters is None or not isinstance(filters, dict):
        return None
    parts: list[str] = []
    import_date = filters.get("importDate")
    if import_date is not None and import_date != "":
        parts.append(f"导入日 {import_date}")
    states = filters.get("states")
    if isinstance(states, list) and states:
        parts.append("状态 " + "/".join(str(item) for item in states))
    selection_kinds = filters.get("selectionKinds")
    if isinstance(selection_kinds, list) and selection_kinds:
        parts.append("入选 " + "/".join(str(item) for item in selection_kinds))
    observation = filters.get("observation")
    if observation is not None and observation != "":
        parts.append(f"观察关系 {observation}")
    result = filters.get("result")
    if result == "dismissed":
        parts.append("结果 暂不关注")
    elif result == "cleared":
        parts.append("结果 已清理")
    monitoring = filters.get("monitoring")
    if isinstance(monitoring, dict) and isinstance(monitoring.get("targetDate"), str):
        rule_text = "/".join(str(item) for item in monitoring.get("ruleKeys") or [])
        parts.append(
            f"监控 {monitoring['targetDate']}"
            + (f" · {rule_text}" if rule_text else "")
        )
    scope = filters.get("scope")
    if scope == "unprocessed":
        parts.append("未处理")
    if scope == "processed":
        parts.append("已处理")
    search = filters.get("search")
    if search is not None and search != "":
        parts.append(f"搜索 {search}")
    sort = filters.get("sort")
    if sort is not None and sort != "":
        parts.append(f"排序 {sort}")
    group_id = filters.get("groupId")
    if group_id is not None and group_id != "":
        parts.append(f"观察组 {group_id}")
    return None if not parts else "；".join(parts)


def build_delivery_draft(
    label: str,
    scope: dict[str, object],
    token: str,
    reference: object = None,
) -> str:
    """生成填进原生草稿的委派正文；与 TS `buildDeliveryDraft` 同形。"""
    securities = scope.get("securities") or []
    lines: list[str] = []
    lines.append(f"{DELIVERY_DRAFT_HEADLINE} · {label}")
    lines.append(f"输入依据 {token}")
    # 规则管理委派不带证券：不要把「0 只」写成范围，改为说明不限定证券。
    count_text = "不限定证券" if scope.get("kind") == "monitoring" else f"{len(securities)} 只"
    lines.append(f"范围：{range_kind_text(scope, reference)}（{count_text}）")
    applied = filters_text(scope.get("filters"))
    if applied is not None:
        lines.append(f"已应用条件：{applied}")
    lines.extend(reference_text(reference))
    listed = securities[:DRAFT_LIST_SECURITIES]
    if listed:
        text = "、".join(f"{item['code']} {item['name']}" for item in listed)
        more = len(securities) > len(listed)
        lines.append(
            f"证券：{text}" + (" 等（完整列表用 dailyscreen_read kind=scope 读取）" if more else "")
        )
    if scope.get("kind") == "monitoring":
        lines.append(
            '规则调整请用 dailyscreen_monitor action="rule.update"；'
            '读取规则或评估状态用 action="rules"/"status"。'
        )
    lines.append(
        "请在当前会话内使用 DailyScreen 领域工具在这个范围内读取和写入；"
        "范围外的请求会被拒绝，写入冲突或歧义交回工作台处理。"
    )
    return "\n".join(lines)


def describe_scope(scope: dict[str, object]) -> str:
    """工作台与工具共用的范围摘要，避免两个入口对同一范围说法不一致。"""
    securities = scope.get("securities") or []
    if scope.get("kind") == "monitoring":
        # 规则管理范围没有证券，不把「0 只」当成范围大小展示。
        if scope.get("label") == "监控规则":
            return "监控规则（不限定证券）"
        return f"监控规则 · {scope.get('label')}（不限定证券）"
    return f"{scope_kind_text(scope)} · {scope.get('label')} · {len(securities)} 只"

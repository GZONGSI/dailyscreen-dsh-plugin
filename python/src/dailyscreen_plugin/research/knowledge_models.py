"""共享领域知识与方法的 wire 类型规范化（工单 07）。

契约真源是 `src/contracts/research.ts` 的 Knowledge 段（camelCase）；本文件只做输入
校验、引用形状统一与稳定生成，不读数据库、不解析成果文件。引用是否可读、是否在本条
输入被采用，由 `knowledge.py` 按 05 的输入依据与 06 的成果契约核对。

边界：

- 身份是 `(kind, name)`：同名知识与方法互不影响；版本从 1 单调递增。
- 版本正文、适用条件、来源与案例在发布时固定；修订生成新版本，不改旧版本。
- 采用绑定「关联 Session/输入 + 实际版本 + 内容摘要」，不只是列出一条记录。
"""

from __future__ import annotations

import re
import uuid
from datetime import date

from ..domain import DomainError
from ..protocol import ERR_INVALID_INPUT

KIND_KNOWLEDGE = "knowledge"
KIND_METHOD = "method"
KNOWLEDGE_KINDS = (KIND_KNOWLEDGE, KIND_METHOD)
STATUS_ACTIVE = "active"
STATUS_DISABLED = "disabled"
KNOWLEDGE_STATUSES = (STATUS_ACTIVE, STATUS_DISABLED)
IDENTITY_AI_JUDGMENT = "ai_judgment"

REF_KINDS = ("artifact", "selection", "snapshot", "knowledge", "method")
SELECTION_KINDS = ("chart", "claim", "row")

MAX_NAME_CHARS = 64
MAX_TITLE_CHARS = 200
MAX_DESCRIPTION_CHARS = 500
MAX_BODY_CHARS = 20000
MAX_CONDITIONS_CHARS = 1000
MAX_TOPIC_CHARS = 200
MAX_SCOPE_SECURITIES = 50
MAX_REFS = 20
MAX_DISABLE_REASON = 300
#: 一次发现的结果上限；关联会话通常只需要少量有效条目。
MAX_LIST_PAGE = 100
#: 读详情时最多返回的采用记录条数；正文按知识版本读取，不在列表里重复。
MAX_ADOPTION_ROWS = 20
#: 详情里的历史版本元数据上限；历史正文仍可按明确版本读取。
MAX_HISTORY_ROWS = 100
#: 名称必须能直接变成宿主 Skill 名的一部分（`dailyscreen-method-<name>`）。
_NAME_PATTERN = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
_SECURITY_PATTERN = re.compile(r"\d{6}\.(SH|SZ|BJ)")
_ARTIFACT_PREFIX = "artifact-"
_SNAPSHOT_PREFIX = "snap-"
_ADOPTION_ID_PREFIX = "adoption-"


def invalid(message: str) -> DomainError:
    return DomainError(ERR_INVALID_INPUT, message)


def new_adoption_id() -> str:
    return _ADOPTION_ID_PREFIX + uuid.uuid4().hex[:12]


# --- 基础校验 -------------------------------------------------------------


def _text(raw: object, label: str, max_chars: int) -> str:
    if not isinstance(raw, str):
        raise invalid(f"{label} 必须是字符串")
    text = raw.strip()
    if not text:
        raise invalid(f"{label} 不能为空")
    if len(text) > max_chars:
        raise invalid(f"{label} 不能超过 {max_chars} 个字符")
    return text


def optional_text(raw: object, label: str, max_chars: int) -> str | None:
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


def _positive_int(raw: object, label: str) -> int:
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 1:
        raise invalid(f"{label} 必须是 >= 1 的整数")
    return raw


def normalize_kind(raw: object) -> str:
    if raw not in KNOWLEDGE_KINDS:
        raise invalid(f"kind 必须是 {', '.join(KNOWLEDGE_KINDS)} 之一")
    return str(raw)


def normalize_name(raw: object) -> str:
    text = _text(raw, "name", MAX_NAME_CHARS)
    if _NAME_PATTERN.fullmatch(text) is None:
        raise invalid("name 必须是小写 kebab-case（字母/数字，用 - 连接）")
    return text


def normalize_version(raw: object, label: str = "version") -> int:
    return _positive_int(raw, label)


def normalize_expected_version(raw: object) -> int:
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 0:
        raise invalid("expectedVersion 必须是非负整数（首版为 0）")
    return raw


def normalize_page(payload: dict[str, object], *, default: int, maximum: int) -> tuple[int, int]:
    offset = payload.get("offset", 0)
    limit = payload.get("limit", default)
    if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0 or offset > 1_000_000:
        raise invalid("offset 必须在 0..1000000 之间")
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1 or limit > maximum:
        raise invalid(f"limit 必须在 1..{maximum} 之间")
    return offset, limit


def _day(raw: object, label: str) -> str | None:
    if raw is None or raw == "":
        return None
    if not isinstance(raw, str):
        raise invalid(f"{label} 必须是 YYYY-MM-DD 日期字符串或 null")
    try:
        return date.fromisoformat(raw).isoformat()
    except ValueError as exc:
        raise invalid(f"{label} 不是有效日期：{raw!r}") from exc


# --- 适用条件 -------------------------------------------------------------


def normalize_scope(raw: object) -> dict[str, object]:
    """适用条件：文字条件 + 可选的证券/日期/主题范围。"""
    if raw is None:
        raise invalid("scope 必须包含 conditions（适用条件）")
    if not isinstance(raw, dict):
        raise invalid("scope 必须是对象")
    conditions = _text(raw.get("conditions"), "scope.conditions", MAX_CONDITIONS_CHARS)
    raw_ids = raw.get("securityIds") or []
    if not isinstance(raw_ids, list):
        raise invalid("scope.securityIds 必须是证券身份数组")
    if len(raw_ids) > MAX_SCOPE_SECURITIES:
        raise invalid(f"scope.securityIds 最多 {MAX_SCOPE_SECURITIES} 只证券")
    security_ids: list[str] = []
    for position, entry in enumerate(raw_ids):
        value = _text(entry, f"scope.securityIds[{position}]", 32)
        if _SECURITY_PATTERN.fullmatch(value) is None:
            raise invalid(f"scope.securityIds[{position}] 必须是 `代码.交易所`（如 600000.SH）")
        if value in security_ids:
            raise invalid(f"scope.securityIds 里重复出现证券：{value}")
        security_ids.append(value)
    start = _day(raw.get("start"), "scope.start")
    end = _day(raw.get("end"), "scope.end")
    if start is not None and end is not None and start > end:
        raise invalid("scope.start 不能晚于 scope.end")
    return {
        "conditions": conditions,
        "securityIds": security_ids,
        "start": start,
        "end": end,
        "topic": optional_text(raw.get("topic"), "scope.topic", MAX_TOPIC_CHARS),
    }


# --- 来源与案例引用 -------------------------------------------------------


def normalize_ref(raw: object, label: str) -> dict[str, object]:
    """一条来源/案例引用；只保留查询与核对需要的稳定身份。"""
    if not isinstance(raw, dict):
        raise invalid(f"{label} 必须是对象")
    kind = raw.get("kind")
    if kind not in REF_KINDS:
        raise invalid(f"{label}.kind 必须是 {', '.join(REF_KINDS)} 之一")
    if kind == "snapshot":
        snapshot_id = _text(raw.get("snapshotId"), f"{label}.snapshotId", 128)
        if not snapshot_id.startswith(_SNAPSHOT_PREFIX):
            raise invalid(f"{label}.snapshotId 必须以 {_SNAPSHOT_PREFIX} 开头")
        return {"kind": "snapshot", "snapshotId": snapshot_id}
    if kind in ("knowledge", "method"):
        return {
            "kind": str(kind),
            "name": normalize_name(raw.get("name")),
            "version": normalize_version(raw.get("version"), f"{label}.version"),
        }
    artifact_id = _text(raw.get("artifactId"), f"{label}.artifactId", 128)
    if not artifact_id.startswith(_ARTIFACT_PREFIX):
        raise invalid(f"{label}.artifactId 必须以 {_ARTIFACT_PREFIX} 开头")
    version = normalize_version(raw.get("version"), f"{label}.version")
    if kind == "artifact":
        return {"kind": "artifact", "artifactId": artifact_id, "version": version}
    object_kind = raw.get("objectKind")
    if object_kind not in SELECTION_KINDS:
        raise invalid(f"{label}.objectKind 必须是 {', '.join(SELECTION_KINDS)} 之一")
    return {
        "kind": "selection",
        "artifactId": artifact_id,
        "version": version,
        "objectKind": str(object_kind),
        "objectId": _text(raw.get("objectId"), f"{label}.objectId", 64),
    }


def normalize_refs(raw: object, label: str, *, minimum: int = 0) -> list[dict[str, object]]:
    if raw is None:
        raw = []
    if not isinstance(raw, list):
        raise invalid(f"{label} 必须是数组")
    if len(raw) > MAX_REFS:
        raise invalid(f"{label} 最多 {MAX_REFS} 条引用")
    refs: list[dict[str, object]] = []
    seen: set[str] = set()
    for position, entry in enumerate(raw):
        ref = normalize_ref(entry, f"{label}[{position}]")
        key = canonical_ref_key(ref)
        if key in seen:
            continue
        seen.add(key)
        refs.append(ref)
    if minimum and len(refs) < minimum:
        raise invalid(f"{label} 至少需要 {minimum} 条可核对的引用")
    return refs


def canonical_ref_key(ref: dict[str, object]) -> str:
    kind = str(ref["kind"])
    if kind == "artifact":
        return f"artifact:{ref['artifactId']}@{ref['version']}"
    if kind == "selection":
        return f"selection:{ref['artifactId']}@{ref['version']}:{ref['objectKind']}:{ref['objectId']}"
    if kind == "snapshot":
        return f"snapshot:{ref['snapshotId']}"
    return f"{kind}:{ref['name']}@{ref['version']}"


# --- 写入载荷 -------------------------------------------------------------


def normalize_save(payload: dict[str, object]) -> dict[str, object]:
    """创建/修订共用的内容校验；创建时 expectedVersion=0，修订时由服务核对当前版本。"""
    return {
        "kind": normalize_kind(payload.get("kind")),
        "name": normalize_name(payload.get("name")),
        "title": _text(payload.get("title"), "title", MAX_TITLE_CHARS),
        "description": _text(payload.get("description"), "description", MAX_DESCRIPTION_CHARS),
        "body": _text(payload.get("body"), "body", MAX_BODY_CHARS),
        "scope": normalize_scope(payload.get("scope")),
        "sources": normalize_refs(payload.get("sources"), "sources", minimum=1),
        "cases": normalize_refs(payload.get("cases"), "cases", minimum=1),
    }


def normalize_disable(payload: dict[str, object]) -> dict[str, object]:
    return {
        "kind": normalize_kind(payload.get("kind")),
        "name": normalize_name(payload.get("name")),
        "expectedVersion": normalize_expected_version(payload.get("expectedVersion")),
        "reason": optional_text(payload.get("reason"), "reason", MAX_DISABLE_REASON),
    }


def normalize_adopt(payload: dict[str, object]) -> dict[str, object]:
    return {
        "kind": normalize_kind(payload.get("kind")),
        "name": normalize_name(payload.get("name")),
        "version": normalize_version(payload.get("version")),
    }


def normalize_read(payload: dict[str, object]) -> dict[str, object]:
    version = payload.get("version")
    return {
        "kind": normalize_kind(payload.get("kind")),
        "name": normalize_name(payload.get("name")),
        "version": None if version is None else normalize_version(version),
    }


def normalize_list(payload: dict[str, object]) -> dict[str, object]:
    kind = payload.get("kind")
    if kind is not None and kind not in KNOWLEDGE_KINDS:
        raise invalid(f"kind 必须是 {', '.join(KNOWLEDGE_KINDS)} 之一或 null")
    query = optional_text(payload.get("query"), "query", 200)
    include_disabled = payload.get("includeDisabled", False)
    if not isinstance(include_disabled, bool):
        raise invalid("includeDisabled 必须是布尔值")
    offset, limit = normalize_page(payload, default=20, maximum=MAX_LIST_PAGE)
    return {
        "kind": None if kind is None else str(kind),
        "query": query,
        "includeDisabled": include_disabled,
        "offset": offset,
        "limit": limit,
    }

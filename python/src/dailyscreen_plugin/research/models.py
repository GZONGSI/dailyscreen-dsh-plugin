"""Research 的 wire 类型规范化：快照选择、成果文档、证据与选区。

契约真源是 `src/contracts/research.ts`（camelCase）；本文件逐字段对齐它，只做输入
校验与稳定生成，不读数据库、不读文件。数据是否存在、归属是否正确由 `service.py`
按固定快照核对。

三条边界（见 docs/architecture.md 第 6 节与 ADR 0001）：

- 固定输入保存的是采集时刻已保存的规范序列与当时统计口径；之后再更新行情或筛选
  不改变已发布内容。
- 成果正文、论断、图表数据与数据引用在采用时一起固定；图表数值随成果版本保存，
  不随后续脚本或工作区草稿变化。
- 选区身份是「成果 + 版本 + 对象稳定标识」，不是标题或行号位置；图表标题可以重复，
  两个版本里的行位置也可以变化。
"""

from __future__ import annotations

import math
import re
import uuid
from datetime import date

from ..domain import DomainError
from ..protocol import ERR_INVALID_INPUT

# --- 上限 -----------------------------------------------------------------

#: 一次固定输入的证券数上限；数据文件随证券数线性增长。
MAX_SNAPSHOT_SECURITIES = 20
#: 固定输入允许的最大自然日跨度；与行情统计一致。
MAX_SNAPSHOT_RANGE_DAYS = 3660
#: 单只证券在快照里保存的最大根数（按日线）。
MAX_SNAPSHOT_BARS = 5000
#: 预览默认显示最近 N 根；截断必须在界面/工具里显式标注。
SNAPSHOT_PREVIEW_BARS = 8
#: 按需读取完整数据的单页上限。
SNAPSHOT_DATA_PAGE = 200
MAX_SNAPSHOT_DATA_PAGE = 1000

#: 成果版本的上限；技术上限只约束单次采用体积，不规定报告要写多少条结论。
MAX_ARTIFACT_TITLE = 200
MAX_ARTIFACT_BODY = 20000
MAX_ARTIFACT_CLAIMS = 50
MAX_ARTIFACT_CHARTS = 6
MAX_ARTIFACT_CHART_ROWS = 500
MAX_ARTIFACT_CHART_SERIES = 8
MAX_ARTIFACT_EVIDENCE = 24
MAX_ARTIFACT_SOURCES = 20
MAX_ARTIFACT_METHODS = 20
MAX_CLAIM_CHARS = 4000
MAX_SUMMARY_CHARS = 500
MAX_LABEL_CHARS = 80
MAX_UNIT_CHARS = 40
MAX_CATEGORY_CHARS = 80
MAX_NOTE_CHARS = 1000
MAX_CHANGE_NOTE = 1000
#: 一次采用请求的原始 JSON 上限；超过时明确拒绝而不是把 worker 拖进长事务。
MAX_ADOPT_BYTES = 512 * 1024

SNAPSHOT_ID_PREFIX = "snap-"
ARTIFACT_ID_PREFIX = "artifact-"
_ID_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}")
_SECURITY_PATTERN = re.compile(r"\d{6}\.(SH|SZ|BJ)")
_ROW_OBJECT_PATTERN = re.compile(r"([A-Za-z0-9][A-Za-z0-9_.-]{0,63}):row:(\d{1,4})")

CHART_KINDS = ("line", "bar", "table")
EVIDENCE_KINDS = ("snapshot", "snapshot.security", "snapshot.row")
OBJECT_KINDS = ("chart", "claim", "row")
SOURCE_KINDS = ("market", "import", "note", "external", "other")
METHOD_KINDS = ("method", "knowledge", "other")
UNITS = {"price": "元", "volume": "手", "amount": "元", "turnover": "%"}

_OBJECT_KIND_TEXT = {"chart": "图表", "claim": "论断", "row": "数据行"}
_ARTIFACT_STATUS = ("published", "missing")


def invalid(message: str) -> DomainError:
    return DomainError(ERR_INVALID_INPUT, message)


def new_snapshot_id() -> str:
    return SNAPSHOT_ID_PREFIX + uuid.uuid4().hex[:12]


def new_artifact_id() -> str:
    return ARTIFACT_ID_PREFIX + uuid.uuid4().hex[:12]


def snapshot_id(raw: object, label: str = "snapshotId") -> str:
    return _id(raw, label, SNAPSHOT_ID_PREFIX)


def artifact_id(raw: object, label: str = "artifactId") -> str:
    return _id(raw, label, ARTIFACT_ID_PREFIX)


def object_kind_text(kind: str) -> str:
    return _OBJECT_KIND_TEXT.get(kind, kind)


def row_object_id(chart_id: str, row_index: int) -> str:
    """数据行选区的稳定标识：图表 id + 1 起行号；不依赖标题或当前顺序。"""
    return f"{chart_id}:row:{row_index + 1}"


def parse_row_object_id(value: str) -> tuple[str, int] | None:
    match = _ROW_OBJECT_PATTERN.fullmatch(value)
    if match is None:
        return None
    return match.group(1), int(match.group(2)) - 1


# --- 基础文本 -------------------------------------------------------------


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


def _id(raw: object, label: str, prefix: str) -> str:
    text = _text(raw, label, 128)
    if not text.startswith(prefix) or not _ID_PATTERN.fullmatch(text[len(prefix):]):
        raise invalid(f"{label} 必须以 {prefix} 开头，只含字母、数字、_ . -")
    return text


def _object_identifier(raw: object, label: str) -> str:
    text = _text(raw, label, 64)
    if _ID_PATTERN.fullmatch(text) is None:
        raise invalid(f"{label} 只能含字母、数字、_ . -（最多 64 字符）")
    return text


def _day(raw: object, label: str) -> date:
    if not isinstance(raw, str):
        raise invalid(f"{label} 必须是 YYYY-MM-DD 日期字符串")
    try:
        return date.fromisoformat(raw)
    except ValueError as exc:
        raise invalid(f"{label} 不是有效日期：{raw!r}") from exc


def _optional_day(raw: object, label: str) -> date | None:
    if raw is None or raw == "":
        return None
    return _day(raw, label)


# --- 快照 -----------------------------------------------------------------


def normalize_capture(payload: dict[str, object]) -> dict[str, object]:
    """统计入口固定输入：采用哪些证券、请求的日期范围与可选标签。"""
    securities = _security_ids(payload.get("securities"))
    start = _optional_day(payload.get("start"), "start")
    end = _optional_day(payload.get("end"), "end")
    if start is not None and end is not None:
        if start > end:
            raise invalid("固定输入的起始日不能晚于结束日")
        if (end - start).days > MAX_SNAPSHOT_RANGE_DAYS:
            raise invalid(f"固定输入范围不得超过 {MAX_SNAPSHOT_RANGE_DAYS} 天")
    label = optional_text(payload.get("label"), "label", 200)
    return {"securities": securities, "start": start, "end": end, "label": label}


def _security_ids(raw: object) -> list[str]:
    if not isinstance(raw, list) or not raw:
        raise invalid("securities 必须是至少含一只证券的数组")
    if len(raw) > MAX_SNAPSHOT_SECURITIES:
        raise invalid(f"一次固定输入最多 {MAX_SNAPSHOT_SECURITIES} 只证券")
    ids: list[str] = []
    for position, entry in enumerate(raw):
        if isinstance(entry, str):
            value = _text(entry, f"securities[{position}]", 32)
        elif isinstance(entry, dict):
            value = _text(entry.get("securityId"), f"securities[{position}].securityId", 32)
        else:
            raise invalid(f"securities[{position}] 必须是证券身份字符串或对象")
        if _SECURITY_PATTERN.fullmatch(value) is None:
            raise invalid(f"securities[{position}] 必须是 `代码.交易所`（如 600000.SH）：{value!r}")
        if value in ids:
            raise invalid(f"securities 里重复出现证券：{value}")
        ids.append(value)
    return ids


# --- 成果采用 -------------------------------------------------------------


def normalize_artifact(payload: dict[str, object]) -> dict[str, object]:
    """采用/修订结构化成果的入参：只做结构校验，引用是否存在由 service 核对。"""
    snapshot = snapshot_id(payload.get("snapshotId"))
    existing = payload.get("artifactId")
    existing_id = None if existing is None else artifact_id(existing)
    title = _text(payload.get("title"), "title", MAX_ARTIFACT_TITLE)
    body = _text(payload.get("body"), "body", MAX_ARTIFACT_BODY)
    change_note = optional_text(payload.get("changeNote"), "changeNote", MAX_CHANGE_NOTE)
    evidence = _evidence(payload.get("evidence"))
    claims = _claims(payload.get("claims"), {item["evidenceId"] for item in evidence})
    charts = _charts(payload.get("charts"), {item["evidenceId"] for item in evidence})
    sources = _sources(payload.get("sources"))
    methods = _methods(payload.get("methods"))
    return {
        "snapshotId": snapshot,
        "artifactId": existing_id,
        "title": title,
        "body": body,
        "changeNote": change_note,
        "evidence": evidence,
        "claims": claims,
        "charts": charts,
        "sources": sources,
        "methods": methods,
    }


def _evidence(raw: object) -> list[dict[str, object]]:
    items = _list(raw, "evidence", MAX_ARTIFACT_EVIDENCE)
    if not items:
        raise invalid("evidence 至少需要一条固定输入/证券/数据行依据")
    result: list[dict[str, object]] = []
    seen: set[str] = set()
    for position, entry in enumerate(items):
        if not isinstance(entry, dict):
            raise invalid(f"evidence[{position}] 必须是对象")
        kind = entry.get("kind")
        if kind not in EVIDENCE_KINDS:
            raise invalid(f"evidence[{position}].kind 必须是 {', '.join(EVIDENCE_KINDS)} 之一")
        raw_id = entry.get("evidenceId")
        evidence_id = (
            f"evidence-{position + 1}"
            if raw_id is None
            else _object_identifier(raw_id, f"evidence[{position}].evidenceId")
        )
        if evidence_id in seen:
            raise invalid(f"evidence 里重复出现 evidenceId：{evidence_id}")
        seen.add(evidence_id)
        item: dict[str, object] = {
            "evidenceId": evidence_id,
            "kind": kind,
            "securityId": None,
            "date": None,
            "summary": optional_text(entry.get("summary"), f"evidence[{position}].summary", MAX_SUMMARY_CHARS),
        }
        if kind in ("snapshot.security", "snapshot.row"):
            item["securityId"] = _text(
                entry.get("securityId"), f"evidence[{position}].securityId", 32
            )
            if _SECURITY_PATTERN.fullmatch(str(item["securityId"])) is None:
                raise invalid(f"evidence[{position}].securityId 必须是 `代码.交易所`")
        if kind == "snapshot.row":
            item["date"] = _day(entry.get("date"), f"evidence[{position}].date").isoformat()
        result.append(item)
    return result


def _claims(raw: object, evidence_ids: set[str]) -> list[dict[str, object]]:
    items = _list(raw, "claims", MAX_ARTIFACT_CLAIMS)
    if not items:
        raise invalid("claims 至少需要一条论断（正文可以另写，但成果必须可核对）")
    result: list[dict[str, object]] = []
    seen: set[str] = set()
    for position, entry in enumerate(items):
        if not isinstance(entry, dict):
            raise invalid(f"claims[{position}] 必须是对象")
        raw_id = entry.get("claimId")
        claim_id = (
            f"claim-{position + 1}"
            if raw_id is None
            else _object_identifier(raw_id, f"claims[{position}].claimId")
        )
        if claim_id in seen:
            raise invalid(f"claims 里重复出现 claimId：{claim_id}")
        seen.add(claim_id)
        refs_raw = entry.get("evidenceRefs")
        refs: list[str] = []
        if refs_raw is not None:
            if not isinstance(refs_raw, list) or any(not isinstance(item, str) for item in refs_raw):
                raise invalid(f"claims[{position}].evidenceRefs 必须是字符串数组")
            for ref in refs_raw:
                if ref not in evidence_ids:
                    raise invalid(f"claims[{position}] 引用了不存在的证据：{ref}")
                if ref not in refs:
                    refs.append(ref)
        result.append(
            {
                "claimId": claim_id,
                "text": _text(entry.get("text"), f"claims[{position}].text", MAX_CLAIM_CHARS),
                "evidenceRefs": refs,
            }
        )
    return result


def _charts(raw: object, evidence_ids: set[str]) -> list[dict[str, object]]:
    items = _list(raw, "charts", MAX_ARTIFACT_CHARTS)
    result: list[dict[str, object]] = []
    seen: set[str] = set()
    for position, entry in enumerate(items):
        if not isinstance(entry, dict):
            raise invalid(f"charts[{position}] 必须是对象")
        kind = entry.get("kind")
        if kind not in CHART_KINDS:
            raise invalid(f"charts[{position}].kind 必须是 {', '.join(CHART_KINDS)} 之一")
        raw_id = entry.get("chartId")
        chart_id = (
            f"chart-{position + 1}"
            if raw_id is None
            else _object_identifier(raw_id, f"charts[{position}].chartId")
        )
        if chart_id in seen:
            raise invalid(f"charts 里重复出现 chartId：{chart_id}")
        seen.add(chart_id)
        x_raw = entry.get("x")
        if not isinstance(x_raw, dict):
            raise invalid(f"charts[{position}].x 必须是对象（含 label）")
        x = {
            "label": _text(x_raw.get("label"), f"charts[{position}].x.label", MAX_LABEL_CHARS),
            "unit": optional_text(x_raw.get("unit"), f"charts[{position}].x.unit", MAX_UNIT_CHARS),
        }
        categories_raw = entry.get("categories")
        if not isinstance(categories_raw, list) or not categories_raw:
            raise invalid(f"charts[{position}].categories 必须是非空数组")
        if len(categories_raw) > MAX_ARTIFACT_CHART_ROWS:
            raise invalid(
                f"charts[{position}] 有 {len(categories_raw)} 行，超过 {MAX_ARTIFACT_CHART_ROWS} 行上限"
            )
        categories = [
            _text(item, f"charts[{position}].categories[{index}]", MAX_CATEGORY_CHARS)
            for index, item in enumerate(categories_raw)
        ]
        series_raw = entry.get("series")
        if not isinstance(series_raw, list) or not series_raw:
            raise invalid(f"charts[{position}].series 至少需要一列")
        if len(series_raw) > MAX_ARTIFACT_CHART_SERIES:
            raise invalid(f"charts[{position}].series 最多 {MAX_ARTIFACT_CHART_SERIES} 列")
        series: list[dict[str, object]] = []
        for index, raw_series in enumerate(series_raw):
            if not isinstance(raw_series, dict):
                raise invalid(f"charts[{position}].series[{index}] 必须是对象")
            values_raw = raw_series.get("values")
            if not isinstance(values_raw, list) or len(values_raw) != len(categories):
                raise invalid(
                    f"charts[{position}].series[{index}].values 长度必须等于 categories（{len(categories)}）"
                )
            values: list[float | None] = []
            for row_index, value in enumerate(values_raw):
                if value is None:
                    values.append(None)
                elif isinstance(value, bool) or not isinstance(value, (int, float)):
                    raise invalid(
                        f"charts[{position}].series[{index}].values[{row_index}] 必须是数字或 null"
                    )
                elif not math.isfinite(float(value)):
                    raise invalid(
                        f"charts[{position}].series[{index}].values[{row_index}] 必须是有限数值"
                    )
                else:
                    values.append(float(value))
            series.append(
                {
                    "label": _text(
                        raw_series.get("label"),
                        f"charts[{position}].series[{index}].label",
                        MAX_LABEL_CHARS,
                    ),
                    "unit": _text(
                        raw_series.get("unit"), f"charts[{position}].series[{index}].unit", MAX_UNIT_CHARS
                    ),
                    "values": values,
                }
            )
        evidence_ref = entry.get("evidenceRef")
        if evidence_ref is None:
            raise invalid(f"charts[{position}].evidenceRef 必须指向一条固定依据")
        if not isinstance(evidence_ref, str) or evidence_ref not in evidence_ids:
            raise invalid(f"charts[{position}] 引用了不存在的证据：{evidence_ref}")
        result.append(
            {
                "chartId": chart_id,
                "title": _text(entry.get("title"), f"charts[{position}].title", MAX_ARTIFACT_TITLE),
                "kind": kind,
                "x": x,
                "categories": categories,
                "series": series,
                "evidenceRef": evidence_ref,
                "note": optional_text(entry.get("note"), f"charts[{position}].note", MAX_NOTE_CHARS),
            }
        )
    return result


def _sources(raw: object) -> list[dict[str, str]]:
    items = _list(raw, "sources", MAX_ARTIFACT_SOURCES)
    result: list[dict[str, str]] = []
    seen: set[tuple[str, str, str]] = set()
    for position, entry in enumerate(items):
        if not isinstance(entry, dict):
            raise invalid(f"sources[{position}] 必须是对象")
        kind = entry.get("kind", "other")
        if kind not in SOURCE_KINDS:
            raise invalid(f"sources[{position}].kind 必须是 {', '.join(SOURCE_KINDS)} 之一")
        item = {
            "kind": str(kind),
            "name": _text(entry.get("name"), f"sources[{position}].name", MAX_LABEL_CHARS),
            "version": optional_text(entry.get("version"), f"sources[{position}].version", MAX_LABEL_CHARS),
        }
        key = (item["kind"], item["name"], item["version"] or "")
        if key in seen:
            continue
        seen.add(key)
        result.append({"kind": item["kind"], "name": item["name"], "version": item["version"] or ""})
    return result


def _methods(raw: object) -> list[dict[str, str]]:
    items = _list(raw, "methods", MAX_ARTIFACT_METHODS)
    result: list[dict[str, str]] = []
    seen: set[str] = set()
    for position, entry in enumerate(items):
        if not isinstance(entry, dict):
            raise invalid(f"methods[{position}] 必须是对象")
        kind = entry.get("kind", "method")
        if kind not in METHOD_KINDS:
            raise invalid(f"methods[{position}].kind 必须是 {', '.join(METHOD_KINDS)} 之一")
        raw_id = entry.get("methodId")
        method_id = (
            f"method-{position + 1}"
            if raw_id is None
            else _object_identifier(raw_id, f"methods[{position}].methodId")
        )
        if method_id in seen:
            raise invalid(f"methods 里重复出现 methodId：{method_id}")
        seen.add(method_id)
        result.append(
            {
                "methodId": method_id,
                "kind": str(kind),
                "name": _text(entry.get("name"), f"methods[{position}].name", MAX_LABEL_CHARS),
                "version": _text(entry.get("version"), f"methods[{position}].version", 40),
            }
        )
    return result


def _list(raw: object, label: str, limit: int) -> list[object]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise invalid(f"{label} 必须是数组")
    if len(raw) > limit:
        raise invalid(f"{label} 最多 {limit} 项")
    return raw


# --- 选区 -----------------------------------------------------------------


def normalize_selection(payload: dict[str, object]) -> dict[str, object]:
    """精确选区：成果 + 版本 + 对象类型与稳定标识。"""
    artifact = artifact_id(payload.get("artifactId"))
    version = payload.get("version")
    if isinstance(version, bool) or not isinstance(version, int) or version < 1:
        raise invalid("version 必须是 >= 1 的整数")
    kind = payload.get("objectKind")
    if kind not in OBJECT_KINDS:
        raise invalid(f"objectKind 必须是 {', '.join(OBJECT_KINDS)} 之一")
    object_id = _text(payload.get("objectId"), "objectId", 64)
    if kind == "row" and parse_row_object_id(object_id) is None:
        raise invalid("数据行 objectId 必须是 `<chartId>:row:<1 起行号>`")
    return {
        "artifactId": artifact,
        "version": version,
        "objectKind": kind,
        "objectId": object_id,
    }


def normalize_version(raw: object, label: str = "version") -> int | None:
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 1:
        raise invalid(f"{label} 必须是 >= 1 的整数")
    return raw


def normalize_page(payload: dict[str, object], *, default: int, maximum: int) -> tuple[int, int]:
    offset = payload.get("offset", 0)
    limit = payload.get("limit", default)
    if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0 or offset > 1_000_000:
        raise invalid("offset 必须在 0..1000000 之间")
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1 or limit > maximum:
        raise invalid(f"limit 必须在 1..{maximum} 之间")
    return offset, limit


def normalize_snapshot_ids(raw: object) -> list[str] | None:
    """只读查询的可选快照白名单；工具按本条输入固定采用的快照传入。"""
    if raw is None:
        return None
    if not isinstance(raw, list) or any(not isinstance(item, str) for item in raw):
        raise invalid("snapshotIds 必须是字符串数组")
    if len(raw) > MAX_SNAPSHOT_SECURITIES:
        raise invalid("snapshotIds 过多")
    return list(dict.fromkeys(raw))

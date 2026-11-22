"""Research 内部的共享领域知识与方法 Implementation（工单 07）。

职责边界（见 docs/architecture.md 第 3、6 节与首轮规格）：

- 身份是 `(kind, name)`。版本正文、适用条件、来源与案例在发布时固定；修订生成新版本，
  停用只把最新版本移出有效发现，历史版本继续按稳定引用读取。
- 写入必须来自 05 的已委派输入：会话、输入、挂起状态与固定依据由 Core 核对，模型参数
  不能自报身份。来源与案例必须能在 06 的成果/固定输入里读到，并且确实是本条输入采用
  的依据；方法/知识来源还必须有本条输入的采用记录。
- 采用绑定关联 Session/输入、实际版本与内容摘要，并复制采用时的适用条件、来源与案例。
  仅在列表里看到条目不算采用；修订/停用后旧版本不能再被新成果引用。
- 方法正文由 Host 通过 DSH Skills Interface 提供给模型；本模块只管理领域版本与采用
  事实，不维护宿主的通用 Skills 目录或全量文件检索。
"""

from __future__ import annotations

import sqlite3
from datetime import datetime
from typing import Any

from .. import protocol
from ..domain import DomainError, canonical_json, sha256_text
from ..storage import Storage
from ..timekit import utc_stamp
from . import knowledge_models as models
from . import store
from .service import ResearchService, fixed_snapshot_ids

COMMAND_CREATE = "research.knowledge.create"
COMMAND_REVISE = "research.knowledge.revise"
COMMAND_DISABLE = "research.knowledge.disable"
COMMAND_ADOPT = "research.knowledge.adopt"

READ_LIST = "research.knowledge.list"
READ_ITEM = "research.knowledge"

_NEXT_DISCOVER = (
    "发现只列出当前有效版本；在本次输入里调用 adopt 明确采用后，才能在成果的 "
    "methods[] 里引用该方法/知识。"
)
_NEXT_CREATE = (
    "修订用同一个 name 与 expectedVersion 生成新版本；停用会把最新版本移出有效发现。"
)
_NEXT_ADOPT = (
    "采用已绑定本条输入。写成果时在 methods[] 里填 "
    '{"methodId":"<name>","kind":"<kind>","name":"<title>","version":"<N>"}；'
    "仅列出条目不算采用，修订或停用后需重新发现与采用。"
)


class KnowledgeService:
    """一个数据目录一个实例；与 Research/协作共用同一个 worker 串行维护。"""

    def __init__(self, storage: Storage, research: ResearchService) -> None:
        self._storage = storage
        self._research = research

    # --- 写入：创建/修订/停用 -------------------------------------------

    def create(
        self,
        request_id: str,
        actor,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
        *,
        receipt: tuple[str, str, str] | None = None,
    ) -> dict[str, Any]:
        normalized = models.normalize_save(payload)
        if payload.get("expectedVersion") not in (None, 0):
            raise models.invalid("首版 create 的 expectedVersion 必须是 0（或不传）；修订请用 revise")
        input_row = self._require_write_input(actor)
        session_id = _actor_session(actor, input_row)
        resolved = self._resolve_content(input_row, normalized, now, session_id)
        created_at = utc_stamp(now)
        with self._storage.transaction() as conn:
            existing = store.knowledge_index(conn, normalized["kind"], normalized["name"])
            if existing is not None:
                raise DomainError(
                    protocol.ERR_STATE_CONFLICT,
                    f"共享{_kind_text(normalized['kind'])} {normalized['name']} 已存在第 "
                    f"{existing['latestVersion']} 版；修订请用 research.knowledge.revise",
                )
            record = self._version_record(
                normalized, version=1, status=models.STATUS_ACTIVE, resolved=resolved,
                actor=actor, actor_id=actor_id, request_id=request_id, created_at=created_at,
            )
            store.insert_knowledge_version(conn, record)
            store.upsert_knowledge_index(
                conn,
                kind=record["kind"],
                name=record["name"],
                version=record["version"],
                status=record["status"],
                title=record["title"],
                description=record["description"],
                created_at=created_at,
            )
            result = self._result(conn, record, changed=True)
            if receipt is not None:
                self._record_receipt(conn, COMMAND_CREATE, created_at, result, receipt)
        return result

    def revise(
        self,
        request_id: str,
        actor,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
        *,
        receipt: tuple[str, str, str] | None = None,
    ) -> dict[str, Any]:
        normalized = models.normalize_save(payload)
        expected = models.normalize_expected_version(payload.get("expectedVersion"))
        input_row = self._require_write_input(actor)
        session_id = _actor_session(actor, input_row)
        resolved = self._resolve_content(input_row, normalized, now, session_id)
        created_at = utc_stamp(now)
        with self._storage.transaction() as conn:
            index = store.knowledge_index(conn, normalized["kind"], normalized["name"])
            if index is None:
                raise DomainError(
                    protocol.ERR_KNOWLEDGE_NOT_FOUND,
                    f"没有这个共享{_kind_text(normalized['kind'])}：{normalized['name']}；"
                    "首版请用 research.knowledge.create",
                )
            self._assert_expected(index, expected)
            version = int(index["latestVersion"]) + 1
            record = self._version_record(
                normalized, version=version, status=models.STATUS_ACTIVE, resolved=resolved,
                actor=actor, actor_id=actor_id, request_id=request_id, created_at=created_at,
            )
            store.insert_knowledge_version(conn, record)
            store.upsert_knowledge_index(
                conn,
                kind=record["kind"],
                name=record["name"],
                version=record["version"],
                status=record["status"],
                title=record["title"],
                description=record["description"],
                created_at=created_at,
            )
            result = self._result(conn, record, changed=True)
            if receipt is not None:
                self._record_receipt(conn, COMMAND_REVISE, created_at, result, receipt)
        return result

    def disable(
        self,
        request_id: str,
        actor,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
        *,
        receipt: tuple[str, str, str] | None = None,
    ) -> dict[str, Any]:
        normalized = models.normalize_disable(payload)
        self._require_write_input(actor)
        stamp = utc_stamp(now)
        with self._storage.transaction() as conn:
            index = store.knowledge_index(conn, normalized["kind"], normalized["name"])
            if index is None:
                raise DomainError(
                    protocol.ERR_KNOWLEDGE_NOT_FOUND,
                    f"没有这个共享{_kind_text(normalized['kind'])}：{normalized['name']}",
                )
            if index["status"] != models.STATUS_ACTIVE:
                raise DomainError(
                    protocol.ERR_STATE_CONFLICT,
                    f"共享{_kind_text(normalized['kind'])} {normalized['name']} 已停用",
                )
            self._assert_expected(index, normalized["expectedVersion"])
            store.disable_knowledge(
                conn,
                normalized["kind"],
                normalized["name"],
                int(index["latestVersion"]),
                stamp,
            )
            version = store.knowledge_version_row(
                conn, normalized["kind"], normalized["name"], int(index["latestVersion"])
            )
            assert version is not None
            updated = store.knowledge_index(conn, normalized["kind"], normalized["name"])
            assert updated is not None
            result = {
                **self._item(conn, updated, version),
                "changed": True,
                "nextStep": "停用后从有效发现中移除；历史版本与已采用记录仍可按稳定引用读取。",
            }
            if normalized["reason"]:
                result["reason"] = normalized["reason"]
            if receipt is not None:
                self._record_receipt(conn, COMMAND_DISABLE, stamp, result, receipt)
        return result

    # --- 采用 -------------------------------------------------------------

    def adopt(
        self,
        request_id: str,
        actor,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
        *,
        receipt: tuple[str, str, str] | None = None,
    ) -> dict[str, Any]:
        normalized = models.normalize_adopt(payload)
        input_row = self._require_write_input(actor)
        session_id = _actor_session(actor, input_row)
        stamp = utc_stamp(now)
        with self._storage.transaction() as conn:
            index = store.knowledge_index(conn, normalized["kind"], normalized["name"])
            if index is None:
                raise DomainError(
                    protocol.ERR_KNOWLEDGE_NOT_FOUND,
                    f"没有这个共享{_kind_text(normalized['kind'])}：{normalized['name']}；"
                    "请先重新发现",
                )
            version = store.knowledge_version_row(
                conn, normalized["kind"], normalized["name"], normalized["version"]
            )
            if version is None:
                raise DomainError(
                    protocol.ERR_KNOWLEDGE_NOT_FOUND,
                    f"共享{_kind_text(normalized['kind'])} {normalized['name']} 没有第 "
                    f"{normalized['version']} 版；请重新发现",
                )
            self._assert_current(index, normalized["version"], normalized["kind"], normalized["name"])
            if version["status"] != models.STATUS_ACTIVE:
                raise DomainError(
                    protocol.ERR_STATE_CONFLICT,
                    f"共享{_kind_text(normalized['kind'])} {normalized['name']} 已停用，不能采用",
                )
            existing = store.adoption_for_input(
                conn,
                session_id,
                input_row["inputId"],
                normalized["kind"],
                normalized["name"],
                normalized["version"],
            )
            if existing is not None:
                result = self._adoption_result(conn, existing, index, already=True)
                if receipt is not None:
                    self._record_receipt(conn, COMMAND_ADOPT, stamp, result, receipt)
                return result
            record = {
                "adoptionId": models.new_adoption_id(),
                "kind": normalized["kind"],
                "name": normalized["name"],
                "version": normalized["version"],
                "contentDigest": version["digest"],
                "sessionId": session_id,
                "inputId": input_row["inputId"],
                "actorId": actor_id,
                "toolCallId": getattr(actor, "tool_call_id", None),
                "scope": version["scope"],
                "sources": version["sources"],
                "cases": version["cases"],
                "identity": models.IDENTITY_AI_JUDGMENT,
                "requestId": request_id,
                "adoptedAt": stamp,
            }
            store.insert_adoption(conn, record)
            result = self._adoption_result(conn, record, index, already=False)
            if receipt is not None:
                self._record_receipt(conn, COMMAND_ADOPT, stamp, result, receipt)
        return result

    # --- 发现与读取 -------------------------------------------------------

    def list(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        data = models.normalize_list(payload or {})
        with self._storage.transaction(read_only=True) as conn:
            rows = store.knowledge_rows(
                conn,
                kind=data["kind"],
                query=data["query"],
                include_disabled=bool(data["includeDisabled"]),
                limit=int(data["limit"]),
                offset=int(data["offset"]),
            )
            total = store.knowledge_total(
                conn,
                kind=data["kind"],
                query=data["query"],
                include_disabled=bool(data["includeDisabled"]),
            )
            items = []
            for row in rows:
                version = store.knowledge_version_row(
                    conn, row["kind"], row["name"], int(row["latestVersion"])
                )
                assert version is not None
                items.append(self._item(conn, row, version))
        return {
            "items": items,
            "total": total,
            "offset": int(data["offset"]),
            "limit": int(data["limit"]),
            "nextStep": _NEXT_DISCOVER if total else "还没有共享知识或方法；先在关联会话里从实际成果沉淀。",
        }

    def read(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        data = models.normalize_read(payload or {})
        with self._storage.transaction(read_only=True) as conn:
            index = store.knowledge_index(conn, data["kind"], data["name"])
            if index is None:
                raise DomainError(
                    protocol.ERR_KNOWLEDGE_NOT_FOUND,
                    f"没有这个共享{_kind_text(data['kind'])}：{data['name']}",
                )
            version = store.knowledge_version_row(
                conn, data["kind"], data["name"], data["version"]
            )
            if version is None:
                raise DomainError(
                    protocol.ERR_KNOWLEDGE_NOT_FOUND,
                    f"共享{_kind_text(data['kind'])} {data['name']} 没有第 {data['version']} 版",
                )
            history_total = store.knowledge_history_count(
                conn, data["kind"], data["name"]
            )
            history = [
                self._history_item(item)
                for item in store.knowledge_history(
                    conn,
                    data["kind"],
                    data["name"],
                    limit=models.MAX_HISTORY_ROWS,
                )
            ]
            adoptions = [
                self._adoption_item(item)
                for item in store.adoptions_for_knowledge(
                    conn, data["kind"], data["name"], limit=models.MAX_ADOPTION_ROWS
                )
            ]
            item = self._item(conn, index, version)
        return {
            "knowledge": item,
            "version": {**self._version(item, version), "body": version["body"]},
            "history": history,
            "historyTotal": history_total,
            "historyTruncated": history_total > len(history),
            "adoptions": adoptions,
            "nextStep": _NEXT_DISCOVER,
        }

    # --- 成果引用核对 -----------------------------------------------------

    def bind_artifact_methods(self, actor, methods: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """把成果 methods[] 里引用的共享方法/知识绑定到本条输入的实际采用记录。

        只有既已发布、仍是当前有效版本、又在本条输入被明确采用的方法/知识才能进入
        新成果；不认识的 methodId 保持 06 的「声明的来源/方法」行为（例如外部方法），
        但若同名的共享版本存在而 kind/版本不符，会给出可定位的冲突。
        """
        enriched: list[dict[str, Any]] = []
        input_row = None
        session_id = str(getattr(actor, "session_id", "") or "")
        for method in methods:
            declared_kind = method.get("kind", "other")
            name = str(method.get("methodId", ""))
            with self._storage.transaction(read_only=True) as conn:
                indexes = {
                    candidate: store.knowledge_index(conn, candidate, name)
                    for candidate in models.KNOWLEDGE_KINDS
                }
            known = {kind: index for kind, index in indexes.items() if index is not None}
            if not known:
                # 没有任何同名共享版本：保留 06 的「声明的方法/来源」行为（如外部方法）。
                enriched.append(method)
                continue
            if declared_kind not in known:
                options = "、".join(f"{kind}（{_kind_text(kind)}）" for kind in known)
                raise DomainError(
                    protocol.ERR_INVALID_INPUT,
                    f"成果 methods[] 里的 {name} 是已发布的共享{options}，"
                    f"kind 必须写对应值，不能标成 {declared_kind}",
                )
            index = known[declared_kind]
            if input_row is None:
                input_row = self._require_write_input(actor)
            raw_version = str(method.get("version", ""))
            try:
                version = int(raw_version)
            except ValueError as exc:
                raise DomainError(
                    protocol.ERR_INVALID_INPUT,
                    f"成果 methods[] 引用共享{_kind_text(declared_kind)} {name} 的版本必须是整数",
                ) from exc
            if version < 1:
                raise DomainError(
                    protocol.ERR_INVALID_INPUT,
                    f"成果 methods[] 引用共享{_kind_text(declared_kind)} {name} 的版本必须 >= 1",
                )
            self._assert_current(index, version, declared_kind, name)
            with self._storage.transaction(read_only=True) as conn:
                adoption = store.adoption_for_input(
                    conn, session_id, input_row["inputId"], declared_kind, name, version
                )
            if adoption is None:
                raise DomainError(
                    protocol.ERR_KNOWLEDGE_NOT_ADOPTED,
                    f"成果引用的共享{_kind_text(declared_kind)} {name} 第 {version} 版没有在本条输入采用；"
                    "请先调用 dailyscreen_knowledge adopt（仅列出/加载正文不算采用）",
                )
            enriched.append(
                {
                    **method,
                    "kind": declared_kind,
                    "version": str(version),
                    "adoptionId": adoption["adoptionId"],
                    "contentDigest": adoption["contentDigest"],
                }
            )
        return enriched

    # --- 内部：授权与引用核对 --------------------------------------------

    def _require_write_input(self, actor) -> dict[str, Any]:
        """共享知识/方法的写入只来自已委派输入；人工工作台与普通会话被拒绝。"""
        if getattr(actor, "kind", None) != "agent":
            raise DomainError(
                protocol.ERR_OUT_OF_SCOPE,
                "共享知识/方法由已委派的关联会话写入；工作台只读",
            )
        return self._research.require_linked_input(actor)

    def _resolve_content(
        self,
        input_row: dict[str, Any],
        normalized: dict[str, Any],
        now: datetime,
        session_id: str,
    ) -> dict[str, Any]:
        sources = [
            self._resolve_ref(input_row, session_id, ref, "sources")
            for ref in normalized["sources"]
        ]
        cases = [
            self._resolve_ref(input_row, session_id, ref, "cases")
            for ref in normalized["cases"]
        ]
        if not any(ref["kind"] in ("artifact", "selection") for ref in cases):
            raise models.invalid(
                "cases 至少需要一条实际成果版本或选区；共享方法/知识本身不是验证案例"
            )
        return {"sources": sources, "cases": cases}

    def _resolve_ref(
        self,
        input_row: dict[str, Any],
        session_id: str,
        ref: dict[str, Any],
        role: str,
    ) -> dict[str, Any]:
        reference = input_row["reference"] or {}
        kind = str(ref["kind"])
        if kind == "artifact":
            try:
                detail = self._research.read_artifact(
                    {"artifactId": ref["artifactId"], "version": ref["version"]}
                )
            except DomainError as error:
                raise DomainError(
                    error.code, f"{role} 引用的成果版本读不到：{error.message}"
                ) from error
            self._assert_fixed_artifact(reference, ref, role)
            return {**ref, "label": detail["artifact"]["title"]}
        if kind == "selection":
            try:
                resolution = self._research.resolve_selection(dict(ref))
            except DomainError as error:
                raise DomainError(
                    error.code, f"{role} 引用的成果选区读不到：{error.message}"
                ) from error
            self._assert_fixed_artifact(reference, ref, role)
            return {
                **ref,
                "label": f"{resolution['title']} v{resolution['version']} · {resolution['objectLabel']}",
            }
        if kind == "snapshot":
            try:
                detail = self._research.read_snapshot(
                    {"snapshotId": ref["snapshotId"], "previewLimit": 1}
                )
            except DomainError as error:
                raise DomainError(
                    error.code, f"{role} 引用的固定输入读不到：{error.message}"
                ) from error
            fixed = fixed_snapshot_ids(reference)
            if ref["snapshotId"] not in fixed:
                raise DomainError(
                    protocol.ERR_KNOWLEDGE_NOT_ADOPTED,
                    f"{role} 引用的固定输入 {ref['snapshotId']} 不是本条输入采用的依据；"
                    "请从工作台把该固定输入交给本会话后再沉淀",
                )
            return {**ref, "label": detail["snapshot"]["label"]}
        # knowledge / method：必须是本条输入已明确采用的版本。
        with self._storage.transaction(read_only=True) as conn:
            version = store.knowledge_version_row(
                conn, kind, ref["name"], int(ref["version"])
            )
            adoption = store.adoption_for_input(
                conn, session_id, input_row["inputId"], kind, ref["name"], int(ref["version"])
            )
        if version is None:
            raise DomainError(
                protocol.ERR_KNOWLEDGE_NOT_FOUND,
                f"{role} 引用的共享{_kind_text(kind)} {ref['name']} 第 {ref['version']} 版不存在",
            )
        if adoption is None:
            raise DomainError(
                protocol.ERR_KNOWLEDGE_NOT_ADOPTED,
                f"{role} 引用的共享{_kind_text(kind)} {ref['name']} 第 {ref['version']} 版"
                "没有在本条输入采用",
            )
        return {
            **ref,
            "title": version["title"],
            "label": f"{version['title']} v{version['version']}",
            "digest": version["digest"],
        }

    def _assert_fixed_artifact(
        self, reference: dict[str, Any], ref: dict[str, Any], role: str
    ) -> None:
        artifact = reference.get("artifact") if isinstance(reference, dict) else None
        if not isinstance(artifact, dict):
            raise DomainError(
                protocol.ERR_KNOWLEDGE_NOT_ADOPTED,
                f"{role} 引用了成果，但本条输入不是从成果交付的；请从成果选区交给本会话",
            )
        if (
            artifact.get("artifactId") != ref["artifactId"]
            or artifact.get("version") != ref["version"]
        ):
            raise DomainError(
                protocol.ERR_KNOWLEDGE_NOT_ADOPTED,
                f"{role} 引用的成果 {ref['artifactId']} 第 {ref['version']} 版"
                "不是本条输入固定的成果版本；请重新交付该成果后再沉淀",
            )
        if ref["kind"] == "selection" and (
            artifact.get("objectKind") != ref["objectKind"]
            or artifact.get("objectId") != ref["objectId"]
        ):
            raise DomainError(
                protocol.ERR_KNOWLEDGE_NOT_ADOPTED,
                f"{role} 引用的选区 {ref['objectKind']}:{ref['objectId']} 不是本条输入"
                f"固定的选区（{artifact.get('objectKind') or '未固定类型'}:"
                f"{artifact.get('objectId') or '未固定对象'}）；请重新交付该选区后再沉淀",
            )

    # --- 内部：记录与投影 -------------------------------------------------

    def _version_record(
        self,
        normalized: dict[str, Any],
        *,
        version: int,
        status: str,
        resolved: dict[str, Any],
        actor,
        actor_id: str,
        request_id: str,
        created_at: str,
    ) -> dict[str, Any]:
        content = {
            "kind": normalized["kind"],
            "name": normalized["name"],
            "version": version,
            "title": normalized["title"],
            "description": normalized["description"],
            "body": normalized["body"],
            "scope": normalized["scope"],
            "sources": resolved["sources"],
            "cases": resolved["cases"],
        }
        return {
            **content,
            "status": status,
            "author": {
                "kind": "agent",
                "identity": models.IDENTITY_AI_JUDGMENT,
                "actorId": actor_id,
                "sessionId": getattr(actor, "session_id", None),
                "inputId": getattr(actor, "input_id", None),
                "toolCallId": getattr(actor, "tool_call_id", None),
            },
            "digest": sha256_text(canonical_json(content)),
            "requestId": request_id,
            "createdAt": created_at,
        }

    def _assert_expected(self, index: dict[str, Any], expected: int) -> None:
        # 先判停用：停用是终态，任何修订尝试（包括带着当前版本号）都不能把它复活。
        if index["status"] != models.STATUS_ACTIVE:
            raise DomainError(
                protocol.ERR_STATE_CONFLICT,
                f"共享{_kind_text(index['kind'])} {index['name']} 已停用，不能继续修订",
            )
        if expected == int(index["latestVersion"]):
            return
        raise DomainError(
            protocol.ERR_STATE_CONFLICT,
            f"共享{_kind_text(index['kind'])} {index['name']} 当前是第 "
            f"{index['latestVersion']} 版，而这次提交期望第 {expected} 版；"
            "请先读取最新版本再修订",
        )

    def _assert_current(
        self, index: dict[str, Any], version: int, kind: str, name: str
    ) -> None:
        if index["status"] != models.STATUS_ACTIVE:
            raise DomainError(
                protocol.ERR_STATE_CONFLICT,
                f"共享{_kind_text(kind)} {name} 已停用，不能用于新成果或继续采用",
            )
        if version != int(index["latestVersion"]):
            raise DomainError(
                protocol.ERR_STATE_CONFLICT,
                f"共享{_kind_text(kind)} {name} 已有第 {index['latestVersion']} 版，"
                f"而这次引用的是第 {version} 版；请重新发现并采用当前版本",
            )

    def _result(
        self, conn: sqlite3.Connection, record: dict[str, Any], *, changed: bool
    ) -> dict[str, Any]:
        index = store.knowledge_index(conn, record["kind"], record["name"])
        assert index is not None
        item = self._item(conn, index, record)
        return {**item, "changed": changed, "nextStep": _NEXT_CREATE}

    def _item(
        self, conn: sqlite3.Connection, index: dict[str, Any], version: dict[str, Any]
    ) -> dict[str, Any]:
        return {
            "kind": index["kind"],
            "name": index["name"],
            "title": index["title"],
            "description": index["description"],
            "status": index["status"],
            "currentVersion": int(index["latestVersion"]),
            "versionCount": store.knowledge_version_count(
                conn, index["kind"], index["name"]
            ),
            "scope": version["scope"],
            "sources": version["sources"],
            "cases": version["cases"],
            "author": version["author"],
            "digest": version["digest"],
            "createdAt": index["createdAt"],
            "updatedAt": index["updatedAt"],
            "adoptionCount": store.adoption_count(conn, index["kind"], index["name"]),
            "nextStep": _NEXT_DISCOVER,
        }

    @staticmethod
    def _version(item: dict[str, Any], version: dict[str, Any]) -> dict[str, Any]:
        return {
            "kind": version["kind"],
            "name": version["name"],
            "version": version["version"],
            "status": version["status"],
            "title": version["title"],
            "description": version["description"],
            "scope": version["scope"],
            "sources": version["sources"],
            "cases": version["cases"],
            "author": version["author"],
            "digest": version["digest"],
            "createdAt": version["createdAt"],
            "currentVersion": item["currentVersion"],
            "isCurrent": version["version"] == item["currentVersion"],
        }

    @staticmethod
    def _history_item(version: dict[str, Any]) -> dict[str, Any]:
        return {
            "version": version["version"],
            "status": version["status"],
            "title": version["title"],
            "digest": version["digest"],
            "createdAt": version["createdAt"],
        }

    @staticmethod
    def _adoption_item(adoption: dict[str, Any]) -> dict[str, Any]:
        return {
            "adoptionId": adoption["adoptionId"],
            "kind": adoption["kind"],
            "name": adoption["name"],
            "version": adoption["version"],
            "contentDigest": adoption["contentDigest"],
            "sessionId": adoption["sessionId"],
            "inputId": adoption["inputId"],
            "identity": adoption["identity"],
            "adoptedAt": adoption["adoptedAt"],
            "scope": adoption["scope"],
            "sources": adoption["sources"],
            "cases": adoption["cases"],
        }

    def _adoption_result(
        self,
        conn: sqlite3.Connection,
        adoption: dict[str, Any],
        index: dict[str, Any],
        *,
        already: bool,
    ) -> dict[str, Any]:
        version = store.knowledge_version_row(
            conn, adoption["kind"], adoption["name"], adoption["version"]
        )
        assert version is not None
        item = self._item(conn, index, version)
        return {
            "adoption": {
                **self._adoption_item(adoption),
                "title": version["title"],
                "description": version["description"],
                "body": version["body"],
            },
            "knowledge": item,
            "alreadyAdopted": already,
            "nextStep": _NEXT_ADOPT,
        }

    @staticmethod
    def _record_receipt(
        conn: sqlite3.Connection,
        command: str,
        created_at: str,
        result: dict[str, Any],
        receipt: tuple[str, str, str],
    ) -> None:
        Storage.record_receipt_in(
            conn,
            request_id=receipt[0],
            command_name=command,
            actor_id=receipt[1],
            status="committed",
            created_at=created_at,
            fingerprint=receipt[2],
            result=result,
        )


def _kind_text(kind: str) -> str:
    return "知识" if kind == "knowledge" else "方法"


def _actor_session(actor, input_row: dict[str, Any]) -> str:
    """采用/引用属于真正发起调用的会话；子会话用父输入时也不能记到父会话。"""
    session_id = getattr(actor, "session_id", None)
    return str(session_id or input_row["sessionId"])

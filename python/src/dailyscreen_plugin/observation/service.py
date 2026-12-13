"""观察组与成员关系服务：组管理、观察工作表、证券查找与归类联动动作。

关键规则（Spec Q14、Q17、Q36）：

- 观察关系以证券为身份，与候选处理状态分开保存；
- 「加入 / 保留观察」只增加关系并在同一事务完成本次归类（写入 ``observed``）；
- 「移出观察」在最终仍属于其他组时结果为 ``observed``，移出全部组则为 ``dismissed``；
  已处理的其他状态（暂不关注/已清理）保留原状态；
- 「暂不关注」在仍属于观察组时被 Core 拒绝，引导使用「移出观察」；
- 组与关系的写入核对候选版本和所有受影响组的版本；过期操作用 ``state-conflict``
  提示重新读取，不盲写；
- 观察工作表只由显式命令更新；普通读取保持已保存的组、排序与当前证券。
"""

from __future__ import annotations

import sqlite3
import uuid
from collections.abc import Callable
from datetime import datetime
from typing import Any

from .. import protocol
from ..classification import store as classification_store
from ..classification.models import (
    DISMISSED_STATE,
    HISTORY_LEFT_GROUPS,
    HISTORY_OBSERVED,
    OBSERVED_STATE,
    UNPROCESSED_STATES,
)
from ..domain import DomainError, scoped_security_ids
from ..securities import SecurityCatalog
from ..storage import Storage
from ..timekit import utc_stamp
from . import store
from .performance import add_quotes
from .models import (
    GROUP_PAGE,
    MAX_SEARCH_ROWS,
    STOCK_PAGE,
    normalize_group_ids,
    normalize_group_revisions,
    normalize_id,
    normalize_name,
    normalize_optional_revision,
    normalize_query,
    normalize_revision,
    normalize_sort,
    normalize_star,
    normalize_star_reason,
    page_bounds,
    stale,
)

COMMAND_GROUP_CREATE = "observation.group.create"
COMMAND_GROUP_RENAME = "observation.group.rename"
COMMAND_GROUP_DELETE = "observation.group.delete"
COMMAND_MEMBERSHIP_SAVE = "observation.membership.save"
COMMAND_OBSERVE = "observation.observe"
COMMAND_LEAVE = "observation.leave"
COMMAND_UPDATE = "observation.update"
COMMAND_FOCUS = "observation.focus"
COMMAND_STAR_SET = "observation.star.set"

ALL_GROUPS = "all"

#: 单股决定成功后推进候选工作队列；由 Core 注入，读取路径不会调用。
DecisionAdvancer = Callable[..., dict[str, Any] | None]


def public_view_position(result: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in result.items() if key not in ("groups", "stocks", "total")}


def _group_filter(raw: object) -> str | None:
    if raw is None:
        return None
    text = str(raw).strip()
    return None if text in ("", ALL_GROUPS) else text


class ObservationService:
    def __init__(
        self,
        storage: Storage,
        catalog: SecurityCatalog,
        *,
        clock,
        on_decision: DecisionAdvancer | None = None,
    ) -> None:
        self._storage = storage
        self._catalog = catalog
        self._clock = clock
        self._on_decision = on_decision

    # --- 读取 ---

    def read_groups(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        offset, limit = page_bounds(payload, GROUP_PAGE)
        with self._storage.transaction(read_only=True) as conn:
            groups = store.groups(conn)
        return {
            "groups": groups[offset : offset + limit],
            "total": len(groups),
            "nextStep": "新建一个观察组，或在候选归类里把股票加入观察。" if not groups else "选择一个观察组查看成员。",
        }

    def read_memberships(self, payload: dict[str, Any]) -> dict[str, Any]:
        security_id = normalize_id(payload.get("securityId"), "securityId")
        with self._storage.transaction(read_only=True) as conn:
            candidate = classification_store.candidate_by_security(conn, security_id)
            if candidate is None:
                raise DomainError(protocol.ERR_NOT_FOUND, f"证券尚未导入：{security_id}")
            groups = store.groups_for_security(conn, security_id)
        code = security_id.partition(".")[0]
        return {
            "securityId": security_id,
            "code": code,
            "name": self._catalog.names_for([security_id]).get(security_id, ""),
            "candidateId": candidate["candidateId"],
            "state": candidate["state"],
            "viewedAt": candidate["viewedAt"],
            "revision": candidate["revision"],
            "groups": groups,
        }

    def read_view(
        self, payload: dict[str, Any] | None = None, *, viewer: str | None = None
    ) -> dict[str, Any]:
        offset, limit = page_bounds(payload, STOCK_PAGE)
        allowed = scoped_security_ids(payload or {})
        with self._storage.transaction(read_only=True) as conn:
            if allowed is not None:
                group = (payload or {}).get("groupId")
                state = {
                    "groupId": None if group is None else normalize_id(group, "groupId"),
                    "sort": "joined", "currentSecurityId": None,
                }
                return self._view(conn, state, offset, limit, allowed=allowed)
            state = self._view_state(conn, viewer)
            around = (payload or {}).get("around")
            return self._view(
                conn, state, offset, limit,
                around=normalize_id(around, "around") if around is not None else None,
                stable_order=(payload or {}).get("stableOrder") is True,
            )

    def _view_state(
        self, conn, viewer: str | None, *, persist: bool = False, stamp: str = ""
    ) -> dict[str, Any]:
        """读取宿主自己的观察位置；首次使用从旧库单行复制一份。

        旧单行没有宿主键，作为各端第一次打开的初始位置；之后各端只写自己的
        行，另一端改筛选/定位不会覆盖这里。
        """
        state = store.view_state(conn, viewer)
        if state is None and viewer is not None:
            state = store.view_state(conn) or {
                "groupId": None,
                "sort": "joined",
                "currentSecurityId": None,
                "navigationRevision": 0,
            }
            if persist:
                store.save_view_state(conn, state, stamp, viewer)
        return state

    def search(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        query = normalize_query((payload or {}).get("query"))
        limit = (payload or {}).get("limit", MAX_SEARCH_ROWS)
        allowed = scoped_security_ids(payload or {})
        if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1 or limit > MAX_SEARCH_ROWS:
            raise DomainError(
                protocol.ERR_INVALID_INPUT,
                f"limit 必须在 1..{MAX_SEARCH_ROWS} 之间",
            )
        with self._storage.transaction(read_only=True) as conn:
            candidates = classification_store.candidates(conn)
            if allowed is not None:
                candidates = [row for row in candidates if row["securityId"] in allowed]
            names = self._catalog.names_for([row["securityId"] for row in candidates])
            memberships = store.membership_map(conn)
            term = query.casefold()
            matches = []
            for candidate in candidates:
                code, _ = _split_id(candidate["securityId"])
                name = names.get(candidate["securityId"], "")
                if term not in code.casefold() and term not in name.casefold():
                    continue
                matches.append((candidate, code, name))
            matches.sort(
                key=lambda entry: (
                    0 if entry[1].casefold() == term or entry[0]["securityId"].casefold() == term else
                    1 if entry[1].casefold().startswith(term) else
                    2 if entry[2].casefold().startswith(term) else 3,
                    entry[1],
                    entry[0]["securityId"],
                )
            )
            items = [
                {
                    "candidateId": candidate["candidateId"],
                    "securityId": candidate["securityId"],
                    "code": code,
                    "exchange": _split_id(candidate["securityId"])[1],
                    "name": name,
                    "state": candidate["state"],
                    "revision": candidate["revision"],
                    "viewedAt": candidate["viewedAt"],
                    "observed": bool(memberships.get(candidate["securityId"])),
                    "groupIds": memberships.get(candidate["securityId"], []),
                }
                for candidate, code, name in matches[:limit]
            ]
        return {"query": query, "items": items, "total": len(matches)}

    # --- 观察工作表 ---

    def update_view(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
        *,
        viewer: str | None = None,
    ) -> dict[str, Any]:
        expected = normalize_optional_revision(payload.get("expectedRevision"))
        with self._storage.transaction() as conn:
            state = self._view_state(conn, viewer, persist=True, stamp=utc_stamp(now))
            if expected is not None and expected != state["navigationRevision"]:
                raise stale("观察浏览位置已变化，请重新读取后再操作")
            if "groupId" in payload:
                group_id = _group_filter(payload.get("groupId"))
                if group_id is not None and store.group(conn, group_id) is None:
                    raise DomainError(protocol.ERR_NOT_FOUND, f"观察组不存在：{group_id}")
                state["groupId"] = group_id
            if "sort" in payload:
                state["sort"] = normalize_sort(payload.get("sort"))
            if "currentSecurityId" in payload:
                raw = payload.get("currentSecurityId")
                if raw is None or raw == "":
                    state["currentSecurityId"] = None
                else:
                    security_id = normalize_id(raw, "currentSecurityId")
                    if not self._visible(conn, state, security_id):
                        state["currentSecurityId"] = None
                    else:
                        state["currentSecurityId"] = security_id
            current = state["currentSecurityId"]
            if current is not None:
                memberships = store.membership_ids(conn, current)
                if not memberships or (
                    "groupId" in payload and state["groupId"] is not None and state["groupId"] not in memberships
                ):
                    state["currentSecurityId"] = None
            state["navigationRevision"] += 1
            store.save_view_state(conn, state, utc_stamp(now), viewer)
            result = self._position(state)
            result["nextStep"] = "已保存观察位置。"
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_UPDATE, result, now)
            return result

    def focus(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
        *,
        viewer: str | None = None,
    ) -> dict[str, Any]:
        security_id = normalize_id(payload.get("securityId"), "securityId")
        with self._storage.transaction() as conn:
            if not store.membership_ids(conn, security_id):
                raise DomainError(protocol.ERR_NOT_FOUND, f"股票不在观察组中：{security_id}")
            state = self._view_state(conn, viewer, persist=True, stamp=utc_stamp(now))
            state["currentSecurityId"] = security_id
            state["navigationRevision"] += 1
            store.save_view_state(conn, state, utc_stamp(now), viewer)
            result = self._position(state)
            result["focusedSecurityId"] = security_id
            result["nextStep"] = "已定位观察证券。"
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_FOCUS, result, now)
            return result

    # --- 组管理 ---

    def create_group(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        name = normalize_name(payload.get("name"))
        with self._storage.transaction() as conn:
            if store.group_by_name(conn, name) is not None:
                raise DomainError(protocol.ERR_INVALID_INPUT, f"已存在同名观察组：{name}")
            group = store.create_group(
                conn,
                group_id=f"group-{uuid.uuid4().hex[:12]}",
                name=name,
                created_at=utc_stamp(now),
            )
            result = {"requestId": request_id, "group": group, "nextStep": f"已创建观察组「{name}」。"}
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_GROUP_CREATE, result, now)
            return result

    def rename_group(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        group_id = normalize_id(payload.get("groupId"), "groupId")
        expected = normalize_revision(payload.get("expectedRevision"))
        name = normalize_name(payload.get("name"))
        with self._storage.transaction() as conn:
            group = store.group(conn, group_id)
            if group is None:
                raise DomainError(protocol.ERR_NOT_FOUND, f"观察组不存在：{group_id}")
            if group["revision"] != expected:
                raise stale("观察组已变化，请重新读取后再改名")
            existing = store.group_by_name(conn, name)
            if existing is not None and existing["groupId"] != group_id:
                raise DomainError(protocol.ERR_INVALID_INPUT, f"已存在同名观察组：{name}")
            store.rename_group(conn, group_id, name, utc_stamp(now))
            updated = store.group(conn, group_id)
            result = {
                "requestId": request_id,
                "group": updated,
                "nextStep": f"已把观察组改名为「{name}」。",
            }
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_GROUP_RENAME, result, now)
            return result

    def delete_group(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
        *,
        viewer: str | None = None,
    ) -> dict[str, Any]:
        group_id = normalize_id(payload.get("groupId"), "groupId")
        expected = normalize_revision(payload.get("expectedRevision"))
        stamp = utc_stamp(now)
        with self._storage.transaction() as conn:
            group = store.group(conn, group_id)
            if group is None:
                raise DomainError(protocol.ERR_NOT_FOUND, f"观察组不存在：{group_id}")
            if group["revision"] != expected:
                raise stale("观察组已变化，请重新读取后再删除")
            affected = store.delete_group(
                conn,
                group_id,
                removed_at=stamp,
                actor_id=actor_id,
                request_id=request_id,
            )
            # 当前组被删时回到汇总视图；当前股票若已不在任何组，详情自然为空。
            state = self._view_state(conn, viewer, persist=True, stamp=stamp)
            changed = False
            if state["groupId"] == group_id:
                state["groupId"] = None
                changed = True
            if state["currentSecurityId"] is not None and not store.membership_ids(
                conn, state["currentSecurityId"]
            ):
                state["currentSecurityId"] = None
                changed = True
            if changed:
                state["navigationRevision"] += 1
                store.save_view_state(conn, state, stamp, viewer)
            result = {
                "requestId": request_id,
                "deleted": group_id,
                "affectedSecurityIds": affected,
                "nextStep": (
                    "已删除观察组；股票在其他组的归属、来源、处理记录与笔记都保留。"
                ),
            }
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_GROUP_DELETE, result, now)
            return result

    # --- 成员关系 ---

    def save_membership(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        security_id = normalize_id(payload.get("securityId"), "securityId")
        group_ids = normalize_group_ids(payload.get("groupIds"))
        with self._storage.transaction() as conn:
            candidate = classification_store.candidate_by_security(conn, security_id)
            if candidate is None:
                raise DomainError(
                    protocol.ERR_NOT_FOUND,
                    f"股票未经导入与识别，不能加入观察组：{security_id}",
                )
            current = store.membership_ids(conn, security_id)
            if not current and candidate["state"] in UNPROCESSED_STATES:
                raise DomainError(
                    protocol.ERR_INVALID_INPUT,
                    "股票尚未完成归类，请先在候选归类中处理；观察组不能绕过导入与归类。",
                )
            revisions = normalize_group_revisions(
                payload.get("expectedGroups"), [*current, *group_ids]
            )
            self._check_groups(conn, [*current, *group_ids], revisions)
            added, removed = store.set_memberships(
                conn, security_id, group_ids, utc_stamp(now),
                actor_id=actor_id, request_id=request_id,
            )
            kept = store.memberships(conn, security_id)
            # Q17：观察页调整归属不完成待归类任务；只有「已观察」移出最后一个组时
            # 才改为暂不关注，其他状态保留。
            state = candidate["state"]
            if state == OBSERVED_STATE and not kept:
                classification_store.update_candidate(
                    conn, candidate["candidateId"], state=DISMISSED_STATE,
                    last_action_at=utc_stamp(now), last_action=HISTORY_LEFT_GROUPS,
                )
                classification_store.record_history(
                    conn, candidate["candidateId"], action=HISTORY_LEFT_GROUPS,
                    from_state=state, to_state=DISMISSED_STATE, acted_at=utc_stamp(now),
                    actor_id=actor_id, request_id=request_id,
                )
                state = DISMISSED_STATE
            updated = classification_store.candidate(conn, candidate["candidateId"])
            result = {
                "requestId": request_id,
                "securityId": security_id,
                "candidateId": candidate["candidateId"],
                "state": state,
                "revision": None if updated is None else updated["revision"],
                "groupIds": [entry["groupId"] for entry in kept],
                "groups": store.groups_for_security(conn, security_id),
                "addedGroupIds": added,
                "removedGroupIds": removed,
                "nextStep": (
                    "观察关系已保存；候选归类状态保持不变。"
                    if state == candidate["state"]
                    else "观察关系已保存；已观察的证券离开全部观察组，归类状态改为暂不关注。"
                ),
            }
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_MEMBERSHIP_SAVE, result, now)
            return result

    def observe(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
        *,
        viewer: str | None = None,
        advance: bool = True,
    ) -> dict[str, Any]:
        return self._complete_candidate(
            request_id, actor_id, fingerprint, payload, now,
            command=COMMAND_OBSERVE, mode="observe", viewer=viewer, advance=advance,
        )

    def leave(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
        *,
        viewer: str | None = None,
        advance: bool = True,
    ) -> dict[str, Any]:
        return self._complete_candidate(
            request_id, actor_id, fingerprint, payload, now,
            command=COMMAND_LEAVE, mode="leave", viewer=viewer, advance=advance,
        )

    # --- 组内星标 ---

    def set_star(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        """在已存在的观察关系上设置星标与理由（ADR 0005）。

        同一事务内核验当前关系与原先读到的组版本、保存星标与理由、推进组版本并写
        含前后值的回执。取消星标时理由一并无意义，按清除处理。
        """
        group_id = normalize_id(payload.get("groupId"), "groupId")
        security_id = normalize_id(payload.get("securityId"), "securityId")
        starred = normalize_star(payload.get("starred"))
        reason = None if not starred else normalize_star_reason(payload.get("reason"))
        expected = normalize_revision(payload.get("expectedRevision"))
        stamp = utc_stamp(now)
        with self._storage.transaction() as conn:
            group = store.group(conn, group_id)
            if group is None:
                raise DomainError(protocol.ERR_NOT_FOUND, f"观察组不存在：{group_id}")
            if group["revision"] != expected:
                raise stale(
                    f"观察组「{group['name']}」已变化，请重新读取后再设置星标"
                )
            before, changed = _write_star(
                conn,
                security_id=security_id,
                group_id=group_id,
                starred=starred,
                reason=reason,
                actor_id=actor_id,
                request_id=request_id,
                acted_at=stamp,
            )
            if before is None:
                raise DomainError(
                    protocol.ERR_NOT_FOUND,
                    f"股票不在观察组「{group['name']}」中：{security_id}；先加入观察再设置星标",
                )
            updated = store.group(conn, group_id)
            result = {
                "requestId": request_id,
                "groupId": group_id,
                "securityId": security_id,
                "starred": starred,
                "reason": reason,
                "before": before,
                "changed": changed,
                "group": updated,
                "nextStep": (
                    "星标与理由没有变化。" if not changed
                    else f"已{'加星' if starred else '取消星标'}：" + f"「{group['name']}」{security_id}。"
                ),
            }
            self._record(conn, request_id, actor_id, fingerprint, COMMAND_STAR_SET, result, now)
            return result

    # --- 内部 ---

    def _complete_candidate(
        self,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        payload: dict[str, Any],
        now: datetime,
        *,
        command: str,
        mode: str,
        viewer: str | None = None,
        advance: bool = True,
    ) -> dict[str, Any]:
        candidate_id = normalize_id(payload.get("candidateId"), "candidateId")
        expected = normalize_revision(payload.get("expectedRevision"))
        group_ids = (
            normalize_group_ids(payload.get("groupIds"), allow_empty=False)
            if mode in ("observe", "leave")
            else []
        )
        star_group_ids = (
            normalize_group_ids(payload.get("starGroupIds"))
            if mode == "observe"
            else []
        )
        star_reason = normalize_star_reason(payload.get("starReason")) if mode == "observe" else None
        if star_group_ids:
            unknown = [group_id for group_id in star_group_ids if group_id not in group_ids]
            if unknown:
                raise DomainError(
                    protocol.ERR_INVALID_INPUT,
                    "starGroupIds 只能包含本次加入 / 保留的观察组",
                )
        stamp = utc_stamp(now)
        with self._storage.transaction() as conn:
            candidate = classification_store.candidate(conn, candidate_id)
            if candidate is None:
                raise DomainError(protocol.ERR_NOT_FOUND, f"候选项不存在：{candidate_id}")
            if candidate["revision"] != expected:
                raise stale("候选状态已变化，请重新读取后再操作")
            current = store.membership_ids(conn, candidate["securityId"])
            if mode == "observe":
                if candidate["state"] not in UNPROCESSED_STATES:
                    raise stale("当前状态不允许加入观察；已归类项请先重新归类")
                if not group_ids:
                    raise DomainError(protocol.ERR_INVALID_INPUT, "请至少选择一个观察组")
            else:
                if not group_ids:
                    raise DomainError(protocol.ERR_INVALID_INPUT, "请至少选择一个要移出的观察组")
                unknown = [group_id for group_id in group_ids if group_id not in current]
                if unknown:
                    raise DomainError(protocol.ERR_INVALID_INPUT, f"股票不属于观察组：{unknown[0]}")

            revisions = normalize_group_revisions(
                payload.get("expectedGroups"), [*current, *group_ids]
            )
            self._check_groups(conn, [*current, *group_ids], revisions)

            star_changes: list[dict[str, Any]] = []
            if mode == "observe":
                store.add_memberships(
                    conn, candidate["securityId"], group_ids, stamp,
                    actor_id=actor_id, request_id=request_id,
                )
                # 「加入时选择加星」与星标命令走同一关系与前后值记录；已有关系的
                # 星标变化同样推进组版本，迟到请求按原版本被识别。
                for star_group_id in star_group_ids:
                    before, changed = _write_star(
                        conn,
                        security_id=candidate["securityId"],
                        group_id=star_group_id,
                        starred=True,
                        reason=star_reason,
                        actor_id=actor_id,
                        request_id=request_id,
                        acted_at=stamp,
                    )
                    if before is None:
                        continue
                    if changed:
                        star_changes.append(
                            {
                                "groupId": star_group_id,
                                "starred": True,
                                "reason": star_reason,
                                "before": before,
                            }
                        )
                target = OBSERVED_STATE
                action = HISTORY_OBSERVED
                next_step = (
                    "已加入或保留观察并加星，完成本次归类。"
                    if star_changes
                    else "已加入或保留观察，并完成本次归类。"
                )
            else:
                store.remove_memberships(
                    conn, candidate["securityId"], group_ids, stamp,
                    actor_id=actor_id, request_id=request_id,
                )
                if candidate["state"] in (*UNPROCESSED_STATES, OBSERVED_STATE):
                    # Q14/Q17：以保存后的最终归属判断；仍有其他组 → 已观察，
                    # 移出最后一个组 → 暂不关注。
                    remaining = store.membership_ids(conn, candidate["securityId"])
                    target = OBSERVED_STATE if remaining else DISMISSED_STATE
                    action = HISTORY_OBSERVED if remaining else HISTORY_LEFT_GROUPS
                    next_step = (
                        "已移出所选观察组；仍属于其他组，本次归类为已观察。"
                        if remaining
                        else "已移出全部观察组，本次归类为暂不关注。"
                    )
                else:
                    target = candidate["state"]
                    action = HISTORY_LEFT_GROUPS
                    next_step = "已移出所选观察组；原归类状态保留。"

            classification_store.update_candidate(
                conn,
                candidate_id,
                state=target,
                last_action_at=stamp,
                last_action=action,
            )
            classification_store.record_history(
                conn,
                candidate_id,
                action=action,
                from_state=candidate["state"],
                to_state=target,
                acted_at=stamp,
                actor_id=actor_id,
                request_id=request_id,
            )
            updated = classification_store.candidate(conn, candidate_id)
            group_list = store.groups_for_security(conn, candidate["securityId"])
            result = {
                "requestId": request_id,
                "candidateId": candidate_id,
                "securityId": candidate["securityId"],
                "state": target,
                "revision": None if updated is None else updated["revision"],
                "groupIds": [entry["groupId"] for entry in group_list],
                "groups": group_list,
                "stars": star_changes,
                "nextStep": next_step,
            }
            # 当前股票的单股归类决定成功后自动前进（Q4/Q35）；同一事务提交。
            decision = None
            if self._on_decision is not None and advance and target != candidate["state"]:
                decision = self._on_decision(conn, candidate_id, now=now, viewer=viewer)
            if decision is not None:
                result["advance"] = decision.get("advance")
                result["queue"] = decision.get("queue")
            self._record(conn, request_id, actor_id, fingerprint, command, result, now)
            return result

    @staticmethod
    def _check_groups(
        conn: sqlite3.Connection, group_ids: list[str], revisions: dict[str, int]
    ) -> None:
        groups = store.group_map(conn)
        for group_id in dict.fromkeys(group_ids):
            group = groups.get(group_id)
            if group is None:
                raise DomainError(protocol.ERR_NOT_FOUND, f"观察组不存在：{group_id}")
            if revisions.get(group_id) != group["revision"]:
                raise stale(
                    f"观察组「{group['name']}」已变化，请重新读取后再保存"
                )

    def _visible(self, conn: sqlite3.Connection, state: dict[str, Any], security_id: str) -> bool:
        memberships = store.membership_ids(conn, security_id)
        if not memberships:
            return False
        return state["groupId"] is None or state["groupId"] in memberships

    @staticmethod
    def _position(state: dict[str, Any]) -> dict[str, Any]:
        return {
            "state": {key: state[key] for key in ("groupId", "sort", "currentSecurityId")},
            "navigationRevision": state["navigationRevision"],
        }

    def _view(
        self, conn: sqlite3.Connection, state: dict[str, Any], offset: int, limit: int,
        *, allowed: set[str] | None = None, around: str | None = None, stable_order: bool = False,
    ) -> dict[str, Any]:
        if state["groupId"] is not None and store.group(conn, state["groupId"]) is None:
            if allowed is not None:
                raise DomainError(protocol.ERR_NOT_FOUND, "观察组不存在")
            state["groupId"] = None
        stocks = store.observed_stocks(conn, state["groupId"])
        if allowed is not None:
            stocks = [row for row in stocks if row["securityId"] in allowed]
        names = self._catalog.names_for([row["securityId"] for row in stocks])
        for row in stocks:
            code, exchange = _split_id(row["securityId"])
            row["code"] = code
            row["exchange"] = exchange
            row["name"] = names.get(row["securityId"], "")
        add_quotes(conn, stocks, self._clock())
        ordered = _sorted(stocks, "code" if stable_order else state["sort"])
        if around is not None:
            index = next((index for index, row in enumerate(ordered) if row["securityId"] == around), None)
            if index is not None:
                offset = index // limit * limit
        page = ordered[offset : offset + limit]
        for row in page:
            row.pop("joinOrder", None)
        groups = store.groups(conn)
        if allowed is not None:
            return {
                "groups": groups[:GROUP_PAGE], "groupTotal": len(groups),
                "stocks": page, "total": len(stocks), "filteredTotal": len(stocks),
                "offset": offset, "limit": limit, "groupId": state["groupId"],
            }
        current = state["currentSecurityId"]
        if current is not None and not store.membership_ids(conn, current):
            state["currentSecurityId"] = None
        return {
            **self._position(state),
            "groups": groups[:GROUP_PAGE],
            "groupTotal": len(groups),
            "stocks": page,
            "total": len(store.observed_ids(conn)),
            "filteredTotal": len(stocks),
            "offset": offset,
            "limit": limit,
            "inFilter": current is not None and self._visible(conn, state, current),
            "nextStep": _next_step(groups, stocks),
        }

    def _record(
        self,
        conn: sqlite3.Connection,
        request_id: str,
        actor_id: str,
        fingerprint: str,
        command: str,
        result: dict[str, Any],
        now: datetime,
    ) -> None:
        Storage.record_receipt_in(
            conn,
            request_id=request_id,
            command_name=command,
            actor_id=actor_id,
            status="committed",
            created_at=utc_stamp(now),
            fingerprint=fingerprint,
            result=result,
        )


def _write_star(
    conn: sqlite3.Connection,
    *,
    security_id: str,
    group_id: str,
    starred: bool,
    reason: str | None,
    actor_id: str,
    request_id: str,
    acted_at: str,
) -> tuple[dict[str, Any] | None, bool]:
    """在已存在的观察关系上写星标；有变化时推进组版本并记录前后值。

    `set_star` 与「加入观察时顺带加星」共用这一段，避免两处各写一份变更判定。
    关系不存在时返回 (None, False)，由调用方决定是报错还是跳过。
    """
    before = store.set_star(
        conn,
        security_id,
        group_id,
        starred=starred,
        reason=reason,
        changed_at=acted_at,
    )
    if before is None:
        return None, False
    changed = before["starred"] != starred or (before["reason"] or "") != (reason or "")
    if not changed:
        return before, False
    store.bump_group(conn, group_id, acted_at)
    store.record_star_event(
        conn,
        group_id=group_id,
        security_id=security_id,
        starred=starred,
        reason=reason,
        before_starred=before["starred"],
        before_reason=before["reason"],
        acted_at=acted_at,
        actor_id=actor_id,
        request_id=request_id,
    )
    return before, True


def _split_id(security_id: str) -> tuple[str, str]:
    code, _, exchange = security_id.partition(".")
    return code, exchange


def _sorted(stocks: list[dict[str, Any]], sort: str) -> list[dict[str, Any]]:
    column = sort.removesuffix("_desc")
    if column in ("close", "changePct", "performance"):
        def order(row):
            value = row["performance"]["changePct"] if column == "performance" else row[column]
            return (value is None, (value or 0) * (-1 if sort.endswith("_desc") else 1), row["securityId"])
        return sorted(stocks, key=order)
    if sort in ("joined", "joined_asc"):
        return sorted(
            stocks,
            key=lambda row: (row["joinedAt"], row["joinOrder"], row["securityId"]),
            reverse=sort == "joined",
        )
    if sort in ("name", "name_desc"):
        return sorted(
            stocks,
            key=lambda row: (row["name"].casefold(), row["securityId"]),
            reverse=sort == "name_desc",
        )
    return sorted(
        stocks,
        key=lambda row: (row["code"], row["securityId"]),
        reverse=sort == "code_desc",
    )


def _next_step(groups: list[dict[str, Any]], stocks: list[dict[str, Any]]) -> str:
    if not groups:
        return "还没有观察组；先新建一个组，再在候选归类里加入观察。"
    if not stocks:
        return "还没有观察股票；在候选归类里加入观察后就会出现在这里。"
    return f"共 {len(stocks)} 只观察股票；选择一只查看来源、处理记录与笔记。"

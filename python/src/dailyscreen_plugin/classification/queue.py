"""候选工作队列的纯规则：成员、位置、查看标记、队尾动作与轮次快照。

工作队列是**固定名单**：生成时确定成员与顺序，归类期间只更新业务状态和查看标记，
不因状态变化增删成员或重排（Spec Q7）。因此导航只是「沿名单移动一位」，不再记录
访问路径；上一轮快照是同一形状的另一份名单。

这里不碰数据库，也不认识证券：成员是否还在由调用方用 `exists` 判断，状态由调用方
用 `state_of` 读取，所以规则只有一份实现。
"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping, Sequence
from typing import Any

from .models import UNPROCESSED_STATES

StateOf = Callable[[str], str | None]
Exists = Callable[[str], bool]

#: 一轮队列的持久化形状：成员、当前位置、已查看集合、开局剩余数与队尾提示。
Round = dict[str, Any]


def new_round(members: Iterable[str], *, started_remaining: int | None = None) -> Round:
    return {
        "members": list(members),
        "cursor": -1,
        "viewed": [],
        "startedRemaining": started_remaining,
        "continue": False,
    }


def normalize_round(raw: object, *, exists: Exists) -> Round | None:
    """读回时修补一轮队列：丢掉已不存在的成员，游标落到相同或最接近的有效位置。"""
    if not isinstance(raw, dict):
        return None
    members = raw.get("members")
    if not isinstance(members, list) or any(not isinstance(item, str) for item in members):
        return None
    valid = [item for item in members if exists(item)]
    cursor = raw.get("cursor")
    cursor = -1 if not isinstance(cursor, int) else cursor
    if not valid:
        position = -1
    elif 0 <= cursor < len(members) and members[cursor] in valid:
        position = valid.index(members[cursor])
    else:
        # 原位置已失效：落到最接近的前一项，否则第一项。
        earlier = [index for index, item in enumerate(members) if item in valid and index < cursor]
        position = valid.index(members[earlier[-1]]) if earlier else 0
    viewed = raw.get("viewed")
    viewed_list = [item for item in viewed if isinstance(item, str) and item in valid] if isinstance(viewed, list) else []
    started = raw.get("startedRemaining")
    return {
        "members": valid,
        "cursor": position,
        "viewed": viewed_list,
        "startedRemaining": started if isinstance(started, int) and started >= 0 else None,
        "continue": raw.get("continue") is True,
    }


def current_id(round_: Round | None) -> str | None:
    if not isinstance(round_, dict):
        return None
    cursor = round_.get("cursor")
    members = round_.get("members")
    if not isinstance(cursor, int) or not isinstance(members, list):
        return None
    if 0 <= cursor < len(members):
        return members[cursor]
    return None


def position(round_: Round | None) -> int | None:
    """1 起的当前位置；没有当前位置时为 None。"""
    return None if current_id(round_) is None else int(round_["cursor"]) + 1


def viewed_set(round_: Round | None) -> set[str]:
    if not isinstance(round_, dict):
        return set()
    viewed = round_.get("viewed")
    return {item for item in viewed if isinstance(item, str)} if isinstance(viewed, list) else set()


def mark_viewed(round_: Round, candidate_id: str) -> None:
    viewed = viewed_set(round_)
    if candidate_id not in viewed:
        round_["viewed"] = [*round_.get("viewed", []), candidate_id]


def open_at(round_: Round, index: int) -> None:
    """把游标落到名单中的某一项（调用方保证 index 有效）。"""
    round_["cursor"] = index


def move(round_: Round, direction: str) -> bool:
    """沿固定名单前后移动一位；到边界就停住，不跳过、不回绕、不换轮。"""
    members = round_.get("members")
    if not isinstance(members, list) or not members:
        return False
    cursor = round_.get("cursor")
    cursor = -1 if not isinstance(cursor, int) else cursor
    target = cursor + (1 if direction == "next" else -1)
    if cursor < 0:
        target = 0
    if target < 0 or target >= len(members):
        return False
    round_["cursor"] = target
    return True


def remaining(round_: Round | None, state_of: StateOf) -> int:
    if not isinstance(round_, dict):
        return 0
    return sum(1 for member in round_.get("members", []) if state_of(member) in UNPROCESSED_STATES)


def remaining_members(round_: Round, state_of: StateOf) -> list[str]:
    """本轮仍待归类的成员，保留原相对顺序（Q8 的下一轮名单）。"""
    return [member for member in round_.get("members", []) if state_of(member) in UNPROCESSED_STATES]


def append_candidates(members: Sequence[str], candidates: Iterable[str], state_of: StateOf) -> list[str]:
    """把本次回看期间重新归类、仍待归类的证券追加到当前轮末尾（Q29）。

    按证券去重、保留原成员顺序，只追加当前不在名单里且仍属待归类的证券。
    """
    existing = set(members)
    appended = list(members)
    for candidate_id in candidates:
        if candidate_id in existing:
            continue
        if state_of(candidate_id) not in UNPROCESSED_STATES:
            continue
        existing.add(candidate_id)
        appended.append(candidate_id)
    return appended


def tail(
    round_: Round | None,
    state_of: StateOf,
    *,
    phase: str,
) -> dict[str, Any] | None:
    """队尾状态：是否显示「下一轮」「继续处理」或「归类完成」（Q25/Q26）。

    只在当前轮、且停在末只时给出；回看上一轮期间不触发自动换轮。
    """
    if phase != "current" or not isinstance(round_, dict):
        return None
    members = round_.get("members")
    cursor = round_.get("cursor")
    if not isinstance(members, list) or not members or not isinstance(cursor, int):
        return None
    if cursor != len(members) - 1:
        return None
    left = remaining(round_, state_of)
    if left == 0:
        return {"kind": "done", "remaining": 0}
    current = current_id(round_)
    if current is not None and state_of(current) in UNPROCESSED_STATES:
        if round_.get("continue") is True:
            return {"kind": "continue", "remaining": left}
        return None
    return {"kind": "next-round", "remaining": left}


def ratio(part: int, total: int) -> float:
    return 0.0 if total <= 0 else round(part / total, 4)


def counts(
    round_: Round,
    stats: Mapping[str, Mapping[str, Any]],
    *,
    phase: str,
) -> dict[str, Any]:
    """一轮队列的计数：五项状态、待归类/已归类、查看拆分与完成进度（Q10/Q13）。"""
    totals: dict[str, Any] = {
        "total": 0,
        "pending": 0,
        "later": 0,
        "observed": 0,
        "dismissed": 0,
        "cleared": 0,
        "viewed": 0,
        "pendingUnviewed": 0,
        "pendingViewed": 0,
    }
    viewed = viewed_set(round_)
    for member in round_.get("members", []):
        row = stats.get(member)
        if row is None:
            continue
        state = str(row["state"])
        totals["total"] += 1
        if state in totals:
            totals[state] += 1
        is_viewed = member in viewed
        if is_viewed:
            totals["viewed"] += 1
        if state == "pending":
            totals["pendingViewed" if is_viewed else "pendingUnviewed"] += 1
    totals["unprocessed"] = totals["pending"] + totals["later"]
    totals["processed"] = totals["observed"] + totals["dismissed"] + totals["cleared"]
    totals["progress"] = ratio(totals["processed"], totals["total"])
    totals["phase"] = phase
    return totals

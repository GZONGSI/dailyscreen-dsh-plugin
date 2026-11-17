"""归类浏览路径的纯规则：步骤、游标与前进分支（提取自 Lite `classification/path.py`）。

路径是**本轮实际访问顺序**的记录：每一步是一个候选项标识，或结束卡（``END_STEP``）；
同一候选可以多次出现（再次打开就是新的一步）。这里不碰数据库，也不认识证券：
「候选是否还在」由调用方用 `exists` 判断，因此规则只有一份实现。

约定：

- 游标总指向当前步骤；路径为空时游标为 -1。
- 手动打开候选（列表点选、跨工作区跳转）：从当前游标截断前进分支，再把目标作为
  新的一步追加。历史中途跳转会替换掉原前进分支。
- 结束卡是历史里的一步：前进与回看都停在它上面，两个方向都不跨过它。因此
  「A→B→结束卡→D」从 B 按「下一个」到结束卡、再按一次才到 D；从 D 按「上一个」
  回到结束卡。结束卡之后的内容是一次跳转留下的前进历史，同样逐步访问。
- 到路径末端才由外层按当前筛选寻找尚未查看的候选；找不到就追加结束卡。
"""

from __future__ import annotations

from collections.abc import Callable

#: 结束卡的步骤标识。它出现在持久化的路径里，不能与证券身份混淆。
END_STEP = "__end__"

CandidateExists = Callable[[str], bool]


def candidate_steps(steps: tuple[str, ...]) -> tuple[str, ...]:
    """路径里出现过的候选项标识（去重、保持顺序）；结束卡不算候选。"""
    seen: dict[str, None] = {}
    for candidate_id in steps:
        if candidate_id != END_STEP:
            seen.setdefault(candidate_id, None)
    return tuple(seen)


def truncate_after(steps: tuple[str, ...], cursor: int) -> tuple[str, ...]:
    """手动跳转：丢掉当前步骤之后的前进分支，当前位置保持不变。"""
    if not steps or cursor < 0:
        return ()
    return steps[: cursor + 1]


def jump_to(
    steps: tuple[str, ...], cursor: int, candidate_id: str
) -> tuple[tuple[str, ...], int]:
    """手动打开候选：截断前进分支后把目标作为新的一步追加，游标落在它上面。

    目标就是当前这一步时保持原位置（点已选中的股票不该凭空多出一步）。从结束卡
    跳走时结束卡步骤保留：它是可回看的一步，保留它才让「结束卡拥有前进历史」成立。
    """
    if steps and cursor >= 0 and steps[cursor] == candidate_id:
        return steps, cursor
    base = truncate_after(steps, cursor)
    next_steps = (*base, candidate_id)
    return next_steps, len(next_steps) - 1


def locate(
    steps: tuple[str, ...], candidate_id: str, cursor: int
) -> tuple[tuple[str, ...], int]:
    """就地打开某个候选：已是路径中的步骤就移动游标并保留前后历史。

    不存在时按一次新访问处理（截断前进分支后追加），使命令在任何情况下都能落到
    一张真实卡片上。
    """
    for index, step in enumerate(steps):
        if step == candidate_id:
            return steps, index
    return jump_to(steps, cursor, candidate_id)


def append_end(steps: tuple[str, ...], cursor: int) -> tuple[tuple[str, ...], int]:
    """在路径末端追加结束卡步骤并把游标停在那里。

    已经停在结束卡上时不重复追加（同一次收尾只记一步）。结束卡之后仍有访问步骤时
    保留它们，在路径末端再追加一步：收尾是一次导航，不删除已经访问过的历史。
    """
    if 0 <= cursor < len(steps) and steps[cursor] == END_STEP:
        return steps, cursor
    next_steps = (*steps, END_STEP)
    return next_steps, len(next_steps) - 1


def normalize(
    steps: tuple[str, ...], cursor: int, *, exists: CandidateExists
) -> tuple[tuple[str, ...], int, bool]:
    """读回时修补路径：丢掉已不存在的候选步骤，游标落到相同或最接近的有效步骤。

    主动清理过的候选项仍在候选表里（只是离开待归类池），因此保留为可回看的步骤。
    结束卡本身始终有效，它之后的前进历史也保留。
    """
    if not steps:
        return (), -1, False
    valid = [index for index, step in enumerate(steps) if step == END_STEP or exists(step)]
    if not valid:
        return (), -1, True
    repaired = tuple(steps[index] for index in valid)
    if cursor in valid:
        position = valid.index(cursor)
    else:
        earlier = [index for index in valid if index < cursor]
        position = valid.index(earlier[-1]) if earlier else 0
    return repaired, position, repaired != steps or position != cursor


def next_position(
    steps: tuple[str, ...],
    cursor: int,
    *,
    exists: CandidateExists,
    current_candidate_id: str | None,
) -> int | None:
    """沿已有路径前进：后一个有效步骤的位置；没有则 None。

    结束卡是历史的正常一步，前进时停在它上面（与 `previous_position` 对称）。
    """
    return _position(steps, cursor, 1, exists, current_candidate_id)


def previous_position(
    steps: tuple[str, ...],
    cursor: int,
    *,
    exists: CandidateExists,
    current_candidate_id: str | None,
) -> int | None:
    """回看：前一个有效步骤的位置；没有则 None。"""
    return _position(steps, cursor, -1, exists, current_candidate_id)


def _position(
    steps: tuple[str, ...],
    cursor: int,
    step: int,
    exists: CandidateExists,
    current_candidate_id: str | None,
) -> int | None:
    start = cursor + step if cursor >= 0 else (len(steps) - 1 if step < 0 else 0)
    for index in range(start, len(steps) if step > 0 else -1, step):
        if _is_valid(steps[index], exists, current_candidate_id):
            return index
    return None


def _is_valid(step: str, exists: CandidateExists, current_candidate_id: str | None) -> bool:
    return step == END_STEP or step == current_candidate_id or exists(step)

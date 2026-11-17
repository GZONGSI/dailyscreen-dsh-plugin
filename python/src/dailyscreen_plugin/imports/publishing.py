"""发布候选与每日入选（提取自 Lite `imports/publishing.py`）。

一个来源批次发布成功后，对每只新识别的证券应用以下规则（同一事务内）：
- 没有候选项：新建待归类候选项，记录当天入选；
- 已有候选项且当天未入选：记录当天入选；未处理则合并（保留原队位与状态），
  已处理则重新进入待归类（移到队尾）；
- 已有候选项且当天已入选：只追加来源，不再自动触发归类。

入选与来源都以成功发布为准，因此被拒、零结果或全部未识别的批次不消耗当天机会。
"""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass

from ..securities import Security
from ..classification.models import PENDING_STATE, UNPROCESSED_STATES
from .models import EFFECT_MERGED, EFFECT_NEW, EFFECT_REOPENED, EFFECT_SOURCE_ONLY


@dataclass(frozen=True)
class PublishCounts:
    """一次发布的候选项影响：新建、合并、重新归类。"""

    new: int = 0
    merged: int = 0
    reopened: int = 0


@dataclass(frozen=True)
class PublishResult:
    """数量汇总与每只股票的发布影响（键为证券身份）。"""

    counts: PublishCounts
    effects: dict[str, str]


def _next_queue_order(conn: sqlite3.Connection) -> int:
    row = conn.execute("SELECT COALESCE(MAX(queue_order), 0) AS top FROM candidates").fetchone()
    return int(row["top"]) + 1


def _record_selection(
    conn: sqlite3.Connection, *, security_id: str, import_date: str, batch_id: str, created_at: str
) -> bool:
    """记录当天入选；同一天已经入选过时不覆盖（返回 False）。"""
    cursor = conn.execute(
        "INSERT OR IGNORE INTO daily_selections (security_id, import_date, batch_id, created_at)"
        " VALUES (?, ?, ?, ?)",
        (security_id, import_date, batch_id, created_at),
    )
    return cursor.rowcount == 1


def _link_source(
    conn: sqlite3.Connection, *, security_id: str, import_date: str, batch_id: str, created_at: str
) -> None:
    """追加来源证据；同一来源重复发布不会多出一条。"""
    conn.execute(
        "INSERT OR IGNORE INTO selection_sources (security_id, import_date, batch_id, created_at)"
        " VALUES (?, ?, ?, ?)",
        (security_id, import_date, batch_id, created_at),
    )


def _reopen(
    conn: sqlite3.Connection,
    candidate_id: str,
    *,
    from_state: str,
    acted_at: str,
    request_id: str,
) -> None:
    """已处理的候选项跨日再次入选：回到待归类并移到队尾。

    处理记录里留一条「新日期入选，重新待归类」：这是候选重新进入工作池的原因，
    与人工动作记录在同一张表里，详情页能按时间解释当前状态。
    """
    conn.execute(
        "UPDATE candidates SET state = ?, last_action_at = ?, action_result = 'reopened',"
        " queue_order = ?, revision = revision + 1 WHERE candidate_id = ?",
        (PENDING_STATE, acted_at, _next_queue_order(conn), candidate_id),
    )
    conn.execute(
        "INSERT INTO candidate_history"
        " (candidate_id, action, from_state, to_state, acted_at, actor_id, request_id)"
        " VALUES (?, 'reopened', ?, ?, ?, 'import', ?)",
        (candidate_id, from_state, PENDING_STATE, acted_at, request_id),
    )


def publish_selections(
    conn: sqlite3.Connection,
    *,
    securities: list[Security],
    batch_id: str,
    import_date: str,
    published_at: str,
    request_id: str = "",
) -> PublishResult:
    """把一次成功发布的识别结果落到候选项与每日入选上。"""
    counts = PublishCounts()
    effects: dict[str, str] = {}
    # 同批新建的候选项共用同一队列序号：同一次发布内按证券身份稳定排序。
    batch_queue_order = _next_queue_order(conn)
    for security in securities:
        candidate = conn.execute(
            "SELECT candidate_id, state FROM candidates WHERE security_id = ?", (security.security_id,)
        ).fetchone()
        if candidate is None:
            conn.execute(
                "INSERT INTO candidates (candidate_id, security_id, state, queue_order, first_seen_at)"
                " VALUES (?, ?, ?, ?, ?)",
                (security.security_id, security.security_id, PENDING_STATE, batch_queue_order, published_at),
            )
            _record_selection(
                conn,
                security_id=security.security_id,
                import_date=import_date,
                batch_id=batch_id,
                created_at=published_at,
            )
            _link_source(
                conn,
                security_id=security.security_id,
                import_date=import_date,
                batch_id=batch_id,
                created_at=published_at,
            )
            counts = PublishCounts(counts.new + 1, counts.merged, counts.reopened)
            effects[security.security_id] = EFFECT_NEW
            continue

        # 来源先追加：同日重复包含该股票的其他来源也要有完整追溯。
        _link_source(
            conn,
            security_id=security.security_id,
            import_date=import_date,
            batch_id=batch_id,
            created_at=published_at,
        )
        if not _record_selection(
            conn,
            security_id=security.security_id,
            import_date=import_date,
            batch_id=batch_id,
            created_at=published_at,
        ):
            effects[security.security_id] = EFFECT_SOURCE_ONLY
            continue
        if candidate["state"] in UNPROCESSED_STATES:
            # 未处理期间跨日入选合并：保留原队位与处理状态。
            counts = PublishCounts(counts.new, counts.merged + 1, counts.reopened)
            effects[security.security_id] = EFFECT_MERGED
            continue
        # 处理后另一个导入日期的首次有效入选：重新进入待归类，移到队尾。
        _reopen(
            conn,
            candidate["candidate_id"],
            from_state=candidate["state"],
            acted_at=published_at,
            request_id=request_id,
        )
        counts = PublishCounts(counts.new, counts.merged, counts.reopened + 1)
        effects[security.security_id] = EFFECT_REOPENED
    return PublishResult(counts=counts, effects=effects)

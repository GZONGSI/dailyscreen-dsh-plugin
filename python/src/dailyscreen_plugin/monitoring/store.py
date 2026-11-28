"""监控规则、评估、提示浏览与周期复盘的持久化读写（短事务由调用方持有）。

设计要点：

- 规则配置按版本只增不改：`monitor_rules.latest_version` 指向当前生效版本，
  调整生成新版本，后续运行采用新版本；
- 评估身份唯一：同一规则版本、对象范围、目标日与实际数据摘要只产生一行；
- 同一 `(rule_key, target_date)` 发布新结果时把旧发布标记为 superseded，
  但旧行保留，已留存复盘仍可按结果 ID 读回；
- 周期复盘只保存当次搜索结果 ID，不复制测量值；读回时按固定 ID 取原行。
"""

from __future__ import annotations

import json
import sqlite3
from typing import Any

from .models import (
    DEFAULT_PARAMS,
    DEFAULT_SCOPES,
    EVALUATION_PUBLISHED,
    EVALUATION_SUPERSEDED,
    RULE_KEYS,
    make_result_id,
    parse_result_id,
)


def _loads(raw: str | None, fallback: Any) -> Any:
    if not raw:
        return fallback
    try:
        return json.loads(raw)
    except ValueError:
        return fallback


def _dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


# --- 规则配置 -------------------------------------------------------------


def ensure_default_rules(conn: sqlite3.Connection, created_at: str) -> None:
    """首次打开数据目录时种下六条规则的 v1；已存在的不覆盖。"""
    for rule_key in RULE_KEYS:
        row = conn.execute(
            "SELECT latest_version FROM monitor_rules WHERE rule_key = ?", (rule_key,)
        ).fetchone()
        if row is not None:
            continue
        conn.execute(
            "INSERT INTO monitor_rules (rule_key, latest_version, enabled, created_at, updated_at)"
            " VALUES (?, 1, 1, ?, ?)",
            (rule_key, created_at, created_at),
        )
        conn.execute(
            "INSERT INTO monitor_rule_versions"
            " (rule_key, version, enabled, params_json, scope_json, note, actor_id, request_id, created_at)"
            " VALUES (?, 1, 1, ?, ?, NULL, '', ?, ?)",
            (
                rule_key,
                _dumps(DEFAULT_PARAMS[rule_key]),
                _dumps(DEFAULT_SCOPES[rule_key]),
                f"seed:{rule_key}",
                created_at,
            ),
        )


def rule(conn: sqlite3.Connection, rule_key: str) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT r.rule_key, r.latest_version, r.enabled, r.updated_at,"
        " v.params_json, v.scope_json"
        " FROM monitor_rules r JOIN monitor_rule_versions v"
        " ON v.rule_key = r.rule_key AND v.version = r.latest_version"
        " WHERE r.rule_key = ?",
        (rule_key,),
    ).fetchone()
    if row is None:
        return None
    return {
        "ruleKey": row["rule_key"],
        "version": int(row["latest_version"]),
        "enabled": bool(row["enabled"]),
        "params": _loads(row["params_json"], {}),
        "scope": _loads(row["scope_json"], {}),
        "updatedAt": row["updated_at"],
    }


def rules(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT r.rule_key, r.latest_version, r.enabled, r.updated_at,"
        " v.params_json, v.scope_json"
        " FROM monitor_rules r JOIN monitor_rule_versions v"
        " ON v.rule_key = r.rule_key AND v.version = r.latest_version"
    ).fetchall()
    by_key = {row["rule_key"]: row for row in rows}
    result = []
    for rule_key in RULE_KEYS:
        row = by_key.get(rule_key)
        if row is None:
            continue
        result.append(
            {
                "ruleKey": row["rule_key"],
                "version": int(row["latest_version"]),
                "enabled": bool(row["enabled"]),
                "params": _loads(row["params_json"], {}),
                "scope": _loads(row["scope_json"], {}),
                "updatedAt": row["updated_at"],
            }
        )
    return result


def rule_versions(conn: sqlite3.Connection, rule_key: str, limit: int = 20) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT rule_key, version, enabled, params_json, scope_json, created_at, actor_id"
        " FROM monitor_rule_versions WHERE rule_key = ? ORDER BY version DESC LIMIT ?",
        (rule_key, limit),
    ).fetchall()
    return [
        {
            "ruleKey": row["rule_key"],
            "version": int(row["version"]),
            "enabled": bool(row["enabled"]),
            "params": _loads(row["params_json"], {}),
            "scope": _loads(row["scope_json"], {}),
            "createdAt": row["created_at"],
            "actorId": row["actor_id"],
        }
        for row in rows
    ]


def insert_rule_version(
    conn: sqlite3.Connection,
    *,
    rule_key: str,
    version: int,
    enabled: bool,
    params: dict[str, Any],
    scope: dict[str, Any],
    note: str | None,
    actor_id: str,
    request_id: str,
    created_at: str,
) -> None:
    conn.execute(
        "INSERT INTO monitor_rule_versions"
        " (rule_key, version, enabled, params_json, scope_json, note, actor_id, request_id, created_at)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            rule_key,
            version,
            1 if enabled else 0,
            _dumps(params),
            _dumps(scope),
            note,
            actor_id,
            request_id,
            created_at,
        ),
    )
    conn.execute(
        "UPDATE monitor_rules SET latest_version = ?, enabled = ?, updated_at = ?"
        " WHERE rule_key = ?",
        (version, 1 if enabled else 0, created_at, rule_key),
    )


# --- 运行与评估 -----------------------------------------------------------


def insert_run(
    conn: sqlite3.Connection,
    *,
    run_id: str,
    trigger: str,
    target_dates: list[str],
    rule_keys: list[str],
    market_signature: str | None,
    started_at: str,
    status: str = "running",
    phase: str = "evaluate",
    request_id: str | None = None,
    fingerprint: str | None = None,
) -> None:
    conn.execute(
        "INSERT INTO monitor_runs"
        " (run_id, trigger, status, phase, target_dates_json, rule_keys_json,"
        "  market_signature, message, started_at, request_id, fingerprint)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)",
        (
            run_id,
            trigger,
            status,
            phase,
            _dumps(target_dates),
            _dumps(rule_keys),
            market_signature,
            started_at,
            request_id,
            fingerprint,
        ),
    )


def run_row(conn: sqlite3.Connection, run_id: str) -> dict[str, Any] | None:
    row = conn.execute("SELECT * FROM monitor_runs WHERE run_id = ?", (run_id,)).fetchone()
    return None if row is None else _run_view(row)


def request_fingerprint(conn: sqlite3.Connection, request_id: str) -> str | None:
    row = conn.execute(
        "SELECT fingerprint FROM monitor_runs WHERE request_id = ? ORDER BY rowid DESC LIMIT 1",
        (request_id,),
    ).fetchone()
    return None if row is None else row["fingerprint"]


def run_for_request(conn: sqlite3.Connection, request_id: str) -> dict[str, Any] | None:
    """按受理 requestId 找最近一轮监控；用于重开后确认已受理任务。"""
    row = conn.execute(
        "SELECT * FROM monitor_runs WHERE request_id = ? ORDER BY rowid DESC LIMIT 1",
        (request_id,),
    ).fetchone()
    return None if row is None else _run_view(row)


def start_run(
    conn: sqlite3.Connection,
    run_id: str,
    *,
    started_at: str,
    market_signature: str | None,
) -> None:
    """把受理时写入的 queued 行接续为 running；不改变 runId。"""
    conn.execute(
        "UPDATE monitor_runs SET status = 'running', phase = 'evaluate',"
        " started_at = ?, market_signature = ? WHERE run_id = ?",
        (started_at, market_signature, run_id),
    )


def fail_runs(
    conn: sqlite3.Connection,
    *,
    run_ids: list[str],
    finished_at: str,
    message: str,
) -> int:
    """把指定轮次按失败收尾（例如 worker 关闭时尚未开始的受理）。"""
    if not run_ids:
        return 0
    marks = ",".join("?" for _ in run_ids)
    cursor = conn.execute(
        "UPDATE monitor_runs SET status = 'failed', phase = 'done', message = ?,"
        f" finished_at = ? WHERE run_id IN ({marks}) AND finished_at IS NULL",
        [message, finished_at, *run_ids],
    )
    return cursor.rowcount


def finish_run(
    conn: sqlite3.Connection,
    run_id: str,
    *,
    status: str,
    message: str | None,
    finished_at: str,
    elapsed_ms: int,
) -> None:
    conn.execute(
        "UPDATE monitor_runs SET status = ?, phase = 'done', message = ?,"
        " finished_at = ?, elapsed_ms = ? WHERE run_id = ?",
        (status, message, finished_at, elapsed_ms, run_id),
    )


def latest_finished_run(conn: sqlite3.Connection) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT * FROM monitor_runs WHERE finished_at IS NOT NULL"
        " ORDER BY finished_at DESC, rowid DESC LIMIT 1"
    ).fetchone()
    return None if row is None else _run_view(row)


def unfinished_runs(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    """尚未结算的轮次：同一线程一次只跑一轮，正常最多一行。

    后台运行与请求读取分属不同连接；WAL 下读取方能看到已提交的 run 行，
    因此「正在运行哪一轮」不依赖进程内缓存。
    """
    rows = conn.execute(
        "SELECT * FROM monitor_runs WHERE finished_at IS NULL"
        " ORDER BY started_at ASC, rowid ASC"
    ).fetchall()
    return [_run_view(row) for row in rows]


def recent_runs(conn: sqlite3.Connection, limit: int = 5) -> list[dict[str, Any]]:
    """最近几轮（含已收尾的失败轮次）：受理返回的 runId 在这里仍可找回。"""
    rows = conn.execute(
        "SELECT * FROM monitor_runs ORDER BY started_at DESC, rowid DESC LIMIT ?",
        (limit,),
    ).fetchall()
    return [_run_view(row) for row in rows]


def stale_runs(conn: sqlite3.Connection, finished_at: str) -> int:
    """进程中断留下的进行中轮次按失败收尾，避免永久显示 running。"""
    cursor = conn.execute(
        "UPDATE monitor_runs SET status = 'failed', phase = 'done',"
        " message = coalesce(message, '进程中断，未完成的评估按失败收尾。'), finished_at = ?"
        " WHERE finished_at IS NULL",
        (finished_at,),
    )
    return cursor.rowcount


def _run_view(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "runId": row["run_id"],
        "trigger": row["trigger"],
        "status": row["status"],
        "phase": row["phase"],
        "targetDates": _loads(row["target_dates_json"], []),
        "ruleKeys": _loads(row["rule_keys_json"], []),
        "marketSignature": row["market_signature"],
        "message": row["message"],
        "startedAt": row["started_at"],
        "finishedAt": row["finished_at"],
        "elapsedMs": row["elapsed_ms"],
    }


def evaluation_by_identity(conn: sqlite3.Connection, identity: str) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT * FROM monitor_evaluations WHERE identity = ?", (identity,)
    ).fetchone()
    return None if row is None else _evaluation_view(row)


def published_for_date(conn: sqlite3.Connection, target_date: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT * FROM monitor_evaluations WHERE target_date = ? AND status = ?"
        " ORDER BY rule_key ASC",
        (target_date, EVALUATION_PUBLISHED),
    ).fetchall()
    return [_evaluation_view(row) for row in rows]


def published_check_signatures(
    conn: sqlite3.Connection, *, start: str, end: str
) -> dict[tuple[str, str], str | None]:
    """范围内每条已发布评估最近一次核对时的行情签名。

    待补判断按「这条评估自己最近核对过哪一轮行情」比较，而不是看进程里最后
    结束的轮次：无关的手动评估或失败轮次不能把仍待补的日期标成已处理；同一
    依据被重跑读回时签名也会随核对更新，不会每轮重复补评。
    """
    rows = conn.execute(
        "SELECT target_date, rule_key, checked_signature"
        " FROM monitor_evaluations"
        " WHERE status = ? AND target_date >= ? AND target_date <= ?",
        (EVALUATION_PUBLISHED, start, end),
    ).fetchall()
    return {
        (str(row["target_date"]), str(row["rule_key"])): row["checked_signature"]
        for row in rows
    }


def published_dates(conn: sqlite3.Connection, limit: int = 60) -> list[str]:
    rows = conn.execute(
        "SELECT DISTINCT target_date FROM monitor_evaluations"
        " WHERE status = ? ORDER BY target_date DESC LIMIT ?",
        (EVALUATION_PUBLISHED, limit),
    ).fetchall()
    return [str(row["target_date"]) for row in rows]


def published_dates_range(
    conn: sqlite3.Connection,
    *,
    start: str | None = None,
    end: str | None = None,
    limit: int = 400,
) -> tuple[list[str], bool]:
    """范围内已发布的评估日（倒序）；多取一行判断是否被截断。"""
    clauses = ["status = ?"]
    params: list[object] = [EVALUATION_PUBLISHED]
    if start is not None:
        clauses.append("target_date >= ?")
        params.append(start)
    if end is not None:
        clauses.append("target_date <= ?")
        params.append(end)
    params.append(limit + 1)
    rows = conn.execute(
        "SELECT DISTINCT target_date FROM monitor_evaluations WHERE "
        + " AND ".join(clauses)
        + " ORDER BY target_date DESC LIMIT ?",
        params,
    ).fetchall()
    dates = [str(row["target_date"]) for row in rows]
    return dates[:limit], len(dates) > limit


def evaluations_by_ids(
    conn: sqlite3.Connection, evaluation_ids: list[str]
) -> list[dict[str, Any]]:
    """按评估 ID 读回评估行（不限发布状态）；固定读取与复盘不依赖最新发布。"""
    if not evaluation_ids:
        return []
    rows: list[sqlite3.Row] = []
    for start in range(0, len(evaluation_ids), 200):
        chunk = evaluation_ids[start : start + 200]
        marks = ",".join("?" for _ in chunk)
        rows.extend(
            conn.execute(
                f"SELECT * FROM monitor_evaluations WHERE evaluation_id IN ({marks})"
                " ORDER BY target_date ASC, rule_key ASC",
                chunk,
            ).fetchall()
        )
    return [_evaluation_view(row) for row in rows]


def evaluations_in_range(
    conn: sqlite3.Connection,
    *,
    start: str,
    end: str,
    rule_key: str | None = None,
) -> list[dict[str, Any]]:
    clauses = ["target_date >= ?", "target_date <= ?", "status = ?"]
    params: list[object] = [start, end, EVALUATION_PUBLISHED]
    if rule_key is not None:
        clauses.append("rule_key = ?")
        params.append(rule_key)
    rows = conn.execute(
        "SELECT * FROM monitor_evaluations WHERE " + " AND ".join(clauses)
        + " ORDER BY target_date ASC, rule_key ASC",
        params,
    ).fetchall()
    return [_evaluation_view(row) for row in rows]


def insert_evaluation(
    conn: sqlite3.Connection,
    *,
    evaluation_id: str,
    run_id: str | None,
    rule_key: str,
    rule_version: int,
    target_date: str,
    scope_digest: str,
    input_digest: str,
    identity: str,
    interval_start: str | None,
    interval_end: str | None,
    scope: dict[str, Any],
    coverage: dict[str, Any],
    summary: dict[str, Any],
    created_at: str,
    checked_signature: str | None,
) -> None:
    conn.execute(
        "INSERT INTO monitor_evaluations"
        " (evaluation_id, run_id, rule_key, rule_version, target_date, scope_digest,"
        "  input_digest, identity, interval_start, interval_end, scope_json,"
        "  coverage_json, summary_json, status, created_at, checked_signature)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            evaluation_id,
            run_id,
            rule_key,
            rule_version,
            target_date,
            scope_digest,
            input_digest,
            identity,
            interval_start,
            interval_end,
            _dumps(scope),
            _dumps(coverage),
            _dumps(summary),
            EVALUATION_PUBLISHED,
            created_at,
            checked_signature,
        ),
    )


def mark_evaluation_checked(
    conn: sqlite3.Connection, evaluation_id: str, checked_signature: str | None
) -> None:
    """记录这条评估最近一次核对时的行情签名（重跑读回同一依据时也要更新）。

    评估身份不包含行情全局签名；同一依据被重新核对后仍是同一评估，但「还需
    补评吗」应以这次核对过的行情为准，否则数据变化后会一直重复检查。
    """
    conn.execute(
        "UPDATE monitor_evaluations SET checked_signature = ? WHERE evaluation_id = ?",
        (checked_signature, evaluation_id),
    )


def supersede_previous(
    conn: sqlite3.Connection, *, rule_key: str, target_date: str, new_id: str
) -> None:
    conn.execute(
        "UPDATE monitor_evaluations SET status = ?, superseded_by = ?"
        " WHERE rule_key = ? AND target_date = ? AND status = ? AND evaluation_id != ?",
        (
            EVALUATION_SUPERSEDED,
            new_id,
            rule_key,
            target_date,
            EVALUATION_PUBLISHED,
            new_id,
        ),
    )


def republish(
    conn: sqlite3.Connection, *, rule_key: str, target_date: str, evaluation_id: str
) -> None:
    """恢复一条被取代的评估为发布，并把同日其它发布降级。

    数据更正后回退到旧输入时，同一身份会再次命中旧评估；若不复原，工作台会继续
    展示按已不存在的更正数据算出的新发布。
    """
    supersede_previous(
        conn, rule_key=rule_key, target_date=target_date, new_id=evaluation_id
    )
    conn.execute(
        "UPDATE monitor_evaluations SET status = ?, superseded_by = NULL"
        " WHERE evaluation_id = ?",
        (EVALUATION_PUBLISHED, evaluation_id),
    )


def insert_result(
    conn: sqlite3.Connection,
    *,
    evaluation_id: str,
    position: int,
    subject_kind: str,
    subject_id: str,
    matched: bool,
    direction: str | None,
    measurements: dict[str, Any],
    thresholds: dict[str, Any],
    coverage: dict[str, Any],
    reasons: list[str],
    data_status: str,
) -> None:
    conn.execute(
        "INSERT INTO monitor_results"
        " (evaluation_id, position, subject_kind, subject_id, matched, direction,"
        "  measurements_json, thresholds_json, coverage_json, reasons_json, data_status)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            evaluation_id,
            position,
            subject_kind,
            subject_id,
            1 if matched else 0,
            direction,
            _dumps(measurements),
            _dumps(thresholds),
            _dumps(coverage),
            _dumps(reasons),
            data_status,
        ),
    )


def results_for_evaluation(conn: sqlite3.Connection, evaluation_id: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT * FROM monitor_results WHERE evaluation_id = ? ORDER BY position ASC",
        (evaluation_id,),
    ).fetchall()
    return [_result_view(row) for row in rows]


def results_for_evaluations(
    conn: sqlite3.Connection, evaluation_ids: list[str]
) -> list[dict[str, Any]]:
    if not evaluation_ids:
        return []
    marks = ",".join("?" for _ in evaluation_ids)
    rows = conn.execute(
        "SELECT r.*, e.rule_key, e.rule_version, e.target_date"
        " FROM monitor_results r JOIN monitor_evaluations e"
        " ON e.evaluation_id = r.evaluation_id"
        f" WHERE r.evaluation_id IN ({marks})"
        " ORDER BY e.target_date ASC, e.rule_key ASC, r.position ASC",
        evaluation_ids,
    ).fetchall()
    return [
        {
            **_result_view(row),
            "ruleKey": row["rule_key"],
            "ruleVersion": int(row["rule_version"]),
            "targetDate": row["target_date"],
        }
        for row in rows
    ]


def results_by_ids(conn: sqlite3.Connection, result_ids: list[str]) -> list[dict[str, Any]]:
    """按固定结果身份读回结果行及所属评估的规则、版本与评估日。

    不按评估状态过滤：浏览后同日发布了新结果，旧结果仍可按原 ID 留存。
    """
    parsed = [item for item in (parse_result_id(text) for text in result_ids) if item is not None]
    rows: list[sqlite3.Row] = []
    for start in range(0, len(parsed), 200):
        chunk = parsed[start : start + 200]
        marks = ",".join("(?, ?, ?)" for _ in chunk)
        params = [value for triple in chunk for value in triple]
        rows.extend(
            conn.execute(
                "SELECT r.*, e.rule_key, e.rule_version, e.target_date,"
                " e.status AS evaluation_status"
                " FROM monitor_results r JOIN monitor_evaluations e"
                " ON e.evaluation_id = r.evaluation_id"
                f" WHERE (r.evaluation_id, r.subject_kind, r.subject_id) IN ({marks})",
                params,
            ).fetchall()
        )
    return [
        {
            **_result_view(row),
            "resultId": make_result_id(
                row["evaluation_id"], row["subject_kind"], row["subject_id"]
            ),
            "ruleKey": row["rule_key"],
            "ruleVersion": int(row["rule_version"]),
            "targetDate": row["target_date"],
            "evaluationStatus": row["evaluation_status"],
        }
        for row in rows
    ]


def previous_result(
    conn: sqlite3.Connection,
    *,
    rule_key: str,
    subject_kind: str,
    subject_id: str,
    before_date: str,
) -> dict[str, Any] | None:
    """同一规则/主体在更早评估日的最新结果；用于说明方向变化。"""
    row = conn.execute(
        "SELECT r.*, e.target_date, e.rule_key, e.rule_version"
        " FROM monitor_results r JOIN monitor_evaluations e"
        " ON e.evaluation_id = r.evaluation_id"
        " WHERE e.rule_key = ? AND r.subject_kind = ? AND r.subject_id = ?"
        " AND e.target_date < ? AND e.status = ?"
        " ORDER BY e.target_date DESC, e.created_at DESC LIMIT 1",
        (rule_key, subject_kind, subject_id, before_date, EVALUATION_PUBLISHED),
    ).fetchone()
    if row is None:
        return None
    return {
        **_result_view(row),
        "ruleKey": row["rule_key"],
        "ruleVersion": int(row["rule_version"]),
        "targetDate": row["target_date"],
    }


def _evaluation_view(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "evaluationId": row["evaluation_id"],
        "runId": row["run_id"],
        "ruleKey": row["rule_key"],
        "ruleVersion": int(row["rule_version"]),
        "targetDate": row["target_date"],
        "scopeDigest": row["scope_digest"],
        "inputDigest": row["input_digest"],
        "identity": row["identity"],
        "intervalStart": row["interval_start"],
        "intervalEnd": row["interval_end"],
        "scope": _loads(row["scope_json"], {}),
        "coverage": _loads(row["coverage_json"], {}),
        "summary": _loads(row["summary_json"], {}),
        "status": row["status"],
        "supersededBy": row["superseded_by"],
        "createdAt": row["created_at"],
    }


def _result_view(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "evaluationId": row["evaluation_id"],
        "position": int(row["position"]),
        "subjectKind": row["subject_kind"],
        "subjectId": row["subject_id"],
        "matched": bool(row["matched"]),
        "direction": row["direction"],
        "measurements": _loads(row["measurements_json"], {}),
        "thresholds": _loads(row["thresholds_json"], {}),
        "coverage": _loads(row["coverage_json"], {}),
        "reasons": _loads(row["reasons_json"], []),
        "dataStatus": row["data_status"],
    }


# --- R6 固定成员范围 ------------------------------------------------------


def group_scope(
    conn: sqlite3.Connection, rule_key: str, target_date: str, group_id: str
) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT * FROM monitor_group_scopes WHERE rule_key = ? AND target_date = ? AND group_id = ?",
        (rule_key, target_date, group_id),
    ).fetchone()
    if row is None:
        return None
    return {
        "ruleKey": row["rule_key"],
        "targetDate": row["target_date"],
        "groupId": row["group_id"],
        "members": _loads(row["members_json"], []),
        "digest": row["digest"],
        "createdAt": row["created_at"],
    }


def insert_group_scope(
    conn: sqlite3.Connection,
    *,
    rule_key: str,
    target_date: str,
    group_id: str,
    members: list[str],
    digest: str,
    created_at: str,
) -> None:
    conn.execute(
        "INSERT OR IGNORE INTO monitor_group_scopes"
        " (rule_key, target_date, group_id, members_json, digest, created_at)"
        " VALUES (?, ?, ?, ?, ?, ?)",
        (rule_key, target_date, group_id, _dumps(members), digest, created_at),
    )


# --- 已浏览提示 -----------------------------------------------------------


def mark_viewed(
    conn: sqlite3.Connection,
    *,
    target_date: str,
    subject_kind: str,
    subject_id: str,
    actor_id: str,
    viewed_at: str,
    evidence_digest: str | None = None,
) -> str:
    """记录浏览，并保存当时看到的证据摘要。

    摘要用于之后判断「已浏览后补数是否新增原因/方向」：同一天发布新结果时，
    当前摘要与保存值不同就重新标为未读。
    """
    conn.execute(
        "INSERT INTO monitor_hit_views"
        " (target_date, subject_kind, subject_id, actor_id, viewed_at, evidence_digest)"
        " VALUES (?, ?, ?, ?, ?, ?)"
        " ON CONFLICT (target_date, subject_kind, subject_id)"
        " DO UPDATE SET actor_id = excluded.actor_id, viewed_at = excluded.viewed_at,"
        " evidence_digest = excluded.evidence_digest",
        (target_date, subject_kind, subject_id, actor_id, viewed_at, evidence_digest),
    )
    return viewed_at


def views_for_date(
    conn: sqlite3.Connection, target_date: str
) -> dict[tuple[str, str], dict[str, Any]]:
    rows = conn.execute(
        "SELECT subject_kind, subject_id, viewed_at, evidence_digest"
        " FROM monitor_hit_views WHERE target_date = ?",
        (target_date,),
    ).fetchall()
    return {
        (row["subject_kind"], row["subject_id"]): {
            "viewedAt": row["viewed_at"],
            "evidenceDigest": row["evidence_digest"],
        }
        for row in rows
    }


def latest_previous_results(
    conn: sqlite3.Connection, target_date: str
) -> dict[tuple[str, str, str], dict[str, Any]]:
    """每条规则/主体在 `target_date` 之前最近一次已发布评估结果（含未命中）。

    「上次命中」不足以判断新增：命中、未命中、再次同向命中时，中间那次未命中
    应当让第三次重新算新命中。一次查询取出全部前次结果（键为
    `(ruleKey, subjectKind, subjectId)`），避免每个主体单独查询。
    """
    rows = conn.execute(
        "SELECT rule_key, subject_kind, subject_id, matched, direction, reasons_json,"
        " target_date"
        " FROM ("
        "   SELECT e.rule_key AS rule_key, r.subject_kind AS subject_kind,"
        "          r.subject_id AS subject_id, r.matched AS matched,"
        "          r.direction AS direction, r.reasons_json AS reasons_json,"
        "          e.target_date AS target_date,"
        "          ROW_NUMBER() OVER ("
        "            PARTITION BY e.rule_key, r.subject_kind, r.subject_id"
        "            ORDER BY e.target_date DESC, e.created_at DESC"
        "          ) AS position"
        "   FROM monitor_results r JOIN monitor_evaluations e"
        "   ON e.evaluation_id = r.evaluation_id"
        "   WHERE e.target_date < ? AND e.status = ?"
        " ) WHERE position = 1",
        (target_date, EVALUATION_PUBLISHED),
    ).fetchall()
    return {
        (row["rule_key"], row["subject_kind"], row["subject_id"]): {
            "ruleKey": row["rule_key"],
            "targetDate": row["target_date"],
            "matched": bool(row["matched"]),
            "direction": row["direction"],
            "reasons": _loads(row["reasons_json"], []),
        }
        for row in rows
    }


# --- 周期复盘 -------------------------------------------------------------


def insert_review(
    conn: sqlite3.Connection,
    *,
    review_id: str,
    request_id: str,
    actor_id: str,
    label: str,
    start_date: str,
    end_date: str,
    filters: dict[str, Any],
    summary: dict[str, Any],
    result_count: int,
    created_at: str,
) -> None:
    conn.execute(
        "INSERT INTO monitor_reviews"
        " (review_id, request_id, actor_id, label, start_date, end_date,"
        "  filters_json, summary_json, result_count, created_at)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            review_id,
            request_id,
            actor_id,
            label,
            start_date,
            end_date,
            _dumps(filters),
            _dumps(summary),
            result_count,
            created_at,
        ),
    )


def insert_review_result(
    conn: sqlite3.Connection,
    *,
    review_id: str,
    evaluation_id: str,
    subject_kind: str,
    subject_id: str,
) -> None:
    conn.execute(
        "INSERT OR IGNORE INTO monitor_review_results"
        " (review_id, evaluation_id, subject_kind, subject_id) VALUES (?, ?, ?, ?)",
        (review_id, evaluation_id, subject_kind, subject_id),
    )


def review_row(conn: sqlite3.Connection, review_id: str) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT * FROM monitor_reviews WHERE review_id = ?", (review_id,)
    ).fetchone()
    return None if row is None else _review_view(row)


def reviews_page(conn: sqlite3.Connection, offset: int, limit: int) -> tuple[list[dict[str, Any]], int]:
    total = int(conn.execute("SELECT COUNT(*) AS n FROM monitor_reviews").fetchone()["n"])
    rows = conn.execute(
        "SELECT * FROM monitor_reviews ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?",
        (limit, offset),
    ).fetchall()
    return [_review_view(row) for row in rows], total


def review_result_refs(conn: sqlite3.Connection, review_id: str) -> list[dict[str, str]]:
    rows = conn.execute(
        "SELECT evaluation_id, subject_kind, subject_id FROM monitor_review_results"
        " WHERE review_id = ? ORDER BY evaluation_id ASC, subject_kind ASC, subject_id ASC",
        (review_id,),
    ).fetchall()
    return [
        {
            "evaluationId": row["evaluation_id"],
            "subjectKind": row["subject_kind"],
            "subjectId": row["subject_id"],
        }
        for row in rows
    ]


def _review_view(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "reviewId": row["review_id"],
        "label": row["label"],
        "startDate": row["start_date"],
        "endDate": row["end_date"],
        "filters": _loads(row["filters_json"], {}),
        "summary": _loads(row["summary_json"], {}),
        "resultCount": int(row["result_count"]),
        "actorId": row["actor_id"],
        "createdAt": row["created_at"],
    }

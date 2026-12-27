"""Market 的 SQLite 读写：短事务、按股发布、更新记录与覆盖查询。

原始日线与复权因子分开保存；前复权序列在读取时按与 Lite 相同的公式派生，
因此换一个锚点或因子后不必重写整段历史。每次发布都在调用方的事务里完成，
失败整体回滚，旧行情与旧序列版本保持可读。
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
from bisect import bisect_right
from datetime import date, timedelta
from typing import Any, NamedTuple

from . import models


def inflight_targets(conn: sqlite3.Connection, target: date) -> dict[str, str]:
    """同一目标日已登记但尚未结束的目标，排除正在取消的轮次。"""
    return dict(conn.execute(
        """select t.security_id, t.run_id from market_run_targets t
           join market_runs r on r.run_id=t.run_id
           where r.status in ('running','queued') and r.cancel_requested=0 and r.target_date=?""",
        (target.isoformat(),),
    ))


def scope_ids(conn: sqlite3.Connection) -> list[str]:
    """更新范围：已导入候选与观察中的证券，按证券身份去重排序。"""
    rows = conn.execute(
        """
        select security_id from candidates
        union
        select security_id from observation_memberships
        order by security_id
        """
    ).fetchall()
    return [str(row[0]) for row in rows]


def signature(conn: sqlite3.Connection) -> str:
    """日线、交易日历与连续停牌依据。重复快照不改变同一组有效区间。"""
    row = conn.execute(
        "select count(*) as n, coalesce(sum(series_version), 0) as v,"
        " coalesce(max(fetched_at), '') as fetched, coalesce(max(latest_date), '') as latest"
        " from market_series"
    ).fetchone()
    calendar = "|".join([*sorted(calendar_months(conn)), *(day.isoformat() for day in trade_dates(conn))])
    calendar_digest = hashlib.sha256(calendar.encode()).hexdigest()
    intervals = conn.execute(
        "SELECT DISTINCT security_id,start_date,end_date FROM market_suspensions"
        " WHERE kind=? ORDER BY security_id,start_date,end_date",
        (models.SUSPENSION_CONTINUOUS,),
    )
    suspension_digest = hashlib.sha256(json.dumps([tuple(i) for i in intervals]).encode()).hexdigest()
    return f"{int(row['n'])}:{int(row['v'])}:{row['fetched']}:{row['latest']}:{calendar_digest}:{suspension_digest}"


def latest_trade_date(conn: sqlite3.Connection) -> str | None:
    """已提交行情的最新日期（各证券 `latest_date` 的最大值）。

    监控用它确定最近评估交易日；行情表查询留在 Market 内部，调用方不直接读表。
    """
    row = conn.execute("select max(latest_date) as latest from market_series").fetchone()
    return None if row is None or row["latest"] is None else str(row["latest"])


def imported_ids_for_batches(conn: sqlite3.Connection, batch_ids: list[str]) -> list[str]:
    """本次发布真正新增的证券身份；用于发布后立即后台补取行情。"""
    wanted = [batch_id for batch_id in dict.fromkeys(batch_ids) if batch_id]
    if not wanted:
        return []
    marks = ",".join("?" for _ in wanted)
    rows = conn.execute(
        "select distinct security_id from batch_stocks"
        f" where batch_id in ({marks}) and outcome='imported' and security_id is not null"
        " order by security_id",
        wanted,
    ).fetchall()
    return [str(row[0]) for row in rows]


def latest_dates(conn: sqlite3.Connection, security_ids: list[str]) -> dict[str, str]:
    if not security_ids:
        return {}
    marks = ",".join("?" for _ in security_ids)
    rows = conn.execute(
        f"select security_id, latest_date from market_series where security_id in ({marks})",
        security_ids,
    ).fetchall()
    return {str(row[0]): str(row[1]) for row in rows}


def latest_date(conn: sqlite3.Connection, security_id: str) -> str | None:
    row = conn.execute(
        "select latest_date from market_series where security_id=?", (security_id,)
    ).fetchone()
    return None if row is None else str(row[0])


def latest_closes(conn: sqlite3.Connection, security_ids: list[str]) -> dict[str, dict[str, Any]]:
    """最近已存交易日的收盘价，以及与前一实际交易日的前复权涨跌幅。"""
    if not security_ids:
        return {}
    marks = ",".join("?" for _ in security_ids)
    rows = conn.execute(
        f"""
        select series.security_id, latest.trade_date, latest.close, previous.close as previous_close,
          (select factor from market_factors
           where security_id = series.security_id and effective_date <= previous.trade_date
           order by effective_date desc limit 1) as previous_factor,
          series.anchor
        from market_series series
        join market_raw_bars latest on latest.security_id = series.security_id
          and latest.trade_date = series.latest_date
        left join market_raw_bars previous on previous.security_id = series.security_id
          and previous.trade_date = (select trade_date from market_raw_bars
            where security_id = series.security_id and trade_date < series.latest_date
            order by trade_date desc limit 1)
        where series.security_id in ({marks})
        """,
        security_ids,
    )
    quotes = {}
    for row in rows:
        previous = None
        if row["previous_factor"] and row["previous_close"] is not None:
            previous = round(row["previous_close"] * (row["anchor"] / row["previous_factor"]), 2)
        close = row["close"]
        quotes[row["security_id"]] = {
            "close": close,
            "changePct": (close - previous) / previous * 100 if previous else None,
            "quoteTradeDate": row["trade_date"],
        }
    return quotes


def adjusted_closes_on(
    conn: sqlite3.Connection, points: set[tuple[str, date]],
) -> dict[tuple[str, date], float]:
    """读取指定交易日的收盘价，运用与图表相同的序列前复权锚点。"""
    requested = sorted(points)
    prices = {}
    for offset in range(0, len(requested), 400):
        batch = requested[offset : offset + 400]
        tuples = ",".join("(?,?)" for _ in batch)
        params = [part for security_id, day in batch for part in (security_id, day.isoformat())]
        rows = conn.execute(
            f"""
            with requested(security_id, trade_date) as (values {tuples})
            select bars.security_id, bars.trade_date, bars.close, series.anchor,
              (select factor from market_factors where security_id = bars.security_id
               and effective_date <= bars.trade_date order by effective_date desc limit 1) as factor
            from requested
            join market_raw_bars bars using(security_id, trade_date)
            join market_series series on series.security_id = bars.security_id
            """,
            params,
        )
        for row in rows:
            if row["factor"]:
                prices[(row["security_id"], date.fromisoformat(row["trade_date"]))] = round(
                    row["close"] * (row["anchor"] / row["factor"]), 2,
                )
    return prices


def series_head(conn: sqlite3.Connection, security_id: str) -> dict[str, Any] | None:
    row = conn.execute(
        "select * from market_series where security_id=?", (security_id,)
    ).fetchone()
    if row is None:
        return None
    return {
        "securityId": row["security_id"],
        "adjust": row["adjust"],
        "source": row["source"],
        "seriesVersion": int(row["series_version"]),
        "fetchedAt": row["fetched_at"],
        "firstDate": row["first_date"],
        "latestDate": row["latest_date"],
        "rowCount": int(row["row_count"]),
        "anchor": float(row["anchor"]),
        "asofDate": row["asof_date"],
        "checkedThrough": row["checked_through"],
        "artifacts": json.loads(row["artifacts_json"] or "{}"),
    }


class DailyPage(NamedTuple):
    """日线首屏定位：请求范围内的总数、最早一根与本次需要装载的起点。"""

    total: int
    first: date | None
    load_from: date | None


def daily_page(
    conn: sqlite3.Connection, security_id: str, start: date | None, end: date | None, limit: int
) -> DailyPage:
    """同一快照中定位日线首屏：完整总数、最早日与首屏之前的一根。"""
    bounds = (security_id, (start or date.min).isoformat(), (end or date.max).isoformat())
    where = " from market_raw_bars where security_id=? and trade_date between ? and ?"
    total, first = conn.execute("select count(*), min(trade_date)" + where, bounds).fetchone()
    if not total:
        return DailyPage(0, None, start)
    first = date.fromisoformat(first)
    if total <= limit + 1:
        return DailyPage(total, first, first)
    boundary = conn.execute(
        "select trade_date" + where + " order by trade_date desc limit 1 offset ?", (*bounds, limit)
    ).fetchone()
    return DailyPage(total, first, date.fromisoformat(boundary[0]))


def raw_bars(
    conn: sqlite3.Connection,
    security_id: str,
    *,
    start: date | None = None,
    end: date | None = None,
) -> list[models.Bar]:
    clauses = ["security_id=?"]
    params: list[object] = [security_id]
    if start is not None:
        clauses.append("trade_date>=?")
        params.append(start.isoformat())
    if end is not None:
        clauses.append("trade_date<=?")
        params.append(end.isoformat())
    rows = conn.execute(
        "select trade_date, open, high, low, close, volume_lots, amount_yuan"
        f" from market_raw_bars where {' and '.join(clauses)} order by trade_date",
        params,
    ).fetchall()
    return [
        models.Bar(
            security_id=security_id,
            trade_date=date.fromisoformat(row["trade_date"]),
            open=float(row["open"]),
            high=float(row["high"]),
            low=float(row["low"]),
            close=float(row["close"]),
            volume_lots=float(row["volume_lots"]),
            amount_yuan=None if row["amount_yuan"] is None else float(row["amount_yuan"]),
        )
        for row in rows
    ]


def closing_series(conn: sqlite3.Connection, security_id: str, start: date, end: date):
    """监控只用前复权收盘和原成交量，避免为整池构造两套完整 K 线。"""
    from .adjust import qfq_ratio

    rows = conn.execute(
        """SELECT trade_date, close, volume_lots FROM market_raw_bars
           WHERE security_id=? AND trade_date BETWEEN ? AND ? ORDER BY trade_date""",
        (security_id, start.isoformat(), end.isoformat()),
    ).fetchall()
    history = [f for f in factors(conn, security_id) if f.trade_date <= end]
    prices = {}
    if rows:
        ratio_on = qfq_ratio(history, date.fromisoformat(rows[0][0]), end)
        for label, close, volume in rows:
            day = date.fromisoformat(label)
            prices[day] = (round(float(close) * ratio_on(day), 2), float(volume))
    return prices, history[-1].factor if history else None


def bar_dates(
    conn: sqlite3.Connection,
    security_id: str,
    *,
    start: date | None = None,
    end: date | None = None,
) -> set[date]:
    """一只股票在区间内实际保存的交易日；用于判断近期日线是否连续。"""
    clauses = ["security_id=?"]
    params: list[object] = [security_id]
    if start is not None:
        clauses.append("trade_date>=?")
        params.append(start.isoformat())
    if end is not None:
        clauses.append("trade_date<=?")
        params.append(end.isoformat())
    rows = conn.execute(
        "select trade_date from market_raw_bars"
        f" where {' and '.join(clauses)}",
        params,
    ).fetchall()
    return {date.fromisoformat(row[0]) for row in rows}


def bar_dates_between(
    conn: sqlite3.Connection, start: date, end: date
) -> dict[str, set[date]]:
    """区间内全部证券的已保存交易日；覆盖判定按整段一次读取，避免逐股查询。"""
    rows = conn.execute(
        "select security_id, trade_date from market_raw_bars"
        " where trade_date>=? and trade_date<=?",
        (start.isoformat(), end.isoformat()),
    ).fetchall()
    result: dict[str, set[date]] = {}
    for security_id, trade_date in rows:
        result.setdefault(str(security_id), set()).add(
            date.fromisoformat(str(trade_date))
        )
    return result


def set_checked_through(conn: sqlite3.Connection, security_id: str, checked: date) -> None:
    """记录来源已核对到的连续交易日；出现缺口时停在缺口前，重试仍会命中。"""
    conn.execute(
        "update market_series set checked_through=? where security_id=?",
        (checked.isoformat(), security_id),
    )


def factors(conn: sqlite3.Connection, security_id: str) -> list[models.Factor]:
    rows = conn.execute(
        "select effective_date, factor from market_factors"
        " where security_id=? order by effective_date",
        (security_id,),
    ).fetchall()
    return [
        models.Factor(date.fromisoformat(row["effective_date"]), float(row["factor"]))
        for row in rows
    ]


def publish(
    conn: sqlite3.Connection,
    *,
    security_id: str,
    bars: list[models.Bar],
    factors: list[models.Factor],
    source: str,
    fetched_at: str,
    target: date,
    artifacts: dict[str, object] | None = None,
) -> dict[str, Any]:
    """把一次已校验的原始行情与因子写入；缺旧日期不删除，失败由事务回滚。"""
    if not bars:
        raise models.MarketDataError("原始日线为空，保留旧行情")
    old = series_head(conn, security_id)
    if old is not None and old["latestDate"] > target.isoformat():
        # 已有更新日期比目标还新（例如盘中缓存），不允许用短响应回退。
        incoming_latest = bars[-1].trade_date.isoformat()
        if incoming_latest < old["latestDate"]:
            raise models.MarketDataError("原始日线落后已有行情，保留旧曲线")

    before = conn.total_changes
    conn.executemany(
        """insert into market_raw_bars
        (security_id, trade_date, open, high, low, close, volume_lots, amount_yuan)
        values (?,?,?,?,?,?,?,?)
        on conflict(security_id, trade_date) do update set
        open=excluded.open, high=excluded.high, low=excluded.low, close=excluded.close,
        volume_lots=excluded.volume_lots, amount_yuan=excluded.amount_yuan
        where market_raw_bars.open is not excluded.open
        or market_raw_bars.high is not excluded.high
        or market_raw_bars.low is not excluded.low
        or market_raw_bars.close is not excluded.close
        or market_raw_bars.volume_lots is not excluded.volume_lots
        or market_raw_bars.amount_yuan is not excluded.amount_yuan""",
        [
            (
                security_id,
                item.trade_date.isoformat(),
                item.open,
                item.high,
                item.low,
                item.close,
                item.volume_lots,
                item.amount_yuan,
            )
            for item in bars
        ],
    )
    raw_changes = conn.total_changes - before

    bounds = conn.execute(
        "select min(trade_date), max(trade_date), count(*) from market_raw_bars"
        " where security_id=?",
        (security_id,),
    ).fetchone()
    first_day, latest_day, row_count = bounds
    factor_days = [item.trade_date.isoformat() for item in factors]
    if factor_days[0] > first_day:
        raise models.MarketDataError("复权因子没有覆盖已存原始历史")
    anchor = factors[bisect_right(factor_days, latest_day) - 1].factor

    before = conn.total_changes
    intervals = [
        (
            security_id,
            item.trade_date.isoformat(),
            factor_days[index + 1] if index + 1 < len(factor_days) else "9999-12-31",
            item.factor,
        )
        for index, item in enumerate(factors)
    ]
    conn.executemany(
        """insert into market_factors (security_id, effective_date, end_date, factor)
        values (?,?,?,?)
        on conflict(security_id, effective_date) do update set
        end_date=excluded.end_date, factor=excluded.factor
        where market_factors.end_date is not excluded.end_date
        or market_factors.factor is not excluded.factor""",
        intervals,
    )
    stale = [
        row[0]
        for row in conn.execute(
            "select effective_date from market_factors where security_id=?",
            (security_id,),
        )
        if row[0] not in factor_days
    ]
    conn.executemany(
        "delete from market_factors where security_id=? and effective_date=?",
        [(security_id, day) for day in stale],
    )
    factor_changes = conn.total_changes - before

    # `series_head()` 已经解码 artifacts；这里再 json.loads 会抛 TypeError 并回滚整次发布。
    merged_artifacts = {
        **(old["artifacts"] if old is not None else {}),
        **(artifacts or {}),
    }
    changed = (
        old is None
        or bool(raw_changes or factor_changes)
        or old["anchor"] != anchor
        or old["source"] != source
    )
    version = old["seriesVersion"] if old is not None else 0
    if changed:
        version += 1
    conn.execute(
        """insert into market_series
        (security_id, adjust, source, series_version, fetched_at, first_date, latest_date,
         row_count, anchor, asof_date, checked_through, artifacts_json)
        values (?,?,?,?,?,?,?,?,?,?,?,?)
        on conflict(security_id) do update set
        adjust=excluded.adjust, source=excluded.source,
        series_version=excluded.series_version, fetched_at=excluded.fetched_at,
        first_date=excluded.first_date, latest_date=excluded.latest_date,
        row_count=excluded.row_count, anchor=excluded.anchor,
        asof_date=excluded.asof_date, checked_through=excluded.checked_through,
        artifacts_json=excluded.artifacts_json""",
        (
            security_id,
            models.ADJUST_QFQ if old is None else old["adjust"],
            source,
            version if changed else max(version, 1),
            fetched_at,
            first_day,
            latest_day,
            int(row_count),
            anchor,
            latest_day,
            target.isoformat(),
            json.dumps(merged_artifacts, ensure_ascii=False, sort_keys=True),
        ),
    )
    return {
        "changed": changed,
        "rawChanges": raw_changes,
        "factorChanges": factor_changes,
        "firstDate": first_day,
        "latestDate": latest_day,
        "seriesVersion": version if changed else max(version, 1),
        "anchor": anchor,
        "source": source,
    }


# --- 换手率 ---


def turnover(
    conn: sqlite3.Connection, security_id: str, *, start: str | None = None, end: str | None = None
) -> list[models.Turnover]:
    clauses = ["security_id=?"]
    params: list[object] = [security_id]
    if start is not None:
        clauses.append("trade_date>=?")
        params.append(start)
    if end is not None:
        clauses.append("trade_date<=?")
        params.append(end)
    rows = conn.execute(
        "select trade_date, pct from market_turnover"
        f" where {' and '.join(clauses)} order by trade_date",
        params,
    ).fetchall()
    return [models.Turnover(date.fromisoformat(row[0]), float(row[1])) for row in rows]


def turnover_sources(conn: sqlite3.Connection, security_id: str) -> list[str]:
    """该证券已保存换手率实际采用的来源（备源补数后可能不止一个）。"""
    rows = conn.execute(
        "select distinct source from market_turnover"
        " where security_id=? and source is not null order by source",
        (security_id,),
    ).fetchall()
    return [str(row[0]) for row in rows if row[0]]


def turnover_dates(
    conn: sqlite3.Connection, security_ids: list[str], window: list[date]
) -> dict[str, set[date]]:
    """给定交易窗口内每只股票已保存的换手率日期，逐日判定缺日而非只看总数。"""
    if not security_ids or not window:
        return {}
    wanted = set(security_ids)
    rows = conn.execute(
        "select security_id, trade_date from market_turnover"
        " where trade_date>=? and trade_date<=?",
        (window[0].isoformat(), window[-1].isoformat()),
    ).fetchall()
    result: dict[str, set[date]] = {}
    for security_id, trade_date in rows:
        key = str(security_id)
        if key in wanted:
            result.setdefault(key, set()).add(date.fromisoformat(str(trade_date)))
    return result


def save_turnover(
    conn: sqlite3.Connection,
    security_id: str,
    points: list[models.Turnover],
    *,
    source: str,
    fetched_at: str,
) -> int:
    if not points:
        return 0
    conn.executemany(
        """insert into market_turnover (security_id, trade_date, pct, source, fetched_at)
        values (?,?,?,?,?)
        on conflict(security_id, trade_date) do update set pct=excluded.pct,
        source=excluded.source, fetched_at=excluded.fetched_at
        where market_turnover.pct is not excluded.pct""",
        [
            (security_id, point.trade_date.isoformat(), point.pct, source, fetched_at)
            for point in points
        ],
    )
    return len(points)


def turnover_latest(
    conn: sqlite3.Connection, security_ids: list[str]
) -> dict[str, dict[str, str]]:
    """每只股票已保存的最新换手率日期与来源，供数据中心显示时效。"""
    if not security_ids:
        return {}
    rows = conn.execute(
        "select t.security_id, t.trade_date, t.source from market_turnover t"
        " join (select security_id, max(trade_date) as latest"
        "       from market_turnover group by security_id) m"
        " on t.security_id=m.security_id and t.trade_date=m.latest"
    ).fetchall()
    wanted = set(security_ids)
    return {
        str(row["security_id"]): {
            "latestDate": str(row["trade_date"]),
            "source": str(row["source"]),
        }
        for row in rows
        if str(row["security_id"]) in wanted
    }


# --- 交易日历与状态 ---


def replace_calendar_month(
    conn: sqlite3.Connection,
    month: str,
    trade_dates: tuple[date, ...],
    *,
    source: str,
    updated_at: str,
) -> None:
    conn.execute("delete from market_calendar_days where month=?", (month,))
    conn.executemany(
        "insert into market_calendar_days (trade_date, month, source, updated_at)"
        " values (?,?,?,?)",
        [(day.isoformat(), month, source, updated_at) for day in trade_dates],
    )
    conn.execute(
        """insert into market_calendar_months (month, source, status, message, updated_at)
        values (?,?,'ok',?,?) on conflict(month) do update set
        source=excluded.source, status=excluded.status, message=excluded.message,
        updated_at=excluded.updated_at""",
        (month, source, f"已缓存 {len(trade_dates)} 个交易日", updated_at),
    )


def record_calendar_failure(
    conn: sqlite3.Connection, month: str, *, source: str, message: str, updated_at: str
) -> None:
    conn.execute(
        """insert into market_calendar_months (month, source, status, message, updated_at)
        values (?,?,'failed',?,?) on conflict(month) do update set
        status=excluded.status, message=excluded.message, updated_at=excluded.updated_at""",
        (month, source, message, updated_at),
    )


def calendar_months(conn: sqlite3.Connection) -> set[str]:
    rows = conn.execute("select month from market_calendar_months where status='ok'").fetchall()
    return {str(row[0]) for row in rows}


def calendar_window(conn: sqlite3.Connection, end: date) -> tuple[date, list[date]]:
    """只认可从目标月连续向前核实的交易日，不能跨过缺月凑足样本。"""
    months = calendar_months(conn)
    start = end.replace(day=1)
    if start.isoformat()[:7] not in months:
        return start, []
    while start > date.min:
        earlier = (start - timedelta(days=1)).replace(day=1)
        if earlier.isoformat()[:7] not in months:
            break
        start = earlier
    return start, trade_dates(conn, start=start, end=end)


def calendar_month_rows(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute(
        "select month, source, status, message, updated_at from market_calendar_months"
        " order by month"
    ).fetchall()
    return [dict(row) for row in rows]


def trade_dates(
    conn: sqlite3.Connection, *, start: date | None = None, end: date | None = None
) -> list[date]:
    clauses, params = [], []
    if start is not None:
        clauses.append("trade_date>=?")
        params.append(start.isoformat())
    if end is not None:
        clauses.append("trade_date<=?")
        params.append(end.isoformat())
    where = f" where {' and '.join(clauses)}" if clauses else ""
    rows = conn.execute(
        "select trade_date from market_calendar_days" + where + " order by trade_date",
        params,
    ).fetchall()
    return [date.fromisoformat(row[0]) for row in rows]


def insert_snapshot(
    conn: sqlite3.Connection,
    snapshot: models.StatusSnapshot,
    *,
    snapshot_id: str,
    created_at: str,
) -> None:
    conn.execute(
        """insert into market_status_snapshots
        (snapshot_id, target_trade_date, status, source, calendar_source,
         covered_markets, uncovered_markets, message, created_at)
        values (?,?,?,?,?,?,?,?,?)""",
        (
            snapshot_id,
            snapshot.target_trade_date.isoformat(),
            "ok" if snapshot.ok else "failed",
            snapshot.source,
            snapshot.calendar_source,
            json.dumps(list(snapshot.covered_markets), ensure_ascii=False),
            json.dumps(list(snapshot.uncovered_markets), ensure_ascii=False),
            snapshot.message,
            created_at,
        ),
    )
    conn.executemany(
        """insert or replace into market_suspensions
        (snapshot_id, security_id, code, name, kind, start_date, end_date, reason, source)
        values (?,?,?,?,?,?,?,?,?)""",
        [
            (
                snapshot_id,
                item.security_id,
                item.security_id.partition(".")[0],
                "",
                item.kind,
                item.start_date.isoformat(),
                None if item.end_date is None else item.end_date.isoformat(),
                item.reason,
                item.source or snapshot.source,
            )
            for item in snapshot.suspensions
        ],
    )


def prune_snapshots(conn: sqlite3.Connection, keep: int = 30) -> None:
    rows = conn.execute(
        "select snapshot_id from market_status_snapshots order by created_at desc, rowid desc"
    ).fetchall()
    stale = [row[0] for row in rows[keep:]]
    for snapshot_id in stale:
        conn.execute("delete from market_suspensions where snapshot_id=?", (snapshot_id,))
        conn.execute("delete from market_status_snapshots where snapshot_id=?", (snapshot_id,))


def suspension_history(conn: sqlite3.Connection) -> list[models.Suspension]:
    """保留快照里的全部停牌区间：过期快照被裁剪前，历史交易日也按区间豁免。"""
    rows = conn.execute(
        "select security_id, kind, start_date, end_date, reason, source"
        " from market_suspensions order by security_id, start_date"
    ).fetchall()
    return [
        models.Suspension(
            security_id=row["security_id"],
            kind=row["kind"],
            start_date=date.fromisoformat(row["start_date"]),
            end_date=None if row["end_date"] is None else date.fromisoformat(row["end_date"]),
            reason=row["reason"],
            source=row["source"],
        )
        for row in rows
    ]


def latest_snapshot(conn: sqlite3.Connection, *, only_ok: bool = False) -> dict[str, Any] | None:
    sql = "select * from market_status_snapshots"
    if only_ok:
        sql += " where status='ok'"
    sql += " order by created_at desc, rowid desc limit 1"
    row = conn.execute(sql).fetchone()
    if row is None:
        return None
    suspensions = conn.execute(
        "select security_id, kind, start_date, end_date, reason, source"
        " from market_suspensions where snapshot_id=?",
        (row["snapshot_id"],),
    ).fetchall()
    return {
        "snapshotId": row["snapshot_id"],
        "targetTradeDate": row["target_trade_date"],
        "ok": row["status"] == "ok",
        "source": row["source"],
        "calendarSource": row["calendar_source"],
        "coveredMarkets": json.loads(row["covered_markets"] or "[]"),
        "uncoveredMarkets": json.loads(row["uncovered_markets"] or "[]"),
        "message": row["message"],
        "createdAt": row["created_at"],
        "suspensions": [
            models.Suspension(
                security_id=item["security_id"],
                kind=item["kind"],
                start_date=date.fromisoformat(item["start_date"]),
                end_date=None if item["end_date"] is None else date.fromisoformat(item["end_date"]),
                reason=item["reason"],
                source=item["source"],
            )
            for item in suspensions
        ],
    }


# --- 更新记录 ---


def insert_run(conn: sqlite3.Connection, run: dict[str, Any]) -> None:
    conn.execute(
        """insert into market_runs
        (run_id, trigger, scope, status, phase, target_date, total, done, failed, skipped,
         current_security, message, cancel_requested, started_at, finished_at, elapsed_ms)
        values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        (
            run["runId"],
            run["trigger"],
            run["scope"],
            run["status"],
            run["phase"],
            run.get("targetDate"),
            run.get("total", 0),
            run.get("done", 0),
            run.get("failed", 0),
            run.get("skipped", 0),
            run.get("currentSecurity"),
            run.get("message"),
            1 if run.get("cancelRequested") else 0,
            run["startedAt"],
            run.get("finishedAt"),
            run.get("elapsedMs"),
        ),
    )


def insert_run_targets(
    conn: sqlite3.Connection, run_id: str, security_ids: list[str]
) -> None:
    """登记本轮计划覆盖的证券；单股请求据此判断活动轮次是否真的包含本股。"""
    if not security_ids:
        return
    conn.executemany(
        "insert or ignore into market_run_targets (run_id, security_id) values (?,?)",
        [(run_id, security_id) for security_id in security_ids],
    )


def run_covers(conn: sqlite3.Connection, run_id: str, security_id: str) -> bool:
    row = conn.execute(
        "select 1 from market_run_targets where run_id=? and security_id=?",
        (run_id, security_id),
    ).fetchone()
    return row is not None


def queued_run(
    conn: sqlite3.Connection, *, mode: str | None = None, security_id: str | None = None
) -> dict[str, Any] | None:
    filters = ["status='queued'"]
    params: list[str] = []
    if mode is not None:
        filters.extend(("trigger=?", "phase<>'resume'"))
        params.append(mode)
    if security_id is not None:
        filters.append(
            "exists (select 1 from market_run_targets t"
            " where t.run_id=market_runs.run_id and t.security_id=?)"
        )
        params.append(security_id)
    row = conn.execute(
        f"select * from market_runs where {' and '.join(filters)} order by rowid limit 1",
        params,
    ).fetchone()
    return None if row is None else _run_projection(row)


def run_targets(conn: sqlite3.Connection, run_id: str) -> list[str]:
    return [
        row[0] for row in conn.execute(
            "select security_id from market_run_targets where run_id=? order by security_id",
            (run_id,),
        )
    ]


def update_run(conn: sqlite3.Connection, run_id: str, **fields: Any) -> None:
    allowed = {
        "status",
        "phase",
        "target_date",
        "total",
        "done",
        "failed",
        "skipped",
        "current_security",
        "message",
        "cancel_requested",
        "started_at",
        "finished_at",
        "elapsed_ms",
    }
    assignments, params = [], []
    for key, value in fields.items():
        if key not in allowed:
            raise ValueError(f"不可更新的更新记录字段：{key}")
        assignments.append(f"{key}=?")
        params.append(1 if key == "cancel_requested" and value else value)
    if not assignments:
        return
    params.append(run_id)
    conn.execute(f"update market_runs set {', '.join(assignments)} where run_id=?", params)


def run_row(conn: sqlite3.Connection, run_id: str) -> dict[str, Any] | None:
    row = conn.execute("select * from market_runs where run_id=?", (run_id,)).fetchone()
    return None if row is None else _run_projection(row)


def active_run(conn: sqlite3.Connection) -> dict[str, Any] | None:
    row = conn.execute(
        "select * from market_runs where status='running'"
        " order by started_at desc, rowid desc limit 1"
    ).fetchone()
    return None if row is None else _run_projection(row)


def recent_runs(conn: sqlite3.Connection, limit: int = 10) -> list[dict[str, Any]]:
    rows = conn.execute(
        "select * from market_runs order by started_at desc, rowid desc limit ?", (limit,)
    ).fetchall()
    return [_run_projection(row) for row in rows]


def latest_finished_run(conn: sqlite3.Connection) -> dict[str, Any] | None:
    row = conn.execute(
        "select * from market_runs where finished_at is not null"
        " order by finished_at desc, rowid desc limit 1"
    ).fetchone()
    return None if row is None else _run_projection(row)


def unresolved_failures(conn: sqlite3.Connection) -> dict[str, str]:
    """仅后续实际处理同一证券的结果可以覆盖它的失败。"""
    return {
        row[0]: row[1] or "更新失败"
        for row in conn.execute(
            """select security_id, message from (
              select security_id, message, status,
                     row_number() over (partition by security_id order by rowid desc) as latest
              from market_run_items
            ) where latest=1 and status in ('failed', 'no_data')"""
        )
    }


def _run_projection(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "runId": row["run_id"],
        "trigger": row["trigger"],
        "scope": row["scope"],
        "status": row["status"],
        "phase": row["phase"],
        "targetDate": row["target_date"],
        "total": int(row["total"]),
        "done": int(row["done"]),
        "failed": int(row["failed"]),
        "skipped": int(row["skipped"]),
        "currentSecurity": row["current_security"],
        "message": row["message"],
        "cancelRequested": bool(row["cancel_requested"]),
        "startedAt": row["started_at"],
        "finishedAt": row["finished_at"],
        "elapsedMs": row["elapsed_ms"],
    }


def insert_run_items(conn: sqlite3.Connection, run_id: str, items: list[dict[str, Any]]) -> None:
    conn.executemany(
        """insert or replace into market_run_items
        (run_id, security_id, position, status, message, source, trade_date,
         latest_before, latest_after, elapsed_ms, request_start)
        values (?,?,?,?,?,?,?,?,?,?,?)""",
        [
            (
                run_id,
                item["securityId"],
                item.get("position", index),
                item["status"],
                item.get("message"),
                item.get("source"),
                item.get("tradeDate"),
                item.get("latestBefore"),
                item.get("latestAfter"),
                item.get("elapsedMs"),
                item.get("requestStart"),
            )
            for index, item in enumerate(items)
        ],
    )


def insert_run_item(
    conn: sqlite3.Connection, run_id: str, position: int, item: dict[str, Any]
) -> None:
    """逐股处理完就落一行，进程中断后数据中心仍能看到已完成与失败的实际结果。"""
    insert_run_items(conn, run_id, [_with_position(item, position)])


def _with_position(item: dict[str, Any], position: int) -> dict[str, Any]:
    copy = dict(item)
    copy["position"] = position
    return copy


def run_item_count(conn: sqlite3.Connection, run_id: str) -> int:
    row = conn.execute(
        "select count(*) from market_run_items where run_id=?", (run_id,)
    ).fetchone()
    return 0 if row is None else int(row[0])


def run_item_progress(conn: sqlite3.Connection, run_id: str) -> list[sqlite3.Row]:
    return conn.execute(
        "select security_id, status, position from market_run_items where run_id=? order by position",
        (run_id,),
    ).fetchall()


def run_items(
    conn: sqlite3.Connection, run_id: str, *, offset: int = 0, limit: int | None = None
) -> list[dict[str, Any]]:
    sql = "select * from market_run_items where run_id=? order by position"
    params: list[object] = [run_id]
    if limit is not None:
        sql += " limit ? offset ?"
        params.extend([limit, max(offset, 0)])
    elif offset:
        sql += " limit -1 offset ?"
        params.append(offset)
    rows = conn.execute(sql, params).fetchall()
    return [
        {
            "securityId": row["security_id"],
            "status": row["status"],
            "message": row["message"],
            "source": row["source"],
            "tradeDate": row["trade_date"],
            "latestBefore": row["latest_before"],
            "latestAfter": row["latest_after"],
            "elapsedMs": row["elapsed_ms"],
            "requestStart": row["request_start"],
        }
        for row in rows
    ]


def fail_stale_runs(conn: sqlite3.Connection, *, finished_at: str) -> int:
    cursor = conn.execute(
        """update market_runs set status=case when cancel_requested then 'cancelled' else 'failed' end,
        phase='finish', finished_at=?, current_security=null,
        message=case when cancel_requested then '更新已中断，取消标记与已保存的行情均已保留。'
        else '上次更新未结束（进程中断）；已保存的行情保留，可重试未完成项。' end
        where status='running'""",
        (finished_at,),
    )
    return int(cursor.rowcount)


def requeue_interrupted_stock_runs(conn: sqlite3.Connection) -> None:
    conn.execute(
        """update market_runs set status='queued', phase='resume', current_security=null,
           message='上次进程中断，已重新排队。'
           where status='running' and cancel_requested=0 and trigger in ('single', 'new')
           and exists (select 1 from market_run_targets t where t.run_id=market_runs.run_id)"""
    )


def claim_auto_round(
    conn: sqlite3.Connection, *, run_date: str, slot: int, run_id: str, started_at: str
) -> bool:
    previous = conn.execute(
        "select max(slot) from market_auto_rounds where run_date=?", (run_date,)
    ).fetchone()
    if previous is not None and previous[0] is not None and int(previous[0]) >= slot:
        return False
    conn.execute(
        "insert into market_auto_rounds (run_date, slot, run_id, started_at) values (?,?,?,?)",
        (run_date, slot, run_id, started_at),
    )
    return True


def auto_rounds(conn: sqlite3.Connection, run_date: str | None = None) -> list[dict[str, Any]]:
    if run_date is None:
        rows = conn.execute(
            "select run_date, slot, run_id, started_at from market_auto_rounds"
            " order by run_date desc, slot desc limit 20"
        ).fetchall()
    else:
        rows = conn.execute(
            "select run_date, slot, run_id, started_at from market_auto_rounds"
            " where run_date=? order by slot",
            (run_date,),
        ).fetchall()
    return [
        {
            "runDate": row["run_date"],
            "slot": int(row["slot"]),
            "runId": row["run_id"],
            "startedAt": row["started_at"],
        }
        for row in rows
    ]


def series_rows(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute(
        "select security_id, source, series_version, first_date, latest_date, row_count,"
        " fetched_at, checked_through from market_series order by security_id"
    ).fetchall()
    return [
        {
            "securityId": row["security_id"],
            "source": row["source"],
            "seriesVersion": int(row["series_version"]),
            "firstDate": row["first_date"],
            "latestDate": row["latest_date"],
            "rowCount": int(row["row_count"]),
            "fetchedAt": row["fetched_at"],
            "checkedThrough": row["checked_through"],
        }
        for row in rows
    ]

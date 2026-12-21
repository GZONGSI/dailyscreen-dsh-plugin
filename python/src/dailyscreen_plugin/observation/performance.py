"""观察列表的行情与各轮连续观察表现。"""

from bisect import bisect_right
from datetime import date, datetime, timedelta
from sqlite3 import Connection
from typing import Any

from ..market import store as market_store
from ..market.calendar import resolve_target
from ..timekit import BEIJING
from .store import observation_cycles


def _start_day(day: date | None, trade_days: list[date], months: set[str]) -> date | None:
    if day is None:
        return None
    index = bisect_right(trade_days, day) - 1
    if index < 0:
        return None
    start = trade_days[index]
    month = start.replace(day=1)
    while month <= day:
        if month.strftime("%Y-%m") not in months:
            return None
        month = (month.replace(day=28) + timedelta(days=4)).replace(day=1)
    return start


def add_group_start_dates(groups: list[dict[str, Any]], trade_days: list[date], months: set[str]) -> None:
    """详情图按每条现存关系各自的加入日期对应的交易日标记。"""
    for group in groups:
        stamp = group["joinedAt"]
        joined = datetime.fromisoformat(stamp).astimezone(BEIJING).date() if stamp else None
        start = _start_day(joined, trade_days, months)
        group["performanceStartDate"] = start.isoformat() if start else None


def add_quotes(conn: Connection, stocks: list[dict[str, Any]], now: datetime, *, all_groups: bool) -> None:
    if not stocks:
        return
    ids = [row["securityId"] for row in stocks]
    trade_days = market_store.trade_dates(conn)
    months = market_store.calendar_months(conn)
    quotes = latest_observation_quotes(conn, ids, trade_days, months)
    target, _, trusted = resolve_target(now.astimezone(BEIJING), trade_days, months)
    end = target if trusted else None
    cycles = observation_cycles(conn, set(ids))

    points = set()
    for row in stocks:
        sid = row["securityId"]
        row.update(quotes.get(sid, {"close": None, "changePct": None, "quoteTradeDate": None}))
        periods = cycles.get(sid) or [(row["joinedAt"], None, row["joinOrder"])]
        stamp, _, order = periods[-1]
        if all_groups:
            row["joinedAt"], row["joinOrder"] = stamp, order
        joined = _local_day(stamp) if stamp else None
        start = _start_day(joined, trade_days, months)
        points.update((sid, day) for day in (start, end) if day is not None)
        row["performance"] = {"joinedOn": joined.isoformat() if joined else None, "startDate": start, "endDate": end}
        row["_history"] = periods[:-1]
    _fill_returns(conn, stocks, points, history=False)


def _local_day(stamp: str) -> date:
    return datetime.fromisoformat(stamp).astimezone(BEIJING).date()


def add_history(conn: Connection, page: list[dict[str, Any]]) -> None:
    """历史表现不参与排序，只为当前页读取调入、调出日收盘价。"""
    points = set()
    pending = []
    for row in page:
        row["previousCycles"] = []
        periods = row.pop("_history")
        if not periods:
            continue
        if not pending:
            trade_days = market_store.trade_dates(conn)
            months = market_store.calendar_months(conn)
        pending.append(row)
        for stamp, left, _ in reversed(periods):
            joined = _local_day(stamp) if stamp else None
            removed = _local_day(left)
            start = _start_day(joined, trade_days, months)
            finish = _start_day(removed, trade_days, months)
            points.update((row["securityId"], day) for day in (start, finish) if day is not None)
            row["previousCycles"].append({
                "joinedOn": joined.isoformat() if joined else None, "leftOn": removed.isoformat(),
                "startDate": start, "endDate": finish,
            })
    if pending:
        _fill_returns(conn, pending, points, history=True)


def _fill_returns(conn: Connection, stocks: list[dict[str, Any]], points: set, *, history: bool) -> None:
    closes = market_store.adjusted_closes_on(conn, points)
    for row in stocks:
        sid = row["securityId"]
        for period in (row["previousCycles"] if history else [row["performance"]]):
            start, finish = period["startDate"], period["endDate"]
            first = closes.get((sid, start)) if start and finish and start <= finish else None
            last = closes.get((sid, finish))
            period.update(
                startDate=start.isoformat() if start else None,
                endDate=finish.isoformat() if finish else None,
                startClose=first, endClose=last,
                changePct=(last / first - 1) * 100 if first and last is not None else None,
            )


def latest_observation_quotes(
    conn: Connection, ids: list[str], trade_days: list[date], months: set[str],
) -> dict[str, dict[str, Any]]:
    """观察列表和详情都用上一交易日行情计算涨跌；缺这一天时保留空值。"""
    quotes = market_store.latest_closes(conn, ids)
    known_days = set(trade_days)
    previous = {}
    for sid, quote in quotes.items():
        day = date.fromisoformat(quote["quoteTradeDate"])
        if day in known_days and day.strftime("%Y-%m") in months:
            previous[sid] = _start_day(day - timedelta(days=1), trade_days, months)
    closes = market_store.adjusted_closes_on(conn, {(sid, day) for sid, day in previous.items() if day is not None})
    for sid, quote in quotes.items():
        previous_close = closes.get((sid, previous.get(sid)))
        quote["changePct"] = (quote["close"] / previous_close - 1) * 100 if previous_close else None
    return quotes

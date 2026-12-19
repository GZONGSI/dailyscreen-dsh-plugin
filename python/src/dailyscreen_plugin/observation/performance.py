"""观察列表的行情与加入当前观察范围以来的表现。"""

from bisect import bisect_right
from datetime import date, datetime, timedelta
from sqlite3 import Connection
from typing import Any

from ..market import store as market_store
from ..market.calendar import resolve_target
from ..timekit import BEIJING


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
    """详情图按每条现存关系各自的观察表现起算日标记。"""
    for group in groups:
        stamp = group["joinedAt"]
        joined = datetime.fromisoformat(stamp).astimezone(BEIJING).date() if stamp else None
        start = _start_day(joined, trade_days, months)
        group["performanceStartDate"] = start.isoformat() if start else None


def add_quotes(conn: Connection, stocks: list[dict[str, Any]], now: datetime) -> None:
    if not stocks:
        return
    ids = [row["securityId"] for row in stocks]
    trade_days = market_store.trade_dates(conn)
    months = market_store.calendar_months(conn)
    quotes = latest_observation_quotes(conn, ids, trade_days, months)
    target, _, trusted = resolve_target(now.astimezone(BEIJING), trade_days, months)
    end = target if trusted else None
    # observed_stocks 已按当前组取加入时间，全部观察取现存关系中最近一次加入时间。
    joined = {
        row["securityId"]: datetime.fromisoformat(row["joinedAt"]).astimezone(BEIJING).date()
        for row in stocks if row["joinedAt"]
    }
    starts = {sid: _start_day(joined.get(sid), trade_days, months) for sid in ids}
    points = {(sid, day) for sid in ids for day in (starts[sid], end) if day is not None}
    closes = market_store.adjusted_closes_on(conn, points)
    for row in stocks:
        sid = row["securityId"]
        row.update(quotes.get(sid, {"close": None, "changePct": None, "quoteTradeDate": None}))
        joined_on, start = joined.get(sid), starts[sid]
        start_close, end_close = closes.get((sid, start)), closes.get((sid, end))
        if start is not None and (end is None or start > end):
            start_close = None
        row["performance"] = {
            "joinedOn": joined_on.isoformat() if joined_on is not None else None,
            "startDate": start.isoformat() if start is not None else None,
            "startClose": start_close,
            "endDate": end.isoformat() if end is not None else None,
            "endClose": end_close,
            "changePct": (end_close / start_close - 1) * 100 if start_close and end_close is not None else None,
        }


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

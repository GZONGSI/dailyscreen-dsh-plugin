"""按市场保存最后一份有效证券名单和最近一次同步结果。"""

from __future__ import annotations

import json
import sqlite3
from dataclasses import asdict
from datetime import date, datetime
from typing import Any

from ..securities import Security, SecurityCatalog
from ..timekit import BEIJING
from .models import MarketSourceError

MARKETS = {"SH": "沪市", "SZ": "深市", "BJ": "北交所"}


def read_states(conn: sqlite3.Connection) -> dict[str, sqlite3.Row]:
    return {
        row["exchange"]: row for row in conn.execute(
            "SELECT exchange, checked_for, loaded_at, attempted_at, source, error FROM security_lists"
        )
    }


def due_markets(states: dict[str, sqlite3.Row], target: date) -> list[str]:
    target_day = target.isoformat()
    return [
        market for market in MARKETS
        if (state := states.get(market)) is None or state["checked_for"] != target_day
    ]


def restore(conn: sqlite3.Connection, catalog: SecurityCatalog) -> None:
    for row in conn.execute("SELECT securities FROM security_lists WHERE loaded_at IS NOT NULL"):
        catalog.publish([Security(**security) for security in json.loads(row["securities"])])


def checked_market(catalog: SecurityCatalog, market: str, rows: list[Security]) -> list[Security]:
    if not rows or len({row.code for row in rows}) != len(rows):
        raise MarketSourceError("证券名单为空或含重复代码")
    for row in rows:
        if (
            row.exchange != market or row.security_id != f"{row.code}.{market}" or not row.name.strip()
            or len(row.code) != 6 or not row.code.isascii() or not row.code.isdigit()
        ):
            raise MarketSourceError("证券身份字段不完整或市场不匹配")
        current = catalog.lookup(row.code)
        if current is not None and current.exchange != market:
            raise MarketSourceError(f"证券代码 {row.code} 与其他市场冲突")
    return catalog.merged_market(market, rows)


def record_success(
    conn: sqlite3.Connection, market: str, rows: list[Security], target: date, stamp: str, source: str,
) -> None:
    conn.execute(
        """INSERT INTO security_lists (exchange, securities, checked_for, loaded_at, attempted_at, source, error)
           VALUES (?, ?, ?, ?, ?, ?, NULL)
           ON CONFLICT(exchange) DO UPDATE SET securities=excluded.securities, checked_for=excluded.checked_for,
           loaded_at=excluded.loaded_at, attempted_at=excluded.attempted_at, source=excluded.source, error=NULL""",
        (market, json.dumps([asdict(row) for row in rows], ensure_ascii=False), target.isoformat(), stamp, stamp, source),
    )


def record_failure(conn: sqlite3.Connection, market: str, stamp: str, source: str, reason: str) -> None:
    conn.execute(
        """INSERT INTO security_lists (exchange, attempted_at, source, error) VALUES (?, ?, ?, ?)
           ON CONFLICT(exchange) DO UPDATE SET attempted_at=excluded.attempted_at, error=excluded.error""",
        (market, stamp, source, reason),
    )


def status_item(
    catalog: SecurityCatalog, states: dict[str, sqlite3.Row], target: date, *, enabled: bool,
) -> dict[str, Any]:
    baseline = catalog.source.get("effective_trade_date") or "日期未知"
    if not states:
        message = f"随包证券名单 {len(catalog)} 只（生效 {baseline}）"
        if enabled:
            message += "，待同步沪深北名单"
        state = "unknown" if enabled else "ok"
    else:
        parts = []
        for market, label in MARKETS.items():
            row = states.get(market)
            loaded_at = None if row is None else row["loaded_at"]
            saved_date = datetime.fromisoformat(loaded_at).astimezone(BEIJING).date().isoformat() if loaded_at else None
            if row is not None and row["error"]:
                parts.append(f"{label}沿用{saved_date or '随包'}名单")
            elif saved_date is None:
                parts.append(f"{label}使用随包名单")
            else:
                parts.append(f"{label} {saved_date}")
        state = "partial" if enabled and due_markets(states, target) else "ok"
        message = "，".join(parts)
    return {"key": "securities", "label": "证券库", "state": state, "message": message}

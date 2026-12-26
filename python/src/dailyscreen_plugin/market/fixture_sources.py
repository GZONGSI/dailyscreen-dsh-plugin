"""固定样本来源：用真实结构的 JSON 回放日线、因子、换手率、日历与停复牌。

夹具命令式描述来源行为（某只股票失败、日历缺失、停牌区间），使「失败保留旧数据」
「真实零结果」「状态待确认」等分支无需联网即可确定复现。生产来源与夹具实现同一
组内部 Interface，因此工作台、统计与测试看到相同的数据形状。

夹具结构（字段全部可选）：

```json
{
  "source": "fixture.market",
  "series": {
    "600000.SH": {
      "source": "tdx.raw+sina.qfq-factor",
      "bars": [{"date": "2026-11-16", "open": 10.0, "high": 10.2,
                "low": 9.9, "close": 10.1, "volumeLots": 1234.0,
                "amountYuan": 1234567.0}],
      "factors": [{"date": "2016-01-01", "factor": 1.0}],
      "turnover": [{"date": "2026-11-16", "pct": 1.23}],
      "fail": "来源失败原因"
    }
  },
  "calendarMonths": {"2026-11": {"data": [{"jyrq": "2026-11-02", "jybz": "1"}, ...]}},
  "calendarError": "日历失败原因",
  "suspensions": [{"securityId": "600000.SH", "kind": "continuous",
                   "start": "2026-11-16", "end": "2026-11-20", "reason": "重大事项"}],
  "statusError": "状态失败原因",
  "turnoverError": "换手率来源失败",
  "packageError": "日包准备失败",
  "securityLists": {
    "SZ": [{"code": "000001", "name": "平安银行", "board": "main"}],
    "BJ": "北交所名单获取失败"
  }
}
```
"""

from __future__ import annotations

import json
from collections.abc import Callable
from contextlib import nullcontext
from datetime import date
from pathlib import Path

from ..securities import Security
from .models import (
    Bar,
    CalendarMonth,
    DailyCapture,
    Factor,
    MarketSourceError,
    StatusSnapshot,
    Suspension,
    Turnover,
)
from .sources import parse_calendar_month


def _date(text: object) -> date:
    return date.fromisoformat(str(text)[:10])


class FixtureSources:
    """一份夹具可提供行情及证券名单来源。"""

    source_id = "fixture.market"
    source_ids = {"SH": "fixture.SH", "SZ": "fixture.SZ", "BJ": "fixture.BJ"}

    def __init__(self, path: Path) -> None:
        self.path = path

    def _data(self) -> dict:
        try:
            return json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError as exc:
            raise MarketSourceError(f"行情夹具不存在：{self.path}") from exc
        except ValueError as exc:
            raise MarketSourceError(f"行情夹具无法解析：{exc}") from exc

    def has_security_lists(self) -> bool:
        try:
            return "securityLists" in self._data()
        except MarketSourceError:
            return False

    def security_list(self, exchange: str, *, check_cancelled: Callable[[], None]) -> list[Security]:
        check_cancelled()
        rows = self._data().get("securityLists", {}).get(exchange)
        if not isinstance(rows, list):
            raise MarketSourceError(str(rows or "夹具未提供该市场名单"))
        return [
            Security(f"{row['code']}.{exchange}", row["code"], exchange, row["board"], row["name"])
            for row in rows
        ]

    # --- 日线 ---

    def batch_scope(self, securities: list[str]):
        return nullcontext()

    def prepare(
        self, target: date, *, securities=None, force: bool = False,
        check_cancelled: Callable[[], None],
    ) -> None:
        check_cancelled()
        error = self._data().get("packageError")
        if error:
            raise MarketSourceError(str(error))

    def fetch(self, *, code: str, exchange: str, start: date, end: date) -> DailyCapture:
        data = self._data()
        security_id = f"{code}.{exchange}"
        node = (data.get("series") or {}).get(security_id)
        if node is None:
            raise MarketSourceError(f"夹具没有 {security_id} 的行情")
        if node.get("fail"):
            raise MarketSourceError(str(node["fail"]))
        bars = [
            Bar(
                security_id=security_id,
                trade_date=_date(row["date"]),
                open=float(row["open"]),
                high=float(row["high"]),
                low=float(row["low"]),
                close=float(row["close"]),
                volume_lots=float(row["volumeLots"]),
                amount_yuan=(
                    float(row["amountYuan"]) if row.get("amountYuan") is not None else None
                ),
            )
            for row in node.get("bars") or []
            if start <= _date(row["date"]) <= end
        ]
        factors = [
            Factor(_date(row["date"]), float(row["factor"]))
            for row in node.get("factors") or []
        ]
        return DailyCapture(
            bars=bars,
            factors=factors,
            source=str(node.get("source") or self.source_id),
            artifacts={"fixture": str(self.path.name)},
        )

    # --- 换手率 ---

    def turnover(self, *, code: str, exchange: str, start: date, end: date) -> list[Turnover]:
        data = self._data()
        if data.get("turnoverError"):
            raise MarketSourceError(str(data["turnoverError"]))
        security_id = f"{code}.{exchange}"
        node = (data.get("series") or {}).get(security_id) or {}
        if node.get("turnoverFail"):
            raise MarketSourceError(str(node["turnoverFail"]))
        return [
            Turnover(_date(row["date"]), float(row["pct"]))
            for row in node.get("turnover") or []
            if start <= _date(row["date"]) <= end
        ]

    # --- 交易日历 ---

    def month(self, year: int, month: int) -> CalendarMonth:
        data = self._data()
        if data.get("calendarError"):
            raise MarketSourceError(str(data["calendarError"]))
        key = f"{year:04d}-{month:02d}"
        node = (data.get("calendarMonths") or {}).get(key)
        if node is None:
            raise MarketSourceError(f"夹具没有 {key} 的交易日历")
        if isinstance(node, dict) and "data" in node:
            return parse_calendar_month(node, year, month, self.source_id)
        return CalendarMonth(key, tuple(_date(day) for day in node), self.source_id)

    # --- 停复牌状态 ---

    def snapshot(self, *, for_date: date) -> StatusSnapshot:
        data = self._data()
        if data.get("statusError"):
            raise MarketSourceError(str(data["statusError"]))
        suspensions = tuple(
            Suspension(
                security_id=str(row["securityId"]),
                kind=str(row.get("kind") or "continuous"),
                start_date=_date(row["start"]),
                end_date=_date(row["end"]) if row.get("end") else None,
                reason=row.get("reason"),
                source=self.source_id,
            )
            for row in data.get("suspensions") or []
        )
        return StatusSnapshot(
            target_trade_date=for_date,
            source=self.source_id,
            calendar_source=self.source_id,
            covered_markets=tuple(data.get("coveredMarkets") or ("SH", "SZ")),
            uncovered_markets=tuple(data.get("uncoveredMarkets") or ("BJ",)),
            suspensions=suspensions,
            ok=True,
        )

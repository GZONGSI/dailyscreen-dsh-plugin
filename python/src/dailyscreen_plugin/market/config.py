"""Market 来源装配：生产链或固定样本，二选一显式配置。

生产链与 Lite 同口径：通达信原始日包＋新浪因子取日线（日更按跟踪范围取成员，
区间协议不可用才整包回退），腾讯真实换手率（东财备源），深交所完整自然月日历，
东方财富停复牌状态。固定样本来源走同一组 Interface，测试与回放不改变业务判断。
"""

from __future__ import annotations

from collections.abc import Callable
from contextlib import AbstractContextManager
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

from ..securities import Security
from .fixture_sources import FixtureSources
from .models import CalendarMonth, DailyCapture, MarketSourceError, StatusSnapshot, Turnover
from .security_sources import ListedSecuritiesSource
from .sources import (
    EastmoneyStatusSource,
    EastmoneyTurnoverSource,
    SzseCalendarSource,
    TdxDailySource,
    TencentTurnoverSource,
)


class DailySource(Protocol):
    source_id: str

    def batch_scope(self, securities: list[str]) -> AbstractContextManager[None]: ...

    def prepare(self, target, *, securities=None, force: bool = False, check_cancelled: Callable[[], None]) -> None: ...

    def fetch(self, *, code: str, exchange: str, start, end) -> DailyCapture: ...


class TurnoverSource(Protocol):
    source_id: str

    def turnover(self, *, code: str, exchange: str, start, end) -> list[Turnover]: ...


class CalendarSource(Protocol):
    source_id: str

    def month(self, year: int, month: int) -> CalendarMonth: ...


class StatusSource(Protocol):
    source_id: str

    def snapshot(self, *, for_date) -> StatusSnapshot: ...


class SecuritiesSource(Protocol):
    source_ids: dict[str, str]

    def security_list(self, exchange: str, *, check_cancelled: Callable[[], None]) -> list[Security]: ...


@dataclass(frozen=True)
class MarketSources:
    daily: DailySource
    turnover: TurnoverSource
    calendar: CalendarSource
    status: StatusSource
    label: str
    securities: SecuritiesSource | None = None


class CompositeTurnoverSource:
    """腾讯优先、东方财富备源；只有前一个来源失败或无数据时才请求下一个。"""

    source_id = "tencent.turnover|eastmoney.turnover"

    def __init__(self, sources: list[TurnoverSource]) -> None:
        self.sources = sources
        self.last_source = self.source_id

    def turnover(self, *, code: str, exchange: str, start, end) -> list[Turnover]:
        errors: list[str] = []
        for source in self.sources:
            try:
                points = source.turnover(code=code, exchange=exchange, start=start, end=end)
            except Exception as exc:  # 一个备源失败不应掩盖另一个来源的结果
                errors.append(f"{source.source_id}: {exc}")
                continue
            if points:
                self.last_source = source.source_id
                return points
        if errors:
            raise MarketSourceError("；".join(errors))
        return []


def build_sources(data_dir: Path, *, fixture: Path | None = None) -> MarketSources:
    if fixture is not None:
        sources = FixtureSources(fixture)
        return MarketSources(
            daily=sources,
            turnover=sources,
            calendar=sources,
            status=sources,
            label=str(fixture),
            securities=sources if sources.has_security_lists() else None,
        )
    return MarketSources(
        daily=TdxDailySource(data_dir / "market-cache"),
        turnover=CompositeTurnoverSource([TencentTurnoverSource(), EastmoneyTurnoverSource()]),
        calendar=SzseCalendarSource(),
        status=EastmoneyStatusSource(),
        label="tdx.raw+sina.qfq-factor / tencent.turnover / szse.monthList / eastmoney.stock_tfp",
        securities=ListedSecuritiesSource(),
    )

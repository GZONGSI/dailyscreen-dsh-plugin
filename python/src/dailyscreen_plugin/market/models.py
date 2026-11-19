"""Market 的统一业务类型与校验：来源适配只把供应商数据转成这些值。

单位约定（与 architecture 一致）：价格为元、成交量为手、成交额为元、换手率为
百分比数值；日期是 ISO `YYYY-MM-DD` 的 `date`，缺失保留 `None`，不用 0 填补。
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import date

ADJUST_QFQ = "qfq"
ADJUST_LABEL = "前复权"
PERIODS = ("day", "week", "month")
PERIOD_LABELS = {"day": "日", "week": "周", "month": "月"}

#: 首次保存的历史起点：与 Lite 当前生产链一致，2016-01-01 或上市日起。
HISTORY_START = date(2016, 1, 1)
#: 最近 N 个交易日必须有真实换手率，才把该股算作换手率已覆盖。
TURNOVER_WINDOW_DAYS = 20
#: 覆盖判定回看最近 N 个交易日：发现近期断档，又不逐股扫描全部历史。
RECENT_TRADE_DAYS = 20
#: 数据中心逐股状态与轮次逐股结果的单页上限；状态响应必须小于 JSONL 帧上限。
STATUS_STOCK_PAGE = 200
MAX_STATUS_STOCK_PAGE = 1000
UPDATE_ITEM_PAGE = 200
MAX_UPDATE_ITEM_PAGE = 1000
#: 单次图表读取的默认与最大根数（按所选周期聚合后的根数）。
SERIES_PAGE = 250
MAX_SERIES_PAGE = 1000
#: 单次统计允许的最大自然日跨度，避免一帧响应过大。
MAX_STAT_RANGE_DAYS = 3660

STATUS_UPDATED = "updated"
STATUS_PENDING = "pending"
STATUS_SUSPENDED = "suspended"
STATUS_UNCONFIRMED = "unconfirmed"

SUSPENSION_CONTINUOUS = "continuous"
SUSPENSION_INTRADAY = "intraday"
SUSPENSION_OTHER = "other"


class MarketDataError(ValueError):
    """行情数据或口径错误：来源失败、格式异常、覆盖不足都用它表达。"""


class MarketSourceError(MarketDataError):
    """外部来源调用失败（网络、协议、结构异常）；不得当作真实零结果。"""


@dataclass(frozen=True)
class Bar:
    """一根规范日线；`amount_yuan` 与换手率允许未知。"""

    security_id: str
    trade_date: date
    open: float
    high: float
    low: float
    close: float
    volume_lots: float
    amount_yuan: float | None = None
    turnover_pct: float | None = None

    def as_dict(self) -> dict[str, object]:
        return {
            "date": self.trade_date.isoformat(),
            "open": round(self.open, 4),
            "high": round(self.high, 4),
            "low": round(self.low, 4),
            "close": round(self.close, 4),
            "volumeLots": round(self.volume_lots, 2),
            "amountYuan": None if self.amount_yuan is None else round(self.amount_yuan, 2),
            "turnoverPct": None if self.turnover_pct is None else round(self.turnover_pct, 4),
        }


@dataclass(frozen=True)
class Factor:
    """复权因子；`trade_date` 是该因子生效的第一天。"""

    trade_date: date
    factor: float


@dataclass(frozen=True)
class Turnover:
    """真实历史日换手率（百分比数值，不是按当前股本估算）。"""

    trade_date: date
    pct: float


@dataclass(frozen=True)
class DailyCapture:
    """一次逐股原始行情抓取：未复权日线 + 兼容的因子序列 + 来源说明。"""

    bars: list[Bar]
    factors: list[Factor]
    source: str
    artifacts: dict[str, object]


@dataclass(frozen=True)
class CalendarMonth:
    month: str
    trade_dates: tuple[date, ...]
    source: str


@dataclass(frozen=True)
class Suspension:
    """停牌区间；只有连续停牌且区间覆盖目标日才豁免行情缺口。"""

    security_id: str
    kind: str
    start_date: date
    end_date: date | None
    reason: str | None = None
    source: str = ""

    def covers(self, day: date) -> bool:
        return self.start_date <= day and (self.end_date is None or day <= self.end_date)


@dataclass(frozen=True)
class StatusSnapshot:
    target_trade_date: date
    source: str
    calendar_source: str | None
    covered_markets: tuple[str, ...]
    uncovered_markets: tuple[str, ...]
    suspensions: tuple[Suspension, ...]
    ok: bool = True
    message: str | None = None


def validate_bars(bars: list[Bar], start: date, end: date) -> None:
    """逐根校验价格、量额与日期顺序；任何异常都按来源失败处理。"""
    previous: date | None = None
    for item in bars:
        numbers = (item.open, item.high, item.low, item.close, item.volume_lots)
        if not all(math.isfinite(number) for number in numbers):
            raise MarketDataError("日线含非有限数值")
        if (
            min(item.open, item.high, item.low, item.close) <= 0
            or item.volume_lots < 0
            or item.low > min(item.open, item.close)
            or item.high < max(item.open, item.close)
            or item.low > item.high
        ):
            raise MarketDataError("日线价格或成交量格式异常")
        if item.amount_yuan is not None and (
            not math.isfinite(item.amount_yuan) or item.amount_yuan < 0
        ):
            raise MarketDataError("日线成交额格式异常")
        if not start <= item.trade_date <= end:
            raise MarketDataError(f"日线日期 {item.trade_date} 越界（{start}..{end}）")
        if previous is not None and item.trade_date <= previous:
            raise MarketDataError("日线日期重复或乱序")
        previous = item.trade_date


def validate_turnover(points: list[Turnover], start: date, end: date) -> None:
    previous: date | None = None
    for point in points:
        if not math.isfinite(point.pct) or point.pct < 0:
            raise MarketDataError("换手率必须是非负有限百分比")
        if not start <= point.trade_date <= end:
            raise MarketDataError("换手率交易日越界")
        if previous is not None and point.trade_date <= previous:
            raise MarketDataError("换手率交易日重复或乱序")
        previous = point.trade_date


def month_key(day: date) -> str:
    return f"{day.year:04d}-{day.month:02d}"


def parse_day(text: str) -> date:
    try:
        return date.fromisoformat(text)
    except (TypeError, ValueError) as exc:
        raise MarketDataError(f"日期格式无效：{text!r}") from exc

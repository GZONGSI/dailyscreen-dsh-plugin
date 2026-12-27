"""前复权序列：通达信原始日线 × 新浪因子，锚定最新已保存交易日。

公式与 Lite 当前生产链一致（`raw_daily_quotes` 视图）：

    前复权价 = 原始价 × 锚点因子 / 该交易日生效因子

锚点是最后一根已保存日线所在区间因子的值，因此最新一根价格保持不变，历史价格
按之后发生的除权事件缩放。成交量和成交额不做价格换算；换手率单独保存与校验。
因子缺失覆盖、非有限或非正都属于口径错误，不能静默降级成不复权。
"""

from __future__ import annotations

import math
from bisect import bisect_right
from datetime import date

from .models import Bar, Factor, MarketDataError


def _validate_factors(factors: list[Factor]) -> None:
    previous = None
    for item in factors:
        if not math.isfinite(item.factor) or item.factor <= 0:
            raise MarketDataError("复权因子必须为正的有限数值")
        if previous is not None and item.trade_date <= previous:
            raise MarketDataError("复权因子日期重复或乱序")
        previous = item.trade_date


def _factor_on(factors: list[Factor], days: list, day) -> float:
    index = bisect_right(days, day) - 1
    if index < 0:
        raise MarketDataError(f"复权因子没有覆盖 {day} 之前的行情")
    return factors[index].factor


def ensure_covered(factors: list[Factor], first_bar: date) -> None:
    """复权因子必须覆盖第一根原始日线；缺失覆盖是口径错误，不能静默降级。"""
    if not factors:
        raise MarketDataError("已存行情缺少复权因子")
    if factors[0].trade_date > first_bar:
        raise MarketDataError("复权因子没有覆盖已存原始历史")


def qfq_ratio(factors: list[Factor], first: date, anchor_date: date):
    """全量 K 线与监控收盘序列共用同一个锚点和因子检查。"""
    _validate_factors(factors)
    ensure_covered(factors, first)
    days = [item.trade_date for item in factors]
    anchor = _factor_on(factors, days, anchor_date)
    return lambda day: anchor / _factor_on(factors, days, day)


def build_qfq(
    bars: list[Bar], factors: list[Factor], *, anchor_date=None
) -> list[Bar]:
    """把未复权日线转换为同一锚点的前复权序列；价格保留两位小数。

    `anchor_date` 是当前已保存序列的最新日期（默认最后一根请求日线）。分页读取
    与统计必须传入它，否则「看更早」或区间起点会换一个锚点，拼接出的图与最新价不一致。
    """
    if not bars:
        return []
    ratio_on = qfq_ratio(factors, bars[0].trade_date, anchor_date or bars[-1].trade_date)
    adjusted: list[Bar] = []
    for bar in bars:
        ratio = ratio_on(bar.trade_date)
        adjusted.append(
            Bar(
                security_id=bar.security_id,
                trade_date=bar.trade_date,
                open=round(bar.open * ratio, 2),
                high=round(bar.high * ratio, 2),
                low=round(bar.low * ratio, 2),
                close=round(bar.close * ratio, 2),
                volume_lots=bar.volume_lots,
                amount_yuan=bar.amount_yuan,
                turnover_pct=bar.turnover_pct,
            )
        )
    return adjusted

"""可以直接在工坊派生的读数。旧指标保留原公式和已准入的版本。"""

from . import indicators
from .studio_templates import param, field


def metric(
    key,
    name,
    question,
    names,
    meaning,
    readings,
    params=None,
    limits="按判定日向前取完整交易窗口。停牌、行情或复权缺失不跨日凑数。",
):
    return dict(
        id=key,
        kind="metric",
        name=name,
        keywords=[question, *names],
        meaning=meaning,
        params=params or {},
        limits=limits,
        readings=readings,
    )


def days(name="观察周期", default=20, low=1, high=250):
    return param(name, default, "交易日", low, high)


BUILTINS = [
    metric(
        "trendModel",
        "趋势拟合",
        "趋势稳不稳",
        ["斜率", "残差", "量能如何变化", "稳步上升"],
        "取 N 根前复权收盘对数，按交易日序号做带截距最小二乘回归。日斜率为 100×(exp(β)−1)，残差为均方根×100。",
        [
            field("slopePct", "日斜率", ["slope", "$n"]),
            field("residualPct", "残差波动率", ["residual", "$n"]),
            field("returnPct", "窗口首尾涨幅", ["windowReturn", "$n"]),
            field("ratio", "后半与前半均量之比", ["halfVolume", "$n"]),
        ],
        dict(n=days(low=2, high=512)),
        "含当日。奇数窗口量能舍去中间一日，原始成交量不足只影响量比。",
    ),
    metric(
        "priceCycle",
        "本轮回撤和修复",
        "调整有多深",
        ["前高", "修复进度", "本轮低点", "回撤修复"],
        "含当日窗口新高锁定前高，跟踪随后最低收盘。修复进度以原跌幅为分母，收复当天仍计算。",
        [
            field(k, name, ["cycle", k, "$h", "$limit"])
            for k, name in (
                ("peak", "前高"),
                ("peakDate", "前高日"),
                ("low", "低点"),
                ("lowDate", "低点日"),
                ("age", "调整天数"),
                ("depthPct", "回撤深度"),
                ("progressPct", "修复进度"),
            )
        ],
        dict(h=days("前高窗口", high=512), limit=days("最长调整周期", 60, high=512)),
        "以收盘为准。尚未回撤时无低点或进度，前史缺口可能使本轮无法确认。",
    ),
    metric(
        "priceChange",
        "区间涨跌幅",
        "选中后走得怎样",
        ["涨幅", "收益", "偏移"],
        "前复权收盘与 N 个交易日前比较。N 日涨跌幅使用 N+1 根，截止日可向前偏移。",
        [field("change", "涨跌幅", ["return", "$n", "$offset"])],
        dict(n=days(), offset=days("截止偏移", 0, 0)),
    ),
    metric(
        "priceRange",
        "区间回撤与反弹",
        "调整有多深",
        ["跌幅", "前高", "最低价", "反弹"],
        "按前复权收盘，最大回撤用非负值，距区间最高用非正值。从最低收盘反弹按最低价为分母。",
        [
            field("drawdown", "最大回撤", ["drawdown", ["close"], "$n"]),
            field("fromHigh", "距区间最高", ["fromHigh", ["close"], "$n"]),
            field("fromLow", "自低点反弹", ["fromLow", ["close"], "$n"]),
        ],
        dict(n=days()),
    ),
    metric(
        "windowVolume",
        "两段均量与量比",
        "量能如何变化",
        ["量价", "放量", "缩量", "成交量"],
        "近期原始成交量均值，除以不重叠的前一段均量。分母为零时量比未知。",
        [
            field("recent", "近期均量", ["volume", "$n", 0]),
            field("base", "此前均量", ["volume", "$m", "$n"]),
            field("ratio", "量比", ["div", ["read", "recent"], ["read", "base"]]),
        ],
        dict(n=days("近期窗口", 3), m=days("此前窗口", 10, high=512)),
    ),
    metric(
        "priceStats",
        "收盘分布",
        "趋势稳不稳",
        ["均值", "中位数", "标准差"],
        "按前复权收盘统计，包含当前交易日，波动用总体标准差。",
        [
            field(k, name, [k, ["close"], "$n"])
            for k, name in (
                ("mean", "均值"),
                ("median", "中位数"),
                ("std", "标准差"),
                ("min", "区间最低"),
                ("max", "区间最高"),
            )
        ],
        dict(n=days()),
    ),
    metric(
        "pickFacts",
        "入选记录",
        "为何进入研究范围",
        ["入选次数", "入选日", "业务起点"],
        "读取实际入选日，一日内重复导入同一证券只算一次。",
        [
            field("times", "截至当日入选次数", ["occurrences", "selected", ""]),
            field("today", "本日入选", ["event", "selected", ""]),
            field("price", "最近入选参照价", ["at", "selected", "", ["close"]]),
        ],
        limits="采用当时已记录的入选事实。非交易日顺延到下一交易日。",
    ),
    metric(
        "afterBusiness",
        "业务起点以来涨跌",
        "选中后走得怎样",
        ["暂不关注", "归类", "加入观察组", "入选"],
        "最近一次业务事件对应交易日的前复权收盘与今日比较。",
        [
            field(k, label + "以来", ["since", k, ""])
            for k, label in (("selected", "入选"), ("dismissed", "暂不关注"), ("joined", "入组"))
        ],
        limits="非交易日顺延。此前未发生、历史不完整或区间有缺口时未知。",
    ),
    metric(
        "priceBreak",
        "收盘突破",
        "今天首次发生了什么",
        ["新高", "新低", "突破", "首次"],
        "严格突破此前窗口的极值，窗口不含今天。进入时要求上一交易日明确未突破。",
        [
            field("high", "新高", ["gt", ["close"], ["shift", ["max", ["close"], "$n"], 1]]),
            field("low", "新低", ["lt", ["close"], ["shift", ["min", ["close"], "$n"], 1]]),
            field("enter", "首次创新高", ["enter", ["read", "high"]]),
        ],
        dict(n=days(high=512)),
    ),
]

BUILTIN_VERSIONS = {(d["id"], 1): d for d in BUILTINS}


def legacy_expr(x):
    if not isinstance(x, list):
        return ["close"] if x == "close" else "$N" if x == "N" else x
    op, *args = x
    if op == "ref":
        key, v, value, out = args
        return [op, key, v, out, {"N": legacy_expr(value)} if value is not None else {}]
    return ["shift" if op == "lag" else op, *map(legacy_expr, args)]


def catalog(conn):
    bank = BUILTIN_VERSIONS.copy()
    rows = indicators.load(conn)
    faults = {key for key, row in rows.items() if row["status"] == "fault"}
    paused = faults | indicators.affected(rows, faults) if faults else set()
    for key, row in rows.items():
        if row["kind"] != "indicator" or key in paused:
            continue
        d = row["definition"]
        converted = metric(
            key[0],
            d["name"],
            "已准入指标",
            d.get("aliases", []),
            d["meaning"],
            [field("value", d["name"], legacy_expr(d["formula"]))],
            {"N": days("窗口", d["window"], 2)} if "window" in d else {},
            d["limits"],
        )
        bank[key] = dict(converted, legacy=row["status"])
    return bank

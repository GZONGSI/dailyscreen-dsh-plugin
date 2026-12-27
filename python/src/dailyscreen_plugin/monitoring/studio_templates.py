"""工作台可直接拆装的示范定义。所有引用使用稳定的局部标识。"""


def param(label, default, unit, low=None, high=None, *, opened=True):
    return dict(
        label=label,
        default=default,
        unit=unit,
        min=low,
        max=high,
        integer=unit in ("交易日", "次"),
        open=opened,
    )


def field(key, name, expr, **options):
    return dict(id=key, name=name, expr=expr, **options)


def metric_ref(key, output, **bindings):
    """内置定义固定使用指标 v1，参数在规则编译时解析。"""
    return ["ref", key, 1, output, bindings]


def group(key, name, *conditions, mode="all"):
    return dict(id=key, name=name, mode=mode, conditions=list(conditions))


def rule(key, name, params, readings, groups, columns, sort, direction="asc", **options):
    values = dict(
        kind="rule",
        id=key,
        name=name,
        params=params,
        readings=readings,
        groups=groups,
        mode="all",
        signal=["enter", ["matched"]],
        public=[],
        labels=[],
        constraints=[],
        display=dict(columns=columns, sort=sort, direction=direction, chart=60),
    )
    return values | options


PULLBACK = rule(
    "pullback",
    "缩量回踩",
    dict(
        P=param("前期窗口", 20, "交易日", 1, 250),
        N=param("回踩周期", 3, "交易日", 1, 120),
        M=param("基准均量窗口", 10, "交易日", 1, 250),
        rise=param("前期涨幅", 15, "%"),
        floor=param("回踩下限", -6, "%", -100),
        ceiling=param("回踩上限", -3, "%", -100),
        ratio=param("缩量上限", 0.70, "倍", 0),
    ),
    [
        field("prior", "前期涨幅", metric_ref("priceChange", "change", n="$P", offset="$N")),
        field("pullback", "回踩幅度", metric_ref("priceChange", "change", n="$N", offset=0)),
        field("recent", "回踩均量", metric_ref("windowVolume", "recent", n="$N")),
        field("base", "此前均量", metric_ref("windowVolume", "base", n="$N", m="$M")),
        field("ratio", "回踩量比", ["div", ["read", "recent"], ["read", "base"]]),
    ],
    [
        group(
            "selection",
            "缩量回踩",
            field("up", "前期上涨", ["gt", ["read", "prior"], "$rise"]),
            field("dip", "适度回踩", ["between", ["read", "pullback"], "$floor", "$ceiling"]),
            field("shrink", "缩量", ["lt", ["read", "ratio"], "$ratio"]),
        )
    ],
    ["prior", "pullback", "ratio"],
    "ratio",
    constraints=[["floor", "lte", "ceiling"]],
    public=[
        field(
            "waiting",
            "等待缩量",
            ["all", ["test", "up"], ["test", "dip"], ["not", ["test", "shrink"]]],
            kind="state",
        ),
        field("enteredWaiting", "进入等待缩量", ["enter", ["public", "waiting"]], kind="event"),
    ],
)

TEMPLATES = [PULLBACK]

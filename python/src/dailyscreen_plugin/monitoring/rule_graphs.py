"""内置只读定义。和空白创建使用同一组读数、条件、公开项、分类与显示字段。"""

from . import builtin, parameters as p
from .studio_templates import param, field, group, rule, metric_ref


def fields(key):
    result = {}
    for id, default in builtin.DEFAULTS[key].items():
        label, unit, low, high = p.FIELDS[id]
        result[id] = dict(
            param(label, default, unit, low, high),
            exclusiveMin=id in p.POSITIVE,
            exclusiveMax=high is not None,
        )
    return result


def r(key):
    return ["read", key]


def public(state, event, expr):
    return [field("hit", state, ["matched"], kind="state"), field("signal", event, expr, kind="event")]


ENTER = ["enter", ["matched"]]
STEADY = rule(
    "steadyRise",
    "稳步上升",
    fields("steadyRise"),
    [
        field("slopePct", "日斜率", metric_ref("trendModel", "slopePct", n="$days")),
        field("residualPct", "残差波动率", metric_ref("trendModel", "residualPct", n="$days")),
        field("returnPct", "窗口涨幅", metric_ref("trendModel", "returnPct", n="$days")),
        field("volumeRatio", "前后半窗量比", metric_ref("trendModel", "ratio", n="$days")),
        field("streak", "连续符合", ["knownStreak", ["matched"]]),
    ],
    [
        group(
            "trend",
            "趋势与稳定性",
            field("slope", "稳步向上", ["gte", r("slopePct"), "$slopePct"]),
            field("residual", "波动受控", ["lte", r("residualPct"), "$residualPct"]),
        )
    ],
    ["residualPct", "slopePct", "returnPct", "volumeRatio", "streak"],
    "residualPct",
    labels=[
        field("quiet", "量缩", ["not", ["gte", r("volumeRatio"), "$shrink"]]),
        field("loud", "量增", ["gte", r("volumeRatio"), "$expand"]),
        field("flat", "量平", ["known", r("volumeRatio")]),
        field("unknown", "量能未知", ["not", ["known", r("volumeRatio")]]),
    ],
    constraints=[["shrink", "lt", "expand"]],
    public=public("稳步上升", "进入稳步上升", ENTER),
)


def volume_move():
    readings, groups = [], []
    for key, n, title, threshold in (("single", 1, "单日", "$singlePct"), ("pair", 2, "两日", "$pairPct")):
        change = key + "returnPct"
        multiple = key + "multiple"
        readings.extend(
            [
                field(change, title + "涨跌幅", metric_ref("priceChange", "change", n=n, offset=0)),
                field(multiple, title + "量比", metric_ref("windowVolume", "ratio", n=n, m="$baseDays")),
                field(
                    key + "Direction",
                    title + "方向",
                    ["if", ["gt", r(change), 0], ["text", "上涨"], ["text", "下跌"]],
                ),
            ]
        )
        groups.append(
            group(
                key,
                title + "价量配对",
                field(
                    key + "Price",
                    title + "有方向且达到幅度",
                    [
                        "require",
                        r(multiple),
                        ["all", ["ne", r(change), 0], ["gte", ["abs", r(change)], threshold]],
                    ],
                ),
                field(key + "Volume", title + "放量", ["gte", r(multiple), "$multiple"]),
            )
        )
    single, pair = ["group", "single"], ["group", "pair"]
    direction1, direction2 = r("singleDirection"), r("pairDirection")
    opposite = ["all", single, pair, ["ne", direction1, direction2]]
    readings.extend(
        [
            field(
                "direction",
                "达标方向（单日优先）",
                ["if", single, direction1, ["if", pair, direction2, ["text", "无"]]],
            ),
            field(
                "sortMultiple",
                "达标最大量比",
                ["greatest", ["if", single, r("singlemultiple"), 0], ["if", pair, r("pairmultiple"), 0]],
            ),
            field(
                "extreme",
                "区间位置",
                [
                    "if",
                    metric_ref("priceBreak", "high", n="$extremeDays"),
                    ["text", "新高"],
                    [
                        "if",
                        metric_ref("priceBreak", "low", n="$extremeDays"),
                        ["text", "新低"],
                        ["text", "区间内"],
                    ],
                ],
            ),
        ]
    )
    # 昨日未达标时方向为「无」。只达标两日时，从无或反向转为当前方向才提醒。
    signal = ["if", single, single, ["all", pair, ["flip", r("direction")]]]
    return rule(
        "volumeMove",
        "量价异动",
        fields("volumeMove"),
        readings,
        groups,
        ["singlereturnPct", "singlemultiple", "pairreturnPct", "pairmultiple", "extreme"],
        "sortMultiple",
        "desc",
        mode="any",
        signal=signal,
        public=public("量价异动", "异动信号", signal),
        labels=[
            field("upDown", "先涨后跌", ["all", opposite, ["eq", direction1, ["text", "下跌"]]]),
            field("downUp", "先跌后涨", opposite),
            field(
                "up",
                "上涨",
                [
                    "any",
                    ["all", single, ["eq", direction1, ["text", "上涨"]]],
                    [
                        "all",
                        ["not", ["all", ["known", single], single]],
                        pair,
                        ["eq", direction2, ["text", "上涨"]],
                    ],
                ],
            ),
            field("down", "下跌", ["matched"]),
        ],
    )


def drawdown():
    readings = [
        field(key, title, metric_ref("priceCycle", key, h="$peakDays", limit="$maxDays"))
        for key, title in (
            ("peak", "本轮前高"),
            ("peakDate", "前高日"),
            ("low", "本轮低点"),
            ("lowDate", "低点日"),
            ("age", "调整天数"),
            ("depthPct", "回撤深度"),
            ("progressPct", "修复进度"),
        )
    ]
    # 阶段是按进度划分的数值分类。与同一低点以来、昨日及更早的最大阶段比较。
    readings.extend(
        [
            field(
                "stage",
                "当前阶段",
                [
                    "if",
                    ["gt", r("depthPct"), 0],
                    [
                        "if",
                        ["gte", r("progressPct"), 100],
                        3,
                        [
                            "if",
                            ["gte", r("progressPct"), "$nearPct"],
                            2,
                            ["if", ["gte", r("progressPct"), "$reboundPct"], 1, 0],
                        ],
                    ],
                    0,
                ],
            ),
            field("prior", "低点以来昨日已达阶段", ["priorMax", r("stage"), r("lowDate")]),
            field("highestStage", "本轮已达阶段", ["greatest", r("stage"), r("prior")]),
        ]
    )
    groups = [
        group(
            "repair",
            "回撤与修复",
            field("depth", "达到回撤深度", ["gte", r("depthPct"), "$depthPct"]),
            field("repaired", "已开始修复", ["gt", r("stage"), 0]),
        )
    ]
    signal = ["all", ["matched"], ["gt", r("stage"), r("prior")]]
    return rule(
        "drawdownRepair",
        "回撤修复",
        fields("drawdownRepair"),
        readings,
        groups,
        ["progressPct", "depthPct", "age", "peak", "low", "highestStage"],
        "progressPct",
        "desc",
        constraints=[["reboundPct", "lt", "nearPct"]],
        signal=signal,
        public=public("回撤修复", "首次达到更高阶段", signal),
        labels=[
            field("stage" + str(i), name, ["eq", r("stage"), i])
            for i, name in enumerate(("未达初步反弹", "初步反弹", "接近前高", "收复前高"))
        ],
    )


BUILTIN = {d["id"]: d for d in (volume_move(), STEADY, drawdown())}


def legacy(row):
    """把旧规则的读数、原榜条件和门槛展开供研究与派生。旧发布仍按原有算法回读。"""
    from copy import deepcopy
    from . import creation, metric_catalog

    old = row["definition"]
    layout = old["display"]
    columns = [f"v{i}" for i in range(len(old["measures"]))]
    d = rule(
        old["id"],
        old["name"],
        {},
        [],
        [],
        [columns[i] for i in layout["columns"]],
        columns[layout["sort"]],
        layout["direction"],
    )
    d["display"]["chart"] = layout["chart"]
    if base := old["base"]:
        source = deepcopy(BUILTIN[base])
        d.update({k: source[k] for k in ("params", "readings", "groups", "constraints")})
        for k, value in (row.get("baseParams") or {}).items():
            if k in d["params"]:
                d["params"][k]["default"] = value
        if source["mode"] == "any":
            # 价量两支任一成立，再与原有的自定义组相交。每支仍是可编辑表达式。
            pairs = [
                field(g["id"], g["name"], ["all", *(c["expr"] for c in g["conditions"])]) for g in d["groups"]
            ]
            d["groups"] = [group("priceVolume", source["name"], *pairs, mode="any")]

            def remap(x):
                if not isinstance(x, list):
                    return x
                return ["test", x[1]] if x[0] == "group" else list(map(remap, x))

            for item in d["readings"]:
                item["expr"] = remap(item["expr"])
    units = []
    for i, m in enumerate(old["measures"]):
        k, offset = m.get("metric"), m.get("offset", 0)
        if k is None:
            name = m["ref"][1]
            expr = metric_catalog.legacy_expr(m["ref"])
            unit = "*"
        else:
            name, unit, _ = creation.METRICS[k]
            if k in ("return", "volume"):
                name += f" {m['window']} 日"
                expr = [k, m["window"], 0]
            elif k == "volumeRatio":
                expr = ["div", ["volume", 3, 0], ["volume", 10, 3]]
            elif k == "member":
                expr = ["if", ["member", m["groupId"]], 1, 0]
                unit = "*"
            elif k in ("imports", "dismissed"):
                expr = ["occurrences", "selected" if k == "imports" else k, ""]
                unit = "次"
            else:
                n = m["window"]
                expr = ["if", ["eq", ["count", ["gt", ["return", 1, 0], 0], n], n], 1, 0]
                unit = "*"
        d["readings"].append(field(columns[i], name, ["shift", expr, offset] if offset else expr))
        units.append(unit)
    conditions = []
    for i, (col, op, right) in enumerate(old["conditions"]):
        key = f"limit{i}"
        name = f"条件 {i + 1} · {creation.OPS[op]}"
        expression = "$" + key
        if isinstance(right, dict):
            expression = ["mul", r(columns[right["column"]]), expression]
            d["params"][key] = param(name + " 倍数", right["factor"], "倍")
        else:
            d["params"][key] = param(name + " 门槛", right, units[col])
        conditions.append(field(f"test{i}", name, [op, r(columns[col]), expression]))
    d["groups"].append(group("custom", old["name"], *conditions, mode=old["join"]))
    return d

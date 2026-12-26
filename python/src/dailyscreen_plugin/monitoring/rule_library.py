"""规则创造的只读目录。内置榜读取当前参数，已保存规则读取各自锁定的参数。"""

from . import builtin, indicators, parameters as p

# 专用读数由内置算法生成，不能把周期状态等当作可独立组合的辅助条件。
SPECIAL = {
    "multiple": ("放量倍数", "倍", "本窗口均量 ÷ 紧邻此前的基准均量",
                 "衡量单日或两日的成交量变化。基准为零时无法计算。"),
    "extreme": ("收盘新高新低", "分类", "收盘价严格高于此前最高收盘价或低于此前最低收盘价",
                "仅辅助标注，窗口不含当日，持平不算突破。"),
    "slope": ("趋势斜率", "%/日", "对前复权收盘价取自然对数，按交易日序号线性回归。日斜率 = 100 × (exp(β) − 1)",
              "β 为拟合直线的斜率，表示窗口内的日均趋势。需完整收盘序列。"),
    "residual": ("趋势残差波动率", "%", "100 × √(Σ(对数收盘价 − 拟合值)² ÷ 回归窗口)",
                 "衡量价格偏离趋势线的程度，数值越小越平稳，不年化。"),
    "halfVolume": ("前后半窗量比", "倍", "后半窗均量 ÷ 前半窗均量，奇数窗口略过中间日",
                   "仅用于量缩、平量、量增分类。缺量或前半窗均量为零时分类未知。"),
    "depth": ("回撤深度", "%", "100 × (前高 − 本轮最低收盘价) ÷ 前高",
              "衡量从已确认前高下跌的幅度，超过最长调整周期则重新寻找前高。"),
    "progress": ("修复进度", "%", "100 × (当前收盘价 − 本轮低点) ÷ (前高 − 本轮低点)",
                 "回撤达标后衡量已收复的跌幅，达到 100% 为收复前高。"),
}

USAGE = {
    "return": "衡量区间涨跌，1～250 个交易日，需额外一根起始收盘价。量价异动使用 1 日和 2 日。",
    "volume": "衡量日均交易量，窗口 1～250 个交易日。缺失或停牌时不补零。",
    "volumeRatio": "衡量短期缩量，固定近 3 日与此前 10 日。基准为零时不可计算。",
    "member": "指定一个观察组，按判定日还原成员。属于该组为 1，组历史不完整时未知。",
    "imports": "衡量反复入选程度，累计到判定日，同一天重复导入只计一次。",
    "dismissed": "查看截至判定日曾经暂不关注的次数，归类历史不完整时未知。",
    "rising": "判断连续 1～250 个交易日是否逐日严格上涨，全部满足为 1，平盘中断。",
}

MEASURES = {
    "volumeMove": ["return", "volume", "multiple", "extreme"],
    "steadyRise": ["slope", "residual", "volume", "halfVolume"],
    "drawdownRepair": ["depth", "progress"],
}


def conditions(key, values):
    if key == "volumeMove":
        return ("单日涨跌幅绝对值 ≥ {singlePct}% 或两日涨跌幅绝对值 ≥ {pairPct}%，"
                "同一窗口均量须 ≥ 此前 {baseDays} 日均量的 {multiple} 倍，平盘除外。"
                "此前 {extremeDays} 日新高新低仅作标注。").format(**values)
    if key == "steadyRise":
        return ("{days} 日趋势斜率 ≥ {slopePct}%/日，且趋势残差波动率 ≤ {residualPct}%。"
                "前后半窗量比 < {shrink} 为量缩，≥ {expand} 为量增，仅作分类。").format(**values)
    return ("以含当日在内 {peakDays} 日最高收盘价确认前高。在随后 {maxDays} 个交易日内，"
            "回撤 ≥ {depthPct}% 且修复进度 ≥ {reboundPct}% 时符合。"
            "达到 {nearPct}% 为接近前高，达到 100% 为收复前高。").format(**values)


SIGNALS = {
    "volumeMove": "单日达标即触发。仅两日达标时，首次或方向反转才触发，昨日优先取单日方向。",
    "steadyRise": "由不符合转为符合时触发，持续符合不重复触发。",
    "drawdownRepair": "本轮首次达到更高阶段时触发。出现更低收盘价后重新记阶段，收复前高结束本轮。",
}


def core(key, version, values):
    return dict(id=key, name=p.RULES[key][0], version=version, conditions=conditions(key, values),
                parameters=[dict(label=p.FIELDS[k][0], value=values[k], unit=p.FIELDS[k][1])
                            for k in builtin.DEFAULTS[key]])


def catalog(conn, rows, metrics):
    versions, config = p.get(conn)
    builtins = [dict(**core(k, versions[k], config[k]), enabled=config[k]["enabled"],
                     importDays=config[k]["importDays"], indicators=MEASURES[k], signal=SIGNALS[k])
                for k in p.RULES]
    profiles = {k: dict(name=name, unit=unit, formula=formula, meaning=meaning)
                for k, (name, unit, formula, meaning) in SPECIAL.items()}
    profiles.update({k: dict(name=name, unit=unit, formula=formula, meaning=USAGE[k])
                     for k, (name, unit, formula) in metrics.items()})

    rules = []
    for key, version in indicators.heads(rows).items():
        row = rows[key, version]
        d = row["definition"]
        if row["kind"] != "rule" or "measures" not in d:
            continue
        base = d["base"]
        locked = core(base, row.get("baseVersion"), row.get("baseParams") or builtin.DEFAULTS[base]) if base else None
        used = [*MEASURES.get(base, []), *(m["metric"] for m in d["measures"] if "metric" in m)]
        names = [profiles[k]["name"] for k in dict.fromkeys(used)]
        for m in d["measures"]:
            if "ref" in m:
                _, ref, v, _, _ = m["ref"]
                names.append(rows[ref, v]["definition"]["name"] + f" v{v}")
        rules.append(dict(definition=d, version=version, enabled=row["enabled"], verifiedAt=row["verifiedAt"],
                          explanation=row["report"]["conditions"], core=locked, importDays=config[key]["importDays"],
                          indicators=names, builtinIds=list(dict.fromkeys(used))))
    return dict(rules=rules, builtins=builtins, builtinIndicators=profiles)

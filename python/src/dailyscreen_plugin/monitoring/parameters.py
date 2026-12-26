"""每日规则的独立版本。工作台、业务计划、试算复用同一套参数校验。"""

from __future__ import annotations

import json
import math
import re
import sys
from datetime import date

from .. import policies
from ..domain import DomainError
from ..market import store as market
from ..market.calendar import latest_closed_trade_date
from ..timekit import BEIJING
from .builtin import DEFAULTS
from .models import invalid

CATALOG = "monitoring.daily.parameters"
PREVIEW = "monitoring.daily.preview"
APPLY = "monitoring.daily.apply"
TRIAL = "monitoring.daily.trial"
CONTROL = "monitoring.daily.control"

# 中文名、单位、含端点的最小值和最大值。None 为没有额外上限。
FIELDS = {
    "baseDays": ("基准均量窗口", "交易日", 1, None),
    "singlePct": ("单日涨跌幅下限", "%", 0, None),
    "pairPct": ("两日涨跌幅下限", "%", 0, None),
    "multiple": ("放量下限", "倍", 0, None),
    "extremeDays": ("新高新低窗口", "交易日", 1, None),
    "days": ("回归窗口", "交易日", 2, None),
    "slopePct": ("日斜率下限", "%", 0, None),
    "residualPct": ("残差波动上限", "%", 0, None),
    "shrink": ("量缩分界", "倍", 0, None),
    "expand": ("量增分界", "倍", 0, None),
    "peakDays": ("前高确认窗口", "交易日", 1, None),
    "maxDays": ("最长调整周期", "交易日", 1, None),
    "depthPct": ("回撤下限", "%", 0, 100),
    "reboundPct": ("初步反弹", "%", 0, 100),
    "nearPct": ("接近前高", "%", 0, 100),
}
POSITIVE = {"multiple", "shrink", "expand", "reboundPct", "nearPct", "depthPct"}
RULES = {
    "volumeMove": (
        "量价异动",
        "单日或两日 |收盘涨跌幅| 和窗口均量 / 此前基准均量同时达到下限，平盘不触发。新高新低仅辅助。",
        ["前复权收盘价", "原始成交量"],
    ),
    "steadyRise": (
        "稳步上升",
        "对 ln(收盘价) 回归，日斜率 100×(exp(β)−1)，残差波动 100×√(Σ残差²/N)。后半窗均量 / 前半窗均量只分类，量缩分界须低于量增分界。",
        ["前复权收盘价", "可选原始成交量"],
    ),
    "drawdownRepair": (
        "回撤修复",
        "回撤 100×(前高−低点)/前高，进度 100×(收盘−低点)/(前高−低点)。0 < 初步反弹 < 接近前高 < 收复前高（固定 100%）。",
        ["前复权收盘价", "前高与低点", "本轮已到达阶段"],
    ),
}


def defaults():
    return {k: dict(**values, enabled=True) for k, values in DEFAULTS.items()}


def specified_values(source, diff):
    """免二次确认只适用于本人原句能对上的数值。其他表达由本人看差异确认。"""
    if not diff:
        return False
    # 仅接受完整、无歧义的指令。不同字段复用同一数值也必须逐项明示。
    text = re.sub(r"\s+", "", source).replace("％", "%")
    text = re.sub(r"^请?(?:把|将)?(?:DailyScreen)?", "", text)
    text = re.sub(r"(?:[，,](?:立即生效|以后按此执行))?[。！!]?$", "", text)
    clauses = re.split(r"[，,、；;]", text)
    if len(clauses) != len(diff):
        return False
    for row in diff:
        field, key = row["field"], row["ruleKey"]
        if field == "enabled" or key not in RULES:
            return False
        label, unit, *_ = FIELDS[field]
        rule = RULES[key][0]
        name = "(?:残差)?波动(?:率)?上限" if field == "residualPct" else re.escape(label)
        suffix = "(?:交易)?日" if unit == "交易日" else unit
        pattern = rf"{rule}的?{name}(?:调(?:整)?为|改为|设为|设置为|改成|调到)?(\d+(?:\.\d+)?){suffix}"
        for clause in clauses:
            match = re.fullmatch(pattern, clause)
            if match and float(match[1]) == row["after"]:
                clauses.remove(clause)
                break
        else:
            return False
    return bool(re.search(r"调(?:整)?为|改为|设为|设置为|改成|调到", text))


def latest(conn, now):
    last = market.latest_trade_date(conn)
    if not last:
        return None
    months = market.calendar_months(conn)
    days = market.trade_dates(conn, end=date.fromisoformat(last))
    closed = latest_closed_trade_date(now.astimezone(BEIJING), days)
    return closed.isoformat() if closed and closed.isoformat()[:7] in months else None


def keys_for(payload, conn):
    from . import custom
    valid = DEFAULTS.keys() | custom.records(conn).keys()
    key = payload.get("ruleKey")
    changes = payload.get("changes")
    keys = list(changes) if isinstance(changes, dict) else []
    if "restore" in payload:
        keys = [key]
    if not keys or any(k not in tuple(valid) for k in keys) or (key is not None and keys != [key]):
        raise invalid("请指定要修改的榜单，恢复版本须指定单个榜单")
    return keys


def records(conn, key):
    """旧整批版本保留原编号。新记录的主键只用于排序，本榜版本在快照中。"""
    for row in conn.execute("SELECT * FROM daily_versions ORDER BY version DESC"):
        data = json.loads(row["config"])
        if "common" in data and key in data:
            yield row, row["version"], dict(data[key], **data["common"])
        elif data.get("ruleKey") == key:
            yield row, data["version"], data["values"]


def get(conn, version=None, *, day=None, key=None):
    if version is not None and (type(version) is not int or version < 1):
        raise invalid("版本必须为正整数")
    from . import custom
    archive = custom.records(conn)
    if key is not None and key not in (*DEFAULTS, *archive):
        raise invalid("请选择已保存的规则")
    config = defaults()
    versions = dict.fromkeys(DEFAULTS, 1)
    for k, chain in archive.items():
        if key and k != key:
            continue
        for v, row in chain.items():
            if (day and custom.effective(row) > day) or (version and version != v):
                continue
            config[k], versions[k] = custom.values(row), v
            break
        else:
            if version:
                raise invalid("找不到指定的参数版本")
            config[k], versions[k] = dict(custom.values(chain[1]), enabled=False), 1
    for k in ([key] if key in DEFAULTS else [] if key else DEFAULTS):
        if version == 1:
            continue
        for row, number, values in records(conn, k):
            if (day and row["effective"] > day) or (version and number != version):
                continue
            config[k], versions[k] = values, number
            break
        else:
            if version is not None:
                raise invalid("找不到指定的参数版本")
    if key:
        return {key: versions[key]}, {key: config[key]}
    return versions, config


def editable(config):
    return {key: {k: v for k, v in values.items() if k != "importDays"} for key, values in config.items()}


def enabled(config):
    return {
        k: {name: v for name, v in config[k].items() if name not in ("enabled", "importDays")}
        for k in config
        if config[k]["enabled"]
    }


def lookback(conn, *, reserve=False, exclude=()):
    _, config = get(conn)
    active = enabled(config)
    for key in exclude:
        active.pop(key, None)
    last = market.latest_trade_date(conn)
    days = policies.scope(conn, last).get("importDays") if last else None
    sizes = [(days or config[k].get("importDays", policies.DEFAULT_IMPORT_DAYS)) + 1 for k in active]
    if move := active.get("volumeMove"):
        sizes.extend([move["baseDays"] + 3, move["extremeDays"] + 1])
    if steady := active.get("steadyRise"):
        sizes.append(steady["days"] + 1)
    if repair := active.get("drawdownRepair"):
        # 多留一个调整周期，降低更早的前高压制局部高点所造成的歧义。
        sizes.append(repair["peakDays"] + repair["maxDays"] * (2 if reserve else 1))
    from . import custom
    for k, chain in custom.records(conn).items():
        if k in active:
            row = next(iter(chain.values()))
            sizes.append(row["report"]["minBars"] + 1)
            base = row.get("baseParams", {})
            sizes.extend([base.get("days", 0)+1, base.get("baseDays",0)+3, base.get("extremeDays",0)+1,
                          base.get("peakDays",0)+base.get("maxDays",0)*(2 if reserve else 1)])
    return max(sizes) if active else 0


def patch(config, changes):
    if not isinstance(changes, dict) or not changes:
        raise invalid("请提供规则及参数")
    out = editable(config)
    for key, values in changes.items():
        if key not in out or not isinstance(values, dict) or not values:
            raise invalid(f"未知规则或空参数 {key}")
        for field, value in values.items():
            if field == "importDays":
                raise invalid("请在插件设置的统计监控中调整导入股票跟踪期限")
            if field not in out[key]:
                raise invalid(f"未知参数 {key}.{field}")
            if field == "enabled":
                if type(value) is not bool:
                    raise invalid("启停值必须为布尔值")
            elif field.startswith("limit") and key not in DEFAULTS:
                if type(value) not in (int, float) or not abs(value) <= 1e12:
                    raise invalid("条件门槛或倍数超出允许范围")
            else:
                label, unit, low, high = FIELDS[field]
                if (
                    type(value) not in (int, float)
                    or abs(value) > sys.float_info.max
                    or not math.isfinite(value)
                    or unit == "交易日"
                    and type(value) is not int
                    or value < low
                    or field in POSITIVE
                    and value == 0
                    or high
                    and value >= high
                ):
                    raise invalid(f"{label}超出允许范围，请核对单位（{unit}）")
            out[key][field] = value
    if "steadyRise" in out and out["steadyRise"]["shrink"] >= out["steadyRise"]["expand"]:
        raise invalid("量缩分界必须小于量增分界")
    if "drawdownRepair" in out and out["drawdownRepair"]["reboundPct"] >= out["drawdownRepair"]["nearPct"]:
        raise invalid("初步反弹必须低于接近前高")
    return out


def preview(conn, payload):
    if set(payload) - {"ruleKey", "expectedVersions", "expectedVersion", "changes", "restore", "reason"} or ("changes" in payload) == (
        "restore" in payload
    ):
        raise invalid("只接受版本、变更或恢复目标及可选原因")
    from . import custom
    archive = custom.records(conn)
    keys = keys_for(payload, conn)
    current, all_config = get(conn)
    before = editable({k: all_config[k] for k in keys})
    expected = payload.get("expectedVersions")
    if expected is None:
        expected = {k: payload.get("expectedVersion") for k in keys}
    if (not isinstance(expected, dict) or set(expected) != set(keys)
            or any(type(expected[k]) is not int or expected[k] != current[k] for k in keys)):
        raise DomainError("state-conflict", "参数版本已变化，请刷新后重新预览")
    if not isinstance(payload.get("reason", ""), str):
        raise invalid("变更原因须为文本")
    if "restore" in payload:
        target = payload["restore"]
        if target is None:
            raise invalid("请指定恢复版本或 default")
        key = keys[0]
        if key in archive and target == "default":
            target = 1
        after = {key: defaults()[key]} if target == "default" else editable(get(conn, target, key=key)[1])
    else:
        after = patch(before, payload["changes"])
    diff = [
        dict(
            ruleKey=k,
            field=f,
            label=(RULES[k][0] if k in RULES else archive[k][current[k]]["definition"]["name"]) + " · " + (
                "启用" if f == "enabled" else FIELDS[f][0] if f in FIELDS else f"条件 {int(f[5:])+1} 门槛或倍数"),
            before=before[k].get(f),
            after=v,
        )
        for k, fields in after.items()
        for f, v in fields.items()
        if before[k].get(f) != v
    ]
    if "restore" in payload and key in archive:
        diff.append(dict(ruleKey=key, field="definition", label="规则定义", **{
            name: archive[key][v]["report"]["conditions"] for name, v in (("before", current[key]), ("after", target))}))
    versions = {k: current[k] for k in keys if before[k] != after[k] or "restore" in payload}
    return dict(versions=versions, config=after, diff=diff)


def catalog(conn, now, key=None):
    versions, config = get(conn, key=key)
    history = [dict(version=1, source="default", diff=[])]
    for row, number, _ in reversed(list(records(conn, key))) if key else []:
        diff = []
        for item in json.loads(row["diff"]):
            if item["ruleKey"] == "common":
                item.update(ruleKey=key, label=RULES[key][0] + " · 跟踪期限")
            if item["ruleKey"] == key:
                diff.append(item)
        history.append(dict(version=number, effectiveDate=row["effective"], createdAt=row["created_at"],
                            source=row["source"], reason=row["reason"], diff=diff))
    fields = {
        f: dict(
            label=label,
            unit=unit,
            min=low,
            max=high,
            exclusiveMin=f in POSITIVE,
            exclusiveMax=high is not None,
            integer=unit == "交易日",
        )
        for f, (label, unit, low, high) in FIELDS.items() if not key or f in config[key]
    }
    from . import custom
    rules = {k: dict(name=n, formula=formula, dependencies=deps) for k, (n, formula, deps) in RULES.items() if k in config}
    initial = defaults()
    for k, chain in custom.records(conn).items():
        if k not in config:
            continue
        row = chain[versions[k]]
        initial[k] = custom.values(chain[1])
        rules[k] = dict(name=row["definition"]["name"], formula=row["report"]["conditions"], dependencies=[])
        if key:
            fields.update(custom.fields(row))
            history = [dict(version=v, effectiveDate=custom.effective(r), createdAt=r["verifiedAt"],
                            source=r.get("source","creation"), reason=r.get("reason",r["report"]["conditions"]),
                            diff=r.get("diff", [])) for v,r in reversed(chain.items())]
    return dict(
        versions=versions,
        config=editable(config),
        defaults=editable({k: initial[k] for k in config}),
        fields=fields,
        **(dict(version=versions[key], history=history) if key else {}),
        latest=latest(conn, now),
        rules=rules,
    )

"""每日规则的整批版本。工作台、业务计划、试算复用同一套参数校验。"""

from __future__ import annotations

import json
import math
import re
import sys
from copy import deepcopy
from datetime import date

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
IMPORT_DAYS = 60

# 中文名、单位、含端点的最小值和最大值。None 为没有额外上限。
FIELDS = {
    "importDays": ("跟踪期限", "交易日", 1, None),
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
    "common": (
        "公共范围",
        "最近 N 个交易日有效导入与当日观察组成员的并集",
        ["有效导入", "观察关系", "交易日历"],
    ),
    "volumeMove": (
        "量价异动",
        "单日或两日 |收盘涨跌幅| 和窗口均量 / 此前基准均量同时达到下限。新高新低仅辅助。",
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
    return {
        "common": {"importDays": IMPORT_DAYS},
        **{key: dict(params, enabled=True) for key, params in DEFAULTS.items()},
    }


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
        if field == "enabled":
            return False
        label, unit, *_ = FIELDS[field]
        rule = RULES[key][0]
        name = "(?:残差)?波动(?:率)?上限" if field == "residualPct" else re.escape(label)
        if field == "importDays":
            rule, name = "(?:公共范围)?", "(?:跟踪)?期限"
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


def get(conn, version=None, *, day=None):
    sql = "SELECT version, config FROM daily_versions"
    if version is not None:
        if type(version) is not int or version < 1:
            raise invalid("版本必须为正整数")
        row = conn.execute(sql + " WHERE version=?", (version,)).fetchone()
        if not row and version != 1:
            raise invalid("找不到指定的参数版本")
    elif day:
        row = conn.execute(sql + " WHERE effective<=? ORDER BY version DESC LIMIT 1", (day,)).fetchone()
    else:
        row = conn.execute(sql + " ORDER BY version DESC LIMIT 1").fetchone()
    return (row[0], json.loads(row[1])) if row else (1, defaults())


def enabled(config):
    return {
        k: {name: v for name, v in config[k].items() if name != "enabled"}
        for k in DEFAULTS
        if config[k]["enabled"]
    }


def lookback(conn, *, reserve=False):
    _, config = get(conn)
    active = enabled(config)
    sizes = [config["common"]["importDays"] + 1]
    if move := active.get("volumeMove"):
        sizes.extend([move["baseDays"] + 3, move["extremeDays"] + 1])
    if steady := active.get("steadyRise"):
        sizes.append(steady["days"] + 1)
    if repair := active.get("drawdownRepair"):
        # 多留一个调整周期，降低更早的前高压制局部高点所造成的歧义。
        sizes.append(repair["peakDays"] + repair["maxDays"] * (2 if reserve else 1))
    return max(sizes) if active else 0


def patch(config, changes):
    if not isinstance(changes, dict) or not changes:
        raise invalid("请提供规则及参数")
    out = deepcopy(config)
    for key, values in changes.items():
        if key not in out or not isinstance(values, dict) or not values:
            raise invalid(f"未知规则或空参数 {key}")
        for field, value in values.items():
            if field not in out[key]:
                raise invalid(f"未知参数 {key}.{field}")
            if field == "enabled":
                if type(value) is not bool:
                    raise invalid("启停值必须为布尔值")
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
    if out["steadyRise"]["shrink"] >= out["steadyRise"]["expand"]:
        raise invalid("量缩分界必须小于量增分界")
    if out["drawdownRepair"]["reboundPct"] >= out["drawdownRepair"]["nearPct"]:
        raise invalid("初步反弹必须低于接近前高")
    return out


def preview(conn, payload):
    if set(payload) - {"expectedVersion", "changes", "restore", "reason"} or ("changes" in payload) == (
        "restore" in payload
    ):
        raise invalid("只接受版本、变更或恢复目标及可选原因")
    version, before = get(conn)
    if type(payload.get("expectedVersion")) is not int or payload["expectedVersion"] != version:
        raise DomainError("state-conflict", "参数版本已变化，请刷新后重新预览")
    if not isinstance(payload.get("reason", ""), str):
        raise invalid("变更原因须为文本")
    if "restore" in payload:
        target = payload["restore"]
        if target is None:
            raise invalid("请指定恢复版本或 default")
        after = defaults() if target == "default" else get(conn, target)[1]
    else:
        after = patch(before, payload["changes"])
    diff = [
        dict(
            ruleKey=k,
            field=f,
            label=RULES[k][0] + " · " + ("启用" if f == "enabled" else FIELDS[f][0]),
            before=before[k][f],
            after=v,
        )
        for k, fields in after.items()
        for f, v in fields.items()
        if before[k][f] != v
    ]
    return dict(version=version, config=after, diff=diff)


def catalog(conn, now):
    version, config = get(conn)
    history = [dict(version=1, source="default", diff=[])]
    for row in conn.execute("SELECT * FROM daily_versions ORDER BY version"):
        history.append(
            dict(
                version=row["version"],
                effectiveDate=row["effective"],
                createdAt=row["created_at"],
                source=row["source"],
                reason=row["reason"],
                diff=json.loads(row["diff"]),
            )
        )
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
        for f, (label, unit, low, high) in FIELDS.items()
    }
    return dict(
        version=version,
        config=config,
        defaults=defaults(),
        fields=fields,
        history=history,
        latest=latest(conn, now),
        rules={
            k: dict(name=n, formula=formula, dependencies=deps) for k, (n, formula, deps) in RULES.items()
        },
    )

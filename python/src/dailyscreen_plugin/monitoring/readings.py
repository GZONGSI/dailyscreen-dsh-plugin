"""统一读取已发布的判定依据。仅从当时保存的事实补齐旧记录，不查当前行情或规则。"""

import json

from . import technical

MOVE = {"up": "上涨", "down": "下跌", "upThenDown": "先涨后跌", "downThenUp": "先跌后涨"}
TREND = {"shrink": "量缩", "expand": "量增", "flat": "量平", "unknown": "量能未知"}
STAGES = ("未达初步反弹", "初步反弹", "接近前高", "收复前高")
UNITS = {
    "steadyRise": dict(slopePct="%", residualPct="%", returnPct="%", volumeRatio="倍", streak="交易日"),
    "drawdownRepair": dict(technical.CYCLE, stage="*", prior="*", highestStage="*"),
}


def column(custom, index):
    fields = custom["definition"].get("readings")
    return fields[index]["id"] if fields else f"v{index}"


def unit_name(unit):
    return {"ratio": "*", "yuan": "元"}.get(unit, unit)


def custom_readings(custom, values):
    result = {}
    for i, value in enumerate(values):
        unit = custom["fields"][i]["unit"]
        result[column(custom, i)] = {"unit": unit_name(unit), **value}
    return result


def load(raw, meta):
    return normalize(json.loads(raw), meta)


def normalize(row, meta):
    old = row.pop("measurements", None)
    if not old:
        row.setdefault("readings", {})
        return row

    params = meta["params"]
    key = row.get("ruleId", params.get("plan", {}).get("ruleId", meta["ruleKey"]))
    values = row.setdefault("readings", {})
    details = row.get("details", {})

    def add(name, value, unit, reason=None, start=None):
        if name not in values:
            values[name] = dict(value=value, unit=unit, start=start, end=meta["targetDate"], reason=reason)

    if "values" in old:
        custom = params["custom"]
        for name, value in custom_readings(custom, old["values"]).items():
            values.setdefault(name, value)
        row.setdefault("label", old.get("type"))
        row.setdefault("priorMatch", old.get("previous"))
        if "priorValues" in old:
            row.setdefault("priorReadings", custom_readings(custom, old["priorValues"]))
        if "tests" not in row and "checks" in old:
            row["tests"] = {f"test{i}": v for i, v in enumerate(old["checks"])}
    elif key == "volumeMove":
        label = MOVE.get(old.get("direction"))
        if label:
            row.setdefault("label", label)
        if "previousDirection" in old:
            details.setdefault("previousDirection", old["previousDirection"])
        multiples = []
        for window in ("single", "pair"):
            part = old.get(window, {})
            details.setdefault(window, {k: part[k] for k in ("matched", "reason", "status") if k in part})
            reason = part.get("reason")
            add(window + "returnPct", part.get("returnPct"), "%", reason)
            pct = values[window + "returnPct"]["value"]
            add(window + "multiple", part.get("multiple"), "倍", reason)
            direction = None if pct is None else "上涨" if pct > 0 else "下跌"
            add(window + "Direction", direction, "分类", reason)
            multiple = values[window + "multiple"]["value"]
            if details[window].get("matched") and multiple is not None:
                multiples.append(multiple)
        direction = {"先涨后跌": "下跌", "先跌后涨": "上涨"}.get(label, label)
        add("direction", "无" if row["matched"] is False else direction, "分类")
        add("sortMultiple", max(multiples, default=0 if row["matched"] is False else None), "倍")
        add("extreme", {"high": "新高", "low": "新低", "none": "区间内"}.get(old.get("extreme")), "分类")
    elif key in UNITS:
        if key == "steadyRise":
            row.setdefault("label", TREND.get(old.get("volumeClass")))
            if "exited" in old:
                row.setdefault("priorMatch", old["exited"])
        elif old.get("stage") is not None:
            row.setdefault("label", STAGES[old["stage"]])
        for name, unit in UNITS[key].items():
            if name in old:
                add(name, old[name], unit, old.get("streakGap") if name == "streak" else None, old.get("peakDate"))
        for name in ("intercept", "beta", "streakGap", "streakTruncated", "coverageFrom", "truncated"):
            if name in old:
                details.setdefault(name, old[name])
    if details:
        row["details"] = details
    return row


def same_legacy_results(conn, eid, meta, items):
    """旧方案的发布标识包含旧结构。只改存储格式时沿用原发布，避免多记一次更正。"""
    current = {row["securityId"]: row for row in items}
    for sid, raw in conn.execute("SELECT security_id,outcome FROM daily_outcomes WHERE evaluation_id=?", (eid,)):
        row = json.loads(raw)
        if sid not in current or "measurements" not in row:
            return False
        old = normalize(row, meta)
        new = current.pop(sid)
        for key in ("scope", "matched", "changed", "status", "reason", "priorMatch", "tests",
                    "details", "outputs", "previousPublic", "businessEvent", "evidence", "signal"):
            if old.get(key) != new.get(key):
                return False
        if old["matched"] and old.get("label") != new.get("label"):
            return False
        old["basis"].pop("seriesVersion", None)
        if old["basis"] != {k: v for k, v in new["basis"].items() if k != "seriesVersion"}:
            return False
        for key in ("readings", "priorReadings"):
            saved, fresh = old.get(key, {}), new.get(key, {})
            if saved.keys() != fresh.keys():
                return False
            for name, value in saved.items():
                if any(fresh[name].get(k) != v for k, v in value.items()):
                    return False
    return not current

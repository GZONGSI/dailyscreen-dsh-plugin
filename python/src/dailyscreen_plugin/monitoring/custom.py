"""自定义榜复用准入档案作为唯一版本链。计算前冻结依赖及两个交易日的业务事实。"""
from copy import deepcopy
from datetime import datetime
import json

from ..timekit import BEIJING
from . import builtin, creation, indicators, parameters as p


def records(conn):
    result = {}
    for key, v, raw in conn.execute(
        "SELECT id,version,body FROM indicator_versions WHERE json_type(body,'$.definition.measures')='array' "
        "ORDER BY id,version DESC"
    ):
        result.setdefault(key, {})[v] = json.loads(raw)
    return result


def effective(row):
    return row.get("effective", row["verifiedAt"][:10])


def freeze(conn, row, stamp, prior):
    now = datetime.fromisoformat(stamp).astimezone(BEIJING)
    row["effective"] = p.latest(conn, now) or now.date().isoformat()
    row.setdefault("importDays", prior.get("importDays", p.IMPORT_DAYS))
    row.setdefault("baseParams", prior.get("baseParams", {}))


def values(row):
    result = dict(enabled=row["enabled"], importDays=row.get("importDays", p.IMPORT_DAYS))
    for i, (_, _, right) in enumerate(row["definition"]["conditions"]):
        result[f"limit{i}"] = right["factor"] if isinstance(right, dict) else right
    return result


def definition(row, config):
    d = deepcopy(row["definition"])
    for i, clause in enumerate(d["conditions"]):
        value = config[f"limit{i}"]
        if isinstance(clause[2], dict):
            clause[2]["factor"] = value
        else:
            clause[2] = value
    return d


def revise(conn, key, version, config, source, reason, diff):
    rows = indicators.load(conn)
    old = rows[key, version]
    row = creation.rule_row(definition(old, config), rows, config["enabled"], existing=True)
    row.update(importDays=config["importDays"], baseParams=old.get("baseParams", {}),
               source=source, reason=reason, diff=diff)
    return row


def fields(row):
    d = row["definition"]
    result = {}
    for i, (column, op, right) in enumerate(d["conditions"]):
        m = d["measures"][column]
        factor = isinstance(right, dict)
        unit = creation.METRICS[m["metric"]][1] if "metric" in m else ""
        result[f"limit{i}"] = dict(label=f"条件 {i+1} {creation.OPS[op]} " + ("倍数" if factor else "门槛"),
                                   unit="倍" if factor else unit, min=-1e12, max=1e12,
                                   exclusiveMin=False, exclusiveMax=False, integer=False)
    return result


def capture(conn, versions, params):
    keys = params.keys() - builtin.DEFAULTS.keys()
    if not keys:
        return {}
    rows = indicators.load(conn)
    plans = {}
    for key in sorted(keys):
        row = rows[key, versions[key]]
        d = definition(row, params[key])
        fields = creation.validate(d, rows, existing=True)
        labels = []
        for m, (info, _) in zip(d["measures"], fields):
            label = info["name"]
            if info.get("window"):
                label += f" {info['window']} 日"
            if m.get("offset"):
                label += f"（截至 {m['offset']} 日前）"
            labels.append(dict(label=label, unit=info["unit"]))
        base = d["base"]
        base_params = row.get("baseParams") or builtin.DEFAULTS.get(base)
        meta = dict(name=d["name"], definition=d, fields=labels, display=d["display"],
                    formula=creation.explain(d, fields), baseParams=base_params)
        plans[key] = (meta, fields)
    return plans


def facts(conn, day, pool, warning):
    imports, dismissed = creation.business_facts(conn, day)
    return imports, dismissed, pool, warning


def evaluate(plan, sid, bars, snapshots, truncated, cache):
    meta, fields = plan
    d = meta["definition"]
    base = d["base"]
    results = []
    base_reason = None
    for offset, (imports, dismissed, pool, warning) in enumerate(snapshots):
        sample = bars[:-1] if offset else bars
        scope = pool.get(sid, {})
        groups = scope.get("groupIds", [] if not warning else None)
        facts = dict(imports=imports.get(sid, 0), groups=groups,
                     dismissed=None if scope.get("classificationGap") else dismissed.get(sid, 0))
        if offset not in cache:
            cache[offset] = creation.Series(b.close for b in sample)
        match = True
        if base:
            identity = (offset, base, tuple(sorted(meta["baseParams"].items())))
            if identity not in cache:
                cache[identity] = builtin.evaluate_rules(sample, {base: meta["baseParams"]}, truncated=truncated)[base]
            match = cache[identity]["matched"]
            if not offset and match is None:
                base_reason = cache[identity]["reason"]
        result = creation.evaluate(d, fields, sample, cache[offset], facts, match)
        results.append(result)
    today = results[0]
    previous = results[1]["matched"] if len(results) > 1 else None
    matched = today["matched"]
    signal = None if matched is None or (matched and previous is None) else matched and not previous
    reason = ("前值未知" if signal is None else "新进入" if signal else "持续符合") if matched else (
        "退出" if previous and matched is False else "未符合")
    if matched is None:
        reason = next((v["reason"] for v in today["values"] if v.get("reason")), base_reason or "内置条件依据不足")
    elif signal and any(m.get("metric") == "member" and results[1]["values"][i]["value"] == 0
                        and today["values"][i]["value"] == 1 for i, m in enumerate(d["measures"])):
        reason = "入组后新进入"
    return dict(matched=matched, changed=signal, status="evaluated" if matched is not None else
                "business" if "历史" in reason else "missing", reason=reason,
                measurements=dict(values=today["values"], checks=today["checks"], previous=previous,
                                  priorValues=results[1]["values"] if len(results) > 1 else [], type=d["display"]["type"]))

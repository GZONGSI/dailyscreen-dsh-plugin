"""按原定义辨认可分组的读数。值、单位、参数绑定均来自判定日，名称只作展示。"""

from bisect import bisect_right
from collections import defaultdict
from datetime import date
from math import isfinite
from statistics import quantiles

from . import daily
from .condition_statistics import definition
from .models import invalid


def numeric(value):
    return type(value) in (int, float) and isfinite(value)


def expressions(spec, plan):
    """解开读数引用，保留指标 ID、版本、输出、绑定参数和依赖。"""
    readings = {r["id"]: r["expr"] for r in spec.get("readings", [])}
    params = plan["params"]

    def resolve(expr):
        if isinstance(expr, str) and expr.startswith("$"):
            key = expr[1:]
            return ["param", key, params.get(key), spec.get("params", {}).get(key, {}).get("unit")]
        if isinstance(expr, dict):
            return {k: resolve(v) for k, v in expr.items()}
        if not isinstance(expr, list) or not expr:
            return expr
        if expr[0] == "read":
            return ["read", expr[1], resolve(readings.get(expr[1]))]
        if expr[0] in ("matched", "test", "group", "public"):
            return [expr, daily._digest([spec, params])]
        return [resolve(v) for v in expr]

    return resolve


def limits_for(spec, plan, key, unit):
    """只接纳与此读数直接比较的同单位常数或参数。绝对值等派生运算不能照搬门槛。"""

    def visit(expr):
        if not isinstance(expr, list) or not expr:
            return
        if expr[0] in ("gt", "gte", "lt", "lte", "eq", "ne", "between") and expr[1] == ["read", key]:
            for x in expr[2:]:
                if isinstance(x, str) and x.startswith("$"):
                    if spec.get("params", {}).get(x[1:], {}).get("unit") != unit:
                        continue
                    x = plan["params"].get(x[1:])
                if numeric(x):
                    yield x
        for arg in expr[1:]:
            yield from visit(arg)

    for group in spec.get("groups", []):
        for test in group["conditions"]:
            if not group.get("paused") and not test.get("paused"):
                yield from visit(test["expr"])


class ReadingTable:
    """保留分组所需的标量。成员证据仍按原评估或固定版本回读。"""

    def __init__(self):
        self.data = {}
        self.fields = {}
        self.versions = {}
        self.sorts = {}
        self.units = defaultdict(set)
        self.missing = defaultdict(set)

    def collect(self, plan, part, label, indices):
        v = plan["version"]
        if v not in self.versions:
            spec = definition(plan, part)
            self.versions[v] = (spec, plan)
            display = spec.get("display", {})
            self.sorts[v] = ("read:" + str(display.get("sort")), display.get("direction"))
            resolve = expressions(spec, plan)
            for source, prefix in (("readings", "read:"), ("public", "public:")):
                for row in spec.get(source, []):
                    key = prefix + row["id"]
                    col = self.fields.setdefault(key, dict(id=key, name=row["name"], signatures={}))
                    col["signatures"][v] = daily._digest(
                        [plan["ruleId"], row.get("kind"), resolve(row["expr"])]
                    )
        for sid, i in indices.items():
            item = part["rows"][sid]
            scope = item["scope"]
            data = self.data[i] = dict(state=scope["classification"], group=scope.get("groupIds"))
            for key, field in self.fields.items():
                if v not in field["signatures"]:
                    continue
                source, name = key.split(":", 1)
                if source == "public":
                    data[key] = item.get("public", {}).get(name)
                    self.units[key].add("是/否")
                else:
                    entry = item["readings"].get(name) or {}
                    if entry.get("unit"):
                        self.units[key].add(entry["unit"])
                        data[key] = entry.get("value")
                    if not entry or not entry.get("unit"):
                        self.missing[key].add(label)

    def columns(self):
        result = []
        for key, field in self.fields.items():
            sig = field["signatures"]
            units = self.units[key]
            unit = next(iter(units)) if len(units) == 1 else ""
            values = [row[key] for row in self.data.values() if row.get(key) is not None]
            reason = None
            if len(sig) != len(self.versions):
                reason = "部分版本没有此字段"
            elif len(set(sig.values())) > 1 or len(units) > 1:
                reason = "定义、参数或单位跨版不一致"
            elif not unit or not values:
                reason = "没有可用读数或单位"
            elif unit == "日期":
                reason = "日期仅供核对依据"
            elif any(numeric(v) for v in values) and not all(numeric(v) for v in values):
                reason = "留存读数类型不同"
            result.append(
                dict(
                    id=key,
                    name=field["name"],
                    unit=unit,
                    versions=sorted(sig),
                    numeric=not reason and all(numeric(x) for x in values),
                    reason=reason,
                    missing=sorted(self.missing[key]),
                )
            )
        return result

    def boundaries(self, key, unit):
        limits = set()
        for spec, plan in self.versions.values():
            limits.update(limits_for(spec, plan, key.split(":", 1)[1], unit))
        return sorted(limits)


def axis(table, col, indices, manual):
    key = col["id"]
    unit = col["unit"]
    if manual is not None:
        if not isinstance(manual, list) or not manual or not all(numeric(x) for x in manual):
            raise invalid("分组边界须为有限数值")
        bounds, source = sorted(set(manual)), "手动边界"
    else:
        bounds, source = table.boundaries(key, unit), "规则阈值"
        if not bounds:
            values = [table.data[i][key] for i in indices if numeric(table.data[i].get(key))]
            # 3.11 和 3.12 的 quantiles 需要两个样本。单值的三个分位点相同。
            bounds = sorted(set(quantiles(values, n=4, method="inclusive"))) if len(values) > 1 else values
            source = "可用读数四分位"
    labels = ["全部数值"]
    if bounds:
        labels = [f"< {bounds[0]}", *(f"[{a}, {b})" for a, b in zip(bounds, bounds[1:])), f"≥ {bounds[-1]}"]
    labels.append("缺值")
    bins = {}
    for i in indices:
        value = table.data[i].get(key)
        bins[i] = bisect_right(bounds, value) if numeric(value) else len(labels) - 1
    return dict(id=key, name=col["name"], unit=unit, bounds=bounds, source=source, labels=labels), bins


def breakdown(table, columns, samples, indices, options, cross, measure):
    if not isinstance(options, dict):
        raise invalid("请核对分组条件")
    numeric_fields = [c for c in columns if c["numeric"]]
    default = numeric_fields[0]["id"] if cross and numeric_fields else "kind"
    x = options.get("x", default)
    available = {c["id"]: c for c in columns if not c["reason"]}
    result = {}
    if x not in ("kind", "state", "group") and (not isinstance(x, str) or x not in available):
        x = default
        result["notice"] = "此区间无法使用原字段，请核对版本及留存读数。"
    result["field"] = x
    groups = defaultdict(list)
    if x in available and available[x]["numeric"]:
        info, xb = axis(
            table, available[x], indices, options.get("bounds") if x == options.get("x") else None
        )
        result["x"] = info
        for name in info["labels"]:
            groups[name] = []
        for i in indices:
            groups[info["labels"][xb[i]]].append(i)
        if cross and len(numeric_fields) > 1:
            other = next(c for c in numeric_fields if c["id"] != x)
            y = options.get("y", other["id"])
            if y != "" and isinstance(y, str):
                col = next((c for c in numeric_fields if c["id"] == y and y != x), other)
                info_y, yb = axis(table, col, indices, options.get("boundsY") if y == col["id"] else None)
                result["y"] = info_y
                cells = defaultdict(list)
                for i in indices:
                    cells[xb[i], yb[i]].append(i)
                result["cells"] = [
                    [measure(cells[a, b]) for b in range(len(info_y["labels"]))]
                    for a in range(len(info["labels"]))
                ]
    else:
        for i in indices:
            value = samples[i]["kind"] if x == "kind" else table.data[i].get(x)
            if isinstance(value, list):
                for gid in value or ["未观察"]:
                    groups[gid].append(i)
            else:
                label = (
                    "未知"
                    if value is None
                    else "是"
                    if value is True
                    else "否"
                    if value is False
                    else str(value)
                )
                groups[label].append(i)
    result["rows"] = [dict(name=name, measure=measure(ids)) for name, ids in groups.items()]
    return result


def periods(days, unit, selected, measure):
    if unit not in ("day", "week", "month"):
        raise invalid("请选择日、周或月")
    parts = defaultdict(list)
    for day in days:
        label = day["date"]
        key = (
            label
            if unit == "day"
            else label[:7]
            if unit == "month"
            else date.fromisoformat(label).isocalendar()[:2]
        )
        parts[key].append(day)
    rows = []
    for segment in parts.values():
        published = [r for r in segment if not r.get("missing")]
        rows.append(
            dict(
                start=segment[0]["date"],
                end=segment[-1]["date"],
                days=len(segment),
                covered=len(published),
                signals=sum(len(d["changed"]) for d in published),
                matches=sum(len(d["matched"]) for d in published),
                measure=measure([i for d in published for i in d[selected]]),
            )
        )
    return rows

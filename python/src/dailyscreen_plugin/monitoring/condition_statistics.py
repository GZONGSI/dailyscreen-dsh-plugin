"""区间条件分析只使用当时留存的逐项判断，试算单独核对两份名单。"""

from collections import defaultdict

from . import boards, daily, rule_graphs
from .statistics_window import difference


def definition(plan, part):
    return rule_graphs.BUILTIN.get(plan["ruleId"]) or part["params"].get("custom", {}).get("definition") or {}


def parameter_links(spec):
    """沿读数和指标参数绑定找到编辑入口。不从条件中文名推测门槛。"""
    sources = {}
    for name in ("readings", "public"):
        sources.update(
            {
                ("read" if name == "readings" else "public", r["id"]): r["expr"]
                for r in spec.get(name, [])
                if "expr" in r
            }
        )
    for group in spec.get("groups", []):
        sources["group", group["id"]] = [c["expr"] for c in group["conditions"]]
        for c in group["conditions"]:
            sources["test", c["id"]] = c["expr"]

    def visit(x, seen):
        if isinstance(x, str) and x.startswith("$"):
            yield x[1:]
        elif isinstance(x, dict):
            for value in x.values():
                yield from visit(value, seen)
        elif isinstance(x, list):
            if len(x) == 2 and all(isinstance(t, str) for t in x):
                key = tuple(x)
                if key in sources and key not in seen:
                    seen.add(key)
                    yield from visit(sources[key], seen)
            for value in x:
                yield from visit(value, seen)

    return {key: sorted(set(visit(expr, set()))) for key, expr in sources.items()}


class Conditions:
    def __init__(self, adjust):
        self.conditions = {}
        self.public = {}
        self.gaps = []
        self.adjust = adjust
        self.changes = defaultdict(list)
        self.before = []
        self.after = []

    def collect(self, plan, part, alternative, label, indices):
        spec = definition(plan, part)
        rows = {sid: part["rows"][sid] for sid in indices}
        version = plan["version"]
        identity = daily._digest([plan["ruleId"], plan["ruleVersion"], spec, plan["params"]])
        links = parameter_links(spec)
        active = [
            c["id"]
            for g in spec.get("groups", [])
            if not g.get("paused")
            for c in g["conditions"]
            if not c.get("paused")
        ]
        complete = {
            sid: row
            for sid, row in rows.items()
            if active and row["matched"] is not None and all(k in row.get("tests", {}) for k in active)
        }
        missing = sum(r["matched"] is not None for r in rows.values()) - len(complete)
        if missing:
            self.gaps.append(dict(date=label, version=version, count=missing))
        for c, near, passed, remaining in boards.condition_members(spec, complete):
            key = c["id"]
            group = self.conditions.setdefault(
                (identity, key),
                dict(
                    id=key,
                    name=c["name"],
                    versions=[],
                    params=links["test", key],
                    near=[],
                    passed=[],
                    remaining=[],
                ),
            )
            if version not in group["versions"]:
                group["versions"].append(version)
            for field, members in (("near", near), ("passed", passed), ("remaining", remaining)):
                group[field].extend(indices[sid] for sid in members)
        for row in spec.get("public", []):
            key = row["id"]
            group = self.public.setdefault(
                (identity, key),
                dict(
                    id=key,
                    name=row["name"],
                    kind=row["kind"],
                    versions=[],
                    hit=[],
                    miss=[],
                    unknown=[],
                ),
            )
            if version not in group["versions"]:
                group["versions"].append(version)
            for sid, item in rows.items():
                value = item.get("public", {}).get(key)
                group[{True: "hit", False: "miss", None: "unknown"}[value]].append(indices[sid])
        if alternative:
            for sid, idx in indices.items():
                a, b = rows[sid], alternative["rows"].get(sid)
                self.changes[difference(a, b)].append(idx)
                if a["matched"] is True:
                    self.before.append(idx)
                if b and b["matched"] is True:
                    self.after.append(idx)

    def report(self, measure, samples, mature):
        for group in self.conditions.values():
            for field in ("near", "passed", "remaining"):
                group[field] = measure(group[field])
        for group in self.public.values():
            for field in ("hit", "miss", "unknown"):
                group[field] = measure(group[field])
        result = dict(
            conditions=list(self.conditions.values()),
            public=list(self.public.values()),
            evidenceGaps=self.gaps,
        )
        if self.adjust is not None:
            keys = ("kept", "added", "removed", "neither", "unknown", "enteredScope", "leftScope")

            def compare(first=0, stop=None):
                def within(ids):
                    return measure(
                        ids if stop is None else [i for i in ids if first <= samples[i]["dayIndex"] < stop]
                    )

                return dict(
                    before=within(self.before),
                    after=within(self.after),
                    groups={k: within(self.changes[k]) for k in keys},
                )

            split = len(mature) // 2
            segments = []
            if split:
                for a, b in ((0, split), (split, len(mature))):
                    segments.append(
                        dict(
                            start=mature[a].isoformat(),
                            end=mature[b - 1].isoformat(),
                            days=b - a,
                            **compare(a, b),
                        )
                    )
            result["trial"] = dict(adjust=self.adjust, segments=segments, **compare())
        return result

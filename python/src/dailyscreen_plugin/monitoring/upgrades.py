"""在内存中替换所选方案的依赖。只在整批核对通过后写入新增的版本。"""

from copy import deepcopy
from datetime import date
import json

from ..domain import DomainError
from ..timekit import beijing_day, utc_stamp
from . import daily, history, hub, parameters as p, plan_runtime, studio, tracking_rules as tr
from .models import invalid
from .composition import parameters


def references(value, path=""):
    """遍历可组合表达式，返回可修改的引用和它在定义内的位置。"""
    if isinstance(value, list):
        if len(value) == 5 and value[0] == "ref":
            yield path, value
        else:
            for i, child in enumerate(value):
                yield from references(child, path + "/" + str(i))
    elif isinstance(value, dict):
        for k, child in value.items():
            yield from references(child, path + "/" + k)


def version_of(archive, key):
    return max((v for k, v in archive if k == key), default=0)


def accepted(field, value):
    try:
        parameters({"params": {"x": field}}, {"x": value})
        return True
    except DomainError:
        return False


class Upgrade:
    """一份方案的引用路径、兼容性与改绑。选中方案共享同一份待写的版本。"""

    def __init__(self, archive, target, bindings):
        self.archive = archive
        self.target = target
        self.bindings = bindings
        self.links = []
        self.issues = []
        self.rebindings = []

    def resolve(self, path, title, kind, key, choices, detail):
        if key in choices:
            return key
        replacement = self.bindings.get(path)
        location = dict(path=path, title=title, kind=kind, previous=key, detail=detail, choices=choices)
        if isinstance(replacement, str) and replacement in choices:
            self.rebindings.append(dict(location, value=replacement))
            return replacement
        self.issues.append(location)
        return None

    def params(self, path, title, old, new, values, sources=()):
        result = {}
        mapping = {}
        for key, value in values.items():
            field = old["params"][key]
            actual = [s[value[1:]] for s in sources] if isinstance(value, str) else [value]
            previous = "、".join(map(str, dict.fromkeys(actual)))
            options = {
                k: f["label"] + " · " + f["unit"]
                for k, f in new.get("params", {}).items()
                if f["unit"] == field["unit"]
                and all(accepted(f, v) for v in actual)
            }
            if key not in options:
                options["#default"] = "解除此绑定，采用新版默认值"
            new_key = self.resolve(
                path + "/params/" + key,
                title + " · " + field["label"],
                "param",
                key,
                options,
                f"旧值 {previous} {field['unit']}，新版参数已删除、单位变化或数值越界",
            )
            mapping[key] = new_key
            if new_key and new_key != "#default":
                if new_key in result:
                    raise invalid(title + " · 两个参数不能同时改绑到 " + new_key)
                result[new_key] = value
        return result, mapping

    def reading(self, path, title, key, old, new):
        unit = old.readings[key].unit
        choices = {
            k: new.sources["read"][k]["name"] + " · " + unit
            for k, n in new.readings.items()
            if n.unit == unit
        }
        return self.resolve(
            path,
            title,
            "reading",
            key,
            choices,
            old.sources["read"][key]["name"] + "（" + unit + "）已删除或单位变化",
        )

    def output(self, path, title, key, old, new):
        output = tr.outputs(old)[key]
        choices = {k: o["name"] for k, o in tr.outputs(new).items() if o["kind"] == output["kind"]}
        return self.resolve(
            path,
            title,
            "output",
            key,
            choices,
            "公开项「" + output["name"] + "」已删除或状态、事件类型发生变化",
        )

    def dependency(self, path, title, key, v, sources):
        d = self.archive[(key, v)]
        name = title + " → " + d["name"] + " v" + str(v)
        target, version = self.target
        if key == target:
            if v >= version:
                return v
            self.links.append(
                dict(
                    path=path,
                    title=name,
                    version=v,
                    id=key,
                    next=version,
                    changes=studio.changes(d, self.archive[self.target]),
                )
            )
            return version
        # 升级产生的新版本既要能独立编译，也要适用于每一层调用者的实际参数。
        sources = [parameters(d, {}), *sources]
        candidate = deepcopy(d)
        affected = False
        for where, ref in references(candidate):
            _, mid, prev, out, params = ref
            route = path + where
            label = name + " · " + field_label(d, where)
            child = self.archive[mid, prev]
            bound = [
                parameters(child, {k: s[x[1:]] if isinstance(x, str) else x for k, x in params.items()})
                for s in sources
            ]
            updated = self.dependency(route, label, mid, prev, bound)
            if updated == prev:
                continue
            affected = True
            old, new = self.archive[mid, prev], self.archive[mid, updated]
            ref[2] = updated
            ref[3] = self.reading(
                route + "/out",
                label + " · 指标输出",
                out,
                studio.Program(old, archive=self.archive),
                studio.Program(new, archive=self.archive),
            )
            ref[4], _ = self.params(route, label, old, new, params, sources)
        if not affected or self.issues:
            return v
        # 乙可以复用甲已确认的相同依赖，其他绑定需要独立的不可变版本。
        same = next(
            (n for (k, n), body in self.archive.items() if k == key and n > v and body == candidate), None
        )
        updated = same or version_of(self.archive, key) + 1
        if not same:
            studio.Program(candidate, archive=self.archive)
            self.archive[key, updated] = candidate
        self.links.append(
            dict(path=path, title=name, version=v, id=key, next=updated, changes=studio.changes(d, candidate))
        )
        return updated

    def replace(self, plan, events):
        for i, ref in enumerate([plan, *plan["stages"]]):
            if "ruleId" not in ref:
                continue
            key, v = ref["ruleId"], ref["ruleVersion"]
            if (key, v) not in self.archive:
                continue
            path = f"stage/{i}" if i else "plan"
            title = f"第 {i} 段 · " + ref["name"] if i else "日常判断"
            version = self.dependency(path, title, key, v, [ref["params"]])
            if version == v:
                continue
            ref["ruleVersion"] = version
            old = studio.Program(self.archive[key, v], ref["params"], self.archive)
            new = studio.Program(self.archive[key, version], archive=self.archive)
            params, mapping = self.params(path, title, old.d, new.d, ref["params"])
            ref["params"] = {**new.params, **params}
            if not i:
                for j, event in enumerate(events):
                    events[j] = self.output("events/" + event, "今日关注", event, old, new)
                trigger = plan.get("trigger")
                if trigger and trigger["kind"] == "output":
                    trigger["id"] = self.output("trigger", "自动发起", trigger["id"], old, new)
            for j, stage in enumerate(plan["stages"], 1):
                if i != j and (i or "ruleId" in stage):
                    continue
                for field, label in (("lock", "固定参照"), ("confirm", "确认"), ("invalidate", "失效")):
                    item = stage.get(field)
                    if not item:
                        continue
                    step = f"stage/{j}/" + field
                    place = f"第 {j} 段 · " + stage["name"] + " · " + label
                    if item.get("id"):
                        select = self.output if item["kind"] == "output" else self.reading
                        item["id"] = select(step + "/id", place, item["id"], old, new)
                    for prop in ("value", "offset", "days"):
                        value = item.get(prop)
                        if isinstance(value, str) and value.startswith("$"):
                            k = value[1:]
                            item[prop] = (
                                old.params[k] if mapping[k] in (None, "#default") else "$" + mapping[k]
                            )
        return self.links


def field_label(d, path):
    parts = path.strip("/").split("/")
    item = d
    label = "信号" if parts[0] == "signal" else "引用"
    for part in parts:
        item = item[int(part)] if isinstance(item, list) else item[part]
        if isinstance(item, dict) and "name" in item:
            label = item["name"]
    return label


def snapshot(conn, now, data):
    versions = list(
        map(tuple, conn.execute("SELECT id,MAX(version) FROM studio_versions GROUP BY id ORDER BY id"))
    )
    settings = list(map(tuple, conn.execute("SELECT id,body FROM hub_preferences ORDER BY id")))
    return daily._digest(
        [
            history.signature(conn, p.latest(conn, now)),
            versions,
            settings,
            data["id"],
            data["version"],
            data.get("planIds", []),
            data.get("bindings", {}),
        ]
    )


def verify(conn, now, data):
    if data.get("snapshot") != snapshot(conn, now, data):
        raise DomainError("state-conflict", "方案、依赖或核对依据已变化，请刷新并重新核对整批影响")


def prepare(core, now, data, *, commit=False):
    key, version = data.get("id"), data.get("version")
    selected = data.get("planIds", [])
    bindings = data.get("bindings", {})
    if (
        not isinstance(key, str)
        or type(version) is not int
        or not isinstance(selected, list)
        or not all(isinstance(k, str) for k in selected)
        or len(set(selected)) != len(selected)
        or not isinstance(bindings, dict)
        or not all(isinstance(b, dict) for b in bindings.values())
    ):
        raise invalid("请核对依赖、版本、勾选的方案和改绑项")
    if commit and not selected:
        raise invalid("请勾选本次需要升级的方案")
    with core.storage.transaction(read_only=True) as conn:
        if commit:
            verify(conn, now, data)
        archive = studio.load(conn)
        if (key, version) not in archive or version != version_of(archive, key):
            raise invalid("请选择已保存的最新定义，刷新后重新核对影响")
        latest = p.latest(conn, now)
        report = dict(
            snapshot=snapshot(conn, now, data), targetDate=latest, id=key, version=version, items=[]
        )
        catalog = hub.plans(conn)
        if set(selected) - catalog.keys():
            raise invalid("方案已变化，请刷新后重新核对")
        working = archive.copy()
        pools = {}
        captures = {}
        for pid, old in catalog.items():
            chosen = pid in selected
            if commit and not chosen:
                continue
            pending = working if chosen else archive.copy()
            change = Upgrade(pending, (key, version), bindings.get(pid, {}))
            row = conn.execute("SELECT body FROM hub_preferences WHERE id=?", (pid,)).fetchone()
            events = json.loads(row[0])["events"] if row else ["changed"]
            draft = deepcopy(old)
            item = dict(
                before=old,
                events=events,
                issues=change.issues,
                links=change.links,
                rebindings=change.rebindings,
            )
            try:
                if not change.replace(draft, events):
                    continue
                if not change.issues:
                    plan = hub.checked_plan(core, conn, draft, archive=pending)
                    item["after"] = plan
                    if latest:
                        day = date.fromisoformat(latest)
                        captures[pid] = [
                            plan_runtime.capture(conn, day, now, part, pools, archive=pending)
                            for part in (old, plan)
                        ]
            except DomainError as exc:
                item["error"] = str(exc)
            report["items"].append(item)
        if set(selected) - {r["before"]["id"] for r in report["items"]}:
            raise invalid("有勾选的方案未引用旧版本，请重新核对")
        if commit and any(r["issues"] or r.get("error") for r in report["items"]):
            raise invalid("所选方案仍有不兼容的引用，请改绑或取消选择")
    versions, config, release = {}, {}, []
    for item in report["items"]:
        pid = item["before"]["id"]
        if pid not in captures:
            continue
        before, after = captures[pid]
        plan = item["after"]
        was, rows = [plan_runtime.evaluate(inputs, ctx) for _, _, inputs, ctx in (before, after)]
        item.update(
            diff=hub.compare(was, rows),
            subjects=len(rows),
            matched=sum(r["matched"] is True for r in rows),
            changed=sum(r["changed"] is True for r in rows),
        )
        if plan["enabled"] and p.in_period(plan, latest):
            versions[pid] = plan["version"]
            config[pid] = hub.configuration(plan)
            release.append(after)
    prepared = None
    if commit and release:
        computed = daily.compute_config((versions, p.enabled(config), release))
        prepared = daily.publication(core.storage.connection, latest, computed, working)
    added = {kv: d for kv, d in working.items() if kv not in archive}
    return report, added, working, prepared


def publish(conn, now, source, data, prepared):
    report, added, archive, release = prepared
    verify(conn, now, data)
    stamp = utc_stamp(now)
    target = report["targetDate"]
    result = dict(definitions=[], plans=[], evaluations=[], effectiveDate=target or beijing_day(now))
    for (_, v), d in added.items():
        result["definitions"].append(studio.insert(conn, d, v, studio.Program(d, archive=archive), stamp))
    for item in report["items"]:
        plan = item["after"]
        conn.execute(
            "INSERT INTO plan_versions VALUES(?,?,?,?,?,?)",
            (plan["id"], plan["version"], result["effectiveDate"], daily._json(plan), stamp, source),
        )
        if item["rebindings"]:
            hub.preferences(conn, dict(id=plan["id"], events=item["events"]))
        result["plans"].append(plan)
    if release:
        result.update(daily.publish(conn, target, stamp, release, "parameters"))
    return result

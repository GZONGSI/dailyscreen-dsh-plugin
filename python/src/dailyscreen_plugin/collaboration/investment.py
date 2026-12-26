"""把工坊的一份已试算请求交给现有会话业务计划，不建立第二套写入路径。"""

from ..monitoring import daily, history, hub, parameters, studio, tracking, upgrades
from ..monitoring.models import invalid


QUERIES = {
    "savePlan": "previewPlan",
    "saveDefinition": "previewDefinition",
    "upgrade": "previewUpgrade",
    "startTrack": "previewTrack",
    "evaluate": "previewRun",
}


def objects(data):
    op = data.get("op")
    if op == "savePlan":
        plan = data.get("plan") or {}
        return [{"kind": "monitoring-rule", "id": plan.get("id") or "new:" + str(plan.get("name"))}]
    if op in ("saveDefinition", "upgrade"):
        key = (data.get("definition") or {}).get("id") or data.get("id")
        return [{"kind": "monitoring-definition", "id": key}] + [
            {"kind": "monitoring-rule", "id": pid} for pid in data.get("planIds", [])
        ]
    if op == "startTrack":
        return [{"kind": "tracking", "id": sid} for sid in (data.get("track") or {}).get("securityIds", [])]
    if op == "evaluate":
        return [{"kind": "monitoring-rule", "id": data.get("ruleKey")}]
    return []


def impact(core, item):
    data = item.get("request")
    if (
        set(item) != {"action", "request"}
        or not isinstance(data, dict)
        or not isinstance(data.get("op"), str)
        or data["op"] not in QUERIES
        or not data.get("snapshot")
    ):
        raise invalid("请先在投研中枢核对完整条件，提交同一次试算的请求与 snapshot")
    op = data["op"]
    fields = {
        "savePlan": {"plan", "targetDate"},
        "upgrade": {"id", "version", "planIds", "bindings"},
        "saveDefinition": {"definition", "version", "baseId", "baseVersion", "targetDate", "scope"},
        "startTrack": {"track", "overlap"},
        "evaluate": {"targetDate", "ruleKey"},
    }
    if set(data) - fields[op] - {"op", "snapshot"}:
        raise invalid("请核对操作和完整采用条件，不接受额外的范围或批准字段")
    options = {k: v for k, v in data.items() if k != "snapshot"}
    result = hub.query(core, dict(options, op=QUERIES[op]))
    if result["snapshot"] != data["snapshot"]:
        raise invalid("试算依据已变化，请重新核对")
    if op == "upgrade":
        selected = [r for r in result["items"] if r["before"]["id"] in data.get("planIds", [])]
        if not selected or any(r["issues"] or r.get("error") for r in selected):
            raise invalid("请选中需要升级的方案，先改绑或移出有冲突的方案")
        result["items"] = selected
    if op == "startTrack":
        result["overlap"] = data.get("overlap")
        result["included"] = list(tracking.included_members(result, result["overlap"]))
    if op in ("savePlan", "startTrack", "evaluate"):
        with core.storage.transaction(read_only=True) as conn:
            if op == "evaluate":
                result["plan"] = result["plan"] or hub.plans(conn).get(result["ruleKey"])
            subject = result.get("after") or result.get("batch") or result.get("plan")
            if subject:
                refs = [subject.get("binding", subject), *subject.get("stages", [])]
                keys = {(ref["ruleId"], ref["ruleVersion"]) for ref in refs if "ruleId" in ref}
                result["rules"] = [r for r in hub.rules(conn) if (r["id"], r["version"]) in keys]
                result["groups"] = hub.current_groups(conn)
    if op == "saveDefinition":
        result.pop("items", None)
        result["definition"] = data["definition"]
    if op == "savePlan" and not result["before"]:
        result["after"].pop("id", None)  # 新建方案在提交时分配永久身份。
    return dict(result, operation=op)


def ordinary(conn, data):
    """只放行一个名称明确、参数开放、其余字段完全不变的已有方案。"""
    draft = data["plan"]
    catalog = hub.plans(conn)
    old = catalog.get(draft.get("id"))
    if not old or dict(draft, params=old["params"]) != old:
        return []
    if sum(p["name"] == old["name"] for p in catalog.values()) != 1:
        return []
    r = next(r for r in hub.rules(conn) if (r["id"], r["version"]) == (old["ruleId"], old["ruleVersion"]))
    diff = []
    params = draft.get("params", {})
    if old["params"].keys() != params.keys():
        return []
    for k, before in old["params"].items():
        if params[k] == before:
            continue
        f = r["fields"][k]
        if f.get("open") is False or sum(x["label"] == f["label"] for x in r["fields"].values()) != 1:
            return []
        diff.append(
            dict(
                ruleKey=old["id"],
                planName=old["name"],
                field=k,
                fieldLabel=f["label"],
                unit=f["unit"],
                label=old["name"] + " · " + f["label"],
                before=before,
                after=params[k],
            )
        )
    return diff


def plan(core, conn, item):
    data = item["request"]
    op = data["op"]
    now = core._clock()
    command, args = hub.WRITE, data
    diff = []
    if op == "savePlan":
        signature = hub.snapshot(conn, now, data)
        diff = ordinary(conn, data)
    elif op == "saveDefinition":
        _, signature = studio.checked(conn, dict(data, now=now))
    elif op == "upgrade":
        signature = upgrades.snapshot(conn, now, data)
    elif op == "startTrack":
        signature = tracking.preview(core, conn, now, data["track"])["snapshot"]
    elif op == "evaluate":
        key = data["ruleKey"]
        stamp = history.signature(conn, parameters.latest(conn, now), [key])
        signature = daily._digest([stamp, data["targetDate"], key])
        command, args = daily.RUN, dict(ruleKey=key, targetDate=data["targetDate"])
    else:
        raise invalid("请重新核对投研操作")
    if data.get("snapshot") != signature:
        raise invalid("方案、行情、成员或依赖已变化，请重新试算并核对影响")
    return dict(
        item=item,
        before=dict(snapshot=signature),
        effect=dict(paramsDiff=diff),
        important=not bool(diff),
        key=["investment", op],
        command=command,
        args=args,
        objects=objects(data),
    )


def prepare_command(core, now, command, args):
    if command == daily.RUN:
        return daily.prepare_run(core.storage, now, args)
    if args.get("op") == "upgrade":
        return upgrades.prepare(core, now, args, commit=True)
    if args.get("op") == "savePlan":
        return hub.prepare(core, now, args)
    return None

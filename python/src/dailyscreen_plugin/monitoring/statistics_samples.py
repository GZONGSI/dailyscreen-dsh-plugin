"""同一次区间查询内的分组、样本筛选和原判定回读。"""

from . import boards
from .models import invalid


def measure_groups(samples, paths, selections):
    from .board_statistics import summarize

    def measure(indices):
        key = str(len(selections))
        selections[key] = indices
        stats = summarize([paths[i] for i in indices if i in paths])
        stats.pop("samples")
        return dict(
            stats, group=key, total=len(indices), securities=len({samples[i]["securityId"] for i in indices})
        )

    return measure


def register(session, result):
    """旧的概览、分组和新分析都只在同一份快照内选取成员。"""
    groups = session["groups"] = result.pop("selections")
    session["ranked"] = set(result.pop("ranked", []))
    session["primary"] = result["primary"]
    session["adjust"] = result.get("trial", {}).get("adjust")
    session["events"][result["primary"]].update(result.pop("paths"))
    days = [d for d in result["days"] if not d.get("missing")]
    for field in ("subjects", "assessed", "matched", "changed"):
        groups[field] = [i for d in days for i in d[field]]
        for day in days:
            groups[day["date"] + ":" + field] = day[field]
    for day in days:
        for name, ids in day["parts"].items():
            groups[day["date"] + ":kind:" + name] = ids
    groups["repeat"] = result["repeat"]
    for label, subgroups in result["groups"].items():
        for name, ids in subgroups.items():
            groups[label + ":" + name] = ids
    for h, column in result["performance"].items():
        for field in ("valid", "relativeIds", "excludedIds"):
            groups[f"{h}:{field}"] = column[field]


def sample_page(session, payload):
    key = payload["group"]
    horizon = payload.get("horizon", session.get("primary"))
    query = payload.get("search", "")
    day = payload.get("date", "")
    status = payload.get("validity", "")
    offset = payload.get("offset", 0)
    if (
        not isinstance(key, str)
        or key not in session.get("groups", {})
        or type(horizon) is not int
        or horizon not in session["events"]
        or not isinstance(query, str)
        or not isinstance(day, str)
        or status not in ("", "valid", "pending", "missing", "unknown")
        or type(offset) is not int
        or offset < 0
    ):
        raise invalid("请核对样本分组、筛选和页码")
    query = query.strip().casefold()
    samples, events = session["samples"], session["events"][horizon]
    found = []
    valid = 0
    for i in session["groups"][key]:
        s = samples[i]
        if day and s["date"] != day or query not in (s["securityId"] + s["name"]).casefold():
            continue
        event = events.get(i)
        state = (
            "unknown"
            if not event
            else "valid"
            if "returnPct" in event
            else "pending"
            if event["excluded"] == "未到期"
            else "missing"
        )
        if status and state != status:
            continue
        valid += state == "valid"
        found.append(i)
    if key not in session.get("ranked", ()):
        found.sort(
            key=lambda i: (
                "returnPct" not in events.get(i, {}),
                -samples[i]["dayIndex"],
                samples[i]["securityId"],
            )
        )
    return dict(
        total=len(found),
        valid=valid,
        rows=[dict(samples[i], index=i, event=events.get(i)) for i in found[offset : offset + 50]],
    )


def read_evidence(core, session, sample, key, source, *, allow_outside=False):
    """历史只回到原发布。回算在读取前后都核对输入，完整名单对照允许单侧范围外。"""
    from .board_statistics import check_snapshot

    query = dict(ruleKey=key, targetDate=sample["date"], slice="focus", focus=sample["securityId"])
    if source["evaluationId"]:
        query["evaluationId"] = source["evaluationId"]
    else:
        check_snapshot(core, session["signature"])
        query["version"] = source["version"]
    result = dict(before=boards.read(core, boards.BOARD, query))
    if session.get("adjust") is not None:
        result["after"] = boards.read(core, boards.BOARD, dict(query, adjust=session["adjust"]))
    if "version" in query:
        check_snapshot(core, session["signature"])
    for side in result.values():
        if not side["meta"] or (not allow_outside and not side["items"]):
            raise invalid("原判定依据不可用，请重新查询")
    # 只返回当前股票采用的判定和方案，避免同时传回其他证券的缺口、图表目录和订阅。
    return {name: {k: side[k] for k in ("targetDate", "items", "meta")} for name, side in result.items()}


def proof(core, session, index):
    if type(index) is not int or not 0 <= index < len(session["samples"]) or not session["ruleKey"]:
        raise invalid("请选择本次统计中的样本")
    sample = session["samples"][index]
    return read_evidence(core, session, sample, session["ruleKey"], sample)

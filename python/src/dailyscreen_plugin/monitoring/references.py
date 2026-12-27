"""使用已有会话引用保存业务对象，不把引用当成执行命令或证券授权。"""

from datetime import date

from . import boards, daily, history, parameters as p, tracking
from .models import invalid, normalize_date


def capture_replay(conn, now, key, options):
    if not isinstance(options, dict) or options.get("kind") not in ("result", "review") or options.get("evaluationId"):
        return None
    ids = options.get("securityIds")
    if not isinstance(ids, list) or not ids or not all(isinstance(s, str) and s for s in ids):
        raise invalid("请选择需要引用的实际成员")
    if type(options.get("version")) is not int:
        raise invalid("请选择方案版本和当日样本")
    day = normalize_date(options.get("targetDate"), "判定日")
    versions, config = p.get(conn, options["version"], key=key)
    if options.get("adjust"):
        config = p.patch(config, {key: options["adjust"]}, conn=conn)
    config[key]["enabled"] = True
    stamp = history.signature(conn, p.latest(conn, now), [key])
    return stamp, key, daily.capture_config(conn, day, now, versions, config, allowed=set(ids))


def replay(captured):
    stamp, key, inputs = captured
    versions, params, _, results = daily.compute_config(inputs)
    return stamp, dict(version=versions[key], params=params[key], rows={r["securityId"]: r for r in results[key]})


def freeze(conn, now, key, options, prepared):
    if not isinstance(options, dict):
        raise invalid("请指定投研对象和采用条件")
    kind = options.get("kind")
    if kind == "plan":
        from .hub import plans

        plan = plans(conn).get(key)
        if not plan or plan["version"] != options.get("version"):
            raise invalid("方案版本已变化，请刷新后重新附上")
        return dict(plan=plan)
    day = normalize_date(options.get("targetDate"), "判定日")
    ids = options.get("securityIds")
    if not isinstance(ids, list) or not ids or not all(isinstance(s, str) for s in ids):
        raise invalid("请选择需要引用的实际成员")
    if kind == "track":
        batch = tracking.get(conn, key)
        rows = {}
        for _, sid, step in tracking.through_outcome(tracking.steps(conn, day, key)):
            if sid in ids:
                rows.setdefault(sid, []).append(step)
        if set(ids) != rows.keys():
            raise invalid("跟踪在判定日没有相应记录")
        batch["securityIds"] = list(dict.fromkeys(ids))
        if batch.get("origin"):
            batch["origin"] = {sid: batch["origin"][sid] for sid in ids}
        return dict(batch=batch, timeline=rows)
    version = options.get("version")
    if kind not in ("result", "review") or type(version) is not int:
        raise invalid("请选择方案版本和当日样本")
    if eid := options.get("evaluationId"):
        frame = boards.published(conn, date.fromisoformat(day), eid, key).get(key)
        if not frame or frame["version"] != version or options.get("adjust"):
            raise invalid("找不到与所选条件一致的原发布")
    else:
        stamp, frame = prepared
        history.verify_inputs(conn, now, stamp, [key])
    if set(ids) - frame["rows"].keys():
        raise invalid("所选样本与当日范围不符，请刷新后重新附上")
    fields = ("matched", "changed", "reason", "public", "readings", "label", "details", "scope")
    return dict(
        plan=boards.original_plan(key, frame),
        rows={sid: {k: row[k] for k in fields if k in row} for sid in ids for row in (frame["rows"][sid],)},
    )

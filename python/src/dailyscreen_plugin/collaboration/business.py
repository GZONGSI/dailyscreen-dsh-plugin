"""会话模式与一次性业务计划。预览和提交运行同一领域命令。"""
from __future__ import annotations

import json
import uuid

from .. import policies
from ..classification.models import TARGET_STATES
from ..domain import DomainError, request_fingerprint
from ..monitoring import creation, indicators, parameters
from ..request_context import current_context
from ..timekit import utc_stamp
from . import store, history, investment
from .models import invalid

MODES = ("read", "smart", "auto")
IMPORTANT = {"note.delete", "group.delete"}
ACTIONS = {*TARGET_STATES, "investment", "custom", "indicator", "parameters", "join", "leave", "star", "note.create", "note.update",
           "note.delete", "group.create", "group.rename", "group.delete"}


def required(data, name):
    value = data.get(name)
    if not isinstance(value, str) or not value.strip():
        raise invalid(f"请明确 {name}")
    return value.strip()


def needs_owner(mode, intent, count, important):
    if not count:
        return False
    if mode == "read":
        raise invalid("只读研究不允许变更业务记录")
    return important or count > 50 or mode == "smart" and (intent == "choose" or count > 10)


def one(conn, sql, key):
    row = conn.execute(sql, (key,)).fetchone()
    if row is None:
        raise invalid(f"对象 {key} 不存在，请重新核对")
    return dict(row)


def group(conn, gid):
    return one(conn, "SELECT group_id,name,revision FROM observation_groups WHERE group_id=?", gid)


def facts(conn, item):
    """只固定本操作涉及的业务版本、原值和关联对象。"""
    action = item["action"]
    if action == "parameters":
        keys = parameters.keys_for(item, conn)
        versions, config = parameters.get(conn)
        return dict(versions={k: versions[k] for k in keys}, config={k: config[k] for k in keys})
    if action == "group.create":
        return {"exists": bool(conn.execute("SELECT 1 FROM observation_groups WHERE name=?",
                                            (required(item, "name"),)).fetchone())}
    if action in ("group.rename", "group.delete"):
        gid = required(item, "groupId")
        result = group(conn, gid)
        if action == "group.delete":
            result["members"] = [dict(row) for row in conn.execute(
                "SELECT m.*,c.state,c.revision FROM observation_memberships m LEFT JOIN candidates c "
                "ON m.security_id=c.security_id WHERE m.group_id=? ORDER BY m.security_id", (gid,))]
        return result
    if action in ("note.update", "note.delete"):
        return one(conn, "SELECT note_id,security_id,body,revision FROM notes WHERE note_id=?", required(item, "noteId"))
    sid = required(item, "securityId")
    if action == "note.create":
        return {"security_id": sid}
    result = one(conn, "SELECT candidate_id,security_id,state,revision FROM candidates WHERE security_id=?", sid)
    if action in ("join", "leave", "star"):
        result["group"] = group(conn, required(item, "groupId"))
        result["members"] = [dict(row) for row in conn.execute(
            "SELECT m.*,g.revision FROM observation_memberships m JOIN observation_groups g USING(group_id) "
            "WHERE m.security_id=? ORDER BY m.group_id", (sid,))]
    return result


def prepare(core, conn, item, sid=None):
    """将受限工具参数投影为已核验的命令。绝不接受外部命令名、版本或批准位。"""
    if not isinstance(item, dict) or not isinstance(item.get("action"), str) or item["action"] not in ACTIONS:
        raise invalid("不支持的业务动作")
    if any(k in item for k in ("mode", "actor", "approved", "expectedRevision", "expectedVersion", "expectedVersions")):
        raise invalid("模型不能填写批准、身份、模式或版本")
    action = item["action"]
    if action == "investment":
        return investment.plan(core,conn,item)
    if action == "custom":
        if isinstance(item.get("rule"), dict) and item["rule"].get("version"):
            raise invalid("请在策略工坊派生原规则并明确选择采用的方案")
        return creation.plan(core, conn, item, sid)
    if action == "indicator":
        result = indicators.plan(conn, item, core._clock())
        if result and any("measures" in row["definition"] for _, _, row in result["args"].get("batch", [])):
            raise invalid("旧版全量同步已停用，请在策略工坊选择需要升级的方案")
        return result
    before = facts(conn, item)
    sid = before.get("security_id")
    if sid and item.get("securityId", sid) != sid:
        raise invalid("笔记与证券身份不一致")
    gid = item.get("groupId")
    effect = {}
    important = action in IMPORTANT
    key = [action, sid]
    if action == "parameters":
        args = {k: v for k, v in item.items() if k != "action"}
        args["expectedVersions"] = before["versions"]
        diff = parameters.preview(conn, args)["diff"]
        if not diff and "restore" not in args:
            return None
        return dict(item=item, before=before, effect=dict(diff=diff), important="restore" in args or any(k not in parameters.DEFAULTS for k in before["versions"]) or
                    any(d["field"] == "enabled" for d in diff), key=["parameters"], command=parameters.APPLY,
                    args=args, objects=[{"kind": "monitoring-rule", "id": k} for k in sorted({d["ruleKey"] for d in diff})]
                    or [{"kind": "monitoring-rule", "id": item["ruleKey"]}])
    if action in TARGET_STATES:
        if before["state"] == TARGET_STATES[action]:
            return None
        name = "candidate.act"
        key = ["candidate", sid]
        args = {"action": action, "items": [{"candidateId": before["candidate_id"],
                                            "expectedRevision": before["revision"]}]}
    elif action in ("join", "leave", "star"):
        key = ["member", gid, sid]
        members = {m["group_id"]: m for m in before["members"]}
        member = members.get(gid)
        if action == "star":
            if not member or not isinstance(item.get("starred"), bool):
                raise invalid("请核对组内成员及星标目标")
            if bool(member["starred"]) == item["starred"]:
                return None
            name = "observation.star.set"
            args = {"groupId": gid, "securityId": sid, "starred": item["starred"],
                    "expectedRevision": before["group"]["revision"]}
        else:
            if action == "leave" and not member:
                return None
            if action == "join" and member and before["state"] == "observed":
                return None
            important = bool(action == "leave" and not member["created_at"])
            name = "observation.observe" if action == "join" else "observation.leave"
            revisions = {k: v["revision"] for k, v in members.items()}
            revisions[gid] = before["group"]["revision"]
            args = {"groupIds": [gid], "candidateId": before["candidate_id"],
                    "expectedRevision": before["revision"],
                    "expectedGroups": [{"groupId": k, "revision": v} for k, v in revisions.items()]}
            if action == "join" and before["state"] == "observed":
                name = "observation.membership.save"
                args = {"securityId": sid, "groupIds": list(revisions), "expectedGroups": args["expectedGroups"]}
            if action == "join" and not member:
                effect["firstMember"] = not conn.execute(
                    "SELECT 1 FROM observation_memberships WHERE group_id=?", (gid,)).fetchone()
            if action == "leave":
                remaining = conn.execute("SELECT count(*) FROM observation_memberships WHERE group_id=?", (gid,)).fetchone()[0]
                if remaining == 1:
                    important = True
                    effect["emptyGroup"] = True
            effect.update(lastGroup=action == "leave" and len(members) == 1,
                          removedStar=bool(action == "leave" and member and member["starred"]))
    elif action.startswith("note."):
        name = action
        if action == "note.create":
            key = ["new-note", uuid.uuid4().hex]  # 每次新增产生一条独立笔记，即使正文相同。
            args = {"securityId": sid}
        else:
            key = ["note", before["note_id"]]
            args = {"noteId": before["note_id"], "expectedRevision": before["revision"]}
        if action != "note.delete":
            args["body"] = required(item, "body")
            if args["body"] == before.get("body"):
                return None
    elif action.startswith("group."):
        name = "observation." + action
        if action == "group.create":
            if before["exists"]:
                raise invalid("已有同名观察组，请先核对目标")
            args = {"name": required(item, "name")}
            key = ["new-group", args["name"]]
        else:
            key = ["group", gid]
            args = {"groupId": gid, "expectedRevision": before["revision"]}
            if action == "group.rename":
                args["name"] = required(item, "name")
                if args["name"] == before["name"]:
                    return None
            else:
                effect = core.observation.read_group_preview({"groupId": gid})
                effect.update(stars=sum(m["starred"] for m in before["members"]),
                              notice="删除组与组内浏览位置，保留证券、笔记、历史及其他组关系。不可撤销。")
    objects, _ = core.collaboration._human_objects(conn, name, args)
    if action in ("join", "leave", "star"):
        for kind, oid in (("candidate", before["candidate_id"]), ("security", sid), ("observation-group", gid)):
            if {"kind": kind, "id": oid} not in objects:
                objects.append({"kind": kind, "id": oid})
    if action == "group.create":
        objects = [{"kind": "observation-group", "id": "new:" + args["name"]}]
    if action == "group.delete":
        objects.extend({"kind": "security", "id": m["security_id"]} for m in before["members"])
    if not objects or any(store.active_conflict_for_object(conn, o["kind"], o["id"]) for o in objects):
        raise invalid("目标正在等待裁决或无法核对，请先处理冲突")
    return dict(item=item, before=before, effect=effect, important=important, key=key,
                command=name, args=args, objects=objects)

def run_item(core, conn, row, actor, now, prepared_change=None):
    if row["command"] == "indicator":
        stamp = utc_stamp(now)
        result = indicators.apply(conn, row["args"], stamp)
        if not core.storage.record_receipt_in(
            conn, request_id=row["requestId"], command_name=row["item"]["action"], actor_id=actor,
            status="committed", created_at=stamp, result=result,
            fingerprint=request_fingerprint(actor, row["item"]["action"], row["args"]),
        ):
            raise invalid("指标操作已结算，请核对原回执")
        core.monitoring.request_check()
        return result
    from ..core import ActorContext
    answer = core._run_command(row["requestId"], actor, row["command"], row["args"], now,
                               actor=ActorContext(actor, "business", actor, None, None),
                               context=current_context(), prepared_change=prepared_change)
    result = answer["result"]
    if result.get("failed"):
        raise invalid(str(result["results"][0]))
    action = row["item"]["action"]
    if action in ("parameters","investment"):
        return result
    if action in ("group.delete", "note.delete"):
        after = None
    elif action in ("group.create", "note.create"):
        after = result.get("group") or result.get("note")
    else:
        after = facts(conn, row["item"])
    return after


def preview(core, conn, items, actor, now, allowed):
    if not isinstance(items, list) or not 1 <= len(items) <= 2000:
        raise invalid("请一次提交完整明细，最多 2000 个动作")
    changes, unchanged = [], []
    if len(items) > 1 and any(isinstance(i, dict) and i.get("action") in ("parameters", "indicator", "custom", "investment") for i in items):
        raise invalid("请将指标或参数作为一条完整变更提交")
    conn.execute("SAVEPOINT business_preview")
    try:
        for item in items:
            if isinstance(item, dict) and item.get("action") == "star":
                item = {k: v for k, v in item.items() if k != "reason"}
            row = prepare(core, conn, item, actor)
            if not row:
                unchanged.append(item)
                continue
            sid = row["before"].get("security_id")
            if allowed is not None and sid and sid not in allowed:
                raise invalid(f"{sid} 不在本条输入的研究范围")
            row["requestId"] = "ds-op-" + uuid.uuid4().hex
            if item["action"] == "investment" and allowed is not None and item["request"]["op"]=="startTrack":
                if set(item["request"]["track"]["securityIds"])-set(allowed):
                    raise invalid("发起对象不在本条输入的研究范围")
            after = None if item["action"]=="investment" or row["command"] in (parameters.APPLY, "indicator") else run_item(core, conn, row, actor, now)
            if after and "state" in after and after["state"] != row["before"].get("state"):
                row["effect"]["state"] = after["state"]
            changes.append(row)
    finally:
        conn.execute("ROLLBACK TO business_preview")
        conn.execute("RELEASE business_preview")
    return changes, unchanged


def session_key(sid):
    return json.dumps([current_context().profile_key, sid])


def get_mode(conn, key):
    row = conn.execute("SELECT mode FROM business_modes WHERE session_key=?", (key,)).fetchone()
    if row:
        return row[0]
    return get_mode(conn, "*") if key != "*" else "smart"


def latest(conn, key):
    row = conn.execute("SELECT data FROM business_plans WHERE session_key=? ORDER BY rowid DESC LIMIT 1",
                       (key,)).fetchone()
    return json.loads(row[0]) if row else None


def save(conn, plan):
    conn.execute("INSERT INTO business_plans(plan_id,session_key,data) VALUES(?,?,?) "
                 "ON CONFLICT(plan_id) DO UPDATE SET data=excluded.data",
                 (plan["id"], plan["key"], json.dumps(plan, ensure_ascii=False)))


def public(plan, detail=False):
    if not plan:
        return None
    result = {k: v for k, v in plan.items() if k in (
        "id", "status", "mode", "count", "reason", "source", "intent", "market", "error", "approvedAt", "createdAt", "undo", "partial")}
    rows = plan["changes"]
    result.update(total=len(rows), done=sum("committedAt" in r for r in rows),
                  unchanged=len(plan["unchanged"]), failed=sum("failure" in r for r in rows))
    result["remaining"] = result["total"] - result["done"] - result["failed"]
    if detail:
        result["recoverable"] = sum(bool(history.eligible(r)) for r in rows) if plan["status"] not in ACTIVE else 0
        result["items"] = [{k: v for k, v in r.items() if k not in ("objects", "args", "key")} for r in rows]
        result["skipped"] = plan["unchanged"]
        result["continued"] = bool(plan.get("continuedBy"))
    return result


def describe_items(core, records):
    """只补充可读信息，不改计划、版本或原始动作。"""
    rows = [row for record in records for row in record["items"]]
    ids = [r["item"].get("securityId") or r["before"].get("security_id") for r in rows]
    names = core.catalog.names_for([sid for sid in ids if sid]) if any(ids) else {}
    for row, sid in zip(rows, ids):
        if sid and sid in names:
            row["securityName"] = names[sid]
        row["reversible"] = row["item"]["action"] not in history.UNSUPPORTED


def records(core, sid=None):
    with core.storage.transaction(read_only=True) as conn:
        now = core._clock()
        results = []
        stamps = []
        window = history.retention(conn)
        for key, data in conn.execute("SELECT session_key,data FROM business_plans ORDER BY rowid DESC"):
            profile, session = json.loads(key)
            if profile != current_context().profile_key or (sid and session != sid):
                continue
            plan = history.visible(json.loads(data), now, window)
            if plan and not plan.get("market"):
                results.append(dict(public(plan, True), sessionId=session))
                settled = plan.get("endedAt", plan["createdAt"])
                if plan["unchanged"] or not plan["changes"]:
                    stamps.append(settled)
                for row in plan["changes"]:
                    stamps.append(row.get("committedAt", settled))
                    if plan.get("undo") and not plan.get("endedAt"):
                        stamps.append(row["originalAt"])
        describe_items(core, results)
        return {"records": results, "expiresInMs": history.expires_in_ms(stamps, now, window)}


def state(core, sid, view=None):
    key = session_key(sid)
    with core.storage.transaction(read_only=True) as conn:
        plan = history.visible(latest(conn, key), core._clock(), history.retention(conn))
        if plan and (view == "summary" or view == "composer" and plan["status"] not in ACTIVE):
            rows = plan["changes"]
            result = dict(id=plan["id"], status=plan["status"], total=len(rows),
                          done=sum("committedAt" in row for row in rows))
        else:
            result = public(plan, True)
            if result and view == "detail":
                describe_items(core, [result])
        return dict(mode=get_mode(conn, key), plan=result)


ACTIVE = ("pending", "running")


def stop(conn, plan, stamp, status="stopped"):
    if not plan or plan["status"] not in ACTIVE:
        return
    plan["endedAt"] = stamp
    plan["status"] = status
    if plan.get("market"):
        rid = "market-" + plan["id"]
        if conn.execute("SELECT 1 FROM receipts WHERE request_id=?", (rid,)).fetchone():
            plan.update(status="submitted")
            plan["market"]["requestId"] = rid
    for row in plan["changes"]:
        if row.get("started") and "committedAt" not in row:
            store.settle_write(conn, row["requestId"], state="failed", settled_at=stamp, note=status)
            row["stoppedAt"] = stamp
    save(conn, plan)


def manage(core, request, data):
    from .service import _require_claimed
    sid = required(data, "sessionId")
    key = session_key(sid)
    op = required(data, "op")
    stamp = utc_stamp(request.now)
    owner = request.actor.kind == "human" and request.actor_id == "business-owner"
    if op in ("mode", "allow", "deny", "stop", "remember", "undo"):
        if not owner:
            raise invalid("需要工作台所有者本人操作")
    elif request.actor.kind != "agent" or request.actor.session_id != sid:
        raise invalid("请由原会话执行")
    # 组合规则影响可能需要整日行情。只在读事务中计算，写入计划和提交前分别复核依据。
    impact = None
    study = None
    if op == "plan" and not data.get("undo"):
        with core.storage.transaction(read_only=True) as conn:
            items = data.get("items")
            if data.get("resume"):
                previous = history.original(conn, key, data["resume"], request.now)
                items = [r["item"] for r in previous["changes"] if "committedAt" not in r]
            if (isinstance(items, list) and len(items) == 1 and isinstance(items[0], dict)
                    and items[0].get("action") == "indicator" and isinstance(items[0].get("indicator"), dict)
                    and items[0]["indicator"].get("baseVersion") and not conn.execute(
                        "SELECT 1 FROM business_plans WHERE session_key=? AND json_extract(data,'$.task')=?",
                        (key, data.get("task"))).fetchone()):
                impact = indicators.plan(conn, items[0], request.now, compare=True)
            if (isinstance(items,list) and len(items)==1 and isinstance(items[0],dict)
                    and items[0].get("action")=="investment" and not conn.execute(
                        "SELECT 1 FROM business_plans WHERE session_key=? AND json_extract(data,'$.task')=?",
                        (key, data.get("task"))).fetchone()):
                study = items[0]
        if study:
            study = investment.impact(core,study)
    # 只预计算已获准且开始执行的单项调参。写事务仍重新核验任务、授权、版本和输入。
    prepared_change = None
    if op == "commit":
        from ..monitoring.history import prepare_change
        change_args = None
        with core.storage.transaction(read_only=True) as conn:
            plan = latest(conn, key)
            if (plan and plan["id"] == data.get("planId") and plan["task"] == data.get("task")
                    and plan["status"] == "running" and len(plan["changes"]) == 1):
                item = plan["changes"][0]
                if item.get("started") and (item.get("command") == parameters.APPLY or item["item"]["action"]=="investment"):
                    change_args = item["args"]
        if change_args is not None:
            try:
                if item["item"]["action"]=="investment":
                    prepared_change = investment.prepare_command(core,request.now,item["command"],change_args)
                else:
                    prepared_change = prepare_change(core.storage, request.now, change_args)
            except DomainError as exc:
                prepared_change = exc
    with core.storage.transaction() as conn:
        mode = get_mode(conn, key)
        conn.execute("INSERT OR IGNORE INTO business_modes VALUES(?,?)", (key, mode))
        plan = latest(conn, key)
        plan = history.visible(plan, request.now, history.retention(conn))
        if op in ("initialize", "remember", "mode"):
            if op == "mode":
                value = data.get("mode")
                if value not in MODES:
                    raise invalid("无效的协作模式")
                conn.execute("INSERT OR REPLACE INTO business_modes VALUES(?,?)",
                             (key, value))
                if MODES.index(value) < MODES.index(mode):
                    stop(conn, plan, stamp)
                    conn.execute("UPDATE business_tasks SET ceiling=min(ceiling,?) WHERE session_key=?",
                                 (MODES.index(value), key))
            return {"mode": get_mode(conn, key)}
        if op == "undo":
            if plan and plan["status"] in ACTIVE:
                raise invalid("请先处理当前计划")
            source = history.original(conn, key, required(data, "planId"), request.now)
            changes = history.preview(core, conn, source)
            plan = dict(id=uuid.uuid4().hex, key=key, task=request.request_id, mode=mode,
                        source="本人撤销操作", intent="specified", undo=source["id"], changes=changes,
                        unchanged=[], count=len({tuple(r["key"]) for r in changes}), market=None,
                        createdAt=stamp, status="pending", manual=True)
            save(conn, plan)
            return public(plan)
        if op in ("queue", "start"):
            message = required(data, "message")
            task = required(data, "task")
            connection = current_context().connection_id
            if op == "queue":
                # 入队只冻结上限，不中断当前任务。重复通知不能提高上限。
                conn.execute("INSERT OR IGNORE INTO business_tasks VALUES(?,?,?,?,?,?,-1)",
                             (key, message, task, MODES.index(mode), connection, stamp))
                return {"mode": mode}
            queued = conn.execute("SELECT ceiling FROM business_tasks WHERE session_key=? AND message=? "
                                  "AND task=? AND connection IS ? AND active=-1",
                                  (key, message, task, connection)).fetchone()
            if not queued:
                raise invalid("缺少本次入队记录或消息已领取，请重新发送")
            stop(conn, plan, stamp)
            conn.execute("UPDATE business_tasks SET active=0 WHERE session_key=? AND active=1", (key,))
            conn.execute("UPDATE business_tasks SET active=1 WHERE session_key=? AND message=?", (key, message))
            return {"mode": MODES[queued["ceiling"]]}
        if op in ("allow", "deny", "stop"):
            if not plan or plan["id"] != data.get("planId") or plan["status"] not in ACTIVE:
                raise invalid("计划已失效，请刷新")
            if op == "allow":
                if plan["status"] != "pending":
                    raise invalid("已经确认")
                plan.update(status="running", approvedAt=stamp, approvedBy=request.actor_id)
                if plan.get("undo"):
                    session = store.session_row(conn, sid)
                    if not plan.get("manual") and (mode == "read" or session and session["hold_state"] == "held"):
                        raise invalid("当前模式或挂起状态禁止恢复")
                    if not plan.get("manual") and not conn.execute(
                            "SELECT 1 FROM business_tasks WHERE session_key=? AND active=1 AND task=?",
                            (key, plan["task"])).fetchone():
                        raise invalid("本次撤销任务已结束")
                    history.apply(core, conn, plan, request.now, request.actor_id if plan.get("manual") else sid)
                else:
                    save(conn, plan)
            else:
                stop(conn, plan, stamp, "denied" if op == "deny" else "stopped")
                conn.execute("UPDATE business_tasks SET active=0 WHERE session_key=? AND active=1", (key,))
            return public(plan)
        task = required(data, "task")
        current = conn.execute("SELECT * FROM business_tasks WHERE session_key=? AND active=1 AND task=?",
                               (key, task)).fetchone()
        if not current or current["connection"] != current_context().connection_id:
            raise invalid("本次任务已结束，请重新发出指令")
        mode = MODES[min(current["ceiling"], MODES.index(mode))]
        session = store.session_row(conn, sid)
        _require_claimed(session)
        if session and session["hold_state"] == "held":
            stop(conn, plan, stamp)
            conn.execute("UPDATE business_tasks SET active=0 WHERE session_key=? AND active=1", (key,))
            return {"status": "stopped", "error": "会话已挂起"}
        if session and session["parent_session_id"]:
            raise invalid("子会话仅可读取")
        if op == "plan":
            if not request.actor.tool_call_id:
                raise invalid("缺少本次工具调用身份")
            signature = request_fingerprint(sid, "business.plan", {k: data.get(k) for k in (
                "source", "items", "allowed", "market", "intent", "resume", "undo")})
            market = data.get("market")
            if plan and plan["task"] != task and plan["status"] in ACTIVE:
                raise invalid("请先处理当前计划")
            prior = conn.execute("SELECT data FROM business_plans WHERE session_key=? "
                                 "AND json_extract(data,'$.task')=? ORDER BY rowid DESC LIMIT 1", (key, task)).fetchone()
            if prior:
                plan = history.visible(json.loads(prior[0]), request.now, history.retention(conn))
                if not plan:
                    raise invalid("原计划已失效，请重新发送")
                if plan["callId"] == request.actor.tool_call_id:
                    if plan["signature"] != signature:
                        raise invalid("同一工具调用不能替换原计划")
                    return public(plan)
                if plan["status"] in ACTIVE or not plan.get("market"):
                    raise invalid("同一指令只接受一份完整业务计划，请核对原回执，勿拆单")
            intent = data.get("intent")
            if intent not in ("specified", "choose"):
                raise invalid("只有明确要求执行时才可提交计划")
            if data.get("undo"):
                if market or data.get("items") or data.get("resume"):
                    raise invalid("撤销只能指定唯一原计划")
                source = history.original(conn, key, required(data, "undo"), request.now)
                changes = history.preview(core, conn, source, data.get("allowed"))
                unchanged = []
            elif market:
                changes, unchanged = [], []
                if market["full"]:
                    market["securityIds"] = core.market._scope()
                count = len(market["securityIds"])
                ask = market["full"] or mode != "auto"
            else:
                items = data.get("items")
                if data.get("resume"):
                    previous = history.original(conn, key, data["resume"], request.now)
                    if previous.get("continuedBy") or previous["status"] not in ("failed", "stopped"):
                        raise invalid("只能继续已停止或失败的计划")
                    items = [r["item"] for r in previous["changes"] if "committedAt" not in r]
                    if previous["intent"] == "choose":
                        intent = "choose"
                changes, unchanged = preview(core, conn, items, sid, request.now, data.get("allowed"))
                if study and changes:
                    changes[0]["effect"].update(study)
                if changes and changes[0]["before"].get("inputs") and not impact:
                    raise invalid("缺少指标影响试算，请重新核对")
                if impact and changes:
                    if impact["before"] != changes[0]["before"] or impact["args"] != changes[0]["args"]:
                        raise invalid("指标影响已变化，请重新核对")
                    changes[0]["effect"] = impact["effect"]
            if not market:
                count = len({tuple(r["key"]) for r in changes})
                admission = changes and changes[0].get("command") == "indicator"
                ask = needs_owner(mode, "specified" if admission else intent, count, any(r["important"] for r in changes))
                for change in changes:
                    if change["item"]["action"]=="investment":
                        ask = ask or intent=="choose" or not parameters.specified_values(
                            required(data,"source"),change["effect"]["paramsDiff"])
                    if change.get("command") == parameters.APPLY:
                        ask = ask or intent == "choose" or not parameters.specified_values(
                            required(data, "source"), change["effect"]["diff"])
                if data.get("resume") and count:
                    original = [r["before"] for r in previous["changes"] if "committedAt" not in r]
                    ask = ask or original != [r["before"] for r in changes]
                if data.get("resume"):
                    previous["continuedBy"] = task
                    save(conn, previous)
            if not market and count and policies.get(conn, "collab")["confirmAll"]:
                ask = True
            store.ensure_session(conn, sid, linked_at=stamp)
            plan = dict(id=uuid.uuid4().hex, key=key, task=task, signature=signature, callId=request.actor.tool_call_id,
                        message=current["message"], source=required(data, "source"), mode=mode, intent=intent,
                        changes=changes, unchanged=unchanged, count=count, market=market, createdAt=stamp,
                        status="pending" if ask else "running" if count or market else "done")
            if data.get("undo"):
                plan["undo"] = source["id"]
                if not ask:
                    history.apply(core, conn, plan, request.now, sid)
            save(conn, plan)
            return public(plan)
        if not plan or plan["task"] != task or plan["id"] != data.get("planId"):
            raise invalid("计划或会话不匹配")
        if op == "cancel":
            stop(conn, plan, stamp)
            conn.execute("UPDATE business_tasks SET active=0 WHERE session_key=? AND active=1", (key,))
        if op in ("poll", "cancel") or plan["status"] != "running":
            return public(plan)
        if plan["market"]:
            raise invalid("行情计划只能由对应的补取请求核销")
        row = next(r for r in plan["changes"] if "committedAt" not in r)
        rid = row["requestId"]
        if data.get("index") != public(plan)["done"]:
            raise invalid("计划进度已变化，请读取回执")
        try:
            with core.storage.transaction():
                fresh = prepare(core, conn, row["item"], sid)
                if (not fresh or fresh["before"] != row["before"] or fresh["args"] != row["args"]
                        or fresh["important"] != row["important"]
                        or row["item"]["action"] == "group.delete" and fresh["effect"] != row["effect"]):
                    raise invalid("审批期间对象、版本或影响已改变，请重新核对")
                if op == "begin" and not row.get("started"):
                    session_id = store.ensure_session(conn, sid, linked_at=stamp)
                    store.insert_write(conn, request_id=rid, session_id=session_id, input_id=plan["message"],
                                       tool_call_id=plan["callId"], objects=row["objects"], started_at=stamp,
                                       connection_id=current_context().connection_id)
                    row["started"] = stamp
                elif op == "commit" and row.get("started"):
                    after = run_item(core, conn, row, sid, request.now, prepared_change)
                    store.settle_write(conn, rid, state="committed", settled_at=stamp, note=None)
                    row.update(after=after, committedAt=stamp)
                    # 本计划刚写入的加入时间/星标时间以真实回执为准，不刷新其他对象的版本。
                    if after and "members" in after:
                        for later in plan["changes"][data["index"] + 1:]:
                            before = later["before"]
                            if before.get("security_id") != after["security_id"] or "members" not in before:
                                continue
                            # 组版本可能由中间其他明细推进，只同步本条新关系的时间字段。
                            actual = {m["group_id"]: m for m in after["members"]}
                            for member in before["members"]:
                                for k, v in actual.get(member["group_id"], {}).items():
                                    if k.endswith("_at"):
                                        member[k] = v
                            break
                    if all("committedAt" in r for r in plan["changes"]):
                        plan.update(status="done", endedAt=stamp)
                else:
                    raise invalid("明细状态不匹配")
        except (DomainError, ValueError, TypeError) as exc:
            row["failure"] = str(exc)
            plan["error"] = str(exc)
            stop(conn, plan, stamp, "failed")
        save(conn, plan)
        return public(plan)


def check_market(core, request, payload):
    key = session_key(request.actor.session_id)
    conn = core.storage.connection
    plan = latest(conn, key)
    if (not plan or plan["id"] != payload["businessPlan"] or plan["status"] != "running"
            or not plan["market"] or request.request_id != "market-" + plan["id"]):
        raise invalid("行情授权已失效")
    current = conn.execute("SELECT * FROM business_tasks WHERE session_key=? AND task=? AND active=1",
                           (key, plan["task"])).fetchone()
    market = plan["market"]
    if (not current or current["connection"] != current_context().connection_id
            or (not plan.get("approvedAt") and current["ceiling"] < 2)):
        raise invalid("任务或模式已变更")
    if market["full"]:
        if payload["mode"] != "manual" or not plan.get("approvedAt") or core.market._scope() != market["securityIds"]:
            raise invalid("全量范围已变化，请重新核对")
    elif payload["mode"] != "research" or payload.get("securityIds") != market["securityIds"]:
        raise invalid("指定范围已变化")
    return True


def finish_market(core, request, result):
    with core.storage.transaction() as conn:
        plan = latest(conn, session_key(request.actor.session_id))
        plan["status"] = "submitted"
        plan["endedAt"] = utc_stamp(request.now)
        plan["market"].update(requestId=request.request_id, runId=result.get("runId"), status=result.get("status"))
        save(conn, plan)


def interrupt(conn, stamp, *, connection=None, session=None):
    """只终止未消费授权。业务事实和逐项回执同事务落库，无需补写。"""
    sql = "SELECT session_key FROM business_tasks WHERE active=1"
    args = ()
    if connection is not None:
        sql += " AND connection=?"
        args = (connection,)
    if session is not None:
        sql += " AND session_key=?"
        args = (json.dumps([session["profile_key"], session["native_session_id"]]),)
    for key, in conn.execute(sql, args).fetchall():
        stop(conn, latest(conn, key), stamp)
        conn.execute("UPDATE business_tasks SET active=0 WHERE session_key=? AND active=1", (key,))

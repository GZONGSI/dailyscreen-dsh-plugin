"""业务计划的有效窗口与有限恢复。只从原计划读取原值，独立业务回执不参与重建。"""
import json
import uuid
from datetime import datetime, timedelta

from ..classification import store as candidates
from ..notes import store as notes
from ..observation import store as groups
from ..storage import Storage
from ..timekit import utc_stamp
from ..domain import DomainError
from .. import policies
from . import store
from .models import invalid


def retention(conn):
    return timedelta(days=policies.get(conn, "collab")["days"])


UNSUPPORTED = {"note.delete", "group.delete", "rule", "parameters", "indicator", "custom","investment"}


def expires_in_ms(stamps, now, window):
    if not stamps:
        return None
    first = datetime.fromisoformat(min(stamps).replace("Z", "+00:00"))
    return max(1, int((first + window - now).total_seconds() * 1000))


def eligible(row):
    return (row.get("committedAt") and not row.get("restoredBy") and row.get("before")
            and row.get("after") and row["item"]["action"] not in UNSUPPORTED
            and not row.get("original") and not row.get("unavailable"))


def visible(plan, now, window):
    if not plan:
        return None
    cutoff = utc_stamp(now - window)
    if plan.get("undo") and not plan.get("endedAt") and any(
            r["originalAt"] <= cutoff for r in plan["changes"]):
        return None
    if plan["createdAt"] > cutoff:
        return plan
    settled = plan.get("endedAt", plan["createdAt"])
    rows = [r for r in plan["changes"] if r.get("committedAt", settled) > cutoff]
    if not rows and (settled <= cutoff or (plan["changes"] and not plan["unchanged"])):
        return None
    if len(rows) != len(plan["changes"]):
        plan.update(changes=rows, count=len({tuple(r["key"]) for r in rows}),
                    source="部分明细已过期", partial=True)
        plan.pop("error", None)
    if settled <= cutoff:
        plan["unchanged"] = []
    return plan


def cleanup(conn, now):
    window = retention(conn)
    cutoff = utc_stamp(now - window)
    for pid, data in conn.execute("SELECT plan_id,data FROM business_plans WHERE "
                                  "(json_extract(data,'$.createdAt')<=? OR json_extract(data,'$.undo') IS NOT NULL)", (cutoff,)).fetchall():
        plan = visible(json.loads(data), now, window)
        if plan is None:
            conn.execute("DELETE FROM business_plans WHERE plan_id=?", (pid,))
        elif plan.get("partial"):
            conn.execute("UPDATE business_plans SET data=? WHERE plan_id=?", (json.dumps(plan), pid))
    conn.execute("DELETE FROM collab_writes WHERE state!='inflight' AND settled_at<=? "
                 "AND request_id LIKE 'ds-op-%'", (cutoff,))
    conn.execute("DELETE FROM receipts WHERE command_name IN ('business.manage','business.restore') "
                 "AND created_at<=?", (cutoff,))


def original(conn, key, pid, now):
    record = conn.execute("SELECT data FROM business_plans WHERE session_key=? AND plan_id=?",
                          (key, pid)).fetchone()
    plan = visible(json.loads(record[0]), now, retention(conn)) if record else None
    if not plan or plan.get("undo") or plan["status"] in ("running", "pending"):
        raise invalid("找不到有效的原操作，请核对会话、编号与期限")
    return plan


def preview(core, conn, plan, allowed=None):
    rows = []
    checked = set()
    for r in reversed(plan["changes"]):
        if not eligible(r):
            continue
        item = r["item"]
        sid = r["before"].get("security_id")
        if allowed is not None and sid and sid not in allowed:
            raise invalid("撤销对象超出本条指令范围")
        action = item["action"]
        effect = {"restore": True}
        # 同批操作倒序恢复。同一对象只对照最后一次提交，真正恢复时仍逐项校验。
        after = r["after"]
        if action.startswith("note."):
            identity = ("note", after.get("noteId") or after["note_id"])
            current = notes.get(conn, identity[1])
        elif action.startswith("group."):
            identity = ("group", after.get("groupId") or after["group_id"])
            current = groups.group(conn, identity[1])
        else:
            identity = ("candidate", sid)
            current = conn.execute("SELECT revision FROM candidates WHERE security_id=?", (sid,)).fetchone()
        if identity not in checked and (not current or current["revision"] != after["revision"]):
            effect["changedSince"] = True
        checked.add(identity)
        if action == "group.create":
            effect["deleteGroup"] = True
            try:
                effect["preview"] = core.observation.read_group_preview({"groupId": r["after"]["groupId"]})
            except (DomainError, KeyError):
                effect["preview"] = None
        if action == "note.create":
            effect["deleteNote"] = True
        elif action == "note.update":
            effect["restoreBody"] = r["before"].get("body")
        elif action == "group.rename":
            effect["restoreName"] = r["before"].get("name")
        if "state" in r["before"]:
            effect["state"] = r["before"]["state"]
        if action in ("join", "star", "leave"):
            gid = item["groupId"]
            was = member(r["before"], gid)
            current = member(r["after"], gid)
            if was:
                effect.update(starred=bool(was["starred"]), joinedAt=was["created_at"])
            if current and not was:
                effect["removeMember"] = True
                effect["emptyGroup"] = r["effect"].get("firstMember", True)
        rows.append(dict(item=item, key=r["key"], before=r["after"], effect=effect,
                         original=r["requestId"], originalAt=r["committedAt"], requestId="ds-undo-" + uuid.uuid4().hex,
                         important=any(effect.get(k) for k in (
                             "deleteNote", "deleteGroup", "emptyGroup"))))
    if not rows:
        raise invalid("没有仍可撤销的项目，请核对原操作")
    return rows


def member(snapshot, gid):
    return next((m for m in snapshot["members"] if m["group_id"] == gid), None)


def restore(conn, row, expected, actor, rid, stamp):
    from .business import facts
    item, before = row["item"], row["before"]
    action = item["action"]
    meta = dict(actor_id=actor, request_id=rid)
    if store.inflight_for_objects(conn, row["objects"]) or any(
            store.active_conflict_for_object(conn, o["kind"], o["id"]) for o in row["objects"]):
        raise invalid("对象仍在写入或等待裁决")
    if action == "note.create":
        nid = expected["noteId"]
        if notes.get(conn, nid) != expected:
            raise invalid("笔记已编辑或删除")
        notes.delete(conn, nid)
        return None
    current = facts(conn, item)
    if current != expected:
        raise invalid("对象或版本已变化，保留后续修改")
    if action == "note.update":
        return notes.update_body(conn, before["note_id"], before["body"], stamp)
    if action == "group.rename":
        if groups.group_by_name(conn, before["name"]):
            raise invalid("原组名已被使用")
        groups.rename_group(conn, item["groupId"], before["name"], stamp)
    else:
        sid = before["security_id"]
        if action in ("join", "star", "leave"):
            gid = item["groupId"]
            old, actual = member(before, gid), member(current, gid)
            if old and not actual:
                if not old["created_at"]:
                    raise invalid("缺少原加入时间")
                groups.add_memberships(conn, sid, [gid], stamp, **meta)
                conn.execute("UPDATE observation_memberships SET created_at=? WHERE security_id=? AND group_id=?",
                             (old["created_at"], sid, gid))
            elif actual and not old:
                groups.remove_memberships(conn, sid, [gid], stamp, **meta)
            if old and (not actual or old["starred"] != actual["starred"]):
                starred = bool(old["starred"])
                previous = groups.set_star(conn, sid, gid, starred=starred)
                groups.bump_group(conn, gid, stamp)
                groups.record_star_event(conn, group_id=gid, security_id=sid, acted_at=stamp, starred=starred,
                                         before_starred=previous["starred"], **meta)
        if before["state"] != current["state"]:
            cid = before["candidate_id"]
            candidates.update_candidate(conn, cid, state=before["state"], last_action_at=stamp, last_action="undo")
            candidates.record_history(conn, cid, action="undo", from_state=current["state"],
                                      to_state=before["state"], acted_at=stamp, **meta)
    return facts(conn, item)


def apply(core, conn, plan, now, actor):
    from .business import save
    stamp = utc_stamp(now)
    source = original(conn, plan["key"], plan["undo"], now)
    originals = {r["requestId"]: r for r in source["changes"] if eligible(r)}
    if any(r["original"] not in originals for r in plan["changes"]):
        raise invalid("原操作已过期或已撤销，请重新核对")
    # 同一批倒序恢复。只衔接本批已知的组版本及刚恢复的对象版本。
    versions = {}
    for row in originals.values():
        group = row["after"].get("group", row["after"])
        if "group_id" in group:
            versions[group["group_id"]] = group["revision"]
    revisions = {}
    for row in plan["changes"]:
        rid = row["requestId"]
        source_row = originals[row["original"]]
        expected = json.loads(json.dumps(source_row["after"]))
        for g in [expected.get("group", expected), *expected.get("members", [])]:
            if g.get("group_id") in versions:
                g["revision"] = versions[g["group_id"]]
        key = expected.get("candidate_id") or expected.get("note_id")
        if key in revisions:
            expected["revision"] = revisions[key]
        try:
            with core.storage.transaction():
                if row["effect"].get("deleteGroup"):
                    gid = expected["groupId"]
                    args = {"groupId": gid, "expectedRevision": expected["revision"]}
                    if (expected["memberCount"] or groups.group(conn, gid) != expected
                            or store.active_conflict_for_object(conn, "observation-group", gid)
                            or store.inflight_for_object(conn, "observation-group", gid)
                            or core.observation.read_group_preview({"groupId": gid}) != row["effect"]["preview"]):
                        raise invalid("原空组已变化，保留当前组")
                    core.observation.delete_group(rid, actor, rid, args, now)
                    after = None
                else:
                    after = restore(conn, source_row, expected, actor, rid, stamp)
                    Storage.record_receipt_in(conn, request_id=rid, command_name="business.restore", actor_id=actor,
                                          status="committed", created_at=stamp, fingerprint=rid,
                                          result=dict(original=row["original"], restored=True))
        except (DomainError, KeyError, TypeError, ValueError) as exc:
            row["failure"] = "未恢复，" + str(exc)
            if not store.inflight_for_objects(conn, source_row["objects"]) and not any(
                    store.active_conflict_for_object(conn, o["kind"], o["id"]) for o in source_row["objects"]):
                source_row["unavailable"] = row["failure"]
            continue
        row.update(committedAt=stamp, after=after)
        source_row["restoredBy"] = rid
        if after:
            g = after.get("group", after)
            if "group_id" in g:
                versions[g["group_id"]] = g["revision"]
            if key:
                revisions[key] = after["revision"]
    plan.update(status="failed" if any("failure" in r for r in plan["changes"]) else "done", endedAt=stamp)
    save(conn, source)
    save(conn, plan)

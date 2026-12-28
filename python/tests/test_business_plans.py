import uuid

from test_collaboration_service import CollaborationTestBase
from dailyscreen_plugin.collaboration.business import needs_owner
from dailyscreen_plugin.domain import DomainError
from dailyscreen_plugin.core import CoreError

SID = "000001.SZ"
JOIN = dict(action="join", securityId=SID, groupId="default")
STAR = dict(action="star", securityId=SID, groupId="default", starred=True)
NOTE = dict(action="note.create", securityId=SID, body="测试")


class BusinessTest(CollaborationTestBase):
    def setUp(self):
        super().setUp()
        self.start()

    def start(self):
        self.task = uuid.uuid4().hex
        self.send("queue", message=self.task)
        self.send("start", message=self.task)

    def send(self, op, **values):
        owner = op in ("allow", "deny", "stop", "mode", "remember")
        actor = self.human_actor("business-owner") if owner else self.agent_actor("s")
        return self.command_as(actor, "business.manage", dict(op=op, task=self.task, sessionId="s", **values))

    def plan(self, items, intent="specified", **kwargs):
        return self.send("plan", source="原消息", intent=intent, items=items, **kwargs)

    def step(self, plan, index=0):
        self.send("begin", planId=plan["id"], index=index)
        return self.send("commit", planId=plan["id"], index=index)

    def current(self):
        return self.core.read("business.state", {"sessionId": "s"})["plan"]

    def history(self):
        return self.core.read("business.history", {"sessionId": "s"})["records"]

    def manual(self, pid):
        return self.command_as(self.human_actor("business-owner"), "business.manage",
                               dict(sessionId="s", op="undo", planId=pid))

    def test_undo_partial_protects_human_and_duplicate(self):
        plan = self.plan([NOTE, {**NOTE, "body": "另一条"}])
        self.finish(plan)
        nid = self.current()["items"][0]["after"]["noteId"]
        self.start()
        undo = self.plan([], undo=plan["id"])
        self.assertEqual(undo["status"], "pending")
        self.command("note.update", dict(noteId=nid, expectedRevision=1, body="手工修改"))
        result = self.send("allow", planId=undo["id"])
        self.assertEqual((result["done"], result["failed"]), (1, 1))
        with self.assertRaises(CoreError):
            self.send("allow", planId=undo["id"])
        notes = self.core.read("note.list", {"securityId": SID})["notes"]
        self.assertEqual([n["body"] for n in notes], ["手工修改"])
        restored, source = self.history()
        self.assertEqual(restored["undo"], source["id"])
        self.assertEqual(restored["items"][0]["original"], source["items"][1]["requestId"])
        self.assertIn("未恢复", restored["items"][1]["failure"])

    def test_undo_classification_modes_and_owner(self):
        self.finish(self.plan([dict(action="later", securityId=SID)]))
        self.start()
        plan = self.plan([dict(action="dismiss", securityId=SID)])
        self.finish(plan)
        self.send("mode", mode="read")
        self.start()
        with self.assertRaises(CoreError):
            self.plan([], undo=plan["id"])
        undo = self.manual(plan["id"])
        self.send("allow", planId=undo["id"])
        self.assertEqual(self.core.read("candidate.detail", {"candidateId": SID})["state"], "later")
        with self.assertRaises(CoreError):
            self.manual(plan["id"])

    def test_undo_membership_with_star_and_join_time(self):
        plan = self.plan([JOIN, STAR])
        self.finish(plan)
        before = self.current()["items"][-1]["after"]["members"][0]
        self.clock.advance(days=1)
        self.start()
        leave = self.plan([{**JOIN, "action": "leave"}])
        self.finish(leave)
        self.start()
        undo = self.plan([], undo=leave["id"])
        self.assertEqual(undo["done"], 1)
        after = self.current()["items"][0]["after"]["members"][0]
        for k in ("starred", "star_reason", "created_at"):
            self.assertEqual(before[k], after[k])
        self.assertEqual(self.core.read("candidate.detail", {"candidateId": SID})["state"], "observed")

    def test_undo_join_star_preserves_original_state(self):
        plan = self.plan([JOIN, STAR])
        self.finish(plan)
        undo = self.manual(plan["id"])
        self.assertEqual(self.send("allow", planId=undo["id"])["done"], 2)
        self.assertEqual(self.core.read("candidate.detail", {"candidateId": SID})["state"], "pending")
        self.assertEqual(self.current()["items"][-1]["after"]["members"], [])

    def test_stricter_confirmation_and_shorter_history(self):
        previous = self.core.read("settings.get")["policies"]["collab"]
        self.command_as(self.human_actor("business-owner"), "settings.update",
                        dict(key="collab", expected=previous, value=dict(confirmAll=True, days=30)))
        plan = self.plan([NOTE])
        self.assertEqual(plan["status"], "pending")
        self.send("allow", planId=plan["id"])
        self.step(plan)
        self.assertTrue(self.history())
        self.clock.advance(days=30)
        self.assertFalse(self.history())

    def test_history_expires_per_result_even_if_open(self):
        plan = self.plan([NOTE, {**NOTE, "body": "后写"}])
        self.step(plan)
        self.clock.advance(days=1)
        self.step(plan, 1)
        self.clock.advance(days=58, hours=23, minutes=59, seconds=59)
        undo = self.manual(plan["id"])
        self.assertEqual(len(self.history()), 2)
        self.assertEqual(self.core.read("business.history", {"sessionId": "s"})["expiresInMs"], 1000)
        self.clock.advance(seconds=1)
        self.assertIsNone(self.current())
        with self.assertRaises(CoreError):
            self.send("allow", planId=undo["id"])
        records = self.history()
        self.assertEqual(len(records), 1)
        self.assertEqual((records[0]["done"], records[0]["count"]), (1, 1))
        self.assertNotIn("测试", str(records))
        self.clock.advance(days=1)
        self.assertEqual(self.history(), [])
        with self.assertRaises(CoreError):
            self.manual(plan["id"])
        self.assertEqual(len(self.core.read("note.list", {"securityId": SID})["notes"]), 2)
        self.core.close()
        self.core = self._open()
        self.assertEqual(self.core.storage.connection.execute("SELECT COUNT(*) FROM business_plans").fetchone()[0], 0)

    def test_undo_empty_group_requires_confirmation(self):
        new = self.plan([dict(action="group.create", name="新空组")])
        self.assertEqual(new["status"], "running")
        self.finish(new)
        self.start()
        plan = self.plan([], undo=new["id"])
        self.assertEqual(plan["status"], "pending")
        self.assertEqual(self.send("allow", planId=plan["id"])["done"], 1)

    def test_undo_identical_text_requires_unique_id_and_original_value(self):
        for _ in range(2):
            self.start()
            self.finish(self.plan([NOTE]))
        current, first = self.history()
        self.start()
        with self.assertRaises(CoreError):
            self.plan([], undo="原消息")
        plan = self.plan([], undo=first["id"])
        self.send("allow", planId=plan["id"])
        note = self.core.read("note.list", {"securityId": SID})["notes"][0]
        self.assertEqual(note["noteId"], current["items"][0]["after"]["noteId"])
        self.start()
        edit = self.plan([dict(action="note.update", noteId=note["noteId"], body="更新")])
        self.finish(edit)
        self.start()
        restored = self.plan([], undo=edit["id"])
        self.assertEqual(restored["done"], 1)
        self.assertEqual(self.core.read("note.list", {"securityId": SID})["notes"][0]["body"], "测试")
        with self.core.storage.transaction() as db:
            db.execute("UPDATE business_plans SET data=json_remove(data,'$.changes[0].before') "
                       "WHERE plan_id=?", (current["id"],))
        with self.assertRaises(CoreError):
            self.manual(current["id"])

    def test_queued_ceiling_and_single_claim(self):
        self.send("mode", mode="read")
        self.task = "queued"
        self.send("queue", message=self.task)
        self.send("mode", mode="auto")
        self.send("queue", message=self.task)
        self.assertEqual(self.send("start", message=self.task)["mode"], "read")
        with self.assertRaises(CoreError):
            self.plan([NOTE])
        with self.assertRaises(CoreError):
            self.send("start", message=self.task)
        self.task = "queued-again"
        self.send("queue", message=self.task)
        self.send("mode", mode="smart")
        self.send("mode", mode="auto")
        self.assertEqual(self.send("start", message=self.task)["mode"], "smart")

    def test_manual_undo_cannot_reset_task_budget(self):
        first = self.plan([NOTE])
        self.finish(first)
        self.start()
        self.finish(self.plan([JOIN]))
        undo = self.manual(first["id"])
        with self.assertRaises(CoreError):
            self.plan([NOTE])
        self.send("allow", planId=undo["id"])
        with self.assertRaises(CoreError):
            self.plan([NOTE])

    def test_edit_twice_with_elapsed_time_and_undo(self):
        self.finish(self.plan([NOTE]))
        edit = dict(action="note.update", noteId=self.current()["items"][0]["after"]["noteId"])
        self.start()
        plan = self.plan([dict(edit, body="一次"), dict(edit, body="二次")])
        self.clock.advance(seconds=1)
        self.step(plan)
        self.clock.advance(seconds=1)
        self.assertEqual(self.step(plan, 1)["done"], 2)
        self.start()
        self.assertEqual(self.plan([], undo=plan["id"])["done"], 2)
        self.assertEqual(self.core.read("note.list", {"securityId": SID})["notes"][0]["body"], NOTE["body"])

    def test_star_ignores_legacy_reason(self):
        self.finish(self.plan([JOIN, dict(STAR, reason="关注")]))
        self.assertIsNone(self.current()["items"][-1]["after"]["members"][0]["star_reason"])
        self.start()
        self.assertEqual(self.plan([dict(STAR, reason="修改")])["count"], 0)
        self.assertEqual(self.current()["skipped"], [STAR])

    def test_undo_join_only_asks_when_emptying_group(self):
        first = self.plan([JOIN])
        self.finish(first)
        self.start()
        self.assertEqual(self.plan([], undo=first["id"])["status"], "pending")
        self.start()
        second = self.plan([dict(JOIN, securityId="600000.SH")])
        self.finish(second)
        self.start()
        self.assertEqual(self.plan([], undo=second["id"])["status"], "done")

    def test_each_new_note_counts_even_with_identical_text(self):
        plan = self.plan([NOTE] * 11)
        self.assertEqual((plan["count"], plan["status"]), (11, "pending"))

    def test_thresholds(self):
        for n in (0, 1, 10, 11, 50, 51):
            self.assertEqual(needs_owner("smart", "specified", n, False), n > 10)
            self.assertEqual(needs_owner("smart", "choose", n, False), n > 0)
            self.assertEqual(needs_owner("auto", "choose", n, False), n > 50)
            self.assertEqual(needs_owner("auto", "specified", n, True), n > 0)

    def test_join_star(self):
        plan = self.plan([JOIN, JOIN, STAR])
        self.assertEqual(plan["count"], 1)
        self.assertEqual(plan["total"], 2)
        self.assertEqual(self.core.read("candidate.detail", {"candidateId": SID})["state"], "pending")
        self.assertEqual(self.step(plan)["done"], 1)
        self.assertEqual(self.step(plan, 1)["status"], "done")
        self.start()
        self.assertEqual(self.plan([JOIN, STAR])["count"], 0)
        self.start()
        self.assertEqual(self.plan([{**STAR, "starred": False}])["status"], "running")

    def test_denied(self):
        plan = self.plan([NOTE], "choose")
        self.assertEqual(plan["status"], "pending")
        self.send("deny", planId=plan["id"])
        with self.assertRaises(DomainError):
            self.send("allow", planId=plan["id"])
        with self.assertRaises(DomainError):
            self.plan([NOTE])
        self.assertEqual(self.core.read("note.list", {"securityId": SID})["total"], 0)

    def test_modes(self):
        self.send("mode", mode="read")
        self.send("mode", mode="auto")
        with self.assertRaises(DomainError):
            self.plan([NOTE])
        self.start()
        plan = self.plan([NOTE], "choose")
        self.assertEqual(plan["status"], "running")
        self.send("mode", mode="smart")
        self.assertEqual(self.current()["status"], "stopped")

    def test_notes(self):
        plan = self.plan([NOTE, {**NOTE, "body": "第二条"}])
        self.assertEqual(self.step(plan)["done"], 1)
        self.send("stop", planId=plan["id"])
        self.start()
        rest = self.plan([], resume=plan["id"])
        self.assertEqual(rest["count"], 1)
        self.assertEqual(self.step(rest)["status"], "done")
        self.assertEqual(self.core.read("note.list", {"securityId": SID})["total"], 2)

    def test_composer_reads_only_active_details(self):
        plan = self.plan([NOTE], intent="choose")
        def read(view):
            return self.core.read("business.state", {"sessionId": "s", "view": view})["plan"]
        self.assertNotIn("items", read("summary"))
        self.assertEqual(read("composer")["items"][0]["item"], NOTE)
        self.assertEqual(read("detail")["items"][0]["securityName"], "平安银行")
        self.finish(plan)
        self.assertNotIn("items", read("composer"))
        self.assertEqual(read("summary")["done"], 1)
        self.assertEqual(read("detail")["recoverable"], 1)
        entry = read("detail")["items"][0]
        self.command("note.update", dict(noteId=entry["after"]["noteId"], expectedRevision=1, body="本人之后编辑"))
        undo = self.manual(plan["id"])
        self.assertTrue(read("detail")["items"][0]["effect"]["changedSince"])
        self.assertEqual(self.send("allow", planId=undo["id"])["failed"], 1)
        self.assertEqual(self.core.read("note.list", {"securityId": SID})["notes"][0]["body"], "本人之后编辑")

    def test_old_commands(self):
        with self.assertRaises(CoreError):
            self.command("collaboration.deliver", {})
        with self.assertRaises(CoreError):
            self.command_as(self.agent_actor(), "note.create", NOTE)

    def finish(self, plan):
        if plan["status"] == "pending":
            self.send("allow", planId=plan["id"])
        for index in range(plan["total"]):
            result = self.step(plan, index)
            self.assertNotIn("error", result)
        self.assertEqual(self.current()["status"], "done")

    def test_groups_versions_and_preview(self):
        self.finish(self.plan([dict(action="group.create", name="重点")]))
        gid = self.current()["items"][0]["after"]["groupId"]
        self.start()
        self.finish(self.plan([dict(action="group.rename", groupId=gid, name="重点观察")]))
        self.start()
        self.finish(self.plan([JOIN, STAR, {**JOIN, "groupId": gid}, {**STAR, "groupId": gid}]))
        self.start()
        plan = self.plan([dict(action="group.delete", groupId=gid)])
        self.assertEqual(plan["status"], "pending")
        effect = self.current()["items"][0]["effect"]
        self.assertEqual((effect["stars"], effect["exitAllCount"]), (1, 0))
        self.send("allow", planId=plan["id"])
        self.command("observation.group.rename", dict(groupId=gid, expectedRevision=effect["revision"], name="改名"))
        self.assertEqual(self.step(plan)["status"], "failed")
        self.start()
        self.finish(self.plan([dict(action="group.delete", groupId=gid)]))
        self.start()
        plan = self.plan([{**JOIN, "action": "leave"}])
        self.assertEqual(plan["status"], "pending")
        self.assertTrue(self.current()["items"][0]["effect"]["lastGroup"])
        self.finish(plan)

    def test_eighty_and_resume(self):
        items = [{**NOTE, "body": str(i)} for i in range(80)]
        plan = self.plan(items)
        self.assertEqual(plan["status"], "pending")
        self.send("allow", planId=plan["id"])
        with self.assertRaises(DomainError):
            self.plan([*items, NOTE])
        for i in range(23):
            self.step(plan, i)
        self.send("begin", planId=plan["id"], index=23)
        self.restart()
        state = self.current()
        self.assertEqual((state["status"], state["done"], state["remaining"]), ("stopped", 23, 57))
        self.start()
        plan = self.plan([], resume=plan["id"])
        self.assertEqual((plan["count"], plan["status"]), (57, "pending"))
        self.finish(plan)
        self.assertEqual(self.core.read("note.list", {"securityId": SID})["total"], 80)

    def test_note_edit_delete_and_monitor(self):
        self.finish(self.plan([NOTE]))
        note = self.core.read("note.list", {"securityId": SID})["notes"][0]
        self.start()
        self.finish(self.plan([dict(action="note.update", noteId=note["noteId"], body="修改")]))
        self.start()
        plan = self.plan([dict(action="note.delete", noteId=note["noteId"])])
        self.assertEqual(plan["status"], "pending")
        self.finish(plan)
        self.start()
        plan = self.plan([dict(action="parameters", changes={"volumeMove": {"enabled": False}})])
        self.assertEqual(plan["status"], "pending")
        self.finish(plan)

    def test_market_matrix(self):
        for mode in ("read", "smart", "auto"):
            self.send("mode", mode=mode)
            for full in (False, True):
                self.start()
                market = {"full": full, "securityIds": [f"{i:06}.SZ" for i in range(1, 202)]}
                plan = self.plan([], market=market)
                self.assertEqual(plan["status"], "running" if mode == "auto" and not full else "pending")

    def test_actual_conflict(self):
        for choice, sid in (("agent", SID), ("human", "600000.SH")):
            self.start()
            plan = self.plan([dict(action="later", securityId=sid)])
            self.send("begin", planId=plan["id"], index=0)
            human = self.execute("candidate.act", {"action": "dismiss", "items": [
                {"candidateId": sid, "expectedRevision": 0}]})
            self.assertEqual(human["status"], "conflict")
            cid = human["conflict"]["conflictId"]
            chosen = self.command("collaboration.conflict.choose", dict(conflictId=cid, choice=choice))
            if choice == "agent":
                self.assertEqual(self.send("commit", planId=plan["id"], index=0)["done"], 1)
            else:
                if chosen["conflict"]["state"] == "awaiting-agent":
                    chosen = self.command("collaboration.conflict.commit", dict(conflictId=cid))
                self.assertEqual(chosen["session"]["hold"]["state"], "held")
                self.assertEqual(self.current()["status"], "stopped")
                self.command("collaboration.resume", dict(sessionId="s"))
                with self.assertRaises(DomainError):
                    self.send("commit", planId=plan["id"], index=0)

    def test_mode_defaults_and_distinct_sessions(self):
        self.command_as(self.agent_actor("created"), "business.manage", dict(op="initialize", sessionId="created"))
        self.command_as(self.human_actor("business-owner"), "settings.update", dict(key="defaultMode", value="read"))
        self.assertEqual(self.core.read("business.state", {"sessionId": "created"})["mode"], "smart")
        self.assertEqual(self.core.read("business.state", {"sessionId": "new"})["mode"], "read")
        self.assertEqual(self.core.read("business.state", {"sessionId": "s"})["mode"], "smart")
        self.send("mode", mode="auto")
        self.restart()
        self.assertEqual(self.core.read("business.state", {"sessionId": "s"})["mode"], "auto")

"""工坊与会话使用一份命令、同一版本依据与回执。"""

from uuid import uuid4
from test_rule_studio import StudioBase, TARGET, DomainError
from test_tracking import A, B, track
from test_investment_hub import WRITE, daily
from test_collaboration_service import CollaborationTestBase as Actor
from dailyscreen_plugin.core import CoreError


class HubBusiness(StudioBase):
    def send(self, op, **values):
        owner = op in ("mode", "allow", "deny", "stop")
        actor = Actor.human_actor("business-owner") if owner else Actor.agent_actor("hub", self.task)
        return self.core.execute(
            str(uuid4()),
            actor,
            dict(name="business.manage", input=dict(op=op, task=self.task, sessionId="hub", **values)),
        )["result"]

    def begin(self):
        self.task = uuid4().hex
        self.send("queue", message=self.task)
        self.send("start", message=self.task)

    def propose(self, source, args, **options):
        return self.send(
            "plan",
            items=[dict(action="investment", request=args)],
            source=source,
            intent="specified",
            **options,
        )

    def finish(self, plan):
        if plan["status"] == "pending":
            self.send("allow", planId=plan["id"])
        ready = self.send("begin", planId=plan["id"], index=0)
        if ready["status"] != "running":
            return ready
        return self.send("commit", planId=plan["id"], index=0)

    def record(self):
        return self.core.read("business.state", dict(sessionId="hub"))["plan"]["items"][0]

    def make(self):
        self.save(self.template("缩量回踩", "pull"))
        return self.write(
            "savePlan",
            plan=dict(name="日常回踩", scope=dict(kind="pool"), enabled=True, ruleId="pull", ruleVersion=1),
        )["plan"]

    def change(self, plan, ratio):
        draft = dict(plan, params=dict(plan["params"], ratio=ratio))
        return dict(op="savePlan", plan=draft, snapshot=self.read("previewPlan", plan=draft)["snapshot"])

    def test_explicit_ordinary_value_uses_mode_and_shares_receipt(self):
        p = self.make()
        args = self.change(p, 0.8)
        self.begin()
        proposed = self.propose("请把日常回踩的缩量上限改为0.80倍", args)
        self.assertEqual(proposed["status"], "running")
        self.assertIn("matched", self.record()["effect"])
        self.assertEqual(self.finish(proposed)["status"], "done")
        row = self.record()
        self.assertEqual(row["after"]["plan"]["params"]["ratio"], 0.8)
        receipt = self.core.storage.get_receipt(row["requestId"])
        self.assertEqual(receipt["commandName"], WRITE)
        p = row["after"]["plan"]
        self.begin()
        self.assertEqual(
            self.propose("只是试算日常回踩的缩量上限改为0.90倍", self.change(p, 0.9))["status"], "pending"
        )
        self.send("stop", planId=self.core.read("business.state", dict(sessionId="hub"))["plan"]["id"])
        self.send("mode", mode="read")
        self.begin()
        with self.assertRaisesRegex((DomainError, CoreError), "只读"):
            self.propose("日常回踩的缩量上限改为0.90倍", self.change(p, 0.9))

    def test_stale_human_edit_and_inflight_conflict_are_not_silent(self):
        p = self.make()
        self.begin()
        plan = self.propose("日常回踩的缩量上限改为0.8倍", self.change(p, 0.8))
        new = self.write("savePlan", **{"plan": dict(p, name="新回踩")})["plan"]
        self.assertEqual(self.finish(plan)["status"], "failed")
        self.assertIn(new, self.read()["plans"])
        self.begin()
        plan = self.propose("新回踩的缩量上限改为0.9倍", self.change(new, 0.9))
        self.send("begin", planId=plan["id"], index=0)
        cid = uuid4().hex
        collision = self.core.execute(cid, "web-panel", dict(name=WRITE, input=self.change(new, 0.6)))
        self.assertEqual(collision["status"], "conflict")
        self.assertIsNone(self.core.storage.get_receipt(cid))
        self.assertIn(new, self.read()["plans"])

    def test_auto_mode_requires_owner_for_manual_tracking_and_full_publication(self):
        self.begin()
        self.send("mode", mode="auto")
        self.begin()
        d = track([A, B])
        args = dict(op="startTrack", track=d, snapshot=self.read("previewTrack", track=d)["snapshot"])
        with self.assertRaisesRegex((DomainError, CoreError), "范围"):
            self.propose("发起跟踪", args, allowed=[A])
        plan = self.propose("发起跟踪", args, allowed=[A, B])
        self.assertEqual(plan["status"], "pending")
        effect = self.record()["effect"]
        self.assertEqual(effect["rules"][0]["name"], "稳步上升")
        self.assertEqual(effect["included"], [A, B])
        self.assertEqual(self.read("tracking")["rows"], [])
        done = self.finish(plan)
        self.assertEqual(done["status"], "done", done)
        self.assertEqual(self.read("tracking")["counts"], dict(waiting=2))
        self.begin()
        run = dict(ruleKey="steadyRise", targetDate=TARGET)
        snap = self.read("previewRun", **run)
        plan = self.propose("正式发布稳步上升", dict(op="evaluate", snapshot=snap["snapshot"], **run))
        self.assertEqual(plan["status"], "pending")
        done = self.finish(plan)
        self.assertEqual(done["status"], "done", done)
        self.assertEqual(len(self.core.read(daily.READ, run)["evaluations"]), 1)
        with self.assertRaises((DomainError, CoreError)):
            self.core.execute(uuid4().hex, Actor.agent_actor("hub"), dict(name=daily.RUN, input=run))

    def test_manual_approval_counts_only_included_members(self):
        first = track([A])
        self.write("startTrack", track=first, snapshot=self.read("previewTrack", track=first)["snapshot"])

        def skip(ids):
            d = track(ids, goal="另一个目标")
            return dict(
                op="startTrack",
                track=d,
                snapshot=self.read("previewTrack", track=d)["snapshot"],
                overlap="skip",
            )

        self.begin()
        with self.assertRaisesRegex((DomainError, CoreError), "没有需要发起"):
            self.propose("跳过已有跟踪", skip([A]))
        plan = self.propose("跳过已有跟踪", skip([A, B]))
        self.assertEqual(self.record()["effect"]["included"], [B])
        self.assertEqual(self.finish(plan)["status"], "done")
        self.assertEqual(self.read("tracking")["counts"], dict(waiting=2))

    def test_definition_and_selected_dependency_require_confirmation_and_fresh_trial(self):
        p = self.make()
        self.begin()
        trial = dict(definition=self.template("缩量回踩", "pull"), version=1)
        trial["definition"]["params"]["ratio"]["default"] = 0.8
        snap = self.read("previewDefinition", **trial)
        args = dict(op="saveDefinition", snapshot=snap["snapshot"], **trial)
        plan = self.propose("保存新版", args)
        self.assertEqual(plan["status"], "pending")
        self.assertIn("缩量上限 0.7倍 → 0.8倍", self.record()["effect"]["changes"])
        done = self.finish(plan)
        self.assertEqual(done["status"], "done", done)
        self.assertIn(p, self.read()["plans"])
        self.begin()
        update = dict(id="pull", version=2, planIds=[p["id"]])
        args = dict(op="upgrade", snapshot=self.read("previewUpgrade", **update)["snapshot"], **update)
        plan = self.propose("让日常回踩升级到新版", args)
        self.assertEqual(plan["status"], "pending")
        self.assertEqual(self.record()["effect"]["items"][0]["before"], p)
        self.remove_bars(TARGET, [B])
        self.assertEqual(self.finish(plan)["status"], "failed")
        self.assertIn(p, self.read()["plans"])

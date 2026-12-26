"""会话引用只读，固定插入时的版本、原发布和逐股证据。"""

from test_investment_hub import HubBase, TARGET, daily, DomainError
from test_tracking import track, A, B


class HubReferences(HubBase):
    def fix(self, kind, key, **filters):
        return self.command(
            "collaboration.reference.fix",
            dict(
                sessionId="session-a",
                label="投研中枢",
                object=dict(kind="investment", id=key),
                conditions=dict(source="investment", filters=dict(investment=dict(kind=kind, **filters))),
            ),
        )["reference"]

    def test_frozen_plan_sample_and_run_in_native_context(self):
        ran = self.command(daily.RUN, dict(targetDate=TARGET))["evaluations"]
        eid = next(e["evaluationId"] for e in ran if e["ruleKey"] == "volumeMove")
        case = dict(targetDate=TARGET, version=1, evaluationId=eid, securityIds=[B], slice="changed")
        plan = self.fix("plan", "volumeMove", version=1)
        result = self.fix("review", "volumeMove", **case)
        self.assertEqual(self.fix("review", "volumeMove", **case), result)
        d = track([A, B])
        bid = self.write("startTrack", track=d, snapshot=self.read("previewTrack", track=d)["snapshot"])[
            "batchId"
        ]
        batch = self.fix("track", bid, targetDate="2026-11-11", securityIds=[B])
        refs = [plan, result, batch]
        self.command(
            "collaboration.reference.bind",
            dict(sessionId="session-a", nativeMessageId="user1", contextRefs=[r["refId"] for r in refs]),
        )
        self.write("advanceTracks")
        old = plan["object"]["snapshot"]["plan"]
        self.write("savePlan", plan=dict(old, params=dict(old["params"], multiple=8)))
        self.restart()
        for r in refs:
            got = self.core.read(
                "collaboration.context",
                dict(sessionId="session-a", nativeMessageId="user1", contextRef=r["refId"]),
            )["reference"]
            self.assertEqual(got["object"], r["object"])
            self.assertEqual(got["conditions"], r["conditions"])
        self.assertEqual(result["object"]["snapshot"]["plan"], old)
        self.assertTrue(result["object"]["snapshot"]["rows"][B]["changed"])
        self.assertEqual(list(batch["object"]["snapshot"]["timeline"]), [B])
        self.assertEqual(batch["object"]["snapshot"]["batch"]["securityIds"], [B])
        self.assertEqual(batch["object"]["snapshot"]["timeline"][B][-1]["status"], "waiting")
        self.assertEqual(self.read("tracking")["counts"], dict(expired=1, confirmed=1))
        with self.assertRaisesRegex(DomainError, "发布"):
            self.fix("result", "steadyRise", **case)

    def test_replay_trial_retains_params_without_publishing(self):
        ref = self.fix(
            "result", "volumeMove", version=1, targetDate=TARGET, securityIds=[B], adjust=dict(multiple=9)
        )
        snap = ref["object"]["snapshot"]
        self.assertEqual(snap["plan"]["params"]["multiple"], 9)
        self.assertFalse(snap["rows"][B]["matched"])
        self.assertEqual(self.core.read(daily.READ, dict(targetDate=TARGET))["evaluations"], [])

"""规则创造、业务授权、条件与档案版本的可重建场景。"""
from datetime import date
import unittest

from test_monitoring_service import MonitoringTestBase, TARGET, beijing
import test_business_plans as business
from dailyscreen_plugin.domain import DomainError
from dailyscreen_plugin.monitoring import creation as c, indicators
from dailyscreen_plugin.monitoring.builtin import Day
from dailyscreen_plugin.monitoring.formula import Series, TREND


def submit(core, spec, request_id):
    preview = core.read(c.READ, dict(rule=spec))
    return core.execute(request_id, "web-panel", dict(name=c.APPLY, input=dict(
        rule=dict(spec, snapshot=preview["snapshot"]))))["result"]


def seed_rules(core, day):
    smooth, pullback = core.read(c.READ)["examples"][:2]
    submit(core, dict(definition=smooth, date=day, op="save"), "seed-smooth")
    submit(core, dict(definition=pullback, date=day, op="enable"), "seed-pullback")


class Expressions(unittest.TestCase):
    def test_measurement_does_not_depend_on_cutoff(self):
        rows, _ = indicators.candidate({}, TREND, None)
        d = c.examples(rows)[0]
        fields = c.validate(d, rows)
        prices = [10]*19 + [13.5, 12]
        series = Series(prices)
        bars = [Day(str(i), price, 100) for i, price in enumerate(prices)]
        def run():
            return c.evaluate(d, fields, bars, series, {}, True)
        a = run()
        self.assertTrue(a["matched"])
        self.assertEqual(a["readings"], {"v0": dict(value=0.4, net=2, path=5, start="0", end="20", unit="*")})
        d["conditions"][0][2] = 0.45
        b = run()
        self.assertFalse(b["matched"])
        self.assertEqual(b["readings"], a["readings"])
        series = Series([10]*19+[None, 12])
        self.assertIn("缺失", run()["readings"]["v0"]["reason"])
        self.assertIsNone(run()["matched"])

    def test_pullback_offsets_and_comparison(self):
        d = c.examples({})[1]
        fields = c.validate(d, {})
        def result(last, volume):
            prices = [10]*20+[12, 11.9, 11.8, last]
            bars = [Day(str(i), price, volume if i>=21 else 100) for i, price in enumerate(prices)]
            return c.evaluate(d, fields, bars, Series(prices), {}, True)
        for last in (11.28, 11.64):
            self.assertTrue(result(last, 69)["matched"])
            self.assertFalse(result(last, 70)["matched"])
        self.assertFalse(result(11.65, 69)["matched"])
        d["conditions"][3][2]["column"] = 0
        with self.assertRaisesRegex(DomainError, "同单位"):
            c.validate(d, {})

    def test_catalog_is_closed(self):
        d = c.examples({})[1]
        for bad in [dict(d, id="steadyRise"), dict(d, join="exec"),
                    dict(d, display=dict(d["display"], code="script")),
                    dict(d, measures=[dict(metric="volume", offset=-1, window=2)])]:
            with self.assertRaises(DomainError):
                c.validate(bad, {})


class CreationTest(MonitoringTestBase):
    def setUp(self):
        super().setUp()
        self.import_codes(["000001", "600519"])
        self.refresh_market()
        self.clock.value = beijing("2026-11-13T18:00:00+08:00")
        self.smooth, self.pullback = self.core.read(c.READ)["examples"][:2]

    def test_builtin_library_is_available_before_saving_and_preserves_derived_parameters(self):
        from dailyscreen_plugin.monitoring import parameters as p
        initial = self.core.read(c.READ)
        self.assertFalse(initial["rules"])
        self.assertEqual([r["name"] for r in initial["builtins"]], ["量价异动", "稳步上升", "回撤修复"])
        profiles = initial["builtinIndicators"]
        self.assertTrue(profiles.keys() >= initial["metrics"].keys())
        for base in initial["builtins"]:
            self.assertTrue(all(profiles[k]["formula"] for k in base["indicators"]))
            definition = c.example("copy_" + base["id"], "自定义" + base["name"],
                                   [dict(metric="imports")], [[0, "gte", 1]], base["id"])
            submit(self.core, dict(definition=definition), definition["id"])
        self.assertEqual(self.core.read(c.READ)["builtins"], initial["builtins"])
        self.assertFalse(self.core.read(indicators.READ)["items"])
        self.command(p.APPLY, dict(expectedVersion=1, changes=dict(steadyRise=dict(slopePct=1.25, enabled=False))))
        updated = self.core.read(c.READ)
        trend = next(r for r in updated["builtins"] if r["id"] == "steadyRise")
        self.assertEqual((trend["enabled"], trend["version"]), (False, 2))
        self.assertIn("1.25%", trend["conditions"])
        saved = next(r for r in updated["rules"] if r["definition"]["base"] == "steadyRise")
        self.assertIn("0.3%", saved["core"]["conditions"])
        self.assertEqual(saved["core"]["version"], 1)
        self.assertFalse(saved["enabled"])
        self.assertIn("趋势斜率", saved["indicators"])
        self.assertIn("累计入选天数", saved["indicators"])

    def test_history_and_trial_scope(self):
        self.dismiss("000001.SZ")
        with self.core.storage.transaction() as conn:
            self.assertNotIn("000001.SZ", c.business_facts(conn, date(2026,11,12))[1])
            self.assertEqual(c.business_facts(conn, date(2026,11,13))[1]["000001.SZ"], 1)
        spec = dict(definition=self.smooth, date="2026-11-05")
        result = self.core.read(c.READ, dict(rule=spec, securityIds=["000001.SZ"], sessionId="s", share=True))
        self.assertEqual(result["counts"]["total"], 1)
        self.assertIn("returnPct", result["items"][0]["forward"])
        export = dict(rule=dict(spec, snapshot=result["snapshot"]), securityIds=["000001.SZ"],
                      sessionId="s", export=True)
        report = self.core.read(c.READ, export)["markdown"]
        self.assertIn("000001.SZ", report)
        self.assertNotIn("600519.SH", report)
        self.assertIn("后 5 日", report)
        with self.assertRaisesRegex(DomainError, "依据"):
            self.core.read(c.READ, dict(export, securityIds=None))
        self.assertEqual(self.core.read(c.READ, dict(sessionId="s"))["draft"]["rule"], spec)
        self.assertIsNone(self.core.read(c.READ, dict(sessionId="other"))["draft"])
        self.assertFalse(self.core.read(c.READ)["rules"])
        self.assertFalse(self.core.read(indicators.READ)["items"])
        with self.assertRaises(DomainError):
            self.command(c.APPLY, dict(sessionId="s", rule=dict(spec, snapshot=result["snapshot"])))

    def test_save_enable_disable_and_upgrade(self):
        seed_rules(self.core, TARGET)
        rules = {r["definition"]["id"]: r for r in self.core.read(c.READ)["rules"]}
        self.assertTrue(rules["pullback"]["enabled"])
        self.assertFalse(rules["smooth"]["enabled"])
        self.assertEqual(rules["pullback"]["definition"]["display"], self.pullback["display"])
        submit(self.core, dict(definition=self.smooth, version=1, op="enable"), "enable")
        with self.core.storage.transaction() as conn:
            batch, _ = indicators.candidate(indicators.load(conn), dict(TREND, window=30), 1)
            indicators.persist(conn, batch, "2026-11-13")
        updated = self.core.read(c.READ)["rules"][-1]
        self.assertEqual(updated["version"], 3)
        self.assertTrue(updated["enabled"])
        self.assertEqual(updated["definition"]["measures"][0]["ref"][2], 2)
        submit(self.core, dict(definition=updated["definition"], version=3, op="disable"), "disable")
        self.assertFalse(self.core.read(c.READ)["rules"][-1]["enabled"])

    def test_readonly_mode_and_conflict(self):
        spec = dict(definition=self.pullback, op="enable")
        preview = self.core.read(c.READ, dict(rule=spec))
        payload = dict(rule=dict(spec, snapshot=preview["snapshot"]))
        with self.core.storage.transaction() as conn:
            conn.execute("INSERT OR REPLACE INTO business_modes VALUES('*','read')")
        self.assertEqual(self.core.read(c.READ)["mode"], "read")
        with self.assertRaisesRegex(DomainError, "只读"):
            self.command(c.APPLY, payload)
        with self.core.storage.transaction() as conn:
            conn.execute("UPDATE business_modes SET mode='smart'")
        self.dismiss("000001.SZ")
        with self.assertRaisesRegex(DomainError, "重新核对"):
            self.command(c.APPLY, payload)
        self.assertFalse(self.core.read(c.READ)["rules"])

    agent_actor = staticmethod(business.CollaborationTestBase.agent_actor)
    human_actor = staticmethod(business.CollaborationTestBase.human_actor)
    command_as = business.CollaborationTestBase.command_as
    execute_as = business.CollaborationTestBase.execute_as
    start = business.BusinessTest.start
    send = business.BusinessTest.send
    plan = business.BusinessTest.plan
    step = business.BusinessTest.step
    current = business.BusinessTest.current
    finish = business.BusinessTest.finish

    def test_conversation_requires_one_confirmation(self):
        self.start()
        spec = dict(definition=self.pullback, op="enable")
        preview = self.core.read(c.READ, dict(rule=spec, sessionId="s", share=True))
        item = dict(action="custom", rule=dict(spec, snapshot=preview["snapshot"]))
        plan = self.plan([item])
        self.assertEqual(plan["status"], "pending")
        self.assertEqual(self.current()["items"][0]["effect"]["counts"], preview["counts"])
        self.assertFalse(self.core.read(c.READ)["rules"])
        self.finish(plan)
        self.assertTrue(self.core.read(c.READ)["rules"][0]["enabled"])

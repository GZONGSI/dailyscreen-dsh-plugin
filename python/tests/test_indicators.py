"""工单 05。可复用的趋势效率 → 强度 → 规则引用链。"""
import unittest
from unittest.mock import patch

import test_business_plans as business
from test_monitoring_service import MonitoringTestBase, TARGET, beijing
from dailyscreen_plugin.domain import DomainError
from dailyscreen_plugin.monitoring import indicators as library
from dailyscreen_plugin.monitoring.formula import TREND, Series, compile_formula

ID = TREND["id"]
REF = ["ref", ID, 1, 20, "value"]
STRENGTH = dict(id="strength", name="强度", meaning="方向效率的绝对值", unit="ratio",
                limits="不区分方向", formula=["abs", REF])
RULE = dict(STRENGTH, id="signal", name="强度门槛", formula=["ref", "strength", 1, None, "value"])


def seed_chain(conn):
    for d in (TREND, STRENGTH):
        batch, _ = library.candidate(library.load(conn), d, None)
        library.persist(conn, batch, "2026-12-22")
    library.save_rule(conn, RULE, 0.3, False, "2026-12-22")
    library.save_rule(conn, dict(RULE, id="direct", formula=REF), 0.2, True, "2026-12-22")
    library.record_usage(conn, "direct", 1, "2026-12-22")


class FormulaTest(unittest.TestCase):
    def test_trend_reference_and_reuse(self):
        from dailyscreen_plugin.protocol import READ_KINDS
        self.assertIn(library.READ, READ_KINDS)
        batch, _ = library.candidate({}, TREND, None)
        report = batch[ID, 1]["report"]
        self.assertEqual(report["minBars"], 21)
        self.assertEqual(report["randomCases"], 32)
        self.assertAlmostEqual(report["real"]["000039.SZ"]["value"], 0.352727272727)
        self.assertIsNone(report["real"]["301661.SZ"]["value"])
        self.assertEqual([r["value"] for r in report["cases"][:7]], [1, -1, 0, 1/3, 0, None, None])
        s = Series([1, 3, 2, 4, 3, None])
        a = compile_formula(TREND, {}, 4)
        self.assertEqual(s.result(a, 4)["value"], 1/3)
        count = len(s.cache)
        self.assertEqual(s.result(a, 4)["value"], 1/3)
        self.assertEqual(len(s.cache), count)
        self.assertIn("缺失", s.result(a)["reason"])
        self.assertNotEqual(s.result(compile_formula(TREND, {}, 3), 4)["value"], 1/3)

    def test_reject(self):
        for expr, reason in [
            (["lag", "close", -1], "未来"), (["exec", "pass"], "不支持"),
            (["ref", "strength", 1, None, "value"], "循环"),
            (REF, "未准入"), (["div", "close", 0], "分母"),
            (["add", "close", 1], "单位"), (["if", 0, 1, 2], "布尔"),
            (["div", "close", ["sub", "close", "close"]], "待验证"),
            (["div", "close", ["lag", "close", 251]], "窗口"),
        ]:
            with self.subTest(expr=expr), self.assertRaisesRegex(DomainError, reason):
                library.candidate({}, dict(STRENGTH, formula=expr), None)
        expr = "close"
        for _ in range(17):
            expr = ["abs", expr]
        with self.assertRaisesRegex(DomainError, "超限"):
            library.candidate({}, dict(STRENGTH, formula=expr), None)
        with self.assertRaisesRegex(DomainError, "实测"):
            library.candidate({}, dict(TREND, formula=["abs", TREND["formula"]]), None)
        for n in (True, 1, 251, 2.5):
            with self.assertRaises(DomainError):
                compile_formula(TREND, {}, n)


class TrialTest(MonitoringTestBase):
    def test_ephemeral(self):
        self.import_codes(["000001"])
        self.clock.value = beijing("2026-11-13T18:00:00+08:00")
        self.refresh_market()
        data = dict(indicator=dict(definition=TREND, window=4), targetDate=TARGET, securityId="000001.SZ")
        with self.assertRaisesRegex(DomainError, "范围"):
            self.core.read(library.READ, dict(data, securityIds=[]))
        trial = self.core.read(library.READ, data)["trial"]
        self.assertEqual((trial["minBars"], trial["value"]), (5, 1))
        self.assertEqual(self.core.read(library.READ)["items"], [])


class AdmissionTest(business.CollaborationTestBase):
    start = business.BusinessTest.start
    send = business.BusinessTest.send
    plan = business.BusinessTest.plan
    step = business.BusinessTest.step
    current = business.BusinessTest.current
    finish = business.BusinessTest.finish

    def query(self, **spec):
        return self.core.read(library.READ, dict(indicator=spec))

    def submit(self, **spec):
        self.start()
        return self.plan([dict(action="indicator", indicator=spec)], intent="choose")

    def seed(self):
        with self.core.storage.transaction() as conn:
            seed_chain(conn)

    def test_mode_dedup_and_delete(self):
        self.start()
        self.send("mode", mode="read")
        self.assertEqual(self.query(definition=TREND)["candidate"][0]["report"]["minBars"], 21)
        with self.assertRaisesRegex(DomainError, "只读"):
            self.submit(definition=TREND)
        self.assertEqual(self.query()["items"], [])
        self.send("mode", mode="smart")
        first = self.submit(definition=TREND)
        self.assertEqual(first["status"], "running")
        self.finish(first)
        row = self.current()["items"][0]
        self.assertEqual(self.core.receipt(row["requestId"])["result"], row["after"])
        for word in ("趋势效率", "方向效率", "净位移"):
            self.assertEqual(self.query(search=word)["items"][0]["id"], ID)
        same = dict(TREND, id="other", name="另一名称", aliases=[])
        self.assertEqual(self.query(definition=same)["reuse"]["id"], ID)
        self.assertEqual(self.submit(definition=same)["unchanged"], 1)
        self.assertEqual(self.query(definition=TREND)["reuse"]["id"], ID)
        self.assertFalse(self.query(id=ID)["references"])
        self.finish(self.submit(op="delete", id=ID, version=1))
        self.assertEqual(self.query()["items"], [])

    def test_upgrade_conflict_and_history(self):
        self.seed()
        change = dict(definition=dict(TREND, window=30), baseVersion=1)
        plan = self.submit(**change)
        self.assertEqual(plan["status"], "pending")
        self.assertEqual(len(self.current()["items"][0]["effect"]["impact"]), 4)
        with self.core.storage.transaction() as conn:
            library.record_usage(conn, "direct", 1, "2026-12-23")
        self.send("allow", planId=plan["id"])
        self.assertEqual(self.send("begin", planId=plan["id"], index=0)["status"], "failed")
        self.assertEqual(self.query(id=ID)["version"], 1)
        self.finish(self.submit(**change))
        self.assertFalse(self.query(id="signal")["enabled"])
        self.assertTrue(self.query(id="direct")["enabled"])
        for v in (1, 2):
            self.assertEqual(self.query(id="signal", version=v)["definition"]["formula"][2], v)
            self.assertEqual(self.query(id="strength", version=v)["definition"]["formula"][1][2], v)
        self.finish(self.submit(op="archive", id=ID, version=1))
        self.assertEqual(self.query(id=ID, version=1)["definition"], TREND)
        with self.assertRaisesRegex(DomainError, "正式使用"):
            self.submit(op="delete", id=ID, version=2)

    def test_partial_write_rolls_back_with_receipt(self):
        self.seed()
        persist = library.persist

        def fail(conn, batch, stamp):
            key = next(iter(batch))
            persist(conn, {key: batch[key]}, stamp)
            raise ValueError("模拟第二项发布失败")

        plan = self.submit(definition=dict(TREND, window=21), baseVersion=1)
        self.send("allow", planId=plan["id"])
        with patch.object(library, "persist", fail):
            self.assertEqual(self.step(plan)["status"], "failed")
        self.assertIsNone(self.core.storage.get_receipt(self.current()["items"][0]["requestId"]))
        for key in (ID, "strength", "direct", "signal"):
            self.assertEqual(self.query(id=key)["version"], 1)

    def test_archive_keeps_existing_usage_and_rejects_new_references(self):
        self.seed()
        self.finish(self.submit(op="archive", id=ID, version=1))
        with self.core.storage.transaction() as conn:
            library.record_usage(conn, "direct", 1, "2026-12-24")
        self.assertEqual(self.query(id="direct")["usage"], ["2026-12-22", "2026-12-24"])
        self.assertNotIn(ID, [r["id"] for r in self.query()["items"]])
        archived = next(r for r in self.query(search="")["items"] if r["id"] == ID)
        self.assertEqual(archived["status"], "archived")
        with self.assertRaisesRegex(DomainError, "归档"):
            self.query(definition=dict(STRENGTH, id="new"))

    def test_indirect_cycle_and_forged_evidence(self):
        self.seed()
        with self.assertRaisesRegex(DomainError, "循环"):
            self.submit(definition=dict(TREND, formula=RULE["formula"]), baseVersion=1)
        with self.assertRaisesRegex(DomainError, "未知入库字段"):
            self.submit(definition=TREND, report={"passed": True})
        with self.assertRaisesRegex(DomainError, "窗口"):
            self.query(definition=dict(STRENGTH, id="test", formula=["ref", ID, 1, None, "value"]))

    def test_fault_and_repair(self):
        self.seed()
        self.finish(self.submit(op="fault", id=ID, version=1, reason="口径需核对"))
        bad = self.query(id=ID)
        self.assertEqual(bad["status"], "fault")
        self.assertTrue(self.query(id="signal")["paused"])
        self.assertFalse(self.query()["items"])
        self.assertIn(["2026-12-22"]*2, [i["usage"] for i in bad["references"]])
        with self.core.storage.transaction() as conn:
            with self.assertRaisesRegex(DomainError, "异常"):
                library.record_usage(conn, "signal", 1, TARGET)
        with self.assertRaises(DomainError):
            self.submit(definition=dict(TREND, formula=["exec", 1]), baseVersion=1)
        self.finish(self.submit(definition=TREND, baseVersion=1))
        self.assertEqual(self.query(id=ID)["version"], 2)
        self.assertEqual(self.query(id=ID, version=1)["status"], "fault")
        self.assertEqual(self.query(id="signal")["version"], 2)

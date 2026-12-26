"""从规则创造到每日发布、历史与独立统计。"""
from unittest.mock import patch

from test_creation import submit
from test_monitoring_service import MonitoringTestBase, TARGET, beijing
from dailyscreen_plugin.domain import DomainError
from dailyscreen_plugin.monitoring import boards, creation, daily, history, indicators, parameters as p
from dailyscreen_plugin.monitoring.formula import TREND


class CustomBoardsTest(MonitoringTestBase):
    def setUp(self):
        super().setUp()
        self.import_codes(["000001", "600519"])
        self.refresh_market()
        self.clock.value = beijing("2026-11-13T18:00:00+08:00")
        self.command(p.APPLY, dict(expectedVersion=1,changes=dict(steadyRise=dict(slopePct=0.2))))
        self.key = "joined"
        self.d = creation.example(self.key, "入组上升", [
            dict(metric="member", groupId=self.default_group()["groupId"]),
            dict(metric="return", window=3)], [[0,"eq",1],[1,"gt",0]], "steadyRise")
        self.d["display"].update(type="观察中", sort=1, columns=[1], chart=20)
        submit(self.core, dict(definition=self.d, op="enable"), "publish")

    def read(self, op, **kwargs):
        return self.core.read(op, dict(ruleKey=self.key, **kwargs))

    def test_join_and_historical_stats(self):
        self.observe("000001.SZ")
        with patch.object(daily, "timeline", wraps=daily.timeline) as timer:
            self.command(daily.RUN, dict(targetDate=TARGET))
            self.assertEqual(timer.call_count, 2)
        data = self.read(boards.BOARD)
        self.assertEqual(data["counts"]["steadyRise"]["changed"], 0)
        self.assertEqual(data["counts"]["steadyRise"]["matched"], 1)
        stock, = data["items"]
        self.assertEqual((stock["changed"], stock["reason"], stock["kind"]), (True,"入组后新进入","观察中"))
        self.assertEqual(len(stock["chart"]), 20)
        self.assertEqual(stock["measurements"]["previous"], False)
        report = self.read(boards.STATISTICS, period=1, paged=True)
        with self.assertRaisesRegex(DomainError, "原统计榜单"):
            self.core.read(boards.STATISTICS, dict(ruleKey="volumeMove", cursor=report["cursor"], cancel=True))
        self.read(boards.STATISTICS, cursor=report["cursor"], cancel=True)
        stats = self.read(boards.STATISTICS, period=1)
        self.assertEqual(len(stats["groups"]["条件变化"]["新进入"]), 1)
        self.assertEqual(len(stats["days"][0]["changed"]), 1)
        self.assertEqual(self.read(boards.STATISTICS, period=1, filters=dict(group="@unobserved"))["stocks"], 0)

    def test_versions_trial_restore_and_disable(self):
        self.observe("000001.SZ")
        self.command(daily.RUN, dict(targetDate=TARGET))
        first = self.read(boards.BOARD)["meta"]["evaluationId"]
        change = {self.key: dict(importDays=3, limit1=90)}
        trial = self.read(p.TRIAL, variants=[change])
        self.assertEqual(trial["days"][0]["variants"][1][self.key]["removed"], ["000001.SZ"])
        args = dict(ruleKey=self.key, expectedVersion=1, changes=change)
        self.command(p.APPLY, args)
        with self.assertRaises(DomainError):
            self.command(p.APPLY, args)
        self.assertEqual(self.read(boards.BOARD)["items"], [])
        self.assertEqual(self.read(boards.BOARD, version=1)["items"][0]["kind"], "观察中")
        self.assertEqual(self.core.read(p.CATALOG, dict(ruleKey="steadyRise"))["version"], 2)
        self.command(p.APPLY, dict(expectedVersion=2, ruleKey=self.key, restore=1))
        self.assertEqual(self.read(p.CATALOG)["version"], 3)
        self.assertEqual(self.read(boards.BOARD)["meta"]["coverage"]["importDays"], 60)
        self.command(p.APPLY, dict(expectedVersion=3, changes={self.key:dict(enabled=False)}))
        self.assertIsNone(self.read(boards.BOARD)["meta"])
        self.assertTrue(self.read(boards.BOARD,evaluationId=first)["items"])
        self.assertFalse(self.core.read(creation.READ)["rules"][0]["enabled"])
        self.command(p.CONTROL, dict(ruleKey=self.key, action="pause"))
        self.assertEqual(self.read(p.CATALOG)["job"]["state"], "paused")

    def test_resume_keeps_original_and_does_not_duplicate_a_same_day_event(self):
        self.observe("000001.SZ")
        self.command(daily.RUN, dict(targetDate=TARGET))
        original = self.read(boards.BOARD)["meta"]["evaluationId"]
        self.command(p.APPLY, dict(expectedVersion=1, changes={self.key: dict(enabled=False)}))
        self.command(p.APPLY, dict(expectedVersion=2, ruleKey=self.key, restore="default"))
        self.assertEqual(self.read(boards.BOARD)["meta"]["version"], 3)
        self.assertEqual(self.read(boards.BOARD, evaluationId=original)["meta"]["version"], 1)
        self.assertEqual(len(self.read(boards.STATISTICS, period=1)["days"][0]["changed"]), 1)
        self.assertEqual(len(self.read(daily.READ, targetDate=TARGET, history=True)["evaluations"]), 2)

    def test_missing_previous_is_not_a_signal(self):
        d = creation.example("prior", "涨幅", [dict(metric="return", window=1)], [[0,"gt",0]])
        submit(self.core, dict(definition=d, op="enable"), "prior")
        self.remove_bars("2026-11-11", ["000001.SZ"])
        self.command(daily.RUN, dict(targetDate=TARGET))
        stock = self.core.read(boards.BOARD, dict(ruleKey="prior"))["items"][0]
        self.assertIsNone(stock["changed"])
        self.assertEqual(stock["reason"], "前值未知")

    def test_offline_backfill_skips_disabled_days(self):
        # 复制离线时间线，首次启用后有一个停用日，最后两日用同一版本判断。
        conn = self.core.storage.connect_worker()
        self.addCleanup(conn.close)
        service = self.core.monitoring
        service._auto_check = True
        with self.core.storage.transaction() as tx:
            chain = indicators.load(tx)
            v1 = chain[self.key, 1]
            v1.update(effective="2026-11-09")
            indicators.replace(tx, (self.key, 1), v1)
            for v, day, enabled in [(2, "2026-11-10", False), (3, "2026-11-11", True)]:
                row = dict(v1, enabled=enabled, effective=day)
                tx.execute("INSERT INTO indicator_versions VALUES(?,?,?)", (self.key,v,daily._json(row)))
            state = history.load(tx)
            state["start"] = "2026-11-09"
            history.save(tx, state)
        self.observe("000001.SZ")
        history.process(service, conn)
        self.assertEqual(self.read(p.CATALOG)["job"]["done"], 1)
        self.command(p.CONTROL, dict(ruleKey=self.key, action="pause"))
        history.process(service, conn)
        self.assertEqual(self.read(p.CATALOG)["job"]["done"], 1)
        self.command(p.CONTROL, dict(ruleKey=self.key, action="resume"))
        for _ in range(8):
            if not history.process(service, conn):
                break
        report = self.read(boards.STATISTICS, period=5)
        self.assertEqual([d.get("version") for d in report["days"]], [1,None,3,3,3])
        self.assertEqual(report["days"][0]["source"], "backfill")
        self.assertEqual(self.read(p.CATALOG)["job"]["state"], "idle")

    def test_fault_isolation_and_upgrade(self):
        d = self.core.read(creation.READ)["examples"][0]
        submit(self.core, dict(definition=d, op="enable"), "smooth")
        service = self.core.monitoring
        service._auto_check = True
        conn = self.core.storage.connect_worker()
        self.addCleanup(conn.close)
        with self.core.storage.transaction() as tx:
            indicators.apply(tx, dict(op="fault", id=TREND["id"], version=1, reason="核对"), TARGET)
        history.process(service, conn)
        self.assertEqual(self.core.read(p.CATALOG, dict(ruleKey="smooth"))["job"]["state"], "failed")
        self.assertIn("joined", self.read(boards.BOARD)["counts"])
        with self.core.storage.transaction() as tx:
            batch, _ = indicators.candidate(indicators.load(tx), dict(TREND, window=30), 1)
            indicators.persist(tx, batch, TARGET)
        history.process(service, conn)
        self.assertEqual(self.core.read(boards.BOARD, dict(ruleKey="smooth"))["meta"]["version"], 2)

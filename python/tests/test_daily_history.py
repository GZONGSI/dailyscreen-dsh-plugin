"""第二单只核对版本、试算、调度和业务授权。"""

import sys
from unittest.mock import patch
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from test_monitoring_service import MonitoringTestBase, TARGET, beijing, CATALOG
import test_business_plans
from dailyscreen_plugin.core import Core, CoreError
from dailyscreen_plugin.monitoring import parameters as p, history, daily


class ParameterTest(MonitoringTestBase):
    def setUp(self):
        super().setUp()
        self.import_codes(["600519", "000001"])
        self.refresh_market()

    def test_batch_conflict_restore_and_same_version_comparison(self):
        self.command(daily.RUN, {"targetDate": TARGET})
        prior = self.core.read(daily.READ, dict(targetDate=TARGET, ruleKey="volumeMove"))["evaluations"][0]
        variant = dict(volumeMove=dict(multiple=4), steadyRise=dict(residualPct=1.5))
        data = dict(expectedVersion=1, changes=variant, reason="比较")
        expected = self.core.read(p.PREVIEW, data)
        report = self.core.read(
            p.TRIAL,
            dict(
                targetDate=TARGET, ruleKey="volumeMove", variants=[dict(volumeMove=variant["volumeMove"]), dict(volumeMove=dict(multiple=2))]
            ),
        )
        base, a, b = [s["volumeMove"] for s in report["days"][0]["variants"]]
        self.assertEqual(base["matched"], ["600519.SH"])
        self.assertEqual(a["removed"], base["matched"])
        self.assertEqual(b["intersection"], base["matched"])
        restricted = self.core.read(p.TRIAL, dict(targetDate=TARGET, securityIds=[]))
        self.assertEqual(restricted["days"][0]["variants"][0]["volumeMove"]["subjects"], 0)
        self.assertEqual(self.core.read(p.CATALOG, dict(ruleKey="steadyRise"))["version"], 1)
        for changes in (
            dict(steadyRise=dict(importDays=0)),
            dict(steadyRise=dict(days=True)),
            dict(volumeMove=dict(foo=1)),
            dict(volumeMove=dict(multiple=4), drawdownRepair=dict(nearPct=20)),
            dict(steadyRise=dict(shrink=1.3)),
            dict(volumeMove=dict(multiple=float("inf"))),
        ):
            with self.assertRaises(CoreError):
                self.core.read(p.PREVIEW, dict(expectedVersion=1, changes=changes))
        with self.assertRaises(CoreError):
            self.command(
                p.APPLY,
                dict(expectedVersion=1, changes=dict(common=dict(importDays=5), steadyRise=dict(days=1))),
            )
        saved = self.command(p.APPLY, data, "same-apply")
        self.assertEqual(saved, self.command(p.APPLY, data, "same-apply"))
        self.assertEqual(saved["diff"], expected["diff"])
        self.assertEqual(saved["targetDate"], TARGET)
        self.assertEqual(saved["evaluations"][0]["matched"], 0)
        with self.assertRaisesRegex(CoreError, "版本"):
            self.command(p.APPLY, data)
        old = self.core.read(daily.READ, dict(targetDate=TARGET, evaluationId=prior["evaluationId"]))
        self.assertEqual(old["evaluations"], [prior])
        latest = self.core.read(daily.READ, dict(targetDate=TARGET, ruleKey="volumeMove"))
        self.assertEqual(latest["evaluations"][0]["version"], 2)
        report = self.core.read(p.TRIAL, dict(start="2026-11-12", targetDate=TARGET, version=1))
        self.assertEqual(len(report["days"]), 2)
        self.assertEqual(report["days"][-1]["variants"][0]["volumeMove"]["matched"], base["matched"])
        for v, restore in [(2, "default"), (3, 2)]:
            self.assertEqual(
                self.command(p.APPLY, dict(ruleKey="volumeMove", expectedVersion=v, restore=restore))["version"], v + 1
            )
        self.assertEqual(self.core.read(p.CATALOG)["config"]["volumeMove"], expected["config"]["volumeMove"])

    def test_local_versions_scope_restore_and_batch_rollback(self):
        def published():
            return {e["ruleKey"]: e for e in self.core.read(daily.READ, dict(targetDate=TARGET))["evaluations"]}

        self.command(daily.RUN, dict(targetDate=TARGET))
        original = published()
        steady = dict(ruleKey="steadyRise")
        move = dict(ruleKey="volumeMove")
        self.command(p.APPLY, dict(**steady, expectedVersion=1, changes=dict(steadyRise=dict(days=16))))
        self.assertEqual(published()["volumeMove"], original["volumeMove"])
        self.assertEqual(published()["steadyRise"]["coverage"]["importDays"], 60)
        self.assertEqual(self.core.read(p.CATALOG, move)["version"], 1)
        with self.assertRaises(CoreError):
            self.core.read(p.TRIAL, dict(**move, version=2))
        with self.assertRaises(CoreError):
            self.command(p.APPLY, dict(**steady, expectedVersion=2, changes=dict(volumeMove=dict(baseDays=20))))
        payload = dict(changes=dict(volumeMove=dict(baseDays=20), steadyRise=dict(days=15)),
                       expectedVersions=dict(volumeMove=1, steadyRise=2))
        saved = self.command(p.APPLY, payload)
        self.assertEqual(saved["versions"], {"volumeMove": 2, "steadyRise": 3})
        self.assertEqual(len(saved["evaluations"]), 2)
        with self.assertRaises(CoreError):
            self.command(p.APPLY, dict(payload, expectedVersions=dict(volumeMove=2, steadyRise=2)))
        before = published()
        self.command(p.APPLY, dict(**steady, expectedVersion=3, restore="default"))
        self.assertEqual(published()["volumeMove"], before["volumeMove"])
        self.assertEqual(published()["drawdownRepair"], original["drawdownRepair"])
        self.assertEqual(published()["steadyRise"]["coverage"]["importDays"], 60)
        self.assertEqual(self.core.read(p.CATALOG, move)["version"], 2)
        self.assertEqual(list(self.core.read(p.CATALOG, steady)["config"]), ["steadyRise"])
        self.assertEqual(self.core.read(p.TRIAL, dict(**steady, version=2))["configs"][0]["steadyRise"]["days"], 16)

    def test_legacy_config_and_pause_resume_only_one_board(self):
        import json
        config = p.defaults()
        config["common"] = dict(importDays=42)
        with self.core.storage.transaction() as conn:
            conn.execute("INSERT INTO daily_versions VALUES(2,?,?,?,?,'workbench','')",
                         (TARGET, json.dumps(config), '[]', TARGET))
            conn.execute("INSERT OR REPLACE INTO daily_work VALUES(1,?)", (json.dumps(dict(
                paused=True, start=TARGET, signature=None, dates=[TARGET], total=1)),))
        self.command(p.CONTROL, dict(ruleKey="volumeMove", action="resume"))
        service = self.core.monitoring
        worker = self.core.storage.connect_worker()
        self.addCleanup(worker.close)
        service._auto_check = True
        history.process(service, worker)
        result = self.core.read(daily.READ, dict(targetDate=TARGET))["evaluations"]
        self.assertEqual([e["ruleKey"] for e in result], ["volumeMove"])
        self.assertEqual(result[0]["coverage"]["importDays"], 42)
        self.command(p.APPLY, dict(ruleKey="volumeMove", expectedVersion=2, restore=1))
        self.assertEqual(self.core.read(p.CATALOG, dict(ruleKey="volumeMove"))["version"], 3)
        other = self.core.read(p.CATALOG, dict(ruleKey="steadyRise"))
        self.assertEqual(other["job"]["state"], "paused")
        self.assertEqual(other["version"], 2)
        self.assertNotIn("importDays", other["config"]["steadyRise"])

    def test_suspension_signature_tracks_evidence_not_snapshot_ids(self):
        from datetime import date
        from dailyscreen_plugin.market import models, store
        day = date.fromisoformat(TARGET)
        with self.core.storage.transaction() as conn:
            def add(index, sid):
                record = models.Suspension(sid, models.SUSPENSION_CONTINUOUS, day, day)
                snap = models.StatusSnapshot(day, "test", None, (), (), (record,))
                store.insert_snapshot(conn, snap, snapshot_id=str(index), created_at=f"2099-01-0{index}")
                return history.signature(conn, TARGET)

            first = add(1, "600519.SH")
            second = add(2, "000001.SZ")
            self.assertNotEqual(first, second)
            self.assertEqual(second, add(3, "000001.SZ"))
            store.prune_snapshots(conn, keep=2)
            self.assertNotEqual(second, history.signature(conn, TARGET))

    def test_trial_pages_pin_rule_scope_and_inputs(self):
        args = dict(ruleKey="steadyRise", start="2026-11-12", targetDate=TARGET,
                    variants=[dict(steadyRise=dict(residualPct=1.5))])
        report = self.core.read(p.TRIAL, args)
        plan = self.core.read(p.TRIAL, dict(args, datesOnly=True))
        for offset, day in enumerate(report["days"]):
            page = self.core.read(p.TRIAL, dict(args, dayOffset=offset, snapshot=plan["snapshot"]))
            self.assertEqual(page["days"], [day])
            self.assertEqual(page["total"], 2)
        next_page = dict(args, dayOffset=1, snapshot=plan["snapshot"])
        with self.assertRaisesRegex(CoreError, "试算依据"):
            self.core.read(p.TRIAL, dict(next_page, securityIds=[]))
        with self.assertRaisesRegex(CoreError, "试算依据"):
            self.core.read(p.TRIAL, dict(next_page, variants=[]))
        self.command(p.APPLY, dict(expectedVersion=1, changes=args["variants"][0]))
        with self.assertRaisesRegex(CoreError, "试算依据"):
            self.core.read(p.TRIAL, next_page)

    def test_calculation_runs_after_snapshot_transaction(self):
        from dailyscreen_plugin.monitoring import boards
        worker = self.core.storage.connect_worker()
        self.addCleanup(worker.close)
        original = daily.calculate
        def calculate(*args):
            self.assertFalse(self.core.storage.connection.in_transaction)
            self.assertFalse(worker.in_transaction)
            return original(*args)
        args = dict(targetDate=TARGET, ruleKey="steadyRise", version=1)
        with patch.object(daily, "calculate", side_effect=calculate) as calls:
            self.command(daily.RUN, dict(targetDate=TARGET))
            self.command(p.APPLY, dict(expectedVersion=1, changes=dict(steadyRise=dict(days=40))))
            self.core.read(p.TRIAL, args)
            self.core.read(boards.BOARD, args)
            self.core.read(boards.STATISTICS, dict(args, period=2))
            self.core.monitoring._auto_check = True
            history.process(self.core.monitoring, worker)
            self.assertGreaterEqual(calls.call_count, 7)

    def test_precompute_without_write_lock_and_recheck(self):
        from unittest.mock import patch
        worker = self.core.storage.connect_worker()
        self.addCleanup(worker.close)
        compute = daily.compute_config

        def concurrent_write(*args):
            worker.execute("BEGIN IMMEDIATE")
            worker.execute("ROLLBACK")
            return compute(*args)

        payload = dict(expectedVersion=1, changes=dict(steadyRise=dict(days=40)))
        with patch.object(daily, "compute_config", concurrent_write):
            with patch.object(history, "signature", side_effect=["before", "after"]):
                with self.assertRaisesRegex(CoreError, "计算期间"):
                    self.command(p.APPLY, payload)
            self.assertEqual(self.core.read(p.CATALOG, dict(ruleKey="steadyRise"))["version"], 1)
            self.assertEqual(self.command(p.APPLY, payload)["version"], 2)

    def test_scope_burst_extends_one_window_and_immediate_check_interrupts_it(self):
        service = self.core.monitoring
        with patch("time.monotonic", side_effect=[100, 106, 116, 126, 136]):
            service.request_check(scope=True)
            self.assertEqual(service._scope_window[0], 112)
            service.request_check(scope=True)
            self.assertEqual(service._scope_window[0], 118)
            for _ in range(3):
                service.request_check(scope=True)
            self.assertEqual(service._scope_window[0], 145)
            service.request_check()
            self.assertEqual(service._scope_window[0], 0)

    def test_auto_waits_for_complete_market_run(self):
        service = self.core.monitoring
        conn = self.core.storage.connect_worker()
        self.addCleanup(conn.close)
        service._auto_check = True
        conn.execute("UPDATE market_runs SET status='running'")
        conn.commit()
        self.assertFalse(history.process(service, conn))
        self.assertFalse(self.core.read(daily.READ, dict(targetDate=TARGET))["evaluations"])
        conn.execute("UPDATE market_runs SET status='success'")
        conn.commit()
        history.process(service, conn)
        self.assertTrue(self.core.read(daily.READ, dict(targetDate=TARGET))["evaluations"])

    def test_resume_latest_first_and_correction(self):
        self.command(daily.RUN, dict(targetDate="2026-11-02"))
        service = self.core.monitoring
        conn = self.core.storage.connect_worker()
        self.addCleanup(conn.close)
        service._auto_check = True
        try:
            self.assertTrue(history.process(service, conn))
            self.assertEqual(self.core.read(p.CATALOG, dict(ruleKey="steadyRise"))["job"]["nextDate"], "2026-11-12")
            self.assertTrue(self.core.read(daily.READ, dict(targetDate=TARGET))["evaluations"])
            for k in p.DEFAULTS:
                self.command(p.CONTROL, dict(ruleKey=k, action="pause"))
            self.assertFalse(history.process(service, conn))
        finally:
            service._auto_check = False
        self.core.close()
        self.core = Core(
            self.data_dir,
            clock=self.clock,
            catalog=CATALOG,
            market_fixture=self.fixture,
            monitoring_auto=False,
            start_background=False,
        )
        self.assertEqual(self.core.read(p.CATALOG, dict(ruleKey="steadyRise"))["job"]["state"], "paused")
        self.command(p.CONTROL, dict(ruleKey="steadyRise", action="resume"))
        service = self.core.monitoring
        service._auto_check = True
        while history.process(service, conn):
            pass
        self.assertEqual(self.core.read(p.CATALOG, dict(ruleKey="steadyRise"))["job"]["done"], 10)

        def result(day):
            return self.core.read(daily.READ, dict(targetDate=day, ruleKey="steadyRise"))["evaluations"][0]

        self.assertEqual(result("2026-11-03")["source"], "backfill")
        before = result("2026-11-04")
        self.remove_bars("2026-11-05", ["000001.SZ"])
        conn.execute("UPDATE market_series SET series_version=series_version+1 WHERE security_id='000001.SZ'")
        while history.process(service, conn):
            pass
        self.assertEqual(result("2026-11-04"), before)
        for day in ["2026-11-05", TARGET]:
            self.assertEqual(result(day)["source"], "correction")

    def test_disabled_current_preserves_pinned_result(self):
        query = dict(targetDate=TARGET, ruleKey="steadyRise")
        self.command(daily.RUN, {"targetDate": TARGET})
        first = self.core.read(daily.READ, query)["evaluations"][0]
        self.command(p.APPLY, dict(expectedVersion=1, changes=dict(steadyRise=dict(enabled=False))))
        self.assertFalse(self.core.read(daily.READ, query)["evaluations"])
        pinned = dict(query, evaluationId=first["evaluationId"])
        self.assertEqual(self.core.read(daily.READ, pinned)["evaluations"], [first])
        with self.assertRaisesRegex(Exception, "已退役"):
            self.core.read(daily.READ, dict(query, evaluationId="legacy-evaluation"))

    def test_disabled_days_are_skipped(self):
        self.clock.value = beijing("2026-11-09T19:00:00+08:00")
        self.command(p.APPLY, dict(expectedVersion=1, changes=dict(steadyRise=dict(enabled=False))))
        self.clock.value = beijing("2026-11-13T19:00:00+08:00")
        self.command(p.APPLY, dict(ruleKey="steadyRise", expectedVersion=2, restore=1))
        self.command(daily.RUN, dict(targetDate="2026-11-11"))
        self.assertFalse(
            self.core.read(daily.READ, dict(targetDate="2026-11-11", ruleKey="steadyRise"))["evaluations"]
        )
        self.assertEqual(
            self.core.read(daily.READ, dict(targetDate=TARGET, ruleKey="steadyRise"))["evaluations"][0][
                "version"
            ],
            3,
        )


class CalendarStartupTest(MonitoringTestBase):
    def setUp(self):
        super().setUp()
        self.import_codes(["002594"])
        self.refresh_market()
        with self.core.storage.transaction() as conn:
            # 早期月份仍在库中，不能跨越八月缺口拼接覆盖。
            for table in ("market_calendar_days", "market_calendar_months"):
                conn.execute(f"DELETE FROM {table} WHERE month='2026-08'")
            conn.execute("DELETE FROM daily_work")
        self.worker = self.core.storage.connect_worker()
        self.addCleanup(self.worker.close)
        self.service = self.core.monitoring
        self.service._auto_check = True
        self.source = self.core.market.sources.calendar

    def board(self):
        return self.core.read("monitoring.daily.board", dict(ruleKey="drawdownRepair"))

    def test_calendar_only_retry_and_correction(self):
        self.command(daily.RUN, dict(targetDate=TARGET))
        before = self.board()
        self.assertEqual(before["gaps"][0]["status"], "calendar")
        original = before["meta"]["evaluationId"]
        with patch.object(self.source, "month", side_effect=OSError("offline")) as fetch:
            self.service._check_calendar(self.worker)
            self.service._check_calendar(self.worker)
            fetch.assert_called_once_with(2026, 8)
        self.assertEqual(self.board()["job"]["calendar"]["error"], "offline")
        self.assertEqual(self.board()["meta"]["evaluationId"], original)
        self.command(p.CONTROL, {"ruleKey": "drawdownRepair", "action": "calendar"})
        with patch.object(self.source, "month", wraps=self.source.month) as fetch:
            self.service._check_calendar(self.worker)
            history.process(self.service, self.worker)
            self.service._check_calendar(self.worker)
            fetch.assert_called_once_with(2026, 8)
        after = self.board()
        self.assertIsNone(after["job"]["calendar"])
        self.assertEqual(after["meta"]["source"], "correction")
        self.assertEqual(after["counts"]["drawdownRepair"]["matched"], 1)
        self.assertNotEqual(after["meta"]["evaluationId"], original)
        self.assertEqual(self.core.read(daily.READ, dict(targetDate=TARGET, evaluationId=original))
                         ["evaluations"][0]["items"][0]["matched"], None)

    def test_paused_or_disabled_does_not_fetch(self):
        for k in p.DEFAULTS:
            self.command(p.CONTROL, {"ruleKey": k, "action": "pause"})
        with patch.object(self.source, "month") as fetch:
            self.service._check_calendar(self.worker)
            with self.assertRaisesRegex(CoreError, "暂停"):
                self.command(p.CONTROL, {"ruleKey": "drawdownRepair", "action": "calendar"})
            self.command(p.CONTROL, {"ruleKey": "drawdownRepair", "action": "resume"})
            changes = {key: {"enabled": False} for key in p.DEFAULTS}
            self.command(p.APPLY, dict(expectedVersion=1, changes=changes))
            self.service._check_calendar(self.worker)
            fetch.assert_not_called()

    def test_slow_source_cannot_hold_write_lock_or_publish_after_stop(self):
        import threading
        blocked = threading.Event()
        entered = threading.Event()

        def slow(*args):
            entered.set()
            blocked.wait(5)
            return None

        with patch.object(self.source, "month", side_effect=slow):
            self.service.start()
            self.service.request_check()
            try:
                self.assertTrue(entered.wait(3))
                with self.core.storage.transaction() as conn:
                    self.assertFalse(conn.execute(
                        "SELECT 1 FROM market_calendar_months WHERE month='2026-08'"
                    ).fetchone())
                self.assertTrue(self.service.close())
            finally:
                blocked.set()


class ConversationTest(test_business_plans.CollaborationTestBase):
    start = test_business_plans.BusinessTest.start
    send = test_business_plans.BusinessTest.send
    plan = test_business_plans.BusinessTest.plan
    step = test_business_plans.BusinessTest.step
    current = test_business_plans.BusinessTest.current
    finish = test_business_plans.BusinessTest.finish

    def test_unrelated_parameter_cannot_reuse_authorized_value(self):
        self.start()
        self.send("mode", mode="smart")
        self.start()
        item = dict(action="parameters", changes=dict(
            volumeMove=dict(singlePct=1.5), steadyRise=dict(residualPct=1.5)
        ))
        plan = self.send("plan", items=[item], intent="specified", source="把稳步上升波动上限改为 1.5%")
        self.assertEqual(plan["status"], "pending")
        self.assertEqual(self.core.read(p.CATALOG, dict(ruleKey="steadyRise"))["version"], 1)
        diff = [dict(field="residualPct", ruleKey="steadyRise", after=1.5)]
        for text in ("不要把稳步上升波动上限改为1.5%", "试算稳步上升波动上限改为1.5%", "稳步上升日斜率下限改为1.5%"):
            self.assertFalse(p.specified_values(text, diff))
        self.assertTrue(p.specified_values("请把 DailyScreen 稳步上升的残差波动上限改为 1.5%，立即生效。", diff))

    def test_unrelated_board_does_not_invalidate_approval(self):
        self.start()
        self.send("mode", mode="smart")
        self.start()
        plan = self.plan([dict(action="parameters", changes=dict(steadyRise=dict(days=42)))], intent="choose")
        self.command(p.APPLY, dict(expectedVersion=1, changes=dict(volumeMove=dict(baseDays=12))))
        self.finish(plan)
        current = self.core.read(p.CATALOG)
        self.assertEqual(current["versions"], dict(volumeMove=2, steadyRise=2, drawdownRepair=1))
        self.assertEqual(current["config"]["volumeMove"]["baseDays"], 12)
        self.assertEqual(current["config"]["steadyRise"]["days"], 42)

    def test_authorization_and_stale_approval(self):
        self.start()
        item = dict(
            action="parameters", changes=dict(steadyRise=dict(residualPct=1.5), volumeMove=dict(baseDays=50))
        )
        self.send("mode", mode="read")
        self.start()
        with self.assertRaises(CoreError):
            self.plan([item])
        with self.assertRaises(CoreError):
            self.command_as(self.agent_actor("s"), p.APPLY, dict(expectedVersion=1, changes=item["changes"]))
        for mode in ["smart", "auto"]:
            self.send("mode", mode=mode)
            self.start()
            plan = self.plan([item], intent="choose")
            self.assertEqual(plan["status"], "pending")
            self.send("deny", planId=plan["id"])
            self.start()
            plan = self.send(
                "plan",
                items=[item],
                source="稳步上升波动上限改为 1.5%，量价异动基准均量窗口 50 日" if mode == "smart" else "稳步上升波动上限改为 1.8%",
                intent="specified",
            )
            self.assertEqual(plan["status"], "running")
            self.finish(plan)
            self.assertEqual(self.core.read(p.CATALOG, dict(ruleKey="steadyRise"))["history"][-1]["source"], "conversation")
            item = dict(action="parameters", changes=dict(steadyRise=dict(residualPct=1.8)))
        self.start()
        plan = self.plan(
            [dict(action="parameters", changes=dict(steadyRise=dict(days=45)))], intent="choose"
        )
        self.command(p.APPLY, dict(ruleKey="steadyRise", expectedVersion=3, restore="default"))
        self.send("allow", planId=plan["id"])
        self.assertEqual(self.send("begin", planId=plan["id"], index=0)["status"], "failed")
        self.assertEqual(self.core.read(p.CATALOG)["config"]["steadyRise"]["days"], 20)

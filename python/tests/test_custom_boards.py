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

    def test_monitoring_preferences_guard_scheduling_and_shared_scope(self):
        import uuid
        def save(value, expected):
            return self.core.execute(str(uuid.uuid4()), {"kind": "human", "id": "business-owner"},
                dict(name="settings.update", input=dict(key="monitoring", value=value, expected=expected)))

        defaults = self.core.read("settings.get")["monitoring"]
        self.assertEqual(defaults, dict(auto=True, backfill=True, importDays=60))
        with self.assertRaises(DomainError):
            save(dict(defaults, importDays=True), defaults)
        with self.assertRaises(DomainError):
            self.command("settings.update", dict(key="monitoring", value=defaults, expected=defaults))
        service = self.core.monitoring
        service._auto_check = True
        conn = self.core.storage.connect_worker()
        self.addCleanup(conn.close)
        spec = dict(definition=self.core.read(creation.READ)["examples"][0])
        trial = self.core.read(creation.READ, dict(rule=spec))
        paused = dict(auto=False, backfill=False, importDays=120)
        save(paused, defaults)
        with self.assertRaises(DomainError):
            save(defaults, defaults)
        with self.assertRaisesRegex(DomainError, "重新核对"):
            self.command(creation.APPLY, dict(rule=dict(spec, snapshot=trial["snapshot"])))
        self.assertFalse(history.process(service, conn))
        self.assertIsNone(self.read(boards.BOARD)["meta"])
        self.command(daily.RUN, dict(targetDate=TARGET))
        self.assertIsNotNone(self.read(boards.BOARD)["meta"])
        submit(self.core, spec, "saved")
        self.command(p.CONTROL, dict(ruleKey=self.key, action="pause"))
        latest = dict(paused, auto=True)
        save(latest, paused)
        history.process(service, conn)
        self.assertFalse(history.process(service, conn))
        self.assertEqual(self.core.read(p.CATALOG, dict(ruleKey="volumeMove"))["job"]["done"], 1)
        save(defaults, latest)
        history.process(service, conn)
        self.assertEqual(self.core.read(p.CATALOG, dict(ruleKey="volumeMove"))["job"]["done"], 2)
        self.assertEqual(self.read(p.CATALOG)["job"]["state"], "paused")
        rules = self.core.read(creation.READ)["rules"]
        self.assertEqual({r["definition"]["id"] for r in rules}, {self.key, "smooth"})
        self.assertTrue(all("importDays" not in r for r in rules))

    def test_existing_custom_board_uses_shared_period_in_creation_trial_and_publication(self):
        self.clock.value = beijing("2026-11-12T18:00:00+08:00")
        current = self.core.read("settings.get")["policies"]["tracking"]
        self.core.execute("shared-period", {"kind":"human", "id":"business-owner"},
                          dict(name="settings.update", input=dict(key="tracking", expected=current,
                               value=dict(current, importDays=-1))))
        self.clock.value = beijing("2026-11-13T18:00:00+08:00")
        rule = dict(definition=self.d, version=1)
        self.assertEqual(self.core.read(creation.READ, dict(rule=rule))["importDays"], -1)
        self.assertEqual(self.read(p.TRIAL)["days"][0]["coverage"]["importDays"], -1)
        self.assertNotIn("importDays", self.read(p.CATALOG)["fields"])
        self.command(daily.RUN, dict(targetDate=TARGET))
        self.assertEqual(self.read(boards.BOARD)["meta"]["coverage"]["importDays"], -1)
        self.assertEqual(self.read(p.CATALOG)["version"], 1)

    def test_builtin_change_does_not_rebase_saved_rule(self):
        self.observe("000001.SZ")
        self.command(p.APPLY, dict(expectedVersion=2, changes=dict(steadyRise=dict(slopePct=90))))
        spec = dict(definition=self.d, version=1, op="disable")
        trial = self.core.read(creation.READ, dict(rule=spec))
        self.assertEqual((trial["counts"]["before"], trial["counts"]["after"]), (1, 1))
        self.assertEqual(trial["baseVersion"], 2)
        submit(self.core, spec, "off")
        submit(self.core, dict(spec, version=2, op="enable"), "on")
        self.command(daily.RUN, dict(targetDate=TARGET))
        board = self.read(boards.BOARD)
        self.assertEqual(board["counts"][self.key]["matched"], 1)
        self.assertEqual(board["counts"]["steadyRise"]["matched"], 0)
        self.assertEqual(board["custom"]["baseParams"]["slopePct"], 0.2)

    def test_failed_calculation_retains_last_publication_and_isolated_job(self):
        from dailyscreen_plugin.monitoring import custom
        self.observe("000001.SZ")
        self.command(daily.RUN, dict(targetDate=TARGET))
        original = self.read(boards.BOARD)["meta"]["evaluationId"]
        service = self.core.monitoring
        service._auto_check = True
        conn = self.core.storage.connect_worker()
        self.addCleanup(conn.close)
        with patch.object(custom, "evaluate", side_effect=ValueError("计算超时")):
            with self.assertRaisesRegex(DomainError, "计算超时"):
                self.command(daily.RUN, dict(targetDate=TARGET, ruleKey=self.key))
            batch = self.command(daily.RUN, dict(targetDate=TARGET))
            self.assertIn("计算超时", batch["errors"][self.key])
            self.assertIn("steadyRise", [part["ruleKey"] for part in batch["evaluations"]])
            history.process(service, conn)
        self.assertEqual(self.read(boards.BOARD)["meta"]["evaluationId"], original)
        self.assertEqual(self.read(p.CATALOG)["job"]["state"], "failed")
        self.assertEqual(self.core.read(p.CATALOG, dict(ruleKey="volumeMove"))["job"]["done"], 1)
        self.command(p.CONTROL, dict(ruleKey=self.key, action="resume"))
        history.process(service, conn)
        self.assertEqual(self.read(p.CATALOG)["job"]["state"], "idle")

    def test_upgrade_after_restore_rebinds_only_current_version_and_compares(self):
        smooth = self.core.read(creation.READ)["examples"][0]
        submit(self.core, dict(definition=smooth, op="enable"), "smooth")
        with self.core.storage.transaction() as tx:
            batch, _ = indicators.candidate(indicators.load(tx), dict(TREND, window=30), 1)
            indicators.persist(tx, batch, TARGET)
        self.command(p.APPLY, dict(expectedVersion=2, ruleKey="smooth", restore=1))
        change = dict(action="indicator", indicator=dict(definition=dict(TREND, window=40), baseVersion=2))
        with self.core.storage.transaction() as tx:
            plan = indicators.plan(tx, change, self.clock(), compare=True)
            effect = next(i for i in plan["effect"]["impact"] if i["id"] == "smooth")
            for trial in (effect["oldTrial"], effect["trial"]):
                self.assertEqual((trial["范围"], trial["符合"]), (2,1))
            indicators.apply(tx, plan["args"], TARGET)
            rows = indicators.load(tx)
            self.assertEqual([rows["smooth", v]["definition"]["measures"][0]["ref"][2]
                              for v in range(1,5)], [1,2,1,3])

    def test_archived_reference_is_preserved_but_cannot_be_copied(self):
        smooth = self.core.read(creation.READ)["examples"][0]
        submit(self.core, dict(definition=smooth, op="enable"), "smooth")
        with self.core.storage.transaction() as tx:
            indicators.apply(tx, dict(op="archive", id=TREND["id"], version=1, reason="归档"), TARGET)
        submit(self.core, dict(definition=smooth, version=1, op="disable"), "disable")
        with self.assertRaisesRegex(DomainError, "不可引用"):
            self.core.read(creation.READ, dict(rule=dict(definition=dict(smooth, id="copy"))))

    def test_temporary_indicator_is_available_only_to_its_trial(self):
        indicator = dict(id="meanPrice", name="收盘均价", window=3, formula=["mean","close","N"],
                         meaning="平均价格", limits="仅收盘", unit="yuan")
        d = creation.example("low", "低价", [dict(ref=["ref","meanPrice",1,3,"value"])], [[0,"lt",50]])
        with self.core.storage.transaction() as tx:
            tx.execute("INSERT OR REPLACE INTO business_modes VALUES('*','read')")
        spec = dict(definition=d, indicator=indicator)
        preview = self.core.read(creation.READ, dict(rule=spec))
        self.assertEqual(preview["counts"]["after"], 2)
        self.assertEqual(preview["admissionName"], "收盘均价")
        with self.assertRaisesRegex(DomainError, "只读"):
            self.command(creation.APPLY, dict(rule=dict(spec, snapshot=preview["snapshot"])))
        self.assertFalse(self.core.read(indicators.READ)["items"])
        with self.assertRaisesRegex(DomainError, "不可引用"):
            self.core.read(creation.READ, dict(rule=dict(definition=d)))

    def test_reference_to_rule_is_rejected_before_compilation(self):
        with self.core.storage.transaction(read_only=True) as conn:
            with self.assertRaisesRegex(DomainError, "指标"):
                indicators.candidate(indicators.load(conn), dict(id="wrong", name="非法引用", unit="ratio",
                    formula=["ref", self.key, 1, None, "value"], meaning="测试", limits="测试"), None)

    def test_comparison_report_keeps_operators_and_windows(self):
        rule = dict(definition=self.core.read(creation.READ)["examples"][1])
        preview = self.core.read(creation.READ, dict(rule=rule))
        report = self.core.read(creation.READ, dict(rule=dict(rule, snapshot=preview["snapshot"]), export=True))
        self.assertIn(" > 15%", report["markdown"])
        self.assertIn(" < 日均成交量", report["markdown"])
        self.assertIn("日均成交量 10 日（截至 3 日前） v1", report["markdown"])

    def test_previous_publication_is_not_reissued_for_a_storage_format_change(self):
        import json
        self.observe("000001.SZ")
        request = dict(targetDate=TARGET, ruleKey=self.key)
        eid = self.command(daily.RUN, request)["evaluations"][0]["evaluationId"]
        prior = "prior-format"
        with self.core.storage.transaction() as conn:
            conn.execute("""INSERT INTO daily_evaluations SELECT ?,target_date,rule_key,published_at,definition
                            FROM daily_evaluations WHERE evaluation_id=?""", (prior, eid))
            for sid, raw in conn.execute("SELECT security_id,outcome FROM daily_outcomes WHERE evaluation_id=?", (eid,)):
                row = json.loads(raw)
                self.assertNotIn("measurements", row)
                self.assertEqual(row["readings"]["v1"]["end"], TARGET)
                def values(key):
                    return [dict(value=v["value"]) for v in row.pop(key).values()]
                row["measurements"] = dict(values=values("readings"), priorValues=values("priorReadings"),
                                           previous=row.pop("priorMatch"), checks=list(row.pop("tests").values()),
                                           type=row.pop("label"))
                conn.execute("INSERT INTO daily_outcomes VALUES(?,?,?)", (prior, sid, daily._json(row)))
            conn.execute("UPDATE daily_current SET evaluation_id=? WHERE evaluation_id=?", (prior, eid))
        stock, = self.read(boards.BOARD)["items"]
        self.assertEqual(stock["readings"]["v0"]["value"], 1)
        self.assertEqual(self.command(daily.RUN, request)["evaluations"][0]["evaluationId"], prior)
        with self.core.storage.transaction() as conn:
            conn.execute("""UPDATE daily_outcomes SET outcome=json_set(outcome,'$.measurements.values[0].value',0)
                            WHERE evaluation_id=? AND security_id='000001.SZ'""", (prior,))
        self.assertEqual(self.command(daily.RUN, request)["evaluations"][0]["evaluationId"], eid)

    def test_join_and_historical_stats(self):
        group = self.default_group()
        self.assertEqual(self.core.read(creation.READ)["groups"][group["groupId"]], group["name"])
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
        wider = self.read(boards.BOARD, chartDays=60)
        self.assertEqual(len(wider["items"][0]["chart"]), 60)
        self.assertEqual(wider["meta"]["evaluationId"], data["meta"]["evaluationId"])
        with self.assertRaises(DomainError):
            self.read(boards.BOARD, chartDays=-1)
        self.assertEqual(stock["priorMatch"], False)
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
        change = {self.key: dict(limit1=90)}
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

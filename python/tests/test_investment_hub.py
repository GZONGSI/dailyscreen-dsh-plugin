"""投研中枢通过 Core 的工作台与会话公共接口验收。"""

from test_creation import submit
from test_monitoring_service import CATALOG, MonitoringTestBase, TARGET, beijing

from dailyscreen_plugin.core import Core
from dailyscreen_plugin.domain import DomainError
from dailyscreen_plugin.monitoring import creation, daily, parameters

READ = "monitoring.daily.hub"
WRITE = "monitoring.daily.commit"


class HubBase(MonitoringTestBase):
    def setUp(self):
        super().setUp()
        self.import_codes(["000001", "600519"])
        self.refresh_market()
        self.clock.value = beijing("2026-11-13T18:00:00+08:00")

    def read(self, op="catalog", **data):
        return self.core.read(READ, dict(op=op, **data))

    def write(self, op, **data):
        return self.command(WRITE, dict(op=op, **data))

    def restart(self):
        self.core.close()
        self.core = Core(
            self.data_dir,
            clock=self.clock,
            catalog=CATALOG,
            market_fixture=self.fixture,
            market_run_inline=True,
            monitoring_auto=False,
        )


class ReadingTests(HubBase):
    def test_today_board_and_rule_use_the_same_saved_values_without_rewriting_history(self):
        import json
        from dailyscreen_plugin.monitoring import boards, review

        request = dict(ruleKey="volumeMove", targetDate=TARGET)
        published = self.command(daily.RUN, request)["evaluations"][0]
        eid, sid = published["evaluationId"], "600519.SH"
        query = "SELECT outcome FROM daily_outcomes WHERE evaluation_id=? AND security_id=?"
        with self.core.storage.transaction() as conn:
            row = json.loads(conn.execute(query, (eid, sid)).fetchone()[0])
            self.assertNotIn("measurements", row)
            self.assertEqual(row["readings"]["singlemultiple"]["unit"], "倍")
            self.assertEqual(row["readings"]["singlemultiple"]["end"], TARGET)
            self.assertTrue(row["readings"]["singlemultiple"]["start"])
            self.assertTrue(row["evidence"])
            # 旧发布的原值刻意与现有行情不同，未达标窗口的量比更大。
            saved = {k: row[k] for k in ("securityId", "scope", "basis", "status", "matched", "changed", "reason")}
            saved["measurements"] = dict(
                direction="up", extreme="high",
                single=dict(matched=True, multiple=1.7794202907243735, returnPct=6.096774193548389),
                pair=dict(matched=False, multiple=4.52, returnPct=1.5),
            )
            raw = daily._json(saved)
            conn.execute("UPDATE daily_outcomes SET outcome=? WHERE evaluation_id=? AND security_id=?", (raw, eid, sid))

        def select(items):
            return next(r for r in items if r["securityId"] == sid)

        board = self.core.read(boards.BOARD, dict(request, evaluationId=eid))
        stock = select(board["items"])
        self.assertNotIn("measurements", stock)
        values = stock["readings"]
        self.assertEqual(values["singlemultiple"]["value"], 1.7794202907243735)
        self.assertEqual(values["extreme"]["value"], "新高")
        self.assertIsNone(values["singlemultiple"]["start"])
        self.assertEqual(review.ranking(board["meta"])[0](values), 1.7794202907243735)
        for brief in (True, False):
            today = self.read("today", targetDate=TARGET, brief=brief)
            reason = next(r for r in select(today["items"])["reasons"] if r["evaluationId"] == eid)
            self.assertEqual(reason["readings"]["singlemultiple"], values["singlemultiple"])
            self.assertEqual(len(reason["readings"]), 5 if brief else len(values))
        inspect = self.read("inspectRule", id="volumeMove", version=1, targetDate=TARGET, evaluationId=eid)
        self.assertEqual(select(inspect["items"])["readings"], values)
        report = self.core.read(daily.READ, dict(request, evaluationId=eid))["evaluations"][0]
        self.assertEqual(select(report["items"])["readings"], values)
        self.assertEqual(self.command(daily.RUN, request)["evaluations"][0], published)
        self.assertEqual(self.core.storage.connection.execute(query, (eid, sid)).fetchone()[0], raw)

    def test_mixed_rows_respect_explicit_unknown_and_saved_column_ids(self):
        from dailyscreen_plugin.monitoring import readings, review

        custom = dict(definition=dict(readings=[dict(id="ratio"), dict(id="price")]),
                      display=dict(sort=1, direction="asc"), fields=[dict(unit="ratio"), dict(unit="yuan")])
        meta = dict(ruleKey="plan1", params=dict(plan=dict(ruleId="myRule"), custom=custom), targetDate=TARGET)
        unknown = dict(value=None, unit="*", reason="基准均量为零")
        row = dict(readings=dict(ratio=unknown), measurements=dict(
            values=[dict(value=9), dict(value=0)], previous=False, checks=[False], type="自选"))
        item = readings.load(daily._json(row), meta)
        self.assertEqual(item["readings"], dict(ratio=unknown, price=dict(value=0, unit="元")))
        self.assertFalse(item["priorMatch"])
        self.assertFalse(item["tests"]["test0"])
        self.assertEqual(review.ranking(meta)[0](item["readings"]), 0)
        del custom["definition"]["readings"]
        del row["readings"]
        item = readings.load(daily._json(row), meta)
        self.assertEqual(item["readings"]["v0"], dict(value=9, unit="*"))
        self.assertEqual(review.ranking(meta)[0](item["readings"]), 0)


class DisplaySettingsTests(HubBase):
    def test_original_aliases_are_not_extra_reasons_and_preview_does_not_publish(self):
        self.command(daily.RUN, dict(targetDate=TARGET))
        key = "volumeMove"
        self.write("preferences", id=key, favorite=False, events=["signal", "changed", "hit", "matched"])
        conn = self.core.storage.connection
        before = conn.total_changes
        data = self.read("todaySettings", targetDate=TARGET)
        plan = next(p for p in data["plans"] if p["id"] == key)
        self.assertEqual(plan["events"], ["matched"])
        self.assertTrue(plan["published"])
        self.assertEqual(plan["hits"]["changed"], ["600519.SH"])
        selected = [s["securityId"] for s in self.read("today", brief=True)["items"]
                    for r in s["reasons"] if r.get("planId") == key]
        self.assertCountEqual(selected, plan["hits"]["matched"])
        self.assertEqual(conn.total_changes, before)
        self.write("saveTodaySettings", plans=[dict(id=key, events=[])])
        self.assertEqual(self.read()["preferences"][key], dict(events=[], favorite=False))
        self.assertFalse(any(r.get("planId") == key for s in self.read("today")["items"] for r in s["reasons"]))
        self.assertEqual(self.read("todaySettings")["plans"], [dict(p, events=[]) if p["id"] == key else p
                                                               for p in data["plans"]])

    def test_invalid_batch_rolls_back_all_changes(self):
        prior = self.read()["preferences"]
        with self.assertRaises(DomainError):
            self.write("saveTodaySettings", plans=[dict(id="steadyRise", events=["matched"])],
                       batches=[dict(batchId="unknown", subscribed=False, events=[])])
        self.assertEqual(prior, self.read()["preferences"])
        with self.assertRaises(DomainError):
            self.write("saveTodaySettings", plans=[dict(id="volumeMove", events=["unknown"])])
        self.assertEqual(prior, self.read()["preferences"])


class PlanTests(HubBase):
    def test_plan_history_groups_by_members_and_signals_and_keeps_originals(self):
        from dailyscreen_plugin.monitoring import boards

        request = dict(ruleKey="volumeMove", targetDate=TARGET)
        first = self.command(daily.RUN, request)["evaluations"][0]["evaluationId"]
        # 同一秒有多次修订，数量相同但换股、仅信号改变也要看得出来。
        with self.core.storage.transaction() as conn:
            for i in range(2, 78):
                conn.execute("""INSERT INTO daily_evaluations SELECT ?,target_date,rule_key,published_at,definition
                                FROM daily_evaluations WHERE evaluation_id=?""", (str(i), first))
                conn.execute("""INSERT INTO daily_outcomes SELECT ?,security_id,
                            json_set(outcome,'$.label','上涨','$.details.single.matched',json('true'),
                            '$.matched',json(iif(security_id='000001.SZ','true','false')),
                            '$.changed',json(iif(security_id='000001.SZ' AND ?, 'true','false')))
                            FROM daily_outcomes WHERE evaluation_id=?""", (str(i), i >= 3, first))
            conn.execute("UPDATE daily_current SET evaluation_id='77' WHERE evaluation_id=?", (first,))

        def read(**options):
            return self.read("planHistory", **request, **options)

        overview = read()
        self.assertEqual(overview["total"], 77)
        self.assertEqual(overview["current"]["evaluationId"], "77")
        self.assertEqual(overview["records"], [])
        changes = read(view="changes")["records"]
        self.assertEqual([r["index"] for r in changes], [3, 2, 1])
        self.assertEqual(changes[0]["signalAdded"], ["000001.SZ"])
        self.assertEqual(changes[1]["added"], ["000001.SZ"])
        self.assertEqual(changes[1]["removed"], ["600519.SH"])
        self.assertEqual([r["index"] for r in read(view="all")["records"]], [77, 76, 75, 74, 73])
        self.assertEqual(read(view="all", page=15)["records"][-1]["evaluationId"], first)
        diff = self.core.read(boards.BOARD, dict(request, slice="matched"))["changes"]
        self.assertEqual(diff["added"], ["000001.SZ"])
        self.assertEqual(diff["removed"], ["600519.SH"])
        with self.core.storage.transaction() as conn:
            conn.execute("UPDATE daily_current SET evaluation_id=? WHERE evaluation_id='77'", (first,))
        self.assertEqual(read()["current"]["evaluationId"], first)
        self.assertIsNone(self.core.read(boards.BOARD, dict(request, slice="matched"))["changes"])
        with self.assertRaises(DomainError):
            read(view="all", page=-1)

    def test_visible_trend_matches_full_quotes_at_each_historical_adjustment_anchor(self):
        from dailyscreen_plugin.market import store
        from dailyscreen_plugin.market.adjust import build_qfq
        from dailyscreen_plugin.market.models import Factor

        sid = "600519.SH"
        with self.core.storage.transaction() as conn:
            bars = store.raw_bars(conn, sid)
            factors = [Factor(bars[i].trade_date, value) for i, value in ((0, 2.3), (-12, 1.6), (-1, 1.0))]
            store.publish(
                conn, security_id=sid, bars=bars, factors=factors, source="fixture.market",
                fetched_at=self.clock().isoformat(), target=bars[-1].trade_date,
            )
        for end in (bars[-13], bars[-2], bars[-1]):
            target = end.trade_date
            expected = build_qfq([b for b in bars if b.trade_date <= target], factors, anchor_date=target)
            trend = self.read("trends", targetDate=target.isoformat(), securityIds=[sid])[sid]
            self.assertEqual(
                trend["bars"],
                [[b.trade_date.isoformat(), b.close, b.volume_lots] for b in expected[-24:]],
            )

    def test_retuning_reuses_only_unchanged_read_inputs_and_not_the_published_result(self):
        from unittest.mock import patch

        original = next(plan for plan in self.read()["plans"] if plan["id"] == "steadyRise")

        def tune(slope):
            plan = dict(original, params=dict(original["params"], slopePct=slope))
            return self.read("previewPlan", plan=plan, targetDate=TARGET, board=dict(slice="scope", paged=True))

        with patch.object(daily, "snapshot", wraps=daily.snapshot) as capture:
            initial = tune(0.2)
            again = tune(0.4)
            self.assertEqual(capture.call_count, 1)
            self.assertEqual(again["board"]["meta"]["plan"]["params"]["slopePct"], 0.4)
            self.assertNotEqual(initial["snapshot"], again["snapshot"])
            worker = self.core.storage.connect_worker()
            try:
                worker.execute(
                    "UPDATE market_raw_bars SET volume_lots=volume_lots+1 WHERE security_id='000001.SZ' AND trade_date=?",
                    (TARGET,),
                )
                worker.commit()
            finally:
                worker.close()
            repaired = tune(0.4)
            self.assertEqual(capture.call_count, 2)

            def digest(trial):
                return next(i for i in trial["board"]["items"] if i["securityId"] == "000001.SZ")["basis"]["digest"]

            self.assertNotEqual(digest(again), digest(repaired))
            with self.core.storage.transaction() as conn:
                conn.execute(
                    "UPDATE market_raw_bars SET volume_lots=volume_lots+1 WHERE security_id='000001.SZ' AND trade_date=?",
                    (TARGET,),
                )
            self.assertNotEqual(digest(tune(0.4)), digest(repaired))
            self.assertEqual(capture.call_count, 3)
        self.assertEqual(next(p for p in self.read()["plans"] if p["id"] == "steadyRise"), original)

    def test_trend_for_the_visible_list_does_not_join_different_publication_bases(self):
        ids = ["000001.SZ", "600519.SH"]
        before = self.read("trends", targetDate=TARGET, securityIds=ids)
        with self.core.storage.transaction() as conn:
            conn.execute(
                "UPDATE market_raw_bars SET volume_lots=volume_lots+1 WHERE security_id=? AND trade_date=?",
                (ids[0], TARGET),
            )
        after = self.read("trends", targetDate=TARGET, securityIds=ids)
        self.assertNotEqual(after[ids[0]]["digest"], before[ids[0]]["digest"])
        self.assertEqual(after[ids[1]], before[ids[1]])
        self.assertEqual(after[ids[0]]["bars"][-1][2], before[ids[0]]["bars"][-1][2] + 1)
        with self.assertRaises(DomainError):
            self.read("trends", targetDate=TARGET, securityIds="000001.SZ")

    def test_plan_history_keeps_migrated_rule_and_original_when_bars_are_repaired(self):
        from dailyscreen_plugin.monitoring import boards

        definition = self.core.read(creation.READ)["examples"][0]
        submit(self.core, dict(definition=definition, op="enable"), "opened")
        key = definition["id"]
        request = dict(ruleKey=key, targetDate=TARGET)
        old = self.command(daily.RUN, request)["evaluations"][0]
        first = next(p for p in self.read()["plans"] if p["id"] == key)
        self.write("savePlan", plan=dict(first, name="我的调整"))
        self.command(parameters.CONTROL, dict(ruleKey=key, action="pause"))
        self.restart()
        parameters_view = self.core.read(parameters.CATALOG, dict(ruleKey=key))
        self.assertEqual(parameters_view["job"]["state"], "paused")
        self.assertEqual([v["version"] for v in parameters_view["history"]], [1, 2])
        self.command(parameters.CONTROL, dict(ruleKey=key, action="resume"))
        current = self.command(daily.RUN, request)["evaluations"][0]
        self.assertNotEqual(current["evaluationId"], old["evaluationId"])
        with self.core.storage.transaction() as conn:
            conn.execute(
                "UPDATE market_raw_bars SET volume_lots=volume_lots+1 WHERE security_id='000001.SZ' AND trade_date=?",
                (TARGET,),
            )
            conn.execute(
                "UPDATE market_series SET series_version=series_version+1 WHERE security_id='000001.SZ'"
            )
        correction = self.command(daily.RUN, request)["evaluations"][0]
        self.assertEqual(correction["source"], "correction")
        self.assertEqual(self.command(daily.RUN, request)["evaluations"][0], correction)
        self.assertEqual(
            self.core.read(boards.BOARD, dict(request, evaluationId=old["evaluationId"]))["meta"]["version"],
            1,
        )
        self.assertEqual(self.core.read(boards.BOARD, dict(request, version=1))["meta"]["source"], "replay")
        published = self.core.read(daily.READ, dict(request, history=True, summary=True))["evaluations"]
        history = self.read("planHistory", **request, view="changes")
        self.assertEqual(history["versions"], [2, 1])
        self.assertTrue(any(r.get("versionChanged") for r in history["records"]))
        self.assertEqual(
            [p["evaluationId"] for p in published], [p["evaluationId"] for p in (old, current, correction)]
        )

    def test_editing_a_catalog_copy_keeps_original_templates_and_builtins(self):
        d = self.read()
        d["templates"][0]["groups"][0]["conditions"].clear()
        d["rules"][0]["definition"]["groups"].clear()
        d["metrics"][0]["definition"]["readings"].clear()
        unchanged = self.read()
        self.assertEqual(len(unchanged["templates"][0]["groups"][0]["conditions"]), 3)
        self.assertTrue(unchanged["rules"][0]["definition"]["groups"])
        self.assertTrue(unchanged["metrics"][0]["definition"]["readings"])

    def test_upgrade_preserves_original_publications_and_only_projects_used_rules(self):
        self.command(parameters.APPLY, dict(expectedVersion=1, changes=dict(steadyRise=dict(slopePct=0.2))))
        working, saved = self.core.read(creation.READ)["examples"][:2]
        submit(self.core, dict(definition=working, op="enable"), "on")
        submit(self.core, dict(definition=saved), "saved")
        published = self.command(daily.RUN, dict(targetDate=TARGET))["evaluations"]
        with self.core.storage.transaction() as conn:
            conn.execute("UPDATE schema_meta SET version=43")
        for _ in range(2):
            self.restart()
            data = self.read()
            plans = {p["id"]: p for p in data["plans"]}
            self.assertEqual(len(data["plans"]), 4)
            self.assertIn(working["id"], plans)
            self.assertNotIn(saved["id"], plans)
            self.assertIn(saved["id"], [r["id"] for r in data["rules"]])
            self.assertEqual(plans["steadyRise"]["params"]["slopePct"], 0.2)
            self.assertTrue(all(not p.get("stages") for p in plans.values()))
            after = self.core.read(daily.READ, dict(targetDate=TARGET, history=True))["evaluations"]
            self.assertCountEqual([e["evaluationId"] for e in after], [e["evaluationId"] for e in published])

    def test_three_plans_pin_one_rule_and_publish_independently(self):
        common = dict(ruleId="volumeMove", ruleVersion=1, schedule="close", enabled=True, params={})
        plan = dict(common, name="全部", scope=dict(kind="pool"))
        first = self.write("savePlan", plan=plan)["plan"]
        second = self.write(
            "savePlan",
            plan=dict(
                plan,
                name="手选",
                scope=dict(kind="fixed", securityIds=["600519.SH"], selectedAt=TARGET, source="今日候选"),
            ),
        )["plan"]
        third = self.write("savePlan", plan=dict(plan, name="暂停", enabled=False))["plan"]
        self.write("preferences", id=second["id"], favorite=False, events=["changed"])

        def run():
            report = self.command(daily.RUN, dict(targetDate=TARGET))
            return {e["ruleKey"]: e for e in report["evaluations"]}

        results = run()
        self.assertEqual(results[first["id"]]["subjects"], 2)
        self.assertEqual(results[second["id"]]["subjects"], 1)
        self.assertEqual(results[second["id"]]["changed"], 1)
        self.assertNotIn(third["id"], results)
        self.assertEqual(results, run())
        self.write("savePlan", plan=dict(first, params=dict(first["params"], multiple=5)))
        with self.assertRaisesRegex(DomainError, "版本"):
            self.write("savePlan", plan=dict(first, enabled=False))
        self.restart()
        plans = {p["id"]: p for p in self.read()["plans"]}
        self.assertEqual(plans[second["id"]], second)
        self.assertEqual(plans[third["id"]], third)
        self.assertFalse(self.read()["preferences"][second["id"]]["favorite"])
        self.assertEqual(run()[first["id"]]["matched"], 0)
        self.assertEqual(run()[second["id"]], results[second["id"]])
        past = self.core.read(
            daily.READ, dict(targetDate=TARGET, evaluationId=results[first["id"]]["evaluationId"])
        )["evaluations"][0]
        self.assertEqual(past["params"]["plan"]["ruleId"], "volumeMove")
        self.assertEqual(past["params"]["multiple"], 1.5)
        self.assertTrue(past["items"][0]["basis"]["digest"])
        self.write("savePlan", plan=dict(plans[first["id"]], enabled=False))
        self.assertNotIn(first["id"], run())
        self.assertEqual(run()[second["id"]], results[second["id"]])

    def test_scheduler_separates_manual_and_group_scopes_and_replay_does_not_publish(self):
        from dailyscreen_plugin.monitoring import boards, history

        self.observe("000001.SZ")
        group = self.default_group()["groupId"]
        draft = dict(
            name="组内",
            ruleId="steadyRise",
            ruleVersion=1,
            enabled=True,
            params=dict(slopePct=0.2),
            scope=dict(kind="group", groupId=group),
        )
        active = self.write("savePlan", plan=draft)["plan"]
        manual = self.write(
            "savePlan",
            plan=dict(draft, name="手动", schedule="manual", scope=dict(kind="state", state="observed")),
        )["plan"]
        expired = self.write("savePlan", plan=dict(draft, name="到期", end="2026-11-12"))["plan"]
        service = self.core.monitoring
        service._auto_check = True
        worker = self.core.storage.connect_worker()
        self.addCleanup(worker.close)
        history.process(service, worker)
        board = self.core.read(boards.BOARD, dict(ruleKey=active["id"]))
        self.assertEqual([s["securityId"] for s in board["items"]], ["000001.SZ"])
        for plan in (manual, expired):
            self.assertNotIn(plan["id"], board["counts"])
        simulated = self.core.read(boards.BOARD, dict(ruleKey=manual["id"], version=1))
        self.assertEqual(simulated["meta"]["source"], "replay")
        self.assertEqual(len(simulated["items"]), 1)
        self.assertIsNone(self.core.read(boards.BOARD, dict(ruleKey=manual["id"]))["meta"])
        self.command(daily.RUN, dict(targetDate=TARGET, ruleKey=manual["id"]))
        self.assertEqual(len(self.core.read(boards.BOARD, dict(ruleKey=manual["id"]))["items"]), 1)
        before = self.core.read(boards.BOARD, dict(ruleKey=active["id"], version=1, targetDate="2026-11-12"))
        self.assertEqual(before["counts"][active["id"]]["subjects"], 0)
        self.assertIn(manual["id"], self.core.read(parameters.CATALOG)["versions"])

    def test_trial_uses_the_saved_scope_and_same_version_for_the_previous_day(self):
        plan = self.write(
            "savePlan",
            plan=dict(
                name="手选",
                ruleId="volumeMove",
                ruleVersion=1,
                scope=dict(kind="fixed", securityIds=["600519.SH"], source="手选", selectedAt=TARGET),
                enabled=True,
            ),
        )["plan"]
        key = plan["id"]
        report = self.core.read(parameters.TRIAL, dict(ruleKey=key, variants=[{key: dict(multiple=5)}]))
        base, alternative = report["days"][0]["variants"]
        self.assertEqual(base[key]["subjects"], 1)
        self.assertEqual(alternative[key]["removed"], ["600519.SH"])
        self.assertEqual(
            len(
                self.core.read(daily.READ, dict(targetDate=TARGET, ruleKey=key, history=True))["evaluations"]
            ),
            1,
        )

    def test_reviewing_a_plan_is_read_only_and_stale_confirmation_is_rejected(self):
        plan = dict(
            name="试算",
            ruleId="volumeMove",
            ruleVersion=1,
            scope=dict(kind="pool"),
            enabled=False,
            params=dict(multiple=5),
        )
        view = self.read("previewPlan", plan=plan, targetDate=TARGET)
        self.assertEqual(view["subjects"], 2)
        self.assertEqual(view["matched"], 0)
        self.assertEqual(len(self.read()["plans"]), 3)
        self.observe("600519.SH")
        with self.assertRaisesRegex(DomainError, "重新"):
            self.write("savePlan", plan=plan, snapshot=view["snapshot"], targetDate=TARGET)
        view = self.read("previewPlan", plan=plan, targetDate=TARGET)
        saved = self.write("savePlan", plan=plan, snapshot=view["snapshot"], targetDate=TARGET)
        self.assertEqual(saved["evaluations"], [])

    def test_paused_dependency_only_blocks_plans_bound_to_that_rule(self):
        from dailyscreen_plugin.monitoring import indicators, history, boards
        from dailyscreen_plugin.monitoring.formula import TREND

        definition = self.core.read(creation.READ)["examples"][0]
        submit(self.core, dict(definition=definition), "only-save")
        draft = dict(
            name="依赖", ruleId=definition["id"], ruleVersion=1, enabled=True, scope=dict(kind="pool")
        )
        pid = self.write("savePlan", plan=draft)["plan"]["id"]
        old = self.core.read(boards.BOARD, dict(ruleKey=pid))["meta"]["evaluationId"]
        with self.core.storage.transaction() as conn:
            indicators.apply(conn, dict(op="fault", id=TREND["id"], version=1, reason="核对"), TARGET)
        service = self.core.monitoring
        service._auto_check = True
        worker = self.core.storage.connect_worker()
        self.addCleanup(worker.close)
        history.process(service, worker)
        board = self.core.read(boards.BOARD, dict(ruleKey=pid))
        self.assertEqual(board["meta"]["evaluationId"], old)
        self.assertEqual(board["job"]["state"], "failed")
        self.assertIn("steadyRise", board["counts"])
        report = self.command(daily.RUN, dict(targetDate=TARGET))
        self.assertIn(pid, report["errors"])
        self.assertIn("steadyRise", [r["ruleKey"] for r in report["evaluations"]])
        self.assertNotIn(definition["id"], [p["id"] for p in self.read()["plans"]])

    def test_manual_or_disabled_plan_never_reports_stale_background_work(self):
        from dailyscreen_plugin.monitoring import history

        self.clock.value = beijing("2026-11-10T18:00:00+08:00")
        d = dict(name="只跑一份", enabled=True, scope=dict(kind="pool"), ruleId="steadyRise", ruleVersion=1)
        p = self.write("savePlan", plan=d)["plan"]
        self.clock.value = beijing("2026-11-13T18:00:00+08:00")
        service = self.core.monitoring
        service._auto_check = True
        worker = self.core.storage.connect_worker()
        self.addCleanup(worker.close)
        history.process(service, worker)

        def state():
            return self.core.read(parameters.CATALOG, dict(ruleKey=p["id"]))["job"]["state"]

        self.assertEqual(state(), "running")
        p = self.write("savePlan", plan=dict(p, schedule="manual"))["plan"]
        self.assertEqual(state(), "idle")
        self.write("savePlan", plan=dict(p, enabled=False))
        self.restart()
        self.assertEqual(state(), "idle")

"""按日推进、未决缺口与手动操作的公开约定。"""

from test_investment_hub import HubBase, TARGET, DomainError

A = "000001.SZ"
B = "600519.SH"


def track(ids, **patch):
    stage = dict(
        name="等突破",
        days=2,
        lock=dict(kind="price", offset=0),
        confirm=dict(kind="return", op="gte", value=5),
        invalidate=dict(kind="return", op="lt", value=-4),
    )
    return dict(
        dict(
            goal="观察突破",
            securityIds=ids,
            source="候选队列",
            ruleId="steadyRise",
            ruleVersion=1,
            start="2026-11-11",
            stages=[stage],
        ),
        **patch,
    )


class TrackingTests(HubBase):
    def test_review_uses_start_source_and_first_terminal_step(self):
        from dailyscreen_plugin.monitoring import references, tracking
        with self.core.storage.transaction() as conn:
            for i,day in enumerate(("2026-11-10","2026-11-11")):
                batch=track([A],start=day,planId="steadyRise",planVersion=1)
                step=dict(date=day,status="waiting",stage=0,stageName="等突破",age=0,entered=day,
                          remaining=2,reason="等待")
                bid="test-"+str(i)
                tracking.create(conn,bid,batch,{A:step},day,automatic=bool(i))
                tracking.put(conn,bid,A,dict(step,date="2026-11-12",status="confirmed"))
                # 旧数据中的后续记录不应改写首次结局。
                tracking.put(conn,bid,A,dict(step,date=TARGET,status="expired"))
        before=self.core.storage.connection.total_changes
        for brief in (False,True):
            def report(**params):
                return self.read("tracking",planId="steadyRise",brief=brief,**params)
            self.assertEqual(report()["counts"],{"confirmed":2})
            self.assertEqual(report(targetDate="2026-11-11")["counts"],{"waiting":2})
            self.assertEqual(list(report(source="manual")["batches"]),["test-0"])
            self.assertEqual(list(report(source="automatic",startedFrom="2026-11-11")["batches"]),["test-1"])
            self.assertEqual(report(source="manual",startedFrom="2026-11-11")["rows"],[])
            self.assertEqual(report(startedTo="2026-11-10")["counts"],{"confirmed":1})
            self.assertTrue(all(r["current"]["date"]=="2026-11-12" for r in report()["rows"]))
        snap = references.freeze(
            self.core.storage.connection, self.clock.value, "test-0",
            dict(kind="track", targetDate=TARGET, securityIds=[A]), None,
        )
        self.assertEqual([s["status"] for s in snap["timeline"][A]], ["waiting", "confirmed"])
        self.assertEqual(before,self.core.storage.connection.total_changes)
        with self.assertRaises(DomainError):
            self.read("tracking",startedFrom=TARGET,startedTo="2026-11-11")

    def test_progress_and_publication_leave_writer_available_during_replay(self):
        from unittest.mock import patch
        from dailyscreen_plugin.monitoring import daily, history, tracking

        writer = self.core.storage.connect_worker()
        self.addCleanup(writer.close)
        writer.execute("PRAGMA busy_timeout=0")
        original = tracking.step

        def calculate(*args):
            writer.execute("BEGIN IMMEDIATE")
            writer.rollback()
            self.assertFalse(self.core.storage.connection.in_transaction)
            return original(*args)

        with patch.object(tracking, "step", calculate):
            for operation in ("advance", "publish", "worker"):
                with self.subTest(operation=operation):
                    bid = self.start(track([A], goal=operation), overlap="separate")
                    if operation == "advance":
                        self.write("advanceTracks")
                    elif operation == "publish":
                        self.command(daily.RUN, dict(targetDate=TARGET))
                    else:
                        service = self.core.monitoring
                        service._auto_check = True
                        try:
                            history.process(service, self.core.storage.connection)
                        finally:
                            service._auto_check = False
                    self.assertEqual(self.read("tracking", batchId=bid)["counts"], dict(expired=1))

    def test_publication_cannot_overwrite_a_concurrent_stop(self):
        from unittest.mock import patch
        from dailyscreen_plugin.monitoring import daily, tracking

        bid = self.start(track([A]))
        writer = self.core.storage.connect_worker()
        self.addCleanup(writer.close)
        prepare = tracking.prepare

        def stop_after_replay(*args):
            progress = prepare(*args)
            with writer:
                tracking.stop(writer, self.clock(), dict(
                    batchId=bid, securityId=A, expectedDate="2026-11-11", reason="手动结束"
                ))
            return progress

        with patch.object(tracking, "prepare", stop_after_replay), self.assertRaisesRegex(DomainError, "进度"):
            self.command(daily.RUN, dict(targetDate=TARGET))
        self.assertEqual(self.read("tracking", batchId=bid)["counts"], dict(stopped=1))
        self.assertEqual(self.core.read(daily.READ, dict(targetDate=TARGET))["evaluations"], [])

    def test_stale_reading_does_not_prevent_independent_invalidation_or_other_rounds(self):
        from unittest.mock import patch
        from dailyscreen_plugin.monitoring.tracking import Replay

        item = track([A, B], start="2026-11-12")
        item["stages"][0].update(
            invalidate=dict(kind="return", op="gt", value=5),
            confirm=dict(kind="reading", id="volumeRatio", op="gte", value=1),
        )
        bid = self.start(item)
        with patch.object(Replay, "evaluate", side_effect=DomainError("invalid-input", "依赖读数暂不可用")):
            self.write("advanceTracks")
        self.assertEqual(self.read("tracking", batchId=bid)["counts"], dict(gap=1, invalidated=1))
        self.assertIn("依赖读数暂不可用", self.read("tracking", securityId=A)["rows"][0]["current"]["reason"])
        self.write("advanceTracks")
        self.assertFalse(self.read("tracking", batchId=bid)["counts"].get("gap"))

    def start(self, d, **options):
        t = self.read("previewTrack", track=d)
        return self.write("startTrack", track=d, snapshot=t["snapshot"], **options)["batchId"]

    def test_partial_overlap_stale_preview_stop_and_reopen(self):
        one = self.start(track([A]))
        d = track([A, B])
        t = self.read("previewTrack", track=d)
        self.assertEqual([o["securityId"] for o in t["overlaps"]], [A])
        with self.assertRaisesRegex(DomainError, "重叠"):
            self.write("startTrack", track=d, snapshot=t["snapshot"])
        second = self.start(d, overlap="skip")
        self.assertEqual(self.read("tracking", batchId=second)["batches"][second]["securityIds"], [B])
        with self.assertRaisesRegex(DomainError, "变化"):
            self.write("startTrack", track=d, snapshot=t["snapshot"], overlap="separate")
        another = self.start(d, overlap="separate")
        self.assertEqual(self.read("tracking")["counts"], dict(waiting=4))
        with self.assertRaisesRegex(DomainError, "进度"):
            self.write("stopTrack", batchId=one, securityId=A, expectedDate="2026-11-10", reason="不再关注")
        self.write("stopTrack", batchId=one, securityId=A, expectedDate="2026-11-11", reason="不再关注")
        self.write("advanceTracks")
        self.assertEqual(self.read("tracking")["counts"], dict(stopped=1, confirmed=2, expired=1))
        self.assertEqual(self.read("tracking", batchId=one)["rows"][0]["current"]["reason"], "不再关注")
        self.assertEqual(self.read("tracking", batchId=another, securityId=B)["rows"][0]["current"]["age"], 2)
        self.assertEqual(self.read("tracking", targetDate="2026-11-12")["counts"], dict(waiting=4))

    def test_first_gap_blocks_outcome_and_refill_resumes_without_duplicate_days(self):
        batch = self.start(track([A, B]))
        self.remove_bars("2026-11-12", [B])
        self.write("advanceTracks")
        self.restart()
        self.write("advanceTracks")
        rows = self.read("tracking", batchId=batch)
        self.assertEqual(rows["counts"], dict(gap=1, expired=1))
        item = self.read("tracking", securityId=B)["rows"][0]
        self.assertEqual(item["current"]["date"], "2026-11-12")
        self.assertIn("2026-11-12", item["current"]["reason"])
        self.assertEqual(len(item["timeline"]), 2)
        self.force_refresh([B])
        self.write("advanceTracks")
        repaired = self.read("tracking", securityId=B)["rows"][0]
        self.assertEqual(repaired["current"]["status"], "confirmed")
        self.assertEqual(len(repaired["timeline"]), 3)
        self.remove_bars("2026-11-12", [B])
        self.write("advanceTracks")
        self.assertEqual(repaired, self.read("tracking", securityId=B)["rows"][0])

    def test_same_day_invalidation_wins_and_missing_unrelated_volume_does_not_block(self):
        both = track([B], start="2026-11-12")
        both["stages"][0].update(days=1, invalidate=dict(kind="return", op="gt", value=0))
        bid = self.start(both)
        self.write("advanceTracks")
        final = self.read("tracking", batchId=bid)["rows"][0]["current"]
        self.assertTrue(final["confirm"]["passed"])
        self.assertTrue(final["invalidate"]["passed"])
        self.assertEqual(final["status"], "invalidated")
        both["stages"][0].update(confirm=dict(kind="reading", id="volumeRatio", op="gt", value=1))
        self.remove_bars("2026-11-06", [B])
        bid = self.start(both)
        self.write("advanceTracks")
        final = self.read("tracking", batchId=bid)["rows"][0]["current"]
        self.assertIsNone(final["confirm"]["passed"])
        self.assertEqual(final["status"], "invalidated")

    def test_no_silent_fallback_when_original_price_unavailable(self):
        d = track([B])
        d["stages"][0]["lock"]["offset"] = 3
        self.remove_bars("2026-11-06", [B])
        t = self.read("previewTrack", track=d)
        self.assertIn(B, t["gaps"])
        with self.assertRaisesRegex(DomainError, "固定参照"):
            self.write("startTrack", track=d, snapshot=t["snapshot"])
        self.assertEqual(self.read("tracking")["rows"], [])

    def test_missing_calendar_runs_known_prefix_but_never_invents_a_step(self):
        batch = self.start(track([A], start="2026-09-29"))
        early = self.start(track([B], start="2026-09-28"))
        with self.core.storage.transaction() as conn:
            conn.execute("UPDATE market_calendar_months SET status='failed' WHERE month='2026-10'")
        self.write("advanceTracks")
        self.assertEqual(self.read("tracking", batchId=early)["counts"], {"expired": 1})
        missing = self.read("tracking", batchId=batch)["rows"][0]
        self.assertEqual([step["date"] for step in missing["timeline"]], ["2026-09-29", "2026-09-30"])
        self.assertEqual(missing["current"]["status"], "gap")
        self.assertIn("2026-10", missing["current"]["reason"])
        self.assertEqual(
            self.read("tracking", batchId=batch, targetDate="2026-09-30")["counts"], {"waiting": 1}
        )
        with self.core.storage.transaction() as conn:
            conn.execute("UPDATE market_calendar_months SET status='ok' WHERE month='2026-10'")
        self.write("advanceTracks")
        final = self.read("tracking", batchId=batch)["rows"][0]
        self.assertEqual(final["current"]["status"], "expired")
        self.assertEqual(final["current"]["age"], 2)
        self.assertEqual(len(final["timeline"]), 3)

    def test_stale_stop_on_same_day_after_refill_needs_another_review(self):
        batch = self.start(track([A], start="2026-11-12"))
        self.remove_bars(TARGET, [A])
        self.write("advanceTracks")
        missing = self.read("tracking", batchId=batch)["rows"][0]["current"]
        self.assertEqual(missing["status"], "gap")
        self.force_refresh([A])
        self.write("advanceTracks")
        latest = self.read("tracking", batchId=batch)["rows"][0]["current"]
        self.assertEqual(latest["date"], missing["date"])
        self.assertEqual(latest["status"], "waiting")
        with self.assertRaisesRegex(DomainError, "进度"):
            self.write(
                "stopTrack",
                batchId=batch,
                securityId=A,
                expectedDate=TARGET,
                expectedStatus="gap",
                reason="结束",
            )
        self.assertEqual(self.read("tracking", batchId=batch)["counts"], {"waiting": 1})

    def test_locked_price_compares_on_same_adjustment_basis(self):
        batch = self.start(track([B], start="2026-11-12"))
        with self.core.storage.transaction() as conn:
            conn.execute("UPDATE market_factors SET end_date=? WHERE security_id=?", (TARGET, B))
            conn.execute("INSERT INTO market_factors VALUES(?,?,?,?)", (B, TARGET, "9999-12-31", 0.5))
            conn.execute(
                "UPDATE market_raw_bars SET close=10.65 WHERE security_id=? AND trade_date=?", (B, TARGET)
            )
        self.write("advanceTracks")
        item = self.read("tracking", batchId=batch)["rows"][0]["current"]
        self.assertEqual(item["lock"]["value"], 20)
        self.assertEqual(item["confirm"]["baseline"], 10)
        self.assertAlmostEqual(item["confirm"]["actual"], 6.5)
        self.assertEqual(item["status"], "confirmed")

    def test_old_custom_board_reading_works_as_a_waiting_condition(self):
        from test_creation import submit
        from dailyscreen_plugin.monitoring import creation

        legacy = self.core.read(creation.READ)["examples"][0]
        submit(self.core, dict(definition=legacy, op="enable"), "old-custom")
        plan = next(p for p in self.read()["plans"] if p["id"] == legacy["id"])
        item = track([B], planId=plan["id"], planVersion=plan["version"])
        item["stages"][0]["confirm"] = dict(kind="reading", id="v0", op="gt", value=-9999)
        batch = self.start(item)
        self.write("advanceTracks")
        report = self.read("tracking", batchId=batch)["rows"][0]
        self.assertEqual(report["current"]["status"], "confirmed")
        evidence = self.read(
            "inspectRule", id=plan["ruleId"], version=1, targetDate=report["current"]["date"]
        )
        expected = next(r for r in evidence["items"] if r["securityId"] == B)["readings"]["v0"]
        self.assertEqual(report["current"]["confirm"]["actual"], expected["value"])

    def test_waiting_round_keeps_its_calendar_requirement_after_plan_is_paused(self):
        from dailyscreen_plugin.monitoring import parameters as p

        long_rule = next(plan for plan in self.read()["plans"] if plan["id"] == "steadyRise")
        plan = self.write("savePlan", plan=dict(long_rule, params=dict(long_rule["params"], days=80)))["plan"]
        item = track([B], planId=plan["id"], planVersion=plan["version"])
        item["stages"][0]["confirm"] = dict(kind="output", id="matched")
        bid = self.start(item)
        self.write("savePlan", plan=dict(plan, enabled=False))
        with self.core.storage.transaction(read_only=True) as conn:
            self.assertGreaterEqual(p.lookback(conn, exclude=set(p.DEFAULTS)), 80)
        self.write("stopTrack", batchId=bid, securityId=B, expectedDate="2026-11-11", reason="不再跟踪")
        with self.core.storage.transaction(read_only=True) as conn:
            self.assertEqual(p.lookback(conn, exclude=set(p.DEFAULTS)), 0)

"""同一版本的状态和事件在正式发布下发起。回算、重试、恢复都不改变原轮。"""

from test_investment_hub import HubBase, DomainError, beijing, daily
from test_tracking import A, B
from dailyscreen_plugin.monitoring import boards, history

DAYS = ["2026-11-" + str(d).zfill(2) for d in (5, 6, 9, 10, 11, 12, 13)]


class AutomaticTests(HubBase):
    def at(self, i):
        self.clock.value = beijing(DAYS[i] + "T18:00:00+08:00")
        return DAYS[i]

    def method(self):
        d = dict(next(t for t in self.read()["templates"] if t["name"] == "缩量回踩"), id="standing")
        d["groups"][0]["conditions"] = [
            dict(id="up", name="前期达标", expr=["gte", ["occurrences", "date", DAYS[0]], 1]),
            dict(id="dip", name="仍在回踩", expr=["not", ["event", "date", DAYS[5]]]),
            dict(id="shrink", name="尚未缩量", expr=["lt", ["close"], 0]),
        ]
        trial = self.read("previewDefinition", definition=d)
        self.write("saveDefinition", definition=d, snapshot=trial["snapshot"])
        return dict(
            name="进入后等待",
            ruleId="standing",
            ruleVersion=1,
            enabled=True,
            scope=dict(kind="fixed", source="候选", selectedAt=DAYS[0], securityIds=[A]),
            trigger=dict(kind="output", id="waiting"),
            stages=[dict(name="等缩量", days=3, confirm=dict(kind="output", id="matched"))],
        )

    def run_days(self, ids, n=7):
        for i in range(n):
            for k in ids:
                self.command(daily.RUN, dict(ruleKey=k, targetDate=self.at(i)))

    def test_enter_daily_and_named_event_restart_do_not_duplicate_or_queue(self):
        self.at(0)
        d = self.method()
        daily_mode = dict(d, name="每日检查", trigger=dict(kind="output", id="waiting", mode="daily"))
        event = dict(d, name="公开事件", trigger=dict(kind="output", id="enteredWaiting"))
        with self.assertRaisesRegex(DomainError, "公开"):
            self.write("savePlan", plan=dict(d, trigger=dict(kind="output", id="dip")))
        self.read("previewPlan", plan=d)
        self.assertEqual(self.read("tracking")["rows"], [])
        default, each, named = [self.write("savePlan", plan=x)["plan"]["id"] for x in (d, daily_mode, event)]
        ids = [default, each, named]
        self.assertEqual(self.read("tracking")["counts"], dict(waiting=3))
        self.write("preferences", id=named, events=[])
        self.run_days(ids, n=5)
        for index in (0, 1):
            rows = self.core.read(
                boards.BOARD, dict(ruleKey=default, targetDate=DAYS[index], slice="public:waiting")
            )["items"]
            self.assertEqual(len(rows), 1)
            self.assertIs(rows[0]["matched"], False)
            self.assertIs(rows[0]["public"]["enteredWaiting"], index == 0)
        self.assertEqual(self.read("tracking", planId=default)["counts"], dict(expired=1))
        self.assertEqual(self.read("tracking", planId=each)["counts"], dict(expired=1, waiting=1))
        self.assertEqual(self.read("tracking", planId=named)["counts"], dict(expired=1))
        self.restart()
        self.run_days(ids)
        for pid in ids:
            result = self.read("tracking", planId=pid)
            self.assertEqual(result["counts"], dict(expired=1, waiting=1))
            starts = {batch["start"] for batch in result["batches"].values()}
            self.assertEqual(starts, {DAYS[0], DAYS[4] if pid == each else DAYS[6]})
        first = self.read("tracking")
        self.run_days(ids)
        self.assertEqual(self.read("tracking"), first)
        self.core.read(boards.BOARD, dict(ruleKey=each, targetDate=DAYS[5], version=1))
        self.assertEqual(self.read("tracking"), first)

    def test_business_trigger_and_gap_block_repeated_automatic_starts(self):
        self.at(0)
        d = self.method()
        self.import_codes(["000001"])
        d["trigger"] = dict(kind="business", id="selected")
        plan = self.write("savePlan", plan=d)["plan"]
        self.assertEqual(self.read("tracking")["counts"], {"waiting": 1})
        self.remove_bars(DAYS[1], [A])
        self.at(1)
        self.write("savePlan", plan=dict(plan, enabled=False))
        self.write("advanceTracks")
        self.assertEqual(self.read("tracking")["counts"], {"gap": 1})
        self.at(4)
        self.write("advanceTracks")
        self.assertEqual(self.read("tracking")["rows"][0]["current"]["date"], DAYS[1])
        self.force_refresh([A])
        self.write("advanceTracks")
        self.assertEqual(self.read("tracking")["counts"], {"expired": 1})

    def run_worker(self):
        service = self.core.monitoring
        service._auto_check = True
        try:
            for _ in range(64):
                if not history.process(service, self.core.storage.connection):
                    return
            self.fail("补评队列未完成")
        finally:
            service._auto_check = False

    def test_worker_respects_historical_manual_and_period(self):
        self.at(0)
        d = self.method()
        self.run_worker()
        plan = self.write("savePlan", plan=dict(d, schedule="manual"))["plan"]
        self.at(2)
        plan = self.write("savePlan", plan=dict(plan, schedule="close"))["plan"]
        self.at(4)
        self.write("savePlan", plan=dict(plan, start=DAYS[4]))
        self.run_worker()
        for i in range(5):
            published = self.core.read(daily.READ, dict(ruleKey=plan["id"], targetDate=DAYS[i]))["evaluations"]
            self.assertEqual(bool(published), i >= 2, DAYS[i])
        self.assertFalse(self.read("tracking", planId=plan["id"])["rows"])

    def test_worker_skips_manual_days_even_when_current_period_includes_them(self):
        self.at(0)
        d = self.method()
        self.run_worker()
        plan = self.write("savePlan", plan=dict(d, schedule="manual"))["plan"]
        self.at(2)
        self.write("savePlan", plan=dict(plan, schedule="close"))
        self.run_worker()
        self.assertFalse(self.core.read(daily.READ, dict(ruleKey=plan["id"], targetDate=DAYS[0]))["evaluations"])
        self.assertFalse(self.read("tracking", planId=plan["id"])["rows"])

    def test_later_round_does_not_hide_earlier_nonoverlapping_signal(self):
        self.at(0)
        d = self.method()
        d["stages"][0]["days"] = 1
        d["schedule"] = "manual"
        pid = self.write("savePlan", plan=d)["plan"]["id"]
        self.at(6)
        for i in (6, 0, 0, 6):
            self.command(daily.RUN, dict(ruleKey=pid, targetDate=DAYS[i]))
        self.assertEqual(self.read("tracking", planId=pid)["counts"], dict(expired=1, waiting=1))
        self.assertEqual(self.read("tracking", planId=pid, targetDate=DAYS[1])["counts"], dict(expired=1))

    def test_history_worker_fills_the_actual_trading_days_after_restart_in_order(self):
        self.at(0)
        d = self.method()
        plan = self.write("savePlan", plan=dict(d, trigger=dict(kind="output", id="waiting", mode="daily")))[
            "plan"
        ]
        self.at(6)
        self.restart()
        service = self.core.monitoring
        service._auto_check = True
        conn = self.core.storage.connection
        try:
            for _ in range(32):
                if not history.process(service, conn):
                    break
        finally:
            service._auto_check = False
        result = self.read("tracking", planId=plan["id"])
        self.assertEqual({b["start"] for b in result["batches"].values()}, {DAYS[0], DAYS[4]})
        self.assertEqual(result["counts"], dict(expired=1, waiting=1))

    def test_four_stocks_with_two_independent_deadlines_and_locked_low(self):
        from datetime import date
        from test_monitoring_service import trade_days
        from dailyscreen_plugin.market import store
        from dailyscreen_plugin.market.models import Bar, Factor

        securities = [A, B, "600000.SH", "300750.SZ"]
        dates = trade_days(date(2026, 11, 2), date(2026, 12, 23))
        last = dates[-8:]
        self.assertEqual(last[0].isoformat(), "2026-12-14")
        prior = [94.0] * (len(dates) - 27) + [round(94.0 + i * 0.288, 2) for i in range(1, 20)]
        stamp = "2026-12-23T08:00:00.000Z"
        with self.core.storage.transaction() as conn:
            for month in (11, 12):
                store.replace_calendar_month(
                    conn,
                    "2026-" + str(month),
                    tuple(t for t in dates if t.month == month),
                    source="stages",
                    updated_at=stamp,
                )
            for i, sid in enumerate(securities):
                after = [
                    [100, 97, 95, 96, 96, 102, 102, 103],
                    [100, 97, 95, 94, 98, 102, 103, 103],
                    [100, 97, 95, 96, 96, 96, 96, 96],
                    [100] * 8,
                ][i]
                prices = prior + after
                volumes = [100] * len(prior) + [100, 50, 50, 100, 100, 300 if i in (0, 1) else 100, 100, 100]
                bars = [Bar(sid, t, v, v, v, v, vol) for t, v, vol in zip(dates, prices, volumes)]
                store.publish(
                    conn,
                    security_id=sid,
                    bars=bars,
                    factors=[Factor(date(2026, 1, 1), 1)],
                    source="stages",
                    fetched_at=stamp,
                    target=dates[-1],
                )

        def set_day(day):
            self.clock.value = beijing(day.isoformat() + "T18:00:00+08:00")

        set_day(last[0])
        pull = dict(next(d for d in self.read()["templates"] if d["name"] == "缩量回踩"), id="pull")
        trial = self.read("previewDefinition", definition=pull)
        self.write("saveDefinition", definition=pull, snapshot=trial["snapshot"])
        stage = dict(
            name="缩量回踩",
            days=10,
            ruleId="pull",
            ruleVersion=1,
            params=dict(N=2, rise=5),
            confirm=dict(kind="output", id="matched"),
        )
        breakout = dict(
            name="放量突破",
            days=5,
            ruleId="volumeMove",
            ruleVersion=1,
            lock=dict(kind="low", days=3),
            confirm=dict(kind="output", id="matched"),
            invalidate=dict(kind="fixed", op="lt"),
        )
        d = dict(
            name="强势股二次启动",
            ruleId="steadyRise",
            ruleVersion=1,
            enabled=True,
            scope=dict(
                kind="fixed", source="四股演示", selectedAt=last[0].isoformat(), securityIds=securities
            ),
            trigger=dict(kind="output", id="signal"),
            stages=[stage, breakout],
        )
        long = self.write("savePlan", plan=d)["plan"]
        short = self.write(
            "savePlan", plan=dict(d, name="缩短到两日", stages=[stage, dict(breakout, days=2)])
        )["plan"]
        for day in last:
            set_day(day)
            for plan in [long, short]:
                self.command(daily.RUN, dict(ruleKey=plan["id"], targetDate=day.isoformat()))
        result = self.read("tracking", planId=long["id"])
        self.assertEqual(result["counts"], dict(confirmed=1, invalidated=1, expired=1, waiting=1))
        expected = [
            ("confirmed", "2026-12-21"),
            ("invalidated", "2026-12-17"),
            ("expired", "2026-12-23"),
            ("waiting", "2026-12-23"),
        ]
        for sid, expect in zip(securities, expected):
            row = next(row for row in result["rows"] if row["securityId"] == sid)
            current = row["current"]
            self.assertEqual((current["status"], current["date"]), expect)
            if current["stage"] == 1:
                self.assertEqual(current["lock"]["value"], 95)
                self.assertEqual(current["entered"], "2026-12-16")
                self.assertEqual(row["timeline"][2]["age"], 0)
                self.assertEqual(row["timeline"][2]["completed"]["age"], 2)
        short_a = self.read("tracking", planId=short["id"], securityId=A)["rows"][0]["current"]
        self.assertEqual((short_a["status"], short_a["date"]), ("expired", "2026-12-18"))
        self.assertEqual(
            self.read("tracking", planId=short["id"], targetDate="2026-12-17")["counts"],
            dict(waiting=3, invalidated=1),
        )

    def test_public_event_correction_without_membership_or_match_change(self):
        self.at(5)
        self.observe(A)
        gid = self.command("observation.group.create", {"name": "临时组"})["group"]["groupId"]
        day = self.at(6)
        d = dict(next(t for t in self.read()["templates"] if t["name"] == "缩量回踩"), id="moveAgain")
        d["public"] = [dict(id="moved", name="加入过临时组", kind="event", expr=["event", "joined", gid])]
        trial = self.read("previewDefinition", definition=d)
        self.write("saveDefinition", definition=d, snapshot=trial["snapshot"])
        saved = self.write(
            "savePlan",
            plan=dict(
                name="调组",
                ruleId=d["id"],
                ruleVersion=1,
                enabled=True,
                scope=dict(kind="pool"),
                trigger=dict(kind="output", id="moved"),
                stages=[dict(name="等缩量", days=3, confirm=dict(kind="output", id="matched"))],
            ),
        )
        key = saved["plan"]["id"]
        prior = saved["evaluations"][0]["evaluationId"]
        self.write("preferences", id=key, events=["moved"])
        self.assertEqual(self.read("today")["items"], [])
        first = self.default_group()["groupId"]
        for desired in ([first, gid], [first]):
            groups = self.core.read("observation.groups")["groups"]
            self.command(
                "observation.membership.save",
                dict(
                    securityId=A,
                    groupIds=desired,
                    expectedGroups=[dict(groupId=g["groupId"], revision=g["revision"]) for g in groups],
                ),
            )
        run = dict(ruleKey=key, targetDate=day)
        updated = self.command(daily.RUN, run)["evaluations"][0]
        self.assertNotEqual(updated["evaluationId"], prior)
        self.assertEqual(updated["source"], "correction")
        self.assertEqual(self.command(daily.RUN, run)["evaluations"][0], updated)
        self.assertEqual(self.read("tracking")["counts"], dict(waiting=1))
        self.assertEqual(self.read("today")["items"][0]["reasons"][0]["event"], "moved")
        before = self.core.read(daily.READ, dict(**run, evaluationId=prior, securityId=A))
        self.assertIs(before["evaluations"][0]["items"][0]["public"]["moved"], False)

"""经真实 Core 验证历史取舍与交易日窗口。"""

import test_investment_hub as hub

from dailyscreen_plugin.domain import DomainError

A, B = "000001.SZ", "600519.SH"


class StockReviewTests(hub.HubBase):
    def setUp(self):
        super().setUp()
        self.batch = self.core.read("stats.import.items", dict(
            start="2026-09-01", end="2026-09-01", metric="batches"))["items"][0]["batchId"]

    def at(self, moment):
        self.clock.value = hub.beijing(f"2026-{moment}:00+08:00")

    def replay(self, **options):
        query = dict(batchId=self.batch, research=True, asOf="2026-09-01")
        return self.core.read("import.research-batch", {**query, **options})

    def performance(self, **options):
        query = dict(batchId=self.batch, research=True, asOf="2026-09-01", end="2026-11-13")
        return self.core.read("stats.performance", {**query, **options})

    def test_sources_carry_over_reopening_and_correction_do_not_rewrite_the_first_decision(self):
        self.at("09-01T11:00")
        self.dismiss(A)
        self.at("09-01T16:00")
        self.import_codes(["000001"])
        other = self.core.read("stats.import.items", dict(
            start="2026-09-01", end="2026-09-01", metric="batches"))["items"][1]["batchId"]
        old = self.replay()
        extra = self.replay(batchId=other)["items"][0]
        self.assertEqual((extra["sourceCount"], extra["selection"], extra["carried"]), (2, "first", True))
        self.assertIsNone(extra["firstDecision"])
        self.assertEqual(old["items"][0]["firstDecision"]["state"], "dismissed")
        self.assertEqual(self.replay(asOf="2026-09-01T02:59:00Z")["items"][0]["state"], "pending")
        self.assertEqual(self.replay(asOf="2026-09-01T11:00:00+08:00")["items"][0]["state"], "dismissed")
        with self.assertRaises(DomainError):
            self.replay(batchId=other, asOf="2026-09-01T15:59:59+08:00")
        self.at("09-02T10:00")
        self.import_codes(["000001", "600519"])
        self.at("09-02T12:00")
        self.observe(A)
        self.dismiss(B)
        self.assertEqual(self.replay(), old)
        newer = self.replay(asOf="2026-09-02")["items"]
        self.assertEqual(len(newer[0]["reopenedAt"]), 1)
        self.assertEqual(newer[0]["firstDecision"]["state"], "dismissed")
        self.assertEqual(newer[0]["state"], "observed")
        self.assertIsNone(newer[1]["firstDecision"])
        latest = self.performance(batchId=None, securityIds=[A, B], asOf="2026-09-02", groupBy="selection")
        self.assertEqual(latest["groups"]["repeat"]["5"]["raw"], 2)
        self.assertEqual(self.performance(batchId=other)["items"][0]["groupKeys"], ["carried:dismissed"])
        self.assertEqual(self.performance(asOf="2026-09-02")["items"][0]["groupKeys"], ["reselected:observed"])

    def test_common_vs_individual_closes_weekend_and_signal(self):
        self.at("09-04T11:00")
        self.later(A)
        self.at("09-04T14:59")
        self.dismiss(A)
        self.at("09-05T10:00")
        self.observe(B)
        self.at("11-13T18:00")
        common = self.performance(asOf="2026-09-06")
        self.assertEqual(common["day0"], "2026-09-07")
        self.assertEqual(set(common["groups"]), {"dismissed", "observed"})
        self.assertEqual(common["items"][0]["firstAction"]["action"], "later")
        individual = self.performance(asOf="2026-09-06", basis="firstDecision")
        self.assertEqual([r["day0"] for r in individual["items"]], ["2026-09-04", "2026-09-07"])
        self.assertEqual(self.performance(asOf="2026-09-04T15:00:00+08:00")["day0"], "2026-09-07")
        early = self.performance(asOf="2026-09-04T06:59:00Z")
        self.assertEqual(early["day0"], "2026-09-04")
        self.assertEqual(early["items"][1]["groups"], [])
        d = self.performance(basis="firstDecision")["overall"]["20"]
        self.assertEqual(d["excluded"], {"无本次留弃决定": 2})
        self.assertIsNone(d["positiveRatePct"])
        signal = self.performance(batchId=None, securityIds=[A], basis="signal")
        self.assertEqual(signal["day0"], "2026-09-01")
        self.assertEqual(signal["groups"], {})
        self.assertNotIn("classification", signal["items"][0])

    def test_overlapping_groups_legacy_gap_and_exit(self):
        a = self.default_group()["groupId"]
        b = self.command("observation.group.create", {"name": "复盘B"})["group"]["groupId"]
        self.at("09-02T10:00")
        self.observe(A, a)
        def save(groups):
            current = self.core.read("observation.groups")["groups"]
            expected = [dict(groupId=g["groupId"], revision=g["revision"]) for g in current if g["groupId"] in (a, b)]
            self.command("observation.membership.save", dict(securityId=A, groupIds=groups, expectedGroups=expected))
        save([a, b])
        self.at("09-03T10:00")
        save([])
        self.at("11-13T18:00")
        d = self.performance(asOf="2026-09-02", groupBy="observation")
        self.assertEqual(set(d["groups"]), {a, b, "ungrouped"})
        self.assertEqual(d["groupNames"][b], "复盘B")
        events = self.core.read("stats.security.history", dict(securityId=A, end="2026-09-03"))
        self.assertEqual({e["groupId"] for e in events["items"] if e["kind"] == "observation"}, {a, b})
        self.assertEqual(d["overall"]["5"]["raw"], 2)
        self.assertEqual(d["groups"][a]["5"]["raw"], 1)
        self.assertEqual(self.replay(asOf="2026-09-03")["items"][0]["groups"], [])
        with self.core.storage.transaction() as conn:
            conn.execute("INSERT OR REPLACE INTO observation_event_coverage (id,legacy_gap_until) VALUES (1,'2026-09-02T01:00:00.000Z')")
        unknown = self.performance(groupBy="observation")
        self.assertEqual(unknown["unknownObservation"], 2)
        self.assertEqual(list(unknown["groups"]), ["unknown"])
        self.assertIsNone(unknown["items"][0]["groups"])
        page = self.core.read("stats.observation.items", dict(
            kind="members", start="2026-09-01", end="2026-09-01", securityIds=[B]))
        self.assertIsNone(page["total"])

    def test_calendar_windows_drawdown_paging_and_changed_input(self):
        with self.core.storage.transaction() as conn:
            for day, price in zip((2, 3, 4, 7, 8, 9), (10, 12, 9, 10, 11, 11)):
                conn.execute("UPDATE market_raw_bars SET close=? WHERE security_id=? AND trade_date=?",
                             (price, A, f"2026-09-{day:02d}"))
        page = self.performance(limit=1)
        self.assertEqual((page["batchTotal"], page["total"], page["nextOffset"]), (2, 2, 1))
        self.assertEqual(page["scope"], {"kind": "batch"})
        window = page["items"][0]["windows"]["5"]
        self.assertEqual((page["day0"], window["endDate"]), ("2026-09-02", "2026-09-09"))
        self.assertAlmostEqual(window["returnPct"], 10)
        self.assertAlmostEqual(window["drawdown"], 25)
        self.assertAlmostEqual(page["overall"]["5"]["medianReturnPct"], 5)
        self.assertEqual(page["overall"]["5"]["positiveRatePct"], 50)
        self.assertEqual(page["overall"]["20"]["valid"], 2)
        later = self.performance(offset=1, limit=1, snapshot=page["snapshot"])
        self.assertEqual(later["overall"], page["overall"])
        self.assertIsNone(later["nextOffset"])
        self.assertEqual(later["items"][0]["securityId"], B)
        with self.assertRaises(DomainError):
            self.performance(offset=1)
        with self.core.storage.transaction() as conn:
            conn.execute("DELETE FROM market_raw_bars WHERE trade_date='2026-09-09' AND security_id=?", (A,))
        with self.assertRaisesRegex(DomainError, "从首页"):
            self.performance(offset=1, snapshot=page["snapshot"])
        gap = self.performance()
        self.assertEqual(gap["overall"]["5"]["excluded"], {"行情缺失": 1})
        self.assertEqual(gap["items"][0]["windows"]["20"]["gapDate"], "2026-09-09")
        with self.core.storage.transaction() as conn:
            conn.execute("""INSERT INTO market_suspensions
                (snapshot_id,security_id,code,name,kind,start_date,end_date,source)
                SELECT snapshot_id,?,'000001','','continuous','2026-09-09','2026-09-09','test'
                FROM market_status_snapshots LIMIT 1""", (A,))
        self.assertEqual(self.performance()["overall"]["5"]["excluded"], {"停牌": 1})

    def test_unmatured_calendar_gap_and_no_skip(self):
        stats = self.performance(end="2026-09-09")["overall"]
        self.assertEqual(stats["5"]["valid"], 2)
        self.assertEqual(stats["10"]["excluded"], {"未到期": 2})
        self.at("09-09T16:20")
        self.assertEqual(self.performance()["overall"]["5"]["excluded"], {"未到期": 2})
        self.at("11-13T18:00")
        with self.core.storage.transaction() as conn:
            conn.execute("DELETE FROM market_calendar_months WHERE month='2026-10'")
        stats = self.performance(asOf="2026-09-18")["overall"]
        self.assertEqual(stats["5"]["valid"], 2)
        self.assertEqual(stats["20"]["excluded"], {"交易日历不足": 2})

    def test_explicit_scope_validation(self):
        d = self.replay(securityIds=[B])
        self.assertEqual((d["batchTotal"], d["total"], d["scope"]["kind"]), (2, 1, "intersection"))
        self.assertEqual(d["items"][0]["securityId"], B)
        for options in (dict(securityIds=[]), dict(research=False), dict(asOf="2026-09-01T14:00"),
                        dict(batchId="missing"), dict(basis="signal"), dict(asOf="2026-08-31"),
                        dict(batchId=None, securityIds=[A], basis="signal", asOf="2026-09-05"),
                        dict(basis="firstDecision", groupBy="observation"), dict(end="2026-08-01")):
            with self.subTest(options=options), self.assertRaises(DomainError):
                self.performance(**options)

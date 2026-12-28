"""工单 01。Core 用独立库与正式导入、行情入口，数值边界用可手算的窗口。"""

import math
import sqlite3
import sys
import unittest
from unittest.mock import patch
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dailyscreen_plugin.core import CoreError
from dailyscreen_plugin.monitoring import builtin
import legacy_daily as rules
from dailyscreen_plugin.monitoring import daily
from test_monitoring_service import MonitoringTestBase, DAYS, TARGET, beijing

MOVE, RISE, REPAIR = (rules.DEFAULTS[k] for k in ("volumeMove", "steadyRise", "drawdownRepair"))


def series(prices, volumes=None):
    volumes = volumes or [100] * len(prices)
    return [rules.Day(day.isoformat(), price, vol) for day, price, vol in zip(DAYS, prices, volumes)]


class RuleTest(unittest.TestCase):
    def test_move_windows_and_consecutive_events(self):
        rows = series([100] * 10 + [103, 107, 111, 111], [100] * 10 + [150, 200, 300, 100])
        for n in (11, 12, 13):
            r = rules.evaluate_volume_move(rows[:n], MOVE)
            self.assertTrue(r["changed"])
            self.assertEqual(r["measurements"]["direction"], "up")
        first = rules.evaluate_volume_move(rows[:11], MOVE)["measurements"]
        self.assertEqual(first["single"]["returnPct"], 3)
        self.assertIsNone(first["pair"]["matched"])
        self.assertIsNone(first["extreme"])
        both = rules.evaluate_volume_move(rows[:13], MOVE)["measurements"]
        self.assertTrue(both["pair"]["matched"])
        self.assertEqual(both["pair"]["multiple"], 250 / 105)
        self.assertFalse(rules.evaluate_volume_move(rows, MOVE)["matched"])
        flat = series([100] * 11 + [106, 106], [100] * 11 + [200, 100])
        continued = rules.evaluate_volume_move(flat, MOVE)
        self.assertTrue(continued["matched"])
        self.assertFalse(continued["changed"])
        self.assertIsNone(
            rules.evaluate_volume_move(series([100] * 10 + [102, 105], [100] * 10 + [200, 100]), MOVE)["changed"]
        )

    def test_zero_cutoffs_require_a_direction_in_each_window(self):
        params = dict(MOVE, singlePct=0, pairPct=0)
        rows = series([100] * 14, [100] * 12 + [200, 200])
        flat = rules.evaluate_volume_move(rows, params)
        self.assertFalse(flat["matched"])
        for key in ("single", "pair"):
            self.assertIsNone(flat["measurements"][key]["direction"])
        # 今日平盘，只有两日达标。不会凭空生成方向反转。
        rows[-2:] = series([105, 105], [200, 200])
        result = rules.evaluate_volume_move(rows, params)
        self.assertEqual(result["measurements"]["direction"], "up")
        self.assertFalse(result["changed"])

    def test_short_calendar_is_distinct_from_listing_age_and_missing_bars(self):
        rows = series([100] * 9)
        for key, result in rules.evaluate_rules(rows, truncated=True).items():
            self.assertEqual(result["status"], "calendar", key)
            self.assertEqual(rules.evaluate_rules(rows)[key]["status"], "insufficient")
        rows[-1] = rules.Day(rows[-1].date, None, None, "missing")
        self.assertEqual({r["status"] for r in rules.evaluate_rules(rows, truncated=True).values()}, {"missing"})

    def test_conflict_uses_yesterday_single_and_extreme_is_strict(self):
        rows = series([100] * 21 + [110, 105, 104], [100] * 21 + [200, 200, 150])
        conflict = rules.evaluate_volume_move(rows[:-1], MOVE)
        self.assertEqual(conflict["measurements"]["direction"], "upThenDown")
        self.assertTrue(conflict["changed"])
        today = rules.evaluate_volume_move(rows, MOVE)
        self.assertEqual(today["measurements"]["direction"], "down")
        self.assertFalse(today["changed"])
        self.assertEqual(rules.evaluate_volume_move(rows[:21], MOVE)["measurements"]["extreme"], "none")
        self.assertEqual(rules.evaluate_volume_move(rows[:22], MOVE)["measurements"]["extreme"], "high")

    def test_steady_precision_volume_and_events(self):
        # +--+ 与截距、时间均正交，残差 RMS 精确等于指定振幅。
        def sample(pct):
            return [100 * 1.003**i * math.exp(pct / 100 * (1, -1, -1, 1)[i % 4]) for i in range(20)]

        self.assertFalse(rules.evaluate_steady_rise(series(sample(2.004)), RISE)["matched"])
        hit = rules.evaluate_steady_rise(series(sample(2), [100] * 10 + [80] * 10), RISE)
        self.assertTrue(hit["matched"])
        self.assertIsNone(hit["changed"])
        self.assertEqual(hit["measurements"]["volumeClass"], "flat")
        odd = rules.evaluate_steady_rise(series([100, 101, 102], [100, None, 120]), dict(RISE, days=3))
        self.assertEqual(odd["measurements"]["volumeClass"], "expand")
        prices = [100] * 20 + [100 * 1.01**i for i in range(1, 26)]
        rows = series(prices + [50] + prices, [None] * (len(prices) * 2 + 1))
        events = [rules.evaluate_steady_rise(rows[:n], RISE) for n in range(20, len(rows) + 1)]
        self.assertEqual([r["reason"] for r in events if r["changed"]], ["可核实历史内首次进入", "重新进入"])
        self.assertTrue(any(r["measurements"].get("exited") for r in events))
        self.assertFalse(events[-1]["changed"])
        self.assertGreater(events[-1]["measurements"]["streak"], 1)
        self.assertEqual(events[-1]["measurements"]["volumeClass"], "unknown")

    def test_repair_replay_matches_incremental_and_keeps_old_peak(self):
        rows = series([100] * 20 + [70] + [90] * 20 + [85, 95, 85, 96, 101])
        state = rules.RepairCycle()
        changes = []
        for i in range(19, len(rows)):
            step = state.step(rows[i], rows[i].close == max(r.close for r in rows[i - 19 : i + 1]), REPAIR)
            replay = rules.evaluate_drawdown_repair(rows[: i + 1], REPAIR)
            replay["measurements"].pop("coverageFrom")
            self.assertFalse(replay["measurements"].pop("truncated"))
            self.assertEqual(replay, step)
            if step["changed"]:
                changes.append(step["measurements"]["stage"])
                self.assertEqual(step["measurements"]["peakDate"], rows[19].date)
                self.assertEqual(step["measurements"]["low"], 70)
        self.assertEqual(changes, [1, 2, 3])
        self.assertGreater(step["measurements"]["progressPct"], 100)

    def test_hidden_peak_does_not_turn_into_false_rebound(self):
        config = dict(REPAIR, peakDays=2, maxDays=3)
        bars = series([90, 100, 80, 90, 75, 70, 80])
        self.assertFalse(rules.evaluate_drawdown_repair(bars, config)["matched"])
        self.assertIsNone(rules.evaluate_drawdown_repair(bars[-5:], config, truncated=True)["matched"])
        bars[1] = rules.Day(bars[1].date, None, None, "missing")
        self.assertIsNone(rules.evaluate_drawdown_repair(bars, config)["matched"])
        recovered = series([80, 90, 75, 70, 80, 100, 80, 90])
        self.assertTrue(rules.evaluate_drawdown_repair(recovered, config, truncated=True)["changed"])

    def test_repair_reset_jump_and_expiry(self):
        def result(tail):
            return rules.evaluate_drawdown_repair(series([100] * 20 + tail), REPAIR)

        self.assertTrue(result([80, 90, 70, 80])["changed"])
        self.assertFalse(result([80, 90, 80, 90])["changed"])
        self.assertFalse(result([80, 96, 90])["changed"])
        self.assertEqual(result([92, 94])["measurements"]["stage"], 1)
        self.assertEqual(result([80, 100])["measurements"]["stage"], 3)
        self.assertTrue(result([80] * 59 + [96])["changed"])
        self.assertFalse(result([80] * 60 + [96])["matched"])

    def test_gaps_are_not_filled_and_missing_comparison_is_unknown(self):
        rows = series([100] * 30 + [103], [100] * 30 + [150])
        rows[-12] = rules.Day(rows[-12].date, None, None, "suspended")
        results = rules.evaluate_rules(rows)
        self.assertTrue(results["volumeMove"]["changed"])
        self.assertEqual(results["steadyRise"]["status"], "suspended")
        self.assertEqual(results["drawdownRepair"]["status"], "suspended")
        rows[-1] = rules.Day(rows[-1].date, None, None, "missing")
        self.assertEqual(rules.evaluate_volume_move(rows, MOVE)["status"], "missing")
        self.assertEqual(rules.evaluate_volume_move(series([100] * 12, [0] * 12), MOVE)["status"], "error")
        self.assertEqual(rules.evaluate_steady_rise(rows[:10], RISE)["status"], "insufficient")
        short = rules.evaluate_rules(series([100] * 54), truncated=True)
        self.assertEqual(short["drawdownRepair"]["status"], "calendar")
        self.assertEqual(short["steadyRise"]["status"], "evaluated")


class DailyCoreTest(MonitoringTestBase):
    def test_hub_clock_separates_rest_close_delayed_quotes_and_unknown_month(self):
        from dailyscreen_plugin.market import store
        from dailyscreen_plugin.monitoring import hub

        self.import_codes(["600519"])
        self.refresh_market()
        conn = self.core.storage.connection
        # 13 日已有行情，16 日是交易日，17 日模拟工作日休市。
        def calendar(extra):
            store.replace_calendar_month(conn, "2026-11", (date(2026, 11, 13), *extra),
                                         source="test", updated_at="2026-11-13")

        def read(stamp):
            self.clock.value = beijing("2026-11-" + stamp + ":00+08:00")
            return self.core.read(hub.READ, {"op": "catalog"})

        calendar((date(2026, 11, 16),))
        weekend = read("15T18:00")
        self.assertEqual(weekend["marketClock"], dict(today="2026-11-15", session="rest", expected=TARGET))
        before = read("16T16:29")
        self.assertEqual(before["marketClock"], dict(today="2026-11-16", session="beforeClose", expected=TARGET))
        after = read("16T16:30")
        self.assertNotEqual(before["publishedSignature"], after["publishedSignature"])
        self.assertEqual(after["marketClock"]["expected"], "2026-11-16")
        self.assertEqual(after["latest"], TARGET)
        self.assertEqual(read("17T18:00")["marketClock"]["session"], "rest")
        previous = self.core.monitoring.signal()
        calendar((date(2026, 11, 16), date(2026, 11, 17)))
        self.assertNotEqual(previous, self.core.monitoring.signal())
        conn.execute("DELETE FROM market_calendar_months WHERE month='2026-11'")
        self.assertEqual(read("17T18:00")["marketClock"],
                         dict(today="2026-11-17", session="unknown", missingMonth="2026-11"))

    def publish(self, target=TARGET):
        return self.command(daily.RUN, {"targetDate": target})["evaluations"]

    def read_day(self, target=TARGET, **filters):
        return self.core.read(daily.READ, dict(targetDate=target, **filters))["evaluations"]

    def test_no_market_no_formal_start(self):
        with self.core.storage.transaction() as conn:
            conn.execute("DELETE FROM daily_work")
        self.clock.value = beijing("2026-11-16T09:00:00+08:00")
        with self.assertRaisesRegex(CoreError, "更新行情"):
            self.publish("2026-06-05")
        self.assertFalse(self.read_day("2026-06-05"))

    def test_algorithm_revision_republishes_and_invalidates_job(self):
        from dailyscreen_plugin.monitoring import history
        self.import_codes(["600519"])
        self.refresh_market()
        before = self.publish()
        conn = self.core.storage.connection
        sig = history.signature(conn, TARGET)
        version = builtin.ALGORITHM_VERSION
        with patch.object(builtin, "ALGORITHM_VERSION", version + 1):
            self.assertNotEqual(sig, history.signature(conn, TARGET))
            after = self.publish()
            self.assertNotEqual(before[0]["evaluationId"], after[0]["evaluationId"])
            self.assertEqual(after, self.publish())
            summaries = self.read_day(history=True, summary=True, ruleKey="volumeMove")
            self.assertEqual([e["algorithmVersion"] for e in summaries], [version, version + 1])
            self.assertNotIn("items", summaries[0])
            self.assertEqual(summaries[0]["matched"], 1)
            self.assertEqual(self.core.read(daily.READ, dict(
                targetDate=TARGET, evaluationId=before[0]["evaluationId"], matchedOffset=0
            ))["securityIds"], ["600519.SH"])

    def test_changed_inputs_block_manual_publish(self):
        self.import_codes(["600519"])
        self.refresh_market()
        with patch("dailyscreen_plugin.monitoring.history.signature", side_effect=["before", "after"]):
            with self.assertRaisesRegex(CoreError, "计算期间"):
                self.publish()
        self.assertFalse(self.read_day())

    def test_publication_receipt_snapshot_and_failure(self):
        self.import_codes(["000001", "600519", "002594"])
        self.dismiss("000001.SZ")
        self.refresh_market()
        first = self.publish()
        self.assertEqual(first, self.publish())
        self.assertEqual([r["subjects"] for r in first], [3] * 3)
        detail = self.read_day(ruleKey="volumeMove", securityId="600519.SH")[0]
        item = detail["items"][0]
        self.assertEqual(item["securityId"], "600519.SH")
        self.assertEqual(item["basis"]["anchorDate"], TARGET)
        self.assertEqual(item["readings"]["singlemultiple"]["value"], 3)
        self.assertTrue(item["changed"])
        self.assertEqual(detail["version"], 1)
        self.assertEqual(
            self.read_day(ruleKey="drawdownRepair", securityId="002594.SZ")[0]["items"][0]["readings"]["stage"]["value"],
            1,
        )
        self.assertEqual(
            self.read_day(ruleKey="steadyRise", securityId="000001.SZ")[0]["items"][0]["scope"][
                "classification"
            ],
            "dismissed",
        )
        with self.assertRaises(CoreError):
            self.read_day(ruleKey="R1")
        self.remove_bars(TARGET, ["600519.SH"])
        conn = self.core.storage.connection
        conn.execute("""CREATE TEMP TRIGGER fail_second BEFORE INSERT ON daily_evaluations
                     WHEN NEW.rule_key='steadyRise' BEGIN SELECT RAISE(ABORT,'fail'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            self.publish()
        self.assertEqual(conn.execute("SELECT COUNT(*) FROM daily_evaluations").fetchone()[0], 3)
        self.assertEqual(self.read_day(ruleKey="volumeMove", securityId="600519.SH")[0], detail)
        conn.execute("DROP TRIGGER fail_second")
        self.assertNotEqual(first, self.publish())
        self.assertEqual(self.read_day(securityId="600519.SH")[0]["items"][0]["status"], "missing")
        self.assertEqual(
            self.read_day(evaluationId=detail["evaluationId"], securityId="600519.SH")[0], detail
        )

    def test_scope_weekend_reentry_expiry_and_historical_membership(self):
        from dailyscreen_plugin.monitoring import history
        with self.core.storage.transaction() as conn:
            history.save(conn, dict(history.load(conn), start="2026-06-01"))
        self.clock.value = beijing("2026-06-05T19:00:00+08:00")
        self.import_codes(["000001", "600519"])
        self.observe("000001.SZ")
        self.clock.value = beijing("2026-06-06T19:00:00+08:00")
        self.import_codes(["600000"])
        self.clock.value = beijing("2026-11-16T09:00:00+08:00")

        self.refresh_market()

        def scope(day):
            self.publish(day)
            return {r["securityId"]: r["scope"] for r in self.read_day(day)[0]["items"]}

        friday = scope("2026-06-05")
        self.assertEqual(len(friday), 2)
        self.assertEqual(friday["600519.SH"]["importAge"], 1)
        self.assertEqual(len(friday["000001.SZ"]["groupIds"]), 1)
        monday = scope("2026-06-08")
        self.assertEqual(monday["600000.SH"]["importAge"], 1)
        self.assertEqual(monday["600000.SH"]["lastImport"], "2026-06-06")
        start = DAYS.index(date(2026, 6, 5))
        self.assertEqual(scope(DAYS[start + 59].isoformat())["600519.SH"]["importAge"], 60)
        self.assertEqual(set(scope(DAYS[start + 60].isoformat())), {"000001.SZ", "600000.SH"})
        self.assertEqual(set(scope(DAYS[start + 61].isoformat())), {"000001.SZ"})
        self.clock.value = beijing("2026-11-12T20:00:00+08:00")
        group = self.default_group()
        self.command(
            "observation.membership.save",
            {
                "securityId": "000001.SZ",
                "groupIds": [],
                "expectedGroups": [{"groupId": group["groupId"], "revision": group["revision"]}],
            },
        )
        self.assertFalse(scope("2026-11-12"))
        self.clock.value = beijing("2026-11-13T20:00:00+08:00")
        self.import_codes(["600519"])
        self.import_codes(["600519"])
        self.assertEqual(scope(TARGET)["600519.SH"]["importAge"], 1)
        self.assertEqual(scope("2026-06-05"), friday)

    def test_closed_day_and_business_evidence(self):
        self.import_codes(["600519"])
        with self.assertRaises(CoreError):
            self.publish("2026-09-01")
        self.refresh_market()
        with self.assertRaises(CoreError):
            self.publish("2026-11-08")
        conn = self.core.storage.connection
        conn.execute("DELETE FROM market_calendar_months WHERE month='2026-10'")
        self.publish()
        item = self.read_day()[0]["items"][0]
        self.assertEqual(item["status"], "business")
        self.assertIsNone(item["matched"])
        conn.execute("DELETE FROM market_calendar_months WHERE month='2026-11'")
        with self.assertRaises(CoreError):
            self.publish()

    def test_suspension_and_unavailable_history_are_explained(self):
        self.import_codes(["600519"])
        self.refresh_market()
        conn = self.core.storage.connection
        conn.execute(
            "INSERT OR REPLACE INTO observation_event_coverage VALUES (1, '2026-12-01T00:00:00.000Z')"
        )
        conn.execute("UPDATE candidates SET revision=3 WHERE security_id='600519.SH'")
        self.remove_bars(TARGET, ["600519.SH"])
        conn.execute(
            """INSERT INTO market_suspensions(snapshot_id,security_id,code,kind,start_date,source)
                        VALUES ('test','600519.SH','600519','continuous',?,'fixture')""",
            (TARGET,),
        )
        self.publish()
        for evaluation in self.read_day():
            self.assertIn("观察组历史", evaluation["coverage"]["scopeWarning"])
            item = evaluation["items"][0]
            self.assertIsNone(item["scope"]["groupIds"])
            self.assertIsNone(item["scope"]["classification"])
            self.assertEqual(item["status"], "suspended")
            self.assertIn(TARGET, item["reason"])

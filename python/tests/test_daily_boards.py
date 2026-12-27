"""三榜统计的手算分母、历史截止日、换版与详情。"""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_monitoring_service import DAYS, MonitoringTestBase, TARGET, beijing
from test_daily_evaluation import series
from dailyscreen_plugin.monitoring import assembly, boards, board_statistics as stats, builtin, daily, history, parameters


class VolumeSignalLabelTest(unittest.TestCase):
    def test_labels_compare_previous_windows_without_changing_hit(self):
        params = builtin.DEFAULTS["volumeMove"]
        for closes, volumes, label in [
            ([100, 105], [100, 300], "新进入"),
            ([105, 110], [200, 300], "同向再触发"),
            ([95, 100], [200, 300], "转向"),
            ([105, 105], [250, 100], "持续"),
            ([102, 105], [180, 180], "新进入"),
        ]:
            rows = series([100] * 12 + closes, [100] * 12 + volumes)
            item = assembly.evaluate(assembly.compile_rules({"volumeMove": params}), rows)["volumeMove"]
            self.assertTrue(item["matched"])
            self.assertEqual(boards.volume_signal_label(item, rows, params), label)
            if item["details"]["single"]["matched"]:
                self.assertEqual(boards.volume_signal_label(item, [], params), "前值未知")


class PerformanceTest(unittest.TestCase):
    def test_event_weighting_drawdowns_and_gaps(self):
        result = stats.path_result(series([100, 120, 90, 110]))
        self.assertAlmostEqual(result["returnPct"], 10)
        self.assertEqual(result["drawdown"], 25)
        paths = [stats.path_result(series([a] * 5 + [b])) for a, b in [(10, 12), (11, 12), (11.5, 11)]]
        summary = stats.summarize([dict(securityId="a", **p) for p in paths])
        self.assertEqual((summary["count"], summary["stocks"], summary["positive"]), (3, 1, 2))
        self.assertAlmostEqual(summary["mean"], 8.25, places=2)
        self.assertAlmostEqual(summary["median"], 9.09, places=2)
        summary = stats.summarize([dict(securityId="a", returnPct=0, drawdown=n) for n in [2, 3, 5, 8, 35]])
        self.assertEqual((summary["medianDrawdown"], summary["worstDrawdown"]), (5, 35))
        self.assertEqual(summary["positive"], 0)
        self.assertIsNone(stats.summarize([])["mean"])
        self.assertEqual(stats.path_result(series([100, None, 110]))["excluded"], "行情缺失")

    def test_repair_jump_and_reset(self):
        m = {k: dict(value=v) for k, v in dict(age=5, peakDate="a", lowDate="b", stage=1).items()}
        row = dict(matched=True, readings=dict(m, stage=dict(value=3)))
        self.assertEqual(stats.repair_progress(m, 2, 60, [(1, row)]), ("达到", 1))
        row["readings"]["lowDate"] = dict(value="c")
        self.assertEqual(stats.repair_progress(m, 3, 60, [(1, row)]), ("新低重置", None))
        self.assertEqual(stats.repair_progress(m, 3, 5, [(1, row)]), ("超期", None))
        self.assertEqual(stats.repair_progress(m, 3, 60, []), ("未结束", None))


class BoardTest(MonitoringTestBase):
    def test_short_history_is_separate_from_missing_bars_and_joins_automatically(self):
        self.import_codes(["000001", "600519"])
        self.refresh_market()
        # 一只只有上市以来的样本，另一只在窗口中间缺了一根日线。
        with self.core.storage.transaction() as conn:
            first = DAYS[-20].isoformat()
            conn.execute("DELETE FROM market_raw_bars WHERE security_id='000001.SZ' AND trade_date<?", (first,))
            conn.execute("UPDATE market_series SET first_date=?,row_count=20 WHERE security_id='000001.SZ'", (first,))
            conn.execute("DELETE FROM market_raw_bars WHERE security_id='600519.SH' AND trade_date=?",
                         (DAYS[-8].isoformat(),))
        worker = self.core.storage.connect_worker()
        self.addCleanup(worker.close)
        service = self.core.monitoring
        service._auto_check = True

        def close_day(day):
            self.clock.value = beijing(day + "T18:00:00+08:00")
            history.process(service, worker)

        early = DAYS[-7].isoformat()
        close_day(early)
        rules = ("steadyRise", "drawdownRepair")
        for key in rules:
            req = dict(ruleKey=key, targetDate=early)
            board = self.core.read(boards.BOARD, dict(req, slice="insufficient"))
            self.assertEqual([s["securityId"] for s in board["items"]], ["000001.SZ"])
            self.assertEqual(board["items"][0]["kind"], "样本不足")
            self.assertIn("14/20", board["items"][0]["reason"])
            self.assertEqual([g["securityId"] for g in board["gaps"]], ["600519.SH"])
            preview = self.core.read("monitoring.daily.hub", dict(req, op="previewRun"))
            self.assertEqual((preview["unknown"], preview["insufficient"]), (2, 1))
            for rule in rules:
                self.assertEqual(board["counts"][rule]["insufficient"], 1)
            gaps = self.core.read(boards.BOARD, dict(req, slice="unknown", version=1))
            self.assertEqual([s["securityId"] for s in gaps["items"]], ["600519.SH"])
            report = self.core.read(boards.STATISTICS, dict(req, period=1))
            self.assertEqual(report["groups"]["gaps"], {"行情缺失": [1]})
            self.assertEqual(report["groups"]["insufficient"]["样本不足"], [0])

        close_day(TARGET)
        for key in rules:
            req = dict(ruleKey=key, targetDate=TARGET)
            board = self.core.read(boards.BOARD, dict(req, slice="scope"))
            count = board["counts"][key]
            self.assertEqual((count["subjects"], count["evaluated"], count["insufficient"]), (2, 1, 0))
            self.assertIsNotNone(next(s for s in board["items"] if s["securityId"] == "000001.SZ")["matched"])
            self.assertFalse(self.core.read(boards.BOARD, dict(req, slice="insufficient"))["items"])
            prior = self.core.read(boards.BOARD, dict(req, targetDate=early, slice="insufficient"))
            self.assertEqual(prior["counts"][key]["insufficient"], 1)

    def test_observation_filter_uses_membership_on_each_day(self):
        self.import_codes(["000001", "600519"])
        self.observe("000001.SZ")
        self.refresh_market()
        self.observe("600519.SH")  # 截止日后才加入，不改变历史筛选。

        def samples(group, query=""):
            report = self.core.read(boards.STATISTICS, dict(
                ruleKey="volumeMove", targetDate=TARGET, period=1, version=1,
                filters=dict(group=group, query=query),
            ))
            return sorted(row["securityId"] for row in report["samples"])

        self.assertEqual(samples(""), ["000001.SZ", "600519.SH"])
        self.assertEqual(samples("@observed"), ["000001.SZ"])
        self.assertEqual(samples("@unobserved"), ["600519.SH"])
        self.assertEqual(samples(self.default_group()["groupId"]), ["000001.SZ"])
        self.assertEqual(samples("@observed", "600519"), [])
        self.assertFalse(boards.matches_group("@unobserved", None))

    def test_paged_replay_matches_full_report_and_can_release(self):
        import json
        from dailyscreen_plugin.core import CoreError
        self.import_codes(["000001", "600519"])
        self.refresh_market()
        query = dict(ruleKey="volumeMove", targetDate=TARGET, version=1, period=12)
        def read(**extra):
            return self.core.read(boards.STATISTICS, dict(query, paged=True, **extra))

        cursor = read()["cursor"]
        self.assertFalse(self.core.storage.connection.in_transaction)
        self.assertTrue(read(cursor=cursor, cancel=True)["cancelled"])
        with self.assertRaises(CoreError):
            read(cursor=cursor)
        page = read()
        cursor = page["cursor"]
        self.assertIn("progress", page)
        while "progress" in page:
            page = read(cursor=cursor)
        summary = json.loads(page["chunk"])
        original = self.core.read(boards.STATISTICS, query)
        self.assertEqual(summary["days"], original["days"])
        self.assertNotIn("samples", summary)
        row = read(cursor=cursor, indices=[0])["rows"][0]
        self.assertEqual(row, dict(original["samples"][0], event=None))
        with self.assertRaises(CoreError):
            read(cursor=cursor, indices=[0] * 51)

    def test_actual_replay_filter_and_cutoff(self):
        self.import_codes(["000001", "600519"])
        self.refresh_market()
        with self.core.storage.transaction() as conn:
            conn.execute("""UPDATE market_raw_bars SET close=22,volume_lots=3000
                         WHERE security_id='600519.SH' AND trade_date='2026-11-06'""")
        query = dict(ruleKey="volumeMove", targetDate=TARGET, start="2026-11-06")
        self.command(daily.RUN, dict(targetDate="2026-11-06"))
        self.command(daily.RUN, dict(targetDate=TARGET))
        current = dict(ruleKey="volumeMove", targetDate=TARGET, slice="changed", paged=True)
        self.assertIsNone(self.core.read(boards.BOARD, current)["changes"])
        report = self.core.read(boards.STATISTICS, query)
        self.assertEqual(sum(d.get("missing", False) for d in report["days"]), 4)
        self.assertEqual(report["stocks"], 1)
        self.assertEqual(len(report["repeat"]), 2)
        p = report["performance"][5]
        self.assertEqual((p["count"], p["excluded"]["未到期"]), (1, 1))
        first = p["samples"][0]
        self.assertEqual(first["pool"], 2)
        self.assertAlmostEqual(first["returnPct"], 100 * (21.3 / 22 - 1))
        self.assertAlmostEqual(
            first["benchmark"],
            (first["returnPct"] + 100 * (first_price(conn, TARGET) / first_price(conn, "2026-11-06") - 1))
            / 2,
        )
        self.assertEqual(
            report["groups"]["steadyRise"]["未重叠"],
            [d["changed"][0] for d in report["days"] if not d.get("missing")],
        )
        early = self.core.read(boards.STATISTICS, dict(query, targetDate="2026-11-12"))
        self.assertEqual(early["performance"][5]["excluded"], {"未到期": 1})
        self.assertIsNone(early["performance"][5]["median"])
        self.assertFalse(
            self.core.read(boards.STATISTICS, dict(query, filters={"state": "dismissed"}))["samples"]
        )
        self.command(parameters.APPLY, dict(expectedVersion=1, changes=dict(volumeMove=dict(multiple=8))))
        changes = self.core.read(boards.BOARD, current)["changes"]
        self.assertEqual(changes["removed"], ["600519.SH"])
        self.assertEqual(changes["added"], [])
        self.assertNotIn("changes", self.core.read(boards.BOARD, dict(current, version=1)))
        self.assertEqual(self.core.read(boards.BOARD, dict(current, slice="matched"))["changes"], changes)
        actual = self.core.read(boards.STATISTICS, query)
        self.assertEqual([d["version"] for d in actual["days"] if not d.get("missing")], [1, 2])
        replay = self.core.read(boards.STATISTICS, dict(query, version=2))
        self.assertFalse(replay["stocks"])
        self.assertFalse(any(d.get("missing") for d in replay["days"]))
        fixed = report["samples"][report["repeat"][-1]]["evaluationId"]
        board = self.core.read(
            boards.BOARD, dict(ruleKey="volumeMove", targetDate=TARGET, evaluationId=fixed)
        )
        self.assertEqual(len(board["items"][0]["chart"]), 15)
        self.assertEqual(board["meta"]["version"], 1)
        self.assertEqual(board["publishedDates"], ["2026-11-06", TARGET])
        self.assertIn("2026-11-12", board["dates"])
        self.assertNotIn("2026-11-08", board["dates"])
        self.remove_bars("2026-11-10", ["600519.SH"])
        corrected = self.core.read(boards.STATISTICS, query)
        self.assertEqual(corrected["performance"][5]["excluded"], {"行情缺失": 1})


def first_price(conn, day):
    return conn.execute(
        "SELECT close FROM market_raw_bars WHERE security_id='000001.SZ' AND trade_date=?", (day,)
    ).fetchone()[0]

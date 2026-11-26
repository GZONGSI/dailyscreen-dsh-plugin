"""工单 03 第二轮评审的评估正确性测试。

覆盖四类修复：补数后重评已发布但覆盖不足的日期、按规则实际使用的交易日检查
覆盖、R6 日历更正后的评估身份，以及提示「新增」判定与浏览证据摘要。
"""

from __future__ import annotations

import json
import sys
import unittest
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dailyscreen_plugin.market.models import Bar  # noqa: E402
from dailyscreen_plugin.monitoring import rules  # noqa: E402
from test_market_service import trade_days  # noqa: E402
from test_monitoring_service import (  # noqa: E402
    DAYS,
    TARGET,
    MonitoringTestBase,
    build_fixture,
    make_closes,
)


class EvaluationTestBase(MonitoringTestBase):
    """共享的测试数据操作；本身没有 test_ 方法，不单独运行。"""

    def disable_rules_except(self, keep: str) -> None:
        for rule_key in ("R1", "R2", "R3", "R5", "R6", "R9"):
            if rule_key == keep:
                continue
            self.command(
                "monitoring.rule.update",
                {"ruleKey": rule_key, "expectedVersion": 1, "enabled": False},
            )

    def delete_bar(self, security_id: str, day: str) -> None:
        with self.core.storage.transaction() as conn:
            conn.execute(
                "DELETE FROM market_raw_bars WHERE security_id = ? AND trade_date = ?",
                (security_id, day),
            )

    def result_row(
        self, rule_key: str, target: str, subject_id: str
    ) -> tuple[str, dict] | None:
        with self.core.storage.transaction(read_only=True) as conn:
            row = conn.execute(
                "SELECT r.data_status, r.coverage_json FROM monitor_results r"
                " JOIN monitor_evaluations e ON e.evaluation_id = r.evaluation_id"
                " WHERE e.rule_key = ? AND e.target_date = ? AND e.status = 'published'"
                " AND r.subject_id = ?",
                (rule_key, target, subject_id),
            ).fetchone()
        if row is None:
            return None
        return row["data_status"], json.loads(row["coverage_json"])


class PendingRepairReevaluationTest(EvaluationTestBase):
    def test_published_insufficient_day_is_rechecked_after_market_repair(self) -> None:
        """缺 11/12 日线时 11/12、11/13 都按数据不足发布；补数后两天都要重评。"""
        self.import_codes(["600519"])
        self.refresh_market()
        self.disable_rules_except("R3")
        self.delete_bar("600519.SH", "2026-11-12")
        for day in ("2026-11-09", "2026-11-10", "2026-11-11", "2026-11-12", TARGET):
            result = self.run_monitor(["R3"], target=day)
            evaluation = result["runs"][0]["evaluations"][0]
            expected = "insufficient" if day >= "2026-11-12" else "published"
            self.assertEqual(evaluation["status"], expected, day)
        status = self.core.read("monitoring.status")
        self.assertEqual(status["pendingDates"], [])

        broken = self.result_row("R3", "2026-11-12", "600519.SH")
        self.assertIsNotNone(broken)
        self.assertEqual(broken[0], "insufficient")
        latest_broken = self.result_row("R3", TARGET, "600519.SH")
        self.assertIsNotNone(latest_broken)
        self.assertEqual(latest_broken[0], "insufficient")

        # 补回 11/12 日线（成为放量上涨样本）并推进行情签名。
        closes = make_closes()
        closes["600519.SH"][-2] = 21.0
        build_fixture(
            self.fixture,
            closes,
            volumes={"600519.SH": {len(DAYS) - 2: 3000.0}},
        )
        self.force_refresh(["600519.SH"])

        # 状态页的待评估说明与后台检查使用同一份到期计划。
        status = self.core.read("monitoring.status")
        self.assertIn("2026-11-12", status["pendingDates"])
        self.assertIn(TARGET, status["pendingDates"])

        result = self.core.monitoring.check_due()
        self.assertIsNotNone(result)
        self.assertIn("2026-11-12", result["targetDates"])
        self.assertIn(TARGET, result["targetDates"])

        hits = self.core.read("monitoring.hits", {"date": "2026-11-12", "ruleKey": "R3"})
        row = next(hit for hit in hits["hits"] if hit["subjectId"] == "600519.SH")
        self.assertEqual(row["direction"], "up")
        self.assertGreaterEqual(row["evidence"][0]["measurements"]["volumeRatio"], 1.8)
        self.assertEqual(row["evidence"][0]["dataStatus"], "evaluated")
        self.assertEqual(row["evidence"][0]["coverage"]["barsBefore"], 5)

    def test_insufficient_day_is_not_rechecked_without_new_market_signature(self) -> None:
        """签名没变时不重复扫描/重算覆盖不足的日期。"""
        self.import_codes(["600519"])
        self.refresh_market()
        self.disable_rules_except("R3")
        self.delete_bar("600519.SH", "2026-11-12")
        for day in ("2026-11-09", "2026-11-10", "2026-11-11", "2026-11-12", TARGET):
            self.run_monitor(["R3"], target=day)

        # 另一只证券完成首次行情更新：签名变化，最近的不足日期先重评一次。
        self.import_codes(["000001"])
        self.force_refresh(["000001.SZ"])
        first = self.core.monitoring.check_due()
        self.assertIsNotNone(first)
        self.assertIn("2026-11-12", first["targetDates"])
        self.assertEqual(self.result_row("R3", "2026-11-12", "600519.SH")[0], "insufficient")
        # 同一签名下再检查：没有待补日期，不重复扫描。
        self.assertIsNone(self.core.monitoring.check_due())


class RequiredTradeDateCoverageTest(EvaluationTestBase):
    def test_r3_missing_middle_day_is_insufficient_until_repaired(self) -> None:
        self.import_codes(["600519"])
        self.refresh_market()
        self.delete_bar("600519.SH", "2026-11-12")

        self.run_monitor(["R3"], target=TARGET)
        broken = self.result_row("R3", TARGET, "600519.SH")
        self.assertIsNotNone(broken)
        self.assertEqual(broken[0], "insufficient")
        self.assertIn("2026-11-12", broken[1]["missingDates"])
        self.assertEqual(broken[1]["requiredDays"], 6)
        hits = self.core.read("monitoring.hits", {"date": TARGET, "ruleKey": "R3"})
        self.assertEqual(hits["emptyReason"], "insufficient-coverage")

        # 补齐后不再用更早的日线凑五根窗口。
        build_fixture(self.fixture, make_closes())
        self.force_refresh(["600519.SH"])
        self.run_monitor(["R3"], target=TARGET)
        hit = self.core.read("monitoring.hits", {"date": TARGET, "ruleKey": "R3"})["hits"][0]
        self.assertEqual(hit["subjectId"], "600519.SH")
        self.assertEqual(hit["direction"], "up")

    def test_r2_r5_r9_missing_window_day_is_insufficient(self) -> None:
        self.import_codes(["000001", "600000", "600519", "300750", "002594"])
        self.refresh_market()
        cases = (
            ("R2", "600519.SH", "2026-10-30"),
            ("R5", "002594.SZ", "2026-10-30"),
            ("R9", "600000.SH", "2026-09-15"),
        )
        for _rule_key, security_id, day in cases:
            self.delete_bar(security_id, day)

        for rule_key, security_id, day in cases:
            self.run_monitor([rule_key], target=TARGET)
            row = self.result_row(rule_key, TARGET, security_id)
            self.assertIsNotNone(row, (rule_key, security_id))
            self.assertEqual(row[0], "insufficient", (rule_key, security_id))
            self.assertIn(day, row[1]["missingDates"], (rule_key, security_id))
            self.assertIsNone(
                next(
                    (
                        hit
                        for hit in self.core.read(
                            "monitoring.hits", {"date": TARGET, "ruleKey": rule_key}
                        )["hits"]
                        if hit["subjectId"] == security_id
                    ),
                    None,
                ),
                f"{rule_key} 缺少窗口内交易日时不能发布命中",
            )

    def test_r1_missing_day_between_selection_and_target_is_insufficient(self) -> None:
        self.prepare_r1()
        self.delete_bar("000001.SZ", "2026-10-15")
        self.run_monitor(["R1"], target=TARGET)
        row = self.result_row("R1", TARGET, "000001.SZ")
        self.assertIsNotNone(row)
        self.assertEqual(row[0], "insufficient")
        self.assertIn("2026-10-15", row[1]["missingDates"])


class RuleRequiredDatesTest(unittest.TestCase):
    @staticmethod
    def bars(values: list[float]) -> list[Bar]:
        days = trade_days(date(2025, 7, 1), date(2026, 11, 13))[-len(values):]
        return [
            Bar(
                security_id="000001.SZ",
                trade_date=day,
                open=value - 0.1,
                high=value + 0.1,
                low=value - 0.2,
                close=value,
                volume_lots=1000.0,
                amount_yuan=None,
            )
            for day, value in zip(days, values)
        ]

    def test_required_dates_are_enforced_even_with_enough_bars(self) -> None:
        bars = self.bars([10.0] * 21 + [10.5])
        required = [item.trade_date for item in bars[-21:]]
        hit = rules.evaluate_r2(
            bars=bars,
            target=bars[-1].trade_date,
            params={"window": 20},
            required_dates=required,
        )
        self.assertTrue(hit["matched"])
        # 缺中间一天但有更早的日线补足 20 根：必须判数据不足，不能凑窗口。
        missing = bars[-2].trade_date
        gapped = [item for item in bars if item.trade_date != missing]
        gap = rules.evaluate_r2(
            bars=gapped,
            target=gapped[-1].trade_date,
            params={"window": 20},
            required_dates=required,
        )
        self.assertEqual(gap["dataStatus"], "insufficient")
        self.assertIn(missing.isoformat(), gap["coverage"]["missingDates"])


class R6CalendarIdentityTest(EvaluationTestBase):
    def test_calendar_correction_publishes_new_identity_and_keeps_review(self) -> None:
        self.import_codes(["000001", "600519"])
        self.dismiss("000001.SZ")
        self.observe("600519.SH")
        group = self.default_group()
        self.add_membership("000001.SZ", group["groupId"])
        self.refresh_market()
        self.command(
            "monitoring.rule.update",
            {
                "ruleKey": "R6",
                "expectedVersion": 1,
                "params": {"minCoverage": 2, "upMedianPct": 0.2, "downMedianPct": -0.2},
            },
        )
        first = self.run_monitor(["R6"])["runs"][0]["evaluations"][0]
        self.assertEqual(first["status"], "published")
        first_hit = self.core.read(
            "monitoring.hit",
            {"date": TARGET, "subjectKind": "group", "subjectId": group["groupId"]},
        )
        old_start = first_hit["evidence"][0]["measurements"]["windowStart"]
        self.assertEqual(old_start, DAYS[-6].isoformat())
        result_id = first_hit["evidence"][0]["resultId"]
        review = self.command(
            "monitoring.review.save",
            {
                "startDate": TARGET,
                "endDate": TARGET,
                "label": "日历更正前",
                "resultIds": [result_id],
            },
        )
        self.assertEqual(review["review"]["resultCount"], 1)

        # 日历更正：11/12 实际休市，从本地交易日历移除；窗口起点随之前移。
        with self.core.storage.transaction() as conn:
            conn.execute(
                "DELETE FROM market_calendar_days WHERE trade_date = '2026-11-12'"
            )
        second = self.run_monitor(["R6"])["runs"][0]["evaluations"][0]
        self.assertNotEqual(second["evaluationId"], first["evaluationId"])
        self.assertEqual(second["status"], "published")

        new_hit = self.core.read(
            "monitoring.hit",
            {"date": TARGET, "subjectKind": "group", "subjectId": group["groupId"]},
        )
        evidence = new_hit["evidence"][0]
        self.assertEqual(evidence["evaluationId"], second["evaluationId"])
        self.assertEqual(evidence["measurements"]["windowStart"], "2026-11-05")
        self.assertEqual(evidence["coverage"]["windowStart"], "2026-11-05")
        # 旧复盘仍按固定结果 ID 读回旧窗口。
        readback = self.core.read(
            "monitoring.review", {"reviewId": review["review"]["reviewId"]}
        )
        self.assertEqual(
            readback["results"][0]["evidence"][0]["measurements"]["windowStart"],
            old_start,
        )


class NewHitEvidenceTest(EvaluationTestBase):
    def test_same_direction_next_day_is_not_new(self) -> None:
        self.import_codes(["000001"])
        self.refresh_market()
        self.run_monitor(["R2"], target="2026-11-12")
        day1 = self.core.read(
            "monitoring.hits", {"date": "2026-11-12", "ruleKey": "R2"}
        )["hits"][0]
        self.assertTrue(day1["isNew"])
        self.assertIn("R2", day1["newRuleKeys"])

        self.run_monitor(["R2"], target=TARGET)
        day2 = self.core.read(
            "monitoring.hits", {"date": TARGET, "ruleKey": "R2"}
        )["hits"][0]
        self.assertEqual(day2["direction"], "up")
        self.assertFalse(day2["isNew"])
        self.assertEqual(day2["newRuleKeys"], [])

    def test_direction_change_is_new_and_names_the_rule(self) -> None:
        closes = make_closes()
        closes["600000.SH"] = [10.0] * len(DAYS)
        closes["600000.SH"][-2] = 11.5
        closes["600000.SH"][-1] = 8.5
        build_fixture(self.fixture, closes)
        self.import_codes(["600000"])
        self.refresh_market()
        self.run_monitor(["R2"], target="2026-11-12")
        day1 = self.core.read(
            "monitoring.hits", {"date": "2026-11-12", "ruleKey": "R2"}
        )["hits"][0]
        self.assertEqual(day1["direction"], "up")
        self.assertTrue(day1["isNew"])

        self.run_monitor(["R2"], target=TARGET)
        day2 = self.core.read(
            "monitoring.hits", {"date": TARGET, "ruleKey": "R2"}
        )["hits"][0]
        self.assertEqual(day2["direction"], "down")
        self.assertTrue(day2["isNew"])
        self.assertEqual(day2["newRuleKeys"], ["R2"])

    def test_viewed_hit_becomes_new_when_repair_adds_a_reason(self) -> None:
        closes = make_closes()
        closes["600519.SH"] = [20.0] * len(DAYS)
        closes["600519.SH"][-2] = 20.5
        closes["600519.SH"][-1] = 21.3
        build_fixture(
            self.fixture,
            closes,
            volumes={"600519.SH": {len(DAYS) - 1: 1000.0}},
        )
        self.import_codes(["600519"])
        self.refresh_market()
        # 前一日先命中 R2（同向），目标日 R2 继续命中、R3 尚未命中。
        self.run_monitor(["R2", "R3"], target="2026-11-12")
        self.run_monitor(["R2", "R3"], target=TARGET)
        before = self.core.read("monitoring.hits", {"date": TARGET})["hits"][0]
        self.assertEqual(before["ruleKeys"], ["R2"])

        viewed = self.command(
            "monitoring.hit.view",
            {"targetDate": TARGET, "subjectKind": "security", "subjectId": "600519.SH"},
        )
        self.assertTrue(viewed["evidenceDigest"])
        read = self.core.read("monitoring.hits", {"date": TARGET})["hits"][0]
        self.assertFalse(read["isNew"])
        self.assertEqual(read["newRuleKeys"], [])

        # 补数：目标日成交量恢复，R3 变成新命中，即使已浏览也重新标新。
        build_fixture(self.fixture, closes)
        self.force_refresh(["600519.SH"])
        self.run_monitor(["R2", "R3"], target=TARGET)
        after = self.core.read("monitoring.hits", {"date": TARGET})["hits"][0]
        self.assertEqual(after["ruleKeys"], ["R2", "R3"])
        self.assertTrue(after["isNew"])
        self.assertEqual(after["newRuleKeys"], ["R3"])

        # 重新浏览后恢复已读；同一证据重跑保持已读。
        self.command(
            "monitoring.hit.view",
            {"targetDate": TARGET, "subjectKind": "security", "subjectId": "600519.SH"},
        )
        final = self.core.read("monitoring.hits", {"date": TARGET})["hits"][0]
        self.assertFalse(final["isNew"])
        self.assertEqual(final["newRuleKeys"], [])
        self.run_monitor(["R2", "R3"], target=TARGET)
        again = self.core.read("monitoring.hits", {"date": TARGET})["hits"][0]
        self.assertFalse(again["isNew"])
        self.assertEqual(again["newRuleKeys"], [])

    def test_viewed_hit_stays_read_when_only_measurements_change(self) -> None:
        """证据摘要不含测量值：补数只改成交量时保持已浏览。"""
        self.import_codes(["600519"])
        self.refresh_market()
        self.run_monitor(["R3"], target=TARGET)
        before = self.core.read("monitoring.hits", {"date": TARGET})["hits"][0]
        self.assertEqual(before["direction"], "up")
        self.assertEqual(before["evidence"][0]["measurements"]["volumeLots"], 3000.0)
        self.command(
            "monitoring.hit.view",
            {"targetDate": TARGET, "subjectKind": "security", "subjectId": "600519.SH"},
        )
        with self.core.storage.transaction() as conn:
            conn.execute(
                "UPDATE market_raw_bars SET volume_lots = 4000.0"
                " WHERE security_id = '600519.SH' AND trade_date = ?",
                (TARGET,),
            )
        self.run_monitor(["R3"], target=TARGET)
        after = self.core.read("monitoring.hits", {"date": TARGET})["hits"][0]
        self.assertEqual(after["direction"], "up")
        self.assertEqual(after["evidence"][0]["measurements"]["volumeLots"], 4000.0)
        self.assertFalse(after["isNew"])
        self.assertEqual(after["newRuleKeys"], [])


if __name__ == "__main__":
    unittest.main()

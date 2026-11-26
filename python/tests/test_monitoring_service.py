"""监控规则、评估发布、提示浏览、周期复盘与组内星标的行为测试。

行情全部来自固定样本来源（加载在 Market 正式读取视图之后）；评估通过正式命令
入口执行，期望值取手写字面量。R1 使用「9 月 1 日入选、11 月 13 日评估」的窗口
样本；R2/R3/R5/R9 另用精确构造的边界样本，R6 用固定成员与后续成员改动验证。
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
import uuid
from datetime import date, datetime, timedelta
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dailyscreen_plugin import protocol  # noqa: E402
from dailyscreen_plugin.core import Core, CoreError  # noqa: E402
from dailyscreen_plugin.market.models import Bar  # noqa: E402
from dailyscreen_plugin.monitoring import models as monitoring_models  # noqa: E402
from dailyscreen_plugin.monitoring import rules  # noqa: E402
from dailyscreen_plugin.monitoring import store as monitoring_store  # noqa: E402
from dailyscreen_plugin.securities import Security, SecurityCatalog  # noqa: E402
from dailyscreen_plugin.timekit import BEIJING  # noqa: E402
from test_classification_service import beijing, stage  # noqa: E402
from test_market_service import month_payload, trade_days  # noqa: E402

SECURITIES = [
    Security("000001.SZ", "000001", "SZ", "main", "平安银行"),
    Security("600000.SH", "600000", "SH", "main", "浦发银行"),
    Security("600519.SH", "600519", "SH", "main", "贵州茅台"),
    Security("300750.SZ", "300750", "SZ", "chinext", "宁德时代"),
    Security("002594.SZ", "002594", "SZ", "main", "比亚迪"),
]
CATALOG = SecurityCatalog(SECURITIES)
DAYS = trade_days(date(2026, 1, 5), date(2026, 11, 13))
INDEX = {day: position for position, day in enumerate(DAYS)}
TARGET = "2026-11-13"


def linear(base: float, step: float) -> list[float]:
    return [round(base + position * step, 2) for position in range(len(DAYS))]


def make_closes() -> dict[str, list[float]]:
    """五只股票的精确收盘序列：覆盖 R1 命中/未命中、R2+R3 合并、R5、R9。"""
    closes = {
        "000001.SZ": linear(10.0, 0.05),
        "600519.SH": [20.0] * len(DAYS),
        "600000.SH": [10.0] * len(DAYS),
        "300750.SZ": [],
        "002594.SZ": [],
    }
    # 600519：目标日放量跳空，同时创 20 日新高（R2）与放量上涨（R3）。
    closes["600519.SH"][-1] = 21.3
    # 600000：长期窄幅波动后目标日突破布林上轨（R9）。
    closes["600000.SH"][-1] = 12.0
    # 300750：入选后先涨到 40，再回撤到 36（R1 因回撤超过 6% 不命中）。
    for position in range(len(DAYS)):
        if position <= 200:
            value = 30.0 + position * 0.05
        else:
            value = 40.0 - (position - 200) * (4.0 / (len(DAYS) - 1 - 200))
        closes["300750.SZ"].append(round(value, 2))
    # 002594：评估日前 20 个交易日内先见阶段高点 100，回撤到 88，目标日修复到 95。
    peak_position = len(DAYS) - 21
    for position in range(len(DAYS)):
        if position < peak_position:
            value = 70.0 + position * (30.0 / peak_position)
        elif position == peak_position:
            value = 100.0
        elif position < len(DAYS) - 1:
            value = 88.0
        else:
            value = 95.0
        closes["002594.SZ"].append(round(value, 2))
    return closes


def build_fixture(path: Path, closes: dict[str, list[float]]) -> None:
    series = {}
    for security_id, values in closes.items():
        rows = []
        for position, day in enumerate(DAYS):
            close = values[position]
            volume = 1000.0
            if security_id == "600519.SH" and position == len(DAYS) - 1:
                volume = 3000.0
            if security_id == "002594.SZ" and position == len(DAYS) - 1:
                volume = 2500.0
            rows.append(
                {
                    "date": day.isoformat(),
                    "open": round(close - 0.05, 2),
                    "high": round(close + 0.1, 2),
                    "low": round(close - 0.1, 2),
                    "close": close,
                    "volumeLots": volume,
                    "amountYuan": 1_000_000 + position * 1000,
                }
            )
        series[security_id] = {
            "source": "tdx.raw+sina.qfq-factor",
            "bars": rows,
            "factors": [{"date": "2016-01-01", "factor": 1.0}],
            "turnover": [
                {"date": item["date"], "pct": 1.0 + (position % 5) * 0.1}
                for position, item in enumerate(rows)
            ],
        }
    payload = {
        "source": "fixture.market",
        "series": series,
        "calendarMonths": {
            f"2026-{month:02d}": month_payload(2026, month) for month in range(1, 12)
        },
        "suspensions": [],
    }
    path.write_text(__import__("json").dumps(payload, ensure_ascii=False), encoding="utf-8")


class Clock:
    def __init__(self, value: datetime) -> None:
        self.value = value

    def __call__(self) -> datetime:
        return self.value


class MonitoringTestBase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        root = Path(self._tmp.name)
        self.data_dir = root / "data"
        self.fixture = root / "market-fixture.json"
        build_fixture(self.fixture, make_closes())
        self.clock = Clock(beijing("2026-09-01T09:00:00+08:00"))
        self.core = Core(
            self.data_dir,
            clock=self.clock,
            catalog=CATALOG,
            market_fixture=self.fixture,
            market_run_inline=True,
            monitoring_auto=False,
        )
        self.addCleanup(self._close)

    def _close(self) -> None:
        self.core.close()

    def command(self, name: str, payload: dict, request_id: str | None = None) -> dict:
        return self.core.execute(
            request_id or f"mon-{uuid.uuid4().hex[:10]}",
            "web-panel",
            {"name": name, "input": payload},
        )["result"]

    def import_codes(self, codes: list[str]) -> dict:
        content = "代码\n" + "".join(f"{code}\n" for code in codes)
        staging = stage(self.core, content)
        return self.command(
            "import.submit",
            {"sources": [{"kind": "csv", "name": "watchlist.csv", "stagingId": staging}]},
        )

    def dismiss(self, security_id: str) -> None:
        candidate = self.core.read("candidate.detail", {"candidateId": security_id})
        self.command(
            "candidate.act",
            {
                "action": "dismiss",
                "items": [{"candidateId": security_id, "expectedRevision": candidate["revision"]}],
            },
        )

    def later(self, security_id: str) -> None:
        candidate = self.core.read("candidate.detail", {"candidateId": security_id})
        self.command(
            "candidate.act",
            {
                "action": "later",
                "items": [{"candidateId": security_id, "expectedRevision": candidate["revision"]}],
            },
        )

    def default_group(self) -> dict:
        return self.core.read("observation.groups")["groups"][0]

    def observe(self, security_id: str, group_id: str | None = None) -> dict:
        groups = self.core.read("observation.groups")["groups"]
        group = next((row for row in groups if row["groupId"] == group_id), groups[0])
        candidate = self.core.read("candidate.detail", {"candidateId": security_id})
        return self.command(
            "observation.observe",
            {
                "candidateId": security_id,
                "groupIds": [group["groupId"]],
                "expectedRevision": candidate["revision"],
                "expectedGroups": [{"groupId": group["groupId"], "revision": group["revision"]}],
            },
        )

    def add_membership(self, security_id: str, group_id: str) -> dict:
        group = next(
            row for row in self.core.read("observation.groups")["groups"] if row["groupId"] == group_id
        )
        return self.command(
            "observation.membership.save",
            {
                "securityId": security_id,
                "groupIds": [group_id],
                "expectedGroups": [{"groupId": group_id, "revision": group["revision"]}],
            },
        )

    def refresh_market(self) -> None:
        self.clock.value = beijing("2026-11-16T09:00:00+08:00")
        result = self.command("market.refresh", {"mode": "manual"})
        self.assertEqual(result["status"], "started")
        run = self.core.read("market.update", {"runId": result["runId"]})["run"]
        self.assertEqual(run["status"], "success", run.get("message"))

    def force_refresh(self, security_ids: list[str]) -> None:
        """单股强制重取：用于模拟补数/更正后发布新序列（manual 只补缺口）。"""
        self.clock.value = beijing("2026-11-16T09:00:00+08:00")
        for security_id in security_ids:
            result = self.command(
                "market.refresh", {"mode": "single", "securityId": security_id}
            )
            self.assertEqual(result["status"], "started")
            run = self.core.read("market.update", {"runId": result["runId"]})["run"]
            self.assertEqual(run["status"], "success", run.get("message"))

    def run_monitor(self, rule_keys: list[str] | None = None, target: str = TARGET) -> dict:
        payload: dict = {"targetDate": target}
        if rule_keys is not None:
            payload["ruleKeys"] = rule_keys
        return self.command("monitoring.run", payload)

    def hits(self, **payload) -> dict:
        return self.core.read("monitoring.hits", {"date": TARGET, **payload})

    def prepare_r1(self) -> None:
        self.import_codes(["000001", "600000", "600519", "300750", "002594"])
        self.dismiss("000001.SZ")
        self.later("300750.SZ")
        self.observe("600519.SH")
        self.refresh_market()


class R1PipelineTest(MonitoringTestBase):
    def test_r1_publishes_scope_coverage_and_reuses_same_identity(self) -> None:
        self.prepare_r1()
        result = self.run_monitor(["R1"])
        self.assertEqual(result["status"], "evaluated")
        evaluation = result["runs"][0]["evaluations"][0]
        self.assertEqual(evaluation["status"], "published")
        self.assertEqual(evaluation["ruleVersion"], 1)
        # 范围只含当时暂不关注 / 稍后处理的入选股票；观察中与待归类的证券不在范围。
        self.assertEqual(evaluation["subjects"], 2)
        self.assertEqual(evaluation["evaluable"], 2)
        self.assertEqual(evaluation["matched"], 1)

        hits = self.hits(ruleKey="R1")
        self.assertEqual(hits["total"], 1)
        hit = hits["hits"][0]
        self.assertEqual(hit["subjectId"], "000001.SZ")
        self.assertEqual(hit["direction"], "up")
        evidence = hit["evidence"][0]
        self.assertEqual(evidence["ruleKey"], "R1")
        self.assertGreaterEqual(evidence["measurements"]["returnPct"], 5.0)
        self.assertLessEqual(evidence["measurements"]["maxDrawdownPct"], 6.0)
        self.assertEqual(evidence["measurements"]["baselineDate"], "2026-09-01")
        self.assertEqual(evidence["coverage"]["barsUsed"], INDEX[date(2026, 11, 13)] - INDEX[date(2026, 9, 1)] + 1)

        # 同一依据重跑读回已有结果，不重复发布。
        again = self.run_monitor(["R1"])
        self.assertEqual(again["status"], "up-to-date")
        self.assertEqual(again["runs"][0]["evaluations"][0]["status"], "reused")
        self.assertEqual(again["runs"][0]["evaluations"][0]["evaluationId"], evaluation["evaluationId"])

        # 打开提示记录已浏览；提示仍留在原评估日列表。
        viewed = self.command(
            "monitoring.hit.view",
            {"targetDate": TARGET, "subjectKind": "security", "subjectId": "000001.SZ"},
        )
        self.assertTrue(viewed["viewedAt"])
        after = self.hits()
        self.assertEqual(after["hits"][0]["viewedAt"], viewed["viewedAt"])
        self.assertFalse(after["hits"][0]["isNew"])
        only_new = self.hits(includeViewed=False)
        self.assertEqual(only_new["total"], 0)

        detail = self.core.read(
            "monitoring.hit",
            {"date": TARGET, "subjectKind": "security", "subjectId": "000001.SZ"},
        )
        self.assertEqual(detail["market"]["latestDate"], TARGET)
        self.assertEqual(detail["market"]["adjust"], "qfq")
        self.assertEqual(detail["evidence"][0]["ruleVersion"], 1)

    def test_reused_superseded_evaluation_is_republished_after_data_revert(self) -> None:
        self.prepare_r1()
        first = self.run_monitor(["R1"])["runs"][0]["evaluations"][0]
        self.assertEqual(first["status"], "published")
        review = self.command(
            "monitoring.review.save",
            {"startDate": "2026-09-01", "endDate": TARGET, "ruleKey": "R1", "label": "回退前"},
        )
        self.assertEqual(review["review"]["resultCount"], 1)

        # 更正 300750 的行情后同日发布 B，A 被标为 superseded。
        corrected = make_closes()
        corrected["300750.SZ"] = linear(30.0, 0.05)
        build_fixture(self.fixture, corrected)
        self.force_refresh(["300750.SZ"])
        second = self.run_monitor(["R1"])["runs"][0]["evaluations"][0]
        self.assertEqual(second["status"], "published")
        self.assertNotEqual(second["evaluationId"], first["evaluationId"])

        # 再回退到 A 的输入：同一身份命中 superseded 的 A，A 恢复发布、B 降级。
        build_fixture(self.fixture, make_closes())
        self.force_refresh(["300750.SZ"])
        third = self.run_monitor(["R1"])["runs"][0]["evaluations"][0]
        self.assertEqual(third["status"], "reused")
        self.assertEqual(third["evaluationId"], first["evaluationId"])
        with self.core.storage.transaction(read_only=True) as conn:
            rows = conn.execute(
                "SELECT evaluation_id, status, superseded_by FROM monitor_evaluations"
                " WHERE rule_key = 'R1' AND target_date = ?",
                (TARGET,),
            ).fetchall()
        statuses = {row["evaluation_id"]: (row["status"], row["superseded_by"]) for row in rows}
        self.assertEqual(statuses[first["evaluationId"]], ("published", None))
        self.assertEqual(statuses[second["evaluationId"]], ("superseded", first["evaluationId"]))

        # 工作台按恢复后的 A 展示依据；旧复盘仍读回 A 的原值。
        hits = self.hits(ruleKey="R1")
        self.assertEqual(
            {item["evidence"][0]["evaluationId"] for item in hits["hits"]},
            {first["evaluationId"]},
        )
        readback = self.core.read("monitoring.review", {"reviewId": review["review"]["reviewId"]})
        self.assertEqual(readback["results"][0]["evidence"][0]["evaluationId"], first["evaluationId"])
        self.assertEqual(readback["review"]["resultCount"], 1)

    def test_empty_scope_publishes_empty_evaluation_and_is_not_pending(self) -> None:
        # 有行情，但待归类候选不在 R1 默认范围；其余规则停用，范围为空。
        self.import_codes(["000001"])
        self.refresh_market()
        for rule_key in ("R2", "R3", "R5", "R6", "R9"):
            self.command(
                "monitoring.rule.update",
                {"ruleKey": rule_key, "expectedVersion": 1, "enabled": False},
            )
        result = self.run_monitor()
        evaluations = result["runs"][0]["evaluations"]
        self.assertEqual([item["ruleKey"] for item in evaluations], ["R1"])
        r1 = evaluations[0]
        self.assertEqual(r1["status"], "insufficient")
        self.assertEqual(r1["subjects"], 0)
        self.assertEqual(r1["evaluable"], 0)

        hits = self.hits()
        self.assertEqual(hits["date"], TARGET)
        self.assertEqual(hits["total"], 0)
        self.assertEqual(hits["emptyReason"], "insufficient-coverage")
        status = self.core.read("monitoring.status")
        self.assertIn(TARGET, status["evaluatedDates"])
        self.assertNotIn(TARGET, status["pendingDates"])
        with self.core.storage.transaction(read_only=True) as conn:
            row = conn.execute(
                "SELECT coverage_json FROM monitor_evaluations"
                " WHERE rule_key = 'R1' AND target_date = ?",
                (TARGET,),
            ).fetchone()
        coverage = json.loads(row["coverage_json"])
        self.assertIn("没有可评估对象", coverage["scopeNote"])

    def test_review_readback_keeps_one_row_per_evaluation_day(self) -> None:
        self.prepare_r1()
        # 连续两个评估日都命中同一只证券：复盘读回必须按日各出一行。
        for target in ("2026-11-12", TARGET):
            result = self.run_monitor(["R1"], target=target)
            self.assertEqual(result["status"], "evaluated", target)
        review = self.command(
            "monitoring.review.save",
            {"startDate": "2026-11-01", "endDate": TARGET, "ruleKey": "R1", "label": "跨日复盘"},
        )
        readback = self.core.read("monitoring.review", {"reviewId": review["review"]["reviewId"]})
        results = readback["results"]
        self.assertEqual(len(results), 2)
        self.assertEqual({row["targetDate"] for row in results}, {"2026-11-12", TARGET})
        self.assertTrue(all(row["subjectId"] == "000001.SZ" for row in results))
        self.assertTrue(all(row["isNew"] is False for row in results))
        self.assertEqual(review["review"]["resultCount"], 2)

    def test_r1_unknown_classification_evidence_is_marked_unknown(self) -> None:
        self.import_codes(["000001"])
        # 模拟旧库迁移：有修订但没有处理记录，无法重建评估当时的状态。
        with self.core.storage.transaction() as conn:
            conn.execute(
                "UPDATE candidates SET revision = 3, state = 'dismissed',"
                " first_seen_at = '2026-08-20T00:00:00.000Z' WHERE security_id = '000001.SZ'"
            )
        self.refresh_market()
        result = self.run_monitor(["R1"])
        evaluation = result["runs"][0]["evaluations"][0]
        self.assertEqual(evaluation["subjects"], 1)
        self.assertEqual(evaluation["evaluable"], 0)
        with self.core.storage.transaction(read_only=True) as conn:
            row = conn.execute(
                "SELECT data_status, reasons_json FROM monitor_results"
            ).fetchone()
        self.assertEqual(row["data_status"], "unknown")
        self.assertIn("缺少评估时", row["reasons_json"])

    def test_empty_hits_distinguishes_no_hits_and_insufficient_coverage(self) -> None:
        status = self.core.read("monitoring.status")
        self.assertIsNone(status["latestEvaluatedDate"])
        empty = self.hits()
        self.assertEqual(empty["emptyReason"], "no-evaluation")
        self.import_codes(["000001", "300750"])
        self.dismiss("000001.SZ")
        self.later("300750.SZ")
        self.refresh_market()
        self.run_monitor(["R1"])
        result = self.hits(ruleKey="R1")
        self.assertIsNone(result["emptyReason"], result)
        # 用一个没有行情资产的规则范围构造覆盖不足：R6 没有观察组。
        r6 = self.run_monitor(["R6"])
        self.assertEqual(r6["runs"][0]["evaluations"][0]["status"], "insufficient")
        r6_hits = self.hits(ruleKey="R6")
        self.assertEqual(r6_hits["total"], 0)
        self.assertEqual(r6_hits["emptyReason"], "insufficient-coverage")


class RuleVersionReviewTest(MonitoringTestBase):
    def test_rule_version_and_new_result_keep_saved_review_readable(self) -> None:
        self.prepare_r1()
        first = self.run_monitor(["R1"])
        review = self.command(
            "monitoring.review.save",
            {"startDate": "2026-09-01", "endDate": TARGET, "ruleKey": "R1", "label": "首次复盘"},
        )
        self.assertEqual(review["review"]["resultCount"], 1)
        self.assertEqual(review["review"]["summary"]["rules"][0]["ruleVersion"], 1)

        # 版本化调整：窗口与阈值生成第 2 版；过期版本被拒绝。
        with self.assertRaises(CoreError) as caught:
            self.command(
                "monitoring.rule.update",
                {"ruleKey": "R1", "expectedVersion": 99, "params": {"window": 5}},
            )
        self.assertEqual(caught.exception.code, protocol.ERR_STATE_CONFLICT)
        update = self.command(
            "monitoring.rule.update",
            {
                "ruleKey": "R1",
                "expectedVersion": 1,
                "params": {"window": 5, "minReturnPct": 4.0},
                "note": "真实批次校准",
            },
        )
        self.assertEqual(update["rule"]["version"], 2)
        self.assertEqual(update["before"]["version"], 1)

        # 数据更正后按新版本重评：归入原评估交易日，旧发布 superseded。
        closes = make_closes()
        closes["300750.SZ"] = linear(30.0, 0.05)
        build_fixture(self.fixture, closes)
        self.force_refresh(["300750.SZ"])
        second = self.run_monitor(["R1"])
        evaluation = second["runs"][0]["evaluations"][0]
        self.assertEqual(evaluation["ruleVersion"], 2)
        self.assertEqual(evaluation["status"], "published")
        self.assertEqual(evaluation["targetDate"], TARGET)
        self.assertGreaterEqual(evaluation["matched"], 2)

        # 旧复盘仍按固定结果 ID 读回原版。
        readback = self.core.read("monitoring.review", {"reviewId": review["review"]["reviewId"]})
        self.assertEqual(readback["review"]["resultCount"], 1)
        self.assertEqual(readback["results"][0]["evidence"][0]["ruleVersion"], 1)
        self.assertEqual(readback["results"][0]["subjectId"], "000001.SZ")

        # 新发起的结果使用最新有效版本；同一日期只保留一条 published 评估。
        latest = self.hits(ruleKey="R1")
        self.assertEqual({item["evidence"][0]["ruleVersion"] for item in latest["hits"]}, {2})
        with self.core.storage.transaction(read_only=True) as conn:
            published = conn.execute(
                "SELECT COUNT(*) AS n FROM monitor_evaluations"
                " WHERE rule_key = 'R1' AND target_date = ? AND status = 'published'",
                (TARGET,),
            ).fetchone()["n"]
        self.assertEqual(published, 1)


class ReviewResultIdsTest(MonitoringTestBase):
    def test_review_save_with_result_ids_fixes_browsed_results(self) -> None:
        self.prepare_r1()
        first = self.run_monitor(["R1"])["runs"][0]["evaluations"][0]
        self.assertEqual(first["status"], "published")
        hit = self.hits(ruleKey="R1")["hits"][0]
        evidence = hit["evidence"][0]
        result_id = evidence["resultId"]
        self.assertEqual(result_id, f"{first['evaluationId']}:security:000001.SZ")
        browsed_measurements = dict(evidence["measurements"])

        # 浏览之后同日发布一条新评估：旧评估被 superseded，但结果行仍在。
        corrected = make_closes()
        corrected["300750.SZ"] = linear(30.0, 0.05)
        build_fixture(self.fixture, corrected)
        self.force_refresh(["300750.SZ"])
        second = self.run_monitor(["R1"])["runs"][0]["evaluations"][0]
        self.assertEqual(second["status"], "published")
        self.assertNotEqual(second["evaluationId"], first["evaluationId"])

        review = self.command(
            "monitoring.review.save",
            {
                "startDate": "2026-09-01",
                "endDate": TARGET,
                "resultIds": [result_id, result_id],
                "label": "浏览时固定",
            },
        )
        self.assertEqual(review["review"]["resultCount"], 1)
        readback = self.core.read("monitoring.review", {"reviewId": review["review"]["reviewId"]})
        self.assertEqual(len(readback["results"]), 1)
        fixed = readback["results"][0]["evidence"][0]
        self.assertEqual(fixed["evaluationId"], first["evaluationId"])
        self.assertEqual(fixed["resultId"], result_id)
        self.assertEqual(fixed["measurements"], browsed_measurements)

    def test_review_save_result_ids_reject_missing_foreign_and_non_matched(self) -> None:
        self.prepare_r1()
        first = self.run_monitor(["R1"])["runs"][0]["evaluations"][0]
        matched_id = self.hits(ruleKey="R1")["hits"][0]["evidence"][0]["resultId"]
        with self.core.storage.transaction(read_only=True) as conn:
            row = conn.execute(
                "SELECT evaluation_id, subject_kind, subject_id FROM monitor_results"
                " WHERE evaluation_id = ? AND matched = 0 LIMIT 1",
                (first["evaluationId"],),
            ).fetchone()
        non_matched_id = (
            f"{row['evaluation_id']}:{row['subject_kind']}:{row['subject_id']}"
        )

        with self.assertRaises(CoreError) as missing:
            self.command(
                "monitoring.review.save",
                {
                    "startDate": "2026-09-01",
                    "endDate": TARGET,
                    "resultIds": [matched_id, "monev-ffffffffffff:security:000001.SZ"],
                },
            )
        self.assertEqual(missing.exception.code, protocol.ERR_NOT_FOUND)

        with self.assertRaises(CoreError) as non_matched:
            self.command(
                "monitoring.review.save",
                {
                    "startDate": "2026-09-01",
                    "endDate": TARGET,
                    "resultIds": [non_matched_id],
                },
            )
        self.assertEqual(non_matched.exception.code, protocol.ERR_INVALID_INPUT)

        with self.assertRaises(CoreError) as out_of_range:
            self.command(
                "monitoring.review.save",
                {
                    "startDate": "2026-11-14",
                    "endDate": "2026-11-20",
                    "resultIds": [matched_id],
                },
            )
        self.assertEqual(out_of_range.exception.code, protocol.ERR_INVALID_INPUT)


class RunReceiptTest(MonitoringTestBase):
    def test_run_receipt_is_committed_with_finish_run(self) -> None:
        self.prepare_r1()
        request_id = "mon-receipt-ok"
        result = self.command(
            "monitoring.run",
            {"targetDate": TARGET, "ruleKeys": ["R1"]},
            request_id,
        )
        stored = self.core.receipt(request_id)["result"]
        self.assertEqual(stored["runs"][0]["runId"], result["runs"][0]["runId"])
        self.assertEqual(stored["targetDates"], result["targetDates"])

        # finish_run 失败时回执与结算同事务回滚：不会留下半截回执。
        with mock.patch.object(
            monitoring_store, "finish_run", side_effect=RuntimeError("模拟中断")
        ):
            with self.assertRaises(RuntimeError):
                self.command(
                    "monitoring.run",
                    {"targetDate": "2026-11-12", "ruleKeys": ["R1"]},
                    "mon-receipt-fail",
                )
        with self.core.storage.transaction(read_only=True) as conn:
            self.assertIsNone(
                conn.execute(
                    "SELECT 1 FROM receipts WHERE request_id = ?", ("mon-receipt-fail",)
                ).fetchone()
            )
        self.assertIsNotNone(self.core.receipt(request_id))


class SameDayMergeTest(MonitoringTestBase):
    def test_r2_and_r3_merge_into_one_subject_row(self) -> None:
        self.import_codes(["000001", "600000", "600519", "300750", "002594"])
        self.refresh_market()
        self.run_monitor(["R2", "R3"])
        hits = self.hits()
        merged = [hit for hit in hits["hits"] if hit["subjectId"] == "600519.SH"]
        self.assertEqual(len(merged), 1)
        self.assertEqual(merged[0]["ruleKeys"], ["R2", "R3"])
        self.assertEqual(merged[0]["direction"], "up")
        self.assertEqual(len(merged[0]["evidence"]), 2)
        self.assertEqual(
            hits["totals"]["rules"][0]["ruleKey"], "R2"
        )

    def test_viewed_hit_keeps_its_list_position(self) -> None:
        self.import_codes(["000001", "600000", "600519", "300750", "002594"])
        self.refresh_market()
        self.run_monitor(["R2", "R3"])
        before = [hit["subjectId"] for hit in self.hits()["hits"]]
        self.assertGreaterEqual(len(before), 2)
        first = before[0]
        viewed = self.command(
            "monitoring.hit.view",
            {"targetDate": TARGET, "subjectKind": "security", "subjectId": first},
        )
        after = self.hits()["hits"]
        self.assertEqual([hit["subjectId"] for hit in after], before)
        marked = next(hit for hit in after if hit["subjectId"] == first)
        self.assertEqual(marked["viewedAt"], viewed["viewedAt"])
        self.assertFalse(marked["isNew"])

    def test_r5_and_r9_boundary_samples(self) -> None:
        self.import_codes(["000001", "600000", "600519", "300750", "002594"])
        self.refresh_market()
        self.run_monitor(["R5", "R9"])
        hits = self.hits()
        matched = {(hit["subjectId"], hit["ruleKeys"][0]) for hit in hits["hits"]}
        self.assertIn(("002594.SZ", "R5"), matched)
        self.assertIn(("600000.SH", "R9"), matched)
        r5 = self.core.read(
            "monitoring.hit",
            {"date": TARGET, "subjectKind": "security", "subjectId": "002594.SZ"},
        )
        self.assertGreaterEqual(r5["evidence"][0]["measurements"]["repairPct"], 4.0)
        self.assertGreaterEqual(r5["evidence"][0]["measurements"]["drawdownPct"], 8.0)
        r9 = self.core.read(
            "monitoring.hit",
            {"date": TARGET, "subjectKind": "security", "subjectId": "600000.SH"},
        )
        self.assertEqual(r9["evidence"][0]["direction"], "up")
        self.assertLessEqual(r9["evidence"][0]["measurements"]["minBandwidthPct"], 10.0)


class GroupRuleTest(MonitoringTestBase):
    def test_r6_fixes_first_members_and_reuses_them_after_repair(self) -> None:
        self.import_codes(["000001", "600000", "600519", "300750", "002594"])
        self.dismiss("000001.SZ")
        self.observe("600519.SH")
        group = self.default_group()
        self.add_membership("000001.SZ", group["groupId"])
        self.refresh_market()
        update = self.command(
            "monitoring.rule.update",
            {
                "ruleKey": "R6",
                "expectedVersion": 1,
                "params": {"minCoverage": 2, "upMedianPct": 0.2, "downMedianPct": -0.2},
            },
        )
        self.assertEqual(update["rule"]["version"], 2)
        first = self.run_monitor(["R6"])
        evaluation = first["runs"][0]["evaluations"][0]
        self.assertEqual(evaluation["subjects"], 1)
        self.assertEqual(evaluation["matched"], 1)
        hit = self.hits(ruleKey="R6")["hits"][0]
        self.assertEqual(hit["subjectKind"], "group")
        self.assertEqual(hit["groupId"], group["groupId"])
        measurements = hit["evidence"][0]["measurements"]
        self.assertEqual(measurements["groupTotal"], 2)
        self.assertEqual(measurements["evaluable"], 2)

        # 后续成员改动：先把 002594 归类为暂不关注，再加入该组；同日重评沿用固定成员。
        self.dismiss("002594.SZ")
        group = self.default_group()
        self.add_membership("002594.SZ", group["groupId"])
        closes = make_closes()
        closes["000001.SZ"] = linear(10.0, 0.06)
        build_fixture(self.fixture, closes)
        self.force_refresh(["000001.SZ"])
        second = self.run_monitor(["R6"])
        evaluation = second["runs"][0]["evaluations"][0]
        self.assertEqual(evaluation["status"], "published")
        hit = self.hits(ruleKey="R6")["hits"][0]
        # 范围仍取首次评估的两名成员，不因后来加入的 002594 重算。
        self.assertEqual(hit["evidence"][0]["measurements"]["groupTotal"], 2)

    def test_r6_aligns_members_to_same_trading_window(self) -> None:
        """停牌/缺目标日或缺窗口起点的成员计入缺失，而不是按各自最后一根 bar 凑窗口。"""
        self.import_codes(["000001", "600000", "600519"])
        self.dismiss("000001.SZ")
        self.dismiss("600000.SH")
        self.observe("600519.SH")
        group = self.default_group()
        self.add_membership("000001.SZ", group["groupId"])
        self.add_membership("600000.SH", group["groupId"])
        self.refresh_market()
        # 已提交行情里缺 000001 的目标日 bar 和 600000 的窗口起点 bar：
        # 旧实现会各取自己最后六根 bar 凑窗口并把两只都算成可评估。
        with self.core.storage.transaction() as conn:
            conn.execute(
                "DELETE FROM market_raw_bars WHERE security_id = ? AND trade_date = ?",
                ("000001.SZ", TARGET),
            )
            conn.execute(
                "DELETE FROM market_raw_bars WHERE security_id = ? AND trade_date = ?",
                ("600000.SH", DAYS[-6].isoformat()),
            )
        self.command(
            "monitoring.rule.update",
            {"ruleKey": "R6", "expectedVersion": 1, "params": {"minCoverage": 1}},
        )
        result = self.run_monitor(["R6"])
        evaluation = result["runs"][0]["evaluations"][0]
        self.assertEqual(evaluation["status"], "published")
        hit = self.hits(ruleKey="R6")["hits"][0]
        evidence = hit["evidence"][0]
        self.assertEqual(evidence["coverage"]["windowStart"], DAYS[-6].isoformat())
        self.assertEqual(evidence["coverage"]["windowEnd"], TARGET)
        self.assertEqual(evidence["measurements"]["groupTotal"], 3)
        self.assertEqual(evidence["measurements"]["evaluable"], 1)
        self.assertEqual(evidence["coverage"]["groupTotal"], 3)
        self.assertEqual(evidence["coverage"]["evaluable"], 1)
        self.assertEqual(evidence["coverage"]["missing"], 2)
        self.assertEqual(
            evidence["coverage"]["missingSecurityIds"], ["000001.SZ", "600000.SH"]
        )

    def test_group_without_members_records_insufficient_coverage(self) -> None:
        self.import_codes(["000001"])
        self.refresh_market()
        result = self.run_monitor(["R6"])
        evaluation = result["runs"][0]["evaluations"][0]
        self.assertEqual(evaluation["status"], "insufficient")
        self.assertEqual(evaluation["evaluable"], 0)
        hits = self.hits(ruleKey="R6")
        self.assertEqual(hits["emptyReason"], "insufficient-coverage")


class StarTest(MonitoringTestBase):
    def test_star_receipt_stale_revision_and_rejoin_defaults(self) -> None:
        self.import_codes(["000001", "600519"])
        self.observe("600519.SH")
        group = self.default_group()
        revision = group["revision"]
        result = self.command(
            "observation.star.set",
            {
                "groupId": group["groupId"],
                "securityId": "600519.SH",
                "starred": True,
                "reason": "组内重点",
                "expectedRevision": revision,
            },
        )
        self.assertEqual(result["before"], {"starred": False, "reason": None})
        self.assertTrue(result["starred"])
        self.assertEqual(result["reason"], "组内重点")
        self.assertEqual(result["group"]["revision"], revision + 1)

        detail = self.core.read("candidate.detail", {"candidateId": "600519.SH"})
        self.assertTrue(detail["groups"][0]["starred"])
        self.assertEqual(detail["groups"][0]["reason"], "组内重点")

        # 同一 requestId 重放读回同一回执，不重复推进版本。
        replay = self.core.execute(
            result["requestId"],
            "web-panel",
            {
                "name": "observation.star.set",
                "input": {
                    "groupId": group["groupId"],
                    "securityId": "600519.SH",
                    "starred": True,
                    "reason": "组内重点",
                    "expectedRevision": revision,
                },
            },
        )
        self.assertEqual(replay["status"], "replayed")
        self.assertEqual(replay["result"]["group"]["revision"], revision + 1)

        # 过期组版本被拒绝。
        with self.assertRaises(CoreError) as caught:
            self.command(
                "observation.star.set",
                {
                    "groupId": group["groupId"],
                    "securityId": "600519.SH",
                    "starred": False,
                    "expectedRevision": revision,
                },
            )
        self.assertEqual(caught.exception.code, protocol.ERR_STATE_CONFLICT)

        # 移出再加入形成新关系，默认普通观察。
        candidate = self.core.read("candidate.detail", {"candidateId": "600519.SH"})
        self.command(
            "observation.leave",
            {
                "candidateId": "600519.SH",
                "groupIds": [group["groupId"]],
                "expectedRevision": candidate["revision"],
                "expectedGroups": [{"groupId": group["groupId"], "revision": revision + 1}],
            },
        )
        detail = self.core.read("candidate.detail", {"candidateId": "600519.SH"})
        self.command(
            "candidate.act",
            {
                "action": "reclassify",
                "items": [{"candidateId": "600519.SH", "expectedRevision": detail["revision"]}],
            },
        )
        self.observe("600519.SH")
        detail = self.core.read("candidate.detail", {"candidateId": "600519.SH"})
        self.assertFalse(detail["groups"][0]["starred"])
        self.assertIsNone(detail["groups"][0]["reason"])

        # 迟到请求仍须通过原组版本校验。
        with self.assertRaises(CoreError) as late:
            self.command(
                "observation.star.set",
                {
                    "groupId": group["groupId"],
                    "securityId": "600519.SH",
                    "starred": True,
                    "expectedRevision": revision + 1,
                },
            )
        self.assertEqual(late.exception.code, protocol.ERR_STATE_CONFLICT)

    def test_star_on_non_member_is_rejected_and_join_with_star_sets_it(self) -> None:
        self.import_codes(["000001", "600519"])
        group = self.default_group()
        with self.assertRaises(CoreError) as caught:
            self.command(
                "observation.star.set",
                {
                    "groupId": group["groupId"],
                    "securityId": "600519.SH",
                    "starred": True,
                    "expectedRevision": group["revision"],
                },
            )
        self.assertEqual(caught.exception.code, protocol.ERR_NOT_FOUND)

        groups = self.core.read("observation.groups")["groups"]
        candidate = self.core.read("candidate.detail", {"candidateId": "600519.SH"})
        result = self.command(
            "observation.observe",
            {
                "candidateId": "600519.SH",
                "groupIds": [group["groupId"]],
                "starGroupIds": [group["groupId"]],
                "starReason": "入选即重点",
                "expectedRevision": candidate["revision"],
                "expectedGroups": [{"groupId": group["groupId"], "revision": groups[0]["revision"]}],
            },
        )
        self.assertEqual(len(result["stars"]), 1)
        detail = self.core.read("candidate.detail", {"candidateId": "600519.SH"})
        self.assertTrue(detail["groups"][0]["starred"])
        self.assertEqual(detail["groups"][0]["reason"], "入选即重点")

    def test_agent_star_and_rule_update_require_fixed_scope(self) -> None:
        self.import_codes(["600519"])
        self.observe("600519.SH")
        group = self.default_group()
        for command, payload in (
            (
                "observation.star.set",
                {
                    "groupId": group["groupId"],
                    "securityId": "600519.SH",
                    "starred": True,
                    "expectedRevision": group["revision"],
                },
            ),
            ("monitoring.rule.update", {"ruleKey": "R1", "expectedVersion": 1, "params": {"window": 5}}),
        ):
            with self.subTest(command=command):
                with self.assertRaises(CoreError) as caught:
                    self.core.execute(
                        f"agent-{command}",
                        {"id": "agent", "kind": "agent", "sessionId": "session-x", "inputId": "input-x"},
                        {"name": command, "input": payload},
                    )
                self.assertEqual(caught.exception.code, protocol.ERR_SESSION_NOT_LINKED)


class AgentScopeTest(MonitoringTestBase):
    def _link_input(
        self,
        *,
        scope: dict,
        session_id: str = "session-monitor",
        input_id: str = "input-monitor",
    ) -> tuple[str, str]:
        with self.core.storage.transaction() as conn:
            conn.execute(
                "INSERT INTO collab_sessions (session_id, title, linked_at, hold_state)"
                " VALUES (?, '监控会话', '2026-11-16T00:00:00.000Z', 'none')",
                (session_id,),
            )
            conn.execute(
                "INSERT INTO collab_inputs"
                " (input_id, session_id, native_message_id, scope_json, authorization_json, created_at)"
                " VALUES (?, ?, 'message-monitor', ?, ?, '2026-11-16T00:00:00.000Z')",
                (
                    input_id,
                    session_id,
                    __import__("json").dumps(scope, ensure_ascii=False),
                    '{"kind":"delegation"}',
                ),
            )
        return session_id, input_id

    def test_agent_with_monitoring_scope_can_update_rule(self) -> None:
        session_id, input_id = self._link_input(
            scope={
                "kind": "monitoring",
                "label": "监控规则管理",
                "securities": [],
                "filters": None,
                "groupId": None,
            }
        )
        result = self.core.execute(
            "agent-rule-update",
            {
                "id": "agent",
                "kind": "agent",
                "sessionId": session_id,
                "inputId": input_id,
            },
            {
                "name": "monitoring.rule.update",
                "input": {"ruleKey": "R2", "expectedVersion": 1, "params": {"window": 15}},
            },
        )
        self.assertEqual(result["result"]["rule"]["version"], 2)
        self.assertEqual(result["result"]["rule"]["params"]["window"], 15)

    def test_agent_with_security_scope_cannot_update_rule(self) -> None:
        session_id, input_id = self._link_input(
            scope={
                "kind": "security",
                "label": "individual",
                "securities": [
                    {"securityId": "600519.SH", "code": "600519", "name": "贵州茅台"}
                ],
                "filters": None,
                "groupId": None,
            }
        )
        with self.assertRaises(CoreError) as caught:
            self.core.execute(
                "agent-rule-denied",
                {
                    "id": "agent",
                    "kind": "agent",
                    "sessionId": session_id,
                    "inputId": input_id,
                },
                {
                    "name": "monitoring.rule.update",
                    "input": {"ruleKey": "R2", "expectedVersion": 1, "params": {"window": 15}},
                },
            )
        self.assertEqual(caught.exception.code, protocol.ERR_OUT_OF_SCOPE)

    def test_agent_star_requires_target_group_in_scope(self) -> None:
        self.import_codes(["600519"])
        self.observe("600519.SH")
        group = self.default_group()
        session_id, input_id = self._link_input(
            scope={
                "kind": "observation-group",
                "label": "default group",
                "securities": [
                    {"securityId": "600519.SH", "code": "600519", "name": "贵州茅台"}
                ],
                "filters": None,
                "groupId": group["groupId"],
            }
        )
        actor = {
            "id": "agent",
            "kind": "agent",
            "sessionId": session_id,
            "inputId": input_id,
        }
        result = self.core.execute(
            "agent-star",
            actor,
            {
                "name": "observation.star.set",
                "input": {
                    "groupId": group["groupId"],
                    "securityId": "600519.SH",
                    "starred": True,
                    "reason": "Agent 授权范围内",
                    "expectedRevision": group["revision"],
                },
            },
        )
        self.assertTrue(result["result"]["starred"])

        # 另一组不在本次委派范围：同一个 Agent 输入被拒绝。
        other = self.command("observation.group.create", {"name": "另一个组"})["group"]
        with self.assertRaises(CoreError) as caught:
            self.core.execute(
                "agent-star-other",
                actor,
                {
                    "name": "observation.star.set",
                    "input": {
                        "groupId": other["groupId"],
                        "securityId": "600519.SH",
                        "starred": False,
                        "expectedRevision": other["revision"],
                    },
                },
            )
        self.assertEqual(caught.exception.code, protocol.ERR_OUT_OF_SCOPE)

    def test_agent_star_without_group_delegation_is_rejected(self) -> None:
        self.import_codes(["600519"])
        self.observe("600519.SH")
        group = self.default_group()
        session_id, input_id = self._link_input(
            scope={
                "kind": "security",
                "label": "个股 600519",
                "securities": [
                    {"securityId": "600519.SH", "code": "600519", "name": "贵州茅台"}
                ],
                "filters": None,
                "groupId": None,
            },
            session_id="session-security",
            input_id="input-security",
        )
        with self.assertRaises(CoreError) as caught:
            self.core.execute(
                "agent-star-security-scope",
                {
                    "id": "agent",
                    "kind": "agent",
                    "sessionId": session_id,
                    "inputId": input_id,
                },
                {
                    "name": "observation.star.set",
                    "input": {
                        "groupId": group["groupId"],
                        "securityId": "600519.SH",
                        "starred": True,
                        "reason": "无组委派",
                        "expectedRevision": group["revision"],
                    },
                },
            )
        self.assertEqual(caught.exception.code, protocol.ERR_OUT_OF_SCOPE)

    def test_agent_observe_with_star_requires_group_delegation(self) -> None:
        self.import_codes(["600519"])
        group = self.default_group()
        candidate = self.core.read("candidate.detail", {"candidateId": "600519.SH"})
        security_session, security_input = self._link_input(
            scope={
                "kind": "security",
                "label": "个股 600519",
                "securities": [
                    {"securityId": "600519.SH", "code": "600519", "name": "贵州茅台"}
                ],
                "filters": None,
                "groupId": None,
            },
            session_id="session-observe-security",
            input_id="input-observe-security",
        )
        with self.assertRaises(CoreError) as denied:
            self.core.execute(
                "agent-observe-star-denied",
                {
                    "id": "agent",
                    "kind": "agent",
                    "sessionId": security_session,
                    "inputId": security_input,
                },
                {
                    "name": "observation.observe",
                    "input": {
                        "candidateId": "600519.SH",
                        "groupIds": [group["groupId"]],
                        "starGroupIds": [group["groupId"]],
                        "expectedRevision": candidate["revision"],
                        "expectedGroups": [
                            {"groupId": group["groupId"], "revision": group["revision"]}
                        ],
                    },
                },
            )
        self.assertEqual(denied.exception.code, protocol.ERR_OUT_OF_SCOPE)

        group_session, group_input = self._link_input(
            scope={
                "kind": "observation-group",
                "label": "默认观察组",
                "securities": [
                    {"securityId": "600519.SH", "code": "600519", "name": "贵州茅台"}
                ],
                "filters": None,
                "groupId": group["groupId"],
            },
            session_id="session-observe-group",
            input_id="input-observe-group",
        )
        allowed = self.core.execute(
            "agent-observe-star",
            {
                "id": "agent",
                "kind": "agent",
                "sessionId": group_session,
                "inputId": group_input,
            },
            {
                "name": "observation.observe",
                "input": {
                    "candidateId": "600519.SH",
                    "groupIds": [group["groupId"]],
                    "starGroupIds": [group["groupId"]],
                    "starReason": "Agent 委派内",
                    "expectedRevision": candidate["revision"],
                    "expectedGroups": [
                        {"groupId": group["groupId"], "revision": group["revision"]}
                    ],
                },
            },
        )
        self.assertEqual(len(allowed["result"]["stars"]), 1)
        detail = self.core.read("candidate.detail", {"candidateId": "600519.SH"})
        self.assertTrue(detail["groups"][0]["starred"])

    def test_agent_begin_write_observation_group_requires_group_delegation(self) -> None:
        self.import_codes(["600519"])
        self.observe("600519.SH")
        group = self.default_group()
        other = self.command("observation.group.create", {"name": "另一个组"})["group"]
        securities = [
            {"securityId": "600519.SH", "code": "600519", "name": "贵州茅台"}
        ]
        security_session, security_input = self._link_input(
            scope={
                "kind": "securities",
                "label": "候选列表",
                "securities": securities,
                "filters": None,
                "groupId": None,
            },
            session_id="session-begin-security",
            input_id="input-begin-security",
        )
        with self.assertRaises(CoreError) as no_delegation:
            self.core.execute(
                "agent-begin-no-group",
                {
                    "id": "agent",
                    "kind": "agent",
                    "sessionId": security_session,
                    "inputId": security_input,
                },
                {
                    "name": "collaboration.write.begin",
                    "input": {
                        "requestId": "domain-begin-no-group",
                        "sessionId": security_session,
                        "inputId": security_input,
                        "objects": [{"kind": "observation-group", "id": group["groupId"]}],
                    },
                },
            )
        self.assertEqual(no_delegation.exception.code, protocol.ERR_OUT_OF_SCOPE)

        group_session, group_input = self._link_input(
            scope={
                "kind": "observation-group",
                "label": "默认观察组",
                "securities": securities,
                "filters": None,
                "groupId": group["groupId"],
            },
            session_id="session-begin-group",
            input_id="input-begin-group",
        )
        actor = {
            "id": "agent",
            "kind": "agent",
            "sessionId": group_session,
            "inputId": group_input,
        }
        with self.assertRaises(CoreError) as wrong_group:
            self.core.execute(
                "agent-begin-wrong-group",
                actor,
                {
                    "name": "collaboration.write.begin",
                    "input": {
                        "requestId": "domain-begin-wrong-group",
                        "sessionId": group_session,
                        "inputId": group_input,
                        "objects": [{"kind": "observation-group", "id": other["groupId"]}],
                    },
                },
            )
        self.assertEqual(wrong_group.exception.code, protocol.ERR_OUT_OF_SCOPE)
        allowed = self.core.execute(
            "agent-begin-right-group",
            actor,
            {
                "name": "collaboration.write.begin",
                "input": {
                    "requestId": "domain-begin-right-group",
                    "sessionId": group_session,
                    "inputId": group_input,
                    "objects": [{"kind": "observation-group", "id": group["groupId"]}],
                },
            },
        )
        self.assertEqual(allowed["result"]["write"]["objectId"], group["groupId"])


class RuleFunctionTest(unittest.TestCase):
    """规则函数的手算边界样本：每组一条命中、一条不命中。"""

    @staticmethod
    def bars(values: list[float], *, volumes: list[float] | None = None) -> list[Bar]:
        days = trade_days(date(2025, 7, 1), date(2026, 11, 13))[-len(values):]
        volumes = volumes or [1000.0] * len(values)
        return [
            Bar(
                security_id="000001.SZ",
                trade_date=day,
                open=value - 0.1,
                high=value + 0.1,
                low=value - 0.2,
                close=value,
                volume_lots=volumes[position],
                amount_yuan=None,
            )
            for position, (day, value) in enumerate(zip(days, values))
        ]

    def test_r2_high_and_low(self) -> None:
        base = self.bars([10.0] * 20 + [10.5])
        hit = rules.evaluate_r2(bars=base, target=base[-1].trade_date, params={"window": 20})
        self.assertTrue(hit["matched"])
        self.assertEqual(hit["direction"], "up")
        inside = self.bars([10.0] * 20 + [10.0])
        miss = rules.evaluate_r2(bars=inside, target=inside[-1].trade_date, params={"window": 20})
        self.assertFalse(miss["matched"])
        self.assertIsNone(miss["direction"])

    def test_r3_volume_direction(self) -> None:
        up = self.bars([10.0] * 5 + [10.5], volumes=[1000.0] * 5 + [2000.0])
        hit = rules.evaluate_r3(bars=up, target=up[-1].trade_date, params={"window": 5, "volumeRatio": 1.8, "changePct": 2.0})
        self.assertTrue(hit["matched"])
        self.assertEqual(hit["direction"], "up")
        quiet = self.bars([10.0] * 5 + [10.5], volumes=[1000.0] * 6)
        miss = rules.evaluate_r3(bars=quiet, target=quiet[-1].trade_date, params={"window": 5, "volumeRatio": 1.8, "changePct": 2.0})
        self.assertFalse(miss["matched"])

    def test_r5_drawdown_and_repair(self) -> None:
        values = [100.0] * 5 + [89.0] + [94.0]
        hit = rules.evaluate_r5(bars=self.bars(values), target=self.bars(values)[-1].trade_date, params={"window": 6, "drawdownPct": 8.0, "repairPct": 4.0})
        self.assertTrue(hit["matched"])
        shallow = [100.0] * 5 + [95.0] + [96.0]
        miss = rules.evaluate_r5(bars=self.bars(shallow), target=self.bars(shallow)[-1].trade_date, params={"window": 6, "drawdownPct": 8.0, "repairPct": 4.0})
        self.assertFalse(miss["matched"])

    def test_r9_band_narrowing_then_breakout(self) -> None:
        values = [10.0] * 60 + [12.0]
        bars = self.bars(values)
        hit = rules.evaluate_r9(bars=bars, target=bars[-1].trade_date, params={"window": 20, "lookback": 30, "bandwidthPct": 10.0})
        self.assertTrue(hit["matched"])
        self.assertEqual(hit["direction"], "up")
        wide = [10.0 + (position % 4) for position in range(60)] + [14.0]
        wide_bars = self.bars(wide)
        miss = rules.evaluate_r9(bars=wide_bars, target=wide_bars[-1].trade_date, params={"window": 20, "lookback": 30, "bandwidthPct": 10.0})
        self.assertFalse(miss["matched"])

    def test_default_params_cover_all_rules(self) -> None:
        for rule_key in monitoring_models.RULE_KEYS:
            with self.subTest(rule=rule_key):
                params = monitoring_models.DEFAULT_PARAMS[rule_key]
                self.assertIn("window", params)
                if rule_key not in ("R1", "R6"):
                    self.assertIn(rule_key, rules.RULE_EVALUATORS)


class ReviewResultIdsValidationTest(unittest.TestCase):
    def test_result_ids_are_typed_deduplicated_and_bounded(self) -> None:
        self.assertEqual(monitoring_models.normalize_result_ids(None), [])
        self.assertEqual(monitoring_models.normalize_result_ids([]), [])
        self.assertEqual(
            monitoring_models.normalize_result_ids(["a:b:security", " a:b:security "]),
            ["a:b:security"],
        )
        for raw in ("a:b", [1], ["a", None], [""], ["  "]):
            with self.subTest(raw=raw), self.assertRaises(CoreError) as caught:
                monitoring_models.normalize_result_ids(raw)
            self.assertEqual(caught.exception.code, protocol.ERR_INVALID_INPUT)
        too_many = [
            f"monev-{index:012x}:security:000001.SZ"
            for index in range(monitoring_models.MAX_REVIEW_RESULTS + 1)
        ]
        with self.assertRaises(CoreError) as bounded:
            monitoring_models.normalize_result_ids(too_many)
        self.assertEqual(bounded.exception.code, protocol.ERR_INVALID_INPUT)


if __name__ == "__main__":
    unittest.main()

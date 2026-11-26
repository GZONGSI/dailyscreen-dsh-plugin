"""固定输入、结构化成果、版本比较与精确续谈的行为测试。

状态都经正式 Core 入口生成：真实导入发布候选、固定样本行情更新、统计入口固定输入、
交付到原生会话并绑定输入，再由采用命令写成果。期望值是手写字面量或由同一份固定
样本推导的值；发布恢复用真实临时 SQLite 与固定文件，重启真实 Core 核对。
"""

from __future__ import annotations

import sys
import tempfile
import unittest
import uuid
from datetime import date
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dailyscreen_plugin import protocol  # noqa: E402
from dailyscreen_plugin.core import Core, CoreError  # noqa: E402
from dailyscreen_plugin.storage import SCHEMA_VERSION  # noqa: E402
from test_classification_service import CATALOG  # noqa: E402
from test_market_service import MarketTestBase, build_fixture, trade_days  # noqa: E402

START = "2026-09-01"
END = "2026-11-13"


class ResearchTestBase(MarketTestBase):
    def setUp(self) -> None:
        super().setUp()
        self.import_codes(["000001", "600000"])
        self.refresh()

    # --- 调用辅助 ---

    def execute(
        self,
        actor,
        name: str,
        payload: dict,
        request_id: str | None = None,
    ) -> dict:
        return self.core.execute(
            request_id or f"{name}-{uuid.uuid4().hex[:10]}",
            actor,
            {"name": name, "input": payload},
        )

    def command_as(
        self,
        actor,
        name: str,
        payload: dict,
        request_id: str | None = None,
    ) -> dict:
        return self.execute(actor, name, payload, request_id)["result"]

    @staticmethod
    def agent_actor(session_id: str, input_id: str, call_id: str = "call-1") -> dict:
        return {
            "id": "agent-runner",
            "kind": "agent",
            "sessionId": session_id,
            "inputId": input_id,
            "toolCallId": call_id,
        }

    def capture(
        self,
        security_ids: list[str],
        start: str = START,
        end: str = END,
        *,
        label: str | None = None,
        request_id: str | None = None,
    ) -> dict:
        payload: dict = {"securities": security_ids, "start": start, "end": end}
        if label is not None:
            payload["label"] = label
        return self.command_as("web-panel", "research.capture", payload, request_id)

    def reset_data(self) -> None:
        """换一份固定样本重建数据目录：已保存行情不会因覆盖夹具而自动重取。"""
        self.core.close()
        for path in self.data_dir.glob("dailyscreen.sqlite3*"):
            path.unlink()
        self.core = self._open()
        self.import_codes(["000001", "600000"])
        self.refresh()

    def snapshot_securities(self, snapshot_id: str) -> list[dict]:
        detail = self.core.read("research.snapshot", {"snapshotId": snapshot_id})
        return [
            {"securityId": item["securityId"], "code": item["code"], "name": item["name"]}
            for item in detail["securities"]
        ]

    def deliver_snapshot(
        self,
        snapshot: dict,
        session_id: str = "session-research",
        *,
        request_id: str | None = None,
    ) -> dict:
        securities = [
            {"securityId": item["securityId"], "code": item["code"], "name": item["name"]}
            for item in snapshot["securities"]
        ]
        label = snapshot["label"]
        payload = {
            "sessionId": session_id,
            "scope": {
                "kind": "security" if len(securities) == 1 else "securities",
                "label": label,
                "securities": securities,
                "filters": None,
                "groupId": None,
            },
            "reference": {
                "source": "research-snapshot",
                "applied": None,
                "securityCount": len(securities),
                "securities": securities,
                "snapshot": {
                    "snapshotId": snapshot["snapshotId"],
                    "capturedAt": snapshot["capturedAt"],
                },
            },
            "label": label,
        }
        return self.command_as("web-panel", "collaboration.deliver", payload, request_id)

    def bind(self, session_id: str, token: str, message_id: str = "msg-research") -> dict:
        return self.command_as(
            "web-panel",
            "collaboration.input.bind",
            {"sessionId": session_id, "nativeMessageId": message_id, "token": token},
        )

    def prepare_session(self, snapshot: dict, session_id: str = "session-research") -> str:
        delivered = self.deliver_snapshot(snapshot, session_id)
        bound = self.bind(session_id, delivered["delivery"]["token"])
        return bound["input"]["inputId"]

    def artifact_payload(
        self,
        snapshot_id: str,
        *,
        title: str = "区间收盘结构报告",
        body: str = "固定输入显示区间收盘价整体抬高，来源与覆盖见依据。",
        claims: list[dict] | None = None,
        charts: list[dict] | None = None,
        evidence: list[dict] | None = None,
        sources: list[dict] | None = None,
        methods: list[dict] | None = None,
        artifact_id: str | None = None,
        change_note: str | None = None,
    ) -> dict:
        detail = self.core.read("research.snapshot", {"snapshotId": snapshot_id})
        security = detail["securities"][0]
        security_id = security["securityId"]
        rows = security["preview"]["bars"][-3:]
        evidence = evidence if evidence is not None else [
            {
                "evidenceId": "evidence-series",
                "kind": "snapshot.security",
                "securityId": security_id,
                "summary": "固定输入里的已保存日线",
            }
        ]
        claims = claims if claims is not None else [
            {
                "claimId": "claim-trend",
                "text": "区间收盘价整体抬高，波动来自已保存的日线。",
                "evidenceRefs": ["evidence-series"],
            }
        ]
        charts = charts if charts is not None else [
            {
                "chartId": "chart-close",
                "title": "收盘价走势",
                "kind": "line",
                "x": {"label": "交易日"},
                "categories": [row["date"] for row in rows],
                "series": [
                    {"label": "收盘价", "unit": "元", "values": [row["close"] for row in rows]}
                ],
                "evidenceRef": "evidence-series",
            }
        ]
        payload: dict = {
            "snapshotId": snapshot_id,
            "title": title,
            "body": body,
            "claims": claims,
            "charts": charts,
            "evidence": evidence,
            "sources": sources if sources is not None else [
                {"kind": "market", "name": "fixture.market", "version": "fixture-v1"}
            ],
            "methods": methods if methods is not None else [
                {"methodId": "method-range", "kind": "method", "name": "区间统计", "version": "1"}
            ],
        }
        if artifact_id is not None:
            payload["artifactId"] = artifact_id
        if change_note is not None:
            payload["changeNote"] = change_note
        return payload

    def adopt(
        self,
        session_id: str,
        input_id: str,
        payload: dict,
        *,
        request_id: str | None = None,
        call_id: str = "call-1",
    ) -> dict:
        return self.execute(
            self.agent_actor(session_id, input_id, call_id),
            "research.artifact.adopt",
            payload,
            request_id,
        )

    def history_chart(self, detail: dict) -> dict:
        return detail["securities"][0]["preview"]["bars"][-3:]


class CaptureTest(ResearchTestBase):
    def test_capture_records_requested_range_actual_range_coverage_units_and_source(self):
        snapshot = self.capture(["600000.SH"], label="600000 区间")
        self.assertRegex(snapshot["snapshotId"], r"^snap-[0-9a-f]{12}$")
        self.assertEqual(snapshot["label"], "600000 区间")
        self.assertEqual(snapshot["requested"], {"start": START, "end": END})
        expected_days = trade_days(date(2026, 9, 1), date(2026, 11, 13))
        self.assertEqual(snapshot["actual"]["start"], START)
        self.assertEqual(snapshot["actual"]["end"], END)
        self.assertEqual(snapshot["barCount"], len(expected_days))
        self.assertEqual(snapshot["totals"]["bars"], len(expected_days))
        self.assertEqual(snapshot["adjust"], "qfq")
        self.assertEqual(snapshot["adjustLabel"], "前复权")
        self.assertEqual(
            snapshot["units"],
            {"price": "元", "volume": "手", "amount": "元", "turnover": "%"},
        )
        security = snapshot["securities"][0]
        self.assertEqual(security["securityId"], "600000.SH")
        self.assertEqual(security["source"], "tdx.raw+sina.qfq-factor")
        self.assertEqual(security["seriesVersion"], 1)
        self.assertGreaterEqual(security["barCount"], 40)
        # 交易日历只缓存了最近两个月：期望交易日按已覆盖日历计算，并如实说明。
        covered_days = trade_days(date(2026, 10, 1), date(2026, 11, 13))
        self.assertEqual(snapshot["coverage"]["expectedDays"], len(covered_days))
        self.assertEqual(snapshot["coverage"]["coveredDays"], len(covered_days))
        self.assertEqual(snapshot["coverage"]["missingDays"], 0)
        self.assertFalse(snapshot["calendar"]["covered"])
        self.assertTrue(snapshot["dataPreview"]["truncated"])
        self.assertTrue(any("交易日历只覆盖" in item for item in snapshot["limitations"]))

    def test_capture_keeps_missing_trading_days_and_unknown_values(self):
        build_fixture(self.fixture, omit={"600000.SH": {date(2026, 11, 10)}})
        self.reset_data()
        snapshot = self.capture(["600000.SH"], start="2026-11-02", end=END)
        self.assertEqual(snapshot["actual"]["start"], "2026-11-02")
        self.assertEqual(snapshot["actual"]["end"], END)
        self.assertEqual(snapshot["coverage"]["missingDays"], 1)
        self.assertEqual(snapshot["coverage"]["missingDates"], ["2026-11-10"])
        detail = self.core.read("research.snapshot", {"snapshotId": snapshot["snapshotId"]})
        stated = detail["securities"][0]
        dates = [bar["date"] for bar in stated["preview"]["bars"]]
        self.assertNotIn("2026-11-10", dates)
        data = self.core.read(
            "research.snapshot.data",
            {"snapshotId": snapshot["snapshotId"], "securityId": "600000.SH", "limit": 1000},
        )
        self.assertNotIn("2026-11-10", [bar["date"] for bar in data["bars"]])
        self.assertIn("2026-11-10", snapshot["coverage"]["missingDates"])
        self.assertIsNotNone(snapshot["limitations"])

    def test_preview_is_explicitly_truncated_and_full_data_is_paged(self):
        snapshot = self.capture(["000001.SZ"])
        detail = self.core.read("research.snapshot", {"snapshotId": snapshot["snapshotId"]})
        security = detail["securities"][0]
        preview = security["preview"]
        self.assertTrue(preview["truncated"])
        self.assertEqual(len(preview["bars"]), 8)
        self.assertEqual(preview["totalBars"], snapshot["barCount"])
        self.assertIn("完整数据", preview["note"])
        full: list[dict] = []
        offset = 0
        while True:
            page = self.core.read(
                "research.snapshot.data",
                {
                    "snapshotId": snapshot["snapshotId"],
                    "securityId": "000001.SZ",
                    "offset": offset,
                    "limit": 25,
                },
            )
            full.extend(page["bars"])
            offset += len(page["bars"])
            if not page["more"]:
                break
        self.assertEqual(len(full), snapshot["barCount"])
        self.assertEqual([bar["date"] for bar in full[-8:]], [bar["date"] for bar in preview["bars"]])
        self.assertEqual(full[-1]["date"], END)
        self.assertTrue(all(bar["turnoverPct"] is None or bar["turnoverPct"] >= 0 for bar in full))

    def test_capture_is_idempotent_and_detects_changed_content(self):
        first = self.capture(["000001.SZ"], request_id="capture-1")
        replay = self.capture(["000001.SZ"], request_id="capture-1")
        self.assertEqual(replay["snapshotId"], first["snapshotId"])
        with self.assertRaises(CoreError) as caught:
            self.capture(["000001.SZ"], end="2026-11-12", request_id="capture-1")
        self.assertEqual(caught.exception.code, "request-conflict")
        listed = self.core.read("research.snapshots")
        self.assertEqual(listed["total"], 1)

    def test_snapshot_is_unchanged_after_later_market_update(self):
        snapshot = self.capture(["000001.SZ"], end=END)
        before = self.core.read("research.snapshot", {"snapshotId": snapshot["snapshotId"]})
        self.clock.advance(days=1)
        build_fixture(self.fixture, through=date(2026, 11, 16))
        self.refresh()
        after = self.core.read("research.snapshot", {"snapshotId": snapshot["snapshotId"]})
        self.assertEqual(after["dataDigest"], before["dataDigest"])
        self.assertEqual(after["snapshot"]["actual"], before["snapshot"]["actual"])
        newer = self.capture(["000001.SZ"], start=START, end="2026-11-16")
        self.assertEqual(newer["actual"]["end"], "2026-11-16")
        self.assertNotEqual(newer["snapshotId"], snapshot["snapshotId"])

    def test_agents_cannot_create_fixed_input(self):
        with self.assertRaises(CoreError) as caught:
            self.execute(
                {"id": "agent-x", "kind": "agent", "sessionId": "s", "inputId": "i"},
                "research.capture",
                {"securities": ["000001.SZ"]},
            )
        self.assertEqual(caught.exception.code, "out-of-scope")


class AdoptTest(ResearchTestBase):
    def setUp(self) -> None:
        super().setUp()
        self.snapshot = self.capture(["000001.SZ", "600000.SH"], start="2026-10-01")
        self.session_id = "session-research"
        self.input_id = self.prepare_session(self.snapshot, self.session_id)

    def test_adopt_publishes_structured_artifact_and_reads_it_back(self):
        payload = self.artifact_payload(self.snapshot["snapshotId"])
        outcome = self.adopt(self.session_id, self.input_id, payload, request_id="adopt-1")
        self.assertEqual(outcome["status"], "committed")
        result = outcome["result"]
        self.assertRegex(result["artifactId"], r"^artifact-[0-9a-f]{12}$")
        self.assertEqual(result["version"], 1)
        self.assertEqual(result["status"], "published")
        self.assertEqual(result["sessionId"], self.session_id)
        self.assertEqual(result["inputId"], self.input_id)
        self.assertEqual(result["claimsCount"], 1)
        self.assertEqual(result["chartsCount"], 1)
        self.assertIn(
            {"kind": "market", "name": "tdx.raw+sina.qfq-factor", "version": "series-v1"},
            result["sources"],
        )
        self.assertEqual(result["methods"][0]["methodId"], "method-range")
        path = self.data_dir / "artifacts" / result["artifactId"] / "v1.json"
        self.assertTrue(path.is_file())
        detail = self.core.read("research.artifact", {"artifactId": result["artifactId"]})
        document = detail["artifact"]
        self.assertEqual(document["version"], 1)
        self.assertEqual(document["title"], payload["title"])
        self.assertEqual(document["body"], payload["body"])
        self.assertEqual(document["basis"]["snapshotId"], self.snapshot["snapshotId"])
        self.assertEqual(document["basis"]["securityCount"], 2)
        self.assertEqual(document["charts"][0]["chartId"], "chart-close")
        self.assertTrue(document["charts"][0]["series"][0]["values"])
        self.assertEqual(detail["versions"][0]["version"], 1)
        listed = self.core.read("research.artifacts")
        self.assertEqual(listed["total"], 1)
        self.assertEqual(listed["items"][0]["artifact"]["latestVersion"], 1)
        # 同身份重放不产生新版本。
        replay = self.adopt(self.session_id, self.input_id, payload, request_id="adopt-1")
        self.assertEqual(replay["status"], "replayed")
        self.assertEqual(self.core.read("research.artifacts")["total"], 1)

    def test_adopt_rejects_references_outside_fixed_input_without_publishing(self):
        bad_claims = [
            {"claimId": "claim-x", "text": "引用不存在的证据", "evidenceRefs": ["evidence-missing"]}
        ]
        with self.assertRaises(CoreError) as caught:
            self.adopt(
                self.session_id,
                self.input_id,
                self.artifact_payload(self.snapshot["snapshotId"], claims=bad_claims),
                request_id="adopt-bad-claim",
            )
        self.assertEqual(caught.exception.code, protocol.ERR_INVALID_INPUT)

        foreign = self.artifact_payload(
            self.snapshot["snapshotId"],
            evidence=[
                {"evidenceId": "evidence-series", "kind": "snapshot.security", "securityId": "600519.SH"}
            ],
            claims=[
                {"claimId": "claim-x", "text": "范围外证券", "evidenceRefs": ["evidence-series"]}
            ],
            charts=[],
        )
        with self.assertRaises(CoreError) as caught:
            self.adopt(self.session_id, self.input_id, foreign, request_id="adopt-foreign")
        self.assertIn("600519.SH", caught.exception.message)

        detail = self.core.read("research.snapshot", {"snapshotId": self.snapshot["snapshotId"]})
        rows = detail["securities"][0]["preview"]["bars"][-2:]
        wrong_date = self.artifact_payload(
            self.snapshot["snapshotId"],
            charts=[
                {
                    "chartId": "chart-close",
                    "title": "伪造日期",
                    "kind": "line",
                    "x": {"label": "交易日"},
                    "categories": ["2026-10-01"],
                    "series": [{"label": "收盘价", "unit": "元", "values": [10.0]}],
                    "evidenceRef": "evidence-series",
                }
            ],
        )
        with self.assertRaises(CoreError) as caught:
            self.adopt(self.session_id, self.input_id, wrong_date)
        self.assertIn("2026-10-01", caught.exception.message)

        self.assertEqual(self.core.read("research.artifacts")["total"], 0)
        self.assertEqual(list((self.data_dir / "artifacts").glob("artifact-*")), [])
        with self.assertRaises(CoreError) as caught:
            self.core.read("research.artifact", {"artifactId": "artifact-000000000000"})
        self.assertEqual(caught.exception.code, protocol.ERR_ARTIFACT_NOT_FOUND)
        self.assertIsNone(self.core.storage.get_receipt("adopt-bad-claim"))
        self.assertIsNone(self.core.storage.get_receipt("adopt-foreign"))

    def test_adopt_requires_bound_input_and_fixed_snapshot(self):
        payload = self.artifact_payload(self.snapshot["snapshotId"])
        with self.assertRaises(CoreError) as caught:
            self.execute("web-panel", "research.artifact.adopt", payload)
        self.assertEqual(caught.exception.code, protocol.ERR_INPUT_MISSING)

        unbound_session = "session-unbound"
        self.command_as(
            "web-panel",
            "collaboration.deliver",
            {
                "sessionId": unbound_session,
                "scope": {
                    "kind": "security",
                    "label": "600000.SH",
                    "securities": [
                        {"securityId": "600000.SH", "code": "600000", "name": "浦发银行"}
                    ],
                    "filters": None,
                    "groupId": None,
                },
                "reference": {
                    "source": "security-detail",
                    "applied": None,
                    "securityCount": 1,
                    "securities": [
                        {"securityId": "600000.SH", "code": "600000", "name": "浦发银行"}
                    ],
                },
                "label": "600000.SH",
            },
        )
        with self.assertRaises(CoreError) as caught:
            self.adopt(unbound_session, "input-does-not-exist", payload)
        self.assertEqual(caught.exception.code, protocol.ERR_INPUT_MISSING)

        other = self.capture(["600000.SH"], start="2026-11-01")
        with self.assertRaises(CoreError) as caught:
            self.adopt(self.session_id, self.input_id, self.artifact_payload(other["snapshotId"]))
        self.assertEqual(caught.exception.code, protocol.ERR_SNAPSHOT_NOT_FIXED)

        with self.assertRaises(CoreError) as caught:
            self.adopt(
                self.session_id,
                self.input_id,
                self.artifact_payload(self.snapshot["snapshotId"], artifact_id="artifact-000000000000"),
            )
        self.assertEqual(caught.exception.code, protocol.ERR_ARTIFACT_NOT_FOUND)

    def test_revision_creates_new_version_and_old_version_stays_readable(self):
        first = self.adopt(
            self.session_id, self.input_id, self.artifact_payload(self.snapshot["snapshotId"])
        )["result"]
        detail = self.core.read("research.snapshot", {"snapshotId": self.snapshot["snapshotId"]})
        rows = detail["securities"][0]["preview"]["bars"][-3:]
        changed_chart = {
            "chartId": "chart-close",
            "title": "收盘价走势",
            "kind": "line",
            "x": {"label": "交易日"},
            "categories": [row["date"] for row in rows],
            "series": [
                {
                    "label": "收盘价",
                    "unit": "元",
                    # 刻意改动一个已发布的数据点。
                    "values": [row["close"] + (0.5 if index == 2 else 0.0) for index, row in enumerate(rows)],
                }
            ],
            "evidenceRef": "evidence-series",
        }
        second = self.adopt(
            self.session_id,
            self.input_id,
            self.artifact_payload(
                self.snapshot["snapshotId"],
                artifact_id=first["artifactId"],
                change_note="修订一条论断与一组图表数据",
                claims=[
                    {
                        "claimId": "claim-trend",
                        "text": "修订后：区间收盘价先抑后扬。",
                        "evidenceRefs": ["evidence-series"],
                    }
                ],
                charts=[changed_chart],
            ),
        )["result"]
        self.assertEqual(second["version"], 2)
        old = self.core.read(
            "research.artifact", {"artifactId": first["artifactId"], "version": 1}
        )["artifact"]
        new = self.core.read(
            "research.artifact", {"artifactId": first["artifactId"], "version": 2}
        )["artifact"]
        self.assertEqual(old["claims"][0]["text"], "区间收盘价整体抬高，波动来自已保存的日线。")
        self.assertEqual(new["claims"][0]["text"], "修订后：区间收盘价先抑后扬。")
        self.assertNotEqual(
            old["charts"][0]["series"][0]["values"], new["charts"][0]["series"][0]["values"]
        )
        self.assertEqual(new["changeNote"], "修订一条论断与一组图表数据")
        comparison = self.core.read(
            "research.compare",
            {"artifactId": first["artifactId"], "left": 1, "right": 2},
        )
        self.assertTrue(comparison["differences"]["claims"][0]["id"] == "claim-trend")
        self.assertEqual(comparison["differences"]["claims"][0]["status"], "changed")
        self.assertEqual(comparison["differences"]["claims"][0]["before"], old["claims"][0]["text"])
        self.assertEqual(comparison["differences"]["claims"][0]["after"], new["claims"][0]["text"])
        charts = comparison["differences"]["charts"]
        self.assertEqual(charts[0]["status"], "changed")
        self.assertTrue(charts[0]["valuesChanged"])
        self.assertFalse(charts[0]["rowsChanged"])

    def test_selection_resolves_by_stable_identity_not_title_or_row_position(self):
        first = self.adopt(
            self.session_id, self.input_id, self.artifact_payload(self.snapshot["snapshotId"])
        )["result"]
        detail = self.core.read("research.snapshot", {"snapshotId": self.snapshot["snapshotId"]})
        rows = detail["securities"][0]["preview"]["bars"][-3:]
        second = self.adopt(
            self.session_id,
            self.input_id,
            self.artifact_payload(
                self.snapshot["snapshotId"],
                artifact_id=first["artifactId"],
                charts=[
                    {
                        # 标题与第一张图相同，行位置与顺序也变了。
                        "chartId": "chart-second",
                        "title": "收盘价走势",
                        "kind": "line",
                        "x": {"label": "交易日"},
                        "categories": [rows[2]["date"], rows[0]["date"], rows[1]["date"]],
                        "series": [
                            {
                                "label": "收盘价",
                                "unit": "元",
                                "values": [rows[2]["close"], rows[0]["close"], rows[1]["close"]],
                            }
                        ],
                        "evidenceRef": "evidence-series",
                    },
                    {
                        "chartId": "chart-close",
                        "title": "收盘价走势",
                        "kind": "line",
                        "x": {"label": "交易日"},
                        "categories": [rows[1]["date"], rows[2]["date"]],
                        "series": [
                            {"label": "收盘价", "unit": "元", "values": [rows[1]["close"], rows[2]["close"]]}
                        ],
                        "evidenceRef": "evidence-series",
                    },
                ],
            ),
        )["result"]
        self.assertEqual(second["version"], 2)
        old_row = self.core.read(
            "research.selection",
            {
                "artifactId": first["artifactId"],
                "version": 1,
                "objectKind": "row",
                "objectId": "chart-close:row:1",
            },
        )["selection"]
        self.assertEqual(old_row["version"], 1)
        self.assertEqual(old_row["row"]["chartId"], "chart-close")
        self.assertEqual(old_row["row"]["category"], rows[0]["date"])
        new_row = self.core.read(
            "research.selection",
            {
                "artifactId": first["artifactId"],
                "version": 2,
                "objectKind": "row",
                "objectId": "chart-second:row:1",
            },
        )["selection"]
        self.assertEqual(new_row["version"], 2)
        self.assertEqual(new_row["row"]["chartId"], "chart-second")
        self.assertEqual(new_row["row"]["category"], rows[2]["date"])
        chart = self.core.read(
            "research.selection",
            {
                "artifactId": first["artifactId"],
                "version": 2,
                "objectKind": "chart",
                "objectId": "chart-close",
            },
        )["selection"]
        self.assertEqual(len(chart["chart"]["categories"]), 2)
        with self.assertRaises(CoreError) as caught:
            self.core.read(
                "research.selection",
                {
                    "artifactId": first["artifactId"],
                    "version": 1,
                    "objectKind": "row",
                    "objectId": "chart-close:row:99",
                },
            )
        self.assertEqual(caught.exception.code, protocol.ERR_SELECTION_INVALID)

    def test_compare_requires_two_known_versions(self):
        adopted = self.adopt(
            self.session_id, self.input_id, self.artifact_payload(self.snapshot["snapshotId"])
        )["result"]
        with self.assertRaises(CoreError) as caught:
            self.core.read(
                "research.compare",
                {"artifactId": adopted["artifactId"], "left": 1, "right": 2},
            )
        self.assertEqual(caught.exception.code, protocol.ERR_ARTIFACT_NOT_FOUND)
        with self.assertRaises(CoreError) as caught:
            self.core.read(
                "research.compare",
                {"artifactId": adopted["artifactId"], "left": 1, "right": 1},
            )
        self.assertEqual(caught.exception.code, protocol.ERR_INVALID_INPUT)


class FollowupTest(ResearchTestBase):
    def setUp(self) -> None:
        super().setUp()
        self.snapshot = self.capture(["000001.SZ"], start="2026-10-01")
        self.input_id = self.prepare_session(self.snapshot)
        self.adopted = self.adopt(
            self.session_id,
            self.input_id,
            self.artifact_payload(self.snapshot["snapshotId"]),
        )["result"]

    @property
    def session_id(self) -> str:
        return "session-research"

    def followup(self, payload: dict, request_id: str | None = None) -> dict:
        return self.command_as("web-panel", "research.followup", payload, request_id)

    def test_followup_delivers_version_and_selection_identity(self):
        selection = {
            "sessionId": "session-followup",
            "artifactId": self.adopted["artifactId"],
            "version": 1,
            "objectKind": "row",
            "objectId": "chart-close:row:2",
        }
        first = self.followup(selection, "followup-1")
        delivery = first["delivery"]
        self.assertEqual(delivery["reference"]["source"], "artifact")
        self.assertEqual(delivery["reference"]["artifact"]["artifactId"], self.adopted["artifactId"])
        self.assertEqual(delivery["reference"]["artifact"]["version"], 1)
        self.assertEqual(delivery["reference"]["artifact"]["objectId"], "chart-close:row:2")
        self.assertIn(self.adopted["artifactId"], delivery["draftText"])
        self.assertIn("成果：", delivery["draftText"])
        self.assertIn("第 1 版", delivery["draftText"])
        self.assertEqual(first["selection"]["objectId"], "chart-close:row:2")
        # 同身份重放只登记一次交付。
        replay = self.followup(selection, "followup-1")
        self.assertEqual(replay["delivery"]["deliveryId"], delivery["deliveryId"])
        bound = self.bind("session-followup", delivery["token"], "msg-followup")
        self.assertEqual(
            bound["input"]["reference"]["artifact"]["objectId"], "chart-close:row:2"
        )
        # 发布新版后，已交付引用仍指向原版原选区。
        self.adopt(
            self.session_id,
            self.input_id,
            self.artifact_payload(
                self.snapshot["snapshotId"],
                artifact_id=self.adopted["artifactId"],
                title="第二版",
            ),
        )
        session = self.core.read("collaboration.session", {"sessionId": "session-followup"})
        stored = session["deliveries"][0]["reference"]["artifact"]
        self.assertEqual(stored["version"], 1)
        self.assertEqual(stored["objectId"], "chart-close:row:2")
        resolved = self.core.read(
            "research.selection",
            {
                "artifactId": self.adopted["artifactId"],
                "version": 1,
                "objectKind": "row",
                "objectId": "chart-close:row:2",
            },
        )["selection"]
        self.assertEqual(resolved["title"], self.adopted["title"])

    def test_followup_rejects_invalid_selection_and_reports_it(self):
        with self.assertRaises(CoreError) as caught:
            self.followup(
                {
                    "sessionId": "session-followup",
                    "artifactId": self.adopted["artifactId"],
                    "version": 1,
                    "objectKind": "chart",
                    "objectId": "chart-missing",
                }
            )
        self.assertEqual(caught.exception.code, protocol.ERR_SELECTION_INVALID)
        with self.assertRaises(CoreError) as caught:
            self.followup(
                {
                    "sessionId": "session-followup",
                    "artifactId": self.adopted["artifactId"],
                    "version": 9,
                    "objectKind": "claim",
                    "objectId": "claim-trend",
                }
            )
        self.assertEqual(caught.exception.code, protocol.ERR_ARTIFACT_NOT_FOUND)


class PublishRecoveryTest(ResearchTestBase):
    def setUp(self) -> None:
        super().setUp()
        self.snapshot = self.capture(["000001.SZ"], start="2026-10-01")
        self.session_id = "session-research"
        self.input_id = self.prepare_session(self.snapshot, self.session_id)

    def test_failed_write_leaves_no_version_and_retry_publishes_once(self):
        payload = self.artifact_payload(self.snapshot["snapshotId"])
        with mock.patch.object(
            type(self.core.research),
            "_publish_artifact_file",
            side_effect=CoreError(protocol.ERR_FILE_WRITE_FAILED, "注入写入失败"),
        ):
            with self.assertRaises(CoreError) as caught:
                self.adopt(self.session_id, self.input_id, payload, request_id="adopt-fail")
        self.assertEqual(caught.exception.code, protocol.ERR_FILE_WRITE_FAILED)
        self.assertIsNone(self.core.storage.get_receipt("adopt-fail"))
        self.assertEqual(self.core.read("research.artifacts")["total"], 0)
        self.assertEqual(self.core.storage.connection.execute(
            "SELECT COUNT(*) FROM research_publishes"
        ).fetchone()[0], 0)
        retried = self.adopt(self.session_id, self.input_id, payload, request_id="adopt-fail")
        self.assertEqual(retried["status"], "committed")
        self.assertEqual(retried["result"]["version"], 1)
        self.assertEqual(self.core.read("research.artifacts")["total"], 1)

    def test_recovery_registers_published_file_and_receipt_after_crash(self):
        payload = self.artifact_payload(self.snapshot["snapshotId"])
        original = self.core.research.adopt
        from dailyscreen_plugin.research import service as research_service

        def crash_after_file(*args, **kwargs):
            with mock.patch.object(
                research_service.store,
                "insert_artifact_version",
                side_effect=RuntimeError("模拟索引登记前崩溃"),
            ):
                return original(*args, **kwargs)

        with mock.patch.object(self.core.research, "adopt", side_effect=crash_after_file):
            with self.assertRaises(RuntimeError):
                self.adopt(self.session_id, self.input_id, payload, request_id="adopt-crash")
        self.assertIsNone(self.core.storage.get_receipt("adopt-crash"))
        self.assertEqual(self.core.read("research.artifacts")["total"], 0)
        pending = self.core.storage.connection.execute(
            "SELECT COUNT(*) FROM research_publishes"
        ).fetchone()[0]
        self.assertEqual(pending, 1)

        self.restart()
        self.assertEqual(self.core.research_recovery["recovered"][0]["requestId"], "adopt-crash")
        self.assertIsNotNone(self.core.storage.get_receipt("adopt-crash"))
        self.assertEqual(self.core.read("research.artifacts")["total"], 1)
        replay = self.adopt(self.session_id, self.input_id, payload, request_id="adopt-crash")
        self.assertEqual(replay["status"], "replayed")
        self.assertEqual(replay["result"]["version"], 1)
        self.assertEqual(self.core.read("research.artifacts")["total"], 1)

    def test_abandoned_publish_intent_removes_its_staged_file(self):
        from dailyscreen_plugin.research import store as research_store

        artifact_id = "artifact-00000000abcd"
        relative = f"artifacts/{artifact_id}/v1.json"
        staged = self.data_dir / "artifacts" / ".staging" / (
            __import__("hashlib").sha256(relative.encode("utf-8")).hexdigest()[:32] + ".json"
        )
        staged.parent.mkdir(parents=True, exist_ok=True)
        staged.write_text("{}", encoding="utf-8")
        with self.core.storage.transaction() as conn:
            research_store.insert_pending(
                conn,
                {
                    "requestId": "adopt-abandoned",
                    "artifactId": artifact_id,
                    "version": 1,
                    "file": relative,
                    "digest": "0" * 64,
                    "actorId": "agent-runner",
                    "fingerprint": "f" * 64,
                    "result": {"artifactId": artifact_id, "version": 1, "snapshotId": self.snapshot["snapshotId"]},
                    "createdAt": "2026-11-21T00:00:00.000Z",
                },
            )
        self.assertTrue(staged.is_file())
        self.restart()
        self.assertIn("adopt-abandoned", self.core.research_recovery["abandoned"])
        self.assertFalse(staged.exists(), "未发布的暂存文件按目标版本路径清理")
        self.assertIsNone(self.core.storage.get_receipt("adopt-abandoned"))

    def test_missing_artifact_file_is_reported_not_read_as_success(self):
        adopted = self.adopt(
            self.session_id, self.input_id, self.artifact_payload(self.snapshot["snapshotId"])
        )["result"]
        path = self.data_dir / "artifacts" / adopted["artifactId"] / "v1.json"
        path.unlink()
        self.restart()
        self.assertEqual(self.core.research_recovery["missing"][0]["version"], 1)
        with self.assertRaises(CoreError) as caught:
            self.core.read("research.artifact", {"artifactId": adopted["artifactId"]})
        self.assertEqual(caught.exception.code, protocol.ERR_ARTIFACT_FILE_MISSING)

    def test_orphan_snapshot_file_is_cleaned_at_startup_and_not_readable(self):
        snapshot = self.capture(["000001.SZ"])
        path = self.data_dir / "snapshots" / snapshot["snapshotId"] / "data.json"
        with self.core.storage.transaction() as conn:
            conn.execute("DELETE FROM research_snapshots WHERE snapshot_id = ?", (snapshot["snapshotId"],))
        self.assertTrue(path.is_file())
        self.restart()
        self.assertEqual(self.core.research_recovery["snapshotsCleaned"], 1)
        self.assertFalse(path.exists(), "没有索引行的快照目录在启动时清理，不留下永久孤立文件")
        with self.assertRaises(CoreError) as caught:
            self.core.read("research.snapshot", {"snapshotId": snapshot["snapshotId"]})
        self.assertEqual(caught.exception.code, protocol.ERR_SNAPSHOT_NOT_FOUND)


class SchemaUpgradeTest(unittest.TestCase):
    def test_v13_database_gains_research_tables(self):
        from dailyscreen_plugin.storage import Storage

        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp) / "data"
            core = Core(data_dir, catalog=CATALOG)
            core.close()
            db_path = data_dir / "dailyscreen.sqlite3"
            import sqlite3

            connection = sqlite3.connect(db_path)
            # 建库时已经到最新版本：先清掉 v17 的引用表，再退回 v13 重放 14..17。
            for table in (
                "collab_reference_bindings",
                "collab_references",
                "research_knowledge_adoptions",
                "research_knowledge",
                "research_knowledge_versions",
                "research_publishes",
                "research_artifact_versions",
                "research_artifacts",
                "research_snapshots",
            ):
                connection.execute(f"DROP TABLE {table}")
            connection.execute("UPDATE schema_meta SET version = 13")
            connection.commit()
            connection.close()

            storage = Storage(db_path)
            try:
                self.assertEqual(storage.migrate(), SCHEMA_VERSION)
                tables = {
                    row[0]
                    for row in storage.connection.execute(
                        "SELECT name FROM sqlite_master WHERE type = 'table'"
                    )
                }
                self.assertTrue(
                    {
                        "research_snapshots",
                        "research_artifacts",
                        "research_artifact_versions",
                        "research_publishes",
                        "research_knowledge_versions",
                        "research_knowledge",
                        "research_knowledge_adoptions",
                    }
                    <= tables
                )
                self.assertEqual(SCHEMA_VERSION, 18)
            finally:
                storage.close()


if __name__ == "__main__":
    unittest.main()

"""协作服务的行为测试：交付、输入依据、范围、挂起、在途写入与重启读回。

状态都经正式 Core 入口生成：先用真实 ``import.submit`` 发布候选，再经
``collaboration.*`` 命令与读取核对。期望值是手写的字面量；固定 4 只证券的名单
（`test_classification_service`）让范围与边界可精确构造。
"""

from __future__ import annotations

import sys
import tempfile
import unittest
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dailyscreen_plugin import protocol  # noqa: E402
from dailyscreen_plugin.core import Core, CoreError  # noqa: E402
from dailyscreen_plugin.storage import SCHEMA_VERSION  # noqa: E402
from test_classification_service import CATALOG, ClassificationTestBase  # noqa: E402

TOKEN_PATTERN = r"^dsi_[0-9a-f]{16}$"


class CollaborationTestBase(ClassificationTestBase):
    def setUp(self) -> None:
        super().setUp()
        self.import_codes("collab-import", ["000001", "600000", "600519"])

    # --- 调用辅助 ---

    def execute_as(self, actor, name: str, payload: dict, request_id: str | None = None) -> dict:
        return self.core.execute(
            request_id or f"{name}-{uuid.uuid4().hex[:10]}",
            actor,
            {"name": name, "input": payload},
        )

    def command_as(self, actor, name: str, payload: dict, request_id: str | None = None) -> dict:
        return self.execute_as(actor, name, payload, request_id)["result"]

    @staticmethod
    def human_actor(actor_id: str = "web-panel") -> dict:
        return {"id": actor_id, "kind": "human"}

    @staticmethod
    def agent_actor(
        session_id: str = "session-agent",
        input_id: str = "input-agent",
        tool_call_id: str = "call-1",
    ) -> dict:
        return {
            "id": "agent-runner",
            "kind": "agent",
            "sessionId": session_id,
            "inputId": input_id,
            "toolCallId": tool_call_id,
        }

    def stock_scope(
        self,
        security_ids: list[str],
        *,
        kind: str = "securities",
        label: str = "候选列表",
        filters: dict | None = None,
    ) -> dict:
        securities = []
        for security_id in security_ids:
            code, _, _ = security_id.partition(".")
            name = CATALOG.names_for([security_id]).get(security_id, code)
            securities.append({"securityId": security_id, "code": code, "name": name})
        return {
            "kind": kind,
            "label": label,
            "securities": securities,
            "filters": filters,
            "groupId": None,
        }

    def deliver(
        self,
        session_id: str = "session-a",
        security_ids: tuple[str, ...] = ("000001.SZ",),
        *,
        request_id: str | None = None,
        label: str = "候选 1 只",
        title: str | None = None,
        filters: dict | None = None,
    ) -> dict:
        scope = self.stock_scope(list(security_ids), filters=filters)
        payload = {
            "sessionId": session_id,
            "scope": scope,
            "reference": {
                "source": "candidate-list",
                "applied": scope["filters"],
                "securityCount": len(scope["securities"]),
                "securities": scope["securities"],
            },
            "label": label,
        }
        if title is not None:
            payload["title"] = title
        return self.command("collaboration.deliver", payload, request_id)

    def bind(
        self,
        session_id: str,
        token: str,
        native_message_id: str = "msg-1",
        *,
        request_id: str | None = None,
    ) -> dict:
        return self.command(
            "collaboration.input.bind",
            {"sessionId": session_id, "nativeMessageId": native_message_id, "token": token},
            request_id,
        )

    def deliver_bind(
        self,
        session_id: str = "session-a",
        security_ids: tuple[str, ...] = ("000001.SZ",),
        native_message_id: str = "msg-1",
    ) -> tuple[dict, dict]:
        delivered = self.deliver(session_id=session_id, security_ids=security_ids)
        bound = self.bind(session_id, delivered["delivery"]["token"], native_message_id)
        return delivered, bound["input"]

    def begin(
        self,
        domain_request_id: str,
        session_id: str,
        input_id: str,
        objects: list[dict],
        *,
        request_id: str | None = None,
        tool_call_id: str | None = "call-1",
    ) -> dict:
        payload = {
            "requestId": domain_request_id,
            "sessionId": session_id,
            "inputId": input_id,
            "toolCallId": tool_call_id,
            "objects": objects,
        }
        return self.command("collaboration.write.begin", payload, request_id)

    def settle(
        self,
        domain_request_id: str,
        status: str = "committed",
        *,
        request_id: str | None = None,
        note: str | None = None,
    ) -> dict:
        payload: dict = {"requestId": domain_request_id, "status": status}
        if note is not None:
            payload["note"] = note
        return self.command("collaboration.write.settle", payload, request_id)

    def hold(self, session_id: str, reason: str = "用户暂停") -> dict:
        return self.command("collaboration.hold", {"sessionId": session_id, "reason": reason})

    def resume(self, session_id: str) -> dict:
        return self.command("collaboration.resume", {"sessionId": session_id})

    def overview(self) -> dict:
        return self.core.read("collaboration.overview")

    def session_read(self, session_id: str) -> dict:
        return self.core.read("collaboration.session", {"sessionId": session_id})

    def input_read(self, session_id: str, native_message_id: str) -> dict:
        return self.core.read(
            "collaboration.input",
            {"sessionId": session_id, "nativeMessageId": native_message_id},
        )

    def conflicts_read(self, **payload) -> list[dict]:
        return self.core.read("collaboration.conflicts", payload)["conflicts"]


class SchemaTest(unittest.TestCase):
    def test_schema_v19_creates_collaboration_research_and_monitoring_tables(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            core = Core(Path(tmp) / "data", catalog=CATALOG, monitoring_auto=False)
            try:
                self.assertEqual(SCHEMA_VERSION, 19)
                self.assertEqual(core.schema_version, 19)
                tables = {
                    row[0]
                    for row in core.storage.connection.execute(
                        "SELECT name FROM sqlite_master WHERE type = 'table'"
                    )
                }
                self.assertTrue(
                    {
                        "collab_sessions",
                        "collab_deliveries",
                        "collab_inputs",
                        "collab_writes",
                        "collab_conflicts",
                        "collab_references",
                        "collab_reference_bindings",
                        "research_snapshots",
                        "research_artifacts",
                        "research_artifact_versions",
                        "research_publishes",
                        "research_knowledge_versions",
                        "research_knowledge",
                        "research_knowledge_adoptions",
                        "observation_star_events",
                        "monitor_rules",
                        "monitor_rule_versions",
                        "monitor_runs",
                        "monitor_evaluations",
                        "monitor_results",
                        "monitor_group_scopes",
                        "monitor_hit_views",
                        "monitor_reviews",
                        "monitor_review_results",
                    }
                    <= tables
                )
                indexes = {
                    row[0]
                    for row in core.storage.connection.execute(
                        "SELECT name FROM sqlite_master WHERE type = 'index'"
                    )
                }
                self.assertTrue(
                    {
                        "collab_writes_state",
                        "collab_conflicts_object",
                        "collab_inputs_session",
                        "collab_references_session",
                        "collab_reference_bindings_message",
                        "research_artifacts_updated",
                        "research_artifact_versions_snapshot",
                    }
                    <= indexes
                )
                delivery_columns = {
                    row[1]
                    for row in core.storage.connection.execute(
                        "PRAGMA table_info(collab_deliveries)"
                    )
                }
                self.assertIn("draft_text", delivery_columns)
                self.assertIn("token", delivery_columns)
                conflict_columns = {
                    row[1]
                    for row in core.storage.connection.execute(
                        "PRAGMA table_info(collab_conflicts)"
                    )
                }
                self.assertIn("human_input_json", conflict_columns)
                self.assertIn("human_actor_id", conflict_columns)
                self.assertIn("human_fingerprint", conflict_columns)
                self.assertIn("objects_json", conflict_columns)
                self.assertIn("agent_writes_json", conflict_columns)
                hit_view_columns = {
                    row[1]
                    for row in core.storage.connection.execute(
                        "PRAGMA table_info(monitor_hit_views)"
                    )
                }
                self.assertIn("evidence_digest", hit_view_columns)
            finally:
                core.close()


class DeliveryTest(CollaborationTestBase):
    def test_deliver_registers_delivery_session_and_draft(self) -> None:
        delivered = self.deliver(
            session_id="session-a",
            security_ids=("000001.SZ", "600000.SH"),
            label="候选 2 只",
            title="归类会话",
        )
        delivery = delivered["delivery"]
        session = delivered["session"]
        self.assertRegex(delivery["token"], TOKEN_PATTERN)
        self.assertEqual(delivery["deliveryId"], f"delivery-{delivery['deliveryId'].split('-', 1)[1]}")
        self.assertEqual(delivery["sessionId"], "session-a")
        self.assertEqual(delivery["state"], "draft")
        self.assertIsNone(delivery["inputId"])
        self.assertEqual(delivery["label"], "候选 2 只")
        self.assertEqual(
            [item["securityId"] for item in delivery["scope"]["securities"]],
            ["000001.SZ", "600000.SH"],
        )
        self.assertEqual(
            delivery["reference"],
            {
                "source": "candidate-list",
                "applied": None,
                "securityCount": 2,
                "securities": delivery["scope"]["securities"],
            },
        )
        self.assertIn("DailyScreen 委派 · 候选 2 只", delivery["draftText"])
        self.assertIn(f"输入依据 {delivery['token']}", delivery["draftText"])
        self.assertIn("范围：候选/观察列表（2 只）", delivery["draftText"])
        self.assertIn("证券：000001 平安银行、600000 浦发银行", delivery["draftText"])
        self.assertEqual(session["sessionId"], "session-a")
        self.assertEqual(session["title"], "归类会话")
        self.assertEqual(session["hold"]["state"], "none")
        self.assertEqual(session["deliveryCount"], 1)
        self.assertEqual(session["inputCount"], 0)

    def test_deliver_replay_is_same_delivery_and_changed_content_conflicts(self) -> None:
        first = self.execute_as(
            self.human_actor(),
            "collaboration.deliver",
            {
                "sessionId": "session-a",
                "scope": self.stock_scope(["000001.SZ"]),
                "reference": {
                    "source": "security-detail",
                    "applied": None,
                    "securityCount": 1,
                    "securities": self.stock_scope(["000001.SZ"])["securities"],
                },
                "label": "个股 000001",
            },
            "deliver-1",
        )
        replay = self.execute_as(
            self.human_actor(),
            "collaboration.deliver",
            {
                "sessionId": "session-a",
                "scope": self.stock_scope(["000001.SZ"]),
                "reference": {
                    "source": "security-detail",
                    "applied": None,
                    "securityCount": 1,
                    "securities": self.stock_scope(["000001.SZ"])["securities"],
                },
                "label": "个股 000001",
            },
            "deliver-1",
        )
        self.assertEqual(first["status"], "committed")
        self.assertEqual(replay["status"], "replayed")
        self.assertEqual(
            replay["result"]["delivery"]["deliveryId"], first["result"]["delivery"]["deliveryId"]
        )
        self.assertEqual(self.overview()["sessions"][0]["deliveryCount"], 1)

        with self.assertRaises(CoreError) as caught:
            self.execute_as(
                self.human_actor(),
                "collaboration.deliver",
                {
                    "sessionId": "session-a",
                    "scope": self.stock_scope(["000001.SZ"]),
                    "reference": {
                        "source": "security-detail",
                        "applied": None,
                        "securityCount": 1,
                        "securities": self.stock_scope(["000001.SZ"])["securities"],
                    },
                    "label": "改过标签",
                },
                "deliver-1",
            )
        self.assertEqual(caught.exception.code, protocol.ERR_REQUEST_CONFLICT)

    def test_deliver_rejects_scope_over_limit(self) -> None:
        securities = [
            {"securityId": f"{index:06d}.SZ", "code": f"{index:06d}", "name": f"证券{index}"}
            for index in range(501)
        ]
        with self.assertRaises(CoreError) as caught:
            self.command(
                "collaboration.deliver",
                {
                    "sessionId": "session-a",
                    "scope": {"kind": "securities", "label": "全部", "securities": securities},
                    "reference": {
                        "source": "candidate-list",
                        "applied": None,
                        "securityCount": 501,
                        "securities": securities,
                    },
                    "label": "全部候选",
                },
            )
        self.assertEqual(caught.exception.code, protocol.ERR_INVALID_INPUT)
        self.assertIn("500", caught.exception.message)

    def test_overview_session_and_input_reads(self) -> None:
        delivered, input_row = self.deliver_bind()
        self.begin("write-read", "session-a", input_row["inputId"], [
            {"kind": "candidate", "id": "000001.SZ"}
        ])
        overview = self.overview()
        self.assertEqual(len(overview["sessions"]), 1)
        self.assertEqual(overview["sessions"][0]["sessionId"], "session-a")
        self.assertEqual(len(overview["writes"]), 1)
        self.assertEqual(overview["writes"][0]["state"], "inflight")
        self.assertEqual(overview["conflicts"], [])

        read = self.session_read("session-a")
        self.assertEqual(read["session"]["sessionId"], "session-a")
        self.assertEqual(len(read["deliveries"]), 1)
        self.assertEqual(read["deliveries"][0]["deliveryId"], delivered["delivery"]["deliveryId"])
        self.assertEqual(len(read["inputs"]), 1)
        self.assertEqual(read["inputs"][0]["inputId"], input_row["inputId"])
        self.assertEqual(len(read["writes"]), 1)
        self.assertEqual(read["conflicts"], [])

        found = self.input_read("session-a", "msg-1")["input"]
        self.assertEqual(found["inputId"], input_row["inputId"])
        self.assertIsNone(self.input_read("session-a", "msg-missing")["input"])

    def test_session_read_of_unlinked_session_is_refused(self) -> None:
        with self.assertRaises(CoreError) as caught:
            self.session_read("session-missing")
        self.assertEqual(caught.exception.code, protocol.ERR_SESSION_NOT_LINKED)


class InputBindTest(CollaborationTestBase):
    def test_bind_fixes_scope_reference_and_delegation_authorization(self) -> None:
        delivered = self.deliver(session_id="session-a", security_ids=("000001.SZ", "600000.SH"))
        bound = self.bind("session-a", delivered["delivery"]["token"], "msg-42")
        input_row = bound["input"]
        self.assertTrue(input_row["inputId"].startswith("input-"))
        self.assertEqual(input_row["sessionId"], "session-a")
        self.assertEqual(input_row["nativeMessageId"], "msg-42")
        self.assertEqual(input_row["deliveryId"], delivered["delivery"]["deliveryId"])
        self.assertIsNone(input_row["parentInputId"])
        self.assertEqual(input_row["scope"], delivered["delivery"]["scope"])
        self.assertEqual(input_row["reference"], delivered["delivery"]["reference"])
        self.assertEqual(input_row["authorization"]["kind"], "delegation")
        self.assertEqual(input_row["authorization"]["actorId"], "web-panel")
        self.assertRegex(input_row["authorization"]["delegatedAt"], r"Z$")
        delivery_now = self.session_read("session-a")["deliveries"][0]
        self.assertEqual(delivery_now["state"], "delegated")
        self.assertEqual(delivery_now["inputId"], input_row["inputId"])
        self.assertEqual(delivery_now["nativeMessageId"], "msg-42")

    def test_bind_is_idempotent_by_native_message(self) -> None:
        delivered = self.deliver()
        token = delivered["delivery"]["token"]
        first = self.bind("session-a", token, "msg-1", request_id="bind-1")
        second = self.bind("session-a", token, "msg-1", request_id="bind-2")
        self.assertEqual(first["input"]["inputId"], second["input"]["inputId"])
        self.assertEqual(self.session_read("session-a")["session"]["inputCount"], 1)

    def test_bind_rejects_unknown_wrong_session_and_reused_token(self) -> None:
        self.deliver(session_id="session-a")
        with self.assertRaises(CoreError) as unknown:
            self.bind("session-a", "dsi_" + "0" * 16, "msg-1")
        self.assertEqual(unknown.exception.code, protocol.ERR_DELIVERY_NOT_FOUND)

        other = self.deliver(session_id="session-b")
        with self.assertRaises(CoreError) as wrong_session:
            self.bind("session-a", other["delivery"]["token"], "msg-1")
        self.assertEqual(wrong_session.exception.code, protocol.ERR_TOKEN_MISMATCH)

        delivered = self.deliver(session_id="session-a")
        self.bind("session-a", delivered["delivery"]["token"], "msg-1")
        with self.assertRaises(CoreError) as reused:
            self.bind("session-a", delivered["delivery"]["token"], "msg-2")
        self.assertEqual(reused.exception.code, protocol.ERR_TOKEN_MISMATCH)

        with self.assertRaises(CoreError) as malformed:
            self.bind("session-a", "dsi_not-a-token", "msg-3")
        self.assertEqual(malformed.exception.code, protocol.ERR_TOKEN_MISMATCH)

    def test_bind_to_unlinked_session_is_refused(self) -> None:
        delivered = self.deliver(session_id="session-b")
        with self.assertRaises(CoreError) as caught:
            self.bind("session-a", delivered["delivery"]["token"], "msg-1")
        # session-a 此时还没有交付，先命中会话未关联；绑定自身不会创建会话。
        self.assertEqual(caught.exception.code, protocol.ERR_SESSION_NOT_LINKED)


class WriteTest(CollaborationTestBase):
    def test_begin_receipt_rejects_changed_actor_command_and_domain_request(self) -> None:
        _, input_row = self.deliver_bind()
        input_id = input_row["inputId"]
        objects = [{"kind": "candidate", "id": "000001.SZ"}]
        self.begin("domain-original", "session-a", input_id, objects, request_id="begin-original")
        self.begin("domain-other", "session-a", input_id, objects, request_id="begin-other")
        self.command("smoke.echo", {"message": "unrelated"}, "echo-original")
        payload = {
            "requestId": "domain-original", "sessionId": "session-a",
            "inputId": input_id, "toolCallId": "call-new", "objects": objects,
        }
        for request_id, actor_id, domain_id in (
            ("begin-original", "other-actor", "domain-original"),
            ("echo-original", "web-panel", "domain-original"),
            ("begin-original", "web-panel", "domain-other"),
        ):
            with self.subTest(request_id=request_id, actor_id=actor_id, domain_id=domain_id):
                with self.assertRaises(CoreError) as caught:
                    self.core.execute(request_id, actor_id, {
                        "name": "collaboration.write.begin",
                        "input": {**payload, "requestId": domain_id},
                    })
                self.assertEqual(caught.exception.code, "request-conflict")

    def test_write_begin_and_settle_are_idempotent(self) -> None:
        _, input_row = self.deliver_bind()
        input_id = input_row["inputId"]
        write = self.begin(
            "domain-write-1", "session-a", input_id, [{"kind": "candidate", "id": "000001.SZ"}]
        )["write"]
        self.assertEqual(write["requestId"], "domain-write-1")
        self.assertEqual(write["sessionId"], "session-a")
        self.assertEqual(write["inputId"], input_id)
        self.assertEqual(write["toolCallId"], "call-1")
        self.assertEqual(write["objectKind"], "candidate")
        self.assertEqual(write["objectId"], "000001.SZ")
        self.assertEqual(write["state"], "inflight")
        self.assertIsNone(write["settledAt"])

        replay = self.begin(
            "domain-write-1", "session-a", input_id, [{"kind": "candidate", "id": "000001.SZ"}],
            request_id="begin-again",
        )["write"]
        self.assertEqual(replay, write)

        with self.assertRaises(CoreError) as changed:
            self.begin(
                "domain-write-1", "session-a", input_id, [{"kind": "candidate", "id": "600000.SH"}]
            )
        self.assertEqual(changed.exception.code, protocol.ERR_REQUEST_CONFLICT)

        settled = self.settle("domain-write-1")["write"]
        self.assertEqual(settled["state"], "committed")
        self.assertRegex(settled["settledAt"], r"Z$")
        replay_settle = self.settle("domain-write-1", request_id="settle-again")["write"]
        self.assertEqual(replay_settle["settledAt"], settled["settledAt"])

        with self.assertRaises(CoreError) as changed_status:
            self.settle("domain-write-1", "failed")
        self.assertEqual(changed_status.exception.code, protocol.ERR_STATE_CONFLICT)

        with self.assertRaises(CoreError) as missing:
            self.settle("domain-write-missing")
        self.assertEqual(missing.exception.code, protocol.ERR_NOT_FOUND)

        self.begin(
            "domain-write-failed", "session-a", input_id, [{"kind": "candidate", "id": "000001.SZ"}],
            request_id="begin:domain-write-failed",
        )
        failed = self.settle("domain-write-failed", "failed")["write"]
        self.assertEqual(failed["state"], "failed")
        self.assertRegex(failed["settledAt"], r"Z$")
        for outer_id in ("begin:domain-write-failed", "begin-failed-again"):
            with self.assertRaises(CoreError) as terminal:
                self.begin(
                    "domain-write-failed", "session-a", input_id,
                    [{"kind": "candidate", "id": "000001.SZ"}], request_id=outer_id,
                )
            self.assertEqual(terminal.exception.code, protocol.ERR_STATE_CONFLICT)

    def test_begin_retry_ignores_tool_call_id_but_checks_content(self) -> None:
        """同一次领域写入换工具调用重试读回同一条；换会话/输入/对象仍是 request-conflict。"""
        _, input_row = self.deliver_bind(security_ids=("000001.SZ", "600000.SH"))
        input_id = input_row["inputId"]
        objects = [{"kind": "candidate", "id": "000001.SZ"}]
        first = self.begin(
            "domain-retry",
            "session-a",
            input_id,
            objects,
            request_id="begin-retry-1",
            tool_call_id="call-old",
        )["write"]
        self.assertEqual(first["toolCallId"], "call-old")

        # 同一外层 requestId（命中既有回执）换 toolCallId：身份回调忽略工具调用。
        replay = self.begin(
            "domain-retry",
            "session-a",
            input_id,
            objects,
            request_id="begin-retry-1",
            tool_call_id="call-new",
        )["write"]
        self.assertEqual(replay, first)

        # 换外层 requestId 与 toolCallId：写入行比较也忽略工具调用。
        again = self.begin(
            "domain-retry",
            "session-a",
            input_id,
            objects,
            request_id="begin-retry-2",
            tool_call_id="call-newer",
        )["write"]
        self.assertEqual(again["requestId"], "domain-retry")
        self.assertEqual(again["toolCallId"], "call-old")

        with self.assertRaises(CoreError) as changed_objects:
            self.begin(
                "domain-retry",
                "session-a",
                input_id,
                [{"kind": "candidate", "id": "600000.SH"}],
                request_id="begin-retry-3",
            )
        self.assertEqual(changed_objects.exception.code, protocol.ERR_REQUEST_CONFLICT)
        # 同一外层 requestId 换对象：由 CommandSpec.identity 拒绝，不重写写入行。
        with self.assertRaises(CoreError) as changed_objects_replay:
            self.begin(
                "domain-retry",
                "session-a",
                input_id,
                [{"kind": "candidate", "id": "600000.SH"}],
                request_id="begin-retry-1",
            )
        self.assertEqual(changed_objects_replay.exception.code, protocol.ERR_REQUEST_CONFLICT)

        second_delivery = self.deliver(session_id="session-a", security_ids=("000001.SZ",))
        second_input = self.bind(
            "session-a", second_delivery["delivery"]["token"], "msg-2"
        )["input"]
        with self.assertRaises(CoreError) as changed_input:
            self.begin(
                "domain-retry",
                "session-a",
                second_input["inputId"],
                objects,
                request_id="begin-retry-4",
            )
        self.assertEqual(changed_input.exception.code, protocol.ERR_REQUEST_CONFLICT)

        _, other_input = self.deliver_bind(session_id="session-b")
        with self.assertRaises(CoreError) as changed_session:
            self.begin(
                "domain-retry",
                "session-b",
                other_input["inputId"],
                objects,
                request_id="begin-retry-5",
            )
        self.assertEqual(changed_session.exception.code, protocol.ERR_REQUEST_CONFLICT)
        self.assertEqual(
            self.session_read("session-a")["writes"][0]["toolCallId"], "call-old"
        )

    def test_begin_accepts_up_to_500_objects(self) -> None:
        """一次写入的对象上限与工具 schema/交付范围一致（500）。"""
        securities = [
            {"securityId": f"9{index:05d}.SZ", "code": f"9{index:05d}", "name": f"证券{index}"}
            for index in range(500)
        ]
        delivered = self.command(
            "collaboration.deliver",
            {
                "sessionId": "session-wide",
                "scope": {
                    "kind": "securities",
                    "label": "全部候选",
                    "securities": securities,
                },
                "reference": {
                    "source": "candidate-list",
                    "applied": None,
                    "securityCount": 500,
                    "securities": securities,
                },
                "label": "全部候选 500 只",
            },
        )
        bound = self.bind("session-wide", delivered["delivery"]["token"])
        objects = [{"kind": "security", "id": item["securityId"]} for item in securities]
        write = self.begin(
            "write-500", "session-wide", bound["input"]["inputId"], objects
        )["write"]
        self.assertEqual(write["state"], "inflight")
        self.assertEqual(write["objectId"], "900000.SZ")

        with self.assertRaises(CoreError) as overflow:
            self.begin(
                "write-501",
                "session-wide",
                bound["input"]["inputId"],
                objects + [{"kind": "security", "id": "overflow.SZ"}],
            )
        self.assertEqual(overflow.exception.code, protocol.ERR_INVALID_INPUT)
        self.assertIn("500", overflow.exception.message)

    def test_begin_rejects_out_of_scope_unbound_and_unlinked_sessions(self) -> None:
        _, input_row = self.deliver_bind(security_ids=("000001.SZ",))
        with self.assertRaises(CoreError) as out_of_scope:
            self.begin(
                "write-out", "session-a", input_row["inputId"],
                [{"kind": "candidate", "id": "600000.SH"}],
            )
        self.assertEqual(out_of_scope.exception.code, protocol.ERR_OUT_OF_SCOPE)
        self.assertIn("600000.SH", out_of_scope.exception.message)

        self.deliver(session_id="session-b")
        with self.assertRaises(CoreError) as unbound:
            self.begin(
                "write-unbound", "session-b", "input-missing",
                [{"kind": "candidate", "id": "000001.SZ"}],
            )
        self.assertEqual(unbound.exception.code, protocol.ERR_INPUT_NOT_READY)

        with self.assertRaises(CoreError) as unlinked:
            self.begin(
                "write-unlinked", "session-c", "input-c",
                [{"kind": "candidate", "id": "000001.SZ"}],
            )
        self.assertEqual(unlinked.exception.code, protocol.ERR_SESSION_NOT_LINKED)

    def test_begin_resolves_security_and_note_objects(self) -> None:
        _, input_row = self.deliver_bind()
        input_id = input_row["inputId"]
        note = self.command(
            "note.create", {"securityId": "000001.SZ", "body": "范围测试"}
        )["note"]
        security_write = self.begin(
            "write-security", "session-a", input_id, [{"kind": "security", "id": "000001.SZ"}]
        )["write"]
        self.assertEqual(security_write["objectKind"], "security")
        note_write = self.begin(
            "write-note", "session-a", input_id, [{"kind": "note", "id": note["noteId"]}]
        )["write"]
        self.assertEqual(note_write["objectId"], note["noteId"])

        with self.assertRaises(CoreError) as missing_note:
            self.begin(
                "write-missing-note", "session-a", input_id,
                [{"kind": "note", "id": "note-missing"}],
            )
        self.assertEqual(missing_note.exception.code, protocol.ERR_NOT_FOUND)

    def test_begin_rejects_execute_and_domain_request_identity_collision(self) -> None:
        _, input_row = self.deliver_bind()
        with self.assertRaises(CoreError) as caught:
            self.execute_as(
                self.human_actor(),
                "collaboration.write.begin",
                {
                    "requestId": "same-request-id",
                    "sessionId": "session-a",
                    "inputId": input_row["inputId"],
                    "toolCallId": None,
                    "objects": [{"kind": "candidate", "id": "000001.SZ"}],
                },
                "same-request-id",
            )
        self.assertEqual(caught.exception.code, protocol.ERR_INVALID_INPUT)
        self.assertIn("requestId", caught.exception.message)


class HoldTest(CollaborationTestBase):
    def test_hold_blocks_writes_and_resume_restores(self) -> None:
        _, input_row = self.deliver_bind()
        held = self.hold("session-a", "用户暂停归类")["session"]
        self.assertEqual(held["hold"]["state"], "held")
        self.assertEqual(held["hold"]["reason"], "用户暂停归类")
        self.assertRegex(held["hold"]["heldAt"], r"Z$")

        with self.assertRaises(CoreError) as blocked:
            self.begin(
                "write-held", "session-a", input_row["inputId"],
                [{"kind": "candidate", "id": "000001.SZ"}],
            )
        self.assertEqual(blocked.exception.code, protocol.ERR_SESSION_HELD)

        resumed = self.resume("session-a")["session"]
        self.assertEqual(resumed["hold"]["state"], "released")
        self.assertRegex(resumed["hold"]["releasedAt"], r"Z$")
        write = self.begin(
            "write-after-resume", "session-a", input_row["inputId"],
            [{"kind": "candidate", "id": "000001.SZ"}],
        )["write"]
        self.assertEqual(write["state"], "inflight")

        with self.assertRaises(CoreError) as not_held:
            self.resume("session-a")
        self.assertEqual(not_held.exception.code, protocol.ERR_STATE_CONFLICT)

    def test_hold_requires_linked_session(self) -> None:
        with self.assertRaises(CoreError) as caught:
            self.hold("session-missing")
        self.assertEqual(caught.exception.code, protocol.ERR_SESSION_NOT_LINKED)


class ChildScopeTest(CollaborationTestBase):
    def register_child(
        self,
        parent_session_id: str = "session-a",
        child_session_id: str = "session-child",
        *,
        parent_input_id: str | None = None,
        **payload,
    ) -> dict:
        body: dict = {
            "parentSessionId": parent_session_id,
            "childSessionId": child_session_id,
            "runId": payload.get("runId", "run-1"),
            "provider": payload.get("provider", "dsh-subagent"),
            "local": payload.get("local", True),
        }
        if parent_input_id is not None:
            body["parentInputId"] = parent_input_id
        return self.command("collaboration.child.register", body)

    def test_registered_child_writes_only_within_parent_scope(self) -> None:
        _, input_row = self.deliver_bind(
            security_ids=("000001.SZ", "600000.SH")
        )
        registered = self.register_child(parent_input_id=input_row["inputId"])
        child = registered["session"]
        self.assertEqual(child["sessionId"], "session-child")
        self.assertEqual(child["parentSessionId"], "session-a")
        self.assertEqual(registered["parentInputId"], input_row["inputId"])
        self.assertEqual(registered["scope"], input_row["scope"])

        accepted = self.begin(
            "child-write-1", "session-child", "child-input-1",
            [{"kind": "candidate", "id": "600000.SH"}],
        )["write"]
        self.assertEqual(accepted["sessionId"], "session-child")
        self.assertEqual(accepted["inputId"], "child-input-1")

        with self.assertRaises(CoreError) as outside:
            self.begin(
                "child-write-2", "session-child", "child-input-1",
                [{"kind": "candidate", "id": "600519.SH"}],
            )
        self.assertEqual(outside.exception.code, protocol.ERR_OUT_OF_SCOPE)
        self.assertIn("600519.SH", outside.exception.message)

    def test_direct_child_delivery_fixes_subset_and_propagates_to_grandchild(self) -> None:
        _, parent = self.deliver_bind(security_ids=("000001.SZ", "600000.SH"))
        self.register_child(parent_input_id=parent["inputId"])
        with self.assertRaises(CoreError) as outside:
            self.deliver(session_id="session-child", security_ids=("600519.SH",))
        self.assertEqual(outside.exception.code, protocol.ERR_OUT_OF_SCOPE)
        _, child_input = self.deliver_bind(
            session_id="session-child", security_ids=("000001.SZ",), native_message_id="child-direct"
        )
        self.assertEqual(child_input["parentInputId"], parent["inputId"])
        self.restart()
        session = self.core.read("collaboration.session", {"sessionId": "session-child"})["session"]
        self.assertEqual(session["childDelegation"]["parentInputId"], parent["inputId"])
        scoped = self.core.read("collaboration.input", {
            "inputId": child_input["inputId"], "sessionId": "session-child",
        })["input"]
        self.assertEqual([item["securityId"] for item in scoped["scope"]["securities"]], ["000001.SZ"])
        with self.assertRaises(CoreError) as widened:
            self.begin("child-widened", "session-child", child_input["inputId"], [
                {"kind": "candidate", "id": "600000.SH"},
            ])
        self.assertEqual(widened.exception.code, protocol.ERR_OUT_OF_SCOPE)
        leaf = self.register_child(
            parent_session_id="session-child", child_session_id="session-leaf",
            parent_input_id=child_input["inputId"],
        )
        self.assertEqual(leaf["scope"], child_input["scope"])

    def test_child_can_begin_with_parent_input_id(self) -> None:
        """Host 可以把 child.register 返回的 parentInputId 直接作为子会话 begin 的 inputId。"""
        _, input_row = self.deliver_bind(security_ids=("000001.SZ", "600000.SH"))
        registered = self.register_child(parent_input_id=input_row["inputId"])
        self.assertEqual(registered["scope"], input_row["scope"])
        parent_input_id = registered["parentInputId"]
        self.assertEqual(parent_input_id, input_row["inputId"])

        write = self.begin(
            "child-parent-input-write",
            "session-child",
            parent_input_id,
            [{"kind": "candidate", "id": "000001.SZ"}],
        )["write"]
        self.assertEqual(write["sessionId"], "session-child")
        self.assertEqual(write["inputId"], parent_input_id)

        with self.assertRaises(CoreError) as outside:
            self.begin(
                "child-parent-input-outside",
                "session-child",
                parent_input_id,
                [{"kind": "candidate", "id": "600519.SH"}],
            )
        self.assertEqual(outside.exception.code, protocol.ERR_OUT_OF_SCOPE)

    def test_unregistered_session_has_no_scope_even_with_history(self) -> None:
        self.deliver_bind()
        with self.assertRaises(CoreError) as caught:
            self.begin(
                "unknown-session-write", "session-unknown", "input-unknown",
                [{"kind": "candidate", "id": "000001.SZ"}],
            )
        self.assertEqual(caught.exception.code, protocol.ERR_SESSION_NOT_LINKED)

    def test_child_register_fixes_parent_input_and_null_can_upgrade(self) -> None:
        delivered = self.deliver(session_id="session-a")
        first = self.register_child()
        self.assertIsNone(first["parentInputId"])
        self.assertIsNone(first["scope"])
        self.assertEqual(first["session"]["parentSessionId"], "session-a")

        # 父未委派：子会话只读，领域写入直接拒绝。
        with self.assertRaises(CoreError) as no_scope:
            self.begin(
                "child-before-input", "session-child", "child-input-1",
                [{"kind": "candidate", "id": "000001.SZ"}],
            )
        self.assertEqual(no_scope.exception.code, protocol.ERR_INPUT_NOT_READY)

        bound = self.bind("session-a", delivered["delivery"]["token"], "msg-1")
        # 父委派后必须带 parentInputId 重新登记：不回退到「父最近一条输入」。
        with self.assertRaises(CoreError) as still_read_only:
            self.begin(
                "child-still-lazy", "session-child", "child-input-1",
                [{"kind": "candidate", "id": "000001.SZ"}],
            )
        self.assertEqual(still_read_only.exception.code, protocol.ERR_INPUT_NOT_READY)

        reregistered = self.register_child(parent_input_id=bound["input"]["inputId"])
        self.assertEqual(reregistered["parentInputId"], bound["input"]["inputId"])
        self.assertEqual(reregistered["scope"], bound["input"]["scope"])
        write = self.begin(
            "child-after-input", "session-child", reregistered["parentInputId"],
            [{"kind": "candidate", "id": "000001.SZ"}],
        )["write"]
        self.assertEqual(write["sessionId"], "session-child")

        other = self.deliver(session_id="session-b")
        self.bind("session-b", other["delivery"]["token"], "msg-1")
        with self.assertRaises(CoreError) as other_parent:
            self.register_child(parent_session_id="session-b", child_session_id="session-child")
        self.assertEqual(other_parent.exception.code, protocol.ERR_CONFLICT_STATE)

    def test_child_without_parent_input_is_read_only_after_parent_binds(self) -> None:
        """父委派不会替子会话猜范围：未重新登记时写入是 input-not-ready。"""
        delivered = self.deliver(session_id="session-a")
        first = self.register_child()
        self.assertIsNone(first["parentInputId"])
        self.bind("session-a", delivered["delivery"]["token"], "msg-1")

        with self.assertRaises(CoreError) as no_scope:
            self.begin(
                "child-lazy-write", "session-child", "child-real-input",
                [{"kind": "candidate", "id": "000001.SZ"}],
            )
        self.assertEqual(no_scope.exception.code, protocol.ERR_INPUT_NOT_READY)
        self.assertIn("parentInputId", no_scope.exception.message)

        bound = self.session_read("session-a")["inputs"][0]
        registered = self.register_child(parent_input_id=bound["inputId"])
        self.assertEqual(registered["parentInputId"], bound["inputId"])
        write = self.begin(
            "child-lazy-write-fixed", "session-child", "child-real-input",
            [{"kind": "candidate", "id": "000001.SZ"}],
        )["write"]
        self.assertEqual(write["inputId"], "child-real-input")

    def test_child_register_rejects_foreign_and_changed_parent_input(self) -> None:
        delivered, input_row = self.deliver_bind(
            security_ids=("000001.SZ", "600000.SH")
        )
        _, other_input = self.deliver_bind(session_id="session-b")

        with self.assertRaises(CoreError) as foreign:
            self.register_child(parent_input_id=other_input["inputId"])
        self.assertEqual(foreign.exception.code, protocol.ERR_INPUT_MISSING)

        fixed = self.register_child(parent_input_id=input_row["inputId"])
        self.assertEqual(fixed["parentInputId"], input_row["inputId"])
        again = self.register_child(parent_input_id=input_row["inputId"])
        self.assertEqual(again["parentInputId"], input_row["inputId"])
        self.assertEqual(again["scope"], fixed["scope"])

        second = self.deliver(session_id="session-a")
        second_input = self.bind(
            "session-a", second["delivery"]["token"], "msg-2"
        )["input"]
        with self.assertRaises(CoreError) as changed:
            self.register_child(parent_input_id=second_input["inputId"])
        self.assertEqual(changed.exception.code, protocol.ERR_CONFLICT_STATE)

    def test_nested_child_accepts_parents_registered_parent_input(self) -> None:
        _, root_input = self.deliver_bind(security_ids=("000001.SZ", "600000.SH"))
        middle = self.register_child(
            parent_session_id="session-a",
            child_session_id="session-middle",
            parent_input_id=root_input["inputId"],
        )
        self.assertEqual(middle["parentInputId"], root_input["inputId"])

        leaf = self.register_child(
            parent_session_id="session-middle",
            child_session_id="session-leaf",
            parent_input_id=root_input["inputId"],
        )
        self.assertEqual(leaf["parentInputId"], root_input["inputId"])
        self.assertEqual(leaf["scope"], root_input["scope"])

        write = self.begin(
            "leaf-write", "session-leaf", "leaf-input-1",
            [{"kind": "candidate", "id": "600000.SH"}],
        )["write"]
        self.assertEqual(write["sessionId"], "session-leaf")
        with self.assertRaises(CoreError) as outside:
            self.begin(
                "leaf-outside", "session-leaf", "leaf-input-1",
                [{"kind": "candidate", "id": "600519.SH"}],
            )
        self.assertEqual(outside.exception.code, protocol.ERR_OUT_OF_SCOPE)

        with self.assertRaises(CoreError) as foreign:
            self.register_child(
                parent_session_id="session-middle",
                child_session_id="session-leaf-2",
                parent_input_id="input-unknown",
            )
        self.assertEqual(foreign.exception.code, protocol.ERR_INPUT_MISSING)

        with self.assertRaises(CoreError) as changed:
            self.register_child(
                parent_session_id="session-middle",
                child_session_id="session-leaf",
                parent_input_id="input-unknown",
            )
        self.assertEqual(changed.exception.code, protocol.ERR_CONFLICT_STATE)


class RestartTest(CollaborationTestBase):
    def _settle_note(self, request_id: str) -> str | None:
        row = self.core.storage.connection.execute(
            "SELECT settle_note FROM collab_writes WHERE request_id = ?", (request_id,)
        ).fetchone()
        return None if row is None else row["settle_note"]

    def test_collaboration_facts_survive_restart_and_unexecuted_write_fails(self) -> None:
        delivered, input_row = self.deliver_bind(security_ids=("000001.SZ", "600000.SH"))
        write = self.begin(
            "restart-write", "session-a", input_row["inputId"],
            [{"kind": "candidate", "id": "000001.SZ"}],
        )["write"]
        self.hold("session-a", "重启前挂起")

        self.restart()

        read = self.session_read("session-a")
        self.assertEqual(read["session"]["hold"]["state"], "held")
        self.assertEqual(read["session"]["hold"]["reason"], "重启前挂起")
        self.assertEqual(len(read["deliveries"]), 1)
        self.assertEqual(read["deliveries"][0]["deliveryId"], delivered["delivery"]["deliveryId"])
        self.assertEqual(read["writes"][0]["requestId"], write["requestId"])
        # 领域命令没有执行：重启核对按未提交结算，不能继续拦住人工操作。
        self.assertEqual(read["writes"][0]["state"], "failed")
        self.assertIn("重启核对", self._settle_note("restart-write") or "")
        self.assertEqual(read["inputs"][0]["inputId"], input_row["inputId"])
        self.assertEqual(self.overview()["writes"], [])

        rebound = self.bind(
            "session-a", delivered["delivery"]["token"], "msg-1", request_id="bind-after-restart"
        )
        self.assertEqual(rebound["input"]["inputId"], input_row["inputId"])

    def test_reconcile_marks_committed_write_and_allows_human_write(self) -> None:
        _, input_row = self.deliver_bind(security_ids=("000001.SZ",))
        self.begin(
            "restart-committed", "session-a", input_row["inputId"],
            [{"kind": "candidate", "id": "000001.SZ"}],
        )
        agent_receipt = self.execute_as(
            self.agent_actor("session-a", input_row["inputId"]),
            "candidate.act",
            {"action": "later", "items": [{"candidateId": "000001.SZ", "expectedRevision": 0}]},
            "restart-committed",
        )
        self.assertEqual(agent_receipt["status"], "committed")

        self.restart()

        write = self.session_read("session-a")["writes"][0]
        self.assertEqual(write["state"], "committed")
        self.assertRegex(write["settledAt"], r"Z$")
        self.assertIn("重启核对", self._settle_note("restart-committed") or "")

        # 已提交的领域事实不再是在途写入：人工写入直接提交，不登记冲突。
        human = self.execute_as(
            self.human_actor(),
            "candidate.act",
            {"action": "dismiss", "items": [{"candidateId": "000001.SZ", "expectedRevision": 1}]},
            "human-after-restart",
        )
        self.assertEqual(human["status"], "committed")
        self.assertEqual(human["result"]["results"][0]["state"], "dismissed")
        self.assertEqual(self.overview()["conflicts"], [])


class FactsRevisionTest(CollaborationTestBase):
    def test_facts_revision_advances_with_commits_and_holds_on_reads(self) -> None:
        first = self.overview()["factsRevision"]
        self.assertRegex(first, r"^\d+:\d+$")
        for _ in range(2):
            self.assertEqual(self.overview()["factsRevision"], first)
        self.core.read("candidate.queue")
        self.core.read("collaboration.conflicts")
        self.core.read("system.status")
        self.assertEqual(self.overview()["factsRevision"], first)

        self.deliver(session_id="session-a")

        after = self.overview()["factsRevision"]
        self.assertNotEqual(after, first)
        count, latest = (int(part) for part in after.split(":"))
        self.assertEqual(count, self.core.read("system.status")["receipts"])
        self.assertEqual(latest, count)
        self.assertEqual(self.overview()["factsRevision"], after)


if __name__ == "__main__":
    unittest.main()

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

    def hold(self, session_id: str, reason: str = "用户暂停") -> dict:
        return self.command("collaboration.hold", {"sessionId": session_id, "reason": reason})

    def resume(self, session_id: str) -> dict:
        return self.command("collaboration.resume", {"sessionId": session_id})

    def overview(self) -> dict:
        return self.core.read("collaboration.overview")

    def session_read(self, session_id: str) -> dict:
        return self.core.read("collaboration.session", {"sessionId": session_id})

    def conflicts_read(self, **payload) -> list[dict]:
        return self.core.read("collaboration.conflicts", payload)["conflicts"]


    def link(self, sid, context=None):
        from dailyscreen_plugin.request_context import RequestContext, use_context
        from dailyscreen_plugin.collaboration import store
        with use_context(RequestContext.from_raw(context)), self.core.storage.transaction() as conn:
            store.ensure_session(conn, sid, linked_at="2026-12-20T00:00:00.000Z")
            return {"session": store.session_projection(conn, sid)}

    def begin(self, request_id, sid, message, objects, *, tool_call_id="call-1", context=None):
        from dailyscreen_plugin.request_context import RequestContext, use_context
        from dailyscreen_plugin.collaboration import store
        ctx = RequestContext.from_raw(context)
        with use_context(ctx), self.core.storage.transaction() as conn:
            return {"write": store.insert_write(conn, request_id=request_id, session_id=sid, input_id=message,
                    tool_call_id=tool_call_id, objects=objects, started_at="2026-12-20T00:01:00.000Z",
                    connection_id=ctx.connection_id)}

    def settle(self, request_id, status="committed", **kwargs):
        from dailyscreen_plugin.collaboration import store
        with self.core.storage.transaction() as conn:
            return store.settle_write(conn, request_id, state=status, settled_at="2026-12-20T00:02:00.000Z", note=None)


class SchemaTest(unittest.TestCase):
    def test_schema_v20_creates_collaboration_research_and_monitoring_tables(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            core = Core(Path(tmp) / "data", catalog=CATALOG, monitoring_auto=False)
            try:
                self.assertEqual(core.schema_version, SCHEMA_VERSION)
                tables = {
                    row[0]
                    for row in core.storage.connection.execute(
                        "SELECT name FROM sqlite_master WHERE type = 'table'"
                    )
                }
                self.assertTrue(
                    {
                        "collab_sessions",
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
                        "collab_references_session",
                        "collab_reference_bindings_message",
                        "research_artifacts_updated",
                        "research_artifact_versions_snapshot",
                    }
                    <= indexes
                )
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

"""共享领域知识/方法的版本、发现、采用与成果引用测试（工单 07）。

状态都经正式 Core 入口生成：真实导入发布候选、固定样本行情更新、统计入口固定输入、
交付到原生会话并绑定输入、采用成果，再从成果选区交付到另一个关联会话。知识/方法
的写入与采用同样走 Core execute，授权按 05 的输入依据核对。
"""

from __future__ import annotations

import json
import sys
import unittest
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dailyscreen_plugin import protocol  # noqa: E402
from dailyscreen_plugin.core import Core, CoreError  # noqa: E402
from test_research_service import ResearchTestBase  # noqa: E402

START = "2026-10-01"
END = "2026-11-13"


class KnowledgeTestBase(ResearchTestBase):
    """在真实成果样本上准备两个关联会话，并给出它们的固定输入。"""

    def setUp(self) -> None:
        super().setUp()
        # 会话 A 先固定输入并发布一份真实成果。
        self.snapshot = self.capture(["000001.SZ", "600000.SH"], start=START, end=END)
        self.author_session = "session-author"
        self.author_snapshot_input = self.prepare_session(
            self.snapshot, self.author_session
        )
        self.artifact = self.adopt(
            self.author_session,
            self.author_snapshot_input,
            self.artifact_payload(self.snapshot["snapshotId"]),
        )["result"]
        # 会话 A 的本次输入来自该成果的一个数据行选区（工单 06 的正式续谈入口）。
        self.author_input = self.followup_input(
            self.artifact, self.author_session, message_id="msg-author"
        )
        # 会话 B 的输入来自同一份成果的另一个选区。
        self.reader_session = "session-reader"
        self.reader_input = self.followup_input(
            self.artifact, self.reader_session, message_id="msg-reader"
        )

    def followup_input(self, artifact: dict, session_id: str, *, message_id: str) -> str:
        delivered = self.command_as(
            "web-panel",
            "research.followup",
            {
                "sessionId": session_id,
                "artifactId": artifact["artifactId"],
                "version": artifact["version"],
                "objectKind": "row",
                "objectId": "chart-close:row:2",
            },
        )
        bound = self.command_as(
            "web-panel",
            "collaboration.input.bind",
            {
                "sessionId": session_id,
                "nativeMessageId": message_id,
                "token": delivered["delivery"]["token"],
            },
        )
        return bound["input"]["inputId"]

    # --- 知识/方法调用辅助 ---

    def knowledge_payload(
        self,
        *,
        kind: str = "method",
        name: str = "range-breadth",
        title: str = "区间广度复盘",
        description: str = "先看区间涨跌分布，再看成交与换手。",
        body: str = "1. 读取固定输入的区间统计。\n2. 对照涨跌分布与换手率。\n3. 写下可核对结论。",
        conditions: str = "日线覆盖完整的区间；换手率缺失时只说明不推断。",
        security_ids: list[str] | None = None,
        sources: list[dict] | None = None,
        cases: list[dict] | None = None,
    ) -> dict:
        artifact_id = self.artifact["artifactId"]
        return {
            "kind": kind,
            "name": name,
            "title": title,
            "description": description,
            "body": body,
            "scope": {
                "conditions": conditions,
                "securityIds": security_ids or [],
                "start": START,
                "end": END,
            },
            "sources": sources
            if sources is not None
            else [{"kind": "artifact", "artifactId": artifact_id, "version": 1}],
            "cases": cases
            if cases is not None
            else [
                {
                    "kind": "selection",
                    "artifactId": artifact_id,
                    "version": 1,
                    "objectKind": "row",
                    "objectId": "chart-close:row:2",
                }
            ],
        }

    def create(
        self,
        payload: dict,
        *,
        session_id: str | None = None,
        input_id: str | None = None,
        request_id: str | None = None,
        call_id: str = "call-create",
    ) -> dict:
        request = request_id or f"knowledge-create-{uuid.uuid4().hex[:10]}"
        return self.core.execute(
            request,
            self.agent_actor(
                session_id or self.author_session,
                input_id or self.author_input,
                call_id,
            ),
            {"name": "research.knowledge.create", "input": payload},
        )

    def revise(
        self,
        payload: dict,
        expected_version: int,
        *,
        session_id: str | None = None,
        input_id: str | None = None,
        request_id: str | None = None,
    ) -> dict:
        body = dict(payload)
        body["expectedVersion"] = expected_version
        request = request_id or f"knowledge-revise-{uuid.uuid4().hex[:10]}"
        return self.core.execute(
            request,
            self.agent_actor(
                session_id or self.author_session, input_id or self.author_input
            ),
            {"name": "research.knowledge.revise", "input": body},
        )

    def disable(
        self,
        kind: str,
        name: str,
        expected_version: int,
        *,
        session_id: str | None = None,
        input_id: str | None = None,
        request_id: str | None = None,
    ) -> dict:
        request = request_id or f"knowledge-disable-{uuid.uuid4().hex[:10]}"
        return self.core.execute(
            request,
            self.agent_actor(
                session_id or self.author_session, input_id or self.author_input
            ),
            {
                "name": "research.knowledge.disable",
                "input": {
                    "kind": kind,
                    "name": name,
                    "expectedVersion": expected_version,
                },
            },
        )

    def adopt_knowledge(
        self,
        kind: str,
        name: str,
        version: int,
        *,
        session_id: str | None = None,
        input_id: str | None = None,
        request_id: str | None = None,
    ) -> dict:
        request = request_id or f"knowledge-adopt-{uuid.uuid4().hex[:10]}"
        return self.core.execute(
            request,
            self.agent_actor(
                session_id or self.reader_session, input_id or self.reader_input
            ),
            {
                "name": "research.knowledge.adopt",
                "input": {"kind": kind, "name": name, "version": version},
            },
        )


class CreateTest(KnowledgeTestBase):
    def test_create_from_real_artifact_records_versions_conditions_sources_and_judgment(self):
        created = self.create(self.knowledge_payload())
        self.assertEqual(created["status"], "committed")
        result = created["result"]
        self.assertEqual(result["kind"], "method")
        self.assertEqual(result["name"], "range-breadth")
        self.assertEqual(result["currentVersion"], 1)
        self.assertEqual(result["status"], "active")
        self.assertEqual(result["author"]["identity"], "ai_judgment")
        self.assertEqual(result["author"]["sessionId"], self.author_session)
        self.assertEqual(result["author"]["inputId"], self.author_input)
        self.assertEqual(result["scope"]["conditions"], "日线覆盖完整的区间；换手率缺失时只说明不推断。")
        # 来源与案例都解析到可读取的实际证据，不只保存调用方写的 id。
        self.assertEqual(result["sources"][0]["kind"], "artifact")
        self.assertEqual(result["sources"][0]["artifactId"], self.artifact["artifactId"])
        self.assertEqual(result["sources"][0]["label"], self.artifact["title"])
        self.assertEqual(result["cases"][0]["kind"], "selection")
        self.assertEqual(result["cases"][0]["objectId"], "chart-close:row:2")
        self.assertIn("收盘价走势", result["cases"][0]["label"])

        detail = self.core.read(
            "research.knowledge",
            {"kind": "method", "name": "range-breadth"},
        )
        self.assertEqual(detail["version"]["version"], 1)
        self.assertEqual(detail["version"]["body"], self.knowledge_payload()["body"])
        self.assertEqual(len(detail["history"]), 1)
        self.assertEqual(detail["adoptions"], [])

        listed = self.core.read("research.knowledge.list")
        self.assertEqual(listed["total"], 1)
        self.assertEqual(listed["items"][0]["name"], "range-breadth")

    def test_knowledge_and_method_with_same_name_are_distinct(self):
        self.create(self.knowledge_payload(name="shared-topic", kind="method"))
        self.create(
            self.knowledge_payload(
                name="shared-topic",
                kind="knowledge",
                title="共享主题的经验",
                description="区间内换手率缺口与公告日期相关，需要在正文里说明。",
                body="当换手率缺失落在公告日附近时，先核对公告再判断是否为来源缺口。",
            )
        )
        methods = self.core.read("research.knowledge.list", {"kind": "method"})
        knowledges = self.core.read("research.knowledge.list", {"kind": "knowledge"})
        self.assertEqual(methods["total"], 1)
        self.assertEqual(knowledges["total"], 1)
        self.assertEqual(methods["items"][0]["kind"], "method")
        self.assertEqual(knowledges["items"][0]["kind"], "knowledge")

    def test_child_session_can_write_with_its_registered_parent_input(self):
        self.command_as(
            "web-panel",
            "collaboration.child.register",
            {
                "parentSessionId": self.author_session,
                "childSessionId": "session-child",
                "parentInputId": self.author_input,
                "runId": "run-knowledge-child",
                "provider": "local",
                "local": True,
            },
        )
        created = self.create(
            self.knowledge_payload(name="child-method"),
            session_id="session-child",
            input_id=self.author_input,
        )
        self.assertEqual(created["status"], "committed")
        self.assertEqual(created["result"]["author"]["sessionId"], "session-child")
        # 没有登记父子关系的另一个已关联会话仍不能借父输入写入。
        with self.assertRaises(CoreError) as caught:
            self.create(
                self.knowledge_payload(name="other-method"),
                session_id=self.reader_session,
                input_id=self.author_input,
            )
        self.assertEqual(caught.exception.code, protocol.ERR_INPUT_MISSING)

    def test_writes_require_a_linked_input_and_actual_case(self):
        payload = self.knowledge_payload()
        with self.assertRaises(CoreError) as caught:
            self.execute("web-panel", "research.knowledge.create", payload)
        self.assertEqual(caught.exception.code, protocol.ERR_OUT_OF_SCOPE)

        with self.assertRaises(CoreError) as caught:
            self.execute(
                self.agent_actor(self.author_session, self.author_input),
                "research.knowledge.create",
                {**payload, "expectedVersion": 3},
            )
        self.assertEqual(caught.exception.code, protocol.ERR_INVALID_INPUT)

        with self.assertRaises(CoreError) as caught:
            self.create(payload, session_id="session-unlinked", input_id="input-x")
        self.assertEqual(caught.exception.code, protocol.ERR_INPUT_MISSING)

        # 来源引用了本输入没有固定的另一份成果：不能拿不可核对的材料沉淀经验。
        other_session = "session-other"
        other_snapshot = self.capture(["000001.SZ"], start="2026-11-01")
        other_input = self.prepare_session(other_snapshot, other_session)
        other_artifact = self.adopt(
            other_session,
            other_input,
            self.artifact_payload(other_snapshot["snapshotId"]),
        )["result"]
        with self.assertRaises(CoreError) as caught:
            self.create(
                self.knowledge_payload(
                    sources=[
                        {
                            "kind": "artifact",
                            "artifactId": other_artifact["artifactId"],
                            "version": 1,
                        }
                    ]
                )
            )
        self.assertEqual(caught.exception.code, protocol.ERR_KNOWLEDGE_NOT_ADOPTED)

        # 同版成果但未交付的选区不能充当案例：本条输入固定的是第 2 行。
        with self.assertRaises(CoreError) as caught:
            self.create(
                self.knowledge_payload(
                    cases=[
                        {
                            "kind": "selection",
                            "artifactId": self.artifact["artifactId"],
                            "version": 1,
                            "objectKind": "row",
                            "objectId": "chart-close:row:1",
                        }
                    ]
                ),
                request_id="knowledge-create-wrong-selection",
            )
        self.assertEqual(caught.exception.code, protocol.ERR_KNOWLEDGE_NOT_ADOPTED)
        self.assertIn("chart-close:row:1", caught.exception.message)
        self.assertIsNone(self.core.storage.get_receipt("knowledge-create-wrong-selection"))

        # 案例引用不存在的选区同样被拒绝，且没有留下版本或回执。
        with self.assertRaises(CoreError) as caught:
            self.create(
                self.knowledge_payload(
                    cases=[
                        {
                            "kind": "selection",
                            "artifactId": self.artifact["artifactId"],
                            "version": 1,
                            "objectKind": "claim",
                            "objectId": "claim-missing",
                        }
                    ]
                ),
                request_id="knowledge-create-missing",
            )
        self.assertIn("claim-missing", caught.exception.message)
        self.assertEqual(self.core.read("research.knowledge.list")["total"], 0)
        self.assertIsNone(self.core.storage.get_receipt("knowledge-create-missing"))


class RevisionTest(KnowledgeTestBase):
    def setUp(self) -> None:
        super().setUp()
        self.created = self.create(self.knowledge_payload())["result"]

    def test_revision_requires_expected_version_and_creates_exactly_one_new_version(self):
        payload = self.knowledge_payload(body="修订后的步骤：先核对覆盖，再写结论。")
        with self.assertRaises(CoreError) as caught:
            self.revise(payload, 0)
        self.assertEqual(caught.exception.code, protocol.ERR_STATE_CONFLICT)
        self.assertIn("第 1 版", caught.exception.message)

        request = "knowledge-revise-once"
        first = self.revise(payload, 1, request_id=request)
        self.assertEqual(first["status"], "committed")
        self.assertEqual(first["result"]["currentVersion"], 2)
        replay = self.revise(payload, 1, request_id=request)
        self.assertEqual(replay["status"], "replayed")
        detail = self.core.read("research.knowledge", {"kind": "method", "name": "range-breadth"})
        self.assertEqual(detail["version"]["version"], 2)
        self.assertEqual(detail["historyTotal"], 2)
        self.assertFalse(detail["historyTruncated"])
        self.assertEqual([item["version"] for item in detail["history"]], [1, 2])
        self.assertTrue(all("body" not in item for item in detail["history"]))
        # 历史正文只在明确按版本读取时返回，不在每次详情里重复。
        first = self.core.read(
            "research.knowledge", {"kind": "method", "name": "range-breadth", "version": 1}
        )
        self.assertEqual(first["version"]["body"], self.knowledge_payload()["body"])
        self.assertEqual(first["knowledge"]["currentVersion"], 2)

    def test_disable_removes_from_discovery_but_keeps_version_readable(self):
        with self.assertRaises(CoreError) as caught:
            self.disable("method", "range-breadth", 0)
        self.assertEqual(caught.exception.code, protocol.ERR_STATE_CONFLICT)
        self.assertIn("第 1 版", caught.exception.message)
        disabled = self.disable("method", "range-breadth", 1)
        self.assertEqual(disabled["status"], "committed")
        self.assertEqual(disabled["result"]["status"], "disabled")
        listed = self.core.read("research.knowledge.list")
        self.assertEqual(listed["total"], 0)
        including = self.core.read("research.knowledge.list", {"includeDisabled": True})
        self.assertEqual(including["total"], 1)
        self.assertEqual(including["items"][0]["status"], "disabled")
        history = self.core.read(
            "research.knowledge", {"kind": "method", "name": "range-breadth"}
        )
        self.assertEqual(history["version"]["body"], self.knowledge_payload()["body"])
        self.assertEqual(history["version"]["status"], "disabled")
        # 带着当前版本号修订也不能把停用条目复活；首版 create 同样被拒绝。
        with self.assertRaises(CoreError) as caught:
            self.revise(self.knowledge_payload(body="停用后不应再修订"), 1)
        self.assertEqual(caught.exception.code, protocol.ERR_STATE_CONFLICT)
        self.assertIn("已停用", caught.exception.message)
        with self.assertRaises(CoreError) as caught:
            self.create(self.knowledge_payload(body="停用后新建同名"))
        self.assertEqual(caught.exception.code, protocol.ERR_STATE_CONFLICT)
        self.assertEqual(self.core.read("research.knowledge.list")["total"], 0)
        self.assertEqual(
            self.core.read(
                "research.knowledge", {"kind": "method", "name": "range-breadth"}
            )["version"]["version"],
            1,
        )


class HistoryReadTest(KnowledgeTestBase):
    def test_detail_returns_only_the_requested_body_and_bounded_history_metadata(self):
        bodies = ["首版" + "测" * 18998]
        self.create(self.knowledge_payload(body=bodies[0]))
        for version in range(2, 19):
            bodies.append(f"第 {version} 版" + "测" * 18994)
            self.revise(self.knowledge_payload(body=bodies[-1]), version - 1)
        detail = self.core.read(
            "research.knowledge", {"kind": "method", "name": "range-breadth", "version": 1}
        )
        self.assertEqual(detail["version"]["body"], bodies[0])
        self.assertEqual(detail["knowledge"]["currentVersion"], 18)
        self.assertEqual(detail["historyTotal"], 18)
        self.assertFalse(detail["historyTruncated"])
        self.assertEqual(len(detail["history"]), 18)
        self.assertTrue(all("body" not in item for item in detail["history"]))
        encoded = json.dumps(detail, ensure_ascii=False).encode("utf-8")
        # 旧实现把 18 个约 1.9 万字的正文一起返回，超过 1 MiB；现在只带请求版本正文。
        self.assertLess(len(encoded), 400_000)

    def test_history_metadata_is_capped_while_old_versions_remain_readable(self):
        self.create(self.knowledge_payload(body="第 1 版正文"))
        for version in range(2, 103):
            self.revise(self.knowledge_payload(body=f"第 {version} 版正文"), version - 1)
        detail = self.core.read("research.knowledge", {"kind": "method", "name": "range-breadth"})
        self.assertEqual(detail["historyTotal"], 102)
        self.assertTrue(detail["historyTruncated"])
        self.assertEqual(len(detail["history"]), 100)
        first = self.core.read(
            "research.knowledge", {"kind": "method", "name": "range-breadth", "version": 1}
        )
        self.assertEqual(first["version"]["body"], "第 1 版正文")
        last = self.core.read(
            "research.knowledge", {"kind": "method", "name": "range-breadth", "version": 102}
        )
        self.assertEqual(last["version"]["body"], "第 102 版正文")


class AdoptionTest(KnowledgeTestBase):
    def setUp(self) -> None:
        super().setUp()
        self.created = self.create(self.knowledge_payload())["result"]

    def test_listing_alone_creates_no_adoption_and_other_input_can_adopt_current_version(self):
        listed = self.core.read("research.knowledge.list")
        self.assertEqual(listed["total"], 1)
        detail = self.core.read(
            "research.knowledge", {"kind": "method", "name": "range-breadth"}
        )
        self.assertEqual(detail["adoptions"], [])

        adopted = self.adopt_knowledge("method", "range-breadth", 1)
        self.assertEqual(adopted["status"], "committed")
        record = adopted["result"]["adoption"]
        self.assertEqual(record["version"], 1)
        self.assertEqual(record["sessionId"], self.reader_session)
        self.assertEqual(record["inputId"], self.reader_input)
        self.assertEqual(record["identity"], "ai_judgment")
        self.assertEqual(record["body"], self.knowledge_payload()["body"])
        self.assertEqual(record["scope"]["conditions"], "日线覆盖完整的区间；换手率缺失时只说明不推断。")
        self.assertEqual(record["sources"][0]["artifactId"], self.artifact["artifactId"])
        self.assertEqual(record["contentDigest"], detail["version"]["digest"])

        read_back = self.core.read(
            "research.knowledge", {"kind": "method", "name": "range-breadth"}
        )
        self.assertEqual(len(read_back["adoptions"]), 1)
        self.assertEqual(read_back["adoptions"][0]["inputId"], self.reader_input)

        # 同一输入重复采用同一版本（不同 requestId）读回原采用记录，不再多加一条。
        again = self.adopt_knowledge("method", "range-breadth", 1)
        self.assertEqual(again["result"]["adoption"]["adoptionId"], record["adoptionId"])
        self.assertTrue(again["result"]["alreadyAdopted"])
        self.assertEqual(
            len(
                self.core.read(
                    "research.knowledge", {"kind": "method", "name": "range-breadth"}
                )["adoptions"]
            ),
            1,
        )

    def test_child_adoption_is_recorded_against_the_child_session(self):
        self.command_as(
            "web-panel",
            "collaboration.child.register",
            {
                "parentSessionId": self.author_session,
                "childSessionId": "session-child-reader",
                "parentInputId": self.author_input,
                "runId": "run-knowledge-reader-child",
                "provider": "local",
                "local": True,
            },
        )
        child = self.adopt_knowledge(
            "method",
            "range-breadth",
            1,
            session_id="session-child-reader",
            input_id=self.author_input,
            request_id="knowledge-adopt-child",
        )["result"]["adoption"]
        parent = self.adopt_knowledge(
            "method",
            "range-breadth",
            1,
            session_id=self.author_session,
            input_id=self.author_input,
            request_id="knowledge-adopt-parent",
        )["result"]["adoption"]
        self.assertEqual(child["sessionId"], "session-child-reader")
        self.assertEqual(child["inputId"], self.author_input)
        self.assertEqual(parent["sessionId"], self.author_session)
        self.assertNotEqual(child["adoptionId"], parent["adoptionId"])
        adoptions = self.core.read(
            "research.knowledge", {"kind": "method", "name": "range-breadth"}
        )["adoptions"]
        self.assertEqual(len(adoptions), 2)
        self.assertEqual({item["sessionId"] for item in adoptions}, {"session-child-reader", self.author_session})

        # 子会话再次采用同一版本仍幂等复用自己那条，不会借用父会话的记录。
        again = self.adopt_knowledge(
            "method",
            "range-breadth",
            1,
            session_id="session-child-reader",
            input_id=self.author_input,
            request_id="knowledge-adopt-child-again",
        )["result"]
        self.assertTrue(again["alreadyAdopted"])
        self.assertEqual(again["adoption"]["adoptionId"], child["adoptionId"])

    def test_adoption_requires_linked_input_and_current_active_version(self):
        with self.assertRaises(CoreError) as caught:
            self.execute(
                "web-panel",
                "research.knowledge.adopt",
                {"kind": "method", "name": "range-breadth", "version": 1},
            )
        self.assertEqual(caught.exception.code, protocol.ERR_OUT_OF_SCOPE)

        self.revise(self.knowledge_payload(body="第二版正文"), 1)
        # 修订后旧版本不再是有效版本：发现与采用之间变化时要求重新发现。
        with self.assertRaises(CoreError) as caught:
            self.adopt_knowledge("method", "range-breadth", 1)
        self.assertEqual(caught.exception.code, protocol.ERR_STATE_CONFLICT)
        self.assertIn("第 2 版", caught.exception.message)
        adopted = self.adopt_knowledge("method", "range-breadth", 2)
        self.assertEqual(adopted["result"]["adoption"]["version"], 2)
        self.assertEqual(adopted["result"]["adoption"]["body"], "第二版正文")

        self.disable("method", "range-breadth", 2)
        with self.assertRaises(CoreError) as caught:
            self.adopt_knowledge("method", "range-breadth", 2)
        self.assertEqual(caught.exception.code, protocol.ERR_STATE_CONFLICT)
        self.assertIn("停用", caught.exception.message)


class ArtifactCitationTest(KnowledgeTestBase):
    def setUp(self) -> None:
        super().setUp()
        self.created = self.create(
            self.knowledge_payload(body="第一版方法正文")
        )["result"]

    def adopt_artifact_with_method(
        self,
        *,
        session_id: str,
        input_id: str,
        version: int,
        body: str,
        artifact_id: str | None = None,
    ) -> dict:
        payload = self.artifact_payload(
            self.snapshot["snapshotId"],
            title=f"方法 v{version} 的成果",
            body=body,
            methods=[
                {
                    "methodId": "range-breadth",
                    "kind": "method",
                    "name": "区间广度复盘",
                    "version": str(version),
                }
            ],
        )
        if artifact_id is not None:
            payload["artifactId"] = artifact_id
            payload["changeNote"] = f"改用方法 v{version}"
        return self.adopt(session_id, input_id, payload)["result"]

    def test_artifact_records_the_actual_adopted_version_and_content(self):
        self.adopt_knowledge("method", "range-breadth", 1)
        first = self.adopt_artifact_with_method(
            session_id=self.reader_session,
            input_id=self.reader_input,
            version=1,
            body="第一版方法生成的成果。",
        )
        document = self.core.read(
            "research.artifact", {"artifactId": first["artifactId"], "version": 1}
        )["artifact"]
        method = document["methods"][0]
        self.assertEqual(method["methodId"], "range-breadth")
        self.assertEqual(method["version"], "1")
        self.assertRegex(method["adoptionId"], r"^adoption-[0-9a-f]{12}$")
        adoption = self.core.read(
            "research.knowledge", {"kind": "method", "name": "range-breadth"}
        )["adoptions"][0]
        self.assertEqual(method["adoptionId"], adoption["adoptionId"])
        self.assertEqual(method["contentDigest"], adoption["contentDigest"])

        # 修订后用新版再采用并发布第二份成果；两份成果各自保留自己的版本依据。
        self.revise(self.knowledge_payload(body="第二版方法正文"), 1)
        second_input = self.followup_input(
            self.artifact, self.reader_session, message_id="msg-reader-2"
        )
        self.adopt_knowledge(
            "method",
            "range-breadth",
            2,
            input_id=second_input,
        )
        second = self.adopt_artifact_with_method(
            session_id=self.reader_session,
            input_id=second_input,
            version=2,
            body="第二版方法生成的成果。",
            artifact_id=first["artifactId"],
        )
        old = self.core.read(
            "research.artifact", {"artifactId": first["artifactId"], "version": 1}
        )["artifact"]
        new = self.core.read(
            "research.artifact", {"artifactId": first["artifactId"], "version": 2}
        )["artifact"]
        self.assertEqual(old["methods"][0]["version"], "1")
        self.assertEqual(new["methods"][0]["version"], "2")
        self.assertEqual(
            old["methods"][0]["adoptionId"], first["methods"][0]["adoptionId"]
        )
        self.assertNotEqual(
            old["methods"][0]["adoptionId"], new["methods"][0]["adoptionId"]
        )
        old_content = self.core.read(
            "research.knowledge", {"kind": "method", "name": "range-breadth", "version": 1}
        )
        self.assertIn("第一版方法正文", old_content["version"]["body"])
        self.assertNotIn("第二版方法正文", old_content["version"]["body"])

    def test_artifact_method_kind_cannot_dodge_adoption_binding(self):
        self.adopt_knowledge("method", "range-breadth", 1)
        for wrong_kind in ("other", "knowledge"):
            with self.subTest(kind=wrong_kind):
                with self.assertRaises(CoreError) as caught:
                    self.adopt(
                        self.reader_session,
                        self.reader_input,
                        self.artifact_payload(
                            self.snapshot["snapshotId"],
                            title="错误 kind 的成果",
                            methods=[
                                {
                                    "methodId": "range-breadth",
                                    "kind": wrong_kind,
                                    "name": "区间广度复盘",
                                    "version": "1",
                                }
                            ],
                        ),
                    )
                self.assertEqual(caught.exception.code, protocol.ERR_INVALID_INPUT)
        self.assertEqual(self.core.read("research.artifacts")["total"], 1)

    def test_artifact_cannot_cite_a_method_that_was_not_adopted_or_no_longer_current(self):
        with self.assertRaises(CoreError) as caught:
            self.adopt_artifact_with_method(
                session_id=self.reader_session,
                input_id=self.reader_input,
                version=1,
                body="未采用就引用。",
            )
        self.assertEqual(caught.exception.code, protocol.ERR_KNOWLEDGE_NOT_ADOPTED)
        self.assertEqual(self.core.read("research.artifacts")["total"], 1)

        self.adopt_knowledge("method", "range-breadth", 1)
        self.revise(self.knowledge_payload(body="第二版方法正文"), 1)
        with self.assertRaises(CoreError) as caught:
            self.adopt_artifact_with_method(
                session_id=self.reader_session,
                input_id=self.reader_input,
                version=1,
                body="修订后仍引用旧版。",
            )
        self.assertEqual(caught.exception.code, protocol.ERR_STATE_CONFLICT)
        self.assertIn("第 2 版", caught.exception.message)


class RestartReadbackTest(KnowledgeTestBase):
    def test_old_artifact_version_content_survives_revision_disable_and_restart(self):
        self.create(self.knowledge_payload())
        self.adopt_knowledge("method", "range-breadth", 1)
        first = self.adopt(
            self.reader_session,
            self.reader_input,
            self.artifact_payload(
                self.snapshot["snapshotId"],
                title="第一版成果",
                methods=[
                    {
                        "methodId": "range-breadth",
                        "kind": "method",
                        "name": "区间广度复盘",
                        "version": "1",
                    }
                ],
            ),
        )["result"]
        adoption_id = first["methods"][0]["adoptionId"]

        self.revise(self.knowledge_payload(body="修订后的方法正文"), 1)
        second_input = self.followup_input(
            self.artifact, self.reader_session, message_id="msg-reader-restart"
        )
        self.adopt_knowledge(
            "method", "range-breadth", 2, input_id=second_input
        )
        second = self.adopt(
            self.reader_session,
            second_input,
            self.artifact_payload(
                self.snapshot["snapshotId"],
                title="第二版成果",
                methods=[
                    {
                        "methodId": "range-breadth",
                        "kind": "method",
                        "name": "区间广度复盘",
                        "version": "2",
                    }
                ],
            ),
        )["result"]
        self.disable("method", "range-breadth", 2)

        self.restart()
        # 当前发现结果反映停用；旧成果仍按各自采用的版本读回正文与依据。
        self.assertEqual(self.core.read("research.knowledge.list")["total"], 0)
        old = self.core.read(
            "research.artifact", {"artifactId": first["artifactId"], "version": 1}
        )["artifact"]
        new = self.core.read(
            "research.artifact", {"artifactId": second["artifactId"], "version": 1}
        )["artifact"]
        self.assertEqual(old["title"], "第一版成果")
        self.assertEqual(new["title"], "第二版成果")
        self.assertEqual(old["methods"][0]["adoptionId"], adoption_id)
        self.assertEqual(old["methods"][0]["version"], "1")
        self.assertEqual(new["methods"][0]["version"], "2")
        old_version = self.core.read(
            "research.knowledge", {"kind": "method", "name": "range-breadth", "version": 1}
        )["version"]
        new_version = self.core.read(
            "research.knowledge", {"kind": "method", "name": "range-breadth", "version": 2}
        )["version"]
        self.assertEqual(old_version["body"], self.knowledge_payload()["body"])
        self.assertEqual(new_version["body"], "修订后的方法正文")
        self.assertEqual(new_version["status"], "disabled")


if __name__ == "__main__":
    unittest.main()

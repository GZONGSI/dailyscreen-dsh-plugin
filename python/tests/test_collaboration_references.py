"""工单 01 的只读页面对象引用：插入时固定、按原生消息幂等绑定、读回依据。

状态全部经正式 Core 入口生成：``collaboration.reference.fix`` 先固定引用，
``collaboration.reference.bind`` 在原生消息发送后绑定，``dailyscreen_read
kind=context`` 读回。期望值是手写的字面量；夹具（`tests/fixtures/
collaboration-reference.json`）的逐字符一致性另见
`test_collaboration_reference_parity.py`。
"""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dailyscreen_plugin import protocol  # noqa: E402
from dailyscreen_plugin.core import Core, CoreError  # noqa: E402
from dailyscreen_plugin.storage import (  # noqa: E402
    DB_FILENAME,
    SCHEMA_VERSION,
    Storage,
)
from test_collaboration_service import CollaborationTestBase  # noqa: E402

REF_PATTERN = r"^dsref_[0-9a-f]{12}$"
MAOTAI = {"kind": "security", "id": "600519.SH", "code": "600519", "name": "贵州茅台"}
PINGAN = {"kind": "security", "id": "000001.SZ", "code": "000001", "name": "平安银行"}
INVALID_REFERENCE_SOURCE = "artifact-followup"


class ReferenceTestBase(CollaborationTestBase):
    """引用命令与读取的最小调用面；每个用例都从真实 Core 入口开始。"""

    def reference_payload(
        self,
        *,
        session_id: str = "session-a",
        page_object: dict | None = None,
        conditions: dict | None = None,
        label: str = "贵州茅台 600519.SH",
    ) -> dict:
        return {
            "sessionId": session_id,
            "object": dict(page_object or MAOTAI),
            "conditions": dict(
                conditions
                or {"source": "security-detail", "filters": None, "groupId": None}
            ),
            "label": label,
        }

    def fix(self, **kwargs) -> dict:
        return self.command("collaboration.reference.fix", self.reference_payload(**kwargs))

    def bind(
        self,
        session_id: str,
        native_message_id: str,
        context_refs: list[str],
        *,
        request_id: str | None = None,
    ) -> dict:
        return self.command(
            "collaboration.reference.bind",
            {
                "sessionId": session_id,
                "nativeMessageId": native_message_id,
                "contextRefs": context_refs,
            },
            request_id,
        )

    def read_context(self, **payload) -> dict:
        return self.core.read("collaboration.context", payload)

    def count(self, table: str) -> int:
        row = self.core.storage.connection.execute(
            f"SELECT COUNT(*) FROM {table}"
        ).fetchone()
        return int(row[0])


class ReferenceFixTest(ReferenceTestBase):
    def test_research_selection_preserves_order_and_rejects_incomplete_members(self):
        members = [{"securityId": f"{i:06}.SZ", "code": f"{i:06}", "name": f"证券{i}"}
                   for i in range(501)]

        def fix(items):
            return self.fix(page_object={"kind": "securities", "id": "selection", "securities": items},
                            conditions={"source": "candidate-list", "filters": None, "groupId": None})

        for count in (30, 500):
            fixed = fix(members[:count])
            self.assertEqual(fixed["reference"]["object"]["securities"], members[:count])
            self.assertNotIn("dsi_", fixed["serialized"])
            self.assertNotEqual(fixed["reference"]["refId"], fix(members[:count][::-1])["reference"]["refId"])
        for invalid in ([], members, [members[0], members[0]]):
            with self.assertRaises(CoreError):
                fix(invalid)

    def test_fix_returns_reference_serialized_line_and_links_session(self) -> None:
        fixed = self.fix()
        reference = fixed["reference"]
        self.assertRegex(reference["refId"], REF_PATTERN)
        self.assertEqual(reference["sessionId"], "session-a")
        self.assertEqual(reference["object"], MAOTAI)
        self.assertEqual(
            reference["conditions"],
            {"source": "security-detail", "filters": None, "groupId": None},
        )
        self.assertEqual(reference["label"], "贵州茅台 600519.SH")
        self.assertRegex(reference["fixedAt"], r"^\d{4}-\d{2}-\d{2}T.*Z$")
        self.assertEqual(
            fixed["serialized"],
            f'<dailyscreen-context ref="{reference["refId"]}"'
            ' object="security:600519.SH" label="贵州茅台 600519.SH" />',
        )
        # fix 先于消息存在：会话必须已可被读取工具访问。
        session = self.core.read("collaboration.session", {"sessionId": "session-a"})
        self.assertEqual(session["session"]["sessionId"], "session-a")

    def test_fix_accepts_all_three_page_object_kinds(self) -> None:
        candidate = self.fix(
            page_object={"kind": "candidate", "id": "600519.SH", "code": None, "name": None},
            label="候选里的贵州茅台",
        )["reference"]
        group = self.fix(
            page_object={
                "kind": "observation-group",
                "id": "group-1",
                "code": None,
                "name": "重点观察",
            },
            label="重点观察",
        )
        self.assertEqual(candidate["object"]["kind"], "candidate")
        self.assertEqual(group["reference"]["object"]["kind"], "observation-group")
        self.assertEqual(
            group["serialized"],
            f'<dailyscreen-context ref="{group["reference"]["refId"]}"'
            ' object="observation-group:group-1" label="重点观察" />',
        )

    def test_fix_is_idempotent_for_same_content_in_same_session(self) -> None:
        first = self.fix()
        second = self.fix()
        self.assertEqual(first, second)
        self.assertEqual(self.count("collab_references"), 1)
        replayed = self.execute_as(
            "web-panel",
            "collaboration.reference.fix",
            self.reference_payload(),
            request_id="fix-replay-1",
        )
        again = self.execute_as(
            "web-panel",
            "collaboration.reference.fix",
            self.reference_payload(),
            request_id="fix-replay-1",
        )
        self.assertEqual(replayed["status"], "committed")
        self.assertEqual(again["status"], "replayed")
        self.assertEqual(again["result"], replayed["result"])

    def test_fix_separates_sessions_and_content(self) -> None:
        first = self.fix()["reference"]
        other_session = self.fix(session_id="session-b")["reference"]
        other_label = self.fix(label="贵州茅台（个股详情）")["reference"]
        other_conditions = self.fix(
            conditions={
                "source": "candidate-list",
                "filters": {"states": ["pending"]},
                "groupId": None,
            },
            label="候选里的贵州茅台",
        )["reference"]
        self.assertNotEqual(first["refId"], other_session["refId"])
        self.assertEqual(other_session["sessionId"], "session-b")
        self.assertNotEqual(first["refId"], other_label["refId"])
        self.assertNotEqual(first["refId"], other_conditions["refId"])
        self.assertEqual(self.count("collab_references"), 4)

    def test_fix_normalizes_filters_and_reuses_same_digest(self) -> None:
        conditions = {
            "source": "candidate-list",
            "filters": {"states": ["pending"], "unknown": "ignored"},
            "groupId": "group-1",
        }
        first = self.fix(conditions=conditions)
        self.assertEqual(
            first["reference"]["conditions"],
            {
                "source": "candidate-list",
                "filters": {"states": ["pending"]},
                "groupId": "group-1",
            },
        )
        # 未知字段被忽略：同一组有效条件仍然复用同一条引用。
        again = self.fix(
            conditions={
                "source": "candidate-list",
                "filters": {"states": ["pending"]},
                "groupId": "group-1",
            }
        )
        self.assertEqual(again["reference"]["refId"], first["reference"]["refId"])

    def test_fix_rejects_invalid_input(self) -> None:
        base = self.reference_payload()
        bad_conditions = dict(base["conditions"])
        cases = {
            "missing-session": {**base, "sessionId": ""},
            "blank-object-id": {**base, "object": {**MAOTAI, "id": "  "}},
            "unsupported-object-kind": {**base, "object": {**MAOTAI, "kind": "chart"}},
            "unsupported-source": {
                **base,
                "conditions": {**bad_conditions, "source": INVALID_REFERENCE_SOURCE},
            },
            "missing-object": {**base, "object": None},
            "blank-label": {**base, "label": "   "},
            "long-label": {**base, "label": "长" * 201},
            "bad-filters": {
                **base,
                "conditions": {
                    **bad_conditions,
                    "filters": {"states": "pending"},
                },
            },
            "bad-group-id": {
                **base,
                "conditions": {**bad_conditions, "groupId": 1},
            },
            "bad-object-code": {**base, "object": {**MAOTAI, "code": 600519}},
        }
        for name, payload in cases.items():
            with self.subTest(case=name):
                with self.assertRaises(CoreError) as caught:
                    self.command("collaboration.reference.fix", payload)
                self.assertEqual(caught.exception.code, protocol.ERR_INVALID_INPUT)
        self.assertEqual(self.count("collab_references"), 0)


class ReferenceBindTest(ReferenceTestBase):
    def test_bind_returns_bindings_in_request_order_and_is_idempotent(self) -> None:
        maotai = self.fix()["reference"]
        pingan = self.fix(page_object=PINGAN, label="平安银行 000001.SZ")["reference"]
        result = self.bind(
            "session-a", "msg-1", [pingan["refId"], maotai["refId"], pingan["refId"]]
        )
        bindings = result["bindings"]
        self.assertEqual(
            [binding["contextRef"] for binding in bindings],
            [pingan["refId"], maotai["refId"]],
        )
        self.assertEqual(bindings[0]["reference"], pingan)
        self.assertEqual(bindings[1]["reference"], maotai)
        for binding in bindings:
            self.assertEqual(binding["sessionId"], "session-a")
            self.assertEqual(binding["nativeMessageId"], "msg-1")
            self.assertRegex(binding["boundAt"], r"^\d{4}-\d{2}-\d{2}T.*Z$")
        again = self.bind("session-a", "msg-1", [pingan["refId"], maotai["refId"]])
        self.assertEqual(again, result, "重复绑定返回同一组绑定，不重复插入")
        self.assertEqual(self.count("collab_reference_bindings"), 2)
        # 绑定引用不创建输入依据：写入门控仍按未固定输入处理。

    def test_bind_rejects_foreign_or_unknown_reference(self) -> None:
        reference = self.fix()["reference"]
        with self.assertRaises(CoreError) as caught:
            self.bind("session-b", "msg-1", [reference["refId"]])
        self.assertEqual(caught.exception.code, protocol.ERR_CONTEXT_UNAVAILABLE)
        self.assertIn(reference["refId"], caught.exception.message)
        unknown = "dsref_ffffffffffff"
        with self.assertRaises(CoreError) as caught:
            self.bind("session-a", "msg-1", [unknown])
        self.assertEqual(caught.exception.code, protocol.ERR_CONTEXT_UNAVAILABLE)
        self.assertIn(unknown, caught.exception.message)
        # 一次绑定里任何一条不可读都整体失败，不留下部分绑定。
        self.assertEqual(self.count("collab_reference_bindings"), 0)

    def test_bind_rejects_invalid_context_refs(self) -> None:
        reference = self.fix()["reference"]
        too_many = [f"dsref_{position:012x}" for position in range(17)]
        cases = {
            "empty": [],
            "too-many": too_many,
            "not-list": reference["refId"],
            "short-id": ["dsref_0123456789a"],
            "uppercase-id": ["dsref_0123456789AB"],
            "delivery-token": ["dsi_0123456789ab"],
            "non-string": [1],
        }
        for name, refs in cases.items():
            with self.subTest(case=name):
                with self.assertRaises(CoreError) as caught:
                    self.bind("session-a", "msg-1", refs)
                self.assertEqual(caught.exception.code, protocol.ERR_INVALID_INPUT)
        with self.assertRaises(CoreError) as caught:
            self.command(
                "collaboration.reference.bind",
                {"sessionId": "session-a", "nativeMessageId": "", "contextRefs": [reference["refId"]]},
            )
        self.assertEqual(caught.exception.code, protocol.ERR_INVALID_INPUT)


class ContextReadTest(ReferenceTestBase):
    def test_read_by_native_message_returns_bindings_with_full_reference(self) -> None:
        maotai = self.fix()["reference"]
        pingan = self.fix(page_object=PINGAN, label="平安银行 000001.SZ")["reference"]
        self.bind("session-a", "msg-1", [maotai["refId"], pingan["refId"]])
        result = self.read_context(sessionId="session-a", nativeMessageId="msg-1")
        self.assertEqual(result["sessionId"], "session-a")
        self.assertEqual(result["nativeMessageId"], "msg-1")
        self.assertIsNone(result["reference"], "按消息读只回报绑定集合")
        self.assertEqual(
            [binding["contextRef"] for binding in result["bindings"]],
            [maotai["refId"], pingan["refId"]],
        )
        self.assertEqual(result["bindings"][0]["reference"], maotai)
        self.assertEqual(result["bindings"][1]["reference"], pingan)

    def test_read_by_context_ref_and_message_filter(self) -> None:
        maotai = self.fix()["reference"]
        pingan = self.fix(page_object=PINGAN, label="平安银行 000001.SZ")["reference"]
        self.bind("session-a", "msg-1", [maotai["refId"]])
        self.bind("session-a", "msg-2", [maotai["refId"], pingan["refId"]])
        all_messages = self.read_context(
            sessionId="session-a", contextRef=maotai["refId"]
        )
        self.assertEqual(all_messages["reference"], maotai)
        self.assertEqual(
            [binding["nativeMessageId"] for binding in all_messages["bindings"]],
            ["msg-1", "msg-2"],
        )
        only_msg_2 = self.read_context(
            sessionId="session-a",
            contextRef=maotai["refId"],
            nativeMessageId="msg-2",
        )
        self.assertEqual(only_msg_2["reference"], maotai)
        self.assertEqual(len(only_msg_2["bindings"]), 1)
        self.assertEqual(only_msg_2["bindings"][0]["nativeMessageId"], "msg-2")
        no_binding = self.read_context(
            sessionId="session-a",
            contextRef=pingan["refId"],
            nativeMessageId="msg-1",
        )
        # 这条消息没有绑定平安银行：不能把别的消息的依据当成这条输入的。
        self.assertIsNone(no_binding["reference"])
        self.assertEqual(no_binding["bindings"], [])

    def test_read_by_ref_id_without_session(self) -> None:
        # 浏览器序列化时只拿得到 refId；Host 不传 sessionId 也要能读回依据。
        maotai = self.fix(session_id="session-b")["reference"]
        self.bind("session-b", "msg-9", [maotai["refId"]])
        result = self.read_context(refId=maotai["refId"])
        self.assertEqual(result["sessionId"], "session-b")
        self.assertIsNone(result["nativeMessageId"])
        self.assertEqual(result["reference"], maotai)
        self.assertEqual([binding["contextRef"] for binding in result["bindings"]], [maotai["refId"]])
        self.assertEqual(result["bindings"][0]["nativeMessageId"], "msg-9")

    def test_references_and_bindings_survive_restart(self) -> None:
        maotai = self.fix()["reference"]
        self.bind("session-a", "msg-1", [maotai["refId"]])
        self.restart()
        raw = self.read_context(refId=maotai["refId"])
        self.assertEqual(raw["reference"], maotai, "固定时刻与内容不随重启变化")
        self.assertEqual([entry["contextRef"] for entry in raw["bindings"]], [maotai["refId"]])
        self.assertEqual(
            self.fix()["reference"]["refId"], maotai["refId"], "重启后同一内容仍复用同一条引用"
        )

    def test_read_returns_empty_without_bindings(self) -> None:
        maotai = self.fix()["reference"]
        no_bindings = self.read_context(sessionId="session-a")
        self.assertEqual(
            no_bindings,
            {
                "sessionId": "session-a",
                "nativeMessageId": None,
                "reference": None,
                "bindings": [],
            },
        )
        unknown_session = self.read_context(
            sessionId="session-unknown", nativeMessageId="msg-1"
        )
        self.assertEqual(unknown_session["bindings"], [])
        self.assertEqual(unknown_session["sessionId"], "session-unknown")
        empty = self.read_context()
        self.assertEqual(empty["bindings"], [])
        self.assertIsNone(empty["reference"])
        self.assertIsNone(empty["sessionId"])
        self.assertRegex(maotai["refId"], REF_PATTERN)

    def test_read_rejects_malformed_queries(self) -> None:
        maotai = self.fix()["reference"]
        other = self.fix(label="贵州茅台（个股详情）")["reference"]
        cases = {
            "bad-context-ref": {"contextRef": "dsref_123"},
            "uppercase-ref": {"refId": "dsref_0123456789AB"},
            "non-string-ref": {"refId": 1},
            "conflicting-aliases": {
                "sessionId": "session-a",
                "refId": maotai["refId"],
                "contextRef": other["refId"],
            },
            "non-string-message": {"sessionId": "session-a", "nativeMessageId": 1},
        }
        for name, payload in cases.items():
            with self.subTest(case=name):
                with self.assertRaises(CoreError) as caught:
                    self.read_context(**payload)
                self.assertEqual(caught.exception.code, protocol.ERR_INVALID_INPUT)

    def test_read_unknown_or_foreign_ref_id_is_context_unavailable(self) -> None:
        maotai = self.fix()["reference"]
        with self.assertRaises(CoreError) as caught:
            self.read_context(refId="dsref_ffffffffffff")
        self.assertEqual(caught.exception.code, protocol.ERR_CONTEXT_UNAVAILABLE)
        with self.assertRaises(CoreError) as caught:
            self.read_context(sessionId="session-b", refId=maotai["refId"])
        self.assertEqual(caught.exception.code, protocol.ERR_CONTEXT_UNAVAILABLE)


class ReferenceWriteGateTest(ReferenceTestBase):
    def test_reference_only_message_cannot_begin_write(self) -> None:
        maotai = self.fix()["reference"]
        self.bind("session-a", "msg-1", [maotai["refId"]])
        with self.assertRaises(CoreError) as caught:


            self.command("collaboration.write.begin", {})
        self.assertEqual(caught.exception.code, protocol.ERR_UNKNOWN_COMMAND)


class ReferenceSchemaMigrationTest(unittest.TestCase):
    def test_v16_database_gains_reference_tables(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            storage = Storage(Path(tmp) / DB_FILENAME)
            try:
                self.assertEqual(storage.migrate(), SCHEMA_VERSION)
                with storage.transaction() as conn:
                    conn.execute("DROP TABLE collab_reference_bindings")
                    conn.execute("DROP TABLE collab_references")
                    conn.execute("UPDATE schema_meta SET version = 16")
                self.assertEqual(storage.migrate(), SCHEMA_VERSION)
                tables = {
                    row[0]
                    for row in storage.connection.execute(
                        "SELECT name FROM sqlite_master WHERE type = 'table'"
                    )
                }
                self.assertLessEqual(
                    {"collab_references", "collab_reference_bindings"}, tables
                )
                indexes = {
                    row[0]
                    for row in storage.connection.execute(
                        "SELECT name FROM sqlite_master WHERE type = 'index'"
                    )
                }
                self.assertLessEqual(
                    {
                        "collab_references_session",
                        "collab_reference_bindings_message",
                    },
                    indexes,
                )
            finally:
                storage.close()


if __name__ == "__main__":
    unittest.main()

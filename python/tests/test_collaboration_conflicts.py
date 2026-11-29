"""人工写入与在途 Agent 写入的冲突：登记、两种裁决、收尾与重启恢复。

规则来源是工单 05 与 docs/architecture.md 第 4 节：只对「已领取且仍在途」的同对象
写入建立冲突；已提交事实永不回滚；人工优先必须等在途结算后按最新事实重校验，并经
同一 Core 命令提交。这里全部经正式 Core 入口（含真实导入候选）生成状态。
"""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dailyscreen_plugin import protocol  # noqa: E402
from dailyscreen_plugin.core import CoreError  # noqa: E402
from dailyscreen_plugin.domain import request_fingerprint  # noqa: E402
from test_collaboration_service import CollaborationTestBase  # noqa: E402


class ConflictTestBase(CollaborationTestBase):
    def setUp(self) -> None:
        super().setUp()
        self.session_id = "session-a"
        self.delivered, self.input_row = self.deliver_bind(
            session_id=self.session_id, security_ids=("000001.SZ", "600000.SH")
        )
        self.input_id = self.input_row["inputId"]

    # --- 辅助 ---

    def agent_begin(
        self,
        domain_request_id: str = "agent-write-1",
        objects: list[dict] | None = None,
        *,
        tool_call_id: str = "call-1",
    ) -> dict:
        return self.begin(
            domain_request_id,
            self.session_id,
            self.input_id,
            objects or [{"kind": "candidate", "id": "000001.SZ"}],
            tool_call_id=tool_call_id,
        )["write"]

    def human_execute(
        self, name: str, payload: dict, request_id: str | None = None
    ) -> dict:
        return self.execute_as(self.human_actor(), name, payload, request_id)

    def human_command(self, name: str, payload: dict, request_id: str | None = None) -> dict:
        return self.human_execute(name, payload, request_id)["result"]

    def agent_execute(self, name: str, payload: dict, request_id: str | None = None) -> dict:
        return self.execute_as(
            self.agent_actor(self.session_id, self.input_id), name, payload, request_id
        )

    def human_act(self, action: str, items: list[dict], request_id: str | None = None) -> dict:
        return self.human_execute(
            "candidate.act", {"action": action, "items": items}, request_id
        )

    def choose(self, conflict_id: str, choice: str, request_id: str | None = None) -> dict:
        return self.command(
            "collaboration.conflict.choose",
            {"conflictId": conflict_id, "choice": choice},
            request_id,
        )

    def commit(self, conflict_id: str, request_id: str | None = None) -> dict:
        return self.command(
            "collaboration.conflict.commit", {"conflictId": conflict_id}, request_id
        )

    def candidate(self, candidate_id: str = "000001.SZ") -> dict:
        return self.detail(candidate_id)

    def item(self, candidate_id: str, revision: int) -> dict:
        return {"candidateId": candidate_id, "expectedRevision": revision}


class ConflictRegistrationTest(ConflictTestBase):
    def test_human_write_against_inflight_agent_write_is_registered_not_committed(self) -> None:
        write = self.agent_begin()
        before = self.candidate()
        response = self.human_act("later", [self.item("000001.SZ", before["revision"])], "human-1")

        self.assertEqual(response["status"], "conflict")
        self.assertNotIn("receipt", response)
        conflict = response["conflict"]
        self.assertTrue(conflict["conflictId"].startswith("conflict-"))
        self.assertEqual(conflict["objectKind"], "candidate")
        self.assertEqual(conflict["objectId"], "000001.SZ")
        self.assertEqual(conflict["agentSessionId"], "session-a")
        self.assertEqual(conflict["agentWriteRequestId"], "agent-write-1")
        self.assertEqual(conflict["agentInputId"], write["inputId"])
        self.assertEqual(conflict["agentToolCallId"], "call-1")
        self.assertEqual(conflict["humanRequestId"], "human-1")
        self.assertEqual(conflict["humanCommand"], "candidate.act")
        self.assertEqual(conflict["state"], "pending")
        self.assertIn("人工归类", conflict["humanSummary"])
        self.assertRegex(conflict["createdAt"], r"Z$")
        self.assertIsNone(conflict["decidedAt"])
        self.assertIsNone(conflict["note"])
        self.assertNotIn("humanInput", conflict)
        # 原人工请求的完整入参与操作者留在库里，供 human-wins 收尾重放。
        stored = self.core.storage.connection.execute(
            "SELECT human_input_json, human_actor_id FROM collab_conflicts WHERE conflict_id = ?",
            (conflict["conflictId"],),
        ).fetchone()
        self.assertEqual(json.loads(stored["human_input_json"])["items"][0]["expectedRevision"], before["revision"])
        self.assertEqual(stored["human_actor_id"], "web-panel")

        # 人工请求没有提交：没有回执、候选状态与版本保持原样。
        with self.assertRaises(CoreError) as missing_receipt:
            self.core.receipt("human-1")
        self.assertEqual(missing_receipt.exception.code, protocol.ERR_RECEIPT_NOT_FOUND)
        after = self.candidate()
        self.assertEqual((after["state"], after["revision"]), (before["state"], before["revision"]))

        # 重放同一人工请求读回同一条冲突，而不是再登记一条。
        replay = self.human_act(
            "later", [self.item("000001.SZ", before["revision"])], "human-1"
        )
        self.assertEqual(replay["status"], "conflict")
        self.assertEqual(replay["conflict"]["conflictId"], conflict["conflictId"])
        self.assertEqual(len(self.conflicts_read()), 1)
        self.assertEqual(self.conflicts_read(state="pending")[0]["conflictId"], conflict["conflictId"])
        self.assertEqual(self.overview()["conflicts"][0]["conflictId"], conflict["conflictId"])

    def test_human_write_on_other_object_is_committed_normally(self) -> None:
        self.agent_begin()
        result = self.human_command(
            "note.create", {"securityId": "600000.SH", "body": "无关对象"}
        )
        self.assertEqual(result["note"]["securityId"], "600000.SH")
        self.assertEqual(self.conflicts_read(), [])
        self.assertEqual(self.candidate("600000.SH")["state"], "pending")

    def test_same_human_request_retry_requires_identical_identity(self) -> None:
        self.agent_begin()
        before = self.candidate()
        item = self.item("000001.SZ", before["revision"])
        response = self.human_execute(
            "candidate.act", {"action": "later", "items": [item]}, "human-identity"
        )
        conflict = response["conflict"]
        stored = self.core.storage.connection.execute(
            "SELECT human_fingerprint FROM collab_conflicts WHERE conflict_id = ?",
            (conflict["conflictId"],),
        ).fetchone()
        self.assertEqual(
            stored["human_fingerprint"],
            request_fingerprint(
                "web-panel", "candidate.act", {"action": "later", "items": [item]}
            ),
        )

        # 同内容重试读回同一条冲突。
        replay = self.human_execute(
            "candidate.act", {"action": "later", "items": [item]}, "human-identity"
        )
        self.assertEqual(replay["conflict"]["conflictId"], conflict["conflictId"])
        self.assertEqual(len(self.conflicts_read()), 1)

        # 换动作/换操作者 = 同 requestId 的另一个请求，明确拒绝且不提交。
        with self.assertRaises(CoreError) as changed_payload:
            self.human_execute(
                "candidate.act", {"action": "dismiss", "items": [item]}, "human-identity"
            )
        self.assertEqual(changed_payload.exception.code, protocol.ERR_REQUEST_CONFLICT)
        with self.assertRaises(CoreError) as changed_actor:
            self.execute_as(
                {"id": "other-panel", "kind": "human"},
                "candidate.act",
                {"action": "later", "items": [item]},
                "human-identity",
            )
        self.assertEqual(changed_actor.exception.code, protocol.ERR_REQUEST_CONFLICT)
        self.assertEqual(len(self.conflicts_read()), 1)
        self.assertEqual(self.candidate()["revision"], before["revision"])
        with self.assertRaises(CoreError) as missing_receipt:
            self.core.receipt("human-identity")
        self.assertEqual(missing_receipt.exception.code, protocol.ERR_RECEIPT_NOT_FOUND)

    def test_conflict_detection_covers_note_objects(self) -> None:
        note = self.human_command(
            "note.create", {"securityId": "000001.SZ", "body": "原始正文"}
        )["note"]
        self.agent_begin(objects=[{"kind": "note", "id": note["noteId"]}])
        response = self.human_execute(
            "note.update",
            {
                "noteId": note["noteId"],
                "body": "人工修改",
                "expectedRevision": note["revision"],
            },
            "human-note-1",
        )
        self.assertEqual(response["status"], "conflict")
        self.assertEqual(response["conflict"]["objectKind"], "note")
        self.assertEqual(response["conflict"]["objectId"], note["noteId"])
        self.assertEqual(response["conflict"]["humanCommand"], "note.update")
        self.assertEqual(
            self.core.read("note.list", {"securityId": "000001.SZ"})["notes"][0]["body"],
            "原始正文",
        )


    def test_conflict_detection_covers_security_objects(self) -> None:
        self.agent_begin(objects=[{"kind": "security", "id": "600000.SH"}])
        response = self.human_execute(
            "observation.membership.save",
            {
                "securityId": "600000.SH",
                "groupIds": ["default"],
                "expectedGroups": [{"groupId": "default", "revision": 0}],
            },
            "human-membership-1",
        )
        self.assertEqual(response["status"], "conflict")
        self.assertEqual(response["conflict"]["objectKind"], "security")
        self.assertEqual(response["conflict"]["objectId"], "600000.SH")
        self.assertEqual(response["conflict"]["humanCommand"], "observation.membership.save")
        self.assertEqual(self.conflicts_read(), [response["conflict"]])


class CleanupConflictTest(ConflictTestBase):
    def test_human_cleanup_conflicts_with_inflight_agent_write_on_pool_object(self) -> None:
        # 只让 600000 在途；池按 securityId 排序后，冲突应落在它而不是队首的 000001。
        self.agent_begin(objects=[{"kind": "candidate", "id": "600000.SH"}])
        pool = self.core.read("candidate.cleanup-pool", {"importDate": "2026-11-16"})
        self.assertEqual(
            [item["securityId"] for item in pool["items"]],
            ["000001.SZ", "600000.SH", "600519.SH"],
        )
        self.assertEqual(pool["total"], 3)
        response = self.human_execute(
            "candidate.cleanup", {"importDate": "2026-11-16"}, "human-cleanup"
        )
        self.assertEqual(response["status"], "conflict")
        conflict = response["conflict"]
        self.assertEqual(conflict["humanCommand"], "candidate.cleanup")
        self.assertEqual(conflict["objectKind"], "candidate")
        self.assertEqual(conflict["objectId"], "600000.SH")
        self.assertIn("人工清理待归类池", conflict["humanSummary"])
        self.assertNotIn("前 500 个对象", conflict["humanSummary"])

        # 导入日不匹配时清理池为空，不被这条在途写入拦住，正常提交。
        other = self.human_execute(
            "candidate.cleanup", {"importDate": "2026-11-17"}, "human-cleanup-other"
        )
        self.assertEqual(other["status"], "committed")
        self.assertEqual(other["result"]["cleared"], 0)

    def test_human_cleanup_truncates_conflict_scan_to_first_500_objects(self) -> None:
        with self.core.storage.transaction() as conn:
            for index in range(504):
                security_id = f"7{index:04d}.SZ"
                conn.execute(
                    "INSERT INTO candidates (candidate_id, security_id, state, queue_order,"
                    " first_seen_at) VALUES (?, ?, 'pending', ?, ?)",
                    (security_id, security_id, 10 + index, "2026-11-16T01:00:00.000Z"),
                )
        self.agent_begin()
        response = self.human_execute("candidate.cleanup", {}, "human-cleanup-truncated")
        self.assertEqual(response["status"], "conflict")
        conflict = response["conflict"]
        self.assertEqual(conflict["objectId"], "000001.SZ")
        self.assertIn("前 500 个对象", conflict["humanSummary"])


class AgentWinsTest(ConflictTestBase):
    def test_agent_wins_voids_human_request_and_releases_session(self) -> None:
        self.agent_begin()
        before = self.candidate()
        response = self.human_act(
            "later", [self.item("000001.SZ", before["revision"])], "human-agent-wins"
        )
        conflict_id = response["conflict"]["conflictId"]

        chosen = self.choose(conflict_id, "agent")
        self.assertEqual(chosen["conflict"]["state"], "agent-wins")
        self.assertEqual(chosen["inflight"], [])
        self.assertRegex(chosen["conflict"]["decidedAt"], r"Z$")
        self.assertIn("作废", chosen["conflict"]["note"])
        self.assertEqual(chosen["session"]["hold"]["state"], "none")
        self.assertEqual(self.conflicts_read(state="pending"), [])
        self.assertEqual(self.conflicts_read(state="agent-wins")[0]["conflictId"], conflict_id)

        # 再次选择 Agent 优先是幂等的；改为人工优先则状态不允许。
        again = self.choose(conflict_id, "agent", request_id="choose-agent-replay")
        self.assertEqual(again["conflict"]["state"], "agent-wins")
        with self.assertRaises(CoreError) as wrong_choice:
            self.choose(conflict_id, "human")
        self.assertEqual(wrong_choice.exception.code, protocol.ERR_CONFLICT_STATE)

        # Agent 结算后，原人工请求已经作废：同 requestId 重试返回 request-conflict，
        # 不能借重试把已作废的请求重新提交；换 requestId 后同一动作可以提交。
        settled = self.settle("agent-write-1")["write"]
        self.assertEqual(settled["state"], "committed")
        with self.assertRaises(CoreError) as terminal:
            self.human_act(
                "later", [self.item("000001.SZ", before["revision"])], "human-agent-wins"
            )
        self.assertEqual(terminal.exception.code, protocol.ERR_REQUEST_CONFLICT)
        self.assertIn("作废", terminal.exception.message)
        self.assertEqual(self.candidate()["state"], "pending")
        retried = self.human_execute(
            "candidate.act",
            {"action": "later", "items": [self.item("000001.SZ", before["revision"])]},
            "human-agent-wins-retry",
        )
        self.assertEqual(retried["status"], "committed")
        self.assertEqual(retried["result"]["results"][0]["state"], "later")
        self.assertEqual(self.core.receipt("human-agent-wins-retry")["receipt"]["status"], "committed")

    def test_agent_wins_after_human_choice_releases_conflict_hold(self) -> None:
        self.agent_begin()
        before = self.candidate()
        response = self.human_act(
            "later", [self.item("000001.SZ", before["revision"])], "human-release"
        )
        conflict_id = response["conflict"]["conflictId"]
        await_result = self.choose(conflict_id, "human")
        self.assertEqual(await_result["conflict"]["state"], "awaiting-agent")
        self.assertEqual(await_result["session"]["hold"]["state"], "held")

        changed = self.choose(conflict_id, "agent", request_id="choose-changed-mind")
        self.assertEqual(changed["conflict"]["state"], "agent-wins")
        self.assertEqual(changed["session"]["hold"]["state"], "released")
        self.assertRegex(changed["session"]["hold"]["releasedAt"], r"Z$")
        self.settle("agent-write-1")
        self.assertEqual(self.candidate()["state"], "pending")


class HumanWinsTest(ConflictTestBase):
    def test_choose_human_waits_for_inflight_then_commits_with_refreshed_revision(self) -> None:
        before = self.candidate()
        self.agent_begin()
        self.agent_execute(
            "candidate.act",
            {"action": "dismiss", "items": [self.item("000001.SZ", before["revision"])]},
            "agent-dismisses",
        )
        self.assertEqual(self.candidate()["revision"], before["revision"] + 1)
        self.assertEqual(self.candidate()["state"], "dismissed")

        # 人工读取的是旧版本；预期提交时会被刷新为最新事实。
        response = self.human_act(
            "reclassify", [self.item("000001.SZ", before["revision"])], "human-wins-1"
        )
        self.assertEqual(response["status"], "conflict")
        conflict_id = response["conflict"]["conflictId"]

        waiting = self.choose(conflict_id, "human")
        self.assertEqual(waiting["conflict"]["state"], "awaiting-agent")
        self.assertEqual(len(waiting["inflight"]), 1)
        self.assertEqual(waiting["inflight"][0]["requestId"], "agent-write-1")
        self.assertEqual(waiting["session"]["hold"]["state"], "held")
        self.assertIn("等待在途", waiting["conflict"]["note"])

        # awaiting-agent 期间，该会话已被挂起，同会话的新写入被挂起标记拦住。
        with self.assertRaises(CoreError) as pending_block:
            self.agent_begin("agent-write-during-awaiting")
        self.assertEqual(pending_block.exception.code, protocol.ERR_SESSION_HELD)

        with self.assertRaises(CoreError) as still_writing:
            self.commit(conflict_id)
        self.assertEqual(still_writing.exception.code, protocol.ERR_AGENT_STILL_WRITING)
        self.assertIn("agent-write-1", still_writing.exception.message)
        self.assertEqual(self.conflicts_read()[0]["state"], "awaiting-agent")

        self.settle("agent-write-1")
        committed = self.commit(conflict_id, "commit-human-win")
        self.assertEqual(committed["conflict"]["state"], "human-wins")
        self.assertEqual(committed["session"]["hold"]["state"], "held")
        self.assertIsNotNone(committed["receipt"])
        self.assertEqual(committed["receipt"]["requestId"], "human-wins-1")
        self.assertEqual(committed["receipt"]["status"], "committed")
        self.assertTrue(committed["receipt"]["receipt"]["requestId"] == "human-wins-1")
        self.assertEqual(committed["receipt"]["result"]["action"], "reclassify")

        after = self.candidate()
        self.assertEqual(after["state"], "pending")
        self.assertEqual(after["revision"], before["revision"] + 2)
        found = self.core.receipt("human-wins-1")
        self.assertEqual(found["receipt"]["requestId"], "human-wins-1")
        self.assertEqual(found["result"]["action"], "reclassify")

        # 收尾后重放 commit：按既有回执读回，不重复提交。
        replay = self.commit(conflict_id, "commit-human-win-replay")
        self.assertEqual(replay["conflict"]["state"], "human-wins")
        self.assertEqual(replay["receipt"]["requestId"], "human-wins-1")
        self.assertEqual(self.candidate()["revision"], after["revision"])
        with self.assertRaises(CoreError) as wrong_choice:
            self.choose(conflict_id, "agent")
        self.assertEqual(wrong_choice.exception.code, protocol.ERR_CONFLICT_STATE)

    def test_choose_human_without_inflight_commits_immediately(self) -> None:
        before = self.candidate()
        self.agent_begin()
        response = self.human_act(
            "later", [self.item("000001.SZ", before["revision"])], "human-immediate"
        )
        conflict_id = response["conflict"]["conflictId"]
        self.settle("agent-write-1")

        chosen = self.choose(conflict_id, "human")
        self.assertEqual(chosen["conflict"]["state"], "human-wins")
        self.assertEqual(chosen["inflight"], [])
        self.assertIsNotNone(chosen["receipt"])
        self.assertEqual(chosen["receipt"]["result"]["results"][0]["state"], "later")
        self.assertEqual(chosen["session"]["hold"]["state"], "held")
        self.assertEqual(self.candidate()["state"], "later")
        self.assertEqual(self.core.receipt("human-immediate")["receipt"]["status"], "committed")

    def test_choose_human_immediate_commit_failure_keeps_awaiting_agent(self) -> None:
        before = self.candidate()
        self.agent_begin()
        response = self.human_act(
            "reclassify", [self.item("000001.SZ", before["revision"])], "human-choose-fails"
        )
        conflict_id = response["conflict"]["conflictId"]
        self.settle("agent-write-1")
        with self.assertRaises(CoreError) as failed:
            self.choose(conflict_id, "human")
        self.assertEqual(failed.exception.code, protocol.ERR_STATE_CONFLICT)

        conflicts = self.conflicts_read()
        self.assertEqual(conflicts[0]["state"], "awaiting-agent")
        self.assertIn("提交失败", conflicts[0]["note"])
        session = self.session_read("session-a")["session"]
        self.assertEqual(session["hold"]["state"], "held")
        self.assertEqual(self.candidate()["state"], "pending")

    def test_human_wins_keeps_original_request_identity_on_refreshed_receipt(self) -> None:
        """刷新过的 expectedRevision 不改请求身份：回执与重放都按原载荷指纹。"""
        before = self.candidate()
        self.agent_begin()
        original = {"action": "later", "items": [self.item("000001.SZ", before["revision"])]}
        response = self.human_execute("candidate.act", original, "human-identity-win")
        conflict_id = response["conflict"]["conflictId"]
        self.settle("agent-write-1")

        committed = self.choose(conflict_id, "human")
        self.assertEqual(committed["conflict"]["state"], "human-wins")
        # 冲突表保存的原始身份与回执指纹是同一份原载荷指纹。
        conflict_row = self.core.storage.connection.execute(
            "SELECT human_fingerprint FROM collab_conflicts WHERE conflict_id = ?",
            (conflict_id,),
        ).fetchone()
        expected = request_fingerprint("web-panel", "candidate.act", original)
        self.assertEqual(conflict_row["human_fingerprint"], expected)
        receipt_row = self.core.storage.connection.execute(
            "SELECT fingerprint FROM receipts WHERE request_id = ?", ("human-identity-win",)
        ).fetchone()
        self.assertEqual(receipt_row["fingerprint"], expected)

        # 原身份重试按原 requestId 重放，不重复提交。
        replay = self.human_execute("candidate.act", original, "human-identity-win")
        self.assertEqual(replay["status"], "replayed")
        self.assertEqual(replay["result"], committed["receipt"]["result"])
        self.assertEqual(self.candidate()["revision"], before["revision"] + 1)

        changed = {"action": "dismiss", "items": [self.item("000001.SZ", before["revision"] + 1)]}
        with self.assertRaises(CoreError) as changed_payload:
            self.human_execute("candidate.act", changed, "human-identity-win")
        self.assertEqual(changed_payload.exception.code, protocol.ERR_REQUEST_CONFLICT)

    def test_commit_failure_keeps_awaiting_agent_and_records_real_error(self) -> None:
        before = self.candidate()
        self.agent_begin()
        self.agent_execute(
            "candidate.act",
            {"action": "later", "items": [self.item("000001.SZ", before["revision"])]},
            "agent-acts-later",
        )
        response = self.human_act(
            "reclassify", [self.item("000001.SZ", before["revision"])], "human-fails"
        )
        conflict_id = response["conflict"]["conflictId"]
        self.choose(conflict_id, "human")
        self.settle("agent-write-1")

        with self.assertRaises(CoreError) as failed:
            self.commit(conflict_id)
        self.assertEqual(failed.exception.code, protocol.ERR_STATE_CONFLICT)

        conflicts = self.conflicts_read()
        self.assertEqual(len(conflicts), 1)
        self.assertEqual(conflicts[0]["state"], "awaiting-agent")
        self.assertIn("提交失败", conflicts[0]["note"])
        self.assertIn(protocol.ERR_STATE_CONFLICT, conflicts[0]["note"])
        # 批量命令的逐项失败保留在真实回执里，已提交的 Agent 事实没有回滚。
        failed_receipt = self.core.receipt("human-fails")["result"]
        self.assertEqual(failed_receipt["failed"], 1)
        self.assertEqual(failed_receipt["succeeded"], 0)
        self.assertEqual(self.candidate()["state"], "later")

    def test_conflict_blocks_new_agent_writes_until_decided(self) -> None:
        self.agent_begin()
        before = self.candidate()
        response = self.human_act(
            "later", [self.item("000001.SZ", before["revision"])], "human-blocks"
        )
        conflict_id = response["conflict"]["conflictId"]

        with self.assertRaises(CoreError) as blocked:
            self.agent_begin("agent-write-2")
        self.assertEqual(blocked.exception.code, protocol.ERR_CONFLICT_PENDING)
        self.assertIn(conflict_id, blocked.exception.message)

        # 无关对象不受影响。
        other = self.agent_begin(
            "agent-write-other", [{"kind": "candidate", "id": "600000.SH"}]
        )
        self.assertEqual(other["objectId"], "600000.SH")

        self.choose(conflict_id, "agent")
        allowed = self.agent_begin("agent-write-3")
        self.assertEqual(allowed["state"], "inflight")


class BatchConflictTest(ConflictTestBase):
    def setUp(self) -> None:
        super().setUp()
        _, self.other_input = self.deliver_bind(
            session_id="session-b", security_ids=("000001.SZ", "600000.SH")
        )

    def _begin_other(self, domain_request_id: str, candidate_id: str) -> dict:
        return self.begin(
            domain_request_id,
            "session-b",
            self.other_input["inputId"],
            [{"kind": "candidate", "id": candidate_id}],
        )["write"]

    def test_one_conflict_holds_all_objects_and_sessions(self) -> None:
        self.agent_begin("agent-write-a", [{"kind": "candidate", "id": "000001.SZ"}])
        self._begin_other("agent-write-b", "600000.SH")
        first = self.candidate("000001.SZ")["revision"]
        second = self.candidate("600000.SH")["revision"]
        payload = {
            "action": "later",
            "items": [
                self.item("000001.SZ", first),
                self.item("600000.SH", second),
            ],
        }
        response = self.human_execute("candidate.act", payload, "human-batch")
        self.assertEqual(response["status"], "conflict")
        conflict = response["conflict"]
        self.assertEqual(
            [entry["id"] for entry in conflict["objects"]],
            ["000001.SZ", "600000.SH"],
        )
        self.assertEqual(
            [write["requestId"] for write in conflict["agentWrites"]],
            ["agent-write-a", "agent-write-b"],
        )
        self.assertEqual(
            [write["sessionId"] for write in conflict["agentWrites"]],
            ["session-a", "session-b"],
        )
        # 主字段保留首个对象/首条写入，旧读取方仍能工作。
        self.assertEqual(
            (conflict["objectKind"], conflict["objectId"]),
            ("candidate", "000001.SZ"),
        )
        self.assertEqual(conflict["agentWriteRequestId"], "agent-write-a")
        self.assertIn("2 个对象", conflict["humanSummary"])
        self.assertEqual(len(self.conflicts_read()), 1)

        # 两个对象都因这条冲突被拦住。
        with self.assertRaises(CoreError) as blocked:
            self.agent_begin("agent-write-c", [{"kind": "candidate", "id": "600000.SH"}])
        self.assertEqual(blocked.exception.code, protocol.ERR_CONFLICT_PENDING)

        conflict_id = conflict["conflictId"]
        waiting = self.choose(conflict_id, "human")
        self.assertEqual(waiting["conflict"]["state"], "awaiting-agent")
        self.assertEqual(
            {session["sessionId"] for session in waiting["sessions"]},
            {"session-a", "session-b"},
        )
        self.assertTrue(all(session["hold"]["state"] == "held" for session in waiting["sessions"]))
        self.assertEqual(
            {write["requestId"] for write in waiting["inflight"]},
            {"agent-write-a", "agent-write-b"},
        )
        # 全部对象无在途之前不能收尾。
        with self.assertRaises(CoreError) as still_writing:
            self.commit(conflict_id)
        self.assertEqual(still_writing.exception.code, protocol.ERR_AGENT_STILL_WRITING)

        self.settle("agent-write-a")
        self.settle("agent-write-b")
        committed = self.commit(conflict_id)
        self.assertEqual(committed["conflict"]["state"], "human-wins")
        self.assertEqual(
            {session["sessionId"] for session in committed["sessions"]},
            {"session-a", "session-b"},
        )
        self.assertTrue(all(session["hold"]["state"] == "held" for session in committed["sessions"]))
        self.assertEqual(
            [row["state"] for row in committed["receipt"]["result"]["results"]],
            ["later", "later"],
        )
        self.assertEqual(self.candidate("000001.SZ")["state"], "later")
        self.assertEqual(self.candidate("600000.SH")["state"], "later")

        # 原身份重试读回同一回执。
        replay = self.human_execute("candidate.act", payload, "human-batch")
        self.assertEqual(replay["status"], "replayed")
        self.assertEqual(replay["result"], committed["receipt"]["result"])

    def test_conflict_covers_human_objects_without_an_initial_writer(self) -> None:
        self.agent_begin("agent-write-a", [{"kind": "candidate", "id": "000001.SZ"}])
        first = self.candidate("000001.SZ")["revision"]
        second = self.candidate("600000.SH")["revision"]
        payload = {
            "action": "later",
            "items": [
                self.item("000001.SZ", first),
                self.item("600000.SH", second),
            ],
        }
        response = self.human_execute("candidate.act", payload, "human-all-objects")
        self.assertEqual(response["status"], "conflict")
        conflict = response["conflict"]
        self.assertEqual(
            [entry["id"] for entry in conflict["objects"]],
            ["000001.SZ", "600000.SH"],
            "人工请求涉及的全部对象都进入冲突，不只当前撞上写入的那一个",
        )
        self.assertEqual(
            [write["requestId"] for write in conflict["agentWrites"]],
            ["agent-write-a"],
            "agentWrites 仍只记录真正在途的写入",
        )

        # 600000.SH 当时没有写入，但裁决期间也不能让 Agent 抢先写。
        with self.assertRaises(CoreError) as blocked:
            self._begin_other("agent-write-b", "600000.SH")
        self.assertEqual(blocked.exception.code, protocol.ERR_CONFLICT_PENDING)

        self.settle("agent-write-a")
        committed = self.choose(conflict["conflictId"], "human")
        self.assertEqual(committed["conflict"]["state"], "human-wins")
        self.assertEqual(self.candidate("600000.SH")["state"], "later")
        self.assertEqual(
            [row["state"] for row in committed["receipt"]["result"]["results"]],
            ["later", "later"],
        )

    def test_agent_wins_keeps_hold_while_same_session_has_other_conflicts(self) -> None:
        self.agent_begin("agent-write-x", [{"kind": "candidate", "id": "000001.SZ"}])
        self.agent_begin("agent-write-y", [{"kind": "candidate", "id": "600000.SH"}])
        rev_a = self.candidate("000001.SZ")["revision"]
        rev_b = self.candidate("600000.SH")["revision"]
        first = self.human_execute(
            "candidate.act",
            {"action": "later", "items": [self.item("000001.SZ", rev_a)]},
            "human-batch-x",
        )
        second = self.human_execute(
            "candidate.act",
            {"action": "later", "items": [self.item("600000.SH", rev_b)]},
            "human-batch-y",
        )
        first_id = first["conflict"]["conflictId"]
        second_id = second["conflict"]["conflictId"]

        # 两条冲突都选人工优先：会话被挂起（原因指向最近一次收尾中）。
        self.choose(first_id, "human")
        self.choose(second_id, "human")
        self.assertEqual(
            self.session_read("session-a")["session"]["hold"]["state"], "held"
        )

        # 同会话还有另一条待裁决冲突：释放第一条时要保持挂起。
        kept = self.choose(first_id, "agent", request_id="choose-first-agent")
        self.assertEqual(kept["conflict"]["state"], "agent-wins")
        self.assertEqual(
            {session["sessionId"]: session["hold"]["state"] for session in kept["sessions"]},
            {"session-a": "held"},
        )
        self.assertEqual(self.session_read("session-a")["session"]["hold"]["state"], "held")

        released = self.choose(second_id, "agent", request_id="choose-second-agent")
        self.assertEqual(released["conflict"]["state"], "agent-wins")
        self.assertEqual(released["sessions"][0]["hold"]["state"], "released")
        self.assertEqual(
            self.session_read("session-a")["session"]["hold"]["state"], "released"
        )


class ConflictHoldRetentionTest(ConflictTestBase):
    def test_agent_wins_keeps_hold_created_by_another_human_wins_conflict(self) -> None:
        """同一会话的两个冲突：后者 Agent 优先不能解除前者人工优先留下的挂起。"""
        self.agent_begin("hold-write-a", [{"kind": "candidate", "id": "000001.SZ"}])
        self.agent_begin("hold-write-b", [{"kind": "candidate", "id": "600000.SH"}])
        revision_a = self.candidate("000001.SZ")["revision"]
        revision_b = self.candidate("600000.SH")["revision"]

        first = self.human_act(
            "later", [self.item("000001.SZ", revision_a)], "hold-human-a"
        )
        first_id = first["conflict"]["conflictId"]
        self.choose(first_id, "human")
        self.settle("hold-write-a")
        won = self.commit(first_id)
        self.assertEqual(won["conflict"]["state"], "human-wins")
        held_reason = won["session"]["hold"]["reason"]
        self.assertTrue(held_reason.startswith(f"冲突 {first_id}"))
        self.assertEqual(
            self.session_read("session-a")["session"]["hold"]["state"], "held"
        )

        second = self.human_act(
            "later", [self.item("600000.SH", revision_b)], "hold-human-b"
        )
        second_id = second["conflict"]["conflictId"]
        chosen = self.choose(second_id, "agent")
        self.assertEqual(chosen["conflict"]["state"], "agent-wins")
        # 冲突 1 是 human-wins 终态，它的挂起必须保留；冲突 2 只释放自己建立的占位。
        session = self.session_read("session-a")["session"]
        self.assertEqual(session["hold"]["state"], "held")
        self.assertEqual(session["hold"]["reason"], held_reason)


class LegacyConflictViewTest(ConflictTestBase):
    def test_old_conflict_row_falls_back_to_primary_object_and_write(self) -> None:
        """schema 13 之前的冲突行没有完整对象/写入列表：读取与拦截回退到主字段。"""
        self.agent_begin("legacy-write")
        before = self.candidate()
        response = self.human_execute(
            "candidate.act",
            {"action": "later", "items": [self.item("000001.SZ", before["revision"])]},
            "human-legacy",
        )
        conflict_id = response["conflict"]["conflictId"]
        with self.core.storage.transaction() as conn:
            conn.execute(
                "UPDATE collab_conflicts SET objects_json = '[]', agent_writes_json = '[]',"
                " human_fingerprint = '' WHERE conflict_id = ?",
                (conflict_id,),
            )

        view = self.conflicts_read()[0]
        self.assertEqual(view["objects"], [{"kind": "candidate", "id": "000001.SZ"}])
        self.assertEqual(
            view["agentWrites"],
            [
                {
                    "requestId": "legacy-write",
                    "sessionId": "session-a",
                    "sessionKey": "session-a",
                    "inputId": self.input_id,
                    "toolCallId": "call-1",
                }
            ],
        )

        # 旧行没有指纹时按字段比较：同内容重试仍读回同一条冲突。
        replay = self.human_execute(
            "candidate.act",
            {"action": "later", "items": [self.item("000001.SZ", before["revision"])]},
            "human-legacy",
        )
        self.assertEqual(replay["conflict"]["conflictId"], conflict_id)

        # 对象拦截也回退到主对象：另一个会话写同一对象仍被拦住。
        _, other_input = self.deliver_bind(session_id="session-b")
        with self.assertRaises(CoreError) as blocked:
            self.begin(
                "legacy-other",
                "session-b",
                other_input["inputId"],
                [{"kind": "candidate", "id": "000001.SZ"}],
            )
        self.assertEqual(blocked.exception.code, protocol.ERR_CONFLICT_PENDING)


class ConflictRestartTest(ConflictTestBase):
    def test_pending_conflict_survives_restart_and_can_be_committed(self) -> None:
        before = self.candidate()
        self.agent_begin()
        response = self.human_act(
            "later", [self.item("000001.SZ", before["revision"])], "human-restart-conflict"
        )
        conflict_id = response["conflict"]["conflictId"]

        self.restart()

        conflicts = self.conflicts_read()
        self.assertEqual(len(conflicts), 1)
        self.assertEqual(conflicts[0]["conflictId"], conflict_id)
        self.assertEqual(conflicts[0]["state"], "pending")
        self.assertEqual(conflicts[0]["humanRequestId"], "human-restart-conflict")
        # 领域命令没有执行：重启核对把在途写入结算为 failed，人工优先可立即收尾。
        write = self.session_read("session-a")["writes"][0]
        self.assertEqual(write["state"], "failed")

        chosen = self.choose(conflict_id, "human")
        self.assertEqual(chosen["conflict"]["state"], "human-wins")
        self.assertEqual(chosen["receipt"]["requestId"], "human-restart-conflict")
        self.assertEqual(self.candidate()["state"], "later")

    def test_restart_reconciles_committed_write_before_conflict_finishes(self) -> None:
        before = self.candidate()
        self.agent_begin("restart-committed-write")
        response = self.human_act(
            "reclassify", [self.item("000001.SZ", before["revision"])], "human-restart-commit"
        )
        conflict_id = response["conflict"]["conflictId"]
        # Agent 的领域命令已提交，只是进程在 settle 之前中断。
        self.agent_execute(
            "candidate.act",
            {"action": "dismiss", "items": [self.item("000001.SZ", before["revision"])]},
            "restart-committed-write",
        )

        self.restart()

        write = self.session_read("session-a")["writes"][0]
        self.assertEqual(write["state"], "committed")
        chosen = self.choose(conflict_id, "human")
        self.assertEqual(chosen["conflict"]["state"], "human-wins")
        self.assertEqual(self.candidate()["state"], "pending")
        self.assertEqual(
            self.core.receipt("human-restart-commit")["receipt"]["status"], "committed"
        )

    def test_conflict_choose_and_commit_are_required_states(self) -> None:
        with self.assertRaises(CoreError) as missing:
            self.choose("conflict-missing", "human")
        self.assertEqual(missing.exception.code, protocol.ERR_CONFLICT_NOT_FOUND)
        with self.assertRaises(CoreError) as missing_commit:
            self.commit("conflict-missing")
        self.assertEqual(missing_commit.exception.code, protocol.ERR_CONFLICT_NOT_FOUND)


if __name__ == "__main__":
    unittest.main()

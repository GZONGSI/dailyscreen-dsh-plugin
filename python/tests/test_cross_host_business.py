"""工单 02：跨端浏览位置、请求核对、Profile 会话归属与连接身份。

这些用例直接走生产 Core 入口，用不同宿主上下文调用同一份业务库，核对
「共享业务事实、各自浏览位置」与「按 Profile 隔离协作会话」。
"""

from __future__ import annotations

import sys
import unittest
import uuid
from datetime import timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dailyscreen_plugin.core import Core  # noqa: E402
from dailyscreen_plugin.request_context import use_context, RequestContext  # noqa: E402
from test_collaboration_service import CollaborationTestBase  # noqa: E402

HOST_A = {"hostKey": "host-a", "profileKey": "profile-a", "label": "Web"}
HOST_B = {"hostKey": "host-b", "profileKey": "profile-b", "label": "Desktop"}


class _CrossHostBase(CollaborationTestBase):
    def execute_in(self, host: dict | None, name: str, payload: dict, request_id: str | None = None) -> dict:
        return self.core.execute(
            request_id or f"{name}-{uuid.uuid4().hex[:10]}",
            {"id": "web-panel", "kind": "human"},
            {"name": name, "input": payload},
            context=host,
        )

    def command_in(self, host: dict | None, name: str, payload: dict) -> dict:
        return self.execute_in(host, name, payload)["result"]

    def read_in(self, host: dict | None, kind: str, payload: dict | None = None) -> dict:
        return self.core.read(kind, payload, context=host)

    def _delivery_payload(self, session_id: str) -> dict:
        scope = self.stock_scope(["000001.SZ"])
        return {
            "sessionId": session_id,
            "scope": scope,
            "reference": {
                "source": "candidate-list",
                "applied": scope["filters"],
                "securityCount": len(scope["securities"]),
                "securities": scope["securities"],
            },
            "label": "候选 1 只",
        }


class PerHostViewTest(_CrossHostBase):
    def test_legacy_view_is_not_carried_into_new_queues(self) -> None:
        # Q45：旧单行浏览状态不成为新工作队列的初始位置；各 Profile 首次进入
        # 都按默认条件生成自己的队列。
        legacy = self.command_in(
            None,
            "candidate.filter",
            {"sort": {"column": "name", "direction": "desc"}},
        )
        self.assertEqual(legacy["sort"]["column"], "name")

        first_a = self.read_in(HOST_A, "candidate.queue", {})
        first_b = self.read_in(HOST_B, "candidate.queue", {})
        self.assertEqual(first_a["sort"]["column"], "queue")
        self.assertEqual(first_b["sort"]["column"], "queue")
        self.assertEqual(first_a["position"], 1)
        self.assertEqual(first_b["position"], 1)

    def test_filters_and_positions_are_independent(self) -> None:
        view_a = self.command_in(
            HOST_A,
            "candidate.filter",
            {"sort": {"column": "code", "direction": "desc"}},
        )
        view_b = self.command_in(
            HOST_B,
            "candidate.filter",
            {"sort": {"column": "code", "direction": "asc"}},
        )
        first_a = view_a["current"]["candidateId"]
        first_b = view_b["current"]["candidateId"]
        self.assertNotEqual(first_a, first_b)

        read_a = self.read_in(HOST_A, "candidate.queue", {})
        read_b = self.read_in(HOST_B, "candidate.queue", {})
        self.assertEqual(read_a["sort"]["column"], "code")
        self.assertEqual(read_b["sort"]["column"], "code")
        self.assertEqual(read_a["position"], 1)
        self.assertEqual(read_b["position"], 1)
        self.assertNotEqual(read_a["current"]["candidateId"], read_b["current"]["candidateId"])

        moved = self.command_in(HOST_A, "candidate.view", {"candidateId": first_a})
        self.assertEqual(moved["sort"]["direction"], "desc")
        self.assertEqual(self.read_in(HOST_B, "candidate.queue", {})["position"], 1)

    def test_business_facts_are_shared_and_stale_action_conflicts(self) -> None:
        queue = self.read_in(HOST_A, "candidate.queue", {"limit": 1})
        candidate = queue["items"][0]
        self.command_in(HOST_A, "candidate.act", {
            "action": "later",
            "items": [{"candidateId": candidate["candidateId"], "expectedRevision": candidate["revision"]}],
        })
        # 两端读到同一份提交事实。
        after_b = self.read_in(HOST_B, "candidate.detail", {"candidateId": candidate["candidateId"]})
        self.assertEqual(after_b["state"], "later")
        # 另一端仍用旧版本提交时被明确拒绝，而不是覆盖。
        result = self.command_in(HOST_B, "candidate.act", {
            "action": "later",
            "items": [{"candidateId": candidate["candidateId"], "expectedRevision": candidate["revision"]}],
        })
        self.assertEqual(result["failed"], 1)
        self.assertEqual(result["results"][0]["error"]["code"], "state-conflict")

    def test_view_survives_core_restart(self) -> None:
        self.command_in(HOST_A, "candidate.filter", {
            "sort": {"column": "name", "direction": "desc"},
        })
        self.command_in(HOST_B, "candidate.filter", {
            "sort": {"column": "code", "direction": "asc"},
        })
        self.restart()
        self.assertEqual(self.read_in(HOST_A, "candidate.queue", {})["sort"]["column"], "name")
        self.assertEqual(self.read_in(HOST_B, "candidate.queue", {})["sort"]["column"], "code")

    def test_observation_view_is_per_host(self) -> None:
        self.command_in(HOST_A, "observation.update", {"sort": "name_desc", "expectedRevision": 0})
        a = self.read_in(HOST_A, "observation.view", {})
        b = self.read_in(HOST_B, "observation.view", {})
        self.assertEqual(a["state"]["sort"], "name_desc")
        self.assertEqual(b["state"]["sort"], "joined")


class RequestStatusTest(_CrossHostBase):
    def test_receipt_and_unknown_are_distinguished(self) -> None:
        result = self.execute_in(HOST_A, "candidate.filter", {"sort": {"column": "name", "direction": "asc"}})
        request_id = result["requestId"]
        status = self.read_in(HOST_B, "request.status", {"requestId": request_id})
        self.assertTrue(status["known"])
        self.assertEqual(status["kind"], "receipt")
        self.assertEqual(status["state"], "committed")

        missing = self.read_in(HOST_A, "request.status", {"requestId": "missing-request"})
        self.assertFalse(missing["known"])
        self.assertEqual(missing["state"], "unknown")

    def test_monitoring_accepted_run_is_found_by_request_id(self) -> None:
        from dailyscreen_plugin.monitoring import store as monitoring_store

        with self.core.storage.transaction() as conn:
            monitoring_store.insert_run(
                conn,
                run_id="run-cross-host",
                trigger="manual",
                target_dates=["2026-11-16"],
                rule_keys=["price-breakout"],
                market_signature=None,
                started_at="2026-11-16T01:00:00.000Z",
                status="running",
                request_id="monitor-request-1",
            )
        status = self.read_in(HOST_A, "request.status", {"requestId": "monitor-request-1"})
        self.assertTrue(status["known"])
        self.assertEqual(status["kind"], "monitoring")
        self.assertEqual(status["state"], "running")
        self.assertEqual(status["runId"], "run-cross-host")

    def test_import_request_is_found_by_request_id(self) -> None:
        import_request = f"import-{uuid.uuid4().hex[:8]}"
        self.import_codes(import_request, ["000001"])
        status = self.read_in(HOST_B, "request.status", {"requestId": import_request})
        self.assertTrue(status["known"])
        self.assertEqual(status["kind"], "receipt")


class ProfileSessionIsolationTest(_CrossHostBase):
    def test_same_native_session_id_is_isolated_per_profile(self) -> None:
        first = self.core.execute(
            "deliver-a",
            {"id": "web-panel", "kind": "human"},
            {"name": "collaboration.deliver", "input": self._delivery_payload("session-shared")},
            context=HOST_A,
        )["result"]
        second = self.core.execute(
            "deliver-b",
            {"id": "web-panel", "kind": "human"},
            {"name": "collaboration.deliver", "input": self._delivery_payload("session-shared")},
            context=HOST_B,
        )["result"]
        self.assertTrue(first["session"]["sessionId"] == "session-shared")
        self.assertEqual(first["session"]["ownerProfileKey"], "profile-a")
        self.assertEqual(second["session"]["ownerProfileKey"], "profile-b")
        self.assertNotEqual(first["session"]["sessionKey"], second["session"]["sessionKey"])

        overview_a = self.read_in(HOST_A, "collaboration.overview", {})
        overview_b = self.read_in(HOST_B, "collaboration.overview", {})
        same_a = [s for s in overview_a["sessions"] if s["sessionId"] == "session-shared"]
        same_b = [s for s in overview_b["sessions"] if s["sessionId"] == "session-shared"]
        self.assertEqual([s["ownerProfileKey"] for s in same_a], ["profile-a"])
        self.assertEqual([s["ownerProfileKey"] for s in same_b], ["profile-b"])
        self.assertNotEqual(same_a[0]["sessionKey"], same_b[0]["sessionKey"])

    def test_legacy_session_is_claimed_by_verified_profile(self) -> None:
        legacy = self.core.execute(
            "deliver-legacy",
            {"id": "web-panel", "kind": "human"},
            {"name": "collaboration.deliver", "input": self._delivery_payload("session-legacy")},
        )["result"]
        self.assertIsNone(legacy["session"]["ownerProfileKey"])
        self.bind("session-legacy", legacy["delivery"]["token"], "legacy-original-message")
        rejected = self.command_in(HOST_B, "collaboration.session.claim", {
            "sessionId": "session-legacy", "evidence": {"nativeMessageId": "same-session-different-message"},
        })
        self.assertFalse(rejected["claimed"])
        self.assertEqual(rejected["session"]["claimState"], "ambiguous")
        with self.assertRaises(Exception) as unsafe:
            self.command_in(HOST_B, "collaboration.deliver", self._delivery_payload("session-legacy"))
        self.assertEqual(getattr(unsafe.exception, "code", ""), "session-ambiguous")
        claimed = self.core.execute(
            "claim-1",
            {"id": "web-panel", "kind": "human"},
            {
                "name": "collaboration.session.claim",
                "input": {"sessionId": "session-legacy", "evidence": {"nativeMessageId": "legacy-original-message"}},
            },
            context=HOST_A,
        )["result"]
        self.assertTrue(claimed["claimed"])
        self.assertEqual(claimed["session"]["ownerProfileKey"], "profile-a")
        # 另一个 Profile 不能覆盖认领。
        with self.assertRaises(Exception) as context:
            self.core.execute(
                "claim-2",
                {"id": "web-panel", "kind": "human"},
                {
                    "name": "collaboration.session.claim",
                    "input": {"sessionId": "session-legacy", "evidence": {"nativeMessageId": "legacy-original-message"}},
                },
                context=HOST_B,
            )
        self.assertEqual(getattr(context.exception, "code", ""), "claim-conflict")

    def test_claim_without_evidence_marks_ambiguous(self) -> None:
        self.core.execute(
            "deliver-legacy-2",
            {"id": "web-panel", "kind": "human"},
            {"name": "collaboration.deliver", "input": self._delivery_payload("session-ambiguous")},
        )
        result = self.core.execute(
            "claim-no-evidence",
            {"id": "web-panel", "kind": "human"},
            {"name": "collaboration.session.claim", "input": {"sessionId": "session-ambiguous"}},
            context=HOST_A,
        )["result"]
        self.assertFalse(result["claimed"])
        self.assertEqual(result["session"]["claimState"], "ambiguous")
        with self.assertRaises(Exception) as context:
            self.core.execute(
                "write-ambiguous",
                {"id": "web-panel", "kind": "human"},
                {
                    "name": "collaboration.write.begin",
                    "input": {
                        "requestId": "domain-ambiguous",
                        "sessionId": "session-ambiguous",
                        "inputId": "input-1",
                        "objects": [{"kind": "security", "id": "000001.SZ"}],
                    },
                },
                context=HOST_A,
            )
        self.assertEqual(getattr(context.exception, "code", ""), "session-ambiguous")

    def test_cross_profile_hold_targets_owner_session_and_settles(self) -> None:
        a = self.core.execute(
            "deliver-owner",
            {"id": "web-panel", "kind": "human"},
            {"name": "collaboration.deliver", "input": self._delivery_payload("session-owner")},
            context=HOST_A,
        )["result"]
        held = self.core.execute(
            "hold-from-b",
            {"id": "web-panel", "kind": "human"},
            {"name": "collaboration.hold", "input": {"sessionId": "session-owner", "reason": "跨端挂起"}},
            context=HOST_B,
        )["result"]
        self.assertEqual(held["session"]["ownerProfileKey"], a["session"]["ownerProfileKey"])
        self.assertEqual(held["session"]["hold"]["state"], "held")
        self.assertEqual(held["session"]["nativeHold"]["state"], "pending")
        viewed = self.read_in(HOST_A, "collaboration.overview", {})
        session = [row for row in viewed["sessions"] if row["sessionId"] == "session-owner"][0]
        self.assertEqual(session["nativeHold"]["state"], "pending")
        settled = self.core.execute(
            "settle-owner",
            {"id": "web-panel", "kind": "human"},
            {
                "name": "collaboration.native-hold.settle",
                "input": {
                    "sessionId": "session-owner", "applied": True,
                    "intentId": held["session"]["nativeHold"]["intentId"],
                },
            },
            context=HOST_A,
        )["result"]
        self.assertEqual(settled["session"]["nativeHold"]["state"], "applied")

    def test_stale_native_ack_does_not_settle_replacement_intent(self) -> None:
        session = "same-native-hold"
        first = self.command_in(HOST_A, "collaboration.deliver", self._delivery_payload(session))["session"]
        second = self.command_in(HOST_B, "collaboration.deliver", self._delivery_payload(session))["session"]
        target = {"sessionId": session, "sessionKey": first["sessionKey"]}
        held = self.command_in(HOST_B, "collaboration.hold", {**target, "reason": "来自 B"})["session"]
        released = self.command_in(HOST_B, "collaboration.resume", target)["session"]
        held_again = self.command_in(HOST_B, "collaboration.hold", {**target, "reason": "重新挂起"})["session"]
        self.assertEqual(len({row["nativeHold"]["intentId"] for row in (held, released, held_again)}), 3)
        for old in (held, released):
            result = self.command_in(HOST_A, "collaboration.native-hold.settle", {
                "sessionId": session, "intentId": old["nativeHold"]["intentId"], "applied": True,
            })["session"]
            self.assertEqual(result["nativeHold"], held_again["nativeHold"])
        overview = self.read_in(HOST_B, "collaboration.overview")
        self.assertEqual(overview["sessions"][0]["sessionKey"], second["sessionKey"])
        self.assertEqual(overview["sessions"][0]["hold"]["state"], "none")
        self.assertEqual(overview["remoteSessions"][0]["sessionKey"], first["sessionKey"])

    def test_same_native_session_id_can_bind_input_and_write_in_each_profile(self) -> None:
        delivered_a = self.core.execute(
            "deliver-bind-a",
            {"id": "web-panel", "kind": "human"},
            {"name": "collaboration.deliver", "input": self._delivery_payload("session-shared")},
            context=HOST_A,
        )["result"]
        delivered_b = self.core.execute(
            "deliver-bind-b",
            {"id": "web-panel", "kind": "human"},
            {"name": "collaboration.deliver", "input": self._delivery_payload("session-shared")},
            context=HOST_B,
        )["result"]
        # 投影给宿主的是原生 ID，内部键只用于隔离；两者对同名会话不能混用。
        self.assertEqual(delivered_a["delivery"]["sessionId"], "session-shared")
        self.assertEqual(delivered_b["delivery"]["sessionId"], "session-shared")
        self.assertNotEqual(delivered_a["delivery"]["sessionKey"], delivered_b["delivery"]["sessionKey"])

        bound_a = self.core.execute(
            "bind-shared-a",
            {"id": "web-panel", "kind": "human"},
            {
                "name": "collaboration.input.bind",
                "input": {
                    "sessionId": "session-shared",
                    "nativeMessageId": "msg-a",
                    "token": delivered_a["delivery"]["token"],
                },
            },
            context=HOST_A,
        )["result"]
        bound_b = self.core.execute(
            "bind-shared-b",
            {"id": "web-panel", "kind": "human"},
            {
                "name": "collaboration.input.bind",
                "input": {
                    "sessionId": "session-shared",
                    "nativeMessageId": "msg-b",
                    "token": delivered_b["delivery"]["token"],
                },
            },
            context=HOST_B,
        )["result"]
        self.assertEqual(bound_a["input"]["sessionId"], "session-shared")
        self.assertEqual(bound_b["input"]["sessionId"], "session-shared")
        self.assertNotEqual(bound_a["input"]["sessionKey"], bound_b["input"]["sessionKey"])

        begin_a = self.core.execute(
            "begin-shared-a",
            {"id": "web-panel", "kind": "human"},
            {
                "name": "collaboration.write.begin",
                "input": {
                    "requestId": "domain-shared-a",
                    "sessionId": "session-shared",
                    "inputId": bound_a["input"]["inputId"],
                    "objects": [{"kind": "security", "id": "000001.SZ"}],
                },
            },
            context=HOST_A,
        )["result"]
        begin_b = self.core.execute(
            "begin-shared-b",
            {"id": "web-panel", "kind": "human"},
            {
                "name": "collaboration.write.begin",
                "input": {
                    "requestId": "domain-shared-b",
                    "sessionId": "session-shared",
                    "inputId": bound_b["input"]["inputId"],
                    "objects": [{"kind": "security", "id": "000001.SZ"}],
                },
            },
            context=HOST_B,
        )["result"]
        self.assertEqual(begin_a["write"]["sessionId"], "session-shared")
        self.assertEqual(begin_b["write"]["sessionId"], "session-shared")
        self.assertNotEqual(begin_a["write"]["sessionKey"], begin_b["write"]["sessionKey"])

    def test_conflict_holds_and_releases_the_agent_profile_session(self) -> None:
        candidate = next(
            item
            for item in self.read_in(HOST_A, "candidate.queue", {"limit": 50})["items"]
            if item["securityId"] == "000001.SZ"
        )
        delivered_a = self.core.execute(
            "deliver-conflict-a",
            {"id": "web-panel", "kind": "human"},
            {"name": "collaboration.deliver", "input": self._delivery_payload("session-shared")},
            context=HOST_A,
        )["result"]
        # B 也建立同名会话：冲突挂起若按裁决者的 Profile 解析，就会挂错这一条。
        self.core.execute(
            "deliver-conflict-b",
            {"id": "web-panel", "kind": "human"},
            {"name": "collaboration.deliver", "input": self._delivery_payload("session-shared")},
            context=HOST_B,
        )
        bound_a = self.core.execute(
            "bind-conflict-a",
            {"id": "web-panel", "kind": "human"},
            {
                "name": "collaboration.input.bind",
                "input": {
                    "sessionId": "session-shared",
                    "nativeMessageId": "msg-a",
                    "token": delivered_a["delivery"]["token"],
                },
            },
            context=HOST_A,
        )["result"]
        self.core.execute(
            "begin-conflict-a",
            {"id": "web-panel", "kind": "human"},
            {
                "name": "collaboration.write.begin",
                "input": {
                    "requestId": "domain-conflict-a",
                    "sessionId": "session-shared",
                    "inputId": bound_a["input"]["inputId"],
                    "objects": [{"kind": "candidate", "id": candidate["candidateId"]}],
                },
            },
            context=HOST_A,
        )
        conflict = self.core.execute(
            "human-conflict-b",
            {"id": "web-panel", "kind": "human"},
            {
                "name": "candidate.act",
                "input": {
                    "action": "later",
                    "items": [
                        {
                            "candidateId": candidate["candidateId"],
                            "expectedRevision": candidate["revision"],
                        }
                    ],
                },
            },
            context=HOST_B,
        )
        self.assertEqual(conflict["status"], "conflict")
        conflict_id = conflict["conflict"]["conflictId"]

        # B 选择人工优先：应挂起 A 的会话；B 自己的同名会话不受影响。
        chosen = self.core.execute(
            "choose-human-b",
            {"id": "web-panel", "kind": "human"},
            {
                "name": "collaboration.conflict.choose",
                "input": {"conflictId": conflict_id, "choice": "human"},
            },
            context=HOST_B,
        )["result"]
        self.assertEqual(chosen["sessions"][0]["sessionKey"], delivered_a["delivery"]["sessionKey"])
        a_session = self.core.read(
            "collaboration.session", {"sessionId": "session-shared"}, context=HOST_A
        )["session"]
        b_session = self.core.read(
            "collaboration.session", {"sessionId": "session-shared"}, context=HOST_B
        )["session"]
        self.assertEqual(a_session["hold"]["state"], "held")
        self.assertEqual(b_session["hold"]["state"], "none")

        # B 改判 Agent 优先：解除的是冲突里保存的 A 会话，并让所属端结束原生占位。
        released = self.core.execute(
            "choose-agent-b",
            {"id": "web-panel", "kind": "human"},
            {
                "name": "collaboration.conflict.choose",
                "input": {"conflictId": conflict_id, "choice": "agent"},
            },
            context=HOST_B,
        )["result"]
        self.assertEqual(released["sessions"][0]["sessionKey"], delivered_a["delivery"]["sessionKey"])
        a_after = self.core.read(
            "collaboration.session", {"sessionId": "session-shared"}, context=HOST_A
        )["session"]
        self.assertEqual(a_after["hold"]["state"], "released")
        self.assertEqual(a_after["nativeHold"]["state"], "release-pending")
        b_after = self.core.read(
            "collaboration.session", {"sessionId": "session-shared"}, context=HOST_B
        )["session"]
        self.assertEqual(b_after["hold"]["state"], "none")


class ConnectionIdentityTest(_CrossHostBase):
    def setUp(self) -> None:
        super().setUp()
        self.monotonic_seconds = 0.0
        self.core.collaboration._monotonic = lambda: self.monotonic_seconds

    def test_resume_within_grace_and_settle_after_expiry(self) -> None:
        service = self.core.collaboration
        client = {"profileKey": "profile-a", "label": "Web A"}
        opened = service.open_connection(client)
        self.assertFalse(opened["resumed"])
        service.close_connection(opened["connectionId"])
        self.clock.advance(seconds=3_600)
        resumed = service.open_connection(
            {**client, "resume": {"connectionId": opened["connectionId"], "token": opened["token"]}}
        )
        self.assertTrue(resumed["resumed"])
        self.assertEqual(resumed["connectionId"], opened["connectionId"])

        service.close_connection(opened["connectionId"])
        self.monotonic_seconds += 30
        fresh = service.open_connection(
            {**client, "resume": {"connectionId": opened["connectionId"], "token": opened["token"]}}
        )
        self.assertFalse(fresh["resumed"])
        self.assertNotEqual(fresh["connectionId"], opened["connectionId"])

    def test_same_profile_cannot_open_a_second_collaboration_identity(self) -> None:
        service = self.core.collaboration
        client = {"profileKey": "profile-a", "label": "Web A"}
        opened = service.open_connection(client)

        # 活跃连接存在时不得取得第二个身份。
        with self.assertRaises(Exception) as active:
            service.open_connection(client)
        self.assertEqual(getattr(active.exception, "code", ""), "connection-in-use")

        # 同一身份带凭据接回：不新增身份，服务层会关闭旧 socket。
        resumed = service.open_connection(
            {**client, "resume": {"connectionId": opened["connectionId"], "token": opened["token"]}}
        )
        self.assertTrue(resumed["resumed"])
        self.assertTrue(resumed.get("superseded"))
        self.assertEqual(resumed["connectionId"], opened["connectionId"])

        # 断线宽限期内仍不得取得新身份。
        service.close_connection(opened["connectionId"])
        with self.assertRaises(Exception) as grace:
            service.open_connection(client)
        self.assertEqual(getattr(grace.exception, "code", ""), "connection-in-use")

        # 宽限期结束：按真实回执结算旧连接后，新连接可以接续同一 Profile。
        self.monotonic_seconds += 30
        fresh = service.open_connection(client)
        self.assertFalse(fresh["resumed"])
        self.assertNotEqual(fresh["connectionId"], opened["connectionId"])

    def test_settlement_uses_receipts_and_other_profile_keeps_working(self) -> None:
        from dailyscreen_plugin.collaboration import store as collab_store

        service = self.core.collaboration
        opened = service.open_connection({"profileKey": "profile-a", "label": "Web A"})
        other = service.open_connection({"profileKey": "profile-b", "label": "Desktop B"})
        ctx_a = {**HOST_A, "connectionId": opened["connectionId"]}
        ctx_b = {**HOST_B, "connectionId": other["connectionId"]}

        delivered = self.core.execute(
            "deliver-settle-a",
            {"id": "web-panel", "kind": "human"},
            {"name": "collaboration.deliver", "input": self._delivery_payload("session-settle")},
            context=ctx_a,
        )["result"]
        bound = self.core.execute(
            "bind-settle-a",
            {"id": "web-panel", "kind": "human"},
            {
                "name": "collaboration.input.bind",
                "input": {
                    "sessionId": "session-settle",
                    "nativeMessageId": "msg-settle",
                    "token": delivered["delivery"]["token"],
                },
            },
            context=ctx_a,
        )["result"]
        for domain_request in ("domain-settle-committed", "domain-settle-failed"):
            self.core.execute(
                f"begin-{domain_request}",
                {"id": "web-panel", "kind": "human"},
                {
                    "name": "collaboration.write.begin",
                    "input": {
                        "requestId": domain_request,
                        "sessionId": "session-settle",
                        "inputId": bound["input"]["inputId"],
                        "objects": [{"kind": "security", "id": "000001.SZ"}],
                    },
                },
                context=ctx_a,
            )
        # 第一条写入留下真实回执，第二条没有：结算必须按回执区分。
        self.core.execute(
            "domain-settle-committed",
            {"id": "web-panel", "kind": "human"},
            {"name": "candidate.filter", "input": {"sort": {"column": "name", "direction": "asc"}}},
            context=ctx_a,
        )

        service.close_connection(opened["connectionId"])
        self.monotonic_seconds += 30
        # 另一端在结算期间仍可完成业务写入。
        self.core.execute(
            "other-during-settle",
            {"id": "web-panel", "kind": "human"},
            {"name": "candidate.filter", "input": {"sort": {"column": "code", "direction": "desc"}}},
            context=ctx_b,
        )
        service.settle_expired()
        with self.core.storage.transaction(read_only=True) as conn:
            committed = collab_store.write_row(conn, "domain-settle-committed")
            failed = collab_store.write_row(conn, "domain-settle-failed")
        self.assertIsNotNone(committed)
        self.assertIsNotNone(failed)
        self.assertEqual(committed["state"], "committed")
        self.assertEqual(failed["state"], "failed")
        self.assertEqual(committed["connectionId"], opened["connectionId"])
        # 旧连接结算后，新连接可以接续同一 Profile，其它 Profile 不受影响。
        fresh = service.open_connection({"profileKey": "profile-a", "label": "Web A"})
        self.assertNotEqual(fresh["connectionId"], opened["connectionId"])


if __name__ == "__main__":
    unittest.main()

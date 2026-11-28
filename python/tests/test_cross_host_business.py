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


class PerHostViewTest(_CrossHostBase):
    def test_legacy_view_is_initial_position_for_both_hosts(self) -> None:
        legacy = self.command_in(
            None,
            "candidate.filter",
            {"filters": {"scopes": ["unprocessed"]}, "sort": {"column": "name", "direction": "desc"}},
        )
        self.assertEqual(legacy["sort"]["column"], "name")

        first_a = self.read_in(HOST_A, "candidate.queue", {})
        first_b = self.read_in(HOST_B, "candidate.queue", {})
        self.assertEqual(first_a["sort"]["column"], "name")
        self.assertEqual(first_b["sort"]["column"], "name")

    def test_filters_and_positions_are_independent(self) -> None:
        view_a = self.command_in(
            HOST_A,
            "candidate.filter",
            {"filters": {"scopes": ["unprocessed"]}, "sort": {"column": "code", "direction": "desc"}},
        )
        view_b = self.command_in(
            HOST_B,
            "candidate.filter",
            {"filters": {"scopes": ["unprocessed"]}, "sort": {"column": "name", "direction": "asc"}},
        )
        first_id = view_a["current"]["candidateId"]
        self.command_in(HOST_A, "candidate.view", {"candidateId": first_id})

        read_a = self.read_in(HOST_A, "candidate.queue", {})
        read_b = self.read_in(HOST_B, "candidate.queue", {})
        self.assertEqual(read_a["sort"]["column"], "code")
        self.assertEqual(read_b["sort"]["column"], "name")
        self.assertEqual(read_a["cursor"], 0)
        self.assertEqual(read_b["cursor"], 0)
        self.assertNotEqual(read_a["current"]["candidateId"], read_b["current"]["candidateId"])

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
            "filters": {"scopes": ["unprocessed"]},
            "sort": {"column": "name", "direction": "desc"},
        })
        self.command_in(HOST_B, "candidate.filter", {
            "filters": {"scopes": ["unprocessed"]},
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
        claimed = self.core.execute(
            "claim-1",
            {"id": "web-panel", "kind": "human"},
            {
                "name": "collaboration.session.claim",
                "input": {"sessionId": "session-legacy", "evidence": {"nativeVisible": True}},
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
                    "input": {"sessionId": "session-legacy", "evidence": {"nativeVisible": True}},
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
                "input": {"sessionId": "session-owner", "applied": True},
            },
            context=HOST_A,
        )["result"]
        self.assertEqual(settled["session"]["nativeHold"]["state"], "applied")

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


class ConnectionIdentityTest(CollaborationTestBase):
    def test_resume_within_grace_and_settle_after_expiry(self) -> None:
        service = self.core.collaboration
        client = {"profileKey": "profile-a", "label": "Web A"}
        opened = service.open_connection(client)
        self.assertFalse(opened["resumed"])
        service.close_connection(opened["connectionId"])
        resumed = service.open_connection(
            {**client, "resume": {"connectionId": opened["connectionId"], "token": opened["token"]}}
        )
        self.assertTrue(resumed["resumed"])
        self.assertEqual(resumed["connectionId"], opened["connectionId"])

        service.close_connection(opened["connectionId"])
        self.clock.advance(seconds=30)
        fresh = service.open_connection(
            {**client, "resume": {"connectionId": opened["connectionId"], "token": opened["token"]}}
        )
        self.assertFalse(fresh["resumed"])
        self.assertNotEqual(fresh["connectionId"], opened["connectionId"])


if __name__ == "__main__":
    unittest.main()

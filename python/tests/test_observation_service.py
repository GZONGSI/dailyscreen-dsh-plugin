"""观察组、成员关系、证券查找与个股笔记的行为测试。

状态都由正式导入与命令入口生成；精确边界使用 4 只证券的固定名单，最后一条用
Lite 留存 CSV 与随包完整证券库走一遍真实数据。规则来源是 Lite
``observations/service.py``、``notes/service.py`` 与工单 02_4。
"""

from __future__ import annotations

import sys
import tempfile
import unittest
import uuid
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dailyscreen_plugin.core import Core, CoreError  # noqa: E402
from dailyscreen_plugin.securities import SecurityCatalog  # noqa: E402
from dailyscreen_plugin.protocol import MAX_FRAME_BYTES  # noqa: E402
from dailyscreen_plugin.transport import encode_frame  # noqa: E402
from dailyscreen_plugin.market import store as market_store  # noqa: E402
from dailyscreen_plugin.market.models import Bar, Factor  # noqa: E402
from test_classification_service import (  # noqa: E402
    CATALOG,
    ClassificationTestBase,
    beijing,
    stage,
)


class ObservationTestBase(ClassificationTestBase):
    def groups(self) -> list[dict]:
        return self.core.read("observation.groups")["groups"]

    def observation_view(self) -> dict:
        return self.core.read("observation.view")

    def group_revisions(self, *group_ids: str) -> list[dict]:
        wanted = set(group_ids)
        return [
            {"groupId": row["groupId"], "revision": row["revision"]}
            for row in self.groups()
            if row["groupId"] in wanted
        ]

    def create_group(self, name: str) -> dict:
        return self.command("observation.group.create", {"name": name})["group"]

    def rename_group(self, group_id: str, name: str, expected: int) -> dict:
        return self.command(
            "observation.group.rename",
            {"groupId": group_id, "name": name, "expectedRevision": expected},
        )

    def delete_group(self, group_id: str, expected: int) -> dict:
        return self.command(
            "observation.group.delete",
            {"groupId": group_id, "expectedRevision": expected},
        )

    def observe(self, candidate_id: str, group_ids: list[str], *, revision: int, groups: list[dict] | None = None) -> dict:
        return self.command(
            "observation.observe",
            {
                "candidateId": candidate_id,
                "groupIds": group_ids,
                "expectedRevision": revision,
                "expectedGroups": self.group_revisions(*group_ids) if groups is None else groups,
            },
        )

    def skip(self, candidate_id: str, revision: int) -> dict:
        return self.command(
            "observation.skip",
            {"candidateId": candidate_id, "expectedRevision": revision},
        )

    def leave(self, candidate_id: str, group_ids: list[str], *, revision: int, groups: list[dict] | None = None) -> dict:
        detail = self.detail(candidate_id)
        union = set(group_ids) | set(detail["groupIds"])
        return self.command(
            "observation.leave",
            {
                "candidateId": candidate_id,
                "groupIds": group_ids,
                "expectedRevision": revision,
                "expectedGroups": self.group_revisions(*union) if groups is None else groups,
            },
        )

    def save_membership(self, security_id: str, group_ids: list[str], *, groups: list[dict] | None = None) -> dict:
        detail = self.detail(security_id)
        union = set(group_ids) | set(detail["groupIds"])
        return self.command(
            "observation.membership.save",
            {
                "securityId": security_id,
                "groupIds": group_ids,
                "expectedGroups": self.group_revisions(*union) if groups is None else groups,
            },
        )

    def update_view(self, changes: dict, revision: int | None = None) -> dict:
        current = self.observation_view()
        payload = dict(changes)
        if revision is None:
            revision = current["navigationRevision"]
        payload["expectedRevision"] = revision
        return self.command("observation.update", payload)

    def focus(self, security_id: str) -> dict:
        return self.command("observation.focus", {"securityId": security_id})

    def search(self, query: str, limit: int | None = None) -> dict:
        payload = {"query": query}
        if limit is not None:
            payload["limit"] = limit
        return self.core.read("security.search", payload)

    def note(self, security_id: str, body: str, request_id: str | None = None) -> dict:
        return self.command("note.create", {"securityId": security_id, "body": body}, request_id)

    def edit_note(self, note_id: str, body: str, expected: int, request_id: str | None = None) -> dict:
        return self.command(
            "note.update",
            {"noteId": note_id, "body": body, "expectedRevision": expected},
            request_id,
        )

    def delete_note(self, note_id: str, expected: int, request_id: str | None = None) -> dict:
        return self.command(
            "note.delete",
            {"noteId": note_id, "expectedRevision": expected},
            request_id,
        )


class GroupManagementTest(ObservationTestBase):
    def test_default_group_is_seeded_once_and_groups_can_be_managed(self) -> None:
        groups = self.groups()
        self.assertEqual([row["name"] for row in groups], ["默认观察组"])
        self.assertTrue(groups[0]["isDefault"])
        self.assertEqual(groups[0]["revision"], 0)

        focus = self.create_group("  重点   跟踪 ")
        self.assertEqual(focus["name"], "重点 跟踪")
        self.assertEqual(focus["memberCount"], 0)
        self.assertEqual(focus["revision"], 0)

        with self.assertRaises(CoreError) as duplicate:
            self.create_group("重点 跟踪")
        self.assertEqual(duplicate.exception.code, "invalid-input")

        renamed = self.rename_group(focus["groupId"], "核心", 0)
        self.assertEqual(renamed["group"]["name"], "核心")
        self.assertEqual(renamed["group"]["revision"], 1)
        with self.assertRaises(CoreError) as stale:
            self.rename_group(focus["groupId"], "过期改名", 0)
        self.assertEqual(stale.exception.code, "state-conflict")

        deleted = self.delete_group(focus["groupId"], 1)
        self.assertEqual(deleted["deleted"], focus["groupId"])
        self.assertEqual([row["name"] for row in self.groups()], ["默认观察组"])

        default = self.groups()[0]
        self.delete_group(default["groupId"], default["revision"])
        self.restart()
        self.assertEqual(self.groups(), [])


class ObservationStateTest(ObservationTestBase):
    def test_observe_keep_skip_leave_and_state_gates(self) -> None:
        self.import_codes("imp-1", ["000001", "600000"])
        a = self.create_group("A")
        b = self.create_group("B")

        observed = self.observe("000001.SZ", [a["groupId"]], revision=0)
        self.assertEqual(observed["state"], "observed")
        self.assertEqual(observed["revision"], 1)
        self.assertEqual(observed["groupIds"], [a["groupId"]])
        detail = self.detail("000001.SZ")
        self.assertEqual(detail["state"], "observed")
        self.assertEqual(detail["history"][0]["action"], "observed")
        self.assertEqual(detail["groups"][0]["revision"], 1)

        blocked = self.act("dismiss", self.item("000001.SZ", 1))
        self.assertEqual(blocked["results"][0]["error"]["code"], "state-conflict")
        self.assertEqual(self.detail("000001.SZ")["state"], "observed")

        # 跳过只适用于「再次进入待归类、但仍在观察组」的候选；已观察的已处理项要先重新归类。
        with self.assertRaises(CoreError) as processed_skip:
            self.skip("000001.SZ", 1)
        self.assertEqual(processed_skip.exception.code, "state-conflict")

        reclassified = self.command(
            "candidate.act",
            {"action": "reclassify", "items": [{"candidateId": "000001.SZ", "expectedRevision": 1}]},
        )
        self.assertEqual(reclassified["results"][0]["state"], "pending")
        skipped = self.skip("000001.SZ", 2)
        self.assertEqual(skipped["state"], "skipped")
        self.assertEqual(skipped["revision"], 3)
        self.assertEqual(skipped["groupIds"], [a["groupId"]])

        with self.assertRaises(CoreError) as again:
            self.observe("000001.SZ", [a["groupId"]], revision=3)
        self.assertEqual(again.exception.code, "state-conflict")

        reclassified = self.command(
            "candidate.act",
            {"action": "reclassify", "items": [{"candidateId": "000001.SZ", "expectedRevision": 3}]},
        )
        self.assertEqual(reclassified["results"][0]["state"], "pending")
        observed = self.observe("000001.SZ", [a["groupId"], b["groupId"]], revision=4)
        self.assertEqual(observed["state"], "observed")
        self.assertEqual(set(observed["groupIds"]), {a["groupId"], b["groupId"]})
        self.assertEqual(self.detail("000001.SZ")["groups"][0]["revision"], 1)  # A 未新增关系

        left = self.leave("000001.SZ", [a["groupId"]], revision=5)
        self.assertEqual(left["state"], "skipped")
        self.assertEqual(left["groupIds"], [b["groupId"]])
        self.assertEqual(left["revision"], 6)

        reclassified = self.command(
            "candidate.act",
            {"action": "reclassify", "items": [{"candidateId": "000001.SZ", "expectedRevision": 6}]},
        )
        self.assertEqual(reclassified["results"][0]["state"], "pending")
        left = self.leave("000001.SZ", [b["groupId"]], revision=7)
        self.assertEqual(left["state"], "dismissed")
        self.assertEqual(left["groupIds"], [])
        self.assertEqual(left["revision"], 8)

        with self.assertRaises(CoreError) as not_observed:
            self.skip("600000.SH", 0)
        self.assertEqual(not_observed.exception.code, "state-conflict")

        with self.assertRaises(CoreError) as pending_membership:
            self.save_membership("600000.SH", [a["groupId"]])
        self.assertEqual(pending_membership.exception.code, "invalid-input")

        # 暂不关注后仍可能另行调整观察关系。移出时保留已经保存的处理状态。
        third = self.create_group("C")
        self.save_membership("000001.SZ", [third["groupId"]])
        self.assertEqual(self.detail("000001.SZ")["state"], "dismissed")
        left = self.leave("000001.SZ", [third["groupId"]], revision=8)
        self.assertEqual(left["state"], "dismissed")
        self.assertEqual(left["groupIds"], [])

    def test_candidate_skip_uses_live_membership_for_each_stock(self) -> None:
        self.import_codes("skip-import", ["000001", "600000"])
        group_ids = [self.create_group(name)["groupId"] for name in ["A", "B"]]
        self.observe("000001.SZ", group_ids, revision=0)
        self.act("reclassify", self.item("000001.SZ", 1))
        groups_before = self.detail("000001.SZ")["groups"]
        items = [self.item("000001.SZ", 2), self.item("600000.SH", 0)]

        skipped = self.act("skip", *items, request_id="skip-both")
        self.assertEqual(skipped["succeeded"], 2)
        self.assertEqual([entry["state"] for entry in skipped["results"]], ["observed", "dismissed"])
        self.assertEqual(self.detail("000001.SZ")["groups"], groups_before)
        self.assertEqual(self.detail("000001.SZ")["history"][0]["action"], "observed")
        self.assertEqual(self.detail("600000.SH")["history"][0]["action"], "dismissed")
        self.assertEqual(self.act("skip", *items, request_id="skip-both"), skipped)
        blocked = self.act("skip", self.item("000001.SZ", 3))
        self.assertEqual(blocked["results"][0]["error"]["code"], "state-conflict")

    def test_reimport_reopens_candidate_but_keeps_groups(self) -> None:
        self.import_codes("imp-day-1", ["000001"])
        group = self.create_group("长期")
        self.observe("000001.SZ", [group["groupId"]], revision=0)

        self.clock.advance(days=1)
        self.import_codes("imp-day-2", ["000001"])
        detail = self.detail("000001.SZ")
        self.assertEqual(detail["state"], "pending")
        self.assertEqual(detail["groupIds"], [group["groupId"]])
        self.assertEqual(detail["history"][0]["action"], "reopened")

        observed = self.observe(
            "000001.SZ", [group["groupId"]], revision=detail["revision"]
        )
        self.assertEqual(observed["state"], "observed")
        self.assertEqual(observed["groupIds"], [group["groupId"]])
        self.assertEqual(
            next(row for row in self.groups() if row["groupId"] == group["groupId"])["revision"],
            1,
        )

    def test_membership_save_preserves_state_and_checks_group_versions(self) -> None:
        self.import_codes("imp-m", ["000001"])
        a = self.create_group("A")
        b = self.create_group("B")
        self.observe("000001.SZ", [a["groupId"]], revision=0)

        saved = self.save_membership("000001.SZ", [a["groupId"], b["groupId"]])
        self.assertEqual(set(saved["groupIds"]), {a["groupId"], b["groupId"]})
        detail = self.detail("000001.SZ")
        self.assertEqual(detail["state"], "observed")
        self.assertEqual(detail["revision"], 1)  # 只改关系，不推进候选版本
        self.assertEqual(set(self.observation_view()["stocks"][0]["groupIds"]), {a["groupId"], b["groupId"]})

        stale = self.group_revisions(a["groupId"], b["groupId"])
        stale[1]["revision"] = 0
        with self.assertRaises(CoreError) as conflict:
            self.save_membership("000001.SZ", [a["groupId"]], groups=stale)
        self.assertEqual(conflict.exception.code, "state-conflict")
        self.assertIn("观察组", str(conflict.exception))
        self.assertEqual(set(self.detail("000001.SZ")["groupIds"]), {a["groupId"], b["groupId"]})

        empty = self.save_membership("000001.SZ", [])
        self.assertEqual(empty["groupIds"], [])
        self.assertEqual(self.detail("000001.SZ")["state"], "observed")

        cleaned = self.command("candidate.filter", {"filters": {"observation": "member"}})
        self.assertEqual([row["code"] for row in cleaned["items"]], [])
        cleaned = self.command("candidate.filter", {"filters": {"observation": "nonmember"}})
        self.assertEqual([row["code"] for row in cleaned["items"]], ["000001"])

    def test_group_delete_keeps_other_relations_sources_history_and_notes(self) -> None:
        self.import_codes("imp-d", ["000001"])
        a = self.create_group("A")
        b = self.create_group("B")
        self.observe("000001.SZ", [a["groupId"], b["groupId"]], revision=0)
        self.note("000001.SZ", "长期跟踪")
        self.command(
            "candidate.act",
            {"action": "reclassify", "items": [{"candidateId": "000001.SZ", "expectedRevision": 1}]},
        )
        self.skip("000001.SZ", 2)
        before = self.detail("000001.SZ")

        self.delete_group(a["groupId"], 1)
        after = self.detail("000001.SZ")
        self.assertEqual(after["groupIds"], [b["groupId"]])
        self.assertEqual(after["state"], "skipped")
        self.assertEqual(after["revision"], before["revision"])
        self.assertEqual(after["sourceCount"], before["sourceCount"])
        self.assertEqual(after["history"], before["history"])
        self.assertEqual(after["notes"][0]["body"], "长期跟踪")


class ObservationPerformanceTest(ObservationTestBase):
    clock_start = "2026-11-15T09:00:00+08:00"

    def test_performance_uses_calendar_and_sorts_entire_group_before_paging(self) -> None:
        friday, monday, tuesday = (date(2026, 11, day) for day in (13, 16, 17))
        self.import_codes("sunday-picks", ["600000", "000001", "600519"])
        self.clock.advance(days=1)
        self.import_codes("monday-picks", ["300750"])
        self.clock.advance(days=1, hours=9)
        group = self.create_group("表现排序")
        series = {
            "600000.SH": [(friday, 1.56), (monday, 1.67), (tuesday, 3.48)],
            "000001.SZ": [(friday, 10.0), (monday, 9.20), (tuesday, 9.0)],
            "300750.SZ": [(friday, 20.0), (tuesday, 21.0)],
            "600519.SH": [(friday, 30.0), (monday, 31.0)],
        }
        for security in series:
            self.observe(security, [group["groupId"]], revision=0)
        with self.core.storage.transaction() as conn:
            market_store.replace_calendar_month(conn, "2026-11", (friday, monday, tuesday),
                                                source="fixture", updated_at="2026-11-17")
            for security, points in series.items():
                market_store.publish(
                    conn, security_id=security, source="fixture", fetched_at="2026-11-17", target=tuesday,
                    bars=[Bar(security, day, close, close, close, close, 1.0, None)
                          for day, close in points],
                    factors=[Factor(friday, 1.0), Factor(tuesday, 2.0)]
                    if security == "600000.SH" else [Factor(friday, 1.0)],
                )
        self.update_view({"groupId": group["groupId"], "sort": "performance_desc"})
        first = self.core.read("observation.view", {"limit": 1})["stocks"][0]
        self.assertEqual(first["securityId"], "600000.SH")
        self.assertEqual(first["close"], 3.48)
        self.assertEqual(first["performance"]["firstSelectedOn"], "2026-11-15")
        self.assertEqual(first["performance"]["startDate"], "2026-11-13")
        self.assertEqual(first["performance"]["startClose"], 3.12)
        self.assertAlmostEqual(first["performance"]["changePct"], 11.5384615)
        quote_keys = ("close", "changePct", "quoteTradeDate")
        detail = self.core.read("security.detail", {"securityId": "600000.SH"})
        self.assertEqual(detail["closingQuote"], {key: first[key] for key in quote_keys})
        self.assertAlmostEqual(detail["closingQuote"]["changePct"], (3.48 / 3.34 - 1) * 100)
        anchored = self.core.read("observation.view", {"limit": 1, "around": "000001.SZ"})
        self.assertEqual(anchored["offset"], 1)
        self.assertEqual(anchored["stocks"][0]["securityId"], "000001.SZ")
        self.assertIsNone(anchored["state"]["currentSecurityId"])

        self.update_view({"sort": "performance"})
        self.assertEqual([row["securityId"] for row in self.observation_view()["stocks"]],
                         ["000001.SZ", "600000.SH", "300750.SZ", "600519.SH"])
        missing = self.core.read("observation.view", {"limit": 1, "offset": 2})["stocks"][0]
        self.assertEqual(missing["performance"]["startDate"], "2026-11-16")
        self.assertIsNone(missing["performance"]["startClose"])
        self.assertIsNone(missing["performance"]["changePct"])
        self.assertIsNone(missing["changePct"])
        other = self.core.read("security.detail", {"securityId": "300750.SZ"})
        self.assertEqual(other["closingQuote"], {key: missing[key] for key in quote_keys})
        stale = self.core.read("observation.view", {"limit": 1, "offset": 3})["stocks"][0]
        self.assertEqual(stale["close"], 31.0)
        self.assertEqual(stale["performance"]["endDate"], "2026-11-17")
        self.assertIsNone(stale["performance"]["endClose"])


class ObservationViewTest(ObservationTestBase):
    def test_scoped_view_and_search_use_requested_securities_before_limit(self) -> None:
        self.import_codes("scoped-observation", ["000001", "600000", "600519"])
        a = self.create_group("人工查看组")
        b = self.create_group("实际委派组")
        for candidate_id, group in (
            ("600000.SH", a), ("600519.SH", b), ("000001.SZ", a),
        ):
            self.observe(candidate_id, [group["groupId"]], revision=0)
        self.update_view({"groupId": a["groupId"], "currentSecurityId": "600000.SH"})

        scope = {"securityIds": ["600519.SH"], "limit": 1}
        result = self.core.read("observation.view", scope)
        self.assertEqual([row["securityId"] for row in result["stocks"]], ["600519.SH"])
        self.assertNotIn("state", result)
        self.assertEqual(result["total"], 1)
        self.assertEqual(self.observation_view()["state"]["currentSecurityId"], "600000.SH")
        search = self.core.read("security.search", {**scope, "query": "600"})
        self.assertEqual([row["securityId"] for row in search["items"]], ["600519.SH"])
        self.assertEqual(search["total"], 1)

    def test_view_sort_current_focus_and_restart(self) -> None:
        self.import_codes("imp-v", ["000001", "600000", "300750"])
        a = self.create_group("A")
        b = self.create_group("B")
        for candidate_id, group in (
            ("000001.SZ", a),
            ("600000.SH", a),
            ("300750.SZ", b),
        ):
            self.observe(candidate_id, [group["groupId"]], revision=self.detail(candidate_id)["revision"])

        view = self.observation_view()
        self.assertIsNone(view["state"]["groupId"])
        self.assertEqual(view["state"]["sort"], "joined")
        self.assertEqual(len(view["stocks"]), 3)
        first = view["stocks"][0]
        self.assertEqual(first["securityId"], "300750.SZ")  # 最近加入
        self.assertEqual(first["groupIds"], [b["groupId"]])

        updated = self.update_view({"groupId": a["groupId"], "sort": "name", "currentSecurityId": "600000.SH"})
        self.assertEqual(updated["state"]["groupId"], a["groupId"])
        self.assertEqual(updated["state"]["sort"], "name")
        self.assertEqual(updated["state"]["currentSecurityId"], "600000.SH")
        self.assertNotIn("stocks", updated)
        first_page = self.core.read("observation.view", {"limit": 1, "offset": 0})
        second_page = self.core.read("observation.view", {"limit": 1, "offset": 1})
        self.assertEqual(first_page["filteredTotal"], 2)
        self.assertEqual([row["securityId"] for row in first_page["stocks"] + second_page["stocks"]],
                         ["000001.SZ", "600000.SH"])
        revision = updated["navigationRevision"]

        with self.assertRaises(CoreError) as stale:
            self.update_view({"sort": "code"}, revision - 1)
        self.assertEqual(stale.exception.code, "state-conflict")

        focused = self.focus("300750.SZ")
        self.assertEqual(focused["state"]["currentSecurityId"], "300750.SZ")
        self.assertEqual(focused["state"]["groupId"], a["groupId"])
        self.assertEqual(focused["state"]["sort"], "name")
        self.restart()
        view = self.observation_view()
        self.assertEqual(view["state"], focused["state"])
        self.assertFalse(view["inFilter"])
        self.assertEqual([row["securityId"] for row in view["stocks"]], ["000001.SZ", "600000.SH"])
        focused = self.focus("000001.SZ")
        self.assertEqual(focused["state"]["groupId"], a["groupId"])

        self.update_view({"groupId": a["groupId"]})
        self.focus("000001.SZ")
        self.assertEqual(self.observation_view()["state"]["groupId"], a["groupId"])

        self.delete_group(a["groupId"], 2)
        view = self.observation_view()
        self.assertIsNone(view["state"]["groupId"])
        self.assertEqual([row["securityId"] for row in view["stocks"]], ["300750.SZ"])
        self.assertIsNone(view["state"]["currentSecurityId"])

        self.update_view({"sort": "code"})
        self.restart()
        restored = self.observation_view()
        self.assertEqual(restored["state"]["sort"], "code")
        self.assertEqual(restored["state"]["groupId"], None)

    def test_reads_do_not_change_saved_position(self) -> None:
        self.import_codes("imp-r", ["000001"])
        group = self.create_group("A")
        self.observe("000001.SZ", [group["groupId"]], revision=0)
        self.update_view({"groupId": group["groupId"], "currentSecurityId": "000001.SZ"})
        before = self.observation_view()
        for _ in range(3):
            self.observation_view()
        self.assertEqual(
            (before["state"], before["navigationRevision"]),
            (self.observation_view()["state"], self.observation_view()["navigationRevision"]),
        )

    def test_search_finds_imported_stocks_only(self) -> None:
        self.import_codes("imp-s", ["000001", "600000", "300750"])
        group = self.create_group("A")
        self.observe("000001.SZ", [group["groupId"]], revision=0)

        by_code = self.search("000001")
        self.assertEqual([row["code"] for row in by_code["items"]], ["000001"])
        self.assertTrue(by_code["items"][0]["observed"])
        self.assertEqual(by_code["items"][0]["state"], "observed")

        by_name = self.search("平安")
        self.assertEqual([row["code"] for row in by_name["items"]], ["000001"])

        limited = self.search("0", limit=2)
        self.assertEqual(len(limited["items"]), 2)
        self.assertGreaterEqual(limited["total"], 3)

        self.assertEqual(self.search("999999")["items"], [])
        with self.assertRaises(CoreError):
            self.core.read("security.search", {"query": ""})


class NoteTest(ObservationTestBase):
    def test_notes_are_shared_and_crud_is_versioned(self) -> None:
        self.import_codes("imp-n", ["000001"])
        first = self.note("000001.SZ", "  第一条\n第二行  ")
        self.assertEqual(first["note"]["body"], "第一条\n第二行")
        self.assertEqual(first["note"]["revision"], 1)
        self.clock.advance(seconds=1)
        second = self.note("000001.SZ", "第二条")
        detail = self.detail("000001.SZ")
        self.assertEqual([row["body"] for row in detail["notes"]], ["第二条", "第一条\n第二行"])

        self.clock.advance(seconds=1)
        edited = self.edit_note(first["note"]["noteId"], "改过的第一条", 1)
        self.assertEqual(edited["note"]["revision"], 2)
        self.assertEqual(self.detail("000001.SZ")["notes"][0]["body"], "改过的第一条")

        with self.assertRaises(CoreError) as stale:
            self.edit_note(first["note"]["noteId"], "覆盖别人", 1)
        self.assertEqual(stale.exception.code, "state-conflict")
        self.assertEqual(
            next(row for row in self.detail("000001.SZ")["notes"] if row["noteId"] == first["note"]["noteId"])["body"],
            "改过的第一条",
        )

        with self.assertRaises(CoreError) as stale_delete:
            self.delete_note(first["note"]["noteId"], 1)
        self.assertEqual(stale_delete.exception.code, "state-conflict")
        self.delete_note(first["note"]["noteId"], 2)
        self.assertEqual([row["body"] for row in self.detail("000001.SZ")["notes"]], ["第二条"])

        with self.assertRaises(CoreError):
            self.note("000001.SZ", "   ")
        with self.assertRaises(CoreError) as unknown:
            self.note("600000.SH", "未导入")
        self.assertEqual(unknown.exception.code, "not-found")

    def test_note_receipts_replay_and_notes_survive_restart(self) -> None:
        self.import_codes("imp-nr", ["000001"])
        created = self.note("000001.SZ", "重启后还在", "note-create-1")
        replay = self.execute("note.create", {"securityId": "000001.SZ", "body": "重启后还在"}, "note-create-1")
        self.assertEqual(replay["status"], "replayed")
        self.assertEqual(replay["result"], created)
        self.assertEqual(len(self.detail("000001.SZ")["notes"]), 1)

        edited = self.edit_note(created["note"]["noteId"], "重启后还在（改）", 1, "note-update-1")
        replay = self.execute(
            "note.update",
            {"noteId": created["note"]["noteId"], "body": "重启后还在（改）", "expectedRevision": 1},
            "note-update-1",
        )
        self.assertEqual(replay["status"], "replayed")
        self.assertEqual(replay["result"], edited)
        self.assertEqual(self.detail("000001.SZ")["notes"][0]["revision"], 2)

        self.restart()
        detail = self.detail("000001.SZ")
        self.assertEqual(detail["notes"][0]["body"], "重启后还在（改）")
        self.assertEqual(detail["state"], "pending")

    def test_note_write_does_not_change_candidate_state_or_observation_position(self) -> None:
        self.import_codes("imp-ns", ["000001"])
        group = self.create_group("A")
        self.observe("000001.SZ", [group["groupId"]], revision=0)
        self.update_view({"currentSecurityId": "000001.SZ"})
        before_detail = self.detail("000001.SZ")
        before_view = self.observation_view()
        self.note("000001.SZ", "不影响处理状态")
        after_detail = self.detail("000001.SZ")
        after_view = self.observation_view()
        self.assertEqual(after_detail["state"], before_detail["state"])
        self.assertEqual(after_detail["revision"], before_detail["revision"])
        self.assertEqual(after_view["state"], before_view["state"])
        self.assertEqual(after_view["navigationRevision"], before_view["navigationRevision"])

    def test_note_pagination_reads_older_records(self) -> None:
        self.import_codes("imp-np", ["000001"])
        for index in range(22):
            self.clock.advance(seconds=1)
            self.note("000001.SZ", f"笔记 {index:02d}")
        detail = self.detail("000001.SZ")
        self.assertEqual(detail["noteTotal"], 22)
        self.assertEqual(len(detail["notes"]), 20)
        self.assertTrue(detail["moreNotes"])
        self.assertEqual(detail["notes"][0]["body"], "笔记 21")

        first = self.core.read("note.list", {"securityId": "000001.SZ", "offset": 0, "limit": 20})
        self.assertEqual((first["total"], len(first["notes"]), first["more"]), (22, 20, True))
        older = self.core.read("note.list", {"securityId": "000001.SZ", "offset": 20, "limit": 20})
        self.assertEqual((older["total"], len(older["notes"]), older["more"]), (22, 2, False))
        self.assertEqual([row["body"] for row in older["notes"]], ["笔记 01", "笔记 00"])
        with self.assertRaises(CoreError) as unknown:
            self.core.read("note.list", {"securityId": "600000.SH"})
        self.assertEqual(unknown.exception.code, "not-found")

    def test_long_note_pages_fit_the_worker_frame(self) -> None:
        self.import_codes("imp-long-notes", ["000001"])
        for index in range(50):
            self.clock.advance(seconds=1)
            self.note("000001.SZ", f"{index:02d}" + "笔" * 9998)
        offset = 0
        bodies = []
        while offset < 50:
            page = self.core.read("note.list", {"securityId": "000001.SZ", "offset": offset, "limit": 50})
            self.assertLess(len(encode_frame(page)), MAX_FRAME_BYTES)
            self.assertTrue(page["notes"])
            bodies.extend(note["body"][:2] for note in page["notes"])
            offset += len(page["notes"])
            self.assertEqual(page["more"], offset < 50)
        self.assertEqual(bodies, [f"{index:02d}" for index in reversed(range(50))])
        detail = self.detail("000001.SZ")
        self.assertLess(len(encode_frame(detail)), MAX_FRAME_BYTES)
        self.assertEqual(detail["noteTotal"], 50)
        self.assertTrue(detail["moreNotes"])


class RealSampleObservationTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.core = Core(Path(self._tmp.name) / "data", catalog=SecurityCatalog.load())
        self.addCleanup(lambda: self.core.close())

    def execute(self, name: str, input: dict, request_id: str | None = None) -> dict:
        return self.core.execute(
            request_id or f"{name}-{uuid.uuid4().hex[:8]}",
            "web-panel",
            {"name": name, "input": input},
        )

    def command(self, name: str, input: dict, request_id: str | None = None) -> dict:
        return self.execute(name, input, request_id)["result"]

    def test_real_sample_observe_note_search_and_restart(self) -> None:
        sample = Path(__file__).resolve().parents[2] / "resources" / "samples" / "csv" / "watchlist-utf8.csv"
        content = sample.read_bytes().decode("utf-8")
        staging = self.core.data_dir / "staging"
        staging.mkdir(parents=True, exist_ok=True)
        staging_id = uuid.uuid4().hex
        (staging / staging_id).write_bytes(content.encode("utf-8"))
        self.command(
            "import.submit",
            {"sources": [{"kind": "csv", "name": "watchlist-utf8.csv", "stagingId": staging_id}]},
        )
        candidate = self.core.read("candidate.detail", {"candidateId": "000001.SZ"})
        self.assertEqual(candidate["name"], "平安银行")

        group = self.command("observation.group.create", {"name": "真实样本"})["group"]
        observed = self.command(
            "observation.observe",
            {
                "candidateId": "000001.SZ",
                "groupIds": [group["groupId"]],
                "expectedRevision": candidate["revision"],
                "expectedGroups": [{"groupId": group["groupId"], "revision": 0}],
            },
        )
        self.assertEqual(observed["state"], "observed")
        note = self.command("note.create", {"securityId": "000001.SZ", "body": "真实样本笔记"})
        self.assertEqual(note["note"]["body"], "真实样本笔记")

        found = self.core.read("security.search", {"query": "平安"})
        self.assertEqual(found["items"][0]["securityId"], "000001.SZ")
        self.assertTrue(found["items"][0]["observed"])
        view = self.core.read("observation.view")
        self.assertEqual([row["securityId"] for row in view["stocks"]], ["000001.SZ"])
        self.assertEqual(view["stocks"][0]["name"], "平安银行")
        self.assertIsNone(self.core.read("security.detail", {"securityId": "000001.SZ"})["closingQuote"])

        self.core.close()
        self.core = Core(self.core.data_dir, catalog=SecurityCatalog.load())
        detail = self.core.read("candidate.detail", {"candidateId": "000001.SZ"})
        self.assertEqual(detail["notes"][0]["body"], "真实样本笔记")
        self.assertEqual(detail["state"], "observed")
        self.assertEqual(self.core.read("observation.view")["stocks"][0]["securityId"], "000001.SZ")


if __name__ == "__main__":
    unittest.main()

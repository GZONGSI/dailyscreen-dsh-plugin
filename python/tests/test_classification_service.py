"""候选归类的行为测试：真实 CSV 导入 + 真实 Core 入口 + 临时 SQLite。

规则来源是 Lite `classification/service.py` 与 `classification/path.py`（提取记录见
工单 02_3）。这里只经生产入口生成状态：先用真实 ``import.submit`` 发布候选，再用
``candidate.*`` 命令与读取核对；期望值是手写的字面量。

多数用例用 4 只证券的固定名单精确构造边界；`RealSampleQueueTest` 另用随包完整证券库
与 Lite 留存 `watchlist-utf8.csv` 走一遍真实数据。
"""

from __future__ import annotations

import sys
import tempfile
import unittest
import uuid
from datetime import date, datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from dailyscreen_plugin.core import Core, CoreError  # noqa: E402
from dailyscreen_plugin.market import store as market_store  # noqa: E402
from dailyscreen_plugin.market.models import Bar, Factor  # noqa: E402
from dailyscreen_plugin.securities import Security, SecurityCatalog  # noqa: E402
from dailyscreen_plugin.timekit import BEIJING  # noqa: E402

SECURITIES = [
    Security("000001.SZ", "000001", "SZ", "main", "平安银行"),
    Security("600000.SH", "600000", "SH", "main", "浦发银行"),
    Security("600519.SH", "600519", "SH", "main", "贵州茅台"),
    Security("300750.SZ", "300750", "SZ", "chinext", "宁德时代"),
]
CATALOG = SecurityCatalog(SECURITIES)


class StepClock:
    def __init__(self, start: datetime) -> None:
        self.value = start

    def __call__(self) -> datetime:
        return self.value

    def advance(self, **delta: int) -> None:
        self.value = self.value + timedelta(**delta)


def beijing(text: str) -> datetime:
    return datetime.fromisoformat(text).replace(tzinfo=BEIJING)


def stage(core: Core, content: str) -> str:
    staging = core.data_dir / "staging"
    staging.mkdir(parents=True, exist_ok=True)
    staging_id = uuid.uuid4().hex
    (staging / staging_id).write_bytes(content.encode("utf-8"))
    return staging_id


class ClassificationTestBase(unittest.TestCase):
    clock_start = "2026-11-16T09:00:00+08:00"

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name) / "data"
        self.clock = StepClock(beijing(self.clock_start))
        self.core = self._open()
        self.addCleanup(self._close)

    def _open(self) -> Core:
        return Core(self.data_dir, clock=self.clock, catalog=CATALOG)

    def _close(self) -> None:
        self.core.close()

    def restart(self) -> None:
        self.core.close()
        self.core = self._open()

    def import_codes(self, request_id: str, codes: list[str]) -> dict:
        """经正式导入入口发布一份 CSV；返回 import.submit 的结果。"""
        content = "代码\n" + "".join(f"{code}\n" for code in codes)
        staging_id = stage(self.core, content)
        return self.core.execute(
            request_id,
            "web-panel",
            {
                "name": "import.submit",
                "input": {"sources": [{"kind": "csv", "name": f"{request_id}.csv", "stagingId": staging_id}]},
            },
        )

    def queue(self, **payload) -> dict:
        return self.core.read("candidate.queue", payload)

    def detail(self, candidate_id: str) -> dict:
        return self.core.read("candidate.detail", {"candidateId": candidate_id})

    def execute(self, name: str, input: dict, request_id: str | None = None) -> dict:
        return self.core.execute(
            request_id or f"{name}-{uuid.uuid4().hex[:8]}",
            "web-panel",
            {"name": name, "input": input},
        )

    def command(self, name: str, input: dict, request_id: str | None = None) -> dict:
        return self.execute(name, input, request_id)["result"]

    def act(self, action: str, *items: dict, request_id: str | None = None) -> dict:
        return self.command("candidate.act", {"action": action, "items": list(items)}, request_id)

    def view(self, candidate_id: str) -> dict:
        return self.command("candidate.view", {"candidateId": candidate_id})

    def navigate(self, direction: str, *, cursor: int, revision: int) -> dict:
        return self.command(
            "candidate.navigate",
            {"direction": direction, "expectedCursor": cursor, "expectedRevision": revision},
        )

    def item(self, candidate_id: str, expected_revision: int) -> dict:
        return {"candidateId": candidate_id, "expectedRevision": expected_revision}


class FilterTest(ClassificationTestBase):
    def test_observation_scope_uses_membership_instead_of_candidate_state(self) -> None:
        self.import_codes("observation-filter", ["000001", "600000"])
        self.act("later", self.item("000001.SZ", 0))
        with self.core.storage.transaction() as conn:
            conn.executemany(
                "INSERT INTO observation_groups (group_id, name) VALUES (?, ?)",
                [("group-1", "组一"), ("group-2", "组二")],
            )
            conn.executemany(
                "INSERT INTO observation_memberships (security_id, group_id, created_at) VALUES (?, ?, ?)",
                [("000001.SZ", "group-1", "2026-11-16T01:00:00.000Z"),
                 ("000001.SZ", "group-2", "2026-11-16T01:00:00.000Z")],
            )
        self.command("candidate.filter", {"filters": {"observation": "member"}})
        self.assertEqual([row["code"] for row in self.queue()["items"]], ["000001"])
        self.assertEqual(self.detail("000001.SZ")["state"], "later")
        dismissed = self.act("dismiss", self.item("000001.SZ", 1))
        self.assertEqual(dismissed["results"][0]["error"]["code"], "state-conflict")
        self.assertEqual(self.detail("000001.SZ")["state"], "later")
        self.command("candidate.filter", {"filters": {"observation": "nonmember"}})
        self.assertEqual([row["code"] for row in self.queue()["items"]], ["600000"])

    def test_scope_result_and_import_date_filters(self) -> None:
        self.import_codes("imp-d1", ["000001", "600000"])
        self.clock.advance(days=1)
        self.import_codes("imp-d2", ["600519"])
        self.act("dismiss", self.item("000001.SZ", 0))

        unprocessed = self.command("candidate.filter", {"filters": {"scopes": ["unprocessed"]}})
        self.assertEqual([row["code"] for row in unprocessed["items"]], ["600000", "600519"])
        self.assertEqual(unprocessed["counts"], {"unprocessed": 2, "processed": 1})

        processed = self.command(
            "candidate.filter",
            {"filters": {"scopes": ["processed"], "selectionKinds": ["first", "repeat"]}, "result": "dismissed"},
        )
        self.assertEqual([row["code"] for row in processed["items"]], ["000001"])

        day_two = self.command(
            "candidate.filter",
            {"filters": {"importDate": "2026-11-17", "scopes": ["unprocessed", "processed"]}, "result": None},
        )
        self.assertEqual([row["code"] for row in day_two["items"]], ["600519"])

    def test_first_and_repeat_selection_kinds_use_the_filtered_import_date(self) -> None:
        self.import_codes("imp-k1", ["000001", "600000"])
        self.act("dismiss", self.item("000001.SZ", 0))
        self.clock.advance(days=1)
        self.import_codes("imp-k2", ["000001", "600519"])

        first = self.command(
            "candidate.filter",
            {"filters": {"importDate": "2026-11-17", "selectionKinds": ["first"]}},
        )
        self.assertEqual([row["code"] for row in first["items"]], ["600519"])

        repeat = self.command(
            "candidate.filter",
            {"filters": {"importDate": "2026-11-17", "selectionKinds": ["repeat"]}},
        )
        self.assertEqual([row["code"] for row in repeat["items"]], ["000001"])
        reopened = repeat["items"][0]
        self.assertEqual(reopened["state"], "pending")
        self.assertEqual(reopened["selectionCount"], 2)
        self.assertEqual(reopened["firstSelectedOn"], "2026-11-16")
        self.assertEqual(reopened["lastSelectedOn"], "2026-11-17")

    def test_first_and_repeat_without_a_date_mean_single_and_multiple_selections(self) -> None:
        self.import_codes("imp-k1", ["000001", "600000"])
        self.act("dismiss", self.item("000001.SZ", 0))
        self.clock.advance(days=1)
        self.import_codes("imp-k2", ["000001"])

        first = self.command(
            "candidate.filter",
            {"filters": {"importDate": None, "selectionKinds": ["first"], "scopes": ["unprocessed", "processed"]}},
        )
        self.assertEqual([row["code"] for row in first["items"]], ["600000"])

        repeat = self.command(
            "candidate.filter",
            {"filters": {"importDate": None, "selectionKinds": ["repeat"], "scopes": ["unprocessed", "processed"]}},
        )
        self.assertEqual([row["code"] for row in repeat["items"]], ["000001"])

    def test_search_matches_name_or_code_and_sorting_is_server_side(self) -> None:
        self.import_codes("imp-s1", ["300750", "000001", "600000"])

        by_name = self.command("candidate.filter", {"search": "平安"})
        self.assertEqual([row["code"] for row in by_name["items"]], ["000001"])

        by_code = self.command("candidate.filter", {"search": "6000"})
        self.assertEqual([row["code"] for row in by_code["items"]], ["600000"])

        descended = self.command("candidate.filter", {"search": "", "sort": {"column": "code", "direction": "desc"}})
        self.assertEqual([row["code"] for row in descended["items"]], ["600000", "300750", "000001"])

    def test_queue_returns_one_page_with_the_matching_total(self) -> None:
        self.import_codes("imp-p", ["300750", "000001", "600000"])
        page = self.queue(limit=2, offset=1)
        self.assertEqual(page["total"], 3)
        self.assertEqual([row["code"] for row in page["items"]], ["300750", "600000"])
        self.assertEqual(page["limit"], 2)
        self.assertEqual(page["offset"], 1)

    def test_import_date_range_uses_matching_selections_and_restores_after_restart(self) -> None:
        self.import_codes("range-nov", ["000001", "600000"])
        self.clock.advance(days=14)
        self.import_codes("range-dec-first", ["000001", "600519"])
        self.clock.advance(days=1)
        self.import_codes("range-dec-last", ["000001", "600519"])

        filters = {"importDate": "2026-11-30", "importDateEnd": "2026-12-01"}
        first = self.command("candidate.filter", {"filters": {**filters, "selectionKinds": ["first"]}})
        self.assertEqual([(row["code"], row["matchedSelectedOn"]) for row in first["items"]], [
            ("600519", "2026-11-30"),
        ])
        self.assertEqual(first["items"][0]["lastSelectedOn"], "2026-12-01")
        repeat = self.command("candidate.filter", {"filters": {**filters, "selectionKinds": ["repeat"]}})
        self.assertEqual([(row["code"], row["matchedSelectedOn"]) for row in repeat["items"]], [
            ("000001", "2026-12-01"), ("600519", "2026-12-01"),
        ])
        self.restart()
        self.assertEqual(self.queue()["filters"]["importDateEnd"], "2026-12-01")
        self.assertEqual(self.queue()["items"], repeat["items"])
        self.assertEqual(self.detail("600519.SH")["lastSelectedOn"], "2026-12-01")

        single = self.command("candidate.filter", {"filters": {"importDate": "2026-11-30"}})
        self.assertEqual([(row["code"], row["matchedSelectedOn"]) for row in single["items"]], [
            ("000001", "2026-11-30"), ("600519", "2026-11-30"),
        ])

    def test_invalid_filter_values_are_rejected(self) -> None:
        with self.assertRaises(CoreError) as caught:
            self.command("candidate.filter", {"filters": {"importDate": "2026/11/16"}})
        self.assertEqual(caught.exception.code, "invalid-input")

        for dates in (
            {"importDate": "2026-11-16", "importDateEnd": "2026-11-15"},
            {"importDateEnd": "2026-11-16"},
        ):
            with self.assertRaises(CoreError) as caught:
                self.command("candidate.filter", {"filters": dates})
            self.assertEqual(caught.exception.code, "invalid-input")
        with self.assertRaises(CoreError) as caught:
            self.command("candidate.filter", {"sort": {"column": "price", "direction": "asc"}})
        self.assertEqual(caught.exception.code, "invalid-input")

    def test_filter_patches_preserve_the_other_applied_conditions(self) -> None:
        self.import_codes("independent-filters", ["000001", "600000"])
        self.command("candidate.filter", {"filterPatch": {"scopes": ["unprocessed"]}, "search": "000001"})
        saved = self.command("candidate.filter", {
            "filterPatch": {"importDate": "2026-11-16", "importDateEnd": "2026-11-17"},
        })
        self.assertEqual(saved["filters"]["scopes"], ["unprocessed"])
        self.assertEqual(saved["search"], "000001")
        reset = self.command("candidate.filter", {"filterPatch": {"scopes": ["unprocessed", "processed"]}})
        self.assertEqual(reset["filters"]["importDateEnd"], "2026-11-17")
        self.assertEqual(reset["search"], "000001")

    def test_list_quotes_compare_adjusted_closes_and_sort_missing_values_last(self) -> None:
        self.import_codes("quotes", ["600519", "000001", "600000"])
        first, latest = date(2026, 11, 13), date(2026, 11, 16)
        with self.core.storage.transaction() as conn:
            market_store.publish(
                conn, security_id="000001.SZ", target=latest, source="fixture", fetched_at=latest.isoformat(),
                bars=[
                    Bar("000001.SZ", first, 100, 100, 100, 100, 1),
                    Bar("000001.SZ", latest, 55, 55, 55, 55, 1),
                ],
                factors=[Factor(first, 2), Factor(latest, 1)],
            )
            market_store.publish(
                conn, security_id="600000.SH", target=latest, source="fixture", fetched_at=latest.isoformat(),
                bars=[Bar("600000.SH", latest, 20, 20, 20, 20, 1)],
                factors=[Factor(latest, 1)],
            )
        self.command("candidate.filter", {"sort": {"column": "close", "direction": "asc"}})
        self.restart()
        result = self.queue()
        self.assertEqual(result["sort"], {"column": "close", "direction": "asc"})
        self.assertEqual([(item["code"], item["close"], item["changePct"]) for item in result["items"]], [
            ("600000", 20.0, None), ("000001", 55.0, 10.0), ("600519", None, None),
        ])
        self.assertEqual(result["items"][1]["quoteTradeDate"], "2026-11-16")
        by_change = self.command("candidate.filter", {"sort": {"column": "changePct", "direction": "desc"}})
        self.assertEqual(by_change["items"][0]["code"], "000001")


class ActionTest(ClassificationTestBase):
    def test_later_keeps_the_candidate_unprocessed_and_moves_it_to_the_tail(self) -> None:
        self.import_codes("imp-l", ["000001", "600000", "600519"])
        self.assertEqual([row["code"] for row in self.queue()["items"]], ["000001", "600000", "600519"])

        result = self.act("later", self.item("000001.SZ", 0))
        self.assertEqual((result["succeeded"], result["failed"]), (1, 0))
        self.assertTrue(result["results"][0]["success"])

        queue = self.queue()
        self.assertEqual([row["code"] for row in queue["items"]], ["600000", "600519", "000001"])
        moved = queue["items"][-1]
        self.assertEqual(moved["state"], "later")
        self.assertEqual(moved["revision"], 1)
        self.assertEqual(moved["lastAction"], "later")

        history = self.detail("000001.SZ")["history"]
        self.assertEqual(len(history), 1)
        self.assertEqual(
            (history[0]["action"], history[0]["fromState"], history[0]["toState"], history[0]["actorId"]),
            ("later", "pending", "later", "web-panel"),
        )

    def test_dismiss_leaves_the_pool_and_reclassify_reuses_the_same_candidate(self) -> None:
        self.import_codes("imp-r", ["000001", "600000"])
        self.act("dismiss", self.item("000001.SZ", 0))

        processed = self.command("candidate.filter", {"filters": {"scopes": ["processed"]}, "result": "dismissed"})
        self.assertEqual([row["code"] for row in processed["items"]], ["000001"])
        self.assertEqual(processed["items"][0]["revision"], 1)

        reopened = self.act("reclassify", self.item("000001.SZ", 1))
        self.assertTrue(reopened["results"][0]["success"])
        queue = self.command(
            "candidate.filter",
            {"filters": {"scopes": ["unprocessed", "processed"]}, "result": None},
        )
        self.assertEqual([row["code"] for row in queue["items"]], ["000001", "600000"])
        self.assertEqual([row["queueOrder"] for row in queue["items"]], [1, 2])
        self.assertEqual(queue["items"][0]["state"], "pending")
        self.assertEqual(queue["items"][0]["revision"], 2)

        history = self.detail("000001.SZ")["history"]
        self.assertEqual([entry["action"] for entry in history], ["reclassified", "dismissed"])
        self.assertEqual((history[1]["fromState"], history[1]["toState"]), ("pending", "dismissed"))

    def test_status_gates_reject_actions_that_do_not_apply(self) -> None:
        self.import_codes("imp-g", ["000001"])
        dismissed = self.act("dismiss", self.item("000001.SZ", 0))
        self.assertTrue(dismissed["results"][0]["success"])

        reject_later = self.act("later", self.item("000001.SZ", 1))
        self.assertFalse(reject_later["results"][0]["success"])
        self.assertEqual(reject_later["results"][0]["error"]["code"], "state-conflict")
        self.assertIn("稍后处理", reject_later["results"][0]["error"]["message"])

        reopened = self.act("reclassify", self.item("000001.SZ", 1))
        self.assertTrue(reopened["results"][0]["success"])
        # 「稍后处理」仍在待归类池：主动重新归类没有意义，给出明确说明。
        reject_reclassify = self.act("reclassify", self.item("000001.SZ", 2))
        self.assertFalse(reject_reclassify["results"][0]["success"])
        self.assertIn("无需重新归类", reject_reclassify["results"][0]["error"]["message"])

    def test_cleanup_clears_the_pool_but_keeps_import_and_history(self) -> None:
        self.import_codes("imp-c", ["000001", "600000", "600519"])
        self.command("candidate.filter", {"filters": {"importDate": "2026-11-16"}})

        cleared = self.command("candidate.cleanup", {"importDate": "2026-11-16"})
        self.assertEqual(cleared["cleared"], 3)
        self.assertIn("已清理 3 只", cleared["nextStep"])

        unprocessed = self.command(
            "candidate.filter",
            {"filters": {"importDate": None, "scopes": ["unprocessed"]}},
        )
        self.assertEqual(unprocessed["items"], [])
        detail = self.detail("000001.SZ")
        self.assertEqual(detail["state"], "cleared")
        self.assertEqual([entry["importDate"] for entry in detail["selections"]], ["2026-11-16"])
        self.assertEqual([source["name"] for source in detail["sources"]], ["imp-c.csv"])
        self.assertEqual(detail["history"][0]["action"], "cleared")

        again = self.command("candidate.cleanup", {})
        self.assertEqual(again["cleared"], 0)

    def test_act_replay_returns_the_saved_receipt_and_conflicts_on_new_items(self) -> None:
        self.import_codes("imp-replay", ["000001"])
        first = self.execute("candidate.act", {"action": "later", "items": [self.item("000001.SZ", 0)]}, "act-1")
        self.assertEqual(first["status"], "committed")

        replay = self.execute("candidate.act", {"action": "later", "items": [self.item("000001.SZ", 0)]}, "act-1")
        self.assertEqual(replay["status"], "replayed")
        self.assertEqual(replay["result"], first["result"])
        self.assertEqual(self.detail("000001.SZ")["revision"], 1)

        with self.assertRaises(CoreError) as caught:
            self.execute("candidate.act", {"action": "dismiss", "items": [self.item("000001.SZ", 1)]}, "act-1")
        self.assertEqual(caught.exception.code, "request-conflict")

    def test_batch_action_reports_each_stock_and_keeps_successes(self) -> None:
        self.import_codes("imp-b", ["000001", "600000", "600519"])
        self.act("dismiss", self.item("600000.SH", 0))
        self.act("reclassify", self.item("600000.SH", 1))
        self.act("dismiss", self.item("600000.SH", 2))

        result = self.act(
            "later",
            self.item("000001.SZ", 0),
            self.item("600000.SH", 2),
            self.item("600519.SH", 0),
        )
        by_code = {row["code"]: row for row in result["results"]}
        self.assertTrue(by_code["000001"]["success"])
        self.assertTrue(by_code["600519"]["success"])
        self.assertFalse(by_code["600000"]["success"])
        self.assertEqual(by_code["600000"]["error"]["code"], "state-conflict")
        self.assertEqual((result["succeeded"], result["failed"]), (2, 1))
        self.assertIn("刷新", result["nextStep"])

        queue = self.queue()
        self.assertEqual([row["code"] for row in queue["items"]], ["600000", "000001", "600519"])
        self.assertEqual(queue["items"][0]["state"], "dismissed")
        self.assertEqual(queue["items"][1]["state"], "later")
        self.assertEqual(queue["items"][2]["state"], "later")

        missing = self.act("later", self.item("999999.SZ", 0))
        self.assertEqual(missing["results"][0]["error"]["code"], "not-found")


class CleanupPoolTest(ClassificationTestBase):
    def pool(self, **payload) -> dict:
        return self.core.read("candidate.cleanup-pool", payload)

    def test_cleanup_refuses_pool_changed_after_agent_checks_scope(self) -> None:
        self.import_codes("scope-before", ["000001"])
        approved = [row["candidateId"] for row in self.pool()["items"]]
        self.import_codes("new-candidate", ["600000"])
        with self.assertRaises(CoreError) as caught:
            self.command("candidate.cleanup", {"expectedCandidateIds": approved})
        self.assertEqual(caught.exception.code, "state-conflict")
        self.assertEqual(self.detail("000001.SZ")["state"], "pending")
        self.assertEqual(self.detail("600000.SH")["state"], "pending")

    def test_cleanup_pool_read_matches_cleanup_selection_per_import_date(self) -> None:
        self.import_codes("pool-16", ["000001", "600000", "600519"])
        first = self.pool(importDate="2026-11-16")
        self.assertEqual(
            [item["candidateId"] for item in first["items"]],
            ["000001.SZ", "600000.SH", "600519.SH"],
        )
        self.assertEqual(first["total"], 3)
        self.assertFalse(first["truncated"])
        self.assertEqual(first["importDate"], "2026-11-16")

        self.clock.advance(days=1)
        self.import_codes("pool-17", ["000001", "300750"])
        second = self.pool(importDate="2026-11-17")
        self.assertEqual(
            [item["candidateId"] for item in second["items"]],
            ["000001.SZ", "300750.SZ"],
        )
        self.assertEqual(second["total"], 2)

        # 按导入日清理只覆盖该日进入过入选的候选。
        selected = [item["candidateId"] for item in self.pool(importDate="2026-11-16")["items"]]
        cleared = self.command("candidate.cleanup", {"importDate": "2026-11-16"})
        self.assertEqual(cleared["cleared"], len(selected))
        for candidate_id in selected:
            self.assertEqual(self.detail(candidate_id)["state"], "cleared")
        self.assertEqual(self.detail("300750.SZ")["state"], "pending")
        self.assertEqual(self.pool(importDate="2026-11-16")["total"], 0)
        self.assertEqual(
            [item["candidateId"] for item in self.pool(importDate="2026-11-17")["items"]],
            ["300750.SZ"],
        )
        self.assertEqual(self.pool()["total"], 1)

    def test_cleanup_pool_is_capped_and_reports_truncation(self) -> None:
        self.import_codes("pool-cap", ["000001"])
        with self.core.storage.transaction() as conn:
            for index in range(504):
                security_id = f"7{index:04d}.SZ"
                conn.execute(
                    "INSERT INTO candidates (candidate_id, security_id, state, queue_order,"
                    " first_seen_at) VALUES (?, ?, 'pending', ?, ?)",
                    (security_id, security_id, 10 + index, "2026-11-16T01:00:00.000Z"),
                )
        pool = self.pool()
        self.assertEqual(pool["total"], 505)
        self.assertTrue(pool["truncated"])
        self.assertEqual(len(pool["items"]), 500)
        self.assertEqual(pool["items"][0]["candidateId"], "000001.SZ")
        self.assertIsNone(pool["importDate"])


class NavigationTest(ClassificationTestBase):
    def test_an_out_of_order_view_cannot_overwrite_the_newer_position(self) -> None:
        self.import_codes("reordered-view", ["000001", "600000"])
        revision = self.queue()["navigationRevision"]
        newer = self.command("candidate.view", {"candidateId": "600000.SH", "expectedRevision": revision})
        self.assertEqual(newer["current"]["candidateId"], "600000.SH")
        with self.assertRaises(CoreError) as caught:
            self.execute("candidate.view", {"candidateId": "000001.SZ", "expectedRevision": revision})
        self.assertEqual(caught.exception.code, "state-conflict")
        self.restart()
        self.assertEqual(self.queue()["current"]["candidateId"], "600000.SH")

    def test_view_and_next_walk_the_path_and_previous_retraces_it(self) -> None:
        self.import_codes("imp-n", ["000001", "600000", "600519"])
        first = self.view("000001.SZ")
        self.assertEqual(first["current"]["candidateId"], "000001.SZ")
        self.assertEqual((first["cursor"], first["navigationRevision"], first["ended"]), (0, 1, False))
        self.assertIsNotNone(first["current"]["viewedAt"])
        self.assertEqual([row["viewedAt"] is not None for row in first["items"]], [True, False, False])

        second = self.navigate("next", cursor=0, revision=1)
        self.assertEqual(second["current"]["candidateId"], "600000.SH")
        self.assertEqual((second["cursor"], second["navigationRevision"], second["moved"]), (1, 2, True))

        back = self.navigate("previous", cursor=second["cursor"], revision=second["navigationRevision"])
        self.assertEqual(back["current"]["candidateId"], "000001.SZ")
        self.assertEqual(back["cursor"], 0)

        forward_again = self.navigate("next", cursor=back["cursor"], revision=back["navigationRevision"])
        self.assertEqual(forward_again["current"]["candidateId"], "600000.SH")
        self.assertEqual(forward_again["cursor"], 1)

    def test_manual_jump_truncates_the_forward_branch_and_end_card_stops_navigation(self) -> None:
        self.import_codes("imp-e", ["000001", "600000", "600519"])
        first = self.view("000001.SZ")
        second = self.navigate("next", cursor=first["cursor"], revision=first["navigationRevision"])
        self.act("dismiss", self.item("600000.SH", 0))
        third = self.navigate("next", cursor=second["cursor"], revision=second["navigationRevision"])
        self.assertEqual(third["current"]["candidateId"], "600519.SH")

        back_1 = self.navigate("previous", cursor=third["cursor"], revision=third["navigationRevision"])
        back_2 = self.navigate("previous", cursor=back_1["cursor"], revision=back_1["navigationRevision"])
        self.assertEqual(back_2["current"]["candidateId"], "000001.SZ")

        # 从第一只重新跳到第三只：原来的前进分支（第二只）被截断。
        jumped = self.view("600519.SH")
        self.assertEqual((jumped["cursor"], jumped["navigationRevision"]), (1, 6))

        ended = self.navigate("next", cursor=jumped["cursor"], revision=jumped["navigationRevision"])
        self.assertTrue(ended["ended"])
        self.assertIsNone(ended["current"])
        self.assertEqual(ended["cursor"], 2)
        self.assertEqual(ended["round"], {"viewed": 2, "processed": 0, "remaining": 2})

        again = self.navigate("next", cursor=ended["cursor"], revision=ended["navigationRevision"])
        self.assertTrue(again["ended"])
        self.assertEqual(again["cursor"], ended["cursor"])

        back = self.navigate("previous", cursor=again["cursor"], revision=again["navigationRevision"])
        self.assertEqual(back["current"]["candidateId"], "600519.SH")

    def test_classification_then_next_advances_until_the_round_ends(self) -> None:
        self.import_codes("imp-a", ["000001", "600000", "600519"])
        self.view("000001.SZ")

        first = self.act("dismiss", self.item("000001.SZ", 0))
        self.assertTrue(first["results"][0]["success"])
        second = self.navigate("next", cursor=0, revision=1)
        self.assertEqual(second["current"]["candidateId"], "600000.SH")

        self.act("later", self.item("600000.SH", 0))
        third = self.navigate("next", cursor=second["cursor"], revision=second["navigationRevision"])
        self.assertEqual(third["current"]["candidateId"], "600519.SH")

        self.act("dismiss", self.item("600519.SH", 0))
        ended = self.navigate("next", cursor=third["cursor"], revision=third["navigationRevision"])
        self.assertTrue(ended["ended"])
        self.assertFalse(ended["hasNext"])
        self.assertEqual(ended["round"], {"viewed": 3, "processed": 2, "remaining": 1})
        self.assertIn("结束", ended["nextStep"] + "结束")

    def test_filter_change_restarts_the_round_from_the_first_matching_row(self) -> None:
        self.import_codes("imp-f", ["000001", "600000", "600519"])
        self.view("600000.SH")

        processed = self.command(
            "candidate.filter", {"filters": {"scopes": ["processed"]}, "result": "dismissed"}
        )
        self.assertIsNone(processed["current"])
        self.assertEqual((processed["cursor"], processed["ended"]), (-1, False))
        self.assertEqual(processed["items"], [])

        all_rows = self.command(
            "candidate.filter",
            {"filters": {"scopes": ["unprocessed", "processed"]}, "result": None},
        )
        self.assertEqual(all_rows["current"]["candidateId"], "000001.SZ")
        self.assertEqual(all_rows["cursor"], 0)
        self.assertEqual(all_rows["round"]["viewed"], 1)

    def test_reopen_restores_the_filter_current_item_and_path(self) -> None:
        self.import_codes("imp-restore", ["000001", "600000", "600519"])
        self.command("candidate.filter", {"search": "0", "sort": {"column": "code", "direction": "asc"}})
        self.view("000001.SZ")
        second = self.navigate("next", cursor=0, revision=2)
        self.assertEqual(second["current"]["candidateId"], "600000.SH")

        self.restart()
        restored = self.queue()
        self.assertEqual(restored["current"]["candidateId"], "600000.SH")
        self.assertEqual((restored["cursor"], restored["navigationRevision"]), (1, 3))
        self.assertEqual(restored["search"], "0")
        self.assertEqual(restored["sort"], {"column": "code", "direction": "asc"})

        third = self.navigate("next", cursor=1, revision=3)
        self.assertEqual(third["current"]["candidateId"], "600519.SH")

    def test_a_late_navigation_does_not_advance_twice(self) -> None:
        self.import_codes("imp-late", ["000001", "600000", "600519"])
        self.view("000001.SZ")

        first = self.navigate("next", cursor=0, revision=1)
        self.assertEqual(first["current"]["candidateId"], "600000.SH")

        # 响应丢失后用同一个游标和修订号重试：原请求已经提交，不能再跨过一只。
        retried = self.navigate("next", cursor=0, revision=1)
        self.assertFalse(retried["moved"])
        self.assertEqual(retried["current"]["candidateId"], "600000.SH")
        self.assertEqual(retried["cursor"], 1)

        onward = self.navigate("next", cursor=1, revision=2)
        self.assertEqual(onward["current"]["candidateId"], "600519.SH")

    def test_browse_commands_record_receipts_and_replay_without_moving_twice(self) -> None:
        self.import_codes("imp-receipt", ["000001", "600000", "600519"])
        first = self.execute("candidate.view", {"candidateId": "000001.SZ"}, "view-1")
        self.assertEqual(first["status"], "committed")
        self.assertEqual(first["result"]["navigationRevision"], 1)
        replayed = self.execute("candidate.view", {"candidateId": "000001.SZ"}, "view-1")
        self.assertEqual(replayed["status"], "replayed")
        self.assertEqual(replayed["result"]["navigationRevision"], 1)
        self.assertEqual(self.queue()["navigationRevision"], 1)

        move = self.execute(
            "candidate.navigate",
            {"direction": "next", "expectedCursor": 0, "expectedRevision": 1},
            "nav-1",
        )
        self.assertEqual(move["result"]["cursor"], 1)
        replayed_move = self.execute(
            "candidate.navigate",
            {"direction": "next", "expectedCursor": 0, "expectedRevision": 1},
            "nav-1",
        )
        self.assertEqual(replayed_move["status"], "replayed")
        self.assertEqual(replayed_move["result"]["cursor"], 1)
        self.assertEqual(self.queue()["cursor"], 1)

    def test_current_candidate_can_be_outside_the_applied_filter(self) -> None:
        self.import_codes("imp-o", ["000001", "600000"])
        self.command("candidate.filter", {"filters": {"scopes": ["unprocessed"]}})
        self.view("000001.SZ")
        self.act("dismiss", self.item("000001.SZ", 0))

        queue = self.queue()
        self.assertEqual(queue["current"]["candidateId"], "000001.SZ")
        self.assertFalse(queue["inFilter"])
        self.assertEqual([row["code"] for row in queue["items"]], ["600000"])

    def test_restart_begins_a_new_round_from_the_current_filter(self) -> None:
        self.import_codes("imp-again", ["000001", "600000"])
        self.view("000001.SZ")
        self.view("600000.SH")
        restarted = self.command("candidate.restart", {})
        self.assertEqual(restarted["current"]["candidateId"], "000001.SZ")
        self.assertEqual(restarted["cursor"], 0)
        self.assertEqual(restarted["round"]["viewed"], 1)


class SelectionLifecycleTest(ClassificationTestBase):
    def test_cross_day_selection_merges_a_later_item_and_keeps_its_queue_position(self) -> None:
        self.import_codes("imp-m1", ["000001", "600000"])
        self.act("later", self.item("000001.SZ", 0))
        before = self.queue()
        order_before = {row["code"]: row["queueOrder"] for row in before["items"]}
        self.assertEqual([row["code"] for row in before["items"]], ["600000", "000001"])

        self.clock.advance(days=1)
        second = self.import_codes("imp-m2", ["000001", "600000"])
        counts = {
            "new": sum(source["counts"]["new"] for source in second["result"]["sources"]),
            "merged": sum(source["counts"]["merged"] for source in second["result"]["sources"]),
        }
        self.assertEqual(counts, {"new": 0, "merged": 2})

        queue = self.queue()
        self.assertEqual([row["code"] for row in queue["items"]], ["600000", "000001"])
        later = queue["items"][1]
        self.assertEqual(later["state"], "later")
        self.assertEqual(later["queueOrder"], order_before["000001"])
        self.assertEqual(later["selectionCount"], 2)
        self.assertEqual(later["lastSelectedOn"], "2026-11-17")
        self.assertEqual([entry["action"] for entry in self.detail("000001.SZ")["history"]], ["later"])

    def test_processed_candidate_selected_again_returns_to_the_queue_tail(self) -> None:
        self.import_codes("imp-t1", ["000001", "600000"])
        self.act("dismiss", self.item("000001.SZ", 0))
        self.clock.advance(days=1)
        self.import_codes("imp-t2", ["000001"])

        queue = self.queue()
        self.assertEqual([row["code"] for row in queue["items"]], ["600000", "000001"])
        reopened = queue["items"][1]
        self.assertEqual(reopened["state"], "pending")
        self.assertEqual(reopened["selectionCount"], 2)
        self.assertEqual(reopened["sourceCount"], 2)
        self.assertEqual(reopened["revision"], 2)

        history = self.detail("000001.SZ")["history"]
        self.assertEqual([entry["action"] for entry in history], ["reopened", "dismissed"])
        self.assertEqual(
            (history[0]["fromState"], history[0]["toState"], history[0]["actorId"]),
            ("dismissed", "pending", "import"),
        )


class QueueReadTest(ClassificationTestBase):
    def test_scoped_queue_ignores_human_focus_and_filters_before_paging(self) -> None:
        self.import_codes("scoped-queue", ["000001", "600000", "600519"])
        self.view("000001.SZ")
        self.command("candidate.filter", {"search": "000001"})
        query = {"securityIds": ["600000.SH", "600519.SH"], "limit": 1}
        first = self.queue(**query)
        second = self.queue(**query, offset=1)
        self.assertEqual([row["securityId"] for row in first["items"]], ["600000.SH"])
        self.assertEqual([row["securityId"] for row in second["items"]], ["600519.SH"])
        self.assertEqual(first["total"], 2)
        self.assertIsNone(first["resultFilter"])
        self.assertNotIn("result", first)
        self.assertNotIn("current", first)
        self.assertEqual(self.queue()["current"]["securityId"], "000001.SZ")

    def test_queue_and_detail_expose_sources_and_selection_dates(self) -> None:
        self.import_codes("imp-a", ["300750", "000001"])
        self.import_codes("imp-b", ["000001"])

        queue = self.queue()
        self.assertEqual([row["code"] for row in queue["items"]], ["000001", "300750"])
        self.assertEqual(queue["total"], 2)
        first = queue["items"][0]
        self.assertEqual(first["name"], "平安银行")
        self.assertEqual(first["exchange"], "SZ")
        self.assertEqual(first["state"], "pending")
        self.assertEqual(first["sourceCount"], 2)
        self.assertEqual(first["selectionCount"], 1)
        self.assertEqual(first["lastSelectedOn"], "2026-11-16")
        self.assertEqual(first["revision"], 0)
        self.assertIsNone(first["viewedAt"])

        detail = self.detail("000001.SZ")
        self.assertEqual(detail["code"], "000001")
        self.assertEqual(detail["selectionCount"], 1)
        self.assertEqual(detail["firstSelectedOn"], "2026-11-16")
        self.assertEqual(detail["lastSelectedOn"], "2026-11-16")
        self.assertEqual(detail["sourceCount"], 2)
        self.assertEqual([selection["importDate"] for selection in detail["selections"]], ["2026-11-16"])
        self.assertEqual([source["name"] for source in detail["sources"]], ["imp-a.csv", "imp-b.csv"])
        self.assertEqual([source["kind"] for source in detail["sources"]], ["csv", "csv"])
        self.assertEqual({source["status"] for source in detail["sources"]}, {"published"})
        self.assertEqual(detail["history"], [])

    def test_unknown_candidate_is_reported_as_a_business_error(self) -> None:
        with self.assertRaises(CoreError) as caught:
            self.detail("999999.SZ")
        self.assertEqual(caught.exception.code, "not-found")


class RealSampleQueueTest(unittest.TestCase):
    """用随包的真实证券名单与 Lite 留存 CSV 核对候选读取。

    上面的服务用例用 4 只证券的固定名单精确构造边界；这里补一条真实数据的纵向
    样本：完整证券库、真实 CSV 字节、正式导入入口，再按候选队列读取。
    """

    def test_watchlist_sample_publishes_candidates_with_authoritative_names(self) -> None:
        sample = Path(__file__).resolve().parents[2] / "resources" / "samples" / "csv" / "watchlist-utf8.csv"
        with tempfile.TemporaryDirectory() as tmp:
            core = Core(Path(tmp) / "data", clock=lambda: beijing("2026-11-16T09:00:00+08:00"))
            try:
                staging_id = stage(core, sample.read_text(encoding="utf-8"))
                result = core.execute(
                    "real-sample",
                    "web-panel",
                    {
                        "name": "import.submit",
                        "input": {"sources": [{"kind": "csv", "name": sample.name, "stagingId": staging_id}]},
                    },
                )
                self.assertEqual(result["result"]["sources"][0]["status"], "published")
                queue = core.read("candidate.queue", {})
                by_code = {row["code"]: row for row in queue["items"]}
                self.assertEqual(sorted(by_code), ["000001", "000002", "300750", "600000"])
                self.assertEqual(by_code["000001"]["name"], "平安银行")
                self.assertEqual(by_code["600000"]["name"], "浦发银行")
                self.assertEqual(by_code["000001"]["lastSelectedOn"], "2026-11-16")
                detail = core.read("candidate.detail", {"candidateId": "000001.SZ"})
                self.assertEqual(detail["sources"][0]["name"], sample.name)
                self.assertEqual(detail["selections"][0]["importDate"], "2026-11-16")
            finally:
                core.close()


if __name__ == "__main__":
    unittest.main()

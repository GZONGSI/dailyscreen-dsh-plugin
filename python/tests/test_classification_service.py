"""候选工作队列的行为测试：真实 CSV 导入 + 真实 Core 入口 + 临时 SQLite。

规则来源是 [Spec Q1–Q14、Q19–Q46](../../.scratch/2026-12-13-stock-chart-navigation/spec.md)
与工单 01。这里只经生产入口生成状态：先用真实 ``import.submit`` 发布候选，再用
``candidate.*`` 命令与读取核对；期望值是手写的字面量。

覆盖：默认队列与排序、所见即所走、单股决定后的自动前进、五项状态筛选、队列内查找、
摘要与历史积压、队尾与两轮、批量动作与回执。`RealSampleQueueTest` 另用随包完整
证券库与 Lite 留存 `watchlist-utf8.csv` 走一遍真实数据。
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
    Security("000002.SZ", "000002", "SZ", "main", "万科A"),
    Security("000004.SZ", "000004", "SZ", "main", "国华网安"),
    Security("000006.SZ", "000006", "SZ", "main", "深振业A"),
    Security("000008.SZ", "000008", "SZ", "main", "神州高铁"),
    Security("300750.SZ", "300750", "SZ", "chinext", "宁德时代"),
    Security("600000.SH", "600000", "SH", "main", "浦发银行"),
    Security("600519.SH", "600519", "SH", "main", "贵州茅台"),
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
        self._request = 0

    def _open(self) -> Core:
        return Core(self.data_dir, clock=self.clock, catalog=CATALOG)

    def _close(self) -> None:
        self.core.close()

    def restart(self) -> None:
        self.core.close()
        self.core = self._open()

    def import_codes(
        self, request_id: str | list[str], codes: list[str] | None = None
    ) -> dict:
        """经正式导入入口发布一份 CSV；兼容 ``(请求名, 代码)`` 与 ``(代码)`` 两种写法。"""
        if codes is None:
            codes = request_id if isinstance(request_id, list) else []
            request_id = f"import-{self._request}"
        self._request += 1
        content = "代码\n" + "".join(f"{code}\n" for code in codes)
        staging_id = stage(self.core, content)
        return self.core.execute(
            str(request_id),
            "web-panel",
            {
                "name": "import.submit",
                "input": {"sources": [{"kind": "csv", "name": f"imp-{self._request}.csv", "stagingId": staging_id}]},
            },
        )

    def queue(self, **payload) -> dict:
        return self.core.read("candidate.queue", payload)

    def detail(self, candidate_id: str) -> dict:
        return self.core.read("candidate.detail", {"candidateId": candidate_id})

    def execute(
        self, name: str, input: dict, request_id: str | None = None, *, context: dict | None = None
    ) -> dict:
        return self.core.execute(
            request_id or f"{name}-{uuid.uuid4().hex[:8]}",
            "web-panel",
            {"name": name, "input": input},
            context,
        )

    def command(
        self, name: str, input: dict, request_id: str | None = None, *, context: dict | None = None
    ) -> dict:
        return self.execute(name, input, request_id, context=context)["result"]

    def act(self, action: str, *items: dict, request_id: str | None = None, mode: str | None = None) -> dict:
        """单股与批量动作；默认按条目数推断入口（单股决定才自动前进，Q35）。"""
        return self.command(
            "candidate.act",
            {"action": action, "mode": mode or ("single" if len(items) == 1 else "batch"), "items": list(items)},
            request_id,
        )

    def item(self, candidate_id: str, expected_revision: int | None = None) -> dict:
        return {
            "candidateId": candidate_id,
            "expectedRevision": self.detail(candidate_id)["revision"] if expected_revision is None else expected_revision,
        }

    def view(self, candidate_id: str, queue: dict | None = None) -> dict:
        latest = queue or self.queue()
        return self.command(
            "candidate.view",
            {"candidateId": candidate_id, "expectedRevision": latest["navigationRevision"]},
        )

    def navigate(self, direction: str, queue: dict | None = None, *, mark_viewed: bool = True) -> dict:
        """模拟界面导航：测试默认按卡片视图（打开详情）标记已查看。"""
        latest = queue or self.queue()
        return self.command(
            "candidate.navigate",
            {
                "direction": direction,
                "expectedCursor": latest["position"] - 1 if latest["position"] else -1,
                "expectedRevision": latest["navigationRevision"],
                "markViewed": mark_viewed,
            },
        )

    def filter(self, **payload) -> dict:
        return self.command("candidate.filter", payload)

    def start(self) -> dict:
        return self.command("candidate.start", {})

    def round_(self, action: str) -> dict:
        return self.command("candidate.round", {"action": action})

    def create_group(self, name: str = "组一") -> dict:
        return self.command("observation.group.create", {"name": name})["group"]

    def group_revisions(self, *group_ids: str) -> list[dict]:
        wanted = set(group_ids)
        return [
            {"groupId": row["groupId"], "revision": row["revision"]}
            for row in self.core.read("observation.groups")["groups"]
            if row["groupId"] in wanted
        ]

    def observe(self, candidate_id: str, group_ids: list[str], *, revision: int | None = None) -> dict:
        return self.command(
            "observation.observe",
            {
                "candidateId": candidate_id,
                "groupIds": group_ids,
                "expectedRevision": self.detail(candidate_id)["revision"] if revision is None else revision,
                "expectedGroups": self.group_revisions(*group_ids),
            },
        )

    def leave(self, candidate_id: str, group_ids: list[str], *, revision: int | None = None) -> dict:
        detail = self.detail(candidate_id)
        union = set(group_ids) | set(detail["groupIds"])
        return self.command(
            "observation.leave",
            {
                "candidateId": candidate_id,
                "groupIds": group_ids,
                "expectedRevision": detail["revision"] if revision is None else revision,
                "expectedGroups": self.group_revisions(*union),
            },
        )

    def codes(self, payload: dict) -> list[str]:
        return [row["code"] for row in payload["items"]]


class DefaultQueueTest(ClassificationTestBase):
    def test_complete_queue_keeps_decisions_when_next_day_reopens_members(self) -> None:
        self.import_codes(["000001", "000002"])
        self.queue()
        self.act("dismiss", self.item("000001.SZ"), self.item("000002.SZ"))
        self.clock.advance(days=1)
        self.import_codes(["000001", "000004"])
        old = self.queue(limit=1)
        self.assertTrue(old["finished"])
        self.assertEqual(old["summary"]["queue"]["unprocessed"], 0)
        self.assertEqual(old["counts"]["dismissed"], 2)
        self.assertEqual(old["items"][0]["state"], "dismissed")
        self.assertEqual(old["current"]["state"], "dismissed")
        self.assertEqual(old["latestImportTotal"], 2)
        self.assertEqual(self.detail("000001.SZ")["state"], "pending")
        self.assertEqual(self.navigate("next")["tail"]["kind"], "done")
        self.restart()
        self.assertTrue(self.queue()["finished"])
        latest = self.start()
        self.assertEqual(self.codes(latest), ["000001", "000004"])
        self.assertEqual(latest["counts"]["pending"], 2)
        self.assertFalse(latest["finished"])

    def test_explicit_reclassify_releases_only_the_selected_old_result(self) -> None:
        self.import_codes(["000001", "000002"])
        self.queue()
        self.act("dismiss", self.item("000001.SZ"), self.item("000002.SZ"))
        self.clock.advance(days=1)
        self.import_codes(["000001", "000002"])
        item = self.item("000001.SZ")
        result = self.act("reclassify", item)
        self.assertEqual(result["succeeded"], 1)
        self.assertEqual(self.queue()["counts"]["pending"], 1)
        self.assertEqual(self.item("000001.SZ"), item)

    def test_unfinished_queue_keeps_reopened_members_pending(self) -> None:
        self.import_codes(["000001", "000002"])
        self.queue()
        self.act("dismiss", self.item("000001.SZ"))
        self.act("later", self.item("000002.SZ"), mode="batch")
        self.clock.advance(days=1)
        self.import_codes(["000001", "000004"])
        old = self.queue()
        self.assertFalse(old["finished"])
        self.assertEqual(old["summary"]["queue"]["unprocessed"], 2)
        self.assertEqual(old["counts"]["later"], 1)
        self.assertEqual(old["counts"]["pending"], 1)

    def test_legacy_queue_recovers_completion_without_history_checkpoint(self) -> None:
        self.import_codes(["000001", "000002"])
        self.queue()
        self.act("dismiss", self.item("000001.SZ"), self.item("000002.SZ"))
        with self.core.storage.transaction() as conn:
            conn.execute("UPDATE classification_view SET queue_json = json_remove(queue_json, '$.historyId')")
        self.clock.advance(days=1)
        self.import_codes(["000001"])
        self.clock.advance(days=1)
        self.import_codes(["000002"])
        self.assertEqual(self.queue()["summary"]["queue"]["dismissed"], 2)
        self.assertEqual(self.start()["counts"]["pending"], 1)

    def test_default_queue_uses_only_the_latest_import_day(self) -> None:
        self.import_codes(["000001", "600000"])
        self.clock.advance(days=1)
        self.import_codes(["600519", "300750"])
        queue = self.queue()
        # 同批按股票代码升序（字符串比较，创业板代码在前）。
        self.assertEqual(self.codes(queue), ["300750", "600519"])
        self.assertEqual(queue["latestImportDate"], "2026-11-17")
        self.assertEqual(queue["latestImportTotal"], 2)
        self.assertEqual(queue["position"], 1)
        # Q12：新建队列所有成员均为未查看，打开详情才标记。
        self.assertFalse(queue["items"][0]["viewed"])
        self.assertFalse(queue["items"][1]["viewed"])
        self.assertEqual(queue["counts"]["viewed"], 0)

    def test_default_queue_orders_by_first_selection_batch_desc_then_code(self) -> None:
        # Q43：上午 A、B、C；下午 C、D、E；晚上 F、G。
        self.import_codes(["000002", "000004", "000006"])
        self.clock.advance(minutes=5)
        self.import_codes(["000006", "000008", "000001"])
        self.clock.advance(minutes=5)
        self.import_codes(["600000", "600519"])
        queue = self.queue()
        self.assertEqual(
            self.codes(queue),
            ["600000", "600519", "000001", "000008", "000002", "000004", "000006"],
        )
        self.assertEqual(queue["position"], 1)
        # 同日重复入选的 000006 仍按上午批次排序。
        self.assertEqual(queue["items"][-1]["code"], "000006")

    def test_import_does_not_replace_or_extend_the_current_queue(self) -> None:
        self.import_codes(["000001", "600000"])
        first = self.queue()
        self.view("600000.SH", first)
        self.clock.advance(days=1)
        self.import_codes(["600519", "300750"])
        queue = self.queue()
        self.assertEqual(self.codes(queue), ["000001", "600000"])
        self.assertEqual(queue["position"], 2)
        self.assertEqual(queue["latestImportDate"], "2026-11-17")
        self.assertEqual(queue["latestImportTotal"], 2)

    def test_first_read_reports_uninitialized_queue_and_start_keeps_it(self) -> None:
        # Q21：没有已建立的工作队列时，导入页据 initialized=false 直接生成最新队列。
        self.import_codes(["000001", "600000"])
        first = self.queue()
        self.assertFalse(first["initialized"])
        self.assertEqual(first["queueTotal"], 2)
        self.assertTrue(self.queue()["initialized"])
        started = self.start()
        self.assertTrue(started["initialized"])
        self.assertEqual(self.codes(started), ["000001", "600000"])

    def test_start_latest_clears_conditions_and_positions_first(self) -> None:
        self.import_codes(["000001", "600000"])
        self.clock.advance(days=1)
        self.import_codes(["600519", "300750"])
        # 先落入一个非默认条件（只看观察组，结果为空）。
        self.filter(filters={"observation": "member"})
        self.assertIsNone(self.queue()["position"])
        started = self.start()
        self.assertEqual(started["filters"]["states"], ["pending", "later", "observed", "dismissed", "cleared"])
        self.assertEqual(started["filters"]["observation"], "all")
        self.assertEqual(started["position"], 1)
        self.assertEqual(self.codes(started), ["300750", "600519"])
        self.assertIsNone(started["previousRound"])

    def test_first_upgrade_converts_skipped_once_and_drops_the_old_browse_state(self) -> None:
        # E1 / Q14 / Q45：旧「已跳过」按观察关系转换一次，旧浏览状态不带入新队列。
        self.import_codes(["000001", "600000"])
        group = self.create_group()
        self.observe("000001.SZ", [group["groupId"]])
        with self.core.storage.transaction() as conn:
            conn.execute("UPDATE candidates SET state = 'skipped' WHERE candidate_id = '000001.SZ'")
            conn.execute("UPDATE candidates SET state = 'skipped' WHERE candidate_id = '600000.SH'")
            conn.execute("UPDATE schema_meta SET version = 30")
        self.restart()
        queue = self.queue()
        states = {row["candidateId"]: row["state"] for row in queue["items"]}
        self.assertEqual(states, {"000001.SZ": "observed", "600000.SH": "dismissed"})
        self.assertEqual(self.detail("000001.SZ")["groups"][0]["groupId"], group["groupId"])
        # 再次启动不会重复迁移，也不会把处理记录改写成新状态。
        self.restart()
        again = {row["candidateId"]: row["state"] for row in self.queue()["items"]}
        self.assertEqual(again, states)


class ViewAndNavigateTest(ClassificationTestBase):
    def test_view_positions_and_marks_viewed(self) -> None:
        self.import_codes(["000001", "600000", "600519", "300750"])
        queue = self.queue()
        self.assertEqual(self.codes(queue), ["000001", "300750", "600000", "600519"])
        self.assertEqual(queue["position"], 1)
        viewed = self.view("600519.SH", queue)
        self.assertEqual(viewed["position"], 4)
        self.assertEqual(viewed["current"]["candidateId"], "600519.SH")
        self.assertEqual(
            {row["candidateId"]: row["viewed"] for row in viewed["items"]},
            {"000001.SZ": False, "300750.SZ": False, "600000.SH": False, "600519.SH": True},
        )
        back = self.navigate("previous", viewed)
        self.assertEqual(back["position"], 3)
        self.assertEqual(back["current"]["candidateId"], "600000.SH")
        self.assertTrue(back["items"][2]["viewed"])
        forward = self.navigate("next", back)
        self.assertEqual(forward["position"], 4)
        # 列表视图只换位置、不打开详情：标记不变（Q12）。
        unmarked = self.navigate("previous", forward, mark_viewed=False)
        self.assertEqual(unmarked["position"], 3)
        self.assertEqual(unmarked["counts"]["viewed"], 2)

    def test_navigate_and_view_compact_receipt_matches_full_read(self) -> None:
        # 05c 性能回执：compact 只省掉 items，其余位置/计数/摘要必须与完整读取一致。
        self.import_codes(["000001", "600000", "600519", "300750"])
        queue = self.queue()
        advanced = self.command("candidate.navigate", {
            "direction": "next", "expectedCursor": queue["position"] - 1,
            "expectedRevision": queue["navigationRevision"], "markViewed": True, "compact": True,
        })
        self.assertTrue(advanced["compact"])
        self.assertEqual(advanced["items"], [])
        full = self.queue()
        for key in full.keys() - {"items", "limit"}:
            self.assertEqual(advanced.get(key), full.get(key), key)
        located = self.command("candidate.view", {
            "candidateId": "600519.SH", "expectedRevision": full["navigationRevision"], "compact": True,
        })
        self.assertTrue(located["compact"])
        self.assertEqual(located["items"], [])
        full = self.queue()
        for key in full.keys() - {"items", "limit"}:
            self.assertEqual(located.get(key), full.get(key), key)
        # 迟到导航（compact）只回报真实位置，不前进。
        stale = self.command("candidate.navigate", {
            "direction": "next", "expectedCursor": full["position"] - 2,
            "expectedRevision": full["navigationRevision"] - 1, "compact": True,
        })
        self.assertTrue(stale["compact"])
        self.assertFalse(stale["moved"])
        self.assertEqual(stale["position"], full["position"])

    def test_navigation_moves_one_row_and_does_not_skip_viewed(self) -> None:
        # Q1：先看 A，正式定位 D，从 D 回退到 C，再前进到 E，即使 C/E 已浏览过。
        self.import_codes(["000001", "000002", "000004", "000006", "000008"])
        queue = self.view("000001.SZ")
        queue = self.view("000006.SZ", queue)
        self.assertEqual(queue["position"], 4)
        back = self.navigate("previous", queue)
        self.assertEqual(back["current"]["candidateId"], "000004.SZ")
        forward = self.navigate("next", back)
        self.assertEqual(forward["current"]["candidateId"], "000006.SZ")
        end = self.navigate("next", forward)
        self.assertEqual(end["current"]["candidateId"], "000008.SZ")

    def test_navigation_stops_at_both_ends_without_wrapping(self) -> None:
        self.import_codes(["000001", "600000"])
        queue = self.queue()
        first = self.navigate("previous", queue)
        self.assertFalse(first["moved"])
        self.assertEqual(first["position"], 1)
        last = self.view("600000.SH", first)
        beyond = self.navigate("next", last)
        self.assertFalse(beyond["moved"])
        self.assertEqual(beyond["position"], 2)

    def test_a_late_navigation_does_not_advance_twice(self) -> None:
        self.import_codes(["000001", "600000", "600519"])
        queue = self.queue()
        forward = self.navigate("next", queue)
        self.assertEqual(forward["position"], 2)
        stale = self.navigate("next", queue)
        self.assertFalse(stale["moved"])
        self.assertEqual(stale["position"], 2)

    def test_view_outside_the_queue_is_rejected(self) -> None:
        # Q46：队列外证券不能假装在队列里定位。
        self.import_codes(["300750"])
        self.clock.advance(days=1)
        self.import_codes(["000001"])
        with self.assertRaises(CoreError) as caught:
            self.view("300750.SZ")
        self.assertEqual(caught.exception.code, "not-found")

    def test_restart_restores_position_and_viewed_marks(self) -> None:
        self.import_codes(["000001", "600000", "600519", "300750"])
        queue = self.view("600519.SH")
        self.restart()
        restored = self.queue()
        self.assertEqual(restored["position"], 4)
        self.assertEqual(restored["current"]["candidateId"], "600519.SH")
        self.assertEqual(restored["counts"]["viewed"], 1)

    def test_each_host_profile_keeps_its_own_queue(self) -> None:
        self.import_codes(["000001", "600000", "600519"])
        web = {"hostKey": "web"}
        window = {"hostKey": "desktop"}
        self.assertEqual(self.core.read("candidate.queue", {}, web)["position"], 1)
        other = self.core.execute(
            "navigate-desktop",
            "web-panel",
            {
                "name": "candidate.navigate",
                "input": {"direction": "next", "expectedCursor": 0, "expectedRevision": 0},
            },
            window,
        )["result"]
        self.assertEqual(other["position"], 2)
        self.assertEqual(self.core.read("candidate.queue", {}, web)["position"], 1)


class DecisionsTest(ClassificationTestBase):
    def test_card_decision_marks_next_in_receipt_and_replay_only_once(self) -> None:
        self.import_codes(["000001", "000002", "000004"])
        first = self.view("000001.SZ")
        payload = {"action": "later", "mode": "single", "markViewed": True, "items": [self.item("000001.SZ")]}
        result = self.command("candidate.act", payload, "card-decision")
        q = result["queue"]
        self.assertEqual(q["navigationRevision"], first["navigationRevision"] + 1)
        self.assertTrue(q["current"]["viewed"])
        self.assertTrue(q["items"][1]["viewed"])
        self.assertEqual(q["counts"]["viewed"], 2)
        self.assertEqual(self.command("candidate.act", payload, "card-decision"), result)
        self.assertEqual(self.queue()["position"], 2)
        self.assertTrue(self.detail("000002.SZ")["viewed"])
        self.assertFalse(self.detail("000004.SZ")["viewed"])

    def test_view_flag_requires_successful_single_advance(self) -> None:
        self.import_codes(["000001", "000002", "000004"])
        for mode, item in [
            ("single", self.item("000001.SZ", 99)),
            ("single", self.item("000004.SZ")),
            ("batch", self.item("000001.SZ")),
        ]:
            result = self.command("candidate.act", {
                "action": "later", "mode": mode, "items": [item], "markViewed": True,
            })
            self.assertIsNone(result["advance"])
            self.assertEqual(result["queue"]["counts"]["viewed"], 0)
        # 列表操作不声明 markViewed，虽然前进但不打开详情。
        self.assertFalse(self.act("dismiss", self.item("000001.SZ"))["queue"]["current"]["viewed"])

    def test_mark_on_auto_round_but_not_when_staying_at_tail(self) -> None:
        self.import_codes(["000001", "000002"])
        self.act("later", self.item("000001.SZ"))
        def decide(action):
            return self.command("candidate.act", {
                "action": action, "mode": "single", "items": [self.item("000002.SZ")], "markViewed": True,
            })
        stayed = decide("later")
        self.assertEqual(stayed["advance"]["kind"], "continue")
        self.assertFalse(stayed["queue"]["current"]["viewed"])
        advanced = decide("dismiss")
        self.assertEqual(advanced["advance"]["kind"], "round")
        self.assertTrue(advanced["queue"]["current"]["viewed"])
        self.assertEqual(advanced["queue"]["current"]["candidateId"], "000001.SZ")

    def test_current_decision_advances_one_even_if_neighbour_is_classified(self) -> None:
        self.import_codes(["000001", "000002", "000004", "000006"])
        # C（000004）先被归类；当前股 B 决定后仍只前进一位到 C。
        self.act("dismiss", self.item("000004.SZ"))
        queue = self.view("000002.SZ")
        decided = self.act("later", self.item("000002.SZ"))
        self.assertEqual(decided["advance"], {"kind": "next"})
        self.assertEqual(decided["queue"]["current"]["candidateId"], "000004.SZ")
        self.assertEqual(decided["queue"]["position"], 3)
        self.assertEqual(decided["results"][0]["state"], "later")
        self.assertEqual(self.detail("000004.SZ")["state"], "dismissed")

    def test_non_current_action_does_not_move_or_mark_viewed(self) -> None:
        self.import_codes(["000001", "000002", "000004", "000006"])
        queue = self.view("000004.SZ")
        acted = self.act("later", self.item("000006.SZ"))
        self.assertIsNone(acted["advance"])
        self.assertEqual(acted["queue"]["position"], 3)
        self.assertEqual(acted["queue"]["current"]["candidateId"], "000004.SZ")
        row = next(row for row in acted["queue"]["items"] if row["candidateId"] == "000006.SZ")
        self.assertFalse(row["viewed"])

    def test_reclassify_restores_pending_without_advancing(self) -> None:
        self.import_codes(["000001", "000002", "000004"])
        self.act("dismiss", self.item("000002.SZ"))
        queue = self.view("000002.SZ")
        self.assertEqual(queue["current"]["state"], "dismissed")
        restored = self.act("reclassify", self.item("000002.SZ"))
        self.assertIsNone(restored["advance"])
        self.assertEqual(restored["queue"]["position"], 2)
        self.assertEqual(restored["results"][0]["state"], "pending")

    def test_skip_is_no_longer_an_action(self) -> None:
        self.import_codes(["000001"])
        with self.assertRaises(CoreError) as caught:
            self.act("skip", self.item("000001.SZ"))
        self.assertEqual(caught.exception.code, "invalid-input")

    def test_dismiss_requires_leaving_the_observation_group(self) -> None:
        self.import_codes(["000001", "000002"])
        group = self.create_group()
        self.observe("000001.SZ", [group["groupId"]])
        blocked = self.act("dismiss", self.item("000001.SZ"))
        self.assertEqual(blocked["results"][0]["error"]["code"], "state-conflict")
        self.assertEqual(self.detail("000001.SZ")["state"], "observed")

    def test_observation_decision_completes_and_advances_the_current_stock(self) -> None:
        # Q4：同一只已在观察组的待归类股票，点「保留观察」完成本次归类并前进。
        self.import_codes(["000001", "000002", "000004"])
        group = self.create_group()
        self.act("later", self.item("000001.SZ"))
        queue = self.queue()
        self.assertEqual(queue["current"]["candidateId"], "000002.SZ")
        kept = self.observe("000002.SZ", [group["groupId"]])
        self.assertEqual(kept["state"], "observed")
        self.assertEqual(kept["queue"]["position"], 3)
        self.assertEqual(kept["queue"]["current"]["candidateId"], "000004.SZ")
        self.assertEqual(kept["groups"][0]["groupId"], group["groupId"])

    def test_leave_keeps_observation_while_groups_remain_and_dismisses_on_last(self) -> None:
        # Q14/Q17：移出后仍属于其他组 → 已观察；移出全部组 → 暂不关注。
        self.import_codes(["000001", "000002"])
        first = self.create_group("甲组")
        second = self.create_group("乙组")
        self.observe("000001.SZ", [first["groupId"], second["groupId"]])
        kept = self.leave("000001.SZ", [first["groupId"]])
        self.assertEqual(kept["state"], "observed")
        self.assertEqual(kept["groupIds"], [second["groupId"]])
        left = self.leave("000001.SZ", [second["groupId"]])
        self.assertEqual(left["state"], "dismissed")
        self.assertEqual(left["groupIds"], [])

    def test_later_keeps_the_queue_position_and_is_filterable(self) -> None:
        self.import_codes(["000001", "000002", "000004"])
        queue = self.queue()
        self.assertEqual(queue["position"], 1)
        acted = self.act("later", self.item("000001.SZ"))
        self.assertEqual(acted["queue"]["current"]["candidateId"], "000002.SZ")
        self.assertEqual(acted["queue"]["position"], 2)
        kept = self.view("000001.SZ", acted["queue"])
        self.assertEqual(kept["position"], 1)
        filtered = self.filter(filters={"states": ["later"]})
        self.assertEqual(self.codes(filtered), ["000001"])
        self.assertEqual(filtered["position"], 1)

    def test_batch_actions_do_not_advance_and_report_each_stock(self) -> None:
        self.import_codes(["000001", "000002", "000004", "000006"])
        queue = self.view("000002.SZ")
        later = self.act("later", self.item("000001.SZ"), self.item("000002.SZ"), self.item("000004.SZ"))
        self.assertEqual((later["succeeded"], later["failed"]), (3, 0))
        self.assertIsNone(later["advance"])
        self.assertEqual(later["queue"]["position"], 2)
        self.assertEqual(later["queue"]["current"]["candidateId"], "000002.SZ")
        cleared = self.act("clear", self.item("000004.SZ"), self.item("000006.SZ"))
        self.assertEqual(cleared["succeeded"], 2)
        blocked = self.act("clear", self.item("000004.SZ"))
        self.assertEqual(blocked["results"][0]["error"]["code"], "state-conflict")
        restored = self.act("reclassify", self.item("000004.SZ"))
        self.assertEqual(restored["results"][0]["state"], "pending")
        self.assertIsNone(restored["advance"])

    def test_batch_of_one_does_not_advance(self) -> None:
        # Q31/Q35：是否自动前进由入口决定；批量里只有一只也不改位置。
        self.import_codes(["000001", "000002", "000004"])
        queue = self.view("000002.SZ")
        acted = self.act("later", self.item("000002.SZ"), mode="batch")
        self.assertIsNone(acted["advance"])
        self.assertEqual(acted["queue"]["position"], 2)
        self.assertEqual(acted["queue"]["current"]["candidateId"], "000002.SZ")
        self.assertEqual(acted["results"][0]["state"], "later")
        # 同一只通过单股入口提交时才前进。
        single = self.act("later", self.item("000002.SZ"), mode="single")
        self.assertEqual(single["advance"], {"kind": "next"})
        self.assertEqual(single["queue"]["position"], 3)

    def test_act_replay_returns_the_saved_receipt(self) -> None:
        self.import_codes(["000001", "600000"])
        items = [{"candidateId": "000001.SZ", "expectedRevision": 0}]
        first = self.act("later", *items, request_id="act-replay")
        replay = self.act("later", *items, request_id="act-replay")
        self.assertEqual(first, replay)
        with self.assertRaises(CoreError) as caught:
            self.act("dismiss", *items, request_id="act-replay")
        self.assertEqual(caught.exception.code, "request-conflict")

    def test_partial_failure_keeps_successes_and_retry_only_retries_failures(self) -> None:
        self.import_codes(["000001", "000002", "000004"])
        self.act("later", self.item("000002.SZ"))
        outcome = self.act(
            "later",
            self.item("000001.SZ"),
            {"candidateId": "000002.SZ", "expectedRevision": 0},
        )
        self.assertEqual((outcome["succeeded"], outcome["failed"]), (1, 1))
        self.assertEqual(outcome["results"][1]["error"]["code"], "state-conflict")
        self.assertEqual(self.detail("000001.SZ")["state"], "later")
        self.assertEqual(self.detail("000002.SZ")["state"], "later")
        retry = self.act("later", self.item("000002.SZ"))
        self.assertEqual(retry["succeeded"], 1)


class FilterTest(ClassificationTestBase):
    def prepare(self) -> None:
        """day1：000001 待决定、000002 已观察、000004 稍后处理；day2：000006 已清理。"""
        self.import_codes(["000001", "000002", "000004"])
        group = self.create_group()
        self.observe("000002.SZ", [group["groupId"]])
        self.act("later", self.item("000004.SZ"))
        self.clock.advance(days=1)
        self.import_codes(["000006"])
        self.act("clear", self.item("000006.SZ"))
        self.start()
        self.clock.advance(days=1)

    def test_states_union_and_observation_intersection(self) -> None:
        self.prepare()
        # 默认日只有 day2 的 000006，已清理 → 待归类筛选为空。
        empty = self.filter(filters={"states": ["pending", "later"]})
        self.assertEqual(empty["total"], 0)
        self.assertIsNone(empty["current"])
        whole = self.filter(filters={"library": True, "states": ["pending", "later"]})
        self.assertEqual(self.codes(whole), ["000001", "000004"])
        observed = self.filter(filters={"library": True, "states": ["observed"]})
        self.assertEqual(self.codes(observed), ["000002"])
        later_or_pending = self.filter(filters={"library": True, "states": ["later"]})
        self.assertEqual(self.codes(later_or_pending), ["000004"])

    def test_import_date_range_and_observation_filters_intersect_states(self) -> None:
        self.prepare()
        day_one = self.filter(filters={"importDate": "2026-11-16", "states": ["pending", "later"]})
        self.assertEqual(self.codes(day_one), ["000001", "000004"])
        day_two = self.filter(filters={"importDate": "2026-11-17", "states": ["cleared"]})
        self.assertEqual(self.codes(day_two), ["000006"])
        member = self.filter(filters={"library": True, "observation": "member"})
        self.assertEqual(self.codes(member), ["000002"])
        nonmember = self.filter(filters={"library": True, "observation": "nonmember", "states": ["pending", "later"]})
        self.assertEqual(self.codes(nonmember), ["000001", "000004"])

    def test_filter_regenerates_from_first_and_resets_viewed_marks(self) -> None:
        self.prepare()
        whole = self.filter(filters={"library": True})
        self.assertEqual(self.codes(whole), ["000006", "000001", "000002", "000004"])
        viewed = self.view("000004.SZ", whole)
        self.assertEqual(viewed["position"], 4)
        regenerated = self.filter(filters={"library": True, "states": ["pending", "later"]})
        self.assertEqual(regenerated["position"], 1)
        self.assertEqual(regenerated["current"]["candidateId"], "000001.SZ")
        # 新队列清空上一队列的查看标记（Q11/Q12）。
        self.assertEqual(regenerated["counts"]["viewed"], 0)

    def test_empty_filter_result_clears_the_current_stock(self) -> None:
        self.prepare()
        empty = self.filter(filters={"states": ["observed"], "importDate": "2026-11-17"})
        self.assertIsNone(empty["current"])
        self.assertIsNone(empty["position"])
        self.assertEqual(empty["total"], 0)

    def test_search_stays_inside_the_queue_and_keeps_the_position(self) -> None:
        self.prepare()
        queue = self.filter(filters={"library": True})
        queue = self.view("000004.SZ", queue)
        hit = self.filter(search="000001")
        self.assertEqual(self.codes(hit), ["000001"])
        self.assertEqual(hit["total"], 1)
        self.assertEqual(hit["position"], queue["position"])
        self.assertEqual(hit["current"]["candidateId"], "000004.SZ")
        self.assertFalse(hit["inFilter"])
        miss = self.filter(search="300750")
        self.assertEqual(miss["total"], 0)
        self.assertEqual(miss["position"], queue["position"])
        cleared = self.filter(search="")
        self.assertEqual(cleared["position"], queue["position"])
        self.assertEqual(len(cleared["items"]), 4)

    def test_clear_search_restores_origin_after_opening_results_and_restart(self) -> None:
        self.prepare()
        self.filter(filters={"library": True})
        origin = self.view("000004.SZ")
        hit = self.filter(search="000001")
        self.assertNotEqual(hit["selectionRevision"], origin["selectionRevision"])
        opened = self.view("000001.SZ")
        self.assertEqual(opened["selectionRevision"], hit["selectionRevision"])
        self.filter(search="000002")
        self.restart()
        restored = self.filter(search="")
        self.assertEqual(restored["current"]["candidateId"], "000004.SZ")
        self.assertEqual(restored["position"], origin["position"])
        self.assertEqual(self.codes(restored), self.codes(origin))
        self.assertNotEqual(restored["selectionRevision"], hit["selectionRevision"])

    def test_search_does_not_replace_the_previous_round(self) -> None:
        self.prepare()
        queue = self.filter(filters={"library": True, "states": ["pending", "later"]})
        self.view("000001.SZ", queue)
        self.act("later", self.item("000001.SZ"))
        self.assertEqual(self.queue()["position"], 2)
        self.act("dismiss", self.item("000004.SZ"))
        previous = self.queue()["previousRound"]
        self.assertEqual(previous["total"], 2)
        searched = self.filter(search="000002")
        self.assertEqual(searched["total"], 0)
        self.assertEqual(searched["previousRound"], previous)
        self.assertEqual(searched["view"], "current")

    def test_sort_change_regenerates_and_clears_the_previous_round(self) -> None:
        self.prepare()
        queue = self.filter(filters={"library": True, "states": ["pending", "later"]})
        self.view("000001.SZ", queue)
        self.act("later", self.item("000001.SZ"))
        self.act("dismiss", self.item("000004.SZ"))
        self.assertEqual(self.queue()["previousRound"]["total"], 2)
        sorted_ = self.filter(sort={"column": "code", "direction": "desc"})
        self.assertIsNone(sorted_["previousRound"])
        # 000004 已在第一轮完成归类，新的整库待归类队列只剩 000001。
        self.assertEqual(self.codes(sorted_), ["000001"])
        self.assertEqual(sorted_["position"], 1)

    def test_filter_patch_preserves_other_conditions(self) -> None:
        self.prepare()
        first = self.filter(filters={"library": True, "states": ["pending", "later"]})
        self.assertEqual(self.codes(first), ["000001", "000004"])
        patched = self.filter(filterPatch={"states": ["later"]})
        self.assertEqual(self.codes(patched), ["000004"])
        self.assertTrue(patched["filters"]["library"])


class SummaryTest(ClassificationTestBase):
    def test_queue_counts_split_pending_by_viewed_and_backlog_uses_yesterday(self) -> None:
        self.import_codes(["000001", "000002", "000004"])
        group = self.create_group()
        self.observe("000002.SZ", [group["groupId"]])
        self.act("later", self.item("000004.SZ"))
        queue = self.view("000004.SZ")
        summary = self.queue()["summary"]
        self.assertEqual(summary["queue"]["total"], 3)
        self.assertEqual(summary["queue"]["pending"], 1)
        self.assertEqual(summary["queue"]["later"], 1)
        self.assertEqual(summary["queue"]["observed"], 1)
        self.assertEqual(summary["queue"]["viewed"], 1)
        self.assertEqual(summary["queue"]["pendingViewed"], 0)
        self.assertEqual(summary["queue"]["pendingUnviewed"], 1)
        self.assertEqual(summary["queue"]["progress"], round(1 / 3, 4))
        # 今天（导入同一天）还不算历史积压。
        self.assertEqual(summary["backlog"]["total"], 0)
        self.clock.advance(days=1)
        backlog = self.queue()["summary"]["backlog"]
        self.assertEqual((backlog["total"], backlog["pending"], backlog["later"]), (2, 1, 1))
        self.assertFalse(backlog["warn"])

    def test_backlog_warning_clears_after_one_decision(self) -> None:
        # Q10：全库历史积压 101 只时红底，完成 1 只后降为 100 并解除警示。
        yesterday = "2026-11-15"
        with self.core.storage.transaction() as conn:
            for index in range(101):
                security_id = f"9{index:05d}.SZ"
                conn.execute(
                    "INSERT INTO candidates (candidate_id, security_id, state, queue_order, first_seen_at)"
                    " VALUES (?, ?, 'pending', ?, ?)",
                    (security_id, security_id, index + 1, "2026-11-15T01:00:00.000Z"),
                )
                conn.execute(
                    "INSERT INTO daily_selections (security_id, import_date, batch_id, created_at)"
                    " VALUES (?, ?, 'synthetic', ?)",
                    (security_id, yesterday, "2026-11-15T01:00:00.000Z"),
                )
        backlog = self.queue()["summary"]["backlog"]
        self.assertEqual(backlog["total"], 101)
        self.assertTrue(backlog["warn"])
        self.act("dismiss", {"candidateId": "900000.SZ", "expectedRevision": 0})
        shrunk = self.queue()["summary"]["backlog"]
        self.assertEqual(shrunk["total"], 100)
        self.assertFalse(shrunk["warn"])

    def test_a_stock_reselected_today_is_not_historical_backlog(self) -> None:
        self.import_codes(["000001", "000002"])
        self.clock.advance(days=1)
        self.import_codes(["000001"])
        backlog = self.queue()["summary"]["backlog"]
        self.assertEqual(backlog["total"], 1)
        self.assertEqual(backlog["pending"], 1)
        self.assertEqual(self.codes(self.queue()), ["000001"])

    def test_backlog_entry_replaces_the_queue_with_earliest_first(self) -> None:
        self.import_codes(["000002"])
        self.clock.advance(days=1)
        self.import_codes(["000001"])
        self.clock.advance(days=1)
        entry = self.filter(
            filters={"states": ["pending", "later"], "library": True, "backlog": True},
            sort={"column": "lastSelectedOn", "direction": "asc"},
            search="",
        )
        self.assertEqual(self.codes(entry), ["000002", "000001"])
        self.assertEqual(entry["position"], 1)
        self.assertTrue(entry["filters"]["library"])
        self.assertTrue(entry["filters"]["backlog"])

    def test_backlog_scope_excludes_today_and_matches_the_summary(self) -> None:
        # Q10：历史积压只含最近一次有效入选早于今天的待归类证券。
        self.import_codes(["000001", "000002"])
        self.clock.advance(days=1)
        self.import_codes(["000001"])
        backlog = self.queue()["summary"]["backlog"]
        self.assertEqual((backlog["total"], backlog["pending"]), (1, 1))
        entry = self.filter(
            filters={"states": ["pending", "later"], "library": True, "backlog": True},
            sort={"column": "lastSelectedOn", "direction": "asc"},
            search="",
        )
        self.assertEqual(self.codes(entry), ["000002"], "今日再次入选的 000001 不计入积压")
        self.assertEqual(entry["counts"]["total"], backlog["total"])
        self.assertEqual(entry["summary"]["backlog"]["total"], 1)

    def test_repeating_the_backlog_entry_regenerates_members(self) -> None:
        # Q10：再次点击入口按最新状态重新生成队列。
        self.import_codes(["000001", "000002"])
        self.clock.advance(days=1)
        self.clock.advance(days=1)
        filters = {"states": ["pending", "later"], "library": True, "backlog": True}
        entry = self.filter(filters=filters, sort={"column": "lastSelectedOn", "direction": "asc"}, search="")
        self.assertEqual(self.codes(entry), ["000001", "000002"])
        current = entry["current"]["candidateId"]
        self.act("dismiss", self.item(current))
        kept = self.filter(filters=filters, sort={"column": "lastSelectedOn", "direction": "asc"}, search="")
        self.assertEqual(self.codes(kept), ["000001", "000002"], "条件未变时保留原固定成员（Q7）")
        refreshed = self.filter(
            filters=filters, sort={"column": "lastSelectedOn", "direction": "asc"}, search="", refresh=True,
        )
        self.assertEqual(len(refreshed["items"]), 1, "再次点击入口按最新状态重新生成")


class RoundTest(ClassificationTestBase):
    def test_tail_auto_next_round_when_remaining_decreases(self) -> None:
        # Q8/Q25：A 稍后、B 仅浏览、C 和 D 完成 → 自动进入 [A, B] 并定位 A。
        self.import_codes(["000001", "000002", "000004", "000006"])
        first = self.act("later", self.item("000001.SZ"))
        self.assertEqual(first["queue"]["position"], 2)
        viewed = self.navigate("next", first["queue"])
        self.assertEqual(viewed["current"]["candidateId"], "000004.SZ")
        self.act("dismiss", self.item("000004.SZ"))
        tail = self.act("dismiss", self.item("000006.SZ"))
        self.assertEqual(tail["advance"], {"kind": "round", "remaining": 2})
        queue = tail["queue"]
        self.assertEqual(self.codes(queue), ["000001", "000002"])
        self.assertEqual(queue["position"], 1)
        self.assertEqual(queue["current"]["candidateId"], "000001.SZ")
        self.assertEqual(queue["previousRound"]["total"], 4)
        self.assertEqual(queue["previousRound"]["remaining"], 2)
        self.assertEqual(queue["counts"]["unprocessed"], 2)

    def test_tail_without_decrease_offers_continue(self) -> None:
        # Q25：本轮 2 只都标稍后，数量未减少，停在末只并提供「继续处理」。
        self.import_codes(["000001", "000002"])
        self.act("later", self.item("000001.SZ"))
        tail = self.act("later", self.item("000002.SZ"))
        self.assertEqual(tail["advance"], {"kind": "continue", "remaining": 2})
        queue = tail["queue"]
        self.assertEqual(queue["position"], 2)
        self.assertEqual(queue["tail"], {"kind": "continue", "remaining": 2})
        self.assertFalse(queue["finished"])
        continued = self.round_("continue")
        self.assertEqual(self.codes(continued), ["000001", "000002"])
        self.assertEqual(continued["position"], 1)
        self.assertIsNotNone(continued["previousRound"])

    def test_finish_in_middle_preserves_cursor_and_unseen_neighbor(self) -> None:
        self.import_codes(["000001", "000002", "000004"])
        self.view("000002.SZ")
        self.act("dismiss", self.item("000001.SZ"), self.item("000004.SZ"))
        result = self.command("candidate.act", {
            "action": "dismiss", "mode": "single", "markViewed": True, "items": [self.item("000002.SZ")],
        })
        self.assertEqual(result["advance"], {"kind": "done", "remaining": 0})
        self.assertTrue(result["queue"]["finished"])
        self.assertEqual(result["queue"]["counts"]["dismissed"], 3)
        self.assertEqual(self.queue()["position"], 2)
        self.assertFalse(self.detail("000004.SZ")["viewed"])
        self.assertFalse(self.act("reclassify", self.item("000002.SZ"))["queue"]["finished"])

    def test_tail_done_when_the_last_stock_is_classified(self) -> None:
        self.import_codes(["000001"])
        tail = self.act("dismiss", self.item("000001.SZ"))
        self.assertEqual(tail["advance"], {"kind": "done", "remaining": 0})
        self.assertEqual(tail["queue"]["tail"], {"kind": "done", "remaining": 0})
        self.assertTrue(tail["queue"]["finished"])

    def test_processed_tail_shows_next_round(self) -> None:
        # Q26：末只已归类、队列仍有待归类 → 「下一轮（N）」。
        self.import_codes(["000001", "000002"])
        self.act("dismiss", self.item("000002.SZ"))
        queue = self.view("000002.SZ")
        self.assertEqual(queue["tail"], {"kind": "next-round", "remaining": 1})
        next_round = self.round_("next")
        self.assertEqual(self.codes(next_round), ["000001"])
        self.assertEqual(next_round["position"], 1)

    def test_previous_round_switch_restores_members_position_and_marks(self) -> None:
        self.import_codes(["000001", "000002", "000004"])
        self.view("000001.SZ")
        self.navigate("next")
        self.navigate("previous")
        self.act("later", self.item("000001.SZ"))
        self.act("dismiss", self.item("000002.SZ"))
        observed = self.act("dismiss", self.item("000004.SZ"))
        queue = observed["queue"]
        self.assertEqual(self.codes(queue), ["000001"])
        previous = self.round_("previous")
        self.assertEqual(previous["view"], "previous")
        self.assertEqual(self.codes(previous), ["000001", "000002", "000004"])
        self.assertEqual(previous["position"], 3)
        self.assertEqual(previous["counts"]["viewed"], 2)
        self.assertEqual(previous["currentRound"]["total"], 1)
        returned = self.round_("return")
        self.assertEqual(returned["view"], "current")
        self.assertEqual(returned["position"], 1)
        again = self.round_("previous")
        self.assertEqual(again["position"], 3)

    def test_return_appends_stocks_reclassified_during_review_once(self) -> None:
        # Q29/Q30：回看第一轮把 C 重新归类，返回当前轮时只追加一次。
        self.import_codes(["000001", "000002", "000004"])
        self.act("later", self.item("000001.SZ"))
        self.act("dismiss", self.item("000002.SZ"))
        tail = self.act("dismiss", self.item("000004.SZ"))
        self.assertEqual(self.codes(tail["queue"]), ["000001"])
        previous = self.round_("previous")
        self.assertEqual(previous["current"]["candidateId"], "000004.SZ")
        self.act("reclassify", self.item("000004.SZ"))
        returned = self.round_("return")
        self.assertEqual(self.codes(returned), ["000001", "000004"])
        self.assertEqual(returned["position"], 1)
        self.assertEqual(returned["current"]["candidateId"], "000001.SZ")
        # 再次往返不重复追加。
        self.round_("previous")
        second = self.round_("return")
        self.assertEqual(self.codes(second), ["000001", "000004"])

    def test_agent_reclassify_during_review_is_not_appended(self) -> None:
        # Q29 只追加「用户主动重新归类」；Agent 写入（非 web-panel actor）不追加。
        self.import_codes(["000001", "000002", "000004"])
        self.act("later", self.item("000001.SZ"))
        self.act("dismiss", self.item("000002.SZ"))
        self.act("dismiss", self.item("000004.SZ"))
        self.round_("previous")
        self.core.execute(
            "agent-reclassify-during-review",
            "session-agent-1",
            {
                "name": "candidate.act",
                "input": {
                    "action": "reclassify",
                    "mode": "batch",
                    "items": [self.item("000004.SZ")],
                },
            },
        )
        self.assertEqual(self.detail("000004.SZ")["state"], "pending")
        returned = self.round_("return")
        self.assertEqual(self.codes(returned), ["000001"])

    def test_review_advance_rejects_late_view_and_preserves_selection_within_round(self) -> None:
        self.import_codes(["000001", "000002"])
        first = self.view("000001.SZ")
        moved = self.act("later", self.item("000001.SZ"))["queue"]
        self.assertEqual(moved["selectionRevision"], first["selectionRevision"])
        second = self.act("dismiss", self.item("000002.SZ"))["queue"]
        self.assertNotEqual(second["selectionRevision"], first["selectionRevision"])
        self.restart()
        self.assertEqual(self.queue()["selectionRevision"], second["selectionRevision"])
        previous = self.round_("previous")
        self.assertNotEqual(previous["selectionRevision"], second["selectionRevision"])
        old = self.view("000001.SZ")
        advanced = self.act("dismiss", self.item("000001.SZ"))["queue"]
        self.assertEqual(advanced["position"], 2)
        self.assertGreater(advanced["navigationRevision"], old["navigationRevision"])
        with self.assertRaises(CoreError) as caught:
            self.view("000001.SZ", old)
        self.assertEqual(caught.exception.code, "state-conflict")
        self.assertEqual(self.queue()["position"], 2)

    def test_reimport_and_later_during_review_do_not_append(self) -> None:
        self.import_codes(["000001", "000002"])
        self.act("later", self.item("000001.SZ"))
        self.act("dismiss", self.item("000002.SZ"))
        self.round_("previous")
        self.clock.advance(days=1)
        self.import_codes(["000002"])
        self.assertEqual(self.act("later", self.item("000002.SZ"))["succeeded"], 1)
        self.assertEqual(self.codes(self.round_("return")), ["000001"])

    def test_reviewing_the_previous_round_never_starts_a_new_round(self) -> None:
        self.import_codes(["000001", "000002"])
        self.act("later", self.item("000001.SZ"))
        self.act("dismiss", self.item("000002.SZ"))
        previous = self.round_("previous")
        self.assertEqual(previous["current"]["candidateId"], "000002.SZ")
        # 回看期间重新归类并再次决定当前股：仍留在上一轮，不生成新的轮次。
        self.act("reclassify", self.item("000002.SZ"))
        decided = self.act("dismiss", self.item("000002.SZ"))
        self.assertEqual(decided["advance"], {"kind": "previous"})
        self.assertEqual(decided["queue"]["view"], "previous")
        self.assertEqual(self.codes(decided["queue"]), ["000001", "000002"])
        with self.assertRaises(CoreError) as caught:
            self.round_("next")
        self.assertEqual(caught.exception.code, "state-conflict")

    def test_third_round_keeps_only_the_second_round_as_previous(self) -> None:
        self.import_codes(["000001", "000002", "000004", "000006"])
        self.act("later", self.item("000001.SZ"))
        self.act("later", self.item("000002.SZ"))
        self.act("later", self.item("000004.SZ"))
        second = self.act("dismiss", self.item("000006.SZ"))["queue"]
        self.assertEqual(self.codes(second), ["000001", "000002", "000004"])
        self.act("later", self.item("000001.SZ"))
        self.act("later", self.item("000002.SZ"))
        third = self.act("dismiss", self.item("000004.SZ"))["queue"]
        self.assertEqual(self.codes(third), ["000001", "000002"])
        self.assertEqual(third["previousRound"]["total"], 3)
        back = self.round_("previous")
        self.assertEqual(self.codes(back), ["000001", "000002", "000004"])
        with self.assertRaises(CoreError):
            self.round_("previous")

    def test_state_restores_the_round_being_reviewed_after_restart(self) -> None:
        # Q30：退出时正在回看上一轮，重开仍在上一轮原位置。
        self.import_codes(["000001", "000002"])
        self.act("later", self.item("000001.SZ"))
        self.act("dismiss", self.item("000002.SZ"))
        previous = self.round_("previous")
        self.restart()
        restored = self.queue()
        self.assertEqual(restored["view"], "previous")
        self.assertEqual(restored["position"], previous["position"])
        self.assertEqual(self.codes(restored), ["000001", "000002"])
        returned = self.round_("return")
        self.assertEqual(self.codes(returned), ["000001"])


class QueueReadTest(ClassificationTestBase):
    def test_queue_pages_within_the_fixed_members(self) -> None:
        self.import_codes(["000001", "000002", "000004"])
        first = self.queue(limit=2)
        self.assertEqual((first["total"], first["queueTotal"], len(first["items"])), (3, 3, 2))
        second = self.queue(limit=2, offset=2)
        self.assertEqual([row["code"] for row in second["items"]], ["000004"])
        self.assertEqual(second["position"], 1)

    def test_chart_hints_follow_round_across_page_without_navigation_or_writes(self) -> None:
        self.import_codes(["000001", "000002", "000004", "600000"])
        self.filter(sort={"column": "code", "direction": "desc"})
        self.view("000004.SZ")
        before = self.queue(limit=1, offset=1)
        self.assertEqual(before["nextSecurityIds"], ["000002.SZ", "000001.SZ"])
        for security_id in before["nextSecurityIds"]:
            self.core.read("market.series", {
                "securityId": security_id, "period": "day", "adjust": "qfq", "limit": 400,
            })
        self.assertEqual(self.queue(limit=1, offset=1), before)
        self.assertFalse(self.detail("000002.SZ")["viewed"])
        self.assertFalse(self.detail("000001.SZ")["viewed"])

    def test_research_reads_all_candidates_across_pages_without_navigation(self):
        self.import_codes(["000001", "000002", "000004"])
        before = self.queue(limit=10)
        data = {"research": True, "sort": {"column": "code", "direction": "asc"}, "limit": 2}
        first = self.queue(**data)
        last = self.queue(**data, offset=2)
        self.assertEqual(first["total"], 3)
        self.assertEqual([r["code"] for r in first["items"] + last["items"]], ["000001", "000002", "000004"])
        self.assertEqual(self.queue(**data, search="000004")["total"], 1)
        self.assertEqual(self.queue(limit=10)["selectionToken"], before["selectionToken"])

    def test_scoped_read_filters_by_security_without_touching_the_human_queue(self) -> None:
        # Agent 工具按固定交付范围读取：只返回范围内证券，不读写工作队列位置。
        self.import_codes(["000001", "000002", "000004"])
        scoped = self.core.read(
            "candidate.queue",
            {
                "securityIds": ["000001.SZ", "000004.SZ"],
                "states": ["pending"],
                "filters": {"states": ["pending"]},
                "sort": {"column": "code", "direction": "asc"},
                "limit": 10,
                "offset": 0,
            },
        )
        self.assertEqual([row["code"] for row in scoped["items"]], ["000001", "000004"])
        self.assertEqual(scoped["total"], 2)
        self.assertEqual(self.queue(limit=10)["position"], 1)

    def test_detail_exposes_sources_and_selection_dates(self) -> None:
        self.import_codes(["000001", "600000"])
        self.queue(limit=10)
        detail = self.detail("000001.SZ")
        self.assertEqual(detail["firstSelectedOn"], "2026-11-16")
        self.assertEqual(detail["selections"][0]["importDate"], "2026-11-16")
        self.assertEqual(detail["sources"][0]["name"], "imp-1.csv")
        self.assertFalse(detail["viewed"])
        opened = self.view("000001.SZ")
        self.assertTrue(opened["current"]["viewed"])
        self.assertTrue(self.detail("000001.SZ")["viewed"])

    def test_unknown_candidate_is_reported_as_a_business_error(self) -> None:
        with self.assertRaises(CoreError) as caught:
            self.detail("999999.SZ")
        self.assertEqual(caught.exception.code, "not-found")

    def test_selection_token_changes_only_with_business_revisions(self) -> None:
        self.import_codes(["000001", "000002"])
        token = self.queue()["selectionToken"]
        self.assertEqual(self.queue()["selectionToken"], token)
        self.view("000002.SZ")
        self.assertEqual(self.queue()["selectionToken"], token)
        self.act("later", self.item("000002.SZ"))
        self.assertNotEqual(self.queue()["selectionToken"], token)


class ListQuotesTest(ClassificationTestBase):
    def test_list_quotes_sort_missing_values_last(self) -> None:
        self.import_codes(["000001", "600000", "600519"])
        first, latest = date(2026, 11, 13), date(2026, 11, 16)
        with self.core.storage.transaction() as conn:
            market_store.publish(
                conn, security_id="000001.SZ", target=latest, source="fixture",
                fetched_at=latest.isoformat(),
                bars=[
                    Bar("000001.SZ", first, 100, 100, 100, 100, 1),
                    Bar("000001.SZ", latest, 55, 55, 55, 55, 1),
                ],
                factors=[Factor(first, 2), Factor(latest, 1)],
            )
            market_store.publish(
                conn, security_id="600000.SH", target=latest, source="fixture",
                fetched_at=latest.isoformat(),
                bars=[Bar("600000.SH", latest, 20, 20, 20, 20, 1)],
                factors=[Factor(latest, 1)],
            )
        descending = self.filter(sort={"column": "close", "direction": "desc"})
        self.assertEqual(
            [(row["code"], row["close"]) for row in descending["items"]],
            [("000001", 55.0), ("600000", 20.0), ("600519", None)],
        )
        self.assertEqual(descending["items"][0]["changePct"], 10.0)
        self.assertEqual(descending["items"][0]["quoteTradeDate"], "2026-11-16")
        by_change = self.filter(sort={"column": "changePct", "direction": "desc"})
        self.assertEqual(by_change["items"][0]["code"], "000001")


class InteropTest(ClassificationTestBase):
    def test_removed_commands_are_unknown(self) -> None:
        for name in ("candidate.cleanup", "candidate.restart", "observation.skip"):
            with self.assertRaises(CoreError) as caught:
                self.execute(name, {}, f"removed-{name}")
            self.assertEqual(caught.exception.code, "unknown-command")


class TwoEntryReceiptTest(ClassificationTestBase):
    """工单 03：两入口共享同一 Profile，回执按位置所在页返回，重放不覆盖最新位置。

    用 150 只合成证券构造跨页队列（每页 100）：定位或自动前进跨页时，回执必须直接
    给出新页，前端无需再读一次；回执重放只是提交当时的快照，最新位置以重新读取为准。
    """

    def _open(self) -> Core:
        securities = [
            Security(f"{index:06d}.SZ", f"{index:06d}", "SZ", "main", f"样本{index}")
            for index in range(1, 151)
        ]
        return Core(self.data_dir, clock=self.clock, catalog=SecurityCatalog(securities))

    def setUp(self) -> None:
        super().setUp()
        self.import_codes([f"{index:06d}" for index in range(1, 151)])
        queue = self.queue(limit=150)
        self.assertEqual(queue["total"], 150)
        self.assertEqual(queue["position"], 1)
        self.ids = [row["candidateId"] for row in queue["items"]]
        self.assertEqual(self.ids[0], "000001.SZ")
        self.assertEqual(self.ids[-1], "000150.SZ")

    def test_view_and_act_receipts_carry_the_page_of_the_new_position(self):
        # 定位到第 121 只（第二页）：回执直接是第二页，不再让前端读第一页。
        viewed = self.view(self.ids[120])
        self.assertEqual(viewed["position"], 121)
        self.assertEqual(viewed["offset"], 100)
        self.assertEqual(viewed["items"][0]["candidateId"], self.ids[100])

        # 第二页内自动前进不跨页。
        acted = self.act("later", self.item(self.ids[120]))
        self.assertEqual(acted["advance"], {"kind": "next"})
        self.assertEqual(acted["queue"]["position"], 122)
        self.assertEqual(acted["queue"]["offset"], 100)
        self.assertEqual(acted["queue"]["items"][0]["candidateId"], self.ids[100])

        # 从第一页末只前进一只会跨页：回执给出第二页。
        self.view(self.ids[99])
        crossed = self.navigate("next")
        self.assertTrue(crossed["moved"])
        self.assertEqual(crossed["position"], 101)
        self.assertEqual(crossed["offset"], 100)
        self.assertEqual(crossed["items"][0]["candidateId"], self.ids[100])

        # 迟到的导航不改位置，但回执仍给出当前真实位置所在页。
        stale = self.command("candidate.navigate", {
            "direction": "next",
            "expectedCursor": 0,
            "expectedRevision": self.queue()["navigationRevision"] - 1,
            "markViewed": True,
        })
        self.assertFalse(stale["moved"])
        self.assertEqual(stale["position"], 101)
        self.assertEqual(stale["offset"], 100)

        # 第一页内定位仍停在第一页。
        stayed = self.view(self.ids[5])
        self.assertEqual(stayed["position"], 6)
        self.assertEqual(stayed["offset"], 0)

    def test_another_entry_move_blocks_stale_advance_and_replay_keeps_history_once(self):
        # 入口二先记下 B 的位置与回执身份，入口一随后把位置推进到 D。
        b = self.ids[1]
        act_input = {
            "action": "later",
            "mode": "single",
            "items": [{"candidateId": b, "expectedRevision": self.detail(b)["revision"]}],
        }
        self.view(self.ids[3])
        moved = self.queue(limit=150)
        self.assertEqual(moved["position"], 4)

        # 用旧位置的决定仍然保存，但不会按旧行号再次前进；回执回报真实位置。
        saved = self.execute("candidate.act", act_input, "act-b-once")
        self.assertEqual(saved["status"], "committed")
        self.assertIsNone(saved["result"]["advance"])
        self.assertEqual(saved["result"]["queue"]["position"], 4)
        self.assertEqual(saved["result"]["queue"]["offset"], 0)
        self.assertEqual(saved["result"]["queue"]["current"]["candidateId"], self.ids[3])

        # 另一入口继续推进后，用同一身份重放只读回提交当时的快照（位置 4），
        # 最新位置必须重新读取（位置 5）。
        self.view(self.ids[4])
        replay = self.execute("candidate.act", act_input, "act-b-once")
        self.assertEqual(replay["status"], "replayed")
        self.assertEqual(replay["result"]["queue"]["position"], 4)
        self.assertEqual(self.queue(limit=150)["position"], 5)
        self.assertEqual(self.queue(limit=150)["current"]["candidateId"], self.ids[4])

        # 重放没有第二条处理记录。
        history = [row for row in self.detail(b)["history"] if row["action"] == "later"]
        self.assertEqual(len(history), 1)

    def test_replayed_receipt_after_round_change_does_not_replay_the_old_round(self):
        # 队尾决定成功后自动进入下一轮：回执属于新轮第 1 只。
        last = self.ids[-1]
        self.view(last)
        # 「稍后处理」仍算待归类、不会减少剩余数；用「暂不关注」完成归类才会换轮。
        act_input = {
            "action": "dismiss",
            "mode": "single",
            "items": [{"candidateId": last, "expectedRevision": self.detail(last)["revision"]}],
        }
        saved = self.execute("candidate.act", act_input, "act-last-round")
        self.assertEqual(saved["status"], "committed")
        self.assertEqual(saved["result"]["advance"]["kind"], "round")
        receipt = saved["result"]["queue"]
        self.assertEqual(receipt["position"], 1)
        self.assertEqual(receipt["queueTotal"], 149, "下一轮只含剩余待归类证券")
        self.assertEqual(receipt["offset"], 0)

        # 另一入口在新一轮里继续定位到第 4 只；重放旧回执仍读回新轮第 1 只，
        # 但最新位置以重新读取为准，不按旧回执跳回队首。
        self.view(self.queue()["items"][3]["candidateId"])
        replay = self.execute("candidate.act", act_input, "act-last-round")
        self.assertEqual(replay["status"], "replayed")
        self.assertEqual(replay["result"]["queue"]["position"], 1)
        self.assertEqual(self.queue()["position"], 4)


class RealSampleQueueTest(unittest.TestCase):
    """用随包的真实证券名单与 Lite 留存 CSV 核对候选读取。

    上面的服务用例用 8 只证券的固定名单精确构造边界；这里补一条真实数据的纵向
    样本：完整证券库、真实 CSV 字节、正式导入入口，再按候选工作队列读取。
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

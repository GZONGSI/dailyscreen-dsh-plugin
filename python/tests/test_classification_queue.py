"""工作队列纯规则测试：成员、位置、查看标记、队尾动作与轮次快照。

不碰数据库：成员状态由测试给出的映射提供，因此每条规则都能用最短的名单说明。
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from dailyscreen_plugin.classification import queue  # noqa: E402


def state_of(mapping: dict[str, str]):
    return lambda candidate_id: mapping.get(candidate_id)


class RoundRuleTest(unittest.TestCase):
    def test_move_stops_at_both_ends(self) -> None:
        round_ = queue.new_round(["a", "b", "c"], started_remaining=3)
        self.assertEqual(queue.current_id(round_), None)
        self.assertTrue(queue.move(round_, "next"))
        self.assertEqual(round_["cursor"], 0)
        self.assertFalse(queue.move(round_, "previous"))
        queue.open_at(round_, 2)
        self.assertFalse(queue.move(round_, "next"))
        self.assertEqual(queue.current_id(round_), "c")

    def test_viewed_marks_are_per_round_and_deduplicated(self) -> None:
        round_ = queue.new_round(["a", "b"], started_remaining=2)
        queue.mark_viewed(round_, "a")
        queue.mark_viewed(round_, "a")
        queue.mark_viewed(round_, "b")
        self.assertEqual(round_["viewed"], ["a", "b"])
        self.assertEqual(queue.viewed_set(round_), {"a", "b"})

    def test_remaining_and_next_round_keep_relative_order(self) -> None:
        round_ = queue.new_round(["a", "b", "c", "d"], started_remaining=4)
        states = {"a": "later", "b": "observed", "c": "pending", "d": "cleared"}
        self.assertEqual(queue.remaining(round_, state_of(states)), 2)
        self.assertEqual(queue.remaining_members(round_, state_of(states)), ["a", "c"])

    def test_append_adds_only_new_and_unprocessed_stocks(self) -> None:
        members = ["a", "b"]
        states = {"a": "pending", "b": "dismissed", "c": "later", "d": "cleared"}
        self.assertEqual(
            queue.append_candidates(members, ["c", "b", "d", "c"], state_of(states)),
            ["a", "b", "c"],
        )
        self.assertEqual(queue.append_candidates(members, [], state_of(states)), ["a", "b"])

    def test_normalize_repairs_missing_members_and_marks(self) -> None:
        raw = {"members": ["a", "gone", "b"], "cursor": 1, "viewed": ["gone"], "startedRemaining": 2}
        fixed = queue.normalize_round(raw, exists=lambda cid: cid != "gone")
        self.assertEqual(fixed["members"], ["a", "b"])
        self.assertEqual(fixed["cursor"], 0)
        self.assertEqual(fixed["viewed"], [])
        missing = queue.normalize_round(
            {"members": ["gone"], "cursor": 0, "viewed": []}, exists=lambda _cid: False
        )
        self.assertEqual(missing["members"], [])
        self.assertEqual(missing["cursor"], -1)

    def test_tail_reports_done_next_round_and_continue(self) -> None:
        # 末只是已归类、仍有待归类 → 下一轮。
        half = queue.new_round(["a", "b"], started_remaining=2)
        half["cursor"] = 1
        states = {"a": "pending", "b": "dismissed"}
        self.assertEqual(
            queue.tail(half, state_of(states), phase="current"),
            {"kind": "next-round", "remaining": 1},
        )
        # 末只待归类且数量未减少 → 继续处理。
        retry = queue.new_round(["a", "b"], started_remaining=2)
        retry["cursor"] = 1
        retry["continue"] = True
        both = {"a": "later", "b": "later"}
        self.assertEqual(
            queue.tail(retry, state_of(both), phase="current"),
            {"kind": "continue", "remaining": 2},
        )
        self.assertIsNone(queue.tail(retry, state_of(both), phase="previous"))
        # 没有剩余 → 完成。
        done = queue.new_round(["a"], started_remaining=1)
        done["cursor"] = 0
        self.assertEqual(
            queue.tail(done, state_of({"a": "observed"}), phase="current"),
            {"kind": "done", "remaining": 0},
        )
        # 不在末只时不提示换轮。
        early = queue.new_round(["a", "b"], started_remaining=2)
        early["cursor"] = 0
        self.assertIsNone(queue.tail(early, state_of(both), phase="current"))

    def test_counts_split_viewed_pending_and_progress(self) -> None:
        round_ = queue.new_round(["a", "b", "c", "d", "e"], started_remaining=5)
        round_["viewed"] = ["a", "b", "e"]
        stats = {
            "a": {"state": "pending"},
            "b": {"state": "pending"},
            "c": {"state": "later"},
            "d": {"state": "observed"},
            "e": {"state": "cleared"},
        }
        counts = queue.counts(round_, stats, phase="current")
        self.assertEqual(counts["total"], 5)
        self.assertEqual((counts["pending"], counts["later"], counts["observed"], counts["cleared"]), (2, 1, 1, 1))
        self.assertEqual((counts["unprocessed"], counts["processed"]), (3, 2))
        self.assertEqual((counts["pendingUnviewed"], counts["pendingViewed"]), (0, 2))
        self.assertEqual(counts["viewed"], 3)
        self.assertEqual(counts["progress"], 0.4)
        self.assertEqual(counts["phase"], "current")


if __name__ == "__main__":
    unittest.main()

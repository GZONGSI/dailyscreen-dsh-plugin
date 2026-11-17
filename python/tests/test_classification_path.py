"""归类浏览路径的纯算法测试（提取自 Lite `classification/path.py`）。

路径是本轮实际访问顺序的记录：每一步是候选卡或结束卡（``END_STEP``），允许同一
候选多次出现。这里只验证路径规则本身，不碰数据库：手动跳转截断前进分支、沿历史
前后移动（结束卡也是可回看的一步）、跳过已不存在的步骤、收尾追加结束卡。
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from dailyscreen_plugin.classification import path  # noqa: E402

END = path.END_STEP


def all_exist(*candidates: str):
    return lambda candidate_id: candidate_id in candidates


class JumpTest(unittest.TestCase):
    def test_jump_truncates_the_forward_branch_and_appends_the_target(self) -> None:
        steps, cursor = path.jump_to(("A", "B", "C"), 1, "D")
        self.assertEqual(steps, ("A", "B", "D"))
        self.assertEqual(cursor, 2)

    def test_jumping_to_the_current_step_keeps_the_position(self) -> None:
        steps, cursor = path.jump_to(("A", "B"), 1, "B")
        self.assertEqual((steps, cursor), (("A", "B"), 1))

    def test_jump_from_empty_history_starts_a_new_step(self) -> None:
        self.assertEqual(path.jump_to((), -1, "A"), (("A",), 0))

    def test_jump_from_the_end_step_keeps_it_as_history(self) -> None:
        steps, cursor = path.jump_to(("A", "B", END), 2, "D")
        self.assertEqual(steps, ("A", "B", END, "D"))
        self.assertEqual(cursor, 3)

    def test_locate_moves_the_cursor_to_an_existing_step(self) -> None:
        steps, cursor = path.locate(("A", "B", "C"), "A", 2)
        self.assertEqual((steps, cursor), (("A", "B", "C"), 0))

    def test_locate_falls_back_to_a_new_visit(self) -> None:
        steps, cursor = path.locate(("A", "B"), "D", 0)
        self.assertEqual((steps, cursor), (("A", "D"), 1))


class EndStepTest(unittest.TestCase):
    def test_append_end_adds_one_step_and_does_not_duplicate(self) -> None:
        steps, cursor = path.append_end(("A", "B"), 1)
        self.assertEqual(steps, ("A", "B", END))
        self.assertEqual(cursor, 2)
        self.assertEqual(path.append_end(steps, cursor), (steps, cursor))

    def test_append_end_keeps_history_after_an_earlier_end_step(self) -> None:
        steps, cursor = path.append_end(("A", END, "B"), 2)
        self.assertEqual(steps, ("A", END, "B", END))
        self.assertEqual(cursor, 3)

    def test_candidate_steps_ignore_the_end_step_and_duplicates(self) -> None:
        self.assertEqual(path.candidate_steps(("A", END, "B", "A")), ("A", "B"))


class MoveTest(unittest.TestCase):
    def test_next_walks_through_the_end_step_like_any_other_step(self) -> None:
        steps = ("A", "B", END, "C")
        self.assertEqual(path.next_position(steps, 0, exists=all_exist("A", "B", "C"), current_candidate_id="A"), 1)
        self.assertEqual(path.next_position(steps, 1, exists=all_exist("A", "B", "C"), current_candidate_id="B"), 2)
        self.assertEqual(path.next_position(steps, 2, exists=all_exist("A", "B", "C"), current_candidate_id=None), 3)
        self.assertIsNone(path.next_position(steps, 3, exists=all_exist("A", "B", "C"), current_candidate_id="C"))

    def test_previous_walks_back_including_the_end_step(self) -> None:
        steps = ("A", END, "C")
        self.assertEqual(path.previous_position(steps, 2, exists=all_exist("A", "C"), current_candidate_id="C"), 1)
        self.assertEqual(path.previous_position(steps, 1, exists=all_exist("A", "C"), current_candidate_id=None), 0)
        self.assertIsNone(path.previous_position(steps, 0, exists=all_exist("A", "C"), current_candidate_id="A"))

    def test_navigation_skips_steps_whose_candidate_no_longer_exists(self) -> None:
        steps = ("A", "GONE", "B")
        self.assertEqual(path.next_position(steps, 0, exists=all_exist("A", "B"), current_candidate_id="A"), 2)
        self.assertEqual(path.previous_position(steps, 2, exists=all_exist("A", "B"), current_candidate_id="B"), 0)


class NormalizeTest(unittest.TestCase):
    def test_normalize_drops_missing_candidates_and_keeps_the_nearest_cursor(self) -> None:
        steps, cursor, changed = path.normalize(
            ("A", "GONE", "B"), 1, exists=all_exist("A", "B")
        )
        self.assertEqual(steps, ("A", "B"))
        self.assertEqual(cursor, 0)
        self.assertTrue(changed)

    def test_normalize_leaves_a_valid_path_untouched(self) -> None:
        steps, cursor, changed = path.normalize(
            ("A", END, "B"), 2, exists=all_exist("A", "B")
        )
        self.assertEqual((steps, cursor), (("A", END, "B"), 2))
        self.assertFalse(changed)

    def test_normalize_keeps_the_end_step_even_without_candidates(self) -> None:
        steps, cursor, changed = path.normalize((END,), 0, exists=all_exist())
        self.assertEqual((steps, cursor), ((END,), 0))
        self.assertFalse(changed)

    def test_normalize_reports_a_missing_current_step(self) -> None:
        steps, cursor, changed = path.normalize(
            ("A", "GONE"), 1, exists=all_exist("A")
        )
        self.assertEqual((steps, cursor), (("A",), 0))
        self.assertTrue(changed)


if __name__ == "__main__":
    unittest.main()

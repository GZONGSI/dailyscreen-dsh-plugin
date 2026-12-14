"""观察范围各自的位置与排序、组删除预览与就近定位（工单 02：Q17、Q18、Q37–Q40）。

样例按 Spec 02c：甲组 A、B、C、D，乙组 E、F、G，另有「全部观察证券」；字母代表按
代码升序排列的不同证券。这里只经正式导入与观察入口生成状态，期望值是手写字面量。

覆盖：

- 每个范围（各组与全部）分别记住排序和当前证券，切换与重启后恢复（Q38–Q40）；
- 新组使用默认排序「加入日期 · 最新」，不继承当前组（Q40）；
- 改排序保持同一证券，读取定位到它在新顺序下的页（Q38）；
- 归属调整后按调整前顺序优先下一只、否则上一只，范围空则清空（Q37）；
- 删除组前显示成员、仍有归属、将退出全部和其中已观察转暂不关注的数量（Q18），
  删除只把最后一项改为暂不关注，其他状态、记录和笔记保留（Q17）；
- 删除当前范围回到「全部观察证券」，并恢复它自己的记录（Q39），同名新组不继承。
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dailyscreen_plugin.core import CoreError  # noqa: E402
from test_observation_service import ObservationTestBase  # noqa: E402

LETTERS = "ABCDEFGH"
SECURITY = {
    "A": "000001.SZ",
    "B": "000002.SZ",
    "C": "000004.SZ",
    "D": "000006.SZ",
    "E": "000008.SZ",
    "F": "300750.SZ",
    "G": "600000.SH",
    "H": "600519.SH",
}
CODE = {letter: security.partition(".")[0] for letter, security in SECURITY.items()}


class ObservationScopeTest(ObservationTestBase):
    """Q37–Q40：每个观察范围和「全部观察证券」各自保存排序与位置。"""

    def setUp(self) -> None:
        super().setUp()
        self.import_codes("imp-02c", [CODE[letter] for letter in LETTERS])
        self.jia = self.create_group("甲")
        self.yi = self.create_group("乙")
        for letter, group in (
            ("A", self.jia),
            ("B", self.jia),
            ("C", self.jia),
            ("D", self.jia),
            ("E", self.yi),
            ("F", self.yi),
            ("G", self.yi),
        ):
            self.observe(SECURITY[letter], [group["groupId"]], revision=0)

    def group_revision(self, group: dict) -> int:
        return next(row for row in self.groups() if row["groupId"] == group["groupId"])["revision"]

    def test_each_scope_restores_its_own_sort_and_position(self) -> None:
        # 甲：按代码升序，停在 C。首次进入尚未记录位置，按当前排序定位第一只。
        entered = self.update_view({"groupId": self.jia["groupId"], "sort": "code"})
        self.assertEqual(
            entered["state"],
            {"groupId": self.jia["groupId"], "sort": "code", "currentSecurityId": SECURITY["A"]},
        )
        self.focus(SECURITY["C"])

        # 乙：按代码降序，停在 F。
        entered = self.update_view({"groupId": self.yi["groupId"], "sort": "code_desc"})
        self.assertEqual(entered["state"]["sort"], "code_desc")
        self.assertEqual(entered["state"]["currentSecurityId"], SECURITY["G"])
        self.focus(SECURITY["F"])

        # 全部观察证券：按加入日期最新；最后加入的 G 在最前。
        entered = self.update_view({"groupId": None, "sort": "joined"})
        self.assertEqual(
            entered["state"],
            {"groupId": None, "sort": "joined", "currentSecurityId": SECURITY["G"]},
        )
        self.focus(SECURITY["G"])

        # 重启后当前范围（全部）恢复自己的排序与证券。
        self.restart()
        view = self.observation_view()
        self.assertEqual(
            view["state"],
            {"groupId": None, "sort": "joined", "currentSecurityId": SECURITY["G"]},
        )
        self.assertEqual(view["stocks"][0]["securityId"], SECURITY["G"])

        # 切回甲、乙各自恢复自己的排序与证券，不串用。
        restored = self.update_view({"groupId": self.jia["groupId"]})
        self.assertEqual(
            restored["state"],
            {"groupId": self.jia["groupId"], "sort": "code", "currentSecurityId": SECURITY["C"]},
        )
        view = self.observation_view()
        self.assertEqual(
            [row["securityId"] for row in view["stocks"]],
            [SECURITY[letter] for letter in "ABCD"],
        )
        self.assertEqual(view["state"]["currentSecurityId"], SECURITY["C"])

        restored = self.update_view({"groupId": self.yi["groupId"]})
        self.assertEqual(
            restored["state"],
            {"groupId": self.yi["groupId"], "sort": "code_desc", "currentSecurityId": SECURITY["F"]},
        )
        view = self.observation_view()
        self.assertEqual(
            [row["securityId"] for row in view["stocks"]],
            [SECURITY[letter] for letter in "GFE"],
        )

    def test_sort_change_keeps_current_and_positions_its_page(self) -> None:
        self.update_view({"groupId": self.jia["groupId"], "sort": "code"})
        self.focus(SECURITY["C"])
        page = self.core.read("observation.view", {"limit": 1})
        self.assertEqual((page["offset"], page["stocks"][0]["securityId"]), (2, SECURITY["C"]))

        changed = self.update_view({"sort": "code_desc"})
        self.assertEqual(changed["state"]["sort"], "code_desc")
        self.assertEqual(changed["state"]["currentSecurityId"], SECURITY["C"])
        page = self.core.read("observation.view", {"limit": 1})
        self.assertEqual((page["offset"], page["stocks"][0]["securityId"]), (1, SECURITY["C"]))

        # 显式翻页仍按请求的页读取；当前证券不因读别的页而改变。
        first = self.core.read("observation.view", {"limit": 1, "offset": 0})
        self.assertEqual(first["stocks"][0]["securityId"], SECURITY["D"])
        self.assertEqual(first["state"]["currentSecurityId"], SECURITY["C"])

    def test_new_group_uses_default_sort_and_its_own_position(self) -> None:
        self.update_view({"groupId": self.yi["groupId"], "sort": "code_desc"})
        fresh = self.create_group("丙")
        switched = self.update_view({"groupId": fresh["groupId"]})
        self.assertEqual(
            switched["state"],
            {"groupId": fresh["groupId"], "sort": "joined", "currentSecurityId": None},
        )
        view = self.observation_view()
        self.assertEqual(view["stocks"], [])
        self.assertIsNone(view["state"]["currentSecurityId"])

        back = self.update_view({"groupId": self.yi["groupId"]})
        self.assertEqual(
            back["state"],
            {"groupId": self.yi["groupId"], "sort": "code_desc", "currentSecurityId": SECURITY["G"]},
        )

    def test_focus_requires_membership_in_current_scope(self) -> None:
        self.update_view({"groupId": self.jia["groupId"]})
        with self.assertRaises(CoreError) as outside:
            self.focus(SECURITY["E"])
        self.assertEqual(outside.exception.code, "not-found")
        with self.assertRaises(CoreError):
            self.focus("999999.SZ")

    def test_membership_save_positions_next_then_previous_then_clears(self) -> None:
        self.update_view({"groupId": self.jia["groupId"], "sort": "code"})
        self.focus(SECURITY["C"])

        # 移出 C：还有下一只 D。
        saved = self.save_membership(SECURITY["C"], [])
        self.assertEqual(saved["state"], "dismissed")
        self.assertEqual(saved["currentSecurityId"], SECURITY["D"])

        # 移出 D：没有下一只，回到上一只 B。
        saved = self.save_membership(SECURITY["D"], [])
        self.assertEqual(saved["currentSecurityId"], SECURITY["B"])

        # 移出 B：上一只 A。
        saved = self.save_membership(SECURITY["B"], [])
        self.assertEqual(saved["currentSecurityId"], SECURITY["A"])

        # 移出 A：范围已空。
        saved = self.save_membership(SECURITY["A"], [])
        self.assertIsNone(saved["currentSecurityId"])
        view = self.observation_view()
        self.assertEqual(view["stocks"], [])
        self.assertIsNone(view["state"]["currentSecurityId"])

    def test_save_membership_keeps_current_when_it_stays_in_scope(self) -> None:
        self.update_view({"groupId": self.jia["groupId"], "sort": "code"})
        self.focus(SECURITY["C"])
        saved = self.save_membership(SECURITY["C"], [self.jia["groupId"], self.yi["groupId"]])
        self.assertEqual(saved["state"], "observed")
        self.assertEqual(saved["currentSecurityId"], SECURITY["C"])

    def test_scope_remembered_security_removed_elsewhere_falls_back_on_entry(self) -> None:
        # 甲记住 C；随后在全部范围把 C 移出甲（同时仍在乙）。
        self.update_view({"groupId": self.jia["groupId"], "sort": "code"})
        self.focus(SECURITY["C"])
        self.update_view({"groupId": None})
        self.save_membership(SECURITY["C"], [self.yi["groupId"]])
        self.assertEqual(self.detail(SECURITY["C"])["state"], "observed")

        restored = self.update_view({"groupId": self.jia["groupId"]})
        self.assertEqual(restored["state"]["currentSecurityId"], SECURITY["A"])

    def test_deleted_group_position_is_not_inherited_by_same_name_group(self) -> None:
        # 全部范围记住 F、按代码升序。
        self.update_view({"groupId": None, "sort": "code"})
        self.focus(SECURITY["F"])
        # 甲：按代码降序，停在 B。
        self.update_view({"groupId": self.jia["groupId"], "sort": "code_desc"})
        self.focus(SECURITY["B"])
        self.delete_group(self.jia["groupId"], self.group_revision(self.jia))

        # 删除当前范围回到全部观察证券，并恢复它自己的排序与证券。
        view = self.observation_view()
        self.assertEqual(
            view["state"],
            {"groupId": None, "sort": "code", "currentSecurityId": SECURITY["F"]},
        )
        self.assertEqual(
            [row["securityId"] for row in view["stocks"]],
            [SECURITY[letter] for letter in "EFG"],
        )

        # 同名新组按默认加入日期排序，不继承甲原来的代码降序。
        again = self.create_group("甲")
        for letter in ("A", "B"):
            self.save_membership(SECURITY[letter], [again["groupId"]])
        switched = self.update_view({"groupId": again["groupId"]})
        self.assertEqual(switched["state"]["sort"], "joined")
        self.assertEqual(switched["state"]["currentSecurityId"], SECURITY["B"])


class ObservationGroupDeleteTest(ObservationTestBase):
    """Q18：删除组前的数量预览与 Q17 状态判定。"""

    def setUp(self) -> None:
        super().setUp()
        self.import_codes("imp-02b", [CODE[letter] for letter in "ABCDEF"])
        self.jia = self.create_group("甲")
        self.yi = self.create_group("乙")
        # 甲：A、B 另有乙组归属；C、D 只在甲且已观察；E 待决定；F 稍后处理。
        self.observe(SECURITY["A"], [self.jia["groupId"], self.yi["groupId"]], revision=0)
        self.observe(SECURITY["B"], [self.jia["groupId"], self.yi["groupId"]], revision=0)
        self.observe(SECURITY["C"], [self.jia["groupId"]], revision=0)
        self.observe(SECURITY["D"], [self.jia["groupId"]], revision=0)
        self.observe(SECURITY["E"], [self.jia["groupId"]], revision=0)
        self.observe(SECURITY["F"], [self.jia["groupId"]], revision=0)
        self.act("reclassify", self.item(SECURITY["E"]))
        self.act("reclassify", self.item(SECURITY["F"]))
        self.act("later", self.item(SECURITY["F"]))
        self.note(SECURITY["C"], "删除组也要保留笔记")

    def group_revision(self, group: dict) -> int:
        return next(row for row in self.groups() if row["groupId"] == group["groupId"])["revision"]

    def test_preview_counts_members_other_ownership_and_observed_transitions(self) -> None:
        preview = self.core.read("observation.group.preview", {"groupId": self.jia["groupId"]})
        self.assertEqual(preview["groupId"], self.jia["groupId"])
        self.assertEqual(preview["name"], "甲")
        self.assertEqual(preview["memberCount"], 6)
        self.assertEqual(preview["otherGroupCount"], 2)
        self.assertEqual(preview["exitAllCount"], 4)
        self.assertEqual(preview["observedToDismissed"], 2)

    def test_delete_only_dismisses_observed_members_leaving_every_group(self) -> None:
        preview = self.core.read("observation.group.preview", {"groupId": self.jia["groupId"]})
        deleted = self.delete_group(self.jia["groupId"], preview["revision"])
        self.assertEqual(
            sorted(deleted["dismissedSecurityIds"]),
            sorted([SECURITY["C"], SECURITY["D"]]),
        )
        self.assertEqual(
            sorted(deleted["affectedSecurityIds"]),
            sorted(SECURITY[letter] for letter in "ABCDEF"),
        )

        self.assertEqual(self.detail(SECURITY["A"])["state"], "observed")
        self.assertEqual(self.detail(SECURITY["A"])["groupIds"], [self.yi["groupId"]])
        self.assertEqual(self.detail(SECURITY["B"])["state"], "observed")
        self.assertEqual(self.detail(SECURITY["C"])["state"], "dismissed")
        self.assertEqual(self.detail(SECURITY["C"])["groupIds"], [])
        self.assertEqual(self.detail(SECURITY["D"])["state"], "dismissed")
        # Q17：待决定与稍后处理保留原状态。
        self.assertEqual(self.detail(SECURITY["E"])["state"], "pending")
        self.assertEqual(self.detail(SECURITY["F"])["state"], "later")
        # 证券、笔记与处理历史保留。
        self.assertEqual(self.detail(SECURITY["C"])["notes"][0]["body"], "删除组也要保留笔记")
        self.assertIn("left_groups", [row["action"] for row in self.detail(SECURITY["C"])["history"]])

    def test_save_membership_keeps_later_state_when_leaving_last_group(self) -> None:
        saved = self.save_membership(SECURITY["F"], [])
        self.assertEqual(saved["state"], "later")
        self.assertEqual(self.detail(SECURITY["F"])["state"], "later")

    def test_preview_rejects_unknown_group(self) -> None:
        with self.assertRaises(CoreError) as missing:
            self.core.read("observation.group.preview", {"groupId": "group-missing"})
        self.assertEqual(missing.exception.code, "not-found")


if __name__ == "__main__":
    unittest.main()

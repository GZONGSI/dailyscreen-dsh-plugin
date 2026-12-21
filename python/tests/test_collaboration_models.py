"""协作 wire 类型的校验、标记与草稿正文测试。

契约真源是 `src/contracts/collaboration.ts`；这里既核对字段/上限，也把草稿正文与
错误码钉回 TS 源文件，避免 Python 侧单独漂移。草稿正文是用户与模型共读的同一段文字，
必须逐字符一致（中文标点、换行与截断规则都不能改）。
"""

from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python" / "src"))

from dailyscreen_plugin import protocol  # noqa: E402
from dailyscreen_plugin.collaboration import models  # noqa: E402

COLLABORATION_TS = ROOT / "src" / "contracts" / "collaboration.ts"

SECURITIES = [
    {"securityId": "000001.SZ", "code": "000001", "name": "平安银行"},
    {"securityId": "600000.SH", "code": "600000", "name": "浦发银行"},
]


def scope_payload(**overrides):
    scope = {
        "kind": "securities",
        "label": "候选列表",
        "securities": [dict(entry) for entry in SECURITIES],
        "filters": None,
        "groupId": None,
    }
    scope.update(overrides)
    return scope


class ScopeTest(unittest.TestCase):
    def test_scope_and_reference_are_normalized_to_wire_shape(self) -> None:
        scope = models.normalize_scope(
            scope_payload(
                kind="observation-group",
                filters={"importDate": "2026-11-16", "states": ["observed"], "groupId": "group-1"},
                groupId="group-1",
            )
        )
        self.assertEqual(scope["kind"], "observation-group")
        self.assertEqual(scope["securities"][0]["code"], "000001")
        self.assertEqual(scope["filters"]["importDate"], "2026-11-16")

    def test_empty_filters_normalize_to_null(self) -> None:
        scope = models.normalize_scope(scope_payload(filters={}))
        self.assertIsNone(scope["filters"])

    def test_scope_rejects_too_many_or_duplicate_securities(self) -> None:
        too_many = [
            {"securityId": f"{index:06d}.SZ", "code": f"{index:06d}", "name": "证券"}
            for index in range(models.MAX_SCOPE_SECURITIES + 1)
        ]
        with self.assertRaises(models.DomainError) as caught:
            models.normalize_scope(scope_payload(securities=too_many))
        self.assertEqual(caught.exception.code, protocol.ERR_INVALID_INPUT)

        with self.assertRaises(models.DomainError):
            models.normalize_scope(scope_payload(securities=[SECURITIES[0], SECURITIES[0]]))

    def test_selection_kinds_and_observation_filters_are_validated(self) -> None:
        scope = models.normalize_scope(
            scope_payload(filters={"selectionKinds": ["first", "repeat"], "observation": "member"})
        )
        self.assertEqual(
            scope["filters"],
            {"selectionKinds": ["first", "repeat"], "observation": "member"},
        )
        for filters in (
            {"selectionKinds": ["third"]},
            {"selectionKinds": "first"},
            {"selectionKinds": [1]},
            {"observation": "none"},
            {"observation": 3},
        ):
            with self.subTest(filters=filters), self.assertRaises(models.DomainError) as caught:
                models.normalize_scope(scope_payload(filters=filters))
            self.assertEqual(caught.exception.code, protocol.ERR_INVALID_INPUT)

    def test_candidate_result_filter_is_validated_and_readable(self) -> None:
        scope = models.normalize_scope(scope_payload(filters={"result": "dismissed"}))
        self.assertEqual(scope["filters"], {"result": "dismissed"})
        self.assertEqual(
            models.normalize_scope(scope_payload(filters={"result": "cleared"}))["filters"],
            {"result": "cleared"},
        )
        self.assertIsNone(models.normalize_filters({"result": None}))
        self.assertEqual(models.filters_text({"result": "dismissed"}), "结果 暂不关注")
        self.assertEqual(models.filters_text({"result": "cleared"}), "结果 已清理")
        for value in ("pending", "cleaned", 1, ["dismissed"]):
            with self.subTest(value=value), self.assertRaises(models.DomainError) as caught:
                models.normalize_filters({"result": value})
            self.assertEqual(caught.exception.code, protocol.ERR_INVALID_INPUT)


    def test_statistics_reference_keeps_range_and_member_date(self) -> None:
        filters = {"statistics": {"start": "2026-12-01", "end": "2026-12-08", "stateAt": "2026-12-07"}}
        self.assertEqual(models.normalize_filters(filters), filters)
        self.assertEqual(models.filters_text(filters), "业务统计 2026-12-01 至 2026-12-08；期末时点 2026-12-07")
        with self.assertRaises(models.DomainError):
            models.normalize_filters({"statistics": {"start": "2026-12-08", "end": "2026-12-01"}})


    def test_describe_scope_matches_kind_text(self) -> None:
        scope = models.normalize_scope(scope_payload(kind="security", securities=[SECURITIES[0]]))
        self.assertEqual(models.describe_scope(scope), "个股详情 · 候选列表 · 1 只")
        self.assertEqual(models.scope_kind_text({"kind": "observation-group"}), "观察组")
        self.assertEqual(models.scope_kind_text({"kind": "securities"}), "候选/观察列表")

    def test_monitoring_scope_allows_zero_securities_and_explains_rule_update(self) -> None:
        scope = models.normalize_scope(
            {
                "kind": "monitoring",
                "label": "监控规则管理",
                "securities": [],
                "filters": None,
                "groupId": None,
            }
        )
        self.assertEqual(scope["securities"], [])
        self.assertEqual(models.describe_scope(scope), "监控规则 · 监控规则管理（不限定证券）")


class ContractConstantsTest(unittest.TestCase):
    def test_error_codes_match_contract_values(self) -> None:
        source = COLLABORATION_TS.read_text(encoding="utf-8")
        block = source.split("export const COLLABORATION_ERRORS = {", 1)[1].split("} as const", 1)[0]
        pairs = dict(re.findall(r"(\w+): '([a-z-]+)'", block))
        self.assertEqual(
            pairs,
            {
                "sessionNotLinked": protocol.ERR_SESSION_NOT_LINKED,
                "inputMissing": protocol.ERR_INPUT_MISSING,
                "inputNotReady": protocol.ERR_INPUT_NOT_READY,
                "outOfScope": protocol.ERR_OUT_OF_SCOPE,
                "sessionHeld": protocol.ERR_SESSION_HELD,
                "conflictPending": protocol.ERR_CONFLICT_PENDING,
                "conflictNotFound": protocol.ERR_CONFLICT_NOT_FOUND,
                "conflictState": protocol.ERR_CONFLICT_STATE,
                "agentStillWriting": protocol.ERR_AGENT_STILL_WRITING,
                "deliveryNotFound": protocol.ERR_DELIVERY_NOT_FOUND,
                "tokenMismatch": protocol.ERR_TOKEN_MISMATCH,
                "contextUnavailable": protocol.ERR_CONTEXT_UNAVAILABLE,
                "sessionNotOwned": protocol.ERR_SESSION_NOT_OWNED,
                "claimConflict": protocol.ERR_CLAIM_CONFLICT,
                "sessionAmbiguous": protocol.ERR_SESSION_AMBIGUOUS,
            },
        )
        for value in pairs.values():
            self.assertIn(value, vars(protocol).values())

    def test_limits_and_reads_match_contract(self) -> None:
        source = COLLABORATION_TS.read_text(encoding="utf-8")
        self.assertIn(f"export const MAX_SCOPE_SECURITIES = {models.MAX_SCOPE_SECURITIES}", source)

        for kind in (
            "collaboration.overview",
            "collaboration.session",
            "collaboration.conflicts",
        ):
            self.assertIn(kind, protocol.READ_KINDS)
        for command in (
            "collaboration.child.register",
            "collaboration.hold",
            "collaboration.resume",
            "collaboration.conflict.choose",
            "collaboration.conflict.commit",
        ):
            self.assertIn(command, protocol.COMMANDS)


if __name__ == "__main__":
    unittest.main()

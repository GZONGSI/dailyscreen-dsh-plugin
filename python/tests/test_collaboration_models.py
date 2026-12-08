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


def reference_payload(scope):
    return {
        "source": "candidate-list",
        "applied": scope["filters"],
        "securityCount": len(scope["securities"]),
        "securities": [dict(entry) for entry in scope["securities"]],
    }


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
        reference = models.normalize_reference(reference_payload(scope), scope)
        self.assertEqual(reference["source"], "candidate-list")
        self.assertEqual(reference["securityCount"], 2)
        self.assertEqual(reference["applied"], scope["filters"])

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

    def test_reference_must_cover_the_same_securities_and_conditions(self) -> None:
        scope = models.normalize_scope(scope_payload())
        broken = reference_payload(scope)
        broken["securityCount"] = 1
        with self.assertRaises(models.DomainError):
            models.normalize_reference(broken, scope)

        other = reference_payload(scope)
        other["securities"] = [dict(SECURITIES[0])]
        other["securityCount"] = 1
        with self.assertRaises(models.DomainError):
            models.normalize_reference(other, scope)

        mismatched = reference_payload(scope)
        mismatched["applied"] = {"search": "银行"}
        with self.assertRaises(models.DomainError):
            models.normalize_reference(mismatched, scope)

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

        # reference.applied 与 scope.filters 仍复用同一份规范化：结果筛选也要一致。
        reference = models.normalize_reference(reference_payload(scope), scope)
        self.assertEqual(reference["applied"], scope["filters"])
        mismatched = reference_payload(scope)
        mismatched["applied"] = {"result": "cleared"}
        with self.assertRaises(models.DomainError):
            models.normalize_reference(mismatched, scope)

    def test_statistics_reference_keeps_range_and_member_date(self) -> None:
        filters = {"statistics": {"start": "2026-12-01", "end": "2026-12-08", "stateAt": "2026-12-07"}}
        self.assertEqual(models.normalize_filters(filters), filters)
        self.assertEqual(models.filters_text(filters), "业务统计 2026-12-01 至 2026-12-08；期末时点 2026-12-07")
        with self.assertRaises(models.DomainError):
            models.normalize_filters({"statistics": {"start": "2026-12-08", "end": "2026-12-01"}})

    def test_delivery_label_and_scope_kind_are_bounded(self) -> None:
        with self.assertRaises(models.DomainError):
            models.normalize_delivery_label("x" * (models.MAX_DELIVERY_LABEL + 1))
        with self.assertRaises(models.DomainError):
            models.normalize_scope(scope_payload(kind="queue"))
        self.assertEqual(models.normalize_delivery_label("  候选 2 只  "), "候选 2 只")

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
        reference = models.normalize_reference(
            {
                "source": "monitoring-rules",
                "applied": None,
                "securityCount": 0,
                "securities": [],
            },
            scope,
        )
        self.assertIn("monitoring-rules", models.DELIVERY_SOURCES)
        self.assertEqual(reference["source"], "monitoring-rules")
        self.assertEqual(models.describe_scope(scope), "监控规则 · 监控规则管理（不限定证券）")
        draft = models.build_delivery_draft(
            "监控规则管理", scope, "dsi_0123456789abcdef"
        )
        self.assertIn("范围：监控规则（不限定证券）", draft)
        self.assertIn('dailyscreen_monitor action="rule.update"', draft)
        self.assertIn("读取规则或评估状态用", draft)
        self.assertNotIn("证券：", draft)
        self.assertNotIn("0 只", draft)


class WriteObjectsTest(unittest.TestCase):
    def test_objects_are_typed_deduplicated_and_bounded(self) -> None:
        objects = models.normalize_object_refs(
            [
                {"kind": "candidate", "id": "000001.SZ"},
                {"kind": "candidate", "id": "000001.SZ"},
                {"kind": "note", "id": "note-1"},
            ]
        )
        self.assertEqual(
            objects,
            [{"kind": "candidate", "id": "000001.SZ"}, {"kind": "note", "id": "note-1"}],
        )
        with self.assertRaises(models.DomainError):
            models.normalize_object_refs([])
        with self.assertRaises(models.DomainError):
            models.normalize_object_refs([{"kind": "artifact", "id": "a"}])
        with self.assertRaises(models.DomainError):
            models.normalize_object_refs([{"kind": "note"}])

    def test_objects_accept_up_to_500_and_reject_501(self) -> None:
        """上限与工具 schema、交付范围一致：500 个对象一次写入，501 个拒绝。"""
        self.assertEqual(models.MAX_WRITE_OBJECTS, models.MAX_SCOPE_SECURITIES)
        five_hundred = [
            {"kind": "security", "id": f"9{index:05d}.SZ"} for index in range(500)
        ]
        self.assertEqual(len(models.normalize_object_refs(five_hundred)), 500)
        with self.assertRaises(models.DomainError) as caught:
            models.normalize_object_refs(five_hundred + [{"kind": "security", "id": "overflow"}])
        self.assertEqual(caught.exception.code, protocol.ERR_INVALID_INPUT)


class TokenTest(unittest.TestCase):
    def test_token_shape_and_parse(self) -> None:
        token = models.new_token()
        self.assertRegex(token, r"^dsi_[0-9a-f]{16}$")
        self.assertEqual(models.normalize_token(f"  {token}  "), token)
        self.assertEqual(models.parse_delivery_token(f"前言\n输入依据 {token}\n后续"), token)
        self.assertIsNone(models.parse_delivery_token("普通聊天，没有标记"))
        for bad in (None, "", "dsi_XYZ", "dsi_" + "a" * 15, "DSI_" + "a" * 16):
            with self.subTest(token=bad), self.assertRaises(models.DomainError) as caught:
                models.normalize_token(bad)
            self.assertEqual(caught.exception.code, protocol.ERR_TOKEN_MISMATCH)


class DraftTest(unittest.TestCase):
    def test_draft_text_matches_contract_build_delivery_draft(self) -> None:
        scope = models.normalize_scope(
            scope_payload(
                label="候选列表",
                filters={
                    "importDate": "2026-11-16",
                    "states": ["pending"],
                    "selectionKinds": ["first", "repeat"],
                    "observation": "all",
                    "scope": "unprocessed",
                    "search": "银行",
                    "sort": "code",
                    "groupId": "group-1",
                },
            )
        )
        token = "dsi_0123456789abcdef"
        expected = "\n".join(
            (
                "DailyScreen 委派 · 候选 2 只",
                "输入依据 dsi_0123456789abcdef",
                "范围：候选/观察列表（2 只）",
                "已应用条件：导入日 2026-11-16；状态 pending；入选 first/repeat；观察关系 all；"
                "未处理；搜索 银行；排序 code；观察组 group-1",
                "证券：000001 平安银行、600000 浦发银行",
                "请在当前会话内使用 DailyScreen 领域工具在这个范围内读取和写入；"
                "范围外的请求会被拒绝，写入冲突或歧义交回工作台处理。",
            )
        )
        self.assertEqual(models.build_delivery_draft("候选 2 只", scope, token), expected)

    def test_draft_lists_at_most_twelve_and_marks_more(self) -> None:
        securities = [
            {"securityId": f"{index:06d}.SZ", "code": f"{index:06d}", "name": f"证券{index}"}
            for index in range(13)
        ]
        scope = models.normalize_scope(scope_payload(securities=securities))
        draft = models.build_delivery_draft("列表", scope, "dsi_0123456789abcdef")
        self.assertIn("证券：000000 证券0、000001 证券1", draft)
        self.assertIn("等（完整列表用 dailyscreen_read kind=scope 读取）", draft)
        self.assertNotIn("000012 证券12", draft)

    def test_draft_without_securities_or_filters(self) -> None:
        scope = models.normalize_scope(scope_payload(securities=[], label="空列表"))
        draft = models.build_delivery_draft("空列表", scope, "dsi_0123456789abcdef")
        self.assertIn("范围：候选/观察列表（0 只）", draft)
        self.assertNotIn("已应用条件：", draft)
        self.assertNotIn("证券：", draft)

    def test_draft_literals_match_typescript_source(self) -> None:
        source = COLLABORATION_TS.read_text(encoding="utf-8")
        self.assertIn("export const DELIVERY_DRAFT_HEADLINE = 'DailyScreen 委派'", source)
        self.assertIn("输入依据 ${token}", source)
        self.assertIn("范围：${scopeKindText(scope)}（${countText}）", source)
        self.assertIn(
            "const countText = scope.kind === 'monitoring' ? '不限定证券'"
            " : `${scope.securities.length} 只`",
            source,
        )
        self.assertIn("已应用条件：${applied}", source)
        self.assertIn("证券：${text}", source)
        self.assertIn("等（完整列表用 dailyscreen_read kind=scope 读取）", source)
        self.assertIn(
            '规则调整请用 dailyscreen_monitor action="rule.update"；'
            '读取规则或评估状态用 action="rules"/"status"。',
            source,
        )
        self.assertIn(
            "请在当前会话内使用 DailyScreen 领域工具在这个范围内读取和写入；", source
        )
        self.assertIn("范围外的请求会被拒绝，写入冲突或歧义交回工作台处理。", source)
        self.assertIn("个股详情", source)
        self.assertIn("观察组", source)
        self.assertIn("候选/观察列表", source)
        self.assertIn("监控规则（不限定证券）", source)
        self.assertNotIn("research-snapshot", source)
        # 新增的筛选字段在契约里；草稿文案由 TS filtersText 同步追加（顺序：observation 后、scope 前）。
        self.assertIn("selectionKinds?: string[]", source)
        self.assertIn("observation?: string | null", source)
        self.assertIn("result?: string | null", source)
        # 子会话登记返回确定父输入，Host 不再猜“父会话最近一条输入”。
        self.assertIn("parentInputId: string | null", source)
        self.assertIn("scope: CollaborationScope | null", source)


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
        self.assertIn(f"export const MAX_DELIVERY_LABEL = {models.MAX_DELIVERY_LABEL}", source)
        self.assertIn(
            f"DELIVERY_TOKEN_LENGTH = {models.DELIVERY_TOKEN_LENGTH}", source
        )
        for kind in (
            "collaboration.overview",
            "collaboration.session",
            "collaboration.input",
            "collaboration.conflicts",
        ):
            self.assertIn(kind, protocol.READ_KINDS)
        for command in (
            "collaboration.deliver",
            "collaboration.input.bind",
            "collaboration.child.register",
            "collaboration.write.begin",
            "collaboration.write.settle",
            "collaboration.hold",
            "collaboration.resume",
            "collaboration.conflict.choose",
            "collaboration.conflict.commit",
        ):
            self.assertIn(command, protocol.COMMANDS)


if __name__ == "__main__":
    unittest.main()

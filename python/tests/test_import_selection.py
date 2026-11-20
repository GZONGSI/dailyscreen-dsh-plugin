"""批次内确认、重试与导入草稿：真实 Core 入口上的行为测试。

覆盖：文本/XLSX/链接来源发布、混合提交的逐来源状态、待选择选项与最小预览、
选工作表再选代码列、补录链接代码沿用原导入日、从保留原件重试、草稿的修订冲突与
交接处理（替换/追加/保留），以及"只有明确提交才发布候选"。
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from dailyscreen_plugin import protocol  # noqa: E402
from dailyscreen_plugin.core import Core, CoreError  # noqa: E402
from dailyscreen_plugin.securities import SecurityCatalog  # noqa: E402
from test_import_service import CATALOG, ImportTestBase, declaration, stage, submit  # noqa: E402

SAMPLES = Path(__file__).resolve().parents[2] / "resources" / "samples" / "xlsx"
LINK_SAMPLE = "https://www.iwencai.com/screener/result?w=%E5%88%9B120%E6%97%A5%E6%96%B0%E9%AB%98&querytype=stock"


def xlsx(name: str) -> bytes:
    return (SAMPLES / name).read_bytes()


def resolve(core: Core, request_id: str, batch_id: str, **choice) -> dict:
    return core.execute(
        request_id, "web-panel", {"name": "import.resolve", "input": {"batchId": batch_id, **choice}}
    )


def retry(core: Core, request_id: str, batch_id: str) -> dict:
    return core.execute(request_id, "web-panel", {"name": "import.retry", "input": {"batchId": batch_id}})


def conflict(test: unittest.TestCase, call, code: str = protocol.ERR_STATE_CONFLICT) -> CoreError:
    with test.assertRaises(CoreError) as caught:
        call()
    test.assertEqual(caught.exception.code, code)
    return caught.exception


class FormatSubmitTest(ImportTestBase):
    def test_text_source_publishes_pure_codes(self) -> None:
        result = submit(
            self.core, "t-1", [declaration("粘贴文本", stage(self.core, "000001\r\n600519\r\n"), kind="text")]
        )
        source = result["result"]["sources"][0]
        self.assertEqual(result["status"], "committed")
        self.assertEqual(source["status"], "published")
        self.assertEqual(source["kind"], "text")
        self.assertEqual(source["counts"]["parsed"], 2)
        self.assertEqual(source["readAs"]["input_mode"], "pure_codes")
        detail = self.core.read("import.batch", {"batchId": source["batchId"]})
        self.assertEqual([row["code"] for row in detail["stocks"]], ["000001", "600519"])

    def test_real_wencai_workbook_is_imported_row_for_row(self) -> None:
        # 真实文件：换用随包证券名单，核对编码、工作表、代码列与前导零都按实际内容读出。
        self.core.close()
        self.core = Core(self.data_dir, clock=self.clock, catalog=SecurityCatalog.load())
        result = submit(
            self.core,
            "x-real-1",
            [declaration("wencai-new-high-120d.xlsx", stage(self.core, xlsx("wencai-new-high-120d.xlsx")), kind="xlsx")],
        )
        source = result["result"]["sources"][0]
        self.assertEqual(source["status"], "published")
        self.assertEqual(source["counts"]["declared"], 100)
        self.assertEqual(source["counts"]["parsed"], 100)
        self.assertEqual(source["counts"]["recognized"], 100)
        self.assertEqual(source["counts"]["skipped"], 0)
        self.assertEqual(source["readAs"]["sheet"], "选股结果")
        self.assertEqual(source["readAs"]["code_column"], "股票代码")
        detail = self.core.read("import.batch", {"batchId": source["batchId"]})
        first = detail["stocks"][0]
        self.assertEqual((first["rawCode"], first["code"], first["name"]), ("300931.SZ", "300931", "通用电梯"))
        self.assertEqual(detail["stockTotal"], 100)

    def test_mixed_request_keeps_per_source_status(self) -> None:
        sources = [
            declaration("粘贴文本", stage(self.core, "代码 名称\n000001 平安银行\n000002 未知\n"), kind="text"),
            declaration("two-code-columns.xlsx", stage(self.core, xlsx("two-code-columns.xlsx")), kind="xlsx"),
            declaration("问财链接", stage(self.core, LINK_SAMPLE), kind="link"),
        ]
        result = submit(self.core, "m-1", sources)
        statuses = [source["status"] for source in result["result"]["sources"]]
        self.assertEqual(statuses, ["published", "awaiting_selection", "awaiting_confirmation"])
        self.assertEqual(result["result"]["importDate"], "2026-11-16")
        # complete 只表示每个来源都形成了批次；未发布的状态仍要各自可辨认。
        self.assertTrue(result["result"]["complete"])
        self.assertIn("待选择代码列", result["result"]["nextStep"])
        self.assertIn("待确认", result["result"]["nextStep"])

    def test_link_source_waits_for_supplemented_codes(self) -> None:
        result = submit(self.core, "l-1", [declaration("问财链接", stage(self.core, LINK_SAMPLE), kind="link")])
        source = result["result"]["sources"][0]
        self.assertEqual(source["status"], "awaiting_confirmation")
        self.assertEqual(source["error"]["code"], "link-needs-codes")
        self.assertIn("补录", source["nextStep"])
        detail = self.core.read("import.batch", {"batchId": source["batchId"]})
        self.assertEqual(detail["selection"]["kind"], "link")
        self.assertEqual(detail["selection"]["needs"], "codes")
        self.assertEqual(detail["stocks"], [])
        self.assertEqual(self.core.read("candidate.queue", {})["total"], 0)


class ColumnSelectionTest(ImportTestBase):
    def awaiting_batch(self) -> dict:
        result = submit(
            self.core,
            "x-1",
            [declaration("two-code-columns.xlsx", stage(self.core, xlsx("two-code-columns.xlsx")), kind="xlsx")],
        )
        return result["result"]["sources"][0]

    def test_options_and_preview_are_visible_in_the_batch(self) -> None:
        batch = self.awaiting_batch()
        self.assertEqual(batch["status"], "awaiting_selection")
        self.assertEqual(batch["error"]["code"], "ambiguous-code-column")
        detail = self.core.read("import.batch", {"batchId": batch["batchId"]})
        selection = detail["selection"]
        self.assertEqual(selection["kind"], "column")
        self.assertEqual([option["label"] for option in selection["options"]], ["股票代码", "证券代码"])
        self.assertEqual(selection["preview"]["headers"], ["股票代码", "证券代码"])
        self.assertEqual(selection["preview"]["rows"][0], ["000001", "600000.SH"])
        self.assertEqual(detail["stocks"], [])
        self.assertEqual(self.core.read("candidate.queue", {})["total"], 0)

    def test_choosing_the_column_publishes_in_the_same_batch(self) -> None:
        batch = self.awaiting_batch()
        action = resolve(self.core, "r-1", batch["batchId"], columnIndex=0)
        self.assertEqual(action["status"], "committed")
        self.assertEqual(action["result"]["outcome"], "resolved")
        published = action["result"]["batch"]
        self.assertEqual(published["batchId"], batch["batchId"])
        self.assertEqual(published["requestId"], batch["requestId"])
        self.assertEqual(published["importDate"], "2026-11-16")
        self.assertEqual(published["status"], "published")
        self.assertEqual(published["counts"]["parsed"], 2)
        self.assertEqual(published["counts"]["recognized"], 2)
        self.assertEqual(published["resolved"]["options"], {"code_column": 0})
        step = published["resolved"]["steps"][-1]
        self.assertEqual((step["action"], step["codeColumn"], step["requestId"]), ("resolve", 0, "r-1"))
        detail = self.core.read("import.batch", {"batchId": batch["batchId"]})
        self.assertEqual([row["rawCode"] for row in detail["stocks"]], ["000001", "600519"])
        self.assertIsNone(detail["selection"])
        self.assertEqual(self.batches()["total"], 1)
        self.assertEqual(self.core.read("candidate.queue", {})["total"], 2)

    def test_sheet_then_column_chain_keeps_both_choices(self) -> None:
        result = submit(
            self.core,
            "x-2",
            [
                declaration(
                    "two-sheets-two-code-columns.xlsx",
                    stage(self.core, xlsx("two-sheets-two-code-columns.xlsx")),
                    kind="xlsx",
                )
            ],
        )
        batch = result["result"]["sources"][0]
        self.assertEqual(batch["status"], "awaiting_selection")
        detail = self.core.read("import.batch", {"batchId": batch["batchId"]})
        self.assertEqual(detail["selection"]["kind"], "sheet")
        self.assertEqual([option["value"] for option in detail["selection"]["options"]], ["说明", "候选"])

        first = resolve(self.core, "r-2a", batch["batchId"], sheet="候选")
        self.assertEqual(first["result"]["outcome"], "awaiting")
        self.assertEqual(first["result"]["batch"]["selection"]["kind"], "column")
        self.assertEqual(first["result"]["batch"]["resolved"]["options"], {"sheet": "候选"})
        self.assertEqual(self.core.read("candidate.queue", {})["total"], 0)

        second = resolve(self.core, "r-2b", batch["batchId"], columnIndex=0)
        self.assertEqual(second["result"]["outcome"], "resolved")
        published = second["result"]["batch"]
        self.assertEqual(published["status"], "published")
        self.assertEqual(published["resolved"]["options"], {"sheet": "候选", "code_column": 0})
        self.assertEqual([step["action"] for step in published["resolved"]["steps"]], ["resolve", "resolve"])
        detail = self.core.read("import.batch", {"batchId": batch["batchId"]})
        self.assertEqual([row["label"] for row in detail["stocks"]], ["候选!第2行", "候选!第3行"])
        self.assertEqual([row["code"] for row in detail["stocks"]], ["000001", "600519"])

    def test_resolve_is_replayable_and_conflicts_on_another_choice(self) -> None:
        batch = self.awaiting_batch()
        first = resolve(self.core, "r-3", batch["batchId"], columnIndex=1)
        replay = resolve(self.core, "r-3", batch["batchId"], columnIndex=1)
        self.assertEqual(replay["status"], "replayed")
        self.assertEqual(replay["result"], first["result"])
        conflict(self, lambda: resolve(self.core, "r-3", batch["batchId"], columnIndex=0), protocol.ERR_REQUEST_CONFLICT)

    def test_resolving_a_finished_batch_is_a_state_conflict(self) -> None:
        batch = self.awaiting_batch()
        resolve(self.core, "r-4", batch["batchId"], columnIndex=0)
        error = conflict(self, lambda: resolve(self.core, "r-5", batch["batchId"], columnIndex=1))
        self.assertIn("当前状态为 published", error.message)

    def test_resolve_needs_a_choice(self) -> None:
        batch = self.awaiting_batch()
        conflict(
            self,
            lambda: resolve(self.core, "r-6", batch["batchId"]),
            protocol.ERR_INVALID_INPUT,
        )

    def test_csv_column_choice_also_works_in_place(self) -> None:
        # CSV 与文本/XLSX 共用同一套列识别与确认规则，不能只有 XLSX 能选列。
        result = submit(self.core, "c-1", [declaration("a.csv", stage(self.core, "代码,证券代码\n000001,600000\n"))])
        batch = result["result"]["sources"][0]
        self.assertEqual(batch["status"], "awaiting_selection")
        action = resolve(self.core, "r-csv", batch["batchId"], columnIndex=1)
        self.assertEqual(action["result"]["batch"]["status"], "published")
        detail = self.core.read("import.batch", {"batchId": batch["batchId"]})
        self.assertEqual([row["code"] for row in detail["stocks"]], ["600000"])

    def test_only_link_batches_accept_supplemented_codes(self) -> None:
        # 补录属于链接来源；表格来源必须按原件解析，否则批次内容与保留的原件对不上。
        result = submit(self.core, "c-2", [declaration("a.csv", stage(self.core, "代码,证券代码\n000001,600000\n"))])
        batch = result["result"]["sources"][0]
        error = conflict(
            self,
            lambda: resolve(self.core, "r-codes-csv", batch["batchId"], codes="000001\n"),
            protocol.ERR_INVALID_INPUT,
        )
        self.assertIn("只用于链接来源", error.message)
        self.assertEqual(
            self.core.read("import.batch", {"batchId": batch["batchId"]})["status"], "awaiting_selection"
        )


class LinkResolveTest(ImportTestBase):
    clock_start = "2026-11-16T23:50:00+08:00"

    def test_supplemented_codes_publish_under_the_original_import_date(self) -> None:
        result = submit(self.core, "l-2", [declaration("问财链接", stage(self.core, LINK_SAMPLE), kind="link")])
        batch = result["result"]["sources"][0]
        self.assertEqual(batch["importDate"], "2026-11-16")

        # 跨过午夜再补录：沿用首次受理时固定的导入日，不归到次日。
        self.clock.advance(hours=1)
        action = resolve(self.core, "r-link-1", batch["batchId"], codes="000001\n600519\n000001\n")
        published = action["result"]["batch"]
        self.assertEqual(action["result"]["outcome"], "resolved")
        self.assertEqual(published["status"], "published")
        self.assertEqual(published["importDate"], "2026-11-16")
        self.assertEqual(published["counts"]["parsed"], 3)
        self.assertEqual(published["counts"]["recognized"], 2)
        self.assertEqual(published["counts"]["unique"], 2)
        self.assertEqual(published["counts"]["skipped"], 0)
        step = published["resolved"]["steps"][-1]
        self.assertEqual((step["action"], step["codeLines"]), ("resolve", 3))
        self.assertEqual(len(step["codesDigest"]), 12)
        rows = self.core.storage.connection.execute(
            "SELECT security_id, import_date FROM daily_selections ORDER BY security_id"
        ).fetchall()
        self.assertEqual([(row["security_id"], row["import_date"]) for row in rows], [
            ("000001.SZ", "2026-11-16"),
            ("600519.SH", "2026-11-16"),
        ])
        detail = self.core.read("import.batch", {"batchId": batch["batchId"]})
        self.assertEqual([row["rawCode"] for row in detail["stocks"]], ["000001", "600519", "000001"])
        self.assertEqual(detail["stocks"][2]["outcome"], "duplicate")
        self.assertEqual(detail["readAs"]["supplemented"], "true")

    def test_link_cannot_be_confirmed_without_codes(self) -> None:
        result = submit(self.core, "l-3", [declaration("问财链接", stage(self.core, LINK_SAMPLE), kind="link")])
        batch = result["result"]["sources"][0]
        error = conflict(
            self,
            lambda: resolve(self.core, "r-link-2", batch["batchId"], sheet="x"),
            protocol.ERR_INVALID_INPUT,
        )
        self.assertIn("补录", error.message)


class RetryTest(ImportTestBase):
    def rejected_batch(self) -> dict:
        result = submit(
            self.core,
            "bad-1",
            [declaration("粘贴文本", stage(self.core, "000001\n这不是代码\n"), kind="text")],
        )
        return result["result"]["sources"][0]

    def test_retry_reruns_from_the_retained_original(self) -> None:
        batch = self.rejected_batch()
        self.assertEqual(batch["status"], "rejected")
        # 解析失败是确定性的：重试不会改变结论，界面不把它标成"值得重试"。
        self.assertFalse(batch["retryable"])
        again = retry(self.core, "retry-1", batch["batchId"])
        self.assertEqual(again["status"], "committed")
        self.assertEqual(again["result"]["outcome"], "resolved")
        current = again["result"]["batch"]
        self.assertEqual(current["status"], "rejected")
        self.assertEqual(current["error"]["code"], "parse-failed")
        self.assertEqual([step["action"] for step in current["resolved"]["steps"]], ["retry"])
        self.assertEqual(current["importDate"], batch["importDate"])
        self.assertEqual(self.batches()["total"], 1)
        self.assertEqual(self.core.read("candidate.queue", {})["total"], 0)

    def test_retry_only_applies_to_rejected_batches(self) -> None:
        result = submit(self.core, "ok-1", [declaration("a.csv", stage(self.core, "代码\n000001\n"))])
        batch = result["result"]["sources"][0]
        self.assertFalse(batch["retryable"])
        error = conflict(self, lambda: retry(self.core, "retry-2", batch["batchId"]))
        self.assertIn("当前状态为 published", error.message)

    def test_retry_without_the_archive_explains_how_to_resubmit(self) -> None:
        batch = self.rejected_batch()
        archive = self.core.data_dir / "imports" / batch["sourceRef"]
        archive.unlink()
        error = conflict(self, lambda: retry(self.core, "retry-3", batch["batchId"]))
        self.assertIn("用新的请求重新选择同一份文件", error.message)
        self.assertEqual(self.batches()["total"], 1)

    def test_batch_actions_refuse_a_replaced_archive(self) -> None:
        for action, filename, expected_status in (
            ("resolve", "two-code-columns.xlsx", "awaiting_selection"),
            ("retry", "formula-no-cache.xlsx", "rejected"),
        ):
            with self.subTest(action=action):
                submitted = submit(
                    self.core, f"original-{action}",
                    [declaration(filename, stage(self.core, xlsx(filename)), kind="xlsx")],
                )
                batch = submitted["result"]["sources"][0]
                archive = self.core.data_dir / "imports" / batch["sourceRef"]
                archive.write_bytes(xlsx("wencai-new-high-120d.xlsx"))
                request_id = f"replaced-{action}"
                choice = {"columnIndex": 0} if action == "resolve" else {}
                error = conflict(
                    self, lambda: self.core.execute(
                        request_id, "web-panel",
                        {"name": f"import.{action}", "input": {"batchId": batch["batchId"], **choice}},
                    ),
                )
                self.assertIn("用新的请求重新选择同一份文件", error.message)
                detail = self.core.read("import.batch", {"batchId": batch["batchId"]})
                self.assertEqual(detail["status"], expected_status)
                self.assertEqual(detail["sourceDigest"], batch["sourceDigest"])
                self.assertEqual(detail["stocks"], [])
                conflict(
                    self, lambda: self.core.receipt(request_id),
                    protocol.ERR_RECEIPT_NOT_FOUND,
                )
        self.assertEqual(self.core.read("candidate.queue", {})["total"], 0)


class DraftTest(ImportTestBase):
    def draft(self) -> dict:
        return self.core.read("import.draft", {})

    def write(self, request_id: str, body: str, expected_revision: int) -> dict:
        return self.core.execute(
            request_id,
            "web-panel",
            {"name": "import.draft.write", "input": {"body": body, "expectedRevision": expected_revision}},
        )

    def handoff(self, request_id: str, codes: list[str], source: str = "问财结果", **input_fields) -> dict:
        return self.core.execute(
            request_id,
            "web-panel",
            {"name": "import.draft.handoff", "input": {"codes": codes, "source": source, **input_fields}},
        )

    def apply(self, request_id: str, handoff_id: str, mode: str, expected_revision: int) -> dict:
        return self.core.execute(
            request_id,
            "web-panel",
            {
                "name": "import.draft.apply",
                "input": {"handoffId": handoff_id, "mode": mode, "expectedRevision": expected_revision},
            },
        )

    def test_draft_starts_empty_and_says_what_to_do(self) -> None:
        view = self.draft()
        self.assertIsNone(view["draft"])
        self.assertIsNone(view["handoff"])
        self.assertIn("还没有代码草稿", view["nextStep"])

    def test_saved_draft_survives_a_restart_and_keeps_editing_possible(self) -> None:
        written = self.write("d-1", "000001\n600519", 0)
        self.assertEqual(written["status"], "committed")
        self.assertEqual(written["result"]["draft"]["revision"], 1)
        self.assertEqual(written["result"]["draft"]["lineCount"], 2)
        self.restart()
        view = self.draft()
        self.assertEqual(view["draft"]["body"], "000001\n600519")
        self.assertEqual(view["draft"]["revision"], 1)
        edited = self.write("d-2", "000001\n600519\n300750", 1)
        self.assertEqual(edited["result"]["draft"]["revision"], 2)
        # 别处改过之后用旧修订保存：明确冲突，不覆盖正在编辑的内容。
        error = conflict(self, lambda: self.write("d-3", "600000", 1))
        self.assertIn("当前修订 2", error.message)
        self.assertEqual(self.draft()["draft"]["body"], "000001\n600519\n300750")

    def test_saving_the_same_request_twice_does_not_bump_the_revision(self) -> None:
        self.write("d-4", "000001", 0)
        replay = self.write("d-4", "000001", 0)
        self.assertEqual(replay["status"], "replayed")
        self.assertEqual(replay["result"]["draft"]["revision"], 1)

    def test_handoff_waits_for_a_user_decision_and_does_not_touch_the_draft(self) -> None:
        self.write("d-5", "000001", 0)
        received = self.handoff("h-1", ["600519", "688981", "600519", " "])
        self.assertEqual(received["status"], "committed")
        self.assertEqual(received["result"]["handoff"]["codeCount"], 2)
        # 草稿卡显示“预填了什么”：只带几个代码，完整正文仍由用户决定后才写入。
        self.assertEqual(received["result"]["handoff"]["codePreview"], ["600519", "688981"])
        view = self.draft()
        self.assertEqual(view["draft"]["body"], "000001")
        self.assertEqual(view["handoff"]["source"], "问财结果")
        self.assertEqual(view["handoff"]["codePreview"], ["600519", "688981"])
        self.assertIn("有新的选股结果交接", view["nextStep"])
        self.assertEqual(self.core.read("candidate.queue", {})["total"], 0)

    def test_handoff_preview_is_capped_but_all_codes_reach_the_draft(self) -> None:
        codes = [f"{index:06d}" for index in range(1, 11)]
        received = self.handoff("h-preview", codes)
        preview = received["result"]["handoff"]["codePreview"]
        self.assertEqual(len(preview), 8)
        self.assertEqual(preview, codes[:8])
        self.assertEqual(received["result"]["handoff"]["codeCount"], 10)
        applied = self.apply(
            "h-preview-apply",
            received["result"]["handoff"]["handoffId"],
            "replace",
            0,
        )
        self.assertEqual(applied["status"], "committed")
        self.assertEqual(self.draft()["draft"]["body"], "\n".join(codes))

    def test_requested_prefill_is_atomic_and_preserves_a_nonempty_draft(self) -> None:
        codes = ["000001", "600519"]
        received = self.handoff("h-prefill", codes, prefillIfEmpty=True)
        self.assertEqual(received["result"]["handoff"]["appliedMode"], "replace")
        self.assertEqual(self.handoff("h-prefill", codes, prefillIfEmpty=True)["status"], "replayed")
        self.restart()
        self.assertEqual(self.draft()["draft"]["body"], "000001\n600519")
        self.assertEqual(self.draft()["draft"]["revision"], 1)
        self.assertIsNone(self.draft()["handoff"])
        waiting = self.handoff("h-preserve", ["000002"], prefillIfEmpty=True)
        self.assertIsNone(waiting["result"]["handoff"]["appliedAt"])
        self.assertEqual(self.draft()["draft"]["body"], "000001\n600519")
        self.assertEqual(self.draft()["handoff"]["codePreview"], ["000002"])
        self.assertEqual(self.core.read("candidate.queue", {})["total"], 0)

    def test_a_new_handoff_supersedes_the_pending_one(self) -> None:
        first = self.handoff("h-s1", ["600519"], source="问财结果 A")
        first_id = first["result"]["handoff"]["handoffId"]
        second = self.handoff("h-s2", ["600000"], source="问财结果 B")
        second_id = second["result"]["handoff"]["handoffId"]
        self.assertIn("取代", second["result"]["nextStep"])
        self.assertEqual(self.draft()["handoff"]["handoffId"], second_id)
        # 只保留一次待处理交接：被取代的那次已经结束，不能再应用。
        conflict(self, lambda: self.apply("a-s1", first_id, "append", 0))
        applied = self.apply("a-s2", second_id, "append", 0)
        self.assertEqual(applied["status"], "committed")
        self.assertEqual(self.draft()["draft"]["body"], "600000")

    def test_replace_append_and_keep_are_the_user_choices(self) -> None:
        self.write("d-6", "000001", 0)
        first = self.handoff("h-2", ["600519", "688981"])
        handoff_id = first["result"]["handoff"]["handoffId"]

        applied = self.apply("a-1", handoff_id, "append", 1)
        self.assertEqual(applied["result"]["draft"]["revision"], 2)
        self.assertEqual(self.draft()["draft"]["body"], "000001\n600519\n688981")
        self.assertIsNone(self.draft()["handoff"])
        # 同一次交接处理完就不能再用新的请求重复应用。
        error = conflict(self, lambda: self.apply("a-2", handoff_id, "replace", 2))
        self.assertIn("已经处理过", error.message)

        second = self.handoff("h-3", ["000001"])
        replaced = self.apply("a-3", second["result"]["handoff"]["handoffId"], "replace", 2)
        self.assertEqual(replaced["result"]["draft"]["revision"], 3)
        self.assertEqual(self.draft()["draft"]["body"], "000001")

        third = self.handoff("h-4", ["600000"])
        kept = self.apply("a-4", third["result"]["handoff"]["handoffId"], "keep", 3)
        self.assertEqual(kept["result"]["draft"]["revision"], 3)
        self.assertEqual(kept["result"]["handoff"]["appliedMode"], "keep")
        self.assertIn("保留当前编辑", kept["result"]["nextStep"])
        self.assertEqual(self.draft()["draft"]["body"], "000001")
        self.assertIsNone(self.draft()["handoff"])

    def test_handoff_validation(self) -> None:
        for codes in ([], ["  "], [123]):
            with self.subTest(codes=codes):
                conflict(
                    self,
                    lambda codes=codes: self.handoff("h-bad", codes),
                    protocol.ERR_INVALID_INPUT,
                )
        conflict(self, lambda: self.handoff("h-bad-2", ["000001"], source=""), protocol.ERR_INVALID_INPUT)

    def test_only_an_explicit_submit_publishes_candidates(self) -> None:
        self.write("d-7", "000001\n600519", 0)
        exchange = self.handoff("h-5", ["600000"])
        self.apply("a-5", exchange["result"]["handoff"]["handoffId"], "append", 1)
        self.assertEqual(self.draft()["draft"]["body"], "000001\n600519\n600000")
        self.assertEqual(self.core.read("candidate.queue", {})["total"], 0)

        body = self.draft()["draft"]["body"]
        result = submit(self.core, "submit-draft-1", [declaration("粘贴文本", stage(self.core, body), kind="text")])
        source = result["result"]["sources"][0]
        self.assertEqual(source["status"], "published")
        self.assertEqual(source["counts"]["recognized"], 3)
        self.assertEqual(self.core.read("candidate.queue", {})["total"], 3)


    def test_handoff_request_ids_with_a_shared_prefix_are_distinct(self) -> None:
        prefix = "query-session-" * 5
        first = self.handoff(f"{prefix}-first", ["000001"])["result"]["handoff"]
        second = self.handoff(f"{prefix}-second", ["600519"])["result"]["handoff"]
        self.assertNotEqual(first["handoffId"], second["handoffId"])
        self.assertEqual(self.draft()["handoff"]["handoffId"], second["handoffId"])


if __name__ == "__main__":
    unittest.main()

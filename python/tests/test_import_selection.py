"""批次内确认、重试与问财待提交：真实 Core 入口上的行为测试。

覆盖：文本/XLSX/链接来源发布、混合提交的逐来源状态、待选择选项与最小预览、
选工作表再选代码列、补录链接代码沿用原导入日、从保留原件重试，
以及问财待提交来源的登记、移除和显式提交。
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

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


class DraftRemovalMigrationTest(ImportTestBase):
    def setUp(self) -> None:
        # v28 尚未从数据库加载证券名单，也没有待中断的新版业务计划。
        with (
            patch("dailyscreen_plugin.storage.SCHEMA_VERSION", 28),
            patch("dailyscreen_plugin.collaboration.business.interrupt"),
            patch("dailyscreen_plugin.collaboration.history.cleanup"),
            patch("dailyscreen_plugin.market.security_lists.restore"),
        ):
            super().setUp()

    def test_upgrade_removes_drafts_and_preserves_published_imports(self) -> None:
        # v28 尚无独立的导入设置表，按旧版关闭自动补取的情形发布。
        with patch.object(self.core, "_import_enabled", return_value=False):
            submitted = submit(
                self.core, "formal-import", [declaration("sample.txt", stage(self.core, "000001"), "text")],
            )
        batch_id = submitted["result"]["sources"][0]["batchId"]
        batch = self.batch_detail(batch_id)
        storage = self.core.storage
        stamp = "2026-11-16T01:00:00Z"
        with storage.transaction() as conn:
            conn.execute("INSERT INTO import_drafts VALUES (?, ?, 1, ?)", ("codes", "600519", stamp))
            conn.execute(
                "INSERT INTO import_handoffs (handoff_id, source, codes, created_at) VALUES (?, ?, ?, ?)",
                ("old-handoff", "问财结果", '["600519"]', stamp),
            )
        old_commands = ("import.draft.write", "import.draft.handoff", "import.draft.apply")
        for command in old_commands:
            storage.record_receipt(
                request_id=command, command_name=command, actor_id="web-panel",
                status="committed", created_at=stamp, fingerprint=command, result={"removedOnUpgrade": True},
            )
        receipt = storage.get_receipt("formal-import")

        self.restart()

        storage = self.core.storage
        self.assertGreater(storage.schema_version, 28)
        self.assertEqual(storage.connection.execute(
            "SELECT name FROM sqlite_master WHERE name IN ('import_drafts', 'import_handoffs')"
        ).fetchall(), [])
        self.assertEqual(self.core.read("import.handoffs", {})["sources"], [])
        for command in old_commands:
            self.assertIsNone(storage.get_receipt(command))
        self.assertEqual(storage.get_receipt("formal-import"), receipt)
        self.assertEqual(self.batch_detail(batch_id), batch)
        # 升级后第一次读取生成默认工作队列：已发布导入的候选仍在。
        self.assertEqual(self.core.read("candidate.queue", {})["total"], 1)


class PendingHandoffTest(ImportTestBase):
    def handoff(self, request_id, codes):
        return self.core.execute(request_id, "web-panel", {
            "name": "import.handoff.receive", "input": {"codes": codes, "source": "问财结果"},
        })

    def test_import_record_keeps_long_wencai_question(self):
        name = "问财结果 · 近二十个交易日成交量逐步放大，收盘价突破前期平台高点，按成交额从高到低排列"
        source = self.core.execute("question", "web-panel", {
            "name": "import.handoff.receive", "input": {"codes": ["000001"], "source": name},
        })["result"]["handoff"]
        submit(self.core, "question-import", [declaration(source["name"], source["stagingId"], kind="text")])
        page = self.core.read("security.detail", {"securityId": "000001.SZ", "records": "imports"})
        self.assertEqual(page["days"][0]["batches"][0]["name"], name)

    def test_handoffs_survive_restart_and_only_the_submitted_sources_are_consumed(self):
        first = self.handoff("handoff-a", ["000001", "000001", "600519"])["result"]["handoff"]
        second = self.handoff("handoff-b", ["600000"])["result"]["handoff"]
        self.assertEqual(first["codeCount"], 2)
        self.assertEqual(self.handoff("handoff-a", ["000001", "000001", "600519"])["status"], "replayed")
        self.restart()
        self.assertEqual(self.core.read("import.handoffs")["sources"], [first, second])
        self.assertEqual(self.core.read("candidate.queue")["total"], 0)
        declarations = [declaration(first["name"], first["stagingId"], kind="text"),
                        declaration("本地文本", stage(self.core, b"600000"), kind="text")]
        result = submit(self.core, "handoff-mixed", declarations)["result"]
        self.assertEqual([row["name"] for row in result["sources"]], ["问财结果", "本地文本"])
        self.assertEqual(result["sources"][0]["counts"]["recognized"], 2)
        self.assertEqual(self.core.read("import.handoffs")["sources"], [second])
        self.assertEqual(submit(self.core, "handoff-mixed", declarations)["status"], "replayed")

    def test_removed_handoff_cannot_be_submitted_and_rejection_keeps_other_sources(self):
        first = self.handoff("handoff-remove", ["000001"])["result"]["handoff"]
        keep = self.handoff("handoff-keep", ["600519"])["result"]["handoff"]
        self.core.execute("remove", "web-panel", {
            "name": "import.handoff.remove", "input": {"stagingIds": [first["stagingId"]]},
        })
        self.restart()
        selected = [declaration(row["name"], row["stagingId"], kind="text") for row in (keep, first)]
        conflict(self, lambda: submit(self.core, "removed", selected), protocol.ERR_STATE_CONFLICT)
        self.assertEqual(self.core.read("import.handoffs")["sources"], [keep])
        self.assertEqual(self.core.read("candidate.queue")["total"], 0)

    def test_rejects_empty_or_non_string_codes(self):
        for index, codes in enumerate(([], [" "], [123])):
            conflict(self, lambda: self.handoff(f"bad-{index}", codes), protocol.ERR_INVALID_INPUT)

if __name__ == "__main__":
    unittest.main()

"""导入服务的行为测试：真实临时 SQLite + 真实 Core 入口。

覆盖：受理身份（重放、冲突）、CSV 发布计数、同日与跨日入选、逐股明细、
零结果/全未识别/被拒/待选择的区分、读取投影与恢复。期望值是手写字面量。
"""

from __future__ import annotations

import hashlib
import json
import sys
import tempfile
import unittest
import uuid
from datetime import datetime, timedelta
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from dailyscreen_plugin import protocol  # noqa: E402
from dailyscreen_plugin.core import Core, CoreError  # noqa: E402
from dailyscreen_plugin.imports import store as import_store  # noqa: E402
from dailyscreen_plugin.imports.service import source_archive_name  # noqa: E402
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
    """可拨动的时钟；导入日只取北京时间日期。"""

    def __init__(self, start: datetime) -> None:
        self.value = start

    def __call__(self) -> datetime:
        return self.value

    def advance(self, **delta: int) -> None:
        self.value = self.value + timedelta(**delta)


def beijing(text: str) -> datetime:
    return datetime.fromisoformat(text).replace(tzinfo=BEIJING)


def stage(core: Core, content: str | bytes, *, encoding: str = "utf-8") -> str:
    data = content.encode(encoding) if isinstance(content, str) else content
    staging = core.data_dir / "staging"
    staging.mkdir(parents=True, exist_ok=True)
    staging_id = uuid.uuid4().hex
    (staging / staging_id).write_bytes(data)
    return staging_id


def declaration(name: str, staging_id: str, kind: str = "csv") -> dict[str, str]:
    return {"kind": kind, "name": name, "stagingId": staging_id}


def submit(
    core: Core,
    request_id: str,
    sources: list[dict[str, str]],
    *,
    actor: str = "web-panel",
) -> dict:
    return core.execute(
        request_id,
        actor,
        {"name": "import.submit", "input": {"sources": sources}},
    )


class ImportTestBase(unittest.TestCase):
    clock_start = "2026-11-16T09:00:00+08:00"

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name) / "data"
        self.clock = StepClock(beijing(self.clock_start))
        self.core = self._open()
        self.addCleanup(self._close)

    def _open(self) -> Core:
        # 导入夹具也会打开 v28 旧库，当时没有 daily_work，不能启动当前版本的监控补算。
        return Core(self.data_dir, clock=self.clock, catalog=CATALOG, monitoring_auto=False)

    def _close(self) -> None:
        self.core.close()

    def restart(self) -> None:
        """模拟进程重启：关掉 Core，用同一数据目录重新打开。"""
        self.core.close()
        self.core = self._open()

    def batch_detail(self, batch_id: str) -> dict:
        return self.core.read("import.batch", {"batchId": batch_id})

    def batches(self, limit: int = 20) -> dict:
        return self.core.read("import.batches", {"limit": limit})


class SubmitTest(ImportTestBase):
    def test_publishes_a_csv_with_counts_and_per_stock_results(self) -> None:
        sid = stage(self.core, "代码,名称\n000001,平安银行\n600000,浦发银行\n000002,未知\n000001,重复\n")
        result = submit(self.core, "imp-1", [declaration("a.csv", sid)])

        self.assertEqual(result["status"], "committed")
        self.assertEqual(result["result"]["importDate"], "2026-11-16")
        self.assertTrue(result["result"]["complete"])
        source = result["result"]["sources"][0]
        self.assertEqual(source["status"], "published")
        self.assertEqual(source["name"], "a.csv")
        self.assertEqual(source["kind"], "csv")
        self.assertEqual(
            source["counts"],
            {
                "declared": 4,
                "parsed": 4,
                "unique": 3,
                "recognized": 2,
                "skipped": 1,
                "new": 2,
                "merged": 0,
                "reopened": 0,
            },
        )
        self.assertIn("开始归类", source["nextStep"])
        # 结果摘要不带逐股明细：一次响应必须装得进一帧
        self.assertNotIn("stocks", source)
        # 来源内容与读法可查证：摘要 + 实际编码/分隔符/代码列
        self.assertEqual(source["sourceDigest"], hashlib.sha256("代码,名称\n000001,平安银行\n600000,浦发银行\n000002,未知\n000001,重复\n".encode()).hexdigest())
        self.assertEqual(source["readAs"]["encoding"], "utf-8")
        self.assertEqual(source["readAs"]["delimiter"], ",")
        self.assertEqual(source["readAs"]["code_column"], "代码")
        self.assertEqual(source["readAs"]["has_header"], "true")

        detail = self.batch_detail(source["batchId"])
        self.assertEqual(detail["stockTotal"], 4)
        self.assertEqual(
            [(row["normalizedCode"], row["outcome"], row["effect"]) for row in detail["stocks"]],
            [
                ("000001", "imported", "new"),
                ("600000", "imported", "new"),
                ("000002", "skipped", None),
                ("000001", "duplicate", None),
            ],
        )
        recognized = detail["stocks"][0]
        self.assertEqual((recognized["code"], recognized["exchange"], recognized["name"]), ("000001", "SZ", "平安银行"))
        self.assertIn("未在权威证券库中识别", detail["stocks"][2]["reason"])

        receipt = self.core.receipt("imp-1")
        self.assertEqual(receipt["result"], result["result"])

    def test_replay_returns_the_same_receipt_without_new_batches(self) -> None:
        sid = stage(self.core, "代码\n000001\n")
        sources = [declaration("a.csv", sid)]
        first = submit(self.core, "imp-replay", sources)
        total_before = self.batches()["total"]

        replay = submit(self.core, "imp-replay", sources)
        self.assertEqual(replay["status"], "replayed")
        self.assertEqual(replay["receipt"]["createdAt"], first["receipt"]["createdAt"])
        self.assertEqual(replay["result"], first["result"])
        self.assertEqual(self.batches()["total"], total_before)
        # 重放不重复发布：候选仍只有一只，来源证据只有一条
        queue = self.core.read("candidate.queue", {})
        self.assertEqual(queue["total"], 1)
        self.assertEqual(queue["items"][0]["sourceCount"], 1)

    def test_replaced_content_with_the_same_request_id_conflicts(self) -> None:
        first_id = stage(self.core, "代码\n000001\n")
        submit(self.core, "imp-swap", [declaration("a.csv", first_id)])
        other_id = stage(self.core, "代码\n600000\n")

        with self.assertRaises(CoreError) as caught:
            submit(self.core, "imp-swap", [declaration("a.csv", other_id)])
        self.assertEqual(caught.exception.code, protocol.ERR_REQUEST_CONFLICT)
        self.assertEqual(self.batches()["total"], 1)

    def test_same_content_uploaded_again_replays_the_committed_receipt(self) -> None:
        content = "代码\n000001\n"
        first = submit(self.core, "imp-same", [declaration("a.csv", stage(self.core, content))])
        # 响应丢失后用户把同一份文件重新选了一遍：内容相同、上传引用不同，仍是同一次提交
        replay = submit(self.core, "imp-same", [declaration("a.csv", stage(self.core, content))])
        self.assertEqual(replay["status"], "replayed")
        self.assertEqual(replay["result"], first["result"])
        self.assertEqual(self.batches()["total"], 1)
        # 重放不产生新批次：候选与来源证据都没有增加
        self.assertEqual(self.core.read("candidate.queue", {})["items"][0]["sourceCount"], 1)

    def test_different_content_uploaded_after_commit_conflicts(self) -> None:
        submit(self.core, "imp-other", [declaration("a.csv", stage(self.core, "代码\n000001\n"))])
        with self.assertRaises(CoreError) as caught:
            submit(self.core, "imp-other", [declaration("a.csv", stage(self.core, "代码\n600000\n"))])
        self.assertEqual(caught.exception.code, protocol.ERR_REQUEST_CONFLICT)
        self.assertEqual(self.batches()["total"], 1)

    def test_changed_actor_or_source_count_conflicts(self) -> None:
        sid = stage(self.core, "代码\n000001\n")
        submit(self.core, "imp-actor", [declaration("a.csv", sid)])
        with self.assertRaises(CoreError) as caught:
            submit(self.core, "imp-actor", [declaration("a.csv", sid)], actor="another")
        self.assertEqual(caught.exception.code, protocol.ERR_REQUEST_CONFLICT)

        second = stage(self.core, "代码\n600000\n")
        with self.assertRaises(CoreError) as caught:
            submit(self.core, "imp-actor", [declaration("a.csv", sid), declaration("b.csv", second)])
        self.assertEqual(caught.exception.code, protocol.ERR_REQUEST_CONFLICT)

    def test_other_commands_cannot_claim_a_recorded_request(self) -> None:
        sid = stage(self.core, "代码\n000001\n")
        with mock.patch.object(import_store, "insert_batch", side_effect=RuntimeError("模拟中断")):
            with self.assertRaises(RuntimeError):
                submit(self.core, "imp-owned", [declaration("a.csv", sid)])

        with self.assertRaises(CoreError) as caught:
            self.core.execute("imp-owned", "web-panel", {"name": "smoke.echo", "input": {"message": "借身份"}})
        self.assertEqual(caught.exception.code, protocol.ERR_REQUEST_CONFLICT)

        resumed = submit(self.core, "imp-owned", [declaration("a.csv", sid)])
        self.assertEqual(resumed["status"], "committed")
        self.assertEqual(resumed["result"]["sources"][0]["counts"]["recognized"], 1)

    def test_same_day_second_source_only_appends_evidence(self) -> None:
        first = submit(self.core, "imp-day1", [declaration("a.csv", stage(self.core, "代码\n000001\n"))])
        self.assertEqual(first["result"]["sources"][0]["counts"]["new"], 1)

        second = submit(
            self.core,
            "imp-day1b",
            [declaration("b.csv", stage(self.core, "代码,名称\n000001,平安银行\n600000,浦发银行\n"))],
        )
        source = second["result"]["sources"][0]
        self.assertEqual(source["counts"]["recognized"], 2)
        self.assertEqual((source["counts"]["new"], source["counts"]["merged"]), (1, 0))
        detail = self.batch_detail(source["batchId"])
        effects = {row["normalizedCode"]: row["effect"] for row in detail["stocks"]}
        self.assertEqual(effects, {"000001": "source_only", "600000": "new"})

        queue = self.core.read("candidate.queue", {})
        by_code = {item["code"]: item for item in queue["items"]}
        self.assertEqual(by_code["000001"]["sourceCount"], 2)
        self.assertEqual(by_code["000001"]["lastSelectedOn"], "2026-11-16")
        self.assertEqual(by_code["600000"]["sourceCount"], 1)

    def test_cross_day_second_selection_merges_unprocessed_candidate(self) -> None:
        submit(self.core, "imp-d1", [declaration("a.csv", stage(self.core, "代码\n000001\n"))])
        self.clock.advance(days=1)
        second = submit(self.core, "imp-d2", [declaration("a.csv", stage(self.core, "代码\n000001\n"))])
        source = second["result"]["sources"][0]
        self.assertEqual(source["importDate"], "2026-11-17")
        self.assertEqual((source["counts"]["new"], source["counts"]["merged"]), (0, 1))
        detail = self.batch_detail(source["batchId"])
        self.assertEqual(detail["stocks"][0]["effect"], "merged")

        queue = self.core.read("candidate.queue", {})
        self.assertEqual(queue["total"], 1)
        self.assertEqual(queue["items"][0]["lastSelectedOn"], "2026-11-17")
        self.assertEqual(queue["items"][0]["sourceCount"], 2)

    def test_reopened_candidate_returns_to_pending(self) -> None:
        submit(self.core, "imp-p1", [declaration("a.csv", stage(self.core, "代码\n000001\n"))])
        submit(self.core, "imp-p2", [declaration("b.csv", stage(self.core, "代码\n600000\n"))])
        # 模拟后续工单的人工处理：状态改成已归类（归类入口会写这一列）
        with self.core.storage.transaction() as conn:
            conn.execute("UPDATE candidates SET state = 'dismissed' WHERE security_id = '000001.SZ'")
        self.clock.advance(days=1)
        third = submit(self.core, "imp-p3", [declaration("c.csv", stage(self.core, "代码\n000001\n"))])
        source = third["result"]["sources"][0]
        self.assertEqual((source["counts"]["new"], source["counts"]["merged"], source["counts"]["reopened"]), (0, 0, 1))
        detail = self.batch_detail(source["batchId"])
        self.assertEqual(detail["stocks"][0]["effect"], "reopened")
        self.core.execute("start", "web-panel", {"name": "candidate.start", "input": {}})
        queue = self.core.read("candidate.queue", {})
        # Q20：导入本身不替换已有队列；开始最新归类后默认队列取最近一个导入日。
        self.assertEqual([item["code"] for item in queue["items"]], ["000001"])
        self.assertEqual(queue["items"][0]["state"], "pending")

    def test_mixed_sources_report_their_real_status(self) -> None:
        sources = [
            declaration("empty.csv", stage(self.core, "代码,名称\n")),
            declaration("unknown.csv", stage(self.core, "代码\n999999\n888888\n")),
            declaration("scan.pdf", stage(self.core, "%PDF-1.4\n"), kind="pdf"),
            declaration("ambiguous.csv", stage(self.core, "代码,证券代码\n000001,600000\n")),
            declaration("good.csv", stage(self.core, "代码\n000001\n")),
            declaration("undecodable.csv", stage(self.core, "代码,名称\n000001,平安银行\n".encode("utf-16"))),
        ]
        result = submit(self.core, "imp-mixed", sources)
        self.assertEqual(result["status"], "committed")
        by_name = {source["name"]: source for source in result["result"]["sources"]}
        statuses = [by_name[name]["status"] for name in ("empty.csv", "unknown.csv", "scan.pdf", "ambiguous.csv", "good.csv", "undecodable.csv")]
        self.assertEqual(statuses, ["empty", "all_unknown", "rejected", "awaiting_selection", "published", "rejected"])
        codes = [by_name[name]["error"]["code"] if by_name[name]["error"] else None for name in by_name]
        self.assertEqual(
            codes,
            [
                "empty-source",
                "all-securities-unknown",
                "unsupported-format",
                "ambiguous-code-column",
                None,
                "decode-failed",
            ],
        )
        self.assertIn("真实零结果", by_name["empty.csv"]["nextStep"])
        self.assertIn("不在权威证券名单", by_name["unknown.csv"]["nextStep"])
        self.assertIn("暂不支持", by_name["scan.pdf"]["error"]["message"])
        self.assertIn("确认工作表或代码列", by_name["ambiguous.csv"]["nextStep"])
        self.assertFalse(by_name["scan.pdf"]["retryable"])
        self.assertFalse(by_name["ambiguous.csv"]["retryable"])
        self.assertFalse(by_name["unknown.csv"]["retryable"])
        self.assertEqual(by_name["good.csv"]["counts"]["recognized"], 1)
        # 没发布的来源也要能说清它是怎么被读出来的（编码/分隔符），只有完全读不出时才是空
        self.assertEqual(by_name["empty.csv"]["readAs"]["encoding"], "utf-8")
        self.assertEqual(by_name["empty.csv"]["readAs"]["delimiter"], ",")
        self.assertEqual(by_name["ambiguous.csv"]["readAs"]["encoding"], "utf-8")
        self.assertEqual(by_name["ambiguous.csv"]["readAs"]["delimiter"], ",")
        self.assertIn("代码", by_name["ambiguous.csv"]["error"]["message"])
        self.assertEqual(by_name["scan.pdf"]["readAs"], {})
        self.assertEqual(by_name["undecodable.csv"]["readAs"], {})

        listed = self.batches()["batches"]
        self.assertEqual(len(listed), 6)
        self.assertEqual({batch["status"] for batch in listed}, set(statuses))

    def test_missing_staging_before_acceptance_prompts_reselection(self) -> None:
        missing_id = uuid.uuid4().hex
        with self.assertRaises(CoreError) as caught:
            submit(self.core, "imp-missing", [declaration("gone.csv", missing_id)])
        self.assertEqual(caught.exception.code, "staging-missing")
        self.assertIn("重新选择文件后再提交", caught.exception.message)
        # 什么都没受理：同一个 requestId 用重新上传的原件仍可提交
        good_id = stage(self.core, "代码\n000001\n")
        result = submit(self.core, "imp-missing", [declaration("gone.csv", good_id)])
        self.assertEqual(result["status"], "committed")

    def test_staging_files_are_cleaned_after_acceptance(self) -> None:
        sid = stage(self.core, "代码\n000001\n")
        submit(self.core, "imp-clean", [declaration("a.csv", sid)])
        staging = self.core.data_dir / "staging"
        self.assertEqual(list(staging.iterdir()), [])
        archive = self.core.data_dir / "imports"
        self.assertEqual(len([path for path in archive.iterdir() if path.suffix == ".src"]), 1)

    def test_limits_are_enforced_before_acceptance(self) -> None:
        many = []
        for index in range(31):
            many.append(declaration(f"a{index}.csv", stage(self.core, "代码\n000001\n")))
        with self.assertRaises(CoreError) as too_many:
            submit(self.core, "imp-many", many)
        self.assertEqual(too_many.exception.code, protocol.ERR_INVALID_INPUT)

        with self.assertRaises(CoreError) as bad_id:
            submit(self.core, "imp-bad", [declaration("a.csv", "../escape")])
        self.assertEqual(bad_id.exception.code, protocol.ERR_INVALID_INPUT)

        sid = stage(self.core, "代码\n000001\n")
        with self.assertRaises(CoreError) as duplicate:
            submit(self.core, "imp-dup", [declaration("a.csv", sid), declaration("b.csv", sid)])
        self.assertEqual(duplicate.exception.code, protocol.ERR_INVALID_INPUT)

        with self.assertRaises(CoreError) as empty_sources:
            submit(self.core, "imp-empty", [])
        self.assertEqual(empty_sources.exception.code, protocol.ERR_INVALID_INPUT)

    def test_total_source_size_is_capped_before_acceptance(self) -> None:
        # 每份 15MB（在 20MB 单来源上限内），三份合计 45MB 超过 40MB 总上限。
        chunk = b"0" * (15 * 1024 * 1024)
        sources = [
            declaration("a.csv", stage(self.core, chunk)),
            declaration("b.csv", stage(self.core, chunk)),
            declaration("c.csv", stage(self.core, chunk)),
        ]
        with self.assertRaises(CoreError) as caught:
            submit(self.core, "imp-big", sources)
        self.assertEqual(caught.exception.code, protocol.ERR_INVALID_INPUT)
        self.assertIn("总大小", caught.exception.message)
        self.assertEqual(self.batches()["total"], 0)
        self.assertEqual(self.core.read("import.requests", {})["total"], 0)


class DetailAndQueueTest(ImportTestBase):
    def test_batch_detail_pages_through_rows(self) -> None:
        rows = "\n".join(f"{600000 + index:06d}" for index in range(120))
        sid = stage(self.core, f"代码\n{rows}\n")
        result = submit(self.core, "imp-page", [declaration("big.csv", sid)])
        batch_id = result["result"]["sources"][0]["batchId"]

        first = self.batch_detail(batch_id)
        self.assertEqual(first["stockTotal"], 120)
        self.assertEqual(len(first["stocks"]), 100)
        self.assertEqual((first["limit"], first["offset"]), (100, 0))
        second = self.core.read("import.batch", {"batchId": batch_id, "limit": 100, "offset": 100})
        self.assertEqual(len(second["stocks"]), 20)
        self.assertEqual(second["stocks"][0]["label"], "第102行")

        with self.assertRaises(CoreError) as bad_limit:
            self.core.read("import.batch", {"batchId": batch_id, "limit": 0})
        self.assertEqual(bad_limit.exception.code, protocol.ERR_INVALID_INPUT)
        with self.assertRaises(CoreError) as missing:
            self.core.read("import.batch", {"batchId": "nope"})
        self.assertEqual(missing.exception.code, "not-found")

    def test_long_cells_are_clipped_so_one_detail_page_fits_in_a_frame(self) -> None:
        # 代码列里塞了很长的文本：回显必须截断，否则一整页明细就会超过宿主的 1 MiB 帧上限。
        long_rows = [f"{900000 + index:06d}" + "9" * 12000 for index in range(100)]
        content = "代码\n000001\n" + "\n".join(long_rows) + "\n"
        self.assertGreater(len(content), 1024 * 1024)
        result = submit(self.core, "imp-long", [declaration("long.csv", stage(self.core, content))])
        batch = result["result"]["sources"][0]
        detail = self.batch_detail(batch["batchId"])

        self.assertEqual(batch["counts"]["recognized"], 1)
        self.assertEqual(batch["counts"]["skipped"], 100)
        self.assertEqual(len(detail["stocks"]), 100)
        self.assertLessEqual(len(json.dumps(detail, ensure_ascii=False).encode("utf-8")), 64 * 1024)
        self.assertLessEqual(max(len(row["rawCode"]) for row in detail["stocks"]), 41)
        self.assertLessEqual(max(len(row["normalizedCode"]) for row in detail["stocks"]), 41)
        self.assertLessEqual(len(json.dumps(result["result"], ensure_ascii=False).encode("utf-8")), 16 * 1024)
        # 截断只影响回显：受理时保存的原件仍是完整内容，逐股身份也按全文区分
        archive = self.core.data_dir / "imports" / batch["sourceRef"]
        self.assertEqual(archive.read_bytes(), content.encode("utf-8"))
        self.assertNotIn("duplicate", {row["outcome"] for row in detail["stocks"]})

    def test_long_rows_written_by_an_older_build_are_clipped_when_read_back(self) -> None:
        sid = stage(self.core, "代码\n000001\n")
        result = submit(self.core, "imp-legacy", [declaration("a.csv", sid)])
        batch_id = result["result"]["sources"][0]["batchId"]
        long_text = "9" * 20000
        with self.core.storage.transaction() as conn:
            conn.execute(
                "UPDATE batch_stocks SET raw_code = ?, normalized_code = ? WHERE batch_id = ?",
                (long_text, long_text, batch_id),
            )
            conn.execute(
                "UPDATE import_batches SET error_code = 'legacy-note', error_message = ? WHERE batch_id = ?",
                ("很长的旧错误说明" * 4000, batch_id),
            )

        detail = self.batch_detail(batch_id)
        self.assertLessEqual(len(json.dumps(detail, ensure_ascii=False).encode("utf-8")), 64 * 1024)
        self.assertLessEqual(len(detail["stocks"][0]["rawCode"]), 41)
        self.assertLessEqual(len(detail["stocks"][0]["normalizedCode"]), 41)
        self.assertLessEqual(len(detail["error"]["message"]), 201)
        self.assertLessEqual(len(self.core.read("import.batches", {})["batches"][0]["error"]["message"]), 201)

    def test_wide_ambiguous_source_keeps_the_message_bounded(self) -> None:
        columns = 300
        header = ",".join(f"候选列{index}" for index in range(columns))
        row = ",".join(f"{600000 + index % 1000:06d}" for index in range(columns))
        sid = stage(self.core, f"{header}\n{row}\n{row}\n")
        result = submit(self.core, "imp-wide", [declaration("wide.csv", sid)])
        source = result["result"]["sources"][0]

        self.assertEqual(source["status"], "awaiting_selection")
        self.assertEqual(source["error"]["code"], "ambiguous-code-column")
        self.assertLessEqual(len(source["error"]["message"]), 201)
        self.assertIn("等 300 列", source["error"]["message"])
        self.assertLessEqual(len(json.dumps(result["result"], ensure_ascii=False).encode("utf-8")), 64 * 1024)
        self.assertEqual(self.core.receipt("imp-wide")["result"], result["result"])

    def test_recent_batches_can_be_paged(self) -> None:
        for index in range(3):
            submit(
                self.core,
                f"imp-list-{index}",
                [declaration(f"a{index}.csv", stage(self.core, f"代码\n{600000 + index:06d}\n"))],
            )
        first_page = self.core.read("import.batches", {"limit": 2, "offset": 0})
        self.assertEqual((first_page["total"], len(first_page["batches"]), first_page["offset"]), (3, 2, 0))
        second_page = self.core.read("import.batches", {"limit": 2, "offset": 2})
        self.assertEqual(len(second_page["batches"]), 1)
        self.assertEqual(second_page["batches"][0]["position"], 0)
        with self.assertRaises(CoreError) as bad_offset:
            self.core.read("import.batches", {"offset": "next"})
        self.assertEqual(bad_offset.exception.code, protocol.ERR_INVALID_INPUT)

    def test_queue_is_first_in_first_out_and_reports_totals(self) -> None:
        submit(self.core, "imp-q1", [declaration("a.csv", stage(self.core, "代码\n300750\n"))])
        submit(self.core, "imp-q2", [declaration("b.csv", stage(self.core, "代码\n000001\n600000\n"))])
        queue = self.core.read("candidate.queue", {"limit": 2, "offset": 0})
        self.assertEqual(queue["total"], 3)
        self.assertEqual([item["code"] for item in queue["items"]], ["300750", "000001"])
        self.assertEqual(queue["items"][0]["name"], "宁德时代")
        self.assertEqual(queue["items"][0]["exchange"], "SZ")

    def test_unfinished_request_is_listed_and_can_be_continued(self) -> None:
        first = stage(self.core, "代码\n000001\n")
        second = stage(self.core, "代码\n600000\n")
        sources = [declaration("a.csv", first), declaration("b.csv", second)]
        with mock.patch.object(import_store, "insert_batch", side_effect=RuntimeError("模拟首批落库前中断")):
            with self.assertRaises(RuntimeError):
                submit(self.core, "imp-unfinished", sources)
        self.restart()

        listed = self.core.read("import.requests", {})
        self.assertEqual(listed["total"], 1)
        entry = listed["requests"][0]
        self.assertEqual(entry["requestId"], "imp-unfinished")
        self.assertEqual(entry["importDate"], "2026-11-16")
        self.assertEqual([source["stagingId"] for source in entry["sources"]], [first, second])
        self.assertEqual([source["batchId"] for source in entry["sources"]], [None, None])
        self.assertEqual(
            [source["contentDigest"] for source in entry["sources"]],
            [hashlib.sha256("代码\n000001\n".encode("utf-8")).hexdigest(), hashlib.sha256("代码\n600000\n".encode("utf-8")).hexdigest()],
        )
        self.assertIn("2 个来源", entry["nextStep"])
        # 不用重新选择文件：原申请仍能用原身份续跑
        self.assertEqual(list((self.core.data_dir / "staging").iterdir()), [])

        resumed = submit(self.core, "imp-unfinished", sources)
        self.assertEqual(resumed["status"], "committed")
        self.assertEqual(resumed["result"]["importDate"], "2026-11-16")
        self.assertEqual(len(resumed["result"]["sources"]), 2)
        self.assertEqual(self.core.read("import.requests", {})["total"], 0)

    def test_reuploading_the_same_content_under_a_new_staging_id_can_resume(self) -> None:
        original = "代码\n000001\n"
        sources = [declaration("a.csv", stage(self.core, original))]
        with mock.patch.object(import_store, "insert_batch", side_effect=RuntimeError("模拟首批落库前中断")):
            with self.assertRaises(RuntimeError):
                submit(self.core, "imp-reupload", sources)
        self.restart()
        # 用户把同一份文件重新选了一遍：内容相同、上传引用不同，仍属同一次提交
        again = [declaration("a.csv", stage(self.core, original))]
        resumed = submit(self.core, "imp-reupload", again)
        self.assertEqual(resumed["status"], "committed")
        self.assertEqual(resumed["result"]["sources"][0]["status"], "published")
        self.assertEqual(resumed["result"]["importDate"], "2026-11-16")
        self.assertEqual([item["code"] for item in self.core.read("candidate.queue", {})["items"]], ["000001"])

    def test_reuploading_different_content_for_an_unfinished_request_conflicts(self) -> None:
        sources = [declaration("a.csv", stage(self.core, "代码\n000001\n"))]
        with mock.patch.object(import_store, "insert_batch", side_effect=RuntimeError("模拟首批落库前中断")):
            with self.assertRaises(RuntimeError):
                submit(self.core, "imp-swap-unfinished", sources)
        self.restart()
        replacement = [declaration("a.csv", stage(self.core, "代码\n600000\n"))]
        with self.assertRaises(CoreError) as caught:
            submit(self.core, "imp-swap-unfinished", replacement)
        self.assertEqual(caught.exception.code, protocol.ERR_REQUEST_CONFLICT)
        self.assertEqual(self.batches()["total"], 0)
        self.assertEqual([item["code"] for item in self.core.read("candidate.queue", {})["items"]], [])

    def test_between_batches_interruption_resumes_without_duplicates(self) -> None:
        sources = [
            declaration("a.csv", stage(self.core, "代码\n000001\n")),
            declaration("b.csv", stage(self.core, "代码\n600000\n")),
        ]
        real_insert = import_store.insert_batch
        calls = {"count": 0}

        def flaky(conn, draft):  # noqa: ANN001 - 测试用的故障注入
            calls["count"] += 1
            if calls["count"] == 2:
                raise RuntimeError("模拟批次之间中断")
            return real_insert(conn, draft)

        with mock.patch.object(import_store, "insert_batch", side_effect=flaky):
            with self.assertRaises(RuntimeError):
                submit(self.core, "imp-between", sources)
        self.assertEqual(self.batches()["total"], 1)
        self.assertIsNone(self.core.storage.get_receipt("imp-between"))
        self.restart()
        self.assertEqual(self.batches()["total"], 1)

        resumed = submit(self.core, "imp-between", sources)
        self.assertEqual(resumed["status"], "committed")
        self.assertEqual([source["status"] for source in resumed["result"]["sources"]], ["published", "published"])
        self.assertEqual(self.batches()["total"], 2)
        # 第一批没有重复发布：每只股票各一条来源证据
        detail_first = self.batch_detail(resumed["result"]["sources"][0]["batchId"])
        detail_second = self.batch_detail(resumed["result"]["sources"][1]["batchId"])
        self.assertEqual(detail_first["stocks"][0]["effect"], "new")
        self.assertEqual(detail_second["stocks"][0]["effect"], "new")
        queue = self.core.read("candidate.queue", {})
        self.assertEqual(sorted(item["code"] for item in queue["items"]), ["000001", "600000"])

    def test_missing_archive_at_resume_keeps_a_recoverable_failure(self) -> None:
        sources = [
            declaration("a.csv", stage(self.core, "代码\n000001\n")),
            declaration("b.csv", stage(self.core, "代码\n600000\n")),
        ]
        with mock.patch.object(import_store, "insert_batch", side_effect=RuntimeError("模拟首批落库前中断")):
            with self.assertRaises(RuntimeError):
                submit(self.core, "imp-lost", sources)
        self.restart()
        # 受理记录还在，但第一份原件被外部删掉：续跑要把这一份记成可查的失败，而不是整次失败
        (self.core.data_dir / "imports" / source_archive_name("imp-lost", 0)).unlink()
        resumed = submit(self.core, "imp-lost", sources)
        self.assertEqual(resumed["status"], "committed")
        first, second = resumed["result"]["sources"]
        self.assertEqual(first["status"], "rejected")
        self.assertEqual(first["error"]["code"], "source-missing")
        self.assertIn("重新选择同一份文件", first["nextStep"])
        self.assertEqual(second["status"], "published")
        self.assertEqual(self.core.receipt("imp-lost")["result"], resumed["result"])
        queue = self.core.read("candidate.queue", {})
        self.assertEqual([item["code"] for item in queue["items"]], ["600000"])

    def test_one_corrupt_archive_only_fails_its_own_source(self) -> None:
        sources = [
            declaration("a.csv", stage(self.core, "代码\n000001\n")),
            declaration("b.csv", stage(self.core, "代码\n600000\n")),
        ]
        with mock.patch.object(import_store, "insert_batch", side_effect=RuntimeError("模拟首批落库前中断")):
            with self.assertRaises(RuntimeError):
                submit(self.core, "imp-corrupt", sources)
        self.restart()
        # 第一份原件被外部改写：只有这一份失败，另一份照常续跑并落批次
        (self.core.data_dir / "imports" / source_archive_name("imp-corrupt", 0)).write_bytes("代码\n600000\n".encode("utf-8"))
        resumed = submit(self.core, "imp-corrupt", sources)
        self.assertEqual(resumed["status"], "committed")
        first, second = resumed["result"]["sources"]
        self.assertTrue(resumed["result"]["complete"])
        self.assertEqual(first["status"], "rejected")
        self.assertEqual(first["error"]["code"], "source-corrupt")
        self.assertIn("重新选择同一份文件", first["nextStep"])
        self.assertEqual(second["status"], "published")
        self.assertEqual([item["code"] for item in self.core.read("candidate.queue", {})["items"]], ["600000"])

    def test_reuploading_the_same_file_restores_a_missing_archive(self) -> None:
        content = "代码\n000001\n"
        sources = [
            declaration("a.csv", stage(self.core, content)),
            declaration("b.csv", stage(self.core, "代码\n600000\n")),
        ]
        with mock.patch.object(import_store, "insert_batch", side_effect=RuntimeError("模拟首批落库前中断")):
            with self.assertRaises(RuntimeError):
                submit(self.core, "imp-heal", sources)
        self.restart()
        archive = self.core.data_dir / "imports" / source_archive_name("imp-heal", 0)
        archive.unlink()

        # 用户把同一份文件重新选了一遍：这份来源可以继续，原件也随之补回
        healed = submit(self.core, "imp-heal", [declaration("a.csv", stage(self.core, content)), sources[1]])
        self.assertEqual(healed["status"], "committed")
        first, second = healed["result"]["sources"]
        self.assertEqual((first["status"], second["status"]), ("published", "published"))
        self.assertEqual(archive.read_bytes(), content.encode("utf-8"))
        self.assertEqual(list((self.core.data_dir / "staging").iterdir()), [])
        self.assertEqual(sorted(item["code"] for item in self.core.read("candidate.queue", {})["items"]), ["000001", "600000"])

    def test_a_new_staging_reference_must_be_verifiable_after_acceptance(self) -> None:
        content = "代码\n000001\n"
        submit(self.core, "imp-staged", [declaration("a.csv", stage(self.core, content))])
        recorded = import_store.list_sources(self.core.storage.connection, "imp-staged")[0]["declaration"]

        # 新的暂存引用但暂存里没有这份文件：无法核对内容，不能当成本来那份重放
        with self.assertRaises(CoreError) as caught:
            submit(self.core, "imp-staged", [declaration("a.csv", uuid.uuid4().hex)])
        self.assertEqual(caught.exception.code, protocol.ERR_REQUEST_CONFLICT)

        # 首次上传的那个引用允许已被正常清理：按原身份仍读回同一份回执
        replay = submit(self.core, "imp-staged", [declaration("a.csv", recorded.staging_id)])
        self.assertEqual(replay["status"], "replayed")

    def test_missing_archive_rejection_tells_the_user_to_import_it_again(self) -> None:
        content = "代码\n000001\n"
        sources = [
            declaration("a.csv", stage(self.core, content)),
            declaration("b.csv", stage(self.core, "代码\n600000\n")),
        ]
        with mock.patch.object(import_store, "insert_batch", side_effect=RuntimeError("模拟首批落库前中断")):
            with self.assertRaises(RuntimeError):
                submit(self.core, "imp-reopen", sources)
        self.restart()
        (self.core.data_dir / "imports" / source_archive_name("imp-reopen", 0)).unlink()

        # 第一次续跑：这份缺原件，落一条可查的拒绝；另一份照常发布
        broken = submit(self.core, "imp-reopen", sources)
        first, second = broken["result"]["sources"]
        self.assertEqual((first["status"], first["error"]["code"]), ("rejected", "source-missing"))
        self.assertEqual(second["status"], "published")
        # 回执已经写了：再传同一份文件只会读回这条结论，所以指引必须指向新请求
        self.assertIn("新的请求", first["nextStep"])
        self.assertEqual([item["code"] for item in self.core.read("candidate.queue", {})["items"]], ["600000"])

        # 旧回执里的指引会让用户再次续跑。读回时采用批次详情所用的新请求指引。
        legacy = json.loads(json.dumps(broken["result"]))
        legacy["sources"][0]["nextStep"] = "重新选择同一份文件会把原件补回来继续这个来源。"
        with self.core.storage.transaction() as conn:
            conn.execute("UPDATE receipts SET result_json = ? WHERE request_id = ?", (json.dumps(legacy), "imp-reopen"))
        self.assertEqual(self.core.receipt("imp-reopen")["result"], broken["result"])

        replay = submit(self.core, "imp-reopen", [declaration("a.csv", stage(self.core, content)), sources[1]])
        self.assertEqual(replay["status"], "replayed")
        self.assertEqual(replay["result"], broken["result"])

        # 真正的下一步：按新的请求重新导入这一份
        again = submit(self.core, "imp-reopen-2", [declaration("a.csv", stage(self.core, content))])
        self.assertEqual(again["result"]["sources"][0]["status"], "published")
        self.core.execute("reopen-start", "web-panel", {"name": "candidate.start", "input": {}})
        self.assertEqual(
            sorted(item["code"] for item in self.core.read("candidate.queue", {})["items"]),
            ["000001", "600000"],
        )

    def test_unreadable_archive_only_fails_its_own_source(self) -> None:
        sources = [
            declaration("a.csv", stage(self.core, "代码\n000001\n")),
            declaration("b.csv", stage(self.core, "代码\n600000\n")),
        ]
        with mock.patch.object(import_store, "insert_batch", side_effect=RuntimeError("模拟首批落库前中断")):
            with self.assertRaises(RuntimeError):
                submit(self.core, "imp-unreadable", sources)
        self.restart()
        # 同名目录占住这份原件：读取抛 PermissionError，和 Windows 上被独占打开同类
        archive = self.core.data_dir / "imports" / source_archive_name("imp-unreadable", 0)
        archive.unlink()
        archive.mkdir()

        resumed = submit(self.core, "imp-unreadable", sources)
        first, second = resumed["result"]["sources"]
        self.assertEqual(first["status"], "rejected")
        self.assertEqual(first["error"]["code"], "source-unreadable")
        self.assertIn("占用", first["nextStep"])
        self.assertEqual(second["status"], "published")
        self.assertTrue(resumed["result"]["complete"])

    def test_import_date_stays_on_the_first_beijing_day_across_midnight(self) -> None:
        # 受理发生在北京时间 23:50，重试时已经是第二天
        self.clock.value = beijing("2026-11-16T23:50:00+08:00")
        sources = [
            declaration("a.csv", stage(self.core, "代码\n000001\n")),
            declaration("b.csv", stage(self.core, "代码\n600000\n")),
        ]

        def crash_first(conn, draft):  # noqa: ANN001 - 测试用的故障注入
            raise RuntimeError("模拟首批落库前中断")

        with mock.patch.object(import_store, "insert_batch", side_effect=crash_first):
            with self.assertRaises(RuntimeError):
                submit(self.core, "imp-midnight", sources)
        self.restart()
        self.clock.advance(hours=1)
        resumed = submit(self.core, "imp-midnight", sources)
        self.assertEqual(resumed["result"]["importDate"], "2026-11-16")
        for source in resumed["result"]["sources"]:
            self.assertEqual(source["importDate"], "2026-11-16")
        self.assertEqual(sorted(item["lastSelectedOn"] for item in self.core.read("candidate.queue", {})["items"]), ["2026-11-16", "2026-11-16"])


if __name__ == "__main__":
    unittest.main()

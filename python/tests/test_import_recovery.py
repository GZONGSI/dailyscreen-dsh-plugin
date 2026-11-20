"""中断与续跑：真实 worker 进程 + 同一数据目录，三个中断点各跑一遍。

每个用例都用生产 worker 的 JSONL 入口提交请求；中断由 `support/crash_worker.py`
在进程内直接退出模拟（受理后首批落库前、批次之间、已提交但响应未到达），
随后用同一数据目录重启真实 worker，按原 requestId 读回或续跑。
"""

from __future__ import annotations

import json
import sqlite3
import sys
import tempfile
import unittest
import uuid
from contextlib import closing
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from support.worker_client import WorkerProcess  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from dailyscreen_plugin.imports.service import source_archive_name  # noqa: E402
from dailyscreen_plugin.storage import DB_FILENAME  # noqa: E402
from dailyscreen_plugin.transport import encode_frame  # noqa: E402

CRASH_SCRIPT = Path(__file__).resolve().parent / "support" / "crash_worker.py"
FIRST_DAY = "2026-11-16T09:00:00+08:00"
DAY_ONE = "2026-11-16"


def execute_frame(request_id: str, sources: list[dict[str, str]], *, actor: str = "recovery-test") -> dict[str, Any]:
    return {
        "id": f"frame-{request_id}-0",
        "method": "execute",
        "requestId": request_id,
        "actor": {"id": actor},
        "command": {"name": "import.submit", "input": {"sources": sources}},
    }


def command_frame(
    request_id: str, name: str, payload: dict[str, Any], *, actor: str = "recovery-test"
) -> dict[str, Any]:
    return {
        "id": f"frame-{request_id}",
        "method": "execute",
        "requestId": request_id,
        "actor": {"id": actor},
        "command": {"name": name, "input": payload},
    }


def read_frame(kind: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    return {"id": f"read-{kind}-{uuid.uuid4().hex[:8]}", "method": "read", "kind": kind, "input": payload or {}}


def receipt_frame(request_id: str) -> dict[str, Any]:
    return {"id": f"receipt-{request_id}", "method": "receipt", "requestId": request_id}


class RecoveryTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name) / "data"

    # --- 工具 ---

    def stage(self, content: str) -> str:
        return self.stage_bytes(content.encode("utf-8"))

    def stage_bytes(self, data: bytes) -> str:
        staging = self.data_dir / "staging"
        staging.mkdir(parents=True, exist_ok=True)
        staging_id = uuid.uuid4().hex
        (staging / staging_id).write_bytes(data)
        return staging_id

    def declaration(self, name: str, staging_id: str) -> dict[str, str]:
        return {"kind": "csv", "name": name, "stagingId": staging_id}

    def worker(self, *, now: str = FIRST_DAY, script: Path | None = None) -> WorkerProcess:
        process = WorkerProcess(self.data_dir, script=script, env_extra={"DAILYSCREEN_NOW": now})
        self.addCleanup(process.close)
        process.ready()
        return process

    def crash(self, mode: str, request_id: str, sources: list[dict[str, str]], *, now: str = FIRST_DAY) -> None:
        process = WorkerProcess(
            self.data_dir,
            script=CRASH_SCRIPT,
            env_extra={"DAILYSCREEN_NOW": now, "DAILYSCREEN_CRASH_MODE": mode},
        )
        self.addCleanup(process.close)
        process.ready()
        process.send(execute_frame(request_id, sources))
        with self.assertRaises(EOFError):
            process.next_frame(timeout=60)
        self.assertEqual(process.process.wait(timeout=30), 9)

    def read(self, worker: WorkerProcess, kind: str, payload: dict[str, Any] | None = None) -> Any:
        reply = worker.request(read_frame(kind, payload))
        self.assertTrue(reply["ok"], reply)
        return reply["result"]

    # --- 用例 ---

    def test_large_workspaces_and_legacy_browse_receipts_fit_worker_frames(self) -> None:
        snapshot = Path(__file__).resolve().parents[2] / "resources" / "securities.json"
        codes = [
            row["security_id"] for row in json.loads(snapshot.read_text(encoding="utf-8"))["securities"]
            if row["exchange"] in {"SH", "SZ"}
        ][:4000]
        worker = self.worker()
        source = self.declaration("market.csv", self.stage("code\n" + "\n".join(codes)))
        submitted = worker.request(execute_frame("large-queue", [source]))
        self.assertEqual(submitted["result"]["result"]["sources"][0]["counts"]["recognized"], 4000)
        first = self.read(worker, "candidate.queue", {"limit": 1})
        self.assertEqual((first["total"], first["pendingTotal"], len(first["items"])), (4000, 4000, 1))
        second = self.read(worker, "candidate.queue", {"limit": 1, "offset": 1000})
        self.assertEqual(second["selectionToken"], first["selectionToken"])
        self.assertNotEqual(second["items"], first["items"])
        item = second["items"][0]
        opened = worker.request(command_frame("large-open", "candidate.view", {"candidateId": item["candidateId"]}))
        self.assertTrue(opened["ok"], opened)
        result = opened["result"]["result"]
        self.assertEqual(result["pendingPosition"], 1001)
        self.assertEqual(worker.request(receipt_frame("large-open"))["result"]["result"], result)
        worker.close()

        # 旧版本把整个待归类池放进回执。重放只投影旧事实。
        with closing(sqlite3.connect(self.data_dir / DB_FILENAME)) as conn:
            saved = dict(result)
            saved["pending"] = [
                {**item, "candidateId": code} for code in codes
            ]
            saved.pop("pendingPosition")
            saved.pop("pendingTotal")
            conn.execute("UPDATE receipts SET result_json = ? WHERE request_id = ?", (json.dumps(saved), "large-open"))
            conn.execute(
                "INSERT INTO observation_memberships (security_id, group_id)"
                " SELECT security_id, 'default' FROM candidates"
            )
            conn.commit()
        reopened = self.worker()
        old_receipt = reopened.request(receipt_frame("large-open"))
        self.assertTrue(old_receipt["ok"], old_receipt)
        self.assertEqual(old_receipt["result"]["result"]["current"]["candidateId"], item["candidateId"])

        view = self.read(reopened, "observation.view")
        self.assertEqual((view["total"], view["filteredTotal"], len(view["stocks"])), (4000, 4000, 100))
        later = self.read(reopened, "observation.view", {"offset": 100})
        self.assertTrue({stock["securityId"] for stock in view["stocks"]}.isdisjoint(
            stock["securityId"] for stock in later["stocks"]
        ))
        location = command_frame("large-focus", "observation.focus", {"securityId": codes[-1]})
        focus = reopened.request(location)
        self.assertTrue(focus["ok"], focus)
        position = focus["result"]["result"]
        self.assertEqual(position["state"]["currentSecurityId"], codes[-1])
        self.assertNotIn("stocks", position)
        reopened.close()

        with closing(sqlite3.connect(self.data_dir / DB_FILENAME)) as conn:
            legacy = {**position, "stocks": saved["pending"], "groups": view["groups"], "total": 4000}
            conn.execute("UPDATE receipts SET result_json = ? WHERE request_id = ?", (json.dumps(legacy), "large-focus"))
            conn.commit()
        restarted = self.worker()
        self.assertEqual(restarted.request(receipt_frame("large-focus"))["result"]["result"], position)
        self.assertEqual(restarted.request(location)["result"]["result"], position)

    def test_interrupted_before_the_first_batch_resumes_from_the_archived_original(self) -> None:
        sources = [
            self.declaration("a.csv", self.stage("代码\n000001\n")),
            self.declaration("b.csv", self.stage("代码\n600000\n")),
        ]
        self.crash("before-first-batch", "rec-before", sources)

        # 受理时上传暂存已被正常清理：续跑只能靠原件副本
        staging = self.data_dir / "staging"
        self.assertEqual(list(staging.iterdir()), [])

        worker = self.worker()
        listed = self.read(worker, "import.requests")
        self.assertEqual(listed["total"], 1)
        entry = listed["requests"][0]
        self.assertEqual(entry["requestId"], "rec-before")
        self.assertEqual(entry["importDate"], DAY_ONE)
        self.assertEqual([source["batchId"] for source in entry["sources"]], [None, None])
        self.assertEqual(self.read(worker, "import.batches")["total"], 0)
        missing = worker.request(receipt_frame("rec-before"))
        self.assertFalse(missing["ok"])
        self.assertEqual(missing["error"]["code"], "receipt-not-found")

        resumed = worker.request(execute_frame("rec-before", sources))
        self.assertTrue(resumed["ok"], resumed)
        self.assertEqual(resumed["result"]["status"], "committed")
        result = resumed["result"]["result"]
        self.assertEqual(result["importDate"], DAY_ONE)
        self.assertTrue(result["complete"])
        self.assertEqual([source["status"] for source in result["sources"]], ["published", "published"])
        self.assertEqual([source["importDate"] for source in result["sources"]], [DAY_ONE, DAY_ONE])
        self.assertEqual(self.read(worker, "import.batches")["total"], 2)
        self.assertEqual(
            sorted(item["code"] for item in self.read(worker, "candidate.queue")["items"]),
            ["000001", "600000"],
        )
        self.assertEqual(self.read(worker, "import.requests")["total"], 0)
        # 同一身份再来一次：读回同一份回执，不再发布
        replay = worker.request(execute_frame("rec-before", sources))
        self.assertEqual(replay["result"]["status"], "replayed")
        self.assertEqual(replay["result"]["result"], result)
        self.assertEqual(self.read(worker, "import.batches")["total"], 2)

    def test_interrupted_between_batches_finishes_only_the_remaining_source(self) -> None:
        sources = [
            self.declaration("a.csv", self.stage("代码\n000001\n")),
            self.declaration("b.csv", self.stage("代码\n600000\n")),
        ]
        self.crash("between-batches", "rec-between", sources)

        worker = self.worker()
        self.assertEqual(self.read(worker, "import.batches")["total"], 1)
        listed = self.read(worker, "import.requests")["requests"][0]
        self.assertEqual([source["batchId"] is None for source in listed["sources"]], [False, True])
        self.assertIn("1 个来源", listed["nextStep"])

        resumed = worker.request(execute_frame("rec-between", sources))
        self.assertEqual(resumed["result"]["status"], "committed")
        result = resumed["result"]["result"]
        self.assertEqual([source["status"] for source in result["sources"]], ["published", "published"])
        self.assertEqual(self.read(worker, "import.batches")["total"], 2)
        # 第一批没有重复发布：每只股票只有一条来源证据
        queue = self.read(worker, "candidate.queue")
        self.assertEqual(sorted(item["code"] for item in queue["items"]), ["000001", "600000"])
        self.assertEqual([item["sourceCount"] for item in queue["items"]], [1, 1])
        receipt = worker.request(receipt_frame("rec-between"))
        self.assertTrue(receipt["ok"])
        self.assertEqual(receipt["result"]["result"], result)

    def test_committed_but_lost_response_is_read_back_by_the_original_identity(self) -> None:
        sources = [
            self.declaration("a.csv", self.stage("代码\n000001\n")),
            self.declaration("b.csv", self.stage("代码\n600000\n")),
        ]
        self.crash("after-commit", "rec-commit", sources)

        worker = self.worker()
        # 业务事实与回执都已提交：没有"未完成请求"，回执能按原身份读回
        self.assertEqual(self.read(worker, "import.requests")["total"], 0)
        self.assertEqual(self.read(worker, "import.batches")["total"], 2)
        receipt = worker.request(receipt_frame("rec-commit"))
        self.assertTrue(receipt["ok"], receipt)
        recorded = receipt["result"]["result"]
        self.assertEqual(recorded["importDate"], DAY_ONE)
        self.assertEqual([source["status"] for source in recorded["sources"]], ["published", "published"])

        replay = worker.request(execute_frame("rec-commit", sources))
        self.assertTrue(replay["ok"], replay)
        self.assertEqual(replay["result"]["status"], "replayed")
        self.assertEqual(replay["result"]["result"], recorded)
        self.assertEqual(self.read(worker, "import.batches")["total"], 2)
        self.assertEqual(self.read(worker, "candidate.queue")["total"], 2)

    def test_cross_day_resume_keeps_the_first_beijing_import_date(self) -> None:
        sources = [
            self.declaration("a.csv", self.stage("代码\n000001\n")),
            self.declaration("b.csv", self.stage("代码\n600000\n")),
        ]
        self.crash("before-first-batch", "rec-midnight", sources, now="2026-11-16T23:50:00+08:00")

        worker = self.worker(now="2026-11-17T00:10:00+08:00")
        listed = self.read(worker, "import.requests")["requests"][0]
        self.assertEqual(listed["importDate"], DAY_ONE)
        resumed = worker.request(execute_frame("rec-midnight", sources))
        self.assertTrue(resumed["ok"], resumed)
        result = resumed["result"]["result"]
        self.assertEqual(result["importDate"], DAY_ONE)
        self.assertEqual([source["importDate"] for source in result["sources"]], [DAY_ONE, DAY_ONE])
        queue = self.read(worker, "candidate.queue")["items"]
        self.assertEqual(sorted(item["lastSelectedOn"] for item in queue), [DAY_ONE, DAY_ONE])

    def test_replacing_the_source_content_under_the_same_identity_conflicts(self) -> None:
        first = self.declaration("a.csv", self.stage("代码\n000001\n"))
        worker = self.worker()
        committed = worker.request(execute_frame("rec-replace", [first]))
        self.assertEqual(committed["result"]["status"], "committed")

        replacement = self.declaration("a.csv", self.stage("代码\n600000\n"))
        conflict = worker.request(execute_frame("rec-replace", [replacement]))
        self.assertFalse(conflict["ok"])
        self.assertEqual(conflict["error"]["code"], "request-conflict")
        self.assertEqual(self.read(worker, "import.batches")["total"], 1)

        # 原样重放仍读回首次结果，候选没有多出一只
        replay = worker.request(execute_frame("rec-replace", [first]))
        self.assertEqual(replay["result"]["status"], "replayed")
        self.assertEqual(replay["result"]["result"], committed["result"]["result"])
        self.assertEqual([item["code"] for item in self.read(worker, "candidate.queue")["items"]], ["000001"])

    def test_corrupt_archive_only_fails_its_own_source(self) -> None:
        sources = [
            self.declaration("a.csv", self.stage("代码\n000001\n")),
            self.declaration("b.csv", self.stage("代码\n600000\n")),
        ]
        self.crash("before-first-batch", "rec-corrupt", sources)
        # 第一份归档被外部改写：重启后这一份落成可查的失败，另一份照常续跑
        (self.data_dir / "imports" / source_archive_name("rec-corrupt", 0)).write_bytes(
            "代码\n600000\n".encode("utf-8")
        )

        worker = self.worker()
        resumed = worker.request(execute_frame("rec-corrupt", sources))
        self.assertTrue(resumed["ok"], resumed)
        result = resumed["result"]["result"]
        self.assertTrue(result["complete"])
        self.assertEqual([source["status"] for source in result["sources"]], ["rejected", "published"])
        self.assertEqual(result["sources"][0]["error"]["code"], "source-corrupt")
        self.assertEqual(self.read(worker, "import.batches")["total"], 2)
        self.assertEqual(self.read(worker, "import.requests")["total"], 0)

    def test_unreadable_archive_only_fails_its_own_source(self) -> None:
        sources = [
            self.declaration("a.csv", self.stage("代码\n000001\n")),
            self.declaration("b.csv", self.stage("代码\n600000\n")),
        ]
        self.crash("before-first-batch", "rec-locked", sources)
        # 同名目录占住第一份原件：read_bytes 会抛 PermissionError（Windows 独占打开同类）
        archive = self.data_dir / "imports" / source_archive_name("rec-locked", 0)
        archive.unlink()
        archive.mkdir()

        worker = self.worker()
        resumed = worker.request(execute_frame("rec-locked", sources))
        self.assertTrue(resumed["ok"], resumed)
        result = resumed["result"]["result"]
        self.assertEqual([source["status"] for source in result["sources"]], ["rejected", "published"])
        self.assertEqual(result["sources"][0]["error"]["code"], "source-unreadable")
        self.assertTrue(result["complete"])
        self.assertEqual(self.read(worker, "import.batches")["total"], 2)

    def test_replacing_the_unsettled_source_after_a_partial_commit_conflicts(self) -> None:
        sources = [
            self.declaration("a.csv", self.stage("代码\n000001\n")),
            self.declaration("b.csv", self.stage("代码\n600000\n")),
        ]
        self.crash("between-batches", "rec-partial", sources)

        worker = self.worker()
        self.assertEqual(self.read(worker, "import.batches")["total"], 1)
        # 已落库的来源不动，只换还没落库的那一份：整次续跑被拒，第一批保留
        replaced = [sources[0], self.declaration("b.csv", self.stage("代码\n300750\n"))]
        conflict = worker.request(execute_frame("rec-partial", replaced))
        self.assertFalse(conflict["ok"])
        self.assertEqual(conflict["error"]["code"], "request-conflict")
        self.assertEqual(self.read(worker, "import.batches")["total"], 1)

        # 用原内容续跑：只补没落库的那一份
        restored = [sources[0], self.declaration("b.csv", self.stage("代码\n600000\n"))]
        resumed = worker.request(execute_frame("rec-partial", restored))
        self.assertTrue(resumed["ok"], resumed)
        result = resumed["result"]["result"]
        self.assertEqual([source["status"] for source in result["sources"]], ["published", "published"])
        self.assertEqual(self.read(worker, "import.batches")["total"], 2)
        self.assertEqual(
            sorted(item["code"] for item in self.read(worker, "candidate.queue")["items"]),
            ["000001", "600000"],
        )

    def test_same_content_reuploaded_after_commit_reads_back_the_receipt(self) -> None:
        worker = self.worker()
        committed = worker.request(execute_frame("rec-same", [self.declaration("a.csv", self.stage("代码\n000001\n"))]))
        self.assertEqual(committed["result"]["status"], "committed")
        # 同一份文件重新选了一遍：内容相同、暂存引用不同，仍是同一次提交
        new_staging = self.stage("代码\n000001\n")
        resubmitted = execute_frame("rec-same", [self.declaration("a.csv", new_staging)])
        replay = worker.request(resubmitted)
        self.assertTrue(replay["ok"], replay)
        self.assertEqual(replay["result"]["status"], "replayed")
        self.assertEqual(replay["result"]["result"], committed["result"]["result"])
        self.assertEqual(self.read(worker, "import.batches")["total"], 1)
        (self.data_dir / "staging" / new_staging).unlink()
        worker.close()
        self.assertEqual(self.worker().request(resubmitted)["result"]["status"], "replayed")

    def test_restored_source_can_replay_after_commit_response_is_lost(self) -> None:
        content = "代码\n600000\n"
        request_id = "rec-restored-lost-response"
        original = [
            self.declaration("a.csv", self.stage("代码\n000001\n")),
            self.declaration("b.csv", self.stage(content)),
        ]
        self.crash("between-batches", request_id, original)
        archive = self.data_dir / "imports" / source_archive_name(request_id, 1)
        archive.unlink()
        replacement = [original[0], self.declaration("b.csv", self.stage(content))]
        self.crash("after-commit", request_id, replacement, now="2026-11-17T09:00:00+08:00")
        self.assertEqual(archive.read_bytes(), content.encode("utf-8"))
        self.assertFalse((self.data_dir / "staging" / replacement[1]["stagingId"]).exists())

        worker = self.worker(now="2026-11-17T10:00:00+08:00")
        original_receipt = worker.request(receipt_frame(request_id))["result"]["result"]
        self.assertEqual(original_receipt["importDate"], DAY_ONE)
        self.assertEqual([row["status"] for row in original_receipt["sources"]], ["published", "published"])
        for declarations in (replacement, original):
            replay = worker.request(execute_frame(request_id, declarations))
            self.assertTrue(replay["ok"], replay)
            self.assertEqual(replay["result"]["status"], "replayed")
            self.assertEqual(replay["result"]["result"], original_receipt)
        self.assertEqual(self.read(worker, "import.batches")["total"], 2)
        queue = self.read(worker, "candidate.queue")["items"]
        self.assertEqual({item["code"]: item["sourceCount"] for item in queue}, {"000001": 1, "600000": 1})

    def test_legacy_oversized_receipt_can_be_queried_and_replayed(self) -> None:
        request_id = "rec-old-wide"
        command = execute_frame(request_id, [self.declaration("wide.csv", self.stage("code,代码\n000001,000001\n"))])
        worker = self.worker()
        receipt = worker.request(command)["result"]["result"]
        worker.close()

        # 模拟旧版已经保存的超长文本。只改变显示字段，保留真实提交生成的事实。
        source = receipt["sources"][0]
        message = "存在多个明确的股票代码列：" + "code、" * 110_000
        next_step = "；请只保留一列股票代码后重新提交。"
        source["error"]["message"] = message
        source["nextStep"] = message + next_step
        source["readAs"]["code_column"] = "x" * 5000
        self.assertGreater(len(encode_frame(receipt)), 1024 * 1024)
        stored = json.dumps(receipt, ensure_ascii=False)
        db = self.data_dir / DB_FILENAME
        with closing(sqlite3.connect(db)) as conn, conn:
            conn.execute("UPDATE receipts SET result_json = ? WHERE request_id = ?", (stored, request_id))

        restarted = self.worker()
        queried = restarted.request(receipt_frame(request_id))
        self.assertTrue(queried["ok"], queried)
        replay = restarted.request(command)
        self.assertTrue(replay["ok"], replay)
        result = queried["result"]["result"]
        self.assertEqual(replay["result"]["result"], result)
        summary = result["sources"][0]
        self.assertEqual(summary["counts"], source["counts"])
        self.assertEqual(summary["status"], "awaiting_selection")
        self.assertEqual(summary["sourceDigest"], source["sourceDigest"])
        self.assertEqual(summary["error"]["message"], message[:200] + "…")
        self.assertEqual(summary["nextStep"], summary["error"]["message"] + next_step)
        self.assertEqual(summary["readAs"]["code_column"], "x" * 40 + "…")
        with closing(sqlite3.connect(db)) as conn:
            persisted = conn.execute("SELECT result_json FROM receipts WHERE request_id = ?", (request_id,)).fetchone()
            self.assertTrue(persisted is not None and persisted[0] == stored)

    def test_fixed_clock_is_honoured_on_a_fresh_submission(self) -> None:
        sources = [self.declaration("a.csv", self.stage("代码\n000001\n"))]
        worker = self.worker(now="2026-11-16T23:59:59+08:00")
        submitted = worker.request(execute_frame("rec-clock", sources))
        self.assertEqual(submitted["result"]["result"]["importDate"], DAY_ONE)
        worker.close()

        next_day = self.worker(now="2026-11-17T00:00:01+08:00")
        listed = self.read(next_day, "import.batches")["batches"][0]
        self.assertEqual(listed["importDate"], DAY_ONE)
        queue = self.read(next_day, "candidate.queue")["items"]
        self.assertEqual([item["lastSelectedOn"] for item in queue], [DAY_ONE])

    # --- 批次内确认与重试（重开同一数据目录） ---

    def test_awaiting_selection_is_completed_after_reopening_the_data_dir(self) -> None:
        samples = Path(__file__).resolve().parents[2] / "resources" / "samples" / "xlsx"
        data = (samples / "two-sheets-two-code-columns.xlsx").read_bytes()
        sources = [{"kind": "xlsx", "name": "two-sheets-two-code-columns.xlsx", "stagingId": self.stage_bytes(data)}]
        worker = self.worker()
        submitted = worker.request(execute_frame("rec-select", sources))
        batch = submitted["result"]["result"]["sources"][0]
        self.assertEqual(batch["status"], "awaiting_selection")
        self.assertEqual(batch["importDate"], DAY_ONE)
        worker.close()

        # 重开同一数据目录：选项与预览还在，确认动作沿用原批次与原导入日。
        reopened = self.worker(now="2026-11-17T10:00:00+08:00")
        detail = self.read(reopened, "import.batch", {"batchId": batch["batchId"]})
        self.assertEqual(detail["importDate"], DAY_ONE)
        self.assertEqual(detail["selection"]["kind"], "sheet")
        self.assertEqual([option["value"] for option in detail["selection"]["options"]], ["说明", "候选"])

        first = reopened.request(
            command_frame("rec-select-1", "import.resolve", {"batchId": batch["batchId"], "sheet": "候选"})
        )
        self.assertTrue(first["ok"], first)
        self.assertEqual(first["result"]["result"]["outcome"], "awaiting")
        self.assertEqual(first["result"]["result"]["batch"]["selection"]["kind"], "column")
        self.assertEqual(self.read(reopened, "candidate.queue")["total"], 0)

        second = reopened.request(
            command_frame(
                "rec-select-2", "import.resolve", {"batchId": batch["batchId"], "columnIndex": 0}
            )
        )
        self.assertTrue(second["ok"], second)
        published = second["result"]["result"]["batch"]
        self.assertEqual(published["status"], "published")
        self.assertEqual(published["importDate"], DAY_ONE)
        self.assertEqual(published["batchId"], batch["batchId"])
        self.assertEqual(self.read(reopened, "import.batches")["total"], 1)
        queue = self.read(reopened, "candidate.queue")["items"]
        self.assertEqual(sorted(item["code"] for item in queue), ["000001", "600519"])
        self.assertEqual([item["lastSelectedOn"] for item in queue], [DAY_ONE, DAY_ONE])
        receipt = reopened.request(receipt_frame("rec-select-2"))
        self.assertEqual(receipt["result"]["result"], second["result"]["result"])
        replay = reopened.request(
            command_frame(
                "rec-select-2", "import.resolve", {"batchId": batch["batchId"], "columnIndex": 0}
            )
        )
        self.assertEqual(replay["result"]["status"], "replayed")

    def test_link_codes_supplemented_after_reopen_keep_the_original_import_day(self) -> None:
        sources = [
            {
                "kind": "link",
                "name": "问财链接",
                "stagingId": self.stage("https://www.iwencai.com/screener/result?w=test&querytype=stock"),
            }
        ]
        worker = self.worker(now="2026-11-16T23:50:00+08:00")
        submitted = worker.request(execute_frame("rec-link", sources))
        batch = submitted["result"]["result"]["sources"][0]
        self.assertEqual(batch["status"], "awaiting_confirmation")
        self.assertEqual(batch["error"]["code"], "link-needs-codes")
        worker.close()

        reopened = self.worker(now="2026-11-17T00:10:00+08:00")
        detail = self.read(reopened, "import.batch", {"batchId": batch["batchId"]})
        self.assertEqual(detail["selection"]["kind"], "link")
        resolved = reopened.request(
            command_frame(
                "rec-link-1",
                "import.resolve",
                {"batchId": batch["batchId"], "codes": "000001\n600000\n"},
            )
        )
        self.assertTrue(resolved["ok"], resolved)
        published = resolved["result"]["result"]["batch"]
        self.assertEqual(published["status"], "published")
        self.assertEqual(published["importDate"], DAY_ONE)
        queue = self.read(reopened, "candidate.queue")["items"]
        self.assertEqual([item["lastSelectedOn"] for item in queue], [DAY_ONE, DAY_ONE])

    def test_rejected_source_is_retried_from_the_archive_once_it_is_readable(self) -> None:
        content = "代码\n000001\n"
        sources = [
            self.declaration("a.csv", self.stage(content)),
            self.declaration("b.csv", self.stage("代码\n600000\n")),
        ]
        self.crash("before-first-batch", "rec-retry", sources)
        archive = self.data_dir / "imports" / source_archive_name("rec-retry", 0)
        original = archive.read_bytes()
        archive.unlink()
        archive.mkdir()

        worker = self.worker()
        resumed = worker.request(execute_frame("rec-retry", sources))
        self.assertTrue(resumed["ok"], resumed)
        result = resumed["result"]["result"]
        self.assertEqual([source["status"] for source in result["sources"]], ["rejected", "published"])
        rejected = result["sources"][0]
        self.assertEqual(rejected["error"]["code"], "source-unreadable")
        self.assertTrue(rejected["retryable"])

        # 原件恢复可读后，从保留的原件重试这一份：批次身份、导入日不变。
        archive.rmdir()
        archive.write_bytes(original)
        retried = worker.request(command_frame("rec-retry-1", "import.retry", {"batchId": rejected["batchId"]}))
        self.assertTrue(retried["ok"], retried)
        recovered = retried["result"]["result"]["batch"]
        self.assertEqual(recovered["status"], "published")
        self.assertEqual(recovered["batchId"], rejected["batchId"])
        self.assertEqual(recovered["importDate"], DAY_ONE)
        self.assertEqual(self.read(worker, "import.batches")["total"], 2)
        queue = self.read(worker, "candidate.queue")["items"]
        self.assertEqual({item["code"]: item["sourceCount"] for item in queue}, {"000001": 1, "600000": 1})
        receipt = worker.request(receipt_frame("rec-retry-1"))
        self.assertEqual(receipt["result"]["result"], retried["result"]["result"])

    def test_retried_link_returns_to_confirmation_with_the_original_url(self) -> None:
        url = "https://www.iwencai.com/screener/result?w=120&querytype=stock"
        sources = [
            {"kind": "link", "name": "问财链接", "stagingId": self.stage(url)},
            self.declaration("actual.csv", self.stage("代码\n600000\n")),
        ]
        self.crash("before-first-batch", "rec-link-retry", sources)
        archive = self.data_dir / "imports" / source_archive_name("rec-link-retry", 0)
        original = archive.read_bytes()
        archive.unlink()
        archive.mkdir()
        worker = self.worker()
        submitted = worker.request(execute_frame("rec-link-retry", sources))
        link, other = submitted["result"]["result"]["sources"]
        self.assertEqual(other["status"], "published")
        self.assertTrue(link["retryable"])
        worker.close()

        archive.rmdir()
        archive.write_bytes(original)
        worker = self.worker(now="2026-11-17T00:10:00+08:00")
        batch_id = link["batchId"]
        retried = worker.request(command_frame("link-retry", "import.retry", {"batchId": batch_id}))
        self.assertTrue(retried["ok"], retried)
        result = retried["result"]["result"]["batch"]
        self.assertEqual(result["status"], "awaiting_confirmation")
        self.assertEqual(result["selection"]["kind"], "link")
        self.assertTrue(result["selection"]["url"].startswith("https://www.iwencai.com/screener/result"))
        self.assertEqual(archive.read_bytes(), url.encode("utf-8"))
        self.assertEqual(result["sourceDigest"], link["sourceDigest"])
        self.assertEqual(result["importDate"], DAY_ONE)
        self.assertEqual(self.read(worker, "candidate.queue")["total"], 1)
        confirmed = worker.request(
            command_frame("link-confirm", "import.resolve", {"batchId": batch_id, "codes": "000001"})
        )
        self.assertTrue(confirmed["ok"], confirmed)
        self.assertEqual(confirmed["result"]["result"]["importDate"], DAY_ONE)
        self.assertEqual(self.read(worker, "import.batches")["total"], 2)
        self.assertEqual(self.read(worker, "candidate.queue")["total"], 2)

    def test_draft_and_handoff_survive_a_restart_and_only_submit_publishes(self) -> None:
        worker = self.worker()
        written = worker.request(
            command_frame(
                "rec-draft-1",
                "import.draft.write",
                {"body": "000001\n600000", "expectedRevision": 0},
            )
        )
        self.assertTrue(written["ok"], written)
        handed = worker.request(
            command_frame(
                "rec-handoff-1",
                "import.draft.handoff",
                {"codes": ["600519", "000001"], "source": "问财结果"},
            )
        )
        self.assertTrue(handed["ok"], handed)
        worker.close()

        reopened = self.worker(now="2026-11-17T09:00:00+08:00")
        view = self.read(reopened, "import.draft")
        self.assertEqual(view["draft"]["body"], "000001\n600000")
        self.assertEqual(view["draft"]["revision"], 1)
        self.assertEqual(view["handoff"]["source"], "问财结果")
        self.assertEqual(view["handoff"]["codeCount"], 2)
        self.assertEqual(view["handoff"]["codePreview"], ["600519", "000001"])
        self.assertEqual(self.read(reopened, "candidate.queue")["total"], 0)

        applied = reopened.request(
            command_frame(
                "rec-handoff-apply",
                "import.draft.apply",
                {"handoffId": view["handoff"]["handoffId"], "mode": "append", "expectedRevision": 1},
            )
        )
        self.assertTrue(applied["ok"], applied)
        self.assertEqual(applied["result"]["result"]["draft"]["revision"], 2)
        body = self.read(reopened, "import.draft")["draft"]["body"]
        self.assertEqual(body, "000001\n600000\n600519")
        self.assertEqual(self.read(reopened, "candidate.queue")["total"], 0)

        submitted = reopened.request(
            execute_frame("rec-draft-submit", [{"kind": "text", "name": "粘贴文本", "stagingId": self.stage(body)}])
        )
        self.assertTrue(submitted["ok"], submitted)
        source = submitted["result"]["result"]["sources"][0]
        self.assertEqual(source["status"], "published")
        self.assertEqual(source["counts"]["recognized"], 3)
        self.assertEqual(sorted(item["code"] for item in self.read(reopened, "candidate.queue")["items"]), [
            "000001",
            "600000",
            "600519",
        ])


if __name__ == "__main__":
    unittest.main()

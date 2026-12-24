"""维护切换：一致备份、自检只读、交班与中断恢复。

用真实 Core 进程覆盖切换的持久阶段：冻结后业务写入被拒、备份可核对、交班后
候选按记录迁移并写下恢复接单边界；冻结后未交班、候选失败、冻结后出现新写入
三种中断分别走回退、恢复匹配备份与保留现场。
"""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import sys
import tempfile
import time
import unittest
import uuid
from contextlib import closing
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dailyscreen_plugin import maintenance, protocol  # noqa: E402
from dailyscreen_plugin.storage import DB_FILENAME, SCHEMA_VERSION  # noqa: E402
from support.tcp_client import CoreConnection, CoreProcess, read_endpoint  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parents[2]
RUN_DIR = REPO_ROOT


def _fast_env(version: str, **extra: str) -> dict[str, str]:
    env = {
        "DAILYSCREEN_RUN_VERSION": version,
        "DAILYSCREEN_RUN_DIR": str(RUN_DIR),
        "DAILYSCREEN_CORE_IDLE_SECONDS": "30",
        "DAILYSCREEN_CORE_SETTLE_SECONDS": "3",
        "DAILYSCREEN_MARKET_AUTO": "0",
        "DAILYSCREEN_MARKET_FETCH_ON_IMPORT": "0",
        **extra,
    }
    return env


def _start(data_dir: Path, version: str, **extra: str) -> CoreProcess:
    return CoreProcess(data_dir, env_extra=_fast_env(version, **extra))


def _record(data_dir: Path) -> dict:
    return json.loads((data_dir / protocol.RUNTIME_FILE).read_text(encoding="utf-8"))


def _target(version: str) -> dict:
    return {"version": version, "dir": str(RUN_DIR), "schemaVersion": SCHEMA_VERSION}


def _maintenance(connection, action: str, payload: dict | None = None) -> dict:
    frame = {
        "id": f"maintenance-{action}",
        "method": "maintenance",
        "action": action,
    }
    if payload is not None:
        frame["input"] = payload
    reply = connection.request(frame)
    return reply


class MaintenanceSwitchTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name) / "data"
        self.processes: list[CoreProcess] = []

    def tearDown(self) -> None:
        for process in self.processes:
            process.close()

    def start(self, version: str, **extra: str) -> CoreProcess:
        process = _start(self.data_dir, version, **extra)
        self.processes.append(process)
        return process

    def test_first_start_records_current_version_and_resume_boundary(self) -> None:
        process = self.start("version-a")
        with closing(process.connect()) as connection:
            echo = connection.execute("first-echo", "smoke.echo", {"message": "第一次"})
            self.assertEqual(echo["result"]["status"], "committed", echo)
            found = connection.request({"id": "r1", "method": "receipt", "requestId": "first-echo"})
            self.assertTrue(found["ok"], found)
        record = _record(self.data_dir)
        self.assertEqual(record["current"]["version"], "version-a")
        self.assertEqual(record["current"]["schemaVersion"], SCHEMA_VERSION)
        state = record["maintenance"]
        self.assertEqual(state["phase"], "resumed")
        self.assertEqual(state["resumeBoundary"]["version"], "version-a")
        # 恢复接单边界记录的是启用业务写入之前的状态；之后的提交另有回执。
        self.assertEqual(state["resumeBoundary"]["receipts"], 0)
        self.assertEqual(maintenance.receipt_count(self.data_dir / DB_FILENAME), 1)
        self.assertEqual(process.shutdown(), 0)

    def test_freeze_backup_handover_and_candidate_resumes(self) -> None:
        process = self.start("version-a")
        # 等 Core 完成启动（含启动清理）后再放原件，避免被未引用原件清理误删。
        process.endpoint()
        originals = self.data_dir / "imports"
        originals.mkdir(parents=True, exist_ok=True)
        (originals / "seed.src").write_bytes(b"source")
        connection = process.connect()
        connection.execute("before-switch", "smoke.echo", {"message": "切换前"})
        frozen = _maintenance(connection, "freeze", {"target": _target("version-b"), "reason": "user"})
        self.assertTrue(frozen["ok"], frozen)
        self.assertTrue(frozen["result"]["frozen"])
        self.assertTrue(frozen["result"]["settled"], frozen)
        # 冻结期间：读取可用，已提交请求按回执重放，新写入明确拒绝并给出原因。
        self.assertTrue(connection.read("system.status")["ready"])
        replay = connection.execute("before-switch", "smoke.echo", {"message": "切换前"})
        self.assertTrue(replay["ok"], replay)
        self.assertEqual(replay["result"]["status"], "replayed")
        rejected = connection.execute("during-freeze", "smoke.echo", {"message": "冻结中"})
        self.assertFalse(rejected["ok"], rejected)
        self.assertEqual(rejected["error"]["code"], protocol.ERR_MAINTENANCE_FROZEN)

        backup = _maintenance(connection, "backup")
        self.assertTrue(backup["ok"], backup)
        backup_dir = Path(backup["result"]["backupDir"])
        self.assertTrue((backup_dir / DB_FILENAME).is_file())
        self.assertTrue((backup_dir / maintenance.MANIFEST_FILE).is_file())
        manifest = maintenance.read_manifest(backup_dir)
        assert manifest is not None
        self.assertEqual(manifest["receipts"], backup["result"]["backup"]["receipts"])
        self.assertGreaterEqual(manifest["receipts"], 1)
        # 备份阶段不清理原件：受理过的原件已复制进备份，数据目录仍保留它。
        self.assertEqual(manifest["originals"].get("imports", {}).get("files"), 1)
        self.assertEqual((backup_dir / "imports" / "seed.src").read_bytes(), b"source")

        handover = _maintenance(connection, "handover")
        self.assertTrue(handover["ok"], handover)
        self.assertEqual(handover["result"]["phase"], "handover")
        connection.close()
        self.assertEqual(process.wait(timeout=60), 0)
        waiting = _record(self.data_dir)
        self.assertEqual(waiting["maintenance"]["phase"], "handover")
        self.assertEqual(waiting["current"]["version"], "version-a")

        candidate = self.start("version-b")
        with closing(candidate.connect()) as connection:
            self.assertEqual(connection.ready["runVersion"], "version-b")
            receipt = connection.request({"id": "r1", "method": "receipt", "requestId": "before-switch"})
            self.assertTrue(receipt["ok"], receipt)
            again = connection.execute("after-switch", "smoke.echo", {"message": "切换后"})
            self.assertEqual(again["result"]["status"], "committed", again)
        record = _record(self.data_dir)
        self.assertEqual(record["current"]["version"], "version-b")
        state = record["maintenance"]
        self.assertEqual(state["phase"], "resumed")
        self.assertEqual(state["resumeBoundary"]["version"], "version-b")
        self.assertGreaterEqual(state["resumeBoundary"]["receipts"], manifest["receipts"])
        self.assertEqual(candidate.shutdown(), 0)

    def test_successful_note_and_import_survive_a_later_fault(self) -> None:
        """成功笔记与回执之后再注入故障：恢复后笔记、回执和导入原件都可读回。

        对应工单 03「恢复写入后的中断」夹具：先确认新版确实已返回成功，再杀进程，
        用同一数据目录冷启动核对持久事实，而不是只看启动前的记录。
        """
        process = self.start("version-a")
        connection = process.connect()
        staging = self.data_dir / "staging"
        staging.mkdir(parents=True, exist_ok=True)
        staging_id = uuid.uuid4().hex
        (staging / staging_id).write_bytes("code\n000001\n".encode("utf-8"))
        imported = connection.execute(
            "import-before-fault",
            "import.submit",
            {"sources": [{"kind": "csv", "name": "before-fault.csv", "stagingId": staging_id}]},
        )
        self.assertTrue(imported["ok"], imported)
        note = connection.execute(
            "note-before-fault",
            "note.create",
            {"securityId": "000001.SZ", "body": "升级后仍要读回的笔记"},
        )
        self.assertTrue(note["ok"], note)
        connection.close()
        # 成功应答之后再注入故障：这是“新版已完成写入但进程中断”的关键时点。
        process.process.kill()
        process.wait(timeout=30)
        (self.data_dir / protocol.ENDPOINT_FILE).unlink(missing_ok=True)

        recovered = self.start("version-a")
        with closing(recovered.connect()) as connection:
            notes = connection.read("note.list", {"securityId": "000001.SZ"})
            self.assertTrue(
                any(item.get("body") == "升级后仍要读回的笔记" for item in notes.get("notes", [])),
                notes,
            )
            receipt = connection.request(
                {"id": "recover-note-receipt", "method": "receipt", "requestId": "note-before-fault"}
            )
            self.assertTrue(receipt["ok"], receipt)
            self.assertEqual(receipt["result"]["receipt"]["status"], "committed")
            batches = connection.read("import.batches", {"limit": 5})
            self.assertGreaterEqual(batches.get("total", 0), 1, batches)
        originals = sorted((self.data_dir / "imports").glob("*.src"))
        self.assertTrue(originals, "导入原件必须保留")
        self.assertIn("000001", originals[0].read_text(encoding="utf-8"))
        self.assertEqual(recovered.shutdown(), 0)

    def test_frozen_without_handover_returns_to_source_version(self) -> None:
        process = self.start("version-a")
        connection = process.connect()
        frozen = _maintenance(connection, "freeze", {"target": _target("version-b")})
        self.assertTrue(frozen["ok"], frozen)
        connection.close()
        # 冻结后进程异常结束：没有交班，也没有迁移，原版本可以安全恢复接单。
        process.process.kill()
        process.wait(timeout=30)
        previous_pid = int(json.loads((self.data_dir / protocol.ENDPOINT_FILE).read_text())["pid"])
        stale = (self.data_dir / protocol.ENDPOINT_FILE)
        stale.unlink()
        replacement = self.start("version-a")
        deadline = time.monotonic() + 60
        record = None
        while time.monotonic() < deadline:
            try:
                record = read_endpoint(self.data_dir)
            except (OSError, ValueError):
                record = None
            if record is not None and int(record["pid"]) != previous_pid:
                break
            time.sleep(0.05)
        self.assertIsNotNone(record, f"继任实例没有发布连接记录：{replacement.stderr()}")
        with closing(CoreConnection.connect(record, client={"kind": "test"})) as connection:
            self.assertTrue(connection.read("system.status")["ready"])
        record_file = _record(self.data_dir)
        self.assertEqual(record_file["current"]["version"], "version-a")
        self.assertEqual(record_file["maintenance"]["phase"], "rolled-back")
        self.assertEqual(replacement.shutdown(), 0)

    def test_abort_after_freeze_restores_writes(self) -> None:
        process = self.start("version-a")
        connection = process.connect()
        frozen = _maintenance(connection, "freeze", {"target": _target("version-b")})
        self.assertTrue(frozen["result"]["frozen"])
        aborted = _maintenance(connection, "abort")
        self.assertTrue(aborted["ok"], aborted)
        self.assertFalse(aborted["result"]["frozen"])
        echo = connection.execute("after-abort", "smoke.echo", {"message": "恢复写入"})
        self.assertTrue(echo["ok"], echo)
        self.assertEqual(echo["result"]["status"], "committed")
        state = _record(self.data_dir)["maintenance"]
        self.assertEqual(state["phase"], "rolled-back")
        self.assertEqual(state["rollback"]["reason"], "维护动作中止")
        connection.close()
        self.assertEqual(process.shutdown(), 0)

    def test_candidate_failure_restores_matching_backup(self) -> None:
        process = self.start("version-a")
        connection = process.connect()
        connection.execute("kept-receipt", "smoke.echo", {"message": "必须保留"})
        self.assertTrue(_maintenance(connection, "freeze", {"target": _target("version-b")})["ok"])
        backup = _maintenance(connection, "backup")
        manifest = maintenance.read_manifest(Path(backup["result"]["backupDir"]))
        assert manifest is not None
        self.assertTrue(_maintenance(connection, "handover")["ok"])
        connection.close()
        self.assertEqual(process.wait(timeout=60), 0)

        # 候选版本缺随包证券名单：迁移后自检/构造失败，记录 failed 与备份位置。
        broken_dir = Path(self._tmp.name) / "broken-version"
        (broken_dir / "python" / "src" / "dailyscreen_plugin").mkdir(parents=True)
        failed = CoreProcess(
            self.data_dir,
            env_extra=_fast_env("version-b", DAILYSCREEN_RUN_DIR=str(broken_dir)),
        )
        self.processes.append(failed)
        self.assertEqual(failed.wait(timeout=60), 1)
        failure = failed.failure()
        assert failure is not None
        # 迁移已完成、自检发现运行版本目录不完整：失败原因与阶段都要可读。
        self.assertEqual(failure["code"], protocol.ERR_MAINTENANCE_FAILED)
        self.assertIn("自检", failure["message"])
        state = _record(self.data_dir)["maintenance"]
        self.assertEqual(state["phase"], "failed")
        self.assertEqual(state["failure"]["stage"], "self-check")
        self.assertEqual(state["failure"]["code"], protocol.ERR_MAINTENANCE_FAILED)
        self.assertEqual(state["backupDir"], backup["result"]["backupDir"])

        # 原版本重启：确认没有新增回执后恢复匹配备份，保留切换前已提交的事实。
        rollback = self.start("version-a")
        with closing(rollback.connect()) as connection:
            self.assertTrue(connection.read("system.status")["ready"])
            found = connection.request({"id": "r2", "method": "receipt", "requestId": "kept-receipt"})
            self.assertTrue(found["ok"], found)
        record = _record(self.data_dir)
        self.assertEqual(record["current"]["version"], "version-a")
        self.assertEqual(record["maintenance"]["phase"], "rolled-back")
        self.assertTrue(record["maintenance"]["rollback"]["restoredBackup"])
        self.assertEqual(maintenance.receipt_count(self.data_dir / DB_FILENAME), manifest["receipts"])
        self.assertEqual(rollback.shutdown(), 0)

    def test_new_writes_after_backup_block_auto_restore(self) -> None:
        process = self.start("version-a")
        connection = process.connect()
        self.assertTrue(_maintenance(connection, "freeze", {"target": _target("version-b")})["ok"])
        backup = _maintenance(connection, "backup")
        backup_dir = Path(backup["result"]["backupDir"])
        manifest = maintenance.read_manifest(backup_dir)
        assert manifest is not None
        # 模拟冻结失效：另一个写入者提交了一条新回执。
        db_path = self.data_dir / DB_FILENAME
        raw = sqlite3.connect(str(db_path))
        raw.execute(
            "INSERT INTO receipts (request_id, command_name, actor_id, status, created_at, result_json)"
            " VALUES (?, ?, ?, ?, ?, ?)",
            ("late-write", "note.create", "intruder", "committed", "2026-11-29T00:00:00+00:00", "{}"),
        )
        raw.commit()
        raw.close()
        _maintenance(connection, "handover")
        connection.close()
        process.wait(timeout=60)

        # 候选失败：没有可用的目标版本目录。
        failed = CoreProcess(
            self.data_dir,
            env_extra=_fast_env("version-b", DAILYSCREEN_RUN_DIR=str(Path(self._tmp.name) / "missing")),
        )
        self.processes.append(failed)
        self.assertEqual(failed.wait(timeout=60), 1)

        # 原版本不能自动覆盖后来提交的数据：给出原因并保留备份位置。
        rollback = CoreProcess(self.data_dir, env_extra=_fast_env("version-a"))
        self.processes.append(rollback)
        code = rollback.wait(timeout=60)
        self.assertEqual(code, 1)
        failure = rollback.failure()
        assert failure is not None
        self.assertEqual(failure["code"], protocol.ERR_MAINTENANCE_FAILED)
        self.assertIn("数据库内容已变化", failure["message"])
        self.assertIn(backup["result"]["backupDir"], failure["message"])
        self.assertEqual(maintenance.receipt_count(db_path), manifest["receipts"] + 1)


class SelfCheckIsReadOnlyTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name) / "data"

    def test_self_check_does_not_change_database(self) -> None:
        process = CoreProcess(self.data_dir, env_extra=_fast_env("version-a"))
        self.addCleanup(process.close)
        with closing(process.connect()) as connection:
            connection.execute("seed", "smoke.echo", {"message": "种子"})
        process.shutdown()

        db_path = self.data_dir / DB_FILENAME
        before = hashlib.sha256(db_path.read_bytes()).hexdigest()
        check = maintenance.self_check(self.data_dir, RUN_DIR, expected_schema=SCHEMA_VERSION)
        after = hashlib.sha256(db_path.read_bytes()).hexdigest()
        self.assertTrue(check["ok"], check)
        self.assertEqual(before, after, "自检不得改变业务库字节")
        self.assertEqual(check["receipts"], maintenance.receipt_count(db_path))

    def test_deferred_start_skips_original_cleanup_and_background_writes(self) -> None:
        from dailyscreen_plugin.core import Core

        data_dir = self.data_dir
        staging = data_dir / "staging"
        staging.mkdir(parents=True)
        stale = staging / "stale-upload"
        stale.write_bytes(b"pending")
        old = time.time() - 48 * 3600
        os.utime(stale, (old, old))

        core = Core(
            data_dir,
            start_background=False,
            defer_business_start=True,
            market_auto=False,
            monitoring_auto=False,
        )
        try:
            self.assertTrue(stale.exists(), "自检阶段不清理上传暂存")
            db_path = data_dir / DB_FILENAME
            with closing(sqlite3.connect(str(db_path))) as raw:
                daily_evaluations = raw.execute("SELECT COUNT(*) FROM daily_evaluations").fetchone()[0]
                market_runs = self._count(raw, "market_runs")
            core.begin_business()
            with closing(sqlite3.connect(str(db_path))) as raw:
                after_monitor = raw.execute("SELECT COUNT(*) FROM daily_evaluations").fetchone()[0]
                after_market = self._count(raw, "market_runs")
            self.assertGreaterEqual(after_market, market_runs)
            self.assertGreaterEqual(after_monitor, daily_evaluations)
        finally:
            core.close()

    @staticmethod
    def _count(connection: sqlite3.Connection, table: str) -> int:
        exists = connection.execute(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?", (table,)
        ).fetchone()
        if not exists or not exists[0]:
            return 0
        row = connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()
        return int(row[0]) if row is not None else 0


if __name__ == "__main__":
    unittest.main()

"""工单 03 复审缺陷：首次迁移续跑、恢复原子性、冻结写入边界与维护归属。

这些用例针对真实进程与真实 SQLite 文件，复现复审中列出的故障：
- 首次迁移在建库前中断时，重启不能索要从未存在的备份；
- 恢复复制失败不能先删当前库，且中断后能从同一份备份续跑；
- 冻结后新连接不能写协作连接登记；
- 维护发起端在线时另一端不能中止，失联后可以接管/自动恢复；
- 新增写入判据必须看完整数据库快照，而不是只看回执数。
"""

from __future__ import annotations

import hashlib
import json
import os
import socket
import sqlite3
import sys
import tempfile
import time
import unittest
from contextlib import closing
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dailyscreen_plugin import maintenance, protocol, runtime_record  # noqa: E402
from dailyscreen_plugin.storage import DB_FILENAME, SCHEMA_VERSION  # noqa: E402
from support.tcp_client import CoreConnection, CoreProcess  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parents[2]


def _fast_env(version: str, **extra: str) -> dict[str, str]:
    return {
        "DAILYSCREEN_RUN_VERSION": version,
        "DAILYSCREEN_RUN_DIR": str(REPO_ROOT),
        "DAILYSCREEN_CORE_IDLE_SECONDS": "30",
        "DAILYSCREEN_CORE_SETTLE_SECONDS": "2",
        "DAILYSCREEN_CORE_OWNER_GRACE_SECONDS": "0.3",
        "DAILYSCREEN_MARKET_AUTO": "0",
        "DAILYSCREEN_MARKET_FETCH_ON_IMPORT": "0",
        **extra,
    }


def _record(data_dir: Path) -> dict:
    return json.loads((data_dir / protocol.RUNTIME_FILE).read_text(encoding="utf-8"))


def _write_maintenance(data_dir: Path, state: dict) -> None:
    data_dir.mkdir(parents=True, exist_ok=True)
    record = {
        "schema": 1,
        "dataDir": str(data_dir.resolve()),
        "current": None,
        "versions": {},
        "shared": {"marketAuto": None, "confirmed": False, "autoConfirmed": False, "claims": {}},
        "maintenance": state,
    }
    (data_dir / protocol.RUNTIME_FILE).write_text(json.dumps(record), encoding="utf-8")


def _target(version: str) -> dict:
    return {"version": version, "dir": str(REPO_ROOT), "schemaVersion": SCHEMA_VERSION}


def _count(db: Path, table: str) -> int:
    with closing(sqlite3.connect(str(db))) as connection:
        row = connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()
        return int(row[0]) if row is not None else 0


class FirstMigrationResumeTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name) / "data"
        self.processes: list[CoreProcess] = []

    def tearDown(self) -> None:
        for process in self.processes:
            process.close()

    def _start(self, version: str, **extra: str) -> CoreProcess:
        process = CoreProcess(self.data_dir, env_extra=_fast_env(version, **extra))
        self.processes.append(process)
        return process

    def test_schema_change_before_failed_self_check_can_safely_roll_back(self) -> None:
        self._assert_schema_change_can_roll_back(interrupted=False)

    def test_interrupted_after_schema_commit_can_self_check_and_roll_back(self) -> None:
        self._assert_schema_change_can_roll_back(interrupted=True)

    def _assert_schema_change_can_roll_back(self, *, interrupted: bool) -> None:
        from dailyscreen_plugin import storage
        from dailyscreen_plugin.__main__ import _resolve_startup

        db = self.data_dir / DB_FILENAME
        with mock.patch.object(storage, "SCHEMA_VERSION", SCHEMA_VERSION - 1):
            previous = storage.Storage(db)
            try:
                self.assertEqual(previous.migrate(), SCHEMA_VERSION - 1)
            finally:
                previous.close()
        backup = maintenance.create_backup(self.data_dir, db)
        _write_maintenance(self.data_dir, {
            "phase": "migrating" if interrupted else "handover",
            "reason": "user",
            "source": {"version": "previous", "schemaVersion": SCHEMA_VERSION - 1},
            "target": _target("candidate"),
            "backupDir": backup["backupDir"],
            "backup": backup,
        })
        if interrupted:
            migrated = storage.Storage(db)
            try:
                self.assertEqual(migrated.migrate(), SCHEMA_VERSION)
            finally:
                migrated.close()
        candidate = self._start("candidate", DAILYSCREEN_RUN_DIR=str(self.data_dir / "missing"))
        self.assertEqual(candidate.wait(timeout=40), 1)
        failed = _record(self.data_dir)["maintenance"]
        self.assertEqual(failed["failure"]["stage"], "self-check")
        self.assertEqual(maintenance.schema_version(db), SCHEMA_VERSION)
        self.assertNotEqual(failed["migratedDigest"], backup["dbSha256"])
        from dailyscreen_plugin.worker_lock import WorkerLock

        with closing(WorkerLock(self.data_dir)):
            plan = _resolve_startup(
                self.data_dir, "previous", attempt="rollback", instance_id="rollback",
                started=time.monotonic(),
            )
        self.assertTrue(plan["restoredBackup"], plan)
        self.assertEqual(maintenance.schema_version(db), SCHEMA_VERSION - 1)

    def test_first_start_interrupted_before_database_continues_without_backup(self) -> None:
        _write_maintenance(self.data_dir, {
            "phase": "migrating",
            "reason": "first-start",
            "source": {"version": "legacy", "schemaVersion": None},
            "target": _target("version-first"),
            "backupDir": None,
            "backup": None,
        })
        process = self._start("version-first")
        with closing(process.connect()) as connection:
            self.assertEqual(connection.ready["runVersion"], "version-first")
            echo = connection.execute("after-first-resume", "smoke.echo", {"message": "续跑"})
            self.assertEqual(echo["result"]["status"], "committed", echo)
        record = _record(self.data_dir)
        self.assertEqual(record["current"]["version"], "version-first")
        self.assertEqual(record["maintenance"]["phase"], "resumed")
        self.assertIsNone(record["maintenance"]["backupDir"])
        self.assertEqual(process.shutdown(), 0)

    def test_first_start_interrupted_after_database_created_continues(self) -> None:
        first = self._start("version-a")
        with closing(first.connect()) as connection:
            connection.execute("seed-before-interrupt", "smoke.echo", {"message": "种子"})
        self.assertEqual(first.shutdown(), 0)
        _write_maintenance(self.data_dir, {
            "phase": "migrating",
            "reason": "first-start",
            "source": {"version": "legacy", "schemaVersion": SCHEMA_VERSION},
            "target": _target("version-a"),
            "backupDir": None,
            "backup": None,
        })
        resumed = self._start("version-a")
        with closing(resumed.connect()) as connection:
            found = connection.request(
                {"id": "r1", "method": "receipt", "requestId": "seed-before-interrupt"}
            )
            self.assertTrue(found["ok"], found)
        state = _record(self.data_dir)["maintenance"]
        self.assertEqual(state["phase"], "resumed")
        self.assertIsNone(state["backupDir"])
        self.assertEqual(resumed.shutdown(), 0)

    def test_interrupted_restore_is_resumed_on_startup(self) -> None:
        first = self._start("version-a")
        with closing(first.connect()) as connection:
            connection.execute("before-interrupted-restore", "smoke.echo", {"message": "保留"})
        self.assertEqual(first.shutdown(), 0)
        db_path = self.data_dir / DB_FILENAME
        backup = maintenance.create_backup(self.data_dir, db_path, label="switch")
        backup_dir = Path(backup["backupDir"])
        summary = {key: backup[key] for key in ("at", "dbBytes", "dbSha256", "schemaVersion", "receipts", "originals")}
        token = "startup-resume"
        temp = db_path.with_name(f"{db_path.name}.restore-{token}.tmp")
        maintenance.shutil.copy2(backup_dir / DB_FILENAME, temp)
        previous = {
            "db": str(db_path.with_name(f"{db_path.name}.pre-restore-{token}")),
            "-wal": str(db_path.with_name(f"{db_path.name}-wal.pre-restore-{token}")),
            "-shm": str(db_path.with_name(f"{db_path.name}-shm.pre-restore-{token}")),
        }
        os.replace(db_path, previous["db"])
        record = {
            "schema": 1,
            "dataDir": str(self.data_dir.resolve()),
            "current": {"version": "version-a", "dir": str(REPO_ROOT), "python": sys.executable},
            "versions": {},
            "shared": {"marketAuto": None, "confirmed": False, "autoConfirmed": False, "claims": {}},
            "maintenance": {
                "phase": "failed",
                "reason": "switch",
                "source": {"version": "version-a"},
                "target": _target("version-b"),
                "backupDir": str(backup_dir),
                "backup": summary,
                "restore": {
                    "backupDir": str(backup_dir),
                    "stage": "renamed",
                    "token": token,
                    "temp": str(temp),
                    "previous": previous,
                    "at": maintenance._utc_now(),
                },
            },
        }
        (self.data_dir / protocol.RUNTIME_FILE).write_text(json.dumps(record), encoding="utf-8")
        resumed = self._start("version-a")
        with closing(resumed.connect()) as connection:
            found = connection.request(
                {"id": "r1", "method": "receipt", "requestId": "before-interrupted-restore"}
            )
            self.assertTrue(found["ok"], found)
        state = _record(self.data_dir)["maintenance"]
        self.assertEqual(state["phase"], "rolled-back")
        self.assertTrue(state["rollback"]["restoredBackup"])
        self.assertIsNone(state.get("restore"))
        self.assertEqual(resumed.shutdown(), 0)


class RestoreBackupAtomicityTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name) / "data"
        self.data_dir.mkdir()
        self.db = self.data_dir / DB_FILENAME
        with closing(sqlite3.connect(str(self.db))) as connection:
            connection.execute("CREATE TABLE schema_meta (version INTEGER NOT NULL)")
            connection.execute("INSERT INTO schema_meta (version) VALUES (?)", (SCHEMA_VERSION,))
            connection.execute("CREATE TABLE receipts (request_id TEXT PRIMARY KEY)")
            connection.execute("INSERT INTO receipts (request_id) VALUES ('seed')")
            connection.execute("CREATE TABLE collab_connections (connection_id TEXT PRIMARY KEY)")
            connection.commit()
        self.backup = maintenance.create_backup(self.data_dir, self.db, label="test")
        self.backup_dir = Path(self.backup["backupDir"])

    def test_readonly_uri_escapes_special_directory_names(self) -> None:
        with tempfile.TemporaryDirectory(prefix="ds # ") as tmp:
            data_dir = Path(tmp) / "data #1"
            data_dir.mkdir()
            db = data_dir / DB_FILENAME
            with closing(sqlite3.connect(str(db))) as connection:
                connection.execute("CREATE TABLE schema_meta (version INTEGER NOT NULL)")
                connection.execute("INSERT INTO schema_meta (version) VALUES (?)", (SCHEMA_VERSION,))
                connection.execute("CREATE TABLE receipts (request_id TEXT PRIMARY KEY)")
                connection.execute("INSERT INTO receipts (request_id) VALUES ('special')")
                connection.commit()
            backup = maintenance.create_backup(data_dir, db, label="special")
            ok, why = maintenance.verify_no_new_writes(backup, db)
            self.assertTrue(ok, why)
            self.assertEqual(maintenance.receipt_count(db), 1)
            self.assertEqual(maintenance.schema_version(db), SCHEMA_VERSION)

    def test_verify_uses_database_snapshot_not_receipt_count(self) -> None:
        ok, _ = maintenance.verify_no_new_writes(self.backup, self.db)
        self.assertTrue(ok)
        with closing(sqlite3.connect(str(self.db))) as connection:
            connection.execute("INSERT INTO collab_connections (connection_id) VALUES ('new-profile')")
            connection.commit()
        ok, why = maintenance.verify_no_new_writes(self.backup, self.db)
        self.assertFalse(ok, why)
        self.assertIn("数据库内容已变化", why)

    def test_verify_refuses_unreadable_database(self) -> None:
        self.db.unlink()
        ok, why = maintenance.verify_no_new_writes(self.backup, self.db)
        self.assertFalse(ok, why)
        self.assertIn("无法读取", why)

    def test_backup_originals_are_verified_before_replacing_live_files(self) -> None:
        original = self.data_dir / "imports" / "sample.txt"
        original.parent.mkdir()
        original.write_bytes(b"original")
        backup = maintenance.create_backup(self.data_dir, self.db, label="originals")
        backup_dir = Path(backup["backupDir"])
        archived = backup_dir / "imports" / original.name
        original.unlink()
        database_before = self.db.read_bytes()
        for contents in (None, b"modified"):
            with self.subTest(contents=contents):
                if contents is None:
                    archived.unlink()
                else:
                    archived.write_bytes(contents)
                with self.assertRaises(maintenance.MaintenanceError) as caught:
                    maintenance.restore_backup(self.data_dir, backup_dir, self.db)
                self.assertIn("原件", str(caught.exception))
                self.assertEqual(self.db.read_bytes(), database_before)
                self.assertFalse(original.exists())
                self.assertIsNone(maintenance.restore_in_progress(self.data_dir))
        archived.write_bytes(b"original")
        maintenance.restore_backup(self.data_dir, backup_dir, self.db)
        self.assertEqual(original.read_bytes(), b"original")

    def test_backup_rejects_missing_database_referenced_original(self) -> None:
        with closing(sqlite3.connect(str(self.db))) as connection:
            connection.execute("CREATE TABLE import_sources (archive_name TEXT, content_digest TEXT)")
            connection.execute(
                "INSERT INTO import_sources VALUES (?, ?)",
                ("missing.src", hashlib.sha256(b"original").hexdigest()),
            )
            connection.commit()
        with self.assertRaises(maintenance.MaintenanceError) as caught:
            maintenance.create_backup(self.data_dir, self.db, label="missing-original")
        self.assertIn("missing.src", str(caught.exception))

    def test_installed_mismatch_preserves_current_and_previous_files(self) -> None:
        token = "installed-mismatch"
        previous = {
            "db": str(self.db.with_name(f"{self.db.name}.pre-restore-{token}")),
            "-wal": str(self.db.with_name(f"{self.db.name}-wal.pre-restore-{token}")),
            "-shm": str(self.db.with_name(f"{self.db.name}-shm.pre-restore-{token}")),
        }
        maintenance.shutil.copy2(self.db, previous["db"])
        with closing(sqlite3.connect(str(self.db))) as connection:
            connection.execute("INSERT INTO receipts (request_id) VALUES ('external-write')")
            connection.commit()
        before = hashlib.sha256(self.db.read_bytes()).hexdigest()
        _write_maintenance(self.data_dir, {
            "phase": "failed",
            "reason": "switch",
            "backupDir": str(self.backup_dir),
            "backup": {key: self.backup[key] for key in ("at", "dbBytes", "dbSha256", "schemaVersion", "receipts", "originals")},
            "restore": {
                "backupDir": str(self.backup_dir),
                "stage": "installed",
                "token": token,
                "temp": str(self.db.with_name(f"{self.db.name}.restore-{token}.tmp")),
                "previous": previous,
                "at": maintenance._utc_now(),
            },
        })
        with self.assertRaises(maintenance.MaintenanceError) as caught:
            maintenance.restore_backup(self.data_dir, self.backup_dir, self.db)
        self.assertIn("已恢复的数据库", str(caught.exception))
        self.assertEqual(hashlib.sha256(self.db.read_bytes()).hexdigest(), before)
        self.assertTrue(Path(previous["db"]).is_file(), "原始库保留文件不能被后续恢复覆盖")
        self.assertIsNone(maintenance.restore_in_progress(self.data_dir), "失败不能被每次启动重复重试")
        self.assertIn(previous["db"], str(caught.exception))

    def test_missing_backup_rolls_current_database_back(self) -> None:
        token = "missing-backup"
        previous = {
            "db": str(self.db.with_name(f"{self.db.name}.pre-restore-{token}")),
            "-wal": str(self.db.with_name(f"{self.db.name}-wal.pre-restore-{token}")),
            "-shm": str(self.db.with_name(f"{self.db.name}-shm.pre-restore-{token}")),
        }
        original = hashlib.sha256(self.db.read_bytes()).hexdigest()
        os.replace(self.db, previous["db"])
        (self.backup_dir / DB_FILENAME).unlink()
        _write_maintenance(self.data_dir, {
            "phase": "failed",
            "reason": "switch",
            "backupDir": str(self.backup_dir),
            "backup": {key: self.backup[key] for key in ("at", "dbBytes", "dbSha256", "schemaVersion", "receipts", "originals")},
            "restore": {
                "backupDir": str(self.backup_dir),
                "stage": "renamed",
                "token": token,
                "temp": str(self.db.with_name(f"{self.db.name}.restore-{token}.tmp")),
                "previous": previous,
                "at": maintenance._utc_now(),
            },
        })
        with self.assertRaises(maintenance.MaintenanceError):
            maintenance.restore_backup(self.data_dir, self.backup_dir, self.db)
        self.assertTrue(self.db.is_file(), "备份缺失时必须把当前库放回")
        self.assertEqual(hashlib.sha256(self.db.read_bytes()).hexdigest(), original)
        self.assertIsNone(maintenance.restore_in_progress(self.data_dir))

    def test_failed_copy_keeps_current_database(self) -> None:
        before = hashlib.sha256(self.db.read_bytes()).hexdigest()
        with mock.patch.object(maintenance.shutil, "copy2", side_effect=OSError("injected copy failure")):
            with self.assertRaises(maintenance.MaintenanceError):
                maintenance.restore_backup(self.data_dir, self.backup_dir, self.db)
        self.assertTrue(self.db.is_file(), "复制失败不能删除当前数据库")
        self.assertEqual(hashlib.sha256(self.db.read_bytes()).hexdigest(), before)
        self.assertIsNone(maintenance.restore_in_progress(self.data_dir))

    def test_wal_rename_failure_restores_the_already_moved_database(self) -> None:
        wal = self.db.with_name(f"{self.db.name}-wal")
        wal.write_bytes(b"retained wal fixture")
        original = self.db.read_bytes()
        replace = os.replace

        def fail_wal(source, target):
            if Path(source) == wal:
                raise PermissionError("injected WAL rename failure")
            return replace(source, target)

        with mock.patch.object(maintenance.os, "replace", side_effect=fail_wal):
            with self.assertRaises(maintenance.MaintenanceError):
                maintenance.restore_backup(self.data_dir, self.backup_dir, self.db)
        self.assertEqual(self.db.read_bytes(), original)
        self.assertTrue(wal.is_file())
        self.assertIsNone(maintenance.restore_in_progress(self.data_dir))

    def test_interrupted_after_rename_resumes_from_same_backup(self) -> None:
        token = "resume-test"
        temp = self.db.with_name(f"{self.db.name}.restore-{token}.tmp")
        backup_db = self.backup_dir / DB_FILENAME
        maintenance.shutil.copy2(backup_db, temp)
        previous = {
            "db": str(self.db.with_name(f"{self.db.name}.pre-restore-{token}")),
            "-wal": str(self.db.with_name(f"{self.db.name}-wal.pre-restore-{token}")),
            "-shm": str(self.db.with_name(f"{self.db.name}-shm.pre-restore-{token}")),
        }
        os.replace(self.db, previous["db"])
        _write_maintenance(self.data_dir, {
            "phase": "failed",
            "reason": "switch",
            "backupDir": str(self.backup_dir),
            "backup": {key: self.backup[key] for key in ("at", "dbBytes", "dbSha256", "schemaVersion", "receipts", "originals")},
            "restore": {
                "backupDir": str(self.backup_dir),
                "stage": "renamed",
                "token": token,
                "temp": str(temp),
                "previous": previous,
                "at": maintenance._utc_now(),
            },
        })
        manifest = maintenance.restore_backup(self.data_dir, self.backup_dir, self.db)
        self.assertEqual(manifest["dbSha256"], hashlib.sha256(self.db.read_bytes()).hexdigest())
        self.assertIsNone(maintenance.restore_in_progress(self.data_dir))
        self.assertFalse(Path(previous["db"]).exists(), "成功后清理保留的旧库文件")

    def test_interrupted_copy_can_resume_with_valid_temp(self) -> None:
        token = "prepared-test"
        temp = self.db.with_name(f"{self.db.name}.restore-{token}.tmp")
        maintenance.shutil.copy2(self.backup_dir / DB_FILENAME, temp)
        previous = {
            "db": str(self.db.with_name(f"{self.db.name}.pre-restore-{token}")),
            "-wal": str(self.db.with_name(f"{self.db.name}-wal.pre-restore-{token}")),
            "-shm": str(self.db.with_name(f"{self.db.name}-shm.pre-restore-{token}")),
        }
        _write_maintenance(self.data_dir, {
            "phase": "failed",
            "reason": "switch",
            "backupDir": str(self.backup_dir),
            "backup": {key: self.backup[key] for key in ("at", "dbBytes", "dbSha256", "schemaVersion", "receipts", "originals")},
            "restore": {
                "backupDir": str(self.backup_dir),
                "stage": "prepared",
                "token": token,
                "temp": str(temp),
                "previous": previous,
                "at": maintenance._utc_now(),
            },
        })
        maintenance.restore_backup(self.data_dir, self.backup_dir, self.db)
        self.assertEqual(hashlib.sha256(self.db.read_bytes()).hexdigest(), self.backup["dbSha256"])
        self.assertIsNone(maintenance.restore_in_progress(self.data_dir))


class MaintenanceOwnershipTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name) / "data"
        self.process: CoreProcess | None = None

    def tearDown(self) -> None:
        if self.process is not None:
            self.process.close()

    def start(self, **extra: str) -> CoreProcess:
        self.process = CoreProcess(self.data_dir, env_extra=_fast_env("owner-version", **extra))
        return self.process

    @staticmethod
    def freeze(connection, version: str = "owner-target") -> dict:
        return connection.request({
            "id": "freeze",
            "method": "maintenance",
            "action": "freeze",
            "input": {"target": _target(version), "reason": "user"},
        })

    def test_native_actions_and_freezing_exclude_each_other_across_adapters(self) -> None:
        process = self.start()
        owner = process.connect(client={"kind": "test", "pid": os.getpid(), "profileKey": "profile-owner"})
        peer = process.connect(client={"kind": "test", "pid": os.getpid(), "profileKey": "profile-peer"})
        self.addCleanup(owner.close)
        self.addCleanup(peer.close)
        before = runtime_record.maintenance_of(_record(self.data_dir))

        def native(connection, action):
            return connection.request({
                "id": action,
                "method": "maintenance",
                "action": action,
                "input": {"operationId": "outstanding-dsh-action"},
            })

        self.assertTrue(native(peer, "native-begin")["ok"])
        self.assertTrue(native(owner, "native-end")["ok"])
        self.assertEqual(self.freeze(owner)["error"]["code"], protocol.ERR_MAINTENANCE_BUSY)
        self.assertEqual(runtime_record.maintenance_of(_record(self.data_dir)), before)
        self.assertTrue(native(peer, "native-end")["ok"])
        self.assertTrue(self.freeze(owner)["ok"])
        self.assertEqual(native(peer, "native-begin")["error"]["code"], protocol.ERR_MAINTENANCE_BUSY)
        self.assertTrue(owner.request({"id": "abort", "method": "maintenance", "action": "abort"})["ok"])
        self.assertTrue(native(peer, "native-begin")["ok"])
        self.assertTrue(native(peer, "native-end")["ok"])

    def test_frozen_handshake_does_not_write_collaboration_connection(self) -> None:
        process = self.start()
        owner = process.connect(client={"kind": "test", "pid": os.getpid(), "profileKey": "profile-owner"})
        self.assertTrue(self.freeze(owner)["ok"])
        db = self.data_dir / DB_FILENAME
        before = _count(db, "collab_connections")
        record = process.endpoint()
        sock = socket.create_connection(("127.0.0.1", int(record["port"])), timeout=10)
        try:
            sock.sendall((json.dumps({
                "id": "frozen-hello",
                "method": "hello",
                "protocol": protocol.PROTOCOL_VERSION,
                "token": record["token"],
                "dataDir": record["dataDir"],
                "instanceId": record["instanceId"],
                "client": {"kind": "test", "pid": os.getpid(), "profileKey": "profile-new"},
            }, ensure_ascii=False) + "\n").encode("utf-8"))
            frame = json.loads(sock.makefile("rb").readline().decode("utf-8"))
        finally:
            sock.close()
        self.assertEqual(frame["type"], protocol.READY_TYPE, frame)
        self.assertNotIn("connectionId", frame)
        time.sleep(0.2)
        self.assertEqual(_count(db, "collab_connections"), before, "冻结期间握手不能写业务库")
        owner.close()
        process.close()

    def test_incompatible_late_handshake_does_not_join_a_pending_handover(self) -> None:
        process = self.start()
        with closing(process.connect()) as owner:
            def register(record):
                record["versions"]["owner-target"] = {
                    "version": "owner-target",
                    "ready": True,
                    "protocols": [protocol.PROTOCOL_VERSION],
                    "capabilities": list(protocol.REQUIRED_CAPABILITIES),
                }

            runtime_record.update_record(self.data_dir, register)
            self.assertTrue(self.freeze(owner)["ok"])
            record = process.endpoint()
            with socket.create_connection(("127.0.0.1", int(record["port"])), timeout=10) as sock:
                sock.sendall((json.dumps({
                    "id": "late-hello",
                    "method": "hello",
                    "protocols": [protocol.PROTOCOL_VERSION],
                    "requiredCapabilities": [*protocol.REQUIRED_CAPABILITIES, "heartbeat"],
                    "token": record["token"],
                    "dataDir": record["dataDir"],
                    "instanceId": record["instanceId"],
                    "client": {"kind": "test", "pid": os.getpid(), "label": "late desktop"},
                }) + "\n").encode())
                with sock.makefile("rb") as stream:
                    reply = json.loads(stream.readline())
            self.assertEqual(reply["error"]["code"], protocol.ERR_MAINTENANCE_INCOMPATIBLE)
            self.assertIn("late desktop", reply["error"]["message"])

    def test_other_end_cannot_abort_while_owner_online_but_can_after_disconnect(self) -> None:
        process = self.start()
        owner = process.connect(client={"kind": "test", "pid": os.getpid(), "profileKey": "profile-owner"})
        other = process.connect(client={"kind": "test", "pid": os.getpid(), "profileKey": "profile-other"})
        self.assertTrue(self.freeze(owner)["ok"])
        rejected = other.request({"id": "abort", "method": "maintenance", "action": "abort"})
        self.assertFalse(rejected["ok"], rejected)
        self.assertEqual(rejected["error"]["code"], protocol.ERR_MAINTENANCE_BUSY)
        owner.close()
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            record = _record(self.data_dir)
            ping = other.request({"id": "ping", "method": "ping"})
            if record["maintenance"]["phase"] == "rolled-back" and ping["result"]["frozen"] is False:
                break
            time.sleep(0.05)
        # 自动看护可能先解除冻结；两种结果都必须恢复写入，且不能留下冻结。
        record = _record(self.data_dir)
        self.assertIn(record["maintenance"]["phase"], ("rolled-back", "resumed"))
        echo = other.execute("after-takeover", "smoke.echo", {"message": "另一端恢复"})
        self.assertEqual(echo["result"]["status"], "committed", echo)
        other.close()
        process.close()

    def test_owner_disconnect_auto_thaws_and_restores_writes(self) -> None:
        process = self.start(DAILYSCREEN_CORE_OWNER_GRACE_SECONDS="0.3")
        owner = process.connect(client={"kind": "test", "pid": os.getpid(), "profileKey": "profile-owner"})
        other = process.connect(client={"kind": "test", "pid": os.getpid(), "profileKey": "profile-other"})
        self.assertTrue(self.freeze(owner)["ok"])
        owner.close()
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            status = other.request({"id": "status", "method": "maintenance", "action": "status"})["result"]
            if status["maintenance"]["phase"] == "rolled-back" and status["frozen"] is False:
                break
            time.sleep(0.05)
        self.assertEqual(_record(self.data_dir)["maintenance"]["phase"], "rolled-back")
        echo = other.execute("after-auto-thaw", "smoke.echo", {"message": "自动恢复"})
        self.assertEqual(echo["result"]["status"], "committed", echo)
        other.close()
        process.close()

    def test_deferred_identity_can_abort_after_owner_disconnects(self) -> None:
        process = self.start(DAILYSCREEN_CORE_OWNER_GRACE_SECONDS="10")
        owner = process.connect(client={"kind": "test", "pid": os.getpid(), "profileKey": "profile-owner"})
        self.assertTrue(self.freeze(owner)["ok"])
        owner.close()
        # 冻结期间的新握手不登记身份，但可用于补发 abort；恢复后服务端关闭这条连接。
        deferred = process.connect(client={"kind": "test", "pid": os.getpid(), "profileKey": "profile-deferred"})
        self.assertNotIn("connectionId", deferred.ready)
        aborted = deferred.request({"id": "abort", "method": "maintenance", "action": "abort"})
        self.assertTrue(aborted["ok"], aborted)
        self.assertTrue(aborted["result"]["thawed"], aborted)
        self.assertEqual(_record(self.data_dir)["maintenance"]["phase"], "rolled-back")
        with self.assertRaises(EOFError):
            deferred.next_frame(timeout=3)
        deferred.close()
        process.close()


class CoreThawResumesBackgroundTest(unittest.TestCase):
    def test_thaw_restarts_monitoring_consumer(self) -> None:
        from dailyscreen_plugin.core import Core

        with tempfile.TemporaryDirectory() as tmp:
            core = Core(Path(tmp) / "data", monitoring_auto=False, market_auto=False)
            try:
                core.begin_business()
                self.assertTrue(core.monitoring._thread is not None and core.monitoring._thread.is_alive())
                # 维护冻结保留尚未开始的手工监控受理，abort/thaw 后继续消费。
                calls: list[str] = []
                core.monitoring._run = lambda **kwargs: calls.append(str(kwargs.get("run_id")))
                with core.monitoring._queue_lock:
                    core.monitoring._queue.append({"run_id": "queued-during-freeze", "request_id": "r", "actor_id": "a",
                                                   "fingerprint": "f", "target_dates": [], "rule_keys": []})
                    core.monitoring._pending["r"] = {"fingerprint": "f", "result": {}}
                core.freeze_for_maintenance()
                self.assertFalse(core.monitoring._thread is not None and core.monitoring._thread.is_alive())
                self.assertEqual(len(core.monitoring._queue), 1, "冻结不能把已受理队列结算为失败")
                self.assertTrue(core.thaw())
                core.monitoring._wake.set()
                deadline = time.monotonic() + 4
                while time.monotonic() < deadline and core.monitoring._queue:
                    time.sleep(0.02)
                self.assertEqual(calls, ["queued-during-freeze"], "thaw 后应继续消费冻结保留的受理")
                self.assertFalse(core.frozen)
                self.assertTrue(core.monitoring._thread is not None and core.monitoring._thread.is_alive())
                self.assertFalse(core.monitoring._stop.is_set())
            finally:
                core.close()


class FreezeDoesNotBlockOnPendingTest(unittest.TestCase):
    def test_freeze_returns_quickly_and_reports_pending(self) -> None:
        from types import SimpleNamespace

        from dailyscreen_plugin.core import Core
        from dailyscreen_plugin.server import CoreServer

        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp) / "data"
            core = Core(data_dir, start_background=False, market_auto=False, monitoring_auto=False)
            server = CoreServer(core, data_dir, run_version="freeze-test", settle_seconds=30.0)
            try:
                server._pending_total = 1
                started = time.monotonic()
                result = server._maintenance_freeze(
                    {"target": _target("next-version")},
                    SimpleNamespace(host_key="host", profile_key="profile", label="test"),
                )
                elapsed = time.monotonic() - started
                self.assertLess(elapsed, 2.0, f"冻结不能等满结算期限（{elapsed:.1f}s）")
                self.assertFalse(result["settled"])
                self.assertEqual(result["pending"], 1)
                self.assertEqual(result["phase"], "frozen")
                with self.assertRaises(maintenance.MaintenanceError) as refused:
                    server._maintenance_backup(SimpleNamespace(host_key="host", profile_key="profile", label="test"))
                self.assertEqual(refused.exception.code, protocol.ERR_MAINTENANCE_BUSY)
                self.assertFalse((data_dir / protocol.BACKUPS_DIR).exists())
            finally:
                core.close()


if __name__ == "__main__":
    unittest.main()

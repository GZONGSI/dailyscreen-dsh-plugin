"""仅操作测试临时目录，校验清理、回收与停机工具。"""
import hashlib
import json
import sqlite3
import os
import subprocess
import sys
import tempfile
import time
import unittest
import zipfile
from datetime import date
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from dailyscreen_plugin import cleanup, data_management as dm, maintenance, runtime_record
from dailyscreen_plugin.market import store
from dailyscreen_plugin.storage import Storage
from dailyscreen_plugin.worker_lock import WorkerLock, WorkerBusyError
from test_market_service import MarketTestBase, build_fixture
from test_market_sources import TdxDailySource, _offline_http, _RangeServer, _tdx_member_package
from test_monitoring_service import MonitoringTestBase, TARGET


class OnlineTest(MarketTestBase):
    def setUp(self):
        super().setUp()
        self.peer = SimpleNamespace()
        self.conn = self.core.storage.connection

    def call(self, **body):
        return dm.manage(self.core, self.peer, {"owner": True, **body})

    def execute(self, **body):
        return self.call(token=self.call(**body)["token"])

    def test_market_cutoff_and_rebuild(self):
        self.core.monitoring.pause_auto()
        self.import_codes(["600000", "000001"])
        self.refresh()
        key = "000001.SZ"
        head = store.series_head(self.conn, key)
        before = "2026-11-10"
        def adjusted():
            return self.conn.execute(
                "select b.trade_date, b.close*s.anchor/f.factor from market_raw_bars b "
                "join market_series s using(security_id) join market_factors f using(security_id) "
                "where b.security_id=? and b.trade_date>=? and b.trade_date>=f.effective_date "
                "and b.trade_date<f.end_date order by b.trade_date", (key, before)
            ).fetchall()
        rows = adjusted()
        self.assertEqual(rows[0][0], before)
        self.execute(action="market", before=before)
        self.assertEqual(adjusted(), rows)
        new = store.series_head(self.conn, key)
        self.assertEqual(new["firstDate"], before)
        self.assertGreater(new["seriesVersion"], head["seriesVersion"])
        self.assertFalse(self.conn.execute("select 1 from market_turnover where trade_date<?", (before,)).fetchone())
        self.execute(action="market", before="all")
        self.assertIsNone(store.series_head(self.conn, key))
        self.assertTrue(self.status()["pendingCount"])
        self.refresh()
        self.assertEqual(adjusted(), rows)

    def test_suspension_remains_covered_until_last_bar_removed(self):
        self.core.monitoring.pause_auto()
        build_fixture(self.fixture, omit={"000001.SZ": {date(2026, 11, 13)}})
        fixture = json.loads(self.fixture.read_text(encoding="utf8"))
        fixture["suspensions"] = [dict(securityId="000001.SZ", kind="continuous",
                                        start="2026-11-13", end="2026-11-13", reason="停牌")]
        self.fixture.write_text(json.dumps(fixture), encoding="utf8")
        self.import_codes(["000001"])
        self.refresh()
        old = store.series_head(self.conn, "000001.SZ")
        self.execute(action="market", before="2026-11-10")
        self.assertEqual(store.series_head(self.conn, "000001.SZ")["checkedThrough"], old["checkedThrough"])
        self.assertEqual(self.status()["stocks"][0]["state"], "suspended")
        self.execute(action="market", before="2026-11-13")
        self.assertIsNone(store.series_head(self.conn, "000001.SZ"))
        self.assertFalse(self.conn.execute("select 1 from market_factors").fetchone())

    def test_cache_stale_preview_and_owner(self):
        folder = self.data_dir / "market-cache"
        folder.mkdir(exist_ok=True)
        archive = folder / "hsjday.zip"
        unknown = folder / "personal.zip"
        def update_package(data):
            archive.write_bytes(data)
            (folder / "package.json").write_text(json.dumps(dict(
                version="test", date="2026-11-18", bytes=len(data), sha256=cleanup.digest(archive)
            )))
        update_package(b"cache")
        unknown.write_bytes(b"keep")
        with self.assertRaises(ValueError):
            dm.manage(self.core, self.peer, {"action": "cache"})
        token = self.call(action="cache")["token"]
        update_package(b"new")
        with self.assertRaises(ValueError):
            self.call(token=token)
        self.assertTrue(archive.exists())
        with self.assertRaises(ValueError):
            self.call(token=token)
        member = folder / "tdx-members" / "version-123" / "000001.SZ.day"
        member.parent.mkdir(parents=True)
        member.write_bytes(b"day")
        self.assertGreater(self.execute(action="cache")["released"], 3)
        self.assertFalse(archive.exists())
        self.assertTrue(member.exists())  # 无成员清单，不能凭扩展名删除
        other = folder / "package.json"
        other.write_text('{"name":"another-app"}')
        self.assertEqual(self.execute(action="cache")["released"], 0)
        self.assertEqual(unknown.read_bytes(), b"keep")
        self.assertTrue(other.exists())

    def test_source_rebuilds_cache_without_losing_offline_chart(self):
        self.core.monitoring.pause_auto()
        self.import_codes(["000001"])
        self.refresh()
        query = {"securityId": "000001.SZ", "limit": 20}
        chart = self.core.read("market.series", query)
        server = _RangeServer(_tdx_member_package()[0])
        source = TdxDailySource(self.data_dir / "market-cache", http=_offline_http,
                                range_http=server, range_retry_delay=0)
        target = date(2026, 11, 18)
        source.prepare(target, securities=["000001.SZ"])
        members = source.selected_manifest()["members"]
        count = len(server.calls)
        self.assertGreater(self.execute(action="cache")["released"], 0)
        self.assertEqual(self.core.read("market.series", query), chart)
        self.assertEqual(len(server.calls), count)
        source.prepare(target, securities=["000001.SZ"])
        self.assertGreater(len(server.calls), count)
        self.assertEqual(source.selected_manifest()["members"], members)

    def test_expiry_and_maintenance(self):
        token = self.call(action="cache")["token"]
        with patch.object(dm.time, "monotonic", return_value=time.monotonic() + 180), self.assertRaises(ValueError):
            self.call(token=token)
        runtime_record.update_record(self.data_dir, lambda r: r.update(maintenance={"phase": "frozen"}))
        with self.assertRaises(maintenance.MaintenanceError):
            self.execute(action="cache")

    def test_protected_backups(self):
        first, second, third = [maintenance.create_backup(self.data_dir, self.core.storage.db_path)
                                for _ in range(3)]
        runtime_record.update_record(self.data_dir, lambda r: r.update(maintenance={
            "backupDir": second["backupDir"], "phase": "resumed"
        }))
        self.call(action="inventory")
        for item in (second, third):
            with self.assertRaises(ValueError):
                self.call(action="backup", name=Path(item["backupDir"]).name)
        self.execute(action="backup", name=Path(first["backupDir"]).name)
        self.assertFalse(Path(first["backupDir"]).exists())

    def test_invalid_runtime_cannot_unprotect_backup(self):
        first = maintenance.create_backup(self.data_dir, self.core.storage.db_path)
        maintenance.create_backup(self.data_dir, self.core.storage.db_path)
        runtime_record.write_record(self.data_dir, {"maintenance": None})
        token = self.call(action="backup", name=Path(first["backupDir"]).name)["token"]
        (self.data_dir / cleanup.RUNTIME).write_text("{")
        with self.assertRaises(maintenance.MaintenanceError):
            self.call(token=token)
        self.assertTrue(Path(first["dbPath"]).exists())

    def test_busy_and_no_space(self):
        with self.core.monitoring._run_lock, self.assertRaises(maintenance.MaintenanceError):
            self.execute(action="cache")
        with patch.object(dm.shutil, "disk_usage", return_value=SimpleNamespace(free=0)):
            with self.assertRaisesRegex(ValueError, "空间不足"):
                self.execute(action="compact")
        reader = self.core.storage.connect_worker()
        self.addCleanup(reader.close)
        reader.execute("begin")
        reader.execute("select * from market_series").fetchall()
        self.conn.execute("update plugin_settings set fetch_on_import=0")
        self.conn.execute("create table test_busy(id integer)")
        self.conn.execute("pragma busy_timeout=10")
        with self.assertRaises(maintenance.MaintenanceError):
            dm.compact(self.data_dir, self.conn)
        reader.close()
        self.execute(action="compact")
        self.assertEqual(self.conn.execute("pragma quick_check").fetchone()[0], "ok")


class HistoryTest(MonitoringTestBase):
    def test_saved_evidence_and_plan_order_survive_cleanup(self):
        self.import_codes(["000001"])
        self.refresh_market()
        query = {"targetDate": TARGET}
        self.command("monitoring.daily.evaluate", query)
        before = self.core.read("monitoring.daily.results", query)
        self.assertEqual(len(before["evaluations"]), 3)
        conn = self.core.storage.connection
        conn.executemany("INSERT INTO business_plans VALUES (?, 'test', '{}')", [("z",), ("a",)])
        conn.executemany("INSERT INTO receipts(request_id,command_name,actor_id,status,created_at,result_json) VALUES (?, 'candidate.act', 'tester', 'committed', '2026-01-01', '{}')",
                         [(f"page-{i}",) for i in range(25)])

        def pages():
            first = self.core.read("research.receipts", {"query": "tester"})
            self.assertIsNotNone(first["nextBefore"])
            second = self.core.read("research.receipts", {"query": "tester", "before": first["nextBefore"]})
            return [r["requestId"] for r in first["items"] + second["items"]]

        def rows(table):
            return [tuple(row) for row in conn.execute(f"SELECT * FROM {table} ORDER BY rowid DESC")]
        plans, receipts = rows("business_plans"), rows("receipts")
        peer = SimpleNamespace()
        for action in ("market", "compact"):
            preview = dm.manage(self.core, peer, dict(owner=True, action=action, before="all"))
            result = dm.manage(self.core, peer, dict(owner=True, token=preview["token"]))
            self.assertIsNone(result["backup"])
            self.assertEqual(self.core.read("monitoring.daily.results", query), before)
            self.assertEqual(pages(), [f"page-{i}" for i in reversed(range(25))])
            self.assertEqual(rows("business_plans"), plans)
            self.assertEqual(rows("receipts"), receipts)


class OfflineTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve() / "custom"
        self.db = self.root / cleanup.DB
        db = Storage(self.db)
        db.migrate()
        db.close()
        WorkerLock(self.root).close()
        runtime_record.write_record(self.root, {"current": {"version": "test"}})
        self.sentinel = self.root / "my-note.txt"
        self.sentinel.write_text("keep")
        self.backup = self.root.parent / "saved.zip"

    def tool(self, *args, confirm="custom\nDELETE\n"):
        return subprocess.run([sys.executable, "-I", cleanup.__file__, *args, str(self.root)],
                              input=confirm, capture_output=True, text=True, timeout=30)

    def test_preview_cancel_backup_and_restore(self):
        self.assertEqual(self.tool("reset").returncode, 0)
        self.assertNotEqual(self.tool("reset", "--apply", confirm="no\n").returncode, 0)
        self.assertNotEqual(self.tool("reset", "--apply", "--backup", str(self.root / "bad.zip")).returncode, 0)
        self.assertTrue(self.db.exists())
        done = self.tool("reset", "--apply", "--backup", str(self.backup))
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertFalse(self.db.exists())
        self.assertTrue((self.root / cleanup.RUNTIME).exists())
        with zipfile.ZipFile(self.backup) as z:
            z.extract(cleanup.DB, self.root)
        db = Storage(self.db)
        self.assertEqual(db.connection.execute("pragma quick_check").fetchone()[0], "ok")
        db.close()
        self.assertEqual(self.sentinel.read_text(), "keep")

    def test_purge_venv_and_mixed_directory(self):
        venv = self.root / "venv"
        exe = venv / "Scripts" / "python.exe"
        exe.parent.mkdir(parents=True)
        exe.write_bytes(b"test")
        (venv / "pyvenv.cfg").write_text("home = external")
        personal = venv / "notes.txt"
        personal.write_text("keep")
        manifest = self.root / "backups" / "unknown" / "backup.json"
        manifest.parent.mkdir(parents=True)
        manifest.write_text("not valid")
        runtime_record.write_record(self.root, {"current": {"version": "test", "python": str(exe)}})
        self.assertNotIn("venv/Scripts/python.exe", cleanup.offline_plan(self.root, "purge")[0])
        result = self.tool("purge", "--environment", "--apply")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(exe.exists())
        self.assertTrue(manifest.exists())
        self.assertEqual(personal.read_text(), "keep")

    @unittest.skipUnless(os.name == "nt", "Windows 删除共享冲突")
    def test_locked_pending_file_stops_before_database(self):
        pending = self.root / "pending" / ("profile-" + "e"*24) / ("b"*32 + ".json")
        pending.parent.mkdir(parents=True)
        pending.write_text("{}")
        with pending.open("rb"):
            self.assertNotEqual(self.tool("reset", "--apply").returncode, 0)
        self.assertTrue(self.db.exists())
        self.assertTrue((self.root / cleanup.MARKER).exists())
        self.assertEqual(self.tool("reset", "--apply").returncode, 0)
        self.assertFalse(pending.exists())
        self.assertFalse(self.db.exists())

    @unittest.skipUnless(os.name == "nt", "Windows 删除共享冲突")
    def test_busy_database_preserves_originals_and_allows_resume(self):
        original = self.root / "imports" / ("a"*32 + ".src")
        original.parent.mkdir(exist_ok=True)
        original.write_bytes(b"source")
        conn = sqlite3.connect(self.db)
        conn.execute("INSERT INTO import_sources VALUES ('test',0,'csv','file.csv','abc',?,?)",
                     (cleanup.digest(original), original.name))
        conn.commit()
        conn.close()
        with self.db.open("rb"):
            self.assertNotEqual(self.tool("purge", "--apply").returncode, 0)
        self.assertEqual(original.read_bytes(), b"source")
        self.assertTrue((self.root / cleanup.RUNTIME).exists())
        done = self.tool("purge", "--apply", "--backup", str(self.backup))
        self.assertEqual(done.returncode, 0, done.stderr)
        with zipfile.ZipFile(self.backup) as z:
            self.assertEqual(z.read(original.relative_to(self.root).as_posix()), b"source")
        self.assertFalse(original.exists())

    def test_foreign_files_survive_purge(self):
        other = self.root / "imports" / ("e"*32 + ".src")
        other.parent.mkdir(exist_ok=True)
        files = [other, self.root / "core.log", self.root / "market-cache/package.json"]
        for file in files:
            file.parent.mkdir(exist_ok=True)
            file.write_text("personal")
        result = self.tool("purge", "--apply")
        self.assertEqual(result.returncode, 0, result.stderr)
        for file in files:
            self.assertEqual(file.read_text(), "personal")

    def test_untracked_files_survive_reset_and_next_start(self):
        from dailyscreen_plugin.imports.service import ImportService

        other = self.root / "imports" / ("a"*32 + ".src")
        other.parent.mkdir(exist_ok=True)
        other.write_bytes(b"personal")
        result = self.tool("reset", "--apply")
        self.assertEqual(result.returncode, 0, result.stderr)
        db = Storage(self.db)
        self.addCleanup(db.close)
        db.migrate()
        ImportService(db, None, self.root).prune()
        self.assertEqual(other.read_bytes(), b"personal")

    @unittest.skipUnless(os.name == "nt", "Windows 删除共享冲突")
    def test_partial_version_can_resume_with_original_digest(self):
        folder = self.root / "versions" / "test"
        folder.mkdir(parents=True)
        h = hashlib.sha256()
        for name in ("a.py", "b.py"):
            (folder / name).write_bytes(b"payload")
            h.update(name.encode() + b"\0" + hashlib.sha256(b"payload").digest() + b"\n")
        entry = dict(version="test", dir=str(folder), digest=h.hexdigest())
        (folder / "version.json").write_text(json.dumps(entry))
        runtime_record.write_record(self.root, {"current": entry, "versions": {"test": entry}})
        with (folder / "b.py").open("rb"):
            self.assertNotEqual(self.tool("purge", "--apply").returncode, 0)
        self.assertFalse((folder / "a.py").exists())
        self.assertTrue((folder / "version.json").exists())
        result = self.tool("purge", "--apply")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(folder.exists())

    def test_finish_interrupted_after_runtime_removal(self):
        selected, _ = cleanup.offline_plan(self.root, "purge")
        marker = self.root / cleanup.MARKER
        marker.write_text(json.dumps(dict(mode="purge", files=selected, environment=False)))
        self.assertFalse(cleanup.remove_files(self.root, selected))
        result = self.tool("purge", "--apply", "--backup", str(self.backup))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(marker.exists())
        self.assertFalse(self.backup.exists())
        self.assertTrue(self.sentinel.exists())

    @unittest.skipUnless(os.name == "nt", "Windows 删除共享冲突")
    def test_busy_backup_keeps_manifest_for_retry(self):
        folder = Path(maintenance.create_backup(self.root, self.db)["backupDir"])
        with (folder / cleanup.DB).open("rb"):
            self.assertNotEqual(self.tool("purge", "--apply").returncode, 0)
        self.assertTrue((folder / "backup.json").exists())
        done = self.tool("purge", "--apply")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertFalse(folder.exists())

    def test_first_start_does_not_write_an_already_locked_empty_guard(self):
        guard = self.root / "worker.guard"
        guard.write_bytes(b"")
        with cleanup.exclusive(self.root):
            with self.assertRaises(WorkerBusyError):
                WorkerLock(self.root)
            self.assertEqual(guard.stat().st_size, 0)
        WorkerLock(self.root).close()

    def test_guard_and_outside_link(self):
        lock = WorkerLock(self.root)
        try:
            self.assertNotEqual(self.tool("purge", "--apply").returncode, 0)
            self.assertTrue(self.db.exists())
        finally:
            lock.close()
        outside = self.root.parent / "external"
        outside.mkdir()
        sentinel = outside / "hsjday.zip"
        sentinel.write_bytes(b"keep")
        link = self.root / "market-cache"
        if os.name == "nt":
            import _winapi
            _winapi.CreateJunction(str(outside), str(link))
        else:
            link.symlink_to(outside, target_is_directory=True)
        result = self.tool("purge", "--apply")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.db.exists())
        self.assertEqual(sentinel.read_bytes(), b"keep")
        self.assertEqual(self.sentinel.read_text(), "keep")

    def test_resume_never_trusts_extra_marker_paths(self):
        pending = self.root / "pending" / ("profile-" + "e"*24) / ("a"*32 + ".json")
        pending.parent.mkdir(parents=True)
        pending.write_text("{}")
        files, _ = cleanup.offline_plan(self.root, "reset")
        files[self.sentinel.name] = cleanup.scan(self.root)[0][self.sentinel.name]
        marker = self.root / cleanup.MARKER
        marker.write_text(json.dumps({"mode": "reset", "environment": False, "files": files}))
        pending.unlink()
        result = self.tool("reset", "--apply")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.sentinel.read_text(), "keep")
        self.assertFalse(marker.exists())
        lock = WorkerLock(self.root)
        lock.close()
        db = Storage(self.db)
        db.migrate()
        self.assertEqual(db.connection.execute("select count(*) from receipts").fetchone()[0], 0)
        db.close()

    def test_interrupted_cleanup_rechecks_files(self):
        files, _ = cleanup.offline_plan(self.root, "reset")
        marker = self.root / cleanup.MARKER
        marker.write_text(json.dumps({"mode": "reset", "environment": False, "files": files}))
        with self.assertRaises(WorkerBusyError):
            WorkerLock(self.root)
        self.db.write_bytes(b"new")
        self.assertNotEqual(self.tool("reset", "--apply").returncode, 0)
        self.assertEqual(self.db.read_bytes(), b"new")

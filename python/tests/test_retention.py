"""在独立运行目录验证成功交班后的历史轮换。"""

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from dailyscreen_plugin import maintenance, retention, runtime_record
from dailyscreen_plugin.storage import DB_FILENAME, Storage


class RetentionTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        db = self.root / DB_FILENAME
        store = Storage(db)
        try:
            store.migrate()
        finally:
            store.close()
        self.copies = [
            Path(maintenance.create_backup(self.root, db)["backupDir"]) for _ in range(5)
        ]
        self.legacy = Path(maintenance.create_backup(self.root, db, label="legacy")["backupDir"])
        versions = {}
        for i in range(1, 7):
            key = f"core.{i}"
            folder = self.root / "versions" / key
            folder.mkdir(parents=True)
            versions[key] = {
                "version": key, "dir": str(folder), "ready": True,
                "preparedAt": f"2026-12-0{i}T00:00:00.000Z",
            }
            (folder / "version.json").write_text(json.dumps(versions[key]), encoding="utf-8")
        self.record = {
            "current": versions["core.5"], "versions": versions,
            "maintenance": {
                "phase": "resumed", "source": versions["core.1"],
                "resumeBoundary": {"version": "core.5"}, "backupDir": str(self.copies[-1]),
            },
        }
        runtime_record.write_record(self.root, self.record)

    def test_keep_source_latest_current_new_candidate_and_three_auto_backups(self):
        for _ in range(2):
            retention.cleanup_after_switch(self.root)
        record = runtime_record.read_record(self.root)
        expected = {"core.1", "core.4", "core.5", "core.6"}
        self.assertEqual(set(record["versions"]), expected)
        self.assertEqual({p.name for p in (self.root / "versions").iterdir()}, expected)
        self.assertEqual(set((self.root / "backups").iterdir()), {*self.copies[-3:], self.legacy})
        self.assertEqual(record["maintenance"], self.record["maintenance"])
        self.assertTrue((self.root / DB_FILENAME).is_file())

    def test_skip_failed_switch_unmanaged_paths_and_protected_backup(self):
        state = self.record["maintenance"]
        for phase in ("failed", "handover", "migrating", "rolled-back"):
            state["phase"] = phase
            self.assertEqual(retention.cleanup_plan(self.root, self.record), [])
        state.update(phase="resumed", backupDir=str(self.copies[0]))
        self.record["versions"]["core.2"]["dir"] = str(self.root)
        (self.root / "versions/core.3/version.json").unlink()
        (self.copies[1] / "backup.json").unlink()
        self.assertEqual(retention.cleanup_plan(self.root, self.record), [])

    def test_busy_directories_remain_registered_for_next_switch(self):
        with patch.object(retention.shutil, "rmtree", side_effect=PermissionError("busy")), patch("sys.stderr"):
            retention.cleanup_after_switch(self.root)
        self.assertEqual(runtime_record.read_record(self.root)["versions"], self.record["versions"])
        self.assertTrue(all(p.is_dir() for p in self.copies))

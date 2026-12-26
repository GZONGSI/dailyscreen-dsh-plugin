"""工单 08。验证目录策略确实改变调度、范围、补算和备份。"""
import uuid
from datetime import date, timedelta
from unittest.mock import patch

from test_monitoring_service import MonitoringTestBase, beijing, TARGET
from dailyscreen_plugin import data_management, maintenance, policies
from dailyscreen_plugin.domain import DomainError
from dailyscreen_plugin.market.calendar import automatic_slot
from dailyscreen_plugin.monitoring import daily, history, parameters as p


class PolicyTest(MonitoringTestBase):
    def save(self, key, **patch):
        current = self.core.read("settings.get")["policies"][key]
        self.core.execute(str(uuid.uuid4()), {"kind":"human", "id":"business-owner"},
                          dict(name="settings.update", input=dict(key=key, expected=current, value={**current, **patch})))

    def test_scope_is_dated_and_viewers_are_independent(self):
        self.import_codes(["000001","600519"])
        self.observe("000001.SZ")
        group = self.default_group()["groupId"]
        self.command("observation.update", dict(surface="session", groupId=group))
        self.assertIsNone(self.core.read("observation.view")["state"]["groupId"])
        self.assertEqual(self.core.read("observation.view", {"surface":"session"})["state"]["groupId"], group)
        self.clock.value = beijing("2026-11-12T18:00:00+08:00")
        self.save("tracking", imports=False)
        with self.assertRaises(DomainError):
            self.save("tracking", observed=False)
        self.refresh_market()
        with self.core.storage.transaction(read_only=True) as conn:
            def members(day):
                return set(daily.snapshot(conn, date.fromisoformat(day), self.clock.value)[1])
            self.assertEqual(members("2026-11-12"), {"000001.SZ", "600519.SH"})
            self.assertEqual(members(TARGET), {"000001.SZ"})

    def test_shared_period_is_dated_and_excluded_from_rule_versions(self):
        self.import_codes(["000001"])
        self.clock.value = beijing("2026-11-12T18:00:00+08:00")
        for invalid in (0, 5, 30, 59, True, 60.0):
            with self.assertRaises(DomainError):
                self.save("tracking", importDays=invalid)
        self.save("tracking", importDays=250)
        self.save("tracking", observed=False)
        self.save("tracking", importDays=120)
        self.refresh_market()
        with self.core.storage.transaction(read_only=True) as conn:
            self.assertFalse(policies.scope(conn, TARGET)["observed"])
            self.assertEqual(p.lookback(conn), 121)
        catalog = self.core.read(p.CATALOG)
        self.assertNotIn("importDays", catalog["fields"])
        changes = dict(volumeMove=dict(importDays=120))
        with self.assertRaisesRegex(DomainError, "导入股票跟踪期限"):
            self.core.read(p.PREVIEW, dict(expectedVersion=1, changes=changes))
        with self.assertRaisesRegex(DomainError, "导入股票跟踪期限"):
            self.core.read(p.TRIAL, dict(variants=[changes]))
        report = self.core.read(p.TRIAL, dict(start="2026-11-12", targetDate=TARGET))
        self.assertEqual([{v["importDays"] for v in d["variants"][0].values()} for d in report["days"]],
                         [{60}, {120}])
        service = self.core.monitoring
        service._auto_check = True
        worker = self.core.storage.connect_worker()
        self.addCleanup(worker.close)
        history.process(service, worker)
        published = self.core.read(daily.READ, dict(targetDate=TARGET))["evaluations"]
        self.assertEqual([r["coverage"]["importDays"] for r in published], [120] * 3)
        self.command(daily.RUN, dict(targetDate=TARGET))
        self.assertEqual(self.core.read(daily.READ, dict(targetDate=TARGET))["evaluations"], published)
        self.assertTrue(all(v == 1 for v in self.core.read(p.CATALOG)["versions"].values()))

    def test_import_expiry_reimport_observation_and_unlimited(self):
        self.clock.value = beijing("2025-01-03T10:00:00+08:00")
        self.import_codes(["000001", "600519"])
        self.clock.value = beijing("2026-09-01T10:00:00+08:00")
        self.observe("600519.SH")
        self.clock.value = beijing("2026-11-11T18:00:00+08:00")
        self.save("tracking", importDays=-1)
        self.clock.value = beijing("2026-11-12T18:00:00+08:00")
        self.save("tracking", importDays=60)
        self.clock.value = beijing("2026-11-13T09:00:00+08:00")
        self.import_codes(["000001"])
        self.refresh_market()
        with self.core.storage.transaction(read_only=True) as conn:
            def pool(day):
                return daily.snapshot(conn, date.fromisoformat(day), self.clock.value)[1]
            self.assertEqual(set(pool("2026-11-11")), {"600519.SH"})
            old = pool("2026-11-12")["000001.SZ"][0]
            self.assertTrue(old["importActive"])
            self.assertIsNone(old["scopeGap"])
            self.assertEqual(pool(TARGET)["000001.SZ"][0]["importAge"], 1)
            self.assertFalse(pool(TARGET)["600519.SH"][0]["importActive"])

    def test_upgrade_preserves_legacy_replay_and_normalizes_short_windows(self):
        with self.core.storage.transaction() as conn:
            job = history.load(conn)
            for old, new in ((0, 60), (10, 60), (120, 120), (250, 250), (30, 60)):
                history.save(conn, dict(job, policy=dict(auto=False, backfill=True, importDays=old)))
                self.assertEqual(history.policy(conn), dict(auto=False, backfill=True, importDays=new))
            conn.execute("UPDATE schema_meta SET version=42")
        from dailyscreen_plugin.storage import SCHEMA_VERSION
        self.assertEqual(self.core.storage.migrate(), SCHEMA_VERSION)
        with self.core.storage.transaction(read_only=True) as conn:
            boundary = date.fromisoformat(next(iter(policies.read(conn, "ranges"))))
            legacy = dict(importDays=10)
            self.assertEqual(policies.import_days(conn, (boundary-timedelta(days=1)).isoformat(), legacy), 10)
            self.assertEqual(policies.import_days(conn, boundary.isoformat(), legacy), 60)

    def test_scheduled_backup_rotation_and_failed_backup_does_not_trim(self):
        self.import_codes(["000001"])
        self.refresh_market()
        self.save("care", backup=True, copies=1)
        switch = maintenance.create_backup(self.data_dir,self.core.storage.db_path)
        def run(day):
            data_management.scheduled(self.core, self.clock.value+timedelta(days=day))
            status = self.core.read("settings.get")["careStatus"]
            self.assertNotIn("error",status)
            return status["backup"]
        first = run(0)
        self.assertEqual(first,run(0))
        second = run(1)
        self.assertNotEqual(first,second)
        self.assertTrue((self.data_dir / "backups" / second / "backup.json").exists())
        self.assertFalse((self.data_dir / "backups" / first / "backup.json").exists())
        self.assertTrue(maintenance.read_manifest(switch["backupDir"]))
        self.save("care", years=1)
        def count():
            return self.core.storage.connection.execute("SELECT count(*) FROM market_raw_bars").fetchone()[0]
        self.assertGreater(count(),0)
        before = count()
        with patch.object(maintenance,"create_backup",side_effect=OSError("disk")):
            data_management.scheduled(self.core,self.clock.value+timedelta(days=800))
        self.assertEqual(count(),before)
        self.assertEqual(self.core.read("settings.get")["careStatus"]["error"],"disk")
        run(801)
        self.assertEqual(count(),0)

    def test_market_schedule_and_scope(self):
        self.import_codes(["000001","600519"])
        self.observe("000001.SZ")
        self.save("quotes", hour=18, attempts=2, observedOnly=True, fill=False)
        self.clock.value = beijing("2026-11-13T17:30:00+08:00")
        self.assertEqual(self.core.market.refresh({"mode":"auto"},now=self.clock.value)["status"], "not-due")
        self.clock.value += timedelta(hours=1)
        run = self.core.market.refresh({"mode":"auto"},now=self.clock.value)
        self.assertIsNotNone(run["runId"])
        self.assertEqual([r[0] for r in self.core.storage.connection.execute("SELECT security_id FROM market_series")],["000001.SZ"])
        self.assertEqual(automatic_slot(self.clock.value+timedelta(hours=1),startup=False,hour=18,attempts=2),4)
        self.assertIsNone(automatic_slot(self.clock.value+timedelta(hours=2),startup=False,hour=18,attempts=2))

    def test_pool_and_correction_triggers_are_independent(self):
        self.import_codes(["000001","600519"])
        self.refresh_market()
        service = self.core.monitoring
        service._auto_check = True
        conn = self.core.storage.connect_worker()
        self.addCleanup(conn.close)
        self.save("tracking", poolChange=False, corrections=False, backfill=False)
        with patch.object(daily, "publish", wraps=daily.publish) as published:
            history.process(service,conn)
            self.assertEqual(published.call_count,1)
            self.observe("000001.SZ")
            history.process(service,conn)
            self.assertEqual(published.call_count,1)
            conn.execute("UPDATE market_series SET series_version=series_version+1")
            history.process(service,conn)
            self.assertEqual(published.call_count,1)
            self.save("tracking", corrections=True)
            conn.execute("UPDATE market_series SET series_version=series_version+1")
            history.process(service,conn)
            self.assertEqual(published.call_count,2)

    def test_history_lookback_retains_pending_dates(self):
        self.import_codes(["000001","600519"])
        self.refresh_market()
        service = self.core.monitoring
        service._auto_check = True
        conn = self.core.storage.connect_worker()
        self.addCleanup(conn.close)
        job = history.load(conn)
        job["start"] = "2026-09-01"
        history.save(conn,job)
        self.save("tracking",depth=20)
        for _ in range(22):
            if not history.process(service,conn):
                break
        part = history.progress(history.load(conn),"volumeMove")
        self.assertEqual((part["done"],part["state"]),(20,"waiting"))
        self.save("tracking", depth=0)
        self.assertTrue(history.process(service,conn))

    def test_old_alert_options_are_ignored_and_board_refresh_remains_available(self):
        from dailyscreen_plugin import policies
        with self.core.storage.transaction() as conn:
            policies.store(conn, "alerts", {"enabled": True})
        self.assertNotIn("alerts", self.core.read("settings.get")["policies"])
        signal = self.core.read("monitoring.daily.signal", {"alerts": True})
        self.assertEqual(set(signal), {"running", "publishedSignature"})
        with self.assertRaises(DomainError):
            self.core.execute(str(uuid.uuid4()), {"kind": "human", "id": "business-owner"},
                              dict(name="settings.update", input=dict(key="alerts", value={}, expected={})))

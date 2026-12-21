"""SQLite 存储：schema 版本、回执去重与重复打开。"""

from __future__ import annotations

import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from dailyscreen_plugin.storage import (  # noqa: E402
    DB_FILENAME,
    SCHEMA_VERSION,
    Storage,
    StorageError,
)


class StorageTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.db_path = Path(self._tmp.name) / DB_FILENAME

    def _open(self) -> Storage:
        storage = Storage(self.db_path)
        self.addCleanup(storage.close)
        storage.migrate()
        return storage

    def test_upgrade_from_v36_cleans_skipped_star_and_indexes_cycles(self):
        from unittest.mock import patch
        with patch("dailyscreen_plugin.storage.SCHEMA_VERSION", 36):
            old = self._open()
        with old.transaction() as db:
            data = {"unchanged": [{"action": "star", "starred": True, "reason": "legacy"}]}
            db.execute("INSERT INTO business_plans VALUES('plan','session',?)", (json.dumps(data),))
        db = self._open().connection
        self.assertNotIn("legacy", db.execute("SELECT data FROM business_plans").fetchone()[0])
        self.assertEqual([r[2] for r in db.execute("PRAGMA index_info(observation_membership_events_security)")],
                         ["security_id", "acted_at", "id"])

    def test_upgrade_removes_only_star_reasons(self):
        from unittest.mock import patch
        with patch("dailyscreen_plugin.storage.SCHEMA_VERSION", 35):
            old = self._open()
        with old.transaction() as db:
            db.execute("INSERT INTO observation_memberships(security_id, group_id, created_at, starred, star_reason)"
                       " VALUES('000001.SZ','default','t',1,'old')")
            db.execute("INSERT INTO observation_star_events(group_id,security_id,starred,reason,before_reason,acted_at)"
                       " VALUES('default','000001.SZ',1,'old','older','t')")
            db.execute("INSERT INTO notes VALUES('n','000001.SZ','old','t','t',1)")
            data = {"before": {"members": [{"starred": 1, "star_reason": "old"}]},
                    "item": {"action": "star", "starred": True, "reason": "old"},
                    "effect": {"removedReason": "older"}, "reason": "keep"}
            db.execute("INSERT INTO business_plans VALUES('plan','session',?)", (json.dumps(data),))
            db.execute("INSERT INTO receipts(request_id, command_name, actor_id, status, created_at, result_json)"
                       " VALUES('r','observation.star.set','a','committed','t',?)",
                       (json.dumps({"starred": True, "reason": "old", "before": data["item"]}),))
        db = self._open().connection
        self.assertEqual(tuple(db.execute("SELECT starred,star_reason,created_at FROM observation_memberships").fetchone()),
                         (1, None, "t"))
        self.assertEqual(tuple(db.execute("SELECT starred,reason,before_reason FROM observation_star_events").fetchone()),
                         (1, None, None))
        self.assertEqual(db.execute("SELECT body FROM notes").fetchone()[0], "old")
        plan = db.execute("SELECT data FROM business_plans").fetchone()[0]
        self.assertNotIn("old", plan)
        self.assertEqual(json.loads(plan)["reason"], "keep")
        self.assertNotIn("old", db.execute("SELECT result_json FROM receipts").fetchone()[0])

    def test_retire_collaboration_once_preserves_business_and_second_host(self):
        from unittest.mock import patch
        with patch("dailyscreen_plugin.storage.SCHEMA_VERSION", 32):
            old = self._open()
        with old.transaction() as db:
            db.execute("INSERT INTO collab_sessions(session_id, linked_at, hold_state) VALUES('old','t','held')")
            db.execute("INSERT INTO collab_deliveries VALUES('d','d','old','{}','{}','l','t','text','t','new',NULL,NULL)")
            db.execute("INSERT INTO collab_inputs VALUES('i','old','m','d',NULL,'{}',NULL,'{}','t')")
            for rid, cmd in (("written", "note.create"), ("legacy", "collaboration.deliver")):
                db.execute("INSERT INTO receipts(request_id,command_name,actor_id,status,created_at,result_json)"
                           " VALUES (?,?,'agent','committed','t','{}')", (rid, cmd))
            for rid in ("written", "missing"):
                db.execute("INSERT INTO collab_writes(request_id,session_id,input_id,object_kind,object_id,"
                           "objects_json,state,started_at) VALUES(?,'old','i','note','n','[]','inflight','t')", (rid,))
            db.execute("INSERT INTO notes VALUES('n','000001.SZ','原笔记','t','t',1)")
        web = self._open()
        with web.transaction() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM collab_writes").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT count(*) FROM collab_sessions").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT request_id FROM receipts").fetchone()[0], "written")
            self.assertIsNone(db.execute("SELECT 1 FROM receipts WHERE request_id IN ('legacy','missing')").fetchone())
            self.assertIsNone(db.execute("SELECT 1 FROM sqlite_master WHERE name IN "
                                         "('collab_inputs','collab_deliveries')").fetchone())
            db.execute("INSERT INTO collab_sessions(session_id,linked_at,hold_state) VALUES('new','t','held')")
        for host in (self._open(), self._open()):
            self.assertEqual(host.connection.execute("SELECT body FROM notes").fetchone()[0], "原笔记")
            self.assertEqual(host.connection.execute("SELECT hold_state FROM collab_sessions "
                                                      "WHERE session_id='new'").fetchone()[0], "held")

    def test_migrate_is_idempotent_and_wal_persists(self) -> None:
        storage = self._open()
        self.assertEqual(storage.migrate(), SCHEMA_VERSION)
        self.assertEqual(storage.schema_version, SCHEMA_VERSION)

        probe = sqlite3.connect(self.db_path)
        self.addCleanup(probe.close)
        journal_mode = probe.execute("PRAGMA journal_mode").fetchone()[0]
        self.assertEqual(str(journal_mode).lower(), "wal")

    def test_v15_adoption_rows_migrate_to_per_session_uniqueness(self) -> None:
        storage = self._open()
        with storage.transaction() as conn:
            conn.execute("DROP TABLE research_knowledge_adoptions")
            conn.execute(
                """
                CREATE TABLE research_knowledge_adoptions (
                  adoption_id    TEXT PRIMARY KEY,
                  kind           TEXT NOT NULL,
                  name           TEXT NOT NULL,
                  version        INTEGER NOT NULL,
                  content_digest TEXT NOT NULL,
                  session_id     TEXT NOT NULL,
                  input_id       TEXT NOT NULL,
                  actor_id       TEXT NOT NULL,
                  tool_call_id   TEXT,
                  scope_json     TEXT NOT NULL,
                  sources_json   TEXT NOT NULL,
                  cases_json     TEXT NOT NULL,
                  identity       TEXT NOT NULL,
                  request_id     TEXT NOT NULL UNIQUE,
                  adopted_at     TEXT NOT NULL,
                  UNIQUE (input_id, kind, name, version)
                )
                """
            )
            conn.execute(
                "INSERT INTO research_knowledge_adoptions"
                " (adoption_id, kind, name, version, content_digest, session_id, input_id,"
                "  actor_id, tool_call_id, scope_json, sources_json, cases_json, identity,"
                "  request_id, adopted_at)"
                " VALUES ('adoption-old', 'method', 'range-breadth', 1, 'digest-old',"
                " 'session-parent', 'input-1', 'actor-parent', NULL, '{}', '[]', '[]',"
                " 'ai_judgment', 'request-old', '2026-11-22T00:00:00.000Z')"
            )
            # 建库时已经到最新版本：清掉 v17 的引用表，退回 v15 重放 16、17。
            conn.execute("DROP TABLE collab_reference_bindings")
            conn.execute("DROP TABLE collab_references")
            conn.execute("UPDATE schema_meta SET version = 15")
        storage.close()

        migrated = Storage(self.db_path)
        self.addCleanup(migrated.close)
        self.assertEqual(migrated.migrate(), SCHEMA_VERSION)
        with migrated.transaction(read_only=True) as conn:
            row = conn.execute(
                "SELECT session_id, input_id FROM research_knowledge_adoptions"
                " WHERE adoption_id = 'adoption-old'"
            ).fetchone()
        self.assertEqual((row["session_id"], row["input_id"]), ("session-parent", "input-1"))

        # 新唯一键允许子会话用同一个父输入再采用一次；完全重复仍被拒绝。
        with migrated.transaction() as conn:
            conn.execute(
                "INSERT INTO research_knowledge_adoptions"
                " (adoption_id, kind, name, version, content_digest, session_id, input_id,"
                "  actor_id, tool_call_id, scope_json, sources_json, cases_json, identity,"
                "  request_id, adopted_at)"
                " VALUES ('adoption-child', 'method', 'range-breadth', 1, 'digest-old',"
                " 'session-child', 'input-1', 'actor-child', NULL, '{}', '[]', '[]',"
                " 'ai_judgment', 'request-child', '2026-11-22T00:00:01.000Z')"
            )
        with self.assertRaises(sqlite3.IntegrityError):
            with migrated.transaction() as conn:
                conn.execute(
                    "INSERT INTO research_knowledge_adoptions"
                    " (adoption_id, kind, name, version, content_digest, session_id, input_id,"
                    "  actor_id, tool_call_id, scope_json, sources_json, cases_json, identity,"
                    "  request_id, adopted_at)"
                    " VALUES ('adoption-dup', 'method', 'range-breadth', 1, 'digest-old',"
                    " 'session-parent', 'input-1', 'actor-parent', NULL, '{}', '[]', '[]',"
                    " 'ai_judgment', 'request-dup', '2026-11-22T00:00:02.000Z')"
                )

    def test_record_receipt_reports_first_insert_only(self) -> None:
        storage = self._open()
        row, created = storage.record_receipt(
            request_id="req-1",
            command_name="smoke.echo",
            actor_id="tester",
            status="committed",
            created_at="2026-11-10T00:00:00.000Z",
            fingerprint="fp-1",
            result={"echo": "hi"},
        )
        self.assertTrue(created)
        self.assertEqual(row["requestId"], "req-1")
        self.assertEqual(row["result"], {"echo": "hi"})
        self.assertEqual(row["fingerprint"], "fp-1")

        again, created_again = storage.record_receipt(
            request_id="req-1",
            command_name="smoke.echo",
            actor_id="tester",
            status="committed",
            created_at="2026-11-10T00:00:01.000Z",
            fingerprint="fp-1",
            result={"echo": "changed"},
        )
        self.assertFalse(created_again)
        # 回执是既成事实：重复请求不能改写首次结果
        self.assertEqual(again["createdAt"], "2026-11-10T00:00:00.000Z")
        self.assertEqual(again["result"], {"echo": "hi"})
        self.assertEqual(storage.count_receipts(), 1)

    def test_commit_failure_rolls_back_and_leaves_storage_usable(self) -> None:
        storage = self._open()
        with storage.transaction() as connection:
            connection.execute("CREATE TABLE parent (id INTEGER PRIMARY KEY)")
            connection.execute(
                "CREATE TABLE child (parent_id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)"
            )

        with self.assertRaises(sqlite3.IntegrityError), storage.transaction() as connection:
            connection.execute("INSERT INTO child VALUES (1)")

        self.assertFalse(connection.in_transaction)
        with storage.transaction() as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM child").fetchone()[0], 0)
            connection.execute("INSERT INTO parent VALUES (1)")
            connection.execute("INSERT INTO child VALUES (1)")

    def test_receipts_survive_reopen(self) -> None:
        first = self._open()
        first.record_receipt(
            request_id="req-2",
            command_name="smoke.echo",
            actor_id="tester",
            status="committed",
            created_at="2026-11-10T00:00:00.000Z",
            fingerprint="fp-2",
            result={"echo": "persisted"},
        )
        first.close()

        second = Storage(self.db_path)
        self.addCleanup(second.close)
        self.assertEqual(second.migrate(), SCHEMA_VERSION)
        self.assertEqual(second.count_receipts(), 1)
        self.assertIsNone(second.get_receipt("missing"))
        stored = second.get_receipt("req-2")
        assert stored is not None
        self.assertEqual(stored["result"], {"echo": "persisted"})

    def test_v1_database_migrates_and_keeps_receipts(self) -> None:
        connection = sqlite3.connect(self.db_path)
        connection.execute("CREATE TABLE schema_meta (version INTEGER NOT NULL)")
        connection.execute("INSERT INTO schema_meta (version) VALUES (1)")
        connection.execute(
            "CREATE TABLE receipts ("
            " request_id TEXT PRIMARY KEY, command_name TEXT NOT NULL, actor_id TEXT NOT NULL,"
            " status TEXT NOT NULL, created_at TEXT NOT NULL, result_json TEXT NOT NULL)"
        )
        connection.execute(
            "INSERT INTO receipts VALUES (?, ?, ?, ?, ?, ?)",
            ("req-old", "smoke.echo", "tester", "committed", "2026-11-01T00:00:00.000Z", '{"echo":"old"}'),
        )
        connection.commit()
        connection.close()

        storage = Storage(self.db_path)
        self.addCleanup(storage.close)
        self.assertEqual(storage.migrate(), SCHEMA_VERSION)
        kept = storage.get_receipt("req-old")
        assert kept is not None
        self.assertEqual(kept["result"], {"echo": "old"})
        # 旧库没有指纹可言：留空表示"未知"，重放时放行而不是误判冲突
        self.assertEqual(kept["fingerprint"], "")

    def test_v3_database_is_upgraded_with_batch_evidence_columns(self) -> None:
        connection = sqlite3.connect(self.db_path)
        connection.execute("CREATE TABLE schema_meta (version INTEGER NOT NULL)")
        connection.execute("INSERT INTO schema_meta (version) VALUES (3)")
        connection.execute(
            "CREATE TABLE receipts ("
            " request_id TEXT PRIMARY KEY, command_name TEXT NOT NULL, actor_id TEXT NOT NULL,"
            " status TEXT NOT NULL, created_at TEXT NOT NULL, result_json TEXT NOT NULL,"
            " fingerprint TEXT NOT NULL DEFAULT '')"
        )
        connection.execute(
            "CREATE TABLE import_batches ("
            " batch_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, position INTEGER NOT NULL,"
            " source_kind TEXT NOT NULL, source_name TEXT NOT NULL, source_ref TEXT NOT NULL DEFAULT '',"
            " import_date TEXT NOT NULL, received_at TEXT NOT NULL, status TEXT NOT NULL,"
            " declared_total INTEGER, parsed_count INTEGER NOT NULL, unique_count INTEGER NOT NULL,"
            " recognized_count INTEGER NOT NULL, skipped_count INTEGER NOT NULL,"
            " new_count INTEGER NOT NULL, merged_count INTEGER NOT NULL, reopened_count INTEGER NOT NULL,"
            " error_code TEXT, error_message TEXT, completed_at TEXT, UNIQUE (request_id, position))"
        )
        connection.execute(
            "CREATE TABLE candidates ("
            " candidate_id TEXT PRIMARY KEY, security_id TEXT NOT NULL UNIQUE,"
            " state TEXT NOT NULL, queue_order INTEGER NOT NULL, first_seen_at TEXT NOT NULL,"
            " last_action_at TEXT, action_result TEXT)"
        )
        connection.commit()
        connection.close()

        storage = Storage(self.db_path)
        self.addCleanup(storage.close)
        self.assertEqual(storage.migrate(), SCHEMA_VERSION)
        columns = {row[1] for row in storage.connection.execute("PRAGMA table_info(import_batches)")}
        self.assertIn("content_digest", columns)
        self.assertIn("structure_json", columns)
        candidate_columns = {
            row[1] for row in storage.connection.execute("PRAGMA table_info(candidates)")
        }
        self.assertIn("viewed_at", candidate_columns)
        self.assertIn("revision", candidate_columns)
        tables = {
            row[0]
            for row in storage.connection.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
            )
        }
        self.assertIn("candidate_history", tables)
        self.assertIn("classification_view", tables)
        self.assertIn("observation_groups", tables)
        self.assertIn("observation_view", tables)
        self.assertIn("notes", tables)
        membership_columns = {
            row[1] for row in storage.connection.execute("PRAGMA table_info(observation_memberships)")
        }
        self.assertIn("created_at", membership_columns)
        default_group = storage.connection.execute(
            "SELECT name, is_default FROM observation_groups WHERE group_id = 'default'"
        ).fetchone()
        self.assertEqual((default_group["name"], default_group["is_default"]), ("默认观察组", 1))
        self.assertEqual(
            storage.connection.execute("SELECT COUNT(*) FROM observation_view").fetchone()[0], 1
        )

    def test_v31_database_copies_existing_positions_into_scope_rows(self) -> None:
        """schema 32：旧单行与按 Profile 的观察位置各复制成一条范围记录。"""
        connection = sqlite3.connect(self.db_path)
        connection.execute("CREATE TABLE schema_meta (version INTEGER NOT NULL)")
        connection.execute("INSERT INTO schema_meta (version) VALUES (31)")
        connection.execute(
            "CREATE TABLE observation_view ("
            " id INTEGER PRIMARY KEY, group_id TEXT, sort TEXT NOT NULL DEFAULT 'joined',"
            " current_security_id TEXT, navigation_revision INTEGER NOT NULL DEFAULT 0,"
            " updated_at TEXT NOT NULL DEFAULT '')"
        )
        connection.execute(
            "INSERT INTO observation_view VALUES (1, 'group-legacy', 'name', '000001.SZ', 4, '2026-12-01')"
        )
        connection.execute(
            "CREATE TABLE observation_views ("
            " viewer_key TEXT PRIMARY KEY, group_id TEXT, sort TEXT NOT NULL DEFAULT 'joined',"
            " current_security_id TEXT, navigation_revision INTEGER NOT NULL DEFAULT 0,"
            " updated_at TEXT NOT NULL DEFAULT '')"
        )
        connection.execute(
            "INSERT INTO observation_views VALUES"
            " ('host-a', 'group-a', 'code_desc', '600000.SH', 7, '2026-12-02')"
        )
        connection.commit()
        connection.close()

        storage = Storage(self.db_path)
        self.addCleanup(storage.close)
        self.assertEqual(storage.migrate(), SCHEMA_VERSION)
        scopes = {
            (row["viewer_key"], row["scope_key"]): (row["sort"], row["current_security_id"])
            for row in storage.connection.execute(
                "SELECT viewer_key, scope_key, sort, current_security_id FROM observation_scope_views"
            )
        }
        self.assertEqual(scopes[("", "group-legacy")], ("name", "000001.SZ"))
        self.assertEqual(scopes[("host-a", "group-a")], ("code_desc", "600000.SH"))
        viewer = storage.connection.execute(
            "SELECT group_id, navigation_revision FROM observation_views WHERE viewer_key = ''"
        ).fetchone()
        self.assertEqual((viewer["group_id"], viewer["navigation_revision"]), ("group-legacy", 4))

    def test_v8_database_upgrades_observation_memberships_and_keeps_legacy_groups(self) -> None:
        connection = sqlite3.connect(self.db_path)
        connection.execute("CREATE TABLE schema_meta (version INTEGER NOT NULL)")
        connection.execute("INSERT INTO schema_meta (version) VALUES (8)")
        connection.execute(
            "CREATE TABLE observation_memberships (security_id TEXT NOT NULL, group_id TEXT NOT NULL,"
            " PRIMARY KEY (security_id, group_id))"
        )
        connection.execute("INSERT INTO observation_memberships VALUES ('000001.SZ', 'group-legacy')")
        connection.commit()
        connection.close()

        storage = Storage(self.db_path)
        self.addCleanup(storage.close)
        self.assertEqual(storage.migrate(), SCHEMA_VERSION)
        columns = {
            row[1] for row in storage.connection.execute("PRAGMA table_info(observation_memberships)")
        }
        self.assertIn("created_at", columns)
        groups = {
            row["group_id"]: row["name"]
            for row in storage.connection.execute("SELECT group_id, name FROM observation_groups")
        }
        self.assertEqual(groups.get("group-legacy"), "group-legacy")
        self.assertEqual(groups.get("default"), "默认观察组")
        legacy = storage.connection.execute(
            "SELECT security_id, group_id, created_at FROM observation_memberships"
        ).fetchone()
        self.assertEqual((legacy["security_id"], legacy["group_id"], legacy["created_at"]),
                         ("000001.SZ", "group-legacy", ""))
        tables = {
            row["name"]
            for row in storage.connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            )
        }
        self.assertTrue(
            {
                "market_series",
                "market_raw_bars",
                "market_factors",
                "market_runs",
                "market_run_targets",
            }
            <= tables,
            "schema 11 必须为行情事实、更新记录与轮次覆盖范围建表",
        )

    def test_receipt_revision_is_count_and_max_rowid(self) -> None:
        storage = self._open()
        self.assertEqual(storage.receipt_revision(), "0:0")
        storage.record_receipt(
            request_id="rev-1",
            command_name="smoke.echo",
            actor_id="tester",
            status="committed",
            created_at="2026-11-10T00:00:00.000Z",
            fingerprint="fp-1",
            result={"echo": "one"},
        )
        self.assertEqual(storage.receipt_revision(), "1:1")
        storage.record_receipt(
            request_id="rev-2",
            command_name="smoke.echo",
            actor_id="tester",
            status="committed",
            created_at="2026-11-10T00:00:01.000Z",
            fingerprint="fp-2",
            result={"echo": "two"},
        )
        self.assertEqual(storage.receipt_revision(), "2:2")
        # 只读与重复读取不推进事实版本。
        self.assertEqual(storage.get_receipt("rev-2")["result"], {"echo": "two"})
        self.assertEqual(storage.receipt_revision(), "2:2")

    def test_v12_conflicts_gain_identity_and_multi_object_columns(self) -> None:
        connection = sqlite3.connect(self.db_path)
        connection.execute("CREATE TABLE schema_meta (version INTEGER NOT NULL)")
        connection.execute("INSERT INTO schema_meta (version) VALUES (12)")
        # v12 的实际库一定已有 v9 的观察组与关系表；统计迁移回填会读它们。
        connection.execute(
            "CREATE TABLE observation_groups ("
            " group_id TEXT PRIMARY KEY, name TEXT NOT NULL, is_default INTEGER NOT NULL DEFAULT 0,"
            " revision INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT '',"
            " updated_at TEXT NOT NULL DEFAULT '')"
        )
        connection.execute(
            "CREATE TABLE observation_memberships ("
            " security_id TEXT NOT NULL, group_id TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT '',"
            " PRIMARY KEY (security_id, group_id))"
        )
        connection.execute(
            "CREATE TABLE collab_conflicts ("
            " conflict_id TEXT PRIMARY KEY, object_kind TEXT NOT NULL, object_id TEXT NOT NULL,"
            " agent_session_id TEXT NOT NULL, agent_write_request_id TEXT NOT NULL,"
            " agent_input_id TEXT NOT NULL, agent_tool_call_id TEXT, human_request_id TEXT NOT NULL,"
            " human_actor_id TEXT NOT NULL, human_command TEXT NOT NULL,"
            " human_input_json TEXT NOT NULL, human_summary TEXT NOT NULL, state TEXT NOT NULL,"
            " created_at TEXT NOT NULL, decided_at TEXT, note TEXT)"
        )
        connection.execute(
            "INSERT INTO collab_conflicts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "conflict-old",
                "candidate",
                "000001.SZ",
                "session-old",
                "write-old",
                "input-old",
                "call-old",
                "human-old",
                "web-panel",
                "candidate.act",
                '{"action":"later","items":[]}',
                "人工归类：candidate 000001.SZ",
                "pending",
                "2026-11-18T00:00:00.000Z",
                None,
                None,
            ),
        )
        connection.commit()
        connection.close()

        storage = Storage(self.db_path)
        self.addCleanup(storage.close)
        self.assertEqual(storage.migrate(), SCHEMA_VERSION)
        columns = {
            row[1] for row in storage.connection.execute("PRAGMA table_info(collab_conflicts)")
        }
        self.assertIn("human_fingerprint", columns)
        self.assertIn("objects_json", columns)
        self.assertIn("agent_writes_json", columns)
        row = storage.connection.execute(
            "SELECT human_fingerprint, objects_json, agent_writes_json"
            " FROM collab_conflicts WHERE conflict_id = 'conflict-old'"
        ).fetchone()
        self.assertIsNone(row, "旧协作冲突随 v34 清退")

    def test_v18_duplicate_star_columns_are_tolerated_on_replay(self) -> None:
        storage = Storage(self.db_path)
        self.addCleanup(storage.close)
        self.assertEqual(storage.migrate(), SCHEMA_VERSION)
        with storage.transaction() as conn:
            conn.execute("UPDATE schema_meta SET version = 17")
        # v18 的两个星标列、v19 的证据摘要与 v20 的核对签名已经存在：
        # 回退版本号重放只跳过这些 ALTER。
        self.assertEqual(storage.migrate(), SCHEMA_VERSION)

    def test_v20_adds_checked_signature_and_keeps_evaluations(self) -> None:
        storage = self._open()
        with storage.transaction() as conn:
            conn.execute("ALTER TABLE monitor_evaluations DROP COLUMN checked_signature")
            conn.execute(
                "INSERT INTO monitor_evaluations"
                " (evaluation_id, rule_key, rule_version, target_date, scope_digest,"
                "  input_digest, identity, status, created_at)"
                " VALUES ('monev-old', 'R1', 1, '2026-11-13', 'scope', 'input',"
                " 'identity-old', 'published', '2026-11-13T10:00:00.000Z')"
            )
            conn.execute("UPDATE schema_meta SET version = 19")
        self.assertEqual(storage.migrate(), SCHEMA_VERSION)
        columns = {
            row[1]
            for row in storage.connection.execute("PRAGMA table_info(monitor_evaluations)")
        }
        self.assertIn("checked_signature", columns)
        row = storage.connection.execute(
            "SELECT rule_key, checked_signature FROM monitor_evaluations"
            " WHERE evaluation_id = 'monev-old'"
        ).fetchone()
        self.assertEqual(row["rule_key"], "R1")
        self.assertIsNone(row["checked_signature"])

    def test_v19_adds_hit_view_evidence_digest_and_keeps_viewed_rows(self) -> None:
        storage = self._open()
        with storage.transaction() as conn:
            # 回到 v18 的真实表形：没有 evidence_digest，已有浏览记录必须保留。
            conn.execute("DROP TABLE monitor_hit_views")
            conn.execute(
                """
                CREATE TABLE monitor_hit_views (
                  target_date  TEXT NOT NULL,
                  subject_kind TEXT NOT NULL,
                  subject_id   TEXT NOT NULL,
                  actor_id     TEXT NOT NULL DEFAULT '',
                  viewed_at    TEXT NOT NULL,
                  PRIMARY KEY (target_date, subject_kind, subject_id)
                )
                """
            )
            conn.execute(
                "INSERT INTO monitor_hit_views"
                " (target_date, subject_kind, subject_id, actor_id, viewed_at)"
                " VALUES ('2026-11-13', 'security', '000001.SZ', 'web-panel',"
                " '2026-11-13T10:00:00.000Z')"
            )
            conn.execute("UPDATE schema_meta SET version = 18")
        self.assertEqual(storage.migrate(), SCHEMA_VERSION)
        columns = {
            row[1] for row in storage.connection.execute("PRAGMA table_info(monitor_hit_views)")
        }
        self.assertIn("evidence_digest", columns)
        row = storage.connection.execute(
            "SELECT viewed_at, evidence_digest FROM monitor_hit_views"
            " WHERE target_date = '2026-11-13'"
        ).fetchone()
        self.assertEqual(row["viewed_at"], "2026-11-13T10:00:00.000Z")
        self.assertIsNone(row["evidence_digest"])
        # 再迁移一次不做任何改动。
        self.assertEqual(storage.migrate(), SCHEMA_VERSION)

    def test_migration_does_not_swallow_other_duplicate_columns(self) -> None:
        storage = Storage(self.db_path)
        self.addCleanup(storage.close)
        self.assertEqual(storage.migrate(), SCHEMA_VERSION)
        with storage.transaction() as conn:
            conn.execute("UPDATE schema_meta SET version = 1")
        with self.assertRaises(sqlite3.OperationalError) as caught:
            storage.migrate()
        self.assertIn("duplicate column name", str(caught.exception))

    def test_v22_backfills_membership_events_once(self) -> None:
        storage = self._open()
        with storage.transaction() as conn:
            conn.execute(
                "INSERT INTO observation_groups (group_id, name, is_default, revision)"
                " VALUES ('group-old', '旧组', 0, 0)"
            )
            conn.execute(
                "INSERT INTO observation_memberships (security_id, group_id, created_at)"
                " VALUES ('000001.SZ', 'group-old', '2026-11-16T01:00:00.000Z')"
            )
            conn.execute("DELETE FROM observation_membership_events")
            conn.execute("UPDATE schema_meta SET version = 21")
        self.assertEqual(storage.migrate(), SCHEMA_VERSION)
        rows = storage.connection.execute(
            "SELECT group_id, group_name, security_id, event, reason, acted_at"
            " FROM observation_membership_events ORDER BY id"
        ).fetchall()
        self.assertEqual(
            [tuple(row) for row in rows],
            [("group-old", "旧组", "000001.SZ", "join", "legacy", "2026-11-16T01:00:00.000Z")],
        )
        # 回退版本号重放迁移时不重复插入已有的旧关系加入事件。
        with storage.transaction() as conn:
            conn.execute("UPDATE schema_meta SET version = 21")
        self.assertEqual(storage.migrate(), SCHEMA_VERSION)
        count = storage.connection.execute(
            "SELECT COUNT(*) AS total FROM observation_membership_events"
        ).fetchone()["total"]
        self.assertEqual(count, 1)

    def test_v23_repairs_v22_database_missing_event_coverage(self) -> None:
        storage = self._open()
        with storage.transaction() as conn:
            conn.execute(
                "INSERT INTO observation_groups (group_id, name, is_default, revision)"
                " VALUES ('group-repair', '修复组', 0, 0)"
            )
            conn.execute(
                "INSERT INTO observation_memberships (security_id, group_id, created_at)"
                " VALUES ('000001.SZ', 'group-repair', '2026-11-16T01:00:00.000Z')"
            )
            # 模拟早期 v22 构建：版本已到 22，但覆盖表还没加入。
            conn.execute("DROP TABLE observation_event_coverage")
            conn.execute("UPDATE schema_meta SET version = 22")
        self.assertEqual(storage.migrate(), SCHEMA_VERSION)
        row = storage.connection.execute(
            "SELECT legacy_gap_until FROM observation_event_coverage WHERE id = 1"
        ).fetchone()
        self.assertIsNotNone(row, "v23 补建覆盖表并记录遗留历史缺口")
        legacy = storage.connection.execute(
            "SELECT COUNT(*) AS total FROM observation_membership_events"
            " WHERE group_id = 'group-repair' AND event = 'join' AND reason = 'legacy'"
        ).fetchone()["total"]
        self.assertEqual(legacy, 1)
        # 再迁移一次不重复插入覆盖行或事件。
        self.assertEqual(storage.migrate(), SCHEMA_VERSION)
        legacy_again = storage.connection.execute(
            "SELECT COUNT(*) AS total FROM observation_membership_events"
            " WHERE group_id = 'group-repair' AND event = 'join' AND reason = 'legacy'"
        ).fetchone()["total"]
        self.assertEqual(legacy_again, 1)

    def test_v23_does_not_duplicate_existing_joins_or_mark_complete_history_unknown(self) -> None:
        storage = self._open()
        with storage.transaction() as conn:
            conn.execute(
                "INSERT INTO observation_groups (group_id, name, is_default, revision)"
                " VALUES ('group-complete', '完整组', 0, 0)"
            )
            conn.execute(
                "INSERT INTO observation_memberships (security_id, group_id, created_at)"
                " VALUES ('600000.SH', 'group-complete', '2026-11-16T01:00:00.000Z')"
            )
            conn.execute(
                "INSERT INTO observation_membership_events"
                " (group_id, group_name, security_id, event, reason, acted_at, actor_id, request_id)"
                " VALUES ('group-complete', '完整组', '600000.SH', 'join', 'observe',"
                " '2026-11-16T01:00:00.000Z', 'web', 'add-1')"
            )
            # 早期 v22 构建缺覆盖表；事件记录本身是完整的。
            conn.execute("DROP TABLE observation_event_coverage")
            conn.execute("UPDATE schema_meta SET version = 22")
        self.assertEqual(storage.migrate(), SCHEMA_VERSION)
        events = storage.connection.execute(
            "SELECT event, reason FROM observation_membership_events ORDER BY id"
        ).fetchall()
        self.assertEqual([tuple(row) for row in events], [("join", "observe")])
        coverage = storage.connection.execute(
            "SELECT COUNT(*) AS total FROM observation_event_coverage"
        ).fetchone()["total"]
        self.assertEqual(coverage, 0, "完整事件库不应被写成历史未知")

    def test_v24_cleans_up_v23_duplicate_events_and_false_gap(self) -> None:
        storage = self._open()
        with storage.transaction() as conn:
            conn.execute(
                "INSERT INTO observation_groups (group_id, name, is_default, revision)"
                " VALUES ('group-damaged', '受损组', 0, 0)"
            )
            conn.execute(
                "INSERT INTO observation_memberships (security_id, group_id, created_at)"
                " VALUES ('600000.SH', 'group-damaged', '2026-11-16T01:00:00.000Z')"
            )
            conn.execute(
                "INSERT INTO observation_membership_events"
                " (group_id, group_name, security_id, event, reason, acted_at, actor_id, request_id)"
                " VALUES ('group-damaged', '受损组', '600000.SH', 'join', 'observe',"
                " '2026-11-16T01:00:00.000Z', 'web', 'add-1')"
            )
            # v23 的两种落库损坏：重复 legacy 加入 + 误写的升级缺口。
            conn.execute(
                "INSERT INTO observation_membership_events"
                " (group_id, group_name, security_id, event, reason, acted_at, actor_id, request_id)"
                " VALUES ('group-damaged', '受损组', '600000.SH', 'join', 'legacy',"
                " '2026-11-16T01:00:00.000Z', '', '')"
            )
            conn.execute(
                "INSERT INTO observation_event_coverage (id, legacy_gap_until)"
                " VALUES (1, '2026-11-27T00:00:00.000Z')"
            )
            conn.execute("UPDATE schema_meta SET version = 23")
        self.assertEqual(storage.migrate(), SCHEMA_VERSION)
        events = storage.connection.execute(
            "SELECT event, reason FROM observation_membership_events ORDER BY id"
        ).fetchall()
        self.assertEqual([tuple(row) for row in events], [("join", "observe")])
        coverage = storage.connection.execute(
            "SELECT COUNT(*) AS total FROM observation_event_coverage"
        ).fetchone()["total"]
        self.assertEqual(coverage, 0, "事件早于缺口时，缺口是迁移自己写的，应删除")

    def test_v22_upgrade_marks_gap_even_when_no_relations_remain(self) -> None:
        # 旧库把关系全部删光后升级：当前没有关系不能证明历史为零。
        storage = self._open()
        with storage.transaction() as conn:
            conn.execute("DELETE FROM observation_memberships")
            conn.execute("DELETE FROM observation_event_coverage")
            conn.execute("DELETE FROM observation_membership_events")
            conn.execute("UPDATE schema_meta SET version = 21")
        self.assertEqual(storage.migrate(), SCHEMA_VERSION)
        row = storage.connection.execute(
            "SELECT legacy_gap_until FROM observation_event_coverage WHERE id = 1"
        ).fetchone()
        self.assertIsNotNone(row, "既有库升级必须标记无法回填的历史缺口")

    def test_future_schema_is_refused(self) -> None:
        connection = sqlite3.connect(self.db_path)
        connection.execute("CREATE TABLE schema_meta (version INTEGER NOT NULL)")
        connection.execute("INSERT INTO schema_meta (version) VALUES (?)", (SCHEMA_VERSION + 1,))
        connection.commit()
        connection.close()

        storage = Storage(self.db_path)
        self.addCleanup(storage.close)
        with self.assertRaises(StorageError) as caught:
            storage.migrate()
        self.assertIn("升级插件", str(caught.exception))


if __name__ == "__main__":
    unittest.main()

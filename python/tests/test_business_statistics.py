"""业务统计（工单 04）在真实 Core 入口上的行为测试。

样本全部经正式入口生成：同一请求两个来源、同日重复行与未识别代码、跨日再次导入、
周末归类、两组之间移动并删除组。期望值手写，按日、周、月与期末状态逐项核对；
明细查询的数量必须能对回汇总数字。

另用一段「先有业务、后才有可核对覆盖」的样本验证历史缺口返回未知而不是 0。
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dailyscreen_plugin.core import CoreError  # noqa: E402
from dailyscreen_plugin.storage import SCHEMA_VERSION  # noqa: E402
from dailyscreen_plugin.timekit import beijing_now  # noqa: E402
from test_observation_service import ObservationTestBase, stage  # noqa: E402


class BusinessStatisticsTest(ObservationTestBase):
    """一段从周一到周六的连续业务样本。"""

    def import_sources(self, request_id: str, sources: list[list[str]]) -> dict:
        declarations = []
        for index, codes in enumerate(sources):
            content = "代码\n" + "".join(f"{code}\n" for code in codes)
            declarations.append(
                {
                    "kind": "csv",
                    "name": f"{request_id}-{index}.csv",
                    "stagingId": stage(self.core, content),
                }
            )
        return self.core.execute(
            request_id,
            "web-panel",
            {"name": "import.submit", "input": {"sources": declarations}},
        )

    def stats(self, start: str, end: str, granularity: str = "day", **extra) -> dict:
        payload = {"start": start, "end": end, "granularity": granularity, **extra}
        return self.core.read("stats.business", payload)

    def items(self, read_kind: str, start: str, end: str, **extra) -> dict:
        return self.core.read(read_kind, {"start": start, "end": end, **extra})

    def build_dataset(self) -> tuple[str, str]:
        # 周一（11-16）：同一请求两个来源都有 000001；另一批含批次内重复与未识别代码。
        self.import_sources("d1-a", [["000001", "600000"], ["000001"]])
        self.import_sources("d1-b", [["600519", "600519", "999999"]])
        self.clock.advance(days=1)
        # 周二（11-17）：000001 与 600519 跨日再次导入。
        self.import_sources("d2", [["000001", "600519"]])
        self.act("dismiss", self.item("000001.SZ", 0))
        self.act("later", self.item("600000.SH", 0))
        self.clock.advance(days=3)
        # 周五（11-20）：建两个组，把 600519 加入 A、把已处理的 000001 加入 B。
        group_a = self.create_group("观察组A")
        group_b = self.create_group("观察组B")
        self.observe("600519.SH", [group_a["groupId"]], revision=0)
        self.save_membership("000001.SZ", [group_b["groupId"]])
        self.clock.advance(days=1)
        # 周六（11-21）：000001 从 B 移到 A；600519 同时加入 B 后删除 B（周末操作）。
        self.save_membership("000001.SZ", [group_a["groupId"]])
        self.save_membership("600519.SH", [group_a["groupId"], group_b["groupId"]])
        groups = {group["groupId"]: group for group in self.groups()}
        self.delete_group(group_b["groupId"], groups[group_b["groupId"]]["revision"])
        self.act("dismiss", self.item("600000.SH", 1))
        return group_a["groupId"], group_b["groupId"]

    def series_of(self, view: dict) -> dict[str, dict]:
        return {entry["periodKey"]: entry for entry in view["series"]}

    def test_three_sources_one_day_and_one_security_across_week_boundary(self):
        self.import_sources("mon", [["000001","000001"],["000001"],["000001"]])
        self.clock.advance(days=7)
        self.import_sources("next", [["000001"]])
        view=self.stats("2026-11-16","2026-11-23","week")
        first,second=view["import"]["series"]
        self.assertEqual((first["batches"],first["selections"],first["securities"],first["duplicateRows"]),(3,1,1,1))
        self.assertEqual(second["securities"],1)
        self.assertEqual(view["import"]["totals"]["securities"],1)

    def test_security_history_pages_keep_original_times_and_group_moves(self):
        self.build_dataset()
        def read(end,**args):
            return self.core.read("stats.security.history", dict(securityId="000001.SZ",end=end,**args))
        monday=read("2026-11-16")
        self.assertEqual([x["kind"] for x in monday["items"]],["import","import"])
        friday=read("2026-11-20")
        self.assertNotIn("2026-11-21",{x["day"] for x in friday["items"]})
        self.assertTrue(any(x.get("after")=="dismissed" for x in friday["items"]))
        saturday=read("2026-11-21")
        moves=[x for x in saturday["items"] if x["day"]=="2026-11-21" and x["kind"]=="observation"]
        self.assertEqual({(r["event"],r["name"]) for r in moves},{("leave","观察组B"),("join","观察组A")})
        pages=[read("2026-11-21",offset=i,limit=2) for i in range(0,saturday["total"],2)]
        self.assertEqual([r for page in pages for r in page["items"]],saturday["items"])
        self.assertTrue(all(p["total"]==saturday["total"] for p in pages))
        self.assertEqual(read("2026-11-15")["items"],[])

    def test_daily_import_counts_include_sources_duplicates_and_repeats(self) -> None:
        self.build_dataset()
        view = self.stats("2026-11-16", "2026-11-22")
        imports = view["import"]
        totals = imports["totals"]
        self.assertEqual(
            totals,
            {
                "batches": 4,
                "securities": 3,
                "selections": 5,
                "firstSelections": 3,
                "repeatSelections": 2,
                "multiSelections": 2,
                "sameDayMultiSource": 1,
                "sources": 6,
                "duplicateRows": 1,
            },
        )
        series = self.series_of(imports)
        monday = series["2026-11-16"]
        self.assertEqual(
            (monday["batches"], monday["securities"], monday["selections"]),
            (3, 3, 3),
        )
        self.assertEqual(monday["firstSelections"], 3)
        self.assertEqual(monday["repeatSelections"], 0)
        self.assertEqual(monday["sources"], 4)
        self.assertEqual(monday["sameDayMultiSource"], 1)
        self.assertEqual(monday["duplicateRows"], 1)
        tuesday = series["2026-11-17"]
        self.assertEqual((tuesday["batches"], tuesday["selections"]), (1, 2))
        self.assertEqual((tuesday["firstSelections"], tuesday["repeatSelections"]), (0, 2))
        # 其余自然日没有导入：真实零值。
        for day in ("2026-11-18", "2026-11-19", "2026-11-20", "2026-11-21", "2026-11-22"):
            self.assertEqual(series[day]["batches"], 0, day)
            self.assertEqual(series[day]["selections"], 0, day)
        self.assertEqual(
            imports["coverage"],
            {
                "start": "2026-11-16",
                "end": "2026-11-17",
                "complete": True,
                "note": "依据已保存的导入批次与按日去重导入；记录覆盖 2026-11-16 至 2026-11-17。",
            },
        )

    def test_classification_actions_states_and_weekend_dates(self) -> None:
        self.build_dataset()
        view = self.stats("2026-11-16", "2026-11-22")
        classification = view["classification"]
        totals = classification["totals"]
        self.assertEqual(totals["actions"], 4)
        self.assertEqual(totals["securities"], 3)
        self.assertEqual(totals["enqueued"], 3)
        self.assertEqual(
            totals["byAction"],
            {
                "later": 1,
                "dismissed": 2,
                "reclassified": 0,
                "observed": 1,
                "skipped": 0,
                "left_groups": 0,
                "reopened": 0,
                "cleared": 0,
                "other": 0,
            },
        )
        self.assertEqual(
            totals["states"],
            {
                "pending": 0,
                "later": 0,
                "dismissed": 2,
                "cleared": 0,
                "observed": 1,
                "skipped": 0,
                "other": 0,
            },
        )
        self.assertEqual(totals["stateTotal"], 3)
        series = self.series_of(classification)
        self.assertEqual(series["2026-11-16"]["states"]["pending"], 3)
        self.assertEqual(series["2026-11-16"]["stateTotal"], 3)
        self.assertEqual(series["2026-11-16"]["enqueued"], 3)
        tuesday = series["2026-11-17"]
        self.assertEqual(tuesday["actions"], 2)
        self.assertEqual(tuesday["securities"], 2)
        self.assertEqual(
            (tuesday["states"]["pending"], tuesday["states"]["later"], tuesday["states"]["dismissed"]),
            (1, 1, 1),
        )
        friday = series["2026-11-20"]
        self.assertEqual(friday["actions"], 1)
        self.assertEqual(friday["byAction"]["observed"], 1)
        self.assertEqual(friday["states"]["observed"], 1)
        self.assertEqual(friday["states"]["pending"], 0)
        saturday = series["2026-11-21"]
        # 周末的归类动作按实际发生日计入周六。
        self.assertEqual(saturday["actions"], 1)
        self.assertEqual(saturday["byAction"]["dismissed"], 1)
        self.assertEqual((saturday["states"]["dismissed"], saturday["states"]["observed"]), (2, 1))
        self.assertEqual(saturday["enqueued"], 0)
        self.assertEqual(classification["coverage"]["start"], "2026-11-16")
        self.assertTrue(classification["coverage"]["complete"])

    def test_observation_membership_moves_group_deletion_and_dedup(self) -> None:
        group_a, group_b = self.build_dataset()
        view = self.stats("2026-11-16", "2026-11-22")
        observation = view["observation"]
        totals = observation["totals"]
        self.assertEqual((totals["joins"], totals["leaves"], totals["net"]), (4, 2, 2))
        self.assertEqual(
            (totals["startSecurities"], totals["endSecurities"], totals["netSecurities"]),
            (0, 2, 2),
        )
        self.assertEqual(totals["movedSecurities"], 1)
        by_group = {row["groupId"]: row for row in totals["groups"]}
        self.assertEqual(
            (by_group[group_a]["joins"], by_group[group_a]["leaves"], by_group[group_a]["endMembers"]),
            (2, 0, 2),
        )
        self.assertEqual(
            (by_group[group_b]["joins"], by_group[group_b]["leaves"], by_group[group_b]["endMembers"]),
            (2, 2, 0),
        )
        self.assertTrue(by_group[group_b]["deleted"])
        self.assertEqual(by_group[group_b]["name"], "观察组B")
        series = self.series_of(observation)
        friday = series["2026-11-20"]
        self.assertEqual((friday["joins"], friday["leaves"], friday["endSecurities"]), (2, 0, 2))
        self.assertEqual(friday["movedSecurities"], 0)
        saturday = series["2026-11-21"]
        self.assertEqual((saturday["joins"], saturday["leaves"], saturday["net"]), (2, 2, 0))
        self.assertEqual((saturday["startSecurities"], saturday["endSecurities"]), (2, 2))
        self.assertEqual(saturday["movedSecurities"], 1)
        # 完整事件库在首次加入前有可核对的零值。
        self.assertEqual(observation["coverage"]["start"], "2026-11-20")
        self.assertTrue(observation["coverage"]["complete"])
        for day in ("2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19"):
            self.assertEqual(series[day]["endMembers"], 0, day)
            self.assertEqual(series[day]["endSecurities"], 0, day)
            self.assertEqual(series[day]["joins"], 0)
        # 只看一个组：加入/移出与期末成员按组计算，全体去重字段等于该组人数。
        filtered = self.stats("2026-11-16", "2026-11-22", groupId=group_a)
        filtered_totals = filtered["observation"]["totals"]
        self.assertEqual(
            (filtered_totals["joins"], filtered_totals["leaves"], filtered_totals["endMembers"]),
            (2, 0, 2),
        )
        self.assertEqual(filtered_totals["movedSecurities"], 0)
        self.assertEqual(filtered_totals["endSecurities"], 2)
        self.assertEqual([row["name"] for row in filtered_totals["groups"]], ["观察组A"])

    def test_week_and_month_buckets_recompute_dedup_and_partial_ranges(self) -> None:
        self.build_dataset()
        weekly = self.stats("2026-11-16", "2026-11-22", granularity="week")
        self.assertEqual(len(weekly["periods"]), 1)
        period = weekly["periods"][0]
        self.assertEqual(
            (period["start"], period["end"], period["partial"]), ("2026-11-16", "2026-11-22", False)
        )
        week_import = weekly["import"]["series"][0]
        # 周去重只计一只证券多次导入：证券 3 只，按日去重导入 5 次。
        self.assertEqual(week_import["securities"], 3)
        self.assertEqual(week_import["selections"], 5)
        week_observation = weekly["observation"]["series"][0]
        self.assertEqual(
            (
                week_observation["joins"],
                week_observation["leaves"],
                week_observation["endSecurities"],
                week_observation["movedSecurities"],
            ),
            (4, 2, 2, 1),
        )

        partial_week = self.stats("2026-11-18", "2026-12-02", granularity="week")
        self.assertEqual(
            [
                (entry["start"], entry["end"], entry["partial"])
                for entry in partial_week["periods"]
            ],
            [
                ("2026-11-18", "2026-11-22", True),
                ("2026-11-23", "2026-11-29", False),
                ("2026-11-30", "2026-12-02", True),
            ],
        )
        self.assertEqual(partial_week["periods"][0]["label"], "11-18~11-22")

        monthly = self.stats("2026-11-18", "2026-12-02", granularity="month")
        self.assertEqual(
            [
                (entry["key"], entry["start"], entry["end"], entry["partial"], entry["label"])
                for entry in monthly["periods"]
            ],
            [
                ("2026-11-01", "2026-11-18", "2026-11-30", True, "2026-11（11-18~11-30）"),
                ("2026-12-01", "2026-12-01", "2026-12-02", True, "2026-12（12-01~12-02）"),
            ],
        )

    def test_import_items_match_summary_numbers(self) -> None:
        self.build_dataset()
        start, end = "2026-11-16", "2026-11-22"
        view = self.stats(start, end)
        totals = view["import"]["totals"]

        batches = self.items("stats.import.items", start, end, metric="batches")
        self.assertEqual(batches["total"], totals["batches"])
        self.assertEqual(sum(item["duplicateRows"] for item in batches["items"]), totals["duplicateRows"])
        duplicate_batch = [item for item in batches["items"] if item["duplicateRows"] == 1]
        self.assertEqual(len(duplicate_batch), 1)
        self.assertEqual(duplicate_batch[0]["uniqueCount"], 2)

        selections = self.items("stats.import.items", start, end, metric="selections")
        self.assertEqual(selections["total"], totals["selections"])
        same_day = [
            item
            for item in selections["items"]
            if item["securityId"] == "000001.SZ" and item["importDate"] == "2026-11-16"
        ]
        self.assertEqual(len(same_day), 1)
        self.assertEqual(same_day[0]["sourceCount"], 2)
        self.assertEqual(
            sorted(source["sourceName"] for source in same_day[0]["sources"]),
            ["d1-a-0.csv", "d1-a-1.csv"],
        )

        first = self.items("stats.import.items", start, end, metric="first-selections")
        self.assertEqual(first["total"], totals["firstSelections"])
        self.assertEqual({item["importDate"] for item in first["items"]}, {"2026-11-16"})
        repeat = self.items("stats.import.items", start, end, metric="repeat-selections")
        self.assertEqual(repeat["total"], totals["repeatSelections"])
        self.assertEqual({item["importDate"] for item in repeat["items"]}, {"2026-11-17"})
        self.assertTrue(all(item["firstSelectedOn"] == "2026-11-16" for item in repeat["items"]))

        multi = self.items("stats.import.items", start, end, metric="multi-selections")
        self.assertEqual(multi["total"], totals["multiSelections"])
        self.assertEqual(
            {item["securityId"]: item["dates"] for item in multi["items"]},
            {
                "000001.SZ": ["2026-11-16", "2026-11-17"],
                "600519.SH": ["2026-11-16", "2026-11-17"],
            },
        )

        sources = self.items("stats.import.items", start, end, metric="sources")
        self.assertEqual(sources["total"], totals["sources"])
        self.assertTrue(all(item["kind"] == "source" for item in sources["items"]))

        duplicates = self.items("stats.import.items", start, end, metric="duplicates")
        self.assertEqual(duplicates["total"], totals["duplicateRows"])
        duplicate = duplicates["items"][0]
        self.assertEqual(duplicate["code"], "600519")
        self.assertEqual(duplicate["reason"], "批次内重复")
        self.assertEqual(duplicate["sourceName"], "d1-b-0.csv")

        # 去重证券与同日多来源各有点开入口，明细总数与汇总数字同口径。
        securities = self.items("stats.import.items", start, end, metric="securities")
        self.assertEqual(securities["total"], totals["securities"])
        self.assertEqual(
            {item["securityId"] for item in securities["items"]},
            {"000001.SZ", "600000.SH", "600519.SH"},
        )
        multi_source = self.items("stats.import.items", start, end, metric="multi-source")
        self.assertEqual(multi_source["total"], totals["sameDayMultiSource"])
        self.assertEqual(
            [(item["securityId"], item["importDate"]) for item in multi_source["items"]],
            [("000001.SZ", "2026-11-16")],
        )

    def test_classification_items_match_summary_numbers(self) -> None:
        self.build_dataset()
        start, end = "2026-11-16", "2026-11-22"
        view = self.stats(start, end)
        totals = view["classification"]["totals"]
        actions = self.items("stats.classification.items", start, end, kind="actions")
        self.assertEqual(actions["total"], totals["actions"])
        dismissed = self.items(
            "stats.classification.items", start, end, kind="actions", action="dismissed"
        )
        self.assertEqual(dismissed["total"], totals["byAction"]["dismissed"])
        self.assertEqual({item["securityId"] for item in dismissed["items"]}, {"000001.SZ", "600000.SH"})
        saturday = [item for item in dismissed["items"] if item["actedAt"].startswith("2026-11-21")]
        self.assertEqual(len(saturday), 1)
        self.assertEqual(saturday[0]["securityId"], "600000.SH")

        pending = self.items(
            "stats.classification.items",
            start,
            end,
            kind="states",
            state="pending",
            stateAt="2026-11-17",
        )
        self.assertEqual(pending["total"], 1)
        self.assertEqual(pending["items"][0]["securityId"], "600519.SH")
        self.assertEqual(pending["items"][0]["since"], "2026-11-16")

        observed = self.items(
            "stats.classification.items",
            start,
            end,
            kind="states",
            state="observed",
            stateAt="2026-11-21",
        )
        self.assertEqual(observed["total"], 1)
        self.assertEqual(observed["items"][0]["securityId"], "600519.SH")
        self.assertEqual(observed["items"][0]["since"], "2026-11-20")

        # 「涉及证券」与「首次入队」也各自有同口径的明细。
        securities = self.items("stats.classification.items", start, end, kind="securities")
        self.assertEqual(securities["total"], totals["securities"])
        self.assertEqual(
            {item["securityId"] for item in securities["items"]},
            {"000001.SZ", "600000.SH", "600519.SH"},
        )
        enqueued = self.items("stats.classification.items", start, end, kind="enqueued")
        self.assertEqual(enqueued["total"], totals["enqueued"])
        self.assertEqual(
            {item["firstSeen"] for item in enqueued["items"]},
            {"2026-11-16"},
        )

    def test_observation_items_match_summary_numbers(self) -> None:
        group_a, group_b = self.build_dataset()
        start, end = "2026-11-16", "2026-11-22"
        view = self.stats(start, end)
        observation = view["observation"]
        joins = self.items("stats.observation.items", start, end, kind="joins")
        self.assertEqual(joins["total"], len(joins["items"]))
        self.assertEqual(
            {item["securityId"] for item in joins["items"]},
            {"000001.SZ", "600519.SH"},
        )
        leaves = self.items("stats.observation.items", start, end, kind="leaves")
        self.assertEqual(leaves["total"], 2)
        # 000001 由 B 移入 A、600519 随删除 B 移出；两条都指向已删除的 B。
        deleted_leave = [item for item in leaves["items"] if item["groupDeleted"]]
        self.assertEqual(len(deleted_leave), 2)
        self.assertEqual({item["securityId"] for item in deleted_leave}, {"000001.SZ", "600519.SH"})
        self.assertTrue(all(item["groupName"] == "观察组B" for item in deleted_leave))
        moved = self.items("stats.observation.items", start, end, kind="moved")
        self.assertEqual(moved["total"], observation["totals"]["movedSecurities"])
        self.assertEqual(len(moved["items"]), 1)
        item = moved["items"][0]
        self.assertEqual(item["securityId"], "000001.SZ")
        self.assertEqual([group["groupId"] for group in item["fromGroups"]], [group_b])
        self.assertEqual([group["groupId"] for group in item["toGroups"]], [group_a])
        self.assertEqual(item["changedAt"], "2026-11-21")

    def test_long_range_omits_per_bucket_group_rows_and_caps_groups(self) -> None:
        self.build_dataset()
        # 直接写组与事件，专门构造「组数 × 周期数」超过一帧预算的边界；正常入口的事件
        # 记录已由其它用例覆盖，这里只核对响应预算与截断标记。
        with self.core.storage.transaction() as conn:
            for index in range(55):
                group_id = f"group-bulk-{index:02d}"
                conn.execute(
                    "INSERT OR IGNORE INTO observation_groups (group_id, name, is_default, revision)"
                    " VALUES (?, ?, 0, 0)",
                    (group_id, f"批量组{index:02d}"),
                )
                conn.execute(
                    "INSERT INTO observation_membership_events"
                    " (group_id, group_name, security_id, event, reason, acted_at)"
                    " VALUES (?, ?, '000001.SZ', 'join', 'membership.save',"
                    " '2026-11-20T01:00:00.000Z')",
                    (group_id, f"批量组{index:02d}"),
                )
        view = self.stats("2026-01-01", "2026-12-31")
        observation = view["observation"]
        self.assertTrue(observation["groupsTruncated"])
        self.assertTrue(observation["groupsSeriesOmitted"])
        self.assertLessEqual(len(observation["totals"]["groups"]), 50)
        for entry in observation["series"]:
            self.assertEqual(entry["groups"], [])
        # 汇总仍能读回每个周期期末的去重数量，图表走势不受逐组行省略影响。
        self.assertEqual(observation["series"][-1]["endSecurities"], 2)

    def test_legacy_upgrade_marks_history_before_the_gap_unknown(self) -> None:
        self.build_dataset()
        # 模拟 v21 → v22 升级：清掉事件与覆盖记录，把版本退回去，再用同一数据目录打开。
        # 升级前删掉的关系无法回填，统计必须把升级时刻之前的期末成员标为未知。
        with self.core.storage.transaction() as conn:
            conn.execute("DELETE FROM observation_membership_events")
            conn.execute("DELETE FROM observation_event_coverage")
            conn.execute("UPDATE schema_meta SET version = 21")
        self.core.close()
        self.core = self._open()
        view = self.stats("2026-11-16", "2026-11-21")
        observation = view["observation"]
        self.assertFalse(observation["coverage"]["complete"])
        self.assertEqual(observation["coverage"]["start"], beijing_now().date().isoformat())
        for entry in observation["series"]:
            self.assertIsNone(entry["endMembers"], entry["periodKey"])
            self.assertIsNone(entry["endSecurities"], entry["periodKey"])
            # 缺口内的加入/移出同样可能缺项：不能把回填到的部分事件当成确定值。
            self.assertIsNone(entry["joins"], entry["periodKey"])
            self.assertIsNone(entry["leaves"], entry["periodKey"])
            self.assertIsNone(entry["net"], entry["periodKey"])
            self.assertIsNone(entry["movedSecurities"], entry["periodKey"])
        self.assertIsNone(observation["totals"]["endMembers"])
        self.assertIsNone(observation["totals"]["joins"])
        self.assertIsNone(observation["totals"]["leaves"])
        self.assertIsNone(observation["totals"]["net"])
        self.assertIsNone(observation["totals"]["movedSecurities"])
        self.assertIsNone(observation["totals"]["startSecurities"])
        self.assertIsNone(observation["totals"]["netSecurities"])

    def test_v22_database_missing_coverage_table_is_repaired_on_open(self) -> None:
        # 复现当前 Profile 的升级路径：schema 已是 22，但覆盖表是后来才加入的。
        # 事件记录已经完整时，补建覆盖表不能把原本可核对的历史标成未知。
        self.build_dataset()
        with self.core.storage.transaction() as conn:
            conn.execute("DROP TABLE observation_event_coverage")
            conn.execute("UPDATE schema_meta SET version = 22")
        self.core.close()
        self.core = self._open()
        self.assertEqual(self.core.schema_version, SCHEMA_VERSION)
        with self.core.storage.transaction(read_only=True) as conn:
            legacy = conn.execute(
                "SELECT COUNT(*) AS total FROM observation_membership_events"
                " WHERE reason = 'legacy'"
            ).fetchone()["total"]
            coverage = conn.execute(
                "SELECT COUNT(*) AS total FROM observation_event_coverage"
            ).fetchone()["total"]
        self.assertEqual((legacy, coverage), (0, 0))
        view = self.stats("2026-11-16", "2026-11-21")
        observation = view["observation"]
        self.assertEqual(observation["coverage"]["start"], "2026-11-20")
        self.assertTrue(observation["coverage"]["complete"])
        self.assertEqual(observation["totals"]["joins"], 4)
        self.assertEqual(observation["totals"]["leaves"], 2)
        self.assertEqual(observation["totals"]["startSecurities"], 0)

    def test_complete_v22_upgrade_keeps_history_without_duplicates(self) -> None:
        # 事件记录完整、覆盖表为空的 v22 库：升级不能补 legacy 加入，也不能写缺口。
        self.build_dataset()
        with self.core.storage.transaction() as conn:
            before = conn.execute(
                "SELECT COUNT(*) AS total FROM observation_membership_events"
            ).fetchone()["total"]
            conn.execute("UPDATE schema_meta SET version = 22")
        self.core.close()
        self.core = self._open()
        self.assertEqual(self.core.schema_version, SCHEMA_VERSION)
        with self.core.storage.transaction(read_only=True) as conn:
            after = conn.execute(
                "SELECT COUNT(*) AS total FROM observation_membership_events"
            ).fetchone()["total"]
            legacy = conn.execute(
                "SELECT COUNT(*) AS total FROM observation_membership_events"
                " WHERE reason = 'legacy'"
            ).fetchone()["total"]
            coverage = conn.execute(
                "SELECT COUNT(*) AS total FROM observation_event_coverage"
            ).fetchone()["total"]
        self.assertEqual((before, after, legacy, coverage), (6, 6, 0, 0))
        view = self.stats("2026-11-16", "2026-11-22")
        observation = view["observation"]
        self.assertEqual(
            (observation["totals"]["joins"], observation["totals"]["leaves"]), (4, 2)
        )
        # 更早自然日没有事件，但加入/移出是真实零；只有早于第一段关系的期末成员未知。
        self.assertEqual(
            self.series_of(observation)["2026-11-16"]["joins"], 0
        )
        self.assertEqual(self.series_of(observation)["2026-11-19"]["endSecurities"], 0)

    def test_v24_repairs_v23_duplicate_events_and_spurious_gap(self) -> None:
        # 复现 0.8.0-native.20 已经落库的损坏：v23 给正常加入再补 legacy，并误写缺口。
        self.build_dataset()
        with self.core.storage.transaction() as conn:
            conn.execute(
                "INSERT INTO observation_membership_events"
                " (group_id, group_name, security_id, event, reason, acted_at, actor_id, request_id)"
                " SELECT m.group_id, COALESCE(g.name, ''), m.security_id, 'join', 'legacy', m.created_at, '', ''"
                " FROM observation_memberships m"
                " LEFT JOIN observation_groups g ON g.group_id = m.group_id"
            )
            conn.execute(
                "INSERT OR REPLACE INTO observation_event_coverage (id, legacy_gap_until)"
                " VALUES (1, '2026-11-27T00:00:00.000Z')"
            )
            conn.execute("UPDATE schema_meta SET version = 23")
        self.core.close()
        self.core = self._open()
        self.assertEqual(self.core.schema_version, SCHEMA_VERSION)
        with self.core.storage.transaction(read_only=True) as conn:
            total = conn.execute(
                "SELECT COUNT(*) AS total FROM observation_membership_events"
            ).fetchone()["total"]
            legacy = conn.execute(
                "SELECT COUNT(*) AS total FROM observation_membership_events"
                " WHERE reason = 'legacy'"
            ).fetchone()["total"]
            coverage = conn.execute(
                "SELECT COUNT(*) AS total FROM observation_event_coverage"
            ).fetchone()["total"]
        self.assertEqual((total, legacy, coverage), (6, 0, 0))
        observation = self.stats("2026-11-16", "2026-11-22")["observation"]
        self.assertEqual(
            (observation["totals"]["joins"], observation["totals"]["leaves"]), (4, 2)
        )
        self.assertEqual(observation["totals"]["movedSecurities"], 1)

    def test_v21_database_with_deleted_relations_reports_unknown_not_zero(self) -> None:
        # 删除最后一个自建组与全部关系后升级：历史期末不能报成 0。
        self.build_dataset()
        with self.core.storage.transaction() as conn:
            conn.execute("DELETE FROM observation_membership_events")
            conn.execute("DELETE FROM observation_event_coverage")
            conn.execute("DELETE FROM observation_memberships")
            conn.execute("UPDATE schema_meta SET version = 21")
        self.core.close()
        self.core = self._open()
        observation = self.stats("2026-11-16", "2026-11-21")["observation"]
        self.assertFalse(observation["coverage"]["complete"])
        self.assertEqual(observation["coverage"]["start"], beijing_now().date().isoformat())
        for entry in observation["series"]:
            self.assertIsNone(entry["endSecurities"], entry["periodKey"])
            self.assertIsNone(entry["joins"], entry["periodKey"])
            self.assertIsNone(entry["movedSecurities"], entry["periodKey"])
        self.assertIsNone(observation["totals"]["endSecurities"])

    def test_early_v22_deleted_group_leaves_an_uncertain_history(self) -> None:
        self.import_codes("import-before-events", ["000001", "600000"])
        old_group = self.create_group("旧观察组")
        old_id = old_group["groupId"]
        self.observe("000001.SZ", [old_id], revision=0)
        self.clock.advance(days=1)
        self.delete_group(old_id, self.group_revisions(old_id)[0]["revision"])
        self.clock.advance(days=2)
        tracked_group = self.create_group("已记录组")["groupId"]
        self.observe("600000.SH", [tracked_group], revision=0)
        with self.core.storage.transaction() as conn:
            # 早期 v22 只保留开始记录之后的事件。旧组已经删除，无法从现有关系回填。
            conn.execute("DELETE FROM observation_membership_events WHERE group_id = ?", (old_id,))
            conn.execute("DROP TABLE observation_event_coverage")
            conn.execute("UPDATE schema_meta SET version = 22")
        self.restart()
        observation = self.stats("2026-11-16", "2026-11-20")["observation"]
        self.assertEqual(observation["coverage"]["start"], "2026-11-19")
        self.assertIsNone(self.series_of(observation)["2026-11-17"]["endSecurities"])
        self.assertEqual(self.series_of(observation)["2026-11-19"]["endSecurities"], 1)
        # 模拟已经通过 v24 清掉覆盖标记的库。重启到 v25 同样可从回执找回边界。
        with self.core.storage.transaction() as conn:
            conn.execute("DELETE FROM observation_event_coverage")
            conn.execute("UPDATE schema_meta SET version = 24")
        self.restart()
        self.assertEqual(self.stats("2026-11-16", "2026-11-20")["observation"], observation)

    def test_moved_row_reports_the_date_of_the_final_group_change(self) -> None:
        self.import_codes("import-moved", ["000001"])
        a, b, c = (self.create_group(name)["groupId"] for name in ("A", "B", "C"))
        self.observe("000001.SZ", [a], revision=0)
        for group in (b, a, c):
            self.clock.advance(days=1)
            self.save_membership("000001.SZ", [group])
        moved = self.items("stats.observation.items", "2026-11-17", "2026-11-19", kind="moved")
        self.assertEqual(moved["total"], 1)
        row = moved["items"][0]
        self.assertEqual(row["fromGroups"], [{"groupId": a, "name": "A"}])
        self.assertEqual(row["toGroups"], [{"groupId": c, "name": "C"}])
        self.assertEqual(row["changedAt"], "2026-11-19")

    def test_week_bucket_across_gap_returns_unknown_flows_with_known_end(self) -> None:
        # 缺口落在周中：同一周的加入/移出/净变化都未知，期末成员仍可按截止日核对。
        self.build_dataset()
        with self.core.storage.transaction() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO observation_event_coverage (id, legacy_gap_until)"
                " VALUES (1, '2026-11-20T03:00:00.000Z')"
            )
        weekly = self.stats("2026-11-16", "2026-11-22", granularity="week")
        entry = weekly["observation"]["series"][0]
        self.assertIsNone(entry["joins"])
        self.assertIsNone(entry["leaves"])
        self.assertIsNone(entry["net"])
        self.assertIsNone(entry["movedSecurities"])
        self.assertIsNone(entry["startSecurities"])
        self.assertIsNone(entry["netSecurities"])
        self.assertEqual(entry["endSecurities"], 2)
        self.assertIsNone(weekly["observation"]["totals"]["joins"])
        self.assertEqual(weekly["observation"]["totals"]["endSecurities"], 2)
        for kind in ("joins", "leaves", "moved", "members"):
            detail = self.items(
                "stats.observation.items", "2026-11-16", "2026-11-22",
                kind=kind, **({"stateAt": "2026-11-19"} if kind == "members" else {}),
            )
            self.assertIsNone(detail["total"], kind)
            self.assertEqual(detail["items"], [], kind)
        series = self.series_of(self.stats("2026-11-16", "2026-11-22")["observation"])
        # 缺口当天（11-20）的加入/移出未知，但当天结束时的期末成员已知。
        self.assertIsNone(series["2026-11-20"]["joins"])
        self.assertEqual(series["2026-11-20"]["endSecurities"], 2)
        self.assertIsNone(series["2026-11-20"]["startSecurities"])
        # 缺口之后的自然日恢复可核对：周六移出 2、加入 2，跨组移动 1。
        self.assertEqual(
            (
                series["2026-11-21"]["joins"],
                series["2026-11-21"]["leaves"],
                series["2026-11-21"]["net"],
                series["2026-11-21"]["movedSecurities"],
            ),
            (2, 2, 0, 1),
        )
        self.assertEqual(
            (series["2026-11-21"]["startSecurities"], series["2026-11-21"]["endSecurities"]),
            (2, 2),
        )

    def test_gap_time_of_day_is_not_truncated_to_a_complete_day(self) -> None:
        # 缺口发生在周六早上：当天更早的移出/加入没有事件，不能把周六当成完整日。
        self.build_dataset()
        with self.core.storage.transaction() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO observation_event_coverage (id, legacy_gap_until)"
                " VALUES (1, '2026-11-20T23:30:00.000Z')"
            )
        series = self.series_of(self.stats("2026-11-18", "2026-11-22")["observation"])
        self.assertIsNone(series["2026-11-21"]["joins"])
        self.assertIsNone(series["2026-11-21"]["leaves"])
        self.assertIsNone(series["2026-11-21"]["net"])
        self.assertIsNone(series["2026-11-21"]["movedSecurities"])
        self.assertIsNone(series["2026-11-21"]["startSecurities"])
        self.assertEqual(series["2026-11-21"]["endSecurities"], 2)
        # 缺口之前的日期期末未知，但缺口之后的 11-22 起加入/移出恢复为真实零。
        self.assertIsNone(series["2026-11-20"]["endSecurities"])
        self.assertEqual(series["2026-11-22"]["joins"], 0)
        self.assertEqual(series["2026-11-22"]["endSecurities"], 2)

    def test_first_add_to_two_groups_in_one_operation_is_not_a_move(self) -> None:
        group_a, group_b = self.build_dataset()
        group_c = self.create_group("观察组C")
        group_d = self.create_group("观察组D")
        # 600000 原先不在任何观察组；同一请求首次同时加入 C、D，只是扩大观察范围。
        self.save_membership("600000.SH", [group_c["groupId"], group_d["groupId"]])
        view = self.stats("2026-11-16", "2026-11-22")
        observation = view["observation"]
        self.assertEqual(observation["totals"]["movedSecurities"], 1)
        moved = self.items(
            "stats.observation.items", "2026-11-16", "2026-11-22", kind="moved"
        )
        self.assertEqual(moved["total"], 1)
        self.assertEqual(moved["items"][0]["securityId"], "000001.SZ")
        by_group = {row["groupId"]: row for row in observation["totals"]["groups"]}
        self.assertEqual(by_group[group_c["groupId"]]["joins"], 1)
        self.assertEqual(by_group[group_d["groupId"]]["joins"], 1)
        self.assertEqual(by_group[group_c["groupId"]]["endMembers"], 1)
        self.assertEqual(by_group[group_d["groupId"]]["endMembers"], 1)

    def test_observation_member_items_trace_end_securities(self) -> None:
        group_a, group_b = self.build_dataset()
        view = self.stats("2026-11-16", "2026-11-22")
        observation = view["observation"]
        members = self.items(
            "stats.observation.items", "2026-11-16", "2026-11-22", kind="members"
        )
        self.assertEqual(members["stateAt"], "2026-11-22")
        self.assertEqual(members["total"], observation["totals"]["endSecurities"])
        self.assertEqual(
            {item["securityId"] for item in members["items"]},
            {"000001.SZ", "600519.SH"},
        )
        self.assertTrue(all(item["kind"] == "member" for item in members["items"]))
        self.assertTrue(all(item["joinedAt"] is not None for item in members["items"]))
        self.assertEqual(
            {group["groupId"] for group in members["items"][0]["groups"]}, {group_a}
        )
        filtered = self.items(
            "stats.observation.items",
            "2026-11-16",
            "2026-11-22",
            kind="members",
            groupId=group_a,
        )
        self.assertEqual(filtered["total"], 2)
        deleted_group = self.items(
            "stats.observation.items",
            "2026-11-16",
            "2026-11-22",
            kind="members",
            groupId=group_b,
        )
        self.assertEqual(deleted_group["total"], 0)
        # 期末成员的组集合与饼图口径一致：最后一期成员都在 A 组。
        self.assertEqual(
            len({group["groupId"] for item in members["items"] for group in item["groups"]}),
            1,
        )

    def test_action_other_and_backlog_details_match_the_charts(self) -> None:
        self.build_dataset()
        revision = self.detail("600000.SH")["revision"]
        self.act("reclassify", self.item("600000.SH", revision))
        view = self.stats("2026-11-21", "2026-11-21")
        classification = view["classification"]
        self.assertEqual(classification["totals"]["byAction"]["reclassified"], 1)
        other = self.items(
            "stats.classification.items",
            "2026-11-21",
            "2026-11-21",
            kind="actions",
            action="other",
        )
        # 图表「其他动作」= 重新归类 + 跳过 + 移出观察组 + 未识别动作；明细必须同口径。
        self.assertEqual(other["total"], 1)
        self.assertEqual(other["items"][0]["action"], "reclassified")
        self.assertEqual(other["items"][0]["securityId"], "600000.SH")
        backlog = self.items(
            "stats.classification.items",
            "2026-11-21",
            "2026-11-21",
            kind="backlog",
            stateAt="2026-11-21",
        )
        entry = self.series_of(classification)["2026-11-21"]
        self.assertEqual(
            backlog["total"], entry["states"]["pending"] + entry["states"]["later"]
        )
        self.assertTrue(
            {item["state"] for item in backlog["items"]} <= {"pending", "later"}
        )
        self.assertGreater(backlog["total"], 0)

    def test_range_and_input_validation(self) -> None:
        for payload in (
            {"start": "2026-11-20", "end": "2026-11-19", "granularity": "day"},
            {"start": "2026/11/20", "end": "2026-11-21", "granularity": "day"},
            {"start": "2026-11-20", "end": "2026-11-21", "granularity": "quarter"},
            {"start": "2020-01-01", "end": "2026-11-21", "granularity": "day"},
        ):
            with self.subTest(payload=payload), self.assertRaises(CoreError) as caught:
                self.core.read("stats.business", payload)
            self.assertEqual(caught.exception.code, "invalid-input")
        with self.assertRaises(CoreError) as caught:
            self.core.read("stats.import.items", {"start": "2026-11-16", "end": "2026-11-22"})
        self.assertEqual(caught.exception.code, "invalid-input")
        with self.assertRaises(CoreError) as caught:
            self.core.read(
                "stats.classification.items",
                {
                    "start": "2026-11-16",
                    "end": "2026-11-22",
                    "kind": "states",
                    "stateAt": "2026-11-23",
                },
            )
        self.assertEqual(caught.exception.code, "invalid-input")


class CoverageGapTest(ObservationTestBase):
    """候选记录和观察关系的覆盖按各自依据判断。"""

    def test_state_before_recorded_history_is_unknown(self) -> None:
        self.clock.advance(days=9)  # 2026-11-25
        self.import_codes("late", ["000001"])
        self.act("dismiss", self.item("000001.SZ", 0))
        self.create_group("后建组")
        group = self.groups()[-1]
        self.command(
            "observation.membership.save",
            {
                "securityId": "000001.SZ",
                "groupIds": [group["groupId"]],
                "expectedGroups": self.group_revisions(group["groupId"]),
            },
        )
        view = self.stats("2026-11-16", "2026-11-20")
        self.assertEqual(view["import"]["totals"]["selections"], 0)
        classification = view["classification"]
        self.assertFalse(classification["coverage"]["complete"])
        self.assertEqual(classification["coverage"]["start"], "2026-11-25")
        self.assertIsNone(classification["totals"]["states"])
        self.assertIsNone(classification["totals"]["stateTotal"])
        for entry in classification["series"]:
            self.assertIsNone(entry["states"])
            self.assertIsNone(entry["stateTotal"])
        observation = view["observation"]
        self.assertTrue(observation["coverage"]["complete"])
        self.assertEqual(observation["coverage"]["start"], "2026-11-25")
        self.assertEqual(observation["totals"]["endMembers"], 0)
        self.assertEqual(observation["totals"]["endSecurities"], 0)
        for entry in observation["series"]:
            self.assertEqual(entry["endMembers"], 0)
            self.assertEqual(entry["endSecurities"], 0)
            self.assertEqual(entry["netSecurities"], 0)

    def stats(self, start: str, end: str) -> dict:
        return self.core.read(
            "stats.business", {"start": start, "end": end, "granularity": "day"}
        )


LINK_SAMPLE = (
    "https://www.iwencai.com/screener/result?w=%E5%88%9B120%E6%97%A5%E6%96%B0%E9%AB%98"
    "&querytype=stock"
)


class EnqueuePublishDayTest(ObservationTestBase):
    """问财链接次日补录：候选按实际发布日入队，不受理日提前入队。"""

    def test_supplemented_codes_enqueue_on_the_publish_day(self) -> None:
        submitted = self.core.execute(
            "supplement-1",
            "web-panel",
            {
                "name": "import.submit",
                "input": {
                    "sources": [
                        {
                            "kind": "link",
                            "name": "问财链接",
                            "stagingId": stage(self.core, LINK_SAMPLE),
                        }
                    ]
                },
            },
        )
        batch_id = submitted["result"]["sources"][0]["batchId"]
        self.clock.advance(days=1)
        self.core.execute(
            "supplement-1-resolve",
            "web-panel",
            {"name": "import.resolve", "input": {"batchId": batch_id, "codes": "000001\n"}},
        )
        view = self.core.read(
            "stats.business", {"start": "2026-11-16", "end": "2026-11-17", "granularity": "day"}
        )
        import_series = {entry["periodKey"]: entry for entry in view["import"]["series"]}
        # 导入业务日仍是受理日 11-16；候选直到 11-17 补录发布才实际入队。
        self.assertEqual(import_series["2026-11-16"]["selections"], 1)
        self.assertEqual(import_series["2026-11-17"]["selections"], 0)
        classification = view["classification"]
        series = {entry["periodKey"]: entry for entry in classification["series"]}
        self.assertEqual(series["2026-11-16"]["enqueued"], 0)
        self.assertEqual(series["2026-11-16"]["states"]["pending"], 0)
        self.assertEqual(series["2026-11-16"]["stateTotal"], 0)
        self.assertEqual(series["2026-11-17"]["enqueued"], 1)
        self.assertEqual(series["2026-11-17"]["states"]["pending"], 1)
        self.assertEqual(series["2026-11-17"]["stateTotal"], 1)
        self.assertEqual(classification["totals"]["enqueued"], 1)
        self.assertTrue(classification["coverage"]["complete"])
        self.assertEqual(classification["coverage"]["start"], "2026-11-16")
        enqueued = self.core.read(
            "stats.classification.items",
            {"start": "2026-11-16", "end": "2026-11-17", "kind": "enqueued"},
        )
        self.assertEqual(enqueued["total"], 1)
        self.assertEqual(enqueued["items"][0]["firstSeen"], "2026-11-17")
        before = self.core.read(
            "stats.classification.items",
            {"start": "2026-11-16", "end": "2026-11-17", "kind": "states", "stateAt": "2026-11-16"},
        )
        self.assertEqual(before["total"], 0)


if __name__ == "__main__":
    unittest.main()

"""业务统计的真实样本回放（工单 04 测试方法）。

用随包的真实问财导出，在独立临时数据目录经正式 `import.submit` 与业务命令构造：

- 9 月 10 日同一请求两个来源（同一份 84 行问财导出），去重 42 个代码、识别 41 只；
- 11 月 18 日真实问财 XLSX 在 9 月 11 日再次导入，形成跨日再次入选；
- 9 月 12 日（周六）的归类与观察组操作按实际日期计入；
- 同股同日在两个组之间移动，再删除组；
- 用真实回执与批次明细算出预期数量，逐项核对汇总、日/周/月分桶、期末状态与明细；
- 重启 Core 后按同一身份读回同样的数字。
"""

from __future__ import annotations

import hashlib
import sys
import tempfile
import unittest
import uuid
from datetime import datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from dailyscreen_plugin.core import Core  # noqa: E402
from dailyscreen_plugin.securities import SecurityCatalog  # noqa: E402
from dailyscreen_plugin.timekit import BEIJING  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
SAMPLES = ROOT / "resources" / "samples"
CSV_SAMPLE = SAMPLES / "csv" / "wencai-api-20260910.csv"
XLSX_SAMPLE = SAMPLES / "xlsx" / "wencai-new-high-20261118.xlsx"


class StepClock:
    def __init__(self, start: datetime) -> None:
        self.value = start

    def __call__(self) -> datetime:
        return self.value

    def advance(self, **delta: int) -> None:
        self.value = self.value + timedelta(**delta)


def beijing(text: str) -> datetime:
    return datetime.fromisoformat(text).replace(tzinfo=BEIJING)


class RealSampleStatisticsTest(unittest.TestCase):
    """真实问财样本上的期初、期中和期末统计。"""

    @classmethod
    def setUpClass(cls) -> None:
        cls.catalog = SecurityCatalog.load()

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name) / "data"
        self.clock = StepClock(beijing("2026-09-10T10:00:00"))
        self.core = self._open()
        self.addCleanup(self._close)

    def _open(self) -> Core:
        return Core(
            self.data_dir,
            clock=self.clock,
            catalog=self.catalog,
            monitoring_auto=False,
        )

    def _close(self) -> None:
        self.core.close()

    def restart(self) -> None:
        self.core.close()
        self.core = self._open()

    # --- 入口 ---

    def _stage(self, name: str, data: bytes) -> str:
        staging = self.core.data_dir / "staging"
        staging.mkdir(parents=True, exist_ok=True)
        staging_id = uuid.uuid4().hex
        (staging / staging_id).write_bytes(data)
        return staging_id

    def declare(self, sources: list[tuple[str, str, bytes]]) -> list[dict]:
        return [
            {"kind": kind, "name": name, "stagingId": self._stage(name, data)}
            for kind, name, data in sources
        ]

    def submit(self, request_id: str, declarations: list[dict]) -> dict:
        return self.core.execute(
            request_id,
            "web-panel",
            {"name": "import.submit", "input": {"sources": declarations}},
        )

    def batch_ids(self, result: dict) -> list[str]:
        return [source["batchId"] for source in result["result"]["sources"]]

    def batch_stocks(self, batch_id: str) -> dict:
        return self.core.read("import.batch", {"batchId": batch_id, "limit": 500})

    def command(self, name: str, payload: dict) -> dict:
        return self.core.execute(
            f"{name}-{uuid.uuid4().hex[:8]}",
            "web-panel",
            {"name": name, "input": payload},
        )["result"]

    def detail(self, candidate_id: str) -> dict:
        return self.core.read("candidate.detail", {"candidateId": candidate_id})

    def stats(self, start: str, end: str, granularity: str = "day", **extra) -> dict:
        return self.core.read(
            "stats.business",
            {"start": start, "end": end, "granularity": granularity, **extra},
        )

    def items(self, read_kind: str, start: str, end: str, **extra) -> dict:
        return self.core.read(read_kind, {"start": start, "end": end, **extra})

    # --- 样本构造 ---

    def build(self) -> dict:
        csv_bytes = CSV_SAMPLE.read_bytes()
        xlsx_bytes = XLSX_SAMPLE.read_bytes()
        declarations = self.declare(
            [
                ("csv", "wencai-api-20260910-A.csv", csv_bytes),
                ("csv", "wencai-api-20260910-B.csv", csv_bytes),
            ]
        )
        first = self.submit("real-0910", declarations)
        self.assertEqual(first["status"], "committed")
        # 同一请求重放：沿用原批次与回执，不新增批次。
        replay = self.submit("real-0910", declarations)
        self.assertEqual(replay["status"], "replayed")
        self.assertEqual(replay["receipt"]["commandName"], "import.submit")
        self.assertEqual(replay["result"]["importDate"], first["result"]["importDate"])
        self.assertEqual(
            [source["batchId"] for source in replay["result"]["sources"]],
            [source["batchId"] for source in first["result"]["sources"]],
        )

        batches_day1 = []
        day1_securities: set[str] = set()
        day1_duplicates = 0
        for batch_id in self.batch_ids(first):
            batch = self.batch_stocks(batch_id)
            self.assertEqual(batch["status"], "published")
            self.assertEqual(batch["counts"]["declared"], 84)
            self.assertEqual(batch["counts"]["unique"], 42)
            self.assertEqual(batch["counts"]["recognized"], 41)
            self.assertEqual(batch["counts"]["skipped"], 1)
            duplicates = sum(1 for row in batch["stocks"] if row["outcome"] == "duplicate")
            day1_duplicates += duplicates
            day1_securities |= {
                row["securityId"] for row in batch["stocks"] if row["outcome"] == "imported"
            }
            batches_day1.append(batch_id)
        self.assertEqual(len(day1_securities), 41)
        self.assertEqual(day1_duplicates, 84)

        self.clock.advance(days=1)
        second = self.submit(
            "real-0911", self.declare([("xlsx", "wencai-new-high-20261118.xlsx", xlsx_bytes)])
        )
        self.assertEqual(second["status"], "committed")
        day2_batch = self.batch_stocks(self.batch_ids(second)[0])
        self.assertEqual(day2_batch["status"], "published")
        self.assertEqual(day2_batch["counts"]["declared"], 38)
        self.assertEqual(day2_batch["counts"]["recognized"], 38)
        self.assertEqual(
            sum(1 for row in day2_batch["stocks"] if row["outcome"] == "duplicate"), 0
        )
        day2_securities = {
            row["securityId"] for row in day2_batch["stocks"] if row["outcome"] == "imported"
        }
        self.assertEqual(len(day2_securities), 38)

        ordered_day1 = sorted(day1_securities)
        dismissed = ordered_day1[0]
        reclassified = ordered_day1[1]
        observed = ordered_day1[2]
        # 9 月 11 日的归类动作留在周四。
        self.command("candidate.act", {"action": "later", "items": [{"candidateId": dismissed, "expectedRevision": 0}]})
        self.command("candidate.act", {"action": "dismiss", "items": [{"candidateId": reclassified, "expectedRevision": 0}]})

        self.clock.advance(days=1)  # 2026-09-12 周六
        self.command(
            "candidate.act", {"action": "dismiss", "items": [{"candidateId": dismissed, "expectedRevision": 1}]}
        )
        self.command(
            "candidate.act", {"action": "reclassify", "items": [{"candidateId": reclassified, "expectedRevision": 1}]}
        )

        group_a = self.command("observation.group.create", {"name": "真实样本A"})["group"]
        group_b = self.command("observation.group.create", {"name": "真实样本B"})["group"]
        revisions = {row["groupId"]: row["revision"] for row in self.core.read("observation.groups")["groups"]}
        self.command(
            "observation.observe",
            {
                "candidateId": observed,
                "groupIds": [group_a["groupId"]],
                "expectedRevision": 0,
                "expectedGroups": [{"groupId": group_a["groupId"], "revision": revisions[group_a["groupId"]]}],
            },
        )
        self.command(
            "observation.membership.save",
            {
                "securityId": dismissed,
                "groupIds": [group_b["groupId"]],
                "expectedGroups": [
                    {"groupId": group_b["groupId"], "revision": revisions[group_b["groupId"]]}
                ],
            },
        )
        self.command(
            "observation.membership.save",
            {
                "securityId": dismissed,
                "groupIds": [group_a["groupId"]],
                "expectedGroups": [
                    {"groupId": group_a["groupId"], "revision": revisions[group_a["groupId"]] + 1},
                    {"groupId": group_b["groupId"], "revision": revisions[group_b["groupId"]] + 1},
                ],
            },
        )
        self.command(
            "observation.membership.save",
            {
                "securityId": observed,
                "groupIds": [group_a["groupId"], group_b["groupId"]],
                "expectedGroups": [
                    {"groupId": group_a["groupId"], "revision": revisions[group_a["groupId"]] + 2},
                    {"groupId": group_b["groupId"], "revision": revisions[group_b["groupId"]] + 2},
                ],
            },
        )
        self.command(
            "observation.group.delete",
            {"groupId": group_b["groupId"], "expectedRevision": revisions[group_b["groupId"]] + 3},
        )

        return {
            "day1": day1_securities,
            "day2": day2_securities,
            "day2_duplicates": 0,
            "duplicates": day1_duplicates,
            "group_a": group_a["groupId"],
            "group_b": group_b["groupId"],
            "dismissed": dismissed,
            "reclassified": reclassified,
            "observed": observed,
        }

    # --- 断言 ---

    def test_review_scope_and_cutoff_match_workbench_with_real_sources(self) -> None:
        facts = self.build()
        period = dict(start="2026-09-10", end="2026-09-12")
        directory = self.core.read("stats.import.items", dict(**period, metric="batches"))
        self.assertEqual(directory["total"], 3)
        bid = directory["items"][0]["batchId"]
        args = dict(batchId=bid, research=True, asOf=period["end"], limit=20)
        page = self.core.read("import.research-batch", args)
        stamp = page["snapshot"]
        members = []
        while True:
            members.extend(page["items"])
            if page["nextOffset"] is None:
                break
            page = self.core.read("import.research-batch", dict(**args, snapshot=stamp, offset=page["nextOffset"]))
        rows = {r["securityId"]: r for r in members}
        self.assertEqual((len(members), set(rows)), (41, facts["day1"]))
        self.assertEqual({r["sourceCount"] for r in members}, {2})
        self.assertEqual(rows[facts["dismissed"]]["firstAction"]["action"], "later")
        self.assertEqual(rows[facts["reclassified"]]["firstDecision"]["state"], "dismissed")
        self.assertEqual(rows[facts["reclassified"]]["classification"]["action"], "reclassified")
        self.assertEqual([g["groupId"] for g in rows[facts["observed"]]["groups"]], [facts["group_a"]])
        full = self.core.read("stats.classification.items", dict(**period, kind="states", limit=200))
        self.assertEqual({s["securityId"]: s["state"] for s in full["items"] if s["securityId"] in rows},
                         {sid: r["state"] for sid, r in rows.items()})
        target = facts["observed"]
        scoped = dict(**period, securityIds=[target], limit=1)
        for endpoint, filters in (("stats.import.items", {"metric": "selections"}),
                                  ("stats.classification.items", {"kind": "states"}),
                                  ("stats.observation.items", {"kind": "members"})):
            result = self.core.read(endpoint, dict(**scoped, **filters))
            self.assertEqual([r["securityId"] for r in result["items"]], [target])
        batches = self.core.read("stats.import.items", dict(**scoped, metric="batches", offset=1))
        self.assertEqual(batches["items"][0]["recognizedCount"], 41)
        self.assertEqual(batches["items"][0]["scopeCount"], 1)
        history = self.core.read("stats.security.history", dict(**period, securityIds=[target], securityId=target))
        self.assertTrue({"import", "classification", "observation"} <= {e["kind"] for e in history["items"]})

    def test_import_totals_and_daily_buckets_match_real_receipts(self) -> None:
        facts = self.build()
        view = self.stats("2026-09-10", "2026-09-12")
        day1, day2 = facts["day1"], facts["day2"]
        overlap = day1 & day2
        totals = view["import"]["totals"]
        self.assertEqual(totals["batches"], 3)
        self.assertEqual(totals["securities"], len(day1 | day2))
        self.assertEqual(totals["selections"], len(day1) + len(day2))
        self.assertEqual(totals["firstSelections"], len(day1 | day2))
        self.assertEqual(totals["repeatSelections"], len(overlap))
        self.assertEqual(totals["multiSelections"], len(overlap))
        self.assertEqual(totals["sources"], 2 * len(day1) + len(day2))
        self.assertEqual(totals["duplicateRows"], 84)
        self.assertEqual(totals["sameDayMultiSource"], len(day1))

        series = {entry["periodKey"]: entry for entry in view["import"]["series"]}
        first_day = series["2026-09-10"]
        self.assertEqual(
            (
                first_day["batches"],
                first_day["securities"],
                first_day["selections"],
                first_day["firstSelections"],
                first_day["repeatSelections"],
                first_day["sources"],
                first_day["sameDayMultiSource"],
                first_day["duplicateRows"],
            ),
            (2, len(day1), len(day1), len(day1), 0, 2 * len(day1), len(day1), 84),
        )
        second_day = series["2026-09-11"]
        self.assertEqual(
            (
                second_day["batches"],
                second_day["securities"],
                second_day["selections"],
                second_day["firstSelections"],
                second_day["repeatSelections"],
                second_day["sources"],
                second_day["duplicateRows"],
            ),
            (1, len(day2), len(day2), len(day2 - day1), len(overlap), len(day2), 0),
        )
        self.assertEqual(series["2026-09-12"]["batches"], 0)
        self.assertEqual(view["import"]["coverage"]["start"], "2026-09-10")
        self.assertEqual(view["import"]["coverage"]["end"], "2026-09-11")

        # 批次内重复行与同日多来源都能对回真实批次与来源记录。
        duplicates = self.items("stats.import.items", "2026-09-10", "2026-09-12", metric="duplicates")
        self.assertEqual(duplicates["total"], 84)
        self.assertEqual({item["sourceName"] for item in duplicates["items"]}, {
            "wencai-api-20260910-A.csv",
            "wencai-api-20260910-B.csv",
        })
        same_day = [
            item for item in self.items(
                "stats.import.items", "2026-09-10", "2026-09-12", metric="sources", limit=200
            )["items"]
            if item["importDate"] == "2026-09-10"
        ]
        self.assertEqual(len(same_day), 2 * len(day1))
        self.assertEqual(sorted(item["sourceName"] for item in same_day[:2]), [
            "wencai-api-20260910-A.csv",
            "wencai-api-20260910-B.csv",
        ])

    def test_week_and_month_buckets_use_actual_period_range(self) -> None:
        facts = self.build()
        weekly = self.stats("2026-09-08", "2026-09-13", granularity="week")
        period = weekly["periods"][0]
        self.assertEqual(
            (period["key"], period["start"], period["end"], period["partial"]),
            ("2026-09-07", "2026-09-08", "2026-09-13", True),
        )
        week_import = weekly["import"]["series"][0]
        self.assertEqual(week_import["securities"], len(facts["day1"] | facts["day2"]))
        self.assertEqual(week_import["selections"], len(facts["day1"]) + len(facts["day2"]))
        self.assertEqual(week_import["repeatSelections"], len(facts["day1"] & facts["day2"]))

        monthly = self.stats("2026-09-08", "2026-09-13", granularity="month")
        month = monthly["periods"][0]
        self.assertEqual(
            (month["key"], month["label"], month["start"], month["end"], month["partial"]),
            ("2026-09-01", "2026-09（09-08~09-13）", "2026-09-08", "2026-09-13", True),
        )

    def test_classification_actions_and_period_end_states(self) -> None:
        facts = self.build()
        view = self.stats("2026-09-08", "2026-09-13")
        classification = view["classification"]
        totals = classification["totals"]
        self.assertEqual(totals["actions"], 5)
        self.assertEqual(totals["securities"], 3)
        self.assertEqual(totals["enqueued"], len(facts["day1"]) + len(facts["day2"] - facts["day1"]))
        self.assertEqual(
            totals["byAction"],
            {
                "later": 1,
                "dismissed": 2,
                "reclassified": 1,
                "observed": 1,
                "skipped": 0,
                "left_groups": 0,
                "reopened": 0,
                "cleared": 0,
                "other": 0,
            },
        )
        # 9 月 12 日（周六）的操作计入周六；其余候选保持待归类。
        saturday = {entry["periodKey"]: entry for entry in classification["series"]}["2026-09-12"]
        self.assertEqual(saturday["actions"], 3)
        self.assertEqual(saturday["states"]["dismissed"], 1)
        self.assertEqual(saturday["states"]["observed"], 1)
        self.assertEqual(
            saturday["states"]["pending"],
            len(facts["day1"] | facts["day2"]) - 2,
        )
        self.assertEqual(saturday["stateTotal"], len(facts["day1"] | facts["day2"]))
        self.assertFalse(classification["coverage"]["complete"])
        self.assertEqual(classification["coverage"]["start"], "2026-09-10")

        actions = self.items(
            "stats.classification.items", "2026-09-08", "2026-09-13", kind="actions"
        )
        self.assertEqual(actions["total"], 5)
        saturday_actions = [
            item for item in actions["items"] if item["actedAt"].startswith("2026-09-12")
        ]
        self.assertEqual(len(saturday_actions), 3)
        observed = self.items(
            "stats.classification.items",
            "2026-09-08",
            "2026-09-13",
            kind="states",
            state="observed",
            stateAt="2026-09-12",
        )
        self.assertEqual(observed["total"], 1)
        self.assertEqual(observed["items"][0]["securityId"], facts["observed"])

    def test_observation_moves_deleted_group_and_global_dedup(self) -> None:
        facts = self.build()
        view = self.stats("2026-09-08", "2026-09-13")
        observation = view["observation"]
        totals = observation["totals"]
        self.assertEqual((totals["joins"], totals["leaves"], totals["net"]), (4, 2, 2))
        self.assertEqual(totals["movedSecurities"], 1)
        self.assertEqual(totals["startSecurities"], 0)
        self.assertEqual(totals["endSecurities"], 2)
        self.assertEqual(totals["netSecurities"], 2)
        groups = {row["groupId"]: row for row in totals["groups"]}
        self.assertEqual(groups[facts["group_b"]]["endMembers"], 0)
        self.assertTrue(groups[facts["group_b"]]["deleted"])
        self.assertEqual(groups[facts["group_b"]]["name"], "真实样本B")
        self.assertEqual(groups[facts["group_a"]]["endMembers"], 2)
        self.assertFalse(groups[facts["group_a"]]["deleted"])

        moved = self.items(
            "stats.observation.items", "2026-09-08", "2026-09-13", kind="moved"
        )
        self.assertEqual(moved["total"], totals["movedSecurities"])
        self.assertEqual(moved["items"][0]["securityId"], facts["dismissed"])
        self.assertEqual([group["groupId"] for group in moved["items"][0]["fromGroups"]], [facts["group_b"]])
        self.assertEqual([group["groupId"] for group in moved["items"][0]["toGroups"]], [facts["group_a"]])
        self.assertEqual(moved["items"][0]["changedAt"], "2026-09-12")
        leaves = self.items(
            "stats.observation.items", "2026-09-08", "2026-09-13", kind="leaves"
        )
        self.assertEqual(leaves["total"], 2)
        self.assertTrue(all(item["groupDeleted"] for item in leaves["items"]))
        filtered = self.stats("2026-09-08", "2026-09-13", groupId=facts["group_a"])
        self.assertEqual(filtered["observation"]["totals"]["endMembers"], 2)
        self.assertEqual(filtered["observation"]["totals"]["movedSecurities"], 0)

    def test_detail_totals_match_summary_after_restart(self) -> None:
        self.build()
        start, end = "2026-09-08", "2026-09-13"
        view = self.stats(start, end)
        imports = view["import"]
        detail_totals = {
            "batches": self.items("stats.import.items", start, end, metric="batches")["total"],
            "selections": self.items("stats.import.items", start, end, metric="selections")["total"],
            "first-selections": self.items(
                "stats.import.items", start, end, metric="first-selections"
            )["total"],
            "repeat-selections": self.items(
                "stats.import.items", start, end, metric="repeat-selections"
            )["total"],
            "multi-selections": self.items(
                "stats.import.items", start, end, metric="multi-selections"
            )["total"],
            "sources": self.items("stats.import.items", start, end, metric="sources")["total"],
            "duplicates": self.items("stats.import.items", start, end, metric="duplicates")["total"],
            "securities": self.items("stats.import.items", start, end, metric="securities")["total"],
            "multi-source": self.items("stats.import.items", start, end, metric="multi-source")["total"],
        }
        self.assertEqual(detail_totals["batches"], imports["totals"]["batches"])
        self.assertEqual(detail_totals["selections"], imports["totals"]["selections"])
        self.assertEqual(detail_totals["first-selections"], imports["totals"]["firstSelections"])
        self.assertEqual(detail_totals["repeat-selections"], imports["totals"]["repeatSelections"])
        self.assertEqual(detail_totals["multi-selections"], imports["totals"]["multiSelections"])
        self.assertEqual(detail_totals["sources"], imports["totals"]["sources"])
        self.assertEqual(detail_totals["duplicates"], imports["totals"]["duplicateRows"])
        self.assertEqual(detail_totals["securities"], imports["totals"]["securities"])
        self.assertEqual(detail_totals["multi-source"], imports["totals"]["sameDayMultiSource"])
        classification = view["classification"]["totals"]
        self.assertEqual(
            self.items("stats.classification.items", start, end, kind="securities")["total"],
            classification["securities"],
        )
        self.assertEqual(
            self.items("stats.classification.items", start, end, kind="enqueued")["total"],
            classification["enqueued"],
        )

        before = self.stats(start, end)
        self.restart()
        after = self.stats(start, end)
        before.pop("generatedAt")
        after.pop("generatedAt")
        self.assertEqual(before, after)
        self.assertEqual(
            hashlib.sha256(CSV_SAMPLE.read_bytes()).hexdigest(),
            "2936eaecc52b366ad54a69c0aa2558a3e240b12c94793a6a0793914de1e5601f",
        )


if __name__ == "__main__":
    unittest.main()

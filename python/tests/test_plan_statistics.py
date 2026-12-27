"""统计复盘通过工作台公开读入口验证，精确边界使用五只证券。"""

import json
from unittest.mock import patch

from test_monitoring_service import DAYS, SECURITIES, TARGET, MonitoringTestBase, beijing
from test_rule_studio import StudioBase
from dailyscreen_plugin.domain import DomainError
from dailyscreen_plugin.monitoring import boards, builtin, daily, follow_statistics, reading_statistics

DAY = "2026-11-06"
IDS = [s.security_id for s in SECURITIES]


class PlanStatistics(StudioBase):
    def setUp(self):
        MonitoringTestBase.setUp(self)
        self.import_codes([sid[:6] for sid in IDS])
        self.refresh_market()
        self.clock.value = beijing("2026-11-13T18:00:00+08:00")
        d = self.template("缩量回踩", "reviewPull")
        d["params"]["M"]["open"] = False
        self.save(d)
        self.plan = self.write(
            "savePlan",
            plan=dict(
                ruleId=d["id"],
                ruleVersion=1,
                name="候选池回踩",
                scope=dict(kind="pool"),
                enabled=True,
            ),
        )["plan"]
        pos = next(i for i, day in enumerate(DAYS) if day.isoformat() == DAY)
        with self.core.storage.transaction() as conn:
            for n, sid in enumerate(IDS):
                high = 115 if n == 3 else 120
                for j in range(-23, 6):
                    close = 100 if j < -3 else high if j < 0 else high * 0.95
                    if j > 0:
                        close *= (1.06, 1.02, 1, 0.9, 1.02)[n]
                    volume = (600, 700, 800, 720, 600)[n] if -3 < j <= 0 else (0 if n == 4 else 1000)
                    conn.execute(
                        """UPDATE market_raw_bars SET close=?, volume_lots=?
                                    WHERE trade_date=? AND security_id=?""",
                        (close, volume, DAYS[pos + j].isoformat(), sid),
                    )
        self.query = dict(
            ruleKey=self.plan["id"],
            targetDate=TARGET,
            decisionEnd=DAY,
            period=1,
            horizons=[5],
            version=1,
            list="matched",
        )

    def stats(self, **args):
        return self.core.read(boards.STATISTICS, self.query | args)

    def paged(self, **args):
        response = self.stats(paged=True, **args)
        cursor = response["cursor"]
        while "progress" in response:
            response = self.stats(cursor=cursor)
        raw = response["chunk"]
        while response.get("next"):
            response = self.stats(cursor=cursor, offset=response["next"])
            raw += response["chunk"]
        return cursor, json.loads(raw)

    def test_trial_uses_the_whole_range_strict_thresholds_and_both_proofs(self):
        conn = self.core.storage.connection
        initial = conn.total_changes
        cursor, result = self.paged(view="conditions", adjust=dict(ratio=0.80))
        self.assertEqual((result["start"], result["end"], result["targetDate"]), (DAY, DAY, TARGET))
        self.assertEqual(result["performance"]["5"]["count"], 1)
        shrink = next(c for c in result["conditions"] if c["id"] == "shrink")
        self.assertIn("ratio", shrink["params"])
        self.assertEqual(shrink["near"]["total"], 2)
        trial = result["trial"]
        self.assertEqual(
            {k: v["total"] for k, v in trial["groups"].items()},
            dict(kept=1, added=1, removed=0, neither=2, unknown=1, enteredScope=0, leftScope=0),
        )
        self.assertAlmostEqual(trial["before"]["median"], 6)
        self.assertAlmostEqual(trial["after"]["median"], 4)
        page = self.stats(cursor=cursor, group=trial["groups"]["added"]["group"], search="浦发")
        self.assertEqual(page["total"], 1)
        (row,) = page["rows"]
        self.assertEqual(row["securityId"], IDS[1])
        proof = self.stats(cursor=cursor, proof=row["index"])
        for key, limit, matched in (("before", 0.7, False), ("after", 0.8, True)):
            (stock,) = proof[key]["items"]
            self.assertEqual(stock["securityId"], IDS[1])
            self.assertEqual(stock["matched"], matched)
            comparison = stock["evidence"]["shrink"]["comparison"]
            self.assertEqual(
                (comparison["op"], comparison["actual"], comparison["limits"]), ("lt", 0.7, [limit])
            )
        reset = self.stats(view="conditions", adjust=dict(ratio=0.7))["trial"]["groups"]
        self.assertEqual((reset["added"]["total"], reset["removed"]["total"]), (0, 0))
        self.assertEqual(conn.total_changes, initial)

    def test_review_reference_freezes_the_chosen_side_only(self):
        key = self.plan["id"]
        source = dict(kind="review", version=1, targetDate=DAY, securityIds=[IDS[1]])
        for adjust, expected in (({}, False), ({"ratio": 0.8}, True)):
            ref = self.command(
                "collaboration.reference.fix",
                dict(
                    sessionId="session-a",
                    label="投研中枢",
                    object=dict(kind="investment", id=key),
                    conditions=dict(
                        source="investment", filters=dict(investment=dict(source, adjust=adjust))
                    ),
                ),
            )["reference"]["object"]["snapshot"]
            self.assertEqual(ref["plan"]["params"]["ratio"], 0.8 if expected else 0.7)
            self.assertEqual(ref["rows"][IDS[1]]["matched"], expected)
        self.assertEqual(self.stats()["performance"][5]["count"], 1)
        self.assertIsNone(self.core.read(boards.BOARD, dict(ruleKey=key, targetDate=DAY))["meta"])

    def test_ranking_orders_before_excluding_incomplete_returns(self):
        from dailyscreen_plugin.monitoring.ranking_statistics import ordered

        self.assertEqual(ordered({"d": 2, "b": 2, "x": None, "a": 1}, True), ["b", "d", "a", "x"])
        self.assertEqual(ordered({"x": None, "d": 2, "b": 2, "a": 1}, False), ["a", "b", "d", "x"])
        self.write("savePlan", plan=dict(self.plan, params=self.plan["params"] | dict(ratio=0.85)))
        args = dict(version=2, view="ranking", capacity=2, rankBy="read:ratio", direction="desc")
        result = self.stats(**args)["ranking"]
        self.assertAlmostEqual(result["delta"], -3)
        self.remove_bars(TARGET, [IDS[0]])
        cursor, report = self.paged(**args)
        r = report["ranking"]
        self.assertEqual(
            (r["before"][0]["total"], r["before"][0]["count"], r["after"][0]["count"]), (2, 1, 2)
        )
        self.assertEqual((r["kept"]["total"], r["added"]["total"], r["removed"]["total"]), (1, 1, 1))
        base = self.stats(cursor=cursor, group=r["days"][0]["before"])
        self.assertEqual([s["securityId"] for s in base["rows"]], IDS[:3])
        self.assertEqual(base["rows"][0]["rank"]["after"], 3)
        self.assertEqual(base["rows"][2]["rank"]["before"], 3)
        self.assertEqual(
            self.stats(cursor=cursor, group=r["added"]["group"])["rows"][0]["securityId"], IDS[2]
        )
        self.assertEqual(
            self.stats(cursor=cursor, group=r["removed"]["group"])["rows"][0]["securityId"], IDS[0]
        )
        waiting = self.stats(**args, targetDate=DAY)["ranking"]["before"][0]
        self.assertEqual((waiting["total"], waiting["count"], waiting["excluded"]), (2, 0, {"未到期": 2}))

    def clone_plan(self, name, ratio, scope=None):
        return self.write(
            "savePlan",
            plan=dict(
                name=name,
                ruleId=self.plan["ruleId"],
                ruleVersion=1,
                enabled=True,
                scope=scope or dict(kind="pool"),
                params=dict(ratio=ratio),
            ),
        )["plan"]["id"]

    def compare(self, keys, **patch):
        args = dict(
            planIds=keys,
            mode="replay",
            targetDate=TARGET,
            decisionEnd=DAY,
            period=1,
            horizon=5,
            gain=0,
            list="matched",
            capacity=1,
        )
        args.update(patch)
        response = self.read("compare", **args)
        if not args.get("paged"):
            return response
        token = response["cursor"]
        while "progress" in response:
            response = self.read("compare", cursor=token)
        raw = response["chunk"]
        while response.get("next"):
            response = self.read("compare", cursor=token, offset=response["next"])
            raw += response["chunk"]
        return token, json.loads(raw)

    def test_three_plans_share_one_security_day_and_reconcile_misses(self):
        keys = [self.plan["id"], self.clone_plan("放宽", 0.8), self.clone_plan("再放宽", 0.85)]
        initial = self.core.storage.connection.total_changes
        token, result = self.compare(keys, paged=True)
        groups = result["groups"]
        self.assertEqual((result["readings"], result["repeated"], result["targetHits"]), (1, 2, 3))
        self.assertEqual((groups["hits"], groups["missAll"], groups["unknown"]), (1, 2, 1))
        self.assertEqual([groups[key] for key in ("pair:0:1", "pair:1:2", "pair:0:2")], [1, 1, 1])
        for n, rep in enumerate(result["plans"]):
            self.assertEqual(
                [groups.get(f"{key}:{n}", 0) for key in ("hit", "over", "absent")], [1, n, 2 - n]
            )
            self.assertEqual((rep["covered"], rep["missed"]["length"]), (1, 2))
        page = self.read(
            "compare", cursor=token, group="missAll", search="600000", validity="valid", date=DAY
        )
        (row,) = page["rows"]
        self.assertEqual((page["valid"], row["securityId"]), (1, IDS[1]))
        self.assertEqual([p and p["rank"] for p in row["ranks"]], [None, 2, 2])
        sides = [self.read("compare", cursor=token, proof=row["index"], side=n) for n in range(3)]
        self.assertEqual([s["items"][0]["matched"] for s in sides], [False, True, True])
        self.assertEqual(self.compare(keys, gain=6)["targetHits"], 1)
        self.assertEqual(self.compare(keys, gain=6.001)["targetHits"], 0)
        self.assertEqual(self.compare(keys, capacity=3)["groups"]["only:2"], 1)
        early = self.compare(keys, targetDate=DAY)
        self.assertEqual((early["groups"]["incomplete"], early["targetHits"], early["readings"]), (4, 0, 1))
        self.assertEqual(early["plans"][0]["missed"], [])
        with self.assertRaises(DomainError):
            self.compare([keys[0], keys[0]])
        self.assertEqual(self.core.storage.connection.total_changes, initial)

    def test_full_list_differences_are_independent_of_capacity_and_include_both_versions(self):
        key = self.plan["id"]
        self.write("savePlan", plan=dict(self.plan, params=self.plan["params"] | dict(ratio=0.80)))
        args = dict(comparison="versions", versions=[1, 2])
        token, result = self.compare([key], paged=True, **args)
        self.assertEqual(result["groups"], self.compare([key], capacity=20, **args)["groups"])
        self.assertEqual([result["groups"][g] for g in ("kept", "added", "neither", "unknown")], [1, 1, 2, 1])
        self.assertEqual([p["versions"] for p in result["plans"]], [[1], [2]])
        (row,) = self.read("compare", cursor=token, group="added")["rows"]
        self.assertEqual(row["securityId"], IDS[1])
        for n, lim in enumerate((0.7, 0.8)):
            proof = self.read("compare", cursor=token, proof=row["index"], side=n)
            (item,) = proof["items"]
            self.assertEqual(item["evidence"]["shrink"]["comparison"]["limits"], [lim])
            self.assertEqual(item["matched"], bool(n))
        for versions in ([1, 1], [1, 5], [1], [2, None]):
            with self.assertRaises(DomainError):
                self.compare([key], comparison="versions", versions=versions)

    def test_scope_changes_and_missing_publications_do_not_count_as_misses(self):
        self.clock.value = beijing("2026-11-06T10:00:00+08:00")
        self.observe(IDS[0])
        self.clock.value = beijing("2026-11-13T18:00:00+08:00")
        scope = dict(kind="group", groupId=self.default_group()["groupId"])
        keys = [self.plan["id"], self.clone_plan("组内", 0.7, scope)]
        result = self.compare(keys, comparison="versions")
        self.assertEqual(result["groups"], dict(common=1, available=1, kept=1, leftScope=4))
        coverage = self.compare(keys)
        self.assertEqual(
            (coverage["subjectDays"], coverage["groups"]["outside"], coverage["targetHits"]), (1, 4, 1)
        )
        self.assertEqual(coverage["plans"][1]["missed"], [])
        actual = self.compare(keys, mode="actual")
        self.assertEqual(actual["missing"], [dict(date=DAY, plans=keys)])
        self.assertEqual((actual["subjectDays"], actual["targetHits"]), (0, 0))

        fixed = self.clone_plan(
            "固定", 0.7, dict(kind="fixed", source="自选", selectedAt=DAY, securityIds=IDS[:2])
        )
        with self.core.storage.transaction() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO observation_event_coverage VALUES (1,'2026-12-01T00:00:00.000Z')"
            )
        for method in ("coverage", "versions"):
            report = self.compare([fixed, keys[1]], comparison=method)
            self.assertEqual(report["groups"]["unknown"], 2)
            self.assertNotIn("leftScope", report["groups"])
            self.assertNotIn("outside", report["groups"])
            self.assertTrue(report["scopeWarnings"])

    def test_comparison_cannot_use_a_later_observation_cutoff_than_single_plan(self):
        from dailyscreen_plugin.monitoring import parameters

        keys = [self.plan["id"], self.clone_plan("放宽", 0.8)]
        with patch.object(parameters, "latest", return_value=DAY):
            with self.assertRaisesRegex(DomainError, "观察截止"):
                self.stats()
            for method in ("coverage", "versions"):
                with self.assertRaisesRegex(DomainError, "观察截止"):
                    self.compare(keys, comparison=method)

    def test_derivation_preserves_group_order_public_evidence_and_can_add_and_remove(self):
        original = self.template("缩量回踩", "andOr")
        a = dict(id="gate", name="甲", expr=["gte", ["read", "ratio"], 0.7])
        b = dict(id="low", name="乙", expr=["lt", ["read", "ratio"], 0.65])
        c = dict(id="high", name="丙", expr=["gte", ["read", "ratio"], 0.8])
        original["groups"] = [
            dict(id="first", name="甲", conditions=[a]),
            dict(id="second", name="乙或丙", mode="any", conditions=[b, c]),
            dict(id="off", name="暂停", paused=True, conditions=[dict(a, id="paused")]),
            dict(
                id="cut",
                name="排除",
                exclude=True,
                conditions=[dict(id="extreme", name="极端", expr=["gte", ["read", "ratio"], 2])],
            ),
        ]
        original["public"] = [dict(id="thin", name="低量", kind="state", expr=["test", "low"])]
        self.save(original)
        derived = dict(
            original, id="onlyB", name="仅保留乙", groups=[dict(id="second", name="乙", conditions=[b])]
        )
        request = dict(definition=derived, baseId=original["id"], baseVersion=1)
        preview = self.read("previewDefinition", **request)
        self.write("saveDefinition", **request, snapshot=preview["snapshot"])
        plans = [
            self.write(
                "savePlan",
                plan=dict(
                    name=d["name"] + "方案",
                    ruleId=d["id"],
                    ruleVersion=1,
                    scope=dict(kind="pool"),
                    enabled=True,
                ),
            )["plan"]["id"]
            for d in (original, derived)
        ]
        report = self.stats(view="conditions", ruleKey=plans[0])
        cursor, comparison = self.compare(plans, comparison="versions", paged=True)
        board = self.core.read(boards.BOARD, dict(ruleKey=plans[0], targetDate=DAY, slice="scope", version=1))
        self.assertEqual([r["id"] for r in report["conditions"]], ["gate", "low", "high", "extreme"])
        self.assertEqual([r["remaining"]["total"] for r in report["conditions"]], [3, 0, 1, 1])
        for row, single in zip(report["conditions"], board["funnel"], strict=True):
            for field in ("near", "passed", "remaining"):
                self.assertEqual(row[field]["total"], single[field])
        (state,) = report["public"]
        self.assertEqual((state["hit"]["total"], state["unknown"]["total"]), (1, 1))
        self.assertEqual(state["hit"]["total"], board["public"][0]["count"])
        self.assertEqual(comparison["groups"]["unknown"], 1)
        for key, sid in (("added", IDS[0]), ("removed", IDS[2])):
            (row,) = self.read("compare", cursor=cursor, group=key)["rows"]
            self.assertEqual(row["securityId"], sid)
            proofs = [
                self.read("compare", cursor=cursor, proof=row["index"], side=i)["items"][0] for i in range(2)
            ]
            self.assertEqual([p["matched"] for p in proofs], [key == "removed", key == "added"])
            self.assertIn("gate", proofs[0]["evidence"])
            self.assertEqual(set(proofs[1]["evidence"]), {"low"})

    def test_trial_rejects_unavailable_values(self):
        for args in (
            dict(adjust={"M": 6}),
            dict(adjust={"M": self.plan["params"]["M"]}),
            dict(adjust={"ratio": -1}),
            dict(adjust={"floor": 0}),
            dict(version=None, adjust={"ratio": 1}),
            dict(adjust={"unknown": 2}),
            dict(adjust={"enabled": False}),
        ):
            with self.subTest(args=args), self.assertRaises(DomainError):
                self.stats(view="conditions", **args)

    def test_fixed_decisions_and_explicit_observation_cutoff(self):
        early = self.stats(targetDate=DAY)
        mature = self.stats()
        self.assertEqual(early["performance"][5]["excluded"], {"未到期": 1})
        self.assertEqual(mature["performance"][5]["count"], 1)
        self.assertEqual(early["days"], mature["days"])
        self.assertEqual(self.stats(decisionEnd=TARGET, matureOnly=True)["start"], DAY)
        self.assertEqual(self.stats(start=DAY, decisionEnd=TARGET, matureOnly=True)["end"], DAY)
        self.assertEqual(
            self.stats(filters=dict(query="平安"))["performance"][5]["benchmark"],
            mature["performance"][5]["benchmark"],
        )
        with self.assertRaises(DomainError):
            self.stats(targetDate=DAY, decisionEnd=TARGET)

    def test_builtin_transition_respects_the_next_original_release_version(self):
        from dailyscreen_plugin.monitoring import board_statistics as stats

        for day in (DAY, "2026-11-09"):
            self.command(daily.RUN, dict(ruleKey="volumeMove", targetDate=day))
        with self.core.storage.transaction() as conn:
            conn.execute("""UPDATE daily_evaluations SET definition=json_set(definition,'$.version',2)
                            WHERE target_date='2026-11-09' AND rule_key='volumeMove'""")
        actual = self.stats(ruleKey="volumeMove", version=None)
        label = next(k for k in actual["groups"] if k.endswith("次日"))
        self.assertEqual(list(actual["groups"][label]), ["跨版不可比"])
        self.assertIn("2026-11-09 使用方案 v2", "".join(actual["warnings"]))
        replay = self.stats(ruleKey="volumeMove", version=1)
        self.assertNotIn("跨版不可比", replay["groups"][label])
        start = dict(stage=dict(value=1), age=dict(value=1))
        self.assertEqual(
            stats.repair_progress(start, 2, 10, [(1, stats.VERSION_CHANGE)]), ("跨版不可比", None)
        )

    def test_two_published_days_are_filtered_by_each_original_judgment(self):
        # 精确构造自定义信号，含仍符合、信号未知及历史只保留结论的情况。
        key = self.plan["id"]
        conn = self.core.storage.connection
        with self.core.storage.transaction() as tx:
            tx.execute("UPDATE plan_versions SET effective=? WHERE id=?", (DAY, key))
        for day, changed in (("2026-11-12", True), (TARGET, False)):
            self.command(daily.RUN, dict(ruleKey=key, targetDate=day))
            eid = conn.execute(
                "SELECT evaluation_id FROM daily_current WHERE rule_key=? AND target_date=?", (key, day)
            ).fetchone()[0]
            for n, sid in enumerate(IDS[:2]):
                raw = conn.execute(
                    "SELECT outcome FROM daily_outcomes WHERE evaluation_id=? AND security_id=?", (eid, sid)
                ).fetchone()[0]
                item = dict(
                    json.loads(raw),
                    matched=True,
                    changed=changed if not n else None,
                    priorMatch=not changed if not n else None,
                )
                if day == TARGET:
                    item.pop("tests", None)
                    item.pop("evidence", None)
                with self.core.storage.transaction() as tx:
                    tx.execute(
                        "UPDATE daily_outcomes SET outcome=? WHERE evaluation_id=? AND security_id=?",
                        (daily._json(item), eid, sid),
                    )
        args = dict(version=None, decisionEnd=TARGET, period=2)
        initial = conn.total_changes
        signals = self.stats(**args, list="changed", filters=dict(query=IDS[0]))
        matched = self.stats(**args, filters=dict(query=IDS[0]))
        self.assertEqual((signals["stocks"], len(signals["performance"][5]["samples"])), (1, 1))
        self.assertEqual(len(matched["performance"][5]["samples"]), 2)
        self.assertEqual(matched["days"][-1]["evaluationId"], eid)
        old = self.stats(**args, view="conditions", filters=dict(query=IDS[1]))
        self.assertEqual(old["evidenceGaps"], [dict(date=TARGET, version=1, count=1)])
        self.assertEqual(old["groups"]["uncertain"]["信号未知"], [0, 1])
        self.assertEqual(matched["groups"]["条件变化"], {"新进入": [0], "持续符合": [1]})
        self.assertEqual(old["groups"]["条件变化"], {"前值未知": [0, 1]})
        self.assertEqual(conn.total_changes, initial)

    def test_history_uses_only_the_current_release_for_each_day_and_pins_versions(self):
        key = self.plan["id"]
        with self.core.storage.transaction() as conn:
            conn.execute("UPDATE plan_versions SET effective=? WHERE id=?", (DAY, key))
        previous = "2026-11-12"
        self.command(daily.RUN, dict(ruleKey=key, targetDate=previous))
        self.command(daily.RUN, dict(ruleKey=key, targetDate=TARGET))
        old = self.core.read(boards.BOARD, dict(ruleKey=key, targetDate=TARGET))["meta"]["evaluationId"]
        self.write("savePlan", plan=dict(self.plan, params=self.plan["params"] | dict(ratio=0.8)))
        cursor, report = self.paged(version=None, period=2, decisionEnd=TARGET, view="conditions")
        active = report["days"][-1]["evaluationId"]
        self.assertNotEqual(old, active)
        self.assertEqual(
            [(e["plan"]["version"], e["dates"]) for e in report["versions"]], [(1, [previous]), (2, [TARGET])]
        )
        self.assertEqual([c["versions"] for c in report["conditions"] if c["id"] == "shrink"], [[1], [2]])
        ratio = next(c for c in report["columns"] if c["id"] == "read:ratio")
        self.assertTrue(ratio["numeric"])
        self.assertEqual(ratio["versions"], [1, 2])
        initial = self.core.storage.connection.total_changes
        archived = self.core.read(boards.BOARD, dict(ruleKey=key, targetDate=TARGET, evaluationId=old))
        self.assertEqual(archived["meta"]["version"], 1)
        row = self.stats(cursor=cursor, group=TARGET + ":subjects")["rows"][0]
        proof = self.stats(cursor=cursor, proof=row["index"])["before"]
        self.assertEqual((proof["meta"]["version"], proof["meta"]["evaluationId"]), (2, active))
        self.assertEqual(self.stats(version=None, decisionEnd=TARGET)["days"][0]["evaluationId"], active)
        self.assertEqual(self.core.storage.connection.total_changes, initial)

    def test_single_usable_reading_forms_one_quartile_boundary_even_on_python_311(self):
        table = reading_statistics.ReadingTable()
        table.data = {0: {"read:x": 1.5}, 1: {"read:x": None}}
        field = dict(id="read:x", name="数值", unit="倍")
        axis, bins = reading_statistics.axis(table, field, [0, 1], None)
        self.assertEqual((axis["bounds"], bins), ([1.5], {0: 1, 1: 2}))

    def test_snapshot_rechecks_input_before_replay_and_preserves_frozen_rows(self):
        cursor, result = self.paged(view="conditions", adjust=dict(ratio=0.8))
        group = result["trial"]["groups"]["added"]["group"]
        rows = self.stats(cursor=cursor, group=group)
        self.remove_bars(TARGET, [IDS[1]])
        self.assertEqual(rows, self.stats(cursor=cursor, group=group))
        with self.assertRaisesRegex(DomainError, "重新查询"):
            self.stats(cursor=cursor, proof=rows["rows"][0]["index"])
        self.assertTrue(self.stats(cursor=cursor, cancel=True)["cancelled"])
        with self.assertRaisesRegex(DomainError, "已释放"):
            self.stats(cursor=cursor, group=group)

    def test_breakdown_over_all_assessed_and_left_closed_boundaries(self):
        args = dict(view="conditions", breakdown=dict(x="read:ratio", y="read:prior"))
        cursor, result = self.paged(**args)
        grid = result["breakdown"]
        self.assertEqual(grid["x"]["bounds"], [0.7])
        self.assertEqual(grid["y"]["bounds"], [15])
        self.assertEqual([x["measure"]["total"] for x in grid["rows"]], [1, 3, 0])
        cell = grid["cells"][1][1]
        # 丁的前期涨幅恰等于 15%，归入右组，但没有通过严格大于 15% 的判断。
        self.assertEqual(cell["count"], 3)
        self.assertAlmostEqual(cell["median"], 0)
        page = self.stats(cursor=cursor, group=cell["group"])
        self.assertEqual({row["securityId"] for row in page["rows"]}, set(IDS[1:4]))
        self.assertEqual([c["remaining"]["total"] for c in result["conditions"]], [3, 3, 1])
        self.assertEqual(next(p for p in result["public"] if p["id"] == "waiting")["hit"]["total"], 2)
        single = self.stats(view="conditions", breakdown=dict(x="read:ratio", bounds=[0.8, 0.7, 0.8], y=""))
        self.assertNotIn("cells", single["breakdown"])
        rows = single["breakdown"]["rows"]
        self.assertEqual([r["measure"]["total"] for r in rows], [1, 2, 1, 0])
        self.assertEqual(rows[2]["measure"]["median"], 0)
        self.assertIsNone(rows[-1]["measure"]["median"])
        self.assertEqual(self.stats(breakdown=dict(x="read:base"))["breakdown"]["x"]["bounds"], [1000])
        with self.assertRaises(DomainError):
            self.stats(view="conditions", breakdown=dict(x="read:prior", bounds=["4"]))

    def test_split_by_eligible_dates_including_days_without_matches(self):
        def trial(n):
            return self.stats(view="conditions", period=n, adjust=dict(ratio=0.8))["trial"]

        self.assertEqual(trial(1)["segments"], [])
        full = trial(5)
        first, last = full["segments"]
        self.assertEqual((first["days"], last["days"]), (2, 3))
        self.assertLess(first["end"], last["start"])
        self.assertEqual(last["end"], DAY)
        for key, m in full["groups"].items():
            self.assertEqual(m["total"], sum(s["groups"][key]["total"] for s in full["segments"]))
        self.assertEqual(last["groups"]["added"]["total"], 1)
        extended = self.stats(period=10, decisionEnd=TARGET, view="conditions", adjust=dict(ratio=0.8))
        self.assertEqual(extended["trial"]["segments"][-1]["end"], DAY)
        for unit, n in (("day", 10), ("week", 2), ("month", 1)):
            report = self.stats(period=10, decisionEnd=TARGET, unit=unit)
            self.assertEqual(len(report["periods"]), n)
            self.assertEqual(
                sum(p["measure"]["count"] for p in report["periods"]), report["performance"][5]["count"]
            )

    def test_first_hits_require_complete_paths(self):
        result = self.stats(gain=6, drop=5)
        gain, drop = result["follow"]
        self.assertEqual(gain["medianDays"], 1)
        self.assertEqual(result["paths"][0]["touches"]["gain"]["date"], "2026-11-09")
        self.assertEqual(drop["rows"][0]["name"], "窗口内未达到")
        self.assertEqual(self.stats(targetDate=DAY)["follow"][0]["rows"][0]["name"], "未到期")
        self.remove_bars(TARGET, [IDS[0]])
        partial = self.stats(gain=5)
        self.assertEqual(partial["follow"][0]["rows"][0]["name"], "行情缺失")
        self.assertEqual(partial["paths"][0]["gapDate"], TARGET)
        bars = [builtin.Day("d" + str(i), v, 100) for i, v in enumerate((100, 110, 99, 112))]
        ref = dict(peak=1.12, low=1, peakDate="peak", lowDate="low", daysLeft=5)
        hits = follow_statistics.touches(bars, (10, 10), ref)
        self.assertEqual((hits["gain"]["days"], hits["drop"]["days"]), (1, 2))
        self.assertEqual(hits["recovery"]["status"], "新低重置")
        self.assertEqual(follow_statistics.touches(bars, (10, 10), dict(ref, low=0.9))["recovery"]["days"], 3)

    def test_comparability_follows_dependencies_and_actual_units(self):
        from copy import deepcopy
        from datetime import date

        key = self.plan["id"]
        part = boards.frame(self.core.storage, date.fromisoformat(DAY), self.clock.value, 1, only=key)[key]

        def compare(params, unit="倍", new_definition=False):
            table = reading_statistics.ReadingTable()
            table.collect(self.plan, part, DAY, {IDS[0]: 0})
            other = deepcopy(part)
            other["rows"][IDS[0]]["readings"]["ratio"]["unit"] = unit
            if new_definition:
                other["params"]["custom"]["definition"]["readings"][2]["expr"][2] = 2
            table.collect(
                dict(self.plan, version=2, params=self.plan["params"] | params), other, TARGET, {IDS[0]: 1}
            )
            return {c["id"]: c for c in table.columns()}

        self.assertTrue(compare(dict(ratio=0.8))["read:ratio"]["numeric"])
        for fields in (compare(dict(M=12)), compare({}, "元"), compare({}, new_definition=True)):
            self.assertIn("跨版", fields["read:ratio"]["reason"])
            self.assertTrue(fields["read:prior"]["numeric"])

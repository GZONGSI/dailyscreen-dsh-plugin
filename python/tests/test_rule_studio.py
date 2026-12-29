"""规则与指标创设，验证对象是公开的试算结果、准入和被方案采用的版本。"""

import json
from copy import deepcopy
from test_investment_hub import HubBase, TARGET, DomainError
from dailyscreen_plugin.monitoring import boards


class StudioBase(HubBase):
    def template(self, name, key):
        d = deepcopy(next(item for item in self.read()["templates"] if item["name"] == name))
        d.update(id=key)
        return d

    def save(self, d, version=0):
        payload = dict(definition=d, version=version, targetDate=TARGET)
        trial = self.read("previewDefinition", **payload)
        return self.write("saveDefinition", **payload, snapshot=trial["snapshot"])


class StudioTests(StudioBase):
    def test_builtin_rules_resolve_pinned_metric_outputs_and_parameter_bindings(self):
        from dailyscreen_plugin.monitoring import assembly, builtin, metric_catalog, rule_graphs
        from dailyscreen_plugin.monitoring.composition import Program

        programs = assembly.compile_rules(builtin.DEFAULTS)
        expected = {
            "volumeMove": {"priceChange", "windowVolume", "priceBreak"},
            "steadyRise": {"trendModel"},
            "drawdownRepair": {"priceCycle"},
        }
        for rule_id, metrics in expected.items():
            program = programs[rule_id]
            self.assertEqual(set(program.dependencies), {(key, 1) for key in metrics})
            for key in metrics:
                profile = self.read("metric", id=key, version=1)
                self.assertIn((rule_id, 1), {(r["id"], r["version"]) for r in profile["references"]})
        # 真实编译必须使用引用版本。替换隔离目录中的输出后，绑定的读数同步改变。
        archive = deepcopy(metric_catalog.BUILTIN_VERSIONS)
        definition = rule_graphs.BUILTIN["steadyRise"]
        archive["trendModel", 1]["readings"][0]["expr"] = ["return", "$n", 0]
        bound = Program(definition, {"days": 30}, archive)
        self.assertEqual(bound.readings["slopePct"].bars, 31)
        self.assertEqual(bound.readings["residualPct"].bars, 30)
        self.assertEqual(Program(definition, {"days": 300}).readings["slopePct"].bars, 300)
        del archive["trendModel", 1]
        with self.assertRaisesRegex(DomainError, "trendModel v1"):
            Program(definition, archive=archive)
        pullback = Program(self.template("缩量回踩", "linked"))
        self.assertEqual(set(pullback.dependencies), {("windowVolume", 1), ("priceChange", 1)})

    def test_fixed_member_without_events_respects_observation_coverage(self):
        with self.core.storage.transaction() as conn:
            conn.execute("INSERT OR REPLACE INTO observation_event_coverage VALUES (1, '2026-12-01T00:00:00.000Z')")
        d = self.template("缩量回踩", "membership")
        d["readings"].extend([
            dict(id="inGroup", name="观察成员", expr=["member", "watch"]),
            dict(id="joins", name="入组次数", expr=["occurrences", "joined", "watch"]),
        ])
        scope = dict(kind="fixed", source="名单", selectedAt=TARGET, securityIds=["600000.SH", "000001.SZ"])
        rows = self.read("previewDefinition", definition=d, scope=scope)["items"]
        self.assertEqual(len(rows), 2)
        for row in rows:
            for key in ("inGroup", "joins"):
                self.assertIsNone(row["readings"][key]["value"], row["securityId"])
                self.assertIn("历史不完整", row["readings"][key]["reason"])

    def test_formal_rule_rejects_unverifiable_inline_reading(self):
        d = self.template("缩量回踩", "undefinedRatio")
        d["readings"][-1]["expr"] = ["div", ["read", "recent"], ["sub", ["read", "base"], ["read", "base"]]]
        self.assertTrue(self.read("previewDefinition", definition=d, inline=True)["items"])
        with self.assertRaisesRegex(DomainError, "ratio.*准入"):
            self.save(d)

    def test_public_state_can_require_more_history_than_the_displayed_readings(self):
        from dailyscreen_plugin.monitoring import parameters as p

        rule = self.template("缩量回踩", "long_view")
        rule["public"].append(
            dict(id="longRise", name="长期上涨", kind="state", expr=["gt", ["return", 200, 0], 10])
        )
        self.save(rule)
        self.write(
            "savePlan",
            plan=dict(name="多周期", ruleId=rule["id"], ruleVersion=1, enabled=True, scope=dict(kind="pool")),
        )
        with self.core.storage.transaction(read_only=True) as conn:
            # 200 日涨幅需要 201 根，进入判断还要能回看昨日。
            self.assertGreaterEqual(p.lookback(conn, exclude=set(p.DEFAULTS)), 202)

    def test_studio_evaluation_error_isolated_from_other_daily_plans(self):
        from unittest.mock import patch
        from dailyscreen_plugin.monitoring import daily
        from dailyscreen_plugin.monitoring.composition import Evaluation

        self.save(self.template("缩量回踩", "fragile"))
        plan = self.write(
            "savePlan",
            plan=dict(
                name="测试异常", ruleId="fragile", ruleVersion=1, enabled=True, scope=dict(kind="pool")
            ),
        )
        key = plan["plan"]["id"]
        saved = plan["evaluations"][0]["evaluationId"]
        original = Evaluation.result

        def fail_one(instance, *args, **kwargs):
            if instance.program.d["id"] == "fragile":
                raise DomainError("invalid-input", "数值超出范围")
            return original(instance, *args, **kwargs)

        with patch.object(Evaluation, "result", fail_one):
            batch = self.command(daily.RUN, dict(targetDate=TARGET))
            with self.assertRaisesRegex(DomainError, "数值超出范围"):
                self.read("previewRun", ruleKey=key, targetDate=TARGET)
        self.assertIn("数值超出范围", batch["errors"][key])
        self.assertIn("steadyRise", [r["ruleKey"] for r in batch["evaluations"]])
        self.assertEqual(self.core.read(boards.BOARD, dict(ruleKey=key))["meta"]["evaluationId"], saved)

    def test_pullback_binds_all_windows_and_distinguishes_unknown_from_waiting(self):
        draft = self.template("缩量回踩", "pull")
        preview = self.read("previewDefinition", definition=draft, targetDate=TARGET)
        self.assertEqual(preview["minBars"], 24)
        self.assertEqual(len(preview["bindings"]["N"]), 4)
        self.assertEqual(preview["subjects"], 2)
        self.assertEqual(preview["matched"], 0)
        self.assertEqual(preview["items"][0]["public"]["waiting"], False)
        self.assertEqual(preview["items"][0]["public"]["enteredWaiting"], False)
        self.assertEqual(preview["items"][0]["readings"]["prior"]["end"], "2026-11-10")
        draft["params"]["N"]["default"] = 2
        trial = self.read("previewDefinition", definition=draft, targetDate=TARGET)
        values = trial["items"][0]["readings"]
        self.assertEqual(values["prior"]["end"], "2026-11-11")
        self.assertEqual(values["pullback"]["start"], "2026-11-11")
        self.assertEqual(values["recent"]["start"], "2026-11-12")
        self.assertEqual(values["base"]["end"], "2026-11-11")
        self.assertEqual(self.save(draft)["version"], 1)
        self.assertEqual(len(self.read()["plans"]), 3)
        plan = self.write(
            "savePlan",
            plan=dict(
                name="短线",
                ruleId="pull",
                ruleVersion=1,
                enabled=True,
                params={"N": 3},
                scope=dict(kind="pool"),
            ),
        )["plan"]
        evaluation = self.core.read(boards.BOARD, dict(ruleKey=plan["id"]))
        self.assertEqual(evaluation["counts"][plan["id"]]["subjects"], 2)
        self.assertEqual(evaluation["meta"]["params"]["N"], 3)
        self.assertEqual(next(r for r in self.read()["rules"] if r["id"] == "pull")["params"]["N"], 2)
        with self.assertRaisesRegex(DomainError, "上下限"):
            self.write("savePlan", plan=dict(plan, params=dict(plan["params"], floor=-1)))

    def test_business_dates_use_original_event_and_next_trading_day(self):
        from test_monitoring_service import beijing

        self.clock.value = beijing("2026-11-07T18:00:00")
        self.import_codes(["000001"])
        self.dismiss("000001.SZ")
        self.observe("600519.SH")
        self.clock.value = beijing("2026-11-13T18:00:00")
        d = self.template("缩量回踩", "origin")
        d["readings"].extend(
            [
                dict(id="picked", name="入选后", expr=["since", "selected", ""]),
                dict(id="dismiss", name="搁置后", expr=["since", "dismissed", ""]),
                dict(
                    id="join",
                    name="入组价",
                    expr=["at", "joined", self.default_group()["groupId"], ["close"]],
                ),
                dict(id="fixed", name="指定日", expr=["at", "date", "2026-11-08", ["close"]]),
                dict(id="times", name="入选天数", expr=["occurrences", "selected", ""]),
            ]
        )
        earlier = self.read("previewDefinition", definition=d, targetDate="2026-11-06")["items"]
        self.assertEqual(earlier[0]["readings"]["times"]["value"], 1)
        self.assertIsNone(earlier[1]["readings"]["join"]["value"])
        a, b = self.read("previewDefinition", definition=d)["items"]
        self.assertEqual(a["readings"]["times"]["value"], 2)
        self.assertEqual(a["readings"]["picked"]["eventDate"], "2026-11-07")
        self.assertEqual(a["readings"]["dismiss"]["start"], "2026-11-09")
        self.assertEqual(a["readings"]["fixed"]["start"], "2026-11-09")
        self.assertEqual(b["readings"]["join"]["start"], "2026-11-09")
        self.assertIsNone(a["readings"]["join"]["value"])
        self.remove_bars("2026-11-11", ["000001.SZ"])
        row = self.read("previewDefinition", definition=d)["items"][0]
        self.assertIn("2026-11-11", row["readings"]["picked"]["reason"])
        self.assertIsNone(row["readings"]["picked"]["value"])

    def test_group_history_is_not_price_streak_and_disabled_conditions_are_not_all_hits(self):
        d = self.template("缩量回踩", "history")
        d["groups"] = [
            dict(
                id="green",
                name="平盘或上涨",
                conditions=[
                    dict(id="notDown", name="未跌", expr=["gte", ["return", 1, 0], 0]),
                    dict(id="ignored", name="暂停", expr=["gt", ["close"], 999], paused=True),
                ],
            ),
            dict(id="empty", name="未配置", conditions=[]),
            dict(
                id="cut",
                name="排除放量",
                exclude=True,
                conditions=[dict(id="large", name="放量", expr=["gt", ["lots"], 2000])],
            ),
        ]
        d["readings"] += [
            dict(id="time", name="连续未跌", expr=["streak", ["group", "green"], 5]),
            dict(id="times", name="成立次数", expr=["count", ["group", "green"], 4]),
            dict(id="last", name="最近上涨日", expr=["lastDate", ["gt", ["return", 1, 0], 0], 5]),
            dict(
                id="reference", name="最近上涨价", expr=["onLast", ["gt", ["return", 1, 0], 0], ["close"], 5]
            ),
            dict(id="priorMin", name="此前最低", expr=["shift", ["min", ["close"], 3], 1]),
            dict(
                id="category", name="方向", expr=["if", ["gt", ["close"], 20], ["text", "高"], ["text", "低"]]
            ),
        ]
        d["public"] = [dict(id="long", name="连续两日", kind="state", expr=["gte", ["read", "time"], 2])]
        a, b = self.read("previewDefinition", definition=d)["items"]
        self.assertTrue(a["matched"])
        self.assertFalse(b["matched"])
        self.assertEqual(b["readings"]["time"]["value"], 5)
        self.assertEqual(b["readings"]["times"]["value"], 4)
        self.assertEqual(b["readings"]["last"]["value"], TARGET)
        self.assertEqual(b["readings"]["reference"]["value"], 21.3)
        self.assertEqual(b["readings"]["priorMin"]["value"], 20)
        self.assertEqual(b["readings"]["category"]["value"], "高")
        d["groups"][0]["paused"] = d["groups"][2]["paused"] = True
        self.assertIsNone(self.read("previewDefinition", definition=d)["items"][0]["matched"])
        self.save(d)
        with self.assertRaisesRegex(DomainError, "有效入选"):
            self.write(
                "savePlan",
                plan=dict(
                    name="无筛选", ruleId="history", ruleVersion=1, enabled=True, scope={"kind": "pool"}
                ),
            )
        d["readings"][0]["expr"] = ["read", "prior"]
        with self.assertRaisesRegex(DomainError, "循环"):
            self.read("previewDefinition", definition=d, version=1)
        d["readings"][0]["expr"] = ["volume", "$ratio", 0]
        with self.assertRaisesRegex(DomainError, "单位"):
            self.read("previewDefinition", definition=d, version=1)

    def test_verified_metric_has_multiple_outputs_and_only_explicit_versions_are_adopted(self):
        d = dict(
            id="interval",
            name="区间特征",
            kind="metric",
            meaning="上涨多少，是否突破",
            limits="前复权收盘，不能跨越停牌",
            params={"n": dict(default=3, label="周期", unit="交易日", min=1, max=60, open=True)},
            readings=[
                dict(id="change", name="涨幅", expr=["return", "$n", 0]),
                dict(id="up", name="是否上涨", expr=["gt", ["read", "change"], 0]),
                dict(id="type", name="分类", expr=["if", ["read", "up"], ["text", "涨"], ["text", "未涨"]]),
            ],
        )
        trial = self.read("previewDefinition", definition=d)
        self.assertEqual(trial["units"], dict(change="%", up="是/否", type="分类"))
        self.assertGreater(trial["admission"]["samples"], 0)
        self.save(d)
        subset = self.core.read("stats.pool-review", dict(
            research=True, metrics=[dict(id="interval", version=1, output="up")],
            where=[dict(field="interval.up", op="eq", value=True)], fields=["interval.up"],
        ))
        self.assertEqual(subset["ranked"], 2)
        self.assertTrue(all(r["interval.up"] for r in subset["highlights"]))
        draft = self.template("缩量回踩", "again")
        draft["readings"][1]["expr"] = ["ref", "interval", 1, "change", dict(n="$N")]
        draft["readings"].append(
            dict(id="flag", name="临时布尔读数", expr=["ref", "interval", 1, "up", dict(n="$N")])
        )
        self.save(draft)
        catalog = self.read()
        self.assertEqual([m["id"] for m in catalog["metrics"] if m["kind"] == "studio"], ["interval"])
        profile = self.read("metric", id="interval", version=1, targetDate=TARGET, securityId="600519.SH")
        self.assertEqual(profile["references"][0]["id"], "again")
        self.assertEqual(profile["distribution"]["change"]["count"], 2)
        self.assertEqual(profile["stock"]["readings"]["type"]["value"], "涨")
        self.assertEqual(profile["stock"]["readings"]["change"]["start"], "2026-11-10")
        altered = dict(
            d, readings=[dict(id="change", name="涨幅", expr=["ref", "interval", 1, "change", {}])]
        )
        with self.assertRaisesRegex(DomainError, "循环"):
            self.read("previewDefinition", definition=altered, version=1)
        with self.assertRaisesRegex(DomainError, "不支持"):
            self.read(
                "previewDefinition",
                definition=dict(d, readings=[dict(id="f", name="任意", expr=["exec", "bad"])]),
                version=1,
            )

    def test_metric_bank_search_metadata_and_pinned_trial(self):
        catalog = self.read()
        builtin = next(m for m in catalog["metrics"] if m["name"] == "区间回撤与反弹")
        self.assertEqual(builtin["kind"], "builtin")
        self.assertIn("调整有多深", builtin["definition"]["keywords"])
        self.assertEqual(builtin["minBars"], 20)
        detail = self.read("metric", id=builtin["id"], version=1, params={"n": 3}, targetDate=TARGET)
        self.assertEqual(detail["distribution"]["drawdown"]["missing"], 0)
        values = detail["stock"]["readings"]
        self.assertGreaterEqual(values["drawdown"]["value"], 0)
        self.assertLessEqual(values["fromHigh"]["value"], 0)
        self.assertEqual(values["fromLow"]["start"], "2026-11-11")
        with self.assertRaisesRegex(DomainError, "派生"):
            self.save(builtin["definition"])
        d = self.template("缩量回踩", "measure")
        d["readings"][1]["expr"] = ["ref", builtin["id"], 1, "fromHigh", dict(n="$N")]
        self.save(d)
        self.assertEqual(self.read("metric", id=builtin["id"], version=1)["references"][0]["id"], "measure")
        d["readings"][1]["expr"] = ["return", "$N", 0]
        trial = self.read("previewDefinition", version=1, definition=d)
        self.assertIn("回踩幅度", trial["changes"])
        self.assertIn("diff", trial)
        self.assertEqual(trial["diff"]["added"], [])
        self.assertEqual(self.read()["plans"], catalog["plans"])

    def test_validation_blocks_broken_outputs_and_checks_time_and_dependent_parameters(self):
        d = self.template("缩量回踩", "bindings")
        d["readings"] = d["readings"][1:]
        with self.assertRaisesRegex(DomainError, "前期上涨.*prior"):
            self.read("previewDefinition", definition=d)
        metric = dict(
            id="bad",
            kind="metric",
            name="坏读数",
            limits="测试",
            meaning="能否通过准入",
            readings=[dict(id="r", name="比值", expr=["div", ["close"], 0])],
        )
        with self.assertRaisesRegex(DomainError, "准入|分母"):
            self.save(metric)
        metric["readings"][0]["expr"] = ["matched"]
        with self.assertRaisesRegex(DomainError, "指标"):
            self.save(metric)
        metric["readings"][0]["expr"] = ["shift", ["close"], -1]
        with self.assertRaisesRegex(DomainError, "窗口"):
            self.save(metric)
        self.assertFalse([m for m in self.read()["metrics"] if m["id"] == "bad"])

    def test_each_builtin_metric_exposes_a_readable_profile_and_rule_is_rebuilt_from_blank(self):
        catalog = self.read()
        for m in catalog["metrics"]:
            if m["kind"] != "builtin":
                continue
            with self.subTest(metric=m["id"]):
                profile = self.read("metric", id=m["id"], version=m["version"])
                self.assertGreater(profile["report"]["admission"]["samples"], 0)
                self.assertTrue(profile["distribution"])
        for r in catalog["rules"]:
            if r["kind"] != "builtin":
                continue
            with self.subTest(rule=r["id"]):
                definition = dict(r["definition"], id="study" + r["id"], name="空白重组" + r["name"])
                self.save(definition)
                p = self.write(
                    "savePlan",
                    plan=dict(
                        name=definition["name"],
                        ruleId=definition["id"],
                        ruleVersion=1,
                        enabled=True,
                        scope=dict(kind="pool"),
                    ),
                )["plan"]
                board = self.core.read(boards.BOARD, dict(ruleKey=p["id"]))
                self.assertEqual(board["counts"][p["id"]]["subjects"], 2)
                self.assertEqual(board["custom"]["definition"]["name"], definition["name"])
                self.assertEqual(
                    board["counts"][p["id"]]["matched"],
                    self.read("inspectRule", id=r["id"], version=1)["matched"],
                )

    def test_equal_daily_capacity_only_counts_known_returns_and_preserves_drilldowns(self):
        from test_monitoring_service import beijing
        from dailyscreen_plugin.monitoring import daily

        d = self.template("缩量回踩", "byPrice")
        d["groups"] = [
            dict(
                id="g", name="可计算", conditions=[dict(id="price", name="有价格", expr=["gt", ["close"], 0])]
            )
        ]
        d["readings"] = [dict(id="price", name="价格", expr=["close"])]
        d["display"].update(columns=["price"], sort="price", direction="desc")
        d["public"] = []
        self.save(d)
        d["display"]["direction"] = "asc"
        self.save(dict(d, id="other"))
        self.clock.value = beijing("2026-11-11T18:00:00")
        keys = []
        for key in ("byPrice", "other"):
            keys.append(
                self.write(
                    "savePlan",
                    plan=dict(name=key, ruleId=key, ruleVersion=1, enabled=True, scope=dict(kind="pool")),
                )["plan"]["id"]
            )
        for day in ("2026-11-12", TARGET):
            self.clock.value = beijing(day + "T18:00:00")
            self.command(daily.RUN, dict(targetDate=day))
        q = dict(
            planIds=keys, start="2026-11-11", targetDate=TARGET, capacity=1, horizon=1, gain=1, list="matched"
        )
        result = self.read("compare", **q)
        self.assertEqual(result["mode"], "actual")
        self.assertEqual(result["subjectDays"], 6)
        by_id = {r["id"]: r for r in result["plans"]}
        for report in by_id.values():
            self.assertEqual(report["matched"], 6)
            self.assertEqual(report["changed"], 0)
            self.assertEqual(len(report["selected"]), 3)
            self.assertEqual(report["performance"]["count"], 2)
            self.assertEqual(report["performance"]["excluded"], {"未到期": 1})
            self.assertTrue(all(r["evaluationId"] for r in report["selected"]))
        self.assertEqual(len(by_id[keys[0]]["missed"]), 1)
        self.assertEqual(by_id[keys[0]]["missed"][0]["securityId"], "600519.SH")
        self.assertEqual(by_id[keys[0]]["missed"][0]["reason"], "超出阅读名额")
        self.assertFalse(by_id[keys[1]]["missed"])
        self.assertEqual(result["repeated"], 0)
        duplicate = self.read("compare", **dict(q, capacity=2, mode="replay"))
        self.assertEqual(duplicate["repeated"], 6)
        self.assertEqual(duplicate["securities"], 2)
        self.assertEqual(duplicate["mode"], "replay")
        self.assertFalse(duplicate["plans"][0]["selected"][0].get("evaluationId"))

        # 只分批读明细，不改变名额、顺序、缺口、版本或发布依据。
        for options, expected in ((q, result), (dict(q, capacity=2, mode="replay"), duplicate)):
            page = self.read("compare", **options, paged=True)
            token = page["cursor"]
            while "progress" in page:
                page = self.read("compare", cursor=token)
            view = json.loads(page["chunk"])
            for plan in view["plans"]:
                for name in ("selected", "missed"):
                    part = plan[name]
                    offset = part["offset"]
                    indices = list(range(offset, offset + part["length"]))
                    plan[name] = self.read("compare", cursor=token, indices=indices)["rows"]
            self.assertEqual(view, expected)
            with self.assertRaisesRegex(DomainError, "样本"):
                self.read("compare", cursor=token, indices=[0] * 51)
            self.assertTrue(self.read("compare", cursor=token, cancel=True)["cancelled"])
            with self.assertRaisesRegex(DomainError, "已释放"):
                self.read("compare", cursor=token, indices=[0])


class VersionedSources(StudioBase):
    def test_derivation_names_the_saved_version_and_checks_its_identity(self):
        d = self.template("缩量回踩", "source")
        self.save(d)
        draft = dict(d, id="side", name="派生对照")
        request = dict(definition=draft, baseId="source", baseVersion=1)
        trial = self.read("previewDefinition", **request)
        with self.assertRaisesRegex(DomainError, "版本|依据|来源|核对"):
            self.write("saveDefinition", **dict(request, baseId="steadyRise"), snapshot=trial["snapshot"])
        self.write("saveDefinition", **request, snapshot=trial["snapshot"])
        self.restart()
        derived = next(i for i in self.read()["rules"] if i["id"] == "side")["definition"]
        self.assertEqual(derived["origin"], dict(id="source", version=1, name=d["name"]))
        with self.assertRaisesRegex(DomainError, "来源|类型"):
            self.read("previewDefinition", definition=dict(d, id="other"), baseId="trendModel", baseVersion=1)

    def test_legacy_examples_can_be_inspected_and_derived_without_changing_the_original(self):
        from test_creation import submit
        from dailyscreen_plugin.monitoring import creation

        for index, row in enumerate(self.core.read(creation.READ)["examples"]):
            submit(self.core, dict(definition=row, op="enable"), "legacy-" + str(index))
            key = row["id"]
            migrated = next(r for r in self.read()["rules"] if r["id"] == key)
            d = migrated["definition"]
            self.assertEqual(d.get("kind"), "rule")
            detail = self.read("inspectRule", id=key, version=1, params=migrated["params"])
            draft = dict(d, id="copy" + str(index), name="独立方法")
            request = dict(definition=draft, baseId=key, baseVersion=1)
            preview = self.read("previewDefinition", **request)
            self.assertFalse(preview["diff"]["added"] or preview["diff"]["removed"])
            self.assertEqual(detail["matched"], preview["matched"])
            self.write("saveDefinition", snapshot=preview["snapshot"], **request)
            self.assertEqual(next(p for p in self.read()["plans"] if p["id"] == key)["version"], 1)
        rules = self.read()["rules"]
        smooth = next(r for r in rules if r["id"] == "smooth")["definition"]
        self.assertIn("slopePct", smooth["params"])

    def test_validate_public_ids_and_malformed_options_before_they_block_a_catalog(self):
        d = self.template("缩量回踩", "guarded")
        for change in [
            dict(constraints=None),
            dict(public=[dict(d["public"][0], id="changed")]),
            dict(display=dict(d["display"], columns=[{}])),
            dict(groups=[dict(d["groups"][0], paused="false")]),
        ]:
            with self.subTest(change=change), self.assertRaises(DomainError):
                self.read("previewDefinition", definition=dict(d, **change))
        self.assertEqual(len(self.read()["rules"]), 3)

    def test_removing_a_subscribed_public_item_needs_an_explicit_rebinding(self):
        d = self.template("缩量回踩", "choice")
        self.save(d)
        plan = self.write(
            "savePlan",
            plan=dict(name="提醒", scope=dict(kind="pool"), enabled=True, ruleId="choice", ruleVersion=1),
        )["plan"]
        self.write("preferences", id=plan["id"], events=["enteredWaiting"])
        self.save(dict(d, public=[]), 1)
        with self.assertRaisesRegex(DomainError, "提醒|订阅|关注"):
            self.read("previewPlan", plan=dict(plan, ruleVersion=2))
        self.assertIn(plan, self.read()["plans"])

    def test_inspection_of_original_result_keeps_members_parameters_and_prices_after_correction(self):
        d = self.template("缩量回踩", "kept")
        self.save(d)
        sid = "000001.SZ"
        scope = dict(kind="fixed", securityIds=[sid], selectedAt=TARGET, source="手选")
        receipt = self.write(
            "savePlan",
            plan=dict(name="单股", scope=scope, params=dict(N=2), enabled=True, ruleId="kept", ruleVersion=1),
        )
        eid = receipt["evaluations"][0]["evaluationId"]
        data = dict(id="kept", version=1, evaluationId=eid, targetDate=TARGET)
        original = self.read("inspectRule", **data)
        self.assertEqual(original["subjects"], 1)
        self.assertEqual(original["plan"]["params"]["N"], 2)
        self.assertEqual(original["items"][0]["readings"]["pullback"]["start"], "2026-11-11")
        self.remove_bars(TARGET, [sid])
        self.assertEqual(self.read("inspectRule", **data), original)
        self.assertNotEqual(self.read("inspectRule", id="kept", version=1)["items"], original["items"])
        with self.assertRaisesRegex(DomainError, "原发布|版本"):
            self.read("inspectRule", **dict(data, id="steadyRise"))
        with self.assertRaisesRegex(DomainError, "原发布|范围"):
            self.read("inspectRule", **data, scope=scope)

    def test_long_window_uses_a_labelled_boundary_sample_not_future_prices(self):
        d = dict(
            kind="metric",
            id="yearMove",
            name="长周期变化",
            meaning="近三百日变化",
            limits="需要完整行情",
            params={},
            readings=[dict(id="value", name="涨幅", expr=["return", 300, 0])],
        )
        proof = self.read("previewDefinition", definition=d)
        self.assertEqual(proof["minBars"], 301)
        self.assertEqual(proof["admission"]["retained"]["value"], 0)
        self.assertGreater(proof["admission"]["boundary"]["value"], 0)
        self.assertTrue(all(row["readings"]["value"]["value"] is None for row in proof["items"]))
        self.save(d)

    def test_public_business_indicator_accepts_specific_group_and_time(self):
        gid = self.default_group()["groupId"]
        d = dict(
            kind="metric",
            id="watched",
            name="上次进组价",
            meaning="进组之后怎样",
            limits="需有进组历史",
            params={},
            readings=[dict(id="price", name="进组收盘", expr=["at", "joined", gid, ["close"]])],
        )
        self.assertEqual(self.save(d)["version"], 1)
        report = self.read("metric", id=d["id"], version=1, securityId="000001.SZ")
        self.assertIsNone(report["stock"]["readings"]["price"]["value"])

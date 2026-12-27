"""A15/A16 通过工坊的影响核对与整批命令验证，不写测试专用版本表。"""

from copy import deepcopy
from test_rule_studio import StudioBase, TARGET, boards, DomainError
from test_tracking import A, B


def metric(key, expr):
    return dict(
        kind="metric",
        id=key,
        name=key,
        meaning="区间变化",
        limits="使用收盘价",
        params={},
        readings=[dict(id="change", name="涨幅", expr=expr)],
    )


class SelectiveTests(StudioBase):
    def two_plans(self, indirect=False):
        self.m = metric("interval", ["return", 1, 0])
        self.save(self.m)
        ref = ["ref", "interval", 1, "change", {}]
        if indirect:
            self.save(metric("nested", ref))
            ref = ["ref", "nested", 1, "change", {}]
        d = self.template("缩量回踩", "selected")
        d["readings"][1]["expr"] = ref
        d["params"]["extra"] = dict(label="额外门槛", unit="倍", default=5)
        d["groups"] = [
            dict(
                id="short",
                name="短线",
                conditions=[dict(id="up", name="近期有涨幅", expr=["gt", ["read", "pullback"], 0])],
            )
        ]
        d["public"] = [dict(id="alert", name="提醒", kind="event", expr=["enter", ["matched"]])]
        self.rule = d
        self.save(d)
        stage = dict(name="等涨幅", days=2, lock=dict(kind="none"), confirm=dict(kind="output", id="alert"))
        common = dict(
            ruleId=d["id"],
            ruleVersion=1,
            scope=dict(kind="pool"),
            params=dict(N=4, extra=7),
            goal="等突破",
            stages=[stage],
            schedule="close",
        )
        self.a = self.write("savePlan", plan=dict(common, name="甲", enabled=True))["plan"]
        self.b = self.write(
            "savePlan",
            plan=dict(
                common,
                name="乙",
                enabled=False,
                trigger=dict(kind="output", id="alert"),
                stages=[dict(stage, ruleId=d["id"], ruleVersion=1)],
            ),
        )["plan"]
        self.write("preferences", id=self.b["id"], events=["alert"])
        self.ids = [self.a["id"], self.b["id"]]

    def impact(self, ids, **data):
        return self.read("previewUpgrade", planIds=ids, **data)

    def test_selective_transitive_upgrade_reuses_dependencies_preserves_active_rounds(self):
        self.two_plans(indirect=True)
        first = self.core.read(boards.BOARD, dict(ruleKey=self.a["id"]))
        d = dict(
            source="方案结果",
            planId=self.a["id"],
            planVersion=1,
            goal="尚在等待",
            securityIds=[A, B],
            start=TARGET,
            stages=self.a["stages"],
        )
        bid = self.write("startTrack", track=d, snapshot=self.read("previewTrack", track=d)["snapshot"])[
            "batchId"
        ]
        before = self.read("tracking", batchId=bid)
        updated = metric("interval", ["return", 2, 0])
        impact = self.read("previewDefinition", definition=updated, version=1)["impacted"]
        self.assertTrue({"甲", "乙"}.issubset(impact), impact)
        self.save(updated, 1)
        req = dict(id="interval", version=2)
        overview = self.impact([], **req)
        self.assertEqual({r["before"]["id"] for r in overview["items"]}, set(self.ids))
        self.assertIn("nested", str(overview["items"][0]["links"]))
        self.assertIn("第 1 段", str(overview["items"]))
        self.assertIn("diff", overview["items"][0])
        self.assertIn(self.a, self.read()["plans"])
        for pid in self.ids:
            check = self.impact([pid], **req)
            result = self.write("upgrade", planIds=[pid], snapshot=check["snapshot"], **req)
            self.assertEqual(len(result["plans"]), 1)
            actual = result["plans"][0]
            self.assertEqual(actual["ruleVersion"], 2)
            self.assertEqual(actual["params"]["N"], 4)
            self.assertEqual(actual["enabled"], pid == self.a["id"])
            self.assertEqual(len(result["evaluations"]), int(actual["enabled"]))
            if pid == self.a["id"]:
                self.assertIn(self.b, self.read()["plans"])
                self.assertEqual(self.read("tracking", batchId=bid), before)
                now = self.core.read(boards.BOARD, dict(ruleKey=pid))
                self.assertEqual(now["meta"]["version"], 2)
                replay = self.core.read(boards.BOARD, dict(ruleKey=pid, version=2))
                self.assertEqual(now["counts"][pid], replay["counts"][pid])
                self.assertEqual(
                    [(r["securityId"], r["matched"], r["changed"]) for r in now["items"]],
                    [(r["securityId"], r["matched"], r["changed"]) for r in replay["items"]],
                )
                old = self.core.read(
                    boards.BOARD, dict(ruleKey=pid, evaluationId=first["meta"]["evaluationId"])
                )
                self.assertEqual(old["items"], first["items"])
            else:
                self.assertEqual(actual["stages"][0]["ruleVersion"], 2)
        self.assertEqual(self.impact([], **req)["items"], [])
        self.assertEqual(len([r for r in self.read()["rules"] if r["id"] == "selected"]), 2)

    def test_removed_output_changed_unit_require_remap_and_atomic_version_check(self):
        self.two_plans()
        d = deepcopy(self.rule)
        d["public"][0]["id"] = "newAlert"
        d["params"]["extra"].update(unit="%", default=2)
        self.save(d, 1)
        args = dict(id="selected", version=2, planIds=self.ids)
        trial = self.read("previewUpgrade", **args)
        text = str(trial["items"])
        for label in ("额外门槛", "自动发起", "今日关注", "第 1 段", "确认"):
            self.assertIn(label, text)
        with self.assertRaisesRegex(DomainError, "改绑"):
            self.write("upgrade", snapshot=trial["snapshot"], **args)
        bindings = {
            r["before"]["id"]: {
                issue["path"]: ("newAlert" if issue["kind"] == "output" else "#default")
                for issue in r["issues"]
            }
            for r in trial["items"]
        }
        args["bindings"] = bindings
        resolved = self.read("previewUpgrade", **args)
        self.assertFalse(any(r["issues"] for r in resolved["items"]))
        self.write("savePlan", plan=dict(self.b, name="乙改名"))
        with self.assertRaisesRegex(DomainError, "变化"):
            self.write("upgrade", snapshot=resolved["snapshot"], **args)
        self.assertIn(self.a, self.read()["plans"])
        snapshot = self.read("previewUpgrade", **args)["snapshot"]
        self.write("upgrade", snapshot=snapshot, **args)
        self.restart()
        c = self.read()
        upgraded = [p for p in c["plans"] if p["id"] in self.ids]
        self.assertEqual([p["params"]["extra"] for p in upgraded], [2, 2])
        self.assertTrue(all(p["stages"][0]["confirm"]["id"] == "newAlert" for p in upgraded))
        self.assertEqual(c["preferences"][self.b["id"]]["events"], ["newAlert"])

    def test_narrower_window_checks_nested_rule_defaults_and_bound_plan_values(self):
        window = metric("window", ["return", "$n", 0])
        window["params"] = dict(n=dict(label="窗口", unit="交易日", min=1, max=30, default=5))
        self.save(window)
        wrapper = metric("wrapper", ["ref", "window", 1, "change", {"n": "$days"}])
        wrapper["params"] = dict(days=dict(label="天数", unit="交易日", default=5))
        self.save(wrapper)
        rule = self.template("缩量回踩", "bound")
        rule["params"]["P"]["default"] = 5
        rule["readings"][0]["expr"] = ["ref", "wrapper", 1, "change", {"days": "$P"}]
        self.save(rule)
        draft = dict(name="按方案绑定", ruleId="bound", ruleVersion=1, scope=dict(kind="pool"))
        plan = self.write("savePlan", plan=dict(draft, params=dict(P=20)))["plan"]
        other = self.write("savePlan", plan=draft)["plan"]
        window["params"]["n"]["max"] = 10
        self.save(window, 1)
        args = dict(id="window", version=2, planIds=[plan["id"]])
        items = {r["before"]["id"]: r for r in self.read("previewUpgrade", **args)["items"]}
        self.assertFalse(items[other["id"]]["issues"])
        issue, = items[plan["id"]]["issues"]
        self.assertIn("#default", issue["choices"])
        self.assertIn("20", issue["detail"])
        args["bindings"] = {plan["id"]: {issue["path"]: "#default"}}
        trial = self.read("previewUpgrade", **args)
        self.write("upgrade", snapshot=trial["snapshot"], **args)
        self.assertIn(other, self.read()["plans"])
        new = next(m for m in self.read()["metrics"] if m["id"] == "wrapper" and m["version"] == 2)
        self.assertEqual(new["definition"]["readings"][0]["expr"], ["ref", "window", 2, "change", {}])

    def test_metric_removed_output_can_be_mapped_to_compatible_reading(self):
        self.two_plans()
        new = metric("interval", ["return", 2, 0])
        new["readings"][0]["id"] = "other"
        self.save(new, 1)
        args = dict(id="interval", version=2, planIds=[self.a["id"]])
        trial = self.read("previewUpgrade", **args)
        issue = next(r for r in trial["items"] if r["before"]["id"] == self.a["id"])["issues"][0]
        self.assertEqual(issue["kind"], "reading")
        args["bindings"] = {self.a["id"]: {issue["path"]: "other"}}
        trial = self.read("previewUpgrade", **args)
        self.write("upgrade", snapshot=trial["snapshot"], **args)
        self.assertIn(self.b, self.read()["plans"])
        new_rule = next(r for r in self.read()["rules"] if r["id"] == "selected" and r["version"] == 2)
        self.assertEqual(new_rule["definition"]["readings"][1]["expr"], ["ref", "interval", 2, "other", {}])

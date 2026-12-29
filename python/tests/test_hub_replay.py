"""A2～A7 等使用同一份不随插件分发的候选样本。"""

from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from uuid import uuid4

from test_monitoring_service import Clock, beijing
from test_investment_hub import READ, WRITE
from dailyscreen_plugin.core import Core
from dailyscreen_plugin.monitoring import daily
from hub_sample import SAMPLE, sample, seed


@unittest.skipUnless(SAMPLE.is_file(), "仅在保留原始 267 股候选样本的工作区运行")
class HubReplay(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.clock = Clock(beijing("2026-12-23T18:00:00"))
        self.core = Core(Path(tmp.name) / "data", clock=self.clock, monitoring_auto=False)
        self.addCleanup(self.core.close)
        with self.core.storage.transaction() as conn:
            seed(conn, sample())

    def read(self, op, **args):
        return self.core.read(READ, dict(op=op, **args))

    def write(self, op, **args):
        return self.core.execute(uuid4().hex, "web-panel", dict(name=WRITE, input=dict(op=op, **args)))[
            "result"
        ]

    def day(self, n):
        self.clock.value = beijing(f"2026-12-{n}T18:00:00")
        return f"2026-12-{n}"

    def pullback(self, n):
        self.day(n)
        d = dict(next(r for r in self.read("catalog")["templates"] if r["name"] == "缩量回踩"), id="pull")
        trial = self.read("previewDefinition", definition=d)
        self.write("saveDefinition", definition=d, snapshot=trial["snapshot"])
        saved = self.write(
            "savePlan",
            plan=dict(name="候选池回踩", ruleId="pull", ruleVersion=1, scope=dict(kind="pool"), enabled=True),
        )
        return saved["plan"], trial

    def test_review_uses_the_historical_sample_and_compact_results(self):
        import json
        from statistics import median

        data = sample()
        stocks = {r["s"]: r for r in data["stocks"] if r["first"] <= data["days"][-6]}
        result = self.core.read("stats.pool-review", dict(research=True, limit=5, metrics=[
            dict(id="priceChange", version=1, params=dict(n=5, offset=0), output="change"),
            dict(id="priceBreak", version=1, params=dict(n=20), output="high"),
        ]))
        self.assertEqual((result["total"], result["newAfterCutoff"]), (len(stocks), len(data["stocks"]) - len(stocks)))
        returns = {k: (v["p"][-1] / v["p"][-6] - 1) * 100 for k, v in stocks.items()
                   if all(v["p"][-6:]) and None not in v["v"][-6:]}
        self.assertEqual(result["overall"]["valid"], len(returns))
        self.assertAlmostEqual(result["overall"]["medianReturnPct"], median(returns.values()))
        leaders = sorted(returns, key=lambda sid: (-returns[sid], sid))[:5]
        self.assertEqual([item["securityId"] for item in result["highlights"]], leaders)
        for item in result["highlights"]:
            self.assertAlmostEqual(item["returnPct"], item["priceChange.change"])
        self.assertLess(len(json.dumps(result, ensure_ascii=False)), 12000)

    def test_review_watched_at_period_end_has_risk_readings_before_forward_returns(self):
        data = sample()
        end = data["days"][-1]
        watched = {r["s"]: r["p"][-6:] for r in data["stocks"]
                   if r.get("hist") and r["hist"][-1][1] == "observed"}
        query = dict(research=True, asOf=end, end=end, groupBy="none",
                     where=[dict(field="state", op="eq", value="observed")],
                     fields=["day", "dd", "gap"], limit=2, metrics=[
                         dict(id="priceChange", version=1, output="change", params=dict(n=1), key="day"),
                         dict(id="priceRange", version=1, output="drawdown", params=dict(n=6), key="dd"),
                         dict(id="priceRange", version=1, output="fromHigh", params=dict(n=6), key="gap"),
                     ])
        result = self.core.read("stats.pool-review", dict(query, orderBy="day", direction="asc"))
        self.assertIsNone(result["day0"])
        self.assertEqual(result["overall"]["valid"], 0)
        self.assertEqual(result["overall"]["raw"], len(watched))
        self.assertEqual(result["overall"]["metrics"]["day"]["count"], len(watched))
        daily_moves = {sid: 100 * (p[-1] / p[-2] - 1) for sid, p in watched.items()}
        self.assertEqual([r["securityId"] for r in result["highlights"]], sorted(daily_moves, key=daily_moves.get)[:2])
        peak_loss = self.core.read("stats.pool-review", dict(query, orderBy="dd", direction="desc"))
        losses = {sid: max(100 * (1 - v / max(p[:i+1])) for i, v in enumerate(p))
                  for sid, p in watched.items()}
        self.assertAlmostEqual(peak_loss["highlights"][0]["dd"], max(losses.values()))
        for item in result["highlights"] + peak_loss["highlights"]:
            sid = item["securityId"]
            closes = watched[sid]
            self.assertAlmostEqual(item["day"], daily_moves[sid])
            self.assertAlmostEqual(item["dd"], losses[sid])
            self.assertAlmostEqual(item["gap"], 100 * (closes[-1] / max(closes) - 1))

    def test_large_board_and_trial_keep_one_snapshot_within_the_host_frame(self):
        from dailyscreen_plugin.monitoring import boards
        from dailyscreen_plugin.protocol import MAX_FRAME_BYTES
        import json

        def size(data):
            return len(json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode())

        args = dict(ruleKey="volumeMove", targetDate=self.day(23))
        self.core.execute(uuid4().hex, "web-panel", dict(name=daily.RUN, input=args))
        request = dict(args, slice="scope", chartDays=250)
        raw = self.core.read(boards.BOARD, request)
        self.assertGreater(size(raw), MAX_FRAME_BYTES)
        board = self.core.read(boards.BOARD, dict(request, paged=True))
        self.assertLess(size(board), MAX_FRAME_BYTES // 2)
        self.assertEqual(board["counts"], raw["counts"])
        self.assertEqual(len(board["items"]), 267)
        by_id = {r["securityId"]: r for r in raw["items"]}
        ids = list(reversed(list(by_id)))[:24]
        detail = self.read("page", cursor=board["cursor"], securityIds=ids)["items"]
        self.assertLess(size(detail), MAX_FRAME_BYTES // 2)
        self.assertEqual(detail, [by_id[sid] for sid in ids])
        self.assertEqual(len(detail[-1]["chart"]), 110)
        inspect = dict(id="volumeMove", version=1, targetDate=self.day(23))
        full = self.read("inspectRule", **inspect)
        trial = self.read("inspectRule", paged=True, **inspect)
        self.assertLess(size(trial), MAX_FRAME_BYTES // 2)
        self.assertEqual(trial["matched"], full["matched"])
        self.assertEqual([r.get("tests") for r in trial["items"]], [r.get("tests") for r in full["items"]])
        self.assertEqual(trial["cursor"], self.read("inspectRule", paged=True, **inspect)["cursor"])
        self.write("preferences", id="volumeMove", events=[])
        self.assertNotEqual(trial["cursor"], self.read("inspectRule", paged=True, **inspect)["cursor"])
        index = {r["securityId"]: r for r in full["items"]}
        self.assertEqual(self.read("page", cursor=trial["cursor"], securityIds=ids)["items"], [index[sid] for sid in ids])
        self.assertEqual(self.read("page", cursor=board["cursor"], securityIds=ids[:1])["items"], detail[:1])
        catalog = self.read("catalog")
        self.assertEqual(catalog["publishedSignature"], self.core.monitoring.signal()["publishedSignature"])
        profile = self.read("metric", id="priceChange", version=1, targetDate=self.day(23), paged=True)
        change = profile["distribution"]["change"]
        self.assertEqual(sum(change["bins"]), change["count"])
        self.assertEqual(change["count"] + change["missing"], profile["subjects"])
        row = self.read("page", cursor=profile["cursor"], securityIds=[ids[-1]])["items"][0]
        single = self.read("metric", id="priceChange", version=1, targetDate=self.day(23), securityId=ids[-1])
        self.assertEqual(row, single["stock"])

    def test_board_page_never_attaches_corrected_prices_to_an_old_decision(self):
        from dailyscreen_plugin.domain import DomainError
        from dailyscreen_plugin.monitoring import boards

        args = dict(ruleKey="volumeMove", targetDate=self.day(23))
        self.core.execute(uuid4().hex, "web-panel", dict(name=daily.RUN, input=args))
        board = self.core.read(boards.BOARD, dict(args, slice="scope", paged=True))
        ids = [s["securityId"] for s in board["items"]]
        token = board["cursor"]
        with self.assertRaisesRegex(DomainError, "原名单"):
            self.read("page", cursor=token, securityIds=ids[:25])
        with self.assertRaisesRegex(DomainError, "原名单"):
            self.read("page", cursor=token, securityIds=["not-a-member"])

        # 模拟在翻到下一页前，行情后台只更正了其中一只的成交量。
        pair = ids[24:26]
        old, neighbor = self.read("page", cursor=token, securityIds=pair)["items"]
        self.assertTrue(old["chart"])
        worker = self.core.storage.connect_worker()
        try:
            worker.execute(
                "UPDATE market_raw_bars SET volume_lots=volume_lots+1 WHERE security_id=? AND trade_date=?",
                (pair[0], args["targetDate"]),
            )
            worker.commit()
        finally:
            worker.close()
        current, other = self.read("page", cursor=token, securityIds=pair)["items"]
        self.assertEqual(other, neighbor)
        self.assertEqual(current["chart"], [])
        for field in ("basis", "readings", "details", "matched", "changed", "reason"):
            self.assertEqual(current[field], old[field])

    def test_comparison_uses_one_snapshot_and_reads_large_miss_lists_by_page(self):
        import json
        from dailyscreen_plugin.domain import DomainError
        from dailyscreen_plugin.protocol import MAX_FRAME_BYTES

        # 放宽门槛，让所有有完整后续的样本都进入对照，漏选明细超过一帧。
        args = dict(
            planIds=["volumeMove", "steadyRise", "drawdownRepair"],
            mode="replay", list="matched", start="2026-11-26", targetDate=self.day(23),
            horizon=1, gain=-99, capacity=10, paged=True,
        )
        first = self.read("compare", **args)
        self.assertIn("progress", first)
        self.assertTrue(self.read("compare", cursor=first["cursor"], cancel=True)["cancelled"])
        with self.assertRaisesRegex(DomainError, "已释放"):
            self.read("compare", cursor=first["cursor"])

        page = self.read("compare", **args)
        token = page["cursor"]
        while "progress" in page:
            self.assertNotIn("chunk", page)
            page = self.read("compare", cursor=token)
        self.assertLess(len(page["chunk"].encode()), MAX_FRAME_BYTES)
        report = json.loads(page["chunk"])
        self.assertEqual((report["subjectDays"], report["targetHits"], report["repeated"]), (1749, 1483, 10))
        self.assertEqual([p["missed"]["length"] for p in report["plans"]], [1413, 1413, 1422])
        rows = []
        for plan in report["plans"]:
            span = plan["missed"]
            start = span["offset"]
            end = start + span["length"]
            for i in range(start, end, 50):
                part = self.read("compare", cursor=token, indices=list(range(i, min(i + 50, end))))
                self.assertLess(len(json.dumps(part).encode()), MAX_FRAME_BYTES)
                rows.extend(part["rows"])
        self.assertGreater(len(json.dumps(rows, ensure_ascii=False, separators=(",", ":")).encode()), MAX_FRAME_BYTES)
        self.assertEqual((rows[20]["securityId"], rows[20]["date"]), ("002043.SZ", "2026-12-14"))

    def test_fixed_sample_selection_and_variants(self):
        plan, trial = self.pullback(22)
        self.assertEqual(trial["matched"], 0)
        self.assertEqual(sum(r["public"]["waiting"] is True for r in trial["items"]), 12)
        relaxed = dict(plan, params=dict(plan["params"], ratio=0.8))
        self.assertEqual(self.read("previewPlan", plan=relaxed)["matched"], 2)
        data = self.read("previewPlan", plan=relaxed, targetDate=self.day(23))
        self.assertEqual(data["subjects"], 267)
        self.assertEqual(data["matched"], 11)
        self.assertEqual(len(data["diff"]["added"]), 3)
        self.assertEqual(len(data["diff"]["kept"]), 8)
        self.assertEqual(data["names"]["002708.SZ"], "光洋股份")
        self.assertEqual(set(data["names"]), set(data["diff"]["added"] + data["diff"]["kept"]))
        self.assertFalse(self.core.read(daily.READ, dict(targetDate=self.day(23)))["evaluations"])

    def test_unlocked_core_and_shared_window(self):
        from copy import deepcopy

        source = next(r for r in self.read("catalog")["rules"] if r["id"] == "steadyRise")
        self.assertEqual(len(source["bindings"]["days"]), 4)
        source = source["definition"]
        d = dict(deepcopy(source), id="smoothOnly")

        def trial():
            return self.read("previewDefinition", definition=d, baseId="steadyRise", baseVersion=1)

        self.assertEqual(trial()["matched"], 45)
        group = d["groups"][0]
        group["conditions"].append(
            dict(id="quiet", name="量缩", expr=["lt", ["read", "volumeRatio"], "$shrink"])
        )
        self.assertEqual(trial()["matched"], 7)
        group["conditions"] = [c for c in group["conditions"] if c["id"] != "slope"]
        t = trial()
        self.assertEqual(t["matched"], 11)
        self.assertEqual(len(t["diff"]["added"]), 4)
        self.assertEqual(len(t["diff"]["removed"]), 38)
        self.assertEqual(self.read("inspectRule", id="steadyRise", version=1)["matched"], 45)
        d["params"]["days"]["default"] = 30
        self.assertEqual(len(trial()["bindings"]["days"]), 4)
        next(r for r in d["readings"] if r["id"] == "volumeRatio")["expr"] = ["halfVolume", 30]
        d["params"]["days"]["default"] = 22
        replay = trial()
        self.assertEqual(len(replay["bindings"]["days"]), 3)
        dates = self.read("catalog")["dates"]
        sample_row = next(i for i in replay["items"] if i["matched"] is True)["readings"]
        self.assertEqual(sample_row["volumeRatio"]["start"], dates[-30])
        self.assertEqual(sample_row["residualPct"]["start"], dates[-22])
        self.assertEqual(self.read("inspectRule", id="steadyRise", version=1)["matched"], 45)

    def test_all_three_reassembled_rules_match_the_original_on_identical_stock_days(self):
        import legacy_daily
        from dailyscreen_plugin.monitoring import builtin, assembly, readings
        from dailyscreen_plugin.monitoring.composition import Program, Evaluation
        from collections import Counter

        bank = {r["id"]: r for r in self.read("catalog")["rules"]}
        programs = {}
        for key in builtin.DEFAULTS:
            source = bank[key]["definition"]
            definition = {
                field: source[field]
                for field in (
                    "kind",
                    "params",
                    "constraints",
                    "readings",
                    "groups",
                    "mode",
                    "labels",
                    "signal",
                    "public",
                    "display",
                )
            }
            programs[key] = Program(dict(definition, name="空白重组", id="assembled"))
        data = sample()
        totals, signals = Counter(), Counter()
        checked = values = 0
        examples = []
        for i in range(len(data["days"]) - 8, len(data["days"])):
            day = data["days"][i]
            for stock in data["stocks"]:
                if stock["first"] > day:
                    continue
                rows = [
                    builtin.Day(d, p, v) for d, p, v in zip(data["days"][: i + 1], stock["p"], stock["v"])
                ]
                old = legacy_daily.evaluate_rules(rows)
                published = assembly.evaluate(programs, rows)
                for key, program in programs.items():
                    target = old[key]
                    actual = Evaluation(program, rows).result()
                    ref = (key, day, stock["s"])
                    self.assertEqual(
                        (actual["matched"], actual["changed"]), (target["matched"], target["changed"]), ref
                    )
                    for field in ("reason", "status", "matched", "changed"):
                        self.assertEqual(published[key][field], target[field], (*ref, field))
                    self.assertEqual(published[key]["readings"], actual["readings"], ref)
                    meta = dict(ruleKey=key, params=program.params, targetDate=day)
                    restored = readings.normalize(target.copy(), meta)
                    self.assertEqual(published[key].get("details"), restored.get("details"), ref)
                    checked += 1
                    if not target["matched"]:
                        continue
                    totals[key] += 1
                    signals[key] += int(target["changed"] is True)
                    m = target["measurements"]
                    x = {k: r["value"] for k, r in actual["readings"].items()}
                    if key == "steadyRise":
                        want = {
                            k: m[k] for k in ("slopePct", "residualPct", "returnPct", "volumeRatio", "streak")
                        }
                        label = {"shrink": "量缩", "expand": "量增", "flat": "量平", "unknown": "量能未知"}[
                            m["volumeClass"]
                        ]
                        self.assertEqual(actual["reason"], target["reason"], ref)
                        sort = m["residualPct"]
                    elif key == "volumeMove":
                        want = {
                            k + v: m[k].get(v) for k in ("single", "pair") for v in ("returnPct", "multiple")
                        }
                        label = {
                            "up": "上涨",
                            "down": "下跌",
                            "upThenDown": "先涨后跌",
                            "downThenUp": "先跌后涨",
                        }[m["direction"]]
                        sort = max(m[k]["multiple"] for k in ("single", "pair") if m[k]["matched"])
                        self.assertEqual(
                            x["extreme"],
                            {"none": "区间内", "high": "新高", "low": "新低", None: None}[m["extreme"]],
                            ref,
                        )
                    else:
                        want = {k: m[k] for k in ("peak", "low", "age", "depthPct", "progressPct")}
                        label = ["未达初步反弹", "初步反弹", "接近前高", "收复前高"][m["stage"]]
                        self.assertEqual(
                            (x["peakDate"], x["lowDate"], x["highestStage"]),
                            (m["peakDate"], m["lowDate"], m["highestStage"]),
                            ref,
                        )
                        sort = m["progressPct"]
                        if (day, stock["s"]) in (("2026-12-18", "300686.SZ"), ("2026-12-22", "000525.SZ")):
                            examples.append((day, actual["changed"]))
                    self.assertEqual(actual["label"], label, ref)
                    self.assertEqual(restored["label"], label, ref)
                    for k, v in want.items():
                        self.assertEqual(restored["readings"][k]["value"], v, (*ref, k))
                    self.assertAlmostEqual(x[program.d["display"]["sort"]], sort, msg=ref)
                    for k, v in want.items():
                        self.assertAlmostEqual(x[k], v, msg=(*ref, k))
                        values += 1
        self.assertEqual(checked, 5259)
        self.assertEqual(values, 3288)
        self.assertEqual(totals, dict(steadyRise=334, volumeMove=247, drawdownRepair=126))
        self.assertEqual(signals, dict(steadyRise=55, volumeMove=179, drawdownRepair=66))
        self.assertEqual(examples, [("2026-12-18", False), ("2026-12-22", True)])

    def test_near_misses_published_lists_trial_and_evidence_dates(self):
        from dailyscreen_plugin.monitoring import boards, parameters

        plan, trial = self.pullback(22)
        args = dict(ruleKey=plan["id"], targetDate=self.day(22))

        def board(**kw):
            return self.core.read(boards.BOARD, dict(args, **kw))

        a = board(slice="near:shrink")
        self.assertEqual(len(a["items"]), 12)
        self.assertTrue(all(r["matched"] is False and r["tests"]["shrink"] is False for r in a["items"]))
        for item in a["items"]:
            comparison = item["evidence"]["shrink"]["comparison"]
            self.assertEqual(comparison["op"], "lt")
            self.assertEqual(comparison["limits"], [0.70])
            self.assertEqual(comparison["unit"], "倍")
            self.assertAlmostEqual(comparison["distance"], item["readings"]["ratio"]["value"] - 0.7)
            self.assertEqual(item["evidence"]["dip"]["comparison"]["limits"], [-6, -3])
        self.assertEqual(len(board(slice="public:waiting")["items"]), 12)
        self.assertEqual(len(board(slice="scope")["items"]), a["counts"][plan["id"]]["subjects"])
        self.assertEqual(a["funnel"][-1]["remaining"], 0)
        self.assertEqual(a["funnel"][-1]["near"], 12)
        self.assertEqual(a["meta"]["plan"]["version"], 1)
        self.assertEqual(len(board()["items"]), 0)
        args["targetDate"] = self.day(23)
        self.core.execute(uuid4().hex, "web-panel", dict(name=daily.RUN, input=args))
        self.assertEqual(len(board()["items"]), 8)
        expected = board(version=1, adjust={"ratio": 0.8})
        self.assertEqual(len(expected["items"]), 11)
        self.assertEqual(len(board()["items"]), 8)
        self.assertEqual(len(board(slice="unknown")["items"]), 0)
        replay = self.core.read(parameters.TRIAL, dict(args, variants=[{plan["id"]: {"ratio": 0.8}}]))
        variant = replay["days"][0]["variants"][1][plan["id"]]
        self.assertEqual(len(variant["added"]), 3)
        self.assertEqual(len(variant["changed"]), 9)
        changed = dict(plan, params=dict(plan["params"], ratio=0.8))
        diff = self.read("previewPlan", plan=changed, targetDate=self.day(23), board=dict(slice="matched"))
        # 同一次试算即读回所看名单，无需再发起全榜回算。核对成员、读数、价量和逐项漏选。
        for key in ("items", "public", "funnel", "gaps", "custom"):
            self.assertEqual(diff["board"][key], expected[key])
        self.assertEqual(diff["board"]["meta"]["plan"]["version"], 1)
        self.assertEqual(diff["board"]["meta"]["plan"]["params"]["ratio"], 0.8)
        self.assertEqual(diff["board"]["counts"][plan["id"]]["changed"], 9)
        self.assertEqual(len(board()["items"]), 8)
        self.assertEqual(len(diff["diff"]["added"]), 3)
        self.assertEqual(diff["diff"]["removed"], [])
        saved = self.write("savePlan", plan=changed, snapshot=diff["snapshot"], targetDate=self.day(23))
        self.assertEqual(saved["plan"]["version"], 2)
        changes = board(slice="changed", paged=True)["changes"]
        self.assertCountEqual(changes["added"], diff["diff"]["added"])
        self.assertEqual(changes["removed"], [])
        self.assertTrue(all(changes["names"][sid] for sid in changes["added"]))
        actual = board()
        self.assertEqual(len(actual["items"]), 11)
        self.assertEqual(actual["meta"]["version"], 2)
        self.assertEqual(
            set(r["securityId"] for r in actual["items"] if r["changed"]),
            set(r["securityId"] for r in board(version=2, slice="changed")["items"]),
        )
        earlier = board(targetDate="2026-12-22", slice="near:shrink", evaluationId=a["meta"]["evaluationId"])
        self.assertEqual(len(earlier["items"]), 12)
        self.assertEqual(earlier["meta"]["plan"]["params"]["ratio"], 0.7)

    def wait_for_shrink(self, n):
        from dailyscreen_plugin.monitoring import boards

        plan, _ = self.pullback(n)
        batch = self.core.read(boards.BOARD, dict(ruleKey=plan["id"], slice="near:shrink"))
        start = self.day(n)
        ids = [r["securityId"] for r in batch["items"]]
        d = dict(
            start=start,
            securityIds=ids,
            planId=plan["id"],
            planVersion=plan["version"],
            source="仅差缩量",
            evaluationId=batch["meta"]["evaluationId"],
            goal="等待缩量",
            stages=[
                dict(
                    name="等量能",
                    days=3,
                    lock=dict(kind="price", offset="$N"),
                    confirm=dict(kind="reading", id="ratio", op="lt", value="$ratio"),
                    invalidate=dict(kind="return", op="lt", value="$floor"),
                )
            ],
        )
        preview = self.read("previewTrack", track=d)
        self.assertFalse(preview["overlaps"])
        self.assertFalse(preview["gaps"])
        result = self.write("startTrack", track=d, snapshot=preview["snapshot"])
        retry = self.write("startTrack", track=d, snapshot=preview["snapshot"])
        self.assertEqual(result["batchId"], retry["batchId"])
        return plan, result["batchId"], d

    def test_old_tracking_origin_only_recovers_missing_readings_from_original_publication(self):
        from dailyscreen_plugin.monitoring import tracking
        import json

        _, bid, _ = self.wait_for_shrink(22)
        with self.core.storage.transaction() as conn:
            original = tracking.get(conn, bid)["origin"]
            first, second = list(original)[:2]
            batch = json.loads(conn.execute("SELECT body FROM track_batches WHERE id=?", (bid,)).fetchone()[0])
            batch["origin"][first]["readings"] = None
            batch["origin"][second]["readings"] = {}
            saved = daily._json(batch)
            conn.execute("UPDATE track_batches SET body=? WHERE id=?", (saved, bid))
            restored = tracking.get(conn, bid)["origin"]
            self.assertTrue(restored[first]["readings"])
            self.assertEqual(restored[first], original[first])
            self.assertEqual(restored[second]["readings"], {})
            self.assertNotIn("origin", tracking.get(conn, bid, include_origin=False))
            self.assertEqual(conn.execute("SELECT body FROM track_batches WHERE id=?", (bid,)).fetchone()[0], saved)

    def test_tracking_twelve_names_keep_fixed_start_when_rolling_result_or_plan_changes(self):
        from dailyscreen_plugin.monitoring import boards

        plan, batch, d = self.wait_for_shrink(22)
        self.assertEqual(len(d["securityIds"]), 12)
        rows = self.read("tracking", batchId=batch, targetDate=self.day(22))["rows"]
        self.assertEqual(len(rows), 12)
        for item in rows:
            self.assertEqual(item["current"]["status"], "waiting")
            self.assertEqual(item["current"]["lock"]["date"], "2026-12-17")
            self.assertEqual(item["current"]["age"], 0)
        self.day(23)
        self.core.execute(
            uuid4().hex,
            "web-panel",
            dict(name=daily.RUN, input=dict(targetDate=self.day(23), ruleKey=plan["id"])),
        )
        data = self.read("tracking", batchId=batch)
        self.assertEqual(data["counts"], dict(invalidated=8, waiting=4))
        self.assertEqual(len(data["rows"]), 12)
        for n in (22, 23):
            target = f"2026-12-{n}"
            brief = self.read("tracking", batchId=batch, targetDate=target, brief=True)
            full = self.read("tracking", batchId=batch, targetDate=target)
            self.assertEqual(brief["counts"], full["counts"])
            meta = {k: v for k, v in full["batches"][batch].items() if k != "origin"}
            self.assertEqual(brief["batches"], {batch: meta})
            first = full["rows"][0]
            focus = self.read("tracking", batchId=batch, targetDate=target, brief=True, focus=first["securityId"])
            self.assertEqual(focus["rows"][0], first)
            self.assertTrue(all(not r["timeline"] for r in focus["rows"][1:]))
            detail = self.read("tracking", batchId=batch, targetDate=target, securityId=first["securityId"], timelineOnly=True)
            self.assertEqual(detail["rows"], [first])
            self.assertFalse(detail["batches"])
            for row, original in zip(brief["rows"], full["rows"], strict=True):
                self.assertEqual(row["securityId"], original["securityId"])
                self.assertFalse(row["timeline"])
                self.assertEqual(row["current"]["status"], original["current"]["status"])
                self.assertEqual(row["current"]["date"], target)
        zhao = next(r for r in data["rows"] if "兆丰股份" in r["name"])
        self.assertEqual(zhao["current"]["status"], "invalidated")
        self.assertAlmostEqual(zhao["current"]["invalidate"]["actual"], -11.11, places=2)
        self.assertAlmostEqual(zhao["current"]["confirm"]["actual"], 0.683, places=3)
        today = self.core.read(boards.BOARD, dict(ruleKey=plan["id"]))
        roll = next(r for r in today["items"] if r["securityId"] == zhao["securityId"])
        self.assertAlmostEqual(roll["readings"]["pullback"]["value"], -4.94, places=2)
        self.assertEqual(len(set(r["securityId"] for r in today["items"]) & set(d["securityIds"])), 2)
        self.write("savePlan", plan=dict(plan, enabled=False, params=dict(plan["params"], ratio=0.8)))
        self.assertEqual(self.read("tracking", batchId=batch), data)
        self.assertEqual(
            self.read("tracking", batchId=batch, targetDate=self.day(22))["counts"], dict(waiting=12)
        )

    def test_earlier_eleven_outcomes_are_terminal_and_past_reads_stop_at_the_cutoff(self):
        _, batch, d = self.wait_for_shrink(17)
        self.assertEqual(len(d["securityIds"]), 11)
        self.day(22)
        self.write("advanceTracks")
        data = self.read("tracking", batchId=batch)
        self.assertEqual(data["counts"], dict(confirmed=5, invalidated=3, expired=3))
        for item in data["rows"]:
            self.assertEqual(item["timeline"][0]["lock"]["date"], "2026-12-14")
            self.assertLessEqual(item["current"]["age"], 3)
        earlier = self.read("tracking", targetDate="2026-12-21", batchId=batch)
        self.assertNotIn("expired", earlier["counts"])
        for row in earlier["rows"]:
            self.assertTrue(all(step["date"] <= "2026-12-21" for step in row["timeline"]))
        self.day(23)
        self.write("advanceTracks")
        self.assertEqual(data["rows"], self.read("tracking", batchId=batch)["rows"])

    def test_tracking_template_keeps_independent_thresholds_and_reselects_future_subjects(self):
        from dailyscreen_plugin.monitoring import boards

        plan, _ = self.pullback(22)
        items = self.core.read(boards.BOARD, dict(ruleKey=plan["id"], slice="near:shrink"))["items"]
        source = [r["securityId"] for r in items]
        d = dict(
            start=self.day(22),
            securityIds=source,
            planId=plan["id"],
            planVersion=1,
            source="仅差缩量",
            goal="等待",
            stages=[
                dict(
                    name="缩量",
                    days=3,
                    lock=dict(kind="price", offset=0),
                    confirm=dict(kind="reading", id="ratio", op="lt", value=0.60),
                    invalidate=dict(kind="return", op="lt", value=-4),
                )
            ],
        )
        preview = self.read("previewTrack", track=d)
        batch = self.write("startTrack", track=d, snapshot=preview["snapshot"])["batchId"]
        template = self.read("trackTemplate", batchId=batch)
        self.assertNotIn("start", template)
        self.assertNotIn("securityIds", template["scope"])
        self.assertFalse(template["enabled"])
        self.assertNotIn("trigger", template)
        self.assertEqual(template["stages"][0]["confirm"]["value"], 0.6)
        self.assertEqual(template["stages"][0]["invalidate"]["value"], -4)
        self.assertEqual(template["params"]["ratio"], 0.7)
        self.day(23)
        new = self.write(
            "savePlan",
            plan=dict(
                template,
                schedule="close",
                enabled=True,
                trigger=dict(kind="output", id="waiting", mode="daily"),
            ),
        )["plan"]
        data = self.read("tracking", planId=new["id"])
        self.assertTrue(data["rows"])
        self.assertNotEqual({r["securityId"] for r in data["rows"]}, set(source))
        self.assertEqual({r["current"]["lock"]["date"] for r in data["rows"]}, {"2026-12-23"})

    def test_today_one_security_preserves_both_reasons_and_subscriptions_only_filter(self):
        from dailyscreen_plugin.domain import DomainError
        from dailyscreen_plugin.monitoring import boards

        plan, batch, _ = self.wait_for_shrink(22)
        hidden = self.write(
            "savePlan",
            plan=dict(
                name="已观察 · 缩量",
                ruleId="pull",
                ruleVersion=1,
                enabled=True,
                scope=dict(kind="state", state="observed"),
            ),
        )["plan"]
        self.write("preferences", id=hidden["id"], favorite=False, events=["changed"])
        self.day(23)
        self.core.execute(uuid4().hex, "web-panel", dict(name=daily.RUN, input=dict(targetDate=self.day(23))))
        feed = self.read("today")
        self.assertEqual(feed["counts"], dict(plans=30, tracks=8, securities=36, multiple=2))
        self.assertEqual(feed, self.read("today"))
        summary = self.read("today", brief=True)
        self.assertEqual(summary["counts"], feed["counts"])
        self.assertEqual(summary["published"], feed["published"])
        for item, full in zip(summary["items"], feed["items"], strict=True):
            self.assertEqual(item["securityId"], full["securityId"])
            for reason, original in zip(item["reasons"], full["reasons"], strict=True):
                field = "readings" if reason["kind"] == "plan" else "step"
                subset = reason[field]
                self.assertTrue(subset)
                self.assertEqual(subset, {k: original[field][k] for k in subset})
                self.assertEqual(dict(reason, **{field: original[field]}), original)
        row = next(r for r in feed["items"] if "兆丰股份" in r["name"])
        self.assertEqual(len(row["reasons"]), 2)
        self.assertEqual({x["kind"] for x in row["reasons"]}, {"plan", "track"})
        reason = next(x for x in row["reasons"] if x["kind"] == "plan")
        self.assertEqual(reason["planId"], plan["id"])
        # 导航共享看板计数，个人订阅不会改变正式信号。
        with self.assertRaisesRegex(DomainError, "未知投研查询"):
            self.read("shortcuts", targetDate="2026-12-23")
        board = dict(ruleKey=plan["id"], targetDate=self.day(23))
        self.assertEqual(self.core.read(boards.BOARD, board)["counts"][plan["id"]]["changed"], 8)
        sid = row["securityId"]
        chart = self.read("trends", targetDate="2026-12-23", securityIds=[sid])[sid]
        self.assertEqual(chart["digest"], reason["digest"])
        self.assertEqual(chart["bars"][-1][:2], ["2026-12-23", 67.87])
        self.assertEqual(len(chart["bars"]), 24)
        prior = self.read("trends", targetDate="2026-12-22", securityIds=[sid])[sid]
        self.assertEqual(prior["bars"][-1][0], "2026-12-22")
        self.assertNotEqual(prior["digest"], chart["digest"])
        self.assertEqual(
            len(
                self.core.read(
                    daily.READ,
                    dict(
                        targetDate=self.day(23),
                        evaluationId=reason["evaluationId"],
                        securityId=row["securityId"],
                    ),
                )["evaluations"][0]["items"]
            ),
            1,
        )
        settings = self.read("todaySettings")
        track = next(b for b in settings["batches"] if b["batchId"] == batch)
        self.assertEqual(len(track["hits"]["invalidated"]), 8)
        self.assertTrue(track["subscribed"])
        self.write("saveTodaySettings", plans=[dict(id=plan["id"], events=["waiting", "enteredWaiting"])],
                   batches=[dict(batchId=batch, subscribed=False, events=track["events"])])
        self.assertEqual(self.read("today")["counts"]["tracks"], 0)
        saved = self.read("todaySettings", targetDate="2026-12-22")
        self.assertFalse(next(b for b in saved["batches"] if b["batchId"] == batch)["subscribed"])
        source = next(p for p in saved["plans"] if p["id"] == plan["id"])
        self.assertTrue(source["hits"]["waiting"])
        self.assertEqual(source["events"], ["waiting", "enteredWaiting"])
        self.write("followTrack", batchId=batch, subscribed=True, events=["advanced", "confirmed"])
        self.assertEqual(self.read("today")["counts"]["tracks"], 0)
        self.assertEqual(self.read("tracking", batchId=batch)["counts"], dict(invalidated=8, waiting=4))
        self.write("preferences", id=plan["id"], events=["waiting", "enteredWaiting"])
        self.assertEqual(self.core.read(boards.BOARD, board)["counts"][plan["id"]]["changed"], 8)
        self.assertTrue(
            any(
                a["event"] == "waiting"
                for r in self.read("today", targetDate="2026-12-22")["items"]
                for a in r["reasons"]
            )
        )
        self.assertEqual(self.read("catalog")["plans"][-1]["version"], 1)

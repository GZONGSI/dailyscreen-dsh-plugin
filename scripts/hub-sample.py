"""统计专项的独立数据目录。只回放本地已有样本，所有方案及跟踪均走 Core 命令。"""

import json
import sys
from datetime import date, datetime
from pathlib import Path
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "python/src"), str(ROOT / "python/tests")]
from dailyscreen_plugin.core import Core
from dailyscreen_plugin.market import store
from dailyscreen_plugin.monitoring import boards, daily, hub
from hub_sample import sample, seed


def prepare(directory, earlier_days):
    allowed = directory.parent in (
        ROOT / ".local/dev-rework",
        ROOT / ".local/dev-desktop-rework",
    ) or directory.is_relative_to(ROOT / ".local/tmp")
    if directory.exists() or not directory.name.startswith("data-stats-") or not allowed:
        raise ValueError("只可使用统计专项本轮的新目录")
    stamp = datetime.fromisoformat("2026-12-22T18:00:00+08:00")
    core = Core(directory, clock=lambda: stamp, market_fetch_on_import=False, monitoring_auto=False)

    def query(op, **data):
        return core.read(hub.READ, dict(op=op, **data))

    def commit(op, **data):
        return core.execute(uuid4().hex, "web-panel", dict(name=hub.WRITE, input=dict(op=op, **data)))[
            "result"
        ]

    try:
        with core.storage.transaction() as conn:
            # 给回撤修复预留足够的日历，避免第一次启动时仅因补齐前史而更正发布。
            for month in ("2026-05", "2026-06"):
                store.replace_calendar_month(
                    conn,
                    month,
                    tuple(date.fromisoformat(d) for d in earlier_days if d.startswith(month)),
                    source="fixture",
                    updated_at=stamp.isoformat(),
                )
            seed(conn, sample())
        rule = dict(next(s for s in query("catalog")["templates"] if s["name"] == "缩量回踩"), id="pull")
        trial = query("previewDefinition", definition=rule)
        commit("saveDefinition", definition=rule, snapshot=trial["snapshot"])

        def plan(name, scope):
            draft = dict(name=name, ruleId="pull", ruleVersion=1, enabled=True, scope=scope)
            trial = query("previewPlan", plan=draft)
            return commit("savePlan", plan=draft, snapshot=trial["snapshot"])["plan"]

        p = plan("候选池回踩", dict(kind="pool"))
        board = core.read(boards.BOARD, dict(ruleKey=p["id"], slice="near:shrink"))
        members = [r["securityId"] for r in board["items"]]
        track = dict(
            start="2026-12-22",
            securityIds=members,
            source="仅差缩量",
            planId=p["id"],
            planVersion=1,
            evaluationId=board["meta"]["evaluationId"],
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
        commit("startTrack", track=track, snapshot=query("previewTrack", track=track)["snapshot"])
        hidden = plan("已观察 · 缩量", dict(kind="state", state="observed"))
        commit("preferences", id=hidden["id"], favorite=False, events=["changed"])
        # D3 两个明确版本固定回算。这个暂停的方案不产生新日常名单或订阅信号。
        draft = dict(name="参数对照回踩", ruleId="pull", ruleVersion=1, enabled=False, scope=dict(kind="pool"))
        for ratio in (0.7, 0.8):
            draft["params"] = dict(draft.get("params", {}), ratio=ratio)
            trial = query("previewPlan", plan=draft)
            draft = commit("savePlan", plan=draft, snapshot=trial["snapshot"])["plan"]
        commit("preferences", id=draft["id"], favorite=False, events=["changed"])
        stamp = stamp.replace(day=23)
        # 独立样本中模拟同一分钟连续更正，最后恢复原量，核对历史折叠与翻页。
        request = dict(ruleKey=p["id"], targetDate="2026-12-23")
        _, _, _, prepared, _, _ = daily.prepare_run(core.storage, stamp, request, preview=True)
        sid = next(r["securityId"] for r in prepared[-1][p["id"]] if r["matched"])
        with core.storage.transaction(read_only=True) as conn:
            volume = conn.execute("SELECT volume_lots FROM market_raw_bars WHERE security_id=? AND trade_date=?",
                                  (sid, request["targetDate"])).fetchone()[0]
        for delta in (5, 4, 3, 2, 1, 0):
            with core.storage.transaction() as conn:
                conn.execute("UPDATE market_raw_bars SET volume_lots=? WHERE security_id=? AND trade_date=?",
                             (volume + delta * 10000000, sid, request["targetDate"]))
            if delta:
                core.execute(uuid4().hex, "web-panel", dict(name=daily.RUN, input=request))
        core.execute(uuid4().hex, "web-panel", dict(name=daily.RUN, input=dict(targetDate="2026-12-23")))
        counts = query("today")["counts"]
        if len(members) != 12 or counts != dict(plans=30, tracks=8, securities=36, multiple=2):
            raise ValueError(counts)
        print(counts)
    finally:
        core.close()


if __name__ == "__main__":
    prepare(Path(sys.argv[1]).resolve(), json.loads(sys.argv[2]))

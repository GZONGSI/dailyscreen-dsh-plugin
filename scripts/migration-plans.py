"""用两个安装包各自的 Core 准备和复核投研中枢升级，仅读取隔离样本。"""

import json
from datetime import date, datetime
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
package = Path(sys.argv[1]).resolve()
folder = Path(sys.argv[2]).resolve()
isolated = (ROOT / ".local/dev-migration-03").resolve()
if not folder.is_relative_to(isolated) or not folder.name.startswith("data-migration-"):
    raise ValueError("只接受本轮迁移专用目录")
sys.dont_write_bytecode = True
sys.path[:0] = [str(package / "python/src"), str(ROOT / "python/tests")]
from dailyscreen_plugin.core import Core
from dailyscreen_plugin.market import store
from dailyscreen_plugin.monitoring import creation, daily, parameters
from hub_sample import sample, seed

stamp = datetime.fromisoformat("2026-12-23T19:00:00+08:00")
day = stamp.date().isoformat()


def call(key, name, **data):
    return core.execute(key, "web-panel", dict(name=name, input=data))["result"]


def prepare():
    assert core.schema_version == 43
    with core.storage.transaction() as conn:
        # 先让旧包满足回撤修复的日历预留量，避免将宿主启动后补齐前史与升级同时引入。
        months = json.loads((isolated / "market-fixture.json").read_text(encoding="utf8"))["calendarMonths"]
        for month in ("2026-05", "2026-06"):
            store.replace_calendar_month(
                conn,
                month,
                tuple(map(date.fromisoformat, months[month])),
                source="fixture",
                updated_at=stamp.isoformat(),
            )
        seed(conn, sample())
    call("rise", parameters.APPLY, expectedVersion=1, changes=dict(steadyRise=dict(slopePct=0.2)))
    saved, used = core.read(creation.READ)["examples"][:2]
    for rule, op in [(saved, "save"), (used, "enable")]:
        spec = dict(definition=rule, op=op)
        preview = core.read(creation.READ, dict(rule=spec))
        call(op, creation.APPLY, rule=dict(spec, snapshot=preview["snapshot"]))
    records = call("publish", daily.RUN, targetDate=day)["evaluations"]
    ref = call(
        "reference",
        "collaboration.reference.fix",
        sessionId="plans",
        object=dict(kind="security", id="300695.SZ", code="300695", name="兆丰股份"),
        conditions=dict(source="security-detail"),
        label="兆丰股份",
    )["reference"]
    call(
        "bind",
        "collaboration.reference.bind",
        sessionId="plans",
        nativeMessageId="user1",
        contextRefs=[ref["refId"]],
    )
    return dict(
        schema=core.schema_version, evaluations=records, used=used["id"], saved=saved["id"], ref=ref["refId"]
    )


def verify(baseline):
    assert core.schema_version == 44
    result = core.read("monitoring.daily.hub", dict(op="catalog"))
    plans = {p["id"]: p for p in result["plans"]}
    assert len(result["plans"]) == len(plans) == 4 and baseline["used"] in plans
    assert baseline["saved"] not in plans and baseline["saved"] in {r["id"] for r in result["rules"]}
    assert plans["steadyRise"]["params"]["slopePct"] == 0.2
    assert not any(p.get("stages") for p in plans.values())
    old = baseline["evaluations"]
    assert len(old) == 4
    assert call("publish", daily.RUN, targetDate=day)["evaluations"] == old
    current = call("repeat-on-new", daily.RUN, targetDate=day)["evaluations"]
    prior = {e["ruleKey"]: e["evaluationId"] for e in old}
    assert {e["ruleKey"]: e["evaluationId"] for e in current} == prior, {
        e["ruleKey"]: (prior.get(e["ruleKey"]), e["evaluationId"])
        for e in current
        if prior.get(e["ruleKey"]) != e["evaluationId"]
    }
    history = core.read(daily.READ, dict(targetDate=day, history=True, summary=True))["evaluations"]
    assert len(history) == 4
    ref = core.read(
        "collaboration.context", dict(sessionId="plans", nativeMessageId="user1", contextRef=baseline["ref"])
    )["reference"]
    assert ref["object"]["id"] == "300695.SZ"
    with core.storage.transaction(read_only=True) as conn:
        assert conn.execute("PRAGMA quick_check").fetchone()[0] == "ok"
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
        assert not conn.execute("SELECT 1 FROM track_batches").fetchone()
    return dict(schema=core.schema_version, plans=len(plans), published=len(history), reference=ref["refId"])


if len(sys.argv) == 3 and folder.exists():
    raise ValueError("基线数据目录必须为本轮首次使用")
core = Core(
    folder, clock=lambda: stamp, market_fetch_on_import=False, monitoring_auto=False, start_background=False
)
try:
    print(json.dumps(verify(json.loads(sys.argv[3])) if len(sys.argv) > 3 else prepare(), ensure_ascii=True))
finally:
    core.close()

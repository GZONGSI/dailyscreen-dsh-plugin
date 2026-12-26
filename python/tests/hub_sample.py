"""本机可选回放。只读原型中授权的行情和候选 JSON，不执行或分发原型。"""

from datetime import date
from pathlib import Path
import json

from dailyscreen_plugin.market import store
from dailyscreen_plugin.market.models import Bar, Factor

SAMPLE = (
    Path(__file__).resolve().parents[2]
    / ".scratch/2026-12-26-secondary-screening/prototypes/investment-hub.html"
)


def sample():
    raw = SAMPLE.read_text(encoding="utf8")
    return json.loads(raw.split('id="sample" type="application/json">', 1)[1].split("</script>", 1)[0])


def seed(conn, data):
    """仅在空测试目录回放。样本只有前复权收盘和原量，OHLC 均取收盘，锚点 1。"""
    if conn.execute("SELECT 1 FROM daily_selections LIMIT 1").fetchone():
        raise ValueError("样本只允许写入空测试库")
    days = [date.fromisoformat(d) for d in data["days"]]
    stamp = days[-1].isoformat() + "T09:00:00.000Z"
    for month in sorted({d[:7] for d in data["days"]}):
        store.replace_calendar_month(
            conn,
            month,
            tuple(d for d in days if d.isoformat()[:7] == month),
            source="hub-sample",
            updated_at=stamp,
        )
    for index, stock in enumerate(data["stocks"]):
        sid = stock["s"]
        first = stock["first"]
        created = first + "T02:00:00.000Z"
        conn.execute("INSERT INTO daily_selections VALUES(?,?,?,?)", (sid, first, "sample-" + first, created))
        state = "pending"
        for day, after in stock.get("hist", []):
            conn.execute(
                "INSERT INTO candidate_history(candidate_id,action,from_state,to_state,acted_at) VALUES(?,?,?,?,?)",
                (sid, "sample", state, after, day + "T03:00:00.000Z"),
            )
            state = after
        conn.execute(
            """INSERT INTO candidates(candidate_id,security_id,state,queue_order,first_seen_at,revision)
                        VALUES(?,?,?,?,?,?)""",
            (sid, sid, state, index, created, len(stock.get("hist", []))),
        )
        bars = [
            Bar(sid, d, value, value, value, value, vol)
            for d, value, vol in zip(days, stock["p"], stock["v"])
            if value is not None and vol is not None
        ]
        if bars:
            store.publish(
                conn,
                security_id=sid,
                bars=bars,
                factors=[Factor(days[0], 1)],
                source="hub-sample",
                fetched_at=stamp,
                target=days[-1],
            )

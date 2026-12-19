"""独立工作台计时样本。仅在全新隔离目录正式导入，构造可辨认的合成行情。"""
import json
import sqlite3
import sys
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "python/tests"))
from test_classification_service import Core, stage
from dailyscreen_plugin.market.store import replace_calendar_month


def seed(directory: Path, size: int, days: int):
    if directory.exists() or not directory.name.startswith("data-chart-") or directory.parent not in (
        ROOT / ".local/dev-rework", ROOT / ".local/dev-desktop-rework",
    ):
        raise ValueError("需要全新的隔离目录")
    catalog = json.loads((ROOT / "resources/securities.json").read_text("utf8"))
    codes = [s["code"] for s in catalog["securities"][:size]]
    core = Core(directory, market_fetch_on_import=False)
    try:
        source = stage(core, "代码\n" + "\n".join(codes) + "\n")
        core.execute("chart-import", "web-panel", {"name": "import.submit", "input": {
            "sources": [{"kind": "csv", "name": "chart.csv", "stagingId": source}]}})
        assert core.read("candidate.queue", {})["total"] == size
    finally:
        core.close()
    with sqlite3.connect(directory / "dailyscreen.sqlite3") as db:
        dates = [date(2026, 12, 11) - timedelta(days=i) for i in range(days * 2)]
        dates = [day.isoformat() for day in dates if day.weekday() < 5][:days]
        db.execute("create temp table sample_days(day text, shift real)")
        db.executemany("insert into sample_days values (?,?)", [(d, i % 7) for i, d in enumerate(dates)])
        replace_calendar_month(db, "2026-12", tuple(date.fromisoformat(d) for d in dates if d.startswith("2026-12")),
                               source="fixture", updated_at="2026-12-11")
        db.execute("insert into observation_memberships(security_id,group_id,created_at) select security_id,'default','2026-12-06T01:00:00Z' from candidates")
        db.execute("create temp table sample_stocks as select security_id, 10 + 3 * row_number() over (order by security_id) as price from candidates")
        db.execute("""insert into market_series
            (security_id, adjust, source, series_version, fetched_at, first_date, latest_date,
             row_count, anchor, asof_date, checked_through)
            select security_id,'qfq','fixture',1,'2026-12-11T09:00:00Z',?,?,?,1,?,? from candidates""",
            (dates[-1], dates[0], days, dates[0], dates[0]))
        db.execute("insert into market_factors select security_id,?,?,1 from candidates", (dates[-1], dates[0]))
        db.execute("""insert into market_raw_bars
            select security_id,day,price+shift,price+shift+2,price+shift-2,
                price+shift+case when price%2 then 1 else -1 end,100,10000
            from sample_stocks cross join sample_days""")


if __name__ == "__main__":
    seed(Path(sys.argv[1]).resolve(), int(sys.argv[2]), int(sys.argv[3]))

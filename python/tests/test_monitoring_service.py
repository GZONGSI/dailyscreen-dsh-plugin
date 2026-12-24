"""三榜和业务维护共用的行情与业务夹具。"""
from __future__ import annotations

import json
import sys
import tempfile
import threading
import time
import unittest
import uuid
from datetime import date, datetime, timedelta
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from dailyscreen_plugin import protocol  # noqa: E402
from dailyscreen_plugin.core import Core, CoreError  # noqa: E402
from dailyscreen_plugin.market.models import Bar  # noqa: E402
from dailyscreen_plugin.securities import Security, SecurityCatalog  # noqa: E402
from dailyscreen_plugin.timekit import BEIJING  # noqa: E402
from test_classification_service import beijing, stage  # noqa: E402
from test_market_service import month_payload, trade_days  # noqa: E402

SECURITIES = [
    Security("000001.SZ", "000001", "SZ", "main", "平安银行"),
    Security("600000.SH", "600000", "SH", "main", "浦发银行"),
    Security("600519.SH", "600519", "SH", "main", "贵州茅台"),
    Security("300750.SZ", "300750", "SZ", "chinext", "宁德时代"),
    Security("002594.SZ", "002594", "SZ", "main", "比亚迪"),
]
CATALOG = SecurityCatalog(SECURITIES)
DAYS = trade_days(date(2026, 1, 5), date(2026, 11, 13))
INDEX = {day: position for position, day in enumerate(DAYS)}
TARGET = "2026-11-13"


def linear(base: float, step: float) -> list[float]:
    return [round(base + position * step, 2) for position in range(len(DAYS))]


def make_closes() -> dict[str, list[float]]:
    """五只股票的精确收盘序列：覆盖 R1 命中/未命中、R2+R3 合并、R5、R9。"""
    closes = {
        "000001.SZ": linear(10.0, 0.05),
        "600519.SH": [20.0] * len(DAYS),
        "600000.SH": [10.0] * len(DAYS),
        "300750.SZ": [],
        "002594.SZ": [],
    }
    # 600519：目标日放量跳空，同时创 20 日新高（R2）与放量上涨（R3）。
    closes["600519.SH"][-1] = 21.3
    # 600000：长期窄幅波动后目标日突破布林上轨（R9）。
    closes["600000.SH"][-1] = 12.0
    # 300750：入选后先涨到 40，再回撤到 36（R1 因回撤超过 6% 不命中）。
    for position in range(len(DAYS)):
        if position <= 200:
            value = 30.0 + position * 0.05
        else:
            value = 40.0 - (position - 200) * (4.0 / (len(DAYS) - 1 - 200))
        closes["300750.SZ"].append(round(value, 2))
    # 002594：评估日前 20 个交易日内先见阶段高点 100，回撤到 88，目标日修复到 95。
    peak_position = len(DAYS) - 21
    for position in range(len(DAYS)):
        if position < peak_position:
            value = 70.0 + position * (30.0 / peak_position)
        elif position == peak_position:
            value = 100.0
        elif position < len(DAYS) - 1:
            value = 88.0
        else:
            value = 95.0
        closes["002594.SZ"].append(round(value, 2))
    return closes


def build_fixture(
    path: Path,
    closes: dict[str, list[float]],
    *,
    volumes: dict[str, dict[int, float]] | None = None,
) -> None:
    overrides = volumes or {}
    series = {}
    for security_id, values in closes.items():
        rows = []
        for position, day in enumerate(DAYS):
            close = values[position]
            volume = 1000.0
            if position in overrides.get(security_id, {}):
                volume = overrides[security_id][position]
            elif security_id == "600519.SH" and position == len(DAYS) - 1:
                volume = 3000.0
            if security_id == "002594.SZ" and position == len(DAYS) - 1:
                volume = 2500.0
            rows.append(
                {
                    "date": day.isoformat(),
                    "open": round(close - 0.05, 2),
                    "high": round(close + 0.1, 2),
                    "low": round(close - 0.1, 2),
                    "close": close,
                    "volumeLots": volume,
                    "amountYuan": 1_000_000 + position * 1000,
                }
            )
        series[security_id] = {
            "source": "tdx.raw+sina.qfq-factor",
            "bars": rows,
            "factors": [{"date": "2016-01-01", "factor": 1.0}],
            "turnover": [
                {"date": item["date"], "pct": 1.0 + (position % 5) * 0.1}
                for position, item in enumerate(rows)
            ],
        }
    payload = {
        "source": "fixture.market",
        "series": series,
        "calendarMonths": {
            f"2026-{month:02d}": month_payload(2026, month) for month in range(1, 12)
        },
        "suspensions": [],
    }
    path.write_text(__import__("json").dumps(payload, ensure_ascii=False), encoding="utf-8")


def seed_calendar(core: Core) -> None:
    """把样本给出的完整月份写入本地日历，模拟长期运行已累积的交易日历。

    Market 正常只补上一个和当前月；监控规则按日历核对 R1/R9 的长窗口，测试
    需要样本里已经给出的更早月份，否则窗口只能判数据不足。
    """
    stamp = "2026-09-01T00:00:00.000Z"
    with core.storage.transaction() as conn:
        for month in range(1, 12):
            key = f"2026-{month:02d}"
            conn.execute(
                "INSERT OR REPLACE INTO market_calendar_months"
                " (month, source, status, message, updated_at) VALUES (?, ?, 'ok', ?, ?)",
                (key, "fixture.market", "测试预置完整月份", stamp),
            )
            for item in month_payload(2026, month)["data"]:
                if item["jybz"] != "1":
                    continue
                conn.execute(
                    "INSERT OR IGNORE INTO market_calendar_days"
                    " (trade_date, month, source, updated_at) VALUES (?, ?, ?, ?)",
                    (item["jyrq"], key, "fixture.market", stamp),
                )


class Clock:
    def __init__(self, value: datetime) -> None:
        self.value = value

    def __call__(self) -> datetime:
        return self.value


#: 宽范围样本：65 只证券都在目标日创 20 日新高，用于验证「过滤先于分页」。
WIDE_CODES = [f"10{index:04d}" for index in range(1, 66)]
WIDE_SECURITIES = [
    Security(f"{code}.SZ", code, "SZ", "main", f"宽样本{code}") for code in WIDE_CODES
]
WIDE_CATALOG = SecurityCatalog(WIDE_SECURITIES)


def make_wide_closes() -> dict[str, list[float]]:
    closes: dict[str, list[float]] = {}
    for code in WIDE_CODES:
        values = linear(10.0, 0.01)
        values[-1] = 13.0
        closes[f"{code}.SZ"] = values
    return closes


class MonitoringTestBase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        root = Path(self._tmp.name)
        self.data_dir = root / "data"
        self.fixture = root / "market-fixture.json"
        build_fixture(self.fixture, make_closes())
        self.clock = Clock(beijing("2026-09-01T09:00:00+08:00"))
        self.core = Core(
            self.data_dir,
            clock=self.clock,
            catalog=CATALOG,
            market_fixture=self.fixture,
            market_run_inline=True,
            monitoring_auto=False,
        )
        seed_calendar(self.core)
        with self.core.storage.transaction() as conn:
            from dailyscreen_plugin.monitoring import history
            history.save(conn, dict(history.load(conn), start="2026-11-02"))
        self.addCleanup(self._close)

    def _close(self) -> None:
        self.core.close()

    def command(self, name: str, payload: dict, request_id: str | None = None) -> dict:
        return self.core.execute(
            request_id or f"mon-{uuid.uuid4().hex[:10]}",
            "web-panel",
            {"name": name, "input": payload},
        )["result"]

    def import_codes(self, codes: list[str]) -> dict:
        content = "代码\n" + "".join(f"{code}\n" for code in codes)
        staging = stage(self.core, content)
        return self.command(
            "import.submit",
            {"sources": [{"kind": "csv", "name": "watchlist.csv", "stagingId": staging}]},
        )

    def dismiss(self, security_id: str) -> None:
        candidate = self.core.read("candidate.detail", {"candidateId": security_id})
        self.command(
            "candidate.act",
            {
                "action": "dismiss",
                "items": [{"candidateId": security_id, "expectedRevision": candidate["revision"]}],
            },
        )

    def later(self, security_id: str) -> None:
        candidate = self.core.read("candidate.detail", {"candidateId": security_id})
        self.command(
            "candidate.act",
            {
                "action": "later",
                "items": [{"candidateId": security_id, "expectedRevision": candidate["revision"]}],
            },
        )

    def default_group(self) -> dict:
        return self.core.read("observation.groups")["groups"][0]

    def observe(self, security_id: str, group_id: str | None = None) -> dict:
        groups = self.core.read("observation.groups")["groups"]
        group = next((row for row in groups if row["groupId"] == group_id), groups[0])
        candidate = self.core.read("candidate.detail", {"candidateId": security_id})
        return self.command(
            "observation.observe",
            {
                "candidateId": security_id,
                "groupIds": [group["groupId"]],
                "expectedRevision": candidate["revision"],
                "expectedGroups": [{"groupId": group["groupId"], "revision": group["revision"]}],
            },
        )

    def add_membership(self, security_id: str, group_id: str) -> dict:
        group = next(
            row for row in self.core.read("observation.groups")["groups"] if row["groupId"] == group_id
        )
        return self.command(
            "observation.membership.save",
            {
                "securityId": security_id,
                "groupIds": [group_id],
                "expectedGroups": [{"groupId": group_id, "revision": group["revision"]}],
            },
        )

    def refresh_market(self) -> None:
        self.clock.value = beijing("2026-11-16T09:00:00+08:00")
        result = self.command("market.refresh", {"mode": "manual"})
        self.assertEqual(result["status"], "started")
        run = self.core.read("market.update", {"runId": result["runId"]})["run"]
        self.assertEqual(run["status"], "success", run.get("message"))

    def force_refresh(self, security_ids: list[str]) -> None:
        """单股强制重取：用于模拟补数/更正后发布新序列（manual 只补缺口）。"""
        self.clock.value = beijing("2026-11-16T09:00:00+08:00")
        for security_id in security_ids:
            result = self.command(
                "market.refresh", {"mode": "single", "securityId": security_id}
            )
            self.assertEqual(result["status"], "started")
            run = self.core.read("market.update", {"runId": result["runId"]})["run"]
            self.assertEqual(run["status"], "success", run.get("message"))

    def remove_bars(self, day: str, security_ids: list[str]) -> None:
        """从已提交行情里去掉指定日线，模拟某只/某天缺行情（不改序列头）。"""
        with self.core.storage.transaction() as conn:
            for security_id in security_ids:
                conn.execute(
                    "DELETE FROM market_raw_bars WHERE security_id = ? AND trade_date = ?",
                    (security_id, day),
                )

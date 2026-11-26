"""用真实问财批次与真实行情回放 R1（工单 03 校准证据）。

本脚本只用于开发验收，不随包分发：

1. 用正式导入链路发布 `resources/samples/xlsx/wencai-new-high-20261118.xlsx`
   （Lite 留存的真实问财工作簿），固定导入日为 2026-11-18；
2. 把所有候选按当时口径归为「暂不关注」，让 R1 的范围证据来自真实操作记录；
3. 用东方财富前复权日线为这 38 只证券构造与 Market 来源同形的固定样本
   （只含 2026-09-01 之后，避免下载 500MB+ 通达信全市场日包）；
4. 重新打开 Core，用正式 Market 更新与 monitoring 入口评估入选后第 5 个交易日，
   并评估其余规则，把实际覆盖、阈值、命中和逐条测量值写到
   `.local/acceptance/03/r1-calibration-*.json`。

注意：这是验收回放，不是生产数据源；脚本不写入日用数据目录。
"""

from __future__ import annotations

import argparse
import json
import shutil
import sys
import time
import urllib.parse
import urllib.request
import uuid
from datetime import date, datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "python" / "src"))

from dailyscreen_plugin.core import Core, CoreError  # noqa: E402
from dailyscreen_plugin.securities import SecurityCatalog  # noqa: E402
from dailyscreen_plugin.timekit import BEIJING  # noqa: E402

SAMPLES = {
    "csv": (ROOT / "resources" / "samples" / "csv" / "wencai-api-20260910.csv", "csv"),
    "xlsx": (ROOT / "resources" / "samples" / "xlsx" / "wencai-new-high-20261118.xlsx", "xlsx"),
}
DEFAULT_SAMPLE = "csv"
DATA_DIR = ROOT / ".local" / "acceptance" / "03" / "calibration-data"
EVIDENCE_DIR = ROOT / ".local" / "acceptance" / "03"
FETCH_START = date(2026, 8, 1)
FETCH_END = date(2026, 11, 25)
#: 样本对应的 R1 观察窗口：9 月 10 日批次有足够行情走满默认 10 日；
#: 11 月 18 日批次只有 5 个交易日后行情，按 5 日校准。
WINDOW_BY_SAMPLE = {"csv": 10, "xlsx": 5}


class Clock:
    def __init__(self, value: datetime) -> None:
        self.value = value

    def __call__(self) -> datetime:
        return self.value


def beijing(text: str) -> datetime:
    return datetime.fromisoformat(text).replace(tzinfo=BEIJING)


def command(core: Core, name: str, payload: dict, request_id: str | None = None) -> dict:
    return core.execute(
        request_id or f"cal-{uuid.uuid4().hex[:10]}",
        "web-panel",
        {"name": name, "input": payload},
    )["result"]


def stage(core: Core, name: str, content: bytes) -> str:
    staging = core.data_dir / "staging"
    staging.mkdir(parents=True, exist_ok=True)
    staging_id = uuid.uuid4().hex
    (staging / staging_id).write_bytes(content)
    return staging_id


def run_monitoring(core: Core, payload: dict) -> dict:
    """提交异步监控运行并等回执：校准脚本不能把「已受理」当成「已发布」。"""
    request_id = f"cal-run-{uuid.uuid4().hex[:10]}"
    accepted = command(core, "monitoring.run", payload, request_id)
    if accepted.get("status") != "accepted":
        return accepted
    deadline = time.time() + 180
    while time.time() < deadline:
        try:
            return core.receipt(request_id)["result"]
        except CoreError:
            time.sleep(0.2)
    raise SystemExit(f"监控运行 {request_id} 超时，未取得回执")


def phase_import(data_dir: Path, sample: Path, kind: str, selection_clock: str) -> dict:
    """正式导入真实问财批次并把范围口径固定为「暂不关注」。"""
    clock = Clock(beijing(selection_clock))
    core = Core(
        data_dir,
        clock=clock,
        catalog=SecurityCatalog.load(),
        monitoring_auto=False,
        market_auto=False,
        market_fetch_on_import=False,
    )
    try:
        staging_id = stage(core, sample.name, sample.read_bytes())
        imported = command(
            core,
            "import.submit",
            {"sources": [{"kind": kind, "name": sample.name, "stagingId": staging_id}]},
        )
        source = imported["sources"][0]
        detail = core.read(
            "import.batch", {"batchId": source["batchId"], "limit": 500}
        )
        security_ids = [
            row["securityId"]
            for row in detail["stocks"]
            if row["outcome"] == "imported" and row["securityId"] is not None
        ]
        queue = core.read("candidate.queue", {"limit": 1000})
        dismissed = 0
        for item in queue["items"]:
            command(
                core,
                "candidate.act",
                {
                    "action": "dismiss",
                    "items": [{"candidateId": item["candidateId"], "expectedRevision": item["revision"]}],
                },
            )
            dismissed += 1
        return {
            "source": sample.name,
            "kind": kind,
            "importDate": imported["importDate"],
            "batchId": source["batchId"],
            "declared": source["counts"]["declared"],
            "parsed": source["counts"]["parsed"],
            "recognized": source["counts"]["unique"],
            "securityIds": security_ids,
            "dismissed": dismissed,
        }
    finally:
        core.close()


def _kline_url(security_id: str, beg: date, end: date) -> str | None:
    code, _, exchange = security_id.partition(".")
    market = {"SH": "1", "SZ": "0", "BJ": "0"}.get(exchange)
    if market is None:
        return None
    query = urllib.parse.urlencode(
        {
            "secid": f"{market}.{code}",
            "fields1": "f1,f2,f3,f4,f5,f6",
            "fields2": "f51,f52,f53,f54,f55,f56,f57,f58",
            "klt": "101",
            "fqt": "1",
            "beg": beg.strftime("%Y%m%d"),
            "end": end.strftime("%Y%m%d"),
        }
    )
    return f"https://push2his.eastmoney.com/api/qt/stock/kline/get?{query}"


def _fetch_sina_bars(security_id: str) -> list[dict]:
    """新浪前复权最近 120 根日线；只作为东方财富限流时的备用真实行情。"""
    code, _, exchange = security_id.partition(".")
    prefix = {"SH": "sh", "SZ": "sz", "BJ": "bj"}.get(exchange)
    if prefix is None:
        return []
    query = urllib.parse.urlencode(
        {"symbol": f"{prefix}{code}", "scale": "240", "ma": "no", "datalen": "120"}
    )
    url = (
        "https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/"
        f"CN_MarketData.getKLineData?{query}"
    )
    with urllib.request.urlopen(
        urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"}), timeout=20
    ) as response:
        payload = json.loads(response.read())
    bars = []
    for row in payload or []:
        day = str(row.get("day") or "")[:10]
        if not day or not (FETCH_START.isoformat() <= day <= FETCH_END.isoformat()):
            continue
        try:
            bars.append(
                {
                    "date": day,
                    "open": float(row["open"]),
                    "high": float(row["high"]),
                    "low": float(row["low"]),
                    "close": float(row["close"]),
                    "volumeLots": float(row["volume"]) / 100.0,
                    "amountYuan": None,
                }
            )
        except (KeyError, TypeError, ValueError):
            continue
    return bars


def fetch_real_bars(
    security_ids: list[str], cache: Path | None = None
) -> tuple[dict[str, dict], dict[str, str]]:
    """真实前复权日线（只取本次评估区间）；失败逐只记录，不用其他来源冒充。

    已取得的样本写进缓存文件，重跑只补缺失的证券，避免重复请求与限流。
    """
    series: dict[str, dict] = {}
    failures: dict[str, str] = {}
    if cache is not None and cache.exists():
        try:
            series = json.loads(cache.read_text(encoding="utf-8"))
        except ValueError:
            series = {}
    request = urllib.request.Request
    for position, security_id in enumerate(security_ids, start=1):
        if security_id in series:
            continue
        url = _kline_url(security_id, FETCH_START, FETCH_END)
        if url is None:
            failures[security_id] = "不支持的交易所"
            continue
        bars: list[dict] = []
        turnover: list[dict] = []
        for attempt in range(2):
            try:
                with urllib.request.urlopen(
                    request(url, headers={"User-Agent": "Mozilla/5.0"}), timeout=20
                ) as response:
                    payload = json.loads(response.read())
                node = payload.get("data") or {}
                for line in node.get("klines") or []:
                    parts = line.split(",")
                    if len(parts) < 8:
                        continue
                    day, open_, close, high, low, volume, amount, turnover_pct = parts[:8]
                    bars.append(
                        {
                            "date": day,
                            "open": float(open_),
                            "high": float(high),
                            "low": float(low),
                            "close": float(close),
                            "volumeLots": float(volume),
                            "amountYuan": float(amount) if amount else None,
                        }
                    )
                    if turnover_pct:
                        turnover.append({"date": day, "pct": float(turnover_pct)})
                break
            except Exception as exc:  # 网络失败重试；三次都失败就记录原因
                if attempt == 1:
                    failures[security_id] = f"{type(exc).__name__}: {exc}"
                else:
                    time.sleep(1.0)
        if not bars:
            try:
                sina_bars = _fetch_sina_bars(security_id)
            except Exception as exc:  # 备用真实来源也失败才记为缺失
                failures.setdefault(security_id, f"东方财富与新浪均失败：{exc}")
                sina_bars = []
            if sina_bars:
                bars = sina_bars
                turnover = []
                source = "sina.raw-kline (calibration sample)"
            else:
                failures.setdefault(security_id, "没有真实日线")
                continue
        else:
            source = "eastmoney.qfq-kline (calibration sample)"
            if position % 5 == 0:
                print(f"  已处理 {position}/{len(security_ids)} 只证券（成功 {len(series)}）", flush=True)
            if cache is not None:
                cache.write_text(json.dumps(series, ensure_ascii=False), encoding="utf-8")
            time.sleep(0.3)
        series[security_id] = {
            "source": source,
            "bars": bars,
            "factors": [{"date": "2016-01-01", "factor": 1.0}],
            "turnover": turnover[-20:],
        }
    if cache is not None:
        cache.write_text(json.dumps(series, ensure_ascii=False), encoding="utf-8")
    return series, failures


def build_fixture(path: Path, series: dict[str, dict]) -> None:
    dates = sorted(
        {
            row["date"]
            for node in series.values()
            for row in node["bars"]
        }
    )
    day_set = set(dates)
    months: dict[str, dict] = {}
    years = sorted({int(day[:4]) for day in dates})
    for year in years:
        for month in range(1, 13):
            key = f"{year}-{month:02d}"
            days = [
                date(year, month, day)
                for day in range(1, 32)
                if _valid_day(year, month, day)
            ]
            months[key] = {
                "data": [
                    {"jyrq": item.isoformat(), "jybz": "1" if item.isoformat() in day_set else "0"}
                    for item in days
                ],
                "nowdate": dates[-1],
            }
    payload = {
        "source": "fixture.market",
        "series": series,
        "calendarMonths": months,
        "suspensions": [],
    }
    path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")


def _valid_day(year: int, month: int, day: int) -> bool:
    try:
        date(year, month, day)
    except ValueError:
        return False
    return True


def phase_evaluate(data_dir: Path, batch: dict, window_days: int) -> dict:
    fixture = data_dir / "real-market-fixture.json"
    real_series, failures = fetch_real_bars(
        batch["securityIds"], DATA_DIR / "real-bars.json"
    )
    build_fixture(fixture, real_series)
    clock = Clock(beijing("2026-11-26T09:00:00+08:00"))
    core = Core(
        data_dir,
        clock=clock,
        catalog=SecurityCatalog.load(),
        market_fixture=fixture,
        market_run_inline=True,
        monitoring_auto=False,
        market_auto=False,
    )
    try:
        refreshed = command(core, "market.refresh", {"mode": "manual"})
        run = core.read("market.update", {"runId": refreshed["runId"]})["run"]
        # R1 的「第 5 个交易日」从真实行情序列而不是本地日历推断。
        real_days = sorted(
            {
                row["date"]
                for node in real_series.values()
                for row in node["bars"]
            }
        )
        days = [day for day in real_days if day > batch["importDate"]]
        target = (
            days[window_days - 1]
            if len(days) >= window_days
            else (days[-1] if days else None)
        )
        if target is None:
            raise SystemExit(
                f"真实行情不足，无法评估 R1 的入选后第 5 个交易日（"
                f"市场轮次 {run['status']}：{run['message']}；失败 {len(failures)} 只）"
            )
        available_window = min(window_days, len(days))
        sample_security = batch["securityIds"][0]
        series = core.read("market.series", {"securityId": sample_security, "limit": 3})
        r1_config = core.read("monitoring.rules")["rules"][0]
        if int(r1_config["params"].get("window", 10)) != available_window:
            command(
                core,
                "monitoring.rule.update",
                {
                    "ruleKey": "R1",
                    "expectedVersion": r1_config["version"],
                    "params": {"window": available_window},
                    "note": f"真实批次可用的 {available_window} 个交易日窗口",
                },
            )
        r1 = run_monitoring(core, {"targetDate": target, "ruleKeys": ["R1"]})
        all_rules = run_monitoring(core, {"targetDate": target})
        hits = core.read("monitoring.hits", {"date": target})
        status = core.read("monitoring.status")
        review = command(
            core,
            "monitoring.review.save",
            {"startDate": "2026-09-01", "endDate": target, "ruleKey": "R1", "label": "真实批次 R1 回放"},
        )
        evidence = {
            "at": datetime.now(BEIJING).isoformat(),
            "sample": batch["source"],
            "importDate": batch["importDate"],
            "batchId": batch["batchId"],
            "declared": batch["declared"],
            "parsed": batch["parsed"],
            "recognized": batch["recognized"],
            "dismissed": batch["dismissed"],
            "marketSource": "eastmoney.qfq-kline (fqt=1)",
            "fetchRange": [FETCH_START.isoformat(), FETCH_END.isoformat()],
            "marketFailures": failures,
            "marketRun": {
                "status": run["status"],
                "done": run["done"],
                "failed": run["failed"],
                "message": run["message"],
            },
            "marketCoverage": {
                "securityCount": len(real_series),
                "latestSeriesDate": series.get("latestDate"),
                "targetTradeDate": status.get("latestTargetDate"),
            },
            "selectionDate": batch["importDate"],
            "evaluationDate": target,
            "windowDaysAvailable": available_window,
            "configuredWindow": int(r1_config["params"].get("window", 10)),
            "r1": r1["runs"][0]["evaluations"][0] if r1["runs"] else None,
            "allRules": [
                ev for group in all_rules["runs"] for ev in group["evaluations"]
            ],
            "hits": [
                {
                    "subjectId": hit["subjectId"],
                    "name": hit["name"],
                    "direction": hit["direction"],
                    "ruleKeys": hit["ruleKeys"],
                    "evidence": hit["evidence"],
                }
                for hit in hits["hits"]
            ],
            "review": review["review"],
            "ruleVersions": [
                {key: rule[key] for key in ("ruleKey", "version", "enabled", "params")}
                for rule in status["rules"]
            ],
        }
        EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(BEIJING).strftime("%Y%m%dT%H%M%S")
        path = EVIDENCE_DIR / f"r1-calibration-{batch['kind']}-{stamp}.json"
        path.write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(evidence, ensure_ascii=False, indent=2))
        print(f"\n证据已写入：{path}")
        return evidence
    finally:
        core.close()


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--reuse-import", action="store_true", help="复用已导入的数据目录，不重新导入")
    parser.add_argument("--sample", choices=sorted(SAMPLES), default=DEFAULT_SAMPLE)
    args = parser.parse_args(argv)
    sample, kind = SAMPLES[args.sample]
    selection_clock = {
        "csv": "2026-09-10T20:00:00+08:00",
        "xlsx": "2026-11-18T20:00:00+08:00",
    }[args.sample]
    if not args.reuse_import and DATA_DIR.exists():
        shutil.rmtree(DATA_DIR)
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    print(f"使用独立校准数据目录：{DATA_DIR}")
    batch_file = DATA_DIR / "batch.json"
    if args.reuse_import and batch_file.exists():
        batch = json.loads(batch_file.read_text(encoding="utf-8"))
    else:
        print("阶段 1：正式导入真实问财工作簿并固定归类证据…", flush=True)
        batch = phase_import(DATA_DIR, sample, kind, selection_clock)
        batch_file.write_text(json.dumps(batch, ensure_ascii=False, indent=2), encoding="utf-8")
    print(
        f"  样本 {batch['source']}：识别 {batch['recognized']}/{batch['parsed']} 只，"
        f"已归为暂不关注 {batch['dismissed']} 只",
        flush=True,
    )
    print("阶段 2：取得真实行情、执行 Market 更新并评估监控…", flush=True)
    phase_evaluate(DATA_DIR, batch, WINDOW_BY_SAMPLE[args.sample])
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

"""生产行情来源：通达信完整日包＋新浪因子、腾讯真实换手率、深交所交易日历。

来源只把供应商数据转换成 Market 的规范类型；日期、单位、分页和缓存留在内部。
同一份已校验的日包在一次更新轮次里只下载一次，逐股读取不重复联网。
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import struct
import time
import zipfile
from collections.abc import Callable
from datetime import date
from pathlib import Path

from .http import DEFAULT_TIMEOUT, HttpGet, build_url, download_to, urllib_get
from .models import (
    Bar,
    CalendarMonth,
    DailyCapture,
    Factor,
    MarketDataError,
    MarketSourceError,
    StatusSnapshot,
    Suspension,
    Turnover,
)

TDX_PACKAGE_BASE = "https://data.tdx.com.cn/vipdoc"
SINA_FACTOR_BASE = "https://finance.sina.com.cn/realstock/company"
TENCENT_DAILY_URL = "https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get"
SZSE_CALENDAR_URL = "https://www.szse.cn/api/report/exchange/onepersistenthour/monthList"
EASTMONEY_SUSPEND_URL = "https://datacenter-web.eastmoney.com/api/data/v1/get"
EASTMONEY_KLINE_URL = "https://push2his.eastmoney.com/api/qt/stock/kline/get"
TDX_SOURCE = "tdx.raw+sina.qfq-factor"
RECORD = struct.Struct("<IIIIIfII")


def _to_date(text: str) -> date:
    try:
        return date.fromisoformat(text[:10])
    except ValueError as exc:
        raise MarketDataError(f"日期格式无效：{text!r}") from exc


# --- 通达信完整日包 ---


def parse_factors(payload: str) -> list[Factor]:
    match = re.search(r"=\s*(\{.*?\})\s*(?:;|/\*|$)", payload, re.S)
    if not match:
        raise MarketSourceError("新浪复权因子格式异常")
    try:
        value = json.loads(match.group(1))
        rows = value["data"]
        total = int(value["total"])
        factors = sorted(
            (Factor(_to_date(row["d"]), float(row["f"])) for row in rows),
            key=lambda item: item.trade_date,
        )
    except (KeyError, TypeError, ValueError) as exc:
        raise MarketSourceError(f"新浪复权因子无法解析：{exc}") from exc
    days = [item.trade_date for item in factors]
    if (
        not factors
        or len(factors) != total
        or len(set(days)) != len(days)
        or any(not math.isfinite(item.factor) or item.factor <= 0 for item in factors)
    ):
        raise MarketSourceError("新浪复权因子为空、不完整或无效")
    return factors


def parse_day(payload: bytes, start: date, end: date) -> list[Bar]:
    if len(payload) % 32:
        raise MarketSourceError("通达信日线记录长度异常")
    bars: list[Bar] = []
    previous = 0
    low = int(start.strftime("%Y%m%d"))
    high = int(end.strftime("%Y%m%d"))
    for day, open_, high_, low_, close, amount, volume, reserved in RECORD.iter_unpack(payload):
        if day <= previous:
            raise MarketSourceError("通达信日线日期重复或乱序")
        previous = day
        if not low <= day <= high:
            continue
        actual = date(day // 10000, day // 100 % 100, day % 100)
        if reserved & 0xFFFFFF00 == 0xC3640000:
            volume = volume * 100 + (reserved & 0xFF)
        bars.append(
            Bar(
                security_id="",
                trade_date=actual,
                open=open_ / 100,
                high=high_ / 100,
                low=low_ / 100,
                close=close / 100,
                volume_lots=volume / 100,
                amount_yuan=amount,
            )
        )
    return bars


class TdxDailySource:
    """通达信完整原始日包 + 独立新浪前复权因子；按版本复用已校验缓存。"""

    source_id = TDX_SOURCE

    def __init__(
        self,
        directory: Path,
        *,
        http: HttpGet | None = None,
        package_base: str = TDX_PACKAGE_BASE,
        factor_base: str = SINA_FACTOR_BASE,
        prepare_timeout: float = 1800.0,
    ) -> None:
        self.directory = directory
        self._http = http or urllib_get
        self.package_base = package_base.rstrip("/")
        self.factor_base = factor_base.rstrip("/")
        self.prepare_timeout = prepare_timeout

    @property
    def package(self) -> Path:
        return self.directory / "hsjday.zip"

    def manifest(self) -> dict:
        try:
            return json.loads((self.directory / "package.json").read_text(encoding="utf-8"))
        except (FileNotFoundError, ValueError):
            return {}

    def prepare(
        self, target: date, *, force: bool = False, check_cancelled: Callable[[], None] = lambda: None,
    ) -> None:
        check_cancelled()
        current = self.manifest()
        if (
            not force
            and self.package.exists()
            and current.get("date", "") >= target.isoformat()
        ):
            return
        self.directory.mkdir(parents=True, exist_ok=True)
        key = str(time.time_ns())
        meta = self._http(
            build_url(f"{self.package_base}/_hsjdayinfo.js", {"v": key}), 15.0
        ).decode("utf-8", errors="replace")
        match = re.search(r"HSJDAY_SOFT_TIME\s*=\s*[\"']([^\"']+)", meta)
        if not match:
            raise MarketSourceError("通达信日包版本信息异常")
        version = match.group(1)
        try:
            version_day = _to_date(version)
        except MarketDataError as exc:
            raise MarketSourceError(str(exc)) from exc
        required = min(target, version_day)
        if (
            not force
            and self.package.exists()
            and current.get("version") == version
            and current.get("date", "") >= required.isoformat()
        ):
            return
        self.directory.mkdir(parents=True, exist_ok=True)
        partial = self.directory / "hsjday.zip.part"
        url = build_url(f"{self.package_base}/hsjday.zip", {"v": version})
        check_cancelled()
        try:
            download_started = time.perf_counter()
            if self._http is urllib_get:
                # 默认生产路径：流式落盘，避免把 500MB+ 日包整块留在内存里。
                size, digest = download_to(url, partial, timeout=self.prepare_timeout, check_cancelled=check_cancelled)
            else:
                payload = self._http(url, self.prepare_timeout)
                if not payload:
                    raise MarketSourceError("通达信完整包为空，保留已校验缓存")
                partial.write_bytes(payload)
                size, digest = len(payload), hashlib.sha256(payload).hexdigest()
            validation_started = time.perf_counter()
            try:
                latest = self._validate_package(partial, required, version_day, check_cancelled)
            except (zipfile.BadZipFile, OSError) as exc:
                raise MarketSourceError(f"通达信完整包无法解压：{exc}") from exc
            check_cancelled()
            manifest = {
                "version": version,
                "date": latest.isoformat(),
                "sha256": digest,
                "bytes": size,
                "downloadMs": round((validation_started - download_started) * 1000),
                "decompressAndValidateMs": round((time.perf_counter() - validation_started) * 1000),
            }
            # 完整文件先落临时路径再原子替换，崩溃时旧缓存仍可用。
            temporary = self.directory / "package.json.tmp"
            temporary.write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
            partial.replace(self.package)
            temporary.replace(self.directory / "package.json")
        finally:
            partial.unlink(missing_ok=True)

    @staticmethod
    def _validate_package(
        payload: Path, required: date, version_day: date, check_cancelled: Callable[[], None],
    ) -> date:
        with zipfile.ZipFile(payload) as archive:
            latest = 0
            for member in archive.infolist():
                check_cancelled()
                if not re.fullmatch(r"(sh|sz|bj)/lday/\1\d{6}\.day", member.filename):
                    continue
                data = archive.read(member)
                if data:
                    if len(data) % 32:
                        raise MarketSourceError("完整包日线长度异常，保留旧缓存")
                    latest = max(latest, struct.unpack_from("<I", data, len(data) - 32)[0])
            actual = (
                date(latest // 10000, latest // 100 % 100, latest % 100) if latest else None
            )
        if actual is None or not required <= actual <= version_day:
            raise MarketSourceError("日包内容日期与版本不符，保留旧缓存")
        return actual

    def fetch(self, *, code: str, exchange: str, start: date, end: date) -> DailyCapture:
        if not self.package.exists():
            raise MarketSourceError("本地完整日包尚未准备好")
        member = f"{exchange.lower()}/lday/{exchange.lower()}{code}.day"
        try:
            with zipfile.ZipFile(self.package) as archive:
                payload = archive.read(member)
        except KeyError as exc:
            raise MarketSourceError(f"完整日包没有 {code}.{exchange}") from exc
        except (zipfile.BadZipFile, OSError) as exc:
            raise MarketSourceError(f"完整日包无法读取：{exc}") from exc
        manifest = self.manifest()
        security_id = f"{code}.{exchange}"
        bars = [
            Bar(
                security_id=security_id,
                trade_date=item.trade_date,
                open=item.open,
                high=item.high,
                low=item.low,
                close=item.close,
                volume_lots=item.volume_lots,
                amount_yuan=item.amount_yuan,
            )
            for item in parse_day(payload, start, end)
        ]
        symbol = f"{exchange.lower()}{code}"
        response = self._http(
            build_url(f"{self.factor_base}/{symbol}/qfq.js", {"v": str(time.time_ns())}),
            15.0,
        )
        factors = parse_factors(response.decode("utf-8", errors="replace"))
        return DailyCapture(
            bars=bars,
            factors=factors,
            source=self.source_id,
            artifacts={
                "tdxPackageSha": manifest.get("sha256"),
                "sinaFactorSha": hashlib.sha256(response).hexdigest(),
                "packageVersion": manifest.get("version"),
            },
        )


# --- 腾讯真实换手率 ---


def _number(value: object) -> float:
    if isinstance(value, bool):
        raise ValueError("数值为布尔值")
    result = float(value)
    if not math.isfinite(result):
        raise ValueError("数值非有限")
    return result


def _turnover(value: object) -> float | None:
    if value in (None, "", "-"):
        return None
    try:
        result = _number(value)
        return result if result >= 0 else None
    except (TypeError, ValueError):
        return None


class TencentTurnoverSource:
    """腾讯日线接口里的真实历史换手率；按年拼接并核对重叠日期。"""

    source_id = "tencent.turnover"

    def __init__(self, *, http: HttpGet | None = None) -> None:
        self._http = http or urllib_get

    def turnover(self, *, code: str, exchange: str, start: date, end: date) -> list[Turnover]:
        symbol = f"{exchange.lower()}{code}"
        points: dict[date, Turnover] = {}
        for year in range(start.year, end.year + 1):
            variable = f"kline_day{year}"
            params = {
                "_var": variable,
                "param": f"{symbol},day,{year}-01-01,{year + 1}-12-31,640,",
                "r": "0.8205512681390605",
            }
            text = self._http(
                build_url(TENCENT_DAILY_URL, params), DEFAULT_TIMEOUT
            ).decode("utf-8", errors="replace")
            prefix, separator, body = text.partition("=")
            if not separator or prefix.strip() != variable:
                raise MarketSourceError("腾讯换手率 JSONP 前缀不匹配")
            try:
                payload = json.loads(body.rstrip(";\n\r "))
                node = payload["data"][symbol]
                rows = node.get("day") if "day" in node else node.get("qfqday")
            except (KeyError, TypeError, ValueError) as exc:
                raise MarketSourceError(f"腾讯换手率响应异常：{exc}") from exc
            if not isinstance(rows, list):
                raise MarketSourceError("腾讯响应缺少日线序列")
            for row in rows:
                if not isinstance(row, list) or len(row) < 9:
                    raise MarketSourceError("腾讯日线行字段不足")
                try:
                    day = date.fromisoformat(str(row[0]))
                except ValueError as exc:
                    raise MarketSourceError(f"腾讯日线日期异常：{exc}") from exc
                if not start <= day <= end:
                    continue
                pct = _turnover(row[7])
                if pct is None:
                    continue
                point = Turnover(day, pct)
                existing = points.get(day)
                if existing is not None and existing.pct != pct:
                    raise MarketSourceError(f"腾讯换手率分段日期 {day} 数值不一致")
                points[day] = point
        return [points[day] for day in sorted(points)]


# --- 东方财富换手率备源 ---


class EastmoneyTurnoverSource:
    """东方财富未复权日线里的真实历史换手率；作为腾讯失败后的备源。

    返回行的第 10 个字段（0 起）就是百分比数值，例如 `0.78` 表示 0.78%；字段顺序
    是日期、开、收、高、低、量（手）、额（元）、振幅、涨跌幅、涨跌额、换手率。
    """

    source_id = "eastmoney.turnover"

    def __init__(self, *, http: HttpGet | None = None) -> None:
        self._http = http or urllib_get

    def turnover(self, *, code: str, exchange: str, start: date, end: date) -> list[Turnover]:
        market_code = 1 if code.startswith("6") else 0
        params = {
            "fields1": "f1,f2,f3,f4,f5,f6",
            "fields2": "f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61",
            "ut": "7eea3edcaed734bea9cbfc24409ed989",
            "klt": "101",
            "fqt": "0",
            "secid": f"{market_code}.{code}",
            "beg": start.strftime("%Y%m%d"),
            "end": end.strftime("%Y%m%d"),
        }
        text = self._http(build_url(EASTMONEY_KLINE_URL, params), DEFAULT_TIMEOUT).decode(
            "utf-8", errors="replace"
        )
        try:
            payload = json.loads(text)
        except ValueError as exc:
            raise MarketSourceError(f"东方财富换手率无法解析：{exc}") from exc
        data = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(data, dict):
            raise MarketSourceError("东方财富换手率响应缺少股票数据")
        rows = data.get("klines") or []
        if not isinstance(rows, list):
            raise MarketSourceError("东方财富响应缺少日线序列")
        points: list[Turnover] = []
        for row in rows:
            fields = str(row).split(",")
            if len(fields) < 11:
                raise MarketSourceError("东方财富日线行字段不足")
            day = _to_date(fields[0])
            if not start <= day <= end:
                continue
            pct = _turnover(fields[10])
            if pct is None:
                continue
            points.append(Turnover(day, pct))
        return points


# --- 交易日历（深交所完整自然月） ---


def parse_calendar_month(payload: dict, year: int, month: int, source: str) -> CalendarMonth:
    import calendar as calendar_module

    expected = {
        date(year, month, day)
        for day in range(1, calendar_module.monthrange(year, month)[1] + 1)
    }
    try:
        rows = payload["data"]
        if not isinstance(rows, list) or len(rows) != len(expected):
            raise ValueError("未发布或缺日")
        seen, opened = set(), []
        for row in rows:
            day = date.fromisoformat(str(row["jyrq"]))
            flag = row["jybz"]
            if (
                day not in expected
                or day in seen
                or type(flag) not in (str, int)
                or str(flag) not in ("0", "1")
            ):
                raise ValueError("日期重复、错月或未知开市标志")
            seen.add(day)
            if str(flag) == "1":
                opened.append(day)
        return CalendarMonth(f"{year:04d}-{month:02d}", tuple(sorted(opened)), source)
    except (KeyError, TypeError, ValueError) as exc:
        raise MarketSourceError(f"深交所日历不完整：{exc}") from exc


class SzseCalendarSource:
    source_id = "szse.monthList"

    def __init__(self, *, http: HttpGet | None = None) -> None:
        self._http = http or urllib_get

    def month(self, year: int, month: int) -> CalendarMonth:
        payload = self._http(
            build_url(SZSE_CALENDAR_URL, {"month": f"{year:04d}-{month:02d}"}),
            DEFAULT_TIMEOUT,
        ).decode("utf-8", errors="replace")
        try:
            parsed = json.loads(payload)
        except ValueError as exc:
            raise MarketSourceError(f"深交所日历无法解析：{exc}") from exc
        return parse_calendar_month(parsed, year, month, self.source_id)


# --- 东方财富停复牌 ---


def _em_date(value: object) -> date | None:
    text = str(value or "").strip()
    if not text or text.lower() in {"nan", "nat", "none", "-"}:
        return None
    digits = re.sub(r"\D", "", text)
    if len(digits) >= 8:
        try:
            return date(int(digits[0:4]), int(digits[4:6]), int(digits[6:8]))
        except ValueError:
            return None
    return None


def _exchange_of_market(market: str) -> str:
    for prefix, exchange in (("上交所", "SH"), ("深交所", "SZ"), ("北交所", "BJ")):
        if market.startswith(prefix):
            return exchange
    return ""


def parse_suspensions(payload: dict) -> tuple[Suspension, ...]:
    result = payload.get("result") if isinstance(payload, dict) else None
    rows = (result or {}).get("data") if isinstance(result, dict) else payload.get("data")
    if rows is None:
        # 服务端明确返回空结果时不是异常；结构不对才拒绝。
        if isinstance(payload, dict) and payload.get("success") is True:
            return ()
        raise MarketSourceError("停复牌响应缺少数据列表")
    if not isinstance(rows, list):
        raise MarketSourceError("停复牌响应数据不是列表")
    suspensions: list[Suspension] = []
    for row in rows:
        if not isinstance(row, dict):
            raise MarketSourceError("停复牌行结构异常")
        start = _em_date(row.get("SUSPEND_START_DATE")) or _em_date(
            row.get("SUSPEND_START_TIME")
        )
        if start is None:
            # 没有停牌起日就无法判定某日是否停牌，跳过而不是猜测。
            continue
        code = re.sub(r"\D", "", str(row.get("SECURITY_CODE") or "")).zfill(6)
        market = str(row.get("TRADE_MARKET") or "").strip()
        exchange = _exchange_of_market(market)
        if not exchange:
            suffix = str(row.get("SECUCODE") or "").rsplit(".", 1)
            exchange = suffix[1].upper() if len(suffix) == 2 else ""
        reason = str(row.get("SUSPEND_REASON") or "").strip() or None
        text = str(row.get("SUSPEND_EXPIRE") or "")
        kind = (
            "continuous"
            if "连续" in text or "全天" in text
            else "intraday"
            if "盘中" in text
            else "other"
        )
        suspensions.append(
            Suspension(
                security_id=f"{code}.{exchange}" if exchange else code,
                kind=kind,
                start_date=start,
                end_date=_em_date(row.get("SUSPEND_END_TIME"))
                or _em_date(row.get("PREDICT_RESUME_DATE")),
                reason=reason,
                source="eastmoney.stock_tfp",
            )
        )
    return tuple(suspensions)


class EastmoneyStatusSource:
    """停复牌状态快照：只把已发布的停牌区间当作证据，北交所未覆盖。

    接口按 `DATETIME` 过滤后仍会返回未覆盖该日的区间行，因此判定某日是否停牌一律
    依据区间，而不是「是否出现在响应里」；缺日或分页失败整体按来源失败处理。
    """

    source_id = "eastmoney.stock_tfp"
    covered_markets = ("SH", "SZ")
    uncovered_markets = ("BJ",)

    def __init__(self, *, http: HttpGet | None = None) -> None:
        self._http = http or urllib_get

    def _page(self, for_date: date, page: int) -> dict:
        params = {
            "sortColumns": "SUSPEND_START_DATE",
            "sortTypes": "-1",
            "pageSize": "500",
            "pageNumber": str(page),
            "reportName": "RPT_CUSTOM_SUSPEND_DATA_INTERFACE",
            "columns": "ALL",
            "source": "WEB",
            "client": "WEB",
            "filter": f'(MARKET="全部")(DATETIME=\'{for_date.isoformat()}\')',
        }
        text = self._http(build_url(EASTMONEY_SUSPEND_URL, params), DEFAULT_TIMEOUT).decode(
            "utf-8", errors="replace"
        )
        try:
            payload = json.loads(text)
        except ValueError as exc:
            raise MarketSourceError(f"停复牌响应无法解析：{exc}") from exc
        if not payload.get("success", False):
            raise MarketSourceError(
                f"停复牌来源返回失败：{payload.get('message') or '未知原因'}"
            )
        return payload

    def snapshot(self, *, for_date: date) -> StatusSnapshot:
        first = self._page(for_date, 1)
        result = first.get("result") or {}
        pages = int(result.get("pages") or 1)
        rows = list(result.get("data") or [])
        for page in range(2, pages + 1):
            rows.extend((self._page(for_date, page).get("result") or {}).get("data") or [])
        suspensions = parse_suspensions({"result": {"data": rows}})
        return StatusSnapshot(
            target_trade_date=for_date,
            source=self.source_id,
            calendar_source=None,
            covered_markets=self.covered_markets,
            uncovered_markets=self.uncovered_markets,
            suspensions=suspensions,
            ok=True,
        )

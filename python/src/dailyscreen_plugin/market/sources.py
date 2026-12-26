"""生产行情来源：通达信原始日包＋新浪因子、腾讯真实换手率、深交所交易日历。

来源只把供应商数据转换成 Market 的规范类型；日期、单位、分页和缓存留在内部。
日更按本轮证券范围通过 HTTP Range 读取日包成员并逐成员校验；只有区间协议不可用
才回退下载整包。同一份已校验缓存逐股复用，读取不重复联网。
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import shutil
import struct
import tempfile
import time
import zipfile
import zlib
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import date
from pathlib import Path

from .http import (
    DEFAULT_TIMEOUT,
    MAX_PACKAGE_BYTES,
    HttpGet,
    RangeGet,
    RangeResponse,
    RangeUnsupported,
    build_url,
    download_to,
    urllib_get,
    urllib_range_get,
)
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

#: 按证券取日包成员：中央目录与单个成员的安全上限（现网成员通常 < 256 KB）。
SELECTED_FORMAT = "tdx-members-v1"
_MEMBER_ROOT = "tdx-members"
_MEMBER_POINTER = "tdx-members.json"
_MEMBER_TAIL_BYTES = 128 * 1024
_MAX_CENTRAL_DIRECTORY_BYTES = 16 * 1024 * 1024
_MAX_MEMBER_BYTES = 16 * 1024 * 1024


@dataclass(frozen=True)
class _ZipMember:
    name: str
    method: int
    flags: int
    crc32: int
    compressed_size: int
    size: int
    offset: int
    name_len: int
    extra_len: int


class _MemberDataError(MarketSourceError):
    """单个成员的内容校验失败；只拒绝该成员，不影响同包其他证券。"""


class _TdxRangeSession:
    """同一次日包读取内的区间请求：固定文件身份、有限重试与总时限。"""

    def __init__(
        self,
        source: "TdxDailySource",
        url: str,
        check_cancelled: Callable[[], None],
    ) -> None:
        self.source = source
        self.url = url
        self.check_cancelled = check_cancelled
        self.deadline = time.monotonic() + source.prepare_timeout
        self.download_seconds = 0.0
        self.total: int | None = None
        self.etag: str | None = None
        self.last_modified: str | None = None

    def get(self, start: int, end: int) -> bytes:
        if start < 0 or end < start:
            raise ValueError("字节区间无效")
        self.check_cancelled()
        last_error: MarketSourceError | None = None
        for attempt in range(self.source.range_attempts):
            remaining = self.deadline - time.monotonic()
            if remaining <= 0:
                raise MarketSourceError("通达信日包区间读取超过时限，保留已校验缓存")
            try:
                started = time.perf_counter()
                try:
                    response: RangeResponse = self.source._range_http(
                        self.url, start, end, min(self.source.range_timeout, remaining),
                    )
                finally:
                    self.download_seconds += time.perf_counter() - started
                if len(response.data) != end - start + 1:
                    raise MarketSourceError("渠道区间响应长度不符")
                if self.total is None:
                    self.total = response.total
                    self.etag = response.etag
                    self.last_modified = response.last_modified
                elif (
                    response.total != self.total
                    or response.etag != self.etag
                    or response.last_modified != self.last_modified
                ):
                    raise MarketSourceError("通达信日包在读取期间发生变化，请重试")
                return response.data
            except RangeUnsupported:
                raise
            except MarketSourceError as exc:
                last_error = exc
                if attempt + 1 >= self.source.range_attempts:
                    break
                delay = min(self.source.range_retry_delay * (attempt + 1),
                            max(0.0, self.deadline - time.monotonic()))
                if delay > 0:
                    time.sleep(delay)
                self.check_cancelled()
        raise MarketSourceError(f"通达信日包区间读取失败：{last_error}") from last_error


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


@dataclass
class _BatchScope:
    requested: list[tuple[str, str | None]]
    number: int = 0
    version: tuple[str, date] | None = None
    session: _TdxRangeSession | None = None
    index: dict[str, _ZipMember] | None = None
    staged: dict | None = None


class TdxDailySource:
    """通达信原始日包 + 独立新浪前复权因子；可只取跟踪证券成员并按版本复用。"""

    source_id = TDX_SOURCE

    def __init__(
        self,
        directory: Path,
        *,
        http: HttpGet | None = None,
        range_http: RangeGet | None = None,
        package_base: str = TDX_PACKAGE_BASE,
        factor_base: str = SINA_FACTOR_BASE,
        prepare_timeout: float = 1800.0,
        range_timeout: float = 20.0,
        range_attempts: int = 3,
        range_retry_delay: float = 0.4,
    ) -> None:
        self.directory = directory
        self._http = http or urllib_get
        self._range_http = range_http or urllib_range_get
        self.package_base = package_base.rstrip("/")
        self.factor_base = factor_base.rstrip("/")
        self.prepare_timeout = prepare_timeout
        self.range_timeout = range_timeout
        self.range_attempts = range_attempts
        self.range_retry_delay = range_retry_delay
        self._batch: _BatchScope | None = None

    @contextmanager
    def batch_scope(self, securities: list[str]) -> Iterator[None]:
        """同一更新通道的两批共用日包身份。首批换版只暂存，次批失败仍能读旧包。"""
        batch = _BatchScope(self._requested_members(securities))
        self._batch = batch
        try:
            yield
        finally:
            self._batch = None
            if batch.staged:
                shutil.rmtree(self.directory / batch.staged["dir"], ignore_errors=True)

    def _remote_version(self) -> tuple[str, date]:
        if self._batch and self._batch.version:
            return self._batch.version
        meta = self._http(
            build_url(f"{self.package_base}/_hsjdayinfo.js", {"v": str(time.time_ns())}), 15.0,
        ).decode("utf-8", errors="replace")
        version = self._package_version(meta)
        if self._batch:
            self._batch.version = version
        return version

    @property
    def package(self) -> Path:
        return self.directory / "hsjday.zip"

    @property
    def selected_manifest_path(self) -> Path:
        return self.directory / _MEMBER_POINTER

    def manifest(self) -> dict:
        try:
            return json.loads((self.directory / "package.json").read_text(encoding="utf-8"))
        except (FileNotFoundError, ValueError):
            return {}

    def selected_manifest(self) -> dict | None:
        try:
            value = json.loads(self.selected_manifest_path.read_text(encoding="utf-8"))
        except (FileNotFoundError, ValueError):
            return None
        return value if isinstance(value, dict) and value.get("format") == SELECTED_FORMAT else None

    def prepare(
        self,
        target: date,
        *,
        securities: Iterable[str] | None = None,
        force: bool = False,
        check_cancelled: Callable[[], None] = lambda: None,
    ) -> None:
        """更新到目标日；给出证券范围时只取对应成员，不支持区间才回退整包。"""
        if securities is None:
            self._prepare_full(target, force=force, check_cancelled=check_cancelled)
            return
        if self._batch:
            self._batch.number += 1
        self._prepare_selected(target, list(dict.fromkeys(securities)), force, check_cancelled)

    def _prepare_full(
        self, target: date, *, force: bool = False, check_cancelled: Callable[[], None] = lambda: None,
    ) -> None:
        check_cancelled()
        current = self.manifest()
        if (
            not force
            and self.selected_manifest() is None
            and self.package.exists()
            and current.get("date", "") >= target.isoformat()
        ):
            return
        self.directory.mkdir(parents=True, exist_ok=True)
        version, version_day = self._remote_version()
        required = min(target, version_day)
        if (
            not force
            and self.selected_manifest() is None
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
            # 整包成为当前缓存；旧精简成员不再参与读取。
            self.selected_manifest_path.unlink(missing_ok=True)
            shutil.rmtree(self.directory / _MEMBER_ROOT, ignore_errors=True)
        finally:
            partial.unlink(missing_ok=True)

    @staticmethod
    def _member_name(code: str, exchange: str) -> str:
        return f"{exchange.lower()}/lday/{exchange.lower()}{code}.day"

    def _requested_members(self, securities: list[str]) -> list[tuple[str, str | None]]:
        requested: list[tuple[str, str | None]] = []
        for security_id in securities:
            code, dot, exchange = security_id.partition(".")
            exchange = exchange.upper()
            valid = (
                bool(dot)
                and exchange in {"SH", "SZ", "BJ"}
                and re.fullmatch(r"\d{6}", code) is not None
            )
            requested.append((security_id, self._member_name(code, exchange) if valid else None))
        return requested

    def _cached_member(self, manifest: dict, security_id: str, name: str, meta: dict) -> bytes:
        directory = manifest.get("dir")
        if not isinstance(directory, str) or meta.get("name") != name:
            raise MarketSourceError(f"精简日线成员身份不符：{security_id}")
        try:
            payload = (self.directory / directory / f"{security_id}.day").read_bytes()
        except OSError as exc:
            raise MarketSourceError(f"精简日线缓存无法读取：{exc}") from exc
        if len(payload) != meta.get("size") or hashlib.sha256(payload).hexdigest() != meta.get("sha256"):
            raise MarketSourceError(f"精简日线成员校验失败：{security_id}")
        return payload

    def _cached_dates(
        self, manifest: dict, requested: list[tuple[str, str | None]],
        check_cancelled: Callable[[], None],
    ) -> dict[str, date]:
        members = manifest.get("members")
        dates = {}
        if not isinstance(members, dict):
            return dates
        for security_id, name in requested:
            check_cancelled()
            meta = members.get(security_id)
            if name is None or not isinstance(meta, dict):
                continue
            try:
                raw = self._cached_member(manifest, security_id, name, meta)
                dates[security_id] = self._last_day(raw, security_id)
            except MarketSourceError:
                continue  # 缺失或损坏的成员单独补取。
        return dates

    @staticmethod
    def _package_version(meta: str) -> tuple[str, date]:
        match = re.search(r"HSJDAY_SOFT_TIME\s*=\s*[\"']([^\"']+)", meta)
        if not match:
            raise MarketSourceError("通达信日包版本信息异常")
        version = match.group(1)
        try:
            version_day = _to_date(version)
        except MarketDataError as exc:
            raise MarketSourceError(str(exc)) from exc
        return version, version_day

    def _prepare_selected(
        self,
        target: date,
        securities: list[str],
        force: bool,
        check_cancelled: Callable[[], None],
    ) -> None:
        check_cancelled()
        requested = self._requested_members(securities)
        current = (self._batch.staged if self._batch else None) or self.selected_manifest()
        cached = self._cached_dates(current, requested, check_cancelled) if current and not force else {}
        if all(cached.get(key, date.min) >= target for key, _ in requested):
            if not self._batch or self._batch.number != 1:
                return
            # 只有全轮命中才能跳过版本核对，否则次批补缺时可能与首批使用不同版本。
            remaining = [item for item in self._batch.requested if item[0] not in cached]
            rest = self._cached_dates(current, remaining, check_cancelled)
            if all(rest.get(key, date.min) >= target for key, _ in remaining):
                return
        legacy = self.manifest()
        if (
            not force
            and current is None
            and self.package.exists()
            and str(legacy.get("date", "")) >= target.isoformat()
        ):
            return
        self.directory.mkdir(parents=True, exist_ok=True)
        version, version_day = self._remote_version()
        required = min(target, version_day)
        if not current or current.get("version") != version:
            cached.clear()
        refresh = {key for key, _ in requested if cached.get(key, date.min) < required}
        if not refresh:
            return
        if (
            not force
            and current is None
            and self.package.exists()
            and legacy.get("version") == version
            and str(legacy.get("date", "")) >= required.isoformat()
        ):
            return
        url = build_url(f"{self.package_base}/hsjday.zip", {"v": version})
        try:
            self._download_selected(
                url, version, version_day, requested, current, refresh, check_cancelled,
            )
        except RangeUnsupported:
            # 只有字节区间协议不可用时才回退整包；原精简缓存保持有效，直到整包校验并提交。
            self._prepare_full(target, force=force, check_cancelled=check_cancelled)

    def _download_selected(
        self,
        url: str,
        version: str,
        version_day: date,
        requested: list[tuple[str, str | None]],
        previous: dict | None,
        refresh: set[str],
        check_cancelled: Callable[[], None],
    ) -> None:
        started = time.perf_counter()
        members: dict[str, dict] = {}
        absent: set[str] = set()
        errors: dict[str, str] = {}
        previous_dir: Path | None = None
        if previous is not None and previous.get("version") == version:
            raw_dir = previous.get("dir")
            if isinstance(raw_dir, str) and raw_dir:
                previous_dir = self.directory / raw_dir
            raw_members = previous.get("members")
            if isinstance(raw_members, dict) and previous_dir is not None:
                for security_id, meta in raw_members.items():
                    if isinstance(security_id, str) and isinstance(meta, dict):
                        if (previous_dir / f"{security_id}.day").is_file():
                            members[security_id] = meta
            raw_absent = previous.get("absent")
            if isinstance(raw_absent, list):
                absent.update(item for item in raw_absent if isinstance(item, str))
        invalid = {security_id for security_id, name in requested if name is None}
        for security_id in refresh:
            members.pop(security_id, None)
            absent.discard(security_id)
        to_fetch = [
            (security_id, name)
            for security_id, name in requested
            if name is not None and security_id in refresh
        ]
        root = self.directory / _MEMBER_ROOT
        root.mkdir(parents=True, exist_ok=True)
        slug = re.sub(r"[^0-9A-Za-z]+", "-", version).strip("-")[:64] or "package"
        stage = Path(tempfile.mkdtemp(prefix=f"{slug}-", dir=root))
        committed = False
        try:
            for security_id in list(members):
                source = previous_dir / f"{security_id}.day" if previous_dir is not None else None
                if source is None or not source.is_file():
                    members.pop(security_id)
                    continue
                destination = stage / f"{security_id}.day"
                try:
                    os.link(source, destination)
                except OSError:
                    shutil.copy2(source, destination)
            session: _TdxRangeSession | None = None
            index: dict[str, _ZipMember] = {}
            if to_fetch:
                batch = self._batch
                if batch and batch.session and batch.index is not None:
                    session, index = batch.session, batch.index
                    # 两批间的逐股因子和换手率请求不计入日包准备时限。
                    session.deadline = time.monotonic() + self.prepare_timeout
                else:
                    session = _TdxRangeSession(self, url, check_cancelled)
                    names = {name for _, name in (batch.requested if batch else to_fetch) if name}
                    index = self._read_sparse_directory(session, names)
                    if batch:
                        batch.session, batch.index = session, index
            for security_id, member_name in to_fetch:
                check_cancelled()
                entry = index.get(member_name) if member_name is not None else None
                if entry is None:
                    absent.add(security_id)
                    continue
                try:
                    raw = self._read_sparse_member(
                        session, security_id, member_name, entry, version_day, check_cancelled,
                    )
                except _MemberDataError as exc:
                    errors[security_id] = str(exc)
                    members.pop(security_id, None)
                    absent.discard(security_id)
                    continue
                (stage / f"{security_id}.day").write_bytes(raw)
                members[security_id] = {
                    "name": member_name,
                    "crc32": entry.crc32,
                    "compressedSize": entry.compressed_size,
                    "size": len(raw),
                    "sha256": hashlib.sha256(raw).hexdigest(),
                }
                errors.pop(security_id, None)
            absent.update(invalid)
            absent.difference_update(members.keys())
            errors = {key: value for key, value in errors.items() if key not in members and key not in absent}
            manifest = {
                "format": SELECTED_FORMAT,
                "version": version,
                "versionDate": version_day.isoformat(),
                "dir": f"{_MEMBER_ROOT}/{stage.name}",
                "members": {security_id: members[security_id] for security_id in sorted(members)},
                "absent": sorted(absent),
                "errors": dict(sorted(errors.items())),
                "prepareMs": round((time.perf_counter() - started) * 1000),
                "downloadMs": round(session.download_seconds * 1000) if session else 0,
            }
            if session is not None and session.total is not None:
                manifest.update(
                    packageBytes=session.total,
                    etag=session.etag,
                    lastModified=session.last_modified,
                )
            if self._batch and self._batch.number == 1 and previous_dir is None:
                # 跨版本不能把旧成员标成新版；暂存目录只供首批读取，磁盘指针保持不变。
                self._batch.staged = manifest
                committed = True
                return
            temporary = self.directory / f"{_MEMBER_POINTER}.tmp"
            temporary.write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
            os.replace(temporary, self.selected_manifest_path)
            committed = True
        finally:
            if not committed:
                shutil.rmtree(stage, ignore_errors=True)
                (self.directory / f"{_MEMBER_POINTER}.tmp").unlink(missing_ok=True)
        try:
            for child in root.iterdir():
                if child.name != stage.name and child.is_dir():
                    shutil.rmtree(child, ignore_errors=True)
            # 精简缓存已原子生效；旧整包不能再参与读取，同时释放约 500 MB 磁盘。
            self.package.unlink(missing_ok=True)
            (self.directory / "package.json").unlink(missing_ok=True)
        except OSError:
            # 清理旧缓存失败不撤销已经提交的新缓存；下次准备会再次清理。
            pass

    def _read_sparse_directory(
        self, session: _TdxRangeSession, wanted_names: set[str],
    ) -> dict[str, _ZipMember]:
        session.get(0, 0)
        total = session.total
        if total is None or total < 22 or total > MAX_PACKAGE_BYTES:
            raise MarketSourceError("通达信日包长度异常或超过上限")
        tail_size = min(total, _MEMBER_TAIL_BYTES)
        tail = session.get(total - tail_size, total - 1)
        eocd = tail.rfind(b"PK\x05\x06")
        if eocd < 0 or eocd + 22 > len(tail):
            raise MarketSourceError("通达信日包不是受支持的单卷 ZIP")
        disk, cd_disk, disk_entries, total_entries, cd_size, cd_off, comment_len = (
            struct.unpack_from("<HHHHIIH", tail, eocd + 4)
        )
        if (
            eocd + 22 + comment_len != len(tail)
            or disk != 0
            or cd_disk != 0
            or disk_entries != total_entries
            or total_entries == 0xFFFF
            or cd_size == 0xFFFFFFFF
            or cd_off == 0xFFFFFFFF
            or cd_size > _MAX_CENTRAL_DIRECTORY_BYTES
            or cd_off + cd_size > total
        ):
            raise MarketSourceError("通达信日包为分卷或 ZIP64 格式，不能按成员读取")
        directory = session.get(cd_off, cd_off + cd_size - 1) if cd_size else b""
        position = 0
        count = 0
        entries: dict[str, _ZipMember] = {}
        while position < len(directory):
            if (
                position + 46 > len(directory)
                or directory[position:position + 4] != b"PK\x01\x02"
            ):
                raise MarketSourceError("通达信日包中央目录结构异常")
            (
                _signature, _made, _needed, flags, method, _time, _date, crc32,
                csize, usize, name_len, extra_len, comment_len, disk_start,
                _internal, _external, offset,
            ) = struct.unpack_from("<4s6H3I5H2I", directory, position)
            end = position + 46 + name_len + extra_len + comment_len
            if end > len(directory):
                raise MarketSourceError("通达信日包中央目录越界")
            if (
                disk_start != 0
                or csize == 0xFFFFFFFF
                or usize == 0xFFFFFFFF
                or offset == 0xFFFFFFFF
            ):
                raise MarketSourceError("通达信日包成员使用 ZIP64 或分卷布局")
            if flags & 0x1:
                raise MarketSourceError("通达信日包成员已加密")
            raw_name = directory[position + 46:position + 46 + name_len]
            name = raw_name.decode("utf-8", errors="replace").replace("\\", "/")
            if name in wanted_names:
                if method not in (0, 8):
                    raise MarketSourceError("通达信日包成员使用了不支持的压缩方式")
                if csize > _MAX_MEMBER_BYTES or usize > _MAX_MEMBER_BYTES:
                    raise MarketSourceError("通达信日包成员超过上限")
                if name in entries:
                    raise MarketSourceError("通达信日包成员名重复")
                entries[name] = _ZipMember(
                    name=name,
                    method=method,
                    flags=flags,
                    crc32=crc32,
                    compressed_size=csize,
                    size=usize,
                    offset=offset,
                    name_len=name_len,
                    extra_len=extra_len,
                )
            position = end
            count += 1
        if position != len(directory) or count != total_entries:
            raise MarketSourceError("通达信日包中央目录成员数或结束位置异常")
        return entries

    @staticmethod
    def _read_sparse_member(
        session: _TdxRangeSession,
        security_id: str,
        member_name: str,
        entry: _ZipMember,
        version_day: date,
        check_cancelled: Callable[[], None],
    ) -> bytes:
        check_cancelled()
        total = session.total
        if total is None:
            raise MarketSourceError("通达信日包长度未知")
        initial_end = entry.offset + 30 + entry.name_len + entry.extra_len + entry.compressed_size - 1
        if initial_end >= total:
            raise _MemberDataError("通达信日包成员超出包长度")
        buffer = session.get(entry.offset, initial_end)
        if len(buffer) < 30 or buffer[:4] != b"PK\x03\x04":
            raise _MemberDataError("通达信日包成员本地头异常")
        flags = struct.unpack_from("<H", buffer, 6)[0]
        method = struct.unpack_from("<H", buffer, 8)[0]
        name_len, extra_len = struct.unpack_from("<HH", buffer, 26)
        data_start = 30 + name_len + extra_len
        if data_start + entry.compressed_size > len(buffer):
            final_end = entry.offset + data_start + entry.compressed_size - 1
            if final_end >= total:
                raise _MemberDataError("通达信日包成员数据越界")
            buffer = session.get(entry.offset, final_end)
        if method != entry.method or flags & 0x1:
            raise _MemberDataError("通达信日包成员本地头与目录不一致")
        local_name = (
            buffer[30:30 + name_len].decode("utf-8", errors="replace").replace("\\", "/")
        )
        if local_name != member_name:
            raise _MemberDataError("通达信日包成员名与目录不一致")
        compressed = buffer[data_start:data_start + entry.compressed_size]
        if len(compressed) != entry.compressed_size:
            raise _MemberDataError(f"日线成员数据不完整：{security_id}")
        if entry.method == 8:
            try:
                raw = zlib.decompress(compressed, -15)
            except zlib.error as exc:
                raise _MemberDataError(f"日线成员无法解压：{security_id}") from exc
        else:
            raw = compressed
        if len(raw) != entry.size:
            raise _MemberDataError(f"日线成员长度校验失败：{security_id}")
        if zlib.crc32(raw) & 0xFFFFFFFF != entry.crc32:
            raise _MemberDataError(f"日线成员 CRC 校验失败：{security_id}")
        if TdxDailySource._last_day(raw, security_id) > version_day:
            raise _MemberDataError(f"日线成员日期超过包版本：{security_id}")
        return raw

    @staticmethod
    def _last_day(raw: bytes, security_id: str) -> date:
        if not raw or len(raw) % 32:
            raise _MemberDataError(f"日线成员记录长度异常：{security_id}")
        packed = struct.unpack_from("<I", raw, len(raw) - 32)[0]
        try:
            return date(packed // 10000, packed // 100 % 100, packed % 100)
        except ValueError as exc:
            raise _MemberDataError(f"日线成员日期异常：{security_id}") from exc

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
        if self._batch and self._batch.number == 1 and self._batch.staged:
            return self._fetch_selected(self._batch.staged, code, exchange, start, end)
        selected = self.selected_manifest()
        if selected is not None:
            return self._fetch_selected(selected, code, exchange, start, end)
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
        return self._capture(
            payload, code, exchange, start, end,
            artifacts={
                "tdxPackageMode": "full",
                "tdxPackageSha": manifest.get("sha256"),
                "tdxMemberSha": None,
                "tdxMemberCrc32": None,
                "packageVersion": manifest.get("version"),
            },
        )

    def _fetch_selected(
        self, manifest: dict, code: str, exchange: str, start: date, end: date,
    ) -> DailyCapture:
        exchange = exchange.upper()
        security_id = f"{code}.{exchange}"
        members = manifest.get("members")
        meta = members.get(security_id) if isinstance(members, dict) else None
        absent = manifest.get("absent")
        if not isinstance(meta, dict):
            errors = manifest.get("errors")
            if isinstance(errors, dict) and security_id in errors:
                raise MarketSourceError(f"通达信日线成员校验失败：{errors[security_id]}")
            if isinstance(absent, list) and security_id in absent:
                raise MarketSourceError(f"通达信日包没有 {code}.{exchange}")
            raise MarketSourceError(f"本地精简日包尚未包含 {code}.{exchange}")
        payload = self._cached_member(manifest, security_id, self._member_name(code, exchange), meta)
        return self._capture(
            payload, code, exchange, start, end,
            artifacts={
                "tdxPackageMode": "members",
                "tdxPackageSha": None,
                "tdxMemberSha": meta.get("sha256"),
                "tdxMemberCrc32": meta.get("crc32"),
                "packageVersion": manifest.get("version"),
            },
        )

    def _capture(
        self,
        payload: bytes,
        code: str,
        exchange: str,
        start: date,
        end: date,
        *,
        artifacts: dict,
    ) -> DailyCapture:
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
                "sinaFactorSha": hashlib.sha256(response).hexdigest(),
                **artifacts,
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

"""极小的 HTTP 读取：行情来源只需要 GET，不引入 requests/pandas。

超时同时约束连接与读取；非 2xx 与网络错误统一转成 `MarketSourceError`，由更新
流程记入逐股失败消息，既不当成真实零结果，也不会拖垮 worker 主循环。
"""

from __future__ import annotations

import hashlib
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from pathlib import Path

from .models import MarketSourceError

#: 一次来源请求的默认超时（秒）；行情日包下载单独给更长时限。
DEFAULT_TIMEOUT = 20.0
USER_AGENT = "DailyScreen-DSH/1.0"
#: 日包的安全上限（800 MiB）；现网约 528 MB，超过即按协议异常处理。
MAX_PACKAGE_BYTES = 800 * 1024 * 1024

HttpGet = Callable[[str, float], bytes]


def build_url(base: str, params: dict[str, str]) -> str:
    query = urllib.parse.urlencode(params)
    if not query:
        return base
    return f"{base}{'&' if '?' in base else '?'}{query}"


def _headers(url: str) -> dict[str, str]:
    headers = {
        "User-Agent": USER_AGENT,
        "Accept": "*/*",
    }
    host = urllib.parse.urlsplit(url).hostname or ""
    # 只给确有防盗链要求的主机带 Referer；通达信日包带外部 Referer 会被拒绝。
    if host.endswith("szse.cn"):
        headers["Referer"] = "https://www.szse.cn/"
    elif host == "query.sse.com.cn":
        headers["Referer"] = "https://www.sse.com.cn/assortment/stock/list/share/"
    elif host.endswith("sina.com.cn"):
        headers["Referer"] = "https://finance.sina.com.cn/"
    return headers


def urllib_get(url: str, timeout: float = DEFAULT_TIMEOUT) -> bytes:
    request = urllib.request.Request(url, headers=_headers(url))
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            status = getattr(response, "status", 200)
            if status != 200:
                raise MarketSourceError(f"来源返回 HTTP {status}")
            return response.read()
    except urllib.error.HTTPError as exc:
        raise MarketSourceError(f"来源返回 HTTP {exc.code}") from exc
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        reason = getattr(exc, "reason", exc)
        raise MarketSourceError(f"来源连接失败：{reason}") from exc


def download_to(
    url: str,
    destination: Path,
    *,
    timeout: float = 300.0,
    max_bytes: int = MAX_PACKAGE_BYTES,
    check_cancelled: Callable[[], None] = lambda: None,
) -> tuple[int, str]:
    """把较大响应流式写入临时文件；返回 (字节数, sha256)。

    大日包不整块读进内存；总时限覆盖整个下载，超时或长度不符都不替换旧缓存。
    """
    request = urllib.request.Request(url, headers=_headers(url))
    digest = hashlib.sha256()
    size = 0
    deadline = time.monotonic() + timeout
    try:
        # 总下载预算可达半小时，单次网络空等不能沿用这个时限。
        with urllib.request.urlopen(request, timeout=min(timeout, 10.0)) as response:
            status = getattr(response, "status", 200)
            if status != 200:
                raise MarketSourceError(f"来源返回 HTTP {status}")
            expected = int(response.headers.get("Content-Length", 0) or 0)
            if expected > max_bytes:
                raise MarketSourceError(f"来源响应 {expected} 字节，超过上限")
            with destination.open("wb") as output:
                while True:
                    check_cancelled()
                    if time.monotonic() > deadline:
                        raise MarketSourceError("来源下载超过时限，保留已校验缓存")
                    # read1 有数据就返回，慢速连接不用等满 1 MiB 才能检查取消。
                    chunk = response.read1(1024 * 1024)
                    if not chunk:
                        break
                    size += len(chunk)
                    if size > max_bytes:
                        raise MarketSourceError("来源响应超过上限，保留已校验缓存")
                    output.write(chunk)
                    digest.update(chunk)
    except urllib.error.HTTPError as exc:
        raise MarketSourceError(f"来源返回 HTTP {exc.code}") from exc
    except MarketSourceError:
        raise
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        reason = getattr(exc, "reason", exc)
        raise MarketSourceError(f"来源连接失败：{reason}") from exc
    if expected and size != expected:
        raise MarketSourceError("来源下载不完整，保留已校验缓存")
    return size, digest.hexdigest()


def get_text(url: str, timeout: float = DEFAULT_TIMEOUT) -> str:
    return urllib_get(url, timeout).decode("utf-8", errors="replace")

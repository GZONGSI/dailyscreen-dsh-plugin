"""股票代码规范化（提取自 Lite `securities/resolver.py`）。

规则要点：
- 代码全程按字符串处理，保留前导零，不做"盲目补零"；
- 支持 `600000.SH`、`SH600000`、`sh.600000` 这类带市场标识的写法；
- 只接受 6 位数字代码；其余形式不猜测，按未识别处理。
"""

from __future__ import annotations

import re
from dataclasses import dataclass

_SUFFIX_RE = re.compile(r"^(?P<code>\d{6})[.\-]?(?P<market>SH|SZ|BJ)$")
_PREFIX_RE = re.compile(r"^(?P<market>SH|SZ|BJ)[.\-]?(?P<code>\d{6})$")
_PURE_RE = re.compile(r"^\d{6}$")


@dataclass(frozen=True)
class NormalizedCode:
    """规范化结果；`market` 是来源里显式写出的市场标识，没有时为 None。"""

    code: str
    market: str | None
    valid: bool


def normalize_code(raw: str) -> NormalizedCode:
    """把来源里的一个单元格规范成代码身份。"""
    text = (raw or "").strip().strip('"').strip("'")
    if not text:
        return NormalizedCode(code="", market=None, valid=False)
    upper = text.upper()
    match = _SUFFIX_RE.match(upper)
    if match:
        return NormalizedCode(code=match.group("code"), market=match.group("market"), valid=True)
    match = _PREFIX_RE.match(upper)
    if match:
        return NormalizedCode(code=match.group("code"), market=match.group("market"), valid=True)
    if _PURE_RE.match(text):
        return NormalizedCode(code=text, market=None, valid=True)
    return NormalizedCode(code=text, market=None, valid=False)

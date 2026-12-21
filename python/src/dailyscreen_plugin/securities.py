"""权威证券库：由随包快照初始化，按代码与显式市场识别证券。

快照是随包资源，不属于用户数据：缺失或损坏时 worker 以 `securities-missing`
拒绝启动，`--check` 也会把它列为准备未完成，避免"能导入但全都不认识"的静默降级。
身份规则沿用 Lite：代码全程按字符串处理、保留前导零，显式市场与库中不一致时不算识别。
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

#: 快照默认位置：`<插件根>/resources/securities.json`。
DEFAULT_SNAPSHOT = Path(__file__).resolve().parents[3] / "resources" / "securities.json"


class SnapshotError(RuntimeError):
    """快照缺失或结构不合法。"""


@dataclass(frozen=True)
class Security:
    """一只已识别的证券；`security_id` 形如 `000001.SZ`。"""

    security_id: str
    code: str
    exchange: str
    board: str
    name: str


class SecurityCatalog:
    """按代码索引的证券名单；同一代码在沪深北之间不重复（当前 A 股名单）。"""

    def __init__(self, securities: list[Security], *, source: dict[str, str] | None = None) -> None:
        self._by_code = {security.code: security for security in securities}
        self.source = dict(source or {})

    def __len__(self) -> int:
        return len(self._by_code)

    def copy(self) -> "SecurityCatalog":
        snapshot = SecurityCatalog([], source=self.source)
        snapshot._by_code = self._by_code
        return snapshot

    def merged_market(self, exchange: str, securities: list[Security]) -> list[Security]:
        """保留已知身份，来源遗漏不能作为退市依据。"""
        known = {code: row for code, row in self._by_code.items() if row.exchange == exchange}
        known.update((row.code, row) for row in securities)
        return list(known.values())

    def publish(self, securities: list[Security]) -> None:
        """替换整个索引引用，读线程继续持有完整的索引。"""
        self._by_code = {**self._by_code, **{row.code: row for row in securities}}

    def lookup(self, code: str, market: str | None = None) -> Security | None:
        """按代码与可选显式市场识别证券；显式市场不符时返回 None，不做猜测。"""
        found = self._by_code.get(code)
        if found is None:
            return None
        if market is not None and found.exchange != market:
            return None
        return found

    def search(self, query: str) -> list[Security]:
        term = query.casefold()
        return sorted(
            (row for row in self._by_code.values()
             if term in row.security_id.casefold() or term in row.name.casefold()),
            key=lambda row: (row.code != query, row.code),
        )

    def names_for(self, security_ids: list[str]) -> dict[str, str]:
        wanted = set(security_ids)
        return {
            security.security_id: security.name
            for security in self._by_code.values()
            if security.security_id in wanted
        }

    @classmethod
    def load(cls, path: Path = DEFAULT_SNAPSHOT) -> "SecurityCatalog":
        """读取随包快照；缺失或损坏时抛 `SnapshotError`，由准备状态说明原因。"""
        if not path.exists():
            raise SnapshotError(f"证券名单快照不存在：{path}")
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            raise SnapshotError(f"证券名单快照无法读取：{error}") from error
        rows = data.get("securities")
        if not isinstance(rows, list) or not rows:
            raise SnapshotError("证券名单快照没有证券记录")
        securities = [
            Security(
                security_id=str(row["security_id"]),
                code=str(row["code"]),
                exchange=str(row["exchange"]),
                board=str(row.get("board", "")),
                name=str(row.get("name", "")),
            )
            for row in rows
        ]
        source = data.get("source") or {}
        return cls(securities, source={key: str(value) for key, value in source.items()})

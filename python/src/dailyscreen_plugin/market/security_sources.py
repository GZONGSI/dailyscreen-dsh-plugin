"""在行情更新中读取沪深北 A 股名单。"""

from __future__ import annotations

import json
from collections.abc import Callable

from ..imports.xlsx import read_workbook
from ..securities import Security
from .http import HttpGet, build_url, urllib_get
from .models import MarketSourceError


class ListedSecuritiesSource:
    source_ids = {"SH": "sse.security_list", "SZ": "szse.security_list", "BJ": "cninfo.bse_list"}

    def __init__(self, get: HttpGet = urllib_get) -> None:
        self._get = get

    def security_list(
        self, exchange: str, *, check_cancelled: Callable[[], None],
    ) -> list[Security]:
        check_cancelled()
        if exchange == "SH":
            main = self._shanghai("1", "main")
            check_cancelled()
            return main + self._shanghai("8", "star")
        if exchange == "SZ":
            return self._shenzhen()
        if exchange == "BJ":
            return self._beijing()
        raise MarketSourceError(f"不支持的证券市场 {exchange}")

    def _shanghai(self, stock_type: str, board: str) -> list[Security]:
        url = build_url("https://query.sse.com.cn/sseQuery/commonQuery.do", {
            "STOCK_TYPE": stock_type, "REG_PROVINCE": "", "CSRC_CODE": "", "STOCK_CODE": "",
            "sqlId": "COMMON_SSE_CP_GPJCTPZ_GPLB_GP_L", "COMPANY_STATUS": "2,4,5,7,8",
            "type": "inParams", "isPagination": "true", "pageHelp.cacheSize": "1",
            "pageHelp.beginPage": "1", "pageHelp.pageSize": "10000", "pageHelp.pageNo": "1",
            "pageHelp.endPage": "1",
        })
        payload = json.loads(self._get(url, 15))
        rows = payload["result"]
        if not rows or len(rows) != int(payload["pageHelp"]["total"]):
            raise MarketSourceError("上交所主板名单不完整" if stock_type == "1" else "上交所科创板名单不完整")
        return [self._security("SH", row["A_STOCK_CODE"], row["SEC_NAME_CN"], board) for row in rows]

    def _shenzhen(self) -> list[Security]:
        url = build_url("https://www.szse.cn/api/report/ShowReport", {
            "SHOWTYPE": "xlsx", "CATALOGID": "1110", "TABKEY": "tab1",
        })
        book = read_workbook(self._get(url, 15))
        required = ("A股代码", "A股简称", "板块")
        for sheet in book.sheets:
            for index, header in enumerate(sheet.rows[:5]):
                if not all(label in header for label in required):
                    continue
                if sheet.truncated:
                    raise MarketSourceError("深交所 A 股名单超出读取上限")
                code_index, name_index, board_index = (header.index(label) for label in required)
                return [
                    self._security(
                        "SZ", row[code_index], row[name_index],
                        "chinext" if "创业" in row[board_index] else "main",
                    )
                    for row in sheet.rows[index + 1:] if any(row)
                ]
        raise MarketSourceError("深交所名单缺少 A 股代码、简称或板块")

    def _beijing(self) -> list[Security]:
        # 巨潮公告查询索引包含三市。北交所已将存量和新增 A 股统一到 920 号段。
        payload = json.loads(self._get("https://www.cninfo.com.cn/new/data/szse_stock.json", 15))
        return [
            self._security("BJ", row["code"], row["zwjc"], "beijing")
            for row in payload["stockList"]
            if row["category"] == "A股" and row["code"].startswith("920")
        ]

    @staticmethod
    def _security(exchange: str, raw_code: str, raw_name: str, board: str) -> Security:
        code = raw_code.strip()
        if not code or len(code) > 6 or not code.isascii() or not code.isdigit():
            raise MarketSourceError("证券代码格式有误")
        code = code.zfill(6)
        name = raw_name.strip()
        return Security(f"{code}.{exchange}", code, exchange, board, name)

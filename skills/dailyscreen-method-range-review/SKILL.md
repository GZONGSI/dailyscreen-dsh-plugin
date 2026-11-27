---
name: dailyscreen-method-range-review
description: 单只 A 股前复权日线区间复盘方法（价格 + 量能）：先用 dailyscreen_read 读同一份已提交行情并声明缺失口径，再分开给出盘中高低与月末锚点，最后用 dailyscreen_outcome 保存带戳的普通成果文件。
---

# 单只 A 股日线区间复盘（价格 + 量能，缺失口径优先）

这是从旧 Research 共享方法 `maotai-range-review` v1（内容摘要 `539367eefa32ec835ac961e17585dc634f9f0f7ea4475764640125ba1817af2f`）迁出的普通 DSH Skill。旧正文里的固定输入与研究工具已不再存在；下面改用 `dailyscreen_read kind="market"` 与 `dailyscreen_outcome`，方法本身保持不变：先声明覆盖与缺失，再区分价格口径，最后组织可核对结论。

## 0. 适用与产出

适用于单只 A 股、前复权（qfq）日线的描述性区间复盘；产出一份「价格 + 量能」的 Markdown 风格正文，需要留档时保存为 Markdown、HTML、Word 或 PDF 普通文件。不涉及估值、资金面、基本面，也不基于盘中实时数据；不用于多证券组合比较。

## 1. 先读行情，再写结论

1. 调用 `dailyscreen_read`：`kind: "market"`，带 `securityId`、本次分析要用的 `start`/`end`。这条输入必须有覆盖该证券的页面对象引用或委派；范围外会返回 `out-of-scope`。
2. 在返回里记录：`requested`（请求区间）、`applied`（统计实际采用区间）、`actual`（区间内实际首末日）、`window.total`（实际根数）、`statistics.metrics`、`statistics.coverage`、`source`、`turnoverSource`、`seriesVersion`、`adjustLabel`、`marketDataAsOf`。这几项决定后面所有表述的边界。
3. 长序列用 `before` 向前翻页；`window.nextBefore` 是下一页游标。需要看完整区间时按页读满，不要拿前几根代替全量。
4. `available:false` 不是错误：照实说明没有已保存行情及原因，不要改用别的证券或编造数值；不要补 0 或前值。

## 2. 缺失与覆盖：先声明，再使用

- **换手率**通常只保存最近若干交易日，更早为 `null`。禁止用当前股本反推，禁止补 0；跨期换手对比只能在 `turnoverCoveredDays` 覆盖区间内做，并注明覆盖天数。
- **交易日历**可能不覆盖整个请求区间（`calendarCovered:false`）。此时 `missingDays=0` 只能表述为「日历可判定范围内缺失为 0」，不能表述为「全区间无缺失」。
- 把限制写进结论本身，而不是只放脚注；`statistics.reason` 可原样引用。
- 日线来源与换手率来源分开说明：`turnoverSource` 不能拿日线 `source` 代替。

## 3. 价格层：三种口径分开说

- 首末收盘 → 区间涨幅（与 `statistics.metrics.returnPct` 对照；允许小数点级差异并说明）。
- 日内最高/最低 → 振幅与回撤幅度，必须带日期。
- 月末锚点（每月最后一个真实交易日收盘）→ 月度路径与环比；锚点只能用返回里真实存在的交易日。
- **关键纪律**：区分「盘中最高」与「月末锚点最高」。锚点收盘创新高 ≠ 价格创新高；两种口径同时给出，并写出两者相差的百分比。
- 不要把月末锚点环比当成自然月收益率。

## 4. 量能层

- 日均值取 `statistics.metrics.avgAmountYuan` / `avgVolumeLots`；换算亿元时统一除以 `1e8`，并在正文里写明换算公式。
- 单日峰值用成交额序列排序定位到具体日期，再回读该日开高低收；不要只给峰值不给出处。
- 近端窗口与换手率覆盖窗口分开叙述，不要混成一个窗口。

## 5. 组织正文与留档

正文至少包含：数据口径与覆盖、价格路径、月度锚点（如适用）、量能、结论与限制。每条结论里的数字都要能在前文的口径、表格或行情字段里找到；没有依据的数字不要写。

需要留档时调用 `dailyscreen_outcome`：

1. 先完成第 1 步的同区间 `dailyscreen_read kind="market"`；`prepare`/`save` 只复用这次读取的截至日与覆盖，不会重新取数。缺少同区间读取会返回 `market-read-required`。
2. `prepare` 传 `format`、`purpose`（形成缘由）、`start`/`end`（实际采用区间）；核对返回的对象、实际范围与 `marketDataAsOf`。
3. `save` 补 `title` 与 `body`，可指定 `path`；保存后核对 `validation.valid`。不要手写或修改戳。
4. 把实际路径告诉用户；后续会话可以重新读取该文件继续讨论。

## 6. 常见错误清单

- 用估算值补换手率或缺失日。
- 把月末锚点新高写成价格新高，或反之。
- 在 `categories`/表格里使用非交易日（自然月首日、周末），导致数值无法核对。
- 用前几根行情或预览代替全量区间下结论。
- 报「全区间无缺失」，但交易日历只覆盖一部分。

## 来源

- 迁移自旧 Research 共享方法 `maotai-range-review` v1，原数据目录 `.local/dev-rework/data-08-web-main`，固定输入 `snap-eedf46476ef6`（600519 贵州茅台，2025-11-24 至 2026-11-20，241 根）。
- 原方法正文与来源同时保存在 `docs/research-retirement/methods/maotai-range-review-v1.md`；旧结构化报告在 `docs/research-retirement/reports/`。

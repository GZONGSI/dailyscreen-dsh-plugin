# CNEquity 对个人轻量 DailyScreen DSH 插件的适用性复核

研究日期：2026-11-09；选型按同日用户比较后的最新决定修订：沿用当前采集方式。事实核查未安装或运行 CNEquity，未创建数据湖或向行情提供商采集数据；后续已同步修订插件架构提案，未改动 Lite 运行系统。CNEquity 源码冻结于 [`90ed0a5ad0df455af8d1e2610a79b642956a2f69`](https://github.com/rootSunc/CNEquity/tree/90ed0a5ad0df455af8d1e2610a79b642956a2f69)。下文分别标明文档声明、源码证实和研究判断；“有实现”不代表本机网络已通过验收。

## 结论

**当前选型：裁剪并沿用 Lite 已使用的采集链，保留插件独立 SQLite；CNEquity 暂不作为依赖。** 曾因长期数据扩展需求建议优先统一数据层，用户比较后明确更倾向当前获取方式，因此架构按最新取舍收敛。保留下文事实比较供未来具体需求参考；统一数据层的维护收益和整包依赖成本均未经本机测量，不能据此宣称任何一方实际更稳定。[本项目架构](../../docs/architecture.md)、[CNEquity 产品说明](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/README.md)、[日线字段契约](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/docs/zh/datasets/schema.md#daily_bars)

**有两点值得实际对照：** 它并非只封装 AKShare；行情与交易状态已经有直接适配器和多源补缺；北交所因子还专门用公司行为校正新浪口径。这可能减少自维护来源适配的工作，但不能由源码推导出准确率或稳定性必胜。[来源说明](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/docs/zh/datasets/sources.md)、[北交所因子计算](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/src/cnequity/derive/adj_factors.py#L1770-L1792)

## 1. 比较基线：Lite 当前已经有什么

以下只确认与本次替换判断有关的装配，不代替主报告对现有数据栈的全面梳理。

- **源码证实：** 在未注入行情源、未配置 fixture/history 数据库、也未显式注入 raw source 的默认生产装配中，`container.py` 会构造 `DailyPackageSource` 并传给 `UpdateService`。它的模块说明与 `SOURCE` 为“通达信完整原始日包＋独立新浪因子”及 `tdx.raw+sina.qfq-factor`；不能把当前 Lite 简化成“只有 AKShare”。[装配代码](<D:/Program Files/Dailyscreen/dailyscreenlite-main/backend/src/dailyscreen_lite/app/container.py:203>)、[完整日包与因子来源](<D:/Program Files/Dailyscreen/dailyscreenlite-main/backend/src/dailyscreen_lite/quotes/package_source.py:1>)
- **源码证实：** 换手率独立通过 `TurnoverService` 装配；当主源为腾讯时，明确增加东财备源。引入 CNEquity 的 OHLCV 不会自动替代这项领域能力。[换手率装配](<D:/Program Files/Dailyscreen/dailyscreenlite-main/backend/src/dailyscreen_lite/app/container.py:214>)
- **架构要求：** 新插件保留行情复权、真实换手率、日历/停牌和有限补取等业务判断，退出旧 FastAPI 应用与完整旧运行环境；当前实际来源接线集中在 Market 内部，不把旧应用装配一起搬入，也不默认启用 CNEquity 数据湖。[架构：技术栈与 Market 职责](../../docs/architecture.md)

## 2. 逐项核对

| 项目 | CNEquity 的可核实状态 | 对插件的意义 |
| --- | --- | --- |
| 行情来源 | **文档声明，适配器存在：** 日线主路径是内置 TDX 协议客户端；当前交易所行情板/TDX 批量行情补充，东财 clist/kline 补缺；北交所当期优先 BSE、历史优先 TDX，新浪补剩余范围。TDX 代码直接将 BJ 映射为 `market=2`。 | 从 Lite 的“完整日包”改成“协议分页/多源补缺”是采集策略变化，并非仅换库名；流量、冷启动时间和网络可达性必须实测。[来源文档](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/docs/zh/datasets/sources.md#daily_bars)、[TDX 适配器](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/src/cnequity/adapters/tdx_protocol/bars.py#L142-L178) |
| 日线单位与缺值 | **源码/契约证实：** OHLC 原始未复权，量为股，额为元；新浪日线适配器没有成交额，明确写 `amount=None`，没有用收盘价乘成交量伪造。 | 来源切换后字段完整度可能变化；不能将“收到一条 bar”视为插件所有字段都完整。[日线契约](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/docs/zh/datasets/schema.md#daily_bars)、[新浪日线实现](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/src/cnequity/adapters/sina/bars.py#L270-L295) |
| qfq/hfq | **源码证实：** 只持久化 hfq 因子；查询 qfq 时按查询范围内最新 bar 日期的锚点归一，新增 `adj_open` 等列，原 OHLC 仍保留。默认 `strict_adj=False`，缺因子以 1.0 补位并标 `adj_is_exact=False`，严格模式才抛错。 | 接口适配不能直接读取 `close` 当 qfq；应显式选 qfq、严格因子检查，并固定锚点/查询截止日。`adj_is_exact` 表示因子匹配状态，不能理解为数据准确率认证。[读取器参数与说明](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/src/cnequity/query/reader.py#L1013-L1053)、[缺因子处理](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/src/cnequity/query/reader.py#L924-L972) |
| 因子来源 | **源码证实：** 新浪为配置主源，提供 BaoStock 因子备源及按证券仲裁覆盖；备源是否运行还取决于 source 开关。 | 并非所有市场都拥有相同备源；不要从“有 BaoStock”推导 BJ 因子也有同样覆盖。[因子解析与缓存](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/src/cnequity/derive/adj_factors.py#L699-L780)、[备源门槛](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/src/cnequity/derive/adj_factors.py#L908-L945) |
| 北交所复权 | **源码证实，原因来自作者注释：** 对北交所交易所时期的因子，按本湖公司行为重算；注释明确说明新浪可能漏部分分红且送股带现金处理存在口径差异。仍抓新浪作台阶对照。 | 这是相对“直接沿用新浪因子”的实质候选改进；正确性仍依赖公司行为覆盖与事件日期，必须挑事件样本核对。[计算入口及原因](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/src/cnequity/derive/adj_factors.py#L1770-L1805) |
| 历史换手率 | **契约证实：** 标准 `daily_bars` 没有 `turnover_rate`/`turnover_pct`。项目其他表存在换手率：`fund_flow_ths` 是同花顺资金流补源快照、`sector_fund_flow` 是板块、`kpl_limit_ups` 是需 Tushare token 的涨停榜。 | 这些子集字段不能直接替代 Lite 的逐股历史 `TurnoverService`；若换后仍保留现有换手率源，就只是部分替换。[日线契约](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/docs/zh/datasets/schema.md#daily_bars)、[资金流换手率](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/docs/zh/datasets/schema.md#fund_flow_ths)、[涨停榜限定范围](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/docs/zh/datasets/schema.md#kpl_limit_ups) |
| 停牌与状态证据 | **文档声明：** 当前状态主源为沪深交易所/北交所行情板，东财只补未答到代码；`status` 与 `risk_warning` 分开。派生缺 bar 状态、缓存沿用和回溯当前快照不能免除日线欠账；有成交与停牌记录冲突时仍需补查。 | 与插件“未知不等于正常、任务结束不等于数据完整”的方向契合，可借鉴证据分类；本次没有运行状态流程来验证实际返回。[交易状态来源与边界](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/docs/zh/datasets/sources.md#trading_status)、[日线缺口规则](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/docs/zh/datasets/sources.md#daily_bars) |
| 北交所历史状态 | **文档明确限制：** BaoStock 历史状态只覆盖沪深股票；东财 ST 板与停牌名单不覆盖 BJ；当前 BSE 行情板不能证明完整历史 ST。可选 Tushare 按其权限及实际覆盖补证据。 | “支持沪深京”不能解释为“沪深京所有历史字段齐全”；但历史 ST 研究的限制，也不应夸大成当前 BJ 行情完全不可用。[BJ 历史证据边界](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/docs/zh/datasets/sources.md#trading_status) |

另一个比较口径值得单列：CNEquity 的契约说明 BJ 日线量额含大宗交易，而沪深不含；要按沪深口径计算 BJ 的均价或换手率，应先扣除大宗记录，且精选层早期缺相应记录。故即使以后按 `volume / float_shares` 派生换手率，也不能直接视为当前真实供应商换手率的等价替代。[北交所量额口径](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/docs/zh/datasets/schema.md#北交所的成交量和成交额含大宗交易)

## 3. 能否只采自选子集、减少依赖

**范围可以缩小，但默认初始化不是按自选股建湖。** 文档提供 `cne init --profile demo`，README 描述为 5 只股票最近 30 个交易日，独立目录；来源文档也明确日线显式小范围请求跳过无关全板扫描。单数据集回补支持按证券/起止日限定，因此有做小样对照的入口。[README 试用范围](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/README.md#快速开始)、[日线小范围路径](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/docs/zh/datasets/sources.md#daily_bars)

**文档同时限定：** 普通 `cne init` 为沪深京全市场近三年主干，`--since` 改起点仍是全市场；`--pack market --pack fundamentals` 不减少本次初始化下载，只改变后续调度组；`--layout-only` 只建布局，不产生研究数据。默认 init 不把全市场历史 ST 扫描作为完成条件。故“只跑 market pack 就是最小自选股安装”不成立。[初始化范围与 pack 边界](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/docs/zh/getting-started/initialization.md#init范围磁盘与续跑)

**安装依赖没有随采集子集裁剪。** `pyproject.toml` 明确选择 one install/no extras；运行时硬依赖包含 DuckDB、Polars、PyArrow、pandas、BaoStock、FastAPI、uvicorn 等。关闭期货/分钟/面板不等于不安装这些包。Python 声明 `>=3.10` 且列出 3.14 支持，与插件候选 Python 3.14 不构成声明层面的冲突；本机 Windows 安装、wheel 可用性及体积未测试。[依赖清单与设计注释](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/pyproject.toml)、[插件选定栈](../../docs/architecture.md)

研究判断：若只维护日线、换手率和状态，整包依赖不一定比裁剪现有实现更轻；持续扩展数据时，统一数据层可能减少逐源寻找、兼容和更新维护，但应结合实际所需数据集和成本评估。当前按用户取舍沿用现有链，不提前引入该依赖。

## 4. 版本与文档不能混为一谈

1. **已发布版本：** 本次主线程核实 PyPI 最新为 `0.23.0`，当前 main 的 `pyproject.toml` 同为 `0.23.0`；CHANGELOG 标记发布日期 2026-11-06。不能仅因站点跟随 main 就断言所有当前能力都未发布，也不能因版本号相同就推断 wheel 与所有后续 main 提交完全相同。[PyPI 0.23.0](https://pypi.org/project/cnequity/0.23.0/)、[源码版本](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/pyproject.toml#L5-L11)、[更新日志](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/CHANGELOG.md)
2. **站点内部有旧文案：** 同一首页上半部仍写 55 个登记数据集，下半部写 86 个，并明确其中有可选和占位入口。数量不能证明每个数据集已采集、历史连续或全部免费可用。[官网首页](https://rootsunc.github.io/CNEquity/)
3. **存在会影响实现的示例不一致：** 当前 `schema.md` 的 DuckDB 复权示例仍按 `a.adjust_type = 'qfq'` 联接；实际 derive 常量是 `STORED_ADJUST_TYPE = 'hfq'`，reader 再计算 qfq。照抄该 SQL 无法取得预期因子，应使用核对过的 reader 语义或正确的 hfq 归一化，不能只按文档例子接入。[SQL 示例](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/docs/zh/datasets/schema.md#duckdb-视图)、[持久化类型](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/src/cnequity/derive/adj_factors.py#L31-L39)、[qfq 查询语义](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/src/cnequity/query/reader.py#L1043-L1047)
4. **升级成本已是实际契约：** 0.23 将日线及因子等改为月分区，已有湖需迁移；直接 Parquet 消费者要关闭 Hive 日期推断并按文件内日期列过滤。这不是泛泛维护担忧，而是当前发布已有的接入变化。[0.23 升级说明及迁移](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/CHANGELOG.md)、[日线迁移契约](https://github.com/rootSunc/CNEquity/blob/90ed0a5ad0df455af8d1e2610a79b642956a2f69/contracts/migrations/0.23.0/daily_bars.md)

## 5. 只做一轮最小对照，再决定是否引入

以下为集成前验证，**本次均未执行**。先在小范围确认必需字段和数据行为，再扩充采集范围；插件架构提案已据长期维护需求调整。

- 使用独立目录、固定 CNEquity 0.23.0 和明确证券/起止日。样本取 6–10 只，涵盖沪深主板、创业板/科创板、1–2 只北交所、窗口内分红送转、窗口内停复牌、新上市不足窗口长度；若插件不研究退市股，不扩大到全量退市扫描。
- 对照同一截止交易日、同一 qfq 锚点下的原始 OHLCV、成交额、复权 OHLC、因子覆盖及真实换手率。CNEquity 读取显式 `adjust='qfq', strict_adj=True`，使用 `adj_*` 列；缺换手率记录为缺失，不由量/股本临时伪造。发现差异时回到源响应/公司行为，不先把两条来源之一当真值。
- 单列北交所分红、公司行为事件日和量额口径。确认差异究竟来自因子算法、大宗成交、代码迁移还是缺数据，避免只比最终收盘价误判。
- 在同一网络分别测小范围冷启动与次日增量的耗时、请求数、磁盘和内存，再模拟一次取消/重跑及一次来源失败；比较是否如实留下未解决范围，是否需要人工维护两套任务状态。
- 验收判断以业务结果为准：若无法提供所需真实换手率、qfq 严格覆盖或停牌证据，就保留现有对应能力；若通过且能减少维护代码，再以一个窄适配器取规范结果。不要同步引入其面板、MCP、调度和业务库来替代 DSH/插件已经拥有的职责。[插件职责边界](../../docs/architecture.md)

最终取舍：当前沿用 Lite 已使用的采集方式，保留一个插件自管 SQLite，控制持久化范围与下载缓存。以后若具体数据需求足以抵消集成成本，再复用本报告和小样验证评估 CNEquity；不并行维护两套默认采集和调度。本报告没有完成安装、性能比较或真实数据对账。

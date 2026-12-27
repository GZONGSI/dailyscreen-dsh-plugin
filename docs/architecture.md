# DailyScreen DSH 插件架构

本文记录 DailyScreen 的现行基线和已接受的架构决定。2026-11-25 确认的后续工单 01（原生右栏工作台与页面对象引用）、工单 02（引用范围行情与普通成果文件）、工单 03（监控、组内星标与周期复盘）、工单 04（导入、归类与观察组的日周月业务统计）和工单 05（Research 退役与候选包两端验收）已落地；旧 Research 运行时已退出，资料按实际清单导出为普通文件并迁移一个可复用方法为 DSH Skill。旧监控与复盘已在 core.144 退役，现行范围见[规则设计](adr/0009-rule-creation-and-evaluation.md)和[开发基线](development.md)。Lite 的路径二独立演进。

| 后续决定 | ADR |
| --- | --- |
| 显式原生引用绑定单条消息，读取范围与写入授权分别核验 | [ADR 0002](adr/0002-native-page-object-reference.md) |
| 主区与会话右栏共用工作台，打开与关闭外部证券详情不写业务位置，列表内点击才推进各自位置 | [ADR 0003](adr/0003-workbench-navigation-and-refresh.md) |
| Core 运行可调整的确定性监控规则，留存和发布结果，旧版复盘已退役 | [ADR 0004](adr/0004-monitoring-rules-and-publication.md) |
| 观察关系拥有组内星标 | [ADR 0005](adr/0005-observation-group-stars.md) |
| 分析成果保存为普通工作区文件，Research 退出运行时 | [ADR 0006](adr/0006-workspace-outcomes-and-research-retirement.md) |
| 以人工选出的候选范围为起点，用 AI 和量化方法改进选股流程 | [ADR 0007](adr/0007-screen-and-pick-positioning.md) |
| 区分研究范围、可读取范围和可操作范围 | [ADR 0008](adr/0008-research-scope-and-business-authorization.md) |
| 内置三榜、指标准入、规则创造与自定义榜单 | [ADR 0009](adr/0009-rule-creation-and-evaluation.md) |

## 1. 设计结论

**围绕人工挑选后的具体证券开展研究。** 导入时的筛选结果、归类和观察关系共同形成项目的研究范围。AI 分析、规则和因子用于比较这些标的，检验人工经验并改善研究顺序。历史分析回读当时的对象和可用信息，方法随实际研究沉淀。 [项目定位](adr/0007-screen-and-pick-positioning.md)

**采用 TypeScript DSH 插件、原生 React 工作台、一个持久 Python 领域 worker 和 SQLite。** DSH 管会话、模型、执行、文件和 Skills。DailyScreen 管证券业务事实、行情口径、监控结果、协作授权和业务操作回执。人工操作与 Agent 工具使用同一 Core Interface。

**例行监控由 Core 运行，自由分析在 DSH 会话里进行。** `monitoring` 读取 Market 已提交的行情，按版本化规则评估并发布结果。用户可以从候选、观察组或监控结果打开详情，将页面对象显式引入原生会话，根据分析加星、归类或按需保存带戳文件。按规则查看每日信号、全部符合与统计，历史实际与统一回算分开。榜单筛选、判定依据、历史统计和回算都使用各判定日的归类与观察关系。榜单证券详情标题区读取当前归类。若判定日归类已知且与当前不同，则并列展示两者。正文、排版、个人方法和普通知识由工作区文件与宿主 Skills 承载。

**规则与指标共用确定性表达式。** [策略工坊](../python/src/dailyscreen_plugin/monitoring/studio.py)在同一份目录上试算、验证并保存版本。计算只使用[限定运算](../python/src/dailyscreen_plugin/monitoring/composition.py)、固定的依赖版本及截至判定日已提交的输入。内置三榜提供完整的[可编辑条件](../python/src/dailyscreen_plugin/monitoring/rule_graphs.py)。[装配层](../python/src/dailyscreen_plugin/monitoring/assembly.py)保留原发布的读数、分类、信号和理由，原内置算法作为逐股逐日对照基准。移除门槛后不再叠加原榜判定。临时指标可留在规则内。明确保存的规则和指标在 `studio_versions` 追加定义和报告。

**投研中枢按研究方案运行。** [方案目录和命令](../python/src/dailyscreen_plugin/monitoring/hub.py)共用工作台的 `monitoring.daily.hub` 查询和 `monitoring.daily.commit` 命令。三榜和启用过的自定义榜用原 `rule_key` 投影为默认方案，沿用原版本与发布。schema 44 从第一次显式修改开始在 `plan_versions` 保存运行配置。新方案独立绑定规则版本、范围和参数，共用 `daily_work` 队列、市场快照与 `daily_evaluations`。同一天的手动运行、收盘运行和补评用同一份生效配置。固定名单保留实际成员，动态范围按日回放。常用和关注偏好独立存储。

**升级与会话只提交核对过的影响。** [升级准备](../python/src/dailyscreen_plugin/monitoring/upgrades.py)递归检查规则、指标及跟踪阶段的引用，逐方案列出参数、输出和同日差异。只给选中的方案及必要的依赖追加版本，按一笔事务验证输入、保留启停、写入及重评。未选择的方案仍可单独升级。原生会话遵循[规则创造指引](../skills/dailyscreen-creation/SKILL.md)，`dailyscreen_monitor` 的 `hub` 查询与人工共用试算，`dailyscreen_business` 的 [investment 动作](../python/src/dailyscreen_plugin/collaboration/investment.py)进入既有授权、冲突检查和回执流程。页面对象引用固定条件与证据，不授予写入权限。旧版 `creation`、`indicator` 保留兼容查阅与原比较报告复核，原版本仍可从 `indicator_versions` 读取。

**大名单按需读取。** 看板和工坊从[同一份计算结果](../python/src/dailyscreen_plugin/monitoring/pages.py)取名单索引与当页依据，名单超过 24 只时分开传输。排序、筛选和选取仍作用于全名单。今日关注只读可见证券的价量，遇到行情修订时保留原判定。连续试调仅复用输入和原方案判定，新参数每次重算。跨方案比较与单方案统计共用[分段计算和快照检查](../python/src/dailyscreen_plugin/monitoring/board_statistics.py)，每次按需读取明细，支持中途取消。

**业务统计从已保存的业务记录派生。** 只读 `statistics` 在同一日期范围与日/周/月分桶下汇总导入、归类与观察组，回放各期期末状态并说明历史覆盖；不复制业务事实，也不参与写入。

**使用现有行情来源和独立数据目录。** 默认日线使用通达信原始日包和新浪复权因子。真实历史日换手率、交易日历和停复牌由 Market 的现有来源提供。CNEquity 保留为比较资料。已安装的首轮包与目标设计之间的迁移顺序见[源码复用与实施顺序](#8-源码复用与实施顺序)。

### 总体架构图

下图是后续目标。宿主进程和 Python worker 都运行在本机，Web 浏览器与官方 Electron 使用同一套业务视图。

```mermaid
flowchart LR
  Person["用户"]
  subgraph UI["DSH Web 或 Electron 界面"]
    Shell["共用工作台<br/>独立主区或会话右栏"]
    Composer["原生会话与文件引用"]
    Select["问财页面 Adapter<br/>Web 助手 / Desktop 受管 guest"]
  end
  subgraph DSH["DSH Host"]
    Native["原生 Session · Agent · Skills · 文件"]
    Web["工作台 Adapter<br/>同源查询、上传、命令"]
    Agent["Agent Adapter<br/>原生引用、领域工具、回执"]
    Client["CoreClient<br/>进程管理和错误映射"]
  end
  subgraph Core["一个 Python Core worker"]
    Interface["Core Interface<br/>read · execute · receipt"]
    Business["Import · Classification · Observation · Notes"]
    Market["Market<br/>行情、统计、覆盖"]
    Monitoring["monitoring<br/>研究方案、跟踪与历史"]
    Stats["statistics<br/>导入/归类/观察组业务统计（只读）"]
    Collaboration["Collaboration<br/>逐消息依据、授权、挂起、冲突"]
    Storage[("SQLite · 插件独立数据")]
  end
  Workspace["DSH 工作区普通文件"]
  Provider["证券数据来源"]
  Person --> Shell
  Person --> Composer
  Shell --> Select
  Select -->|"结果加入待提交"| Shell
  Shell --> Web
  Shell -->|"附送页面对象引用"| Composer
  Composer --> Native
  Native --> Agent
  Native --> Workspace
  Web --> Client
  Agent --> Client
  Client <-->|受管 JSONL| Interface
  Interface --> Business
  Interface --> Monitoring
  Interface --> Market
  Interface --> Stats
  Interface --> Collaboration
  Market --> Provider
  Monitoring -->|"已提交数据与覆盖"| Market
  Monitoring -->|"按需取证券范围"| Business
  Stats -->|"只读业务记录与关系事件"| Storage
  Business --> Storage
  Market --> Storage
  Monitoring --> Storage
  Collaboration --> Storage
```

## 2. 技术栈重选

### 候选 A：裁剪 Python Core，最小 Interface

业务规则和事务继续集中在 Python，TypeScript 只做宿主和浏览器接入。代价是 Python 准备及一条进程通信链；收益是已有导入、去重、行情覆盖和恢复语义可以直接复用。这是现行方案。

### 候选 B：全部业务迁到 TypeScript

业务可放在 Node Worker 中，避免 SQLite 和大文件解析阻塞 DSH 主线程。基础安装可能只需 Node，但需要移植完整领域规则，并找到经验证的 XLSX、证券名单、交易日历、停复牌和行情来源 Implementation。现有资料不足以证明能低成本替代 AKShare 等能力；保留这些 Python 来源后，就不再是单运行时。

### 候选 C：TypeScript 事务，Python 只采集和计算

Seam 可以放在规范化证券、行情和计算输入处，Python 不写业务库，TypeScript 成为事实唯一拥有者。但仍要准备 Python，同时移植大部分业务和存储规则；首版要承担两端契约成本。只有“无 Python 也必须使用基础业务”成为明确需求时才值得重新评估。

| 比较 | A：Python Core | B：全 TypeScript | C：TS 业务＋Python 输入 |
| --- | --- | --- | --- |
| 外部 Depth | 统一 Interface 隐藏完整领域行为 | 可达到相同 Depth，但须重建 Implementation | 外部可同样深，内部跨语言契约更多 |
| Locality | 领域规则留在 Python，接入集中 TS | 最终集中 TS，迁移期同时维护两份规则 | 业务在 TS、来源在 Python |
| 主要 Seam | Core 与宿主之间 | Host 与 Node Worker 之间 | 业务与采集输入之间 |
| 首次改造成本 | 拆装配、裁数据表、改工作台接入 | 另加规则、存储、解析和来源移植 | 另加规则移植及跨端数据契约 |
| 完整功能运行成本 | Node＋Python，来源按需加载 | 替代所有来源后才能去掉 Python | Node＋Python |
| 本次选择 | **采用** | 保留为未来候选 | 首版不采用 |

这里的 Depth 来自一次调用完成业务规则、事务、回执和恢复，而非把大量旧方法改名成三个通用方法。`read` 与 `execute` 使用有限、明确的业务类型，不接受任意 SQL、任意方法名或任意 Python 代码。

### 选定栈与版本策略

| 位置 | 选择与基线 |
| --- | --- |
| 宿主 | 官方 DSH Web 和官方 Electron，验收版本见 [宿主锁](../host-lock.json)。Host 通过 Cordis 公开扩展接入，Electron 使用自身运行时。 |
| 构建 | 单个 npm 包，TypeScript 检查和 esbuild 构建 Host/Client。插件 Node 范围以 [package.json](../package.json) 为准，官方 Web CLI 的开发运行基线见 [开发说明](development.md)。 |
| 工作台 | TypeScript、宿主共享 React、插件范围内 CSS、React 本地状态和业务查询。现行行情图表使用 Lightweight Charts；业务统计按需引入 ECharts（折线/柱状/饼图，仅注册实际使用的组件与 Canvas 渲染器）。 |
| Python | 最低 3.11，开发与验收使用的解释器见 [开发基线](development.md)。随包提供 Python 源码，通过 `PYTHONPATH` 启动。当前实现（含行情来源）使用 Python 标准库。 |
| 存储 | Python `sqlite3` 和插件独立数据目录。普通分析成果、知识文件和 Skills 由 DSH 工作区承载。 |
| 测试 | Node 内置测试、Python `unittest`、打包后的 Web 和官方 Electron 验证。真实窗口行为使用对应宿主取证。 |

现行 **TypeScript Host + Python Core** 保留首轮已经落地的导入、归类、行情与 SQLite 事务。通用文件、模型运行和开放式计算使用宿主能力。问财页面保留独立的 Web 助手与桌面 guest Adapter。

### 数据获取与轻量存储

SQLite 嵌入 Core worker。每个插件数据目录有一个独立数据库，业务记录、必要的行情和监控数据通过 Core Interface 读写。库在第一次运行时准备，后续使用对应的 schema 迁移。

- **行情来源。** 日线使用通达信原始日包和新浪复权因子。日更只按本轮跟踪证券范围用 HTTP Range 读取对应日包成员，逐成员校验长度与 CRC；只有区间协议不可用才回退整包，仍保留供应商原始日线与新浪因子口径。真实历史日换手率使用腾讯，东方财富作为备源。交易日历及停复牌采用现有来源。来源的原始 HTTP 读取使用 Python 标准库。
- **统一口径。** Market 拥有复权锚点、单位、目标交易日、数据覆盖和有限补取。工作台、Agent 和 `monitoring` 使用 Market 提供的业务数据。
- **落库范围。** 已导入、候选和观察涉及的证券保存业务需要的历史。日包提供全市场成员，日更只取跟踪范围所需成员，逐股数据按业务范围落库，统计查询保留所需区间。下载、解压与落库成本分别衡量。
- **留存。** 归类、笔记、来源和业务操作回执保存在独立库。监控留存实际触发依据和复盘采用的结果。可重新获取的日包缓存和临时文件按用途清理。

网络采集、下载和解析放在数据库写事务之外，数据经过短事务发布。宿主与 worker 生命周期见 [`5](#5-进程协议与长操作)，备份、工作区文件与旧研究资料见 [`6](#6-数据与成果)。

### 可替换数据来源的最小 Interface

工作台、Agent 和监控通过 Market 的业务 Interface 使用数据。供应商变化集中在 Market 内部的来源 Seam。这里需要统一 Interface，但只覆盖当前实际数据能力。生产来源与固定样本形成可验证的两个 Adapter；Tushare Pro、东财、通达信其他接口或 Wind 等在实际接入时新增 Adapter，不提前生成空实现或搭建数据源插件市场。

按数据能力选择来源，不设置必须包办所有数据的全局供应商。当前日线来源可以是通达信日包＋新浪因子的组合，换手率仍使用腾讯/东财；以后可以只将日线换成 Tushare，其他来源保持各自配置。装配处用简单显式映射选择已实现的 Adapter，不加入动态发现、通用路由引擎或自动竞价选源。

| 内部能力 Interface | 统一输出与职责 |
| --- | --- |
| 日线序列 | 指定证券与日期范围的未复权 OHLCV、兼容的复权因子及来源说明；Market 生成业务采用的复权序列 |
| 历史日换手率 | 实际交易日、真实历史百分比与采用口径；缺失不以当前股本估算填充 |
| 交易日历/停复牌 | 按各自实际调用形成小 Interface，返回已覆盖日期和有证据的状态；不由无行情反推停牌 |
| 证券名单 | 按沪、深、北分别取得 A 股身份。Market 校验后写入同一 SQLite，Core 的导入和名称查询共享已发布的名单 |

财报、公告或资金流真正进入需求后，再增加对应的数据类型和 Interface；不预先把所有未来数据塞进一个 `fetch(kind, params)` 大字典。一个 Adapter 可以提供多项能力，也可以只提供一项；本次配置不支持某项能力时应明确返回不支持。

统一契约至少约定：证券身份含交易所且保留代码前导零；日期范围含起止日；当前 A 股价格/金额为元、成交量为手、换手率为百分比数值。Adapter 负责供应商字段、日期、单位和分页的转换，以及其凭据、请求限制和 SDK 使用；一次批次准备及日包缓存由 Implementation 复用，不因统一查询形状重复下载。返回结果带实际覆盖、来源、采集时点和口径/版本引用，不能把空结果一律当作查询成功。无权限、暂时失败与不支持需要可区分，缺值保留未知。

复权因子的数值公式、方向和归一化也属于契约，不能只把不同来源的字段改成同名。Adapter 将已验证兼容的原始行情与因子交给 Market；不满足该口径的来源不宣称支持该能力。供应商只返回数据，不直接写业务库；Market 统一校验覆盖并发布到现有 SQLite 表，不按供应商复制一套候选、观察或行情业务结构。

更换已实现来源可以集中改配置；接入全新来源仍需编写 Adapter 并核对实际权限、覆盖和口径。切换时对受影响的行情缓存做重叠区间核对，必要时重取所需历史，不直接拼接不同复权口径的序列。已发布的监控结果保留当时采用的依据。使用同一批样本验证各 Adapter 的单位、复权、缺失和来源，再做少量真实联网核对；沿用已明确的备源策略，不扩建自动混合任意供应商的数据系统。

## 3. 能力归属与 Module

下表描述五项 ADR 落地后的职责。界面通过 Host Adapter 调用 Core，Agent 通过原生工具调用同样的业务能力。普通工作区操作使用 DSH 的文件、执行与 Skills 接口。

| Module 或能力 | Interface 与职责 |
| --- | --- |
| DSH | Session、会话历史、模型、输入队列、审批、子代理、Jobs、工作区文件和 Skills。拥有右栏布局及原生输入组件。 |
| 工作台 | 复用业务页面，管理当前页面、独立证券详情浮层和返回位置。按各业务 Module 的变化依据回读。 |
| Import | 提交与确认来源、读取批次和业务操作回执。统一处理 CSV、XLSX 和文本解析、证券识别、逐来源恢复、同日去重。 |
| Classification | 候选工作队列与详情、版本化归类与显式导航。管理每日入选、状态转换（待决定/稍后处理/已观察/暂不关注/已清理）、处理记录、按宿主 Profile 保存的固定队列与上一轮快照。跨日再次入选时，已完成的队列保留原归类结果，未完成的队列继续跟随最新状态。开始最新归类、重新生成队列和全库积压统计均使用最新业务状态。 |
| 观察与 Notes | 读取观察组、按范围保存的观察位置与排序、笔记和观察详情（只读）；保存观察关系与组内星标，删除组时按最终归属判定状态。星标仅用于组内记忆提示。 |
| Market | 采集并发布规范行情，提供范围读取、区间统计、交易日历、停复牌、覆盖与轮次状态。内部来源 Adapter 统一供应商口径。 |
| `monitoring` | 评估确定性规则，管理规则版本、触发依据、结果留存、发布与规则内统计。按需从业务查询取得对象范围，从 Market 取得已提交的数据。 |
| `statistics` | 只读业务统计：共用日期范围和日/周/月分桶，按已保存导入日、归类动作日与观察关系事件回放汇总与期末状态；提供汇总、明细和历史覆盖说明，不写业务库。观察组期末回放依赖 Observation 在关系写入时追加的加入/移出事件。 |
| Collaboration | 保存原生会话关联、逐消息读取依据、业务计划、持久挂起与冲突裁决。Host Adapter 提供可信调用身份并同步宿主状态。 |
| 选股结果交接 | 取得当前完整股票代码，加入导入页的待提交列表或输出 TXT。Web 和 Desktop 的页面承载及读取差异留在浏览器 Adapter。 |
| 成果文件、知识库 | 在 DSH 工作区保存、查找和引用。DailyScreen 提供正式成果的对象与必要元数据，原生会话组织正文及生成文件。 |

Core Interface 的三类调用为 `read(kind, input)`、`execute({ requestId, actor, command })` 和 `receipt(requestId)`。以 [现行协议](../src/contracts/protocol.ts) 为传输基线，具体查询和命令由各 Module 声明。以下列出现用入口与后续新增能力。

| 用途 | Interface |
| --- | --- |
| 临时打开证券 | 候选与 Agent 继续用 `candidate.detail(candidateId)`；观察详情用只读 `security.detail(securityId)`（同一读取服务首屏与来源分页）；监控星标用 `observation.memberships(securityId)`（只返回身份、状态、版本与组内星标）。工作台保存返回点。 |
| 持久人工定位 | 候选在固定工作队列内用 `candidate.view`（定位）、`candidate.navigate`（前后一位）、`candidate.round`（下一轮/回看/返回）与 `candidate.start`（开始最新归类）。观察用 `observation.focus`（按 Profile 与当前观察范围保存）。卡片单股归类通过 `markViewed: true` 声明将打开下一只详情，自动前进时在同一事务标记目标已查看，列表和批量操作不作此声明。定位、导航与单股决定的回执按新位置所在页返回，正常决定无需补读队列。回执重放只读回提交当时的快照，最新位置以重新读取为准。 |
| 行情读取 | `market.series` 按日/周/月返回前复权或不复权序列；日线只装载首屏 `limit+1` 根并给出完整范围的总数、最早一根与下一页游标，周/月线按完整日线聚合后再窗口化。读取不改写缓存或业务状态。 |
| 组内星标 | 已落地 `observation.star.set` 指定目标组、证券、目标状态及原先读取的组版本；加入观察可用 `starGroupIds` 同时加星。 |
| Agent 行情读取 | 已落地 `dailyscreen_read kind="market"`：从本条输入所允许的证券范围读取 `market.analysis` 的日线、换手率、统计与覆盖。保留请求区间、实际首末日、复权、日线来源与 `turnoverSource`，完整序列按 `before`/`limit` 分页；前复权失败或无区间数据时 `marketDataAsOf` 保持 `null`。 |
| 每日监控 | `monitoring.daily` 下的 board、statistics、results、parameters、preview、trial、signal 提供只读查询。evaluate 发布评估，apply 调整参数，control 暂停或继续补算。原生会话只读工具为 `dailyscreen_monitor`，改参走 `dailyscreen_business` 的 parameters 动作。 |
| 业务统计 | 已落地只读 `stats.business` 与三类明细 `stats.import.items/classification.items/observation.items`：三类共用日期范围，按北京时间自然日、周一至周日和自然月分桶（部分周/月标注实际起止日）；导入按已保存的导入日区分发布批次、去重证券、按日入选、首次/跨日再次入选、区间内多次入选、来源与批次内重复行；归类按动作发生日统计成功动作与涉及证券（含周末），并按周期实际截止日回放待归类/稍后处理/暂不关注/观察等期末状态；观察组按关系加入/移出事件（schema v22）回放各期成员、净变化与期末数量，全体观察组按证券去重并区分跨组移动。只读结果附历史覆盖起点；早于覆盖起点的期末状态返回 `null`。HTTP 路由 `GET /dailyscreen/api/stats/business|import/items|classification/items|observation/items`；工作台从「投研中枢」的「业务统计」进入，点数字或图表项按同一条件打开批次、证券与动作明细。 |
| 普通成果文件 | 已落地 `dailyscreen_outcome` prepare/save/validate：准备并校验时间戳、对象戳、形成缘由和数据截至日期，经 DSH 的文件权限（文本）或执行/沙箱链路（Word/PDF 二进制）落盘并返回实际路径。prepare/save 复用本会话同区间的已完成行情读取，不重新取数；validate 同时核对机器戳与文件可见戳。 |

详情读取按可选能力 `stock-detail-reads` 握手：新 Core 直接提供 `security.detail` / `observation.memberships`；旧 Core 缺该能力时，Host 在同一个详情入口内把 `candidate.detail` 投影成新形状，候选旧契约、Agent 候选读取与旧插件包继续可用。新查询只读，沿用现有数据库与写命令，不需要迁移或复制业务记录。

### 所有调用者共用的规则

1. `Actor` 由 Host Adapter 根据真实人工请求或 Agent 工具执行上下文填入。业务范围、组权限与规则调整权限由 Core 校验。
2. 先读取对象及版本再提交修改。过期版本返回 `state-conflict`，界面或工具明确提示重新读取。
3. 同 `requestId`、同业务内容返回已保存结果。相同身份提交不同内容返回 `request-conflict`。短写入和业务操作回执同事务提交。异步命令受理后返回 `accepted`，此时**没有回执**；在原任务仍在排队或运行时，同一身份重试只能读回同一受理结果，不能因为后台已补齐到期日而提前写成完成回执。
4. 导入逐来源记录受理、确认、发布与恢复结果。跨午夜重试采用首次受理的北京时间导入日。批量归类的预期业务失败逐项返回，非预期异常回滚整批。
5. 网络采集与耗时计算在 SQLite 写事务之外完成。行情轮次受理、逐股发布及覆盖分别表达。
6. 传输断开时，按原 `requestId` 查回执或重试。监控补算的日期队列随库持久化，恢复后按未完成的日期继续。
7. 打开详情和回读采用只读查询。人工需要推进持久位置时调用显式导航命令。Agent 的业务事实变更通过回读反映在工作台。

组内星标随 `(groupId, securityId)` 观察关系生效。`observation.star.set` 在同一事务校验当前关系和原组版本、保存标记、推进组版本并记变更前后的星标状态。Agent 业务计划要覆盖实际目标组内的该证券。已有观察关系以普通观察迁移，移出后重新加入是一条新的观察关系，迟到请求仍须通过原版本校验。见 [ADR 0005](adr/0005-observation-group-stars.md)。

## 4. DSH 接入与协作语义

### Web 与官方 Electron Desktop

两端使用同一个插件产品和同一套业务 Module；桌面端是明确适配目标。Host 插件运行在 Harness 运行时，不能因为外层是 Electron，就假定它能直接调用 Electron Main 的窗口、WebContents 或任意 IPC。桌面专属能力通过官方提供的桥接接入，公共界面继续复用。

[官方侧栏浏览器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/client/ui-sidebar-browser/README.md)分别使用 Web iframe 与 Desktop `<webview>`。可用 `ctx.sidebarRight.openTab('browser', { params: { url } })` 打开网页；Web Profile 需确认已启用该入口。优先复用这一入口，不开发通用地址栏、标签管理或浏览器内核。问财交接没有依赖该入口：Web 用插件打开的问财原网页（避免 Web Profile 是否启用浏览器入口成为前置条件），Desktop 用自有租约 guest。

桌面端的原生 guest 需经 `DesktopBrowserBridge.acquire(workspace)` 取得租约和分区，并由 `release` 收尾。只有在自有选股视图确有需要时，才参考官方受管 guest 接线封装窄 Adapter；不抓取其他页签的私有 DOM 或持有其内部对象。Host 路由与资源使用宿主认可的相对入口，验证 Desktop 自定义协议下的认证和来源转发，不硬编码 Web 的 localhost origin。

### 问财选股与股票代码交接

用户在问财正常登录、输入条件后，可选择“传入导入页”或“下载 TXT”。主操作为“传入导入页”：取得当前完整股票代码后登记为一条待提交来源并打开导入页；用户按现有流程提交，Import Module 负责识别、去重和发布。另一个操作将相同代码集合下载为每行一个代码的 TXT。

内部先取得 `codes: string[]`，保留代码前导零，再根据所选去向交接。直接传入可复用现有文本来源解析，不必新增临时 TXT 或第二套导入逻辑；候选在用户提交后由正式导入批次发布。两种去向使用同一份已取得的结果，不为了改变去向重新执行问财查询。只提取代码，名称、行情和财务字段不进入交接数据，不另建通用网页采集平台。

交接 Module 的小 Interface 是“读取当前完整代码集合，再交给导入页或文件输出”，浏览器差异留在内部 Adapter：

| 运行端 | 页面承载 | 结果读取 |
| --- | --- | --- |
| Web | 问财原网页（由插件打开独立窗口） | 用户安装的轻量扩展/页面助手在问财页读取，经 `postMessage` 交回插件；普通父页面 JS 不能直接读跨域 iframe |
| 官方 Desktop | 插件自有、已获租约的受管 Electron WebView | 通过 `webview.executeJavaScript` 注入同一份提取器读取当前查询代码；只返回代码集合，不向问财开放 Node 或业务库 |

两端共用 `resources/page-assistant/extract.js`。提取器根据表头确认代码列，分页时核对结果页地址，完成后核对总数和页数。Web 的助手包可通用安装，工作台打开问财标签页时发起连接。扩展弹窗展示并确认打开方来源，本地记住已确认的工作台。助手只向该来源发送实际页面状态和结果。切走时取消本次读取并解除连接。Desktop 注入同一提取器，按本次读取身份轮询。

Desktop 自有 guest 按官方租约契约实现：`acquire('dailyscreen-wencai')` 得到租约与分区，创建 `name=lease`、`partition=partition`、`src=about:blank#lease` 的 `<webview>`，等 `dom-ready` 后才导航；读取前后按事件重新注入提取器。桌面主区把单个 webview 挂在 DSH 主栏（锁定版的 `[data-global-panel]`），用 CSS 锚点跟随问财面板。切到会话等其他主区时隐藏原页、停止插件读取轮询，返回时重新探测，不重新导航。会话右栏沿用宿主页签保活。停用插件、显式故障重开或关闭窗口时释放页面。分区由宿主管理。Desktop 仅在问财原站读写指定的登录 Cookie，使用 Web Crypto 的不可导出密钥和 AES-GCM 加密，密钥与密文保存在桌面应用的 IndexedDB 中。该存储由桌面应用同源页面共享，不提供同源插件间的隔离。首次进入空分区时恢复一次并保留原过期时间，检测到退出后清除。凭据不经过插件 Host、Python、日志或导出。Web 继续使用浏览器自身的登录状态。guest 不弹窗、不下载。

插件主界面通过公共 `fileActions.save` 输出 TXT，以 `read → Blob` 提供同一代码集合。Web 发起下载，Desktop 使用原生保存对话框，保存服务暂不可用时提示重试。每次交接在同一事务内登记来源并写入回执，保留列表中的其他来源和输入框内未加入的内容。用户可逐项移除或清空。导入受理归档原件，并在同一事务内移出本次已受理的交接。工单 06 记录该流程和旧草稿迁移的验收。

真正需要验证的是：问财正常登录和查询能否完成、当前代码是否已全部返回、分页如何汇总，以及宿主是否允许自有 guest 的只读执行。两端分别验收代码直接预填导入页并沿用正常导入流程，以及可选 TXT 输出；验证单纯交接不发布候选。可以内部使用总数核对完整性，但不保存其他指标。只有可见几十行时不宣称取得全部结果；重新查询也不等于取得用户刚才看到的那一批。读取结果只有在“声明总数 == 去重代码数 == 实际读取页数覆盖”时才算完整；不完整时界面说明原因并拒绝交接。

### 工作台与领域工具

独立主区和 DSH 原生会话右栏共用工作台。独立主区支持无活动会话时直接办理业务。右栏 Adapter 在原生会话中提供 Session 和页签身份，使用宿主的并排、折叠和全屏呈现。现行包已把工作台注册在 `main`（侧栏条目）与 `sidebar.right.pane.tab`（会话右栏）；会话内入口是右栏页签类型自带的「开始」页卡片（`guide` 条目，与工作区文件、新建终端、浏览器同级，排在浏览器之后），不放进「更多工具」子菜单；挂起/继续放在工作台「插件设置 → 运行与诊断 → 协作诊断」，不占会话页头。右栏服务缺失时退回只有独立主区。见 [ADR 0003](adr/0003-workbench-navigation-and-refresh.md) 与[工单 01](../.scratch/2026-11-25-monitoring-and-native-workbench/issues/01-native-session-workbench.md)。

工作台复用问财、导入、候选归类、观察组、个股详情和数据中心。规则榜单与业务统计各自通过所属 Module 查询。全局搜索、规则榜单、统计与研究成果等外部证券引用统一打开独立「证券详情」浮层：只读 `security.detail`，不切换业务页签、不写候选队列位置、观察位置或查看标记。候选与观察列表内点击才推进各自位置：候选列表点击名称或行正文由 `candidate.view` 定位；观察列表点击即选中并由 `observation.focus` 保存（按宿主 Profile 与当前观察范围各存一份）。打开浮层和列表内点选都允许编辑笔记、调整观察关系，观察页不提供「重新归类」。见 [ADR 0003](adr/0003-workbench-navigation-and-refresh.md)。

候选与观察根据业务操作回执版本回读。回执是提交当时的快照：正常单股决定直接采用其中的匹配页，回执重放与非当前股动作按最新事实回读；旧读取和迟到响应按 `navigationRevision` 与读取序号作废，不覆盖另一入口已经推进的位置。行情根据 Market 的更新状态轮询；工作台把行情轮次签名的变化并入候选/观察的 facts token，行情更新完成后共用视图按同一信号回读。规则榜单与规则内统计根据 `monitoring.daily.signal` 的发布状态回读；发布签名包含规则版本，规则页打开时也必须随之重读，不能用缓存的旧版本提交。自动行情可以在无新业务操作回执时发布。各视图读回当前事实和覆盖，挂起恢复由 Host 生命周期触发。

浏览器通过插件同源入口调用 Core，上传转换为插件管理的来源引用。Host 使用宿主认可的相对入口，并按宿主认证规则处理请求。Agent 工具按业务意图暴露少量查询和命令，通过已关联会话的作用域或公开条件注册。计划把日线、换手率、覆盖和统计接到 Market 的只读入口，监控查询与规则调整经 `monitoring`。通用文件、外部资料查询、开放式计算和 Skills 走 DSH 现有能力。

#### 工作台插件设置

工作台齿轮直接打开插件设置，运行与诊断作为设置分类按需读取，异常状态条可直达该分类。设置对话框与业务页并列挂载，使用工作台可用宽度选择双栏或单页导航。设置不触发页签切换。常规只提供浏览位置记忆、显示方式记忆和预取 K 线。主区与右栏各自记录上次选择，优先响应显式业务跳转。关闭对应记忆时从内置默认开始。临时搜索和历史日期不随位置恢复。

K 线样式在个股详情中配置。ChartSettingsProvider 兼容旧的共用布局，开启显示记忆后，修改样式仅保存当前工作台面的值。同一页面用偏好变更事件同步，不同窗口监听 storage 事件。

主工作台、会话右栏和独立的研究范围菜单从 [`palette.css`](../src/client/palette.css) 取色，用 `light-dark()` 跟随所在宿主的 `color-scheme`。涨跌文字、迷你走势与 K 线共用涨跌色。今日关注的迷你走势按末日相对前一交易日的收盘变化着色，量柱按各日相对前一交易日的收盘变化着色，平盘或缺少相邻收盘价时使用中性色。金色标示星标、多条依据、临界名单和固定参照。

Canvas 图表在初始化和主题变化时批量解析颜色。个股图表按实例复用配色，切换主题时原地更新主副图、均线和判定日标记，隐藏期间等恢复可见后再绘制。普通切股不挂载取色元素。

仅本人可通过插件设置接口更改共用目录的选项。新会话默认值复用 business_modes 的全局行，独立工作台不创建占位会话。定时更新沿用运行记录的目录裁决。Schema 35 在 plugin_settings 单行保存独立的导入补取开关，缺行沿用原目录策略。首次修改定时开关前先以旧值插入缺失行，已有独立选择不覆盖。保存定时策略时再次校验原采用值，运行中的 Core 定期读回，不重启宿主。旧 Core 不支持 settings.update 时不能写入新的定时策略。目录配置冲突期间暂停定时与导入补取，裁决后恢复各自策略。AI 补取沿用数据目录的 ai-market.disabled 标志。设置接口一次返回目录采用值、Core 生效值和 AI 补取状态。会话按钮收起时读取计划摘要，展开时只展示活动计划详情。操作记录按需读取，Core 返回距最早一项过期的时间，到期清空并重读。共享设置与本端偏好分开，重置偏好不改写共享值。

#### 日常交互

- **进入工作台。** 投研中枢首次进入今日关注。主区与会话右栏共用选股监控、策略工坊、统计复盘和研究成果。
- **查看监控结果。** 各方案独立筛选、排序并记忆行情表、走势墙或左右分栏。点名称打开外部详情，点行查看当日依据。浏览只影响名称样式。
- **进入会话。** 在会话右栏时使用当前会话。从独立主区可以新建 DSH 分析会话。继续旧会话时，从 DSH 会话列表选中后在右栏引用对象。独立主区切到会话时能否一步附上引用，在锁定版 Web 和官方 Electron 分别验证。
- **带着对象发问。** 在个股详情附上证券引用，在原生会话指定规则和日期核对依据。旧监控引用明确失效。
- **调整观察关系。** 个股详情显示所在的观察组及各组的星标。已在组内时可对指定组加星，尚未入组时可选择组并在加入时勾选加星。操作结束后留在详情，主动返回时恢复原列表的位置和筛选。
- **规则统计。** 以顶部日期为研究截止日，按规则选择统计范围和后续观察期。下钻按原评估身份或所选回算版本回读。
- **找回分析。** 原件和编辑仍由 DSH 工作区承载。自 `0.9.0-core.89` 起，Host Adapter 在成果工具成功写入后，将渲染字节额外保存在插件数据目录 `research-files/`，也允许从工作区或本机主动收录。主区直接检索和预览这些本地快照，右栏可切换工作区与本地目录。保存失败时分别报告工作区与本地结果。快照按 SHA-256 和格式去重，目录原子发布，正文不进入 SQLite，备份需单独包含该目录。
- **研究方法。** 自 `0.9.0-core.90` 起，本地方法快照保存在独立的 `research-methods/`。项目方法须来自 DSH 当前会话目录中 `.agents/skills/<名称>/SKILL.md`，宿主适配层在展示与读写时都核对实际路径，排除用户主目录、全局 Skill 及跨目录链接。仅插件内置研究方法、通过插件复制或保存的项目方法和用户主动收录的文件进入本地目录。宿主仍负责 Skill 的安装和执行。

### 原生会话研究与显式引用

普通会话可直接发现 `dailyscreen_read`，按问题查询本地资料。输入框按钮展示模式、计划与工作台入口，`/dailyscreen` 直接聚焦当前会话工作台。未附引用时可以直接查询，指定选区后按引用核对成员。对照资料用 `supplement=true` 单列。子任务只读。AI 行情补取开关跟随数据目录，独立于后台更新和人工刷新。Core 按实际缺口排除已有和在途覆盖，Host 按本次输入累计，指定范围超过 200 只时，只有自主操作可免问。全量更新始终需要本人确认。

每个存活的会话 Agent 保留最近 10 份有序研究结果，按排名 ID 追问。结果不唯一或会话重建后无法核对时请用户澄清。排名只确定对象和顺序。

指定集合采用**显式原生页面对象引用**。插入引用时确定证券身份及采用条件，保存会话内可复用的只读引用。DSH 原生发送携带该引用，Host 取得实际消息 ID 后，使用 `(session_id, native_message_id)` 在协作记录中幂等绑定。浏览和筛选变化作用于之后选取的引用。队列中已绑定消息可编辑正文，改换引用时取消原消息后重新发送。隔离 Web 已实测队列编辑保留同一引用、取消后换引用重发，以及宿主重启后草稿引用与按消息绑定恢复。见 [ADR 0002](adr/0002-native-page-object-reference.md)。

`agent/inbox/inserted` 是持久化入队后的通知，`agent/pre-step` 是可等待的执行前校验。Host 按消息保存当前领取的输入依据，并在执行前核验。只有一个页面对象引用时，读取工具可以默认使用。多条证券引用按原顺序取并集并去重，`contextRef` 用于收窄范围或指定单条详情。部分绑定失败时暂停依赖全集的操作，可明确指定有效引用继续。入队前序列化失败保留草稿，入队后只读引用绑定失败以 `context-unavailable` 提示，原生会话可继续。跨会话发送只传递只读引用。旧委派签发、兑换和 Agent 直接写入入口均已关闭。

### 当前输入的业务计划

本人在输入框选择只读研究、智能协作或自主操作。初始为智能协作，首次创建会话时固定当时的全局默认值。会话按宿主 Profile 和原生 ID 隔离。Host 校验真实用户消息、调用身份和指令原文。子任务只读。模型区分建议、具体指令与委托选择，使用 `dailyscreen_business` 一次提交完整明细。入队时按消息冻结模式上限，领取时核对原文与当前连接，只能领取一次。模式收紧会约束排队消息和未提交操作，放宽只用于新指令。缺少入队依据时仍可研究，写入需重新发送。文件仍由 DSH 独立授权。

Python Core 在 SQLite 保存点内按顺序试跑同一组领域命令并回滚，按独立变化对象、重要影响、模式及意图判断。只读禁止业务变更。智能协作下明确指定的常规变更最多 10 项免问，自主操作最多 50 项。只有宿主认证为所有者的插件接口可批准待处理计划。DSH 的通用审批不能证明本人选择。批准只绑定当前计划，执行过程只传计划身份与明细位置。

提交前重新核对任务、挂起、冲突、原值及版本。在途登记沿用协作冲突机制。每项业务回执、原值、写后事实与计划进度在同一事务中提交。停止和断线后不能恢复临时许可，继续剩余项需新指令并重新预览。Schema 33 的 `business_modes`、`business_tasks`、`business_plans` 将模式、任务和逐项记录分开。工作台「插件设置 → 运行与诊断」按 Profile 展示 AI 操作记录，输入框控件与 `dailyscreen_history` 只读当前会话。查询使用同一份业务计划，按逐项结果落定时间默认保留 60 天，可在「AI 协作」调整为 30、60、90 或 180 天。可要求每次 AI 业务变更均确认，关闭后仍执行原有高影响操作确认。过期立即停止展示和恢复，启动及每日维护清理。独立业务回执、正常业务历史和宿主聊天正文不参与重建。

本人可从操作记录预览、确认撤销。Agent 通过 `dailyscreen_business` 指定唯一原计划，受当前会话模式、任务上限、对象范围和重要变更规则约束。恢复按逆序执行，逐项核对写后事实，保留最新人工修改。恢复原归类、观察关系及加入时间、星标、笔记和组名。删除新建笔记或仍为空且未变化的新组时再次确认。删除、规则修改和行情更新不提供撤销。原记录保留，恢复另记请求和结果。

Schema 34 在共享库升级事务内一次性按业务回执核对旧在途登记，清空旧协作数据并删除旧交付和输入表。挂起、冲突和逐消息引用从新输入起重新建立。宿主启动和首次读取待处理项时，按记录版本排除旧协作请求，保留新版协作及普通业务请求。升级前应让两端旧执行正常结束，旧版卸载释放自身持有的暂停占位。

### 挂起、冲突与协作总览

- **手动挂起。** 持久保存挂起意图，宿主控制实际执行与后续领取。显式继续后解除。用户从相关会话看到真实状态及可用操作。
- **写入冲突裁决。** 人工请求撞上已领取且在途的同对象 Agent 写入时，保留待处理请求，引导选择 Agent 优先或人工优先。人工优先等待在途结算，从最新事实重新校验并提交。已有提交按实际回执保留。组内星标的迟到请求继续校验原观察关系的组版本。
- **协作总览。** 作为按需诊断入口显示已关联会话、在途写入和待裁决冲突。发生冲突时，从实际业务操作进入；刷新后仍待裁决的冲突可找回。Host 在启动和会话生命周期上完成会话关联与挂起恢复。迁移工作台轮询前分别在 Web 和官方 Electron 核对这些行为。
- **宿主状态。** 原生 Session 管队列、执行、历史、暂停过程与归档。当前实现的原生停止与持久挂起接线见 [开发说明](development.md#agent-协作手动挂起与冲突裁决工单-05)。

### 人工与 Agent 共用业务的时序

```mermaid
sequenceDiagram
  participant P as 用户
  participant W as 工作台
  participant S as DSH 原生会话
  participant H as Host Adapter
  participant C as Core
  participant F as DSH 工作区

  P->>W: 从候选、观察组或监控结果查看详情
  W->>C: 按对象身份查询详情
  P->>S: 插入页面对象引用
  S->>H: 准备会话内只读引用
  H->>C: 保存实际对象与条件
  P->>S: 原生发送
  S->>H: 入队通知含原生消息 ID
  H->>C: 按会话和原生消息绑定读取依据
  S->>H: 执行前核验本次领取的引用
  H->>C: 按范围读取 Market 或监控结果
  C-->>H: 返回数据、口径和覆盖
  H-->>S: 返回领域查询结果
  opt 用户明确委派业务写入
    S->>H: 调用领域工具
    H->>C: 校验授权并执行版本化命令
    C-->>H: 返回业务操作回执
    W->>C: 按业务状态回读
  end
  opt 用户需要留存分析
    S->>F: 通过宿主文件链保存带戳成果
    F-->>S: 返回文件位置以便打开和续谈
  end
```

## 5. 进程、协议与长操作

### 一个共享 Core

工单 01 已实现双端共用 Core 与进程生命周期，工单 02 已实现跨端业务、浏览位置、请求恢复与原生协作。工单 03 候选包 `0.9.0-core.14` 加入运行版本管理、协议与能力协商以及维护迁移、备份与恢复。官方 Electron 窗口内的迁移、维护切换、托盘与正常退出已按 `0.9.0-core.12` 验收；窗口内的真实插件更新与卸载仍待补验。 [共用 Core 架构](architecture/shared-core.md) · [工单 03 收工复验](../.scratch/2026-11-28-dsh-dual-host/issues/03-upgrade-and-recover-core.md#收工复验)

每个数据目录只有一个活动 Core，由本机 Web 与官方 Electron 各自的 Adapter 按需启动或连接。Python Core 独占打开业务库、迁移和调度；宿主只做发现、连接和业务调用。

- **启动与发现。** 候选先取得 `worker.guard` 的 OS 锁，打开并恢复 SQLite，建立 `127.0.0.1` 动态端口监听，再原子发布 `core-endpoint.json`（实例 ID、端口、一次性凭据、PID、运行版本、schema 与能力）。未取得锁的候选以 `data-dir-busy` 退出，其宿主回到发现流程。两端同时启动时只有一个候选取得锁，另一端读记录并连接同一实例。宿主**不删除**连接记录：锁记录与连接记录是两次独立读取，按旧锁快照删除可能误删刚被胜出实例发布的记录；陈旧文件由下一次发布覆盖。持锁 PID 仍存活但记录连不上时，宿主启动一个候选去抢锁核验归属——抢到说明是陈旧 PID 被复用，报 `data-dir-busy` 说明锁确实由另一个活动 Core 持有。
- **握手。** 每条连接首帧发 `hello`（协议版本、连接凭据、实际数据目录、可选期望实例）；Core 核对凭据、协议、实际目录与实例后回 `ready`。记录与 `worker.lock` 用于定位与诊断，OS 锁决定谁可以写。
- **并发。** 每条连接独立关联 JSONL 帧 `id`，业务请求进入有界队列，由一个分发循环调用现有 Core Interface；`ping` 由连接线程直接回应，长查询不阻塞心跳。单连接或整体队列满时只拒绝该请求（`busy`），其他连接继续工作。
- **数据管理。** 本人设置页通过同源路由发出独立维护请求，预览只在原宿主连接上有效两分钟。清理复核范围后独占业务写入与运行记录，行情事务提交和压缩后两端按新标识刷新。自动维护复用 Core 维护循环，每天在空闲时按配置执行。行情过期删除默认关闭，启用后须先创建并校验备份。仅轮换自动备份，手工和升级备份保留。离线重置和卸载清理使用独立标准库工具，共用 worker 与运行记录锁，中断标记阻止新 Core 启动。见[离线清理与恢复](testing-and-recovery.md#离线清理与恢复)。
- **离开、崩溃与停用。** 宿主退出、崩溃或停用插件只关闭自己的连接；Core 与另一端继续使用原 PID、实例和已受理任务。最后一端离开后进入空闲等待（默认 60s，`DAILYSCREEN_CORE_IDLE_SECONDS`）；「没有登记连接」与「切换到收尾」在同一临界区完成，期间回来并完成握手的宿主不会被这一轮空闲收尾断开。等待结束后停止领取定时任务、明确拒收新业务，给已受理请求留结算时间（默认 30s），再停止监听、删除本实例连接记录并退出。最终关闭先停监听、后释放锁；宿主见过 `core-closing` 后把随后的连接拒绝按收尾等待处理，不误判成假死。行情与监控的写入线程都停止后才释放 `worker.guard`；任一 join 超时就保留锁并让进程退出，由 OS 回收。
- **重连与有界重启。** 连接中断后在宽限期（默认 15s）内重连同一实例。原实例确实退出时，本进程做一次有界重启（`maxManagedRestarts=1`）；仍失败则停到 `failed`，由用户「重新准备并重试」。两个宿主共享按数据目录与目标运行版本记录的启动失败预算：连续快速失败 3 次后暂停自动重试 60s；正常争锁 `data-dir-busy` 不计入，另一数据目录独立。预算文件是只追加的事件流，两个宿主同时记录不会丢计数；已握手但很快退出的实例同样计入，按实例 ID 去重。失败事件归属于实际连接的 Core 运行版本；单条 TCP 连接断开而原实例仍持有锁并存活时不计入退出预算。
- **状态与维护。** `worker.phase` 区分 `starting`/`ready`/`reconnecting`/`failed`，失败带 `code`、原因与诊断日志尾部（`core.log`、`core-startup.json`）。`core-unresponsive` 的维护入口在发信号前重新核对：连接记录与锁记录必须属于同一实例、同一 PID 且进程存活；新开一条本机连接做 hello 探针，只有「TCP 能连上但不回应握手」才允许终止。Core 已恢复响应时直接接回，不再终止；端口已关闭、握手被拒或正在收尾时只报告原因，不发信号。发完 `SIGTERM` 后先等进程自行退出；仍在时重新核对记录/锁/实例/PID 并再做活体探针，只有仍「连得上但不回应握手」才补发 `SIGKILL`，发现已开始正常结算就不再强制终止。终止后进程仍在运行则保留记录并报 `terminate-failed`，绝不显示已终止。旧版受管 worker 持锁且未发布本机连接时显示 `core-locked` 并提示先停用旧插件。

宿主启用且自动补取开启时，插件加载即准备并连接/启动 Core；关闭时不占进程，首次业务使用时再连接或启动。Python 准备失败仍只影响准备状态，普通 DSH 会话可以继续使用。

### 启动器

独立 Core 使用 `node:child_process` 的 detached 启动、忽略的 stdio，工作目录为数据目录。这样它不依赖宿主的 stdout 管道，也不会被宿主 `ctx.subprocess` 在 Windows 上的 kill-on-close Job 一起结束；宿主退出后另一端的连接和已受理任务继续。Windows 上优先用同目录的 `pythonw.exe`：官方 Electron 宿主本身没有控制台，detached 的控制台子进程会新建一个可见窗口，而 `windowsHide` 在这种情形下不可靠；没有 `pythonw.exe` 时回退到 `python.exe` 并用 `windowsHide`。Python 模块仍随包分发，靠 `PYTHONPATH` 定位，不需要安装进解释器。宿主停用不终止共享 Core；显式维护与测试使用 `shutdown` 帧或按身份终止。真实 Web 与官方 Electron 内置宿主进程的双端验收见[工单 01](../.scratch/2026-11-28-dsh-dual-host/issues/01-shared-core-lifecycle.md)。

### 内部 JSONL 协议（版本 2）

生产传输是 `127.0.0.1` 动态端口上的 JSONL 帧；stdio 入口保留给进程级测试、故障注入与离线核对，两者复用同一套帧定义、大小上限、业务分发和错误形状。启动后的 `ready` 帧返回协议版本、实例 ID、PID、数据目录、schema、运行版本和能力；此后每帧 `id` 只关联当前连接的一问一答，`requestId` 才是持久业务身份。协议声明及帧大小上限见 [contracts/protocol.ts](../src/contracts/protocol.ts)。

```json
{"id":"rpc-17","method":"read","kind":"candidate.detail","input":{"candidateId":"000001.SZ"}}
{"id":"rpc-18","method":"receipt","requestId":"decision-42"}
{"id":"hb-3","method":"ping"}
```

大文件经暂存引用传递，领域查询按业务需要分页。行情获取、解压和监控计算在 SQLite 写事务之外完成，连接仍可收帧、心跳和收尾。单次会话取消结束自己的等待或独占动作，多个调用者共享的更新按实际运行结果结算。断链后的业务结果按原请求身份核对。

### 自动更新与 DSH Jobs

Market 默认在北京时间 16:30–22:30 每小时有限补取，白天启动时补缺。可推迟开始、限制重试轮次、关闭白天补缺或仅自动更新观察组。这些选项不影响手动更新与导入补取。自动轮次与目标交易日持久化，错过多个时点合并补取。最后一个宿主离开后的空闲等待期间仍可按已选定的目录配置运行；收尾开始后不再领取新时点，Host 关闭期间的缺失由下次启动核对。失败保留最后可用数据及实际日期，逐股结果和覆盖说明归 Market。

手动、自动和重试的全量补取只改变处理先后，不改变受理时登记的证券范围：待归类（待决定、稍后处理）的股票先准备日线并逐股发布，其余股票随后在同一个后台轮次继续。单股更新、研究补取和导入后显式证券名单保持原顺序。

两批共用本轮查到的通达信日包版本与区间目录。精简日包换版时，首批使用暂存成员，次批准备成功后才替换缓存指针，失败或取消仍可读取原缓存。首批逐股事务提交后，工作台通过行情状态轮询刷新对应 K 线，每轮只通知一次；超过 100 只时清空整代图表缓存。轮次结束仍按最终结果刷新。

需要通过 DSH Jobs 展示或取消 Agent 长操作时，以业务操作 ID 关联。工作台和 Agent 都从 Core 读取实际进度与覆盖，自动补取和监控运行各自按其业务状态呈现。

### 方案评估、持续跟踪与历史

[ADR 0009](adr/0009-rule-creation-and-evaluation.md) 沿用 Market 提交行情后唤醒的评估线程。手动评估、调参和补算在读事务中取快照，释放事务后计算，提交前复核输入。重复输入复用评估身份。算法语义变化时递增内置算法版本。本次内置三榜与算法版本 3 的基准一致。更正和调参保留先前发布，停用后仍能用原 ID 查阅。只手动运行的方案不加入收盘扫描。

规则判定区分符合条件（`matched`）和信号（接口保留 `changed`）。昨日未知不能推断为首次进入。规则可公开独立状态或事件，看板临时筛选不改变公开定义。对照当前与前一交易日时使用同一版本，分别按各日可知的业务事实计算。多方案统计以共同可判定的范围为准。统一版本回算只读。

[持续跟踪](../python/src/dailyscreen_plugin/monitoring/tracking.py)将发起时的成员、阶段、版本和价格依据固化在 `track_batches`，逐股按交易日向 `track_steps` 追加轨迹。发起日只定起点，缺失的日历和行情不得跳过。自动发起使用 `track_triggers` 去重，有发起规则的补算按时间顺序推进。暂停来源方案不终止已发起的轮次。今日关注按当前订阅合并同股来源，复盘按当时结局读取。

插件设置与看板齿轮共用「投研中枢」。方案常用和事件订阅保存在 `hub_preferences`。入口显隐、顺序、布局和列宽由本端保存。首选入口在主工作台与会话右栏间共用。隐藏和排序只改变展示，所有方案仍可经看板切换。

同一数据目录通过 `daily_work` 的 `policy` 共享自动评估、历史补算和「导入股票跟踪期限」。内置榜和自定义榜从股票最近一次导入起跟踪 60（默认）、120、250 个交易日或长期跟踪。长期跟踪不要求日历覆盖导入日。持续跟踪的观察组成员不受导入期限限制。Schema 43 为旧目录从升级次日起记录统一期限，沿用原全局选择的 120 或 250 日，原随榜及短期限归为 60 日。更早的历史按旧版规则快照回放。`plugin_policies` 保存[运行策略](../python/src/dailyscreen_plugin/policies.py)和范围生效记录。仅本人可提交更改，按组核对原值。导入来源及期限、观察组和暂不关注的纳入范围从北京时间次日起生效，历史回放按判定日读取。新交易日、监控对象变化、行情更正可分别控制自动评估。关闭自动评估保留手工入口。关闭自动补算只处理最新日，限定最近 20、60、120 个交易日时保留其余队列，保留单榜暂停。

监控页可见时检查发布签名，签名变化才重读榜单。今日关注和各方案看板按判定日查看信号。插件设置与 K 线设置的开关切换即保存。共享策略按组校验原值，冲突时重新读取，避免覆盖另一端的改动。

启动和行情变化后，监控线程以最近已收盘行情为截止点，按启用规则和跟踪期限检查连续交易日历。回撤修复默认至少需要 80 日，另预留一个最长调整周期帮助确认原前高。缺月由 Market 逐月补取，网络等待期间不持有写锁，不触发个股更新。失败时使用已有覆盖评估，15 分钟后重试，也可从榜单立即重试。补齐引起输入变化时沿用更正发布流程。

历史实际只读已发布的评估。工作台先查发布摘要，再按发布身份每页读取 50 个符合代码。统一回算和统计按交易日读取快照，规则计算在读事务外进行。统计按请求分批推进，输入变化时终止旧查询。Core 最多保留四个临时统计快照，切换条件或取消时释放，统计下钻按原快照每页读取 50 条。统一回算按所选版本重判，不能写成上线前的正式发布。后续表现以事件等权，按事件日监控池作基准，观察窗不能超过截止日。缺失行情、未到期和无效分母单列。

工作台与原生会话的区间试算按交易日向 Core 取数。原生会话每页最多返回 10 个完整交易日，累计达到 64 KiB 时提前结束该页。续查沿用原条件、截止日和快照标识，每次重新核对授权范围，依据变化时须从头试算。

首次升级在 schema 40 的同一事务中删除旧六规则的九张专表。升级前由来源 Core 核对在途任务并备份。共用回执、引用及业务表保留。旧接口不在新 Core 注册，旧引用不能转指新榜。


### 监控中的业务统计

已落地。从监控工作台按日期范围查看导入、候选归类和观察组的变化，并可在同一范围内切换按天、按周和按月统计；从统计数字或图表项打开构成它的批次、证券和业务动作。Core 提供只读 `stats.business` 与 `stats.import.items`/`stats.classification.items`/`stats.observation.items`，HTTP 路由为 `GET /dailyscreen/api/stats/business|import/items|classification/items|observation/items`。

- **导入。** 已分别统计成功发布批次、去重证券、按日入选、首次入选、跨日再次入选、区间内多次入选、来源行、批次内重复行和同日多来源证券。周/月桶按周期重新去重，不把日桶相加；同一证券同日的两个来源保留各自批次，可对回来源记录。
- **归类。** 已按操作发生日统计期间成功动作（含稍后处理、暂不关注、重新归类、加入观察、跳过、移出观察组、重新入队、清理出池）与涉及证券，并按各桶实际截止日回放待归类、稍后处理、暂不关注、观察等期末状态。初始状态为待归类；更早的清理等历史动作归入 `other`。行业、题材属于另行扩展的统计维度。
- **观察组。** 已按关系加入/移出事件回放各期成员、净变化和期末数量；分别计算各组期末成员与全体观察组按证券身份去重后的数量，并区分跨组移动（期末仍在观察范围但组集合变化）与观察范围净变化。删除组保留当时组名与移出事件。

折线图展示期末数量走势与每期去重证券，分组柱状图比较各期动作和入选次数，饼图查看选定周期的状态分布或各组期末占比。工作台使用按需注册的 ECharts；图表、汇总与明细共用 Core 计算的同一日期范围与分桶口径。柱图、折线和饼图点开后带上对应动作/状态/时点筛选，不打开范围更大的清单；观察组期末人数、折线与饼图可追溯到该时点仍在组内的证券。

按北京时间的自然日、周一至周日和自然月分别汇总。导入按已保存的导入日期归集，归类和观察组变动按操作发生日期归集（含周末）。批次和操作按发生次数计，区间涉及的证券按周期去重，期末数量按本周期的实际截止日读取。选择的日期范围只覆盖某周或某月的一部分时，分桶返回实际起止日并在图表与说明中标注。候选「首次入队」按其创建（发布）时刻归属：问财链接次日补录仍记在原导入日，但候选到发布时才进入待归类。

观察关系从 schema v22 起记录事件。v24 清理 v23 重复回填的加入事件，v25 在可核对的关系记录和操作回执表明早期事件缺失时恢复覆盖标记。缺口按实际时刻判断，跨过缺口或从缺口当天更早时刻开始的操作汇总和明细条数返回 `null`。期末成员按该日结束时的覆盖独立判断。覆盖完整的库在首次关系事件前的期初与期末成员均为 0。统计查询保持只读。

## 6. 数据与成果

### 目标数据归属

| 位置 | 保存内容 |
| --- | --- |
| 插件 `dailyscreen.sqlite3` | 证券身份、导入批次和每日入选、归类记录、观察关系及组内星标、笔记、显式保存的业务位置和业务操作回执。 |
| 同一数据库的 Market 表 | 原始日线、复权因子、换手率、交易日历、停复牌状态、版本、覆盖和更新轮次。 |
| 同一数据库的监控记录 | 参数版本、每日正式发布、逐股依据、当前发布指针和补算进度。 |
| 同一数据库的业务统计依据 | 观察关系的加入/移出事件（含组名快照与操作者，供期末回放）、v22 升级时的遗留历史覆盖时刻；v24 只清理迁移重复/误写，不改写正常业务事件。统计本身只读，不再复制导入、归类或观察组事实。 |
| 同一数据库的协作记录 | 原生 Session 关联、只读页面对象引用、逐消息绑定、授权、持久挂起、在途写入和裁决结果。 |
| 插件独立目录 | 导入原件、市场日包缓存及暂存文件。可重新获取的缓存按用途清理。 |
| DSH Session / 工作区 | 原生输入与会话历史、普通成果文件、知识文件和 Skills。 |

插件库使用 WAL、外键、短事务和单调 schema 迁移。在线备份使用 SQLite backup 和需要一起保存的业务文件。DSH 工作区按其实际目录保管。已有数据升级通过匹配版本和独立测试副本核对。Lite 日用库保持独立，迁移时使用明确的离线来源和流程。

```mermaid
erDiagram
  SECURITY ||--o{ CANDIDATE_SELECTION : "每日入选"
  SECURITY ||--o{ OBSERVATION_MEMBERSHIP : "被观察"
  OBSERVATION_GROUP ||--o{ OBSERVATION_MEMBERSHIP : "含组内星标"
  OBSERVATION_GROUP ||--o{ MEMBERSHIP_EVENT : "记录加入/移出"
  SECURITY ||--o{ MEMBERSHIP_EVENT : "关系主体"
  SECURITY ||--o{ NOTE : "有笔记"
  SECURITY ||--o{ MARKET_SERIES : "有规范行情"
  LINKED_SESSION ||--o{ PAGE_REFERENCE : "固定只读引用"
  LINKED_SESSION ||--o{ PAGE_REFERENCE_BINDING : "按原生消息接收引用"
  PAGE_REFERENCE ||--o{ PAGE_REFERENCE_BINDING : "绑定到消息"
  LINKED_SESSION ||--o{ INPUT_BASIS : "绑定交付输入"
  DAILY_VERSION ||--o{ DAILY_EVALUATION : "评估"
  DAILY_EVALUATION ||--o{ DAILY_OUTCOME : "逐股依据"
  DAILY_EVALUATION ||--o| DAILY_CURRENT : "当前发布"
```

图中表达业务关系。具体表和索引按各 Module 实际查询和事务需求决定。只读页面对象引用单独成表并按 `(session_id, native_message_id, ref_id)` 绑定，避免只读依据进入交付输入的写入门控；交付输入的 `INPUT_BASIS` 保持原授权语义。

### 普通成果文件与知识库

用户在原生会话里做开放式分析，需要留存时按需保存 Markdown、PDF、Word 或 HTML。每份正式成果带可读的生成时间及其时区、实际对象戳和形成缘由。涉及行情时注明数据截至日期。对象戳保留稳定证券、组或批次身份及可读范围，集合分析记录实际采用对象。DailyScreen 准备并校验元数据，正文和版式按任务确定。

文件生成、写入和找回使用 DSH 工作区。Agent 按当前会话权限保存成果。工作台所有者手动保存已有 Markdown、HTML、项目 Skill 或复制内置方法时，宿主仅为本次操作使用 `workspace-write`，不改变 Agent 的会话权限。成功后返回实际工作区路径，用户可打开文件或通过原生文件引用继续讨论。Markdown 和 HTML 以及 PDF、Word 的实际生成、戳内容、写入和引用分别验收。值得反复使用的个人方法进入 DSH Skills，长期资料和经验进入工作区的普通知识文件。

### Research 退役与旧资料

Research 运行时已在 `0.8.0-native.23` 退役：工作台「成果」页、`dailyscreen_research`/`dailyscreen_artifact`/`dailyscreen_knowledge` 工具、`/research/*` 路由、Core 的 Research/Knowledge 装配与启动恢复、动态知识/方法注册均已移除。旧库表（schema 14/15 的研究表）与旧 `snapshots/`、`artifacts/` 文件只为兼容历史资料保留，运行时不再读写；其清理由独立决定处理。

退役前按实际清单盘点并导出了旧报告、方法与固定输入：3 个旧数据目录中共 6 个报告版本、1 个共享方法、3 份固定输入，未完成发布和未登记文件均为 0。导出为普通 Markdown/JSON 知识文件，清单见 [`docs/research-retirement/`](research-retirement/README.md)；旧方法 `maotai-range-review` 的单股量价口径已并入随包综合研究方法 `skills/dailyscreen-method-selection-review/SKILL.md`，改用 `dailyscreen_read kind="market"` 与 `dailyscreen_outcome`，不再依赖旧运行时。替代链路的验收沿用[工单 02](../.scratch/2026-11-25-monitoring-and-native-workbench/issues/02-agent-market-and-workspace-files.md)，退役与两端组合见[工单 05](../.scratch/2026-11-25-monitoring-and-native-workbench/issues/05-research-retirement-and-release-verification.md)。见 [ADR 0006](adr/0006-workspace-outcomes-and-research-retirement.md)。

## 7. 仓库与交付形态

后续目标布局如下。

```text
dailyscreen-dsh-plugin/
  package.json
  pnpm-lock.yaml
  host-lock.json
  cordis.patch.yml
  src/
    host/       # DSH 工具、同源路由、输入接线和 CoreClient
    client/     # 共用工作台、业务视图和宿主挂载
    contracts/  # 协议、工具 Schema 和业务读写契约
  python/
    pyproject.toml
    src/dailyscreen_plugin/
      core.py
      transport.py
      storage.py
      imports/ classification/ observation/ notes/ market/ monitoring/ statistics/ collaboration/
    tests/
  skills/       # 需要随包分发的领域方法
  resources/    # 证券名单、页面助手等静态资源
  scripts/      # 构建、准备与宿主验证
  tests/        # Node 侧接线和协议验证
  docs/
    adr/
  .scratch/     # 本地规格与工单
  .local/       # 开发宿主及测试产物
  dist/         # 构建输出
```

插件包包含 Host、Client、Python 源码、Skills 和资源。安装与运行环境准备分开，界面显示解释器检查与启动结果。Python 源码通过 `PYTHONPATH` 使用符合要求的解释器，独立 venv 按开发说明准备。DSH 及其 React 运行时由宿主提供，用户的业务库和工作区跟随各自目录。打包和验证入口见 [开发说明](development.md)。

## 8. 源码复用与实施顺序

### 复用清单

| 范围 | 复用方式 |
| --- | --- |
| 导入、证券识别、候选归类、观察和笔记 | 复用已落地规则与测试。业务操作复用 Core 的版本、事务和回执。 |
| 行情、统计、数据中心 | 复用 Market 的口径、覆盖、来源 Adapter 和真实样本。Agent 的只读取数使用同一份已保存数据。 |
| DSH Agent 接入 | 复用锁定版公开会话、原生引用、工具和文件接口，以及必要的挂起与冲突语义。 |
| 首轮 Research | 用其当前取数语义作为 Agent 迁移对照。按需迁出旧成果和知识资料，满足退役条件后移除运行时接线。 |
| Lite 工作台 | 复用实际用到的业务视图和操作顺序。具体代码、版本和来源见 [Lite 复用记录](lite-sources.md)。 |

### 纵向实施切片

1. **原生引用和工作台。** 在同一会话旁打开工作台，查看详情和返回原位置。附送一个原生引用，确认发送后切页、排队及重启读回都按该条消息定位。读取范围与写入授权逐条核对。
2. **Agent 直接取数与普通成果。** 在页面对象引用范围内读取 Market 行情、统计和覆盖，走一遍原生会话分析、保存带戳文件、重新打开和续谈。
3. **监控与组内星标。** 首条监控用真实问财入选批次回放累计涨幅和期间回撤，找回原先搁置、暂不关注或未列为重点的对象。以这条规则跑通评估、发布、查看、星标、回读和周期复盘。用样本核对同一输入重试、补数后新结果及原复盘依旧可追溯。按星标选择范围时使用 Observation 的组内关系。首批其余规则及回放范围见[监控 ADR](adr/0004-monitoring-rules-and-publication.md#首批规则范围)。
4. **Research 退役。** 已确认直接取数和普通成果路径可用，按实际清单导出首轮报告、方法与固定输入，把可复用方法迁为 DSH Skill。旧界面、工具、动态方法注册、Core 装配和恢复接线已移除；基础业务与历史数据仍可读，旧库表/文件保留待独立处置。
5. **打包与两端验收。** 用锁定版 Web 和官方 Electron 分别验证受影响的主流程；记录安装、启动、worker 收尾、共存与必要的恢复证据。

### 验证放在 Interface 上

- **现有业务。** 经正常入口核对问财交接、导入、归类、观察、笔记、行情和重启读回。检查候选列表内点击定位、观察列表点击即选中，以及各观察范围各自恢复排序与位置；外部引用打开独立证券详情后，原页签、滚动位置和业务位置不变。
- **原生会话。** 检查两条排队消息引用不同对象、发送后换页或会话、重启恢复、序列化失败及入队后只读绑定失败。确认只有明确授权的操作能够写入。协作总览迁移后，验证启动和会话事件仍能恢复挂起，未结算冲突仍可找回。
- **监控。** 通过固定时钟和真实行情样本核对覆盖、缺失、周末、停牌、晚到换手率、规则修订、重跑及周期发布。用重复请求核对同一依据只产生一份评估结果。
- **星标。** 同一证券在不同组分别操作。核对旧库默认值、并发组版本、移出再加入、Agent 的组与证券授权，以及星标回执不含旧理由。
- **成果和迁移。** 在两端保存、打开和重新引用各格式带戳文件，验证实际文件权限及工作区路径。退役验证使用旧库副本，核对保留资料的导出以及基础业务的冷启动和读回。

### 开发验证与宿主恢复

日常开发与验收复用现有 DSH 实例。宿主接入在 Web 和官方 Electron 上分别核对，验证写入使用独立插件数据。业务测试优先回放 Lite 留存的原件或导出样本，用合成例补足边界条件。宿主故障按 [测试与恢复](testing-and-recovery.md) 取证与恢复，发布、版本和现行成本基线见 [开发说明](development.md)。

## 9. 依据与待验证事项

### 现行基线与设计依据

- [首轮规格](../.scratch/2026-11-10-first-release/spec.md) 与 [最终包验收记录](../.scratch/2026-11-10-first-release/issues/08-release-coexistence-and-recovery.md) 记录已交付行为和验收边界。
- [领域术语](../GLOSSARY.md) 与 [五项后续 ADR](#dailyscreen-dsh-插件架构) 说明新的职责与业务语义。
- [宿主锁](../host-lock.json) 与 [开发基线](development.md#投研中枢与-schema-44) 说明实际包、测试结果及 Web/官方 Electron 版本。
- [DSH 右栏](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/client/ui-sidebar-right/README.md)、[原生输入引用](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/client/ui-input-trigger/src/types.ts) 和 [原生入队](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/core/agent-loop/src/inbox.ts) 用于核对锁定宿主的挂载、提交与逐消息绑定。
- [DSH 文件工具](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/fs/tool-fs/README.md) 与 [工作区文件引用](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/context/file-reference/README.md) 用于核对成果的写入、路径和后续引用。
- [Lite 复用记录](lite-sources.md) 与 [CNEquity 比较](../.scratch/2026-11-09-data-sources/cnequity-review.md) 记录业务源码、行情来源及原有取舍。

### 后续接线验收

- 隔离 Web 核对了右栏原生引用、序列化失败保草稿、逐消息绑定和并行会话。正式 Electron 窗口用独立库冷启动后读回同一草稿、引用、挂起和合成待裁决记录。显式继续后真实模型读回原引用的固定监控结果。 [工单 01](../.scratch/2026-11-25-monitoring-and-native-workbench/issues/01-native-session-workbench.md)
- 宿主权限链下的 Markdown、PDF、Word 和 HTML 生成、戳内容、工作区落盘、预览和跨会话引用。工单 02 已在锁定 Web CLI 与官方 Electron 内置宿主运行态用真实模型核对引用范围读取、四种格式保存、写后校验、浏览器打开 Markdown/HTML/PDF，以及另一条会话用原生 `@` 补全插入文件引用并读回续谈；Word 另用 Microsoft Word 16.0 实际只读窗口打开核对，四种格式在实际 Electron 窗口中经用户确认均可在右侧栏打开并点击引用 chip。见[开发说明](development.md#引用范围行情与普通成果文件后续工单-022026-11-26)。
- 旧 Research 资料的保留和按需导出：已盘点 3 个旧数据目录并导出 6 个报告版本、1 个方法与 3 份固定输入，清单见 [`docs/research-retirement/`](research-retirement/README.md)；退役后的候选包两端组合、冷启动与恢复结果见[工单 05](../.scratch/2026-11-25-monitoring-and-native-workbench/issues/05-research-retirement-and-release-verification.md)。

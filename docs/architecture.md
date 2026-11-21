# DailyScreen DSH 插件架构

本文记录首轮交付的架构与职责。工单 01 已完成安装与运行验证，业务工作台及后续接入按[首轮规格](../.scratch/2026-11-10-first-release/spec.md)推进。Lite 的路径二继续独立演进。

图表：[完整总图 SVG](architecture/overview.svg) · [业务时序](architecture/workflow.svg) · [worker 生命周期](architecture/lifecycle.svg) · [数据关系](architecture/data.svg)。SVG 可放大查看；下面的 Mermaid 是图表源。

## 1. 设计结论

**采用 TypeScript DSH 插件、原生 React 工作台、一个持久 Python 领域 worker 和 SQLite。** 把现有业务规则提取为深 Module，去掉 FastAPI、独立应用外壳、旧 SDK 执行链和重复的会话管理。

**沿用 Lite 当前数据获取方式，按需提取到 Market Module；保留一个插件自管的 SQLite 文件。** 默认行情链为通达信原始日包＋新浪复权因子，真实历史日换手率、日历和停复牌沿用已使用的对应来源。CNEquity 保留为比较材料，不作为首版依赖或另一套默认数据后端。新增数据需求从 Market 的业务 Interface 使用，来源细节留在内部，不提前建设通用数据平台。

本项目是个人轻量项目的插件化改造。目标是减少自行维护的职责、部署步骤和依赖，而非统一语言或搭建通用平台。基于本地 DSH Web 的公共插件能力开发，同时适配 `deepseek-ai/deepseek-harness` 的官方 Electron 桌面端，两端验收版本见[宿主锁](../host-lock.json)。两端共用领域 Core 和业务视图，宿主差异集中在 Adapter；业务数据仍在宿主机器。远程执行世界和多用户部署不属于首版支持范围。

DSH 拥有会话、模型、执行、聊天和通用工作区；DailyScreen 拥有证券业务事实、业务操作回执、固定证据和成果。工作台与 Agent 使用同一个业务 Interface。Skills 描述分析方法，确定性 Implementation 校验并提交业务动作。

首轮按[完整交付规格](../.scratch/2026-11-10-first-release/spec.md)验收，包含真实行情、Agent 协作和问财一键代码交接。业务规则与主要操作习惯以 Lite 为基准；插件从独立空库开始，旧数据迁移另行处理。2026-11-10裁决保留结构化成果、精确续谈及共享知识/方法版本，计算只固定输入与最终报告，Web 接受一次安装页面助手。详见[冲突复核](../.scratch/2026-11-10-design-conflicts/review.md)。下述切片是实现顺序，不能据此缩减首轮交付范围。

### 总体架构图

图中外框标明实际运行位置；框内 Module 不等于独立进程或独立软件包。实线是调用或读写，虚线是通知或状态关联。

```mermaid
flowchart LR
  Person[用户]
  subgraph Browser[界面：Web 浏览器或官方 Electron 渲染进程]
    Workbench[DailyScreen 工作台<br/>选股 · 导入 · 归类 · 观察 · 数据 · 成果]
    Chat[DSH 原生会话界面<br/>输入 · 历史 · 过程 · 停止 · Jobs]
    BrowserAdapter[选股页面 Adapter<br/>Web 页面助手 / Desktop 受管 WebView]
    Export[选股结果交接 Module<br/>读取完整代码集合 · 选择去向]
    ImportDraft[导入页草稿<br/>预填股票代码 · 沿用现有导入流程]
  end
  subgraph Host[DSH Node 进程]
    Native[DSH 原生能力<br/>Session · Agent · 模型 · 工具 · 工作区]
    subgraph Plugin[DailyScreen 插件 Host：TypeScript]
      Web[Workbench Adapter<br/>插件同源路由与上传]
      Tools[Agent Adapter<br/>领域工具 · Skills · 结果卡片]
      Collaboration[Collaboration Adapter<br/>显式会话关联 · 对象交付 · 原生控制接线]
      Client[CoreClient<br/>调用关联 · 进程生命周期 · 错误映射]
    end
    Jobs[DSH Jobs<br/>Agent 长操作的展示与取消]
    Workspace[DSH 工作区与文件能力<br/>普通材料 · 脚本 · 可变草稿]
  end
  subgraph Python[一个 Python 领域 worker]
    Facade[DailyScreen Core Interface<br/>read · execute · receipt]
    Import[Import Module<br/>解析 · 识别 · 确认 · 发布]
    Decisions[Decision Module<br/>归类 · 观察 · 笔记 · 人工浏览]
    Research[Research Module<br/>统计 · 固定输入 · 结构化成果<br/>领域知识与方法版本]
    Market[Market Module<br/>行情口径 · 覆盖 · 更新与有限补取]
    Sources[市场来源 Adapter<br/>按数据能力选择 · 统一返回口径<br/>当前：日包/因子 · 换手率 · 日历/状态]
    Policy[Collaboration Module<br/>范围快照 · 手动挂起 · 实际写入冲突]
    Storage[内部 SQLite 与文件 Implementation<br/>事务 · 版本 · 回执 · 发布索引]
  end
  subgraph Disk[插件独立数据目录]
    DB[(一个 SQLite 文件<br/>业务事实 · 所需行情与因子<br/>知识/方法版本 · 最小协作关联)]
    Files[文件<br/>导入原件 · 固定数据集 · 结构化成果]
    MarketCache[市场文件缓存<br/>按版本复用的日包 · 下载暂存]
  end
  Provider[外部证券与行情来源]
  Models[宿主配置的模型提供商]
  Wencai[问财页面<br/>登录 · 条件选股]
  CodeFile[股票代码 TXT<br/>每行一个代码]
  Person --> Workbench
  Person --> Chat
  Workbench --> BrowserAdapter
  BrowserAdapter --> Wencai
  Workbench -->|获取股票代码| Export
  BrowserAdapter -.另行验证的结果读取能力.-> Export
  Export -->|默认：传入导入页| ImportDraft
  ImportDraft -->|用户提交导入| Web
  Export -->|可选：下载 TXT| CodeFile
  CodeFile -->|使用现有导入入口| Workbench
  Workbench -->|同源请求| Web
  Chat --> Native
  Native --> Models
  Native --> Tools
  Native <--> Collaboration
  Native --> Workspace
  Tools --> Jobs
  Jobs -->|启动或观察领域操作| Client
  Tools --> Client
  Web --> Client
  Collaboration --> Client
  Client <-->|受管 stdio JSONL| Facade
  Facade --> Import
  Facade --> Decisions
  Facade --> Research
  Facade --> Market
  Facade --> Policy
  Policy --> Decisions
  Import --> Storage
  Decisions --> Storage
  Research --> Storage
  Market --> Storage
  Policy --> Storage
  Storage --> DB
  Storage --> Files
  Research -->|读取业务所需规范序列| Market
  Market --> Sources
  Sources --> Provider
  Sources -->|按版本复用下载| MarketCache
  Market -.进度与完成通知.-> Client
  Web -.读取最新投影.-> Workbench
  Tools -.业务结果与固定引用.-> Chat
  Workspace -->|读取材料并显式采用| Web
  classDef browser fill:#eaf3ff,stroke:#7397bf,color:#16314e
  classDef host fill:#e6f5f0,stroke:#609e8c,color:#173e34
  classDef core fill:#fff2df,stroke:#c49b5b,color:#513b1a
  classDef disk fill:#f0eafa,stroke:#9a82ba,color:#3d2a57
  class Workbench,Chat,BrowserAdapter,Export,ImportDraft browser
  class Native,Web,Tools,Collaboration,Client,Jobs,Workspace host
  class Facade,Import,Decisions,Research,Market,Sources,Policy,Storage core
  class DB,Files,MarketCache disk
```

基础运行是一个已有 DSH Node 进程加一个 Python worker；采集时可能临时增加子进程。Python worker 不监听端口。工作台没有独立 Web 服务或生产开发服务器。

## 2. 技术栈重选

### 候选 A：裁剪 Python Core，最小 Interface

业务规则和事务继续集中在 Python，TypeScript 只做宿主和浏览器接入。代价是 Python 准备及一条进程通信链；收益是已有导入、去重、行情覆盖和恢复语义可以直接复用。这是首版推荐方案。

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

| 位置 | 选择 | 原因与限制 |
| --- | --- | --- |
| 宿主 | 官方 DSH Web＋官方 Electron Desktop，版本见[宿主锁](../host-lock.json) | 使用官方发行版；两端分别验证，不以社区桌面壳代替验收，不自带宿主安装/升级管理器 |
| Host | TypeScript、宿主提供的 Node 兼容运行时、Cordis 公共扩展 | Web 以 Node 24 为基线；Desktop 使用其自带运行时，不额外打包 Electron 或独立 Node |
| 工作台 | TypeScript＋宿主提供的 React | 本机 DSH renderer 声明 React `^18.2.0`，不能原封搬入 Lite 的 React 19；React/ReactDOM 使用宿主共享实例 |
| 界面状态 | React 本地状态＋复用 TanStack Query 5 的业务查询 | 服务端投影为事实；查询缓存只负责展示，写后刷新；不再加全局状态框架 |
| 样式 | 插件范围内的 CSS，采用 Lite 的语义色和工作区布局 | 跟随宿主明暗主题，仅在工作台内应用 Lite 的布局与样式 |
| 图表 | 按页面加载 Lightweight Charts；确需统计图时保留 ECharts | 复用现有配置和数据口径；首次打开导入页不加载整套图表 |
| 构建 | 单个 npm 包；TypeScript 检查＋esbuild Host/Client 构建 | 不建立 monorepo；浏览器输出遵循锁定宿主的模块加载协议，外置宿主 React/DSH 包 |
| Python | 3.14 系列，首个候选 3.14.6 | Lite 的 pyproject 和本机环境已使用该系列；不为追求旧版普及度另引入一轮兼容移植 |
| 存储 | Python sqlite3＋固定文件；一个插件独立数据库 | 保存业务事实、所需行情/因子和覆盖；不部署数据库服务或另建数据湖 |
| 基础 Python 依赖 | 标准库（XLSX 用 `zipfile` + `xml` 读取，不引入 openpyxl）；行情切片实际用到的来源依赖随工单 03 单独锁定 | 离线业务不要求联网安装依赖；不自行运行 FastAPI 后端 |
| 证券数据依赖 | 插件 `market` extra 安装提取后确实使用的来源依赖 | 沿用现有日包/因子、换手率、日历/状态来源；AKShare 等按实际调用锁定，不照搬旧完整依赖表 |
| 测试 | pytest、Node 内置测试、Playwright＋实际官方 Desktop | 领域、少量接线、两端打包后纵向流程；真实 WebView 行为不能只由 Chromium iframe 测试代替 |

版本号是设计起点，不是兼容验收结果。实施时为 Python 与 Node 分别提交依赖锁；不直接照搬旧 requirements 的全部依赖。来源所需的 AKShare/pandas 等随 market 能力准备，基础离线业务仍可独立使用；不默认安装 CNEquity 或其数据湖依赖。DSH/Cordis/React 按已验证的 peer 范围声明，开发依赖精确锁定；不跟随主分支同时兼容多条预发行线。

旧 FastAPI 应用、独立 HTTP 后端、python-multipart、harness Python SDK/runtime-bin，以及旧反向代理执行链退出；不另建 MCP 数据进程。生产工作台直接注册 DSH 原生界面，Vite 独立 SPA 入口、承载旧整套应用的 iframe、双窗口壳和独立模式切换退出。问财等外部页面的浏览器承载单独处理。

### 数据获取与轻量存储

SQLite 是嵌入 worker 的存储 Implementation，不是另一个常驻服务；用户不需要安装、配置或管理数据库。插件首次使用时自动创建独立文件，随真实 schema 变化升级，业务仍通过同一 Core Interface 访问。一个文件同时容纳业务表和所需市场数据，不再增加数据库种类、连接池或通用 Repository 框架。

- **采集沿用当前生产链。** 日线使用通达信原始日包＋新浪因子；真实历史日换手率采用腾讯及现有东财备源；日历与停复牌按已使用来源提取。默认原始行情链不因失败就自动切换到整套旧逐股行情链，不把未使用的历史装配一起迁入。
- **Market 拥有统一业务口径。** 原始数据、因子覆盖、前复权锚点、单位、目标交易日和有限补取集中处理。以后增加数据时，先满足实际业务查询，再补内部来源；不要求工作台或 Agent 学习每个供应商。
- **持久化范围按业务需要确定。** 已导入、候选、观察和显式研究涉及的证券保存所需历史，不默认把日包里的全市场历史全部灌库，也不为减小体积截断统计必需区间。下载全市场日包和全市场落库是两件事；前者的网络、解压和磁盘成本必须单独测量。
- **事实、可再获取数据与证据分清用途。** 归类、笔记、导入来源等业务事实可靠保存；可重新获取的下载包、临时文件和普通市场缓存可按需要清理。研究已采用的数据固定成快照，不能被缓存清理改变。

更新由插件现有生命周期和计划触发，网络请求、解析和计算放在数据库写事务之外，完成后短事务发布；不为每个 Session 重复更新同一数据。按版本复用日包，不保留每轮完整下载副本。持续新增数据仍有来源兼容成本，SQLite 不解决上游稳定性问题，但也不要求因此引入整套数据平台。

数据库保留必要索引、真实 schema 迁移与简单备份/恢复能力即可；在线备份使用 SQLite backup API 取得一致副本，固定成果与证据文件一并保存。首版不建设数据库运维后台、自动调优或多库同步。实际安装体积、数据增长和更新峰值在提取后测量，不预先声称已达到轻量指标。

### 可替换数据来源的最小 Interface

工作台、Agent 和统计通过 Market 的业务 Interface 使用数据；供应商变化集中在 Market 内部的来源 Seam。这里需要统一 Interface，但只覆盖当前实际数据能力。生产来源与固定样本形成可验证的两个 Adapter；Tushare Pro、东财、通达信其他接口或 Wind 等在实际接入时新增 Adapter，不提前生成空实现或搭建数据源插件市场。

按数据能力选择来源，不设置必须包办所有数据的全局供应商。当前日线来源可以是通达信日包＋新浪因子的组合，换手率仍使用腾讯/东财；以后可以只将日线换成 Tushare，其他来源保持各自配置。装配处用简单显式映射选择已实现的 Adapter，不加入动态发现、通用路由引擎或自动竞价选源。

| 内部能力 Interface | 统一输出与职责 |
| --- | --- |
| 日线序列 | 指定证券与日期范围的未复权 OHLCV、兼容的复权因子及来源说明；Market 生成业务采用的复权序列 |
| 历史日换手率 | 实际交易日、真实历史百分比与采用口径；缺失不以当前股本估算填充 |
| 交易日历/停复牌 | 按各自实际调用形成小 Interface，返回已覆盖日期和有证据的状态；不由无行情反推停牌 |

财报、公告或资金流真正进入需求后，再增加对应的数据类型和 Interface；不预先把所有未来数据塞进一个 `fetch(kind, params)` 大字典。一个 Adapter 可以提供多项能力，也可以只提供一项；本次配置不支持某项能力时应明确返回不支持。

统一契约至少约定：证券身份含交易所且保留代码前导零；日期范围含起止日；当前 A 股价格/金额为元、成交量为手、换手率为百分比数值。Adapter 负责供应商字段、日期、单位和分页的转换，以及其凭据、请求限制和 SDK 使用；一次批次准备及日包缓存由 Implementation 复用，不因统一查询形状重复下载。返回结果带实际覆盖、来源、采集时点和口径/版本引用，不能把空结果一律当作查询成功。无权限、暂时失败与不支持需要可区分，缺值保留未知。

复权因子的数值公式、方向和归一化也属于契约，不能只把不同来源的字段改成同名。Adapter 将已验证兼容的原始行情与因子交给 Market；不满足该口径的来源不宣称支持该能力。供应商只返回数据，不直接写业务库；Market 统一校验覆盖并发布到现有 SQLite 表，不按供应商复制一套候选、观察或行情业务结构。

更换已实现来源可以集中改配置；接入全新来源仍需编写 Adapter 并核对实际权限、覆盖和口径。切换时对受影响的行情缓存做重叠区间核对，必要时重取所需历史，不直接拼接不同复权口径的序列；已固定研究快照保持原引用。使用同一批样本验证各 Adapter 的单位、复权、缺失和来源，再做少量真实联网核对；沿用已明确的备源策略，不扩建自动混合任意供应商的数据系统。

## 3. 能力归属与 Module

| 能力 | 唯一拥有者 | 路径三处理 |
| --- | --- | --- |
| Session、历史、模型/密钥、Agent loop、输入队列、通用工具与审批 | DSH | 复用原生能力，不另建聊天或任务系统 |
| 会话名称、归档、普通停止、子代理执行、Jobs 展示 | DSH | 插件只接自己的会话；按原生状态显示实际结果 |
| 证券身份、来源与导入确认、每日入选、归类、观察、笔记 | Python Core | 提取业务 Module，人工与 Agent 共用规则 |
| 浏览路径、筛选、观察工作位置 | Python Core | 显式人工导航命令持久化；Agent 读写不隐式推进页面 |
| 市场数据采集、来源适配、增量与发布 | Market Module 的内部来源 Adapter | 提取当前实际使用的采集链，按版本复用日包、按业务范围落库 |
| 业务数据口径、所需覆盖、目标日、停复牌采用、更新轮次 | Market Module | 消费已发布数据与质量说明；Jobs 不替代业务判断 |
| 数据快照、来源引用、结构化成果版本、精确选区及索引 | Research Module | 保留稳定引用与版本比较；普通草稿放 DSH 工作区 |
| 共享领域知识、方法版本与采用事实 | Research Module 的内部知识 Implementation | 保留来源、案例、适用范围、修订/停用；经宿主 Skills 接入 |
| DailyScreen 会话关联、输入采用的对象/授权快照、手动挂起、写入冲突 | Collaboration Module＋原生 Adapter | 只保存 DSH 没有的领域事实；不复制会话正文和完整执行状态机 |
| 领域分析方法 | 插件 Skills | 使用领域工具与原生通用工具；不在提示词里实现事务规则 |
| 工作台外层布局、聊天输入区、宿主设置 | DSH | 插件贡献自己的入口、面板和必要结果卡片 |
| 全市场条件选股 | 问财 | 用户在原网页完成选股，插件只接收股票代码列表 |
| 当前筛选结果的代码交接 | 选股结果交接 Module＋浏览器 Adapter | 默认传入导入页，也可下载 TXT；两种去向复用同一代码集合 |

### Module 的 Interface 与深度

| Module | 调用者学习的 Interface | Implementation 隐藏的复杂性 |
| --- | --- | --- |
| Import | 提交来源、处理歧义/确认、读取批次与回执 | CSV/XLSX/文本/链接解析，证券识别，日期固定，逐来源恢复，同日合并 |
| Decision | 读取候选、执行版本化决定、人工导航 | 候选状态、观察关系、组版本、笔记版本、浏览路径与事务回执 |
| Market | 请求更新、查询覆盖/进度、读取规范序列 | 日包/因子与来源适配、单位/复权口径、所需覆盖、真实换手率及更新协调 |
| Research | 查询统计、固定输入、采用/读取/选择成果、采用/修订领域知识 | 输入口径、覆盖、结构化成果与精确引用、知识/方法版本、文件发布与索引恢复 |
| Collaboration | 关联 Session、固定输入上下文、控制/裁决领域动作 | 原生 ID 关联、范围继承、挂起标记、真实冲突与实际执行结果 |

这些是一个 Python 包中的逻辑 Module，不是五个后端。Core 的装配函数只构造实际需要的对象。SQLite、时钟和供应商在内部接入；不为每张表创建 Repository port，不做依赖注入容器或可替换数据库平台。

### 外部 Interface 草图

以下类型说明契约形状，尚不是已发布的 SDK。具体查询按业务 Module 分文件定义，响应保留查询与返回值的类型对应。

```ts
type QueryMap = {
  'candidate.read': { input: { candidateId: string }; output: CandidateView }
  'observation.sheet': { input: ObservationFilter; output: ObservationSheet }
  'import.read': { input: { requestId: string }; output: ImportView }
  'market.status': { input: MarketScope; output: CoverageView }
  'research.snapshot': { input: { snapshotId: string }; output: SnapshotView }
}

type Command =
  | { kind: 'import.submit'; sources: ImportSourceRef[] }
  | { kind: 'import.resolve'; batchId: string; choice: ImportChoice }
  | { kind: 'decision.apply'; items: VersionedDecision[] }
  | { kind: 'note.write'; change: VersionedNoteChange }
  | { kind: 'navigation.move'; move: HumanNavigation }
  | { kind: 'market.refresh'; scope: MarketScope }
  | { kind: 'research.capture'; selection: SnapshotSelection }
  | { kind: 'artifact.adopt'; draftRef: string; evidenceRefs: string[] }

type Actor =
  | { kind: 'human' }
  | { kind: 'agent'; sessionId: string; callId: string; inputContextId: string }

interface DailyScreenCore {
  read<K extends keyof QueryMap>(kind: K, input: QueryMap[K]['input']):
    Promise<QueryMap[K]['output']>
  execute(request: { requestId: string; actor: Actor; command: Command }):
    Promise<DomainReceipt>
  receipt(requestId: string): Promise<DomainReceipt | null>
}
```

`Actor` 由可信的 Host Adapter 填入，不由模型参数或浏览器 JSON 自报。Agent 不获得 `navigation.move`。上传先转换为插件管理的来源引用，Core 不把浏览器给出的任意主机路径当成来源权限。此处是必要接线约束，不另建通用权限平台。

### 所有调用者共用的规则

1. 先读对象及版本，再提交修改；版本冲突返回 `state_conflict`，不静默覆盖人工操作。
2. 同 `requestId`、同内容返回已保存结果；同身份不同内容返回 `request_conflict`。请求指纹由 Core 按规范内容计算。
3. 短业务写入与回执同一事务提交。批量决定的预期业务失败逐项返回；非预期异常回滚整批。
4. 导入保留逐来源提交/恢复；`accepted`、请求已完成、等待确认、来源已发布及真实零结果分别表达。跨午夜重试沿用首次受理的北京时间导入日。
5. 来源获取和耗时计算在 SQLite 写事务之外。更新请求返回已登记的业务操作 ID；采集结束与数据完整是两回事。
6. 传输断开只代表结果未知。读取回执后，用原身份补缺或重试，不能换身份盲目重复写入。
7. 纯读取不改浏览位置。Agent 归类改变业务事实，但人工何时导航由独立动作决定。
8. 冲突、待确认、未准备、缺数据是可解释的业务结果；传输/worker 故障才作为基础设施异常。回执要给出实际结果和下一步。

例如，用户和 Agent 都先读取候选，再提交带 `expected` 和组元数据版本的 `observe` 决定。股票进入观察组、候选处理历史和回执由同一个 Implementation 写入。工作台刷新最新工作表，Agent 得到相同业务结果，无需各自拼装状态。

## 4. DSH 接入与协作语义

### Web 与官方 Electron Desktop

两端使用同一个插件产品和同一套业务 Module；桌面端是明确适配目标。Host 插件运行在 Harness 运行时，不能因为外层是 Electron，就假定它能直接调用 Electron Main 的窗口、WebContents 或任意 IPC。桌面专属能力通过官方提供的桥接接入，公共界面继续复用。

[官方侧栏浏览器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/client/ui-sidebar-browser/README.md)分别使用 Web iframe 与 Desktop `<webview>`。可用 `ctx.sidebarRight.openTab('browser', { params: { url } })` 打开网页；Web Profile 需确认已启用该入口。优先复用这一入口，不开发通用地址栏、标签管理或浏览器内核。问财交接没有依赖该入口：Web 用插件打开的问财原网页（避免 Web Profile 是否启用浏览器入口成为前置条件），Desktop 用自有租约 guest。

桌面端的原生 guest 需经 `DesktopBrowserBridge.acquire(workspace)` 取得租约和分区，并由 `release` 收尾。只有在自有选股视图确有需要时，才参考官方受管 guest 接线封装窄 Adapter；不抓取其他页签的私有 DOM 或持有其内部对象。Host 路由与资源使用宿主认可的相对入口，验证 Desktop 自定义协议下的认证和来源转发，不硬编码 Web 的 localhost origin。

### 问财选股与股票代码交接

用户在问财正常登录、输入条件后，可选择“传入导入页”或“下载 TXT”。主操作为“传入导入页”：取得当前完整股票代码后打开导入页并预填代码来源草稿，不要求下载再上传；用户按现有流程提交，Import Module 负责识别、去重和发布。另一个操作将相同代码集合下载为每行一个代码的 TXT。

内部先取得 `codes: string[]`，保留代码前导零，再根据所选去向交接。直接传入可复用现有文本来源解析，不必新增临时 TXT 或第二套导入逻辑；取得代码和预填草稿不立即创建候选。两种去向使用同一份已取得的结果，不为了改变去向重新执行问财查询。只提取代码，名称、行情和财务字段不进入交接数据，不另建通用网页采集平台。

交接 Module 的小 Interface 是“读取当前完整代码集合，再交给导入页或文件输出”，浏览器差异留在内部 Adapter：

| 运行端 | 页面承载 | 结果读取 |
| --- | --- | --- |
| Web | 问财原网页（由插件打开独立窗口） | 用户安装的轻量扩展/页面助手在问财页读取，经 `postMessage` 交回插件；普通父页面 JS 不能直接读跨域 iframe |
| 官方 Desktop | 插件自有、已获租约的受管 Electron WebView | 通过 `webview.executeJavaScript` 注入同一份提取器读取当前查询代码；只返回代码集合，不向问财开放 Node 或业务库 |

两端共用 `resources/page-assistant/extract.js`。提取器根据表头确认代码列，分页时核对结果页地址，完成后核对总数和页数。Web 的助手包可通用安装，工作台打开问财标签页时发起连接。扩展弹窗展示并确认打开方来源，本地记住已确认的工作台。助手只向该来源发送实际页面状态和结果。切走时取消本次读取并解除连接。Desktop 注入同一提取器，按本次读取身份轮询。

Desktop 自有 guest 按官方租约契约实现：`acquire('dailyscreen-wencai')` 得到租约与分区，创建 `name=lease`、`partition=partition`、`src=about:blank#lease` 的 `<webview>`，等 `dom-ready` 后才导航；读取前后按事件重新注入提取器，页签切走或插件停用即释放租约与监听。登录存储在应用进程存活期间按分区保留，重启后需要重新登录；guest 不弹窗、不下载。

插件主界面通过公共 `fileActions.save` 输出 TXT，以 `read → Blob` 提供同一代码集合。Web 发起下载，Desktop 使用原生保存对话框，保存服务暂不可用时提示重试。导入页已有内容或未保存编辑时，交接等待用户选择。否则在同一事务内预填空草稿并写入回执。两端验收证据见工单 04。

真正需要验证的是：问财正常登录和查询能否完成、当前代码是否已全部返回、分页如何汇总，以及宿主是否允许自有 guest 的只读执行。两端分别验收代码直接预填导入页并沿用正常导入流程，以及可选 TXT 输出；验证单纯交接不发布候选。可以内部使用总数核对完整性，但不保存其他指标。只有可见几十行时不宣称取得全部结果；重新查询也不等于取得用户刚才看到的那一批。读取结果只有在“声明总数 == 去重代码数 == 实际读取页数覆盖”时才算完整；不完整时界面说明原因并拒绝交接。

### 工作台与领域工具

工作台采用宿主公开的 Slot/面板接入，保留选股、导入、归类、观察组、个股详情、数据中心与成果入口。DSH 原生会话区始终负责聊天；插件不接管整个 shell、默认首页或其他插件布局。CSS 和路由位于插件自己的命名空间 `/dailyscreen/`。

Web 与 Electron 复用同一套业务工作台。以首轮规格指定的 Lite 前端为参照，优先提取业务组件及其交互逻辑，保留导航、列表与详情的关系、操作顺序、键鼠行为和状态反馈。组件使用宿主共享 React，样式适配 DSH 主题与面板宽度，旧业务请求换接插件同源接口。窄面板可先显示列表、再打开详情，返回时恢复原位置。

导入、候选归类、观察组各有直达入口。工作台内搜索、候选和观察按同一身份定位证券，候选卡与观察详情共用来源、处理历史、笔记和行情，入口决定可用动作。列表返回摘要，选中证券后读取详情。候选浏览路径与观察组位置独立保存，跨工作区操作显式指定目标，普通查询保持位置。

工作台的批量归类复用逐股决定的 Core 规则和回执。需要自动前进的人工决定保存后，Client 发起独立导航动作。切换失败可单独重试，Agent 写入和后台更新仅刷新业务事实。数据中心和个股详情共用 Market 的更新与覆盖结果。新证券发布后也通过同一更新通道后台补取。

浏览器通过同源路由访问 Core。Host 路由只处理展示所需的上传、查询和命令，不暴露通用 Python 对象代理。浏览器写入遵循宿主的认证、Origin 与请求校验规则，上传和文件读取有合理限额与目录约束；首版不另建账号、RBAC、密钥保险库或远程网络防护体系。

Agent 工具按业务意图提供少量入口：`dailyscreen_import`、`dailyscreen_read`、`dailyscreen_decide`、`dailyscreen_note`、`dailyscreen_market`、`dailyscreen_research`、`dailyscreen_artifact`、`dailyscreen_knowledge`。工具可以按只读/写入能力拆分配置；通用文件、历史和任意执行使用宿主，领域知识保留窄采用/修订 Interface，不复制旧 `project_*` 整套目录。通过 `agent.ctx` 或公开条件注册限定到已关联会话，不能在应用根注册后假定普通 Session 看不到它们。实际 JSON 参数有明确 Schema，返回结构化结果，Skills 负责教 Agent 如何组合使用。

用户明确委派后，Agent 可在固定的指定范围内直接写入业务数据，正常范围内的每次写入不重复确认；歧义或冲突交给用户处理，宿主原有审批继续生效。会话关联或草稿交付本身不扩大写入范围。

普通脚本和开放式计算使用宿主现有执行能力；Research 固定输入快照与最终报告。首轮不建立完整计算代码、运行参数、环境及执行输出的归档链，也不承诺恢复当时计算或重跑得到相同结果；输入采用的业务查询参数和统计口径继续保存，固定输入及引用不等于已验证报告计算。领域 worker 不执行 Agent 提供的任意代码。这项相对于 Lite 的主动裁剪见 [ADR 0001](adr/0001-input-and-report-evidence.md)。

成果继续采用同一套结构化正文、论断、图表与数据引用，保留版本比较，以及选中某版图表、论断或数据行精确续谈。采用时校验结构、引用归属与版本；已采用的图表数据及选区身份随成果固定，后续脚本和工作区变化不能改变旧版内容。此处不恢复旧分析方案编辑器，也不把引用有效当作计算正确的证明。

共享领域知识与方法保留创建、修订、停用、适用条件、来源/案例和 AI 判断身份；采用内容绑定实际版本，后续修订不改旧成果的依据。Core 管理这些领域版本与采用事实，方法通过宿主公开 Skills Interface 提供；不平行维护宿主通用插件管理或全量文件检索平台。首轮具体读写契约和宿主方法可见性随接线验证。

### 显式会话关联

“交给会话”先取得或创建一个明确的原生 Session ID，保存关联及固定对象引用，再向该会话草稿/输入区交付；正常发送动作继续归原生输入机制。不能用“下一个创建的 Session”这一宿主全局临时标记抢占归属。并行开两个会话时，各自关联必须准确。

只有显式关联的 Session 才获得 DailyScreen 身份、对象上下文和领域策略。普通 Session 不自动变成项目任务，插件也不安装宿主级模型并发限制。正式委派子代理从已关联父会话取得限定范围，并记录实际执行者；不能凭一个任意 Session ID 自行扩大范围。

### 现有重要语义怎样保留

| 现有语义 | 路径三的最小实现 |
| --- | --- |
| 输入受理时固定配置/对象范围 | 在原生输入受理的 seam 上保存 `nativeMessageId → inputContextId`，其中只有领域范围、授权快照、已采用引用和必要关联；不复制输入正文/完整历史 |
| 手动暂停/停止后持久挂起 | 原生取消/暂停负责执行；领域侧保留 `held`，阻止后续项目输入领取和领域写入，显式继续才解除；刷新与重启不解除 |
| 权限和范围冻结 | 项目写入采用该输入的固定上下文；后续设置变化不扩大已受理输入的权限。宿主原生审批仍独立生效 |
| 正式委派范围与额度 | 子代理权限取父输入范围的子集；需要保留的领域工具额度/截止按父输入关联结算，不再实现宿主全局模型调度器 |
| 人机冲突裁决 | 只对已领取且尚未完成的同对象写入建立冲突；人工请求保存精确内容。保留“Agent 优先继续 / 人工优先暂停”，在实际回执结算后重校验，不回滚已提交事实 |
| 队列、历史、问题及任务归档 | 原生记录为权威；只存业务采用/控制结果，展示从原生投影读取。跳过问题不等于授权 |

Collaboration 是本项目最容易重新变重的部分。它只保留以上确有业务含义的事实，数据模型直接引用原生 ID，逐项从旧 Implementation 中提取。不能以“宿主负责”静默删掉已有语义，也不把 `AgentService`、全部 task/turn/control 表照搬过来。

**兼容性门槛：** 本地路径二已使用 `agent/inbox/inserted`、`agent/pre-step`、Session 内工具注册和原生控制；这证明存在可参考的接线，并不证明它们在独立插件作用域下已满足全部契约。实施第一步必须用锁定的 DSH 包验证受理冻结、手动挂起、恢复和子会话关联。若公开 Interface 无法保留某项语义，应报告具体差异并单独决定产品变更；不通过修改宿主或自造第二套 Agent loop 来掩盖差异。

固定版本的 `agent/inbox/inserted` 是原生入队后的非等待通知，不能把异步 Python 持久化监听当作入队闸门。Adapter 需捕获该输入对应的固定领域依据，再在可等待的执行前 seam 核对其持久化就绪；不能在恢复时用当前设置替换旧授权。准确捕获、失败及崩溃恢复的接法需探针验证，仍保留原生唯一输入队列。

官方 Session Controller 的停止使用 `keepInbox:true`，直接调用 Agent 的默认 cancel 则不同；两者都没有提供领域持久 `held`。`pre-step` reject 会结束已领取输入，不能当作暂停后可原样继续。公开 `runMaintenance` 能在真正 idle 时暂时阻止后续 inbox 被领取，可作为配合持久 `held` 和创建恢复的候选；暂停到 idle、释放及卸载竞态必须实测，不把该候选记为已实现的暂停能力。

### 人工与 Agent 共用业务的时序

```mermaid
sequenceDiagram
  actor U as 用户
  participant W as 原生工作台
  participant H as TS Host Adapter
  participant D as DSH 原生 Session
  participant C as Python Core
  participant S as SQLite与固定文件
  U->>W: 导入来源
  W->>H: 提交稳定 requestId
  H->>C: execute(import.submit)
  C->>S: 逐来源发布事实与回执
  C-->>W: 经 Host 返回真实批次状态
  U->>W: 把候选交给指定会话
  W->>H: 固定对象和已应用参数
  H->>C: 保存 Session 关联和引用
  H->>D: 向明确的 Session 交付草稿
  U->>D: 发送要求
  D-->>H: 原生入队后通知
  H->>C: 保存已捕获的固定领域上下文
  D->>H: 执行前检查
  H->>C: 核对该输入的持久依据
  C-->>H: 依据已就绪
  H-->>D: 放行领域执行
  D->>H: 调用领域读取工具
  H->>C: read(candidate)
  C-->>D: 经 Host 返回对象、版本与证据
  D->>H: 调用版本化业务决定
  H->>C: execute(requestId, actor, decision)
  C->>S: 同事务提交决定与回执
  C-->>D: 经 Host 返回实际结果
  W->>H: 刷新当前工作表
  H->>C: read(workspace)
  C-->>W: 经 Host 返回相同业务事实
  Note over C,S: 若响应丢失，先查 receipt(requestId)，沿用原身份恢复
```

## 5. 进程、协议与长操作

### 一个持久 worker

每个数据目录只允许一个活动 Core worker。现有导入请求锁/批次锁是进程内锁，一次调用起一个 Core 会破坏并发假设。首次创建后保持到插件停用；首版不加入空闲淘汰、worker 池或进程常驻系统服务。

- 自动更新启用时，插件启用即准备并启动 worker；不开工作台也能按时更新。
- 自动更新禁用时，可以首次业务使用才启动；没有可用 Python 时仍能显示插件准备页面，不阻塞普通 DSH 会话。
- 优先用锁定 DSH 的 subprocess provider 管理本地子进程；原始 pipe 承载协议。若宿主使用远程 provider，首版明确报告不支持，不能将本地数据库悄悄放到远端。
- worker 监听 stdin EOF 并收尾。Host 停用时发关闭请求、停止接单、取消未完成采集、等待短事务结算，随后受管终止进程树。
- 异常退出后，只有确认旧 worker 已退出才允许重新启动。启动失败给出一次清楚的准备/重试入口，不无限重启。

### 内部 JSONL 协议

这条协议是 CoreClient 的 Implementation，不是用户需要部署的服务或公开 RPC 平台。首版采用一个固定协议版本，只服务同一安装包中的 Host/Python 组合。

```json
{"id":"rpc-17","method":"execute","params":{"requestId":"decision-42","actor":{"kind":"human"},"command":{"kind":"decision.apply","items":[]}}}
{"id":"rpc-17","result":{"requestId":"decision-42","status":"completed","results":[]}}
```

上面只展示信封，不是有效业务请求；真正的决定批次非空。启动握手返回协议版本及可用能力；stdout 只输出协议帧，日志写 stderr。帧 `id` 关联一次传输，`requestId` 关联持久业务身份，二者不可混用。大文件经暂存引用传递，避免把 Excel、行情和全部历史塞进一帧；请求大小、查询分页和输出有明确上限。

stdin 读取不能被行情获取阻塞。使用有限的短请求执行线程与一个互斥数据更新通道，复用已有 SQLite 独立连接/短事务。取消和关闭请求仍可接收。无法及时返回的来源调用按实际需要使用可终止的短命子进程；下载与解压不放进数据库写事务。

单条前台请求取消与共享 worker 生命周期分开。不得因为一个 Session 取消就杀掉所有业务。短事务开始提交后以实际结果为准；取消或断链后通过回执核对。耗时更新采用业务操作记录；只有独占操作可以由其调用者取消，共享补取的等待者取消只结束自己的等待。

### 自动更新与 DSH Jobs

沿用 Market 内部的北京时间 16:30–22:30 每小时有限补取和白天启动补更规则。自动轮次与目标日期持久化；错过多个时点只合并补一次，手动更新不占自动轮次。Host 存活而浏览器关闭时继续；Host 关闭时停止，下次启动补最新缺失。失败保留最后可用数据及真实日期，北交所尽力获取不阻塞其他市场。

DSH Jobs 是 Agent 长操作的展示/取消 Adapter；Python 的更新记录是数据进度和覆盖的权威。一个 Job 关联一个业务操作 ID，不另建作业队列。自动补更、工作台按钮不强行冒充某个 Agent 的 Job。锁定宿主缺少 Jobs 或控制器时，工具返回业务操作 ID 并允许查询进度，工作台继续用已有更新投影。

```mermaid
stateDiagram-v2
  [*] --> Disabled
  Disabled --> Preparing: 启用插件
  Preparing --> Waiting: 自动更新关闭且尚未使用
  Preparing --> Starting: 自动更新开启
  Preparing --> NeedsSetup: Python或基础依赖缺失
  Waiting --> Starting: 首次业务调用
  NeedsSetup --> Preparing: 完成准备后重试
  Starting --> Ready: 协议与领域schema就绪
  Starting --> Failed: 启动失败
  Ready --> Ready: 读写与后台更新
  Ready --> Failed: worker意外退出
  Failed --> Starting: 明确重试且旧进程已结束
  Ready --> Stopping: 停用插件或Host退出
  Waiting --> Disabled: 停用插件
  NeedsSetup --> Disabled: 停用插件
  Failed --> Disabled: 停用插件
  Stopping --> Disabled: 收尾并退出进程树
```

## 6. 数据与成果

一个插件数据目录包含一个领域数据库，按 DSH Home/Profile 分开。默认目录由 Host 的路径能力或明确配置解析，不从进程当前目录猜测。验收可在现有 DSH Home/Profile 中用 `dataDir` 指向独立测试数据。插件运行时不引用 Lite 的源码、venv、node_modules、数据库或用户 Profile。

| 保存位置 | 保存内容 | 权威 |
| --- | --- | --- |
| DSH Session/Workspace | 会话正文、原生队列、执行与普通草稿 | DSH |
| `domain.sqlite` | 业务证券身份、来源/每日入选、候选与处理、观察关系、笔记、工作位置、所需原始行情/因子/换手率、覆盖结论、回执及领域知识/方法版本正文与采用事实 | Python Core |
| `market-cache/` | 按版本复用的通达信日包、来源缓存与下载暂存；不作为唯一研究证据 | Market Module，可清理的再获取数据 |
| 同一数据库的最小协作表 | Session/输入关联、固定范围与授权、挂起标记、进行中写入和裁决结果 | Collaboration Module |
| `imports/` | 原始导入资料和解析必要引用 | Import Module |
| `snapshots/` | 固定数据集、采集口径、实际覆盖、采用的材料 | Research Module |
| `artifacts/` | 结构化成果固定版本与图表数据；数据库保存内容摘要、对象、选区和证据引用 | Research Module |
| `tmp/`、日志 | 上传中间文件与可定位的诊断 | 可清理，不作事实来源 |

工单 06 按上述约定落地：固定输入写 `snapshots/<snapshotId>/data.json`，成果版本写 `artifacts/<artifactId>/v<N>.json`；`research_snapshots`、`research_artifacts`、`research_artifact_versions` 只保存索引、摘要、对象身份与证据引用；`research_publishes` 保存发布意图，重启时按文件摘要补登记并记回原身份回执，未发布文件清理，索引存在但文件丢失的版本标记不可读。完整数据、预览与成果正文都不经过数据库大字段。

新库提取必要 schema，剥离完整 `agent_tasks`、`agent_turns`、原生历史投影及旧执行链迁移。保留的协作事实用原生 ID 关联，不为 Session 再分配一套项目任务身份。旧 Lite 的生产数据不自动迁入；以后确需迁移时，使用离线副本和显式导入，分别验证，不能让插件启动迁移原库。

数据库使用 WAL、外键、短事务与单调 schema 版本。只对真实 schema 升级实现迁移；不预建版本兼容框架或双写机制。回执与数据变更同事务。文件采用先在临时目录生成完整文件，再原子发布到固定版本位置，最后登记索引和回执；启动时识别尚未登记的文件并可恢复/清理。文件和 SQLite 不能假装是一个原子事务。

快照固定输入及实际采集时点；“入选后采到的分类”不能冒充入选当时已知事实。发布成果引用固定快照和版本；不能只索引会被 Agent 后续改写的草稿。普通文件改动不自动变成已发布成果。

首轮证据承诺止于固定输入、采用的来源/方法版本和最终结构化报告；报告引用可校验并可精确续谈，不保证完整计算复现。普通探索脚本与中间执行资料由宿主保管，不要求进入插件永久存储。

```mermaid
erDiagram
  SECURITY ||--o| CANDIDATE : identifies
  CANDIDATE ||--o{ DAILY_SELECTION : selected_on
  IMPORT_BATCH ||--o{ SELECTION_SOURCE : provides
  DAILY_SELECTION ||--o{ SELECTION_SOURCE : supported_by
  CANDIDATE ||--o{ DECISION_HISTORY : records
  SECURITY ||--o{ GROUP_MEMBER : joins
  OBSERVATION_GROUP ||--o{ GROUP_MEMBER : contains
  SECURITY ||--o{ NOTE : has
  SECURITY ||--o{ MARKET_RECORD : has
  COMMAND_RECEIPT }o--o{ DECISION_HISTORY : explains
  NATIVE_SESSION_REF ||--o{ INPUT_CONTEXT : adopts
  INPUT_CONTEXT ||--o{ COMMAND_RECEIPT : originates
  KNOWLEDGE_VERSION }o--o{ INPUT_CONTEXT : adopted_by
  KNOWLEDGE_VERSION }o--o{ ARTIFACT_VERSION : cited_by
  SNAPSHOT ||--o{ ARTIFACT_VERSION : supports
  NATIVE_SESSION_REF ||--o{ ARTIFACT_VERSION : associates
```

这是概念关系图，不是提前冻结的建表规格。人工回执可以没有 Session；批量回执可涉及多个对象。底层关联应复用现有业务模型，不为图中的每个概念另造一张表。

## 7. 仓库与交付形态

下面是目标布局，不要求立刻创建全部空目录或包：

```text
dailyscreen-dsh-plugin/
  package.json                 # 一个插件包，Host/Client两个入口
  pnpm-lock.yaml
  cordis.patch.yml
  src/
    host/                      # 注册、同源路由、工具、会话关联、CoreClient
    client/                    # 原生工作台、业务视图、主题适配
    contracts/                 # TS调用类型、工具Schema、错误码
  python/
    pyproject.toml             # 基础依赖与market extra
    requirements*.lock         # 实施时选择一种锁定工具生成
    src/dailyscreen_plugin/
      core.py                  # 领域装配与Interface
      transport.py             # JSONL接线，不包含业务规则
      imports/ classification/ observation/ notes/ market/ research/ collaboration/
      storage/                 # SQLite与固定文件内部Implementation
    tests/
  skills/                      # 少量领域方法，不复制通用工程技能
  resources/                   # 证券交付快照等必要静态资源
  scripts/                     # 构建、Python准备、隔离宿主验证
  tests/                       # TS接线、协议和宿主纵向验证
  docs/
    architecture.md
    agents/
  .scratch/                    # 本地规格与工单
  .local/                      # 开发宿主、数据、venv、日志；不入包
  dist/                        # 生成的Host/Client；不手工维护
```

Host、Client、Python 源码、Skills 和资源进入一个可安装插件包；Python 环境与 `market` extra 在插件专属目录准备。安装阶段与 Python 准备阶段明确区分：先能加载插件、查看准备状态，再提供一条明确操作完成环境准备；不在每次启动静默联网安装。优先复用系统符合版本的 Python 并创建独立 venv，缺失时说明安装步骤；首版不搭建解释器下载/多平台二进制分发平台。

发布产物不包含 DSH、旧 Lite 应用、venv、node_modules、用户数据或系统配置。宿主依赖使用 peer，不把 React/Cordis 另打包一份。生产复用 DSH 的 Web 或官方 Desktop 入口，开发隔离宿主自行选择可用端口。若宿主提供可用 Python，只在满足版本与依赖要求后将其作为解释器候选，仍使用插件独立环境，不假定桌面随附 Python 与本项目兼容。

## 8. 源码复用与实施顺序

### 复用清单

| Lite 输入 | 处理 |
| --- | --- |
| `imports/`、`securities/`、`business/commands.py`、归类/观察/笔记规则 | 选取复用，保留业务断言和稳定请求身份 |
| `analysis/`、`classification_data/`、`quotes/` | 选取统计、口径、覆盖和期限规则，以及当前实际使用的日包/因子、换手率、日历/状态来源 |
| `repository/` | 提取仍被消费的 schema、SQL 与事务；重写领域初始化，不引入完整 Agent 表 |
| `agent/conflicts.py`、固定引用/结构化成果、领域知识相关逻辑 | 提取领域语义、版本与精确引用，构造依赖改成 db/clock/明确操作记录 |
| `agent/computations.py` 的完整计算归档链 | 首轮不迁入；固定输入与最终报告，执行继续使用宿主 |
| `app/container.py`、`AgentService`、`NativeBridge` | 作为行为研究输入，不复制应用装配 |
| `agent/native-bundle/` | 参考工具注册、控制与原生客户端接线；重做显式Session归属，去掉全宿主默认绑定与并发限制 |
| Lite 导入、归类、观察、个股详情、笔记、数据中心和成果视图 | 优先提取现有组件、可独立复用的交互逻辑及代表性验收步骤；接入插件同源接口与宿主主题 |
| `AppShell`、`NativeAgentFrame`、独立启动/升级器、旧SDK路径 | 不进入插件产品 |

Lite 本机 HEAD 为 `0251153802023fa067bf01bc3c151af2f7185571`，但设计时工作树存在未提交修改，特别是原生接入和设置相关文件。因此该 SHA **不是当前工作树全部内容的版本证明**。真正提取前，明确选定来源提交或保存选取文件的补丁/哈希清单；记录在一份简短复用来源文档中，不靠相邻目录链接在运行时共享源码。

### 纵向实施切片

1. **宿主与环境探针。** 分别在锁定的官方 Web 与 Desktop 环境装载最小 Host/Client；验证共享 React、资源/路由转发、受管 stdio、原生 Session 关联，以及受理/挂起所需公共扩展。同时做最小选股原型：Desktop 的租约 guest 能否读取测试页代码、直接预填导入页并可选下载 TXT，再验证问财登录、完整结果；Web 验证页面助手的等价交接。完成条件是装包后的实际行为有记录；能力差异在此暴露。
2. **离线业务闭环。** 提取新领域schema和Import/Decision，贯通 CSV/文本/XLSX → 歧义处理 → 候选归类 → 观察/笔记 → 重启读回。验证同身份重试和人工浏览路径。此阶段不依赖真实网络来源。
3. **原生协作闭环。** 对象交付到指定Session → 领域读取 → 版本化写入 → 相同回执在界面和工具读回；加入范围快照、实际冲突与手动挂起的必要语义，并验证普通Session不受影响。
4. **数据与研究闭环。** 提取当前实际采集链与所需 schema，先以固定日包/因子及状态样本核对单位、复权、覆盖和统计，再用小范围证券做联网验证；单独记录完整日包的下载/解压成本。接入更新和有限补取，贯通固定输入 → 原生分析 → 结构化成果采用/版本比较/精确续谈 → 重启读回，并验证跨会话知识/方法修订、停用与旧版引用。Agent长操作按宿主支持情况接Jobs；首轮不迁入完整计算归档链，后续新数据按真实业务需求扩展。
5. **装包、恢复与成本核对。** 用打包产物在实际 Web 和官方 Electron 分别走完首轮用户流程，包括两种选股结果交接。按[开发验证与宿主故障恢复](testing-and-recovery.md)选用窗口验收环境，在独立宿主运行根与测试数据中核对插件共存、停用/移除、故障后启动与匹配备份读回。记录基础/完整依赖、进程、首次准备、首次打开和闲置资源，以实际验证的平台和版本决定发布范围。

每个切片交付可用流程，不按“先建完所有层”推进。用户已确认首轮完整交付，以上切片全部完成并通过两端验收才算达成；不能将真实行情、Agent 协作或问财交接自行延期。切片 2 的离线可用不等于完整行情功能已交付；切片 3 的原生聊天可用也不等于旧控制语义已等价保留。

### 验证放在 Interface 上

- 纯规则直接经 Module Interface 测；真实 SQLite 临时库核对去重、版本、事务回滚、逐来源恢复、跨午夜、数据缺失、文件采用和重启。
- 时钟有系统与固定两种实际 Adapter；来源有生产与固定样本两种实际 Adapter。SQLite 使用真实临时库，不再造全套内存Repository。
- CoreClient/JSONL 只测协议关联、取消、EOF、异常退出、结果丢失后按原身份读回；不把全部领域测试在HTTP、工具、浏览器逐层重写。
- 打包后的 Web 与官方 Desktop 分别测核心纵向流程与两Session并发关联；数据更新期间界面读写和普通会话仍可响应；停用后无遗留worker。Desktop 另验 guest 收尾、登录生命周期、导入页代码预填与可选文件交付。
- 供应商样本测试与少量真实联网核对分别说明；没有凭据、未准备依赖、跳过网络测试不能写成真实来源验证通过。

### 开发验证与宿主恢复

日常开发与验收复用现有 DSH 实例，宿主接入在 Web 与官方 Electron 上使用独立插件测试数据。静态/打包、领域/协议、宿主接入和实际业务验证各自覆盖受影响的行为。宿主隔离的使用条件、系统协议关联、已豁免的项目及外部恢复路径见[开发验证与宿主故障恢复](testing-and-recovery.md)。

Host 插件与 DSH 共用进程，不能承诺绝对故障隔离。Python/来源故障应在插件内收敛；未处理的 Host 回调或后台异常可能按官方策略使进程退出。先使用官方 Desktop 的第三方插件禁用及补丁备份恢复，Web/无界面时使用对应官方 CLI 和已知可用配置；恢复不能依赖本插件成功加载，也不通过清空用户数据库实现。正常业务链与实际恢复演练都属于首轮验收。

轻量化目前是设计收益，尚无安装包、内存或启动实测。分别记录 Python/来源依赖、worker 闲置内存、数据库及缓存大小、日包下载与更新峰值，不能把这些成本都归给 SQLite。若提取后仍需大量旧Agent装配，应继续缩小实际复用面；若未来维护数据显示Python准备成为主要成本，再用已有业务夹具评估TS迁移，不预建双后端或自动切换框架。

## 9. 依据与待验证事项

本设计沿用原会话确定的“路径三独立并行、基于DSH Web、插件化必须轻量化”，并依2026-11-09用户明确要求，纳入官方 `0.2.2-rc.1` Electron Desktop 适配和只交接股票代码的选股入口；可直接传入导入页，也可选择下载文件。数据方案经比较后按用户最新取舍沿用当前采集方式，保留嵌入式 SQLite，并控制落库范围与缓存增长。旧讨论稿和路径二文档不是本插件的实施完成证明。

本地依据：

- 原讨论会话：`01a1af9e-9fff-78f1-9140-15b36f9cf04f`。
- Lite 的 `.scratch/2026-11-06-dailyscreen-dsh-plugin/design.md`：已撤回完整Core/UI/任务体系照搬的预设。
- Lite 的 `CONTEXT.md`、`docs/architecture.md` 与 ADR 0005：用于确认业务语义；路径二的正式决定不自动成为本仓库决定。
- `business/commands.py`、`imports/commands.py`、XLSX解析器、`repository/database.py`、`quotes/scheduler.py`、Agent控制/冲突源码：用于确认实际事务、并发和恢复行为。
- 本机 `agent/native-host/lock.json` 与 DSH包类型/manifest：候选DSH `0.2.2-rc.1`、Cordis `4.1.0`，renderer 的React peer为 `^18.2.0`；仅做只读核对，未启动或修改现役宿主。

公开一手参考（2026-11-07读取，主分支会变化）：

- [DSH extension cookbook](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cookbook/extension-cookbook.md)：公开工具、hook及界面扩展形态。
- [DSH tool contract](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cookbook/adding-a-tool.md)：结构化结果、取消与后台操作契约；具体用法须按锁定版本核对。
- [DSH subprocess](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/subprocess/subprocess/README.md)：受管进程与pipe能力。
- [DSH Jobs](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/jobs/jobs/README.md)：Job的会话归属和生命周期；默认进程内Implementation不保证宿主重启后继续执行。
- [Oh Story 架构](https://github.com/zenstory-ai/oh-story-dsh/blob/main/docs/ARCHITECTURE.md)：宿主拥有通用协作，插件提供领域能力；其文件事实策略不直接替代证券事务。
- [歸藏 Host入口](https://github.com/op7418/dsh-guizang-design/blob/main/lib/index.js)：通过宿主注册Skills、工具和自己的路由，参考其小Interface，不照搬作品JSON索引。
- [dsh_kline 依赖](https://github.com/FTShare-Lab/dsh_kline/blob/main/requirements.txt)：Python证券能力仍有真实准备成本，不能以“插件”一词忽略依赖。

2026-11-09追加的固定版本一手依据（官方发行标签 `dsh-v0.2.2-rc.1`，提交 `66491b0`）：

- [官方侧栏浏览器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/client/ui-sidebar-browser/README.md)：Web/桌面两种承载、打开入口、下载及登录存储限制；同时只读核对了本机同版本 npm 包。
- [官方 DesktopBrowserBridge](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/client/ui-sidebar-browser/src/types.ts)：公开的租约、释放与打开链接契约。
- [官方 guest 接线](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/apps/desktop/src/browser-guests.ts)：主进程批准 guest，网页下载被取消。
- [官方 guest 创建](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/client/ui-sidebar-browser/src/client/electron/ElectronWebviewPresentation.ts)：使用租约、分区及惰性启动文档创建受管 webview 的参考。
- [官方文件操作](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/client/ui-file-actions/README.md)：公开 `fileActions.save` 及原始内容读取、两端保存结果的差异。
- [原生入队与通知](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/core/agent-loop/src/inbox.ts#L209-L216)、[Agent 维护及执行前契约](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/core/agent/src/runtime-types.ts#L205-L213)：精确受理与挂起接线必须区分通知、可等待检查与原生 inbox 的领取。
- [官方 Session 停止](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/api/session-controller/src/commands.ts#L445-L462)：实际保留 inbox，不能与直接 Agent 默认取消混同。
- [Electron webview.executeJavaScript](https://www.electronjs.org/docs/latest/api/webview-tag#webviewexecutejavascriptcode-usergesture)：页面执行可返回结果；它不证明 DSH 下的一键代码导出已经验证通过。

实施前仍需取证的三项是：锁定宿主下的完整协作接线、从Lite工作树提取的实际来源版本、装包后Python基础/market依赖闭包。它们影响兼容与成本，不改变本提案的职责归属；出现相反证据时在本文修订取舍，不叠加临时架构。

来源 Interface 的具体例子见 [Tushare 日线契约](https://tushare.pro/document/2?doc_id=27)：其 `daily` 是未复权行情，成交量为手、成交额为千元；进入本项目需将金额换算为元，并另行接入已验证的因子能力。接口形状统一不代表数据口径、账号权限或供应商运行环境天然相同。

数据层比较依据见 [CNEquity复核](../.scratch/2026-11-09-data-sources/cnequity-review.md)，目前不采用该依赖。[SQLite 无服务进程说明](https://www.sqlite.org/serverless.html)、[适用场景](https://www.sqlite.org/whentouse.html)与 [Python sqlite3](https://docs.python.org/3.14/library/sqlite3.html)说明嵌入式应用存储及在线备份能力；它们不代替本插件的实际成本测量。

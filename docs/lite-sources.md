# Lite 源码复用记录

本文记录首轮实现实际参考过的 Lite 文件及内容摘要。后续复用范围和 Research 退役条件见[后续开发架构](architecture.md#8-源码复用与实施顺序)。

## 个股均线（工作台体验工单 04）

复用 Lite 的完整窗口滚动均值，在插件的 `src/client/moving-average.ts` 和共用图表中按已加载周期 K 线计算。按钮沿用独立开关，开关状态保存在本次工作台会话。样本复核见 `tests/moving-average.test.ts`。

| Lite 文件（相对 `dailyscreenlite-main/`） | SHA-256 |
| --- | --- |
| `frontend/src/features/quotes/series.ts` | `a33e965bbf88eca641bdac95870120fc81fa9849620aeabede0d18be634c1628` |
| `frontend/src/features/quotes/CandleChart.tsx` | `f61ea8ac58486f73e321585f6b372c8e1f1e8f3a1685d88e70260c83328f313a` |
| `frontend/src/features/quotes/ChartSession.tsx` | `a53e7cd87d06793386d8b4adc3fd345e56221d5a3f07a3d6ecb1cbdaf1b1403a` |
| `frontend/tests/e2e/moving-average.spec.ts` | `ad27871f9b689eca0eee13cf977e2cea54330c92a0c47f153e0ec19f8cbe36cc` |

## 行情、数据页与区间统计（工单 03）

2026-12-11 的证券名单更新参考 Lite 的 `backend/src/dailyscreen_lite/quotes/update.py` 分市场校验、发布和保留上一份有效名单的做法。插件沿用标准库 HTTP 和已有 XLSX 读取器。沪市与深市读取交易所名单，北交所从巨潮资讯网公告查询索引中读取 920 号段的 A 股。三市实际来源随同步结果保存。旧代码继续参与原有身份查询。 [沪市股票列表](https://www.sse.com.cn/assortment/stock/list/share/) · [深市股票列表](https://www.szse.cn/market/product/stock/list/index.html) · [巨潮证券索引](https://www.cninfo.com.cn/new/data/szse_stock.json) · [北交所代码切换通知](https://www.bse.cn/important_news/200026735.html)

Market、个股图表和数据中心参考了工单 03 实施时的 Lite 生产链。当时 Lite 的 `HEAD` 为 `0251153802023fa067bf01bc3c151af2f7185571`，工作树另有 40 项未提交修改。下表用各文件的 SHA-256 标识实际参考内容。插件在独立运行环境中实现这些业务语义。

提取位置：`python/src/dailyscreen_plugin/market/`、`src/client/market-chart.tsx`、
`src/client/market-workspace.tsx`、`src/client/market-stats.tsx`。

| Lite 文件（相对 `dailyscreenlite-main/`） | SHA-256 |
| --- | --- |
| `backend/src/dailyscreen_lite/quotes/package_source.py` | `daf9092ecc2a2e9072e1ad01ceca45abc9f42180c9b0be6fb610cc05c44c6644` |
| `backend/src/dailyscreen_lite/quotes/source.py` | `14b6b330be55d70d3abb317c469a7262b369e1276e6bc75c37a80c807966d05d` |
| `backend/src/dailyscreen_lite/quotes/raw_update.py` | `0532f1f32645e67dbb8b7c33573282e4a6b454fd10babf7852d01bedca1a1291` |
| `backend/src/dailyscreen_lite/quotes/update.py` | `0e7fa01b7b5e789b2157541b3663fdd9f390c1b13de4bcdf0b87deba7d15fddb` |
| `backend/src/dailyscreen_lite/quotes/tencent_http.py` | `76821e0e66db2d74aba3befd891cb6bace2c7fa86a7e705be4235e390f5ef8cf` |
| `backend/src/dailyscreen_lite/quotes/turnover.py` | `edf6b3811f0a6b2da52a12c024fab5c40b96bb9283595d9d1c08cb53ec239843` |
| `backend/src/dailyscreen_lite/quotes/calendar.py` | `9a0c7649b7e3e909d42120e54e14241079decc80a7fa2e46372819550ad9128b` |
| `backend/src/dailyscreen_lite/quotes/calendar_source.py` | `404a2e5cf9e4019ed6377977589381130f4964b910d1e62855e8e35c3751adf3` |
| `backend/src/dailyscreen_lite/quotes/market_status.py` | `8d16369184e52bb49ca99ba29e625f846bfa66da5a0403680deaf765acfab754` |
| `backend/src/dailyscreen_lite/quotes/suspension_history.py` | `ea92f191a3dd364a203726a04a89baf4353bfb03d9762a8c2546a27ee25d1383` |
| `backend/src/dailyscreen_lite/quotes/daily.py` | `6b9c31ae410f7921b64e983313ea776e043d314211d1f34a484088d49cf6826a` |
| `backend/src/dailyscreen_lite/analysis/market_window.py` | `08af12cf3d0ec537ec1fdfb4db5ee1944daa8c2eacef4421e2f2908cd1898149` |
| `backend/src/dailyscreen_lite/repository/raw_quotes_repo.py` | `296cd8058c5412033cc12f5dcff496addd39ae3c0d0e87fc200eacc38c97621e` |
| `backend/src/dailyscreen_lite/repository/quotes_repo.py` | `3896f792608f34e91ded0f22058181cb4c554a235c3a19c953819947e25e688c` |
| `backend/src/dailyscreen_lite/repository/market_status_repo.py` | `92155e48c289afd86bb8d7eeaee2a905edaa03a1e0d68b2c624f202ba0793d54` |
| `backend/src/dailyscreen_lite/repository/quote_storage.py` | `0ac9bda07efce64b87d6a24c6bee878cb13a91f79c358fb0a7795b5c62db73e7` |
| `backend/src/dailyscreen_lite/app/routes/quotes.py` | `693c9a84b03ad3269d9cc8d87cfde8bb33e4b2db5faf372707efb3a3d5e37aea` |
| `backend/src/dailyscreen_lite/app/quotes_contract.py` | `16e163c2fceda56da3a1b4a4ceb8e082269cee60c5129647833518b91a00d0ad` |
| `frontend/src/features/data/DataWorkspace.tsx` | `08a29b89dc6f6844255f9b6cf34e3e01eb4bf3dd6247e535b06b9a5f8064d991` |
| `frontend/src/features/data/QuoteStorageCard.tsx` | `68b96d97c90abce25b4c21ee0f5dda7c08eae7d46dec5bbeacb720b734f2c87a` |
| `frontend/src/features/data/useUpdateController.ts` | `131304e9e2eb032dac9d651a3583dcec55abb8525c3c1c04d8c650fbf4eb59b0` |
| `frontend/src/features/quotes/CandleChart.tsx` | `f61ea8ac58486f73e321585f6b372c8e1f1e8f3a1685d88e70260c83328f313a` |
| `frontend/src/features/quotes/ChartSession.tsx` | `a53e7cd87d06793386d8b4adc3fd345e56221d5a3f07a3d6ecb1cbdaf1b1403a` |
| `frontend/src/features/quotes/QuotePanel.tsx` | `3965a6c341878b39a5b60f01046d7d405c8ee18c185f2be10f0dd0f02e5c4b65` |
| `frontend/src/api/quotes.ts` | `60b13b5307832d8fe99aceec913dff55a863b8bd28160d35fdbc2f1cb5db6fbc` |

## 保留与差异

- 日包/因子/换手率/日历/停复牌来源与单位、前复权锚点、20 日换手率窗口、目标交易日
  与自动补取时点沿用 Lite；代码重写为独立 Python 包，不 import Lite。
- 图表日/周/月、缩放、拖动、「看更早」与数据中心覆盖/进度/失败/重试沿用其交互；
  React 组件按 DSH 主题与同源路由重写，图表库随插件 client 打包。
- 首轮不迁入 Lite 的完整 Agent 装配、旧 schema 迁移、`DataWorkspace` 中的研究/成果
  模块；统计只保留本票定义的区间指标。

## 协作与原生接线（工单 05）

工单 05 的协作语义参考 Lite 的冲突、输入上下文与原生控制实现，并在 DSH 公开扩展点上重写。
Lite 本机 `HEAD` 同为 `0251153802023fa067bf01bc3c151af2f7185571`；该工作树在
`backend/src/dailyscreen_lite/agent/native.py`、`agent/service.py`、`app/routes/agent.py`、
`agent/native-bundle/src/index.ts`、`agent/native-host/profile.patch.yml` 有未提交修改，
因此下表用**实际读取到的文件内容**的 SHA-256 固定参考版本（2026-11-20 读取），
不以 HEAD 代表这些文件的内容。

| Lite 文件（相对 `dailyscreenlite-main/`） | SHA-256 | 参考内容 |
| --- | --- | --- |
| `backend/src/dailyscreen_lite/agent/conflicts.py` | `6fa2b47753a3083f038dae6e293fa5bff02ac5281f97810f25edcb4355d75810` | 人工/Agent 同对象冲突的登记、两种选择与收尾语义 |
| `backend/src/dailyscreen_lite/agent/native_control.py` | `d8560ca6fb871e8e4049c20264d4442fcd0156fc224cbe62c9aa2519131caf0f` | 持久挂起、显式继续、原生命令与队列保持 |
| `backend/src/dailyscreen_lite/agent/context.py` | `01e20b71b19e2db81e2517eb09632ab1c588dd9c46503e639e4c571c55fbb893` | 每条任务的固定输入范围与只读投影 |
| `backend/src/dailyscreen_lite/agent/native.py` | `d90730ad0272795c22468b57244c5a64ad966b8c2c1ef7db699eb6c2a67038cb` | 原生会话事件、暂停/停止/继续接线 |
| `backend/src/dailyscreen_lite/agent/service.py` | `a0f48c29184642e7bb64f6929b5c9392f27696f988d08f1aeaa9e88c2cc203bc` | 任务/输入/执行状态与领域调用边界的研究输入 |
| `backend/src/dailyscreen_lite/app/routes/agent.py` | `0fb6467419b1a2cc8b63e8769e93b956fc4b8432bd1c69f5b4176599c2336ec3` | 人工入口与冲突/回执的 HTTP 行为 |
| `agent/native-bundle/src/index.ts` | `221e0a9f966f4d21965a4273d1e543a2156d96aac534e8b299a7e6209133669b` | 工具注册、条件可见性与原生客户端接线 |
| `agent/native-host/profile.patch.yml` | `9c3ab310d4a5ac84bc4c21a8e09bfa87ed996f940b744b4b411d7d3aadb0ed4f` | 原生宿主 Profile 补丁与入口声明 |

提取位置：`python/src/dailyscreen_plugin/collaboration/`、`src/host/collaboration.ts`、
`src/host/collaboration-hold.ts`、`src/host/collaboration-tools.ts`、
`src/client/collaboration.tsx`、`skills/dailyscreen-collaboration/SKILL.md`。

### 保留

- 冲突只对「已领取且尚未结算」的同对象写入成立；人工请求保存精确内容；人工优先等在途
  结算后按最新事实重新校验并经同一命令提交；已提交事实不回滚。
- 「Agent 优先继续 / 人工优先暂停」两种产品选择，以及裁决待定期间拦住相关对象的新写入。
- 手动挂起是持久意图，原生队列保留，只有显式继续才解除；刷新与重启不解除。
- 输入受理时固定对象范围与授权快照；子代理只取父输入的受限子集并记录实际执行者。
- 父子关系从实际原生事件登记，任务/回合/队列本身继续由宿主管理。

### 差异

- 请求身份按本仓库架构规则处理：同 `requestId` 同内容重放、不同内容返回
  `request-conflict`。没有照搬 Lite 在 pending 冲突上按新请求改写（retarget）的做法。
- 原生控制换成 DSH 公开的 `cancel(keepInbox)`、`whenIdle()` 与 `runMaintenance()`；
  不复制 Lite 的 task/turn/control 表、`NativeControl` 类与完整 native bundle。
- 冲突行保存一次人工请求涉及的全部对象与全部在途写入，而不是只保留一个对象；
  这是本插件对批量动作的明确扩展。
- 不迁入 `AgentService`、任务/回合历史表和 Lite 的完整 Agent 装配；插件运行时不引用
  Lite 的源码、venv、node_modules 或数据库。

## 成果阅读、版本比较与精确续谈（工单 06）

成果界面按 Lite 的阅读、对照与 pin 交互重写；固定输入、发布恢复与引用校验参考其快照与成果实现。Lite 本机 `HEAD` 仍为 `0251153802023fa067bf01bc3c151af2f7185571`，工作树有未提交修改，因此下表固定实际参考文件的内容摘要（2026-11-21 读取）。

| Lite 文件（相对 `dailyscreenlite-main/`） | SHA-256 | 参考内容 |
| --- | --- | --- |
| `frontend/src/features/agent/AgentReport.tsx` | `3b296443111badbdb2f8306cffa4e4d094181184f303b9f394d0c175b150afd8` | 成果阅读：版本、依据、论断、图表、版本对照与 pin 入口 |
| `frontend/src/features/agent/AgentReportBody.tsx` | `5a80104eef35d2c73d244bfdae9db8b8bdacc0334a0d4484634193937858803f` | 正文渲染 |
| `frontend/src/features/agent/AgentReportChart.tsx` | `2ccf27ce7ecd313a7a1ac2ff17e7db9e7a3e26e4c66b88e8c2b4ae5f5adb9ef0` | 图表与数据行选择、整图/勾选行 pin |
| `frontend/src/features/agent/AgentVersionComparison.tsx` | `15e080faa206a6a8543a18a691ab88db47396b621fdc4aa50333a98ec5ed4afd` | 两版并排：正文、论断、图表、依据 |
| `frontend/src/features/agent/useAgentArtifact.ts` | `90dbb3d5195fbd17d193c7ba567345e92e203445d750e220e0e57064bce4e358` | 按版本读取成果 |
| `frontend/src/features/agent/pin.ts` | `1b011f2d50c5e31ab3848be7ac5574ac03c1319ea7daaa19067d561bd9b13265` | 精确 pin 的身份形状 |
| `backend/src/dailyscreen_lite/agent/artifacts.py` | `d4ea7f0db961bf0a1a4d4df5a0efdd65d341215f06053fb5c11db7288bf0920e` | 采用时校验证据、先写文件再登记索引、恢复核对、选区解析 |
| `backend/src/dailyscreen_lite/analysis/snapshots.py` | `e18e968cb59907ca2979eb6d99cbb74def8fdf9d4e5b95c373ba1488ba03bfe7` | 显式固定分析范围、采集时点与覆盖 |
| `backend/src/dailyscreen_lite/repository/analysis_snapshots_repo.py` | `52e03cfb5d8b15fddc9d000b702b20ca563ae28499daec41ba7489830ae2863c` | 快照文件与索引 |

历史提取位置（当前已随 Research 退役移除）：`python/src/dailyscreen_plugin/research/`、`src/client/research-workspace.tsx`、`src/host/research-tools.ts`、`skills/dailyscreen-research/SKILL.md`。

### 保留

- 阅读入口的版本切换、依据/覆盖展示、论断与图表引用、两版对照，以及从具体图表/论断/数据行发起续谈。
- 采用时校验结构化正文、论断、图表与数据引用；坏引用不发布版本。
- 发布顺序：先完整写文件，再原子发布，最后登记索引与回执；重启核对可读状态，不把缺文件当成成功。
- 选区按成果版本与对象身份解析，不随工作台切换到最新版。

### 差异

- 固定输入来自工单 03 的区间统计（当前单只或多只证券），不是 Lite 的任务选择集与分类快照；本插件只保存最终报告与固定输入，不迁入计算代码、完整执行环境或数据集平台（见 ADR 0001）。
- 图表数值直接随成果版本固定并校验日期存在于固定输入；没有照搬 Lite 的「数据集引用 + 计算归档」链，也不提供通用数据集查询/导出。
- 对象身份使用 `<chartId>:row:<行号>` 与显式 `chartId`/`claimId`；Lite 使用 `chart_index`/`statement_index`。两者都保证标题重复或行位置变化不影响解析。
- 「交给会话」继续复用工单 05 的交付、输入固定依据与原生草稿；实际发送仍由用户完成，不新增第二套会话或草稿机制。

## 共享知识/方法版本与采用（工单 07）

> `0.8.0-native.23` 已退役 Research/Knowledge 运行时；本节的路径只记录首轮提取来源，对应包内实现与 Skill 已移除，方法与资料已迁移/导出（见 [`docs/research-retirement/`](research-retirement/README.md)）。

知识/方法的版本语义参考 Lite 的 `Knowledge` 与共享版本仓库：稳定 kebab-case 身份、`expected_version` 乐观并发、`active`/`disabled`、来源/案例引用、适用范围，以及方法目录与正文加载分开。Lite 本机 `HEAD` 仍为 `0251153802023fa067bf01bc3c151af2f7185571`，工作树有未提交修改，因此下表固定实际参考文件的内容摘要（2026-11-22 读取）。

| Lite 文件（相对 `dailyscreenlite-main/`） | SHA-256 | 参考内容 |
| --- | --- | --- |
| `backend/src/dailyscreen_lite/agent/knowledge.py` | `5b4a4b10ee82983ee16453a721923997c01f0c140f3af7e6c5ef05bb6c0fc9f8` | 知识/方法版本写入（期望版本、来源与案例、适用范围、active/disabled）、目录与正文加载分离、采用时绑定内容 |
| `backend/src/dailyscreen_lite/repository/agent_knowledge_repo.py` | `d024c85787bb3e78851ea5eca9a7320c9cb0b188acb34c79e6954f95a2251f9c` | 共享版本、引用与请求身份的查询/保存语义 |
| `frontend/src/features/agent/AgentKnowledgeCitation.tsx` | `d5cb07e982e2de7e4f94ba3247e6d7f81f19ebba9fceb06bda518e9947788408` | 成果里显示实际采用的知识/方法引用与版本 |
| `frontend/src/features/agent/AgentPolicyFields.tsx` | `116203df0f9f6a38cfb6e8fbcd4e976325b7199aa85d0c73f46c21a276444b76` | 知识/方法条目的适用范围与注入策略交互参考 |

历史提取位置（当前已随 Research 退役移除）：`python/src/dailyscreen_plugin/research/knowledge.py`、`python/src/dailyscreen_plugin/research/knowledge_models.py`、`src/host/knowledge-tools.ts`、`src/client/research-workspace.tsx`、`skills/dailyscreen-knowledge/SKILL.md`；旧方法正文曾由 Host 动态注册为 `dailyscreen-method-<name>` Skill。

> 以下「保留/差异」记录的是首轮 Research 实现当时的取舍，0.8.0-native.24 已不再提供这些运行时能力；留作迁移与历史对照。

### 保留

- `(kind, name)` 稳定身份、单调版本、`expected_version` 冲突、`active`/`disabled` 以及历史版本可按稳定引用读回。
- 来源与案例必须来自本条关联输入实际采用的成果/知识；案例至少是一条真实成果或选区，方法/知识本身不能当验证案例。
- 发现（目录/摘要）与采用（绑定实际版本与内容）分开；修订后旧版不能再被新成果引用；停用后从有效发现移除。
- 成果记录实际采用的知识/方法版本；旧成果保留当时采用的正文与依据，不随修订/停用改变。
- 方法通过宿主 Skills Interface 提供正文；领域写入仍走 Core 的版本、回执与授权规则。

### 差异

- Lite 的“任务内引用（citation ref）”换成本插件的“关联会话输入 + 采用记录 + 成果版本引用”；不复制 Lite 的完整 task/agent 引用表，也不恢复 `project_*` 知识目录工具集。
- 方法正文由 Host 从 Core 动态注册为会话 Skill，而不是把插件 `skills/` 目录全量暴露给所有会话；普通 Session 看不到这些方法。
- 采用只绑定本次输入与版本内容摘要，不提供 Lite 的任意资料搜索/选段采用平台；知识仍通过窄领域读取/采用接口进入输入。
- 写入不限原作者会话，但必须来自已委派、未挂起的关联会话输入，且来源/案例能在本条输入核对；这一授权依据与工单 05 一致。


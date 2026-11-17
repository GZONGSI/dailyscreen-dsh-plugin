# 02_3: 候选队列、个股详情与连续归类

**What to build:** 从导入结果或工作台入口进入候选，筛选并浏览队列，支持逐股归类、回看和批量处理。

**Parent:** [02 导入、候选归类、观察与笔记](02-import-classify-observe-notes.md)

**Blocked by:** [02_1 CSV 导入、批次结果与中断续跑](02_1-csv-import-and-resume.md)

**Status:** done

- [x] 参考 Lite 的 `ClassificationWorkspace`、`CandidateQueue` 和 `CandidateCard`。队列和详情共用已应用条件，可按名称或代码查找，按导入日、首次或再次入选、处理范围和观察关系筛选，可在列表排序并查看来源和历次处理结果。窄面板在列表与详情间往返时恢复原列表位置。
- [x] 还原 Lite 候选的稍后处理、暂不关注、清理出待归类池和重新归类等状态门与可见结果。观察组相关动作由 02_4 接入。操作生效后显示真实状态和回执，过期动作由 Core 识别并提示刷新。
- [x] 通过实际导入验证同日重复来源、跨日未处理项合并保留状态和队位，以及已处理项再次入选后回到待处理队尾。核对每日入选和来源记录。
- [x] 完成本次归类或稍后处理后自动前进。有后续访问记录时沿本轮路径前进，到路径末端在当前筛选内找下一只尚未查看的待处理项，找不到时显示本轮结束。主动重新归类后留在该股。支持「上一个／下一个」回看，回看显示当前业务事实。切换失败时单独重试导航。重开后恢复筛选、当前项和浏览路径，快速从 A 切换到 B 时以较新的选择为准。
- [x] 列表区分当前证券与批量勾选，支持逐股勾选、Shift 连选和全选当前筛选范围。确认时显示将处理的证券，处理后留在原列表，核对逐股结果并可重试失败项。批量操作使用与逐股相同的 Core 状态门、版本检查和回执。
- [x] 从真实 CSV 生成多只已知候选，在工作台走通筛选、逐股处理与回看，再用 Shift 连选执行一次批量操作。核对返回列表及重开后的队列和详情。用实际业务动作构造过期版本，核对其结果与已提交状态。

**验证归属:** 维护候选状态门、连续处理、跨日状态变化和位置恢复验证。记录 Lite 的参照页面与提取规则。

## 实现记录（2026-11-17）

**Python**

- `classification/path.py`：本轮浏览路径的纯规则（提取自 Lite `classification/path.py`）：手动跳转截断前进分支、结束卡是可回看的一步、失效步骤跳过。
- `classification/models.py`：候选状态、动作、筛选/排序取值与上限（与 TS 契约同值）。
- `classification/store.py`：候选项、每日入选、来源、处理记录与浏览状态的读写；`revision` 每次动作加一。
- `classification/service.py`：队列/详情读取、筛选与排序、`view`/`filter`/`navigate`/`restart`、`act`（逐股与批量共用）、`cleanup`；动作与回执同一事务。
- `imports/publishing.py`：`later` 并入未处理状态（跨日合并保留队位与状态），已处理项重新入选时写 `reopened` 处理记录；`imports/service.py` 传入导入请求身份。
- `core.py`/`protocol.py`：接 `candidate.queue`/`candidate.detail` 与 `candidate.*` 命令。
- `storage.py`：schema v7（候选 `viewed_at`/`revision`、`candidate_history`、`classification_view` 单行浏览状态）。

**Host**

- `GET /candidates` 返回已应用条件、当前候选、轻量列表与统计（limit 上限 1000）；新增 `GET /candidate?candidateId=`；`state-conflict` 仍映射 409。

**Client**

- 新增 `candidate-workspace.tsx`（编排：读取、选择代际、动作与导航分开、批量与清理、窄面板）、`candidate-list.tsx`（当前证券与勾选、Shift 连选、全选、排序表头）、`candidate-detail.tsx`（来源/每日入选/处理记录）、`candidate-batch.tsx`（确认框、逐股结果、失败重试）；移除只读的 `queue-view.tsx`。
- 动作保存后自动 `navigate next`；导航失败保留同一游标/修订号供「重试切换」；动作响应丢失保留原 requestId；批量成功后留在列表并只勾选失败项。
- 筛选条件、当前候选与路径都由 Core 持久化，重开面板/重启 worker 后恢复。

**脚本与验证**

- `scripts/lib/import-check.mjs` 新增 `verifyClassification`：真实 CSV 每次从随包证券名单取 5 只同前缀代码，核对筛选/搜索/排序、状态门、逐股与批量动作、过期版本、连续导航/结束卡/重开恢复；`resetClassificationFilters` 让重复运行不被上一轮条件挡住。
- `scripts/lib/browser.mjs` 增加同一路径的真实浏览器点击：查找、逐股处理与回看、Shift 连选批量、过期动作、重开恢复、窄面板往返、清理池；宽/窄视口各一次。
- `isolated-host.mjs`/`isolated-desktop.mjs` 在两轮里都调用 `verifyClassification` 并把候选传给浏览器核对。
- 测试：`python/tests/test_classification_path.py`（16）、`test_classification_service.py`（23，真实 CSV + 生产 Core/SQLite）、`test_storage.py` v7 升级、`test_protocol_parity.py` 上限/命令、`tests/routes.test.ts` 详情路由。

**Lite 提取记录**

- 来源 `D:\Program Files\Dailyscreen\dailyscreenlite-main`，HEAD `0251153`。
- 规则：`classification/path.py`（路径/游标/结束卡）、`classification/service.py`（`_decision` 状态门、`_act` 的移除行判断、`cleanup`、`_step_in`/`_next_unviewed_id`、`_round_stats_for`）、`frontend/src/features/classification/*`（筛选栏、队列/卡片、批量确认与结果、窄面板列表/详情关系、处理记录文案）。
- 有意的简化/差异：不做虚拟滚动、增量列表和列表版本；个人数据规模下一次读取 ≤1000 行并由服务端筛选排序，每次读取一致快照即可。观察关系筛选与加入/跳过/离开观察组留给 02_4（本票没有组成员关系，先不提供恒为空的条件）；行情列（收盘价/涨幅）随 03 接入。
- 语义保留：一只股票一个候选项；同日只追加来源；未处理跨日合并保留队位与状态；已处理再次入选回队尾；动作与导航分开；手动跳转截断前进分支；结束卡可回看/可恢复；批量与逐股共用状态门与回执。

## 契约与边界

- 读取：`GET /candidates?limit=&offset=` → `{items,pending,total,limit,offset,dates,filters,search,result,sort,current,cursor,navigationRevision,ended,inFilter,hasNext,counts,round,nextStep}`；`GET /candidate?candidateId=` → 详情（含 `selections`/`sources`/`history`）。普通读取不改变浏览位置；失效路径只在命令里落库修补。
- 命令：
  - `candidate.view {candidateId}`：手动跳转（截断前进分支）并标记已查看。
  - `candidate.filter {filters?, search?, result?, sort?}`：条件变化开启新一轮并落到范围首项；只改排序保留位置。
  - `candidate.navigate {direction, expectedCursor, expectedRevision}`：沿路径前后移动；游标/修订号不匹配只回报真实位置（迟到的导航不会跨过第二只）。
  - `candidate.restart {}`：结束本轮并从当前筛选首项重新落位。
  - `candidate.act {action: later|dismiss|reclassify, items:[{candidateId, expectedRevision}]}`：逐项状态门与版本；可预期失败逐项返回，其余异常整批回滚；状态、处理记录与回执同一事务。
  - `candidate.cleanup {importDate?}`：把待归类池（可按导入日）清为 `cleared`，保留导入/来源/处理记录。
- 状态门：`later` 只接受未处理（pending/later）；`dismiss` 只接受未处理；`reclassify` 只接受已处理（dismissed/cleared/observed/skipped），对未处理明确拒绝；过期 `expectedRevision` 返回 `state-conflict` 并提示刷新。
- 上限：一次批量 ≤500、搜索 ≤100 字符、队列一次 ≤1000 行；处理记录每只最多返回最近 100 条。
- 回执：`candidate.act`/`candidate.cleanup` 与事实同一事务；同一 requestId 重放读回同一结果，换内容 409 `request-conflict`。

## 验证证据（2026-11-17）

| 项 | 结果 |
| --- | --- |
| `pnpm run typecheck` | 通过 |
| `pnpm test` | 43 pass / 0 fail |
| `python -m unittest discover -s python/tests` | 194 tests, OK（工单 02_2 结束时 148；本票新增路径 16、归类服务 23，并扩展 v7 升级与协议一致） |
| `pnpm run pack:plugin` | 48 个文件（含 `classification/` 与三个新客户端模块） |
| `pnpm run host:verify` | exit 0（`.local/verify-host-023i.log`）：两轮共 660 项断言，其中 168 项覆盖候选归类；真实 CSV + 真实浏览器各走一遍，停用/重新启用照旧 |
| `pnpm run desktop:verify` | exit 0（`.local/verify-desktop-023.log`）：桌面宿主内同一套 HTTP 与浏览器路径通过（329 项断言，其中 85 项覆盖候选归类）；退出无残留、`dsh://` 未改写 |

实际观察到的关键值（Web 与桌面一致）：一次真实 CSV 导入 5 只**今天尚未入选**且同前缀的证券（例如 688800/688806）后全部是待归类；按名称与代码查找、按代码降序（920961/688981/688807）由服务端给出；稍后处理版本 1，暂不关注再重新归类版本 2、处理记录为 `reclassified,dismissed`；过期版本动作返回 `state-conflict` 且没有改写状态，刷新到最新版本后同一动作成功；批量 3/3 成功、批量里 1 成功 1 过期拒绝、只重试失败项成功；按搜索收窄到一只时按「下一个」进入结束卡（`ended true / hasNext false`，本轮 `{viewed:1, processed:0, remaining:4}`），按「上一个」回到该股；开始新一轮后游标回到 0；重开 worker 后恢复搜索条件、当前候选与路径（688807.SH / 688807）。

真实浏览器（headless Edge/Chrome + CDP，宽面板 1280、窄面板 620）另外走完整条用户路径：按代码查找并打开详情 → 稍后处理后自动前进或进入本轮结束 → 上一个回看显示「稍后处理」→ 按共同前缀筛出两只 → Shift 连选并批量稍后处理（确认框列出 688800/688806，逐股成功 2）→ 先经正式入口改掉另一只，再批量得到 1 成功 1 失败 → 只重试失败项成功 → 按同一路径用旧版本提交被 Core 拒绝并显示「候选状态已变化」→ 重新加载页面后恢复搜索条件与当前候选 → 窄面板从列表进详情再返回列表 → 确认清理待归类池后列表为空、待归类计数 0。

### 未覆盖与边界

- **Electron 窗口级验收**：本轮在官方桌面宿主进程＋真实浏览器里核对，没有在日用 Electron 窗口里重放这条路径。日用 `desktop` Profile 仍停在此前的安装与库版本；把 schema v7 的新包装进日用窗口是单独的窗口验收动作（会迁移库），不在本票隔离核对内。
- **观察关系筛选与加入/跳过/离开观察组**：由 02_4 接入；本票没有组成员关系，先不提供恒为空的条件，`observed`/`skipped` 状态只读取与展示。
- **行情列**：收盘价、涨幅等列随工单 03 的行情数据接入；本票列表只有代码、名称、入选日期、来源数、状态与队位。
- **规模**：不做虚拟滚动与增量列表；一次读取 ≤1000 行并由服务端筛选排序。个人数据规模下足够，超过上限时列表会截断而 `total` 仍是真实匹配数。
- **测试数据**：归类核对使用随包证券名单里的真实证券代码生成 CSV（每次挑今天未入选、同前缀的 5 只），确保经正式导入后是待归类而不是同日重复来源；格式与编码仍由 02_1/02_2 的 Lite 留存原件覆盖。没有使用 Lite 的候选状态数据库，因为候选与处理记录必须由本插件自己的生产入口生成。

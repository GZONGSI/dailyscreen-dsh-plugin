# 02: Agent 分析、成果保存与续谈

**What to build:** 用户在原生会话中引用工作台对象，按范围分析已提交行情。需要保留时，把带时间戳和对象戳的分析保存为 DSH 工作区普通文件，再从原会话或新会话打开并引用它。

**Blocked by:** [01 原生会话与共用工作台](01-native-session-workbench.md)

**Status:** done

范围与成果格式见[后续开发 Spec](../spec.md) · [成果文件与 Research 退役 ADR](../../../docs/adr/0006-workspace-outcomes-and-research-retirement.md)

## 验收目标

- [x] Agent 按本条输入的页面对象引用读取 Market 日线、换手率、区间统计与覆盖。返回请求范围、实际首末日、数据口径及来源，长序列可分页，行情缺失保留真实状态。
- [x] 用两个不同引用验证读取范围。超出引用证券或范围的查询被拒绝，合法查询与工作台使用相同的已提交行情和统计口径。
- [x] 在锁定版 Web 与官方 Electron 分别保存并打开 Markdown、PDF、Word、HTML 成果。文件含可读的生成时间和时区、稳定对象身份及实际采用范围、形成缘由。涉及行情的成果标注实际数据截至日。（已完成：锁定 Web CLI 与官方 Electron 内置宿主运行态均已用真实模型保存四种格式并核对戳；Markdown/HTML/PDF 在真实浏览器打开，Word 已用 Microsoft Word 16.0 实际只读窗口打开并读取正文核对；实际 Electron 窗口中四种格式均在右侧栏打开阅读，文件引用 chip 均可点击/引用，见下方 2026-11-26 手动核对。）
- [x] 保存走当前 DSH 会话的权限，成功后返回实际工作区路径。文件能通过 DSH 原生引用重新带入当前或另一条会话。受权限或写入失败时给出可重试的真实结果。（已实测原生 `@` 补全菜单选中文件、插入引用 chip、随消息发送，并在另一条会话由模型 `read` 回读。）
- [x] 记录两条可供 05 使用的替代链路证据，即原生会话范围内直接读取 Market，以及普通成果成功落盘、打开和续谈。

## 实施步骤

1. 将 01 提供的逐消息对象依据接入 Market 的现有范围查询。复用行情口径与统计，不同序列、日期和覆盖在领域入口核对。长序列复用适当的分页与协议边界。
2. 接通普通成果保存所需的元数据准备和校验。会话按任务决定正文与版式，DailyScreen 提供可核对的生成时间、对象与范围、形成缘由及行情截至日。
3. 使用 DSH 工作区文件权限和原生打开、引用入口交付实际保存路径。在每个宿主用同一分析案例走四种格式的生成及打开，并用其中一份完成跨会话续谈。Research 退役所需的替代链路证据集中记录在本票。

## 技术栈与接入边界

- TypeScript Host Adapter 与原生领域读取工具接合，Python Core 复用 Market 查询、覆盖与统计。读取的是插件已提交行情，保留现有前复权、单位和来源解释。
- Markdown、HTML、PDF 和 Word 的生成、写入及引用经 DSH 的工作区、执行和文件权限链路。DailyScreen 负责确定可读对象范围与校验正式成果元数据，文件由宿主工作区持有。

## 测试方法与证据

- **取数合同。** 用按生产入口写入的实际行情样本覆盖单股、多个对象、分页、部分覆盖和无行情。核对生产查询与工具返回的实际日期、数值、缺口及越界反馈。采用已有 Market `unittest` 与 Host 路由 `node:test` 的行为验证方式。
- **格式和权限。** 在 Web 和官方 Electron 使用独立工作区，各用一次分析内容生成四种格式。以实际文件和打开后的正文核对戳、对象和截止日，再在新会话引用其中一份。核对一个权限受限或写入失败的路径以及成功后返回的真实位置。
- **证据复用。** 沿用 01 已验证的原生引用、切页定位和排队依据，本票验收聚焦读取范围、Market 口径和实际文件。记录样本范围、宿主版本、格式、路径、打开和再次引用结果。

## Comments

### 2026-11-26 实现与两端宿主核对（`0.8.0-native.8`）

- **Agent 行情读取（`dailyscreen_read kind="market"`）**。Core 新增只读 `market.analysis`：在一个读取事务里返回日线窗口、真实换手率、区间统计与覆盖，字段含 `requested/applied/actual`、`window{returned,limit,total,earlierAvailable,nextBefore}`、`statistics.coverage`、`source`、`seriesVersion`、`adjustLabel`、`upToDate`、`marketDataAsOf` 与去重后的 `reasons`。未传日期时统计范围与工作台 `market.statistics` 同一默认口径（缓存日历完整覆盖的最近区间，不足才退回 180 天）；`contextRef` 可把多引用读取收窄到其中一条；范围外返回 `out-of-scope`。`before` 是排他游标、`limit` 上限 1000，分页不改变请求区间与统计；区间内无行情返回 `available:false` 且 `marketDataAsOf:null`，不补 0/前值。
- **普通成果（`dailyscreen_outcome`）**。`prepare` 固定生成时间与北京时间时区、稳定证券身份与实际采用区间、形成缘由、行情数据截至日（取该区间实际最后一日，多对象取最早；无行情写“无已保存行情”），返回人读戳与机器标记；标题可省略，save 仍要求标题。`save` 渲染 Markdown/HTML/Word/PDF：文本走 `ctx.fs.writeText`，二进制经 `ctx.subprocess` 启动随包 `resources/outcome-writer.py`（受限会话先 `ctx.sandbox.confine`；缺 `sandboxPolicy`/`sandbox` 时失败关闭），返回实际路径、`create/update` 与写后 `validation`；`validate` 按路径读回并核对机器戳与可见抬头。默认目录工作区 `dailyscreen/outcomes/`，可用 `path` 指定。失败码 `file-write-failed`/`sandbox-denied`/`file-read-failed`/`not-ready` 带实际路径、可重试下一步与 `retryable`。
- **渲染与工具**。新增 `src/contracts/outcome.ts`、`src/host/outcome-files.ts`、`src/host/outcome-writer.ts`、`resources/outcome-writer.py`；`dailyscreen_read`/`dailyscreen_outcome` 的参数与返回统一在 `src/contracts/collaboration.ts`；Skill 增加行情读取与成果保存流程。PDF 使用非嵌入 `STSong-Light` + `UniGB-UCS2-H`，docx 是真实 OOXML（store ZIP）。
- **自动化**。`pnpm run typecheck` 通过；`pnpm test` **240/240**（新增 outcome 16、writer 9、renderer 7，并同步工具列表断言）；`python -m unittest discover -s python/tests` **421/421**（新增 market.analysis 10）。评审修复：`marketDataAsOf` 改为实际采用区间末日、默认统计与工作台对齐、多引用 `contextRef` 收窄、`prepare` 可省略标题、`retryable` 进入工具信封、未知权限/缺 sandbox 服务失败关闭、隔离脚本只清理隔离根内产物。`seedModelConfig` 修复空模板补丁 `[]` 后追加导致 YAML 非法（桌面核对暴露），加回归测试。
- **隔离 Web 实测（真实模型 + 真实文件）**。两条页面对象引用（`dsref_e7fc1132cb2f` 600000.SH、`dsref_d638f254da7c` 000001.SZ）一次发送：三次 `kind=market` 的 `requested`/`actual` 均为 2026-09-01—2026-11-13，`marketDataAsOf` 均为 2026-11-13，600000.SH 的 `missingDates` 为 **2026-11-10**，换手率覆盖 12 天；范围外 300750.SZ 返回 `out-of-scope`。同一分析再次采用同一批引用后保存四种格式：四条实际路径均在隔离根 `D:\...\.local\dev-rework\outcome-workspace\`，`operation=create`、`validation.valid=true`，戳含可读北京时间、`Asia/Shanghai`/`UTC+08:00`、缘由、区间、截至日与两个对象；写后按路径读回并解析戳通过。Markdown/HTML 在真实浏览器打开后正文含生成时间、缘由与截至日；PDF 在浏览器 PDF 查看器打开并截图；把 `path` 指向数据目录（目录）得到 `file-write-failed`，含实际路径、下一步与 `retryable`。另开一条原生会话用 `@<实际路径>` 引用 Markdown 并让模型 `read` 回读，回复原文形成缘由与行情数据截至行。成果使用隔离宿主的 `danger-full-access` 会话权限写入隔离根，结束时按实际返回路径清理；受限 `workspace-write` 的 sandbox/confine 由 Host writer 单元测试覆盖。 [Web 证据](../../../.local/acceptance/02/outcome-web-2026-11-26T05-53-48-746Z.json) · [PDF 打开截图](../../../.local/acceptance/02/2026-11-26T05-53-48-746Z-opened-pdf.png) · [跨会话](../../../.local/acceptance/02/2026-11-26T05-53-48-746Z-04-cross-session.png) · [日志](../../../.local/verify-outcome-web-final3.log)
- **官方 Electron 内置宿主实测**。`node scripts/isolated-desktop.mjs outcome` 用 `DeepSeek Harness.exe` 的 `dsh-desktop-host` 入口（Node 模式）跑同一套真实模型与文件断言，结果与 Web 一致（含四种格式、浏览器打开与跨会话读回），证明桌面宿主运行态同样能走 `ctx.fs`/`ctx.subprocess`/`ctx.sandboxPolicy`。 [桌面宿主证据](../../../.local/acceptance/02/outcome-desktop-host-2026-11-26T05-58-50-310Z.json) · [PDF 打开截图](../../../.local/acceptance/02/2026-11-26T05-58-50-310Z-opened-pdf.png) · [日志](../../../.local/verify-outcome-desktop-final3.log)
- **复跑方式**。`pnpm run pack:plugin` 后 `node scripts/isolated-host.mjs outcome` / `node scripts/isolated-desktop.mjs outcome`。脚本临时复制当前桌面模型配置与凭据、生成含缺口 2026-11-10 的固定行情、在 `.local` 隔离根内保存并清理本轮产物，收尾恢复模型配置与环境变量；不写日用 DSH 工作区。
- **仍待验收 / 已知限制**。
  1. **实际 Electron 窗口（已补验）**：用户在实际 Electron 窗口（desktop profile、`0.8.0-native.9`）打开四种格式并点击文件引用 chip，全部通过；证据见下方 2026-11-26 手动核对。
  2. **PDF 字体**：依赖阅读器 CJK 字体替换；Chrome/Edge PDF 查看器已实测打开并截图，无 CJK CMap 的阅读器可能不显示中文。
  3. **外来文件**：`validate` 的 PDF/DOCX 文本提取只面向本插件生成的文件（PDF 自有内容流、docx store ZIP）；用户用 Word 重新保存为压缩 docx 后可能读不回。
  4. **会话权限模式**：两端实测使用隔离宿主的 `danger-full-access`，避免写日用工作区；受限模式的拒绝、confine 与失败关闭由 `tests/outcome-writer.test.ts` 覆盖，未在真实受限 Web 会话再跑一遍。

### 2026-11-26 评审修复（`0.8.0-native.9`）

基线 `e72b9b0`（`0.8.0-native.8`）。复跑 `pnpm run typecheck`、`pnpm test` **249/249**、`python -m unittest discover -s python/tests` **422/422**，并重跑两端真实模型验收。

- **验收清理范围（P2）**：脚本只清理预先构造的四个成果路径，不再按工具返回值扩展删除；删除前逐项核对 `lstat` 为普通文件、文件及所有上级无重解析点、`realpath` 仍在隔离根内，目录只删除已空的 `outcomeRoot`/临时工作区。返回路径与预定路径不一致时直接判定失败，且不读取、不清理未核对文件。[清理逻辑](../../../scripts/lib/outcome-check.mjs) · [`.local` 治理规则](../../../docs/local-artifacts.md)
- **Word/PDF 助手异步管道（P2）**：`stdin` 的 `error` 监听保留到句柄释放；`done` rejection、stdout/stderr 读取错误也进入同一失败归类。助手提前退出时的 `EPIPE` 不再逃出工具调用，转为可重试 `file-write-failed`。新增 `tests/outcome-writer.test.ts` 用例。[writer](../../../src/host/outcome-writer.ts)
- **行情装载去重（判断项）**：`read_series` 与 `read_analysis` 共用 `_load_market_series`（日线、因子、换手率、目标日与近期缺失判定），复权锚点和来源口径不再两条路径各写一份。[service.py](../../../python/src/dailyscreen_plugin/market/service.py)
- **保存戳绑定同一份行情读取（P2）**：`prepare`/`save` 只接受本会话已完成、`securityId`+`start`+`end` 完全一致的 `kind=market` 读取，不再重新取数；同一区间后续补齐行情不会改写旧分析戳。缺少读取返回 `market-read-required` 并给出先读行情的下一步。[collaboration.ts](../../../src/host/collaboration.ts) · 新增 Host 用例覆盖“无读取拒绝”“后续补齐不改戳”。
- **戳校验加严（P2）**：`validateOutcomeStamp` 核对实际范围方向、请求区间包含关系、对象截至日等于实际末日、整体截至日为对象中最早值；`validate` 还逐行核对文件可见对象、区间、截至日与缘由是否与机器戳一致。新增 `tests/outcome-stamp.test.ts` 与可见文本篡改用例。[outcome.ts](../../../src/contracts/outcome.ts)
- **前复权失败截至日（P2）**：`market.analysis` 复权失败时 `marketDataAsOf` 为 `null`，不再返回全历史最新日；`available:false`、`actual` 为空、统计为无数据。新增 Python 用例。[service.py](../../../python/src/dailyscreen_plugin/market/service.py)
- **换手率来源（P3）**：`market.analysis`/`market.series` 返回 `turnoverSource`（备源补数后可为多个来源），与日线 `source` 分开；Skill 说明不能拿日线来源代替换手率来源。Python 用例断言固定样本来源为 `fixture.market`。
- **原生文件引用验收（验收缺口）**：验收脚本临时把隔离 profile 的默认工作区指向隔离根内的 `outcome-session-workspace/`，成果落在会话工作区；跨会话步骤通过原生 `@` 补全菜单选中文件、确认 composer 出现 `data-composer-chip="reference"`，并在发送后的原生消息里核对同一个 `@outcome-workspace/...` 引用，模型再用 `read` 回读并回答。收尾恢复原工作区路径并删除空目录。[协作 UI 脚本](../../../scripts/lib/collaboration-check.mjs) · [成果脚本](../../../scripts/lib/outcome-check.mjs)
- **Word 图形界面（验收缺口）**：用 Microsoft Word 16.0 以只读窗口实际打开插件生成的 docx，读取正文核对生成时间、缘由与行情数据截至日；截图与 Word 版本已留证。[Word 证据](../../../.local/acceptance/02/word-open-2026-11-26T07-13-17-980Z.json) · [窗口截图](../../../.local/acceptance/02/word-open-2026-11-26T07-13-17-980Z.png)

**最终两端证据（`0.8.0-native.9`，92 文件，SHA-256 `1283882A4BC1C3390E6AA14FFB62879FE7A3EE40F0D7B88C89D76B48FACC4DFC`）**：[Web](<../../../.local/acceptance/02/outcome-Web 成果-2026-11-26T07-21-38-243Z.json>) · [桌面宿主](../../../.local/acceptance/02/outcome-桌面宿主成果-2026-11-26T07-23-37-802Z.json)。两端均为 `workspace.restored=true`、按四个预定路径清理、无失败项；Web 另留 PDF 打开截图，桌面宿主同脚本通过。

**仍缺**：真实受限 `workspace-write` Web 会话未再跑（由 writer 单元测试覆盖）。

### 2026-11-26 实际 Electron 窗口手动核对（`0.8.0-native.9`）

用户在实际 Electron 窗口（官方 `DeepSeek Harness.exe`，desktop profile，已安装 `0.8.0-native.9`）对四个手动核对文件逐一操作：原生 `@` 引用 chip 均可点击/引用，Markdown、HTML、PDF、Word 均能在右侧栏打开阅读。核对码 `DS-ELECTRON-OPEN-2026-11-26`，文件为 `.local/acceptance/02/electron-window/` 下的同名四格式及 `confirmation.json`（含每个文件大小与 SHA-256）。至此工单 02 的 Electron 窗口打开验收补齐；剩余仅为受限 `workspace-write` 真实会话未复跑与 PDF CJK 字体依赖等已知限制。

### 两端受限会话补验（2026-11-27）

同一 `0.8.0-native.25` 在锁定 Web 和官方 Electron 内置宿主分别以 `workspace-write` 运行真实原生会话，各通过 138 项断言。四格式在工作区内写入并校验，工作区外的 Word 写入返回 `sandbox-denied` 且没有生成文件。Markdown/HTML/PDF 在浏览器打开，Word 提取 OOXML 正文，跨会话用原生 `@` 引用并读回 Markdown。实际 Electron 窗口打开四格式和 Word 图形界面沿用上文证据。运行后两端的临时成果、工作区和模型配置均已收尾。 [Web 证据](<../../../.local/acceptance/02/outcome-Web 成果-2026-11-27T12-57-49-634Z.json>) · [桌面内置宿主证据](<../../../.local/acceptance/02/outcome-桌面宿主成果-2026-11-27T13-00-46-726Z.json>)

首次在数据盘继承 ACL 的独立工作区复现 DSH 的 Windows 沙箱准备错误 Win32 5，二进制助手未执行。仅对本轮新建隔离工作区为当前 Windows 账号授予宿主启动沙箱所需权限后，两端按 `workspace-write` 重跑通过。PDF 中文显示仍依赖打开环境中的字体。 [首次失败证据](<../../../.local/acceptance/02/outcome-Web 成果-2026-11-27T12-51-55-265Z.json>) · [DSH 同版本讨论](https://github.com/deepseek-ai/deepseek-harness/discussions/13864)

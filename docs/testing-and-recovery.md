# 开发验证与宿主故障恢复

本指南适用[宿主锁](../host-lock.json)所列版本的官方 DSH Web 和 Electron。现行包、运行命令与已验证范围见[开发基线](development.md#投研中枢与-schema-44)。后续候选包的组合验收见[后续工单 05](../.scratch/2026-11-25-monitoring-and-native-workbench/issues/05-research-retirement-and-release-verification.md)。

## 离线清理与恢复

1. 记录「插件设置 → 数据管理」中的实际目录。要移除本机数据时，可先在每个端分别清除本端偏好。卸载后无法通过工具删除这些浏览器或桌面存储项。不要清空整个站点的数据。
2. 将 [cleanup.py](../python/src/dailyscreen_plugin/cleanup.py) 保存到数据目录外。也可以在空目录从含该工具的可信插件包提取，运行 `tar -xf 插件包.tgz package/python/src/dailyscreen_plugin/cleanup.py`。使用外部 Python 3.11 及以上版本，无需安装依赖。
3. 停用所有使用此目录的 Profile。卸载时由各端宿主分别移除插件包。等待 Core 正常退出，遇到活动锁、未结算 WAL 或维护未结束时停止，勿手删锁或数据库伴随文件。
4. 以下是 PowerShell 预览示例。默认目录以外的实例要替换路径。每次只选一种模式。

```powershell
python -I ./cleanup.py reset "$HOME/.dsh/dailyscreen"
python -I ./cleanup.py purge "$HOME/.dsh/dailyscreen"
```

- `reset` 删除整个业务库和伴随文件、导入原件、暂存、旧待办，包括笔记、观察组、监控与复盘、操作记录、权限、回执和库内设置。保留独立设置、程序、备份、缓存与独立成果。重新启用时创建新库。
- `purge` 还清理可确认归属的版本、备份、运行记录、日志、缓存、研究成果和方法副本。仅在确认当前目录内的 venv 专供本插件时可另加 `--environment` 清理已识别的环境文件。系统 Python、共享解释器、未知文件、链接目标、工作区原件和外部备份不处理。
- 核对预览后，在同一命令末尾加 `--apply --backup 'D:/Backup/dailyscreen-new.zip'`，指定目录外不存在的新文件。再次核对并输入目录名和 `DELETE`。省略 `--backup` 会明确提示无备份删除。工具逐项删除，不提供安全擦除。行情日包和成员要与来源清单匹配，导入原件要与库中记录及摘要匹配。未登记或校验不符的文件会保留，重置后启动也不会再自动删除未引用的原件。ZIP 含个人资料，请妥善保管。
- 中断后先保留原 ZIP，按原模式和环境选项重新预览，核对失败项后再继续。续作时新建的 ZIP 只含剩余文件。若文件变化或无法确认归属，不要绕过保护。若上次已删完运行记录，仅余中断标记，重试只移除标记，不再生成空备份。完成后按输出核对保留项，目录互斥文件 `worker.guard` 会保留。
- 恢复时保持停机，先在独立空目录解压可信 ZIP，核对主库 `PRAGMA quick_check` 和 `PRAGMA foreign_key_check`，检查 `imports/` 原件。用同版本插件指向隔离副本验证业务读回。不要覆盖正在使用的目录，也不要恢复旧的 pending、运行锁或指向旧路径的运行记录。

### 验证数据管理

如果「存储空间」显示「无法确认数据管理请求来源」，先核对插件包与页面是否都已更新到 core.141 或更高版本。DSH Desktop 0.3.0-rc.4 在主进程校验应用来源后，转发时移除 `Origin` 和 `Sec-Fetch-Site`。验收桌面端时要保留这一条件。设置页通过同源 JSON 请求携带专用请求头，服务端仍要求宿主认证本人。不要手动补写来源头或取消鉴权。

执行 `node scripts/pack.mjs` 后运行 `node scripts/verify-data-management.mjs`。脚本使用本地 03 校准样本副本、隔离 DSH Home、锁定版本 Web 和官方 Electron 内置宿主，核对共用目录、维护互斥、清理与卸载，最后清理测试副本。脚本不驱动桌面窗口。保有 core.139 安装包时，加 `--upgrade` 可在隔离 Home 的默认目录先演练旧包升级。

## 环境选择

日常开发与验收复用现有 Web 和官方 Electron 实例。涉及宿主接入的验证使用独立测试数据，写入前核对插件的实际 `dataDir`，临时改过的配置在验证结束后恢复。

只有场景确有验证必要，且在现有环境里难以控制或判断其影响时，才使用独立环境。可能需要隔离的场景包括验证安装器或宿主升级、注入会中断宿主的故障、复现影响范围不明的插件冲突。按实际需要隔离数据、浏览器状态、Profile 或宿主。需要启动隔离宿主时，优先复用已有的 `.local/dev-rework/`（Web）和 `.local/dev-desktop-rework/`（桌面宿主）。

<a id="开发环境先隔离"></a>

### 需要隔离时的启动边界

验证涉及 Electron 浏览器状态、窗口锁或诊断资料时，单独核对 `userData`。`DSH_HOME` 只替换 Harness Home。安装前确认实际 Home、Profile、userData 与端口。[官方开发方式](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/apps/desktop/README.md#develop)、[官方故障验证要求](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/apps/desktop/tests/README.md#fault-report-verification)。

涉及 Web 登录态、页面助手或 Cookie 冲突时，按需使用独立浏览器资料目录或测试上下文。同主机的 Cookie 跨端口共享。[Cookie 端口规则](https://www.rfc-editor.org/rfc/rfc6265.html#section-8.5)。

### 问财选股额度

问财免费选股每日 50 次，以测试账号页面显示为准。日常使用优先复用当前结果页。用 `pnpm run wencai:verify` 回归连接、分页、待提交交接和 TXT，测试浏览器只读本地夹具，消耗 0 次选股额度。

只在需要确认真实登录或结果页结构时做真实联测。每轮先看账号剩余额度，只发起一个能覆盖本轮目标的代表性问句。用同一结果核对分页、草稿和 TXT。遇到额度上限提示即停止真实联测，记录已通过的步骤与待复验项。

### 与日用实例并行的规则

窗口验收复用当前官方 Electron 实例的 `desktop` Profile，使用独立插件测试数据。改代码后重新打包，更新目标 Profile 的 DailyScreen 并刷新窗口。测试后恢复临时配置，按需停用插件。 [插件装载与更新](development.md#插件装载与更新)

- 日常验收只更新当前目标 Profile 的 DailyScreen 插件及本轮测试所需的配置。宿主版本继续按 `host-lock.json` 管理。
- Web 服务端口和 Desktop 调试端口检查占用后选择；端口冲突时停止本次测试启动或改用空闲端口，不能结束已有 DSH 来腾出端口。仅操作测试启动器记录的进程。
- 不得强杀日用桌面实例：宿主是 Electron 主进程的子进程，`Stop-Process -Name 'DeepSeek Harness' -Force` 或 `taskkill /PID <主进程> /T /F` 会连同宿主一起结束，窗口消失、当前回合中断，写崩溃报告的主进程也可能一并被杀。需要重启时用应用内入口；强杀、CDP 和渲染进程故障注入只在隔离实例或专用 fixture 上做（见[不强杀日用桌面实例](#不强杀日用桌面实例)）。
- 启动独立环境前核对目标目录和进程归属，保证隔离根与日用目录分开。插件禁用、CLI 移除及恢复命令限定在需要操作的 Home/Profile。
- Desktop 某些启动会注册系统 `dsh://` 默认处理程序，数据隔离无法隔离此关联。固定版在打包应用或 `DSH_DESKTOP_DEV_APP=1` 时调用系统注册；因此不能把直接运行官方开发启动器等同于完全不影响日用关联。会注册关联的桌面启动验收使用独立测试用户/环境，或先验证不改系统关联的启动方式；安装器和升级测试不得覆盖本机日用安装。[固定版注册条件](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/apps/desktop/src/main.ts#L1488)。
- 同机仍共享 CPU、内存、磁盘和网络；同一模型账号也可能共享额度及并发限制。开发配置默认关闭自动行情更新，按小样本显式验证真实网络功能，需要验证自动更新时再开启；重型构建/采集按实际资源安排。

需要隔离核对时，`pnpm run host:verify` 和 `pnpm run desktop:verify` 分别使用 Web CLI 与安装包内的桌面宿主入口，经隔离浏览器验证真实调用。`pnpm run core:verify` 用两个真实 Web Profile 核对共享 Core 生命周期、跨批导入、应答丢失后的待核对、独立筛选和原生协作归属。涉及原生会话和重启的组合用 `node scripts/isolated-host.mjs verify:restart`，它会临时复制模型配置与凭据到隔离 Profile 并在结束后恢复，和 `host:verify` 串行运行。官方 Electron 窗口的双端笔记和生命周期已验收，证据及其余原生场景见[总规格收工记录](../.scratch/2026-11-28-dsh-dual-host/spec.md#收工记录)。

首轮的隔离范围和窗口验证记录按对应工单查阅。工单 02 覆盖导入、归类、观察和返回位置，工单 04 记录当时版本的真实问财交接，工单 08 记录最终包的主流程、冷启动、恢复和仍待复核的桌面窗口子项。 [工单 02](../.scratch/2026-11-10-first-release/issues/02-import-classify-observe-notes.md) · [工单 04](../.scratch/2026-11-10-first-release/issues/04-wencai-code-handoff.md) · [工单 08](../.scratch/2026-11-10-first-release/issues/08-release-coexistence-and-recovery.md)

宿主与依赖按验证组合锁定，安装预构建包；不要用强制版本豁免掩盖不兼容。实际命令、包名与入口 id 见 `docs/development.md`。

<a id="不强杀日用桌面实例"></a>

### 不强杀日用桌面实例（2026-11-28）

桌面端的崩溃报告由 Electron 主进程在宿主退出时写，宿主本身是主进程的子进程。对日用实例执行 `Stop-Process -Name 'DeepSeek Harness' -Force`、`taskkill /PID <主进程> /T /F`，会连宿主和可能写报告的主进程一起结束：窗口消失、当前回合中断，现场通常没有可归因的报告。直接 `Stop-Process` 渲染进程只结束那一个渲染进程，界面会报“渲染进程已退出”，但同样不是真实崩溃，也只能当作注入手段在隔离环境里做。

- 2026-11-28 的窗口验收用上述命令重启日用桌面端（12:45、14:53、15:58），并用 `Stop-Process -Force` 结束渲染进程做 guest 故障注入（16:01、16:02）。15:58 的 `taskkill /T /F` 让窗口直接消失，需要手动重新打开应用，原会话以 `interrupted` 结束，下一轮从“继续”恢复。
- 当天唯一的报告是 12:45 的 `crash-2026-11-28T04-45-26-175Z-host.log`（位于 `%APPDATA%\@deepseek-ai\dsh-desktop\logs\`）：`dsh desktop host exited with 4294967295`。`4294967295` 即 `-1`，与 `Stop-Process -Force`/`Process.Kill()` 的退出码一致（本机用同一 API 复现），stderr 尾部是重复的 `model listing … loaded 2 model(s)` 噪声而不是堆栈。日志目录按文件名清理旧报告（当前版本保留最近 10 份）；留最近 2 份即可覆盖现场，当天只有这一份，说明没有其他致命失败；12:45 这次是主进程抢在结束前写出了报告，属于强杀而不是宿主缺陷。
- 归因时先核对是否被工具结束：没有崩溃报告、没有 Windows `Application Error`/WER 记录、主进程与宿主启动时间没有变化，就不能认定为宿主崩溃；反之，报告里出现 `-1` 这类退出码时，先查同一时段的强杀命令。
- 需要新包生效时用应用内重启；需要 CDP、强杀或渲染进程故障注入时用隔离实例（[启动边界](#需要隔离时的启动边界)、`.local/dev-desktop-rework/`）或专用 fixture。确需结束测试实例时逐个核对 PID，只用 `taskkill /PID <已确认的测试进程> /F`。

## 检查与测试分层

| 层次 | 检查内容 | 运行时机 |
| --- | --- | --- |
| 静态与打包 | TS 类型、Host/Client 构建、Python 导入；包内实际文件、共享依赖、宿主版本声明、插件 id/路由命名空间 | 对应改动后；交付前以实际 `.tgz` 复核 |
| 领域与协议 | 固定来源样本＋真实临时 SQLite，验证导入去重/确认、归类/观察、回执、复权/覆盖、监控规则与复盘；JSONL 关联、取消、断链与重启 | 只运行受改动影响的关键流程；协议不重抄全部领域测试 |
| 宿主接入 | Web 与真实 Desktop 的加载、会话关联、领域工具、页面/guest、启用/停用、恢复与普通 Session 不受影响 | 宿主、接线或生命周期变化后 |
| 真实业务验收 | 安装实际候选包后核对受影响的业务主流程，按需使用真实行情、问财或模型，记录版本、日期和结果 | 首次贯通、发布候选及相关回归后 |

固定样本验证与真实联网验证分别记录；没有网络、登录或模型条件时明确未覆盖。不给无关改动反复跑整套联网测试，也不以覆盖率数字代替关键流程。

### 按改动选择回归范围

| 这次改了什么 | 优先运行 | 需要补充的验证 |
| --- | --- | --- |
| 单个规则、排序、筛选或展示文案 | 对应文件，例如 `node --test tests/monitor-preferences.test.ts tests/monitoring-routes.test.ts` 或 `python -m unittest discover -s python/tests -p 'test_daily*.py'` | 改到界面行为再跑对应页面，两端都要验宿主接入 |
| 跨模块、共享契约或交付候选 | `pnpm run test:all`，包含构建、类型检查、Node 与 Python 全量测试 | 需要验安装产物时，另跑一次 `pnpm run pack:plugin` |
| 宿主接入、导入、归类、观察、笔记 | 打包后运行 `pnpm run verify:smoke`，两端并行 | 接口验证业务写入与回读，浏览器验证工作台、诊断调用和当前候选卡 |
| 归类、观察、笔记等页面操作与恢复 | 打包后直接运行 `pnpm run verify:workbench` | 两端覆盖列表与卡片切换、批量操作、丢响应后按原请求核对、编辑冲突与跨页回读。涉及 Web 原生会话引用或完整启停流程时另跑 `pnpm run host:verify` |
| 投研中枢、业务统计、研究成果 | 打包后运行 `pnpm run verify:stats`，两端并行 | 包括 CSV 导入、主区、会话右栏、可见图表和明细。有本地样本时追加方案、工坊、跟踪和跨页返回 |
| 插件打包与已启用插件覆盖升级 | 打包后运行 [`pnpm run verify:replace`](#覆盖升级验收) | 在 Web 和桌面内置宿主分别核对安装文件、运行版本与进程连续性 |
| 启停、共享 Core、升级恢复 | 停用重装用 `node scripts/isolated-host.mjs smoke --reinstall`，跨进程用 `pnpm run core:verify`，升级用 `pnpm run migration:verify` | 涉及原生窗口、guest 或会话时再用实际 Electron 窗口核对。问财连接与交接先用 `pnpm run wencai:verify` |

全量测试与双端验收分开运行。一次只对同一组隔离 Profile 启动一轮验收。命令依赖、数据目录和不安装 pytest 时的运行方式见[开发与打包](development.md)。

合并重复用例时，按风险保留判断依据。旧 Research 路由的 11 个拒绝用例与同源路由共享 HTTP 服务，协议注册和旧库迁移各自由对应测试保护。新研究成果的文件、方法和预览仍做页面验收。重放、版本冲突、停机收尾和恢复涉及写入可靠性，即使功能长期稳定也要保留。

验收脚本等待可验证的状态。工作台等可见入口和激活的页签，新会话等新的会话 ID。升级后核对目标版本、维护恢复和备份，再等榜单发布、补算空闲。比对操作前后的评估编号时，先确认基线读数稳定。这样可省掉每轮固定的十几秒启动等待，也能在机器较慢时给出具体失败环节。

### 覆盖升级验收

在 `.local/pkgs/` 保留 `dailyscreen-dsh-plugin-0.9.0-core.231.tgz` 和当前候选包。运行 `pnpm run verify:replace`，也可用环境变量 `DAILYSCREEN_REPLACE_FROM` 指定已有的旧包版本，例如 `0.9.0-core.230`。两端各用自己的隔离 Profile 和本轮数据目录，按需单跑 `pnpm run host:replace` 或 `pnpm run desktop:replace`。

[覆盖测试](../scripts/lib/replace-check.mjs)先通过 CLI 安装旧包，启动后打开旧版工作台。随后在同一宿主的插件管理器选择本地候选包，安装并立即启用。测试逐文件核对安装结果，再检查 `/dailyscreen/api/status` 的 `plugin.version` 已切换且宿主 PID 不变。中途不刷新页面、不停用插件、不重启宿主。Python 载荷相同时共享 Core 可继续沿用旧版本。

### 投研中枢回放和旧榜升级

- [样本读取](../python/tests/hub_sample.py)从本机 `.scratch/2026-12-26-secondary-screening/prototypes/investment-hub.html` 取 267 只证券的留存前复权收盘和成交量。开盘、最高和最低价用收盘填充，因子固定为 1，业务事件用独立夹具。复权变化、行情缺口和阶段边界另由 Python 测试覆盖。缺少原件时专项会说明跳过，不能把基础三榜检查计作真实样本回放。
- 用 `pnpm run test:all`，再执行 `pnpm run pack:plugin`。同包依次执行 `pnpm run verify:stats`、`pnpm run verify:workbench` 和 `pnpm run host:verify`。各轮结束再复用隔离 Profile。统计专项默认以两端各自的新目录回放。要留存页面截图，可在运行前设置 `DAILYSCREEN_MONITORING_EVIDENCE_DIR`，结束后清除。涉及原生会话时还须在官方 Electron 实际窗口验证引用、确认及回执。
- 统计复盘的[边界用例](../python/tests/test_plan_statistics.py)可用 `python -m pytest python/tests/test_plan_statistics.py -q` 单跑。五只证券核对严格小于、缺值、等额排序和双版本证据。双端统计专项用[自定义方案操作](../scripts/lib/performance-check.mjs)核对原发布、试调和分组，用[比较操作](../scripts/lib/comparison-check.mjs)核对交集、两类漏选和暂停方案的固定版本。12 月 23 日的缩量上限由 0.70 调为 0.80 后，当日全部符合由 8 只增至 11 只。[中枢操作](../scripts/lib/hub-check.mjs)另核对从业务分期进入同期方案和关联批次，再逐级返回原筛选。
- 从 schema 43 验收时，把 `dailyscreen-dsh-plugin-0.9.0-core.181.tgz` 与本次候选留在 `.local/pkgs/`。运行 `pnpm run migration:verify --plans`。脚本仅在隔离的旧包 Web 环境生成三榜、自定义榜、未启用规则、原发布、引用和回执。升级并重开后比对原身份、启停、参数、可读性及备份，不读取日用业务库。

## 排障归因与上游检索

DSH 本身仍在持续开发，宿主缺陷和版本回归也是排障对象。遇到启动失败、运行崩溃、异常行为或插件冲突时，结合干净宿主复现，同时核查本插件、插件组合、DSH 自身及运行环境。

按错误原文、模块/调用栈、操作系统和实际 DSH 版本检索官方 [Discussions](https://github.com/deepseek-ai/deepseek-harness/discussions) 与 [Issues](https://github.com/deepseek-ai/deepseek-harness/issues)，包括已关闭的问题；需要时核对关联提交与 [Releases](https://github.com/deepseek-ai/deepseek-harness/releases)。记录相关链接、适用版本、复现条件和已知修复/临时方案，区分讨论猜测与已合并修复。

上游建议先在隔离环境验证。若属于 DSH 缺陷，优先采用已验证的官方修复或必要的小范围兼容处理，保留本地复现与依据；宿主版本变更继续按锁定及兼容验证流程处理，保持日用环境不变。

### Windows 下 pnpm 12.3.4 安装崩溃（2026-11-17）

本机 npm 安装的 `dsh` 从 PATH 调用原生 `pnpm.exe` 12.3.4。DSH Profile 使用 `nodeLinker: hoisted`，安装或卸载会以 `0xC000001D` 退出。最小复现只需要一个空项目、同一个插件 tarball 和全新存储目录。原生 12.3.4 在 `hoisted` 下复现，在 `isolated` 下成功。官方桌面版随附的 pnpm 11.28.5 在同样的 `hoisted` 配置下成功。

两套隔离脚本优先通过锁定版本的官方桌面 CLI 执行 `plugin add/remove`，使用随附 pnpm 和原有 Profile 布局。Windows 上可从安装目录直接调用 `resources/runtime/cli/bin/dsh.cmd`。没有匹配版本的桌面安装时，Web 脚本使用 npm CLI 和 PATH 中的 pnpm。安装结束后核对依赖登记指向候选 tarball，并逐文件比对包内容。两端正式验证均通过，日志为 `.local/verify-host-022-official-install.log` 和 `.local/verify-desktop-022-official-install.log`。[官方随附 CLI 说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/apps/desktop/README.md#bundled-command-runtime)

同版本 [DSH #13492](https://github.com/deepseek-ai/deepseek-harness/discussions/13492) 记录的是更新后随附 pnpm 文件缺失。本机随附文件存在。上游 [pnpm #15362](https://github.com/pnpm/pnpm/issues/15362) 记录了 Windows 原生 pnpm 处理 DSH Profile 配置时另一种退出码。本机按上述最小复现和退出码归因。

## 插件共存与自身错误

从出现问题的实际组合入手，记录候选包、插件版本和配置顺序。仍无法归因且确需隔离复现时，用同一候选包逐步缩小组合，按需要比较干净 DSH、只装 DailyScreen 和加入相关第三方插件的状态。

- 自有入口 id、路由、CSS 和工具使用明确命名空间；不覆盖宿主核心行，不修改全局 React 实例、原生模型设置或其他插件配置。
- 领域工具限定已关联会话；面板错误尽量由自身视图的错误处理承接，单一来源/guest 失败只影响对应功能。
- 插件装配保持短小：Python、依赖和网络不可用时显示准备/失败状态；下载、解压、长计算离开 Host 主线程与数据库写事务。
- 异步后台工作、定时器和管道解析在所属操作处处理预期错误；登记停用清理，关闭定时器、监听器、guest 和受管子进程。启用→停用→再启用后，不应重复注册或留下旧 worker。

Host 插件仍与 DSH 共用进程。官方会将普通可选插件的部分加载错误保留为诊断，但未处理的异步拒绝或回调异常可以使整个 Host 退出；不能保证“插件错误绝不影响宿主”。不要安装进程级吞错处理器强行让未知状态继续运行。[官方失败矩阵](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/boot/app-boot/README.md#startup-and-reload-failures)。

## 按改动验证故障

会中断宿主、破坏数据或影响其他插件的故障注入使用独立测试环境，范围按上面的[环境选择](#环境选择)确定。停止进程时按本轮记录核对进程身份。渲染进程故障注入同样只在隔离宿主或专用 fixture 上进行，不要对日用窗口 `Stop-Process` 渲染进程——界面会出现“渲染进程已退出”，但那是注入结果，不是真实崩溃。

| 场景 | 应观察的结果 |
| --- | --- |
| Python 缺失、启动失败或 Core 中途退出 | 插件显示明确原因（`startup-budget`、`core-locked`、`core-unresponsive`、`storage-unavailable` 等）与下一步，普通 DSH 会话仍可用；已提交事实按原 `requestId` 查回执。原实例退出时本端只做一次有界自动重启，再失败停留在 `failed` 等用户重试。已握手但很快退出的实例也计入按目录与 Core 运行版本共享的失败预算，按实例 ID 去重；单条 TCP 连接断开而原实例仍持有锁并存活时不计入。 |
| 两个宿主同时启动或一端退出/崩溃 | 只有一端取得 OS 锁并发布连接记录，另一端连到同一实例；先退出的一端只关闭自己的连接，Core 与另一端的 PID/实例/已受理任务不变。最后一端离开并经过空闲等待后 Core 自行退出，连接记录与锁一起清理；空闲判定与进入收尾在同一临界区，刚完成握手的宿主不会被这一轮收尾断开。宿主不删除可能已被新实例发布的连接记录。 |
| Core 无响应或旧版 worker 仍持锁 | 状态区分 `core-unresponsive`（持有锁但无法握手）与 `core-locked`（未发布本机连接、可能是旧版插件）。维护入口发信号前重新核对实例 ID、PID、连接记录与锁记录，并用 hello 探针确认端口在但不回应握手；Core 已恢复响应就接回，端口已关闭/被拒或正在收尾时只报告原因、不终止。发完 `SIGTERM` 先等进程自行退出，仍在时重新核对身份并再探针；只有仍能建立 TCP 但不回应握手才补发 `SIGKILL`，已开始正常结算则不再强制终止。终止后进程仍在运行则保留记录并报 `terminate-failed`。锁未释放前不启动第二个写者。旧版插件场景先停用旧插件。 |
| 单条连接繁忙或收尾 | 繁忙回包在释放服务锁后才发送，出站队列满只关闭该连接，另一条连接仍能读写。结算总期限从进入收尾起算一次，最终清理不再追加一个完整期限。 |
| 数据源超时、断网或页面助手未连接 | 对应功能失败并提供下一步；已有事实及最后可用行情保留，其他业务仍可操作。 |
| 面板出错、反复切换/停用 guest | 检查其余界面仍可使用、错误可定位，资源及监听不持续累积。 |
| 导入或写入时中断、已提交后响应丢失 | 重启后事实和回执一致，重试不重复发布；未完成来源可按既有规则恢复。 |
| 已知测试插件加载失败或发生未处理异常 | 分别核对 Host 继续运行或按官方策略退出，保存原始错误；验证不依赖插件界面的恢复入口。 |
| 升级失败或出现 schema 不兼容 | 保留现场和备份；使用匹配的插件版本/数据恢复，不能仅换旧包就宣称已回滚。 |

导入恢复的当前证据（工单 02_1）：`python/tests/test_import_recovery.py` 用生产 worker 的 JSONL 入口在三个中断点各跑一遍——受理后首批落库前、批次之间、业务事实与回执已提交但响应未到达；中断由 `python/tests/support/crash_worker.py` 在进程内直接退出模拟，随后用**同一数据目录重启真实 worker**，按原 `requestId` 读回或续跑。用例覆盖上传暂存已正常清理（受理时已复制原件并删除暂存）、跨日重试沿用首次受理的北京时间导入日、批次与每日入选不重复、回执内容一致，以及单份原件被外部改写时只有该来源落 `rejected`/`source-corrupt`、另一份照常发布；同名同内容重新上传仍是 `replayed`。`host:verify` 与 `desktop:verify` 再用正式 HTTP 入口提交两份固定 CSV，并由真实浏览器完成选择/移除/提交/点开历史批次/进入候选队列。

工单 02_2 通过正式 HTTP 入口混合提交五个来源，再调用 `POST /retry` 重开同一数据目录并核对 worker PID 变化，随后按原批次、原导入日完成确认或重试，并读回逐股结果与回执。浏览器从文件选择器加入 XLSX，与文本和链接一起提交，并在提交和草稿保存已落库后模拟响应中断，核对原回执、工作区解锁以及独立待提交来源仍在。真实 worker 另核对原件被替换时拒绝确认与重试，以及链接原件恢复可读后回到待补录。

破坏宿主的场景使用独立测试 fixture，不给正式插件加公开“崩溃按钮”。实际假死不一定触发官方恢复对话框，也不保证有完整崩溃报告；需要宿主外部的停止与配置恢复路径。

### 工单 08 最终包组合与恢复证据（2026-11-22/23）

在独立 root/profile 与最终包 `0.7.0-knowledge.2`（91 文件，SHA-256 `1389E695…`）、宿主 `0.2.2-rc.5` 上实测，证据见[工单 08](../.scratch/2026-11-10-first-release/issues/08-release-coexistence-and-recovery.md) 与 `.local/acceptance/08/`：

- **共存矩阵**：Web 与桌面各三组（基础宿主 / 仅 DailyScreen / DailyScreen+dshmarket@1.73.21）共六组全部通过；dshmarket 与锁定宿主兼容，默认隐藏侧栏行时用其 `POST /dsh-market/sidebar-entry {"enabled":true}` 打开；分别停用任一插件不影响另一个。桌面宿主以 Node 模式直接启动时不带 Electron 壳的 telemetry 配置，stderr 会出现 `serviceVersion missing required value` 与 `2 entries did not activate`，空宿主同样出现，与插件无关。证据 `.local/acceptance/08/coexist/`。
- **可选插件同步加载失败**：一次性 fixture 在 `apply()` 同步抛错，宿主仍正常启动并打印 Web 地址，stderr 给出 `dsh: warning: 1 entry did not activate` 与该 bundle 的堆栈；DailyScreen 的 status/真实调用/回执/客户端半体仍可用，普通原生界面仍在。没有生成 `$DSH_HOME/logs/startup-*.log`。归因为宿主 documented best-effort 策略（[Discussion #2463](https://github.com/deepseek-ai/deepseek-harness/discussions/2463)、[consumer-owned startup strictness](https://github.com/deepseek-ai/deepseek-harness/blob/8bd073392eef6f54e921a093b95076248eb08cbb/.agents/notes/implemented/architecture/2026-09-09-consumer-owned-startup-strictness.zh.md)）。
- **插件致命异常**：fixture 在 `apply()` 返回后的分离定时器里抛未捕获异常，宿主约 8.3s 后 exit 1、不打印 Web 地址，stderr 为 `dsh: fatal uncaught exception: …`，无残留进程；与可选加载失败分开归因。
- **宿主外部离线移除**：宿主退出后用官方桌面 CLI（隔离 Home）执行 `plugin list`（600ms）→ `remove ds08-broken-plugin`（676ms）/ `remove ds08-fatal-plugin`（692ms）→ 重启干净启动；再 `remove dailyscreen-plugin`（758ms）后重启，`/dailyscreen/api/status` 404、原生 GUI 正常、无残留进程。恢复阶段总耗时约 23s。
- **重装已知可用包**：`plugin add` 最终包退出 0（882ms），解包 91/91 文件与安装目录逐字节一致；启动到 status 401、登录后 200、worker ready、真实调用 committed→replayed、回执读回；停用/启用往返通过。数据目录前后同一份。
- **真实强杀宿主**：按命令行归属只 `taskkill /PID <host> /F`；worker 在 1ms 内退出、无残留，`worker.lock` 留陈旧 JSON（pid 不再存活，OS 锁已释放）；重启后首次真实调用直接成功（无 `data-dir-busy`），新 worker ready 约 7.3s。
- **桌面宿主进程故障恢复（补验）**：用官方 Electron 安装包内的 `dsh-desktop-host/lib/index.js` 入口和独立 Home/profile 启动桌面宿主；安装一个在 `apply()` 返回后由分离定时器抛未捕获异常的一次性 fixture 后，宿主 exit 1、不监听端口、stderr 为 `dsh: fatal uncaught exception`。宿主已退出时，用同一安装包自带的桌面 CLI 离线 `plugin list` → `remove ds08-desktop-fatal-plugin` → `remove dailyscreen-plugin`；随后桌面宿主干净启动，`/dailyscreen/api/status` 404、GUI 可访问；`plugin add` 重装最终包 91/91 文件一致，重启后无会话 401、登录后 200、`smoke.echo` committed/replayed、worker ready、客户端半体可访问；50 项检查全部通过。日用 `~/.dsh/dailyscreen` 库前后 SHA-256 不变。该证据覆盖的是 **desktop host 进程**，不是 Electron 恢复对话框/应用整体重启。详见 [`desktop-host-recovery.json`](../.local/acceptance/08/recovery/desktop-host/desktop-host-recovery.json)。
- **备份与读回**：桌面测试数据用 SQLite backup API 取一致副本（798,720 B，`integrity_check=ok`，逻辑内容摘要与源库一致）并复制 `snapshots/`、`artifacts/`、`imports/` 4 个业务文件（124,947 B），排除 553,741,941 B 的 `market-cache/`；改名原目录模拟丢失后恢复到新目录，以同版本插件冷启动逐字段读回 18 组业务事实（diff=0），清理临时备份并把原目录还原（主库 SHA-256 与冷启动前一致）；共 124 项检查通过，安装 1.379s、冷启动+读回+备份 5.364s、恢复 4.873s。Web 端同样演练：备份 6 个文件 915,920 B（DB 802,816 B，schema 16）→ 改名 → 副本恢复冷启动读回批次/候选/笔记/固定输入 241 根/成果 v1+v2/方法采用/续谈引用一致 → 清理并复位原目录。详见 `.local/acceptance/08/desktop/readback-backup.json` 与 `.local/acceptance/08/backup/backup-report.json`。注意：`~/.dsh/dailyscreen/venv` 在本机带 Low 完整性标签，从它启动的解释器只能写 Low 标签目录；恢复目录在 D: 盘（Medium）时改用另一份同版本 3.14.6 venv，业务读回不受影响。
- **归因与上游**：本机 pnpm 12.3.4 + Windows `hoisted` 的安装崩溃用官方随附 pnpm 11.28.5 绕过（官方提交 d9f6afeb）；`plugin remove` 残留与桌面恢复边界仍是上游开放问题（[#913](https://github.com/deepseek-ai/deepseek-harness/discussions/913)、[#917](https://github.com/deepseek-ai/deepseek-harness/discussions/917)、[#9658](https://github.com/deepseek-ai/deepseek-harness/discussions/9658)）；其余检索与逐条判断见 `.local/acceptance/08/upstream.md`。
- **未覆盖**：桌面宿主进程的故障恢复已补验，但 Electron 恢复对话框的实际点击、宿主假死（不是退出）、Electron 应用整体重启、Electron 渲染进程/userData/单实例锁、真实模型在隔离桌面宿主的对话（隔离 profile 无凭据）、自动补取跨 16:30–22:30 墙钟与来源/worker 失败注入（隔离验收 `marketAuto=false`，只在单股真实更新上验证成功路径）、桌面窗口内共享知识/方法创建与采用、比较版本点击、动态方法 Skill 模型侧加载、窗口问财重复登录、磁盘级损坏注入。官方 Electron 窗口验收后段出现 Chromium UIA 内容树塌缩（仅窗口按钮），改为截图+坐标真实点击完成；属宿主可访问性状态，不是插件错误。桌面窗口本轮复核时 Windows 会话自动锁屏，未能补点问财 guest、比较与采用，因此这些项继续保留为未验证。

## 出问题时怎样恢复

先记录版本、最近改动和日志，确定正在操作的 Home/Profile。先恢复宿主启动，再定位冲突、修复并验证插件，最后重新启用。按[环境选择](#环境选择)决定验证位置，保留原数据库和 DSH Home。

### 宿主仍可打开

在原生 Plugins 页面禁用 DailyScreen 或最近变更的 bundle，按页面提示重启。恢复后先根据现有日志和配置查找冲突来源。确需隔离复现时，使用相同包和相关配置重现问题。[官方管理行为](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/boot/plugin-manager/README.md#use-this-package)。

### Desktop 已启动失败或发生致命错误

先通过原生恢复对话框取得诊断报告，然后选择“禁用第三方插件、备份 Profile 补丁并重启”。该操作由桌面壳执行，Host 不必成功启动；它会影响该 Profile 的全部第三方 bundle，并备份 Profile 补丁，保留安装包。Home 级补丁不受此操作修改。[官方恢复说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/apps/desktop/docs/diagnostics/README.md#recover-from-a-failure)。

若没有对话框或程序假死，先从托盘完全退出；仍无法退出时，只结束已确认的故障测试实例及其子进程。再使用该 Desktop 安装自带的 `dsh` 命令，离线移除有问题的包后重开。不能只关闭窗口，因为窗口关闭可能仅隐藏到托盘。

下面是官方命令形状，`YOUR_PLUGIN_PACKAGE` 必须换成插件实际 `package.json.name`。执行前确认 CLI 来自目标 Desktop 安装、版本匹配、目标 Home 正确且 Desktop 已完全退出；npm 安装的 CLI 不能代替它管理保留的 `desktop` Profile。

```powershell
dsh --version
dsh plugin --profile desktop list
dsh plugin --profile desktop remove YOUR_PLUGIN_PACKAGE
```

[Desktop 自带 CLI 的适用范围](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/apps/desktop/README.md#bundled-command-runtime)。工单 08 已在**隔离** root/profile 上用官方桌面 CLI 实测 `list`/`remove`/`add`，并补验了官方 `dsh-desktop-host` 入口的故障→离线移除→干净启动→重装（未对日用 `desktop` Profile 执行移除）；日常恢复仍按上面的命令形状与边界执行。

### Web 无法启动，或恢复后仍失败

保存启动终端 stderr 及其指出的诊断文件，在确认目标 Home/Profile 后使用实际 Profile 名检查配置、移除问题包。下例针对 `web`；自定义 Profile 应替换名称，不能顺手重置日用配置。

```powershell
dsh --profile web --dump-config
dsh plugin --profile web remove YOUR_PLUGIN_PACKAGE
```

`--dump-config` 不启动插件，用于定位生效层；`--dump-config-schema` 会导入模块，不作为同等的离线恢复入口。移除包由官方 CLI 处理，不要求原 Web 页面可用。[CLI 契约](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/apps/cli/README.md)、[移除包](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/docs/user/develop/basic/publish.md#install-into-a-profile)。

配置语法本身损坏时，先备份并检查错误指出的 Profile/Home 补丁，恢复已知可用内容；YAML 中不用的补丁层写 `[]`，不要改成空文件。Home 级补丁晚于 Profile 应用，所以 Desktop 的 Profile 恢复不一定消除该层的问题。若是 `EADDRINUSE`，先核对端口与所属实例，不能据此认定插件损坏。[配置层与恢复边界](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/boot/app-boot/README.md#profiles)。

## 候选包回退与恢复验收

保留最后一个验收通过的插件包、锁定宿主版本和匹配配置。改变 Profile 前备份其 manifest、锁文件和补丁。改变数据库 schema 前取得一致数据库备份，并保存恢复所需的导入原件；Research 已退役，旧 `snapshots/`、`artifacts/` 与旧库表按历史资料保留，备份时一并复制，恢复不依赖旧运行时。DSH 工作区文件按其实际目录保管。运行中的数据库通过 SQLite backup API 取副本。停机复制先确认写入进程已退出，并完整保留数据库及必要 WAL 文件。

Core 成功切换并恢复接单后，保留最近 3 份有清单的自动切换备份及本次维护引用的备份。首次迁移和手工备份单独保留。版本目录保留当前版本及两个旧版本，优先保留实际交班来源，其余按准备时间选取。新准备的候选、未登记的目录和失败恢复现场不参与本轮清理。跨 schema 回退仍需匹配备份。需要长期保留的恢复点请另行归档。

旧桌面验收实例退役后，升级验收脚本从 `.local/acceptance/05/desktop-baseline/` 读取首轮基线。保留数据库、原件、快照和成果至该升级用例退役，复跑前核对基线。行情缓存不随基线复制。

软件版本回退不自动等于数据回退。旧版不能读新 schema 时，使用匹配版本与升级前副本验证恢复；保留失败现场与新产生的数据，不默认丢弃它们。宿主配置恢复和插件业务数据恢复分别核对。

后续候选包在 Web 与官方 Electron 各验证一次受影响的组合流程，复用各功能工单已留存的证据。改动涉及安装、迁移或恢复时，按范围补验启用停用、worker 收尾、冷启动读回及必要的备份恢复。记录包摘要、路径、命令、结果和未覆盖项。 [后续工单 05](../.scratch/2026-11-25-monitoring-and-native-workbench/issues/05-research-retirement-and-release-verification.md)

### 运行版本切换与旧包迁移（工单 03）

数据目录运行版本由 `core-runtime.json` 的 `current` 决定，插件包只把候选准备成 `<数据目录>/versions/<版本>/`。插件加载时自动检查升级。仅在自动升级完成后 Core 运行失败时，「运行与诊断」可确认回退上一次自动升级。宿主在 `POST /dailyscreen/api/maintenance/rollback` 复核运行状态和上一版本，重连失败时中止回退。不要手改记录文件。相关自动化：

新版连接凭据在当前用户运行目录。滚动更新时先在两个 Profile 安装能读取用户运行凭据的新包，再由宿主自动升级 Core。迁移前的受管 stdio 包必须两端停用并等旧 worker 释放数据目录。上线顺序、恢复条件和实测结果见[发布候选](../.scratch/2026-11-28-dsh-dual-host/release-03.md#发布候选)。

已用隔离目录预装过 `0.9.0-core.9` 时，先停用两端旧候选并等待旧 Core 退出。改用目标候选（当前 `0.9.0-core.14`）单端准备并完成维护切换，确认运行版本后再启用另一端——`core.9` 与 `core.10` 及之后的候选运行记录锁格式不同。日用旧受管 stdio 包仍按下方迁移验收路径切换。

- `tests/run-versions.test.ts`：候选复制完整性、内容摘要、自检失败不留半成品、按维护阶段选择启动版本、缺失解释器拒绝、两端目录配置主张与确认。
- `tests/runtime-record.test.ts` 核对宿主和 Python 从两个方向争用同一把运行记录锁时等待成功、两边正常退出且记录完整。覆盖并发准备同名候选、目标目录失效和首次迁移启动计划。
- `tests/core-capability.test.ts`：协议交集最高项、协议不相交带可用协议、缺必需能力列出缺口、只缺可选能力仍可连接与办理业务（用 `DAILYSCREEN_CORE_PROTOCOLS` / `DAILYSCREEN_CORE_CAPABILITIES` 收缩隔离 Core）。
- `tests/maintenance-switch.test.ts`：真实 Python Core 完成 `A → B` 切换、冻结期间写入被拒、备份目录保留、切换后读回切换前回执、删除首启动端插件包并杀掉 Core 后仍从版本目录重启；交班后目标目录缺失时登记失败并回到原版本；目录配置不一致时拒绝启动。
- `python/tests/test_maintenance.py`：冻结/备份/交班/恢复接单边界、冻结后未交班回原版本、候选自检失败恢复匹配备份、备份后数据库内容变化时拒绝自动恢复、自检不改数据库字节、维护模式不清理暂存。
- `python/tests/test_upgrade_recovery.py` 覆盖首次迁移续跑、已提交 schema 迁移但摘要未落盘时重建检查点、自检失败后回退、WAL 改名失败时放回原库、晚到连接核验、冻结写入边界和中止后的后台消费者恢复。
- `python/tests/test_negotiation.py`：线上握手帧的协议选择、维护状态返回宿主声明协议集合、`protocol-mismatch` / `capability-missing` 的 `details` 形状。
- `node scripts/migration-verify.mjs verify-desktop` 用官方安装包内的 Electron 宿主作为旧端与维护发起端，另一端用 Web CLI。两端用同一份隔离旧库副本复用迁移断言。证据标明宿主组合，Electron 应用窗口的点击与托盘行为另行验收。

按 `core:verify` 或 `host:verify` 起真实宿主后，核对 `core-runtime.json` 的 `current` 与 `versions`、`backups/<switch-*>/backup.json` 和 `core.log` 的维护阶段。`pnpm run migration:verify` 仅从日用旧包和一致旧库副本取输入，在 `.local/dev-migration-03/` 的独立 Home/Profile 验证旧 worker 占用、原件和历史保留、候选准备、跨版本契约、切换自检、接单后故障恢复及首端卸载。`verify-desktop` 为同一组场景替换发起端宿主。官方应用窗口的迁移与维护入口已补验，见[工单 03 收工复验](../.scratch/2026-11-28-dsh-dual-host/issues/03-upgrade-and-recover-core.md#收工复验)。故障注入限定在隔离宿主和数据目录。

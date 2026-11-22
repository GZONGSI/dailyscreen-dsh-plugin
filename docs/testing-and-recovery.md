# 开发验证与宿主故障恢复

更新：2026-11-19。适用[宿主锁](../host-lock.json)所列版本的官方 DSH Web 与 Electron Desktop。首轮骨架已通过两端隔离加载核对，命令和窗口验收边界见 [开发说明](development.md)。

## 环境选择

日常开发与验收复用现有 Web 和官方 Electron 实例。涉及宿主接入的验证使用独立测试数据，写入前核对插件的实际 `dataDir`，临时改过的配置在验证结束后恢复。

只有场景确有验证必要，且在现有环境里难以控制或判断其影响时，才使用独立环境。可能需要隔离的场景包括验证安装器或宿主升级、注入会中断宿主的故障、复现影响范围不明的插件冲突。按实际需要隔离数据、浏览器状态、Profile 或宿主。需要启动隔离宿主时，优先复用已有的 `.local/dev-rework/`（Web）和 `.local/dev-desktop-rework/`（桌面宿主）。

<a id="开发环境先隔离"></a>

### 需要隔离时的启动边界

验证涉及 Electron 浏览器状态、窗口锁或诊断资料时，单独核对 `userData`。`DSH_HOME` 只替换 Harness Home。安装前确认实际 Home、Profile、userData 与端口。[官方开发方式](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/apps/desktop/README.md#develop)、[官方故障验证要求](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/apps/desktop/tests/README.md#fault-report-verification)。

涉及 Web 登录态、页面助手或 Cookie 冲突时，按需使用独立浏览器资料目录或测试上下文。同主机的 Cookie 跨端口共享。[Cookie 端口规则](https://www.rfc-editor.org/rfc/rfc6265.html#section-8.5)。

### 问财选股额度

问财免费选股每日 50 次，以测试账号页面显示为准。日常使用优先复用当前结果页。用 `pnpm run wencai:verify` 回归连接、分页、草稿和 TXT，测试浏览器只读本地夹具，消耗 0 次选股额度。

只在需要确认真实登录或结果页结构时做真实联测。每轮先看账号剩余额度，只发起一个能覆盖本轮目标的代表性问句。用同一结果核对分页、草稿和 TXT。遇到额度上限提示即停止真实联测，记录已通过的步骤与待复验项。

### 与日用实例并行的规则

工单 01 起，插件**保留安装在当前 Electron 实例的 `desktop` Profile**，窗口验收直接用这个实例。改代码后重新打包、原位更新并刷新窗口。测试后按需停用，保留安装与日用数据。操作范围限于 DailyScreen 的安装、停用与窗口验收。详细步骤见[开发说明](development.md#在当前实例上开发与验收插件常驻安装)。

- 日常验收只更新当前目标 Profile 的 DailyScreen 插件及本轮测试所需的配置。宿主版本继续按 `host-lock.json` 管理。
- Web 服务端口和 Desktop 调试端口检查占用后选择；端口冲突时停止本次测试启动或改用空闲端口，不能结束已有 DSH 来腾出端口。仅操作测试启动器记录的进程。
- 启动独立环境前核对目标目录和进程归属，保证隔离根与日用目录分开。插件禁用、CLI 移除及恢复命令限定在需要操作的 Home/Profile。
- Desktop 某些启动会注册系统 `dsh://` 默认处理程序，数据隔离无法隔离此关联。固定版在打包应用或 `DSH_DESKTOP_DEV_APP=1` 时调用系统注册；因此不能把直接运行官方开发启动器等同于完全不影响日用关联。会注册关联的桌面启动验收使用独立测试用户/环境，或先验证不改系统关联的启动方式；安装器和升级测试不得覆盖本机日用安装。[固定版注册条件](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/apps/desktop/src/main.ts#L1488)。
- 同机仍共享 CPU、内存、磁盘和网络；同一模型账号也可能共享额度及并发限制。开发配置默认关闭自动行情更新，按小样本显式验证真实网络功能，需要验证自动更新时再开启；重型构建/采集按实际资源安排。

需要隔离核对时，`pnpm run host:verify` 使用独立 Web 宿主、临时端口和 headless Edge/Chrome，在本轮独立浏览器资料目录中打开工作台并核对实际调用。`pnpm run desktop:verify` 使用安装包内的桌面宿主入口，也用独立浏览器打开该宿主提供的页面，检查工作台和真实调用。两端都核对宿主会话对写入和回执读取的限制、登录后实际调用、进程归属与退出收尾，桌面另核对协议关联。Electron 窗口验收在当前实例进行。

用户已确认豁免独立 Electron 窗口、`userData` 与单实例锁隔离、多用户或干净机器安装、Electron 主进程的更新与退出检查，以及隔离浏览器逐页交互。实际 Web 和桌面窗口按各工单验收代表性流程。实测背景与操作步骤见[开发说明](development.md)。

2026-11-16 在日用 Electron 实例上完整做过一次窗口级验收（工单 02_1）：安装、面板与真实调用、两份固定 CSV 的提交与批次明细、候选队列，以及停用→重新启用的即时变化（侧栏条目、路由 401 ↔ 404、worker 退出并撤掉 `worker.lock`）。记录见[开发说明](development.md#在当前实例上开发与验收插件常驻安装)。仍未覆盖中断后的「未完成的提交」界面和 Electron 主进程侧的更新/退出检查。工单 02_2 已在两端隔离环境通过官方安装并用真实浏览器核对业务流程，日用窗口的确认、补录和草稿由 02/08 汇总验收。

2026-11-18 的工单 02 总验收继续在当前 Electron 窗口上做了一次：同一份 38 行问财样本完成导入、候选 600000 的暂不关注与回看、重新归类、加入两个观察组、笔记、窗口页内查找读回，并刷新页面和 `POST /retry` 重启 Core worker 后恢复观察组/排序/当前证券。截图与记录见工单 02。同一窗口内还完成了链接批次补录、草稿保存/明确提交，以及 800×1000 窄面板的列表/详情往返（详情有「返回观察列表」，返回后列表恢复当前组、代码排序和当前证券）；02_2 的真实歧义 XLSX 已在隔离 Web 界面用深交所官方 A 股列表完成。完整宿主重启和 Electron 主进程更新/退出仍按原豁免/未覆盖记录。

复审后（同日）补做了 `dataDir` 隔离：临时在 `desktop` Profile 的 `cordis.patch.yml` 给 `dailyscreen` 行加 `dataDir`/`python`，HMR 生效后用当前窗口的原生「打开」对话框重新导入同一 38 行样本，完成归类、回看、加入默认观察组、笔记、查找、刷新恢复，并在 801×1000 窄面板用顶部查找打开详情再返回，核对同组、同排序、当前 600000 和 40px 滚动位置；完成后已还原补丁并切回日用数据目录。完整宿主重启仍留给 08。证据见 `.local/acceptance/electron-r2-report.json` 与 `electron-r2-narrow-*.png`。

2026-11-20 工单 04 问财交接在两端做了实测。Web 用 `pnpm run wencai:verify` 启动隔离 Web 宿主与独立 headless Edge（加载页面助手），从 Lite 运行目录读取已保存的问财登录态（只读、不打印 Cookie），真实读取 `股价大于500元`（1 页）与 `股价大于100元`（3 页）并核对声明总数、传入导入草稿、下载 TXT；另起一个未装助手的浏览器核对未连接状态。Desktop 在当前官方 Electron 窗口用 UI Automation 核对自有租约 guest 的创建、重新检查登录、真实单页与多页读取（`股价大于500元` 7 只、`股价大于100元` 124 只/3 页）、传入导入草稿、TXT 原生保存与取消、切页签释放并重建（页面显示“第 2 次创建”），以及停用后侧栏与 `/dailyscreen/api/status` 消失（404）、重新启用后分区登录态仍在（结果页直接可读）。真实登录由用户在当前窗口的受管页面完成一次；Web 的登录态来自已保存会话而不是重新输入密码。桌面这一轮没有使用独立 `dataDir`：交接向日用草稿追加了 7 个代码（修订 2，10 行），验收后已将草稿恢复为原 3 行（修订 3）；guest 分区登录态只保留到应用进程退出。独立 `dataDir` 下的桌面窗口复验、完整宿主重启与保存对话框之外的宿主恢复留给 08。

宿主与依赖按验证组合锁定，安装预构建包；不要用强制版本豁免掩盖不兼容。实际命令、包名与入口 id 见 `docs/development.md`。

## 检查与测试分层

| 层次 | 检查内容 | 运行时机 |
| --- | --- | --- |
| 静态与打包 | TS 类型、Host/Client 构建、Python 导入；包内实际文件、共享依赖、宿主版本声明、插件 id/路由命名空间 | 对应改动后；交付前以实际 `.tgz` 复核 |
| 领域与协议 | 固定来源样本＋真实临时 SQLite，验证导入去重/确认、归类/观察、回执、复权/覆盖、知识与成果版本；JSONL 关联、取消、断链与重启 | 只运行受改动影响的关键流程；协议不重抄全部领域测试 |
| 宿主接入 | Web 与真实 Desktop 的加载、会话关联、领域工具、页面/guest、启用/停用、恢复与普通 Session 不受影响 | 宿主、接线或生命周期变化后 |
| 真实业务验收 | 实际包安装后完成首轮主流程，另做少量真实行情/问财/模型验证，记录版本、日期及结果 | 首次贯通、发布候选及相关回归后 |

固定样本验证与真实联网验证分别记录；没有网络、登录或模型条件时明确未覆盖。不给无关改动反复跑整套联网测试，也不以覆盖率数字代替关键流程。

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

## 首轮必须验证的故障

会中断宿主、破坏数据或影响其他插件的故障注入使用独立测试环境，范围按上面的[环境选择](#环境选择)确定。停止进程时按本轮记录核对进程身份。

| 场景 | 应观察的结果 |
| --- | --- |
| Python 缺失、启动失败或 worker 中途退出 | 插件显示明确原因，普通 DSH 会话仍可用；确认旧 worker 退出后才重试，结果未知的写入按原请求查回执 |
| 数据源超时、断网或页面助手未连接 | 对应功能失败并提供下一步；已有事实及最后可用行情保留，其他业务仍可操作 |
| 面板出错、反复切换/停用 guest | 检查其余界面仍可使用、错误可定位，资源及监听不持续累积 |
| 导入或写入时中断、已提交后响应丢失 | 重启后事实和回执一致，重试不重复发布；未完成来源可按既有规则恢复 |
| 已知测试插件加载失败或发生未处理异常 | 分别核对 Host 继续运行或按官方策略退出，保存原始错误；验证不依赖插件界面的恢复入口 |
| 升级失败或出现 schema 不兼容 | 保留现场和备份；使用匹配的插件版本/数据恢复，不能仅换旧包就宣称已回滚 |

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

## 回退与首轮完成条件

保留最后一个验收通过的插件包、锁定宿主版本和匹配配置。改变 Profile 前备份其 manifest、锁文件和补丁；改变数据库 schema 前取得一致数据库备份，并保存对应的固定输入/成果文件。运行中数据库使用 SQLite backup API；停机复制须先确认全部写入进程已退出，并完整保留数据库及必要 WAL 文件。

软件版本回退不自动等于数据回退。旧版不能读新 schema 时，使用匹配版本与升级前副本验证恢复；保留失败现场与新产生的数据，不默认丢弃它们。宿主配置恢复和插件业务数据恢复分别核对。

首轮除了正常业务链，还要在两端证明：能定位一次插件错误、禁用/移除后让 DSH 恢复启动、重新安装已知可用包，以及从独立备份读回业务事实与成果。记录实际使用的恢复路径、包名、目录、命令、结果与未覆盖项。只保留必要的本地日志、错误栈和版本信息，不另建监控服务、自动修复平台或全市场插件兼容实验室。

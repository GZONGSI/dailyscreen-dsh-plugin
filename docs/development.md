# 开发入口与验收

日常开发和验收复用现有 DSH Web 与官方 Electron 实例。先按改动运行相关的构建与测试，涉及宿主接入时再在两端核对受影响的流程。验收写入使用独立的插件 `dataDir`，临时切换后恢复原配置。只有必须验证的场景在现有环境中影响难以控制或判断时，才使用隔离宿主。环境选择见[测试与恢复](testing-and-recovery.md#环境选择)，本地产物的保留与清理见 [`.local` 治理规则](local-artifacts.md)。

DSH 宿主升级后的适配与例行验收统一记在[常驻工单：DSH 升级适配](../.scratch/dsh-upgrade-adaptation/ticket.md)；每个宿主版本只在该工单追加记录，不另建按版本命名的工单。

## DSH 0.4.0-rc.1 适配（2026-12-27）

官方 Web CLI 与 Electron 内置宿主均已从 `0.3.0-rc.4` 升至 [`0.4.0-rc.1`](../host-lock.json)。从 `0.9.0-core.210` 起，`dsh.engines.dsh` 要求 `>=0.4.0-rc.1`。旧版宿主使用字符串参数，RC1 的 [Workspace Files](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/docs/upgrade-guide/v0.4.0-alpha.2/explicit-hostid-workspace-files/guide.zh.md) 要求带绝对路径的对象。两端使用同一候选包，无版本豁免。

会话右栏根据当前会话的原始本机工作目录列出和预览 `dailyscreen/outcomes/` 下的成果，与 Host 的读写目录一致。项目 Skill 沿用其绝对路径。插件内部编辑和收录仍使用相对路径，保留原有版本检查和写入权限。Cordis 关联服务改用 `remote:workspaceFiles`、`remote:skills`。隔离验收脚本兼容工作区存储 v2 和 v3，只切换默认环境的主目录。

| 项目 | 当前基线 |
| --- | --- |
| 环境 | Node 26.13.1、pnpm 12.3.4、Python 3.14.6。桌面随附 Node 24.22.3、pnpm 11.28.5。 |
| 候选包 | `dailyscreen-dsh-plugin-0.9.0-core.210.tgz`，125 个文件，1,394,462 B，SHA-256 `09a0e040962c2de4d6ccdd840d0afee7bbc5396121461b2b6212b891a26fbf60`。 |
| 全量回归 | `pnpm run test:all` 复跑通过，类型检查、Node 511 项、Python 772 项和 344 个子测试通过。 |
| 双端验收 | 两端隔离安装逐文件核对通过。每端接入 9/9、候选业务 24/24、研究成果文件 8/8，`pnpm run verify:stats` 通过。桌面端使用官方 Electron 内置宿主的 Node 模式，未重跑原生窗口。详见[适配报告](../.local/acceptance/2026-12-27-rc1-adapt/report.md)。 |

## 投研中枢与 schema 44

候选 `0.9.0-core.184` 沿用 DSH 公共插件接口和独立 Core。入口与升级见 [README](../README.md#投研中枢)，方案、规则和指标的边界见[架构](architecture.md#方案评估持续跟踪与历史)。修改发布、跟踪、定义或协作契约后先执行全量回归，再打包做双端核对。跨 core.181 的升级另用 `pnpm run migration:verify --plans`。

## 规则榜单日历补齐（2026-12-25）

`0.9.0-core.147` 沿用 schema 40 和算法版本 2。业务统计、研究成果和规则榜单共用顶部日期控件，各自保留选择。榜单按日展示，规则统计支持区间。升级验收使用未预填历史日历的旧库副本，覆盖正常补齐、断网重试、更正发布与重启回读。详见[工单 02](../.scratch/2026-12-23-monitoring-redesign/issues/02-parameters-and-history.md)。

## 规则榜单首次交付候选（2026-12-24）

`0.9.0-core.145` 沿用 schema 40。从 core.144 更新会按算法版本 2 重核已发布交易日，旧发布可按原身份查阅。由 core.143 升级时，先用来源 Core 确认在途任务并备份，再由新 Core 迁移。升级前的回算只供试算。见[规则设计](adr/0009-rule-creation-and-evaluation.md)和[双端升级验收记录](../.scratch/2026-12-23-monitoring-redesign/issues/04-migration-and-first-delivery.md)。

下文 11 月的监控和周期复盘记录、`scripts/calibrate-monitoring.py` 与 `scripts/lib/release-check.mjs` 中的旧接口场景只适用于历史版本。当前入口为「投研中枢」下的选股监控、策略工坊、统计复盘和研究成果。

## 历史发布基线（2026-12-18）

| 项 | 2026-12-18 发布时 |
| --- | --- |
| DSH | [host-lock.json](../host-lock.json) 锁定官方 Web CLI 与 Electron 内置宿主为 `0.3.0-rc.4`。2026-12-18 按用户授权从 `0.3.0-rc.3` 调整到本机已安装的 rc.4；`.113` 在隔离 Web 与官方 Electron 内置宿主分别通过 24 项业务链、9 项主区/会话右栏接入烟测和 14 项归类完成页实界面探针，证据在 `.local/acceptance/2026-12-18-v113-release/`；适配过程见 [rc.4 适配报告](../.local/acceptance/2026-12-18-rc4-adapt/report.md)。官方 Electron 原生可见窗口本轮未重跑，见下。 |
| Node / pnpm | 26.13.1 / 12.3.4（插件构建允许 `^22.19.0 \|\| >=24.0.0`）；官方桌面 rc.4 随附运行时 Node 24.22.3 / pnpm 11.28.5 |
| Python | 3.14.6（最低 3.11，需要 `sqlite3` 与 WAL） |
| 插件包 | `0.9.0-core.113`，91 文件，1,177,879 B，SHA-256 `93BB5024D81B2BEE9A257B0E422E231DFE8A2934C274778ED71F5B04BFDA2DAA`，SQLite schema v32。npm 包名与插件 id 统一为 `dailyscreen-dsh-plugin`（与仓库一致），旧包 `dailyscreen-plugin` 标记弃用；包含已完成候选队列首次进入卡片页默认显示归类结果页、LF 检出与打包前 CRLF 拦截，以及此前归类完成页、卡片单股归类同事务标记下一只已查看等改动。通过 npm `dailyscreen-dsh-plugin` 与 GitHub Release `v0.9.113` 发布。 |
| 测试 | 492 项 Node、632 项 Python，含共享 Core 进程生命周期、跨端浏览、提交后丢应答、同名会话与旧会话归属、原生挂起意图、连接竞态，以及运行版本目录、协议/能力协商、维护切换、跨进程运行记录锁、恢复原子性与中断续跑。 |
| 连接回归 | `wencai:verify` 使用本地夹具覆盖首次确认（等待确认时重复提交不改变页面）、复用连接、关闭外部标签后用同一问句重开并清除旧快照、单页 7 个/三页 123 个、零结果、不完整、登录、待核对交接（未送达与已提交响应丢失两条恢复路径）、380px 容器，以及**已连接时点顶栏刷新只发一次页面探测、不重新导航**；2026-12-01 在 `.20` 构建上重跑通过（0 次真实选股额度）。`desktop:verify` 在 `.20` 上通过（632 项断言，宿主基线）。官方窗口已确认紧凑/全高布局、页签保活、切回重查、真实会话右栏挂载，以及右栏缩到约 373 CSS 后的无横向滚动；guest 故障重开沿用 `.30` 同源实现的证据；提交一条真实问句后页面要求登录，登录入口可见，登录后的结果读取仍待补。`.20` 已装入日用 desktop Profile；热更新可能暂时保留上一版样式表，工作台用内联三段网格与内联页签间距兜底。官方窗口已目视 `.19` 的六个页签居中与约 48px 文字间隔；`.20` 只修复英文页签溢出可达性与刷新/诊断竞态，真实 380 右栏与暗色窗口的 `.20` 目视仍未补。 |
| 共享 Core 验收 | `core:verify` 双 Web 宿主通过 130 项断言，候选包 `0.9.0-core.9`，证据在 `.local/acceptance/01-core-lifecycle/2026-11-29T11-50-45-289Z/`；Core 崩溃恢复 517 ms。`migration:verify` 用旧包 `0.8.0-native.28` 与旧库副本在隔离 Web 宿主通过 14 项场景（迁移前备份、回执/全部原件/行情缓存/监控/会话保留、旧包拒绝当前 schema、真实插件更新与候选准备、971 ms 维护切换、卸载首启动端包后另一端继续），证据在 `.local/acceptance/03-upgrade-and-recover/2026-11-29T11-52-24-849Z/`。`desktop:verify` 官方 Electron 内置宿主与隔离浏览器通过 637 项断言（候选包 `0.9.0-core.7`）。正式 Electron 窗口与旧包迁移部分见[工单 02 验收清单](../.scratch/2026-11-28-dsh-dual-host/issues/02-cross-host-business-and-collaboration.md#验收)与[工单 03](../.scratch/2026-11-28-dsh-dual-host/issues/03-upgrade-and-recover-core.md#完成记录2026-11-29首轮候选-090-core8已被上节复审修订取代)。 |

真实问财与官方 Electron 窗口的交接证据见[工单 04](../.scratch/2026-11-10-first-release/issues/04-wencai-code-handoff.md)；工单 08 已用首轮最终包在官方 Electron 窗口完成导入、观察/笔记、真实行情、固定输入、真实模型成果 v1/v2 与精确续谈，**问财一键交接与版本比较/跨会话采用仍待补**。

首轮包的共享知识/结构化成果说明已随 Research 退役；当前跨会话发送使用只读页面引用，旧委派标记不再生效。业务授权和操作记录见[架构说明](architecture.md)。原生右栏工作台、页面对象引用、临时详情与业务游标分离已由[后续工单 01](../.scratch/2026-11-25-monitoring-and-native-workbench/issues/01-native-session-workbench.md)落地；监控、组内星标与周期复盘见[后续工单 03](../.scratch/2026-11-25-monitoring-and-native-workbench/issues/03-monitoring-stars-and-period-review.md)，导入、归类与观察组的日周月业务统计见[后续工单 04](../.scratch/2026-11-25-monitoring-and-native-workbench/issues/04-business-statistics.md)；Research 运行时已由[后续工单 05](../.scratch/2026-11-25-monitoring-and-native-workbench/issues/05-research-retirement-and-release-verification.md)退役，资料导出见 [`docs/research-retirement/`](research-retirement/README.md)。

该历史发布包的 `dsh.engines.dsh` 最低版本为 `0.2.2-rc.1`。当前宿主要求见[插件声明](../package.json)，验收版本见[宿主锁](../host-lock.json)。

2026-12-15 的 `0.3.0-rc.2` 适配未改运行时代码：升级指南只涉及自动电脑操作内置化与源码树清理，不在插件使用面；插件仍被现行宿主接受，未用版本豁免。当前界面的业务链在隔离 Web 与桌面内置宿主各 24/24 通过，运行中日用桌面端的领域工具读取与未认证路由 401 正常；旧 `host:verify` 失败在 v0.9.93 的「开始归类」旧断言（当前界面先弹出继续/最新归类确认框），不是 rc.2 新回归，旧 `desktop:verify` 共用该断言，因此本轮没有把它们当作通过证据。完整记录与未覆盖窗口验收见[rc.2 适配报告](../.local/acceptance/2026-12-15-rc2-adapt/report.md)。

2026-12-16 的 `0.3.0-rc.3` 适配按用户授权将验收宿主锁调整到本机安装版本。安装版 `app.asar` 的外层桌面与内置 `@deepseek-ai/dsh` 均为 rc.3；其升级指南 `v0.3.0-rc.2` 的四项只涉及聊天预设工具、CUA 技能/默认启用和旧构建清理，[官方 rc.3 发布说明](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.3)也不涉及插件使用的公共扩展面。本轮未改运行时代码或 `dsh.engines.dsh`，未使用版本豁免；`.100` 通过类型检查、Node 474/474、Python 626/626、91 文件打包，并在隔离 Web CLI 与官方 Electron 内置宿主（Node 模式）分别通过 24/24 业务链及 9/9 接入烟测。这里的“官方 Electron 内置宿主”只指该集成入口加独立浏览器，不等同于官方 Electron 原生窗口。完整版本、日志和未覆盖项见[rc.3 适配报告](../.local/acceptance/2026-12-16-rc3-adapt/report.md)；06 双端性能验收的未完成项继续保持原状态。

2026-12-18 的 `0.3.0-rc.4` 适配同样按用户授权把验收宿主锁调整到本机安装版本。安装版 `app.asar` 外层桌面、内置 `@deepseek-ai/dsh` 与随附运行时均为 rc.4，本机官方 Web CLI 也为 rc.4；安装版升级指南索引最新到 `v0.3.0-rc.2`，没有 `v0.3.0-rc.3` 目录。[官方 rc.4 发布说明](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.4)和 rc.3→rc.4 的提交对比只涉及 Bash 工具可选 `description` 参数兼容（tool-bash、终端卡片模型与测试、版本号），不在插件使用的公共扩展面。本轮未改宿主接入代码或 `dsh.engines.dsh`，未使用版本豁免；`.111` 通过类型检查、Node **491/491**、Python **632/632**、91 文件打包，并在隔离 Web CLI 与官方 Electron 内置宿主（Node 模式）分别通过 **24/24** 业务链、**9/9** 接入烟测与 **14/14** 归类完成页探针（在途的归类完成页与卡片单股归类同事务标记已查看随本轮一起打包）。完整版本、日志和未覆盖项见[rc.4 适配报告](../.local/acceptance/2026-12-18-rc4-adapt/report.md)；官方 Electron 原生可见窗口本轮未重跑。

## 前置条件

| 项 | 要求 |
| --- | --- |
| Node | 插件构建 `^22.19.0 \|\| >=24.0.0`；官方 DSH CLI 需要 `>=24.9.0` |
| pnpm | 12.x；`pnpm-workspace.yaml` 用 `allowBuilds` 放行 esbuild 的安装脚本 |
| Python | `>=3.11`，需要 `sqlite3`（WAL） |
| 宿主 | 官方 Web CLI 和官方 Electron 内置宿主，版本以 `host-lock.json` 为准 |

隔离脚本启动前核对 `dsh --version`，桌面脚本另核对官方安装包内的 `dsh/package.json`；版本不一致就停止。

## 命令一览

```powershell
pnpm install                 # 安装 Node 依赖；esbuild 构建脚本由 allowBuilds 放行
pnpm run setup               # = pnpm install + pnpm run python:prepare
pnpm run python:prepare      # 建 .local/dev-rework/venv，并跑一次 Core 自检（--check）
pnpm run typecheck           # tsc --noEmit
pnpm run build               # esbuild 产出 dist/index.js（Host）与 dist/client.js（Web 面板）
pnpm test                    # Node 侧测试（node --test，协议 / 客户端 / 路由 / 准备）
pnpm run test:python         # Python 侧测试（unittest，零第三方依赖）
pnpm run test:python:parallel # pytest 按文件分到四个进程
pnpm run test:all            # 先构建，再并行跑类型检查、Node 和 Python 全量测试
pnpm run pack:plugin         # build + 核对包内容 + npm pack 到 .local/pkgs
```

加速命令使用当前 `python` 下的 pytest 和 pytest-xdist。本机已验证 pytest 9.1.1、pytest-xdist 3.8.0，可用 `python -m pip install "pytest>=9" "pytest-xdist>=3"` 安装到开发环境。插件运行环境不需要它们。只用标准库时，依次跑 `build`、`typecheck`、`test` 和 `test:python`。

需要隔离宿主时使用以下命令。改动插件后先跑一次 `pnpm run pack:plugin`，两端使用同一份候选包。

```powershell
pnpm run host:profile        # 在 .local/dev-rework/.dsh 建隔离 Profile（web 模板）
pnpm run host:install        # 把 .local/pkgs 的 tarball 装进隔离 Profile
pnpm run host:start          # 前台启动隔离宿主（打印 Web 地址）
pnpm run verify:smoke        # 并行跑 Web 和桌面内置宿主的加载、导入、页面、回执和退出
pnpm run verify:workbench    # 并行跑工作台交互，包括选组、移出和笔记丢响应后的核对
pnpm run verify:stats        # 并行核对投研中枢、业务统计下钻、研究成果、主区和会话右栏
pnpm run host:verify         # 隔离 Web 宿主：工作台、导入/确认/交接、归类、观察与生命周期
pnpm run core:verify         # 两个隔离 Web 宿主共用同一数据目录：唯一 Core、跨端写入、退出/强杀/重启/崩溃恢复与空闲收尾
pnpm run wencai:verify       # 本地夹具，验证助手连接、分页、交接与 TXT
pnpm run desktop:verify      # 官方桌面宿主与页面：加载 → 浏览器点击 → 调用与收尾
```

- `verify:smoke` 在两端分别核对导入、归类导航、观察关系、笔记、冲突、重放与收尾，浏览器里点开工作台、调用诊断并比对当前候选卡。`verify:smoke` 可拆成 `pnpm run host:smoke` 和 `pnpm run desktop:smoke`。涉及停用和重装时用 `node scripts/isolated-host.mjs smoke --reinstall`，会检查停用后的 404、重装后原回执的两个批次和证券明细。常规 Web 长流程在重新启用时也做这组回读。
- `verify:workbench` 跑完工作台的页面流程。出现失败立即停下依赖该页面状态的后续操作，两端分别收尾。Web 原生会话引用和停用重装仍由 `host:verify` 核对。
- `verify:stats` 用两份 CSV、一个观察组和固定行情，等日历补齐、评估发布后才检查三榜。有本地 267 只样本时还覆盖派生、调参、跟踪、方案升级、首选入口和跨页返回，见[回放范围](testing-and-recovery.md#投研中枢回放和旧榜升级)。单端排查可设置 `DAILYSCREEN_VERIFY_STATS_ONLY=1` 或 `DAILYSCREEN_VERIFY_WORKBENCH_ONLY=1` 后运行对应端的 `verify`，结束后清掉变量。
- 这三组并行命令复用隔离 Profile，逐文件核对已装内容和候选包，相同就跳过重装。两端默认各建独立的临时数据，退出后清理。显式指定数据目录时会保留该目录。桌面命令用官方 Electron 内置宿主和独立浏览器，原生窗口及 guest 交互需另验。
- `host:verify` 每轮默认新建 `.local/dev-rework/data-verify-<时间戳>`，停用和重装沿用这一份数据，结束后清理。设置 `DAILYSCREEN_WEB_VERIFY_DATA_DIR=<子目录>` 可指定并保留隔离根下的数据目录。首批归类断言要求候选尚无人工处理记录，复用旧目录前要核对这一点。
- `wencai:verify` 复用隔离 Web 根，在独立浏览器拦截问财请求并回放本地结果页夹具，覆盖连接、分页、交接和 TXT。常规回归消耗 0 次选股额度。
- 问财免费选股每日 50 次，以页面显示为准。确需核对真实页面变化时，每轮只发起一个代表性问句，把分页、交接和 TXT 核对串在同一结果上。遇到额度提示后停止本轮真实查询。
- `desktop:verify` 每轮默认新建 `.local/dev-desktop-rework/data-verify-<时间戳>`，结束后清理。设置 `DAILYSCREEN_DESKTOP_VERIFY_DATA_DIR=<子目录>` 可指定并保留桌面隔离根下的数据目录。Profile 名可用 `DAILYSCREEN_DESKTOP_PROFILE` 覆盖。
- 工单 02 的普通成果核对用 `node scripts/isolated-host.mjs outcome`（Web CLI）与 `node scripts/isolated-desktop.mjs outcome`（官方 Electron 内置宿主）。两条命令都会临时复制当前桌面模型配置与凭据，并用真实模型按两个页面对象引用读取固定行情、保存四种格式、打开文件并跨会话续谈；收尾恢复模型配置、删除本轮写出的成果文件（只删实际返回的路径，目录仅在为空时移除）。

## 目录与隔离边界

```
.local/
  dev-rework/             # Web 侧开发与验证的运行根（已 gitignore）
    .dsh/                 # 独立 DSH Home（profiles/dailyscreen-dev-rework）
    venv/                 # Web 侧独立 Python 环境
    data/                 # 插件测试数据：dailyscreen.sqlite3、worker.lock、core-endpoint.json、core.log
  dev-desktop-rework/     # 桌面侧独立的运行根：自己的 .dsh、venv、data
  pkgs/                   # npm pack 产物
  acceptance/             # 验收报告与截图
  probe/                  # 一次性探测脚本（不入包）
dist/                     # 构建产物（不手工维护）
python/src/dailyscreen_plugin/   # 随包分发的 Core（不 pip 安装）
```

- 脚本里的 `assertInsideDev(devRoot, target)` 校验数据目录与解释器等目标位于各自的隔离根中。
- 不修改日用 `~/.dsh`、不升级日用宿主、不改全局 PATH、不需要停用日用实例。
- 端口一律用 `--port 0` 由系统分配。
- 停实例时按本次隔离根路径或 Profile 名核对命令行归属。先等受管 worker 从 stdin EOF 自然收尾，再终止残留进程。
- 插件的 Python 模块随包分发，**不执行 `pip install`**：宿主在跑自检和启动 Core 时都会设 `PYTHONPATH=<包根>/python/src`（`src/host/preparation.ts` 与 `src/host/launcher.ts` 各设一次），`scripts/prepare-python.mjs` 用同一套环境验证 `import dailyscreen_plugin`；venv 只用来固定解释器版本。
- 核对脚本只装 `pnpm run pack:plugin` 产出的 tarball，缺包直接失败，核对的是真正会被装进用户 Profile 的产物。
- 装包细节：先把 tarball 复制为带内容摘要的文件名，再通过官方 CLI 安装。脚本优先使用匹配锁定版本的 Desktop 随附插件管理器和 pnpm。安装后核对 Profile 的依赖登记及候选包的逐文件内容。Windows 上的安装失败见[已记录的 pnpm 问题](testing-and-recovery.md#windows-下-pnpm-1234-安装崩溃2026-11-17)。
- 客户端半体只依赖宿主模块表里的 `react`：`scripts/build.mjs` 用 `createElement` 且以空 `tsconfigRaw` 压住 tsconfig 的 `react-jsx`，产物不得出现 `react/jsx-runtime`（`tests/client-bundle.test.ts` 会盯着这条）。

## 增加内置 Skill

在 `skills/<名称>/SKILL.md` 中填写单行 `name`、单行 `description` 和 Markdown 正文。名称与目录名一致，使用小写字母、数字和连字符。可参考[个人选股体系复盘研究员](../skills/dailyscreen-method-stock-review/SKILL.md)。新名称建议以 `dailyscreen-` 开头，研究类方法用 `dailyscreen-method-` 开头即可同时出现在「研究方法」页。

插件启用和打包检查共用[内置 Skill 清单](../src/host/builtin-skills.ts)，新增方法无需修改注册代码。打包时遇到错误声明会报错，运行时单项读取或注册失败会记录原因，其余 Skill 仍可使用。只收录插件自带的指引，工作区和用户目录中的 Skill 由 DSH 管理。

## 发布打包

在仓库根目录运行 `pnpm run pack:plugin`。脚本构建 Host 和 Client，核对包内容，再按 `package.json` 中的版本生成 `.local/pkgs/dailyscreen-dsh-plugin-<版本>.tgz`。

每次发布都要递增包版本，包括只修改前端的发布。[构建脚本](../scripts/build.mjs)在 `dist/index.js` 首行写入 `// 包名@版本`，使 DSH 能识别宿主入口变化并重新执行 `apply`。同版本重复构建的标记保持一致。[打包脚本](../scripts/pack.mjs)用 `tar` 读取实际归档的入口，版本标记缺失或不符时保留原候选包并报错。覆盖安装用 [双端专项](testing-and-recovery.md#覆盖升级验收) 核对。

安装包按 [package.json 的 `files` 清单](../package.json) 收录运行所需的代码和资源，包括 Python Core、证券名单、问财页面助手和随插件注册的 Skills。打包脚本检查运行文件是否齐全，并在发现 `resources/samples/` 下的文件时终止打包。

仓库通过 [`.gitattributes`](../.gitattributes) 把所有文本文件按 LF 检出，避免 Windows Git 安装（`core.autocrlf`）与 Linux 发布包生成字节不同的 Python/资源内容。`pnpm run pack:plugin` 打包前会检查 `python/src`、`python/pyproject.toml` 与 `resources/securities.json` 不含 CR 行尾，旧工作树或行尾转换产物会直接失败。数据目录的运行版本目录按完整内容摘要复用，同一插件版本号内容不同时不会替换已准备的目录，会提示“已有内容不同的完整目录；请提升插件包版本号后再准备候选”；此时提升插件版本号，或改用同一发布渠道的预构建 tarball/指定版本重装即可。

推送 `v*.*.*` 标签会触发 [release workflow](../.github/workflows/release.yml)：从 `package.json` 读取包名和版本并核对标签，类型检查、打包并校验，然后从 `NPM_TOKEN` Secret 向 `https://registry.npmjs.org/` 发布 `dailyscreen-dsh-plugin`（已有同版本会跳过），将旧包 `dailyscreen-plugin` 标记弃用，最后读取 annotated tag 正文作为说明创建 GitHub Release 并上传 `.tgz` 与 `SHA256SUMS.txt`。`workflow_dispatch` 只验证构建，不发布。

导入验收样本保存在仓库的 `resources/samples/`。验收脚本从仓库读取样本，再通过安装好的插件提交导入。 [样本与预期结果](../resources/samples/README.md)

## 插件装载与更新

宿主装载的是包内两个半体：

- Host 半体：`dist/index.js`，导出 `apply(ctx, config)`，在 `ctx.effect()` 内注册 `webServer` 前缀路由 `/dailyscreen/api`，并在清理函数里注销路由、停止 worker。
- Client 半体：`dist/client.js`，形态为 `window.__ModuleLoader__.load({ id, factory })`，在 `sidebar.panellist` 注册侧栏条目、在 `main` 注册同 id 的主面板；宿主提供 `sidebarRight`/`sidebarRightTabs` 时再注册会话右栏页签，页签类型自带「开始」页入口卡片（`guide` 条目，与工作区文件、新建终端、浏览器同级，不放进「更多工具」子菜单）；挂起/继续只在工作台「插件设置 → 运行与诊断 → 协作诊断」里。`inputTriggers` 可用时注册 `@` 引用源。打开后就是 DailyScreen 工作台。

`cordis.patch.yml` 把 `dailyscreen-dsh-plugin` 插入宿主插件列表，并设置生产默认 `marketAuto: true`；`package.json` 的 `dsh.bundle.patch` 指向它。

在当前 Electron 实例的 `desktop` Profile 做窗口验收时：

1. `pnpm run pack:plugin` 产出 tarball。
2. 安装：`plugin_manager install_bundle`（`target` 指新 tarball），必须得到 `application: "applied"` 且没有失败项。
3. **同一版本号**再次安装会被判为 `already-installed`：先 `remove_bundle`（只移除包，不删除 `<DSH_HOME>/dailyscreen` 的数据与 venv），再 `install_bundle`。运行中的 worker 占用插件目录时会出现 `EPERM`；先停用插件并确认 worker 退出，再重试。`0.5.0-collab.1` 起 worker 的 cwd 改成数据目录（不再以包目录为 cwd），之后的原位升级不会再被这个目录锁挡住；**已经在跑的旧版 worker 仍会持有旧包目录**，所以从 `0.4.0-wencai.*` 升级到本版需要先完整重启宿主（或按原生 Plugins 页面的停用/重启流程）再安装。若无唯一 patch 目标而无法用 `set_plugin` 停用（条目显示 `unaddressable`），不要手工删包目录；重启宿主后安装，或通过原生 Plugins 页面操作。
4. 刷新窗口（`F5`）。宿主半体路由注册生效时，`GET /dailyscreen/api/status` 在未带会话时返回 **401**（不是 404）；真实响应在面板里看。
5. 停用时用 `plugin_manager set_plugin`，`target` 用加载器条目 id `include:dailyscreen`、`enabled: false`；路由消失、worker 从 stdin EOF 收尾、侧栏条目撤掉。重新启用（`enabled: true`）后立即恢复。若该条目在本 Profile 由 bundle patch 提供（`readOnlyReason: "unaddressable"`），加载器不接受按 id 停用，改用原生 Plugins 页面或 Profile 补丁层。

同版本更新需要短暂 `remove_bundle`；它只移除包，不删除数据与 venv。只有确实要彻底移除插件时才在完成后不再安装。

## 运行准备与自动补取

面板与 `GET /dailyscreen/api/status` 展示同一份准备结论：

- 数据目录：`config.dataDir` → `DAILYSCREEN_DATA_DIR` → `<DSH_HOME>/dailyscreen`。
- 解释器：`config.python` → `DAILYSCREEN_PYTHON` → `<数据目录>/venv` → 仓库内 `.local/dev-rework/venv`。已安装包没有独立环境时，PATH 上的 Python 只用于自检；面板显示创建独立 venv 的完整命令，完成后点「重新准备并重试」。不需要 `pip install`。
- 检查项：`data-dir`、`python-interpreter`、`sqlite`、`preflight`、`worker-module`；PATH 回退时另加 `python-venv`。任一失败给出 `nextStep`，不阻塞普通 DSH 会话。
- 生产 patch 设置 `marketAuto: true`，插件加载即准备并启动 worker（不必先打开工作台），以执行 16:30–22:30 每小时补取（22:30 最后一轮）和白天启动补更。隔离脚本用 `DAILYSCREEN_MARKET_AUTO=0` 关闭新目录的默认调度。复用副本可能已有独立导入补取配置，测试需使用固定行情来源或另行核对三个开关。未启用定时更新时，worker 在第一次业务使用时才启动。
- 顶层 `ready` 表示 Python 环境预检通过。查看 `worker.phase` 确认 Core 连接状态，可为 `stopped`、`starting`、`ready`、`reconnecting`、`failed` 或 `stopping`。其中 `worker.phase = ready` 表示已与本机 Core 完成握手；`reconnecting` 表示原连接中断、正在宽限期内找同一实例；`failed` 时看 `worker.code`、`lastExit.reason` 和 `stderrTail`（`core.log` 尾部）。

## 单 Core 与重启

一个数据目录只运行一个按需启动的 Python Core；Web 与官方 Electron 各用自己的 DSH Adapter 通过 `127.0.0.1` 上的 JSONL 连接它。Core 在打开 SQLite 前持有 `<数据目录>/worker.guard` 的操作系统文件锁（Windows `msvcrt.locking`、POSIX `flock`）：

- 候选先取得锁，再打开/迁移/恢复数据库、建立动态端口监听，最后原子发布 `<数据目录>/core-endpoint.json`（`instanceId`、端口、一次性凭据、`pid`、运行版本、schema 与能力）。`worker.lock` 的 `{pid, hostPid, startedAt}` 仍只用于诊断。宿主**不删除**连接记录：锁记录与连接记录是两次独立读取，按旧锁快照删除可能误删刚被胜出实例发布的记录；陈旧文件由下一次发布覆盖。持锁 PID 仍存活但记录连不上时，宿主启动候选抢锁核验归属（抢到=陈旧 PID 被复用，报 `data-dir-busy`=锁确实被活动 Core 持有）。
- 两个宿主同时启动时，只有一个候选取得锁；另一端读连接记录、核对实际数据目录/实例/协议后连到同一实例。退出锁竞争的一方以 `data-dir-busy` 退出，宿主继续查找赢家的连接记录。
- 宿主退出、崩溃或停用插件只关闭自己的连接，Core 与另一端继续使用原 PID、实例和已受理任务。最后一端离开后 Core 进入空闲等待，期间重连仍回到原实例；「没有登记连接」与「进入收尾」在同一临界区完成，刚完成握手的宿主不会被这一轮收尾断开。等待结束后停止调度、拒收新业务、结算在途请求，再清理本实例的连接记录并退出；行情/监控写入线程都停止后才释放锁，否则保留锁并让进程退出、由 OS 回收。
- 连接中断后在宽限期内重连同一实例；原实例确实退出时本进程只做一次自动重启，再失败停在 `failed`，需要点「重新准备并重试」。连续快速启动失败按数据目录与目标运行版本共享计数，3 次后暂停自动重试 60s；预算文件是只追加事件流，两个宿主同时记录不丢计数，已握手但很快退出的实例也计入并按实例 ID 去重。正常争锁不计入，另一数据目录独立。
- 旧版插件的受管 worker 仍持锁且未发布本机连接时，状态显示 `core-locked` 并提示先停用旧插件；协议/凭据/实例不匹配或不再响应显示 `core-unresponsive`。维护入口在发信号前重新核对连接记录、锁记录、实例与 PID，并用 hello 探针确认「端口能连上但不回应握手」；Core 已恢复响应就接回，端口已关闭/被拒或正在收尾时只报告原因。`SIGTERM` 后先等进程自行退出；仍在时重新核对实例/PID 并重新探针，只有仍「连得上但不回应握手」才补发 `SIGKILL`，发现已开始结算就不再强制终止。终止失败会保留记录并报 `terminate-failed`，锁未被释放前不会启动第二个写者。
- Windows 上优先用同目录 `pythonw.exe` 启动 Core：官方 Electron 宿主没有控制台，detached 的 `python.exe` 子进程会新建可见控制台窗口，`windowsHide` 不能可靠隐藏。隔离验收用 `DAILYSCREEN_CORE_IDLE_SECONDS`（默认 60）和 `DAILYSCREEN_CORE_SETTLE_SECONDS`（默认 30）缩短等待。

诊断文件都在数据目录：`core.log`（有界轮换的诊断日志，状态面板显示尾部）、`core-startup.json`（最近一次候选启动失败；宿主按本次启动凭据认领）、`core-failures.json`（只追加的共享启动失败预算事件）。`worker.guard` 始终保留，不能在运行时删除。

## 跨端业务、浏览位置与原生协作（工单 02）

两端共用同一 Core 时，业务事实共享、浏览位置按 Profile 分开；提交后应答丢失时用原 `requestId` 核对，不换身份重发。协作会话按 Profile 归属，原生挂起由所属端执行。

- **宿主身份**：`profileContext.dir`（缺失时 `DSH_HOME` + `DSH_PROFILE`）解析成稳定 `hostKey`/`profileKey`，随 `hello` 交给 Core；`/status` 的 `isolation` 也返回它供诊断。同一 Profile 的主区与右栏共用位置，不同 DSH Home/Profile 各自独立。
- **浏览位置**：schema v26 新增 `classification_views` / `observation_views`，按宿主保存筛选、排序、路径与当前位置；旧单行浏览状态作为各端第一次打开的初始位置。`candidate.filter`、`candidate.view/navigate/restart/act/cleanup` 与 `observation.update/focus/group.delete` 都带当前连接身份。
- **待核对操作**：`/execute` 在发送前把命令与载荷写到 `<数据目录>/pending/<hostKey>/`（按 `requestId` 摘要命名）；明确拒绝时清理，成功时不先删——浏览器收到应答后调 `POST /pending/ack` 才清理。`GET /pending` 逐条核对回执与 `request.status`（导入受理记录），已提交的仍保留入口并显示「已提交」；`POST /pending/retry` 复用原 `requestId`，`POST /pending/dismiss` 只清理提示、不改已提交事实。工作台顶部的「有 N 个操作需要核对」条可查看与重试。
- **协作归属**：schema v27 给 `collab_sessions` 增加 `native_session_id`、`profile_key`、`claim_state`、`native_hold_*`；内部键在相同原生 ID 冲突时带 Profile 后缀。交付、输入、写入和绑定投影向宿主返回 `sessionId` 与 `sessionKey`，同名会话用内部键绑定、挂起和裁决。旧记录认领从宿主原生历史核对旧库对应的消息，证据不足时暂停原生写入，保留待确认记录。`deliver` 建立新会话时按当前连接身份记录归属。
- **跨端挂起**：`collaboration.hold` 在 Core 立即写入 `hold_state=held` 与 `nativeHold.state=pending`，业务写入马上被 `session-held` 拒绝；任一端的 Adapter 若判定会话属于自己，执行原生挂起并调 `collaboration.native-hold.settle` 回报，另一端只显示意图与所属端。显式继续先恢复业务写入，再把原生释放标为 `release-pending` 等所属端执行；继续成功按 `applied` 回报，不再把 `held=false` 当成失败。所属端在原生领取前读 Core 挂起状态，并每 15s 自主回读一次，不依赖工作台是否打开。非所属端没有本 Profile 记录时，只有另一端唯一一条同名会话才被当作挂起目标，不授予本端写入。
- **连接身份**：握手时 Core 返回 `connectionId`、`resumeToken` 与 `resumed`，Host 把身份存到 `<数据目录>/.core-host/<profileKey>.json`。同一 Profile 同时只允许一条未结算的协作连接：带有效凭据的握手接回原身份并关闭旧 socket；没有凭据时，活跃连接或宽限期内的断线连接返回 `connection-in-use`，宿主稍后重试；宽限（默认 15s）到期先等该端已受理帧执行完，再按真实回执结算 `collab_writes`，之后新连接才取得新身份。Core 启动时把上个进程的 `active` 连接统一转入宽限核对。
- **验证入口**：`pnpm run core:verify` 在双端真实隔离 Web 宿主上新增跨批导入、两端各自排序、提交后应答丢失的待核对恢复、同名会话绑定/冲突裁决与跨端挂起意图断言；Python `python/tests/test_cross_host_business.py` 覆盖同一 Core 入口的 Profile 视图、请求状态、同名会话绑定、冲突归属、连接单活与按回执结算；Node `tests/cross-host.test.ts` 覆盖身份解析、待核对文件与路由，`tests/core-client.test.ts` 核对宽限内接回原 `connectionId`。



一次业务写入的身份是 `requestId`：

- 面板自己生成 `requestId`（`crypto.randomUUID()`）。传输失败时保留同一个 `requestId`，按钮变成「用原 requestId 重试」，不会换身份重复写入。
- Core 为每次请求存内容指纹（sha256 over `{actorId, command.name, command.input}`）。同一 `requestId` 重放同一份内容返回 `replayed`（不覆盖既有回执）；换了内容返回 `request-conflict`（HTTP 409），提醒换一个 `requestId`。
- 导入例外：`import.submit` 的回执指纹就是受理身份（操作者 + 命令 + 每个来源的类型/名称/内容摘要），不含上传暂存引用。详见下节。
- 旧库（schema v1，无指纹列）在启动时迁移到当前版本，既有回执视为「指纹未知」，重放照常放行。

DSH 0.3 的 webServer 默认先认证，再把 Peer 作为第三个参数交给路由。未传入 Peer 时兼容 0.2 的 `connection.requestRejection`，两者都不可用时返回 503。`/execute`、`/retry` 与 `/staging` 还校验浏览器来源头。Web 验收用启动链接换取会话。桌面验收通过 IPC 发送本轮独立的 `desktop-auth`，从 `ready` 读取地址，隔离浏览器使用该会话的 Cookie。两端都验证未登录写入和读取回执返回 401。

## 导入、受理身份与恢复（工单 02_1）

- **上传暂存**：`POST /dailyscreen/api/staging?name=<文件名>`，请求体是原始字节（单来源上限 20 MiB），返回 `{stagingId,name,size}` 并写到 `<数据目录>/staging/<id>`。面板把 `{kind,name,stagingId}` 放进待提交列表，移除只是丢掉这份引用。
- **受理先于任何批次**：`import.submit` 一次最多 30 个来源。Core 先把每份上传读进内存，缺任何一份就整次拒绝 `staging-missing`（提示重新选择文件，不写任何受理记录）；随后把原件原子复制到 `<数据目录>/imports/<批次身份>.src`（批次身份 = `sha256(requestId + "\u0000" + 来源序号)` 前 32 位），并在同一事务写 `import_requests`（请求身份、操作者、命令、北京时间导入日、逐来源指纹）与 `import_sources`（类型、名称、暂存引用、内容摘要、原件名）。提交成功后删除上传暂存；启动时对账删掉没有受理记录的原件与超过 24 小时的暂存。
- **逐来源发布**：解析在写事务外，每个来源一个短事务（批次行 + 逐股明细 + 候选/每日入选 + 来源证据）；只有最后一个短事务把整次命令的回执一起提交。批次状态：`published`、`empty`（真实零结果）、`all_unknown`（代码全未识别）、`rejected`（格式不支持/解码或解析失败）、`awaiting_selection`（多个候选代码列）。
- **每日入选**：`candidates`（候选项身份 = 证券身份，含队位）与 `daily_selections`（同一证券同一天一条）、`selection_sources`（每条来源证据）。同一天再遇到同一证券只追加来源（`source_only`）；跨日未处理合并（`merged`，保留队位）；已处理项重新进入待处理（`reopened`，移到队尾）。
- **身份与续跑**：`import_requests.fingerprint` 覆盖操作者、命令以及每个来源的类型/名称/内容摘要，它同时是 `import.submit` 的回执指纹。上传暂存引用只是上传位置、不参与身份：把同一份文件重新选一遍（内容相同、引用不同）仍能读回回执或续跑，内容变了才冲突。换命令、操作者、来源内容或声明 → `request-conflict`。有回执的请求按原 `requestId` 读回；没有回执的请求列在 `GET /import/requests`，用记录的来源声明原样续跑，内容从原件副本读。批次身份只看请求与来源位置，续跑只补没有批次的来源，不会重复发布。
- **原件缺失、被改写或读不出来**：续跑时按受理摘要核对每份原件。丢失（`source-missing`）、内容与摘要不一致（`source-corrupt`）、被其他程序占用读不出（`source-unreadable`）都只让这一份落 `rejected`，其他来源照常续跑。请求还没结束时重新选择同一份文件（摘要一致）会用它补回原件并继续这一份；回执写过之后再传只会读回结论，所以批次结果页给的是可行下一步：用新的请求重新导入这一份。
- **身份核对**：新暂存引用首次出现时按受理摘要核对原件，否则返回 `request-conflict`。`import_verified_uploads` 记录核验通过的引用与来源位置。首次受理和已核验的引用都可以在正常清理暂存后继续重放。
- **输出上限**：一帧 ≤1 MiB。批次明细的来源文本按 40 字符回显，错误文本按 200 字符回显。歧义提示最多列举 5 列并给出总列数。读历史批次、查旧回执和重放也应用这些显示上限。worker 写帧前再核一次大小，超限时回 `response-too-large` 错误帧并继续服务。
- **读取**：`GET /import/batches`、`GET /import/batch`、`GET /import/requests`、`GET /candidates`。分页参数只收十进制整数；逐股明细默认 100 行、上限 500，结果摘要不带逐股明细。明细里来自来源的文本超过 40 字符会截断并加 `…`；逐股身份仍按全文判定，完整内容以 `<数据目录>/imports/` 里的原件为准。批次摘要带原件内容摘要（sha256）与实际读法。
- **固定时钟**：设置带时区的 `DAILYSCREEN_NOW`（例如 `2026-11-16T23:50:00+08:00`）让 worker 用固定时钟，跨日导入日与恢复用例因此可复现；生产不设这个变量。导入日只在首次受理时取一次北京时间日期。
- **证券名单**来自随包快照和插件数据目录里的最近一次有效同步。随包文件 `resources/securities.json` 由 Lite 的 `data/securities/initial_snapshot.json` 抽取，作为首次启动的基线。运行中点「更新数据」、重试共享数据或自动补取时，Core 按目标交易日分别检查沪、深、北三市名单。成功结果写入 `security_lists`，随即用于导入和名称查询。单个市场失败时沿用该市场已有名单。缺少退市证据的历史代码继续保留。两份固定 CSV 样本在 `resources/samples/csv/`。

## 文本、XLSX、链接与批次内确认（工单 02_2）

来源类型有四种：`csv`、`text`、`xlsx`、`link`（`POST /dailyscreen/api/staging?name=&kind=`，`kind` 缺省 `csv`）。一次 `import.submit` 可以混合提交，每个来源仍独立成批。

- **文本**：每一行都是代码时走纯代码模式（`readAs.input_mode=pure_codes`），出现非代码行明确失败、不在正文里猜代码；有分隔符或空白分列时按粘贴表格走共享的代码列识别。尾行「数据来源：…」在判断模式与分隔符之前删掉。
- **XLSX**：只用标准库 `zipfile` + `xml` 读取（不引入 openpyxl，隔离环境不需要联网装包）。数值单元格按显示格式还原文本：`000000` 这类纯零占位补回前导零；公式单元格没有缓存值时明确失败并说明「请在 Excel 里改为数值」；多个非空工作表停在待选择。旧版 `.xls` 与非 ZIP 内容按「无法读取 XLSX」拒绝。
- **链接**：只保留链接本身（原件就是那一行 URL）。整页读取走「问财」页签（工单 04）；链接批次本身仍停在待确认，下一步是把这次查询结果里的代码补录进来。
- **批次内确认** `import.resolve` `{batchId, sheet?, columnIndex?, codes?}`：确认沿用原批次身份、原来源与**原导入日**，把这次真的读出来的结果写回同一个批次；已确认的选项累积在 `resolved.options`，每次动作记在 `resolved.steps`（只保留最近 5 次）。仍然歧义时批次继续停在待选择；不属于待选择/待确认的批次返回 409 `state-conflict`。补录代码只用于链接来源，表格来源给 `codes` 会被拒绝。「稍后处理」只收起界面上的选项，不改业务事实。
- **从原件重试** `import.retry` `{batchId}`：只有被拒绝的批次可以重试。确认和重试都先核对原归档的摘要，原件丢失或被改写时提示用新请求重新提交。界面只在原件暂时读不出来时显示重试入口。链接原件恢复可读后，原批次回到待补录，导入日保持首次受理日期。
- **选股结果交接**通过 `import.handoff.receive` 登记 `{codes, source}`，同一请求只生成一条待提交记录。`GET /import/handoffs` 读取名称、代码数和接收时间。`import.handoff.remove` 传入 `{stagingIds}` 批量移除。正式提交时将选中的交接声明为文本来源，受理归档后在同一事务内移出它们。Schema 29 删除旧草稿、旧交接和相关回执，宿主清理相关待核对文件。
- **上限**：选中的 XLSX 工作表超过 20 000 行时拒绝该来源并提示拆分。待选择选项最多 20 个，预览最多 5 行 12 列，每格 40 字符。一次交接或补录最多 5 000 行，补录最多 50 000 字符，单次提交最多 30 个来源。
- **样本**：`resources/samples/text/`（纯代码、粘贴表格）、`resources/samples/xlsx/`（真实问财工作簿 100 行、多工作表、多代码列与前导零、公式无缓存）。真实工作簿是 Lite 留存原件的原字节副本；边界样本由 `scripts/samples/make-xlsx-samples.py` 生成。预期结果见 `resources/samples/README.md`。
- **与 Lite 的有意差异**：XLSX 读取只用标准库；粘贴文本先删「数据来源：…」尾行再判断模式；链接批次本身只补录，整页读取走问财页签；不保存来源附带的额外列。

切到导入页或刷新会回读待提交的问财结果，同时保留本地已添加的来源和输入框内容。交接响应丢失时，可按原请求身份核对回执。

## 问财代码交接（工单 04 / 工作台体验工单 01）

工作台第一个页签是「问财」，与「导入」相邻；首次打开仍默认落在「导入」，之后按用户上次选择的页签恢复。页面是一个单面板，主流程（打开/连接、读取、结果和两个去向）同屏；平台标签、页面地址、guest 创建次数、声明总数和页数不显示，验收需要的状态由 `data-wencai-*` 提供。两种承载共用同一份提取器 `resources/page-assistant/extract.js`（只读 DOM，不访问网络/Cookie，只收 6 位代码字符串并保留前导零）：

- **Web（问财原网页 + 页面助手）**：安装通用 ZIP 一次，回工作台点「连接」。首次连接或地址变化时，在打开的问财标签页从浏览器扩展菜单确认工作台来源。扩展在当前浏览器配置中记住确认结果。双方校验窗口和来源，切走时取消本次读取，保留问财标签页。问句输入支持 Enter 提交；首次成功连接后收起安装入口，检测到助手缺失时重新显示并展开。
- **Desktop（自有租约 guest）**：嵌入页直接用于查询和登录，面板不重复问句输入；只保留读取和必要时的重新检查/重开。`acquire('dailyscreen-wencai')` → `name=lease`、`partition=partition`、`src=about:blank#lease` → `dom-ready` 后导航；通过 `webview.executeJavaScript` 注入同一份提取器并轮询读取 job。桌面主区首次打开后保留同一个 guest。切到其他页签、进入会话再返回时不重载问财，离开主区时停止插件轮询并解绑面板回调。会话右栏仍按页签生命周期管理。停用插件或关闭窗口时释放租约、webview、轮询和消息监听。故障重开时按最后一个有效问财地址恢复，旧 guest 的迟到回调被忽略；切回页签后重新确认当前页面可读，未确认前不启用「读取结果」。创建次数只作为 `data-wencai-guest-generation` 验收属性，不再显示在界面。验收时在同一桌面窗口进入会话再返回，核对原网页、登录状态和点击区域。刷新整个窗口、宿主重启或问财会话过期后可能需要重新登录。
- **读取完整性**：读取从第 1 页开始翻完当前结果的所有分页，结果必须满足「页面声明总数 == 去重代码数 == 实际读取页数覆盖」。不完整（总数缺失、页数不够、重复页、空页、跳登录、超时）时结果区只说明一次原因和重读下一步，隐藏交接、下载和代码预览；不把当前可见行或重新查询冒充完整结果。页面已显示零条时提示换问句并禁用读取；总数未知时仍尝试现有读取流程。
- **两个去向**：`传入导入页` 调用 `import.handoff.receive`。每次结果各占待提交列表一行，和其他来源一起提交后进入正式导入。`下载 TXT` 使用公共 `fileActions.save` 输出同一集合，保留前导零。Web 发起浏览器下载，Desktop 使用原生保存对话框并显示实际路径或取消结果。交接结果未知时保留原 `requestId` 和代码集合；后续查询或切换页签不影响待核对请求。
- **快照有效期**：切换页签后仍可使用上次读取结果；明确发起新查询、外部问句经重新检查确认变化、或 Desktop 嵌入页导航到另一个结果页时清除旧快照，避免把旧结果当成新查询的结果。连接等待、登录和失败提示不受旧快照影响。
- **Desktop 紧凑全高面板**：连接成功后收起首屏用途说明，把状态和读取/重新检查收进同一行工具栏；状态/按钮字号 14px、结果摘要 17px，面板内边距 8px、间距 4px（工单 08 的五档间距），状态行固定带「50次免费选股」提示。结果仍按工单留在 guest 上方，代码预览默认折叠。问财页容器改为占满页面剩余高度，`webview` 不再固定 620px，全屏或高窗口时嵌入页填到底部；Web 面板保留原有问句、安装说明和分行状态。
- **Desktop 页签保活（默认）**：首次打开问财页后，guest 在本次工作台存活期间默认保留；切到导入/其他页签再回来不释放、不重新加载，也不增加固定按钮。切回后先按旧页面状态禁用读取，重新探测当前页通过后才重新启用；关闭插件或应用时仍释放，符合租约随组件卸载的边界。
- **接口**：`GET /dailyscreen/api/wencai/assistant` 返回包描述，`/assistant.zip` 提供通用包，`/assistant/extract.js` 提供 Desktop 注入源码。三者沿用现有会话认证。

复审使用独立测试数据。Web 可用 `DAILYSCREEN_WEB_VERIFY_DATA_DIR` 指定 `.local/dev-rework/` 内的数据目录；`wencai:verify` 的原始报告和截图写 `.local/tmp/wencai-verify/<runStamp>/`，工单只把最终通过的一轮复制到 `.local/acceptance/2026-11-28-workbench-ux/`，包含就绪、完整结果和缺少助手截图。真实 Web、官方桌面宿主与窗口验证分别记录在[工单 04](../.scratch/2026-11-10-first-release/issues/04-wencai-code-handoff.md)与[工作台体验工单 01](../.scratch/2026-11-28-workbench-ux/issues/01-wencai-clean-ui.md)。

**当前边界（2026-12-01）**：官方 Electron 窗口在 `0.9.0-core.14-b` 下已确认 14px 紧凑工具栏、状态行「50次免费选股」、guest 全高布局、切页默认保活与切回重新确认，以及真实会话右栏缩到约 373 CSS（559 物理像素 / 150% 缩放，DPI 144）后无横向滚动；约 373 CSS 下问句输入、登录入口和按钮仍可用。提交一条真实问句「今日涨停」后页面转到登录页，面板给出登录提示；没有可用账号，登录后的完整结果读取仍待补。guest 故障重开沿用 `.30` 的面板级官方窗口证据（窗口外层顶栏已变化）；完整关闭应用再打开后的页签/guest 恢复未验证（关闭应用按设计释放 guest 与登录态）。`0.9.0-core.20` 已装入日用 `desktop` Profile；官方窗口已目视 `.19` 的六个页签居中与约 48px 文字间隔，`.20` 的英文页签可从溢出态滚回左缘、刷新与诊断并发不覆盖新结论均由隔离 Web 与组件测试核对，真实 380 右栏与暗色窗口的 `.20` 目视仍未补，380 首字折叠已在隔离 Web 核对。升级后若只热更新了客户端 JS，旧样式表可能暂时保留，按 F5 重新加载；工作台已用内联三段网格、内联页签外边距和「无待核对项不渲染占位段」兜底。

## 候选工作队列、逐股处理与两轮切换（工单 01）

- **候选与每日入选**：一只股票一个候选项（身份即证券身份）；`daily_selections` 记录每个导入日（同日只记首次入选批次），`selection_sources` 记录来源批次证据。同一天再次遇到只追加来源；未处理（`pending`/`later`）跨日合并保留状态；已处理项跨日再次入选回到待决定。旧「已跳过」在 schema v31 一次性按是否仍有观察关系转换为 `observed` 或 `dismissed`，既往处理记录保留原文。
- **状态**：只有五项——`pending` 待决定、`later` 稍后处理（两类合称**待归类**）、`observed` 已观察、`dismissed` 暂不关注、`cleared` 已清理（三类合称**已归类**）。`candidate.act` `{action: later|dismiss|reclassify|clear, mode: single|batch, items:[{candidateId, expectedRevision}]}` 单股与批量共用：逐项核对状态门与版本，可预期失败逐项返回（`state-conflict`/`not-found`），其余异常回滚整批；状态、处理记录（`candidate_history`）与回执同一事务。批量重新归类只处理已归类、批量稍后处理只处理待决定、批量清理只处理待归类；没有按导入日的整池清理。`mode=single` 且目标是当前股票、动作成功时自动前进；批量（即使只有一只）与 Agent 写入不改位置。
- **工作队列**：`classification_views.queue_json` 按宿主 Profile 保存当前轮的固定名单、位置、已查看集合、开局剩余数与上一轮快照。应用筛选或排序、开始最新归类（`candidate.start`）、进入下一轮时重新生成；归类期间成员与顺序稳定。默认队列取最近一个有效导入日的全部候选，按当日首次有效入选批次倒序、同批按代码升序（`queue_order` 只作内部插入序号）。读取返回 `initialized`：false 表示本次读取才建立工作队列，导入页据此跳过选择框直接开始最新归类。
- **定位与导航**：`candidate.view` 在当前队列内定位并标记已查看，队列外证券返回 `not-found`；`candidate.navigate` 只前后移动一位，到边界停住，不跳过已查看项、不自动换轮；`markViewed` 由界面按是否真的打开详情传入（卡片视图传 true，列表视图只换位置）。新队列成员一律从未查看开始。只有当前股票的单股决定成功后才自动前进（`advance` 字段说明 `next`/`round`/`done`/`continue`/`previous`）；批量、非当前股与重新归类都不改位置。迟到的导航按 `expectedCursor`/`expectedRevision` 只回报真实位置。
- **筛选、查找与摘要**：`candidate.filter` 的 `filters` 为五项状态多选（并集）与日期、观察关系交集，`library` 标记摘要入口生成的整库范围，`backlog` 再限定「最近一次有效入选早于今天且仍待归类」；再次点击同一入口时带 `refresh=true`，按最新状态重新生成成员。只改 `search` 时只过滤当前队列，不生成新队列、不替换上一轮。队列读取同时返回 `counts`（含待决定未查看/已查看拆分与完成进度）与 `summary.backlog`（与 `backlog` 筛选同一条规则，超过 100 只 `warn=true`）。摘要总计与两个分类入口按对应全库范围替换当前队列，并按最近有效入选日从早到晚排列。
- **队尾与两轮**：`candidate.round` 支持 `next`（下一轮）、`continue`（继续处理）、`previous`（回看上一轮）与 `return`（返回当前轮）。末只决定成功后若剩余为零则提示完成；剩余比本轮开始时减少则自动进入由剩余两类按原顺序组成的新队列；未减少则停在末只并提供「继续处理」。回看期间不触发自动换轮；返回当前轮时把期间**由用户主动**重新归类、仍待归类的证券追加到末尾（按证券去重、只追加一次；Agent 写入不追加）。最多保留一份上一轮快照，筛选/排序或开始最新归类会清除；退出时正在回看的轮次、两轮各自的位置与查看标记随重启恢复。
- **读取与恢复**：`GET /candidates` 返回当前页、固定成员数、当前候选位置、两轮摘要与筛选条件；`GET /candidate` 分页返回每日入选、来源和处理记录。一次读取在同一 SQLite 快照内完成。写入结果未知时保留原请求身份供核对；动作已保存而回读失败时显示已提交状态并单独重试。
- **界面**：工具栏六项（列表/卡片、日期、筛选、查找、管理、摘要）。列表内点击名称或行正文均定位并打开详情；勾选框、行内按钮与齿轮不定位。单股决定按 Q4 显示「加入观察 / 暂不关注 / 稍后处理」或「保留观察 / 移出观察 / 稍后处理」，已归类显示「重新归类」。批量操作条与右键菜单显示勾选里各动作的可处理数量，确认框列出实际处理名单与被排除数量；全部成功后清空勾选，部分失败只保留失败项。全部完成后右栏显示归类完成页（总数与已观察/暂不关注/已清理）；首次进入已完成队列的卡片页时也默认显示结果页，翻页、刷新和回看保留用户选择；左侧队列保留，可点证券回看并由「归类结果」返回，重新归类恢复正常流程。外部入口（全局搜索、监控提醒、统计与研究）统一打开独立「证券详情」，不写队列位置或查看标记（见下节工单 02）。

## 自选观察与公共证券详情（工单 02，2026-12-14）

- **范围位置**：schema v32 新增 `observation_scope_views(viewer_key, scope_key, sort, current_security_id)`，`scope_key` 为空串表示「全部观察证券」。`observation_views` 只保留当前范围与 `navigation_revision`。切换范围时恢复目标范围自己的排序与证券；新组用默认 `joined`；读取不带 `offset` 时由 Core 定位到当前证券所在的页（重启与改排序直接恢复，Q38–Q40）。删除组时清除该组在所有 Profile 的记录。
- **删除影响面**：只读 `GET /observation/group/preview?groupId=`（Core 读取 `observation.group.preview`）返回 `memberCount`/`otherGroupCount`/`exitAllCount`/`observedToDismissed`，与删除命令共用同一份判定。`observation.group.delete` 按 Q17/Q18 只把「已观察且离开全部组」的成员改为暂不关注，其他状态、笔记与处理记录保留；回执带 `dismissedSecurityIds` 与删除后的范围位置。删除当前组后回到「全部观察证券」并按它的记录恢复（Q39）。
- **就近定位**：`observation.membership.save` 在保存后按调整前的列表顺序为当前证券重新定位：仍可见保留；离开范围优先下一只、否则上一只；范围已空返回 `null`（Q37）。回执新增 `currentSecurityId`，位置变化才推进 `navigationRevision`。
- **点选即选中**：观察列表点击立即读取详情并展示，后台串行合并保存最后一次 `observation.focus`；迟到响应按请求序号丢弃。取消「临时查看 · 未改变观察位置」「定位观察对象」和列表内只读详情。观察详情标题栏直接提供「调整观察关系」，没有「重新归类」或上一只/下一只入口（Q15、Q16）。
- **独立证券详情（Q47）**：`src/client/security-detail.tsx` 的 `SecurityDetailOverlay` 只读 `GET /observation/security`，主区为大尺寸浮层、窄栏覆盖工作区；全局搜索、监控提醒、统计明细与研究成果的证券入口改为打开同一浮层，不再切页签或写任何业务位置。浮层复用 `SecurityDetailCard`（行情、观察与笔记、来源与记录），可编辑笔记、调整观察关系，变化只推进候选/观察事实回读；关闭后恢复原页面、滚动位置与焦点。
- **测试**：`python/tests/test_observation_navigation.py` 覆盖各范围排序/位置与重启、改排序跨页、新组默认排序、Q37 就近定位与删除预览/Q17 转换；`tests/workbench-render.test.ts` 覆盖点击即选中与最后选择合并、切组不沿用旧列表、删除确认数量与单次提交、标题栏调整关系与取消重新归类、独立浮层只读打开。真实宿主定向核对见工单评论。


## 观察组、个股笔记与浏览恢复（工单 02_4）

- **组与关系**：`observation_groups` 只有创建、改名与删除；一只股票可属于多个组。schema 9 首次迁移种下「默认观察组」，删除后重启不再重建。组版本 `revision` 在改名和成员实际增删时推进；删除组只删该组关系，其他组、候选处理状态、来源、处理记录与笔记都保留。
- **状态门**：`observation.observe` 增加所选组并把未处理候选记为 `observed`；已归类项需先重新归类。`observation.leave` 移出所选组：仍属于其他组记 `observed`，全部移出记 `dismissed`；已处理的其他状态保留。`candidate.act` 的 `dismiss` 在仍有观察关系时明确拒绝。旧「跳过」动作与状态已退役（Spec Q14）。`observation.membership.save` 整组替换关系，只改关系、不推进候选版本；已观察的证券移出最后一个组时按 Q17 改为暂不关注，其他状态保留。
- **版本与冲突**：关系写入核对候选 `expectedRevision` 与受影响组的 `expectedGroups[{groupId,revision}]`；改名/删除组核对组版本。过期操作返回 409 `state-conflict` 并提示重新读取，不盲写；组操作、关系动作与笔记的回执都与业务事实同事务提交。
- **观察工作表**：`observation.view` 按当前组和排序分页返回去重成员，每页最多 100 只；观察组每页最多 200 个。视图带当前范围自己的 `state {groupId, sort, currentSecurityId}`（schema v32 起每个范围独立保存，见工单 02 一节）。`observation.update`／`observation.focus` 推进 `navigationRevision`，回执只带已保存的位置。跨组查找保留当前组和排序，直接打开目标详情并标明目标不在当前组。排序取值是 `joined`／`joined_asc`／`name`／`name_desc`／`code`／`code_desc`（列表还支持收盘价、涨跌幅与观察至今表现）。单组按加入本组日期排序，全部观察按本轮观察开始日期排序。一次调整中换组保持连续，移出最后一个组结束本轮。各组共用本轮表现，previousCycles 按从新到旧列出已结束的周期。
- **个股笔记**：笔记以证券归属，跨导入日期和入口共用。个股详情首屏最多 20 条，更早记录用 `note.list` 读取，每页最多 50 条。笔记按编码后的字节数限制页大小，下一页的 `offset` 按实际返回条数推进。`note.create`／`note.update`／`note.delete` 核对读取时的 `revision`，过期返回 409。保存或删除不改变候选状态，也不移动观察位置。
- **证券查找**：`GET /search?q=&limit=`（最多 20 行）只查已导入证券，按代码/名称返回状态、观察关系与组。工作台级查找只读，不改变候选筛选、观察组、排序或当前证券。
- **跨工作区**：全局查找、监控提示、统计与研究成果等外部入口统一打开独立「证券详情」浮层（只读 `security.detail`），不写候选队列位置、观察位置或查看标记（Spec Q47，工单 02）；候选列表内点击名称/行正文才由 `candidate.view` 定位，观察列表点击即选中并由 `observation.focus` 保存。
- **读取与路由**：`GET /observation/groups`、`GET /observation`、`GET /observation/group/preview`（删除影响面）、`GET /search`、`GET /notes`；观察详情按证券读取 `GET /observation/security`（首屏与来源分页共用同一次读取），监控星标用 `GET /observation/memberships`（只读当前观察关系）。候选卡仍用 `GET /candidate`；三个入口共用来源与记录、星标、笔记等业务区块，但各自取数。
- **个股详情**。自选观察与独立详情使用行情、观察、笔记、导入记录四个页签。观察页逐组展示加入本组日期与星标开关。观察记录只列实际进出组，同一请求合并，按当时组名显示。笔记页直接列出个股笔记，候选卡保留快捷笔记。导入记录只读查看批次，按导入日倒序，同日不拆分。调用 `/observation/security` 时传 `records=imports`（每页 10 天）或 `records=observation`（每页 15 次操作）独立翻页。未传时保留原有详情和完整归类历史接口。问财交接在有结果问句时将其附在批次名称中，含前缀最多 200 字，旧名称不回填。
- **有意差异**：列表不显示行情列；行情图在候选、观察与监控详情共用同一个 `MarketChart`（区间统计界面已下线，见下节）。笔记只保留当前正文，不做修订历史；组没有归档、拖动排序或批量加入观察；批量观察留给 05 的 Agent 协作按需接入。

## 双入口同步与行情窗口读取（图表导航工单 03，2026-12-14）

- **回执即页面**：`candidate.view`／`candidate.navigate`／单股 `candidate.act` 与观察动作回执里的工作队列按**新位置所在页**返回（`offset=None` → `_page_of`）。跨页时回执直接给出新页，正常单股决定不再补读同一页。对非当前股票的行内动作不改变位置，前端保持当前页并按最新事实回读（跨页允许一次必要回读）。
- **重放不导航**：同一 `requestId` 重放返回提交当时的回执快照，不重写业务位置；前端把「刚提交」与「读回旧回执」分开，后者按最新事实回读，不拿旧行号继续前进。自动前进只在服务端当前候选仍是该股时发生，另一入口已推进位置时旧回执不会再次前进。
- **迟到响应**：候选与观察在命令开始和采用结果时都推进读取序号，并比较 `navigationRevision`；更旧的队列/观察读取、迟到的详情响应不再覆盖新目标。保存成功但回执未知时按原 `requestId` 核对，成功决定只有一条；「已保存」与「读取最新队列失败」分别提示。
- **读取链**：观察点选同步发起 `GET /observation/security` 与行情首屏读取，不等待详情组件挂载；同一证券、周期、复权的在途首屏读取由 `ChartPages` 合并。详情读取失败时不渲染详情卡，行情缓存不会单独上屏。单股决定的正常路径只有一次 `candidate.act`，回执已含当前页。
- **行情窗口读取**：日线先由 `store.daily_page` 定位首屏之前的一根，只读 `limit+1` 根原始日线；原始范围总数、最早日与换手率窗口随之收窄。复权仍使用完整因子与最新锚点，周/月线继续按完整日线聚合后再分页。`total`、`previousBarDate`、`nextBefore`、版本与逐根字段和整段读取一致；400 与 401 根样本分别返回最新 400 根、以及确实还能再取 1 根。
- **测试**：`python/tests/test_classification_service.py` 的 `TwoEntryReceiptTest`（跨页回执、并发/迟到导航、重放快照与单条历史）；`tests/workbench-render.test.ts` 的工单 03 用例（单股决定不重读队列、迟到读取、回执重放恢复、观察最后选择、点选立即取详情/行情、详情失败不渲染）；`tests/chart-joins.test.ts`（入组日映射）；`python/tests/test_market_service.py` 的 `SeriesWindowEquivalenceTest`／`ExactRootWindowTest`（日周月、两种复权、分页链、停牌/除权/空换手率、400/401 边界）。真实宿主定向核对见工单评论。

## 相邻行情与图表切换（图表导航工单 04，2026-12-14）

候选卡按当前轮的 `nextSecurityIds` 取后两只，观察卡按当前页的可见顺序取后两只。图表可见且空闲 120 ms 后开始串行预读，观察行悬停 150 ms 可优先预读。后台只调用行情首屏查询，不执行导航、补数或业务写入。切组、排序、翻页、切换轮次和隐藏页面会取消未启动的计划。正式点选可以复用在途读取。

每个工作台最多保留 8 份首屏，每份不超过 400 根，按证券、周期、复权区分。历史页只进入当前图表，补页时核对身份和行情版本。发布明细完整且不超过 100 只时按证券失效，其他发布整批失效。手动刷新、切换数据目录或 Core 实例更换首屏缓存；同一工作台内切换页签保留缓存，离开工作台时释放。视口按工作台、证券和用途保存在内存中，切换数据目录或 Core 实例时清空。隔离浏览器中将 `localStorage['dailyscreen.chart.prefetch']` 设为 `off` 并刷新页面可关闭后台预读，删除该项后刷新恢复。点选后立即发起的前台请求仍然保留。

用以下 PowerShell 命令复跑定向检查。两端顺序执行，使用独立的临时数据目录，避免安装器同时复制同一个包。脚本会安装到隔离 Profile，桌面侧使用官方内置宿主与独立浏览器。测试使用随包名单和交替涨跌的合成行情，包含人为延迟和同日修订响应。像素检查和截图会影响时延，正式计时见工单 05。

```powershell
npm run build
npm run pack:plugin
$env:DAILYSCREEN_VERIFY_CHART = '.local/acceptance/04-chart/frames'
$env:DAILYSCREEN_CHART_SIZE = '30'
$env:DAILYSCREEN_CHART_DAYS = '1000'
$env:DAILYSCREEN_CHART_COUNT = '2'
$env:DAILYSCREEN_CHART_WAIT = '450'
node scripts/isolated-host.mjs verify
node scripts/isolated-desktop.mjs verify
Remove-Item Env:DAILYSCREEN_VERIFY_CHART, Env:DAILYSCREEN_CHART_SIZE, Env:DAILYSCREEN_CHART_DAYS, Env:DAILYSCREEN_CHART_COUNT, Env:DAILYSCREEN_CHART_WAIT
```

## 行情、图表与业务统计（工单 03）

- **共用行情图与详情边界**：候选、观察、监控各自管理详情布局与导航，共用 `MarketChart`、笔记、组内星标与来源记录区块。观察详情用 `GET /observation/security` 读取首屏与来源分页，监控星标用 `GET /observation/memberships`；候选详情仍用 `GET /candidate`。图表支持缩放、拖动、「看更早」和视口恢复；缺失值不补零，首屏加载失败时显示原因及重试入口，历史补页失败保留已显示的同版本数据。旧 Core 兼容见[工单 09](../.scratch/2026-11-28-workbench-ux/issues/09-stock-detail-boundaries.md)。
- **单股更新**：详情里的「更新当前证券」走 `market.refresh`（`mode=single`），带原 `requestId` 可在响应丢失后核对回执；更新成功后重读图表并保留当前可见区间，失败保留旧图并给出数据中心入口。
- **数据中心**：展示自动/手动轮次、进度、逐股结果、失败原因与重试入口；可取消在途更新，失败项按同一轮次重试。轮次时间按北京时间显示，落库与协议仍用 UTC。自动补取由 `marketAuto` 控制，生产北京时间 16:30–22:30 每小时补取（22:30 最后一轮）并在白天启动时补更；隔离验收用 `DAILYSCREEN_MARKET_AUTO=0` 关闭。
- **接口**：`GET /dailyscreen/api/market/status`、`/market/series`、`/market/update`；命令 `market.refresh`、`market.cancel`。序列按前复权返回。区间统计界面已下线（设计有问题，2026-12-04 去掉卡片与 `/market/statistics` 路由）；Core 的只读 `market.statistics` 与 `market.analysis` 里的 `statistics` 字段保留，等重新设计后再接回界面。
- **边界**：自动补取未按真实墙钟跨 16:30–22:30 观察；完整宿主重启后的读回已由 08 用独立宿主进程冷启动补验（见本文件 08 节）。候选/观察列表不新增行情列，避免把行情混进筛选、排序和业务状态。

## Agent 协作、手动挂起与冲突裁决（工单 05）

业务写入仍走 02 的 Core 命令；本票补的是「哪条原生输入、按什么固定范围、由谁执行」的接线，以及人机相撞时的收尾。

- **交给会话（三个入口）**：个股详情（`kind:'security'`）、候选批量选区（`kind:'securities'`）、观察工作区当前组/全部（`kind:'observation-group'` 或 `securities`）。对话框列出目标 Session（优先 `ctx.sessions.list` 快照，`GET /collaboration/sessions` 兜底，都没有时允许手填）并显示 `describeScope`、来源与已应用条件；确认后 `POST /collaboration/deliver`，Core 生成 `deliveryId`/`token`/`draftText`（同一段正文由 TS `buildDeliveryDraft` 与 Python `build_delivery_draft` 逐字符一致，夹具是 `tests/fixtures/collaboration-draft.json`）。浏览器为每次交付生成 `requestId`，失败重试沿用同一个值；只有切换目标 Session 才换身份，避免「已落库但响应丢失」被登记成第二次交付。
- **草稿预填**：浏览器 `ctx.sessions.retain(id, {source:'dailyscreen.delivery'})` → `await ref.ready` → `ctx.conversation.input.requestDraftInitialization(binding, {prompt, whenDraftExists})` → `ctx.uiWorkspace.openSession(id)`。结果分 `applied` / `preserved` / `blocked` / `unavailable`（缺宿主服务）/ `failed`；只有 `applied` 才说「已填入目标会话草稿」，其余给出可复制正文与下一步。**宿主服务方法是类方法**：`retain` 读 `this.closed`，草稿初始化读 `this.snapshot`，导航依赖服务实例；取方法后必须绑定回服务对象，裸调用会丢 `this` 并报 `Cannot read properties of undefined (reading 'closed')`。**关联或打开草稿本身不授予写入**：原生发送后这条输入才固定依据。
- **固定输入依据**：用户发送后，Host 在 `agent/inbox/inserted`（非等待通知）解析正文里的 `dsi_<16 hex>` 标记并调 Core `collaboration.input.bind`；真正的闸门是 `agent/pre-step`（waterfall）：带标记的消息必须等绑定落库才放行，未就绪/找不到关联就 `{kind:'reject'}` 并在 `GET /collaboration/blocked` 留下可定位记录。不带标记的消息**不获得也不沿用**领域授权（同一 turn 后续工具循环的空消息步骤保留本 turn 已固定的 input，避免多步调用被误杀）。`pre-step` reject 会结算已领取消息，所以它只当安全网，不当暂停。子代理登记只接受 Host 传来的父会话**当前执行**输入 `parentInputId`（不是最近一条）；父尚未委派时先登记为只读，父输入绑定后再带真实值补登记，之后不漂移。
- **领域工具与 Skills**：`dailyscreen_read`（scope/candidate/queue/observation/notes/search/receipt）、`dailyscreen_decide`（later/dismiss/reclassify/cleanup/observe/skip/leave）、`dailyscreen_note`（create/update/delete）。root ctx 注册 + `when({agent})` 内存白名单 → 普通 Session 与未登记子会话看不到工具。参数是原生 JSON Schema，`output` 必填。Actor 由 Host 从真实调用填入（`sessionId`/`inputId`/`toolCallId`），Core 不接受模型自报；工具返回 `{requestId,status,receipt,result}`，失败返回 `{error:{code,message,nextStep}}`。本工单早期在会话关联时注册协作指引。现已改为[插件启用时统一注册内置 Skill](#增加内置-skill)，宿主缺少 `skills` 服务时会记录原因，工具仍可用。`kind=receipt` 先核对本次输入依据与回执归属：无活动输入、跨会话、同会话但写行属于另一条输入都拒绝。
- **写入门控与回执**：领域写入前 Core `collaboration.write.begin`（外层 requestId 是 `write.begin:<领域id>`，两者不能相同），核对会话已关联、未挂起、输入依据存在、对象都在固定范围内（一次交付最多 500 只），结束后 `collaboration.write.settle` 记真实结果。同 `requestId` 重放只产生一次效果；begin 的请求身份只含 domain requestId/session/input/objects，`toolCallId` 是传输细节，换一次工具调用重试仍读回同一条写入；越界是 `out-of-scope`，挂起是 `session-held`。传输超时/断链时先按原 requestId 查回执：有回执按已提交结算并返回同一结果，没有回执保留在途并返回 `write-unknown`，绝不把未知结果记 `failed`；Core 启动时 `reconcile_writes` 再按真实回执把遗留的 `inflight` 收成 `committed` 或 `failed`。
- **手动挂起与显式继续**：Core 先持久 `held`，Host 再上原生控制——`agent.cancel({kind:'user'}, {keepInbox:true})` → `await agent.whenIdle()` → `agent.runMaintenance(signal => 占位 Promise)`，后续输入留在原生 inbox；`maintenance` 期间公共 `status` 仍是 `idle`，只用 Adapter 自己的标记判断。继续时 Core `collaboration.resume` 再 resolve 占位，队列按宿主实际状态继续。等待 idle 期间用户已点继续时，旧挂起流程用 state 身份校验后直接放弃，不会迟到地再建立 maintenance。重启/重载后从 Core 回填关联与挂起（`restore()` 在 worker 就绪、`agent/created`、协作面板读取时触发）。
- **冲突裁决**：人工 `/execute` 撞上同对象在途 Agent 写入时，Core 登记 pending 冲突并返回 `status:'conflict'`（**没有回执、没有提交**）；浏览器把它显示为一条「没有提交、已在协作面板登记」的提示并提供打开面板，不会自动重试。一次人工请求命中多个对象时只登记一条冲突，保存全部对象与全部在途 Agent 写入；`choose/commit` 返回 `sessions`，人工优先挂起全部相关会话，`commit` 等全部对象都没有在途写入才提交，Agent 优先只释放本冲突建立的占位。工作台「协作」面板给两个选择：`Agent 优先，继续任务` 撤销这次待提交人工请求；`人工优先，暂停任务` 先把冲突置 `awaiting-agent` 并挂起相关会话，等写入结算后由浏览器轮询 `POST /collaboration/conflict {action:'commit'}`，Core 重新读取最新事实、刷新过期 `expectedRevision`/`expectedGroups`，**经同一命令实现**提交人工动作，并仍按**原载荷指纹**保留真实回执。原 `requestId` 是重试身份：待裁决时换内容返回 `request-conflict`，`agent-wins` 后再用同一 requestId 重试会被拒绝，不能借重试提交已撤销的动作。未结算返回 409 `agent-still-writing`；已提交事实不回滚。Core schema 13 为冲突补 `human_fingerprint`/`objects_json`/`agent_writes_json`；v12 库首次启动自动加列，旧行按主对象/主写入回退。
- **子代理**：`subagent/start` 登记父子（`runId/provider/parentSessionId/child/id/local/parentInputId`），子会话范围取父输入的子集，回执保留实际执行者；未登记的会话即使继承历史也没有范围。Host 从父会话当前活动输入取 `parentInputId`，父执行 A 时已入队的 B 不会被误当成父范围。外部 ACP/SDK provider 只登记关系，不宣称已支持领域工具。
- **读取入口**：`GET /collaboration/overview`、`/collaboration/session?sessionId=`、`/collaboration/sessions`、`/collaboration/blocked`（最近被 `pre-step` 拦下的执行及原因，内存诊断，重启清空）；`collaboration.overview/session/input/conflicts` 四个 Core 读取。`overview` 带 `factsRevision`（回执数 + 最新回执行），工作台 20s 轮询据此发现两次轮询之间已提交的写入。错误码映射：`out-of-scope/input-missing/input-not-ready/token-mismatch`→400，`session-held/write-conflict-pending/conflict-state/agent-still-writing`→409，`session-not-linked/delivery-not-found/conflict-not-found`→404。

验证入口：`pnpm run pack:plugin` 后用 `node scripts/isolated-host.mjs verify` 跑隔离 Web 宿主（协作断言在 `scripts/lib/collaboration-check.mjs`）。Core 规则用 `python -m unittest discover -s python/tests`（含 `test_collaboration_*`），Host/Client 用 `pnpm test` 与 `pnpm run typecheck`。

隔离 Web 宿主上实测到的协作事实（`0.2.2-rc.5`，证据在 `.local/acceptance/05/`）：

- 交付发送 → Core 输入依据落库 **21ms**；`resume` 返回到被挂起的消息被原生领取（`turn/start`）**222ms**。
- 挂起期间消息进入原生 inbox（`agent/inbox/spliced`）后 2.5s 内没有 `turn/start`；`hold` 返回 `native.held=true`，`resume` 返回 `held=false` 后才有真实结算。
- 原生 UI 的自动化入口：`button[aria-label="新建会话"]` 建会话、`[data-conversation-session]` 读 sessionId、`[data-composer-seat] [data-composer-input="true"]` 是 Lexical composer（聚焦后 CDP `Input.insertText` + `Input.dispatchKeyEvent` Enter 发送）；页头诊断按钮用 `.ds-diagnostics-trigger`（「协作」按钮也在 `.ds-tools` 里，不能按位置取）。
- 隔离 profile 没有模型凭据，原生 turn 在模型请求处以 `MISSING_CREDENTIAL` 失败；工具声明/调用、Skills 的模型可见性、真实冲突裁决与子代理实测因此不在本轮覆盖内（见工单 05）。


## 原生会话工作台与页面对象引用（后续工单 01）

同一份 React 工作台注册在两个宿主位置：`main`（侧栏 DailyScreen 条目）与 `sidebar.right.pane.tab`（会话右栏）。会话内入口是右栏「开始」页里与工作区文件、新建终端、浏览器同级的「DailyScreen 工作台」卡片（页签类型自带的 `guide` 条目，排在浏览器之后），不放进「更多工具」子菜单；会话页头不再占入口，挂起/继续放在「插件设置 → 运行与诊断 → 协作诊断」。宿主缺少右栏服务时只有主区，既有业务不受影响。

- **共用壳**：`src/client/workbench.tsx` 承载六个业务页、查找、诊断与协作面板；`data-dailyscreen-surface="main|session"` 区分挂载面，页签/视图偏好按面隔离（`dailyscreen.workbench.tab` / `…tab.session`）。右栏根高度 100%、内部滚动，按容器宽度切换紧凑布局；工作台样式只注入一份。
- **列表内点选与外部详情**：候选列表点开详情由 `candidate.view` 定位并标记已查看；观察列表点击即选中，由 `observation.focus` 保存该范围的位置（按宿主 Profile 与观察范围各存一份）。全局搜索、监控提醒、统计与研究成果等外部证券引用统一打开独立「证券详情」浮层（只读 `security.detail`），不切换业务页签、不写候选队列位置、观察位置或查看标记，关闭后恢复原页面与滚动位置（Spec Q47，工单 02）。返回列表恢复滚动位置与行焦点。
- **页面对象引用**：个股详情「附上引用」→ `POST /collaboration/reference` 在 Core 固定对象与插入时条件（`refId` 为 `dsref_` + 12 位十六进制；同一会话同一对象同一条件复用同一条引用）。浏览器通过宿主作用域事件 `slash/input-insert-reference` 把引用 chip 插入当前会话输入，chip 可见、可删除，用户自行输入和发送。
- **序列化**：发送前宿主按引用 source 调 codec，生成 `<dailyscreen-context ref="…" object="…" label="…" />`。序列化失败（Host 读不到引用）时宿主管线保留草稿并在输入区显示「引用不可用」，绝不降级成普通文本。
- **逐消息绑定**：`agent/inbox/inserted` 解析正文引用并执行 `collaboration.reference.bind`，按 `(session_id, native_message_id, ref_id)` 幂等；`agent/pre-step` 等待绑定落库。只读引用不授予写权限，`write.begin` 仍按交付输入核验实际范围。绑定失败不拦会话：`GET /collaboration/blocked` 的 `contextIssues` 留诊断，读取工具返回 `context-unavailable`。不提供按请求体消息身份写入的 HTTP 绑定入口，消息身份只来自宿主真实的原生入队事件。
- **读取**：`dailyscreen_read` 新增 `kind: "context"` 与 `contextRef`；单引用可省略，多个不同引用必须显式指定，未领取或不可用的引用返回 `context-unavailable`。
- **协作入口**：删除工作台 20 秒 `/collaboration/overview` 状态轮询；改为窗口 focus/visibility、会话原生 turn 结束（隐藏时也推进信号，重新可见补读）与页头「刷新」触发的按需回读。候选与观察页可见时另每 20 秒只比较一次协作事实签名（`factsRevision` 与冲突/写入计数），签名变化才回读业务视图，用于补上其他会话 Agent 写入；overview 仍只在协作诊断按需完整读取。「协作」从页头移入「插件设置 → 运行与诊断 → 协作诊断」，挂起/继续也在该面板里操作；写入冲突提示把 `conflictId` 留存在会话存储中，刷新后仍可直接打开诊断并定位该冲突。
- **绑定失败与回读（0.8.0-native.6）**：绑定失败除工具返回 `context-unavailable` 与 `/collaboration/blocked` 的 `contextIssues` 外，会话面工作台按 turn 结束/焦点/可见性读取诊断，显示「有 N 条引用未绑定到消息」并可打开协作诊断；协作诊断面板新增「引用未绑定」小节。引用条件补齐候选队列 `result`（暂不关注/已清理）。数据中心行情轮次签名（runId/状态/待补数）变化时并入候选/观察 facts token，使行情更新后共用视图按同一信号回读。
- **评审修复（0.8.0-native.7）**：移除客户端未使用、且用请求体消息身份构造 Agent 身份的 `POST /collaboration/reference/bind`，消息绑定只由宿主原生入队事件发起；隔离模型配置改为先备份原补丁与凭据原状、收尾按原状还原并检查 `restored`；右栏隐藏时 turn 结束也推进回读信号；候选视图偏好按挂载面显式读写，不再由焦点推断；卡片队列行点击只打开临时详情，不写 `candidate.view`；其他会话写入通过 20 秒协作事实签名比较触发候选/观察回读，已打开临时详情随同一信号只读刷新；写入冲突把 `conflictId` 留存在会话存储并可在面板定位。`verify:restart` 的取消换引用断言改为“取消消息用 ref2、重发用不同 ref1”。
- **新建分析会话**：独立主区页头「新建分析会话」用 `uiWorkspace.connectWorkspace` 创建/复用空白会话并导航，`sidebarRight.mounted` 变为该会话时自动打开右栏工作台；服务缺失或失败给出中文原因与下一步。会话恢复与挂起仍由 Host 在启动和会话生命周期恢复。
- **接口**：`POST /collaboration/reference`、`GET /collaboration/reference?refId=`、`GET /collaboration/context`；Core 命令 `collaboration.reference.fix` / `collaboration.reference.bind`，读取 `collaboration.context`；Core schema v17 新增 `collab_references` 与 `collab_reference_bindings`。绑定只由 Host 的原生入队事件触发。
- **跨界面一步附引用**：锁定版没有普通发送自动附加引用的公开接口（[ADR 0002](adr/0002-native-page-object-reference.md)）。独立主区「新建分析会话」只负责创建并导航；引用需在目标会话右栏的个股详情里显式插入。Web 实测结果记录在工单 01 评论；官方 Electron 的右栏入口、附引用与读回已由用户确认，重启后的草稿/挂起流程仍只在隔离 Web 核对。
- **验证入口**：`tests/collaboration-contract.test.ts` 与 `python/tests/test_collaboration_reference_parity.py` 逐字符核对同一份序列化夹具；`tests/collaboration-adapter.test.ts`、`tests/collaboration-routes.test.ts` 覆盖 Host 入队绑定、pre-step 不拦截、读取工具与四条路由；`python/tests/test_collaboration_references.py` 覆盖 Core 幂等、跨会话拒绝与写入门控；`node scripts/isolated-host.mjs verify` 增加真实浏览器的右栏工作台、chip 插入、序列化失败保草稿、入队绑定、多引用与绑定失败继续断言；`node scripts/isolated-host.mjs verify:restart` 用真实模型长轮次核对排队消息编辑保留引用、删除后换引用重发，以及同端口宿主重启后的草稿引用恢复与冷启动挂起/冲突恢复（会临时复制当前桌面模型配置与凭据到隔离 profile 并恢复）。真实模型核对也可用 `node scripts/isolated-host.mjs model` / `unmodel` 手动准备（隔离 Home 原凭据备份恢复）。
- **右栏「开始」页入口（`0.8.0-native.24`，`0.8.0-native.25` 封版重打）**：页签类型自带 `guide` 卡片（order 40，排在文件 10、终端 20、浏览器 30 之后），不再注册 `sidebar.right.tab.guide.actions` 入口行；「更多工具」只保留宿主的浏览/创建插件。隔离 Web 与官方 Electron 内置宿主的安装后页面 DOM 核对见 `.local/acceptance/2026-11-27-sidebar-guide-entry/`；用户已在当前 Electron 窗口重载后目视确认卡片同级与点击。`.25` 只删除了已无调用的 `requiredVersion()` 并重打版本，入口行为不变。

## 引用范围行情与普通成果文件（后续工单 02，2026-11-26）

引用范围内的行情与需要留存的成果走 DSH 自己的会话、文件与执行权限，不再登记结构化成果。

- **行情读取**：`dailyscreen_read` 新增 `kind: "market"` + `securityId`。Host 按本条输入已领取的页面对象引用并集确定可读证券；没有引用时退回已交付范围；范围外返回 `out-of-scope`。Core 新增只读 `market.analysis`，在一次读取事务内返回日线窗口、真实换手率、区间统计与覆盖，字段含 `requested/applied/actual`、`window{returned,limit,total,earlierAvailable,nextBefore}`、`statistics.coverage`（缺失日期与换手率覆盖）、`source`、`turnoverSource`、`seriesVersion`、`adjustLabel`、`upToDate`、`marketDataAsOf`。`before` 是排他游标，分页不改变统计范围；无行情或前复权失败时 `available:false`、`marketDataAsOf:null` 并保留原因，不补值。上限按 Core 的 1000 根/页。`read_series` 与 `read_analysis` 共用同一份日线/因子/换手率装载与时效判定，避免复权锚点和缺失口径分叉。
- **工作台人工编辑**：同源 `/research-file` 写请求按宿主 Peer 的 `principal.kind === 'owner'` 鉴权。手动保存仅限当前工作区 `dailyscreen/outcomes/` 下已有的 Markdown、HTML 和项目目录中的 Skill，使用 `replaceIfVersion`。复制内置方法使用 `createIfAbsent`。这三种操作单次请求 `workspace-write`，不修改会话权限。切换会话后需返回原会话才能保存草稿。
- **普通成果（`dailyscreen_outcome`）**：`prepare` 固定生成时间与北京时间时区、稳定证券身份、实际采用区间、形成缘由与行情数据截至日（多对象取最早），返回人读戳与机器标记；`save` 用同一份戳渲染 Markdown/HTML/Word/PDF，文本经 `ctx.fs.writeText`、二进制经 `ctx.fs.writeBytes` 写入，两者均由宿主按当前会话的 `sandboxPolicy` 创建父目录并原子写入，返回实际路径、`create/update` 与写后 `validation`；`validate` 按路径读回并核对机器戳与**可见**对象、区间、截至日与缘由。默认目录为工作区 `dailyscreen/outcomes/`，可用 `path` 指定。失败码 `file-write-failed`、`sandbox-denied`、`file-read-failed`、`not-ready`、`market-read-required` 都带实际路径和可重试下一步。
- **戳与行情同源**：`prepare`/`save` 只复用本会话已完成的同 `securityId`+`start`+`end` 行情读取，不重新取数；缺少读取时返回 `market-read-required`，先让模型按同一区间读取。这样分析后补齐的尾部行情不会把旧正文盖上更晚的截至日。戳校验同时核对实际范围方向、是否落在请求区间内、对象截至日是否等于实际末日、整体截至日是否为对象中最早值，以及文件可见文本是否与机器戳一致。
- **正文与版式**：模型写 Markdown 风格正文，渲染器负责标题、戳、正文与四种格式的版式；HTML 与 Word/PDF 的正文转义与分页由渲染器统一处理。PDF 使用非嵌入 `STSong-Light`/`UniGB-UCS2-H`，依赖阅读器的 CJK 字体替换；docx 是真实 OOXML（store ZIP），样式关系齐备。
- **验证入口**：`tests/collaboration-market-outcome.test.ts`（引用并集、`contextRef` 收窄、范围拒绝、无行情、prepare/save/validate、戳绑定同源读取、可见戳不一致、四种格式与失败路径）、`tests/outcome-stamp.test.ts`（区间倒置/越界/无行情带截至日/多对象最早截至日）、`tests/outcome-files.test.ts`（渲染/提取/分页/转义）、`tests/outcome-writer.test.ts`（`writeText`、`writeBytes`、会话权限、写入条件、失败和读回校验）；Python `python/tests/test_market_analysis.py`（单股、默认统计与工作台一致、分页、部分覆盖、无行情、区间外截至日、前复权失败截至日为 null、换手率来源、周线一致）。宿主链路由 `node scripts/isolated-host.mjs outcome` 与 `node scripts/isolated-desktop.mjs outcome` 用真实模型与真实文件核对；两者都会临时复制当前桌面模型配置并在结束后恢复，临时把隔离 profile 的默认工作区指向隔离根内的 `outcome-session-workspace/`（成果因此可走原生 `@` 补全），结束时用预先构造的四个路径逐项核对真实路径与重解析点后清理，恢复工作区并删除空目录，不写日用 DSH 工作区。
- **两端实测（`0.8.0-native.9`）**：Web CLI 与官方 Electron 内置宿主运行态均已通过同脚本的读取、四格式保存、浏览器打开、原生 `@` 文件引用与跨会话续谈断言；Word（docx）另用 Microsoft Word 16.0 实际只读窗口打开并读取正文核对；实际 Electron 窗口中四种格式均由用户确认可在右侧栏打开阅读，文件引用 chip 均可点击/引用。
- **受限会话实测（`0.8.0-native.25`）**　设置 `DAILYSCREEN_OUTCOME_PERMISSION_MODE=workspace-write` 后，Web 与官方 Electron 内置宿主各通过 138 项断言。包含四格式写后校验、工作区外 Word 写入被沙箱拒绝、跨会话引用读回。Windows 数据盘上的隔离工作区须允许当前账号完成 DSH 沙箱 ACL 准备，本轮只为新建验收目录补足权限。 [工单 02](../.scratch/2026-11-25-monitoring-and-native-workbench/issues/02-agent-market-and-workspace-files.md) · [DSH 同版本讨论](https://github.com/deepseek-ai/deepseek-harness/discussions/13864)

## 监控、组内星标与周期复盘（后续工单 03，2026-11-26）

监控在现有 Core worker 内运行，读取 Market 已提交行情并在读取事务结束后计算。工作台新增「监控」页签（观察组与数据中心之间），提示详情可附原生引用、设置组内星标，并可留存周期复盘。

- **规则与版本**：六条规则 `R1/R2/R3/R5/R6/R9` 由 Core 确定性执行（`python/src/dailyscreen_plugin/monitoring/rules.py`）。每条规则有稳定身份与版本化配置；`monitoring.rule.update` 提交 `{ruleKey, expectedVersion, enabled?, params?, scope?, note?}`，过期版本返回 409 `state-conflict`，新版本用于后续运行，历史版本与已发布结果保留。默认参数：R1 窗口 10、累计涨幅 ≥5%、收盘最大回撤 ≤6%、范围状态 `later/dismissed/cleared`；R2 窗口 20；R3 前量窗口 5、放量 1.8 倍、同向 2%；R5 窗口 20、回撤 8%、修复 4%；R6 窗口 5、走强广度 60%、转弱广度 40%、中位数 ±2%、最少可评估 3 人；R9 布林窗口 20、回看 60、带宽阈值 10%。R1 的试算参照是 9 月 30 日真实批次的第 10 个交易日（5/10/20 日试算命中 5/2/2 只），实际采用的版本与证据见下方回放与工单 03。
- **真实批次回放**：用 Lite 留存的真实批次 `wencai-api-20260910.csv`（84 行、去重后 42 个代码；识别 41 只，920268.BJ 未在权威证券库中而跳过 1 个；41 只全部归为暂不关注）与东方财富前复权日线（2026-08-01–11-25，41 只全部取到）回放 R1：入选日 2026-09-10 收盘为基准、第 10 个交易日 2026-09-24 评估，41 只可评估、4 只命中（002011 +7.15%/回撤 4.61%，002913 +22.27%/4.47%，300154 +5.86%/4.34%，601579 +56.93%/3.42%），601579 同日同时命中 R2；R5 命中 1 只。R3、R6、R9 在该区间分别没有命中/未覆盖/窗口不足，证据文件 `.local/acceptance/03/r1-calibration-csv-20261126T202742.json`。另一份 2026-11-18 真实批次只有 5 个交易日后行情，按 5 日窗口回放没有命中；9 月 29/30 批次未在本工作区留存，spec 中的 5/10/20 日试算数字保留为参照。脚本 `scripts/calibrate-monitoring.py --sample csv|xlsx`，使用独立校准数据目录与可重放缓存；运行输出里的 Market 轮次 `failed` 来自真实换手率缺失，日线已按实际结果发布。交易日历未缓存到评估区间时按已提交日线的日期并集核对窗口，并在 coverage 里标 `tradeDateSource=bars`，避免把“日历没缓存到那么早”误判成全部数据不足。
- **评估身份与发布**：身份为 `sha256(规则版本 + 目标评估日 + 对象范围摘要 + 实际使用数据摘要 + 评估区间交易日摘要 + R6 窗口起点)`。同一身份重跑读回已有结果；若该结果此前已被同日新结果标为 `superseded`，复用会恢复它发布并把当前 `published` 行降级（更正后回退不再展示过期结果）。行情补数/更正或规则新版本产生新结果并归入原评估交易日，同一 `(ruleKey, targetDate)` 只保留一条 `published`，旧行标 `superseded` 但保留给已留存复盘。R6 首次评估固定组内成员范围（`monitor_group_scopes`），补数重评沿用，不因后续成员变化重算；R6 用市场交易日历对齐同一评估日的窗口起止日，成员须在两个边界日都有日线，边界缺失计入数据不足。对象范围为空的规则也发布空评估（`subjects:0`、`insufficient`）；结果分开记录组内总数、可评估、命中与数据不足。每条规则区分 `evaluated`（可评估）、`insufficient`（数据不足/窗口不够）与 `unknown`（R1 缺少评估时归类证据），空列表据此区分无命中与覆盖不足。R2/R3/R5/R9 按实际窗口的每个交易日检查日线，缺日不用更早 bar 凑根数；覆盖按规则实际窗口的月份核对，窗口外月份未缓存不会把已知的窗口内缺日藏掉；窗口自身月份未缓存时用已提交日线并集，coverage 标 `tradeDateSource`。
- **运行时机**：worker 启动后（首次延迟约 2 秒）及每次 Market 轮次结束（含失败/取消）由监听器唤醒检查；检查最近 5 个交易日的缺失评估、最新交易日的数据签名变化（补数/更正）与规则版本变化；签名变化时也重评最近 `pending_days` 内已发布但可评估为 0/数据不足/未知的日期。是否已处理按每条评估最近一次核对时保存的行情签名（`monitor_evaluations.checked_signature`，schema v20）判断：无关日期的普通轮次或失败轮次不会把仍待补的日期标成已处理；同一依据被重跑读回时也更新这个签名，避免每轮重复补评。`monitoring.run` 先落 `queued` 运行记录再入队，返回 `{status:"accepted", runId, targetDates}`，由监控后台线程用独立 SQLite 连接执行，worker 请求循环不被长评估占用；无到期日/无行情仍直接返回 `up-to-date`/`no-data`。Market 不受监控结果影响。
- **读取与命令**：读取 `monitoring.status/hits/hit/rules/reviews/review/signal/dates`；命令 `monitoring.run`、`monitoring.rule.update`、`monitoring.review.save`、`monitoring.hit.view`（只记已浏览时间与回执，不改变列表位置与顺序；列表按证券身份稳定排序）。HTTP 路由 `GET /dailyscreen/api/monitoring/status|hits|hit|rules|reviews|review|signal|dates` 与 `POST …/run|rule/update|review/save|hit/view`。`hits` 默认最近已评估交易日，同股同日多条规则合并为一行并展开各条依据；支持 `securityIds/groupIds/evaluationIds` 在合并与分页前过滤（Agent 的固定范围不会因先分页而漏报），传 `evaluationIds` 时从固定评估读回旧结果；`viewedAt`/`isNew` 区分未读与浏览后证据变化，`newRuleKeys` 给出新增原因/方向；新增判定比较前一次同规则结果（含未命中，所以「命中、未命中、再次同向命中」的第三次算新命中），`includeViewed=false` 也保留已浏览但证据已变化的新依据。`hit` 返回逐规则测量值、阈值、覆盖、原因、前次结果与行情截至日。`status` 带 `running/queued`；`signal` 给工作台按监控发布状态回读（含规则版本）。`dates` 按日期范围返回已评估日（最多 400 天）。
- **组内星标**：星标仅作为记忆提示，保存在实际观察关系 `(groupId, securityId)`。升级会清除旧星标理由，保留星标状态和独立笔记。`observation.star.set` 核对观察关系与读到的组版本，在同一事务保存、推进组版本并写含前后值的回执；同一 `requestId` 重放读回原回执。未入组时走 `observation.observe` 的 `starGroupIds` 在加入时加星；移出再重新加入是新关系、默认普通观察。`candidate.detail.groups` 与观察列表带出星标；详情中的星标按钮读取 `observation.memberships`，不再组装来源、归类记录、笔记和行情。
- **周期复盘**：工作台把当前浏览到的命中结果 ID 随 `monitoring.review.save` 提交（`resultIds`），复盘按显式结果 ID 固定；未带 ID 时才回退到按日期范围与规则/组/证券筛选。`monitoring.review` 按固定 ID 逐日读回（同一天多规则仍合并、跨日不合并），补数、新版本或重新打开不改变原版；没有可固定的命中时工作台阻止留存并说明原因。复盘结果行标为已固定（`isNew:false`），保留实际浏览记录。
- **Agent 与引用**：`dailyscreen_business` 的 `action:"star"` 指定目标组、证券和星标状态；星标在 `group_id` 存在时必须等于本次委派的组，证券与目标组都要在范围内，未提供组委派不再放行。`dailyscreen_monitor` 支持 status/hits/hit/rules/run/rule.update：status/rules 为全局只读，不要求委派；仅带监控页面引用时 hit/hits 按引用固定的 `evaluationIds`/评估日读回当时依据（补数后仍读旧结果，`fixed:true`），多引用用 `contextRef` 选择；有委派时提示读取按输入固定的证券/观察组在 Core 分页前过滤（无证券的 `monitoring` 委派只给规则与状态）。`rule.update` 先 `collaboration.write.begin`、本次输入需固定 `monitoring`（规则管理）范围，可带 `scope` 调整 R6 的观察组范围。`ScopeKind` 增加 `monitoring`；规则页新增「交给会话调整规则」入口（来源 `monitoring-rules`）；页面引用来源增加 `monitoring-hits`，`conditions.filters.monitoring = {targetDate, ruleKeys, evaluationIds}` 由 Core 校验并进入原生引用序列化。工作台监控页按 `monitoring.signal` 发布签名回读；运行按钮提交后轮询回执/`status.running` 再读结果。
- **验证入口**：`python/tests/test_monitoring_service.py`（异步运行/信号/过滤分页/固定评估/历史日期、R1 发布/范围/未知证据/重跑、六规则边界样本、同日合并、跨日复盘读回、R6 单日对齐与固定成员、星标回执/过期版本/移出再加入、Agent 组与证券范围）、`python/tests/test_monitoring_evaluation.py`（补数重评、按日期覆盖、R6 日历身份、新增判定与证据摘要）、`tests/monitoring-routes.test.ts`（路由、`signal/dates`、`resultIds`/`scope`）、`tests/workbench-render.test.ts`（监控页挂载、复盘预填、只读打开候选与新增徽标）、`tests/collaboration-adapter.test.ts`（工具可见性、引用固定读取、监控读取/委派范围）；`pnpm test` 271 项、Python `unittest` 479 项。真实批次回放见 `scripts/calibrate-monitoring.py`。
- **未覆盖**：官方 Electron 的监控/星标/复盘窗口点击、真实 Agent 在原生会话中仅带引用读取固定结果或经 `dailyscreen_monitor` 调整规则、接受式异步运行在真实监控页的点击轮询、9 月 30/29 批次的实际行情回放（本工作区没有留存批次及后续行情）、R3/R6/R9 的真实样本覆盖仍待补。Web 端由隔离宿主验收覆盖工作台加载与既有业务回归，新增监控页、星标、复盘预填、规则委派与运行轮询只做了构建/挂载与组件级核对，浏览器点击断言见工单 03。
- **2026-11-26 评审修复**：复盘留存改为固定浏览到的结果 ID（无命中时阻止留存）；已浏览提示只记时间与回执、不改变列表位置与顺序；对象范围为空也发布空评估；同一身份复用会把曾被标 `superseded` 的结果恢复发布并降级同日旧发布；R6 按同一交易日区间对齐窗口边界；Agent 星标要求组委派覆盖实际目标组，监控读取收窄到本次输入证券或观察组；规则页新增「交给会话调整规则」委派（来源 `monitoring-rules`），`rule.update` 支持 `scope`，R6 观察组范围可编辑；个股/观察组可预填周期复盘；`monitoring.run` 正常路径的回执与运行结算同事务；迁移只忽略 v18 已知重复列。测试：`pnpm test` 263 项、`python -m unittest discover -s python/tests` 456 项。隔离 Web 宿主 `node scripts/isolated-host.mjs verify` 全量通过（`.local/verify-host-03f.log`；本轮使用新的隔离数据目录，复用旧目录会命中上一轮同名研究会话的原生绑定记录而误报）。
- **2026-11-26 第二轮评审修复**：`monitoring.run` 改为受理后由后台线程执行（`accepted` + `runId`，`status.running/queued`，worker 仍可读/关闭），回执随后台结算写入；新增 `monitoring.signal`，工作台监控页按发布签名回读，不再只靠 Market 签名；`hits` 的 `securityIds/groupIds/evaluationIds` 在分页前过滤，Agent 固定范围不再漏报；仅带监控页面引用时 `dailyscreen_monitor` 的 `hit/hits` 按引用固定的 `evaluationIds` 读回当时依据（`fixed:true`），status/rules 不再要求委派；新增 `monitoring.dates`，复盘按任意评估日范围浏览（最多 400 天，不受最近 60 天限制）；补数后自动重评最近已发布但数据不足/未知的日期；R2/R3/R5/R9 按 Market 交易日历（日历未覆盖时用已提交日线并集）核对该窗口每日都有 bar，缺日不再用更早日线凑根数；评估身份加入评估区间交易日摘要与 R6 窗口起点，日历更正会发布新结果；`monitor_hit_views` 增加证据摘要（schema v19），`isNew`/`newRuleKeys` 区分新命中、新增原因与方向变化，已读后补数新证据重新标新；个股/观察组可只读打开候选并在详情内加入观察、加星。测试：`pnpm test` 271 项、Python `unittest` 479 项。隔离 Web 宿主 `node scripts/isolated-host.mjs verify` 全量通过（`.local/verify-host-03h.log`，新隔离数据目录；同版本另一次运行在“重新启用”阶段的工单 01 原生 turn 断言偶发等待超时，复跑通过）；官方 Electron 内置宿主 `node scripts/isolated-desktop.mjs verify` 通过（`.local/verify-desktop-03.log`，不启动 Electron 窗口）。
- **2026-11-26 第三轮评审修复**：`monitoring.run` 先核对同一 `requestId` 是否已在队列/运行中，再计算待评估日期；后台自动补齐到期日后，原请求的重试仍读回同一 `accepted`，不会提前写 `up-to-date` 回执。受理时先在与入队同一临界区写入 `queued` 运行记录，`runId` 不再只存在于内存；Core 对未结算的异步命令返回顶层 `status:"accepted"` 与 `receipt:null`（不再把临时回执标成 `committed`），worker 关闭时未开始的受理按失败轮次收尾，`monitoring.status` 的 `recentRuns` 仍能找回该 `runId`。待补判断改看每条评估最近一次核对时保存的行情签名（schema v20 新增 `monitor_evaluations.checked_signature`；重跑读回同一依据也更新它），无关日期的普通轮次与失败轮次不再把已补齐的日期标成已处理，也不会因全局行情变化每轮重复补评。行情覆盖改为按规则实际窗口的月份核对（窗口外的 9 月日历缺失不再把 10 月 16 日至 11 月 13 日窗口切换成日线并集而丢掉已知的 11 月 12 日缺日）；窗口自身未缓存时才退回日线并集。新增判定比较前一次同规则结果（含未命中，支持「命中、未命中、再次同向命中」的第三次算新命中）；`includeViewed=false` 保留已浏览但证据摘要已变化的新依据，提示详情在 `isNew` 时重新记录浏览摘要。工作台收到监控发布信号时同时重读规则版本，规则页不再用缓存旧版本提交。测试：`pnpm test` 272 项、Python `unittest` 487 项。真实批次复跑仍为 R1 41 可评估、4 命中（`.local/acceptance/03/r1-calibration-csv-20261126T224431.json`，清空监控结果后按当前代码重算）。隔离 Web 宿主 `node scripts/isolated-host.mjs verify` 全量通过（`.local/verify-host-03k.log`，新隔离数据目录 `data-03-round5`）；官方 Electron 内置宿主 `node scripts/isolated-desktop.mjs verify` 通过（`.local/verify-desktop-03c.log`，使用新桌面数据目录 `data-03-round3`；默认 `data` 目录会保留上轮固定输入与会话绑定，重复使用会在工单 06 绑定断言处返回 400，属验收数据目录残留，换新目录后同一 `.14` 包通过；不启动 Electron 窗口）。

- **2026-11-27 最终审核修复**：schema v21 把手动评估的 `requestId` 和请求摘要保存到受理记录，重启后仍按原身份核对。Agent 工具受理时返回 `receipt:null`，未知传输结果按原请求查终态回执并核对命令和会话。工作台等到该回执才展示本次评估结果。行情覆盖保留已缓存月份的交易日，其余月份才以已提交日线补充日期，日历修正也计入复评签名。验证和剩余验收项见[工单 03](../.scratch/2026-11-25-monitoring-and-native-workbench/issues/03-monitoring-stars-and-period-review.md#2026-11-27-最终审核修复)。

## 业务统计（后续工单 04，2026-11-27）

监控页新增「业务统计」页签；导入、归类与观察组共用日期范围，按北京时间自然日、周一至周日和自然月分桶。周期复盘的「查看同期业务统计」把同一日期范围带入统计。

- **读取入口**：Core 新增只读 `stats.business` 与三类明细 `stats.import.items` / `stats.classification.items` / `stats.observation.items`；HTTP 路由 `GET /dailyscreen/api/stats/business|import/items|classification/items|observation/items`。`stats.business` 必填 `start`/`end`（最多 400 天）与 `granularity=day|week|month`，观察组可按 `groupId` 只看一组；明细与汇总使用同一日期范围与分桶口径，`offset`/`limit` 上限 200。
- **口径**：导入用已保存的 `import_date` 与成功发布批次，分别统计发布批次、去重证券、按日入选、首次入选（全局最早入选日落在该期）、跨日再次入选、区间内多次入选、来源行（同一证券同日每个来源各一行）、批次内重复行与同日多来源证券；周/月桶按周期重新去重，不把日桶相加，范围只覆盖部分周/月时返回实际起止日并标 `partial`。归类按 `candidate_history.acted_at` 的北京日期统计成功动作与涉及证券（含周末），`reopened` 单列为重新入队；期末状态按候选首次入队（初始待归类）与处理记录回放到该桶实际截止日，清理等未列动作归入 `other`。候选首次入队按创建（发布）时刻归属：问财链接次日补录仍占用原导入日，但统计到实际发布日。观察组新增 schema v22 `observation_membership_events`：`observation.observe/skip/leave`、`observation.membership.save` 与 `observation.group.delete` 在关系写入的同一事务追加加入/移出事件（含组名快照），迁移只回填没有加入事件的旧关系；统计按事件回放各期期末成员，全体观察组按证券去重，跨组移动用「期末仍在观察范围但组集合变化」判断（同一次操作首次同时加入多组不算移动），删除组保留当时组名并显示 `deleted`。覆盖缺口按迁移时刻判断：跨过缺口或落在缺口当天的加入/移出/净变化返回 `null`，期末成员仍可按截止日核对；更早周期的期末状态/成员返回 `null`，`coverage.note` 说明缺口。
- **工作台**：`src/client/business-stats.tsx` 提供导入/归类/观察组三个视图、日期范围与日周月切换、时点选择；折线看期末走势与每期去重证券，分组柱比较各期动作量，饼图看状态分布或各组期末占比。点汇总数字打开批次、证券或动作明细，点柱、线、饼按对应周期区间与同一筛选打开明细（「其他动作」柱带动作筛选，待归类折线打开「待归类 + 稍后处理」清单）；观察组期末人数、折线和饼图可打开该时点的成员证券清单。关闭明细或在途期间切换日期/观察组会作废旧请求，迟到响应不会重新打开列表。图表使用 ECharts（`stats-charts.tsx` + `stats-options.ts`，按需注册折线/柱状/饼图与 Canvas 渲染器，颜色从宿主主题解析，无 DOM 时回退），没有新增图表运行时依赖到 Python 侧。
- **验证入口**：`python/tests/test_business_statistics.py`（分桶、周末、部分周月、期末回放、跨组移动与首次同时加入、删组、覆盖未知、跨缺口与缺口时刻、明细与汇总一致、backlog/other 明细、下次补录入队日、参数校验）、`python/tests/test_business_statistics_sample.py`（真实问财 CSV 同日两个来源 + 真实 XLSX 跨日再次导入、同请求重放、周末动作、改组删组、重启后同身份读回）、`python/tests/test_storage.py`（v22 回填幂等、v23 完整库不回填不写缺口、v24 清理已落库重复与误写缺口、v21 删除关系后仍标缺口）、`tests/statistics-routes.test.ts`（四条只读路由参数与透传、backlog/members/stateAt）、`tests/stats-options.test.ts`（ECharts option 映射与空数据）、`tests/workbench-render.test.ts`（统计汇总、点数字读明细、图表同口径筛选、观察成员追溯、迟到响应失效、切周重新读取）。真实样本回放证据：`.local/acceptance/04/business-stats-real-sample-*.json`（9 月 10 日 84 行去重 42、识别 41；9 月 11 日 38 只；区间 77 只、2 只跨日再次入选、来源 120 行、重复行 84 行、同日多来源 41 只）。
- **验收**：隔离 Web 宿主 `node scripts/isolated-host.mjs verify` 在监控页点击「业务统计」、切周、点数字看批次明细、观察组期末人数追溯证券，并确认折线/柱状/饼图真实渲染；`0.8.0-native.19` 证据见 `.local/verify-host-04-final19.log`。`0.8.0-native.20` 同时包含统计缺口/图表口径修复与 schema v23 迁移，当时只记录了官方 Electron 内置宿主结果（`.local/verify-desktop-04-v20.log`），Web 端没有单独复跑；本轮 `0.8.0-native.21` 用新的隔离 Web 数据目录重新取证（见下方评审修复）。官方 Electron 内置宿主 `node scripts/isolated-desktop.mjs verify` 覆盖启用态的业务统计读取、切周、点数字明细、观察组期末人数追溯、复盘同期范围带入与折线/柱状/饼图渲染；官方 Electron 窗口内的人工点击与 05 的复盘同范围组合仍待补。
- **2026-11-27 评审修复（`0.8.0-native.21`）**：v23 回填改为只给没有任何加入事件的关系补 `legacy`，覆盖表已存在时不再按当前关系写缺口；完整 v22 库升级不再出现第二条加入，也不再把可核对历史标成未知。新增 schema v24 清理 `.20` 已落库的重复 `legacy`（同关系已有同时刻正常加入）与误写缺口（缺口前已有正常事件且现有关系都有加入事件），保留 v22 的正确缺口。观察覆盖缺口按精确迁移时刻而非日期判断：跨缺口/缺口当天的加入、移出、净变化与跨组移动返回 `null`，期末成员与期初证券按各自截止日独立判断；既有库升级 v22 无论当前是否有关系都记录缺口（删光关系的 v21 库不再报 0）。候选首次入队改按创建（发布）时刻归属，问财链接次日补录不再提前到受理日，归类覆盖起点纳入最早导入受理日。观察事件按 `request_id` 整次操作回放，首次同时加入多组不再误报跨组移动；回放/移动/成员明细共用同一实现。图表与明细同口径（「其他动作」带动作筛选、待归类折线打开 `backlog`、未知周期不打开成员/事件明细），观察期末人数卡片、折线、饼图与各组期末成员可打开 `members` 证券清单。关闭明细或切换日期/粒度/观察组会作废在途请求。四条统计路由共用起止日校验。验证：`pnpm test` **298 项**、Python `unittest` **523 项**；隔离 Web 宿主使用 `data-04-final21` 在启用态与重新启用态全通过（`.local/verify-host-04-final21.log`）；官方 Electron 内置宿主使用 `data-04-final21` 通过（`.local/verify-desktop-04-final21.log`）；候选包 101 文件、SHA-256 `3A186F155EED38BB73E4BC19326FA024B301880BF0DFC1E074778929BD07E66C` 已装进当前 desktop Profile，现场库 `schema_meta=24`，统计读回正常。

- **2026-11-27 最终审核修复（`0.8.0-native.22`）**：schema v25 用操作回执恢复早期 v22 可能丢失的覆盖标记。观察汇总与明细共用缺口判断，完整历史在首个事件前显示真实零值。工作台按当前条件显示统计，观察饼图按所选组和时点下钻，长范围单独读取所选期末的组分布。设置 `DAILYSCREEN_VERIFY_STATS_ONLY=1` 后运行 Web 或桌面宿主的 `verify`，浏览器阶段直接核对监控和业务统计，使用隔离数据执行。版本对应的验收证据见[工单 04](../.scratch/2026-11-25-monitoring-and-native-workbench/issues/04-business-statistics.md#2026-11-27-最终审核修复080-native22)。

## Research 退役与旧资料导存（后续工单 05，2026-11-27）

Research 运行时在 `0.8.0-native.23` 退役。旧工作台「成果」页签、`dailyscreen_research`/`dailyscreen_artifact`/`dailyscreen_knowledge` 工具、`/research/*` 路由、Core 的 Research/Knowledge 装配与启动恢复、动态方法与知识注册均已移除。旧库表（schema 14/15 的研究表）与旧文件只为兼容历史资料保留，运行时不再读写；其清理由独立决定处理。

- **资料盘点与导出**：实际盘点 3 个旧数据目录（`.local/dev-rework/data-08-web-main`、`.local/acceptance/06/window/test-data`、`~/.dsh/dailyscreen-08-window/data`），导出 6 个报告版本、1 个旧方法、3 份固定输入；未完成发布与未登记文件均为 0。导出清单与报告见 [`docs/research-retirement/`](research-retirement/README.md)，一次性脚本为 `scripts/export-research.py`。
- 旧共享方法 `maotai-range-review` v1 的单股量价口径已并入「个人选股体系复盘研究员」，改用 `dailyscreen_read kind="market"` 与 `dailyscreen_outcome`。导出目录保留旧正文与来源。
- **替代链路**：普通成果仍走 `dailyscreen_outcome`（Markdown/HTML/Word/PDF），分析仍走 `dailyscreen_read kind="market"`。工单 02 的两端证据继续有效；退役后隔离 Web 与官方 Electron 内置宿主的 `verify` 增加「旧路由 404、工作台无成果页签」断言；升级前后旧业务与旧文件读回复核在工单 05 的 `release` 脚本里（见 `.local/acceptance/05/`）。
- **测试入口**：`tests/routes.test.ts`（旧路由 404）、`tests/workbench-render.test.ts`（无成果页签）、`python/tests/test_protocol_parity.py`（旧读取/命令不再注册）、`python/tests/test_storage.py`（旧库表迁移仍可打开）。

## 验证覆盖

以下是首轮已执行的测试入口与覆盖。隔离脚本使用各自的 Profile、数据目录和解释器。官方 Electron 窗口验收复用现有实例并切换独立插件测试数据。

- `pnpm run typecheck`、`pnpm test`（当前 318 项）、`python -m unittest discover -s python/tests`（当前 510 项）通过。
- `pnpm run core:verify`：两个隔离 Web 宿主（不同 DSH Home/Profile）指向同一数据目录，80 项断言通过。核对并发首启唯一 Core、跨端写入与回执、首端正常退出/强杀/重启与停用插件后接回原实例、陈旧连接记录替换、Core 崩溃后的双端有界恢复（约 0.5s）、独立数据目录隔离，以及最后一端离开后的空闲收尾（连接记录、锁与进程都释放）。证据在每轮自己的时间戳子目录，例如 `.local/acceptance/01-core-lifecycle/<run-stamp>/`。
- `node scripts/isolated-host.mjs outcome` / `node scripts/isolated-desktop.mjs outcome`：工单 02 的真实模型 + 真实文件核对（两条引用读取、范围拒绝、四格式保存与写后校验、浏览器打开 Markdown/HTML/PDF、写入目录失败、原生 `@` 补全插入文件引用并跨会话续谈）；结束后恢复模型配置与隔离工作区，并只按预先构造的四个路径清理成果。
- `pnpm run wencai:verify`：使用本地合成结果页核对首次确认、复用连接、完整分页、空草稿预填、已有草稿保留、TXT 下载以及未安装助手状态。2026-12-13 增加「多条件」场景（已选条件标签 104、结果标题 103），锁定结果总数只认结果标题 `.table-count > .total-count`；同轮修前复现了“声明 104、实读 103”，修后 3 页 103 个代码判为完整，日用 desktop Profile 的真实结果页也读到 103 个代码并判为完整。诊断与证据见[工单](../.scratch/2026-12-13-wencai-result-count/spec.md)。
- `pnpm run host:verify`：隔离 Web 宿主的生命周期、导入/确认/交接、候选归类、观察/笔记与停用/重新启用，并含工单 01 的右栏工作台、原生引用插入与入队绑定断言；工单 04 在真实浏览器里点开监控页「业务统计」、切周、点数字看批次明细并确认折线与柱状图/观察组饼图渲染；工单 05 的协作断言与工单 05（后续）的 Research 退役断言在同一流程中。干净数据目录本轮 1544 项通过；共享 Core 下 `/retry` 对健康实例保持原 PID/实例。
- `node scripts/isolated-host.mjs verify:restart`：工单 01 的重启与队列补充核对（真实模型长轮次排队编辑保留引用、删除后换引用重发、同端口宿主重启后的草稿引用恢复、冷启动挂起与 synthetic 待裁决冲突的 choose/commit）。不使用 `pnpm run host:verify` 的 profile 数据目录；会临时启用当前桌面模型配置并在结束后恢复。
- `pnpm run desktop:verify`：官方桌面宿主进程、页面加载/点击、跨进程调用、工作台业务与收尾（干净数据目录本轮 636 项通过），并核对 Core 进程映像是 `pythonw.exe`；复用同一套工单 04 业务统计与工单 05 Research 退役断言；桌面脚本**不运行**宿主 Skill 目录/加载检查。
- `host:verify` 和 `desktop:verify` 都检查旧 `/research/*` 路由为 404、工作台无「成果」页签。[工作台验收](../scripts/lib/browser.mjs)检查研究方法列表中有 `dailyscreen-method-stock-review`。在普通会话输入 `/dailyscreen-method-stock-review` 可另行核对指引加载。旧库表与历史资料的导出由 `scripts/export-research.py` 一次性执行，不参与运行时。
- `node scripts/isolated-host.mjs release` / `node scripts/isolated-desktop.mjs release`：工单 05 的候选包两端组合验收。每端先从首轮基线包独立数据升级，再导入真实样本、R1 提示与依据、原生引用与真实模型成果、星标、留存复盘、同期统计、另一会话文件引用，最后冷启动读回并核对停用/启用与 worker 收尾。使用隔离 Profile 与独立数据，临时启用当前模型配置并在结束后恢复；证据写入 `.local/acceptance/05/{web,desktop}/`。
- 官方 Electron 窗口验收：当前实例的 `desktop` Profile 按上面的装载与更新步骤做真实点击；问财交接的窗口证据、TXT 保存/取消和停用/重新启用见[工单 04](../.scratch/2026-11-10-first-release/issues/04-wencai-code-handoff.md)，行情窗口证据见[工单 03](../.scratch/2026-11-10-first-release/issues/03-market-data-and-statistics.md)，协作入口与挂起/冲突面板见[工单 05](../.scratch/2026-11-10-first-release/issues/05-agent-collaboration-and-controls.md)。

`host:verify` 与 `desktop:verify` 覆盖工作台、导入/确认/交接、归类、观察和空行情占位的详情模块（候选、观察、监控各自取数，共用行情图与业务区块）。行情更新与统计的证据见工单 03，真实问财读取的验收记录见工单 04，协作接线的证据与未覆盖项见工单 05；Research 退役与候选包两端验收见工单 05（后续）。

回归脚本中依赖空库的断言使用干净测试目录。Web 和桌面可分别用 `DAILYSCREEN_WEB_VERIFY_DATA_DIR` 与 `DAILYSCREEN_DESKTOP_VERIFY_DATA_DIR` 选择。脚本安装 `pack:plugin` 的 tarball。失败时从日志里的第一处断言、当前包和实际数据目录着手。

## Research 退役与候选包两端验收（后续工单 05，2026-11-27）

`0.8.0-native.25` 是 Research 退役后的候选包（94 文件，SHA-256 `78581A49507B228CABEC6100E4F648ADDA07A3295104ECD19FC6E2B1ECC2F7CA`）。旧 Research 运行时的界面、工具、路由、Core 装配、启动恢复与动态知识/方法注册已移除；旧库表和文件保留，导出与迁移记录见 [`docs/research-retirement/`](research-retirement/README.md)。

- 可查阅[旧资料导出脚本](../scripts/export-research.py)和[迁移后的复盘方法](../skills/dailyscreen-method-stock-review/SKILL.md)。`tests/routes.test.ts`、`python/tests/test_protocol_parity.py` 和 `python/tests/test_storage.py` 分别覆盖退役路由、协议退役和旧库表迁移。
- **包内变化**：包内移除 `python/src/dailyscreen_plugin/research/`、`skills/dailyscreen-research/`、`skills/dailyscreen-knowledge/` 以及对应 Host 工具/路由/客户端成果页；仓库同时删除旧的 `tests/research-adapter.test.ts`、`tests/research-routes.test.ts`、`tests/knowledge-adapter.test.ts`（测试不进包）。退役断言现已合并进 `tests/routes.test.ts`。`pack:plugin` 额外核对迁移 Skill 存在、旧 Research/知识 Skill 不进入候选包。
- **两端组合验收**：首轮基线数据分别独立升级（与组合路径数据不共用）通过后，再用同一候选包在另一份独立校准数据上完成导入 → R1 监控 → 原生引用分析并保存文件 → 加星 → 留存复盘 → 同期业务统计 → 另一会话引用文件，随后冷启动读回并验证停用/启用与 worker 收尾。实际结果、证据路径和剩余限制记录在[工单 05 完成记录](../.scratch/2026-11-25-monitoring-and-native-workbench/issues/05-research-retirement-and-release-verification.md#完成记录2026-11-27)。
- **实测结果（2026-11-27 复审修复后）**：相同 .25 包在 Web 和官方 Electron 内置宿主分别通过 182、185 项断言。升级与冷启动均读回旧批次并从会话列表打开升级前会话。两端在实际导入日按批次 ID 核对新导入统计；更正 R1 使用的 9 月 24 日收盘价后重评，原评估日发布新结果，留存复盘按原结果 ID 读回，同期业务统计保持一致。重装后确认 worker 启动及退出。正式 Electron 窗口另核对 .25 右栏入口、监控和业务统计。详情见[工单 05](../.scratch/2026-11-25-monitoring-and-native-workbench/issues/05-research-retirement-and-release-verification.md)。
- **共存与长期资料**：`.25` 的 Web 与桌面 A/B/C 共存矩阵已重跑，六组全部通过（含 `dshmarket@1.73.21` 同时加载与互相移除/恢复），报告 `.local/acceptance/05/coexist/report.md`。21 个导出知识文件已复制到 DSH 默认工作区 `~/Documents/deepseek-harness/default-workspace/research-retirement/`，逐文件 SHA-256 一致，证据 `.local/acceptance/05/knowledge-migration-2026-11-27T08-35-00-259Z.json`。
- **正式 Electron 窗口补验**　当前 `desktop` Profile 加载同一 .25 包，进程环境临时指向独立业务库。冷启动恢复原生正文、引用、挂起和待裁决冲突，真实模型读回固定监控结果并完成 R2 规则委派。星标、已留存复盘、同期统计与柱折图对应明细都在正式窗口实测。日用窗口和数据目录已恢复，Profile 补丁 SHA-256 前后一致。 [验收记录](../.scratch/2026-11-25-monitoring-and-native-workbench/spec.md#发布验收记录2026-11-27)
- **验收边界**　行情使用固定真实样本更正。观察组关系从 schema 25 升级时刻起有完整事件，`2026-09-01—2026-09-24` 统计为未知。共存覆盖加载、侧栏和面板以及互相移除、恢复。备份恢复使用停机一致副本。脚本核对真实模型成果的工作区路径、戳、对象、区间和实际文件；仅在模型跳过保存调用时重试验收提示。

## 首轮最终包与两端主流程（工单 08，2026-11-22/23）

工单 08 用最终包 `0.7.0-knowledge.2`（91 文件，SHA-256 `1389E695…`）在实际 Web 运行根、当前官方 Electron 窗口与独立桌面宿主完成首轮验收**执行**；本票状态为 `ready-for-human`，未改产品代码，领域/接线证据继续复用 01–07。已验证共存、宿主故障恢复、备份读回和两端大部分主流程；**桌面窗口的问财一键交接、版本比较点击、跨会话采用，以及动态方法 Skill 的模型侧加载仍未完成**，不能据此宣称首轮验收已通过。验证使用独立运行根 `.local/dev-rework`、`.local/dev-08-coexist`、`.local/dev-08-recovery`、`.local/dev-08-desktop-recovery`、`.local/dev-08-desktop-readback`；桌面测试数据在 `~/.dsh/dailyscreen-08-window/`，日用库未被写入。类型检查、171 项 Node、384 项 Python 复跑日志见 `.local/acceptance/08/tests-final.log`。

- **共存**：Web 与桌面各三组（基础宿主 / 仅 DailyScreen / DailyScreen+dshmarket@1.73.21）共六组全部通过；启动到打印地址约 6.1–7.8s（Web）/ 2.0–2.5s（桌面）。dshmarket 与锁定宿主兼容，默认隐藏侧栏行时用其 `POST /dsh-market/sidebar-entry {"enabled":true}` 打开。证据 `.local/acceptance/08/coexist/`。
- **两端主流程（部分）**：Web 真实问财 7 代码 → 文本批次 `c989bfa3580c156124840dd7ede0482e` → 600519 观察/笔记 → 真实行情 → 固定输入 `snap-eedf46476ef6`（241 根）→ 真实模型 v1 `artifact-c9540baf7db3`（6 论断/3 图表/8 依据）→ v2（8/4/11）→ 共享方法 `maotai-range-review`、新会话采用 `adoption-0dee3a73fb64` 并用采用版本生成 `artifact-bb27dd14fe63`；桌面窗口从真实问财导出工作簿取 38 个代码，以「粘贴文本」纯代码来源导入（`kind=text`）→ 000530 观察/笔记 → 真实行情 → 固定输入 `snap-5351307767ff`（122 根）→ 真实模型 v1 `artifact-eb0de852a0b0`（7/4/21）→ v2（8/4/23）与数据行精确续谈。两端均完成冷启动读回与临时备份/恢复（Web 6 文件 915,920 B；桌面 DB 798,720 B + 4 业务文件 124,947 B，排除 market-cache）。桌面窗口未点「比较版本」与共享知识/方法创建/采用；问财交接沿用 04 的旧包窗口证据，且受管 guest 重启后登录态失效。细节、失败重试与未覆盖项见[工单 08](../.scratch/2026-11-10-first-release/issues/08-release-coexistence-and-recovery.md#comments)；证据 `.local/acceptance/08/web/`、`.local/acceptance/08/desktop/`、`.local/acceptance/08/backup/`。
- **恢复与成本**：宿主外部恢复（Web 根与官方桌面宿主进程；可选加载失败继续、未捕获异常 exit 1、CLI 离线移除/重装、强杀后恢复）和成本数字见[测试与恢复](testing-and-recovery.md)。成本测量条件（温缓存、`marketAuto=false`、同机并发 CPU 20–36%）与原始数据见[成本测量报告](../.local/acceptance/08/cost-audit/costs.md)，不要把温缓存安装耗时当首次安装成本。桌面最终停用 `include:dailyscreen`（`application: "applied"`，status 404），保留安装与测试数据；Profile 补丁中的临时 `dataDir`/`python` 已移除，最终停用项使补丁 SHA-256 为 `68B6A88A…`；操作前原字节备份 `7217A116…` 在 `profile-backup/`。

## 桌面端核对

官方 Electron 桌面端（`DeepSeek Harness.exe`）把「插件宿主」作为 **Node 模式的独立子进程**启动，argv 形如：

```
<安装根>\DeepSeek Harness.exe --expose-internals <app.asar>\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\index.js
  <app.asar>\dsh <profile 目录> <resources>\runtime\primary-runtime <…>\pnpm.mjs <resources>\runtime\bin
```

`scripts/isolated-desktop.mjs` 用安装包里的同一入口、同一 argv 复现这条启动路径，只换掉 `DSH_HOME`、Profile 与数据目录：

- 隔离根 `.local/dev-desktop-rework/`（独立 Home、web 模板 Profile `dailyscreen-desktop-rework`、独立数据目录与解释器）。
- 因为不进入 Electron 浏览器进程，**完全不碰 Electron userData**，也不注册/改写系统 `dsh://` 协议关联（脚本启动前后各读一次注册表比对）；脚本还会核对本次启动新出现的进程在退出后不残留。
- 不能用 Chromium 开关隔离 userData：该可执行文件把 `argv` 交给 Node 解析，`--user-data-dir=<路径>`（含双参数形式）直接报 `bad option`；覆盖 `APPDATA`/`LOCALAPPDATA` 也不管用，应用仍用日用的 `%APPDATA%\@deepseek-ai\dsh-desktop`，撞上日用实例的单实例锁。
- `desktop` 这个保留 Profile 名被普通 `dsh` CLI 拒绝，只有应用内的桌面 CLI（`…\dsh-desktop-host\lib\cli.js`，带 `manageDesktopProfile: true`）能管理它。所以隔离核对走「另一套 Home + 另一个 Profile 名 + 直接启动桌面宿主进程」。

核对范围：插件在桌面宿主进程内加载、`/dailyscreen/api/status` 就绪、真实 Python 调用（committed → replayed → 回执读回）、退出后无残留进程、协议关联未被改写；脚本还用独立浏览器打开桌面宿主实际提供的页面，从侧栏打开工作台并执行真实业务。窗口级真实渲染与点击按上一节的装载方式在当前实例上验收，记录写在对应工单，不写回本文件。

## 已知边界

- **最终包的桌面窗口。** 独立测试数据上已跑过导入、观察、笔记、行情、固定输入、真实模型成果及数据行续谈。最终包的真实问财一键交接、版本比较点击和共享方法跨会话采用仍待复核。问财交接在工单 04 对应版本已有证据。 [工单 04](../.scratch/2026-11-10-first-release/issues/04-wencai-code-handoff.md) · [工单 08](../.scratch/2026-11-10-first-release/issues/08-release-coexistence-and-recovery.md#comments)
- **会话与冲突。** 早期协作包的定向恢复及父子范围证据按工单 05 查阅。从 `0.5.0-collab.1` 升级时，旧的未结算冲突回执指纹超出自动修正范围，升级前先收尾或按新请求处理。 [工单 05](../.scratch/2026-11-10-first-release/issues/05-agent-collaboration-and-controls.md)
- **动态方法。** 最终包已在 Web 用真实模型从成果创建方法，再在新会话经工具采用并生成新成果。动态方法 Skill 在模型侧的目录和正文加载仍待验证。静态知识 Skill 的目录和正文有独立 Web 证据。 [工单 07](../.scratch/2026-11-10-first-release/issues/07-shared-knowledge-and-methods.md) · [工单 08](../.scratch/2026-11-10-first-release/issues/08-release-coexistence-and-recovery.md#comments)
- **宿主恢复与行情时钟。** 现行包的冷启动、备份读回和桌面宿主进程故障后的外部恢复已有证据。Electron 应用整体重启与恢复对话框实际操作、按真实墙钟观察 16:30–22:30 自动补取仍待验证。 [最终包组合与恢复证据](testing-and-recovery.md#工单-08-最终包组合与恢复证据2026-11-2223)
- **原生引用重启与冲突触发。** 隔离 Web 已覆盖队列编辑保留引用、删除后换引用重发、同端口宿主重启后的草稿引用恢复，以及冷启动后挂起与待裁决冲突的恢复和收尾；官方 Electron 重启流程未复测，冷启动冲突为 synthetic 夹具（`choose`/`commit` 走真实 Core 命令与真实落库），真实在途 Agent 写入触发冲突的路径未制造。 [工单 01](../.scratch/2026-11-25-monitoring-and-native-workbench/issues/01-native-session-workbench.md)
- **问财数据结构。** 提取器依赖实际结果表和分页。结果数、去重代码或读取页数出现不一致时，以不完整结果反馈。 [问财交接契约](architecture.md#问财选股与股票代码交接)

后续开发按功能工单核对各自变更，候选包验收复用这些证据并检查两端组合流程。 [后续开发 Spec](../.scratch/2026-11-25-monitoring-and-native-workbench/spec.md) · [后续工单 05](../.scratch/2026-11-25-monitoring-and-native-workbench/issues/05-research-retirement-and-release-verification.md)

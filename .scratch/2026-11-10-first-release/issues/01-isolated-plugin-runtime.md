# 01: 隔离安装与插件运行闭环

**What to build:** 在独立的 DSH Web 与官方 Electron Desktop 环境安装 DailyScreen，看到运行准备状态，完成一次工作台到 Python Core 的实际调用并显示结果；停用和重新启用后仍可正常使用。

**Blocked by:** None (can start immediately)

**Status:** done

**2026-11-11 验收约定更新：** 用户授权窗口层改用当前 Electron 实例；测试后保留安装并停用，不卸载，清理本轮备份。Web 与桌面宿主后端仍分别在独立 Home/Profile/数据/venv 中验证。以下历史评论中的卸载回退、`wx` 锁与旧测试数量以末尾本轮记录为准。

- [x] 使用锁定的官方宿主与实际插件包，具备可重复的环境准备、类型检查、构建、安装和测试启动入口；核心业务尚未迁入时也能验证实际跨进程调用。
      — `pnpm run setup/typecheck/build/test/test:python/pack:plugin` 与 `host:{profile,install,start,verify}`、`desktop:verify`；隔离脚本启动前核对 CLI 与桌面宿主版本是否符合 `host-lock.json`。隔离 Profile 安装前先移除旧依赖再装刚打的 tarball，避免 pnpm 复用旧副本。
- [x] 验证独立 Home/Profile、插件数据与 Python 环境；Web 使用独立浏览器上下文和端口；Desktop 后端隔离，窗口按用户授权在当前实例测试并停用；协议关联保持一致。
      — Web：独立 `DSH_HOME`（`.local/dev/.dsh`）、Profile `dailyscreen-dev`、数据目录、隔离 venv、`--port 0`；核对脚本用 **headless Edge/Chrome + 独立资料目录 `.local/dev/browser-profile`** 打开页面、点侧栏 `DailyScreen`、点「执行一次测试调用」并核对页面上的回执与回显（CDP，`scripts/lib/browser.mjs`）。Desktop：隔离侧用 `.local/dev-desktop/` 独立 Home/Profile/数据/venv，以安装包内桌面宿主的同一 argv 启动（不进 Electron、不碰 userData），`dsh://` 启动前后比对未变；Electron 窗口按用户授权在当前实例测试，最终保留安装并停用，本轮备份已清理（末尾有结果）。
- [x] 启动前显示并核对目标目录、宿主版本、CLI 与进程归属；隔离测试不覆盖日用安装、配置和数据；窗口验收只增添本插件，不结束日用实例。
      — `checkTargets()` 在启动前打印隔离根、DSH Home、数据目录、Profile、CLI 入口与宿主版本；`assertInsideDev()` 拒绝任何落在隔离根之外的路径；终止进程时**按命令行归属**（命令行须含本次隔离根或 `--profile <隔离名>`），不再按进程名差集。
- [x] Python 或基础依赖缺失时显示具体准备原因；启动失败不阻塞普通 DSH 会话，也不无限重启。
      — 解释器、数据目录、SQLite、预检及模块检查 + `nextStep`；缺独立 venv 时另显示 `python-venv` 和创建命令，建好后重试；worker 意外退出最多自动重启一次。
- [x] 一次数据目录仅有一个活动 Core worker；正常调用、传输关联、EOF、意外退出和明确重试有可核对的结果。
      — worker 在打开 SQLite 前持有 `worker.guard` 的 OS 锁，冲突为 `data-dir-busy`（409）；`worker.lock` 仅是诊断记录，陈旧 PID 不影响接管。同身份同内容 `replayed`、换内容 409；`tests/core-client.test.ts`、`tests/plugin-lifecycle.test.ts` 与 `python/tests/test_cli.py` 覆盖迟到退出/准备、EOF、并发和强杀后恢复。
- [x] 停用再启用后，定时器、监听器、面板和受管进程正常清理，无重复注册或旧 worker 残留。
      — `tests/plugin-apply.test.ts` 用假 HostContext 断言 `apply()` 只注册一条前缀路由、effect disposer 会注销并不再叠加；`tests/plugin-lifecycle.test.ts` 用真 subprocess + 真 HTTP 跑「启用 → 调用 → 停用（触发 effect disposer）→ 再启用 → 再调用」，证明进程内重新启用后仍可跨进程调用（另含「准备期间被停用」用例：不会再拉起 worker）；`tests/client-bundle.test.ts` 在 `node:vm` 里执行客户端产物，断言注册侧栏条目 + 主面板这一对且 disposer 会交还；`host:verify` 另外核对 `dsh plugin remove` 后路由 404、重新安装后再次跑通、退出后无残留受管进程。

**验证归属：** 本票维护构建/包内容、最小协议与 worker 生命周期测试，以及两端各一次实际加载检查。后续工单复用这些入口，只在协议或生命周期行为改变时增补对应回归。

## Comments

### 2026-11-10 实施完成（agent）

**落地内容**

- 单包结构：`src/contracts`（JSONL 协议与 HTTP 报文）、`src/host`（subprocess 客户端、帧通道、worker 锁、运行准备、路由、运行时）、`src/client`（侧栏条目 + 主区域工作台）、`python/src/dailyscreen_plugin`（transport / storage / core / worker / preflight）。
- Host 半体不引用任何 `@deepseek-ai/*` 包，宿主能力用结构化接口声明（这些包在 Profile 内解析不到，属本票要避免的故障模式）。
- Python 模块随包分发，不 `pip install`：宿主与自检都用 `PYTHONPATH=<包根>/python/src`。
- 单 worker：`<数据目录>/worker.lock` 记录 `{pid, hostPid, startedAt}`，`writeFileSync(..., { flag: 'wx' })` 独占创建；worker 退出时只删属于自己的锁。
- 有界重启：worker 意外退出最多自动重启一次，再失败停在 `failed`，由面板「重新准备并重试」显式重试。
- 请求身份：面板生成 `requestId` 并在传输失败后沿用；Core 存内容指纹（schema v2，v1 库自动迁移），换内容返回 `request-conflict`。写入口（`/execute`、`/retry`）要求同源，跨源 403 `cross-origin`。
- 核对脚本共用 `scripts/lib/isolation.mjs`：报告器、等待、HTTP 探测、按命令行归属进程与收尾。

**验证证据**

- `pnpm run typecheck` 通过；`pnpm test` → **35 pass**（协议帧、客户端生命周期与进程内停用再启用、客户端产物在 vm 里的页签注册、准备解析、路由与跨源、worker 锁竞态、apply 生命周期）；`pnpm run test:python` → **Ran 32 tests, OK**（含真实子进程往返、schema 迁移、冲突拒绝、重启后回执一致、跨语言常量一致性）。
- `pnpm run pack:plugin` → 包内容核对 16 个文件，产物 `.local/pkgs/dailyscreen-plugin-0.1.0.tgz`。
- `pnpm run host:verify`（Web）→ **全部通过**：宿主版本一致、进程归属=本次启动且命令行可归属、数据目录在隔离根内、`ready:true`、`smoke.echo` committed → 重放 replayed → 换内容 409 → 回执读回、worker ready 且锁 pid 一致；真实 headless Edge 打开页面后侧栏出现 `DailyScreen`，点开主区域出现工作台，点「执行一次测试调用」后页面显示 `committed` 回执与 Python Core 的回显，且无未捕获异常；停用后路由 404，重新启用后再次跑通。
- `pnpm run desktop:verify`（官方 Electron 安装）→ **通过**：用安装包内 `dsh-desktop-host/lib/index.js` 的同一 argv 复现桌面宿主启动，独立 Home/Profile/数据目录/**自己的 venv**（`.local/dev-desktop/venv`），asar 内 `dsh/package.json` 版本与 `host-lock.json` 一致，插件加载、真实调用、单 worker、退出无残留，`dsh://` 注册表项启动前后一致。

**二轮/三轮复审后的修补（2026-11-11）**

- `requestId` 必须由调用方提供，宿主不再代造（缺了返回 400 `invalid-request-id`）；删掉从未启用的 `autoStart` 配置分支，改为**首次业务使用才启动 worker**。
- 握手失败/启动中途失败也会放掉 `worker.lock`（此前会让数据目录永久 `data-dir-busy`），并有回归测试；失败时先等旧 handle 确认退出再放锁，迟到的退出回调按 handle 身份过滤，避免旧回调清掉新 worker。
- worker 的 stdin 异步错误（EPIPE）会把等待中的请求拒绝为 `write-failed` 并收尾，不再冒成未捕获异常。
- 锁改为 `wx` 独占创建 + **发布宽限**（空/不可读的锁在 10s 内视为「正在发布」，不当陈旧锁删掉）+ 写锁用临时文件原子替换；进程内停用 → 再启用会等旧实例收尾再抢锁。
- 「准备期间被停用」不再在准备完成后偷偷拉起 worker（`disposed`）。
- 两处文档漂移修正（`.pth` 说法、桌面解释器路径）；两个核对脚本共用 `scripts/lib/{isolation,dsh-cli,venv}.mjs`，只安装 tarball、缺包即失败；版本不一致用 `require` 立即停下；桌面端改用自己 venv 并断言 asar 内宿主版本。
- 客户端半体改为确定性的 `React.createElement`（空 `tsconfigRaw` 压住 tsconfig 的 `react-jsx`），产物不再 `require('react/jsx-runtime')`，并由测试盯住。
- 工作台从 `settings.plugins.tab`（设置里的插件页签，浏览器里定位不到那个分区）改为 `sidebar.panellist` + `main` 的配对注册，与宿主自带的插件管理器/定时任务同构；真实浏览器核对随之可行。

**已知边界（本票未覆盖）**

- 隔离的 Electron 窗口级核对不可达（三条实测）：`--user-data-dir=…` 被该可执行文件拒绝（`bad option`，双参数与 `--` 分隔形式同样失败）；覆盖 `APPDATA`/`LOCALAPPDATA` 无效（Windows 已知文件夹 API 不读环境变量，应用仍用 `%APPDATA%\@deepseek-ai\dsh-desktop`）；因此第二次启动会撞上日用实例的单实例锁并在 43–66ms 内 exit 0 退出（`lib/main.js` 的 `requestSingleInstanceLock()`，且没有 `app.setPath('userData', …)`）。
- 窗口这一层改为**在日用实例上临时装一次、用完即回退**（手动步骤见 `docs/development.md`「在日用实例上做一次窗口级核对」）。2026-11-11 已在官方桌面端 `0.2.2-rc.1` 上执行：`plugin_manager install_bundle` 热生效（`application: applied`、无 warning）→ 侧栏出现 `DailyScreen`、面板显示 `Python 环境就绪` 与四项检查通过 → 用 UI Automation 点「执行一次测试调用」，窗口里出现 `上次调用 … · requestId ecc1d9ba-… · 回执 committed · 回显「来自工作台的一次真实调用」`（截图 `.local/desktop-panel-call-ok.png`）→ `remove_bundle` 后路由 404、worker 退出并释放锁、五个 profile 文件 SHA256 与备份逐字节一致、`node_modules/dailyscreen-plugin` 已移除、bundles 列表复原、侧栏条目消失（截图 `.local/desktop-restored.png`）、测试数据目录已删除。整个过程没有重启应用，也没有改 `dsh://`。
- **已放弃验证（2026-11-11 与用户确认）**：只在 Electron 主进程可达的能力（更新检查、退出确认）、「多用户/干净机器上的安装」、以及隔离的 Electron 窗口 —— 本机不具备条件，不再作为待补项。窗口层以日用实例上的常驻安装验收为准（见 `docs/development.md`）。
- 宿主被强制终止时（`taskkill` 整棵进程树），worker 来不及跑自身收尾，`worker.lock` 会留下陈旧记录；下次启动按陈旧锁处理并覆盖。核对脚本断言的是「残留锁必须指向已退出进程」，而不是锁一定消失。

### 2026-11-11 本轮 code-review 修补与最终验收（agent）

按固定基准 `b3a5952` 完成 Standards / Spec 两轴审查，并复审后续修补；最终两个轴均无未关闭发现。

本轮修正：

- 跨进程互斥改由 Python 在打开 Core/SQLite 前取得 OS 文件锁，消除陈旧 JSON 锁的读取/删除竞争。`worker.guard` 保留，锁随进程退出释放；`worker.lock` 仅供诊断，强杀后的旧 PID 不阻止恢复。
- 启动失败若旧进程仍未确认退出，保留占用并返回 `worker-still-running`。管道故障会拒绝待办并收尾，正常停用的 EOF 则等待 worker 自行关闭数据库。
- 启动阶段进程先退出时，仍消费随后排空的错误帧/EOF，保留 `data-dir-busy` 等原错误码，不误报握手超时或消耗重启次数。
- `retry`/启动等待期间停用不再拉起新 worker；停用会等待重试正在关闭的旧 worker。旧自检迟到不会覆盖成功重试后的准备结论。
- 已安装包缺独立 Python 环境时给出准确的 venv 创建命令，创建后重新准备即使用数据目录中的解释器。

最终验证：

| 项 | 结果 |
| --- | --- |
| `pnpm run typecheck` | 通过 |
| `pnpm test` | 40 pass / 0 fail |
| `pnpm run test:python` | 31 tests, OK |
| `pnpm run pack:plugin` | 17 个文件，包含 `worker_lock.py` |
| `pnpm run host:verify` | exit 0；独立浏览器真实打开、点击、显示回执；停用及再启用均通过 |
| `pnpm run desktop:verify` | exit 0；官方 0.2.2-rc.1 桌面宿主内实际调用及收尾通过 |
| 当前 Electron 窗口 | 缺 venv 提示 → 创建 → 点击重试 → 就绪 → 点击调用 committed → 停用 → 再启用 → 再次调用 committed |

最终 tarball SHA256：`757d3c1083de1bd66babe1bb89f7d49c865d494e409eeccafc3acf0cec65fb22`。当前实例使用官方安装包内 Desktop CLI 原位更新到带此哈希前缀的 tarball，安装后的 Host/Client/worker 模块与构建文件哈希核对一致；全程没有卸载本插件或重启应用。

窗口最后一次调用：`2026-11-11 09:24:22`，requestId `46072fe9-d213-42b9-aba6-3a933ff3b13e`，回显「来自工作台的一次真实调用」，worker pid `38308`。同身份重放 `replayed`，换内容 HTTP 409 `request-conflict`，回执可按身份读回，锁中 pid/hostPid 与运行态一致。

按用户最后要求，最终**保留安装并停用**：路由 404、worker 已退出、`worker.lock` 已移除、侧栏条目已撤下，原生插件页保留关闭的 DailyScreen；独立 venv 和本次测试回执保留。与测试前相比，manifest 仅新增本插件依赖（不在启用 bundles 中），锁文件仅新增本插件相关条目；三个其他 Profile 文件哈希一致，`dsh://` 关联一致。日用主进程 `10136`、宿主进程 `22736` 的启动时间未变。临时备份 `.local/rollback/desktop-ticket01-20261111-091025/` 已按要求删除。

边界：Electron userData/单实例锁隔离、更新检查及干净机器安装未在本轮验证；窗口验收依用户授权使用当前实例。既有两处未跟踪项保持未动。

### 2026-11-11 09:45 按新工作方式继续：常驻启用并核对（agent）

用户新要求：**插件保留安装，开发和测试后可停用，持续修改；不留回退备份，不删除插件与数据。**

- 在 HEAD `2467b76` 上重新 `pnpm run pack:plugin`（17 个文件）→ `plugin_manager install_bundle` 原位更新并启用（`application: "applied"`、`warnings: []`）→ 刷新窗口（`F5`，页面在加载时固定插件清单，所以必须刷一次）后侧栏出现 `DailyScreen`。
- 宿主半体：`GET /dailyscreen/api/status` 200（`dataDir=C:\Users\user\.dsh\dailyscreen`、`python=C:\Users\user\.dsh\dailyscreen\venv\Scripts\python.exe source=venv`）；`execute` committed（worker pid 19360）；同 requestId 重放 `replayed` 且 `createdAt` 相同；换内容 409 `request-conflict`；`GET /receipt` 读回 `status=committed actor=web-panel`；`worker.lock` = `{"pid":19360,"hostPid":22736,…}`，hostPid 就是桌面宿主进程。
- 窗口：UI Automation 点侧栏 → 面板显示 `Python 环境就绪` 与四项检查通过（venv 解释器 3.14.6、可写数据目录、SQLite 3.50.4、随包模块入口）→ 点「执行一次测试调用」显示 `上次调用 09:41:09 · requestId 8cebfac0-1424-44a4-b7ce-837ff019b390 · 回执 committed · 回显「来自工作台的一次真实调用」`；截图 `.local/desktop-installed-panel.png`。
- 当前状态：**保持安装并启用**，便于继续开发；需要让实例安静时用 `plugin_manager set_plugin` 停用（`enabled: false`），不卸载、不删 `<DSH_HOME>/dailyscreen`（解释器 venv、数据库、回执都在里面）。旧的 `.local/rollback` 备份目录已删除，之后不再保留回退备份。
- 同批验证（HEAD）：`pnpm run typecheck` 通过、`pnpm test` 40 pass、`pnpm run test:python` 31 tests OK、`pnpm run pack:plugin` 17 个文件。

### 2026-11-12 重做基座复核

- 插件 HTTP 路由接入宿主会话认证，两端实际验证无会话写入和回执读取均返回 401，登录后能调用并读回。
- 使用 `.local/dev-rework/` 和 `.local/dev-desktop-rework/` 重新初始化隔离测试库。两端新库为 schema 2，历史隔离库仍为 schema 8。使用历史库的临时副本核对重试返回 503 和具体 schema 错误。
- `COMMIT` 失败进入回滚路径，后续写入可继续。Web 停用验收在成功或失败时都执行进程收尾。
- 类型检查、41 项 Node 测试、32 项 Python 测试、17 文件打包、`host:verify` 和 `desktop:verify` 均通过。Web 通过实际浏览器点击与重新启用，桌面通过官方安装包的独立宿主验收。

### 2026-11-12 官方宿主升级至 `0.2.2-rc.2`

- 本机 Web CLI 与官方 Electron 内置宿主均为 `0.2.2-rc.2`，已更新验收锁。插件包、Python 业务逻辑和 SQLite schema 无需随宿主升级。
- `pnpm run host:verify` 和 `pnpm run desktop:verify` 均通过。两端使用独立测试数据，登录后实际调用并读回回执，拒绝未登录写入和回执读取。两端都用独立浏览器从侧栏点击工作台并显示真实调用回执；Web 另核对停用与重新启用，桌面宿主退出后无残留进程，`dsh://` 关联未变。
- 本轮桌面浏览器检查连接的是官方安装包启动的独立桌面宿主。日用 Electron 仍装旧工单 02 的 `0.4.4`（schema 8），重做包使用 schema 2，未替换日用插件或在日用窗口复测。

### 2026-11-16 官方宿主升级至 `0.2.2-rc.3`

- 本机 Web CLI 与官方 Electron 内置宿主均确认是 `0.2.2-rc.3`，已更新 `host-lock.json` 和当前开发、排障文档；插件包最低宿主版本声明与 SQLite schema 保持不变。
- `pnpm run host:verify` 和 `pnpm run desktop:verify` 均通过。两端用各自隔离数据，通过浏览器打开工作台并调用 Python；登录后的写入、重放和回执读回通过，未登录写入和回执读取返回 401。Web 验证停用后路由返回 404、重新启用后可再次调用；桌面宿主和 worker 退出后无残留，`dsh://` 关联未变。
- 首次验收曾在删除 Edge 测试目录时遇到 Windows `EPERM`。浏览器检查改为每轮新建独立资料目录，退出后用有界重试清理。两条验收命令完整重跑通过，浏览器临时目录已清理。
- 类型检查、41 项 Node 测试、32 项 Python 测试及 17 文件打包均通过。本轮未替换日用桌面里的旧插件 `0.4.4`（schema 8），未在日用 Electron 窗口复测重做包。

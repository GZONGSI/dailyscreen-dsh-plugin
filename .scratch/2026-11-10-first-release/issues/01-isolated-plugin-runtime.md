# 01: 隔离安装与插件运行闭环

**What to build:** 在独立的 DSH Web 与官方 Electron Desktop 环境安装 DailyScreen，看到运行准备状态，完成一次工作台到 Python Core 的实际调用并显示结果；停用和重新启用后仍可正常使用。

**Blocked by:** None (can start immediately)

**Status:** done

- [x] 使用锁定的官方宿主与实际插件包，具备可重复的环境准备、类型检查、构建、安装和测试启动入口；核心业务尚未迁入时也能验证实际跨进程调用。
      — `pnpm run setup/typecheck/build/test/test:python/pack:plugin` 与 `host:{profile,install,start,verify}`、`desktop:verify`；`host-lock.json` 固定宿主 `0.2.2-rc.1`，脚本启动前比对 `dsh --version`。安装前先移除旧依赖再装刚打的 tarball，避免 pnpm 复用旧副本。
- [x] 验证独立 Home/Profile、插件数据与 Python 环境；Web 使用独立浏览器上下文和端口，Desktop 隔离 userData 与进程；会改系统协议关联的启动另用隔离测试环境或已核验的无改写方式。
      — Web：独立 `DSH_HOME`（`.local/dev/.dsh`）、Profile `dailyscreen-dev`、数据目录、隔离 venv、`--port 0`；核对脚本用 **headless Edge/Chrome + 独立资料目录 `.local/dev/browser-profile`** 打开页面、点侧栏 `DailyScreen`、点「执行一次测试调用」并核对页面上的回执与回显（CDP，`scripts/lib/browser.mjs`）。Desktop：隔离侧用 `.local/dev-desktop/` 独立 Home/Profile/数据/venv，以安装包内桌面宿主的同一 argv 启动（不进 Electron、不碰 userData），`dsh://` 启动前后比对未变；Electron **窗口**这一层因为 userData 无法隔离（证据见「已知边界」），改为在日用实例上临时装一次并回退，2026-11-11 已按 `docs/development.md` 的手动步骤做完并复原。
- [x] 启动前显示并核对目标目录、宿主版本、CLI 与进程归属；测试不覆盖日用安装、配置和数据，不结束日用实例。
      — `checkTargets()` 在启动前打印隔离根、DSH Home、数据目录、Profile、CLI 入口与宿主版本；`assertInsideDev()` 拒绝任何落在隔离根之外的路径；终止进程时**按命令行归属**（命令行须含本次隔离根或 `--profile <隔离名>`），不再按进程名差集。
- [x] Python 或基础依赖缺失时显示具体准备原因；启动失败不阻塞普通 DSH 会话，也不无限重启。
      — 五项检查（`python-interpreter`/`data-dir`/`sqlite`/`preflight`/`worker-module`）+ `nextStep`；准备失败只在状态里解释，不影响宿主会话；worker 意外退出最多自动重启一次。
- [x] 一次数据目录仅有一个活动 Core worker；正常调用、传输关联、EOF、意外退出和明确重试有可核对的结果。
      — 锁用 `wx` 独占创建（跨进程先到先得），外来活锁 `data-dir-busy`（409），陈旧锁接管；同一 `requestId` 重放同内容 `replayed`、换内容 `request-conflict`（409）；EOF 与强杀场景由 `tests/core-client.test.ts` 与 `tests/worker-lock.test.ts`（含真实子进程竞态）覆盖。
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
- 仍未覆盖：只在 Electron 主进程可达的能力（更新检查、退出确认），以及「多用户/干净机器上的安装」这条路径（本机只有日用实例）。
- 宿主被强制终止时（`taskkill` 整棵进程树），worker 来不及跑自身收尾，`worker.lock` 会留下陈旧记录；下次启动按陈旧锁处理并覆盖。核对脚本断言的是「残留锁必须指向已退出进程」，而不是锁一定消失。

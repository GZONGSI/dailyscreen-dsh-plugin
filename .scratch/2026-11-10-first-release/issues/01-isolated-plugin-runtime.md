# 01: 隔离安装与插件运行闭环

**What to build:** 在独立的 DSH Web 与官方 Electron Desktop 环境安装 DailyScreen，看到运行准备状态，完成一次工作台到 Python Core 的实际调用并显示结果；停用和重新启用后仍可正常使用。

**Blocked by:** None (can start immediately)

**Status:** done

- [x] 使用锁定的官方宿主与实际插件包，具备可重复的环境准备、类型检查、构建、安装和测试启动入口；核心业务尚未迁入时也能验证实际跨进程调用。
      — `pnpm run setup/typecheck/build/test/test:python/pack:plugin` 与 `host:{profile,install,start,verify}`、`desktop:verify`；`host-lock.json` 固定宿主 `0.2.2-rc.1`，脚本启动前比对 `dsh --version`。安装前先移除旧依赖再装刚打的 tarball，避免 pnpm 复用旧副本。
- [x] 验证独立 Home/Profile、插件数据与 Python 环境；Web 使用独立浏览器上下文和端口，Desktop 隔离 userData 与进程；会改系统协议关联的启动另用隔离测试环境或已核验的无改写方式。
      — Web：独立 `DSH_HOME`（`.local/dev/.dsh`）、Profile `dailyscreen-dev`、数据目录、隔离 venv、`--port 0`；核对脚本按浏览器的鉴权流程（`GET /?token=` 换 cookie）取回页面与客户端资源。Desktop：`.local/dev-desktop/` 独立 Home/Profile/数据，用安装包内桌面宿主的同一 argv 以 Node 模式启动，**完全不进 Electron 浏览器进程，因此不触碰 userData**；`dsh://` 注册表项启动前后比对未变。
- [x] 启动前显示并核对目标目录、宿主版本、CLI 与进程归属；测试不覆盖日用安装、配置和数据，不结束日用实例。
      — `checkTargets()` 在启动前打印隔离根、DSH Home、数据目录、Profile、CLI 入口与宿主版本；`assertInsideDev()` 拒绝任何落在隔离根之外的路径；终止进程时**按命令行归属**（命令行须含本次隔离根或 `--profile <隔离名>`），不再按进程名差集。
- [x] Python 或基础依赖缺失时显示具体准备原因；启动失败不阻塞普通 DSH 会话，也不无限重启。
      — 五项检查（`python-interpreter`/`data-dir`/`sqlite`/`preflight`/`worker-module`）+ `nextStep`；准备失败只在状态里解释，不影响宿主会话；worker 意外退出最多自动重启一次。
- [x] 一次数据目录仅有一个活动 Core worker；正常调用、传输关联、EOF、意外退出和明确重试有可核对的结果。
      — 锁用 `wx` 独占创建（跨进程先到先得），外来活锁 `data-dir-busy`（409），陈旧锁接管；同一 `requestId` 重放同内容 `replayed`、换内容 `request-conflict`（409）；EOF 与强杀场景由 `tests/core-client.test.ts` 与 `tests/worker-lock.test.ts`（含真实子进程竞态）覆盖。
- [x] 停用再启用后，定时器、监听器、面板和受管进程正常清理，无重复注册或旧 worker 残留。
      — `tests/plugin-apply.test.ts` 用假 HostContext 断言 `apply()` 只注册一条前缀路由、effect disposer 会注销并不再叠加；`tests/plugin-lifecycle.test.ts` 用真 subprocess + 真 HTTP 跑「启用 → 调用 → 停用（触发 effect disposer）→ 再启用 → 再调用」，证明进程内重新启用后仍可跨进程调用；`tests/client-bundle.test.ts` 在 `node:vm` 里执行客户端产物，断言注册 `settings.plugins.tab` 且 disposer 会交还；`host:verify` 另外核对 `dsh plugin remove` 后路由 404、重新安装后再次跑通、退出后无残留受管进程。

**验证归属：** 本票维护构建/包内容、最小协议与 worker 生命周期测试，以及两端各一次实际加载检查。后续工单复用这些入口，只在协议或生命周期行为改变时增补对应回归。

## Comments

### 2026-11-10 实施完成（agent）

**落地内容**

- 单包结构：`src/contracts`（JSONL 协议与 HTTP 报文）、`src/host`（subprocess 客户端、帧通道、worker 锁、运行准备、路由、运行时）、`src/client`（`settings.plugins.tab` 面板）、`python/src/dailyscreen_plugin`（transport / storage / core / worker / preflight）。
- Host 半体不引用任何 `@deepseek-ai/*` 包，宿主能力用结构化接口声明（这些包在 Profile 内解析不到，属本票要避免的故障模式）。
- Python 模块随包分发，不 `pip install`：宿主与自检都用 `PYTHONPATH=<包根>/python/src`。
- 单 worker：`<数据目录>/worker.lock` 记录 `{pid, hostPid, startedAt}`，`writeFileSync(..., { flag: 'wx' })` 独占创建；worker 退出时只删属于自己的锁。
- 有界重启：worker 意外退出最多自动重启一次，再失败停在 `failed`，由面板「重新准备并重试」显式重试。
- 请求身份：面板生成 `requestId` 并在传输失败后沿用；Core 存内容指纹（schema v2，v1 库自动迁移），换内容返回 `request-conflict`。写入口（`/execute`、`/retry`）要求同源，跨源 403 `cross-origin`。
- 核对脚本共用 `scripts/lib/isolation.mjs`：报告器、等待、HTTP 探测、按命令行归属进程与收尾。

**验证证据**

- `pnpm run typecheck` 通过；`pnpm test` → **35 pass**（协议帧、客户端生命周期与进程内停用再启用、客户端产物在 vm 里的页签注册、准备解析、路由与跨源、worker 锁竞态、apply 生命周期）；`pnpm run test:python` → **Ran 32 tests, OK**（含真实子进程往返、schema 迁移、冲突拒绝、重启后回执一致、跨语言常量一致性）。
- `pnpm run pack:plugin` → 包内容核对 16 个文件，产物 `.local/pkgs/dailyscreen-plugin-0.1.0.tgz`。
- `pnpm run host:verify`（Web）→ **全部通过**：宿主版本一致、进程归属=本次启动且命令行可归属、数据目录在隔离根内、`ready:true`、`smoke.echo` committed → 重放 replayed → 换内容 409 → 回执读回、worker ready 且锁 pid 一致；页面经 token→cookie 鉴权后 200 且资源清单含 `dailyscreen-plugin/client.js`，该客户端半体 200 且是 `__ModuleLoader__.load` 形态、注册 `settings.plugins.tab`；停用后路由 404，重新启用后再次跑通。
- `pnpm run desktop:verify`（官方 Electron 安装）→ **通过**：用安装包内 `dsh-desktop-host/lib/index.js` 的同一 argv 复现桌面宿主启动，独立 Home/Profile/数据目录/**自己的 venv**（`.local/dev-desktop/venv`），asar 内 `dsh/package.json` 版本与 `host-lock.json` 一致，插件加载、真实调用、单 worker、退出无残留，`dsh://` 注册表项启动前后一致。

**复审后的修补（2026-11-11）**

- `requestId` 必须由调用方提供，宿主不再代造（缺了返回 400 `invalid-request-id`）；删掉从未启用的 `autoStart` 配置分支，改为**首次业务使用才启动 worker**。
- 握手失败/启动中途失败也会放掉 `worker.lock`（此前会让数据目录永久 `data-dir-busy`），并有回归测试。
- worker 锁改为 `wx` 独占创建 + 跨进程竞态测试；进程内停用 → 再启用会等旧实例收尾再抢锁。
- 两处文档漂移修正（`.pth` 说法、桌面解释器路径）；两个核对脚本共用 `scripts/lib/{isolation,dsh-cli,venv}.mjs`，只安装 tarball、缺包即失败；桌面端改用自己 venv 并断言 asar 内宿主版本。
- 客户端半体改为确定性的 `React.createElement`（空 `tsconfigRaw` 压住 tsconfig 的 `react-jsx`），产物不再 `require('react/jsx-runtime')`，并由测试盯住。

**已知边界（本票未覆盖，留待后续工单）**

- 浏览器里真正渲染出来的面板外观与交互，以及 Electron 窗口内的面板渲染：需要真人浏览器/Electron 窗口，本票只核对到「宿主把客户端半体发给了浏览器、模块形态与页签注册正确、状态接口与调用链路可用」。
- 独立浏览器资料目录（profile）没有纳入核对：目前用一次性 token + cookie 在同一浏览器上下文里取页面与资源，端口与 Home 是独立的。
- 桌面核对走宿主进程而非 Electron 主进程，因此 userData/单实例锁与只在 Electron 主进程可达的能力（更新检查、退出确认）不在本票范围。
- 宿主被强制终止时（`taskkill` 整棵进程树），worker 来不及跑自身收尾，`worker.lock` 会留下陈旧记录；下次启动按陈旧锁处理并覆盖。核对脚本断言的是「残留锁必须指向已退出进程」，而不是锁一定消失。

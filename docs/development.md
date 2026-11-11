# 开发入口与隔离验证

本文件说明如何在**不动日用安装**的前提下准备、构建、安装并验证 DailyScreen 插件。架构与模块职责见 `docs/architecture.md`，隔离规则与故障归因见 `docs/testing-and-recovery.md`。

## 前置条件

| 项 | 要求 | 当前锁定 |
| --- | --- | --- |
| Node | `^22.19.0 \|\| >=24.0.0` | 24.x |
| pnpm | 12.x（`onlyBuiltDependencies` 写在 `pnpm-workspace.yaml`） | 12.3.4 |
| Python | `>=3.11`，需要 `sqlite3`（WAL） | 3.14.6 |
| 宿主 CLI | 官方 `dsh` | `0.2.2-rc.1`（`host-lock.json`） |

`host-lock.json` 是版本唯一来源：隔离脚本启动前会把 `dsh --version` 与其中的 `dsh` 字段比对，不一致直接停下。

## 命令一览

```powershell
pnpm install                 # 安装 Node 依赖（首次会因 esbuild 安装脚本需要 pnpm approve-builds）
pnpm run setup               # = pnpm install + pnpm run python:prepare
pnpm run python:prepare      # 建 .local/dev-rework/venv，并跑一次 Core 自检（--check）
pnpm run typecheck           # tsc --noEmit
pnpm run build               # esbuild 产出 dist/index.js（Host）与 dist/client.js（Web 面板）
pnpm test                    # Node 侧测试（node --test，协议 / 客户端 / 路由 / 准备）
pnpm run test:python         # Python 侧测试（unittest，零第三方依赖）
pnpm run pack:plugin         # build + 核对包内容 + npm pack 到 .local/pkgs
pnpm run host:profile        # 在 .local/dev-rework/.dsh 建隔离 Profile（web 模板）
pnpm run host:install        # 把 .local/pkgs 的 tarball 装进隔离 Profile
pnpm run host:start          # 前台启动隔离宿主（打印 Web 地址）
pnpm run host:verify         # Web 端到端核对：加载 → 调用 → 停用 → 重新启用
pnpm run desktop:verify      # 桌面端（官方 Electron 安装）加载与调用核对
```

`host:verify` 是工单验收的主入口：它依次核对宿主版本与目录、安装、一次真实的跨进程调用（`smoke.echo`，含 committed / replayed / 回执读回）、停用后路由消失、重新启用后再次可用，并检查进程归属、数据目录位置、单 worker 锁与收尾清理。任何一项失败都会以非零退出码列出原因。

## 目录与隔离边界

```
.local/
  dev-rework/             # Web 侧开发与验证的运行根（已 gitignore）
    .dsh/                 # 独立 DSH Home（profiles/dailyscreen-dev-rework）
    venv/                 # Web 侧独立 Python 环境
    data/                 # 插件数据目录：dailyscreen.sqlite3、worker.lock
  dev-desktop-rework/     # 桌面侧独立的运行根：自己的 .dsh、venv、data
  pkgs/                   # npm pack 产物
  probe/                  # 一次性探测脚本与宿主源码副本（不入包）
dist/                     # 构建产物（不手工维护）
python/src/dailyscreen_plugin/   # 随包分发的 Core（不 pip 安装）
```

重做使用上述独立运行根，由实际调用初始化各自的 SQLite。废弃版 02 的验证数据在原 `.local/dev/` 和 `.local/dev-desktop/` 中。

- 脚本里的 `assertInsideDev(devRoot, target)` 校验数据目录与解释器等目标位于各自的隔离根中。
- 不修改日用 `~/.dsh`、不升级日用宿主、不改全局 PATH、不需要停用日用实例。
- 端口一律用 `--port 0` 由系统分配。
- 停实例时按本次隔离根路径或 Profile 名核对命令行归属。先等受管 worker 从 stdin EOF 自然收尾，再终止残留进程。
- 插件的 Python 模块随包分发，**不执行 `pip install`**：宿主在跑自检和启动 worker 时都会设 `PYTHONPATH=<包根>/python/src`（`src/host/preparation.ts` 与 `src/host/core-client.ts` 各设一次），`scripts/prepare-python.mjs` 用同一套环境验证 `import dailyscreen_plugin`；venv 只用来固定解释器版本（Web 用 `.local/dev-rework/venv`，桌面用 `.local/dev-desktop-rework/venv`）。
- 两个核对脚本只装 `pnpm run pack:plugin` 产出的 tarball，缺包直接失败——这样核对的是真正会被装进用户 Profile 的产物，而不是仓库目录。
- 客户端半体只依赖宿主模块表里的 `react`：`scripts/build.mjs` 用 `createElement` 且以空 `tsconfigRaw` 压住 tsconfig 的 `react-jsx`，产物不得出现 `react/jsx-runtime`（`tests/client-bundle.test.ts` 会盯着这条）。

## 插件装载方式

宿主装载的是包内两个半体：

- Host 半体：`dist/index.js`，导出 `apply(ctx, config)`，在 `ctx.effect()` 内注册 `webServer` 前缀路由 `/dailyscreen/api`，并在清理函数里注销路由、停止 worker。
- Client 半体：`dist/client.js`，形态为 `window.__ModuleLoader__.load({ id, factory })`，在 `sidebar.panellist` 注册侧栏条目、在 `main` 注册同 id 的主面板（与宿主自带的插件管理器、定时任务完全同构），打开后就是 DailyScreen 工作台。

`cordis.patch.yml` 把 `dailyscreen-plugin` 插入宿主插件列表；`package.json` 的 `dsh.bundle.patch` 指向它。

## 运行准备状态

面板与 `GET /dailyscreen/api/status` 展示同一份准备结论：

- 数据目录：`config.dataDir` → `DAILYSCREEN_DATA_DIR` → `<DSH_HOME>/dailyscreen`。
- 解释器：`config.python` → `DAILYSCREEN_PYTHON` → `<数据目录>/venv` → 仓库内 `.local/dev-rework/venv`。已安装包没有独立环境时，PATH 上的 Python 只用于自检；面板显示创建独立 venv 的完整命令，完成后点「重新准备并重试」。不需要 `pip install`。
- 检查项：`python-interpreter`、`data-dir`、`sqlite`、`preflight`、`worker-module`，另对 PATH 回退增加 `python-venv` 检查；任一失败给出 `nextStep`，不会阻塞普通 DSH 会话。
- worker **在第一次业务使用时才启动**（面板点「执行一次测试调用」，或直接调 `POST /execute`）：插件启用阶段只做环境检查，不占进程，也不因为 Python 缺失拖慢宿主启动。状态里的 `worker.phase` 在这之前是 `stopped`，这不算故障。
- worker 启动时若遇到数据库版本不兼容、目录不可用或已占用，会向面板返回原因。`ready` 表示 Python 环境预检结论，`worker.phase` 表示实际启动状态。

## 单 worker 与重启

worker 在打开 SQLite 前持有 `<数据目录>/worker.guard` 的操作系统文件锁（Windows `msvcrt.locking`、POSIX `flock`）；`worker.lock` 的 `{pid, hostPid, startedAt}` 仅供诊断：

- 两个宿主同时启动时只有一个 worker 能持锁并打开 Core；另一方收到 `data-dir-busy`（HTTP 409）。PID 重用或陈旧 JSON 不影响判断。
- 进程退出由操作系统释放锁，下次持锁者覆盖旧诊断记录；不需要先读再删除陈旧记录。`worker.guard` 始终保留，不能在运行时删除。
- 宿主退出时 worker 从 stdin EOF 收尾，在释放文件锁前删除自己的 JSON 记录；强杀留下的 JSON 不代表仍被占用。
- 握手失败后须确认旧进程退出，才释放宿主进程内占用；超时返回 `worker-still-running`，继续等待实际退出。
- worker 意外退出时最多自动重启一次；再次失败停在 `failed`，由用户点「重新准备并重试」。
- 进程内停用 → 再启用时，新实例会等旧实例的收尾完成再抢锁，不会因为「自己上次还没退干净」而报 `data-dir-busy`。

## 请求身份与冲突

一次业务写入的身份是 `requestId`（`smoke.echo` 已按此实现，后续业务命令沿用）：

- 面板自己生成 `requestId`（`crypto.randomUUID()`）。传输失败时保留同一个 `requestId`，按钮变成「用原 requestId 重试」，不会换身份重复写入。
- Core 为每次请求存内容指纹（sha256 over `{actorId, command.name, command.input}`）。同一 `requestId` 重放同一份内容返回 `replayed`（不覆盖既有回执）；换了内容返回 `request-conflict`（HTTP 409），提醒换一个 `requestId`。
- 旧库（schema v1，无指纹列）在启动时迁移到 v2，既有回执视为「指纹未知」，重放照常放行。

所有插件 HTTP 入口先调用宿主的 `connection.requestRejection` 判定会话。未登录时返回 401，宿主拒绝来源时返回 403，认证服务尚未就绪时返回 503。`/execute` 和 `/retry` 还校验浏览器来源头。两端验证脚本使用宿主启动链接取得会话 cookie，并分别确认无会话写入和回执读取被拒绝。

## 验证覆盖边界

已核对：Web 端（独立 Home/Profile/数据目录/解释器）与桌面宿主内的加载、一次真实跨进程调用（committed → replayed → 冲突拒绝 → 回执读回）、单 worker 锁、停用后路由消失、重新启用后可用、退出后无残留进程、`dsh://` 关联未被改写。

进程内生命周期由测试覆盖：`tests/plugin-apply.test.ts` 断言 `apply()` 只注册一条路由、disposer 会注销；`tests/plugin-lifecycle.test.ts` 用真 subprocess + 真 HTTP 跑完整的一轮「启用 → 调用 → 停用（effect disposer）→ 再启用 → 再调用」，证明重新启用后跨进程调用仍然成功；`tests/client-bundle.test.ts` 用 esbuild 现打客户端包，在 `node:vm` 里按宿主约定执行，断言 `__ModuleLoader__.load` 的 id、`apply()` 注册了 `sidebar.panellist`（id `dailyscreen`）与 `main`（key `dailyscreen`）这一对、disposer 会把两处注册都交还。

浏览器侧不只看字符串：`scripts/lib/browser.mjs` 用 headless Edge/Chrome（独立资料目录 `<隔离根>/browser-profile`，CDP 走 `--remote-debugging-port`）打开带一次性 token 的页面，关掉入场弹窗，点侧栏的 `DailyScreen` 条目，等主区域出现面板，再点「执行一次测试调用」，核对页面上出现 `committed`/`replayed` 的回执与 Python Core 的回显，并断言页面没有未捕获异常。字符串层面的诊断仍在（`GET /?token=` → 303 + `dsh-auth-*` cookie → `/` 200；组合清单 `plugins/??<id>/client.js,…&rev=<hash>` 及其内含 `id: "dailyscreen-plugin"`）：单独取 `plugins/<id>/client.js` 必须带清单里的 `rev`，缺了就是 404。

Electron 窗口内的渲染和点击在当前实例上验收（插件常驻安装，详见下节）：因为独立 userData 与单实例锁无法隔离，这一层不称为隔离验收，也不做备份与回退。


## 桌面端核对

官方 Electron 桌面端（`DeepSeek Harness.exe`）把「插件宿主」作为 **Node 模式的独立子进程**启动，argv 形如：

```
<安装根>\DeepSeek Harness.exe --expose-internals <app.asar>\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\index.js
  <app.asar>\dsh <profile 目录> <resources>\runtime\primary-runtime <…>\pnpm.mjs <resources>\runtime\bin
```

`scripts/isolated-desktop.mjs` 就用**安装包里的同一入口、同一 argv** 复现这条启动路径，只换掉 `DSH_HOME`、Profile 与数据目录：

- 隔离根 `.local/dev-desktop-rework/`（独立 Home、web 模板 Profile `dailyscreen-desktop-rework`、独立数据目录与解释器）。
- 因为不进入 Electron 浏览器进程，**完全不碰 Electron userData**，也不注册/改写系统 `dsh://` 协议关联（脚本启动前后各读一次注册表比对）；脚本还会核对本次启动新出现的进程在退出后不残留。
- 为什么不能用 Chromium 开关隔离 userData：该可执行文件把 `argv` 交给 Node 解析，`--user-data-dir=<路径>`（含双参数形式）直接报 `bad option: --user-data-dir=…`（exit 9），`-- --user-data-dir=…` 会被当成脚本路径报 `Cannot find module`（exit 1），`--remote-debugging-port` 同样 `bad option`；覆盖 `APPDATA`/`LOCALAPPDATA` 也不管用——Windows 已知文件夹 API 不读环境变量，应用仍用日用的 `%APPDATA%\@deepseek-ai\dsh-desktop`，于是撞上日用实例的单实例锁，43–66ms 内 exit 0 退出（`lib/main.js` 用 `requestSingleInstanceLock()` 判定，且没有 `app.setPath('userData', …)`）。所以在「不新增 Windows 用户、不停日用实例」的前提下，窗口级隔离不可达。
- 同理，`desktop` 这个保留 Profile 名被普通 `dsh` CLI 拒绝（`error: profile "desktop" is managed exclusively by the Electron application`），只有应用内的桌面 CLI（`…\dsh-desktop-host\lib\cli.js`，带 `manageDesktopProfile: true`）能管理它。所以隔离核对走的是「另一套 Home + 另一个 Profile 名 + 直接启动桌面宿主进程」。

核对范围与边界：

- 已核对：插件在桌面宿主进程内加载、`/dailyscreen/api/status` 就绪、一次真实的 Python 调用（committed → replayed → 回执读回）、单 worker、客户端半体随插件装入桌面 Profile、退出后无残留进程、协议关联未被改写；宿主版本以 asar 内 `dsh/package.json` 为准，必须与 `host-lock.json` 的 `dsh` 一致。
- 窗口按用户要求在当前 Electron 实例上验收。插件常驻安装，测试后停用并保留安装与数据。步骤见下节，脚本核对桌面宿主进程。

### 在当前实例上开发与验收（插件常驻安装）

2026-11-11 起的工作方式（用户明确要求）：**插件保留安装在当前 Electron 实例的 `desktop` Profile**，开发与窗口验收直接在同一个实例上做；**测试后可停用（不卸载）**，继续改下一轮；**不保留回退备份，也不删除插件与数据目录**。

`plugin_manager` 的安装对当前 Profile 是**热生效**的，不需要重启应用（重启会结束本实例里的会话）：宿主半体的路由立刻可用，但**客户端半体要刷新一次窗口（`F5`）才会注册**，因为页面在加载时就固定了插件清单。

一轮改动的标准循环：

1. 改代码 → `pnpm run pack:plugin`（会在 `.local/pkgs/` 产出 tarball，并核对包内容）。
2. 原位更新：`plugin_manager install_bundle`（`target` 指新 tarball）或安装包内的公开 Desktop CLI `plugin --profile desktop add <tarball>`；必须拿到 `application: "applied"` 且 `warnings` 为空。
3. 刷新窗口（`F5`），侧栏出现 `DailyScreen`。
4. 核对宿主半体：`GET http://127.0.0.1:<桌面宿主端口>/dailyscreen/api/status` 应 200；`POST …/execute` 应 `committed`，同 requestId 重放 `replayed`，换内容 409。
5. 核对窗口：点侧栏条目打开工作台，点「执行一次测试调用」，面板里应出现「上次调用 … 回执 committed · 回显「…」」。
6. 这一轮做完需要让实例安静下来时，**停用即可**（`plugin_manager set_plugin` 把 `dailyscreen-plugin` 设为 `enabled: false`）：宿主半体路由消失、worker 从 stdin EOF 收尾并撤掉自己的锁、侧栏条目随 effect 一起撤掉；重新启用（`enabled: true`）后刷新窗口即恢复。**不要卸载、不要删 `<DSH_HOME>/dailyscreen`**——解释器 venv、数据库与回执都在里面。

不需要为验收做 Profile 备份或回退：插件始终从 `pnpm run pack:plugin` 的产物安装，出问题就改代码重新打包再原位更新。只有确实要彻底移除插件时才用 `remove_bundle`（那一步会同时移除 `node_modules/dailyscreen-plugin` 并让 bundles 列表回到原样）。

2026-11-11 按此循环在本机 `0.2.2-rc.1` 上跑过：install_bundle 热启用（`application: "applied"`、无 warning）→ `F5` 后侧栏出现 `DailyScreen` → 面板显示 `Python 环境就绪` 与四项检查通过（venv 解释器 `C:\Users\user\.dsh\dailyscreen\venv\Scripts\python.exe`、可写数据目录、SQLite、随包模块入口）→ 点「执行一次测试调用」后出现 `上次调用 09:41:09 · requestId 8cebfac0-… · 回执 committed · 回显「来自工作台的一次真实调用」`；`worker.lock` 记录 `pid 19360`（worker）与 `hostPid 22736`（桌面宿主），与面板一致。截图见 `.local/desktop-installed-panel.png`（不入包）。

窗口验收范围及已豁免项目见[开发验证与宿主故障恢复](testing-and-recovery.md#与日用实例并行的规则)。

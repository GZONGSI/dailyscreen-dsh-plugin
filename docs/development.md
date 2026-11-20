# 开发入口与验收

日常开发和验收复用现有 DSH Web 与官方 Electron 实例。先按改动运行相关的构建与测试，涉及宿主接入时再在两端核对受影响的流程。验收写入使用独立的插件 `dataDir`，临时切换后恢复原配置。只有必须验证的场景在现有环境中影响难以控制或判断时，才使用隔离宿主。环境选择见[测试与恢复](testing-and-recovery.md#环境选择)，本地产物的保留与清理见 [`.local` 治理规则](local-artifacts.md)。

## 前置条件

| 项 | 要求 | 当前锁定 |
| --- | --- | --- |
| Node | 插件构建 `^22.19.0 \|\| >=24.0.0`；官方 DSH CLI 需要 `>=24.9.0` | 24.x |
| pnpm | 12.x（`onlyBuiltDependencies` 写在 `pnpm-workspace.yaml`） | 12.3.4 |
| Python | `>=3.11`，需要 `sqlite3`（WAL） | 3.14.6 |
| 宿主 | 官方 Web CLI 和官方 Electron 内置宿主 | [`host-lock.json`](../host-lock.json) |

`host-lock.json` 固定验收版本。隔离脚本启动前核对 `dsh --version`，桌面脚本另核对官方安装包内的 `dsh/package.json`；版本不一致就停止。插件包的 `dsh.engines.dsh` 仍允许已验证过的最低版本 `0.2.2-rc.1`。

## 宿主频繁升级时

开发期间默认将本机 Web CLI 和官方桌面端留在 `host-lock.json` 所列的已验收版本，跳过中间候选版。只有开发或交付确实需要新版时，才安排升级并用同一个插件包、两端各自的测试数据跑 `host:verify` 和 `desktop:verify`。两端通过后记录新基线。

2026-11-19 核对本机 Web CLI、Electron 应用和内置宿主均为 `0.2.2-rc.5`。同一个 `dailyscreen-plugin` 0.2.2 候选包（59 文件，SHA-256 `525c43678e837bc206a3dc897d5b1ec65ab65e11e03b7bf22870fc67630cb6f2`）在 Web 通过 1,193 项断言，在官方桌面宿主通过 592 项断言。桌面首轮受旧测试库里已有的候选和处理记录影响，换用空的临时测试数据重跑通过，完成后恢复原测试数据目录。两端验证使用隔离 Profile，桌面通过安装包内置宿主和浏览器核对工作台。日志见 [Web](../.local/acceptance/20261119-dsh-rc5/host.log) 和 [桌面宿主](../.local/acceptance/20261119-dsh-rc5/desktop.log)。[RC5 发布说明](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.5)

2026-11-20 工单 04 的 `0.4.0-wencai.1`（76 文件，SHA-256 `8fd8c7bc5d497c7a4c69955470c4b259ffe27334d129e54b591d41fb79fbc30f`）通过 Web 问财真实交接与 Desktop 窗口核对。Web `pnpm run wencai:verify` 在隔离 Web 宿主上 73 项检查全部通过（真实登录态读取 8/127 个代码，1/3 页；草稿交接、TXT 下载、未连接状态）；Desktop 在当前官方 Electron 窗口完成受管 guest 的单页/多页真实读取、草稿交接、TXT 取消/保存、切页签释放重建和停用/重新启用。代码包 `host:verify`（全新空测试数据）和 `desktop:verify`（空目录 `data-04-final`）均通过；随后仅补充 README 合规条款，代码与测试未变；详细证据与边界见[工单 04](../.scratch/2026-11-10-first-release/issues/04-wencai-code-handoff.md)。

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
```

需要隔离宿主时使用以下命令。

```powershell
pnpm run host:profile        # 在 .local/dev-rework/.dsh 建隔离 Profile（web 模板）
pnpm run host:install        # 把 .local/pkgs 的 tarball 装进隔离 Profile
pnpm run host:start          # 前台启动隔离宿主（打印 Web 地址）
pnpm run host:verify         # Web 端到端核对：加载 → 调用 → 停用 → 重新启用
pnpm run wencai:verify       # Web 问财真实登录态、完整分页、导入草稿与 TXT 下载
pnpm run desktop:verify      # 官方桌面宿主与其提供的页面：加载 → 浏览器点击 → 调用与收尾
```

隔离验收脚本 `host:verify` 依次核对宿主版本与目录、安装、一次真实的跨进程调用（`smoke.echo`，含 committed / replayed / 回执读回）、停用后路由消失、重新启用后再次可用，并检查进程归属、数据目录位置、单 worker 锁与收尾清理。任何一项失败都会以非零退出码列出原因。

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

按需复用上面的隔离运行根，由实际调用初始化各自的 SQLite。旧版 02 的验证数据曾放在 `.local/dev/` 和 `.local/dev-desktop/` 中，退役前按 [`.local` 治理规则](local-artifacts.md) 核对用途。

- 脚本里的 `assertInsideDev(devRoot, target)` 校验数据目录与解释器等目标位于各自的隔离根中。
- 不修改日用 `~/.dsh`、不升级日用宿主、不改全局 PATH、不需要停用日用实例。
- 端口一律用 `--port 0` 由系统分配。
- 停实例时按本次隔离根路径或 Profile 名核对命令行归属。先等受管 worker 从 stdin EOF 自然收尾，再终止残留进程。
- 插件的 Python 模块随包分发，**不执行 `pip install`**：宿主在跑自检和启动 worker 时都会设 `PYTHONPATH=<包根>/python/src`（`src/host/preparation.ts` 与 `src/host/core-client.ts` 各设一次），`scripts/prepare-python.mjs` 用同一套环境验证 `import dailyscreen_plugin`；venv 只用来固定解释器版本（Web 用 `.local/dev-rework/venv`，桌面用 `.local/dev-desktop-rework/venv`）。
- 两个核对脚本只装 `pnpm run pack:plugin` 产出的 tarball，缺包直接失败——这样核对的是真正会被装进用户 Profile 的产物，而不是仓库目录。
- 装包细节：tarball 先按内容摘要复制成新文件名再安装（pnpm 对同一个 `file:` 路径不会重新复制内容），装完核对 profile 里记录的版本；本机 pnpm 在隔离 profile 里会崩（见[测试与恢复](testing-and-recovery.md#已知插件管理器在本机隔离-profile-里装不上2026-11-16)），脚本会在插件管理器失败时把同一个 tarball 解到 profile 的 `node_modules` 并登记依赖与 bundle，停用同样兜底移除。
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

一次业务写入的身份是 `requestId`（`smoke.echo` 与 `import.submit` 都按此实现）：

- 面板自己生成 `requestId`（`crypto.randomUUID()`）。传输失败时保留同一个 `requestId`，按钮变成「用原 requestId 重试」，不会换身份重复写入。
- Core 为每次请求存内容指纹（sha256 over `{actorId, command.name, command.input}`）。同一 `requestId` 重放同一份内容返回 `replayed`（不覆盖既有回执）；换了内容返回 `request-conflict`（HTTP 409），提醒换一个 `requestId`。
- 导入例外：`import.submit` 的回执指纹就是受理身份（操作者 + 命令 + 每个来源的类型/名称/内容摘要），不含上传暂存引用——通用指纹包含整份入参，若按它比较，「同内容换一个引用重传」会被误判成换了内容。详见下节。
- 旧库（schema v1，无指纹列）在启动时迁移到当前版本，既有回执视为「指纹未知」，重放照常放行。

所有插件 HTTP 入口先调用宿主的 `connection.requestRejection` 判定会话。未登录时返回 401，宿主拒绝来源时返回 403，认证服务尚未就绪时返回 503。`/execute`、`/retry` 与 `/staging` 还校验浏览器来源头。两端验证脚本使用宿主启动链接取得会话 cookie，并分别确认无会话写入和回执读取被拒绝。

## 导入、受理身份与恢复

工单 02_1 落地的导入链路（业务规则来自 Lite，见工单评论的提取记录）：

- **上传暂存**：`POST /dailyscreen/api/staging?name=<文件名>`，请求体是原始字节（单来源上限 20 MiB），返回 `{stagingId,name,size}` 并写到 `<数据目录>/staging/<id>`。面板把 `{kind,name,stagingId}` 放进待提交列表，移除只是丢掉这份引用。
- **受理先于任何批次**：`import.submit` 一次最多 30 个来源。Core 先把每份上传读进内存，缺任何一份就整次拒绝 `staging-missing`（提示重新选择文件，不写任何受理记录）；随后把原件原子复制到 `<数据目录>/imports/<批次身份>.src`（批次身份 = `sha256(requestId + "\u0000" + 来源序号)` 前 32 位），并在同一事务写 `import_requests`（请求身份、操作者、命令、北京时间导入日、逐来源指纹）与 `import_sources`（类型、名称、暂存引用、内容摘要、原件名）。提交成功后删除上传暂存；启动时对账删掉没有受理记录的原件与超过 24 小时的暂存。
- **逐来源发布**：解析在写事务外，每个来源一个短事务（批次行 + 逐股明细 + 候选/每日入选 + 来源证据）；只有最后一个短事务把整次命令的回执一起提交。批次状态：`published`、`empty`（真实零结果）、`all_unknown`（代码全未识别）、`rejected`（格式不支持/解码或解析失败）、`awaiting_selection`（多个候选代码列；交互式选择由 02_2 提供）。
- **每日入选**：`candidates`（候选项身份 = 证券身份，含队位）与 `daily_selections`（同一证券同一天一条）、`selection_sources`（每条来源证据）。同一天再遇到同一证券只追加来源（`source_only`）；跨日未处理合并（`merged`，保留队位）；已处理项重新进入待处理（`reopened`，移到队尾）。
- **身份与续跑**：`import_requests.fingerprint` 覆盖操作者、命令以及每个来源的类型/名称/内容摘要，它同时是 `import.submit` 的回执指纹。上传暂存引用只是上传位置、不参与身份：把同一份文件重新选一遍（内容相同、引用不同）仍能读回回执或续跑，内容变了才冲突。换命令、操作者、来源内容或声明 → `request-conflict`。有回执的请求按原 `requestId` 读回；没有回执的请求列在 `GET /import/requests`，用记录的来源声明原样续跑，内容从原件副本读，因此「暂存已正常清理」不影响恢复。批次身份只看请求与来源位置，续跑只补没有批次的来源，不会重复发布。
- **原件缺失、被改写或读不出来**：续跑时按受理摘要核对每份原件。丢失（`source-missing`）、内容与摘要不一致（`source-corrupt`）、被其他程序占用读不出（`source-unreadable`）都只让这一份落 `rejected`，其他来源照常续跑。请求还没结束时重新选择同一份文件（摘要一致）会用它补回原件并继续这一份；**回执写过之后再传只会读回结论**，所以批次结果页给的是可行下一步：用新的请求重新导入这一份。
- **身份核对**：新暂存引用首次出现时按受理摘要核对原件，否则返回 `request-conflict`。schema 5 在 `import_verified_uploads` 记录核验通过的引用与来源位置。首次受理和已核验的引用都可以在正常清理暂存后继续重放。
- **升级后的旧请求**：v4 只保存首次受理的暂存引用。v4 中已经核验并清理的新引用缺少可核对的记录，升级后按 `GET /receipt?requestId=` 查回执，也可用首次受理的来源声明重放。
- **输出上限**：一帧 ≤1 MiB。批次明细的来源文本按 40 字符回显，错误文本按 200 字符回显。歧义提示最多列举 5 列并给出总列数。读历史批次、查旧回执和重放也应用这些显示上限。归档失败沿用当前的恢复指引，回执保存的业务事实保持原样。worker 写帧前再核一次大小，超限时回 `response-too-large` 错误帧并继续服务。
- **读取**：`GET /import/batches?limit=&offset=`、`GET /import/batch?batchId=&limit=&offset=`、`GET /import/requests?limit=`、`GET /candidates?limit=&offset=`。分页参数只收十进制整数（`10oops`、`-1` → 400）；逐股明细默认 100 行、上限 500，结果摘要不带逐股明细，保证一次响应装得进一帧。明细里来自来源的文本（原始代码、代码、代码列表头）超过 40 字符会截断并加 `…`；逐股身份仍按全文判定，完整内容以 `<数据目录>/imports/` 里的原件为准。批次摘要带原件内容摘要（sha256）与实际读法（编码、分隔符、代码列、是否有表头），续跑和问题定位据此核对；最近批次可用 `offset` 翻页。
- **固定时钟**：设置带时区的 `DAILYSCREEN_NOW`（例如 `2026-11-16T23:50:00+08:00`）让 worker 用固定时钟，跨日导入日与恢复用例因此可复现；生产不设这个变量。导入日只在首次受理时取一次北京时间日期。
- **证券名单与样本**：`resources/securities.json` 由 Lite `data/securities/initial_snapshot.json` 抽取（有效交易日 2026-08-28、5551 条），`--check` 会核对它可读；两份固定 CSV 样本在 `resources/samples/csv/`（见同目录 README 的预期结果）。

## 文本、XLSX、链接与批次内确认（工单 02_2）

来源类型有四种：`csv`、`text`、`xlsx`、`link`（`POST /dailyscreen/api/staging?name=&kind=`，`kind` 缺省 `csv`）。一次 `import.submit` 可以混合提交，每个来源仍独立成批。

- **解析规则**（业务规则提取自 Lite，提取记录见工单评论）：
  - **文本**：每一行都是代码时走纯代码模式（`readAs.input_mode=pure_codes`），出现非代码行明确失败、不在正文里猜代码；有分隔符或空白分列时按粘贴表格走共享的代码列识别。尾行「数据来源：…」在判断模式与分隔符之前删掉——问财页面复制出来的内容常带这一行。
  - **XLSX**：只用标准库 `zipfile` + `xml` 读取（不引入 openpyxl，隔离环境因此不需要联网装包）。数值单元格按显示格式还原文本：`000000` 这类纯零占位补回前导零；公式单元格没有缓存值时明确失败并说明"请在 Excel 里改为数值"；多个非空工作表停在待选择。旧版 `.xls` 与非 ZIP 内容按"无法读取 XLSX"拒绝。
  - **链接**：只保留链接本身（原件就是那一行 URL）。问财结果的完整读取与一键交接在「问财」页签（工单 04）；链接批次仍停在待确认，下一步是把这次查询结果里的代码补录进来。
- **批次内确认** `import.resolve` `{batchId, sheet?, columnIndex?, codes?}`：确认沿用原批次身份、原来源与**原导入日**，把这次真的读出来的结果写回同一个批次；已确认的选项累积在 `resolved.options`，每次动作（工作表与代码列下标、补录行数与内容摘要）记在 `resolved.steps`（只保留最近 5 次，避免批次记录无限增长）。仍然歧义时批次继续停在待选择（例如先选工作表、再选代码列）；不属于待选择/待确认的批次返回 409 `state-conflict`。补录代码只用于链接来源，表格来源给 `codes` 会被拒绝（否则批次内容与保留的原件对不上）。"稍后处理"只收起界面上的选项，不改业务事实，批次仍是待确认，可以从最近批次回来继续。
- **从原件重试** `import.retry` `{batchId}`：只有被拒绝的批次可以重试。确认和重试都先核对原归档的摘要，原件丢失或被改写时提示用新请求重新提交。界面只在原件暂时读不出来时显示重试入口。链接原件恢复可读后，原批次回到待补录，导入日保持首次受理日期。
- **选股结果交接与代码草稿**：数据目录里一份草稿（`import_drafts`）与待处理的交接（`import_handoffs`）。`GET /import/draft` 读草稿与最近一次待处理交接；`import.draft.write` 保存（带 `expectedRevision`，别处改过返回 409 `state-conflict`）；`import.draft.handoff` `{codes, source}` 只登记交接（去空白、按首次出现去重），**不改草稿、不发布候选**，新的交接会把还没处理的那次记为 `superseded`（只保留一次待处理，旧的不会永远处理不了）；`import.draft.apply` `{handoffId, mode, expectedRevision}` 由用户选择 `replace`/`append`/`keep`，追加只补草稿里还没有的代码。只有把草稿作为文本来源明确提交（`import.submit`）才会识别并发布候选。
- **上限**：选中的 XLSX 工作表超过 20 000 行时拒绝该来源并提示拆分。待选择选项最多 20 个，预览最多 5 行 12 列，每格 40 字符。草稿正文最多 50 000 字符，一次交接或补录最多 5 000 行。草稿回执保留修订号、行数与时间，正文由 `GET /import/draft` 读取。
- **样本**：`resources/samples/text/`（纯代码、粘贴表格）、`resources/samples/xlsx/`（真实问财工作簿 100 行、多工作表、多代码列与前导零、公式无缓存）。真实工作簿是 Lite 留存原件的原字节副本；边界样本由 `scripts/samples/make-xlsx-samples.py` 生成。预期结果见 `resources/samples/README.md`。Lite 留存的原件里只有一份真实工作簿，且它只有一个工作表、一列文本代码；"多工作表/多代码列/数值前导零"的真实文件在本机不存在，因此这几条边界用合成样本覆盖，真实文件负责核对编码、工作表、代码列与证券身份。
- **与 Lite 的有意差异**：XLSX 读取只用标准库；粘贴文本先删「数据来源：…」尾行再判断模式；链接来源在工单 04 之前不能自动读取，只能补录；不保存来源附带的额外列。业务口径（识别、去重、导入日、同来源证据）不变。
- **回执的边界**：`import.submit` 的回执是"当时"的事实（例如提交时批次还在待选择），确认动作有自己的回执与 `resolved` 记录；批次的**当前**状态以 `GET /import/batch`、`/import/batches` 为准，不拿旧回执冒充现状。

切回导入或刷新草稿时，保留未保存的正文和编辑所基于的修订号；放弃修改才用服务端正文替换本地编辑。保存或处理交接的响应丢失时，可用「核对回执并重试」按原身份恢复。

## 问财代码交接（工单 04）

工作台第一个页签是「问财」，与「导入」相邻；首次打开仍默认落在「导入」，不打断既有导入/候选/观察流程，之后按用户上次选择的页签恢复。两种承载共用同一份提取器 `resources/page-assistant/extract.js`（只读 DOM，不访问网络/Cookie，只收 6 位代码字符串并保留前导零）：

- **Web（问财原网页 + 页面助手）**：插件用 `window.open` 打开结果页并保留 opener；用户安装一次轻量 MV3 扩展（`resources/page-assistant/`），content script 在问财页报到、响应读取。插件只接受 `event.source` 是打开的窗口且 origin 属于 `*.iwencai.com` 的消息。页面助手未安装/未连接时，界面显示「没有检测到页面助手」、下载 ZIP 的入口和安装后刷新/重新连接的下一步；不把“打开了页面”当作已连接。
- **Desktop（自有租约 guest）**：`acquire('dailyscreen-wencai')` → `name=lease`、`partition=partition`、`src=about:blank#lease` → `dom-ready` 后导航；通过 `webview.executeJavaScript` 注入同一份提取器并轮询读取 job。页签切走或插件停用即释放租约、webview、轮询和消息监听；页面标签显示“第 N 次创建”，切换后可核对。分区登录态在应用进程存活期间复用，宿主重启后丢失，需要重新登录。
- **读取完整性**：读取从第 1 页开始翻完当前结果的所有分页，结果必须满足“页面声明总数 == 去重代码数 == 实际读取页数覆盖”。不完整（总数缺失、页数不够、重复页、空页、跳登录、超时）时结果卡明确说明原因并禁用交接；不把当前可见行或重新查询冒充完整结果。
- **两个去向**：`传入导入页` 调用 `import.draft.handoff` 只登记一次待处理交接（`codePreview` 供草稿卡显示预填代码），不发布候选；用户在草稿卡选择追加/替换/保留当前编辑，只有明确提交草稿才走既有导入。`下载 TXT` 使用宿主公开的 `fileActions.save` 以 `read → Blob` 输出同一集合：Web 返回浏览器下载（不声称保存路径），Desktop 走原生保存对话框并返回实际保存路径或取消结果；两处都保留前导零。
- **接口**：`GET /dailyscreen/api/wencai/assistant`（版本/文件/下载入口）、`/assistant.zip`（ZIP）、`/assistant/extract.js`（Desktop 注入源码）；三者都走现有会话认证。

验证：`pnpm run wencai:verify` 在隔离 Web 宿主（`.local/dev-rework`、DSH `0.2.2-rc.5`）里启动独立 headless Edge（加载页面助手），从 Lite 运行目录读取已保存的问财登录态（只读，不打印 Cookie），完成真实单页与多页读取、传入导入草稿、TXT 下载和未安装助手状态，结果写入 `.local/acceptance/wencai-web-report.json`。Desktop 在当前官方 Electron 窗口用 UI Automation 核对：受管 guest 创建/重新检查登录/真实读取（单页与多页）、传入导入草稿、TXT 保存与取消、切页签释放并重建、停用后侧栏/路由消失且重新启用后登录态仍在。证据见 `.local/acceptance/desktop-wencai-*.png` 与 `.local/acceptance/desktop-wencai-txt.txt`。桌面窗口这一轮使用日用数据目录而非独立 `dataDir`：交接向草稿追加 7 个代码（修订 2，10 行），验收后已把草稿恢复为原 3 行（修订 3）；独立 `dataDir` 的窗口复验留作 08 的边界。

## 候选归类、逐股处理与连续导航（工单 02_3）

业务规则提取自 Lite `classification/service.py`、`classification/path.py` 与前端 `useClassificationWorkspace`／`CandidateQueue`／`CandidateCard`（提取记录见工单评论）。

- **候选与每日入选**：一只股票一个候选项（身份即证券身份）；`daily_selections` 记录每个导入日，`selection_sources` 记录来源批次证据。同一天再次遇到只追加来源；未处理（`pending`/`later`）跨日合并保留队位与状态；已处理项跨日再次入选回到待归类并移到队尾，处理记录里留下 `reopened`。
- **状态与动作**：`pending` 待归类、`later` 稍后处理（仍在待归类池、队尾）、`dismissed` 暂不关注、`cleared` 主动清理；`observed`/`skipped` 由观察动作写入。`candidate.act` `{action, items:[{candidateId, expectedRevision}]}` 单股与批量共用：逐项核对状态门与版本，可预期失败逐项返回（`state-conflict`/`not-found`），其余异常回滚整批；状态、处理记录（`candidate_history`）与回执同一事务。`candidate.cleanup` 把当前待归类池（可按导入日）清为 `cleared`，导入、来源与处理记录保留。单股动作与清理的完成提示带完整 requestId；批量结果面板逐股列出回执与失败原因。
- **队列顺序**：`queue_order` 决定先后；同批新建共用序号并按证券身份稳定排序；稍后处理移尾、主动重新归类移首，其余动作不排队；动作成功后把队位归一为 1..N（重新归类的 `min-1` 因此不会留下负数），点选、搜索与排序都不改队列。
- **筛选与排序**：已应用条件持久化在 `classification_view`（导入日、首次/再次入选、处理范围、观察关系、结果、搜索、排序）。观察关系以 schema 9 的 `observation_groups` / `observation_memberships` 为准，组和成员关系由 02_4 的观察动作写入。没有指定导入日时，「首次」表示只有一次入选记录，「再次」表示多次入选。列表每页 100 行，服务端排序后再分页。
- **浏览路径**：`candidate.view` 从当前游标截断前进分支并追加一步；`candidate.navigate` 优先沿历史前后移动（结束卡也是可回看的一步），到路径末端才在当前筛选里找尚未查看的待归类项，找不到就追加结束卡。`expectedCursor`/`expectedRevision` 不匹配时只回报真实位置，迟到的导航不会跨过第二只。浏览命令的浏览位置与回执也在同一事务提交，重放不会重复推进。筛选/搜索变化开启新一轮并落到范围首项；主动重新归类不移动浏览位置。本轮统计里的「已处理」指本轮访问过的候选里当前已处理的数量，不是本轮处理动作的次数。
- **读取与恢复**：`GET /candidates?limit=&offset=` 返回候选分页、待归类总数和当前队位。`GET /candidate?candidateId=&offset=` 分页返回每日入选、来源和处理记录。一次读取在同一 SQLite 快照中完成。快速选股用浏览修订号拒绝迟到的旧请求。写入结果未知时保留原请求身份供核对，动作已保存而切换失败时，先显示已提交状态，再单独重试导航。
- **界面**：筛选条、可勾选列表、当前候选卡、本轮结束卡与批量结果面板；窄面板在列表与详情间往返并恢复列表滚动位置。动作保存后自动前进；导航失败只重试导航（「已保存，切换失败」）。批量确认框列出证券，处理后留在列表，逐股结果可只重试失败项。过期动作由 Core 拒绝并提示刷新。
- **核对数据**：真实工作台验收回放 Lite 留存的问财 CSV 原件，识别 41 只，并核对逐股处理和 Shift 批量后保留的来源。过期版本等精确边界仍用随包证券名单生成 5 只本日未入选的候选。
- **批量**：全选读取当前筛选的各页，并核对候选身份和动作版本组成的摘要。超过 500 只时，界面按确认快照分次提交，每次有独立回执，逐股显示结果。行情列随 03 接入；观察组和关系写入见下一节。

## 观察组、个股笔记与浏览恢复（工单 02_4）

业务规则提取自 Lite `observations/service.py`、`notes/service.py` 与前端 `ObservationWorkspace`／`NoteWorkspace`。

- **组与关系**：`observation_groups` 只有创建、改名与删除；一只股票可属于多个组。schema 9 首次迁移种下「默认观察组」，删除后重启不再重建。组版本 `revision` 在改名和成员实际增删时推进；删除组只删该组关系，其他组、候选处理状态、来源、处理记录与笔记都保留。
- **状态门**：`observation.observe` 增加所选组并把未处理候选记为 `observed`（组关系、状态、处理记录与回执同一事务）；已处理项需先主动重新归类。`observation.skip` 只适用于仍在观察组的未处理候选，保留关系记为 `skipped`；`observation.leave` 移出所选组，仍有其他组记 `skipped`，全部移出记 `dismissed`。`candidate.act` 的 `dismiss` 在仍有观察关系时明确拒绝。`observation.membership.save` 整组替换关系，只改关系、不推进候选版本；从候选页和观察页共用同一条证券事实。
- **版本与冲突**：关系写入核对候选 `expectedRevision` 与受影响组的 `expectedGroups[{groupId,revision}]`（当前组与目标组的并集）；改名/删除组核对组版本。过期操作返回 409 `state-conflict` 并提示重新读取，不盲写；组操作、关系动作与笔记的回执都与业务事实同事务提交。
- **观察工作表**：`observation.view` 按当前组和排序分页返回去重成员，每页最多 100 只；观察组每页最多 200 个。视图带 `state {groupId, sort, currentSecurityId}`。`observation.update`／`observation.focus` 推进 `navigationRevision`，回执只带已保存的位置，最新列表通过读取接口获取。跨组查找保留当前组和排序，直接打开目标详情并标明目标不在当前组。普通读取不改变位置。排序取值是 `joined`／`joined_asc`／`name`／`name_desc`／`code`／`code_desc`。
- **个股笔记**：笔记以证券归属，跨导入日期和入口共用。个股详情首屏最多 20 条，更早记录用 `note.list` 读取，每页最多 50 条。笔记按编码后的字节数限制页大小，下一页的 `offset` 按实际返回条数推进。`note.create`／`note.update`／`note.delete` 核对读取时的 `revision`，过期返回 409。保存或删除不改变候选状态，也不移动观察位置。冲突时保留草稿并提供读取最新版本，结果未知时保留原命令及请求身份等待核对。
- **证券查找**：`GET /search?q=&limit=`（最多 20 行）只查已导入证券，按代码/名称返回状态、观察关系与组。工作台级查找只读，不改变候选筛选、观察组、排序或当前证券。
- **跨工作区**：查找结果打开候选用 `candidate.view`，打开观察用 `observation.focus`；观察详情的「去归类」先定位候选，已处理证券的「重新归类」先执行 `candidate.act reclassify` 再定位，之后切到候选页签。跳转保留候选筛选/排序与观察排序；目标不在当前观察组时观察组回到汇总视图，避免目标被筛掉。
- **读取与路由**：`GET /observation/groups`、`GET /observation`、`GET /search`、`GET /notes?securityId=&offset=&limit=`；共用详情继续用 `GET /candidate?candidateId=&offset=`，所以候选卡与观察详情不会各拼一套来源、处理记录和笔记。
- **界面**：第三个「观察」页签；左侧组列表（全部/单组、新建/改名/删除）、成员表（名称/代码、状态、所属组、加入日期、排序）、右侧共用详情。候选详情增加「加入 / 保留观察」「跳过」「移出观察组」与笔记；观察详情增加「调整观察关系」「去归类/重新归类」与同一笔记组件。窄面板在列表与详情间往返并恢复列表滚动。笔记支持快捷新增、全部笔记、编辑、删除、Enter 换行、Ctrl/Cmd+Enter 保存、关闭未保存时继续/放弃，以及冲突时保留输入。
- **核对数据**：HTTP 核对用 02_3 生成的真实候选，从空关系开始创建/改名/删除组，核对加入/保留观察、多组替换、过期组版本、过期笔记版本、查找、观察位置恢复、跳过/移出与删除组后的事实保留；浏览器用 Lite 留存 CSV 的真实候选走加入观察 → 笔记新增/编辑/冲突/放弃 → 工作台查找打开观察 → 调整多组 → 重新归类/去归类 → 删除组 → 重开恢复 → 窄面板滚动。
- **有意差异**：没有行情列（随 03）；笔记只保留当前正文，不做修订历史；组没有归档、拖动排序或批量加入观察；批量观察留给 05 的 Agent 协作按需接入。

## 验证覆盖边界

已核对：Web 端（独立 Home/Profile/数据目录/解释器）与桌面宿主内的加载、一次真实跨进程调用（committed → replayed → 冲突拒绝 → 回执读回）、单 worker 锁、停用后路由消失、重新启用后可用、退出后无残留进程、`dsh://` 关联未被改写。2026-11-16 的两端核对（`host:verify`、`desktop:verify`，日志在 `.local/verify-host-022-selection.log` 与 `.local/verify-desktop-022-selection.log`）另外跑了工单 02_2 的整条新路径：五种来源的混合提交、批次内选工作表/代码列、稍后处理与回来继续、补录链接代码、按原身份重新运行被拒批次、草稿保存与交接处理，以及真实浏览器里的同一串点击；两轮（启用态与重新启用）都通过，Web 端合计 418 项断言、桌面端 208 项。

2026-11-17 的两端复验见 `.local/verify-host-023-repaired.log` 和 `.local/verify-desktop-023-repaired.log`。Web 停用和重新启用后的第二轮也通过。两端浏览器均覆盖 Lite CSV 的逐股处理、Shift 批量与重开读回，窄面板返回列表时核对恢复到 40 像素的滚动位置。

2026-11-18 的两端核对（日志 `.local/verify-host-045.log`、`.local/verify-desktop-045.log`）在 02_3 路径之后加入工单 02_4：Web 端两轮共 1,068 项断言（观察/笔记/查找相关 244 项），桌面端 533 项（相关 122 项）；两端都通过真实导入候选上的创建/改名/删除组、加入/保留观察、多组替换、跳过/移出、过期组版本、过期笔记版本、共用详情笔记、工作台查找、观察位置恢复与删除组后事实保留。真实浏览器的观察页签、笔记冲突、跨工作区跳转和窄面板滚动也包含在两类断言里。

导入：`scripts/lib/import-check.mjs` 通过正式 HTTP 入口上传两份固定 CSV（UTF-8 逗号、GBK 分号）并一次提交，核对两个来源都是 `published` 与从结果页能看到的数量、北京时间导入日、代码前导零与权威名称、批次内重复与未识别原因、同日第二份来源只追加证据、同身份重放返回同一结果、同名同内容换一个暂存引用仍是 `replayed`（上传引用不参与身份）、同一个来源名换一份内容 409 `request-conflict`、批次只增两个、没有未完成请求，以及候选队列里 000001 只有一条每日入选且来源数正确。Web 与桌面两个核对脚本都跑这一套。

文本/XLSX/链接与批次内确认：`scripts/lib/import-check.mjs` 的 `verifyFormatsAndDrafts` 经正式 HTTP 入口一次提交五个来源——纯代码文本、真实问财工作簿、多工作表+多代码列 XLSX、链接、公式无缓存的 XLSX——核对五个批次依次是已发布/已发布/待选择/待确认/被拒绝、共用北京时间导入日、实际读法（`input_mode`、工作表、代码列、工作表数）与逐来源 `retryable`（待选择/待确认/确定性解析失败都不标"值得重试"）；然后在原批次里选工作表（仍待选择、`resolved.options.sheet` 记住）→ 选代码列（发布，批次身份与导入日不变，逐股位置为「候选!第2行」）→ 补录链接代码（4 行按 3 只发布，`readAs.supplemented=true`）→ 让表格批次带 `codes` 被拒（400，补录只用于链接）→ 按原批次身份重新运行被拒批次（批次身份不变、`resolved.steps` 记录动作）→ 对已发布批次重试得到 409 `state-conflict`；再核对回执读回与重放、批次只增 5 个、没有未完成请求，以及候选里 000001 仍只有一条每日入选、来源证据 ≥3。草稿部分核对：保存（修订 +1）、旧修订保存 409、交接登记（3 个代码去重）、保存与处理交接不发布候选、用户选择追加后草稿无重复行且修订 +1、明确提交草稿后 000001 的来源证据增加。Web 与桌面两个核对脚本都跑这一套。

候选归类：`scripts/lib/import-check.mjs` 的 `verifyClassification` 每次从随包证券名单取 5 只**今天尚未入选**、且共享 4 位代码前缀的证券（读 `daily_selections` 只为挑测试输入，业务动作仍走正式入口），经 `import.submit` 发布后核对它们都在已应用条件下可见；随后按名称/代码查找、按代码降序排序，逐股「稍后处理」「暂不关注」「重新归类」及处理记录、过期版本拒绝与刷新后重试、批量 3/3 与 1 成功 1 过期、只重试失败项、按搜索收窄后的结束卡/上一个/开始新一轮/本轮统计、重开 worker 后搜索条件/当前候选/路径恢复。两次核对使用同一个隔离数据目录也不再受同日重复来源影响。

观察组与笔记：`scripts/lib/import-check.mjs` 的 `verifyObservation` 接着真实归类样本，从空关系开始创建/改名两个组、过期组版本改名、加入/保留观察、整组替换为两个组、过期组版本关系保存、按代码和名称查找、过期笔记版本与正常更新、保存观察组/排序/当前证券并在重开 worker 后读回；再把候选重新归类后跳过、部分移出、全部移出，验证 `skipped`/`dismissed` 与保留关系；最后重加一个组、删除另一个组，核对其他关系、笔记、来源与处理记录仍可读回。

真实浏览器（headless Edge/Chrome + CDP）另外完成一条工作台路径：用 `DOM.setFileInputFiles` 往隐藏的 file input 里选文件 → 待提交列表出现两个来源 → 移除误选 → 重新选择 → 提交后停在结果页（自动选中本次批次并显示「平安银行」）→ 在最近批次里点开先经正式入口提交、文件名与证券都只属于它的历史批次（标题切换为该文件名、明细显示「贵州茅台」）→ 点「下一页」翻到第二页、再点「上一页」翻回第一页（区间等于 `第 1–20` / `第 21–min(40,总数)`，需要时先经正式入口把批次补到 21 个）→ 点「开始归类」进入候选队列并看到本次导入的证券；再切回导入工作区，分别用「粘贴文本」与「链接」方式加入待提交并逐项移除（编辑区随方式切换），经正式入口提交三个需要确认的来源，按批次 id 点开多工作表批次 → 看到表格形式的最小预览 → 点「稍后处理」确认批次仍是待选择、再点「继续选择」→ 点「工作表「候选」」→ 点「代码列「股票代码」」→ 看到「已发布」「贵州茅台」与读法里的工作表/代码列 → 点开链接批次，在补录框里填代码并点「补录并发布」→ 点开公式无缓存批次，看到原因与"用新的请求重新选择文件提交"的下一步且没有「从原件重试」→ 在草稿里输入代码并保存，经正式入口登记一次交接，点「刷新草稿」看到「新交接」，点「追加到草稿」确认没有重复行，点「提交草稿」并在结果页看到本次提交、000001 的来源证据增加。

候选工作台的真实点击接着同一路径：宽视口（1280×900）里按代码查找并打开详情 → 「稍后处理」保存后自动前进或进入本轮结束 → 「上一个」回看显示「稍后处理」→ 按共同代码前缀筛出两只 → Shift 连选确认「已选 2 只」→ 批量稍后处理，确认框列出两只并逐股成功 2 → 先经正式入口改掉另一只，再批量得到 1 成功 1 失败 → 「重试失败项」成功 → 清空查找后重新查找，经正式入口把当前候选改成新版本，再用界面上的旧版本提交，看到「候选状态已变化」与刷新后的真实状态 → 重新加载页面后重新打开面板，恢复搜索条件、当前候选与路径 → 窄视口（620）点行进详情、「返回列表」回到列表 → 确认「清理待归类池」后列表为空、待归类计数 0。

观察工作台的真实点击接着同一路径：观察页签创建并改名两个组 → 从候选详情勾选核心组完成归类 → 观察列表点开共用详情，Ctrl/Cmd+Enter 保存多行笔记、全部笔记编辑、关闭未保存草稿时继续/放弃、另一入口改正文后用旧版本保存看到冲突且草稿保留 → 工作台查找按代码打开观察并定位 → 调整观察关系到两个组且保持候选状态 → 重新归类切到候选，再从观察「去归类」定位 → 删除第二组后笔记、来源与处理记录仍可读 → 单组与名称排序并由 worker 重开恢复 → 620 宽列表滚动到 40 像素后进详情再返回恢复。

导入恢复：`python/tests/test_import_recovery.py` 用生产 worker 的 JSONL 入口在三个中断点各跑一遍（受理后首批落库前、批次之间、业务已提交但响应未到达），中断由 `python/tests/support/crash_worker.py` 在进程内直接退出模拟；随后用同一数据目录重启真实 worker，按原 requestId 读回或续跑。覆盖上传暂存已清理、跨日导入日不变、批次不重复、回执与首次提交一致、单份原件被改写只让该来源落 `source-corrupt`、单份原件被占用只让该来源落 `source-unreadable`、部分提交后替换未落库来源得到 409 且第一批保留、同名同内容重传仍是 `replayed`。同一文件另有重开数据目录后的批次内确认：多工作表+多代码列先选工作表（仍待选择）再选代码列（发布，批次身份与导入日不变、逐股位置带工作表名）、链接批次补录代码按原导入日发布、原件恢复可读后从原件重试同一个被拒批次、草稿与交接在重启后仍可读并由用户决定后再提交（提交前候选不增加）。`python/tests/test_import_service.py` 另覆盖换命令/操作者/来源声明的冲突、未完成请求列表、缺件拒绝后的下一步、超长单元格在一帧内的截断（含旧批次按读回路径截断）、宽表歧义提示的长度上限、逐股明细分页与数量上限；`python/tests/test_import_selection.py` 覆盖文本/XLSX/链接来源、待选择选项与预览、CSV 与 XLSX 的列选择、确认的重放与冲突、链接补录、从原件重试与缺件说明、草稿修订冲突与交接的替换/追加/保留；`python/tests/test_worker.py` 覆盖"一帧超限只回错误帧、worker 继续服务"。

进程内生命周期由测试覆盖：`tests/plugin-apply.test.ts` 断言 `apply()` 只注册一条路由、disposer 会注销；`tests/plugin-lifecycle.test.ts` 用真 subprocess + 真 HTTP 跑完整的一轮「启用 → 调用 → 停用（effect disposer）→ 再启用 → 再调用」，证明重新启用后跨进程调用仍然成功；`tests/client-bundle.test.ts` 用 esbuild 现打客户端包，在 `node:vm` 里按宿主约定执行，断言 `__ModuleLoader__.load` 的 id、`apply()` 注册了 `sidebar.panellist`（id `dailyscreen`）与 `main`（key `dailyscreen`）这一对、disposer 会把两处注册都交还。

浏览器侧不只看字符串：`scripts/lib/browser.mjs` 用 headless Edge/Chrome（每次新建独立资料目录 `<隔离根>/browser-profile-*`，退出后清理；CDP 走 `--remote-debugging-port`）打开带一次性 token 的页面，关掉入场弹窗，点侧栏的 `DailyScreen` 条目，等主区域出现面板，再点「执行一次测试调用」，核对页面上出现 `committed`/`replayed` 的回执与 Python Core 的回显，并断言页面没有未捕获异常。字符串层面的诊断仍在（`GET /?token=` → 303 + `dsh-auth-*` cookie → `/` 200；组合清单 `plugins/??<id>/client.js,…&rev=<hash>` 及其内含 `id: "dailyscreen-plugin"`）：单独取 `plugins/<id>/client.js` 必须带清单里的 `rev`，缺了就是 404。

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

- 已核对：插件在桌面宿主进程内加载、`/dailyscreen/api/status` 就绪、真实 Python 调用（committed → replayed → 回执读回）、退出后无残留进程、协议关联未被改写。脚本还用独立浏览器打开桌面宿主实际提供的页面，从侧栏点开工作台并执行一次调用，验证客户端半体能加载、渲染并显示回执。
- 窗口按用户要求在当前 Electron 实例上验收。插件常驻安装，测试后停用并保留安装与数据。步骤见下节，脚本核对桌面宿主进程。2026-11-16 已按这一方式做过一次窗口级验收（工单 02_1），记录在同一节。

### 在当前实例上开发与验收（插件常驻安装）

2026-11-11 起的工作方式（用户明确要求）：**插件保留安装在当前 Electron 实例的 `desktop` Profile**，开发与窗口验收直接在同一个实例上做；**测试后可停用（不卸载）**，继续改下一轮；**不保留回退备份，也不删除插件与数据目录**。

`plugin_manager` 的安装对当前 Profile 是**热生效**的，不需要重启应用（重启会结束本实例里的会话）：宿主半体的路由立刻可用。客户端半体在 2026-11-16 这轮里也直接出现在**已经打开的**窗口里（侧栏条目随即出现）；`F5` 之后重新加载的是已安装产物，面板与既有批次照常显示；停用与重新启用同样即时生效，不需要刷新。要确认页面用的确实是最新产物，按一次 `F5` 最稳。

一轮改动的标准循环：

1. 改代码 → `pnpm run pack:plugin`（会在 `.local/pkgs/` 产出 tarball，并核对包内容）。
2. 原位更新：`plugin_manager install_bundle`（`target` 指新 tarball）或安装包内的公开 Desktop CLI `plugin --profile desktop add <tarball>`；必须拿到 `application: "applied"` 且 `warnings` 为空。
3. 刷新窗口（`F5`），侧栏出现 `DailyScreen`。
4. 核对宿主半体：路由注册生效时 `GET http://127.0.0.1:<桌面宿主端口>/dailyscreen/api/status` 会返回 **401**（未带会话）而不是 404；要看真实响应就在窗口里看面板，或换一份带会话的请求来核对 committed / replayed / 409。
5. 核对窗口。点侧栏条目打开工作台，从页头进入「运行与诊断」，点「执行一次测试调用」。诊断窗口应显示真实回执和回显。
6. 这一轮做完需要让实例安静下来时，**停用即可**（`plugin_manager set_plugin`，`target` 用加载器条目 id `include:dailyscreen`，传 `enabled: false`；包名 `dailyscreen-plugin` 会被判 `unknown-plugin`）：宿主半体路由消失（再次请求变成 404）、worker 从 stdin EOF 收尾并撤掉自己的锁、侧栏条目随 effect 一起撤掉；重新启用（`enabled: true`）后条目与路由立即恢复。**不要卸载、不要删 `<DSH_HOME>/dailyscreen`**——解释器 venv、数据库与回执都在里面。

2026-11-19 在 Windows RC5 桌面实例在线换包时，运行中的 DailyScreen worker 占用了本插件安装目录，随附 pnpm 在替换 `node_modules/dailyscreen-plugin` 时返回 `ERR_PNPM_EPERM`。遇到这一错误，先停用 DailyScreen 并确认其 worker 已退出，再用带摘要文件名的同一候选包重试。启用后刷新工作台，从「运行与诊断」确认 worker 状态。其他包路径的 `EPERM` 按实际占用归因。

不需要为验收做 Profile 备份或回退：插件始终从 `pnpm run pack:plugin` 的产物安装，出问题就改代码重新打包再原位更新。只有确实要彻底移除插件时才用 `remove_bundle`（那一步会同时移除 `node_modules/dailyscreen-plugin` 并让 bundles 列表回到原样）。

2026-11-11 按此循环在本机 `0.2.2-rc.1` 上跑过：install_bundle 热启用（`application: "applied"`、无 warning）→ `F5` 后侧栏出现 `DailyScreen` → 面板显示 `Python 环境就绪` 与四项检查通过（venv 解释器 `C:\Users\user\.dsh\dailyscreen\venv\Scripts\python.exe`、可写数据目录、SQLite、随包模块入口）→ 点「执行一次测试调用」后出现 `上次调用 09:41:09 · requestId 8cebfac0-… · 回执 committed · 回显「来自工作台的一次真实调用」`；`worker.lock` 记录 `pid 19360`（worker）与 `hostPid 22736`（桌面宿主），与面板一致。截图见 `.local/desktop-installed-panel.png`（不入包）。

2026-11-12 切到 `0.2.2-rc.2` 后，Web 与官方桌面宿主均通过隔离验收，包括浏览器实际点击。日用 Electron 的插件当时仍是旧工单 02 的 `0.4.4`，数据为 schema 8；重做包的 schema 为 4（工单 02_1 起），两者表结构不同，不做就地迁移。

2026-11-16 在 `0.2.2-rc.3` 上按同一循环复核了工单 02_1：导入工作台（选择/移除/提交/历史批次/开始归类）与恢复链路见[验证覆盖边界](#验证覆盖边界)，`host:verify` 与 `desktop:verify` 均通过。

2026-11-16（用户授权）在日用 Electron 实例上做了窗口级验收，把 `desktop` Profile 的 `0.4.4` 换成了 `0.2.0`：

- 旧库（旧工单 02 的 schema 8，888 832 字节）按原字节保留在同目录的 `dailyscreen.schema8-2026-11-16.sqlite3`（sha256 与改名前一致），venv 与 `worker.guard` 原地保留，新包在标准路径重建 schema 4 库；没有删除任何业务数据。
- 本次窗口流程在日用标准路径的新库上验收。首轮规格还要求通过 `dataDir` 配置单独的测试目录，这一配置路径在窗口中仍待验证。
- 窗口内核对：侧栏条目与工作台、「运行准备就绪」与四项检查、`worker.lock` 的 `hostPid` 就是桌面宿主进程 6028、一次真实调用 committed、两份固定 CSV 的提交（UTF-8 逗号与 GBK 分号）与批次明细、候选队列 6 只；以及停用→重新启用后侧栏条目、路由（401 ↔ 404）与 worker 收尾的即时变化。
- 数据库逐条对过：`import_requests` 1、`import_sources` 2（摘要与读取方式与面板一致）、`import_batches` 2 条 published、`batch_stocks` 9 条（含未识别与批次内重复）、`daily_selections` 6 条、`selection_sources` 7 条、`imports/` 两份原件、`staging/` 已清理。证据见工单 02_1 的「窗口级验收」一节，截图在 `.local/window-acceptance/`（不入包）。
- 操作方式：侧栏/按钮用窗口消息点击（不动真实光标、不改前台）；隐藏的 `<input type=file>` 只认真实用户激活，所以选文件用了一次真实光标点击，再用 `WM_SETTEXT` 把两份引号路径填进「打开」对话框。

没有窗口级证据的两项：一是「中断后未完成的提交」（造状态必须真的中断 worker 或宿主，正式插件不提供崩溃入口，也不在日用实例上做故障注入）；二是 Electron `userData`/单实例锁隔离、干净机器安装与 Electron 主进程的更新退出（用户已豁免）。另外，面板打开时「运行与诊断」只取一次快照，业务读取已经把 worker 拉起来之后仍显示 `Worker stopped`，要按「刷新状态」才更新——已知的小问题，不阻塞。

工单 02_2 已在两端隔离环境用官方插件管理器安装并完成真实浏览器流程。Windows 下的 pnpm 12.3.4 崩溃由安装包随附的官方 CLI 路径绕开，见[测试与恢复](testing-and-recovery.md#windows-下-pnpm-1234-安装崩溃2026-11-17)。

2026-11-18 按候选包 `0.2.1`（验收安装包 SHA-256 `06a5900eea9547de63464db332858bda05ab45f261c2614ae74bc7b8becda187`、57 文件；加入两份样本后的最终工作区包 `7207a3e59fd3ded36df087813d27388b860572422f52f732ca1e460d2d3fdb85`、59 文件；DSH `0.2.2-rc.3`）做了一轮工单 02 总验收：隔离 Web 宿主 + 真实 Edge 与当前 Electron 窗口用同一份 38 行问财 XLSX（`resources/samples/xlsx/wencai-new-high-20261118.xlsx`）走通导入、从批次开始归类、处理后回看、加入观察组（默认组 + 验收组）、写笔记、顶部证券查找读回，以及刷新和 Core worker 重启后的观察组/排序/当前证券恢复。Web 记录在 `.local/acceptance/web-report.json`，窗口截图与结果在 `.local/acceptance/electron-*.png` 与工单 02 的验收记录。02_2 的真实歧义样本另用深交所官方 A 股列表（`resources/samples/xlsx/szse-a-share-list-20261118.xlsx`）在 Web 界面完成 `A股代码`/`B股代码` 二选一，发布 2894 只。当前窗口内还完成了链接批次补录（`问财链接-验收-025350`，4 行→3 只）、草稿保存/明确提交（批次 `粘贴文本`，3 行→2 只）和 800×1000 窄面板的列表/详情往返；证据为 `.local/acceptance/electron-link-published-ui.png`、`electron-draft-published.png`、`electron-narrow-list2.png`、`electron-narrow-detail6.png` 与对应 JSON 结果。完整宿主重启作为边界保留，交给 08 的最终安装包验收；日用 `dataDir` 独立测试目录配置已在同日复审的窗口回放中验证（见下）。最终回归：类型检查、44 项 Node 测试、217 项 Python 测试、59 文件打包通过；`host:verify` 1,100 项断言、`desktop:verify` 549 项断言均退出 0（日志 `.local/verify-host-02-acceptance.log`、`.local/verify-desktop-02-acceptance.log`）。

2026-11-18 复审修复（包 `0.2.2`，59 文件，SHA-256 `2d9ceee000ef0d675ebabbd3c199514736e300fa895cb08e41bcdd350b6deb4b`）：观察动作的待核对命令改由候选工作台保存，响应丢失后即使刷新按新修订重建详情，仍可按原 `requestId` 核对；窄面板从顶部查找直接打开候选/观察详情时先保存列表滚动位置，返回后核对同组、同排序、同证券和非零滚动；验收脚本按 200 个一组读完观察组，启动记录等待并复用登录 token 提取；Web 的 38 行样本导入改走真实文件控件。Electron 窗口临时在 `desktop` Profile 的 `cordis.patch.yml` 里为 `dailyscreen` 行配置 `.local/desktop-window-02/data` 与 `dev-desktop-rework` 的解释器，HMR 生效后在当前窗口用原生「打开」对话框重新走通 38 行样本，完成后已还原日用的补丁配置并切回 `C:\Users\user\.dsh\dailyscreen`。证据：`.local/acceptance/electron-r2-report.json`、`electron-r2-isolated.png`、`electron-r2-narrow-*.png`；Lite `0251153` 的同样本对照见 `.local/acceptance/lite-comparison.md`。

窗口验收范围及已豁免项目见[开发验证与宿主故障恢复](testing-and-recovery.md#与日用实例并行的规则)。

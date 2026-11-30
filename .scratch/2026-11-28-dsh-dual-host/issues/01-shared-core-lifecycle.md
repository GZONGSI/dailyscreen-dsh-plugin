# 01 — 双端共用 Core 与进程生命周期

**What to build** 同一数据目录的 Web 和 Electron 可以同时读写。任一宿主离开时另一端继续使用原实例。遇到 Core 退出、假死或启动失败时，仍打开的宿主能恢复连接或提示下一步。

**Blocked by** 无，可直接开始。

**Status:** 主要验收已通过，专项故障注入边界见[收工复验](#收工复验)。

[父规格 A 与验证决策](../spec.md)

## 先验证生产启动路径

- [x] 在锁定版 Web 和官方 Electron 应用窗口用独立测试数据贯通最小连接。两端各做一次首启动端。Electron 从应用菜单退出后 Web 继续读写，关到托盘时 Web 继续服务。Web 的停用和强制进程结束由双 Web 脚本复验。 [收工复验](#收工复验)
- [x] 记录实际启动方式与 Windows Job 归属：Core 由 `node:child_process` detached + 忽略 stdio 启动，不进入宿主 `ctx.subprocess` 的 kill-on-close Job；强杀宿主后 Core 存活并由另一端继续使用，见 `core:verify` 强制终止场景；证据每轮运行自己的时间戳子目录，例如 `.local/acceptance/01-core-lifecycle/<run>/`。

## 验收

- [x] 通过正常工作台及 Core Interface 验证并发首启只打开一次库，两端读到同一实例和同一笔写入。覆盖数据目录配置优先级、实际路径别名、不同 DSH Home 指向同一路径和两个独立目录。验证本机动态回环端口、目录与实例凭据校验，以及响应按连接返回。滚动版本的能力检查归 03。
- [x] 在进程级测试中覆盖陈旧记录、启动发布窗口、争锁退出、Core 终止和假死（假死由完成真实握手后不再回应心跳的伪 Core 端点覆盖，非冻结真实 Python 进程）。手动重试连回健康 Core。仍持锁时按进程身份诊断，始终只有一个写者。自动重试在目录和版本范围内共享上限，累计快速异常退出并排除正常争锁，另一数据目录独立。旧包占用的用户操作归 03。
- [x] 验证宿主在重连宽限内回到原实例。最后一端离开时按空闲规则停接单和调度，完成关闭后清理本实例连接记录并释放锁。最终关闭期间有端返回时等锁释放（Node 进程级测试用伪 Core 的 `core-closing` 握手与测试进程锁记录覆盖）。业务任务的收尾内容与恢复结果归 02。

## 完成记录（2026-11-28，含同日两轮复审修复）

候选包 `dailyscreen-plugin-0.9.0-core.3.tgz`，97 文件，SHA-256 `077C6CC85C7E1793C732905D5DCBA881DEEAD39F82175268E260B7B27D2465FE`。上一轮 `0.9.0-core.2`（SHA-256 `2287BB34…B33941`）保留为同日修复历史。锁定宿主 `0.2.2-rc.5`；隔离解释器 Python 3.14.6（SQLite 3.50.4），正式前置的新解释器基线未在本轮重新核对。

### 实现

- **Python Core 服务。** `endpoint.py` 负责 `core-endpoint.json` 原子发布/清理、`core-startup.json` 失败记录与有界 `core.log`；`server.py` 提供 `127.0.0.1` 动态端口多连接 JSONL（hello 校验凭据/协议/实例/实际目录、连接线程直接回应 ping、单连接 32/整体 128 的有界分发）。**空闲判定与 `RUNNING → DRAINING` 在同一临界区完成**，刚完成握手的宿主不会被同一轮空闲收尾断开；每条连接（含握手被拒/首帧畸形）关闭时都从服务记录移除，`_registered` 只在登记过的连接上归还。最终关闭顺序为停监听 → 结算 → 清理记录 → 释放锁。`dispatch.py` 让 stdio 与 TCP 共用业务分发；`__main__.py` 默认 TCP、`--stdio` 保留测试入口。
- **收尾与写入线程。** `Core.close()` 返回是否所有后台写入线程都已停止；行情调度线程、全部已启动的行情采集线程与监控线程都分别等待（join 3s）。任一未停时**不关闭 SQLite、不释放 `worker.guard`**，清连接记录后由进程退出回收，OS 随进程释放锁，继任实例不会在旧线程仍写库时取得锁。异常收尾走非零退出码；TCP 与 stdio 入口共用 `_finish_core()` 这一条锁约定。
- **协议版本 2。** `src/contracts/protocol.ts` 与 `python/.../protocol.py` 同步：`ready` 带 `instanceId`/`runVersion`/`startedAt`，新增 `hello`/`ping`/`shutdown` 与 `core-closing`、`core-draining`、`busy`、`invalid-token`、`protocol-mismatch`、`instance-mismatch`、`dir-mismatch` 等连接错误码。
- **宿主连接管理。** `core-files.ts` 只读记录并组合判断「记录是否仍属于活动锁持有者」，**宿主不再删除连接记录**（避免在锁记录与连接记录两次读取之间误删新实例刚发布的记录）；`core-failures.ts` 改为**只追加事件流**（两个宿主同时记录不丢计数；已握手但很快退出的实例也计入，按 `instanceId` 去重；正常争锁与长运行后的失败不计入）；`launcher.ts` detached 启动并优先使用 `pythonw.exe`；`core-connection.ts` 区分「TCP 连上但握手超时」与「根本没连上」；`core-client.ts` 统一发现/启动/重连/有界重启/维护终止。
- **陈旧 PID 与维护入口。** 持锁 PID 仍存活但记录连不上时，宿主启动一次候选抢锁核验：抢到说明 PID 已被复用并发布新记录，报 `data-dir-busy` 说明锁确实由另一个活动 Core 持有。维护入口在发信号前重新核对连接记录、锁记录、实例与 PID，并用 hello 探针确认「端口能连上但不回应握手」；Core 已恢复响应就接回，端口关闭/被拒/正在收尾时只报告原因，真正终止失败则保留记录并报 `terminate-failed`。见过 `core-closing` 后的连接拒绝在 45s 内继续按收尾等待处理，不引导用户终止正在结算的实例。
- **启动方式与控制台窗口。** `node:child_process` detached + `stdio:'ignore'`，cwd 为数据目录；不依赖宿主管道，也不会被宿主 `ctx.subprocess` 在 Windows 上的 kill-on-close Job 带走。Windows 上优先用同目录 `pythonw.exe`：官方 Electron 宿主本身没有控制台，detached 的 `python.exe` 子进程会新建一个可见控制台窗口，而 `windowsHide` 在这种情形下不可靠。启动器句柄不再暴露 `kill`，终止只走维护入口。

### 第三轮复审修复（0.9.0-core.3）

第三轮复审复现了「行情调度线程仍写库却报告已停止」「单条连接关闭路径卡住整个 Core」等问题；本轮逐项修复并补回归。

- **行情调度线程纳入写线程收尾。** `MarketScheduler.stop()` 返回线程是否真正退出，join 超时后保留引用；`MarketService.pause_auto()` 不再丢弃仍存活的调度器。行情采集改为跟踪全部已启动轮次（而非最后一次 `_thread`），`close()` 同时等待调度线程和每个采集线程，任一存活都返回 False。`Core.close()` 因而不会在调度线程还能登记自动轮次时释放 SQLite 与 `worker.guard`。
- **单连接忙包不再与服务锁互锁。** `CoreServer.submit()` 只在服务锁内判定收尾/繁忙并预留计数，繁忙/收尾响应在释放服务锁后发送。出站队列满只关闭该连接，另一条连接仍能拿服务锁；关闭路径的「连接锁 → 服务锁」顺序不再与繁忙回包形成反向等待。
- **结算只用一个总期限。** 进入 DRAINING 时记录绝对截止时刻；`_await_settle` 与最终清理复用同一期限，第一轮到期后不会再追加一个完整结算期，避免默认 30s 结算拖成约 60s、超过冷启动 20s 等待。
- **第二次终止信号重新核验。** `SIGTERM` 后先等进程退出；仍在时重新读取连接记录/锁记录并核对实例与 PID，重新做 hello 探针。只有仍「TCP 可连但不回应握手」才补发 `SIGKILL`；发现 Core 已开始收尾（端口关闭/被拒）只等它在同一宽限内退出，不中断结算；身份变化或 PID 可能被复用时不发强制信号。`terminateGraceMs` 可注入以便测试。
- **候选结果不再被跳过。** 无响应分支在等待候选时也读取 `core-startup.json`；`data-dir-busy` 立即记为「锁被活动进程持有」，超时后按 `core-locked` 解释，不提供维护入口必然拒绝的终止动作。维护提示（启动超时与重连上限两处）都先做活体探针，端口已关/被拒时不再显示 `core-unresponsive`。
- **陈旧锁记录也交给 OS 锁确认。** 连接记录缺失但 `worker.lock` 指向存活 PID 时同样启动候选抢锁：抢到就发布新记录并接回，`data-dir-busy` 才说明锁仍被持有，不再只凭陈旧文件返回 `core-locked`。
- **共享预算归属与误计。** 失败事件带上 Core 实际回报的 `runVersion`，接另一版本的 Core 时不再写进本端目标版本预算；成功事件也只清对应版本。单条 TCP 连接断开时先核对原实例是否仍持有锁并存活，仍存活就不写 `core-exited`；确认退出的实例仍按 `instanceId` 去重。
- **TCP/stdio 共用收尾。** `__main__.py` 提取 `_finish_core()`：异常按未停处理、线程全停才 `lock.close()`、未停则保留锁并 `os._exit(1)`。两个入口不再各自维护一套判断。
- **回归用例。** Python 新增调度线程/全部采集线程收尾、繁忙回包与连接关闭锁序、结算总期限；Node 新增端点记录缺失的候选探针、候选 busy 诊断、单连接断开不写预算、跨版本预算归属、`SIGTERM` 后收尾不补发 `SIGKILL` 等用例。

### 验证

- **静态与单元：** `pnpm run typecheck` 通过；`pnpm test` **318 项通过**（新增端点记录缺失候选探针、候选 busy 诊断、单连接断开预算、跨版本预算、`SIGTERM` 后已收尾不补发 `SIGKILL` 等）；Python `unittest` **510 项通过**（新增行情调度线程与全部采集线程收尾、繁忙回包/关闭锁序、结算总期限用例）。
- **真实双宿主 `core:verify`（80 项断言通过，0.9.0-core.3）：** 两个隔离 Web 宿主（不同 DSH Home/Profile）指向同一个数据目录。并发首启只有一个 Core（instanceId `core-fc48851302f12019`、pid `35400`），两端同一实例同一 PID；A 写入、B 按原 `requestId` 读回，反向同样；A 宿主进程结束（SIGTERM；Windows 上等价 TerminateProcess）后 B 原实例继续写入；A 在空闲窗口内重启、停用插件后重装均接回同一实例；`taskkill /F` 终止 B 宿主后 Core 与 A 不受影响，B 重启接回；最后一端离开后约 2s 空闲，Core 自行退出并清理连接记录与 `worker.lock`；写入陈旧记录后新宿主启动新实例并替换；双端在线时强杀 Core，两端约 **441ms** 内连到同一继任实例（restartCount 1），崩溃前回执仍可从两端读回；独立数据目录的 Core 与主目录互不影响。证据在 `.local/acceptance/01-core-lifecycle/2026-11-28T14-13-17-771Z/`（`evidence.json` 记录宿主与 Core PID、实例 ID、请求与回执、恢复耗时、包 SHA-256；`summary.md` 汇总场景）。
- **官方 Electron 内置宿主进程 `desktop:verify`（干净数据目录）：** 通过（**636 项检查、0 失败**，数据目录 `data-core03-desktop-final-20261128-142257`，日志 `.local/verify-core03-desktop-final.log`），覆盖插件加载、真实调用、停用/启用与 Core 随最后连接收尾（隔离环境 idle=3s），并直接核对 worker 进程映像是 `pythonw.exe`（`C:\Python314\pythonw.exe`），确认官方桌面宿主不会弹出 Core 控制台窗口。这是官方安装包内的桌面宿主入口，不是 Electron 浏览器窗口。
- **单 Web 宿主回归 `host:verify`（清理隔离验收数据后）：** **1544 项检查通过、0 失败**（数据目录 `.local/dev-rework/data`，日志 `.local/verify-core03-host-final.log`）。宿主退出后 Core 按空闲规则收尾、锁清理；`/retry` 仍按共享 Core 的语义让健康实例继续服务。首次重跑时该隔离目录残留上一轮候选状态，导致 27 项 UI/候选断言失败；另有一次原生引用 turn 断言因宿主时序未观察到模型请求而失败，均与插件代码无关，清理隔离数据后重跑通过。
- **控制台隐藏：** 官方桌面宿主 `desktop:verify` 的 worker 断言直接读取真实进程映像，本轮通过，确认官方 Electron 宿主入口不会弹出 Core 控制台窗口。另有 GUI 父进程（`pythonw.exe` 启动 node）下的启动器探针：argv0 为同目录 `pythonw.exe`、Core 进程名为 `pythonw`、`MainWindowHandle=0`；同一探针用 `python.exe` + detached + `windowsHide` 时窗口仍可见。探针记录在 `.local/acceptance/01-core-lifecycle/2026-11-28T11-57-41-256Z/console-hiding.json`（上一轮证据，代码路径未变）。
- **未覆盖 / 仍待：**
  - **官方 Electron 应用窗口内的双端首启。** 本轮未在日用桌面窗口安装新包并与 Web 宿主共享同一数据目录，以避免重启日用实例；`desktop` 侧证据是官方安装包内的宿主进程。工单首个验收项要求的窗口内「两端各做一次首启动端、应用内正常退出/停用/强制终止+托盘核对」仍需人工补验。
  - **「正常完全退出」的平台含义。** Web 测试宿主通过 SIGTERM 结束；Windows 上对子进程的 SIGTERM 由 Node 映射为 TerminateProcess，因此这一项验证的是「宿主进程结束不带走共享 Core」，不是应用内优雅退出的完整路径；后者需在 Electron 窗口或应用入口补验。
  - **假死、并发发布与收尾窗口的测试边界。** 连续心跳超时、维护探针恢复/拒绝、终止失败、空闲登记竞态、握手拒绝连接清理、最终关闭拒绝与「`SIGTERM` 后已开始收尾不补发 `SIGKILL`」均由 Node/Python 进程级测试和伪 Core 端点覆盖；没有冻结真实 Python 进程，也没有在真实宿主上稳定制造「锁记录与连接记录两次读取之间正好发布新记录」的窄窗口。真实 junction/符号链接目录的双端首启也未跑。
  - **后台写入线程、单连接阻塞与结算期限的测试边界。** 行情调度线程/采集线程收尾用阻塞替身线程复现（`join_timeout=0.1`），单连接繁忙回包用 socketpair + 拒绝入队的 writer 复现，结算总期限用进程内 `CoreServer` 复现；没有用真实慢速 TCP 客户端或真实网络行情/监控线程端到端触发。
  - **后台写入线程超时的进程级分支。** `Core.close()` 返回 False 时的「保留锁 + `os._exit`」由单元测试与代码构造覆盖，未用真实不可中断的行情/监控线程端到端触发。
  - **跨版本预算与陈旧锁探针的测试边界。** 跨版本归属用伪 Core 的 `runVersion` 验证，陈旧锁无连接记录用伪候选发布记录验证；未在真实 Node 宿主上连接另一个真实运行版本的 Python Core，也未跑真实 junction。
  - **旧版受管 stdio worker 迁移与旧包占用。** 本轮只验证长期持锁未发布连接的 `core-locked` 诊断与「先停用旧插件」提示；实际迁移操作归工单 03。
  - **真实宿主共享失败预算注入。** 预算由真实 Python 进程的 CoreClient 测试与失败记录单测覆盖（含不同解释器共享同一预算、同一实例被两端同时观察去重）；未在真实宿主上制造损坏解释器版本。
  - **活体探针的身份边界。** 维护终止以「连接记录 + 锁记录 + 实例/PID + 端口能连上但不回应 hello」为身份证据；如果系统同时把 PID 和该回环端口复用给一个同样不回应 hello 的无关进程，理论上仍可能误判。没有引入进程创建时间或数字签名等更强的 OS 身份查询。
  - **连接凭据位置与目标架构的偏差。** 目标架构写的是「凭据保存在当前用户运行目录」；本轮把一次性凭据与实例信息一起放在数据目录的 `core-endpoint.json` 中原子发布，未另设运行目录。代价是本机同一用户可读，与 loopback 服务的权限模型一致；如需更严格隔离，留给后续维护阶段评估。
- **清理边界：** 本轮复审修复只写 `.local/dev-rework` 与 `.local/dev-desktop-rework` 下的隔离 Home/Profile/数据目录；为排除上一轮残留候选状态，清理了 `.local/dev-rework/data` 后重跑；强杀只按 `core:verify` 记录的宿主 PID 执行，未操作日用 Web/Desktop 实例。验收结束后按用户要求把 `dailyscreen-plugin@0.9.0-core.3` 安装到日用 `desktop` profile（`C:\Users\user\.dsh\profiles\desktop`），并通过协议 `shutdown` 让旧 Core 正常收尾，继任 Core 已运行 0.9.0-core.3（pid 17256，`pythonw.exe`）；未强杀日用桌面端。另一个日用 `web` profile 仍是 `0.8.0-native.28`，本轮未动。

## 收工复验

2026-11-30 用官方 Electron 应用窗口和隔离 Web 验证两种首启顺序、窗口隐藏到托盘及重新打开、应用菜单退出和最后一个宿主离开后的收尾。日志中的 Web 连接与官方桌面 Profile 连接共享同一实例和 PID。正式窗口已补足历史记录中的窗口验收空缺。 [正式窗口证据](../../../.local/acceptance/dual-host-closeout/window-2026-11-30/summary.md)

最终包 `core.14` 将握手凭据移到用户运行目录。支持分离凭据的 Adapter 可连旧端点。宿主启动次数达到上限时，在剩余重连宽限内仍尝试接入另一端发布的继任实例。移除可选心跳的 Core 保留空闲连接。Windows 上有进程短暂读取旧锁记录时，候选持有 guard 并重试发布。最终包的双 Web 实测通过 137 项断言。 [双 Web 证据](../../../.local/acceptance/01-core-lifecycle/2026-11-29T17-22-56-718Z/summary.md)

真实 Python 挂起、极短的记录发布竞态和长时间慢速连接在现有协议/进程夹具覆盖范围内。官方窗口的 Web 进程停止走 Windows SIGTERM，实际应用正常退出的证据来自 Electron 菜单。

## 最终复审（2026-11-28）

候选 `0.9.0-core.4` 包含 97 个文件，SHA-256 为 `0D800466062EA8D65B8A75C5E1E899DF8675BE993598A107403BD3F97299B2EF`。本轮使用隔离数据和 Profile。

- Core 完成启动核对后再启动写入线程，入口保留 Core 以处理部分启动失败。行情收尾用独立的线程锁和同一个轮次等待期限，暂停调度只发停止通知。监控保留未退出的线程。请求分发超期后保留 OS 锁直至进程退出，支持没有 stderr 的 `pythonw.exe`。
- 启动发现和重试遵循本轮期限。维护取消后不接管连接或发后续信号。只有重新核验同一实例且完整探测仍无 hello 应答时才显示终止入口。争锁失败和能接回同一实例的单条断线不消耗预算，断线后确认的短命退出按原实例与运行版本记录。
- 类型检查、320 项 Node 测试和 511 项 Python 测试通过，Python 全量复验采用 CPython 3.15.2 与 SQLite 3.53.4。用同一解释器和真实 Windows junction 验证两个 Core 客户端连到同一实例，并跨连接读回已提交回执。[测试日志](../../../.local/acceptance/01-core-lifecycle/2026-11-28-final-review/)
- 最终包的隔离双 Web 宿主验收 80 项通过。Core 崩溃后两端约 438ms 连到同一继任实例，原回执可读。官方 Electron 内置宿主定向核对 207 项通过，覆盖 `pythonw.exe` 启动、认证、业务 HTTP 调用和真实 CSV、原回执及进程收尾。[双宿主证据](../../../.local/acceptance/01-core-lifecycle/2026-11-28T15-22-49-256Z/summary.md) · [桌面定向日志](../../../.local/acceptance/01-core-lifecycle/2026-11-28-final-review/desktop-host-lifecycle.log)
- 初版 `core.4` 的广泛桌面浏览器验收出现「再次点同一行按原身份核对」和后续归类操作断言失败。停止了该轮隔离浏览器和测试进程，最终包的桌面定向核对未执行这些 UI 用例。官方 Electron 应用窗口仍有活动会话，本轮未退出或升级日用应用，窗口内双端首启、正常退出与托盘行为尚未验收。


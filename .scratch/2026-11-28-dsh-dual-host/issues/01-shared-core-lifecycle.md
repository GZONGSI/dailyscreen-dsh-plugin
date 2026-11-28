# 01 — 双端共用 Core 与进程生命周期

**What to build** 同一数据目录的 Web 和 Electron 可以同时读写。任一宿主离开时另一端继续使用原实例。遇到 Core 退出、假死或启动失败时，仍打开的宿主能恢复连接或提示下一步。

**Blocked by** 无，可直接开始。

**Status:** ready-for-human（第二轮复审修复已实测；Web 与官方 Electron 内置宿主进程已验收，官方 Electron 应用窗口内的双端首启仍待人工补验）

[父规格 A 与验证决策](../spec.md)

## 先验证生产启动路径

- [ ] 在锁定版 Web 和官方 Electron 应用窗口用独立测试数据贯通最小连接。**已完成：** Web 两个独立 DSH Home/Profile 各做一次首启动端；进程结束（SIGTERM）、停用插件与强制终止宿主后，另一端继续使用相同 Core PID 与实例 ID，能写入、查回执。**待人工补验：** 官方 Electron 应用窗口内的双端首启、应用内正常退出与托盘核对（见完成记录「未覆盖」）。
- [x] 记录实际启动方式与 Windows Job 归属：Core 由 `node:child_process` detached + 忽略 stdio 启动，不进入宿主 `ctx.subprocess` 的 kill-on-close Job；强杀宿主后 Core 存活并由另一端继续使用，见 `core:verify` 强制终止场景；证据每轮运行自己的时间戳子目录，例如 `.local/acceptance/01-core-lifecycle/<run>/`。

## 验收

- [x] 通过正常工作台及 Core Interface 验证并发首启只打开一次库，两端读到同一实例和同一笔写入。覆盖数据目录配置优先级、实际路径别名、不同 DSH Home 指向同一路径和两个独立目录。验证本机动态回环端口、目录与实例凭据校验，以及响应按连接返回。滚动版本的能力检查归 03。
- [x] 在进程级测试中覆盖陈旧记录、启动发布窗口、争锁退出、Core 终止和假死（假死由完成真实握手后不再回应心跳的伪 Core 端点覆盖，非冻结真实 Python 进程）。手动重试连回健康 Core。仍持锁时按进程身份诊断，始终只有一个写者。自动重试在目录和版本范围内共享上限，累计快速异常退出并排除正常争锁，另一数据目录独立。旧包占用的用户操作归 03。
- [x] 验证宿主在重连宽限内回到原实例。最后一端离开时按空闲规则停接单和调度，完成关闭后清理本实例连接记录并释放锁。最终关闭期间有端返回时等锁释放（Node 进程级测试用伪 Core 的 `core-closing` 握手与测试进程锁记录覆盖）。业务任务的收尾内容与恢复结果归 02。

## 完成记录（2026-11-28，含同日复审修复）

候选包 `dailyscreen-plugin-0.9.0-core.2.tgz`，97 文件，SHA-256 `2287BB34C183D652821883A4F6D03C13942F078EC8BB3D086E70BF4040B33941`。锁定宿主 `0.2.2-rc.5`；隔离解释器 Python 3.14.6（SQLite 3.50.4），正式前置的新解释器基线未在本轮重新核对。

### 实现

- **Python Core 服务。** `endpoint.py` 负责 `core-endpoint.json` 原子发布/清理、`core-startup.json` 失败记录与有界 `core.log`；`server.py` 提供 `127.0.0.1` 动态端口多连接 JSONL（hello 校验凭据/协议/实例/实际目录、连接线程直接回应 ping、单连接 32/整体 128 的有界分发）。**空闲判定与 `RUNNING → DRAINING` 在同一临界区完成**，刚完成握手的宿主不会被同一轮空闲收尾断开；每条连接（含握手被拒/首帧畸形）关闭时都从服务记录移除，`_registered` 只在登记过的连接上归还。最终关闭顺序为停监听 → 结算 → 清理记录 → 释放锁。`dispatch.py` 让 stdio 与 TCP 共用业务分发；`__main__.py` 默认 TCP、`--stdio` 保留测试入口。
- **收尾与写入线程。** `Core.close()` 返回是否所有后台写入线程都已停止；行情与监控各自 join 3s。任一未停时**不关闭 SQLite、不释放 `worker.guard`**，清连接记录后由进程退出回收，OS 随进程释放锁，继任实例不会在旧线程仍写库时取得锁。异常收尾走非零退出码；TCP 与 stdio 入口共用这一锁约定。
- **协议版本 2。** `src/contracts/protocol.ts` 与 `python/.../protocol.py` 同步：`ready` 带 `instanceId`/`runVersion`/`startedAt`，新增 `hello`/`ping`/`shutdown` 与 `core-closing`、`core-draining`、`busy`、`invalid-token`、`protocol-mismatch`、`instance-mismatch`、`dir-mismatch` 等连接错误码。
- **宿主连接管理。** `core-files.ts` 只读记录并组合判断「记录是否仍属于活动锁持有者」，**宿主不再删除连接记录**（避免在锁记录与连接记录两次读取之间误删新实例刚发布的记录）；`core-failures.ts` 改为**只追加事件流**（两个宿主同时记录不丢计数；已握手但很快退出的实例也计入，按 `instanceId` 去重；正常争锁与长运行后的失败不计入）；`launcher.ts` detached 启动并优先使用 `pythonw.exe`；`core-connection.ts` 区分「TCP 连上但握手超时」与「根本没连上」；`core-client.ts` 统一发现/启动/重连/有界重启/维护终止。
- **陈旧 PID 与维护入口。** 持锁 PID 仍存活但记录连不上时，宿主启动一次候选抢锁核验：抢到说明 PID 已被复用并发布新记录，报 `data-dir-busy` 说明锁确实由另一个活动 Core 持有。维护入口在发信号前重新核对连接记录、锁记录、实例与 PID，并用 hello 探针确认「端口能连上但不回应握手」；Core 已恢复响应就接回，端口关闭/被拒/正在收尾时只报告原因，真正终止失败则保留记录并报 `terminate-failed`。见过 `core-closing` 后的连接拒绝在 45s 内继续按收尾等待处理，不引导用户终止正在结算的实例。
- **启动方式与控制台窗口。** `node:child_process` detached + `stdio:'ignore'`，cwd 为数据目录；不依赖宿主管道，也不会被宿主 `ctx.subprocess` 在 Windows 上的 kill-on-close Job 带走。Windows 上优先用同目录 `pythonw.exe`：官方 Electron 宿主本身没有控制台，detached 的 `python.exe` 子进程会新建一个可见控制台窗口，而 `windowsHide` 在这种情形下不可靠。启动器句柄不再暴露 `kill`，终止只走维护入口。

### 验证

- **静态与单元：** `pnpm run typecheck` 通过；`pnpm test` **313 项通过**（含空闲/注册线性化、维护探针与恢复、终止失败、陈旧 PID 候选探针、重连候选接管、短命实例预算、事件流去重与跨版本隔离、停用期间握手、陈旧记录不删除、收尾拒绝和 UI 提示等用例）；Python `unittest` **506 项通过**（含空闲原子收尾、握手拒绝连接清理、后台线程超时保留锁的 `Core.close` 用例）。
- **真实双宿主 `core:verify`（80 项断言通过）：** 两个隔离 Web 宿主（不同 DSH Home/Profile）指向同一个数据目录。并发首启只有一个 Core（instanceId `core-0dfd884165ab5501`、pid `30256`），两端同一实例同一 PID；A 写入、B 按原 `requestId` 读回，反向同样；A 宿主进程结束（SIGTERM；Windows 上等价 TerminateProcess）后 B 原实例继续写入；A 在空闲窗口内重启、停用插件后重装均接回同一实例；`taskkill /F` 终止 B 宿主后 Core 与 A 不受影响，B 重启接回；最后一端离开后约 2s 空闲，Core 自行退出并清理连接记录与 `worker.lock`；写入陈旧记录后新宿主启动新实例并替换；双端在线时强杀 Core，两端约 **456ms** 内连到同一继任实例（restartCount 1），崩溃前回执仍可从两端读回；独立数据目录的 Core 与主目录互不影响。证据在 `.local/acceptance/01-core-lifecycle/2026-11-28T11-57-41-256Z/`（`evidence.json` 记录宿主与 Core PID、实例 ID、请求与回执、恢复耗时、包 SHA-256；`summary.md` 汇总场景）。
- **官方 Electron 内置宿主进程 `desktop:verify`（干净数据目录）：** 通过（**636 项检查、0 失败**，数据目录 `data-core02-desktop-final-20261128-200332`，日志 `.local/verify-core02-desktop-final.log`），覆盖插件加载、真实调用、停用/启用与 Core 随最后连接收尾（隔离环境 idle=3s），并直接核对 worker 进程映像是 `pythonw.exe`（本例 `C:\Python314\pythonw.exe`），确认官方桌面宿主不会弹出 Core 控制台窗口。这是官方安装包内的桌面宿主入口，不是 Electron 浏览器窗口。
- **单 Web 宿主回归 `host:verify`（干净数据目录）：** **1544 项检查通过、0 失败**（数据目录 `data-core02-host-final-20261128-195928`）。宿主退出后 Core 按空闲规则收尾、锁清理；`/retry` 仍按共享 Core 的语义让健康实例继续服务。
- **控制台隐藏：** 官方桌面宿主 `desktop:verify` 的 worker 断言直接读取真实进程映像，本轮为 `C:\Python314\pythonw.exe`（`636 项检查、0 失败`，日志 `.local/verify-core02-desktop-final.log`），确认官方 Electron 宿主入口不会弹出 Core 控制台窗口。另有 GUI 父进程（`pythonw.exe` 启动 node）下的启动器探针：argv0 为同目录 `pythonw.exe`、Core 进程名为 `pythonw`、`MainWindowHandle=0`；同一探针用 `python.exe` + detached + `windowsHide` 时窗口仍可见。探针记录在 `.../2026-11-28T11-57-41-256Z/console-hiding.json`；该次探针脚本是临时脚本，可复现的回归断言是 `desktop:verify` 中的进程映像检查。
- **未覆盖 / 仍待：**
  - **官方 Electron 应用窗口内的双端首启。** 本轮未在日用桌面窗口安装新包并与 Web 宿主共享同一数据目录，以避免重启日用实例；`desktop` 侧证据是官方安装包内的宿主进程。工单首个验收项要求的窗口内「两端各做一次首启动端、应用内正常退出/停用/强制终止+托盘核对」仍需人工补验。
  - **「正常完全退出」的平台含义。** Web 测试宿主通过 SIGTERM 结束；Windows 上对子进程的 SIGTERM 由 Node 映射为 TerminateProcess，因此这一项验证的是「宿主进程结束不带走共享 Core」，不是应用内优雅退出的完整路径；后者需在 Electron 窗口或应用入口补验。
  - **假死、并发发布与收尾窗口的测试边界。** 连续心跳超时、维护探针恢复/拒绝、终止失败、空闲登记竞态、握手拒绝连接清理与最终关闭拒绝，均由 Node/Python 进程级测试和伪 Core 端点覆盖；没有冻结真实 Python 进程，也没有在真实宿主上稳定制造「锁记录与连接记录两次读取之间正好发布新记录」的窄窗口。真实 junction/符号链接目录的双端首启也未跑。
  - **后台写入线程超时的进程级分支。** `Core.close()` 返回 False 时的「保留锁 + `os._exit`」由单元测试与代码构造覆盖，未用真实不可中断的行情/监控线程端到端触发。
  - **旧版受管 stdio worker 迁移与旧包占用。** 本轮只验证长期持锁未发布连接的 `core-locked` 诊断与「先停用旧插件」提示；实际迁移操作归工单 03。
  - **真实宿主共享失败预算注入。** 预算由真实 Python 进程的 CoreClient 测试与失败记录单测覆盖（含不同解释器共享同一预算、同一实例被两端同时观察去重）；未在真实宿主上制造损坏解释器版本。
  - **活体探针的身份边界。** 维护终止以「连接记录 + 锁记录 + 实例/PID + 端口能连上但不回应 hello」为身份证据；如果系统同时把 PID 和该回环端口复用给一个同样不回应 hello 的无关进程，理论上仍可能误判。没有引入进程创建时间或数字签名等更强的 OS 身份查询。
  - **连接凭据位置与目标架构的偏差。** 目标架构写的是「凭据保存在当前用户运行目录」；本轮把一次性凭据与实例信息一起放在数据目录的 `core-endpoint.json` 中原子发布，未另设运行目录。代价是本机同一用户可读，与 loopback 服务的权限模型一致；如需更严格隔离，留给后续维护阶段评估。
- **清理边界：** 本轮复审修复只写 `.local/dev-rework` 与 `.local/dev-desktop-rework` 下的隔离 Home/Profile/数据目录；强杀只按 `core:verify` 记录的宿主 PID 执行，未操作日用 Web/Desktop 实例。日用 `~/.dsh` 的 daily profile 仍是用户此前安装的 `0.9.0-core.1`（本轮未写入或升级它）；因此工单里的「不在日用窗口安装新包」只描述本轮，不代表日用实例已升级到 core.2。


# 01 — 双端共用 Core 与进程生命周期

**What to build** 同一数据目录的 Web 和 Electron 可以同时读写。任一宿主离开时另一端继续使用原实例。遇到 Core 退出、假死或启动失败时，仍打开的宿主能恢复连接或提示下一步。

**Blocked by** 无，可直接开始。

**Status:** ready-for-human（Web 与官方 Electron 内置宿主进程已验收；官方 Electron 应用窗口内的双端首启仍待人工补验）

[父规格 A 与验证决策](../spec.md)

## 先验证生产启动路径

- [ ] 在锁定版 Web 和官方 Electron 应用窗口用独立测试数据贯通最小连接。**已完成：** Web 两个独立 DSH Home/Profile 各做一次首启动端；进程结束（SIGTERM）、停用插件与强制终止宿主后，另一端继续使用相同 Core PID 与实例 ID，能写入、查回执。**待人工补验：** 官方 Electron 应用窗口内的双端首启、应用内正常退出与托盘核对（见完成记录「未覆盖」）。
- [x] 记录实际启动方式与 Windows Job 归属：Core 由 `node:child_process` detached + 忽略 stdio 启动，不进入宿主 `ctx.subprocess` 的 kill-on-close Job；强杀宿主后 Core 存活并由另一端继续使用，见 `core:verify` 强制终止场景与 `.local/acceptance/01-core-lifecycle/`。

## 验收

- [x] 通过正常工作台及 Core Interface 验证并发首启只打开一次库，两端读到同一实例和同一笔写入。覆盖数据目录配置优先级、实际路径别名、不同 DSH Home 指向同一路径和两个独立目录。验证本机动态回环端口、目录与实例凭据校验，以及响应按连接返回。滚动版本的能力检查归 03。
- [x] 在进程级测试中覆盖陈旧记录、启动发布窗口、争锁退出、Core 终止和假死（假死由完成真实握手后不再回应心跳的伪 Core 端点覆盖，非冻结真实 Python 进程）。手动重试连回健康 Core。仍持锁时按进程身份诊断，始终只有一个写者。自动重试在目录和版本范围内共享上限，累计快速异常退出并排除正常争锁，另一数据目录独立。旧包占用的用户操作归 03。
- [x] 验证宿主在重连宽限内回到原实例。最后一端离开时按空闲规则停接单和调度，完成关闭后清理本实例连接记录并释放锁。最终关闭期间有端返回时等锁释放（Node 进程级测试用伪 Core 的 `core-closing` 握手与测试进程锁记录覆盖）。业务任务的收尾内容与恢复结果归 02。

## 完成记录（2026-11-28）

候选包 `dailyscreen-plugin-0.9.0-core.1.tgz`，97 文件，SHA-256 `F9E7EA4A4535AC0AEC52E2CF9F647AE6BFAC271A872D3D14A66BEB075DCD00E5`。锁定宿主 `0.2.2-rc.5`；隔离解释器 Python 3.14.6（SQLite 3.50.4），正式前置的新解释器基线未在本轮重新核对。

### 实现

- **Python Core 服务。** 新增 `endpoint.py`（`core-endpoint.json` 原子发布/清理、`core-startup.json` 失败记录、`core.log` 有界日志）、`server.py`（`127.0.0.1` 动态端口多连接 JSONL：hello 校验凭据/协议/实例/实际目录、连接线程直接回应 ping、单连接 32/整体 128 的有界分发、空闲等待与结算后停止监听并退出）、`dispatch.py`（stdio 与 TCP 共用业务分发）。`__main__.py` 默认 TCP，`--stdio` 保留测试入口；顺序为锁 → 打开/迁移/恢复数据库 → 监听 → 发布记录。`Core.begin_drain()` 在收尾前暂停行情与监控的定时检查。
- **协议版本 2。** `src/contracts/protocol.ts` 与 `python/.../protocol.py` 同步：`ready` 带 `instanceId`/`runVersion`/`startedAt`，新增 `hello`/`ping`/`shutdown` 与 `core-closing`、`core-draining`、`busy`、`invalid-token`、`protocol-mismatch`、`instance-mismatch`、`dir-mismatch` 等连接错误码；stdio 入口复用同一帧定义与分发。
- **宿主连接管理。** 新增 `core-files.ts`（记录读取与安全清理）、`core-failures.ts`（按数据目录 + 运行版本的共享启动失败预算，连续 3 次快速失败冷却 60s；解释器只作诊断记录，`data-dir-busy` 与长运行后的失败不计入）、`launcher.ts`（detached 启动）、`core-connection.ts`（握手、请求关联、5s 心跳与 15s 无回应判定、断开通知）；`core-client.ts` 统一发现/启动/重连/有界重启/维护终止，`runtime.ts`、`routes.ts` 暴露实例、端口、重连、原因与 `/core/recover`，诊断面板显示状态并按实例 ID+PID 提供维护入口。心跳超时两次后进入可区分的 `core-unresponsive`，维护入口只在此时允许终止。
- **启动方式。** `node:child_process` detached + `stdio:'ignore'` + 隐藏窗口，cwd 为数据目录；不依赖宿主管道，也不会被宿主 `ctx.subprocess` 在 Windows 上的 kill-on-close Job 带走。诊断由 Core 写数据目录，宿主只读尾部。

### 验证

- **静态与单元：** `pnpm run typecheck` 通过；`pnpm test` 295 项通过（含新增 server 生命周期、协议 v2、共享失败预算、陈旧记录、双端并发、心跳假死、协议不兼容与最终关闭期间等宽限的用例）；Python `unittest` 498 项通过（含新增 server 生命周期、握手校验、有界队列、心跳独立、空闲/关闭阶段与锁竞争）。
- **真实双宿主 `core:verify`（80 项断言通过）：** 两个隔离 Web 宿主（不同 DSH Home/Profile）指向同一个数据目录。并发首启只有一个 Core（instanceId `core-a5eb855b083acadd`、pid `43300`），两端同一实例同一 PID；A 写入、B 按原 `requestId` 读回，反向同样；A 宿主进程结束（SIGTERM；Windows 上等价 TerminateProcess）后 B 原实例继续写入；A 在空闲窗口内重启、停用插件后重装均接回同一实例；`taskkill /F` 终止 B 宿主后 Core 与 A 不受影响，B 重启接回；最后一端离开后约 2s 空闲，Core 自行退出并清理连接记录与 `worker.lock`；写入陈旧记录后新宿主启动新实例并替换；双端在线时强杀 Core，两端约 **1096ms** 内连到同一继任实例（restartCount 1），崩溃前回执仍可从两端读回；独立数据目录的 Core 与主目录互不影响。证据 `.local/acceptance/01-core-lifecycle/`（`evidence.json` 记录宿主与 Core PID、实例 ID、请求与回执、恢复耗时、包 SHA-256；另有 `summary.md`）。
- **官方 Electron 内置宿主进程 `desktop:verify`（干净数据目录）：** 通过（635 项检查、0 失败），覆盖插件加载、真实调用、停用/启用与 Core 随最后连接收尾（隔离环境 idle=3s）。这是官方安装包内的桌面宿主入口，不是 Electron 浏览器窗口。复用累计数据目录时同一「真实浏览器点观察饼图扇区」固定坐标断言也会失败（数据比例变化），干净数据稳定通过。
- **单 Web 宿主回归 `host:verify`（干净数据目录）：** 1544 项检查通过、0 失败。宿主退出后 Core 按空闲规则收尾、锁清理；`/retry` 已按共享 Core 更新为「健康实例继续服务、PID/实例不变」。复用累计数据目录时唯一失败项是「真实浏览器点观察饼图扇区」，该固定坐标断言对数据比例敏感；同一检查在干净数据目录与官方桌面宿主均通过，与本票生命周期改动无关。
- **未覆盖 / 仍待：**
  - **官方 Electron 应用窗口内的双端首启。** 本轮未在日用桌面窗口安装新包并与 Web 宿主共享同一数据目录，以避免重启日用实例；`desktop` 侧证据是官方安装包内的宿主进程。工单首个验收项要求的窗口内「两端各做一次首启动端、应用内正常退出/停用/强制终止+托盘核对」仍需人工补验。
  - **「正常完全退出」的平台含义。** Web 测试宿主通过 SIGTERM 结束；Windows 上对子进程的 SIGTERM 由 Node 映射为 TerminateProcess，因此这一项验证的是「宿主进程结束不带走共享 Core」，不是应用内优雅退出的完整路径；后者需在 Electron 窗口或应用入口补验。
  - **假死与最终关闭窗口的测试边界。** 连续心跳超时进入 `core-unresponsive`、以及最终关闭期间返回的宿主等锁释放后启动继任实例，均由 Node 进程级测试用本地伪 Core 端点覆盖：心跳测试完成了真实握手但不再回应 ping；最终关闭测试使用伪 Core 的 `core-closing` 握手与测试进程持有的锁记录。未冻结真实 Python 进程，也未在真实宿主上制造该窄窗口。
  - **旧版受管 stdio worker 迁移与旧包占用。** 本轮只验证长期持锁未发布连接的 `core-locked` 诊断与「先停用旧插件」提示；实际迁移操作归工单 03。
  - **真实宿主共享失败预算注入。** 预算由真实 Python 进程的 CoreClient 测试与失败记录单测覆盖（含不同解释器共享同一预算）；未在真实宿主上制造损坏解释器版本。
  - **实际路径别名。** `canonicalDir`/`sameDir`（TS）与 `same_data_dir`（Python）在单元层处理结尾分隔符、相对写法、Windows 大小写与符号链接解析；未用真实 junction/符号链接目录跑一遍双端首启。数据目录配置优先级沿用既有准备测试，未在本轮重测。
  - **连接凭据位置与目标架构的偏差。** 目标架构写的是「凭据保存在当前用户运行目录」；本轮把一次性凭据与实例信息一起放在数据目录的 `core-endpoint.json` 中原子发布，未另设运行目录。代价是本机同一用户可读，与 loopback 服务的权限模型一致；如需更严格隔离，留给后续维护阶段评估。
- **清理边界：** 所有验证只写 `.local/dev-rework` 下的隔离 Home/Profile/数据目录；强杀只按 `core:verify` 记录的宿主 PID 执行，未操作日用 Web/Desktop 实例，未改日用 `~/.dsh`。


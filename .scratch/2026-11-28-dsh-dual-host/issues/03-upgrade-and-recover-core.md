# 03 — 旧包迁移、版本切换与发布

**What to build** 用户从现行受管 stdio 包迁移后继续使用原业务目录。两端可独立更新插件包，Core 按目录选择运行版本。维护中断时可继续或恢复，同时保留恢复接单后已提交的业务。

**Blocked by** [02 跨端业务、任务恢复和原生协作](02-cross-host-business-and-collaboration.md)。

**Status:** 发布候选验收见[收工复验](#收工复验)。日用部署按发布记录执行。

[父规格 D 与验证决策](../spec.md)

## 收工复验

- 官方 Electron 应用窗口从旧库副本迁移至 schema 28，在 Web 已连接时点击「运行与诊断」切换候选。诊断显示目标运行版本、`resumed` 和一致备份的位置。 [正式窗口证据](../../../.local/acceptance/dual-host-closeout/window-2026-11-30/summary.md)
- Web 和官方 Electron 内置宿主进程的迁移脚本复用同一组场景。滚动候选真实移除一项可选心跳能力，核对另一端可用、要求该能力的客户端被拒绝，以及协议无交集的连接返回明确信息。
- 接单后的笔记由真实宿主按正常入口提交。仅中断本轮隔离 Core，两端接入继任实例后按原请求 ID 读回笔记及回执。账本接单边界保持 `resumed`，导入原件摘要匹配。迁移前、迁移期间与自检失败的路径继续由真实进程故障夹具核对。
- 原件清单校验覆盖遗失、内容变化和 SQLite 已有引用缺失。新版未接单时才允许按原备份自动恢复。日用尚未安装最终候选，保留既有数据与版本。 [发布与恢复记录](../release-03.md#发布候选)

## 最终复审

复审范围 `a984e7b..21d53dc`。上一轮 `core.9` 修复继续保留，本轮形成新候选 `0.9.0-core.10`。宿主仍锁定为 DSH `0.2.2-rc.5`。

- **Standards** 修复 Windows 探活可能终止持锁宿主的问题。宿主和 Core 用唯一持有者标记串行修改运行记录，两边争用时均能等到所有权释放。恢复遇到 WAL 或 SHM 改名失败会放回已移动文件，二次失败时保留恢复日志供重试。长备份期间心跳继续，Core 收尾等待维护动作或保留数据目录锁至进程退出。迁移验收用正确编码的 SQLite 只读 URI。
- **Spec** Core 在冻结的临界区重新核对在线端，并拒绝不兼容的晚到连接。备份入口确认已受理请求结算和写入线程停止。协作身份登记、断连结算和上传暂存也受冻结约束。两端加载即登记目录行情配置，冲突时暂停在线 Core 的自动补取，确认后原进程应用。跨 schema 自检失败可以在匹配冻结快照时回退，迁移已提交而摘要尚未落盘时按备份副本重放并核对。
- `core.9` 和 `core.10` 的运行记录锁格式不同。已安装试验候选 `core.9` 的隔离目录按单端过渡步骤运行，详见[切换与旧包迁移](../../../docs/testing-and-recovery.md#运行版本切换与旧包迁移工单-03)。日用旧受管 stdio 包适用本工单既有迁移流程。

类型检查、构建和打包通过。Node 353 项与 Python 569 项通过。Web 生命周期 130 项通过。旧包迁移和切换在双 Web 与官方 Electron 内置宿主加 Web 两种组合各通过 14 项。官方 Electron 内置宿主与隔离浏览器的全量回归通过 637 项。应用窗口内的旧包迁移、更新或卸载、显式切换及托盘仍保留为人工验收项。 [发布记录与证据](../release-03.md#最终复审)

## 复审修订（2026-11-29，候选包 0.9.0-core.9）

针对 `a984e7b..e92abc2` 复审的 7 项 Standards 与 7 项 Spec 缺陷逐项复现、修复并补回归。候选包 `dailyscreen-plugin-0.9.0-core.9.tgz`，100 文件，1,621,558 B，SHA-256 `F0C01D184093510C66FC85FB2DE6709692FAE6B1217435507F681401E4E78697`；上一版 `0.9.0-core.8` 保留为回退包。

### 修复

- **运行记录并发覆盖**：宿主与 Core 的读—改—写在数据目录 `core-runtime.lock` 跨进程锁内完成；宿主 `updateRuntimeRecord` 在锁内重新读取，Python `update_record` 使用同一把目录锁/拥有者令牌，崩溃残留按 PID 与年龄清理。新增跨语言进程测试：Python 持锁写入 `handover` 时 Node 写入目录主张，最终两个字段都保留。[宿主实现](../../../src/host/run-versions.ts) · [Core 实现](../../../python/src/dailyscreen_plugin/runtime_record.py)
- **冻结超时与发起端归属**：`freeze` 只停止后台写入并立即回包，返回待结算数；宿主轮询 `status.pending` 归零后才备份，不再把 30s 结算期限压在冻结请求里。维护记录写入发起端；发起端在线时另一端不能交班/中止，断开超过宽限期或在线但长期不推进超过租期时由看护线程自动中止并恢复业务。`abort` 原地重启行情/监控队列与协作结算线程；后台线程未停时让旧进程退出并由宿主重启原版本。冻结及撤销期间拒绝需要新身份的业务握手，避免快照校验被未备份的协作连接写入破坏。
- **交班后坏目标**：启动计划在启动 Python 前校验目标目录与解释器；目标不可用时返回原版本回退计划并带原因，宿主先把维护阶段推进为 `failed`，不反复重试同一个坏目标。`source` 优先于 `current`，旧来源（`legacy`/`unknown`）回退到本端已准备的修复包，不再选择 `versions/legacy`。
- **恢复原子性与续跑**：恢复先写同目录临时副本并核对摘要，再把当前库/WAL/SHM 改名保留后原子替换；复制失败不会删除当前库，替换失败可回滚。恢复阶段（`prepared`/`renamed`/`installed`）写进维护记录，复制或替换中断后从同一份备份续跑。新增写入判据改为比较当前库一致快照与备份摘要，协作连接登记等非回执写入也会阻止自动覆盖；当前库读不到时拒绝而不是按 0 条回执放行。
- **首次迁移中断**：空目录写入 `migrating` 后、建库前中断时按 `first-start` 继续迁移，不索要从未存在的备份；建库后中断同样续跑。首次迁移失败回退时使用已准备的修复包。
- **不可变候选发布**：同名版本目录的最终判定、目录替换与记录登记都在运行记录锁内完成；已发布的完整目录不会被后完成的候选删除替换，内容不同时明确要求提升插件版本。
- **协议在线清单**：维护状态返回宿主声明的完整协议集合（例如 `[1, 2]`），不再只返回协商出的最高项；仅支持协议 1 的兼容候选可被正确接受。
- **验收脚本**：`migration:verify` 不再手工复制运行目录/改写记录；它把当前候选包派生为新版本 tarball，通过官方插件管理器更新一端，再走插件自身的候选准备入口；覆盖全部导入原件与行情缓存摘要、旧包代码打开当前 schema 的明确拒绝与库不变、卸载首启动端插件包后另一端继续业务。真实宿主 Web 场景由 9 项扩为 14 项。

### 验证

| 检查 | 结果 |
| --- | --- |
| `pnpm run typecheck` / `build` / `pack:plugin` | 通过；候选包 100 文件，`0.9.0-core.9` |
| Node 全量 | **351 项通过**（新增跨语言锁、并发同名候选、坏目标回退、旧来源回退等） |
| Python 全量 | **565 项通过**（新增首次迁移续跑、恢复复制失败/阶段续跑、快照写入判据、冻结握手不写库、发起端归属/自动恢复、冻结快速回包、后台消费者恢复） |
| `pnpm run core:verify` | **130 项断言通过**；证据 `.local/acceptance/01-core-lifecycle/2026-11-29T11-50-45-289Z/`；Core 崩溃恢复 **517 ms**，双端同实例 |
| `pnpm run migration:verify` | **14 项场景全部通过**；迁移就绪 8,960 ms，维护切换 **971 ms**；证据 `.local/acceptance/03-upgrade-and-recover/2026-11-29T11-52-24-849Z/` |

最终迁移证据要点：旧库 schema 25、720 条回执、7 个导入批次、121 次监控运行、18 个协作会话；迁移后 schema 28、回执 721（旧端新增 1 条 smoke.echo）、原件 7 个与行情缓存 2 个的摘要与迁移前一致；迁移前备份 schema 25；旧包以 `storage-unavailable` 明确拒绝 schema 28 且数据库摘要不变；真实宿主 Core 冻结后由发起端中止 **22 ms** 恢复业务；第二候选 `0.9.0-core.9-b` 由真实插件准备入口发布，摘要 `0eed2b0260f4…`；切换自检阶段已捕获，原件与缓存摘要未变；切换后另一兼容端重连并读回原 `requestId`；卸载首启动端插件包后另一端继续提交。

### 仍未验证

- **官方 Electron 窗口**内的旧包迁移、真实插件更新/卸载与窗口内维护切换（Web 真实宿主已覆盖主链；官方 Electron 内置宿主回归仍用现有 `desktop:verify`）。
- 固定时钟与行情样本只用于测试目录的现场核对；旧包迁移的其他历史数据组合未逐一枚举。

## 完成记录（2026-11-29，首轮候选 0.9.0-core.8；已被上节复审修订取代）

候选包 `dailyscreen-plugin-0.9.0-core.8.tgz`，100 文件，1,611,027 B，SHA-256 `05CBA177E1F4B4BA491FEF615BB8076DF19C57A63EABAACC54C470159CE9A9DF`。锁定宿主 DSH `0.2.2-rc.5`。自动化测试使用隔离 venv 的 CPython 3.14.6 与 SQLite 3.50.4；两端 Profile 指向的 CPython 3.15.2 + SQLite 3.53.4 解释器未在本轮改动中切换。上一版 `0.9.0-core.7` 保留为回退包。

### 实现

- **协议与能力协商**：握手改为声明协议集合（`protocols`）并取交集最高项，不再要求版本相等；宿主声明必需能力（`read`、`execute`、`receipt`），Core 缺一项就返回带 `details` 的 `capability-missing`；可选能力 `heartbeat`、`multi-connection`、`version-switch` 缺失时只关闭对应入口，诊断页把后果写成「心跳保活不可用」「只服务单端连接」「维护切换入口已关闭」，并显示 Core 的可用协议。`ready` 返回 `supportedProtocols`。
- **运行版本目录**：宿主把完整 Core 代码与 `resources/securities.json` 复制成 `<数据目录>/versions/<版本>/` 不可变目录，写入带内容摘要与协议/能力的 `version.json`，并用候选目录真实跑一次 `--check`；只有 `ready` 的目录能被选用。同名版本已有不同完整内容时拒绝替换，必须提升包版本；版本目录不完整且正被 Core 使用时拒绝重新准备。日常、重连与冷启动都从 `core-runtime.json` 的 `current` 版本目录与记录的解释器启动（`DAILYSCREEN_RUN_DIR`）。首启动端更新或卸载插件包后，运行中的 Core 与下一次启动都不再依赖该包。
- **目录级共享配置**：各端把 `marketAuto` 登记为目录主张。单一取值自动确认；两端不一致时撤销自动确认、拒绝启动并给出两个采用值，用户在工作台明确确认后两端后续启动与重连都用它。Core 启动时再核对启动参数与已确认采用值，不一致直接拒绝，避免绕开目录配置。
- **显式维护切换**：新增独立维护帧 `status`/`freeze`/`backup`/`handover`/`abort`，不进入业务分发队列。宿主先核对每个在线宿主的协议与必需能力是否与目标版本兼容，再冻结写入与调度。冻结期间新写入被拒绝，但已提交请求按原 `requestId` 重放回执；必须确认已受理工作结算且行情、监控、协作结算线程都已停止，才用 SQLite backup API 取一致副本并复制 `imports/`、`staging/` 原件、登记交接后退出。候选取得同一把锁后先记 `migrating`，迁移后记 `self-checking` 再只读自检（只读业务库与运行文件，推迟原件清理与行情/监控启动收尾），确认 `current` 并持久化恢复接单边界，之后才启用写入与调度。结算未完成、后台线程未停或备份失败时用 `abort` 中止：恢复业务写入、记 `rolled-back` 并保留失败原因，定时任务在下一次 Core 启动时恢复。
- **中断与恢复**：维护阶段持久化在 `core-runtime.json`。`handover`/`migrating`/`self-checking` 继续启动目标版本；`frozen`/`backed-up`/`failed` 回到原版本。冻结未交班时核对备份后没有新回执即可恢复接单；显式切换失败且回执数与备份一致时自动恢复匹配备份，否则保留现场并给出备份位置与失败原因。回退阶段只在原版本成功打开业务库之后才落盘，避免把未发生的恢复记成已回退。首次从旧受管 stdio 包迁移会先取迁移前备份，再迁移并登记当前版本。
- **状态与入口**：`/status` 新增运行版本、候选、维护阶段、备份位置、失败原因、恢复接单边界、目录配置与能力缺口；新增 `POST /maintenance/switch` 与 `POST /maintenance/config`。诊断页显示运行版本与阶段、关闭缺少能力的入口、提示旧受管 worker 需先停用旧插件，并提供候选切换与目录配置确认。

### 验证

- `pnpm run typecheck`、`pnpm run build`、`pnpm run pack:plugin` 通过；候选包 100 文件，`0.9.0-core.8`。
- Node **345 项**、Python **548 项**测试通过（含新增运行版本目录、协议与能力协商、维护切换、冻结后未交班、候选失败恢复备份、备份后新写入阻止自动恢复、自检只读与启动收尾延迟、成功笔记与导入原件后中断恢复）。
- `pnpm run core:verify` 使用真实隔离 Web 双宿主安装候选包，**130 项断言通过**；证据见下方“共享 Core 回归”。
- `pnpm run migration:verify` 用日用旧包 `0.8.0-native.28` 与旧库副本（schema 25，719 条回执、7 个导入批次、121 次监控运行、17 个协作会话）在隔离真实 Web 宿主完成旧包迁移与维护切换，**9 项场景全部通过**，证据 `.local/acceptance/03-upgrade-and-recover/2026-11-29T09-12-04-832Z/`：
  - 旧 worker 持有 OS 锁时，新端诊断状态 `runtime.legacyLock=true`；显式重试后报告可操作的 `core-locked`。
  - 两端停用旧插件后候选接入原目录：迁移前备份 schema 25、回执 720 条；迁移后 schema 28，回执 720、批次 7、监控运行 121、协作会话 17、导入原件 7 个均保留；按旧库原 `requestId`（monitoring.run）读回回执 HTTP 200。
  - 两个新端连到同一 Core 实例 `core-ba0d3eb19e4a9798`（runVersion `0.9.0-core.8`）。
  - 真实宿主发起维护切换到第二候选版本 `0.9.0-core.8-b`：**822 ms** 完成，阶段 `resumed`、备份可用；另一端重连到目标版本并仍按原 `requestId` 读回回执。
  - 验收结束两端退出后 Core 按空闲规则收尾，记录与锁释放。
- 进程级新增证据：
  - `tests/maintenance-switch.test.ts`：真实 Python Core 完成 `test-run-a → test-run-b` 显式切换，切换后按原 `requestId` 读回切换前回执并提交新回执；删除首启动端插件包后杀掉 Core，仍从数据目录的版本目录重启并继续业务。候选未准备完整时拒绝切换；两端目录配置不一致时拒绝启动，确认采用值后启动。
  - `python/tests/test_maintenance.py`：冻结期间新写入返回 `maintenance-frozen`、读取与已提交回执重放可用；备份包含回执数与原件；交班后候选写入恢复接单边界并读回原回执；冻结后异常退出按原版本恢复；候选自检失败后原版本恢复匹配备份；备份后出现新回执时拒绝自动恢复并保留现场；`abort` 中止后恢复写入并记 `rolled-back`；成功笔记、回执与导入原件在故障后冷启动仍可读回；自检不改变数据库字节；维护模式不清理上传暂存。
  - `python/tests/test_negotiation.py`、`tests/core-capability.test.ts`：协议交集最高项、协议不相交带可用协议、缺必需能力列出缺口、仅缺可选能力仍可连接与办理业务。
  - `tests/run-versions.test.ts`：候选准备完整性/摘要、自检失败不留半成品、同名版本内容不同拒绝替换、启动计划按维护阶段选版本、缺失解释器拒绝、目录配置主张与确认。

### 待人工补验

- 用同一旧包与旧库副本，在**官方 Electron 两端**各做一次迁移（Web 侧已由 `migration:verify` 覆盖）：旧 worker 持锁时的停用提示、两端停用后候选接入原目录、数据库/原件/缓存/既有回执/监控/会话历史核对。
- 在官方 Electron 窗口发起维护切换并核对在线端兼容性、冻结、备份位置、自检期间无原件清理和行情/监控写入、兼容端重连后阶段与失败原因可查。Web 真实宿主已覆盖切换主链，窗口内界面与原生会话仍待补。
- 更新或卸载首启动端宿主插件包后，另一真实窗口继续业务与重连。进程级已用删除插件包副本验证，Web 真实宿主未单独做“卸载首启动端包”的现场核对。
- 真实旧软件（上一版包）打开当前库的 schema 兼容检查、以及固定时钟与行情样本仅用于测试目录的现场核对。

### 共享 Core 回归

`pnpm run core:verify`（真实隔离 Web 宿主、双 Profile、候选包 `0.9.0-core.8`）通过 **130 项断言**，证据 `.local/acceptance/01-core-lifecycle/2026-11-29T08-35-08-335Z/`。初始 Core `pid 42816 / core-764958961f4c86c0`；崩溃后 `pid 12860 / core-ae25d1d2d8f30378`，双端恢复 **503 ms**。本轮未修改 `host-lock.json`、两端 Profile 或日用数据目录。

## 验收

两种真实宿主组合复用同一迁移脚本。应用窗口只补独有的首启、窗口内维护和退出行为，其余由现有进程夹具覆盖。 [收工复验](#收工复验)

- [x] 用现行包和旧库副本，在真实 Web 与官方 Electron 验证一次迁移。旧 worker 持锁时给出停用提示，两端旧插件停用并释放锁后，候选包接入原目录。核对数据库、原件、缓存和既有回执、监控及会话历史。旧端自动补取配置不一致时明确确认目录采用值。不同启动顺序和重连采用同一版本、解释器及目录配置。固定时钟和行情样本只在测试目录使用。
- [x] 更新或卸载首启动端的宿主插件包，另一端仍使用原 Core 和独立目录的运行文件。候选版本文件准备完整后才能选用。验证协议不相交、协议相同且缺一项必需能力、仅缺可选能力，以及全部必需能力齐备。对应端显示原因或关闭相应入口，另一兼容端继续业务。
- [x] 发起显式维护，核对在线端对目标版本的兼容性。冻结业务写入和定时任务、结算已受理工作、取得一致数据库备份及对应原件。旧 Core 持锁登记交接，候选拿同一锁后迁移和自检。确认自检阶段没有原件清理或行情、监控写入。持久化恢复接单边界后才允许写入，兼容端重连并可查询阶段、失败原因和备份位置。
- [x] 在迁移前、迁移后仍冻结和恢复接单边界附近注入中断。按持久状态和实际 schema 决定续跑或恢复，只有冻结有效且确认无新增写入时可自动恢复匹配备份。旧软件打开当前库须经 schema 兼容检查。新版返回一条成功笔记和回执后再注入故障，恢复后原笔记、回执及导入原件都可读回。
- [x] 发布记录引用 01、02 的结果，记录候选包、锁定宿主、实际 Python 与 SQLite、测试目录、Core 实例、请求与恢复耗时。候选变更影响既有验收项时只补测相应路径。复原临时 Profile 配置，按项目规则管理产物，并记录实测迁移和恢复步骤。

## Comments

### 2026-11-30　`.local` 盘点与清理（P1 执行）

`.local` 在本次盘点时为 **13.44 GiB / 46,662 个文件**，触发 [`.local` 治理规则](../../../docs/local-artifacts.md)第 1 节的盘点条件（远超 1 GiB）。清理后 **1.06 GiB / 12,528 个文件**，共删除 12.38 GiB。

**根因是验收脚本每轮新建数据目录却从不回收**：`migration-verify.mjs` 每轮新建 `data-migration-<stamp>` 并从日用库只读复制一份含行情缓存的旧库副本（约 570 MB/轮，共 20 轮），`core-lifecycle-verify.mjs`、`isolated-host.mjs`、`isolated-desktop.mjs` 同样按运行戳新建数据目录；四者的 `cleanup()`/`finally` 只停进程。发布记录的「测试数据目录由脚本收尾」与实际不符。

**已清（P1，按治理规则逐项核对后删除）**

| 分组 | 释放 | 条数 |
| --- | --- | --- |
| `dev-migration-03` 迁移数据快照（Web 14 + 桌面 6） | 10.58 GiB | 20 |
| 迁移每轮暂存（旧包解包、`-b` 候选派生、旧 schema 自检） | 484.5 MB | 65 |
| `dev-rework` 隔离数据目录 `data*` | 487.9 MB | 177 |
| `dev-desktop-rework` 隔离数据目录 `data*` | 195.0 MB | 73 |
| 中断遗留的浏览器资料目录 | 278.3 MB | 5 |
| `.local/tmp` 一次性任务目录（11/19—11/28） | 100.1 MB | 94 |
| 旧版本候选包（留 14/13/8 与 native.28） | 159.1 MB | 133 |
| 已收工工单的隔离根（`dev-08-*`、`dev-25-coexist` 等） | 108.4 MB | 10 |
| 隔离 Home 里已收工工单的 Profile | 57.0 MB | 15 |

删除前逐条核对解析后的绝对路径在 `.local` 内。`.local` 唯一的重解析点（`tmp/09-market-lite/node_modules` → `dailyscreenlite-main/frontend/node_modules`）未进入候选；删除后复核联结与目标均完好。

**本轮未清（P2，留待确认）**：`dual-core-window-2026-11-30/business-data/market-cache`（529 MB，可再取）、`tmp/09-market-lite`（148.4 MB，工单 09 的复核日期 2026-11-27 已过）、首版工单的隔离根与窗口数据（65.1 MB，含明确的保留说明）。复核日期 **2026-12-07**；到期末确认则按数据目录退役。`.local/acceptance`、251 个被正文引用的 `verify-*.log`、两个隔离 Home 与 `venv` 保留。

**根因修复**：`scripts/lib/isolation.mjs` 新增 `removeRunArtifacts()`——只接受隔离根内的路径、跳过重解析点、`DAILYSCREEN_KEEP_DATA=1` 时保留；四个脚本在收尾阶段调用并把结果写进证据（`runArtifacts` / `observations.cleanup`）。规则同步写进 [`.local` 治理规则](../../../docs/local-artifacts.md)。验证：`core:verify` 通过 **137 项断言**（证据 `.local/acceptance/01-core-lifecycle/2026-11-29T18-01-54-852Z/`），收尾段实际删除了本轮两个数据目录。

**同源缺陷（本次一并修复）**：`scripts/lib/dsh-cli.mjs` 的 `stampedTarball()` 按前缀清理 `.local/pkgs` 里同版本的旧构建，而 `…core.14-<摘要>.tgz` 的前缀也命中另一个版本的 `…core.14-b-<摘要>.tgz`。日用 `desktop` Profile 装的正是 `0.9.0-core.14-b-493e1665d264.tgz`，被一次 `core:verify` 连包删掉。tarball 摘要随打包时间变化（gzip 头带时间戳），删掉后无法按原摘要复原。修复后只清 `<base>-<12 位摘要>.tgz`，且跳过仍被任何 Profile 引用的文件；用探针包验证了「另一个版本保留」「被引用保留」「同版本未引用清理」三条。

**两个日用 Profile 的 `file:` 依赖曾指向已不存在的 tarball（已按用户确认修复）。** `desktop` 原指向 `…core.14-b-493e1665d264.tgz`（被上述前缀清理删除），`web` 原指向 `…native.28-6f4783b25cae.tgz`（更早的同类清理）。已安装副本完好，运行不受影响；断的是重新安装该 Profile。

修复：`desktop` 的包用 `migration-verify.mjs` 同一套派生步骤从 `core.14.tgz` 重新生成（字节不同、解包内容与已安装目录 **100/100 逐字节一致**），`web` 改指现存 `…native.28-5b72cc140852.tgz`（与已安装目录 **94/94 逐字节一致**）；两个 Profile 的 `package.json` 与 `pnpm-lock.yaml` 的 `specifier`、`version`、包键与 `resolution.integrity` 一并更新。**没有重装、没有动 `node_modules`、没有动 `cordis.patch.yml`。**

验证：`file:` 目标存在且锁文件 `integrity` 与实际字节一致；官方随附 pnpm 11.28.5 对 Profile 配置副本执行 `install --lockfile-only --frozen-lockfile` 两个 Profile 均退出码 0 且锁文件未被改写；官方插件管理器 `plugin --profile <desktop|web> list --depth 0` 退出码 0，分别报告 `0.9.0-core.14-b` 与 `0.8.0-native.28`。回退材料与摘要见 [Profile 依赖修复记录](../../../.local/acceptance/03-upgrade-and-recover/profile-repoint-2026-11-30/summary.md)。

**仍缺的验证**：`migration:verify` 现在无法复跑——它要求日用库为 schema 25，而日用库已被日常安装迁移到 schema 28（`期望旧库 schema 25，实际 28`）。这条验收路径需要一份 schema 25 的旧库副本才能重跑；`scripts/migration-verify.mjs` 的收尾清理已在该轮实际执行（数据目录已删），但没有跑过完整场景。

### 2026-12-03　日用实例的 Core 不跟随插件升级（窗口内更新现场）

本轮一次真实的日用更新暴露了「窗口内的真实插件更新与卸载仍待补验」的具体形态：桌面端插件已更新到 `0.9.0-core.27`（`dist` 写于 14:32），运行中的 Core 仍是 12-02 17:39 启动的 `0.9.0-core.14-b`。新客户端渲染「收盘价 / 涨跌幅 / 入选至今表现」，旧 Core 不返回对应字段，三列静默显示「—」、三个表头被置灰（`quoteSortSupported=false`）；同一库直接跑 `add_quotes` 得到 `10.26 / 0.00% / -4.82%`，数据本身没有问题。

**归因：设计行为，不是漏升级。**

| 环节 | 实际行为 | 依据 |
| --- | --- | --- |
| 安装 | 只把新版本登记为候选目录，不切换运行版本 | `prepareRunVersion`（[runtime.ts](../../../src/host/runtime.ts)），14:32 只多出 `versions/0.9.0-core.27`，`current` 仍为 `0.9.0-core.14-b` |
| 重载 | 只关闭一条连接；Core 空闲 60s 才收尾，2s 内重连不触发收尾 | `core.log`：06:32:20 断开 → 06:32:22 以 `0.9.0-core.27` 握手，进程未换 |
| 重连 | 按协议与必需能力判定兼容，不比版本号 | `REQUIRED_CAPABILITIES = read/execute/receipt`；core.14-b 协议 2、能力齐全 → 直接接回（[core-client.ts](../../../src/host/core-client.ts)） |
| 冷启动 | 仍按数据目录的 `current` 启动，不会升级 | `launchPlanFor` 取 `record.current`；Core 侧 `current_version != run_version` 直接拒绝启动（[__main__.py](../../../python/src/dailyscreen_plugin/__main__.py)） |
| 升级 | 只有显式维护切换会改 `current`：冻结 → 一致备份 → 交班 → 目标迁移自检 | `POST /dailyscreen/api/runtime/switch`；日用切换日志 15:18:19 冻结、备份 `backups/switch-20261203T071819243108Z`（819 条回执、schema 28），15:18:20 新实例 `core-77380b69529ec3b8` 以 `0.9.0-core.27` 发布 |

关键点：**版本偏差不会报错，只表现为数据缺失**。`performance` 字段加在已有的 `observation.view` 里，没有配套能力位，旧 Core 仍通过握手，字段直接缺省——「装完了」和「装对了」在这条路径上无法区分。验收用独立数据目录 + 新 Core，所以没暴露；只有日用在先启 Core、后更插件时才出现。

**本轮改动**（入口不放在顶栏，收在「运行与诊断」）：

- `RuntimeView.preparedVersion`：本端插件本次准备并登记到数据目录的运行版本。
- 版本偏差时「⋯」入口和菜单里的「运行与诊断」都带红点角标（`.ds-more-badge`）：不打开菜单也能发现诊断页里有待处理状态；两者的可访问名都补一句「运行版本与本端准备的不同」，可见文案不变。
- 诊断「结论」组用错误色说明两个版本，并写明插件更新只登记候选版本、重启不改变运行版本、新数据需要显式维护切换；「运行中的 Core」组补一行「本端准备版本」对照。
- 覆盖：`tests/workbench-render.test.ts` 新增「两个版本不同 / 一致」两例，断言红字说明、两个角标、入口文案与「本端准备版本」行；`tests/{routes,collaboration-routes,client-recover-notice}` 的状态夹具补字段。

**验证（2026-12-03，official Electron 内置宿主，日用实例）**

- 候选包 `0.9.0-core.28`（[`package.json`](../../../package.json) 随本轮提升）。装进 `desktop` Profile 后，「⋯」入口与菜单项都显示红点；诊断页显示「版本偏差：运行中的 Core 是 0.9.0-core.14-b，本端插件准备的是 0.9.0-core.28…」的红字与两行版本对照。切到 `0.9.0-core.28` 后角标与红字同时消失，「运行版本 / 本端准备版本」均为 `.28`。证据 `.local/tmp/2026-12-03-core-gap/`（`entry-closed.png`、`entry-open.png`、`dialog.png`、`entry-cleared.png`、`dialog-aligned.png`）。
- 演示中 Core 曾被切到 `0.9.0-core.14-b` 与 `0.9.0-core.22`（诊断页里一次点击就会冻结、备份并交班）。已切回 `.28`；备份 `backups/switch-20261203T081148374610Z`（819 条回执、schema 28），阶段 `resumed`。

**这轮暴露的两条后续**

1. **诊断页的切换按钮太危险（已收口，`0.9.0-core.29`）**：原来所有 `ready` 且非当前的版本各有一个「切换到运行版本 X」按钮（实测堆到 9 个），一次点击就冻结写入、备份、重启 Core，误点会把日用实例降级。现在结论组只给「本端刚准备的那个候选」一个入口，并附一句「切换会先冻结写入、取得一致备份，再交班到目标版本」；其余 ready 的历史版本移到技术详情「历史可切换版本」只读列出，不再提供一键切换。验证：装好 `0.9.0-core.29` 后诊断页只剩「切换到运行版本 0.9.0-core.29」一个按钮（`dialog-single-switch.png`），切过去后按钮、红字、角标一起消失（`dialog-final.png`、`entry-final.png`）。
2. **装包不等于换代码**：`install_bundle` 报告 `applied` 后，运行中的插件 fiber 仍跑旧版本（握手仍是 `0.9.0-core.27`，`versions` 里没有 `.28`）；只有 remove+install 或 `set_plugin` 禁用再启用才会重新加载。安装后要核对 `core.log` 的握手版本，别只看管理器返回值。

**仍未做**：字段级能力协商（按整类可见字段配一个可选能力位，旧 Core 缺能力时明确降级）；验收脚本断言 `worker.runVersion === 包版本`，避免「装完就通过」的假验收。

### 2026-12-03 收尾：插件 `.32` 与运行中 `.29` 的待切换

- 本轮 UI 修复把包升到 `0.9.0-core.32`（`.29 → .30 → .31` 为中间包，Profile 现装 `.32`）；运行中的 Core 仍是 `.29`，数据目录的 `current` 未动。
- 按设计，下次打开「运行与诊断」会显示版本偏差红字与 `⋯`/菜单项角标，结论组只给「本端刚准备的那个候选」一个切换按钮，并附冻结、备份、交班的说明。本轮复核时窗口被其它窗口遮挡，没有可靠地点到该按钮，所以切换尚未执行。
- 待切换后，运行版本与本端准备版本都应为 `.32`。这几版之间 Python 源码没有变化，切换只是版本目录交班与一致备份，不影响已保存的行情与观察数据。

### 2026-12-03 观察页列表/图标收口的版本对齐（`.34`）

- 本轮把包升到 `0.9.0-core.34`（成员表列宽与齿轮入口），装进 `desktop` Profile 后按流程在「运行与诊断」点唯一那个「切换到运行版本 0.9.0-core.34」。切换前诊断页照设计显示偏差红字与 `⚙` 角标（[截图](../../../.local/tmp/2026-12-03-columns/live-034-diag.png)），切换后红字、角标、切换按钮一起消失，运行版本 = 本端准备版本 = `.34`（[截图](../../../.local/tmp/2026-12-03-columns/live-034-switched.png)）。
- 备份 `C:\Users\user\.dsh\dailyscreen\backups\switch-20261203T151043449727Z`（831 条回执、schema 28），`maintenance.phase = resumed`，`resumeBoundary.version = 0.9.0-core.34`。切换后观察页 2 只股票、组关系、笔记与行情都按原样读回。
- 这两版之间 Python 源码没有变化，运行版本目录的内容摘要与 `.33` 相同（`0cfea8be…`），因此切换只是一次冻结 + 一致备份 + 交班。

### 2026-12-04 `.local/pkgs` 清理

- 盘点：**42 个候选包，66.4 MB**。逐个核对桌面 / `web` / `dev-rework` / `dev-desktop-rework` / `candidate03-baseline` 各 Profile 的 `package.json`、`pnpm-lock.yaml` 与脚本引用后清理。
- 保留 6 个（合计 9.4 MB）：`.36`（desktop 当前，也是当前发布）、`.35`（上一版，切换回退用）、`.15`（`web` Profile）、`.34-4d82efdb48e3`（`dev-rework` 隔离 Profile）、`.27-6cea4a8e06f0`（`dev-desktop-rework` 隔离 Profile，也是工单 04 记录的验收包）、`.20-424880b5dd62`（`candidate03-baseline` 隔离 Profile）。
- 删除 36 个（**释放 57 MB**）：被替代的中间候选——`0.8.0-native.28` 两个、`core.8`、`core.13` / `core.14` / `core.14-b`、`core.16`–`core.19`、`core.22`–`core.34` 的各轮产物（同版本「带摘要 / 不带摘要」的重复项一并收掉）。
- 删除前逐项核对解析后的绝对路径都在 `.local/pkgs` 内；删除后复核 desktop / web / dev-rework / dev-desktop-rework / candidate03-baseline 的 `file:` 依赖仍然可解析。
- 遗留：`dev-desktop-rework` 的 `desktop-ticket03-final` 基线指向 `core.10-f7aed82f09ba.tgz`，该包在本轮之前就已不在 `pkgs/`（本轮未涉及，已安装目录仍在，只有重新安装会失败）。
- `.local` 现占用 **1.04 GB**，超过治理规则 1 GiB 的盘点阈值：`dev-desktop-rework` 633 MB、`acceptance` 163 MB、`dev-rework` 124 MB、`tmp` 22 MB、`pkgs` 9.4 MB。这些属于数据目录与验收证据，要按数据目录逐项判定（复核日期见各工单），本轮只清 `pkgs/`。


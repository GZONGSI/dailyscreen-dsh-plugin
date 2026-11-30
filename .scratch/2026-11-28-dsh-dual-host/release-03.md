# 双端共享 Core 发布记录

## 发布候选

2026-11-30 更新。候选 `dailyscreen-plugin-0.9.0-core.14.tgz` 含 100 个文件，共 1,627,705 B。SHA-256 为 `20C7A02B9B3CD4969C986A20EF63F6931A91F322A3C5ADD350882F51A4843DD0`。宿主锁定 DSH `0.2.2-rc.5`。类型检查、构建和打包通过，Node 354 项和 Python 574 项全通过。 [候选包](../../.local/pkgs/dailyscreen-plugin-0.9.0-core.14.tgz)

Python 全量使用 CPython 3.15.2 与 SQLite 3.53.4，真实宿主使用隔离的 CPython 3.14.6 与 SQLite 3.50.4。正式 Electron 窗口的两次首启、托盘、正常退出、跨端笔记和窗口内维护切换使用 `core.12`。之后补查无心跳仍保持连接、切换后再崩溃时双端接回、Windows 旧锁元数据被短暂读取等受影响路径。 [总规格](spec.md#收工记录) · [正式窗口证据](../../.local/acceptance/dual-host-closeout/window-2026-11-30/summary.md)

| 验收 | 实测结果与证据 |
| --- | --- |
| `core.14` 双 Web 共享 Core | 137 项通过。崩溃后 734 ms 两端接到相同继任实例。三源导入 23 ms，另一个宿主查询和读回执各 3 ms。单连接出站队列满后仅该连接关闭，其他宿主读原回执 10 ms。 [证据](../../.local/acceptance/01-core-lifecycle/2026-11-29T17-22-56-718Z/summary.md) |
| `core.14` 官方 Electron 内置宿主与 Web 迁移 | 16 个场景通过。切换 972 ms，接单后保存笔记并终止 Core，575 ms 两端接回同一继任实例，各自读回新版笔记和原回执，7 份导入原件保留。 [证据](../../.local/acceptance/03-upgrade-and-recover/2026-11-29T17-22-56-585Z/summary.md) |
| `core.13` 双 Web 迁移 | 同一组 16 个场景通过。接单后中断到两端恢复用时 859 ms。最终 `core.14` 额外在 Windows 全量与双 Web 启动场景复验锁记录发布重试。 [证据](../../.local/acceptance/03-upgrade-and-recover/2026-11-29T17-13-58-280Z/summary.md) |
| `core.12` 真实模型原生会话 | Web 重启与引用 117 项通过，官方 Electron 内置宿主成果验证通过。两轮均在收尾复原隔离 Profile 模型设置与凭据。 [Web 原生证据](../../.local/acceptance/01/native-restart-2026-11-29T16-54-29-668Z.json) · [桌面成果证据](../../.local/acceptance/02/outcome-桌面宿主成果-2026-11-29T16-54-29-755Z.json) |

### 部署与恢复

1. 记录两个日用 Profile 的插件版本、数据目录和解释器。用一致 SQLite 快照和对应的导入原件保存回退副本。确认取自同一个数据目录，并核对回执与原件摘要。
2. 旧受管 stdio 版本先在两端停用，再等旧 worker 释放数据目录锁。已运行共享 TCP Core 时先给两端安装新版 Adapter，再用「运行与诊断」选择已准备的运行版本，确保两端都能读取用户运行凭据。自动行情配置有分歧时，先在工作台确认采用的目录值。
3. 保留原数据目录，在其中一端启动候选，确认迁移 `resumed`、实际 schema、备份位置和已有回执。另一端接入后核对相同的 Core 实例和 PID，并读回相同业务事实。
4. 恢复接单前，冻结状态和实际数据摘要能证明没有新写入时，才恢复匹配备份。恢复接单后保留新事实和回执，优先向前修复。旧包必须通过当前 schema 检查才可使用当前库。 [维护与回退说明](../../docs/testing-and-recovery.md#运行版本切换与旧包迁移工单-03)

日用 Web/Desktop 本轮未装候选包或切换业务库。实际部署和仍待验收的跨端原生业务见[总规格](spec.md#收工记录)。

## 2026-11-29 最终复审历史

最终候选为 `dailyscreen-plugin-0.9.0-core.10.tgz`，100 个文件，1,624,559 B，SHA-256 为 `F7AED82F09BAFDA5FEE0846115EAB8BFCC5F281DC5600DC9F0B9A92949415634`。类型检查、构建和打包通过。锁定宿主为 DSH `0.2.2-rc.5`。Node 全量 353 项通过，Python 全量 569 项通过。Python 全量使用 CPython 3.15.2 和 SQLite 3.53.4，真实宿主演练使用隔离的 CPython 3.14.6 和 SQLite 3.50.4。 [最终复审修复](issues/03-upgrade-and-recover-core.md#最终复审)

- 双 Web `core:verify` 通过 130 项断言，崩溃后 **499 ms** 接回同一继任 Core。证据在 `.local/acceptance/01-core-lifecycle/2026-11-29T12-42-35-399Z/`。
- Web `migration:verify` 通过 14 项场景。旧包为 `0.8.0-native.28`。迁移前后核对 schema 25 → 28、旧回执、7 个导入原件和 2 个行情缓存。迁移后旧版明确拒绝打开当前 schema，现库摘要保持一致。维护切换 **811 ms** 完成。另一端接到 Core `core-b8946a6c921a7f65 / pid 13736`，按原请求读取回执。首启动端卸载后另一端仍可写入。证据在 `.local/acceptance/03-upgrade-and-recover/2026-11-29T12-42-35-413Z/`。
- `node scripts/migration-verify.mjs verify-desktop` 在官方 Electron 内置宿主和 Web CLI 的组合下通过同组 14 项场景。旧 worker 与切换发起端都运行于官方 Electron 内置宿主。迁移就绪 **3542 ms**，冻结中止 **16 ms**，维护切换 **841 ms**。Web 端接入 `core-d32fc9e6291cf4b0 / pid 6012`，按原请求读回回执，并在桌面端真实卸载插件后继续写入。证据在 `.local/acceptance/03-upgrade-and-recover/2026-11-29T12-48-15-934Z/`。
- 官方 Electron 内置宿主加隔离浏览器 `desktop:verify` 通过 637 项断言。前两轮分别在等待观察详情和观察回执刷新时触发自动化断点。最终复跑使用工作台内的刷新按钮和明确的详情就绪条件，原请求回执、笔记及监控断言均通过。证据在 `.local/acceptance/03-upgrade-and-recover/desktop-core.10-20261129T124858Z.log`。

官方 Electron 应用窗口的迁移、维护动作与托盘路径仍待现场验收。日用桌面实例未重启。各次故障注入和候选安装在隔离目录执行。

下方保留 `core.9` 的历史复审证据。

## 上一轮复审

引用工单 01、02 的实测结果，并记录本轮候选包、锁定宿主、运行环境、测试目录、Core 实例以及请求/恢复耗时。本轮同时修复 `a984e7b..e92abc2` 复审提出的 7 项 Standards 与 7 项 Spec 缺陷；实现范围、逐项修复与未覆盖项见[完成记录](issues/03-upgrade-and-recover-core.md)。

## 候选与宿主

| 项 | 值 |
| --- | --- |
| 候选包 | `dailyscreen-plugin-0.9.0-core.9.tgz` |
| 文件数 / 大小 | 100 文件 / 1,621,558 B |
| SHA-256 | `F0C01D184093510C66FC85FB2DE6709692FAE6B1217435507F681401E4E78697` |
| 宿主 | DSH `0.2.2-rc.5`（`host-lock.json`；官方 Web CLI 与 Electron 内置宿主） |
| 自动化 Python | `.local/dev-rework/venv` 的 CPython 3.14.6，SQLite 3.50.4 |
| 两端 Profile 解释器（本轮未改） | `~/.dsh/dailyscreen/venv-python-3.15.2`，CPython 3.15.2，SQLite 3.53.4 |
| 回退包 | `dailyscreen-plugin-0.9.0-core.8.tgz`（本轮复审前候选，保留） |

本轮没有向日用 Profile 安装候选包，也没有修改 `host-lock.json`、两端 `cordis.patch.yml` 或 `~/.dsh/dailyscreen` 数据。真实宿主验证使用隔离 Home/Profile 与独立测试数据目录。复审复跑的 29 项维护/协议测试在 CPython 3.15.2 + SQLite 3.53.4 下通过；本轮全量仍使用仓库 venv 的 CPython 3.14.6。

## 复审修复

- **运行记录不再互相覆盖**：宿主与 Core 的所有读—改—写在 `core-runtime.lock` 跨进程锁内完成；新增真实 Python 进程与 Node 进程交叉写入测试，目录主张与维护阶段都能保留。
- **冻结不再留下无主状态**：`freeze` 立即回包并报告待结算数，宿主轮询 `status.pending`；维护记录带发起端，在线发起端独占交班/中止，失联或超租期自动恢复；`abort` 重建后台消费者，停不下来时退出旧进程由宿主重启。
- **坏目标不再反复重试**：目标目录/解释器在启动 Python 前不可用时，宿主登记维护失败并按原版本回退；`source` 优先于 `current`，旧来源使用本端修复包。
- **恢复不再先删当前库**：临时副本 + 摘要核对 + 原子替换/回滚；恢复阶段持久化，复制或替换中断后可续跑；新增写入判据改为数据库快照摘要，非回执写入和不可读库都会阻止自动覆盖。
- **首次迁移与不可变发布**：空库首次迁移中断后不索要备份并继续；同名版本发布在运行记录锁内重新核对，已发布目录不会被后完成候选替换。
- **协议在线清单**：维护状态返回宿主声明的完整协议集合，避免把 `[1, 2]` 误报成 `[2]` 而拒绝仅支持协议 1 的候选。
- **验收改为真实入口**：`migration:verify` 通过官方插件管理器更新一端，走插件自身的候选准备入口，并新增全部原件/行情缓存摘要、旧包 schema 拒绝、卸载首启动端包后另一端继续业务等场景。

## 引用的前序结果

- **工单 01/02**：双 Web 隔离宿主 130 项断言（候选包 `0.9.0-core.7`），证据 `.local/acceptance/01-core-lifecycle/2026-11-29T06-33-11-429Z/`；Core 崩溃后约 446 ms 接回同一继任实例。官方 Electron 内置宿主与隔离浏览器 637 项断言（`0.9.0-core.7`），证据 `.local/acceptance/02-cross-host-business/desktop-core.7-20261129T070831.log`。
- **工单 01 生命周期**：模块 `.local/acceptance/01-core-lifecycle/<run>/` 保留每轮时间戳证据，不覆盖旧轮次。
- 本轮候选只增加运行记录锁、维护归属/恢复与验收脚本变更；工单 01/02 的既有验收路径按 `core:verify` 全量复跑，未发现回归。

## 本轮实测

### 真实隔离 Web 双端（`pnpm run core:verify`）

- 插件：`dailyscreen-plugin@0.9.0-core.9`；宿主 `0.2.2-rc.5` Web CLI。
- 数据目录：`.local/dev-rework/data-core-lifecycle-2026-11-29T11-50-45-289Z`（独立目录 `…-b`）。
- 结果：**130 项断言通过**，13 个场景全部通过；证据 `.local/acceptance/01-core-lifecycle/2026-11-29T11-50-45-289Z/`（`summary.md`、`evidence.json`）。
- Core 实例：初始 `pid 40984 / core-75ab5f15e596fa0a`；崩溃后 `pid 6524 / core-769d46f396aa12e8`；结束后无残留进程。
- 恢复耗时：Core 崩溃 → 双端接到同一继任实例 **517 ms**。
- 跨端请求：`core-verify-a-3cf9c6db`（A 写入、B 读回）与 `core-verify-b-3cf9c6db`（B 写入、A 读回）。

### 进程级维护切换（`tests/maintenance-switch.test.ts`）

真实 Python Core、两个版本目录（同一份代码分别准备为 `test-run-a` 与 `test-run-b`）：

- 冻结 → 备份 → 交班 → 候选发布连接记录在约 4.3 s 内完成（含候选准备与启动）。
- 冻结后已受理工作通过 `status.pending` 归零确认后再备份；已提交请求在冻结期间按原 `requestId` 重放。
- 切换后按原 `requestId` `before-switch` 读回切换前回执，并提交 `after-switch`；`core-runtime.json` 保留两个版本、`maintenance.phase=resumed`、备份目录与恢复接单边界（回执数 ≥ 1）。
- 删除首启动端插件包副本并强杀当前 Core 后，客户端按运行记录从 `versions/test-run-b` 重启并继续办理业务。
- 新增交班后目标目录缺失场景：宿主先登记 `failed`（`stage=handover`），再按原版本启动并恢复 `rolled-back`，之后继续写入。

### 旧包迁移与真实宿主维护切换（`pnpm run migration:verify`）

用日用旧包 `0.8.0-native.28`（只读复制安装目录）和日用数据目录的一致 SQLite 副本（schema 25，720 条回执、7 个导入批次、121 次监控运行、18 个协作会话、7 个导入原件、2 个行情缓存文件），在隔离 Home/Profile 的真实 Web 宿主中完成（**14 项场景全部通过**）：

- 旧受管 worker 持锁：新端 `runtime.legacyLock=true`；显式重试后得到可操作的 `core-locked` 原因。停用旧端后旧 worker 退出，锁按规定释放。
- 候选接入原目录：迁移前备份为 schema 25、721 条回执（旧端在副本里新增 1 条 smoke.echo）；迁移后 schema 28，回执/批次/监控运行/协作会话与全部 7 个导入原件、2 个行情缓存文件的摘要保持一致。按旧库原 `requestId`（`collaboration.reference.fix`）读回回执 HTTP 200。
- 旧包自己的 Python 代码打开当前 schema：以 `storage-unavailable` 明确拒绝，退出码 1，数据库摘要不变。
- 真实宿主 Core 冻结后由发起端中止：**22 ms** 恢复业务，阶段 `rolled-back`。
- 两端连到同一 Core `core-04615141e5b5df9b / pid 35928`。
- 一端通过官方插件管理器更新到 `0.9.0-core.9-b`，插件准备入口在 `<数据目录>/versions/0.9.0-core.9-b/` 发布完整目录，摘要 `0eed2b0260f47330a6c60428d23087f3c138ab7b3fcbce4ab87c44a0c5429a57`。
- 真实宿主维护切换到 `0.9.0-core.9-b`：**971 ms** 完成，`maintenance.phase=resumed`、备份可用；自检阶段已捕获，7 个导入原件与 2 个行情缓存的摘要保持不变；另一兼容端重连到目标版本并仍按原 `requestId` 读回回执。
- 卸载首启动端插件包后，另一端仍使用原 Core 和版本目录继续提交。
- 迁移就绪（含候选启动与迁移）**8,960 ms**；验收结束两端退出后 Core 按空闲规则收尾。

证据：`.local/acceptance/03-upgrade-and-recover/2026-11-29T11-52-24-849Z/`（`evidence.json`、`summary.md`）。脚本只读日用旧包与 `~/.dsh/dailyscreen`，所有写入在 `.local/dev-migration-03/`。

### 中断与恢复（`python/tests/test_maintenance.py`、`python/tests/test_upgrade_recovery.py`、`tests/runtime-record.test.ts`）

- 冻结后未交班就异常退出：原版本重启，阶段记为 `rolled-back`，当前版本不变，业务继续。
- 候选自检失败：`maintenance.phase=failed`，记录 `stage=self-check` 与备份位置；原版本重启在确认数据库快照与备份一致后恢复匹配备份，切换前回执仍可读。
- 备份后出现新回执或协作连接登记：原版本拒绝自动恢复，进程以 `maintenance-failed` 退出，消息包含差异与备份位置，数据库保留新写入。
- 当前库被删除/读不到：拒绝自动恢复而不是按 0 条回执放行。
- 恢复复制失败：当前库和 WAL 保持原样，不先删除；恢复阶段写进维护记录后，从同一份备份续跑。
- `abort`：冻结后结算未完成或备份失败时取消切换，恢复业务写入并记 `rolled-back`；后台消费者原地重建，无法全部停止时退出旧进程由宿主重启。
- 发起端断开后自动恢复；另一端在发起端在线时中止被拒绝。
- 首次迁移在建库前后中断均可继续，不索要从未存在的备份。
- 成功笔记、回执与导入原件：新版返回成功后再杀进程，冷启动仍能读回笔记正文、原回执、批次与 `imports/<hash>.src` 原件。
- 自检不改变业务库字节；维护模式不清理上传暂存，启动收尾推迟到恢复接单边界落盘、`Core.begin_business()` 之后。

## 测试与构建

| 检查 | 结果 |
| --- | --- |
| `pnpm run typecheck` | 通过 |
| `pnpm run build` | 通过（`dist/index.js`、`dist/client.js`，`0.9.0-core.9`） |
| `pnpm run pack:plugin` | 通过（100 文件，包内容核对通过） |
| Node 全量 | **351 项通过**（新增跨语言锁、并发同名候选、坏目标回退、旧来源回退） |
| Python 全量 | **565 项通过**（新增首次迁移续跑、恢复阶段续跑、快照判据、冻结握手不写库、维护归属/自动恢复、冻结快速回包、后台消费者恢复） |
| `pnpm run core:verify` | **130 项断言通过** |
| `pnpm run migration:verify` | **14 项场景通过** |

## 产物与清理

- 候选包：`.local/pkgs/dailyscreen-plugin-0.9.0-core.9.tgz`（当前版本，按规则保留）。
- 证据：`.local/acceptance/01-core-lifecycle/2026-11-29T11-50-45-289Z/`（共享 Core 回归）与 `.local/acceptance/03-upgrade-and-recover/2026-11-29T11-52-24-849Z/`（旧包迁移、真实更新、卸载与维护切换）。
- 本轮一次性调试脚本从 `.local/tmp/` 移除；`core:verify`、`migration:verify` 的隔离 Home、Profile、浏览器资料目录与测试数据目录由脚本收尾。
- 临时 Profile 配置未改动，无需复原；如需回退，使用 `.local/pkgs` 中的 `0.9.0-core.8` 包并按[候选包回退](../../docs/testing-and-recovery.md#候选包回退与恢复验收)取匹配数据副本。

## 仍缺的实测

- **官方 Electron 窗口**内的旧包迁移、真实插件更新/卸载与窗口内维护切换（Web 真实宿主已由 `migration:verify` 覆盖）：旧 worker 持锁停用提示、两端停用后接入原目录、切换后另一窗口重连与回执读回。
- 固定时钟与行情样本只用于测试目录的现场核对。
- 其他旧库历史组合（不同 schema 起点、缺少导入原件或缓存）未逐一枚举。

上述项在工单 03 记录为待人工补验；候选包变更影响既有结论时只补测受影响路径。

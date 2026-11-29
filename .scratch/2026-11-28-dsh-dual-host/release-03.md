# 工单 03 发布记录（2026-11-29）

引用工单 01、02 的实测结果，并记录本轮候选包、锁定宿主、运行环境、测试目录、Core 实例以及请求/恢复耗时。工单 03 的实现范围与未覆盖项见[完成记录](issues/03-upgrade-and-recover-core.md#完成记录2026-11-29)。

## 候选与宿主

| 项 | 值 |
| --- | --- |
| 候选包 | `dailyscreen-plugin-0.9.0-core.8.tgz` |
| 文件数 / 大小 | 100 文件 / 1,611,027 B |
| SHA-256 | `05CBA177E1F4B4BA491FEF615BB8076DF19C57A63EABAACC54C470159CE9A9DF` |
| 宿主 | DSH `0.2.2-rc.5`（`host-lock.json`；官方 Web CLI 与 Electron 内置宿主） |
| 自动化 Python | `.local/dev-rework/venv` 的 CPython 3.14.6，SQLite 3.50.4 |
| 两端 Profile 解释器（本轮未改） | `~/.dsh/dailyscreen/venv-python-3.15.2`，CPython 3.15.2，SQLite 3.53.4 |
| 回退包 | `dailyscreen-plugin-0.9.0-core.7.tgz`（工单 02 最终候选，保留） |

本轮没有向日用 Profile 安装候选包，也没有修改 `host-lock.json`、两端 `cordis.patch.yml` 或 `~/.dsh/dailyscreen` 数据。真实宿主验证使用隔离 Home/Profile 与独立测试数据目录。

## 引用的前序结果

- **工单 01/02**：双 Web 隔离宿主 130 项断言（候选包 `0.9.0-core.7`），证据 `.local/acceptance/01-core-lifecycle/2026-11-29T06-33-11-429Z/`；Core 崩溃后约 446 ms 接回同一继任实例。官方 Electron 内置宿主与隔离浏览器 637 项断言（`0.9.0-core.7`），证据 `.local/acceptance/02-cross-host-business/desktop-core.7-20261129T070831.log`。
- **工单 01 生命周期**：模块 `.local/acceptance/01-core-lifecycle/<run>/` 保留每轮时间戳证据，不覆盖旧轮次。
- 本轮候选只增加运行版本、握手协商、维护切换与迁移；工单 01/02 的既有验收路径按 `core:verify` 全量复跑，未发现回归。

## 本轮实测

### 真实隔离 Web 双端（`pnpm run core:verify`）

- 插件：`dailyscreen-plugin@0.9.0-core.8`；宿主 `0.2.2-rc.5` Web CLI。
- 数据目录：`.local/dev-rework/data-core-lifecycle-2026-11-29T08-35-08-335Z`（独立目录 `…-b`）。
- 结果：**130 项断言通过**，13 个场景全部通过；证据 `.local/acceptance/01-core-lifecycle/2026-11-29T08-35-08-335Z/`（`summary.md`、`evidence.json`）。
- Core 实例：初始 `pid 42816 / core-764958961f4c86c0`；崩溃后 `pid 12860 / core-ae25d1d2d8f30378`；结束后无残留进程。
- 恢复耗时：Core 崩溃 → 双端接到同一继任实例 **503 ms**。
- 跨端请求：`core-verify-a-9e2dcbe0`（A 写入、B 读回）与 `core-verify-b-9e2dcbe0`（B 写入、A 读回）。
- 首次启动会创建 `versions/0.9.0-core.8/`、迁移前备份与 `core-runtime.json`；回归场景在各自数据目录中核对记录与锁。

### 进程级维护切换（`tests/maintenance-switch.test.ts`）

真实 Python Core、两个版本目录（同一份代码分别准备为 `test-run-a` 与 `test-run-b`）：

- 冻结 → 备份 → 交班 → 候选发布连接记录：从冻结到候选发布连接记录约 **0.65 s**（同一用例日志时间戳）；冻结后已受理工作在同一次调用内结算，已提交请求在冻结期间按原 `requestId` 重放。
- 切换后按原 `requestId` `before-switch` 读回切换前回执，并提交 `after-switch`；`core-runtime.json` 保留两个版本、`maintenance.phase=resumed`、备份目录与恢复接单边界（回执数 ≥ 1）。
- 删除首启动端插件包副本并强杀当前 Core 后，客户端按运行记录从 `versions/test-run-b` 重启并继续办理业务。
- 整个用例（两次候选准备、启动、切换、回执读回、包移除后重启）约 **4.4 s**。

### 中断与恢复（`python/tests/test_maintenance.py`）

- 冻结后未交班就异常退出：原版本重启，阶段记为 `rolled-back`，当前版本不变，业务继续。
- 候选自检失败：`maintenance.phase=failed`，记录 `stage=self-check` 与备份位置；原版本重启在确认回执数未变后恢复匹配备份，切换前回执仍可读。
- 备份后出现新回执：原版本拒绝自动恢复，进程以 `maintenance-failed` 退出，消息包含新回执数与备份位置，数据库保留新写入。
- `abort`：冻结后结算未完成或备份失败时取消切换，恢复业务写入并记 `rolled-back`；自动行情与监控在下一次 Core 启动恢复。
- 成功笔记、回执与导入原件：新版返回成功后再杀进程，冷启动仍能读回笔记正文、原回执、批次与 `imports/<hash>.src` 原件。
- 自检不改变业务库字节；维护模式不清理上传暂存，启动收尾推迟到恢复接单边界落盘、`Core.begin_business()` 之后。

## 测试与构建

| 检查 | 结果 |
| --- | --- |
| `pnpm run typecheck` | 通过 |
| `pnpm run build` | 通过（`dist/index.js`、`dist/client.js`，`0.9.0-core.8`） |
| `pnpm run pack:plugin` | 通过（100 文件，包内容核对通过） |
| Node 全量 | **345 项通过**（新增运行版本目录 8、维护切换 3、协议/能力 4） |
| Python 全量 | **548 项通过**（新增维护 9、协商 4，协议一致性扩充） |
| `pnpm run core:verify` | **130 项断言通过** |

## 产物与清理

- 候选包：`.local/pkgs/dailyscreen-plugin-0.9.0-core.8.tgz`（当前版本，按规则保留）。
- 证据：`.local/acceptance/01-core-lifecycle/2026-11-29T08-35-08-335Z/`。
- 本轮一次性调试脚本从 `.local/tmp/` 移除；`core:verify` 的隔离 Home、Profile、浏览器资料目录与临时数据目录由脚本收尾。
- 临时 Profile 配置未改动，无需复原；如需回退，使用 `.local/pkgs` 中的 `0.9.0-core.7` 包并按[候选包回退](../../docs/testing-and-recovery.md#候选包回退与恢复验收)取匹配数据副本。

## 仍缺的实测

- 现行受管 stdio 包（`0.8.0-native.28`，协议 1）与旧库副本在真实 Web 和官方 Electron 各完成一次迁移：旧 worker 持锁停用提示、两端停用后接入原目录、数据库/原件/缓存/既有回执/监控/会话历史核对。
- 真实窗口内的维护切换与兼容端重连（冻结提示、备份位置、自检期间无原件清理和行情/监控写入、阶段与失败原因可查）。
- 首启动端真实宿主插件包更新/卸载后另一窗口继续业务。
- 真实旧软件打开当前库的 schema 兼容检查与固定时钟/行情样本只用于测试目录的现场核对。

上述项在工单 03 记录为待人工补验；候选包变更影响既有结论时只补测受影响路径。

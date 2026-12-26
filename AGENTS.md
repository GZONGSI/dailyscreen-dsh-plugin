## 项目原则

- 本项目是 DailyScreen Lite 的个人轻量插件化改造。保持实现简单，绝不进行过度工程化或过度安全防御。
- 基于 DSH Web 公共插件能力开发，同时适配官方 Electron 桌面端（验收版本见 `host-lock.json`）；通用会话、模型和执行交给宿主，插件只保留必要的领域能力、工作台和业务状态。
- 优先使用 DSH 公共扩展接口，避免修改宿主源码；界面围绕用户任务，用清楚的语言说明结果和下一步。
- 从 Lite 按需提取业务代码与测试并记录来源；独立管理数据和运行环境，不直接依赖原项目的运行时或数据库。
- 保证关键业务事实和写入可靠；按实际需求选择依赖与架构，不预设照搬完整应用。
- 按改动影响范围选择回归测试和双端验收，默认只验证受影响的关键流程。
- 开发与验收默认复用现有 DSH 实例。只有测试确有必要且影响难以控制或判断时，才隔离所需的环境。
- 验收与排查不得强杀日用桌面端：`Stop-Process -Force`、`taskkill /T /F` 会连宿主和写崩溃报告的主进程一起结束，强杀渲染进程也会让界面报“渲染进程已退出”。需要重启时用应用内入口，故障注入用隔离实例，边界见[不强杀日用桌面实例](docs/testing-and-recovery.md#不强杀日用桌面实例)。
- 业务测试优先用真实数据。可复用 Lite 留存的原件或导出的业务样本，用独立测试数据目录回放副本。需要精确构造边界条件，或缺少合适的真实样本时，可用合成数据或夹具。
- 提交按 Agent 会话归并：一轮对话任务结束至多一个提交，不把多轮改动压成一个提交，也不拆成过细的提交。提交说明使用 `<类型>: <修改内容>`，类型优先 `fix`、`feat`、`refactor`、`docs`、`chore`、`test`，例如 `fix: 修复大盘分析历史记录丢失`。

架构与技术选型见 `docs/architecture.md`；涉及模块职责、依赖或宿主接入时先读。

排查 DSH 启动、运行或插件冲突时，按 `docs/testing-and-recovery.md` 核对归因，并检索官方 GitHub Discussions、Issues 中的同版本问题。

## 回归测试与双端验收

- 只改文档或说明时核对内容、链接和命令。局部逻辑改动运行相关 Node 或 Python 用例，按需补类型检查和构建。
- 改动影响多个模块、变更共享契约、准备发布候选包或难以判断影响范围时，运行 `pnpm run test:all` 做**全量回归**。
- 涉及宿主接入或工作台交互时，在 Web 与官方桌面端分别验证受影响的流程，使用独立测试数据。插件有改动时先运行一次 `pnpm run pack:plugin`，两端使用同一份候选包。按下表选择**双端验收**命令，专项已覆盖的流程无需再跑快验。

| 改动范围 | 双端验收命令 |
| --- | --- |
| 宿主加载、导入、归类、观察、笔记的基本链路 | `pnpm run verify:smoke` |
| 归类、观察、笔记等页面交互和异常恢复 | `pnpm run verify:workbench` |
| 三榜、业务统计、研究成果 | `pnpm run verify:stats` |

涉及原生窗口、guest 或会话时，另用官方 Electron 实际窗口核对。启停、共享 Core、升级恢复、问财等按[测试分层说明](docs/testing-and-recovery.md#按改动选择回归范围)选择专项。全量回归与双端验收分开运行，同一组隔离 Profile 一次只跑一轮验收。交付时说明已验证的范围和仍未覆盖的相关风险。

## 工单与验收材料

- `.scratch/<日期>-<主题>/` 只保留需求、设计、决策、工单和原型。工单放在 `issues/`，原型放在 `prototypes/`。
- 一次性脚本、调试文件、中间截图和临时日志放在 `.local/tmp/<日期>-<任务>/`，任务结束时清理。
- 必要的验收证据和复核所需的脚本放在 `.local/acceptance/<工单或验收轮次>/`。值得长期复用的回归测试纳入项目正式测试目录。
- 工单记录验收结论和必要的证据链接。移动或清理材料时同步更新并核对文档链接、复现命令和脚本依赖。创建、保留和清理产物按 [`.local` 治理规则](docs/local-artifacts.md) 执行。

## Agent skills

### Issue tracker

Issues are tracked as local Markdown files. See `docs/agents/issue-tracker.md`.

### Triage labels

Use the default triage labels. See `docs/agents/triage-labels.md`.

### Domain docs

This is a single-context repository. See `docs/agents/domain.md`.

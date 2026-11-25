# DSH 开发预设验证交接（归档）

日期：2026-11-10。接收方：DSH Creator 会话中的开发 Agent。

本文保存 `0.2.2-rc.1` 上一次性预设验证的原始任务范围。实际结果见[验证记录](result.md)，现行开发入口见[开发与验收](../../docs/development.md)。

本次任务是验证 DSH 能否作为本项目的开发入口，并生成、验证一个轻量自定义开发预设。交付配置候选和真实验证记录；不以本任务替代 DailyScreen 的开发工单。

## 1. 工作区与现状

- 仓库：`D:\Program Files\Dailyscreen\dailyscreen-dsh-plugin`。
- 已有基线提交：`b3a5952`，包含架构、研究裁决、测试恢复约定和 8 张工单；接手时先检查当前 Git 状态，保留其后的修改。
- 目前没有 DailyScreen 应用代码、构建脚本或运行验证结果。不能假称已运行不存在的应用测试。
- 官方目标：[DeepSeek Harness `dsh-v0.2.2-rc.1`](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.2.2-rc.1)。先核对当前实例实际版本，版本不同则记录差异，按实际公开接口验证，不自动升级。
- 本文编写时仅核对文档与官方配置；尚未创建配置包、安装预设或改变本机 DSH。

先读 [AGENTS.md](../../AGENTS.md)，再读[架构](../../docs/architecture.md)、[测试与恢复](../../docs/testing-and-recovery.md)、[首轮规格](../2026-11-10-first-release/spec.md)与[工单总览](../2026-11-10-first-release/ticket-plan.md)。术语与计算证据裁剪按仓库已有术语表、ADR 执行。

## 2. 本次允许推进的范围

1. 只读核对当前宿主、Profile、Home、工作区、预设及可用工具。
2. 在本仓库工作区创建本次验证所需的少量文件、配置候选和结果记录，集中放在 `.scratch/2026-11-10-dsh-dev-preset-validation/`。
3. 在用户明确指定的验证实例中安装一个新的开发预设包，验证新会话行为；PTC 按后文作为可选项。

安装前明确实际目标 Home/Profile。若当前是日用实例且未被指定为本次安装目标，先完成只读核对及配置候选，报告需要切换的验证目标；不要因为 Creator 默认针对当前 Profile 安装，就直接在那里执行安装。宿主要求的审批继续按其原有机制处理。

保留现有模型、权限、默认新任务预设、官方预设和其他插件配置。只新增本次独立预设；不改宿主源码、不创建全局工具注册或第二套执行系统，不自动提交或推送代码。此任务不启动 01–08 业务工单、不将任何业务票标为完成。

## 3. 已核对的官方机制

| 事项 | 接手时采用的口径 |
| --- | --- |
| Creator 身份 | 官方预设 id 是 `cordis`；它已包含 Standard 的主要编辑、终端与任务能力，并增加 Cordis 检查及插件开发 Skills |
| 自定义预设 | 通过独立 bundle 的补丁声明新预设；UI 的配置查看器是只读，不能把粘贴 YAML 当作已保存 |
| 配置更新 | 完整 `plugins` 列表是受版本约束的组合，不会自动继承上游后续修改；使用当前实例的真实定义作为基础 |
| 新旧会话 | 原会话保留已使用的预设组合，修改后使用新会话验证 |
| Native/PTC | 同一作用域只选择一个执行器；PTC 通过程序调用工具，不替代项目 Python Core，也不保证总是更省 token |
| 安装作用域 | Creator 的 `plugin_manager` 面向当前 Profile，安装可能影响该 Profile 的其他会话 |

依据：[预设注册与版本](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/preset/agent-preset-registry/README.md)、[官方 Creator 定义](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/bundle/web-app/presets/cordis.patch.yml)、[执行器选择](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/core/tools/README.md#select-an-executor)、[Creator 开发流程](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/preset/agent-preset/skills/cordis-plugin-development/SKILL.md)。这些是核查起点，当前实例的实际检查结果优先。

## 4. 执行顺序与通过条件

### A. 核对环境与 Creator 基础能力

输出当前工作区、实际 DSH 版本、Profile/Home、当前预设以及可用检查工具；只报告必要路径与能力，不输出凭据。确认工作区就是本仓库，阅读现有约定并概括首轮范围与 8 张工单。

通过实际工具完成最小检查：读取一个项目文档、搜索一处内容、读取 Git 状态，在本次验证目录写入并读回一个小文件，再执行一条无副作用的版本/环境命令。记录命令或工具、实际结果及失败原因；这只是开发能力验证，不是 DailyScreen 业务测试。

加载当前实例发现的 `cordis-plugin-development`、`editing-cordis-compositions` 等所需 Skills，检查预设与工具的真实注册。Codex 中安装的 Skills/插件不等于 DSH 已可用；需要什么就验证什么，不为此任务搬入整套工具市场。

**完成条件：** 能证明当前 Creator 会话确实具有工作区读写、命令执行和 Cordis 检查能力；能力缺失或权限拒绝如实记录，不以角色名称推断已经支持。

### B. 生成一个自定义开发预设

主预设使用独立 id `dailyscreen-dev`、声明行 id `preset-dailyscreen-dev`，显示名称可用“DailyScreen 开发”。以当前实例实际 Creator 定义为基础，保留其正常代码开发能力、Cordis 检查工具和所需开发 Skills，默认使用 Native 工具执行。

项目流程继续读取现有 AGENTS、架构和工单；只增加必要的项目说明，不把所有文档复制成一大段系统提示。保持现有分组/隔离规则，Host 的共享注册表与服务留在 Host；不要把多个预设的列表直接拼接成重复工具、服务或执行器。

通过实际检查取得预设定义和所需模块的配置/文档；按 DSH 的配置 bundle 方式在工作区生成候选。优先使用 `cordis_inspect_list`、定向 `cordis_inspect_query` 与当前宿主发现的 Skills，具体参数遵循实际工具 Schema。Desktop 包内的 `app.asar` 资料用宿主文件读取工具查看，不用普通 shell 猜路径读取。

安装目标已明确且获授权后，使用官方 `plugin_manager` 的配置包安装流程。按安装结果区分已应用、待重启及失败；不要手工改用户 Profile manifest/补丁或运行替代安装链。安装产生的权限请求按实际需要处理，不把 Full access 当作 Creator/PTC 的固有属性。

**完成条件：** 配置候选可检查；安装后预设声明实际激活，界面能选择新的独立预设，原有预设及默认选择保持原状。若当前目标不适合安装，交付候选和明确未验证项，不宣称此步骤通过。

### C. 在新会话中验证

使用新的 `dailyscreen-dev` 会话，重复 A 中的同一组最小检查，并验证 Cordis 检查及必要 Skills 仍可见。可以由用户新建并选择预设，也可使用已核对的公开会话能力；不要将原 Creator 会话里的工具当成新预设的证据。

记录真实工具结果及新会话的预设身份。若需要用户操作新会话，把下面的验证消息交给用户即可，不另起一轮架构访谈。

> 请按本交接的 C 段核对预设身份、读取项目文档、搜索、在验证目录写入并读回小文件、执行环境命令、检查 Cordis 工具与所需 Skills。复用 A 的探针，不开始业务工单；逐项报告实际通过和未通过内容。

**完成条件：** 新预设的实际会话通过同一组探针，能回溯安装目标和结果；无需增加一套与 Creator 相同的重复测试。

### D. 可选验证 PTC 变体

主预设通过后，如本次继续评估 PTC，再增加独立 id `dailyscreen-dev-ptc`。复用主预设能力，按当前宿主公开契约选择 PTC 执行器和所需 runtime，保留需要的 Creator 检查/开发工具；不要在同一作用域同时注册 Native 与 PTC 执行器，也不改宿主全局执行器。

在新会话通过 `run_code` 和实际生成的 SDK 执行同一组探针，再做一次多文档读取/筛选的小任务，观察结果、调用过程及错误定位是否更适合本项目。依赖调用顺序执行，只有独立读取才考虑并发；不预先宣称性能或 token 收益。若入口中看不到内置 PTC，先核对当前版本及 Coding Tools 显示设置，不直接认定 runtime 缺失或修改全局设置。

**完成条件：** 有真实 PTC 工具调用结果及与主预设的比较；未执行则明确标为未验证，不影响主预设的已有结论。最终推荐一个日常开发入口即可，不为本次增加多套长期维护的预设。参照[官方 PTC 契约](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/core/tool-executor-ptc/README.md)及[预设选择说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/client/ui-agent-preset/README.md)。

## 5. 验证对象与恢复

开发会话负责编辑仓库；将来加载 DailyScreen 的被测 DSH 使用独立运行根与配置。预设作用域不能替代进程和数据隔离，测试插件也不能默认安装到承载开发会话的实例。

本次只验证开发预设，不需要启动新的 Desktop、注册系统协议、安装 DailyScreen 或测试真实行情/问财。确需启动新实例时，先落实[隔离规则](../../docs/testing-and-recovery.md#需要隔离时的启动边界)，尤其 Desktop 的 `userData`、实例锁及 `dsh://` 关联。

记录本次 bundle 的真实名称、版本及所在 Profile。需要撤销时，先切回内置预设并保留验证记录，再通过官方管理入口禁用/移除本次新增 bundle；不批量恢复或清空整个 Profile。若宿主已无法启动，按[宿主外部恢复手册](../../docs/testing-and-recovery.md#出问题时怎样恢复)处理。

遇到异常时，用同版本干净环境及官方 Discussions/Issues 核对插件、宿主回归和环境归因。收集原始错误及相关链接；上游建议先在隔离环境验证，保留日用环境。

## 6. 最终交回的内容

在本次验证目录留一份简短结果记录，最后回复用户：

1. 实际版本、工作区、Profile/Home，以及生成的配置包与预设身份。
2. Creator、自定义 Native、可选 PTC 各自“通过／失败／未验证”的项目及证据。
3. 改了什么、装到哪里，其他配置是否保持原状，以及撤销本次 bundle 的实际入口。
4. 推荐的开发预设和仍需处理的问题；说明这次是否只交付了候选。

结果记录与配置候选应当可复查。安装成功、配置合法或模型口头自报能力，都不能单独作为会话行为通过的依据。不要因为完成本次预设验证就自动开始或关闭业务工单。

## 当时给 DSH 的启动消息

原验证从选择本仓库为工作区、新建 Creator 会话开始。启动消息如下。

```text
请读取本次预设验证交接，按其中“本次任务”接手。
先核对当前宿主和工作区，完成 Creator 最小能力验证，再生成一个 dailyscreen-dev 开发预设。
只有安装目标明确时才安装，并用新会话验证；PTC 作为可选项，不要先铺开多套预设。
遵循既有隔离、恢复与测试复用约定，不改日用配置或自动推进业务工单。
交回真实验证结果、配置候选/安装目标及撤销方式，不需要重新讨论已确认的业务架构。
```

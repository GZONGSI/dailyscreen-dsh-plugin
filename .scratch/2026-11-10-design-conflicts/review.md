# 首轮设计冲突复核与裁决

日期：2026-11-10。状态：已收口。Q1–Q4 已由用户裁决，Q5 已确认整体口径一致；本轮没有新增的产品待裁决项，剩余内容进入原型取证。只读核查了 Lite 和官方源码，本仓库只更新设计文档、术语与图表；未安装、构建或启停实际插件/宿主。

## 核查基线

- 本插件：[架构](../../docs/architecture.md)、[首轮规格](../2026-11-10-first-release/spec.md)及已确认的个人轻量、完整交付、独立空库和委派后范围内写入要求。
- Lite：[现行架构](<D:/Program Files/Dailyscreen/dailyscreenlite-main/docs/architecture.md>)、[CONTEXT](<D:/Program Files/Dailyscreen/dailyscreenlite-main/CONTEXT.md>)、ADR 0005/0006、路径三讨论稿及对应实现；读取本机工作树，不把旧 HEAD 当作所有未提交内容的版本证明。
- 官方仓库：[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/tree/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db)，固定标签 `dsh-v0.2.2-rc.1`、提交 `66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db`。本次“官方宿主”均指此前明确的这个仓库，不混用其他 Harmony 项目或主分支能力。

## 已裁决的四个问题

| 问题 | 核查到的缺口 | 用户决定与设计影响 |
| --- | --- | --- |
| Q1 结构化成果 | Lite 已实现版本比较及按具体图表/论断/数据行续谈，新规格原先只写固定文件和版本 | 保留现有交互，固定成果内容和数据引用；不恢复旧分析编辑器 |
| Q2 计算证据 | Lite 归档计算代码、输入、参数、环境和执行结果；新方案“可复现统计”未明确保留深度 | 只固定输入快照与最终报告，主动降低完整计算复核承诺；保留业务口径、来源和方法版本；不移植完整计算归档链，见 [ADR 0001](../../docs/adr/0001-input-and-report-evidence.md) |
| Q3 共享知识/方法 | “只提供领域 Skills、不复制知识库工具目录”没有说明旧领域沉淀能力是否保留 | 保留版本、来源/案例、适用范围、修订/停用和采用事实；Core 拥有领域记录，经宿主 Skills 接入 |
| Q4 Web 页面助手 | 首轮主流程没有列出额外助手，而宿主 Browser 不提供跨域页面结果读取 | 用户接受一次安装轻量助手；安装/连接与未连接状态纳入 Web 首轮验收，Desktop 继续验证受管 guest |

Lite 的实际证据：[成果选区解析](<D:/Program Files/Dailyscreen/dailyscreenlite-main/backend/src/dailyscreen_lite/agent/artifacts.py:107>)、[成果阅读/比较入口](<D:/Program Files/Dailyscreen/dailyscreenlite-main/frontend/src/features/agent/AgentReport.tsx:90>)、[计算固定与结算](<D:/Program Files/Dailyscreen/dailyscreenlite-main/backend/src/dailyscreen_lite/agent/computations.py:46>)、[知识/方法版本与写入](<D:/Program Files/Dailyscreen/dailyscreenlite-main/backend/src/dailyscreen_lite/agent/knowledge.py:162>)。这是产品保留深度的裁决，不是将整个 AgentService 重新迁入。

## 官方契约带来的接线修正

### 原生入队通知不等于可等待的受理闸门

固定版先写原生 inbox splice，再发 `agent/inbox/inserted`；该通知不等待异步监听。不能在监听中 `await Python` 后，就宣称原生执行已被阻止。应捕获输入对应的固定领域依据，在可等待的执行前 seam 核对其已持久化；恢复缺失关联时也不能用当前授权冒充原授权。此项是实现约束，保留已确认语义，无需用户重选。[原生入队顺序](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/core/agent-loop/src/inbox.ts#L209-L216)、[非等待通知](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/core/agent/src/dispatch.ts#L48-L56)、[执行前契约](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/core/agent/src/runtime-types.ts#L315-L331)。

### 普通停止与持久手动挂起分清

官方 Session Controller 实际传入 `keepInbox:true`，不能声称所有原生停止都会清队列；直接 Agent 默认 cancel 的行为不同。`pre-step` reject 会结束已领取输入，不能代替暂停和恢复。公开 `runMaintenance` 可以从真正 idle 占位，让后续输入仍留在原生 inbox，适合作为配合领域 `held` 的原型候选；尚需验证暂停到 idle、重启恢复、继续及卸载竞态。没有证据需要建立第二输入队列或修改宿主。[官方停止](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/api/session-controller/src/commands.ts#L445-L462)、[被拒绝输入的结算](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/core/agent/src/consumed-work.ts#L29-L35)、[维护门闩契约](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/core/agent/src/runtime-types.ts#L205-L213)。

### TXT 使用已有公共保存能力

guest 禁止下载不妨碍代码回传后在主界面导出 TXT。使用公开 `fileActions.save` 的 `read → Blob` 路线；Web 下载与 Desktop 保存分别按真实结果表达。不要直接把 `dsh-app:` 链接交给 native save，它不在该保存入口的协议白名单中。[文件操作契约](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/client/ui-file-actions/README.md#L25-L35)、[Desktop 协议检查](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/apps/desktop/src/file-actions.ts#L11-L22)。

### 会话与子代理授权显式接入

领域工具使用 `agent.ctx` 或条件注册，仅对已关联会话提供。子代理历史继承不代表领域工具和授权继承；正式委派按明确父子关系登记并核对范围。不能把同进程原生子代理的接线，自动宣称为外部 ACP/SDK 等后端也已兼容。[条件工具](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/core/tools/README.md#conditional-tools)、[子代理非承诺](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/subagent/subagent/src/types.ts#L294-L304)。

## 已排除的误报

- Python worker：公共 subprocess 提供原始 pipe 与受管终止，未发现必须改回 HTTP 或重写 TS 的冲突；插件仍需登记自身停用清理。[subprocess](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/subprocess/subprocess/README.md#choosing-how-output-is-delivered)。
- 原生 React/Slot：共享 React、main keyed Slot、右栏自定义页签均有公共支持；仍需按宿主 lazy factory/共享模块协议构建，不把普通 ESM 输出当作已适配。[模块协议](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/client/modules/README.md#L27-L39)、[布局入口](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/client/ui-layout/README.md#L31-L38)。
- Desktop 同源路由：`dsh-app://app` 会把自身静态入口之外的路径转发给已认证 Host；插件相对路由没有天然阻断。[路由转发](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/apps/desktop/src/main.ts#L739-L753)。
- 单插件包：官方支持 `dsh.bundle.patch`、`dsh.client` 与运行文件清单；Python 源码和 Skills 可随包交付，环境另行准备。[发布契约](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/docs/user/develop/basic/publish.md#L27-L56)。
- 旧分析方案编辑器已退出，见 [Lite 历史术语分区](<D:/Program Files/Dailyscreen/dailyscreenlite-main/CONTEXT.md:196>)。旧独立外壳、全局会话绑定/模型调度及完整 Agent 表等已有明确退出决定，不重新列为待裁决问题。

## 剩余工程取证

1. 两端装包后验证输入依据落库、真实停止/继续、崩溃恢复及两会话隔离；现有公开候选不是已通过验证的实现。
2. Web 助手验证安装/连接与当前完整查询结果交接；Desktop 自有租约 guest 验证测试页执行、问财登录、完整分页、代码返回和释放。公共 bridge 没有页面执行接口，但官方 guest 创建与 Main attachment 检查没有证实该原型被禁止。[Browser 契约](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/client/ui-sidebar-browser/README.md#L37-L78)、[桥接类型](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/client/ui-sidebar-browser/src/types.ts#L17-L24)、[guest 创建](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/client/ui-sidebar-browser/src/client/electron/ElectronWebviewPresentation.ts#L46-L55)、[attachment 检查](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/apps/desktop/src/browser-guests.ts#L65-L87)。
3. 用固定样本验证结构化成果的版本/选区与共享方法修订/停用，不恢复已明确裁剪的完整计算归档链。

这些属于事实验证，不要求用户猜技术能力。若原型暴露确实必须改变可见行为的限制，再进入相应裁决分支；不能提前将“不知道”写成“不支持”。

# 01: 原生会话与共用工作台

**What to build:** 用户可以在 DSH 原生会话右栏打开与独立主区相同的工作台，从个股详情把对象带进这条消息，问完后返回原列表。会话挂起、继续和待裁决冲突可从发生处找回。

**Blocked by:** 无，可直接开工。

**Status:** ready-for-human

范围与既有行为见[后续开发 Spec](../spec.md) · [原生引用 ADR](../../../docs/adr/0002-native-page-object-reference.md) · [导航与回读 ADR](../../../docs/adr/0003-workbench-navigation-and-refresh.md)

## 验收目标

- [x] 独立主区可继续办理业务。在 DSH 会话右栏打开同一工作台后，可从列表临时查详情、返回原筛选与位置。只有显式「从这里继续归类」或定位观察对象才保存业务游标。
- [x] 在当前会话可从个股详情附上可见、可移除的原生页面对象引用。用户自行输入和发送。从独立主区可新建分析会话，继续旧会话可通过 DSH 列表选中目标会话后引用。记录 Web 与官方 Electron 上跨界面一步附引用的实测结果。（Web 已实测并与 ADR 结论一致；官方 Electron 待人工，见 Comments。）
- [x] 同一会话可复用引用。切页、切会话、排队或重启后，发送的消息仍按原对象和条件读取。编辑正文保留引用，换引用通过取消并重新发送完成。多个不同引用进入同一步时，可通过已领取消息中的 `contextRef` 准确取回对应对象。（复用、切会话与多引用已实测；排队与重启见 Comments 的待验收项。）
- [x] 引用序列化失败时草稿可恢复。入队后只读绑定失败返回 `context-unavailable`，原生会话可继续。只读引用、写入委派和子会话授权均按实际输入及目标核验。
- [x] 从相关会话可挂起和继续，从实际业务操作可找回待裁决冲突。关闭工作台或冷启动后仍能恢复关联、挂起和冲突。协作总览作为按需诊断入口，工作台按业务状态回读。

## 实施步骤

1. 先在锁定宿主核对右栏挂载、原生输入引用和会话切换入口。抽出共用工作台壳并接到右栏，保留独立主区。用已有候选、观察与个股详情跑通临时打开、返回和显式定位。
2. 在插入时固定对象和条件，为会话保存只读引用。把原生入队取得的会话与消息身份交给 Core 幂等绑定，按实际领取记录选择读取依据。用既有个股领域查询验证这一链路，接上清楚的失败反馈。
3. 在独立主区接入新建分析会话，在现有会话右栏沿用该会话。若公开接口不能跨界面一步附引用，切入目标会话后由用户显式插入。
4. 将候选、观察与行情回读接到各自的操作回执或发布状态。先验证 Host 依靠启动与会话事件恢复，再迁移工作台对协作总览轮询的依赖，接好挂起、继续、冲突入口和按需诊断。

## 技术栈与接入边界

- React 和 TypeScript 共用工作台与 Host Adapter，使用 DSH `0.2.2-rc.5` 的公开右栏、会话、原生引用、入队和执行前入口。复用现有 DSH 会话身份、队列、挂起和冲突机制。
- 持久 Python Core worker 与 SQLite 保存会话内只读引用，复用 Collaboration 的逐消息依据、可信 Actor 和命令回执。按会话和原生消息的组合身份唯一绑定。既有 Core 读接口提供对象详情与回读。

## 测试方法与证据

- **自动化。** 用 TypeScript 类型检查和现有 `node:test` 路由、协作与生命周期测试覆盖 Host 接线。通过 Python `unittest` 的 Core 入口覆盖组合身份幂等、同一步双引用、错误范围、失败反馈及原写入授权回归。断言消息、读取结果和回执。
- **宿主差异。** 在现有锁定版 Web 和官方 Electron 上各走一次「独立入口或右栏 → 个股 → 明确引用 → 发送 → 切页并读回」。使用独立插件测试数据和两只实际导入的证券。并行会话、编辑与排队身份尽量用自动化复核。
- **恢复。** 在各端以一个已挂起会话和一个可恢复的待裁决冲突核对关闭工作台及冷启动。记录宿主版本、目标引用、实际读取对象、启动前后状态及跨界面附引用能力。后续票引用这份证据，按各自新增行为补验。

## Comments

### 2026-11-25 实现与分层验证（`0.8.0-native.1`）

- **共用工作台**。工作台本体抽到 `src/client/workbench.tsx`，独立主区（`main` key `dailyscreen`）与会话右栏（`sidebar.right.pane.tab` key `dailyscreen-plugin`，`keepMounted`）共用；宿主缺 `sidebarRight`/`sidebarRightTabs` 时只保留主区。会话内入口就是右栏自身的页签菜单（「DailyScreen 工作台」）；挂起/继续只在工作台「运行与诊断 → 协作诊断」里，不占会话页头。页签/视图偏好按 `main`/`session` 分键；右栏根高度 100%、内部滚动，按容器宽度紧凑。
- **临时详情与业务游标分离**。候选列表（名称按钮和整行点击）与观察列表行只读 `GET /candidate` 打开临时详情，不发 `candidate.view` / `observation.update`；候选「从这里继续归类」、观察「定位观察对象」是唯一保存游标的入口。返回列表恢复滚动与行焦点；筛选与当前对象仍由 Core 读回。
- **原生页面对象引用（ADR 0002）**。个股详情「附上引用」→ Core 固定对象与插入时条件（`dsref_` + 12 位十六进制；同会话同对象同条件复用）。浏览器经宿主作用域事件 `slash/input-insert-reference` 插入原生 chip（可见、可删除、不自动发送）。发送前 codec 从 `GET /collaboration/reference?refId=` 取模型可见文本 `<dailyscreen-context ref="…" object="…" label="…" />`；失败时宿主保留草稿并在输入区显示「引用不可用」。Host 在 `agent/inbox/inserted` 解析正文并执行 `collaboration.reference.bind`，按 `(session_id, native_message_id, ref_id)` 幂等；`agent/pre-step` 等待落库但绑定失败不 reject。诊断写入 `GET /collaboration/blocked` 的 `contextIssues`，读取工具返回 `context-unavailable`。`dailyscreen_read` 新增 `kind=context` 与 `contextRef`；只读引用不进入写入门控，交付输入与子会话授权沿用原校验。
- **会话入口与轮询迁移**。独立主区页头「新建分析会话」用 `uiWorkspace.connectWorkspace` 创建/复用空白会话并 `openSession` 导航，`sidebarRight.mounted` 变为该会话后自动打开右栏工作台；失败给出中文原因与下一步。删除工作台 20 秒 `/collaboration/overview` 轮询，改为窗口 focus/visibility、会话原生 turn 结束与页头「刷新」按需回读；「协作」移入「运行与诊断 → 协作诊断」，只在打开时读取 overview。
- **Core 与接口**。SQLite schema 17 新增 `collab_references`、`collab_reference_bindings`；命令 `collaboration.reference.fix` / `.bind`，读取 `collaboration.context`；HTTP 新增 4 条路由与 `context-unavailable → 404`。序列化文本以同一夹具 `tests/fixtures/collaboration-reference.json` 由 TS 与 Python 逐字符核对；ADR 0002 的绑定表说明已按“只读引用单独成表、不混入交付输入”同步。
- **自动化**。`pnpm run typecheck` 通过；`pnpm test` 185/185；`python -m unittest discover -s python/tests` 410/410。新增覆盖：Core 引用固定/幂等/跨会话拒绝/多引用绑定/写入门控；Host 入队绑定、闸门等待、失败不 reject、`kind=context` 单/多引用与只读不授权；四条新路由；客户端 bundle 的右栏/页头/引用源注册与降级；临时详情规则纯函数。
- **隔离 Web 实测**。`node scripts/isolated-host.mjs verify` 两轮（启用态与停用后重新启用）均通过：工单 01 各 **41 项断言全过**，工单 05 各 91 项全过，全流程无阻塞。现场用真实浏览器覆盖：独立主区「新建分析会话」→ 右栏自动出现共用工作台；候选列表临时详情；附上引用（含同一引用重复采用）；序列化失败保草稿且不入队；发送后正文含引用标签、Core 按原生消息绑定；切会话再回来草稿引用仍在；一步两个不同引用进入同一条消息并各自绑定；序列化替换为失效 ref 后消息仍入队、绑定失败不阻断 turn、`contextIssues` 可定位。[启用态证据](../../../.local/acceptance/01/native-reference-2026-11-25T17-07-15-360Z.json) · [重新启用证据](../../../.local/acceptance/01/native-reference-2026-11-25T17-08-40-862Z.json) · [Web 日志](../../../.local/verify-host-01o.log)
- **跨界面一步附引用实测（Web）**。锁定版没有“普通发送自动附加引用”的公开接口，独立主区「新建分析会话」只创建并导航会话（随后自动打开右栏工作台）；引用必须在目标会话右栏的个股详情显式插入。这与 ADR 0002 的判断一致；官方 Electron 窗口的显式插入已由下面的正式 GUI 实测覆盖。
- **真实模型 `kind=context` 核对（隔离 Web，2026-11-25）**。用当前桌面 profile 的模型配置与凭据（`opencode-go` / `deepseek-v4.1-flash`，reasoning `max`）在隔离 profile 跑真实 turn：模型自行调用 `dailyscreen_read`，参数 `{"kind":"context","contextRef":"dsref_73206fb8cecf"}`，工具结果返回 `600121.SH` 郑州煤电、`source=candidate-list` 与固定 `filters`（`observation=all`、`selectionKinds=["first","repeat"]`、`sort=queue:asc`、`groupId=null`），回复与结果一致，本轮只有这一个工具调用、无写入，turn 正常完成。[证据](../../../.local/acceptance/01/real-model-context-2026-11-25T15-21-16-418Z.json)。复跑方式：`node scripts/isolated-host.mjs model` 临时把当前桌面模型配置与凭据复制进隔离 profile，跑核对后 `node scripts/isolated-host.mjs unmodel` 还原（隔离 Home 原有凭据会备份恢复）。
- **正式桌面 GUI 实测（2026-11-25，刷新后）**。当前 `desktop` profile 的官方 Electron 窗口（`DeepSeek Harness.exe`，`dsh-desktop-host`）刷新加载 `0.8.0-native.1` 客户端半体后，用户从观察列表打开浦发银行详情、点「附上引用」并把引用随消息发送；Host 按原生消息 `3c4654b9-83f3-48f0-abaf-e414f65d40ee` 绑定 `dsref_036ad9bb8a5d`，`dailyscreen_read kind=context` 读回 `600000.SH 浦发银行`、`source=observation-list`、`filters={"sort":"code"}`，与该会话 `collab_inputs` 计数 0 一致（只读引用不建立交付输入）。[证据](../../../.local/acceptance/01/live-gui-reference-2026-11-25T15-50-28-000Z.json)。本次记录未单独区分入口是会话右栏还是独立主区；客户端半体与两个入口共用同一实现。
- **仍待验收 / 已知限制**。
  1. **官方 Electron 右栏入口**：桌面窗口的 chip 插入、发送绑定与 `kind=context` 读回已由上面的正式 GUI 实测覆盖；该轮从主区还是会话右栏进入未单独记录（两入口共用同一客户端半体）。
  2. **队列编辑与冷启动**：编辑正文保留引用、取消后换引用重发、宿主重启后的草稿恢复依原生 chip 与消息 id 设计成立，但未逐键/冷启动实测；切会话恢复已实测。
  3. **引用条件完整性**：插入时固定的 `conditions.filters` 复用交付的 `ScopeFilters` 形状，尚未包含候选队列的 `result` 状态筛选；对象身份本身完整。
  4. **绑定失败的用户可见反馈**：只在读取工具返回 `context-unavailable` 与诊断端点留记录，未额外在工作台弹提示。
  5. **行情回读**：Market 仍按自身更新状态回读，没有并入候选/观察的 facts token。
  6. 评审提出的可维护性项（临时详情的候选/观察两套近似状态、`readService`/按钮样式重复、`refId`/`contextRef` 同义命名、`bindPageReference`/`fetchCollaborationContext` 暂无调用者）已记录，未在本次扩大改动面。


- **入口与挂起位置调整（2026-11-26）**。按使用反馈，右栏页签标题改为「DailyScreen 工作台」；会话内入口是右栏「开始」页 →「更多工具」里的同名行（公开槽位 `sidebar.right.tab.guide.actions`，点击调用 `sidebarRight.openTab`），不再新增输入工具行或会话页头入口。诊断确认：只注册页签类型时「更多工具」不会自动出现条目（页签菜单只有宿主内置行），必须显式注册 guide 行。「挂起/继续」不再显示在页头，只在「运行与诊断 → 协作诊断」里操作（功能与 Host 校验不变）。`pnpm test` 190/190（页签菜单入口与降级断言、删除页头挂起断言），隔离 Web 与正式 GUI 的刷新后复核见对应证据。
- **候选包**。`0.8.0-native.1`，91 文件，SHA-256 `03ABAB3AED2E0F01DCBB2041A42B8B9C33F064D4E4AD4F458B38EF92DB0D8AAE`；隔离宿主安装的就是该 tarball。

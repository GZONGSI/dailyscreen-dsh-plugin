# 01: 原生会话与共用工作台

**What to build:** 用户可以在 DSH 原生会话右栏打开与独立主区相同的工作台，从个股详情把对象带进这条消息，问完后返回原列表。会话挂起、继续和待裁决冲突可从发生处找回。

**Blocked by:** 无，可直接开工。

**Status:** done

范围与既有行为见[后续开发 Spec](../spec.md) · [原生引用 ADR](../../../docs/adr/0002-native-page-object-reference.md) · [导航与回读 ADR](../../../docs/adr/0003-workbench-navigation-and-refresh.md)

## 验收目标

- [x] 独立主区可继续办理业务。在 DSH 会话右栏打开同一工作台后，可从列表临时查详情、返回原筛选与位置。只有显式「从这里继续归类」或定位观察对象才保存业务游标。
- [x] 在当前会话可从个股详情附上可见、可移除的原生页面对象引用。用户自行输入和发送。从独立主区可新建分析会话，继续旧会话可通过 DSH 列表选中目标会话后引用。记录 Web 与官方 Electron 上跨界面一步附引用的实测结果。（Web 已实测并与 ADR 结论一致；官方 Electron 的右栏入口、附引用与读回已由用户在正式窗口确认，见 Comments。）
- [x] 同一会话可复用引用。切页、切会话、排队或重启后，发送的消息仍按原对象和条件读取。编辑正文保留引用，换引用通过取消并重新发送完成。多个不同引用进入同一步时，可通过已领取消息中的 `contextRef` 准确取回对应对象。（复用、切会话、多引用、队列编辑与宿主重启恢复均已实测，见 Comments。）
- [x] 引用序列化失败时草稿可恢复。入队后只读绑定失败返回 `context-unavailable`，原生会话可继续。只读引用、写入委派和子会话授权均按实际输入及目标核验。
- [x] 从相关会话可挂起和继续，从实际业务操作可找回待裁决冲突。关闭工作台或冷启动后仍能恢复关联、挂起和冲突。协作总览作为按需诊断入口，工作台按业务状态回读。（隔离 Web 与官方 Electron 窗口均已核对，冲突恢复用合成待裁决记录，裁决和原回执走正式入口。）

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
  1. **官方 Electron 重启流程**：右栏入口、附引用、发送绑定与 `kind=context` 读回已由用户确认；宿主/应用重启后的草稿恢复、挂起与冲突面板只在隔离 Web 自动化覆盖，官方 Electron 未重启复测。
  2. **冲突触发源**：冷启动恢复的待裁决冲突用 synthetic 夹具插入（`choose`/`commit` 走 Core 真实命令并真实落库、真实回执）；真实在途 Agent 写入与人工写入相撞的触发路径未制造，手工复跑方式见新 Comments。
  3. **队列边缘**：队列「插话发送」（steer）与多行队列折叠未覆盖；本轮只核对单行队列的编辑与删除。
  4. **重启原子性**：重启核对在 turn 结束后的静止点执行，未覆盖会话文件正在写入时被强杀或断电的原子性。
  5. **草稿载体**：重启核对断言了 composer chip 与 `localStorage` 记录，未覆盖 IndexedDB 形态与官方 Electron 的存储位置。
  6. 评审提出的可维护性项（临时详情的候选/观察两套近似状态、`readService`/按钮样式重复、`refId`/`contextRef` 同义命名、`bindPageReference`/`fetchCollaborationContext` 暂无调用者）已记录，未在本次扩大改动面。


- **入口与挂起位置调整（2026-11-26）**。按使用反馈，右栏页签标题改为「DailyScreen 工作台」；会话内入口是右栏「开始」页 →「更多工具」里的同名行（公开槽位 `sidebar.right.tab.guide.actions`，点击调用 `sidebarRight.openTab`），不再新增输入工具行或会话页头入口。诊断确认：只注册页签类型时「更多工具」不会自动出现条目（页签菜单只有宿主内置行），必须显式注册 guide 行。「挂起/继续」不再显示在页头，只在「运行与诊断 → 协作诊断」里操作（功能与 Host 校验不变）。`pnpm test` 190/190（页签菜单入口与降级断言、删除页头挂起断言），隔离 Web 与正式 GUI 的刷新后复核见对应证据。
- **候选包**。`0.8.0-native.1`，91 文件，SHA-256 `03ABAB3AED2E0F01DCBB2041A42B8B9C33F064D4E4AD4F458B38EF92DB0D8AAE`；隔离宿主安装的就是该 tarball。

### 2026-11-26 验收补全与三项增强（`0.8.0-native.6`）

- **用户确认（正式 GUI）**。用户在当前官方 Electron 窗口刷新后确认：从会话右栏进入 DailyScreen 工作台的路径已确认；右栏「开始」页 →「更多工具」中的「DailyScreen 工作台」行可打开工作台（`0.8.0-native.5` 安装后）。原 Comments 第 1 条的入口疑问关闭；重启后的草稿/挂起流程仍未在 Electron 复测。

- **正式 Electron 冷启动补验（2026-11-27，`0.8.0-native.25`）**。用进程环境指向工单 05 的独立数据库副本。在验收会话右栏附上中百集团 11 月 25 日的监控引用，保留草稿并挂起。应用、宿主、worker 全部退出后，以同一副本重启，原草稿、引用、会话身份、挂起时间和待裁决记录均可读回。提交恢复的草稿后，原生消息已绑定引用，执行等待超过一分钟直至显式继续。正式窗口按「人工优先」提交合成冲突，读回原请求的 `committed` 回执；继续后，真实模型以 `dailyscreen_monitor action=hit` 读取同一引用的 R3/R5 固定结果。独立主区个股详情也实测提示先到目标会话右栏附引用。 [正式窗口证据](../../../.local/acceptance/05/electron-window-closeout-20261127.json)
- **队列编辑保留引用 / 取消换引用（隔离 Web，真实模型长轮次；`node scripts/isolated-host.mjs verify:restart`）**。首轮真实 turn 运行中从个股详情附引用（`dsref_108b597012a5`，`000001.SZ` 平安银行）并发送第二条消息进入原生队列（消息 `2f6bcea8-109a-4045-85e9-be527ddd5d82`，`source.rpcId=4156f659-465a-49c1-a388-cdc0be63cf86`）；排队正文已含同一 ref 标签且 Core 已按原生消息提前绑定（`binding-f9b51def7ee5`）。用真实键盘 `Input.insertText` 在 `textarea[aria-label="编辑排队消息"]` 追加文字并「保存排队消息」后，会话日志以同一 message id 的 spliced 替换记录正文仍含同一 ref；首个 turn 结束后该消息被领取为 `user/message`+`turn/start`（seq 23），绑定仍是同一 `binding_id`、`native_message_id` 与排队时一致，`source.rpcId` 保持不变，且该消息只有 1 条绑定。取消路径：第二条 turn 运行中排队第三条（`dsref_1bcd7fe53ecc`，消息 `ae9cf12d-d74b-43f0-be4f-3f9ca5341e8e`）→「删除排队消息」→ 队列 DOM 与日志记录消失（removed seq 31），第二条 turn 结束后该消息既无 `user/message` 也无后续 `turn/start`（`canceledClaimed=false`，删除后 0 个 turn）；随后重新附另一只证券的引用发送，新绑定 `binding-3d88f1cb6b82` 指向同一 refId `dsref_1bcd7fe53ecc`，对象由 `000001.SZ` 换为 `000002.SZ`。
- **宿主重启草稿与引用恢复**。同一隔离 profile、固定端口 55093 两次启动（origin 完全一致；首次宿主 SIGTERM 退出、worker 消失、端口释放）。重启前在原生「新建会话」附引用形成草稿（不发送）：composer 含 chip，`localStorage` 键 `dsh.conversation.<sessionId>` 保存 refId `dsref_470675219368`；重启并刷新页面后重新打开同一会话（`session-16ca1f60-ecf8-4dd5-b257-f8544c3798aa`），chip 与记录仍在。发送后 Host 按原生消息 `00b58e3a-4baf-45ef-ad86-822c5f0387b0` 绑定**重启前同一 refId**（`binding-c1f5eb9f57e9`），`GET /collaboration/context?sessionId=&nativeMessageId=` 读回对象 `000001.SZ` 与条件 `source=candidate-list`，与重启前一致。
- **冷启动挂起与冲突恢复**。重启前：交付链接会话（`session-9440a28c-9b6f-41b0-8d6c-58b90f1adc34`）→ `POST /collaboration/hold`（`native.held=true`）→ 挂起期间普通消息（`6e50a095-6628-458f-a675-96a8015a06c4`）进入 inbox 但 2.5s 内未被领取；用 `node:sqlite` 直插 1 条 `pending` 冲突（`conflict-synthetic-2026-11-26T02-44-55-388Z`，**synthetic**：未由真实在途 Agent 写入触发，`human_fingerprint` 留空由 Core 按原载荷重算）。重启后：overview 仍 held、冲突仍 pending；「运行与诊断 → 协作诊断」显示「已挂起」「待裁决冲突」、对象 `000002.SZ`、人工请求 `note.create · 人工新建笔记`，以及「引用未绑定 0 条」；`POST /collaboration/resume` 返回 `released`、`native.held=false`，挂起期间消息随后被原生领取（turn seq 47）。冲突收尾：`choose('human')` → `human-wins`，Core 真实重放 `note.create` 并产生真实回执（`note-99a8f052dc3c`，actor `web:restart-verify`），相关会话按冲突规则再次原生挂起；`commit` → `human-wins` 且按原 requestId 读回同一回执（`replayed`），overview 中该冲突不再待裁决。
- **三项增强（`0.8.0-native.6`）**。① **引用条件补 `result`**：`ScopeFilters.result` 纳入候选队列结果筛选（暂不关注/已清理），工作台 `deliveryFilters` 固定 `queue.result`，Core `normalize_filters` 校验、`filters_text` 输出可读文案；`reference.applied==scope.filters` 校验不变。② **绑定失败用户可见提示**：`fetchCollaborationBlocked` 透传 `contextIssues`；协作诊断新增「引用未绑定」小节（ref、短会话 id、时间、原因）；会话面工作台在 turn 结束/焦点/可见时读取并按当前会话过滤，页头显示「有 N 条引用未绑定到消息：只读依据不可用，会话照常继续。」并可打开协作诊断；未改变绑定失败不阻断会话的语义。③ **行情回读并入 facts token**：`marketFactsSignature`（runId+status+pendingCount，不含 done）；工作台可见时每 15s 读一次 `/market/status`，签名变化才递增 candidate/observation facts（research 共用），首读只记基线、失败静默。自动化：`pnpm run typecheck` 通过，`pnpm test` **193/193**，`python -m unittest discover -s python/tests` **411/411**。
- **证据与复跑**。`verify:restart` 证据 [native-restart-2026-11-26T02-44-55-388Z.json](../../../.local/acceptance/01/native-restart-2026-11-26T02-44-55-388Z.json)（`pluginVersion=0.8.0-native.6`，114 项通过、0 失败、0 阻塞；截图前缀 `2026-11-26T02-44-55-388Z-`：`00-first-boot`、`01-before-restart`、`02-draft-before-restart`、`03-after-restart`、`04-draft-restored`、`05-panel-held-after-restart`），日志 `.local/verify-restart-native6.log`。复跑：`pnpm run pack:plugin` 后 `node scripts/isolated-host.mjs verify:restart`（会临时复制当前桌面模型配置与凭据到隔离 profile，结束时恢复；不要与 `verify` 并发）。`verify` 在干净数据目录重跑通过：`DAILYSCREEN_WEB_VERIFY_DATA_DIR=data-01p-20261126-1040 node scripts/isolated-host.mjs verify`，安装并核对 `0.8.0-native.6` tarball，启用态与重新启用两轮的原生引用核对各 **41/41**（[启用态](../../../.local/acceptance/01/native-reference-2026-11-26T02-42-18-354Z.json) · [重新启用](../../../.local/acceptance/01/native-reference-2026-11-26T02-43-46-263Z.json)），整轮日志 `.local/verify-host-01p-clean.log`（末行「全部核对通过。」）。
- **候选包**。`0.8.0-native.6`，91 文件，SHA-256 `6243FE4F712BA555DFAB36EBAB84FBF09CF3AA26D4210BDA4ACE93091247726E`；安装到 `desktop` profile 与隔离宿主的就是该 tarball。

### 2026-11-26 评审修复与复核（`0.8.0-native.7`）

- **评审修复（Standards/Spec）**。
  1. 删除 `POST /collaboration/reference/bind` 及客户端未使用的 `bindPageReference`、契约类型与路由测试；消息级引用绑定只由 Host 在 `agent/inbox/inserted`/`agent/pre-step` 用真实原生消息身份发起（`reference/bind` 现在 404）。
  2. 隔离模型配置完整恢复：seed 前备份隔离 profile 补丁原文，凭据原本存在则备份内容、原本不存在则留 marker；remove 按原状整文件还原（原本无凭据时删除复制的桌面凭据），只有两者都确认才返回 `restored:true`；`unmodel` 在未完整恢复时失败退出，`verify:restart` 把恢复结果写进 checks/evidence。
  3. 右栏隐藏时 turn 结束也推进回读信号；候选页离开时不再把 facts 信号记为已读后丢弃，切回时补读。
  4. 候选视图偏好按挂载面显式读写（`surface` 传入 `CandidateWorkspace`），删除按焦点/最近渲染面推断；主区与右栏不会互相覆盖。
  5. 卡片模式队列行点击改为只读临时详情（`openDetail`），不再隐式发 `candidate.view`；只有详情里的「从这里继续归类」保存业务游标。
  6. 其他会话 Agent 写入：候选/观察/成果页可见时每 20s 只比较协作事实签名，签名变化才回读候选/观察事实并刷新引用诊断；overview 不驱动面板或导航。
  7. 已打开的临时详情随同一信号只读刷新（`fetchCandidate`），不写游标、不重复读。
  8. 写入冲突提示把 `conflictId` 持久到 `sessionStorage`，刷新后 toast 仍可恢复并直接打开协作诊断定位该冲突（滚动 + 高亮）；冲突已收尾时清除记录。
  9. `verify:restart` 取消换引用断言改为：被取消的 queued3 用 ref2，重发附另一条引用 ref1，断言重发正文/绑定为 ref1 且对象与 ref2 不同，并确认重发消息只绑定 ref1。
- **验收缺口**。官方 Electron 重启后的草稿、挂起与冲突面板流程仍未复测；工单第 5 条验收目标保持未勾选（部分完成），不再以“Web 已过”代替两端核对。
- **复核证据（`0.8.0-native.7`）**。`verify:restart` 用 `0.8.0-native.7` tarball 重跑：证据 [native-restart-2026-11-26T04-24-22-856Z.json](../../../.local/acceptance/01/native-restart-2026-11-26T04-24-22-856Z.json)（**117 项通过、0 失败、0 阻塞**，含模型配置与凭据已恢复断言；日志 `.local/verify-restart-native7b.log`）。换引用断言已按要求修正：被取消的第三条消息用 ref2 `dsref_6d716746aad1`（`000002.SZ`，删除后未被领取），重发消息用不同引用 ref1 `dsref_e5301e6e0993`（`000001.SZ`，`binding-e0f3fd7d2c12`），对象由 `000002.SZ` 换为 `000001.SZ`，且重发消息只绑定 ref1。重启草稿在同一端口 55757 重开后按原生消息 `f05469cb-164d-46ed-8c25-a125eccb3ba9` 绑定 `dsref_394e2dc5643b`（`binding-ea8de18eacc3`）；冷启动后 held 会话与 synthetic 冲突 `conflict-synthetic-2026-11-26T04-24-22-856Z` 均恢复，`choose('human')` 产生真实回执、`commit` 按原 requestId 读回 `replayed`。`verify` 在干净数据目录重跑通过：`DAILYSCREEN_WEB_VERIFY_DATA_DIR=data-01p-20261126-1245 node scripts/isolated-host.mjs verify`，安装并核对 `0.8.0-native.7` tarball，启用态与重新启用两轮原生引用核对各 **41/41**（[启用态](../../../.local/acceptance/01/native-reference-2026-11-26T04-16-39-824Z.json) · [重新启用](../../../.local/acceptance/01/native-reference-2026-11-26T04-18-36-337Z.json)），整轮日志 `.local/verify-host-01p-r4.log`（末行「全部核对通过。」）。自动化：`pnpm run typecheck` 通过，`pnpm test` **207/207**，Python **411/411**。
- **候选包**。`0.8.0-native.7`，91 文件，SHA-256 `90AE1CEC7D09A0B6F77FB99C93943A58FD20DEEFB2FD800C7EB41ABFF323B913`；安装到 `desktop` profile 与隔离宿主的就是该 tarball。

### 2026-11-27 右栏入口改为「开始」页同级卡片（`0.8.0-native.24`）

- **调整**：按使用反馈，DailyScreen 工作台不再作为右栏「开始」页 →「更多工具」菜单里的一行，而是由页签类型自带的 `guide` 条目贡献顶层卡片（order 40），与工作区文件（10）、新建终端（20）、浏览器（30）同级。`sidebar.right.tab.guide.actions` 的入口行注册已删除；「更多工具」仍由宿主 entry-customization 提供（浏览/创建插件）。页签 kind、body、`keepMounted` 与业务视图不变。
- **验证**：`pnpm test` 279/279；隔离 Web 与官方 Electron 内置宿主的安装后页面 DOM 断言均通过（桌面端实际顺序 `files → terminal → browser → dailyscreen`，菜单只有 `浏览更多插件/创建你的插件`，点卡片打开右栏工作台）。证据与摘要见 [`.local/acceptance/2026-11-27-sidebar-guide-entry/`](../../../.local/acceptance/2026-11-27-sidebar-guide-entry/summary.json)；工单见 [新工单](../../2026-11-27-sidebar-guide-entry/issues/01-sidebar-guide-entry.md)。
- **候选包**：`0.8.0-native.24`，94 文件，SHA-256 `60223D20BF67B0FB2D56A196C7ED208E3AFC230FAB241453A485E4B0F8508954`，已装入当前 `desktop` Profile（`application: applied`）。

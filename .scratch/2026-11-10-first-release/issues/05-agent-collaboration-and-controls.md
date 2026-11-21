# 05: Agent 业务协作、手动挂起与冲突裁决

**What to build:** 用户在个股详情或候选、观察列表中选择业务对象，确认要交给哪个 DSH 原生 Session，再从原生输入区发送委派。Agent 在该输入采用的范围内读取和写入，工作台与会话都能核对实际提交结果。用户可挂起、显式继续，并在双方操作相撞时决定谁先做。

**Blocked by:** [02 导入、候选归类、观察与笔记](02-import-classify-observe-notes.md)（已完成）

**Status:** ready-for-human

> 2026-11-21，日用 `desktop` Profile 已安装 `0.5.0-collab.8`。`.7` 在官方 Electron 窗口使用独立数据通过了真实模型读写、回执、挂起与继续、观察组保留草稿和候选批量交付。`.8` 的首轮子会话工具修复已通过隔离回归，完整验收留到最终版本。

## 背景与工单关系

- 02 已打通人工操作。[02_3](02_3-candidate-queue-and-classification.md) 提供候选、详情和版本化归类，[02_4](02_4-observation-notes-and-reopen.md) 提供观察关系、笔记和浏览恢复。本票将原生会话接到这些入口，人工与 Agent 走同一套 Core 命令、状态门和业务操作回执。
- DSH 管理 Session、历史、原生队列、模型、审批、执行和子代理创建。Collaboration Module 保存显式关联、每条输入采用的固定依据、手动挂起以及真实写入冲突。TypeScript Adapter 负责宿主接线和可信 Actor，Core 负责领域校验和写入。详见 [架构中的协作语义](../../../docs/architecture.md#4-dsh-接入与协作语义)。
- [06](06-structured-artifacts-and-followup.md) 复用指定 Session 的交付、固定输入关联和范围校验，交付对象扩展到研究输入和成果选区。[07](07-shared-knowledge-and-methods.md) 复用同一会话与输入身份记录知识和方法采用。[08](08-release-coexistence-and-recovery.md) 使用最终包验证组合与恢复，[09](09-lite-frontend-alignment.md) 跟进工作台协作入口的前端对照。

## 实现步骤

1. **先证实宿主接线。** 按 [宿主锁](../../../host-lock.json) 用最小可安装探针验证指定 Session、条件工具注册、原生入队通知与可等待的执行前检查、停止保留 inbox、进入 idle 后的领取控制、重启恢复和原生父子身份。记录观察到的事件顺序和持久化时点。[设计冲突复核](../../2026-11-10-design-conflicts/review.md#官方契约带来的接线修正)中的接口基于较早锁定版；在当前锁定版重新确认。入队通知是异步的，真正的执行前检查必须等固定依据就绪。执行前拒绝会结算已领取的输入。可探测 `runMaintenance` 能否配合持久挂起，在原生 inbox 领取之前生效。遇到偏差按[宿主排障规则](../../../docs/testing-and-recovery.md#排障归因与上游检索)取证并检索同版本上游记录。
2. **贯通对象交付和一次真实写入。** 「交给会话」展示明确的目标 Session 及将交付的证券或列表范围。按当时选中的业务对象与已应用条件生成工作区上下文引用，保存关联后填入目标 Session 草稿。原生发送时将该输入 ID 与固定的对象、引用及授权依据关联。草稿保持原授权，明确委派后才允许范围内写入，宿主既有审批仍生效。两条并行交付按各自 Session ID 落位。
3. **接入已有读写和回执。** 给归类、观察、笔记提供少量条件注册的领域工具及配套 Skills，说明读版本、选动作、读回执、遇到歧义或冲突时如何处理。先定义工具参数 Schema、返回和错误样例。Host 从真实调用填入 Session、输入、工具调用和实际执行者，Core 用固定依据及对象版本校验，让正常范围内的已授权写入直接走 02 的命令。同一请求身份用于提交和未知结果后的回执查询或重试。Agent 写入后工作台刷新事实，浏览位置继续由人工导航维护。
4. **贯通手动挂起与裁决。** 将相关 Session 的持久挂起意图接到原生暂停或停止、领取及显式继续。挂起时保留原生队列中的后续输入并拦住新的领域写入，已经在途的动作按实际回执收尾。人工写入碰到已领取且仍在途的同对象 Agent 写入时，记录待提交的人工请求及相关调用，裁决待定及人工优先收尾期间拦住相关 Agent 对该对象发起的新写入。选择「Agent 优先，继续任务」时撤销这次待提交的人工请求，Agent 按原任务继续。选择「人工优先，暂停任务」时等待相关在途写入结算，按最新事实重新校验并经同一 Core 命令提交人工动作，将相关会话置于手动挂起。分别呈现已选择、收尾中、提交或失败、实际挂起结果。基于 [Lite 冲突实现及来源说明](../../../docs/architecture.md#8-源码复用与实施顺序)复用领域语义，队列和执行生命周期继续由 DSH 管理。
5. **接入正式子代理。** 从实际原生父子关系登记子代理，将权限限定在父输入交付和委派的子集内，适用的领域额度或截止也关联到父输入。子代理调用的回执保留实际执行者。按实际验证的原生接线记录支持范围，外部 ACP/SDK 等后端需各自取证。

## 验收目标

- [ ] **固定范围与可见性。** 分别从个股详情和选定列表向两个并行原生 Session 交付，确认处显示正确的目标与范围。交付后切股或改筛选，原输入仍读到原对象。草稿阶段或只有关联时写入受限，明确委派后范围内可写，范围外请求被拒绝。普通 Session 看不到本插件领域工具，原生聊天照常工作。
- [ ] **输入依据与恢复。** 故意延迟输入依据落库，观察领域执行等待；在依据未能就绪或重开后找不到原关联时，返回可定位的原因并阻止相应领域执行。受理后改变页面或权限设置，已受理输入仍按它自己的固定依据校验。
- [ ] **业务闭环。** 通过已有导入入口取得业务样本，在关联会话执行归类、观察、笔记的代表性写入；核对实际操作者、对象版本、请求身份和提交回执，工作台读到相同事实及原浏览位置。已提交但响应丢失时按原身份读回，重试只产生一次业务效果。
- [ ] **手动挂起。** 在执行期间通过约定的原生控制挂起，提交后续输入并观察它仍留在原生 inbox。刷新与重启后维持挂起，显式继续后原生队列按实际状态继续处理；已取消的当前动作显示宿主实际结算。记录停止到 idle、重开恢复、继续和插件停用时的竞态，旁边无关 Session 可继续。
- [ ] **两种冲突裁决。** 经正式工作台和工具入口，让人工请求与已领取且未结束的同对象 Agent 写入相撞，两端能核对同一冲突。分别验证两种选择、在途结果及人工提交或失败，已提交事实按真实回执保留。另一次实际人工写入使 Agent 已读版本过期，校验返回状态冲突，工作台保存的事实仍可读回。无关对象和无关 Session 照常处理。
- [ ] **正式委派。** 跑一次原生父子委派，子代理能在明确子范围内执行，访问父范围外的对象时被拒绝。核对回执中的实际执行者，也核对未登记的会话即使继承历史仍需显式授权。

## 完成证据

本票维护会话与 Actor 接线、输入依据、工具可见性、手动挂起/继续、冲突收尾和父子范围测试。使用前序真实业务样本和独立测试数据，通过正式入口生成状态。用固定时序控制验证竞态，归类、观察和笔记的领域规则复用 02。用实际安装包在 Web 和官方 Electron 分别核对会话交付、代表性读写、原生控制和恢复，真实模型仅做少量范围内委派核对。记录宿主与插件版本、实际 Session/调用关联、关键事件顺序和回执，标明固定探针、实际宿主与真实模型各自的覆盖。故障注入和需要隔离的恢复按[测试与恢复约定](../../../docs/testing-and-recovery.md)执行，08 再核对最终包组合。

## Comments

### 2026-11-20 实现完成与分层验证

**交付**：插件 `0.5.0-collab.1`（83 文件，最终 SHA-256 `231a1bf9d7526a40b6d6777e7af398dcdb5510359ceda010cc98e0e471395bd8`）。宿主 `0.2.2-rc.5`，Python 3.14.6。

- **Core**（`python/src/dailyscreen_plugin/collaboration/`）：schema v12 五张协作表（会话关联、交付、输入依据、在途写入、冲突）；读取 `collaboration.overview/session/input/conflicts`；命令 `deliver`、`input.bind`、`child.register`、`write.begin`、`write.settle`、`hold`、`resume`、`conflict.choose`、`conflict.commit`。`Core.execute` 对人工领域写入做同对象在途检查，命中时返回 `status:"conflict"`（不写回执、不提交）；越界、挂起、未绑定输入分别拒绝。收尾用同一命令实现重放，并刷新过期版本。
- **Host**（`src/host/collaboration.ts`、`collaboration-hold.ts`、`collaboration-tools.ts`）：`agent/inbox/inserted` 绑定 `dsi_` 标记，`agent/pre-step` 等待依据落库后才放行（失败/超时 `reject` 并留痕）；`cancel(keepInbox)` → `whenIdle` → `runMaintenance` 的持久挂起与显式继续；三个条件注册工具（`dailyscreen_read/decide/note`），身份由真实 agent/callId 填入；`subagent/start` 登记父子范围；关联时用 `agent.ctx.skills.register` 注册随包 Skill。路由 `GET /collaboration/overview`、`/collaboration/session?sessionId=`、`/collaboration/sessions`，`POST /collaboration/{deliver,hold,resume,conflict}`；`/execute` 原样透出 `conflict`。
- **Client**（`src/client/collaboration.tsx` 等）：个股详情、候选批量、观察范围三个「交给会话」入口；目标会话选择与草稿预填（`retain → requestDraftInitialization → openSession`），按 applied/preserved/blocked/unavailable/failed 如实呈现；页头「协作」面板做挂起/继续与冲突两选一，并对人工优先轮询收尾。
- **契约与文档**：`src/contracts/collaboration.ts` 是 wire 真源；草稿正文/token 有跨语言夹具 `tests/fixtures/collaboration-draft.json`（TS 与 Python 双侧断言）；`skills/dailyscreen-collaboration/SKILL.md` 随包分发；`docs/development.md` 增「Agent 协作、手动挂起与冲突裁决（工单 05）」一节，`GLOSSARY.md` 增「固定输入依据」「写入冲突裁决」。
- **Lite 来源**：协作语义参考 Lite `agent/conflicts.py`、`agent/native_control.py`、`agent/context.py`、`agent/native.py` 与原生 bundle/profile 接线。Lite 本机 HEAD `0251153802023fa067bf01bc3c151af2f7185571`，工作树含未提交修改，因此按选取文件的实际 SHA-256 固定参考内容；保留项与差异见 [docs/lite-sources.md](../../../docs/lite-sources.md#协作与原生接线工单-05)。

**验证（分层，如实记账）**

| 层 | 结果 | 证据 |
| --- | --- | --- |
| 固定探针 | `pnpm run typecheck`、`pnpm test` **129 项**、`python -m unittest discover -s python/tests` **323 项**全通过 | Node 含 36 项协作 adapter/route 与 4 项契约夹具；Python 含 57 项 `test_collaboration_*` |
| Host→真实 Core 探针 | 交付→绑定→读写→挂起拦截→继续→子会话范围→人工优先收尾全通过 | `.local/probe/05/integration-host-core.mjs` |
| 实际宿主（隔离 Web） | `isolated-host.mjs verify` 通过；协作断言两轮各 88 条、0 失败 | `.local/acceptance/05/collaboration-*.json`（启用态与重新启用各一份）、`verify-final4.log` |
| 实际宿主（官方 Electron 桌面宿主进程，隔离根） | `desktop:verify` 通过（插件加载、工作台点击、真实调用、停用收尾、协议关联未改写、无残留进程） | `.local/desktop-verify-05e.log` |
| 真实模型 | **未覆盖** | 隔离 profile 无模型凭据，原生 turn 在模型请求处 `MISSING_CREDENTIAL` 失败 |

隔离 Web 上核对到的事实：交付发送→输入依据落库 21ms；`resume` 返回到挂起消息被原生领取（`turn/start`）222ms；挂起期间消息进入原生 inbox 后 2.5s 内无 `turn/start`；未关联会话的普通消息不产生 input；重放同 requestId 返回同一 delivery、换内容 409 `request-conflict`；协作面板列出已关联会话与挂起历史。

**验收目标逐条状态**

- 固定范围与可见性：**部分通过**。两处入口交付到不同原生 Session、范围/引用/token 读回一致、未关联会话不受影响已验证；「普通 Session 看不到领域工具」只到条件注册的单测层，缺真实模型侧证据。
- 输入依据与恢复：**部分通过**。真实原生发送后 input 与 nativeMessageId 对齐、`pre-step` 等待已实现；「故意延迟落库」与重启后缺失关联只在单测覆盖。
- 业务闭环：**未通过（缺真实模型）**。工具读写走 02 的同一 Core 命令已由 Core/Node 测试覆盖，但没有真实模型在会话里调用 `dailyscreen_decide/note` 的端到端回执。
- 手动挂起：**部分通过**。真实宿主上 `hold`/`resume`、队列不领取与继续后领取已核对；「重启后维持挂起」与「插件停用时竞态」只有单测；原生 UI 没有可见的排队提示。
- 两种冲突裁决：**未通过（缺真实模型）**。Core 的两种裁决、`agent-still-writing`、按最新事实重新校验并经同一命令提交均有单测与 Host→Core 探针；真实宿主没有制造出在途 Agent 写入，面板只核到空状态与未知 id 404。
- 正式委派：**未通过（缺真实模型）**。`subagent/start` 登记与子会话范围子集在 Host→Core 探针验证；未跑真实父子委派。

**评审修正（同日，Standards + Spec 两轴）**：收紧了四处语义并补齐可见性。

- 每条输入各自固定依据：普通会话在「本步收到不带 `dsi_` 标记的消息」时清掉旧授权（同一 turn 的工具循环空消息步骤保留，避免多步调用被误杀），工具此后按 `input-missing` 拒绝。
- 子代理只对 `subagent/start` 实际登记的会话放行（不再仅凭父子 header），范围用 `child.register` 返回的 `parentInputId`（父未委派时允许先登记、scope=null、只读；父委派后自动补登记）。Skill 同样只对已关联/已登记会话注册。
- 人工冲突覆盖补齐：`candidate.cleanup` 纳入人工写入检查（按清理池对象展开，最多 500，超出在摘要注明）；`write.begin` 对象上限与工具/范围统一到 500；cleanup 也先过 `write.begin`（挂起/范围/冲突都生效）。
- 固化可见性：`/execute` 的 `status:'conflict'` 由浏览器转成「未提交、已在协作面板登记」的提示并可打开面板（不自动重试）；hold/resume 返回 `native.held/reason` 并如实显示；新增 `GET /collaboration/blocked` 与面板「最近被拦下的执行」；工作台对 `overview` 做 20s 有界轮询，Agent 写入后只回读事实、不推进浏览位置；交付依据补 `selectionKinds`/`observation`。
- 契约分层：路由响应类型全部移进 `src/contracts/collaboration.ts`，Host/Client 不再各造一份；SKILL.md 的分页参数与工具 schema 对齐。

**实现期确认的取舍（不改已确认的产品语义）**
1. `write.begin/settle` 的外层 requestId 必须不同于领域 requestId（`write.begin:<id>`），否则回执撞车；已写进 Host 与 Core 校验。
2. 人工优先在无在途写入时由 `conflict.choose` 直接提交并带回执；有在途时返回 `awaiting-agent`，由工作台轮询 `commit`。会话挂起与原生控制由 Host 按同一份 Core 状态执行。
3. 子会话没有独立 input 行：范围取父输入的 `parentInputId`；`write.begin` 用合成的 `child-<sessionId>` 作为 inputId，Actor 仍带真实父 input 供追溯。
4. `cleanup` 批量动作不做人工冲突裁决（Core 约定），Host 先核对整个待归类池都在固定范围内。
5. 插件热重载后若无 `agent/created` 或协作面板读取，旧关联不会立刻回到内存；下一次交付/创建/面板打开时恢复。

**目标 desktop Profile 原位升级已完成（2026-11-21）**：先安装 `0.5.0-collab.2` 得到 `application: "applied"`，重启后 `include:dailyscreen` active，worker 启动，日用库 schema 11→13，32 条回执/44 个候选及所有既有表行数不变，`integrity_check ok`，主窗口已确认 DailyScreen 入口和「运行准备就绪」。随后安装 `0.5.0-collab.3`（仅客户端草稿预填修复）仍为 `applied`。安装前已备份数据库与 Profile 配置；详情见 [升级记录](../../../.local/acceptance/05/target-profile-install-20261120-222851.md) 与 [草稿预填修复记录](../../../.local/acceptance/05/prefill-fix-20261121.md)。此前 `install_bundle` 被旧 worker 的 cwd 锁住包目录导致 `EPERM`，本版把 worker cwd 改为数据目录后原位升级已通过。

**下一步（留给 08 或独立轮次）**：用真实模型做一次最小范围内委派（读版本 → 归类/观察/笔记各一次 → 读回执）与一次真实冲突裁决；在 Electron 窗口里核对协作面板、交付草稿和挂起；做一次「挂起→重启宿主→继续」；把方法可见性接到模型侧证据。

**草稿预填已在主窗口补验**：首次点击「交给会话」时交付已登记，但客户端报 `无法保留目标会话：Cannot read properties of undefined (reading 'closed')`。根因是 `prefillDeliveryDraft` 把 `ctx.sessions.retain`、`conversation.input.requestDraftInitialization`、`uiWorkspace.openSession` 三个类方法取出后裸调用，丢失 `this`；`retain` 读取 `this.closed` 即抛该错。已在 `0.5.0-collab.3` 中绑定回服务对象，新增客户端 bundle 回归测试（141 项 Node），并在主窗口对同一只 600000.SH 测试候选重新交付：草稿正常出现并填入（`delivery-99d3d63b5c6f`，初始 `draft`，未发送）。`preserved`/`blocked`、协作面板、冲突提示与挂起/继续仍未点。

### 2026-11-20 第二轮评审修复（Standards 6 / Spec 7）

审查范围 `0bae5a0...15f9914`。逐项处理如下；新增测试后全量为 **141 Node / 340 Python**（原 129/323；`.3` 增加客户端草稿预填回归）。

**Standards**

- **裁决后重试身份**：冲突行保存 `human_fingerprint`；同 `requestId` 换 command/actor/payload 返回 `request-conflict`，`agent-wins`/`abandoned` 终态再重试明确拒绝，不能提交已撤销动作；`human-wins` 刷新 `expectedRevision`/`expectedGroups` 后仍按原载荷指纹记回执，原请求重放可读回。
- **子代理父输入**：`collaboration.child.register` 接受显式 `parentInputId`，只接受属于父会话的输入（父本身是子会话时接受其登记的父输入）；不再回退 `latest_input_for_session`，没有显式父输入时只读。
- **传输未知**：Host 领域写入遇传输类错误先按原 requestId 查回执；有回执按 `committed`/`replayed` 返回，没有回执保留 `inflight` 并返回 `write-unknown`，不记 `failed`；Core 启动 `reconcile_writes` 按真实回执收尾。
- **交付重试**：浏览器为每次交付生成并沿用 `requestId`（只有切换目标 Session 才换），避免「已落库但响应丢失」后再次确认产生第二次交付与另一枚草稿标记。
- **Lite 来源**：[docs/lite-sources.md](../../../docs/lite-sources.md#协作与原生接线工单-05) 增「协作与原生接线」，记录 Lite `HEAD`、8 个选取文件的实际 SHA-256（含工作树修改的 `native.py`/`service.py`/`agent.py`/native bundle/profile）、保留项与差异；本票交付段已引用。
- **清理池规则**：`classification.store.cleanup_candidates(conn, import_date)` 成为唯一对象选择规则；新增只读 `candidate.cleanup-pool`，Host 按交付的 `importDate` 取池，其他日期的候选不再挡住按日清理。

**Spec**

- **显式继续竞态**：`HoldController.#apply` 在 `whenIdle` 返回后、建立 maintenance 前复核 state 身份；`release` 后旧流程直接放弃，不再出现「第二次继续找不到占位」。新增 Host 单测。
- **已提交写入重启**：见上面的 `reconcile_writes`；新增「领域命令已提交、未 settle、重启后人工优先仍可收尾」测试，无回执的写入按未提交结算。
- **子代理拿到下一条委派范围**：Host 用 `#activeInputOf` 传父会话**当前执行**输入（父执行 A 时已入队的 B 不会被采用），普通 pre-step 固化输入后补登记；Core 无显式输入时保持只读。
- **批量冲突**：一次人工请求只建一条冲突，保存全部 `objects`/`agentWrites`，`choose`/`commit` 返回 `sessions`；人工优先挂起全部相关会话，`commit` 等全部对象无在途才提交；Agent 优先只释放本冲突建立的占位（其他冲突保持挂起的回归测试）。
- **回执读取范围**：`dailyscreen_read kind=receipt` 先核对固定输入依据、`receipt.actorId` 为当前会话、写行 `inputId` 为本次输入；无活动输入、跨会话、同会话另一条输入都拒绝，归属读不出来时失败关闭。
- **轮询漏变更**：Core `overview` 增 `factsRevision`（回执数 + 最新回执行），client 事实签名纳入它；写入在两次轮询之间提交并结算也能触发回读。
- **新工具调用重试**：`collaboration.write.begin` 注册 identity，只比较 domain requestId/session/input/objects，忽略 `toolCallId`；同一业务请求换新的原生工具调用可读回同一条写入，不同对象/会话/输入仍 `request-conflict`。

**验证**

- `pnpm run typecheck`；`pnpm test` **141/141**；`python -m unittest discover -s python/tests` **340/340**。其中 `.2` 的 140 项与 `.3` 新增的客户端草稿预填 this 绑定测试均通过。
- 隔离 Web 宿主（真实安装包 `0.5.0-collab.2`，83 文件，SHA-256 `9722ec1da571ace4a68034c954258623e9233ad3a3df286b23142ddd39dc8691`）：`isolated-host.mjs verify` 全部通过；协作断言两轮各 **88/0**，停用与重新启用均通过。日志 `.local/acceptance/05/verify-review-fixes-final2.log`，协作证据 `collaboration-2026-11-20T13-13-40-287Z.json`、`collaboration-2026-11-20T13-14-50-423Z.json`。首轮与桌面核对并行时，两条「原生 turn 到达模型请求失败」的时序断言未在窗口内捕获（协作断言仍全过）；单独、干净数据目录重跑后两轮均 88/0。
- 隔离官方桌面宿主进程：`desktop:verify` 通过（同一包；加载、窗口点击、真实调用、导入/候选/观察、停用收尾、无残留进程、`dsh://` 关联未改写）。日志 `.local/acceptance/05/desktop-verify-review-fixes-final.log`。
- Core schema 升到 13；v12 库首次启动自动加列，旧冲突行回退主对象/主写入并有测试。

**仍未覆盖**：`dailyscreen_decide` 的真实模型写入与回执、Skills 模型可见性、真实在途冲突裁决；升级前创建的旧主会话模型工具表未刷新，新主会话路径未单独再交付；Electron 窗口内协作面板、交付草稿 `preserved`/`blocked` 与冲突提示的真实点击；「挂起→重启宿主→继续」；旧版 `0.5.0-collab.1` 写到一半的 human-wins 回执指纹不在自动修正范围（升级前收尾待裁决冲突，或按新请求重来）。

### 2026-11-20 恢复与迁移补验

官方 Web DSH `0.2.2-rc.5`，官方 CLI 安装 `0.5.0-collab.2` 并逐文件核对。包 SHA-256 为 `9722ec1da571ace4a68034c954258623e9233ad3a3df286b23142ddd39dc8691`。隔离 Profile 为 `dailyscreen-05-recovery-20261120`，数据来自已验收的 v12 测试库副本。

| 验证项 | 结果与证据 |
| --- | --- |
| 挂起、重启、停用与重新启用 | **部分通过。** A 的消息在原生 inbox 以 seq 19 入队。完整重启及停用再启用后，Core 仍为 `held`，没有提前领取。显式继续返回 `released`，10 秒内没有新 turn。随后在诊断轮用原生输入区发送新消息，宿主启动 turn，并在 seq 25 领取原来的消息 ID。原消息仍在队列，缺口是显式继续本身没有唤醒它。[恢复报告](../../../.local/acceptance/05-recovery/host-recovery.json) · [唤醒诊断](../../../.local/acceptance/05-recovery/delivery-loss.json) |
| 独立 worker 强杀 | **通过。** 正式命令写入笔记并取得回执，确认在途记录仍为 `inflight` 后强杀本次受管 worker。新 PID 启动后该记录按原回执结算为 `committed`，同证券的后续人工写入成功。[worker 报告](../../../.local/acceptance/05-recovery/worker-recovery.json) |
| 领域响应丢失 | **通过。** 执行真实 Adapter、CoreClient 和 Python worker，故障注入仅丢弃一次已提交的 JSONL 响应并等待超时。Adapter 按原身份查询回执，返回 `replayed`，数据库只保存一条笔记。在实际 Web 工作台打开同一测试库和证券，笔记正文及 API 中的笔记 ID 与回执一致。工具调用由探针驱动。[worker 报告](../../../.local/acceptance/05-recovery/worker-recovery.json) · [工作台读回](../../../.local/acceptance/05-recovery/workbench-readback.json) · [截图](../../../.local/acceptance/05-recovery/recovery-worker-loss-note-readback.png) |
| 交付响应丢失 | **通过。** 从真实 Web 个股详情点击交付，宿主首次返回 200 后在浏览器向提交组件丢弃响应。点「用原 requestId 重试」，两次请求身份、交付 ID 和草稿标记一致，数据库交付数为 0 → 1 → 1。本探针验证登记和重试，原生草稿编辑区与各预填分支仍需单独核对。[交付报告](../../../.local/acceptance/05-recovery/delivery-loss.json) |
| v12 数据迁移 | **通过。** 从 `data-05-final4-20261120-1949` 用 SQLite 备份复制旧测试库，再用旧包的真实 worker 创建一条旧格式冲突。新包 worker 启动后 schema 12 → 13，新增三列，旧冲突按主对象与主写入回退读回。候选、入选与来源、处理历史、观察组与关系、笔记和回执八张表的行数和内容哈希均相同。[迁移报告](../../../.local/acceptance/05-recovery/worker-recovery.json) |
| 两个关联 Session 互相隔离 | **部分通过。** A 挂起且消息保持排队时，B 的原生委派正常绑定固定输入，进入并完成 turn。真实模型工具执行与 A 在冲突中的情形仍待实测。[并行会话报告](../../../.local/acceptance/05-recovery/host-recovery.json) |

仅重启、不停用插件的独立复跑也得到相同结果。保留该隔离 Profile 和测试数据，供修复后通过同一原生入口复验。[仅重启复跑](../../../.local/acceptance/05-recovery/host-restart-only.json)

锁定版 `runMaintenance` 创建占位时将唤醒标记初始化为 false，结束时只有该占位收到过唤醒才调用原生 driver。当前 DailyScreen 的 `resume` 释放占位，冷恢复队列的唤醒还待接线。上游有较早版本的队列丢失与唤醒问题，本轮用相同消息 ID 确认实际表现为消息仍在、继续未唤醒。同版本检索未找到已确认的直接修复。[锁定版 Agent Loop](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/core/agent-loop/src/agent.ts) · [官方 Discussion #12417](https://github.com/deepseek-ai/deepseek-harness/discussions/12417)

### 2026-11-21 目标 desktop Profile 升级

| 项目 | 结果 |
| --- | --- |
| Profile / DSH | `desktop` / `0.2.2-rc.5` |
| 安装包 | `0.5.0-collab.3`，83 文件，SHA-256 `beded0532f5ed64ef63d2160ca20b943df70db1a307b09023dfcdcd9d8c2c958`；`.2` 为中间升级 |
| 插件管理器 | `install_bundle` 返回 `application: "applied"`；pnpm 0.4.0-wencai.3 → 0.5.0-collab.2 → 0.5.0-collab.3，退出码 0 |
| 宿主 | `include:dailyscreen` active；worker 于 2026-11-21 08:27:19 启动 |
| 数据 | schema 11→13；新建五张协作表；既有表行数逐一相同（回执 32、候选 44）；外键为空、`integrity_check ok` |
| 窗口 | 主窗口左侧出现 DailyScreen，工作台显示「运行准备就绪」 |
| 备份/回滚 | `.local/acceptance/05/target-desktop-20261120-222851/`；旧包 `0.4.0-wencai.3-40abfdb84990.tgz` |

直接请求 `/dailyscreen/api/status` 在未带 GUI 会话时仍返回 401，与开发说明一致，以工作台内状态为准。Cordis inspect 的 Client Provider 连接到精简客户端页，其 Slot 树不含 `sidebar.panellist`，不作为主窗口失败证据。

### 2026-11-21 草稿预填修复（0.5.0-collab.3）

- **现场**：`delivery-1266cc93005b` 已登记，点击「交给会话」时报 `无法保留目标会话：Cannot read properties of undefined (reading 'closed')`。
- **根因**：`prefillDeliveryDraft` 把 `ctx.sessions.retain`、`conversation.input.requestDraftInitialization`、`uiWorkspace.openSession` 三个类方法取出后裸调用，丢失 `this`；`ClientSessions.retain` 读取 `this.closed` 即抛该错。
- **修复**：三个方法在取出时 `bind` 回服务对象；`src/client/index.tsx` 导出 `prefillDeliveryDraft` 供测试，`tests/client-bundle.test.ts` 新增假宿主用例，断言 `retain` 读取 `this.closed`、草稿初始化与导航检查接收者。
- **验证**：`pnpm test` **141/141**，`pnpm run typecheck` 通过；目标 `desktop` Profile 安装 `0.5.0-collab.3`（`application: "applied"`，SHA-256 `beded0532f5ed64ef63d2160ca20b943df70db1a307b09023dfcdcd9d8c2c958`），主窗口强制刷新后对 600000.SH 重新交付，草稿正常填入（`delivery-99d3d63b5c6f`，初始 `draft`）。
- **仍未点**：`preserved`/`blocked` 分支、协作面板、冲突提示、挂起/继续。

### 2026-11-21 真实模型子会话读写

- 父交付 `delivery-99d3d63b5c6f`（`dsi_af6b16f28b974397`）绑定 `input-011d6caa3b28`；在父 turn 有活动输入时创建子会话 `d6c6de99-7baf-4b24-b6d0-3dec7acbe3bd`，Core 的 `parent_input_id` 正确为 `input-011d...`。
- 子会话工具表实际出现 `dailyscreen_read`、`dailyscreen_note`、`dailyscreen_decide`，证明模型侧声明与新会话注册路径可用。
- `dailyscreen_read({"kind":"scope"})` 返回 `600000.SH` 单只固定范围、`reference.securityCount=1`、`authorization.kind=delegation`、`hold.state=none`；范围外 `000001.SZ` 返回 `out-of-scope`，nextStep 要求从工作台重新交付。
- 可逆笔记 `create`（`note-959d89ca7600`，revision 1）与 `delete` 均返回 `committed`；数据库 `write.begin`/命令/`write.settle` 六条回执齐全，`input_id` 为父输入，`actor_id` 为子会话；最终笔记无残留，只剩先于本次验收存在的 `note-52dfd3752e29`。
- 原始返回、回执与数据库核对见 [真实模型子会话记录](../../../.local/acceptance/05/real-model-child-20261121.md)。
- 说明：升级前已存在的旧主会话工具表未刷新，不能据此判断主会话；本次用新子会话验证了新会话路径。`dailyscreen_decide`、Skills、真实在途冲突仍未验证。

剩余验收包括冷恢复的原生唤醒、`dailyscreen_decide` 的真实写入、Skills、真实冲突裁决、协作面板/冲突提示/挂起继续的真实点击，以及升级前旧主会话的工具表刷新。目标 `desktop` Profile 的安装、重启、schema 迁移、主窗口加载、`applied` 草稿预填与真实模型子会话范围读写已完成。

### 2026-11-21 Skills 注册路径根因与修复

**现象**：`desktop` Profile 的 `include:tool-skill` 已是 enabled/active，但本会话 `skill({"name":"dailyscreen-collaboration"})` 仍返回 `Error: skill "dailyscreen-collaboration" is unknown or no longer available`；另建一个子会话同样失败，排除“旧会话工具表不刷新”。解压当前会话日志只有 seq 20 的一条 `skill-catalog`（18 个静态 Skill），交付后没有任何 catalog 更新。

**根因**：`CollaborationAdapter.#ensureSkill` 先读 `agent.ctx.skills`，且与 `ctx.get('skills')` 放在同一个 `try` 里。rc.5 的 agent ctx 由 `dsh-agent-loop` 以 `createScope(loopCtx)` 创建，只继承 agent-loop 的依赖 API；其静态 `inject` 为 `['agents','sessions','llm','tools','systemPrompt','sessionProjections']`，没有 `skills`。Cordis 对未注入属性抛 `cannot get property "skills" without inject`，异常直接跳到 `catch`，同一个 `try` 里的 `ctx.get('skills')` 兜底永远走不到；`skills` 保持 undefined，注册被跳过。用本机 rc.5 CLI 包里的 `cordis` + `dsh-scope` 直接验证：`ctx.skills` 抛上述错误，`ctx.get('skills')` 能拿到同一个宿主服务，经它注册后根 registry 可见。此前把原因归到“tool-skill 开关”并不准确。

**修复（工作区，未安装）**：
- [collaboration.ts](../../../src/host/collaboration.ts)：属性读取与 `ctx.get` 兜底拆成两段（属性抛错不再吞掉兜底），并补 adapter 根 ctx 的 `get('skills')` 兜底，与宿主 `sessionSkillCatalog` 的取法一致。
- 运行期注册补 `source: 'runtime'`：rc.5 的 `skills.get()` 校验 `source` 为字符串；否则 catalog 可见但加载会报 `loaded skill ... source must be a string`。
- [collaboration-adapter.test.ts](../../../tests/collaboration-adapter.test.ts)：新增回归测试，伪造 agent ctx 的 `skills` getter 抛错、`get('skills')` 正常，断言仍完成注册；修复前断言失败（注册列表为空），修复后通过。

**源码层验证**：`pnpm test` **142/142**（原 141 + 1），`pnpm run typecheck` 通过。当时没有打包、没有改 Profile、没有重启宿主，安装态仍是 `0.5.0-collab.3`；0.5.0-collab.4 的打包、安装与真实验证见下一节。

**同一路径的另一个缺陷**：`dailyscreen_read kind=queue` 返回的分类筛选字段 `result`（`str | null`，见 [service.py](../../../python/src/dailyscreen_plugin/classification/service.py) 的 `_workspace`）与工具共用输出 schema 的 `result: object` 冲突，真实宿主报 `tool "dailyscreen_read" returned invalid output: "value.result" must be an object`；已在 `0.5.0-collab.5` 修复（见后续记录）。

### 2026-11-21 0.5.0-collab.4 安装与 Skills 真实复验

- **打包**：`0.5.0-collab.4`，83 文件，SHA-256 `C9F985755C2659F3E85EB73A04EE55706A0E022C09B1185845C5258E186CA7E4`；包内 `dist/index.js` 已核对包含 `ctx.get('skills')` 兜底与 `source: "runtime"`。
- **安装**：`install_bundle` 返回 `application: "applied"`，依赖 `dailyscreen-plugin 0.5.0-collab.3 → 0.5.0-collab.4`（pnpm 退出码 0）；安装后 worker 于 10:24:21 重启（pid 15144），Profile 依赖指向 `.local/pkgs/dailyscreen-plugin-0.5.0-collab.4.tgz`。
- **catalog**：插件重载后本会话收到完整 catalog 更新，`available_skills` 出现 `dailyscreen-collaboration`，描述与 `skills/dailyscreen-collaboration/SKILL.md` 一致；此前本会话只有 18 个静态 Skill、没有该条。
- **加载**：`skill({"name":"dailyscreen-collaboration"})` 返回 `<skill_content name="dailyscreen-collaboration">`，`provider` 为 `runtime`，正文完整。真实宿主首次同时验证 catalog 与加载两段。
- **仍待**：从工作台重新交付一条新委派，核对固定范围读取/写入与 `dailyscreen_decide` 往返；`dailyscreen_read kind=queue` 的 `result` schema 缺陷已在 `0.5.0-collab.5` 修复（见下一节）。

### 2026-11-21 0.5.0-collab.5：queue 读取投影修正

- **缺陷**：`dailyscreen_read kind=queue` 直接把 Core 的分类工作区投影展开进工具输出，其中 `result` 是筛选值（`str | null`）；工具共用输出 schema 把 `result` 声明为对象，真实宿主报 `tool "dailyscreen_read" returned invalid output: "value.result" must be an object`。工作台 HTTP 路由 `/dailyscreen/api/queue` 读的是 Core 原始投影，不受影响。
- **修复**：[collaboration.ts](../../../src/host/collaboration.ts) 的 queue 工具投影先把 `result` 改名为 `resultFilter` 再返回，分页/范围过滤与 `items`/`total` 不变；[collaboration-adapter.test.ts](../../../tests/collaboration-adapter.test.ts) 新增回归（先红：`resultFilter` 缺失且 `result` 仍在；后绿：只返回范围内行、`resultFilter` 保留、无 `result` 键）。
- **验证**：`pnpm test` **143/143**（原 142 + 1），`pnpm run typecheck` 通过。
- **安装**：`0.5.0-collab.5`，83 文件，SHA-256 `29951F8503795015F73E1450C83EDB3C1110AFE3D6BEDA4FD8C46BB9D515C770`；`install_bundle` 返回 `application: "applied"`（`.4 → .5`），worker 于 10:37:18 重启（pid 472）；安装目录 `dist/index.js` 已核对包含 `resultFilter`。重载瞬间 catalog 曾回退到静态列表，恢复链接后重新出现 `dailyscreen-collaboration`；`skill` 在 `.5` 上仍能加载（provider `runtime`）。
- **仍待**：从工作台重新交付一条新委派，验证真实 `kind=queue` 输出（含 `resultFilter`、无 `result`）与固定范围读取；`dailyscreen_decide` 往返仍待跑。

### 2026-11-21 0.5.0-collab.5 真实交付复验：queue 输出与 decide 往返

- **交付**：工作台重新交付 `000001 平安银行`（`dsi_49cef084c35b43b0`，输入 `input-21eb2f4a1cfd`，`2026-11-21T02:41:47.986Z`）。`kind=scope` 返回单只 `000001.SZ`、`authorization.kind=delegation`、`hold.state=none`。
- **queue**：`dailyscreen_read kind=queue`（first/repeat、observation all、unprocessed、queue:asc）返回合法输出，含 `resultFilter: null`、无 `result` 键；`total: 1`（`poolTotal: 43`），仅范围内 1 行。`result` 与共用输出 schema 的冲突在真实宿主消除。
- **decide 往返**（逐条保留回执）：
  1. `later` `verify-real-decide-later-20261121-0925` → `committed`，`revision 0→1`、`state: later`。
  2. 重读 candidate：`revision 1`、`state: later`，`history[0]` 为 `pending→later`。
  3. `reclassify`（`expectedRevision: 1`）`verify-real-decide-reclassify-20261121-0925` → `state-conflict`「已在待归类池，无需重新归类」。核对 [service.py](../../../python/src/dailyscreen_plugin/classification/service.py#L859-L869) 的 `_gate`：`reclassify` 只允许从已处理状态发起。此前工单里的「later → reclassify」预期有误，该回执是正确状态门，不是缺陷。
  4. `dismiss` `verify-real-decide-dismiss-20261121-0942` → `committed`，`revision 1→2`、`state: dismissed`；重读一致。
  5. `reclassify`（`expectedRevision: 2`）`verify-real-decide-reclassify-20261121-0943` → `committed`，`revision 2→3`、`state: pending`，`nextStep`「已重新归类 1 只，队列位置调到队首，历次处理记录保留。」
  6. 收尾事实：`queue` 再读为 `pending`、`queueOrder: 1`、`revision: 3`，`history` 三条 `pending→later→dismissed→pending`；对象状态回到交付时的 `pending` 基线（队列位置被调到队首、版本为 3），处理记录保留。
- **回执读**：`kind=receipt` + `verify-real-decide-later-20261121-0925` 返回同一 `committed` 结果（`createdAt` `2026-11-21T02:42:15.389Z`），未知结果后的幂等读回执路径可用。
- **仍待**：主会话旧工具表刷新；真实在途冲突与人工裁决、挂起/继续、协作面板/冲突提示真实点击；冷恢复原生唤醒。

### 2026-11-21 .5 验收证据与剩余事项

- **验收环境**：`desktop` Profile，DSH `0.2.2-rc.5`，包 `0.5.0-collab.5`（83 文件，SHA-256 `29951F8503795015F73E1450C83EDB3C1110AFE3D6BEDA4FD8C46BB9D515C770`，`install_bundle` 返回 `application: "applied"`）。
- **本次新增通过项**：主会话真实委派 `000001.SZ`（`dsi_49cef084c35b43b0`）的固定范围、`kind=queue`（含 `resultFilter`、无 `result`）、`later → dismiss → reclassify` 回执与状态门、`kind=receipt` 幂等读；Skills 的 catalog 与 `skill` 加载；真实父子委派的子范围笔记写入、实际执行者与范围外拒绝。证据见上文各节与 [真实模型子会话记录](../../../.local/acceptance/05/real-model-child-20261121.md)。
- **尚待验收**：
  1. **冷恢复原生唤醒未通过**。重启或停用再启用后，显式继续只结算维护占位；排队消息要等下一次原生输入才被领取。
  2. **真实在途冲突**当前为固定时序探针证据，真实模型工具与人工工作台操作相撞以及两种裁决需要实测。
  3. **真实窗口点击**仍缺协作面板、冲突提示、挂起/继续与草稿 `preserved`/`blocked`。旧版隔离 Web 脚本覆盖协作流程；隔离 `desktop:verify` 的浏览器操作覆盖通用工作台路径。
  4. **其余证据深度**：输入依据延迟落库/重启后缺失关联的阻止执行、插件停用竞态只有单测；观察类写入（`observe/skip/leave` 与组版本）未做真实模型写入；工作台 UI 对 Agent 写入的事实读回未逐项核对。
  5. **旧主会话工具表刷新**未单独核对（本会话在 `.5` 上委派与工具调用正常）。
- **数据归属**：子会话笔记验收使用日用库。删除测试笔记后仍有六条回执。主会话归类往返留下版本、历史与队首位置变化，记录未确认该轮的独立 `dataDir`。这些结果可用于核对真实模型工具契约，独立数据写入验收仍需重做。

### 2026-11-21 第三轮复审修复（0.5.0-collab.6）

- **固定范围读取**：候选、观察与搜索由 Core 在固定证券范围内筛选，再分页。工具查询与人工工作台的当前证券、筛选和观察组解耦。候选工具保留 `resultFilter`，并省去工作台当前详情等字段。
- **写入与重放**：Agent 清理按预读时核对的对象集合提交，在同一事务复核集合；变化时按 `state-conflict` 返回。开始写入的回执重放核对操作者、命令与原领域请求。终态失败的登记保留原结算，重读确认后使用新请求。
- **Skills 与草稿**：仅从已关联 Agent 的作用域注册，去掉根注册表兜底。锁定版 Cordis 实测关联作用域可加载，普通作用域与全局不可见，释放后移除。合并多个委派标记的原生输入提示保留一份后重新发送；打开会话失败时只释放一次草稿引用。[Skills 作用域探针](../../../.local/acceptance/05-review-20261121/skills-scope.json)
- **冲突反馈与验证脚本**：人工优先返回每个相关会话的原生挂起结果，工作台区分持久意图与原生占位。Web 验收等同一原生输入的 turn 结束才核对缺凭据原因，修正此前偶发过早读取会话日志的问题。
- **本轮验证**：类型检查、144 项 Node 与 344 项 Python 测试通过。候选包 83 个文件，SHA-256 `6ac16c15ec5842e14c655bfc9ba5458994be2fa4e63f0b3240d3a1bab26bf818`。官方工具在隔离 Web 和桌面宿主安装并逐文件核对同一包，均退出 0。Web 启用、停用与重新启用通过，两轮协作断言各 88 项通过。桌面宿主覆盖通用工作台及进程收尾。[Web 实测](../../../.local/acceptance/05-review-20261121/web-final.log) · [官方桌面宿主实测](../../../.local/acceptance/05-review-20261121/desktop-host-final.log)

### 2026-11-21 冷恢复和子会话子范围（0.5.0-collab.7）

- **冷恢复**。显式继续通过 Session Controller 取得目标会话。在原生维护占位内，通过公开 `send` 登记唤醒，再于释放占位前用 `inbox.remove` 移除专用空信号。原生队列仍只有原业务输入，ID 和位置保留；执行前过滤异常中断遗留的空信号。会话创建等待持久挂起意图恢复。使用锁定 DSH 的原生维护、发送和原生 inbox 公共接口。[锁定版 Agent Loop](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/core/agent-loop/src/agent.ts)
- **实际 Web 验证**。使用独立测试 Profile 和旧验收数据副本，在 `0.2.2-rc.5` 对 `0.5.0-collab.7` 做了「挂起 → 重启 → 继续」和「挂起 → 停用 → 再启用 → 继续」。两次都先确认 `held` 且原消息未领取，然后只按显式继续，核对原生正文出现原消息 ID，空信号未进入正文。[冷恢复报告](../../../.local/acceptance/05-cold-20261121/host-cold-resume.json)
- **子会话范围**。从工作台选中父输入的部分证券，交给已登记且可继续的子会话。工作台按宿主的父子会话地址预填草稿和导航。子会话发出草稿后，本条输入以及由它继续发起的原生子委派使用该范围。Core 在登记交付、绑定、读取与写入时核对父范围，登记关系可从持久投影恢复。普通的原生子委派继续采用登记时的父输入。Host 和真实 SQLite Core 测试覆盖父 A/B、子只采用 A、拒绝 B 写入、继续委派只传 A，以及重启后读回。
- **候选包**。`0.5.0-collab.7`，83 个文件，SHA-256 `53c5567a7f38933f34b7d309b8243fa858deed26e2fbf5619fa0b6875e098afd`。
- **全量回归**。类型检查、147 项 Node、345 项 Python 通过。隔离 Web 使用新测试数据目录，启用与重新启用各通过 88 项协作断言；复用旧隔离测试目录的一轮在观察页回执核对中止。用官方 Electron 安装包的宿主入口和独立浏览器完成桌面宿主核对。[Web 日志](../../../.local/acceptance/05-cold-20261121/web-final-clean.log) · [旧目录复测日志](../../../.local/acceptance/05-cold-20261121/web-final.log) · [桌面宿主日志](../../../.local/acceptance/05-cold-20261121/desktop-final.log)
- **当时剩余的验收**。独立测试数据上的真实模型写入、在途冲突与两种裁决、子会话的窄范围工具调用，以及官方 Electron 窗口的协作验收。目标日用 Profile 的安装证据当时为 `.5`。

### 2026-11-21 官方 Electron 与真实模型复验（0.5.0-collab.7）

- **目标 Profile**。官方窗口和目标 Profile 的包清单均确认 `.7`，日用数据库核对为 `schema_meta.version=13`。本轮验证已安装版本的运行状态。
- **数据与模型**。当前 `desktop` 模型复用 DeepSeek V4.1 Flash。在 `cordis.patch.yml` 临时覆盖插件 `dataDir`、`python` 和 `marketAuto`，使用隔离 Web 验收库的 SQLite 快照。发送写入委派前已从 worker 命令行确认独立数据路径。验后 Profile 补丁按原字节恢复，测试 worker 退出，日用 worker 回到原路径。日用库查不到本轮三笔测试回执。
- **交付与业务闭环**。从个股详情将 `600121.SH` 交给新会话，原生草稿预填并显式发送。会话成功加载 `dailyscreen-collaboration` Skill，读候选版本 7，重新归类为版本 8，加入默认观察组后到版本 9，再创建笔记。归类、观察、笔记三笔都已提交，模型分别按原 `requestId` 读回；工作台显示同一候选已观察、默认观察组及笔记正文。
- **原生挂起与继续**。在协作面板点击挂起，发送一条队列验收消息。原生事件 `seq=83` 已入队，继续前没有领取或新 turn。点击「显式继续」后，同一消息 ID 在 `seq=89` 进入正文，模型回复 `QUEUE-05-OK`。
- **剩余**。观察组入口已打开包含四只证券的真实交付对话框。Windows 窗口工具重新获取句柄后仍无法激活窗口，本轮停在确认交付前。候选批量交付、`preserved` / `blocked` 草稿分支、真实旧版本提交、真实在途冲突与两种裁决、显式子范围委派仍待验证。证据包含原生工具事件、三笔领域回执、工作台读回与队列序号。[验收报告](../../../.local/acceptance/05-window-collab7-20261121/report.json)

### 2026-11-21 补验交付与首轮子会话工具（`.7` / `.8`）

- **`.7` 官方窗口**。观察组四只证券交付已登记，选择保留后原生会话仍显示原草稿，交付状态为 `draft`。候选列表选中 `600121.SH`、`601908.SH` 后，批量交付预填到父会话并成功绑定。真实模型启动可继续子会话，Core 登记的是该父输入。从个股详情再次交付，原生窗口按父子地址成功打开子会话，单只 `600121.SH` 的草稿发送后关联到原父输入。[窗口与持久事实](../../../.local/acceptance/05-window-followup-20261121/electron-collab7.json)
- **首轮工具缺陷**。`.7` 子会话原生日志的首个请求缺少三个 DailyScreen 工具。锁定 DSH 的 `tools.resolve` 先于 `agent/pre-step`，`subagent/start` 回调中的异步 Core 登记当时尚未完成。直接交付后的请求清单已有三个工具，但该轮模型仍报告不可用，原生日志没有领域工具调用，真实子范围读写仍待验。[锁定版 Agent Loop](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/core/agent-loop/src/agent.ts) · [窗口与持久事实](../../../.local/acceptance/05-window-followup-20261121/electron-collab7.json)
- **`.8` 修复与回归**。三种工具的可见性共用一次有界等待，仅等待同一个子会话通过正式 `subagent/start` 触发的登记。用宿主实际工具注册表、构建后的插件和真实 Python worker 验证工具首次可见，父范围两只，子会话显式交付后一只，越界写入被拒。探针由测试触发生命周期事件。类型检查和串行 148 项 Node 测试通过。隔离 Web 启用与重新启用各通过 88 项协作断言，官方安装包的隔离桌面宿主核对通过。候选包 83 文件，SHA-256 `e60c5393bc0dddc28ffb1e4ba2cb81d69e7e28f09ebd317a6817dd06e77138e2`。[工具探针](../../../.local/acceptance/05-window-followup-20261121/collab8-first-step.json) · [Web 日志](../../../.local/acceptance/05-window-followup-20261121/web-collab8.log) · [桌面宿主日志](../../../.local/acceptance/05-window-followup-20261121/desktop-collab8.log)
- **剩余验收**。人工已将模型先前读过的候选从版本 9 更新到 10，模型旧版本提交未发出。`blocked` 草稿、真实在途冲突两种裁决、`.8` 真实子范围工具调用仍待验收。`.7` 本轮测试结束后已按原字节恢复日用配置。
- **日用安装与中间版本收口**。经用户确认，使用锁定版官方桌面 CLI 将 `desktop` Profile 从 `.7` 升级至 `.8`，83 个安装文件与候选包逐一比对通过。日用数据库核对为 schema 13，Profile 补丁保持原内容。当前 Electron 窗口仍可读取工作台，窗口工具无法激活窗口，既有 worker 尚未退出，当前进程加载 `.8` 留待下次正常启动核对。完整冲突与真实子范围验收留到最终版本。[安装记录](../../../.local/acceptance/05-window-followup-20261121/desktop-install-collab8.json)

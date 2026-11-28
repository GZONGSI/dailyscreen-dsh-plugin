# 02 — 跨端业务、任务恢复和原生协作

**What to build** 双端能持续处理同一份业务。工作台保留各自的浏览位置、共享已保存事实。写入应答丢失后可找回原回执，导入、行情和监控按原记录恢复，原生协作按会话所属宿主继续。

**Blocked by** [01 双端共用 Core 与进程生命周期](01-shared-core-lifecycle.md)。

**Status:** ready-for-human（实现与双 Web 宿主验证完成；官方 Electron 窗口的双端业务、真实人工/Agent 冲突和长操作/队列时延仍待人工补验）

[父规格 B、C 与验证决策](../spec.md)

## 完成记录（2026-11-29）

候选包 `dailyscreen-plugin-0.9.0-core.5.tgz`，98 文件，SHA-256 `CF1850C8CADE4901AE24911B697C4A3FB018587D233DA40FA6EF2D9B5ECEE7F6`。锁定宿主 DSH `0.2.2-rc.5`；隔离 Python 3.14.6（SQLite 3.50.4）。上一版 `0.9.0-core.4` 保留为同日工单 01 的回退包。

### 实现

- **按 Profile 的浏览位置**：schema v26 新增 `classification_views` / `observation_views`；Host 从 `profileContext.dir`（退回 `DSH_HOME` + `DSH_PROFILE`）解析稳定身份，`hello` 携带 `hostKey`/`profileKey`/`label`，Core 服务在每帧分发时附上连接上下文。旧单行浏览状态作为各端第一次打开的初始位置；之后两端分别保存筛选、排序、路径与当前位置。`/status.isolation` 返回身份供诊断。
- **待核对操作**：`/execute` 在发送前把命令与载荷写入 `<数据目录>/pending/<hostKey>/`（文件名是 `requestId` 摘要，同 ID 换载荷时保留第一次发送的内容），成功、明确拒绝或已确认受理后删除；`GET /pending` 逐条用 `receipt` 与新增的 `request.status`（回执、导入受理进度、监控轮次、未知）核对；`POST /pending/retry` 用原 `requestId` 重试，`POST /pending/dismiss` 只清提示。工作台顶部新增待核对条，可展开查看、重试或标记已处理。
- **协作 Profile 归属**：schema v27 给 `collab_sessions` 增加 `native_session_id`、`profile_key`、`host_label`、`claim_state` 与 `native_hold_*`；`collab_writes` 增加 `connection_id`，并新增 `collab_connections`。内部会话键在相同原生 ID 冲突时带 Profile 后缀，两个 Profile 各自隔离；旧包无归属记录**不会**被第一个写入者顺带占有，只有携带宿主核验证据的 `collaboration.session.claim` 才认领；缺少证据时置 `claim_state=ambiguous`、暂停原生写入，工作台显示「归属待确认」，已被另一 Profile 认领时返回 `claim-conflict` 并保留历史。
- **跨端原生挂起**：任意端 `collaboration.hold` 先在 Core 写入业务挂起和 `nativeHold.state=pending`，写入立即被 `session-held` 拒绝；只有所属端执行原生挂起/继续并调 `collaboration.native-hold.settle` 回报实际结果，另一端只显示意图和所属端。非所属端在没有本 Profile 记录时，只有外部唯一同名会话才作为挂起目标，不授予本端写入。
- **连接身份与结算**：连接登记、断开与到期结算走独立的 SQLite 工作连接（`connect_worker`），不跨线程复用分发循环的主连接；握手返回 `connectionId`/`resumeToken`，Host 存到 `.core-host/<profileKey>.json`。15s 宽限内用原身份接回，超期只按真实回执结算该连接登记的 `collab_writes`，新连接以新身份接续。维护线程每秒检查到期连接；Core 整体重启仍由启动核对结算全部遗留在途写入。

### 验证

- `pnpm run typecheck`、`pnpm run build`、`pnpm run pack:plugin` 通过；Node 324 项测试通过（含新增 `tests/cross-host.test.ts`）；Python 524 项测试通过（含新增 `python/tests/test_cross_host_business.py`）。
- `node scripts/core-lifecycle-verify.mjs verify` 使用两个独立 DSH Home/Profile 指向同一数据目录、真实 Web 宿主通过宿主插件管理器安装候选包，**109 项断言通过**。新增场景：跨批导入两端读回、两端独立筛选与重开后待核对恢复、跨端挂起意图与所属端归属、同一原生会话 ID 在两端隔离；原工单 01 的生命周期场景全部保持通过。证据：`.local/acceptance/01-core-lifecycle/2026-11-28T17-47-43-620Z/`。
- 单元测试另覆盖：旧单行浏览状态作为两端初始位置、Core 重启后各端位置保留、旧会话认领与冲突、跨端挂起目标与所属端结算、连接宽限接回与超期新身份、`request.status` 区分回执/未知/导入记录。

### 未覆盖与待人工补验

- 官方 Electron 应用窗口内的双端业务：工作台提交/关闭页面/重开恢复、同一真实业务样本的导入与归类位置、人工与 Agent 双向同对象冲突（人工优先、Agent 优先、多对象裁决）、原生引用/固定输入/成果文件权限。
- 跨批导入的运行中断恢复与「长操作超时 → 拆短受理 + 后台执行」实测；单端队列满时另一端连接可用的实测时延（Core 队列规则已有单元覆盖，但未在真实宿主上构造满队列）。
- 行情与监控调度在双端下的中断恢复、跨日补取和重复评估去重（现有单端回归通过，未在本轮双端进程级复验）。
- 旧会话归属歧义（`claim_state=ambiguous`）的原生写入暂停和界面确认流程：Core 已实现置位与 `session-ambiguous` 拒绝、工作台显示「归属待确认」，但未在真实旧库/宿主上人工走完确认；两个真实 Profile 使用同一原生会话 ID 的宿主级核对也未做。



## 验收

用同一份真实业务样本副本完成双端主链。以现有 Core Interface 和宿主接线测试补精确的故障时点及授权边界。

- [x] 从工作台提交会产生业务结果的操作，在库已提交但应答未到时关闭发起页面或宿主，重开后先用原 `requestId` 找到回执或受理记录。区分明确拒绝、待核对和成功。重发同一请求只保留一份业务事实，换载荷沿用该 ID 时被拒绝。
- [ ] 在一次跨批导入中验证上传完整后才返回暂存引用、受理后保留原件、Core 中断后按批次恢复并读回原回执。同时测量另一端查询和查回执的时延，达到工作台现有超时要求。构造单端队列满时验证明确繁忙和另一端的连接可用。实测有长操作超时，再把该操作拆为短受理与后台执行并复测。
- [ ] 用已有进程恢复夹具验证无宿主时的业务结算及超过收尾期限时可恢复或重试。中断行情和监控后核对已提交轮次、数据、结果和错过的日程。重复执行同一评估依据只发布一份有效结果。
- [x] 旧库浏览状态可作为两端首次位置。双端分别筛选、翻页和显式定位，主区、右栏临时详情能够返回原位，重开恢复各端位置。一端归类后，另一端读到提交的事实，并在提交时发现同一对象已变化。观察、笔记和已查看标记共享。另一端保存草稿新修订时，保留本地未保存内容并提示处理。核对焦点恢复、切页签和可见期间回读。
- [ ] 在真实 Web 和 Electron 验证双向人工与 Agent 同对象冲突。覆盖人工优先、Agent 优先、多对象裁决、原请求重试和已提交事实保留。跨端发起挂起后 Core 即时约束业务权限，界面显示意图，所属端在领取前、活跃期间和恢复时核对状态，经显式继续后恢复领取。通过原生消息验证页面对象引用、固定输入依据、写入委派和工作区成果文件权限。
- [ ] 让非所属端先启动，再由经过宿主核验的 Profile 认领旧会话。核对歧义记录和子记录保留、原生写入暂停，以及两个 Profile 的相同原生会话 ID 各自隔离。同 Profile 的协作连接在宽限内恢复原身份，超期后只结算断线端已受理写入，完成后新连接可以接续。Core 整体重启时按回执核对全部遗留在途写入。

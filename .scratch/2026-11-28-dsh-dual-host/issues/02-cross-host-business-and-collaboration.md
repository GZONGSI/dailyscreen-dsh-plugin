# 02 — 跨端业务、任务恢复和原生协作

**What to build** 双端能持续处理同一份业务。工作台保留各自的浏览位置、共享已保存事实。写入应答丢失后可找回原回执，导入、行情和监控按原记录恢复，原生协作按会话所属宿主继续。

**Blocked by** [01 双端共用 Core 与进程生命周期](01-shared-core-lifecycle.md)。

**Status:** ready-for-human（最终复审修复、双 Web 与官方 Electron 内置宿主验证已完成；正式 Electron 窗口内的双端业务和原生协作仍待验）

[父规格 B、C 与验证决策](../spec.md)

## 最终复审修订（2026-11-29）

在 `899f525` 上重新检查连接、归属、原生操作和待核对。候选包更新为 `0.9.0-core.7`。锁定宿主仍为 DSH `0.2.2-rc.5`。

- 接续和持久断线登记使用同一把身份锁。关闭旧 socket 在锁外执行，旧 socket 停止受理新帧，已受理帧排完后才开始单调时钟宽限。宿主重连使用本进程自己的凭据，维护探针确认响应后另以原 Profile 握手。
- 旧会话认领先用 DSH 的历史读取接口核对旧库保存的原生消息。仅同名或没有匹配证据时保留历史并暂停原生写入。其他 Profile 的会话在工作台按内部键显示和操作，所属端才可以打开原生会话和回报执行。
- schema v28 为原生挂起和继续保存意图 ID，旧版待执行记录在迁移时补齐。所属端按意图执行，Core 忽略已被替换意图的迟到回报。锁定版 DSH 的 `pre-step` 已经从原生队列取出消息，若在此时发现跨端挂起，Adapter 用原消息身份放回队首，显式继续时再唤醒。 [DSH 领取消费](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/core/agent-loop/src/agent.ts#L269-L295) · [队首插入](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/core/agent-loop/src/inbox.ts#L101-L122)
- 待核对记录保留原命令和载荷，异载荷拒绝及不确定错误保留原入口。已提交结果可从工作台直接读原回执，正常页面收到应答后确认清理。已受理导入同内容重新上传时，仍由 Core 按来源摘要校验重放身份。并发启动自检各用独立探测文件。
- `0.9.0-core.6` 只支持 schema v27。需要核对旧包时使用升级前独立副本，正式迁移和切换仍由工单 03 处理。

候选包 `dailyscreen-plugin-0.9.0-core.7.tgz`，98 文件，SHA-256 `73217032365C6B3AB176BA353BA7C1C6B0D73A2A20EC1E0F2B32CBF124BBFE4C`。

- 类型检查、构建和打包通过。Node 330 项、Python 532 项测试通过，Python 全量使用 CPython `3.15.2` 与 SQLite `3.53.4`。
- 双 Web 隔离宿主 130 项断言通过，Core 崩溃后约 446 ms 接到同一继任实例并读回原回执。证据在 `.local/acceptance/01-core-lifecycle/2026-11-29T06-33-11-429Z/`。
- 官方 Electron 安装包内置宿主和隔离浏览器通过 637 项断言，包含导入同内容换暂存引用、归类游标回执核对、观察、草稿与监控。桌面回归脚本改为在卡片视图点击实际的回执核对按钮。证据在 `.local/acceptance/02-cross-host-business/desktop-core.7-20261129T070831.log`。两组真实宿主验证均使用现有隔离 venv 的 Python `3.14.6` 与 SQLite `3.50.4`。
- 正式 Electron 窗口内 Web 与 Desktop 的实际原生协作、旧会话人工确认、跨端后台任务中断时延仍按下方验收项目补证据。

## 完成记录（2026-11-29，复审后修订）

候选包 `dailyscreen-plugin-0.9.0-core.6.tgz`，98 文件，SHA-256 `9C1B4707EE7374550AA0ADAE72441E65322DAD0A1AD8F99AD2E5D1E7E15B64BD`。锁定宿主 DSH `0.2.2-rc.5`；隔离 Python 3.14.6（SQLite 3.53.4）。上一版 `0.9.0-core.5` 保留为同日回退包。

### 实现

- **按 Profile 的浏览位置**：schema v26 新增 `classification_views` / `observation_views`；Host 从 `profileContext.dir`（退回 `DSH_HOME` + `DSH_PROFILE`）解析稳定身份，`hello` 携带 `hostKey`/`profileKey`/`label`，Core 服务在每帧分发时附上连接上下文。旧单行浏览状态作为各端第一次打开的初始位置；之后两端分别保存筛选、排序、路径与当前位置。
- **待核对操作**：`/execute` 在发送前把命令与载荷写入 `<数据目录>/pending/<hostKey>/`；明确拒绝时清理，**成功时不先删**——浏览器收到应答后调 `POST /pending/ack` 才清理。`GET /pending` 逐条核对回执与 `request.status`，已提交的保留入口并显示「已提交」；`POST /pending/retry` 复用原 `requestId`，`POST /pending/dismiss` 只清提示。页面在应答到达前断开时，记录仍在，重开后能找回真实回执。
- **协作 Profile 归属**：schema v27 给 `collab_sessions` 增加 `native_session_id`、`profile_key`、`host_label`、`claim_state` 与 `native_hold_*`；`collab_writes` 增加 `connection_id`，并新增 `collab_connections`。内部会话键在相同原生 ID 冲突时带 Profile 后缀；所有交付、输入、写入与绑定投影向宿主返回原生 `sessionId`，内部键只放在 `sessionKey`。绑定输入、写身份核对、引用归属与冲突挂起/解除都按内部键比较，同名会话不会串到另一端。
- **跨端原生挂起**：任意端 `collaboration.hold` 先在 Core 写入业务挂起和 `nativeHold.state=pending`，写入立即被 `session-held` 拒绝；只有所属端执行原生挂起/继续并调 `collaboration.native-hold.settle` 回报实际结果。人工优先挂起、改判 Agent 优先解除都使用冲突里保存的内部会话键；改判释放时同时写入 `release-pending`，让所属端结束原生占位。原生继续按 `NativeHoldOutcome.applied` 判断成功，不再把 `held=false` 当成失败。所属端在领取前读取 Core 挂起状态，并在首次成功回读后每 15s 自主回读一次，不依赖工作台是否打开。
- **连接身份与结算**：连接登记、断开与到期结算走独立 SQLite 工作连接；握手返回 `connectionId` / `resumeToken` / `resumed`，Host 存到 `.core-host/<profileKey>.json`。修复了 Host 帧解析丢弃这三个字段、导致 resume 从未生效的问题。同一 Profile 同时只允许一条未结算连接：带有效凭据的握手接回原身份并关闭旧 socket；没有凭据时活跃连接或宽限期内的断线连接返回 `connection-in-use`，宽限到期先按真实回执结算旧连接，再发新身份。Core 启动时把上个进程遗留的 `active` 连接统一转入宽限核对。Core 只在服务端确认该连接已受理帧全部执行完后才开始 15s 宽限，避免提前把队列中的写入判失败。

### 验证

- `pnpm run typecheck`、`pnpm run build`、`pnpm run pack:plugin` 通过；Node **328 项**、Python **529 项**测试通过。
- `node scripts/core-lifecycle-verify.mjs verify` 使用两个独立 DSH Home/Profile 指向同一数据目录、真实 Web 宿主安装候选包，**130 项断言通过**。新增/加强：提交后丢弃 HTTP 应答再按原 `requestId` 找回已提交回执并重试（只产生一份笔记）、两个 Profile 同名原生会话各自绑定固定输入、A 的 Agent 在途写入与 B 的人工操作冲突时挂起/改判都命中 A 的会话、首端退出/重启后按原连接身份接回。证据：`.local/acceptance/01-core-lifecycle/2026-11-29T02-48-15-133Z/`。
- 单元/进程内补充：同一 Profile 不能取得第二个协作身份、宽限内凭据接回、超期按回执结算且另一端继续工作、同名会话绑定/写入/冲突归属、`connection-in-use` 拒绝与旧 socket 接续、断开结算等待已受理帧、帧解析保留连接身份、待核对已提交入口保留到 ack、原生继续 `applied` 与领取前 Core 挂起核对。

### 未覆盖与待人工补验

- 官方 Electron 应用窗口内的双端业务：工作台提交/关闭页面/重开恢复、同一真实业务样本的导入与归类位置、双向人工与 Agent 同对象冲突（人工优先、Agent 优先、多对象裁决）、原生引用/固定输入/成果文件权限。
- 跨批导入的运行中断恢复与「长操作超时 → 拆短受理 + 后台执行」实测；单端队列满时另一端连接可用的实测时延（Core 队列规则已有单元覆盖，但未在真实宿主上构造满队列）。
- 行情与监控调度在双端下的中断恢复、跨日补取和重复评估去重（现有单端回归通过，未在本轮双端进程级复验）。
- 旧会话归属歧义（`claim_state=ambiguous`）的原生写入暂停和界面确认流程：Core 已实现置位与 `session-ambiguous` 拒绝、工作台显示「归属待确认」，但未在真实旧库/宿主上人工走完确认。
- 同一 Profile 的两个真实宿主进程同时尝试连接时的互斥/接续：Core 单活、`connection-in-use` 与旧 socket 关闭由单元和进程内服务测试覆盖，未在双真实宿主上演练。
- 工作台临时详情返回原位、草稿新修订冲突提示和焦点/切页签回读：双端独立位置与共享事实已由双 Web 宿主验证，这三项仍缺真实工作台证据。



## 验收

用同一份真实业务样本副本完成双端主链。以现有 Core Interface 和宿主接线测试补精确的故障时点及授权边界。

- [x] 从工作台提交会产生业务结果的操作，在库已提交但应答未到时关闭发起页面或宿主，重开后先用原 `requestId` 找到回执或受理记录。区分明确拒绝、待核对和成功。重发同一请求只保留一份业务事实，换载荷沿用该 ID 时被拒绝。
- [ ] 在一次跨批导入中验证上传完整后才返回暂存引用、受理后保留原件、Core 中断后按批次恢复并读回原回执。同时测量另一端查询和查回执的时延，达到工作台现有超时要求。构造单端队列满时验证明确繁忙和另一端的连接可用。实测有长操作超时，再把该操作拆为短受理与后台执行并复测。
- [ ] 用已有进程恢复夹具验证无宿主时的业务结算及超过收尾期限时可恢复或重试。中断行情和监控后核对已提交轮次、数据、结果和错过的日程。重复执行同一评估依据只发布一份有效结果。
- [ ] 旧库浏览状态可作为两端首次位置。双端分别筛选、翻页和显式定位，主区、右栏临时详情能够返回原位，重开恢复各端位置。一端归类后，另一端读到提交的事实，并在提交时发现同一对象已变化。观察、笔记和已查看标记共享。另一端保存草稿新修订时，保留本地未保存内容并提示处理。核对焦点恢复、切页签和可见期间回读。**当前证据只覆盖双端独立筛选/排序、共享事实与重开位置；临时详情返回原位、草稿冲突提示和焦点/切页签回读仍缺真实工作台证据。**
- [ ] 在真实 Web 和 Electron 验证双向人工与 Agent 同对象冲突。覆盖人工优先、Agent 优先、多对象裁决、原请求重试和已提交事实保留。跨端发起挂起后 Core 即时约束业务权限，界面显示意图，所属端在领取前、活跃期间和恢复时核对状态，经显式继续后恢复领取。通过原生消息验证页面对象引用、固定输入依据、写入委派和工作区成果文件权限。**双 Web 宿主已覆盖同名会话、人工优先/改判 Agent 优先与挂起归属；Electron、多对象裁决和真实原生消息授权仍待补。**
- [ ] 让非所属端先启动，再由经过宿主核验的 Profile 认领旧会话。核对歧义记录和子记录保留、原生写入暂停，以及两个 Profile 的相同原生会话 ID 各自隔离。同 Profile 的协作连接在宽限内恢复原身份，超期后只结算断线端已受理写入，完成后新连接可以接续。Core 整体重启时按回执核对全部遗留在途写入。**双 Web 宿主已覆盖同名原生会话隔离与重启接回；旧会话歧义确认流程、同一 Profile 两个真实宿主同时争用仍待补。**

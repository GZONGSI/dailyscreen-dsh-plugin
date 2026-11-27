# 03: 监控、组内星标与周期复盘

**What to build:** 用户从工作台看到过去搁置的股票走强，打开监控依据、引用它发问，在选定的观察组加星，返回列表，并能在周期复盘找回。六条已选规则使用同一评估、发布和查看链路。

**Blocked by:** [01 原生会话与共用工作台](01-native-session-workbench.md)

**Status:** done

规则范围与暂定试算见[后续开发 Spec](../spec.md) · [监控 ADR](../../../docs/adr/0004-monitoring-rules-and-publication.md) · [组内星标 ADR](../../../docs/adr/0005-observation-group-stars.md)

## 验收目标

- [x] 用真实问财批次回放 R1。入选日收盘为基准，按评估时已经生效的归类及关注证据判断范围。核对累计涨幅、期间最大回撤、可评估股数和命中量，记录样本、选定窗口和阈值依据。缺少当时归类证据时标为未知。（真实批次回放，证据见下方 Comments）
- [x] 现有 worker 在启动、Market 更新和按需请求时评估到期或待补周期。依据具体版本、实际范围、区间和输入数据识别同一评估。相同依据重跑读回已有结果，补数或更正可发布新结果并归入原评估交易日。（调度和发布语义由自动化测试覆盖。Web 与 Electron 内置宿主均用浏览器点击手动评估并读回终态回执。）
- [x] 人工与获专门委派的 Agent 能通过同一命令调整规则的范围、启停、窗口和阈值。过期版本或越权操作有可核对反馈，新版本用于后续运行。（版本、越权与路由由自动化测试覆盖；真实 Agent 原生会话未做；Electron 未做）
- [x] 在监控默认看最近已评估交易日的新增提示。同股同日可合并并展开各条依据，保留已浏览提示及原列表位置。空结果注明评估日期，能区分无新增命中与覆盖不足。（列表、已浏览与空结果语义由自动化测试覆盖；Web 仅挂载核对；Electron 点击未做）
- [x] 从 R1 提示可打开证券和触发依据，附送原生引用。已入组时可对指定组加星或取消，未入组时可在合规加入时选择加星。人工和获准的 Agent 走同一星标命令，回执含目标组、证券、星标与理由前后值。（星标回执与授权由自动化测试覆盖；Web 未点击；Electron 未做）
- [x] 同一证券在不同组的星标分别生效。旧关系初始为普通观察，移出再加入时按新关系处理。过期组版本和迟到请求得到明确反馈，重试同一请求返回原回执。（按组生效、过期版本与重放由自动化测试覆盖；窗口未做）
- [x] 从组或个股进入周期复盘时预填对象。可按评估交易日、组、证券或规则浏览。显式留存后固定实际采用的结果，后续补数、新版本或重新打开时仍可读回原版。（`resultIds` 固定与读回由自动化测试覆盖；预填接线由渲染测试核对；Web 与 Electron 点击未做）
- [x] 接入 R2 近期新高或新低、R3 放量上涨或下跌、R5 回撤后修复、R6 观察组走强或转弱、R9 波动收窄后突破。各规则用真实样本核对计算与覆盖，R6 固定首次采用的成员范围，补数重评沿用，并公布匹配、可评估和组内总数。（默认 60 日的 R9 已用两份真实前复权快照补验，2 只可评估、1 只命中。）

## 实施步骤

1. 检查 R1 真实问财批次的入选、历史归类和已提交行情，以可评估候选为基础试算。用 9 月 30 日与 9 月 29 日留存批次作参照，记录覆盖和两批重合情况。结合命中量与可读依据定该规则的初始参数。
2. 在现有 worker 实现 `monitoring` 的确定性规则、版本化配置、评估身份、覆盖检查、结果存储与查询。直接复用 Market 的正式读取视图，计算放在读事务之后。接上启动、行情发布和手动触发。
3. 交付 R1 到工作台的闭环。建立监控入口和结果详情，支持用 01 的显式引用带入实际结果。由 Observation 保存组内星标和理由，复用命令回执及并发校验。以一只实际命中的股票走到加星、返回和周期复盘留存。
4. 在 R1 链路稳定后，使其余五条共用规则配置、数据检查及结果发布。对 R6 额外核对组员范围和覆盖。用不同规则同股同日命中的样本检验组合显示，再验证旧复盘在新结果发布后的读回。

## 技术栈与接入边界

- 持久 Python Core worker 与 SQLite 承担规则、评估依据、发布和周期复盘。Market 拥有行情、覆盖与复权口径，Observation 拥有观察关系与组内星标。
- TypeScript Host Adapter、React 工作台和已接通的 DSH 原生引用呈现同一业务结果。人工及获准 Agent 经现有的 Core 查询、命令、请求身份、版本校验和回执。规则管理授权单独核验。

## 测试方法与证据

- **领域与恢复。** 以实际导入、归类和 Market 发布形成的样本，经现有 Core 接口核对公式结果、评估范围、部分日线覆盖、停牌、周末、迟到行情、运行重试和补数后的复盘读回。少数边界由固定时钟或合成样本构造。按影响范围运行 Python `unittest`，优先沿用 Market、观察组版本和命令回执的测试入口。
- **规则表。** 留存每条规则采用的样本、窗口、阈值、覆盖和一组会触发及一组不会触发的证据。R1 试算的参数属于校准依据，验证实际使用的版本。R6 用原组成员与后续成员改动验证补数不重算范围。
- **界面和宿主。** 用一次 R1 流程验证「看提示 → 看依据 → 引用发问 → 在目标组加星 → 返回 → 留存复盘」。对本票新增的宿主接线在 Web 和官方 Electron 分别核对。其余规则共享这一条发布及界面流程，规则特有结果通过领域接口和同日合并样本验收。
- **验收记录。** 记录真实问财批次、实际评估日、使用的规则版本与覆盖、一次加星回执及一次留存后补数的读回。沿用 01 的会话和导航证据，02 的完整行情分析与文件保存由 05 合并验收。

## Comments

### 2026-11-26 实现（`0.8.0-native.10`）

- **Core monitoring**：新增 `python/src/dailyscreen_plugin/monitoring/{models,rules,store,service}.py`。六条规则确定性计算；规则配置按版本只增不改，`monitoring.rule.update` 核对 `expectedVersion` 并生成新版本；评估身份为 `sha256(规则版本 + 目标评估日 + 对象范围摘要 + 实际使用数据摘要)`，相同身份读回已有结果，新身份归入原评估交易日并把旧发布标 `superseded`；R6 首次固定成员范围（`monitor_group_scopes`），补数重评沿用；结果区分 `evaluated/insufficient/unknown`（R1 缺少当时归类证据为 unknown）。`MarketService.read_monitoring_bars` 复用已提交原始日线、因子与覆盖，在读取事务结束后复权与计算；监控后台线程使用独立 SQLite 连接，不阻塞请求。
- **运行时机**：启动后 2 秒检查一次；Market 每轮结束（含失败/取消）唤醒；手动 `monitoring.run`。检查最近 5 个交易日的缺失评估、最新交易日行情签名变化与规则版本变化。
- **组内星标**：schema v18 给 `observation_memberships` 增加 `starred/star_reason` 与 `observation_star_events`；`observation.star.set` 在事务内核对关系与组版本、保存前后值、推进组版本并写回执；`observation.observe` 支持 `starGroupIds/starReason` 在加入时加星；移出再加入默认普通观察。`candidate.detail.groups`、观察列表带出星标。
- **周期复盘**：`monitoring.review.save` 固定当次 matched 结果 ID（评审后改为优先按显式浏览结果 ID 固定，见下方评审修复）；`monitoring.review` 按固定 ID 逐日读回（同日多规则合并、跨日不合并，修复了评审发现的跨日误合并），`isNew:false`；补数、新版本与重新打开不改变已留存复盘。
- **Host 与工作台**：新增 6 条读路由与 4 条写路由（`monitoring/status|hits|hit|rules|reviews|review`、`run|rule/update|review/save|hit/view`）及 `contracts/monitoring.ts`、`src/client/api.ts` 包装；工作台新增「监控」页签（提示/详情/规则/复盘），详情复用行情图表与统计、附原生引用（`monitoring-hits` + `filters.monitoring`）、组内星标；个股详情新增「组内星标」区，加入观察对话框支持加入时加星；观察列表显示 ★。
- **Agent 与授权**：`dailyscreen_decide` 新增 `action:"star"`；新增 `dailyscreen_monitor`（status/hits/hit/rules/run/rule.update）。`scope.kind` 增加 `monitoring`，规则调整要求本次输入单独固定该范围；Core 对 Agent 的星标（证券 + 目标组）与规则调整再做一次范围核验，`observation-star`/`monitoring-rule` 写入对象纳入 `begin_write` 与冲突检测。
- **自动化**：新增 `python/tests/test_monitoring_service.py`（20 项：R1 发布/范围/unknown/重跑、空列表解释、规则版本与复盘读回、跨日复盘、同日 R2+R3 合并、R5/R9 边界、R6 固定成员、星标回执/过期/重入组/加入加星、Agent 范围）与 `tests/monitoring-routes.test.ts`（8 项）。`pnpm run typecheck` 0 错误；`pnpm test` **257/257**；Python **442/442**（评审修复前计数；本轮修复后的计数见下方评审修复 Comment）。

### 2026-11-26 真实批次回放与未覆盖项

- **真实批次 R1**：`wencai-api-20260910.csv`（84 行、去重后 42 个代码；识别 41 只，920268.BJ 未在权威证券库中而跳过 1 个；41 只全部归为暂不关注）经正式导入与 Market 更新；东方财富前复权日线 2026-08-01–11-25 取到 41/41 只。R1 v1（窗口 10、涨幅 ≥5%、回撤 ≤6%）于 2026-09-24 评估：41 可评估、4 命中（002011 +7.15%/回撤 4.61%，002913 +22.27%/4.47%，300154 +5.86%/4.34%，601579 +56.93%/3.42%）；601579 同日合并 R2；R5 命中 1 只；R3 无命中、R6 无观察组、R9 窗口不足。证据 `.local/acceptance/03/r1-calibration-csv-20261126T170310.json`，脚本 `scripts/calibrate-monitoring.py`。校准 JSON 里的 `recognized` 取自批次 `counts.unique`（含被跳过的未识别代码），批次自身 `counts.recognized`=41、`counts.skipped`=1。
- **另一真实批次**：`wencai-new-high-20261118.xlsx`（38 只）只有 5 个交易日后行情，按 5 日窗口回放 28 可评估、0 命中；仅作覆盖参照。9 月 29/30 批次未在本工作区留存，Spec 的 5/10/20 日试算数字保留为校准起点。
- **复盘读回**：已留存 R1 复盘 `resultCount=4`；规则调整与数据更正后的读回由 `RuleVersionReviewTest` 与跨日复盘用例覆盖。
- **Web 宿主**：隔离 Web 宿主 `node scripts/isolated-host.mjs verify` 复跑（见 `.local/verify-host-03*.log`）覆盖了工作台加载、导入/归类/观察、协作、原生引用、固定输入与共享知识；监控页在侧栏页签中出现。**新增监控页、星标与复盘的真实浏览器点击尚未纳入脚本断言**，本轮只做了构建与页面挂载核对；`verify` 全量复跑（`.local/verify-host-03d.log`，末行「全部核对通过。」）通过，确认监控页签随工作台加载且既有流程无回归。
- **未覆盖**：官方 Electron 的监控/星标/复盘窗口点击；真实 Agent 在原生会话中经 `dailyscreen_monitor` 调整规则；9 月 29/30 批次的实际行情回放；R3/R6/R9 的真实样本覆盖。

### 2026-11-26 评审修复

- **Core（Python）**：同一身份复用时，若已有评估被同日新结果标为 `superseded`，复用会恢复它发布并把当前 `published` 行降级（更正回退不再展示过期结果）；R6 用市场交易日历对齐同一评估日的窗口起止日，成员须两个边界日都有日线，边界缺失计入数据不足；`monitoring.review.save` 接受 `resultIds` 按显式结果 ID 固定（无 ID 时保留原地筛选回退）；已浏览提示只写 `viewedAt` 与回执，列表按证券身份排序、不再因浏览改变顺序；对象范围为空也发布空评估（`subjects:0`、`insufficient`），空列表据此区分无命中与覆盖不足；`monitoring.run` 正常路径的回执与运行结算同事务；schema 迁移只忽略 v18 已知重复列（`observation_memberships.starred/star_reason`），其他错误重抛；清理未用函数并抽出窗口边界与待评估日期的公共逻辑。
- **Agent 授权与读取**：星标在 `group_id` 存在时要求本次委派的组与目标组一致，`begin_write` 的 `observation-group` 对象同样核验（未提供组委派不再放行）；监控读取收窄到本次输入固定的证券或观察组，无证券的 `monitoring` 委派只返回规则与状态；`dailyscreen_monitor rule.update` 支持 `scope` 调整 R6 的观察组范围；`DELIVERY_SOURCES` 增加 `monitoring-rules`，交付草稿对 `monitoring` 范围改用 `dailyscreen_monitor action="rule.update"` 说明。
- **Host 与工作台**：复盘保存把当前浏览到的命中结果 ID（`resultIds`）一并提交，没有可固定命中时阻止留存并说明；个股详情与观察组新增「周期复盘」入口，进入监控页时预填证券/组；规则页可编辑 R6 观察组范围，并新增「交给会话调整规则」委派入口（`scope.kind="monitoring"`、无证券、来源 `monitoring-rules`）；工作台按区域分别回读，监控读取按输入证券/观察组过滤；R1 `states` 改为文本列表并删除未使用契约字段。
- **证据级别**：上述语义由 Python/Node 自动化测试覆盖（补充到 `python/tests/test_monitoring_service.py`、`tests/monitoring-routes.test.ts` 与 `tests/workbench-render.test.ts`）。Web 只做了隔离宿主加载与页面挂载核对，**未做**监控页、星标、复盘预填与规则委派的真实浏览器点击；**未做**官方 Electron 窗口点击；**未做**真实 Agent 在原生会话中经 `dailyscreen_monitor` 调整规则。测试计数 `pnpm test` 263 项、Python `unittest` 456 项。隔离 Web 宿主 `node scripts/isolated-host.mjs verify` 全量通过（`.local/verify-host-03f.log`，使用新的隔离数据目录），但仍未点击监控页、星标、复盘与规则委派。
- **仍未覆盖**：官方 Electron 的监控/星标/复盘窗口点击；真实 Agent 原生会话中经 `dailyscreen_monitor` 调整规则；9 月 29/30 批次真实回放；R3/R6/R9 真实样本覆盖。

### 2026-11-26 第二轮评审修复

- **运行方式（P1）**：`monitoring.run` 只校验并受理（`status:"accepted"` + `runId`），由监控后台线程用独立 SQLite 连接执行，worker 请求循环仍可读、可关闭；回执随后台结算事务写入，`status` 增加 `running/queued`。新增 `monitoring.signal`（已发布评估/规则版本/最近结算摘要），工作台监控页按发布签名回读，不再只靠 Market 签名；运行按钮轮询原 requestId 回执与 `status.running` 后再读结果。
- **读取范围与固定依据（P1/P2）**：`monitoring.hits` 支持 `securityIds/groupIds/evaluationIds` 并在合并/分页前过滤，Agent 固定范围不再先分页后过滤漏报；`monitoring.hit` 支持 `evaluationIds`，按固定评估读回（补数后仍读旧测量值，`fixed:true`）。仅带监控页面引用时 `dailyscreen_monitor` 的 hit/hits 直接使用引用固定的评估日与结果 ID，status/rules 不再要求委派；多引用用 `contextRef` 选择。新增 `monitoring.dates`，复盘按任意评估日范围浏览（最多 400 天），不再受最近 60 天列表限制。
- **评估正确性（P1/P2）**：Market 签名变化时，除最新日外也重评最近 `pending_days` 内已发布但可评估为 0/数据不足/未知的日期；R2/R3/R5/R9 按规则实际窗口的每个交易日核对日线，缺日不得用更早日线凑根数（R1 按基准日到评估日；R6 两个边界日）。交易日历未缓存到评估区间时退回已提交日线并集并在 coverage 标 `tradeDateSource=bars`，避免历史评估被误判全不足；真实批次复跑仍为 41 可评估、4 命中（`.local/acceptance/03/r1-calibration-csv-20261126T202742.json`）。
- **身份与新增判定（P2）**：评估身份纳入评估区间交易日摘要与 R6 窗口起点，日历更正后显式重跑产生新评估并 supersede 旧发布；schema v19 给 `monitor_hit_views` 增加 `evidence_digest`，`isNew`/`newRuleKeys` 比较前次同规则命中（无前次=新命中；方向或 reasons 变化=新增原因/方向；已浏览后补数新证据重新标新），连续同向命中不再每天标新。
- **工作台**：提示详情未入组时可直接选择组加入并加星，操作后留在详情；「打开候选」改为只读定位（`candidate.detail`，不写 `candidate.view`），显式「从这里继续归类」才保存游标；复盘浏览改用日期范围接口。
- **验证**：`pnpm run typecheck` 0 错误；`pnpm test` **271/271**；Python `unittest` **479/479**；隔离 Web 宿主 `node scripts/isolated-host.mjs verify` 全量通过（`.local/verify-host-03h.log`，新隔离数据目录；同一版本另一次运行 `.local/verify-host-03g.log` 在“重新启用”阶段的工单 01 原生 turn 断言偶发未等到模型请求，复跑通过，归因为验收等待时序而非本轮代码）；官方 Electron 内置宿主 `node scripts/isolated-desktop.mjs verify` 通过（`.local/verify-desktop-03.log`，未启动 Electron 窗口，只验证桌面宿主与工作台链路）。
- **仍未覆盖**：官方 Electron 窗口点击（监控页、星标、复盘、规则委派）；真实 Agent 原生会话仅带监控引用读取固定结果、以及经 `dailyscreen_monitor` 调整规则；接受式异步运行在真实监控页的点击轮询；9 月 29/30 批次与 R3/R6/R9 真实样本覆盖；R1 真实批次回放的归类记录仍是按当时口径重放的「暂不关注」，不是历史真实归类动作。

### 2026-11-26 第三轮评审修复

- **同 requestId 重试（P1）**：`monitoring.run` 先核对同一身份的已受理状态，再计算待评估日期。后台自动评估补齐到期日后，原请求的重试仍读回同一 `accepted`（同一 `runId`），不会再提前写 `up-to-date` 回执；换内容仍返回 `request-conflict`。回归用例 `PendingRunSettlementTest` 直接复现「受理、后台补齐、重试、原任务仍在队列」的顺序。
- **受理事实（P2）**：Core 对未结算的异步命令返回顶层 `status:"accepted"` 与 `receipt:null`（不再把临时回执标成 `committed`），Host/CLI/Core client 契约同步；受理时先在与入队同一临界区写入 `queued` 运行记录，`runId` 不再只存在于内存。worker 关闭时只把仍在队列里的受理按失败收尾（已取走的轮次走自己的结算），`monitoring.status` 新增 `recentRuns`（最近 5 轮，含关闭/中断收尾），受理返回的 `runId` 可找回；`CloseQueuedRunTest` 覆盖关闭后 `lastRun` 为同一 `runId` 的失败轮次且没有回执。
- **规则页回读（P2）**：工作台收到监控发布信号（含规则版本）时同时重读 `monitoring.rules`，规则页不再用缓存的旧版本和旧编辑器内容提交；版本变化时 `RuleCard` 以 `ruleKey:version` 重新挂载。
- **窗口覆盖（P1）**：Market 的监控读取改为按规则实际窗口核对日历覆盖：先由交易日历倒推 `required_days` 个交易日的窗口起点，只要求窗口起止月份已缓存；窗口外的 9 月日历缺失不再把 10 月 16 日至 11 月 13 日的窗口切换成日线并集，从而保留已知的 11 月 12 日缺日并判数据不足。`CalendarWindowCoverageTest` 复现该边界并断言 `tradeDateSource=calendar`、缺日原因含 `2026-11-12`；窗口自身未缓存时仍退回日线并集。
- **待补签名（P1）**：schema v20 给 `monitor_evaluations` 增加 `checked_signature`；每条已发布评估在发布或重跑读回时记录最近一次核对的行情签名。待补判断按评估自己的签名比较，无关日期的普通手动轮次和失败轮次不再把已补齐的日期当成已处理；同一依据重跑读回也会更新签名，避免全局行情变化后每轮重复补评。`DuePlanSignatureTest` 覆盖补齐后待评估、无关手动 R2、失败轮次和重新核对后不再重复。
- **新增提示（P2）**：前次结果查询改为「前一次同规则评估结果（含未命中）」，命中、未命中、再次同向命中时第三次重新算新命中；`includeViewed=false` 也保留已浏览但证据摘要已变化的新依据，提示详情在 `isNew` 时重新记录浏览摘要，所以从完整列表点开也能清除。`NewnessTest` 覆盖两条路径。
- **验证**：`pnpm run typecheck` 0 错误；`pnpm test` **272/272**；Python `unittest` **487/487**；真实批次复跑在清空监控结果后按当前代码重算，R1 仍为 41 可评估、4 命中，R2 1、R3 0、R5 1、R6 1 组数据不足、R9 41 只窗口不足，证据 `.local/acceptance/03/r1-calibration-csv-20261126T224431.json`；隔离 Web 宿主与官方 Electron 内置宿主验收见下条。
- **验收结果**：隔离 Web 宿主 `node scripts/isolated-host.mjs verify` 全量通过（`.local/verify-host-03k.log`，新隔离数据目录 `data-03-round5`，插件包 `0.8.0-native.14`）；官方 Electron 内置宿主 `node scripts/isolated-desktop.mjs verify` 通过（`.local/verify-desktop-03c.log`，新桌面数据目录 `data-03-round3`；默认 `data` 目录保留上轮固定输入会话绑定，重复使用会在工单 06 的 `collaboration.input.bind` 返回 400，同一 `.14` 包换新数据目录后通过；只验证桌面宿主与工作台链路，不启动 Electron 窗口）。
- **仍未覆盖**：官方 Electron 窗口内实际点击监控页、星标、复盘、规则委派与运行轮询；真实 Agent 在原生会话中仅带监控引用读取固定结果、以及经 `dailyscreen_monitor` 调整规则；接受式异步运行在真实监控页的完整点击轮询；9 月 29/30 批次与 R3/R6/R9 真实样本覆盖；R1 回放仍使用统一重放的「暂不关注」归类，不是历史真实归类记录。

### 2026-11-27 最终审核修复

- 手工监控评估受理时将请求身份写入 schema v21 的运行记录。换命令、操作者或参数需要新请求 ID。原请求可在停止或重启后重试，后台恰在查回执时提交的结果可直接重放。未开始的受理和异常中断轮次保留可查询的失败状态。
- 部分月份的日历缺失时，保留已有日历明确的交易日，只在缺少日历的月份用已提交日线补充日期。纯日历更正也能触发待补评估。
- Agent 工具的输出校验接受异步受理的 `receipt:null`。传输结果未知时按原请求查回执并核对命令和会话。工作台收到首次发布信号即回读，评估按钮等本次终态回执后才显示结果。受理后中断且无回执时保留原请求供重试。
- `pnpm run typecheck`、Node **273/273**、Python **490/490** 均通过。验收包 `0.8.0-native.16` 含 97 个文件，SHA-256 `C5FFBC689FA25310E3FE12D1F1FCB1DA7C9E9CCD9736BF45A89B6DC9067100D7`。[验收包](../../../.local/pkgs/dailyscreen-plugin-0.8.0-native.16.tgz)
- DSH `0.2.2-rc.5` 的隔离 Web 与官方 Electron 内置宿主均用独立 `data-03-final-native16` 测试目录通过。两端通过浏览器点击监控页和手动评估，核对页面轮询后展示终态、监控状态包含新结算的手工轮次。Web 另覆盖停用和重新启用后的同一流程。[Web 日志](../../../.local/acceptance/03/final-native16-web.log) · [Electron 内置宿主日志](../../../.local/acceptance/03/final-native16-desktop.log)
- 留存的 9 月 10 日问财批次和真实行情离线重放，R1 在 9 月 24 日为 **41 只可评估、4 只命中**。同批次在 10 月 12 日 R3 命中 3 只，R6 回放组 41 只均可评估、上涨占比 60.98%、涨跌幅中位数 2.20%，判为走强。R9 在 11 月 25 日以测试规则版本的 50 日回看得到 41 只可评估、6 只命中。R3、R6、R9 的测量值均用留存行情独立计算核对。R1 的暂不关注归类、R6 的组员均为重放设置，R9 默认参数保持 60 日回看，该样本在默认口径下 41 只均覆盖不足。[R1 回放](../../../.local/acceptance/03/r1-calibration-csv-20261127T000152.json) · [R3/R6/R9 回放](../../../.local/acceptance/03/final-native16-rules-20261127T000705.json)
- 保留 `ready-for-human`。待确认项包括官方 Electron 窗口内监控、星标、复盘和规则委派，真实 Agent 原生会话的监控引用和规则委派，以及 9 月 29/30 原始批次、当时归类和 R9 默认窗口的真实样本。

### 最终补验（2026-11-27）

- **R9 默认参数**　复用留存的贵州茅台、冰山冷热前复权日线快照，分别有 241 和 122 根日线。市场更新 2/2 成功。11 月 18 日使用规则 v1（布林窗口 20、回看 60、带宽阈值 10%）评估，2 只可评估、0 只不足、冰山冷热向上突破。收盘 12.41、前一日上轨 11.79、下轨 7.02、最窄带宽 7.01%，与独立计算一致。回放范围由两个真实证券代码构成，交易日由两份留存序列的日期并集提供。规则参数保持默认。R1 验收继续用留存的 9 月 10 日问财批次及重放归类，9 月 29/30 保留为试算参照。 [R9 回放证据](../../../.local/acceptance/03/r9-default-60-20261127T201738.json)
- **正式 Electron 窗口**　真实模型按原生引用读回中百集团 11 月 25 日的固定 R3/R5；工作台授权后，Agent 用 `dailyscreen_monitor rule.update` 提交 R2 窗口 20→21、版本 1→2、回执 `committed`。窗口实点盾安环境取消星标和重新加星，均有提交回执；中百集团的 1 条 R3 留存结果冷启动后仍按原结果读回，关联统计日期为 11 月 25 日。操作全部在独立业务库执行。 [正式窗口证据](../../../.local/acceptance/05/electron-window-closeout-20261127.json)

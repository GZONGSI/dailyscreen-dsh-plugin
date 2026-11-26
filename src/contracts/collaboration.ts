/**
 * 工单 05 的协作契约：对象交付、每条输入采用的固定依据、手动挂起、在途写入与
 * 人工裁决。这里是 **wire 真源**（camelCase）；Python Core 的
 * `dailyscreen_plugin/collaboration/` 必须逐字段一致，Host 路由与工具都按本文件
 * 收发，浏览器只碰本文件的只读投影。
 *
 * 三条边界，照着写就不会把宿主的职责搬进插件：
 * - Session、原生队列、执行、模型审批、子代理创建归 DSH；这里只保存“这条输入
 *   当时采用的领域范围与授权”，不复制会话正文和完整执行状态机。
 * - `Actor` 由 Host 从真实调用填入（`agent.session.id` + 本输入的
 *   `inputId` + 工具调用 id），Core 不接受模型自报的身份。
 * - 冲突只对“已领取且仍在途”的同对象写入成立；已提交的事实永不回滚。
 *
 * @module contracts/collaboration
 */

import type { OutcomeFormat, OutcomeStamp, OutcomeValidationResult } from './outcome.ts'

/** 一次交付最多固定的证券数；超出时交付被拒绝，提示缩小选区。 */
export const MAX_SCOPE_SECURITIES = 500

/** 交付标签上限（进入草稿正文与工作台列表）。 */
export const MAX_DELIVERY_LABEL = 80

/** 委派标记：草稿正文里的固定依据引用，原生发送后由 Host 解析并绑定输入。 */
export const DELIVERY_TOKEN_PREFIX = 'dsi_'
export const DELIVERY_TOKEN_LENGTH = 16
export const DELIVERY_TOKEN_SOURCE = `${DELIVERY_TOKEN_PREFIX}[0-9a-f]{${DELIVERY_TOKEN_LENGTH}}`
export const DELIVERY_TOKEN_PATTERN = new RegExp(DELIVERY_TOKEN_SOURCE)

/** 草稿里标记行的人读前缀；模型和用户都靠它理解这是委派而不是普通聊天。 */
export const DELIVERY_DRAFT_HEADLINE = 'DailyScreen 委派'

// --- 原生页面对象引用（工单 01，ADR 0002） -------------------------------

/**
 * 一次插入固定的只读引用身份。引用 id 由 Core 在插入时分配，先于消息存在：
 * 之后用户可能编辑、排队、切页或重启，原生消息正文里的标记仍是同一个 id。
 */
export const CONTEXT_REF_PREFIX = 'dsref_'
export const CONTEXT_REF_LENGTH = 12
export const CONTEXT_REF_SOURCE = `${CONTEXT_REF_PREFIX}[0-9a-f]{${CONTEXT_REF_LENGTH}}`

/** 序列化进消息正文的标签名；Host 只按它提取引用 id，不解释其余属性。 */
export const CONTEXT_REF_TAG = 'dailyscreen-context'

/** 正文里出现的引用标记；解析只认 `ref` 属性，其余属性供模型阅读。 */
export const CONTEXT_REF_PATTERN = new RegExp(
  `<${CONTEXT_REF_TAG}\\b[^>]*?\\bref="(${CONTEXT_REF_SOURCE})"`,
  'g',
)

/** 引用可指向的页面对象种类。工单 01 只用个股；其余种类留给后续票。 */
export type PageObjectKind = 'security' | 'candidate' | 'observation-group'

const PAGE_OBJECT_KINDS: readonly PageObjectKind[] = ['security', 'candidate', 'observation-group']

/** 引用固定的页面对象身份；`id` 含交易所且保留代码前导零。 */
export interface PageObjectRef {
  kind: PageObjectKind
  id: string
  code: string | null
  name: string | null
}

/** 引用插入时的来源页面，只作依据，不参与范围判定。 */
export type PageReferenceSource =
  | 'security-detail'
  | 'candidate-list'
  | 'observation-list'
  | 'monitoring-hits'

/** 插入时固定的对象与条件：之后页面筛选变化不改变这条引用。 */
export interface PageReferenceConditions {
  source: PageReferenceSource
  filters: ScopeFilters | null
  groupId: string | null
}

/** 会话内可复用的只读引用（Core 事实，不随草稿消失）。 */
export interface PageReference {
  refId: string
  sessionId: string
  object: PageObjectRef
  conditions: PageReferenceConditions
  label: string
  fixedAt: string
}

/** 一条原生消息固定采用的引用；`(sessionId, nativeMessageId)` 与引用组合唯一。 */
export interface PageReferenceBinding {
  contextRef: string
  sessionId: string
  nativeMessageId: string
  reference: PageReference
  boundAt: string
}

/** 引用标记的可读属性转义：只处理会破坏标签的四个字符。 */
export function escapeContextAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * 生成一条引用的模型可见序列化文本。用户看到的是输入框里的 chip，模型看到的是这行标签；
 * 同一条引用在重新插入、编辑正文、队列和重启后都解析回同一个 `ref`。
 * @param reference - 只要求固定身份与对象，便于 Core 与工作台共用同一实现。
 * @returns 可直接放进消息正文的单行标签。
 */
export function buildContextRefLine(
  reference: Pick<PageReference, 'refId' | 'object' | 'label'>,
): string {
  const object = `${reference.object.kind}:${reference.object.id}`
  const label = escapeContextAttribute(reference.label)
  return `<${CONTEXT_REF_TAG} ref="${reference.refId}" object="${object}" label="${label}" />`
}

/** 从消息正文里取出不同的引用 id（保持首次出现顺序）。 */
export function contextRefIds(text: string): string[] {
  const found: string[] = []
  for (const match of text.matchAll(CONTEXT_REF_PATTERN)) {
    const id = match[1]
    if (id !== undefined && !found.includes(id)) found.push(id)
  }
  return found
}

/** 判断引用 id 形状是否合法；不是合法形状时按无法读取处理。 */
export function isContextRef(value: string): boolean {
  return new RegExp(`^${CONTEXT_REF_SOURCE}$`).test(value)
}

/** `POST /collaboration/reference`：插入时固定对象与条件。 */
export interface FixReferenceRequest {
  sessionId: string
  object: PageObjectRef
  conditions: PageReferenceConditions
  label: string
}

export interface FixReferenceResult {
  reference: PageReference
  /** 该引用的模型可见序列化文本；与 Host 的 `GET /collaboration/reference` 一致。 */
  serialized: string
}

/** `GET /collaboration/context` 的读取键：按消息或按单条引用。 */
export interface ContextReadInput {
  sessionId: string
  nativeMessageId?: string
  contextRef?: string
}

export interface ContextReadResult {
  sessionId: string
  nativeMessageId: string | null
  bindings: PageReferenceBinding[]
}

/** `dailyscreen_read kind=context` 返回：本条输入实际采用的引用依据。 */
export interface ContextRefView {
  contextRef: string
  nativeMessageId: string
  object: PageObjectRef
  conditions: PageReferenceConditions
  label: string
  fixedAt: string
}

/** 一条输入固定的范围种类。 */
export type ScopeKind = 'security' | 'securities' | 'observation-group' | 'monitoring'

/** 交付范围内的一只证券；身份含交易所，代码保留前导零。 */
export interface ScopeSecurity {
  securityId: string
  code: string
  name: string
}

/**
 * 监控提示引用固定的评估依据（工单 03，来源 `monitoring-hits`）。
 *
 * 字段名与 Python `normalize_filters` 逐项一致：`targetDate` 是 `YYYY-MM-DD`，
 * `ruleKeys`/`evaluationIds` 去重后保留。Host 的 `dailyscreen_monitor` 只用它读回
 * 固定的旧评估结果；工作台据此生成原生引用条件。
 */
export interface MonitoringReferenceFilter {
  targetDate: string
  ruleKeys: string[]
  evaluationIds: string[]
}

/** 交付时已应用的列表条件（只在列表来源出现；不参与范围判定，只作依据）。 */
export interface ScopeFilters {
  importDate?: string | null
  states?: string[]
  scope?: 'unprocessed' | 'processed' | null
  search?: string | null
  sort?: string | null
  groupId?: string | null
  /** 候选的入选类型（首次/再次入选）；工作台已应用时一并固定。 */
  selectionKinds?: string[]
  /** 观察关系的筛选（例如只看已在观察组的）；工作台已应用时一并固定。 */
  observation?: string | null
  /** 候选队列的结果筛选（暂不关注/已清理）；工作台已应用时一并固定，不参与范围判定。 */
  result?: string | null
  /**
   * 监控提示的筛选条件（工单 03，来源 `monitoring-hits`）。
   *
   * 字段名与 Python `normalize_filters` 逐项一致：`targetDate` 是 `YYYY-MM-DD`，
   * `ruleKeys`/`evaluationIds` 去重后保留；数量上限（ruleKeys ≤ 10、
   * evaluationIds ≤ 20）与格式校验由 Core 负责，TS 只描述形状。
   */
  monitoring?: MonitoringReferenceFilter
}

/** 交付/输入采用的固定范围。`securities` 是判定依据，其他字段只解释来源。 */
export interface CollaborationScope {
  kind: ScopeKind
  label: string
  securities: ScopeSecurity[]
  filters?: ScopeFilters | null
  groupId?: string | null
}

/** 交付来源，用于工作台回显“从哪里交给会话”。 */
export type DeliverySource =
  | 'security-detail'
  | 'candidate-list'
  | 'observation-list'
  | 'research-snapshot'
  | 'artifact'
  /** 监控规则页的规则调整委派：范围是规则管理，不带证券。 */
  | 'monitoring-rules'

/** 选区对象种类；与 `research.selection` 的 objectKind 同形。 */
export type SelectionObjectKind = 'chart' | 'claim' | 'row'

/** 固定输入交付额外固定的快照身份。 */
export interface DeliverySnapshotRef {
  snapshotId: string
  capturedAt: string | null
}

/** 成果续谈额外固定的成果版本与选区身份。 */
export interface DeliveryArtifactRef {
  artifactId: string
  version: number
  objectKind: SelectionObjectKind
  objectId: string
  objectLabel: string | null
  title: string
  snapshotId: string
}

/** 交付时固定的引用：对象快照 + 当时已应用的条件。 */
export interface DeliveryReference {
  source: DeliverySource
  applied: ScopeFilters | null
  securityCount: number
  securities: ScopeSecurity[]
  /** 工单 06：固定输入交付时指定的快照。 */
  snapshot?: DeliverySnapshotRef
  /** 工单 06：成果续谈时指定的成果版本与选区。 */
  artifact?: DeliveryArtifactRef
}

/** 草稿交付到指定 Session 的登记。`state` 只表示关联在插件侧走到哪一步。 */
export interface CollaborationDelivery {
  deliveryId: string
  sessionId: string
  scope: CollaborationScope
  reference: DeliveryReference
  label: string
  token: string
  draftText: string
  createdAt: string
  /** draft: 已登记并填入草稿；delegated: 用户已原生发送并绑定输入。 */
  state: 'draft' | 'delegated'
  inputId?: string | null
  nativeMessageId?: string | null
}

/** 一次原生输入在该输入采用的固定依据。 */
export interface CollaborationInput {
  inputId: string
  sessionId: string
  nativeMessageId: string
  deliveryId: string | null
  parentInputId: string | null
  scope: CollaborationScope
  reference: DeliveryReference | null
  authorization:
    | { kind: 'delegation'; actorId: string; delegatedAt: string }
    | { kind: 'child'; parentInputId: string }
  createdAt: string
}

/** 挂起状态；`released` 保留历史，`none` 表示从未挂起。 */
export type SessionHoldState = 'none' | 'held' | 'released'

export interface SessionHold {
  state: SessionHoldState
  reason: string | null
  heldAt: string | null
  releasedAt: string | null
}

/** 已关联会话的工作台投影。 */
export interface CollaborationSession {
  childDelegation?: {
    parentInputId: string | null
    runId: string
    provider: string
    local: boolean
  }
  sessionId: string
  title: string | null
  linkedAt: string
  hold: SessionHold
  parentSessionId: string | null
  children: string[]
  deliveryCount: number
  inputCount: number
  inflightWrites: number
  pendingConflicts: number
}

/** 一次已领取的领域写入；`inflight` 才可能与人工写入相撞。 */
export interface CollaborationWrite {
  requestId: string
  sessionId: string
  inputId: string
  toolCallId: string | null
  objectKind: string
  objectId: string
  state: 'inflight' | 'committed' | 'failed'
  startedAt: string
  settledAt: string | null
}

/**
 * 冲突状态：
 * - `pending`：人工请求已登记，等用户选。
 * - `agent-wins`：用户选 Agent 优先，人工请求已撤销。
 * - `awaiting-agent`：用户选人工优先，等在途写入结算。
 * - `human-wins`：人工动作已按最新事实提交，相关会话已挂起。
 * - `abandoned`：等不到结算或收尾失败，保留已提交事实并说明原因。
 */
export type ConflictState = 'pending' | 'agent-wins' | 'awaiting-agent' | 'human-wins' | 'abandoned'

export type ConflictChoice = 'agent' | 'human'

/** 冲突里的一条 Agent 写入引用；一次人工动作可能同时撞上多条。 */
export interface CollaborationAgentWrite {
  requestId: string
  sessionId: string
  inputId: string
  toolCallId: string | null
}

/** 人工动作与同对象在途 Agent 写入相撞时的待裁决请求。 */
export interface CollaborationConflict {
  conflictId: string
  objectKind: string
  objectId: string
  /** 本次人工动作涉及的全部业务对象；旧 Core 可能只给主对象。 */
  objects: WriteObjectRef[]
  /** 同一对象上仍在途的全部 Agent 写入；第一项与 `agentWriteRequestId` 一致。 */
  agentWrites: CollaborationAgentWrite[]
  agentSessionId: string
  agentWriteRequestId: string
  agentInputId: string
  agentToolCallId: string | null
  humanRequestId: string
  humanCommand: string
  humanSummary: string
  state: ConflictState
  createdAt: string
  decidedAt: string | null
  /** 收尾结果或失败原因（人工优先提交成功、等不到结算等）。 */
  note: string | null
}

/** 工作台协作面板的一次读取。 */
export interface CollaborationOverview {
  sessions: CollaborationSession[]
  conflicts: CollaborationConflict[]
  writes: CollaborationWrite[]
  /**
   * 业务事实版本：回执数量 + 最新回执行。工作台轮询用它发现两次轮询之间提交的写入，
   * 不能只看冲突/在途数量（已结算的写入不会留在 writes 里）。旧 Core 缺失时报空串。
   */
  factsRevision: string
  /** 可用 Session 选择列表（由 Host 从宿主会话目录读取，见 /collaboration/sessions）。 */
}

/** 选择目标 Session 时工作台需要的字段。 */
export interface CollaborationTargetSession {
  sessionId: string
  title: string | null
  updatedAt: string | null
  live: boolean
  linked: boolean
  held: boolean
}

// --- 路由响应（Host 与浏览器共用同一份形状，不在任一端另造） -------------

/** 人工动作的真实回执（与 Core 的 execute 结果同形）。 */
export interface DomainReceiptEnvelope {
  requestId: string
  status: string
  receipt: Record<string, unknown>
  result: Record<string, unknown>
}

/** `GET /collaboration/sessions`：宿主会话目录 + 关联/挂起叠加。 */
export interface CollaborationSessionsResult {
  items: CollaborationTargetSession[]
  /** 宿主没有会话目录服务时的原因；有 items 时不带。 */
  reason?: string
}

/** `POST /collaboration/deliver`：交付登记 + 填草稿用的正文。 */
export interface CollaborationDeliverResult {
  delivery: CollaborationDelivery
  session: CollaborationSession
  draftText: string
}

/** `POST /collaboration/hold` 与 `/resume`：领域投影 + 原生控制的真实结果。 */
export interface CollaborationHoldResult {
  session: CollaborationSession
  native?: NativeHoldOutcome
}

/** `POST /collaboration/conflict`：choose 与 commit 的并集。 */
export interface CollaborationConflictResult {
  conflict: CollaborationConflict
  inflight?: CollaborationWrite[]
  /** 主会话（`agentSessionId` 对应的那条）；多会话冲突时取 `sessions` 的全部。 */
  session: CollaborationSession | null
  /** 本次裁决涉及的全部会话；旧 Core 只给 `session` 时 Host 回退成一条。 */
  sessions?: CollaborationSession[]
  /** 本次请求实际尝试的原生挂起结果，持久挂起意图另见 sessions。 */
  nativeHolds?: Record<string, NativeHoldOutcome>
  receipt?: DomainReceiptEnvelope
}

// --- 命令 ---------------------------------------------------------------

export interface DeliveryRequest {
  sessionId: string
  scope: CollaborationScope
  reference: DeliveryReference
  label: string
}

export interface DeliverResult {
  delivery: CollaborationDelivery
  session: CollaborationSession
}

export interface BindInputRequest {
  sessionId: string
  nativeMessageId: string
  token: string
}

export interface BindInputResult {
  input: CollaborationInput
}

export interface WriteObjectRef {
  kind: string
  id: string
}

export interface BeginWriteRequest {
  /** 领域命令本身的 requestId；在途行以它为主键。 */
  requestId: string
  sessionId: string
  inputId: string
  toolCallId: string | null
  objects: WriteObjectRef[]
}

export interface BeginWriteResult {
  write: CollaborationWrite
}

export interface SettleWriteRequest {
  requestId: string
  status: 'committed' | 'failed'
  note?: string | null
}

export interface SettleWriteResult {
  write: CollaborationWrite
}

export interface HoldRequest {
  sessionId: string
  reason: string
}

/** 原生控制的实际结果：`held:false` 时 `reason` 说明为什么没占住（直接给用户看）。 */
export interface NativeHoldOutcome {
  held: boolean
  reason?: string
}

export interface HoldResult {
  session: CollaborationSession
  native?: NativeHoldOutcome
}

export interface ResumeResult {
  session: CollaborationSession
  native?: NativeHoldOutcome
}

/**
 * 一次被 `pre-step` 拦下的执行：带 `dsi_` 标记但固定依据未就绪/找不到关联，
 * 或会话挂起时原生占位没生效。只做诊断，不进用户主界面；工作台在协作面板
 * 里给出「为什么这次没执行」的可定位原因。
 */
export interface BlockedExecution {
  sessionId: string
  messageIds: string[]
  reason: string
  at: string
}

/**
 * 一条页面对象引用未能绑定到原生消息的诊断记录（Host 内存，最多 50 条）。
 * 绑定失败只影响只读依据，会话照常继续；客户端据此在会话面给出提示。
 */
export interface ContextIssue {
  at: string
  sessionId: string
  nativeMessageId: string
  contextRef: string
  reason: string
}

export interface BlockedExecutionsResult {
  blocked: BlockedExecution[]
  /** 只在确有引用不可用时出现；旧 Host 不带这个字段。 */
  contextIssues?: ContextIssue[]
}

/**
 * 正式子代理的登记：范围取父输入的子集，回执保留实际执行者。外部 provider
 * （`local: false`）也登记父子关系，但只承诺已实际验证的本地接线。
 */
export interface ChildRegisterRequest {
  parentSessionId: string
  childSessionId: string
  runId: string
  provider: string
  local: boolean
  /**
   * 父会话当时正在执行的那条输入（不是“最近一条”）。父还没有活动输入时省略；
   * 父绑定后再补登记时带上真实值。
   */
  parentInputId?: string | null
}

export interface ChildRegisterResult {
  session: CollaborationSession
  /** 登记时确定的父输入；子会话的读写范围就取它，Host 不再猜“父会话最近一条输入”。 */
  parentInputId: string | null
  /** 子会话可写范围；父会话还没有已委派输入时为 null（子会话只能只读）。 */
  scope: CollaborationScope | null
}

export interface ChooseConflictRequest {
  conflictId: string
  choice: ConflictChoice
}

export interface ChooseConflictResult {
  conflict: CollaborationConflict
  /** 选择人工优先时，仍需要在途结算的写入；Host 等它们结算后再 commit。 */
  inflight: CollaborationWrite[]
  /** 选择人工优先时，相关会话已被 Core 置为挂起；Host 负责原生暂停。 */
  session: CollaborationSession | null
  /** 多对象冲突涉及的全部会话；旧 Core 只给 session。 */
  sessions?: CollaborationSession[]
}

export interface CommitConflictRequest {
  conflictId: string
}

export interface CommitConflictResult {
  conflict: CollaborationConflict
  session: CollaborationSession
  /** 多对象冲突涉及的全部会话；旧 Core 只给 session。 */
  sessions?: CollaborationSession[]
  /** 人工动作的真实回执；提交失败时不返回（冲突停在 awaiting-agent 并说明原因）。 */
  receipt: {
    requestId: string
    status: string
    receipt: Record<string, unknown>
    result: Record<string, unknown>
  } | null
}

// --- 只读 ---------------------------------------------------------------

export interface CollaborationSessionRead {
  session: CollaborationSession
  deliveries: CollaborationDelivery[]
  inputs: CollaborationInput[]
  writes: CollaborationWrite[]
  conflicts: CollaborationConflict[]
}

export interface InputLookupResult {
  input: CollaborationInput | null
}

// --- 领域工具 -----------------------------------------------------------

/** 行情序列周期；与工作台 `market.series` 的 period 一致。 */
export type MarketPeriod = 'day' | 'week' | 'month'

/**
 * `dailyscreen_read` 的参数。
 *
 * `kind="market"` 走工单 02 的只读行情入口：按本条输入的页面对象引用（没有引用时
 * 退回已交付范围）限定证券，返回同一份已提交行情的日线、换手率、区间统计与覆盖。
 * `start`/`end` 同时限定分页窗口与统计区间；`before` 是「更早一页」的排他游标。
 */
export interface DailyscreenReadArgs {
  kind: 'scope' | 'candidate' | 'queue' | 'observation' | 'notes' | 'search' | 'receipt' | 'context' | 'market'
  candidateId?: string
  securityId?: string
  query?: string
  requestId?: string
  /** 本条输入采用的页面对象引用；多个不同引用同时被领取时必须显式给出。 */
  contextRef?: string
  filter?: ScopeFilters
  offset?: number
  limit?: number
  /** kind=market：统计与分页窗口的起止日（YYYY-MM-DD）。 */
  start?: string
  end?: string
  /** kind=market：只取该日之前的行情（排他），用于长序列向前翻页。 */
  before?: string
  /** kind=market：day / week / month，缺省 day。 */
  period?: MarketPeriod
}

/** `dailyscreen_read kind=scope` 的返回：本次输入真正采用的依据。 */
export interface ScopeView {
  sessionId: string
  inputId: string
  scope: CollaborationScope
  reference: DeliveryReference | null
  authorization: CollaborationInput['authorization']
  hold: SessionHold
}

/** `dailyscreen_decide` 的参数：归类、观察与组内星标共用一组动作。 */
export interface DailyscreenDecideArgs {
  action:
    | 'later'
    | 'dismiss'
    | 'reclassify'
    | 'cleanup'
    | 'observe'
    | 'skip'
    | 'leave'
    | 'star'
  items?: Array<{ candidateId: string; expectedRevision: number | string }>
  groupIds?: string[]
  expectedGroups?: Array<{ groupId: string; revision: number | string }>
  /** action=star：目标组、证券、目标星标、可选理由与读到的组版本。 */
  groupId?: string
  securityId?: string
  starred?: boolean
  reason?: string | null
  expectedRevision?: number | string
  /** 同身份重试与回执查询；缺省由 Host 生成并在返回里回显。 */
  requestId?: string
}

/**
 * `dailyscreen_monitor` 的参数（工单 03）：监控事实读取、按需评估、规则调整。
 *
 * 调整规则会生成新版本；只有本次输入被单独授予 `monitoring` 范围时才能提交。
 */
export interface DailyscreenMonitorArgs {
  action: 'status' | 'hits' | 'hit' | 'rules' | 'run' | 'rule.update'
  date?: string
  ruleKey?: string
  securityId?: string
  groupId?: string
  subjectKind?: 'security' | 'group'
  subjectId?: string
  ruleKeys?: string[]
  params?: Record<string, unknown>
  /** rule.update 的作用范围；R6 用 `{ groupIds }`，空数组表示全部观察组。 */
  scope?: Record<string, unknown>
  enabled?: boolean
  expectedVersion?: number
  note?: string
  requestId?: string
  /**
   * 本步采用的多条引用中要读取的那一条。
   *
   * 语义与 `dailyscreen_read kind=context` 相同：省略时，本步只有一条引用就用它，
   * 多条引用会要求用 `contextRef` 指定。只有附带监控提示条件
   * （`conditions.filters.monitoring`）的引用才能固定旧评估结果。
   */
  contextRef?: string
}

/** `dailyscreen_note` 的参数。 */
export interface DailyscreenNoteArgs {
  action: 'create' | 'update' | 'delete'
  securityId?: string
  noteId?: string
  body?: string
  expectedRevision?: number | string
  requestId?: string
}

/**
 * `dailyscreen_outcome` 的参数（工单 02）。
 *
 * - `prepare`：准备正式成果戳（生成时间/时区、对象与实际范围、缘由、行情截至日），
 *   不写文件；供模型先看清要记下什么。
 * - `save`：用同一份戳渲染 Markdown/HTML/Word/PDF，经当前会话的文件/执行权限落盘，
 *   返回实际工作区路径与写入后校验结论。
 * - `validate`：按路径读回已保存文件，核对戳与可见正文；权限或读取失败给可重试原因。
 */
export interface DailyscreenOutcomeArgs {
  action: 'prepare' | 'save' | 'validate'
  format?: OutcomeFormat
  title?: string
  purpose?: string
  /** save 的正文（Markdown 风格）；版式由渲染器按格式决定。 */
  body?: string
  /** 本次分析实际采用的行情区间；prepare/save 必填。 */
  start?: string
  end?: string
  /** save 的保存位置；缺省为工作区 `dailyscreen/outcomes/<文件名>`。 */
  path?: string
  /** 只使用这些本步引用；缺省用本步全部引用。 */
  contextRefs?: string[]
}

/** `dailyscreen_outcome action=prepare` 的返回。 */
export interface OutcomePrepareView {
  action: 'prepare'
  format: OutcomeFormat
  fileName: string
  stamp: OutcomeStamp
  stampText: string
  marker: string
  requiredFields: string[]
}

/** `dailyscreen_outcome action=save` 的返回：实际路径 + 写后校验。 */
export interface OutcomeSaveView extends Omit<OutcomePrepareView, 'action'> {
  action: 'save'
  path: string
  absolutePath: string
  bytes: number
  operation: 'create' | 'update'
  validation: OutcomeValidationResult
}

/** `dailyscreen_outcome action=validate` 的返回。 */
export interface OutcomeValidateView {
  action: 'validate'
  path: string
  format: OutcomeFormat | null
  valid: boolean
  missing: string[]
  checks: Record<string, boolean>
  stamp: OutcomeStamp | null
}

/**
 * 所有领域写入的返回：真实回执 + 业务结果 + 下一步。
 *
 * `status="accepted"` 是异步命令（如 `monitoring.run`）的受理结果：`receipt` 还不是
 * 持久事实，调用方应继续按同一 `requestId` 读回执或按 `runId` 查看运行状态。
 */
export interface DomainToolResult {
  requestId: string
  status: string
  receipt: Record<string, unknown> | null
  result: Record<string, unknown>
}

// --- 错误码 -------------------------------------------------------------

/**
 * Core 用这些码表达“这条输入为什么不能做这件事”；Host 原样透出，工具与工作台
 * 都显示同一条可定位的原因。
 */
export const COLLABORATION_ERRORS = {
  sessionNotLinked: 'session-not-linked',
  inputMissing: 'input-missing',
  inputNotReady: 'input-not-ready',
  outOfScope: 'out-of-scope',
  sessionHeld: 'session-held',
  conflictPending: 'write-conflict-pending',
  conflictNotFound: 'conflict-not-found',
  conflictState: 'conflict-state',
  agentStillWriting: 'agent-still-writing',
  deliveryNotFound: 'delivery-not-found',
  tokenMismatch: 'token-mismatch',
  /** 入队后只读引用绑定失败/引用不属本条消息：读取工具返回它，原生会话继续。 */
  contextUnavailable: 'context-unavailable',
} as const

export type CollaborationErrorCode =
  (typeof COLLABORATION_ERRORS)[keyof typeof COLLABORATION_ERRORS]

// --- 草稿正文 -----------------------------------------------------------

function scopeKindText(scope: CollaborationScope): string {
  if (scope.kind === 'security') return '个股详情'
  if (scope.kind === 'observation-group') return '观察组'
  if (scope.kind === 'monitoring') return '监控规则'
  return '候选/观察列表'
}

function filtersText(filters: ScopeFilters | null | undefined): string | null {
  if (filters === null || filters === undefined) return null
  const parts: string[] = []
  if (filters.importDate != null && filters.importDate !== '') parts.push(`导入日 ${filters.importDate}`)
  if (filters.states !== undefined && filters.states.length > 0) parts.push(`状态 ${filters.states.join('/')}`)
  if (filters.selectionKinds !== undefined && filters.selectionKinds.length > 0) {
    parts.push(`入选 ${filters.selectionKinds.join('/')}`)
  }
  if (filters.observation != null && filters.observation !== '') parts.push(`观察关系 ${filters.observation}`)
  if (filters.result != null && filters.result !== '') {
    const label = filters.result === 'dismissed' ? '暂不关注' : filters.result === 'cleared' ? '已清理' : filters.result
    parts.push(`结果 ${label}`)
  }
  if (filters.scope === 'unprocessed') parts.push('未处理')
  if (filters.scope === 'processed') parts.push('已处理')
  if (filters.search != null && filters.search !== '') parts.push(`搜索 ${filters.search}`)
  if (filters.sort != null && filters.sort !== '') parts.push(`排序 ${filters.sort}`)
  if (filters.groupId != null && filters.groupId !== '') parts.push(`观察组 ${filters.groupId}`)
  return parts.length === 0 ? null : parts.join('；')
}

/** 草稿里列举证券的上限；更多的交给 `dailyscreen_read kind=scope`。 */
const DRAFT_LIST_SECURITIES = 12

function selectionKindText(kind: SelectionObjectKind): string {
  if (kind === 'chart') return '图表'
  if (kind === 'claim') return '论断'
  return '数据行'
}

/** 选区对象种类的人读标签；工作台确认区与草稿正文共用同一份。 */
export function selectionKindLabel(kind: SelectionObjectKind): string {
  return selectionKindText(kind)
}

/** 研究交付的范围说法：固定输入/成果续谈不冒充候选或观察列表。 */
function rangeKindText(scope: CollaborationScope, reference: DeliveryReference | null | undefined): string {
  if (reference?.source === 'research-snapshot') return '固定输入'
  if (reference?.source === 'artifact') return '成果范围'
  return scopeKindText(scope)
}

/** 研究交付的固定依据行；普通证券交付返回空数组（与 Python 同一实现）。 */
export function deliveryReferenceLines(reference: DeliveryReference | null | undefined): string[] {
  if (reference?.snapshot !== undefined && reference.snapshot.snapshotId !== '') {
    const captured = reference.snapshot.capturedAt
    const suffix = captured !== null && captured !== '' ? `（采集于 ${captured}）` : ''
    return [`固定输入：${reference.snapshot.snapshotId}${suffix}`]
  }
  if (reference?.artifact !== undefined && reference.artifact.artifactId !== '') {
    const artifact = reference.artifact
    const label = artifact.objectLabel !== null && artifact.objectLabel !== '' ? `「${artifact.objectLabel}」` : ''
    return [
      `成果：${artifact.artifactId} 第 ${artifact.version} 版 · `
      + `${selectionKindText(artifact.objectKind)}${label}`,
    ]
  }
  return []
}

/**
 * 生成填进原生草稿的委派正文。用户看到的是同一段文字，模型看到的也是它；
 * 唯一的机器可读部分是固定依据标记 `dsi_...`，Host 在原生发送后用它绑定输入。
 * @param label - 交付标签（例如 `个股 600000 贵州茅台`）。
 * @param scope - 固定范围。
 * @param token - 本次交付的固定依据标记。
 * @param reference - 交付引用；研究交付会多一行固定输入/成果版本。
 * @returns 可直接填入草稿的正文。
 */
export function buildDeliveryDraft(
  label: string,
  scope: CollaborationScope,
  token: string,
  reference?: DeliveryReference | null,
): string {
  const lines: string[] = []
  lines.push(`${DELIVERY_DRAFT_HEADLINE} · ${label}`)
  lines.push(`输入依据 ${token}`)
  // 规则管理委派不带证券：不要把“0 只”写成范围，改为说明不限定证券。
  const countText = scope.kind === 'monitoring' ? '不限定证券' : `${scope.securities.length} 只`
  lines.push(`范围：${rangeKindText(scope, reference)}（${countText}）`)
  const applied = filtersText(scope.filters)
  if (applied !== null) lines.push(`已应用条件：${applied}`)
  lines.push(...deliveryReferenceLines(reference))
  const listed = scope.securities.slice(0, DRAFT_LIST_SECURITIES)
  if (listed.length > 0) {
    const text = listed.map(item => `${item.code} ${item.name}`).join('、')
    const more = scope.securities.length > listed.length
    lines.push(`证券：${text}${more ? ` 等（完整列表用 dailyscreen_read kind=scope 读取）` : ''}`)
  }
  if (scope.kind === 'monitoring') {
    lines.push('规则调整请用 dailyscreen_monitor action="rule.update"；读取规则或评估状态用 action="rules"/"status"。')
  }
  lines.push(
    '请在当前会话内使用 DailyScreen 领域工具在这个范围内读取和写入；'
    + '范围外的请求会被拒绝，写入冲突或歧义交回工作台处理。',
  )
  return lines.join('\n')
}

/**
 * 从原生输入中取出不同的固定依据标记。每条输入只允许采用一份交付。
 */
export function deliveryTokens(text: string): string[] {
  return [...new Set(text.match(new RegExp(DELIVERY_TOKEN_PATTERN, 'g')) ?? [])]
}

/** 工作台与工具共用的范围摘要，避免两个入口对同一范围说法不一致。 */
export function describeScope(scope: CollaborationScope): string {
  // 规则管理范围没有证券，不把“0 只”当成范围大小展示。
  if (scope.kind === 'monitoring') {
    return scope.label === '监控规则'
      ? '监控规则（不限定证券）'
      : `监控规则 · ${scope.label}（不限定证券）`
  }
  return `${scopeKindText(scope)} · ${scope.label} · ${scope.securities.length} 只`
}

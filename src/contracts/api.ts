/**
 * 工作台面板与 host 路由之间的同源 HTTP 契约（ticket 01 的最小面）。
 *
 * 路由前缀固定为 `/dailyscreen/api`，由 host 用 `webServer.register` 挂载；
 * 面板与验收脚本都只通过它读状态、发起实际调用，不直连 Python 进程。
 * @module contracts/api
 */

import type { CollaborationConflict } from './collaboration.ts'
import type { JsonObject, Receipt } from './protocol.ts'
import type { MaintenancePhase } from './runtime.ts'

/** 路由前缀；插件 id 命名空间的一部分，改动需同步面板与验收脚本。 */
export const API_PREFIX = '/dailyscreen/api'

/** 插件 id（与 package.json 名称、loader 行 id、客户端模块 id 一致）。 */
export const PLUGIN_ID = 'dailyscreen-plugin'

/** 一条可核对的准备检查；失败项的 detail 必须说清具体缺什么。 */
export interface PreparationCheck {
  /** 检查项名字，例如 `python-interpreter`、`worker-module`、`data-dir-writable`。 */
  name: string
  ok: boolean
  /** 供人阅读的结论：成功时给路径/版本，失败时给原因与下一步。 */
  detail: string
}

/**
 * 本端看到的 Core 运行态。
 *
 * `ready` 表示已与某个 Core 实例完成握手；`reconnecting` 表示原连接中断、
 * 正在宽限期内找同一实例或启动新实例；`failed` 时看 `code`/`lastExit.reason`
 * 与 `stderrTail` 的 Core 诊断日志尾部。
 */
export type WorkerPhase = 'stopped' | 'starting' | 'ready' | 'reconnecting' | 'failed' | 'stopping'

/** worker 运行态。 */
export interface WorkerRuntime {
  phase: WorkerPhase
  /** Core 进程 PID（来自握手；未连接时为最近一次核对的记录值）。 */
  pid?: number
  /** Core 实例 ID：重连后仍相同才是同一实例。 */
  instanceId?: string
  /** 数据目录选定的运行版本（当前即插件包版本）。 */
  runVersion?: string
  /** Core 本机监听端口；只用于诊断，凭据不进入状态报文。 */
  port?: number
  /** 本端连接建立时间。 */
  startedAt?: string
  /** 本进程生命周期内的受管重启次数（不含用户显式重试）。 */
  restartCount: number
  lastExit?: {
    code: number | null
    signal: string | null
    at: string
    unexpected: boolean
    reason?: string
  }
  /** 失败原因码：`startup-budget`、`core-unresponsive`、`protocol-mismatch` 等。 */
  code?: string
  /** 自动启动被目录级共享失败预算暂停时的恢复时间（ISO）；手动重试会清除。 */
  retryAfter?: string
  /** 正在等待锁释放、旧实例退出等中间状态的一句话说明。 */
  detail?: string
  /** Core 声明的能力；未连接时保留最近一次握手快照。 */
  capabilities?: string[]
  /** Core 缺失的可选能力：对应入口应关闭，其余业务照常。 */
  disabledCapabilities?: string[]
  /** `capability-missing` 时缺少的必需能力。 */
  missingCapabilities?: string[]
  /** 该 Core 实际可用的能力集合（诊断用）。 */
  availableCapabilities?: string[]
  /** 该 Core 能协商的协议集合。 */
  supportedProtocols?: number[]
  /** Core 诊断日志（`core.log`）最近的若干行。 */
  stderrTail: string[]
}

/** `POST /dailyscreen/api/core/recover`：按真实进程身份处理一个无响应的 Core。 */
export interface CoreRecoverRequest {
  action: 'terminate-unresponsive'
  /** 状态报文里报告的实例 ID；与当前记录不一致就拒绝。 */
  instanceId: string
  /** 状态报文里报告的 PID；与锁记录和连接记录不一致就拒绝。 */
  pid: number
}

/** `GET /dailyscreen/api/status` 的响应体。 */
export interface StatusPayload {
  plugin: { name: string; version: string }
  /** 环境准备结论（Python、数据目录、SQLite、随包业务模块）。worker 状态单看 `worker`。 */
  ready: boolean
  now: string
  isolation: {
    hostPid: number
    dshHome: string | null
    dataDir: string | null
    /** 本端 Profile 身份；跨端浏览位置与协作归属按它区分。 */
    hostKey?: string
    profileKey?: string
    profileLabel?: string
  }
  python: {
    executable: string | null
    /** 解释器来源，便于核对是否用了隔离环境：`env` | `config` | `venv` | `path` | `missing`。 */
    source: string
    checks: PreparationCheck[]
    /** 未就绪时的一句话下一步；就绪时为 undefined。 */
    nextStep?: string
  }
  worker: WorkerRuntime
  /** worker 握手中声明的协议版本；未握手时为 null。 */
  protocol: number | null
  /** 数据目录运行版本、维护阶段与目录级共享配置。 */
  runtime: RuntimeView
}

/** 一个已准备运行版本的只读投影。 */
export interface RunVersionView {
  version: string
  ready: boolean
  dir: string
  python: string
  schemaVersion: number | null
  protocols: number[]
  capabilities: string[]
  /** 版本目录内容摘要；候选发布与验收对照用。 */
  digest?: string
  /** 数据目录当前采用这个版本。 */
  selected: boolean
}

/** 维护切换的只读投影；失败原因与备份位置都能从这里读回。 */
export interface MaintenanceView {
  phase: MaintenancePhase
  reason?: string
  sourceVersion?: string
  targetVersion?: string
  backupDir: string | null
  backupAvailable: boolean
  resumeBoundary?: {
    at: string
    version: string
    schemaVersion: number
    receipts: number
    instanceId: string
  }
  failure?: { stage: string; code: string; message: string; at: string }
  rollback?: { at: string; reason: string; restoredBackup: boolean }
  updatedAt?: string
}

/** 目录级共享配置视图。 */
export interface SharedConfigView {
  marketAuto: boolean | null
  confirmed: boolean
  /** 已确认时只有采用值；未确认时是各端主张的去重取值。 */
  values: boolean[]
  decisionRequired: boolean
  claims: Array<{ hostKey: string; marketAuto: boolean; at: string }>
}

/** 运行版本与维护状态的只读视图。 */
export interface RuntimeView {
  /** 本端插件包版本（不是数据目录运行版本）。 */
  hostVersion: string
  /**
   * 本端插件包本次准备并登记到数据目录的运行版本；准备失败时为 null。
   *
   * 插件更新只登记候选版本，不切换正在运行的 Core。与 `worker.runVersion`
   * 不同即表示运行时仍是旧版本，诊断页据此提示版本偏差。
   */
  preparedVersion: string | null
  currentVersion: string | null
  /** 这次启动会用的版本目录；解析失败时为 null。 */
  launch: { version: string; dir: string; python: string; mode: string } | null
  versions: RunVersionView[]
  maintenance: MaintenanceView | null
  shared: SharedConfigView
  /** `worker.lock` 由未发布本机连接的旧版受管 worker 持有：应先停用旧插件。 */
  legacyLock: boolean
  /** 运行版本准备/启动计划解析失败的明确原因。 */
  problem: { code: string; message: string } | null
}

/**
 * `POST /dailyscreen/api/execute` 响应。
 *
 * `status: 'conflict'` 表示人工领域写入撞上同对象在途 Agent 写入：原请求未提交，
 * `receipt` 为 null，`conflict` 给出待裁决的冲突；工作台据此打开裁决卡。
 *
 * `status: 'accepted'` 表示异步命令只完成受理，`receipt` 仍为 null；之后按同一
 * `requestId` 读回执，或用 `runId` 查看运行进度。
 */
export interface ExecuteResponse {
  pendingAck?: true
  ok: true
  requestId: string
  status: 'committed' | 'replayed' | 'conflict' | 'accepted'
  receipt: Receipt | null
  result: JsonObject
  conflict?: CollaborationConflict
}

/** 任一失败响应。 */
export interface ErrorResponse {
  ok: false
  error: { code: string; message: string; checks?: PreparationCheck[]; nextStep?: string }
}

/** `GET /dailyscreen/api/receipt?requestId=…` 成功响应。 */
export interface ReceiptResponse {
  ok: true
  receipt: Receipt
  result: JsonObject
}

/** 一条已发送但还没拿到明确结果的操作；重开后按原 requestId 核对。 */
export interface PendingOperationView {
  requestId: string
  commandName: string
  input: JsonObject
  hostKey: string
  label: string
  createdAt: string
  updatedAt: string
  /** `committed` 表示已有回执；`accepted`/`publishing` 表示已受理；`unknown` 待核对。 */
  status: string
  /** Core 是否有这条请求的持久记录（回执或导入受理）。 */
  known?: boolean
}

/** `GET /dailyscreen/api/pending` 响应。 */
export interface PendingOperationsResponse {
  items: PendingOperationView[]
}

/** 单来源上限（20 MiB）；与 Python 侧 `imports.models.MAX_SOURCE_BYTES` 一致。 */
export const MAX_SOURCE_BYTES = 20 * 1024 * 1024

/** 一次提交最多包含的来源数；与 Python 侧 `imports.models.MAX_SOURCES` 一致。 */
export const MAX_SOURCES = 30

/** 来源类型：文件（CSV/XLSX）、粘贴文本、保留的链接来源。 */
export const SOURCE_KINDS = ['csv', 'text', 'xlsx', 'link'] as const
export type SourceKind = (typeof SOURCE_KINDS)[number]

/** 草稿正文字符上限；与 Python 侧 `imports.models.MAX_DRAFT_CHARS` 一致。 */
export const MAX_DRAFT_CHARS = 50_000

/** 一次交接/补录的代码行数上限；与 Python 侧 `imports.models.MAX_CODE_LINES` 一致。 */
export const MAX_CODE_LINES = 5_000

/** 上传暂存成功响应（`kind` 是这次上传声明的来源类型）。 */
export interface StagingResponse {
  ok: true
  stagingId: string
  name: string
  kind: SourceKind
  size: number
}

/** 批次状态：published 之外都是可辨认的"没有发布"结果。 */
export type ImportStatus =
  | 'published'
  | 'empty'
  | 'all_unknown'
  | 'rejected'
  | 'awaiting_selection'
  | 'awaiting_confirmation'

/** 批次的逐项数量；`declared` 只有在来源真的读出来时才有值。 */
export interface ImportCounts {
  declared: number | null
  parsed: number
  unique: number
  recognized: number
  skipped: number
  new: number
  merged: number
  reopened: number
}

/** 一个来源批次的摘要（结果页、最近批次、接收回执共用）。 */
export interface ImportBatchSummary {
  batchId: string
  requestId: string
  position: number
  kind: string
  name: string
  status: ImportStatus
  /** 首次受理时固定的北京时间导入日（`YYYY-MM-DD`）。 */
  importDate: string
  receivedAt: string
  completedAt: string | null
  /** 受理时保存的原件文件名；空串表示没有原件（例如格式不支持）。 */
  sourceRef: string
  /** 受理时的原件内容摘要（sha256），用于核对续跑读的是同一份内容。 */
  sourceDigest: string
  /** 实际读法：`encoding`、`delimiter`、`code_column`、`has_header`、`sheet` 等。 */
  readAs: Record<string, string>
  counts: ImportCounts
  error: { code: string; message: string } | null
  detailAvailable: boolean
  /** 被拒绝但原件还在：可以从原件重试这一份。 */
  retryable: boolean
  nextStep: string
}

/** 待选择时的一个可选项（工作表名或代码列下标）。 */
export interface ImportOption {
  value: string
  label: string
  detail: string
}

/** 待选择时的最小预览：前几行与（最多 12）列。 */
export interface ImportPreview {
  headers: string[]
  rows: string[][]
  /** 表格的实际列数，超出预览范围时界面据此说明。 */
  width: number
}

/** 批次内需要用户确认的东西：工作表、代码列，或补录链接代码。 */
export interface ImportSelection {
  kind: 'sheet' | 'column' | 'link'
  message?: string
  /** 链接来源需要补录代码。 */
  needs?: 'codes'
  url?: string
  options?: ImportOption[]
  preview?: ImportPreview
}

/** 已经确认过的解析选项：先选工作表、再选代码列会累积在这里。 */
export interface ImportResolved {
  options?: { sheet?: string; code_column?: number }
  steps?: {
    action: string
    at: string
    requestId: string
    sheet?: string
    codeColumn?: number
    codeLines?: number
    codesDigest?: string
  }[]
}

/** 批次明细的一行。 */
export interface ImportStockRow {
  label: string
  rawCode: string
  normalizedCode: string
  outcome: 'imported' | 'duplicate' | 'skipped'
  securityId: string | null
  code: string | null
  exchange: string | null
  name: string
  reason: string | null
  effect: 'new' | 'merged' | 'reopened' | 'source_only' | null
}

/** `GET /dailyscreen/api/import/batch` 响应：摘要 + 分页后的逐股明细 + 待选择信息。 */
export interface ImportBatchDetail extends ImportBatchSummary {
  stocks: ImportStockRow[]
  stockTotal: number
  limit: number
  offset: number
  selection: ImportSelection | null
  resolved: ImportResolved
}

/** `import.resolve` / `import.retry` 的回执结果。 */
export interface ImportActionOutcome {
  action: 'resolve' | 'retry'
  requestId: string
  batchId: string
  importDate: string
  /** resolved：批次已有结论（发布/零结果/拒绝）；awaiting：还在等用户选。 */
  outcome: 'resolved' | 'awaiting'
  batch: ImportBatchSummary & { selection: ImportSelection | null; resolved: ImportResolved }
  nextStep: string
}

/** `import.submit` 的业务结果（也会原样写进回执）。 */
export interface ImportResult {
  requestId: string
  importDate: string
  sources: ImportBatchSummary[]
  complete: boolean
  nextStep: string
}

/** `GET /dailyscreen/api/import/batches` 响应。 */
export interface BatchesResponse {
  batches: ImportBatchSummary[]
  total: number
  limit: number
  offset: number
}

/** 已受理但还没有回执的请求（可以按原 requestId 继续）。 */
export interface ImportRequest {
  requestId: string
  createdAt: string
  importDate: string
  actorId: string
  sources: {
    position: number
    kind: string
    name: string
    stagingId: string
    /** 受理时的原件内容摘要，续跑时据此核对内容没有换。 */
    contentDigest: string
    batchId: string | null
    /** 这个来源的批次状态；还没有批次时是 `unfinished`。 */
    status: ImportStatus | 'unfinished'
  }[]
  nextStep: string
}

/** `GET /dailyscreen/api/import/requests` 响应。 */
export interface RequestsResponse {
  requests: ImportRequest[]
  total: number
}

/** 候选项状态；`observed`/`skipped` 由观察组动作（02_4）写入。 */
export type CandidateState = 'pending' | 'later' | 'dismissed' | 'cleared' | 'observed' | 'skipped'

/** 处理范围页签：未处理（待归类池）与已处理。 */
export type CandidateScope = 'unprocessed' | 'processed'

/** 一次每日入选是首次还是再次；按导入日筛选时看那一天的选择。 */
export type CandidateSelectionKind = 'first' | 'repeat'

/** 已应用的归类条件；与服务端持久化的条件同形。 */
export interface CandidateFilters {
  /** 单日或区间起始的导入日；null 表示全部日期。 */
  importDate: string | null
  /** 区间结束日，含当天。缺省时使用单日。 */
  importDateEnd?: string | null
  selectionKinds: CandidateSelectionKind[]
  scopes: CandidateScope[]
  observation: 'all' | 'member' | 'nonmember'
}

export type CandidateSortColumn =
  | 'queue'
  | 'code'
  | 'name'
  | 'firstSeenAt'
  | 'lastSelectedOn'
  | 'sourceCount'
  | 'state'
  | 'close'
  | 'changePct'
  | 'observed'

export interface CandidateSort {
  column: CandidateSortColumn
  direction: 'asc' | 'desc'
}

/** 候选列表的一行：渲染列表与筛选所需字段。 */
export interface CandidateRow {
  candidateId: string
  securityId: string
  code: string
  exchange: string
  name: string
  observed?: boolean
  state: CandidateState
  queueOrder: number
  firstSeenAt: string
  lastActionAt: string | null
  lastAction: string | null
  viewedAt: string | null
  /** 状态写入版本；提交动作时原样带回，过期动作由 Core 识别。 */
  revision: number
  firstSelectedOn: string | null
  lastSelectedOn: string | null
  /** 应用日期后，列表匹配到的最近入选日。 */
  matchedSelectedOn?: string
  selectionCount: number
  sourceCount: number
  close?: number | null
  changePct?: number | null
  quoteTradeDate?: string | null
}

/** 一次每日入选（导入日 + 来源批次）。 */
export interface CandidateSelection {
  importDate: string
  batchId: string
  selectedAt: string
}

/** 一次来源证据（保留的批次与它的可读信息）。 */
export interface CandidateSource {
  batchId: string
  name: string
  kind: string
  status: string
  importDate: string
  receivedAt: string
  createdAt: string
}

/** 一次处理结果；`reopened` 来自跨日再次入选，其余是人工动作。 */
export interface CandidateHistoryEntry {
  action: string
  fromState: string | null
  toState: string
  actedAt: string
  actorId: string
}

/** 当前候选的详细资料：来源、每日入选、处理记录、观察组与笔记。 */
export interface SecurityEvidencePage {
  firstSelectedOn: string | null
  lastSelectedOn: string | null
  sourceCount: number
  selections: CandidateSelection[]
  sources: CandidateSource[]
  history: CandidateHistoryEntry[]
  evidenceLimit: number
  evidenceOffset: number
  moreEvidence: boolean
}

export type ObservationSecurity = Pick<CandidateRow, 'securityId' | 'candidateId' | 'code' | 'name' | 'state' | 'viewedAt' | 'revision'> & {
  groups: ObservationGroup[]
}

export type ObservationSecurityDetail = ObservationSecurity & SecurityEvidencePage &
  Pick<CandidateDetail, 'exchange' | 'groupIds' | 'notes' | 'noteTotal' | 'notesLimit'> & {
    /** 详情首屏的最近已保存收盘行情。旧 Core 或证据分页可能省略。 */
    closingQuote?: ObservationClosingQuote | null
  }

export interface ObservationClosingQuote {
  close: number | null
  changePct: number | null
  quoteTradeDate: string | null
}

export interface CandidateDetail extends CandidateRow {
  selections: CandidateSelection[]
  sources: CandidateSource[]
  history: CandidateHistoryEntry[]
  /** 当前所属观察组（详情的组关系与观察工作区共用）。 */
  groupIds: string[]
  groups: ObservationGroup[]
  /** 该证券跨导入日期与入口共用的笔记；首屏最多 20 条。 */
  notes: Note[]
  noteTotal: number
  notesOffset: number
  notesLimit: number
  moreNotes: boolean
  evidenceLimit: number
  evidenceOffset: number
  moreEvidence: boolean
}

/** 观察组：只有创建、改名与删除，没有归档。 */
export interface ObservationGroup {
  groupId: string
  name: string
  isDefault: boolean
  revision: number
  createdAt: string
  /** 仅证券关系投影提供，空值表示加入时间未知。 */
  joinedAt?: string | null
  memberCount: number
  /**
   * 目标证券在该组是否已加星（工单 03）。
   *
   * 只有按“证券 + 组”读取的关系投影（候选详情、组关系动作回执）带这个字段；
   * 组列表这类没有目标证券的查询不带，缺省按未加星处理。
   */
  starred?: boolean
  /** 组内关注理由；未加星或没有理由时为 null。 */
  reason?: string | null
}

/** 观察列表的排序取值；与服务端 `OBSERVATION_SORTS` 同形。 */
export type ObservationSort =
  | 'joined'
  | 'joined_asc'
  | 'name'
  | 'name_desc'
  | 'code'
  | 'code_desc'
  | 'close'
  | 'close_desc'
  | 'changePct'
  | 'changePct_desc'
  | 'performance'
  | 'performance_desc'

/** 观察工作区自己的浏览位置；与候选归类分别保存。 */
export interface ObservationViewState {
  groupId: string | null
  sort: ObservationSort
  currentSecurityId: string | null
}

/** 观察列表的一行：按证券去重，带全部现存组与候选状态。 */
export interface ObservationStock extends Partial<ObservationClosingQuote> {
  securityId: string
  code: string
  exchange: string
  name: string
  groupIds: string[]
  joinedAt: string
  performance?: ObservationPerformance
  state: CandidateState
  revision: number
  viewedAt: string | null
  /**
   * 每只证券在所属各组的组内星标与理由（工单 03）。
   *
   * 与 `groupIds` 一一对应；旧库或旧读取没有该字段时按未加星处理。
   */
  groupStars?: Array<{ groupId: string; starred: boolean; reason: string | null }>
}

export interface ObservationPerformance {
  firstSelectedOn: string | null
  startDate: string | null
  startClose: number | null
  endDate: string | null
  endClose: number | null
  changePct: number | null
}

/** `GET /dailyscreen/api/observation` 的当前列表页。 */
export interface ObservationView {
  groups: ObservationGroup[]
  groupTotal: number
  stocks: ObservationStock[]
  /** 全部观察股票（按证券去重）的数量，不受当前组筛选影响。 */
  total: number
  filteredTotal: number
  offset: number
  limit: number
  inFilter: boolean
  state: ObservationViewState
  navigationRevision: number
  nextStep: string
}

export const OBSERVATION_STOCK_PAGE = 100
export const OBSERVATION_GROUP_PAGE = 200

/** `GET /dailyscreen/api/observation/groups` 的响应。 */
export interface ObservationGroupsResponse {
  groups: ObservationGroup[]
  total: number
  nextStep: string
}

/** 个股笔记：只保存当前正文与最近保存时间；`revision` 用于编辑冲突核对。 */
export interface Note {
  noteId: string
  securityId: string
  body: string
  createdAt: string
  updatedAt: string
  revision: number
}

/** `GET /dailyscreen/api/notes` 的分页响应。 */
export interface NoteListResponse {
  securityId: string
  notes: Note[]
  total: number
  offset: number
  limit: number
  more: boolean
}

/** 加入/保留观察、跳过或移出观察组的结果。 */
export interface ObservationCandidateResult {
  requestId: string
  candidateId: string
  securityId: string
  state: CandidateState
  revision: number
  groupIds: string[]
  groups: ObservationGroup[]
  nextStep: string
}

/** 关系整组替换的结果；不改变候选处理状态。 */
export interface ObservationMembershipResult {
  requestId: string
  securityId: string
  groupIds: string[]
  groups: ObservationGroup[]
  addedGroupIds: string[]
  removedGroupIds: string[]
  nextStep: string
}

/**
 * `observation.star.set` 的回执结果（工单 03）。
 *
 * 关系、星标、理由、组版本推进与回执同一事务；`before` 是改动前的星标与理由，
 * 同一 `requestId` 重放读回同一回执。组版本已推进（移出再加入等）时 Core 返回
 * 409 `state-conflict`，工作台据此提示重新读取。
 */
export interface ObservationStarResult {
  requestId: string
  groupId: string
  securityId: string
  starred: boolean
  reason: string | null
  before: { starred: boolean; reason: string | null }
  /** Core 附带：本次提交是否真的改变了星标或理由（重复提交同一状态时为 false）。 */
  changed?: boolean
  /** 推进后的目标组摘要；`starred`/`reason` 是本次结果。 */
  group: ObservationGroup
  nextStep: string
}

/** 证券查找结果：只包含已导入证券。 */
export interface SecuritySearchItem {
  candidateId: string
  securityId: string
  code: string
  exchange: string
  name: string
  state: CandidateState
  revision: number
  viewedAt: string | null
  observed: boolean
  groupIds: string[]
}

/** `GET /dailyscreen/api/search` 的响应。 */
export interface SecuritySearchResponse {
  query: string
  items: SecuritySearchItem[]
  total: number
}

/** 观察组名称上限；与 Python 侧 `MAX_GROUP_NAME` 一致。 */
export const MAX_GROUP_NAME = 30

/** 笔记正文上限；与 Python 侧 `MAX_NOTE_CHARS` 一致。 */
export const MAX_NOTE_CHARS = 10000

/** 一次证券查找返回上限；与 Python 侧 `MAX_SEARCH_ROWS` 一致。 */
export const MAX_SEARCH_ROWS = 20

/** 查找词上限；与 Python 侧 `MAX_SEARCH_CHARS` 一致。 */
export const MAX_SEARCH_CHARS = 100

/** 本轮浏览统计：看过的候选数、其中已处理数与池内剩余数。 */
export interface CandidateRound {
  viewed: number
  processed: number
  remaining: number
}

/** 页签数量：按日期、入选类型与搜索计算，不受当前页签影响。 */
export interface CandidateCounts {
  unprocessed: number
  processed: number
}

/** `GET /dailyscreen/api/candidates` 与 `candidate.*` 命令的公共浏览结果。 */
export interface CandidateQueueResponse {
  items: CandidateRow[]
  pendingPosition: number | null
  pendingTotal: number
  total: number
  selectionToken: string
  limit: number
  offset: number
  /** 已有每日入选的导入日（降序），供筛选下拉。 */
  dates: string[]
  /** 旧 Core 未声明时，只支持按单日筛选。 */
  dateRangeSupported?: boolean
  skipActionSupported?: boolean
  filters: CandidateFilters
  search: string
  result: CandidateState | null
  sort: CandidateSort
  /** 当前候选（可能是已处理的、或不在当前筛选范围内的）；结束卡时为 null。 */
  current: CandidateDetail | null
  cursor: number
  navigationRevision: number
  /** 当前停在结束卡上。 */
  ended: boolean
  /** 当前候选是否属于左侧列表的筛选结果。 */
  inFilter: boolean
  hasNext: boolean
  counts: CandidateCounts
  round: CandidateRound
  nextStep: string
  /** 导航命令：false 表示位置已变化，服务端只回报真实位置。 */
  moved?: boolean
}

/** 单股/批量归类动作。 */
export type CandidateAction = 'later' | 'dismiss' | 'reclassify' | 'skip'

export interface CandidateActionItem {
  candidateId: string
  expectedRevision: number
}

/** 一只股票在批量动作里的实际结果。 */
export interface CandidateActionResultEntry {
  candidateId: string
  code: string
  name: string
  success: boolean
  state: CandidateState | null
  revision: number | null
  error: { code: string; message: string } | null
}

/** `candidate.act` 的回执结果：逐股结果与成功/失败数。 */
export interface CandidateActionOutcome {
  requestId: string
  requestIds?: string[]
  action: CandidateAction
  results: CandidateActionResultEntry[]
  succeeded: number
  failed: number
  nextStep: string
}

/** `candidate.cleanup` 的回执结果。 */
export interface CandidateCleanupResult {
  requestId: string
  cleared: number
  importDate: string | null
  nextStep: string
}

/** 一次批量动作最多涉及的候选数；与 Python 侧 `MAX_CANDIDATE_ACTION_ITEMS` 一致。 */
export const MAX_CANDIDATE_ACTION_ITEMS = 500

/** 搜索词上限；与 Python 侧 `MAX_CANDIDATE_SEARCH_CHARS` 一致。 */
export const MAX_CANDIDATE_SEARCH_CHARS = 100

/** 导入草稿（用户正在编辑的代码清单）。 */
export interface DraftView {
  body: string
  revision: number
  updatedAt: string
  lineCount: number
}

/** 一次选股结果交接；`appliedAt` 为空表示还没处理。 */
export interface HandoffView {
  handoffId: string
  source: string
  codeCount: number
  /** 前几个代码，供草稿卡显示“预填了什么”，不是完整正文。 */
  codePreview: string[]
  createdAt: string
  appliedAt: string | null
  appliedMode: string | null
}

/** `GET /dailyscreen/api/import/draft` 响应。 */
export interface DraftResponse {
  draft: DraftView | null
  handoff: HandoffView | null
  nextStep: string
}

/** 草稿写入的回执摘要（正文按修订从 `import/draft` 读）。 */
export interface DraftSummary {
  revision: number
  updatedAt: string
  lineCount: number
}

/** `import.draft.write` 的回执结果。 */
export interface DraftWriteResult {
  requestId: string
  draft: DraftSummary
  nextStep: string
}

/** `import.draft.handoff` 的回执结果。 */
export interface HandoffResult {
  requestId: string
  handoff: HandoffView
  nextStep: string
}

/** `import.draft.apply` 的回执结果；`appliedMode` 是用户实际选的处理方式。 */
export interface DraftApplyResult {
  requestId: string
  handoff: HandoffView
  draft: DraftSummary
  nextStep: string
}

/** 用户对一次交接的处理方式：替换草稿、追加到草稿、保留当前编辑。 */
export type HandoffMode = 'replace' | 'append' | 'keep'

/** 行情周期；与 Python 侧 `market.models.PERIODS` 一致。 */
export const MARKET_PERIODS = ['day', 'week', 'month'] as const
export type MarketPeriod = (typeof MARKET_PERIODS)[number]

/** 图表默认与最大根数；与 Python 侧 `market.models.SERIES_PAGE` / `MAX_SERIES_PAGE` 一致。 */
export const MARKET_SERIES_PAGE = 250
export const MARKET_SERIES_MAX = 1000
/** 数据中心逐股状态与轮次逐股结果的单页上限；与 Python 侧常量一致。 */
export const MARKET_STATUS_STOCK_PAGE = 200
export const MARKET_STATUS_STOCK_MAX = 1000
export const MARKET_UPDATE_ITEM_PAGE = 200
export const MARKET_UPDATE_ITEM_MAX = 1000

/** 逐股行情状态；`unconfirmed` 表示缺行情且状态无法确认。 */
export type MarketStockState = 'updated' | 'suspended' | 'pending' | 'unconfirmed'

/** 数据中心分项状态；与 Python 侧 `_status_items` 的 state 一致。 */
export interface MarketStatusItem {
  key: string
  label: string
  state: string
  message: string
}

/** 逐股覆盖：实际最新行情日与失败原因。 */
export interface MarketStockStatus {
  securityId: string
  code: string
  exchange: string
  name: string
  state: MarketStockState
  coverageGroup?: 'covered' | 'pending' | 'unconfirmed'
  latestDate: string | null
  reason: string | null
  source: string | null
  lastError: string | null
  needsRetry: boolean
  turnoverPending: boolean
}

/** 一轮行情更新；`running` 期间进度持续更新。 */
export interface MarketRun {
  runId: string
  trigger: string
  scope: string
  status: string
  phase: string
  targetDate: string | null
  total: number
  done: number
  failed: number
  skipped: number
  currentSecurity: string | null
  currentSecurityName?: string | null
  message: string | null
  cancelRequested: boolean
  startedAt: string
  finishedAt: string | null
  elapsedMs: number | null
}

/** 逐股更新结果；失败项保留最后可用数据。 */
export interface MarketRunItem {
  securityId: string
  name?: string | null
  status: 'ok' | 'failed' | 'no_data'
  message: string | null
  source: string | null
  tradeDate: string | null
  latestBefore: string | null
  latestAfter: string | null
  elapsedMs: number | null
  requestStart: string | null
}

export interface MarketAutoRound {
  runDate: string
  slot: number
  runId: string
  startedAt: string
}

export interface MarketAutoInfo {
  enabled: boolean
  window: string
  slot: number | null
  startupPending: boolean
  rounds: MarketAutoRound[]
  completable: boolean
  reason: string | null
}

export interface MarketTurnoverCoverage {
  windowDays: number
  windowStart: string | null
  windowEnd: string | null
  pendingCount: number
  pendingSecurityIds: string[]
  latestDate: string | null
  source: string | null
}

/** `GET /dailyscreen/api/market/status` 的响应。 */
export interface MarketStatusView {
  targetTradeDate: string
  targetSource: string
  calendarAvailable: boolean
  adjust: string
  adjustLabel: string
  scopeCount: number
  scopeLabel: string
  stocks: MarketStockStatus[]
  stockTotal: number
  stockOffset: number
  stockLimit: number
  stocksHasMore: boolean
  pendingCount: number
  items: MarketStatusItem[]
  /** 整个更新范围的覆盖结论，不受逐股分页影响。 */
  coverageCounts?: { covered: number; pending: number; unconfirmed: number }
  exceptions?: { pending: MarketStockStatus[]; unconfirmed: MarketStockStatus[] }
  retryCount: number
  retrySources: Array<'calendar' | 'marketStatus'>
  lastRun: MarketRun | null
  history: MarketRun[]
  auto: MarketAutoInfo
  turnover: MarketTurnoverCoverage
  sourceLabel: string
  nextStep: string
}

/** 一根规范 K 线；价格单位元、成交量单位手。 */
export interface MarketBar {
  date: string
  open: number
  high: number
  low: number
  close: number
  volumeLots: number
  amountYuan: number | null
  turnoverPct: number | null
}

/** `GET /dailyscreen/api/market/series` 的响应；没有行情时 `available=false`。 */
export type ChartAdjustment = 'qfq' | 'raw'

export interface MarketSeriesView {
  securityId: string
  available: boolean
  reason: string | null
  adjust: string
  adjustLabel: string
  period: MarketPeriod
  source?: string
  seriesVersion?: number
  firstDate?: string
  latestDate?: string
  targetTradeDate: string
  targetSource: string
  calendarAvailable: boolean
  upToDate?: boolean
  bars: MarketBar[]
  total?: number
  earlierAvailable: boolean
  nextBefore: string | null
  previousBarDate?: string | null
  chartSettingsSupported?: boolean
  nextStep?: string
}

/** `GET /dailyscreen/api/market/update` 的响应。 */
export interface MarketUpdateView {
  run: MarketRun | null
  items: MarketRunItem[]
  itemTotal: number
  itemOffset: number
  itemLimit: number
  itemsHasMore: boolean
  active: boolean
  history: MarketRun[]
  nextStep: string
}

/** `market.refresh` 的回执结果。 */
export interface MarketRefreshResult {
  runId?: string
  status: 'started' | 'already-running' | 'queued' | 'not-due' | 'up-to-date'
  run: MarketRun | null
  slot?: number | null
  reason?: string
  queuedSecurityIds?: string[]
  nextStep: string
}

/** `market.cancel` 的回执结果。 */
export interface MarketCancelResult {
  runId: string
  status: 'cancelling' | 'cancelled' | 'not-running'
  run: MarketRun | null
  nextStep: string
}

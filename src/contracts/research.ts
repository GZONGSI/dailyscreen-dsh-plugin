/**
 * 工单 06 的研究契约：固定输入快照、结构化成果版本、选区与比较。
 *
 * 这里是 wire 真源（camelCase）；Python 的 `dailyscreen_plugin/research/` 必须逐字段
 * 一致，Host 路由与 Agent 工具都按本文件收发，浏览器只碰本文件的只读投影。
 *
 * 三条边界：
 * - 固定输入是采集时点已保存的规范序列与统计口径；之后更新行情不改变快照。
 * - 成果正文、论断、图表数据与引用在采用时一起固定；版本文件先完整写入再登记索引。
 * - 选区身份是「成果 + 版本 + 对象稳定标识」，不是标题或行号位置。
 *
 * @module contracts/research
 */

import type { CollaborationDelivery, CollaborationSession } from './collaboration.ts'

// --- 固定输入 -------------------------------------------------------------

/** 固定输入里的证券摘要（身份含交易所，代码保留前导零）。 */
export interface SnapshotSecuritySummary {
  securityId: string
  code: string
  name: string
  available: boolean
  actualStart: string | null
  actualEnd: string | null
  barCount: number
  source: string | null
  seriesVersion: number | null
  /** 缺失/覆盖原因；没有问题时为 null。 */
  reason: string | null
}

/** 固定输入的覆盖：期望交易日只按已缓存日历判定，缺失不用 0 或前值填补。 */
export interface SnapshotCoverage {
  expectedDays: number
  coveredDays: number
  missingDays: number
  missingDates: string[]
  missingTruncated: boolean
  turnoverCoveredDays: number
  turnoverExpectedDays: number
  calendarCovered?: boolean
  calendarFrom?: string | null
  calendarTo?: string | null
}

export interface SnapshotRange {
  start: string | null
  end: string | null
}

/** 快照摘要：列表、交付与成果依据共用。 */
export interface SnapshotSummary {
  snapshotId: string
  label: string
  capturedAt: string
  /** 用户请求的日期范围；null 表示按统计入口的默认范围。 */
  requested: SnapshotRange
  /** 实际采用的首末日（已保存行情）。 */
  actual: SnapshotRange
  /** 统计实际应用的日期范围。 */
  applied: SnapshotRange
  adjust: string
  adjustLabel: string
  /** 单位约定；价格/金额为元、成交量为手、换手率为百分比数值。 */
  units: Record<string, string>
  securityCount: number
  barCount: number
  securities: SnapshotSecuritySummary[]
  totals: {
    securities: number
    bars: number
    turnoverRows: number
    availableSecurities: number
  }
  coverage: SnapshotCoverage
  calendar: { covered: boolean | null; from: string | null; to: string | null }
  limitations: string[]
  dataPreview: { limit: number; totalBars: number; truncated: boolean }
}

/** `research.capture` 的回执结果（同时是列表项）。 */
export interface SnapshotCaptureResult extends SnapshotSummary {
  requestId: string
  nextStep: string
}

/** 一根固定日线；`turnoverPct` 与成交额允许未知。 */
export interface SnapshotBar {
  date: string
  open: number
  high: number
  low: number
  close: number
  volumeLots: number
  amountYuan: number | null
  turnoverPct: number | null
}

export interface SnapshotTurnoverPoint {
  date: string
  pct: number
}

/** 单页完整数据；预览之外的行必须按页读取。 */
export interface SnapshotDataResult {
  snapshotId: string
  securityId: string
  code: string
  name: string
  adjust: string
  adjustLabel: string
  units: Record<string, string>
  source: string | null
  seriesVersion: number | null
  actualStart: string | null
  actualEnd: string | null
  coverage: SnapshotCoverage
  total: number
  offset: number
  limit: number
  more: boolean
  bars: SnapshotBar[]
  turnover: SnapshotTurnoverPoint[]
  dataDigest: string
  truncated: boolean
}

/** 快照里一只证券的完整元数据 + 显式标注的预览。 */
export interface SnapshotSecurityDetail {
  securityId: string
  code: string
  exchange: string
  name: string
  available: boolean
  requestedStart: string | null
  requestedEnd: string | null
  appliedStart: string | null
  appliedEnd: string | null
  actualStart: string | null
  actualEnd: string | null
  barCount: number
  turnoverCount: number
  source: string | null
  seriesVersion: number | null
  calendar: { covered: boolean | null; from: string | null; to: string | null }
  coverage: SnapshotCoverage
  statistics: {
    requestedStart: string | null
    requestedEnd: string | null
    actualStart: string | null
    actualEnd: string | null
    coverage: SnapshotCoverage
    metrics: Record<string, number | string | null> | null
    reason: string | null
  }
  preview: {
    limit: number
    bars: SnapshotBar[]
    totalBars: number
    truncated: boolean
    note: string | null
    turnover: SnapshotTurnoverPoint[]
    totalTurnoverRows: number
  }
}

/** `GET /research/snapshots`。 */
export interface SnapshotListResult {
  items: SnapshotSummary[]
  total: number
  offset: number
  limit: number
  nextStep: string
}

/** `GET /research/snapshot`：摘要 + 每只证券的预览（截断显式标注）。 */
export interface SnapshotReadResult {
  snapshot: SnapshotSummary & {
    metadata: {
      applied: {
        securities: string[]
        start: string | null
        end: string | null
        label: string | null
      }
      limitations: string[]
      calendar: { covered: boolean; from: string | null; to: string | null }
      units: Record<string, string>
      adjust: string
      adjustLabel: string
    }
  }
  securities: SnapshotSecurityDetail[]
  dataDigest: string
  nextStep: string
}

// --- 成果 -----------------------------------------------------------------

/** 成果版本依据：固定输入的口径与覆盖；比较/阅读都显示同一份。 */
export interface ArtifactBasis {
  snapshotId: string
  label: string
  capturedAt: string
  requested: SnapshotRange
  actual: SnapshotRange
  adjust: string
  adjustLabel: string
  units: Record<string, string>
  securityCount: number
  barCount: number
  securities: Array<{
    securityId: string
    code: string
    name: string
    actualStart: string | null
    actualEnd: string | null
    barCount: number
    source: string | null
    seriesVersion: number | null
  }>
  coverage: SnapshotCoverage | null
  limitations: string[]
}

export interface ArtifactClaim {
  claimId: string
  text: string
  evidenceRefs: string[]
}

export interface ArtifactChartSeries {
  label: string
  unit: string
  values: Array<number | null>
}

export interface ArtifactChart {
  chartId: string
  title: string
  kind: 'line' | 'bar' | 'table'
  x: { label: string; unit: string | null }
  categories: string[]
  series: ArtifactChartSeries[]
  evidenceRef: string
  note: string | null
}

export type ArtifactEvidenceKind = 'snapshot' | 'snapshot.security' | 'snapshot.row'

export interface ArtifactEvidence {
  evidenceId: string
  kind: ArtifactEvidenceKind
  securityId: string | null
  date: string | null
  summary: string | null
}

export interface ArtifactSource {
  kind: string
  name: string
  version: string
}

export interface ArtifactMethod {
  /** 共享方法/知识的稳定名称；外部方法也可以只是声明。 */
  methodId: string
  kind: string
  name: string
  version: string
  /** 工单 07：引用共享版本时绑定本条输入的实际采用记录。 */
  adoptionId?: string
  contentDigest?: string
}

/** 可引用的对象；阅读入口按它渲染「引用」按钮。 */
export interface ArtifactObjectRef {
  objectKind: 'chart' | 'claim' | 'row'
  objectId: string
  label: string
}

/** 一个已发布版本的完整内容（文件读取成功后返回）。 */
export interface ArtifactDocument {
  artifactId: string
  version: number
  snapshotId: string
  title: string
  body: string
  changeNote: string | null
  createdAt: string
  basis: ArtifactBasis
  claims: ArtifactClaim[]
  charts: ArtifactChart[]
  evidence: ArtifactEvidence[]
  sources: ArtifactSource[]
  methods: ArtifactMethod[]
  objects: ArtifactObjectRef[]
  status?: 'published' | 'missing'
}

/** 版本索引投影：切换版本与比较不需要读取完整文件。 */
export interface ArtifactVersion {
  artifactId: string
  version: number
  snapshotId: string
  title: string
  changeNote: string | null
  claimsCount: number
  chartsCount: number
  evidenceCount: number
  sources: ArtifactSource[]
  methods: ArtifactMethod[]
  status: 'published' | 'missing'
  error: string | null
  createdAt: string
}

export interface ArtifactProjection {
  artifactId: string
  title: string
  latestVersion: number
  latestSnapshotId: string
  createdAt: string
  updatedAt: string
  versionCount?: number | null
}

/** `GET /research/artifacts`。 */
export interface ArtifactListResult {
  items: Array<{ artifact: ArtifactProjection; versions: ArtifactVersion[] }>
  total: number
  offset: number
  limit: number
  nextStep: string
}

/** `GET /research/artifact`。 */
export interface ArtifactReadResult {
  artifact: ArtifactDocument
  index: ArtifactVersion
  versions: ArtifactVersion[]
  nextStep: string
}

/** `research.artifact.adopt` 的回执结果。 */
export interface ArtifactAdoptResult {
  artifactId: string
  version: number
  status: 'published'
  title: string
  snapshotId: string
  sessionId: string | null
  inputId: string | null
  changeNote: string | null
  createdAt: string
  claimsCount: number
  chartsCount: number
  evidenceCount: number
  sources: ArtifactSource[]
  methods: ArtifactMethod[]
  snapshot: SnapshotSummary
  /** 没有附引用依据的论断数；界面提示「该论断未附可核对引用」。 */
  unreferencedClaims: number
  nextStep: string
}

// --- 选区与比较 -----------------------------------------------------------

export type SelectionObjectKind = 'chart' | 'claim' | 'row'

/** 精确选区身份：成果 + 版本 + 对象稳定标识。 */
export interface SelectionRef {
  artifactId: string
  version: number
  objectKind: SelectionObjectKind
  objectId: string
}

export interface SelectionRow {
  chartId: string
  chartTitle: string
  rowIndex: number
  category: string
  series: Array<{ label: string; unit: string; value: number | null }>
  evidenceRef: string
}

/** `research.selection` / `GET /research/selection`：解析出的对象与依据。 */
export interface SelectionResolution {
  artifactId: string
  version: number
  title: string
  snapshotId: string
  createdAt: string
  objectKind: SelectionObjectKind
  objectId: string
  objectLabel: string
  sources: ArtifactSource[]
  methods: ArtifactMethod[]
  basis: ArtifactBasis
  chart?: ArtifactChart
  claim?: ArtifactClaim
  row?: SelectionRow
  evidence: ArtifactEvidence[]
}

export interface SelectionReadResult {
  selection: SelectionResolution
  nextStep: string
}

export type DifferenceStatus = 'same' | 'changed' | 'added' | 'removed'

export interface ArtifactDifferenceEntry {
  id: string
  status: DifferenceStatus
  before?: string | null
  after?: string | null
  titleChanged?: boolean
  rowsChanged?: boolean
  valuesChanged?: boolean
  evidenceChanged?: boolean
}

export interface ArtifactDifferences {
  titleChanged: boolean
  bodyChanged: boolean
  snapshotChanged: boolean
  claims: ArtifactDifferenceEntry[]
  charts: ArtifactDifferenceEntry[]
  evidence: ArtifactDifferenceEntry[]
  sourcesChanged: boolean
  methodsChanged: boolean
}

/** 对照视图里的图表：数值只保留前 40 行，`rowCount` 是完整行数。 */
export interface ComparisonChart extends ArtifactChart {
  rowCount: number
  truncated: boolean
}

export interface ArtifactComparisonSide extends Omit<ArtifactDocument, 'charts'> {
  charts: ComparisonChart[]
}

/** 对照视图：两版内容与差异；图表只保留前 40 行，完整数据见阅读入口。 */
export interface ArtifactComparison {
  artifactId: string
  title: string
  left: ArtifactComparisonSide
  right: ArtifactComparisonSide
  differences: ArtifactDifferences
  nextStep: string
}

// --- 命令 -----------------------------------------------------------------

/**
 * `POST /research/capture`：从统计入口固定本次输入。
 *
 * 有效请求样例（`POST /dailyscreen/api/research/capture`）：
 * ```json
 * {
 *   "requestId": "capture-20261121-01",
 *   "securities": [{ "securityId": "600000.SH" }],
 *   "start": "2026-09-01",
 *   "end": "2026-11-13",
 *   "label": "统计固定输入 · 600000 浦发银行"
 * }
 * ```
 * 成功时 `result` 是 `SnapshotCaptureResult`；同 `requestId` 重放返回同一快照，
 * 换内容返回 `409 request-conflict`。
 */
export interface SnapshotCaptureRequest {
  securities: Array<{ securityId: string } | string>
  start?: string | null
  end?: string | null
  label?: string | null
  requestId?: string
}

/**
 * `POST /research/followup`：把成果版本里的选区交给指定会话。
 *
 * 有效请求样例：
 * ```json
 * {
 *   "requestId": "followup-20261121-01",
 *   "sessionId": "native-session-id",
 *   "artifactId": "artifact-0123456789ab",
 *   "version": 1,
 *   "objectKind": "row",
 *   "objectId": "chart-close:row:2"
 * }
 * ```
 * 成功时 `result` 是 `FollowupResult`，草稿正文在 `draftText`；实际发送仍由用户完成。
 */
export interface FollowupRequest extends SelectionRef {
  sessionId: string
  requestId?: string
}

export interface FollowupResult {
  requestId: string
  delivery: CollaborationDelivery
  session: CollaborationSession
  draftText: string
  artifact: { artifactId: string; version: number; title: string }
  selection: { objectKind: SelectionObjectKind; objectId: string; objectLabel: string }
  nextStep: string
}

/** 采用请求里的一行论断。 */
export interface ArtifactClaimInput {
  claimId?: string
  text: string
  evidenceRefs?: string[]
}

export interface ArtifactChartInput {
  chartId?: string
  title: string
  kind: ArtifactChart['kind']
  x: { label: string; unit?: string | null }
  categories: string[]
  series: Array<{ label: string; unit: string; values: Array<number | null> }>
  evidenceRef: string
  note?: string | null
}

export interface ArtifactEvidenceInput {
  evidenceId?: string
  kind: ArtifactEvidenceKind
  securityId?: string
  date?: string
  summary?: string | null
}

/**
 * `research.artifact.adopt` 的入参；报告修订时带已有 artifactId。
 *
 * 有效请求样例（作为 `dailyscreen_artifact` `action:"adopt"` 的参数提交）：
 * ```json
 * {
 *   "action": "adopt",
 *   "snapshotId": "snap-0123456789ab",
 *   "title": "区间收盘结构报告",
 *   "body": "固定输入显示区间收盘价整体抬高。",
 *   "claims": [
 *     { "claimId": "claim-trend", "text": "区间收盘价整体抬高。", "evidenceRefs": ["evidence-series"] }
 *   ],
 *   "charts": [
 *     {
 *       "chartId": "chart-close",
 *       "title": "收盘价走势",
 *       "kind": "line",
 *       "x": { "label": "交易日" },
 *       "categories": ["2026-11-11", "2026-11-12", "2026-11-13"],
 *       "series": [{ "label": "收盘价", "unit": "元", "values": [20.1, 20.2, 20.3] }],
 *       "evidenceRef": "evidence-series"
 *     }
 *   ],
 *   "evidence": [
 *     { "evidenceId": "evidence-series", "kind": "snapshot.security", "securityId": "000001.SZ" }
 *   ],
 *   "sources": [{ "kind": "market", "name": "tdx.raw+sina.qfq-factor", "version": "series-v1" }],
 *   "methods": [{ "methodId": "method-range", "kind": "method", "name": "区间统计", "version": "1" }]
 * }
 * ```
 */
export interface ArtifactAdoptRequest {
  snapshotId: string
  artifactId?: string
  title: string
  body: string
  changeNote?: string | null
  claims: ArtifactClaimInput[]
  charts?: ArtifactChartInput[]
  evidence: ArtifactEvidenceInput[]
  sources?: ArtifactSource[]
  methods?: ArtifactMethod[]
  requestId?: string
}

// --- 领域工具参数 ---------------------------------------------------------

/** `dailyscreen_research`：只读固定输入。 */
export interface DailyscreenResearchArgs {
  action: 'list' | 'read' | 'data'
  snapshotId?: string
  securityId?: string
  offset?: number
  limit?: number
}

/** `dailyscreen_artifact`：读取/解析成果，或基于固定输入采用一份成果。 */
export interface DailyscreenArtifactArgs extends ArtifactAdoptRequest {
  action: 'list' | 'read' | 'resolve' | 'adopt'
  artifactId?: string
  version?: number
  objectKind?: SelectionObjectKind
  objectId?: string
  offset?: number
  limit?: number
}

// --- 共享领域知识与方法（工单 07） ---------------------------------------

export type KnowledgeKind = 'knowledge' | 'method'
export type KnowledgeStatus = 'active' | 'disabled'

/** 适用范围：文字条件 + 可选证券/日期/主题；读取与采用都显示同一份。 */
export interface KnowledgeScope {
  conditions: string
  securityIds: string[]
  start: string | null
  end: string | null
  topic: string | null
}

/** 来源/案例引用：稳定身份 + 服务端解析后的人读标签。 */
export type KnowledgeRefKind = 'artifact' | 'selection' | 'snapshot' | 'knowledge' | 'method'

export interface KnowledgeRef {
  kind: KnowledgeRefKind
  label: string
  artifactId?: string
  version?: number
  objectKind?: SelectionObjectKind
  objectId?: string
  snapshotId?: string
  name?: string
  title?: string
  digest?: string
}

/** 写入时提交的引用：只带稳定身份，标签由 Core 解析。 */
export interface KnowledgeRefInput {
  kind: KnowledgeRefKind
  artifactId?: string
  version?: number
  objectKind?: SelectionObjectKind
  objectId?: string
  snapshotId?: string
  name?: string
}

/** AI 判断身份：谁在哪个会话/输入基于什么产出。 */
export interface KnowledgeAuthor {
  kind: 'agent'
  identity: 'ai_judgment'
  actorId: string
  sessionId: string | null
  inputId: string | null
  toolCallId: string | null
}

/** 有效版本摘要（列表项与写入回执共用）。 */
export interface KnowledgeItem {
  kind: KnowledgeKind
  name: string
  title: string
  description: string
  status: KnowledgeStatus
  currentVersion: number
  versionCount: number
  scope: KnowledgeScope
  sources: KnowledgeRef[]
  cases: KnowledgeRef[]
  author: KnowledgeAuthor
  digest: string
  createdAt: string
  updatedAt: string
  adoptionCount: number
  nextStep: string
}

export interface KnowledgeVersion {
  kind: KnowledgeKind
  name: string
  version: number
  status: KnowledgeStatus
  title: string
  description: string
  scope: KnowledgeScope
  sources: KnowledgeRef[]
  cases: KnowledgeRef[]
  author: KnowledgeAuthor
  digest: string
  createdAt: string
  currentVersion: number
  isCurrent: boolean
  body: string
}

/** 历史版本：旧成果按稳定引用读取当时的正文与依据。 */
export interface KnowledgeHistoryItem {
  version: number
  status: KnowledgeStatus
  title: string
  description: string
  body: string
  scope: KnowledgeScope
  sources: KnowledgeRef[]
  cases: KnowledgeRef[]
  digest: string
  createdAt: string
}

export interface KnowledgeAdoptionItem {
  adoptionId: string
  kind: KnowledgeKind
  name: string
  version: number
  contentDigest: string
  sessionId: string
  inputId: string
  identity: 'ai_judgment'
  adoptedAt: string
  scope: KnowledgeScope
  sources: KnowledgeRef[]
  cases: KnowledgeRef[]
}

/** 采用结果额外包含实际采用的正文，便于核对绑定的是哪一版内容。 */
export interface KnowledgeAdoptionDetail extends KnowledgeAdoptionItem {
  title: string
  description: string
  body: string
}

/** `GET /research/knowledge`。 */
export interface KnowledgeListResult {
  items: KnowledgeItem[]
  total: number
  offset: number
  limit: number
  nextStep: string
}

/** `GET /research/knowledge/item`：当前/指定版本、历史与采用记录。 */
export interface KnowledgeReadResult {
  knowledge: KnowledgeItem
  version: KnowledgeVersion
  history: KnowledgeHistoryItem[]
  adoptions: KnowledgeAdoptionItem[]
  nextStep: string
}

/** 写入回执：`knowledge` 是发布后的有效版本摘要。 */
export interface KnowledgeChangeResult extends KnowledgeItem {
  changed: boolean
  reason?: string
}

/** `research.knowledge.adopt` 的回执结果。 */
export interface KnowledgeAdoptionResult {
  adoption: KnowledgeAdoptionDetail
  knowledge: KnowledgeItem
  alreadyAdopted: boolean
  nextStep: string
}

/**
 * 创建/修订请求。有效样例（通过 `dailyscreen_knowledge` `action:"create"` 提交）：
 * ```json
 * {
 *   "action": "create",
 *   "kind": "method",
 *   "name": "range-breadth",
 *   "title": "区间广度复盘",
 *   "description": "先看区间涨跌分布，再看成交与换手。",
 *   "body": "1. 读取固定输入的区间统计。\n2. 对照涨跌分布与换手率。",
 *   "scope": {
 *     "conditions": "日线覆盖完整；换手率缺失时只说明不推断。",
 *     "securityIds": ["600000.SH"],
 *     "start": "2026-09-01",
 *     "end": "2026-11-13"
 *   },
 *   "sources": [{ "kind": "artifact", "artifactId": "artifact-0123456789ab", "version": 1 }],
 *   "cases": [{ "kind": "selection", "artifactId": "artifact-0123456789ab", "version": 1,
 *               "objectKind": "row", "objectId": "chart-close:row:2" }]
 * }
 * ```
 */
export interface KnowledgeSaveRequest {
  kind: KnowledgeKind
  name: string
  title: string
  description: string
  body: string
  scope: KnowledgeScope
  sources: KnowledgeRefInput[]
  cases: KnowledgeRefInput[]
  expectedVersion?: number
  requestId?: string
}

export interface KnowledgeDisableRequest {
  kind: KnowledgeKind
  name: string
  expectedVersion: number
  reason?: string
  requestId?: string
}

/** `dailyscreen_knowledge`：发现、读取、采用与授权写入。 */
export interface DailyscreenKnowledgeArgs {
  action: 'list' | 'read' | 'adopt' | 'create' | 'revise' | 'disable'
  kind?: KnowledgeKind
  name?: string
  version?: number
  query?: string
  includeDisabled?: boolean
  title?: string
  description?: string
  body?: string
  scope?: KnowledgeScope
  sources?: KnowledgeRefInput[]
  cases?: KnowledgeRefInput[]
  expectedVersion?: number
  reason?: string
  requestId?: string
  offset?: number
  limit?: number
}

// --- 错误码 ---------------------------------------------------------------

/**
 * Core 用这些码表达「这份固定输入/成果为什么读不了」；Host 原样透出，
 * 工具、路由与工作台显示同一条可定位的原因。
 */
export const RESEARCH_ERRORS = {
  snapshotNotFound: 'snapshot-not-found',
  snapshotFileMissing: 'snapshot-file-missing',
  snapshotCorrupt: 'snapshot-corrupt',
  snapshotNotFixed: 'snapshot-not-fixed',
  artifactNotFound: 'artifact-not-found',
  artifactFileMissing: 'artifact-file-missing',
  artifactCorrupt: 'artifact-corrupt',
  selectionInvalid: 'selection-invalid',
  fileWriteFailed: 'file-write-failed',
  knowledgeNotFound: 'knowledge-not-found',
  knowledgeNotAdopted: 'knowledge-not-adopted',
} as const

export type ResearchErrorCode = (typeof RESEARCH_ERRORS)[keyof typeof RESEARCH_ERRORS]

/** 一次固定输入/成果采用的单页上限；与 Python 侧常量一致。 */
export const SNAPSHOT_PREVIEW_BARS = 8
export const SNAPSHOT_DATA_PAGE = 200
export const SNAPSHOT_DATA_MAX = 1000
export const SNAPSHOT_LIST_PAGE = 20
export const ARTIFACT_LIST_PAGE = 20
/** 共享知识/方法发现默认页与单页上限；与 Python 的 knowledge_models 一致。 */
export const KNOWLEDGE_LIST_PAGE = 20
export const KNOWLEDGE_MAX_PAGE = 100

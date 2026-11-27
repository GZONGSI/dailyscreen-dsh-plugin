/**
 * 工作台的同源 HTTP 客户端：只跟插件的 `/dailyscreen/api` 打交道。
 *
 * 这里把"明确被拒"与"结果未知"分开：400/409/413/415 说明服务端看过这次内容并拒绝了它，
 * 修正后可以用新 requestId 重来；401/403、5xx、鉴权过期与传输失败都可能已经提交，
 * 必须沿用原 requestId 查回执或续跑。
 * @module client/api
 */

import {
  API_PREFIX,
  type BatchesResponse,
  type CandidateActionOutcome,
  type CandidateCleanupResult,
  type CandidateQueueResponse,
  type CandidateDetail,
  type DraftResponse,
  type ExecuteResponse,
  type ImportActionOutcome,
  type ImportBatchDetail,
  type ImportResult,
  type MarketPeriod,
  type MarketSeriesView,
  type MarketStatisticsView,
  type MarketStatusView,
  type MarketUpdateView,
  type NoteListResponse,
  type ObservationGroupsResponse,
  type ObservationStarResult,
  type ObservationView,
  type ReceiptResponse,
  type RequestsResponse,
  type SecuritySearchResponse,
  type SourceKind,
  type StagingResponse,
  type StatusPayload,
} from '../contracts/api.ts'
import {
  COLLABORATION_ERRORS,
  type BlockedExecution,
  type BlockedExecutionsResult,
  type CollaborationConflict,
  type CollaborationConflictResult,
  type CollaborationDeliverResult,
  type CollaborationHoldResult,
  type CollaborationOverview,
  type CollaborationSession,
  type CollaborationSessionRead,
  type CollaborationSessionsResult,
  type CollaborationTargetSession,
  type ConflictChoice,
  type ContextIssue,
  type ContextReadInput,
  type ContextReadResult,
  type DeliveryRequest,
  type DomainReceiptEnvelope,
  type FixReferenceRequest,
  type FixReferenceResult,
  type NativeHoldOutcome,
  type PageReference,
} from '../contracts/collaboration.ts'
import type { Command, JsonObject } from '../contracts/protocol.ts'
import {
  type MonitorDatesView,
  type MonitorHitDetail,
  type MonitorHitsView,
  type MonitorHitViewResult,
  type MonitorReviewSaveInput,
  type MonitorReviewSaveResult,
  type MonitorReviewsView,
  type MonitorReviewView,
  type MonitorRuleUpdateInput,
  type MonitorRuleUpdateResult,
  type MonitorRulesView,
  type MonitorRunResult,
  type MonitorSignalView,
  type MonitorStatusView,
} from '../contracts/monitoring.ts'
import {
  ARTIFACT_LIST_PAGE,
  KNOWLEDGE_LIST_PAGE,
  SNAPSHOT_DATA_PAGE,
  SNAPSHOT_LIST_PAGE,
  SNAPSHOT_PREVIEW_BARS,
  type ArtifactComparison,
  type ArtifactReadResult,
  type ArtifactListResult,
  type FollowupRequest,
  type FollowupResult,
  type KnowledgeKind,
  type KnowledgeListResult,
  type KnowledgeReadResult,
  type SelectionReadResult,
  type SelectionRef,
  type SnapshotCaptureRequest,
  type SnapshotCaptureResult,
  type SnapshotDataResult,
  type SnapshotListResult,
  type SnapshotReadResult,
} from '../contracts/research.ts'
import {
  type BusinessStatsView,
  type StatsClassificationDetailKind,
  type StatsClassificationItemsView,
  type StatsGranularity,
  type StatsImportItemsView,
  type StatsImportMetric,
  type StatsObservationItemsView,
  type StatsObservationKind,
} from '../contracts/statistics.ts'
import { WENCAI_ASSISTANT_BASE, type WencaiAssistantDescriptor } from '../contracts/wencai.ts'
import { noteWriteConflict } from './write-conflict.ts'

/** 一次调用失败；`status === 0` 表示连响应都没拿到（结果未知）。 */
export class ApiFailure extends Error {
  readonly status: number
  readonly code: string
  /** `write-conflict-pending` 时携带待裁决的冲突对象，供工作台提示与跳转。 */
  readonly conflict?: CollaborationConflict

  constructor(status: number, code: string, message: string, conflict?: CollaborationConflict) {
    super(message)
    this.name = 'ApiFailure'
    this.status = status
    this.code = code
    this.conflict = conflict
  }

  /**
   * 服务端看过这次内容并明确拒绝了它（400/409/413/415）：修正输入或换 requestId 即可，
   * 不可能已经写入。401/403、429、5xx 与断链都不能证明这一点，必须保留原身份。
   */
  get rejected(): boolean {
    return this.status === 400 || this.status === 409 || this.status === 413 || this.status === 415
  }
}

function readError(body: unknown, fallback: string): { code: string; message: string } {
  if (typeof body === 'object' && body !== null && 'error' in body) {
    const error = (body as { error?: { code?: unknown; message?: unknown } }).error
    if (typeof error?.message === 'string' && error.message !== '') {
      return { code: typeof error.code === 'string' ? error.code : 'error', message: error.message }
    }
  }
  return { code: 'error', message: fallback }
}

async function readJson<T>(response: Response, path: string): Promise<T> {
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const error = readError(body, `请求失败（HTTP ${response.status}）`)
    throw new ApiFailure(response.status, error.code, error.message)
  }
  return body as T
}

async function request(path: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(`${API_PREFIX}${path}`, { credentials: 'same-origin', cache: 'no-store', ...init })
  } catch (cause) {
    throw new ApiFailure(0, 'network', `连不上插件服务：${cause instanceof Error ? cause.message : String(cause)}`)
  }
}

/** 读运行准备状态。 */
export async function fetchStatus(): Promise<StatusPayload> {
  return readJson<StatusPayload>(await request('/status'), '/status')
}

/** 重新准备并启动 worker。 */
export async function retryPreparation(): Promise<StatusPayload> {
  return readJson<StatusPayload>(await request('/retry', { method: 'POST' }), '/retry')
}

/** 执行一条命令；`requestId` 由调用方持有，绝不由服务端代造。 */
export async function execute(requestId: string, command: Command): Promise<ExecuteResponse> {
  const response = await request('/execute', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId, command }),
  })
  const body = await readJson<ExecuteResponse>(response, '/execute')
  // 冲突不是传输失败：HTTP 200，但原请求未提交、没有回执。转成明确拒绝，
  // 让调用方展示原因且不自动重试；协作面板负责后续裁决。
  if (body?.status === 'conflict') {
    const conflict = readExecuteConflict(body.conflict)
    const object = conflict === null ? '同对象' : `${conflict.objectKind} ${conflict.objectId}`
    const message = `这次人工写入没有提交（${object}）：同对象仍有在途 Agent 写入，已在「协作」面板登记，等待你选择谁先做；本次请求不会自动重试。`
    noteWriteConflict({ message, conflict })
    throw new ApiFailure(409, COLLABORATION_ERRORS.conflictPending, message, conflict ?? undefined)
  }
  return body
}

/** 只接受带身份与状态的冲突对象；形状不对时退化为通用提示。 */
function readExecuteConflict(value: unknown): CollaborationConflict | null {
  if (typeof value !== 'object' || value === null) return null
  const row = value as Partial<CollaborationConflict>
  if (
    typeof row.conflictId !== 'string' ||
    typeof row.state !== 'string' ||
    typeof row.objectKind !== 'string' ||
    typeof row.objectId !== 'string'
  ) {
    return null
  }
  return row as CollaborationConflict
}

/** 按 requestId 读回执；没有回执时返回 null。 */
export async function fetchReceipt(requestId: string): Promise<ReceiptResponse | null> {
  const response = await request(`/receipt?requestId=${encodeURIComponent(requestId)}`)
  if (response.status === 404) return null
  return readJson<ReceiptResponse>(response, '/receipt')
}

/** 上传一份来源原件，得到受理时用的暂存引用。 */
export async function stageFile(name: string, kind: SourceKind, body: Blob): Promise<StagingResponse> {
  const query = `name=${encodeURIComponent(name)}&kind=${encodeURIComponent(kind)}`
  const response = await request(`/staging?${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body,
  })
  return readJson<StagingResponse>(response, '/staging')
}

/** 最近批次（摘要），可按页读取。 */
export async function listBatches(limit = 20, offset = 0): Promise<BatchesResponse> {
  return readJson<BatchesResponse>(
    await request(`/import/batches?limit=${limit}&offset=${offset}`),
    '/import/batches',
  )
}

/** 一个批次的摘要与分页逐股明细。 */
export async function fetchBatch(batchId: string, limit: number, offset: number): Promise<ImportBatchDetail> {
  const query = `batchId=${encodeURIComponent(batchId)}&limit=${limit}&offset=${offset}`
  return readJson<ImportBatchDetail>(await request(`/import/batch?${query}`), '/import/batch')
}

/** 已受理但没有回执的请求（可以按原 requestId 继续）。 */
export async function listRequests(limit = 10): Promise<RequestsResponse> {
  return readJson<RequestsResponse>(await request(`/import/requests?limit=${limit}`), '/import/requests')
}

/** 代码草稿与最近一次待处理的选股结果交接。 */
export async function fetchDraft(): Promise<DraftResponse> {
  return readJson<DraftResponse>(await request('/import/draft'), '/import/draft')
}

/** 问财页面助手包的描述（版本、文件与下载入口）。 */
export async function fetchWencaiAssistant(): Promise<WencaiAssistantDescriptor> {
  return readJson<WencaiAssistantDescriptor>(
    await request(WENCAI_ASSISTANT_BASE), WENCAI_ASSISTANT_BASE,
  )
}

/** Desktop guest 注入用的提取器源码（与页面助手共用同一份文件）。 */
export async function fetchWencaiExtractSource(): Promise<string> {
  const response = await request(`${WENCAI_ASSISTANT_BASE}/extract.js`)
  if (!response.ok) {
    throw new ApiFailure(response.status, 'assistant-unavailable', `读取问财提取器失败（HTTP ${response.status}）`)
  }
  const source = await response.text()
  if (source.trim() === '') throw new ApiFailure(0, 'assistant-unavailable', '问财提取器是空的')
  return source
}

/** 页面助手 ZIP 的字节（保存/下载前先读成 Blob）。 */
export async function fetchWencaiAssistantZip(): Promise<Blob> {
  const response = await request(`${WENCAI_ASSISTANT_BASE}.zip`)
  if (!response.ok) {
    const error = readError(await response.json().catch(() => null), `下载页面助手失败（HTTP ${response.status}）`)
    throw new ApiFailure(response.status, error.code, error.message)
  }
  return response.blob()
}

/** 候选队列：已应用条件、当前候选与完整轻量列表。 */
export async function fetchQueue(limit = 1000, offset = 0): Promise<CandidateQueueResponse> {
  return readJson<CandidateQueueResponse>(
    await request(`/candidates?limit=${limit}&offset=${offset}`),
    '/candidates',
  )
}

export async function fetchCandidate(candidateId: string, offset = 0): Promise<CandidateDetail> {
  const query = `candidateId=${encodeURIComponent(candidateId)}&offset=${offset}`
  return readJson<CandidateDetail>(await request(`/candidate?${query}`), '/candidate')
}

/** 观察组列表（含成员数量与组版本）。 */
export async function fetchObservationGroups(): Promise<ObservationGroupsResponse> {
  const first = await fetchObservationGroupPage(0)
  const groups = [...first.groups]
  let total = first.total
  while (groups.length < total) {
    const page = await fetchObservationGroupPage(groups.length)
    if (page.groups.length === 0) break
    groups.push(...page.groups)
    total = page.total
  }
  return { ...first, groups, total }
}

async function fetchObservationGroupPage(offset: number): Promise<ObservationGroupsResponse> {
  return readJson<ObservationGroupsResponse>(
    await request(`/observation/groups?offset=${offset}`), '/observation/groups',
  )
}

/** 观察工作表：组、按证券去重的列表与已保存的浏览位置。 */
export async function fetchObservationView(offset = 0): Promise<ObservationView> {
  const body = await readJson<ObservationView>(await request(`/observation?offset=${offset}`), '/observation')
  const view = readObservationView(body)
  if (view.groupTotal > view.groups.length) {
    return { ...view, groups: (await fetchObservationGroups()).groups }
  }
  return view
}

/** 按名称或代码查找已导入证券；只读，不改变任何工作区的位置。 */
export async function searchSecurities(query: string, limit = 20): Promise<SecuritySearchResponse> {
  const params = `q=${encodeURIComponent(query)}&limit=${limit}`
  return readJson<SecuritySearchResponse>(await request(`/search?${params}`), '/search')
}

/** 分页读取某证券的更早笔记。 */
export async function fetchNotes(securityId: string, offset: number, limit = 20): Promise<NoteListResponse> {
  const query = `securityId=${encodeURIComponent(securityId)}&offset=${offset}&limit=${limit}`
  return readJson<NoteListResponse>(await request(`/notes?${query}`), '/notes')
}

/** 行情覆盖与数据中心投影；逐股状态分页，更新进行中时界面按它显示进度。 */
export async function fetchMarketStatus(limit = 200, offset = 0): Promise<MarketStatusView> {
  const query = new URLSearchParams({ stockLimit: String(limit), stockOffset: String(offset) })
  return readJson<MarketStatusView>(
    await request(`/market/status?${query.toString()}`),
    '/market/status',
  )
}

/** 规范行情序列；`before` 为排他游标，用于「看更早」。 */
export async function fetchMarketSeries(
  securityId: string,
  period: MarketPeriod,
  limit: number,
  before?: string,
): Promise<MarketSeriesView> {
  const query = new URLSearchParams({
    securityId,
    period,
    limit: String(limit),
  })
  if (before !== undefined) query.set('before', before)
  return readJson<MarketSeriesView>(await request(`/market/series?${query.toString()}`), '/market/series')
}

/** 区间业务统计：只读已保存数据，不触发更新。 */
export async function fetchMarketStatistics(
  securityId: string,
  start?: string,
  end?: string,
): Promise<MarketStatisticsView> {
  const query = new URLSearchParams({ securityId })
  if (start !== undefined) query.set('start', start)
  if (end !== undefined) query.set('end', end)
  return readJson<MarketStatisticsView>(
    await request(`/market/statistics?${query.toString()}`),
    '/market/statistics',
  )
}

/** 指定轮次或最近一轮的进度与逐股结果；逐股结果分页。 */
export async function fetchMarketUpdate(
  runId?: string,
  limit = 200,
  offset = 0,
): Promise<MarketUpdateView> {
  const query = new URLSearchParams({ itemLimit: String(limit), itemOffset: String(offset) })
  if (runId !== undefined) query.set('runId', runId)
  return readJson<MarketUpdateView>(
    await request(`/market/update?${query.toString()}`),
    '/market/update',
  )
}

// --- 监控、提示与周期复盘（工单 03） --------------------------------------

/** 监控运行态：已评估交易日、规则摘要、最近一轮与待补日期。 */
export async function fetchMonitoringStatus(): Promise<MonitorStatusView> {
  return readJson<MonitorStatusView>(await request('/monitoring/status'), '/monitoring/status')
}

/**
 * 监控发布状态的轻量签名：工作台监控页签可见时轮询它，只有发布签名变化才回读。
 * 比每次读完整状态/提示便宜，也不需要借用 Market 的行情轮次推断。
 */
export async function fetchMonitoringSignal(): Promise<MonitorSignalView> {
  return readJson<MonitorSignalView>(await request('/monitoring/signal'), '/monitoring/signal')
}

/**
 * 指定起止范围内实际已评估的交易日；复盘浏览按它逐日读取。
 *
 * 日期过多时 Core 会截断并置 `truncated`，界面据此要求缩小范围，而不是静默漏读。
 */
export async function fetchMonitoringDates(start: string, end: string): Promise<MonitorDatesView> {
  const query = new URLSearchParams({ start, end })
  return readJson<MonitorDatesView>(
    await request(`/monitoring/dates?${query.toString()}`),
    '/monitoring/dates',
  )
}

/** 某评估日的合并提示；`date` 缺省时由 Core 取最近一个已评估交易日。 */
export async function fetchMonitoringHits(
  input: {
    date?: string
    ruleKey?: string
    securityId?: string
    groupId?: string
    includeViewed?: boolean
    offset?: number
    limit?: number
  } = {},
): Promise<MonitorHitsView> {
  const query = new URLSearchParams()
  if (input.date !== undefined) query.set('date', input.date)
  if (input.ruleKey !== undefined) query.set('ruleKey', input.ruleKey)
  if (input.securityId !== undefined) query.set('securityId', input.securityId)
  if (input.groupId !== undefined) query.set('groupId', input.groupId)
  if (input.includeViewed !== undefined) query.set('includeViewed', String(input.includeViewed))
  if (input.offset !== undefined) query.set('offset', String(input.offset))
  if (input.limit !== undefined) query.set('limit', String(input.limit))
  const suffix = query.toString() === '' ? '' : `?${query.toString()}`
  return readJson<MonitorHitsView>(
    await request(`/monitoring/hits${suffix}`),
    '/monitoring/hits',
  )
}

/** 一条提示的完整依据（行情覆盖、前次结果与被复盘引用情况）。 */
export async function fetchMonitoringHit(
  date: string,
  subjectKind: 'security' | 'group',
  subjectId: string,
): Promise<MonitorHitDetail> {
  const query = new URLSearchParams({ date, subjectKind, subjectId })
  return readJson<MonitorHitDetail>(
    await request(`/monitoring/hit?${query.toString()}`),
    '/monitoring/hit',
  )
}

/** 六条监控规则的最新版本。 */
export async function fetchMonitoringRules(): Promise<MonitorRulesView> {
  return readJson<MonitorRulesView>(await request('/monitoring/rules'), '/monitoring/rules')
}

/** 已留存的周期复盘列表（按留存时间倒序）；结果按留存时的结果 ID 读回。 */
export async function fetchMonitoringReviews(
  offset = 0,
  limit = 20,
): Promise<MonitorReviewsView> {
  const query = `offset=${offset}&limit=${limit}`
  return readJson<MonitorReviewsView>(
    await request(`/monitoring/reviews?${query}`),
    '/monitoring/reviews',
  )
}

/** 一次留存复盘的详情：当时的条件、摘要与按结果 ID 读回的提示行。 */
export async function fetchMonitoringReview(reviewId: string): Promise<MonitorReviewView> {
  return readJson<MonitorReviewView>(
    await request(`/monitoring/review?reviewId=${encodeURIComponent(reviewId)}`),
    '/monitoring/review',
  )
}

/**
 * 一次领域写命令的响应体：路由按 `execute` 信封返回，业务结果在 `result` 里。
 * 与 `/execute` 共用同一错误映射；没有 `result` 的响应不能当成成功。
 */
async function postMonitoringCommand<T>(
  path: string,
  requestId: string,
  input?: object,
): Promise<T> {
  const response = await request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input === undefined ? { requestId } : { requestId, ...input }),
  })
  const body = await readJson<{ result?: unknown }>(response, path)
  const result = body?.result
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    throw new ApiFailure(0, 'invalid-result', `${path} 没有返回业务结果；请按原 requestId 读回执核对`)
  }
  return result as T
}

/** 按需运行监控评估；同一 requestId 重试不会重复发布结果。 */
export async function runMonitoring(
  requestId: string,
  input: { targetDate?: string; ruleKeys?: string[]; pendingDays?: number } = {},
): Promise<MonitorRunResult> {
  return postMonitoringCommand<MonitorRunResult>('/monitoring/run', requestId, input)
}

/** 调整规则配置并生成新版本；`expectedVersion` 过期时返回 409 `state-conflict`。 */
export async function updateMonitorRule(
  requestId: string,
  input: MonitorRuleUpdateInput,
): Promise<MonitorRuleUpdateResult> {
  return postMonitoringCommand<MonitorRuleUpdateResult>(
    '/monitoring/rule/update',
    requestId,
    input,
  )
}

/** 留存一次周期复盘，固定当时实际采用的结果 ID。 */
export async function saveMonitoringReview(
  requestId: string,
  input: MonitorReviewSaveInput,
): Promise<MonitorReviewSaveResult> {
  return postMonitoringCommand<MonitorReviewSaveResult>(
    '/monitoring/review/save',
    requestId,
    input,
  )
}

/** 记录“已浏览”某条提示；不改变结果或列表位置。 */
export async function markMonitoringHitViewed(
  requestId: string,
  input: { targetDate: string; subjectKind: 'security' | 'group'; subjectId: string },
): Promise<MonitorHitViewResult> {
  return postMonitoringCommand<MonitorHitViewResult>(
    '/monitoring/hit/view',
    requestId,
    input,
  )
}

// --- 业务统计（工单 04） --------------------------------------------------

/** 三类业务统计的汇总与日/周/月分桶；`groupId` 只影响观察组视图。 */
export async function fetchBusinessStats(input: {
  start: string
  end: string
  granularity: StatsGranularity
  groupId?: string
}): Promise<BusinessStatsView> {
  const query = new URLSearchParams({
    start: input.start,
    end: input.end,
    granularity: input.granularity,
  })
  if (input.groupId !== undefined && input.groupId !== '') query.set('groupId', input.groupId)
  return readJson<BusinessStatsView>(
    await request(`/stats/business?${query.toString()}`),
    '/stats/business',
  )
}

/** 导入统计某个数字的构成：批次、每日入选、来源或重复行。 */
export async function fetchStatsImportItems(input: {
  start: string
  end: string
  metric: StatsImportMetric
  offset?: number
  limit?: number
}): Promise<StatsImportItemsView> {
  const query = new URLSearchParams({
    start: input.start,
    end: input.end,
    metric: input.metric,
  })
  if (input.offset !== undefined) query.set('offset', String(input.offset))
  if (input.limit !== undefined) query.set('limit', String(input.limit))
  return readJson<StatsImportItemsView>(
    await request(`/stats/import/items?${query.toString()}`),
    '/stats/import/items',
  )
}

/** 归类统计明细：期间动作、某个期末的状态、涉及证券或首次入队候选。 */
export async function fetchStatsClassificationItems(input: {
  start: string
  end: string
  kind: StatsClassificationDetailKind
  action?: string
  state?: string
  stateAt?: string
  offset?: number
  limit?: number
}): Promise<StatsClassificationItemsView> {
  const query = new URLSearchParams({ start: input.start, end: input.end, kind: input.kind })
  if (input.action !== undefined && input.action !== '') query.set('action', input.action)
  if (input.state !== undefined && input.state !== '') query.set('state', input.state)
  if (input.stateAt !== undefined && input.stateAt !== '') query.set('stateAt', input.stateAt)
  if (input.offset !== undefined) query.set('offset', String(input.offset))
  if (input.limit !== undefined) query.set('limit', String(input.limit))
  return readJson<StatsClassificationItemsView>(
    await request(`/stats/classification/items?${query.toString()}`),
    '/stats/classification/items',
  )
}

/** 观察组统计明细：加入、移出或跨组移动。 */
export async function fetchStatsObservationItems(input: {
  start: string
  end: string
  kind: StatsObservationKind
  groupId?: string
  stateAt?: string
  offset?: number
  limit?: number
}): Promise<StatsObservationItemsView> {
  const query = new URLSearchParams({ start: input.start, end: input.end, kind: input.kind })
  if (input.groupId !== undefined && input.groupId !== '') query.set('groupId', input.groupId)
  if (input.stateAt !== undefined && input.stateAt !== '') query.set('stateAt', input.stateAt)
  if (input.offset !== undefined) query.set('offset', String(input.offset))
  if (input.limit !== undefined) query.set('limit', String(input.limit))
  return readJson<StatsObservationItemsView>(
    await request(`/stats/observation/items?${query.toString()}`),
    '/stats/observation/items',
  )
}

/**
 * 设置某证券在目标观察组内的星标与关注理由（工单 03）。
 *
 * 走通用 `/execute` 的 `observation.star.set`；`expectedRevision` 是该组原先读到的
 * 版本，过期返回 409 `state-conflict`，调用方须重新读取组关系后再提交。
 */
export async function setObservationStar(
  requestId: string,
  input: {
    groupId: string
    securityId: string
    starred: boolean
    reason?: string | null
    expectedRevision: number
  },
): Promise<ObservationStarResult> {
  const response = await execute(requestId, {
    name: 'observation.star.set',
    input: { ...input } as JsonObject,
  })
  const result = response.result as unknown as Partial<ObservationStarResult> | null | undefined
  if (
    typeof result?.groupId !== 'string' ||
    typeof result.securityId !== 'string' ||
    typeof result.starred !== 'boolean'
  ) {
    throw new ApiFailure(0, 'invalid-result', '星标结果的结构不完整；请刷新后用原 requestId 读回执核对')
  }
  return result as ObservationStarResult
}

// --- 研究与成果（工单 06） -----------------------------------------------

/** 从统计入口固定本次输入；`requestId` 是这次采集的幂等身份。 */
export async function captureSnapshot(
  input: SnapshotCaptureRequest,
  requestId: string,
): Promise<SnapshotCaptureResult> {
  const body = await readJson<SnapshotCaptureResult>(
    await request('/research/capture', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...input, requestId }),
    }),
    '/research/capture',
  )
  const result = body as unknown as SnapshotCaptureResult & { result?: SnapshotCaptureResult }
  // 路由按 execute 返回，业务结果在 result 里；没有 result 的响应不能当作成功。
  const payload = (result?.result ?? result) as SnapshotCaptureResult
  if (typeof payload?.snapshotId !== 'string' || !Array.isArray(payload?.securities)) {
    throw new ApiFailure(0, 'invalid-result', '固定输入结果的结构不完整；请在成果页核对是否已登记')
  }
  return payload
}

export async function listSnapshots(
  limit = SNAPSHOT_LIST_PAGE,
  offset = 0,
): Promise<SnapshotListResult> {
  const body = await readJson<SnapshotListResult>(
    await request(`/research/snapshots?limit=${limit}&offset=${offset}`),
    '/research/snapshots',
  )
  if (!Array.isArray(body?.items)) {
    throw new ApiFailure(0, 'invalid-result', '固定输入列表的结构不完整，请重新读取')
  }
  return body
}

/** 摘要 + 预览；预览是有意截断的，完整数据用 `fetchSnapshotData` 按页读取。 */
export async function fetchSnapshot(
  snapshotId: string,
  previewLimit = SNAPSHOT_PREVIEW_BARS,
): Promise<SnapshotReadResult> {
  const query = new URLSearchParams({ snapshotId, previewLimit: String(previewLimit) })
  const body = await readJson<SnapshotReadResult>(
    await request(`/research/snapshot?${query.toString()}`),
    '/research/snapshot',
  )
  if (typeof body?.snapshot?.snapshotId !== 'string' || !Array.isArray(body?.securities)) {
    throw new ApiFailure(0, 'invalid-result', '固定输入读取结果的结构不完整，请重新读取')
  }
  return body
}

export async function fetchSnapshotData(
  snapshotId: string,
  securityId: string,
  offset = 0,
  limit = SNAPSHOT_DATA_PAGE,
): Promise<SnapshotDataResult> {
  const query = new URLSearchParams({
    snapshotId,
    securityId,
    offset: String(offset),
    limit: String(limit),
  })
  const body = await readJson<SnapshotDataResult>(
    await request(`/research/snapshot/data?${query.toString()}`),
    '/research/snapshot/data',
  )
  if (!Array.isArray(body?.bars) || typeof body?.total !== 'number') {
    throw new ApiFailure(0, 'invalid-result', '固定输入完整数据的结构不完整，请重新读取')
  }
  return body
}

export async function listArtifacts(
  limit = ARTIFACT_LIST_PAGE,
  offset = 0,
): Promise<ArtifactListResult> {
  const body = await readJson<ArtifactListResult>(
    await request(`/research/artifacts?limit=${limit}&offset=${offset}`),
    '/research/artifacts',
  )
  if (!Array.isArray(body?.items)) {
    throw new ApiFailure(0, 'invalid-result', '成果列表的结构不完整，请重新读取')
  }
  return body
}

/** 读取一个具体版本（缺省最新）；版本文件缺失/损坏时由服务端给出可定位错误。 */
export async function fetchArtifact(artifactId: string, version?: number): Promise<ArtifactReadResult> {
  const query = new URLSearchParams({ artifactId })
  if (version !== undefined) query.set('version', String(version))
  const body = await readJson<ArtifactReadResult>(
    await request(`/research/artifact?${query.toString()}`),
    '/research/artifact',
  )
  if (typeof body?.artifact?.artifactId !== 'string' || !Array.isArray(body?.versions)) {
    throw new ApiFailure(0, 'invalid-result', '成果读取结果的结构不完整，请重新读取')
  }
  return body
}

/** 按成果版本与对象稳定标识解析选区（续谈确认框用）。 */
export async function fetchSelection(ref: SelectionRef): Promise<SelectionReadResult> {
  const query = new URLSearchParams({
    artifactId: ref.artifactId,
    version: String(ref.version),
    objectKind: ref.objectKind,
    objectId: ref.objectId,
  })
  const body = await readJson<SelectionReadResult>(
    await request(`/research/selection?${query.toString()}`),
    '/research/selection',
  )
  if (typeof body?.selection?.objectId !== 'string') {
    throw new ApiFailure(0, 'invalid-result', '选区解析结果的结构不完整，请重新选择')
  }
  return body
}

export async function fetchComparison(
  artifactId: string,
  left: number,
  right: number,
): Promise<ArtifactComparison> {
  const query = new URLSearchParams({
    artifactId,
    left: String(left),
    right: String(right),
  })
  const body = await readJson<ArtifactComparison>(
    await request(`/research/compare?${query.toString()}`),
    '/research/compare',
  )
  if (typeof body?.left?.version !== 'number' || typeof body?.differences !== 'object') {
    throw new ApiFailure(0, 'invalid-result', '版本对照结果的结构不完整，请重新读取')
  }
  return body
}

/** 发现有效共享知识/方法；默认只看有效版本，`includeDisabled` 用于核对停用状态。 */
export async function listKnowledge(
  options: { kind?: KnowledgeKind; query?: string; includeDisabled?: boolean; limit?: number; offset?: number } = {},
): Promise<KnowledgeListResult> {
  const query = new URLSearchParams({
    limit: String(options.limit ?? KNOWLEDGE_LIST_PAGE),
    offset: String(options.offset ?? 0),
  })
  if (options.kind !== undefined) query.set('kind', options.kind)
  if (options.query !== undefined && options.query !== '') query.set('query', options.query)
  if (options.includeDisabled === true) query.set('includeDisabled', 'true')
  const body = await readJson<KnowledgeListResult>(
    await request(`/research/knowledge?${query.toString()}`),
    '/research/knowledge',
  )
  if (!Array.isArray(body?.items)) {
    throw new ApiFailure(0, 'invalid-result', '共享知识/方法列表的结构不完整，请重新读取')
  }
  return body
}

/** 读取一个知识/方法版本；旧成果按当时的版本号读回正文与依据。 */
export async function fetchKnowledge(
  kind: KnowledgeKind,
  name: string,
  version?: number,
): Promise<KnowledgeReadResult> {
  const query = new URLSearchParams({ kind, name })
  if (version !== undefined) query.set('version', String(version))
  const body = await readJson<KnowledgeReadResult>(
    await request(`/research/knowledge/item?${query.toString()}`),
    '/research/knowledge/item',
  )
  if (typeof body?.knowledge?.name !== 'string' || typeof body?.version?.body !== 'string') {
    throw new ApiFailure(0, 'invalid-result', '共享知识/方法读取结果的结构不完整，请重新读取')
  }
  return body
}

/**
 * 把成果版本里的选区交给指定会话；草稿正文由 Host 生成。
 * `requestId` 是这次交付的幂等身份，失败重试必须沿用同一个值。
 */
export async function deliverFollowup(
  input: FollowupRequest,
  requestId?: string,
): Promise<FollowupResult> {
  const payload = requestId === undefined || requestId === '' ? input : { ...input, requestId }
  const body = await readJson<FollowupResult>(
    await request('/research/followup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }),
    '/research/followup',
  )
  const result = (body as unknown as { result?: FollowupResult }).result ?? body
  const draftText = typeof result?.draftText === 'string' && result.draftText !== ''
    ? result.draftText
    : result?.delivery?.draftText
  if (
    typeof draftText !== 'string' || draftText === '' ||
    typeof result?.delivery?.sessionId !== 'string' ||
    typeof result?.session?.sessionId !== 'string'
  ) {
    throw new ApiFailure(0, 'invalid-result', '续谈交付的结构不完整；交付可能已登记，请在协作面板核对')
  }
  return { ...result, draftText }
}

/** 观察结果的结构校验：缺字段时明确报错，不把半份视图当成新位置。 */
function readObservationView(candidate: ObservationView): ObservationView {
  if (
    !Array.isArray(candidate?.groups) ||
    !Array.isArray(candidate?.stocks) ||
    typeof candidate?.total !== 'number' ||
    typeof candidate?.state?.sort !== 'string' ||
    typeof candidate?.navigationRevision !== 'number'
  ) {
    throw new ApiFailure(0, 'invalid-result', '观察列表的结构不完整，请重新读取')
  }
  return candidate
}

/** 把 `execute` 的结果读成导入结果；结构不对就当成不可用结果，而不是静默当成功。 */
export function readImportResult(result: JsonObject): ImportResult {
  const candidate = result as unknown as ImportResult
  if (
    typeof candidate?.requestId !== 'string' ||
    typeof candidate?.importDate !== 'string' ||
    !Array.isArray(candidate?.sources)
  ) {
    throw new ApiFailure(0, 'invalid-result', '导入结果的结构不完整，请刷新后用原 requestId 读回')
  }
  return candidate
}

/** 批次内确认/重试的回执；结构不对同样明确报错，不当成成功。 */
export function readActionOutcome(result: JsonObject): ImportActionOutcome {
  const candidate = result as unknown as ImportActionOutcome
  if (
    typeof candidate?.requestId !== 'string' ||
    typeof candidate?.batchId !== 'string' ||
    typeof candidate?.importDate !== 'string' ||
    (candidate?.outcome !== 'resolved' && candidate?.outcome !== 'awaiting') ||
    typeof candidate?.batch?.status !== 'string'
  ) {
    throw new ApiFailure(0, 'invalid-result', '这次确认的结果结构不完整，请刷新后用原 requestId 读回')
  }
  return candidate
}

/** 归类命令的浏览结果；结构不对就明确报错，不把半份数据当成新位置。 */
export function readCandidateQueue(result: JsonObject): CandidateQueueResponse {
  const candidate = result as unknown as CandidateQueueResponse
  if (
    !Array.isArray(candidate?.items) ||
    typeof candidate?.cursor !== 'number' ||
    typeof candidate?.navigationRevision !== 'number' ||
    typeof candidate?.ended !== 'boolean'
  ) {
    throw new ApiFailure(0, 'invalid-result', '归类结果的结构不完整，请重新读取候选队列')
  }
  return candidate
}

/** 单股/批量动作的回执结果。 */
export function readCandidateAction(result: JsonObject): CandidateActionOutcome {
  const candidate = result as unknown as CandidateActionOutcome
  if (
    typeof candidate?.requestId !== 'string' ||
    typeof candidate?.action !== 'string' ||
    !Array.isArray(candidate?.results) ||
    typeof candidate?.succeeded !== 'number' ||
    typeof candidate?.failed !== 'number'
  ) {
    throw new ApiFailure(0, 'invalid-result', '归类动作的结果结构不完整，请刷新后用原 requestId 读回')
  }
  return candidate
}

/** 清理待归类池的回执结果。 */
export function readCandidateCleanup(result: JsonObject): CandidateCleanupResult {
  const candidate = result as unknown as CandidateCleanupResult
  if (typeof candidate?.requestId !== 'string' || typeof candidate?.cleared !== 'number') {
    throw new ApiFailure(0, 'invalid-result', '清理结果的结构不完整，请刷新后用原 requestId 读回')
  }
  return candidate
}

// --- 协作（工单 05） -----------------------------------------------------

/** 会话选择列表：优先读宿主目录；拿不到时由响应里的原因说明下一步。 */
export async function fetchCollaborationSessions(): Promise<CollaborationSessionsResult> {
  const body = await readJson<CollaborationSessionsResult>(
    await request('/collaboration/sessions'),
    '/collaboration/sessions',
  )
  if (!Array.isArray(body?.items)) {
    throw new ApiFailure(0, 'invalid-result', '会话列表的结构不完整，请重新读取')
  }
  return {
    items: body.items.flatMap(readTargetSession),
    ...(typeof body.reason === 'string' && body.reason !== '' ? { reason: body.reason } : {}),
  }
}

function readTargetSession(value: unknown): CollaborationTargetSession[] {
  if (typeof value !== 'object' || value === null) return []
  const row = value as Partial<CollaborationTargetSession>
  if (typeof row.sessionId !== 'string' || row.sessionId === '') return []
  return [{
    sessionId: row.sessionId,
    title: typeof row.title === 'string' && row.title !== '' ? row.title : null,
    updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : null,
    live: row.live === true,
    linked: row.linked === true,
    held: row.held === true,
  }]
}

/** 已关联会话、在途写入与待裁决冲突的工作台投影。 */
export async function fetchCollaborationOverview(): Promise<CollaborationOverview> {
  const body = await readJson<CollaborationOverview>(
    await request('/collaboration/overview'),
    '/collaboration/overview',
  )
  if (
    !Array.isArray(body?.sessions) ||
    !Array.isArray(body?.conflicts) ||
    !Array.isArray(body?.writes)
  ) {
    throw new ApiFailure(0, 'invalid-result', '协作状态的结构不完整，请重新读取')
  }
  // 旧 Core 不带事实版本：回空串，轮询仍按原有计数比较，不把缺失当结构错误。
  return {
    ...body,
    factsRevision: typeof body.factsRevision === 'string' ? body.factsRevision : '',
  }
}

/**
 * 登记一次对象交付；草稿正文由 Host 生成，浏览器负责把它填进原生草稿。
 * `requestId` 是这次交付的幂等身份：失败重试必须沿用同一个值，否则会重复登记。
 */
export async function deliverToSession(
  input: DeliveryRequest,
  requestId?: string,
): Promise<CollaborationDeliverResult> {
  const payload = requestId === undefined || requestId === ''
    ? input
    : { ...input, requestId }
  const body = await readJson<CollaborationDeliverResult>(
    await request('/collaboration/deliver', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }),
    '/collaboration/deliver',
  )
  const draftText = typeof body?.draftText === 'string' && body.draftText !== ''
    ? body.draftText
    : body?.delivery?.draftText
  if (
    typeof draftText !== 'string' || draftText === '' ||
    typeof body?.delivery?.sessionId !== 'string' ||
    typeof body?.session?.sessionId !== 'string'
  ) {
    throw new ApiFailure(0, 'invalid-result', '交付结果的结构不完整；交付可能已登记，请在协作面板核对')
  }
  return { delivery: body.delivery, session: body.session, draftText }
}

/** 手动挂起：Core 保留 `held`，Host 再让原生队列停在这个会话。 */
export async function holdCollaborationSession(sessionId: string, reason: string): Promise<CollaborationHoldResult> {
  return readHoldResult(await request('/collaboration/hold', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, reason }),
  }), '/collaboration/hold')
}

/** 显式继续：解除 `held`，原生队列按宿主实际状态处理。 */
export async function resumeCollaborationSession(sessionId: string): Promise<CollaborationHoldResult> {
  return readHoldResult(await request('/collaboration/resume', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId }),
  }), '/collaboration/resume')
}

async function readHoldResult(response: Response, path: string): Promise<CollaborationHoldResult> {
  const body = await readJson<CollaborationHoldResult>(response, path)
  if (typeof body?.session?.sessionId !== 'string') {
    throw new ApiFailure(0, 'invalid-result', '挂起结果的结构不完整，请重新读取协作状态')
  }
  const native = readNativeHold(body.native)
  return native === undefined ? { session: body.session } : { session: body.session, native }
}

function readNativeHold(value: unknown): NativeHoldOutcome | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as { held?: unknown; reason?: unknown }
  if (typeof record.held !== 'boolean') return undefined
  return {
    held: record.held,
    ...(typeof record.reason === 'string' && record.reason !== '' ? { reason: record.reason } : {}),
  }
}

// --- 原生页面对象引用（工单 01） -----------------------------------------

/** 插入时固定页面对象与条件；同一会话内同对象同条件复用同一个 refId。 */
export async function fixPageReference(input: FixReferenceRequest): Promise<FixReferenceResult> {
  const body = await readJson<FixReferenceResult>(
    await request('/collaboration/reference', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    }),
    '/collaboration/reference',
  )
  return readFixedReference(body, '/collaboration/reference')
}

/**
 * 读取一条引用的模型可见序列化文本。发送前的序列化走这里：
 * 失败即抛出，由宿主保留草稿，绝不降级成不可读的文本发出去。
 */
export async function fetchPageReference(refId: string): Promise<FixReferenceResult> {
  return readFixedReference(
    await readJson<FixReferenceResult>(
      await request(`/collaboration/reference?refId=${encodeURIComponent(refId)}`),
      '/collaboration/reference',
    ),
    '/collaboration/reference',
  )
}

function readFixedReference(body: FixReferenceResult, path: string): FixReferenceResult {
  const reference = readPageReference(body?.reference)
  if (reference === null || typeof body?.serialized !== 'string' || body.serialized === '') {
    throw new ApiFailure(0, 'invalid-result', `${path} 返回的引用结构不完整，请重新插入引用`)
  }
  return { reference, serialized: body.serialized }
}

function readPageReference(value: unknown): PageReference | null {
  if (typeof value !== 'object' || value === null) return null
  const row = value as Partial<PageReference>
  if (
    typeof row.refId !== 'string' || row.refId === '' ||
    typeof row.sessionId !== 'string' || row.sessionId === '' ||
    typeof row.label !== 'string' || row.label === '' ||
    typeof row.object !== 'object' || row.object === null
  ) {
    return null
  }
  return row as PageReference
}

/** 读回一条原生消息实际采用的引用依据；`contextRef` 可只取其中一条。 */
export async function fetchCollaborationContext(input: ContextReadInput): Promise<ContextReadResult> {
  const params = new URLSearchParams({ sessionId: input.sessionId })
  if (input.nativeMessageId !== undefined && input.nativeMessageId !== '') {
    params.set('nativeMessageId', input.nativeMessageId)
  }
  if (input.contextRef !== undefined && input.contextRef !== '') {
    params.set('contextRef', input.contextRef)
  }
  const body = await readJson<ContextReadResult>(
    await request(`/collaboration/context?${params.toString()}`),
    '/collaboration/context',
  )
  if (!Array.isArray(body?.bindings)) {
    throw new ApiFailure(0, 'invalid-result', '引用依据的结构不完整，请重新读取')
  }
  return {
    sessionId: typeof body.sessionId === 'string' ? body.sessionId : input.sessionId,
    nativeMessageId: typeof body.nativeMessageId === 'string' ? body.nativeMessageId : null,
    bindings: body.bindings,
  }
}

/** 读一条会话的协作状态（挂起、在途写入、冲突）；用于会话内的挂起入口。 */
export async function fetchCollaborationSession(sessionId: string): Promise<CollaborationSessionRead> {
  const body = await readJson<CollaborationSessionRead>(
    await request(`/collaboration/session?sessionId=${encodeURIComponent(sessionId)}`),
    '/collaboration/session',
  )
  if (typeof body?.session?.sessionId !== 'string') {
    throw new ApiFailure(0, 'invalid-result', '会话协作状态的结构不完整，请重新读取')
  }
  return {
    session: body.session,
    deliveries: Array.isArray(body.deliveries) ? body.deliveries : [],
    inputs: Array.isArray(body.inputs) ? body.inputs : [],
    writes: Array.isArray(body.writes) ? body.writes : [],
    conflicts: Array.isArray(body.conflicts) ? body.conflicts : [],
  }
}

/** 登记冲突裁决；选择人工优先时返回仍需等待的在途写入，或在无在途时直接收尾。 */
export async function chooseCollaborationConflict(
  conflictId: string,
  choice: ConflictChoice,
): Promise<CollaborationConflictResult> {
  const body = await readJson<CollaborationConflictResult>(
    await request('/collaboration/conflict', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'choose', conflictId, choice }),
    }),
    '/collaboration/conflict',
  )
  if (typeof body?.conflict?.conflictId !== 'string' || typeof body?.conflict?.state !== 'string') {
    throw new ApiFailure(0, 'invalid-result', '冲突裁决结果的结构不完整，请刷新协作状态核对')
  }
  const receipt = readReceiptEnvelope(body.receipt)
  const sessions = readConflictSessions(body.sessions, body.session)
  return {
    conflict: body.conflict,
    inflight: Array.isArray(body.inflight) ? body.inflight : [],
    session: readConflictSession(body.session) ?? sessions[0] ?? null,
    ...(sessions.length === 0 ? {} : { sessions }),
    ...(body.nativeHolds === undefined ? {} : { nativeHolds: body.nativeHolds }),
    ...(receipt === undefined ? {} : { receipt }),
  }
}

function readConflictSession(value: unknown): CollaborationSession | null {
  if (typeof value !== 'object' || value === null) return null
  const row = value as Partial<CollaborationSession>
  return typeof row.sessionId === 'string' ? row as CollaborationSession : null
}

/** choose/commit 的多会话结果；旧 Host 只给 session 时回退成一条。 */
function readConflictSessions(value: unknown, fallback: unknown): CollaborationSession[] {
  const sessions: CollaborationSession[] = []
  const seen = new Set<string>()
  for (const entry of Array.isArray(value) ? value : []) {
    const session = readConflictSession(entry)
    if (session === null || seen.has(session.sessionId)) continue
    seen.add(session.sessionId)
    sessions.push(session)
  }
  if (sessions.length === 0) {
    const single = readConflictSession(fallback)
    if (single !== null) sessions.push(single)
  }
  return sessions
}

function readReceiptEnvelope(value: unknown): DomainReceiptEnvelope | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as { requestId?: unknown; status?: unknown; receipt?: unknown; result?: unknown }
  if (typeof record.requestId !== 'string' || typeof record.status !== 'string') return undefined
  return {
    requestId: record.requestId,
    status: record.status,
    receipt: typeof record.receipt === 'object' && record.receipt !== null
      ? record.receipt as Record<string, unknown>
      : {},
    result: typeof record.result === 'object' && record.result !== null
      ? record.result as Record<string, unknown>
      : {},
  }
}

/** 结算后按最新事实提交人工动作；在途未结算时服务端返回 409 `agent-still-writing`。 */
export async function commitCollaborationConflict(conflictId: string): Promise<CollaborationConflictResult> {
  const body = await readJson<CollaborationConflictResult>(
    await request('/collaboration/conflict', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'commit', conflictId }),
    }),
    '/collaboration/conflict',
  )
  const sessions = readConflictSessions(body.sessions, body.session)
  const session = readConflictSession(body.session) ?? sessions[0] ?? null
  if (typeof body?.conflict?.conflictId !== 'string' || session === null) {
    throw new ApiFailure(0, 'invalid-result', '人工提交结果的结构不完整，请刷新协作状态核对')
  }
  const receipt = readReceiptEnvelope(body.receipt)
  return {
    conflict: body.conflict,
    inflight: Array.isArray(body.inflight) ? body.inflight : [],
    session,
    ...(sessions.length === 0 ? {} : { sessions }),
    ...(body.nativeHolds === undefined ? {} : { nativeHolds: body.nativeHolds }),
    ...(receipt === undefined ? {} : { receipt }),
  }
}

/** 最近被 `pre-step` 拦下的执行：只做诊断，不影响其它协作区域。 */
export async function fetchCollaborationBlocked(): Promise<BlockedExecutionsResult> {
  const body = await readJson<BlockedExecutionsResult>(
    await request('/collaboration/blocked'),
    '/collaboration/blocked',
  )
  if (!Array.isArray(body?.blocked)) {
    throw new ApiFailure(0, 'invalid-result', '被拦下的执行列表结构不完整，请重新读取')
  }
  const contextIssues = Array.isArray(body.contextIssues) ? body.contextIssues.flatMap(readContextIssue) : []
  return {
    blocked: body.blocked.flatMap(readBlockedExecution),
    ...(contextIssues.length === 0 ? {} : { contextIssues }),
  }
}

function readContextIssue(value: unknown): ContextIssue[] {
  if (typeof value !== 'object' || value === null) return []
  const row = value as Partial<ContextIssue>
  if (
    typeof row.sessionId !== 'string' ||
    typeof row.nativeMessageId !== 'string' ||
    typeof row.contextRef !== 'string' ||
    typeof row.reason !== 'string'
  ) {
    return []
  }
  return [{
    at: typeof row.at === 'string' ? row.at : '',
    sessionId: row.sessionId,
    nativeMessageId: row.nativeMessageId,
    contextRef: row.contextRef,
    reason: row.reason,
  }]
}

function readBlockedExecution(value: unknown): BlockedExecution[] {
  if (typeof value !== 'object' || value === null) return []
  const row = value as Partial<BlockedExecution>
  if (typeof row.sessionId !== 'string' || typeof row.reason !== 'string') return []
  return [{
    sessionId: row.sessionId,
    messageIds: Array.isArray(row.messageIds)
      ? row.messageIds.filter((id): id is string => typeof id === 'string')
      : [],
    reason: row.reason,
    at: typeof row.at === 'string' ? row.at : '',
  }]
}

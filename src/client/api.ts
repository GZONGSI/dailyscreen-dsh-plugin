/**
 * 工作台的同源 HTTP 客户端：只跟插件的 `/dailyscreen/api` 打交道。
 *
 * 这里把"明确被拒"与"结果未知"分开：400/409/413/415 说明服务端看过这次内容并拒绝了它，
 * 修正后可以用新 requestId 重来；401/403、5xx、鉴权过期与传输失败都可能已经提交，
 * 必须沿用原 requestId 查回执或续跑。
 * @module client/api
 */

import {
  type ResearchMethod, type ResearchKind, type LocalResearchFile, type ResearchFileDescription, type ResearchFileRequest, type ResearchTextFile,
} from '../contracts/research.ts'
import {
  API_PREFIX,
  type SecurityRecords,
  type BatchesResponse,
  type CandidateActionOutcome,
  type CandidateQueueResponse,
  type CandidateDetail,
  type ObservationSecurity,
  type ObservationSecurityDetail,
  type CoreRecoverRequest,
  type PendingHandoff,
  type ExecuteResponse,
  type ImportActionOutcome,
  type ImportBatchDetail,
  type ImportResult,
  type MarketPeriod,
  type MarketSeriesView,
  type MarketStatusView,
  type MarketUpdateView,
  type NoteListResponse,
  type ObservationGroupDeletePreview,
  type ObservationGroupsResponse,
  type ObservationStarResult,
  type ObservationView,
  type PendingOperationView,
  type PendingOperationsResponse,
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
  type MonitorGridView,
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

export type BusinessMode = 'read' | 'smart' | 'auto'
export interface BusinessState {
  mode: BusinessMode
  plan: null | { id: string; status: string; total: number; done: number; items?: never } | {
    createdAt: string; recoverable: number; undo?: string; partial?: boolean
    id: string; status: string; count: number; total: number; done: number; remaining: number; failed: number
    unchanged: number; source: string; intent: string; error?: string; market?: { full: boolean; securityIds: string[] }
    items: { item: Record<string, unknown>; before: Record<string, unknown>; effect: Record<string, unknown>
      requestId: string; committedAt?: string; failure?: string; started?: string; restoredBy?: string; unavailable?: string }[]
    skipped: Record<string, unknown>[]
  }
}

export type OperationRecord = Extract<BusinessState['plan'], { items: unknown[] }> & { sessionId: string }

export async function businessHistory(sessionId?: string) {
  const path = '/business?history=1' + (sessionId ? '&sessionId=' + encodeURIComponent(sessionId) : '')
  return readJson<{ records: OperationRecord[]; expiresInMs: number | null }>(await request(path), path)
}

export async function businessState(sessionId: string, input?: { op: string; mode?: BusinessMode; planId?: string }, expanded = false) {
  const path = '/business?sessionId=' + encodeURIComponent(sessionId) + '&view=' + (expanded ? 'composer' : 'summary')
  return readJson<BusinessState>(await request(path, input ? {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  } : {}), path)
}

export interface PluginSettings {
  marketAuto: boolean | null
  research: boolean
  defaultMode: BusinessMode
  scheduled: boolean
  fetchOnImport: boolean
  window: string
  source: string
}

export type SettingsChange = { key: 'defaultMode'; value: BusinessMode }
  | { key: 'scheduled' | 'fetchOnImport' | 'research'; value: boolean }

export async function manageData<T>(input: Record<string, string>): Promise<T> {
  const path = '/settings/storage'
  return readJson<T>(await request(path, {
    method: 'POST', mode: 'same-origin',
    headers: { 'content-type': 'application/json', 'x-dailyscreen-storage': '1' },
    body: JSON.stringify(input),
  }), path)
}

export async function pluginSettings(change?: SettingsChange) {
  const path = '/settings'
  return readJson<{ decisionRequired: true } | (PluginSettings & { decisionRequired: false })>(await request(path, change ? {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(change),
  } : {}), path)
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

/**
 * 维护入口：按状态报文里的实例 ID 与 PID 终止一个无响应的 Core。
 * 身份不一致时服务端拒绝；界面必须原样带回实际值，不能自造。
 */
export async function recoverCore(input: CoreRecoverRequest): Promise<StatusPayload> {
  return readJson<StatusPayload>(
    await request('/core/recover', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    }),
    '/core/recover',
  )
}

/**
 * 维护入口返回后给用户的一句话。
 *
 * 服务端允许「Core 已恢复响应」或「继任实例接管」时直接返回状态而不终止进程；
 * 此时不能沿用「已终止」的提示，否则用户会以为旧进程被杀掉了。
 */
export function recoverNotice(
  before: { instanceId: string; pid: number },
  next: StatusPayload,
): string {
  const worker = next.worker
  if (worker.phase === 'ready') {
    if (worker.instanceId !== undefined && worker.instanceId !== before.instanceId) {
      const pidText = worker.pid === undefined ? '' : `（pid ${worker.pid}）`
      return `旧实例已退出，当前由实例 ${worker.instanceId}${pidText}接管；未终止任何进程。`
    }
    return `Core 已恢复响应（实例 ${before.instanceId}），未终止任何进程。`
  }
  if (worker.phase === 'stopped' && worker.code === undefined) {
    return `已按实例 ${before.instanceId} 终止 pid ${before.pid}；点「重新准备并重试」启动新实例。`
  }
  const code = worker.code === undefined ? '' : ` / ${worker.code}`
  return `维护操作未终止进程（当前 ${worker.phase}${code}）；请重新读取状态。`
}

/**
 * 故障恢复时确认回退上次自动升级。
 *
 * 服务端按「核对在线端兼容 → 冻结 → 备份 → 交班 → 迁移自检 → 重连」推进；
 * 失败时返回维护阶段、失败原因和备份位置，不会静默回退数据。
 */
export async function rollbackUpgrade(targetVersion: string): Promise<StatusPayload> {
  return readJson<StatusPayload>(
    await request('/maintenance/rollback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetVersion }),
    }),
    '/maintenance/rollback',
  )
}

/** 确认数据目录采用的行情自动补取配置；之后两端启动与重连都遵循它。 */
export async function adoptDirectoryConfig(marketAuto: boolean): Promise<StatusPayload> {
  return readJson<StatusPayload>(
    await request('/maintenance/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ marketAuto }),
    }),
    '/maintenance/config',
  )
}

/** 执行一条命令；`requestId` 由调用方持有，绝不由服务端代造。 */
export const MARKET_REQUESTED = 'dailyscreen:market-requested'
export const OBSERVATION_GROUPS_CHANGED = 'dailyscreen:observation-groups-changed'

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
    // 冲突是明确结果（没有提交）；后续由协作面板按冲突身份继续，不再挂在待核对里。
    if (body.pendingAck === true) acknowledgePending(requestId)
    throw new ApiFailure(409, COLLABORATION_ERRORS.conflictPending, message, conflict ?? undefined)
  }
  // 应答已经到页面：确认后 Host 才清理待核对记录。页面在应答前断开时不会
  // 走到这里，重开后仍能按原 requestId 找回。
  if (body?.pendingAck === true) acknowledgePending(requestId)
  if (['import.submit', 'import.retry', 'import.resolve', 'market.refresh'].includes(command.name)) {
    if (typeof window !== 'undefined') window.dispatchEvent?.(new Event(MARKET_REQUESTED))
  }
  if (command.name.startsWith('observation.group.') ||
      ['observation.membership.save', 'observation.star.set', 'observation.leave'].includes(command.name)) {
    if (typeof window !== 'undefined') window.dispatchEvent?.(new Event(OBSERVATION_GROUPS_CHANGED))
  }
  return body
}

/** 页面已收到应答的确认；失败只留下待核对提示，不影响本次业务结果。 */
function acknowledgePending(requestId: string): void {
  void (async () => {
    try {
      const response = await request('/pending/ack', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId }),
      })
      await readJson<{ ok: true }>(response, '/pending/ack')
    } catch {
      // 下一次打开工作台时仍会按回执核对；这里不打扰用户。
    }
  })()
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

export async function listResearchMethods(sessionId: string, signal: AbortSignal) {
  return readJson<ResearchMethod[]>(await request('/research-file', {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal,
    body: JSON.stringify({ action: 'list-methods', sessionId }),
  }), '/research-file')
}

export async function listLocalResearch(signal: AbortSignal, kind: ResearchKind = 'files') {
  return readJson<LocalResearchFile[]>(await request('/research-local?kind=' + kind, { signal }), '/research-local')
}

export async function importLocalResearch(source: File | { sessionId: string; path: string } | { sessionId: string; name: string }, kind: ResearchKind = 'files') {
  if (source instanceof File) {
    return readJson<LocalResearchFile>(await request('/research-local?kind=' + kind + '&name=' + encodeURIComponent(source.name), {
      method: 'POST', body: source,
    }), '/research-local')
  }
  return readJson<LocalResearchFile>(await request('/research-file', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'name' in source ? 'archive-method' : 'archive', ...source }),
  }), '/research-file')
}

export async function previewLocalResearch(id: string, kind: ResearchKind = 'files') {
  return readJson<{ text: string }>(await request('/research-local?kind=' + kind + '&id=' + encodeURIComponent(id)), '/research-local')
}

export function localResearchDownload(id: string, kind: ResearchKind = 'files') {
  return `${API_PREFIX}/research-local?kind=${kind}&id=${encodeURIComponent(id)}&download=1`
}

export async function accessResearchFile(body: ResearchFileRequest): Promise<ResearchTextFile> {
  return readJson<ResearchTextFile>(await request('/research-file', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }), '/research-file')
}

export async function describeResearchFile(sessionId: string, path: string, signal: AbortSignal): Promise<ResearchFileDescription> {
  return readJson<ResearchFileDescription>(await request('/research-file', {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal,
    body: JSON.stringify({ action: 'describe', sessionId, path }),
  }), '/research-file')
}

/** 本端待核对操作：重开页面或宿主后按原 requestId 找回。 */
export async function fetchPendingOperations(): Promise<PendingOperationView[]> {
  const body = await readJson<PendingOperationsResponse>(await request('/pending'), '/pending')
  return body.items
}

/** 按原 requestId 重试一条待核对操作。 */
export async function retryPendingOperation(requestId: string): Promise<ExecuteResponse> {
  return readJson<ExecuteResponse>(
    await request('/pending/retry', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId }),
    }),
    '/pending/retry',
  )
}

/** 用户确认不再需要后清理待核对记录；已提交的事实不受影响。 */
export async function dismissPendingOperation(requestId: string): Promise<void> {
  await readJson<{ ok: true }>(
    await request('/pending/dismiss', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId }),
    }),
    '/pending/dismiss',
  )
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

/** 按登记顺序读取待提交的问财结果。 */
export async function listImportHandoffs(): Promise<PendingHandoff[]> {
  const { sources } = await readJson<{ sources: PendingHandoff[] }>(
    await request('/import/handoffs'), '/import/handoffs',
  )
  return sources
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
export async function fetchObservationSecurity(securityId: string, offset = 0): Promise<ObservationSecurityDetail> {
  const query = new URLSearchParams({ securityId, offset: String(offset) })
  const path = '/observation/security'
  return readJson<ObservationSecurityDetail>(await request(`${path}?${query}`), path)
}

export async function fetchSecurityRecords(securityId: string, records: 'imports' | 'observation', offset: number) {
  const path = '/observation/security'
  const query = new URLSearchParams({ securityId, records, offset: String(offset) })
  const page = await readJson<SecurityRecords>(await request(path + '?' + query), path)
  if (!('days' in page || 'changes' in page)) throw new Error('当前 Core 不支持分组记录，请更新 Core。')
  return page
}

export async function fetchObservationMemberships(securityId: string): Promise<ObservationSecurity> {
  const query = new URLSearchParams({ securityId })
  const path = '/observation/memberships'
  return readJson<ObservationSecurity>(await request(`${path}?${query}`), path)
}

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
export async function fetchObservationView(
  offset?: number, options?: { around?: string; stableOrder?: boolean },
): Promise<ObservationView> {
  const query = new URLSearchParams()
  if (offset !== undefined) query.set('offset', String(offset))
  if (options?.around !== undefined) query.set('around', options.around)
  if (options?.stableOrder === true) query.set('order', 'stable')
  const suffix = query.toString()
  const body = await readJson<ObservationView>(await request(`/observation${suffix === '' ? '' : `?${suffix}`}`), '/observation')
  const view = readObservationView(body)
  if (view.groupTotal > view.groups.length) {
    return { ...view, groups: (await fetchObservationGroups()).groups }
  }
  return view
}

/** 删除观察组前的只读预览（Q18）：成员、仍有归属、退出全部与状态转换数量。 */
export async function fetchObservationGroupPreview(groupId: string): Promise<ObservationGroupDeletePreview> {
  const query = new URLSearchParams({ groupId })
  const path = '/observation/group/preview'
  return readJson<ObservationGroupDeletePreview>(await request(`${path}?${query}`), path)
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
export async function fetchMarketStatus(
  limit = 200, offset = 0, group?: import('../contracts/api.ts').MarketExceptionGroup,
): Promise<MarketStatusView> {
  const query = new URLSearchParams({ stockLimit: String(limit), stockOffset: String(offset) })
  if (group !== undefined) query.set('stockGroup', group)
  return readJson<MarketStatusView>(
    await request(`/market/status?${query.toString()}`),
    '/market/status',
  )
}

/** 规范行情序列；`before` 为读取历史页的排他游标。 */
export async function fetchMarketSeries(
  securityId: string,
  period: MarketPeriod,
  limit: number,
  before?: string,
  adjust?: import('../contracts/api.ts').ChartAdjustment,
): Promise<MarketSeriesView> {
  const query = new URLSearchParams({
    securityId,
    period,
    limit: String(limit),
  })
  if (before !== undefined) query.set('before', before)
  if (adjust !== undefined) query.set('adjust', adjust)
  return readJson<MarketSeriesView>(await request(`/market/series?${query.toString()}`), '/market/series')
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

/** 某评估日的逐主体逐规则评估事实；矩阵与逐项核对使用。 */
export async function fetchMonitoringGrid(input: {
  date?: string
  ruleKey?: string
} = {}): Promise<MonitorGridView> {
  const query = new URLSearchParams()
  if (input.date !== undefined) query.set('date', input.date)
  if (input.ruleKey !== undefined) query.set('ruleKey', input.ruleKey)
  const suffix = query.toString() === '' ? '' : `?${query.toString()}`
  return readJson<MonitorGridView>(
    await request(`/monitoring/grid${suffix}`),
    '/monitoring/grid',
  )
}

/** 一条提示的完整依据（行情覆盖、前次结果与被复盘引用情况）。 */
export async function fetchMonitoringHit(
  date: string,
  subjectKind: 'security' | 'group',
  subjectId: string,
  evaluationIds: readonly string[] = [],
): Promise<MonitorHitDetail> {
  const query = new URLSearchParams({ date, subjectKind, subjectId })
  for (const id of evaluationIds) query.append('evaluationId', id)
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
  const body = await readJson<ExecuteResponse>(response, path)
  const result = body?.result
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    throw new ApiFailure(0, 'invalid-result', `${path} 没有返回业务结果；请按原 requestId 读回执核对`)
  }
  if (body.pendingAck === true) acknowledgePending(requestId)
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

/** 导入统计某个数字的构成：批次、按日去重导入、来源或重复行。 */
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
 * 设置某证券在目标观察组内的星标。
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
    !(typeof candidate?.position === 'number' || candidate?.position === null) ||
    typeof candidate?.navigationRevision !== 'number' ||
    typeof candidate?.queueTotal !== 'number' ||
    typeof candidate?.counts !== 'object' ||
    typeof candidate?.summary !== 'object'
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
/** 手动挂起：Core 保留 `held`，Host 再让原生队列停在这个会话。 */
export async function holdCollaborationSession(sessionId: string, reason: string, sessionKey?: string): Promise<CollaborationHoldResult> {
  return readHoldResult(await request('/collaboration/hold', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, sessionKey, reason }),
  }), '/collaboration/hold')
}

/** 显式继续：解除 `held`，原生队列按宿主实际状态处理。 */
export async function resumeCollaborationSession(sessionId: string, sessionKey?: string): Promise<CollaborationHoldResult> {
  return readHoldResult(await request('/collaboration/resume', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, sessionKey }),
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
    throw new ApiFailure(0, 'invalid-result', '冲突裁决结果的结构不完整，请重新读取协作状态核对')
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
    throw new ApiFailure(0, 'invalid-result', '人工提交结果的结构不完整，请重新读取协作状态核对')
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

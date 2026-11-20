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
  type ObservationView,
  type ReceiptResponse,
  type RequestsResponse,
  type SecuritySearchResponse,
  type SourceKind,
  type StagingResponse,
  type StatusPayload,
} from '../contracts/api.ts'
import type { Command, JsonObject } from '../contracts/protocol.ts'
import { WENCAI_ASSISTANT_BASE, type WencaiAssistantDescriptor } from '../contracts/wencai.ts'

/** 一次调用失败；`status === 0` 表示连响应都没拿到（结果未知）。 */
export class ApiFailure extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'ApiFailure'
    this.status = status
    this.code = code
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
  return readJson<ExecuteResponse>(response, '/execute')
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
  return readJson<WencaiAssistantDescriptor>(await request(WENCAI_ASSISTANT_BASE), WENCAI_ASSISTANT_BASE)
}

/** 页面助手 ZIP 的地址；保存时按同源请求读成 Blob。 */
export const WENCAI_ASSISTANT_ZIP_PATH = `${API_PREFIX}${WENCAI_ASSISTANT_BASE}.zip`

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
    throw new ApiFailure(response.status, 'assistant-unavailable', `下载页面助手失败（HTTP ${response.status}）`)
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

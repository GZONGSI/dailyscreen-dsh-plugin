/**
 * 工作台面板与 host 路由之间的同源 HTTP 契约（ticket 01 的最小面）。
 *
 * 路由前缀固定为 `/dailyscreen/api`，由 host 用 `webServer.register` 挂载；
 * 面板与验收脚本都只通过它读状态、发起实际调用，不直连 Python 进程。
 * @module contracts/api
 */

import type { JsonObject, Receipt } from './protocol.ts'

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

/** worker 运行态。 */
export interface WorkerRuntime {
  phase: 'stopped' | 'starting' | 'ready' | 'failed' | 'stopping'
  pid?: number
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
  /** stderr 最近的若干行，用于给出具体失败原因。 */
  stderrTail: string[]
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
}

/** `POST /dailyscreen/api/execute` 成功响应。 */
export interface ExecuteResponse {
  ok: true
  requestId: string
  status: 'committed' | 'replayed'
  receipt: Receipt
  result: JsonObject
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

/** 单来源上限（20 MiB）；与 Python 侧 `imports.models.MAX_SOURCE_BYTES` 一致。 */
export const MAX_SOURCE_BYTES = 20 * 1024 * 1024

/** 一次提交最多包含的来源数；与 Python 侧 `imports.models.MAX_SOURCES` 一致。 */
export const MAX_SOURCES = 30

/** 上传暂存成功响应。 */
export interface StagingResponse {
  ok: true
  stagingId: string
  name: string
  size: number
}

/** 批次状态：published 之外都是可辨认的"没有发布"结果。 */
export type ImportStatus = 'published' | 'empty' | 'all_unknown' | 'rejected' | 'awaiting_selection'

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
  /** 实际读法：`encoding`、`delimiter`、`code_column`、`has_header` 等。 */
  readAs: Record<string, string>
  counts: ImportCounts
  error: { code: string; message: string } | null
  detailAvailable: boolean
  nextStep: string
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

/** `GET /dailyscreen/api/import/batch` 响应：摘要 + 分页后的逐股明细。 */
export interface ImportBatchDetail extends ImportBatchSummary {
  stocks: ImportStockRow[]
  stockTotal: number
  limit: number
  offset: number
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

/** 候选队列的一行；逐股处理动作由候选归类工单补齐。 */
export interface QueueItem {
  candidateId: string
  securityId: string
  code: string
  exchange: string
  name: string
  state: string
  queueOrder: number
  firstSeenAt: string
  lastSelectedOn: string | null
  sourceCount: number
}

/** `GET /dailyscreen/api/candidates` 响应。 */
export interface QueueResponse {
  items: QueueItem[]
  total: number
  limit: number
  offset: number
}

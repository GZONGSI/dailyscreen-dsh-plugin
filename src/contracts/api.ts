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

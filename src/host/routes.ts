/**
 * 插件的同源 HTTP 路由：面板只跟这四个端点打交道。
 *
 * 前缀 `/dailyscreen/api` 是插件自己注册的，不经过宿主的 `/api` 通道，
 * 因此没有宿主 token；换来的是这一层必须自己守住写入口：只接受同源请求
 * （校验 `origin`/`sec-fetch-site`），避免任意网页借浏览器发写请求。
 * @module host/routes
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

import { API_PREFIX } from '../contracts/api.ts'
import type { Actor } from '../contracts/protocol.ts'
import { CoreClientError } from './core-client.ts'
import { HttpError, readJsonBody, writeError, writeJson } from './http.ts'
import type { PluginRuntime } from './runtime.ts'

/** 面板调用的 Actor：由 Host Adapter 填写，业务侧不信任请求体里的 actor。 */
const WEB_ACTOR: Actor = { id: 'web-panel', label: 'DailyScreen 工作台' }

const STATUS_PATH = `${API_PREFIX}/status`
const EXECUTE_PATH = `${API_PREFIX}/execute`
const RECEIPT_PATH = `${API_PREFIX}/receipt`
const RETRY_PATH = `${API_PREFIX}/retry`

/** 内部错误码 → HTTP 状态。`invalid-*` 与 `*-not-found` 由通配规则兜住。 */
const STATUS_BY_CODE: Record<string, number> = {
  'invalid-input': 400,
  'invalid-request-id': 400,
  'invalid-command': 400,
  'unknown-command': 400,
  'unknown-read-kind': 400,
  'unknown-method': 400,
  'data-dir-busy': 409,
  'request-conflict': 409,
  'not-ready': 503,
  'handshake-timeout': 503,
  'protocol-mismatch': 503,
  'protocol-violation': 503,
  'worker-exited': 503,
  'worker-still-running': 503,
  'worker-failed': 503,
  'write-failed': 503,
  'request-timeout': 503,
  disposed: 503,
}

/** 把内部错误码映射成对用户有意义的 HTTP 状态。 */
function statusForCode(code: string): number {
  const mapped = STATUS_BY_CODE[code]
  if (mapped !== undefined) return mapped
  if (code.startsWith('invalid-')) return 400
  if (code.endsWith('not-found')) return 404
  return 500
}

function requireMethod(req: IncomingMessage, expected: 'GET' | 'POST', res: ServerResponse): boolean {
  if (req.method === expected) return true
  writeError(res, 405, 'method-not-allowed', `${req.url ?? ''} 只接受 ${expected}`)
  return false
}

/**
 * 写入口的同源守卫。
 *
 * 路由没有宿主 token，所以不能让任意网页借用户的浏览器发写请求：
 * 浏览器对跨站请求一定带 `origin`/`sec-fetch-site`，对不上就拒绝；
 * 不带这些头的本地客户端（验收脚本、CLI）放行。
 */
function requireSameOrigin(req: IncomingMessage): void {
  const site = req.headers['sec-fetch-site']
  if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') {
    throw new HttpError(403, 'cross-origin', `拒绝 ${site} 来源的写请求`)
  }
  const origin = req.headers.origin
  const host = req.headers.host
  if (typeof origin !== 'string' || origin === 'null' || typeof host !== 'string') return
  let originHost: string
  try {
    originHost = new URL(origin).host
  } catch {
    throw new HttpError(403, 'cross-origin', `无法识别的 origin：${origin}`)
  }
  if (originHost !== host) {
    throw new HttpError(403, 'cross-origin', `跨源写请求被拒绝：${origin} ≠ ${host}`)
  }
}

/**
 * 创建路由处理器；一个插件实例一个，内部持有 runtime。
 * @param runtime - 插件运行态。
 */
export function createApiHandler(runtime: PluginRuntime): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    try {
      await dispatch(runtime, req, res)
    } catch (error) {
      // 兜底：任何未预期异常都要变成一个可读的 JSON 错误，绝不让连接悬着。
      if (error instanceof HttpError) {
        writeError(res, error.status, error.code, error.message)
        return
      }
      if (error instanceof CoreClientError) {
        writeError(res, statusForCode(error.code), error.code, error.message)
        return
      }
      writeError(res, 500, 'internal-error', error instanceof Error ? error.message : String(error))
    }
  }
}

async function dispatch(runtime: PluginRuntime, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const path = url.pathname

  if (path === STATUS_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    writeJson(res, 200, await runtime.status())
    return
  }

  if (path === EXECUTE_PATH) {
    if (!requireMethod(req, 'POST', res)) return
    requireSameOrigin(req)
    const body = await readJsonBody(req)
    writeJson(res, 200, await runtime.execute(body, WEB_ACTOR))
    return
  }

  if (path === RECEIPT_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const requestId = url.searchParams.get('requestId')
    if (requestId === null || requestId === '') {
      throw new HttpError(400, 'invalid-request-id', '缺少 requestId 查询参数')
    }
    writeJson(res, 200, await runtime.receipt(requestId))
    return
  }

  if (path === RETRY_PATH) {
    if (!requireMethod(req, 'POST', res)) return
    requireSameOrigin(req)
    writeJson(res, 200, await runtime.retry())
    return
  }

  writeError(res, 404, 'not-found', `未知路由 ${path}`)
}

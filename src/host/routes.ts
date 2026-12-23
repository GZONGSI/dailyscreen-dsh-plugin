/**
 * 插件的同源 HTTP 路由：面板只跟这四个端点打交道。
 *
 * 自定义前缀 `/dailyscreen/api` 复用宿主会话认证，写入另检查浏览器请求来源。
 * @module host/routes
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { researchMarketEnabled } from './research-market.ts'
import { listLocalResearch, readLocalResearch, storeLocalResearch } from './local-research.ts'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BUILTIN_RESEARCH_METHODS, LOCAL_RESEARCH_LIMIT } from '../contracts/research.ts'
import { RESEARCH_TEXT_LIMIT } from './research-files.ts'

import { API_PREFIX, MARKET_PERIODS, MARKET_SERIES_MAX, MARKET_SERIES_PAGE, MARKET_STATUS_STOCK_MAX, MARKET_STATUS_STOCK_PAGE, MARKET_UPDATE_ITEM_MAX, MARKET_UPDATE_ITEM_PAGE, MAX_SOURCE_BYTES, MAX_SEARCH_ROWS, OBSERVATION_GROUP_PAGE, OBSERVATION_STOCK_PAGE, SOURCE_KINDS, type CoreRecoverRequest, type SourceKind } from '../contracts/api.ts'
import { isRecord, type Actor, type Command, type JsonObject, type JsonValue } from '../contracts/protocol.ts'
import {
  STATS_CLASSIFICATION_KINDS,
  STATS_GRANULARITIES,
  STATS_IMPORT_METRICS,
  STATS_ITEM_PAGE,
  STATS_ITEM_PAGE_MAX,
  STATS_OBSERVATION_KINDS,
  type StatsGranularity,
  type StatsImportMetric,
  type StatsObservationKind,
} from '../contracts/statistics.ts'
import type { AssistantPackage } from './assistant-package.ts'
import type { CollaborationAdapter } from './collaboration.ts'
import { CoreClientError } from './core-client.ts'
import { HttpError, readJsonBody, readRawBody, writeBinary, writeError, writeJson } from './http.ts'
import type { PluginRuntime } from './runtime.ts'

/** 面板调用的 Actor：由 Host Adapter 填写，业务侧不信任请求体里的 actor。 */
const WEB_ACTOR: Actor = { id: 'web-panel', label: 'DailyScreen 工作台', kind: 'human' }

const STATUS_PATH = `${API_PREFIX}/status`
const EXECUTE_PATH = `${API_PREFIX}/execute`
const RECEIPT_PATH = `${API_PREFIX}/receipt`
const PENDING_PATH = `${API_PREFIX}/pending`
const PENDING_RETRY_PATH = `${API_PREFIX}/pending/retry`
const PENDING_DISMISS_PATH = `${API_PREFIX}/pending/dismiss`
const PENDING_ACK_PATH = `${API_PREFIX}/pending/ack`
const RETRY_PATH = `${API_PREFIX}/retry`
const CORE_RECOVER_PATH = `${API_PREFIX}/core/recover`
const MAINTENANCE_ROLLBACK_PATH = `${API_PREFIX}/maintenance/rollback`
const MAINTENANCE_CONFIG_PATH = `${API_PREFIX}/maintenance/config`
const STAGING_PATH = `${API_PREFIX}/staging`
const BATCHES_PATH = `${API_PREFIX}/import/batches`
const BATCH_PATH = `${API_PREFIX}/import/batch`
const REQUESTS_PATH = `${API_PREFIX}/import/requests`
const HANDOFFS_PATH = `${API_PREFIX}/import/handoffs`
const CANDIDATES_PATH = `${API_PREFIX}/candidates`
const CANDIDATE_PATH = `${API_PREFIX}/candidate`
const OBSERVATION_SECURITY_PATH = `${API_PREFIX}/observation/security`
const OBSERVATION_MEMBERSHIPS_PATH = `${API_PREFIX}/observation/memberships`
const OBSERVATION_VIEW_PATH = `${API_PREFIX}/observation`
const OBSERVATION_GROUPS_PATH = `${API_PREFIX}/observation/groups`
const OBSERVATION_GROUP_PREVIEW_PATH = `${API_PREFIX}/observation/group/preview`
const SEARCH_PATH = `${API_PREFIX}/search`
const NOTES_PATH = `${API_PREFIX}/notes`
const MARKET_STATUS_PATH = `${API_PREFIX}/market/status`
const MARKET_SERIES_PATH = `${API_PREFIX}/market/series`
const MARKET_UPDATE_PATH = `${API_PREFIX}/market/update`
const MONITORING_STATUS_PATH = `${API_PREFIX}/monitoring/status`
const MONITORING_SIGNAL_PATH = `${API_PREFIX}/monitoring/signal`
const MONITORING_DATES_PATH = `${API_PREFIX}/monitoring/dates`
const MONITORING_HITS_PATH = `${API_PREFIX}/monitoring/hits`
const MONITORING_HIT_PATH = `${API_PREFIX}/monitoring/hit`
const MONITORING_GRID_PATH = `${API_PREFIX}/monitoring/grid`
const MONITORING_RULES_PATH = `${API_PREFIX}/monitoring/rules`
const MONITORING_REVIEWS_PATH = `${API_PREFIX}/monitoring/reviews`
const MONITORING_REVIEW_PATH = `${API_PREFIX}/monitoring/review`
const MONITORING_RUN_PATH = `${API_PREFIX}/monitoring/run`
const MONITORING_RULE_UPDATE_PATH = `${API_PREFIX}/monitoring/rule/update`
const MONITORING_REVIEW_SAVE_PATH = `${API_PREFIX}/monitoring/review/save`
const MONITORING_HIT_VIEW_PATH = `${API_PREFIX}/monitoring/hit/view`
const STATS_BUSINESS_PATH = `${API_PREFIX}/stats/business`
const STATS_IMPORT_ITEMS_PATH = `${API_PREFIX}/stats/import/items`
const STATS_CLASSIFICATION_ITEMS_PATH = `${API_PREFIX}/stats/classification/items`
const STATS_OBSERVATION_ITEMS_PATH = `${API_PREFIX}/stats/observation/items`
const COLLABORATION_OVERVIEW_PATH = `${API_PREFIX}/collaboration/overview`
const COLLABORATION_SESSION_PATH = `${API_PREFIX}/collaboration/session`
const COLLABORATION_SESSIONS_PATH = `${API_PREFIX}/collaboration/sessions`
const COLLABORATION_BLOCKED_PATH = `${API_PREFIX}/collaboration/blocked`
const COLLABORATION_DELIVER_PATH = `${API_PREFIX}/collaboration/deliver`
const COLLABORATION_REFERENCE_PATH = `${API_PREFIX}/collaboration/reference`
const COLLABORATION_CONTEXT_PATH = `${API_PREFIX}/collaboration/context`
const COLLABORATION_HOLD_PATH = `${API_PREFIX}/collaboration/hold`
const COLLABORATION_RESUME_PATH = `${API_PREFIX}/collaboration/resume`
const COLLABORATION_CONFLICT_PATH = `${API_PREFIX}/collaboration/conflict`

/** 问财页面助手：描述、ZIP 下载、可直接注入的提取器源码。 */
export const WENCAI_ASSISTANT_PATH = `${API_PREFIX}/wencai/assistant`
export const WENCAI_ASSISTANT_ZIP_PATH = `${WENCAI_ASSISTANT_PATH}.zip`
export const WENCAI_ASSISTANT_EXTRACT_PATH = `${WENCAI_ASSISTANT_PATH}/extract.js`

/** 一次查询的分页参数上限（与 Python 侧的钳位一致）。 */
const MAX_PAGE = 500

/** 监控提示列表的单页默认值与上限；与 Core 的读取钳位一致。 */
const MONITORING_HIT_PAGE = 50
const MONITORING_HIT_PAGE_MAX = 200

/** 周期复盘列表的单页默认值与上限；与 Core 的 `REVIEWS_PAGE` / `MAX_REVIEWS_PAGE` 一致。 */
const MONITORING_REVIEW_PAGE = 20
const MONITORING_REVIEW_PAGE_MAX = 100

type ConnectionGuard = (req: IncomingMessage, peer?: object) => 401 | 403 | 503 | undefined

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
  'state-conflict': 409,
  'staging-missing': 409,
  'not-ready': 503,
  'handshake-timeout': 503,
  'protocol-mismatch': 503,
  'protocol-violation': 503,
  'worker-exited': 503,
  'worker-still-running': 503,
  'worker-failed': 503,
  'storage-unavailable': 503,
  'write-failed': 503,
  'request-timeout': 503,
  'connection-lost': 503,
  'connection-refused': 503,
  'connect-timeout': 503,
  'connect-failed': 503,
  'startup-budget': 429,
  'startup-timeout': 503,
  'core-starting-timeout': 503,
  'core-locked': 409,
  'core-unresponsive': 503,
  'core-heartbeat-timeout': 503,
  'core-closing': 409,
  'core-draining': 409,
  'busy': 429,
  'capability-missing': 503,
  'handshake-failed': 503,
  'spawn-failed': 503,
  'identity-mismatch': 409,
  'not-unresponsive': 409,
  'terminate-failed': 503,
  // 运行版本与维护切换：可解释的冲突用 409，暂时不可用用 503。
  'maintenance-frozen': 409,
  'maintenance-state': 409,
  'maintenance-failed': 503,
  'maintenance-unsupported': 409,
  'maintenance-incompatible': 409,
  'config-unconfirmed': 409,
  'config-mismatch': 409,
  'run-version-unavailable': 409,
  'interpreter-missing': 503,
  'launch-plan-failed': 503,
  stopped: 503,
  disposed: 503,
  // 协作错误码：4xx 是可解释的业务结果，冲突类统一 409（工作台据此轮询或提示）。
  'session-not-linked': 404,
  'input-missing': 400,
  'input-not-ready': 400,
  'out-of-scope': 400,
  'session-held': 409,
  'session-not-owned': 409,
  'session-ambiguous': 409,
  'claim-conflict': 409,
  'token-mismatch': 400,
  'delivery-not-found': 404,
  'write-conflict-pending': 409,
  'conflict-not-found': 404,
  'conflict-state': 409,
  'agent-still-writing': 409,
  // 页面对象引用不可读：按“找不到这份依据”处理，浏览器保留草稿并提示重新插入。
  'context-unavailable': 404,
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
 * 已认证写请求的同源守卫。带浏览器来源头时，校验该来源与接收请求的宿主一致。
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
 * @param authenticate - 由宿主判定请求是否具有已认证的会话。
 * @param assistant - 页面助手包；不传时三个助手路由返回 503，其余端点不受影响。
 * @param collaboration - 协作 Adapter；不传时协作路由返回 503，其余端点不受影响。
 */
export function createApiHandler(
  runtime: PluginRuntime,
  authenticate: ConnectionGuard,
  assistant?: AssistantPackage,
  collaboration?: CollaborationAdapter,
): (req: IncomingMessage, res: ServerResponse, peer?: object) => Promise<void> {
  return async (req, res, peer) => {
    try {
      const rejection = authenticate(req, peer)
      if (rejection === 503) throw new HttpError(503, 'connection-unavailable', '宿主认证尚未就绪，请稍后重试')
      if (rejection === 401) throw new HttpError(401, 'unauthenticated', '请通过宿主登录后重试')
      if (rejection === 403) throw new HttpError(403, 'forbidden', '宿主拒绝了该来源的请求')
      await dispatch(runtime, req, res, assistant, collaboration, peer)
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

async function dispatch(
  runtime: PluginRuntime,
  req: IncomingMessage,
  res: ServerResponse,
  assistant?: AssistantPackage,
  collaboration?: CollaborationAdapter,
  peer?: object,
): Promise<void> {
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

  if (path === `${API_PREFIX}/research-receipts`) {
    if (!requireMethod(req, 'GET', res)) return
    const before = Number(url.searchParams.get('before'))
    writeJson(res, 200, await runtime.read('research.receipts', {
      query: (url.searchParams.get('query') ?? '').slice(0, 120),
      ...(Number.isSafeInteger(before) && before > 0 ? { before } : {}),
    }))
    return
  }

  if (path === `${API_PREFIX}/research-local`) {
    requireSameOrigin(req)
    const { dataDir } = await runtime.prepare()
    const kind = url.searchParams.get('kind') === 'methods' ? 'methods' : 'files'
    if (req.method === 'POST') {
      const bytes = await readRawBody(req, LOCAL_RESEARCH_LIMIT)
      writeJson(res, 200, await storeLocalResearch(dataDir, url.searchParams.get('name') ?? '', bytes, kind))
      return
    }
    if (!requireMethod(req, 'GET', res)) return
    const id = url.searchParams.get('id')
    if (!id) {
      if (kind === 'methods') {
        for (const name of BUILTIN_RESEARCH_METHODS) {
          const bytes = await readFile(join(runtime.pluginRoot, 'skills', name, 'SKILL.md'))
          await storeLocalResearch(dataDir, name + '.md', bytes, kind)
        }
      }
      writeJson(res, 200, await listLocalResearch(dataDir, kind))
    } else {
      const { info, bytes, text } = await readLocalResearch(dataDir, id, kind)
      if (url.searchParams.has('download')) writeBinary(res, 200, bytes, {
        'content-type': 'application/octet-stream',
        'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(info.path).replaceAll("'", '%27'),
        'x-content-type-options': 'nosniff',
      })
      else writeJson(res, 200, { text })
    }
    return
  }

  if (path === `${API_PREFIX}/research-file`) {
    if (!requireMethod(req, 'POST', res)) return
    requireSameOrigin(req)
    if (collaboration === undefined) throw new HttpError(503, 'collaboration-unavailable', '会话接入尚未就绪')
    const body = await readJsonBody(req, RESEARCH_TEXT_LIMIT * 6 + 4096)
    if (isRecord(body) && (body.action === 'save' || body.action === 'save-method' || body.action === 'copy-method')) {
      // 只信宿主认证的调用方，请求体不能声明自己是人工操作。
      const principal = isRecord(peer) ? peer.principal : undefined
      if (!isRecord(principal) || principal.kind !== 'owner') {
        throw new HttpError(403, 'owner-required', '请在工作区所有者的工作台中保存文件')
      }
    }
    writeJson(res, 200, await collaboration.researchFile(body))
    return
  }

  if (path === PENDING_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    writeJson(res, 200, { items: await runtime.pendingOperations() })
    return
  }

  if (path === PENDING_RETRY_PATH) {
    if (!requireMethod(req, 'POST', res)) return
    requireSameOrigin(req)
    const body = await readJsonBody(req)
    const requestId = (isRecord(body) ? body.requestId : undefined)
    if (typeof requestId !== 'string' || requestId.trim() === '') {
      throw new HttpError(400, 'invalid-request-id', '缺少 requestId：请从待核对列表选择一条操作')
    }
    writeJson(res, 200, await runtime.retryPending(requestId, WEB_ACTOR))
    return
  }

  if (path === PENDING_ACK_PATH || path === PENDING_DISMISS_PATH) {
    if (!requireMethod(req, 'POST', res)) return
    requireSameOrigin(req)
    const body = await readJsonBody(req)
    const requestId = (isRecord(body) ? body.requestId : undefined)
    if (typeof requestId !== 'string' || requestId.trim() === '') {
      throw new HttpError(400, 'invalid-request-id', '缺少 requestId：请从待核对列表选择一条操作')
    }
    if (path === PENDING_ACK_PATH) await runtime.ackPending(requestId)
    else await runtime.dismissPending(requestId)
    writeJson(res, 200, { ok: true, requestId })
    return
  }

  if (path === RETRY_PATH) {
    if (!requireMethod(req, 'POST', res)) return
    requireSameOrigin(req)
    writeJson(res, 200, await runtime.retry())
    return
  }

  if (path === CORE_RECOVER_PATH) {
    if (!requireMethod(req, 'POST', res)) return
    requireSameOrigin(req)
    const body = await readJsonBody(req)
    writeJson(res, 200, await runtime.recoverCore(readRecoverRequest(body)))
    return
  }

  if (path === MAINTENANCE_ROLLBACK_PATH) {
    if (!requireMethod(req, 'POST', res)) return
    requireSameOrigin(req)
    const body = await readJsonBody(req)
    const targetVersion = isRecord(body) ? body.targetVersion : undefined
    if (typeof targetVersion !== 'string' || targetVersion.trim() === '') {
      throw new HttpError(400, 'invalid-input', '缺少待确认的回退版本')
    }
    writeJson(res, 200, await runtime.rollbackUpgrade(targetVersion.trim()))
    return
  }

  if (path === `${API_PREFIX}/settings/cleanup.py`) {
    const principal = isRecord(peer) ? peer.principal : undefined
    if (!isRecord(principal) || principal.kind !== 'owner') throw new HttpError(403, 'owner-required', '仅本人可获取清理工具')
    if (!requireMethod(req, 'GET', res)) return
    const script = await readFile(join(runtime.pluginRoot, 'python/src/dailyscreen_plugin/cleanup.py'))
    res.setHeader('Content-Type', 'application/octet-stream')
    res.setHeader('Content-Disposition', 'attachment; filename="cleanup.py"')
    res.end(script)
    return
  }

  if (path === `${API_PREFIX}/settings/storage`) {
    const principal = isRecord(peer) ? peer.principal : undefined
    if (!isRecord(principal) || principal.kind !== 'owner') throw new HttpError(403, 'owner-required', '仅本人可管理数据')
    if (!requireMethod(req, 'POST', res)) return
    requireSameOrigin(req)
    // Desktop 的 forwardWebRequest 校验应用来源后移除这两个头。
    // 仅在两者均缺失时接受设置页的专用请求头，跨站表单不能携带该头。
    const { origin, 'sec-fetch-site': site } = req.headers
    const forwarded = origin === undefined && site === undefined &&
      req.headers['x-dailyscreen-storage'] === '1' && req.headers['content-type'] === 'application/json'
    if (origin === 'null' || (!origin && site !== 'same-origin' && !forwarded)) {
      throw new HttpError(403, 'cross-origin', '无法确认数据管理请求来源')
    }
    const body = await readJsonBody(req)
    if (!isRecord(body) || !Object.keys(body).every(key =>
      ['action', 'name', 'before', 'token'].includes(key) && typeof body[key] === 'string')) {
      throw new HttpError(400, 'invalid-input', '数据管理参数无效')
    }
    writeJson(res, 200, await runtime.manageData(body as JsonObject))
    return
  }

  if (path === `${API_PREFIX}/settings`) {
    const principal = isRecord(peer) ? peer.principal : undefined
    if (!isRecord(principal) || principal.kind !== 'owner') throw new HttpError(403, 'owner-required', '仅本人可管理插件设置')
    let status = await runtime.status()
    let research: boolean | undefined
    if (req.method !== 'GET') {
      if (!requireMethod(req, 'POST', res)) return
      requireSameOrigin(req)
      const body = await readJsonBody(req)
      if (!isRecord(body) || typeof body.key !== 'string' || !['scheduled', 'fetchOnImport', 'defaultMode', 'research'].includes(body.key) ||
          (body.key === 'defaultMode' ? typeof body.value !== 'string' : typeof body.value !== 'boolean')) {
        throw new HttpError(400, 'invalid-input', '请明确要修改的设置和值')
      }
      const schedule = body.key === 'scheduled'
      const shared = status.runtime.shared
      if (body.key !== 'defaultMode' && (shared.decisionRequired || shared.marketAuto === null)) {
        throw new HttpError(409, 'config-conflict', '请先在运行与诊断确认目录配置')
      }
      if (body.key === 'research') {
        research = body.value as boolean
      } else {
        // 旧 Core 不认识 settings.update。只有独立导入设置落库后才修改目录日程。
        await runtime.command({
          requestId: 'settings-' + crypto.randomUUID(), actor: { id: 'business-owner', kind: 'human' },
          command: { name: 'settings.update', input: {
            key: schedule ? 'inheritImport' : body.key,
            value: schedule ? shared.marketAuto : body.value as string | boolean,
          } },
        })
        if (schedule) status = await runtime.adoptDirectoryConfig(body.value as boolean, shared.marketAuto!)
      }
    }
    const { decisionRequired, marketAuto } = status.runtime.shared
    if (decisionRequired) {
      writeJson(res, 200, { decisionRequired })
      return
    }
    const settings = await runtime.read('settings.get')
    writeJson(res, 200, { ...settings, decisionRequired, marketAuto,
      research: await researchMarketEnabled(status.isolation.dataDir, research) })
    return
  }

  if (path === `${API_PREFIX}/business`) {
    const principal = isRecord(peer) ? peer.principal : undefined
    if (!isRecord(principal) || principal.kind !== 'owner') throw new HttpError(403, 'owner-required', '仅本人可核对业务操作')
    const sessionId = url.searchParams.get('sessionId')?.trim()
    if (req.method === 'GET' && url.searchParams.has('history')) {
      writeJson(res, 200, await runtime.read('business.history', sessionId ? { sessionId } : {}))
      return
    }
    if (!sessionId) throw new HttpError(400, 'invalid-input', '请先选择会话')
    if (req.method === 'GET') {
      writeJson(res, 200, await runtime.read('business.state', { sessionId, view: url.searchParams.get('view') }))
      return
    }
    if (!requireMethod(req, 'POST', res)) return
    requireSameOrigin(req)
    const body = await readJsonBody(req)
    if (!isRecord(body) || typeof body.op !== 'string' ||
        !['remember', 'mode', 'allow', 'deny', 'stop', 'undo'].includes(body.op)) {
      throw new HttpError(400, 'invalid-input', '不支持的操作')
    }
    await runtime.command({
      requestId: 'owner-' + crypto.randomUUID(), actor: { id: 'business-owner', kind: 'human' },
      command: { name: 'business.manage', input: {
        sessionId, op: body.op, mode: typeof body.mode === 'string' ? body.mode : null,
        planId: typeof body.planId === 'string' ? body.planId : null,
      } },
    })
    writeJson(res, 200, await runtime.read('business.state', { sessionId, view: url.searchParams.get('view') }))
    return
  }

  if (path === MAINTENANCE_CONFIG_PATH) {
    const principal = isRecord(peer) ? peer.principal : undefined
    if (!isRecord(principal) || principal.kind !== 'owner') throw new HttpError(403, 'owner-required', '仅本人可确认目录配置')
    if (!requireMethod(req, 'POST', res)) return
    requireSameOrigin(req)
    const body = await readJsonBody(req)
    const marketAuto = isRecord(body) ? body.marketAuto : undefined
    if (typeof marketAuto !== 'boolean') {
      throw new HttpError(400, 'invalid-input', 'marketAuto 必须是布尔值：决定数据目录采用的自动补取配置')
    }
    writeJson(res, 200, await runtime.adoptDirectoryConfig(marketAuto))
    return
  }

  if (path === STAGING_PATH) {
    if (!requireMethod(req, 'POST', res)) return
    requireSameOrigin(req)
    const name = (url.searchParams.get('name') ?? '').trim()
    if (name === '' || name.length > 200) {
      throw new HttpError(400, 'invalid-input', '缺少 name 查询参数（来源文件名，最多 200 字符）')
    }
    const kind = readSourceKind(url.searchParams.get('kind'))
    const data = await readRawBody(req, MAX_SOURCE_BYTES)
    writeJson(res, 200, await runtime.stage(name, kind, data))
    return
  }

  if (path === BATCHES_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const input = {
      limit: queryInteger(url, 'limit', 20, 1, 50),
      offset: queryInteger(url, 'offset', 0, 0, 1_000_000),
    }
    writeJson(res, 200, await runtime.read('import.batches', input))
    return
  }

  if (path === BATCH_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const batchId = (url.searchParams.get('batchId') ?? '').trim()
    if (batchId === '') throw new HttpError(400, 'invalid-input', '缺少 batchId 查询参数')
    const input = {
      batchId,
      limit: queryInteger(url, 'limit', 100, 1, MAX_PAGE),
      offset: queryInteger(url, 'offset', 0, 0, 1_000_000),
    }
    writeJson(res, 200, await runtime.read('import.batch', input))
    return
  }

  if (path === REQUESTS_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const limit = queryInteger(url, 'limit', 10, 1, 50)
    writeJson(res, 200, await runtime.read('import.requests', { limit }))
    return
  }

  if (path === HANDOFFS_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    writeJson(res, 200, await runtime.read('import.handoffs'))
    return
  }

  if (path === CANDIDATES_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const input = {
      limit: queryInteger(url, 'limit', 50, 1, 1000),
      offset: queryInteger(url, 'offset', 0, 0, 1_000_000),
    }
    writeJson(res, 200, await runtime.read('candidate.queue', input))
    return
  }

  if (path === CANDIDATE_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const candidateId = (url.searchParams.get('candidateId') ?? '').trim()
    if (candidateId === '') throw new HttpError(400, 'invalid-input', '缺少 candidateId 查询参数')
    const offset = queryInteger(url, 'offset', 0, 0, 1_000_000)
    writeJson(res, 200, await runtime.read('candidate.detail', { candidateId, offset }))
    return
  }

  if (path === OBSERVATION_SECURITY_PATH || path === OBSERVATION_MEMBERSHIPS_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const securityId = requiredSecurityId(url)
    const detail = path === OBSERVATION_SECURITY_PATH
    const input: JsonObject = detail
      ? { securityId, offset: queryInteger(url, 'offset', 0, 0, 1_000_000) }
      : { securityId }
    const records = url.searchParams.get('records')
    if (detail && (records === 'imports' || records === 'observation')) input.records = records
    writeJson(res, 200, await runtime.read(detail ? 'security.detail' : 'observation.memberships', input))
    return
  }

  if (path === OBSERVATION_GROUPS_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const input = {
      offset: queryInteger(url, 'offset', 0, 0, 1_000_000),
      limit: queryInteger(url, 'limit', OBSERVATION_GROUP_PAGE, 1, OBSERVATION_GROUP_PAGE),
    }
    writeJson(res, 200, await runtime.read('observation.groups', input))
    return
  }

  if (path === OBSERVATION_GROUP_PREVIEW_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const groupId = (url.searchParams.get('groupId') ?? '').trim()
    if (groupId === '') throw new HttpError(400, 'invalid-input', '缺少 groupId 查询参数')
    writeJson(res, 200, await runtime.read('observation.group.preview', { groupId }))
    return
  }

  if (path === OBSERVATION_VIEW_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    // 不传 offset 时由 Core 定位到当前证券所在的页；显式翻页才带上页码。
    const input = {
      limit: queryInteger(url, 'limit', OBSERVATION_STOCK_PAGE, 1, OBSERVATION_STOCK_PAGE),
      ...(url.searchParams.has('offset')
        ? { offset: queryInteger(url, 'offset', 0, 0, 1_000_000) }
        : {}),
      ...(url.searchParams.has('around') ? { around: url.searchParams.get('around')! } : {}),
      ...(url.searchParams.get('order') === 'stable' ? { stableOrder: true } : {}),
    }
    writeJson(res, 200, await runtime.read('observation.view', input))
    return
  }

  if (path === SEARCH_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const query = (url.searchParams.get('q') ?? '').trim()
    if (query === '') throw new HttpError(400, 'invalid-input', '缺少 q 查询参数')
    const limit = queryInteger(url, 'limit', MAX_SEARCH_ROWS, 1, MAX_SEARCH_ROWS)
    writeJson(res, 200, await runtime.read('security.search', { query, limit }))
    return
  }

  if (path === NOTES_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const securityId = (url.searchParams.get('securityId') ?? '').trim()
    if (securityId === '') throw new HttpError(400, 'invalid-input', '缺少 securityId 查询参数')
    const input = {
      securityId,
      offset: queryInteger(url, 'offset', 0, 0, 1_000_000),
      limit: queryInteger(url, 'limit', 20, 1, 50),
    }
    writeJson(res, 200, await runtime.read('note.list', input))
    return
  }

  if (path === MARKET_STATUS_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const stockGroup = url.searchParams.get('stockGroup')
    if (stockGroup !== null && stockGroup !== 'pending' && stockGroup !== 'unconfirmed') {
      throw new HttpError(400, 'invalid-input', 'stockGroup 必须是 pending 或 unconfirmed')
    }
    writeJson(res, 200, await runtime.read('market.status', {
      stockLimit: queryInteger(url, 'stockLimit', MARKET_STATUS_STOCK_PAGE, 1, MARKET_STATUS_STOCK_MAX),
      stockOffset: queryInteger(url, 'stockOffset', 0, 0, 1_000_000),
      ...(stockGroup === null ? {} : { stockGroup }),
    }))
    return
  }

  if (path === MARKET_SERIES_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const securityId = requiredSecurityId(url)
    const period = url.searchParams.get('period') ?? 'day'
    if (!MARKET_PERIODS.some((candidate) => candidate === period)) {
      throw new HttpError(400, 'invalid-input', `period 必须是 ${MARKET_PERIODS.join(' / ')} 之一`)
    }
    const input: Record<string, string | number> = {
      securityId,
      period,
      limit: queryInteger(url, 'limit', MARKET_SERIES_PAGE, 1, MARKET_SERIES_MAX),
    }
    const before = queryDate(url, 'before')
    if (before !== undefined) input.before = before
    const start = queryDate(url, 'start')
    if (start !== undefined) input.start = start
    const adjust = url.searchParams.get('adjust')
    if (adjust !== null) {
      if (adjust !== 'qfq' && adjust !== 'raw') throw new HttpError(400, 'invalid-input', 'adjust 必须是 qfq 或 raw')
      input.adjust = adjust
    }
    writeJson(res, 200, await runtime.read('market.series', input))
    return
  }

  if (path === MARKET_UPDATE_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const runId = (url.searchParams.get('runId') ?? '').trim()
    const input: Record<string, string | number> = {
      itemLimit: queryInteger(url, 'itemLimit', MARKET_UPDATE_ITEM_PAGE, 1, MARKET_UPDATE_ITEM_MAX),
      itemOffset: queryInteger(url, 'itemOffset', 0, 0, 1_000_000),
    }
    if (runId !== '') input.runId = runId
    writeJson(res, 200, await runtime.read('market.update', input))
    return
  }

  if (path === MONITORING_STATUS_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    writeJson(res, 200, await runtime.read('monitoring.status'))
    return
  }

  if (path === MONITORING_SIGNAL_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    writeJson(res, 200, await runtime.read('monitoring.signal'))
    return
  }

  if (path === MONITORING_DATES_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const start = queryDate(url, 'start')
    if (start === undefined) throw new HttpError(400, 'invalid-input', '缺少 start 查询参数（YYYY-MM-DD）')
    const end = queryDate(url, 'end')
    if (end === undefined) throw new HttpError(400, 'invalid-input', '缺少 end 查询参数（YYYY-MM-DD）')
    writeJson(res, 200, await runtime.read('monitoring.dates', { start, end }))
    return
  }

  if (path === MONITORING_HITS_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const input: Record<string, string | number | boolean> = {
      offset: queryInteger(url, 'offset', 0, 0, 1_000_000),
      limit: queryInteger(url, 'limit', MONITORING_HIT_PAGE, 1, MONITORING_HIT_PAGE_MAX),
    }
    const date = queryDate(url, 'date')
    if (date !== undefined) input.date = date
    const ruleKey = optionalQuery(url, 'ruleKey')
    if (ruleKey !== undefined) input.ruleKey = ruleKey
    const securityId = optionalQuery(url, 'securityId')
    if (securityId !== undefined) input.securityId = securityId
    const groupId = optionalQuery(url, 'groupId')
    if (groupId !== undefined) input.groupId = groupId
    const includeViewed = optionalBoolean(url, 'includeViewed')
    if (includeViewed !== undefined) input.includeViewed = includeViewed
    writeJson(res, 200, await runtime.read('monitoring.hits', input))
    return
  }

  if (path === MONITORING_HIT_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const date = queryDate(url, 'date')
    if (date === undefined) {
      throw new HttpError(400, 'invalid-input', '缺少 date 查询参数（YYYY-MM-DD）')
    }
    const subjectKind = requiredQuery(url, 'subjectKind')
    if (subjectKind !== 'security' && subjectKind !== 'group') {
      throw new HttpError(400, 'invalid-input', 'subjectKind 必须是 security 或 group')
    }
    writeJson(res, 200, await runtime.read('monitoring.hit', {
      date,
      subjectKind,
      subjectId: requiredQuery(url, 'subjectId'),
      ...(url.searchParams.has('evaluationId') ? { evaluationIds: url.searchParams.getAll('evaluationId') } : {}),
    }))
    return
  }

  if (path === MONITORING_GRID_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const input: Record<string, string> = {}
    const date = queryDate(url, 'date')
    if (date !== undefined) input.date = date
    const ruleKey = optionalQuery(url, 'ruleKey')
    if (ruleKey !== undefined) input.ruleKey = ruleKey
    writeJson(res, 200, await runtime.read('monitoring.grid', input))
    return
  }

  if (path === MONITORING_RULES_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    writeJson(res, 200, await runtime.read('monitoring.rules'))
    return
  }

  if (path === MONITORING_REVIEWS_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    writeJson(res, 200, await runtime.read('monitoring.reviews', {
      offset: queryInteger(url, 'offset', 0, 0, 1_000_000),
      limit: queryInteger(url, 'limit', MONITORING_REVIEW_PAGE, 1, MONITORING_REVIEW_PAGE_MAX),
    }))
    return
  }

  if (path === MONITORING_REVIEW_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    writeJson(res, 200, await runtime.read('monitoring.review', {
      reviewId: requiredQuery(url, 'reviewId'),
    }))
    return
  }

  if (path === MONITORING_RUN_PATH) {
    if (!requireMethod(req, 'POST', res)) return
    requireSameOrigin(req)
    const body = readCommandBody(await readJsonBody(req), 'monitoring.run')
    writeJson(res, 200, await runtime.execute(body, WEB_ACTOR))
    return
  }

  if (path === MONITORING_RULE_UPDATE_PATH) {
    if (!requireMethod(req, 'POST', res)) return
    requireSameOrigin(req)
    const body = readCommandBody(await readJsonBody(req), 'monitoring.rule.update')
    writeJson(res, 200, await runtime.execute(body, WEB_ACTOR))
    return
  }

  if (path === MONITORING_REVIEW_SAVE_PATH) {
    if (!requireMethod(req, 'POST', res)) return
    requireSameOrigin(req)
    const body = readCommandBody(await readJsonBody(req), 'monitoring.review.save')
    writeJson(res, 200, await runtime.execute(body, WEB_ACTOR))
    return
  }

  if (path === MONITORING_HIT_VIEW_PATH) {
    if (!requireMethod(req, 'POST', res)) return
    requireSameOrigin(req)
    const body = readCommandBody(await readJsonBody(req), 'monitoring.hit.view')
    writeJson(res, 200, await runtime.execute(body, WEB_ACTOR))
    return
  }

  if (path === STATS_BUSINESS_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const { start, end } = requiredStatsRange(url)
    const input: Record<string, string> = { start, end }
    const granularity = optionalQuery(url, 'granularity')
    if (granularity !== undefined) {
      if (!STATS_GRANULARITIES.includes(granularity as StatsGranularity)) {
        throw new HttpError(400, 'invalid-input', `granularity 必须是 ${STATS_GRANULARITIES.join(' / ')} 之一`)
      }
      input.granularity = granularity
    }
    const groupId = optionalQuery(url, 'groupId')
    if (groupId !== undefined) input.groupId = groupId
    writeJson(res, 200, await runtime.read('stats.business', input))
    return
  }

  if (path === STATS_IMPORT_ITEMS_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const { start, end } = requiredStatsRange(url)
    const metric = requiredQuery(url, 'metric')
    if (!STATS_IMPORT_METRICS.includes(metric as StatsImportMetric)) {
      throw new HttpError(400, 'invalid-input', `metric 必须是 ${STATS_IMPORT_METRICS.join(' / ')} 之一`)
    }
    writeJson(res, 200, await runtime.read('stats.import.items', {
      start,
      end,
      metric,
      offset: queryInteger(url, 'offset', 0, 0, 1_000_000),
      limit: queryInteger(url, 'limit', STATS_ITEM_PAGE, 1, STATS_ITEM_PAGE_MAX),
    }))
    return
  }

  if (path === STATS_CLASSIFICATION_ITEMS_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const { start, end } = requiredStatsRange(url)
    const input: Record<string, string | number> = { start, end }
    const kind = optionalQuery(url, 'kind')
    if (kind !== undefined) {
      if (!(STATS_CLASSIFICATION_KINDS as readonly string[]).includes(kind)) {
        throw new HttpError(400, 'invalid-input', `kind 必须是 ${STATS_CLASSIFICATION_KINDS.join(' / ')} 之一`)
      }
      input.kind = kind
    }
    const action = optionalQuery(url, 'action')
    if (action !== undefined) input.action = action
    const state = optionalQuery(url, 'state')
    if (state !== undefined) input.state = state
    const stateAt = queryDate(url, 'stateAt')
    if (stateAt !== undefined) input.stateAt = stateAt
    input.offset = queryInteger(url, 'offset', 0, 0, 1_000_000)
    input.limit = queryInteger(url, 'limit', STATS_ITEM_PAGE, 1, STATS_ITEM_PAGE_MAX)
    writeJson(res, 200, await runtime.read('stats.classification.items', input))
    return
  }

  if (path === STATS_OBSERVATION_ITEMS_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const { start, end } = requiredStatsRange(url)
    const kind = requiredQuery(url, 'kind')
    if (!STATS_OBSERVATION_KINDS.includes(kind as StatsObservationKind)) {
      throw new HttpError(400, 'invalid-input', `kind 必须是 ${STATS_OBSERVATION_KINDS.join(' / ')} 之一`)
    }
    const input: Record<string, string | number> = {
      start,
      end,
      kind,
      offset: queryInteger(url, 'offset', 0, 0, 1_000_000),
      limit: queryInteger(url, 'limit', STATS_ITEM_PAGE, 1, STATS_ITEM_PAGE_MAX),
    }
    const groupId = optionalQuery(url, 'groupId')
    if (groupId !== undefined) input.groupId = groupId
    const stateAt = queryDate(url, 'stateAt')
    if (stateAt !== undefined) input.stateAt = stateAt
    writeJson(res, 200, await runtime.read('stats.observation.items', input))
    return
  }

  if (path === COLLABORATION_OVERVIEW_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    writeJson(res, 200, await requireCollaboration(collaboration).overview())
    return
  }

  if (path === COLLABORATION_SESSION_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const sessionId = (url.searchParams.get('sessionId') ?? '').trim()
    if (sessionId === '') throw new HttpError(400, 'invalid-input', 'sessionId 不能为空；请从协作面板选择一个已关联会话')
    writeJson(res, 200, await requireCollaboration(collaboration).session(sessionId))
    return
  }

  if (path === COLLABORATION_SESSIONS_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    writeJson(res, 200, await requireCollaboration(collaboration).sessions())
    return
  }

  if (path === COLLABORATION_BLOCKED_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    writeJson(res, 200, requireCollaboration(collaboration).blocked())
    return
  }

  // 同一路径区分 GET（按 refId 读序列化）与 POST（插入时固定引用）。
  if (path === COLLABORATION_REFERENCE_PATH) {
    const adapter = requireCollaboration(collaboration)
    if (req.method === 'POST') {
      requireSameOrigin(req)
      writeJson(res, 200, await adapter.fixReference(await readJsonBody(req)))
      return
    }
    if (req.method === 'GET') {
      writeJson(res, 200, await adapter.fetchReference(requiredQuery(url, 'refId')))
      return
    }
    writeError(res, 405, 'method-not-allowed', `${path} 只接受 GET 或 POST`)
    return
  }

  if (path === COLLABORATION_CONTEXT_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    const sessionId = requiredQuery(url, 'sessionId')
    const input: Record<string, string> = { sessionId }
    const nativeMessageId = (url.searchParams.get('nativeMessageId') ?? '').trim()
    if (nativeMessageId !== '') input.nativeMessageId = nativeMessageId
    const contextRef = (url.searchParams.get('contextRef') ?? '').trim()
    if (contextRef !== '') input.contextRef = contextRef
    writeJson(res, 200, await requireCollaboration(collaboration).context(input))
    return
  }

  if (path === COLLABORATION_DELIVER_PATH) {
    if (!requireMethod(req, 'POST', res)) return
    requireSameOrigin(req)
    throw new HttpError(410, 'retired', '旧委派已停用，请附上研究引用')
  }

  if (path === COLLABORATION_HOLD_PATH) {
    if (!requireMethod(req, 'POST', res)) return
    requireSameOrigin(req)
    writeJson(res, 200, await requireCollaboration(collaboration).hold(await readJsonBody(req)))
    return
  }

  if (path === COLLABORATION_RESUME_PATH) {
    if (!requireMethod(req, 'POST', res)) return
    requireSameOrigin(req)
    writeJson(res, 200, await requireCollaboration(collaboration).resume(await readJsonBody(req)))
    return
  }

  if (path === COLLABORATION_CONFLICT_PATH) {
    if (!requireMethod(req, 'POST', res)) return
    requireSameOrigin(req)
    writeJson(res, 200, await requireCollaboration(collaboration).conflict(await readJsonBody(req)))
    return
  }


  if (path === WENCAI_ASSISTANT_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    if (assistant === undefined) {
      writeAssistantUnavailable(res, '插件没有随包提供页面助手文件')
      return
    }
    try {
      writeJson(res, 200, assistant.descriptor())
    } catch (error) {
      writeAssistantUnavailable(res, detailOf(error))
    }
    return
  }

  if (path === WENCAI_ASSISTANT_ZIP_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    if (assistant === undefined) {
      writeAssistantUnavailable(res, '插件没有随包提供页面助手文件')
      return
    }
    try {
      const filename = assistant.descriptor().zip.filename
      writeBinary(res, 200, assistant.zip(), {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename="${filename}"`,
      })
    } catch (error) {
      writeAssistantUnavailable(res, detailOf(error))
    }
    return
  }

  if (path === WENCAI_ASSISTANT_EXTRACT_PATH) {
    if (!requireMethod(req, 'GET', res)) return
    if (assistant === undefined) {
      writeAssistantUnavailable(res, '插件没有随包提供页面助手文件')
      return
    }
    try {
      const asset = assistant.asset('extract.js')
      if (asset === null) {
        writeError(res, 404, 'assistant-asset-missing', '页面助手包缺少 extract.js；重新安装插件后再试')
        return
      }
      writeBinary(res, 200, asset.body, { 'content-type': asset.type })
    } catch (error) {
      writeAssistantUnavailable(res, detailOf(error))
    }
    return
  }

  writeError(res, 404, 'not-found', `未知路由 ${path}`)
}

/** 页面助手包不可用时的统一 503：讲清缺什么，并给用户一句可执行的下一步。 */
function writeAssistantUnavailable(res: ServerResponse, detail: string): void {
  writeError(res, 503, 'assistant-unavailable', `页面助手包不可用：${detail}`, {
    nextStep: '重新安装 DailyScreen 插件（确认发行包内含 resources/page-assistant）后重试',
  })
}

/** 协作 Adapter 未挂载（插件被裁剪或宿主上下文缺 tools）时的可诊断 503。 */
function requireCollaboration(adapter: CollaborationAdapter | undefined): CollaborationAdapter {
  if (adapter === undefined) {
    throw new HttpError(503, 'collaboration-unavailable', '协作 Adapter 未装载；请在插件管理中重新启用 DailyScreen 后重试')
  }
  return adapter
}

function detailOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 行情路由只接受 `代码.交易所` 形式的证券身份。 */
function requiredSecurityId(url: URL): string {
  const securityId = (url.searchParams.get('securityId') ?? '').trim()
  if (!/^\d{6}\.(SH|SZ|BJ)$/.test(securityId)) {
    throw new HttpError(400, 'invalid-input', 'securityId 必须是 `代码.交易所`（如 600000.SH）')
  }
  return securityId
}

/** 必填查询参数；缺省或全空白直接 400，不把空串当成有效身份。 */
function requiredQuery(url: URL, name: string): string {
  const value = (url.searchParams.get(name) ?? '').trim()
  if (value === '') throw new HttpError(400, 'invalid-input', `缺少 ${name} 查询参数`)
  return value
}

/** 可选查询参数：缺省或全空白返回 undefined，由 Core 使用自己的默认值。 */
function optionalQuery(url: URL, name: string): string | undefined {
  const value = (url.searchParams.get(name) ?? '').trim()
  return value === '' ? undefined : value
}

/** 可选布尔查询参数：只接受 `true` / `false`，其余值直接 400。 */
function optionalBoolean(url: URL, name: string): boolean | undefined {
  const raw = url.searchParams.get(name)
  if (raw === null || raw === '') return undefined
  if (raw !== 'true' && raw !== 'false') {
    throw new HttpError(400, 'invalid-input', `${name} 必须是 true 或 false`)
  }
  return raw === 'true'
}

/**
 * 领域写请求体：`{ requestId, ...input }`。requestId 由浏览器持有并在重试时沿用；
 * 服务端不代造身份，避免「已发布但响应丢失」被登记成第二次写入。
 */
function readCommandBody(
  body: unknown,
  name: string,
): { requestId: string; command: Command } {
  if (!isRecord(body)) {
    throw new HttpError(400, 'invalid-input', '请求体必须是 JSON 对象')
  }
  const requestId = body.requestId
  if (typeof requestId !== 'string' || requestId.trim() === '') {
    throw new HttpError(400, 'invalid-request-id', 'requestId 必须是非空字符串（调用方提供，宿主不会代造）')
  }
  if (requestId.length > 128) {
    throw new HttpError(400, 'invalid-request-id', 'requestId 长度不得超过 128')
  }
  const input: JsonObject = {}
  for (const [key, value] of Object.entries(body)) {
    if (key === 'requestId') continue
    input[key] = value as JsonValue
  }
  return { requestId, command: { name, input } }
}

/** 可选的 ISO 日期参数；缺省返回 undefined，格式不对直接 400。 */
function queryDate(url: URL, name: string): string | undefined {
  const raw = url.searchParams.get(name)
  if (raw === null || raw === '') return undefined
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw new HttpError(400, 'invalid-input', `${name} 必须是 YYYY-MM-DD`)
  }
  return raw
}

/** 四条统计路由共用的必填起止日；缺任一端给出同一条 400 说明。 */
function requiredStatsRange(url: URL): { start: string; end: string } {
  const start = queryDate(url, 'start')
  if (start === undefined) {
    throw new HttpError(400, 'invalid-input', '缺少 start 查询参数（YYYY-MM-DD）')
  }
  const end = queryDate(url, 'end')
  if (end === undefined) {
    throw new HttpError(400, 'invalid-input', '缺少 end 查询参数（YYYY-MM-DD）')
  }
  return { start, end }
}

/** 分页参数只收十进制整数：`10oops`、`-1` 一律 400，不做截断。 */
function queryInteger(url: URL, name: string, fallback: number, min: number, max: number): number {
  const raw = url.searchParams.get(name)
  if (raw === null || raw === '') return fallback
  if (!/^\d+$/.test(raw)) throw new HttpError(400, 'invalid-input', `${name} 必须是非负整数`)
  const value = Number(raw)
  if (value < min || value > max) {
    throw new HttpError(400, 'invalid-input', `${name} 必须在 ${min}..${max} 之间`)
  }
  return value
}

/**
 * 上传暂存的来源类型：缺省按 CSV（兼容既有调用），其余必须是约定值。
 * 类型参与受理身份，因此不能让面板随手发明一个值。
 */
function readSourceKind(raw: string | null): SourceKind {
  if (raw === null || raw === '') return 'csv'
  const kind = SOURCE_KINDS.find((candidate) => candidate === raw)
  if (kind === undefined) {
    throw new HttpError(400, 'invalid-input', `kind 必须是 ${SOURCE_KINDS.join(' / ')} 之一`)
  }
  return kind
}

/** 维护入口入参：动作、实例 ID 与 PID 都由状态报文原样带回，不允许面板自造。 */
function readRecoverRequest(body: unknown): CoreRecoverRequest {
  if (!isRecord(body)) throw new HttpError(400, 'invalid-input', '请求体必须是 JSON 对象')
  const { action, instanceId, pid } = body
  if (action !== 'terminate-unresponsive') {
    throw new HttpError(400, 'invalid-input', 'action 目前只支持 terminate-unresponsive')
  }
  if (typeof instanceId !== 'string' || instanceId === '') {
    throw new HttpError(400, 'invalid-input', '缺少 instanceId：请刷新状态后按实际实例重试')
  }
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    throw new HttpError(400, 'invalid-input', '缺少有效 pid：请刷新状态后按实际实例重试')
  }
  return { action, instanceId, pid }
}

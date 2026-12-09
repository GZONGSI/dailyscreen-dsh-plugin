/**
 * 监控、组内星标与周期复盘的 Host 路由测试。
 *
 * 只验证接线：读接口把 kind 与参数原样交给 Core，写接口用固定命令名和
 * `WEB_ACTOR` 走 execute，参数与来源校验在进入 Core 之前给出可解释的 4xx。
 * 不启动 Python worker，也不覆盖 Core 的业务校验（由 Python 测试负责）。
 */
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'

import type { ExecuteResponse } from '../src/contracts/api.ts'
import type { Actor, JsonObject } from '../src/contracts/protocol.ts'
import { createApiHandler } from '../src/host/routes.ts'
import type { PluginRuntime } from '../src/host/runtime.ts'

const receipt = {
  requestId: 'req-1',
  commandName: 'monitoring.run',
  actorId: 'web-panel',
  status: 'committed',
  createdAt: '2026-11-26T00:00:00.000Z',
}

const reads: { kind: string; input: unknown }[] = []
const executions: { body: unknown; actor: Actor }[] = []
let authRejection: 401 | 403 | 503 | undefined

const runtime = {
  read: async (kind: string, input?: JsonObject) => {
    reads.push({ kind, input })
    return { kind }
  },
  execute: async (body: unknown, actor: Actor): Promise<ExecuteResponse> => {
    executions.push({ body, actor })
    const parsed = body as { requestId: string; command: { name: string } }
    return {
      ok: true,
      requestId: parsed.requestId,
      status: 'committed',
      receipt: { ...receipt, requestId: parsed.requestId, commandName: parsed.command.name },
      result: {
        requestId: parsed.requestId,
        status: 'evaluated',
        targetDates: [],
        runs: [],
        nextStep: '',
      },
    }
  },
} as unknown as PluginRuntime

let server: Server
let origin = ''

before(async () => {
  const handler = createApiHandler(runtime, () => authRejection)
  server = createServer((req, res) => {
    handler(req, res).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500)
        res.end()
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  origin = `http://127.0.0.1:${address.port}`
})

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

function url(route: string): string {
  return `${origin}/dailyscreen/api${route}`
}

function post(route: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url(route), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

async function errorCode(response: Response): Promise<string> {
  const body = (await response.json().catch(() => null)) as { error?: { code?: string } } | null
  return body?.error?.code ?? ''
}

test('GET /monitoring/status 与 /monitoring/rules 只读透传，不传业务入参', async () => {
  reads.length = 0

  const status = await fetch(url('/monitoring/status'))
  assert.equal(status.status, 200)
  assert.deepEqual(reads.at(-1), { kind: 'monitoring.status', input: undefined })

  const rules = await fetch(url('/monitoring/rules'))
  assert.equal(rules.status, 200)
  assert.deepEqual(reads.at(-1), { kind: 'monitoring.rules', input: undefined })
})

test('GET /monitoring/signal 只读透传发布签名；GET /monitoring/dates 要求合法起止日', async () => {
  reads.length = 0

  const signal = await fetch(url('/monitoring/signal'))
  assert.equal(signal.status, 200)
  assert.deepEqual(reads.at(-1), { kind: 'monitoring.signal', input: undefined })

  const dates = await fetch(url('/monitoring/dates?start=2026-09-01&end=2026-09-30'))
  assert.equal(dates.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'monitoring.dates',
    input: { start: '2026-09-01', end: '2026-09-30' },
  })

  for (const query of [
    '',
    'start=2026-09-01',
    'end=2026-09-30',
    'start=2026/09/01&end=2026-09-30',
    'start=2026-09-01&end=2026-9-30',
  ]) {
    const response = await fetch(url(`/monitoring/dates${query === '' ? '' : `?${query}`}`))
    assert.equal(response.status, 400, `${query || '缺少参数'} 应被拒绝`)
    assert.equal(await errorCode(response), 'invalid-input')
  }

  const wrongMethod = await post('/monitoring/dates', { start: '2026-09-01', end: '2026-09-30' })
  assert.equal(wrongMethod.status, 405)
})

test('GET /monitoring/hits 校验分页与布尔参数，并按查询透传筛选', async () => {
  reads.length = 0

  const defaults = await fetch(url('/monitoring/hits'))
  assert.equal(defaults.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'monitoring.hits',
    input: { offset: 0, limit: 50 },
  })

  const filtered = await fetch(url(
    '/monitoring/hits?date=2026-09-30&ruleKey=R1&securityId=600000.SH'
      + '&groupId=group-x&includeViewed=false&offset=10&limit=20',
  ))
  assert.equal(filtered.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'monitoring.hits',
    input: {
      offset: 10,
      limit: 20,
      date: '2026-09-30',
      ruleKey: 'R1',
      securityId: '600000.SH',
      groupId: 'group-x',
      includeViewed: false,
    },
  })

  const viewed = await fetch(url('/monitoring/hits?includeViewed=true'))
  assert.equal(viewed.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'monitoring.hits',
    input: { offset: 0, limit: 50, includeViewed: true },
  })

  for (const query of [
    'limit=0',
    'limit=201',
    'offset=-1',
    'date=2026/09/30',
    'includeViewed=yes',
  ]) {
    const response = await fetch(url(`/monitoring/hits?${query}`))
    assert.equal(response.status, 400, `${query} 应被拒绝`)
    assert.equal(await errorCode(response), 'invalid-input')
  }
})

test('GET /monitoring/grid 透传评估日与规则筛选', async () => {
  reads.length = 0

  const all = await fetch(url('/monitoring/grid?date=2026-09-30'))
  assert.equal(all.status, 200)
  assert.deepEqual(reads.at(-1), { kind: 'monitoring.grid', input: { date: '2026-09-30' } })

  const filtered = await fetch(url('/monitoring/grid?date=2026-09-30&ruleKey=R2'))
  assert.equal(filtered.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'monitoring.grid',
    input: { date: '2026-09-30', ruleKey: 'R2' },
  })

  // 缺省日期由 Core 取最近已评估交易日。
  const fallback = await fetch(url('/monitoring/grid'))
  assert.equal(fallback.status, 200)
  assert.deepEqual(reads.at(-1), { kind: 'monitoring.grid', input: {} })

  const badDate = await fetch(url('/monitoring/grid?date=2026/09/30'))
  assert.equal(badDate.status, 400)
  assert.equal(await errorCode(badDate), 'invalid-input')

  const wrongMethod = await post('/monitoring/grid', { date: '2026-09-30' })
  assert.equal(wrongMethod.status, 405)
})

test('GET /monitoring/hit 要求 YYYY-MM-DD 日期与 security/group 主体', async () => {
  reads.length = 0

  const hit = await fetch(url(
    '/monitoring/hit?date=2026-09-30&subjectKind=security&subjectId=600000.SH',
  ))
  assert.equal(hit.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'monitoring.hit',
    input: { date: '2026-09-30', subjectKind: 'security', subjectId: '600000.SH' },
  })

  const fixed = await fetch(url(
    '/monitoring/hit?date=2026-09-30&subjectKind=security&subjectId=600000.SH&evaluationId=published-original',
  ))
  assert.equal(fixed.status, 200)
  assert.deepEqual(reads.at(-1)?.input, {
    date: '2026-09-30', subjectKind: 'security', subjectId: '600000.SH', evaluationIds: ['published-original'],
  })

  const group = await fetch(url(
    '/monitoring/hit?date=2026-09-30&subjectKind=group&subjectId=group-x',
  ))
  assert.equal(group.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'monitoring.hit',
    input: { date: '2026-09-30', subjectKind: 'group', subjectId: 'group-x' },
  })

  for (const query of [
    'subjectKind=security&subjectId=600000.SH',
    'date=2026-09-30&subjectId=600000.SH',
    'date=2026-09-30&subjectKind=stock&subjectId=600000.SH',
    'date=2026-09-30&subjectKind=security',
  ]) {
    const response = await fetch(url(`/monitoring/hit?${query}`))
    assert.equal(response.status, 400, `${query} 应被拒绝`)
    assert.equal(await errorCode(response), 'invalid-input')
  }
})

test('GET /monitoring/reviews 与 /monitoring/review 透传分页和复盘 ID', async () => {
  reads.length = 0

  const defaults = await fetch(url('/monitoring/reviews'))
  assert.equal(defaults.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'monitoring.reviews',
    input: { offset: 0, limit: 20 },
  })

  const paged = await fetch(url('/monitoring/reviews?offset=20&limit=10'))
  assert.equal(paged.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'monitoring.reviews',
    input: { offset: 20, limit: 10 },
  })

  for (const query of ['limit=0', 'limit=101', 'offset=abc']) {
    const response = await fetch(url(`/monitoring/reviews?${query}`))
    assert.equal(response.status, 400, `${query} 应被拒绝`)
    assert.equal(await errorCode(response), 'invalid-input')
  }

  const review = await fetch(url('/monitoring/review?reviewId=monreview-1'))
  assert.equal(review.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'monitoring.review',
    input: { reviewId: 'monreview-1' },
  })

  const missing = await fetch(url('/monitoring/review'))
  assert.equal(missing.status, 400)
  assert.equal(await errorCode(missing), 'invalid-input')
})

test('POST /monitoring/* 用 WEB_ACTOR 执行固定命令名并去掉请求体外的包装', async () => {
  const cases: {
    path: string
    body: Record<string, unknown>
    command: string
  }[] = [
    {
      path: '/monitoring/run',
      command: 'monitoring.run',
      body: { requestId: 'req-run-1', targetDate: '2026-09-30', ruleKeys: ['R1'], pendingDays: 5 },
    },
    {
      path: '/monitoring/rule/update',
      command: 'monitoring.rule.update',
      body: {
        requestId: 'req-rule-1',
        ruleKey: 'R1',
        enabled: true,
        params: { window: 10 },
        scope: { groupIds: ['group-a', 'group-b'] },
        expectedVersion: 1,
        note: '试算',
      },
    },
    {
      path: '/monitoring/review/save',
      command: 'monitoring.review.save',
      body: {
        requestId: 'req-review-1',
        startDate: '2026-09-01',
        endDate: '2026-09-30',
        ruleKey: null,
        label: '九月复盘',
        resultIds: ['monresult-1', 'monresult-2'],
      },
    },
    {
      path: '/monitoring/hit/view',
      command: 'monitoring.hit.view',
      body: {
        requestId: 'req-view-1',
        targetDate: '2026-09-30',
        subjectKind: 'security',
        subjectId: '600000.SH',
      },
    },
  ]

  for (const item of cases) {
    executions.length = 0
    const response = await post(item.path, item.body)
    assert.equal(response.status, 200, `${item.path} 应成功`)
    const body = (await response.json()) as { ok: boolean; requestId: string; result: unknown }
    assert.equal(body.ok, true)
    assert.deepEqual(body.result, {
      requestId: item.body.requestId,
      status: 'evaluated',
      targetDates: [],
      runs: [],
      nextStep: '',
    })

    const sent = executions.at(-1)
    assert.ok(sent !== undefined, `${item.path} 应调用 execute`)
    assert.equal(sent.actor.id, 'web-panel')
    assert.equal(sent.actor.kind, 'human')
    const parsed = sent.body as {
      requestId: string
      command: { name: string; input?: JsonObject }
    }
    assert.equal(parsed.requestId, item.body.requestId)
    assert.equal(parsed.command.name, item.command)
    const { requestId: _requestId, ...expectedInput } = item.body
    assert.deepEqual(parsed.command.input, expectedInput)
  }
})

test('POST /monitoring/rule/update 透传 R6 scope，review/save 透传固定结果 ID', async () => {
  executions.length = 0
  const rule = await post('/monitoring/rule/update', {
    requestId: 'req-scope-1',
    ruleKey: 'R6',
    enabled: true,
    scope: { groupIds: ['group-a', 'group-b'] },
    expectedVersion: 3,
  })
  assert.equal(rule.status, 200)
  const ruleSent = executions.at(-1)?.body as { command: { input?: JsonObject } }
  assert.deepEqual(ruleSent.command.input, {
    ruleKey: 'R6',
    enabled: true,
    scope: { groupIds: ['group-a', 'group-b'] },
    expectedVersion: 3,
  })

  executions.length = 0
  const resultIds = ['monresult-1', 'monresult-2', 'monresult-1']
  const review = await post('/monitoring/review/save', {
    requestId: 'req-ids-1',
    startDate: '2026-09-01',
    endDate: '2026-09-30',
    ruleKey: null,
    resultIds,
  })
  assert.equal(review.status, 200)
  const reviewSent = executions.at(-1)?.body as { command: { input?: JsonObject } }
  // 路由只透传，去重由客户端在浏览结果上完成。
  assert.deepEqual(reviewSent.command.input?.resultIds, resultIds)
})

test('POST /monitoring/* 缺少 requestId 时拒绝且不进入 Core', async () => {
  for (const path of [
    '/monitoring/run',
    '/monitoring/rule/update',
    '/monitoring/review/save',
    '/monitoring/hit/view',
  ]) {
    executions.length = 0
    const response = await post(path, { targetDate: '2026-09-30' })
    assert.equal(response.status, 400, `${path} 缺少 requestId 应 400`)
    assert.equal(await errorCode(response), 'invalid-request-id')
    assert.equal(executions.length, 0)

    const empty = await post(path, { requestId: '   ' })
    assert.equal(empty.status, 400)
    assert.equal(await errorCode(empty), 'invalid-request-id')
    assert.equal(executions.length, 0)
  }
})

test('POST /monitoring/* 校验来源并拒绝错误方法', async () => {
  executions.length = 0
  const crossSite = await post('/monitoring/run', { requestId: 'req-1' }, { 'sec-fetch-site': 'cross-site' })
  assert.equal(crossSite.status, 403)
  assert.equal(await errorCode(crossSite), 'cross-origin')
  assert.equal(executions.length, 0)

  const foreignOrigin = await post('/monitoring/hit/view', { requestId: 'req-1' }, { origin: 'https://evil.example' })
  assert.equal(foreignOrigin.status, 403)

  const sameOrigin = await post(
    '/monitoring/run',
    { requestId: 'req-same-origin' },
    { 'sec-fetch-site': 'same-origin', origin },
  )
  assert.equal(sameOrigin.status, 200)

  const wrongMethod = await fetch(url('/monitoring/run'))
  assert.equal(wrongMethod.status, 405)

  const statusPost = await post('/monitoring/status', { requestId: 'req-1' })
  assert.equal(statusPost.status, 405)
})

test('宿主认证在监控路由之前生效，路由本身不绕过连接守卫', async () => {
  authRejection = 401
  try {
    const response = await fetch(url('/monitoring/status'))
    assert.equal(response.status, 401)
    assert.equal(await errorCode(response), 'unauthenticated')
  } finally {
    authRejection = undefined
  }

  authRejection = 503
  try {
    const response = await fetch(url('/monitoring/hits'))
    assert.equal(response.status, 503)
    assert.equal(await errorCode(response), 'connection-unavailable')
  } finally {
    authRejection = undefined
  }

  const ok = await fetch(url('/monitoring/status'))
  assert.equal(ok.status, 200)
})

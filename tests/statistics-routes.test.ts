/**
 * 业务统计（工单 04）四条只读 Host 路由测试。
 *
 * 只验证接线：路由先校验必填参数、枚举与分页，再把 kind 与 input 原样交给 Core；
 * 合法请求的透传形状（含省略的 granularity 与默认分页）必须与契约一致。
 * 不启动 Python worker，也不覆盖 Core 的统计口径（由 Python 测试负责）。
 */
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'

import type { JsonObject } from '../src/contracts/protocol.ts'
import { createApiHandler } from '../src/host/routes.ts'
import type { PluginRuntime } from '../src/host/runtime.ts'

const reads: { kind: string; input: unknown }[] = []
let authRejection: 401 | 403 | 503 | undefined

const runtime = {
  read: async (kind: string, input?: JsonObject) => {
    reads.push({ kind, input })
    return { kind }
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

async function errorCode(response: Response): Promise<string> {
  const body = (await response.json().catch(() => null)) as { error?: { code?: string } } | null
  return body?.error?.code ?? ''
}

/** 四条统计路由：业务入口无额外必填参数，三条明细路由各有自己的必填筛选。 */
const routes = [
  { path: '/stats/business', readKind: 'stats.business', required: '' },
  { path: '/stats/import/items', readKind: 'stats.import.items', required: 'metric=batches' },
  { path: '/stats/classification/items', readKind: 'stats.classification.items', required: 'kind=actions' },
  { path: '/stats/observation/items', readKind: 'stats.observation.items', required: 'kind=joins' },
] as const

test('四条统计路由都要求合法 start/end，校验失败不进入 Core', async () => {
  for (const route of routes) {
    reads.length = 0
    for (const query of [
      '',
      'start=2026-09-01',
      'end=2026-09-30',
      'start=2026/09/01&end=2026-09-30',
      'start=2026-09-01&end=2026-9-30',
      'start=2026-09-01&end=2026-09-30T00:00:00',
    ]) {
      const response = await fetch(url(`${route.path}${query === '' ? '' : `?${query}`}`))
      assert.equal(response.status, 400, `${route.path} ${query || '缺少参数'} 应被拒绝`)
      assert.equal(await errorCode(response), 'invalid-input')
    }
    assert.equal(reads.length, 0, `${route.path} 的参数错误不应进入 Core`)
  }
})

test('单证券业务时间线要求证券与截止日并透传分页，不受区间起日影响', async () => {
  reads.length=0
  for(const q of ['end=2026-11-21','securityId=000001.SZ','securityId=000001.SZ&end=x','securityId=000001.SZ&end=2026-11-21&limit=-1']){
    assert.equal((await fetch(url('/stats/security/history?'+q))).status,400)
  }
  assert.equal(reads.length,0)
  const page=await fetch(url('/stats/security/history?securityId=000001.SZ&end=2026-11-21&offset=5&limit=5'))
  assert.equal(page.status,200)
  assert.deepEqual(reads.at(-1),{kind:'stats.security.history',input:{securityId:'000001.SZ',end:'2026-11-21',offset:5,limit:5}})
})

test('GET /stats/business 透传日期与可选 granularity/groupId；默认粒度不透传', async () => {
  reads.length = 0

  const defaults = await fetch(url('/stats/business?start=2026-09-01&end=2026-09-30'))
  assert.equal(defaults.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'stats.business',
    input: { start: '2026-09-01', end: '2026-09-30' },
  })

  const weekly = await fetch(url(
    '/stats/business?start=2026-09-01&end=2026-09-30&granularity=week&groupId=group-a',
  ))
  assert.equal(weekly.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'stats.business',
    input: { start: '2026-09-01', end: '2026-09-30', granularity: 'week', groupId: 'group-a' },
  })

  const monthly = await fetch(url(
    '/stats/business?start=2026-09-01&end=2026-09-30&granularity=month',
  ))
  assert.equal(monthly.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'stats.business',
    input: { start: '2026-09-01', end: '2026-09-30', granularity: 'month' },
  })

  for (const granularity of ['quarter', 'daily', 'WEEK']) {
    const response = await fetch(url(
      `/stats/business?start=2026-09-01&end=2026-09-30&granularity=${granularity}`,
    ))
    assert.equal(response.status, 400, `granularity=${granularity} 应被拒绝`)
    assert.equal(await errorCode(response), 'invalid-input')
  }

  // 只有三次合法请求留下了读调用；非法枚举在进入 Core 之前就被拦下。
  assert.equal(reads.length, 3)
})

test('GET /stats/import/items 要求 metric 枚举，合法请求透传默认分页', async () => {
  reads.length = 0

  for (const query of [
    'start=2026-09-01&end=2026-09-30',
    'start=2026-09-01&end=2026-09-30&metric=',
    'start=2026-09-01&end=2026-09-30&metric=multi_selections',
    'start=2026-09-01&end=2026-09-30&metric=unknown',
  ]) {
    const response = await fetch(url(`/stats/import/items?${query}`))
    assert.equal(response.status, 400, `${query} 应被拒绝`)
    assert.equal(await errorCode(response), 'invalid-input')
  }
  assert.equal(reads.length, 0)

  // 新增的明细入口（去重证券、同日多来源）与既有指标一样透传。
  for (const metric of ['securities', 'multi-source']) {
    const response = await fetch(url(
      `/stats/import/items?start=2026-09-01&end=2026-09-30&metric=${metric}`,
    ))
    assert.equal(response.status, 200, `metric=${metric} 应被接受`)
    assert.deepEqual(reads.at(-1), {
      kind: 'stats.import.items',
      input: { start: '2026-09-01', end: '2026-09-30', metric, offset: 0, limit: 50 },
    })
  }

  const defaults = await fetch(url(
    '/stats/import/items?start=2026-09-01&end=2026-09-30&metric=batches',
  ))
  assert.equal(defaults.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'stats.import.items',
    input: { start: '2026-09-01', end: '2026-09-30', metric: 'batches', offset: 0, limit: 50 },
  })

  const paged = await fetch(url(
    '/stats/import/items?start=2026-09-01&end=2026-09-30&metric=sources&offset=20&limit=10',
  ))
  assert.equal(paged.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'stats.import.items',
    input: { start: '2026-09-01', end: '2026-09-30', metric: 'sources', offset: 20, limit: 10 },
  })
})

test('GET /stats/classification/items 校验 kind 枚举，透传动作/状态筛选与分页', async () => {
  reads.length = 0

  for (const kind of ['actions', 'states', 'backlog', 'securities', 'enqueued']) {
    const response = await fetch(url(
      `/stats/classification/items?start=2026-09-01&end=2026-09-30&kind=${kind}`,
    ))
    assert.equal(response.status, 200, `kind=${kind} 应被接受`)
    assert.deepEqual(reads.at(-1), {
      kind: 'stats.classification.items',
      input: { start: '2026-09-01', end: '2026-09-30', kind, offset: 0, limit: 50 },
    })
  }

  // 未指定 kind 时交给 Core 取默认口径，Host 不代填。
  const defaults = await fetch(url(
    '/stats/classification/items?start=2026-09-01&end=2026-09-30',
  ))
  assert.equal(defaults.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'stats.classification.items',
    input: { start: '2026-09-01', end: '2026-09-30', offset: 0, limit: 50 },
  })

  const states = await fetch(url(
    '/stats/classification/items?start=2026-09-01&end=2026-09-30&kind=states'
      + '&state=dismissed&stateAt=2026-09-30&offset=5&limit=10',
  ))
  assert.equal(states.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'stats.classification.items',
    input: {
      start: '2026-09-01',
      end: '2026-09-30',
      kind: 'states',
      state: 'dismissed',
      stateAt: '2026-09-30',
      offset: 5,
      limit: 10,
    },
  })

  const actions = await fetch(url(
    '/stats/classification/items?start=2026-09-01&end=2026-09-30&kind=actions&action=dismissed',
  ))
  assert.equal(actions.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'stats.classification.items',
    input: {
      start: '2026-09-01',
      end: '2026-09-30',
      kind: 'actions',
      action: 'dismissed',
      offset: 0,
      limit: 50,
    },
  })

  const readsBefore = reads.length
  for (const query of [
    'kind=action',
    'kind=all',
    'kind=ACTIONS',
    'kind=states&stateAt=2026/09/30',
  ]) {
    const response = await fetch(url(
      `/stats/classification/items?start=2026-09-01&end=2026-09-30&${query}`,
    ))
    assert.equal(response.status, 400, `${query} 应被拒绝`)
    assert.equal(await errorCode(response), 'invalid-input')
  }
  assert.equal(reads.length, readsBefore, '非法 kind/stateAt 不应进入 Core')
})

test('GET /stats/observation/items 要求 kind 枚举，透传 groupId 与分页', async () => {
  reads.length = 0

  for (const query of [
    'start=2026-09-01&end=2026-09-30',
    'start=2026-09-01&end=2026-09-30&kind=',
    'start=2026-09-01&end=2026-09-30&kind=join',
    'start=2026-09-01&end=2026-09-30&kind=moves',
    'start=2026-09-01&end=2026-09-30&kind=JOINS',
  ]) {
    const response = await fetch(url(`/stats/observation/items?${query}`))
    assert.equal(response.status, 400, `${query} 应被拒绝`)
    assert.equal(await errorCode(response), 'invalid-input')
  }
  assert.equal(reads.length, 0)

  for (const kind of ['joins', 'leaves', 'moved', 'members']) {
    const response = await fetch(url(
      `/stats/observation/items?start=2026-09-01&end=2026-09-30&kind=${kind}`,
    ))
    assert.equal(response.status, 200, `kind=${kind} 应被接受`)
    assert.deepEqual(reads.at(-1), {
      kind: 'stats.observation.items',
      input: { start: '2026-09-01', end: '2026-09-30', kind, offset: 0, limit: 50 },
    })
  }

  const filtered = await fetch(url(
    '/stats/observation/items?start=2026-09-01&end=2026-09-30&kind=members'
      + '&groupId=group-a&stateAt=2026-09-20&offset=40&limit=20',
  ))
  assert.equal(filtered.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'stats.observation.items',
    input: {
      start: '2026-09-01',
      end: '2026-09-30',
      kind: 'members',
      stateAt: '2026-09-20',
      offset: 40,
      limit: 20,
      groupId: 'group-a',
    },
  })
})

test('三条明细路由统一校验 offset/limit 的整数与边界，上限内原样透传', async () => {
  for (const route of routes.slice(1)) {
    reads.length = 0
    for (const query of [
      'offset=-1',
      'offset=abc',
      'offset=1.5',
      'offset=1000001',
      'limit=0',
      'limit=201',
      'limit=abc',
      'limit=1.5',
    ]) {
      const response = await fetch(url(
        `${route.path}?start=2026-09-01&end=2026-09-30&${route.required}&${query}`,
      ))
      assert.equal(response.status, 400, `${route.path} ${query} 应被拒绝`)
      assert.equal(await errorCode(response), 'invalid-input')
    }
    assert.equal(reads.length, 0, `${route.path} 的非法分页不应进入 Core`)

    const maxed = await fetch(url(
      `${route.path}?start=2026-09-01&end=2026-09-30&${route.required}&offset=1000000&limit=200`,
    ))
    assert.equal(maxed.status, 200)
    const sent = reads.at(-1)
    assert.equal(sent?.kind, route.readKind)
    const input = sent?.input as Record<string, unknown>
    assert.equal(input.offset, 1_000_000)
    assert.equal(input.limit, 200)
  }
})

test('四条统计路由只接受 GET，其他方法返回 405 且不进入 Core', async () => {
  for (const route of routes) {
    reads.length = 0
    const response = await fetch(
      url(`${route.path}?start=2026-09-01&end=2026-09-30&${route.required}`),
      { method: 'POST' },
    )
    assert.equal(response.status, 405, `${route.path} POST 应 405`)
    assert.equal(await errorCode(response), 'method-not-allowed')
    assert.equal(reads.length, 0)
  }
})

test('宿主认证守卫先于统计路由生效（401/503）', async () => {
  reads.length = 0

  authRejection = 401
  try {
    const response = await fetch(url('/stats/business?start=2026-09-01&end=2026-09-30'))
    assert.equal(response.status, 401)
    assert.equal(await errorCode(response), 'unauthenticated')
  } finally {
    authRejection = undefined
  }

  authRejection = 503
  try {
    const response = await fetch(url(
      '/stats/observation/items?start=2026-09-01&end=2026-09-30&kind=joins',
    ))
    assert.equal(response.status, 503)
    assert.equal(await errorCode(response), 'connection-unavailable')
  } finally {
    authRejection = undefined
  }

  assert.equal(reads.length, 0, '未认证请求不应进入 Core')

  const ok = await fetch(url('/stats/business?start=2026-09-01&end=2026-09-30'))
  assert.equal(ok.status, 200)
})

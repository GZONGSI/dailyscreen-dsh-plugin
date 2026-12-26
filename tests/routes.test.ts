/**
 * 同源路由测试：面板真正会调到的四个端点，以及错误码到 HTTP 状态的映射。
 * 这里用真实的 http server 跑一遍，而不是只测函数返回值。
 */
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'

import type { StatusPayload } from '../src/contracts/api.ts'
import type { Actor, JsonObject } from '../src/contracts/protocol.ts'
import { CoreClientError } from '../src/host/core-client.ts'
import { createApiHandler } from '../src/host/routes.ts'
import type { PluginRuntime } from '../src/host/runtime.ts'

const statusPayload: StatusPayload = {
  plugin: { name: 'dailyscreen-dsh-plugin', version: '0.1.0' },
  ready: true,
  now: '2026-11-10T00:00:00.000Z',
  isolation: { hostPid: 11, dshHome: '/h', dataDir: '/d' },
  python: { executable: '/p', source: 'venv', checks: [] },
  worker: { phase: 'ready', pid: 12, restartCount: 0, stderrTail: [] },
  protocol: 1,
  runtime: {
    hostVersion: '0.1.0',
    preparedVersion: '0.1.0',
    currentVersion: null,
    launch: null,
    versions: [],
    maintenance: null,
    shared: { marketAuto: null, confirmed: false, values: [], decisionRequired: false, claims: [] },
    legacyLock: false,
    problem: null,
  },
}

const receipt = {
  requestId: 'req-1',
  commandName: 'smoke.echo',
  actorId: 'web-panel',
  status: 'committed',
  createdAt: '2026-11-10T00:00:01.000Z',
}

const seenActors: Actor[] = []
let executeFailure: Error | null = null
let stagingFailure: Error | null = null
const reads: { kind: string; input: unknown }[] = []

const runtime = {
  status: async (): Promise<StatusPayload> => statusPayload,
  execute: async (body: unknown, actor: Actor) => {
    seenActors.push(actor)
    if (executeFailure !== null) throw executeFailure
    const input = body as { requestId: string; command: { name: string } }
    const result: JsonObject = { echo: 'ok', command: input.command.name }
    return { ok: true, requestId: input.requestId, status: 'committed', receipt, result }
  },
  receipt: async (requestId: string) => ({ ok: true, receipt: { ...receipt, requestId }, result: {} }),
  retry: async (): Promise<StatusPayload> => statusPayload,
  stage: async (name: string, kind: string, data: Buffer) => {
    if (stagingFailure !== null) throw stagingFailure
    return { ok: true, stagingId: 'staging-1', name, kind, size: data.length }
  },
  read: async (kind: string, input?: JsonObject) => {
    reads.push({ kind, input })
    return { kind, total: 0, items: [], batches: [], requests: [] }
  },
} as unknown as PluginRuntime

let server: Server
let origin = ''

before(async () => {
  const handler = createApiHandler(runtime, () => undefined)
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

test('GET /status 返回准备状态与隔离信息', async () => {
  const response = await fetch(url('/status'))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const body = (await response.json()) as StatusPayload
  assert.equal(body.plugin.name, 'dailyscreen-dsh-plugin')
  assert.equal(body.isolation.dataDir, '/d')
})

test('POST /execute 由路由填写 Actor，忽略请求体里的 actor', async () => {
  seenActors.length = 0
  const response = await fetch(url('/execute'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: 'req-1', actor: { id: '伪造' }, command: { name: 'smoke.echo' } }),
  })
  assert.equal(response.status, 200)
  const body = (await response.json()) as { ok: boolean; status: string; result: JsonObject }
  assert.equal(body.ok, true)
  assert.equal(body.status, 'committed')
  assert.equal(body.result.command, 'smoke.echo')
  assert.equal(seenActors.length, 1)
  assert.equal(seenActors[0]?.id, 'web-panel')
})

test('GET /receipt 缺少 requestId 时报 400，带参数则返回回执', async () => {
  const missing = await fetch(url('/receipt'))
  assert.equal(missing.status, 400)
  const missingBody = (await missing.json()) as { error: { code: string } }
  assert.equal(missingBody.error.code, 'invalid-request-id')

  const found = await fetch(url('/receipt?requestId=req-2'))
  assert.equal(found.status, 200)
  const foundBody = (await found.json()) as { receipt: { requestId: string } }
  assert.equal(foundBody.receipt.requestId, 'req-2')
})

test('POST /retry 返回最新的准备状态', async () => {
  const response = await fetch(url('/retry'), { method: 'POST' })
  assert.equal(response.status, 200)
  const body = (await response.json()) as StatusPayload
  assert.equal(body.ready, true)
})

test('方法不匹配、未知路由与坏 JSON 都有明确状态码', async () => {
  const wrongMethod = await fetch(url('/status'), { method: 'POST' })
  assert.equal(wrongMethod.status, 405)

  const unknown = await fetch(url('/nope'))
  assert.equal(unknown.status, 404)
  const unknownBody = (await unknown.json()) as { error: { code: string } }
  assert.equal(unknownBody.error.code, 'not-found')

  const badJson = await fetch(url('/execute'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not json',
  })
  assert.equal(badJson.status, 400)
  const badJsonBody = (await badJson.json()) as { error: { code: string } }
  assert.equal(badJsonBody.error.code, 'invalid-json')
})

const retiredResearchReads = [
  '/research/snapshots',
  '/research/snapshot?snapshotId=snap-0123456789ab',
  '/research/snapshot/data?snapshotId=snap-0123456789ab&securityId=600000.SH',
  '/research/artifacts',
  '/research/artifact?artifactId=artifact-0123456789ab',
  '/research/selection?artifactId=artifact-0123456789ab&version=1&objectKind=row&objectId=row-1',
  '/research/compare?artifactId=artifact-0123456789ab&left=1&right=2',
  '/research/knowledge',
  '/research/knowledge/item?kind=method&name=maotai-range-review',
]

test('Research 只读入口退役后全部 404', async () => {
  const before = [reads.length, seenActors.length]
  for (const route of retiredResearchReads) {
    const response = await fetch(url(route))
    assert.equal(response.status, 404, `${route} 不应再注册（实际 HTTP ${response.status}）`)
  }
  assert.deepEqual([reads.length, seenActors.length], before, '退役路由不应触达 Core')
})

test('Research 写入入口退役后全部 404', async () => {
  const before = [reads.length, seenActors.length]
  for (const route of ['/research/capture', '/research/followup']) {
    const response = await fetch(url(route), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ requestId: 'retired-write', command: { name: 'research.capture', input: {} } }),
    })
    assert.equal(response.status, 404, `${route} 不应再注册（实际 HTTP ${response.status}）`)
  }
  assert.deepEqual([reads.length, seenActors.length], before, '退役路由不应触达 Core')
})

test('跨源写请求被拒绝，同源照常放行', async () => {
  const crossSite = await fetch(url('/execute'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
    body: JSON.stringify({ command: { name: 'smoke.echo' } }),
  })
  assert.equal(crossSite.status, 403)
  const crossSiteBody = (await crossSite.json()) as { error: { code: string } }
  assert.equal(crossSiteBody.error.code, 'cross-origin')

  const foreignOrigin = await fetch(url('/retry'), {
    method: 'POST',
    headers: { origin: 'https://evil.example' },
  })
  assert.equal(foreignOrigin.status, 403)

  const sameOrigin = await fetch(url('/execute'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin },
    body: JSON.stringify({ command: { name: 'smoke.echo' } }),
  })
  assert.equal(sameOrigin.status, 200)
})

test('观察与证券查找读取路由保持只读并校验参数', async () => {
  reads.length = 0
  const groups = await fetch(url('/observation/groups'))
  assert.equal(groups.status, 200)
  assert.deepEqual(reads.at(-1), { kind: 'observation.groups', input: { offset: 0, limit: 200 } })

  const view = await fetch(url('/observation?offset=100&limit=50'))
  assert.equal(view.status, 200)
  assert.deepEqual(reads.at(-1), { kind: 'observation.view', input: { offset: 100, limit: 50 } })
  assert.equal((await fetch(url('/observation?limit=101'))).status, 400)
  assert.equal((await fetch(url('/observation/groups?offset=-1'))).status, 400)

  const search = await fetch(url('/search?q=%E5%B9%B3%E5%AE%89&limit=5'))
  assert.equal(search.status, 200)
  assert.deepEqual(reads.at(-1), { kind: 'security.search', input: { query: '平安', limit: 5 } })

  const missing = await fetch(url('/search'))
  assert.equal(missing.status, 400)
  const invalid = await fetch(url('/search?q=x&limit=21'))
  assert.equal(invalid.status, 400)

  const notes = await fetch(url('/notes?securityId=000001.SZ&offset=20&limit=5'))
  assert.equal(notes.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'note.list',
    input: { securityId: '000001.SZ', offset: 20, limit: 5 },
  })
  const noSecurity = await fetch(url('/notes'))
  assert.equal(noSecurity.status, 400)
  const invalidNotes = await fetch(url('/notes?securityId=000001.SZ&limit=51'))
  assert.equal(invalidNotes.status, 400)
})

test('内部错误码映射到可区分的外部状态', async () => {
  executeFailure = new CoreClientError('not-ready', '运行准备未通过')
  try {
    const notReady = await fetch(url('/execute'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: { name: 'smoke.echo' } }),
    })
    assert.equal(notReady.status, 503)
    const body = (await notReady.json()) as { error: { code: string; message: string } }
    assert.equal(body.error.code, 'not-ready')
  } finally {
    executeFailure = null
  }

  executeFailure = new CoreClientError('data-dir-busy', '数据目录已被占用')
  try {
    const busy = await fetch(url('/execute'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: { name: 'smoke.echo' } }),
    })
    assert.equal(busy.status, 409)
  } finally {
    executeFailure = null
  }

  executeFailure = new CoreClientError('unknown-command', '未知命令')
  try {
    const unknown = await fetch(url('/execute'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: { name: 'not.a.command' } }),
    })
    assert.equal(unknown.status, 400)
    const body = (await unknown.json()) as { error: { code: string } }
    assert.equal(body.error.code, 'unknown-command')
  } finally {
    executeFailure = null
  }

  executeFailure = new CoreClientError('request-conflict', '同一个 requestId 已经用于另一份内容')
  try {
    const conflict = await fetch(url('/execute'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'req-1', command: { name: 'smoke.echo' } }),
    })
    assert.equal(conflict.status, 409)
    const body = (await conflict.json()) as { error: { code: string } }
    assert.equal(body.error.code, 'request-conflict')
  } finally {
    executeFailure = null
  }

  executeFailure = new CoreClientError('state-conflict', '批次当前状态为 published；只有待选择的批次需要确认')
  try {
    const conflict = await fetch(url('/execute'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'req-1', command: { name: 'import.resolve' } }),
    })
    assert.equal(conflict.status, 409)
    const body = (await conflict.json()) as { error: { code: string } }
    assert.equal(body.error.code, 'state-conflict')
  } finally {
    executeFailure = null
  }

  executeFailure = new Error('意外炸了')
  try {
    const boom = await fetch(url('/execute'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: { name: 'smoke.echo' } }),
    })
    assert.equal(boom.status, 500)
    const body = (await boom.json()) as { error: { code: string } }
    assert.equal(body.error.code, 'internal-error')
  } finally {
    executeFailure = null
  }
})

test('POST /staging 收原始字节并返回暂存引用，缺文件名与跨源写入被拒', async () => {
  const missingName = await fetch(url('/staging'), { method: 'POST', body: 'x' })
  assert.equal(missingName.status, 400)
  const missingBody = (await missingName.json()) as { error: { code: string } }
  assert.equal(missingBody.error.code, 'invalid-input')

  const crossSite = await fetch(url('/staging?name=a.csv'), {
    method: 'POST',
    headers: { 'sec-fetch-site': 'cross-site' },
    body: 'x',
  })
  assert.equal(crossSite.status, 403)

  const uploaded = await fetch(url('/staging?name=a.csv'), { method: 'POST', body: '代码\n000001\n' })
  assert.equal(uploaded.status, 200)
  const body = (await uploaded.json()) as { ok: boolean; stagingId: string; name: string; kind: string; size: number }
  assert.equal(body.stagingId, 'staging-1')
  assert.equal(body.name, 'a.csv')
  assert.equal(body.kind, 'csv')
  assert.equal(body.size, 14)

  const typed = await fetch(url('/staging?name=pasted.txt&kind=text'), { method: 'POST', body: '000001\n' })
  assert.equal(typed.status, 200)
  assert.equal(((await typed.json()) as { kind: string }).kind, 'text')

  const badKind = await fetch(url('/staging?name=x.bin&kind=exe'), { method: 'POST', body: 'x' })
  assert.equal(badKind.status, 400)
  assert.equal(((await badKind.json()) as { error: { code: string } }).error.code, 'invalid-input')

  stagingFailure = new CoreClientError('staging-missing', '上传原件已不在')
  try {
    const missing = await fetch(url('/staging?name=a.csv'), { method: 'POST', body: 'x' })
    assert.equal(missing.status, 409)
    const missingError = (await missing.json()) as { error: { code: string } }
    assert.equal(missingError.error.code, 'staging-missing')
  } finally {
    stagingFailure = null
  }
})

test('导入与候选读取路由只接受合法分页参数', async () => {
  reads.length = 0
  const batches = await fetch(url('/import/batches?limit=5'))
  assert.equal(batches.status, 200)
  assert.deepEqual(reads.at(-1), { kind: 'import.batches', input: { limit: 5, offset: 0 } })

  const paged = await fetch(url('/import/batches?limit=5&offset=40'))
  assert.equal(paged.status, 200)
  assert.deepEqual(reads.at(-1), { kind: 'import.batches', input: { limit: 5, offset: 40 } })

  const badLimit = await fetch(url('/import/batches?limit=10oops'))
  assert.equal(badLimit.status, 400)
  const badLimitBody = (await badLimit.json()) as { error: { code: string } }
  assert.equal(badLimitBody.error.code, 'invalid-input')

  const outOfRange = await fetch(url('/import/batch?batchId=b-1&limit=0'))
  assert.equal(outOfRange.status, 400)

  const noBatch = await fetch(url('/import/batch'))
  assert.equal(noBatch.status, 400)

  const batch = await fetch(url('/import/batch?batchId=b-1&limit=100&offset=200'))
  assert.equal(batch.status, 200)
  assert.deepEqual(reads.at(-1), { kind: 'import.batch', input: { batchId: 'b-1', limit: 100, offset: 200 } })

  const requests = await fetch(url('/import/requests'))
  assert.equal(requests.status, 200)
  assert.deepEqual(reads.at(-1), { kind: 'import.requests', input: { limit: 10 } })

  const handoffs = await fetch(url('/import/handoffs'))
  assert.equal(handoffs.status, 200)
  assert.deepEqual(reads.at(-1), { kind: 'import.handoffs', input: undefined })

  const candidates = await fetch(url('/candidates?limit=2&offset=4'))
  assert.equal(candidates.status, 200)
  assert.deepEqual(reads.at(-1), { kind: 'candidate.queue', input: { limit: 2, offset: 4 } })

  const candidate = await fetch(url('/candidate?candidateId=000001.SZ'))
  assert.equal(candidate.status, 200)
  assert.deepEqual(reads.at(-1), { kind: 'candidate.detail', input: { candidateId: '000001.SZ', offset: 0 } })

  const noCandidate = await fetch(url('/candidate'))
  assert.equal(noCandidate.status, 400)
  assert.equal(((await noCandidate.json()) as { error: { code: string } }).error.code, 'invalid-input')
})

test('观察详情按证券分页，监控星标只读观察关系', async () => {
  const detail = await fetch(url('/observation/security?securityId=000001.SZ&offset=20'))
  assert.equal(detail.status, 200)
  assert.deepEqual(reads.at(-1), { kind: 'security.detail', input: { securityId: '000001.SZ', offset: 20 } })
  for (const records of ['imports', 'observation']) {
    const response = await fetch(url('/observation/security?securityId=000001.SZ&offset=10&records=' + records))
    assert.equal(response.status, 200)
    assert.deepEqual(reads.at(-1), { kind: 'security.detail', input: { securityId: '000001.SZ', offset: 10, records } })
  }
  const memberships = await fetch(url('/observation/memberships?securityId=000001.SZ'))
  assert.equal(memberships.status, 200)
  assert.deepEqual(reads.at(-1), { kind: 'observation.memberships', input: { securityId: '000001.SZ' } })
  const before = reads.length
  assert.equal((await fetch(url('/observation/security?securityId=000001.SZ&offset=-1'))).status, 400)
  assert.equal((await fetch(url('/observation/memberships?securityId=unknown'))).status, 400)
  assert.equal(reads.length, before)
})

test('行情读取路由校验证券、周期与日期，并把查询交给 Core', async () => {
  reads.length = 0
  const status = await fetch(url('/market/status'))
  assert.equal(status.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'market.status',
    input: { stockLimit: 200, stockOffset: 0 },
  })

  const page = await fetch(url('/market/status?stockLimit=5&stockOffset=10'))
  assert.equal(page.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'market.status',
    input: { stockLimit: 5, stockOffset: 10 },
  })
  assert.equal((await fetch(url('/market/status?stockLimit=1001'))).status, 400)
  const exceptions = await fetch(url('/market/status?stockGroup=unconfirmed&stockLimit=6&stockOffset=6'))
  assert.equal(exceptions.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'market.status',
    input: { stockGroup: 'unconfirmed', stockLimit: 6, stockOffset: 6 },
  })
  assert.equal((await fetch(url('/market/status?stockGroup=covered'))).status, 400)

  const series = await fetch(url('/market/series?securityId=600000.SH&period=week&limit=120&before=2026-11-10'))
  assert.equal(series.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'market.series',
    input: { securityId: '600000.SH', period: 'week', limit: 120, before: '2026-11-10' },
  })

  assert.equal((await fetch(url('/market/series?securityId=600000&period=day'))).status, 400)
  assert.equal((await fetch(url('/market/series?securityId=600000.SH&period=quarter'))).status, 400)
  assert.equal((await fetch(url('/market/series?securityId=600000.SH&period=day&limit=1001'))).status, 400)
  assert.equal((await fetch(url('/market/series?securityId=600000.SH&period=day&before=2026-13-01'))).status, 200)


  const update = await fetch(url('/market/update?runId=run-1&itemLimit=7&itemOffset=2'))
  assert.equal(update.status, 200)
  assert.deepEqual(reads.at(-1), {
    kind: 'market.update',
    input: { runId: 'run-1', itemLimit: 7, itemOffset: 2 },
  })
  assert.equal((await fetch(url('/market/update?itemLimit=1001'))).status, 400)
})

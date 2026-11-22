/**
 * 工单 06 的研究路由：查询参数、写入口的 requestId 身份与错误码到 HTTP 状态映射。
 * 用真实 http server 跑一遍，确认浏览器/验收脚本看到的是实际 HTTP 行为。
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
  plugin: { name: 'dailyscreen-plugin', version: '0.1.0' },
  ready: true,
  now: '2026-11-21T00:00:00.000Z',
  isolation: { hostPid: 11, dshHome: '/h', dataDir: '/d' },
  python: { executable: '/p', source: 'venv', checks: [] },
  worker: { phase: 'ready', pid: 12, restartCount: 0, stderrTail: [] },
  protocol: 1,
}

const reads: { kind: string; input: unknown }[] = []
const executes: { requestId: string; actor: Actor; command: { name: string; input?: JsonObject } }[] = []
let executeError: Error | null = null
let readError: Error | null = null

const runtime = {
  status: async (): Promise<StatusPayload> => statusPayload,
  execute: async (
    body: { requestId: string; command: { name: string; input?: JsonObject } },
    actor: Actor,
  ) => {
    executes.push({ requestId: body.requestId, actor, command: body.command })
    if (executeError !== null) throw executeError
    return {
      ok: true,
      requestId: body.requestId,
      status: 'committed',
      receipt: {
        requestId: body.requestId,
        commandName: body.command.name,
        actorId: actor.id,
        status: 'committed',
        createdAt: '2026-11-21T00:00:00.000Z',
      },
      result: {
        snapshotId: 'snap-0123456789ab',
        label: '600000 浦发银行',
        capturedAt: '2026-11-21T00:00:00.000Z',
        requested: { start: '2026-09-01', end: '2026-11-13' },
        actual: { start: '2026-09-01', end: '2026-11-13' },
        applied: { start: '2026-09-01', end: '2026-11-13' },
        adjust: 'qfq',
        adjustLabel: '前复权',
        units: { price: '元' },
        securityCount: 1,
        barCount: 1,
        securities: [],
        totals: { securities: 1, bars: 1, turnoverRows: 0, availableSecurities: 1 },
        coverage: {
          expectedDays: 1,
          coveredDays: 1,
          missingDays: 0,
          missingDates: [],
          missingTruncated: false,
          turnoverCoveredDays: 0,
          turnoverExpectedDays: 1,
        },
        calendar: { covered: false, from: null, to: null },
        limitations: [],
        dataPreview: { limit: 8, totalBars: 1, truncated: false },
        nextStep: '交给会话',
      },
    }
  },
  receipt: async (requestId: string) => ({ ok: true, receipt: { requestId }, result: {} }),
  retry: async (): Promise<StatusPayload> => statusPayload,
  read: async (kind: string, input?: JsonObject) => {
    reads.push({ kind, input })
    if (readError !== null) throw readError
    return { kind, items: [], total: 0 }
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

test('固定输入列表与详情把分页/预览上限交给 Core', async () => {
  reads.length = 0
  const list = await fetch(url('/research/snapshots?limit=5&offset=10'))
  assert.equal(list.status, 200)
  assert.deepEqual(reads[0], { kind: 'research.snapshots', input: { limit: 5, offset: 10 } })
  reads.length = 0
  const snapshot = await fetch(url('/research/snapshot?snapshotId=snap-0123456789ab'))
  assert.equal(snapshot.status, 200)
  assert.deepEqual(reads[0], {
    kind: 'research.snapshot',
    input: { snapshotId: 'snap-0123456789ab', previewLimit: 8 },
  })
  const missing = await fetch(url('/research/snapshot'))
  assert.equal(missing.status, 400)
  const invalid = await fetch(url('/research/snapshot?snapshotId=x&previewLimit=0'))
  assert.equal(invalid.status, 400)
})

test('完整数据路由校验证券身份与分页上限', async () => {
  reads.length = 0
  const response = await fetch(
    url('/research/snapshot/data?snapshotId=snap-0123456789ab&securityId=600000.SH&limit=50'),
  )
  assert.equal(response.status, 200)
  assert.deepEqual(reads[0], {
    kind: 'research.snapshot.data',
    input: { snapshotId: 'snap-0123456789ab', securityId: '600000.SH', limit: 50, offset: 0 },
  })
  const badSecurity = await fetch(url('/research/snapshot/data?snapshotId=snap-x&securityId=600000'))
  assert.equal(badSecurity.status, 400)
  const tooLarge = await fetch(url('/research/snapshot/data?snapshotId=snap-x&securityId=600000.SH&limit=5000'))
  assert.equal(tooLarge.status, 400)
})

test('成果读取、选区与对照按明确版本读取', async () => {
  reads.length = 0
  await fetch(url('/research/artifacts?limit=3'))
  await fetch(url('/research/artifact?artifactId=artifact-0123456789ab'))
  await fetch(url('/research/artifact?artifactId=artifact-0123456789ab&version=2'))
  await fetch(url('/research/selection?artifactId=artifact-0123456789ab&version=2&objectKind=row&objectId=chart-1%3Arow%3A2'))
  await fetch(url('/research/compare?artifactId=artifact-0123456789ab&left=1&right=2'))
  assert.deepEqual(reads.map((call) => call.kind), [
    'research.artifacts',
    'research.artifact',
    'research.artifact',
    'research.selection',
    'research.compare',
  ])
  assert.deepEqual(reads[2]?.input, { artifactId: 'artifact-0123456789ab', version: 2 })
  assert.deepEqual(reads[3]?.input, {
    artifactId: 'artifact-0123456789ab',
    version: 2,
    objectKind: 'row',
    objectId: 'chart-1:row:2',
  })
  assert.deepEqual(reads[4]?.input, { artifactId: 'artifact-0123456789ab', left: 1, right: 2 })

  const missingVersion = await fetch(
    url('/research/selection?artifactId=artifact-x&objectKind=claim&objectId=claim-1'),
  )
  assert.equal(missingVersion.status, 400)
  const badKind = await fetch(
    url('/research/selection?artifactId=artifact-x&version=1&objectKind=title&objectId=x'),
  )
  assert.equal(badKind.status, 400)
  const missingCompare = await fetch(url('/research/compare?artifactId=artifact-x&left=1'))
  assert.equal(missingCompare.status, 400)
})

test('采集与续谈写入口使用调用方 requestId 与工作台人工身份', async () => {
  executes.length = 0
  const capture = await fetch(url('/research/capture'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      requestId: 'capture-1',
      securities: [{ securityId: '600000.SH' }],
      start: '2026-09-01',
      end: '2026-11-13',
    }),
  })
  assert.equal(capture.status, 200)
  assert.equal(executes[0]?.requestId, 'capture-1')
  assert.equal(executes[0]?.actor.id, 'web-panel')
  assert.equal(executes[0]?.actor.kind, 'human')
  assert.equal(executes[0]?.command.name, 'research.capture')
  assert.deepEqual(executes[0]?.command.input, {
    securities: [{ securityId: '600000.SH' }],
    start: '2026-09-01',
    end: '2026-11-13',
  })

  const followup = await fetch(url('/research/followup'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      requestId: 'followup-1',
      sessionId: 'session-1',
      artifactId: 'artifact-0123456789ab',
      version: 1,
      objectKind: 'claim',
      objectId: 'claim-1',
    }),
  })
  assert.equal(followup.status, 200)
  assert.equal(executes[1]?.command.name, 'research.followup')
  assert.equal(executes[1]?.command.input?.objectId, 'claim-1')
  assert.equal(executes[1]?.command.input?.sessionId, 'session-1')

  const missing = await fetch(url('/research/capture'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ securities: [] }),
  })
  assert.equal(missing.status, 400)
  const missingBody = (await missing.json()) as { error: { code: string } }
  assert.equal(missingBody.error.code, 'invalid-request-id')
})

test('共享知识/方法路由只读发现与读取，参数错误明确 400', async () => {
  reads.length = 0
  const list = await fetch(
    url('/research/knowledge?kind=method&query=区间&includeDisabled=true&limit=10&offset=5'),
  )
  assert.equal(list.status, 200)
  assert.deepEqual(reads[0], {
    kind: 'research.knowledge.list',
    input: { kind: 'method', query: '区间', includeDisabled: true, limit: 10, offset: 5 },
  })
  reads.length = 0
  const item = await fetch(
    url('/research/knowledge/item?kind=method&name=range-breadth&version=2'),
  )
  assert.equal(item.status, 200)
  assert.deepEqual(reads[0], {
    kind: 'research.knowledge',
    input: { kind: 'method', name: 'range-breadth', version: 2 },
  })
  reads.length = 0
  await fetch(url('/research/knowledge/item?kind=knowledge&name=breadth-note'))
  assert.deepEqual(reads[0], {
    kind: 'research.knowledge',
    input: { kind: 'knowledge', name: 'breadth-note' },
  })

  const badKind = await fetch(url('/research/knowledge?kind=skills'))
  assert.equal(badKind.status, 400)
  const missingName = await fetch(url('/research/knowledge/item?kind=method'))
  assert.equal(missingName.status, 400)
  const badDisabled = await fetch(url('/research/knowledge?includeDisabled=yes'))
  assert.equal(badDisabled.status, 400)
})

test('共享知识/方法的缺失与未采用分别映射为 404 与 400', async () => {
  readError = new CoreClientError('knowledge-not-found', '没有这个共享方法')
  try {
    const response = await fetch(url('/research/knowledge/item?kind=method&name=missing'))
    assert.equal(response.status, 404)
    const body = (await response.json()) as { error: { code: string } }
    assert.equal(body.error.code, 'knowledge-not-found')
  } finally {
    readError = null
  }
  // 采用没有在本条输入发生的版本，是业务事实不足而不是传输故障。
  readError = new CoreClientError('knowledge-not-adopted', '成果引用的方法没有在本条输入采用')
  try {
    const response = await fetch(url('/research/knowledge/item?kind=method&name=range-breadth'))
    assert.equal(response.status, 400)
    const body = (await response.json()) as { error: { code: string } }
    assert.equal(body.error.code, 'knowledge-not-adopted')
  } finally {
    readError = null
  }
})

test('研究错误码映射为可解释的 HTTP 状态', async () => {
  executeError = new CoreClientError('snapshot-file-missing', '固定文件已不存在')
  try {
    const response = await fetch(url('/research/capture'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'capture-bad', securities: [{ securityId: '600000.SH' }] }),
    })
    assert.equal(response.status, 409)
    const body = (await response.json()) as { error: { code: string } }
    assert.equal(body.error.code, 'snapshot-file-missing')
  } finally {
    executeError = null
  }
  executeError = new CoreClientError('selection-invalid', '所选数据行已失效')
  try {
    const response = await fetch(url('/research/followup'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: 'followup-bad',
        sessionId: 'session-1',
        artifactId: 'artifact-x',
        version: 1,
        objectKind: 'row',
        objectId: 'chart-1:row:99',
      }),
    })
    assert.equal(response.status, 400)
  } finally {
    executeError = null
  }
})

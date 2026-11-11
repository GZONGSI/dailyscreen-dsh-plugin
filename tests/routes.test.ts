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
  plugin: { name: 'dailyscreen-plugin', version: '0.1.0' },
  ready: true,
  now: '2026-11-10T00:00:00.000Z',
  isolation: { hostPid: 11, dshHome: '/h', dataDir: '/d' },
  python: { executable: '/p', source: 'venv', checks: [] },
  worker: { phase: 'ready', pid: 12, restartCount: 0, stderrTail: [] },
  protocol: 1,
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
  assert.equal(body.plugin.name, 'dailyscreen-plugin')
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

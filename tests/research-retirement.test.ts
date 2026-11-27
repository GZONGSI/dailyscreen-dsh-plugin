/**
 * Research 退役的 Host 路由断言：旧研究读/写入口不再注册。
 *
 * 只验证退役结果，不重新覆盖 Research 的业务实现（已删除）；旧库表和历史文件
 * 的处置由独立决定处理，因此这里不检查数据库。
 */
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'

import type { ExecuteResponse } from '../src/contracts/api.ts'
import type { Actor, JsonObject } from '../src/contracts/protocol.ts'
import { createApiHandler } from '../src/host/routes.ts'
import type { PluginRuntime } from '../src/host/runtime.ts'

const calls: string[] = []

const runtime = {
  read: async (kind: string, input?: JsonObject) => {
    calls.push(`read:${kind}:${JSON.stringify(input ?? {})}`)
    return {}
  },
  execute: async (body: unknown, actor: Actor): Promise<ExecuteResponse> => {
    calls.push(`execute:${JSON.stringify(body)}:${actor.id}`)
    return { ok: true, requestId: 'retired', status: 'committed', receipt: null, result: {} }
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

const RETIRED = [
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
  for (const route of RETIRED) {
    const response = await fetch(url(route))
    assert.equal(response.status, 404, `${route} 不应再注册（实际 HTTP ${response.status}）`)
  }
  assert.deepEqual(calls, [], '退役路由不应触达 Core 的读')
})

test('Research 写入入口退役后全部 404', async () => {
  for (const route of ['/research/capture', '/research/followup']) {
    const response = await fetch(url(route), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ requestId: 'retired-write', command: { name: 'research.capture', input: {} } }),
    })
    assert.equal(response.status, 404, `${route} 不应再注册（实际 HTTP ${response.status}）`)
  }
  assert.deepEqual(calls, [], '退役路由不应触达 Core 的执行')
})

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
  commandName: 'monitoring.daily.evaluate',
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


test('旧榜查询和写入口全部退役', async () => {
  reads.length = executions.length = 0
  for (const path of ['hits','hit','rules','grid','reviews','review','dates','status','signal']) {
    assert.equal((await fetch(url('/monitoring/' + path))).status,404)
  }
  for (const path of ['run','rule/update','review/save','hit/view','daily/publish']) {
    assert.equal((await post('/monitoring/'+path,{requestId:'old'})).status,404)
  }
  assert.equal(reads.length + executions.length,0)
})
test('每日榜单只读和写入分流，限制来源、身份与方法', async () => {
  reads.length = executions.length = 0
  for (const op of ['signal','creation','parameters','trial','preview','board','statistics','results','hub']) {
    assert.equal((await post('/monitoring/daily/'+op,{})).status,200)
    assert.equal(reads.at(-1)?.kind,'monitoring.daily.'+op)
  }
  for (const op of ['apply','control','evaluate','commit']) {
    const path='/monitoring/daily/'+op
    assert.equal((await fetch(url(path))).status,405)
    assert.equal((await post(path,{})).status,400)
    assert.equal((await post(path,{requestId:'a'},{origin:'https://evil.example'})).status,403)
    assert.equal((await post(path,{requestId:op,input:{}})).status,200)
  }
  assert.equal(executions.length,4)
})
test('宿主认证在监控路由之前生效，路由本身不绕过连接守卫', async () => {
  authRejection = 401
  try {
    const response = await post('/monitoring/daily/signal',{})
    assert.equal(response.status, 401)
    assert.equal(await errorCode(response), 'unauthenticated')
  } finally {
    authRejection = undefined
  }

  authRejection = 503
  try {
    const response = await post('/monitoring/daily/board',{})
    assert.equal(response.status, 503)
    assert.equal(await errorCode(response), 'connection-unavailable')
  } finally {
    authRejection = undefined
  }

  const ok = await post('/monitoring/daily/signal',{})
  assert.equal(ok.status, 200)
})

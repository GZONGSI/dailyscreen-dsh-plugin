/**
 * 协作工作台路由测试：认证/同源/方法/错误码映射，以及 `/execute` 对
 * `status:'conflict'` 的原样透出。
 */
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'

import type { StatusPayload } from '../src/contracts/api.ts'
import type {
  CollaborationOverview,
  CollaborationSession,
  PageReference,
  PageReferenceBinding,
} from '../src/contracts/collaboration.ts'
import type { Actor, JsonObject } from '../src/contracts/protocol.ts'
import type { CollaborationAdapter } from '../src/host/collaboration.ts'
import { CoreClientError } from '../src/host/core-client.ts'
import { HttpError } from '../src/host/http.ts'
import { createApiHandler } from '../src/host/routes.ts'
import type { PluginRuntime } from '../src/host/runtime.ts'

const statusPayload: StatusPayload = {
  plugin: { name: 'dailyscreen-dsh-plugin', version: '0.4.0' },
  ready: true,
  now: '2026-11-20T00:00:00.000Z',
  isolation: { hostPid: 1, dshHome: null, dataDir: null },
  python: { executable: '/p', source: 'venv', checks: [] },
  worker: { phase: 'ready', restartCount: 0, stderrTail: [] },
  protocol: 1,
  runtime: {
    hostVersion: '0.4.0',
    preparedVersion: '0.4.0',
    currentVersion: null,
    launch: null,
    versions: [],
    maintenance: null,
    shared: { marketAuto: null, confirmed: false, values: [], decisionRequired: false, claims: [] },
    legacyLock: false,
    problem: null,
  },
}

const session: CollaborationSession = {
  sessionId: 'session-1',
  title: null,
  linkedAt: '2026-11-20T00:00:00.000Z',
  hold: { state: 'held', reason: '用户挂起', heldAt: '2026-11-20T00:01:00.000Z', releasedAt: null },
  parentSessionId: null,
  children: [],
  inflightWrites: 0,
  pendingConflicts: 0,
}

const overview: CollaborationOverview = {
  sessions: [session],
  conflicts: [],
  writes: [],
  factsRevision: '3:42',
}

const CONTEXT_REF = 'dsref_0123456789ab'

const pageReference: PageReference = {
  refId: CONTEXT_REF,
  sessionId: 'session-1',
  object: { kind: 'security', id: '600000.SH', code: '600000', name: '贵州茅台' },
  conditions: { source: 'security-detail', filters: null, groupId: null },
  label: '贵州茅台 600000.SH',
  fixedAt: '2026-11-25T00:00:00.000Z',
}

const pageBinding: PageReferenceBinding = {
  contextRef: CONTEXT_REF,
  sessionId: 'session-1',
  nativeMessageId: 'message-ref',
  reference: pageReference,
  boundAt: '2026-11-25T00:00:01.000Z',
}

const SERIALIZED_REF = `<dailyscreen-context ref="${CONTEXT_REF}" object="security:600000.SH" label="贵州茅台 600000.SH" />`

const conflict = {
  conflictId: 'conflict-1',
  objectKind: 'candidate',
  objectId: '600000.SH',
  objects: [{ kind: 'candidate', id: '600000.SH' }],
  agentWrites: [
    { requestId: 'request-1', sessionId: 'session-1', inputId: 'input-1', toolCallId: 'call-1' },
  ],
  agentSessionId: 'session-1',
  agentWriteRequestId: 'request-1',
  agentInputId: 'input-1',
  agentToolCallId: 'call-1',
  humanRequestId: 'human-1',
  humanCommand: 'candidate.act',
  humanSummary: '人工改状态',
  state: 'pending' as const,
  createdAt: '2026-11-20T00:00:00.000Z',
  decidedAt: null,
  note: null,
}

let failure: Error | null = null
let executeFailure: Error | null = null
const seen: { method: string; body?: unknown; sessionId?: string; refId?: string }[] = []

const adapter = {
  async researchFile(body: unknown) {
    seen.push({ method: 'researchFile', body })
    return {}
  },
  async overview() {
    seen.push({ method: 'overview' })
    if (failure !== null) throw failure
    return overview
  },
  async sessions() {
    seen.push({ method: 'sessions' })
    if (failure !== null) throw failure
    return { items: [{ sessionId: 'session-1', title: null, updatedAt: null, live: true, linked: true, held: true }] }
  },
  async session(sessionId: string) {
    seen.push({ method: 'session', sessionId })
    if (failure !== null) throw failure
    if (sessionId === '') throw new Error('sessionId 不能为空')
    return { session, deliveries: [], inputs: [], writes: [], conflicts: [] }
  },
  blocked() {
    seen.push({ method: 'blocked' })
    return {
      blocked: [
        { sessionId: 'session-1', messageIds: ['message-1'], reason: 'token-mismatch: 标记属于另一个会话', at: '2026-11-20T00:05:00.000Z' },
      ],
      contextIssues: [
        {
          at: '2026-11-20T00:06:00.000Z',
          sessionId: 'session-1',
          nativeMessageId: 'message-ref',
          contextRef: CONTEXT_REF,
          reason: 'context-unavailable: 引用不可用',
        },
      ],
    }
  },
  async fixReference(body: unknown) {
    seen.push({ method: 'fix-reference', body })
    if (failure !== null) throw failure
    return { reference: pageReference, serialized: SERIALIZED_REF }
  },
  async fetchReference(refId: string) {
    seen.push({ method: 'fetch-reference', refId })
    if (failure !== null) throw failure
    return { reference: pageReference, serialized: SERIALIZED_REF }
  },
  async context(input: Record<string, string>) {
    seen.push({ method: 'context', body: input })
    if (failure !== null) throw failure
    return {
      sessionId: input.sessionId ?? null,
      nativeMessageId: input.nativeMessageId ?? null,
      reference: null,
      bindings: [pageBinding],
    }
  },
  async deliver(body: unknown) {
    seen.push({ method: 'deliver', body })
    if (failure !== null) throw failure
    return {
      delivery: { deliveryId: 'delivery-1', token: 'dsi_0123456789abcdef', draftText: '草稿正文' },
      session,
      draftText: '草稿正文',
    }
  },
  async hold(body: unknown) {
    seen.push({ method: 'hold', body })
    if (failure !== null) throw failure
    return { session, native: { held: true } }
  },
  async resume(body: unknown) {
    seen.push({ method: 'resume', body })
    if (failure !== null) throw failure
    return { session, native: { held: false } }
  },
  async conflict(body: unknown) {
    seen.push({ method: 'conflict', body })
    if (failure !== null) throw failure
    if ((body as { action?: string }).action === 'commit') {
      return { conflict: { ...conflict, state: 'human-wins' }, session, receipt: { requestId: 'human-1' } }
    }
    return { conflict, inflight: [], session: null }
  },
} as unknown as CollaborationAdapter

const runtime = {
  status: async (): Promise<StatusPayload> => statusPayload,
  execute: async (body: unknown, actor: Actor) => {
    seen.push({ method: 'execute', body })
    if (executeFailure !== null) throw executeFailure
    const input = body as { requestId: string }
    return {
      ok: true,
      requestId: input.requestId,
      status: 'conflict',
      receipt: null,
      result: {} as JsonObject,
      conflict,
    }
  },
} as unknown as PluginRuntime

let server: Server
let origin = ''
let rejected: 401 | undefined
let peer: object | undefined

before(async () => {
  const handler = createApiHandler(runtime, () => rejected, undefined, adapter)
  server = createServer((req, res) => {
    void handler(req, res, peer).catch(() => {
      if (!res.headersSent) res.writeHead(500).end()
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

function post(route: string, body: unknown): Promise<Response> {
  return fetch(url(route), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin },
    body: JSON.stringify(body),
  })
}

test('桌面转发移除来源头后，设置页仍能统计、预览并确认', async () => {
  const { manageData } = await import('../src/client/api.ts')
  const original = runtime.manageData
  const send = globalThis.fetch
  try {
    peer = { principal: { kind: 'owner' } }
    runtime.manageData = async body => body
    globalThis.fetch = (path, init) => {
      const headers = new Headers(init?.headers)
      headers.delete('origin')
      headers.delete('sec-fetch-site')
      return send(new URL(String(path), origin), { ...init, headers })
    }
    for (const input of [{ action: 'inventory' }, { action: 'cache' }, { token: 'preview' }] as Record<string, string>[]) {
      assert.deepEqual(await manageData(input), input)
    }
  } finally {
    globalThis.fetch = send
    runtime.manageData = original
    peer = undefined
  }
})

test('数据管理拒绝非本人、跨源、伪造权限和客户端路径', async () => {
  const route = '/settings/storage'
  try {
    for (const kind of ['agent', 'share-viewer']) {
      peer = { principal: { kind } }
      assert.equal((await post(route, { action: 'cache', owner: true })).status, 403)
      assert.equal((await fetch(url('/settings/cleanup.py'))).status, 403)
    }
    peer = { principal: { kind: 'owner' } }
    const marked = { 'x-dailyscreen-storage': '1', 'content-type': 'application/json' }
    for (const headers of [
      { 'content-type': 'application/json' }, { ...marked, origin: 'https://example.org' },
      { ...marked, origin: 'null' }, { ...marked, 'sec-fetch-site': 'cross-site' },
    ]) {
      assert.equal((await fetch(url(route), { method: 'POST', headers, body: '{}' })).status, 403)
    }
    assert.equal((await post(route, { action: 'cache', directory: '../' })).status, 400)
    assert.equal((await post(route, { action: 'cache', owner: 'true' })).status, 400)
  } finally {
    peer = undefined
  }
})

test('模式、停止和批准只信宿主认证的本人，普通请求体无法调用计划内部操作', async () => {
  try {
    const route = '/business?sessionId=owner-session'
    for (const op of ['mode', 'allow', 'stop', 'default']) {
      const body = { op, mode: 'auto', principal: { kind: 'owner' } }
      peer = undefined
      assert.equal((await post(route, body)).status, 403)
      peer = { principal: { kind: 'share-viewer' } }
      assert.equal((await post(route, body)).status, 403)
    }
    peer = { principal: { kind: 'owner' } }
    assert.equal((await post(route, { op: 'commit', approved: true })).status, 400)
  } finally {
    peer = undefined
  }
})

test('共享设置只允许本人修改，旧 Core 无独立导入配置时不改联合开关', async () => {
  const original = runtime.status
  const command = runtime.command
  const adopt = runtime.adoptDirectoryConfig
  let adopted = false
  try {
    const body = { key: 'scheduled', value: true }
    peer = { principal: { kind: 'share-viewer' } }
    assert.equal((await post('/settings', body)).status, 403)
    assert.equal((await post('/maintenance/config', { marketAuto: true })).status, 403)
    peer = { principal: { kind: 'owner' } }
    assert.equal((await post('/settings', { key: 'inheritImport', value: true })).status, 400)
    assert.equal((await post('/settings', body)).status, 409)
    runtime.status = async () => ({ ...statusPayload, runtime: { ...statusPayload.runtime,
      shared: { ...statusPayload.runtime.shared, confirmed: true, marketAuto: false } } })
    runtime.command = async () => { throw new Error('旧 Core 不支持 settings.update') }
    runtime.adoptDirectoryConfig = async () => { adopted = true; return statusPayload }
    const response = await post('/settings', body)
    assert.match(await response.text(), /不支持 settings.update/)
    assert.equal(adopted, false)
  } finally {
    runtime.status = original
    runtime.command = command
    runtime.adoptDirectoryConfig = adopt
    peer = undefined
  }
})

test('人工文件写入只信宿主认证的所有者，不采用请求体中的身份', async () => {
  seen.length = 0
  try {
    for (const action of ['save', 'save-method', 'copy-method']) {
      const body = { action, principal: { kind: 'owner' }, sessionId: 's1' }
      peer = undefined
      assert.equal((await post('/research-file', body)).status, 403)
      peer = { principal: { kind: 'share-viewer' } }
      assert.equal((await post('/research-file', body)).status, 403)
      peer = { principal: { kind: 'owner' } }
      assert.equal((await post('/research-file', body)).status, 200)
    }
    assert.equal(seen.length, 3)
  } finally {
    peer = undefined
  }
})

test('GET /collaboration/overview 与 /sessions 返回协作投影', async () => {
  seen.length = 0
  const read = await fetch(url('/collaboration/overview'))
  assert.equal(read.status, 200)
  assert.deepEqual(await read.json(), overview)
  assert.deepEqual(seen, [{ method: 'overview' }])

  const sessions = await fetch(url('/collaboration/sessions'))
  assert.equal(sessions.status, 200)
  const body = (await sessions.json()) as { items: Array<{ sessionId: string; linked: boolean; held: boolean }> }
  assert.equal(body.items[0]?.sessionId, 'session-1')
  assert.equal(body.items[0]?.linked, true)
  assert.equal(body.items[0]?.held, true)

  const single = await fetch(url('/collaboration/session?sessionId=session-1'))
  assert.equal(single.status, 200)
  assert.equal(((await single.json()) as { session: { sessionId: string } }).session.sessionId, 'session-1')
  assert.equal((await fetch(url('/collaboration/session'))).status, 400)
})

test('GET /collaboration/blocked 返回 pre-step 拦截原因', async () => {
  seen.length = 0
  const response = await fetch(url('/collaboration/blocked'))
  assert.equal(response.status, 200)
  const body = (await response.json()) as {
    blocked: Array<{ sessionId: string; messageIds: string[]; reason: string; at: string }>
    contextIssues?: Array<{ sessionId: string; nativeMessageId: string; contextRef: string; reason: string }>
  }
  assert.equal(body.blocked.length, 1)
  assert.equal(body.blocked[0]?.sessionId, 'session-1')
  assert.deepEqual(body.blocked[0]?.messageIds, ['message-1'])
  assert.match(body.blocked[0]?.reason ?? '', /token-mismatch/)
  // 引用绑定失败是可选诊断：旧 blocked 字段不变，额外字段只在确有记录时出现。
  assert.equal(body.contextIssues?.[0]?.contextRef, CONTEXT_REF)
  assert.equal(body.contextIssues?.[0]?.nativeMessageId, 'message-ref')
  assert.deepEqual(seen, [{ method: 'blocked' }])
})

test('原生引用路由：固定、按 refId 读取与 context 透传（消息绑定只经原生入队）', async () => {
  seen.length = 0
  const fixed = await post('/collaboration/reference', {
    sessionId: 'session-1',
    object: pageReference.object,
    conditions: pageReference.conditions,
    label: pageReference.label,
  })
  assert.equal(fixed.status, 200)
  const fixedBody = (await fixed.json()) as { reference: PageReference; serialized: string }
  assert.equal(fixedBody.reference.refId, CONTEXT_REF)
  assert.equal(fixedBody.serialized, SERIALIZED_REF)

  const fetched = await fetch(url(`/collaboration/reference?refId=${CONTEXT_REF}`))
  assert.equal(fetched.status, 200)
  assert.equal(((await fetched.json()) as { serialized: string }).serialized, SERIALIZED_REF)

  const missingRef = await fetch(url('/collaboration/reference'))
  assert.equal(missingRef.status, 400, 'GET 必须带 refId')
  assert.equal(((await missingRef.json()) as { error: { code: string } }).error.code, 'invalid-input')

  failure = new CoreClientError('context-unavailable', '引用不存在')
  try {
    const notFound = await fetch(url(`/collaboration/reference?refId=${CONTEXT_REF}`))
    assert.equal(notFound.status, 404)
    assert.equal(((await notFound.json()) as { error: { code: string } }).error.code, 'context-unavailable')
  } finally {
    failure = null
  }

  // HTTP 入口不再提供消息级引用绑定：绑定只由宿主在 `agent/inbox/inserted`
  // 用真实原生消息身份发起。未注册路径按现有兜底返回 404，POST/GET 一致。
  const removedBindPost = await post('/collaboration/reference/bind', {
    sessionId: 'session-1',
    nativeMessageId: 'message-ref',
    contextRefs: [CONTEXT_REF],
  })
  assert.equal(removedBindPost.status, 404, 'POST /collaboration/reference/bind 已不再注册')
  assert.equal(((await removedBindPost.json()) as { error: { code: string } }).error.code, 'not-found')
  const removedBindGet = await fetch(url('/collaboration/reference/bind'))
  assert.equal(removedBindGet.status, 404, 'GET /collaboration/reference/bind 同样不再注册')
  assert.deepEqual(seen.filter((call) => call.method === 'bind-reference'), [])

  const context = await fetch(
    url(`/collaboration/context?sessionId=session-1&nativeMessageId=message-ref&contextRef=${CONTEXT_REF}`),
  )
  assert.equal(context.status, 200)
  const contextBody = (await context.json()) as { sessionId: string; bindings: PageReferenceBinding[] }
  assert.equal(contextBody.sessionId, 'session-1')
  assert.equal(contextBody.bindings[0]?.contextRef, CONTEXT_REF)

  const missingSession = await fetch(url('/collaboration/context'))
  assert.equal(missingSession.status, 400)
  assert.equal(((await missingSession.json()) as { error: { code: string } }).error.code, 'invalid-input')

  assert.deepEqual(seen.find((call) => call.method === 'fix-reference')?.body, {
    sessionId: 'session-1',
    object: pageReference.object,
    conditions: pageReference.conditions,
    label: pageReference.label,
  })
  assert.deepEqual(seen.find((call) => call.method === 'fetch-reference')?.refId, CONTEXT_REF)
  assert.deepEqual(seen.find((call) => call.method === 'context')?.body, {
    sessionId: 'session-1',
    nativeMessageId: 'message-ref',
    contextRef: CONTEXT_REF,
  })

  const unsupported = await fetch(url('/collaboration/reference'), { method: 'DELETE' })
  assert.equal(unsupported.status, 405)
})

test('GET /collaboration/session 按 sessionId 读单个会话投影', async () => {
  seen.length = 0
  const response = await fetch(url('/collaboration/session?sessionId=session-1'))
  assert.equal(response.status, 200)
  const body = (await response.json()) as { session: CollaborationSession; inputs: unknown[] }
  assert.equal(body.session.sessionId, 'session-1')
  assert.equal(body.session.hold.state, 'held')
  assert.deepEqual(body.inputs, [])
  assert.deepEqual(seen, [{ method: 'session', sessionId: 'session-1' }])

  const missing = await fetch(url('/collaboration/session'))
  assert.equal(missing.status, 400, '缺 sessionId 是参数错误，不该落到 Adapter')
  assert.equal(((await missing.json()) as { error: { code: string } }).error.code, 'invalid-input')
  assert.deepEqual(seen, [{ method: 'session', sessionId: 'session-1' }])
})

test('POST /collaboration/deliver 不再签发委派', async () => {
  seen.length = 0
  const body = {
    sessionId: 'session-1',
    label: '个股 600000 贵州茅台',
    scope: { kind: 'security', label: '个股', securities: [] },
    reference: { source: 'security-detail', applied: null, securityCount: 0, securities: [] },
  }
  const response = await post('/collaboration/deliver', body)
  assert.equal(response.status, 410)
  assert.deepEqual(seen, [])
})

test('POST /hold、/resume、/conflict 转发请求体并透出结果', async () => {
  seen.length = 0
  const hold = await post('/collaboration/hold', { sessionId: 'session-1', reason: '用户挂起' })
  assert.equal(hold.status, 200)
  assert.equal(((await hold.json()) as { native: { held: boolean } }).native.held, true)

  const resume = await post('/collaboration/resume', { sessionId: 'session-1' })
  assert.equal(resume.status, 200)

  const choose = await post('/collaboration/conflict', { action: 'choose', conflictId: 'conflict-1', choice: 'agent' })
  assert.equal(choose.status, 200)
  const chooseBody = (await choose.json()) as { conflict: { conflictId: string }; session: null }
  assert.equal(chooseBody.conflict.conflictId, 'conflict-1')
  assert.equal(chooseBody.session, null)

  const commit = await post('/collaboration/conflict', { action: 'commit', conflictId: 'conflict-1' })
  assert.equal(commit.status, 200)
  const commitBody = (await commit.json()) as { conflict: { state: string }; receipt: unknown }
  assert.equal(commitBody.conflict.state, 'human-wins')
  assert.ok(commitBody.receipt !== undefined)
  assert.deepEqual(seen.map((call) => call.method), ['hold', 'resume', 'conflict', 'conflict'])
})

test('写路由沿用同源守卫与请求体校验', async () => {
  const crossSite = await fetch(url('/collaboration/hold'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
    body: JSON.stringify({ sessionId: 'session-1', reason: 'x' }),
  })
  assert.equal(crossSite.status, 403)
  assert.equal(((await crossSite.json()) as { error: { code: string } }).error.code, 'cross-origin')

  // 固定引用也是写路由：跨源请求同样被拒绝，且不会落到 Adapter。
  const crossSiteReference = await fetch(url('/collaboration/reference'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
    body: JSON.stringify({ sessionId: 'session-1', object: pageReference.object, conditions: pageReference.conditions, label: 'x' }),
  })
  assert.equal(crossSiteReference.status, 403)

  const wrongMethod = await fetch(url('/collaboration/hold'))
  assert.equal(wrongMethod.status, 405)

  const badJson = await fetch(url('/collaboration/hold'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin },
    body: '{not json',
  })
  assert.equal(badJson.status, 400)
  assert.equal(((await badJson.json()) as { error: { code: string } }).error.code, 'invalid-json')
})

test('认证失败时协作路由同样被拒绝', async () => {
  rejected = 401
  try {
    assert.equal((await fetch(url('/collaboration/overview'))).status, 401)
    assert.equal((await post('/collaboration/hold', { sessionId: 's', reason: 'r' })).status, 401)
  } finally {
    rejected = undefined
  }
})

test('协作错误码映射到可区分的 HTTP 状态', async () => {
  const cases: Array<[Error, number, string]> = [
    [new CoreClientError('out-of-scope', '范围外'), 400, 'out-of-scope'],
    [new CoreClientError('session-held', '已挂起'), 409, 'session-held'],
    [new CoreClientError('delivery-not-found', '没有交付'), 404, 'delivery-not-found'],
    [new CoreClientError('token-mismatch', '标记不属于该会话'), 400, 'token-mismatch'],
    [new CoreClientError('conflict-state', '状态不对'), 409, 'conflict-state'],
    [new CoreClientError('agent-still-writing', '仍在写'), 409, 'agent-still-writing'],
    [new HttpError(409, 'agent-still-writing', '本地在途'), 409, 'agent-still-writing'],
  ]
  try {
    for (const [error, status, code] of cases) {
      failure = error
      const response = await fetch(url('/collaboration/overview'))
      assert.equal(response.status, status, `${code} 应映射为 ${status}`)
      assert.equal(((await response.json()) as { error: { code: string } }).error.code, code)
    }
  } finally {
    failure = null
  }
})

test('未挂协作 Adapter 时协作路由返回可诊断 503，普通路由不受影响', async () => {
  const handler = createApiHandler(runtime, () => undefined)
  const bare = createServer((req, res) => {
    void handler(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500).end()
    })
  })
  await new Promise<void>((resolve) => bare.listen(0, '127.0.0.1', resolve))
  const address = bare.address() as AddressInfo
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/dailyscreen/api/collaboration/overview`)
    assert.equal(response.status, 503)
    assert.equal(((await response.json()) as { error: { code: string } }).error.code, 'collaboration-unavailable')
  } finally {
    await new Promise<void>((resolve) => bare.close(() => resolve()))
  }
})

test('/execute 原样透出 Core 的 conflict 状态与冲突对象', async () => {
  seen.length = 0
  const response = await post('/execute', { requestId: 'human-1', command: { name: 'candidate.act', input: { action: 'later', items: [] } } })
  assert.equal(response.status, 200)
  const body = (await response.json()) as {
    status: string
    receipt: unknown
    conflict: { conflictId: string; humanCommand: string }
  }
  assert.equal(body.status, 'conflict')
  assert.equal(body.receipt, null, '冲突时原人工请求未提交，没有回执')
  assert.equal(body.conflict.conflictId, 'conflict-1')
  assert.equal(body.conflict.humanCommand, 'candidate.act')
  assert.deepEqual(seen, [{ method: 'execute', body: { requestId: 'human-1', command: { name: 'candidate.act', input: { action: 'later', items: [] } } } }])

  executeFailure = new CoreClientError('out-of-scope', '范围外')
  try {
    const failed = await post('/execute', { requestId: 'human-2', command: { name: 'candidate.act', input: {} } })
    assert.equal(failed.status, 400)
  } finally {
    executeFailure = null
  }
})

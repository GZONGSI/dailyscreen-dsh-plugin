/**
 * 协作 Adapter 的宿主接线测试：inbox/pre-step 等待与拒绝、领域工具的 begin/settle 顺序、
 * 挂起状态机、冲突编排、子代理范围、会话列表与恢复。
 *
 * 全部用假 Core 与假 Agent/ctx：不启动 Python worker，也不依赖宿主包。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  DELIVERY_DRAFT_HEADLINE,
  buildContextRefLine,
  buildDeliveryDraft,
  deliveryTokens,
  type CollaborationInput,
  type CollaborationScope,
  type CollaborationSession,
  type CollaborationSessionRead,
  type DeliveryReference,
  type PageReference,
  type PageReferenceBinding,
  type SessionHoldState,
} from '../src/contracts/collaboration.ts'
import type { Actor, Command, ExecuteResult, JsonObject, Receipt } from '../src/contracts/protocol.ts'
import { CollaborationAdapter, type CollaborationAgent, type CollaborationCore } from '../src/host/collaboration.ts'
import { HoldController } from '../src/host/collaboration-hold.ts'
import type { ToolDefinitionLike } from '../src/host/collaboration-tools.ts'

// --- 测试替身 -----------------------------------------------------------

interface RecordedCall {
  method: 'read' | 'execute' | 'receipt'
  kind?: string
  input?: JsonObject
  requestId?: string
  actor?: Actor
  command?: Command
}

interface RawExecute {
  requestId: string
  status: string
  receipt?: Receipt | null
  result?: unknown
  conflict?: unknown
}

interface CoreHandlers {
  read(kind: string, input?: JsonObject): Promise<unknown>
  execute(input: { requestId: string; actor: Actor; command: Command }): Promise<RawExecute>
  receipt(requestId: string): Promise<{ receipt: Receipt; result: unknown }>
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let release: () => void = () => {}
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, resolve: () => release() }
}

function fakeReceipt(requestId: string): Receipt {
  return {
    requestId,
    commandName: 'test.command',
    actorId: 'test',
    status: 'committed',
    createdAt: '2026-11-20T00:00:00.000Z',
  }
}

function makeCore(overrides: Partial<CoreHandlers> = {}) {
  const calls: RecordedCall[] = []
  const handlers: CoreHandlers = {
    read: async () => ({}),
    execute: async (input) => ({
      requestId: input.requestId,
      status: 'committed',
      receipt: fakeReceipt(input.requestId),
      result: {},
    }),
    receipt: async (requestId) => ({ receipt: fakeReceipt(requestId), result: {} }),
    ...overrides,
  }
  const core: CollaborationCore = {
    read: async (kind, input) => {
      calls.push({ method: 'read', kind, ...(input === undefined ? {} : { input }) })
      return (await handlers.read(kind, input)) as JsonObject
    },
    execute: async (input) => {
      calls.push({
        method: 'execute',
        requestId: input.requestId,
        actor: input.actor,
        command: input.command,
      })
      const raw = await handlers.execute(input)
      return {
        requestId: raw.requestId,
        status: raw.status as ExecuteResult['status'],
        receipt: raw.receipt ?? null,
        result: (raw.result ?? {}) as JsonObject,
        ...(raw.conflict === undefined ? {} : { conflict: raw.conflict as JsonObject }),
      }
    },
    receipt: async (requestId) => {
      calls.push({ method: 'receipt', requestId })
      const raw = await handlers.receipt(requestId)
      return { receipt: raw.receipt, result: raw.result as JsonObject }
    },
  }
  return { core, calls, handlers }
}

interface FakeContext {
  get(name: string): unknown
  listeners: Map<string, Array<(...args: unknown[]) => unknown>>
  tools: ToolDefinitionLike[]
  whens: Array<(context: { agent: CollaborationAgent }) => boolean | Promise<boolean>>
  emit(event: string, ...args: unknown[]): unknown
  listenerCount(event: string): number
}

function fakeContext(services: Record<string, unknown> = {}): FakeContext {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const tools: ToolDefinitionLike[] = []
  const whens: FakeContext['whens'] = []
  const context = {
    on(event: string, listener: (...args: unknown[]) => unknown): () => void {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
      }
    },
    get(name: string): unknown {
      if (name === 'tools') {
        return {
          register(definition: ToolDefinitionLike, options?: { when?: FakeContext['whens'][number] }) {
            tools.push(definition)
            if (options?.when !== undefined) whens.push(options.when)
            return () => {
              const index = tools.indexOf(definition)
              if (index >= 0) tools.splice(index, 1)
            }
          },
        }
      }
      return services[name]
    },
  }
  return {
    ...context,
    listeners,
    tools,
    whens,
    emit(event, ...args) {
      const list = [...(listeners.get(event) ?? [])]
      let result: unknown = undefined
      for (const listener of list) result = listener(...args)
      return result
    },
    listenerCount(event) {
      return listeners.get(event)?.length ?? 0
    },
  }
}

interface FakeAgent extends CollaborationAgent {
  status: 'idle' | 'running'
  cancel: (cause: unknown, options?: { keepInbox?: boolean }) => void
  whenIdle: () => Promise<void>
  runMaintenance: <T>(task: (signal: AbortSignal) => Promise<T>) => Promise<T>
  calls: string[]
  releases: number
  cancelCause: unknown
  keepInbox: boolean | undefined
}

function fakeAgent(id: string, options: { status?: 'idle' | 'running'; origin?: string; parent?: string } = {}): FakeAgent {
  const calls: string[] = []
  let releaseMaintenance: (() => void) | null = null
  const agent: FakeAgent = {
    id,
    status: options.status ?? 'idle',
    calls,
    releases: 0,
    cancelCause: undefined,
    keepInbox: undefined,
    session: {
      header: {
        ...(options.origin === undefined ? {} : { origin: options.origin }),
        ...(options.parent === undefined ? {} : { parentSession: options.parent }),
      },
    },
    ctx: {},
    cancel(cause, cancelOptions) {
      calls.push('cancel')
      agent.cancelCause = cause
      agent.keepInbox = cancelOptions?.keepInbox
    },
    async whenIdle() {
      calls.push('whenIdle')
    },
    runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
      calls.push('runMaintenance')
      releaseMaintenance = () => {}
      void releaseMaintenance
      return task(new AbortController().signal)
    },
  }
  return agent
}

// --- 领域夹具 -----------------------------------------------------------

const SCOPE: CollaborationScope = {
  kind: 'security',
  label: '个股 600000 贵州茅台',
  securities: [{ securityId: '600000.SH', code: '600000', name: '贵州茅台' }],
  filters: null,
  groupId: null,
}

const REFERENCE: DeliveryReference = {
  source: 'security-detail',
  applied: null,
  securityCount: 1,
  securities: SCOPE.securities,
}

const TOKEN = 'dsi_0123456789abcdef'

// --- 页面对象引用夹具（工单 01） ---------------------------------------

const CONTEXT_REF = 'dsref_0123456789ab'
const CONTEXT_REF_2 = 'dsref_fedcba987654'

function fakePageReference(refId = CONTEXT_REF, sessionId = 'session-1'): PageReference {
  return {
    refId,
    sessionId,
    object: { kind: 'security', id: '600000.SH', code: '600000', name: '贵州茅台' },
    conditions: { source: 'security-detail', filters: null, groupId: null },
    label: '贵州茅台 600000.SH',
    fixedAt: '2026-11-25T00:00:00.000Z',
  }
}

/** 监控提示引用：固定评估日与命中的评估结果 ID，Host 据此读回旧结果。 */
function monitoringPageReference(
  refId = CONTEXT_REF,
  options: {
    object?: PageReference['object']
    conditions?: Partial<PageReference['conditions']>
    monitoring?: { targetDate: string; ruleKeys: string[]; evaluationIds: string[] }
  } = {},
): PageReference {
  const monitoring = options.monitoring ?? {
    targetDate: '2026-09-30',
    ruleKeys: ['R1'],
    evaluationIds: ['moneval-1', 'moneval-2'],
  }
  return {
    refId,
    sessionId: 'session-1',
    object: options.object ?? { kind: 'security', id: '600000.SH', code: '600000', name: '贵州茅台' },
    conditions: {
      source: 'monitoring-hits',
      filters: { monitoring },
      groupId: null,
      ...options.conditions,
    },
    label: '贵州茅台 · 监控 2026-09-30',
    fixedAt: '2026-11-26T00:00:00.000Z',
  }
}

function referenceBinding(reference: PageReference, nativeMessageId = 'message-ref'): PageReferenceBinding {
  return {
    contextRef: reference.refId,
    sessionId: reference.sessionId,
    nativeMessageId,
    reference,
    boundAt: '2026-11-25T00:00:01.000Z',
  }
}

/** 原生消息正文里的引用标记；标签由契约的序列化函数生成，Host 只按 ref 提取。 */
function referenceMessage(id: string, refs: string[], extra = ''): Record<string, unknown> {
  const lines = refs.map((refId) => buildContextRefLine(fakePageReference(refId)))
  const text = extra === '' ? lines.join('\n') : `${lines.join('\n')}\n${extra}`
  return { id, role: 'user', content: [{ type: 'text', text }], source: 'user' }
}

/**
 * 一个会持久化引用绑定的假 Core：execute 记录 bindings，read 按消息/contextRef 回读。
 * 绑定失败或闸门由调用方通过 options 注入，用于验证 pre-step 的等待与失败路径。
 */
function makeRefCore(options: {
  bindGate?: Promise<void>
  bindFailure?: Error
  /** 按 refId 生成引用对象；缺省用固定个股引用夹具。 */
  reference?: (refId: string) => PageReference
} = {}): Partial<CoreHandlers> {
  const bound = new Map<string, PageReference[]>()
  const referenceOf = options.reference ?? ((refId: string) => fakePageReference(refId))
  return {
    execute: async (input) => {
      if (input.command.name === 'collaboration.reference.bind') {
        if (options.bindGate !== undefined) await options.bindGate
        if (options.bindFailure !== undefined) throw options.bindFailure
        const payload = input.command.input as { nativeMessageId: string; contextRefs: string[] }
        const references = payload.contextRefs.map((refId) => referenceOf(refId))
        bound.set(payload.nativeMessageId, references)
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: { bindings: references.map((reference) => referenceBinding(reference, payload.nativeMessageId)) },
        }
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: {} }
    },
    read: async (kind, input) => {
      if (kind !== 'collaboration.context') return {}
      const payload = (input ?? {}) as { sessionId?: string; nativeMessageId?: string; contextRef?: string; refId?: string }
      const references = payload.nativeMessageId === undefined ? [] : bound.get(payload.nativeMessageId) ?? []
      const selected = payload.contextRef === undefined
        ? references
        : references.filter((reference) => reference.refId === payload.contextRef)
      return {
        sessionId: payload.sessionId ?? null,
        nativeMessageId: payload.nativeMessageId ?? null,
        reference: payload.refId === undefined ? null : referenceOf(payload.refId),
        bindings: selected.map((reference) => referenceBinding(reference, payload.nativeMessageId)),
      }
    },
  }
}

function fakeInput(inputId = 'input-1', sessionId = 'session-1'): CollaborationInput {
  return {
    inputId,
    sessionId,
    nativeMessageId: 'message-1',
    deliveryId: 'delivery-1',
    parentInputId: null,
    scope: SCOPE,
    reference: REFERENCE,
    authorization: { kind: 'delegation', actorId: sessionId, delegatedAt: '2026-11-20T00:00:00.000Z' },
    createdAt: '2026-11-20T00:00:00.000Z',
  }
}

function fakeSession(hold: SessionHoldState = 'none', sessionId = 'session-1'): CollaborationSession {
  return {
    sessionId,
    title: null,
    linkedAt: '2026-11-20T00:00:00.000Z',
    hold: {
      state: hold,
      reason: hold === 'held' ? '用户挂起' : null,
      heldAt: hold === 'held' ? '2026-11-20T00:01:00.000Z' : null,
      releasedAt: null,
    },
    parentSessionId: null,
    children: [],
    deliveryCount: 1,
    inputCount: 1,
    inflightWrites: 0,
    pendingConflicts: 0,
  }
}

function fakeDelivery() {
  return {
    deliveryId: 'delivery-1',
    sessionId: 'session-1',
    scope: SCOPE,
    reference: REFERENCE,
    label: '个股 600000 贵州茅台',
    token: TOKEN,
    draftText: buildDeliveryDraft('个股 600000 贵州茅台', SCOPE, TOKEN),
    createdAt: '2026-11-20T00:00:00.000Z',
    state: 'draft',
    inputId: null,
    nativeMessageId: null,
  }
}

function textMessage(id: string, token: string) {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text: `${DELIVERY_DRAFT_HEADLINE}\n输入依据 ${token}\n请处理。` }],
    source: 'user',
  }
}

function makeAdapter(handlers: Partial<CoreHandlers> = {}) {
  const core = makeCore(handlers)
  const ctx = fakeContext()
  const logs: string[] = []
  const adapter = new CollaborationAdapter({
    core: core.core,
    pluginRoot: process.cwd(),
    log: (line) => logs.push(line),
    hold: { retryDelayMs: 5, idleTimeoutMs: 50 },
    preStepTimeoutMs: 50,
  })
  adapter.start(ctx as never)
  return { adapter, ctx, logs, calls: core.calls, handlers: core.handlers }
}

async function tick(count = 3): Promise<void> {
  for (let index = 0; index < count; index += 1) await new Promise<void>((resolve) => setImmediate(resolve))
}

/** 走一遍 inbox → pre-step，让这个会话拿到固定的 input-1（测试工具调用的前置）。 */
async function enterWithDelegation(ctx: FakeContext, agent: FakeAgent, messageId = 'message-1'): Promise<void> {
  const message = textMessage(messageId, TOKEN)
  ctx.emit('agent/inbox/inserted', { agent, message })
  await Promise.resolve(ctx.emit('agent/pre-step', {
    agent,
    messages: [message],
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [] })))
}

/** 走一遍带页面对象引用的 inbox → pre-step，让本步引用进入 #activeContexts。 */
async function enterWithReference(
  ctx: FakeContext,
  agent: FakeAgent,
  messageId: string,
  refs: string[],
): Promise<unknown> {
  const message = referenceMessage(messageId, refs)
  ctx.emit('agent/inbox/inserted', { agent, message })
  return await Promise.resolve(ctx.emit('agent/pre-step', {
    agent,
    messages: [message],
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [] })))
}

// --- 契约与可见性 -------------------------------------------------------

test('token 解析与草稿正文与契约一致（Client/模型看到同一段文字）', () => {
  const draft = buildDeliveryDraft('个股 600000 贵州茅台', SCOPE, TOKEN)
  assert.match(draft, /^DailyScreen 委派 · 个股 600000 贵州茅台\n输入依据 dsi_[0-9a-f]{16}\n范围：个股详情（1 只）/)
  assert.deepEqual(deliveryTokens(draft), [TOKEN])
  assert.deepEqual(deliveryTokens('普通聊天没有标记'), [])
  assert.deepEqual(deliveryTokens('dsi_0123456789ABCDEF'), [], '标记只接受小写十六进制')
})

test('追加两个不同交付时不绑定任何一个标记', async () => {
  const { ctx, calls, adapter } = makeAdapter()
  const agent = fakeAgent('session-1')
  const message = textMessage('ambiguous', `${TOKEN}\n输入依据 dsi_fedcba9876543210`)
  ctx.emit('agent/inbox/inserted', { agent, message })
  const result = await Promise.resolve(ctx.emit('agent/pre-step', { agent, messages: [message] }, async () => ({ kind: 'enter' })))
  assert.deepEqual(result, { kind: 'reject' })
  assert.equal(calls.some(call => call.command?.name === 'collaboration.input.bind'), false)
  assert.match(adapter.blocked().blocked[0]!.reason, /多个交付标记/)
})

test('领域工具只在已关联会话或已由 Core 登记的子会话可见', async () => {
  const { adapter, ctx } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.child.register') {
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: {
            session: { ...fakeSession('none', String((input.command.input as { childSessionId: string }).childSessionId)) },
            parentInputId: 'input-1',
            scope: SCOPE,
          },
        }
      }
      return {
        requestId: input.requestId,
        status: 'committed',
        receipt: fakeReceipt(input.requestId),
        result: { delivery: fakeDelivery(), session: fakeSession() },
      }
    },
  })
  assert.deepEqual(
    ctx.tools.map((tool) => tool.name).sort(),
    [
      'dailyscreen_decide',
      'dailyscreen_monitor',
      'dailyscreen_note',
      'dailyscreen_outcome',
      'dailyscreen_read',
    ],
  )
  assert.equal(ctx.whens.length, 5)

  const stranger = fakeAgent('stranger')
  assert.equal(ctx.whens[0]!({ agent: stranger }), false, '普通 Session 看不到领域工具')

  await adapter.deliver({
    sessionId: 'session-1',
    label: '个股 600000 贵州茅台',
    scope: SCOPE,
    reference: REFERENCE,
  })
  const linked = fakeAgent('session-1')
  assert.equal(ctx.whens[0]!({ agent: linked }), true)

  const child = fakeAgent('child-1', { origin: 'subagent', parent: 'session-1' })
  assert.equal(ctx.whens[0]!({ agent: child }), false, '未登记的子会话即使父会话已关联也看不到工具')

  ctx.emit('subagent/start', {
    runId: 'run-visible',
    provider: 'native',
    parentSessionId: 'session-1',
    id: 'child-1',
    local: true,
  })
  await tick()
  assert.equal(ctx.whens[0]!({ agent: child }), true, '已登记子会话继承父输入范围')

  const unrelatedChild = fakeAgent('child-2', { origin: 'subagent', parent: 'session-other' })
  assert.equal(ctx.whens[0]!({ agent: unrelatedChild }), false)
})

// --- 交付与 inbox/pre-step ---------------------------------------------

test('交付原样返回 Core 的 draftText，并登记关联与会话投影', async () => {
  const { adapter, handlers, calls } = makeAdapter({
    execute: async (input) => ({
      requestId: input.requestId,
      status: 'committed',
      receipt: fakeReceipt(input.requestId),
      result: { delivery: fakeDelivery(), session: fakeSession() },
    }),
  })
  const result = await adapter.deliver({
    sessionId: 'session-1',
    label: '个股 600000 贵州茅台',
    scope: SCOPE,
    reference: REFERENCE,
  })
  assert.equal(result.draftText, fakeDelivery().draftText)
  assert.equal(result.delivery.token, TOKEN)
  const deliverCall = calls.find((call) => call.command?.name === 'collaboration.deliver')
  assert.ok(deliverCall !== undefined)
  assert.equal(deliverCall.actor?.kind, 'human', '工作台交付必须是人工身份')
  assert.deepEqual(deliverCall.command?.input, {
    sessionId: 'session-1',
    label: '个股 600000 贵州茅台',
    scope: SCOPE,
    reference: REFERENCE,
  })
  const sessions = await adapter.sessions()
  assert.equal(sessions.items.some((item) => item.sessionId === 'session-1' && item.linked), true)
  void handlers
})

test('交付请求带 requestId 时沿用同一身份；不带时仍生成新身份', async () => {
  const { adapter, calls } = makeAdapter({
    execute: async (input) => ({
      requestId: input.requestId,
      status: 'committed',
      receipt: fakeReceipt(input.requestId),
      result: { delivery: fakeDelivery(), session: fakeSession() },
    }),
  })
  const request = { sessionId: 'session-1', label: '个股 600000 贵州茅台', scope: SCOPE, reference: REFERENCE }
  await adapter.deliver({ ...request, requestId: 'deliver-fixed-1' })
  const fixed = calls.find((call) => call.command?.name === 'collaboration.deliver')
  assert.equal(fixed?.requestId, 'deliver-fixed-1', 'body 里的 requestId 就是 Core execute 的身份')
  assert.deepEqual(fixed?.command?.input, request, 'requestId 只作传输身份，不进入命令内容')
  assert.equal(Object.prototype.hasOwnProperty.call(fixed?.command?.input ?? {}, 'requestId'), false)

  calls.length = 0
  await adapter.deliver(request)
  const generated = calls.find((call) => call.command?.name === 'collaboration.deliver')
  assert.match(generated?.requestId ?? '', /^[0-9a-f-]{36}$/, '不带 requestId 时由 Host 生成')
  assert.deepEqual(generated?.command?.input, request)
})

test('inbox 只发起绑定；pre-step 等绑定落库后才放行', async () => {
  const bindGate = deferred()
  const { adapter, ctx } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.input.bind') {
        await bindGate.promise
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: { input: fakeInput() },
        }
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: {} }
    },
    read: async (kind) => {
      if (kind === 'collaboration.input') return { input: fakeInput() }
      return {}
    },
  })
  const agent = fakeAgent('session-1')
  ctx.emit('agent/inbox/inserted', { agent, message: textMessage('message-1', TOKEN) })
  let nextCalled = false
  const decision = Promise.resolve(
    ctx.emit('agent/pre-step', {
      agent,
      messages: [textMessage('message-1', TOKEN)],
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
    }, async () => {
      nextCalled = true
      return { kind: 'enter', messages: [] }
    }),
  )
  await tick()
  assert.equal(nextCalled, false, '绑定未落库前不能进入 step')
  bindGate.resolve()
  const settled = await decision
  assert.deepEqual(settled, { kind: 'enter', messages: [] })
  assert.equal(nextCalled, true)
  assert.equal(adapter.blockedEvents().length, 0)
})

test('找不到输入依据时 pre-step 自己留痕并拒绝（不执行领域工具）', async () => {
  const { adapter, ctx, logs } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.input.bind') {
        throw Object.assign(new Error('这个输入依据标记属于另一个会话'), { code: 'token-mismatch' })
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: {} }
    },
  })
  const agent = fakeAgent('session-1')
  ctx.emit('agent/inbox/inserted', { agent, message: textMessage('message-1', TOKEN) })
  const decision = await Promise.resolve(
    ctx.emit('agent/pre-step', {
      agent,
      messages: [textMessage('message-1', TOKEN)],
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [] })),
  ) as { kind: string }
  assert.equal(decision.kind, 'reject')
  assert.equal(adapter.blockedEvents().length, 1)
  assert.match(adapter.blockedEvents()[0]!.reason, /token-mismatch/)
  assert.equal(logs.some((line) => line.includes('token-mismatch')), true)
})

test('挂起会话误领消息时 pre-step 拒绝并留痕', async () => {
  const { adapter, ctx } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.hold') {
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: { session: fakeSession('held') },
        }
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: {} }
    },
  })
  await adapter.hold({ sessionId: 'session-1', reason: '用户挂起' })
  const decision = await Promise.resolve(ctx.emit('agent/pre-step', {
    agent: fakeAgent('session-1'),
    messages: [textMessage('message-1', TOKEN)],
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [] }))) as { kind: string }
  assert.equal(decision.kind, 'reject')
  assert.match(adapter.blockedEvents()[0]!.reason, /挂起/)
})

// --- 原生页面对象引用（工单 01） ---------------------------------------

test('inbox 消息带页面对象引用时发起 reference.bind；pre-step 等绑定落库后才放行', async () => {
  const gate = deferred()
  const { adapter, ctx, calls } = makeAdapter(makeRefCore({ bindGate: gate.promise }))
  const agent = fakeAgent('session-1')
  const message = referenceMessage('message-ref', [CONTEXT_REF])
  ctx.emit('agent/inbox/inserted', { agent, message })
  let nextCalled = false
  const decision = Promise.resolve(ctx.emit('agent/pre-step', {
    agent,
    messages: [message],
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => {
    nextCalled = true
    return { kind: 'enter', messages: [] }
  }))
  await tick()
  assert.equal(nextCalled, false, '引用绑定未落库前不能进入 step')
  gate.resolve()
  assert.deepEqual(await decision, { kind: 'enter', messages: [] })
  assert.equal(nextCalled, true)

  const bindCall = calls.find((call) => call.command?.name === 'collaboration.reference.bind')
  assert.ok(bindCall !== undefined, '正文没有 dsi_ token 时也要绑定页面对象引用')
  assert.equal(bindCall.actor?.kind, 'agent')
  assert.deepEqual(bindCall.command?.input, {
    sessionId: 'session-1',
    nativeMessageId: 'message-ref',
    contextRefs: [CONTEXT_REF],
  })
  const readBack = calls.find((call) => call.kind === 'collaboration.context')
  assert.deepEqual(readBack?.input, { sessionId: 'session-1', nativeMessageId: 'message-ref' })
  assert.equal(adapter.blocked().blocked.length, 0)
  assert.equal(adapter.blocked().contextIssues, undefined, '成功绑定不应产生诊断记录')
})

test('pre-step 在缺失 inbox 通知时为带引用消息补绑定', async () => {
  const { ctx, calls } = makeAdapter(makeRefCore())
  const agent = fakeAgent('session-1')
  const message = referenceMessage('message-ref', [CONTEXT_REF])
  // 不模拟 agent/inbox/inserted：pre-step 必须自己补一次绑定（重启/恢复场景）。
  const decision = await Promise.resolve(ctx.emit('agent/pre-step', {
    agent,
    messages: [message],
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [] }))) as { kind: string }
  assert.equal(decision.kind, 'enter')
  assert.equal(calls.filter((call) => call.command?.name === 'collaboration.reference.bind').length, 1)
})

test('引用绑定失败不 reject：next 仍被调用，只记 contextIssues 诊断', async () => {
  const { adapter, ctx, logs } = makeAdapter(makeRefCore({
    bindFailure: Object.assign(new Error('引用不属于该会话'), { code: 'context-unavailable' }),
  }))
  const agent = fakeAgent('session-1')
  const message = referenceMessage('message-ref', [CONTEXT_REF])
  ctx.emit('agent/inbox/inserted', { agent, message })
  let nextCalled = false
  const decision = await Promise.resolve(ctx.emit('agent/pre-step', {
    agent,
    messages: [message],
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => {
    nextCalled = true
    return { kind: 'enter', messages: [] }
  })) as { kind: string }
  assert.equal(decision.kind, 'enter', '只读引用绑定失败不能拦住原生执行')
  assert.equal(nextCalled, true)
  const blocked = adapter.blocked()
  assert.equal(blocked.blocked.length, 0, '引用绑定失败不是 pre-step 拒绝')
  assert.equal(blocked.contextIssues?.length, 1)
  assert.equal(blocked.contextIssues?.[0]?.contextRef, CONTEXT_REF)
  assert.equal(blocked.contextIssues?.[0]?.nativeMessageId, 'message-ref')
  assert.match(blocked.contextIssues?.[0]?.reason ?? '', /context-unavailable/)
  assert.equal(logs.some((line) => line.includes('页面对象引用不可用')), true)
})

test('kind=context 单条引用可默认读取；只读引用不授予写入权限', async () => {
  const { ctx, calls } = makeAdapter(makeRefCore())
  const agent = fakeAgent('session-1')
  await enterWithReference(ctx, agent, 'message-ref', [CONTEXT_REF])
  const read = ctx.tools.find((tool) => tool.name === 'dailyscreen_read')!

  const view = await read.execute({ kind: 'context' }, { callId: 'ctx-1', agent }) as Record<string, unknown>
  const reference = fakePageReference()
  assert.equal(view.contextRef, CONTEXT_REF)
  assert.equal(view.nativeMessageId, 'message-ref')
  assert.deepEqual(view.object, reference.object)
  assert.deepEqual(view.conditions, reference.conditions)
  assert.equal(view.label, reference.label)
  assert.equal(view.fixedAt, reference.fixedAt)
  assert.equal(
    calls.some((call) => call.kind === 'collaboration.input'),
    false,
    '读取引用依据不需要已绑定的交付输入',
  )

  const decide = ctx.tools.find((tool) => tool.name === 'dailyscreen_decide')!
  const denied = await decide.execute(
    { action: 'later', items: [{ candidateId: '600000.SH', expectedRevision: 1 }] },
    { callId: 'write-1', agent },
  ) as { error: { code: string } }
  assert.equal(denied.error.code, 'input-missing', '只读引用不能冒充写入委派')
  assert.equal(calls.some((call) => call.command?.name === 'collaboration.write.begin'), false)
})

test('多条引用要求 contextRef；不在本步的引用与未领取的会话返回 context-unavailable', async () => {
  const { ctx } = makeAdapter(makeRefCore())
  const agent = fakeAgent('session-1')
  await enterWithReference(ctx, agent, 'message-multi', [CONTEXT_REF, CONTEXT_REF_2])
  const read = ctx.tools.find((tool) => tool.name === 'dailyscreen_read')!

  const ambiguous = await read.execute({ kind: 'context' }, { callId: 'ctx-multi', agent }) as {
    error: { code: string; message: string }
  }
  assert.equal(ambiguous.error.code, 'invalid-input')
  assert.match(ambiguous.error.message, /多条引用/)

  const picked = await read.execute(
    { kind: 'context', contextRef: CONTEXT_REF_2 },
    { callId: 'ctx-picked', agent },
  ) as Record<string, unknown>
  assert.equal(picked.contextRef, CONTEXT_REF_2)
  assert.equal(picked.nativeMessageId, 'message-multi')

  const foreign = await read.execute(
    { kind: 'context', contextRef: 'dsref_aaaaaaaaaaaa' },
    { callId: 'ctx-foreign', agent },
  ) as { error: { code: string } }
  assert.equal(foreign.error.code, 'context-unavailable', '本步没有采用的引用不能被读取')

  const unclaimed = await read.execute(
    { kind: 'context' },
    { callId: 'ctx-none', agent: fakeAgent('session-other') },
  ) as { error: { code: string; message: string } }
  assert.equal(unclaimed.error.code, 'context-unavailable')
  assert.match(unclaimed.error.message, /没有页面对象引用/)
})

// --- 挂起状态机 ---------------------------------------------------------

test('挂起：先 cancel(keepInbox) 再 whenIdle 再 runMaintenance；继续时结算占位', async () => {
  const controller = new HoldController({ idleTimeoutMs: 50 })
  const agent = fakeAgent('session-1', { status: 'running' })
  const outcome = await controller.hold(agent)
  assert.equal(outcome.held, true)
  assert.deepEqual(agent.calls.slice(0, 3), ['cancel', 'whenIdle', 'runMaintenance'])
  assert.equal(agent.keepInbox, true)
  assert.deepEqual(agent.cancelCause, { kind: 'user' })
  assert.equal(controller.isHeld('session-1'), true)

  assert.equal(controller.release('session-1'), true)
  assert.equal(controller.isHeld('session-1'), false)
  await tick()
})

test('runMaintenance 同步抛错时有界重试，而不是留下未处理拒绝', async () => {
  const controller = new HoldController({ retryDelayMs: 10, idleTimeoutMs: 50 })
  const calls: string[] = []
  let attempts = 0
  const agent = {
    id: 'session-1',
    status: 'idle' as const,
    cancel() { calls.push('cancel') },
    async whenIdle() { calls.push('whenIdle') },
    runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
      attempts += 1
      calls.push(`runMaintenance:${attempts}`)
      if (attempts === 1) throw new Error('turn still owns the agent')
      return task(new AbortController().signal)
    },
  }
  const outcome = await controller.hold(agent)
  assert.equal(outcome.held, false)
  assert.match(outcome.reason ?? '', /稍后会自动重试/)
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(attempts, 2, '同步抛错后应重试一次并成功占位')
  assert.equal(controller.isHeld('session-1'), true)
  controller.release('session-1')
  await tick()
})

test('agent 释放时结算占位但保留持久意图；dispose 清空', async () => {
  const controller = new HoldController({ idleTimeoutMs: 50 })
  const agent = fakeAgent('session-1')
  await controller.hold(agent)
  assert.equal(agent.calls.includes('runMaintenance'), true)
  controller.detach(agent)
  assert.equal(controller.isHeld('session-1'), true, 'agent 消失不等于用户继续')
  controller.dispose()
  assert.equal(controller.isHeld('session-1'), false)
})

test('等待 idle 期间 release：旧流程不得再建立 maintenance', async () => {
  const controller = new HoldController({ idleTimeoutMs: 500 })
  const idleGate = deferred()
  const calls: string[] = []
  const agent = {
    id: 'session-1',
    status: 'running' as const,
    cancel() {
      calls.push('cancel')
    },
    async whenIdle() {
      calls.push('whenIdle')
      await idleGate.promise
    },
    runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
      calls.push('runMaintenance')
      return task(new AbortController().signal)
    },
  }
  const pending = controller.hold(agent)
  await tick()
  assert.deepEqual(calls, ['cancel', 'whenIdle'], '先停执行、再等 idle')
  assert.equal(controller.release('session-1'), true)
  assert.equal(controller.isHeld('session-1'), false)

  idleGate.resolve()
  const outcome = await pending
  await tick()
  assert.equal(outcome.held, false, 'release 后不能报告已挂起')
  assert.equal(calls.includes('runMaintenance'), false, 'release 后旧流程绝不能建立 maintenance')
  assert.equal(controller.isHeld('session-1'), false)
})

// --- 工具写入 -----------------------------------------------------------

test('工具写入顺序：begin(独立传输身份) → 领域命令 → settle(committed)，requestId 回显', async () => {
  const { adapter, ctx, calls } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.input.bind') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { input: fakeInput() } }
      }
      if (input.command.name === 'collaboration.deliver') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { delivery: fakeDelivery(), session: fakeSession() } }
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { requestId: input.requestId, ok: true } }
    },
    read: async (kind) => {
      if (kind === 'collaboration.input') return { input: fakeInput() }
      return {}
    },
  })
  const agent = fakeAgent('session-1')
  ctx.emit('agent/inbox/inserted', { agent, message: textMessage('message-1', TOKEN) })
  await Promise.resolve(ctx.emit('agent/pre-step', {
    agent,
    messages: [textMessage('message-1', TOKEN)],
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [] })))

  const decide = ctx.tools.find((tool) => tool.name === 'dailyscreen_decide')
  assert.ok(decide !== undefined)
  const result = await decide.execute(
    { action: 'later', items: [{ candidateId: '600000.SH', expectedRevision: 3 }], requestId: 'request-1' },
    { callId: 'call-1', agent, signal: new AbortController().signal },
  ) as Record<string, unknown>
  assert.equal(result.requestId, 'request-1')
  assert.equal(result.status, 'committed')

  const sequence = calls
    .filter((call) => call.method === 'execute')
    .map((call) => call.command?.name)
    .filter((name) => name !== 'collaboration.deliver' && name !== 'collaboration.input.bind')
  assert.deepEqual(sequence, ['collaboration.write.begin', 'candidate.act', 'collaboration.write.settle'])

  const begin = calls.find((call) => call.command?.name === 'collaboration.write.begin')
  const act = calls.find((call) => call.command?.name === 'candidate.act')
  const settle = calls.find((call) => call.command?.name === 'collaboration.write.settle')
  assert.ok(begin !== undefined && act !== undefined && settle !== undefined)
  assert.equal(begin.command?.input?.requestId, 'request-1')
  assert.equal(begin.command?.input?.sessionId, 'session-1')
  assert.equal(begin.command?.input?.inputId, 'input-1')
  assert.equal(begin.command?.input?.toolCallId, 'call-1')
  assert.notEqual(begin.requestId, 'request-1', 'begin 的传输身份必须与领域 requestId 不同')
  assert.equal(begin.requestId, 'write.begin:request-1')
  assert.equal(settle.requestId, 'write.settle:request-1')
  assert.equal(act.actor?.kind, 'agent')
  assert.equal(act.actor?.sessionId, 'session-1')
  assert.equal(act.actor?.inputId, 'input-1')
  assert.deepEqual(settle.command?.input, { requestId: 'request-1', status: 'committed' })
})

test('领域命令失败时先 settle(failed) 再返回结构化错误', async () => {
  const { adapter, ctx, calls } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.input.bind') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { input: fakeInput() } }
      }
      if (input.command.name === 'candidate.act') {
        throw Object.assign(new Error('候选状态已变化'), { code: 'state-conflict' })
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: {} }
    },
    read: async (kind) => (kind === 'collaboration.input' ? { input: fakeInput() } : {}),
  })
  const agent = fakeAgent('session-1')
  ctx.emit('agent/inbox/inserted', { agent, message: textMessage('message-1', TOKEN) })
  await Promise.resolve(ctx.emit('agent/pre-step', {
    agent,
    messages: [textMessage('message-1', TOKEN)],
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [] })))
  const decide = ctx.tools.find((tool) => tool.name === 'dailyscreen_decide')!
  const result = await decide.execute(
    { action: 'later', items: [{ candidateId: '600000.SH', expectedRevision: 3 }], requestId: 'request-2' },
    { callId: 'call-2', agent, signal: new AbortController().signal },
  ) as { error?: { code: string } }
  assert.equal(result.error?.code, 'state-conflict')
  const settled = calls.filter((call) => call.command?.name === 'collaboration.write.settle')
  assert.equal(settled.length, 1)
  assert.equal(settled[0]!.command?.input?.status, 'failed')
  assert.equal(calls.some((call) => call.method === 'receipt'), false, '已知业务错误不需要查回执')
  void adapter
})

test('写入结果未知时先查回执：有回执按 replayed 返回并 settle committed', async () => {
  const { ctx, calls } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.input.bind') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { input: fakeInput() } }
      }
      if (input.command.name === 'candidate.act') {
        throw Object.assign(new Error('worker 20s 内没有回应 execute'), { code: 'request-timeout' })
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: {} }
    },
    read: async (kind) => (kind === 'collaboration.input' ? { input: fakeInput() } : {}),
    receipt: async (requestId) => ({
      receipt: fakeReceipt(requestId),
      result: { requestId, action: 'later', replayed: true },
    }),
  })
  const agent = fakeAgent('session-1')
  await enterWithDelegation(ctx, agent)
  const decide = ctx.tools.find((tool) => tool.name === 'dailyscreen_decide')!
  const result = await decide.execute(
    { action: 'later', items: [{ candidateId: '600000.SH', expectedRevision: 3 }], requestId: 'request-timeout-1' },
    { callId: 'call-timeout-1', agent },
  ) as Record<string, unknown>
  assert.equal(result.status, 'replayed', '有回执时返回与直接成功一致的工具结果')
  assert.equal(result.requestId, 'request-timeout-1')
  assert.deepEqual(result.result, { requestId: 'request-timeout-1', action: 'later', replayed: true })
  assert.equal(calls.filter((call) => call.method === 'receipt').length, 1)
  assert.equal(calls.find((call) => call.method === 'receipt')?.requestId, 'request-timeout-1')
  const settle = calls.find((call) => call.command?.name === 'collaboration.write.settle')
  assert.equal(settle?.command?.input?.status, 'committed', '确认已提交后补 settle(committed)')
})

test('写入结果未知且没有回执时保留在途并抛 write-unknown，不 settle failed', async () => {
  const { ctx, calls } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.input.bind') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { input: fakeInput() } }
      }
      if (input.command.name === 'candidate.act') {
        throw Object.assign(new Error('worker 已退出'), { code: 'worker-exited' })
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: {} }
    },
    read: async (kind) => (kind === 'collaboration.input' ? { input: fakeInput() } : {}),
    receipt: async () => {
      throw Object.assign(new Error('没有这个 requestId 的回执'), { code: 'receipt-not-found' })
    },
  })
  const agent = fakeAgent('session-1')
  await enterWithDelegation(ctx, agent)
  const decide = ctx.tools.find((tool) => tool.name === 'dailyscreen_decide')!
  const result = await decide.execute(
    { action: 'later', items: [{ candidateId: '600000.SH', expectedRevision: 3 }], requestId: 'request-unknown-1' },
    { callId: 'call-unknown-1', agent },
  ) as { error: { code: string; message: string; nextStep?: string } }
  assert.equal(result.error.code, 'write-unknown')
  assert.match(result.error.nextStep ?? '', /request-unknown-1/, '提示用同一个 requestId 查回执或重试')
  assert.equal(
    calls.some((call) => call.command?.name === 'collaboration.write.settle'),
    false,
    '结果未知不能结算成 failed，保留在途等回执',
  )
})

test('exec.agent 缺失时工具返回 input-missing，而不是抛宿主异常', async () => {
  const { ctx } = makeAdapter()
  const read = ctx.tools.find((tool) => tool.name === 'dailyscreen_read')!
  const result = await read.execute({ kind: 'scope' }, { callId: 'call-3', signal: new AbortController().signal })
  assert.deepEqual((result as { error: { code: string } }).error.code, 'input-missing')

  const note = ctx.tools.find((tool) => tool.name === 'dailyscreen_note')!
  const create = await note.execute(
    { action: 'create', securityId: '600000.SH', body: '测试' },
    { callId: 'call-4', signal: new AbortController().signal },
  )
  assert.equal((create as { error: { code: string } }).error.code, 'input-missing')
})

test('读取 scope 返回固定依据；范围外读取被拒绝', async () => {
  const { adapter, ctx } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.input.bind') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { input: fakeInput() } }
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: {} }
    },
    read: async (kind) => {
      if (kind === 'collaboration.input') return { input: fakeInput() }
      if (kind === 'collaboration.session') return { session: fakeSession() }
      if (kind === 'candidate.detail') return { candidateId: '600000.SH', revision: 3 }
      return {}
    },
  })
  const agent = fakeAgent('session-1')
  ctx.emit('agent/inbox/inserted', { agent, message: textMessage('message-1', TOKEN) })
  await Promise.resolve(ctx.emit('agent/pre-step', {
    agent,
    messages: [textMessage('message-1', TOKEN)],
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [] })))

  const read = ctx.tools.find((tool) => tool.name === 'dailyscreen_read')!
  const view = await read.execute({ kind: 'scope' }, { callId: 'call-5', agent }) as Record<string, unknown>
  assert.equal(view.sessionId, 'session-1')
  assert.equal(view.inputId, 'input-1')
  assert.deepEqual(view.scope, SCOPE)
  assert.deepEqual(view.authorization, fakeInput().authorization)

  const inside = await read.execute({ kind: 'candidate', candidateId: '600000.SH' }, { callId: 'call-6', agent })
  assert.equal((inside as { candidateId: string }).candidateId, '600000.SH')

  const outside = await read.execute({ kind: 'candidate', candidateId: '000001.SZ' }, { callId: 'call-7', agent })
  assert.equal((outside as { error: { code: string } }).error.code, 'out-of-scope')
  void adapter
})

test('queue 工具把固定范围和分页一起交给 Core', async () => {
  const { ctx, calls } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.input.bind') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { input: fakeInput() } }
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: {} }
    },
    read: async (kind) => {
      if (kind === 'collaboration.input') return { input: fakeInput() }
      if (kind === 'collaboration.session') return { session: fakeSession() }
      if (kind === 'candidate.queue') {
        return {
          items: [{ candidateId: '600000.SH', securityId: '600000.SH', state: 'pending' }],
          total: 1,
          resultFilter: null,
        }
      }
      return {}
    },
  })
  const agent = fakeAgent('session-1')
  await enterWithDelegation(ctx, agent)
  const read = ctx.tools.find((tool) => tool.name === 'dailyscreen_read')!
  const out = await read.execute({ kind: 'queue' }, { callId: 'queue-1', agent }) as Record<string, unknown>
  assert.deepEqual(out.items, [{ candidateId: '600000.SH', securityId: '600000.SH', state: 'pending' }], '只返回范围内证券')
  assert.deepEqual(calls.find((call) => call.kind === 'candidate.queue')?.input?.securityIds, ['600000.SH'])
  assert.equal(out.resultFilter, null)
  assert.equal('result' in out, false, '读取输出不能再带非对象 result；它会被工具输出 schema 拒绝')
})

test('监控评估已受理时没有回执，响应丢失时保留原请求身份', async () => {
  let interrupted = false
  let priorReceipt: ReturnType<typeof fakeReceipt> | null = null
  const { ctx, calls } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'monitoring.run') {
        if (interrupted) throw Object.assign(new Error('没有收到 worker 响应'), { code: 'request-timeout' })
        return {
          requestId: input.requestId, status: 'accepted', receipt: null,
          result: { runId: 'monitor-run-1', status: 'accepted' },
        }
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { input: fakeInput() } }
    },
    read: async (kind) => (kind === 'collaboration.input' ? { input: fakeInput() } : {}),
    receipt: async () => {
      if (priorReceipt !== null) return { receipt: priorReceipt, result: {} }
      throw Object.assign(new Error('没有回执'), { code: 'receipt-not-found' })
    },
  })
  const agent = fakeAgent('session-1')
  await enterWithDelegation(ctx, agent)
  const monitor = ctx.tools.find((tool) => tool.name === 'dailyscreen_monitor')!
  const accepted = await monitor.execute({ action: 'run', requestId: 'monitor-request-1' }, { callId: 'monitor-call-1', agent })
  const schema = monitor.output.schema as { properties: { receipt: unknown } }
  assert.deepEqual(schema.properties.receipt, { oneOf: [{ type: 'object' }, { type: 'null' }] })
  assert.deepEqual(accepted, {
    requestId: 'monitor-request-1', status: 'accepted', receipt: null,
    result: { runId: 'monitor-run-1', status: 'accepted' },
  })
  interrupted = true
  const unknown = await monitor.execute({ action: 'run' }, { callId: 'monitor-call-2', agent }) as {
    requestId: string; error: { code: string; nextStep: string }
  }
  const attempts = calls.filter((call) => call.command?.name === 'monitoring.run')
  const retryId = attempts.at(-1)?.requestId
  assert.ok(retryId)
  assert.equal(unknown.error.code, 'write-unknown')
  assert.match(unknown.error.nextStep, new RegExp(retryId))
  assert.equal(calls.find((call) => call.method === 'receipt')?.requestId, retryId)

  priorReceipt = { ...fakeReceipt('monitor-request-2'), commandName: 'monitoring.run', actorId: 'other-session' }
  const mismatched = await monitor.execute({ action: 'run', requestId: 'monitor-request-2' }, { callId: 'monitor-call-3', agent }) as { error: { code: string } }
  assert.equal(mismatched.error.code, 'write-unknown', '另一个会话的回执不能作为本次结果')
})

test('dailyscreen_monitor 的 hits/hit 只读固定输入证券范围，规则与状态不受限', async () => {
  const hitsView = {
    date: '2026-09-30',
    dates: ['2026-09-30'],
    hits: [
      {
        targetDate: '2026-09-30',
        subjectKind: 'security',
        subjectId: '600000.SH',
        securityId: '600000.SH',
        groupId: null,
        code: '600000',
        exchange: 'SH',
        name: '贵州茅台',
        direction: 'up',
        ruleKeys: ['R1'],
        viewedAt: null,
        isNew: true,
        evidence: [{ resultId: 'monresult-1', ruleKey: 'R1' }],
      },
      {
        targetDate: '2026-09-30',
        subjectKind: 'security',
        subjectId: '000001.SZ',
        securityId: '000001.SZ',
        groupId: null,
        code: '000001',
        exchange: 'SZ',
        name: '平安银行',
        direction: 'down',
        ruleKeys: ['R2'],
        viewedAt: null,
        isNew: true,
        evidence: [{ resultId: 'monresult-2', ruleKey: 'R2' }],
      },
    ],
    total: 2,
    offset: 0,
    limit: 50,
    totals: {
      subjects: 2,
      rules: [{ ruleKey: 'R1', ruleVersion: 1, evaluated: 2, matched: 2, insufficient: 0, unknown: 0 }],
    },
    emptyReason: null,
    nextStep: '读到了提示',
  }
  const { ctx, calls } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.input.bind') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { input: fakeInput() } }
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { nextStep: 'ok' } }
    },
    read: async (kind, input) => {
      if (kind === 'collaboration.input') return { input: fakeInput() }
      if (kind === 'collaboration.session') return { session: fakeSession() }
      if (kind === 'monitoring.hits') {
        // 模拟新 Core：分页前按固定范围过滤（证券 ∪ 观察组），total/totals 由 Core 计算。
        const securityIds = Array.isArray(input?.securityIds) ? input.securityIds : []
        const groupIds = Array.isArray(input?.groupIds) ? input.groupIds : []
        const hits = hitsView.hits.filter((row) =>
          securityIds.includes(row.securityId ?? '')
          || (row.groupId !== null && groupIds.includes(row.groupId)),
        )
        return { ...hitsView, hits, total: hits.length }
      }
      if (kind === 'monitoring.hit') return { targetDate: '2026-09-30', subjectKind: 'security', subjectId: '600000.SH', name: '贵州茅台' }
      if (kind === 'monitoring.status') return { latestEvaluatedDate: '2026-09-30' }
      if (kind === 'monitoring.rules') return { rules: [], nextStep: '' }
      return {}
    },
  })
  const agent = fakeAgent('session-1')
  await enterWithDelegation(ctx, agent)
  const monitor = ctx.tools.find((tool) => tool.name === 'dailyscreen_monitor')!

  const out = await monitor.execute({ action: 'hits' }, { callId: 'mon-hits', agent }) as {
    hits: Array<{ securityId: string }>
    total: number
    scope: { securityIds: string[]; groupIds: string[] }
    totals: { rules: unknown[] }
    nextStep: string
  }
  assert.deepEqual(out.hits.map((hit) => hit.securityId), ['600000.SH'], '范围外证券的命中不下发')
  assert.equal(out.total, 1, '总数直接用 Core 过滤后的结果')
  assert.deepEqual(out.scope, { securityIds: ['600000.SH'], groupIds: [] })
  assert.equal(out.totals.rules.length, 1, '逐规则统计直接用 Core 返回，不在 Host 重算')
  assert.match(out.nextStep, /固定范围内/)
  const hitsRead = calls.find((call) => call.kind === 'monitoring.hits')
  assert.deepEqual(
    { securityIds: hitsRead?.input?.securityIds, groupIds: hitsRead?.input?.groupIds },
    { securityIds: ['600000.SH'], groupIds: [] },
    '固定范围在 Core 分页前过滤，Host 不再后置过滤',
  )

  const filteredOut = await monitor.execute(
    { action: 'hits', securityId: '000001.SZ' },
    { callId: 'mon-hits-out', agent },
  ) as { error: { code: string } }
  assert.equal(filteredOut.error.code, 'out-of-scope', '显式筛选范围外证券应拒绝而不是静默为空')

  const inside = await monitor.execute(
    { action: 'hit', date: '2026-09-30', subjectKind: 'security', subjectId: '600000.SH' },
    { callId: 'mon-hit-in', agent },
  ) as Record<string, unknown>
  assert.equal(inside.name, '贵州茅台')

  const outside = await monitor.execute(
    { action: 'hit', date: '2026-09-30', subjectKind: 'security', subjectId: '000001.SZ' },
    { callId: 'mon-hit-out', agent },
  ) as { error: { code: string } }
  assert.equal(outside.error.code, 'out-of-scope', '范围外主体的依据读取应拒绝')

  const status = await monitor.execute({ action: 'status' }, { callId: 'mon-status', agent }) as Record<string, unknown>
  assert.equal(status.latestEvaluatedDate, '2026-09-30', '运行状态不受证券范围限制')

  const ruleUpdate = await monitor.execute({
    action: 'rule.update',
    ruleKey: 'R6',
    expectedVersion: 2,
    scope: { groupIds: ['group-a'] },
  }, { callId: 'mon-rule', agent }) as Record<string, unknown>
  assert.equal('error' in ruleUpdate, false)
  const written = calls.filter((call) => call.command?.name === 'monitoring.rule.update')
  assert.equal(written.length, 1)
  assert.deepEqual(
    (written[0]?.command?.input as { scope?: unknown } | undefined)?.scope,
    { groupIds: ['group-a'] },
    'rule.update 的 scope 原样交给 Core',
  )
})

test('观察组委派把 groupIds 与固定成员一起交给 Core 过滤，仍校验显式筛选', async () => {
  const scope: CollaborationScope = {
    kind: 'observation-group',
    label: '观察组 银行组',
    securities: [{ securityId: '600000.SH', code: '600000', name: '贵州茅台' }],
    filters: null,
    groupId: 'group-a',
  }
  const input: CollaborationInput = { ...fakeInput(), scope }
  const { ctx, calls } = makeAdapter({
    execute: async (raw) => {
      if (raw.command.name === 'collaboration.input.bind') {
        return { requestId: raw.requestId, status: 'committed', receipt: fakeReceipt(raw.requestId), result: { input } }
      }
      return { requestId: raw.requestId, status: 'committed', receipt: fakeReceipt(raw.requestId), result: { nextStep: 'ok' } }
    },
    read: async (kind, payload) => {
      if (kind === 'collaboration.input') return { input }
      if (kind === 'collaboration.session') return { session: fakeSession() }
      if (kind === 'monitoring.hits') {
        const groupIds = Array.isArray(payload?.groupIds) ? payload.groupIds : []
        const rows = groupIds.includes('group-a')
          ? [{ subjectKind: 'group', subjectId: 'group-a', groupId: 'group-a', name: '银行组' }]
          : []
        return {
          date: '2026-09-30',
          dates: ['2026-09-30'],
          hits: rows,
          total: rows.length,
          offset: 0,
          limit: 50,
          totals: { subjects: rows.length, rules: [] },
          emptyReason: null,
          nextStep: '',
        }
      }
      return {}
    },
  })
  const agent = fakeAgent('session-1')
  await enterWithDelegation(ctx, agent)
  const monitor = ctx.tools.find((tool) => tool.name === 'dailyscreen_monitor')!

  const out = await monitor.execute({ action: 'hits' }, { callId: 'mon-group-hits', agent }) as {
    total: number
    scope: { securityIds: string[]; groupIds: string[] }
  }
  assert.equal(out.total, 1)
  assert.deepEqual(out.scope, { securityIds: ['600000.SH'], groupIds: ['group-a'] })
  const hitsRead = calls.find((call) => call.kind === 'monitoring.hits')
  assert.deepEqual(hitsRead?.input?.groupIds, ['group-a'], '观察组作为 groupIds 交给 Core，不靠 Host 后置过滤')

  const foreignGroup = await monitor.execute(
    { action: 'hits', groupId: 'group-b' },
    { callId: 'mon-group-foreign', agent },
  ) as { error: { code: string } }
  assert.equal(foreignGroup.error.code, 'out-of-scope')
})

test('无证券的监控规则委派：hits 为空且不读取全天命中（规则/状态全局可读）', async () => {
  const monitoringScope: CollaborationScope = {
    kind: 'monitoring',
    label: '监控规则',
    securities: [],
    filters: null,
  }
  const input: CollaborationInput = { ...fakeInput(), scope: monitoringScope, reference: null }
  const { ctx, calls } = makeAdapter({
    execute: async (raw) => {
      if (raw.command.name === 'collaboration.input.bind') {
        return { requestId: raw.requestId, status: 'committed', receipt: fakeReceipt(raw.requestId), result: { input } }
      }
      return { requestId: raw.requestId, status: 'committed', receipt: fakeReceipt(raw.requestId), result: { nextStep: 'ok' } }
    },
    read: async (kind) => {
      if (kind === 'collaboration.input') return { input }
      if (kind === 'collaboration.session') return { session: fakeSession() }
      if (kind === 'monitoring.rules') return { rules: [{ ruleKey: 'R1' }], nextStep: '' }
      if (kind === 'monitoring.status') return { latestEvaluatedDate: '2026-09-30' }
      return {}
    },
  })
  const agent = fakeAgent('session-1')
  await enterWithDelegation(ctx, agent)
  const monitor = ctx.tools.find((tool) => tool.name === 'dailyscreen_monitor')!

  const out = await monitor.execute({ action: 'hits' }, { callId: 'mon-plain-hits', agent }) as {
    hits: unknown[]
    total: number
    nextStep: string
  }
  assert.deepEqual(out.hits, [], '没有固定证券时不泄露全天命中')
  assert.equal(out.total, 0)
  assert.match(out.nextStep, /规则管理范围/)
  assert.equal(
    calls.some((call) => call.kind === 'monitoring.hits'),
    false,
    '没有证券范围时不向 Core 读全天提示',
  )

  const rules = await monitor.execute({ action: 'rules' }, { callId: 'mon-plain-rules', agent }) as {
    rules: unknown[]
  }
  assert.equal(rules.rules.length, 1, '规则读取不受证券范围限制')

  const denied = await monitor.execute(
    { action: 'hit', date: '2026-09-30', subjectKind: 'security', subjectId: '600000.SH' },
    { callId: 'mon-plain-hit', agent },
  ) as { error: { code: string } }
  assert.equal(denied.error.code, 'out-of-scope')
})

test('仅页面引用也能读监控固定结果：status/rules 无需委派，hit/hits 用引用评估条件', async () => {
  const contextCore = makeRefCore({ reference: (refId) => monitoringPageReference(refId) })
  const contextRead = contextCore.read!
  const { ctx, calls } = makeAdapter({
    execute: contextCore.execute,
    read: async (kind, input) => {
      if (kind === 'collaboration.context') return await contextRead(kind, input)
      if (kind === 'monitoring.status') return { latestEvaluatedDate: '2026-09-30', rules: [] }
      if (kind === 'monitoring.rules') return { rules: [{ ruleKey: 'R1' }], nextStep: '读到了规则' }
      if (kind === 'monitoring.hit') {
        return {
          targetDate: '2026-09-30',
          subjectKind: 'security',
          subjectId: '600000.SH',
          name: '贵州茅台',
          fixed: true,
          evidence: [{ resultId: 'monresult-1', evaluationId: 'moneval-1', ruleKey: 'R1' }],
        }
      }
      if (kind === 'monitoring.hits') {
        const evaluationIds = Array.isArray(input?.evaluationIds) ? input.evaluationIds as string[] : []
        const matched = evaluationIds.includes('moneval-1')
        return {
          date: '2026-09-30',
          dates: ['2026-09-30'],
          hits: matched ? [{ securityId: '600000.SH', name: '贵州茅台' }] : [],
          total: matched ? 1 : 0,
          offset: 0,
          limit: 50,
          totals: {
            subjects: matched ? 1 : 0,
            rules: [{ ruleKey: 'R1', ruleVersion: 1, evaluated: 1, matched: 1, insufficient: 0, unknown: 0 }],
          },
          emptyReason: null,
          nextStep: '按固定结果读回',
        }
      }
      return {}
    },
  })
  const agent = fakeAgent('session-1')
  await enterWithReference(ctx, agent, 'message-monitor-ref', [CONTEXT_REF])
  const monitor = ctx.tools.find((tool) => tool.name === 'dailyscreen_monitor')!

  // status/rules 是全局只读事实：没有页面引用、也没有交付输入的会话也能读。
  const stranger = fakeAgent('session-no-input')
  const status = await monitor.execute(
    { action: 'status' },
    { callId: 'mon-status-ref', agent: stranger },
  ) as Record<string, unknown>
  assert.equal(status.latestEvaluatedDate, '2026-09-30')
  assert.equal(calls.some((call) => call.kind === 'monitoring.status'), true)
  const rules = await monitor.execute(
    { action: 'rules' },
    { callId: 'mon-rules-ref', agent: stranger },
  ) as { rules: unknown[] }
  assert.equal(rules.rules.length, 1)

  const hit = await monitor.execute(
    { action: 'hit' },
    { callId: 'mon-hit-ref', agent },
  ) as Record<string, unknown>
  assert.equal(hit.fixed, true, '固定读回保留 Core 的 fixed')
  assert.equal(hit.contextRef, CONTEXT_REF)
  const hitCall = calls.find((call) => call.kind === 'monitoring.hit')
  assert.deepEqual(hitCall?.input, {
    date: '2026-09-30',
    subjectKind: 'security',
    subjectId: '600000.SH',
    evaluationIds: ['moneval-1', 'moneval-2'],
  })

  const mismatch = await monitor.execute(
    { action: 'hit', date: '2026-09-29' },
    { callId: 'mon-hit-date', agent },
  ) as { error: { code: string } }
  assert.equal(mismatch.error.code, 'invalid-input', '显式日期必须与引用固定的评估日一致')

  const hits = await monitor.execute(
    { action: 'hits' },
    { callId: 'mon-hits-ref', agent },
  ) as Record<string, unknown>
  assert.equal(hits.total, 1)
  assert.equal(hits.fixed, true)
  const hitsCall = [...calls].reverse().find((call) => call.kind === 'monitoring.hits')
  assert.deepEqual(hitsCall?.input, {
    date: '2026-09-30',
    evaluationIds: ['moneval-1', 'moneval-2'],
    securityIds: ['600000.SH'],
    groupIds: [],
    limit: 50,
  })

  // 规则调整与按需运行仍要求本次输入被单独授予监控范围。
  const runDenied = await monitor.execute(
    { action: 'run' },
    { callId: 'mon-run-denied', agent: stranger },
  ) as { error: { code: string } }
  assert.equal(runDenied.error.code, 'input-missing')
  const ruleDenied = await monitor.execute(
    { action: 'rule.update', ruleKey: 'R1', expectedVersion: 1 },
    { callId: 'mon-rule-denied', agent: stranger },
  ) as { error: { code: string } }
  assert.equal(ruleDenied.error.code, 'input-missing')
  assert.equal(calls.some((call) => call.command?.name === 'monitoring.rule.update'), false)
})

test('多条引用未指定 contextRef 时要求选择；组引用按 groupIds 读提示', async () => {
  const contextCore = makeRefCore({
    reference: (refId) => refId === CONTEXT_REF_2
      ? monitoringPageReference(refId, {
          object: { kind: 'observation-group', id: 'group-a', code: null, name: '银行组' },
          conditions: { groupId: 'group-a' },
        })
      : monitoringPageReference(refId),
  })
  const contextRead = contextCore.read!
  const { ctx, calls } = makeAdapter({
    execute: contextCore.execute,
    read: async (kind, input) => {
      if (kind === 'collaboration.context') return await contextRead(kind, input)
      if (kind === 'monitoring.hits') {
        return {
          date: '2026-09-30',
          dates: ['2026-09-30'],
          hits: [{ subjectKind: 'group', subjectId: 'group-a', groupId: 'group-a', name: '银行组' }],
          total: 1,
          offset: 0,
          limit: 50,
          totals: { subjects: 1, rules: [] },
          emptyReason: null,
          nextStep: '',
        }
      }
      return {}
    },
  })
  const agent = fakeAgent('session-1')
  await enterWithReference(ctx, agent, 'message-multi-monitor', [CONTEXT_REF, CONTEXT_REF_2])
  const monitor = ctx.tools.find((tool) => tool.name === 'dailyscreen_monitor')!

  const ambiguous = await monitor.execute(
    { action: 'hits' },
    { callId: 'mon-hits-multi', agent },
  ) as { error: { code: string; message: string } }
  assert.equal(ambiguous.error.code, 'invalid-input')
  assert.match(ambiguous.error.message, /多条引用/)

  const picked = await monitor.execute(
    { action: 'hits', contextRef: CONTEXT_REF_2 },
    { callId: 'mon-hits-group', agent },
  ) as { total: number }
  assert.equal(picked.total, 1)
  const call = calls.find((entry) => entry.kind === 'monitoring.hits')
  assert.deepEqual(call?.input, {
    date: '2026-09-30',
    evaluationIds: ['moneval-1', 'moneval-2'],
    securityIds: [],
    groupIds: ['group-a'],
    limit: 50,
  })
})

test('回执读取需要固定输入依据：无输入、跨会话、同会话另一输入都被拒绝', async () => {
  let receiptActor = 'session-1'
  let writes: Array<Record<string, unknown>> = []
  const { ctx } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.input.bind') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { input: fakeInput() } }
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: {} }
    },
    read: async (kind) => {
      if (kind === 'collaboration.input') return { input: fakeInput() }
      if (kind === 'collaboration.session') return { session: fakeSession(), writes }
      return {}
    },
    receipt: async (requestId) => ({
      receipt: { ...fakeReceipt(requestId), actorId: receiptActor },
      result: { requestId, ok: true },
    }),
  })
  const read = ctx.tools.find((tool) => tool.name === 'dailyscreen_read')!

  // 没有活动输入（没有 dsi_ 委派）：不能凭任意 requestId 探测。
  const plainAgent = fakeAgent('session-plain')
  const noInput = await read.execute(
    { kind: 'receipt', requestId: 'receipt-1' },
    { callId: 'r-noinput', agent: plainAgent },
  ) as { error: { code: string } }
  assert.equal(noInput.error.code, 'input-missing')

  const agent = fakeAgent('session-1')
  await enterWithDelegation(ctx, agent)

  receiptActor = 'session-other'
  const crossSession = await read.execute(
    { kind: 'receipt', requestId: 'receipt-other' },
    { callId: 'r-cross', agent },
  ) as { error: { code: string } }
  assert.equal(crossSession.error.code, 'out-of-scope', '不能读另一个会话的回执')

  receiptActor = 'session-1'
  writes = [{ requestId: 'receipt-2', sessionId: 'session-1', inputId: 'input-2' }]
  const otherInput = await read.execute(
    { kind: 'receipt', requestId: 'receipt-2' },
    { callId: 'r-other-input', agent },
  ) as { error: { code: string } }
  assert.equal(otherInput.error.code, 'out-of-scope', '同一会话的另一条输入不在本次依据内')

  writes = [{ requestId: 'receipt-3', sessionId: 'session-1', inputId: 'input-1' }]
  const mine = await read.execute(
    { kind: 'receipt', requestId: 'receipt-3' },
    { callId: 'r-mine', agent },
  ) as Record<string, unknown>
  assert.equal(mine.requestId, 'receipt-3')
  assert.deepEqual(mine.result, { requestId: 'receipt-3', ok: true })
})

test('普通消息不继承上一轮委派的授权；工具循环的空 messages 步骤保留授权', async () => {
  const { ctx } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.input.bind') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { input: fakeInput() } }
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: {} }
    },
    read: async (kind) => (kind === 'collaboration.input' ? { input: fakeInput() } : {}),
  })
  const agent = fakeAgent('session-1')
  const tokenMessage = textMessage('message-token', TOKEN)
  ctx.emit('agent/inbox/inserted', { agent, message: tokenMessage })
  const preStep = (messages: unknown[]) => Promise.resolve(ctx.emit('agent/pre-step', {
    agent, messages, turn: 1, step: 1, signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages })))

  await preStep([tokenMessage])
  const read = ctx.tools.find((tool) => tool.name === 'dailyscreen_read')!
  const first = await read.execute({ kind: 'scope' }, { callId: 'c1', agent }) as Record<string, unknown>
  assert.equal(first.inputId, 'input-1')

  // 同一 turn 的后续 step（工具循环）messages 为空：不能误清授权。
  await preStep([])
  const second = await read.execute({ kind: 'scope' }, { callId: 'c2', agent }) as Record<string, unknown>
  assert.equal(second.inputId, 'input-1')

  // 新的普通消息（没有 dsi_ 标记）：这条输入没有固定依据，旧授权必须失效。
  const plain = { id: 'message-plain', role: 'user', content: [{ type: 'text', text: '普通聊天' }], source: 'user' }
  await preStep([plain])
  const denied = await read.execute({ kind: 'scope' }, { callId: 'c3', agent }) as { error: { code: string } }
  assert.equal(denied.error.code, 'input-missing')

  const decide = ctx.tools.find((tool) => tool.name === 'dailyscreen_decide')!
  const writeDenied = await decide.execute(
    { action: 'later', items: [{ candidateId: '600000.SH', expectedRevision: 1 }] },
    { callId: 'c4', agent },
  ) as { error: { code: string } }
  assert.equal(writeDenied.error.code, 'input-missing')
})

test('cleanup 读 cleanup-pool（传 importDate）并让 begin objects 与池一致', async () => {
  const filteredInput: CollaborationInput = {
    ...fakeInput(),
    scope: {
      ...SCOPE,
      securities: [
        ...SCOPE.securities,
        { securityId: '600001.SH', code: '600001', name: '示例证券' },
      ],
      filters: { importDate: '2026-11-19' },
    },
  }
  const { ctx, calls } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.input.bind') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { input: filteredInput } }
      }
      if (input.command.name === 'collaboration.write.begin') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { write: {} } }
      }
      if (input.command.name === 'candidate.cleanup') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { cleared: 2 } }
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: {} }
    },
    read: async (kind) => {
      if (kind === 'collaboration.input') return { input: filteredInput }
      if (kind === 'candidate.cleanup-pool') {
        return {
          items: [
            { candidateId: '600000.SH', securityId: '600000.SH' },
            { candidateId: '600001.SH', securityId: '600001.SH' },
          ],
          total: 2,
          truncated: false,
          importDate: '2026-11-19',
        }
      }
      return {}
    },
  })
  const agent = fakeAgent('session-1')
  await enterWithDelegation(ctx, agent, 'message-token')

  const decide = ctx.tools.find((tool) => tool.name === 'dailyscreen_decide')!
  const result = await decide.execute(
    { action: 'cleanup', requestId: 'cleanup-1' },
    { callId: 'call-cleanup', agent },
  ) as Record<string, unknown>
  assert.equal(result.status, 'committed')
  const poolRead = calls.find((call) => call.kind === 'candidate.cleanup-pool')
  assert.ok(poolRead !== undefined, '必须读 Core 的清理池而不是全局队列')
  assert.deepEqual(poolRead.input, { importDate: '2026-11-19' }, '按交付范围固定的导入日取池')
  assert.equal(calls.some((call) => call.kind === 'candidate.queue'), false)
  const sequence = calls
    .filter((call) => call.method === 'execute')
    .map((call) => call.command?.name)
    .filter((name) => name !== 'collaboration.input.bind')
  assert.deepEqual(sequence, ['collaboration.write.begin', 'candidate.cleanup', 'collaboration.write.settle'])
  const begin = calls.find((call) => call.command?.name === 'collaboration.write.begin')
  assert.deepEqual(begin?.command?.input?.objects, [
    { kind: 'candidate', id: '600000.SH' },
    { kind: 'candidate', id: '600001.SH' },
  ], 'begin 的对象与池完全一致')
  const cleanup = calls.find((call) => call.command?.name === 'candidate.cleanup')
  assert.equal(cleanup?.command?.input?.importDate, '2026-11-19')
})

test('cleanup 遇到多日范围、范围外对象、超过 500 只或截断时拒绝，且不执行命令', async () => {
  const makeCleanupAdapter = (pool: Record<string, unknown>, input: CollaborationInput = fakeInput()) => makeAdapter({
    execute: async (commandInput) => {
      if (commandInput.command.name === 'collaboration.input.bind') {
        return { requestId: commandInput.requestId, status: 'committed', receipt: fakeReceipt(commandInput.requestId), result: { input } }
      }
      return { requestId: commandInput.requestId, status: 'committed', receipt: fakeReceipt(commandInput.requestId), result: {} }
    },
    read: async (kind) => {
      if (kind === 'collaboration.input') return { input }
      if (kind === 'candidate.cleanup-pool') return pool
      return {}
    },
  })

  const outside = makeCleanupAdapter({
    items: [{ candidateId: '000001.SZ', securityId: '000001.SZ' }],
    total: 1,
    truncated: false,
  })
  const agent = fakeAgent('session-1')
  await enterWithDelegation(outside.ctx, agent, 'message-token')
  const decide = outside.ctx.tools.find((tool) => tool.name === 'dailyscreen_decide')!
  const denied = await decide.execute({ action: 'cleanup' }, { callId: 'c-out', agent }) as { error: { code: string } }
  assert.equal(denied.error.code, 'out-of-scope')
  assert.equal(outside.calls.some((call) => call.command?.name === 'candidate.cleanup'), false)

  const tooMany = makeCleanupAdapter({
    items: [{ candidateId: '600000.SH', securityId: '600000.SH' }],
    total: 501,
    truncated: false,
  })
  const agent2 = fakeAgent('session-1')
  await enterWithDelegation(tooMany.ctx, agent2, 'message-token')
  const decide2 = tooMany.ctx.tools.find((tool) => tool.name === 'dailyscreen_decide')!
  const bulk = await decide2.execute({ action: 'cleanup' }, { callId: 'c-many', agent: agent2 }) as { error: { code: string; message: string } }
  assert.equal(bulk.error.code, 'out-of-scope')
  assert.match(bulk.error.message, /500/)

  const truncated = makeCleanupAdapter({
    items: [{ candidateId: '600000.SH', securityId: '600000.SH' }],
    total: 1,
    truncated: true,
  })
  const agent3 = fakeAgent('session-1')
  await enterWithDelegation(truncated.ctx, agent3, 'message-token')
  const decide3 = truncated.ctx.tools.find((tool) => tool.name === 'dailyscreen_decide')!
  const cut = await decide3.execute({ action: 'cleanup' }, { callId: 'c-cut', agent: agent3 }) as { error: { code: string } }
  assert.equal(cut.error.code, 'out-of-scope', '池被截断时不能证明全部在范围内')
  assert.equal(truncated.calls.some((call) => call.command?.name === 'candidate.cleanup'), false)

  const range = makeCleanupAdapter({}, {
    ...fakeInput(),
    scope: { ...SCOPE, filters: { importDate: '2026-11-19', importDateEnd: '2026-11-22' } },
  })
  const agent4 = fakeAgent('session-1')
  await enterWithDelegation(range.ctx, agent4, 'message-token')
  const decide4 = range.ctx.tools.find((tool) => tool.name === 'dailyscreen_decide')!
  const limited = await decide4.execute({ action: 'cleanup' }, { callId: 'c-range', agent: agent4 }) as { error: { code: string; message: string } }
  assert.equal(limited.error.code, 'out-of-scope')
  assert.match(limited.error.message, /多日区间/)
  assert.equal(range.calls.some((call) => call.kind === 'candidate.cleanup-pool' || call.command?.name === 'candidate.cleanup'), false)
})

test('hold/resume 响应带出原生控制结果与原因', async () => {
  const { adapter } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.hold') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { session: fakeSession('held') } }
      }
      if (input.command.name === 'collaboration.resume') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { session: fakeSession('released') } }
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: {} }
    },
  })
  const held = await adapter.hold({ sessionId: 'session-1', reason: '用户挂起' })
  assert.equal(held.session.hold.state, 'held')
  assert.equal(held.native?.held, false)
  assert.match(held.native?.reason ?? '', /没有运行中的 Agent/)

  const resumed = await adapter.resume({ sessionId: 'session-1' })
  assert.equal(resumed.session.hold.state, 'released')
  assert.equal(resumed.native?.held, false)

  // 没有占位可释放时（例如重启后还没恢复）也算意图完成，留待领取时正常继续。
  const fresh = makeAdapter({
    execute: async (input) => ({
      requestId: input.requestId,
      status: 'committed',
      receipt: fakeReceipt(input.requestId),
      result: { session: fakeSession('released') },
    }),
  })
  const noop = await fresh.adapter.resume({ sessionId: 'session-1' })
  assert.equal(noop.native?.held, false)
  assert.equal(noop.native?.applied, true)
})

test('显式继续冷会话用原生占位唤醒，并在释放前移除空信号', async () => {
  const { adapter, ctx } = makeAdapter({
    execute: async (input) => ({
      requestId: input.requestId, status: 'committed',
      receipt: fakeReceipt(input.requestId), result: { session: fakeSession('released') },
    }),
  })
  const original = textMessage('queued-original', TOKEN)
  const pending = [original] as Array<{ id: string }>
  const events: string[] = []
  const agent: CollaborationAgent = {
    ...fakeAgent('session-1'),
    inbox: {
      nextStep: [],
      nextTurn: pending,
      remove(id) {
        events.push('remove')
        const index = pending.findIndex(message => message.id === id)
        if (index < 0) return false
        pending.splice(index, 1)
        return true
      },
    },
    send(message, boundary, wake) {
      assert.equal(boundary, 'next-step')
      assert.equal(wake, true)
      assert.equal(message.content.length, 0)
      events.push('wake')
      pending.push(message)
    },
    async runMaintenance(task) {
      events.push('occupy')
      const result = await task(new AbortController().signal)
      events.push('release')
      return result
    },
  }
  const get = ctx.get.bind(ctx)
  ctx.get = name => name === 'sessionController' ? {
    async resolveAgent(id: string) {
      assert.equal(id, agent.id)
      return { agent }
    },
  } : get(name)
  const result = await adapter.resume({ sessionId: agent.id })
  assert.deepEqual(result.native, { held: false, applied: true })
  assert.deepEqual(events, ['occupy', 'wake', 'remove', 'release'])
  assert.deepEqual(pending, [original])
})

test('废弃的唤醒空信号不进入模型输入', async () => {
  const { ctx } = makeAdapter()
  const agent = fakeAgent('session-1')
  const signal = { id: 'old-resume-signal', content: [], source: { kind: 'dailyscreen-resume' } }
  const ordinary = { id: 'real-input', content: [{ type: 'text', text: '继续检查' }] }
  const next = async () => ({ kind: 'enter', messages: [signal, ordinary] })
  const mixed = await ctx.emit('agent/pre-step', { agent, messages: [signal, ordinary] }, next)
  assert.deepEqual(mixed, { kind: 'enter', messages: [ordinary] })
  assert.deepEqual(await ctx.emit('agent/pre-step', { agent, messages: [signal] }, next), { kind: 'reject' })
})

// --- 冲突 ---------------------------------------------------------------

test('choose(human) 上原生挂起；在途未结算时 commit 返回 agent-still-writing，结算后可收尾', async () => {
  const commandGate = deferred()
  const conflict = {
    conflictId: 'conflict-1',
    objectKind: 'candidate',
    objectId: '600000.SH',
    objects: [{ kind: 'candidate', id: '600000.SH' }],
    agentWrites: [
      { requestId: 'request-9', sessionId: 'session-1', inputId: 'input-1', toolCallId: 'call-9' },
    ],
    agentSessionId: 'session-1',
    agentWriteRequestId: 'request-9',
    agentInputId: 'input-1',
    agentToolCallId: 'call-9',
    humanRequestId: 'human-1',
    humanCommand: 'candidate.act',
    humanSummary: '人工把 600000.SH 标为稍后处理',
    state: 'pending',
    createdAt: '2026-11-20T00:02:00.000Z',
    decidedAt: null,
    note: null,
  }
  const { adapter, ctx, handlers } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.input.bind') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { input: fakeInput() } }
      }
      if (input.command.name === 'candidate.act') {
        await commandGate.promise
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { ok: true } }
      }
      if (input.command.name === 'collaboration.conflict.choose') {
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: {
            conflict: { ...conflict, state: 'awaiting-agent' },
            inflight: [{ requestId: 'request-9', state: 'inflight' }],
            session: fakeSession('held'),
          },
        }
      }
      if (input.command.name === 'collaboration.conflict.commit') {
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: {
            conflict: { ...conflict, state: 'human-wins', decidedAt: '2026-11-20T00:03:00.000Z' },
            session: fakeSession('held'),
            receipt: { requestId: 'human-1', status: 'committed', receipt: {}, result: {} },
          },
        }
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: {} }
    },
    read: async (kind) => (kind === 'collaboration.input' ? { input: fakeInput() } : {}),
  })
  const agent = fakeAgent('session-1')
  ctx.emit('agent/created', { agent })
  ctx.emit('agent/inbox/inserted', { agent, message: textMessage('message-1', TOKEN) })
  await Promise.resolve(ctx.emit('agent/pre-step', {
    agent,
    messages: [textMessage('message-1', TOKEN)],
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [] })))

  const choose = await adapter.conflict({ action: 'choose', conflictId: 'conflict-1', choice: 'human' })
  assert.equal(choose.conflict.state, 'awaiting-agent')
  assert.equal(choose.session?.hold.state, 'held')
  assert.deepEqual(choose.sessions?.map((item) => item.sessionId), ['session-1'], '旧 Core 只给 session 时回退成一条')
  await tick()
  assert.equal(agent.calls.includes('runMaintenance'), true, '人工优先应立即把会话原生挂起')

  // 开始一次同 requestId 的 Agent 写入：命令停在在途状态。
  const decide = ctx.tools.find((tool) => tool.name === 'dailyscreen_decide')!
  const inFlight = decide.execute(
    { action: 'later', items: [{ candidateId: '600000.SH', expectedRevision: 3 }], requestId: 'request-9' },
    { callId: 'call-9', agent },
  )
  await tick()
  await assert.rejects(
    adapter.conflict({ action: 'commit', conflictId: 'conflict-1' }),
    (error: unknown) => (error as { code?: string }).code === 'agent-still-writing',
  )
  commandGate.resolve()
  await inFlight
  const committed = await adapter.conflict({ action: 'commit', conflictId: 'conflict-1' })
  assert.equal(committed.conflict.state, 'human-wins')
  assert.ok(committed.receipt !== undefined)
  void handlers
})

test('choose(human) 返回多条 held 会话时，两个 live agent 都上原生挂起', async () => {
  const conflict = {
    conflictId: 'conflict-multi',
    objectKind: 'candidate',
    objectId: '600000.SH',
    objects: [
      { kind: 'candidate', id: '600000.SH' },
      { kind: 'candidate', id: '600001.SH' },
    ],
    agentWrites: [
      { requestId: 'request-a', sessionId: 'session-1', inputId: 'input-1', toolCallId: 'call-a' },
      { requestId: 'request-b', sessionId: 'session-2', inputId: 'input-2', toolCallId: 'call-b' },
    ],
    agentSessionId: 'session-1',
    agentWriteRequestId: 'request-a',
    agentInputId: 'input-1',
    agentToolCallId: 'call-a',
    humanRequestId: 'human-1',
    humanCommand: 'candidate.act',
    humanSummary: '人工批量改状态',
    state: 'pending',
    createdAt: '2026-11-20T00:02:00.000Z',
    decidedAt: null,
    note: null,
  }
  const { adapter, ctx } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.conflict.choose') {
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: {
            conflict: { ...conflict, state: 'awaiting-agent' },
            inflight: [],
            sessions: [fakeSession('held', 'session-1'), fakeSession('held', 'session-2')],
          },
        }
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: {} }
    },
    read: async () => ({}),
  })
  const agentA = fakeAgent('session-1', { status: 'running' })
  const agentB = fakeAgent('session-2', { status: 'running' })
  ctx.emit('agent/created', { agent: agentA })
  ctx.emit('agent/created', { agent: agentB })

  const choose = await adapter.conflict({ action: 'choose', conflictId: 'conflict-multi', choice: 'human' })
  await tick()
  assert.deepEqual(choose.sessions?.map((item) => item.sessionId), ['session-1', 'session-2'])
  assert.deepEqual(choose.nativeHolds, {
    'session-1': { held: true, applied: true },
    'session-2': { held: true, applied: true },
  })
  assert.equal(choose.session?.sessionId, 'session-1')
  assert.equal(agentA.calls.includes('runMaintenance'), true, '第一条会话要挂起')
  assert.equal(agentB.calls.includes('runMaintenance'), true, '第二条相关会话也必须挂起')
})

test('commit 的本地在途检查覆盖 conflict.agentWrites 的第二条写入', async () => {
  const commandGate = deferred()
  const conflict = {
    conflictId: 'conflict-two-writes',
    objectKind: 'candidate',
    objectId: '600000.SH',
    objects: [{ kind: 'candidate', id: '600000.SH' }],
    agentWrites: [
      { requestId: 'request-a', sessionId: 'session-1', inputId: 'input-1', toolCallId: 'call-a' },
      { requestId: 'request-b', sessionId: 'session-1', inputId: 'input-1', toolCallId: 'call-b' },
    ],
    agentSessionId: 'session-1',
    agentWriteRequestId: 'request-a',
    agentInputId: 'input-1',
    agentToolCallId: 'call-a',
    humanRequestId: 'human-1',
    humanCommand: 'candidate.act',
    humanSummary: '人工改状态',
    state: 'pending',
    createdAt: '2026-11-20T00:02:00.000Z',
    decidedAt: null,
    note: null,
  }
  const { adapter, ctx } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.input.bind') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { input: fakeInput() } }
      }
      if (input.command.name === 'collaboration.conflict.choose') {
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: {
            conflict: { ...conflict, state: 'awaiting-agent' },
            inflight: [{ requestId: 'request-b', state: 'inflight' }],
            session: fakeSession('held'),
          },
        }
      }
      if (input.command.name === 'candidate.act') {
        await commandGate.promise
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { ok: true } }
      }
      if (input.command.name === 'collaboration.conflict.commit') {
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: {
            conflict: { ...conflict, state: 'human-wins' },
            session: fakeSession('held'),
            receipt: { requestId: 'human-1', status: 'committed', receipt: {}, result: {} },
          },
        }
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: {} }
    },
    read: async (kind) => (kind === 'collaboration.input' ? { input: fakeInput() } : {}),
  })
  const agent = fakeAgent('session-1')
  ctx.emit('agent/created', { agent })
  await enterWithDelegation(ctx, agent)
  await adapter.conflict({ action: 'choose', conflictId: 'conflict-two-writes', choice: 'human' })

  const decide = ctx.tools.find((tool) => tool.name === 'dailyscreen_decide')!
  const inFlight = decide.execute(
    { action: 'later', items: [{ candidateId: '600000.SH', expectedRevision: 3 }], requestId: 'request-b' },
    { callId: 'call-b', agent },
  )
  await tick()
  await assert.rejects(
    adapter.conflict({ action: 'commit', conflictId: 'conflict-two-writes' }),
    (error: unknown) => (error as { code?: string }).code === 'agent-still-writing',
    '第二条在途写入没结算前不能收尾',
  )
  commandGate.resolve()
  await inFlight
  const committed = await adapter.conflict({ action: 'commit', conflictId: 'conflict-two-writes' })
  assert.equal(committed.conflict.state, 'human-wins')
})

// --- 子代理 -------------------------------------------------------------

test('子代理登记后继承父范围，写入使用父输入核对范围', async () => {
  const parentInput = fakeInput('input-parent', 'parent-1')
  const { adapter, ctx, calls } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.deliver') {
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: { delivery: fakeDelivery(), session: fakeSession('none', 'parent-1') },
        }
      }
      if (input.command.name === 'collaboration.child.register') {
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: {
            session: { ...fakeSession('none', 'child-1'), parentSessionId: 'parent-1' },
            parentSessionId: 'parent-1',
            parentInputId: 'input-parent',
          },
        }
      }
      if (input.command.name === 'collaboration.write.begin') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { write: {} } }
      }
      if (input.command.name === 'observation.observe') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { ok: true } }
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: {} }
    },
    read: async (kind) => {
      if (kind === 'collaboration.input') return { input: parentInput }
      if (kind === 'collaboration.session') return { session: fakeSession('none', 'child-1') }
      return {}
    },
  })
  // 父会话先关联（交付）。
  await adapter.deliver({ sessionId: 'parent-1', label: '列表 1 只', scope: {
    kind: 'securities', label: '候选列表 1 只', securities: SCOPE.securities, filters: null, groupId: null,
  }, reference: { ...REFERENCE, source: 'candidate-list' } })

  ctx.emit('subagent/start', {
    runId: 'run-1',
    provider: 'native',
    parentSessionId: 'parent-1',
    id: 'child-1',
    local: true,
  })
  await tick()
  const registered = calls.find((call) => call.command?.name === 'collaboration.child.register')
  assert.ok(registered !== undefined)
  assert.deepEqual(registered.command?.input, {
    parentSessionId: 'parent-1',
    childSessionId: 'child-1',
    runId: 'run-1',
    provider: 'native',
    local: true,
  })
  assert.equal(
    Object.prototype.hasOwnProperty.call(registered.command?.input ?? {}, 'parentInputId'),
    false,
    '父还没有活动输入时 register 载荷不带 parentInputId',
  )
  const child = fakeAgent('child-1', { origin: 'subagent', parent: 'parent-1' })
  assert.equal(ctx.whens[0]!({ agent: child }), true, '已登记子会话可见')

  const decide = ctx.tools.find((tool) => tool.name === 'dailyscreen_decide')!
  const result = await decide.execute(
    { action: 'observe', items: [{ candidateId: '600000.SH', expectedRevision: 2 }], groupIds: ['group-1'], requestId: 'child-write-1' },
    { callId: 'call-child', agent: child },
  ) as Record<string, unknown>
  assert.equal(result.status, 'committed')
  const begin = calls.find((call) => call.command?.name === 'collaboration.write.begin')
  assert.ok(begin !== undefined)
  assert.equal(begin.command?.input?.inputId, 'input-parent', '子会话 begin 使用 Core 登记的父输入')
  assert.equal(begin.actor?.inputId, 'input-parent', 'Actor 带同一个真实父输入')
})

test('恢复后的子会话在原生发送直接交付后采用较窄范围', async () => {
  const parent = fakeInput('input-parent', 'parent-1')
  const child = fakeInput('input-child', 'child-1')
  const childSession = {
    ...fakeSession('none', 'child-1'), parentSessionId: 'parent-1',
    childDelegation: { parentInputId: parent.inputId, runId: 'run-1', provider: 'native', local: true },
  }
  const { adapter, ctx } = makeAdapter({
    execute: async (input) => ({
      requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId),
      result: { input: child },
    }),
    read: async (kind, input) => {
      if (kind === 'collaboration.overview') return { sessions: [childSession], writes: [], conflicts: [] }
      if (kind === 'collaboration.session') return { session: childSession }
      if (kind === 'collaboration.input') return { input: input?.inputId === parent.inputId ? parent : child }
      return {}
    },
  })
  const agent = fakeAgent('child-1', { origin: 'subagent', parent: 'parent-1' })
  await adapter.restore()
  const read = ctx.tools.find(tool => tool.name === 'dailyscreen_read')!
  const readScope = async () => await read.execute({ kind: 'scope' }, { callId: 'scope', agent }) as { inputId: string }
  assert.equal((await readScope()).inputId, parent.inputId)
  await enterWithDelegation(ctx, agent, 'child-delivered')
  assert.equal((await readScope()).inputId, child.inputId)
  await ctx.emit('agent/pre-step', { agent, messages: [] }, async () => ({ kind: 'enter' }))
  assert.equal((await readScope()).inputId, child.inputId, '同一 turn 的后续工具步骤仍采用直接交付')
})

test('未登记的子会话即便父会话已关联也拿不到 input，且工具不可见', async () => {
  const { adapter, ctx } = makeAdapter({
    execute: async (input) => ({
      requestId: input.requestId,
      status: 'committed',
      receipt: fakeReceipt(input.requestId),
      result: { delivery: fakeDelivery(), session: fakeSession() },
    }),
  })
  await adapter.deliver({ sessionId: 'session-1', label: '个股 600000 贵州茅台', scope: SCOPE, reference: REFERENCE })
  const inherited = fakeAgent('child-inherited', { origin: 'subagent', parent: 'session-1' })
  assert.equal(ctx.whens[0]!({ agent: inherited }), false, '未登记子会话不放行')
})

test('父执行 A 时 B 已入队/绑定，subagent/start 仍用 A 登记', async () => {
  const inputA = fakeInput('input-a', 'parent-1')
  const inputB = fakeInput('input-b', 'parent-1')
  const { adapter, ctx, calls } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.deliver') {
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: { delivery: fakeDelivery(), session: fakeSession('none', 'parent-1') },
        }
      }
      if (input.command.name === 'collaboration.input.bind') {
        const nativeMessageId = (input.command.input as { nativeMessageId: string }).nativeMessageId
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: { input: nativeMessageId === 'message-b' ? inputB : inputA },
        }
      }
      if (input.command.name === 'collaboration.child.register') {
        const given = (input.command.input as { parentInputId?: string }).parentInputId
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: {
            session: { ...fakeSession('none', 'child-1'), parentSessionId: 'parent-1' },
            parentInputId: given === undefined ? null : given,
          },
        }
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: {} }
    },
    read: async (kind, input) => {
      if (kind === 'collaboration.input') {
        const nativeMessageId = (input as { nativeMessageId?: string } | undefined)?.nativeMessageId
        return { input: nativeMessageId === 'message-b' ? inputB : inputA }
      }
      return {}
    },
  })
  const parent = fakeAgent('parent-1')
  await adapter.deliver({ sessionId: 'parent-1', label: '个股 600000 贵州茅台', scope: SCOPE, reference: REFERENCE })
  await enterWithDelegation(ctx, parent, 'message-a')

  // B 已入队并完成绑定，但父会话当前执行的仍是 A。
  ctx.emit('agent/inbox/inserted', { agent: parent, message: textMessage('message-b', TOKEN) })
  await tick()

  ctx.emit('subagent/start', {
    runId: 'run-a', provider: 'native', parentSessionId: 'parent-1', id: 'child-1', local: true,
  })
  await tick()
  const registered = calls.filter((call) => call.command?.name === 'collaboration.child.register').at(-1)
  assert.ok(registered !== undefined)
  assert.equal(registered.command?.input?.parentInputId, 'input-a', '登记必须用父会话正在执行的 A，而不是刚绑定的 B')
})

test('父输入绑定后补登记带真实 parentInputId', async () => {
  let coreParentInputId: string | null = null
  const registerInputs: Array<Record<string, unknown>> = []
  const { adapter, ctx, calls } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.deliver') {
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: { delivery: fakeDelivery(), session: fakeSession('none', 'parent-1') },
        }
      }
      if (input.command.name === 'collaboration.input.bind') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { input: fakeInput() } }
      }
      if (input.command.name === 'collaboration.child.register') {
        const commandInput = input.command.input as Record<string, unknown>
        registerInputs.push(commandInput)
        const given = commandInput.parentInputId
        if (typeof given === 'string' && given !== '') coreParentInputId = given
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: {
            session: { ...fakeSession('none', 'child-1'), parentSessionId: 'parent-1' },
            parentInputId: coreParentInputId,
            scope: coreParentInputId === null ? null : SCOPE,
          },
        }
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: {} }
    },
    read: async (kind) => (kind === 'collaboration.input' ? { input: fakeInput() } : {}),
  })
  await adapter.deliver({ sessionId: 'parent-1', label: '个股 600000 贵州茅台', scope: SCOPE, reference: REFERENCE })
  ctx.emit('subagent/start', {
    runId: 'run-late', provider: 'native', parentSessionId: 'parent-1', id: 'child-1', local: true,
  })
  await tick()
  assert.equal(coreParentInputId, null, '父还没有委派输入时 Core 只登记父子关系')
  assert.equal(registerInputs.at(-1)?.parentInputId, undefined)

  // 父会话原生发送委派：activeInputs 固化后补登记必须带上真实输入。
  await enterWithDelegation(ctx, fakeAgent('parent-1'), 'message-parent')
  await tick()
  assert.equal(registerInputs.at(-1)?.parentInputId, 'input-1', '补登记要带父会话真正执行的那条输入')
  assert.equal(coreParentInputId, 'input-1')
  assert.equal(calls.filter((call) => call.command?.name === 'collaboration.child.register').length, 3)
})

test('首轮工具解析等待真实子会话登记，其他会话的工具可见性不受影响', async () => {
  const registration = deferred()
  const { adapter, ctx } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.deliver') {
        return {
          requestId: input.requestId, status: 'committed',
          result: { delivery: fakeDelivery(), session: fakeSession('none', 'parent-1') },
        }
      }
      assert.equal(input.command.name, 'collaboration.child.register')
      await registration.promise
      return { requestId: input.requestId, status: 'committed', result: { parentInputId: 'input-1' } }
    },
  })
  await adapter.deliver({ sessionId: 'parent-1', label: '个股 600000 贵州茅台', scope: SCOPE, reference: REFERENCE })
  const child = fakeAgent('first-step-child', { origin: 'subagent', parent: 'parent-1' })
  ctx.emit('subagent/start', {
    runId: 'run-first-step', provider: 'native', parentSessionId: 'parent-1', id: child.id, local: true,
  })

  const when = ctx.whens[0]!
  const admitted = when({ agent: child })
  assert.ok(admitted instanceof Promise)
  assert.equal(when({ agent: fakeAgent('parent-1') }), true)
  assert.equal(when({ agent: fakeAgent('other-child', { origin: 'subagent', parent: 'parent-1' }) }), false)
  registration.resolve()
  assert.equal(await admitted, true)
})

test('子会话先登记（父尚未委派）时按只读/等待处理，父输入绑定后自动补登记', async () => {
  let parentInputId: string | null = null
  let registerCalls = 0
  const { adapter, ctx, calls } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.deliver') {
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: { delivery: fakeDelivery(), session: fakeSession('none', 'parent-1') },
        }
      }
      if (input.command.name === 'collaboration.input.bind') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { input: fakeInput() } }
      }
      if (input.command.name === 'collaboration.child.register') {
        registerCalls += 1
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: {
            session: { ...fakeSession('none', 'child-40'), parentSessionId: 'parent-1' },
            parentInputId,
            scope: parentInputId === null ? null : SCOPE,
          },
        }
      }
      if (input.command.name === 'collaboration.write.begin') {
        return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { write: {} } }
      }
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: { ok: true } }
    },
    read: async (kind) => (kind === 'collaboration.input' ? { input: fakeInput() } : {}),
  })
  await adapter.deliver({ sessionId: 'parent-1', label: '个股 600000 贵州茅台', scope: SCOPE, reference: REFERENCE })
  ctx.emit('subagent/start', {
    runId: 'run-40', provider: 'native', parentSessionId: 'parent-1', id: 'child-40', local: true,
  })
  await tick()
  assert.equal(registerCalls, 1)
  assert.equal(parentInputId, null)

  const child = fakeAgent('child-40', { origin: 'subagent', parent: 'parent-1' })
  assert.equal(ctx.whens[0]!({ agent: child }), true, '已登记子会话可见')
  const decide = ctx.tools.find((tool) => tool.name === 'dailyscreen_decide')!
  const early = await decide.execute(
    { action: 'later', items: [{ candidateId: '600000.SH', expectedRevision: 1 }] },
    { callId: 'child-early', agent: child },
  ) as { error: { code: string } }
  assert.equal(early.error.code, 'input-not-ready', '父还没有委派输入时只能等待')

  // 父会话原生发送委派：绑定成功后 Host 自动补登记，子会话拿到固定 parentInputId。
  parentInputId = 'input-1'
  const parent = fakeAgent('parent-1')
  const message = textMessage('parent-msg', TOKEN)
  ctx.emit('agent/inbox/inserted', { agent: parent, message })
  await Promise.resolve(ctx.emit('agent/pre-step', {
    agent: parent, messages: [message], turn: 1, step: 1, signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [message] })))
  await tick()
  assert.equal(registerCalls, 2, '父输入绑定后补一次 child.register')

  const write = await decide.execute(
    { action: 'later', items: [{ candidateId: '600000.SH', expectedRevision: 1 }], requestId: 'child-after' },
    { callId: 'child-after', agent: child },
  ) as Record<string, unknown>
  assert.equal(write.status, 'committed')
  const begin = calls.filter((call) => call.command?.name === 'collaboration.write.begin').at(-1)
  assert.equal(begin?.command?.input?.inputId, 'input-1')
})

test('协作 Skill 只注册给已关联会话或已登记子会话，未登记继承历史的子代理不注册', async () => {
  function fakeSkills() {
    const names: string[] = []
    return {
      names,
      service: {
        register(skill: { name: string }) {
          names.push(skill.name)
          return () => {}
        },
      },
    }
  }
  const parentSkills = fakeSkills()
  const registeredSkills = fakeSkills()
  const strangerSkills = fakeSkills()
  const { adapter, ctx } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.child.register') {
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: {
            session: { ...fakeSession('none', 'child-registered'), parentSessionId: 'parent-1' },
            parentInputId: 'input-parent',
            scope: SCOPE,
          },
        }
      }
      return {
        requestId: input.requestId,
        status: 'committed',
        receipt: fakeReceipt(input.requestId),
        result: { delivery: fakeDelivery(), session: fakeSession('none', 'parent-1') },
      }
    },
  })

  const parent = fakeAgent('parent-1')
  ;(parent as unknown as { ctx: unknown }).ctx = { skills: parentSkills.service }
  ctx.emit('agent/created', { agent: parent })
  await adapter.deliver({ sessionId: 'parent-1', label: '个股 600000 贵州茅台', scope: SCOPE, reference: REFERENCE })
  await tick()
  assert.deepEqual(parentSkills.names, ['dailyscreen-collaboration', 'dailyscreen-method-range-review'], '已关联会话注册 Skill')

  ctx.emit('subagent/start', {
    runId: 'run-skill', provider: 'native', parentSessionId: 'parent-1', id: 'child-registered', local: true,
  })
  await tick()
  const registeredChild = fakeAgent('child-registered', { origin: 'subagent', parent: 'parent-1' })
  ;(registeredChild as unknown as { ctx: unknown }).ctx = { skills: registeredSkills.service }
  ctx.emit('agent/created', { agent: registeredChild })
  await tick()
  assert.deepEqual(registeredSkills.names, ['dailyscreen-collaboration', 'dailyscreen-method-range-review'], '已登记子会话注册 Skill')

  const stranger = fakeAgent('child-stranger', { origin: 'subagent', parent: 'parent-1' })
  ;(stranger as unknown as { ctx: unknown }).ctx = { skills: strangerSkills.service }
  ctx.emit('agent/created', { agent: stranger })
  await Promise.resolve(ctx.emit('agent/pre-step', {
    agent: stranger,
    messages: [{ id: 'plain-1', role: 'user', content: [{ type: 'text', text: '普通聊天' }], source: 'user' }],
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [] })))
  assert.deepEqual(strangerSkills.names, [], '未登记子代理不注册协作 Skill')
})

test('Cordis 作用域读取 skills 属性抛错时改用 ctx.get 注册协作 Skill', async () => {
  const names: string[] = []
  const skills = {
    register(skill: { name: string }) {
      names.push(skill.name)
      return () => {}
    },
  }
  const { adapter, ctx } = makeAdapter({
    execute: async (input) => ({
      requestId: input.requestId,
      status: 'committed',
      receipt: fakeReceipt(input.requestId),
      result: { delivery: fakeDelivery(), session: fakeSession('none', 'session-1') },
    }),
  })
  const agent = fakeAgent('session-1')
  // 真实 Cordis 的 agent 作用域没有注入 skills：读属性会抛错，而 ctx.get 仍能取到宿主服务。
  ;(agent as unknown as { ctx: unknown }).ctx = {
    get skills(): never {
      throw new Error('cannot get property "skills" without inject')
    },
    get(name: string) {
      return name === 'skills' ? skills : undefined
    },
  }
  ctx.emit('agent/created', { agent })
  await adapter.deliver({ sessionId: 'session-1', label: '个股 600000 贵州茅台', scope: SCOPE, reference: REFERENCE })
  await tick()
  assert.deepEqual(names, ['dailyscreen-collaboration', 'dailyscreen-method-range-review'], '属性抛错后仍通过 ctx.get 完成注册')
})

// --- 会话目录与恢复 -----------------------------------------------------

test('会话目录映射宿主 summary，缺少服务时返回空列表与原因', async () => {
  const controller = {
    async list() {
      return {
        items: [
          { sessionId: 'live-1', updatedAt: Date.parse('2026-11-20T01:00:00.000Z'), running: true },
          { sessionId: 'idle-1', updatedAt: Date.parse('2026-11-20T00:30:00.000Z'), running: false },
        ],
      }
    },
  }
  const core = makeCore({
    execute: async (input) => ({
      requestId: input.requestId,
      status: 'committed',
      receipt: fakeReceipt(input.requestId),
      result: { delivery: fakeDelivery(), session: fakeSession() },
    }),
  })
  const ctx = fakeContext({ sessionController: controller })
  const adapter = new CollaborationAdapter({ core: core.core, pluginRoot: process.cwd() })
  adapter.start(ctx as never)
  await adapter.deliver({ sessionId: 'session-1', label: '个股 600000 贵州茅台', scope: SCOPE, reference: REFERENCE })
  const payload = await adapter.sessions()
  assert.equal(payload.reason, undefined)
  const live = payload.items.find((item) => item.sessionId === 'live-1')
  assert.deepEqual(live, {
    sessionId: 'live-1',
    title: null,
    updatedAt: '2026-11-20T01:00:00.000Z',
    live: true,
    linked: false,
    held: false,
  })
  assert.equal(payload.items.some((item) => item.sessionId === 'session-1' && item.linked), true)

  const without = fakeContext()
  const degraded = new CollaborationAdapter({ core: core.core, pluginRoot: process.cwd() })
  degraded.start(without as never)
  const empty = await degraded.sessions()
  assert.deepEqual(empty.items, [])
  assert.match(empty.reason ?? '', /sessionController/)
})

test('旧库的 Core 关联不能代替当前宿主的原生目录证据', async () => {
  let visible = false
  let messageId = 'other-profile-message'
  const legacy = { ...fakeSession(), ownerProfileKey: null, claimState: 'unclaimed' }
  const core = makeCore({
    read: async (kind) => kind === 'collaboration.session'
      ? { session: legacy, claimMessageIds: ['legacy-message'] }
      : { sessions: [legacy] },
  })
  const ctx = fakeContext({
    sessionController: {
      list: async () => ({ items: visible ? [{ sessionId: 'session-1' }] : [] }),
      events: async () => ({
        records: [{ type: 'event', event: { type: 'user/message', seq: 1, data: { id: messageId } } }],
        cursor: 1,
        hasMore: false,
      }),
    },
  })
  const adapter = new CollaborationAdapter({ core: core.core, pluginRoot: process.cwd() })
  adapter.start(ctx as never)
  try {
    await adapter.overview()
    await adapter.sessions()
    assert.equal(core.calls.some((call) => call.command?.name === 'collaboration.session.claim'), false)
    visible = true
    await adapter.sessions()
    messageId = 'legacy-message'
    await adapter.sessions()
    const claims = core.calls.filter((call) => call.command?.name === 'collaboration.session.claim')
    assert.deepEqual(claims.map((call) => call.command?.input?.evidence), [
      { nativeMessageId: null }, { nativeMessageId: 'legacy-message' },
    ])
  } finally {
    adapter.dispose()
  }
})

test('启动恢复：从 Core overview 读回关联与挂起，并给 live agent 上原生控制', async () => {
  const agent = fakeAgent('session-1', { status: 'running' })
  const overview = {
    sessions: [fakeSession('held')],
    conflicts: [],
    writes: [],
  }
  const core = makeCore({ read: async (kind) => (kind === 'collaboration.overview' ? overview : {}) })
  const ctx = fakeContext()
  const adapter = new CollaborationAdapter({
    core: core.core,
    pluginRoot: process.cwd(),
    hold: { idleTimeoutMs: 50 },
  })
  adapter.start(ctx as never)
  // 会话已关联但插件后装载：agent/created 触发一次恢复。
  ctx.emit('agent/created', { agent })
  await tick(5)
  assert.equal(adapter.blockedEvents().length, 0)
  assert.equal(agent.calls.includes('cancel'), true, '恢复出的挂起要立刻停掉在跑的动作')
  assert.equal(agent.calls.includes('runMaintenance'), true)
  const sessions = await adapter.sessions()
  assert.equal(sessions.items.find((item) => item.sessionId === 'session-1')?.held, true)
  adapter.dispose()
})

test('overview 透出 factsRevision；旧 Core 缺失时回空串而不是硬失败', async () => {
  const { adapter } = makeAdapter({
    read: async (kind) => (kind === 'collaboration.overview'
      ? { sessions: [], conflicts: [], writes: [], factsRevision: '12:99' }
      : {}),
  })
  const current = await adapter.overview()
  assert.equal(current.factsRevision, '12:99')

  const legacy = makeAdapter({
    read: async () => ({ sessions: [], conflicts: [], writes: [] }),
  })
  const fallback = await legacy.adapter.overview()
  assert.equal(fallback.factsRevision, '', '缺失事实版本只回退轮询签名，不影响读取')
})

test('characterize: 未知动作与缺参数都返回结构化错误码', async () => {
  const { ctx } = makeAdapter()
  const decide = ctx.tools.find((tool) => tool.name === 'dailyscreen_decide')!
  const agent = fakeAgent('session-1')
  const unknown = await decide.execute({ action: 'explode' }, { callId: 'c1', agent }) as { error: { code: string } }
  assert.equal(unknown.error.code, 'invalid-input')
})

test('监控提示来源的页面引用可以固定（修复 conditions.source 白名单）', async () => {
  const calls: Array<{ name: string; input?: Record<string, unknown> }> = []
  const reference = monitoringPageReference()
  const { adapter } = makeAdapter({
    execute: async (input) => {
      calls.push({ name: input.command.name, input: input.command.input as Record<string, unknown> | undefined })
      return {
        requestId: input.requestId,
        status: 'committed',
        receipt: fakeReceipt(input.requestId),
        result: { reference, serialized: '' },
      }
    },
  })
  const fixed = await adapter.fixReference({
    sessionId: 'session-1',
    object: reference.object,
    conditions: reference.conditions,
    label: reference.label,
  })
  assert.equal(calls[0]?.name, 'collaboration.reference.fix')
  assert.equal(calls[0]?.input?.conditions && (calls[0].input.conditions as { source: string }).source, 'monitoring-hits')
  assert.equal(fixed.reference.refId, CONTEXT_REF)
})

test('路由方法的请求体缺字段时给出可定位的 400', async () => {
  const { adapter } = makeAdapter()
  await assert.rejects(adapter.hold({ sessionId: 'session-1' }), (error: unknown) => {
    assert.equal((error as { status?: number }).status, 400)
    assert.equal((error as { code?: string }).code, 'invalid-input')
    return true
  })
  await assert.rejects(adapter.deliver({ sessionId: 'session-1', label: 'x' }), (error: unknown) => {
    assert.equal((error as { status?: number }).status, 400)
    return true
  })
  await assert.rejects(adapter.resume({}), (error: unknown) => {
    assert.equal((error as { status?: number }).status, 400)
    return true
  })
})

test('继续成功按 applied 回报，而不是把 held=false 当成挂起未落实', async () => {
  const settled: Array<Record<string, unknown>> = []
  const { adapter, ctx, calls } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.native-hold.settle') {
        settled.push(input.command.input as Record<string, unknown>)
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: { session: fakeSession('none') },
        }
      }
      return {
        requestId: input.requestId,
        status: 'committed',
        receipt: fakeReceipt(input.requestId),
        result: { session: fakeSession('none') },
      }
    },
  })
  const agent = fakeAgent('session-1', { status: 'idle' })
  ctx.emit('agent/status', { agent, status: 'idle' })
  const result = await adapter.resume({ sessionId: 'session-1' })
  assert.deepEqual(result.native, { held: false, applied: true })
  assert.deepEqual(settled.at(-1), { sessionId: 'session-1', applied: true })
  assert.equal(calls.some((call) => call.command?.name === 'collaboration.resume'), true)
})

test('跨端挂起拦住这轮执行并把已领取的原消息放回原生队首', async () => {
  const { adapter, ctx, calls } = makeAdapter({
    read: async (kind) => {
      if (kind === 'collaboration.session') {
        return { session: fakeSession('held') }
      }
      return {}
    },
  })
  const message = { id: 'message-plain', role: 'user', content: [{ type: 'text', text: '普通问题' }], source: 'user' }
  const nextTurn: Record<string, unknown>[] = [{ id: 'later' }]
  const agent = {
    ...fakeAgent('session-1'),
    inbox: {
      nextTurn,
      nextStep: [],
      remove: () => false,
      prepend(target: string, item: Record<string, unknown>) {
        assert.equal(target, 'next-turn')
        nextTurn.unshift(item)
      },
    },
  }
  const result = await Promise.resolve(ctx.emit('agent/pre-step', {
    agent,
    messages: [message],
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [] })))
  assert.deepEqual(result, { kind: 'reject' })
  assert.deepEqual(nextTurn, [message, { id: 'later' }])
  assert.equal(
    calls.some((call) => call.command?.name === 'collaboration.input.bind'),
    false,
    '挂起会话不应再绑定新的输入依据',
  )
  adapter.dispose()
})

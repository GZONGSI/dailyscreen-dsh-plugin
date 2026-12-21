/**
 * 协作 Adapter 的宿主接线测试：inbox/pre-step 等待与拒绝、领域工具的 begin/settle 顺序、
 * 挂起状态机、冲突编排、子代理范围、会话列表与恢复。
 *
 * 全部用假 Core 与假 Agent/ctx：不启动 Python worker，也不依赖宿主包。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { researchMarketEnabled } from '../src/host/research-market.ts'

import {
  DELIVERY_DRAFT_HEADLINE,
  buildContextRefLine,
  deliveryTokens,
  type CollaborationScope,
  type CollaborationSession,
  type CollaborationSessionRead,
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
    inflightWrites: 0,
    pendingConflicts: 0,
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

function makeAdapter(handlers: Partial<CoreHandlers> = {}, dataDir: string | null = null) {
  const core = makeCore(handlers)
  const ctx = fakeContext()
  const logs: string[] = []
  const adapter = new CollaborationAdapter({
    core: core.core,
    researchDirectory: async () => dataDir,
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

/** 走原生 inbox → pre-step，在同一条输入中绑定页面引用与正文。 */
async function enterWithReference(
  ctx: FakeContext,
  agent: FakeAgent,
  messageId: string,
  refs: string[],
  extra = '',
): Promise<unknown> {
  const message = referenceMessage(messageId, refs, extra)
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

test('追加两个不同交付时不绑定任何一个标记', async () => {
  const { ctx, calls, adapter } = makeAdapter()
  const agent = fakeAgent('session-1')
  const message = textMessage('ambiguous', `${TOKEN}\n输入依据 dsi_fedcba9876543210`)
  ctx.emit('agent/inbox/inserted', { agent, message })
  const result = await Promise.resolve(ctx.emit('agent/pre-step', { agent, messages: [message] }, async () => ({ kind: 'enter' })))
  assert.deepEqual(result, { kind: 'enter' })
  assert.equal(calls.some(call => call.command?.name === 'collaboration.input.bind'), false)
  assert.equal(adapter.blocked().blocked.length, 0)
})

test('普通会话可立即研究，写入仍受限，子会话必须完成登记', async () => {
  const { adapter, ctx } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.child.register') {
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: {
            session: { ...fakeSession('none', String((input.command.input as { childSessionId: string }).childSessionId)) },
            scope: SCOPE,
          },
        }
      }
      return {
        requestId: input.requestId,
        status: 'committed',
        receipt: fakeReceipt(input.requestId),
        result: { session: fakeSession() },
      }
    },
  })
  assert.deepEqual(
    ctx.tools.map((tool) => tool.name).sort(),
    [
      'dailyscreen_business',
      'dailyscreen_history',
      'dailyscreen_monitor',
      'dailyscreen_outcome',
      'dailyscreen_read',
    ],
  )
  assert.equal(ctx.whens.length, 5)

  const stranger = fakeAgent('stranger')
  assert.equal(ctx.whens[0]!({ agent: stranger }), true, '普通 Session 可以查询')
  assert.equal(ctx.whens[3]!({ agent: stranger }), true, '首条消息能发现计划工具')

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

  assert.ok(!ctx.tools.some(tool => tool.name === 'dailyscreen_decide'))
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
      return { requestId: input.requestId, status: 'committed', receipt: fakeReceipt(input.requestId), result: {  } }
    },
    read: async (kind) => (kind === 'collaboration.input' ? {  } : {}),
    receipt: async () => {
      if (priorReceipt !== null) return { receipt: priorReceipt, result: {} }
      throw Object.assign(new Error('没有回执'), { code: 'receipt-not-found' })
    },
  })
  const agent = fakeAgent('session-1')
  await enterWithReference(ctx, agent, "monitor", [], "请运行监控")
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
  assert.equal(ruleDenied.error.code, 'invalid-input')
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

test('未登记的子会话即便父会话已关联也拿不到 input，且工具不可见', async () => {
  const { adapter, ctx } = makeAdapter({
    execute: async (input) => ({
      requestId: input.requestId,
      status: 'committed',
      receipt: fakeReceipt(input.requestId),
      result: { session: fakeSession() },
    }),
  })
  const inherited = fakeAgent('child-inherited', { origin: 'subagent', parent: 'session-1' })
  assert.equal(ctx.whens[0]!({ agent: inherited }), false, '未登记子会话不放行')
})

test('首轮工具解析等待真实子会话登记，其他会话的工具可见性不受影响', async () => {
  const registration = deferred()
  const { adapter, ctx } = makeAdapter({
    execute: async (input) => {
      assert.equal(input.command.name, 'collaboration.child.register')
      await registration.promise
      return { requestId: input.requestId, status: 'committed', result: {} }
    },
  })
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
  const { adapter, ctx, handlers: handlersForParent } = makeAdapter({
    execute: async (input) => {
      if (input.command.name === 'collaboration.child.register') {
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: {
            session: { ...fakeSession('none', 'child-registered'), parentSessionId: 'parent-1' },
            scope: SCOPE,
          },
        }
      }
      return {
        requestId: input.requestId,
        status: 'committed',
        receipt: fakeReceipt(input.requestId),
        result: { session: fakeSession('none', 'parent-1') },
      }
    },
  })

  handlersForParent.read = async () => ({ sessions: [fakeSession('none', 'parent-1')] })
  await adapter.overview()
  const parent = fakeAgent('parent-1')
  ;(parent as unknown as { ctx: unknown }).ctx = { skills: parentSkills.service }
  ctx.emit('agent/created', { agent: parent })
  await tick()
  assert.deepEqual(parentSkills.names, ['dailyscreen-collaboration', 'dailyscreen-method-selection-review'], '已关联会话注册 Skill')

  ctx.emit('subagent/start', {
    runId: 'run-skill', provider: 'native', parentSessionId: 'parent-1', id: 'child-registered', local: true,
  })
  await tick()
  const registeredChild = fakeAgent('child-registered', { origin: 'subagent', parent: 'parent-1' })
  ;(registeredChild as unknown as { ctx: unknown }).ctx = { skills: registeredSkills.service }
  ctx.emit('agent/created', { agent: registeredChild })
  await tick()
  assert.deepEqual(registeredSkills.names, ['dailyscreen-collaboration', 'dailyscreen-method-selection-review'], '已登记子会话注册 Skill')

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
    read: async () => ({ sessions: [fakeSession()] }),
    execute: async (input) => ({
      requestId: input.requestId,
      status: 'committed',
      receipt: fakeReceipt(input.requestId),
      result: { session: fakeSession('none', 'session-1') },
    }),
  })
  const agent = fakeAgent('session-1')
  await adapter.overview()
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
  await tick()
  assert.deepEqual(names, ['dailyscreen-collaboration', 'dailyscreen-method-selection-review'], '属性抛错后仍通过 ctx.get 完成注册')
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
      result: { session: fakeSession() },
    }),
  })
  const ctx = fakeContext({ sessionController: controller })
  const adapter = new CollaborationAdapter({ core: core.core, pluginRoot: process.cwd() })
  adapter.start(ctx as never)
  core.handlers.read = async () => ({ sessions: [fakeSession()] })
  await adapter.overview()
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
    assert.equal(core.calls.some(call => call.command?.name === 'collaboration.session.claim'), false)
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

test('同轮研究可读多条消息，业务操作只采用发出指令的消息引用', async () => {
  const { adapter, ctx, calls } = makeAdapter(makeRefCore({ reference: ref => ({
    ...fakePageReference(ref),
    object: { kind: 'security', id: ref === CONTEXT_REF ? '600000.SH' : '000001.SZ',
      code: ref === CONTEXT_REF ? '600000' : '000001', name: '证券' },
  }) }))
  const agent = fakeAgent('session-1')
  const messages = [referenceMessage('a', [CONTEXT_REF]), referenceMessage('b', [CONTEXT_REF_2], '稍后处理')]
  for (const message of messages) ctx.emit('agent/inbox/inserted', { agent, message })
  await ctx.emit('agent/pre-step', { agent, messages }, async () => ({ kind: 'enter' }))
  const tool = ctx.tools.find(t => t.name === 'dailyscreen_business')!
  await tool.execute({ quote: '稍后处理', intent: 'specified', items: [
    { action: 'later', securityId: '600000.SH' },
  ] }, { agent, callId: 'b' })
  const ops = calls.filter(c => c.command?.name === 'business.manage')
  assert.deepEqual(ops.map(c => c.command?.input?.op), ['queue', 'queue', 'start', 'plan'])
  assert.deepEqual(ops.at(-1)?.command?.input?.allowed, ['000001.SZ'])
  adapter.dispose()
})

test('只读引用与旧交付标记混贴时只绑定引用', async () => {
  const { adapter, ctx, calls } = makeAdapter(makeRefCore())
  const agent = fakeAgent('session-1')
  await enterWithReference(ctx, agent, 'mixed', [CONTEXT_REF], TOKEN)
  assert.equal((await adapter.runRead({ kind: 'scope' }, { agent, callId: 'mixed' })).total, 1)
  assert.ok(!calls.some(call => call.command?.name === 'collaboration.input.bind'))
  adapter.dispose()
})

test('行情计划与确认后的提交仅包含实际缺口', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ds-market-'))
  const needed = ['600000.SH']
  const { adapter, ctx, calls } = makeAdapter({
    execute: async input => {
      const args = input.command.input!
      const result = input.command.name === 'market.refresh'
        ? args.businessPlan ? { requested: args.securityIds } : { requiresApproval: true, needed, missingCount: 1 }
        : { status: 'running', id: 'approved' }
      return { requestId: input.requestId, status: 'committed', result }
    },
  }, dir)
  t.after(async () => {
    adapter.dispose()
    await rm(dir, { recursive: true, force: true })
  })
  const agent = fakeAgent('session-1')
  await enterWithReference(ctx, agent, 'refresh', [], '查询行情')
  const result = await adapter.runRead({ kind: 'refresh', securityIds: ['000001.SZ', ...needed] },
    { agent, callId: 'refresh-call' })
  const plan = calls.find(c => c.command?.input?.op === 'plan')
  assert.deepEqual(plan?.command?.input?.market, { full: false, securityIds: needed, missing: 1 })
  assert.deepEqual(result.requested, needed)
})

test('AI 补取默认开启，并行登记累计实际缺口，关闭和中断后均不发送更新命令', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ds-market-'))
  const used: unknown[] = []
  const { adapter } = makeAdapter({
    execute: async input => {
      const args = input.command.input!
      used.push(args.used)
      return { requestId: input.requestId, status: 'committed', result: { requested: args.securityIds } }
    },
  }, dir)
  t.after(async () => {
    adapter.dispose()
    await rm(dir, { recursive: true, force: true })
  })
  const agent = fakeAgent('session-1')
  const refresh = (securityId: string, signal?: AbortSignal) =>
    adapter.runRead({ kind: 'refresh', securityId }, { agent, callId: securityId, signal })
  await Promise.all([refresh('000001.SZ'), refresh('600000.SH')])
  assert.deepEqual(used, [[], ['000001.SZ']])
  await researchMarketEnabled(dir, false)
  assert.equal((await refresh('600519.SH')).status, 'disabled')
  await researchMarketEnabled(dir, true)
  await assert.rejects(refresh('600519.SH', AbortSignal.abort()), /已停止/)
  assert.equal(used.length, 2)
})

test('选区取有序并集，追问沿用原排序，多份排名必须澄清', async () => {
  const stocks = Array.from({ length: 30 }, (_, i) => {
    const code = String(i + 1).padStart(6, '0')
    return { securityId: code + '.SZ', code, name: '证券' + code }
  })
  const { adapter, ctx } = makeAdapter(makeRefCore({ reference: refId => ({
    ...fakePageReference(refId),
    object: { kind: 'securities', id: 'selection', code: null, name: null,
      securities: refId === CONTEXT_REF ? stocks.slice(0, 3) : stocks.slice(2, 4) },
  }) }))
  const agent = fakeAgent('session-1')
  const exec = { agent, callId: 'read' }
  await enterWithReference(ctx, agent, 'union', [CONTEXT_REF, CONTEXT_REF_2])
  assert.equal((await adapter.runRead({ kind: 'scope' }, exec)).total, 4)
  assert.equal((await adapter.runRead({ kind: 'scope', contextRef: CONTEXT_REF_2 }, exec)).total, 2)
  await assert.rejects(adapter.runRead({ kind: 'scope', contextRef: CONTEXT_REF }, { ...exec, agent: fakeAgent('other') }))
  await enterWithReference(ctx, agent, 'plain', [])
  const ids = stocks.slice(-5).reverse().map(item => item.securityId)
  const result = await adapter.runRead({ kind: 'ranking', securityIds: ids }, exec)
  await enterWithReference(ctx, agent, 'follow', [])
  assert.deepEqual((await adapter.runRead({ kind: 'ranking', limit: 3 }, exec)).securityIds, ids.slice(0, 3))
  await adapter.runRead({ kind: 'ranking', securityIds: [...ids].reverse() }, exec)
  await assert.rejects(adapter.runRead({ kind: 'ranking' }, exec))
  assert.deepEqual((await adapter.runRead({ kind: 'ranking', rankingId: String(result.rankingId) }, exec)).securityIds, ids)
  adapter.dispose()
})

test('普通会话首次查询不限于已交付证券，未绑定引用不能回退到全库', async () => {
  const { adapter, ctx } = makeAdapter(makeRefCore({ bindFailure: new Error('missing') }))
  const agent = fakeAgent('session-1')
  const exec = { agent, callId: 'query' }
  await adapter.runRead({ kind: 'queue' }, exec)
  await adapter.runRead({ kind: 'statistics', start: '2026-11-01', end: '2026-11-07' }, exec)
  await enterWithReference(ctx, agent, 'missing', [CONTEXT_REF])
  await assert.rejects(adapter.runRead({ kind: 'queue' }, exec), /引用未完整绑定/)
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
  const decide = ctx.tools.find((tool) => tool.name === 'dailyscreen_monitor')!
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

test('业务工具只转发真实输入、调用和固定对象，忽略伪造批准字段', async () => {
  const { adapter, ctx, calls } = makeAdapter(makeRefCore())
  const agent = fakeAgent('session-1')
  const tool = ctx.tools.find(t => t.name === 'dailyscreen_business')!
  const args = { quote: '加入默认组', intent: 'specified', mode: 'auto', approved: true, items: [
    { action: 'join', securityId: '600000.SH', groupId: 'default' },
  ] }
  await enterWithReference(ctx, agent, 'new-user', [CONTEXT_REF], '加入默认组')
  await tool.execute({ ...args, quote: '非本人指令' }, { agent, callId: 'forged' })
  await tool.execute(args, { agent, callId: 'real' })
  const sent = calls.filter(c => c.command?.input?.op === 'plan')
  assert.equal(sent.length, 1)
  assert.equal(sent[0]?.actor?.toolCallId, 'real')
  assert.equal(sent[0]?.actor?.inputId, 'new-user')
  assert.equal(sent[0]?.command?.input?.approved, undefined)
  assert.equal(sent[0]?.command?.input?.mode, undefined)
  assert.deepEqual(sent[0]?.command?.input?.allowed, ['600000.SH'])
  const child = fakeAgent('child', { origin: 'subagent', parent: agent.id })
  assert.equal(ctx.whens[ctx.tools.indexOf(tool)]!({ agent: child }), false)
  await tool.execute(args, { agent: child, callId: 'child' })
  assert.equal(calls.filter(c => c.command?.input?.op === 'plan').length, 1)
  adapter.dispose()
})

test('共享访客的消息不能建立任务或读取个人数据，即便伪造旧授权', async () => {
  const { adapter, ctx, calls } = makeAdapter()
  const agent = fakeAgent('guest')
  const message = { ...referenceMessage('guest-input', [CONTEXT_REF]), source: { kind: 'user', principal: { kind: 'guest' } } }
  ctx.emit('agent/inbox/inserted', { agent, message })
  await ctx.emit('agent/pre-step', { agent, messages: [message] }, async () => ({ kind: 'enter' }))
  for (const tool of ctx.tools) {
    const result = await tool.execute({ kind: 'queue', approved: true }, { agent, callId: 'guest' }) as { error: { code: string } }
    assert.equal(result.error.code, 'owner-required')
  }
  assert.ok(!calls.some(c => c.command))
  adapter.dispose()
})

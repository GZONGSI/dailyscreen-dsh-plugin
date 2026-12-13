/**
 * 工单 02 的 Host 接线测试：`dailyscreen_read kind=market` 的引用范围与行情口径，
 * 以及 `dailyscreen_outcome` 的 prepare/save/validate 与实际文件回读。
 *
 * 全部使用假 Core、假 Host 文件服务与注入的成果 writer：不启动 Python worker，
 * 也不写真实工作区。真实宿主链路由隔离 Web/桌面验收覆盖。
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'

import {
  buildContextRefLine,
  type CollaborationInput,
  type CollaborationScope,
  type CollaborationSession,
  type DeliveryReference,
  type PageReference,
  type PageReferenceBinding,
} from '../src/contracts/collaboration.ts'
import type { Actor, Command, ExecuteResult, JsonObject, Receipt } from '../src/contracts/protocol.ts'
import { parseOutcomeMarker, validateOutcomeStamp } from '../src/contracts/outcome.ts'
import { CollaborationAdapter, type CollaborationAgent, type CollaborationCore } from '../src/host/collaboration.ts'
import type { ToolDefinitionLike } from '../src/host/collaboration-tools.ts'
import { OutcomeFileFailure, type FsTargetLike, type OutcomeWriteRequest } from '../src/host/outcome-writer.ts'

// --- 假 Core -------------------------------------------------------------

interface RecordedCall {
  method: 'read' | 'execute' | 'receipt'
  kind?: string
  input?: JsonObject
  requestId?: string
  command?: Command
}

type AnalysisHandler = (input: JsonObject) => JsonObject

function fakeReceipt(requestId: string): Receipt {
  return {
    requestId,
    commandName: 'test.command',
    actorId: 'test',
    status: 'committed',
    createdAt: '2026-11-26T00:00:00.000Z',
  }
}

interface CoreHandlers {
  read(kind: string, input?: JsonObject): Promise<unknown>
  execute(input: { requestId: string; actor: Actor; command: Command }): Promise<unknown>
}

function makeCore(overrides: Partial<CoreHandlers> = {}) {
  const calls: RecordedCall[] = []
  const core: CollaborationCore = {
    read: async (kind, input) => {
      calls.push({ method: 'read', kind, ...(input === undefined ? {} : { input }) })
      const value = await (overrides.read ?? (async () => ({})))(kind, input)
      return value as JsonObject
    },
    execute: async (input) => {
      calls.push({ method: 'execute', requestId: input.requestId, command: input.command })
      const raw = await (overrides.execute ?? (async () => ({
        requestId: input.requestId,
        status: 'committed',
        receipt: fakeReceipt(input.requestId),
        result: {},
      })))(input)
      return raw as ExecuteResult
    },
    receipt: async (requestId) => {
      calls.push({ method: 'receipt', requestId })
      return { receipt: fakeReceipt(requestId), result: {} as JsonObject }
    },
  }
  return { core, calls }
}

// --- 假宿主上下文 -------------------------------------------------------

interface FakeContext {
  on(event: string, listener: (...args: unknown[]) => unknown): () => void
  get(name: string): unknown
  listeners: Map<string, Array<(...args: unknown[]) => unknown>>
  tools: ToolDefinitionLike[]
  emit(event: string, ...args: unknown[]): unknown
}

function fakeContext(services: Record<string, unknown> = {}): FakeContext {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const tools: ToolDefinitionLike[] = []
  return {
    listeners,
    tools,
    on(event, listener) {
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
          register(definition: ToolDefinitionLike) {
            tools.push(definition)
            return () => {
              const index = tools.indexOf(definition)
              if (index >= 0) tools.splice(index, 1)
            }
          },
        }
      }
      return services[name]
    },
    emit(event, ...args) {
      let result: unknown
      for (const listener of [...(listeners.get(event) ?? [])]) result = listener(...args)
      return result
    },
  }
}

interface FakeAgent extends CollaborationAgent {
  status: 'idle' | 'running'
  session: { header: { cwd?: string } }
}

function fakeAgent(id = 'session-1', cwd = 'C:\\workspace'): FakeAgent {
  return { id, status: 'idle', session: { header: { cwd } }, ctx: {} }
}

// --- 引用与交付夹具 -----------------------------------------------------

const REF_A = 'dsref_aaaaaaaaaaaa'
const REF_B = 'dsref_bbbbbbbbbbbb'

interface RefObject {
  securityId: string
  code: string
  name: string
}

const SECURITY_A: RefObject = { securityId: '600000.SH', code: '600000', name: '浦发银行' }
const SECURITY_B: RefObject = { securityId: '000001.SZ', code: '000001', name: '平安银行' }

function pageReference(refId: string, security: RefObject): PageReference {
  return {
    refId,
    sessionId: 'session-1',
    object: { kind: 'security', id: security.securityId, code: security.code, name: security.name },
    conditions: { source: 'security-detail', filters: null, groupId: null },
    label: `${security.name} ${security.securityId}`,
    fixedAt: '2026-11-25T00:00:00.000Z',
  }
}

function binding(reference: PageReference, nativeMessageId: string): PageReferenceBinding {
  return {
    contextRef: reference.refId,
    sessionId: reference.sessionId,
    nativeMessageId,
    reference,
    boundAt: '2026-11-25T00:00:01.000Z',
  }
}

function referenceMessage(id: string, refs: PageReference[]): Record<string, unknown> {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text: refs.map((reference) => buildContextRefLine(reference)).join('\n') }],
    source: 'user',
  }
}

const SCOPE: CollaborationScope = {
  kind: 'securities',
  label: '候选列表 · 2 只',
  securities: [
    { securityId: SECURITY_A.securityId, code: SECURITY_A.code, name: SECURITY_A.name },
    { securityId: SECURITY_B.securityId, code: SECURITY_B.code, name: SECURITY_B.name },
  ],
  filters: null,
  groupId: null,
}

const DELIVERY_REFERENCE: DeliveryReference = {
  source: 'candidate-list',
  applied: null,
  securityCount: 2,
  securities: SCOPE.securities,
}

const TOKEN = 'dsi_0123456789abcdef'

function fakeInput(scope: CollaborationScope = SCOPE): CollaborationInput {
  return {
    inputId: 'input-1',
    sessionId: 'session-1',
    nativeMessageId: 'message-1',
    deliveryId: 'delivery-1',
    parentInputId: null,
    scope,
    reference: { ...DELIVERY_REFERENCE, securities: scope.securities, securityCount: scope.securities.length },
    authorization: { kind: 'delegation', actorId: 'session-1', delegatedAt: '2026-11-25T00:00:00.000Z' },
    createdAt: '2026-11-25T00:00:00.000Z',
  }
}

function fakeSession(): CollaborationSession {
  return {
    sessionId: 'session-1',
    title: null,
    linkedAt: '2026-11-25T00:00:00.000Z',
    hold: { state: 'none', reason: null, heldAt: null, releasedAt: null },
    parentSessionId: null,
    children: [],
    deliveryCount: 1,
    inputCount: 1,
    inflightWrites: 0,
    pendingConflicts: 0,
  }
}

/** 记录引用/交付绑定，并按消息读回；market.analysis 由测试注入。 */
function makeRefCore(options: {
  analysis?: AnalysisHandler
  withInput?: boolean
  scope?: CollaborationScope
} = {}) {
  const references = new Map<string, PageReference[]>()
  const handlers: Partial<CoreHandlers> = {
    execute: async (input) => {
      if (input.command.name === 'collaboration.reference.bind') {
        const payload = input.command.input as { nativeMessageId: string; contextRefs: string[] }
        const all = [pageReference(REF_A, SECURITY_A), pageReference(REF_B, SECURITY_B)]
        references.set(payload.nativeMessageId, all.filter((reference) => payload.contextRefs.includes(reference.refId)))
      }
      if (input.command.name === 'collaboration.input.bind') {
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: { input: fakeInput(options.scope) },
        }
      }
      return {
        requestId: input.requestId,
        status: 'committed',
        receipt: fakeReceipt(input.requestId),
        result: {},
      }
    },
    read: async (kind, input) => {
      if (kind === 'collaboration.context') {
        const payload = (input ?? {}) as { nativeMessageId?: string; contextRef?: string }
        const bound = payload.nativeMessageId === undefined ? [] : references.get(payload.nativeMessageId) ?? []
        const selected = payload.contextRef === undefined
          ? bound
          : bound.filter((reference) => reference.refId === payload.contextRef)
        return {
          sessionId: 'session-1',
          nativeMessageId: payload.nativeMessageId ?? null,
          reference: null,
          bindings: selected.map((reference) => binding(reference, payload.nativeMessageId ?? 'message-ref')),
        }
      }
      if (kind === 'collaboration.input') {
        if (options.withInput === false) return { input: null }
        return { input: fakeInput(options.scope) }
      }
      if (kind === 'collaboration.session') return { session: fakeSession() }
      if (kind === 'market.analysis') {
        return (options.analysis ?? defaultAnalysis)(input ?? {})
      }
      return {}
    },
  }
  return makeCore(handlers)
}

/** 生产形状的 `market.analysis` 返回：两只证券、有序日期与覆盖。 */
function defaultAnalysis(input: JsonObject): JsonObject {
  const securityId = String(input.securityId ?? '')
  const security = securityId === SECURITY_B.securityId ? SECURITY_B : SECURITY_A
  return {
    securityId,
    code: security.code,
    exchange: securityId.slice(7),
    name: security.name,
    available: true,
    reason: null,
    adjust: 'qfq',
    adjustLabel: '前复权',
    period: input.period ?? 'day',
    requested: { start: input.start ?? null, end: input.end ?? null },
    applied: { start: input.start ?? null, end: input.end ?? null },
    actual: { start: '2026-09-01', end: '2026-11-25' },
    source: 'tdx.raw+sina.qfq-factor',
    seriesVersion: 3,
    firstDate: '2026-01-05',
    latestDate: '2026-11-25',
    marketDataAsOf: '2026-11-25',
    targetTradeDate: '2026-11-25',
    targetSource: 'calendar',
    calendarAvailable: true,
    upToDate: securityId !== SECURITY_B.securityId,
    bars: [
      {
        date: '2026-11-25',
        open: 9.9,
        high: 10.2,
        low: 9.8,
        close: 10.1,
        volumeLots: 1234,
        amountYuan: 1_234_567,
        turnoverPct: 1.23,
      },
    ],
    window: {
      returned: 1,
      limit: input.limit ?? 100,
      total: 52,
      earlierAvailable: true,
      nextBefore: '2026-11-25',
      actualStart: '2026-11-25',
      actualEnd: '2026-11-25',
    },
    statistics: {
      actualStart: '2026-09-01',
      actualEnd: '2026-11-25',
      coverage: {
        expectedDays: 58,
        coveredDays: 57,
        missingDays: 1,
        missingDates: ['2026-10-08'],
        missingTruncated: false,
        turnoverCoveredDays: 57,
        turnoverExpectedDays: 58,
        calendarCovered: true,
        calendarFrom: '2026-01-05',
        calendarTo: '2026-12-31',
      },
      metrics: { barCount: 57 },
      reason: '按交易日历有 1 个交易日缺少已保存行情。',
    },
    reasons: ['按交易日历有 1 个交易日缺少已保存行情。'],
  }
}

// --- 假文件系统与 writer ------------------------------------------------

interface FakeFs {
  files: Map<string, Buffer>
  kinds: Map<string, 'file' | 'directory'>
  resolve(path: string, opts?: { cwd?: string }): Promise<FsTargetLike>
  processPath(target: FsTargetLike): string
  stat(target: FsTargetLike, signal?: AbortSignal): Promise<{ type: 'file' | 'directory' | 'other'; size?: number } | undefined>
  writeText(target: FsTargetLike, content: string, expected?: unknown, signal?: AbortSignal, policy?: unknown): Promise<{ operation: 'create' | 'update' }>
  readBytes(target: FsTargetLike, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array>
  readText(target: FsTargetLike): Promise<string>
}

function fakeFs(): FakeFs {
  const files = new Map<string, Buffer>()
  const kinds = new Map<string, 'file' | 'directory'>()
  const resolve = async (target: string, opts?: { cwd?: string }): Promise<FsTargetLike> => {
    const absolute = path.isAbsolute(target) ? path.normalize(target) : path.resolve(opts?.cwd ?? process.cwd(), target)
    return { displayPath: absolute, targetKey: absolute }
  }
  return {
    files,
    kinds,
    resolve,
    processPath: (target) => target.displayPath,
    async stat(target) {
      const display = target.displayPath
      if (files.has(display)) return { type: 'file', size: files.get(display)?.length }
      if (kinds.get(display) === 'directory') return { type: 'directory' }
      return undefined
    },
    async writeText(target, content) {
      const operation = files.has(target.displayPath) ? 'update' : 'create'
      files.set(target.displayPath, Buffer.from(content, 'utf8'))
      kinds.set(target.displayPath, 'file')
      return { operation }
    },
    async readBytes(target, _signal, maxBytes) {
      const data = files.get(target.displayPath)
      if (data === undefined) throw Object.assign(new Error('not found'), { code: 'FS_NOT_FOUND' })
      if (data.length > maxBytes) throw Object.assign(new Error('too large'), { code: 'FS_TOO_LARGE' })
      return new Uint8Array(data)
    },
    async readText(target) {
      return files.get(target.displayPath)?.toString('utf8') ?? ''
    },
  }
}

/** 注入 writer：走假 fs 的实际写入语义，让 save 后的 validate 能真实读回。 */
function makeInjectedWriter(fs: FakeFs, failure?: OutcomeFileFailure) {
  return async (request: OutcomeWriteRequest): Promise<{ displayPath: string; absolutePath: string; operation: 'create' | 'update'; bytes: number }> => {
    if (failure !== undefined) throw failure
    const target = await fs.resolve(request.path, { ...(request.cwd === undefined ? {} : { cwd: request.cwd }) })
    const before = await fs.stat(target)
    const bytes = request.text !== null ? Buffer.from(request.text, 'utf8') : Buffer.from(request.bytes ?? new Uint8Array())
    fs.files.set(target.displayPath, bytes)
    fs.kinds.set(target.displayPath, 'file')
    // 默认保存目录的父目录在真实链路里由助手创建；这里补登记以便后续 stat。
    fs.kinds.set(path.dirname(target.displayPath), 'directory')
    return {
      displayPath: target.displayPath,
      absolutePath: target.displayPath,
      operation: before === undefined ? 'create' : 'update',
      bytes: bytes.length,
    }
  }
}

// --- Adapter 装配 -------------------------------------------------------

function makeAdapter(options: {
  archiveResearch?: (name: string, bytes: Uint8Array) => Promise<unknown>
  analysis?: AnalysisHandler
  withInput?: boolean
  scope?: CollaborationScope
  writer?: (request: OutcomeWriteRequest) => Promise<{ displayPath: string; absolutePath: string; operation: 'create' | 'update'; bytes: number }>
  now?: () => string
} = {}) {
  const core = makeRefCore({ analysis: options.analysis, withInput: options.withInput, scope: options.scope })
  const fs = fakeFs()
  const ctx = fakeContext({
    fs,
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: 'C:\\workspace' }) },
  })
  const logs: string[] = []
  const adapter = new CollaborationAdapter({
    core: core.core,
    pluginRoot: process.cwd(),
    log: (line) => logs.push(line),
    hold: { retryDelayMs: 5, idleTimeoutMs: 50 },
    preStepTimeoutMs: 50,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.archiveResearch && { archiveResearch: options.archiveResearch }),
    outcome: { writer: options.writer ?? makeInjectedWriter(fs) },
  })
  adapter.start(ctx as never)
  return { adapter, ctx, calls: core.calls, fs, logs }
}

async function enterWithReferences(ctx: FakeContext, agent: FakeAgent, refs: PageReference[], messageId = 'message-ref'): Promise<void> {
  const message = referenceMessage(messageId, refs)
  ctx.emit('agent/inbox/inserted', { agent, message })
  await Promise.resolve(ctx.emit('agent/pre-step', {
    agent,
    messages: [message],
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [] })))
}

async function enterWithDelegation(ctx: FakeContext, agent: FakeAgent, messageId = 'message-1'): Promise<void> {
  const message = {
    id: messageId,
    role: 'user',
    content: [{ type: 'text', text: `DailyScreen 委派 · 候选列表\n输入依据 ${TOKEN}\n请分析。` }],
    source: 'user',
  }
  ctx.emit('agent/inbox/inserted', { agent, message })
  await Promise.resolve(ctx.emit('agent/pre-step', {
    agent,
    messages: [message],
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [] })))
}

function tool(ctx: FakeContext, name: string): ToolDefinitionLike {
  const found = ctx.tools.find((definition) => definition.name === name)
  assert.ok(found !== undefined, `工具 ${name} 已注册`)
  return found
}

/** 成果 prepare/save 只复用已完成的同区间行情读取；测试先走真实读取入口。 */
async function seedMarketReads(
  ctx: FakeContext,
  agent: FakeAgent,
  securityIds: string[],
  start = '2026-09-01',
  end = '2026-11-25',
): Promise<void> {
  const read = tool(ctx, 'dailyscreen_read')
  for (const [index, securityId] of securityIds.entries()) {
    await read.execute(
      { kind: 'market', securityId, start, end, limit: 1 },
      { callId: `seed-market-${index}`, agent },
    )
  }
}

// --- 行情读取 -----------------------------------------------------------

test('kind=market 用本步两条引用的并集读行情，并携带请求区间与分页参数', async () => {
  const { ctx } = makeAdapter()
  const agent = fakeAgent()
  await enterWithReferences(ctx, agent, [pageReference(REF_A, SECURITY_A), pageReference(REF_B, SECURITY_B)])
  const read = tool(ctx, 'dailyscreen_read')

  const result = await read.execute(
    { kind: 'market', securityId: SECURITY_A.securityId, start: '2026-09-01', end: '2026-11-25', before: '2026-11-20', limit: 5, period: 'week' },
    { callId: 'market-1', agent },
  ) as Record<string, unknown>
  assert.equal(result.kind, 'market')
  assert.deepEqual(result.scope, {
    source: 'reference',
    securityIds: [SECURITY_A.securityId, SECURITY_B.securityId],
    contextRefs: [REF_A, REF_B],
  })
  assert.equal(result.available, true)
  assert.equal(result.marketDataAsOf, '2026-11-25')
  const statistics = result.statistics as Record<string, unknown>
  assert.equal(statistics.actualStart, '2026-09-01')
  assert.deepEqual((statistics.coverage as Record<string, unknown>).missingDates, ['2026-10-08'])

  // 两个引用同时存在时，contextRef 可以把这次读取收窄到其中一条。
  const narrowed = await read.execute(
    { kind: 'market', securityId: SECURITY_B.securityId, contextRef: REF_B },
    { callId: 'market-narrow', agent },
  ) as Record<string, unknown>
  assert.deepEqual((narrowed.scope as Record<string, unknown>).securityIds, [SECURITY_B.securityId])
  const wrongRef = await read.execute(
    { kind: 'market', securityId: SECURITY_A.securityId, contextRef: REF_B },
    { callId: 'market-wrong-ref', agent },
  ) as { error: { code: string } }
  assert.equal(wrongRef.error.code, 'out-of-scope')
})

test('kind=batch 按当前引用和研究日读取同批事实，忽略调用者提供的额外证券', async () => {
  const { ctx, calls } = makeAdapter()
  const agent = fakeAgent()
  await enterWithReferences(ctx, agent, [pageReference(REF_A, SECURITY_A), pageReference(REF_B, SECURITY_B)])
  await tool(ctx, 'dailyscreen_read').execute({
    kind: 'batch', batchId: 'original-batch', asOf: '2026-09-10', contextRef: REF_A,
    securityIds: [SECURITY_B.securityId], offset: 1, limit: 2,
  }, { callId: 'batch-read', agent })
  assert.deepEqual(calls.find((call) => call.kind === 'import.research-batch')?.input, {
    batchId: 'original-batch', asOf: '2026-09-10', securityIds: [SECURITY_A.securityId], offset: 1, limit: 2,
  })
})

test('kind=market 拒绝引用范围外的证券，且不再向 Core 读行情', async () => {
  const { ctx, calls } = makeAdapter()
  const agent = fakeAgent()
  await enterWithReferences(ctx, agent, [pageReference(REF_A, SECURITY_A)])
  const read = tool(ctx, 'dailyscreen_read')
  const before = calls.filter((call) => call.kind === 'market.analysis').length

  const denied = await read.execute(
    { kind: 'market', securityId: '300750.SZ' },
    { callId: 'market-out', agent },
  ) as { error: { code: string; message: string; nextStep?: string } }
  assert.equal(denied.error.code, 'out-of-scope')
  assert.match(denied.error.message, /300750\.SZ/)
  assert.match(denied.error.nextStep ?? '', /重新附上引用|交付/)
  assert.equal(calls.filter((call) => call.kind === 'market.analysis').length, before)
})

test('kind=market 在没有引用时退回已交付范围，超出仍被拒绝', async () => {
  const { ctx } = makeAdapter()
  const agent = fakeAgent()
  await enterWithDelegation(ctx, agent)
  const read = tool(ctx, 'dailyscreen_read')

  const allowed = await read.execute(
    { kind: 'market', securityId: SECURITY_B.securityId, start: '2026-09-01', end: '2026-11-25' },
    { callId: 'market-delivery', agent },
  ) as Record<string, unknown>
  assert.deepEqual((allowed.scope as Record<string, unknown>).source, 'delivery')
  assert.equal(allowed.available, true)

  const denied = await read.execute(
    { kind: 'market', securityId: '600519.SH' },
    { callId: 'market-delivery-out', agent },
  ) as { error: { code: string } }
  assert.equal(denied.error.code, 'out-of-scope')
})

test('kind=market 在没有引用也没有交付时返回 context-unavailable', async () => {
  const { ctx } = makeAdapter()
  const agent = fakeAgent()
  const read = tool(ctx, 'dailyscreen_read')
  const result = await read.execute(
    { kind: 'market', securityId: SECURITY_A.securityId },
    { callId: 'market-none', agent },
  ) as { error: { code: string; nextStep?: string } }
  assert.equal(result.error.code, 'context-unavailable')
  assert.match(result.error.nextStep ?? '', /附上引用|交给会话/)
})

test('kind=market 保留无行情的真实状态，不抛错也不补值', async () => {
  const { ctx, calls } = makeAdapter({
    analysis: (input) => ({
      ...defaultAnalysis(input),
      available: false,
      reason: '行情暂未取得；导入、候选归类与笔记不受影响。',
      bars: [],
      marketDataAsOf: null,
      statistics: {
        actualStart: null,
        actualEnd: null,
        coverage: { expectedDays: 0, coveredDays: 0, missingDays: 0, missingDates: [] },
        metrics: null,
        reason: '所选范围内没有已保存的行情；请先更新该证券。',
      },
      reasons: ['所选范围内没有已保存的行情；请先更新该证券。'],
    }),
  })
  const agent = fakeAgent()
  await enterWithReferences(ctx, agent, [pageReference(REF_B, SECURITY_B)])
  const read = tool(ctx, 'dailyscreen_read')
  const result = await read.execute(
    { kind: 'market', securityId: SECURITY_B.securityId, start: '2026-09-01', end: '2026-11-25' },
    { callId: 'market-empty', agent },
  ) as Record<string, unknown>
  assert.equal(result.available, false)
  assert.match(String(result.reason), /行情暂未取得|没有已保存的行情/)
  assert.equal(result.marketDataAsOf, null)
  assert.deepEqual(result.bars, [])
  assert.equal(calls.some((call) => call.kind === 'market.analysis'), true)
})

test('kind=market 非法日期与周期在入口被拒绝', async () => {
  const { ctx } = makeAdapter()
  const agent = fakeAgent()
  await enterWithReferences(ctx, agent, [pageReference(REF_A, SECURITY_A)])
  const read = tool(ctx, 'dailyscreen_read')
  for (const args of [
    { kind: 'market', securityId: SECURITY_A.securityId, start: '2026-02-30', end: '2026-03-01' },
    { kind: 'market', securityId: SECURITY_A.securityId, start: '2026-11-01', end: '2026-09-01' },
    { kind: 'market', securityId: SECURITY_A.securityId, period: 'hour' },
  ]) {
    const result = await read.execute(args, { callId: 'market-bad', agent }) as { error: { code: string } }
    assert.equal(result.error.code, 'invalid-input')
  }
})

// --- 成果 prepare -------------------------------------------------------

test('成果 prepare 固定生成时间与时区、对象实际范围、缘由和行情截至日', async () => {
  const { ctx } = makeAdapter({ now: () => '2026-11-26T04:30:00.000Z' })
  const agent = fakeAgent()
  await enterWithReferences(ctx, agent, [pageReference(REF_A, SECURITY_A), pageReference(REF_B, SECURITY_B)])
  await seedMarketReads(ctx, agent, [SECURITY_A.securityId, SECURITY_B.securityId])
  const outcome = tool(ctx, 'dailyscreen_outcome')
  const result = await outcome.execute({
    action: 'prepare',
    format: 'markdown',
    title: '银行板块资金观察',
    purpose: '核对引用对象的区间表现与覆盖',
    start: '2026-09-01',
    end: '2026-11-25',
  }, { callId: 'outcome-prepare', agent }) as Record<string, unknown>

  assert.equal(result.action, 'prepare')
  const stamp = result.stamp as Record<string, unknown>
  assert.equal(stamp.generatedAt, '2026-11-26T04:30:00.000Z')
  assert.equal(stamp.generatedAtBeijing, '2026-11-26 12:30:00')
  assert.equal(stamp.timezone, 'Asia/Shanghai')
  assert.equal(stamp.timezoneOffset, 'UTC+08:00')
  assert.equal(stamp.purpose, '核对引用对象的区间表现与覆盖')
  assert.equal(stamp.requestedStart, '2026-09-01')
  assert.equal(stamp.requestedEnd, '2026-11-25')
  const objects = stamp.objects as Array<Record<string, unknown>>
  assert.equal(objects.length, 2)
  assert.deepEqual(objects.map((object) => object.securityId), [SECURITY_A.securityId, SECURITY_B.securityId])
  assert.deepEqual(
    objects.map((object) => [object.actualStart, object.actualEnd, object.marketDataAsOf]),
    [['2026-09-01', '2026-11-25', '2026-11-25'], ['2026-09-01', '2026-11-25', '2026-11-25']],
  )
  assert.equal(stamp.marketDataAsOf, '2026-11-25')
  assert.match(String(result.stampText), /生成时间：2026-11-26 12:30:00（Asia\/Shanghai，UTC\+08:00）/)
  assert.match(String(result.stampText), /行情数据截至：2026-11-25/)
  assert.equal(result.fileName, 'dailyscreen-20261126-123000-银行板块资金观察.md')
})

test('成果 prepare 可以省略标题，先看戳再决定保存；save 仍要求标题', async () => {
  const { ctx } = makeAdapter({ now: () => '2026-11-26T04:30:00.000Z' })
  const agent = fakeAgent()
  await enterWithReferences(ctx, agent, [pageReference(REF_A, SECURITY_A)])
  await seedMarketReads(ctx, agent, [SECURITY_A.securityId])
  const outcome = tool(ctx, 'dailyscreen_outcome')
  const prepared = await outcome.execute({
    action: 'prepare',
    format: 'markdown',
    purpose: '先核对戳',
    start: '2026-09-01',
    end: '2026-11-25',
  }, { callId: 'outcome-title-default', agent }) as Record<string, unknown>
  assert.equal((prepared.stamp as Record<string, unknown>).title, 'DailyScreen 分析成果')
  assert.match(String(prepared.fileName), /DailyScreen-分析成果\.md$/)

  const missingTitle = await outcome.execute({
    action: 'save',
    format: 'markdown',
    purpose: '保存需要标题',
    body: '# 正文',
    start: '2026-09-01',
    end: '2026-11-25',
  }, { callId: 'outcome-title-required', agent }) as { error: { code: string } }
  assert.equal(missingTitle.error.code, 'invalid-input')
})

test('成果 prepare/save 要求实际分析区间和形成缘由', async () => {
  const { ctx } = makeAdapter()
  const agent = fakeAgent()
  await enterWithReferences(ctx, agent, [pageReference(REF_A, SECURITY_A)])
  const outcome = tool(ctx, 'dailyscreen_outcome')
  const cases = [
    { action: 'prepare', format: 'markdown', title: 'x', start: '2026-09-01' },
    { action: 'save', format: 'markdown', title: 'x', purpose: 'p', body: 'b', start: '2026-09-01' },
    { action: 'save', format: 'markdown', title: 'x', purpose: 'p', start: '2026-09-01', end: '2026-11-25' },
  ]
  for (const args of cases) {
    const result = await outcome.execute(args, { callId: 'outcome-bad', agent }) as { error: { code: string } }
    assert.equal(result.error.code, 'invalid-input')
  }
})

test('成果 prepare 在对象超过单份上限时要求拆分', async () => {
  const many: CollaborationScope['securities'] = Array.from({ length: 51 }, (_, index) => ({
    securityId: `${String(600000 + index)}.SH`,
    code: String(600000 + index),
    name: `证券${index}`,
  }))
  const scope: CollaborationScope = {
    kind: 'securities',
    label: '范围过大的交付',
    securities: many,
    filters: null,
    groupId: null,
  }
  const { ctx } = makeAdapter({ scope })
  const agent = fakeAgent()
  await enterWithDelegation(ctx, agent)
  const outcome = tool(ctx, 'dailyscreen_outcome')
  const result = await outcome.execute({
    action: 'prepare',
    format: 'markdown',
    title: '太多对象',
    purpose: '验证上限',
    start: '2026-09-01',
    end: '2026-11-25',
  }, { callId: 'outcome-many', agent }) as { error: { code: string; message: string } }
  assert.equal(result.error.code, 'out-of-scope')
  assert.match(result.error.message, /超过单份成果上限 50/)
})

test('成果 prepare/save 必须复用同一区间已完成的行情读取', async () => {
  const { ctx, calls } = makeAdapter()
  const agent = fakeAgent()
  await enterWithReferences(ctx, agent, [pageReference(REF_A, SECURITY_A)])
  const outcome = tool(ctx, 'dailyscreen_outcome')
  const args = {
    action: 'prepare',
    format: 'markdown',
    title: '没有读取就保存',
    purpose: '验证读取依据',
    start: '2026-09-01',
    end: '2026-11-25',
  }
  const missing = await outcome.execute(args, { callId: 'outcome-no-read', agent }) as { error: { code: string } }
  assert.equal(missing.error.code, 'market-read-required')
  assert.equal(calls.filter((call) => call.kind === 'market.analysis').length, 0, '保存不能偷偷重新取数')

  await seedMarketReads(ctx, agent, [SECURITY_A.securityId])
  const prepared = await outcome.execute(args, { callId: 'outcome-with-read', agent }) as Record<string, unknown>
  assert.equal((prepared.stamp as Record<string, unknown>).marketDataAsOf, '2026-11-25')

  // 只要区间不完全一致，就必须先按新区间读取；不能拿旧读取冒充新分析。
  const otherRange = await outcome.execute(
    { ...args, start: '2026-09-02' },
    { callId: 'outcome-other-range', agent },
  ) as { error: { code: string } }
  assert.equal(otherRange.error.code, 'market-read-required')
})

test('成果保存复用读取时的行情截至日，后续补齐不改变旧分析的戳', async () => {
  let latest = '2026-11-25'
  const { ctx, calls } = makeAdapter({
    analysis: (input) => {
      const base = defaultAnalysis(input)
      return {
        ...base,
        marketDataAsOf: latest,
        statistics: { ...(base.statistics as Record<string, unknown>), actualEnd: latest },
      }
    },
  })
  const agent = fakeAgent()
  await enterWithReferences(ctx, agent, [pageReference(REF_A, SECURITY_A)])
  await seedMarketReads(ctx, agent, [SECURITY_A.securityId])
  const readsBefore = calls.filter((call) => call.kind === 'market.analysis').length
  latest = '2026-11-26'
  const outcome = tool(ctx, 'dailyscreen_outcome')
  const prepared = await outcome.execute({
    action: 'prepare',
    format: 'markdown',
    title: '旧分析',
    purpose: '验证戳绑定同一份读取',
    start: '2026-09-01',
    end: '2026-11-25',
  }, { callId: 'outcome-bound-stamp', agent }) as Record<string, unknown>
  const stamp = prepared.stamp as Record<string, unknown>
  assert.equal(stamp.marketDataAsOf, '2026-11-25')
  assert.equal((stamp.objects as Array<Record<string, unknown>>)[0]?.marketDataAsOf, '2026-11-25')
  assert.equal(calls.filter((call) => call.kind === 'market.analysis').length, readsBefore, 'prepare 不重新读取行情')
})

test('正式保存自动收录成果，收录失败时仍返回已保存的工作区路径', async () => {
  const files: string[] = []
  const { ctx } = makeAdapter({ archiveResearch: async (name, bytes) => {
    if (files.length) throw new Error('disk full')
    files.push(name, Buffer.from(bytes).toString())
  } })
  const agent = fakeAgent()
  await enterWithReferences(ctx, agent, [pageReference(REF_A, SECURITY_A)])
  await seedMarketReads(ctx, agent, [SECURITY_A.securityId])
  const save = (title: string) => tool(ctx, 'dailyscreen_outcome').execute({
    action: 'save', format: 'markdown', title, purpose: '测试归档', body: '复核结论',
    start: '2026-09-01', end: '2026-11-25',
  }, { callId: title, agent }) as Promise<Record<string, unknown>>
  const first = await save('首次保存')
  assert.equal(files[0], first.fileName)
  assert.match(files[1]!, /复核结论/)
  const second = await save('再次保存')
  assert.ok(second.path)
  assert.ok(second.archiveWarning)
})

test('validate 发现文件里的可见对象/区间/截至日与机器戳不一致', async () => {
  const { ctx, fs } = makeAdapter({ now: () => '2026-11-26T04:30:00.000Z' })
  const agent = fakeAgent()
  await enterWithReferences(ctx, agent, [pageReference(REF_A, SECURITY_A)])
  await seedMarketReads(ctx, agent, [SECURITY_A.securityId])
  const outcome = tool(ctx, 'dailyscreen_outcome')
  const saved = await outcome.execute({
    action: 'save',
    format: 'markdown',
    title: '可见戳核对',
    purpose: '验证可见文本与机器戳一致',
    body: '# 正文',
    start: '2026-09-01',
    end: '2026-11-25',
  }, { callId: 'outcome-visible-save', agent }) as Record<string, unknown>
  const target = String(saved.path)
  const original = fs.files.get(target)?.toString('utf8') ?? ''
  assert.match(original, /行情数据截至：2026-11-25/)
  fs.files.set(target, Buffer.from(original.replace('行情数据截至：2026-11-25', '行情数据截至：2026-11-30'), 'utf8'))
  const checked = await outcome.execute(
    { action: 'validate', path: target },
    { callId: 'outcome-visible-check', agent },
  ) as Record<string, unknown>
  assert.equal(checked.valid, false)
  assert.ok((checked.missing as string[]).includes('visibleStamp'))
})

// --- 成果 save / validate ----------------------------------------------

for (const format of ['markdown', 'html', 'docx', 'pdf'] as const) {
  test(`成果 save+validate 以 ${format} 保存并读回戳与可见正文`, async () => {
    const { ctx, fs } = makeAdapter({ now: () => '2026-11-26T04:30:00.000Z' })
    const agent = fakeAgent()
    await enterWithReferences(ctx, agent, [pageReference(REF_A, SECURITY_A)])
    await seedMarketReads(ctx, agent, [SECURITY_A.securityId])
    const outcome = tool(ctx, 'dailyscreen_outcome')
    const saved = await outcome.execute({
      action: 'save',
      format,
      title: '浦发银行区间观察',
      purpose: '留存这次区间分析',
      body: '# 结论\n\n- 区间表现稳定\n\n请结合覆盖阅读。',
      start: '2026-09-01',
      end: '2026-11-25',
    }, { callId: `outcome-save-${format}`, agent }) as Record<string, unknown>

    assert.equal(saved.action, 'save')
    const targetPath = String(saved.path)
    assert.ok(path.isAbsolute(targetPath), `返回实际工作区路径：${targetPath}`)
    assert.ok(fs.files.has(targetPath), '成果文件已写入假文件系统')
    assert.equal(saved.operation, 'create')
    const validation = saved.validation as { valid: boolean; missing: string[] }
    assert.deepEqual(validation.missing, [])
    assert.equal(validation.valid, true)
    const stamp = saved.stamp as Record<string, unknown>
    assert.equal(stamp.format, format)

    // 生成的文件里能解析出同一份机器戳。
    const bytes = fs.files.get(targetPath)!
    const { extractOutcomeText } = await import('../src/host/outcome-files.ts')
    const text = extractOutcomeText(format, new Uint8Array(bytes))
    assert.ok(text !== null)
    const parsed = parseOutcomeMarker(text)
    assert.ok(parsed !== null)
    assert.equal(parsed?.generatedAt, '2026-11-26T04:30:00.000Z')
    assert.deepEqual(validateOutcomeStamp(parsed, format).missing, [])

    // validate 动作按同一路径读回。
    const checked = await outcome.execute({ action: 'validate', path: targetPath }, { callId: 'outcome-validate', agent }) as Record<string, unknown>
    assert.equal(checked.valid, true)
    assert.equal(checked.format, format)
  })
}

test('成果 save 失败时返回可重试的真实原因和实际尝试路径', async () => {
  const fs = fakeFs()
  const failure = new OutcomeFileFailure(
    'file-write-failed',
    '保存成果失败（C:\\workspace\\dailyscreen\\outcomes\\x.md）：FS_PERMISSION_DENIED 权限不足',
    '确认路径在工作区内、目录可写后按原内容重试',
    'C:\\workspace\\dailyscreen\\outcomes\\x.md',
  )
  const { ctx } = makeAdapter({ writer: makeInjectedWriter(fs, failure) })
  const agent = fakeAgent()
  await enterWithReferences(ctx, agent, [pageReference(REF_A, SECURITY_A)])
  await seedMarketReads(ctx, agent, [SECURITY_A.securityId])
  const outcome = tool(ctx, 'dailyscreen_outcome')
  const result = await outcome.execute({
    action: 'save',
    format: 'markdown',
    title: '保存失败',
    purpose: '验证权限失败提示',
    body: '# 正文',
    start: '2026-09-01',
    end: '2026-11-25',
    path: 'C:\\workspace\\dailyscreen\\outcomes\\x.md',
  }, { callId: 'outcome-fail', agent }) as { error: { code: string; message: string; nextStep?: string } }
  assert.equal(result.error.code, 'file-write-failed')
  assert.match(result.error.message, /x\.md/)
  assert.match(result.error.nextStep ?? '', /重试/)
  assert.equal((result.error as { retryable?: boolean }).retryable, true)
})

test('成果 validate 对缺失戳的文件返回缺失项；不存在时返回 file-read-failed', async () => {
  const { ctx, fs } = makeAdapter()
  const agent = fakeAgent()
  await enterWithReferences(ctx, agent, [pageReference(REF_A, SECURITY_A)])
  const outcome = tool(ctx, 'dailyscreen_outcome')
  const fakePath = 'C:\\workspace\\note.md'
  fs.files.set(fakePath, Buffer.from('# 只有正文，没有戳\n', 'utf8'))
  fs.kinds.set(fakePath, 'file')

  const invalid = await outcome.execute(
    { action: 'validate', path: fakePath },
    { callId: 'outcome-invalid', agent },
  ) as Record<string, unknown>
  assert.equal(invalid.valid, false)
  assert.ok((invalid.missing as string[]).includes('stamp'))
  assert.match(String(invalid.nextStep), /补全|重新保存/)

  const missing = await outcome.execute(
    { action: 'validate', path: 'C:\\workspace\\missing.md' },
    { callId: 'outcome-missing', agent },
  ) as { error: { code: string } }
  assert.equal(missing.error.code, 'file-read-failed')
})

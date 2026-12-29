/**
 * 工单 02 的 Host 接线测试：`dailyscreen_read kind=market` 的引用范围与行情口径，
 * 以及 `dailyscreen_outcome` 的 prepare/save/validate 与实际文件回读。
 *
 * 全部使用假 Core 和假 Host 文件服务：不启动 Python worker，
 * 也不写真实工作区。真实宿主链路由隔离 Web/桌面验收覆盖。
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'

import {
  buildContextRefLine,
  type CollaborationScope,
  type CollaborationSession,
  type PageReference,
  type PageReferenceBinding,
} from '../src/contracts/collaboration.ts'
import type { Actor, Command, ExecuteResult, JsonObject, Receipt } from '../src/contracts/protocol.ts'
import { parseOutcomeMarker, validateOutcomeStamp } from '../src/contracts/outcome.ts'
import { CollaborationAdapter, type CollaborationAgent, type CollaborationCore } from '../src/host/collaboration.ts'
import type { ToolDefinitionLike } from '../src/host/collaboration-tools.ts'
import type { FileSystemLike, FsTargetLike } from '../src/host/outcome-writer.ts'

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
  return { id, status: 'idle', session: { header: { cwd } } }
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

function fakeSession(): CollaborationSession {
  return {
    sessionId: 'session-1',
    title: null,
    linkedAt: '2026-11-25T00:00:00.000Z',
    hold: { state: 'none', reason: null, heldAt: null, releasedAt: null },
    parentSessionId: null,
    children: [],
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
        if (options.scope) all[0]!.object = { ...all[0]!.object, kind: 'securities', securities: options.scope.securities }
        references.set(payload.nativeMessageId, all.filter((reference) => payload.contextRefs.includes(reference.refId)))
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
      if (kind === 'collaboration.session') return { session: fakeSession() }
      if (kind === 'monitoring.daily.creation' && input?.export) {
        return { markdown: '# 规则比较\n\n<示例>\n', snapshot: 'fixed' }
      }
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

// --- 假文件系统 --------------------------------------------------------

interface FakeFs extends FileSystemLike {
  files: Map<string, Buffer>
  readText(target: FsTargetLike): Promise<string>
}

function fakeFs(): FakeFs {
  const files = new Map<string, Buffer>()
  function save(target: FsTargetLike, bytes: Buffer) {
    const operation = files.has(target.displayPath) ? 'update' as const : 'create' as const
    files.set(target.displayPath, bytes)
    return { operation }
  }
  const resolve = async (target: string, opts?: { cwd?: string }): Promise<FsTargetLike> => {
    const absolute = path.isAbsolute(target) ? path.normalize(target) : path.resolve(opts?.cwd ?? process.cwd(), target)
    return { displayPath: absolute, targetKey: absolute }
  }
  return {
    files,
    resolve,
    processPath: (target) => target.displayPath,
    async stat(target) {
      const display = target.displayPath
      if (files.has(display)) return { type: 'file', size: files.get(display)?.length }
      return undefined
    },
    async writeText(target, content) {
      return save(target, Buffer.from(content, 'utf8'))
    },
    async writeBytes(target, data) {
      return save(target, Buffer.from(data))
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

// --- Adapter 装配 -------------------------------------------------------

function makeAdapter(options: {
  archiveResearch?: (name: string, bytes: Uint8Array) => Promise<unknown>
  analysis?: AnalysisHandler
  withInput?: boolean
  scope?: CollaborationScope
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

async function enterResearch(ctx: FakeContext, agent: FakeAgent, messageId = 'message-1'): Promise<void> {
  const message = {
    id: messageId,
    role: 'user',
    content: [{ type: 'text', text: '请分析。' }],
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

test('普通会话从批次目录回放整批、续读表现，或单独用明确清单', async () => {
  const { ctx, calls } = makeAdapter()
  const exec = { callId: 'review', agent: fakeAgent() }
  const read = tool(ctx, 'dailyscreen_read')
  const period = { start: '2026-09-01', end: '2026-09-12' }
  const batch = { asOf: '2026-09-01T14:30:00+08:00', batchId: 'original-batch' }
  await read.execute({ kind: 'importItems', ...period }, exec)
  await read.execute({ kind: 'batch', ...batch }, exec)
  await read.execute({ kind: 'performance', ...batch, end: period.end, offset: 2, snapshot: 'abc', groupBy: 'selection' }, exec)
  await read.execute({ kind: 'performance', securityIds: [SECURITY_A.securityId], basis: 'signal',
    asOf: period.start, end: period.end }, exec)
  assert.deepEqual(calls.find(c => c.kind === 'stats.import.items')?.input,
    { ...period, research: true, metric: 'batches', limit: 20, offset: 0 })
  assert.deepEqual(calls.find(c => c.kind === 'import.research-batch')?.input,
    { ...batch, research: true, limit: 20, offset: 0 })
  assert.deepEqual(calls.filter(c => c.kind === 'stats.performance').map(c => c.input), [
    { ...batch, research: true, end: period.end, limit: 5, offset: 2, snapshot: 'abc', groupBy: 'selection' },
    { securityIds: [SECURITY_A.securityId], asOf: period.start, end: period.end, basis: 'signal', limit: 5, offset: 0, brief: true },
  ])
  for (const invalid of [
    { kind: 'batch', ...batch, securityIds: [] },
    { kind: 'performance', asOf: period.start, end: period.end },
    { kind: 'batch', ...batch, securityIds: ['unknown'] },
  ]) {
    const denied = await read.execute(invalid, exec) as { error: { code: string } }
    assert.equal(denied.error.code, 'invalid-input')
  }
})

test('复盘从历史池摘要开始，指标组合透传，引用、空集合与子任务都不能扩围', async () => {
  const { ctx, calls } = makeAdapter()
  const agent = fakeAgent()
  const exec = { agent, callId: 'aggregate' }
  const read = tool(ctx, 'dailyscreen_read')
  const options = {
    start: '2026-09-01', end: '2026-09-10', groupBy: 'observation',
    metrics: [{ id: 'windowVolume', version: 1, params: { n: 2, m: 5 }, output: 'ratio', key: 'v' }],
    fields: ['v', 'returnPct'], where: [{ field: 'v', op: 'gte', value: 1.1 }], orderBy: 'v', direction: 'asc',
  }
  await read.execute({ kind: 'poolReview', ...options }, exec)
  await enterWithReferences(ctx, agent, [pageReference(REF_A, SECURITY_A)])
  await read.execute({ kind: 'poolReview', supplement: true, filter: { groupId: 'g' }, limit: 200 }, exec)
  for (const ids of [[], [SECURITY_B.securityId]]) {
    const result = await read.execute({ kind: 'poolReview', securityIds: ids, supplement: true }, exec)
    assert.ok((result as { error: unknown }).error)
  }
  const child = { id: 'unassigned', session: { header: { origin: 'subagent' } } }
  const denied = await read.execute({ kind: 'poolReview' }, { agent: child, callId: 'child' })
  assert.equal((denied as {error: {code: string}}).error.code, 'input-not-ready')
  assert.deepEqual(calls.filter(c => c.kind === 'stats.pool-review').map(c => c.input), [
    { ...options, research: true, limit: 3 },
    { securityIds: [SECURITY_A.securityId], limit: 10, groupId: 'g' },
  ])
})

test('普通复盘默认不展开行情或逐股表现，显式明细保留完整分页，超限不切半页', async () => {
  const { ctx, calls } = makeAdapter()
  const exec = { agent: fakeAgent(), callId: 'small' }
  const read = tool(ctx, 'dailyscreen_read')
  const market = { kind: 'market', securityId: SECURITY_A.securityId }
  const summary = await read.execute(market, exec) as JsonObject
  assert.ok(summary.statistics)
  assert.equal(summary.barCount, 52)
  assert.ok(!('bars' in summary) && !('window' in summary))
  const page = await read.execute({ ...market, view: 'detail', limit: 15 }, exec) as JsonObject
  assert.ok(Array.isArray(page.bars) && page.window)
  const perf = { kind: 'performance', asOf: '2026-09-01', end: '2026-09-10', batchId: 'a', limit: 100 }
  await read.execute(perf, exec)
  await read.execute({ ...perf, view: 'detail' }, exec)
  assert.deepEqual(calls.filter(c => c.kind === 'stats.performance').map(c => [c.input?.brief, c.input?.limit]), [[true, 10], [undefined, 10]])
  const big = makeAdapter({ analysis: input => ({ ...defaultAnalysis(input), bars: ['x'.repeat(33000)] }) })
  const refused = await tool(big.ctx, 'dailyscreen_read').execute({ ...market, view: 'detail' }, exec)
  assert.equal((refused as { error: {code: string} }).error.code, 'response-too-large')
  assert.ok(!JSON.stringify(refused).includes('xxxx'))
})

test('日评先看原发布范围内的汇总，详情锚定发布，批量走势必须显式请求', async () => {
  const { ctx, calls } = makeAdapter()
  const agent = fakeAgent()
  const exec = { agent, callId: 'daily' }
  const monitor = tool(ctx, 'dailyscreen_monitor')
  const trends = { action: 'hub', request: { op: 'trends', securityIds: [SECURITY_A.securityId] } }
  await monitor.execute(trends, exec)
  assert.ok(!calls.some(c => c.kind === 'monitoring.daily.hub'))
  await monitor.execute({ ...trends, view: 'detail' }, exec)
  await monitor.execute({ action: 'hub', request: { op: 'catalog' } }, exec)
  assert.deepEqual(calls.filter(c => c.kind === 'monitoring.daily.hub').map(c => c.input),
    [trends.request, { op: 'catalog', brief: true }])
  await enterWithReferences(ctx, agent, [pageReference(REF_A, SECURITY_A)])
  const args = { action: 'daily', date: '2026-11-13' }
  await monitor.execute(args, exec)
  await monitor.execute({ ...args, view: 'detail' }, exec)
  await monitor.execute({ ...args, view: 'detail', evaluationId: 'daily-1', offset: 2 }, exec)
  const base = { targetDate: args.date, securityIds: [SECURITY_A.securityId] }
  assert.deepEqual(calls.filter(c => c.kind === 'monitoring.daily.results').map(c => c.input),
    [{ ...base, brief: true }, { ...base, evaluationId: 'daily-1', itemLimit: 3, itemOffset: 2 }])
})

test('明细、历史与后续表现遵守引用，supplement 和空范围不能放大权限', async () => {
  const { ctx, calls } = makeAdapter()
  const agent = fakeAgent()
  await enterWithReferences(ctx, agent, [pageReference(REF_A, SECURITY_A)])
  const exec = { agent, callId: 'scoped-history' }
  const read = tool(ctx, 'dailyscreen_read')
  const range = { start: '2026-09-01', end: '2026-09-10', supplement: true }
  await read.execute({ kind: 'importItems', ...range }, exec)
  await read.execute({ kind: 'classificationItems', ...range, detail: 'states', stateAt: range.start }, exec)
  await read.execute({ kind: 'observationItems', ...range, filter: { groupId: 'g1' } }, exec)
  await read.execute({ kind: 'securityHistory', ...range, securityId: SECURITY_A.securityId }, exec)
  await read.execute({ kind: 'performance', ...range, batchId: 'fixed', asOf: range.start }, exec)
  const scoped = calls.filter(call => call.kind?.startsWith('stats.'))
  assert.equal(scoped.length, 5)
  for (const call of scoped) assert.deepEqual(call.input?.securityIds, [SECURITY_A.securityId])
  assert.equal(scoped[1]?.input?.stateAt, range.start)
  assert.equal(scoped[2]?.input?.kind, 'members')
  assert.equal(scoped[2]?.input?.groupId, 'g1')
  for (const kind of ['securityHistory', 'performance', 'observationItems']) {
    const denied = await read.execute({ kind, ...range, securityId: SECURITY_B.securityId,
      securityIds: [SECURITY_B.securityId] }, exec) as { error: { code: string, nextStep: string } }
    assert.equal(denied.error.code, 'out-of-scope')
    assert.doesNotMatch(denied.error.nextStep, /supplement/)
  }
  const child = { id: 'child-no-assignment', session: { header: { origin: 'subagent' } } }
  const denied = await read.execute({ kind: 'batch', batchId: 'fixed', asOf: range.start, supplement: true },
    { agent: child, callId: 'denied' }) as { error: { code: string } }
  assert.equal(denied.error.code, 'input-not-ready')
  assert.equal(calls.filter(call => call.kind?.startsWith('stats.')).length, 5)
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
  assert.match(denied.error.nextStep ?? '', /supplement=true/)
  assert.equal(calls.filter((call) => call.kind === 'market.analysis').length, before)
  const comparison = await read.execute(
    { kind: 'market', securityId: SECURITY_B.securityId, supplement: true },
    { callId: 'compare', agent },
  ) as { scope: { source: string } }
  assert.equal(comparison.scope.source, 'supplement')
})

test('kind=market 旧标记不授予权限也不缩小普通研究范围', async () => {
  const { ctx } = makeAdapter()
  const agent = fakeAgent()
  await enterResearch(ctx, agent)
  const read = tool(ctx, 'dailyscreen_read')

  const allowed = await read.execute(
    { kind: 'market', securityId: SECURITY_B.securityId, start: '2026-09-01', end: '2026-11-25' },
    { callId: 'market-delivery', agent },
  ) as Record<string, unknown>
  assert.deepEqual((allowed.scope as Record<string, unknown>).source, 'query')
  assert.equal(allowed.available, true)

  const other = await read.execute(
    { kind: 'market', securityId: '600519.SH' }, { callId: 'market-delivery-out', agent },
  ) as { scope: { source: string } }
  assert.equal(other.scope.source, 'query')
})

test('kind=market 普通会话可读取明确指定的证券', async () => {
  const { ctx } = makeAdapter()
  const agent = fakeAgent()
  const read = tool(ctx, 'dailyscreen_read')
  const result = await read.execute(
    { kind: 'market', securityId: SECURITY_A.securityId },
    { callId: 'market-none', agent },
  ) as { scope: { source: string } }
  assert.equal(result.scope.source, 'query')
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
  await enterWithReferences(ctx, agent, [pageReference(REF_A, SECURITY_A)])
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
  const { ctx, fs } = makeAdapter()
  fs.writeText = async () => {
    throw Object.assign(new Error('权限不足'), { code: 'FS_PERMISSION_DENIED' })
  }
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

test('普通会话的规则比较导出使用原规则快照，写后读回 Markdown 和独立 HTML', async () => {
  const { adapter, ctx, fs, calls } = makeAdapter()
  try {
    const agent = fakeAgent()
    await enterResearch(ctx, agent)
    const rule = { definition: { id: 'pullback' }, snapshot: 'fixed' }
    for (const format of ['markdown', 'html']) {
      const result = await tool(ctx,'dailyscreen_outcome').execute({ action:'comparison', rule, format },
        {agent, callId: 'export-'+format}) as {path:string;validation:{valid:boolean}}
      assert.ok(result.validation.valid)
      const content = fs.files.get(result.path)!.toString('utf8')
      assert.ok(content.includes(format === 'html' ? '&lt;示例&gt;' : '<示例>'))
    }
    assert.deepEqual(calls.find(c=>c.kind==='monitoring.daily.creation')?.input,
      {sessionId:agent.id, rule, export:true})
  } finally { adapter.dispose() }
})

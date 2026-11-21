/**
 * 工单 06 研究工具的宿主接线测试：固定输入白名单、采用前的写入登记与会话范围、
 * 成果读取/选区解析的结构化失败。全部用假 Core 与假 Agent/ctx，不启动 worker。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import type {
  CollaborationInput,
  CollaborationSession,
  DeliveryReference,
} from '../src/contracts/collaboration.ts'
import type { Actor, Command, JsonObject, Receipt } from '../src/contracts/protocol.ts'
import { CollaborationAdapter, type CollaborationAgent, type CollaborationCore } from '../src/host/collaboration.ts'
import type { ToolDefinitionLike } from '../src/host/collaboration-tools.ts'

const SNAPSHOT_ID = 'snap-0123456789ab'
const SECURITY = { securityId: '600000.SH', code: '600000', name: '浦发银行' }
const TOKEN = 'dsi_0123456789abcdef'

const SNAPSHOT_REFERENCE: DeliveryReference = {
  source: 'research-snapshot',
  applied: null,
  securityCount: 1,
  securities: [SECURITY],
  snapshot: { snapshotId: SNAPSHOT_ID, capturedAt: '2026-11-21T02:00:00.000Z' },
}

const ARTIFACT_REFERENCE: DeliveryReference = {
  source: 'artifact',
  applied: null,
  securityCount: 1,
  securities: [SECURITY],
  artifact: {
    artifactId: 'artifact-0123456789ab',
    version: 1,
    objectKind: 'row',
    objectId: 'chart-1:row:1',
    objectLabel: '收盘价走势 · 2026-11-13',
    title: '区间收盘结构报告',
    snapshotId: SNAPSHOT_ID,
  },
}

const SECURITY_REFERENCE: DeliveryReference = {
  source: 'security-detail',
  applied: null,
  securityCount: 1,
  securities: [SECURITY],
}

function fakeReceipt(requestId: string): Receipt {
  return {
    requestId,
    commandName: 'test.command',
    actorId: 'test',
    status: 'committed',
    createdAt: '2026-11-21T00:00:00.000Z',
  }
}

function fakeInput(reference: DeliveryReference): CollaborationInput {
  return {
    inputId: 'input-1',
    sessionId: 'session-1',
    nativeMessageId: 'message-1',
    deliveryId: 'delivery-1',
    parentInputId: null,
    scope: { kind: 'security', label: '600000 浦发银行', securities: [SECURITY], filters: null, groupId: null },
    reference,
    authorization: { kind: 'delegation', actorId: 'session-1', delegatedAt: '2026-11-21T00:00:00.000Z' },
    createdAt: '2026-11-21T00:00:00.000Z',
  }
}

function fakeSession(): CollaborationSession {
  return {
    sessionId: 'session-1',
    title: null,
    linkedAt: '2026-11-21T00:00:00.000Z',
    hold: { state: 'none', reason: null, heldAt: null, releasedAt: null },
    parentSessionId: null,
    children: [],
    deliveryCount: 1,
    inputCount: 1,
    inflightWrites: 0,
    pendingConflicts: 0,
  }
}

interface RecordedCall {
  method: 'read' | 'execute' | 'receipt'
  kind?: string
  input?: JsonObject
  requestId?: string
  actor?: Actor
  command?: Command
}

interface FakeContext {
  on(event: string, listener: (...args: unknown[]) => unknown): () => void
  get(name: string): unknown
  listeners: Map<string, Array<(...args: unknown[]) => unknown>>
  tools: ToolDefinitionLike[]
  emit(event: string, ...args: unknown[]): unknown
}

interface FakeAgent extends CollaborationAgent {
  status: 'idle' | 'running'
  cancel: (cause: unknown, options?: { keepInbox?: boolean }) => void
  whenIdle: () => Promise<void>
  runMaintenance: <T>(task: (signal: AbortSignal) => Promise<T>) => Promise<T>
}

function fakeAgent(id: string): FakeAgent {
  return {
    id,
    status: 'idle',
    session: { header: {} },
    ctx: {},
    cancel() {},
    async whenIdle() {},
    runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
      return task(new AbortController().signal)
    },
  }
}

function fakeContext(services: Record<string, unknown> = {}): FakeContext {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const tools: ToolDefinitionLike[] = []
  return {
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
    listeners,
    tools,
    emit(event, ...args) {
      const list = [...(listeners.get(event) ?? [])]
      let result: unknown = undefined
      for (const listener of list) result = listener(...args)
      return result
    },
  }
}

async function tick(count = 3): Promise<void> {
  for (let index = 0; index < count; index += 1) await new Promise<void>((resolve) => setImmediate(resolve))
}

interface AdapterHarness {
  adapter: CollaborationAdapter
  ctx: FakeContext
  calls: RecordedCall[]
}

function makeAdapter(
  reference: DeliveryReference,
  overrides: {
    execute?: (input: { requestId: string; actor: Actor; command: Command }) => Promise<unknown>
    read?: (kind: string, input?: JsonObject) => Promise<unknown>
  } = {},
): AdapterHarness {
  const calls: RecordedCall[] = []
  const core: CollaborationCore = {
    read: async (kind, input) => {
      calls.push({ method: 'read', kind, ...(input === undefined ? {} : { input }) })
      if (overrides.read !== undefined) return (await overrides.read(kind, input)) as JsonObject
      if (kind === 'collaboration.input') return { input: fakeInput(reference) } as unknown as JsonObject
      if (kind === 'collaboration.session') return { session: fakeSession() } as unknown as JsonObject
      if (kind === 'research.snapshot') {
        return {
          snapshot: { snapshotId: SNAPSHOT_ID },
          securities: [{ securityId: SECURITY.securityId, code: SECURITY.code, name: SECURITY.name }],
        } as unknown as JsonObject
      }
      return {} as JsonObject
    },
    execute: async (input) => {
      calls.push({
        method: 'execute',
        requestId: input.requestId,
        actor: input.actor,
        command: input.command,
      })
      const raw = overrides.execute === undefined
        ? {
            requestId: input.requestId,
            status: 'committed',
            receipt: fakeReceipt(input.requestId),
            result: input.command.name === 'collaboration.input.bind'
              ? { input: fakeInput(reference) }
              : input.command.name === 'research.artifact.adopt'
                ? { artifactId: 'artifact-0123456789ab', version: 1, status: 'published' }
                : {},
          }
        : await overrides.execute(input)
      const record = raw as { requestId?: string; status?: string; receipt?: Receipt | null; result?: unknown }
      return {
        requestId: record.requestId ?? input.requestId,
        status: (record.status ?? 'committed') as 'committed' | 'replayed' | 'conflict',
        receipt: record.receipt ?? fakeReceipt(input.requestId),
        result: (record.result ?? {}) as JsonObject,
      }
    },
    receipt: async (requestId) => ({ receipt: fakeReceipt(requestId), result: {} as JsonObject }),
  }
  const ctx = fakeContext()
  const adapter = new CollaborationAdapter({
    core,
    pluginRoot: process.cwd(),
    log: () => {},
    hold: { retryDelayMs: 1, idleTimeoutMs: 10 },
    preStepTimeoutMs: 30,
  })
  adapter.start(ctx as never)
  return { adapter, ctx, calls }
}

function textMessage(token = TOKEN): Record<string, unknown> {
  return {
    id: 'message-1',
    role: 'user',
    content: [{ type: 'text', text: `DailyScreen 委派\n输入依据 ${token}\n请处理。` }],
    source: 'user',
  }
}

async function enterWithDelegation(ctx: FakeContext, agent: FakeAgent): Promise<void> {
  const message = textMessage()
  ctx.emit('agent/inbox/inserted', { agent, message })
  await Promise.resolve(ctx.emit('agent/pre-step', {
    agent,
    messages: [message],
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [] })))
  await tick()
}

function tool(ctx: FakeContext, name: string): ToolDefinitionLike {
  const found = ctx.tools.find((item) => item.name === name)
  assert.ok(found !== undefined, `缺少工具 ${name}`)
  return found
}

test('研究读取把本条输入的固定快照作为白名单传给 Core', async () => {
  const { ctx, calls } = makeAdapter(SNAPSHOT_REFERENCE)
  const agent = fakeAgent('session-1')
  await enterWithDelegation(ctx, agent)
  const research = tool(ctx, 'dailyscreen_research')
  await research.execute({ action: 'read', snapshotId: SNAPSHOT_ID }, { callId: 'call-r', agent })
  const snapshotRead = calls.find((call) => call.kind === 'research.snapshot')
  assert.ok(snapshotRead !== undefined)
  assert.deepEqual(snapshotRead.input?.snapshotIds, [SNAPSHOT_ID])
  assert.equal(snapshotRead.input?.snapshotId, SNAPSHOT_ID)
  await research.execute(
    { action: 'data', snapshotId: SNAPSHOT_ID, securityId: SECURITY.securityId, limit: 50 },
    { callId: 'call-d', agent },
  )
  const dataRead = calls.find((call) => call.kind === 'research.snapshot.data')
  assert.equal(dataRead?.input?.limit, 50)
  assert.deepEqual(dataRead?.input?.snapshotIds, [SNAPSHOT_ID])
})

test('成果采用先登记写入范围，再提交命令并按真实结果结算', async () => {
  const { ctx, calls } = makeAdapter(SNAPSHOT_REFERENCE)
  const agent = fakeAgent('session-1')
  await enterWithDelegation(ctx, agent)
  const artifact = tool(ctx, 'dailyscreen_artifact')
  const result = await artifact.execute({
    action: 'adopt',
    snapshotId: SNAPSHOT_ID,
    title: '区间收盘结构报告',
    body: '正文',
    claims: [{ claimId: 'claim-1', text: '论断', evidenceRefs: ['evidence-1'] }],
    evidence: [{ evidenceId: 'evidence-1', kind: 'snapshot.security', securityId: SECURITY.securityId }],
  }, { callId: 'call-a', agent }) as { requestId?: string; status?: string }
  assert.equal(result.status, 'committed')
  const names = calls
    .filter((call) => call.method === 'execute')
    .map((call) => call.command?.name)
  const beginIndex = names.indexOf('collaboration.write.begin')
  const adoptIndex = names.indexOf('research.artifact.adopt')
  const settleIndex = names.indexOf('collaboration.write.settle')
  assert.ok(beginIndex >= 0 && adoptIndex > beginIndex && settleIndex > adoptIndex, `顺序：${names.join(',')}`)
  const begin = calls.find((call) => call.command?.name === 'collaboration.write.begin')
  assert.deepEqual(begin?.command?.input?.objects, [{ kind: 'security', id: SECURITY.securityId }])
  const adopt = calls.find((call) => call.command?.name === 'research.artifact.adopt')
  assert.equal(adopt?.command?.input?.snapshotId, SNAPSHOT_ID)
  assert.equal(adopt?.actor?.kind, 'agent')
  assert.equal(adopt?.actor?.sessionId, 'session-1')
  assert.equal(adopt?.actor?.inputId, 'input-1')
  assert.equal(result.requestId, adopt?.requestId)
})

test('成果采用拒绝输入未固定的快照且不登记任何写入', async () => {
  const { ctx, calls } = makeAdapter(SNAPSHOT_REFERENCE)
  const agent = fakeAgent('session-1')
  await enterWithDelegation(ctx, agent)
  const before = calls.filter((call) => call.method === 'execute').length
  const result = await tool(ctx, 'dailyscreen_artifact').execute({
    action: 'adopt',
    snapshotId: 'snap-ffffffffffff',
    title: '报告',
    body: '正文',
    claims: [{ text: '论断' }],
    evidence: [{ kind: 'snapshot' }],
  }, { callId: 'call-x', agent }) as { error?: { code?: string } }
  assert.equal(result.error?.code, 'snapshot-not-fixed')
  assert.equal(calls.filter((call) => call.method === 'execute').length, before)
})

test('成果读取与选区分页都带固定快照白名单；选区必须带明确版本', async () => {
  const { ctx, calls } = makeAdapter(SNAPSHOT_REFERENCE)
  const agent = fakeAgent('session-1')
  await enterWithDelegation(ctx, agent)
  const artifact = tool(ctx, 'dailyscreen_artifact')
  await artifact.execute({ action: 'read', artifactId: 'artifact-0123456789ab' }, { callId: 'c-r', agent })
  const read = calls.find((call) => call.kind === 'research.artifact')
  assert.deepEqual(read?.input?.snapshotIds, [SNAPSHOT_ID])
  const missing = await artifact.execute({
    action: 'resolve',
    artifactId: 'artifact-0123456789ab',
    objectKind: 'chart',
    objectId: 'chart-1',
  }, { callId: 'c-m', agent }) as { error?: { code?: string } }
  assert.equal(missing.error?.code, 'invalid-input')
  await artifact.execute({
    action: 'resolve',
    artifactId: 'artifact-0123456789ab',
    version: 1,
    objectKind: 'row',
    objectId: 'chart-1:row:1',
  }, { callId: 'c-r', agent })
  const selection = calls.find((call) => call.kind === 'research.selection')
  assert.equal(selection?.input?.version, 1)
  assert.deepEqual(selection?.input?.snapshotIds, [SNAPSHOT_ID])
})

test('成果续谈的输入也能读取其携带的快照，并允许在同一快照上采用新版本', async () => {
  const { ctx, calls } = makeAdapter(ARTIFACT_REFERENCE)
  const agent = fakeAgent('session-1')
  await enterWithDelegation(ctx, agent)
  await tool(ctx, 'dailyscreen_research').execute({ action: 'read', snapshotId: SNAPSHOT_ID }, { callId: 'c1', agent })
  assert.deepEqual(calls.find((call) => call.kind === 'research.snapshot')?.input?.snapshotIds, [SNAPSHOT_ID])
  const result = await tool(ctx, 'dailyscreen_artifact').execute({
    action: 'adopt',
    snapshotId: SNAPSHOT_ID,
    artifactId: 'artifact-0123456789ab',
    title: '第二版',
    body: '正文',
    claims: [{ text: '论断' }],
    evidence: [{ kind: 'snapshot' }],
  }, { callId: 'c2', agent }) as { status?: string }
  assert.equal(result.status, 'committed')
  assert.ok(calls.some((call) => call.command?.name === 'research.artifact.adopt'))
})

test('普通证券交付没有研究快照时读取工具给出可定位原因', async () => {
  const { ctx, calls } = makeAdapter(SECURITY_REFERENCE)
  const agent = fakeAgent('session-1')
  await enterWithDelegation(ctx, agent)
  const result = await tool(ctx, 'dailyscreen_research').execute(
    { action: 'list' },
    { callId: 'c1', agent },
  ) as { error?: { code?: string; nextStep?: string } }
  assert.equal(result.error?.code, 'input-missing')
  assert.match(result.error?.nextStep ?? '', /成果/)
  assert.equal(calls.some((call) => call.method === 'read' && call.kind === 'research.snapshots'), false)
})

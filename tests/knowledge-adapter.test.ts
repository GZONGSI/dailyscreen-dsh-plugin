/**
 * 工单 07 的知识工具与动态方法 Skill 接线测试：只给关联会话注册方法 Skill、
 * 发现/采用分开、修订/停用后替换或移除，以及写入命令真的走 Core。
 * 全部用假 Core/假 Agent/假 Skills，不启动 worker。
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

const ARTIFACT_REFERENCE: DeliveryReference = {
  source: 'artifact',
  applied: null,
  securityCount: 1,
  securities: [SECURITY],
  artifact: {
    artifactId: 'artifact-0123456789ab',
    version: 1,
    objectKind: 'row',
    objectId: 'chart-close:row:2',
    objectLabel: '收盘价走势 · 2026-11-13',
    title: '区间收盘结构报告',
    snapshotId: SNAPSHOT_ID,
  },
}

const SCOPE = {
  kind: 'security' as const,
  label: '600000 浦发银行',
  securities: [SECURITY],
  filters: null,
  groupId: null,
}

const PLAIN_REFERENCE: DeliveryReference = {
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
    createdAt: '2026-11-22T00:00:00.000Z',
  }
}

function fakeInput(sessionId = 'session-1'): CollaborationInput {
  return {
    inputId: 'input-1',
    sessionId,
    nativeMessageId: 'message-1',
    deliveryId: 'delivery-1',
    parentInputId: null,
    scope: SCOPE,
    reference: ARTIFACT_REFERENCE,
    authorization: { kind: 'delegation', actorId: sessionId, delegatedAt: '2026-11-22T00:00:00.000Z' },
    createdAt: '2026-11-22T00:00:00.000Z',
  }
}

function fakeSession(sessionId = 'session-1'): CollaborationSession {
  return {
    sessionId,
    title: null,
    linkedAt: '2026-11-22T00:00:00.000Z',
    hold: { state: 'none', reason: null, heldAt: null, releasedAt: null },
    parentSessionId: null,
    children: [],
    deliveryCount: 1,
    inputCount: 1,
    inflightWrites: 0,
    pendingConflicts: 0,
  }
}

interface RegisteredSkill {
  name: string
  description: string
  content: string
  source: string
  invocation: { modelInvocable: boolean; userInvocable: boolean }
}

interface FakeCandidate {
  name: string
  description: string
  source: string
  provider: string
  rank: number
  locator: unknown
  metadata?: Record<string, unknown>
  invocation: { modelInvocable: boolean; userInvocable: boolean }
}

interface FakeDefinition extends FakeCandidate {
  content: string
}

interface FakeProvider {
  name: string
  list(options: unknown): Promise<readonly FakeCandidate[] | { candidates: readonly FakeCandidate[]; complete: boolean }>
  get(candidate: FakeCandidate, options: unknown): Promise<FakeDefinition | undefined>
}

/**
 * 模拟 rc.5 Skills registry 的关键行为：目录按 revision 缓存，`invalidate()` 后才重新
 * 发现；`get()` 从缓存目录取到的 candidate 加载，因此能复现“发现 v1、加载时已 v2”。
 */
function fakeSkillService(): {
  registered: Map<string, RegisteredSkill>
  providers: Map<string, FakeProvider>
  register: (skill: RegisteredSkill) => () => void
  registerProvider: (create: (control: { signal: AbortSignal; invalidate: () => void }) => FakeProvider) => () => void
  list: () => Promise<FakeCandidate[]>
  get: (name: string) => Promise<FakeDefinition | undefined>
  invalidations: () => number
} {
  const registered = new Map<string, RegisteredSkill>()
  const providers = new Map<string, FakeProvider>()
  let cached: FakeCandidate[] | null = null
  let invalidations = 0
  const service = {
    registered,
    providers,
    register(skill: RegisteredSkill) {
      registered.set(skill.name, skill)
      return () => {
        if (registered.get(skill.name) === skill) registered.delete(skill.name)
      }
    },
    registerProvider(create: (control: { signal: AbortSignal; invalidate: () => void }) => FakeProvider) {
      const control = {
        signal: new AbortController().signal,
        invalidate: () => {
          invalidations += 1
          cached = null
        },
      }
      const provider = create(control)
      providers.set(provider.name, provider)
      cached = null
      return () => {
        providers.delete(provider.name)
        cached = null
      }
    },
    async list(): Promise<FakeCandidate[]> {
      if (cached !== null) return cached
      const found: FakeCandidate[] = []
      for (const provider of providers.values()) {
        const output = await provider.list({})
        const candidates: readonly FakeCandidate[] = Array.isArray(output)
          ? output as unknown as readonly FakeCandidate[]
          : (output as { candidates: readonly FakeCandidate[] }).candidates
        found.push(...candidates)
      }
      cached = found
      return found
    },
    async get(name: string): Promise<FakeDefinition | undefined> {
      const candidate = (await service.list()).find((item) => item.name === name)
      if (candidate === undefined) return undefined
      const provider = providers.get(candidate.provider)
      return provider?.get(candidate, {})
    },
    invalidations: () => invalidations,
  }
  return service
}

function fakeAgent(id: string, skills: ReturnType<typeof fakeSkillService> | null): CollaborationAgent {
  return {
    id,
    status: 'idle',
    session: { header: {} },
    ctx: skills === null
      ? {}
      : {
          get(name: string) {
            return name === 'skills' ? skills : undefined
          },
        },
    cancel() {},
    async whenIdle() {},
    runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
      return task(new AbortController().signal)
    },
  }
}

interface MethodState {
  name: string
  title: string
  description: string
  conditions: string
  version: number
  body: string
  previousBody?: string
  disabled?: boolean
}

function methodItem(method: MethodState): Record<string, unknown> {
  return {
    kind: 'method',
    name: method.name,
    title: method.title,
    description: method.description,
    status: method.disabled ? 'disabled' : 'active',
    currentVersion: method.version,
    versionCount: 1,
    scope: { conditions: method.conditions, securityIds: [], start: null, end: null, topic: null },
    sources: [{ kind: 'artifact', label: '区间收盘结构报告', artifactId: 'artifact-0123456789ab', version: 1 }],
    cases: [{ kind: 'selection', label: '区间收盘结构报告 v1 · 收盘价走势 · 2026-11-13' }],
    author: {
      kind: 'agent',
      identity: 'ai_judgment',
      actorId: 'session-1',
      sessionId: 'session-1',
      inputId: 'input-1',
      toolCallId: 'call-1',
    },
    digest: `digest-${method.version}`,
    createdAt: '2026-11-22T00:00:00.000Z',
    updatedAt: '2026-11-22T00:00:00.000Z',
    adoptionCount: 0,
    nextStep: '在本次输入 adopt',
  }
}

interface RecordedCall {
  method: 'read' | 'execute' | 'receipt'
  kind?: string
  input?: JsonObject
  requestId?: string
  command?: Command
  actor?: Actor
}

interface FakeContext {
  on(event: string, listener: (...args: unknown[]) => unknown): () => void
  get(name: string): unknown
  emit(event: string, ...args: unknown[]): unknown
  tools: Map<string, ToolDefinitionLike>
}

function makeContext(): FakeContext {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const tools = new Map<string, ToolDefinitionLike>()
  return {
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
      }
    },
    get(name) {
      if (name === 'tools') {
        return {
          register(definition: ToolDefinitionLike) {
            tools.set(definition.name, definition)
            return () => {
              tools.delete(definition.name)
            }
          },
        }
      }
      return undefined
    },
    emit(event, ...args) {
      let result: unknown
      for (const listener of [...(listeners.get(event) ?? [])]) result = listener(...args)
      return result
    },
    tools,
  }
}

function makeAdapter(options: {
  methods: MethodState[]
  execute?: (input: { requestId: string; actor: Actor; command: Command }) => unknown
  receipt?: (requestId: string) => Promise<{ receipt: Receipt; result: JsonObject }>
  read?: (kind: string, input: JsonObject | undefined, next: () => Promise<JsonObject>) => Promise<JsonObject>
}): { adapter: CollaborationAdapter; ctx: FakeContext; calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  const defaultRead = async (kind: string, input?: JsonObject): Promise<JsonObject> => {
    if (kind === 'collaboration.input') {
      return { input: fakeInput(typeof input?.sessionId === 'string' ? input.sessionId : 'session-1') } as unknown as JsonObject
    }
    if (kind === 'collaboration.session') {
      const sessionId = typeof input?.sessionId === 'string' ? input.sessionId : 'session-1'
      return { session: fakeSession(sessionId), inputs: [], writes: [] } as unknown as JsonObject
    }
    if (kind === 'collaboration.overview') {
      return {
        sessions: [{ ...fakeSession() }],
        conflicts: [],
        writes: [],
        factsRevision: '0:0',
      } as unknown as JsonObject
    }
    if (kind === 'research.knowledge.list') {
      const all = options.methods.filter((method) => method.disabled !== true).map(methodItem)
      const offset = typeof input?.offset === 'number' ? input.offset : 0
      const limit = typeof input?.limit === 'number' ? input.limit : 20
      return {
        items: all.slice(offset, offset + limit),
        total: all.length,
        offset,
        limit,
      } as unknown as JsonObject
    }
    if (kind === 'research.knowledge') {
      const name = typeof input?.name === 'string' ? input.name : ''
      const method = options.methods.find((item) => item.name === name)
      if (method === undefined) return { knowledge: {}, version: {} } as unknown as JsonObject
      const requested = typeof input?.version === 'number' ? input.version : method.version
      const body = requested === method.version ? method.body : method.previousBody ?? ''
      const versionStatus = requested === method.version && method.disabled === true ? 'disabled' : 'active'
      return {
        knowledge: methodItem(method),
        version: {
          ...methodItem(method),
          version: requested,
          status: versionStatus,
          body,
          isCurrent: requested === method.version,
        },
        history: [],
        historyTotal: method.version,
        historyTruncated: false,
        adoptions: [],
      } as unknown as JsonObject
    }
    return {} as JsonObject
  }
  const core: CollaborationCore = {
    read: async (kind, input) => {
      calls.push({ method: 'read', kind, ...(input === undefined ? {} : { input }) })
      const next = () => defaultRead(kind, input)
      return options.read === undefined ? next() : options.read(kind, input, next)
    },
    execute: async (input) => {
      calls.push({
        method: 'execute',
        requestId: input.requestId,
        actor: input.actor,
        ...(input.command === undefined ? {} : { command: input.command }),
      })
      const override = options.execute?.(input)
      if (override !== undefined) {
        const raw = await override as {
          requestId?: string
          status?: string
          receipt?: Receipt | null
          result?: unknown
        }
        return {
          requestId: raw.requestId ?? input.requestId,
          status: (raw.status ?? 'committed') as 'committed' | 'replayed' | 'conflict',
          receipt: raw.receipt ?? fakeReceipt(input.requestId),
          result: (raw.result ?? {}) as JsonObject,
        }
      }
      if (input.command.name === 'collaboration.deliver') {
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: {
            delivery: {
              deliveryId: 'delivery-1',
              requestId: input.requestId,
              sessionId: 'session-1',
              label: '600000 浦发银行',
              token: TOKEN,
              draftText: 'draft',
              createdAt: '2026-11-22T00:00:00.000Z',
              state: 'pending',
              inputId: null,
              nativeMessageId: null,
            },
            session: fakeSession(),
          },
        } as unknown as { requestId: string; status: 'committed'; receipt: Receipt; result: JsonObject }
      }
      if (input.command.name === 'collaboration.input.bind') {
        return {
          requestId: input.requestId,
          status: 'committed',
          receipt: fakeReceipt(input.requestId),
          result: { input: fakeInput() },
        } as unknown as { requestId: string; status: 'committed'; receipt: Receipt; result: JsonObject }
      }
      const result = input.command.name === 'research.knowledge.adopt'
        ? {
            adoption: {
              adoptionId: 'adoption-0123456789ab',
              kind: 'method',
              name: 'range-breadth',
              version: 1,
              body: '第一版方法正文',
              contentDigest: 'digest-1',
              sessionId: 'session-1',
              inputId: 'input-1',
            },
            knowledge: methodItem(options.methods[0] ?? {
              name: 'range-breadth', title: '区间广度复盘', description: '', conditions: '', version: 1, body: '',
            }),
            alreadyAdopted: false,
          }
        : { name: input.command.input?.name, currentVersion: 1, status: 'active' }
      return {
        requestId: input.requestId,
        status: 'committed',
        receipt: fakeReceipt(input.requestId),
        result: result as unknown as JsonObject,
      } as unknown as { requestId: string; status: 'committed'; receipt: Receipt; result: JsonObject }
    },
    receipt: options.receipt ?? (async (requestId) => ({ receipt: fakeReceipt(requestId), result: {} as JsonObject })),
  }
  const ctx = makeContext()
  const adapter = new CollaborationAdapter({
    core,
    pluginRoot: process.cwd(),
    log: () => {},
    hold: { retryDelayMs: 1, idleTimeoutMs: 10 },
    preStepTimeoutMs: 50,
  })
  adapter.start(ctx as never)
  return { adapter, ctx, calls }
}

async function tick(count = 6): Promise<void> {
  for (let index = 0; index < count; index += 1) await new Promise<void>((resolve) => setImmediate(resolve))
}

function textMessage(): Record<string, unknown> {
  return {
    id: 'message-1',
    role: 'user',
    content: [{ type: 'text', text: `DailyScreen 委派\n输入依据 ${TOKEN}\n请处理。` }],
    source: 'user',
  }
}

/** 走真实的 deliver → 原生消息 → pre-step 路径，建立关联与本次输入的 activeInput。 */
async function deliverAndBind(
  adapter: CollaborationAdapter,
  ctx: FakeContext,
  agent: CollaborationAgent,
): Promise<void> {
  const delivered = await adapter.deliver({
    sessionId: agent.id,
    label: '600000 浦发银行',
    scope: SCOPE,
    reference: ARTIFACT_REFERENCE,
  })
  const token = delivered.delivery.token
  const message = {
    id: `message-${agent.id}`,
    role: 'user',
    content: [{ type: 'text', text: `DailyScreen 委派\n输入依据 ${token}\n请处理。` }],
    source: 'user',
  }
  ctx.emit('agent/inbox/inserted', { agent, message })
  const decision = await ctx.emit('agent/pre-step', {
    agent,
    messages: [message],
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal((decision as { kind?: string } | undefined)?.kind, 'enter')
  await tick()
}

/** 模拟宿主下一次 pre-step：方法目录缓存只在此时失效并换成当前版本。 */
async function nextStep(adapter: CollaborationAdapter, ctx: FakeContext, agent: CollaborationAgent): Promise<void> {
  const decision = await ctx.emit('agent/pre-step', {
    agent,
    messages: [],
    turn: 2,
    step: 2,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal((decision as { kind?: string } | undefined)?.kind, 'enter')
  await tick()
}

function knowledgeTool(ctx: FakeContext): ToolDefinitionLike {
  const tool = ctx.tools.get('dailyscreen_knowledge')
  assert.ok(tool !== undefined, '缺少 dailyscreen_knowledge 工具')
  return tool
}

test('方法 Skill 只提供给关联会话，发现给版本与适用条件，加载给正文与采用要求', async () => {
  const methods: MethodState[] = [{
    name: 'range-breadth',
    title: '区间广度复盘',
    description: '先看涨跌分布，再看换手。',
    conditions: '日线覆盖完整；换手率缺失时只说明不推断。',
    version: 1,
    body: '1. 读取固定输入的区间统计。\n2. 对照涨跌分布与换手率。',
  }]
  const { adapter, ctx } = makeAdapter({ methods })
  const linkedSkills = fakeSkillService()
  const ordinarySkills = fakeSkillService()
  const linked = fakeAgent('session-1', linkedSkills)
  const ordinary = fakeAgent('session-1-other', ordinarySkills)
  await deliverAndBind(adapter, ctx, linked)
  ctx.emit('agent/created', { agent: ordinary })
  await tick()

  const skillName = 'dailyscreen-method-range-breadth'
  const candidate = (await linkedSkills.list()).find((item) => item.name === skillName)
  assert.ok(candidate !== undefined, '关联会话应看到动态方法 Skill')
  assert.match(candidate.description, /v1/)
  assert.match(candidate.description, /适用条件/)
  const methodSkill = await linkedSkills.get(skillName)
  assert.ok(methodSkill !== undefined)
  assert.match(methodSkill.content, /读取固定输入的区间统计/)
  assert.match(methodSkill.content, /action="adopt"/)
  assert.match(methodSkill.content, /version=1/)
  assert.doesNotMatch(methodSkill.content, /<skill_content/, '宿主会包 <skill_content>，正文不要重复包一层')
  assert.ok(linkedSkills.registered.has('dailyscreen-knowledge'))
  assert.equal(ordinarySkills.registered.size, 0, '普通会话不注册领域 Skill')
  assert.equal(ordinarySkills.providers.size, 0, '普通会话不注册方法 provider')
  adapter.dispose()
})

test('采用经 Core 记录输入、版本与内容，并返回实际正文', async () => {
  const methods: MethodState[] = [{
    name: 'range-breadth',
    title: '区间广度复盘',
    description: '',
    conditions: '日线覆盖完整。',
    version: 1,
    body: '第一版方法正文',
  }]
  const { adapter, ctx, calls } = makeAdapter({ methods })
  const agent = fakeAgent('session-1', fakeSkillService())
  await deliverAndBind(adapter, ctx, agent)
  const result = await knowledgeTool(ctx).execute(
    { action: 'adopt', kind: 'method', name: 'range-breadth', version: 1 },
    { callId: 'call-adopt', agent },
  ) as { result?: { adoption?: { body?: string; sessionId?: string } } }
  const adopt = calls.find((call) => call.command?.name === 'research.knowledge.adopt')
  assert.equal(adopt?.command?.input?.kind, 'method')
  assert.equal(adopt?.command?.input?.name, 'range-breadth')
  assert.equal(adopt?.command?.input?.version, 1)
  assert.equal(adopt?.actor?.sessionId, 'session-1')
  assert.equal(adopt?.actor?.inputId, 'input-1')
  assert.equal(result.result?.adoption?.body, '第一版方法正文')
  assert.equal(result.result?.adoption?.sessionId, 'session-1')
  adapter.dispose()
})

test('发现 v1 后修订/停用，加载返回重新发现提示；下一次 pre-step 才换成新版本或移除', async () => {
  const methods: MethodState[] = [{
    name: 'range-breadth',
    title: '区间广度复盘',
    description: '',
    conditions: '日线覆盖完整。',
    version: 1,
    body: '第一版方法正文',
  }]
  const { adapter, ctx } = makeAdapter({
    methods,
    execute: (input) => {
      if (input.command.name === 'research.knowledge.revise') {
        const target = methods[0]
        if (target !== undefined) {
          target.previousBody = target.body
          target.version = 2
          target.body = '第二版方法正文'
        }
        return {
          result: {
            kind: 'method', name: 'range-breadth', title: '区间广度复盘', description: '',
            status: 'active', currentVersion: 2, versionCount: 2,
            scope: { conditions: '日线覆盖完整。', securityIds: [], start: null, end: null, topic: null },
            sources: [], cases: [], author: { identity: 'ai_judgment' },
            digest: 'digest-2', createdAt: '2026-11-22T00:00:00.000Z',
            updatedAt: '2026-11-22T00:00:00.000Z', adoptionCount: 0, nextStep: '',
            changed: true,
          },
        }
      }
      if (input.command.name === 'research.knowledge.disable') {
        const target = methods[0]
        if (target !== undefined) target.disabled = true
        return {
          result: {
            kind: 'method', name: 'range-breadth', status: 'disabled', currentVersion: 2,
            changed: true, nextStep: '',
          },
        }
      }
      return undefined
    },
  })
  const skills = fakeSkillService()
  const agent = fakeAgent('session-1', skills)
  await deliverAndBind(adapter, ctx, agent)
  const skillName = 'dailyscreen-method-range-breadth'
  assert.match((await skills.get(skillName))?.content ?? '', /第一版方法正文/)

  const revised = await knowledgeTool(ctx).execute(
    {
      action: 'revise',
      kind: 'method',
      name: 'range-breadth',
      title: '区间广度复盘',
      description: '修订后的方法摘要。',
      body: '第二版方法正文',
      scope: { conditions: '日线覆盖完整。', securityIds: [], start: null, end: null, topic: null },
      sources: [{ kind: 'artifact', artifactId: 'artifact-0123456789ab', version: 1 }],
      cases: [{ kind: 'selection', artifactId: 'artifact-0123456789ab', version: 1, objectKind: 'row', objectId: 'chart-close:row:2' }],
      expectedVersion: 1,
    },
    { callId: 'call-revise', agent },
  ) as { error?: { code?: string; message?: string } }
  assert.equal(revised.error, undefined, `修订失败：${JSON.stringify(revised.error)}`)
  await tick()
  // 发现与加载之间发生修订：不能静默返回新版正文。
  const stale = await skills.get(skillName)
  assert.match(stale?.content ?? '', /需要重新发现/)
  assert.match(stale?.content ?? '', /第 2 版/)
  assert.doesNotMatch(stale?.content ?? '', /第一版方法正文/)
  assert.doesNotMatch(stale?.content ?? '', /第二版方法正文/)

  await nextStep(adapter, ctx, agent)
  assert.match((await skills.get(skillName))?.content ?? '', /第二版方法正文/)

  await knowledgeTool(ctx).execute(
    { action: 'disable', kind: 'method', name: 'range-breadth', expectedVersion: 2 },
    { callId: 'call-disable', agent },
  )
  await tick()
  const disabled = await skills.get(skillName)
  assert.match(disabled?.content ?? '', /已停用/)
  assert.match(disabled?.content ?? '', /重新发现/)
  assert.doesNotMatch(disabled?.content ?? '', /第二版方法正文/)

  await nextStep(adapter, ctx, agent)
  assert.equal((await skills.list()).some((item) => item.name === skillName), false, '停用后下一次目录不再列出方法')
  assert.equal(await skills.get(skillName), undefined)
  adapter.dispose()
})

test('全部有效方法都能进入宿主 Skill 目录，不再截取前 30 个', async () => {
  const methods: MethodState[] = Array.from({ length: 101 }, (_, index) => ({
    name: `method-${index}`,
    title: `方法 ${index}`,
    description: '',
    conditions: '日线覆盖完整。',
    version: 1,
    body: `方法 ${index} 的正文`,
  }))
  const { adapter, ctx } = makeAdapter({ methods })
  const skills = fakeSkillService()
  const agent = fakeAgent('session-1', skills)
  await deliverAndBind(adapter, ctx, agent)
  const candidates = await skills.list()
  assert.equal(candidates.length, 101, '101 个有效方法都应被发现')
  assert.ok(candidates.some((item) => item.name === 'dailyscreen-method-method-100'))
  adapter.dispose()
})

test('知识写入超时先查回执；有回执按原 requestId 返回 replayed', async () => {
  let seenRequestId = ''
  const { adapter, ctx } = makeAdapter({
    methods: [],
    execute: (input) => {
      if (input.command.name === 'research.knowledge.create') {
        seenRequestId = input.requestId
        throw Object.assign(new Error('worker 60s 内没有回应 execute'), { code: 'request-timeout' })
      }
      return undefined
    },
    receipt: async (requestId) => ({
      receipt: { ...fakeReceipt(requestId), commandName: 'research.knowledge.create', actorId: 'session-1' },
      result: { saved: true, knowledge: 'range-breadth' } as JsonObject,
    }),
  })
  const agent = fakeAgent('session-1', fakeSkillService())
  await deliverAndBind(adapter, ctx, agent)
  const result = await knowledgeTool(ctx).execute(
    {
      action: 'create',
      kind: 'method',
      name: 'timeout-method',
      title: '超时方法',
      description: '验证回执身份',
      body: '步骤',
      scope: { conditions: '日线覆盖完整。' },
      sources: [{ kind: 'artifact', artifactId: 'artifact-0123456789ab', version: 1 }],
      cases: [{ kind: 'selection', artifactId: 'artifact-0123456789ab', version: 1, objectKind: 'row', objectId: 'chart-close:row:2' }],
    },
    { callId: 'call-timeout-create', agent },
  ) as { requestId?: string; status?: string; result?: { saved?: boolean } }
  assert.equal(result.status, 'replayed')
  assert.equal(result.requestId, seenRequestId)
  assert.equal(result.result?.saved, true)
  adapter.dispose()
})

test('知识写入超时且没有回执时返回自动生成的 requestId，供按原身份核对', async () => {
  let seenRequestId = ''
  const { adapter, ctx } = makeAdapter({
    methods: [],
    execute: (input) => {
      if (input.command.name === 'research.knowledge.create') {
        seenRequestId = input.requestId
        throw Object.assign(new Error('worker 已退出'), { code: 'worker-exited' })
      }
      return undefined
    },
    receipt: async () => {
      throw Object.assign(new Error('没有回执'), { code: 'receipt-not-found' })
    },
  })
  const agent = fakeAgent('session-1', fakeSkillService())
  await deliverAndBind(adapter, ctx, agent)
  const result = await knowledgeTool(ctx).execute(
    {
      action: 'create',
      kind: 'method',
      name: 'unknown-method',
      title: '未知结果方法',
      description: '验证错误回显身份',
      body: '步骤',
      scope: { conditions: '日线覆盖完整。' },
      sources: [{ kind: 'artifact', artifactId: 'artifact-0123456789ab', version: 1 }],
      cases: [{ kind: 'selection', artifactId: 'artifact-0123456789ab', version: 1, objectKind: 'row', objectId: 'chart-close:row:2' }],
    },
    { callId: 'call-unknown-create', agent },
  ) as { requestId?: string; error?: { code?: string; message?: string; nextStep?: string; requestId?: string } }
  assert.equal(result.error?.code, 'write-unknown')
  assert.ok(seenRequestId.length > 0)
  assert.equal(result.requestId, seenRequestId)
  assert.equal(result.error?.requestId, seenRequestId)
  assert.match(result.error?.nextStep ?? '', new RegExp(seenRequestId))
  adapter.dispose()
})

test('停用前开始的目录读取迟到返回，也不会把已停用方法重新列出来', async () => {
  const methods: MethodState[] = [{
    name: 'range-breadth',
    title: '区间广度复盘',
    description: '',
    conditions: '日线覆盖完整。',
    version: 1,
    body: '第一版方法正文',
  }]
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  let started: () => void = () => {}
  const startedGate = new Promise<void>((resolve) => { started = resolve })
  let delayed = false
  const { adapter, ctx } = makeAdapter({
    methods,
    read: async (kind, input, next) => {
      if (kind === 'research.knowledge.list' && !delayed) {
        delayed = true
        started()
        await gate
      }
      return next()
    },
    execute: (input) => {
      if (input.command.name === 'research.knowledge.disable') {
        methods[0]!.disabled = true
        return { result: { kind: 'method', name: 'range-breadth', status: 'disabled', currentVersion: 1, changed: true, nextStep: '' } }
      }
      return undefined
    },
  })
  const skills = fakeSkillService()
  const agent = fakeAgent('session-1', skills)
  await deliverAndBind(adapter, ctx, agent)
  const listing = skills.list()
  await startedGate
  await knowledgeTool(ctx).execute(
    { action: 'disable', kind: 'method', name: 'range-breadth', expectedVersion: 1 },
    { callId: 'call-disable-race', agent },
  )
  release()
  const candidates = await listing
  assert.equal(candidates.some((item) => item.name === 'dailyscreen-method-range-breadth'), false)
  adapter.dispose()
})

test('插件停用后，在途方法正文读取不再返回或注册 Skill', async () => {
  const methods: MethodState[] = [{
    name: 'range-breadth',
    title: '区间广度复盘',
    description: '',
    conditions: '日线覆盖完整。',
    version: 1,
    body: '第一版方法正文',
  }]
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  let started: () => void = () => {}
  const startedGate = new Promise<void>((resolve) => { started = resolve })
  let delayed = false
  const { adapter, ctx } = makeAdapter({
    methods,
    read: async (kind, input, next) => {
      if (kind === 'research.knowledge' && !delayed) {
        delayed = true
        started()
        await gate
      }
      return next()
    },
  })
  const skills = fakeSkillService()
  const agent = fakeAgent('session-1', skills)
  await deliverAndBind(adapter, ctx, agent)
  const loading = skills.get('dailyscreen-method-range-breadth')
  await startedGate
  adapter.dispose()
  release()
  assert.equal(await loading, undefined)
  assert.equal(skills.providers.size, 0)
})

test('创建知识时未提供适用条件/来源/案例在工具边界就被拒绝', async () => {
  const { adapter, ctx, calls } = makeAdapter({ methods: [] })
  const agent = fakeAgent('session-1', fakeSkillService())
  await deliverAndBind(adapter, ctx, agent)
  const before = calls.filter((call) => call.method === 'execute').length
  const result = await knowledgeTool(ctx).execute(
    { action: 'create', kind: 'knowledge', name: 'breadth-note' },
    { callId: 'call-bad', agent },
  ) as { error?: { code?: string } }
  assert.equal(result.error?.code, 'invalid-input')
  assert.equal(calls.filter((call) => call.method === 'execute').length, before)
  adapter.dispose()
})

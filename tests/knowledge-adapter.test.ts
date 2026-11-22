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

function fakeSkillService(): {
  registered: Map<string, RegisteredSkill>
  register: (skill: RegisteredSkill) => () => void
} {
  const registered = new Map<string, RegisteredSkill>()
  return {
    registered,
    register(skill: RegisteredSkill) {
      registered.set(skill.name, skill)
      return () => {
        if (registered.get(skill.name) === skill) registered.delete(skill.name)
      }
    },
  }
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
}): { adapter: CollaborationAdapter; ctx: FakeContext; calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  const core: CollaborationCore = {
    read: async (kind, input) => {
      calls.push({ method: 'read', kind, ...(input === undefined ? {} : { input }) })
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
        const items = options.methods.filter((method) => method.disabled !== true).map(methodItem)
        return { items, total: items.length, offset: 0, limit: 100 } as unknown as JsonObject
      }
      if (kind === 'research.knowledge') {
        const name = typeof input?.name === 'string' ? input.name : ''
        const version = typeof input?.version === 'number' ? input.version : 0
        const method = options.methods.find((item) => item.name === name && item.version === version)
          ?? options.methods.find((item) => item.name === name)
        if (method === undefined) return { knowledge: {}, version: {} } as unknown as JsonObject
        return {
          knowledge: methodItem(method),
          version: { ...methodItem(method), body: method.body, isCurrent: true },
          history: [],
          adoptions: [],
        } as unknown as JsonObject
      }
      return {} as JsonObject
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
    receipt: async (requestId) => ({ receipt: fakeReceipt(requestId), result: {} as JsonObject }),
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

function knowledgeTool(ctx: FakeContext): ToolDefinitionLike {
  const tool = ctx.tools.get('dailyscreen_knowledge')
  assert.ok(tool !== undefined, '缺少 dailyscreen_knowledge 工具')
  return tool
}

test('方法 Skill 只注册给关联会话，并带最近正文与采用要求', async () => {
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

  const methodSkill = linkedSkills.registered.get('dailyscreen-method-range-breadth')
  assert.ok(methodSkill !== undefined, '关联会话应看到动态方法 Skill')
  assert.match(methodSkill.description, /v1/)
  assert.match(methodSkill.description, /适用条件/)
  assert.match(methodSkill.content, /读取固定输入的区间统计/)
  assert.match(methodSkill.content, /action="adopt"/)
  assert.match(methodSkill.content, /version=1/)
  assert.ok(linkedSkills.registered.has('dailyscreen-knowledge'))
  assert.equal(ordinarySkills.registered.size, 0, '普通会话不注册方法或领域 Skill')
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

test('修订后动态方法 Skill 换成新版本，停用后被移除', async () => {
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
  assert.match(skills.registered.get('dailyscreen-method-range-breadth')?.content ?? '', /第一版方法正文/)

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
  assert.match(skills.registered.get('dailyscreen-method-range-breadth')?.content ?? '', /第二版方法正文/)

  await knowledgeTool(ctx).execute(
    { action: 'disable', kind: 'method', name: 'range-breadth', expectedVersion: 2 },
    { callId: 'call-disable', agent },
  )
  await tick()
  assert.equal(skills.registered.has('dailyscreen-method-range-breadth'), false, '停用后方法 Skill 被移除')
  adapter.dispose()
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

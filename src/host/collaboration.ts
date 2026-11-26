/**
 * 协作 Adapter：把 DSH 的原生 Session 接到 DailyScreen 的协作领域。
 *
 * 职责边界（见 docs/architecture.md 第 4 节与 `.local/probe/05/wiring-report.md`）：
 * - Session、原生队列、执行、模型审批、子代理创建归 DSH；这里只保存「显式关联」、
 *   每条输入固定的领域依据、手动挂起的原生控制，以及在途写入/冲突的编排。
 * - `agent/inbox/inserted` 是非等待通知，只能用来**先**把 `dsi_` 标记绑到 Core；
 *   真正的执行前闸门是 `agent/pre-step`，在那里等待绑定落库并核对。
 * - `pre-step` 的 reject 会结算掉已领取消息，所以**挂起绝不能靠 reject**：持久挂起靠
 *   `cancel(..., {keepInbox:true})` + `runMaintenance` 占住领取（见 collaboration-hold）。
 * - 工具只在关联会话中可见（root ctx 注册 + `when` 内存白名单），Execute 侧的身份
 *   由这里从真实 agent/callId 填入，Core 不接受模型自报。
 *
 * 本文件不 import 宿主包：宿主服务（tools/skills/sessionController）一律按结构化切片
 * 可选读取，缺服务时降级并记录，普通 DSH 会话不受影响。
 * @module host/collaboration
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type {
  BlockedExecutionsResult,
  ChooseConflictRequest,
  CollaborationConflict,
  CollaborationConflictResult,
  CollaborationDeliverResult,
  CollaborationDelivery,
  CollaborationInput,
  CollaborationOverview,
  CollaborationScope,
  CollaborationSession,
  CollaborationSessionRead,
  CollaborationSessionsResult,
  CollaborationTargetSession,
  CollaborationWrite,
  ContextRefView,
  DeliveryReference,
  DeliveryRequest,
  DomainReceiptEnvelope,
  DailyscreenDecideArgs,
  DailyscreenMonitorArgs,
  DailyscreenNoteArgs,
  DailyscreenOutcomeArgs,
  DailyscreenReadArgs,
  DomainToolResult,
  FixReferenceRequest,
  FixReferenceResult,
  HoldRequest,
  HoldResult,
  MarketPeriod,
  MonitoringReferenceFilter,
  NativeHoldOutcome,
  OutcomePrepareView,
  OutcomeSaveView,
  OutcomeValidateView,
  PageObjectKind,
  PageObjectRef,
  PageReference,
  PageReferenceBinding,
  PageReferenceConditions,
  ResumeResult,
  ScopeFilters,
  ScopeView,
  WriteObjectRef,
} from '../contracts/collaboration.ts'
import {
  buildContextRefLine,
  buildDeliveryDraft,
  contextRefIds,
  deliveryTokens,
  COLLABORATION_ERRORS,
} from '../contracts/collaboration.ts'
import {
  buildOutcomeFileName,
  buildOutcomeStamp,
  isOutcomeDate,
  isOutcomeSecurityId,
  MAX_OUTCOME_BODY,
  MAX_OUTCOME_OBJECTS,
  MAX_OUTCOME_PURPOSE,
  MAX_OUTCOME_TITLE,
  OUTCOME_DEFAULT_DIRECTORY,
  OUTCOME_FORMATS,
  outcomeFormatOfPath,
  outcomeMarkerLine,
  outcomeStampText,
  parseOutcomeMarker,
  validateOutcomeStamp,
  type OutcomeFormat,
  type OutcomeObjectInput,
  type OutcomeStamp,
  type OutcomeValidationResult,
} from '../contracts/outcome.ts'
import { isRecord, type Actor, type Command, type ExecuteResult, type JsonObject, type Receipt } from '../contracts/protocol.ts'
import { KNOWLEDGE_LIST_PAGE, type DailyscreenArtifactArgs, type DailyscreenKnowledgeArgs, type DailyscreenResearchArgs } from '../contracts/research.ts'
import { createKnowledgeToolDefinition, type KnowledgeToolHost } from './knowledge-tools.ts'
import { HoldController, isResumeSignal, type HeldAgent } from './collaboration-hold.ts'
import { extractOutcomeText, renderOutcomeFile } from './outcome-files.ts'
import {
  createOutcomeFileWriter,
  OutcomeFileFailure,
  readOutcomeFile,
  type FileSystemLike,
  type OutcomeReadResult,
  type OutcomeWriteRequest,
  type OutcomeWriteResult,
  type OutcomeWriterEnvironment,
  type SandboxPolicyServiceLike,
  type SandboxProviderLike,
} from './outcome-writer.ts'
import type { SubprocessService } from './subprocess.ts'

// 响应类型以契约为真源；这里只做转出，避免 Host 与 Client 各造一份。
export type {
  BlockedExecutionsResult,
  CollaborationConflictResult,
  CollaborationDeliverResult,
  CollaborationSessionsResult,
  DomainReceiptEnvelope,
  HoldResult,
  ResumeResult,
} from '../contracts/collaboration.ts'
import {
  CollaborationToolFailure,
  createCollaborationToolDefinitions,
  type CollaborationToolExecution,
  type CollaborationToolHost,
  type ToolDefinitionLike,
} from './collaboration-tools.ts'
import { createResearchToolDefinitions, type ResearchToolHost } from './research-tools.ts'
import { HttpError } from './http.ts'

/** 工作台调用的 Actor：由 Host 填写，浏览器不能伪造。 */
const WEB_ACTOR: Actor = { id: 'web-panel', label: 'DailyScreen 工作台', kind: 'human' }

/** Host 自己发起的系统动作（登记子代理、恢复关联）。 */
const HOST_ACTOR: Actor = { id: 'dailyscreen-host', label: 'DailyScreen Host', kind: 'system' }

/** 单次工具调用等待输入依据落库的默认上限。 */
const DEFAULT_PRE_STEP_TIMEOUT_MS = 10_000

/** 阻断记录最多保留的条数（内存诊断用；持久事实在 Core）。 */
const MAX_BLOCKED_RECORDS = 50

/** 页面对象引用不可用的诊断记录上限（内存；绝不进用户主界面文案）。 */
const MAX_CONTEXT_ISSUES = 50

/** 成果校验的必需字段（返回给模型，说明 prepare/save 会核对什么）。 */
const OUTCOME_REQUIRED_FIELDS: string[] = [
  'generatedAt',
  'generatedAtReadable',
  'timezone',
  'title',
  'purpose',
  'requestedRange',
  'objects',
  'objectIdentity',
  'objectRequestedRange',
  'actualRange',
  'marketDataAsOf',
]

/** 引用可指向的页面对象种类；与契约 `PageObjectKind` 一致，用于请求体前置校验。 */
const PAGE_OBJECT_KINDS: readonly PageObjectKind[] = ['security', 'candidate', 'observation-group']

/** 引用插入来源；与契约 `PageReferenceSource` 一致，用于请求体前置校验。 */
const PAGE_REFERENCE_SOURCES: readonly PageReferenceConditions['source'][] = [
  'security-detail',
  'candidate-list',
  'observation-list',
]

/** 共享方法 Skill provider 的名称（每个会话层一个）。 */
const METHOD_PROVIDER_NAME = 'dailyscreen-methods'
/** 方法目录分页上限；只防无限循环，不再限制实际可加载的方法数。 */
const MAX_METHOD_LIST_PAGES = 1000

/** 协作 Adapter 需要的 Core 面；由 `PluginRuntime` 的薄包装提供。 */
export interface CollaborationCore {
  read(kind: string, input?: JsonObject): Promise<JsonObject>
  execute(input: { requestId: string; actor: Actor; command: Command }): Promise<ExecuteResult>
  receipt(requestId: string): Promise<{ receipt: Receipt; result: JsonObject }>
}

/** 宿主 SessionHeader 的结构切片。 */
interface SessionHeaderLike {
  readonly origin?: string
  readonly parentSession?: string
  readonly cwd?: string
}

/** 宿主 Agent 的结构切片；可选成员避免依赖具体宿主包版本。 */
export interface CollaborationAgent {
  readonly id: string
  readonly status?: 'idle' | 'running'
  readonly session?: { readonly header?: SessionHeaderLike }
  readonly ctx?: AgentContextLike
  cancel?: (cause: unknown, options?: { keepInbox?: boolean }) => void
  whenIdle?: () => Promise<void>
  runMaintenance?: <T>(task: (signal: AbortSignal) => Promise<T>) => Promise<T>
  readonly inbox?: HeldAgent['inbox']
  send?: HeldAgent['send']
}

/** Agent ctx 上的 Skills 面（见 wiring-report 第 3 条）。 */
interface SkillInvocationPolicyLike {
  modelInvocable: boolean
  userInvocable: boolean
}

interface SkillCandidateLike {
  name: string
  description: string
  whenToUse?: string
  invocation: SkillInvocationPolicyLike
  source: string
  provider: string
  rank: number
  locator: unknown
  metadata?: Record<string, unknown>
}

interface SkillDefinitionLike {
  name: string
  description: string
  whenToUse?: string
  invocation: SkillInvocationPolicyLike
  source: string
  provider: string
  content: string
}

interface SkillProviderLike {
  name: string
  list(options: unknown): Promise<readonly SkillCandidateLike[] | { candidates: readonly SkillCandidateLike[]; complete: boolean }>
  get(candidate: SkillCandidateLike, options: unknown): Promise<SkillDefinitionLike | undefined>
}

interface SkillProviderControlLike {
  signal: AbortSignal
  invalidate(): void
}

interface SkillsService {
  register(skill: {
    name: string
    description: string
    content: string
    /** 运行期注册的来源；rc.5 的 skill 装载会校验它存在。 */
    source: string
    invocation: { modelInvocable: boolean; userInvocable: boolean }
  }): (() => void) | { dispose(): void } | void
  /**
   * rc.5 的公开 provider 接口。方法 Skill 用它把「发现时的版本」留在目录缓存里，
   * 加载时再核对当前版本；只在 runtime 注册会直接按名字替换正文，无法区分二者。
   */
  registerProvider?(
    create: (control: SkillProviderControlLike) => SkillProviderLike,
  ): (() => void) | { dispose(): void } | void
}

interface AgentContextLike {
  skills?: SkillsService
  get?: (name: string) => unknown
}

interface MethodScopeLike {
  conditions?: unknown
  securityIds?: unknown
  start?: unknown
  end?: unknown
  topic?: unknown
}

/** root ctx 的结构切片：只声明本 Adapter 用到的成员。 */
export interface CollaborationHostContext {
  on?: (event: string, listener: (...args: never[]) => unknown) => unknown
  get?: (name: string) => unknown
}

/** 宿主 `tools` 服务的结构切片。 */
interface ToolsService {
  register(
    definition: ToolDefinitionLike,
    options?: { when?: (context: { agent: CollaborationAgent }) => boolean | Promise<boolean> },
  ): (() => void) | { dispose(): void } | void
}

/** 宿主 `sessionController` 的结构切片（summary 没有 title）。 */
interface SessionControllerService {
  resolveAgent?: (sessionId: string) => Promise<{ agent?: CollaborationAgent }>
  list(
    request: { cursor?: string },
    signal: AbortSignal,
  ): Promise<{ items: Array<{ sessionId?: unknown; updatedAt?: unknown; running?: unknown }> }>
}

/** 关联的内存投影；持久事实在 Core。 */
interface LinkState {
  linkedAt: string
  parentSessionId: string | null
  hold: 'none' | 'held' | 'released'
}

/** 子会话登记结果：固定父输入与重登记所需的原生身份。 */
interface ChildLink {
  parentSessionId: string
  /** 登记时固定的父输入；父会话那会儿还没委派时为 null（之后可重登记补上）。 */
  parentInputId: string | null
  runId: string
  provider: string
  local: boolean
}

interface BindOutcome {
  ok: boolean
  inputId?: string
  reason?: string
}

interface BlockedRecord {
  at: string
  sessionId: string
  messageIds: string[]
  reason: string
}

/** 一条原生消息实际采用的只读页面对象引用（本步可用集合的一项）。 */
interface ActiveContext {
  contextRef: string
  nativeMessageId: string
}

/** 绑定一条消息的引用后的结果：可用引用与不可用原因（不抛错，原生会话继续）。 */
interface RefBindOutcome {
  /** contextRef → 已回读确认的完整引用。 */
  references: Map<string, PageReference>
  /** contextRef → 不可用原因；只做诊断，绝不阻断执行。 */
  unavailable: Map<string, string>
}

/** 页面对象引用不可用的内存诊断记录（`GET /collaboration/blocked` 的 `contextIssues`）。 */
export interface ContextIssue {
  at: string
  sessionId: string
  nativeMessageId: string
  contextRef: string
  reason: string
}

/** `GET /collaboration/blocked` 响应：pre-step 拒绝 + 引用不可用诊断（旧字段保持兼容）。 */
export interface BlockedWithContextIssues extends BlockedExecutionsResult {
  /** 只在确有引用不可用时出现；只做诊断，不进用户主界面文案。 */
  contextIssues?: ContextIssue[]
}

/** `GET /collaboration/context` 的读取键；`refId` 供按引用读取序列化文本。 */
export interface CollaborationContextQuery {
  sessionId?: string
  nativeMessageId?: string
  contextRef?: string
  refId?: string
}

/** `GET /collaboration/context` 的响应：Core 读取的只读投影。 */
export interface CollaborationContextRead {
  sessionId: string | null
  nativeMessageId: string | null
  /** 按 `refId` 读取时给出的具体引用；按消息读取时可能为 null。 */
  reference: PageReference | null
  bindings: PageReferenceBinding[]
}

/** 工具执行时的真实上下文。 */
interface ToolContext {
  sessionId: string
  /** 本输入固定的 inputId；子会话用 Core 登记的父输入，Host 不猜“最近一条”。 */
  inputId: string
  exec: CollaborationToolExecution
}

/** 一条只读依据可解析出的证券（页面对象引用或已交付范围）。 */
interface AuthorizedSecurity {
  securityId: string
  code: string | null
  name: string | null
}

/** 本次调用实际可读的证券范围。`reference` 优先于交付范围。 */
interface AuthorizedScope {
  securities: AuthorizedSecurity[]
  source: 'reference' | 'delivery'
  contextRefs: string[]
}

/**
 * 本步采用的一条监控提示引用：页面对象与固定的评估依据（评估日 + 结果 ID）。
 *
 * 只有从监控提示详情附上的引用带 `filters.monitoring`；Host 按它读回当时发布的
 * 旧结果，不重新评估、也不受后续补数或新规则版本影响。
 */
interface MonitorReferenceBinding {
  view: ContextRefView
  monitoring: MonitoringReferenceFilter
}

/** 已完成的行情读取；成果 prepare/save 只复用这里的同一份事实。 */
interface MarketReadRecord {
  at: string
  raw: JsonObject
}

function marketReadKey(
  agentId: string,
  securityId: string,
  start: string | null,
  end: string | null,
): string {
  return [agentId, securityId, start ?? '', end ?? ''].join('\n')
}

export interface CollaborationAdapterOptions {
  core: CollaborationCore
  /** 插件安装目录；用来读取随包的 `skills/dailyscreen-collaboration/SKILL.md`。 */
  pluginRoot: string
  log?: (line: string) => void
  now?: () => string
  /** 挂起状态机参数（主要给测试缩短等待）。 */
  hold?: { retryDelayMs?: number; idleTimeoutMs?: number }
  /** 执行前等待输入依据的上限；默认 10s。 */
  preStepTimeoutMs?: number
  /** 普通成果文件链路（工单 02）；缺省从 root ctx 读取宿主服务。 */
  outcome?: {
    /** 已准备的 Python 解释器；二进制格式写入时使用。未准备时返回 null。 */
    python?: () => Promise<string | null>
    /** 测试注入：替代真实宿主写入；生产不传，按当前 ctx.fs/sandbox 执行。 */
    writer?: (request: OutcomeWriteRequest) => Promise<OutcomeWriteResult>
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** HTML 成果里可见戳的转义形式；校验时两种都接受。 */
function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function errorCodeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return 'internal'
}

/** 从原生消息的 content 块取纯文本；只拼 text 块，不复制其他内容。 */
function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** 快照读取结果里的证券列表；结构不对时返回空数组，由调用方的错误路径处理。 */
function securitiesOf(snapshot: JsonObject): unknown[] {
  return asArray((snapshot as Record<string, unknown>).securities)
}

function isChildHeader(header: SessionHeaderLike | undefined): boolean {
  return header?.origin === 'subagent' && typeof header.parentSession === 'string'
}

/** 等一个 promise + 有界超时；超时不取消底层工作。 */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<{ value: T | null; timedOut: boolean }> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms)
    timer.unref?.()
  })
  try {
    const result = await Promise.race([promise, timeout])
    if (result === 'timeout') return { value: null, timedOut: true }
    return { value: result as T, timedOut: false }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * begin/settle 的**外层** execute 身份必须与领域 requestId 不同：Core 用外层 id 落回执，
 * 用 payload.requestId 识别领域写入行；两者相同会让领域命令无法再提交。
 */
function transportId(domainRequestId: string, suffix: 'begin' | 'settle'): string {
  return `write.${suffix}:${domainRequestId}`
}

/**
 * 传输类失败：命令可能已被 worker 收到并提交，只是响应没回来。此时只能按原 requestId
 * 查回执，不能当失败结算（会把已提交的写入标成 failed），也不能换身份重发。
 */
const UNKNOWN_WRITE_CODES = new Set([
  'request-timeout',
  'write-failed',
  'worker-exited',
  'stopped',
  'disposed',
  'invalid-result',
  'protocol-violation',
  'protocol-mismatch',
  'handshake-timeout',
  'spawn-failed',
  'worker-still-running',
  'stopping',
  'data-dir-busy',
])

/** 这个错误是否属于“结果未知”的传输类失败（业务错误码不在此列）。 */
function isUnknownWriteOutcome(error: unknown): boolean {
  if (error instanceof CollaborationToolFailure) return false
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && UNKNOWN_WRITE_CODES.has(code)
}

function readSkillMarkdown(path: string): { name: string; description: string; content: string } | null {
  const raw = readFileSync(path, 'utf8')
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw)
  if (match === null) throw new Error('SKILL.md 缺 frontmatter')
  const meta: Record<string, string> = {}
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (kv === null) continue
    meta[kv[1] ?? ''] = (kv[2] ?? '').trim().replace(/^["']|["']$/g, '')
  }
  const name = meta.name
  const description = meta.description
  if (name === undefined || description === undefined) throw new Error('SKILL.md frontmatter 需要 name/description')
  return { name, description, content: match[2] ?? '' }
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new HttpError(400, 'invalid-input', `缺少 ${field}（必须是非空字符串）`)
  }
  return value.trim()
}

function readDeliverRequest(body: unknown): { request: DeliveryRequest; requestId?: string } {
  if (!isRecord(body)) throw new HttpError(400, 'invalid-input', '请求体必须是 JSON 对象')
  const sessionId = requireString(body.sessionId, 'sessionId')
  const label = requireString(body.label, 'label')
  const scope = body.scope
  const reference = body.reference
  if (!isRecord(scope)) throw new HttpError(400, 'invalid-input', 'scope 必须是对象')
  if (!isRecord(reference)) throw new HttpError(400, 'invalid-input', 'reference 必须是对象')
  const requestId = body.requestId === undefined ? undefined : requireString(body.requestId, 'requestId')
  const request: DeliveryRequest = {
    sessionId,
    label,
    scope: scope as unknown as CollaborationScope,
    reference: reference as unknown as DeliveryReference,
  }
  return requestId === undefined ? { request } : { request, requestId }
}

function readHoldRequest(body: unknown): HoldRequest {
  if (!isRecord(body)) throw new HttpError(400, 'invalid-input', '请求体必须是 JSON 对象')
  return {
    sessionId: requireString(body.sessionId, 'sessionId'),
    reason: requireString(body.reason, 'reason'),
  }
}

function readSessionRequest(body: unknown): { sessionId: string } {
  if (!isRecord(body)) throw new HttpError(400, 'invalid-input', '请求体必须是 JSON 对象')
  return { sessionId: requireString(body.sessionId, 'sessionId') }
}

/**
 * `POST /collaboration/reference` 的请求体。这里只做形状与枚举的前置校验，
 * 内容摘要、会话归属等业务规则由 Core 判定（错误码原样映射）。
 */
function readFixReferenceRequest(body: unknown): FixReferenceRequest {
  if (!isRecord(body)) throw new HttpError(400, 'invalid-input', '请求体必须是 JSON 对象')
  const sessionId = requireString(body.sessionId, 'sessionId')
  const label = requireString(body.label, 'label')
  if (label.length > 200) throw new HttpError(400, 'invalid-input', 'label 长度不得超过 200')
  const object = asRecord(body.object)
  if (object === null) throw new HttpError(400, 'invalid-input', 'object 必须是对象')
  const kind = object.kind
  if (typeof kind !== 'string' || !PAGE_OBJECT_KINDS.includes(kind as PageObjectKind)) {
    throw new HttpError(400, 'invalid-input', `object.kind 必须是 ${PAGE_OBJECT_KINDS.join(' / ')} 之一`)
  }
  const id = requireString(object.id, 'object.id')
  const conditions = asRecord(body.conditions)
  if (conditions === null) throw new HttpError(400, 'invalid-input', 'conditions 必须是对象')
  const source = conditions.source
  if (typeof source !== 'string' || !PAGE_REFERENCE_SOURCES.includes(source as PageReferenceConditions['source'])) {
    throw new HttpError(400, 'invalid-input', `conditions.source 必须是 ${PAGE_REFERENCE_SOURCES.join(' / ')} 之一`)
  }
  const filters = conditions.filters
  if (filters !== undefined && filters !== null && !isRecord(filters)) {
    throw new HttpError(400, 'invalid-input', 'conditions.filters 必须是对象或 null')
  }
  const groupId = conditions.groupId
  if (groupId !== undefined && groupId !== null && typeof groupId !== 'string') {
    throw new HttpError(400, 'invalid-input', 'conditions.groupId 必须是字符串或 null')
  }
  return {
    sessionId,
    label,
    object: {
      kind: kind as PageObjectKind,
      id,
      code: typeof object.code === 'string' ? object.code : null,
      name: typeof object.name === 'string' ? object.name : null,
    },
    conditions: {
      source: source as PageReferenceConditions['source'],
      filters: (filters ?? null) as ScopeFilters | null,
      groupId: typeof groupId === 'string' ? groupId : null,
    },
  }
}

/**
 * 一个插件实例一个协作 Adapter。`start()` 注册监听与工具；`dispose()` 全部卸载。
 */
export class CollaborationAdapter implements CollaborationToolHost, ResearchToolHost, KnowledgeToolHost {
  readonly #core: CollaborationCore
  readonly #options: CollaborationAdapterOptions
  readonly #hold: HoldController
  readonly #links = new Map<string, LinkState>()
  readonly #agents = new Map<string, CollaborationAgent>()
  readonly #childLinks = new Map<string, ChildLink>()
  readonly #childRegistrations = new Map<string, Promise<boolean>>()
  /** 关联会话当前步骤授权的 inputId（普通会话；子会话用 #childLinks）。 */
  readonly #activeInputs = new Map<string, string>()
  /** inbox 插入后异步绑定的结果；pre-step 等它。 */
  readonly #bindings = new Map<string, Promise<BindOutcome>>()
  /** 原生页面对象引用的入队绑定结果；pre-step 等它（失败不 reject）。 */
  readonly #refBindings = new Map<string, Promise<RefBindOutcome>>()
  /** 本条输入实际采用的只读引用（session → 本步可用引用）；工具按此解析 contextRef。 */
  readonly #activeContexts = new Map<string, ActiveContext[]>()
  /** 本会话已完成的行情读取；成果戳必须复用同一份，不在保存时重新取数。 */
  readonly #marketReads = new Map<string, MarketReadRecord>()
  /** 页面对象引用不可用的内存诊断（最多 50 条）。 */
  readonly #contextIssues: ContextIssue[] = []
  /** 在途领域写入：requestId → 结算函数（供冲突 commit 判定 agent-still-writing）。 */
  readonly #writes = new Map<string, { promise: Promise<void>; settle: () => void }>()
  /** 已读取过的冲突：commit 时用其中的 agentWriteRequestId 对照本进程在途写入。 */
  readonly #conflicts = new Map<string, CollaborationConflict>()
  readonly #skillDisposers = new Map<string, () => void>()
  /** 每个关联会话一个共享方法 Skill provider；方法版本由 provider.get 现场核对。 */
  readonly #methodProviderDisposers = new Map<string, () => void>()
  readonly #methodProviderControls = new Map<string, () => void>()
  /** 方法写入后需要在下一次执行前清掉目录缓存的会话。 */
  readonly #methodCatalogDirty = new Set<string>()
  /** 方法版本的全局代次；迟到的读取/刷新看到代次变化就丢弃结果。 */
  #methodEpoch = 0
  /** 静态 Skill 注册的进行中标记；同会话并发 ensure 时只做一次。 */
  readonly #skillBusy = new Set<string>()
  readonly #blocked: BlockedRecord[] = []
  /** 随包分发的领域说明：协作与研究工作方法。 */
  readonly #skills: Array<{ name: string; description: string; content: string }> = []
  /** 测试注入的成果写入；生产为 null，按当前 ctx 的 fs/sandbox 执行。 */
  readonly #outcomeWriterOverride: ((request: OutcomeWriteRequest) => Promise<OutcomeWriteResult>) | null
  readonly #listeners: Array<() => void> = []
  readonly #tools: Array<() => void> = []
  #ctx: CollaborationHostContext | null = null
  #disposed = false
  #restoring: Promise<void> | null = null
  #skillsSkipped = false

  constructor(options: CollaborationAdapterOptions) {
    this.#core = options.core
    this.#options = options
    this.#outcomeWriterOverride = options.outcome?.writer ?? null
    this.#hold = new HoldController({
      log: (line) => this.#log(line),
      retryDelayMs: options.hold?.retryDelayMs,
      idleTimeoutMs: options.hold?.idleTimeoutMs,
    })
    const skills = ['dailyscreen-collaboration', 'dailyscreen-research', 'dailyscreen-knowledge']
    for (const name of skills) {
      try {
        const skill = readSkillMarkdown(join(options.pluginRoot, 'skills', name, 'SKILL.md'))
        if (skill !== null) this.#skills.push(skill)
      } catch (error) {
        // 缺 SKILL.md 只影响配套说明，领域工具仍可用。
        this.#log(`未加载 ${name} SKILL.md：${messageOf(error)}`)
      }
    }
  }

  // --- 生命周期 ---------------------------------------------------------

  /**
   * 挂到 root ctx：注册三个领域工具与全部监听。宿主服务都按可选读取，
   * 缺 `tools`/`skills` 时只降级对应能力，不阻止插件加载。
   */
  start(ctx: CollaborationHostContext): void {
    if (this.#disposed) return
    this.#ctx = ctx
    this.#registerTools()
    this.#listen('agent/created', (payload: unknown) => {
      const agent = this.#payloadAgent(payload)
      if (agent === null) return
      this.#rememberAgent(agent)
      return this.#onAgentCreated(agent)
    })
    this.#listen('agent/disposed', (payload: unknown) => {
      const agent = this.#payloadAgent(payload)
      if (agent === null) return
      this.#onAgentDisposed(agent)
    })
    this.#listen('agent/status', (payload: unknown) => {
      if (!isRecord(payload)) return
      const agent = this.#payloadAgent(payload)
      if (agent === null || typeof payload.status !== 'string') return
      this.#rememberAgent(agent)
      const status = payload.status === 'running' ? 'running' : 'idle'
      const held = this.#heldAgent(agent)
      if (held !== null) this.#hold.onStatus(held, status)
    })
    this.#listen('agent/inbox/inserted', (payload: unknown) => {
      if (!isRecord(payload)) return
      const agent = this.#payloadAgent(payload)
      const message = asRecord(payload.message)
      if (agent === null || message === null) return
      this.#rememberAgent(agent)
      this.#onInboxInserted(agent, message)
    })
    this.#listen('agent/inbox/discarded', (payload: unknown) => {
      if (!isRecord(payload)) return
      const agent = this.#payloadAgent(payload)
      const message = asRecord(payload.message)
      if (agent === null || message === null) return
      const messageId = asString(message.id)
      if (messageId !== null) {
        this.#bindings.delete(`${agent.id}:${messageId}`)
        this.#refBindings.delete(`${agent.id}:${messageId}`)
      }
    })
    this.#listen('agent/pre-step', (payload: unknown, next: unknown) =>
      this.#onPreStep(payload, next))
    this.#listen('subagent/start', (info: unknown) => {
      const record = asRecord(info)
      if (record !== null) this.#onSubagentStart(record)
    })
    this.#listen('subagent/end', (info: unknown) => {
      const record = asRecord(info)
      if (record === null) return
      this.#log(`子代理结束：child=${String(record.id ?? '')} reason=${String(record.stopReason ?? '')}`)
    })
  }

  /** 卸载监听、工具、Skills 与原生占位；幂等。 */
  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#hold.dispose()
    for (const dispose of this.#tools.splice(0)) this.#disposeOne(dispose)
    for (const dispose of this.#listeners.splice(0)) this.#disposeOne(dispose)
    for (const [, dispose] of this.#skillDisposers) this.#disposeOne(dispose)
    this.#skillDisposers.clear()
    for (const [, dispose] of this.#methodProviderDisposers) this.#disposeOne(dispose)
    this.#methodProviderDisposers.clear()
    this.#methodProviderControls.clear()
    this.#methodCatalogDirty.clear()
    this.#skillBusy.clear()
    for (const [, write] of this.#writes) write.settle()
    this.#writes.clear()
    this.#bindings.clear()
    this.#refBindings.clear()
    this.#activeContexts.clear()
    this.#contextIssues.length = 0
    this.#activeInputs.clear()
    this.#childLinks.clear()
    this.#childRegistrations.clear()
    this.#links.clear()
    this.#conflicts.clear()
    this.#agents.clear()
    this.#ctx = null
  }

  /** 诊断：最近被 pre-step 拒绝的执行（内存，最多 50 条）。 */
  blockedEvents(): readonly BlockedRecord[] {
    return this.#blocked
  }

  /** `GET /collaboration/blocked`：给协作面板解释“为什么这次没执行”。 */
  blocked(): BlockedWithContextIssues {
    const payload: BlockedWithContextIssues = {
      blocked: this.#blocked.map((record) => ({
        at: record.at,
        sessionId: record.sessionId,
        messageIds: [...record.messageIds],
        reason: record.reason,
      })),
    }
    // 引用绑定失败不是用户主界面的拦截：单独作为可选诊断透出，旧字段保持不变。
    if (this.#contextIssues.length > 0) payload.contextIssues = this.#contextIssues.map((issue) => ({ ...issue }))
    return payload
  }

  // --- 工作台路由 -------------------------------------------------------

  /** `GET /collaboration/overview`：读 Core 投影，并把关联/挂起同步回内存与原生控制。 */
  async overview(): Promise<CollaborationOverview> {
    const raw = await this.#core.read('collaboration.overview')
    const overview: CollaborationOverview = {
      sessions: asArray(raw.sessions) as unknown as CollaborationOverview['sessions'],
      conflicts: asArray(raw.conflicts) as unknown as CollaborationOverview['conflicts'],
      writes: asArray(raw.writes) as unknown as CollaborationOverview['writes'],
      // 旧 Core 没有事实版本：回空串，轮询仍按计数回退，不影响面板读取。
      factsRevision: asString(raw.factsRevision) ?? '',
    }
    this.#reconcile(overview)
    return overview
  }

  /**
   * `GET /collaboration/session?sessionId=`：单个已关联会话的投影。
   *
   * 面板主要用 `overview`；这里给诊断与「两端核对同一冲突/回执」用，读的仍是 Core
   * 的同一份事实，不在 Host 另拼一套状态。
   */
  async session(sessionId: string): Promise<CollaborationSessionRead> {
    const id = sessionId.trim()
    if (id === '') {
      throw new CollaborationToolFailure('invalid-input', 'sessionId 不能为空', '请从协作面板选择一个已关联会话')
    }
    const raw = await this.#core.read('collaboration.session', { sessionId: id })
    return {
      session: raw.session as unknown as CollaborationSessionRead['session'],
      deliveries: asArray(raw.deliveries) as unknown as CollaborationSessionRead['deliveries'],
      inputs: asArray(raw.inputs) as unknown as CollaborationSessionRead['inputs'],
      writes: asArray(raw.writes) as unknown as CollaborationSessionRead['writes'],
      conflicts: asArray(raw.conflicts) as unknown as CollaborationSessionRead['conflicts'],
    }
  }

  /** `GET /collaboration/sessions`：宿主的会话目录 + 内存关联/挂起叠加；失败不抛错。 */
  async sessions(): Promise<CollaborationSessionsResult> {
    const items: CollaborationTargetSession[] = []
    const seen = new Set<string>()
    const controller = this.#rootService<SessionControllerService>('sessionController')
    let reason: string | undefined
    if (controller === undefined || typeof controller.list !== 'function') {
      reason = '宿主未提供 sessionController；请从原生会话列表选择目标后重试'
    } else {
      const abort = new AbortController()
      let timer: NodeJS.Timeout | undefined
      const deadline = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
          abort.abort()
          resolve('timeout')
        }, 3_000)
        timer.unref?.()
      })
      try {
        const result = await Promise.race([controller.list({}, abort.signal), deadline])
        if (result === 'timeout') {
          reason = '读取宿主会话列表超时'
        } else {
          for (const summary of asArray(asRecord(result)?.items) as unknown[]) {
            const entry = asRecord(summary)
            const sessionId = entry === null ? null : asString(entry.sessionId)
            if (sessionId === null || seen.has(sessionId)) continue
            seen.add(sessionId)
            items.push(this.#targetSession(sessionId, entry))
          }
        }
      } catch (error) {
        reason = `读取宿主会话列表失败：${messageOf(error)}`
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }
    // 会话目录给不出 title（Host summary 没有），但已关联的会话必须出现在选择列表里。
    for (const sessionId of this.#links.keys()) {
      if (seen.has(sessionId)) continue
      seen.add(sessionId)
      items.push(this.#targetSession(sessionId, null))
    }
    return reason === undefined ? { items } : { items, reason }
  }

  /** `POST /collaboration/deliver`：Core 生成 token/正文；Host 只登记关联并原样返回。 */
  async deliver(body: unknown): Promise<CollaborationDeliverResult> {
    const { request, requestId } = readDeliverRequest(body)
    const result = await this.#core.execute({
      requestId: requestId ?? randomUUID(),
      actor: WEB_ACTOR,
      command: { name: 'collaboration.deliver', input: request as unknown as JsonObject },
    })
    const delivery = asRecord(result.result.delivery) as unknown as CollaborationDelivery | null
    const session = asRecord(result.result.session) as unknown as CollaborationSession | null
    if (delivery === null || session === null) {
      throw new HttpError(502, 'invalid-result', 'Core 的交付结果缺少 delivery/session')
    }
    this.#links.set(request.sessionId, {
      linkedAt: asString(session.linkedAt) ?? this.#now(),
      parentSessionId: session.parentSessionId,
      hold: session.hold.state,
    })
    const agent = this.#agents.get(request.sessionId)
    if (agent !== undefined) void this.#ensureSkill(agent).catch((error: unknown) => this.#log(`注册协作 Skill 异常：${messageOf(error)}`))
    const coreDraft = asString(delivery.draftText)
    const draftText = coreDraft
      ?? buildDeliveryDraft(request.label, request.scope, asString(delivery.token) ?? '')
    return { delivery, session, draftText }
  }

  // --- 原生页面对象引用（工单 01） --------------------------------------

  /**
   * `POST /collaboration/reference`：插入时固定页面对象与条件。
   *
   * Core 负责幂等与持久事实；Host 只登记内存关联（让只读引用会话能看到领域工具）并
   * 用契约里的 TS 实现重算序列化文本，保证模型看到的标签与浏览器/夹具逐字符一致。
   */
  async fixReference(body: unknown): Promise<FixReferenceResult> {
    const request = readFixReferenceRequest(body)
    const result = await this.#core.execute({
      requestId: `ref-${randomUUID()}`,
      actor: WEB_ACTOR,
      command: { name: 'collaboration.reference.fix', input: request as unknown as JsonObject },
    })
    const reference = asRecord(result.result.reference) as unknown as PageReference | null
    if (reference === null || asString(reference.refId) === null) {
      throw new HttpError(502, 'invalid-result', 'Core 的引用结果缺少可用的 reference')
    }
    this.#rememberReferenceSession(request.sessionId)
    return { reference, serialized: buildContextRefLine(reference) }
  }

  /**
   * `GET /collaboration/reference?refId=`：按引用读取模型可见序列化文本。
   *
   * 发送前浏览器的 codec 走这里；读不到时返回 404 `context-unavailable`，宿主保留草稿，
   * 绝不降级成不可读的文本发出去。
   */
  async fetchReference(refId: string): Promise<FixReferenceResult> {
    const raw = await this.#core.read('collaboration.context', { refId })
    const reference = asRecord(raw.reference) as unknown as PageReference | null
    if (reference === null || asString(reference.refId) === null) {
      throw new HttpError(404, 'context-unavailable', `引用 ${refId} 在 DailyScreen 中不可用；请移除引用后重新插入`)
    }
    return { reference, serialized: buildContextRefLine(reference) }
  }

  /**
   * `GET /collaboration/context`：透传 Core 的引用读取（消息 → 已绑定引用）。
   * 会话内只读：不要求本条输入已固定写入依据，也不授予任何写权限。
   */
  async context(input: CollaborationContextQuery): Promise<CollaborationContextRead> {
    const raw = await this.#core.read('collaboration.context', input as unknown as JsonObject)
    return {
      sessionId: asString(raw.sessionId) ?? null,
      nativeMessageId: asString(raw.nativeMessageId) ?? null,
      reference: asRecord(raw.reference) as unknown as PageReference | null,
      bindings: asArray(raw.bindings)
        .filter((entry): entry is Record<string, unknown> => isRecord(entry)) as unknown as PageReferenceBinding[],
    }
  }

  /** 引用固定成功后登记内存关联并补 Skill；不创建任何写入授权。 */
  #rememberReferenceSession(sessionId: string): void {
    const existing = this.#links.get(sessionId)
    const created = existing === undefined
    this.#links.set(sessionId, {
      linkedAt: existing?.linkedAt ?? this.#now(),
      parentSessionId: existing?.parentSessionId ?? null,
      hold: existing?.hold ?? 'none',
    })
    if (!created) return
    const agent = this.#agents.get(sessionId)
    if (agent !== undefined) void this.#ensureSkill(agent).catch((error: unknown) => this.#log(`注册协作 Skill 异常：${messageOf(error)}`))
  }

  /** `POST /collaboration/hold`：Core 先写持久挂起，再上原生控制。 */
  async hold(body: unknown): Promise<HoldResult> {
    const request = readHoldRequest(body)
    const result = await this.#core.execute({
      requestId: randomUUID(),
      actor: WEB_ACTOR,
      command: { name: 'collaboration.hold', input: request as unknown as JsonObject },
    })
    const session = asRecord(result.result.session) as unknown as CollaborationSession | null
    if (session === null) throw new HttpError(502, 'invalid-result', 'Core 的挂起结果缺少 session')
    this.#links.set(request.sessionId, {
      linkedAt: asString(session.linkedAt) ?? this.#now(),
      parentSessionId: session.parentSessionId,
      hold: 'held',
    })
    this.#hold.markHeld(request.sessionId)
    const native = await this.#attachNative(request.sessionId)
    return { session, native }
  }

  /** `POST /collaboration/resume`：Core 解除持久挂起，Host 结算原生占位。 */
  async resume(body: unknown): Promise<ResumeResult> {
    const { sessionId } = readSessionRequest(body)
    const result = await this.#core.execute({
      requestId: randomUUID(),
      actor: WEB_ACTOR,
      command: { name: 'collaboration.resume', input: { sessionId } },
    })
    const session = asRecord(result.result.session) as unknown as CollaborationSession | null
    if (session === null) throw new HttpError(502, 'invalid-result', 'Core 的继续结果缺少 session')
    const link = this.#links.get(sessionId)
    if (link !== undefined) link.hold = 'released'
    return { session, native: await this.#resumeNative(sessionId) }
  }

  /**
   * `POST /collaboration/conflict`：
   * - `choose`：Core 决定（人工优先且无在途时 Core 直接提交）；Host 只上原生挂起；
   * - `commit`：先拦在途（内存表），再让 Core 按最新事实收尾；成功后挂起相关会话。
   */
  async conflict(body: unknown): Promise<CollaborationConflictResult> {
    if (!isRecord(body)) throw new HttpError(400, 'invalid-input', '请求体必须是 JSON 对象')
    const action = body.action
    if (action === 'choose') {
      const conflictId = requireString(body.conflictId, 'conflictId')
      const choice = body.choice
      if (choice !== 'agent' && choice !== 'human') {
        throw new HttpError(400, 'invalid-input', 'choice 必须是 agent 或 human')
      }
      const request: ChooseConflictRequest = { conflictId, choice }
      const result = await this.#core.execute({
        requestId: randomUUID(),
        actor: WEB_ACTOR,
        command: { name: 'collaboration.conflict.choose', input: request as unknown as JsonObject },
      })
      return await this.#conflictOutcome(result.result)
    }
    if (action === 'commit') {
      const conflictId = requireString(body.conflictId, 'conflictId')
      this.#assertNoInflight(conflictId)
      const result = await this.#core.execute({
        requestId: randomUUID(),
        actor: WEB_ACTOR,
        command: { name: 'collaboration.conflict.commit', input: { conflictId } },
      })
      return await this.#conflictOutcome(result.result)
    }
    throw new HttpError(400, 'invalid-input', "action 必须是 choose 或 commit")
  }

  /** 恢复 Core 里的关联与挂起投影（启动/重启/首次工作台读取时调用一次）。 */
  restore(): Promise<void> {
    if (this.#disposed) return Promise.resolve()
    this.#restoring ??= this.overview().then(() => undefined).catch((error: unknown) => {
      this.#restoring = null
      this.#log(`恢复协作关联失败：${messageOf(error)}`)
    })
    return this.#restoring
  }

  // --- 工具实现 ---------------------------------------------------------

  /** `dailyscreen_read` 的真实实现。 */
  async runRead(args: DailyscreenReadArgs, exec: CollaborationToolExecution): Promise<Record<string, unknown>> {
    const kind = args.kind
    // 页面对象引用是只读依据：不要求本条输入已固定写入依据，也不经过 #contextOf 的写入门控。
    if (kind === 'context') {
      const agent = exec.agent
      if (agent === undefined) {
        throw new CollaborationToolFailure(
          'input-missing',
          '领域工具缺少真实执行会话（exec.agent 缺失）；不能从模型参数推断身份',
          '请在已关联的原生会话中调用，并确认宿主版本提供工具执行上下文',
        )
      }
      const view = await this.#readContextRef(agent.id, args.contextRef)
      return view as unknown as Record<string, unknown>
    }
    if (kind === 'receipt') {
      const requestId = requireToolString(args.requestId, 'requestId', 'kind=receipt 需要 requestId')
      // 回执也是业务事实：先确认这条输入有固定依据，避免凭任意 requestId 探测别人的写入。
      const context = await this.#contextOf(exec)
      await this.#loadScopeView(context)
      const found = await this.#core.receipt(requestId)
      const receiptActor = asString(found.receipt.actorId)
      if (receiptActor !== context.sessionId) {
        throw new CollaborationToolFailure(
          'out-of-scope',
          `回执 ${requestId} 属于另一个会话（${receiptActor ?? '未知'}），不能在这个会话读取`,
          '只读取本会话产生的回执；跨会话核对请让操作者在对应会话里查',
        )
      }
      // 同一会话里仍要区分输入：写行固定了它取自哪条输入，另一条输入不能借回执探测。
      const writes = await this.#sessionWrites(context.sessionId)
      const row = writes.find((write) => asString(write.requestId) === requestId)
      const writeInputId = row === undefined ? null : asString(row.inputId)
      if (writeInputId !== null && writeInputId !== context.inputId) {
        throw new CollaborationToolFailure(
          'out-of-scope',
          `回执 ${requestId} 属于同一会话的另一条输入（${writeInputId}），不在本次输入依据内`,
          '用当前输入发起的 requestId 重试，或让用户重新交付',
        )
      }
      return { requestId, receipt: found.receipt, result: found.result }
    }
    // 行情读取按页面对象引用（没有引用时按交付范围）界定；不要求输入已建立写入门控。
    if (kind === 'market') return this.#marketRead(args, exec)
    const context = await this.#contextOf(exec)
    const view = await this.#loadScopeView(context)
    if (kind === 'scope') return view as unknown as Record<string, unknown>
    const securityIds = view.scope.securities.map((item) => item.securityId)
    const allowed = new Set(securityIds)
    const offset = args.offset ?? 0
    const limit = Math.min(Math.max(args.limit ?? 50, 1), 500)
    if (kind === 'candidate') {
      const candidateId = requireToolString(args.candidateId ?? args.securityId, 'candidateId', 'candidate 读取需要 candidateId 或 securityId')
      this.#assertInScope(allowed, candidateId)
      return this.#core.read('candidate.detail', { candidateId, offset })
    }
    if (kind === 'notes') {
      const securityId = requireToolString(args.securityId ?? args.candidateId, 'securityId', 'notes 读取需要 securityId')
      this.#assertInScope(allowed, securityId)
      return this.#core.read('note.list', { securityId, offset, limit: Math.min(limit, 50) })
    }
    if (kind === 'search') {
      const query = requireToolString(args.query, 'query', 'search 读取需要 query')
      return this.#core.read('security.search', { securityIds, query, limit: Math.min(limit, 20) })
    }
    if (kind === 'queue') {
      const filter = args.filter
      const [column, direction] = (filter?.sort ?? 'queue:asc').split(':')
      return this.#core.read('candidate.queue', {
        securityIds, limit, offset, search: filter?.search ?? null, states: filter?.states ?? [],
        filters: {
          importDate: filter?.importDate ?? null,
          scopes: filter?.scope ? [filter.scope] : ['unprocessed', 'processed'],
        },
        sort: { column: column ?? 'queue', direction: direction ?? 'asc' },
      })
    }
    if (kind === 'observation') {
      return this.#core.read('observation.view', {
        securityIds, groupId: args.filter?.groupId ?? null, limit: Math.min(limit, 100), offset,
      })
    }
    throw new CollaborationToolFailure('invalid-input', `不支持的读取种类：${String(kind)}`)
  }

  /** `dailyscreen_decide` 的真实实现：归类 / 观察，写入前 begin、结束 settle。 */
  async runDecide(args: DailyscreenDecideArgs, exec: CollaborationToolExecution): Promise<Record<string, unknown>> {
    const action = args.action
    if (
      action !== 'later' && action !== 'dismiss' && action !== 'reclassify' && action !== 'cleanup'
      && action !== 'observe' && action !== 'skip' && action !== 'leave' && action !== 'star'
    ) {
      throw new CollaborationToolFailure('invalid-input', `不支持的动作：${String(action)}`)
    }
    if (action === 'star') {
      const groupId = requireToolString(args.groupId, 'groupId', 'star 需要目标观察组 groupId')
      const securityId = requireToolString(args.securityId, 'securityId', 'star 需要 securityId')
      if (typeof args.starred !== 'boolean') {
        throw new CollaborationToolFailure('invalid-input', 'star 需要明确的目标状态 starred（true/false）')
      }
      const expectedRevision = args.expectedRevision
      if (expectedRevision === undefined) {
        throw new CollaborationToolFailure(
          'invalid-input',
          'star 需要读到的目标观察组 revision（expectedRevision）；先读取观察组再提交',
        )
      }
      return this.#write(
        exec,
        'observation.star.set',
        {
          groupId,
          securityId,
          starred: args.starred,
          ...(args.reason === undefined ? {} : { reason: args.reason }),
          expectedRevision,
        } as unknown as JsonObject,
        [
          { kind: 'security', id: securityId },
          { kind: 'observation-group', id: groupId },
        ],
        args.requestId,
      )
    }
    const items = Array.isArray(args.items) ? args.items : []
    if (action === 'cleanup') {
      return this.#runCleanup(args, exec)
    }
    if (items.length === 0) {
      throw new CollaborationToolFailure('invalid-input', 'items 至少要包含一只证券；先读取事实再提交')
    }
    if (action === 'later' || action === 'dismiss' || action === 'reclassify') {
      const commandItems = items.map((item) => ({
        candidateId: requireToolString(item.candidateId, 'candidateId', 'items[].candidateId 不能为空'),
        expectedRevision: item.expectedRevision,
      }))
      const objects: WriteObjectRef[] = commandItems.map((item) => ({ kind: 'candidate', id: item.candidateId }))
      return this.#write(exec, 'candidate.act', { action, items: commandItems } as unknown as JsonObject, objects, args.requestId)
    }
    if (items.length !== 1) {
      throw new CollaborationToolFailure(
        'invalid-input',
        '观察类动作一次只处理一只证券；请逐只调用并各自保留 requestId',
      )
    }
    const item = items[0]!
    const candidateId = requireToolString(item.candidateId, 'candidateId', 'items[].candidateId 不能为空')
    const groupIds = Array.isArray(args.groupIds) ? args.groupIds : []
    if ((action === 'observe' || action === 'leave') && groupIds.length === 0) {
      throw new CollaborationToolFailure('invalid-input', `${action} 需要 groupIds；先读取观察组再提交`)
    }
    const input: JsonObject = {
      candidateId,
      expectedRevision: item.expectedRevision,
      groupIds,
      ...(args.expectedGroups === undefined
        ? {}
        : { expectedGroups: args.expectedGroups as unknown as JsonObject }),
    }
    return this.#write(exec, `observation.${action}`, input, [{ kind: 'candidate', id: candidateId }], args.requestId)
  }

  /** `dailyscreen_monitor` 的真实实现：监控读取、按需评估与规则版本调整。 */
  async runMonitor(args: DailyscreenMonitorArgs, exec: CollaborationToolExecution): Promise<Record<string, unknown>> {
    const action = args.action
    if (action === 'status' || action === 'rules') {
      // 规则与运行状态是全局只读事实：不需要页面引用或写入门控，任何已关联会话都能读。
      const kind = action === 'status' ? 'monitoring.status' : 'monitoring.rules'
      return this.#core.read(kind, {}) as unknown as Record<string, unknown>
    }
    if (action === 'hits') {
      // 页面引用优先：从监控提示附上的引用固定评估日与结果 ID，可读回旧结果。
      const reference = await this.#monitorReference(exec, args.contextRef)
      if (reference !== null) return await this.#monitorHitsByReference(reference, args)
      const scope = await this.#monitorHitScope(exec)
      // 固定范围前置交给 Core：securityIds 是交付证券，groupIds 是观察组引用。
      // Core 在合并与分页之前过滤，Host 不再后置过滤或重算统计。
      const securityIds = [...scope.allowed]
      const groupIds = scope.groupId === null ? [] : [scope.groupId]
      // 只读本次输入固定的范围；规则管理委派没有证券，不能读全天命中。
      if (securityIds.length === 0 && groupIds.length === 0) {
        return {
          date: args.date ?? null,
          dates: [],
          hits: [],
          total: 0,
          offset: 0,
          limit: 50,
          totals: { subjects: 0, rules: [] },
          emptyReason: null,
          scope: { securityIds: [], groupIds: [] },
          nextStep: '本次输入只固定了监控规则管理范围，没有证券；只能读取规则或状态。要查看提示，请从工作台按证券或观察组重新交付。',
        }
      }
      if (args.securityId !== undefined && !scope.allowed.has(args.securityId)) {
        throw new CollaborationToolFailure(
          'out-of-scope',
          `${args.securityId} 不在本次输入固定的证券范围内`,
          '只读取本次输入固定的对象；需要范围外的证券时，请用户从工作台重新交付',
        )
      }
      if (args.groupId !== undefined && args.groupId !== scope.groupId) {
        throw new CollaborationToolFailure(
          'out-of-scope',
          `观察组 ${args.groupId} 不在本次输入固定的范围内`,
          '只读取本次输入固定的观察组；需要范围外的组时，请用户从工作台重新交付',
        )
      }
      const raw = await this.#core.read('monitoring.hits', {
        ...(args.date === undefined ? {} : { date: args.date }),
        ...(args.ruleKey === undefined ? {} : { ruleKey: args.ruleKey }),
        ...(args.securityId === undefined ? {} : { securityId: args.securityId }),
        ...(args.groupId === undefined ? {} : { groupId: args.groupId }),
        securityIds,
        groupIds,
        limit: 50,
      }) as unknown as Record<string, unknown>
      return this.#monitorHitsResult(
        raw,
        { scope: { securityIds, groupIds } },
        '只返回本次输入固定范围内的提示；范围外对象请从工作台重新交付后再读。',
      )
    }
    if (action === 'hit') {
      // 页面引用优先：主体取引用对象，评估日与结果 ID 取引用的固定条件。
      const reference = await this.#monitorReference(exec, args.contextRef)
      if (reference !== null) return await this.#monitorHitByReference(reference, args)
      if (args.date === undefined) {
        throw new CollaborationToolFailure('invalid-input', 'action=hit 需要 date（评估交易日）')
      }
      const subjectKind = args.subjectKind ?? (args.groupId !== undefined ? 'group' : 'security')
      const subjectId = args.subjectId ?? args.groupId ?? args.securityId
      if (subjectId === undefined) {
        throw new CollaborationToolFailure('invalid-input', 'action=hit 需要 subjectId 或 securityId/groupId')
      }
      const scope = await this.#monitorHitScope(exec)
      if (subjectKind === 'group') {
        if (scope.groupId === null || subjectId !== scope.groupId) {
          throw new CollaborationToolFailure(
            'out-of-scope',
            `观察组 ${subjectId} 不在本次输入固定的范围内`,
            '只读取本次输入固定的对象；需要范围外的组时，请用户从工作台重新交付',
          )
        }
      } else {
        this.#assertInScope(scope.allowed, subjectId)
      }
      return this.#core.read('monitoring.hit', {
        date: args.date,
        subjectKind,
        subjectId,
      }) as unknown as Record<string, unknown>
    }
    if (action === 'run') {
      const context = await this.#contextOf(exec)
      const domainRequestId = args.requestId === undefined || args.requestId.trim() === ''
        ? randomUUID()
        : args.requestId
      const result = await this.#core.execute({
        requestId: domainRequestId,
        actor: this.#agentActor(context, exec),
        command: {
          name: 'monitoring.run',
          input: {
            ...(args.ruleKey === undefined ? {} : { ruleKeys: [args.ruleKey] }),
            ...(args.ruleKeys === undefined ? {} : { ruleKeys: args.ruleKeys }),
            ...(args.date === undefined ? {} : { targetDate: args.date }),
          },
        },
      })
      return this.#domainResult(domainRequestId, result)
    }
    if (action === 'rule.update') {
      if (args.ruleKey === undefined) {
        throw new CollaborationToolFailure('invalid-input', 'rule.update 需要 ruleKey')
      }
      if (args.expectedVersion === undefined) {
        throw new CollaborationToolFailure(
          'invalid-input',
          'rule.update 需要读到的当前版本 expectedVersion；先读取规则再调整',
        )
      }
      return this.#write(
        exec,
        'monitoring.rule.update',
        {
          ruleKey: args.ruleKey,
          expectedVersion: args.expectedVersion,
          ...(args.enabled === undefined ? {} : { enabled: args.enabled }),
          ...(args.params === undefined ? {} : { params: args.params as unknown as JsonObject }),
          ...(args.scope === undefined ? {} : { scope: args.scope as unknown as JsonObject }),
          ...(args.note === undefined ? {} : { note: args.note }),
        } as unknown as JsonObject,
        [{ kind: 'monitoring-rule', id: args.ruleKey }],
        args.requestId,
      )
    }
    throw new CollaborationToolFailure('invalid-input', `不支持的监控动作：${String(action)}`)
  }

  /** `dailyscreen_note` 的真实实现。 */
  async runNote(args: DailyscreenNoteArgs, exec: CollaborationToolExecution): Promise<Record<string, unknown>> {
    const action = args.action
    if (action === 'create') {
      const securityId = requireToolString(args.securityId, 'securityId', 'note.create 需要 securityId')
      const body = requireToolString(args.body, 'body', 'note.create 需要正文')
      return this.#write(
        exec,
        'note.create',
        { securityId, body } as unknown as JsonObject,
        [{ kind: 'security', id: securityId }],
        args.requestId,
      )
    }
    if (action === 'update' || action === 'delete') {
      const noteId = requireToolString(args.noteId, 'noteId', `note.${action} 需要 noteId`)
      const input: JsonObject = { noteId }
      if (args.expectedRevision !== undefined) input.expectedRevision = args.expectedRevision
      if (action === 'update') input.body = requireToolString(args.body, 'body', 'note.update 需要正文')
      return this.#write(exec, `note.${action}`, input, [{ kind: 'note', id: noteId }], args.requestId)
    }
    throw new CollaborationToolFailure('invalid-input', `不支持的笔记动作：${String(action)}`)
  }

  /**
   * `dailyscreen_outcome` 的真实实现（工单 02）：准备/保存/校验普通成果文件。
   *
   * 对象范围与 `kind=context` 的只读引用一致：页面对象引用优先，没有引用才退回
   * 已交付范围。行情截至日来自 Market 同一份已提交数据，不按当前日期或估算补齐。
   */
  async runOutcome(
    args: DailyscreenOutcomeArgs,
    exec: CollaborationToolExecution,
  ): Promise<Record<string, unknown>> {
    const action = args.action
    if (action === 'validate') return this.#validateOutcomeFileTool(args, exec)
    if (action !== 'prepare' && action !== 'save') {
      throw new CollaborationToolFailure('invalid-input', `不支持的成果动作：${String(action)}`)
    }
    const format = args.format
    if (format === undefined || !OUTCOME_FORMATS.includes(format)) {
      throw new CollaborationToolFailure(
        'invalid-input',
        `action=${action} 需要 format（${OUTCOME_FORMATS.join(' / ')}）`,
        '先选择格式；同一份分析可以按需要保存成不同格式',
      )
    }
    const rawTitle = typeof args.title === 'string' ? args.title.trim() : ''
    if (action === 'save' && rawTitle === '') {
      throw new CollaborationToolFailure('invalid-input', 'save 需要成果标题（title）')
    }
    // prepare 允许省略标题：模型常常先看戳，再决定是否保存。
    const title = rawTitle === '' ? 'DailyScreen 分析成果' : rawTitle
    if ([...title].length > MAX_OUTCOME_TITLE) {
      throw new CollaborationToolFailure('invalid-input', `标题不得超过 ${MAX_OUTCOME_TITLE} 字符`)
    }
    const purpose = requireToolString(args.purpose, 'purpose', `${action} 需要形成缘由（为什么保存这份成果）`)
    if ([...purpose].length > MAX_OUTCOME_PURPOSE) {
      throw new CollaborationToolFailure('invalid-input', `形成缘由不得超过 ${MAX_OUTCOME_PURPOSE} 字符`)
    }
    const start = requireToolDate(args.start, 'start')
    const end = requireToolDate(args.end, 'end')
    if (start > end) {
      throw new CollaborationToolFailure('invalid-input', `分析区间起始日 ${start} 不能晚于结束日 ${end}`)
    }
    let body = ''
    if (action === 'save') {
      body = requireToolString(args.body, 'body', 'save 需要分析正文')
      if ([...body].length > MAX_OUTCOME_BODY) {
        throw new CollaborationToolFailure('invalid-input', `正文不得超过 ${MAX_OUTCOME_BODY} 字符；请拆成多份成果`)
      }
    }
    const scope = await this.#authorizedScope(args.contextRefs, exec)
    if (scope.securities.length > MAX_OUTCOME_OBJECTS) {
      throw new CollaborationToolFailure(
        'out-of-scope',
        `本次成果记录 ${scope.securities.length} 个对象，超过单份成果上限 ${MAX_OUTCOME_OBJECTS}`,
        '请缩小页面对象引用或交付范围，分多份保存',
      )
    }
    const objects = await this.#outcomeObjectStamps(scope, start, end, exec)
    const stamp = buildOutcomeStamp({
      generatedAt: this.#now(),
      format,
      title,
      purpose,
      requestedStart: start,
      requestedEnd: end,
      objects,
    })
    const view: OutcomePrepareView = {
      action: 'prepare',
      format,
      fileName: buildOutcomeFileName(title, format, stamp.generatedAt),
      stamp,
      stampText: outcomeStampText(stamp),
      marker: outcomeMarkerLine(stamp),
      requiredFields: OUTCOME_REQUIRED_FIELDS,
    }
    if (action === 'prepare') return view as unknown as Record<string, unknown>

    const rendered = renderOutcomeFile({ format, title, stamp, body })
    const requestedPath = args.path === undefined ? '' : args.path.trim()
    if (requestedPath !== '' && args.path !== undefined && [...args.path].length > 400) {
      throw new CollaborationToolFailure('invalid-input', '保存路径不得超过 400 字符')
    }
    const path = requestedPath === '' ? `${OUTCOME_DEFAULT_DIRECTORY}/${view.fileName}` : requestedPath
    const write = await this.#writeOutcomeFile(exec, {
      path,
      format,
      text: rendered.text,
      bytes: rendered.text === null ? rendered.bytes : null,
    })
    let validation: OutcomeValidationResult
    try {
      validation = await this.#validateOutcomeBytes(exec, format, write.displayPath)
    } catch (error) {
      validation = {
        valid: false,
        missing: ['readback'],
        checks: {},
        nextStep: `文件已写入 ${write.displayPath}，但按路径读回失败：${messageOf(error)}。可稍后用 action="validate" 按实际路径复核。`,
      }
    }
    const saved: OutcomeSaveView = {
      action: 'save',
      format,
      fileName: view.fileName,
      stamp,
      stampText: view.stampText,
      marker: view.marker,
      requiredFields: OUTCOME_REQUIRED_FIELDS,
      path: write.displayPath,
      absolutePath: write.absolutePath,
      bytes: write.bytes,
      operation: write.operation,
      validation,
    }
    return saved as unknown as Record<string, unknown>
  }

  /** `kind=market`：在只读引用/交付范围内读取一份一致的行情快照。 */
  async #marketRead(
    args: DailyscreenReadArgs,
    exec: CollaborationToolExecution,
  ): Promise<Record<string, unknown>> {
    const securityId = requireToolString(args.securityId, 'securityId', 'kind=market 需要 securityId')
    if (!isOutcomeSecurityId(securityId)) {
      throw new CollaborationToolFailure('invalid-input', 'securityId 必须是 `代码.交易所`（如 600000.SH）')
    }
    const period = args.period ?? 'day'
    if (period !== 'day' && period !== 'week' && period !== 'month') {
      throw new CollaborationToolFailure('invalid-input', 'period 必须是 day / week / month 之一')
    }
    const input: JsonObject = {
      securityId,
      period,
      limit: clampInteger(args.limit, 100, 1, 1000),
    }
    const start = optionalToolDate(args.start, 'start')
    const end = optionalToolDate(args.end, 'end')
    const before = optionalToolDate(args.before, 'before')
    if (start !== null && end !== null && start > end) {
      throw new CollaborationToolFailure('invalid-input', `start ${start} 不能晚于 end ${end}`)
    }
    if (start !== null) input.start = start
    if (end !== null) input.end = end
    if (before !== null) input.before = before
    const scope = await this.#authorizedScope(
      args.contextRef === undefined ? undefined : [args.contextRef],
      exec,
    )
    const allowed = new Set(scope.securities.map((security) => security.securityId))
    this.#assertInScope(allowed, securityId)
    const raw = await this.#core.read('market.analysis', input)
    if (exec.agent !== undefined) {
      this.#rememberMarketRead(exec.agent.id, securityId, start, end, raw)
    }
    return {
      kind: 'market',
      scope: {
        source: scope.source,
        securityIds: scope.securities.map((security) => security.securityId),
        contextRefs: scope.contextRefs,
      },
      ...raw,
    }
  }

  /**
   * 解析本次调用可读的证券范围：
   * 1. 本步已领取的页面对象引用（可只取 `contextRefs` 指定的子集）；
   * 2. 没有引用时退回本条输入的已交付范围。
   * 只接受能落到单只证券的引用；观察组引用留给后续票，不在这里猜成员。
   */
  async #authorizedScope(contextRefs: string[] | undefined, exec: CollaborationToolExecution): Promise<AuthorizedScope> {
    const agent = exec.agent
    if (agent === undefined) {
      throw new CollaborationToolFailure(
        'input-missing',
        '领域工具缺少真实执行会话（exec.agent 缺失）；不能从模型参数推断身份',
        '请在已关联的原生会话中调用，并确认宿主版本提供工具执行上下文',
      )
    }
    const requested = Array.isArray(contextRefs)
      ? [...new Set(contextRefs.map((ref) => ref.trim()).filter((ref) => ref !== ''))]
      : []
    const active = this.#activeContexts.get(agent.id) ?? []
    const distinct = new Map<string, ActiveContext>()
    for (const entry of active) {
      if (!distinct.has(entry.contextRef)) distinct.set(entry.contextRef, entry)
    }
    const selected = requested.length === 0
      ? [...distinct.values()]
      : requested.map((ref) => {
        const entry = distinct.get(ref)
        if (entry === undefined) {
          throw new CollaborationToolFailure(
            COLLABORATION_ERRORS.contextUnavailable,
            `引用 ${ref} 不是本条输入采用的页面对象引用`,
            `只用本条输入实际附上的引用；可选：${[...distinct.keys()].join('、') || '无'}`,
          )
        }
        return entry
      })
    if (selected.length > 0) {
      const securities: AuthorizedSecurity[] = []
      for (const entry of selected) {
        const view = await this.#contextRefView(agent.id, entry)
        const object = view.object
        if (object.kind !== 'security' && object.kind !== 'candidate') {
          throw new CollaborationToolFailure(
            'invalid-input',
            `引用 ${entry.contextRef} 指向${object.kind === 'observation-group' ? '观察组' : '非个股对象'}，不能直接当作单只证券的行情范围`,
            '请从个股详情或个股所在列表行附上引用；观察组的集合分析留给后续能力',
          )
        }
        if (!isOutcomeSecurityId(object.id)) {
          throw new CollaborationToolFailure(
            COLLABORATION_ERRORS.contextUnavailable,
            `引用 ${entry.contextRef} 的证券身份不可识别：${object.id}`,
            '请用户从工作台重新附上引用后再试',
          )
        }
        if (!securities.some((security) => security.securityId === object.id)) {
          securities.push({ securityId: object.id, code: object.code, name: object.name })
        }
      }
      return { securities, source: 'reference', contextRefs: selected.map((entry) => entry.contextRef) }
    }
    let context: ToolContext
    try {
      context = await this.#contextOf(exec)
    } catch (error) {
      if (error instanceof CollaborationToolFailure && (error.code === 'input-missing' || error.code === 'input-not-ready')) {
        throw new CollaborationToolFailure(
          COLLABORATION_ERRORS.contextUnavailable,
          '本条输入既没有页面对象引用，也没有已交付的证券范围',
          '请用户从个股详情「附上引用」，或从工作台「交给会话」并在原生输入区发送草稿',
        )
      }
      throw error
    }
    const view = await this.#loadScopeView(context)
    const securities = view.scope.securities
      .filter((item) => isOutcomeSecurityId(item.securityId))
      .map((item) => ({ securityId: item.securityId, code: item.code, name: item.name }))
    if (securities.length === 0) {
      throw new CollaborationToolFailure(
        COLLABORATION_ERRORS.contextUnavailable,
        '本条输入的交付范围没有可用证券',
        '请用户从工作台重新交付要分析的对象',
      )
    }
    return { securities, source: 'delivery', contextRefs: [] }
  }

  /**
   * 用本会话已完成的行情读取形成成果戳；不重新取数。
   *
   * 保存时若重新读取，分析之后补齐的尾部行情会把旧正文盖上更晚的截至日。
   * 这里只接受与 `start`/`end` 完全一致的那次 `kind=market` 读取；没有就先让
   * 模型按同一区间读行情。
   */
  async #outcomeObjectStamps(
    scope: AuthorizedScope,
    start: string,
    end: string,
    exec: CollaborationToolExecution,
  ): Promise<OutcomeObjectInput[]> {
    const agent = exec.agent
    if (agent === undefined) {
      throw new CollaborationToolFailure(
        'input-missing',
        '领域工具缺少真实执行会话（exec.agent 缺失）；不能从模型参数推断成果依据',
        '请在已关联的原生会话中调用，并确认宿主版本提供工具执行上下文',
      )
    }
    const objects: OutcomeObjectInput[] = []
    for (const security of scope.securities) {
      const recorded = this.#marketReads.get(
        marketReadKey(agent.id, security.securityId, start, end),
      )
      if (recorded === undefined) {
        throw new CollaborationToolFailure(
          'market-read-required',
          `保存 ${security.securityId} 的成果前，需要先读取 ${start} 至 ${end} 的行情`,
          `先调用 dailyscreen_read，参数 {"kind":"market","securityId":"${security.securityId}","start":"${start}","end":"${end}"}；prepare 与 save 会复用那次读取的截至日与覆盖，不会重新取数`,
        )
      }
      const raw = recorded.raw
      const statistics = asRecord(raw.statistics) ?? {}
      const actual = asRecord(raw.actual) ?? {}
      const coverageRaw = asRecord(statistics.coverage)
      const reasons = asArray(raw.reasons)
        .map((entry) => asString(entry))
        .filter((entry): entry is string => entry !== null)
      const coverage = coverageRaw === null
        ? null
        : {
          expectedDays: numberValue(coverageRaw.expectedDays),
          coveredDays: numberValue(coverageRaw.coveredDays),
          missingDays: numberValue(coverageRaw.missingDays),
        }
      const reason = reasons.length > 0
        ? reasons.join(' ')
        : asString(statistics.reason) ?? asString(raw.reason)
      objects.push({
        securityId: security.securityId,
        code: asString(raw.code) ?? security.code ?? security.securityId.slice(0, 6),
        name: asString(raw.name) ?? security.name ?? '',
        actualStart: asString(statistics.actualStart) ?? asString(actual.start),
        actualEnd: asString(statistics.actualEnd) ?? asString(actual.end),
        marketDataAsOf: asString(raw.marketDataAsOf),
        targetTradeDate: asString(raw.targetTradeDate),
        upToDate: raw.upToDate === true,
        source: asString(raw.source),
        adjustLabel: asString(raw.adjustLabel),
        coverage,
        reason,
      })
    }
    return objects
  }

  /** 记录一次成功的行情读取；同一会话最多保留 500 条，超出按最旧淘汰。 */
  #rememberMarketRead(
    agentId: string,
    securityId: string,
    start: string | null,
    end: string | null,
    raw: JsonObject,
  ): void {
    const key = marketReadKey(agentId, securityId, start, end)
    this.#marketReads.delete(key)
    this.#marketReads.set(key, { at: this.#now(), raw })
    while (this.#marketReads.size > 500) {
      const oldest = this.#marketReads.keys().next().value
      if (oldest === undefined) break
      this.#marketReads.delete(oldest)
    }
  }

  /** 当前会话上下文里的宿主成果 I/O 环境；每次调用现读服务，支持晚到的服务。 */
  #outcomeEnvironment(): OutcomeWriterEnvironment {
    return {
      pluginRoot: this.#options.pluginRoot,
      subprocess: this.#rootService<SubprocessService>('subprocess'),
      fs: this.#rootService<FileSystemLike>('fs'),
      sandbox: this.#rootService<SandboxProviderLike>('sandbox'),
      sandboxPolicy: this.#rootService<SandboxPolicyServiceLike>('sandboxPolicy'),
      python: this.#options.outcome?.python ?? (async () => null),
      log: (line) => this.#log(line),
    }
  }

  /** 保存成果：测试可注入 writer；生产按当前会话的 fs/sandbox 权限落盘。 */
  async #writeOutcomeFile(
    exec: CollaborationToolExecution,
    request: Pick<OutcomeWriteRequest, 'path' | 'format' | 'text' | 'bytes'>,
  ): Promise<OutcomeWriteResult> {
    const writer = this.#outcomeWriterOverride ?? createOutcomeFileWriter(this.#outcomeEnvironment())
    const session = exec.agent?.session
    const cwd = session?.header?.cwd
    try {
      return await writer({
        ...request,
        ...(session === undefined ? {} : { session }),
        ...(cwd === undefined ? {} : { cwd }),
        ...(exec.signal === undefined ? {} : { signal: exec.signal }),
      })
    } catch (error) {
      if (error instanceof OutcomeFileFailure) {
        throw new CollaborationToolFailure(error.code, error.message, error.nextStep, undefined, error.retryable)
      }
      throw new CollaborationToolFailure(
        'file-write-failed',
        `保存成果失败：${messageOf(error)}`,
        '确认路径在工作区内且可写后按原内容重试',
        undefined,
        true,
      )
    }
  }

  /** `action=validate`：按路径读回并核对戳与可见正文。 */
  async #validateOutcomeFileTool(
    args: DailyscreenOutcomeArgs,
    exec: CollaborationToolExecution,
  ): Promise<Record<string, unknown>> {
    const path = requireToolString(args.path, 'path', 'validate 需要已保存成果的路径')
    const format = args.format ?? outcomeFormatOfPath(path)
    if (format === undefined || format === null) {
      throw new CollaborationToolFailure(
        'invalid-input',
        `无法从路径识别成果格式：${path}`,
        `文件扩展名需为 ${OUTCOME_FORMATS.join(' / ')} 对应的 md、html、docx 或 pdf`,
      )
    }
    const result = await this.#validateOutcomeBytes(exec, format, path)
    const view: OutcomeValidateView = {
      action: 'validate',
      path: result.path,
      format,
      valid: result.valid,
      missing: result.missing,
      checks: result.checks,
      stamp: result.stamp,
    }
    return {
      ...view,
      ...(result.valid ? {} : { nextStep: '按缺失项补全正文或重新保存；不要手工伪造戳。' }),
    } as unknown as Record<string, unknown>
  }

  /** 读回一份成果并核对机器戳与可见抬头；读取失败原样映射为可重试错误。 */
  async #validateOutcomeBytes(
    exec: CollaborationToolExecution,
    format: OutcomeFormat,
    path: string,
  ): Promise<ReturnType<typeof validateOutcomeStamp> & { path: string; stamp: OutcomeStamp | null }> {
    const session = exec.agent?.session
    const cwd = session?.header?.cwd
    let read: OutcomeReadResult
    try {
      read = await readOutcomeFile(this.#outcomeEnvironment(), {
        ...(cwd === undefined ? {} : { cwd }),
        path,
        ...(exec.signal === undefined ? {} : { signal: exec.signal }),
        maxBytes: 8 * 1024 * 1024,
      })
    } catch (error) {
      if (error instanceof OutcomeFileFailure) {
        throw new CollaborationToolFailure(error.code, error.message, error.nextStep, undefined, error.retryable)
      }
      throw new CollaborationToolFailure(
        'file-read-failed',
        `读取成果失败：${messageOf(error)}`,
        '确认路径存在且当前会话有读取权限后重试',
        undefined,
        true,
      )
    }
    const text = extractOutcomeText(format, read.bytes)
    const stamp = text === null ? null : parseOutcomeMarker(text)
    const validated = validateOutcomeStamp(stamp, format)
    const checks = { ...validated.checks }
    const missing = [...validated.missing]
    const readable = text !== null
    checks.readable = readable
    if (!readable) missing.push('readable')
    const visibleTime = readable && text.includes('生成时间：') && /（Asia\/Shanghai，UTC\+08:00）/.test(text)
    checks.visibleGeneratedAt = visibleTime
    if (!visibleTime) missing.push('visibleGeneratedAt')
    const visiblePurpose = readable && text.includes('形成缘由：')
    checks.visiblePurpose = visiblePurpose
    if (!visiblePurpose) missing.push('visiblePurpose')
    const needsMarketAsOf = stamp !== null && stamp.objects.some((object) => object.marketDataAsOf !== null)
    const visibleMarket = !needsMarketAsOf || (readable && text.includes('行情数据截至：'))
    checks.visibleMarketDataAsOf = visibleMarket
    if (!visibleMarket) missing.push('visibleMarketDataAsOf')
    // 机器戳必须与文件里人读的对象、区间和截至日一致；只查抬头不够，篡改可见文本
    // 或把旧正文配上新戳都要在校验时暴露。
    const visibleExpected = stamp === null ? null : outcomeStampText(stamp)
    const visibleBody = text ?? ''
    const missingVisibleLines = visibleExpected === null
      ? []
      : visibleExpected
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '')
        .filter((line) => !visibleBody.includes(line) && !(format === 'html' && visibleBody.includes(escapeHtmlText(line))))
    checks.visibleStamp = text !== null && visibleExpected !== null && missingVisibleLines.length === 0
    if (!checks.visibleStamp) missing.push('visibleStamp')
    const allPassed = missing.length === 0 && Object.values(checks).every(Boolean)
    return {
      path: read.displayPath,
      valid: allPassed,
      missing,
      checks,
      stamp,
    }
  }

  /**
   * `dailyscreen_research` 的真实实现：只读本条输入固定的快照。
   *
   * 白名单来自输入引用的 `snapshot`/`artifact.snapshotId`；Core 再核对一次，
   * 模型不能靠参数读取别的快照。
   */
  async runResearch(
    args: DailyscreenResearchArgs,
    exec: CollaborationToolExecution,
  ): Promise<Record<string, unknown>> {
    const view = await this.#loadScopeView(await this.#contextOf(exec))
    const allow = this.#fixedSnapshots(view.reference)
    if (allow.length === 0) {
      throw new CollaborationToolFailure(
        'input-missing',
        '这条输入没有固定的研究输入（快照）',
        '请用户从工作台「成果」页把固定输入交给本会话，并在原生输入区发送草稿',
      )
    }
    const action = args.action
    if (action === 'list') {
      return this.#core.read('research.snapshots', {
        snapshotIds: allow,
        limit: Math.min(Math.max(args.limit ?? 20, 1), 100),
        offset: Math.max(args.offset ?? 0, 0),
      }) as unknown as Record<string, unknown>
    }
    if (action === 'read') {
      const snapshotId = requireToolString(args.snapshotId, 'snapshotId', 'action=read 需要 snapshotId')
      return this.#core.read('research.snapshot', {
        snapshotId,
        snapshotIds: allow,
        previewLimit: 8,
      }) as unknown as Record<string, unknown>
    }
    if (action === 'data') {
      const snapshotId = requireToolString(args.snapshotId, 'snapshotId', 'action=data 需要 snapshotId')
      const securityId = requireToolString(args.securityId, 'securityId', 'action=data 需要 securityId')
      return this.#core.read('research.snapshot.data', {
        snapshotId,
        securityId,
        snapshotIds: allow,
        limit: Math.min(Math.max(args.limit ?? 200, 1), 1000),
        offset: Math.max(args.offset ?? 0, 0),
      }) as unknown as Record<string, unknown>
    }
    throw new CollaborationToolFailure('invalid-input', `不支持的研究读取动作：${String(action)}`)
  }

  /** `dailyscreen_artifact` 的真实实现：读取/解析成果，或在固定输入上采用。 */
  async runArtifact(
    args: DailyscreenArtifactArgs,
    exec: CollaborationToolExecution,
  ): Promise<Record<string, unknown>> {
    const view = await this.#loadScopeView(await this.#contextOf(exec))
    const allow = this.#fixedSnapshots(view.reference)
    if (allow.length === 0 && args.action !== 'list') {
      throw new CollaborationToolFailure(
        'input-missing',
        '这条输入没有固定的研究输入（快照）',
        '请用户从工作台「成果」页把固定输入交给本会话，并在原生输入区发送草稿',
      )
    }
    if (args.action === 'list') {
      return this.#core.read('research.artifacts', {
        snapshotIds: allow,
        limit: Math.min(Math.max(args.limit ?? 20, 1), 100),
        offset: Math.max(args.offset ?? 0, 0),
      }) as unknown as Record<string, unknown>
    }
    if (args.action === 'read') {
      const artifactId = requireToolString(args.artifactId, 'artifactId', 'action=read 需要 artifactId')
      const input: JsonObject = { artifactId, snapshotIds: allow }
      if (args.version !== undefined) input.version = args.version
      return this.#core.read('research.artifact', input) as unknown as Record<string, unknown>
    }
    if (args.action === 'resolve') {
      const artifactId = requireToolString(args.artifactId, 'artifactId', 'action=resolve 需要 artifactId')
      if (args.version === undefined) {
        throw new CollaborationToolFailure('invalid-input', 'action=resolve 需要明确 version，不能按最新版猜测')
      }
      const objectKind = args.objectKind
      if (objectKind !== 'chart' && objectKind !== 'claim' && objectKind !== 'row') {
        throw new CollaborationToolFailure('invalid-input', 'action=resolve 需要 objectKind（chart/claim/row）')
      }
      const objectId = requireToolString(args.objectId, 'objectId', 'action=resolve 需要 objectId')
      return this.#core.read('research.selection', {
        artifactId,
        version: args.version,
        objectKind,
        objectId,
        snapshotIds: allow,
      }) as unknown as Record<string, unknown>
    }
    if (args.action === 'adopt') {
      const snapshotId = requireToolString(args.snapshotId, 'snapshotId', 'action=adopt 需要 snapshotId')
      if (!allow.includes(snapshotId)) {
        throw new CollaborationToolFailure(
          'snapshot-not-fixed',
          `固定输入 ${snapshotId} 不是这条输入采用的依据`,
          '采用前先从工作台把该快照交给本会话并发送草稿；不要用别的快照补报告',
        )
      }
      if (args.title === undefined || args.body === undefined || !Array.isArray(args.claims) || args.claims.length === 0) {
        throw new CollaborationToolFailure(
          'invalid-input',
          'adopt 需要 snapshotId、title、body、claims 与 evidence',
        )
      }
      // 采用对象就是快照固定的证券：写入 begin 用它做范围核对。
      const snapshot = await this.#core.read('research.snapshot', {
        snapshotId,
        snapshotIds: allow,
        previewLimit: 1,
      })
      const securities = securitiesOf(snapshot)
      if (securities.length === 0) {
        throw new CollaborationToolFailure('snapshot-corrupt', '固定输入没有可采用的证券')
      }
      const objects: WriteObjectRef[] = securities.map((entry) => ({
        kind: 'security',
        id: requireToolString(asString(asRecord(entry)?.securityId), 'securityId', '固定输入缺少证券身份'),
      }))
      const input: JsonObject = {
        snapshotId,
        title: args.title,
        body: args.body,
        claims: args.claims as unknown as JsonObject,
        evidence: args.evidence as unknown as JsonObject,
      }
      if (args.artifactId !== undefined) input.artifactId = args.artifactId
      if (args.changeNote !== undefined) input.changeNote = args.changeNote
      if (args.charts !== undefined) input.charts = args.charts as unknown as JsonObject
      if (args.sources !== undefined) input.sources = args.sources as unknown as JsonObject
      if (args.methods !== undefined) input.methods = args.methods as unknown as JsonObject
      return this.#write(exec, 'research.artifact.adopt', input, objects, args.requestId)
    }
    throw new CollaborationToolFailure('invalid-input', `不支持的成果动作：${String(args.action)}`)
  }

  /**
   * `dailyscreen_knowledge` 的真实实现：发现/读取/采用，以及关联会话的授权写入。
   *
   * 方法正文经动态 Skill 提供；采用才绑定「本条输入 + 实际版本 + 内容摘要」。写入走
   * Core 的同一命令与回执规则（不另建知识库目录），来源/案例与期望版本由 Core 核对。
   */
  async runKnowledge(
    args: DailyscreenKnowledgeArgs,
    exec: CollaborationToolExecution,
  ): Promise<Record<string, unknown>> {
    const action = args.action
    const context = await this.#contextOf(exec)
    await this.#loadScopeView(context)
    if (action === 'list') {
      const input: JsonObject = { limit: Math.min(Math.max(args.limit ?? 20, 1), 100), offset: Math.max(args.offset ?? 0, 0) }
      if (args.kind !== undefined) input.kind = args.kind
      if (args.query !== undefined) input.query = args.query
      if (args.includeDisabled !== undefined) input.includeDisabled = args.includeDisabled
      return this.#core.read('research.knowledge.list', input) as unknown as Record<string, unknown>
    }
    if (action === 'read') {
      const kind = requireToolString(args.kind, 'kind', 'action=read 需要 kind（knowledge/method）')
      const name = requireToolString(args.name, 'name', 'action=read 需要 name')
      const input: JsonObject = { kind, name }
      if (args.version !== undefined) input.version = args.version
      return this.#core.read('research.knowledge', input) as unknown as Record<string, unknown>
    }
    if (action === 'adopt') {
      const kind = requireToolString(args.kind, 'kind', 'action=adopt 需要 kind（knowledge/method）')
      const name = requireToolString(args.name, 'name', 'action=adopt 需要 name')
      if (args.version === undefined) {
        throw new CollaborationToolFailure(
          'invalid-input',
          'action=adopt 需要明确 version：先 list/read 或加载 Skill 取得当前版本，不要按最新版猜测',
        )
      }
      const result = await this.#executeDomain(
        exec,
        'research.knowledge.adopt',
        { kind, name, version: args.version } as unknown as JsonObject,
        args.requestId,
      )
      return result
    }
    if (action === 'create' || action === 'revise') {
      const payload = this.#knowledgeSaveInput(args)
      if (action === 'revise') {
        if (args.expectedVersion === undefined) {
          throw new CollaborationToolFailure('invalid-input', 'action=revise 需要 expectedVersion（读到的当前版本）')
        }
        payload.expectedVersion = args.expectedVersion
      }
      const result = await this.#executeDomain(
        exec,
        action === 'create' ? 'research.knowledge.create' : 'research.knowledge.revise',
        payload,
        args.requestId,
      )
      this.#markMethodCatalogDirty()
      return result
    }
    if (action === 'disable') {
      const kind = requireToolString(args.kind, 'kind', 'action=disable 需要 kind')
      const name = requireToolString(args.name, 'name', 'action=disable 需要 name')
      if (args.expectedVersion === undefined) {
        throw new CollaborationToolFailure('invalid-input', 'action=disable 需要 expectedVersion（读到的当前版本）')
      }
      const input: JsonObject = { kind, name, expectedVersion: args.expectedVersion }
      if (args.reason !== undefined) input.reason = args.reason
      const result = await this.#executeDomain(
        exec,
        'research.knowledge.disable',
        input,
        args.requestId,
      )
      this.#markMethodCatalogDirty()
      return result
    }
    throw new CollaborationToolFailure('invalid-input', `不支持的知识动作：${String(action)}`)
  }

  /** 写入知识/方法的公共参数；缺失时在工具边界给出可定位的下一步。 */
  #knowledgeSaveInput(args: DailyscreenKnowledgeArgs): JsonObject {
    const kind = requireToolString(args.kind, 'kind', '写入需要 kind（knowledge/method）')
    const name = requireToolString(args.name, 'name', '写入需要稳定 kebab-case name')
    const title = requireToolString(args.title, 'title', '写入需要 title')
    const description = requireToolString(args.description, 'description', '写入需要 description')
    const body = requireToolString(args.body, 'body', '写入需要 body')
    if (args.scope === undefined || typeof args.scope.conditions !== 'string' || args.scope.conditions.trim() === '') {
      throw new CollaborationToolFailure('invalid-input', '写入需要 scope.conditions（适用条件）')
    }
    if (!Array.isArray(args.sources) || args.sources.length === 0) {
      throw new CollaborationToolFailure('invalid-input', '写入需要至少一条 sources 来源引用')
    }
    if (!Array.isArray(args.cases) || args.cases.length === 0) {
      throw new CollaborationToolFailure('invalid-input', '写入需要至少一条 cases 案例引用')
    }
    return {
      kind,
      name,
      title,
      description,
      body,
      scope: args.scope as unknown as JsonObject,
      sources: args.sources as unknown as JsonObject,
      cases: args.cases as unknown as JsonObject,
    }
  }

  // --- 动态共享方法 Skill provider ---------------------------------------

  /**
   * 每个关联会话一个 provider，而不是把当前正文塞进同名 runtime Skill。
   *
   * 目录里保留发现时的版本；`get()` 加载时再核对当前版本。若中间发生修订/停用，
   * 返回“需要重新发现”的正文，而不是静默换成新版或只给通用不可用错误。写入后
   * 下一次 pre-step 才 invalidate 目录缓存，让“发现 → 加载”仍能看到旧版本。
   */
  #createMethodProvider(active: { value: boolean }): SkillProviderLike {
    return {
      name: METHOD_PROVIDER_NAME,
      list: async () => {
        if (this.#disposed || !active.value) return []
        return this.#listMethodCandidates(active)
      },
      get: async (candidate) => {
        if (this.#disposed || !active.value) return undefined
        return this.#loadMethodSkill(candidate, active)
      },
    }
  }

  async #listMethodCandidates(active: { value: boolean }): Promise<SkillCandidateLike[]> {
    const epoch = this.#methodEpoch
    let items = await this.#readMethodItems()
    if (this.#disposed || !active.value) return []
    // 读取期间方法有写入：旧列表可能包含已停用条目，重读一次再返回。
    if (epoch !== this.#methodEpoch) items = await this.#readMethodItems()
    const candidates: SkillCandidateLike[] = []
    for (const item of items) {
      const name = asString(item.name)
      const version = typeof item.currentVersion === 'number' ? item.currentVersion : null
      if (name === null || version === null) continue
      const title = asString(item.title) ?? name
      const description = asString(item.description) ?? ''
      const scope = (asRecord(item.scope) ?? {}) as MethodScopeLike
      candidates.push({
        name: methodSkillName(name),
        description: methodSkillDescription(name, version, title, description, scope),
        source: 'custom',
        provider: METHOD_PROVIDER_NAME,
        invocation: { modelInvocable: true, userInvocable: true },
        rank: 250,
        locator: { name, version },
        metadata: { methodName: name, version },
      })
    }
    return candidates
  }

  /** 分页读取全部有效方法摘要；不再固定截取前 30 个。 */
  async #readMethodItems(): Promise<Array<Record<string, unknown>>> {
    const items: Array<Record<string, unknown>> = []
    let offset = 0
    let total: number | null = null
    for (let page = 0; page < MAX_METHOD_LIST_PAGES; page += 1) {
      const raw = await this.#core.read('research.knowledge.list', {
        kind: 'method',
        limit: KNOWLEDGE_LIST_PAGE,
        offset,
      })
      if (this.#disposed) return []
      const pageItems = asArray(raw.items)
        .map((entry) => asRecord(entry))
        .filter((entry): entry is Record<string, unknown> => entry !== null)
      items.push(...pageItems)
      if (typeof raw.total === 'number' && Number.isFinite(raw.total)) total = raw.total
      offset += pageItems.length
      if (pageItems.length === 0) break
      if (total !== null && offset >= total) break
      if (pageItems.length < KNOWLEDGE_LIST_PAGE) break
    }
    if (total !== null && items.length < total) {
      this.#log(`有效方法共 ${total} 个，只读到 ${items.length} 个；列表页已到上限`)
    }
    return items
  }

  async #loadMethodSkill(
    candidate: SkillCandidateLike,
    active: { value: boolean },
  ): Promise<SkillDefinitionLike | undefined> {
    const locator = asRecord(candidate.locator)
    const name = asString(locator?.name)
    const requested = typeof locator?.version === 'number' && Number.isInteger(locator.version)
      ? locator.version
      : null
    if (name === null || requested === null) return undefined
    const epoch = this.#methodEpoch
    let detail = await this.#readMethodDetail(name, requested)
    if (this.#disposed || !active.value) return undefined
    // 正文读取期间若发生修订/停用，重新读取当前状态后再决定返回正文还是重新发现提示。
    if (epoch !== this.#methodEpoch) detail = await this.#readMethodDetail(name, requested)
    if (this.#disposed || !active.value || detail === null) return undefined
    const knowledge = asRecord(detail.knowledge) ?? {}
    const versionRecord = asRecord(detail.version)
    if (versionRecord === null) return undefined
    const currentVersion = typeof knowledge.currentVersion === 'number' ? knowledge.currentVersion : requested
    const status = asString(knowledge.status)
    const versionStatus = asString(versionRecord.status)
    if (status !== 'active' || versionStatus !== 'active' || currentVersion !== requested) {
      return methodStaleDefinition(
        candidate,
        name,
        requested,
        currentVersion,
        status,
        asString(knowledge.title) ?? name,
      )
    }
    const body = asString(versionRecord.body)
    if (body === null) return undefined
    const title = asString(knowledge.title) ?? name
    const description = asString(knowledge.description) ?? ''
    const scope = (asRecord(knowledge.scope) ?? {}) as MethodScopeLike
    return {
      name: candidate.name,
      description: candidate.description,
      source: 'custom',
      provider: METHOD_PROVIDER_NAME,
      invocation: candidate.invocation,
      content: methodSkillContent(name, requested, {
        title,
        description,
        body,
        scope,
        sources: asArray(knowledge.sources),
        cases: asArray(knowledge.cases),
      }),
    }
  }

  async #readMethodDetail(name: string, version: number): Promise<JsonObject | null> {
    try {
      return await this.#core.read('research.knowledge', { kind: 'method', name, version })
    } catch (error) {
      if (errorCodeOf(error) === 'knowledge-not-found') return null
      // 基础设施/协议失败不能伪装成“方法不可用”，交给宿主保留真实错误。
      throw error
    }
  }

  /** 知识写入后标记目录缓存过期；下一次 pre-step 再 invalidate，保留“发现时版本”。 */
  #markMethodCatalogDirty(): void {
    this.#methodEpoch += 1
    for (const agentId of this.#methodProviderControls.keys()) {
      if (this.#links.has(agentId) || this.#childLinks.has(agentId)) {
        this.#methodCatalogDirty.add(agentId)
      }
    }
  }

  #invalidateMethodCatalog(agentId: string): void {
    if (!this.#methodCatalogDirty.delete(agentId)) return
    const invalidate = this.#methodProviderControls.get(agentId)
    if (invalidate === undefined) return
    try {
      invalidate()
    } catch (error) {
      this.#log(`失效共享方法目录失败（session=${agentId}）：${messageOf(error)}`)
    }
  }

  /** 本条输入固定的快照 id：交付快照或成果续谈携带的快照。 */
  #fixedSnapshots(reference: DeliveryReference | null | undefined): string[] {
    if (reference === null || reference === undefined) return []
    const fixed: string[] = []
    if (reference.snapshot !== undefined && reference.snapshot.snapshotId !== '') {
      fixed.push(reference.snapshot.snapshotId)
    }
    if (reference.artifact !== undefined && reference.artifact.snapshotId !== '') {
      if (!fixed.includes(reference.artifact.snapshotId)) fixed.push(reference.artifact.snapshotId)
    }
    return fixed
  }

  // --- 监听实现 ---------------------------------------------------------

  async #onAgentCreated(agent: CollaborationAgent): Promise<void> {
    // agent/created 是宿主的串行初始化边界。先恢复持久意图，再让首条输入有机会领取。
    if (!this.#links.has(agent.id)) await this.restore()
    const link = this.#links.get(agent.id)
    if (link === undefined) return
    void this.#ensureSkill(agent).catch((error: unknown) => this.#log(`注册协作 Skill 异常：${messageOf(error)}`))
    if (link.hold === 'held') {
      this.#hold.markHeld(agent.id)
      const held = this.#heldAgent(agent)
      if (held !== null) this.#hold.onStatus(held, held.status)
    }
  }

  #onAgentDisposed(agent: CollaborationAgent): void {
    this.#agents.delete(agent.id)
    this.#activeInputs.delete(agent.id)
    this.#activeContexts.delete(agent.id)
    for (const key of this.#marketReads.keys()) {
      if (key.startsWith(`${agent.id}\n`)) this.#marketReads.delete(key)
    }
    const dispose = this.#skillDisposers.get(agent.id)
    if (dispose !== undefined) {
      this.#skillDisposers.delete(agent.id)
      this.#disposeOne(dispose)
    }
    const methodDispose = this.#methodProviderDisposers.get(agent.id)
    if (methodDispose !== undefined) {
      this.#methodProviderDisposers.delete(agent.id)
      this.#disposeOne(methodDispose)
    }
    this.#methodProviderControls.delete(agent.id)
    this.#methodCatalogDirty.delete(agent.id)
    this.#skillBusy.delete(agent.id)
    const held = this.#heldAgent(agent)
    if (held !== null) this.#hold.detach(held)
    for (const key of this.#bindings.keys()) {
      if (key.startsWith(`${agent.id}:`)) this.#bindings.delete(key)
    }
    for (const key of this.#refBindings.keys()) {
      if (key.startsWith(`${agent.id}:`)) this.#refBindings.delete(key)
    }
  }

  #onInboxInserted(agent: CollaborationAgent, message: Record<string, unknown>): void {
    const messageId = asString(message.id)
    if (messageId === null) return
    const text = textOfContent(message.content)
    const key = `${agent.id}:${messageId}`
    // 页面对象引用与交付标记各自独立：即使正文没有 dsi_ token，也要发起引用绑定。
    const refs = contextRefIds(text)
    if (refs.length > 0 && !this.#refBindings.has(key)) {
      const refBinding = this.#bindReferences(agent, messageId, refs)
      this.#refBindings.set(key, refBinding)
      // 非等待通知：只负责发起绑定，失败在 pre-step 兜底；不能产生未处理拒绝。
      void refBinding.catch((error: unknown) => {
        this.#log(`绑定页面对象引用异常（session=${agent.id} message=${messageId}）：${messageOf(error)}`)
      })
    }
    const tokens = deliveryTokens(text)
    const token = tokens[0]
    if (tokens.length !== 1 || token === undefined) return
    if (this.#bindings.has(key)) return
    const binding = this.#bindInput(agent, messageId, token)
    this.#bindings.set(key, binding)
    // 非等待通知：只负责发起绑定，失败在 pre-step 兜底；不能产生未处理拒绝。
    void binding.catch((error: unknown) => {
      this.#log(`绑定输入依据异常（session=${agent.id} message=${messageId}）：${messageOf(error)}`)
    })
  }

  async #bindInput(agent: CollaborationAgent, messageId: string, token: string): Promise<BindOutcome> {
    try {
      const bound = await this.#core.execute({
        requestId: `bind-${randomUUID()}`,
        actor: { id: agent.id, kind: 'agent', sessionId: agent.id, label: 'DailyScreen Agent' },
        command: {
          name: 'collaboration.input.bind',
          input: { sessionId: agent.id, nativeMessageId: messageId, token },
        },
      })
      const input = asRecord(bound.result.input)
      const inputId = input === null ? null : asString(input.inputId)
      if (inputId === null) return { ok: false, reason: 'collaboration.input.bind 没有返回 inputId' }
      // 内存里的成功不算数：读回持久事实，确认这条输入真的已落库。
      const persisted = await this.#core.read('collaboration.input', { sessionId: agent.id, nativeMessageId: messageId })
      const stored = asRecord(persisted.input)
      const storedId = stored === null ? null : asString(stored.inputId)
      if (storedId === null) return { ok: false, reason: '绑定后按 nativeMessageId 读不到输入依据' }
      const existing = this.#links.get(agent.id)
      this.#links.set(agent.id, {
        linkedAt: existing?.linkedAt ?? asString(asRecord(stored)?.createdAt) ?? this.#now(),
        parentSessionId: existing?.parentSessionId ?? null,
        hold: existing?.hold ?? 'none',
      })
      void this.#ensureSkill(agent).catch((error: unknown) => this.#log(`注册协作 Skill 异常：${messageOf(error)}`))
      // 父输入固定后，为「先登记、当时没有父输入」的已登记子会话补一次登记。
      this.#refreshChildren(agent.id)
      return { ok: true, inputId: storedId }
    } catch (error) {
      return { ok: false, reason: `${errorCodeOf(error)}: ${messageOf(error)}` }
    }
  }

  /**
   * 绑定一条原生消息的页面对象引用，并回读 `collaboration.context` 确认真实落库。
   * 失败不抛错：只把不可用引用记入内存诊断，原生会话照常执行。
   */
  async #bindReferences(agent: CollaborationAgent, messageId: string, refs: string[]): Promise<RefBindOutcome> {
    const outcome: RefBindOutcome = { references: new Map(), unavailable: new Map() }
    try {
      await this.#core.execute({
        requestId: `refbind-${randomUUID()}`,
        actor: { id: agent.id, kind: 'agent', sessionId: agent.id, label: 'DailyScreen Agent' },
        command: {
          name: 'collaboration.reference.bind',
          input: { sessionId: agent.id, nativeMessageId: messageId, contextRefs: refs },
        },
      })
      // 命令成功不等于可读：按消息回读绑定事实，确认该引用真的已经落库。
      const persisted = await this.#core.read('collaboration.context', { sessionId: agent.id, nativeMessageId: messageId })
      const bindings = asArray(persisted.bindings)
        .map((entry) => asRecord(entry))
        .filter((entry): entry is Record<string, unknown> => entry !== null)
      for (const contextRef of refs) {
        const row = bindings.find((entry) => asString(entry.contextRef) === contextRef)
        const reference = row === undefined ? null : asRecord(row.reference)
        if (reference === null || asString(reference.refId) !== contextRef) {
          outcome.unavailable.set(contextRef, '绑定后按 nativeMessageId 读不到该引用')
          continue
        }
        outcome.references.set(contextRef, reference as unknown as PageReference)
      }
      if (outcome.references.size > 0) this.#rememberReferenceSession(agent.id)
    } catch (error) {
      const reason = `${errorCodeOf(error)}: ${messageOf(error)}`
      for (const contextRef of refs) outcome.unavailable.set(contextRef, reason)
    }
    for (const [contextRef, reason] of outcome.unavailable) {
      this.#recordContextIssue({
        at: this.#now(),
        sessionId: agent.id,
        nativeMessageId: messageId,
        contextRef,
        reason,
      })
    }
    return outcome
  }

  async #onPreStep(payload: unknown, next: unknown): Promise<unknown> {
    if (!isRecord(payload)) return { kind: 'reject' }
    const agent = this.#payloadAgent(payload)
    const claimed = asArray(payload.messages)
      .map((message) => asRecord(message))
      .filter((message): message is Record<string, unknown> => message !== null)
    const messages = claimed.filter((message) => !isResumeSignal(message))
    if (messages.length === 0 && claimed.length > 0) return { kind: 'reject' }
    if (agent === null) return { kind: 'reject' }
    this.#rememberAgent(agent)
    // 关联可能先于 agent 出现（交付早于 /agent/created 的顺序不固定），进门时补一次 Skill。
    if (this.#links.has(agent.id) || this.#childLinks.has(agent.id)) {
      void this.#ensureSkill(agent).catch((error: unknown) => this.#log(`注册协作 Skill 异常：${messageOf(error)}`))
    }
    const messageIds = messages.map((message) => asString(message.id) ?? '').filter((id) => id !== '')
    try {
      const tokens = new Set(messages.flatMap(message => deliveryTokens(textOfContent(message.content))))
      if (tokens.size > 1) {
        this.#activeInputs.delete(agent.id)
        this.#activeContexts.delete(agent.id)
        this.#recordBlocked(agent.id, messageIds, '本次输入含多个交付标记。请保留一份委派，再从原生输入区发送。')
        return { kind: 'reject' }
      }
      // 先登记、后委派的子会话：第一次执行前补一次登记，拿固定 parentInputId。
      const childLink = this.#childLinks.get(agent.id)
      if (childLink !== undefined && childLink.parentInputId === null) {
        await withTimeout(this.#registerChild({
          parentSessionId: childLink.parentSessionId,
          childSessionId: agent.id,
          runId: childLink.runId,
          provider: childLink.provider,
          local: childLink.local,
          // 父会话此刻正在执行的输入；父仍在等委派（或本身没有）时就是 null。
          parentInputId: this.#activeInputOf(childLink.parentSessionId),
        }), 3_000)
      }
      // 安全网：正常情况下 persistence 的 maintenance 占位会挡住领取，走到这里说明
      // 占位未能建立；按误领处理并留下可定位记录（reject 会结算这条已领取输入）。
      if (this.#hold.isHeld(agent.id)) {
        this.#recordBlocked(agent.id, messageIds, '会话处于手动挂起且原生占位未生效；执行前拒绝')
        return { kind: 'reject' }
      }
      let stepInput: string | null = null
      /** 本步所有 claimed message 里已回读确认的只读引用；失败/超时只是不加入。 */
      const stepContexts: ActiveContext[] = []
      for (const message of messages) {
        const messageId = asString(message.id)
        if (messageId === null) continue
        const text = textOfContent(message.content)
        // 页面对象引用是只读依据，绑定失败绝不 reject：记诊断后照常执行。
        const refs = contextRefIds(text)
        if (refs.length > 0) {
          const refKey = `${agent.id}:${messageId}`
          let refBinding = this.#refBindings.get(refKey)
          if (refBinding === undefined) {
            // 恢复的会话可能没收到 inserted 通知：在闸门上直接补一次绑定。
            refBinding = this.#bindReferences(agent, messageId, refs)
            this.#refBindings.set(refKey, refBinding)
          }
          const refWaited = await withTimeout(
            refBinding,
            this.#options.preStepTimeoutMs ?? DEFAULT_PRE_STEP_TIMEOUT_MS,
          )
          if (refWaited.timedOut) {
            for (const contextRef of refs) {
              this.#recordContextIssue({
                at: this.#now(),
                sessionId: agent.id,
                nativeMessageId: messageId,
                contextRef,
                reason: '等待引用绑定落库超时；本条输入继续执行，只读引用不可用',
              })
            }
          } else {
            const outcome = refWaited.value
            if (outcome !== null) {
              for (const contextRef of refs) {
                if (outcome.references.has(contextRef)) {
                  stepContexts.push({ contextRef, nativeMessageId: messageId })
                }
              }
            }
          }
        }
        const [token] = deliveryTokens(text)
        if (token === undefined) continue
        const key = `${agent.id}:${messageId}`
        let binding = this.#bindings.get(key)
        if (binding === undefined) {
          // 恢复的会话可能没收到 inserted 通知：在闸门上直接补一次绑定。
          binding = this.#bindInput(agent, messageId, token)
          this.#bindings.set(key, binding)
        }
        const waited = await withTimeout(binding, this.#options.preStepTimeoutMs ?? DEFAULT_PRE_STEP_TIMEOUT_MS)
        if (waited.timedOut) {
          this.#recordBlocked(agent.id, messageIds, `等待输入依据落库超时（marker=${token}）`)
          return { kind: 'reject' }
        }
        const outcome = waited.value
        if (outcome === null || !outcome.ok || outcome.inputId === undefined) {
          this.#recordBlocked(agent.id, messageIds, `输入依据未就绪（${outcome?.reason ?? '未知原因'}）`)
          return { kind: 'reject' }
        }
        stepInput = outcome.inputId
        this.#bindings.delete(key)
      }
      if (stepInput !== null) {
        this.#activeInputs.set(agent.id, stepInput)
        // 父输入刚固化：把「先登记、当时没有父输入」的子会话补登记为真实输入。
        this.#refreshChildren(agent.id)
      } else if (messages.length > 0) {
        // 每条原生输入各自固定依据：这一步是新领取的普通消息（没有任何 dsi_ 标记）时，
        // 不得沿用上一轮交付的授权。messages 为空表示同一 turn 的后续 step（工具循环），
        // 此时保留已固化的授权，否则一次委派里的后续工具调用会被误杀。
        this.#activeInputs.delete(agent.id)
      }
      if (messages.length > 0) {
        // 引用与输入依据同规则：新领取的消息替换本步可用引用；空 messages 的工具循环保留。
        this.#activeContexts.set(agent.id, stepContexts)
      }
      if (typeof next !== 'function') return { kind: 'reject' }
      // 方法写入后先让旧目录保留到这次 pre-step：同一步里的 skill 加载会得到
      // “需重新发现”的提示；下一次目录快照才换成当前版本。
      this.#invalidateMethodCatalog(agent.id)
      const decision = await (next as () => Promise<unknown>)()
      // 即使宿主在写入与删除唤醒信号之间停机，空信号也不会进入模型输入。
      if (messages.length !== claimed.length && isRecord(decision) && decision.kind === 'enter') {
        return { ...decision, messages: asArray(decision.messages).filter((message) => !isResumeSignal(message)) }
      }
      return decision
    } catch (error) {
      this.#recordBlocked(agent.id, messageIds, `执行前检查异常：${messageOf(error)}`)
      return { kind: 'reject' }
    }
  }

  #onSubagentStart(info: Record<string, unknown>): void {
    const parentSessionId = asString(info.parentSessionId)
    const childSessionId = asString(info.id)
    if (parentSessionId === null || childSessionId === null) {
      this.#log('子代理事件缺少 parentSessionId/id，跳过登记')
      return
    }
    const registration = this.#registerChild({
      parentSessionId,
      childSessionId,
      runId: asString(info.runId) ?? '',
      provider: asString(info.provider) ?? '',
      local: info.local === true,
      // 父会话正在执行哪条输入就登记哪条；父没有活动输入时不放这个字段。
      parentInputId: this.#activeInputOf(parentSessionId),
    }).then(async (link) => {
      if (link === null || !this.#links.has(parentSessionId)) return
      this.#links.set(childSessionId, {
        linkedAt: this.#now(),
        parentSessionId,
        hold: 'none',
      })
      const childAgent = this.#agents.get(childSessionId)
      if (childAgent !== undefined) await this.#ensureSkill(childAgent)
    }).catch((error: unknown) => {
      this.#log(`子代理登记异常：${messageOf(error)}`)
    }).finally(() => {
      if (this.#childRegistrations.get(childSessionId) === readiness) {
        this.#childRegistrations.delete(childSessionId)
      }
    })
    const readiness = withTimeout(registration, this.#options.preStepTimeoutMs ?? DEFAULT_PRE_STEP_TIMEOUT_MS)
      .then(({ timedOut }) => !timedOut)
      .catch(() => false)
    this.#childRegistrations.set(childSessionId, readiness)
  }

  /**
   * 登记/重登记一个子会话。父会话尚未委派时 Core 允许先登记（parentInputId=null）；
   * 父输入绑定后再调用一次即可固定真实 parentInputId（幂等）。
   */
  async #registerChild(payload: {
    parentSessionId: string
    childSessionId: string
    runId: string
    provider: string
    local: boolean
    parentInputId?: string | null
  }): Promise<ChildLink | null> {
    try {
      // 空值不放字段：旧 Core 不认识这个可选字段，父还没有活动输入时载荷保持原样。
      const command: Record<string, unknown> = {
        parentSessionId: payload.parentSessionId,
        childSessionId: payload.childSessionId,
        runId: payload.runId,
        provider: payload.provider,
        local: payload.local,
      }
      const givenParentInputId = asString(payload.parentInputId)
      if (givenParentInputId !== null) command.parentInputId = givenParentInputId
      const registered = await this.#core.execute({
        requestId: `child-${randomUUID()}`,
        actor: HOST_ACTOR,
        command: { name: 'collaboration.child.register', input: command as JsonObject },
      })
      if (this.#disposed) return null
      const parentInputId = asString(registered.result.parentInputId)
      if (parentInputId === null) {
        this.#log(`子代理已登记但没有父输入（child=${payload.childSessionId}），领域工具会以 input-not-ready 拒绝`)
      }
      const link: ChildLink = {
        parentSessionId: payload.parentSessionId,
        parentInputId,
        runId: payload.runId,
        provider: payload.provider,
        local: payload.local,
      }
      this.#childLinks.set(payload.childSessionId, link)
      return link
    } catch (error) {
      // 父会话未关联/未授权时 register 会失败；这是正常降级，不影响普通会话。
      this.#log(`登记子代理失败（child=${payload.childSessionId}）：${errorCodeOf(error)} ${messageOf(error)}`)
      return null
    }
  }

  /**
   * 正在执行的直接交付优先；原生子委派使用已登记的父输入。
   */
  #activeInputOf(sessionId: string): string | null {
    const active = asString(this.#activeInputs.get(sessionId))
    if (active !== null) return active
    const child = this.#childLinks.get(sessionId)
    if (child !== undefined) {
      const parentInputId = asString(child.parentInputId)
      if (parentInputId !== null) return parentInputId
    }
    return null
  }

  /** 父输入刚绑定：给「先登记、当时没有父输入」的已登记子会话补一次登记。 */
  #refreshChildren(parentSessionId: string): void {
    const parentInputId = this.#activeInputOf(parentSessionId)
    for (const [childSessionId, link] of this.#childLinks) {
      if (link.parentSessionId !== parentSessionId || link.parentInputId !== null) continue
      void this.#registerChild({
        parentSessionId,
        childSessionId,
        runId: link.runId,
        provider: link.provider,
        local: link.local,
        parentInputId,
      }).catch((error: unknown) => this.#log(`补登记子代理异常：${messageOf(error)}`))
    }
  }

  // --- 原生挂起 ---------------------------------------------------------

  #heldAgent(agent: CollaborationAgent): HeldAgent | null {
    if (
      typeof agent.cancel !== 'function'
      || typeof agent.whenIdle !== 'function'
      || typeof agent.runMaintenance !== 'function'
    ) {
      return null
    }
    return {
      id: agent.id,
      get status() {
        return agent.status === 'running' ? 'running' : 'idle'
      },
      cancel: (cause, options) => agent.cancel?.(cause, options),
      whenIdle: () => agent.whenIdle?.() ?? Promise.resolve(),
      runMaintenance: (task) => agent.runMaintenance?.(task) ?? Promise.reject(new Error('缺少 runMaintenance')),
      ...(agent.inbox === undefined ? {} : { inbox: agent.inbox }),
      ...(agent.send === undefined ? {} : { send: agent.send.bind(agent) }),
    }
  }

  /** 把内存里的挂起意图落到原生控制；没有 live agent 时只保留意图。 */
  async #attachNative(sessionId: string): Promise<NativeHoldOutcome> {
    const agent = this.#agents.get(sessionId)
    if (agent === undefined) {
      return { held: false, reason: '会话当前没有运行中的 Agent；已在领域侧挂起，下次唤醒时自动接上' }
    }
    const held = this.#heldAgent(agent)
    if (held === null) {
      return { held: false, reason: '当前宿主没有提供原生挂起控制（cancel/whenIdle/runMaintenance）' }
    }
    return this.#hold.attach(held)
  }

  async #resumeNative(sessionId: string): Promise<NativeHoldOutcome> {
    try {
      let agent = this.#agents.get(sessionId)
      if (agent === undefined) {
        const controller = this.#rootService<SessionControllerService>('sessionController')
        agent = (await controller?.resolveAgent?.(sessionId))?.agent
      }
      const held = agent === undefined ? null : this.#heldAgent(agent)
      if (held !== null) return await this.#hold.resume(held)
      this.#hold.release(sessionId)
      return { held: false, reason: '挂起意图已解除，目标会话未能打开并唤醒原生队列' }
    } catch (error) {
      this.#hold.release(sessionId)
      return { held: false, reason: messageOf(error) }
    }
  }

  // --- 内部：Core 读写 --------------------------------------------------

  async #contextOf(exec: CollaborationToolExecution): Promise<ToolContext> {
    const agent = exec.agent
    if (agent === undefined) {
      throw new CollaborationToolFailure(
        'input-missing',
        '领域工具缺少真实执行会话（exec.agent 缺失）；不能从模型参数推断身份',
        '请在已关联的原生会话中调用，并确认宿主版本提供工具执行上下文',
      )
    }
    const sessionId = agent.id
    const active = this.#activeInputs.get(sessionId)
    // 子会话的直接交付只能收窄本条输入。宿主仍从正式登记取默认继承范围。
    const child = this.#childLinks.get(sessionId)
    if (child !== undefined) {
      if (child.parentInputId !== null && active !== undefined) return { sessionId, inputId: active, exec }
      if (child.parentInputId !== null) return { sessionId, inputId: child.parentInputId, exec }
      throw new CollaborationToolFailure(
        'input-not-ready',
        '子会话已登记，但父会话还没有已委派的输入依据；暂不能读写领域对象',
        '父会话先完成交付、在原生输入区发送委派，再由子代理重试',
      )
    }
    if (isChildHeader(agent.session?.header)) {
      throw new CollaborationToolFailure(
        'input-not-ready',
        '子会话尚未登记到已委派的父输入，暂不能读写领域对象',
        '父会话先完成交付与委派；仍失败时请在父会话重试或重新创建子代理',
      )
    }
    if (active === undefined) {
      throw new CollaborationToolFailure(
        'input-missing',
        '这条输入没有固定的 DailyScreen 依据；只有从工作台交付并在原生输入区发送的委派才有写入权',
        '请用户从工作台「交给会话」重新交付，并在原生输入区发送带输入依据标记的草稿',
      )
    }
    return { sessionId, inputId: active, exec }
  }

  async #loadScopeView(context: ToolContext): Promise<ScopeView> {
    const raw = await this.#core.read('collaboration.input', { inputId: context.inputId, sessionId: context.sessionId })
    const input = asRecord(raw.input) as unknown as CollaborationInput | null
    if (input === null) {
      throw new CollaborationToolFailure(
        'input-missing',
        '读不到本次输入固定的领域依据；请用户重新交付',
        '从工作台重新「交给会话」并发送新的草稿',
      )
    }
    let hold: ScopeView['hold'] = { state: 'none', reason: null, heldAt: null, releasedAt: null }
    try {
      const rawSession = await this.#core.read('collaboration.session', { sessionId: context.sessionId })
      const session = asRecord(rawSession.session)
      const stored = session === null ? null : asRecord(session.hold)
      if (stored !== null && typeof stored.state === 'string') {
        hold = stored as unknown as ScopeView['hold']
      }
    } catch {
      // 会话投影读不到时只缺 hold 说明，不阻止读取范围。
    }
    return {
      sessionId: context.sessionId,
      inputId: input.inputId,
      scope: input.scope,
      reference: input.reference,
      authorization: input.authorization,
      hold,
    }
  }

  /**
   * `dailyscreen_read kind=context`：按本步已领取的只读引用解析。
   *
   * - 给了 `contextRef`：必须是本步可用引用，否则 `context-unavailable`；
   * - 没给：0 条 → `context-unavailable`；1 条 → 默认使用；多条 → 要求显式指定。
   * 引用内容每次都从 Core 的绑定事实读取，Host 只保存“本步可用的 contextRef 列表”。
   */
  async #readContextRef(sessionId: string, contextRef: string | undefined): Promise<ContextRefView> {
    const active = this.#activeContexts.get(sessionId) ?? []
    const requested = contextRef === undefined ? '' : contextRef.trim()
    if (requested !== '') {
      const entry = active.find((item) => item.contextRef === requested)
      if (entry === undefined) {
        throw new CollaborationToolFailure(
          COLLABORATION_ERRORS.contextUnavailable,
          `引用 ${requested} 不是本条输入采用的页面对象引用`,
          '只用本条输入实际附上的 contextRef；需要别的对象时，请用户从工作台重新附上引用再发送',
        )
      }
      return await this.#contextRefView(sessionId, entry)
    }
    const distinct = new Map<string, ActiveContext>()
    for (const entry of active) {
      if (!distinct.has(entry.contextRef)) distinct.set(entry.contextRef, entry)
    }
    const first = distinct.values().next()
    if (first.done === true) {
      throw new CollaborationToolFailure(
        COLLABORATION_ERRORS.contextUnavailable,
        '本条输入没有页面对象引用',
        '请用户从工作台详情页「附上引用」并在原生输入区发送后再读取',
      )
    }
    if (distinct.size > 1) {
      throw new CollaborationToolFailure(
        'invalid-input',
        '本条输入采用多条引用，请用 contextRef 指定',
        `可选：${[...distinct.keys()].join('、')}`,
      )
    }
    return await this.#contextRefView(sessionId, first.value)
  }

  /** 从 Core 回读一条引用的绑定事实，组装给模型的只读依据。 */
  async #contextRefView(sessionId: string, entry: ActiveContext): Promise<ContextRefView> {
    let raw: JsonObject
    try {
      raw = await this.#core.read('collaboration.context', {
        sessionId,
        nativeMessageId: entry.nativeMessageId,
        contextRef: entry.contextRef,
      })
    } catch (error) {
      throw new CollaborationToolFailure(
        COLLABORATION_ERRORS.contextUnavailable,
        `读取页面对象引用 ${entry.contextRef} 失败：${errorCodeOf(error)} ${messageOf(error)}`,
        '请用户重新附上引用并原生发送；原生会话可以继续，不必修复引用',
      )
    }
    const row = asArray(raw.bindings)
      .map((item) => asRecord(item))
      .find((item): item is Record<string, unknown> => item !== null && asString(item.contextRef) === entry.contextRef)
    const reference = row === undefined ? null : asRecord(row.reference)
    const actual = reference ?? asRecord(raw.reference)
    if (actual === null) {
      throw new CollaborationToolFailure(
        COLLABORATION_ERRORS.contextUnavailable,
        `页面对象引用 ${entry.contextRef} 已不可用`,
        '请用户重新附上引用并原生发送；本条输入不能继续使用这条引用',
      )
    }
    const object = asRecord(actual.object)
    const conditions = asRecord(actual.conditions)
    const label = asString(actual.label)
    const fixedAt = asString(actual.fixedAt)
    if (object === null || conditions === null || label === null || fixedAt === null) {
      throw new CollaborationToolFailure(
        COLLABORATION_ERRORS.contextUnavailable,
        `页面对象引用 ${entry.contextRef} 的结构不完整`,
        '请用户重新附上引用并原生发送',
      )
    }
    return {
      contextRef: entry.contextRef,
      nativeMessageId: entry.nativeMessageId,
      object: object as unknown as PageObjectRef,
      conditions: conditions as unknown as PageReferenceConditions,
      label,
      fixedAt,
    }
  }

  /**
   * 某会话最近的写行；回执范围核对用。读不到时直接失败：不能因为归属读不出来
   * 就跳过“本次输入”的核对，把另一条输入的回执当成本次结果返回。
   */
  async #sessionWrites(sessionId: string): Promise<Array<Record<string, unknown>>> {
    const raw = await this.#core.read('collaboration.session', { sessionId })
    return asArray(raw.writes)
      .map((row) => asRecord(row))
      .filter((row): row is Record<string, unknown> => row !== null)
  }

  #assertInScope(allowed: ReadonlySet<string>, securityId: string): void {
    if (allowed.has(securityId)) return
    throw new CollaborationToolFailure(
      'out-of-scope',
      `${securityId} 不在本次输入固定的范围内`,
      '需要处理范围外的证券时，请用户从工作台重新交付那批对象',
    )
  }

  /**
   * 监控命中读取的固定范围：复用本条输入已固定的交付范围，不另造一套。
   * 规则/状态/运行不受证券范围限制；只有 hits/hit 按这里收窄。
   */
  async #monitorHitScope(exec: CollaborationToolExecution): Promise<{
    allowed: ReadonlySet<string>
    groupId: string | null
  }> {
    const view = await this.#loadScopeView(await this.#contextOf(exec))
    return {
      allowed: new Set(view.scope.securities.map((item) => item.securityId)),
      groupId: view.scope.kind === 'observation-group' ? view.scope.groupId ?? null : null,
    }
  }

  /**
   * 读取本步采用的监控提示引用（页面对象 + 固定的评估依据）。
   *
   * - 本步没有页面对象引用 → `null`（调用方按已交付范围处理）；
   * - 显式 `contextRef` 必须是本步采用的那一条；多条引用未指定时给出可选列表
   *   （与 `dailyscreen_read kind=context` 同一语义）；
   * - 选中的引用不是监控提示引用（没有 `filters.monitoring`）→ `null`：仍按交付范围读，
   *   不把普通个股引用当成固定评估依据。
   */
  async #monitorReference(
    exec: CollaborationToolExecution,
    contextRef: string | undefined,
  ): Promise<MonitorReferenceBinding | null> {
    const agent = exec.agent
    if (agent === undefined) {
      throw new CollaborationToolFailure(
        'input-missing',
        '领域工具缺少真实执行会话（exec.agent 缺失）；不能从模型参数推断身份',
        '请在已关联的原生会话中调用，并确认宿主版本提供工具执行上下文',
      )
    }
    const requested = contextRef === undefined ? '' : contextRef.trim()
    const distinct = new Map<string, ActiveContext>()
    for (const entry of this.#activeContexts.get(agent.id) ?? []) {
      if (!distinct.has(entry.contextRef)) distinct.set(entry.contextRef, entry)
    }
    if (distinct.size === 0) {
      if (requested === '') return null
      throw new CollaborationToolFailure(
        COLLABORATION_ERRORS.contextUnavailable,
        '本条输入没有页面对象引用',
        '请用户从监控提示详情「附上引用」并在原生输入区发送后再读取',
      )
    }
    let entry: ActiveContext | undefined
    if (requested === '') {
      if (distinct.size > 1) {
        throw new CollaborationToolFailure(
          'invalid-input',
          '本条输入采用多条引用，请用 contextRef 指定要读取的监控提示',
          `可选：${[...distinct.keys()].join('、')}`,
        )
      }
      entry = distinct.values().next().value
    } else {
      entry = distinct.get(requested)
      if (entry === undefined) {
        throw new CollaborationToolFailure(
          COLLABORATION_ERRORS.contextUnavailable,
          `引用 ${requested} 不是本条输入采用的页面对象引用`,
          `只用本条输入实际附上的 contextRef；可选：${[...distinct.keys()].join('、')}`,
        )
      }
    }
    if (entry === undefined) return null
    const view = await this.#contextRefView(agent.id, entry)
    const monitoring = monitorReferenceFilterOf(view.conditions)
    if (monitoring === null) {
      if (view.conditions.source === 'monitoring-hits') {
        throw new CollaborationToolFailure(
          'invalid-input',
          `引用 ${view.contextRef} 缺少固定的监控评估依据`,
          '请用户从监控提示详情重新附上引用；引用需要带评估日与结果 ID',
        )
      }
      return null
    }
    return { view, monitoring }
  }

  /** 按引用固定的评估依据读提示列表；Core 在分页前按引用对象与结果 ID 过滤。 */
  async #monitorHitsByReference(
    reference: MonitorReferenceBinding,
    args: DailyscreenMonitorArgs,
  ): Promise<Record<string, unknown>> {
    const filter = reference.monitoring
    if (args.date !== undefined && args.date !== filter.targetDate) {
      throw new CollaborationToolFailure(
        'invalid-input',
        `引用固定的是 ${filter.targetDate} 的评估结果，与 date ${args.date} 不一致`,
        '要读取其他评估日，请用户从工作台重新附上那一天的提示引用',
      )
    }
    const object = reference.view.object
    const securityIds = object.kind === 'observation-group' ? [] : [object.id]
    const groupIds = object.kind === 'observation-group' ? [object.id] : []
    if (args.securityId !== undefined && !securityIds.includes(args.securityId)) {
      throw new CollaborationToolFailure(
        'out-of-scope',
        `${args.securityId} 不是引用的对象`,
        '只读取引用固定的对象；需要其他证券时，请用户从工作台重新附上引用',
      )
    }
    if (args.groupId !== undefined && !groupIds.includes(args.groupId)) {
      throw new CollaborationToolFailure(
        'out-of-scope',
        `观察组 ${args.groupId} 不是引用的对象`,
        '只读取引用固定的观察组；需要其他组时，请用户从工作台重新附上引用',
      )
    }
    const raw = await this.#core.read('monitoring.hits', {
      date: filter.targetDate,
      evaluationIds: filter.evaluationIds,
      // 两个维度都传：空数组表示另一类主体不在引用范围内（与委派过滤同一语义）。
      securityIds,
      groupIds,
      ...(args.ruleKey === undefined ? {} : { ruleKey: args.ruleKey }),
      ...(args.securityId === undefined ? {} : { securityId: args.securityId }),
      ...(args.groupId === undefined ? {} : { groupId: args.groupId }),
      limit: 50,
    }) as unknown as Record<string, unknown>
    return this.#monitorHitsResult(
      raw,
      {
        contextRef: reference.view.contextRef,
        fixed: true,
        evaluationIds: filter.evaluationIds,
        scope: { securityIds, groupIds },
      },
      '按本条引用固定的评估结果读取；需要其他日期或对象时，请用户从工作台重新附上引用。',
    )
  }

  /**
   * 按引用读一条提示的完整依据：主体取引用对象，评估日与结果 ID 取固定条件。
   * 显式传入的 date/subject 必须与引用一致，避免把另一天的结果当成本次依据。
   */
  async #monitorHitByReference(
    reference: MonitorReferenceBinding,
    args: DailyscreenMonitorArgs,
  ): Promise<Record<string, unknown>> {
    const filter = reference.monitoring
    if (args.date !== undefined && args.date !== filter.targetDate) {
      throw new CollaborationToolFailure(
        'invalid-input',
        `引用固定的是 ${filter.targetDate} 的评估结果，与 date ${args.date} 不一致`,
        '要读取其他评估日，请用户从工作台重新附上那一天的提示引用',
      )
    }
    const object = reference.view.object
    const subjectKind: 'security' | 'group' = object.kind === 'observation-group' ? 'group' : 'security'
    const subjectId = object.id
    if (args.subjectKind !== undefined && args.subjectKind !== subjectKind) {
      throw new CollaborationToolFailure(
        'invalid-input',
        `引用固定的主体是${subjectKind === 'group' ? '观察组' : '证券'}，与 subjectKind ${args.subjectKind} 不一致`,
        '引用决定要读的对象；要读其他主体，请从工作台重新附上引用',
      )
    }
    if (args.subjectId !== undefined && args.subjectId !== subjectId) {
      throw new CollaborationToolFailure(
        'invalid-input',
        `引用固定的主体是 ${subjectId}，与 subjectId ${args.subjectId} 不一致`,
        '引用决定要读的对象；要读其他主体，请从工作台重新附上引用',
      )
    }
    if (args.securityId !== undefined && (subjectKind !== 'security' || args.securityId !== subjectId)) {
      throw new CollaborationToolFailure(
        'out-of-scope',
        `${args.securityId} 不是引用的对象`,
        '只读取引用固定的对象；需要其他证券时，请用户从工作台重新附上引用',
      )
    }
    if (args.groupId !== undefined && (subjectKind !== 'group' || args.groupId !== subjectId)) {
      throw new CollaborationToolFailure(
        'out-of-scope',
        `观察组 ${args.groupId} 不是引用的对象`,
        '只读取引用固定的观察组；需要其他组时，请用户从工作台重新附上引用',
      )
    }
    const raw = await this.#core.read('monitoring.hit', {
      date: filter.targetDate,
      subjectKind,
      subjectId,
      evaluationIds: filter.evaluationIds,
    }) as unknown as Record<string, unknown>
    return {
      ...raw,
      contextRef: reference.view.contextRef,
      evaluationIds: filter.evaluationIds,
      // Core 在固定读回时给 fixed；旧 Core 没有该字段时按“固定读取”处理。
      fixed: typeof raw.fixed === 'boolean' ? raw.fixed : true,
    }
  }

  /**
   * 提示列表读回的公共形状：范围过滤和统计都以 Core 返回为准，Host 不再二次过滤
   * 或重算（重算会把“只读固定范围”伪装成全天覆盖）。
   */
  #monitorHitsResult(
    raw: Record<string, unknown>,
    extra: Record<string, unknown>,
    fallbackNextStep: string,
  ): Record<string, unknown> {
    const hits = asArray(raw.hits)
      .map((row) => asRecord(row))
      .filter((row): row is Record<string, unknown> => row !== null)
    const totals = asRecord(raw.totals)
    const emptyReason = raw.emptyReason
    const coreNextStep = typeof raw.nextStep === 'string' ? raw.nextStep.trim() : ''
    return {
      date: raw.date ?? null,
      dates: asArray(raw.dates),
      hits,
      total: typeof raw.total === 'number' ? raw.total : hits.length,
      offset: typeof raw.offset === 'number' ? raw.offset : 0,
      limit: typeof raw.limit === 'number' ? raw.limit : 50,
      totals: totals ?? { subjects: hits.length, rules: [] },
      emptyReason: emptyReason === 'no-evaluation' || emptyReason === 'no-hits' || emptyReason === 'insufficient-coverage'
        ? emptyReason
        : null,
      ...extra,
      // Core 的业务说明在前，Host 只补“这是固定范围/引用”的读法，不覆盖 Core 的原因。
      nextStep: coreNextStep === '' ? fallbackNextStep : `${coreNextStep} ${fallbackNextStep}`,
    }
  }

  /** 清理待归类池：先读 Core 的只读清理池并核对范围，再走与普通写入相同的 begin/settle。 */
  async #runCleanup(args: DailyscreenDecideArgs, exec: CollaborationToolExecution): Promise<Record<string, unknown>> {
    const view = await this.#loadScopeView(await this.#contextOf(exec))
    const allowed = new Set(view.scope.securities.map((item) => item.securityId))
    // 池的对象选择规则只在 Core 一处（classification.cleanup_candidates）：按导入日取
    // pending/later 的同一批对象，Host 不再扫描全局队列，别的日期候选不会挡住按日清理。
    const importDate = view.scope.filters?.importDate ?? null
    const raw = await this.#core.read('candidate.cleanup-pool', { importDate })
    const rows = asArray(raw.items)
    const total = typeof raw.total === 'number' && Number.isFinite(raw.total) ? raw.total : rows.length
    if (raw.truncated === true || total > 500 || rows.length > 500) {
      throw new CollaborationToolFailure(
        'out-of-scope',
        `待归类池共 ${Math.max(total, rows.length)} 只，超过一次写入可登记的对象上限 500`,
        '请用户缩小交付范围或按导入日分批，或逐只归类',
      )
    }
    const pool: Array<{ candidateId: string; securityId: string }> = []
    const outside: string[] = []
    for (const row of rows) {
      const entry = asRecord(row)
      if (entry === null) continue
      const securityId = asString(entry.securityId) ?? asString(entry.candidateId)
      const candidateId = asString(entry.candidateId) ?? securityId
      if (securityId === null || candidateId === null) continue
      if (!allowed.has(securityId)) {
        outside.push(securityId)
        continue
      }
      pool.push({ candidateId, securityId })
    }
    if (outside.length > 0) {
      throw new CollaborationToolFailure(
        'out-of-scope',
        `待归类池里有 ${outside.length} 只不在本次范围内（如 ${outside[0]}）；清理会影响范围外对象`,
        '请分别对每个范围交付后再清理，或逐只归类',
      )
    }
    const input: JsonObject = { expectedCandidateIds: pool.map((item) => item.candidateId) }
    if (importDate !== null) input.importDate = importDate
    const objects: WriteObjectRef[] = pool.map((item) => ({ kind: 'candidate', id: item.candidateId }))
    if (objects.length === 0) {
      // 池已空：没有对象可登记，也没有范围/挂起之外的风险；仍走同一命令与回执规则。
      return this.#executeDomain(exec, 'candidate.cleanup', input, args.requestId)
    }
    return this.#write(exec, 'candidate.cleanup', input, objects, args.requestId)
  }

  /** 一次写工具：begin → 领域命令 → settle；任何失败都先 settle(failed) 再返回结构化结果。 */
  async #write(
    exec: CollaborationToolExecution,
    commandName: string,
    input: JsonObject,
    objects: WriteObjectRef[],
    requestId: string | undefined,
  ): Promise<Record<string, unknown>> {
    const context = await this.#contextOf(exec)
    const domainRequestId = requestId === undefined || requestId.trim() === '' ? randomUUID() : requestId
    const actor = this.#agentActor(context, exec)
    let begun = false
    let settled = false
    let tracked: { promise: Promise<void>; settle: () => void } | null = null
    try {
      if (exec.signal?.aborted) {
        throw new CollaborationToolFailure('aborted', '工具执行已取消，未提交任何写入')
      }
      if (objects.length > 0) {
        await this.#core.execute({
          requestId: transportId(domainRequestId, 'begin'),
          actor,
          command: {
            name: 'collaboration.write.begin',
            input: {
              requestId: domainRequestId,
              sessionId: context.sessionId,
              inputId: context.inputId,
              toolCallId: exec.callId,
              objects: objects as unknown as JsonObject,
            },
          },
        })
        begun = true
      }
      tracked = this.#trackWrite(domainRequestId)
      const result = await this.#core.execute({
        requestId: domainRequestId,
        actor,
        command: { name: commandName, input },
      })
      if (result.status === 'conflict') {
        await this.#settleWrite(domainRequestId, 'failed', '人工裁决中的同对象写入')
        settled = true
        throw new CollaborationToolFailure(
          'write-conflict-pending',
          '同对象正在等待人工裁决；这次写入没有提交',
          '等用户在协作面板完成裁决后再重试，不要重复提交',
        )
      }
      await this.#settleWrite(domainRequestId, 'committed')
      settled = true
      return this.#domainResult(domainRequestId, result)
    } catch (error) {
      if (settled) throw error
      // 传输断开只代表结果未知：先读回执。有回执说明已提交，按 replayed 返回同一个结果；
      // 没有回执保留在途，让用户/模型用同一个 requestId 查回执或重试，绝不结算 failed。
      if (begun && isUnknownWriteOutcome(error)) {
        const replayed = await this.#readReceiptResult(domainRequestId)
        if (replayed !== null) {
          await this.#settleWrite(domainRequestId, 'committed')
          return replayed
        }
        throw new CollaborationToolFailure(
          'write-unknown',
          `写入结果未知（${errorCodeOf(error)}: ${messageOf(error)}），也没有读到回执；不能确认是否已提交`,
          `用同一个 requestId（${domainRequestId}）调用 dailyscreen_read kind=receipt 核对，或按原身份重试；不要换 requestId`,
        )
      }
      if (begun) {
        await this.#settleWrite(domainRequestId, 'failed', `${errorCodeOf(error)}: ${messageOf(error)}`)
      }
      throw error
    } finally {
      tracked?.settle()
      if (tracked !== null) this.#writes.delete(domainRequestId)
    }
  }

  /** 结果未知时按原 requestId 读回执；读不到（不存在或读失败）返回 null。 */
  async #readReceiptResult(domainRequestId: string): Promise<Record<string, unknown> | null> {
    try {
      const found = await this.#core.receipt(domainRequestId)
      const replayed: DomainToolResult = {
        requestId: domainRequestId,
        status: 'replayed',
        receipt: found.receipt as unknown as Record<string, unknown>,
        result: found.result,
      }
      return replayed as unknown as Record<string, unknown>
    } catch (error) {
      this.#log(`结果未知后读取回执失败（requestId=${domainRequestId}）：${errorCodeOf(error)} ${messageOf(error)}`)
      return null
    }
  }

  /** 无需在途登记的空清理：仍走同一命令与回执规则。 */
  async #executeDomain(
    exec: CollaborationToolExecution,
    commandName: string,
    input: JsonObject,
    requestId: string | undefined,
  ): Promise<Record<string, unknown>> {
    const context = await this.#contextOf(exec)
    const domainRequestId = requestId === undefined || requestId.trim() === '' ? randomUUID() : requestId
    try {
      const result = await this.#core.execute({
        requestId: domainRequestId,
        actor: this.#agentActor(context, exec),
        command: { name: commandName, input },
      })
      return this.#domainResult(domainRequestId, result)
    } catch (error) {
      if (!isUnknownWriteOutcome(error)) throw error
      // 传输超时只代表结果未知：先按原身份查回执；没有回执时把自动生成的
      // requestId 一并返回，调用者才能核对或按原身份重试，而不是换身份重写。
      const replayed = await this.#readReceiptResult(domainRequestId)
      if (replayed !== null) return replayed
      throw new CollaborationToolFailure(
        'write-unknown',
        `写入结果未知（${errorCodeOf(error)}: ${messageOf(error)}），也没有读到回执；不能确认是否已提交`,
        `用同一个 requestId（${domainRequestId}）调用 dailyscreen_read kind=receipt 核对，或按原身份重试；不要换 requestId`,
        domainRequestId,
      )
    }
  }

  #domainResult(domainRequestId: string, result: ExecuteResult): Record<string, unknown> {
    const output: DomainToolResult = {
      requestId: domainRequestId,
      status: result.status,
      receipt: (result.receipt ?? {}) as unknown as Record<string, unknown>,
      result: result.result,
    }
    return output as unknown as Record<string, unknown>
  }

  async #settleWrite(domainRequestId: string, status: 'committed' | 'failed', note?: string): Promise<void> {
    try {
      await this.#core.execute({
        requestId: transportId(domainRequestId, 'settle'),
        actor: HOST_ACTOR,
        command: {
          name: 'collaboration.write.settle',
          input: {
            requestId: domainRequestId,
            status,
            ...(note === undefined ? {} : { note: note.slice(0, 500) }),
          },
        },
      })
    } catch (error) {
      // 结算失败不能吞掉真实领域结果；Core 的 write 行会停在 inflight，交给工作台看。
      this.#log(`写入结算失败（requestId=${domainRequestId} status=${status}）：${errorCodeOf(error)} ${messageOf(error)}`)
    }
  }

  #trackWrite(domainRequestId: string): { promise: Promise<void>; settle: () => void } {
    let release = (): void => {}
    const promise = new Promise<void>((resolve) => {
      release = resolve
    })
    const tracked = { promise, settle: release }
    this.#writes.set(domainRequestId, tracked)
    return tracked
  }

  #agentActor(context: ToolContext, exec: CollaborationToolExecution): Actor {
    return {
      id: context.sessionId,
      label: 'DailyScreen Agent',
      kind: 'agent',
      sessionId: context.sessionId,
      inputId: context.inputId,
      toolCallId: exec.callId,
    }
  }

  // --- 内部：冲突 -------------------------------------------------------

  async #conflictOutcome(raw: JsonObject): Promise<CollaborationConflictResult> {
    const conflict = asRecord(raw.conflict) as unknown as CollaborationConflict | null
    if (conflict === null) throw new HttpError(502, 'invalid-result', 'Core 的冲突结果缺少 conflict')
    this.#conflicts.set(conflict.conflictId, conflict)
    // 多对象冲突可能涉及多条会话：以 Core 的 sessions 为准，旧 Core 只给 session 时回退成一条。
    const primary = asRecord(raw.session) as unknown as CollaborationSession | null
    const sessions = asArray(raw.sessions)
      .map((row) => asRecord(row) as unknown as CollaborationSession | null)
      .filter((row): row is CollaborationSession => row !== null && asString(row.sessionId) !== null)
    if (sessions.length === 0 && primary !== null) sessions.push(primary)
    const nativeHolds = await this.#applyConflictSessions(sessions)
    const session = sessions.find((item) => item.sessionId === conflict.agentSessionId) ?? sessions[0] ?? null
    const inflight = Array.isArray(raw.inflight)
      ? (raw.inflight as unknown as CollaborationWrite[])
      : undefined
    const receipt = raw.receipt === undefined
      ? undefined
      : (raw.receipt as unknown as DomainReceiptEnvelope)
    return {
      conflict,
      ...(inflight === undefined ? {} : { inflight }),
      session,
      ...(sessions.length === 0 ? {} : { sessions }),
      ...(Object.keys(nativeHolds).length === 0 ? {} : { nativeHolds }),
      ...(receipt === undefined ? {} : { receipt }),
    }
  }

  /** 冲突裁决涉及的每条会话都同步 link 与原生占位；人工优先时逐条挂起。 */
  async #applyConflictSessions(sessions: CollaborationSession[]): Promise<Record<string, NativeHoldOutcome>> {
    const outcomes: Record<string, NativeHoldOutcome> = {}
    await Promise.all(sessions.map(async (session) => {
      const link = this.#links.get(session.sessionId)
      this.#links.set(session.sessionId, {
        linkedAt: link?.linkedAt ?? this.#now(),
        parentSessionId: link?.parentSessionId ?? session.parentSessionId ?? null,
        hold: session.hold.state,
      })
      if (session.hold.state === 'held') {
        this.#hold.markHeld(session.sessionId)
        try {
          outcomes[session.sessionId] = await this.#attachNative(session.sessionId)
        } catch (error) {
          outcomes[session.sessionId] = { held: false, reason: messageOf(error) }
        }
      } else {
        this.#hold.release(session.sessionId)
      }
    }))
    return outcomes
  }

  /**
   * commit 前的本地闸门：本进程里这个冲突的 Agent 写入还没结算时直接 409，
   * 让工作台按约定轮询；Core 仍有持久检查，这里只是更快的同一结论。
   */
  #assertNoInflight(conflictId: string): void {
    const conflict = this.#conflicts.get(conflictId)
    if (conflict === undefined) return
    const requestIds = new Set<string>()
    const rawWrites = (conflict as { agentWrites?: unknown }).agentWrites
    for (const entry of Array.isArray(rawWrites) ? rawWrites : []) {
      const requestId = asRecord(entry) === null ? null : asString(asRecord(entry)?.requestId)
      if (requestId !== null) requestIds.add(requestId)
    }
    const mainId = asString(conflict.agentWriteRequestId)
    if (requestIds.size === 0 && mainId !== null) requestIds.add(mainId)
    const pending = [...requestIds].filter((requestId) => this.#writes.has(requestId))
    if (pending.length === 0) return
    throw new HttpError(
      409,
      'agent-still-writing',
      `同对象仍有在途 Agent 写入（${pending.join('、')}）未结算；结算后再收尾`,
    )
  }

  // --- 内部：注册与恢复 -------------------------------------------------

  #registerTools(): void {
    const tools = this.#rootService<ToolsService>('tools')
    if (tools === undefined || typeof tools.register !== 'function') {
      this.#log('宿主未提供 tools 服务：DailyScreen 领域工具未注册（路由与协作面板仍可用）')
      return
    }
    const definitions = [
      ...createCollaborationToolDefinitions(this),
      ...createResearchToolDefinitions(this),
      createKnowledgeToolDefinition(this),
    ]
    const when = ({ agent }: { agent: CollaborationAgent }): boolean | Promise<boolean> => {
      if (agent === undefined || typeof agent.id !== 'string') return false
      const linked = () => this.#links.has(agent.id) || this.#childLinks.has(agent.id)
      const registration = this.#childRegistrations.get(agent.id)
      if (registration === undefined) return linked()
      // rc.5 在 pre-step 前解析工具。首轮等待正式 start 事件触发的登记完成。
      return registration.then((ready) => ready && linked())
    }
    for (const definition of definitions) {
      try {
        const dispose = tools.register(definition, { when })
        this.#tools.push(() => this.#disposeOne(dispose))
      } catch (error) {
        this.#log(`注册领域工具 ${definition.name} 失败：${messageOf(error)}`)
      }
    }
  }

  #listen(event: string, listener: (...args: never[]) => unknown): void {
    const on = this.#ctx?.on
    if (typeof on !== 'function') return
    try {
      const dispose = on.call(this.#ctx, event, listener)
      this.#listeners.push(() => this.#disposeOne(dispose))
    } catch (error) {
      this.#log(`监听 ${event} 失败：${messageOf(error)}`)
    }
  }

  #payloadAgent(payload: unknown): CollaborationAgent | null {
    if (!isRecord(payload)) return null
    const agent = asRecord(payload.agent)
    if (agent === null || typeof agent.id !== 'string') return null
    return agent as unknown as CollaborationAgent
  }

  #rememberAgent(agent: CollaborationAgent): void {
    this.#agents.set(agent.id, agent)
  }

  #targetSession(sessionId: string, summary: Record<string, unknown> | null): CollaborationTargetSession {
    const link = this.#links.get(sessionId)
    let updatedAt: string | null = null
    if (summary !== null && typeof summary.updatedAt === 'number' && Number.isFinite(summary.updatedAt)) {
      updatedAt = new Date(summary.updatedAt).toISOString()
    } else if (summary !== null && typeof summary.updatedAt === 'string') {
      updatedAt = summary.updatedAt
    }
    return {
      sessionId,
      title: null,
      updatedAt,
      live: summary !== null && summary.running === true,
      linked: link !== undefined,
      held: this.#hold.isHeld(sessionId) || link?.hold === 'held',
    }
  }

  #reconcile(overview: CollaborationOverview): void {
    for (const session of overview.sessions) {
      if (typeof session.sessionId !== 'string') continue
      this.#links.set(session.sessionId, {
        linkedAt: session.linkedAt,
        parentSessionId: session.parentSessionId,
        hold: session.hold.state,
      })
      if (session.parentSessionId !== null && session.childDelegation !== undefined) {
        this.#childLinks.set(session.sessionId, {
          parentSessionId: session.parentSessionId,
          ...session.childDelegation,
        })
      }
    }
    for (const [sessionId, agent] of this.#agents) {
      const link = this.#links.get(sessionId)
      if (link === undefined) continue
      void this.#ensureSkill(agent).catch((error: unknown) => this.#log(`注册协作 Skill 异常：${messageOf(error)}`))
      if (link.hold === 'held') {
        this.#hold.markHeld(sessionId)
        const held = this.#heldAgent(agent)
        if (held?.status === 'idle') this.#hold.onStatus(held, 'idle')
        else void this.#attachNative(sessionId).catch((error: unknown) => this.#log(`原生挂起异常：${messageOf(error)}`))
      } else {
        this.#hold.release(sessionId)
      }
    }
  }

  /** 同一宿主 Skills 服务的两处读取（属性可能抛错）；失败由调用方降级。 */
  #skillsServiceOf(ctx: AgentContextLike): SkillsService | undefined {
    return (typeof ctx.get === 'function' ? ctx.get('skills') : ctx.skills) as SkillsService | undefined
  }

  async #ensureSkill(agent: CollaborationAgent): Promise<void> {
    if (this.#disposed) return
    // 只给「已关联会话」或「已由 Core 登记的子会话」注册；继承历史但没有显式授权的
    // 子代理不应看到这套方法。
    if (!this.#links.has(agent.id) && !this.#childLinks.has(agent.id)) return
    if (this.#skillBusy.has(agent.id)) return
    const ctx = agent.ctx
    if (ctx === undefined) return
    this.#skillBusy.add(agent.id)
    try {
      // rc.5 的 ctx.get 保留调用作用域，也能读取未静态注入的服务。
      const skills = this.#skillsServiceOf(ctx)
      if (typeof skills?.register === 'function') {
        // 随包分发的协作/研究说明只注册一次；共享方法由 provider 按会话提供。
        if (this.#skills.length > 0 && !this.#skillDisposers.has(agent.id)) {
          const disposers: Array<() => void> = []
          for (const skill of this.#skills) {
            const dispose = skills.register({
              ...skill,
              source: 'runtime',
              invocation: { modelInvocable: true, userInvocable: true },
            })
            disposers.push(() => this.#disposeOne(dispose))
          }
          this.#skillDisposers.set(agent.id, () => {
            for (const dispose of disposers) dispose()
          })
        }
        if (this.#methodProviderDisposers.has(agent.id)) {
          this.#invalidateMethodCatalog(agent.id)
          return
        }
        if (typeof skills.registerProvider !== 'function') {
          this.#log(`宿主 Skills 缺少 registerProvider，共享方法 Skill 无法按版本发现（session=${agent.id}）`)
          return
        }
        const active = { value: true }
        let invalidate: (() => void) | null = null
        const provider = this.#createMethodProvider(active)
        const dispose = skills.registerProvider((control) => {
          invalidate = () => control.invalidate()
          return provider
        })
        this.#methodProviderDisposers.set(agent.id, () => {
          active.value = false
          this.#methodProviderDisposers.delete(agent.id)
          this.#methodProviderControls.delete(agent.id)
          this.#disposeOne(dispose)
        })
        this.#methodProviderControls.set(agent.id, () => {
          if (active.value) invalidate?.()
        })
        this.#invalidateMethodCatalog(agent.id)
        return
      }
    } catch (error) {
      this.#log(`注册领域 Skill 失败（session=${agent.id}）：${messageOf(error)}`)
      return
    } finally {
      this.#skillBusy.delete(agent.id)
    }
    // 根注册表会把同名 Skill 暴露到所有会话，也无法跟着单个 Agent 的生命周期卸载。
    if (this.#skillsSkipped) return
    this.#skillsSkipped = true
    this.#log('宿主未提供会话作用域的 skills 服务：领域 Skill 未注册（领域工具仍可用）')
  }

  #rootService<T>(name: string): T | undefined {
    const get = this.#ctx?.get
    if (typeof get !== 'function') return undefined
    try {
      const service = get.call(this.#ctx, name)
      return service === null || service === undefined ? undefined : (service as T)
    } catch {
      return undefined
    }
  }

  #recordBlocked(sessionId: string, messageIds: string[], reason: string): void {
    const record: BlockedRecord = { at: this.#now(), sessionId, messageIds, reason }
    this.#blocked.push(record)
    if (this.#blocked.length > MAX_BLOCKED_RECORDS) this.#blocked.shift()
    this.#log(`协作执行前拒绝：session=${sessionId} messages=${messageIds.join(',')} 原因=${reason}`)
  }

  /** 引用不可用只记内存诊断；绝不 reject，也绝不进用户主界面文案。 */
  #recordContextIssue(issue: ContextIssue): void {
    this.#contextIssues.push(issue)
    if (this.#contextIssues.length > MAX_CONTEXT_ISSUES) this.#contextIssues.shift()
    this.#log(
      `页面对象引用不可用：session=${issue.sessionId} message=${issue.nativeMessageId} `
      + `ref=${issue.contextRef} 原因=${issue.reason}`,
    )
  }

  #disposeOne(dispose: unknown): void {
    try {
      if (typeof dispose === 'function') dispose()
      else if (dispose !== null && typeof dispose === 'object' && typeof (dispose as { dispose?: unknown }).dispose === 'function') {
        ;(dispose as { dispose: () => void }).dispose()
      }
    } catch (error) {
      this.#log(`释放注册失败：${messageOf(error)}`)
    }
  }

  #now(): string {
    return this.#options.now?.() ?? new Date().toISOString()
  }

  #log(line: string): void {
    this.#options.log?.(line)
  }
}

function requireToolString(value: unknown, field: string, message: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CollaborationToolFailure('invalid-input', `${field} 必须是非空字符串：${message}`)
  }
  return value.trim()
}

/** 必需的业务日期参数：只收 `YYYY-MM-DD` 且真实存在。 */
function requireToolDate(value: unknown, field: string): string {
  if (!isOutcomeDate(value)) {
    throw new CollaborationToolFailure(
      'invalid-input',
      `${field} 必须是 YYYY-MM-DD 的真实日期`,
      '按实际采用的分析区间传入起止日；不要用当前日期或估算日期代替',
    )
  }
  return value
}

/** 可选的业务日期参数：缺省返回 null，给了就必须合法。 */
function optionalToolDate(value: unknown, field: string): string | null {
  if (value === undefined) return null
  return requireToolDate(value, field)
}

/** 把可选数值钳在范围内；缺省或非法按 fallback 处理（Core 仍会再校验一次）。 */
function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(Math.max(Math.trunc(value), min), max)
}

/** Core 覆盖字段里的计数；缺失或非法按 0（只影响可读说明，不参与判断）。 */
function numberValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/**
 * 从页面引用条件里读出监控提示的固定评估依据；不是监控引用时返回 null。
 *
 * Core 已经校验并保存过这份条件，这里只做形状与日期复核：缺少评估日或结果 ID
 * 的引用不能当成“固定旧结果”的依据。
 */
function monitorReferenceFilterOf(conditions: PageReferenceConditions): MonitoringReferenceFilter | null {
  const filters = conditions.filters
  if (filters === null || filters === undefined) return null
  const raw = filters.monitoring
  if (raw === undefined || raw === null) return null
  const targetDate = typeof raw.targetDate === 'string' ? raw.targetDate.trim() : ''
  if (!isOutcomeDate(targetDate)) return null
  const ruleKeys = Array.isArray(raw.ruleKeys)
    ? raw.ruleKeys.filter((key): key is string => typeof key === 'string' && key.trim() !== '')
    : []
  const evaluationIds = Array.isArray(raw.evaluationIds)
    ? raw.evaluationIds.filter((id): id is string => typeof id === 'string' && id.trim() !== '')
    : []
  if (evaluationIds.length === 0) return null
  return { targetDate, ruleKeys, evaluationIds }
}

/** 共享方法的 Skill 名：前缀避免与随包 Skill 或其他插件的名字冲突。 */
function methodSkillName(name: string): string {
  return `dailyscreen-method-${name}`
}

function clipText(text: string, limit: number): string {
  const normalized = text.replaceAll(/\s+/g, ' ').trim()
  return normalized.length <= limit ? normalized : `${normalized.slice(0, limit - 1)}…`
}

/** 目录里的摘要：说清版本、适用条件与必须采用，正文只在 `skill` 加载时出现。 */
function methodSkillDescription(
  name: string,
  version: number,
  title: string,
  description: string,
  scope: MethodScopeLike,
): string {
  const conditions = typeof scope.conditions === 'string' ? scope.conditions : ''
  return clipText(
    `DailyScreen 共享方法 v${version}：${title}。适用条件：${conditions}。`
    + `采用前调用 dailyscreen_knowledge action="adopt"、kind="method"、name="${name}"、version=${version}。`
    + (description === '' ? '' : ` ${description}`),
    480,
  )
}

/** 目录里发现的版本在加载前被修订/停用：返回明确的重新发现结果，而不是当前正文。 */
function methodStaleDefinition(
  candidate: SkillCandidateLike,
  name: string,
  requested: number,
  currentVersion: number,
  status: string | null,
  title: string,
): SkillDefinitionLike {
  const disabled = status === 'disabled'
  const reason = disabled
    ? `共享方法 ${name} 已停用（你发现的是第 ${requested} 版）`
    : `共享方法 ${name} 已从第 ${requested} 版更新到第 ${currentVersion} 版`
  return {
    name: candidate.name,
    description: candidate.description,
    source: 'custom',
    provider: METHOD_PROVIDER_NAME,
    invocation: candidate.invocation,
    content: [
      `# 需要重新发现：${title}`,
      '',
      `${reason}。`,
      '这次加载发生在发现之后、使用之前；目录里的版本已经不能继续使用。',
      '不要执行这次加载到的旧步骤，也不要按旧版本调用 adopt。',
      '',
      '## 下一步',
      '1. 重新调用 `dailyscreen_knowledge`：action="list"，kind="method"，取得当前有效版本与适用条件。',
      '2. 需要正文时用 action="read"，kind="method"，name="' + name + '"（或重新加载新的方法 Skill）。',
      '3. 在本次输入用 action="adopt" 绑定当前版本后，才能在成果 methods[] 里引用。',
    ].join('\n'),
  }
}

/** 加载后的完整方法正文：步骤、依据与采用要求放在一起，避免模型只拿到摘要。 */
function methodSkillContent(
  name: string,
  version: number,
  method: { title: string; description: string; body: string; scope: MethodScopeLike; sources: unknown[]; cases: unknown[] },
): string {
  const scope = method.scope
  const conditions = typeof scope.conditions === 'string' ? scope.conditions : ''
  const range: string[] = []
  if (typeof scope.start === 'string' || typeof scope.end === 'string') {
    range.push(`日期范围：${typeof scope.start === 'string' ? scope.start : '—'} 至 ${typeof scope.end === 'string' ? scope.end : '—'}`)
  }
  if (Array.isArray(scope.securityIds) && scope.securityIds.length > 0) {
    range.push(`证券范围：${scope.securityIds.map((item) => String(item)).join('、')}`)
  }
  if (typeof scope.topic === 'string' && scope.topic !== '') range.push(`主题：${scope.topic}`)
  const refLines = (refs: unknown[], label: string): string[] => {
    const lines = refs.slice(0, 5).map((entry) => {
      const ref = asRecord(entry)
      return ref === null ? null : `- ${label}：${asString(ref.label) ?? asString(ref.kind) ?? '引用'}`
    }).filter((line): line is string => line !== null)
    return lines.length === 0 ? [`- ${label}：未记录`] : lines
  }
  return [
    `# DailyScreen 共享方法：${method.title}（v${version}）`,
    '',
    method.description,
    '',
    '这是已发布的 DailyScreen 共享方法版本，不是普通工程 Skill。执行前先核对适用条件；',
    '它只提供步骤与依据，领域工具的权限仍由本条委派输入决定。',
    '',
    '## 适用条件',
    conditions,
    ...range,
    '',
    '## 步骤正文',
    method.body,
    '',
    '## 采用要求（使用本方法生成成果前必须完成）',
    `1. 在本次输入调用 \`dailyscreen_knowledge\`：action="adopt"，kind="method"，name="${name}"，version=${version}。`,
    '2. 采用会绑定本条输入、实际版本与内容摘要；仅在列表里看到或加载本 Skill 不算采用。',
    `3. 采用成果时在 methods[] 写入 {"methodId":"${name}","kind":"method","name":"${method.title}","version":"${version}"}；未采用或已过期的版本会被拒绝。`,
    '4. 若 adopt 返回 state-conflict（已修订或停用），按返回的当前版本重新发现；不要继续使用本正文。',
    '',
    '## 来源与案例',
    ...refLines(method.sources, '来源'),
    ...refLines(method.cases, '案例'),
  ].join('\n')
}

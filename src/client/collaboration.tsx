/**
 * 工单 05 的浏览器协作入口：对象交付、手动挂起/显式继续与冲突裁决。
 *
 * 交付只登记「这条输入采用的范围与授权」并生成草稿正文；把正文填进原生输入区靠宿主
 * 公开的会话输入服务（`ctx.sessions.retain` → `requestDraftInitialization` →
 * `ctx.uiWorkspace.openSession`），最终发送仍由用户在原生输入区完成。三个宿主服务
 * 都按可选处理：缺失或拒绝时展示可复制正文与下一步，不宣称「已填草稿」。
 *
 * 挂起/继续与冲突裁决只调用 Host 路由，再做有界轮询：在途写入未结算时不能阻塞请求，
 * 也不能把「等待中」显示成已提交。这里不改工作台的人工浏览位置，只回读业务事实。
 * @module client/collaboration
 */

import * as React from 'react'

import {
  describeScope,
  type BlockedExecution,
  type CollaborationConflict,
  type CollaborationConflictResult,
  type CollaborationDeliverResult,
  type CollaborationOverview,
  type CollaborationScope,
  type CollaborationSession,
  type CollaborationTargetSession,
  type ConflictChoice,
  type ConflictState,
  type ContextIssue,
  type DeliveryRequest,
  type DeliverySource,
  type ScopeFilters,
  type ScopeSecurity,
  type SessionHold,
} from '../contracts/collaboration.ts'
import * as api from './api.ts'
import { ApiFailure } from './api.ts'
import { messageOf } from './error.ts'
import { badge, button, card, cardHeader, cardTitle, errorText, list, listItem, mono, note, row, stack } from './theme.ts'
import { currentWriteConflict, clearPersistedWriteConflict, dismissWriteConflict, subscribeWriteConflict, type WriteConflictNotice } from './write-conflict.ts'

// --- 宿主服务（全部可选） ------------------------------------------------

/** 插件 apply 拿到的 client 上下文切片：只声明协作会用到的服务查找。 */
export interface CollaborationClientContext {
  get?(name: string): unknown
}

interface ObservableSnapshotLike<T> {
  getSnapshot?(): T
}

interface SessionSummaryLike {
  id?: string
  title?: string
  displayTitle?: string
  running?: boolean
  origin?: string
  updatedAt?: number
}

interface SessionListStateLike {
  ids?: unknown
  byId?: unknown
}

type NativeSessionTarget = string | {
  parentSessionId: string
  childSessionId: string
  mode: 'unknown'
}

function nativeSessionTarget(sessionId: string, parentSessionId?: string | null): NativeSessionTarget {
  return parentSessionId ? { parentSessionId, childSessionId: sessionId, mode: 'unknown' } : sessionId
}

interface SessionsServiceLike {
  list?: ObservableSnapshotLike<SessionListStateLike>
  retain?(target: NativeSessionTarget, options: { source: string }): SessionReferenceLike
}

interface SessionReferenceLike {
  binding?: unknown
  ready?: unknown
  release?(): void
}

interface SessionInputResolverLike {
  requestDraftInitialization?(
    binding: unknown,
    options: { prompt: string; whenDraftExists: 'keep' | 'append' | 'replace' },
  ): unknown
}

interface ConversationServiceLike {
  input?: SessionInputResolverLike
}

interface UiWorkspaceLike {
  openSession?(target: NativeSessionTarget): void
}

/** 插件自己的消费来源标签；宿主按字符串记账，不要求声明合并。 */
const DELIVERY_SOURCE = 'dailyscreen.delivery'

/** 在途写入结算的轮询间隔与上限；Host 在结算完成前一直返回 `agent-still-writing`。 */
const COMMIT_POLL_MS = 1000
const COMMIT_WAIT_MS = 30_000

/**
 * 草稿预填引用在导航后保留一小段时间再释放：`openSession` 会同步 retain 目标代际，
 * 但会话输入壳的挂载与草稿落地是异步的；立即释放可能让草稿随 scope 回收。
 * 这是保守处理，真实宿主验证后再决定是否缩短。
 */
const DRAFT_REFERENCE_RELEASE_MS = 1000

let clientContext: CollaborationClientContext | null = null

/** 记录 client 上下文，供按钮/对话框在渲染时按需解析宿主服务；返回卸载函数。 */
export function installCollaborationClient(ctx: CollaborationClientContext): () => void {
  clientContext = ctx
  return () => {
    if (clientContext === ctx) clientContext = null
  }
}

function serviceOf(name: string): unknown {
  const ctx = clientContext
  if (ctx === null || typeof ctx.get !== 'function') return undefined
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

function sessionsService(): SessionsServiceLike | undefined {
  const service = serviceOf('sessions')
  return typeof service === 'object' && service !== null ? service as SessionsServiceLike : undefined
}

function draftResolver(): SessionInputResolverLike | undefined {
  const conversation = serviceOf('conversation')
  if (typeof conversation !== 'object' || conversation === null) return undefined
  const input = (conversation as ConversationServiceLike).input
  return typeof input === 'object' && input !== null ? input : undefined
}

function workspaceService(): UiWorkspaceLike | undefined {
  const service = serviceOf('uiWorkspace')
  return typeof service === 'object' && service !== null ? service as UiWorkspaceLike : undefined
}

function canOpenSession(): boolean {
  return typeof workspaceService()?.openSession === 'function'
}

function openNativeSession(sessionId: string, parentSessionId?: string | null): boolean {
  const workspace = workspaceService()
  if (typeof workspace?.openSession !== 'function') return false
  try {
    workspace.openSession(nativeSessionTarget(sessionId, parentSessionId))
    return true
  } catch {
    return false
  }
}

/** 以 epoch 毫秒的 ISO 文本显示；宿主给秒或非法值时保持可读。 */
function isoTimestamp(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
  const ms = value < 1_000_000_000_000 ? value * 1000 : value
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/** 从 `ctx.sessions.list` 快照读目标会话；服务或快照不存在时返回 null。 */
export function readSessionTargetsFromClient(): CollaborationTargetSession[] | null {
  const sessions = sessionsService()
  const snapshot = sessions?.list?.getSnapshot?.()
  if (snapshot === undefined || snapshot === null || !Array.isArray(snapshot.ids)) return null
  const byId = typeof snapshot.byId === 'object' && snapshot.byId !== null
    ? snapshot.byId as Record<string, SessionSummaryLike | undefined>
    : {}
  const targets: CollaborationTargetSession[] = []
  for (const rawId of snapshot.ids) {
    if (typeof rawId !== 'string') continue
    const summary = byId[rawId]
    if (summary === undefined || typeof summary !== 'object') continue
    // 子会话范围来自父输入，不当作交付目标；普通 Session 与空白 Session 都可选。
    if (summary.origin === 'subagent') continue
    const title = typeof summary.title === 'string' && summary.title !== ''
      ? summary.title
      : typeof summary.displayTitle === 'string' && summary.displayTitle !== ''
        ? summary.displayTitle
        : null
    targets.push({
      sessionId: rawId,
      title,
      updatedAt: isoTimestamp(summary.updatedAt),
      live: summary.running === true,
      linked: false,
      held: false,
    })
  }
  return targets
}

// --- 草稿预填 ------------------------------------------------------------

/** 草稿预填的真实结果；`unavailable`/`failed` 都不是「已填」。 */
export type DraftOutcome =
  | { kind: 'result'; result: 'applied' | 'preserved' | 'blocked'; openFailed: boolean }
  | { kind: 'unavailable'; missing: string[] }
  | { kind: 'failed'; message: string }

/**
 * 按宿主公开顺序填草稿：retain → await ready → requestDraftInitialization → openSession。
 * 三个服务缺一不可；缺任何一项都不尝试，因为「只填不导航」会让草稿随引用释放消失。
 * @param sessionId - 目标原生 Session。
 * @param prompt - Host 生成的委派正文。
 * @param whenDraftExists - 目标已有草稿时的处理方式。
 * @returns 真实结果，供界面按 applied/preserved/blocked 分别说明下一步。
 */
export async function prefillDeliveryDraft(
  sessionId: string,
  prompt: string,
  whenDraftExists: 'keep' | 'append' | 'replace',
  parentSessionId?: string | null,
): Promise<DraftOutcome> {
  const target = nativeSessionTarget(sessionId, parentSessionId)
  const sessions = sessionsService()
  const input = draftResolver()
  const workspace = workspaceService()
  // 宿主服务是类方法：retain 读 this.closed，requestDraftInitialization 读 this.snapshot/this.draftEditor。
  // 先取方法再裸调用会丢 this（曾表现为 Cannot read properties of undefined (reading 'closed')）。
  const retain = sessions?.retain?.bind(sessions)
  const requestDraftInitialization = input?.requestDraftInitialization?.bind(input)
  const openSession = workspace?.openSession?.bind(workspace)
  const missing: string[] = []
  if (typeof retain !== 'function') missing.push('会话服务（ctx.sessions）')
  if (typeof requestDraftInitialization !== 'function') missing.push('会话输入（ctx.conversation.input）')
  if (typeof openSession !== 'function') missing.push('会话导航（ctx.uiWorkspace）')
  if (typeof retain !== 'function' || typeof requestDraftInitialization !== 'function' || typeof openSession !== 'function') {
    return { kind: 'unavailable', missing }
  }

  let reference: SessionReferenceLike
  try {
    reference = retain(target, { source: DELIVERY_SOURCE })
  } catch (cause) {
    return { kind: 'failed', message: `无法保留目标会话：${messageOf(cause)}` }
  }
  let releaseScheduled = false
  const releaseNow = (): void => {
    try {
      reference.release?.()
    } catch {
      // 引用已随宿主代际释放，不需要再处理。
    }
  }
  try {
    let binding: unknown
    try {
      binding = await Promise.resolve(reference.ready)
    } catch (cause) {
      return { kind: 'failed', message: `目标会话没有打开：${messageOf(cause)}` }
    }
    let result: unknown
    try {
      result = requestDraftInitialization(binding, { prompt, whenDraftExists })
    } catch (cause) {
      return { kind: 'failed', message: `宿主拒绝了草稿初始化：${messageOf(cause)}` }
    }
    if (result !== 'applied' && result !== 'preserved' && result !== 'blocked') {
      return { kind: 'failed', message: '宿主没有返回可识别的草稿结果。' }
    }
    let openFailed = false
    try {
      openSession(target)
    } catch {
      openFailed = true
    }
    if (!openFailed) {
      // 导航已同步 retain 目标代际；延迟释放我们这份引用，避免草稿在输入壳挂载前消失。
      releaseScheduled = true
      setTimeout(() => {
        releaseNow()
      }, DRAFT_REFERENCE_RELEASE_MS)
    }
    return { kind: 'result', result, openFailed }
  } finally {
    if (!releaseScheduled) releaseNow()
  }
}

// --- 可读文案 ------------------------------------------------------------

const SOURCE_LABELS: Record<DeliverySource, string> = {
  'security-detail': '个股详情',
  'candidate-list': '候选列表',
  'observation-list': '观察列表',
  'monitoring-rules': '监控规则',
}

function sourceLabel(source: DeliverySource): string {
  return SOURCE_LABELS[source]
}

/** `ScopeFilters` 的显示摘要；没有条件时返回 null。 */
function filtersSummary(filters: ScopeFilters | null | undefined): string | null {
  if (filters === null || filters === undefined) return null
  const parts: string[] = []
  if (filters.importDate !== null && filters.importDate !== undefined && filters.importDate !== '') {
    parts.push(`导入日 ${filters.importDate}`)
  }
  if (filters.states !== undefined && filters.states.length > 0) parts.push(`状态 ${filters.states.join('/')}`)
  if (filters.selectionKinds !== undefined && filters.selectionKinds.length > 0) {
    const kinds = filters.selectionKinds.map((kind) => kind === 'first' ? '首次入选' : kind === 'repeat' ? '再次入选' : kind)
    parts.push(`入选 ${kinds.join('/')}`)
  }
  if (filters.scope === 'unprocessed') parts.push('未处理')
  if (filters.scope === 'processed') parts.push('已处理')
  if (filters.observation !== null && filters.observation !== undefined && filters.observation !== '') {
    const observation = filters.observation === 'all'
      ? '全部'
      : filters.observation === 'member'
        ? '在观察组'
        : filters.observation === 'nonmember'
          ? '未在观察组'
          : filters.observation
    parts.push(`观察关系 ${observation}`)
  }
  if (filters.result !== null && filters.result !== undefined && filters.result !== '') {
    const result = filters.result === 'dismissed'
      ? '暂不关注'
      : filters.result === 'cleared'
        ? '已清理'
        : filters.result
    parts.push(`结果 ${result}`)
  }
  if (filters.search !== null && filters.search !== undefined && filters.search !== '') parts.push(`搜索 ${filters.search}`)
  if (filters.sort !== null && filters.sort !== undefined && filters.sort !== '') parts.push(`排序 ${filters.sort}`)
  if (filters.groupId !== null && filters.groupId !== undefined && filters.groupId !== '') parts.push(`观察组 ${filters.groupId}`)
  return parts.length === 0 ? null : parts.join('；')
}

function formatWhen(value: string | null): string {
  if (value === null || value === '') return '时间未知'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', { hour12: false })
}

/** 诊断列表里只显示会话的短 id，完整 id 留给宿主日志定位。 */
function shortSessionId(value: string): string {
  return value.length <= 12 ? value : `${value.slice(0, 12)}…`
}

function holdText(hold: SessionHold): string {
  if (hold.state === 'held') {
    const reason = hold.reason === null || hold.reason === '' ? '' : `：${hold.reason}`
    return `已挂起${reason}${hold.heldAt === null ? '' : `（${formatWhen(hold.heldAt)}）`}`
  }
  if (hold.state === 'released') {
    return `已显式继续${hold.releasedAt === null ? '' : `（${formatWhen(hold.releasedAt)}）`}`
  }
  return '未挂起'
}

/** 冲突裁决涉及的会话：新 Core 给 sessions；旧结果只给 session 时回退成一条。 */
function conflictSessions(result: CollaborationConflictResult): CollaborationSession[] {
  if (Array.isArray(result.sessions) && result.sessions.length > 0) return result.sessions
  return result.session === null ? [] : [result.session]
}

function conflictHoldSummary(sessions: CollaborationSession[], outcomes: CollaborationConflictResult['nativeHolds']): string {
  const held = sessions.filter((session) => session.hold.state === 'held')
  if (held.length > 0) {
    return held.map((session) => {
      const outcome = outcomes?.[session.sessionKey ?? session.sessionId]
      const name = session.title ?? session.sessionId
      if (outcome?.held === true) return `${name} 已建立原生挂起`
      return `${name} 已保存挂起意图（${outcome?.reason ?? '原生挂起尚未确认'}）`
    }).join('；')
  }
  const first = sessions[0]?.hold
  return first === undefined ? '未返回会话状态' : holdText(first)
}

function conflictStateLabel(state: ConflictState): { label: string; tone: 'ok' | 'warn' | 'error' | 'idle' } {
  switch (state) {
    case 'pending':
      return { label: '待裁决', tone: 'warn' }
    case 'agent-wins':
      return { label: 'Agent 优先', tone: 'ok' }
    case 'awaiting-agent':
      return { label: '收尾中', tone: 'warn' }
    case 'human-wins':
      return { label: '人工优先已提交', tone: 'ok' }
    case 'abandoned':
      return { label: '收尾未完成', tone: 'error' }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 等待在途写入结算的可重试错误码；其余失败直接呈现，不继续轮询。 */
function stillWaiting(code: string): boolean {
  return code === 'agent-still-writing'
}

// --- 范围构造（供工作区入口复用） ---------------------------------------

/** 单只证券的交付范围；`label` 用「代码 名称」。 */
export function securityScope(security: ScopeSecurity, filters?: ScopeFilters | null): CollaborationScope {
  return {
    kind: 'security',
    label: `${security.code} ${security.name}`,
    securities: [security],
    filters: filters ?? null,
  }
}

/** 列表选区的交付范围；`label` 形如「候选列表 12 只」。 */
export function securitiesScope(
  label: string,
  securities: ScopeSecurity[],
  filters?: ScopeFilters | null,
): CollaborationScope {
  return { kind: 'securities', label, securities, filters: filters ?? null }
}

/** 观察组范围的交付范围；组关系只作依据，成员由 `securities` 固定。 */
export function observationGroupScope(
  label: string,
  securities: ScopeSecurity[],
  groupId: string | null,
  filters?: ScopeFilters | null,
): CollaborationScope {
  return { kind: 'observation-group', label, securities, groupId, filters: filters ?? null }
}

// --- 面板打开与写入冲突提示 ---------------------------------------------

/** 打开协作面板时的可选定位；`conflictId` 指向要滚到并高亮的那条待裁决冲突。 */
export interface OpenCollaborationPanelOptions {
  conflictId?: string | null
}

type PanelOpenListener = (options?: OpenCollaborationPanelOptions) => void
const panelOpenListeners = new Set<PanelOpenListener>()

/** 请求打开协作面板（错误提示/冲突提示里的动作）；没有挂载监听时返回 false。 */
export function requestOpenCollaborationPanel(options?: OpenCollaborationPanelOptions): boolean {
  if (panelOpenListeners.size === 0) return false
  for (const listener of [...panelOpenListeners]) {
    try {
      listener(options)
    } catch {
      // 某个入口失败不影响其它监听者。
    }
  }
  return true
}

/** 工作台注册「打开协作面板」的动作；返回退订函数。 */
export function subscribeCollaborationPanelOpen(listener: PanelOpenListener): () => void {
  panelOpenListeners.add(listener)
  return () => {
    panelOpenListeners.delete(listener)
  }
}

/**
 * 顶部提示条：人工领域写入撞上同对象在途 Agent 写入时，原请求没有提交也没有回执。
 * API 层已把原因写进 `write-conflict` 提示，这里只负责展示与跳转，不自动重试。
 * 刷新后恢复的提示没有冲突对象，只用消息与 `conflictId` 让协作面板定位。
 */
export function CollaborationConflictToast(): React.ReactElement | null {
  const [notice, setNotice] = React.useState<WriteConflictNotice | null>(() => currentWriteConflict())
  React.useEffect(() => subscribeWriteConflict(setNotice), [])
  if (notice === null) return null
  return (
    <div className="ds-collab-toast" role="alert" aria-label="人工写入冲突">
      <div style={row}>
        <strong>这次人工写入没有提交</strong>
        <span style={{ flex: 1 }} />
        <button type="button" style={button(false)} onClick={dismissWriteConflict}>知道了</button>
      </div>
      <span style={errorText}>{notice.message}</span>
      <div className="ds-collab-choices">
        <button type="button" style={button(true)} onClick={() => {
          const conflictId = notice.conflictId ?? notice.conflict?.conflictId ?? null
          dismissWriteConflict()
          requestOpenCollaborationPanel({ conflictId })
        }}>
          打开协作面板，选择谁先做
        </button>
      </div>
    </div>
  )
}

// --- 交付按钮 ------------------------------------------------------------

export interface DeliverToSessionButtonProps {
  scope: CollaborationScope
  source: DeliverySource
  /** 按钮文字；缺省按范围大小用「交给会话」或「把 N 只交给会话」。 */
  label?: string
  disabled?: boolean
  /** 交付登记成功后回读所在工作区的事实；不移动人工浏览位置。 */
  onDelivered?: () => void | Promise<void>
}

/** 「交给会话」按钮：打开目标 Session 选择与草稿预填对话框。 */
export function DeliverToSessionButton(props: DeliverToSessionButtonProps): React.ReactElement {
  const [open, setOpen] = React.useState(false)
  const count = props.scope.securities.length
  const disabled = props.disabled === true || count === 0
  const label = props.label ?? (count > 1 ? `把 ${count} 只交给会话` : '交给会话')
  return (
    <>
      <button
        type="button"
        style={button(false)}
        disabled={disabled}
        title={disabled
          ? count === 0
            ? '先选择一个交付范围：一只证券或列表选区。'
            : '当前有其它操作在进行，暂不能交付。'
          : `交给会话：${describeScope(props.scope)}`}
        onClick={() => setOpen(true)}
      >
        {label}
      </button>
      {open ? (
        <DeliverToSessionDialog
          scope={props.scope}
          source={props.source}
          onClose={() => setOpen(false)}
          onDelivered={props.onDelivered}
        />
      ) : null}
    </>
  )
}

// --- 交付对话框 ----------------------------------------------------------

export interface DeliverToSessionDialogProps {
  scope: CollaborationScope
  source: DeliverySource
  onClose: () => void
  onDelivered?: () => void | Promise<void>
}

type DraftMode = 'keep' | 'append' | 'replace'

const DRAFT_MODES: { value: DraftMode; label: string }[] = [
  { value: 'keep', label: '保留现有草稿（不填入）' },
  { value: 'append', label: '追加到现有草稿后' },
  { value: 'replace', label: '替换现有草稿' },
]

function updatedAtOf(target: CollaborationTargetSession): number {
  const parsed = target.updatedAt === null ? Number.NaN : Date.parse(target.updatedAt)
  return Number.isNaN(parsed) ? 0 : parsed
}

function targetOrder(a: CollaborationTargetSession, b: CollaborationTargetSession): number {
  const diff = updatedAtOf(b) - updatedAtOf(a)
  if (diff !== 0) return diff
  return (a.title ?? a.sessionId).localeCompare(b.title ?? b.sessionId, 'zh-CN')
}

function mergeTargets(
  local: CollaborationTargetSession[] | null,
  remote: CollaborationTargetSession[] | null,
): { targets: CollaborationTargetSession[]; source: 'snapshot' | 'route' | 'none' } {
  if (local === null && remote === null) return { targets: [], source: 'none' }
  if (local === null) return { targets: [...(remote ?? [])].sort(targetOrder), source: 'route' }
  const byId = new Map<string, CollaborationTargetSession>()
  for (const item of local) byId.set(item.sessionId, item)
  for (const item of remote ?? []) {
    const existing = byId.get(item.sessionId)
    byId.set(item.sessionId, existing === undefined
      ? item
      : {
          ...existing,
          title: existing.title ?? item.title,
          updatedAt: existing.updatedAt ?? item.updatedAt,
          live: existing.live || item.live,
          linked: item.linked,
          held: item.held,
        })
  }
  return { targets: [...byId.values()].sort(targetOrder), source: 'snapshot' }
}

/** 确认交付范围、选择目标 Session，并把 Host 生成的正文填进原生草稿。 */
export function DeliverToSessionDialog(props: DeliverToSessionDialogProps): React.ReactElement {
  const { scope, source, onClose, onDelivered } = props
  const dialogRef = React.useRef<HTMLDialogElement | null>(null)
  const alive = React.useRef(true)
  const notified = React.useRef(false)
  /** 交付登记的身份：失败重试沿用同一个 requestId，目标 Session 改变时才换。 */
  const deliveryRequest = React.useRef<{ sessionId: string; requestId: string } | null>(null)
  const [localTargets] = React.useState<CollaborationTargetSession[] | null>(() => readSessionTargetsFromClient())
  const [remoteTargets, setRemoteTargets] = React.useState<CollaborationTargetSession[] | null>(null)
  const [targetsError, setTargetsError] = React.useState<string | null>(null)
  const [routeReason, setRouteReason] = React.useState<string | null>(null)
  const [loadingTargets, setLoadingTargets] = React.useState(true)
  const [selected, setSelected] = React.useState<string | null>(null)
  const [manualMode, setManualMode] = React.useState(false)
  const [manualId, setManualId] = React.useState('')
  const [draftMode, setDraftMode] = React.useState<DraftMode>('keep')
  const [delivering, setDelivering] = React.useState(false)
  const [delivery, setDelivery] = React.useState<CollaborationDeliverResult | null>(null)
  const [prefilling, setPrefilling] = React.useState(false)
  const [prefill, setPrefill] = React.useState<DraftOutcome | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [copyState, setCopyState] = React.useState<'idle' | 'copied' | 'failed'>('idle')

  const { targets, source: targetSource } = React.useMemo(
    () => mergeTargets(localTargets, remoteTargets),
    [localTargets, remoteTargets],
  )
  const onlyTarget = targets.length === 1 ? targets[0] : undefined
  const openSessionAvailable = canOpenSession()

  React.useEffect(() => {
    const dialog = dialogRef.current
    if (dialog !== null && !dialog.open) dialog.showModal()
    return () => {
      alive.current = false
    }
  }, [])

  React.useEffect(() => {
    let living = true
    void (async () => {
      try {
        const response = await api.fetchCollaborationSessions()
        if (!living) return
        setRemoteTargets(response.items)
        setRouteReason(response.reason ?? null)
      } catch (cause) {
        if (!living) return
        setTargetsError(messageOf(cause))
      } finally {
        if (living) setLoadingTargets(false)
      }
    })()
    return () => {
      living = false
    }
  }, [])

  React.useEffect(() => {
    if (selected !== null || onlyTarget === undefined) return
    setSelected(onlyTarget.sessionId)
  }, [onlyTarget, selected])

  const missingServices = (): string[] => {
    const missing: string[] = []
    if (typeof sessionsService()?.retain !== 'function') missing.push('会话服务（ctx.sessions）')
    if (typeof draftResolver()?.requestDraftInitialization !== 'function') missing.push('会话输入（ctx.conversation.input）')
    if (!canOpenSession()) missing.push('会话导航（ctx.uiWorkspace）')
    return missing
  }

  const chosenSessionId = manualMode ? manualId.trim() : (selected ?? '')
  const targetTitle = targets.find((item) => item.sessionId === chosenSessionId)?.title ?? null
  const targetLabel = targetTitle ?? chosenSessionId
  const settingsNote = missingServices()
  const count = scope.securities.length
  const canConfirm = !delivering && !prefilling && chosenSessionId !== ''
  const retryingDelivery = deliveryRequest.current !== null
    && deliveryRequest.current.sessionId === chosenSessionId

  const close = (): void => {
    if (delivering || prefilling) return
    onClose()
  }

  const notifyDelivered = (): void => {
    if (notified.current) return
    notified.current = true
    try {
      const result = onDelivered?.()
      if (result instanceof Promise) void result.catch(() => undefined)
    } catch {
      // 工作区回读失败不影响已经登记的交付。
    }
  }

  const fillDraft = async (draftText: string, sessionId: string, parentSessionId: string | null): Promise<void> => {
    setPrefilling(true)
    setPrefill(null)
    const outcome = await prefillDeliveryDraft(sessionId, draftText, draftMode, parentSessionId)
    if (!alive.current) return
    setPrefill(outcome)
    setPrefilling(false)
  }

  /** 本次提交的 requestId：同一目标 Session 的重试沿用，换目标才重新生成。 */
  const requestIdFor = (sessionId: string): string => {
    const current = deliveryRequest.current
    if (current !== null && current.sessionId === sessionId) return current.requestId
    const requestId = crypto.randomUUID()
    deliveryRequest.current = { sessionId, requestId }
    return requestId
  }

  const submit = async (): Promise<void> => {
    if (!canConfirm) return
    const sessionId = chosenSessionId
    setDelivering(true)
    setError(null)
    setPrefill(null)
    setCopyState('idle')
    const request: DeliveryRequest = {
      sessionId,
      scope,
      reference: {
        source,
        applied: scope.filters ?? null,
        securityCount: count,
        securities: scope.securities,
      },
      label: scope.label,
    }
    const requestId = requestIdFor(sessionId)
    let result: CollaborationDeliverResult
    try {
      result = await api.deliverToSession(request, requestId)
    } catch (cause) {
      if (!alive.current) return
      setError(`${messageOf(cause)}（本次 requestId 为 ${requestId}；重试会沿用原 requestId，不会换身份重复登记）`)
      setDelivering(false)
      return
    }
    if (!alive.current) return
    deliveryRequest.current = null
    setDelivery(result)
    setDelivering(false)
    notifyDelivered()
    await fillDraft(result.draftText, sessionId, result.session.parentSessionId)
  }

  const copyDraft = async (): Promise<void> => {
    const text = delivery?.draftText ?? ''
    if (text === '') return
    try {
      if (navigator.clipboard === undefined) throw new Error('当前窗口没有剪贴板权限')
      await navigator.clipboard.writeText(text)
      if (alive.current) setCopyState('copied')
    } catch {
      if (alive.current) setCopyState('failed')
    }
  }

  const retryFill = async (): Promise<void> => {
    if (delivery === null || chosenSessionId === '') return
    await fillDraft(delivery.draftText, chosenSessionId, delivery.session.parentSessionId)
  }

  const prefillView = (): React.ReactElement | null => {
    if (prefilling) return <span style={note} role="status">正在把正文填入目标会话草稿…</span>
    if (prefill === null) return null
    if (prefill.kind === 'result' && prefill.result === 'applied') {
      return (
        <div className="ds-collab-result" role="status">
          <span style={badge('ok')}>已填入目标会话草稿</span>
          <span style={note}>
            已自动打开目标会话{prefill.openFailed ? '（打开失败，请从会话列表手动打开）' : ''}。
            请核对正文后由你在原生输入区发送；发送后这次输入才获得本插件的领域工具。
          </span>
        </div>
      )
    }
    if (prefill.kind === 'result' && prefill.result === 'preserved') {
      return (
        <div className="ds-collab-result" role="status">
          <span style={badge('warn')}>没有填入草稿</span>
          <span style={note}>
            目标会话已有草稿，按「保留现有草稿」没有覆盖。正文可复制后手动粘贴；
            也可以改为「追加」或「替换」再重试填入。
          </span>
        </div>
      )
    }
    if (prefill.kind === 'result') {
      return (
        <div className="ds-collab-result" role="status">
          <span style={badge('warn')}>没有填入草稿</span>
          <span style={note}>
            原生输入正在提交（或会话正在关闭），宿主拒绝了草稿初始化。稍后可重试填入，
            也可以复制正文手动粘贴。
          </span>
        </div>
      )
    }
    if (prefill.kind === 'unavailable') {
      return (
        <div className="ds-collab-result" role="status">
          <span style={badge('warn')}>没有填入草稿</span>
          <span style={note}>
            缺少宿主服务：{prefill.missing.join('、')}。草稿没有写入；请打开目标会话后复制正文粘贴，
            {openSessionAvailable ? '也可以点「打开会话」后手动粘贴。' : '当前也无法自动打开会话。'}
          </span>
        </div>
      )
    }
    return (
      <div className="ds-collab-result" role="alert">
        <span style={badge('error')}>填入草稿失败</span>
        <span style={errorText}>{prefill.message}</span>
        <span style={note}>可复制下面的正文，打开目标会话后手动粘贴。</span>
      </div>
    )
  }

  const needsRetry = prefill !== null && !(prefill.kind === 'result' && prefill.result === 'applied')

  return (
    <dialog
      ref={dialogRef}
      className="ds-collab-dialog"
      aria-label={`交给会话：${scope.label}`}
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
    >
      <div style={stack}>
        <div style={{ ...cardHeader, alignItems: 'center' }}>
          <h2 className="ds-collab-title">交给会话</h2>
          <span style={badge('idle')}>{sourceLabel(source)}</span>
          <span style={{ flex: 1 }} />
          <button type="button" style={button(false)} disabled={delivering || prefilling} onClick={close}>
            关闭
          </button>
        </div>

        <section style={{ ...card, gap: 4 }}>
          <div style={cardHeader}>
            <span style={cardTitle}>{scope.label}</span>
            <span style={badge('idle')}>{count === 0 && scope.kind === 'monitoring' ? '不限定证券' : `${count} 只`}</span>
          </div>
          <span style={note}>范围：{describeScope(scope)}</span>
          <span style={note}>来源：{sourceLabel(source)}</span>
          <span style={note}>已应用条件：{filtersSummary(scope.filters) ?? (scope.kind === 'monitoring' ? '无（规则管理范围）' : '无（按当前明细对象）')}</span>
          {count === 0 ? null : (
            <span className="ds-collab-securities" style={note}>
              {scope.securities.slice(0, 12).map((item) => `${item.code} ${item.name}`).join('、')}
              {count > 12 ? ` 等 ${count} 只` : ''}
            </span>
          )}
        </section>

        {delivery === null ? (
          <section style={{ ...card, gap: 8 }}>
            <div style={cardHeader}>
              <span style={cardTitle}>目标 Session</span>
              <span style={{ flex: 1 }} />
              <button type="button" style={button(false)} disabled={delivering}
                onClick={() => setManualMode((value) => !value)}>
                {manualMode ? '从列表选择' : '手动填写 Session ID'}
              </button>
            </div>
            {targetSource === 'snapshot' && !manualMode ? (
              <span style={note}>目标列表优先来自宿主会话快照（含标题）；关联状态来自插件。</span>
            ) : null}
            {loadingTargets ? <span style={note}>正在读取宿主会话列表…</span> : null}
            {targetsError === null ? null : <span style={errorText} role="alert">读取插件会话列表失败：{targetsError}</span>}
            {routeReason === null ? null : <span style={note}>宿主会话目录：{routeReason}</span>}
            {manualMode || targets.length === 0 ? (
              <label className="ds-collab-field">
                <span style={note}>
                  {targets.length === 0 && localTargets === null
                    ? '没有可用的宿主会话服务；只能手动填写目标 Session ID。该会话必须真实存在且已登录，'
                      + '填错时 Core 会登记一条永远等不到原生发送的关联（不会替你发送任何内容）。'
                    : '手动填写目标 Session ID（例如从会话地址或日志中取得）。该会话必须真实存在且已登录，'
                      + '填错会登记一条永远等不到原生发送的关联。'}
                </span>
                <input
                  type="text"
                  aria-label="目标 Session ID"
                  placeholder="Session ID"
                  value={manualId}
                  disabled={delivering}
                  onChange={(event) => setManualId(event.target.value)}
                />
              </label>
            ) : (
              <ul className="ds-collab-targets" style={list}>
                {targets.map((item) => (
                  <li key={item.sessionId}>
                    <button
                      type="button"
                      className="ds-collab-target"
                      aria-pressed={selected === item.sessionId}
                      style={{
                        ...listItem(selected === item.sessionId),
                        flexDirection: 'column',
                        alignItems: 'flex-start',
                      }}
                      disabled={delivering}
                      onClick={() => setSelected(item.sessionId)}
                    >
                      <span className="ds-collab-target-title">{item.title ?? item.sessionId}</span>
                      <span className="ds-collab-target-meta">
                        <span style={mono}>{item.sessionId}</span>
                        {item.live ? <span style={badge('ok')}>运行中</span> : null}
                        {item.linked ? <span style={badge('idle')}>已关联</span> : null}
                        {item.held ? <span style={badge('warn')}>已挂起</span> : null}
                        {item.updatedAt === null ? null : <span style={note}>{formatWhen(item.updatedAt)}</span>}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <label className="ds-collab-field">
              <span style={note}>目标会话已有草稿时</span>
              <select
                value={draftMode}
                disabled={delivering}
                onChange={(event) => {
                  const value = event.target.value
                  setDraftMode(value === 'append' || value === 'replace' ? value : 'keep')
                }}
              >
                {DRAFT_MODES.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </label>
            <span style={note}>
              交付只登记关联并生成草稿正文，不会替你发送；选「保留」时已有草稿不会被覆盖，
                也就不会填入本次正文（之后可复制或改为替换/追加重试）。已有委派时请选择替换，或分别发送两份委派。
            </span>
            {settingsNote.length === 0 ? null : (
              <span style={note}>
                宿主会话预填/导航服务不完整（缺 {settingsNote.join('、')}）；登记交付后正文会展示为可复制文本，
                需要在原生会话里手动粘贴。
              </span>
            )}
            {error === null ? null : <p style={errorText} role="alert">{error}</p>}
            <div style={{ ...row, justifyContent: 'flex-end' }}>
              <button type="button" style={button(false)} disabled={delivering} onClick={close}>取消</button>
              <button type="button" style={button(true)} disabled={!canConfirm} onClick={() => void submit()}>
                {delivering ? '正在登记交付…' : (retryingDelivery ? '用原 requestId 重试' : '登记交付并填入草稿')}
              </button>
            </div>
          </section>
        ) : (
          <section style={{ ...card, gap: 8 }}>
            <div style={cardHeader}>
              <span style={cardTitle}>交付已登记</span>
              <span style={badge('ok')}>{delivery.delivery.state === 'delegated' ? '已委派' : '待发送'}</span>
            </div>
            <span style={note}>
              目标会话：{targetLabel}
              {targetTitle === null ? '' : `（${chosenSessionId}）`}
            </span>
            <span style={note}>
              交付 {delivery.delivery.deliveryId} · 依据 {delivery.delivery.token} · {formatWhen(delivery.delivery.createdAt)}
            </span>
            {prefillView()}
            {error === null ? null : <p style={errorText} role="alert">{error}</p>}
            <label className="ds-collab-field">
              <span style={note}>重试填入时，目标会话已有草稿则</span>
              <select
                value={draftMode}
                disabled={prefilling}
                onChange={(event) => {
                  const value = event.target.value
                  setDraftMode(value === 'append' || value === 'replace' ? value : 'keep')
                }}
              >
                {DRAFT_MODES.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </label>
            <pre className="ds-collab-draft" aria-label="可复制的委派正文">{delivery.draftText}</pre>
            <div style={{ ...row, justifyContent: 'flex-end' }}>
              {openSessionAvailable ? (
                <button type="button" style={button(false)} disabled={prefilling}
                  onClick={() => {
                    if (!openNativeSession(chosenSessionId, delivery.session.parentSessionId)) setError('打开会话失败：宿主会话导航不可用。')
                  }}>
                  打开会话
                </button>
              ) : (
                <span style={note}>打开会话不可用（缺宿主会话导航服务）。</span>
              )}
              <button type="button" style={button(false)} disabled={prefilling} onClick={() => void copyDraft()}>
                {copyState === 'copied' ? '已复制正文' : '复制正文'}
              </button>
              {needsRetry ? (
                <button type="button" style={button(false)} disabled={prefilling} onClick={() => void retryFill()}>
                  {prefilling ? '正在重试…' : '重试填入草稿'}
                </button>
              ) : null}
              <button type="button" style={button(true)} disabled={prefilling} onClick={close}>完成</button>
            </div>
            {copyState === 'failed' ? <span style={note}>当前窗口不允许写剪贴板，请手动全选上面的正文复制。</span> : null}
          </section>
        )}
      </div>
    </dialog>
  )
}

// --- 协作面板 ------------------------------------------------------------

export interface CollaborationPanelProps {
  open: boolean
  onClose: () => void
  /** 需要定位的冲突：打开后读到总览时滚到对应行并高亮；找不到说明已收尾并清掉持久提示。 */
  focusConflictId?: string | null
  /** 挂起/继续、冲突裁决或交付成功后回读工作区事实；不改变人工浏览位置。 */
  onChanged?: () => void | Promise<void>
}

type ConflictStage = 'choosing' | 'agent-decided' | 'awaiting' | 'committing' | 'committed' | 'failed'

interface ConflictProgress {
  stage: ConflictStage
  choice: ConflictChoice
  inflight: number
  polls: number
  message?: string
  receipt?: CollaborationConflictResult['receipt']
  hold?: SessionHold | null
}

/** 协作面板：已关联会话的状态与控制，加上待裁决冲突的两种选择。 */
export function CollaborationPanel(props: CollaborationPanelProps): React.ReactElement {
  const { open, onClose, onChanged } = props
  const dialogRef = React.useRef<HTMLDialogElement | null>(null)
  const alive = React.useRef(true)
  const pollSeq = React.useRef(0)
  const [overview, setOverview] = React.useState<CollaborationOverview | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState<string | null>(null)
  const [progress, setProgress] = React.useState<Record<string, ConflictProgress>>({})
  const [blocked, setBlocked] = React.useState<BlockedExecution[] | null>(null)
  const [contextIssues, setContextIssues] = React.useState<ContextIssue[] | null>(null)
  const [blockedError, setBlockedError] = React.useState<string | null>(null)
  const generation = React.useRef(0)
  /** 从写入冲突提示打开时要高亮的那一行；读到总览后确定。 */
  const [highlightConflictId, setHighlightConflictId] = React.useState<string | null>(null)
  const [focusMissed, setFocusMissed] = React.useState(false)
  const focusHandled = React.useRef<string | null>(null)

  const load = React.useCallback(async (showSpinner = true): Promise<CollaborationOverview | null> => {
    const token = ++generation.current
    if (showSpinner) setLoading(true)
    try {
      const next = await api.fetchCollaborationOverview()
      if (token !== generation.current) return null
      setOverview(next)
      // 刷新读到终态时清掉过期的「收尾中/失败」进度，避免旧状态盖住真实事实；
      // 已提交/已选 Agent 的进度保留，仍可展示本次回执。
      setProgress((previous) => {
        const kept: Record<string, ConflictProgress> = {}
        for (const [conflictId, value] of Object.entries(previous)) {
          const conflict = next.conflicts.find((item) => item.conflictId === conflictId)
          const terminal = conflict !== undefined &&
            (conflict.state === 'human-wins' || conflict.state === 'agent-wins' || conflict.state === 'abandoned')
          if (terminal && value.stage !== 'committed' && value.stage !== 'agent-decided') continue
          kept[conflictId] = value
        }
        return Object.keys(kept).length === Object.keys(previous).length ? previous : kept
      })
      setError(null)
      return next
    } catch (cause) {
      if (token === generation.current) setError(messageOf(cause))
      return null
    } finally {
      if (token === generation.current) setLoading(false)
    }
  }, [])

  const loadBlocked = React.useCallback(async (): Promise<void> => {
    try {
      const result = await api.fetchCollaborationBlocked()
      if (!alive.current) return
      setBlocked(result.blocked)
      setContextIssues(result.contextIssues ?? [])
      setBlockedError(null)
    } catch (cause) {
      // 诊断信息读取失败只影响这一节，不清空其它协作区域。
      if (alive.current) setBlockedError(messageOf(cause))
    }
  }, [])

  React.useEffect(() => {
    const dialog = dialogRef.current
    if (dialog === null) return
    if (open && !dialog.open) dialog.showModal()
    else if (!open && dialog.open) dialog.close()
  }, [open])

  React.useEffect(() => {
    if (!open) {
      pollSeq.current += 1
      focusHandled.current = null
      setFocusMissed(false)
      setHighlightConflictId(null)
      return
    }
    const focusId = props.focusConflictId ?? null
    if (focusId === null) focusHandled.current = null
    void load().then((next) => {
      if (!alive.current || next === null || focusId === null) return
      // 一次打开只定位一次：后续裁决/刷新重读不重复滚动。
      if (focusHandled.current === focusId) return
      focusHandled.current = focusId
      if (!next.conflicts.some((item) => item.conflictId === focusId)) {
        // 冲突已收尾：清掉持久提示，避免刷新后继续指向一条不存在的冲突。
        setHighlightConflictId(null)
        setFocusMissed(true)
        clearPersistedWriteConflict(focusId)
        return
      }
      setFocusMissed(false)
      setHighlightConflictId(focusId)
      requestAnimationFrame(() => {
        dialogRef.current
          ?.querySelector<HTMLElement>(`[data-conflict-id="${CSS.escape(focusId)}"]`)
          ?.scrollIntoView({ block: 'center' })
      })
    })
    void loadBlocked()
  }, [open, load, loadBlocked, props.focusConflictId])

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      pollSeq.current += 1
    }
  }, [])

  const notifyChanged = React.useCallback((): void => {
    try {
      const result = onChanged?.()
      if (result instanceof Promise) void result.catch(() => undefined)
    } catch {
      // 工作区回读失败不影响协作状态本身。
    }
  }, [onChanged])

  const mergeConflict = React.useCallback((conflict: CollaborationConflict): void => {
    setOverview((previous) => {
      if (previous === null) return previous
      const exists = previous.conflicts.some((item) => item.conflictId === conflict.conflictId)
      return {
        ...previous,
        conflicts: exists
          ? previous.conflicts.map((item) => (item.conflictId === conflict.conflictId ? conflict : item))
          : [...previous.conflicts, conflict],
      }
    })
  }, [])

  /** 多会话冲突：一次合并全部相关会话，不能只更新主会话。 */
  const mergeSessions = React.useCallback((list: CollaborationSession[]): void => {
    if (list.length === 0) return
    setOverview((previous) => {
      if (previous === null) return previous
      const local = new Map(previous.sessions.map((item) => [item.sessionKey ?? item.sessionId, item] as const))
      const remote = new Map((previous.remoteSessions ?? []).map((item) => [item.sessionKey ?? item.sessionId, item] as const))
      for (const session of list) {
        if (typeof session.sessionId !== 'string' || session.sessionId === '') continue
        const destination = session.ownerProfileKey != null && session.ownerProfileKey !== previous.profileKey ? remote : local
        destination.set(session.sessionKey ?? session.sessionId, session)
      }
      return { ...previous, sessions: [...local.values()], remoteSessions: [...remote.values()] }
    })
  }, [])

  const setStage = React.useCallback((
    conflictId: string,
    next: (previous: ConflictProgress) => ConflictProgress,
  ): void => {
    setProgress((previous) => {
      const current = previous[conflictId] ?? { stage: 'choosing', choice: 'human', inflight: 0, polls: 0 }
      return { ...previous, [conflictId]: next(current) }
    })
  }, [])

  const hold = async (session: CollaborationSession, action: 'hold' | 'resume'): Promise<void> => {
    const key = `${action}:${session.sessionKey ?? session.sessionId}`
    if (busy !== null) return
    setBusy(key)
    setError(null)
    setNotice(null)
    try {
      const result = action === 'hold'
        ? await api.holdCollaborationSession(session.sessionId, '工作台手动挂起', session.sessionKey)
        : await api.resumeCollaborationSession(session.sessionId, session.sessionKey)
      mergeSessions([result.session])
      const title = result.session.title ?? result.session.sessionId
      const native = result.native
      if (action === 'hold' && native !== undefined && !native.held) {
        // 领域挂起已登记，但原生占位没有建立；不能说成「已挂起」，也不能假装输入已经停住。
        setNotice(null)
        setError(`领域侧已登记挂起，但原生会话没有真正停下：${native.reason ?? '原因未返回'}。`
          + '后续输入可能仍被领取；可以稍后重试「挂起」，或点「重新读取协作状态」核对实际结果。')
      } else if (action === 'resume' && native?.held === true) {
        setNotice(null)
        setError(`领域侧已解除挂起，但原生占位没有释放：${native.reason ?? '原因未返回'}。`
          + '后续输入可能仍被原有占位挡住；稍后重试「显式继续」或刷新核对。')
      } else if (action === 'hold') {
        setNotice(`${title}：${holdText(result.session.hold)}。原生队列里的后续输入会保留，新的领域写入会先被拒绝。`)
      } else {
        const suffix = native?.reason === undefined ? '' : `（原生：${native.reason}）`
        setNotice(`${title}：${holdText(result.session.hold)}。原生队列按宿主实际状态继续处理。${suffix}`)
      }
      notifyChanged()
      void load(false)
      void loadBlocked()
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(null)
    }
  }

  const commitConflict = async (
    conflict: CollaborationConflict,
  ): Promise<'retry' | 'done'> => {
    const conflictId = conflict.conflictId
    let result: CollaborationConflictResult
    try {
      result = await api.commitCollaborationConflict(conflictId)
    } catch (cause) {
      if (cause instanceof ApiFailure && stillWaiting(cause.code)) return 'retry'
      if (!alive.current) return 'done'
      setStage(conflictId, (previous) => ({
        ...previous,
        stage: 'failed',
        choice: 'human',
        message: messageOf(cause),
      }))
      setError(`人工动作没有提交：${messageOf(cause)}。已重新读取协作状态核对。`)
      void load(false)
      return 'done'
    }
    if (!alive.current) return 'done'
    // 收尾成功：持久提示不再需要，刷新后不应继续指向这条冲突。
    clearPersistedWriteConflict(conflictId)
    mergeConflict(result.conflict)
    const related = conflictSessions(result)
    mergeSessions(related)
    setStage(conflictId, (previous) => ({
      ...previous,
      stage: 'committed',
      choice: 'human',
      inflight: 0,
      receipt: result.receipt,
      hold: related[0]?.hold ?? null,
      message: undefined,
    }))
    setError(null)
    setNotice(`人工动作已按最新事实提交${result.receipt === undefined ? '' : `（回执 ${result.receipt.requestId} · ${result.receipt.status}）`}；`
      + `${conflictHoldSummary(related, result.nativeHolds)}。`)
    notifyChanged()
    void load(false)
    return 'done'
  }

  const pollCommit = async (conflict: CollaborationConflict, inflightCount: number): Promise<void> => {
    const conflictId = conflict.conflictId
    const sequence = ++pollSeq.current
    const deadline = Date.now() + COMMIT_WAIT_MS
    let polls = 0
    for (;;) {
      if (!alive.current || sequence !== pollSeq.current) return
      polls += 1
      setStage(conflictId, (previous) => ({
        ...previous,
        stage: polls === 1 ? 'committing' : 'awaiting',
        choice: 'human',
        inflight: inflightCount,
        polls,
        message: undefined,
      }))
      setBusy(`commit:${conflictId}`)
      const outcome = await commitConflict(conflict)
      setBusy(null)
      if (outcome === 'done') return
      if (!alive.current || sequence !== pollSeq.current) return
      if (Date.now() >= deadline) {
        setStage(conflictId, (previous) => ({
          ...previous,
          stage: 'failed',
          message: `在途写入在 ${Math.round(COMMIT_WAIT_MS / 1000)} 秒内没有结算；人工动作尚未提交。`,
        }))
        setError(`在途写入在 ${Math.round(COMMIT_WAIT_MS / 1000)} 秒内没有结算；已保留「人工优先」的选择，可点「继续收尾」重试。`)
        return
      }
      await sleep(COMMIT_POLL_MS)
    }
  }

  const choose = async (conflict: CollaborationConflict, choice: ConflictChoice): Promise<void> => {
    if (busy !== null) return
    const conflictId = conflict.conflictId
    setBusy(`choose:${conflictId}`)
    setError(null)
    setNotice(null)
    setStage(conflictId, () => ({ stage: 'choosing', choice, inflight: 0, polls: 0 }))
    let result: CollaborationConflictResult
    try {
      result = await api.chooseCollaborationConflict(conflictId, choice)
    } catch (cause) {
      setBusy(null)
      if (!alive.current) return
      setStage(conflictId, (previous) => ({ ...previous, stage: 'failed', message: messageOf(cause) }))
      setError(`冲突裁决没有登记：${messageOf(cause)}`)
      void load(false)
      return
    }
    setBusy(null)
    if (!alive.current) return
    // 裁决已登记（Agent 优先/人工优先/收尾失败）：原提示不再需要，刷新后不再恢复。
    clearPersistedWriteConflict(conflictId)
    mergeConflict(result.conflict)
    const related = conflictSessions(result)
    mergeSessions(related)
    if (choice === 'agent') {
      setStage(conflictId, (previous) => ({ ...previous, stage: 'agent-decided' }))
      setNotice('已选择「Agent 优先，继续任务」：这次人工请求已撤销，Agent 按原任务继续。')
      notifyChanged()
      void load(false)
      return
    }
    // 无在途写入时 Core 可能在 choose 里直接完成人工优先收尾：此时已经提交，不能再调 commit。
    if (result.conflict.state === 'human-wins') {
      setStage(conflictId, () => ({
        stage: 'committed',
        choice: 'human',
        inflight: 0,
        polls: 0,
        receipt: result.receipt,
        hold: related[0]?.hold ?? null,
        message: undefined,
      }))
      setError(null)
      setNotice(`人工动作已按最新事实提交${result.receipt === undefined ? '' : `（回执 ${result.receipt.requestId} · ${result.receipt.status}）`}；`
        + `${conflictHoldSummary(related, result.nativeHolds)}。`)
      notifyChanged()
      void load(false)
      return
    }
    if (result.conflict.state === 'abandoned') {
      setStage(conflictId, () => ({
        stage: 'failed',
        choice: 'human',
        inflight: 0,
        polls: 0,
        message: result.conflict.note ?? '人工优先收尾失败，原因未返回。',
      }))
      setError(`人工动作没有提交：${result.conflict.note ?? '收尾失败'}。`)
      void load(false)
      return
    }
    const inflightCount = result.inflight?.length ?? 0
    setStage(conflictId, (previous) => ({
      ...previous,
      stage: 'awaiting',
      choice: 'human',
      inflight: inflightCount,
      polls: 0,
    }))
    await pollCommit(result.conflict, inflightCount)
  }

  const continueCommit = async (conflict: CollaborationConflict): Promise<void> => {
    if (busy !== null) return
    setError(null)
    setNotice(null)
    const pending = inflight.filter((write) => write.objectKind === conflict.objectKind && write.objectId === conflict.objectId).length
    await pollCommit(conflict, pending)
  }

  const inflight = overview?.writes.filter((write) => write.state === 'inflight') ?? []
  const conflicts = overview?.conflicts ?? []
  const sessions = [...(overview?.sessions ?? []), ...(overview?.remoteSessions ?? [])]
  const openAvailable = canOpenSession()

  const conflictProgressView = (
    conflict: CollaborationConflict,
  ): React.ReactElement | null => {
    const state = progress[conflict.conflictId]
    if (state !== undefined) {
      if (state.stage === 'choosing') {
        return <span style={note} role="status">正在登记你的选择…</span>
      }
      if (state.stage === 'agent-decided') {
        return (
          <div style={stack}>
            <span style={badge('ok')}>已选择：Agent 优先，继续任务</span>
            <span style={note}>这次人工请求已撤销；Agent 按原任务继续，已提交的事实不回滚。</span>
          </div>
        )
      }
      if (state.stage === 'awaiting' || state.stage === 'committing') {
        const related = inflight.filter((write) => write.objectKind === conflict.objectKind && write.objectId === conflict.objectId)
        return (
          <div style={stack}>
            <span style={badge('warn')}>已选择：人工优先，暂停任务</span>
            <span style={note} role="status">
              {state.inflight === 0 ? '正在核对在途写入是否已经结算' : `正在等待 ${state.inflight} 条在途写入结算`}
              （第 {state.polls} 次核对，最长 {Math.round(COMMIT_WAIT_MS / 1000)} 秒）；
              结算后按最新事实重新校验并提交人工动作。
            </span>
            {related.length === 0 ? null : (
              <span style={note}>同对象在途：{related.map((write) => `${write.objectKind} ${write.objectId}`).join('、')}</span>
            )}
          </div>
        )
      }
      if (state.stage === 'committed') {
        return (
          <div style={stack}>
            <span style={badge('ok')}>人工动作已提交</span>
            <span style={note}>
              {state.receipt === null || state.receipt === undefined
                ? '收尾回执没有随结果返回；已提交事实以 Core 为准。'
                : `回执 ${state.receipt.requestId} · ${state.receipt.status}`}
            </span>
            <span style={note}>持久挂起状态：{state.hold === undefined || state.hold === null ? '未返回会话状态' : holdText(state.hold)}</span>
          </div>
        )
      }
      const attempted = state.polls > 0
      return (
        <div style={stack}>
          <span style={badge('error')}>{attempted ? '人工动作没有提交' : '裁决选择没有登记'}</span>
          <span style={errorText} role="alert">{state.message ?? '收尾失败，原因未返回。'}</span>
          <span style={note}>
            {attempted
              ? '已提交事实保留；可以继续收尾（用最新事实重新校验后提交），或在冲突仍未结束时改选 Agent 优先。'
              : '这次选择没有生效，冲突仍按原状态保留；可以重新选择。'}
          </span>
          {attempted && conflict.state === 'awaiting-agent' ? (
            <div className="ds-collab-choices">
              <button type="button" style={button(false)} disabled={busy !== null}
                onClick={() => void continueCommit(conflict)}>
                继续收尾并提交
              </button>
            </div>
          ) : null}
          {!attempted && conflict.state === 'pending' ? (
            <div className="ds-collab-choices">
              <button type="button" style={button(false)} disabled={busy !== null}
                onClick={() => void choose(conflict, 'agent')}>
                Agent 优先，继续任务
              </button>
              <button type="button" style={button(false, true)} disabled={busy !== null}
                onClick={() => void choose(conflict, 'human')}>
                人工优先，暂停任务
              </button>
            </div>
          ) : null}
        </div>
      )
    }
    if (conflict.state === 'pending') {
      return (
        <div className="ds-collab-choices">
          <button type="button" style={button(false)} disabled={busy !== null}
            onClick={() => void choose(conflict, 'agent')}>
            Agent 优先，继续任务
          </button>
          <button type="button" style={button(false, true)} disabled={busy !== null}
            onClick={() => void choose(conflict, 'human')}>
            人工优先，暂停任务
          </button>
        </div>
      )
    }
    if (conflict.state === 'awaiting-agent') {
      return (
        <div style={stack}>
          <span style={badge('warn')}>已选择：人工优先，等待在途写入结算</span>
          <span style={note}>在途写入还没有结算；人工动作尚未提交。可以继续收尾，用最新事实重新校验后提交。</span>
          <div>
            <button type="button" style={button(false)} disabled={busy !== null}
              onClick={() => void continueCommit(conflict)}>
              继续收尾并提交
            </button>
          </div>
        </div>
      )
    }
    if (conflict.state === 'human-wins') {
      return (
        <div style={stack}>
          <span style={badge('ok')}>人工优先已提交</span>
          <span style={note}>{conflict.note === null || conflict.note === '' ? '人工动作已按最新事实提交。' : conflict.note}</span>
        </div>
      )
    }
    if (conflict.state === 'abandoned') {
      return (
        <div style={stack}>
          <span style={badge('error')}>收尾未完成</span>
          <span style={errorText}>{conflict.note === null || conflict.note === '' ? '等待在途结算失败，人工动作没有提交。' : conflict.note}</span>
        </div>
      )
    }
    const finalLabel = conflictStateLabel(conflict.state)
    return (
      <div style={stack}>
        <span style={badge(finalLabel.tone)}>{finalLabel.label}</span>
        <span style={note}>这次人工请求已撤销；Agent 按原任务继续。</span>
      </div>
    )
  }

  return (
    <dialog
      ref={dialogRef}
      className="ds-collab-panel"
      aria-label="协作"
      onClose={onClose}
    >
      <div style={stack}>
        <div style={{ ...cardHeader, alignItems: 'center' }}>
          <h2 className="ds-collab-title">协作</h2>
          <span style={note}>交给会话 · 手动挂起 · 冲突裁决</span>
          <span style={{ flex: 1 }} />
          <button type="button" style={button(false)} disabled={loading || busy !== null} onClick={() => {
            void load()
            void loadBlocked()
          }}>
            {loading ? '正在读取…' : '重新读取协作状态'}
          </button>
          <button type="button" style={button(false)} onClick={() => onClose()}>关闭</button>
        </div>

        {error === null ? null : <p style={errorText} role="alert">{error}</p>}
        {notice === null ? null : <span style={note} role="status">{notice}</span>}
        {overview === null && loading ? <span style={note}>正在读取协作状态…</span> : null}
        {overview === null && !loading ? (
          <div style={stack}>
            <span style={note}>
              {error === null
                ? '还没有读到协作状态；点「重新读取协作状态」重试。'
                : '没有读到协作状态；确认插件 Host 路由可用后点「重新读取协作状态」。'}
            </span>
          </div>
        ) : null}

        {overview === null ? null : (
          <>
            <section style={card} aria-label="已关联会话">
              <div style={cardHeader}>
                <span style={cardTitle}>已关联会话</span>
                <span style={badge(sessions.length === 0 ? 'idle' : 'ok')}>{sessions.length} 个</span>
              </div>
              {openAvailable ? null : <span style={note}>宿主会话导航不可用，面板内不能自动打开会话。</span>}
              {sessions.length === 0 ? (
                <span style={note}>
                  还没有已关联的会话。先在个股详情或候选/观察列表里点「交给会话」，再回到原生会话发送。
                </span>
              ) : (
                <ul style={list}>
                  {sessions.map((session) => {
                    const key = session.sessionKey ?? session.sessionId
                    const holdBusy = busy === `hold:${key}` || busy === `resume:${key}`
                    const nativeAvailable = openAvailable && (session.ownerProfileKey === undefined || session.ownerProfileKey === overview.profileKey)
                    return (
                      <li key={key} className="ds-collab-session">
                        <div style={row}>
                          <strong className="ds-collab-name">{session.title ?? session.sessionId}</strong>
                          {session.claimState === 'ambiguous'
                            ? <span style={badge('error')}>归属待确认</span>
                            : null}
                          {session.claimState === 'unclaimed'
                            ? <span style={badge('warn')}>等待所属端认领</span>
                            : null}
                          {session.hold.state === 'held' ? <span style={badge('warn')}>已挂起</span> : null}
                          {session.hold.state === 'released' ? <span style={badge('idle')}>已继续</span> : null}
                          {session.nativeHold?.state === 'pending'
                            ? <span style={badge('warn')}>原生挂起待所属端执行</span>
                            : null}
                          {session.nativeHold?.state === 'release-pending'
                            ? <span style={badge('warn')}>原生继续待所属端执行</span>
                            : null}
                          {session.ownerLabel === undefined || session.ownerLabel === null
                            ? null
                            : <span style={badge('idle')}>所属端 {session.ownerLabel}</span>}
                          {session.inflightWrites > 0 ? <span style={badge('warn')}>在途写入 {session.inflightWrites}</span> : null}
                          {session.pendingConflicts > 0 ? <span style={badge('error')}>待裁决 {session.pendingConflicts}</span> : null}
                          <span style={{ flex: 1 }} />
                          <button type="button" style={button(false)} disabled={!nativeAvailable}
                            onClick={() => {
                              if (!openNativeSession(session.sessionId, session.parentSessionId)) setError('打开会话失败：宿主会话导航不可用。')
                            }}>
                            打开会话
                          </button>
                          {session.hold.state === 'held' ? (
                            <button type="button" style={button(false)} disabled={busy !== null || holdBusy}
                              onClick={() => void hold(session, 'resume')}>
                              {holdBusy ? '正在继续…' : '显式继续'}
                            </button>
                          ) : (
                            <button type="button" style={button(false)} disabled={busy !== null || holdBusy}
                              onClick={() => void hold(session, 'hold')}>
                              {holdBusy ? '正在挂起…' : '挂起'}
                            </button>
                          )}
                        </div>
                        <div className="ds-collab-meta">
                          <span style={mono}>{session.sessionId}</span>
                          <span style={note}>交付 {session.deliveryCount} · 输入 {session.inputCount}</span>
                          {session.parentSessionId === null ? null : (
                            <span style={note}>父会话 {session.parentSessionId}</span>
                          )}
                          {session.children.length === 0 ? null : (
                            <span style={note}>子会话 {session.children.length}</span>
                          )}
                          <span style={note}>{holdText(session.hold)}</span>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>

            <section style={card} aria-label="在途写入">
              <div style={cardHeader}>
                <span style={cardTitle}>在途写入</span>
                <span style={badge(inflight.length === 0 ? 'idle' : 'warn')}>{inflight.length} 条</span>
              </div>
              {inflight.length === 0 ? (
                <span style={note}>没有在途的领域写入；此时人工动作不会与 Agent 写入相撞。</span>
              ) : (
                <ul style={list}>
                  {inflight.map((write) => (
                    <li key={write.requestId} className="ds-collab-write">
                      <span style={badge('warn')}>在途</span>
                      <span><strong>{write.objectKind}</strong> <span style={mono}>{write.objectId}</span></span>
                      <span style={note}>会话 {write.sessionId}</span>
                      <span style={note}>开始 {formatWhen(write.startedAt)}</span>
                    </li>
                  ))}
                </ul>
              )}
              {overview === null || overview.writes.length === inflight.length ? null : (
                <span style={note}>另有 {overview.writes.length - inflight.length} 条已结算写入（成功或失败）已按真实回执保留。</span>
              )}
            </section>

            <section style={card} aria-label="待裁决冲突">
              <div style={cardHeader}>
                <span style={cardTitle}>待裁决冲突</span>
                <span style={badge(conflicts.length === 0 ? 'idle' : 'warn')}>{conflicts.length} 条</span>
              </div>
              {focusMissed ? (
                <span style={note} role="status">这条冲突已不在待裁决列表（可能已收尾）。</span>
              ) : null}
              {conflicts.length === 0 ? (
                <span style={note}>没有待裁决的同对象写入冲突。</span>
              ) : (
                <ul style={list}>
                  {conflicts.map((conflict) => {
                    const stateLabel = conflictStateLabel(conflict.state)
                    const highlighted = conflict.conflictId === highlightConflictId
                    return (
                      <li key={conflict.conflictId} data-conflict-id={conflict.conflictId}
                        className={highlighted ? 'ds-collab-conflict ds-collab-conflict-focus' : 'ds-collab-conflict'}>
                        <div style={row}>
                          <span style={cardTitle}>{conflict.objectKind}</span>
                          <span style={mono}>{conflict.objectId}</span>
                          <span style={badge(stateLabel.tone)}>{stateLabel.label}</span>
                          <span style={{ flex: 1 }} />
                          <span style={note}>{formatWhen(conflict.createdAt)}</span>
                        </div>
                        <span style={note}>
                          Agent 会话 {conflict.agentSessionId}
                          {conflict.agentToolCallId === null ? '' : ` · 工具调用 ${conflict.agentToolCallId}`}
                        </span>
                        <span style={note}>人工请求：{conflict.humanCommand} · {conflict.humanSummary}</span>
                        {conflictProgressView(conflict)}
                        {conflict.note !== null && conflict.note !== '' && conflict.state !== 'human-wins' && conflict.state !== 'abandoned' ? (
                          <span style={note}>说明：{conflict.note}</span>
                        ) : null}
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>

            <section style={card} aria-label="最近被拦下的执行">
              <div style={cardHeader}>
                <span style={cardTitle}>最近被拦下的执行</span>
                <span style={badge(blocked === null || blocked.length === 0 ? 'idle' : 'warn')}>
                  {blocked?.length ?? 0} 条
                </span>
              </div>
              {blockedError === null ? null : (
                <span style={note}>
                  读取被拦下的执行失败：{blockedError}（不影响上面的会话与冲突信息）
                </span>
              )}
              {blocked === null ? null : blocked.length === 0 ? (
                <span style={note}>
                  最近没有因固定依据未就绪、找不到关联或会话挂起而被拦下的执行。
                </span>
              ) : (
                <ul style={list}>
                  {blocked.slice(0, 8).map((item, index) => (
                    <li key={`${item.sessionId}:${item.at}:${index}`} className="ds-collab-blocked">
                      <span style={badge('warn')}>已拦下</span>
                      <span style={note}>{formatWhen(item.at)}</span>
                      <span style={mono}>{item.sessionId}</span>
                      <span className="ds-collab-blocked-reason">{item.reason}</span>
                      {item.messageIds.length === 0 ? null : (
                        <span style={note}>{item.messageIds.length} 条输入</span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {blocked !== null && blocked.length > 8 ? (
                <span style={note}>只显示最近 8 条，共 {blocked.length} 条。</span>
              ) : null}
            </section>

            <section style={card} aria-label="引用未绑定">
              <div style={cardHeader}>
                <span style={cardTitle}>引用未绑定</span>
                <span style={badge(contextIssues === null || contextIssues.length === 0 ? 'idle' : 'warn')}>
                  {contextIssues?.length ?? 0} 条
                </span>
              </div>
              {blockedError === null ? null : (
                <span style={note}>读取引用绑定诊断失败：{blockedError}（会话照常继续，只读引用不可用）</span>
              )}
              {contextIssues === null ? null : contextIssues.length === 0 ? (
                <span style={note}>没有未绑定的引用</span>
              ) : (
                <ul style={list}>
                  {contextIssues.slice(0, 8).map((item, index) => (
                    <li key={`${item.sessionId}:${item.nativeMessageId}:${item.contextRef}:${index}`}
                      className="ds-collab-context-issue">
                      <span style={badge('warn')}>未绑定</span>
                      <span style={mono}>{item.contextRef}</span>
                      <span style={note}>会话 {shortSessionId(item.sessionId)}</span>
                      <span style={note}>{formatWhen(item.at)}</span>
                      <span className="ds-collab-blocked-reason">{item.reason}</span>
                    </li>
                  ))}
                </ul>
              )}
              {contextIssues !== null && contextIssues.length > 8 ? (
                <span style={note}>只显示最近 8 条，共 {contextIssues.length} 条。</span>
              ) : null}
            </section>
          </>
        )}
      </div>
    </dialog>
  )
}

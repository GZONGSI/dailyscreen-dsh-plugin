/** 通过 DSH 的会话目录、输入和导航服务添加引用。插件从不提交原生输入。 */
import { CONTEXT_REF_SOURCE, type CollaborationTargetSession, type FixReferenceResult } from '../contracts/collaboration.ts'
import { messageOf } from './error.ts'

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
  blank?: boolean
  formatStatus?: string
  cwd?: string
  running?: boolean
  origin?: string
  updatedAt?: number
}

interface SessionListStateLike {
  phase?: string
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
  binding?(sessionId: string): unknown
  retain?(target: NativeSessionTarget, options: { source: string }): SessionReferenceLike
}

interface SessionReferenceLike {
  binding?: unknown
  ready?: unknown
  release?(): void
}

interface DraftState {
  draft: string
  draftRev: number
  attachmentIds: string[]
  occurrences: { source: string; ref: string }[]
}

interface NativeInput {
  state: { getSnapshot(): DraftState }
  canInsertReferences(): boolean
  addReferences(chips: { source: string; ref: string; label: string; clipboardText: string }[]): boolean
  focus?(): void
}

interface SessionInputResolverLike {
  for?(ctx: unknown): NativeInput
  requestDraftInitialization?(
    binding: unknown,
    options: { prompt: string; whenDraftExists: 'keep' | 'append' | 'replace' },
  ): unknown
}

interface ConversationServiceLike {
  input?: SessionInputResolverLike
}

interface UiWorkspaceLike {
  connectWorkspace?(workspaceId: string): Promise<string>
  openSession?(target: NativeSessionTarget): void
}

/** 插件自己的消费来源标签；宿主按字符串记账，不要求声明合并。 */
const DELIVERY_SOURCE = 'dailyscreen.delivery'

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

export function canOpenSession(): boolean {
  return typeof workspaceService()?.openSession === 'function'
}

export function openNativeSession(sessionId: string, parentSessionId?: string | null): boolean {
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


/** 只改变宿主的显示文本。正文和按消息绑定的 ref 保持原样。 */
const refTag = new RegExp('<dailyscreen-context ref="(' + CONTEXT_REF_SOURCE +
  ')" object="(?:security|candidate|securities|observation-group|monitoring-rules|investment):[^"<>\\r\\n]+" label="([^"<>\\r\\n]+)" />', 'g')

function referenceLabel(value: string) {
  return '【' + value.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&') + '】'
}

export function matchReferenceText(text: string, from: number) {
  refTag.lastIndex = from
  const match = refTag.exec(text)
  if (match) return {
    id: 'text', start: match.index, end: match.index + match[0].length,
    data: { text: match[0], display: referenceLabel(match[2]!) },
  }
}

interface Workspace {
  workspaceId: string
  title: string
  sessionIds: string[]
}

export function deliveryWorkspaces(): Workspace[] {
  const service = serviceOf('workspaces') as { list?: ObservableSnapshotLike<{ items?: Workspace[] }> } | undefined
  const items = service?.list?.getSnapshot?.()?.items ?? []
  return items.filter(item => item.workspaceId).map(item => ({
    ...item, title: item.title && item.title !== 'default-workspace' ? item.title : '默认工作区', sessionIds: item.sessionIds ?? [],
  }))
}

export async function newDeliverySession(workspaceId: string) {
  const id = await workspaceService()?.connectWorkspace?.(workspaceId)
  if (!id) throw new Error('无法新建会话，请核对工作区后重试。')
  return id
}

export type Destination = CollaborationTargetSession & { workspace: string; suffix?: string }

function localSessions() {
  const state = sessionsService()?.list?.getSnapshot?.()
  if (!Array.isArray(state?.ids) || !state.byId || state.phase === 'pending') return null
  return { ids: state.ids as string[], byId: state.byId as Record<string, SessionSummaryLike | undefined> }
}

function accepts(summary: SessionSummaryLike | undefined) {
  return summary && summary.origin !== 'subagent' && summary.origin !== 'side' && summary.formatStatus !== 'migration-required'
}

/** 客户端有目录时只在目录成员上叠加挂起状态，避免把已删除的关联补回来。 */
export function deliveryTargets(remote: CollaborationTargetSession[] | null, workspaces: Workspace[], exclude?: string | null) {
  const local = localSessions()
  const info = new Map(remote?.map(item => [item.sessionId, item]))
  const workspace = new Map<string, string>()
  for (const item of workspaces) for (const id of item.sessionIds) workspace.set(id, item.title)
  const rows: Destination[] = []
  const duplicates = new Map<string, number>()
  for (const id of local?.ids ?? info.keys()) {
    const summary = local?.byId[id]
    const server = info.get(id)
    if (id === exclude || (local && !accepts(summary)) || (remote && !server)) continue
    const title = (summary?.title || server?.title)?.trim()
      .replace(refTag, (_, _ref, label) => referenceLabel(label))
      .replace(/<dailyscreen-context\b.*$/, '研究引用') || (summary?.blank ? '新会话' : '未命名会话')
    const folder = workspace.get(id) || summary?.cwd?.split(/[\\/]/).pop() || '工作区未命名'
    const key = title + '\n' + folder
    duplicates.set(key, (duplicates.get(key) ?? 0) + 1)
    rows.push({
      sessionId: id, title, workspace: folder,
      updatedAt: isoTimestamp(summary?.updatedAt) ?? server?.updatedAt ?? null,
      live: !!(summary?.running || server?.live), linked: !!server?.linked, held: !!server?.held,
    })
  }
  for (const row of rows) {
    if (duplicates.get(row.title + '\n' + row.workspace)! > 1) row.suffix = row.sessionId.slice(-6)
  }
  return rows.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
}

export type DeliveryMode = 'native' | 'append' | 'replace' | 'copy'

function hasReference(input: NativeInput | undefined, fixed: FixReferenceResult) {
  const draft = input?.state.getSnapshot()
  return !!draft && (draft.occurrences.some(item => item.source === 'dailyscreen' && item.ref === fixed.reference.refId) ||
    draft.draft.includes(fixed.serialized))
}

/** 右栏只读当前绑定的草稿，不能因检查重复而切换会话。 */
export function currentDraftHasReference(fixed: FixReferenceResult) {
  const id = fixed.reference.sessionId
  const binding = sessionsService()?.binding?.(id) as { sessionId: string; ctx: unknown } | undefined
  return binding?.sessionId === id && hasReference(draftResolver()?.for?.(binding.ctx), fixed)
}

/** 会话打开失败时保留同一份输入，重试只导航，不重新固定或插入。 */
export async function prepareDelivery(sessionId: string, fresh = false) {
  const sessions = sessionsService()
  const resolver = draftResolver()
  const verify = () => {
    const local = localSessions()
    if (local && !(fresh && !local.byId[sessionId]) &&
      (!local.ids.includes(sessionId) || !accepts(local.byId[sessionId]))) {
      throw new Error('会话已移除或无法接收引用，请重新读取列表。')
    }
  }
  verify()
  const retained = sessions?.retain?.(sessionId, { source: DELIVERY_SOURCE })
  if (!retained) throw new Error('当前无法连接会话，请重新读取列表。')
  const release = () => retained.release?.()
  try {
    const binding = await retained.ready as { sessionId: string; ctx: unknown }
    const check = () => {
      verify()
      if (binding?.sessionId !== sessionId || (sessions?.binding && sessions.binding(sessionId) !== binding)) {
        throw new Error('会话已变化，请重新选择。')
      }
    }
    check()
    const input = resolver?.for?.(binding.ctx)
    const snapshot = input?.state.getSnapshot()
    const available = (mode: DeliveryMode) => {
      check()
      if (mode === 'copy') return
      if (!canOpenSession()) throw new Error('无法打开会话，可在更多操作里复制引用。')
      if (mode === 'native' && (!input?.addReferences || !input.canInsertReferences)) {
        throw new Error('当前宿主不支持引用卡片，可在更多操作里追加文字引用。')
      }
      if (mode !== 'native' && !resolver?.requestDraftInitialization) throw new Error('当前宿主不支持文字预填。')
      if (input?.canInsertReferences && !input.canInsertReferences()) {
        throw new Error('输入框正忙，尚未添加。请稍后重试或改选会话。')
      }
      if (mode === 'replace' && !snapshot) throw new Error('无法核对原草稿，请使用追加。')
      if (snapshot && input?.state.getSnapshot().draftRev !== snapshot.draftRev) {
        throw new Error('草稿刚刚有变化，本次未添加。请核对后再试。')
      }
    }
    let inserted: (() => boolean) | undefined
    return {
      release, available,
      replacement: snapshot && '将移除草稿中的正文和 ' + snapshot.occurrences.length + ' 个行内引用，保留 ' +
        snapshot.attachmentIds.length + ' 个附件。替换后显示文字引用。',
      insert(fixed: FixReferenceResult, mode: DeliveryMode) {
        available(mode)
        const { refId, label } = fixed.reference
        if (fixed.reference.sessionId !== sessionId) throw new Error('引用与会话不匹配，请重新选择。')
        if (mode === 'copy') return
        if (hasReference(input, fixed)) {
          inserted = () => hasReference(input, fixed)
          return 'duplicate'
        }
        if (mode === 'native') {
          if (!input?.addReferences([{ source: 'dailyscreen', ref: refId, label, clipboardText: '@' + label }])) {
            throw new Error('还没加进去，原草稿已保留。请重试或改选会话。')
          }
        } else {
          const outcome = resolver?.requestDraftInitialization?.(binding, { prompt: fixed.serialized, whenDraftExists: mode })
          if (outcome !== 'applied') throw new Error('没有写入，原草稿已保留。请稍后重试。')
        }
        inserted = () => hasReference(input, fixed)
        return 'added'
      },
      open(retry = false) {
        check()
        if (!inserted || (retry && !inserted())) throw new Error('无法确认引用还在草稿中，请手动打开会话核对。')
        if (!openNativeSession(sessionId)) throw new Error('已加入草稿，会话未打开。可重试打开或从会话列表进入。')
        if (input?.focus) requestAnimationFrame(() => {
          if (sessions?.binding?.(sessionId) === binding) input.focus?.()
        })
        setTimeout(release, DRAFT_REFERENCE_RELEASE_MS)
      },
    }
  } catch (error) {
    release()
    throw error
  }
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
 * @param prompt - Host 生成的引用正文。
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
    if (result !== 'applied') return { kind: 'result', result, openFailed: false }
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

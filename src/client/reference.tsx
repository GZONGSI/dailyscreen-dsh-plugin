/**
 * 原生页面对象引用（工单 01，ADR 0002）的浏览器半体。
 *
 * 三条边界：
 * - 引用在**插入时**由 Host 固定对象与条件（`POST /collaboration/reference`），之后切页、
 *   切会话、排队或重启都不改变它；chips 只是这条引用的显示。
 * - 输入框里的 chip 由宿主原生引用机制渲染和删除；本模块只负责插入一段
 *   `ReferenceInsert`，不自己维护正文。
 * - 发送时宿主按 source 找 codec 序列化；序列化失败必须抛出，让宿主保留草稿，
 *   绝不降级成普通文本发出去。
 * @module client/reference
 */

import * as React from 'react'

import type {
  FixReferenceRequest,
  MonitoringReferenceFilter,
  PageReferenceConditions,
  PageReferenceSource,
  PageObjectRef,
} from '../contracts/collaboration.ts'
import { filtersText, type ScopeFilters } from '../contracts/collaboration.ts'
import { fetchPageReference, fixPageReference } from './api.ts'
import { messageOf } from './error.ts'
import { button, note, textSize } from './theme.ts'

// --- 宿主服务的结构化切片（不 import 宿主包，避免包解析失败） -------------

/** 引用输入源在候选菜单里的分组名，也是 chip 的 source（序列化路由键）。 */
export const REFERENCE_SOURCE = 'dailyscreen'

/** 一条 chip 的插入参数（宿主 `ReferenceInsert` 的结构子集）。 */
interface ReferenceInsertLike {
  source: string
  ref: string
  label: string
  appearance?: 'session' | 'file' | 'folder'
  clipboardText: string
}

/** 编辑器选区快照；`draftRev` 是宿主的 span CAS 版本。 */
interface TokenSpanLike {
  start: number
  end: number
  draftRev: number
}

/** 会话作用域槽位提供的稳定输入动作面（只用捕获选区这一个）。 */
export interface InputActionsLike {
  captureInsertion(): TokenSpanLike
}

interface ScopedBailLike {
  bail?(thisArg: unknown, name: string, ...args: unknown[]): unknown
}

interface SessionsScopeLike {
  scope?(sessionId: string): unknown
}

interface ReferenceHostContext {
  get?(name: string): unknown
  /** Cordis 式依赖注入：服务可能晚于插件装载，用它等 `inputTriggers` 就绪。 */
  inject?(deps: string[], callback: (scope: Record<string, unknown>) => (() => void) | void): () => void
}

/** 引用输入源注册后返回的卸载函数；序列化只依赖 Host 路由。 */
export interface ReferenceCodec {
  clipboardText(ref: string): string
  serialize(ref: string, signal: AbortSignal): Promise<string>
}

/** 宿主 input-trigger 的源契约（结构子集，字段与锁定版 types.ts 对齐）。 */
export interface ReferenceTriggerSource {
  trigger: '@'
  name: string
  order?: number
  showGroupTitle?: boolean
  candidates(session: { sessionId: string }, request: { query: string; signal: AbortSignal }): Promise<readonly unknown[]>
  onPick(pick: unknown): unknown
  openReference?(session: { sessionId: string }, reference: { ref: string }): boolean
  codec: ReferenceCodec
}

interface InputTriggersLike {
  registerSource(source: ReferenceTriggerSource): () => void
}

/**
 * 注册 `@` 引用源。这里不提供键入 `@` 的候选：引用由工作台的「附上引用」显式插入，
 * 用户不会靠记忆手打引用 id。源存在的意义是让 chip 可被宿主序列化与恢复。
 * @param ctx - client 根上下文（只用服务查找与依赖注入）。
 * @returns 卸载函数；宿主没有 input-triggers 服务时安静降级。
 */
export function installReferenceSource(ctx: ReferenceHostContext): () => void {
  const register = (scope: Record<string, unknown>): (() => void) => {
    const triggers = scope.inputTriggers
    if (typeof triggers !== 'object' || triggers === null) return () => {}
    const service = triggers as InputTriggersLike
    if (typeof service.registerSource !== 'function') return () => {}
    const source: ReferenceTriggerSource = {
      trigger: '@',
      name: REFERENCE_SOURCE,
      order: 40,
      showGroupTitle: true,
      candidates: async () => [],
      onPick: () => undefined,
      openReference: ({ sessionId }, { ref }) => {
        const dialog = document.createElement('dialog')
        dialog.style.cssText = 'max-width:min(36rem,90vw);max-height:70vh;overflow:auto;border-radius:12px;padding:16px'
        const content = document.createElement('div')
        content.style.whiteSpace = 'pre-wrap'
        content.textContent = '读取研究范围…'
        const close = document.createElement('button')
        close.textContent = '关闭'
        close.onclick = () => dialog.close()
        dialog.append(close, content)
        dialog.onclose = () => dialog.remove()
        document.body.append(dialog)
        dialog.showModal()
        void fetchPageReference(ref).then(({ reference }) => {
          if (sessionId !== reference.sessionId) throw new Error('该引用属于其他会话')
          const { object, conditions, label, fixedAt } = reference
          content.textContent = [
            label, new Date(fixedAt).toLocaleString(),
            { 'candidate-list': '候选选区', 'observation-list': '观察列表', 'security-detail': '证券详情',
              'monitoring-rules': '监控规则', 'monitoring-hits': '监控结果' }[conditions.source],
            filtersText(conditions.filters) ?? '',
            ...(object.securities ?? []).map((item, i) => `${i + 1}. ${item.securityId} ${item.name}`),
          ].join('\n')
        }).catch(error => { content.textContent = messageOf(error) })
        return true
      },
      codec: {
        clipboardText: (ref) => `@${ref}`,
        serialize: async (ref) => {
          try {
            const fixed = await fetchPageReference(ref)
            return fixed.serialized
          } catch (cause) {
            // 抛出让宿主把这次发送停在草稿上：引用不完整时宁可发不出去。
            throw new Error(`DailyScreen 引用不可用：${messageOf(cause)}（草稿已保留，可移除引用后重试）`)
          }
        },
      },
    }
    return service.registerSource(source)
  }
  if (typeof ctx.inject === 'function') {
    try {
      return ctx.inject(['inputTriggers'], register)
    } catch {
      return () => {}
    }
  }
  const service = typeof ctx.get === 'function' ? ctx.get('inputTriggers') : undefined
  if (typeof service !== 'object' || service === null) return () => {}
  return register({ inputTriggers: service })
}

// --- 工作台里的「附上引用」 ----------------------------------------------

/** 工作台可插入引用所需的身份；main 区没有会话时为空。 */
export interface ReferenceAttachment {
  /** 当前会话；为 null 表示独立主区，没有可插入的原生输入。 */
  sessionId: string | null
  /** 只有会话右栏拿得到宿主的输入动作面。 */
  inputActions: InputActionsLike | null
  /** 可选的宿主服务查找；由 client 根上下文提供。 */
  host: ReferenceHostContext | null
}

/** 一次附件操作的结果；调用方据此展示失败原因或已插入提示。 */
export type AttachmentOutcome =
  | { kind: 'inserted'; reference: { refId: string; label: string } }
  | { kind: 'unavailable'; message: string }

/** 引用的来源页面与已应用条件；构造时只取工作台已显示的筛选。 */
export interface ReferenceTarget {
  object: PageObjectRef
  conditions: PageReferenceConditions
  label: string
}

/**
 * 监控提示的原生引用条件（工单 03）：固定评估日、命中的规则与结果 ID。
 * 类型来自协作契约；发送时由 Host 序列化，`dailyscreen_monitor` 按同一形状读回。
 */
export type { MonitoringReferenceFilter }

const ReferenceContext = React.createContext<ReferenceAttachment | null>(null)

/** 在工作台壳里提供当前会话与输入动作；独立主区传 null 会话。 */
export function ReferenceProvider(props: {
  value: ReferenceAttachment
  children: React.ReactNode
}): React.ReactElement {
  return <ReferenceContext.Provider value={props.value}>{props.children}</ReferenceContext.Provider>
}

/** 读取当前挂载面的引用能力；不在工作台内时返回 null。 */
export function useReferenceAttachment(): ReferenceAttachment | null {
  return React.useContext(ReferenceContext)
}

function sessionScope(host: ReferenceHostContext | null, sessionId: string | null): ScopedBailLike | null {
  if (host === null || sessionId === null || typeof host.get !== 'function') return null
  const sessions = host.get('sessions') as SessionsScopeLike | undefined
  const scope = typeof sessions?.scope === 'function' ? sessions.scope(sessionId) : undefined
  return typeof scope === 'object' && scope !== null ? scope as ScopedBailLike : null
}

/** 交给宿主草稿的版本校验和引用序列化。 */
export function insertNativeReference(attachment: ReferenceAttachment, reference: ReferenceInsertLike, captured?: TokenSpanLike): boolean {
  const scope = sessionScope(attachment.host, attachment.sessionId)
  if (scope === null || typeof scope.bail !== 'function' || attachment.inputActions === null) return false
  try {
    const span = captured ?? attachment.inputActions.captureInsertion()
    return scope.bail(scope, 'slash/input-insert-reference', { reference, span }) === true
  } catch {
    return false
  }
}

/**
 * 把一条已固定引用插入当前会话草稿。宿主 span CAS 失败（草稿刚被改动、正在发送）
 * 时不重试、不写正文，交给用户再点一次。
 */
export async function attachReference(
  attachment: ReferenceAttachment,
  target: ReferenceTarget,
): Promise<AttachmentOutcome> {
  if (attachment.sessionId === null || attachment.inputActions === null) {
    return { kind: 'unavailable', message: '独立主区没有会话输入。请先在 DSH 会话右栏打开工作台，再插入引用。' }
  }
  let fixed, span
  try {
    span = attachment.inputActions.captureInsertion()
    fixed = await fixPageReference({
      sessionId: attachment.sessionId,
      object: target.object,
      conditions: target.conditions,
      label: target.label,
    } satisfies FixReferenceRequest)
  } catch (cause) {
    return { kind: 'unavailable', message: `引用没有固定：${messageOf(cause)}` }
  }
  const reference: ReferenceInsertLike = {
    source: REFERENCE_SOURCE,
    ref: fixed.reference.refId,
    label: fixed.reference.label,
    // 不指定领域图标：宿主用 `@` 标记渲染，明确这是“本条输入采用的引用”。
    clipboardText: `@${fixed.reference.label}`,
  }
  const sidebar = attachment.host?.get?.('sidebarRight') as { mounted?: { getSnapshot?(): unknown } } | undefined
  const current = sidebar?.mounted?.getSnapshot?.()
  if (fixed.reference.sessionId !== attachment.sessionId || (current !== undefined && current !== attachment.sessionId) ||
      !insertNativeReference(attachment, reference, span)) {
    return { kind: 'unavailable', message: '这次没有插入：输入框正在发送或草稿刚被修改，请再点一次。' }
  }
  return { kind: 'inserted', reference: { refId: fixed.reference.refId, label: fixed.reference.label } }
}

/** 从证券详情构造引用对象；个股详情、监控提示与列表来源共用。 */
export function securityReferenceTarget(input: {
  securityId: string
  code: string
  name: string
  source: PageReferenceSource
  filters?: ScopeFilters | null
  groupId?: string | null
  /** 监控提示的评估条件；提供时并入 `conditions.filters.monitoring`。 */
  monitoring?: MonitoringReferenceFilter | null
}): ReferenceTarget {
  const suffix = input.code === '' ? input.securityId : input.code
  const filters: ScopeFilters | null = input.monitoring === undefined || input.monitoring === null
    ? input.filters ?? null
    : { ...(input.filters ?? {}), monitoring: input.monitoring }
  return {
    object: {
      kind: 'security',
      id: input.securityId,
      code: input.code === '' ? null : input.code,
      name: input.name === '' ? null : input.name,
    },
    conditions: {
      source: input.source,
      filters,
      groupId: input.groupId ?? null,
    },
    label: `${input.name} ${suffix}`.trim(),
  }
}

/**
 * 个股详情里的「附上引用」按钮。只在会话右栏里可用；独立主区说明如何进入会话。
 * @param props - 要固定的证券，以及来源页面的已应用条件。
 */
export function AttachReferenceButton(props: ({ securityId: string; code: string } | { observationGroupId: string }) & {
  name: string
  source: PageReferenceSource
  filters?: ScopeFilters | null
  groupId?: string | null
  hideUnavailable?: boolean
  /** 监控提示的评估条件；透传到引用条件。 */
  monitoring?: MonitoringReferenceFilter | null
  /** 榜单行已显示评估上下文，附引用时仍携带完整条件。 */
  compact?: boolean
}): React.ReactElement | null {
  const attachment = useReferenceAttachment()
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [inserted, setInserted] = React.useState<string | null>(null)
  const alive = React.useRef(true)
  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  if (attachment === null) return null
  const available = attachment.sessionId !== null && attachment.inputActions !== null
  if (!available && props.hideUnavailable === true) return null
  const onAttach = async (): Promise<void> => {
    if (busy || !available) return
    setBusy(true)
    setError(null)
    setInserted(null)
    const target: ReferenceTarget = 'observationGroupId' in props ? {
      object: { kind: 'observation-group', id: props.observationGroupId, code: null, name: props.name },
      conditions: {
        source: props.source,
        groupId: props.observationGroupId,
        filters: props.monitoring == null ? props.filters ?? null : { ...props.filters, monitoring: props.monitoring },
      },
      label: props.name,
    } : securityReferenceTarget(props)
    const outcome = await attachReference(attachment, target)
    if (!alive.current) return
    setBusy(false)
    if (outcome.kind === 'inserted') setInserted(outcome.reference.label)
    else setError(outcome.message)
  }
  return (
    <span style={{ display: 'inline-flex', flexDirection: 'column', gap: 2, alignItems: 'flex-start' }}>
      <button
        type="button"
        aria-label="附上引用"
          style={props.compact ? { ...button(false), padding: '4px', fontSize: textSize.caption } : button(false)}
        disabled={busy || !available}
        title={available ? '把当前对象作为原生引用附到会话输入' : '在会话右栏打开工作台后可附引用'}
        onClick={() => { void onAttach() }}
      >
        {busy ? '正在附上引用…' : '附上引用'}
      </button>
      {inserted === null ? null : <span style={note}>已插入引用「{inserted}」，可在输入框删除。</span>}
      {props.monitoring == null || props.compact ? null : (
        <span style={note}>
          引用固定 {props.monitoring.targetDate} 的监控依据（规则 {props.monitoring.ruleKeys.join('、') || '—'}，结果 {props.monitoring.evaluationIds.length} 条）。
        </span>
      )}
      {error === null ? null : <span role="alert" style={{ ...note, color: 'var(--ds-error)' }}>{error}</span>}
      {available ? null : <span style={note}>独立主区没有会话输入；请从会话右栏打开工作台再附引用。</span>}
    </span>
  )
}

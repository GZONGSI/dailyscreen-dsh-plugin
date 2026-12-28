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
  PageReferenceConditions,
  PageReferenceSource,
  PageObjectRef,
} from '../contracts/collaboration.ts'
import { filtersText, type ScopeFilters } from '../contracts/collaboration.ts'
import { fetchPageReference, fixPageReference } from './api.ts'
import { messageOf } from './error.ts'
import { currentDraftHasReference, matchReferenceText } from './session-delivery.ts'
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
 * 注册 `@` 引用源。这里不提供键入 `@` 的候选，用户从工作台选择「添加到会话」，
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
        dialog.style.cssText = 'width:min(32rem,90vw);max-height:72vh;overflow:auto;border-radius:12px;border:1px solid #8896aa66;padding:16px;line-height:1.75;overflow-wrap:anywhere;background:Canvas;color:CanvasText'
        dialog.setAttribute('aria-label', '核对引用范围')
        const content = document.createElement('div')
        content.style.whiteSpace = 'pre-wrap'
        content.textContent = '读取研究范围…'
        const close = document.createElement('button')
        close.textContent = '关闭'
        close.style.cssText = 'float:right;cursor:pointer;padding:2px 8px'
        const heading = document.createElement('strong')
        heading.textContent = '核对引用范围'
        close.onclick = () => dialog.close()
        dialog.append(close, heading, content)
        dialog.onclose = () => dialog.remove()
        document.body.append(dialog)
        dialog.showModal()
        void fetchPageReference(ref).then(({ reference }) => {
          if (sessionId !== reference.sessionId) throw new Error('该引用属于其他会话')
          const { object, conditions, label, fixedAt } = reference
          heading.textContent = label
          const members = object.securities?.map(item => item.name + '  ' + item.securityId)
            ?? conditions.filters?.investment?.securityIds ?? []
          content.textContent = [
            '固定于 ' + new Date(fixedAt).toLocaleString(),
            { 'candidate-list': '候选选区', 'observation-list': '观察列表', 'security-detail': '证券详情',
              investment: '投研中枢 · 只读引用', 'monitoring-rules': '旧规则已退役', 'monitoring-hits': '旧结果已退役' }[conditions.source],
            filtersText(conditions.filters) ?? '',
            '这份引用仅供读取，不授予修改权限。',
            ...(members.length ? ['本次名单 · ' + members.length + ' 只'] : []),
            ...members.map((name, i) => (i + 1) + '. ' + name),
          ].filter(Boolean).join('\n')
          if (object.snapshot) {
            const details = document.createElement('details')
            const summary = document.createElement('summary')
            summary.textContent = '查看原始快照'
            const raw = document.createElement('pre')
            raw.style.whiteSpace = 'pre-wrap'
            raw.textContent = JSON.stringify(object.snapshot, null, 2)
            details.append(summary, raw)
            dialog.append(details)
          }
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
      const source = ctx.inject(['inputTriggers'], register)
      const display = ctx.inject(['uiConversation'], scope => {
        const ui = scope.uiConversation as { userText?: { register(rule: {
          id: string; order: number; match: typeof matchReferenceText
        }): () => void } }
        return ui?.userText?.register({ id: 'dailyscreen.reference', order: 20, match: matchReferenceText })
      })
      return () => { display?.(); source?.() }
    } catch {
      return () => {}
    }
  }
  const service = typeof ctx.get === 'function' ? ctx.get('inputTriggers') : undefined
  if (typeof service !== 'object' || service === null) return () => {}
  return register({ inputTriggers: service })
}

// --- 工作台里的「添加到当前会话」 ----------------------------------------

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
  | { kind: 'inserted' | 'duplicate'; message: string }
  | { kind: 'unavailable'; message: string }

/** 引用的来源页面与已应用条件；构造时只取工作台已显示的筛选。 */
export interface ReferenceTarget {
  object: PageObjectRef
  conditions: PageReferenceConditions
  label: string
}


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
    // 选中文字时只在选区之后插入，与主区 addReferences 保持一致。
    return scope.bail(scope, 'slash/input-insert-reference', { reference, span: { ...span, start: span.end } }) === true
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
  if (fixed.reference.sessionId !== attachment.sessionId || (current !== undefined && current !== attachment.sessionId)) {
    return { kind: 'unavailable', message: '会话已切换，本次没有添加。请核对当前会话后重试。' }
  }
  if (currentDraftHasReference(fixed)) return { kind: 'duplicate', message: '草稿中已有这份引用。' }
  if (!insertNativeReference(attachment, reference, span)) {
    return { kind: 'unavailable', message: '这次没有插入：输入框正在发送或草稿刚被修改，请再点一次。' }
  }
  return { kind: 'inserted', message: '已加入草稿 · ' + fixed.reference.label }
}

/** 从证券详情构造引用对象；个股详情、监控提示与列表来源共用。 */
export function securityReferenceTarget(input: {
  securityId: string
  code: string
  name: string
  source: PageReferenceSource
  filters?: ScopeFilters | null
  groupId?: string | null
}): ReferenceTarget {
  const suffix = input.code === '' ? input.securityId : input.code
  const filters: ScopeFilters | null = input.filters ?? null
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
 * 个股详情里的「添加到当前会话」按钮。只在会话右栏里可用；独立主区说明如何进入会话。
 * @param props - 要固定的证券，以及来源页面的已应用条件。
 */
export function AttachReferenceButton(props: ({ securityId: string; code: string } | { observationGroupId: string }) & {
  name: string
  source: PageReferenceSource
  filters?: ScopeFilters | null
  groupId?: string | null
  hideUnavailable?: boolean
  compact?: boolean
}): React.ReactElement | null {
  const attachment = useReferenceAttachment()
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState<{ key: string; result: AttachmentOutcome }>()
  const identity = JSON.stringify([attachment?.sessionId, 'securityId' in props ? props.securityId : props.observationGroupId, props.filters])
  React.useEffect(() => { setNotice(undefined) }, [identity])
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
    setNotice(undefined)
    const target: ReferenceTarget = 'observationGroupId' in props ? {
      object: { kind: 'observation-group', id: props.observationGroupId, code: null, name: props.name },
      conditions: {
        source: props.source,
        groupId: props.observationGroupId,
        filters: props.filters ?? null,
      },
      label: props.name,
    } : securityReferenceTarget(props)
    const outcome = await attachReference(attachment, target)
    if (!alive.current) return
    setBusy(false)
    setNotice({ key: identity, result: outcome })
  }
  return (
    <span style={{ display: 'inline-flex', flexDirection: 'column', gap: 2, alignItems: 'flex-start' }}>
      <button
        type="button"
        aria-label="添加到当前会话"
        style={props.compact ? { ...button(false), padding: '4px', fontSize: textSize.caption } : button(false)}
        disabled={busy || !available}
        aria-description={available ? '把当前对象作为原生引用附到会话输入' : '在会话右栏打开工作台后可附引用'}
        onClick={() => { void onAttach() }}
      >
        {busy ? '添加中…' : '添加到当前会话'}
      </button>
      {notice?.key === identity && (notice.result.kind === 'unavailable'
        ? <span role="alert" style={{ ...note, color: 'var(--ds-error)' }}>{notice.result.message}</span>
        : <span role="status" style={note}>{notice.result.message}</span>)}
      {available ? null : <span style={note}>独立主区没有会话输入；请从会话右栏打开工作台再附引用。</span>}
    </span>
  )
}

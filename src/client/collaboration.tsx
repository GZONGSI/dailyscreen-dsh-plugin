/** 工作台的引用选择、会话挂起与冲突处理。 */
import * as React from 'react'
import { formatTime } from './time.ts'

import {
  filtersText,
  MAX_SCOPE_SECURITIES,
  type BlockedExecution,
  type CollaborationConflict,
  type CollaborationConflictResult,
  type CollaborationOverview,
  type CollaborationScope,
  type CollaborationSession,
  type ConflictChoice,
  type ConflictState,
  type ContextIssue,
  type PageObjectRef,
  type DeliverySource,
  type ScopeFilters,
  type ScopeSecurity,
  type SessionHold,
} from '../contracts/collaboration.ts'
import { attachReference, useReferenceAttachment, type ReferenceTarget } from './reference.tsx'
import * as api from './api.ts'
import { ApiFailure } from './api.ts'
import { messageOf } from './error.ts'
import { badge, button, card, cardHeader, cardTitle, errorText, list, listItem, mono, note, row, stack } from './theme.ts'
import { currentWriteConflict, clearPersistedWriteConflict, dismissWriteConflict, subscribeWriteConflict, type WriteConflictNotice } from './write-conflict.ts'

import {
  canOpenSession, openNativeSession, deliveryTargets, deliveryWorkspaces, newDeliverySession, prepareDelivery,
  type DeliveryMode, type Destination,
} from './session-delivery.ts'
export { installCollaborationClient, prefillDeliveryDraft } from './session-delivery.ts'

const COMMIT_POLL_MS = 1000
const COMMIT_WAIT_MS = 30_000

/** 诊断列表里只显示会话的短 id，完整 id 留给宿主日志定位。 */
function shortSessionId(value: string): string {
  return value.length <= 12 ? value : `${value.slice(0, 12)}…`
}

function holdText(hold: SessionHold): string {
  if (hold.state === 'held') {
    const reason = hold.reason === null || hold.reason === '' ? '' : `：${hold.reason}`
    return `已挂起${reason}${hold.heldAt === null ? '' : `（${formatTime(hold.heldAt)}）`}`
  }
  if (hold.state === 'released') {
    return `已显式继续${hold.releasedAt === null ? '' : `（${formatTime(hold.releasedAt)}）`}`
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

function conflictStateLabel(state: ConflictState): { label: string; tone: 'ok' | 'warn' | 'error' | 'idle' | 'rule' } {
  switch (state) {
    case 'pending':
      return { label: '待裁决', tone: 'warn' }
    case 'agent-wins':
      return { label: 'Agent 优先', tone: 'rule' }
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


export function researchTarget(scope: CollaborationScope, source: DeliverySource): ReferenceTarget {
  const members = scope.securities
  const first = members[0]
  const object: PageObjectRef = scope.kind==='investment' && scope.filters?.investment
    ? {kind:'investment',id:scope.filters.investment.id,name:scope.label,code:null}
    : scope.kind === 'monitoring'
    ? { kind: 'monitoring-rules', id: 'rules', name: scope.label, code: null }
    : scope.kind === 'security' && first
      ? { kind: 'security', id: first.securityId, name: first.name, code: first.code }
      : { kind: 'securities', id: 'selection', name: null, code: null, securities: members }
  const label = object.kind === 'securities' && !scope.label.endsWith('只')
    ? `${scope.label}成员 · ${members.length} 只` : scope.label
  return { object, label, conditions: { source, groupId: scope.groupId ?? null, filters: scope.filters ?? null } }
}

// --- 交付按钮 ------------------------------------------------------------

interface DeliveryProps {
  scope: CollaborationScope
  source: DeliverySource
  onDelivered?: () => void | Promise<void>
}

export function DeliverToSessionButton(props: DeliveryProps & { disabled?: boolean; otherOnly?: boolean }) {
  const { scope, source, onDelivered } = props
  const [open, setOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState<{ key: string; text: string; error: boolean }>()
  const attachment = useReferenceAttachment()
  const here = attachment?.sessionId && attachment.inputActions
  const count = scope.securities.length
  const tooMany = count > MAX_SCOPE_SECURITIES
  const disabled = busy || props.disabled || tooMany || (!count && source !== 'investment')
  const key = JSON.stringify([attachment?.sessionId, source, scope])
  React.useEffect(() => { setNotice(undefined) }, [key])
  async function addHere() {
    if (!attachment || disabled) return
    setBusy(true)
    setNotice(undefined)
    try {
      const result = await attachReference(attachment, researchTarget(scope, source))
      setNotice({ key, text: result.message, error: result.kind === 'unavailable' })
    } finally { setBusy(false) }
  }
  return <>
    {here && !props.otherOnly && <button type="button" style={button(false)} disabled={disabled}
      onClick={() => void addHere()}>{busy ? '添加中…' : '添加到当前会话'}</button>}
    <button type="button" style={button(false)} disabled={disabled} aria-haspopup="dialog"
      onClick={() => setOpen(true)}>{here ? '添加到其他会话…' : '添加到会话…'}</button>
    {tooMany && <span role="alert" style={errorText}>每次最多添加 {MAX_SCOPE_SECURITIES} 只，请缩小选区。</span>}
    {notice?.key === key && <span role={notice.error ? 'alert' : 'status'} style={notice.error ? errorText : note}>{notice.text}</span>}
    {open && <DeliverToSessionDialog scope={scope} source={source} onClose={() => setOpen(false)} onDelivered={onDelivered}/>}
  </>
}

type PreparedDraft = Awaited<ReturnType<typeof prepareDelivery>>
type DeliveryPage = 'choose' | 'members' | 'options' | 'copy' | 'open' | 'replace'

function sessionTime(value: string | null) {
  if (!value) return ''
  const date = formatTime(value)
  const now = formatTime(new Date().toISOString())
  return date.slice(0, 10) === now.slice(0, 10) ? date.slice(-5) : date.slice(0, 10)
}

export function DeliverToSessionDialog({ scope, source, onClose, onDelivered }: DeliveryProps & { onClose(): void }) {
  const dialog = React.useRef<HTMLDialogElement>(null)
  const search = React.useRef<HTMLInputElement>(null)
  const pending = React.useRef<PreparedDraft>()
  const active = React.useRef(true)
  const [page, setPage] = React.useState<DeliveryPage>('choose')
  const [query, setQuery] = React.useState('')
  const [memberQuery, setMemberQuery] = React.useState('')
  const [limit, setLimit] = React.useState(20)
  const [targets, setTargets] = React.useState<Destination[]>([])
  const [spaces, setSpaces] = React.useState(deliveryWorkspaces)
  const [workspace, setWorkspace] = React.useState('')
  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState('')
  const [reload, refresh] = React.useReducer(n => n + 1, 0)
  const [selected, select] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [copy, setCopy] = React.useState('')
  const [status, setStatus] = React.useState('')
  const attachment = useReferenceAttachment()
  const exclude = attachment?.inputActions ? attachment.sessionId : null
  const fingerprint = JSON.stringify([scope, source, exclude])
  const [initial] = React.useState(fingerprint)
  const changed = initial !== fingerprint
  const valid = React.useRef(true)
  valid.current = !changed
  const group = React.useId()
  const target = researchTarget(scope, source)
  const investment = scope.filters?.investment
  const members = investment?.securityIds?.map(securityId => ({ securityId, code: securityId, name: '' })) ?? scope.securities
  const conditions = filtersText(scope.filters)
  const preview = investment ? conditions : members.slice(0, 3).map(s => s.name || s.code).join('、') + (members.length > 3 ? ' 等' : '')
  const selectedTarget = targets.find(item => item.sessionId === selected)
  const matches = React.useMemo(() => {
    const term = query.trim().toLowerCase()
    return term ? targets.filter(item => [item.title, item.workspace, item.sessionId].some(v => v?.toLowerCase().includes(term))) : targets
  }, [targets, query])
  const visible = matches.slice(0, limit)
  const canAdd = !busy && !loading && !changed && !!selectedTarget && visible.includes(selectedTarget)
  const workspaceId = workspace || spaces.find(w => w.sessionIds.includes(targets[0]?.sessionId ?? ''))?.workspaceId || spaces[0]?.workspaceId

  React.useLayoutEffect(() => {
    active.current = true
    const element = dialog.current!
    element.showModal()
    return () => {
      active.current = false
      pending.current?.release()
      element.close()
    }
  }, [])
  React.useLayoutEffect(() => {
    if (page === 'choose' || page === 'members') search.current?.focus()
    else dialog.current?.querySelector<HTMLElement>('[data-step]')?.focus()
  }, [page])
  React.useEffect(() => {
    let live = true
    setLoading(true)
    setLoadError('')
    async function read() {
      let remote = null
      try {
        const result = await api.fetchCollaborationSessions()
        if (!live) return
        if (result.reason) setLoadError('无法核对全部会话和挂起状态。')
        else remote = result.items
      } catch {
        if (live) setLoadError('无法读取完整会话目录。')
      }
      if (!live) return
      const workspaces = deliveryWorkspaces()
      const rows = deliveryTargets(remote, workspaces, exclude)
      setSpaces(workspaces)
      setTargets(rows)
      select(previous => rows.some(row => row.sessionId === previous) ? previous : rows.length === 1 ? rows[0]!.sessionId : '')
      setLoading(false)
    }
    void read().catch(() => {
      if (live) { setLoadError('会话列表读取失败。'); setLoading(false) }
    })
    return () => { live = false }
  }, [reload, exclude])

  function back() {
    if (busy) return
    if (page === 'choose' || page === 'open' || page === 'copy') {
      dialog.current?.close()
      onClose()
    } else {
      pending.current?.release()
      pending.current = undefined
      setPage('choose')
      setError('')
    }
  }
  function finish(draft: PreparedDraft, retry = false) {
    draft.open(retry)
    pending.current = undefined
    onClose()
  }
  async function deliver(mode: DeliveryMode, create = false) {
    if (busy || changed || (!canAdd && !create) || (create && !workspaceId)) return
    setBusy(true)
    setError('')
    let draft: PreparedDraft | undefined
    let inserted = false
    try {
      const id = create ? await newDeliverySession(workspaceId!) : selected
      if (!active.current || !valid.current) return
      if (create) {
        if (id === exclude) throw new Error('宿主复用了当前空白会话，请直接使用「添加到当前会话」。')
        setQuery('')
        setLimit(20)
        select(id)
        setTargets(rows => [rows.find(row => row.sessionId === id) ?? {
          sessionId: id, title: '新会话', workspace: spaces.find(w => w.workspaceId === workspaceId)?.title ?? '',
          updatedAt: null, held: false, live: false, linked: false,
        }, ...rows.filter(row => row.sessionId !== id)])
      }
      const confirming = page === 'replace'
      draft = confirming ? pending.current : await prepareDelivery(id, create)
      if (!active.current || !valid.current || !draft) return
      draft.available(mode)
      if (mode === 'replace' && !confirming) {
        pending.current = draft
        setPage('replace')
        return
      }
      const fixed = await api.fixPageReference({ sessionId: id, ...target })
      if (!active.current || !valid.current) return
      const result = draft.insert(fixed, mode)
      if (mode === 'copy') {
        setCopy(fixed.serialized)
        setPage('copy')
        return
      }
      inserted = true
      pending.current = draft
      setPage('open')
      if (result === 'duplicate') setStatus('草稿中已有这份引用。')
      else {
        void Promise.resolve().then(() => onDelivered?.()).catch(() => undefined)
        finish(draft)
      }
    } catch (cause) {
      setError(cause instanceof ApiFailure && cause.code === 'network'
        ? '未能连接 DailyScreen。这次没有加入草稿，选择已保留，请重试。'
        : messageOf(cause))
      if (page === 'replace' && !inserted) {
        pending.current = undefined
        setPage('options')
      }
    } finally {
      if (draft && draft !== pending.current && !inserted) draft.release()
      if (active.current) setBusy(false)
    }
  }
  const pick = page === 'choose'
  const browsing = page === 'members'
  const shownMembers = browsing ? members.filter(s =>
    (s.name + s.securityId).toLowerCase().includes(memberQuery.trim().toLowerCase())) : []
  return <dialog className="ds-collab-dialog" aria-labelledby={group + '-title'} ref={dialog}
    data-compact={(!loading && pick && targets.length < 4 || !pick && !browsing) || undefined}
    onCancel={event => { event.preventDefault(); back() }}
    onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}>
    <header>
      <h2 id={group + '-title'}>{browsing ? '核对引用范围' : '添加到会话'}</h2>
      <button type="button" disabled={busy} aria-label="关闭" onClick={() => { dialog.current?.close(); onClose() }}>×</button>
    </header>
    <div className="ds-delivery-body">
      <div className="ds-delivery-summary">
        <div><strong>{source === 'candidate-list' && scope.kind === 'securities' ? '候选归类 · ' + members.length + ' 只' : target.label}</strong>
          {preview && scope.kind !== 'security' && <small>{preview}</small>}</div>
        {(pick || browsing) && <button type="button" disabled={busy} onClick={() => setPage(browsing ? 'choose' : 'members')}>
          {browsing ? '返回会话' : members.length > 1 ? '查看全部' : '查看详情'}</button>}
      </div>
      {(pick || browsing && members.length > 1) && <label className="ds-delivery-search">
        <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          <circle cx="8.5" cy="8.5" r="5.8"/><path d="m13 13 5 5"/></svg>
        <input ref={search} type="search" disabled={busy} value={pick ? query : memberQuery}
          placeholder={pick ? '搜索会话或工作区' : '搜索证券名称或代码'} aria-label={pick ? '搜索会话或工作区' : '搜索证券名称或代码'}
          onChange={e => { if (pick) { setQuery(e.target.value); setLimit(20); setError('') } else setMemberQuery(e.target.value) }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || !pick) return
            if (e.key === 'ArrowDown') { e.preventDefault(); dialog.current?.querySelector<HTMLInputElement>('input[type=radio]')?.focus() }
            if (e.key === 'Enter' && matches.length === 1) { e.preventDefault(); select(matches[0]!.sessionId) }
          }}/>
      </label>}
      {pick && <>
        <div className="ds-delivery-bar">
          <small>{query ? '找到 ' + matches.length + ' 个会话' : '最近会话'}</small>
          {spaces.length > 1 && <select aria-label="新会话工作区" disabled={busy} value={workspaceId}
            onChange={e => setWorkspace(e.target.value)}>{spaces.map(w => <option key={w.workspaceId} value={w.workspaceId}>{w.title}</option>)}</select>}
          {workspaceId && <button type="button" disabled={busy || loading || changed} onClick={() => void deliver('native', true)}
            aria-description="在所选工作区新建或复用空白会话，保留原草稿">＋ 新建会话并添加</button>}
        </div>
        <div className="ds-delivery-list" key={query} role="radiogroup" aria-label="目标会话">
          {loadError && <div role="alert">{loadError}<button type="button" disabled={busy} onClick={refresh}>重新读取</button></div>}
          {loading ? <p role="status">正在读取会话…</p> : !matches.length ? query
            ? <p>没有匹配的会话。<button type="button" onClick={() => { setQuery(''); search.current?.focus() }}>清空搜索</button></p>
            : !loadError && <p>{workspaceId ? '暂无可选会话，可在上方新建。' : '暂无会话，请先在 DSH 新建会话。'}</p>
            : visible.map(item => <label className="ds-collab-target" key={item.sessionId}>
              <input type="radio" name={group} disabled={busy} checked={selected === item.sessionId}
                onChange={() => { select(item.sessionId); setError('') }} onKeyDown={e => {
                  if (e.key === 'Enter' && canAdd) { e.preventDefault(); void deliver('native') }
                }}/>
              <span><strong>{item.title}</strong>
                <small>{item.held ? '已挂起，需手动继续 · ' : item.live ? '运行中 · ' : ''}{item.workspace}</small></span>
              <small className="ds-delivery-time">{sessionTime(item.updatedAt)}
                {item.suffix && <span>#{item.suffix}</span>}</small>
            </label>)}
          {matches.length > limit && <button type="button" onClick={() => setLimit(limit + 20)}>显示更多会话</button>}
        </div>
      </>}
      {browsing && <div className="ds-delivery-list">
        <p>{source === 'observation-list' ? '固定本次成员，之后调整观察组不会改变这份名单。' : '仅供本次消息读取，不授予修改权限。'}</p>
        {conditions && <p>{conditions}</p>}
        {shownMembers.map(s =>
          <div key={s.securityId} className="ds-delivery-stock">{s.name} <small>{s.securityId}</small></div>)}
        {memberQuery && !shownMembers.length && <p>没有匹配的证券。</p>}
      </div>}
      {!pick && !browsing && <div className="ds-delivery-list" tabIndex={-1} data-step="">
        <p>{selectedTarget?.title} · {selectedTarget?.workspace}{selectedTarget?.suffix && ' #' + selectedTarget.suffix}</p>
        {page === 'options' && <>
          <p>兼容模式会在草稿中显示文字标签。请仅在所选会话使用。</p>
          <button type="button" disabled={busy} onClick={() => void deliver('append')}>追加文字引用</button>
          <button type="button" disabled={busy} onClick={() => void deliver('copy')}>手动复制引用</button>
          <button type="button" disabled={busy} onClick={() => void deliver('replace')}>替换原草稿…</button>
        </>}
        {page === 'replace' && <p role="alert">{pending.current?.replacement}</p>}
        {page === 'copy' && <><p>仅粘贴到上面的会话。当前尚未添加。</p><textarea readOnly value={copy}
          aria-label="引用正文" onFocus={e => e.currentTarget.select()}/></>}
        {status && <p role="status">{status}</p>}
      </div>}
    </div>
    {(error || changed) && <div role="alert" className="ds-delivery-error">{changed ? '引用范围已变化，请返回重新核对。' : error}
      {pick && <button type="button" disabled={busy} onClick={() => { setError(''); refresh() }}>重新读取</button>}</div>}
    <footer>
      {pick && <div><small>保留原草稿，添加后由你发送。</small>
        <button type="button" disabled={!canAdd} onClick={() => { setPage('options'); setError('') }}>更多操作</button></div>}
      <button type="button" disabled={busy} onClick={back}>{pick ? '取消' : page === 'open' || page === 'copy' ? '关闭' : '返回'}</button>
      {pick && <button type="button" className="ds-delivery-primary" disabled={!canAdd || loading} onClick={() => void deliver('native')}>
        {busy ? '正在添加…' : error ? '重试添加' : '添加并打开'}</button>}
      {page === 'replace' && <button type="button" className="ds-delivery-primary" disabled={busy || changed}
        onClick={() => void deliver('replace')}>确认替换并打开</button>}
      {page === 'copy' && <button type="button" className="ds-delivery-primary" onClick={async () => {
        try { await navigator.clipboard.writeText(copy); setStatus('已复制，请在目标会话粘贴。') }
        catch { setError('请选中上方文字手动复制。') }
      }}>复制引用</button>}
      {page === 'open' && <button type="button" className="ds-delivery-primary" onClick={() => {
        try { finish(pending.current!, true) } catch (cause) { setError(messageOf(cause)) }
      }}>{status ? '打开会话' : '重试打开'}</button>}
    </footer>
  </dialog>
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
    setNotice(`人工动作已按最新事实提交；`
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
      setNotice('已选择「放弃我这次修改，让 AI 继续」：这次人工请求已撤销，Agent 按原任务继续。')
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
      setNotice(`人工动作已按最新事实提交；`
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
            <span style={badge('rule')}>已选择：放弃我这次修改，让 AI 继续</span>
            <span style={note}>这次人工请求已撤销；Agent 按原任务继续，已提交的事实不回滚。</span>
          </div>
        )
      }
      if (state.stage === 'awaiting' || state.stage === 'committing') {
        const related = inflight.filter((write) => write.objectKind === conflict.objectKind && write.objectId === conflict.objectId)
        return (
          <div style={stack}>
            <span style={badge('warn')}>已选择：暂停 AI，核对后提交我的修改</span>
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
                放弃我这次修改，让 AI 继续
              </button>
              <button type="button" style={button(false, true)} disabled={busy !== null}
                onClick={() => void choose(conflict, 'human')}>
                暂停 AI，核对后提交我的修改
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
            放弃我这次修改，让 AI 继续
          </button>
          <button type="button" style={button(false, true)} disabled={busy !== null}
            onClick={() => void choose(conflict, 'human')}>
            暂停 AI，核对后提交我的修改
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
          <span style={note}>会话挂起与继续 · 处理写入冲突</span>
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
                <span style={badge(sessions.length === 0 ? 'idle' : 'subject')}>{sessions.length} 个</span>
              </div>
              {openAvailable ? null : <span style={note}>宿主会话导航不可用，面板内不能自动打开会话。</span>}
              {sessions.length === 0 ? (
                <span style={note}>
                  还没有已关联的会话。先在个股详情或候选/观察列表里点「添加到会话」，再回到原生会话发送。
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
                      <span style={note}>开始 {formatTime(write.startedAt)}</span>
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
                          <span style={note}>{formatTime(conflict.createdAt)}</span>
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
                      <span style={note}>{formatTime(item.at)}</span>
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
                      <span style={note}>{formatTime(item.at)}</span>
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

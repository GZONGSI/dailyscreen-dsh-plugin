/**
 * 共用个股证据：来源、每日入选与处理记录（候选卡与观察详情共用）。
 *
 * 证据分页只影响详情里的记录列表，不改变工作台已保存的浏览位置。
 * @module client/security-detail
 */

import * as React from 'react'

import type { CandidateDetail, ImportStatus, ObservationGroup } from '../contracts/api.ts'
import type { PageReferenceSource, ScopeFilters } from '../contracts/collaboration.ts'
import type { GroupStarState } from '../contracts/monitoring.ts'
import { fetchCandidate, setObservationStar } from './api.ts'
import { rejected } from './commands.ts'
import { messageOf } from './error.ts'
import { candidateActionLabel, candidateStateLabel, candidateStateName, candidateStateTone, kindLabel, statusStyle } from './labels.ts'
import { MarketChart } from './market-chart.tsx'
import { NoteSection } from './notes.tsx'
import { GroupPickerDialog, MAX_STAR_REASON } from './observation-actions.tsx'
import { AttachReferenceButton } from './reference.tsx'
import { quoteChange, quotePrice, quoteTitle, quoteTone } from './quote.ts'
import { badge, button, card, cardHeader, cardTitle, color, list, mono, note, row, stack, table, td, th } from './theme.ts'

export function formatTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', { hour12: false })
}

export function historyActor(actorId: string): string {
  switch (actorId) {
    case 'import':
      return '导入'
    case 'web-panel':
    case '':
      return '工作台'
    default:
      return actorId
  }
}

interface SecurityDetailProps {
  label: string
  candidate: CandidateDetail
  busy: boolean
  /** 队列行已有的最新收盘价；共享 Core 尚未升级到返回详情行情时作为回退。 */
  quote?: Pick<CandidateDetail, 'close' | 'changePct' | 'quoteTradeDate'> | null
  back?: { label: string; onClick: () => void }
  onExpand?: () => void
  context?: React.ReactNode
  actions: React.ReactNode
  onReload: () => void | Promise<void>
  /** 附上原生引用的来源页面与已应用条件；缺省按个股详情处理。 */
  reference?: {
    source: PageReferenceSource
    filters?: ScopeFilters | null
    groupId?: string | null
  }
  /** 从这只证券进入周期复盘（预填证券筛选并切到监控页）；缺省时不显示入口。 */
  onOpenMonitoringReview?: (input: { securityId: string }) => void
}

export function SecurityDetail({ label, candidate, busy, quote: quoteFallback, back, onExpand, context, actions, onReload, reference, onOpenMonitoringReview }: SecurityDetailProps): React.ReactElement {
  const dialog = React.useRef<HTMLDialogElement>(null)
  const titleId = React.useId()
  const notes = candidate.notes ?? []
  const groups = candidate.groups ?? []
  // 详情自己带行情时优先用它；旧 Core 的详情还不返回行情时用队列行的事实补上。
  const quote = candidate.close === null || candidate.close === undefined
    ? quoteFallback ?? null
    : { close: candidate.close, changePct: candidate.changePct, quoteTradeDate: candidate.quoteTradeDate }

  return (
    <section className="ds-security-detail" style={card} aria-label={label}>
      <header className="ds-security-heading">
        <div className="ds-security-crumbs">
          {back === undefined ? null : (
            <button type="button" className="ds-detail-link ds-security-back" onClick={back.onClick}>
              <span aria-hidden="true">‹</span> {back.label}
            </button>
          )}
          <span className="ds-security-context">{context}</span>
          <span style={{ flex: 1 }} />
          <span style={badge(candidateStateTone(candidate.state))}>{candidateStateLabel(candidate.state, candidate.viewedAt)}</span>
        </div>
        <div className="ds-security-identity">
          <h3>{candidate.name}</h3>
          <span style={mono}>{candidate.code}</span>
          <span style={badge('idle')}>{candidate.exchange === 'SH' ? '沪市' : candidate.exchange === 'SZ' ? '深市' : candidate.exchange === 'BJ' ? '北交所' : candidate.exchange}</span>
          {groups.map((group) => <span key={group.groupId} style={{ ...badge('idle'), whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{group.name}</span>)}
          <span className="ds-security-quote" title={quoteTitle(quote?.quoteTradeDate)}>
            {quote === null || quote.close === null || quote.close === undefined ? (
              <span className="ds-security-no-quote">行情未取得</span>
            ) : (
              <>
                <strong>{quotePrice(quote.close)}</strong>
                <span className="ds-security-change" data-tone={quoteTone(quote.changePct) ?? undefined}>
                  {quoteChange(quote.changePct)}
                </span>
                <small>截至 {quote.quoteTradeDate ?? '日期未知'}</small>
              </>
            )}
          </span>
        </div>
        <div className="ds-security-links">
          <AttachReferenceButton
            securityId={candidate.securityId}
            code={candidate.code}
            name={candidate.name}
            source={reference?.source ?? 'security-detail'}
            filters={reference?.filters ?? null}
            groupId={reference?.groupId ?? null}
            hideUnavailable
          />
          {onExpand === undefined ? null : <button type="button" className="ds-detail-link" onClick={onExpand}>展开详情</button>}
          <button type="button" className="ds-detail-link" aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}>
            来源与记录（{candidate.sourceCount}）
          </button>
          {onOpenMonitoringReview === undefined ? null : (
            <button type="button" className="ds-detail-link" disabled={busy}
              title="按这只证券进入周期复盘：预填证券筛选并切到监控页的复盘子页"
              onClick={() => onOpenMonitoringReview({ securityId: candidate.securityId })}>
              周期复盘
            </button>
          )}
        </div>
      </header>
      <div className="ds-security-main">
        {groups.length === 0 ? null : <GroupStarSection candidate={candidate} busy={busy} flat onChanged={onReload} />}
        <MarketChart key={candidate.securityId} securityId={candidate.securityId} name={candidate.name} code={candidate.code} />
        <NoteSection
          securityId={candidate.securityId}
          name={candidate.name}
          code={candidate.code}
          notes={notes}
          noteTotal={candidate.noteTotal ?? notes.length}
          notesLimit={candidate.notesLimit ?? 20}
          disabled={busy}
          onChanged={onReload}
        />
      </div>
      <footer className="ds-security-actions" style={{ ...row, background: color.surface }}>
        {actions}
      </footer>
      <dialog ref={dialog} aria-labelledby={titleId}
        style={{ width: 'min(620px, calc(100% - 32px))', boxSizing: 'border-box', maxHeight: '80vh', overflow: 'auto', border: `1px solid ${color.borderStrong}`, borderRadius: 10, color: color.text, background: color.surface }}>
        <div style={stack}>
          <div style={{ ...row, justifyContent: 'space-between' }}>
            <h3 id={titleId} style={{ margin: 0 }}>来源与处理记录</h3>
            <button type="button" style={button(false)} onClick={() => dialog.current?.close()}>关闭记录</button>
          </div>
          <SecurityEvidence key={`${candidate.candidateId}:${candidate.revision}:${candidate.sourceCount}`} candidate={candidate} />
        </div>
      </dialog>
    </section>
  )
}

export function SecurityEvidence({ candidate }: { candidate: CandidateDetail }): React.ReactElement {
  const [evidence, setEvidence] = React.useState<CandidateDetail | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const page = evidence ?? candidate
  const changePage = async (offset: number): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      setEvidence(await fetchCandidate(candidate.candidateId, offset))
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setLoading(false)
    }
  }
  return (
    <div style={stack}>
      <div style={{ overflowX: 'auto' }}>
        <div style={{ ...cardTitle, marginBottom: 4 }}>来源</div>
        <table style={table}>
          <thead>
            <tr>
              <th style={th}>批次</th>
              <th style={th}>类型</th>
              <th style={th}>导入日</th>
              <th style={th}>状态</th>
              <th style={th}>收到</th>
            </tr>
          </thead>
          <tbody>
            {page.sources.map((source) => {
              const style = statusStyle(source.status as ImportStatus)
              return (
                <tr key={source.batchId}>
                  <td style={td}>{source.name}</td>
                  <td style={td}>{kindLabel(source.kind)}</td>
                  <td style={td}>{source.importDate}</td>
                  <td style={td}>{style.label}</td>
                  <td style={td}>{formatTime(source.receivedAt)}</td>
                </tr>
              )
            })}
            {page.sources.length === 0 ? (
              <tr>
                <td style={td} colSpan={5}>
                  <span style={note}>还没有来源记录。</span>
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      <div>
        <div style={{ ...cardTitle, marginBottom: 4 }}>入选日期</div>
        <div style={note}>首次 {candidate.firstSelectedOn ?? '—'} · 最近 {candidate.lastSelectedOn ?? '—'}</div>
        <div style={row}>
          {page.selections.map((selection) => (
            <span key={`${selection.importDate}-${selection.batchId}`} style={{ ...note, border: `1px solid ${color.border}`, borderRadius: 999, padding: '0 8px' }} title={selection.batchId}>
              {selection.importDate}
            </span>
          ))}
          {page.selections.length === 0 ? <span style={note}>本页没有每日入选记录。</span> : null}
        </div>
      </div>

      <div style={{ overflowX: 'auto' }}>
        <div style={{ ...cardTitle, marginBottom: 4 }}>处理记录</div>
        <table style={table}>
          <thead>
            <tr>
              <th style={th}>时间</th>
              <th style={th}>动作</th>
              <th style={th}>状态变化</th>
              <th style={th}>操作者</th>
            </tr>
          </thead>
          <tbody>
            {page.history.map((entry, index) => (
              <tr key={`${entry.actedAt}-${index}`}>
                <td style={td}>{formatTime(entry.actedAt)}</td>
                <td style={td}>{candidateActionLabel(entry.action)}</td>
                <td style={td}>
                  {candidateStateName(entry.fromState)} → {candidateStateName(entry.toState)}
                </td>
                <td style={td}>{historyActor(entry.actorId)}</td>
              </tr>
            ))}
            {page.history.length === 0 ? (
              <tr>
                <td style={td} colSpan={4}>
                  <span style={note}>还没有人工处理记录。</span>
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      {page.evidenceOffset > 0 || page.moreEvidence ? (
        <div style={row}>
          <button type="button" style={button(false)} disabled={loading || page.evidenceOffset === 0}
            onClick={() => void changePage(page.evidenceOffset - page.evidenceLimit)}>记录上一页</button>
          <button type="button" style={button(false)} disabled={loading || !page.moreEvidence}
            onClick={() => void changePage(page.evidenceOffset + page.evidenceLimit)}>记录下一页</button>
        </div>
      ) : null}
      {error === null ? null : <span role="alert" style={note}>{error}</span>}
    </div>
  )
}

// --- 组内星标（工单 03，ADR 0005） ---------------------------------------

/**
 * 把 `CandidateDetail.groups` 里的组星标字段归一成完整的展示值。
 * 老数据没有星标字段时按「未加星、无理由」处理，不把缺失当错误。
 */
export function normalizeGroupStars(groups: readonly ObservationGroup[]): GroupStarState[] {
  return groups.map((group) => {
    const candidate = group as ObservationGroup & Partial<GroupStarState>
    return {
      ...group,
      starred: candidate.starred === true,
      reason: candidate.reason ?? null,
    }
  })
}

interface PendingStar {
  requestId: string
  groupId: string
  starred: boolean
  reason: string | null
}

export interface GroupStarSectionProps {
  candidate: CandidateDetail
  busy?: boolean
  /** 未入组时是否给出「加入观察组并加星」入口；监控临时详情里只读，不开新关系。 */
  allowJoin?: boolean
  /** 观察详情使用单一目标组；null 表示由用户选择。 */
  focusGroupId?: string | null
  /** 嵌在个股详情卡里时用分隔线代替第二层卡片，避免卡中卡。 */
  flat?: boolean
  /** 星标成功后的业务事实回读；由调用方重新读取候选/详情。 */
  onChanged: () => void | Promise<void>
}

/**
 * 个股详情里的组内星标区：逐组显示星标与理由，可直接加星/取消或编辑理由。
 *
 * 星标只挂在已存在的观察关系上；未入组时只能先「加入观察组并加星」，不伪造关系。
 * `expectedRevision` 用当前读到的组版本，组已变化时提示重新读取。
 */
export function GroupStarSection(props: GroupStarSectionProps): React.ReactElement {
  const groups = normalizeGroupStars(props.candidate.groups ?? [])
  const [joinOpen, setJoinOpen] = React.useState(false)
  const [editing, setEditing] = React.useState<{ groupId: string; reason: string } | null>(null)
  const [pending, setPending] = React.useState<PendingStar | null>(null)
  const [busyGroup, setBusyGroup] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [target, setTarget] = React.useState<string | null>(null)
  const disabled = props.busy === true
  const focused = props.focusGroupId !== undefined
  const currentGroup = groups.find((group) => group.groupId === (target ?? props.focusGroupId))

  React.useEffect(() => {
    setTarget(null)
    setEditing(null)
  }, [props.focusGroupId])

  const submit = async (group: GroupStarState, starred: boolean, reason: string | null, retry = false): Promise<void> => {
    if (busyGroup !== null || disabled || (pending !== null && !retry)) return
    const operation: PendingStar = retry && pending !== null
      ? pending
      : {
          requestId: crypto.randomUUID(),
          groupId: group.groupId,
          starred,
          reason: starred ? reason : null,
        }
    setBusyGroup(group.groupId)
    setError(null)
    try {
      await setObservationStar(operation.requestId, {
        groupId: group.groupId,
        securityId: props.candidate.securityId,
        starred: operation.starred,
        reason: operation.reason,
        expectedRevision: group.revision,
      })
      setPending(null)
      setEditing(null)
      await props.onChanged()
    } catch (cause) {
      if (rejected(cause)) {
        setPending(null)
        setError(messageOf(cause))
        // 组版本已推进或关系已变化：重读后由用户按新事实再操作，不自动重发。
        await props.onChanged()
      } else {
        setPending(operation)
        setError('没有拿到星标的确定结果；可用原请求核对，不会重复写入。')
      }
    } finally {
      setBusyGroup(null)
    }
  }

  return (
    <section className="ds-star-section" data-flat={props.flat === true ? '' : undefined}
      style={props.flat === true
        ? { ...card, border: 0, borderTop: `1px solid ${color.border}`, borderRadius: 0, padding: '10px 0 0', gap: 6, background: 'transparent' }
        : { ...card, gap: 8 }}
      aria-label="组内星标">
      <div style={cardHeader}>
        <span style={props.flat === true ? { ...cardTitle, fontSize: 13, fontWeight: 650, color: color.muted } : cardTitle}>组内星标</span>
        {groups.length === 0
          ? <span style={badge('idle')}>未加入观察组</span>
          : props.flat === true ? null : <span style={note}>星标按观察组分别生效。</span>}
        <span style={{ flex: 1 }} />
      </div>
      {groups.length === 0 ? (
        <>
          <span style={note}>星标只属于某个观察组。加入观察组时可同时加星，也可以先加入、稍后再设置理由。</span>
          <div style={row}>
            {props.allowJoin === false ? (
              <span style={note}>这只证券尚未加入观察组。</span>
            ) : (
              <button type="button" style={button(true)} disabled={disabled} onClick={() => setJoinOpen(true)}>
                加入观察组并加星
              </button>
            )}
          </div>
        </>
      ) : (
        <>
        {focused ? (
          <select aria-label="星标所属观察组" value={currentGroup?.groupId ?? ''}
            disabled={disabled || busyGroup !== null || pending !== null}
            onChange={(event) => {
              setTarget(event.currentTarget.value)
              setEditing(null)
            }}>
            <option value="" disabled>选择星标所属组</option>
            {groups.map((group) => <option key={group.groupId} value={group.groupId}>{group.name}</option>)}
          </select>
        ) : null}
        <ul style={list}>
          {(focused ? groups.filter((group) => group.groupId === currentGroup?.groupId) : groups).map((group) => {
            const rowBusy = busyGroup === group.groupId
            const isEditing = editing?.groupId === group.groupId
            const locked = disabled || busyGroup !== null || pending !== null
            return (
              <li key={group.groupId} style={{ ...stack, gap: 4, paddingBlock: 6, borderTop: `1px solid ${color.border}` }}>
                <div style={row}>
                  <strong>{group.name}</strong>
                  {group.isDefault ? <span style={note}>默认组</span> : null}
                  <span style={badge(group.starred ? 'ok' : 'idle')}>{group.starred ? '★ 已加星' : '未加星'}</span>
                  <span style={note}>{group.memberCount} 只</span>
                  <span style={{ flex: 1 }} />
                  {rowBusy ? <span style={note}>正在保存…</span> : group.starred ? (
                    <>
                      <button type="button" style={button(false)} disabled={locked}
                        onClick={() => void submit(group, false, null)}>
                        取消星标
                      </button>
                      <button type="button" style={button(focused)} disabled={locked}
                        onClick={() => setEditing({ groupId: group.groupId, reason: group.reason ?? '' })}>
                        {focused ? '改理由' : '编辑理由'}
                      </button>
                    </>
                  ) : (
                    <>
                      <button type="button" style={button(props.flat === true ? false : true)} disabled={locked}
                        onClick={() => {
                          if (focused) setEditing({ groupId: group.groupId, reason: '' })
                          else void submit(group, true, null)
                        }}>
                        加星
                      </button>
                      {focused ? null : props.flat === true ? (
                        <button type="button" className="ds-detail-link" disabled={locked}
                          onClick={() => setEditing({ groupId: group.groupId, reason: '' })}>
                          加星并写理由
                        </button>
                      ) : (
                        <button type="button" style={button(false)} disabled={locked}
                          onClick={() => setEditing({ groupId: group.groupId, reason: '' })}>
                          加星并写理由
                        </button>
                      )}
                    </>
                  )}
                </div>
                {isEditing ? (
                  <form style={row} onSubmit={(event) => {
                    event.preventDefault()
                    if (editing !== null) void submit(group, true, editing.reason)
                  }}>
                    <input
                      type="text"
                      aria-label={`${group.name} 的星标理由`}
                      placeholder="组内关注理由（可选）"
                      value={editing.reason}
                      maxLength={MAX_STAR_REASON}
                      disabled={locked}
                      onChange={(event) => setEditing({ groupId: group.groupId, reason: event.target.value })}
                      style={{ flex: 1, minWidth: 0, padding: '4px 6px', borderRadius: 6, border: `1px solid ${color.borderStrong}`, background: 'transparent', color: 'inherit' }}
                    />
                    <button type="submit" style={button(true)} disabled={locked}>
                      {group.starred ? '保存理由' : '加星并保存理由'}
                    </button>
                    <button type="button" style={button(false)} disabled={locked} onClick={() => {
                      setEditing(null)
                    }}>
                      取消
                    </button>
                  </form>
                ) : props.flat === true ? (
                  group.starred && group.reason !== null
                    ? <span style={{ ...note, overflowWrap: 'anywhere' }}>理由：{group.reason}</span>
                    : null
                ) : (
                  <span style={note}>
                    {group.starred
                      ? group.reason === null ? '没有填写理由。' : `理由：${group.reason}`
                      : '未加星；可加星或加入时写理由。'}
                  </span>
                )}
              </li>
            )
          })}
        </ul>
        </>
      )}
      {error === null ? null : <p style={{ ...note, color: color.error, margin: 0 }} role="alert">{error}</p>}
      {pending === null ? null : (
        <button type="button" style={button(false)} disabled={disabled || busyGroup !== null}
          onClick={() => {
            const group = groups.find((entry) => entry.groupId === pending.groupId)
            if (group === undefined) {
              setPending(null)
              setError('目标观察组已不在当前关系里，请重新读取后再设置星标。')
              return
            }
            void submit(group, pending.starred, pending.reason, true)
          }}>
          用原请求核对星标结果
        </button>
      )}
      {joinOpen ? (
        <GroupPickerDialog
          mode="observe"
          candidate={props.candidate}
          currentGroups={[]}
          initialStar
          disabled={disabled}
          onChanged={props.onChanged}
          onFeedback={(message, isError) => {
            if (isError === true) setError(message)
            else setError(null)
          }}
          onClose={() => setJoinOpen(false)}
        />
      ) : null}
    </section>
  )
}


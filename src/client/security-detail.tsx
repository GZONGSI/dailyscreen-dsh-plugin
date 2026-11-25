/**
 * 共用个股证据：来源、每日入选与处理记录（候选卡与观察详情共用）。
 *
 * 证据分页只影响详情里的记录列表，不改变工作台已保存的浏览位置。
 * @module client/security-detail
 */

import * as React from 'react'

import type { CandidateDetail, ImportStatus } from '../contracts/api.ts'
import type { PageReferenceSource, ScopeFilters } from '../contracts/collaboration.ts'
import { fetchCandidate } from './api.ts'
import { messageOf } from './error.ts'
import { candidateActionLabel, candidateStateLabel, candidateStateName, candidateStateTone, kindLabel, statusStyle } from './labels.ts'
import { MarketChart } from './market-chart.tsx'
import { MarketStats } from './market-stats.tsx'
import { NoteSection } from './notes.tsx'
import { AttachReferenceButton } from './reference.tsx'
import { badge, button, card, cardHeader, cardTitle, color, mono, note, row, stack, table, td, th } from './theme.ts'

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
}

export function SecurityDetail({ label, candidate, busy, back, onExpand, context, actions, onReload, reference }: SecurityDetailProps): React.ReactElement {
  const dialog = React.useRef<HTMLDialogElement>(null)
  const titleId = React.useId()
  const notes = candidate.notes ?? []
  const groups = candidate.groups ?? []

  return (
    <section className="ds-security-detail" style={card} aria-label={label}>
      {back === undefined ? null : (
        <div><button type="button" style={button(false)} onClick={back.onClick}>{back.label}</button></div>
      )}
      <header className="ds-security-heading">
        <div>
          <h3>{candidate.name}</h3>
          <div style={row}>
            <span style={mono}>{candidate.code}</span>
            <span style={badge('idle')}>{candidate.exchange === 'SH' ? '沪市' : candidate.exchange === 'SZ' ? '深市' : candidate.exchange === 'BJ' ? '北交所' : candidate.exchange}</span>
            {groups.map((group) => <span key={group.groupId} style={{ ...badge('idle'), whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{group.name}</span>)}
          </div>
        </div>
        <div className="ds-security-heading-tools">
          <AttachReferenceButton
            securityId={candidate.securityId}
            code={candidate.code}
            name={candidate.name}
            source={reference?.source ?? 'security-detail'}
            filters={reference?.filters ?? null}
            groupId={reference?.groupId ?? null}
          />
          {onExpand === undefined ? null : <button type="button" style={button(false)} onClick={onExpand}>展开详情</button>}
          <button type="button" style={button(false)} aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}>
            来源与处理记录（{candidate.sourceCount}）
          </button>
          <div style={{ ...cardHeader, justifyContent: 'flex-end' }}>
            {context}
            <span style={badge(candidateStateTone(candidate.state))}>{candidateStateLabel(candidate.state, candidate.viewedAt)}</span>
          </div>
        </div>
      </header>
      <MarketChart key={candidate.securityId} securityId={candidate.securityId} name={candidate.name} code={candidate.code} />
      <MarketStats securityId={candidate.securityId} />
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

function SecurityEvidence({ candidate }: { candidate: CandidateDetail }): React.ReactElement {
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

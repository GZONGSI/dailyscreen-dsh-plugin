/**
 * 当前候选卡：状态、观察关系、行情、笔记与队列导航。
 *
 * 决定按钮只提交业务动作；当前股票决定成功后由 Core 自动前进（Q35）。队尾按 Q25/Q26
 * 把「下一个」替换成「下一轮」或「继续处理」，完成后显示完成状态。回看上一轮时显示
 * 「返回当前轮」，不触发自动换轮（Q28）。外部只读查看不提供队列导航。
 * @module client/candidate-detail
 */

import * as React from 'react'

import type {
  CandidateDetail, CandidateRoundBrief, CandidateTail,
} from '../contracts/api.ts'
import type { PageReferenceSource, ScopeFilters } from '../contracts/collaboration.ts'
import {
  canClassify, candidateControlText, candidateControls, type CandidateRowAction,
} from './candidate-actions.ts'
import { StockDetailMenu } from './chart-settings.tsx'
import { DeliverToSessionButton, securityScope } from './collaboration.tsx'
import { fetchCandidate } from './api.ts'
import { candidateStateLabel, candidateStateTone, candidateViewedLabel } from './labels.ts'
import { MarketChart } from './market-chart.tsx'
import { NoteSection } from './notes.tsx'
import { GroupStarSection } from './observation-stars.tsx'
import { quoteChange, quotePrice, quoteTitle, quoteTone } from './quote.ts'
import { AttachReferenceButton } from './reference.tsx'
import { SecurityEvidence } from './security-evidence.tsx'
import { badge, button, card, color, mono, note, row, stack } from './theme.ts'

export interface CandidateDetailCardProps {
  candidate: CandidateDetail
  /** 队列行已有的最新收盘价；旧 Core 的详情不返回行情时作为回退。 */
  quote?: Pick<CandidateDetail, 'close' | 'changePct' | 'quoteTradeDate'> | null
  /** 所属轮次里的位置（从 1 开始）；外部只读查看或空队列为 null。 */
  position: number | null
  queueSize: number
  inFilter: boolean
  busy: boolean
  navigationBusy: boolean
  hasPrevious: boolean
  hasNext: boolean
  /** 队尾提示：完成、下一轮或继续处理（Q25/Q26）。 */
  tail?: CandidateTail | null
  onNextRound?: () => void
  onContinueRound?: () => void
  view?: 'current' | 'previous'
  previousRound?: CandidateRoundBrief | null
  currentRound?: CandidateRoundBrief | null
  onPreviousRound?: () => void
  onReturnCurrent?: () => void
  onAction: (action: CandidateRowAction) => void
  onReclassify: () => void
  onPrevious: () => void
  onNext: () => void
  onBack: () => void
  /** 观察关系或笔记变化后重新读取候选与队列。 */
  onReload: () => void | Promise<void>
  /** 交付时固定的列表条件（当前候选队列已应用的筛选）。 */
  deliverFilters?: ScopeFilters | null
  /** 交付登记成功后回读当前事实；不移动浏览位置。 */
  onDelivered?: () => void | Promise<void>
  /** 外部证券引用打开的只读详情：没有决定、导航或队列定位。 */
  preview?: boolean
  /** 从这只证券进入周期复盘；缺省不显示入口。 */
  onOpenMonitoringReview?: (input: { securityId: string }) => void
}

/** 当前候选卡。 */
export function CandidateDetailCard(props: CandidateDetailCardProps): React.ReactElement {
  const { candidate } = props
  const preview = props.preview === true
  const previous = props.view === 'previous'
  const disabled = props.busy || props.navigationBusy
  const tail = previous ? null : props.tail ?? null
  const nextLabel = tail?.kind === 'next-round' ? `下一轮（${tail.remaining}）`
    : tail?.kind === 'continue' ? `继续处理（${tail.remaining}）`
      : tail?.kind === 'done' ? '归类完成'
        : '下一个'
  const nextAction = tail?.kind === 'next-round' ? props.onNextRound
    : tail?.kind === 'continue' ? props.onContinueRound
      : tail?.kind === 'done' ? undefined
        : props.onNext
  return (
    <CandidateDetailLayout
      label={preview ? '证券详情（只读）' : previous ? '上一轮候选' : '当前候选'}
      candidate={candidate}
      quote={props.quote ?? null}
      busy={disabled}
      back={{ label: preview ? '关闭并返回' : '返回列表', onClick: props.onBack }}
      onReload={props.onReload}
      reference={{ source: 'candidate-list', filters: props.deliverFilters ?? null }}
      onOpenMonitoringReview={props.onOpenMonitoringReview}
      menu={<>
        <DeliverToSessionButton source="security-detail" scope={securityScope(candidate, props.deliverFilters ?? null)}
          disabled={disabled} onDelivered={props.onDelivered} />
        {canClassify(candidate) ? null : <button type="button" data-close-stock-menu style={button(false)}
          disabled={disabled} onClick={props.onReclassify}>重新归类</button>}
      </>}
      context={preview ? <>
        <span style={note}>外部引用只读打开；不改变队列位置、查看标记或归类进度。</span>
        {props.inFilter ? null : <span style={badge('idle')}>不在当前查找结果中</span>}
      </> : <>
        <span style={note}>
          {props.position === null
            ? previous ? '上一轮已无当前位置' : '当前队列没有定位'
            : `${previous ? '上一轮' : '队列'}第 ${props.position} / ${props.queueSize} 只`}
        </span>
        <span style={badge(candidate.viewed === true ? 'ok' : 'idle')}>{candidateViewedLabel(candidate.viewed)}</span>
        {props.inFilter ? null : <span style={badge('idle')}>不在当前查找结果中</span>}
      </>}
      actions={<>
        {preview ? null : candidateControls(candidate).map((action) => (
          <button key={action} type="button" style={button(action === 'observe' && candidate.observed !== true)}
            disabled={disabled} onClick={() => props.onAction(action)}>
            {candidateControlText(candidate, action)}
          </button>
        ))}
        {preview ? null : <>
          <span style={{ flex: 1 }} />
          {previous ? (
            <button type="button" style={button(true)} disabled={disabled} onClick={props.onReturnCurrent}>
              返回当前轮{props.currentRound === null || props.currentRound === undefined
                ? '' : `（还剩 ${props.currentRound.remaining}）`}
            </button>
          ) : null}
          {!previous && props.previousRound !== null && props.previousRound !== undefined ? (
            <button type="button" style={button(false)} disabled={disabled} onClick={props.onPreviousRound}>
              上一轮（{props.previousRound.total} 只）
            </button>
          ) : null}
          <button type="button" style={button(false)} disabled={!props.hasPrevious || props.navigationBusy} onClick={props.onPrevious}>
            上一个
          </button>
          <button type="button" style={button(tail?.kind !== 'done' && tail !== null)} disabled={nextAction === undefined || disabled}
            onClick={nextAction}>
            {nextLabel}
          </button>
        </>}
      </>}
    />
  )
}

interface CandidateDetailLayoutProps {
  label: string
  candidate: CandidateDetail
  busy: boolean
  /** 队列行已有的最新收盘价；共享 Core 尚未升级到返回详情行情时作为回退。 */
  quote?: Pick<CandidateDetail, 'close' | 'changePct' | 'quoteTradeDate'> | null
  back?: { label: string; onClick: () => void }
  context?: React.ReactNode
  actions: React.ReactNode
  menu?: React.ReactNode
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

function CandidateDetailLayout({ label, candidate, busy, quote: quoteFallback, back, context, actions, menu, onReload, reference, onOpenMonitoringReview }: CandidateDetailLayoutProps): React.ReactElement {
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
            <button type="button" className="ds-detail-link ds-security-back" aria-label={back.label} onClick={back.onClick}>
              <span aria-hidden="true">‹</span> {back.label}
            </button>
          )}
          <span className="ds-security-context">{context}</span>
          <span style={{ flex: 1 }} />
          <span style={badge(candidateStateTone(candidate.state))}>{candidateStateLabel(candidate.state)}</span>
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
        <div key={candidate.securityId} className="ds-security-links">
          <AttachReferenceButton
            securityId={candidate.securityId}
            code={candidate.code}
            name={candidate.name}
            source={reference?.source ?? 'security-detail'}
            filters={reference?.filters ?? null}
            groupId={reference?.groupId ?? null}
            hideUnavailable
          />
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
          {menu === undefined ? null : <StockDetailMenu>{menu}</StockDetailMenu>}
        </div>
      </header>
      <div className="ds-security-main">
        {groups.length === 0 ? null : <GroupStarSection key={candidate.securityId} security={candidate} busy={busy} flat onChanged={onReload} />}
        <MarketChart securityId={candidate.securityId} name={candidate.name} code={candidate.code}
          configurable={menu !== undefined} observationGroups={groups} />
        <NoteSection key={candidate.securityId}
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
      <dialog key={candidate.securityId} ref={dialog} aria-labelledby={titleId}
        style={{ width: 'min(620px, calc(100% - 32px))', boxSizing: 'border-box', maxHeight: '80vh', overflow: 'auto', border: `1px solid ${color.borderStrong}`, borderRadius: 12, color: color.text, background: color.surface }}>
        <div style={stack}>
          <div style={{ ...row, justifyContent: 'space-between' }}>
            <h3 id={titleId} style={{ margin: 0 }}>来源与处理记录</h3>
            <button type="button" style={button(false)} onClick={() => dialog.current?.close()}>关闭记录</button>
          </div>
          <SecurityEvidence key={`${candidate.candidateId}:${candidate.revision}:${candidate.sourceCount}`} initial={candidate}
            readPage={(offset) => fetchCandidate(candidate.candidateId, offset)} />
        </div>
      </dialog>
    </section>
  )
}

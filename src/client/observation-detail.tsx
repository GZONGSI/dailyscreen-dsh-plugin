/**
 * 证券详情卡片：共用个股证据、笔记和观察关系编辑。
 *
 * 详情以证券为身份，与候选卡共用导入记录和笔记。观察页与独立「证券详情」浮层
 * 共用这张卡：观察页提供返回列表与展开/恢复双栏，浮层只有关闭（由浮层标题栏提供）。两者都在
 * 标题栏直接提供「调整观察关系」（Spec Q15）。这里没有「重新归类」，也没有上一只/下一只或继续
 * 定位操作（Q15、Q36、Q47）。观察关系保存后由工作台回读成员与组计数。
 * @module client/observation-detail
 */

import { DetailIcon } from './icons.tsx'
import * as React from 'react'
import { GroupMark } from './group-colors.tsx'

import type { ObservationClosingQuote, ObservationGroup, ObservationSecurityDetail } from '../contracts/api.ts'
import type { ScopeFilters } from '../contracts/collaboration.ts'
import { DeliverToSessionButton, securityScope } from './collaboration.tsx'
import { StockDetailMenu } from './chart-settings.tsx'
import { candidateStateName } from './labels.ts'
import { MarketChart } from './market-chart.tsx'
import { NoteSection } from './notes.tsx'
import { ObservationGroupEditor } from './observation-actions.tsx'
import { ObservationClosingSummary } from './observation-quote.tsx'
import { AttachReferenceButton } from './reference.tsx'
import { GroupStarSection } from './observation-stars.tsx'
import { SecurityRecordsView } from './security-evidence.tsx'
import { badge, button, card, stack } from './theme.ts'

export interface SecurityDetailCardProps {
  signalDate?: string
  signalClassification?: string | null
  chartAside?: React.ReactNode
  candidate: ObservationSecurityDetail
  availableGroups?: ObservationGroup[]
  nearby?: readonly string[]
  listedQuote?: Partial<ObservationClosingQuote>
  busy: boolean
  groupId: string | null
  onBack?: () => void
  onExpand?: () => void
  onCollapse?: () => void
  onReload: () => void | Promise<void>
  onRefresh?: () => void | Promise<void>
  refreshing?: boolean
  onFeedback: (message: string, error?: boolean) => void
  /** 交付时固定的观察条件（当前组与排序）。 */
  deliverFilters?: ScopeFilters | null
  /** 交付登记成功后回读当前事实；不移动浏览位置。 */
  onDelivered?: () => void | Promise<void>
}

const PAGES = ['行情', '观察', '笔记', '导入记录'] as const

/** 观察页与独立证券详情共用的个股详情。 */
export function SecurityDetailCard(props: SecurityDetailCardProps): React.ReactElement {
  const { candidate } = props
  const [page, setPage] = React.useState(0)
  React.useLayoutEffect(() => setPage(0), [candidate.securityId])
  const tabs = React.useRef<HTMLDivElement>(null)
  const id = React.useId()
  const groups = candidate.groups ?? []
  const group = groups.find((item) => item.groupId === props.groupId)
  const monitoring = !!(props.signalDate || props.onRefresh)
  const groupNames = groups.map(item => item.name).join('、')
  const market = candidate.exchange === 'SH' ? '沪市' : candidate.exchange === 'SZ' ? '深市' : candidate.exchange === 'BJ' ? '北交所' : candidate.exchange
  const membership = group === undefined ? (groups.length === 0 ? '未加入观察组' : null)
    : group.name
  return (
    <section className="ds-observation-security" style={card} aria-label="证券详情">
      <header key={`heading:${candidate.securityId}`} className="ds-observation-security-heading">
        <div className="ds-observation-identity">
          <h3>{candidate.name || candidate.code}</h3>
          <div className="ds-observation-identity-meta">
            <span>{candidate.code} · {market}</span>
            {monitoring ? (
              <span className="ds-observation-membership" aria-live="polite"
                aria-description={groupNames ? '当前观察组 ' + groupNames : '未加入观察组'}>
                {groupNames ? '观察组 ' + groupNames : '未加入观察组'}
              </span>
            ) : membership === null ? null : (
              <span className="ds-observation-membership" style={badge('idle')} aria-description={membership}>{group && <GroupMark id={group.groupId} />}{membership}</span>
            )}
          </div>
          {monitoring && (
            <div className="ds-observation-identity-meta ds-board-current-state">
              {props.signalClassification && props.signalClassification !== candidate.state && (
                <span aria-description={props.signalDate}>判定日归类 {candidateStateName(props.signalClassification)} →</span>
              )}
              <span aria-description="候选归类与观察组归属分别记录">当前归类 <strong>{candidateStateName(candidate.state)}</strong></span>
            </div>
          )}
        </div>
        <ObservationClosingSummary quote={candidate.closingQuote === undefined ? props.listedQuote : candidate.closingQuote} />
        <div className="ds-observation-heading-actions">
          {props.onRefresh && <button type="button" className="ds-observation-header-control ds-detail-icon"
            aria-label="刷新证券详情" aria-description="重新读取当前归类、观察组和笔记" aria-busy={!!props.refreshing}
            disabled={props.busy || props.refreshing} onClick={() => void props.onRefresh?.()}><DetailIcon name="update" /></button>}
          {props.onBack === undefined ? null : <button className="ds-observation-header-control ds-detail-icon"
            type="button" aria-label="返回观察列表" aria-description="返回观察列表" onClick={props.onBack}><DetailIcon name="back" /></button>}
          {props.onExpand === undefined ? null : <button className="ds-observation-header-control ds-detail-icon" data-expand-observation
            type="button" aria-label="展开详情" aria-description="展开详情" onClick={props.onExpand}><DetailIcon name="expand" /></button>}
          {props.onCollapse === undefined ? null : <button className="ds-observation-header-control ds-detail-icon"
            type="button" aria-label="恢复双栏" aria-description="恢复双栏" onClick={props.onCollapse}><DetailIcon name="columns" /></button>}
          <ObservationGroupEditor candidate={candidate} availableGroups={props.availableGroups} disabled={props.busy}
            onChanged={props.onReload} onFeedback={props.onFeedback} />
          <StockDetailMenu>
            <AttachReferenceButton securityId={candidate.securityId} code={candidate.code} name={candidate.name}
              source="observation-list" filters={props.deliverFilters ?? null} hideUnavailable />
            <DeliverToSessionButton source="security-detail"
              scope={securityScope(candidate, props.deliverFilters ?? null)}
              disabled={props.busy} onDelivered={props.onDelivered} />
          </StockDetailMenu>
        </div>
      </header>
      <div ref={tabs} className="ds-observation-detail-tabs" role="tablist" aria-label="个股详情"
        onKeyDown={(event) => {
          const next = event.key === 'ArrowRight' ? (page + 1) % PAGES.length
            : event.key === 'ArrowLeft' ? (page + PAGES.length - 1) % PAGES.length
            : event.key === 'Home' ? 0 : event.key === 'End' ? PAGES.length - 1 : null
          if (next === null) return
          event.preventDefault()
          setPage(next)
          tabs.current?.querySelectorAll('button')[next]?.focus()
        }}>
        {PAGES.map((name, index) => <button type="button" role="tab" aria-label={name} key={name}
          id={`${id}-tab-${index}`} aria-controls={`${id}-panel-${index}`}
          aria-selected={page === index} tabIndex={page === index ? 0 : -1}
          onClick={() => setPage(index)}>{name}
          {index === 2 && !!candidate.noteTotal && <small>{candidate.noteTotal}</small>}
          {index === 3 && !!candidate.sourceCount && <small>{candidate.sourceCount}</small>}
        </button>)}
      </div>
      <section id={`${id}-panel-0`} role="tabpanel" aria-labelledby={`${id}-tab-0`} hidden={page !== 0}>
        <div className={props.chartAside ? 'ds-chart-with-aside' : undefined} style={props.chartAside ? undefined : stack}>
          {props.chartAside}
          <MarketChart securityId={candidate.securityId} name={candidate.name} code={candidate.code}
            signalDate={props.signalDate}
            nearby={page === 0 ? props.nearby : undefined} configurable observationGroups={props.groupId === null ? groups : groups.filter(group => group.groupId === props.groupId)}
            onUpdated={props.onReload} />
        </div>
      </section>
      <section key={candidate.securityId} id={`${id}-panel-1`} role="tabpanel" aria-labelledby={`${id}-tab-1`} hidden={page !== 1}>
        <div style={stack}>
          <GroupStarSection security={candidate} busy={props.busy} onChanged={props.onReload} />
          {page === 1 && <SecurityRecordsView key={candidate.securityId} stock={candidate} records="observation" />}
        </div>
      </section>
      <section id={`${id}-panel-2`} role="tabpanel" aria-labelledby={`${id}-tab-2`} hidden={page !== 2}>
        <NoteSection key={candidate.securityId} inline securityId={candidate.securityId} name={candidate.name} code={candidate.code}
          notes={candidate.notes ?? []} noteTotal={candidate.noteTotal ?? candidate.notes?.length ?? 0}
          notesLimit={candidate.notesLimit ?? 20} disabled={props.busy} onChanged={props.onReload} />
      </section>
      <section id={`${id}-panel-3`} role="tabpanel" aria-labelledby={`${id}-tab-3`} hidden={page !== 3}>
        {page === 3 && <SecurityRecordsView key={candidate.securityId + candidate.sourceCount} stock={candidate} records="imports" />}
      </section>
    </section>
  )
}

/**
 * 观察详情：共用个股证据、笔记与观察关系编辑；入口决定「去归类」或「重新归类」。
 *
 * 详情以证券为身份，与候选卡共用来源、处理记录和笔记；观察关系编辑不改变处理状态。
 * 临时查看（从观察列表打开、尚未写入观察游标）只读加载详情，显式「定位观察对象」
 * 才由工作台保存观察位置；「去归类」仍按这只证券打开候选队列，不改变观察位置。
 * @module client/observation-detail
 */

import * as React from 'react'

import type { ObservationClosingQuote, ObservationSecurityDetail } from '../contracts/api.ts'
import type { ScopeFilters } from '../contracts/collaboration.ts'
import { DeliverToSessionButton, securityScope } from './collaboration.tsx'
import { GearIcon } from './icons.tsx'
import { MarketChart } from './market-chart.tsx'
import { NoteSection } from './notes.tsx'
import { ObservationGroupEditor } from './observation-actions.tsx'
import { ObservationClosingSummary } from './observation-quote.tsx'
import { previewCopy } from './preview.ts'
import { AttachReferenceButton } from './reference.tsx'
import { GroupStarSection, normalizeGroupStars } from './observation-stars.tsx'
import { SecurityEvidence } from './security-evidence.tsx'
import { fetchObservationSecurity } from './api.ts'
import { badge, button, card, note, row, stack } from './theme.ts'

export interface ObservationDetailCardProps {
  candidate: ObservationSecurityDetail
  listedQuote?: Partial<ObservationClosingQuote>
  busy: boolean
  classifyBlocked: boolean
  inFilter: boolean
  groupId: string | null
  onBack?: () => void
  onExpand?: () => void
  onCollapse?: () => void
  onReload: () => void | Promise<void>
  onFeedback: (message: string, error?: boolean) => void
  /** 去归类/重新归类并切到候选工作区；由工作区完成命令与跳转。 */
  onClassify: () => void
  /** 交付时固定的观察条件（当前组与排序）。 */
  deliverFilters?: ScopeFilters | null
  /** 交付登记成功后回读当前事实；不移动浏览位置。 */
  onDelivered?: () => void | Promise<void>
  /**
   * 临时查看：由观察列表只读加载，尚未写入观察游标。显式「定位观察对象」
   * 由工作台提交 `observation.update`。
   */
  preview?: boolean
  /** 临时查看时显式定位：由工作台提交 `observation.update` 并收起临时详情。 */
  onLocate?: () => void
  /** 从这只观察证券进入周期复盘；缺省不显示入口。 */
  onOpenMonitoringReview?: (input: { securityId: string }) => void
}

const PAGES = ['行情', '观察与笔记', '来源与记录'] as const

/** 观察工作区的当前个股详情。 */
export function ObservationDetailCard(props: ObservationDetailCardProps): React.ReactElement {
  const { candidate } = props
  const [page, setPage] = React.useState(0)
  const tabs = React.useRef<HTMLDivElement>(null)
  const menu = React.useRef<HTMLDetailsElement>(null)
  const id = React.useId()
  const preview = props.preview === true
  const copy = previewCopy('observation')
  const pending = candidate.state === 'pending' || candidate.state === 'later'
  const groups = normalizeGroupStars(candidate.groups ?? [])
  const group = groups.find((item) => item.groupId === props.groupId)
  const market = candidate.exchange === 'SH' ? '沪市' : candidate.exchange === 'SZ' ? '深市' : candidate.exchange === 'BJ' ? '北交所' : candidate.exchange
  const membership = group === undefined ? (groups.length === 0 ? '未加入观察组' : null)
    : group.starred ? `${group.name} · 已加星` : group.name
  // <details> 本身不响应外部点击：在捕获阶段监听，点列表、图表或页签都顺手收起，
  // 不拦截那次点击本身的动作（选中另一只证券、切页签仍照常生效）。
  React.useEffect(() => {
    const element = menu.current
    if (element === null) return undefined
    const close = (event: PointerEvent): void => {
      if (!element.open) return
      const target = event.target
      if (target instanceof Node && element.contains(target)) return
      element.open = false
    }
    document.addEventListener('pointerdown', close, true)
    return () => document.removeEventListener('pointerdown', close, true)
  }, [])
  return (
    <section className="ds-observation-security" style={card} aria-label={preview ? '临时查看观察对象' : '观察详情'}>
      <header className="ds-observation-security-heading">
        <div className="ds-observation-identity">
          <h3>{candidate.name || candidate.code}</h3>
          <div className="ds-observation-identity-meta">
            <span>{candidate.code} · {market}</span>
            {membership === null ? null : (
              <span className="ds-observation-membership" style={badge(group?.starred ? 'ok' : 'idle')} title={membership}>{membership}</span>
            )}
          </div>
        </div>
        <ObservationClosingSummary quote={candidate.closingQuote === undefined ? props.listedQuote : candidate.closingQuote} />
        <div className="ds-observation-heading-actions">
          {props.onBack === undefined ? null : <button className="ds-observation-header-control" type="button" onClick={props.onBack}>{copy.backLabel}</button>}
          {props.onExpand === undefined ? null : <button className="ds-observation-header-control" data-expand-observation type="button" onClick={props.onExpand}>展开详情</button>}
          {props.onCollapse === undefined ? null : <button className="ds-observation-header-control" type="button" onClick={props.onCollapse}>恢复双栏</button>}
          <details ref={menu} className="ds-observation-detail-menu" onKeyDown={(event) => {
            if (event.key === 'Escape' && menu.current?.open) {
              menu.current.open = false
              menu.current.querySelector('summary')?.focus()
            }
          }}>
            <summary className="ds-observation-header-control" aria-label="股票操作" title="股票操作"><GearIcon size={17} /></summary>
            <div>
              <AttachReferenceButton securityId={candidate.securityId} code={candidate.code} name={candidate.name}
                source="observation-list" filters={props.deliverFilters ?? null} hideUnavailable />
              <DeliverToSessionButton source="security-detail"
                scope={securityScope(candidate, props.deliverFilters ?? null)}
                disabled={props.busy} onDelivered={props.onDelivered} />
              <button type="button" style={button(false)} disabled={props.busy || props.classifyBlocked}
                onClick={() => {
                  if (menu.current !== null) menu.current.open = false
                  props.onClassify()
                }}>{pending ? '去归类' : '重新归类'}</button>
            </div>
          </details>
        </div>
      </header>
      {preview || !props.inFilter ? <div style={row}>
        {/* 临时查看说明只在悬停详情或键盘聚焦到它时出现：默认不占视线，但位置与可点性不变。 */}
        {preview ? (
          <div className="ds-preview-hint" style={row}>
            <span style={note}>{copy.note}</span>
            <button type="button" style={button(false)} disabled={props.busy} onClick={props.onLocate}>{copy.continueLabel}</button>
          </div>
        ) : null}
        {props.inFilter ? null : <span style={badge('idle')}>不在当前观察组</span>}
      </div> : null}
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
        {PAGES.map((name, index) => <button type="button" role="tab" key={name}
          id={`${id}-tab-${index}`} aria-controls={`${id}-panel-${index}`}
          aria-selected={page === index} tabIndex={page === index ? 0 : -1}
          onClick={() => setPage(index)}>{name}</button>)}
      </div>
      <section id={`${id}-panel-0`} role="tabpanel" aria-labelledby={`${id}-tab-0`} hidden={page !== 0}>
        <div style={stack}>
          <MarketChart key={candidate.securityId} securityId={candidate.securityId} name={candidate.name} code={candidate.code}
            onUpdated={props.onReload} />
        </div>
      </section>
      <section id={`${id}-panel-1`} role="tabpanel" aria-labelledby={`${id}-tab-1`} hidden={page !== 1}>
        <div style={stack}>
          <GroupStarSection key={candidate.securityId} security={candidate} busy={props.busy} focusGroupId={props.groupId} onChanged={props.onReload} />
          <div style={row}>
            <ObservationGroupEditor candidate={candidate} disabled={props.busy}
              onChanged={props.onReload} onFeedback={props.onFeedback} />
            {props.onOpenMonitoringReview === undefined ? null : (
              <button type="button" style={button(false)} disabled={props.busy}
                onClick={() => props.onOpenMonitoringReview?.({ securityId: candidate.securityId })}>周期复盘</button>
            )}
          </div>
          <NoteSection securityId={candidate.securityId} name={candidate.name} code={candidate.code}
            notes={candidate.notes ?? []} noteTotal={candidate.noteTotal ?? candidate.notes?.length ?? 0}
            notesLimit={candidate.notesLimit ?? 20} disabled={props.busy} onChanged={props.onReload} />
        </div>
      </section>
      <section id={`${id}-panel-2`} role="tabpanel" aria-labelledby={`${id}-tab-2`} hidden={page !== 2}>
        <SecurityEvidence key={`${candidate.candidateId}:${candidate.revision}:${candidate.sourceCount}`} initial={candidate}
          readPage={(offset) => fetchObservationSecurity(candidate.securityId, offset)} />
      </section>
    </section>
  )
}

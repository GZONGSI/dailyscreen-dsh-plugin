import * as React from 'react'
import { DailyBoards } from './daily-boards.tsx'
import { BusinessStats } from './business-stats.tsx'
import { ResearchWorkspace } from './research-workspace.tsx'
import { ToolbarPopup } from './toolbar-popup.tsx'
import { CandidateCalendar } from './candidate-calendar.tsx'
import { beijingDate } from './time.ts'

type PageId = 'daily' | 'business' | 'research'
type RangeMode = 'day' | 'week' | 'month' | 'custom'
export interface MonitoringWorkspaceProps {
  active: boolean
  /** Agent 写入、行情发布或协作回执后递增；只回读业务事实，不推进浏览位置。 */
  factsToken?: number
  /** 打开独立「证券详情」（Q47）：参数是证券身份，不切换页签或业务位置。 */
  onOpenSecurityDetail?: (securityId: string) => void
  /** 工作台其它区域的忙碌状态；只用于禁用会写业务事实的入口。 */
  busy?: boolean
}
function shiftDate(value: string, days: number): string {
  const date = new Date(`${value}T00:00:00Z`)
  if (Number.isNaN(date.getTime())) return value
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

function weekRange(anchor: string): { start: string; end: string } {
  const date = new Date(`${anchor}T00:00:00Z`)
  if (Number.isNaN(date.getTime())) return { start: anchor, end: anchor }
  const start = shiftDate(anchor, -((date.getUTCDay() + 6) % 7))
  return { start, end: shiftDate(start, 6) }
}

function monthRange(anchor: string): { start: string; end: string } {
  const first = `${anchor.slice(0, 7)}-01`
  const date = new Date(`${first}T00:00:00Z`)
  if (Number.isNaN(date.getTime())) return { start: anchor, end: anchor }
  date.setUTCMonth(date.getUTCMonth() + 1, 0)
  return { start: first, end: date.toISOString().slice(0, 10) }
}

function rangeLabel(start: string, end: string): string {
  return start === end ? start : `${start} 至 ${end}`
}

export function MonitoringWorkspace(props: MonitoringWorkspaceProps) {
  const [page, setPage] = React.useState<PageId>('daily')
  const [anchor, setAnchor] = React.useState('')
  const [calendarOpen, setCalendarOpen] = React.useState(false)
  const [mode, setMode] = React.useState<RangeMode>('day')
  const [customStart, setCustomStart] = React.useState('')
  const [customEnd, setCustomEnd] = React.useState('')
  const effectiveAnchor = anchor || beijingDate()
  const range = mode === 'day'
    ? { start: effectiveAnchor, end: effectiveAnchor }
    : mode === 'week'
      ? weekRange(effectiveAnchor)
      : mode === 'month'
        ? monthRange(effectiveAnchor)
        : { start: customStart || effectiveAnchor, end: customEnd || effectiveAnchor }
  const chooseMode = (next: RangeMode): void => {
    if (next === 'custom' && (customStart === '' || customEnd === '')) {
      setCustomEnd(effectiveAnchor)
      setCustomStart(effectiveAnchor === '' ? '' : shiftDate(effectiveAnchor, -30))
    }
    setMode(next)
    setAnchor(next === 'custom' && customEnd ? customEnd : effectiveAnchor)
  }
  const researchAll = page === 'research' && !anchor && mode === 'day'
  const applyDates = (start: string | null, end: string | null) => {
    setCalendarOpen(false)
    setAnchor(end ?? start ?? '')
    setMode(end ? 'custom' : 'day')
    setCustomStart(end ? start ?? '' : '')
    setCustomEnd(end ?? '')
  }
  return (
    <div className="ds-monitor-page" role="region" aria-label="监控工作区" hidden={!props.active}>
      <header className="ds-monitor-head">
        <div className="ds-monitor-topbar">
          <nav className="ds-monitor-primary" aria-label="监控统计页面">
            {([
              ['daily', '规则榜单'],
              ['business', '业务统计'],
              ['research', '研究成果'],
            ] as Array<[PageId, string]>).map(([id, label]) => (
              <button key={id} type="button" aria-current={page === id ? 'page' : undefined}
                onClick={() => { setCalendarOpen(false); setPage(id) }}>{label}</button>
            ))}
          </nav>
          {page !== 'daily' && <div className="ds-monitor-range">
            <button type="button" className="ds-monitor-date" aria-label="选择统计日期"
              data-start={range.start} data-end={range.end} aria-expanded={calendarOpen} aria-haspopup="dialog"
              title={researchAll ? '全部日期' : rangeLabel(range.start, range.end)}
              onClick={() => setCalendarOpen(!calendarOpen)}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                <rect x="3" y="5" width="18" height="16" rx="3" /><path d="M7 3v5m10-5v5M3 11h18" />
              </svg>
              {researchAll ? '全部日期' : rangeLabel(range.start, range.end)}
            </button>
            {calendarOpen && props.active ? (
              <ToolbarPopup label="统计日期" calendar onClose={() => setCalendarOpen(false)}>
                <CandidateCalendar start={researchAll ? null : range.start} end={researchAll ? null : range.end}
                  latest={effectiveAnchor} rangeSupported
                  onApply={applyDates} />
              </ToolbarPopup>
            ) : null}
            <div className="ds-monitor-seg" role="group" aria-label="汇总周期">
              {(['day', 'week', 'month', 'custom'] as RangeMode[]).map((value) => (
                <button key={value} type="button" aria-pressed={mode === value} onClick={() => chooseMode(value)}
                  title={value === 'custom' ? '自定义日期范围' : undefined}>
                  {{ day: '日', week: '周', month: '月', custom: '自定义' }[value]}
                </button>
              ))}
            </div>
          </div>}
        </div>
      </header>
      <div hidden={page !== 'daily'}><DailyBoards {...props} active={props.active && page === 'daily'} /></div>
      <div hidden={page !== 'business'}>
        <BusinessStats active={props.active && page === 'business'} factsToken={props.factsToken ?? 0}
          range={range} {...(props.onOpenSecurityDetail ? {onOpenSecurityDetail:props.onOpenSecurityDetail} : {})} />
      </div>
      <div hidden={page !== 'research'}>
        <ResearchWorkspace range={researchAll ? null : range} active={props.active && page === 'research'} factsToken={props.factsToken ?? 0} />
      </div>
    </div>
  )
}

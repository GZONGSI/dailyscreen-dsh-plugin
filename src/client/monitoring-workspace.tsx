import * as React from 'react'
import type { Board } from './daily-model.ts'
import { CreationWorkspace } from './creation-workspace.tsx'
import { DailyBoards } from './daily-boards.tsx'
import { BusinessStats } from './business-stats.tsx'
import { ResearchWorkspace } from './research-workspace.tsx'
import { ToolbarPopup } from './toolbar-popup.tsx'
import { CandidateCalendar } from './candidate-calendar.tsx'
import { beijingDate } from './time.ts'
import { SignalSummary, type AlertItem } from './signal-summary.tsx'
import { GearIcon } from './icons.tsx'
import { monitorChoice, monitorPages, periods as recentPeriods, readMonitor, saveMonitor, type MonitorPreferences, type PageId } from './monitor-preferences.ts'
import { remember, saveSurfacePreference, subscribePreferences, type PreferenceSurface } from './preferences.ts'

function defaultPage(surface:PreferenceSurface):PageId {
  const id = monitorChoice('page',surface)
  return Object.hasOwn(monitorPages,id) ? id as PageId : 'daily'
}
type RangeMode = 'day' | 'week' | 'month' | 'custom' | number
type Selection = { anchor: string; mode: RangeMode; start?: string }
type Range = { start: string; end: string }
const periods = { day: '日', week: '周', month: '月', custom: '自定义' } as const
const naturalDefault: Selection = { anchor: '', mode: 'day' }

export interface MonitoringWorkspaceProps {
  notifications?: AlertItem[]
  onRead?: ()=>void
  surface: PreferenceSurface
  onSettings: (trigger: HTMLElement) => void
  narrow?: boolean
  onSecurityChanged?: () => void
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

function naturalRange({ anchor, mode, start }: Selection): Range {
  const end = anchor || beijingDate()
  if (mode === 'week') return weekRange(end)
  if (mode === 'month') return monthRange(end)
  return { start: mode === 'custom' && start ? start : end, end }
}

function adjacent(range: Range, mode: RangeMode, step: number): Selection {
  const edge = step < 0 ? range.start : range.end
  if (mode !== 'custom') return { anchor: shiftDate(edge, step), mode }
  const length = (Date.parse(range.end) - Date.parse(range.start)) / 86400000 + 1
  return { start: shiftDate(range.start, length * step), anchor: shiftDate(range.end, length * step), mode }
}

export function MonitoringWorkspace(props: MonitoringWorkspaceProps) {
  const { narrow, surface } = props
  const [options, setOptions] = React.useState(() => readMonitor(surface))
  React.useEffect(() => subscribePreferences(() => {
    const next = readMonitor(surface)
    setOptions(prev => {
      const value = remember('display') ? next :
        {...prev, order:next.order, customOrder:next.customOrder, hidden:next.hidden}
      return JSON.stringify(prev) === JSON.stringify(value) ? prev : value
    })
  }), [surface])
  const [page, setPage] = React.useState(() => defaultPage(surface))
  const boardDefault: Selection = { anchor: '', mode: options.period }
  const [dates, setDates] = React.useState<Record<PageId, Selection>>({
    daily: boardDefault, creation: naturalDefault, business: naturalDefault, research: naturalDefault,
  })
  const [view, setView] = React.useState(options.view)
  function rememberDisplay(patch: Partial<MonitorPreferences>) {
    setOptions(prev => ({ ...prev, ...patch }))
    if (remember('display')) {
      try { saveMonitor(surface, {...readMonitor(surface), ...patch}) } catch { /* 存储不可用时仍可浏览 */ }
    }
  }
  function switchView(next:number) {
    setView(next)
    rememberDisplay({view:next})
  }
  React.useEffect(() => setView(options.view), [options.view])
  React.useEffect(() => {
    setDates(prev => ({ ...prev, daily: { anchor: prev.daily.anchor, mode: options.period } }))
  }, [options.period])
  const [calendar, setCalendar] = React.useState<Pick<Board, 'latest' | 'dates' | 'publishedDates'>>({
    latest: null, dates: [], publishedDates: [],
  })
  const receiveCalendar = React.useCallback(({ latest, dates, publishedDates }: Board) => {
    setCalendar({ latest, dates, publishedDates })
  }, [])
  const [popup, setPopup] = React.useState<'date' | 'range' | null>(null)
  const daily = page === 'daily'
  const stats = daily && view === 2
  const selection = dates[page]
  const mode = daily && !stats ? 'day' : selection.mode
  const business = naturalRange(dates.business)
  const research = dates.research.anchor ? naturalRange(dates.research) : null
  const cutoff = dates.daily.anchor || calendar.latest || ''
  const days = calendar.dates
  const index = days.indexOf(cutoff)
  const period = dates.daily.mode
  // 规则统计只看截止交易日及以前。日历上的周、月不向后扩展到未来。
  const first = !cutoff ? '' : period === 'week' ? weekRange(cutoff).start
    : period === 'month' ? monthRange(cutoff).start
    : period === 'custom' ? dates.daily.start || cutoff : cutoff
  const start = typeof period === 'number' ? days[Math.max(0, index - period + 1)] || cutoff
    : days.find(day => day >= first && day <= cutoff) || cutoff
  const range = daily ? { start: stats ? start : cutoff, end: cutoff } : page === 'business' ? business : research
  const label = !range ? '全部日期' : !range.end ? '暂无交易日' : rangeLabel(range.start, range.end)
  const reset = daily ? '最新' : page === 'business' ? '今天' : '全部'
  const highlighted = daily
    ? !!cutoff && (cutoff !== calendar.latest || (stats && mode !== 'day' && mode !== boardDefault.mode))
    : page === 'business' ? mode !== 'day' || business.end !== beijingDate() : !!research
  function choose(value: Selection) {
    setDates(prev => ({ ...prev, [page]: value }))
    setPopup(null)
  }
  function chooseMode(next: RangeMode, anchor = selection.anchor) {
    if (daily && !stats && next === 'day') return
    if (next === 'custom') {
      setPopup('range')
      return
    }
    if (daily && !stats) switchView(2)
    if (daily && typeof next === 'number') rememberDisplay({period:next})
    choose({ anchor: daily ? anchor : anchor || beijingDate(), mode: next })
  }
  function quickActions(day: string) {
    // 沿用最新交易日时继续跟随后续收盘，手动选中的历史截止日才固定下来。
    const anchor = day && day !== range?.end ? day : selection.anchor
    return <>
      <button type="button" onClick={() => choose(daily ? boardDefault : naturalDefault)}>{reset}</button>
      <select aria-label="快捷区间" value="" onChange={e => {
        const value = e.target.value
        chooseMode(value === 'week' || value === 'month' ? value : Number(value), anchor)
      }}>
        <option value="" disabled>快捷区间</option>
        <option value="week">所在周</option>
        <option value="month">所在月</option>
        {daily && recentPeriods.map(n => <option key={n} value={n}>近 {n} 个交易日</option>)}
      </select>
    </>
  }
  function applyDates(from: string | null, to: string | null) {
    if (!from) return choose(daily ? boardDefault : naturalDefault)
    if (to) {
      if (daily) switchView(2)
      return choose({ anchor: to, mode: 'custom', start: from })
    }
    if (!daily || stats) return choose({ anchor: from, mode: 'day' })
    choose({ ...selection, anchor: from, start: selection.start && selection.start > from ? from : selection.start })
  }
  function step(by: number) {
    if (!range) return
    if (!daily) return choose(adjacent(range, mode, by))
    const next = days[index + by]
    if (!next) return
    const custom = selection.mode === 'custom' ? days[Math.max(0, days.indexOf(start) + by)] : undefined
    choose({ ...selection, anchor: next, start: custom })
  }
  return (
    <div className="ds-monitor-page" role="region" aria-label="监控工作区" hidden={!props.active}>
      <header className="ds-monitor-head">
        <div className="ds-monitor-topbar" data-compact={narrow || undefined}>
          <nav className="ds-monitor-primary" aria-label="监控统计页面">
            {(Object.entries(monitorPages) as Array<[PageId, string]>).map(([id, label]) => (
              <button key={id} type="button" aria-current={page === id ? 'page' : undefined}
                onClick={() => { setPopup(null); setPage(id); saveSurfacePreference('monitor-page', id, surface) }}>{label}</button>
            ))}
          </nav>
          {page !== 'creation' && <div className="ds-monitor-range">
            <div className="ds-monitor-steps">
              {!narrow && <button type="button" aria-label={daily ? '前一交易日' : '上一周期'}
                disabled={daily ? index <= 0 : !range} onClick={() => step(-1)}>‹</button>}
              <button type="button" className="ds-monitor-date" aria-label={daily ? '选择截止交易日' : '选择统计日期'}
                data-highlight={narrow && highlighted || undefined} aria-description={narrow ? label : undefined}
                data-start={range?.start} data-end={range?.end} aria-expanded={!!popup} aria-haspopup="dialog"
                disabled={daily && !cutoff} title={label} onClick={() => setPopup(popup ? null : 'date')}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                  <rect x="3" y="5" width="18" height="16" rx="3" /><path d="M7 3v5m10-5v5M3 11h18" />
                </svg>
                {!narrow && label}
              </button>
              {popup && props.active && (
                <ToolbarPopup label="统计日期" calendar onClose={() => setPopup(null)}>
                  <CandidateCalendar key={popup} start={range?.start || null} end={range?.end || null}
                    latest={daily ? calendar.latest ?? undefined : beijingDate()} rangeSupported
                    tradingDays={daily ? days : undefined} publishedDates={daily ? calendar.publishedDates : undefined}
                    quickActions={narrow ? quickActions : undefined} startInRange={popup === 'range'} onApply={applyDates} />
                </ToolbarPopup>
              )}
              {!narrow && <>
                <button type="button" aria-label={daily ? '后一交易日' : '下一周期'}
                  disabled={daily ? index < 0 || index >= days.length - 1 : !range} onClick={() => step(1)}>›</button>
                <button type="button" onClick={() => choose(daily ? boardDefault : naturalDefault)}>{reset}</button>
              </>}
            </div>
            {!narrow && <div className="ds-monitor-seg" role="group" aria-label="汇总周期">
              {(Object.keys(periods) as (keyof typeof periods)[]).map(value => (
                <button key={value} type="button" aria-pressed={mode === value} disabled={daily && !cutoff}
                  title={daily && !stats && value !== 'day' ? '查看区间统计' : undefined}
                  onClick={() => chooseMode(value)}>{periods[value]}</button>
              ))}
            </div>}
            {!narrow && stats && (
              <select aria-label="统计范围" title="按交易日选择最近区间" value={typeof mode === 'number' ? mode : ''}
                onChange={e => chooseMode(Number(e.target.value))}>
                <option value="" disabled>快捷区间</option>
                {recentPeriods.map(n => <option key={n} value={n}>近 {n} 日</option>)}
              </select>
            )}
          </div>}
          <button type="button" className="ds-monitor-settings" aria-label="统计监控设置" title="统计监控设置"
            onClick={e => { setPopup(null); props.onSettings(e.currentTarget) }}><GearIcon size={16} /></button>
        </div>
      </header>
      {props.notifications?.length && props.onRead ? <SignalSummary items={props.notifications} onRead={props.onRead}
        {...(props.onOpenSecurityDetail ? {onOpen:props.onOpenSecurityDetail}:{})}/> : null}
      <div hidden={page !== 'creation'}>
        <CreationWorkspace {...props} active={props.active && page === 'creation'} />
      </div>
      <div hidden={!daily}>
        <DailyBoards {...props} options={options} active={props.active && daily} day={dates.daily.anchor} view={view}
          setView={switchView} rememberDisplay={rememberDisplay} period={typeof period === 'number' ? period : 0} start={start}
          onCalendar={receiveCalendar} onLatest={() => choose(boardDefault)} />
      </div>
      <div hidden={page !== 'business'}>
        <BusinessStats active={props.active && page === 'business'} factsToken={props.factsToken ?? 0}
          range={business} {...(props.onOpenSecurityDetail ? {onOpenSecurityDetail:props.onOpenSecurityDetail} : {})} />
      </div>
      <div hidden={page !== 'research'}>
        <ResearchWorkspace range={research} active={props.active && page === 'research'} factsToken={props.factsToken ?? 0} />
      </div>
    </div>
  )
}

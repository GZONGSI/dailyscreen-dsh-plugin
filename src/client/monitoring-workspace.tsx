import * as React from 'react'
import type { Board } from './daily-model.ts'
import { originalHistory, type PerformanceOptions } from './performance-model.ts'
import type { TrackSource } from './tracking-model.ts'
import { TrackingWorkspace } from './tracking-workspace.tsx'
import { StudioLibrary } from './studio-workspace.tsx'
import { DailyBoards } from './daily-boards.tsx'
import { BUSINESS_DAYS, BusinessStats } from './business-stats.tsx'
import { ResearchWorkspace } from './research-workspace.tsx'
import { ToolbarPopup } from './toolbar-popup.tsx'
import { CandidateCalendar } from './candidate-calendar.tsx'
import { beijingDate } from './time.ts'
import { HubIcon } from './hub-icons.tsx'
import { HubNavigation } from './hub-navigation.tsx'
import {
  monitorChoice,
  periods as recentPeriods,
  readMonitor,
  saveMonitor,
  type MonitorPreferences,
  type PageId,
} from './monitor-preferences.ts'
import { remember, saveSurfacePreference, subscribePreferences, type PreferenceSurface } from './preferences.ts'
import {
  initialSection,
  parent,
  query,
  sections,
  type Catalog,
  type Hub,
  type DisplaySource,
  type Location,
  type Section,
} from './hub-model.ts'
import { SettingsDialog } from './today-settings.tsx'
import { TodayWorkspace } from './today-workspace.tsx'
import { PlanLibrary } from './hub-plans.tsx'
import { messageOf } from './error.ts'

type RangeMode = 'day' | 'week' | 'month' | 'custom' | number
type Selection = { anchor: string; mode: RangeMode; start?: string }
type ScrollPosition = { selector: string; top: number; left: number }
type Visit = { route: Location; date: Selection; view: number; scroll: ScrollPosition[] }
const scrollAreas = ['', '.ih-metric-directory', '.ih-samples', '.ih-details', '.db-quotes', '.db-wall', '.db-split aside', '.db-split article', '.bs-table', '.ps-periods']
type Range = { start: string; end: string }
const periods = { day: '日', week: '周', month: '月', custom: '自定义' } as const
const naturalDefault: Selection = { anchor: '', mode: 'day' }
const businessDefault: Selection = { anchor: '', mode: BUSINESS_DAYS }

export interface MonitoringWorkspaceProps {
  surface: PreferenceSurface
  trackRequest?: TrackSource
  onSettings: (trigger: HTMLElement) => void
  narrow?: boolean
  onSecurityChanged?: () => void
  active: boolean
  /** Agent 写入、行情发布或协作回执后递增；只回读业务事实，不推进浏览位置。 */
  factsToken?: number
  onBaseline?: (signature:string) => void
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
  if (typeof mode === 'number') return { start: shiftDate(end, 1 - mode), end }
  if (mode === 'week') return weekRange(end)
  if (mode === 'month') return monthRange(end)
  return { start: mode === 'custom' && start ? start : end, end }
}

function adjacent(range: Range, mode: RangeMode, step: number): Selection {
  if (typeof mode === 'number') return { anchor: shiftDate(range.end, step * mode), mode }
  const edge = step < 0 ? range.start : range.end
  if (mode !== 'custom') return { anchor: shiftDate(edge, step), mode }
  const length = (Date.parse(range.end) - Date.parse(range.start)) / 86400000 + 1
  return { start: shiftDate(range.start, length * step), anchor: shiftDate(range.end, length * step), mode }
}

export function MonitoringWorkspace(props: MonitoringWorkspaceProps) {
  const { surface } = props
  const [options, setOptions] = React.useState(() => readMonitor(surface))
  React.useEffect(
    () =>
      subscribePreferences(() => {
        const next = readMonitor(surface)
        setOptions((prev) => {
          const value = remember('display')
            ? next
            : { ...prev, limit: next.limit, order: next.order, customOrder: next.customOrder, hidden: next.hidden }
          return JSON.stringify(prev) === JSON.stringify(value) ? prev : value
        })
      }),
    [surface],
  )
  const [route, setRoute] = React.useState<Location>(() => ({
    section: initialSection(surface),
    planId: monitorChoice('board', surface),
  }))
  const [catalog, setCatalog] = React.useState<Catalog>()
  const [problem, setProblem] = React.useState('')
  const [displaySource, setDisplaySource] = React.useState<DisplaySource>()
  const [refresh, setRefresh] = React.useState(0)
  const reload = () => setRefresh((n) => n + 1)
  const [stack, setStack] = React.useState<Visit[]>([])
  const visits = React.useRef<Partial<Record<Section, { current: Visit; stack: Visit[] }>>>({})
  const lists = React.useRef<Partial<Record<Section, Visit>>>({})
  const [leaving, setLeaving] = React.useState<() => void>()
  const dirty = React.useRef(false)
  const root = React.useRef<HTMLDivElement>(null)
  const viewport = React.useRef<HTMLDivElement>(null)
  const [layout, setLayout] = React.useState<'rail' | 'drawer' | 'compact'>()
  const [folded, setFolded] = React.useState(false)
  const wide = layout === 'rail'
  const narrow = !layout || surface === 'session' ? props.narrow : layout === 'compact'
  React.useLayoutEffect(() => {
    const page = root.current
    if (!page || !props.active || typeof ResizeObserver === 'undefined') return
    // 主区用窗口决定是否常驻导航，避免宿主左栏动画中途再插入一列。
    // 分屏仍受实际容器宽度约束。日期栏按中枢空间判断，和全局搜索框独立。
    const observer = new ResizeObserver(([entry]) => {
      const width = entry?.contentRect.width ?? 0
      if (!width) return
      if (surface === 'session') {
        setLayout(width >= 1080 ? 'rail' : 'compact')
      } else {
        setLayout(width < 920 ? 'compact' : width >= 1040 && window.innerWidth >= 1360 ? 'rail' : 'drawer')
      }
    })
    observer.observe(page)
    return () => observer.disconnect()
  }, [props.active, surface])
  const previousScroll = React.useRef<ScrollPosition[]>([])
  React.useLayoutEffect(() => {
    const container = viewport.current
    let pending = previousScroll.current
    previousScroll.current = []
    if (!container || !pending.length) return
    // 名单和详情可能分批到达。只在恢复期间观察，用户开始滚动或操作后立即停止。
    const cancel = () => {
      observer.disconnect()
      resize.disconnect()
      container.removeEventListener('pointerdown', cancel)
      container.removeEventListener('wheel', cancel)
    }
    const restore = () => {
      pending = pending.filter(({ selector, top, left }) => {
        const el = selector ? container.querySelector<HTMLElement>(selector) : container
        if (!el || !el.clientHeight) return true
        el.scrollTop = top
        el.scrollLeft = left
        return el.scrollTop < top - 1 || el.scrollLeft < left - 1
      })
      if (!pending.length) cancel()
    }
    const observer = new MutationObserver(restore)
    const resize = new ResizeObserver(restore)
    observer.observe(container, { childList: true, subtree: true })
    if (container.firstElementChild) resize.observe(container.firstElementChild)
    container.addEventListener('pointerdown', cancel)
    container.addEventListener('wheel', cancel)
    restore()
    return cancel
  }, [route])
  const section = route.section
  const page = parent(section)
  const [drawer, setDrawer] = React.useState(false)
  const rail = wide && !folded
  const modeNav = wide ? (folded ? 'icons' : 'full') : 'drawer'
  const previous = stack.at(-1)?.route
  const [today, setToday] = React.useState<{ day: string; refresh: number; count: number }>()
  const last = React.useRef<Partial<Record<PageId, Section>>>({})
  const stats = section === 'performance'
  const daily = page === 'daily' || stats || section === 'review' || page === 'creation'
  const activeBoard = section === 'board' || stats
  const plan = catalog?.plans?.find((p) => p.id === route.planId) ?? catalog?.plans?.[0]
  const boardDefault: Selection = { anchor: '', mode: options.period }
  const [dates, setDates] = React.useState<Record<PageId, Selection>>({
    daily: boardDefault,
    creation: naturalDefault,
    business: businessDefault,
    research: naturalDefault,
  })
  const [view, setView] = React.useState(options.view)
  function rememberDisplay(patch: Partial<MonitorPreferences>) {
    setOptions((prev) => ({ ...prev, ...patch }))
    if (remember('display')) {
      try {
        saveMonitor(surface, { ...readMonitor(surface), ...patch })
      } catch {
        /* 存储不可用时仍可浏览 */
      }
    }
  }
  const boardReview = React.useRef<PerformanceOptions>({})
  function switchView(next: number, actual = false) {
    if (next === 2 && !stats) {
      const from = section === 'board' ? boardReview.current : {}
      const performance = actual ? originalHistory(from) : from
      go({ section: 'performance', planId: plan?.id, performance })
      // 返回保留看板判定日，下一次快捷入口沿用最近选择的交易日数。
      setDates((prior) => ({ ...prior, daily: { anchor: prior.daily.anchor, mode: options.period } }))
    }
    if (next !== 2 && stats) go({ section: 'board', planId: plan?.id })
    setView(next)
    if (next !== 2) rememberDisplay({ view: next })
  }
  React.useEffect(() => setView(options.view), [options.view])
  React.useEffect(() => {
    setDates((prev) => ({ ...prev, daily: { anchor: prev.daily.anchor, mode: options.period } }))
  }, [options.period])
  const [calendar, setCalendar] = React.useState<Pick<Board, 'latest' | 'dates' | 'publishedDates'>>({
    latest: null,
    dates: [],
    publishedDates: [],
  })
  const receiveCalendar = React.useCallback(({ latest, dates, publishedDates }: Board) => {
    setCalendar({ latest, dates, publishedDates })
  }, [])
  React.useEffect(() => {
    if (!props.active) return
    let ignore = false
    query<Catalog>('catalog')
      .then((value) => {
        if (ignore || !value.plans) return
        if(value.publishedSignature)props.onBaseline?.(value.publishedSignature)
        setCatalog(value)
        setCalendar((prev) => ({ ...prev, latest: value.latest, dates: value.dates }))
        setProblem('')
      })
      .catch((e) => {
        if (!ignore) setProblem(messageOf(e))
      })
    return () => {
      ignore = true
    }
  }, [props.active, props.factsToken, refresh])
  const [popup, setPopup] = React.useState<'date' | 'range' | null>(null)
  const selection = dates[daily ? 'daily' : page]
  const mode = daily && !stats ? 'day' : selection.mode
  const business = naturalRange(dates.business)
  const research = dates.research.anchor ? naturalRange(dates.research) : null
  const cutoff = dates.daily.anchor || calendar.latest || ''
  function guard(next: () => void) {
    if (dirty.current) setLeaving(() => next)
    else next()
  }
  function replace(next: Location, date?: string) {
    dirty.current = false
    setLeaving(undefined)
    setPopup(null)
    // 刚打开工作台时目录可能尚未返回。切换分区也保留已记住的方案身份。
    setRoute({ ...next, planId: next.planId || plan?.id || route.planId })
    if (date) setDates((old) => ({ ...old, daily: { ...old.daily, anchor: date } }))
    // 侧栏与方案库从复盘自身的区间开始。看板下钻、同期方案和显式返回各自带日期。
    else if (next.section === 'performance' && !stats && !next.performance) {
      const saved = visits.current.performance?.current.date
      setDates((old) => ({ ...old, daily: saved ?? boardDefault }))
    }
    if (next.section === 'board' && next.planId) saveSurfacePreference('monitor-board', next.planId, surface)
  }
  function snapshot(): Visit {
    const scroll: ScrollPosition[] = []
    for (const selector of scrollAreas) {
      const el = selector ? viewport.current?.querySelector<HTMLElement>(selector) : viewport.current
      if (el?.clientHeight && (el.scrollTop || el.scrollLeft)) {
        scroll.push({ selector, top: el.scrollTop, left: el.scrollLeft })
      }
    }
    return { route, date: dates.daily, view, scroll }
  }
  function rememberPage(current: Visit) {
    // 只保留本次工作台内的浏览状态。未保存的编辑和待确认的跟踪不能从侧栏重新进入。
    if (route.edit || route.source || route.track) return
    last.current[page] = section
    // 临时参数只跟随显式下钻与返回，侧栏再次进入时需要重新核对。
    const saved = (visit: Visit) => {
      const { route } = visit
      return route.performance?.adjust
        ? { ...visit, route: { ...route, performance: { ...route.performance, adjust: undefined } } }
        : visit
    }
    visits.current[section] = { current: saved(current), stack: stack.map(saved) }
    if (page === 'creation' && !route.detail) lists.current[section] = current
  }
  function restorePage(saved: Visit) {
    replace(saved.route)
    if (saved.route.section !== 'business' && saved.route.section !== 'research') {
      setDates((old) => ({ ...old, daily: saved.date }))
    }
    if (saved.route.section === 'board') setView(saved.view)
    previousScroll.current = saved.scroll
    viewport.current?.scrollTo?.(0, 0)
  }
  function go(next: Location, date?: string) {
    guard(() => {
      const current = snapshot()
      rememberPage(current)
      // 只为业务下钻和编辑保留来源，普通页面切换不产生返回入口。
      const review = next.section === 'performance' && section !== 'performance'
      const drill = review || (section === 'plans' && next.section === 'board') || next.edit || next.track || next.detail || next.batchId || next.securityId || next.evaluationId || next.filter
      // 普通名单返回时先核对发布指针。只有期间发布发生变化才需要固定旧份。
      if (review && section === 'board' && !route.evaluationId && next.performance?.originId) {
        current.route = { ...route, resumeId: next.performance.originId }
      }
      setStack(drill ? [...stack.slice(-19), { ...current, date: { ...dates.daily, anchor: cutoff } }] : [])
      replace(next, date)
      if (next.section === 'board' && view === 2) setView(1)
      viewport.current?.scrollTo?.(0, 0)
    })
  }
  function back() {
    guard(() => {
      const prev = stack.at(-1)
      if (!prev) return replace({ section })
      setStack(stack.slice(0, -1))
      restorePage(prev)
    })
  }
  function navigate(next: Section, restore = false) {
    const target = restore ? last.current[parent(next)] ?? next : next
    if (target === section && !route.edit && !route.source && !route.track) return
    guard(() => {
      rememberPage(snapshot())
      const saved = visits.current[target]
      setStack(saved?.stack ?? [])
      if (saved) return restorePage(saved.current)
      viewport.current?.scrollTo?.(0, 0)
      replace({ section: target })
    })
  }
  function selectObject(next: Location) {
    guard(() => {
      rememberPage(snapshot())
      setStack([])
      const list = !next.detail && parent(next.section) === 'creation' && lists.current[next.section]
      if (list) return restorePage(list)
      viewport.current?.scrollTo?.(0, 0)
      replace(next)
    })
  }
  const hub: Hub | undefined = catalog &&
    plan && {
      catalog,
      route,
      plan,
      go,
      back,
      origin: previous,
      showList: () => selectObject({ section }),
      showSettings: setDisplaySource,
      replace,
      reload,
      date: cutoff,
      refresh: refresh + (props.factsToken ?? 0),
      guard: (value) => {
        dirty.current = value
      },
      openStock: (id) => props.onOpenSecurityDetail?.(id),
    }
  const acceptedTrack = React.useRef<TrackSource | undefined>(undefined)
  React.useEffect(() => {
    const track = props.trackRequest
    if (!track || !catalog || !props.active || acceptedTrack.current === track) return
    acceptedTrack.current = track
    go({ section: 'tracking', track }, track.start ?? catalog.latest ?? undefined)
  }, [props.active, props.trackRequest, catalog])
  const days = calendar.dates
  const index = days.indexOf(cutoff)
  const period = dates.daily.mode
  // 规则统计只看截止交易日及以前。日历上的周、月不向后扩展到未来。
  const first = !cutoff
    ? ''
    : period === 'week'
      ? weekRange(cutoff).start
      : period === 'month'
        ? monthRange(cutoff).start
        : period === 'custom'
          ? dates.daily.start || cutoff
          : cutoff
  const start =
    typeof period === 'number'
      ? days[Math.max(0, index - period + 1)] || cutoff
      : days.find((day) => day >= first && day <= cutoff) || cutoff
  const range = daily ? { start: stats ? start : cutoff, end: cutoff } : page === 'business' ? business : research
  const label = !range ? '全部日期' : !range.end ? '暂无交易日' : rangeLabel(range.start, range.end)
  const reset = daily ? '最新' : page === 'business' ? `近 ${BUSINESS_DAYS} 日` : '全部'
  const defaultDates = daily ? boardDefault : page === 'business' ? businessDefault : naturalDefault
  const highlighted = daily
    ? !!cutoff && (cutoff !== calendar.latest || (stats && mode !== boardDefault.mode))
    : page === 'business'
      ? mode !== BUSINESS_DAYS || business.end !== beijingDate()
      : !!research
  function choose(value: Selection) {
    setDates((prev) => ({ ...prev, [daily ? 'daily' : page]: value }))
    // 区间选择可能同时进入方案表现，只重置留在原页面的单日定位。
    if (route.evaluationId || route.resumeId || (section === 'board' && route.version) || section === 'today') {
      setRoute((current) => current.section === section ? {
        ...current, evaluationId: undefined, resumeId: undefined, page: 0,
        ...(section === 'board' ? { version: undefined, slice: undefined, securityId: undefined } : {}),
      } : current)
    }
    setPopup(null)
  }
  function chooseMode(next: RangeMode, anchor = selection.anchor) {
    if (daily && !stats && next === 'day') return
    if (next === 'custom') {
      setPopup('range')
      return
    }
    if (daily && !stats) switchView(2)
    if (daily && typeof next === 'number') rememberDisplay({ period: next })
    choose({ anchor: daily ? anchor : anchor || beijingDate(), mode: next })
  }
  function quickActions(day: string) {
    // 沿用最新交易日时继续跟随后续收盘，手动选中的历史截止日才固定下来。
    const anchor = day && day !== range?.end ? day : selection.anchor
    return (
      <>
        <button type="button" onClick={() => choose(defaultDates)}>
          {reset}
        </button>
        <select
          aria-label="快捷区间"
          value=""
          onChange={(e) => {
            const value = e.target.value
            if (value === 'today') return choose(naturalDefault)
            chooseMode(value === 'week' || value === 'month' ? value : Number(value), anchor)
          }}
        >
          <option value="" disabled hidden>
            快捷区间
          </option>
          {!daily && page === 'business' && <option value="today">今天</option>}
          <option value="week">所在周</option>
          <option value="month">所在月</option>
          {daily &&
            recentPeriods.map((n) => (
              <option key={n} value={n}>
                近 {n} 个交易日
              </option>
            ))}
        </select>
      </>
    )
  }
  function applyDates(from: string | null, to: string | null) {
    if (!from) return choose(defaultDates)
    if (to) {
      if (daily && !stats && to === from) return choose({ ...selection, anchor: from })
      if (daily) switchView(2)
      return choose({ anchor: to, mode: 'custom', start: from })
    }
    if (!daily || stats) return choose({ anchor: from, mode: 'day' })
    choose({
      ...selection,
      anchor: from,
      start: selection.start && selection.start > from ? from : selection.start,
    })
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
    <div ref={root} className="ds-monitor-page" role="region" aria-label="投研中枢" hidden={!props.active}>
      {hub && props.active && displaySource && (
        <SettingsDialog key={hub.date} hub={hub} {...displaySource} close={() => setDisplaySource(undefined)} />
      )}
      <div className="ih-shell" data-rail={rail} data-mode={modeNav}>
        <HubNavigation hub={hub} page={page} section={section} options={options}
          today={today && today.day === cutoff && today.refresh === hub?.refresh ? today.count : undefined}
          mode={modeNav} drawer={props.active && !wide && drawer}
          toggle={() => wide ? setFolded(!folded) : setDrawer(!drawer)}
          navigate={navigate} select={selectObject} onSettings={props.onSettings}/>
        <div className="ih-main">
          <header className="ds-monitor-head">
            <div className="ds-monitor-topbar" data-compact={narrow || undefined}>
              {!wide && <button type="button" className="ih-drawer-trigger" aria-label="打开投研导航"
                aria-expanded={drawer} aria-haspopup="dialog" onClick={() => setDrawer(true)}>
                <HubIcon name="panel" size={18}/>
              </button>}
              <h2>{sections[section]}</h2>
              {narrow && (daily || page === 'business') && (
                <span className="ih-day">
                  {range && range.start !== range.end && range.start.slice(0, 4) === range.end.slice(0, 4)
                    ? rangeLabel(range.start, range.end.slice(5))
                    : label}
                </span>
              )}
              <div className="ds-monitor-range">
                <div className="ds-monitor-steps">
                  {!narrow && (
                    <button
                      type="button"
                      aria-label={daily ? '前一交易日' : '上一周期'}
                      disabled={daily ? index <= 0 : !range}
                      onClick={() => step(-1)}
                    >
                      ‹
                    </button>
                  )}
                  <button
                    type="button"
                    className="ds-monitor-date"
                    aria-label={daily ? '选择截止交易日' : '选择统计日期'}
                    data-highlight={(narrow && highlighted) || undefined}
                    data-start={range?.start}
                    data-end={range?.end}
                    aria-expanded={!!popup}
                    aria-haspopup="dialog"
                    disabled={daily && !cutoff}
                    aria-description={label}
                    onClick={() => setPopup(popup ? null : 'date')}
                  >
                    <svg
                      width="15"
                      height="15"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.7"
                      aria-hidden="true"
                    >
                      <rect x="3" y="5" width="18" height="16" rx="3" />
                      <path d="M7 3v5m10-5v5M3 11h18" />
                    </svg>
                    {!narrow && label}
                  </button>
                  {popup && props.active && (
                    <ToolbarPopup label="统计日期" calendar onClose={() => setPopup(null)}>
                      <CandidateCalendar
                        key={popup}
                        start={range?.start || null}
                        end={range?.end || null}
                        latest={daily ? (calendar.latest ?? undefined) : beijingDate()}
                        rangeSupported
                        tradingDays={daily ? days : undefined}
                        publishedDates={daily ? calendar.publishedDates : undefined}
                        quickActions={narrow ? quickActions : undefined}
                        startInRange={popup === 'range'}
                        onApply={applyDates}
                      />
                    </ToolbarPopup>
                  )}
                  {!narrow && (
                    <>
                      <button
                        type="button"
                        aria-label={daily ? '后一交易日' : '下一周期'}
                        disabled={daily ? index < 0 || index >= days.length - 1 : !range}
                        onClick={() => step(1)}
                      >
                        ›
                      </button>
                      <button type="button" onClick={() => choose(defaultDates)}>
                        {reset}
                      </button>
                    </>
                  )}
                </div>
                {!narrow && (!daily || activeBoard) && (
                  <div className="ds-monitor-seg" role="group" aria-label="汇总周期">
                    {(Object.keys(periods) as (keyof typeof periods)[]).map((value) => (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={mode === value}
                        disabled={daily && !cutoff}
                        aria-description={daily && !stats && value !== 'day' ? '查看区间统计' : undefined}
                        onClick={() => chooseMode(value)}
                      >
                        {periods[value]}
                      </button>
                    ))}
                  </div>
                )}
                {!narrow && stats && (
                  <select
                    aria-label="统计范围"
                    aria-description="按交易日选择最近区间"
                    value={typeof mode === 'number' ? mode : ''}
                    onChange={(e) => chooseMode(Number(e.target.value))}
                  >
                    <option value="" disabled hidden>
                      快捷区间
                    </option>
                    {recentPeriods.map((n) => (
                      <option key={n} value={n}>
                        近 {n} 日
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>
            {problem && (
              <div role="alert">
                {problem} <button onClick={reload}>重新读取</button>
              </div>
            )}
            {leaving && (
              <div className="ih ih-summary" role="alertdialog" aria-label="放弃未保存的修改">
                <strong>有尚未保存的修改</strong>
                <div className="ih-actions">
                  <button onClick={() => setLeaving(undefined)}>继续编辑</button>
                  <button onClick={leaving}>放弃修改并离开</button>
                </div>
              </div>
            )}
          </header>
          <div className="ih-viewport" ref={viewport}>
            <div className="ih-content">
              {!hub && !problem && <p role="status">正在读取研究方案…</p>}
              {hub && section === 'today' && (
                <div className="ih">
                  <TodayWorkspace hub={hub} onCount={setToday} />
                </div>
              )}
              {hub && (section === 'tracking' || section === 'review') && (
                <div className="ih">
                  <TrackingWorkspace key={[section, route.batchId, route.securityId, route.detail].join('.')} hub={hub} />
                </div>
              )}
              {hub && section === 'plans' && (
                <div className="ih">
                  <PlanLibrary hub={hub} />
                </div>
              )}
              {hub && (section === 'rules' || section === 'metrics') && (
                <div className="ih">
                  <StudioLibrary key={section} hub={hub} />
                </div>
              )}
              <div hidden={!activeBoard}>
                <DailyBoards
                  {...props}
                  narrow={narrow}
                  showPlanPicker={!rail}
                  hub={hub}
                  options={options}
                  active={props.active && activeBoard && !!hub}
                  keepTrial={props.active && stack.some((visit, i) => visit.route.section === 'board'
                    && (stack[i + 1]?.route ?? route).section === 'performance')}
                  keepComparison={stack.some(s=>s.route.tab==='compared') ||
                    (!stats && visits.current.performance?.current.route.tab === 'compared')}
                  day={dates.daily.anchor}
                  view={stats ? 2 : view === 2 ? 1 : view}
                  setView={switchView}
                  reviewSource={boardReview}
                  rememberDisplay={rememberDisplay}
                  period={typeof period === 'number' ? period : 0}
                  start={start}
                  onCalendar={receiveCalendar}
                  onLatest={() => choose(boardDefault)}
                />
              </div>
              <div hidden={section !== 'business'}>
                <BusinessStats
                  catalog={catalog}
                  onPeriod={(planId,start,end,notice)=>{
                    go({section:'performance',planId,performance:{notice}},end)
                    setDates(prev=>({...prev,daily:{mode:'custom',start,anchor:end}}))
                  }}
                  active={props.active && section === 'business'}
                  factsToken={props.factsToken ?? 0}
                  range={business}
                  {...(props.onOpenSecurityDetail ? { onOpenSecurityDetail: props.onOpenSecurityDetail } : {})}
                />
              </div>
              <div hidden={page !== 'research'}>
                <ResearchWorkspace
                  range={research}
                  active={props.active && page === 'research'}
                  factsToken={props.factsToken ?? 0}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

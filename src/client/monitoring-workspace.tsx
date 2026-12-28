import * as React from 'react'
import type { Board } from './daily-model.ts'
import { originalHistory, type PerformanceOptions } from './performance-model.ts'
import type { TrackSource } from './tracking-model.ts'
import { TrackingWorkspace } from './tracking-workspace.tsx'
import { StudioLibrary } from './studio-workspace.tsx'
import { DailyBoards } from './daily-boards.tsx'
import { BusinessStats } from './business-stats.tsx'
import { ResearchWorkspace } from './research-workspace.tsx'
import { ToolbarPopup } from './toolbar-popup.tsx'
import { CandidateCalendar } from './candidate-calendar.tsx'
import { beijingDate } from './time.ts'
import { HubIcon } from './hub-icons.tsx'
import { HubNavigation } from './hub-navigation.tsx'
import {
  monitorChoice,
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

import {
  continuousDays, dateRange, defaultDates, following, intervals, marketNotice, pinRange, readDates,
  shiftSelection, single, timeMode, trading, unlimited, writeDates,
  type ResearchMode, type Selection, type TimeMode,
} from './hub-time.ts'

type ScrollPosition = { selector: string; top: number; left: number }
type Visit = { route: Location; temporary?: Selection; view: number; scroll: ScrollPosition[] }
const scrollAreas = ['', '.ih-metric-directory', '.ih-samples', '.ih-details', '.db-quotes', '.db-wall', '.db-split aside', '.db-split article', '.bs-table', '.ps-periods']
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
function rangeLabel(start: string, end: string): string {
  return start === end ? start : `${start} 至 ${end}`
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
  const activeBoard = section === 'board' || stats
  const plan = catalog?.plans?.find((p) => p.id === route.planId) ?? catalog?.plans?.[0]
  const [dates, setDates] = React.useState(() => readDates(surface))
  // 手动翻日或框选的日期仅在本次工作台、当天有效，切页仍可继续复盘。
  const todayDate = beijingDate()
  const [manual, setManual] = React.useState<Partial<Record<TimeMode, Selection>>>({})
  React.useEffect(() => setManual({}), [todayDate])
  const current = (key: TimeMode) => manual[key] ?? dates[key]
  const [researchMode, setResearchMode] = React.useState<ResearchMode>('local')
  // 来源页带入的区间只存在于这次浏览链中，返回或从侧栏重新进入时恢复自主选择。
  const [temporary, setTemporary] = React.useState<Selection>()
  const owner = timeMode(route, researchMode)
  const dateKey = owner ?? (section === 'research' ? 'local' : 'today')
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
    }
    if (next !== 2 && stats) go({ section: 'board', planId: plan?.id })
    setView(next)
    if (next !== 2) rememberDisplay({ view: next })
  }
  React.useEffect(() => setView(options.view), [options.view])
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
  const [popup, setPopup] = React.useState<'date' | 'range' | 'time' | null>(null)
  const days = calendar.dates
  const latest = calendar.latest || ''
  const daily = trading(dateKey)
  const locked = !!route.evaluationId
  const rangeAllowed = dateKey in intervals
  const shortcuts = rangeAllowed ? intervals[dateKey as keyof typeof intervals] : []
  const saved = dates[dateKey]
  const selection = temporary ?? current(dateKey)
  const browsing = !!(temporary || manual[dateKey])
  const state = locked ? '原发布' : browsing ? '临时查看' : saved.anchor ? '已固定' : '跟随最新'
  const rolling = following(dateKey, saved)
  const windowDays = daily ? continuousDays(days, catalog?.calendarMonths, selection.anchor || latest) : days
  const range = dateRange(dateKey, selection, windowDays, todayDate)
  const unavailable = !!(daily && owner && catalog && selection.anchor && range &&
    (!windowDays.includes(range.start) || !windowDays.includes(range.end)))
  const notice = (daily || section === 'review') && !locked ? marketNotice(catalog?.marketClock, latest) : undefined
  const cutoff = section === 'review' ? route.reviewUntil || latest
    : route.track ? temporary?.anchor || latest
    : daily && owner ? range?.end || latest : latest
  const business = dateRange('business', current('business'), days, todayDate)!
  const research = researchMode && dateRange(researchMode, current(researchMode), days, todayDate)
  const start = stats ? range?.start || cutoff : cutoff
  const period = stats && typeof selection.mode === 'number' ? selection.mode : 0
  const label = !range ? '全部日期' : !range.end ? '暂无交易日' : rangeLabel(range.start, range.end)
  const dateTitle = locked ? '原发布' : ({
    today: '查看日', board: '判定日', tracking: '观察至', plans: '试算日', history: '历史名单',
    rules: '试算日', metrics: '验证日', performance: '判定区间', business: '业务区间', review: '发起区间',
    local: '收录时间', workspace: '更新时间',
  })[dateKey]
  const defaultSelection = defaultDates()[dateKey]
  const reset = daily ? '最新' : dateKey === 'business' ? '今天' : '全部'
  const resetSelection = daily ? rolling : dateKey === 'business' ? single : unlimited
  function quickPeriod(n: number, day = '') {
    const anchor = day && day !== range?.end ? day : temporary ? selection.anchor : ''
    choose({ mode: n, anchor })
  }
  const highlighted = !!selection.anchor || (!daily && selection.mode !== defaultSelection.mode)
  const previousDate = shiftSelection(dateKey, selection, windowDays, todayDate, -1)
  const nextDate = shiftSelection(dateKey, selection, windowDays, todayDate, 1)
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
    if (date) {
      setTemporary({ mode: 'day', anchor: date })
    } else if (timeMode(next, researchMode) !== owner || (locked && !next.evaluationId)) {
      setTemporary(undefined)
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
    return { route, temporary, view, scroll }
  }
  function rememberPage(current: Visit) {
    // 只保留本次工作台内的浏览状态。未保存的编辑和待确认的跟踪不能从侧栏重新进入。
    if (route.edit || route.source || route.track || temporary) return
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
    setTemporary(saved.temporary)
    if (saved.route.section === 'board') setView(saved.view)
    previousScroll.current = saved.scroll
    viewport.current?.scrollTo?.(0, 0)
  }
  function go(next: Location, date?: string, interval?: { start: string; end: string }) {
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
      setStack(drill ? [...stack.slice(-19), current] : [])
      replace(next, date)
      if (interval) {
        setTemporary({ mode: 'custom', start: interval.start, anchor: interval.end })
      } else if (review && section === 'board') {
        const length = following('performance', dates.performance).mode
        setTemporary({ mode: typeof length === 'number' ? length : options.period, anchor: cutoff })
      } else if (next.section === 'review' && section !== 'review' && next.batchId) {
        setTemporary(unlimited)
        setRoute(old => ({ ...old, reviewUntil: cutoff }))
      } else if (!date && (next.evaluationId || next.track || (next.section === 'tracking' && next.batchId && section !== 'tracking'))) {
        setTemporary({ mode: 'day', anchor: cutoff })
      }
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
    if (target === section && !temporary && !route.edit && !route.source && !route.track) return
    guard(() => {
      rememberPage(snapshot())
      const saved = visits.current[target]
      setStack(saved?.stack ?? [])
      if (saved) return restorePage(saved.current)
      viewport.current?.scrollTo?.(0, 0)
      setTemporary(undefined)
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
      setTemporary(undefined)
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
      started: section === 'review' ? range : undefined,
      trialDate: current('plans').anchor || latest,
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
  function choose(value: Selection, action: 'select' | 'pin' | 'restore' = 'select') {
    if (!owner || locked) return
    if (temporary && action === 'select') setTemporary(value)
    else if (value.anchor && action === 'select') setManual(old => ({ ...old, [owner]: value }))
    else {
      setTemporary(undefined)
      setManual(old => ({ ...old, [owner]: undefined }))
      const next = { ...dates, [owner]: value }
      setDates(next)
      writeDates(surface, next)
      if (stats && typeof value.mode === 'number') rememberDisplay({ period: value.mode })
    }
    if (action === 'pin') {
      setPopup(null)
      return
    }
    if (section === 'board' && (route.resumeId || route.version)) {
      setRoute({ ...route, resumeId: undefined, version: undefined, tab: undefined, slice: undefined, securityId: undefined, page: 0 })
    } else if (section === 'today' || section === 'tracking' || section === 'review' || stats) {
      setRoute({
        ...route, page: 0, selectedId: undefined,
        ...(section === 'today' ? { securityId: undefined } : {}),
        ...(stats && route.performance ? { performance: { ...route.performance, observe: undefined, notice: undefined } } : {}),
      })
    }
    setPopup(null)
  }
  function applyDates(from: string | null, to: string | null) {
    if (!from) return choose(rolling, 'restore')
    if (rangeAllowed && to && to !== from) return choose({ anchor: to, mode: 'custom', start: from })
    choose({ anchor: from, mode: 'day' })
  }
  function quickActions(day: string) {
    return (
      <>
        <button type="button" onClick={() => choose(resetSelection, 'restore')}>
          {reset}
        </button>
        {rangeAllowed && <select
          aria-label="快捷区间"
          value=""
          onChange={(e) => {
            const value = e.target.value
            if (value === 'today') return choose(single)
            quickPeriod(Number(value), day)
          }}
        >
          <option value="" disabled hidden>快捷区间</option>
          {!daily && dateKey !== 'business' && <option value="today">今天</option>}
          {shortcuts.map(n => <option key={n} value={n}>近 {n} {daily ? '个交易日' : '日'}</option>)}
        </select>}
      </>
    )
  }
  return (
    <div ref={root} className="ds-monitor-page" role="region" aria-label="投研中枢" hidden={!props.active}>
      {hub && props.active && displaySource && (
        <SettingsDialog key={hub.date} hub={hub} {...displaySource} close={() => setDisplaySource(undefined)} />
      )}
      <div className="ih-shell" data-rail={rail} data-mode={modeNav}>
        <HubNavigation hub={hub} page={page} section={section} options={options}
          today={today && today.day === (current('today').anchor || latest) && today.refresh === hub?.refresh ? today.count : undefined}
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
              {owner && narrow && (
                <span className="ih-day">
                  {range && range.start !== range.end && range.start.slice(0, 4) === range.end.slice(0, 4)
                    ? rangeLabel(range.start, range.end.slice(5))
                    : label}
                </span>
              )}
              {owner && <div className="ds-monitor-range" aria-label={dateTitle}>
                {!narrow && <span className="ih-time-kind">{dateTitle}</span>}
                {(!locked || narrow) && <button type="button" className="ih-time-state"
                  aria-label={'时间状态 · ' + state} aria-expanded={popup === 'time'} aria-haspopup="dialog"
                  aria-description={[dateTitle, label, state, notice?.detail].filter(Boolean).join(' · ')}
                  data-follow={!browsing && !saved.anchor || undefined}
                  onClick={() => setPopup(popup === 'time' ? null : 'time')}>
                  {notice && <span>{narrow ? notice.short : notice.label}</span>}
                  {narrow && !locked ? (browsing ? '临时' : saved.anchor ? '固定' : '跟随') : state}
                  <HubIcon name="next" size={12}/>
                </button>}
                {popup === 'time' && props.active && (
                  <ToolbarPopup label="日期与跟随设置" onClose={() => setPopup(null)}>
                    <div className="ih-time-panel">
                      <strong>{dateTitle} · {label}</strong>
                      {notice && <span>{notice.detail}</span>}
                      <span>{locked ? '原发布保留当时的判定日期。' : browsing
                        ? '临时查看不改变原有偏好。需要保留时可固定日期。'
                        : saved.anchor ? '日期已固定，不随新数据移动。'
                        : daily ? '自动跟随最近可用的收盘日。' : '按北京时间自动更新。'}</span>
                      {!locked && !remember('display') && <span>显示记忆已关闭，固定仅本次有效。</span>}
                      {!locked && <>
                        {browsing && saved.anchor && <button onClick={() => choose(saved, 'restore')}>回到已固定日期</button>}
                        {(browsing || saved.anchor) && <button onClick={() => choose(rolling, 'restore')}>恢复跟随</button>}
                        {range?.end && !unavailable && (browsing || !saved.anchor) &&
                          <button onClick={() => choose(pinRange(dateKey, saved, range), 'pin')}>固定当前日期</button>}
                      </>}
                    </div>
                  </ToolbarPopup>
                )}
                <div className="ds-monitor-steps">
                  {!narrow && (
                    <button
                      type="button"
                      aria-label={daily ? '前一交易日' : '上一周期'}
                      disabled={locked || !previousDate}
                      onClick={() => previousDate && choose(previousDate)}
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
                    aria-expanded={popup === 'date' || popup === 'range'}
                    aria-haspopup="dialog"
                    disabled={locked || (daily && !cutoff)}
                    aria-description={label}
                    data-owner={owner}
                    data-temporary={browsing || undefined}
                    data-time-state={state}
                    onClick={() => setPopup(popup === 'date' ? null : 'date')}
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
                  {popup && popup !== 'time' && props.active && (
                    <ToolbarPopup label="统计日期" calendar onClose={() => setPopup(null)}>
                      <CandidateCalendar
                        key={popup}
                        start={range?.start || null}
                        end={range?.end || null}
                        latest={daily ? (calendar.latest ?? undefined) : beijingDate()}
                        rangeSupported={rangeAllowed}
                        singleOnly={!rangeAllowed}
                        tradingDays={daily ? days : undefined}
                        publishedDates={section === 'board' ? calendar.publishedDates : undefined}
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
                        disabled={locked || !nextDate}
                        onClick={() => nextDate && choose(nextDate)}
                      >
                        ›
                      </button>
                      {!locked && <button type="button" onClick={() => choose(resetSelection, 'restore')}>{reset}</button>}
                    </>
                  )}
                </div>
                {!narrow && rangeAllowed && (
                  <div className="ds-monitor-seg" role="group" aria-label="快捷周期">
                    {shortcuts.map(n => (
                      <button key={n} type="button" disabled={daily && !cutoff}
                        aria-pressed={selection.mode === n}
                        onClick={() => quickPeriod(n)}>{n}日</button>
                    ))}
                    <button type="button" aria-pressed={selection.mode === 'custom'}
                      disabled={daily && !cutoff} onClick={() => setPopup('range')}>自定义</button>
                  </div>
                )}
              </div>}
            </div>
            {unavailable && <div className="ih-time-warning" role="alert">
              所选日期超出可用收盘范围或交易日历不完整，请补齐行情和日历。
              {!locked && <button onClick={() => choose(rolling, 'restore')}>恢复跟随</button>}
              {locked && previous && <button onClick={back}>回到来源</button>}
            </div>}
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
              {hub && !unavailable && section === 'today' && (
                <div className="ih">
                  <TodayWorkspace hub={hub} onCount={setToday} />
                </div>
              )}
              {hub && !unavailable && (section === 'tracking' || section === 'review') && (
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
                  active={props.active && activeBoard && !!hub && !unavailable}
                  keepTrial={props.active && stack.some((visit, i) => visit.route.section === 'board'
                    && (stack[i + 1]?.route ?? route).section === 'performance')}
                  keepComparison={stack.some(s=>s.route.tab==='compared') ||
                    (!stats && visits.current.performance?.current.route.tab === 'compared')}
                  day={section === 'board' ? selection.anchor : ''}
                  view={stats ? 2 : view === 2 ? 1 : view}
                  setView={switchView}
                  reviewSource={boardReview}
                  rememberDisplay={rememberDisplay}
                  period={period}
                  start={start}
                  onCalendar={receiveCalendar}
                  onLatest={() => choose(single, 'restore')}
                  onPublished={date => choose({ mode: 'day', anchor: date })}
                />
              </div>
              <div hidden={section !== 'business'}>
                <BusinessStats
                  catalog={catalog}
                  onPeriod={(planId,start,end,notice)=>{
                    go({ section: 'performance', planId, performance: { notice } }, undefined, { start, end })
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
                  onMode={setResearchMode}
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

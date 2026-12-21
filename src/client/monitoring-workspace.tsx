/**
 * 监控统计工作台：规则榜单（榜单/矩阵/简报/统计）、规则分析与业务统计。
 *
 * 四个页签共用日期范围，统计粒度独立于日期筛选。
 * 榜单与矩阵只读 Core 已发布的事实，写操作仍走原命令并保留 requestId：立即评估、
 * 留存区间复盘与规则设置分别回读自己的结果。
 * @module client/monitoring-workspace
 */

import { pageOffset } from './pagination.tsx'
import * as React from 'react'
import { BannerContext } from './feedback-banner.tsx'

import type { ObservationGroup, ObservationSecurity } from '../contracts/api.ts'
import type { CollaborationScope } from '../contracts/collaboration.ts'
import {
  MONITOR_RULE_KEYS,
  type MonitorGridSubject,
  type MonitorGridView,
  type MonitorHit,
  type MonitorHitDetail,
  type MonitorHitsView,
  type MonitorReview,
  type MonitorReviewView,
  type MonitorReviewsView,
  type MonitorRuleKey,
  type MonitorRuleTotals,
  type MonitorRuleUpdateResult,
  type MonitorRulesView,
  type MonitorRunResult,
  type MonitorStatusView,
} from '../contracts/monitoring.ts'
import * as api from './api.ts'
import { BusinessStats } from './business-stats.tsx'
import { rejected } from './commands.ts'
import { DeliverToSessionDialog } from './collaboration.tsx'
import { messageOf } from './error.ts'
import { ToolbarPopup } from './toolbar-popup.tsx'
import { CandidateCalendar } from './candidate-calendar.tsx'
import { beijingDate, formatTime, readFailure } from './time.ts'
import { DetailPanel, EvidencePreview, SavedReviewPanel, type PreviousState } from './monitoring-detail.tsx'
import {
  CELL_LABELS,
  cellOf,
  hitEvents,
  readoutOf,
  summarize,
  coOccurrences,
  viewedLabel,
  type HitEvent,
  type SubjectSummary,
} from './monitoring-model.ts'
import { RuleAnalysis, RuleCard } from './monitoring-rules.tsx'
import { ResearchWorkspace } from './research-workspace.tsx'
import {
  securityName,
  BoardView,
  BriefView,
  BusinessSummaryCard,
  CoOccurrencePanel,
  MatrixView,
  SavedReviewsCard,
  StatsView,
  boardSortOf,
  ruleName,
  shortRule,
  sortBoardRows,
  subjectKeyOf,
} from './monitoring-views.tsx'

/** 轮次状态的界面文案。 */
const RUN_STATUS_LABELS: Record<string, string> = {
  success: '评估成功',
  partial: '部分完成',
  failed: '评估失败',
  running: '评估中',
  queued: '已排队',
  cancelled: '已取消',
}

const RUN_OUTCOME_LABELS: Record<string, string> = {
  accepted: '已受理，后台评估中',
  evaluated: '已评估',
  'up-to-date': '已是最新',
  'no-data': '没有可用行情',
  partial: '部分完成',
}

/** 最新一轮评估的一句话状态。 */
function lastRunLabel(status: MonitorStatusView | null): string {
  if (status === null) return '正在读取'
  if (status.lastRun === null) return '还没有评估记录'
  return `${RUN_STATUS_LABELS[status.lastRun.status] ?? '状态待确认'} · ${status.lastRun.targetDates.join('、')}`
}

const HIT_PAGE = 20
const REVIEW_PAGE = 8
/** 一次逐日读取最多覆盖的评估日；超出时要求缩小范围而不是静默截断。 */
const SPAN_DAY_LIMIT = 62
/** 逐日读取分页上限。 */
const SPAN_PAGE_LIMIT = 100
/** 窄栏阈值：低于它时依据就地展开，右栏折叠到内容下方。 */
const NARROW_WIDTH = 880

type PageId = 'board' | 'business' | 'rules' | 'research'
type ViewId = 'board' | 'matrix' | 'brief' | 'stats'
type RangeMode = 'day' | 'week' | 'month' | 'custom'

interface RunPending {
  requestId: string
  input: { targetDate?: string; ruleKeys?: string[] }
}

interface SavePending {
  requestId: string
  input: {
    startDate: string
    endDate: string
    ruleKey: MonitorRuleKey | null
    groupId: string | null
    securityId: string | null
    label: string
    resultIds: string[]
  }
}

export interface MonitoringWorkspaceProps {
  active: boolean
  /** Agent 写入、行情发布或协作回执后递增；只回读业务事实，不推进浏览位置。 */
  factsToken?: number
  /** 打开独立「证券详情」（Q47）：参数是证券身份，不切换页签或业务位置。 */
  onOpenSecurityDetail?: (securityId: string) => void
  /** 从个股进入区间回看时预填证券筛选。 */
  initialSecurityId?: string
  /** 从观察组进入区间回看时预填组筛选。 */
  initialGroupId?: string
  /** 预填身份：对象相同但用户再次点击入口时也要重新应用。 */
  initialNonce?: number
  /** 工作台其它区域的忙碌状态；只用于禁用会写业务事实的入口。 */
  busy?: boolean
}

function sortedDates(values: readonly string[]): string[] {
  return [...values].sort((left, right) => right.localeCompare(left))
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

function subjectKeyOfRow(row: Pick<SubjectSummary, 'subjectKind' | 'subjectId'>): string {
  return subjectKeyOf(row.subjectKind, row.subjectId)
}

/** 区间里某个主体是否在任意一天同时触发两条规则。 */
function pairMatches(eventList: readonly HitEvent[], pair: string): boolean {
  if (pair === '') return true
  const rules = pair.split('+') as MonitorRuleKey[]
  const byDay = new Map<string, Set<MonitorRuleKey>>()
  for (const event of eventList) {
    const key = `${event.subjectKind}|${event.subjectId}|${event.date}`
    const seen = byDay.get(key) ?? new Set<MonitorRuleKey>()
    seen.add(event.ruleKey)
    byDay.set(key, seen)
  }
  return [...byDay.values()].some((seen) => rules.every((key) => seen.has(key)))
}

function emptyCopyOf(props: {
  interval: boolean
  hasDates: boolean
  hasEvaluated: boolean
  onlyPending: boolean
  pair: string
  query: boolean
  insufficient: boolean
}): string {
  if (props.query || props.onlyPending || props.pair !== '') return '当前筛选没有匹配行。可调整搜索或清除筛选。'
  if (!props.interval && !props.hasDates) return '所选日期还没有已发布的评估结果；先确认行情已提交，再立即评估。'
  if (props.interval && !props.hasDates) return '所选范围没有已评估交易日。可调整日期范围，或先立即评估。'
  if (props.insufficient) return '现有行情覆盖不足以完成所选规则的评估；补齐行情后再看。'
  if (!props.hasEvaluated) return '当前范围还没有评估事实。'
  return props.onlyPending ? '当前范围没有待看的命中。' : '当前范围已评估，没有命中。'
}

/** 规则上下文只传研究资料。 */
const RULE_DELEGATION_SCOPE: CollaborationScope = {
  kind: 'monitoring',
  label: '监控规则',
  securities: [],
  filters: null,
}

export function MonitoringWorkspace(props: MonitoringWorkspaceProps): React.ReactElement {
  const [page, setPage] = React.useState<PageId>('board')
  const [view, setView] = React.useState<ViewId>('board')
  const [mode, setMode] = React.useState<RangeMode>('day')
  const [calendarOpen, setCalendarOpen] = React.useState(false)
  const [anchor, setAnchor] = React.useState('')
  const [customStart, setCustomStart] = React.useState('')
  const [customEnd, setCustomEnd] = React.useState('')
  const [ruleKey, setRuleKey] = React.useState<'' | MonitorRuleKey>('')
  const [query, setQuery] = React.useState('')
  const [onlyPending, setOnlyPending] = React.useState(false)
  const [pair, setPair] = React.useState('')
  const [sort, setSort] = React.useState<string | null>(null)
  const [ascending, setAscending] = React.useState(false)
  const [offset, setOffset] = React.useState(0)
  const [transpose, setTranspose] = React.useState(false)
  const [scopeGroupId, setScopeGroupId] = React.useState('')
  const [scopeSecurityId, setScopeSecurityId] = React.useState('')
  const [selectedKey, setSelectedKey] = React.useState<string | null>(null)
  const [detailRule, setDetailRule] = React.useState<MonitorRuleKey | null>(null)
  const [railOpen, setRailOpen] = React.useState(false)
  const [narrow, setNarrow] = React.useState(false)
  const [settingsOpen, setSettingsOpen] = React.useState(false)
  const [delegationOpen, setDelegationOpen] = React.useState(false)
  const [saveOpen, setSaveOpen] = React.useState(false)
  const [saveLabel, setSaveLabel] = React.useState('')

  const [status, setStatus] = React.useState<MonitorStatusView | null>(null)
  const statusReadAt = React.useRef<string | null>(null)
  const [statusError, setStatusError] = React.useState<string | null>(null)
  const [rulesView, setRulesView] = React.useState<MonitorRulesView | null>(null)
  const [rulesError, setRulesError] = React.useState<string | null>(null)
  const notify = React.useContext(BannerContext)
  const [rulesNotice, setRulesNotice] = React.useState<string | null>(null)
  const [groupOptions, setGroupOptions] = React.useState<ObservationGroup[]>([])
  const [groupsError, setGroupsError] = React.useState<string | null>(null)

  const [dayView, setDayView] = React.useState<MonitorHitsView | null>(null)
  const [span, setSpan] = React.useState<{
    dates: string[]
    hits: MonitorHit[]
    totals: Map<string, MonitorRuleTotals[]>
  } | null>(null)
  const [grid, setGrid] = React.useState<MonitorGridView | null>(null)
  const [matrixSubject, setMatrixSubject] = React.useState<Pick<MonitorGridSubject, 'subjectKind' | 'subjectId' | 'securityId' | 'name'> | null>(null)
  const [gridLoading, setGridLoading] = React.useState(false)
  const [dayLoading, setDayLoading] = React.useState(false)
  const [spanLoading, setSpanLoading] = React.useState(false)
  const [dataError, setDataError] = React.useState<string | null>(null)
  const [progress, setProgress] = React.useState<string | null>(null)
  /** 本页触发的评估/规则回读完成后递增；即使发布签名还没轮询到，也立即重读结果。 */
  const [revision, setRevision] = React.useState(0)

  const [detail, setDetail] = React.useState<MonitorHitDetail | null>(null)
  const [detailLoading, setDetailLoading] = React.useState(false)
  const [detailError, setDetailError] = React.useState<string | null>(null)
  const [viewError, setViewError] = React.useState<string | null>(null)
  const [viewRetryable, setViewRetryable] = React.useState(false)
  const [starSecurity, setStarSecurity] = React.useState<ObservationSecurity | null>(null)
  const [starLoading, setStarLoading] = React.useState(false)
  const [starError, setStarError] = React.useState<string | null>(null)

  const [running, setRunning] = React.useState(false)
  const [runResult, setRunResult] = React.useState<MonitorRunResult | null>(null)
  const [runError, setRunError] = React.useState<string | null>(null)
  const [runNotice, setRunNotice] = React.useState<string | null>(null)
  const [runProgress, setRunProgress] = React.useState<string | null>(null)
  const [runPending, setRunPending] = React.useState<RunPending | null>(null)

  const [reviews, setReviews] = React.useState<MonitorReviewsView | null>(null)
  const [reviewsError, setReviewsError] = React.useState<string | null>(null)
  const [readback, setReadback] = React.useState<MonitorReviewView | null>(null)
  const [readbackLoading, setReadbackLoading] = React.useState(false)
  const [readbackError, setReadbackError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [saveError, setSaveError] = React.useState<string | null>(null)
  const [savePending, setSavePending] = React.useState<SavePending | null>(null)
  const [businessSummary, setBusinessSummary] = React.useState<{
    batches: number
    selections: number
    actions: number
    joins: number | null
    leaves: number | null
  } | null>(null)
  const [businessError, setBusinessError] = React.useState<string | null>(null)
  const [statsPrefill, setStatsPrefill] = React.useState<{ startDate: string; endDate: string; nonce: number } | null>(null)

  const rootRef = React.useRef<HTMLDivElement>(null)
  const statusSeq = React.useRef(0)
  const rulesSeq = React.useRef(0)
  const daySeq = React.useRef(0)
  const spanSeq = React.useRef(0)
  const gridSeq = React.useRef(0)
  const detailSeq = React.useRef(0)
  const starSeq = React.useRef(0)
  const reviewReadSeq = React.useRef(0)
  const viewAttempt = React.useRef<{ key: string; requestId: string; done: boolean } | null>(null)
  const lastTrigger = React.useRef<HTMLElement | null>(null)
  const prefillSeen = React.useRef<string | null>(null)
  const factsSeen = React.useRef(props.factsToken ?? 0)
  const activeRef = React.useRef(props.active)
  activeRef.current = props.active

  const loadStatus = React.useCallback(async (): Promise<MonitorStatusView | null> => {
    const token = ++statusSeq.current
    try {
      const next = await api.fetchMonitoringStatus()
      if (token !== statusSeq.current) return null
      statusReadAt.current = new Date().toISOString()
      setStatus(next)
      setStatusError(null)
      return next
    } catch (cause) {
      if (token === statusSeq.current) setStatusError(messageOf(cause))
      return null
    }
  }, [])

  const loadRules = React.useCallback(async (): Promise<void> => {
    const token = ++rulesSeq.current
    try {
      const next = await api.fetchMonitoringRules()
      if (token !== rulesSeq.current) return
      setRulesView(next)
      setRulesError(null)
    } catch (cause) {
      if (token === rulesSeq.current) setRulesError(messageOf(cause))
    }
  }, [])

  const loadGroups = React.useCallback(async (): Promise<void> => {
    try {
      const next = await api.fetchObservationGroups()
      setGroupOptions(next.groups)
      setGroupsError(null)
    } catch (cause) {
      setGroupsError(messageOf(cause))
    }
  }, [])

  const reviewOffset = React.useRef(0)
  const reviewsSeq = React.useRef(0)
  const loadReviews = React.useCallback(async (offset = reviewOffset.current): Promise<void> => {
    const seq = ++reviewsSeq.current
    try {
      let next = await api.fetchMonitoringReviews(offset, REVIEW_PAGE)
      if (seq !== reviewsSeq.current) return
      const valid = pageOffset(offset, next.total, REVIEW_PAGE)
      if (valid !== offset) next = await api.fetchMonitoringReviews(valid, REVIEW_PAGE)
      if (seq !== reviewsSeq.current) return
      reviewOffset.current = next.offset
      setReviews(next)
      setReviewsError(null)
    } catch (cause) {
      if (seq === reviewsSeq.current) setReviewsError(messageOf(cause))
    }
  }, [])

  const loadStars = React.useCallback(async (securityId: string): Promise<void> => {
    const token = ++starSeq.current
    setStarLoading(true)
    setStarError(null)
    try {
      const security = await api.fetchObservationMemberships(securityId)
      if (token !== starSeq.current) return
      setStarSecurity(security)
    } catch (cause) {
      if (token === starSeq.current) {
        setStarSecurity(null)
        setStarError(messageOf(cause))
      }
    } finally {
      if (token === starSeq.current) setStarLoading(false)
    }
  }, [])

  React.useEffect(() => {
    if (!props.active) {
      setCalendarOpen(false)
      return
    }
    void loadStatus()
    void loadRules()
    void loadReviews()
    void loadGroups()
  }, [props.active, loadStatus, loadRules, loadReviews, loadGroups])

  React.useEffect(() => {
    if (!props.active) return
    const changed = (props.factsToken ?? 0) !== factsSeen.current
    factsSeen.current = props.factsToken ?? 0
    if (!changed) return
    void loadStatus()
    void loadRules()
    void loadReviews()
  }, [props.active, props.factsToken, loadStatus, loadRules, loadReviews])

  // 窄栏：依据就地展开；宽栏保持右侧依据栏。
  React.useEffect(() => {
    const node = rootRef.current
    if (!props.active || node === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0
      if (width > 0) setNarrow(width < NARROW_WIDTH)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [props.active])

  React.useEffect(() => {
    if (narrow) setRailOpen(false)
  }, [narrow])

  const evaluatedDates = sortedDates(status?.evaluatedDates ?? [])
  const evaluationDate = anchor || status?.latestEvaluatedDate || evaluatedDates[0] || ''
  const effectiveAnchor = evaluationDate || status?.latestTargetDate || beijingDate()
  const range = mode === 'day'
    ? { start: effectiveAnchor, end: effectiveAnchor }
    : mode === 'week'
      ? weekRange(effectiveAnchor)
      : mode === 'month'
        ? monthRange(effectiveAnchor)
        : { start: customStart || effectiveAnchor, end: customEnd || effectiveAnchor }
  const interval = mode !== 'day'
  const evaluatedKey = evaluatedDates.join(',')

  const fetchAllHits = React.useCallback(async (date: string): Promise<MonitorHitsView> => {
    const collected: MonitorHit[] = []
    let offsetValue = 0
    let first: MonitorHitsView | null = null
    for (;;) {
      const page = await api.fetchMonitoringHits({
        date,
        ...(ruleKey === '' ? {} : { ruleKey }),
        ...(scopeGroupId === '' ? {} : { groupId: scopeGroupId }),
        ...(scopeSecurityId === '' ? {} : { securityId: scopeSecurityId }),
        includeViewed: true,
        offset: offsetValue,
        limit: SPAN_PAGE_LIMIT,
      })
      first ??= page
      collected.push(...page.hits)
      offsetValue += page.hits.length
      if (offsetValue >= page.total || page.hits.length === 0) break
    }
    return { ...first!, offset: 0, limit: SPAN_PAGE_LIMIT, hits: collected, total: collected.length }
  }, [ruleKey, scopeGroupId, scopeSecurityId])

  // 单日：一次读取，客户端筛选与分页；汇总仍按完整范围。
  React.useEffect(() => {
    if (!props.active || page !== 'board' || interval || range.end === '') return
    const token = ++daySeq.current
    setDayLoading(true)
    setDataError(null)
    setDayView(null)
    void fetchAllHits(range.end).then((view) => {
      if (token !== daySeq.current) return
      setDayView(view)
    }).catch((cause) => {
      if (token === daySeq.current) setDataError(messageOf(cause))
    }).finally(() => {
      if (token === daySeq.current) setDayLoading(false)
    })
  }, [props.active, page, interval, range.end, fetchAllHits, props.factsToken, revision])

  // 区间与统计：逐日读取。统计在单日模式下取最近 10 个评估日。
  const spanVariant: '' | 'range' | 'recent' = interval ? 'range' : view === 'stats' ? 'recent' : ''
  React.useEffect(() => {
    if (!props.active || page !== 'board' || spanVariant === '') return
    if (spanVariant === 'range' && range.end === '') return
    const token = ++spanSeq.current
    let cancelled = false
    setSpanLoading(true)
    setDataError(null)
    setSpan(null)
    const run = async (): Promise<void> => {
      let dates: string[] = []
      if (spanVariant === 'range') {
        setProgress('正在读取范围内已评估交易日…')
        const found = await api.fetchMonitoringDates(range.start, range.end)
        if (cancelled) return
        if (found.truncated || found.dates.length > SPAN_DAY_LIMIT) {
          throw new Error(`所选范围超过 ${SPAN_DAY_LIMIT} 个已评估交易日。请缩短起止日期后重试。`)
        }
        dates = sortedDates(found.dates.filter((date) => date >= range.start && date <= range.end))
      } else {
        dates = evaluatedDates.filter((date) => effectiveAnchor === '' || date <= effectiveAnchor).slice(0, 10)
      }
      const collected: MonitorHit[] = []
      const totals = new Map<string, MonitorRuleTotals[]>()
      for (const [index, date] of dates.entries()) {
        if (cancelled) return
        setProgress(`正在读取 ${index + 1} / ${dates.length}：${date}`)
        const pageView = await fetchAllHits(date)
        if (cancelled) return
        totals.set(date, pageView.totals.rules)
        collected.push(...pageView.hits)
      }
      if (cancelled || token !== spanSeq.current) return
      setSpan({ dates, hits: collected, totals })
    }
    void run().catch((cause) => {
      if (!cancelled && token === spanSeq.current) setDataError(messageOf(cause))
    }).finally(() => {
      if (!cancelled && token === spanSeq.current) {
        setSpanLoading(false)
        setProgress(null)
      }
    })
    return () => { cancelled = true }
  }, [props.active, page, spanVariant, range.start, range.end, evaluatedKey, effectiveAnchor, fetchAllHits, props.factsToken, revision])

  // 矩阵：单日读取当天的逐项评估事实（hits 只含命中行）。
  React.useEffect(() => {
    if (!props.active || page !== 'board' || view !== 'matrix' || interval || range.end === '') return
    const token = ++gridSeq.current
    setGrid(null)
    setGridLoading(true)
    void api.fetchMonitoringGrid({ date: range.end }).then((next) => {
      if (token === gridSeq.current) setGrid(next)
    }).catch((cause) => {
      if (token === gridSeq.current) setDataError(messageOf(cause))
    }).finally(() => {
      if (token === gridSeq.current) setGridLoading(false)
    })
  }, [props.active, page, view, interval, range.end, props.factsToken, revision])

  // 同期业务摘要：与监控共用日期范围。
  const businessKey = `${range.start}|${range.end}`
  React.useEffect(() => {
    if (!props.active || page !== 'board' || range.start === '' || range.end === '') return
    let cancelled = false
    setBusinessSummary(null)
    setBusinessError(null)
    void api.fetchBusinessStats({ start: range.start, end: range.end, granularity: 'day' }).then((next) => {
      if (cancelled) return
      setBusinessSummary({
        batches: next.import.totals.batches,
        selections: next.import.totals.selections,
        actions: next.classification.totals.actions,
        joins: next.observation.totals.joins,
        leaves: next.observation.totals.leaves,
      })
    }).catch((cause) => {
      if (!cancelled) setBusinessError(messageOf(cause))
    })
    return () => { cancelled = true }
  }, [props.active, page, businessKey, range.start, range.end])

  // 从候选、观察组或监控详情进入区间回看：保留对象身份并切到区间简报。
  React.useEffect(() => {
    if (!props.active) return
    const identity = [props.initialNonce ?? 0, props.initialSecurityId ?? '', props.initialGroupId ?? ''].join('|')
    if (identity === prefillSeen.current) return
    const securityId = props.initialSecurityId ?? ''
    const groupId = props.initialGroupId ?? ''
    if (securityId === '' && groupId === '') return
    const latest = status?.latestEvaluatedDate ?? evaluatedDates[0] ?? ''
    if (latest === '') return
    prefillSeen.current = identity
    setPage('board')
    setView('brief')
    setOffset(0)
    setMode('custom')
    setAnchor(latest)
    setCustomEnd(latest)
    setCustomStart(latest === '' ? '' : shiftDate(latest, -30))
    setScopeSecurityId(securityId)
    setScopeGroupId(groupId)
    setRuleKey('')
    setPair('')
    setSelectedKey(null)
    setRailOpen(false)
  }, [props.active, props.initialNonce, props.initialSecurityId, props.initialGroupId, status?.latestEvaluatedDate, evaluatedKey])

  // 进入设置时读取观察组选项（R6 作用范围）。
  React.useEffect(() => {
    if (!props.active || page !== 'board' || !settingsOpen) return
    if (groupOptions.length === 0) void loadGroups()
  }, [props.active, page, settingsOpen, groupOptions.length, loadGroups])

  // --- 派生数据 -----------------------------------------------------------

  const dayHits = dayView?.hits ?? []
  const dayEvents = React.useMemo(() => hitEvents(dayHits, range.end), [dayHits, range.end])
  const spanEvents = React.useMemo(
    () => (span?.hits ?? []).flatMap((hit) => hitEvents([hit], hit.targetDate)),
    [span],
  )
  const activeEvents = spanVariant === 'range' || spanVariant === 'recent' ? spanEvents : dayEvents

  const visibleEvents = React.useMemo(() => activeEvents.filter((event) => {
    if (ruleKey !== '' && event.ruleKey !== ruleKey) return false
    if (scopeSecurityId !== '' && event.securityId !== scopeSecurityId) return false
    if (scopeGroupId !== '' && event.groupId !== scopeGroupId) return false
    const term = query.trim().toLowerCase()
    if (term !== '' && !`${event.name} ${event.code ?? ''}`.toLowerCase().includes(term)) return false
    if (pair !== '' && !pairMatches(activeEvents.filter((item) => item.subjectKind === event.subjectKind
      && item.subjectId === event.subjectId), pair)) return false
    return true
  }), [activeEvents, ruleKey, scopeSecurityId, scopeGroupId, query, pair])

  const summaries = React.useMemo(() => summarize(visibleEvents), [visibleEvents])
  const filteredSummaries = React.useMemo(
    () => (onlyPending ? summaries.filter((row) => row.pending) : summaries),
    [summaries, onlyPending],
  )
  const pairs = React.useMemo(() => coOccurrences(visibleEvents), [visibleEvents])

  const sortKey = sort ?? boardSortOf(ruleKey, interval)
  const boardRows = React.useMemo(
    () => sortBoardRows(filteredSummaries, sortKey, ascending),
    [filteredSummaries, sortKey, ascending],
  )
  const boardOffset = pageOffset(offset, boardRows.length, HIT_PAGE)
  const pagedRows = boardRows.slice(boardOffset, boardOffset + HIT_PAGE)
  const previewRow = view === 'board' && !narrow ? pagedRows[0] : undefined
  const eventsInView = filteredSummaries.flatMap((row) => row.events)
  const dataLoading = interval ? spanLoading : dayLoading

  const spanDates = span?.dates ?? (spanVariant === 'recent'
    ? evaluatedDates.filter((date) => effectiveAnchor === '' || date <= effectiveAnchor).slice(0, 10)
    : [])
  const rangeDays = [...spanDates].sort()
  const statsDays = (span?.dates ?? []).map((date) => ({
    date,
    totals: (span?.totals.get(date) ?? []).filter((total) => ruleKey === '' || total.ruleKey === ruleKey),
  }))
  const statsEvents = spanEvents.filter((event) => ruleKey === '' || event.ruleKey === ruleKey)
  const evaluations = runResult?.runs?.flatMap((run) => run.evaluations) ?? []

  const hasDates = interval ? span !== null && span.dates.length > 0 : dayView !== null
  const noEvaluation = !interval && dayView !== null
    && (dayView.emptyReason === 'no-evaluation' || dayView.emptyReason === 'insufficient-coverage')
  const totalsFacts = React.useMemo(() => {
    const list = interval || spanVariant !== '' ? [...(span?.totals.values() ?? [])].flat() : dayView?.totals.rules ?? []
    return list.reduce((sum, total) => ({
      evaluated: sum.evaluated + total.evaluated,
      insufficient: sum.insufficient + total.insufficient,
    }), { evaluated: 0, insufficient: 0 })
  }, [interval, spanVariant, span, dayView])
  const emptyCopy = status === null && statusError === null
    ? '正在读取评估状态…'
    : noEvaluation
      ? (dayView?.emptyReason === 'insufficient-coverage'
        ? '当天行情覆盖不足，无法完成评估；补齐行情后再看。'
        : `${range.end} 还没有评估记录；可点「立即评估」，或先在数据中心确认行情已覆盖。`)
      : emptyCopyOf({
      interval,
      hasDates,
      hasEvaluated: totalsFacts.evaluated > 0,
      onlyPending,
      pair,
      query: query.trim() !== '',
      insufficient: totalsFacts.evaluated === 0 && totalsFacts.insufficient > 0,
    })

  const gridSubjects: MonitorGridSubject[] = (grid?.subjects ?? []).filter((subject) => {
    if (scopeSecurityId !== '' && (subject.subjectKind !== 'security' || subject.subjectId !== scopeSecurityId)) return false
    if (scopeGroupId !== '' && subject.subjectId !== scopeGroupId) return false
    const term = query.trim().toLowerCase()
    if (term !== '' && !`${subject.name} ${subject.code ?? ''}`.toLowerCase().includes(term)) return false
    if (pair === '' && !onlyPending) return true
    return summaries.some((row) => row.subjectKind === subject.subjectKind && row.subjectId === subject.subjectId)
  }).sort((left, right) => {
    // 证券在前、观察组在后；同类按命中数优先，再按身份稳定排序。
    if (left.subjectKind !== right.subjectKind) return left.subjectKind === 'security' ? -1 : 1
    return left.subjectId.localeCompare(right.subjectId)
  })

  // --- 详情 ---------------------------------------------------------------

  const markViewed = async (hit: MonitorHit, token: string): Promise<void> => {
    const attempt = viewAttempt.current
    if (attempt === null || attempt.key !== token) return
    if (attempt.done) return
    try {
      const result = await api.markMonitoringHitViewed(attempt.requestId, {
        targetDate: hit.targetDate,
        subjectKind: hit.subjectKind,
        subjectId: hit.subjectId,
      })
      attempt.done = true
      setDayView((current) => current === null ? current : {
        ...current,
        hits: current.hits.map((entry) => entry.subjectId === hit.subjectId && entry.subjectKind === hit.subjectKind
          ? { ...entry, viewedAt: result.viewedAt, isNew: false, newRuleKeys: [] }
          : entry),
      })
      setSpan((current) => current === null ? current : {
        ...current,
        hits: current.hits.map((entry) => entry.subjectId === hit.subjectId && entry.targetDate === hit.targetDate
          ? { ...entry, viewedAt: result.viewedAt, isNew: false, newRuleKeys: [] }
          : entry),
      })
      setDetail((current) => current !== null && current.targetDate === hit.targetDate
        && current.subjectId === hit.subjectId
        ? { ...current, viewedAt: result.viewedAt, isNew: false, newRuleKeys: [] }
        : current)
    } catch (cause) {
      if (rejected(cause)) {
        attempt.done = true
        setViewError(`浏览记录没有保存：${messageOf(cause)}`)
      } else {
        setViewRetryable(true)
        setViewError('没有拿到浏览记录的确定结果；可用原请求核对，不会重复写入。')
      }
    }
  }

  const openHit = async (hit: MonitorHit, rule?: MonitorRuleKey): Promise<void> => {
    setMatrixSubject(null)
    const key = `${hit.subjectKind}|${hit.subjectId}`
    const same = selectedKey === key && detail?.targetDate === hit.targetDate && detailRule === (rule ?? detailRule)
    const focused = document.activeElement
    if (focused instanceof HTMLElement && focused.closest('.ds-monitor-detail') === null) lastTrigger.current = focused
    setSelectedKey(key)
    setDetailRule(rule ?? hit.evidence[0]?.ruleKey ?? null)
    if (same) {
      setRailOpen((current) => !current)
      if (railOpen) return
    } else {
      setRailOpen(true)
    }
    const token = ++detailSeq.current
    ++starSeq.current
    const evaluationIds = hit.evidence.map((entry) => entry.evaluationId)
    const isFixed = interval || ruleKey !== '' || hit.targetDate !== effectiveAnchor
    viewAttempt.current = { key: `view-${token}`, requestId: crypto.randomUUID(), done: false }
    setDetail(null)
    setDetailError(null)
    setDetailLoading(true)
    setViewError(null)
    setViewRetryable(false)
    setStarSecurity(null)
    setStarError(null)
    try {
      const next = await api.fetchMonitoringHit(hit.targetDate, hit.subjectKind, hit.subjectId,
        isFixed ? evaluationIds : [])
      if (token !== detailSeq.current) return
      setDetail(next)
      if (next.securityId !== null) void loadStars(next.securityId)
      if (!isFixed && (next.viewedAt === null || next.isNew)) {
        void markViewed(hit, `view-${token}`)
      }
    } catch (cause) {
      if (token === detailSeq.current) setDetailError(messageOf(cause))
    } finally {
      if (token === detailSeq.current) setDetailLoading(false)
    }
  }

  const closeRail = (): void => {
    ++detailSeq.current
    setRailOpen(false)
    setDetailLoading(false)
    setSelectedKey(null)
    setMatrixSubject(null)
    setDetail(null)
    setDetailError(null)
    setViewError(null)
    setViewRetryable(false)
    const previous = lastTrigger.current
    lastTrigger.current = null
    if (previous !== null && previous.isConnected) requestAnimationFrame(() => previous.focus())
  }

  const openSummary = (row: SubjectSummary, rule?: MonitorRuleKey, date?: string): void => {
    const hit = row.events.filter((event) => (rule === undefined || event.ruleKey === rule) && (date === undefined || event.date === date))
      .sort((left, right) => right.date.localeCompare(left.date)
        || Number(right.ruleKey === row.lead.ruleKey) - Number(left.ruleKey === row.lead.ruleKey))[0]
    if (hit === undefined) return
    const source = (span?.hits ?? dayHits).find((item) => item.subjectKind === hit.subjectKind
      && item.subjectId === hit.subjectId && item.targetDate === hit.date) ?? {
      targetDate: hit.date,
      subjectKind: hit.subjectKind,
      subjectId: hit.subjectId,
      securityId: hit.securityId,
      groupId: hit.groupId,
      code: hit.code,
      exchange: null,
      name: hit.name,
      direction: hit.direction,
      ruleKeys: [...new Set(row.events.filter((event) => event.date === hit.date).map((event) => event.ruleKey))],
      viewedAt: hit.viewedAt,
      isNew: hit.isNew,
      evidence: [hit.evidence],
    }
    void openHit(source, rule)
  }

  const openMatrixCell = (subject: { subjectKind: 'security' | 'group'; subjectId: string; securityId: string | null; name: string }, rule: MonitorRuleKey, date?: string): void => {
    const summary = summaries.find((row) => row.subjectKind === subject.subjectKind && row.subjectId === subject.subjectId)
    if (summary?.events.some((event) => event.ruleKey === rule && (date === undefined || event.date === date))) {
      openSummary(summary, rule, date)
      return
    }
    if (interval) return
    if (document.activeElement instanceof HTMLElement) lastTrigger.current = document.activeElement
    setMatrixSubject(subject)
    setSelectedKey(subjectKeyOf(subject.subjectKind, subject.subjectId))
    setDetailRule(rule)
    setRailOpen(true)
    ++detailSeq.current
    setDetail(null)
    setDetailLoading(false)
  }

  // --- 写操作 -------------------------------------------------------------

  const runEvaluation = async (retry = false, scope: 'pending' | 'date' = 'pending'): Promise<void> => {
    if (running || (runPending !== null && !retry)) return
    const input = retry && runPending !== null
      ? runPending.input
      : {
          ...(scope === 'date' && effectiveAnchor !== '' ? { targetDate: effectiveAnchor } : {}),
          ...(ruleKey === '' ? {} : { ruleKeys: [ruleKey] }),
        }
    const operation: RunPending = retry && runPending !== null ? runPending : { requestId: crypto.randomUUID(), input }
    setRunning(true)
    setRunError(null)
    setRunNotice(null)
    setRunProgress(null)
    try {
      const result = await api.runMonitoring(operation.requestId, operation.input)
      setRunPending(null)
      setRunResult(result)
      if (result.status === 'accepted' && typeof result.runId === 'string' && result.runId !== '') {
        setRunProgress('评估已受理，正在等待完成…')
        const outcome = await waitForRun(operation.requestId, result.runId)
        if (outcome === 'left') {
          setRunProgress(null)
          setRunNotice('已离开监控页；评估在后台继续，发布状态变化后会自动回读。')
          return
        }
        if (outcome === 'interrupted' || outcome === 'timeout') {
          setRunPending(operation)
          if (outcome === 'timeout') {
            setRunProgress(null)
            setRunError('评估已受理，但 60 秒内没有看到完成；可用原请求核对评估结果，或稍后点顶栏刷新。')
          }
          return
        }
      } else if (result.status === 'evaluated') notify('评估已完成。')
      await loadStatus()
      setRevision((value) => value + 1)
    } catch (cause) {
      if (rejected(cause)) {
        setRunPending(null)
        setRunError(messageOf(cause))
      } else {
        setRunPending(operation)
        setRunError('没有拿到评估的确定结果；可用原请求核对，不会重复发布结果。')
      }
    } finally {
      setRunning(false)
    }
  }

  const waitForRun = async (requestId: string, runId: string): Promise<'done' | 'interrupted' | 'timeout' | 'left'> => {
    const readSettlement = async (): Promise<'done' | 'pending' | 'left'> => {
      const receipt = await api.fetchReceipt(requestId)
      if (!activeRef.current) return 'left'
      const settled = receipt?.result as unknown as MonitorRunResult | undefined
      if (settled === undefined || settled.status === 'accepted') return 'pending'
      setRunResult(settled)
      setRunProgress(null)
      if (settled.status === 'evaluated') notify('评估已完成。')
      return 'done'
    }
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      if (!activeRef.current) return 'left'
      await new Promise<void>((resolve) => setTimeout(resolve, 1_000))
      if (!activeRef.current) return 'left'
      try {
        const outcome = await readSettlement()
        if (outcome !== 'pending') return outcome
      } catch {
        // 回执暂时读不到：继续用状态兜底，下一轮再试。
      }
      try {
        const next = await api.fetchMonitoringStatus()
        if (!activeRef.current) return 'left'
        statusReadAt.current = new Date().toISOString()
        setStatus(next)
        setStatusError(null)
        const finished = next.recentRuns?.find((run) => run.runId === runId && run.finishedAt !== null)
          ?? (next.lastRun?.runId === runId ? next.lastRun : undefined)
        if (finished?.status === 'failed') {
          const outcome = await readSettlement()
          if (outcome !== 'pending') return outcome
          setRunProgress(null)
          setRunError(`${finished.message ?? '本轮评估未能完成。'} 可用原请求核对或重试。`)
          return 'interrupted'
        }
        if (finished != null) continue
        const runningDates = next.running == null ? [] : next.running.targetDates
        setRunProgress(next.running == null ? '评估已受理，正在等待运行开始…' : `正在评估 ${runningDates.join('、')}…`)
      } catch {
        // 轮询只是回读运行状态：一次失败不代表评估失败，下一轮再试。
      }
    }
    return 'timeout'
  }

  const saveIds = React.useMemo(() => {
    const ids: string[] = []
    const seen = new Set<string>()
    // 留存只固定当前筛选实际看到的命中：规则、证券/观察组和搜索条件都已生效。
    for (const event of eventsInView) {
      const id = event.evidence.resultId
      if (typeof id !== 'string' || id === '' || seen.has(id)) continue
      seen.add(id)
      ids.push(id)
    }
    return ids
  }, [eventsInView])

  const openSave = (): void => {
    if (savePending !== null) {
      setSaveLabel(savePending.input.label)
      setSaveError('复盘留存结果待确认。')
      setSaveOpen(true)
      return
    }
    if (spanVariant !== 'range' || span === null || span.hits.length === 0) {
      setSaveError('当前区间没有可留存的命中；请调整日期或规则范围。')
      return
    }
    setSaveLabel(`${range.start}${range.start === range.end ? '' : ` 至 ${range.end}`} 复盘`)
    setSaveError(null)
    setSaveOpen(true)
  }

  const saveReview = async (): Promise<void> => {
    if (saving) return
    if (savePending === null && (span === null || span.hits.length === 0)) {
      setSaveError('当前区间没有可留存的命中。')
      return
    }
    if (savePending === null && saveIds.length === 0) {
      setSaveError('当前复盘依据不完整，无法留存。')
      return
    }
    const operation: SavePending = savePending ?? {
      requestId: crypto.randomUUID(),
      input: {
        startDate: range.start,
        endDate: range.end,
        ruleKey: ruleKey === '' ? null : ruleKey,
        groupId: scopeGroupId === '' ? null : scopeGroupId,
        securityId: scopeSecurityId === '' ? null : scopeSecurityId,
        label: saveLabel.trim(),
        resultIds: saveIds,
      },
    }
    setSaving(true)
    setSaveError(null)
    try {
      const result = await api.saveMonitoringReview(operation.requestId, operation.input)
      setSavePending(null)
      setSaveOpen(false)
      notify(`已留存复盘，固定 ${result.review.resultCount} 条结果。`)
      await loadReviews(0)
    } catch (cause) {
      if (rejected(cause)) {
        setSavePending(null)
        setSaveError(messageOf(cause))
      } else {
        setSavePending(operation)
        setSaveError('复盘留存结果待确认。')
      }
    } finally {
      setSaving(false)
    }
  }

  const openSavedReview = async (review: MonitorReview): Promise<void> => {
    const token = ++reviewReadSeq.current
    setReadback(null)
    setReadbackError(null)
    setReadbackLoading(true)
    setMode('custom')
    setCustomStart(review.startDate)
    setCustomEnd(review.endDate)
    setPage('board')
    setView('brief')
    setOffset(0)
    try {
      const next = await api.fetchMonitoringReview(review.reviewId)
      if (token === reviewReadSeq.current) setReadback(next)
    } catch (cause) {
      if (token === reviewReadSeq.current) setReadbackError(messageOf(cause))
    } finally {
      if (token === reviewReadSeq.current) setReadbackLoading(false)
    }
  }

  const openBusinessStats = (start: string, end: string): void => {
    if (start !== range.start || end !== range.end) {
      setCustomStart(start)
      setCustomEnd(end)
      setAnchor(end)
      setMode('custom')
    }
    setStatsPrefill({ startDate: start, endDate: end, nonce: Date.now() })
    setPage('business')
  }

  // --- 交互 ---------------------------------------------------------------

  const closeReadback = (): void => {
    ++reviewReadSeq.current
    setReadback(null)
    setReadbackLoading(false)
    setReadbackError(null)
  }

  const resetPage = (): void => {
    ++detailSeq.current
    setDetailLoading(false)
    setOffset(0)
    setSelectedKey(null)
    setMatrixSubject(null)
    setRailOpen(false)
    setDetail(null)
    setPair('')
    closeReadback()
  }

  const chooseMode = (next: RangeMode): void => {
    if (next === 'custom' && (customStart === '' || customEnd === '')) {
      setCustomEnd(effectiveAnchor)
      setCustomStart(effectiveAnchor === '' ? '' : shiftDate(effectiveAnchor, -30))
    }
    setMode(next)
    setAnchor(next === 'custom' && customEnd ? customEnd : effectiveAnchor)
    resetPage()
  }

  const researchAll = page === 'research' && !anchor && mode === 'day'
  const applyDates = (start: string | null, end: string | null) => {
    setCalendarOpen(false)
    setAnchor(end ?? start ?? '')
    setMode(end ? 'custom' : 'day')
    setCustomStart(end ? start ?? '' : '')
    setCustomEnd(end ?? '')
    resetPage()
  }

  const chooseRule = (next: '' | MonitorRuleKey): void => {
    setRuleKey(next)
    setSort(null)
    setAscending(false)
    resetPage()
    if (next !== '') setDetailRule(next)
  }

  const changeResultPage = (next: number): void => {
    closeRail()
    setOffset(next)
  }

  const chooseView = (next: ViewId): void => {
    setView(next)
    setOffset(0)
    if (next === 'matrix' && !interval) setTranspose(false)
    if (next !== 'brief') closeReadback()
  }

  const openDay = (date: string): void => {
    setAnchor(date)
    setMode('day')
    setPage('board')
    setView('board')
    resetPage()
  }

  const prepareReview = (): void => {
    if (detail === null) return
    setMode('custom')
    setAnchor(detail.targetDate)
    setCustomStart(detail.targetDate)
    setCustomEnd(detail.targetDate)
    setRuleKey(detail.evidence[0]?.ruleKey ?? '')
    setScopeSecurityId(detail.securityId ?? '')
    setScopeGroupId(detail.groupId ?? '')
    setView('brief')
    setOffset(0)
    setPage('board')
  }

  // --- 渲染 ---------------------------------------------------------------

  const rules = rulesView?.rules ?? []
  const inlineKey = narrow ? selectedKey : null
  const showRail = !narrow && railOpen && selectedKey !== null
  const detailSummary = interval ? summaries.find((row) => subjectKeyOf(row.subjectKind, row.subjectId) === selectedKey) : undefined
  const detailDates = detailSummary === undefined
    ? []
    : sortedDates([...new Set(detailSummary.events.filter((event) => detailRule === null || event.ruleKey === detailRule).map((event) => event.date))])
  const fact = matrixSubject !== null && detailRule !== null ? cellOf(grid, matrixSubject.subjectKind, matrixSubject.subjectId, detailRule) : null
  const readout = fact?.cell == null ? null : readoutOf(fact.cell.ruleKey, fact.cell.measurements, fact.cell.thresholds, fact.cell.direction)

  const detailNode = matrixSubject !== null && fact !== null ? (
    <section className="ds-monitor-detail" aria-label="逐项评估依据">
      <header className="ds-monitor-detail-head">
        <div className="ds-monitor-detail-title"><h2>{securityName(matrixSubject, props.onOpenSecurityDetail)}</h2><span>{CELL_LABELS[fact.status]}</span></div>
        <p className="ds-monitor-detail-meta">{range.end} · {detailRule}{fact.cell === null ? '' : ` · v${fact.cell.ruleVersion}`}</p>
      </header>
      {readout === null ? null : <dl className="ds-monitor-readings">
        <div><dt>{readout.metricLabel}</dt><dd>{readout.metric}</dd></div>
        <div><dt>{readout.conditionLabel}</dt><dd>{readout.condition}</dd></div>
      </dl>}
      {fact.cell?.reasons[0] === undefined ? null : <p className="ds-monitor-feedback">{fact.cell.reasons[0]}</p>}
      {narrow ? <div className="ds-monitor-detail-actions"><button type="button" className="ds-monitor-quiet" onClick={closeRail}>收起依据</button></div> : null}
    </section>
  ) : (
    <DetailPanel
      detail={detail}
      loading={detailLoading}
      error={detailError}
      ruleKey={detailRule}
      onChooseRule={(next) => setDetailRule(next)}
      dates={detailDates}
      onChooseDate={(date) => {
        if (detailSummary !== undefined) openSummary(detailSummary, detailRule ?? undefined, date)
      }}
      previous={{ loading: false, error: null } as PreviousState}
      viewError={viewError}
      viewRetryable={viewRetryable}
      onRetryView={() => {
        const hit = (span?.hits ?? dayHits).find((item) => item.subjectId === (detail?.subjectId ?? '')
          && item.subjectKind === detail?.subjectKind)
        if (hit !== undefined) void openHit(hit, detailRule ?? undefined)
      }}
      busy={props.busy === true}
      starSecurity={detail !== null && starSecurity?.securityId === detail.securityId ? starSecurity : null}
      starLoading={starLoading}
      starError={starError}
      onOpenSecurityDetail={props.onOpenSecurityDetail}
      onPrepareReview={prepareReview}
      onStarsChanged={async () => {
        if (detail?.securityId != null) await loadStars(detail.securityId)
      }}
      {...(narrow ? { onClose: closeRail, inline: true } : {})}
    />
  )

  return (
    <div className="ds-monitor-page" ref={rootRef} role="region" aria-label="监控工作区"
      hidden={!props.active}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !railOpen) return
        event.stopPropagation()
        closeRail()
      }}>
      <header className="ds-monitor-head">
        <div className="ds-monitor-topbar">
          <nav className="ds-monitor-primary" aria-label="监控统计页面">
            {([
              ['board', '规则榜单'],
              ['rules', '规则分析'],
              ['business', '业务统计'],
              ['research', '研究成果'],
            ] as Array<[PageId, string]>).map(([id, label]) => (
              <button key={id} type="button" aria-current={page === id ? 'page' : undefined}
                onClick={() => { setCalendarOpen(false); setPage(id) }}>{label}</button>
            ))}
          </nav>
          <div className="ds-monitor-range">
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
                  latest={effectiveAnchor} rangeSupported evaluated={evaluatedDates} pending={status?.pendingDates}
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
            {page === 'business' || page === 'research' ? null : (
              <>
                <details className="ds-monitor-run">
                  <summary>评估详情</summary>
                  <div className="ds-monitor-run-body">
                    <span>{lastRunLabel(status)}</span>
                    <span>排队 {status?.queued ?? 0} 轮{status?.running === null || status?.running === undefined ? '' : ` · 正在评估 ${status.running.targetDates.join('、')}`}</span>
                    {status?.lastRun?.finishedAt === null || status?.lastRun?.finishedAt === undefined ? null : <span>完成于 {formatTime(status.lastRun.finishedAt)}</span>}
                    {runResult === null ? null : <span>{RUN_OUTCOME_LABELS[runResult.status] ?? '状态待确认'} · {runResult.targetDates.join('、')}</span>}
                    {evaluations.length === 0 ? null : (
                      <dl className="ds-monitor-run-counts" aria-label="本次评估回执">
                        <div><dt>覆盖交易日</dt><dd>{new Set(evaluations.map((item) => item.targetDate)).size}</dd></div>
                        <div><dt>已评估项</dt><dd>{evaluations.reduce((sum, item) => sum + item.evaluable, 0)}</dd></div>
                        <div><dt>新发布</dt><dd>{evaluations.filter((item) => item.status === 'published').length}</dd></div>
                        <div><dt>读回已有</dt><dd>{evaluations.filter((item) => item.status === 'reused').length}</dd></div>
                        <div><dt>规则命中</dt><dd>{evaluations.reduce((sum, item) => sum + item.matched, 0)}</dd></div>
                        <div><dt>数据不足</dt><dd>{evaluations.reduce((sum, item) => sum + item.insufficient, 0)}</dd></div>
                      </dl>
                    )}
                    {runProgress === null ? null : <span role="status">{runProgress}</span>}
                    <button type="button" className="ds-monitor-quiet" disabled={running || !evaluatedDates.includes(effectiveAnchor)}
                      title="重评当前选择的已评估交易日" onClick={() => void runEvaluation(false, 'date')}>重评所选日期</button>
                    {runNotice === null ? null : <span role="status">{runNotice}</span>}
                    {runError === null ? null : <span role="alert" className="is-error">{runError}</span>}
                    {runPending === null ? null : (
                      <button type="button" className="ds-monitor-quiet" disabled={running} onClick={() => void runEvaluation(true)}>用原请求核对评估结果</button>
                    )}
                  </div>
                </details>
                <button type="button" className="ds-monitor-primary-action"
                  disabled={running || props.busy === true || saveOpen || settingsOpen}
                  onClick={() => void runEvaluation(false, 'pending')}>{running ? '正在评估…' : '立即评估'}</button>
              </>
            )}
          </div>
        </div>
        {mode === 'custom' && page === 'board' ? <small>最多 {SPAN_DAY_LIMIT} 个已评估交易日</small> : null}
        {page === 'rules' && interval ? <small>规则分析按 {range.end} 查看单日结果。</small> : null}
        {page === 'business' || page === 'research' ? null : (
          <nav className="ds-monitor-rulebar" aria-label="规则范围">
            {(['', ...MONITOR_RULE_KEYS] as Array<'' | MonitorRuleKey>).map((key) => {
              const label = key === '' ? '全部规则' : shortRule(key)
              return (
                <button key={key} type="button" aria-pressed={ruleKey === key} title={key === '' ? '全部规则' : ruleName(key)}
                  onClick={() => chooseRule(key)} onKeyDown={(event) => {
                    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
                    const choices = [...(event.currentTarget.parentElement?.querySelectorAll('button') ?? [])]
                    const index = choices.indexOf(event.currentTarget)
                    event.preventDefault()
                    const target = choices[(index + (event.key === 'ArrowRight' ? 1 : choices.length - 1)) % choices.length]
                    if (target instanceof HTMLButtonElement) { target.focus(); target.click() }
                  }}>
                  {key === '' ? null : <b>{key}</b>}
                  <span>{label}</span>
                </button>
              )
            })}
          </nav>
        )}
        <h1 className="ds-monitor-sr-only">监控统计</h1>
      </header>

      {statusError === null ? null : (
        <p className="ds-monitor-feedback is-error" role="alert">
          评估状态读取失败：{readFailure(statusError, statusReadAt.current)}
          <button type="button" className="ds-monitor-quiet is-inline" onClick={() => void loadStatus()}>重新读取</button>
        </p>
      )}

      {page === 'board' && (running || runError !== null) ? (
        <p className={`ds-monitor-feedback${runError === null ? '' : ' is-error'}`} role={runError === null ? 'status' : 'alert'}>
          {running ? runProgress ?? '正在评估…' : runError}
        </p>
      ) : null}

      {page === 'board' ? (
        <>
          <div className="ds-monitor-viewbar">
            <div className="ds-monitor-seg" role="group" aria-label="展示方式">
              {([
                ['board', '榜单'],
                ['matrix', '矩阵'],
                ['brief', '简报'],
                ['stats', '统计'],
              ] as Array<[ViewId, string]>).map(([id, label]) => (
                <button key={id} type="button" aria-pressed={view === id} onClick={() => chooseView(id)}>{label}</button>
              ))}
            </div>
            {view === 'board' ? (
              <div className="ds-monitor-tools">
                <input type="search" aria-label="筛选主体" placeholder="名称或代码" value={query}
                  onChange={(event) => { setQuery(event.target.value); setOffset(0) }} />
                <label className="ds-monitor-check">
                  <input type="checkbox" checked={onlyPending}
                    onChange={(event) => { setOnlyPending(event.target.checked); setOffset(0) }} />
                  <span>仅待看</span>
                </label>
                {scopeSecurityId === '' ? null : (
                  <button type="button" className="ds-monitor-chip" onClick={() => { setScopeSecurityId(''); setOffset(0) }}>
                    证券 {scopeSecurityId} ×
                  </button>
                )}
                {scopeGroupId === '' ? null : (
                  <button type="button" className="ds-monitor-chip" onClick={() => { setScopeGroupId(''); setOffset(0) }}>
                    观察组 {groupOptions.find((group) => group.groupId === scopeGroupId)?.name ?? '名称待确认'} ×
                  </button>
                )}
                {pair === '' ? null : <button type="button" className="ds-monitor-chip" onClick={resetPage}>{pair.replace('+', ' × ')} ×</button>}
              </div>
            ) : null}
            <div className="ds-monitor-viewactions">
              {view === 'board' && ruleKey !== '' ? (
                <button type="button" className="ds-monitor-quiet" aria-pressed={settingsOpen}
                  onClick={() => setSettingsOpen((current) => !current)}>榜单设置</button>
              ) : null}
              {interval ? (
                <button type="button" className="ds-monitor-quiet" disabled={saving || props.busy === true} onClick={openSave}>
                  {saving ? '正在留存…' : '留存区间复盘'}
                </button>
              ) : null}
              {view === 'matrix' ? (
                <button type="button" className="ds-monitor-quiet" aria-pressed={transpose}
                  onClick={() => setTranspose((current) => !current)}>{transpose ? '主体为列' : '规则为列'} · 转置</button>
              ) : null}
            </div>
          </div>

          {saveOpen ? (
            <div className="ds-monitor-savebar">
              <label>复盘名称 <input type="text" maxLength={60} value={saveLabel} disabled={saving || savePending !== null}
                onChange={(event) => setSaveLabel(event.target.value)} /></label>
              <button type="button" className="ds-monitor-primary-action" disabled={saving} onClick={() => void saveReview()}>
                {saving ? '正在留存…' : savePending === null ? '留存本次复盘' : '用原请求核对复盘留存'}
              </button>
              <button type="button" className="ds-monitor-quiet" disabled={saving} onClick={() => { setSaveOpen(false); setSaveError(null) }}>取消</button>
            </div>
          ) : null}
          {saveError === null ? null : <p className="ds-monitor-feedback is-error" role="alert">{saveError}</p>}
          {!spanLoading || !interval || progress === null ? null : <p className="ds-monitor-caption" role="status">{progress}</p>}

          {readback !== null || readbackLoading || readbackError !== null ? (
            <SavedReviewPanel onOpenSecurityDetail={props.onOpenSecurityDetail} review={readback} loading={readbackLoading} error={readbackError}
              onClose={closeReadback} />
          ) : null}

          {settingsOpen && ruleKey !== '' ? (
            <section className="ds-monitor-settings" aria-label="榜单设置">
              <div className="ds-monitor-settings-head">
                <h2>榜单设置 · {ruleKey} {shortRule(ruleKey)}</h2>
                <p>只提交当前规则；保存后从下一次评估开始采用新设置。</p>
                <button type="button" className="ds-monitor-quiet" onClick={() => setDelegationOpen(true)}>发送到会话</button>
              </div>
              {rulesError === null ? null : <p className="ds-monitor-feedback is-error" role="alert">{rulesError}</p>}
              {rulesNotice === null ? null : <p className="ds-monitor-caption" role="status">{rulesNotice}</p>}
              {rules.filter((rule) => rule.ruleKey === ruleKey).map((rule) => (
                <RuleCard key={rule.ruleKey} rule={rule} disabled={false} groups={groupOptions}
                  groupsError={groupsError} onReloadGroups={loadGroups}
                  onChanged={async (result: MonitorRuleUpdateResult) => {
                    setRulesNotice(null)
                    notify(result.nextStep)
                    await Promise.all([loadRules(), loadStatus()])
                  }}
                  onReload={async () => { await loadRules(); await loadStatus() }}
                  onNotice={(message) => setRulesNotice(message)} />
              ))}
              {delegationOpen ? (
                <DeliverToSessionDialog scope={RULE_DELEGATION_SCOPE} source="monitoring-rules"
                  onClose={() => setDelegationOpen(false)}
                  onDelivered={async () => { await Promise.all([loadRules(), loadStatus()]) }} />
              ) : null}
            </section>
          ) : null}

          {view === 'stats' ? (
              <StatsView
                rule={ruleKey}
                interval={spanVariant === 'range'}
                anchor={effectiveAnchor}
                rangeLabel={rangeLabel(range.start, range.end)}
                days={statsDays}
                events={statsEvents}
                onOpenDay={openDay}
                loading={spanLoading}
                error={dataError}
              />
          ) : (
            <div className="ds-monitor-split">
              <div className="ds-monitor-main">
                {view === 'board' ? (
                  <BoardView
                    onOpenSecurityDetail={props.onOpenSecurityDetail}
                    rule={ruleKey}
                    interval={interval}
                    rows={pagedRows}
                    dates={rangeDays}
                    rangeLabel={rangeLabel(range.start, range.end)}
                    selected={selectedKey}
                    sort={sortKey}
                    ascending={ascending}
                    onSort={(key) => {
                      setOffset(0)
                      if (key === sortKey) setAscending((current) => !current)
                      else { setSort(key); setAscending(false) }
                    }}
                    onSelect={(row) => openSummary(row)}
                    inlineDetail={detailNode}
                    inlineKey={inlineKey}
                    loading={dataLoading}
                    error={dataError}
                    emptyCopy={emptyCopy}
                    total={boardRows.length}
                    offset={boardOffset}
                    limit={HIT_PAGE}
                    onPage={changeResultPage}
                  />
                ) : null}
                {view === 'matrix' ? (
                  <MatrixView
                    onOpenSecurityDetail={props.onOpenSecurityDetail}
                    rule={ruleKey}
                    interval={interval}
                    grid={grid}
                    gridLoading={gridLoading}
                    gridError={null}
                    rows={filteredSummaries}
                    subjects={gridSubjects}
                    offset={offset}
                    onPage={changeResultPage}
                    transpose={transpose}
                    selected={selectedKey}
                    selectedRule={detailRule}
                    onCell={openMatrixCell}
                    inlineDetail={detailNode}
                    inlineKey={inlineKey}
                    loading={dataLoading}
                    error={dataError}
                    emptyCopy={emptyCopy}
                  />
                ) : null}
                {view === 'brief' ? (
                  <BriefView
                    offset={offset}
                    onPage={changeResultPage}
                    onOpenSecurityDetail={props.onOpenSecurityDetail}
                    events={eventsInView}
                    rows={filteredSummaries}
                    rule={ruleKey}
                    interval={interval}
                    rangeLabel={rangeLabel(range.start, range.end)}
                    selected={selectedKey}
                    onSelect={openSummary}
                    inlineDetail={detailNode}
                    inlineKey={inlineKey}
                    loading={dataLoading}
                    error={dataError}
                    emptyCopy={emptyCopy}
                    coOccurrences={pairs}
                  />
                ) : null}
              </div>
              <aside className="ds-monitor-rail" aria-label="所选主体依据与同期业务">
                {showRail ? detailNode : previewRow !== undefined ? (
                  <EvidencePreview onOpenSecurityDetail={props.onOpenSecurityDetail} event={previewRow.lead} onOpen={() => openSummary(previewRow)} />
                ) : !narrow && view !== 'board' ? (
                  <section className="ds-monitor-detail is-bare" aria-label="命中依据">
                    <p className="ds-monitor-feedback">{view === 'matrix' ? '选择矩阵格子查看依据。' : '展开简报条目查看依据。'}</p>
                  </section>
                ) : null}
                {ruleKey === '' && (interval || view !== 'board') ? (
                  <CoOccurrencePanel pairs={pairs} active={pair} onToggle={key => { closeRail(); setOffset(0); setPair(pair === key ? '' : key) }} />
                ) : null}
                <BusinessSummaryCard summary={businessSummary} rangeLabel={rangeLabel(range.start, range.end)}
                  error={businessError} onOpen={() => openBusinessStats(range.start, range.end)} />
                <SavedReviewsCard reviews={reviews} onPage={loadReviews} loading={reviews === null && reviewsError === null}
                  error={reviewsError} readingId={readbackLoading ? 'reading' : null}
                  onOpen={(review) => void openSavedReview(review)}
                  onStats={(review) => openBusinessStats(review.startDate, review.endDate)} />
              </aside>
            </div>
          )}
        </>
      ) : null}

      {/* 业务统计常驻，保留用户选择的粒度与明细；离开页签只隐藏。 */}
      <div hidden={page !== 'business'}>
        <BusinessStats active={props.active && page === 'business'} {...(props.factsToken === undefined ? {} : { factsToken: props.factsToken })}
          range={range} prefill={statsPrefill} onBackToReview={() => { setPage('board'); setView('brief'); setOffset(0) }}
          {...(props.onOpenSecurityDetail === undefined ? {} : { onOpenSecurityDetail: props.onOpenSecurityDetail })} />
      </div>

      {page === 'rules' ? (
        <RuleAnalysis day={range.end} ruleKey={ruleKey} rules={rules} status={status}
          groupOptions={groupOptions} factsToken={props.factsToken ?? 0}
          onOpenDay={(day) => openDay(day)}
          onOpenRule={(next) => { chooseRule(next); setPage('board'); setView('board') }} />
      ) : null}
      <div hidden={page !== 'research'}>
        <ResearchWorkspace range={researchAll ? null : range} active={props.active && page === 'research'} factsToken={props.factsToken ?? 0} />
      </div>
    </div>
  )
}

/** 区间里某个主体的摘要（保留给测试与后续面板复用）。 */
export function findSummary(rows: readonly SubjectSummary[], key: string): SubjectSummary | null {
  return rows.find((row) => subjectKeyOfRow(row) === key) ?? null
}

/** 提示行的未读/新增文案；导出给渲染测试直接断言语义。 */
export { viewedLabel }

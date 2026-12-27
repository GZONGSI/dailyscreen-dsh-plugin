/**
 * 监控工作台的业务统计视图（工单 04）：导入、归类与观察组的日/周/月统计。
 *
 * 三类统计共用同一日期范围与分桶；折线看期末走势、分组柱比较各期动作量、饼图看
 * 单一时点的状态分布。点统计数字或图表项按同一条件读取批次、证券或动作明细。
 * 数据全部来自 Core 的只读查询；这里不写业务事实、不推进任何浏览游标。
 * @module client/business-stats
 */

import { renderPager } from './pagination.tsx'
import * as React from 'react'
import { GroupColors, GroupMark } from './group-colors.tsx'

import { candidateStateName } from './labels.ts'
import { formatTime } from './time.ts'

import type { ObservationGroup } from '../contracts/api.ts'
import {
  STATS_ACTION_LABELS,
  STATS_CLASSIFICATION_ACTION_KEYS,
  STATS_STATE_KEYS,
  STATS_STATE_LABELS,
  type BusinessStatsView,
  type StatsClassificationActionKey,
  type StatsClassificationDetailKind,
  type StatsClassificationItemsView,
  type StatsClassificationItem,
  type StatsGranularity,
  type StatsImportItem,
  type StatsImportItemsView,
  type StatsImportMetric,
  type StatsObservationItem,
  type StatsObservationItemsView,
  type StatsObservationKind,
  type StatsPeriod,
  type StatsStateKey,
} from '../contracts/statistics.ts'
import * as api from './api.ts'
import { messageOf } from './error.ts'
import { ObservationMarketOverview } from './observation-market-overview.tsx'
import { AttachReferenceButton } from './reference.tsx'
import { BarChart, LineChart, PieChart } from './stats-charts.tsx'
import { resolveStatsPalette } from './stats-options.ts'
import { badge, button, card, cardHeader, cardTitle, color, metricColor, errorText, note, row, stack, table, td, th, mono, textSize } from './theme.ts'
import { useThemeVersion } from './theme-watch.ts'
import type { Catalog } from './hub-model.ts'
import { BusinessOverview, SamePeriod, type OpenPeriod } from './business-overview.tsx'
import { BusinessRecords } from './business-records.tsx'
import { BatchDialog } from './security-evidence.tsx'

/** 明细每页条数；与 Core 默认页一致。 */
const DETAIL_PAGE = 50
/** 默认看最近 30 天。 */
const DEFAULT_DAYS = 30
const GRANULARITY_LABELS: Record<StatsGranularity, string> = {
  day: '日',
  week: '周',
  month: '月',
}
const IMPORT_METRIC_LABELS: Record<StatsImportMetric, string> = {
  batches: '发布批次',
  selections: '按日去重导入',
  securities: '去重证券',
  'first-selections': '首次导入',
  'repeat-selections': '跨日再次导入',
  'multi-selections': '区间内多日导入',
  'multi-source': '同日多批次证券',
  sources: '按批次去重导入',
  duplicates: '批次内重复行',
}

/** 观察关系事件的内部原因 → 给人看的说明。 */
const MEMBERSHIP_REASON_LABELS: Record<string, string> = {
  observe: '加入观察',
  'membership.save': '编辑观察关系',
  leave: '移出观察组',
  'group.delete': '删除观察组',
  legacy: '历史关系',
}

/** 导入分组柱的系列顺序 → 点开后读取的明细指标。 */
const IMPORT_BAR_METRICS: StatsImportMetric[] = [
  'batches',
  'selections',
  'first-selections',
  'repeat-selections',
]

/** 归类分组柱的系列顺序 → 点开后筛选的动作；最后一个是合并后的其他动作。 */
const CLASSIFICATION_BAR_ACTIONS: StatsClassificationActionKey[] = [
  'later',
  'dismissed',
  'observed',
  'reopened',
  'cleared',
  'other',
]

const OTHER_ACTIONS = ['reclassified', 'skipped', 'left_groups', 'other'] as const

type Domain = 'overview' | 'import' | 'classification' | 'observation'

type DetailRequest =
  | { domain: 'import'; metric: StatsImportMetric; range?: { start: string; end: string } }
  | {
    domain: 'classification'
    kind: StatsClassificationDetailKind
    action?: string
    state?: string
    stateAt?: string
    range?: { start: string; end: string }
  }
  | {
    domain: 'observation'
    kind: StatsObservationKind
    groupId?: string
    stateAt?: string
    range?: { start: string; end: string }
  }

interface DetailState {
  title: string
  request: DetailRequest
  range: { start: string; end: string }
  view: StatsImportItemsView | StatsClassificationItemsView | StatsObservationItemsView | null
  offset: number
  loading: boolean
  error: string | null
}

export interface BusinessStatsProps {
  catalog?: Catalog
  onPeriod?: OpenPeriod
  /** 页签是否可见；隐藏时停止读取与轮询。 */
  active: boolean
  /** 工作台业务事实版本；变化时回读统计。 */
  factsToken?: number
  range?: { start: string; end: string }
  /**
   * 外部带入的日期范围。`nonce` 变化时提示来源，顶部的共享范围优先。
   */
  prefill?: { startDate: string; endDate: string; nonce: number } | null
  /** 打开独立「证券详情」（Q47）：不切换页签，也不写浏览位置；未提供时不显示证券按钮。 */
  onOpenSecurityDetail?: (securityId: string) => void
}

/** 北京时间今天（`YYYY-MM-DD`）。 */
function beijingToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date())
}

function shiftDate(value: string, days: number): string {
  const date = new Date(`${value}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

function periodRange(period: StatsPeriod): string {
  return period.start === period.end ? period.start : `${period.start} 至 ${period.end}`
}

/** 简表：标签与数值；数字可由调用方包成按钮。 */
function MetricCard(props: {
  label: string
  value: number | null
  hint?: string
  tone?: keyof typeof metricColor
  onClick?: () => void
}): React.ReactElement {
  const content = (
    <>
      <span style={note}>{props.label}</span>
      <strong style={{ fontSize: textSize.headline, lineHeight: 1.1, color: props.tone && props.value ? metricColor[props.tone] : undefined }}>
        {props.value === null ? '未知' : props.value}
      </strong>
      {props.hint === undefined ? null : (
        <span style={{ ...note, whiteSpace: 'normal' }}>{props.hint}</span>
      )}
    </>
  )
  if (props.onClick === undefined) return <div>{content}</div>
  return (
    <button type="button" onClick={props.onClick} aria-description="点开构成明细">
      {content}
    </button>
  )
}

function coverageLine(label: string, coverage: { complete: boolean; note: string }): React.ReactElement {
  return (
    <span style={{ ...note, color: coverage.complete ? color.muted : color.warn }}>
      {label}：{coverage.note}
    </span>
  )
}

export function BusinessStats(props: BusinessStatsProps): React.ReactElement {
  const startDate = props.range?.start ?? props.prefill?.startDate ?? shiftDate(beijingToday(), -(DEFAULT_DAYS - 1))
  const endDate = props.range?.end ?? props.prefill?.endDate ?? beijingToday()
  const [granularity, setGranularity] = React.useState<StatsGranularity>('day')
  const [domain, setDomain] = React.useState<Domain>(props.onPeriod?'overview':'import')
  const [periodKey, setPeriodKey]=React.useState('')
  const [planId,setPlanId]=React.useState('')
  const [batchId,openBatch]=React.useState('')
  const [history,openHistory]=React.useState<{id:string;name:string}>()
  const [observationView, setObservationView] = React.useState<'operations' | 'market'>('operations')
  const groupColors = React.useContext(GroupColors)
  const [chosenGroup, setGroupId] = React.useState('')
  const groupId = domain==='observation'?chosenGroup:''
  const [summary, setSummary] = React.useState<{ key: string; view: BusinessStatsView } | null>(null)
  const summaryKey = JSON.stringify([startDate, endDate, granularity, groupId])
  const view = summary?.key === summaryKey ? summary.view : null
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [statePeriodKey, setStatePeriodKey] = React.useState('')
  const [detail, setDetail] = React.useState<DetailState | null>(null)
  const detailOrigin = React.useRef<HTMLElement | null>(null)
  const focusDetail = React.useCallback((element: HTMLButtonElement | null) => {
    element?.focus()
  }, [])
  const detailFilters = detail === null ? null : { statistics: {
    ...detail.range,
    ...('stateAt' in detail.request && detail.request.stateAt !== undefined ? { stateAt: detail.request.stateAt } : {}),
  } }
  const seq = React.useRef(0)
  const detailSeq = React.useRef(0)
  const factsSeen = React.useRef(props.factsToken ?? 0)
  const detailFactsSeen = React.useRef(props.factsToken ?? 0)
  const prefillSeen = React.useRef<number | null>(null)

  // 关闭明细同时作废在途请求：迟到响应不能把用户已关闭的列表重新打开。
  const closeDetail = React.useCallback((): void => {
    detailSeq.current += 1
    setDetail(null)
    openHistory(undefined)
    openBatch('')
  }, [])

  React.useEffect(() => {
    closeDetail()
    setPeriodKey('')
  }, [startDate, endDate, granularity, closeDetail])

  React.useEffect(() => {
    if (!props.active || props.prefill == null) return
    if (prefillSeen.current === props.prefill.nonce) return
    prefillSeen.current = props.prefill.nonce
    closeDetail()
  }, [props.active, props.prefill, closeDetail])

  const load = React.useCallback(async (): Promise<void> => {
    const token = ++seq.current
    if (startDate === '' || endDate === '') {
      setError(null)
      setLoading(false)
      return
    }
    if (startDate > endDate) {
      setError('起始日不能晚于结束日。')
      setLoading(false)
      return
    }
    setError(null)
    setLoading(true)
    try {
      const next = await api.fetchBusinessStats({
        start: startDate,
        end: endDate,
        granularity,
        ...(groupId === '' ? {} : { groupId }),
      })
      if (token !== seq.current) return
      setSummary({ key: summaryKey, view: next })
      setError(null)
      setStatePeriodKey((current) => (
        next.periods.some((period) => period.key === current)
          ? current
          : (next.periods[next.periods.length - 1]?.key ?? '')
      ))
      // 组筛选指向已不存在的组时回到全体，避免空图表难解释。
      if (groupId !== '' && !next.observation.totals.groups.some((row) => row.groupId === groupId)) {
        setGroupId('')
      }
    } catch (cause) {
      if (token === seq.current) {
        setError(messageOf(cause))
        setSummary(null)
      }
    } finally {
      if (token === seq.current) setLoading(false)
    }
  }, [startDate, endDate, granularity, groupId, summaryKey])

  React.useEffect(() => {
    if (!props.active) return
    void load()
  }, [props.active, startDate, endDate, granularity, groupId, load])

  // 业务事实变化时回读；只有页签可见才发请求。
  React.useEffect(() => {
    if (!props.active) return
    const token = props.factsToken ?? 0
    if (token === factsSeen.current) return
    factsSeen.current = token
    void load()
  }, [props.active, props.factsToken, load])

  const loadDetail = React.useCallback(async (
    request: DetailRequest,
    title: string,
    offset: number,
  ): Promise<void> => {
    if (startDate === '' || endDate === '') return
    const range = request.range ?? { start: startDate, end: endDate }
    const token = ++detailSeq.current
    if (offset === 0 && typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      && document.activeElement.closest('.ds-stats-summary') !== null) detailOrigin.current = document.activeElement
    setDetail((current) => ({
      title,
      request,
      range,
      view: current !== null && current.title === title ? current.view : null,
      offset,
      loading: true,
      error: null,
    }))
    try {
      let next: DetailState['view'] = null
      if (request.domain === 'import') {
        next = await api.fetchStatsImportItems({
          start: range.start,
          end: range.end,
          metric: request.metric,
          offset,
          limit: DETAIL_PAGE,
        })
      } else if (request.domain === 'classification') {
        next = await api.fetchStatsClassificationItems({
          start: range.start,
          end: range.end,
          kind: request.kind,
          ...(request.action === undefined ? {} : { action: request.action }),
          ...(request.state === undefined ? {} : { state: request.state }),
          ...(request.stateAt === undefined ? {} : { stateAt: request.stateAt }),
          offset,
          limit: DETAIL_PAGE,
        })
      } else {
        const scopedGroup = request.groupId ?? (groupId === '' ? undefined : groupId)
        next = await api.fetchStatsObservationItems({
          start: range.start,
          end: range.end,
          kind: request.kind,
          ...(scopedGroup === undefined ? {} : { groupId: scopedGroup }),
          ...(request.stateAt === undefined ? {} : { stateAt: request.stateAt }),
          offset,
          limit: DETAIL_PAGE,
        })
      }
      if (token !== detailSeq.current) return
      setDetail({ title, request, range, view: next, offset, loading: false, error: null })
    } catch (cause) {
      if (token !== detailSeq.current) return
      setDetail({ title, request, range, view: null, offset, loading: false, error: messageOf(cause) })
    }
  }, [startDate, endDate, groupId])

  React.useEffect(() => {
    if (!props.active) return
    const token = props.factsToken ?? 0
    if (token === detailFactsSeen.current) return
    detailFactsSeen.current = token
    if (detail !== null) void loadDetail(detail.request, detail.title, detail.offset)
  }, [props.active, props.factsToken, detail, loadDetail])

  const openImport = (metric: StatsImportMetric, period?: StatsPeriod): void => {
    const range = period === undefined ? undefined : { start: period.start, end: period.end }
    void loadDetail(
      { domain: 'import', metric, ...(range === undefined ? {} : { range }) },
      `导入 · ${IMPORT_METRIC_LABELS[metric]}${period === undefined ? '' : ` · ${periodRange(period)}`}`,
      0,
    )
  }

  const openActions = (action?: string, period?: StatsPeriod): void => {
    const label = action === undefined
      ? '归类动作'
      : `归类动作 · ${STATS_ACTION_LABELS[action as keyof typeof STATS_ACTION_LABELS] ?? '状态待确认'}`
    const range = period === undefined ? undefined : { start: period.start, end: period.end }
    void loadDetail(
      {
        domain: 'classification',
        kind: 'actions',
        ...(action === undefined ? {} : { action }),
        ...(range === undefined ? {} : { range }),
      },
      `${label}${period === undefined ? '' : ` · ${periodRange(period)}`}`,
      0,
    )
  }

  const openStates = (state: StatsStateKey, stateAt: string): void => {
    void loadDetail(
      { domain: 'classification', kind: 'states', state, stateAt },
      `期末状态 · ${STATS_STATE_LABELS[state]} · ${stateAt}`,
      0,
    )
  }

  const openBacklog = (period: StatsPeriod): void => {
    void loadDetail(
      {
        domain: 'classification',
        kind: 'backlog',
        stateAt: period.end,
        range: { start: period.start, end: period.end },
      },
      `期末待归类与稍后处理 · ${periodRange(period)}`,
      0,
    )
  }

  const openClassificationList = (kind: 'securities' | 'enqueued',period?:StatsPeriod): void => {
    const labels = { securities: '归类涉及证券', enqueued: '首次入队候选' } as const
    void loadDetail({ domain: 'classification', kind,range:period && {start:period.start,end:period.end} }, labels[kind], 0)
  }

  const openObservation = (kind: StatsObservationKind, period?: StatsPeriod): void => {
    const labels: Record<StatsObservationKind, string> = {
      joins: '观察组加入',
      leaves: '观察组移出',
      moved: '跨组移动',
      members: '期末观察证券',
    }
    const range = period === undefined ? undefined : { start: period.start, end: period.end }
    void loadDetail(
      { domain: 'observation', kind, ...(range === undefined ? {} : { range }) },
      `${labels[kind]}${period === undefined ? '' : ` · ${periodRange(period)}`}`,
      0,
    )
  }

  /** 某一期末仍在观察范围的证券；与期末人数卡片、折线和饼图共用同一时点。 */
  const openObservationMembers = (period?: StatsPeriod, scopedGroupId?: string): void => {
    const stateAt = period?.end ?? endDate
    const group = scopedGroupId ?? (groupId === '' ? undefined : groupId)
    const groupName = group === undefined
      ? '全部观察组'
      : (view?.observation.totals.groups.find((row) => row.groupId === group)?.name ?? group)
    const range = period === undefined ? undefined : { start: period.start, end: period.end }
    void loadDetail(
      {
        domain: 'observation',
        kind: 'members',
        ...(group === undefined ? {} : { groupId: group }),
        stateAt,
        ...(range === undefined ? {} : { range }),
      },
      `期末观察证券 · ${groupName} · ${stateAt}`,
      0,
    )
  }

  const activePeriod = view?.periods.find((period) => period.key === statePeriodKey) ?? null
  const pieDay = activePeriod?.end
  const pieQueryKey = props.active && domain === 'observation' && pieDay !== undefined
    && view?.observation.groupsSeriesOmitted === true
    ? JSON.stringify([pieDay, groupId, view.generatedAt])
    : null
  const [pieSnapshot, setPieSnapshot] = React.useState<{
    key: string
    groups: BusinessStatsView['observation']['totals']['groups']
    error?: string
  } | null>(null)
  React.useEffect(() => {
    if (pieQueryKey === null || pieDay === undefined) return
    let current = true
    void api.fetchBusinessStats({
      start: pieDay,
      end: pieDay,
      granularity: 'day',
      ...(groupId === '' ? {} : { groupId }),
    }).then(
      (result) => {
        if (current) setPieSnapshot({ key: pieQueryKey, groups: result.observation.totals.groups })
      },
      (cause: unknown) => {
        if (current) setPieSnapshot({ key: pieQueryKey, groups: [], error: messageOf(cause) })
      },
    )
    return () => { current = false }
  }, [pieQueryKey, pieDay, groupId])
  const pieState = pieSnapshot?.key === pieQueryKey ? pieSnapshot : null
  // 主题变化后重新取一次色板，下面的图表随 palette 重建选项。
  const themeVersion = useThemeVersion()
  const palette = React.useMemo(() => resolveStatsPalette(), [view?.generatedAt, themeVersion])
  const periods = view?.periods ?? []
  const partialPeriods = periods.filter((period) => period.partial)

  const importBarSeries = view === null ? [] : [
    { key: 'batches', label: '发布批次', values: view.import.series.map((entry) => entry.batches) },
    { key: 'selections', label: '按日去重导入', values: view.import.series.map((entry) => entry.selections) },
    { key: 'first', label: '首次导入', values: view.import.series.map((entry) => entry.firstSelections) },
    { key: 'repeat', label: '跨日再次导入', values: view.import.series.map((entry) => entry.repeatSelections) },
  ]
  const importLine = view === null ? [] : view.import.series.map((entry, index) => ({
    key: periods[index]?.key ?? entry.periodKey,
    label: periods[index]?.label ?? entry.periodKey,
    value: entry.securities,
  }))

  const classificationBarSeries = view === null ? [] : [
    { key: 'later', label: '稍后处理', values: view.classification.series.map((entry) => entry.byAction.later) },
    { key: 'dismissed', label: '暂不关注', values: view.classification.series.map((entry) => entry.byAction.dismissed) },
    { key: 'observed', label: '加入观察', values: view.classification.series.map((entry) => entry.byAction.observed) },
    { key: 'reopened', label: '重新入队', values: view.classification.series.map((entry) => entry.byAction.reopened) },
    { key: 'cleared', label: '清理出池', values: view.classification.series.map((entry) => entry.byAction.cleared) },
    {
      key: 'other',
      label: '其他动作',
      values: view.classification.series.map((entry) => (
        OTHER_ACTIONS.reduce((sum, key) => sum + entry.byAction[key], 0)
      )),
    },
  ]
  const classificationLine = view === null ? [] : view.classification.series.map((entry, index) => ({
    key: periods[index]?.key ?? entry.periodKey,
    label: periods[index]?.label ?? entry.periodKey,
    value: entry.states === null ? null : entry.states.pending + entry.states.later,
  }))

  const observationBarSeries = view === null ? [] : [
    { key: 'joins', label: '加入', values: view.observation.series.map((entry) => entry.joins) },
    { key: 'leaves', label: '移出', values: view.observation.series.map((entry) => entry.leaves) },
  ]
  const observationLine = view === null ? [] : view.observation.series.map((entry, index) => ({
    key: periods[index]?.key ?? entry.periodKey,
    label: periods[index]?.label ?? entry.periodKey,
    value: entry.endSecurities,
  }))

  const periodEndGroups = (() => {
    if (view === null || activePeriod === null) return []
    const entry = view.observation.series.find((item) => item.periodKey === activePeriod.key)
    if (entry === undefined) return []
    const groups = view.observation.groupsSeriesOmitted ? (pieState?.groups ?? []) : entry.groups
    return groups
      .filter((group) => group.endMembers !== null && group.endMembers > 0)
      .map((group) => ({
        key: group.groupId,
        label: group.name,
        ...(groupColors[group.groupId] && { color: groupColors[group.groupId] }),
        value: group.endMembers ?? 0,
      }))
  })()

  const classificationPieSlices = (() => {
    if (view === null || activePeriod === null) return []
    const entry = view.classification.series.find((item) => item.periodKey === activePeriod.key)
    if (entry === undefined || entry.states === null) return []
    return STATS_STATE_KEYS
      .map((key) => ({ key, label: STATS_STATE_LABELS[key], value: entry.states?.[key] ?? 0 }))
      .filter((slice) => slice.value > 0)
  })()

  const groupRows = summary?.view.observation.totals.groups ?? []
  const groupOptions: ObservationGroup[] = groupRows.map((group) => ({
    groupId: group.groupId,
    name: group.name,
    isDefault: false,
    revision: 0,
    createdAt: '',
    memberCount: group.endMembers ?? 0,
  }))

  const importTotals = view?.import.totals ?? null
  const showDetail = detail !== null
  const chosenPeriod=periods.find(p=>p.key===periodKey)
  const stateAt=detail && 'stateAt' in detail.request ? detail.request.stateAt:undefined
  const recordEnd=stateAt??detail?.range.end??endDate
  const periodRangeForPlan=detail?{start:detail.range.start,end:recordEnd}:chosenPeriod??view?.range
  const stockName=(item:{name:string;securityId:string|null})=><>
    {securityName(item,props.onOpenSecurityDetail)}
    {item.securityId && <button className="ds-monitor-security-name bs-history" type="button"
      aria-label={'查看'+(item.name||item.securityId)+'的业务记录'}
      onClick={()=>openHistory({id:item.securityId!,name:item.name})}>业务记录</button>}
  </>
  const batchLink=(id:string)=><button className="ds-monitor-security-name bs-batch" onClick={()=>openBatch(id)}>{id}</button>

  const renderImportDetail = (data: StatsImportItemsView): React.ReactElement => {
    if (data.total === 0) return <span style={note}>这个指标在所选范围与分桶内没有记录。</span>
    if (data.metric === 'batches') {
      return (
        <div style={{ overflow: 'auto' }}>
          <table style={table}>
            <thead><tr>
              <th style={th}>导入日</th><th style={th}>批次</th><th style={th}>来源</th><th style={th}>类型</th>
              <th style={th}>解析</th><th style={th}>唯一</th><th style={th}>识别</th><th style={th}>新增</th>
              <th style={th}>合并</th><th style={th}>重新入队</th><th style={th}>重复行</th>
            </tr></thead>
            <tbody>
              {data.items.map((item) => item.kind === 'batch' ? (
                <tr key={item.batchId}>
                  <td style={td}>{item.importDate}</td>
                  <td style={{ ...td, ...mono }}>{batchLink(item.batchId)}</td>
                  <td style={td}>{item.sourceName}</td>
                  <td style={td}>{item.sourceKind}</td>
                  <td style={td}>{item.parsedCount}</td>
                  <td style={td}>{item.uniqueCount}</td>
                  <td style={td}>{item.recognizedCount}</td>
                  <td style={td}>{item.newCount}</td>
                  <td style={td}>{item.mergedCount}</td>
                  <td style={td}>{item.reopenedCount}</td>
                  <td style={td}>{item.duplicateRows}</td>
                </tr>
              ) : null)}
            </tbody>
          </table>
        </div>
      )
    }
    if (data.metric === 'sources') {
      return (
        <div style={{ overflow: 'auto' }}>
          <table style={table}>
            <thead><tr><th style={th}>导入日</th><th style={th}>证券</th><th style={th}>名称</th><th style={th}>来源</th><th style={th}>批次</th></tr></thead>
            <tbody>
              {data.items.map((item, index) => item.kind === 'source' ? (
                <tr key={`${item.securityId}:${item.batchId}:${index}`}>
                  <td style={td}>{item.importDate}</td>
                  <td style={td}>{item.code}
                    <AttachReferenceButton securityId={item.securityId} code={item.code} name={item.name} source="candidate-list" filters={detailFilters} hideUnavailable />
                  </td>
                  <td style={td}>{stockName(item)}</td>
                  <td style={td}>{item.sourceName || '—'}</td>
                  <td style={{ ...td, ...mono }}>{batchLink(item.batchId)}</td>
                </tr>
              ) : null)}
            </tbody>
          </table>
        </div>
      )
    }
    if (data.metric === 'duplicates') {
      return (
        <div style={{ overflow: 'auto' }}>
          <table style={table}>
            <thead><tr><th style={th}>导入日</th><th style={th}>批次</th><th style={th}>来源</th><th style={th}>行号</th><th style={th}>原始值</th><th style={th}>代码</th><th style={th}>原因</th></tr></thead>
            <tbody>
              {data.items.map((item, index) => item.kind === 'duplicate' ? (
                <tr key={`${item.batchId}:${item.rowNo}:${index}`}>
                  <td style={td}>{item.importDate}</td>
                  <td style={{ ...td, ...mono }}>{batchLink(item.batchId)}</td>
                  <td style={td}>{item.sourceName}</td>
                  <td style={td}>{item.rowNo + 1}</td>
                  <td style={td}>{item.rawCode}</td>
                  <td style={td}>{item.code}</td>
                  <td style={td}>{item.reason ?? '批次内重复'}</td>
                </tr>
              ) : null)}
            </tbody>
          </table>
        </div>
      )
    }
    if (data.metric === 'securities') {
      return (
        <div style={{ overflow: 'auto' }}>
          <table style={table}>
            <thead><tr><th style={th}>证券</th><th style={th}>名称</th><th style={th}>首次导入</th><th style={th}>导入日期</th><th style={th}>导入批次</th></tr></thead>
            <tbody>
              {data.items.map((item) => item.kind === 'security' ? (
                <tr key={item.securityId}>
                  <td style={td}>
                    {props.onOpenSecurityDetail === undefined ? item.code : (
                      <button type="button" style={button(false)} onClick={() => props.onOpenSecurityDetail?.(item.securityId)}>
                        {item.code}
                      </button>
                    )}
                    <AttachReferenceButton securityId={item.securityId} code={item.code} name={item.name} source="candidate-list" filters={detailFilters} hideUnavailable />
                  </td>
                  <td style={td}>{stockName(item)}</td>
                  <td style={td}>{item.firstSelectedOn ?? '—'}</td>
                  <td style={td}>{item.dates.join('、')}</td>
                  <td style={td}>{item.sourceCount}</td>
                </tr>
              ) : null)}
            </tbody>
          </table>
        </div>
      )
    }
    if (data.metric === 'multi-selections') {
      return (
        <div style={{ overflow: 'auto' }}>
          <table style={table}>
            <thead><tr><th style={th}>证券</th><th style={th}>名称</th><th style={th}>导入日期</th><th style={th}>导入天数</th></tr></thead>
            <tbody>
              {data.items.map((item) => item.kind === 'security' ? (
                <tr key={item.securityId}>
                  <td style={td}>
                    {props.onOpenSecurityDetail === undefined ? item.code : (
                      <button type="button" style={button(false)} onClick={() => props.onOpenSecurityDetail?.(item.securityId)}>
                        {item.code}
                      </button>
                    )}
                  </td>
                  <td style={td}>{stockName(item)}</td>
                  <td style={td}>{item.dates.join('、')}</td>
                  <td style={td}>{item.selectionCount}</td>
                </tr>
              ) : null)}
            </tbody>
          </table>
        </div>
      )
    }
    return (
      <div style={{ overflow: 'auto' }}>
        <table style={table}>
          <thead><tr><th style={th}>导入日</th><th style={th}>证券</th><th style={th}>名称</th><th style={th}>首次导入</th><th style={th}>区间导入天数</th><th style={th}>来源</th></tr></thead>
          <tbody>
            {data.items.map((item, index) => item.kind === 'selection' ? (
              <tr key={`${item.securityId}:${item.importDate}:${index}`}>
                <td style={td}>{item.importDate}</td>
                <td style={td}>
                  {props.onOpenSecurityDetail === undefined ? item.code : (
                    <button type="button" style={button(false)} onClick={() => props.onOpenSecurityDetail?.(item.securityId)}>
                      {item.code}
                    </button>
                  )}
                </td>
                <td style={td}>{stockName(item)}</td>
                <td style={td}>{item.firstSelectedOn ?? '—'}</td>
                <td style={td}>{item.selectionCount}</td>
                <td style={td}>{item.sourceCount}（{item.sources.map((source) => source.sourceName || source.batchId).join('、') || '—'}）</td>
              </tr>
            ) : null)}
          </tbody>
        </table>
      </div>
    )
  }

  const renderClassificationDetail = (data: StatsClassificationItemsView): React.ReactElement => {
    if (data.total === 0) return <span style={note}>这个条件在所选时点没有记录。</span>
    return (
      <div style={{ overflow: 'auto' }}>
        <table style={table}>
          <thead>
            {data.kind === 'actions' ? (
              <tr><th style={th}>操作时间</th><th style={th}>证券</th><th style={th}>名称</th><th style={th}>动作</th><th style={th}>状态变化</th><th style={th}>操作者</th></tr>
            ) : data.kind === 'securities' ? (
              <tr><th style={th}>证券</th><th style={th}>名称</th><th style={th}>动作数</th><th style={th}>最后动作</th><th style={th}>最后时间</th><th style={th}>当前状态</th></tr>
            ) : data.kind === 'enqueued' ? (
              <tr><th style={th}>首次入队</th><th style={th}>证券</th><th style={th}>名称</th><th style={th}>期末状态</th><th style={th}>队位</th></tr>
            ) : (
              <tr><th style={th}>证券</th><th style={th}>名称</th><th style={th}>状态</th><th style={th}>自</th><th style={th}>队位</th></tr>
            )}
          </thead>
          <tbody>
            {data.items.map((item) => renderClassificationRow(item))}
          </tbody>
        </table>
      </div>
    )
  }

  const renderClassificationRow = (item: StatsClassificationItem): React.ReactElement => {
    const security = (
      <td style={td}>
        {props.onOpenSecurityDetail === undefined ? item.code : (
          <button type="button" style={button(false)} onClick={() => props.onOpenSecurityDetail?.(item.securityId)}>
            {item.code}
          </button>
        )}
        <AttachReferenceButton securityId={item.securityId} code={item.code} name={item.name} source="candidate-list" filters={detailFilters} hideUnavailable />
      </td>
    )
    if (item.kind === 'action') {
      return (
        <tr key={`${item.candidateId}:${item.actedAt}:${item.action}`}>
          <td style={td}>{formatTime(item.actedAt)}</td>
          {security}
          <td style={td}>{stockName(item)}</td>
          <td style={td}>{STATS_ACTION_LABELS[item.action] ?? '状态待确认'}</td>
          <td style={td}>{candidateStateName(item.fromState)} → {candidateStateName(item.toState)}</td>
          <td style={td}>{item.actorId || '—'}</td>
        </tr>
      )
    }
    if (item.kind === 'security') {
      return (
        <tr key={`${item.securityId}:${item.lastActedAt}`}>
          {security}
          <td style={td}>{stockName(item)}</td>
          <td style={td}>{item.actions}</td>
          <td style={td}>{STATS_ACTION_LABELS[item.lastAction] ?? '状态待确认'}</td>
          <td style={td}>{formatTime(item.lastActedAt)}</td>
          <td style={td}>{STATS_STATE_LABELS[item.state as StatsStateKey] ?? '状态待确认'}</td>
        </tr>
      )
    }
    if (item.kind === 'enqueued') {
      return (
        <tr key={`${item.candidateId}:${item.firstSeen}`}>
          <td style={td}>{item.firstSeen}</td>
          {security}
          <td style={td}>{stockName(item)}</td>
          <td style={td}>{item.state === null ? '未知' : STATS_STATE_LABELS[item.state]}</td>
          <td style={td}>{item.queueOrder}</td>
        </tr>
      )
    }
    return (
      <tr key={`${item.candidateId}:${item.since}`}>
        {security}
        <td style={td}>{stockName(item)}</td>
        <td style={td}>{STATS_STATE_LABELS[item.state] ?? '状态待确认'}</td>
        <td style={td}>{item.since}</td>
        <td style={td}>{item.queueOrder}</td>
      </tr>
    )
  }

  const renderObservationDetail = (data: StatsObservationItemsView): React.ReactElement => {
    if (data.total === null) return <span style={note}>{data.nextStep}</span>
    if (data.total === 0) return <span style={note}>这个条件在所选范围与分桶内没有记录。</span>
    return (
      <div style={{ overflow: 'auto' }}>
        <table style={table}>
          <thead>
            {data.kind === 'moved' ? (
              <tr><th style={th}>证券</th><th style={th}>名称</th><th style={th}>从组</th><th style={th}>到组</th><th style={th}>变更日</th></tr>
            ) : data.kind === 'members' ? (
              <tr><th style={th}>证券</th><th style={th}>名称</th><th style={th}>所在观察组</th><th style={th}>加入时间</th></tr>
            ) : (
              <tr><th style={th}>操作时间</th><th style={th}>组</th><th style={th}>证券</th><th style={th}>名称</th><th style={th}>原因</th></tr>
            )}
          </thead>
          <tbody>
            {data.items.map((item) => renderObservationRow(item))}
          </tbody>
        </table>
      </div>
    )
  }

  const renderObservationRow = (item: StatsObservationItem): React.ReactElement => {
    const reference = <AttachReferenceButton securityId={item.securityId} code={item.code} name={item.name}
      source="observation-list" groupId={item.kind === 'event' ? item.groupId : groupId || null} filters={detailFilters} hideUnavailable />
    if (item.kind === 'member') {
      return (
        <tr key={`${item.securityId}:${item.joinedAt ?? ''}`}>
          <td style={td}>
            {props.onOpenSecurityDetail === undefined ? item.code : (
              <button type="button" style={button(false)} onClick={() => props.onOpenSecurityDetail?.(item.securityId)}>
                {item.code}
              </button>
            )}
            {reference}
          </td>
          <td style={td}>{stockName(item)}</td>
          <td style={td}>
            {item.groups.map((group) => group.deleted ? `${group.name}（已删除）` : group.name).join('、') || '—'}
          </td>
          <td style={td}>{formatTime(item.joinedAt)}</td>
        </tr>
      )
    }
    if (item.kind === 'moved') {
      return (
        <tr key={`${item.securityId}:${item.changedAt}`}>
          <td style={td}>
            {props.onOpenSecurityDetail === undefined ? item.code : (
              <button type="button" style={button(false)} onClick={() => props.onOpenSecurityDetail?.(item.securityId)}>
                {item.code}
              </button>
            )}
            {reference}
          </td>
          <td style={td}>{stockName(item)}</td>
          <td style={td}>{item.fromGroups.map((group) => group.name).join('、')}</td>
          <td style={td}>{item.toGroups.map((group) => group.name).join('、')}</td>
          <td style={td}>{item.changedAt}</td>
        </tr>
      )
    }
    return (
      <tr key={`${item.groupId}:${item.securityId}:${item.actedAt}:${item.event}`}>
        <td style={td}>{formatTime(item.actedAt)}</td>
        <td style={td}>
          {item.groupName}
          {item.groupDeleted ? <span style={{ ...badge('idle'), marginLeft: 6 }}>已删除</span> : null}
        </td>
        <td style={td}>
          {props.onOpenSecurityDetail === undefined ? item.code : (
            <button type="button" style={button(false)} onClick={() => props.onOpenSecurityDetail?.(item.securityId)}>
              {item.code}
            </button>
          )}
          {reference}
        </td>
        <td style={td}>{stockName(item)}</td>
        <td style={td}>{item.event === 'join' ? '加入' : '移出'} · {MEMBERSHIP_REASON_LABELS[item.reason] ?? '状态待确认'}</td>
      </tr>
    )
  }

  const detailView = detail?.view ?? null
  const detailTotal = detailView?.total ?? 0
  const detailPageEnd = detail === null ? 0 : Math.min(detail.offset + DETAIL_PAGE, detailTotal)

  return (
    <div className="ds-business-stats" role="region" aria-label="业务统计" style={{ display: props.active ? 'block' : 'none' }}>
      <div className="ds-monitor-flow">
        <section className="ds-monitoring-status ds-business-range" aria-label="统计范围">
          <div className="ds-monitor-summary ds-business-range-title">
            <h2>业务统计范围</h2>
            <div className="ds-monitor-toolbar">
            <button type="button" style={button(false)} disabled={loading} onClick={() => void load()}>
              {loading ? '正在读取…' : '重新读取统计'}
            </button>
            </div>
          </div>
          <div className="ds-monitor-toolbar">
            <div className="ds-monitor-periods" role="group" aria-label="统计粒度">
              {(Object.keys(GRANULARITY_LABELS) as StatsGranularity[]).map((value) => (
                <button key={value} type="button"
                  className="ds-monitor-tab"
                  aria-pressed={granularity === value}
                  onClick={() => { setGranularity(value); closeDetail() }}>
                  {GRANULARITY_LABELS[value]}
                </button>
              ))}
            </div>
            {domain === 'observation' ? <label className="ds-monitor-field">
              <span style={note}>观察组</span>
              <select value={groupId} onChange={(event) => { setGroupId(event.target.value); closeDetail() }}>
                <option value="">全部观察组（按证券去重）</option>
                {groupOptions.map((group) => (
                  <option key={group.groupId} value={group.groupId}>
                    {group.name}{groupRows.find((row) => row.groupId === group.groupId)?.deleted ? '（已删除）' : ''}
                  </option>
                ))}
              </select>
            </label> : null}
          </div>
          {view === null ? null : (
            <details className="ds-monitor-disclosure">
              <summary>统计口径与覆盖{(domain==='overview'?[view.import,view.classification,view.observation]:[view[domain]]).some(v=>!v.coverage.complete) ? ' · 当前分类历史有缺口' : ''}{partialPeriods.length > 0 ? ` · ${partialPeriods.length} 个部分周期` : ''}</summary>
              <div style={{ ...stack, gap: 2 }}>
              <span style={note}>导入按导入日，归类与观察组按操作日（含周末）。</span>
              <span style={note}>
                分桶：{view.periods.length} 个；周/月被范围截断时显示实际起止日。
                {partialPeriods.length === 0
                  ? ''
                  : ` 当前范围包含 ${partialPeriods.length} 个部分周期：${partialPeriods
                    .slice(0, 4)
                    .map((period) => period.label)
                    .join('、')}${partialPeriods.length > 4 ? ' 等' : ''}。`}
              </span>
              {coverageLine('导入', view.import.coverage)}
              {coverageLine('归类', view.classification.coverage)}
              {coverageLine('观察组', view.observation.coverage)}
              {view.observation.groupsTruncated ? <span style={{ ...note, color: color.warn }}>观察组较多，只列出前若干组。</span> : null}
              </div>
            </details>
          )}
          {error === null ? null : <p style={errorText} role="alert">{error}</p>}
        </section>

        <nav className="ds-monitor-toolbar" aria-label="业务统计分类切换">
          {([
            ['overview','业务概览'],
            ['import', '导入'],
            ['classification', '归类'],
            ['observation', '观察组'],
          ] as Array<[Domain, string]>).map(([value, label]) => (
            <button key={value} type="button"
              className="ds-monitor-tab"
              aria-pressed={domain === value}
              onClick={() => { setDomain(value); closeDetail() }}>
              {label}
            </button>
          ))}
          {view === null || domain === 'import' || domain==='overview' ? null : (
            <label className="ds-monitor-field">
              <span style={note}>期末时点</span>
              <select value={statePeriodKey} onChange={(event) => setStatePeriodKey(event.target.value)}>
                {periods.map((period) => (
                  <option key={period.key} value={period.key}>{periodRange(period)}</option>
                ))}
              </select>
            </label>
          )}
        </nav>
        {periodRangeForPlan && props.catalog && props.onPeriod && <div className="ds-monitor-toolbar bs-period-bar">
          {!detail && <select aria-label="同期区间" value={chosenPeriod?.key??''} onChange={e=>setPeriodKey(e.target.value)}>
            <option value="">整个业务区间</option>
            {periods.map(p=><option value={p.key} key={p.key}>{periodRange(p)}</option>)}
          </select>}
          <SamePeriod range={periodRangeForPlan} catalog={props.catalog} open={props.onPeriod} plan={planId} setPlan={setPlanId}/>
        </div>}
        {props.active && batchId && <BatchDialog id={batchId} onClose={()=>openBatch('')}/>}
        {props.active && history && <BusinessRecords {...history} end={recordEnd} close={()=>openHistory(undefined)}/>}

        {view === null ? (
          <section style={card}>
            <span style={note}>{loading ? '正在读取业务统计…' : '选择日期范围后读取业务统计。'}</span>
          </section>
        ) : (
          <>
            <div className="ds-monitor-flow ds-stats-summary" hidden={showDetail}>
            {domain==='overview' && <BusinessOverview view={view} palette={palette} selected={periodKey}
              choose={p=>{setPeriodKey(p.key);detailOrigin.current=null}}
              imports={openImport} actions={openActions} classified={openClassificationList} states={openStates}
              backlog={openBacklog} observations={openObservation} members={openObservationMembers}/>}
            {domain === 'import' ? (
              <section style={stack} aria-label="导入统计">
                <section style={card}>
                  <div className="ds-monitor-kpis">
                    <MetricCard label="发布批次" tone="rule" value={importTotals?.batches ?? null} onClick={() => openImport('batches')} />
                    <MetricCard label="去重证券" tone="subject" value={importTotals?.securities ?? null} onClick={() => openImport('securities')} hint="区间内按证券身份去重" />
                    <MetricCard label="按日去重导入" value={importTotals?.selections ?? null} onClick={() => openImport('selections')} hint="同一证券同一天只计一次" />
                  </div>
                  <details className="ds-monitor-disclosure">
                    <summary>导入构成与来源</summary>
                    <div className="ds-monitor-kpis">
                    <MetricCard label="首次导入" value={importTotals?.firstSelections ?? null} onClick={() => openImport('first-selections')} />
                    <MetricCard label="跨日再次导入" tone="rule" value={importTotals?.repeatSelections ?? null} onClick={() => openImport('repeat-selections')} />
                    <MetricCard label="区间内多日导入" value={importTotals?.multiSelections ?? null} onClick={() => openImport('multi-selections')} />
                    <MetricCard label="按批次去重导入" value={importTotals?.sources ?? null} onClick={() => openImport('sources')} hint="同一证券每个批次计一次" />
                    <MetricCard label="批次内重复行" tone="warn" value={importTotals?.duplicateRows ?? null} onClick={() => openImport('duplicates')} />
                    <MetricCard label="同日多批次证券" value={importTotals?.sameDayMultiSource ?? null} onClick={() => openImport('multi-source')} hint="同一证券同日来自多个批次" />
                    </div>
                  </details>
                </section>
                <div className="ds-stats-charts">
                  <section style={card}>
                    <div style={cardHeader}>
                      <span style={cardTitle}>每期去重证券</span>
                      <span style={note}>点数据看当期证券</span>
                    </div>
                    <LineChart points={importLine} ariaLabel="导入各期去重证券折线图" formatValue={(value) => `${value} 只`} palette={palette} height={190}
                      onSelectIndex={(index) => {
                        const period = periods[index]
                        if (period === undefined) return
                        openImport('securities', period)
                      }} />
                  </section>
                  <details className="ds-hit-table ds-monitor-disclosure">
                    <summary>各期活动量</summary>
                    <BarChart
                      groups={periods.map((period) => ({ key: period.key, label: period.label }))}
                      series={importBarSeries}
                      ariaLabel="导入各期活动量柱状图"
                      formatValue={(value) => `${value}`}
                      palette={palette}
                      onSelectIndex={(index, seriesIndex) => {
                        const period = periods[index]
                        const metric = IMPORT_BAR_METRICS[seriesIndex ?? 0]
                        if (period === undefined || metric === undefined) return
                        openImport(metric, period)
                      }}
                    />
                  </details>
                </div>
              </section>
            ) : null}

            {domain === 'classification' ? (
              <section style={stack} aria-label="归类统计">
                <section style={card}>
                  <div className="ds-monitor-kpis">
                    <MetricCard label="成功动作" tone="rule" value={view.classification.totals.actions} onClick={() => openActions()} />
                    <MetricCard label="涉及证券" tone="subject" value={view.classification.totals.securities} onClick={() => openClassificationList('securities')} />
                    <MetricCard label="首次入队" value={view.classification.totals.enqueued} onClick={() => openClassificationList('enqueued')} hint="候选第一次进入待归类" />
                    <MetricCard label="重新入队" value={view.classification.totals.byAction.reopened} onClick={() => openActions('reopened')} />
                  </div>
                  <details className="ds-monitor-disclosure">
                    <summary>按归类动作查看</summary>
                    <div className="ds-monitor-toolbar">
                    {STATS_CLASSIFICATION_ACTION_KEYS.filter((key) => key !== 'reopened').map((key) => (
                      <button key={key} type="button" style={button(false)} onClick={() => openActions(key)}>
                        {STATS_ACTION_LABELS[key]}（{key === 'other'
                          ? OTHER_ACTIONS.reduce((sum, action) => sum + view.classification.totals.byAction[action], 0)
                          : view.classification.totals.byAction[key]}）
                      </button>
                    ))}
                    </div>
                  </details>
                </section>
                <section style={card}>
                  <div style={cardHeader}>
                    <span style={cardTitle}>期末状态分布</span>
                    <span style={{ flex: 1 }} />
                    <span style={note}>
                      {(() => {
                        const entry = view.classification.series.find((item) => item.periodKey === statePeriodKey)
                        return entry?.stateTotal === null || entry?.stateTotal === undefined
                          ? '点扇区查看该时点的状态清单'
                          : `共 ${entry.stateTotal} 只；点扇区查看该时点的状态清单`
                      })()}
                    </span>
                  </div>
                  <div className="ds-monitor-kpis">
                    {STATS_STATE_KEYS.map((key) => {
                      const entry = view.classification.series.find((item) => item.periodKey === statePeriodKey)
                      const value = entry?.states?.[key] ?? null
                      return (
                        <MetricCard
                          key={key}
                          label={STATS_STATE_LABELS[key]}
                          value={value}
                          onClick={value === null || activePeriod === null
                            ? undefined
                            : () => openStates(key, activePeriod.end)}
                        />
                      )
                    })}
                  </div>
                  {(() => {
                    const entry = view.classification.series.find((item) => item.periodKey === statePeriodKey)
                    if (entry?.states === null) {
                      return <span style={note}>该时点早于可核对的处理记录，期末状态未知。</span>
                    }
                    if ((entry?.states?.other ?? 0) > 0) {
                      return (
                        <span style={{ ...note, color: color.warn }}>
                          有 {entry?.states?.other} 只候选处于未识别的历史状态，已计入「其他」与总数。
                        </span>
                      )
                    }
                    return null
                  })()}
                </section>
                <div className="ds-stats-charts">
                  <section style={card}>
                    <div style={cardHeader}>
                      <span style={cardTitle}>期末待归类走势</span>
                      <span style={note}>折线：待归类 + 稍后处理</span>
                    </div>
                    <LineChart points={classificationLine} ariaLabel="归类期末待归类走势折线图" formatValue={(value) => `${value} 只`} palette={palette}
                      onSelectIndex={(index) => {
                        const period = periods[index]
                        const entry = view.classification.series[index]
                        if (period === undefined || entry === undefined || entry.states === null) return
                        setStatePeriodKey(period.key)
                        // 折线是「待归类 + 稍后处理」：点它打开的明细必须同口径。
                        openBacklog(period)
                      }} />
                  </section>
                  <details className="ds-hit-table ds-monitor-disclosure">
                    <summary>各期动作量</summary>
                    <BarChart
                      groups={periods.map((period) => ({ key: period.key, label: period.label }))}
                      series={classificationBarSeries}
                      ariaLabel="归类各期动作量柱状图"
                      formatValue={(value) => `${value}`}
                      palette={palette}
                      onSelectIndex={(index, seriesIndex) => {
                        const period = periods[index]
                        if (period === undefined) return
                        setStatePeriodKey(period.key)
                        openActions(CLASSIFICATION_BAR_ACTIONS[seriesIndex ?? 0], period)
                      }}
                    />
                  </details>
                  <details className="ds-hit-table ds-monitor-disclosure">
                    <summary>期末状态占比</summary>
                    <PieChart
                      slices={classificationPieSlices}
                      ariaLabel="归类期末状态占比饼图"
                      formatValue={(value) => `${value} 只`}
                      palette={palette}
                      onSelect={(key) => {
                        if (activePeriod !== null && STATS_STATE_KEYS.includes(key as StatsStateKey)) {
                          openStates(key as StatsStateKey, activePeriod.end)
                        }
                      }}
                    />
                  </details>
                </div>
              </section>
            ) : null}

            {domain === 'observation' ? <div className="ds-monitor-periods" role="group" aria-label="观察组统计视图">
              <button type="button" aria-pressed={observationView === 'operations'} className="ds-monitor-tab"
                onClick={() => { setObservationView('operations'); closeDetail() }}>操作概览</button>
              <button type="button" aria-pressed={observationView === 'market'} className="ds-monitor-tab"
                onClick={() => { setObservationView('market'); closeDetail() }}>行情概览</button>
            </div> : null}
            {domain === 'observation' && observationView === 'market' && props.active ? (
                <ObservationMarketOverview key={`${activePeriod?.end ?? endDate}|${groupId}`}
                  at={activePeriod?.end ?? endDate} groupId={groupId} factsToken={props.factsToken ?? 0} />
            ) : null}
            {domain === 'observation' && observationView === 'operations' ? (
              <section style={stack} aria-label="观察组统计">
                <section style={card}>
                  <div className="ds-monitor-kpis">
                    <MetricCard label="期末观察证券（去重）" tone="subject" value={view.observation.totals.endSecurities}
                      onClick={view.observation.totals.endSecurities === null ? undefined : () => openObservationMembers()} />
                    <MetricCard label="加入" value={view.observation.totals.joins}
                      onClick={view.observation.totals.joins === null ? undefined : () => openObservation('joins')} />
                    <MetricCard label="移出" value={view.observation.totals.leaves}
                      onClick={view.observation.totals.leaves === null ? undefined : () => openObservation('leaves')} />
                  </div>
                  <details className="ds-monitor-disclosure">
                    <summary>净变化与跨组移动</summary>
                    <div className="ds-monitor-kpis">
                    <MetricCard label="关系净变化" value={view.observation.totals.net} />
                    <MetricCard label="观察范围净变化" value={view.observation.totals.netSecurities} hint="期末去重数减范围开始前" />
                    <MetricCard label="跨组移动" tone="rule" value={view.observation.totals.movedSecurities}
                      onClick={view.observation.totals.movedSecurities === null ? undefined : () => openObservation('moved')}
                      hint="期末仍在观察范围但所在组集合变化" />
                    </div>
                  </details>
                </section>
                <details className="ds-hit-table ds-monitor-disclosure">
                  <summary>各组期末与动作</summary>
                  {view.observation.totals.groups.length === 0 ? (
                    <span style={note}>还没有观察组关系记录。</span>
                  ) : (
                    <div style={{ overflow: 'auto' }}>
                      <table style={table}>
                        <thead><tr>
                          <th style={th}>组</th><th style={th}>加入</th><th style={th}>移出</th><th style={th}>净变化</th><th style={th}>期末成员</th>
                        </tr></thead>
                        <tbody>
                          {view.observation.totals.groups.map((group) => (
                            <tr key={group.groupId}>
                              <td style={td}>
                                <button type="button" style={button(false)} aria-pressed={groupId === group.groupId}
                                  onClick={() => { setGroupId(group.groupId === groupId ? '' : group.groupId); closeDetail() }}>
                                  <GroupMark id={group.groupId} />{group.name}
                                </button>
                                {group.deleted ? <span style={{ ...badge('idle'), marginLeft: 6 }}>已删除</span> : null}
                              </td>
                              <td style={td}>{group.joins === null ? '未知' : group.joins}</td>
                              <td style={td}>{group.leaves === null ? '未知' : group.leaves}</td>
                              <td style={td}>{group.net === null ? '未知' : group.net}</td>
                              <td style={td}>
                                {group.endMembers === null ? '未知' : (
                                  <button type="button" style={button(false)}
                                    onClick={() => openObservationMembers(undefined, group.groupId)}>
                                    {group.endMembers}
                                  </button>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </details>
                <div className="ds-stats-charts">
                  <section style={card}>
                    <div style={cardHeader}>
                      <span style={cardTitle}>期末观察走势</span>
                      <span style={note}>折线：全体观察组按证券去重</span>
                    </div>
                    <LineChart points={observationLine} ariaLabel="观察组期末证券走势折线图" formatValue={(value) => `${value} 只`} palette={palette}
                      onSelectIndex={(index) => {
                        const period = periods[index]
                        const entry = view.observation.series[index]
                        if (period === undefined) return
                        setStatePeriodKey(period.key)
                        // 期末未知的周期不能打开看似完整的证券清单。
                        if (entry === undefined || entry.endSecurities === null) return
                        openObservationMembers(period)
                      }} />
                  </section>
                  <details className="ds-hit-table ds-monitor-disclosure">
                    <summary>各期加入与移出</summary>
                    <BarChart
                      groups={periods.map((period) => ({ key: period.key, label: period.label }))}
                      series={observationBarSeries}
                      ariaLabel="观察组各期加入移出柱状图"
                      formatValue={(value) => `${value}`}
                      palette={palette}
                      onSelectIndex={(index, seriesIndex) => {
                        const period = periods[index]
                        const entry = view.observation.series[index]
                        if (period === undefined || entry === undefined) return
                        const value = seriesIndex === 1 ? entry.leaves : entry.joins
                        setStatePeriodKey(period.key)
                        // 缺口内的加入/移出是未知，不能点开不完整的事件清单。
                        if (value === null) return
                        openObservation(seriesIndex === 1 ? 'leaves' : 'joins', period)
                      }}
                    />
                  </details>
                  <details className="ds-hit-table ds-monitor-disclosure">
                    <summary>各组期末占比</summary>
                    {pieQueryKey !== null && pieState === null ? <span style={note}>正在读取期末成员…</span>
                      : pieState?.error !== undefined ? <span style={errorText} role="alert">{pieState.error}</span> : <PieChart
                      slices={periodEndGroups}
                      ariaLabel="观察组期末成员占比饼图"
                      formatValue={(value) => `${value} 只`}
                      palette={palette}
                      onSelect={(key) => {
                        if (activePeriod !== null) openObservationMembers(activePeriod, key)
                      }}
                    />}
                  </details>
                </div>
              </section>
            ) : null}

            </div>
            {showDetail ? (
              <section style={card} aria-label="统计明细">
                <div style={cardHeader}>
                  <span style={cardTitle}>{detail.title}</span>
                  <span style={note}>{detail.range.start} 至 {detail.range.end}</span>
                  {detailView === null || detailView.total === null || detailTotal > DETAIL_PAGE ? null : (
                    <span style={note}>共 {detailTotal} 条 · 显示 {detailTotal === 0 ? 0 : detail.offset + 1}–{detailPageEnd}</span>
                  )}
                  <span style={{ flex: 1 }} />
                  {detailView?.total != null && renderPager({ label: '业务明细', offset: detail.offset, limit: DETAIL_PAGE, total: detailTotal,
                    disabled: detail.loading, onPage: offset => void loadDetail(detail.request, detail.title, offset) })}
                  <button type="button" ref={focusDetail} style={button(false)} onClick={() => {
                    closeDetail()
                    if (detailOrigin.current !== null) requestAnimationFrame(() => detailOrigin.current?.focus())
                  }}>
                    关闭明细
                  </button>
                </div>
                {detail.loading ? <span style={note}>正在读取明细…</span> : null}
                {detail.error === null ? null : <p style={errorText} role="alert">{detail.error}</p>}
                {detailView === null || detail.loading ? null : (
                  detail.request.domain === 'import' ? renderImportDetail(detailView as StatsImportItemsView)
                    : detail.request.domain === 'classification' ? renderClassificationDetail(detailView as StatsClassificationItemsView)
                      : renderObservationDetail(detailView as StatsObservationItemsView)
                )}
              </section>
            ) : null}
          </>
        )}
      </div>
    </div>
  )
}

function securityName(item: { name: string; securityId: string | null }, open?: (id: string) => void): React.ReactNode {
  const { name, securityId } = item
  if (!name || !securityId || !open) return name || '—'
  return <button type="button" className="ds-monitor-security-name" aria-description={`查看${name}的证券详情`}
    onClick={() => open(securityId)}>{name}</button>
}

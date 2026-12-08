/**
 * 监控工作区：评估状态、同股同日合并提示、逐规则依据、规则版本与周期复盘。
 *
 * 入口默认看最近已评估交易日的新增提示；列表只读，打开详情不写任何浏览游标。
 * 打开详情会把这条提示记为「已浏览」（独立业务事实，不改变列表位置）。所有写操作
 * 都保留 requestId：结果未知时用原身份核对，明确被拒后才允许修正后重来。
 * @module client/monitoring-workspace
 */

import * as React from 'react'

import type {
  ObservationSecurity,
  ObservationGroup,
  SecuritySearchItem,
} from '../contracts/api.ts'
import type { CollaborationScope } from '../contracts/collaboration.ts'
import {
  MONITOR_RULE_FIELDS,
  MONITOR_RULE_KEYS,
  MONITOR_RULE_LABELS,
  type MonitorEvidence,
  type MonitorHit,
  type MonitorHitDetail,
  type MonitorHitsView,
  type MonitorReviewSaveInput,
  type MonitorReviewView,
  type MonitorReviewsView,
  type MonitorRule,
  type MonitorRuleKey,
  type MonitorRuleUpdateInput,
  type MonitorRuleUpdateResult,
  type MonitorRuleVersion,
  type MonitorRulesView,
  type MonitorRunResult,
  type MonitorStatusView,
} from '../contracts/monitoring.ts'
import * as api from './api.ts'
import { ApiFailure } from './api.ts'
import { BusinessStats } from './business-stats.tsx'
import { rejected } from './commands.ts'
import { DeliverToSessionDialog } from './collaboration.tsx'
import { messageOf } from './error.ts'
import { MarketChart } from './market-chart.tsx'
import { AttachReferenceButton } from './reference.tsx'
import { GroupStarSection } from './observation-stars.tsx'
import { beijingStamp } from './time.ts'
import { badge, button, card, cardHeader, cardTitle, color, errorText, list, listItem, mono, note, row, stack, table, td, textButton, th } from './theme.ts'

/** 提示列表每页条数；与 Core 默认上限一致。 */
const HIT_PAGE = 50
/** 一次周期复盘最多逐日读取的评估日数，超出时要求缩小范围而不是静默截断。 */
const REVIEW_DATE_LIMIT = 400
/** 复盘逐日分页读取的单页上限。 */
const REVIEW_PAGE_LIMIT = 100
/** 受理运行后的状态轮询间隔。 */
const RUN_POLL_INTERVAL_MS = 1_000
/** 受理运行后等待完成的上限；超过后提示可重试而不是无限轮询。 */
const RUN_POLL_TIMEOUT_MS = 60_000

type Section = 'hits' | 'rules' | 'settings' | 'review' | 'stats'

type RuleWithVersions = MonitorRule & { versions: MonitorRuleVersion[] }

interface PendingCommand<T> {
  requestId: string
  input: T
}

/** 周期复盘留存时固定的筛选条件与本次浏览到的结果 ID。 */
type ReviewSaveInput = MonitorReviewSaveInput

type ReviewFilterSnapshot = {
  startDate: string
  endDate: string
  ruleKey: string
  groupId: string
  securityId: string
}

interface ReviewRow {
  hit: MonitorHit
  /** 读回该提示所用的评估日（与提示自身的 targetDate 一致，留作核对）。 */
  readDate: string
}

export interface MonitoringWorkspaceProps {
  active: boolean
  /** Agent 写入、行情发布或协作回执后递增；只回读业务事实，不推进任何浏览位置。 */
  factsToken?: number
  /** 详情里打开候选队列；参数是证券身份。 */
  onOpenCandidate?: (securityId: string) => void
  /** 从个股进入周期复盘时预填证券筛选。 */
  initialSecurityId?: string
  /** 从观察组进入周期复盘时预填组筛选。 */
  initialGroupId?: string
  /**
   * 预填身份：对象相同但用户再次点击入口时也要重新应用。
   * 每次显式进入都递增；`initialSecurityId`/`initialGroupId` 相同的重复进入也生效。
   */
  initialNonce?: number
  /** 工作台其它区域的忙碌状态；只用于禁用会写业务事实的入口。 */
  busy?: boolean
}

function ruleLabel(key: string): string {
  return (MONITOR_RULE_LABELS as Record<string, { name: string } | undefined>)[key]?.name ?? key
}

function ruleDetail(key: string): string {
  return (MONITOR_RULE_LABELS as Record<string, { detail: string } | undefined>)[key]?.detail ?? ''
}

function isRuleKey(value: string): value is MonitorRuleKey {
  return (MONITOR_RULE_KEYS as readonly string[]).includes(value)
}

const MEASUREMENT_LABELS: Record<string, string> = {
  window: '窗口',
  minReturnPct: '涨幅下限(%)',
  maxDrawdownPct: '回撤上限(%)',
  states: '归类状态',
  volumeRatio: '放量倍数',
  changePct: '涨跌幅(%)',
  drawdownPct: '阶段回撤(%)',
  repairPct: '修复幅度(%)',
  upBreadthPct: '走强广度(%)',
  downBreadthPct: '转弱广度(%)',
  upMedianPct: '走强中位数(%)',
  downMedianPct: '转弱中位数(%)',
  minCoverage: '最少可评估成员',
  lookback: '带宽回看',
  bandwidthPct: '带宽(%)',
  returnPct: '累计涨幅(%)',
  maxDrawdown: '期间最大回撤(%)',
  currentDrawdownPct: '当前回撤(%)',
  startClose: '起始收盘',
  endClose: '结束收盘',
  high: '区间高点',
  low: '区间低点',
  highDate: '高点日期',
  lowDate: '低点日期',
  previousHigh: '此前高点',
  previousLow: '此前低点',
  breakoutPct: '突破幅度(%)',
  close: '收盘',
  previousClose: '前收盘',
  open: '开盘',
  volumeLots: '成交量(手)',
  avgVolumeLots: '前期均量(手)',
  breadthPct: '方向广度(%)',
  upCount: '走强数量',
  downCount: '转弱数量',
  flatCount: '持平数量',
  medianPct: '中位涨跌(%)',
  members: '组内成员',
  evaluable: '可评估',
  total: '总数',
  covered: '已覆盖',
  expected: '应有',
  missing: '缺失',
  insufficient: '数据不足',
  unknown: '未知',
  latestDate: '最新行情日',
  firstDate: '行情起点',
  seriesVersion: '序列版本',
  windowStart: '窗口起点',
  windowEnd: '窗口终点',
  targetDate: '评估日',
  lowClose: '阶段最低收盘',
  priorHigh: '前高',
  priorLow: '前低',
  lookbackDays: '回看交易日',
  averageVolumeLots: '平均成交量(手)',
  lower: '区间下沿',
  upper: '区间上沿',
  windowDays: '观察交易日',
}

function labelForKey(key: string): string {
  return MEASUREMENT_LABELS[key] ?? '未命名指标'
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return String(value)
    return String(Number(value.toFixed(2)))
  }
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (Array.isArray(value)) return value.length === 0 ? '—' : value.map((item) => formatValue(item)).join('、')
  if (typeof value === 'object') return '见技术详情'
  return String(value)
}

/** 把测量值/阈值/覆盖记录读成一行可读文本；未知键保留原名，不假装理解。 */
function pairsText(record: Record<string, unknown>, max = 4): string {
  const parts: string[] = []
  for (const [key, value] of Object.entries(record)) {
    if (value === null || value === undefined) continue
    parts.push(`${labelForKey(key)} ${formatValue(value)}`)
    if (parts.length >= max) break
  }
  return parts.join(' · ')
}

/** 一条规则的短依据：优先用 Core 给出的说明，其次测量值，最后阈值。 */
function evidenceSummary(evidence: MonitorEvidence): string {
  if (evidence.reasons.length > 0) return evidence.reasons[0]!
  const measurements = pairsText(evidence.measurements, 3)
  if (measurements !== '') return measurements
  const thresholds = pairsText(evidence.thresholds, 2)
  return thresholds === '' ? '没有可读依据' : `阈值 ${thresholds}`
}

const DATA_STATUS_LABELS: Record<MonitorEvidence['dataStatus'], { label: string; tone: 'ok' | 'warn' | 'idle' }> = {
  evaluated: { label: '已评估', tone: 'ok' },
  insufficient: { label: '数据不足', tone: 'warn' },
  unknown: { label: '未知', tone: 'idle' },
}

const RUN_STATUS_LABELS: Record<string, { label: string; tone: 'ok' | 'warn' | 'error' | 'idle' }> = {
  success: { label: '评估成功', tone: 'ok' },
  partial: { label: '部分完成', tone: 'warn' },
  failed: { label: '评估失败', tone: 'error' },
  running: { label: '评估中', tone: 'warn' },
  queued: { label: '已排队', tone: 'warn' },
  cancelled: { label: '已取消', tone: 'idle' },
}

const RUN_TRIGGER_LABELS: Record<string, string> = {
  auto: '自动',
  manual: '手动',
  startup: '启动补更',
  market: '行情发布后',
  retry: '重试',
  worker: '后台服务',
}

const RUN_OUTCOME_LABELS: Record<MonitorRunResult['status'], string> = {
  accepted: '已受理，后台评估中',
  evaluated: '已评估',
  'up-to-date': '已是最新',
  'no-data': '没有可用行情',
  partial: '部分完成',
}

/** 最近一轮评估状态的徽标色调。 */
const STATUS_TONE: Record<string, 'ok' | 'warn' | 'error' | 'idle'> = {
  success: 'ok',
  partial: 'warn',
  failed: 'error',
  running: 'warn',
  queued: 'warn',
  cancelled: 'idle',
}

function lastRunTone(status: MonitorStatusView | null): 'ok' | 'warn' | 'error' | 'idle' {
  if (status === null || status.lastRun === null) return 'idle'
  return STATUS_TONE[status.lastRun.status] ?? 'warn'
}

function lastRunLabel(status: MonitorStatusView | null): string {
  if (status === null) return '正在读取'
  if (status.lastRun === null) return '还没有评估记录'
  return `${RUN_STATUS_LABELS[status.lastRun.status]?.label ?? '状态待确认'} · ${RUN_TRIGGER_LABELS[status.lastRun.trigger] ?? '触发来源待确认'}`
}

function directionView(direction: MonitorHit['direction']): { label: string; tone: 'ok' | 'warn' | 'idle' } {
  if (direction === 'up') return { label: '走强', tone: 'ok' }
  if (direction === 'down') return { label: '转弱', tone: 'warn' }
  return { label: direction === 'mixed' ? '方向并存' : '状态待确认', tone: 'idle' }
}

function hitKey(hit: Pick<MonitorHit, 'targetDate' | 'subjectKind' | 'subjectId'>): string {
  return `${hit.targetDate}|${hit.subjectKind}|${hit.subjectId}`
}

function groupReviewHits(hits: readonly MonitorHit[]): Map<string, MonitorHit[]> {
  const subjects = new Map<string, MonitorHit[]>()
  for (const hit of hits) {
    const key = `${hit.subjectKind}|${hit.subjectId}`
    const group = subjects.get(key) ?? []
    group.push(hit)
    subjects.set(key, group)
  }
  return subjects
}

function matchCount(hits: readonly MonitorHit[]): number {
  return hits.reduce((count, hit) => count + hit.evidence.length, 0)
}

function HitReference({ hit, hideUnavailable = true }: { hit: MonitorHit; hideUnavailable?: boolean }): React.ReactElement | null {
  const monitoring = { targetDate: hit.targetDate, ruleKeys: hit.ruleKeys, evaluationIds: hit.evidence.map((entry) => entry.evaluationId) }
  if (hit.securityId !== null) return <AttachReferenceButton securityId={hit.securityId} code={hit.code ?? ''} name={hit.name}
    source="monitoring-hits" groupId={hit.groupId} hideUnavailable={hideUnavailable} monitoring={monitoring} />
  if (hit.subjectKind !== 'group') return null
  return <AttachReferenceButton observationGroupId={hit.subjectId} name={hit.name}
    source="monitoring-hits" hideUnavailable={hideUnavailable} monitoring={monitoring} />
}

function HistoricalHit({ hit }: { hit: MonitorHit }): React.ReactElement {
  const [previous, setPrevious] = React.useState<MonitorHitDetail['previous'] | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const readPrevious = async (): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      const detail = await api.fetchMonitoringHit(hit.targetDate, hit.subjectKind, hit.subjectId,
        [...new Set(hit.evidence.map((entry) => entry.evaluationId))])
      setPrevious(detail.previous)
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setLoading(false)
    }
  }
  return <section style={card}>
    <strong>{hit.targetDate} · {directionView(hit.direction).label}</strong>
    <HitReference hit={hit} />
    {hit.evidence.map((evidence) => <div key={evidence.evaluationId} style={stack}>
      <span>{ruleLabel(evidence.ruleKey)} · v{evidence.ruleVersion}</span>
      <span>测量值 {pairsText(evidence.measurements, 8) || '—'}</span>
      <span>阈值 {pairsText(evidence.thresholds, 8) || '—'}</span>
      <details><summary>技术详情</summary><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(evidence, null, 2)}</pre></details>
    </div>)}
    {previous === null ? <button type="button" style={button(false)} disabled={loading} onClick={() => void readPrevious()}>
      {loading ? '正在读取…' : '查看前次同规则结果（当前发布记录）'}
    </button> : previous.length === 0 ? <span style={note}>暂无前次同规则记录。</span> : (
      <ul style={list}>{previous.map((entry) => <li key={`${entry.ruleKey}:${entry.targetDate}`}>
        {entry.targetDate} · {ruleLabel(entry.ruleKey)} · {entry.matched ? '命中' : '未命中'} · {pairsText(entry.measurements)}
      </li>)}</ul>
    )}
    {error === null ? null : <p role="alert" style={errorText}>{error}</p>}
  </section>
}

function ReviewHits(props: { hits: readonly MonitorHit[] }): React.ReactElement {
  return <ul style={list}>{[...groupReviewHits(props.hits)].sort(([, a], [, b]) => matchCount(b) - matchCount(a)).map(([key, hits]) => {
    const subject = hits[0]!
    return <li key={key}>
      <details>
        <summary>{subject.name} {subject.code ?? ''} · {matchCount(hits)} 次命中</summary>
        {hits.map((hit) => <HistoricalHit key={`${hitKey(hit)}:${hit.evidence.map((entry) => entry.evaluationId).join(',')}`} hit={hit} />)}
      </details>
    </li>
  })}</ul>
}

/**
 * 本次浏览到的全部命中结果 ID（跨规则、跨日去重，保持首次出现顺序）。
 *
 * Core 在同股同日合并与分页之间已经先合并再分页，读回的每一行就是最终展示行；
 * 留存时把这些行实际采用的 `resultId` 一并提交，Core 按 ID 固定原版。
 */
function reviewResultIds(rows: readonly ReviewRow[]): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    for (const evidence of row.hit.evidence) {
      // 旧 Core 可能还没有 resultId：不把空值当成固定依据，宁可明确阻止留存。
      if (typeof evidence.resultId !== 'string' || evidence.resultId === '') continue
      if (seen.has(evidence.resultId)) continue
      seen.add(evidence.resultId)
      ids.push(evidence.resultId)
    }
  }
  return ids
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

function formatStamp(value: string | null): string {
  if (value === null || value === '') return '—'
  return beijingStamp(value).slice(0, 16)
}

function RuleAnalysis({ day, ruleKey, rules, status, groupOptions, factsToken, onOpenDay }: {
  day: string | null
  ruleKey: '' | MonitorRuleKey
  rules: RuleWithVersions[]
  status: MonitorStatusView | null
  groupOptions: ObservationGroup[]
  factsToken: number
  onOpenDay: (date: string) => void
}): React.ReactElement {
  const [from, setFrom] = React.useState('')
  const [to, setTo] = React.useState('')
  const [result, setResult] = React.useState<MonitorHitsView[]>([])
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [applied, setApplied] = React.useState<{ from: string; to: string } | null>(null)
  const range = applied ?? (day === null ? null : { from: day, to: day })
  const runningDates = status?.running?.targetDates ?? []
  const unfinished = sortedDates([...new Set([...(status?.pendingDates ?? []), ...runningDates])])
    .filter((date) => range !== null && date >= range.from && date <= range.to)
  React.useEffect(() => {
    if (day === null) return
    let active = true
    setLoading(true)
    setResult([])
    setError(null)
    const read = async (): Promise<MonitorHitsView[]> => {
      const range = applied ?? { from: day, to: day }
      const dates = await api.fetchMonitoringDates(range.from, range.to)
      if (dates.truncated) throw new Error('评估日期较多，请缩小区间后重试。')
      const results: MonitorHitsView[] = []
      for (const date of sortedDates(dates.dates)) {
        if (!active) break
        results.push(await api.fetchMonitoringHits({ date, ...(ruleKey === '' ? {} : { ruleKey }), limit: 1 }))
      }
      return results
    }
    void read().then((rows) => { if (active) setResult(rows) })
      .catch((cause) => { if (active) setError(messageOf(cause)) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [day, ruleKey, applied, factsToken])

  return <section style={card} aria-label="规则分析">
    <strong style={cardTitle}>覆盖与诊断</strong>
    <form style={row} onSubmit={(event) => {
      event.preventDefault()
      if (day !== null) setApplied({ from: from || day, to: to || day })
    }}>
      <label>起始日 <input type="date" value={from || day || ''} max={to || undefined} onChange={(event) => setFrom(event.target.value)} /></label>
      <label>结束日 <input type="date" value={to || day || ''} min={from || undefined} onChange={(event) => setTo(event.target.value)} /></label>
      <button type="submit" style={button(true)} disabled={day === null || loading}>查看评估记录</button>
    </form>
    {unfinished.length === 0 ? null : <ul style={list}>{unfinished.map((date) => <li key={date}>
      {date} · {runningDates.includes(date) ? '正在评估' : '待评估'}
      <button type="button" style={button(false)} onClick={() => onOpenDay(date)}>查看当天榜单</button>
    </li>)}</ul>}
    {loading ? <p role="status">正在读取评估记录…</p> : error !== null ? <p role="alert" style={errorText}>{error}</p>
      : result.length === 0 ? <p style={note}>当前范围暂无已发布评估。</p> : <ul style={list}>{result.map((entry) => (
        <li key={entry.date}><details>
          <summary>{entry.date} · {entry.emptyReason === 'insufficient-coverage' ? '数据不足' : entry.emptyReason === 'no-evaluation' ? '该规则暂无评估结果' : `已评估 · ${entry.total} 条提示`}</summary>
          {entry.date === null ? null : <button type="button" style={button(false)} onClick={() => onOpenDay(entry.date!)}>查看当天榜单</button>}
          {entry.totals.rules.map((total) => {
            const history = rules.find((rule) => rule.ruleKey === total.ruleKey)?.versions ?? []
            const version = history.find((item) => item.version === total.ruleVersion)
            const earlier = history.filter((item) => item.version < total.ruleVersion).sort((a, b) => b.version - a.version)[0]
            const changed = version && earlier ? [...new Set([...Object.keys(earlier.params), ...Object.keys(version.params)])]
              .filter((key) => JSON.stringify(version.params[key]) !== JSON.stringify(earlier.params[key])) : []
            const groupScope = (scope: Record<string, unknown>): string => scopeGroupIdsOf(scope)
              .map((id) => groupOptions.find((group) => group.groupId === id)?.name ?? '历史观察组').join('、') || '默认观察范围'
            return <section key={`${total.ruleKey}:${total.ruleVersion}`} style={card}>
              <strong>{ruleLabel(total.ruleKey)} · v{total.ruleVersion}</strong>
              <span style={note}>可评估 {total.evaluated} · 命中 {total.matched} · 数据不足 {total.insufficient} · 未知 {total.unknown}</span>
              <p>{version ? pairsText(version.params, Object.keys(version.params).length) : '暂无该版本的配置记录'}</p>
              {version && earlier ? <div style={stack}><span style={note}>与 v{earlier.version} 对照</span>
                {changed.length === 0 ? <span style={note}>参数相同</span> : changed.map((key) => <span key={key} style={note}>
                  {pairsText({ [key]: earlier.params[key] ?? '—' })} → {pairsText({ [key]: version.params[key] ?? '—' })}
                </span>)}
                {version.enabled !== earlier.enabled ? <span style={note}>{earlier.enabled ? '启用' : '停用'} → {version.enabled ? '启用' : '停用'}</span> : null}
                {JSON.stringify(version.scope) !== JSON.stringify(earlier.scope) ? <><span style={note}>{groupScope(earlier.scope)} → {groupScope(version.scope)}</span>
                  <details><summary>技术详情</summary><pre>{JSON.stringify([earlier.scope, version.scope], null, 2)}</pre></details></> : null}
              </div> : null}
            </section>
          })}
        </details></li>
      ))}</ul>}
  </section>
}

function reviewSignatureOf(filters: ReviewFilterSnapshot): string {
  return [filters.startDate, filters.endDate, filters.ruleKey, filters.groupId, filters.securityId].join('|')
}

function emptyHitsText(view: MonitorHitsView, status: MonitorStatusView | null, ruleFilter: string, onlyNew: boolean): string {
  const date = view.date === null ? '所选评估日' : view.date
  switch (view.emptyReason) {
    case 'no-evaluation':
      if (ruleFilter !== '') {
        return `${date} 没有「${ruleLabel(ruleFilter)}」的评估结果。可在「榜单设置」核对启停。`
      }
      return `${date} 还没有评估记录${status?.latestEvaluatedDate == null ? '' : `；最近已评估交易日是 ${status.latestEvaluatedDate}`}。`
        + '可点上方「立即评估」，或先在数据中心确认行情已覆盖。'
    case 'insufficient-coverage':
      return `${date} 的行情覆盖不足。可在「规则分析」查看各规则覆盖，补充行情后重新评估。`
    case 'no-hits':
      return `${date} 已完成评估，${onlyNew ? '暂无待看的命中。' : '没有命中。'}`
    default:
      return `${date} 没有可显示的提示（评估结果为空或当前筛选没有匹配）。`
  }
}

/**
 * 单条提示的展示行；复盘读回的结果不提供打开动作，避免误写当前浏览状态。
 *
 * 导出仅为渲染测试直接断言徽标含义（`isNew` 是未读或浏览后证据变化，`newRuleKeys` 是新增原因/方向）；
 * 业务页面只通过本模块的列表与详情复用同一实现。
 */
export function HitRow(props: {
  hit: MonitorHit
  onOpen?: () => void
  active?: boolean
  /** 复盘结果不显示当前的「新增/已浏览」状态，避免把历史结果读成今天的待办。 */
  showStatus?: boolean
}): React.ReactElement {
  const { hit } = props
  const direction = directionView(hit.direction)
  // 新增原因/方向是相对前次评估的变化；旧结果没有该字段时按没有变化处理。
  const newRuleKeys = hit.newRuleKeys ?? []
  const evidenceText = hit.evidence
    .map((evidence) => `${evidence.ruleKey}：${evidenceSummary(evidence)}`)
    .join('；')
  const body = (
    <>
      <span style={{ ...row, width: '100%' }}>
        <strong>{hit.name}</strong>
        {hit.subjectKind === 'group'
          ? <span style={badge('idle')}>观察组</span>
          : <span style={mono}>{hit.code ?? hit.securityId}</span>}
        <span style={badge(direction.tone)}>{direction.label}</span>
        {props.showStatus === false ? null : hit.isNew
          ? (hit.viewedAt === null
            ? <span style={badge('warn')} title="还没有打开浏览过这条提示">未读</span>
            : <span style={badge('warn')} title="浏览后补数新增了原因或方向变化">新增</span>)
          : <span style={badge('idle')}>已浏览</span>}
        {newRuleKeys.length === 0 ? null : (
          <span style={badge('warn')} title={`相对前次结果新增原因/方向：${newRuleKeys.join('、')}`}>
            新增原因/方向
          </span>
        )}
        <span style={{ flex: 1 }} />
        <span style={note}>{hit.targetDate}</span>
      </span>
      <span style={{ ...row, width: '100%' }}>
        {hit.ruleKeys.map((key) => (
          <span key={key} style={{ ...badge('idle'), whiteSpace: 'normal' }}>
            {key} · {ruleLabel(key)}
          </span>
        ))}
      </span>
      {evidenceText === '' ? null : <span style={note}>{evidenceText}</span>}
    </>
  )
  const style = {
    ...listItem(props.active === true),
    flexDirection: 'column' as const,
    alignItems: 'stretch' as const,
    gap: 4,
    textAlign: 'left' as const,
  }
  if (props.onOpen === undefined) {
    return <div className="ds-monitoring-hit" style={style}>{body}</div>
  }
  return (
    <button type="button" className="ds-monitoring-hit" style={style} onClick={props.onOpen}>
      {body}
    </button>
  )
}

/** 单条提示的完整依据（只读）；星标区使用当前观察关系，命中依据继续使用已发布的结果。 */
function HitDetailCard(props: {
  detail: MonitorHitDetail
  starSecurity: ObservationSecurity | null
  starLoading: boolean
  starError: string | null
  viewNotice: string | null
  viewError: string | null
  viewRetryable: boolean
  busy: boolean
  marksViewed: boolean
  backRef: React.Ref<HTMLButtonElement>
  onBack: () => void
  onRetryView: () => void
  onOpenCandidate?: () => void
  onReview: () => void
  onStarsChanged: () => void | Promise<void>
}): React.ReactElement {
  const { detail } = props
  const direction = directionView(detail.direction)
  return (
    <section className="ds-monitoring-detail" style={card} aria-label="监控提示详情">
      <div style={cardHeader}>
        <button type="button" ref={props.backRef} style={button(false)} onClick={props.onBack}>返回提示列表</button>
        <strong>{detail.name}</strong>
        {detail.subjectKind === 'group'
          ? <span style={badge('idle')}>观察组</span>
          : <span style={mono}>{detail.code ?? detail.securityId}</span>}
        <span style={badge(direction.tone)}>{direction.label}</span>
        {detail.isNew
          ? (detail.viewedAt === null
            ? <span style={badge('warn')}>未读</span>
            : <span style={badge('warn')}>新增</span>)
          : <span style={badge('idle')}>已浏览</span>}
        {(detail.newRuleKeys ?? []).length === 0 ? null : (
          <span style={badge('warn')} title="相对前次同规则结果新增原因或方向">
            新增原因/方向：{(detail.newRuleKeys ?? []).join('、')}
          </span>
        )}
        <span style={{ flex: 1 }} />
        <span style={note}>评估日 {detail.targetDate}</span>
        <HitReference hit={detail} hideUnavailable={false} />
        {props.onOpenCandidate === undefined || detail.securityId === null ? null : (
          <button type="button" style={button(false)} disabled={props.busy} onClick={props.onOpenCandidate}
            title="只读定位到候选详情，不改变候选队列位置；在候选页点「从这里继续归类」才保存位置">
            打开候选（只读）
          </button>
        )}
        <button type="button" style={button(false)} disabled={props.busy} onClick={props.onReview}>
          准备复盘
        </button>
      </div>
      {!props.marksViewed ? <span style={note}>浏览单条规则时保留该主体的待看状态。</span> : detail.viewedAt === null ? (
        <span style={note}>打开详情会记为已浏览，不改变提示列表位置。</span>
      ) : (
        <span style={note}>已浏览于 {formatStamp(detail.viewedAt)}；只读依据不会随时间变化。</span>
      )}
      {props.viewNotice === null ? null : <span role="status" style={note}>{props.viewNotice}</span>}
      {props.viewError === null ? null : (
        <div style={row}>
          <span role="alert" style={{ ...note, color: color.error }}>{props.viewError}</span>
          {props.viewRetryable ? (
            <button type="button" style={button(false)} onClick={props.onRetryView}>用原请求核对浏览记录</button>
          ) : null}
        </div>
      )}
      {detail.reviewedBy.length === 0 ? null : (
        <span style={note}>已被 {detail.reviewedBy.length} 次复盘引用：{detail.reviewedBy.map((item) => item.label).join('、')}</span>
      )}

      <section aria-label="逐规则依据" style={{ ...stack, gap: 8 }}>
        <span style={cardTitle}>逐规则依据</span>
        <ul style={list}>
          {detail.evidence.map((evidence) => {
            const status = DATA_STATUS_LABELS[evidence.dataStatus]
            const evidenceDirection = evidence.direction === null ? null : directionView(evidence.direction)
            return (
              <li key={`${evidence.ruleKey}:${evidence.evaluationId}`}
                style={{ ...stack, gap: 4, padding: 8, border: `1px solid ${color.border}`, borderRadius: 8 }}>
                <div style={row}>
                  <strong>{evidence.ruleKey} · {ruleLabel(evidence.ruleKey)}</strong>
                  <span style={badge('idle')}>v{evidence.ruleVersion}</span>
                  <span style={badge(status?.tone ?? 'idle')}>{status?.label ?? '状态待确认'}</span>
                  {evidenceDirection === null ? null : <span style={badge(evidenceDirection.tone)}>{evidenceDirection.label}</span>}
                  <span style={{ flex: 1 }} />

                </div>
                <table style={{ ...table, fontSize: 13 }}>
                  <tbody>
                    <tr>
                      <th style={{ ...th, width: 92 }}>测量值</th>
                      <td style={td}>{pairsText(evidence.measurements, 8) || '—'}</td>
                    </tr>
                    <tr>
                      <th style={th}>阈值</th>
                      <td style={td}>{pairsText(evidence.thresholds, 8) || '—'}</td>
                    </tr>
                    <tr>
                      <th style={th}>覆盖</th>
                      <td style={td}>{pairsText(evidence.coverage, 6) || '—'}</td>
                    </tr>
                    <tr>
                      <th style={th}>{evidence.dataStatus === 'insufficient' ? '数据不足原因' : '说明'}</th>
                      <td style={td}>{evidence.reasons.length === 0 ? '—' : evidence.reasons.join('；')}</td>
                    </tr>
                  </tbody>
                </table>
                <details><summary>技术详情</summary><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(evidence, null, 2)}</pre></details>
              </li>
            )
          })}
        </ul>
      </section>

      {detail.previous.length === 0 ? null : (
        <section aria-label="前次同规则结果" style={{ ...stack, gap: 4 }}>
          <span style={cardTitle}>前次同规则结果</span>
          <div style={{ overflowX: 'auto' }}>
            <table style={table}>
              <thead>
                <tr>
                  <th style={th}>规则</th>
                  <th style={th}>评估日</th>
                  <th style={th}>是否命中</th>
                  <th style={th}>方向</th>
                  <th style={th}>测量值</th>
                </tr>
              </thead>
              <tbody>
                {detail.previous.map((previous, index) => (
                  <tr key={`${previous.ruleKey}:${previous.targetDate}:${index}`}>
                    <td style={td}>{previous.ruleKey}</td>
                    <td style={td}>{previous.targetDate}</td>
                    <td style={td}>{previous.matched ? '命中' : '未命中'}</td>
                    <td style={td}>{previous.direction === null ? '—' : directionView(previous.direction).label}</td>
                    <td style={{ ...td, maxWidth: 360 }}>{pairsText(previous.measurements, 4) || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {detail.securityId === null ? (
        <span style={note}>观察组提示不直接加星；可在个股详情对该组成员分别设置组内星标。</span>
      ) : props.starLoading && props.starSecurity === null ? (
        <section style={card} aria-label="所在观察组星标"><span style={note}>正在读取所在观察组…</span></section>
      ) : props.starSecurity === null ? (
        <section style={card} aria-label="所在观察组星标">
          <span style={{ ...note, color: props.starError === null ? color.muted : color.error }}>
            {props.starError === null ? '所在观察组读取失败；可用「打开候选（只读）」在个股详情设置星标。' : props.starError}
          </span>
        </section>
      ) : (
        <GroupStarSection
          key={props.starSecurity.securityId}
          security={props.starSecurity}
          allowJoin
          onChanged={props.onStarsChanged}
        />
      )}

      {detail.securityId === null ? null : (
        <>
          <div style={note}
            title={detail.market.seriesVersion === null ? undefined : `序列 v${detail.market.seriesVersion}`}>
            行情 {detail.market.adjustLabel}
            {detail.market.firstDate === null ? '' : ` · 已保存 ${detail.market.firstDate} 起`}
          </div>
          <MarketChart key={detail.securityId} securityId={detail.securityId} name={detail.name} code={detail.code ?? ''} />
        </>
      )}
      <span style={note}>
        只读详情：打开、浏览与附引用都不写入业务游标；加星或加入观察组只改观察关系，
        不改变这次评估结果，操作后仍留在本详情。
      </span>
    </section>
  )
}

/** 规则卡一次编辑提交的输入；`ruleKey` 由卡片本身固定。 */
type RuleUpdateDraft = Omit<MonitorRuleUpdateInput, 'ruleKey'>

/** 规则范围里的观察组列表；缺失或旧字段按“全部观察组”处理。 */
function scopeGroupIdsOf(scope: Record<string, unknown>): string[] {
  const raw = scope.groupIds
  return Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === 'string' && item !== '')
    : []
}

/** 单条规则的编辑卡：启停、已知参数字段、作用范围与版本历史。 */
function RuleCard(props: {
  rule: RuleWithVersions
  disabled: boolean
  /** 观察组选项：R6 的“作用观察组”多选与组名回退用。 */
  groups: readonly ObservationGroup[]
  groupsError?: string | null
  onReloadGroups?: () => void | Promise<void>
  onChanged: (result: MonitorRuleUpdateResult) => void | Promise<void>
  onReload: () => void | Promise<void>
  /** 409 等需要重新读取的提示放到父级，避免规则重载后组件重挂载丢掉说明。 */
  onNotice?: (message: string) => void
}): React.ReactElement {
  const { rule } = props
  const fields = MONITOR_RULE_FIELDS[rule.ruleKey]
  const [enabled, setEnabled] = React.useState(rule.enabled)
  const readDrafts = (params: Record<string, unknown>): Record<string, string> => {
    const initial: Record<string, string> = {}
    for (const field of fields) {
      const value = params[field.key]
      if (value === undefined || value === null) initial[field.key] = ''
      else if (Array.isArray(value)) initial[field.key] = value.map((item) => String(item)).join('、')
      else initial[field.key] = String(value)
    }
    return initial
  }
  const [drafts, setDrafts] = React.useState(() => readDrafts(rule.params))
  const [scopeGroupIds, setScopeGroupIds] = React.useState<string[]>(() => scopeGroupIdsOf(rule.scope))
  const baseline = React.useRef({ drafts, enabled, scopeGroupIds })
  const [pending, setPending] = React.useState<PendingCommand<RuleUpdateDraft> | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [showVersions, setShowVersions] = React.useState(false)
  const [draftVersion, setDraftVersion] = React.useState(rule.version)
  const [versionConflict, setVersionConflict] = React.useState(false)
  const locked = props.disabled || busy

  const buildParams = (): Record<string, unknown> => {
    const params: Record<string, unknown> = { ...rule.params }
    for (const field of fields) {
      const raw = (drafts[field.key] ?? '').trim()
      if (raw === '') continue
      if (field.kind === 'number') {
        const value = Number(raw)
        if (Number.isFinite(value)) params[field.key] = value
      } else if (field.kind === 'number-list') {
        params[field.key] = raw
          .split(/[,，、\s]+/)
          .filter((token) => token !== '')
          .map((token) => (Number.isFinite(Number(token)) ? Number(token) : token))
      } else {
        // text-list：Core 的 states 等字符串数组参数；按逗号/顿号/空白拆开。
        params[field.key] = raw.split(/[,，、\s]+/).filter((token) => token !== '')
      }
    }
    return params
  }

  /** R6 的作用观察组；其它规则沿用 Core 已有的范围，不主动改写。 */
  const buildScope = (): Record<string, unknown> | undefined => {
    if (rule.ruleKey !== 'R6') return undefined
    return { groupIds: [...scopeGroupIds] }
  }

  const toggleScopeGroup = (groupId: string, checked: boolean): void => {
    setScopeGroupIds((current) => checked
      ? [...current.filter((id) => id !== groupId), groupId]
      : current.filter((id) => id !== groupId))
  }

  const submit = async (retry = false): Promise<void> => {
    if (busy || (pending !== null && !retry)) return
    const operation: PendingCommand<RuleUpdateDraft> = retry && pending !== null
      ? pending
      : {
          requestId: crypto.randomUUID(),
          input: {
            enabled,
            params: buildParams(),
            scope: buildScope(),
            expectedVersion: draftVersion,
          },
        }
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const result = await api.updateMonitorRule(operation.requestId, {
        ruleKey: rule.ruleKey,
        enabled: operation.input.enabled,
        params: operation.input.params,
        ...(operation.input.scope === undefined ? {} : { scope: operation.input.scope }),
        expectedVersion: operation.input.expectedVersion,
      })
      setPending(null)
      const committed = { drafts: readDrafts(result.rule.params), enabled: result.rule.enabled,
        scopeGroupIds: scopeGroupIdsOf(result.rule.scope) }
      baseline.current = committed
      setDrafts(committed.drafts)
      setEnabled(committed.enabled)
      setScopeGroupIds(committed.scopeGroupIds)
      setDraftVersion(result.rule.version)
      setVersionConflict(false)
      setNotice(result.nextStep)
      await props.onChanged(result)
    } catch (cause) {
      if (rejected(cause)) {
        setPending(null)
        if (cause instanceof ApiFailure && cause.code === 'state-conflict') {
          const message = '规则已有新版本。请核对当前配置后，继续提交保留的输入。'
          setVersionConflict(true)
          setError(message)
          props.onNotice?.(message)
          await props.onReload()
        } else {
          setError(messageOf(cause))
        }
      } else {
        setPending(operation)
        setError('没有拿到规则更新的确定结果；可用原请求核对，不会重复生成版本。')
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="ds-monitoring-rule" style={card} aria-label={`${rule.ruleKey} ${ruleLabel(rule.ruleKey)}`}>
      <div style={cardHeader}>
        <span style={cardTitle}>{rule.ruleKey} · {ruleLabel(rule.ruleKey)}</span>
        <span style={badge(enabled ? 'ok' : 'idle')}>{enabled ? '已启用' : '已停用'}</span>
        <span style={note}>当前 v{rule.version} · 更新于 {formatStamp(rule.updatedAt)}</span>
        <span style={{ flex: 1 }} />
        <button type="button" style={button(false)} onClick={() => setShowVersions((value) => !value)}>
          {showVersions ? '收起版本历史' : `版本历史（${rule.versions.length}）`}
        </button>
      </div>
      <span style={note}>{ruleDetail(rule.ruleKey)}</span>
      <label style={{ ...row, fontSize: 13 }}>
        <input type="checkbox" checked={enabled} disabled={locked || pending !== null}
          onChange={(event) => setEnabled(event.target.checked)} />
        <span>启用这条规则</span>
      </label>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 200px), 1fr))', gap: '6px 12px' }}>
        {fields.map((field) => (
          <label key={field.key} style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: 12 }}>
            <span style={note}>{field.label}</span>
            <input
              type="text"
              inputMode={field.kind === 'text-list' ? 'text' : 'decimal'}
              value={drafts[field.key] ?? ''}
              disabled={locked || pending !== null}
              onChange={(event) => setDrafts((values) => ({ ...values, [field.key]: event.target.value }))}
              style={{ padding: '4px 6px', borderRadius: 6, border: `1px solid ${color.borderStrong}`, background: 'transparent', color: 'inherit' }}
            />
          </label>
        ))}
      </div>
      {rule.ruleKey === 'R6' ? (
        <section aria-label="作用观察组" style={{ ...stack, gap: 6 }}>
          <div style={row}>
            <span style={note}>作用观察组（不选=全部观察组）</span>
            {props.onReloadGroups === undefined ? null : (
              <button type="button" style={button(false)} disabled={locked || pending !== null}
                onClick={() => void props.onReloadGroups?.()}>
                重新读取观察组
              </button>
            )}
          </div>
          {props.groupsError === null || props.groupsError === undefined ? null : (
            <span style={{ ...note, color: color.warn }}>观察组列表读取失败：{props.groupsError}</span>
          )}
          {props.groups.length === 0 ? (
            <span style={note}>还没有读到观察组；不选表示统计全部观察组。</span>
          ) : (
            <div style={row}>
              {props.groups.map((group) => (
                <label key={group.groupId} style={{ ...row, fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={scopeGroupIds.includes(group.groupId)}
                    disabled={locked || pending !== null}
                    onChange={(event) => toggleScopeGroup(group.groupId, event.target.checked)}
                  />
                  <span>{group.name}</span>
                </label>
              ))}
            </div>
          )}
          <span style={note}>
            当前范围：{scopeGroupIds.length === 0 ? '全部观察组' : scopeGroupIds.map((groupId) => groupName(groupId, props.groups)).join('、')}
            （提交后生成新版本；留空表示全部组。）
          </span>
        </section>
      ) : (
        <details><summary>技术详情</summary><pre>{JSON.stringify(rule.scope, null, 2)}</pre></details>
      )}
      {notice === null ? null : <span role="status" style={note}>{notice}</span>}
      {error === null ? null : <p style={errorText} role="alert">{error}</p>}
      {versionConflict ? <div style={stack}>
        <span style={note}>当前 v{rule.version} · {pairsText(rule.params, Object.keys(rule.params).length)}</span>
        <button type="button" style={button(false)} disabled={locked || rule.version === draftVersion} onClick={() => {
          const latest = { drafts: readDrafts(rule.params), enabled: rule.enabled, scopeGroupIds: scopeGroupIdsOf(rule.scope) }
          const original = baseline.current
          setDrafts(Object.fromEntries(fields.map(({ key }) => [key,
            drafts[key] === original.drafts[key] ? latest.drafts[key]! : drafts[key]!,
          ])))
          if (enabled === original.enabled) setEnabled(latest.enabled)
          const added = scopeGroupIds.filter((id) => !original.scopeGroupIds.includes(id))
          const removed = original.scopeGroupIds.filter((id) => !scopeGroupIds.includes(id))
          setScopeGroupIds([...new Set([...latest.scopeGroupIds.filter((id) => !removed.includes(id)), ...added])])
          baseline.current = latest
          setDraftVersion(rule.version)
          setVersionConflict(false)
          setError(null)
        }}>采用当前版本继续编辑</button>
      </div> : null}
      <div style={row}>
        <button type="button" style={button(true)} disabled={locked || pending !== null || versionConflict} onClick={() => void submit()}>
          {busy ? '正在提交…' : '提交规则修改'}
        </button>
        {pending === null ? null : (
          <button type="button" style={button(false)} disabled={busy} onClick={() => void submit(true)}>
            用原请求核对规则更新
          </button>
        )}
      </div>
      {showVersions ? (
        <div style={{ overflowX: 'auto' }}>
          <table style={table}>
            <thead>
              <tr>
                <th style={th}>版本</th>
                <th style={th}>启停</th>
                <th style={th}>参数</th>
                <th style={th}>更新于</th>
                <th style={th}>操作者</th>
              </tr>
            </thead>
            <tbody>
              {rule.versions.map((version) => (
                <tr key={version.version}>
                  <td style={td}>v{version.version}</td>
                  <td style={td}>{version.enabled ? '启用' : '停用'}</td>
                  <td style={{ ...td, maxWidth: 420 }}>{pairsText(version.params, Object.keys(version.params).length)}</td>
                  <td style={td}>{formatStamp(version.createdAt)}</td>
                  <td style={td}>{version.actorId}</td>
                </tr>
              ))}
              {rule.versions.length === 0 ? (
                <tr>
                  <td style={td} colSpan={5}><span style={note}>还没有历史版本记录。</span></td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  )
}

/** 规则管理委派的固定范围：不带证券，授权在规则本身。 */
const RULE_DELEGATION_SCOPE: CollaborationScope = {
  kind: 'monitoring',
  label: '监控规则',
  securities: [],
  filters: null,
}

export function MonitoringWorkspace(props: MonitoringWorkspaceProps): React.ReactElement {
  const [section, setSection] = React.useState<Section>('hits')
  const [status, setStatus] = React.useState<MonitorStatusView | null>(null)
  const [statusLoading, setStatusLoading] = React.useState(false)
  const [statusError, setStatusError] = React.useState<string | null>(null)
  const [rulesView, setRulesView] = React.useState<MonitorRulesView | null>(null)
  const [rulesLoading, setRulesLoading] = React.useState(false)
  const [rulesError, setRulesError] = React.useState<string | null>(null)
  const [rulesNotice, setRulesNotice] = React.useState<string | null>(null)
  /** 规则管理委派对话框：把「调整规则」交给会话，Agent 在授权内提交 rule.update。 */
  const [ruleDelegationOpen, setRuleDelegationOpen] = React.useState(false)

  const [date, setDate] = React.useState('')
  const [ruleFilter, setRuleFilter] = React.useState<'' | MonitorRuleKey>('')
  const [onlyNew, setOnlyNew] = React.useState(false)
  const [hitResult, setHitResult] = React.useState<{ rule: string; onlyNew: boolean; view: MonitorHitsView } | null>(null)
  const [pendingHitCount, setPendingHitCount] = React.useState<number | null>(null)
  const [hitsLoading, setHitsLoading] = React.useState(false)
  const [hitsError, setHitsError] = React.useState<string | null>(null)
  const [offset, setOffset] = React.useState(0)

  const [running, setRunning] = React.useState(false)
  const [runResult, setRunResult] = React.useState<MonitorRunResult | null>(null)
  const [runError, setRunError] = React.useState<string | null>(null)
  const [runNotice, setRunNotice] = React.useState<string | null>(null)
  const [runProgress, setRunProgress] = React.useState<string | null>(null)
  const [runPending, setRunPending] = React.useState<PendingCommand<{
    targetDate?: string
    ruleKeys?: string[]
  }> | null>(null)

  const [openKey, setOpenKey] = React.useState<string | null>(null)
  const [detail, setDetail] = React.useState<MonitorHitDetail | null>(null)
  const [detailLoading, setDetailLoading] = React.useState(false)
  const [detailError, setDetailError] = React.useState<string | null>(null)
  const [viewNotice, setViewNotice] = React.useState<string | null>(null)
  const [viewError, setViewError] = React.useState<string | null>(null)
  const [viewRetryable, setViewRetryable] = React.useState(false)
  const [starSecurity, setStarSecurity] = React.useState<ObservationSecurity | null>(null)
  const [starLoading, setStarLoading] = React.useState(false)
  const [starError, setStarError] = React.useState<string | null>(null)

  const [startDate, setStartDate] = React.useState('')
  const [endDate, setEndDate] = React.useState('')
  const [rangeMode, setRangeMode] = React.useState<'周' | '月' | '自定义'>('自定义')
  /** 从复盘带入业务统计的日期范围；nonce 变化才覆盖用户当前输入。 */
  const [statsPrefill, setStatsPrefill] = React.useState<{
    startDate: string
    endDate: string
    nonce: number
  } | null>(null)
  const [reviewRuleKey, setReviewRuleKey] = React.useState<'' | MonitorRuleKey>('')
  const [reviewGroupId, setReviewGroupId] = React.useState('')
  const [reviewSecurityId, setReviewSecurityId] = React.useState('')
  const [securityQuery, setSecurityQuery] = React.useState('')
  const [securityResults, setSecurityResults] = React.useState<SecuritySearchItem[] | null>(null)
  const [securitySearching, setSecuritySearching] = React.useState(false)
  const [securityError, setSecurityError] = React.useState<string | null>(null)
  const [groupOptions, setGroupOptions] = React.useState<ObservationGroup[]>([])
  const [groupsError, setGroupsError] = React.useState<string | null>(null)
  const [reviewLabel, setReviewLabel] = React.useState('')
  const [reviewRows, setReviewRows] = React.useState<ReviewRow[] | null>(null)
  const [reviewSignature, setReviewSignature] = React.useState<string | null>(null)
  const [reviewLoading, setReviewLoading] = React.useState(false)
  const [reviewProgress, setReviewProgress] = React.useState<string | null>(null)
  /** 最近一次浏览时服务端返回的范围内评估日数；只用于说明，不参与过滤。 */
  const [reviewDateCount, setReviewDateCount] = React.useState<number | null>(null)
  const [reviewError, setReviewError] = React.useState<string | null>(null)
  const [reviewNotice, setReviewNotice] = React.useState<string | null>(null)
  const [reviewSaving, setReviewSaving] = React.useState(false)
  const [reviewSavePending, setReviewSavePending] = React.useState<PendingCommand<ReviewSaveInput> | null>(null)
  const [reviews, setReviews] = React.useState<MonitorReviewsView | null>(null)
  const [reviewsLoading, setReviewsLoading] = React.useState(false)
  const [reviewsError, setReviewsError] = React.useState<string | null>(null)
  const [readReview, setReadReview] = React.useState<MonitorReviewView | null>(null)
  const [readReviewLoading, setReadReviewLoading] = React.useState(false)
  const [readReviewError, setReadReviewError] = React.useState<string | null>(null)
  const [readReviewId, setReadReviewId] = React.useState<string | null>(null)

  const statusSeq = React.useRef(0)
  const rulesSeq = React.useRef(0)
  const hitsSeq = React.useRef(0)
  const detailSeq = React.useRef(0)
  const starSeq = React.useRef(0)
  const reviewReadSeq = React.useRef(0)
  const reviewBrowseSeq = React.useRef(0)
  const detailKeyRef = React.useRef<string | null>(null)
  const detailRef = React.useRef<MonitorHitDetail | null>(null)
  const lastHitButton = React.useRef<HTMLElement | null>(null)
  const dateSelect = React.useRef<HTMLSelectElement>(null)
  const focusDetailBack = React.useCallback((element: HTMLButtonElement | null) => { element?.focus() }, [])
  const viewAttempt = React.useRef<{ key: string; requestId: string; done: boolean } | null>(null)
  const offsetRef = React.useRef(0)
  const effectiveDateRef = React.useRef<string | null>(null)
  const sectionRef = React.useRef<Section>('hits')
  /** 已应用过的预填身份（nonce+对象）；相同身份不重复覆盖用户当前筛选。 */
  const prefillSeen = React.useRef<string | null>(null)
  const factsSeen = React.useRef(props.factsToken ?? 0)
  /** 当前页签是否可见；受理运行后的后台轮询在隐藏时停止，避免打扰 Host。 */
  const activeRef = React.useRef(props.active)
  activeRef.current = props.active

  const loadStatus = React.useCallback(async (): Promise<MonitorStatusView | null> => {
    const token = ++statusSeq.current
    setStatusLoading(true)
    try {
      const next = await api.fetchMonitoringStatus()
      if (token !== statusSeq.current) return null
      setStatus(next)
      setStatusError(null)
      return next
    } catch (cause) {
      if (token === statusSeq.current) setStatusError(messageOf(cause))
      return null
    } finally {
      if (token === statusSeq.current) setStatusLoading(false)
    }
  }, [])

  const loadRules = React.useCallback(async (): Promise<void> => {
    const token = ++rulesSeq.current
    setRulesLoading(true)
    try {
      const next = await api.fetchMonitoringRules()
      if (token !== rulesSeq.current) return
      setRulesView(next)
      setRulesError(null)
    } catch (cause) {
      if (token === rulesSeq.current) setRulesError(messageOf(cause))
    } finally {
      if (token === rulesSeq.current) setRulesLoading(false)
    }
  }, [])

  const loadReviews = React.useCallback(async (): Promise<void> => {
    setReviewsLoading(true)
    try {
      const next = await api.fetchMonitoringReviews()
      setReviews(next)
      setReviewsError(null)
    } catch (cause) {
      setReviewsError(messageOf(cause))
    } finally {
      setReviewsLoading(false)
    }
  }, [])

  const loadGroupOptions = React.useCallback(async (): Promise<void> => {
    try {
      const next = await api.fetchObservationGroups()
      setGroupOptions(next.groups)
      setGroupsError(null)
    } catch (cause) {
      setGroupsError(messageOf(cause))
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

  const loadHits = React.useCallback(async (targetDate: string | null, targetOffset: number): Promise<void> => {
    const token = ++hitsSeq.current
    setHitsLoading(true)
    setHitsError(null)
    setPendingHitCount(null)
    const filters = {
      ...(targetDate === null ? {} : { date: targetDate }),
      ...(ruleFilter === '' ? {} : { ruleKey: ruleFilter }),
    }
    try {
      const next = await api.fetchMonitoringHits({
        ...filters,
        includeViewed: !onlyNew,
        offset: targetOffset,
        limit: HIT_PAGE,
      })
      if (token !== hitsSeq.current) return
      // Core 已按同股同日先合并再分页，每页返回的就是最终展示行，不再二次合并。
      setHitResult({ rule: ruleFilter, onlyNew, view: next })
      setHitsError(null)
      setOffset(next.offset)
      if (onlyNew) setPendingHitCount(next.total)
      else void api.fetchMonitoringHits({
        ...filters, ...(next.date === null ? {} : { date: next.date }), includeViewed: false, limit: 1,
      }).then((pending) => {
        if (token === hitsSeq.current) setPendingHitCount(pending.total)
      }).catch(() => { /* 已读取的完整命中数仍可使用。 */ })
    } catch (cause) {
      if (token === hitsSeq.current) setHitsError(messageOf(cause))
    } finally {
      if (token === hitsSeq.current) setHitsLoading(false)
    }
  }, [ruleFilter, onlyNew])

  const dates = sortedDates(status?.evaluatedDates ?? [])
  const selectableDates = sortedDates([...new Set([...dates, ...(status?.pendingDates ?? []), ...(status?.latestTargetDate ? [status.latestTargetDate] : [])])])
  const effectiveDate = date !== '' ? date : status?.latestEvaluatedDate ?? dates[0] ?? null
  const hits = hitResult?.rule === ruleFilter && hitResult.onlyNew === onlyNew && hitResult.view.date === effectiveDate
    ? hitResult.view : null
  offsetRef.current = offset
  effectiveDateRef.current = effectiveDate
  sectionRef.current = section
  detailRef.current = detail

  // 首次进入与页签切换：读取状态与规则；业务事实只在 factsToken 变化时回读。
  React.useEffect(() => {
    if (!props.active) return
    void loadStatus()
    void loadRules()
  }, [props.active, loadStatus, loadRules])

  React.useEffect(() => {
    if (!props.active) return
    const changed = (props.factsToken ?? 0) !== factsSeen.current
    factsSeen.current = props.factsToken ?? 0
    if (!changed) return
    void loadStatus()
    void loadHits(effectiveDateRef.current, offsetRef.current)
    // 发布信号也包含规则版本：规则页打开着时，别的入口（人工或 Agent）调整规则
    // 后必须重读，不能继续用缓存的旧版本和旧编辑器内容提交。
    void loadRules()
    if (sectionRef.current === 'review') void loadReviews()
    const shown = detailRef.current
    if (shown !== null) {
      const token = ++detailSeq.current
      void api.fetchMonitoringHit(shown.targetDate, shown.subjectKind, shown.subjectId,
        shown.evidence.map((entry) => entry.evaluationId)).then((next) => {
        if (token !== detailSeq.current) return
        setDetail(next)
        if (next.securityId !== null) void loadStars(next.securityId)
      }).catch(() => {
        // 详情回读失败保留当前内容；用户可再次打开或刷新。
      })
    }
  }, [props.active, props.factsToken, loadStatus, loadHits, loadRules, loadReviews, loadStars])

  // 离开页签只作废在途的详情读取，不丢弃已打开的详情：从监控提示打开候选
  // （只读定位）再返回时，应回到原来的提示详情位置，而不是列表顶部。
  React.useEffect(() => {
    if (props.active) return
    ++detailSeq.current
    setViewError(null)
    setViewRetryable(false)
  }, [props.active])

  // 返回监控页且详情仍打开时，按同一业务身份只读回读一次；不移动列表位置。
  React.useEffect(() => {
    if (!props.active) return
    const shown = detailRef.current
    if (shown === null) return
    const token = ++detailSeq.current
    void api.fetchMonitoringHit(shown.targetDate, shown.subjectKind, shown.subjectId,
      shown.evidence.map((entry) => entry.evaluationId)).then((next) => {
      if (token !== detailSeq.current) return
      setDetail(next)
      if (next.securityId !== null) void loadStars(next.securityId)
    }).catch(() => {
      // 回读失败保留当前内容；用户可再次刷新或重新打开详情。
    })
  }, [props.active, loadStars])

  // 筛选或日期变化时从第一页重新读取提示；不写任何位置。
  React.useEffect(() => {
    if (!props.active) return
    void loadHits(effectiveDate, 0)
  }, [props.active, effectiveDate, loadHits])

  // 进入复盘页或规则页时读取组选项；规则页的 R6 需要它来编辑作用观察组。
  React.useEffect(() => {
    if (!props.active) return
    if (section !== 'review' && section !== 'settings' && section !== 'rules') return
    void loadGroupOptions()
    if (section === 'review') void loadReviews()
  }, [props.active, section, loadGroupOptions, loadReviews])

  /**
   * 从个股/观察组进入时预填筛选并切到复盘页。
   *
   * `initialNonce` 让相同对象的重复进入也生效；身份未变（普通重渲染）时不覆盖用户
   * 正在调整的筛选。日期范围保留默认值，只清空上一次浏览结果，不伪造浏览位置。
   */
  React.useEffect(() => {
    if (!props.active) return
    const identity = [
      props.initialNonce ?? 0,
      props.initialSecurityId ?? '',
      props.initialGroupId ?? '',
    ].join('|')
    if (identity === prefillSeen.current) return
    prefillSeen.current = identity
    const securityId = props.initialSecurityId ?? ''
    const groupId = props.initialGroupId ?? ''
    if (securityId === '' && groupId === '') return
    // 从新入口进入时只预填该对象：清掉上一次的证券/组筛选，避免两个入口叠加。
    setReviewSecurityId(securityId)
    setRangeMode('自定义')
    setReviewGroupId(groupId)
    setReviewRuleKey('')
    setSecurityQuery('')
    setSecurityResults(null)
    setReviewRows(null)
    setReviewSignature(null)
    setReviewDateCount(null)
    setReviewError(null)
    setReviewNotice('已按进入入口预填周期复盘条件；点「浏览匹配结果」核对后留存。')
    setSection('review')
  }, [props.active, props.initialNonce, props.initialSecurityId, props.initialGroupId])

  // 复盘默认日期范围：最近一个已评估交易日往前 30 天；用户改过就不覆盖。
  React.useEffect(() => {
    if (!props.active || startDate !== '' || endDate !== '') return
    const latest = dates[0]
    if (latest === undefined) return
    setEndDate(latest)
    setStartDate(shiftDate(latest, -30))
  }, [props.active, dates, startDate, endDate])

  const markViewed = async (hit: MonitorHit | MonitorHitDetail, retry = false): Promise<void> => {
    const key = hitKey(hit)
    const attempt = viewAttempt.current
    if (attempt === null || attempt.key !== key) return
    if (!retry && attempt.done) return
    setViewError(null)
    setViewRetryable(false)
    try {
      const result = await api.markMonitoringHitViewed(attempt.requestId, {
        targetDate: hit.targetDate,
        subjectKind: hit.subjectKind,
        subjectId: hit.subjectId,
      })
      attempt.done = true
      if (detailKeyRef.current === key) setViewNotice('已记为已浏览（不改变提示列表位置）。')
      setHitResult((current) => current === null ? current : { ...current, view: {
        ...current.view,
        hits: current.view.hits.map((entry) => hitKey(entry) === key
          ? { ...entry, viewedAt: result.viewedAt, isNew: false, newRuleKeys: [] }
          : entry),
      } })
      setDetail((current) => current !== null && hitKey(current) === key
        ? { ...current, viewedAt: result.viewedAt, isNew: false, newRuleKeys: [] }
        : current)
      if (!onlyNew && hit.targetDate === effectiveDateRef.current) {
        const token = hitsSeq.current
        void api.fetchMonitoringHits({ date: hit.targetDate, ...(ruleFilter === '' ? {} : { ruleKey: ruleFilter }),
          includeViewed: false, limit: 1 }).then((pending) => {
          if (token === hitsSeq.current) setPendingHitCount(pending.total)
        }).catch(() => { /* 完整榜单仍可使用。 */ })
      } else if (onlyNew && detailKeyRef.current === null && hit.targetDate === effectiveDateRef.current) {
        void loadHits(hit.targetDate, offsetRef.current)
      }
    } catch (cause) {
      if (rejected(cause)) {
        attempt.done = true
        if (detailKeyRef.current === key) setViewError(`浏览记录没有保存：${messageOf(cause)}`)
      } else if (detailKeyRef.current === key) {
        setViewRetryable(true)
        setViewError('没有拿到浏览记录的确定结果；可用原请求核对，不会重复写入。')
      }
    }
  }

  const openHit = async (hit: MonitorHit): Promise<void> => {
    const key = hitKey(hit)
    lastHitButton.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const token = ++detailSeq.current
    ++starSeq.current
    detailKeyRef.current = key
    viewAttempt.current = { key, requestId: crypto.randomUUID(), done: false }
    setOpenKey(key)
    setDetail(null)
    setDetailError(null)
    setDetailLoading(true)
    setViewNotice(null)
    setViewError(null)
    setViewRetryable(false)
    setStarSecurity(null)
    setStarError(null)
    setStarLoading(false)
    try {
      const next = await api.fetchMonitoringHit(hit.targetDate, hit.subjectKind, hit.subjectId,
        ruleFilter === '' ? undefined : hit.evidence.map((entry) => entry.evaluationId))
      if (token !== detailSeq.current) return
      setDetail(next)
      if (next.securityId !== null) void loadStars(next.securityId)
      // 已浏览后同日补数可能产生新依据：此时 viewedAt 已有值但 isNew 为真，
      // 打开详情时更新浏览摘要，让本次读过的依据从筛选结果中移除。
      if (ruleFilter === '' && (next.viewedAt === null || next.isNew)) void markViewed(next)
    } catch (cause) {
      if (token === detailSeq.current) setDetailError(messageOf(cause))
    } finally {
      if (token === detailSeq.current) setDetailLoading(false)
    }
  }

  const closeHit = (): void => {
    ++detailSeq.current
    ++starSeq.current
    detailKeyRef.current = null
    viewAttempt.current = null
    setOpenKey(null)
    setDetail(null)
    setDetailError(null)
    setStarSecurity(null)
    setStarLoading(false)
    setViewNotice(null)
    setViewError(null)
    setViewRetryable(false)
    // 隐藏已浏览时按原页偏移回读，移除本次读过的提示。
    if (onlyNew) void loadHits(effectiveDateRef.current, offsetRef.current)
    const previous = lastHitButton.current
    lastHitButton.current = null
    if (previous || dateSelect.current) requestAnimationFrame(() => {
      if (previous?.isConnected && !onlyNew) previous.focus()
      else dateSelect.current?.focus()
    })
  }

  /**
   * 等受理的后台评估完成：每 1s 先读本次 requestId 的回执（后台结算时写入最终结果，
   * 不受后续自动轮次替换 `lastRun` 影响），再读 `monitoring.status` 作为兜底：
   * 已失败且没有回执的轮次仍可用同一个请求重试。最多等 60 秒。
   *
   * 轮询只在监控页可见时进行；离开页签时停止，回来后发布签名变化会触发回读。
   */
  const waitForRun = async (requestId: string, runId: string): Promise<'done' | 'interrupted' | 'timeout' | 'left'> => {
    const readSettlement = async (): Promise<'done' | 'pending' | 'left'> => {
      const receipt = await api.fetchReceipt(requestId)
      if (!activeRef.current) return 'left'
      const settled = receipt?.result as unknown as MonitorRunResult | undefined
      if (settled === undefined || settled.status === 'accepted') return 'pending'
      setRunResult(settled)
      setRunProgress(null)
      return 'done'
    }
    const deadline = Date.now() + RUN_POLL_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (!activeRef.current) return 'left'
      await new Promise<void>((resolve) => setTimeout(resolve, RUN_POLL_INTERVAL_MS))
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
        setStatus(next)
        setStatusError(null)
        const finished = next.recentRuns?.find((run) => run.runId === runId && run.finishedAt !== null)
          ?? (next.lastRun?.runId === runId ? next.lastRun : undefined)
        if (finished?.status === 'failed') {
          // 轮次可能在两次查询之间刚结算，先区分失败回执与没有回执的中断。
          const outcome = await readSettlement()
          if (outcome !== 'pending') return outcome
          setRunProgress(null)
          setRunError(`${finished.message ?? '本轮评估未能完成。'} 可用原请求核对或重试。`)
          return 'interrupted'
        }
        if (finished != null) continue // 下次读取结算回执再更新本次评估结果。
        const runningDates = next.running == null ? [] : next.running.targetDates
        setRunProgress(next.running == null
          ? '评估已受理，正在等待运行开始…'
          : `正在评估${Array.isArray(runningDates) && runningDates.length === 0 ? '' : ` ${runningDates.join('、')}`}…`)
      } catch {
        // 轮询只是回读运行状态：一次失败不代表评估失败，下一轮再试。
      }
    }
    return 'timeout'
  }

  const runEvaluation = async (retry = false, scope: 'pending' | 'date' = 'pending'): Promise<void> => {
    if (running || (runPending !== null && !retry)) return
    const input = retry && runPending !== null
      ? runPending.input
      : {
          // 立即评估默认补到期/待补周期；只有显式「重评所选日期」才固定到该日。
          ...(scope === 'date' && effectiveDate !== null ? { targetDate: effectiveDate } : {}),
          ...(ruleFilter === '' ? {} : { ruleKeys: [ruleFilter] }),
        }
    const operation = retry && runPending !== null
      ? runPending
      : { requestId: crypto.randomUUID(), input }
    setRunning(true)
    setRunError(null)
    setRunNotice(null)
    setRunProgress(null)
    try {
      const result = await api.runMonitoring(operation.requestId, operation.input)
      setRunPending(null)
      setRunResult(result)
      // 受理后由后台运行：轮询状态直到本轮完成，再回读提示与规则。
      if (result.status === 'accepted' && typeof result.runId === 'string' && result.runId !== '') {
        setRunProgress('评估已受理，正在等待完成…')
        const outcome = await waitForRun(operation.requestId, result.runId)
        if (outcome === 'left') {
          setRunProgress(null)
          setRunNotice('已离开监控页；评估在后台继续，发布状态变化后会自动回读。')
          return
        }
        if (outcome === 'interrupted') {
          setRunPending(operation)
          return
        }
        if (outcome === 'timeout') {
          setRunPending(operation)
          setRunProgress(null)
          setRunError(
            `评估已受理，但 ${Math.round(RUN_POLL_TIMEOUT_MS / 1000)} 秒内没有看到完成；`
            + '可用原请求核对评估结果，或稍后点顶栏「刷新」回读监控事实。',
          )
          return
        }
        setRunNotice('评估已完成；已重新读取监控状态与提示。')
      }
      await loadStatus()
      await loadHits(effectiveDateRef.current, 0)
      if (sectionRef.current === 'review') void loadReviews()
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

  const runSecuritySearch = async (): Promise<void> => {
    const term = securityQuery.trim()
    if (term === '') {
      setSecurityResults(null)
      setSecurityError(null)
      return
    }
    setSecuritySearching(true)
    setSecurityError(null)
    try {
      const result = await api.searchSecurities(term, 10)
      setSecurityResults(result.items)
    } catch (cause) {
      setSecurityResults(null)
      setSecurityError(messageOf(cause))
    } finally {
      setSecuritySearching(false)
    }
  }

  const currentFilters = (): ReviewFilterSnapshot => ({
    startDate,
    endDate,
    ruleKey: reviewRuleKey,
    groupId: reviewGroupId,
    securityId: reviewSecurityId,
  })

  const filterSignature = reviewSignatureOf(currentFilters())
  React.useEffect(() => {
    ++reviewBrowseSeq.current
    setReviewLoading(false)
    setReviewProgress(null)
    setReviewRows(null)
    setReviewSignature(null)
    setReviewDateCount(null)
  }, [filterSignature])

  const browseReview = async (refresh = false): Promise<void> => {
    if (startDate === '' || endDate === '') {
      setReviewError('请先选择起止评估日期。')
      return
    }
    if (startDate > endDate) {
      setReviewError('起始日期不能晚于结束日期。')
      return
    }
    const token = ++reviewBrowseSeq.current
    const current = (): boolean => token === reviewBrowseSeq.current
    setReviewLoading(true)
    setReviewError(null)
    setReviewNotice(null)
    if (!refresh) setReviewRows(null)
    setReviewSignature(null)
    setReviewDateCount(null)
    const collected: ReviewRow[] = []
    const failures: string[] = []
    try {
      // 复盘按实际评估日范围读取，不再用最近 60 天的 evaluatedDates 近似过滤。
      setReviewProgress('正在读取范围内已评估交易日…')
      const range = await api.fetchMonitoringDates(startDate, endDate)
      if (!current()) return
      const targetDates = sortedDates(range.dates).reverse()
      setReviewDateCount(targetDates.length)
      if (targetDates.length === 0) {
        setReviewRows(null)
        setReviewError(`${startDate} 至 ${endDate} 之间还没有已评估交易日。可在规则榜单先立即评估，或调整日期范围。`)
        return
      }
      if (range.truncated || targetDates.length > REVIEW_DATE_LIMIT) {
        setReviewError(
          `范围内有 ${targetDates.length} 个已评估交易日（服务端${range.truncated ? '按上限截断' : '返回'}），`
          + `超过一次浏览上限 ${REVIEW_DATE_LIMIT} 个；请缩小日期范围后重新浏览。`,
        )
        return
      }
      for (let index = 0; index < targetDates.length; index += 1) {
        const day = targetDates[index]!
        setReviewProgress(`正在读取 ${index + 1} / ${targetDates.length}：${day}`)
        try {
          let pageOffset = 0
          let expectedTotal: number | null = null
          for (;;) {
            const page = await api.fetchMonitoringHits({
              date: day,
              ...(reviewRuleKey === '' ? {} : { ruleKey: reviewRuleKey }),
              ...(reviewGroupId === '' ? {} : { groupId: reviewGroupId }),
              ...(reviewSecurityId === '' ? {} : { securityId: reviewSecurityId }),
              includeViewed: true,
              offset: pageOffset,
              limit: REVIEW_PAGE_LIMIT,
            })
            if (!current()) return
            expectedTotal ??= page.total
            if (page.offset !== pageOffset || page.total !== expectedTotal) throw new Error('分页期间结果发生变化，请重新读取。')
            // Core 已按同股同日合并后再分页，这里逐页直接收下展示行。
            for (const hit of page.hits) collected.push({ hit, readDate: page.date ?? day })
            pageOffset += page.hits.length
            if (pageOffset >= page.total) break
            if (page.hits.length === 0) throw new Error('提示分页提前结束，请重新读取。')
          }
        } catch (cause) {
          if (!current()) return
          failures.push(`${day}：${messageOf(cause)}`)
        }
      }
      collected.sort((left, right) => {
        if (left.hit.targetDate !== right.hit.targetDate) return right.hit.targetDate.localeCompare(left.hit.targetDate)
        return left.hit.name.localeCompare(right.hit.name, 'zh-CN')
      })
      setReviewRows(collected)
      setReviewSignature(failures.length === 0 ? filterSignature : null)
      if (failures.length > 0) {
        setReviewError(`有 ${failures.length} 个评估日读取失败，当前结果不完整：${failures.slice(0, 3).join('；')}${failures.length > 3 ? ' 等' : ''}。`)
      } else if (collected.length === 0) {
        setReviewNotice('这些评估日没有匹配的提示；没有可留存的结果，请调整日期范围或筛选后重新浏览。')
      }
    } catch (cause) {
      if (current()) setReviewError(`读取范围内评估日失败：${messageOf(cause)}`)
    } finally {
      if (current()) {
        setReviewLoading(false)
        setReviewProgress(null)
      }
    }
  }

  const reviewFactsSeen = React.useRef(props.factsToken ?? 0)
  React.useEffect(() => {
    if (!props.active || section !== 'review') return
    const token = props.factsToken ?? 0
    if (token === reviewFactsSeen.current) return
    reviewFactsSeen.current = token
    if (reviewRows !== null && !reviewLoading) void browseReview(true)
  })

  const saveReview = async (retry = false): Promise<void> => {
    if (reviewSaving || (reviewSavePending !== null && !retry)) return
    if (reviewRows === null) {
      setReviewError('请先浏览匹配结果，再留存本次复盘。')
      return
    }
    if (reviewRows.length === 0) {
      // 复盘固定的是命中结果 ID，没有结果就没有可固定的依据。
      setReviewError('范围内没有命中结果，无法留存；请调整日期范围或筛选后重新浏览。')
      return
    }
    if (reviewSignature !== reviewSignatureOf(currentFilters())) {
      setReviewError('筛选条件已改动，请重新浏览匹配结果后再留存。')
      return
    }
    const resultIds = reviewResultIds(reviewRows)
    if (resultIds.length === 0) {
      setReviewError('这次浏览没有读到可固定的结果 ID，无法留存；请重新浏览后再试。')
      return
    }
    const operation: PendingCommand<ReviewSaveInput> = retry && reviewSavePending !== null
      ? reviewSavePending
      : {
          requestId: crypto.randomUUID(),
          input: {
            startDate,
            endDate,
            ruleKey: reviewRuleKey === '' ? null : reviewRuleKey,
            groupId: reviewGroupId === '' ? null : reviewGroupId,
            securityId: reviewSecurityId === '' ? null : reviewSecurityId,
            label: reviewLabel.trim(),
            resultIds,
          },
        }
    setReviewSaving(true)
    setReviewError(null)
    setReviewNotice(null)
    try {
      const result = await api.saveMonitoringReview(operation.requestId, operation.input)
      setReviewSavePending(null)
      setReviewNotice(`${result.nextStep}（固定 ${result.review.resultCount} 条结果）`)
      await loadReviews()
    } catch (cause) {
      if (rejected(cause)) {
        setReviewSavePending(null)
        setReviewError(messageOf(cause))
      } else {
        setReviewSavePending(operation)
        setReviewError('没有拿到复盘的确定结果；可用原请求核对，不会重复留存。')
      }
    } finally {
      setReviewSaving(false)
    }
  }

  const readSavedReview = async (reviewId: string): Promise<void> => {
    const token = ++reviewReadSeq.current
    setReadReviewId(reviewId)
    setReadReview(null)
    setReadReviewError(null)
    setReadReviewLoading(true)
    try {
      const next = await api.fetchMonitoringReview(reviewId)
      if (token === reviewReadSeq.current) setReadReview(next)
    } catch (cause) {
      if (token === reviewReadSeq.current) setReadReviewError(messageOf(cause))
    } finally {
      if (token === reviewReadSeq.current) setReadReviewLoading(false)
    }
  }

  const prepareReviewFromHit = (hit: MonitorHit): void => {
    setStartDate(hit.targetDate)
    setEndDate(hit.targetDate)
    setRangeMode('自定义')
    setReviewRuleKey(ruleFilter)
    setReviewGroupId(hit.groupId ?? '')
    setReviewSecurityId(hit.securityId ?? '')
    setReviewLabel(`${hit.name} ${hit.targetDate} 复盘`)
    setReviewRows(null)
    setReviewSignature(null)
    setReviewDateCount(null)
    setReviewError(null)
    setReviewNotice('已按这条提示预填周期复盘条件；点「浏览匹配结果」核对后留存。')
    setSection('review')
  }

  const rules: RuleWithVersions[] = rulesView?.rules
    ?? (status?.rules ?? []).map((rule) => ({ ...rule, versions: [] as MonitorRuleVersion[] }))

  /**
   * 把当前复盘日期范围带到业务统计；两者查看同一段时间，数字与提示对照。
   * 复盘还没选范围时给出可执行的下一步，不擅自造日期。
   */
  const openStatsForRange = (rangeStart: string, rangeEnd: string): void => {
    const start = rangeStart === '' ? startDate : rangeStart
    const end = rangeEnd === '' ? endDate : rangeEnd
    if (start === '' || end === '') {
      setReviewNotice('先选择周期复盘的日期范围，再查看同一范围的业务统计。')
      return
    }
    setStatsPrefill({ startDate: start, endDate: end, nonce: Date.now() })
    setSection('stats')
  }

  const selectedRule = rules.find((rule) => rule.ruleKey === (section === 'review' ? reviewRuleKey : ruleFilter))
  const totalHits = hits?.total ?? 0
  const runningDates = status?.running?.targetDates ?? []
  const conclusion = effectiveDate === null
    ? (statusLoading ? '正在读取评估状态…' : '暂无已评估交易日')
    : runningDates.includes(effectiveDate) ? `正在评估 ${effectiveDate}`
    : hitsError !== null ? `${effectiveDate} · 命中读取失败`
    : hits === null ? `${effectiveDate} · 正在读取命中`
    : hits.emptyReason === 'insufficient-coverage' ? `${effectiveDate} · 数据不足`
    : hits.emptyReason === 'no-evaluation' ? `${effectiveDate} · ${ruleFilter === '' || status?.pendingDates.includes(effectiveDate) ? '待评估' : '该规则暂无评估结果'}`
    : totalHits === 0 && !onlyNew ? `${effectiveDate} · 已评估无命中`
    : `${effectiveDate} · ${totalHits} 条${onlyNew ? '待看' : '命中提示'}${!onlyNew && pendingHitCount !== null ? `，${pendingHitCount} 条待看` : ''}`
  const choosePeriod = (period: '日' | '周' | '月' | '自定义'): void => {
    if (period === '日') {
      if (section === 'review') setRuleFilter(reviewRuleKey)
      setSection('hits')
      return
    }
    if (section !== 'review') setReviewRuleKey(ruleFilter)
    setRangeMode(period)
    if (effectiveDate !== null && period !== '自定义') {
      const anchor = new Date(`${effectiveDate}T00:00:00Z`)
      if (period === '周') {
        const monday = shiftDate(effectiveDate, -((anchor.getUTCDay() + 6) % 7))
        setStartDate(monday)
        setEndDate(shiftDate(monday, 6))
      } else {
        setStartDate(`${effectiveDate.slice(0, 7)}-01`)
        anchor.setUTCMonth(anchor.getUTCMonth() + 1, 0)
        setEndDate(anchor.toISOString().slice(0, 10))
      }
    }
    setReviewRows(null)
    setReviewSignature(null)
    setReviewDateCount(null)
    setSection('review')
  }
  const showDetail = openKey !== null
  // 留存结果按固定结果 ID 读回；Core 已按同日合并，这里直接展示返回行。
  const savedReviewRows = readReview === null ? [] : readReview.results

  const sectionButton = (value: Section, label: string): React.ReactElement => (
    <button
      type="button"
      aria-pressed={value === 'hits' ? ['hits', 'review', 'settings'].includes(section) : section === value}
      style={section === value || (value === 'hits' && ['review', 'settings'].includes(section))
        ? { ...button(false), borderColor: color.accent, color: color.accent }
        : button(false)}
      onClick={() => {
        setSection(value)
        if (value === 'review' && groupOptions.length === 0) void loadGroupOptions()
        if (value === 'review') void loadReviews()
      }}
    >
      {label}
    </button>
  )

  return (
    <div className="ds-monitoring-workspace" role="region" aria-label="监控工作区" style={{ display: props.active ? 'block' : 'none' }}>
      <div style={stack}>
        <section className="ds-monitoring-status" style={card} aria-label="监控状态">
          <div style={cardHeader}>
            <strong style={{ fontSize: 17 }}>{section === 'hits' ? conclusion : section === 'review' ? '日 K 命中区间回看' : section === 'stats' ? '业务统计' : section === 'rules' ? '规则分析' : '榜单设置'}</strong>
            {status?.latestTargetDate && status.latestTargetDate !== status.latestEvaluatedDate &&
              !dates.includes(status.latestTargetDate) ? <span style={note}>目标交易日 {status.latestTargetDate} {runningDates.includes(status.latestTargetDate) ? '正在评估' : '待评估'}</span> : null}
            <span style={{ flex: 1 }} />
            {section !== 'hits' ? null : <button type="button" style={button(true)} disabled={running || statusLoading} onClick={() => void runEvaluation(false, 'pending')}>
              {running ? '正在评估…' : '立即评估'}
            </button>}
            {section !== 'hits' ? null : <button type="button" style={button(false)} disabled={running || statusLoading || effectiveDate === null}
              title="只重评当前查看的已评估交易日；用于补数或调整规则后核对这一天"
              onClick={() => void runEvaluation(false, 'date')}>
              重评所选日期
            </button>}
          </div>
          {runProgress === null ? null : <div role="status" style={note}>{runProgress}</div>}
          {runNotice === null ? null : <div role="status" style={note}>{runNotice}</div>}
          {status !== null || runResult !== null ? <details>
            <summary>本次评估详情</summary>
            <p style={note}>{lastRunLabel(status)} · 排队 {status?.queued ?? 0} 轮</p>
            {status?.lastRun ? <p style={note}>{formatStamp(status.lastRun.finishedAt ?? status.lastRun.startedAt)} · 覆盖 {status.lastRun.targetDates.join('、')}</p> : null}
            {status?.lastRun?.message ? <p style={note}>{status.lastRun.message}</p> : null}
            {runResult ? <p style={note}>{RUN_OUTCOME_LABELS[runResult.status] ?? '状态待确认'} · {runResult.targetDates.join('、')}</p> : null}
            <details><summary>技术详情</summary><p style={note}>{runResult?.runId ?? status?.lastRun?.runId}</p></details>
          </details> : null}
          {statusError === null ? null : (
            <p style={errorText} role="alert">
              {statusError}{' '}
              <button type="button" style={textButton} disabled={statusLoading}
                onClick={() => { void loadStatus(); void loadHits(effectiveDate, offset) }}>
                重新读取
              </button>
            </p>
          )}
          {runError === null ? null : <p style={errorText} role="alert">{runError}</p>}
          {runPending === null ? null : (
            <div style={row}>
              <span style={note}>上一次评估还没有确定完成（受理结果未知或等待超时）。</span>
              <button type="button" style={button(false)} disabled={running} onClick={() => void runEvaluation(true)}>
                用原请求核对评估结果
              </button>
            </div>
          )}
        </section>

        <nav className="ds-monitoring-nav" style={row} aria-label="监控视图切换">
          {sectionButton('hits', '规则榜单')}
          {sectionButton('stats', '业务统计')}
          {sectionButton('rules', '规则分析')}
        </nav>
        {section === 'stats' ? null : (
          <div role="group" aria-label="规则榜单页签" style={{ display: 'flex', gap: 6, overflowX: 'auto', padding: 4 }}>
            {(['', ...MONITOR_RULE_KEYS] as const).map((key) => (
              <button key={key} type="button" aria-pressed={key === (section === 'review' ? reviewRuleKey : ruleFilter)}
                disabled={section === 'review' && reviewLoading}
                style={{ ...button(false), flex: '0 0 auto', ...(key === (section === 'review' ? reviewRuleKey : ruleFilter)
                  ? { borderColor: color.accent, color: color.accent } : {}) }} onKeyDown={(event) => {
                  if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
                  const choices = [...(event.currentTarget.parentElement?.querySelectorAll('button:not(:disabled)') ?? [])]
                  const index = choices.indexOf(event.currentTarget)
                  event.preventDefault()
                  const target = choices[(index + (event.key === 'ArrowRight' ? 1 : choices.length - 1)) % choices.length]
                  if (target instanceof HTMLButtonElement) { target.focus(); target.click() }
                }} onClick={() => {
                  if (section === 'review') {
                    setReviewRuleKey(key)
                    setReviewRows(null)
                    setReviewSignature(null)
                  } else {
                    closeHit()
                    setRuleFilter(key)
                    if (section === 'settings' && key === '') setSection('hits')
                  }
                }}>{key === '' ? '全部规则' : ruleLabel(key)}</button>
            ))}
          </div>
        )}
        {section === 'hits' || section === 'review' ? <div style={row} aria-label="汇总区间">
          {(['日', '周', '月', '自定义'] as const).map((period) => (
            <button key={period} type="button" style={button(false)} disabled={reviewLoading}
              aria-pressed={period === (section === 'hits' ? '日' : rangeMode)} onClick={() => choosePeriod(period)}>{period}</button>
          ))}
          {section === 'hits' ? <button type="button" style={button(false)} onClick={() => choosePeriod('自定义')}>周期复盘</button> : null}
          {selectedRule ? <button type="button" style={button(false)} onClick={() => {
            setRuleFilter(selectedRule.ruleKey)
            setSection('settings')
          }}>榜单设置</button> : null}
        </div> : null}

        {section === 'hits' ? (
          <section className="ds-monitoring-hits" style={stack} aria-label="监控提示">
            <section style={card}>
              <div style={cardHeader}>
                <span style={cardTitle}>提示</span>
                <label style={{ ...row, fontSize: 13 }}>
                  <span style={note}>评估日</span>
                  <select ref={dateSelect} aria-label="选择已评估交易日" value={effectiveDate ?? ''}
                    onChange={(event) => setDate(event.target.value)}>
                    {dates.length === 0 ? <option value="">还没有已评估日期</option> : null}
                    {selectableDates.map((day) => <option key={day} value={day}>{day}</option>)}
                    {effectiveDate !== null && !selectableDates.includes(effectiveDate)
                      ? <option value={effectiveDate}>{effectiveDate}（不在最近列表）</option>
                      : null}
                  </select>
                </label>
                <label style={{ ...row, fontSize: 13 }}>
                  <input type="checkbox" checked={onlyNew} onChange={(event) => setOnlyNew(event.target.checked)} />
                  <span>隐藏已浏览且依据未变化的提示</span>
                </label>
                <span style={{ flex: 1 }} />
                <span style={note}>{effectiveDate === null ? '评估日待定' : `评估日 ${effectiveDate}`}</span>
              </div>
              {hits === null ? null : (
                <div style={row}>
                  <span style={note}>
                    共 {hits.total} 条 · 主体 {hits.totals.subjects} 个
                    {hits.date === null ? '' : ` · 读取自 ${hits.date}`}
                    {hits.emptyReason === null ? '' : ` · ${hits.emptyReason === 'no-hits' ? '没有新增命中' : hits.emptyReason === 'insufficient-coverage' ? '覆盖不足' : '还没有评估'}`}
                  </span>
                  <span style={{ flex: 1 }} />
                </div>
              )}
              {hitsError === null ? null : <p style={errorText} role="alert">{hitsError}</p>}
              {hitsLoading ? <span style={note}>正在读取提示…</span> : null}
              {hits !== null && hits.total > hits.limit ? (
                <div style={row}>
                  <button type="button" style={button(false)} disabled={hitsLoading || offset === 0}
                    onClick={() => void loadHits(effectiveDate, Math.max(0, offset - hits.limit))}>
                    提示上一页
                  </button>
                  <span style={note}>{offset + 1}–{offset + hits.hits.length} / {hits.total}</span>
                  <button type="button" style={button(false)} disabled={hitsLoading || offset + hits.hits.length >= hits.total}
                    onClick={() => void loadHits(effectiveDate, offset + hits.limit)}>
                    提示下一页
                  </button>
                </div>
              ) : null}
            </section>

            {showDetail ? (
              detailLoading && detail === null ? (
                <section style={card} aria-label="正在读取提示详情"><span style={note}>正在读取提示详情…</span></section>
              ) : detailError !== null ? (
                <section style={{ ...card, borderStyle: 'dashed' }} aria-label="提示详情读取失败">
                  <p style={errorText} role="alert">{detailError}</p>
                  <button type="button" ref={focusDetailBack} style={button(false)} onClick={closeHit}>返回提示列表</button>
                </section>
              ) : detail === null ? null : (
                <HitDetailCard
                  backRef={focusDetailBack}
                  marksViewed={ruleFilter === ''}
                  detail={detail}
                  starSecurity={starSecurity?.securityId === detail.securityId ? starSecurity : null}
                  starLoading={starLoading}
                  starError={starError}
                  viewNotice={viewNotice}
                  viewError={viewError}
                  viewRetryable={viewRetryable}
                  busy={props.busy === true}
                  onBack={closeHit}
                  onRetryView={() => void markViewed(detail, true)}
                  onOpenCandidate={props.onOpenCandidate === undefined || detail.securityId === null
                    ? undefined
                    : () => props.onOpenCandidate?.(detail.securityId!)}
                  onReview={() => prepareReviewFromHit(detail)}
                  onStarsChanged={async () => {
                    if (detail.securityId !== null && detailKeyRef.current === hitKey(detail)) {
                      await loadStars(detail.securityId)
                    }
                  }}
                />
              )
            ) : null}
            {/* 列表在详情打开时只隐藏、不卸载：返回时保留原列表位置。 */}
            <section style={showDetail ? { ...card, display: 'none' } : card} aria-label="提示列表">
                {hits !== null && hits.hits.length === 0 ? (
                  <div style={{ ...stack, gap: 6 }}>
                    <span style={note} role="status">{emptyHitsText(hits, status, ruleFilter, onlyNew)}</span>
                    {hits.emptyReason === 'no-hits' && onlyNew ? (
                      <span style={note}>评估日 {hits.date ?? effectiveDate ?? '—'} 没有可显示的命中。取消隐藏可查看已浏览的提示。</span>
                    ) : null}
                    {status?.evaluatedDates.length === 0 ? (
                      <span style={note}>还没有任何已评估交易日：先确认行情已更新，再点「立即评估」。</span>
                    ) : null}
                  </div>
                ) : hits === null ? (
                  <span style={note}>{hitsLoading ? '正在读取提示…' : '还没有提示数据。'}</span>
                ) : (
                  <ul style={list}>
                    {hits.hits.map((hit) => (
                      <li key={hitKey(hit)}>
                        <HitRow hit={hit} active={openKey === hitKey(hit)} onOpen={() => void openHit(hit)} />
                        <HitReference hit={hit} />
                      </li>
                    ))}
                  </ul>
                )}
                <span style={note}>
                  同股同日多条规则合并为一行；打开详情不改变列表位置。评估日与规则筛选只影响本次查看。
                </span>
              </section>
          </section>
        ) : null}

        {section === 'rules' && props.active ? (
          <RuleAnalysis day={effectiveDate} ruleKey={ruleFilter} rules={rules} status={status} groupOptions={groupOptions}
            factsToken={props.factsToken ?? 0} onOpenDay={(day) => { setDate(day); setSection('hits') }} />
        ) : null}

        {section === 'settings' ? (
          <section className="ds-monitoring-rules" style={stack} aria-label="监控规则">
            <section style={card}>
              <div style={cardHeader}>
                <span style={cardTitle}>榜单设置</span>
                <span style={{ flex: 1 }} />
                <button type="button" style={button(false)} disabled={rulesLoading}
                  title="把监控规则调整交给会话：委派范围只含规则管理授权，可核对修改后的版本"
                  onClick={() => setRuleDelegationOpen(true)}>
                  交给会话调整规则
                </button>
                <button type="button" style={button(false)} disabled={rulesLoading} onClick={() => void loadRules()}>
                  {rulesLoading ? '正在读取…' : '重新读取规则'}
                </button>
              </div>
              <span style={note}>
                保存后从下一次评估开始采用新设置。
              </span>
              {rulesError === null ? null : <p style={errorText} role="alert">{rulesError}</p>}
              {rulesNotice === null ? null : <span role="status" style={note}>{rulesNotice}</span>}
            </section>
            {ruleDelegationOpen ? (
              <DeliverToSessionDialog
                scope={RULE_DELEGATION_SCOPE}
                source="monitoring-rules"
                onClose={() => setRuleDelegationOpen(false)}
                onDelivered={async () => {
                  // Agent 调整规则后会生成新版本；读回规则与状态再让用户核对。
                  await Promise.all([loadRules(), loadStatus()])
                }}
              />
            ) : null}
            {rulesLoading && rulesView === null ? <span style={note}>正在读取规则…</span> : null}
            {rules.length === 0 && !rulesLoading ? (
              <section style={{ ...card, borderStyle: 'dashed' }}>
                <span style={note}>还没有读到规则；先确认 worker 已就绪，再重新读取。</span>
              </section>
            ) : (
              rules.filter((rule) => rule.ruleKey === ruleFilter).map((rule) => (
                <RuleCard
                  key={rule.ruleKey}
                  rule={rule}
                  disabled={rulesLoading}
                  groups={groupOptions}
                  groupsError={groupsError}
                  onReloadGroups={loadGroupOptions}
                  onChanged={async (result) => {
                    setRulesNotice(result.nextStep)
                    await Promise.all([loadRules(), loadStatus()])
                  }}
                  onReload={async () => {
                    await loadRules()
                    await loadStatus()
                  }}
                  onNotice={(message) => setRulesNotice(message)}
                />
              ))
            )}
          </section>
        ) : null}

        {section === 'review' ? (
          <section className="ds-monitoring-review" style={stack} aria-label="周期复盘">
            <section style={card}>
              <div style={cardHeader}>
                <span style={cardTitle}>周期复盘</span>
                <span style={note}>按日 K 已发布命中汇总。留存后可按当时结果回看。</span>
              </div>
              <div style={{ ...row, alignItems: 'flex-end' }}>
                <label style={{ ...stack, gap: 2, fontSize: 12 }}>
                  <span style={note}>起始评估日</span>
                  <input type="date" value={startDate} max={endDate === '' ? undefined : endDate} disabled={reviewLoading}
                    onChange={(event) => { setStartDate(event.target.value); setRangeMode('自定义') }} />
                </label>
                <label style={{ ...stack, gap: 2, fontSize: 12 }}>
                  <span style={note}>结束评估日</span>
                  <input type="date" value={endDate} min={startDate === '' ? undefined : startDate} disabled={reviewLoading}
                    onChange={(event) => { setEndDate(event.target.value); setRangeMode('自定义') }} />
                </label>
                <label style={{ ...stack, gap: 2, fontSize: 12 }}>
                  <span style={note}>规则</span>
                  <select value={reviewRuleKey} disabled={reviewLoading}
                    onChange={(event) => { setReviewRuleKey(isRuleKey(event.target.value) ? event.target.value : ''); setReviewRows(null); setReviewSignature(null) }}>
                    <option value="">全部规则</option>
                    {MONITOR_RULE_KEYS.map((key) => <option key={key} value={key}>{key} · {ruleLabel(key)}</option>)}
                  </select>
                </label>
                <label style={{ ...stack, gap: 2, fontSize: 12 }}>
                  <span style={note}>观察组</span>
                  <select value={reviewGroupId} disabled={reviewLoading}
                    onChange={(event) => { setReviewGroupId(event.target.value); setReviewRows(null); setReviewSignature(null) }}>
                    <option value="">全部观察组</option>
                    {groupOptions.map((group) => <option key={group.groupId} value={group.groupId}>{group.name}</option>)}
                    {reviewGroupId !== '' && !groupOptions.some((group) => group.groupId === reviewGroupId)
                      ? <option value={reviewGroupId}>{reviewGroupId}</option>
                      : null}
                  </select>
                </label>
                <label style={{ ...stack, gap: 2, fontSize: 12, minWidth: 140 }}>
                  <span style={note}>证券（可选）</span>
                  <input type="search" aria-label="复盘证券筛选" placeholder="代码或名称" value={securityQuery} disabled={reviewLoading}
                    onChange={(event) => setSecurityQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') void runSecuritySearch()
                    }} />
                </label>
                <button type="button" style={button(false)} disabled={securitySearching || reviewLoading} onClick={() => void runSecuritySearch()}>
                  {securitySearching ? '查找中…' : '查找证券'}
                </button>
                {reviewSecurityId === '' ? null : (
                  <button type="button" style={button(false)} disabled={reviewLoading}
                    onClick={() => { setReviewSecurityId(''); setReviewRows(null); setReviewSignature(null) }}>
                    清除证券筛选（{reviewSecurityId}）
                  </button>
                )}
                <span style={{ flex: 1 }} />
                <button type="button" style={button(false)} disabled={reviewLoading}
                  onClick={() => openStatsForRange(startDate, endDate)}>
                  查看同期业务统计
                </button>
                <button type="button" style={button(reviewSignature !== reviewSignatureOf(currentFilters()) || !reviewRows?.length)} disabled={reviewLoading} onClick={() => void browseReview()}>
                  {reviewLoading ? '正在读取…' : '浏览匹配结果'}
                </button>
              </div>
              {groupsError === null ? null : <span style={{ ...note, color: color.warn }}>观察组列表读取失败：{groupsError}</span>}
              {securityError === null ? null : <p style={errorText} role="alert">{securityError}</p>}
              {securityResults === null ? null : (
                <div style={row}>
                  {securityResults.length === 0 ? <span style={note}>没有找到已导入的证券。</span> : securityResults.map((item) => (
                    <button key={item.securityId} type="button" style={button(reviewSecurityId === item.securityId)}
                      onClick={() => {
                        setReviewSecurityId(item.securityId)
                        setSecurityQuery(`${item.name} ${item.code}`)
                        setSecurityResults(null)
                        setReviewRows(null)
                        setReviewSignature(null)
                      }}>
                      {item.name} {item.code}
                    </button>
                  ))}
                </div>
              )}
              <div style={row}>
                <span style={note}>
                  已评估日期：{startDate === '' || endDate === ''
                    ? '选择范围后点「浏览匹配结果」读取'
                    : reviewDateCount === null
                      ? `${startDate} 至 ${endDate}（点「浏览匹配结果」读取范围内评估日）`
                      : `${startDate} 至 ${endDate} 内 ${reviewDateCount} 个`}
                </span>
                {reviewSecurityId === '' ? null : <span style={note}>证券 {reviewSecurityId}</span>}
                {reviewProgress === null ? null : <span style={note} role="status">{reviewProgress}</span>}
              </div>
              {reviewError === null ? null : <p style={errorText} role="alert">{reviewError}</p>}
              {reviewNotice === null ? null : <span role="status" style={note}>{reviewNotice}</span>}
              {reviewRows === null ? null : (
                <div style={{ ...stack, gap: 6 }}>
                  <div style={row}>
                    <span style={cardTitle}>匹配结果</span>
                    <span style={badge('idle')}>{matchCount(reviewRows.map((entry) => entry.hit))} 次命中 · {groupReviewHits(reviewRows.map((entry) => entry.hit)).size} 个去重主体</span>
                    <span style={{ flex: 1 }} />
                    <label style={{ ...row, fontSize: 12 }}>
                      <span style={note}>留存标签</span>
                      <input type="text" value={reviewLabel} placeholder="例如：九月复盘（可选）"
                        maxLength={60}
                        onChange={(event) => setReviewLabel(event.target.value)} />
                    </label>
                    <button type="button" style={button(true)}
                      disabled={reviewSaving || reviewLoading || reviewRows.length === 0 || reviewSignature !== reviewSignatureOf(currentFilters())}
                      title={reviewRows.length === 0 ? '范围内没有命中结果，无法留存' : '按当时采用的结果留存'}
                      onClick={() => void saveReview(reviewSavePending !== null)}>
                      {reviewSaving ? '正在留存…' : reviewSavePending === null ? '留存本次复盘' : '用原请求重试留存'}
                    </button>
                  </div>
                  {reviewSavePending === null ? null : (
                    <button type="button" style={button(false)} disabled={reviewSaving} onClick={() => void saveReview(true)}>
                      用原请求核对复盘留存
                    </button>
                  )}
                  {reviewRows.length === 0 ? (
                    <span style={note}>范围内没有命中结果，无法留存；请调整日期范围或筛选后重新浏览。</span>
                  ) : (
                    <ReviewHits hits={reviewRows.map((entry) => entry.hit)} />
                  )}
                </div>
              )}
            </section>

            <section style={card} aria-label="已留存的周期复盘">
              <div style={cardHeader}>
                <span style={cardTitle}>已留存复盘</span>
                {reviews === null ? null : <span style={note}>显示 {reviews.items.length} / {reviews.total} 条</span>}
                <span style={{ flex: 1 }} />
                <button type="button" style={button(false)} disabled={reviewsLoading} onClick={() => void loadReviews()}>
                  {reviewsLoading ? '正在读取…' : '重新读取列表'}
                </button>
              </div>
              {reviewsError === null ? null : <p style={errorText} role="alert">{reviewsError}</p>}
              {reviews === null ? (
                <span style={note}>{reviewsLoading ? '正在读取已留存复盘…' : '还没有读取列表。'}</span>
              ) : reviews.items.length === 0 ? (
                <span style={note}>还没有留存过周期复盘；浏览匹配结果后点「留存本次复盘」。</span>
              ) : (
                <ul style={list}>
                  {reviews.items.map((review) => (
                    <li key={review.reviewId} style={{ ...stack, gap: 4, padding: 8, border: `1px solid ${color.border}`, borderRadius: 8 }}>
                      <div style={row}>
                        <strong>{review.label}</strong>
                        <span style={note}>{review.startDate} — {review.endDate}</span>
                        <span style={badge('idle')}>{review.resultCount} 条</span>
                        {review.filters.ruleKey === null ? null : <span style={badge('idle')}>{review.filters.ruleKey}</span>}
                        {review.filters.groupId === null ? null : <span style={badge('idle')}>{groupName(review.filters.groupId, groupOptions)}</span>}
                        {review.filters.securityId === null ? null : <span style={badge('idle')}>{review.filters.securityId}</span>}
                        <span style={{ flex: 1 }} />
                        <span style={note}>留存于 {formatStamp(review.createdAt)}</span>
                        <button type="button" style={button(false)}
                          onClick={() => openStatsForRange(review.startDate, review.endDate)}>
                          查看同期业务统计
                        </button>
                        <button type="button" style={button(false)} disabled={readReviewLoading}
                          onClick={() => void readSavedReview(review.reviewId)}>
                          {readReviewId === review.reviewId && readReviewLoading ? '正在读回…' : '读回留存结果'}
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {readReviewError === null ? null : <p style={errorText} role="alert">{readReviewError}</p>}
              {readReview === null ? null : (
                <section style={{ ...stack, gap: 6, borderTop: `1px solid ${color.border}`, paddingTop: 8 }} aria-label="复盘的固定结果">
                  <div style={cardHeader}>
                    <span style={cardTitle}>{readReview.review.label}</span>
                    <span style={badge('ok')}>按留存时的结果读回</span>
                    <span style={note}>
                      {readReview.review.startDate} — {readReview.review.endDate} · {savedReviewRows.length} 条提示
                      （固定 {readReview.review.resultCount} 条命中结果）
                    </span>
                  </div>
                  <span style={note}>
                    固定条件：规则 {readReview.review.filters.ruleKey ?? '全部'} · 组 {readReview.review.filters.groupId === null ? '全部' : groupName(readReview.review.filters.groupId, groupOptions)} · 证券 {readReview.review.filters.securityId ?? '全部'}。
                    后续补数、新规则版本或重新评估不会改写这里的结果。
                  </span>
                  {readReview.review.summary.rules.length === 0 ? null : (
                    <span style={note}>
                      {readReview.review.summary.rules.map((rule) => `${rule.ruleKey} v${rule.ruleVersion}：可评估 ${rule.evaluable} · 命中 ${rule.matched} · 数据不足 ${rule.insufficient}`).join('；')}
                    </span>
                  )}
                  {savedReviewRows.length === 0 ? (
                    <span style={note}>这次复盘留存时没有匹配的提示。</span>
                  ) : (
                    <ReviewHits hits={savedReviewRows} />
                  )}
                </section>
              )}
            </section>
          </section>
        ) : null}

        {/* 业务统计与复盘共用日期范围；组件常驻以保留用户选择的粒度与明细。 */}
        <BusinessStats
          active={props.active && section === 'stats'}
          {...(props.factsToken === undefined ? {} : { factsToken: props.factsToken })}
          prefill={statsPrefill}
          onBackToReview={() => setSection('review')}
          {...(props.onOpenCandidate === undefined ? {} : { onOpenCandidate: props.onOpenCandidate })}
        />
      </div>
    </div>
  )
}

/** 组名回退：找不到组选项时显示原始 groupId，字段仍可核对。 */
function groupName(groupId: string, groups: readonly ObservationGroup[]): string {
  return groups.find((group) => group.groupId === groupId)?.name ?? groupId
}

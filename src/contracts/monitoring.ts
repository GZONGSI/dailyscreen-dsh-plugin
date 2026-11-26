/**
 * 监控、提示依据与周期复盘的协议类型（工单 03）。
 *
 * Python Core 是业务事实真源；这里只描述同源 HTTP 路由与面板之间的 JSON 形状。
 * 规则参数按规则各自解释，`params` 保留原始键值；界面只展示已知字段并允许编辑。
 * @module contracts/monitoring
 */

import type { ObservationGroup } from './api.ts'

/** 六条已选规则的身份；顺序即界面默认顺序。 */
export const MONITOR_RULE_KEYS = ['R1', 'R2', 'R3', 'R5', 'R6', 'R9'] as const
export type MonitorRuleKey = (typeof MONITOR_RULE_KEYS)[number]

/** 规则名称与关注的变化；界面与规则表共用。 */
export const MONITOR_RULE_LABELS: Record<MonitorRuleKey, { name: string; detail: string }> = {
  R1: { name: '入选后走得稳', detail: '曾搁置或暂不关注的入选股票，累计涨幅与期间回撤同时满足条件。' },
  R2: { name: '创近期新高或新低', detail: '日收盘价突破此前区间的高点或低点。' },
  R3: { name: '放量上涨或下跌', detail: '当日成交量相对前期均量放大，并达到同方向涨跌条件。' },
  R5: { name: '回撤后修复', detail: '阶段回撤后出现明确修复。' },
  R6: { name: '观察组普遍走强或转弱', detail: '按同一窗口统计组内方向、涨跌幅中位数与覆盖。' },
  R9: { name: '波动收窄后突破', detail: '布林带宽处于低位后突破上轨或下轨。' },
}

/** 规则版本化配置；`params`/`scope` 由 Core 校验。 */
export interface MonitorRule {
  ruleKey: MonitorRuleKey
  version: number
  enabled: boolean
  params: Record<string, unknown>
  scope: Record<string, unknown>
  updatedAt: string
}

/** 规则历史版本（只读展示）。 */
export interface MonitorRuleVersion {
  ruleKey: MonitorRuleKey
  version: number
  enabled: boolean
  params: Record<string, unknown>
  scope: Record<string, unknown>
  createdAt: string
  actorId: string
}

/** `GET /monitoring/rules`。 */
export interface MonitorRulesView {
  rules: Array<MonitorRule & { versions: MonitorRuleVersion[] }>
  nextStep: string
}

/** 一次评估在某个主体上的依据。 */
export interface MonitorEvidence {
  /** 这条命中结果的固定身份；复查留存时按它读回原版。 */
  resultId: string
  ruleKey: MonitorRuleKey
  ruleVersion: number
  evaluationId: string
  direction: 'up' | 'down' | null
  measurements: Record<string, unknown>
  thresholds: Record<string, unknown>
  coverage: Record<string, unknown>
  reasons: string[]
  dataStatus: 'evaluated' | 'insufficient' | 'unknown'
}

/** 一条合并后的提示（同股同日多条规则合并）。 */
export interface MonitorHit {
  targetDate: string
  subjectKind: 'security' | 'group'
  subjectId: string
  securityId: string | null
  groupId: string | null
  code: string | null
  exchange: string | null
  name: string
  direction: 'up' | 'down' | 'mixed'
  ruleKeys: MonitorRuleKey[]
  viewedAt: string | null
  isNew: boolean
  evidence: MonitorEvidence[]
}

/** 某条规则当日评估的覆盖汇总。 */
export interface MonitorRuleTotals {
  ruleKey: MonitorRuleKey
  ruleVersion: number
  evaluated: number
  matched: number
  insufficient: number
  unknown: number
}

/** `GET /monitoring/hits`。 */
export interface MonitorHitsView {
  date: string | null
  dates: string[]
  hits: MonitorHit[]
  total: number
  offset: number
  limit: number
  totals: { subjects: number; rules: MonitorRuleTotals[] }
  /** 空列表原因：还没有任何评估、当日没有命中、或覆盖不足。 */
  emptyReason: 'no-evaluation' | 'no-hits' | 'insufficient-coverage' | null
  nextStep: string
}

/** 个股/组在当日之外的最近一次同规则结果，用于说明方向变化。 */
export interface MonitorPreviousResult {
  ruleKey: MonitorRuleKey
  targetDate: string
  matched: boolean
  direction: 'up' | 'down' | null
  measurements: Record<string, unknown>
}

/** `GET /monitoring/hit`：一条提示的完整依据。 */
export interface MonitorHitDetail extends MonitorHit {
  market: {
    firstDate: string | null
    latestDate: string | null
    seriesVersion: number | null
    adjust: string
    adjustLabel: string
  }
  previous: MonitorPreviousResult[]
  reviewedBy: Array<{ reviewId: string; label: string; createdAt: string }>
  nextStep: string
}

/** `GET /monitoring/status`。 */
export interface MonitorStatusView {
  latestTargetDate: string | null
  latestEvaluatedDate: string | null
  evaluatedDates: string[]
  rules: MonitorRule[]
  lastRun: {
    runId: string
    trigger: string
    status: string
    phase?: string
    targetDates: string[]
    ruleKeys?: string[]
    marketSignature?: string | null
    message: string | null
    startedAt: string
    finishedAt: string | null
    elapsedMs?: number | null
  } | null
  pendingDates: string[]
  marketSignature: string | null
  checkedAt?: string
  nextStep: string
}

/** `monitoring.run` 里一条规则的结果。 */
export interface MonitorEvaluationSummary {
  ruleKey: MonitorRuleKey
  ruleVersion: number
  targetDate: string
  status: 'published' | 'reused' | 'insufficient'
  evaluationId: string
  subjects: number
  evaluable: number
  matched: number
  insufficient: number
  reason: string | null
}

/** `monitoring.run` 的回执结果。 */
export interface MonitorRunResult {
  requestId: string
  status: 'evaluated' | 'up-to-date' | 'no-data' | 'partial'
  targetDates: string[]
  runs: Array<{
    runId: string
    trigger: string
    status: string
    targetDates: string[]
    evaluations: MonitorEvaluationSummary[]
  }>
  nextStep: string
}

/** `monitoring.rule.update` 的回执结果。 */
export interface MonitorRuleUpdateResult {
  requestId: string
  rule: MonitorRule
  before: Pick<MonitorRule, 'version' | 'enabled' | 'params' | 'scope'>
  nextStep: string
}

/** `monitoring.rule.update` 的输入：启停、参数、作用范围与读到的当前版本。 */
export interface MonitorRuleUpdateInput {
  ruleKey: MonitorRuleKey
  enabled?: boolean
  params?: Record<string, unknown>
  /** 规则作用范围；R6 用 `{ groupIds }`，空数组表示全部观察组。 */
  scope?: Record<string, unknown>
  expectedVersion: number
  note?: string
}

/** `monitoring.review.save` 的输入：按浏览时实际采用的结果 ID 固定本次复盘。 */
export interface MonitorReviewSaveInput {
  startDate: string
  endDate: string
  ruleKey?: MonitorRuleKey | null
  groupId?: string | null
  securityId?: string | null
  label?: string
  /** 浏览到的命中结果 ID（去重）；有值时 Core 只固定这些结果。 */
  resultIds?: string[]
}

/** 一次留存的周期复盘。 */
export interface MonitorReview {
  reviewId: string
  label: string
  startDate: string
  endDate: string
  filters: {
    ruleKey: MonitorRuleKey | null
    groupId: string | null
    securityId: string | null
  }
  createdAt: string
  actorId: string
  resultCount: number
  summary: {
    dates: string[]
    rules: Array<{
      ruleKey: MonitorRuleKey
      ruleVersion: number
      evaluable: number
      matched: number
      insufficient: number
    }>
  }
}

/** `GET /monitoring/reviews`。 */
export interface MonitorReviewsView {
  items: MonitorReview[]
  total: number
  offset: number
  limit: number
  nextStep: string
}

/** `GET /monitoring/review`：按留存的结果 ID 读回原版。 */
export interface MonitorReviewView {
  review: MonitorReview
  results: MonitorHit[]
  nextStep: string
}

/** `monitoring.review.save` 的回执结果。 */
export interface MonitorReviewSaveResult {
  requestId: string
  review: MonitorReview
  nextStep: string
}

/** `monitoring.hit.view` 的回执结果。 */
export interface MonitorHitViewResult {
  requestId: string
  targetDate: string
  subjectKind: 'security' | 'group'
  subjectId: string
  viewedAt: string
  nextStep: string
}

/**
 * 规则默认参数与说明（界面编辑用）。
 *
 * `kind` 只描述编辑方式：数值、数值列表或文本列表；界面按它拆分输入，
 * 具体类型与合法性仍由 Core 校验。
 */
export interface MonitorRuleField {
  key: string
  label: string
  kind: 'number' | 'number-list' | 'text-list'
}

export const MONITOR_RULE_FIELDS: Record<MonitorRuleKey, MonitorRuleField[]> = {
  R1: [
    { key: 'window', label: '观察交易日数', kind: 'number' },
    { key: 'minReturnPct', label: '累计涨幅下限（%）', kind: 'number' },
    { key: 'maxDrawdownPct', label: '期间最大回撤上限（%）', kind: 'number' },
    // Core 的 states 是候选归类状态字符串数组，不是数值。
    { key: 'states', label: '纳入的归类状态', kind: 'text-list' },
  ],
  R2: [{ key: 'window', label: '此前区间交易日数', kind: 'number' }],
  R3: [
    { key: 'window', label: '前期均量交易日数', kind: 'number' },
    { key: 'volumeRatio', label: '放量倍数', kind: 'number' },
    { key: 'changePct', label: '同向涨跌（%）', kind: 'number' },
  ],
  R5: [
    { key: 'window', label: '观察交易日数', kind: 'number' },
    { key: 'drawdownPct', label: '阶段回撤（%）', kind: 'number' },
    { key: 'repairPct', label: '低点后修复（%）', kind: 'number' },
  ],
  R6: [
    { key: 'window', label: '组内比较交易日数', kind: 'number' },
    { key: 'upBreadthPct', label: '走强广度下限（%）', kind: 'number' },
    { key: 'downBreadthPct', label: '转弱广度上限（%）', kind: 'number' },
    { key: 'upMedianPct', label: '走强中位数下限（%）', kind: 'number' },
    { key: 'downMedianPct', label: '转弱中位数上限（%）', kind: 'number' },
    { key: 'minCoverage', label: '最少可评估成员', kind: 'number' },
  ],
  R9: [
    { key: 'window', label: '布林窗口交易日数', kind: 'number' },
    { key: 'lookback', label: '带宽低位回看交易日数', kind: 'number' },
    { key: 'bandwidthPct', label: '带宽低位阈值（%）', kind: 'number' },
  ],
}

/** 观察组在个股详情里的星标信息（组与关系合并展示）。 */
export interface GroupStarState extends ObservationGroup {
  starred: boolean
  reason: string | null
}

/**
 * 监控工作台的纯数据层：规则读数、区间归并、同日共现与矩阵状态。
 *
 * 这里不引用 React，也不发请求。榜单、矩阵、简报和统计共用同一份「一条命中 =
 * 一个主体在某个评估日按某条规则产生的一次结果」，避免四个视图各自解释测量值。
 * @module client/monitoring-model
 */

import {
  MONITOR_RULE_KEYS,
  type MonitorEvidence,
  type MonitorGridCell,
  type MonitorGridRuleTotals,
  type MonitorGridView,
  type MonitorHit,
  type MonitorRuleKey,
} from '../contracts/monitoring.ts'

/** 测量值键的中文名；未登记的键显示「未命名指标」，不假装理解。 */
export const MEASUREMENT_LABELS: Record<string, string> = {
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
  bandwidthPct: '带宽上限(%)',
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
  averageVolumeLots: '平均成交量(手)',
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
  lower: '区间下沿',
  upper: '区间上沿',
  windowDays: '观察交易日',
  baselineDate: '基准日',
  baselineClose: '基准收盘',
  targetClose: '评估日收盘',
  elapsedDays: '入选后交易日',
  maxDrawdownDate: '最大回撤日',
  peakClose: '阶段高点',
  peakDate: '高点日期',
  groupTotal: '组内成员',
  positive: '上涨成员',
  negative: '下跌成员',
  flat: '持平成员',
  breadthUpPct: '上涨占比(%)',
  medianReturnPct: '中位涨跌(%)',
  groupName: '观察组',
  groupId: '观察组身份',
  minBandwidthPct: '最窄带宽(%)',
  baselineElapsed: '经过交易日',
  state: '归类状态',
  baselineSelectionDate: '最近入选日',
}

/** 指标键的中文名；未知键按「未命名指标」展示。 */
export function labelOf(key: string): string {
  return MEASUREMENT_LABELS[key] ?? '未命名指标'
}

/** 数字统一两位小数；数组和对象不直接塞进单元格。 */
export function formatValue(value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return String(value)
    return String(Number(value.toFixed(2)))
  }
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (Array.isArray(value)) return value.length === 0 ? '—' : `${value.length} 项`
  if (typeof value === 'object') return '见技术详情'
  return String(value)
}

/** 固定两位小数的原始数字。 */
export function fixed(value: unknown): string {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return '—'
  return number.toFixed(2)
}

/** 带符号数字（正数补 +）。 */
export function signed(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return '—'
  return `${value > 0 ? '+' : ''}${value.toFixed(digits)}`
}

/** 方向文案；`mixed` 只在同日多规则方向不一致时出现。 */
export function directionView(direction: MonitorHit['direction'] | MonitorEvidence['direction']): {
  label: string
  tone: 'up' | 'down' | 'mixed' | 'idle'
} {
  if (direction === 'up') return { label: '↑ 走强', tone: 'up' }
  if (direction === 'down') return { label: '↓ 转弱', tone: 'down' }
  if (direction === 'mixed') return { label: '↑↓ 并存', tone: 'mixed' }
  return { label: '状态待确认', tone: 'idle' }
}

function number(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/** 一条规则在一次评估里的主要读数与超出量。 */
export interface RuleReadout {
  /** 主要指标名与格式化值（可比较的列）。 */
  metricLabel: string
  metric: string
  /** 条件名与条件值（阈值）。 */
  conditionLabel: string
  condition: string
  /** 超出量；方向不同或缺少读数时为 null，不伪造。 */
  margin: number | null
  marginText: string
  /** 同一规则的另一项读数列。 */
  contextLabel: string
  context: string
}

const DASH = '—'

function pct(value: unknown): string {
  return value === null || value === undefined ? DASH : `${fixed(value)}%`
}

function yuan(value: unknown): string {
  return value === null || value === undefined ? DASH : fixed(value)
}

function points(value: number): string {
  return `${signed(value)} 个百分点`
}

/**
 * 按规则解释测量值、阈值与超出量。
 *
 * 各规则的读数列本来就不同：R2 比收盘与前期高低点，R3 比量比，R9 比带宽是否
 * 低于上限。统一成同一张表会丢掉可比较性，所以在这里按规则固定列。
 */
export function readoutOf(
  ruleKey: MonitorRuleKey,
  measurements: Record<string, unknown>,
  thresholds: Record<string, unknown>,
  direction: 'up' | 'down' | null,
): RuleReadout {
  const metricOf = (key: string): string => formatValue(measurements[key])
  switch (ruleKey) {
    case 'R1': {
      const margin = (number(measurements.returnPct) ?? 0) - (number(thresholds.minReturnPct) ?? 0)
      return {
        metricLabel: '累计涨幅',
        metric: pct(measurements.returnPct),
        conditionLabel: '涨幅下限',
        condition: pct(thresholds.minReturnPct),
        margin,
        marginText: points(margin),
        contextLabel: '期间回撤',
        context: pct(measurements.maxDrawdownPct),
      }
    }
    case 'R2': {
      const down = direction === 'down'
      const reference = down ? measurements.priorLow : measurements.priorHigh
      const close = number(measurements.close)
      const base = number(reference)
      const margin = close !== null && base !== null && base !== 0
        ? (down ? (base - close) / base : (close - base) / base) * 100
        : null
      return {
        metricLabel: '收盘价',
        metric: `${yuan(measurements.close)} 元`,
        conditionLabel: down ? '跌破前低' : '突破前高',
        condition: `${down ? '≤' : '≥'} ${yuan(reference)} 元`,
        margin,
        marginText: margin === null ? DASH : `${signed(margin)}%`,
        contextLabel: '回看窗口',
        context: `${formatValue(measurements.windowDays ?? thresholds.window)} 日`,
      }
    }
    case 'R3': {
      const margin = (number(measurements.volumeRatio) ?? 0) - (number(thresholds.volumeRatio) ?? 0)
      return {
        metricLabel: '成交量比',
        metric: `${fixed(measurements.volumeRatio)} 倍`,
        conditionLabel: '放量下限',
        condition: `${fixed(thresholds.volumeRatio)} 倍`,
        margin,
        marginText: `${signed(margin)} 倍`,
        contextLabel: '当日涨跌',
        context: pct(measurements.changePct),
      }
    }
    case 'R5': {
      const margin = (number(measurements.repairPct) ?? 0) - (number(thresholds.repairPct) ?? 0)
      return {
        metricLabel: '修复幅度',
        metric: pct(measurements.repairPct),
        conditionLabel: '修复下限',
        condition: pct(thresholds.repairPct),
        margin,
        marginText: points(margin),
        contextLabel: '阶段回撤',
        context: pct(measurements.drawdownPct),
      }
    }
    case 'R6': {
      const down = direction === 'down'
      const threshold = down ? thresholds.downBreadthPct : thresholds.upBreadthPct
      const margin = down
        ? (number(threshold) ?? 0) - (number(measurements.breadthUpPct) ?? 0)
        : (number(measurements.breadthUpPct) ?? 0) - (number(threshold) ?? 0)
      return {
        metricLabel: '上涨占比',
        metric: pct(measurements.breadthUpPct),
        conditionLabel: down ? '转弱广度上限' : '走强广度下限',
        condition: pct(threshold),
        margin,
        marginText: points(margin),
        contextLabel: '成员覆盖',
        context: `${formatValue(measurements.evaluable)} / ${formatValue(measurements.groupTotal)}`,
      }
    }
    case 'R9': {
      const margin = (number(thresholds.bandwidthPct) ?? 0) - (number(measurements.minBandwidthPct) ?? 0)
      return {
        metricLabel: '最窄带宽',
        metric: pct(measurements.minBandwidthPct),
        conditionLabel: '带宽上限',
        condition: pct(thresholds.bandwidthPct),
        margin,
        marginText: points(margin),
        contextLabel: '轨道位置',
        context: `上 ${metricOf('upper')} · 下 ${metricOf('lower')}`,
      }
    }
  }
}

/** 一条证据的可读摘要（优先 Core 说明，其次测量值）。 */
export function evidenceText(evidence: MonitorEvidence): string {
  if (evidence.reasons.length > 0) return evidence.reasons[0]!
  const readout = readoutOf(evidence.ruleKey, evidence.measurements, evidence.thresholds, evidence.direction)
  return `${readout.metricLabel} ${readout.metric}，${readout.conditionLabel} ${readout.condition}`
}

/** 本次评估到筛选条件的距离说明；命中时优先用 Core 的原因。 */
export function claimOf(evidence: MonitorEvidence): string {
  const readout = readoutOf(evidence.ruleKey, evidence.measurements, evidence.thresholds, evidence.direction)
  if (evidence.dataStatus === 'insufficient') {
    return evidence.reasons[0] ?? '行情窗口或成员覆盖不足，无法完成这条规则的判断。'
  }
  if (evidence.dataStatus === 'unknown') {
    return evidence.reasons[0] ?? '缺少评估时已生效的归类证据，无法判断是否属于这条规则的范围。'
  }
  return `${readout.metricLabel} ${readout.metric}，${readout.conditionLabel} ${readout.condition}，超出 ${readout.marginText}。`
}

// --- 区间归并 -------------------------------------------------------------

/** 区间里的一次命中；日期取提示自身的评估日。 */
export interface HitEvent {
  date: string
  subjectKind: 'security' | 'group'
  subjectId: string
  securityId: string | null
  groupId: string | null
  code: string | null
  name: string
  direction: MonitorHit['direction']
  ruleKey: MonitorRuleKey
  evidence: MonitorEvidence
  isNew: boolean
  viewedAt: string | null
}

/** 一个主体在所选范围内的全部命中。 */
export interface SubjectSummary {
  subjectKind: 'security' | 'group'
  subjectId: string
  securityId: string | null
  groupId: string | null
  code: string | null
  name: string
  events: HitEvent[]
  /** 命中日（按日期去重）。 */
  days: string[]
  /** 规则命中次数（主体 × 规则 × 日）。 */
  hits: number
  /** 触发过的规则，按 R1/R2/… 顺序。 */
  ruleKeys: MonitorRuleKey[]
  /** 同日命中至少两条不同规则的天数。 */
  jointDays: number
  /** 最近命中日。 */
  latest: string
  /** 最近一次命中的事件。 */
  lead: HitEvent
  direction: 'up' | 'down' | 'mixed'
  pending: boolean
}

/** 把合并后的提示展开成一次次的规则命中。 */
export function hitEvents(hits: readonly MonitorHit[], date: string): HitEvent[] {
  const events: HitEvent[] = []
  for (const hit of hits) {
    for (const evidence of hit.evidence) {
      events.push({
        date: hit.targetDate || date,
        subjectKind: hit.subjectKind,
        subjectId: hit.subjectId,
        securityId: hit.securityId,
        groupId: hit.groupId,
        code: hit.code,
        name: hit.name,
        direction: hit.direction,
        ruleKey: evidence.ruleKey,
        evidence,
        isNew: hit.isNew,
        viewedAt: hit.viewedAt,
      })
    }
  }
  return events
}

function ruleOrder(key: MonitorRuleKey): number {
  return MONITOR_RULE_KEYS.indexOf(key)
}

/** 同一主体的命中按规则、日期归并；区间榜单、矩阵与简报共用。 */
export function summarize(events: readonly HitEvent[]): SubjectSummary[] {
  const grouped = new Map<string, HitEvent[]>()
  for (const event of events) {
    const key = `${event.subjectKind}|${event.subjectId}`
    const list = grouped.get(key) ?? []
    list.push(event)
    grouped.set(key, list)
  }
  const rows: SubjectSummary[] = []
  for (const list of grouped.values()) {
    const sorted = [...list].sort((left, right) => left.date.localeCompare(right.date)
      || ruleOrder(left.ruleKey) - ruleOrder(right.ruleKey))
    const first = sorted[0]!
    const days = [...new Set(sorted.map((event) => event.date))].sort()
    const byDay = new Map<string, Set<MonitorRuleKey>>()
    for (const event of sorted) {
      const rules = byDay.get(event.date) ?? new Set<MonitorRuleKey>()
      rules.add(event.ruleKey)
      byDay.set(event.date, rules)
    }
    const directions = new Set(sorted.map((event) => event.direction).filter((value) => value !== 'mixed'))
    const latest = days[days.length - 1]!
    const latestEvents = sorted.filter((event) => event.date === latest)
    rows.push({
      subjectKind: first.subjectKind,
      subjectId: first.subjectId,
      securityId: first.securityId,
      groupId: first.groupId,
      code: first.code,
      name: first.name,
      events: sorted,
      days,
      hits: sorted.length,
      ruleKeys: [...new Set(sorted.map((event) => event.ruleKey))].sort((a, b) => ruleOrder(a) - ruleOrder(b)),
      jointDays: [...byDay.values()].filter((rules) => rules.size > 1).length,
      latest,
      lead: latestEvents[0]!,
      direction: directions.size > 1 ? 'mixed' : latestEvents[0]!.direction,
      pending: sorted.some((event) => event.isNew),
    })
  }
  return rows
}

/** 同日共现：同一主体同一天触发两条规则，按组合汇总主体日数。 */
export interface CoOccurrence {
  key: string
  days: number
  subjects: number
}

export function coOccurrences(events: readonly HitEvent[]): CoOccurrence[] {
  const pairs = new Map<string, { days: number; subjects: Set<string> }>()
  const byDay = new Map<string, HitEvent[]>()
  for (const event of events) {
    const key = `${event.subjectKind}|${event.subjectId}|${event.date}`
    const list = byDay.get(key) ?? []
    list.push(event)
    byDay.set(key, list)
  }
  for (const list of byDay.values()) {
    const rules = [...new Set(list.map((event) => event.ruleKey))].sort((a, b) => ruleOrder(a) - ruleOrder(b))
    for (let index = 0; index < rules.length; index += 1) {
      for (let next = index + 1; next < rules.length; next += 1) {
        const key = `${rules[index]}+${rules[next]}`
        const pair = pairs.get(key) ?? { days: 0, subjects: new Set<string>() }
        pair.days += 1
        pair.subjects.add(`${list[0]!.subjectKind}|${list[0]!.subjectId}`)
        pairs.set(key, pair)
      }
    }
  }
  return [...pairs.entries()]
    .map(([key, value]) => ({ key, days: value.days, subjects: value.subjects.size }))
    .sort((left, right) => right.days - left.days || left.key.localeCompare(right.key))
}

// --- 矩阵 -----------------------------------------------------------------

export type CellStatus = 'hit' | 'miss' | 'insufficient' | 'unknown' | 'unrun' | 'na'

export const CELL_LABELS: Record<CellStatus, string> = {
  hit: '命中',
  miss: '已评估未命中',
  insufficient: '数据不足',
  unknown: '状态待确认',
  unrun: '未评估',
  na: '不适用',
}

/** 矩阵格子：用当天逐项评估事实判断；没有事实时给出可读的缺失状态。 */
export function cellOf(
  grid: MonitorGridView | null,
  subjectKind: 'security' | 'group',
  subjectId: string,
  ruleKey: MonitorRuleKey,
): { status: CellStatus; cell: MonitorGridCell | null } {
  if (grid === null) return { status: 'unknown', cell: null }
  const ran = grid.rules.some((rule) => rule.ruleKey === ruleKey)
  const cell = grid.cells.find((item) => item.subjectKind === subjectKind
    && item.subjectId === subjectId && item.ruleKey === ruleKey) ?? null
  if (cell !== null) {
    if (cell.matched) return { status: 'hit', cell }
    if (cell.dataStatus === 'insufficient') return { status: 'insufficient', cell }
    if (cell.dataStatus === 'unknown') return { status: 'unknown', cell }
    return { status: 'miss', cell }
  }
  if (!ran) return { status: 'unrun', cell: null }
  // R6 只评估观察组，其余规则只评估证券；类型不匹配才算「不适用」。
  if (ruleKey === 'R6') return subjectKind === 'group' ? { status: 'unknown', cell: null } : { status: 'na', cell: null }
  return subjectKind === 'security' ? { status: 'unknown', cell: null } : { status: 'na', cell: null }
}

/** 某条规则在矩阵里的覆盖汇总。 */
export function totalsOf(grid: MonitorGridView | null, ruleKey: MonitorRuleKey): MonitorGridRuleTotals | null {
  return grid?.rules.find((rule) => rule.ruleKey === ruleKey) ?? null
}

// --- 命中率 ---------------------------------------------------------------

export interface RateFacts {
  hits: number
  evaluated: number
  insufficient: number
  unknown: number
}

/** 命中率以已评估项为分母；没有已评估项时显示 —。 */
export function hitRate(facts: RateFacts): string {
  return facts.evaluated === 0 ? '—' : `${(100 * facts.hits / facts.evaluated).toFixed(1)}%`
}

/** 一条提示的状态文案：未读 / 新增 / 已浏览。 */
export function viewedLabel(hit: Pick<MonitorHit, 'isNew' | 'viewedAt'>): string | null {
  if (!hit.isNew) return null
  return hit.viewedAt === null ? '未读' : '新增'
}

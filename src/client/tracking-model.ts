import type { Catalog, Params, Plan, PlanDraft, RuleInfo } from './hub-model.ts'
import type { Value } from './studio-model.ts'

export const states = {
  waiting: '等待中',
  advanced: '已推进',
  confirmed: '已确认',
  invalidated: '已失效',
  expired: '已到期',
  gap: '证据不足',
  stopped: '主动结束',
}
export type Status = keyof typeof states
export type Binding = { ruleId: string; ruleVersion: number; params: Params }
export type Trigger = {
  kind: 'business' | 'output'
  id: string
  groupId?: string
  mode?: 'enter' | 'daily' | 'event'
}
export type Scalar = string | number
export type Criterion = {
  kind: 'output' | 'reading' | 'fixed' | 'return' | 'price'
  id?: string
  op?: string
  value?: Scalar
}
export type Lock = {
  kind: 'price' | 'low' | 'high' | 'reading' | 'none'
  id?: string
  days?: Scalar
  offset?: Scalar
}
export type Stage = Partial<Binding> & {
  name: string
  days: number
  lock: Lock
  confirm: Criterion
  invalidate?: Criterion
}
export type TrackSource = {
  basis?: Binding
  securityIds: string[]
  source: string
  planId?: string
  planVersion?: number
  evaluationId?: string
  adjust?: Params
  start?: string
}
export type Track = TrackSource &
  Partial<Binding> & { goal: string; start: string; subscribed: boolean; stages: Stage[] }
export type Test = {
  id?: string
  kind: string
  actual: number | boolean | null
  op?: string
  value?: number
  unit?: string
  passed: boolean | null
  reason?: string
  baseline?: number
  distance?: number
  evidence?: Value
}
export type Step = {
  date: string
  basis?: { digest: string }
  status: Status
  stageName: string
  stage: number
  entered: string
  age: number
  remaining: number
  lock?: Value & { date: string; digest?: string }
  close?: number
  reason: string
  calendarGap?: string
  invalidate?: Test
  confirm?: Test
  completed?: Step
  prior?: Step
}
export type TrackRow = { batchId: string; securityId: string; name: string; current: Step; timeline: Step[] }
export type Batch = Track & {
  events: Status[]
  planName?: string
  batchId: string
  automatic: boolean
  binding: Binding
  trigger?: Trigger
}
export type Tracking = {
  targetDate: string
  rows: TrackRow[]
  batches: Record<string, Batch>
  counts: Partial<Record<Status, number>>
}
export type TrackPreview = {
  batch: Batch
  snapshot: string
  members: Record<string, Step>
  names: Record<string, string>
  gaps: Record<string, string>
  overlaps: {
    batchId: string
    securityId: string
    start: string
    goal: string
    stage: string
    age: number
    remaining: number
  }[]
}

export const ops: Record<string, string> = {
  lt: '低于',
  lte: '不高于',
  gt: '高于',
  gte: '不低于',
  eq: '等于',
  ne: '不等于',
}
export const business: Record<string, string> = {
  selected: '入选',
  dismissed: '暂不关注',
  joined: '加入观察组',
  left: '移出观察组',
}
export function outputs(r: RuleInfo) {
  return [
    { id: 'matched', name: '当日符合', kind: 'state' },
    { id: 'changed', name: '规则信号', kind: 'event' },
    ...(r.definition?.public ?? []),
  ]
}
export const binding = (r: RuleInfo): Binding => ({
  ruleId: r.id,
  ruleVersion: r.version,
  params: { ...r.params },
})
export const rolling = (name = '等待符合'): Stage => ({
  name,
  days: 3,
  lock: { kind: 'none' },
  confirm: { kind: 'output', id: 'matched' },
})
export function hasPullback(r: RuleInfo) {
  const ids = r.definition?.readings?.map((r) => r.id)
  return ids?.includes('ratio') && ids.includes('pullback') && r.fields.N && r.fields.ratio && r.fields.floor
}
export function pullback(): Stage {
  return {
    name: '等待缩量',
    days: 3,
    lock: { kind: 'price', offset: '$N' },
    confirm: { kind: 'reading', id: 'ratio', op: 'lt', value: '$ratio' },
    invalidate: { kind: 'return', op: 'lt', value: '$floor' },
  }
}
export function sourceRule(c: Pick<Catalog, 'rules'>, ref: Partial<Binding>) {
  return c.rules.find((r) => r.id === ref.ruleId && r.version === ref.ruleVersion)
}
export function initialTrack(catalog: Catalog, origin: TrackSource, day: string): Track {
  const p = catalog.plans.find((p) => p.id === origin.planId)
  const r = sourceRule(catalog, origin.basis ?? p ?? {}) ?? catalog.rules[0]!
  const stage = hasPullback(r) ? pullback() : rolling()
  return {
    ...origin,
    start: origin.start ?? day,
    goal: p?.version === origin.planVersion && p?.goal ? p.goal : stage.name,
    subscribed: true,
    ...(p ? {} : binding(r)),
    stages: p?.version === origin.planVersion && p?.stages?.length ? structuredClone(p.stages) : [stage],
  }
}
export function active(s: Status) {
  return s === 'waiting' || s === 'advanced' || s === 'gap'
}

export function reviewOutcomes(counts: Tracking['counts']) {
  const confirmed = counts.confirmed ?? 0
  const settled = confirmed + (counts.expired ?? 0) + (counts.invalidated ?? 0)
  return { confirmed, settled, rate: settled ? ((100 * confirmed) / settled).toFixed(1) + '%' : '暂无分母' }
}
export function resolve(v: Scalar | undefined, params: Params) {
  return typeof v === 'string' ? params[v.slice(1)] : v
}
export function testLabel(c: Criterion, r: RuleInfo, params: Params) {
  if (c.kind === 'output') return outputs(r).find((o) => o.id === c.id)?.name ?? '原公开项'
  const item = r.definition?.readings?.find((i) => i.id === c.id)
  const name = item?.name ?? '收盘价'
  const value = resolve(c.value, params)
  if (c.kind === 'fixed') return name + ' ' + ops[c.op!] + ' 固定参照'
  const unit = c.kind === 'return' ? '%' : c.kind === 'price' ? '元' : (r.units?.[c.id!] ?? '')
  return (
    (c.kind === 'return' ? name + '相对固定参照涨跌' : name) +
    ' ' +
    ops[c.op!] +
    ' ' +
    value +
    (unit === '*' ? '' : unit)
  )
}
function lockLabel(lock: Lock, r: RuleInfo, params: Params) {
  if (lock.kind === 'none') return ''
  if (lock.kind === 'reading')
    return '锁定 ' + (r.definition?.readings.find((i) => i.id === lock.id)?.name ?? '原读数')
  if (lock.kind === 'price') {
    const n = resolve(lock.offset, params)
    return n ? '锁定进入前 ' + n + ' 个交易日的收盘价' : '锁定进入当日收盘价'
  }
  return (
    '锁定含进入日在内的 ' + resolve(lock.days, params) + ' 日' + (lock.kind === 'low' ? '最低' : '最高') + '收盘价'
  )
}
export function stageLabel(c: Pick<Catalog, 'rules'>, ref: Binding, s: Stage) {
  const rule = sourceRule(c, s.ruleId ? s : ref)
  if (!rule) return '引用版本不可用'
  const params = s.params ?? ref.params
  return [
    rule.name + ' v' + rule.version,
    s.days + ' 个交易日',
    lockLabel(s.lock, rule, params),
    '确认 ' + testLabel(s.confirm, rule, params),
    s.invalidate ? '失效 ' + testLabel(s.invalidate, rule, params) : '',
  ]
    .filter(Boolean)
    .join(' · ')
}

export function triggerLabel(p: Plan | PlanDraft, r: RuleInfo) {
  const t = p.trigger
  if (!t) return '手动发起'
  return t.kind === 'business'
    ? business[t.id]
    : (outputs(r).find((o) => o.id === t.id)?.name ?? '原公开项') +
        (t.mode === 'daily' ? ' · 每日符合' : t.mode === 'event' ? ' · 发生时' : ' · 进入时')
}

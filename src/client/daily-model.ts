import type { Plan } from './hub-model.ts'
import type { StudyRow } from './studio-model.ts'
export const rules: Record<string, string> = { volumeMove: '量价异动', steadyRise: '稳步上升', drawdownRepair: '回撤修复' }
export const importWindow = (days:number) => days === -1 ? '长期跟踪' : days + ' 个交易日'
export type Rule = string
export const signalHints: Record<Rule, string> = {
  volumeMove: '单日达标即触发信号。仅两日达标时，首次触发或方向反转才计入。',
  steadyRise: '首次符合或重新符合稳步上升条件时触发信号，持续符合不重复计入。',
  drawdownRepair: '本轮低点后首次达到初步反弹、接近前高或收复前高时触发信号，同一阶段不重复计入。',
}
export const keys = Object.keys(rules) as Rule[]
export const typeHeaders: Record<string, string> = { volumeMove: '异动类型', steadyRise: '量能变化', drawdownRepair: '修复阶段' }
const kindLabels: Record<string, string> = {
  上涨: '放量上涨', 下跌: '放量下跌', 量增: '量增价升', 量平: '量平价升', 量缩: '量缩价升',
}
export const kindLabel = (kind: string) => kindLabels[kind] ?? kind
export const states: Record<string, string> = {
  pending: '待决定',
  later: '稍后处理',
  observed: '已观察',
  dismissed: '暂不关注',
  cleared: '已清理',
  unknown: '未知',
}
export const kinds: Record<string, string[]> = {
  volumeMove: ['上涨', '下跌', '方向变化'],
  steadyRise: ['量增', '量平', '量缩', '量能未知'],
  drawdownRepair: ['初步反弹', '接近前高', '收复前高'],
}
export const origins: Record<string, string> = {
  actual: '当日发布',
  parameters: '调参重评',
  correction: '数据更正',
  backfill: '迟到补算',
  replay: '统一回算',
}
type Move = { matched: boolean | null; reason?: string }
type Readings = NonNullable<StudyRow['readings']>
export interface Stock extends StudyRow {
  securityId: string
  name: string
  kind: string
  moveChange?: string
  scope: { classification: string | null; groupIds: string[] | null; lastImport: string | null }
  reason: string
  readings: Readings
  label?: string
  details?: {
    single?: Move
    pair?: Move
    streakTruncated?: boolean
    streakGap?: string
    intercept?: number
    beta?: number
  }
  currentGroups: string[]
  fitDays?: number | null
  chart: [string, number | null, number | null][]
  changed: boolean | null
  matched: boolean | null
}
// 榜单只说明哪些条件成立。是否触发新信号由当日发布结果决定，不按展示精度重算。
export function judgmentBasis(rule: Rule, stock: Stock, slice?: string) {
  const { details: m = {}, reason } = stock
  if (slice?.startsWith('near:')) {
    const condition = stock.evidence?.[slice.slice(5)]
    const c = condition?.comparison
    if (condition?.value === false && c) {
      if (!c.distance) return '等于门槛，未通过'
      const unit = c.unit === '%' ? ' 个百分点' : c.unit === '*' ? '' : c.unit
      return (c.limits.length > 1 ? '距边界 ' : '距门槛 ') + Number(c.distance.toPrecision(4)) + unit
    }
  }
  if (!stock.matched) return reason
  if (rule === 'volumeMove') {
    if (stock.label === '先涨后跌') return '单日跌、两日涨'
    if (stock.label === '先跌后涨') return '单日涨、两日跌'
    if (m.single?.matched && m.pair?.matched) return '单日、两日均达标'
    return m.single?.matched ? '单日达标' : m.pair?.matched ? '两日达标' : reason
  }
  if (rule === 'steadyRise') {
    const streak = stock.readings.streak?.value
    if (typeof streak === 'number' && streak > 1) return `${m.streakTruncated ? '至少' : ''}连续 ${streak} 日达标`
    if (stock.changed == null) return '当日达标'
    return reason === '重新进入' ? '再次达标' : '首次达标'
  }
  if (rule === 'drawdownRepair') return stock.changed ? '首次达到该阶段' : '未进入更高阶段'
  if (reason === '入组后新进入') return '入组后达标'
  return stock.changed == null ? '当日达标' : stock.changed ? '新达标' : '持续达标'
}

export function signalNote(rule: Rule, stock: Stock) {
  if (!stock.matched) return stock.reason
  if (stock.changed == null) return '当日达标，数据不足以确认是否新增信号。'
  if (rule === 'volumeMove') {
    if (!stock.changed) return '两日达标，方向与前一交易日相同，不重复触发信号。'
    if (stock.moveChange === '同向再触发') return '单日达标，即使方向不变也会再次触发信号。'
    if (stock.moveChange === '转向') return '方向与前一交易日相反，触发新信号。'
    if (stock.moveChange === '前值未知') return '单日达标，已触发信号。前一交易日的方向未知。'
    return '当日达标，触发新信号。'
  }
  if (rule === 'drawdownRepair') return stock.changed
    ? '本轮首次达到这一修复阶段，触发新信号。'
    : '本轮已达到这一阶段或更高阶段，不重复触发信号。'
  if (!stock.changed) return '连续符合条件，不重复触发信号。'
  if (stock.reason === '可核实历史内首次进入') return '在可核实的历史中首次达标，触发新信号。'
  return '前一交易日未达标，当日达标，触发新信号。'
}
interface Count {
  matched: number
  changed: number
  subjects: number
  evaluated: number
  insufficient: number
}
export interface Board {
  changes?: {
    previousAt: string
    currentAt: string
    added: string[]
    removed: string[]
    names: Record<string, string>
  } | null
  cursor?: string
  funnel?:{id:string;name:string;near:number;passed:number;remaining:number}[]
  public?:{id:string;name:string;kind:string;count:number}[]
  customs?: Record<string, { name: string; enabled: boolean; version: number }>
  custom?: {
    name: string
    formula: string
    definition: { id: string; base?: Rule; readings?: { id: string }[] }
    baseParams?: Record<string, number>
    fields: { label: string; unit: string }[]
    display: { columns: number[]; sort: number; direction: string; chart: number; type: string }
  } | null
  latest: string | null
  targetDate?: string
  dates: string[]
  publishedDates: string[]
  counts: Partial<Record<Rule, Count>>
  items: Stock[]
  groups: Record<string, string>
  gaps: { securityId: string; status: string; reason: string }[]
  job: {
    state: string; done: number; total: number; error?: string
    calendar?: { covered: number; minimum: number; target: number; month: string; error?: string } | null
  }
  meta: {
    plan?: Plan
    ruleId?: string
    evaluationId?: string
    version: number
    source: string
    params: Record<string, number>
    coverage: { scopeWarning?: string; importDays: number }
  } | null
}
export interface Filters {
  query: string
  state: string
  group: string
  kind: string
}
export const clearFilters: Filters = { query: '', state: '', group: '', kind: '' }
export const fmt = (n?: number | null, suffix = '%', signed = false) =>
  n == null ? '—' : (signed && n > 0 ? '+' : '') + n.toFixed(2) + suffix
// 列、排序菜单与详情共用指标定义。排序按原始读数，显示时才舍入。
interface Indicator {
  label: string
  read: (m: Readings) => number | string | boolean | null | undefined
  unit?: string
  signed?: boolean
}
export const indicators = {
  matchedMultiple: {
    label: '达标窗口最大量比', unit: '×',
    read: m => m.sortMultiple?.value,
  },
  singleMultiple: { label: '单日量比', unit: '×', read: m => m.singlemultiple?.value },
  singleReturn: { label: '单日涨跌', signed: true, read: m => m.singlereturnPct?.value },
  pairMultiple: { label: '两日量比', unit: '×', read: m => m.pairmultiple?.value },
  pairReturn: { label: '两日涨跌', signed: true, read: m => m.pairreturnPct?.value },
  residualPct: { label: '残差波动', read: m => m.residualPct?.value },
  slopePct: { label: '日斜率', signed: true, read: m => m.slopePct?.value },
  returnPct: { label: '窗口涨幅', signed: true, read: m => m.returnPct?.value },
  volumeRatio: { label: '量能比', unit: '×', read: m => m.volumeRatio?.value },
  streak: { label: '连续天数', unit: '日', read: m => m.streak?.value },
  progressPct: { label: '修复进度', read: m => m.progressPct?.value },
  depthPct: { label: '回撤深度', read: m => m.depthPct?.value },
  peak: { label: '前高', unit: '', read: m => m.peak?.value },
  low: { label: '低点', unit: '', read: m => m.low?.value },
  age: { label: '距前高', unit: '日', read: m => m.age?.value },
} satisfies Record<string, Indicator>

type IndicatorId = string
export interface BoardOrder {
  sort: IndicatorId
  asc: boolean
}
export const rankings = {
  volumeMove: {
    columns: ['singleMultiple', 'singleReturn', 'pairMultiple', 'pairReturn'],
    defaultSort: { sort: 'matchedMultiple', asc: false },
  },
  steadyRise: {
    columns: ['residualPct', 'slopePct', 'returnPct', 'volumeRatio', 'streak'],
    defaultSort: { sort: 'residualPct', asc: true },
  },
  drawdownRepair: {
    columns: ['progressPct', 'depthPct', 'peak', 'low', 'age'],
    defaultSort: { sort: 'progressPct', asc: false },
  },
} as const

export function boardModel(key: Rule, custom?: Board['custom']) {
  if (keys.includes(key)) {
    const rank = rankings[key as keyof typeof rankings]
    return { columns: [...rank.columns] as string[], defaultSort: rank.defaultSort, indicators: indicators as Record<string, Indicator>, metric }
  }
  const current = custom?.definition.id === key ? custom : undefined
  const display = current?.display
  // 列宽与排序偏好保留原键，实测值始终按该发布的读数 ID 读取。
  const columnKey = (i: number) => {
    const id = current?.definition.readings?.[i]?.id
    return id ? key + '/' + id : String(i)
  }
  const fields: Record<string, Indicator> = Object.fromEntries((current?.fields ?? [{ label: '指标', unit: '' }])
    .map((f, i) => [columnKey(i), {
      label: f.label,
      unit: f.unit === 'ratio' ? '' : f.unit === 'yuan' ? '元' : f.unit,
      read: (m: Readings) => m[current?.definition.readings?.[i]?.id ?? `v${i}`]?.value,
    }]))
  return {
    columns: (display?.columns ?? []).map(columnKey),
    defaultSort: { sort: columnKey(display?.sort ?? 0), asc: display?.direction === 'asc' },
    indicators: fields,
    metric: (id: string, m: Readings, precise = false) => metric(id, m, precise, fields),
  }
}

export function metric(id: IndicatorId, m: Readings, precise = false, fields: Record<string, Indicator> = indicators) {
  const field = fields[id]!
  const n = field.read(m)
  if (n == null) return '—'
  if (typeof n==='string') return n
  if (field.unit === '是/否' || typeof n==='boolean') return n === 1||n===true ? '是' : '否'
  if (field.unit === '日') return (id === 'streak' && m.streak?.reason ? '≥' : '') + n + ' 日'
  const unit = field.unit ?? '%'
  if (precise) return (field.signed && n > 0 ? '+' : '') + n + unit
  return fmt(n, unit, field.signed)
}
export function thresholds(key: Rule, p: Record<string, number>) {
  if (key === 'volumeMove')
    return `涨跌幅按绝对值计算，单日 ≥ ${p.singlePct}% 或两日累计 ≥ ${p.pairPct}%。相应周期的日均成交量须达到此前 ${p.baseDays} 日均量的 ${p.multiple} 倍。平盘除外。`
  if (key === 'steadyRise')
    return `近 ${p.days} 个交易日的趋势日斜率至少为 ${p.slopePct}%，收盘价偏离趋势线的波动率不超过 ${p.residualPct}%。量能比低于 ${p.shrink} 为缩量，达到 ${p.expand} 为放量，仅用于分类。`
  return `以 ${p.peakDays} 日最高收盘价为前高。随后 ${p.maxDays} 个交易日内回撤至少 ${p.depthPct}%，收复跌幅的 ${p.reboundPct}% 为初步反弹，达到 ${p.nearPct}% 为接近前高，达到 100% 为收复前高。`
}

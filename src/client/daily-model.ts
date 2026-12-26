export const rules: Record<string, string> = { volumeMove: '量价异动', steadyRise: '稳步上升', drawdownRepair: '回撤修复' }
export const importWindow = (days:number) => days === -1 ? '长期跟踪' : days + ' 个交易日'
export type Rule = string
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
type Move = { matched: boolean | null; returnPct?: number; multiple?: number; reason?: string }
interface Measures {
  values?: { value: number | null; reason?: string }[]
  single?: Move
  pair?: Move
  direction?: string
  extreme?: string
  slopePct?: number
  residualPct?: number
  returnPct?: number
  volumeRatio?: number
  streak?: number
  streakTruncated?: boolean
  streakGap?: string
  intercept?: number
  beta?: number
  peak?: number
  low?: number
  peakDate?: string
  lowDate?: string
  age?: number
  depthPct?: number
  progressPct?: number
}
export interface Stock {
  securityId: string
  name: string
  kind: string
  moveChange?: string
  scope: { classification: string | null; groupIds: string[] | null; lastImport: string | null }
  reason: string
  measurements: Measures
  currentGroups: string[]
  fitDays?: number | null
  chart: [string, number | null, number | null][]
  changed: boolean | null
  matched: boolean | null
}
export function signalNote(rule: Rule, stock: Stock) {
  const { measurements: m, changed: signal } = stock
  if (rule === 'volumeMove') {
    const windows = m.single?.matched && m.pair?.matched ? '单日及两日' : m.single?.matched ? '单日' : '两日'
    return windows + ' · ' + (stock.moveChange ?? '信号未知')
  }
  if (rule === 'steadyRise') {
    const status = signal == null ? '信号未知' : !signal ? '持续' : stock.reason === '重新进入' ? '重新进入' : '新进入'
    return `连续${m.streakTruncated ? '至少' : ''} ${m.streak} 日 · ${status}`
  }
  if (rule !== "drawdownRepair") return stock.reason
  return `前高后 ${m.age} 日 · ${signal ? '本轮首次' : '本轮已达'}`
}
interface Count {
  matched: number
  changed: number
  subjects: number
  evaluated: number
}
export interface Board {
  customs?: Record<string, { name: string; enabled: boolean; version: number }>
  custom?: {
    name: string
    formula: string
    definition: { id: string; base?: Rule }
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
  read: (m: Measures) => number | null | undefined
  unit?: string
  signed?: boolean
}
export const indicators = {
  matchedMultiple: {
    label: '达标窗口最大量比', unit: '×',
    read(m) {
      const single = m.single?.matched ? m.single.multiple : undefined
      const pair = m.pair?.matched ? m.pair.multiple : undefined
      return single == null ? pair : pair == null ? single : Math.max(single, pair)
    },
  },
  singleMultiple: { label: '单日量比', unit: '×', read: m => m.single?.multiple },
  singleReturn: { label: '单日涨跌', signed: true, read: m => m.single?.returnPct },
  pairMultiple: { label: '两日量比', unit: '×', read: m => m.pair?.multiple },
  pairReturn: { label: '两日涨跌', signed: true, read: m => m.pair?.returnPct },
  residualPct: { label: '残差波动', read: m => m.residualPct },
  slopePct: { label: '日斜率', signed: true, read: m => m.slopePct },
  returnPct: { label: '窗口涨幅', signed: true, read: m => m.returnPct },
  volumeRatio: { label: '量能比', unit: '×', read: m => m.volumeRatio },
  streak: { label: '连续天数', unit: '日', read: m => m.streak },
  progressPct: { label: '修复进度', read: m => m.progressPct },
  depthPct: { label: '回撤深度', read: m => m.depthPct },
  peak: { label: '前高', unit: '', read: m => m.peak },
  low: { label: '低点', unit: '', read: m => m.low },
  age: { label: '距前高', unit: '日', read: m => m.age },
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
  const fields: Record<string, Indicator> = Object.fromEntries((current?.fields ?? [{ label: '指标', unit: '' }])
    .map((f, i) => [String(i), {
      label: f.label,
      unit: f.unit === 'ratio' ? '' : f.unit === 'yuan' ? '元' : f.unit,
      read: (m: Measures) => m.values?.[i]?.value,
    }]))
  return {
    columns: (display?.columns ?? []).map(String),
    defaultSort: { sort: String(display?.sort ?? 0), asc: display?.direction === 'asc' },
    indicators: fields,
    metric: (id: string, m: Measures, precise = false) => metric(id, m, precise, fields),
  }
}

export function metric(id: IndicatorId, m: Measures, precise = false, fields: Record<string, Indicator> = indicators) {
  const field = fields[id]!
  const n = field.read(m)
  if (n == null) return '—'
  if (field.unit === '是/否') return n === 1 ? '是' : '否'
  if (field.unit === '日') return (id === 'streak' && m.streakTruncated ? '≥' : '') + n + ' 日'
  const unit = field.unit ?? '%'
  if (precise) return (field.signed && n > 0 ? '+' : '') + Number(n.toPrecision(12)) + unit
  return fmt(n, unit, field.signed)
}
export function thresholds(key: Rule, p: Record<string, number>) {
  if (key === 'volumeMove')
    return `单日绝对涨跌 ≥ ${p.singlePct}% 或两日 ≥ ${p.pairPct}%，对应量比 ≥ ${p.multiple}×，基准为此前 ${p.baseDays} 日均量，平盘不触发。新高新低对比此前 ${p.extremeDays} 日。`
  if (key === 'steadyRise')
    return `${p.days} 日对数回归，日斜率 ≥ ${p.slopePct}%，残差波动 ≤ ${p.residualPct}%。量比 < ${p.shrink} 缩量，≥ ${p.expand} 增量，仅作分类。`
  return `${p.peakDays} 日前高，最长调整 ${p.maxDays} 日，回撤 ≥ ${p.depthPct}%。初步反弹 ≥ ${p.reboundPct}%，接近 ≥ ${p.nearPct}%，收复 ≥ 100%。`
}

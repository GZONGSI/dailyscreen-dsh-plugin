export const rules = { volumeMove: '量价异动', steadyRise: '稳步上升', drawdownRepair: '回撤修复' }
export type Rule = keyof typeof rules
export const keys = Object.keys(rules) as Rule[]
export const typeHeaders = { volumeMove: '异动类型', steadyRise: '量能变化', drawdownRepair: '修复阶段' }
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
export const kinds = {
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
  chart: [string, number | null, number | null][]
  changed: boolean | null
  matched: boolean | null
}
export function signalNote(rule: Rule, stock: Stock) {
  const { measurements: m, changed } = stock
  if (rule === 'volumeMove') {
    const windows = m.single?.matched && m.pair?.matched ? '单日及两日' : m.single?.matched ? '单日' : '两日'
    return windows + ' · ' + (stock.moveChange ?? '变化未知')
  }
  if (rule === 'steadyRise') {
    const status = changed == null ? '变化未知' : !changed ? '持续' : stock.reason === '重新进入' ? '重新进入' : '新进入'
    return `连续${m.streakTruncated ? '至少' : ''} ${m.streak} 日 · ${status}`
  }
  return `前高后 ${m.age} 日 · ${changed ? '本轮首次' : '本轮已达'}`
}
interface Count {
  matched: number
  changed: number
  subjects: number
  evaluated: number
}
export interface Board {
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
export const fields = {
  volumeMove: ['单日量比', '单日涨跌', '两日量比', '两日涨跌'],
  steadyRise: ['残差波动', '日斜率', '窗口涨幅', '量能比', '连续天数'],
  drawdownRepair: ['修复进度', '回撤深度', '前高', '低点', '距前高'],
}
export const ascending = (key: Rule) => key === 'steadyRise'
export function values(key: Rule, m: Measures) {
  if (key === 'steadyRise') return [m.residualPct, m.slopePct, m.returnPct, m.volumeRatio, m.streak]
  if (key === 'drawdownRepair') return [m.progressPct, m.depthPct, m.peak, m.low, m.age]
  return [m.single?.multiple, m.single?.returnPct, m.pair?.multiple, m.pair?.returnPct]
}
export function metric(key: Rule, m: Measures, i: number, precise = false) {
  const n = values(key, m)[i]
  if (n == null) return '—'
  if (i === 4) return (m.streakTruncated ? '≥' : '') + n + ' 日'
  const unit =
    key === 'volumeMove'
      ? i % 2 === 0
        ? '×'
        : '%'
      : key === 'steadyRise'
        ? i === 3
          ? '×'
          : '%'
        : i >= 2
          ? ''
          : '%'
  const signed = (key === 'volumeMove' && i % 2 === 1) || (key === 'steadyRise' && [1, 2].includes(i))
  if (precise) return (signed && n > 0 ? '+' : '') + Number(n.toPrecision(12)) + unit
  return fmt(n, unit, signed)
}
export function thresholds(key: Rule, p: Record<string, number>) {
  if (key === 'volumeMove')
    return `单日绝对涨跌 ≥ ${p.singlePct}% 或两日 ≥ ${p.pairPct}%，对应量比 ≥ ${p.multiple}×，基准为此前 ${p.baseDays} 日均量。新高新低对比此前 ${p.extremeDays} 日。`
  if (key === 'steadyRise')
    return `${p.days} 日对数回归，日斜率 ≥ ${p.slopePct}%，残差波动 ≤ ${p.residualPct}%。量比 < ${p.shrink} 缩量，≥ ${p.expand} 增量，仅作分类。`
  return `${p.peakDays} 日前高，最长调整 ${p.maxDays} 日，回撤 ≥ ${p.depthPct}%。初步反弹 ≥ ${p.reboundPct}%，接近 ≥ ${p.nearPct}%，收复 ≥ 100%。`
}

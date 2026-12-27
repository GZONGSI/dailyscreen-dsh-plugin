import type { InvestmentFilter } from '../contracts/collaboration.ts'
import type { Filters } from './daily-model.ts'
import type { Parameter, Params, Plan } from './hub-model.ts'

export type PerformanceOptions = {
  view?: 'overview' | 'conditions' | 'ranking'
  list?: 'matched' | 'changed'
  version?: number
  filters?: Filters
  observe?: string
  matureOnly?: boolean
  adjust?: Params
  reviewedAtVersion?: number
  condition?: string
  slice?: string
  originId?: string
  originDay?: string
  notice?: string
  unit?: 'day' | 'week' | 'month'
  gain?: number
  drop?: number
  breakdown?: Breakdown
  cross?: Breakdown
  steps?: boolean
  capacity?: number
  rankBy?: string
  direction?: 'asc' | 'desc'
}

export type Breakdown = { x?: string; y?: string; bounds?: number[]; boundsY?: number[] }
export type ReadingColumn = {
  id: string
  name: string
  unit: string
  numeric: boolean
  versions: number[]
  missing: string[]
  reason?: string
}
export type Axis = {
  id: string
  name: string
  unit: string
  source: string
  labels: string[]
  bounds: number[]
}
type Measured = { name: string; measure: Measure }
export type Interval = { start: string; end: string; days: number }

export function fromBoard(
  slice: string,
  filters: Filters,
  source: { day: string; evaluationId?: string; version?: number; adjust?: Params },
): PerformanceOptions {
  const analysis = slice.startsWith('near:') || slice.startsWith('public:') || !!source.adjust
  return {
    view: analysis ? 'conditions' : 'overview',
    list: slice === 'changed' ? 'changed' : 'matched',
    slice,
    filters: { ...filters },
    version: source.version,
    adjust: source.adjust,
    reviewedAtVersion: source.adjust ? source.version : undefined,
    condition: slice.startsWith('near:') ? slice.substring(5) : undefined,
    originId: source.evaluationId,
    originDay: source.day,
  }
}

export function originalHistory(from: PerformanceOptions): PerformanceOptions {
  const analysis = from.slice?.startsWith('near:') || from.slice?.startsWith('public:')
  return {
    ...from,
    view: analysis ? 'conditions' : 'overview',
    version: undefined,
    adjust: undefined,
    reviewedAtVersion: undefined,
  }
}

export function reviewReference(
  id: string,
  sample: { date: string; securityId: string; version: number; evaluationId?: string },
  report: Pick<Report, 'start' | 'end' | 'targetDate' | 'list'>,
  { title, horizon }: { title: string; horizon: number },
  options: PerformanceOptions = {},
  adjust?: Params,
): InvestmentFilter {
  const { start, end, targetDate, list } = report
  // 依据只采用本次结果所用的参数。页面可能仍保留已失效的试调草稿。
  return {
    id,
    kind: 'review',
    targetDate: sample.date,
    securityIds: [sample.securityId],
    version: sample.version,
    evaluationId: sample.evaluationId,
    slice: title,
    adjust: sample.evaluationId ? undefined : adjust,
    conditions: {
      start,
      end,
      targetDate,
      list,
      horizon,
      filters: options.filters,
      matureOnly: options.matureOnly,
      view: options.view,
      breakdown: options.view === 'conditions' ? options.cross : options.breakdown,
      ...(options.view === 'ranking'
        ? { capacity: options.capacity, rankBy: options.rankBy, direction: options.direction }
        : {}),
    },
  }
}

export type Measure = {
  group: string
  total: number
  securities: number
  count: number
  stocks: number
  positive: number | null
  mean: number | null
  median: number | null
  medianDrawdown: number | null
  worstDrawdown: number | null
  benchmark: number | null
  relative: number | null
  relativeCount: number
  excluded: Record<string, number>
}
export type Result = Omit<Measure, 'group' | 'total' | 'securities'> & {
  valid: number[]
  relativeIds: number[]
  excludedIds: number[]
}
export type Condition = {
  id: string
  name: string
  versions: number[]
  params: string[]
  near: Measure
  passed: Measure
  remaining: Measure
}
type Published = {
  id: string
  name: string
  versions: number[]
  kind: string
  hit: Measure
  miss: Measure
  unknown: Measure
}
type Difference = {
  before: Measure
  after: Measure
  groups: Record<string, Measure>
}
type Trial = Difference & {
  adjust: Params
  segments: (Difference & Interval)[]
}
export type Ranking = {
  capacity: number
  default: ReadingColumn
  defaultDirection: 'asc' | 'desc'
  alternative: ReadingColumn
  direction: 'asc' | 'desc'
  warning?: string
  before: Measure[]
  after: Measure[]
  delta: number | null
  kept: Measure
  added: Measure
  removed: Measure
  days: {
    date: string
    total: number
    selected: number
    same: number
    added: number
    before: string
    after: string
  }[]
}
export type Report = {
  ranking?: Ranking | { reason: string }
  cursor: string
  securities: string[]
  days: {
    date: string
    version: number
    ruleVersion: number
    evaluationId?: string
    source: string
    missing?: boolean
    subjects: number[]
    assessed: number[]
    matched: number[]
    changed: number[]
    parts: Record<string, number[]>
  }[]
  start: string
  end: string
  targetDate: string
  primary: number
  list: 'changed' | 'matched'
  stocks: number
  repeat: number[]
  warnings: string[]
  kinds: string[]
  versions: { plan: Plan; fields: Record<string, Parameter>; dates: string[]; count: number }[]
  groups: Record<string, Record<string, number[]>>
  durations: Record<string, { index: number; days: number }[]>
  performance: Record<number, Result>
  conditions?: Condition[]
  public?: Published[]
  evidenceGaps?: { date: string; version: number; count: number }[]
  trial?: Trial
  columns: ReadingColumn[]
  periods: (Interval & { signals: number; matches: number; covered: number; measure: Measure })[]
  breakdown: {
    field: string
    notice?: string
    rows: Measured[]
    x?: Axis
    y?: Axis
    cells?: Measure[][]
  }
  follow?: {
    id: 'gain' | 'drop' | 'recovery'
    target: number | null
    medianDays: number | null
    rows: Measured[]
  }[]
}
export type OpenGroup = (title: string, group: string, horizon?: number) => void
export type ChangePerformance = (patch: Partial<PerformanceOptions>) => void

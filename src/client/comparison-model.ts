import type { Plan } from './hub-model.ts'

export type Sample = {
  date: string
  evaluationId?: string
  version: number
  securityId: string
  name: string
  rank?: number
  reason?: string
  returnPct?: number
  startPrice?: number
  endPrice?: number
  endDate?: string
  excluded?: string
  gapDate?: string
}
type SampleRange = { offset: number; length: number }
export type ComparedPlan = {
  id: string
  name: string
  versions: number[]
  definitions: { plan: Plan; dates: string[]; count: number }[]
}
export type Part = ComparedPlan & {
  selected: SampleRange
  missed: SampleRange
  matched: number
  changed: number
  unknown: number
  outside: number
  overlap: number
  eligible: number
  covered: number
  securities: number
  performance: { count: number; median: number | null; mean: number | null; excluded: Record<string, number> }
}
type Common = {
  end: string
  dates: string[]
  list: 'changed' | 'matched'
  groups: Record<string, number>
  cursor: string
  start: string
  targetDate: string
  mode: string
  horizon: number
  subjectDays: number
  available: number
  missing: { date: string; plans: string[] }[]
  scopeWarnings: { date: string; name: string; version: number; reason: string }[]
  excluded: Record<string, number>
}

export type Coverage = Common & {
  comparison: 'coverage'
  capacity: number
  gain: number
  targetHits: number
  readings: number
  repeated: number
  securities: number
  plans: Part[]
}
export type Versions = Common & {
  comparison: 'versions'
  plans: ComparedPlan[]
}
export type Comparison = Versions | Coverage

export type ComparisonMember = {
  index: number
  securityId: string
  date: string
  name: string
  reason: string
  ranks?: ({ rank: number; sortValue: number | string | null } | null)[]
}

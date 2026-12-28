import type { Stage, Trigger, TrackSource } from './tracking-model.ts'
import type { PerformanceOptions } from './performance-model.ts'
import type { Study, Metric, Source } from './studio-model.ts'
import { dailyRules } from './api.ts'
import { states } from './daily-model.ts'
import { monitorChoice, type PageId } from './monitor-preferences.ts'
import { preferenceKey, type PreferenceSurface } from './preferences.ts'

export const sections = {
  today: '今日关注',
  board: '方案看板',
  tracking: '持续跟踪',
  plans: '研究方案库',
  rules: '规则库',
  metrics: '指标库',
  business: '业务统计',
  performance: '方案表现',
  review: '跟踪复盘',
  research: '研究成果',
}
export type Section = keyof typeof sections
export const children: Record<PageId, Section[]> = {
  daily: ['today', 'board', 'tracking'],
  creation: ['plans', 'rules', 'metrics'],
  business: ['business', 'performance', 'review'],
  research: ['research'],
}
export function parent(section: Section): PageId {
  return (Object.keys(children) as PageId[]).find((id) => children[id].includes(section)) ?? 'daily'
}
export const entryKey = preferenceKey('hub-entry')
export function initialSection(surface: PreferenceSurface): Section {
  try {
    const entry = localStorage.getItem(entryKey) as Section
    if (entry && Object.hasOwn(sections, entry)) return entry
  } catch {
    /* 不支持本地存储时按首次打开处理 */
  }
  const prior = monitorChoice('page', surface)
  if (prior === 'daily' || (!prior && monitorChoice('board', surface))) return 'board'
  if (prior === 'creation') return 'rules'
  return prior === 'business' || prior === 'research' ? prior : 'today'
}

export type Parameter = {
  label: string
  unit: string
  min?: number | null
  max?: number | null
  exclusiveMin?: boolean
  exclusiveMax?: boolean
  integer?: boolean
  open?: boolean
}
export type Params = Record<string, number>
export type RuleInfo = {
  id: string
  version: number
  name: string
  kind: 'builtin' | 'legacy' | 'studio'
  formula: string
  params: Params
  fields: Record<string, Parameter>
  definition?: Study
  minBars?: number
  bindings?: Record<string, string[]>
  units?: Record<string, string>
}
export type Scope = {
  kind: 'pool' | 'state' | 'group' | 'fixed'
  groupId?: string
  state?: string
  selectedAt?: string
  securityIds?: string[]
  source?: string
}
export type Plan = {
  id: string
  version: number
  name: string
  ruleId: string
  ruleVersion: number
  enabled: boolean
  params: Params
  scope: Scope
  start?: string
  end?: string
  schedule: 'manual' | 'close'
  stages?: Stage[]
  trigger?: Trigger
  goal?: string
}
export type PlanDraft = Omit<Plan, 'id' | 'version'> & Partial<Pick<Plan, 'id' | 'version'>>
export type Catalog = {
  publishedSignature?: string
  plans: Plan[]
  rules: RuleInfo[]
  metrics: Metric[]
  templates: Study[]
  groups: Record<string, string>
  latest: string | null
  dates: string[]
  calendarMonths?:string[]
  marketClock?: {
    today: string
    session: 'unknown' | 'rest' | 'beforeClose' | 'closed'
    expected?: string
    missingMonth?: string
  }
  preferences: Record<string, { favorite: boolean; events: string[] }>
}
export type Location = {
  section: Section
  history?: boolean
  reviewUntil?: string
  performance?: PerformanceOptions
  planId?: string
  securityId?: string
  evaluationId?: string
  resumeId?: string
  metricParams?: Params
  expandedRules?: string[]
  panel?: 'criteria' | 'readings' | 'parameters' | 'outputs'
  basis?: { params: Params; scope?: Scope; name: string }
  search?: string
  tab?: string
  page?: number
  order?: string
  selectedId?: string
  filter?: Record<string, string>
  scroll?: number
  detail?: string
  version?: number
  source?: Source
  batchId?: string
  track?: TrackSource
  slice?: string
  edit?: 'new' | 'edit' | 'derive'
  template?: PlanDraft
}
export type DisplaySource = { planId?: string; batchId?: string }
export type Hub = {
  showSettings: (source: DisplaySource) => void
  catalog: Catalog
  plan: Plan
  route: Location
  date: string
  started?: { start: string; end: string } | null
  trialDate?: string
  refresh: number
  go: (location: Location, date?: string, range?: { start: string; end: string }) => void
  replace: (location: Location, date?: string) => void
  back: () => void
  showList: () => void
  origin?: Location | undefined
  guard: (dirty: boolean) => void
  reload: () => void
  openStock: (id: string) => void
}
export type Diff = {
  added: string[]
  removed: string[]
  kept: string[]
  unknown: string[]
  scopeAdded: string[]
  scopeRemoved: string[]
}
export type Preview = {
  snapshot: string
  targetDate?: string
  activeRounds: number
  before?: Plan
  after: Plan
  subjects?: number
  matched: number
  changed: number
  unknown: number
  insufficient: number
  diff?: Diff
  names?: Record<string, string>
}

export function previewCoverage({ unknown, insufficient = 0 }: Pick<Preview, 'unknown' | 'insufficient'>) {
  const gaps = unknown - insufficient
  return (insufficient ? ' · 样本不足 ' + insufficient : '') + (gaps ? ' · 数据缺口 ' + gaps : '')
}

export const query = <T>(op: string, data: object = {}) => dailyRules<T>('hub', { op, ...data })
export const commit = <T>(op: string, data: object = {}) => dailyRules<T>('commit', { op, ...data })
export function ruleFor(c: Catalog, plan: PlanDraft) {
  return c.rules.find((r) => r.id === plan.ruleId && r.version === plan.ruleVersion)!
}
export function scopeName(scope: Scope, groups: Record<string, string>) {
  switch (scope.kind) {
    case 'pool':
      return '有效候选与观察组'
    case 'group':
      return groups[scope.groupId!] ?? '原观察组'
    case 'state':
      return states[scope.state!] ?? '归类'
    case 'fixed':
      return '固定 ' + (scope.securityIds?.length ?? 0) + ' 只 · ' + scope.source + ' · ' + scope.selectedAt
  }
}
export function planSummary(catalog: Catalog, plan: Plan) {
  return [
    ruleFor(catalog, plan)?.name,
    scopeName(plan.scope, catalog.groups),
    plan.schedule === 'manual' ? '手动运行' : '每日收盘',
    '方案 v' + plan.version,
  ].join(' · ')
}
export function derived(plan: PlanDraft): PlanDraft {
  const { id, version, ...draft } = plan
  return { ...draft, name: draft.name + ' · 派生', enabled: false }
}

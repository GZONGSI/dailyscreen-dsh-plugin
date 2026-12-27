import type { Parameter, Plan, RuleInfo, Diff } from './hub-model.ts'

export type Scalar = string | number
export type Expr = Scalar | [string, ...(Expr | Record<string, Scalar>)[]]
export type Reading = { id: string; name: string; expr: Expr; paused?: boolean }
export type Group = {
  id: string
  name: string
  mode?: 'all' | 'any'
  conditions: Reading[]
  exclude?: boolean
  paused?: boolean
}
export type Published = Reading & { kind: 'state' | 'event'; description?: string }
export type Study = {
  origin?: { id: string; name: string; version: number }
  kind: 'rule' | 'metric'
  id: string
  name: string
  meaning?: string
  limits?: string
  keywords?: string[]
  params: Record<string, Parameter & { default: number }>
  constraints: [string, 'lt' | 'lte', string][]
  readings: Reading[]
  groups: Group[]
  mode?: 'all' | 'any'
  signal?: Expr
  labels: Reading[]
  public: Published[]
  display: { columns: string[]; sort: string; direction: 'asc' | 'desc'; chart: number }
}
export type Metric = RuleInfo & { definition: Study; units: Record<string, string>; minBars: number }
export type Value = {
  value: string | boolean | number | null
  start?: string
  end?: string
  unit: string
  reason?: string
  eventDate?: string
  comparison?: { op: string; actual: number; limits: number[]; unit: string; distance: number }
}
export type StudyRow = {
  basis?: { digest: string }
  securityId: string
  name?: string
  reason: string
  matched: boolean | null
  changed: boolean | null
  readings?: Record<string, Value>
  outputs?: Record<string, Value>
  evidence?: Record<string, Value>
  public?: Record<string, boolean | null>
  tests?: Record<string, boolean | null>
  signal?: Value
}
export type Trial = {
  cursor?: string
  plan?: Plan
  targetDate: string
  subjects: number
  matched: number
  changed: number
  unknown: number
  items: StudyRow[]
  minBars: number
  units: Record<string, string>
  bindings: Record<string, string[]>
  admission: { evidence: string; samples: number }
  snapshot: string
  impacted: string[]
  changes: string[]
  diff?: Diff
}
export type Saved = { id: string; name: string; version: number; kind: Study['kind'] }
export type Source = { definition: Study; version: number; base?: { id: string; version: number } }

export const freshId = () => 's' + crypto.randomUUID().replaceAll('-', '')
export const blank = (kind: Study['kind']): Study => ({
  kind,
  id: freshId(),
  name: '',
  params: {},
  constraints: [],
  groups: [],
  labels: [],
  public: [],
  readings: [{ id: 'close', name: '收盘价', expr: ['close'] }],
  display: { columns: ['close'], sort: 'close', chart: 60, direction: 'desc' },
  ...(kind === 'rule'
    ? { signal: ['enter', ['matched']] as Expr, mode: 'all' as const }
    : { meaning: '', limits: '', keywords: [] }),
})

export function normalized(source: Study): Study {
  return { ...blank(source.kind), ...structuredClone(source) }
}

export function deriveStudy(source: Study): Study {
  const d = normalized(source)
  if ('legacy' in d) delete d.legacy
  return { ...d, id: freshId(), name: d.name + ' · 派生' }
}

function mapExpr(expr: Expr, map: (x: Expr) => Expr): Expr {
  if (!Array.isArray(expr)) return map(expr)
  const [op, ...args] = expr
  return map([
    op,
    ...args.map((a) =>
      typeof a === 'object' && !Array.isArray(a)
        ? Object.fromEntries(Object.entries(a).map(([key, value]) => [key, map(value) as Scalar]))
        : mapExpr(a, map),
    ),
  ])
}

export function parameterUses(d: Study, key: string) {
  const result: string[] = []
  for (const item of [
    ...d.readings,
    ...d.groups.flatMap((g) => g.conditions),
    ...d.public,
    ...d.labels,
    ...(d.signal ? [{ expr: d.signal, name: '变化信号' }] : []),
  ]) {
    mapExpr(item.expr, (x) => {
      if (x === '$' + key) result.push(item.name)
      return x
    })
  }
  return result
}
export function unbind(d: Study, x: Scalar) {
  return typeof x === 'number' ? x : (d.params[x.slice(1)]?.default ?? 0)
}

function dependencies(d: Study, key: string) {
  const items = [
    ...d.readings.map((r) => ({ r, op: 'read' })),
    ...d.groups.flatMap((g) => g.conditions.map((r) => ({ r, op: 'test' }))),
    ...d.public.map((r) => ({ r, op: 'public' })),
    ...d.labels.map((r) => ({ r, op: 'label' })),
    ...(d.signal ? [{ r: { name: '变化信号', id: 'signal', expr: d.signal }, op: 'signal' }] : []),
  ]
  const removed = new Map([['read.' + key, '']])
  let size
  do {
    size = removed.size
    for (const { r, op } of items) {
      mapExpr(r.expr, (x) => {
        if (Array.isArray(x) && removed.has(x[0] + '.' + x[1])) removed.set(op + '.' + r.id, r.name)
        return x
      })
    }
  } while (size !== removed.size)
  return removed
}

export function readingUses(d: Study, key: string) {
  return [
    ...dependencies(d, key).values(),
    d.display.columns.includes(key) ? '看板列' : '',
    d.display.sort === key ? '默认排序' : '',
  ].filter(Boolean)
}

export function removeReading(d: Study, key: string, to?: string) {
  const next = structuredClone(d)
  const affected = dependencies(d, key)
  const replace = (x: Expr) =>
    mapExpr(x, (part) =>
      to && Array.isArray(part) && part[0] === 'read' && part[1] === key ? ['read', to] : part,
    )
  function transform<T extends Reading>(op: string, items: T[]) {
    return items
      .filter((i) => (to ? op !== 'read' || i.id !== key : !affected.has(op + '.' + i.id)))
      .map((i) => ({ ...i, expr: replace(i.expr) }))
  }
  next.readings = transform('read', next.readings)
  next.labels = transform('label', next.labels)
  next.public = transform('public', next.public)
  for (const g of next.groups) g.conditions = transform('test', g.conditions)
  if (next.signal)
    next.signal = !to && affected.has('signal.signal') ? ['enter', ['matched']] : replace(next.signal)
  const ids = next.readings.map((i) => i.id)
  const bind = (k: string) => (k === key && to ? to : k)
  next.display.columns = Array.from(new Set(d.display.columns.map(bind).filter((k) => ids.includes(k))))
  next.display.sort = ids.includes(bind(d.display.sort)) ? bind(d.display.sort) : (ids[0] ?? '')
  return next
}

export function inlineMetric(d: Study, m: Study) {
  const next = structuredClone(d)
  const fields = Object.fromEntries(Object.keys(m.params).map((k) => [k, freshId()]))
  const ids = Object.fromEntries(m.readings.map((r) => [r.id, freshId()]))
  for (const [k, field] of Object.entries(m.params))
    next.params[fields[k]!] = { ...field, label: (m.name ? m.name + ' · ' : '') + field.label }
  for (const [a, op, b] of m.constraints ?? []) next.constraints.push([fields[a]!, op, fields[b]!])
  for (const r of m.readings) {
    const expr = mapExpr(r.expr, (x) => {
      if (typeof x === 'string' && x.startsWith('$') && fields[x.slice(1)]) return '$' + fields[x.slice(1)]
      if (Array.isArray(x) && x[0] === 'read') return ['read', ids[String(x[1])]!]
      return x
    })
    next.readings.push({ ...r, expr, id: ids[r.id]! })
  }
  return next
}

export function showValue(value: Value | undefined) {
  if (!value || value.value == null) return '未知'
  const v = value.value
  if (typeof v === 'boolean') return v ? '是' : '否'
  if (typeof v === 'string') return v
  return Number(v.toFixed(4)) + (value.unit === '*' ? '' : value.unit)
}

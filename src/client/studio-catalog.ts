import type { Catalog, Plan, RuleInfo } from './hub-model.ts'
import type { Expr, Metric, Study } from './studio-model.ts'

export const questions = [
  '为何进入研究范围',
  '选中后走得怎样',
  '趋势稳不稳',
  '调整有多深',
  '量能如何变化',
  '今天首次发生了什么',
]
export const sourceLabel = { builtin: '内置', legacy: '原有', studio: '自定义' }

function latest<T extends RuleInfo>(rows: T[]) {
  const heads = new Map<string, T>()
  for (const r of rows) if ((heads.get(r.id)?.version ?? -1) < r.version) heads.set(r.id, r)
  return heads
}

function append<T>(map: Map<string, T[]>, key: string, item: T) {
  const group = map.get(key)
  if (group) group.push(item)
  else map.set(key, [item])
}

// 内置规则直接计算部分读数。与目录项使用同类计算是查找线索，不能计为版本引用。
const relatedOps: Record<string, string> = {
  slope: 'trendModel',
  residual: 'trendModel',
  windowReturn: 'trendModel',
  halfVolume: 'trendModel',
  cycle: 'priceCycle',
  return: 'priceChange',
  drawdown: 'priceRange',
  fromHigh: 'priceRange',
  fromLow: 'priceRange',
  volume: 'windowVolume',
  since: 'afterBusiness',
}

export function metricLinks(d: Study | undefined, metrics: Metric[]) {
  const direct = new Set<Metric>()
  const similar = new Set<string>()
  function visit(expr: Expr) {
    if (!Array.isArray(expr)) return
    const [op, ...args] = expr
    if (op === 'ref') {
      const ref = metrics.find((m) => m.id === args[0] && m.version === args[1])
      if (ref) direct.add(ref)
    } else {
      if (relatedOps[op]) similar.add(relatedOps[op])
      for (const child of args) if (Array.isArray(child)) visit(child)
    }
  }
  if (d) {
    for (const field of [
      ...d.readings,
      ...(d.labels ?? []),
      ...(d.public ?? []),
      ...(d.groups ?? []).flatMap((g) => g.conditions),
    ])
      visit(field.expr)
    if (d.signal) visit(d.signal)
  }
  for (const m of direct) similar.delete(m.id)
  return { direct: [...direct], similar: [...similar] }
}

export function studioIndex(catalog: Catalog) {
  const rules = latest(catalog.rules)
  const metrics = latest(catalog.metrics)
  const plans = new Map<string, Plan[]>()
  const uses = new Map<string, RuleInfo[]>()
  const related = new Map<string, RuleInfo[]>()
  const links = new Map<RuleInfo, ReturnType<typeof metricLinks>>()
  for (const p of catalog.plans) append(plans, p.ruleId, p)
  for (const r of rules.values()) {
    const refs = metricLinks(r.definition, catalog.metrics)
    links.set(r, refs)
    for (const id of new Set(refs.direct.map((m) => m.id))) append(uses, id, r)
    for (const id of refs.similar) append(related, id, r)
  }
  return { rules, metrics, plans, uses, related, links }
}

export function matchesSearch(input: string, fields: (string | undefined)[]) {
  const text = fields.join(' ').toLowerCase()
  return input
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .every((t) => text.includes(t))
}

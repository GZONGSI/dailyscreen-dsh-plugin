import type { Catalog, Params, Plan, RuleInfo } from './hub-model.ts'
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

export function latest<T extends RuleInfo>(rows: T[]) {
  const heads = new Map<string, T>()
  for (const r of rows) if ((heads.get(r.id)?.version ?? -1) < r.version) heads.set(r.id, r)
  return heads
}

function append<T>(map: Map<string, T[]>, key: string, item: T) {
  const group = map.get(key)
  if (group) group.push(item)
  else map.set(key, [item])
}

// 只解析实际表达式中的版本引用。派生记录是独立副本的来源，不参与执行和升级。
function references(
  d: Study | undefined,
  visit: (id: string, version: number, bindings: Record<string, number | string>) => void,
) {
  function walk(expr: Expr) {
    if (!Array.isArray(expr)) return
    if (expr[0] === 'ref') {
      const [, id, version, , bindings] = expr
      if (
        typeof id === 'string' &&
        typeof version === 'number' &&
        bindings &&
        typeof bindings === 'object' &&
        !Array.isArray(bindings)
      )
        visit(id, version, bindings)
      return
    }
    for (const arg of expr) if (Array.isArray(arg)) walk(arg)
  }
  if (!d) return
  for (const field of [
    ...d.readings,
    ...(d.labels ?? []),
    ...(d.public ?? []),
    ...(d.groups ?? []).flatMap((g) => g.conditions),
  ])
    walk(field.expr)
  if (d.signal) walk(d.signal)
}

// 今日关注按实际输出判断涨跌幅起点。组合运算可能改变窗口，不能把任意子项当成整项。
export function isReturnReading(d: Study, expr: Expr, metrics: Metric[]): boolean {
  if (!Array.isArray(expr)) return false
  if (expr[0] === 'return') return true
  const target =
    expr[0] === 'read'
      ? d
      : expr[0] === 'ref'
        ? metrics.find((m) => m.id === expr[1] && m.version === expr[2])?.definition
        : undefined
  const output = target?.readings.find((r) => r.id === (expr[0] === 'read' ? expr[1] : expr[3]))
  return !!target && !!output && isReturnReading(target, output.expr, metrics)
}

// 同一次计算可产生多个读数。同一版本用不同窗口时保留各自的档案入口。
export function metricInputs(d: Study | undefined, metrics: Metric[], params: Params) {
  const calls = new Map<string, { metric: Metric; values: Params }>()
  references(d, (id, version, bindings) => {
    const metric = metrics.find((m) => m.id === id && m.version === version)
    if (!metric) return
    const values = { ...metric.params }
    for (const [key, value] of Object.entries(bindings))
      values[key] = typeof value === 'number' ? value : params[value.slice(1)]!
    calls.set(JSON.stringify([id, version, values]), { metric, values })
  })
  return [...calls.values()]
}

// 指标档案只链接实际使用此版输出的读数，不能把跟踪阶段的引用算作入选规则。
export function referencingReadings(study: Study | undefined, metric: Metric, metrics: Metric[]) {
  function uses(d: Study, expr: Expr): boolean {
    if (!Array.isArray(expr)) return false
    if (expr[0] === 'read') {
      const source = d.readings.find((r) => r.id === expr[1])
      return !!source && uses(d, source.expr)
    }
    if (expr[0] === 'ref') {
      if (expr[1] === metric.id && expr[2] === metric.version) return true
      const source = metrics.find((m) => m.id === expr[1] && m.version === expr[2])
      const field = source?.definition.readings.find((r) => r.id === expr[3])
      return !!source && !!field && uses(source.definition, field.expr)
    }
    return expr.some((arg) => Array.isArray(arg) && uses(d, arg))
  }
  return study?.readings.filter((r) => uses(study, r.expr)) ?? []
}

export function planVersions(plan: Plan, ruleId: string) {
  const versions = new Set<number>()
  if (plan.ruleId === ruleId) versions.add(plan.ruleVersion)
  for (const s of plan.stages ?? []) if (s.ruleId === ruleId && s.ruleVersion) versions.add(s.ruleVersion)
  return [...versions]
}

export function studioIndex(catalog: Catalog) {
  const rules = latest(catalog.rules)
  const metrics = latest(catalog.metrics)
  const plans = new Map<string, Plan[]>()
  const uses = new Map<string, RuleInfo[]>()
  const components = new Map<string, Metric[]>()
  const derived = new Map<string, Metric[]>()
  const versions = new Map(catalog.metrics.map((m) => [m.id + ':' + m.version, m]))
  const links = new Map<RuleInfo, { direct: Set<Metric>; all: Set<Metric> }>()
  function dependencies(item: RuleInfo) {
    const known = links.get(item)
    if (known) return known
    const direct = new Set<Metric>()
    const all = new Set<Metric>()
    const result = { direct, all }
    links.set(item, result)
    references(item.definition, (id, version) => {
      const m = versions.get(id + ':' + version)
      if (m) direct.add(m)
    })
    for (const m of direct) {
      all.add(m)
      for (const child of dependencies(m).all) all.add(child)
    }
    return result
  }
  for (const p of catalog.plans) {
    const ids = new Set([p.ruleId, ...(p.stages ?? []).map((s) => s.ruleId)])
    for (const id of ids) if (id) append(plans, id, p)
  }
  for (const m of metrics.values()) {
    for (const id of new Set([...dependencies(m).direct].map((x) => x.id))) append(components, id, m)
    const origin = m.definition.origin
    if (origin) append(derived, origin.id, m)
  }
  // 方案可固定旧版规则，不能只取最新版，否则升级规则后会漏掉仍在运行的引用。
  for (const r of catalog.rules) {
    if (rules.get(r.id) !== r && !plans.get(r.id)?.some((p) => planVersions(p, r.id).includes(r.version)))
      continue
    for (const id of new Set([...dependencies(r).all].map((m) => m.id))) append(uses, id, r)
  }
  return { rules, metrics, plans, uses, components, derived, links }
}

export function matchesSearch(input: string, fields: (string | undefined)[]) {
  const text = fields.join(' ').toLowerCase()
  return input
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .every((t) => text.includes(t))
}

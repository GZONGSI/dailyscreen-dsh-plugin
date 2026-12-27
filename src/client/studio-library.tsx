import * as React from 'react'
import { HubIcon } from './hub-icons.tsx'
import { HubSearch } from './hub-list.tsx'
import type { Hub, Params, Plan, RuleInfo } from './hub-model.ts'
import { ruleFor } from './hub-model.ts'
import type { Metric, Source, Study } from './studio-model.ts'
import { blank, freshId } from './studio-model.ts'
import { metricRef } from './studio-expression.tsx'
import {
  matchesSearch,
  metricInputs,
  planVersions,
  questions,
  sourceLabel,
  studioIndex,
  referencingReadings,
} from './studio-catalog.ts'

export function LibrarySearch({ hub, children }: { hub: Hub; children: React.ReactNode }) {
  const { route } = hub
  const label =
    route.section === 'plans' ? '搜索方案或规则' : route.section === 'rules' ? '查找规则' : '查找指标'
  return (
    <div className="ih-catalog-tools">
      <HubSearch
        label={label}
        placeholder={
          route.section === 'metrics'
            ? '搜索指标、读数或研究问题'
            : route.section === 'rules'
              ? '搜索规则、指标或引用方案'
              : '搜索方案名称、引用规则'
        }
        value={route.search ?? ''}
        onChange={(search) => hub.replace({ ...route, search })}
      />
      {children}
    </div>
  )
}

export function LibraryFilter({
  hub,
  name,
  label,
  items,
}: {
  hub: Hub
  name: string
  label: string
  items: [string, string][]
}) {
  const { route } = hub
  return (
    <select
      aria-label={label}
      value={route.filter?.[name] ?? ''}
      onChange={(e) => hub.replace({ ...route, filter: { ...route.filter, [name]: e.target.value } })}
    >
      <option value="">全部{label}</option>
      {items.map(([key, text]) => (
        <option key={key} value={key}>
          {text}
        </option>
      ))}
    </select>
  )
}

export function NameSort({ hub, title }: { hub: Hub; title: string }) {
  const { route } = hub
  const order = route.order === 'asc' ? 'desc' : route.order === 'desc' ? undefined : 'asc'
  return (
    <button onClick={() => hub.replace({ ...route, order })}>
      {title}名称 {route.order === 'asc' ? '↑' : route.order === 'desc' ? '↓' : '↕'}
    </button>
  )
}
export function byName<T extends { name: string }>(items: T[], order?: string) {
  if (!order) return items
  return [...items].sort((a, b) => (order === 'asc' ? 1 : -1) * a.name.localeCompare(b.name, 'zh-CN'))
}
export function EmptyList({ hub }: { hub: Hub }) {
  const { route } = hub
  return (
    <div className="ih-no-results">
      <p>
        没有找到匹配的{route.section === 'metrics' ? '指标' : route.section === 'plans' ? '方案' : '规则'}。
      </p>
      <button onClick={() => hub.replace({ ...route, search: '', tab: undefined, filter: undefined })}>
        清除筛选
      </button>
    </div>
  )
}

export function MetricInputs({ hub, item, params }: { hub: Hub; item: RuleInfo; params: Params }) {
  const inputs = React.useMemo(
    () => metricInputs(item.definition, hub.catalog.metrics, params),
    [item, hub.catalog, params],
  )
  if (!inputs.length) return null
  return (
    <>
      <h3>引用指标</h3>
      <div className="ih-actions ih-rule-metrics">
        {inputs.map(({ metric, values }, i) => {
          const labels = Object.entries(values).map(([key, value]) => {
            const f = metric.fields[key]
            return f ? f.label + ' ' + value + f.unit : key + ' ' + value
          })
          return (
            <button
              key={i}
              className="ih-input-metric"
              onClick={() =>
                hub.go({
                  section: 'metrics',
                  detail: metric.id,
                  version: metric.version,
                  metricParams: values,
                  securityId: hub.route.securityId,
                })
              }
            >
              <span>
                {metric.name} v{metric.version}
              </span>
              {!!labels.length && <small>{labels.join(' · ')}</small>}
            </button>
          )
        })}
      </div>
    </>
  )
}

export function openStudy(hub: Hub, section: 'metrics' | 'rules', r: RuleInfo) {
  hub.go({ section, detail: r.id, version: r.version, securityId: hub.route.securityId })
}
export function openPlan(hub: Hub, p: Plan) {
  hub.go({ section: 'plans', detail: p.id, planId: p.id, securityId: hub.route.securityId })
}
export function startRule(hub: Hub, m: Metric) {
  const definition = blank('rule')
  const metric = hub.route.metricParams ? { ...m, params: hub.route.metricParams } : m
  definition.readings = m.definition.readings.map((r) => ({
    id: freshId(),
    name: r.name,
    expr: metricRef(metric, r.id),
  }))
  const id = definition.readings[0]!.id
  definition.display = { ...definition.display, columns: [id], sort: id }
  hub.go({
    section: 'rules',
    edit: 'new',
    source: { definition, version: 0 },
    securityId: hub.route.securityId,
  })
}

export function PlanLinks({
  hub,
  plans,
  ruleId,
  latest,
}: {
  hub: Hub
  plans: Plan[]
  ruleId: string
  latest: number
}) {
  return (
    <div className="ih-plan-links">
      {plans.map((p) => (
        <div key={p.id}>
          <button className="ih-inline-link" onClick={() => openPlan(hub, p)}>
            {p.name}
            <HubIcon name="next" size={13} />
          </button>
          {p.ruleId === ruleId && (
            <button onClick={() => hub.go({ section: 'performance', planId: p.id })}>方案表现</button>
          )}
          <small className="ih-run" data-on={p.enabled}>
            {p.enabled ? '已启用' : '未启用'}
          </small>
          <small>
            {planVersions(p, ruleId).map((v) => (
              <span key={v} className={v < latest ? 'ih-older' : ''}>
                {p.ruleId === ruleId && v === p.ruleVersion ? '' : '跟踪 '}v{v} ·{' '}
                {v < latest ? '旧版' : '最新版'}{' '}
              </span>
            ))}
          </small>
        </div>
      ))}
    </div>
  )
}

type Actions = {
  hub: Hub
  edit: (source: Source) => void
  derive: (r: RuleInfo) => void
  template: (d: Study) => void
  use: (r: RuleInfo) => void
}
const origins: [string, string][] = [
  ['builtin', '内置'],
  ['studio', '自定义'],
  ['legacy', '原有'],
]
const usage: [string, string][] = [
  ['used', '已引用'],
  ['unused', '未引用'],
]
function referenced(value: string | undefined, count: number) {
  return value === 'used' ? count > 0 : value === 'unused' ? !count : true
}

export function RuleDirectory({ hub, edit, use, template }: Actions) {
  const { catalog, route } = hub
  const { rules, metrics, plans, links } = React.useMemo(() => studioIndex(catalog), [catalog])
  const expanded = route.expandedRules ?? []
  const { metric, refs } = route.filter ?? {}
  const matches = [...rules.values()].filter((r) => {
    const ps = plans.get(r.id) ?? []
    const ms = [...links.get(r)!.all]
    return (
      (!metric || ms.some((m) => m.id === metric)) &&
      referenced(refs, ps.length) &&
      (refs !== 'old' || ps.some((p) => planVersions(p, r.id).some((v) => v < r.version))) &&
      matchesSearch(route.search ?? '', [
        r.name,
        r.formula,
        r.definition?.meaning,
        ...(r.definition?.keywords ?? []),
        ...ms.map((m) => m.name),
        ...ps.map((p) => p.name),
        ...(r.definition?.readings.map((o) => o.name) ?? []),
      ])
    )
  })
  const groups = [['all', '全部'], ...origins.filter(([k]) => [...rules.values()].some((r) => r.kind === k))]
  const tab = route.tab ?? 'all'
  const group = (key: string) => (key === 'all' ? matches : matches.filter((r) => r.kind === key))
  const visible = byName(group(tab), route.order)
  return (
    <div className="ih-library">
      <LibrarySearch hub={hub}>
        <LibraryFilter
          hub={hub}
          name="metric"
          label="引用指标"
          items={[...metrics.values()].map((m) => [m.id, m.name])}
        />
        <LibraryFilter hub={hub} name="refs" label="引用" items={[...usage, ['old', '有旧版引用']]} />
        <button className="ih-primary" onClick={() => edit({ definition: blank('rule'), version: 0 })}>
          <HubIcon name="plus" />
          新建规则
        </button>
      </LibrarySearch>
      <div className="ih-list ih-catalog">
        <div className="ih-catalog-tabs">
          {groups.map(([k, name]) => (
            <button key={k} aria-pressed={tab === k} onClick={() => hub.replace({ ...route, tab: k })}>
              {name} <span>{group(k!).length}</span>
            </button>
          ))}
          {!!catalog.templates.length && (
            <details className="ih-examples">
              <summary>从示例开始</summary>
              <div className="ih-actions">
                {catalog.templates.map((d) => (
                  <button key={d.id} onClick={() => template(d)}>
                    {d.name}
                  </button>
                ))}
              </div>
            </details>
          )}
        </div>
        <div className="ih-catalog-row ih-rules-row ih-catalog-labels">
          <NameSort hub={hub} title="规则" />
          <span>最新版本</span>
          <span>方案引用</span>
          <span>操作</span>
        </div>
        {visible.map((r) => {
          const ps = plans.get(r.id) ?? []
          const old = ps.filter((p) => planVersions(p, r.id).some((v) => v < r.version)).length
          const open = expanded.includes(r.id)
          return (
            <article key={r.id}>
              <div className="ih-catalog-row ih-rules-row">
                <div className="ih-catalog-name">
                  <HubIcon name="rules" size={18} />
                  <div>
                    <button onClick={() => openStudy(hub, 'rules', r)}>{r.name}</button>
                    <p>{r.definition?.meaning || r.formula}</p>
                  </div>
                </div>
                <small className="ih-tag">
                  {sourceLabel[r.kind]} · v{r.version}
                </small>
                {ps.length ? (
                  <button
                    className="ih-inline-link"
                    aria-expanded={open}
                    onClick={() =>
                      hub.replace({
                        ...route,
                        expandedRules: open ? expanded.filter((id) => id !== r.id) : [...expanded, r.id],
                      })
                    }
                  >
                    <HubIcon name="next" size={14} />
                    {ps.length} 个方案{!!old && <small className="ih-older">旧版 {old}</small>}
                  </button>
                ) : (
                  <small>未引用</small>
                )}
                <button onClick={() => use(r)}>使用规则</button>
              </div>
              {open && !!ps.length && <PlanLinks hub={hub} plans={ps} ruleId={r.id} latest={r.version} />}
            </article>
          )
        })}
        {!visible.length && <EmptyList hub={hub} />}
      </div>
    </div>
  )
}

export function MetricGroups({ hub, metric }: { hub: Hub; metric: Metric }) {
  const links = hub.catalog.plans.flatMap((plan) =>
    referencingReadings(ruleFor(hub.catalog, plan)?.definition, metric, hub.catalog.metrics).map(
      (reading) => ({ plan, reading }),
    ),
  )
  if (!links.length) return null
  return (
    <select
      aria-label="从引用方案查看读数分组"
      value=""
      onChange={(e) => {
        const { plan, reading } = links[+e.target.value]!
        hub.go({
          section: 'performance',
          planId: plan.id,
          performance: {
            version: plan.version,
            breakdown: { x: 'read:' + reading.id },
            notice:
              '来自' +
              metric.name +
              ' v' +
              metric.version +
              ' · 按引用方案 v' +
              plan.version +
              ' 回算' +
              reading.name,
          },
        })
      }}
    >
      <option value="" disabled hidden>
        查看引用方案的读数分组
      </option>
      {links.map(({ plan, reading }, i) => (
        <option key={i} value={i}>
          {plan.name} · {reading.name}
        </option>
      ))}
    </select>
  )
}

function MetricPane({
  hub,
  m,
  index,
  derive,
}: {
  hub: Hub
  m: Metric
  index: ReturnType<typeof studioIndex>
  derive: Actions['derive']
}) {
  const rules = index.uses.get(m.id) ?? []
  const components = index.components.get(m.id) ?? []
  const derived = index.derived.get(m.id) ?? []
  const topic = questions.find((q) => m.definition.keywords?.includes(q))
  return (
    <div className="ih-stack ih-metric-pane">
      <section className="ih-card">
        <div className="ih-head">
          <h2>
            {m.name}{' '}
            <small className="ih-tag">
              {sourceLabel[m.kind]} · v{m.version}
            </small>
          </h2>
          <button className="ih-inline-link" onClick={() => openStudy(hub, 'metrics', m)}>
            指标档案
            <HubIcon name="next" size={14} />
          </button>
        </div>
        {topic && <h3>{topic}</h3>}
        <p>{m.definition.meaning || m.formula}</p>
        <div className="ih-head ih-strip">
          <span>输出读数 · {m.definition.readings.length}</span>
          <small>至少 {m.minBars} 根</small>
        </div>
        {m.definition.readings.map((out) => (
          <div className="ih-reading" key={out.id}>
            <b>{out.name}</b>
            <small>{m.units[out.id]}</small>
          </div>
        ))}
        <div className="ih-actions">
          <button onClick={() => derive(m)}>
            <HubIcon name="copy" size={14} />
            派生指标
          </button>
          <button className="ih-primary" onClick={() => startRule(hub, m)}>
            用此指标建规则
          </button>
        </div>
      </section>
      <section className="ih-card">
        <h3>引用规则 · {rules.length}</h3>
        <MetricGroups hub={hub} metric={m} />
        {!rules.length && <p>最新规则和方案绑定的规则均未引用该指标。</p>}
        {rules.map((r) => {
          const { direct, all } = index.links.get(r)!
          const versions = [...all]
            .filter((y) => y.id === m.id)
            .map((y) => (direct.has(y) ? '直接引用' : '组合引用') + ' v' + y.version)
          const count =
            index.plans.get(r.id)?.filter((p) => planVersions(p, r.id).includes(r.version)).length ?? 0
          return (
            <div className="ih-reading" key={r.id + ':' + r.version}>
              <button className="ih-inline-link" onClick={() => openStudy(hub, 'rules', r)}>
                {r.name} v{r.version}
                <HubIcon name="next" size={14} />
              </button>
              <small>
                {versions.join('、')} · {count} 个方案
              </small>
            </div>
          )
        })}
        {!!components.length && (
          <>
            <h3>引用此指标的组合指标</h3>
            <div className="ih-actions">
              {components.map((c) => (
                <button key={c.id} onClick={() => openStudy(hub, 'metrics', c)}>
                  {c.name} v{c.version}
                </button>
              ))}
            </div>
          </>
        )}
        {!!derived.length && (
          <>
            <h3>由此派生 · 独立维护</h3>
            <div className="ih-actions">
              {derived.map((c) => (
                <button key={c.id} onClick={() => openStudy(hub, 'metrics', c)}>
                  {c.name} · 源自 v{c.definition.origin!.version}
                </button>
              ))}
            </div>
          </>
        )}
      </section>
    </div>
  )
}

export function MetricDirectory({ hub, edit, derive }: Actions) {
  const { route, catalog } = hub
  const index = React.useMemo(() => studioIndex(catalog), [catalog])
  const { source, refs } = route.filter ?? {}
  const query = route.search ?? ''
  const visible = [...index.metrics.values()].filter(
    (m) =>
      (!source || source === m.kind) &&
      referenced(refs, index.uses.get(m.id)?.length ?? 0) &&
      (!route.tab || m.definition.keywords?.includes(route.tab)) &&
      matchesSearch(query, [
        m.name,
        m.formula,
        m.definition.meaning,
        ...(m.definition.keywords ?? []),
        ...m.definition.readings.map((r) => r.name),
      ]),
  )
  const current = visible.find((m) => m.id === route.selectedId) ?? visible[0]
  return (
    <div className="ih-library">
      <LibrarySearch hub={hub}>
        <LibraryFilter hub={hub} name="source" label="来源" items={origins} />
        <LibraryFilter hub={hub} name="refs" label="规则引用" items={usage} />
        <button className="ih-primary" onClick={() => edit({ definition: blank('metric'), version: 0 })}>
          <HubIcon name="plus" />
          创造指标
        </button>
      </LibrarySearch>
      <div className="ih-actions ih-questions">
        {['', ...questions].map((q) => (
          <button
            key={q}
            aria-pressed={(route.tab ?? '') === q}
            onClick={() => hub.replace({ ...route, tab: q === route.tab ? '' : q })}
          >
            {q || '全部'}
          </button>
        ))}
      </div>
      {current ? (
        <div className="ih-metric-browser">
          <div className="ih-list">
            <div className="ih-head ih-strip">
              指标目录
              <small>
                {visible.length} / {index.metrics.size}
              </small>
            </div>
            <div className="ih-metric-directory">
              {visible.map((m) => {
                const names = m.definition.readings.map((r) => r.name)
                const hits = names.filter((n) => query.trim() && n.includes(query.trim()))
                return (
                  <button
                    key={m.id}
                    aria-pressed={current.id === m.id}
                    onClick={(e) => {
                      if (getComputedStyle(e.currentTarget).getPropertyValue('--ih-single').trim() === '1')
                        openStudy(hub, 'metrics', m)
                      else if (m.id !== current.id) hub.replace({ ...route, selectedId: m.id })
                    }}
                  >
                    <span>
                      {m.name}
                      <small>{m.minBars} 根</small>
                    </span>
                    <small>{[...new Set([...hits, ...names])].join(' · ')}</small>
                  </button>
                )
              })}
            </div>
          </div>
          <MetricPane hub={hub} m={current} index={index} derive={derive} />
        </div>
      ) : (
        <EmptyList hub={hub} />
      )}
    </div>
  )
}

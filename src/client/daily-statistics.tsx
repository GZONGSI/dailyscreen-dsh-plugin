import * as React from 'react'
import { HubIcon } from './hub-icons.tsx'
import { dailyRules } from './api.ts'
import { usePlanVersions } from './use-plan-versions.ts'
import { readStatistics } from './statistics-reader.ts'
import { messageOf } from './error.ts'
import { periods, type MonitorPreferences } from './monitor-preferences.ts'
import { clearFilters, fmt, states } from './daily-model.ts'
import { ruleFor, scopeName, type Hub } from './hub-model.ts'
import { RankingPanel } from './performance-ranking.tsx'
import { ConditionPanel } from './performance-conditions.tsx'
import { Grouping } from './performance-breakdown.tsx'
import { Follow, PeriodTrend } from './performance-periods.tsx'
import { Coverage, CoverageGaps, Outcomes } from './performance-overview.tsx'
import { PerformanceSamples, type Selection } from './performance-samples.tsx'
import { exclusions, ratio } from './performance-table.tsx'
import type { ChangePerformance, OpenGroup, PerformanceOptions, Report } from './performance-model.ts'

type Props = {
  rememberDisplay: (patch: Partial<MonitorPreferences>) => void
  hub: Hub
  horizons: number[]
  period: number
  start: string
  narrow?: boolean
  onChanged?: () => void
}

function useReport(ruleKey: string, input: object, refresh: number) {
  const [revision, retry] = React.useReducer((n: number) => n + 1, 0)
  const [answer, setAnswer] = React.useState<{ key: string; refresh: number; report: Report }>()
  const [error, setError] = React.useState('')
  const [progress, setProgress] = React.useState('')
  const cancel = React.useRef(() => {})
  const request = JSON.stringify(input)
  // 同一次查询回读时保留尚未应用的表单值。查询本身变化则不沿用旧结果。
  const key = [ruleKey, request, revision].join('|')
  React.useEffect(() => {
    let live = true
    let cursor: string | undefined
    setProgress('')
    setError('')
    setAnswer((previous) => (previous?.key === key ? previous : undefined))
    cancel.current = () => {
      live = false
      setError('统计已取消')
    }
    const timer = setTimeout(() => {
      void readStatistics<Report>(
        (data) => dailyRules('statistics', { ruleKey, ...data }),
        JSON.parse(request),
        () => live,
        setProgress,
        (report) => {
          cursor = report.cursor
          setAnswer({ key, refresh, report })
        },
      ).catch((e) => {
        if (live) setError(messageOf(e))
      })
    }, 100)
    return () => {
      live = false
      clearTimeout(timer)
      if (cursor) void dailyRules('statistics', { ruleKey, cursor, cancel: true }).catch(() => {})
    }
  }, [ruleKey, key, refresh])
  const current = answer?.key === key ? answer : undefined
  return {
    report: current?.report,
    updating: !!current && current.refresh !== refresh,
    progress,
    error,
    retry,
    cancel,
  }
}

function Indicators({ report, open, hub }: { report: Report; open: OpenGroup; hub: Hub }) {
  const h = report.primary
  const r = report.performance[h]!
  const total = r.count + r.excludedIds.length
  const pending = total > 0 && r.excluded['未到期'] === total
  const canExtend = hub.catalog.latest && report.targetDate < hub.catalog.latest
  const missingHistory = !hub.route.performance?.version && report.days.slice(0, -h).some(d => d.missing)
  const metrics = [
    ['有效 / 总数', r.count + ' / ' + total, report.list, total],
    ['涨跌中位', fmt(r.median, '%', true), h + ':valid', r.count],
    ['上涨占比', ratio(r.positive, r.count), h + ':valid', r.count],
    ['相对中位', fmt(r.relative, ' 点', true), h + ':relativeIds', r.relativeCount],
    ['回撤幅度中位', fmt(r.medianDrawdown), h + ':valid', r.count],
  ] as const
  return (
    <section className="ps-section">
      <div className="db-line">
        <strong>
          {report.list === 'matched' ? '全部符合' : '当日信号'} · 后 {h} 日
        </strong>
        <small>按证券日等权 · 相对有效 {r.relativeCount}</small>
      </div>
      <div className="db-kpis ps-main-kpis">
        {metrics.map(([label, value, group, count]) => (
          <div key={label}>
            {label}
            <button className="db-link" disabled={!count} onClick={() => open(label, group)}>
              {value}
            </button>
          </div>
        ))}
      </div>
      {(r.excludedIds.length > 0 || !total || !r.relativeCount) && report.days.some(d => !d.missing) && (
        <div className="db-tools ps-exclusions">
          {r.excludedIds.length > 0 && (
            <button className="db-link" onClick={() => open('未到期与排除', h + ':excludedIds')}>
              {exclusions(r)}　查看原因
            </button>
          )}
          {!total && <span>{report.days.length && report.days.every(d => d.missing)
            ? '判定区间内尚未发布名单，可扩大区间或选择版本回算。'
            : '所选名单没有样本，可更换名单或清除筛选。'}</span>}
          {pending && (
            <span>
              样本判定后均未满 {h} 个交易日。
              {canExtend ? '可将观察截止日延长至最新。' : missingHistory
                ? '可按版本回算更早的未发布日期。'
                : '可扩大判定区间或等待后续行情。'}
            </span>
          )}
          {!!r.count && !r.relativeCount && <span>缺少完整范围基准，仍计入绝对表现。</span>}
        </div>
      )}
    </section>
  )
}

function Basis({ hub, report, change }: { hub: Hub; report: Report; change: ChangePerformance }) {
  const options = hub.route.performance ?? {}
  const covered = report.days.filter((d) => !d.missing).length
  const pointer = report.days.find((d) => d.date === options.originDay)?.evaluationId
  return (
    <div className="ps-basis">
      <div className="db-line">
        <b>
          判定 {report.start} 至 {report.end}
        </b>
        <span>观察至 {report.targetDate}</span>
        <small>
          覆盖 {covered}/{report.days.length} 日
          {!options.version && covered < report.days.length && ` · ${report.days.length - covered} 日未发布`}
        </small>
        <button
          className="db-link"
          onClick={() =>
            hub.go(
              {
                section: 'review',
                planId: hub.plan.id,
                filter: { pid: hub.plan.id },
                reviewUntil: report.targetDate,
              },
              undefined,
              { start: report.start, end: report.end },
            )
          }
        >
          关联跟踪
        </button>
        {options.version && <small>仅查看真实批次</small>}
      </div>
      {report.versions.map(({ plan, dates, count }) => (
        <div key={plan.version} className="db-line">
          <span>
            方案 v{plan.version} · 规则 v{plan.ruleVersion}
          </span>
          <small className="ps-version-info">
            {scopeName(plan.scope, hub.catalog.groups)} · {dates[0]} 至 {dates.at(-1)} · {dates.length} 日 ·{' '}
            {count} 个证券日
          </small>
          <details>
            <summary>实际参数与日期</summary>
            <p>
              {plan.name} · {ruleFor(hub.catalog, plan)?.name ?? plan.ruleId}
            </p>
            {Object.entries(plan.params).map(([k, value]) => {
              const field = ruleFor(hub.catalog, plan)?.fields[k]
              return (
                <span key={k}>
                  {field?.label ?? k} {value}
                  {field?.unit}　
                </span>
              )
            })}
            <p>{dates.join('、')}</p>
          </details>
          {!options.version && (
            <button className="db-link" onClick={() => change({ version: plan.version })}>
              全区间回算 v{plan.version}
            </button>
          )}
        </div>
      ))}
      {options.originId && !options.version && options.originId !== pointer && (
        <small>
          来源为 {options.originId}。{options.originDay}{' '}
          {pointer ? '历史实际采用 ' + pointer : '不在本次区间内或没有生效发布'}。返回看板仍可查看原份。
        </small>
      )}
      {!covered && !options.version && (
        <div className="db-line">
          <span>区间内没有正式发布。可用当前方案回算，结果仅供复盘。</span>
          <button className="db-link" onClick={() => change({ version: hub.plan.version })}>
            全区间回算 v{hub.plan.version}
          </button>
        </div>
      )}
      {Array.from(new Set(report.warnings)).map((w) => (
        <p key={w}>{w}</p>
      ))}
    </div>
  )
}

function FilterBar({ hub, change, kinds }: { hub: Hub; change: ChangePerformance; kinds: string[] }) {
  const [expanded, setExpanded] = React.useState(false)
  const filters = hub.route.performance?.filters ?? clearFilters
  const count = Object.values(filters).filter(Boolean).length
  const set = (key: string, value: string) => change({ filters: { ...filters, [key]: value } })
  const groups = { '@observed': '已观察', '@unobserved': '未观察', ...hub.catalog.groups } as Record<
    string,
    string
  >
  return (
    <>
      <button
        className="ps-toggle-filters"
        aria-label="筛选判定日样本"
        aria-expanded={expanded}
        data-active={!!count}
        onClick={() => setExpanded(!expanded)}
      >
        <HubIcon name="filter" />
        <span>筛选</span>
        {count > 0 && <b>{count}</b>}
      </button>
      <div className="db-tools ps-filters" role="group" aria-label="判定日筛选" data-expanded={expanded}>
        <input
          type="search"
          placeholder="名称或代码"
          aria-label="统计名称或代码"
          value={filters.query}
          onChange={(e) => set('query', e.target.value)}
        />
        <select aria-label="判定日归类" value={filters.state} onChange={(e) => set('state', e.target.value)}>
          <option value="">全部归类</option>
          {Object.entries(states).map(([k, n]) => (
            <option key={k} value={k}>
              {n}
            </option>
          ))}
        </select>
        <select aria-label="判定日观察组" value={filters.group} onChange={(e) => set('group', e.target.value)}>
          <option value="">不限观察组</option>
          {Object.entries(groups).map(([k, n]) => (
            <option key={k} value={k}>
              {n}
            </option>
          ))}
        </select>
        <select aria-label="判定日类型" value={filters.kind} onChange={(e) => set('kind', e.target.value)}>
          <option value="">全部类型</option>
          {Array.from(new Set([...kinds, filters.kind]))
            .filter(Boolean)
            .map((k) => (
              <option key={k}>{k}</option>
            ))}
        </select>
      </div>
      {count > 0 && (
        <div className="db-tools ps-applied" role="group" aria-label="已应用筛选">
          {Object.entries(filters).map(
            ([k, v]) =>
              v && (
                <button key={k} aria-description="清除此筛选条件" onClick={() => set(k, '')}>
                  {k === 'group'
                    ? '判定日 · ' + (groups[v] ?? v)
                    : k === 'state'
                      ? '判定日 · ' + (states[v] ?? v)
                      : v}{' '}
                  ×
                </button>
              ),
          )}
        </div>
      )}
    </>
  )
}

export function DailyStatistics({ hub, period, start, horizons, rememberDisplay, narrow, onChanged }: Props) {
  const { plan, route, date, catalog } = hub
  const options = route.performance ?? {}
  const { version, slice, view = 'overview', filters = clearFilters, list = 'changed', observe } = options
  const stale = !!options.adjust && options.reviewedAtVersion !== plan.version
  const adjust = stale ? undefined : options.adjust
  const history = usePlanVersions(plan.id, hub.refresh, plan.version)
  const versions = history?.numbers.length ? history.numbers : [plan.version]
  const problem = history?.error
  const [selection, select] = React.useState<Selection & { refresh: number }>()
  const panel = React.useRef<HTMLDivElement>(null)
  const located = React.useRef(false)
  const targetBlock = React.useRef<string | undefined>(options.breakdown?.x ? 'groups' : undefined)
  const targetDate = observe && observe >= date ? observe : date
  const [terms, setTerms] = React.useState(horizons)
  const { report, updating, error, retry, progress, cancel } = useReport(
    plan.id,
    {
      targetDate,
      decisionEnd: date,
      view,
      list,
      version,
      filters,
      horizons: terms,
      ...(view === 'ranking'
        ? { capacity: options.capacity, rankBy: options.rankBy, direction: options.direction }
        : {}),
      unit: options.unit,
      gain: options.gain,
      drop: options.drop,
      breakdown: view === 'conditions' ? options.cross : options.breakdown,
      ...(view === 'conditions' ? { adjust } : {}),
      matureOnly: options.matureOnly,
      ...(period ? { period } : { start }),
    },
    selection?.refresh ?? hub.refresh,
  )
  React.useLayoutEffect(() => {
    if (!report) return
    if (targetBlock.current) {
      panel.current
        ?.querySelector('[data-block="' + targetBlock.current + '"]')
        ?.scrollIntoView?.({ block: 'start' })
      targetBlock.current = undefined
    }
    if (located.current) return
    located.current = true
    if (!slice) return
    panel.current
      ?.querySelector('[data-current="true"]')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [report, slice])
  const change: ChangePerformance = (patch) => {
    const next = { ...options, ...patch }
    if (patch.adjust) next.reviewedAtVersion = plan.version
    else if (stale) next.adjust = undefined
    if ('version' in patch && version !== next.version) next.adjust = undefined
    targetBlock.current =
      'unit' in patch
        ? 'periods'
        : 'gain' in patch
          ? 'follow'
          : 'breakdown' in patch || 'cross' in patch
            ? 'groups'
            : 'adjust' in patch || (patch.version && patch.condition)
              ? 'trial'
              : undefined
    hub.replace({ ...route, performance: next })
  }
  const open: OpenGroup = (title, group, horizon = report!.primary) =>
    select({ title, group, horizon, cursor: report!.cursor, refresh: hub.refresh })
  function tab(value: PerformanceOptions['view']) {
    change({ view: value })
  }
  return (
    <div className="db-stats ps" ref={panel}>
      <div className="ps-controls">
        <div className="ps-toolbar">
          <div className="db-tools ps-tabs" role="group" aria-label="方案表现分析">
            <button aria-pressed={view === 'overview'} onClick={() => tab('overview')}>
              表现概览
            </button>
            <button aria-pressed={view === 'conditions'} onClick={() => tab('conditions')}>
              条件分析
            </button>
            <button aria-pressed={view === 'ranking'} onClick={() => tab('ranking')}>
              排序验证
            </button>
            <button
              aria-label="按每日名额比较方案"
              aria-description="按各方案完整范围比较，不带入单方案筛选、分组和试调。返回后恢复。"
              onClick={() =>
                hub.replace({
                  ...route,
                  tab: 'compare',
                  filter: { ...route.filter, capacity: String(options.capacity ?? 10) },
                })
              }
            >
              <span className="ps-compare-prefix">方案</span>比较<span className="ps-compare-scope">全范围</span>
            </button>
          </div>
          <FilterBar hub={hub} change={change} kinds={report?.kinds ?? []} />
        </div>
        {options.notice && <small>{options.notice}</small>}
        {stale && <p role="status">当前方案已更新。本次按原基准回算，重新确认参数后再试算。</p>}
        <div className="ps-query">
          <div className="db-tools ps-source">
            <select
              aria-label="统计依据"
              value={version ?? ''}
              onChange={(e) =>
                change({ version: +e.target.value || undefined, condition: undefined, adjust: undefined })
              }
            >
              <option value="">历史实际</option>
              {versions.map((v) => (
                <option key={v} value={v}>
                  统一回算 v{v}
                </option>
              ))}
            </select>
            {view !== 'conditions' ? (
              <div className="db-segment">
                <button aria-pressed={list === 'changed'} onClick={() => change({ list: 'changed' })}>
                  当日信号
                </button>
                <button aria-pressed={list === 'matched'} onClick={() => change({ list: 'matched' })}>
                  全部符合
                </button>
              </div>
            ) : (
              <span>全部可判定范围</span>
            )}
          </div>
          <div className="db-tools ps-observe">
            <label>
              观察至{' '}
              <select
                aria-label="观察截止日"
                value={targetDate}
                onChange={(e) => change({ observe: e.target.value })}
              >
                {catalog.dates
                  .filter((d) => d >= date && (!catalog.latest || d <= catalog.latest))
                  .map((d) => (
                    <option key={d}>{d}</option>
                  ))}
              </select>
            </label>
            {catalog.latest && targetDate < catalog.latest && (
              <button onClick={() => change({ observe: catalog.latest! })}>延长至最新</button>
            )}
            <label>
              <input
                type="checkbox"
                checked={!!options.matureOnly}
                onChange={(e) => change({ matureOnly: e.target.checked })}
              />{' '}
              仅看到期区间
            </label>
          </div>
          <div className="ps-horizons" role="group" aria-label="观察期（交易日，可多选）">
            <span>观察期</span>
            {periods.map((h) => (
              <button
                key={h}
                aria-label={h + ' 日'}
                aria-pressed={terms.includes(h)}
                disabled={terms.length === 1 && terms.includes(h)}
                onClick={() => {
                  const next = terms.includes(h)
                    ? terms.filter((n) => n !== h)
                    : [...terms, h].sort((a, b) => a - b)
                  setTerms(next)
                  rememberDisplay({ horizons: next })
                }}
              >
                {h}
              </button>
            ))}
            <span>日</span>
          </div>
        </div>
        {problem && <p role="alert">{problem}</p>}
        {updating && !error && (
          <p role="status">
            正在更新统计，以下保留上次结果。{progress}{' '}
            <button onClick={() => cancel.current()}>取消统计</button>
          </p>
        )}
      </div>
      {error ? (
        <p role="alert">
          {error} <button onClick={retry}>重新查询</button>
          {adjust && <button onClick={() => change({ adjust: undefined })}>恢复原值</button>}
        </p>
      ) : !report ? (
        <p role="status">
          {progress || '正在核对逐日判定与后续行情…'}{' '}
          <button onClick={() => cancel.current()}>取消统计</button>
        </p>
      ) : (
        <fieldset className="ps-result" disabled={updating} aria-busy={updating}>
          <Basis hub={hub} report={report} change={change} />
          {view === 'ranking' ? (
            <RankingPanel report={report} open={open} change={change} />
          ) : view === 'conditions' ? (
            <>
              {(slice === 'unknown' || slice === 'insufficient') && (
                <section className="ps-section">
                  <h3>{report.trial ? '基准 · 判定覆盖' : '判定覆盖'}</h3>
                  <CoverageGaps report={report} open={open} slice={slice} />
                </section>
              )}
              <ConditionPanel hub={hub} report={report} open={open} change={change} />
              <Grouping hub={hub} report={report} open={open} change={change} />
            </>
          ) : (
            <>
              <Indicators report={report} open={open} hub={hub} />
              <PeriodTrend report={report} open={open} options={options} change={change} />
              <Outcomes report={report} open={open} />
              <Grouping hub={hub} report={report} open={open} change={change} />
              <Follow report={report} open={open} options={options} change={change} />
              <Coverage report={report} open={open} rule={plan.id} slice={slice} />
            </>
          )}
          {selection?.cursor === report.cursor && (
            <PerformanceSamples
              hub={hub}
              report={report}
              selection={selection}
              close={() => select(undefined)}
              retry={() => {
                select(undefined)
                retry()
              }}
              narrow={narrow}
              onChanged={onChanged}
            />
          )}
        </fieldset>
      )}
    </div>
  )
}

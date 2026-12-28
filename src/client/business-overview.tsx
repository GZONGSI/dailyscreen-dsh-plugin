import * as React from 'react'
import {
  STATS_STATE_KEYS,
  STATS_STATE_LABELS,
  type BusinessStatsView,
  type StatsImportMetric,
  type StatsObservationKind,
  type StatsPeriod,
  type StatsRange,
  type StatsStateKey,
} from '../contracts/statistics.ts'
import { BarChart, PieChart } from './stats-charts.tsx'
import type { StatsPalette } from './stats-options.ts'
import type { Catalog } from './hub-model.ts'
import { HubIcon } from './hub-icons.tsx'
import { tradingPeriod } from './business-period.ts'

export type OpenPeriod = (planId: string, start: string, end: string, notice: string) => void

export function SamePeriod({
  catalog,
  range,
  open,
  plan,
  setPlan,
}: {
  catalog: Catalog
  range: StatsRange
  open: OpenPeriod
  plan: string
  setPlan: (id: string) => void
}) {
  const { start, end, message } = tradingPeriod(range, catalog)
  const id = catalog.plans.find((p) => p.id === plan)?.id ?? catalog.plans[0]?.id
  return (
    <div className="ds-monitor-toolbar bs-period">
      <select value={id ?? ''} aria-label="同期方案" onChange={(e) => setPlan(e.target.value)}>
        {catalog.plans.map((p) => (
          <option value={p.id} key={p.id}>
            {p.name}
            {p.enabled ? '' : '（暂停）'}
          </option>
        ))}
      </select>
      <button
        className="ds-monitor-tab"
        disabled={!start || !end || !id}
        onClick={() =>
          id &&
          start &&
          end &&
          open(
            id,
            start,
            end,
            '业务统计 ' + range.start + ' 至 ' + range.end + ' · ' + message + '。仅沿用日期。',
          )
        }
      >
        查看同期方案<HubIcon name="arrow" size={14} />
      </button>
      <small data-available={!!start && !!end}>{message}</small>
    </div>
  )
}

type Props = {
  view: BusinessStatsView
  palette: StatsPalette
  selected: string
  choose: (p: StatsPeriod) => void
  imports: (metric: StatsImportMetric, period?: StatsPeriod) => void
  actions: (action?: string, period?: StatsPeriod) => void
  backlog: (period: StatsPeriod) => void
  states: (state: StatsStateKey, day: string) => void
  classified: (kind: 'securities', period?: StatsPeriod) => void
  observations: (kind: StatsObservationKind, period?: StatsPeriod) => void
  members: (period?: StatsPeriod) => void
}

export function BusinessOverview({
  view,
  palette,
  selected,
  choose,
  imports,
  actions,
  backlog,
  states,
  classified,
  observations,
  members,
}: Props) {
  const { periods, classification: c, observation: o, import: i } = view
  const latest = c.totals.states
  const slices = STATS_STATE_KEYS.map((key) => ({
    key,
    label: STATS_STATE_LABELS[key],
    value: latest?.[key] ?? 0,
  })).filter((r) => r.value > 0)
  const series = [
    {
      key: 'selections',
      label: '导入证券日',
      values: i.series.map((b) => b.selections),
      open: (p: StatsPeriod) => imports('selections', p),
    },
    {
      key: 'actions',
      label: '归类动作',
      values: c.series.map((b) => b.actions),
      open: (p: StatsPeriod) => actions(undefined, p),
    },
    {
      key: 'joins',
      label: '加入',
      values: o.series.map((b) => b.joins),
      open: (p: StatsPeriod) => observations('joins', p),
    },
    {
      key: 'leaves',
      label: '移出',
      values: o.series.map((b) => b.leaves),
      open: (p: StatsPeriod) => observations('leaves', p),
    },
  ]
  const card = (label: string, value: number | null, action: () => void, hint: string) => (
    <button disabled={value == null} onClick={action}>
      <span>{label}</span>
      <b>{value ?? '—'}</b>
      <small>{hint}</small>
    </button>
  )
  const num = (value: number | null, action: () => void) =>
    value == null ? (
      <span>—</span>
    ) : (
      <button className="ds-monitor-security-name" onClick={action}>
        {value}
      </button>
    )
  return (
    <div className="ds-monitor-flow bs-overview">
      <div className="bs-kpis">
        {card('发布批次', i.totals.batches, () => imports('batches'), i.totals.duplicateRows + ' 条重复行')}
        {card(
          '区间导入证券',
          i.totals.securities,
          () => imports('securities'),
          i.totals.selections + ' 个证券日',
        )}
        {card('归类动作', c.totals.actions, () => actions(), '涉及 ' + c.totals.securities + ' 只证券')}
        {card(
          '期末待归类',
          latest ? latest.pending + latest.later : null,
          () => backlog(periods.at(-1)!),
          '待决定与稍后处理',
        )}
        {card(
          '期末观察证券',
          o.totals.endSecurities,
          () => members(),
          '范围净变化 ' + (o.totals.netSecurities ?? '—'),
        )}
      </div>
      <div className="bs-visuals">
        <section>
          <h3>各期业务活动</h3>
          <BarChart
            groups={periods.map((p) => ({ key: p.key, label: p.label }))}
            series={series}
            ariaLabel="各期业务活动"
            height={212}
            palette={palette}
            onSelectIndex={(n, s) => series[s ?? 0]?.open(periods[n]!)}
          />
        </section>
        <section>
          <h3>
            期末归类分布 <small>{view.range.end}</small>
          </h3>
          {!latest ? (
            <p>这一天的归类状态未知，请查看覆盖起点。</p>
          ) : !slices.length ? (
            <p>期末没有候选。</p>
          ) : (
            <PieChart
              slices={slices}
              ariaLabel="业务概览期末分布"
              height={212}
              palette={palette}
              onSelect={(key) => states(key as StatsStateKey, view.range.end)}
            />
          )}
        </section>
      </div>
      <section>
        <h3>分期记录</h3>
        <small>点日期选择同期方案区间，点数字查看构成。加入、移出按关系计，期末观察按证券去重。</small>
        <div className="bs-table">
          <table aria-label="业务分期记录">
            <thead>
              <tr>
                <th>实际日期</th>
                <th>批次</th>
                <th>证券日</th>
                <th>导入证券</th>
                <th>重复行</th>
                <th>归类动作</th>
                <th>涉及证券</th>
                <th>期末待归类</th>
                <th>加入</th>
                <th>移出</th>
                <th>跨组移动</th>
                <th>关系净变化</th>
                <th>范围净变化</th>
                <th>期末观察</th>
              </tr>
            </thead>
            <tbody>
              {periods.map((p, n) => {
                const a = i.series[n]!,
                  b = c.series[n]!,
                  d = o.series[n]!
                return (
                  <tr key={p.key} data-current={p.key === selected}>
                    <th>
                      <button
                        className="ds-monitor-security-name"
                        aria-pressed={p.key === selected}
                        onClick={() => choose(p)}
                      >
                        {p.start}
                        {p.start !== p.end ? ' 至 ' + p.end : ''}
                      </button>
                    </th>
                    <td>{num(a.batches, () => imports('batches', p))}</td>
                    <td>{num(a.selections, () => imports('selections', p))}</td>
                    <td>{num(a.securities, () => imports('securities', p))}</td>
                    <td>{num(a.duplicateRows, () => imports('duplicates', p))}</td>
                    <td>{num(b.actions, () => actions(undefined, p))}</td>
                    <td>{num(b.securities, () => classified('securities', p))}</td>
                    <td>{num(b.states ? b.states.pending + b.states.later : null, () => backlog(p))}</td>
                    <td>{num(d.joins, () => observations('joins', p))}</td>
                    <td>{num(d.leaves, () => observations('leaves', p))}</td>
                    <td>{num(d.movedSecurities, () => observations('moved', p))}</td>
                    <td>{d.net ?? '—'}</td>
                    <td>{d.netSecurities ?? '—'}</td>
                    <td>{num(d.endSecurities, () => members(p))}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        {o.groupsSeriesOmitted && <p>分期较多，已省略逐期分组明细。可缩短日期范围查看。</p>}
        <small>区间去重证券数按整个区间计算，不能将各期去重数相加。“—”表示缺少该期依据。</small>
      </section>
    </div>
  )
}

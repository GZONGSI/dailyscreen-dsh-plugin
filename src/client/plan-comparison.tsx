import * as React from 'react'
import { query, type Hub } from './hub-model.ts'
import { fmt } from './daily-model.ts'
import { messageOf } from './error.ts'

type Sample = {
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
type Part = {
  id: string
  name: string
  versions: number[]
  selected: Sample[]
  missed: Sample[]
  matched: number
  changed: number
  unknown: number
  outside: number
  overlap: number
  eligible: number
  covered: number
  securities: number
  performance: { count: number; median: number; mean: number; excluded: Record<string, number> }
}
type Comparison = {
  start: string
  targetDate: string
  mode: string
  capacity: number
  horizon: number
  gain: number
  subjectDays: number
  available: number
  targetHits: number
  readings: number
  repeated: number
  securities: number
  plans: Part[]
  missing: { date: string; plans: string[] }[]
  excluded: Record<string, number>
}
const reasons = (counts: Record<string, number>) =>
  Object.entries(counts)
    .map(([k, n]) => k + ' ' + n)
    .join(' · ')

export function PlanComparison({ hub, start }: { hub: Hub; start: string }) {
  const { route, catalog, date } = hub
  const filter = route.filter ?? {}
  const options = {
    start,
    targetDate: date,
    planIds: filter.ids === undefined ? [hub.plan.id] : filter.ids.split(',').filter(Boolean),
    capacity: Number(filter.capacity ?? 10),
    gain: Number(filter.gain ?? 5),
    horizon: Number(filter.horizon ?? 5),
    list: filter.list ?? 'changed',
    mode: filter.mode ?? 'actual',
  }
  const [report, setReport] = React.useState<Comparison>()
  const [error, setError] = React.useState('')
  const key = route.tab === 'compared' ? JSON.stringify(options) : ''
  React.useEffect(() => {
    setError('')
    setReport(undefined)
    if (!key) return
    let live = true
    query<Comparison>('compare', JSON.parse(key))
      .then((r) => {
        if (live) setReport(r)
      })
      .catch((e) => {
        if (live) setError(messageOf(e))
      })
    return () => {
      live = false
    }
  }, [key, hub.refresh])
  function edit(fields: Record<string, string>) {
    hub.replace({ ...route, filter: { ...filter, ...fields }, tab: 'compare', selectedId: undefined, page: 0 })
  }
  function show(id: string, list: 'selected' | 'missed') {
    hub.replace({ ...route, selectedId: id, order: list, page: 0 })
  }
  const chosen = report?.plans.find((p) => p.id === route.selectedId)
  const missed = route.order === 'missed'
  const samples = chosen?.[missed ? 'missed' : 'selected'] ?? []
  const page = route.page ?? 0
  const active = ['compare', 'compared'].includes(route.tab ?? '')
  return (
    <div className="ih ih-board-head">
      <div className="ih-head">
        <h2>方案表现</h2>
        <button
          aria-expanded={active}
          onClick={() => hub.replace({ ...route, tab: active ? undefined : 'compare' })}
        >
          {active ? '收起比较' : '按每日名额比较方案'}
        </button>
      </div>
      {active && (
        <section className="ih-card" aria-label="跨方案比较">
          <div className="ih-actions">
            {catalog.plans.map((p) => (
              <label key={p.id}>
                <input
                  type="checkbox"
                  checked={options.planIds.includes(p.id)}
                  onChange={(e) =>
                    edit({
                      ids: (e.target.checked
                        ? [...options.planIds, p.id]
                        : options.planIds.filter((i) => i !== p.id)
                      ).join(','),
                    })
                  }
                />
                {p.name}
                {!p.enabled ? '（暂停）' : ''}
              </label>
            ))}
          </div>
          <div className="ih-fields">
            <label>
              比较依据
              <select value={options.mode} onChange={(e) => edit({ mode: e.target.value })}>
                <option value="actual">历史实际</option>
                <option value="replay">各方案现行版本统一回算</option>
              </select>
            </label>
            <label>
              每日名单
              <select value={options.list} onChange={(e) => edit({ list: e.target.value })}>
                <option value="changed">当日信号</option>
                <option value="matched">全部符合</option>
              </select>
            </label>
            <label>
              每天前 N 只
              <input
                type="number"
                min={1}
                value={filter.capacity ?? 10}
                onChange={(e) => edit({ capacity: e.target.value })}
              />
            </label>
            <label>
              后续交易日数
              <input
                type="number"
                min={1}
                value={filter.horizon ?? 5}
                onChange={(e) => edit({ horizon: e.target.value })}
              />
            </label>
            <label>
              期末涨幅至少（%）
              <input
                type="number"
                step="any"
                value={filter.gain ?? 5}
                onChange={(e) => edit({ gain: e.target.value })}
              />
            </label>
          </div>
          <p>
            {start} 至 {date}，每天在共同可判定的范围内按规则默认顺序取前 N
            只。期末复权收盘涨幅达到门槛且没被选中的证券日算作漏选。下方单方案筛选不参与比较。
          </p>
          <div className="ih-actions">
            <button
              className="ih-primary"
              disabled={options.planIds.length < 2 || (!!key && !error && !report) || filter.gain === ''}
              onClick={() => (key ? hub.reload() : hub.replace({ ...route, tab: 'compared' }))}
            >
              {!key ? '比较所选方案' : error ? '重试' : report ? '重新比较' : '计算中…'}
            </button>
            {options.planIds.length < 2 && <small>至少选择两个方案</small>}
          </div>
          {error && <p role="alert">{error}</p>}
          {report && (
            <>
              <div className="ih-summary">
                <b>
                  {report.mode === 'actual' ? '原发布' : '统一回算'} · 合计阅读 {report.readings} 个证券日，涉及{' '}
                  {report.securities} 只，重复占用 {report.repeated} 个名额
                </b>
                <p>
                  共同可判定 {report.subjectDays} 个证券日 · 完整后续 {report.available} · 达到门槛{' '}
                  {report.targetHits}　{reasons(report.excluded)}
                </p>
                {!!report.missing.length && (
                  <details>
                    <summary>{report.missing.length} 日未全部发布，已排除</summary>
                    {report.missing.map((m) => (
                      <p key={m.date}>
                        {m.date} · {m.plans.map((id) => catalog.plans.find((p) => p.id === id)?.name).join('、')}
                      </p>
                    ))}
                  </details>
                )}
              </div>
              <div className="ih-list">
                {report.plans.map((p) => (
                  <div className="ih-line" key={p.id}>
                    <div>
                      <h3>
                        {p.name}　<small>{p.versions.map((v) => 'v' + v).join(' / ') || '无发布'}</small>
                      </h3>
                      <p>
                        符合 {p.matched} · 信号 {p.changed} · 共同范围外 {p.outside}（含未知 {p.unknown}）
                      </p>
                      <p>
                        名额内 {p.selected.length}/{p.eligible} 个证券日 · {p.securities} 只 · 与其他方案重叠{' '}
                        {p.overlap} · 覆盖达标 {p.covered}/{report.targetHits}
                      </p>
                      <p>
                        有效 {p.performance.count} · 平均 {fmt(p.performance.mean, '% ', true)} · 中位{' '}
                        {fmt(p.performance.median, '%', true)}　{reasons(p.performance.excluded)}
                      </p>
                    </div>
                    <div className="ih-actions">
                      <button
                        disabled={!p.selected.length}
                        aria-pressed={chosen === p && !missed}
                        onClick={() => show(p.id, 'selected')}
                      >
                        已选 {p.selected.length}
                      </button>
                      <button
                        disabled={!p.missed.length}
                        aria-pressed={chosen === p && missed}
                        onClick={() => show(p.id, 'missed')}
                      >
                        漏选 {p.missed.length}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
              {chosen && (
                <div className="ih-stack">
                  <h3>
                    {chosen.name} · {missed ? '漏选依据' : '已选样本'} · {samples.length} 个证券日
                  </h3>
                  {samples.slice(page * 20, page * 20 + 20).map((s) => (
                    <button
                      className="db-sample"
                      key={s.date + s.securityId}
                      onClick={() =>
                        hub.go(
                          {
                            section: 'board',
                            planId: chosen.id,
                            securityId: s.securityId,
                            slice: 'scope',
                            ...(s.evaluationId ? { evaluationId: s.evaluationId } : { version: s.version }),
                          },
                          s.date,
                        )
                      }
                    >
                      {s.date} · {s.name} {s.securityId} · v{s.version} · {s.reason ?? '第 ' + s.rank + ' 名'}　
                      {s.excluded
                        ? s.excluded + ' ' + (s.gapDate ?? '')
                        : '至 ' +
                          s.endDate +
                          ' · ' +
                          s.startPrice +
                          ' → ' +
                          s.endPrice +
                          ' · ' +
                          fmt(s.returnPct, '%', true)}
                    </button>
                  ))}
                  {samples.length > 20 && (
                    <div className="ih-actions">
                      <button disabled={!page} onClick={() => hub.replace({ ...route, page: page - 1 })}>
                        上一页
                      </button>
                      {page + 1}/{Math.ceil(samples.length / 20)}
                      <button
                        disabled={(page + 1) * 20 >= samples.length}
                        onClick={() => hub.replace({ ...route, page: page + 1 })}
                      >
                        下一页
                      </button>
                    </div>
                  )}
                </div>
              )}
              <h3>单方案统计 · {hub.plan.name}</h3>
            </>
          )}
        </section>
      )}
    </div>
  )
}

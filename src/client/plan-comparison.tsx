import * as React from 'react'
import { query, type Hub } from './hub-model.ts'
import { fmt } from './daily-model.ts'
import { messageOf } from './error.ts'
import { HubIcon } from './hub-icons.tsx'
import { PageControls } from './hub-list.tsx'
import { readStatistics } from './statistics-reader.ts'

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
type SampleRange = { offset: number; length: number }
type Part = {
  id: string
  name: string
  versions: number[]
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
type Comparison = {
  cursor: string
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

const perPage = 20

function Samples({ hub, plan, missed, cursor }: { hub: Hub; plan: Part; missed: boolean; cursor: string }) {
  const { route } = hub
  const { length, offset } = missed ? plan.missed : plan.selected
  const page = Math.max(0, Math.min(route.page ?? 0, Math.ceil(length / perPage) - 1))
  const first = page * perPage
  const [rows, setRows] = React.useState<Sample[]>()
  const [error, setError] = React.useState('')
  const [retry, again] = React.useReducer((v: number) => v + 1, 0)
  const ref = React.useRef<HTMLElement>(null)
  React.useEffect(() => {
    let live = true
    setRows(undefined)
    setError('')
    const indices = Array.from({ length: Math.min(perPage, length - first) }, (_, i) => offset + first + i)
    query<{ rows: Sample[] }>('compare', { cursor, indices })
      .then(({ rows }) => {
        if (live) setRows(rows)
      })
      .catch((e) => {
        if (live) setError(messageOf(e))
      })
    return () => {
      live = false
    }
  }, [cursor, first, offset, length, retry])
  React.useLayoutEffect(() => {
    if (rows) ref.current?.scrollIntoView({ block: 'start' })
  }, [rows])
  return (
    <section
      className="ih-list ih-comparison-samples"
      ref={ref}
      aria-label={missed ? '漏选依据' : '已选样本'}
    >
      <div className="ih-head">
        <h3>
          {plan.name} · {missed ? '漏选依据' : '已选样本'} <small>{length} 个证券日</small>
        </h3>
        <button
          onClick={() => hub.replace({ ...route, selectedId: undefined, page: 0 })}
          aria-label="收起样本"
          aria-description="收起样本"
        >
          <HubIcon name="close" />
        </button>
      </div>
      {error ? (
        <p role="alert">
          {error}{' '}
          {error.includes('已释放') ? (
            <button onClick={hub.reload}>重新比较</button>
          ) : (
            <button onClick={again}>重新读取</button>
          )}
        </p>
      ) : (
        !rows && <p role="status">正在读取样本…</p>
      )}
      {rows?.map((s) => (
        <button
          key={s.date + s.securityId}
          className="ih-comparison-sample"
          onClick={() =>
            hub.go(
              {
                section: 'board',
                planId: plan.id,
                securityId: s.securityId,
                slice: 'scope',
                ...(s.evaluationId ? { evaluationId: s.evaluationId } : { version: s.version }),
              },
              s.date,
            )
          }
        >
          <span>
            <b>{s.name}</b> <small>{s.securityId}</small>
          </span>
          <span>
            {s.date} <small>v{s.version}</small>
          </span>
          <span>{s.reason ?? '第 ' + s.rank + ' 名'}</span>
          {s.excluded ? (
            <small>
              {s.excluded} {s.gapDate}
            </small>
          ) : (
            <span>
              <small>
                至 {s.endDate} · {s.startPrice} → {s.endPrice}
              </small>{' '}
              <b>{fmt(s.returnPct, '%', true)}</b>
            </span>
          )}
          <HubIcon name="next" size={14} />
        </button>
      ))}
      <PageControls
        index={page}
        total={length}
        pageSize={perPage}
        unit="个证券日"
        go={(page) => hub.replace({ ...route, page })}
      />
    </section>
  )
}

// 只保留当前比较及其下钻期间的快照，回到同一页无需重新遍历行情。
export function useComparisonSnapshot(keep: boolean, refresh = 0) {
  const [saved, save] = React.useState<{ key: string; refresh: number; report: Comparison }>()
  const data = keep && saved?.refresh === refresh ? saved : undefined
  React.useEffect(() => {
    if (saved && !data) save(undefined)
  }, [saved, data])
  React.useEffect(() => {
    if (saved)
      return () => {
        void query('compare', { cursor: saved.report.cursor, cancel: true }).catch(() => {})
      }
  }, [saved])
  return { data, save }
}

export function PlanComparison({
  hub,
  start,
  snapshot,
}: {
  hub: Hub
  start: string
  snapshot: ReturnType<typeof useComparisonSnapshot>
}) {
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
  const [progress, setProgress] = React.useState('')
  const [error, setError] = React.useState('')
  const active = ['compare', 'compared'].includes(route.tab ?? '')
  const key = route.tab === 'compared' ? JSON.stringify(options) : ''
  const report = key === snapshot.data?.key ? snapshot.data.report : undefined
  React.useEffect(() => {
    setError('')
    setProgress('')
    if (!key || report) return
    let live = true
    void readStatistics<Comparison>(
      (params) => query('compare', params),
      JSON.parse(key),
      () => live,
      setProgress,
      (result) => {
        snapshot.save({ key, refresh: hub.refresh, report: result })
      },
    ).catch((e) => {
      if (live) setError(messageOf(e))
    })
    return () => {
      live = false
    }
  }, [key, hub.refresh, report])
  function edit(fields: Record<string, string>) {
    hub.replace({
      ...route,
      filter: { ...filter, ...fields },
      tab: 'compare',
      selectedId: undefined,
      page: 0,
    })
  }
  function show(id: string, list: 'selected' | 'missed') {
    hub.replace({ ...route, selectedId: id, order: list, page: 0 })
  }
  const chosen = report?.plans.find((p) => p.id === route.selectedId)
  const missed = route.order === 'missed'
  const busy = !!key && !error && !report
  const hint =
    options.planIds.length < 2
      ? '至少选择两个方案'
      : [options.horizon, options.capacity].some((n) => !Number.isInteger(n) || n < 1)
        ? '名额和天数须为正整数'
        : filter.gain === '' || !Number.isFinite(options.gain)
          ? '请输入涨幅门槛'
          : ''
  return (
    <div className="ih ih-board-head ih-compare">
      <div className="ih-head">
        <h2>{active ? '方案比较' : '方案表现'}</h2>
        <button
          aria-expanded={active}
          onClick={() => hub.replace({ ...route, tab: active ? undefined : 'compare' })}
        >
          <HubIcon name={active ? 'prev' : 'business'} size={15} />
          {active ? '返回单方案统计' : '按每日名额比较方案'}
        </button>
      </div>
      {active && (
        <>
          <section className="ih-list ih-comparison-options" aria-label="跨方案比较">
            <div className="ih-actions ih-comparison-plans">
              {catalog.plans.map((p) => (
                <label key={p.id}>
                  <input
                    type="checkbox"
                    value={p.id}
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
                <select
                  aria-label="比较依据"
                  value={options.mode}
                  onChange={(e) => edit({ mode: e.target.value })}
                >
                  <option value="actual">历史实际</option>
                  <option value="replay">各方案现行版本统一回算</option>
                </select>
              </label>
              <label>
                每日名单
                <select
                  aria-label="每日名单"
                  value={options.list}
                  onChange={(e) => edit({ list: e.target.value })}
                >
                  <option value="changed">当日信号</option>
                  <option value="matched">全部符合</option>
                </select>
              </label>
              <label>
                每天前 N 只
                <input
                  type="number"
                  min={1}
                  aria-label="每天前 N 只"
                  value={filter.capacity ?? 10}
                  onChange={(e) => edit({ capacity: e.target.value })}
                />
              </label>
              <label>
                后续交易日数
                <input
                  type="number"
                  min={1}
                  aria-label="后续交易日数"
                  value={filter.horizon ?? 5}
                  onChange={(e) => edit({ horizon: e.target.value })}
                />
              </label>
              <label>
                期末涨幅至少（%）
                <input
                  type="number"
                  step="any"
                  aria-label="期末涨幅至少（%）"
                  value={filter.gain ?? 5}
                  onChange={(e) => edit({ gain: e.target.value })}
                />
              </label>
            </div>
            <div className="ih-head">
              <p>
                {start} 至 {date} · 仅比较共同可判定的证券，每天按各方案默认排序取前 {options.capacity || 'N'}{' '}
                只。
                <br />
                期末复权涨幅达到门槛且未入选的证券日计为漏选。
              </p>
              <div className="ih-actions">
                {hint && <small>{hint}</small>}
                {busy && (
                  <>
                    <small role="status">{progress || '正在核对共同范围…'}</small>
                    <button onClick={() => edit({})}>取消比较</button>
                  </>
                )}
                <button
                  className="ih-primary"
                  disabled={!!hint || busy}
                  onClick={() => (key ? hub.reload() : hub.replace({ ...route, tab: 'compared' }))}
                >
                  {!key ? '比较所选方案' : error ? '重试' : report ? '重新比较' : '计算中…'}
                </button>
              </div>
            </div>
            {error && <p role="alert">{error}</p>}
          </section>
          {report && (
            <>
              <section className="ih-list ih-comparison-result">
                <div className="ih-comparison-summary">
                  <h3>
                    {report.mode === 'actual' ? '原发布' : '统一回算'} · 合计阅读 {report.readings}{' '}
                    个证券日，涉及 {report.securities} 只，重复占用 {report.repeated} 个名额
                  </h3>
                  <p>
                    共同可判定 {report.subjectDays} 个证券日 · 完整后续 {report.available} · 达到门槛{' '}
                    {report.targetHits}　{reasons(report.excluded)}
                  </p>
                  {!!report.missing.length && (
                    <details>
                      <summary>{report.missing.length} 日未全部发布，已排除</summary>
                      {report.missing.map((m) => (
                        <p key={m.date}>
                          {m.date} ·{' '}
                          {m.plans.map((id) => catalog.plans.find((p) => p.id === id)?.name).join('、')}
                        </p>
                      ))}
                    </details>
                  )}
                </div>
                {report.plans.map((p) => (
                  <article key={p.id} className="ih-comparison-row" data-current={chosen === p}>
                    <div>
                      <h3>
                        {p.name} <small>{p.versions.map((v) => 'v' + v).join(' / ') || '无发布'}</small>
                      </h3>
                      <small>
                        {p.securities} 只 · 重叠 {p.overlap} 个证券日
                      </small>
                    </div>
                    <dl>
                      <div>
                        <dt>名额内 / 可选</dt>
                        <dd>
                          {p.selected.length} <small>/ {p.eligible}</small>
                        </dd>
                      </div>
                      <div>
                        <dt>覆盖达标</dt>
                        <dd>
                          {report.targetHits ? (
                            <>
                              {p.covered} <small>/ {report.targetHits}</small>
                            </>
                          ) : (
                            '—'
                          )}
                        </dd>
                      </div>
                      <div>
                        <dt>平均涨幅</dt>
                        <dd>{fmt(p.performance.mean, '%', true)}</dd>
                      </div>
                      <div>
                        <dt>中位涨幅</dt>
                        <dd>{fmt(p.performance.median, '%', true)}</dd>
                      </div>
                    </dl>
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
                    <p>
                      符合 {p.matched} · 信号 {p.changed} · 共同范围外 {p.outside}（含未知 {p.unknown}） ·
                      有效 {p.performance.count}　{reasons(p.performance.excluded)}
                    </p>
                  </article>
                ))}
              </section>
              {chosen && <Samples hub={hub} plan={chosen} missed={missed} cursor={report.cursor} />}
            </>
          )}
        </>
      )}
    </div>
  )
}

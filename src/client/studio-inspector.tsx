import * as React from 'react'
import { HubIcon } from './hub-icons.tsx'
import { HubSearch, SampleList } from './hub-list.tsx'
import { Sparkline, useTrends } from './hub-trend.tsx'
import { useResultPage } from './hub-page.ts'
import { messageOf } from './error.ts'
import { query, type Hub, type Params } from './hub-model.ts'
import { Differences, ParameterFields } from './hub-fields.tsx'
import { MetricGroups, MetricInputs } from './studio-library.tsx'
import { describeExpr } from './studio-expression.tsx'
import { showValue, type Metric, type StudyRow, type Trial, type Study, type Value } from './studio-model.ts'

// 单列时两栏可能隔着数屏。只移动本工作区，把焦点交给目标栏。
export function InspectorJump({ children }: { children: React.ReactNode }) {
  return (
    <button
      className="ih-panel-link"
      onClick={(e) => {
        const card = e.currentTarget.closest('.ih-card')
        const next = card?.nextElementSibling ?? card?.previousElementSibling
        if (next instanceof HTMLElement) {
          next.focus({ preventScroll: true })
          next.scrollIntoView({ block: 'start', inline: 'nearest' })
        }
      }}
    >
      {children}
      <HubIcon name="arrow" size={14} />
    </button>
  )
}

export function Evidence({
  value,
  name,
  day,
  formula,
}: {
  value?: Value
  name: string
  day: string
  formula?: string
}) {
  if (!value) return null
  const c = value.comparison
  const operators: Record<string, string> = {
    gt: '>',
    gte: '≥',
    lt: '<',
    lte: '≤',
    eq: '=',
    ne: '≠',
    between: '区间',
  }
  const unit = c?.unit === '*' ? '' : c?.unit
  return (
    <div className="ih-evidence">
      <div>
        <b>{name}</b>
        <small>{formula}</small>
      </div>
      <div>
        <strong title={String(value.value ?? '未知')}>{showValue(value)}</strong>
        {c && (
          <>
            <small>
              实际 {showValue({ value: c.actual, unit: c.unit })} · 判定条件 {operators[c.op] ?? c.op}{' '}
              {c.limits.join(' ～ ')}
              {unit}
            </small>
            {value.value === false && (
              <small>
                {!c.distance
                  ? '恰好相等，未满足严格比较'
                  : '距' +
                    (c.limits.length > 1 ? '最近边界' : '门槛') +
                    ' ' +
                    Number(c.distance.toPrecision(5)) +
                    (unit === '%' ? ' 个百分点' : unit)}
              </small>
            )}
            <details>
              <summary>判定原值</summary>
              <small>
                {String(c.actual)}
                {unit}
              </small>
            </details>
          </>
        )}
        {typeof value.value === 'number' && value.value !== Number(value.value.toFixed(4)) && (
          <details>
            <summary>判定原值</summary>
            <small>
              {String(value.value)}
              {value.unit}
            </small>
          </details>
        )}
        {value.start && (
          <small>
            {value.start}
            {value.end && value.end !== value.start ? ' 至 ' + value.end : ''}
            {value.end === day ? ' · 含当日' : ''}
          </small>
        )}
        {value.eventDate && <small>原事件 {value.eventDate}</small>}
        {value.reason && <small>{value.reason}</small>}
      </div>
    </div>
  )
}
export function ReadingDetails({
  hub,
  study: d,
  row,
  day,
}: {
  hub: Hub
  study: Study
  row: StudyRow
  day: string
}) {
  return (
    <div className="ih-stack">
      {d.kind === 'rule' && (
        <div>
          <b>{row.reason}</b>
          {d.signal && (
            <Evidence
              value={row.signal}
              day={day}
              name="当日信号"
              formula={describeExpr(d.signal, d, hub.catalog)}
            />
          )}
          {d.groups.flatMap((g) =>
            g.conditions.map((c) => (
              <Evidence
                key={c.id}
                value={row.evidence?.[c.id]}
                day={day}
                name={g.name + ' · ' + c.name + (g.paused || c.paused ? '（暂停）' : '')}
                formula={describeExpr(c.expr, d, hub.catalog)}
              />
            )),
          )}
          {d.public.map((r) => (
            <Evidence
              key={r.id}
              day={day}
              name={r.name}
              value={row.outputs?.[r.id]}
              formula={describeExpr(r.expr, d, hub.catalog)}
            />
          ))}
        </div>
      )}
      <div>
        {d.readings.map((r) => (
          <Evidence
            key={r.id}
            day={day}
            value={row.readings?.[r.id]}
            name={r.name}
            formula={describeExpr(r.expr, d, hub.catalog)}
          />
        ))}
      </div>
    </div>
  )
}

export function TrialView({
  hub,
  d,
  trial: t,
  select,
  sid,
}: {
  hub: Hub
  d: Study
  trial: Trial
  select: (s: string, filter?: Record<string, string>) => void
  sid?: string
}) {
  const rule = d.kind === 'rule'
  const saved = hub.route.edit ? undefined : hub.route.filter
  const [filter, setFilter] = React.useState(
    () =>
      saved?.mode ??
      (rule && t.matched && (!sid || t.items.some((r) => r.securityId === sid && r.matched))
        ? 'matched'
        : 'all'),
  )
  const [search, setSearch] = React.useState(saved?.search ?? '')
  const needle = search.trim().toLowerCase()
  const filtered = t.items.filter((r) => {
    if (needle && !(r.name + r.securityId).toLowerCase().includes(needle)) return false
    if (filter === 'matched') return r.matched
    if (filter === 'changed') return r.changed
    if (filter === 'unknown') return r.matched == null
    if (filter === 'all') return true
    return r.public?.[filter]
  })
  const position = filtered.findIndex((r) => r.securityId === sid)
  const index = position >= 0 ? Math.floor(position / 8) : 0
  const visible = filtered.slice(index * 8, index * 8 + 8)
  const details = useResultPage(t.cursor, visible)
  const { items: trends } = useTrends(
    hub,
    visible.map((r) => r.securityId),
    t.targetDate,
  )
  const selected =
    details.items.find((r) => r.securityId === sid) ??
    details.items.find((r) => r.matched) ??
    details.items[0]
  const modes = [
    ['all', '范围', t.subjects],
    ['matched', '符合', t.matched],
    ['changed', '信号', t.changed],
    ['unknown', '未知', t.unknown],
  ] as const
  const field = d.readings.find((r) => r.id === d.display?.sort) ?? d.readings[0]
  function changeMode(mode: string, value = search, id = '') {
    setFilter(mode)
    setSearch(value)
    select(id, { mode, search: value })
  }
  return (
    <aside className="ih-stack ih-trial" aria-label={t.plan ? '原发布结果' : '试算结果'}>
      <header className="ih-head">
        <h3>
          <HubIcon name="chart" />
          {t.plan ? '原发布结果' : '试算结果'}
        </h3>
        <small>
          {t.targetDate || '暂无已收盘行情'} · 至少 {t.minBars} 根
        </small>
      </header>
      {rule && (
        <>
          <div className="ih-figures">
            {modes.map(([id, label, n]) => (
              <button key={id} aria-pressed={filter === id} onClick={() => changeMode(id)}>
                {label}
                <b>{n}</b>
              </button>
            ))}
          </div>
          {d.public.length > 0 && (
            <div className="ih-actions ih-outcomes">
              {d.public.map((o) => (
                <button
                  key={o.id}
                  aria-pressed={filter === o.id}
                  onClick={() => changeMode(filter === o.id ? 'all' : o.id)}
                >
                  {o.name} <b>{t.items.filter((r) => r.public?.[o.id]).length}</b>
                </button>
              ))}
            </div>
          )}
        </>
      )}
      {t.diff && (
        <Differences
          diff={t.diff}
          name={(id) => t.items.find((row) => row.securityId === id)?.name}
          open={(id) => changeMode('all', '', id)}
        />
      )}
      <div className="ih-list ih-watch">
        <div className="ih-watch-tools">
          <div className="ih-filters">
            <HubSearch
              label="查找试算证券"
              placeholder="搜索名称或代码"
              value={search}
              onChange={(value) => changeMode(filter, value)}
            />
            <small>{filtered.length} 只</small>
          </div>
        </div>
        <SampleList
          selected={selected?.securityId}
          label="试算证券"
          index={index}
          total={filtered.length}
          pageSize={8}
          pick={(i) => select(filtered[i]!.securityId)}
        >
          {details.items.map((r) => {
            const trend = trends?.[r.securityId]
            const value = field && r.readings?.[field.id]
            return (
              <button
                className="ih-sample ih-stock-row"
                key={r.securityId}
                aria-pressed={selected === r}
                onClick={() => select(r.securityId)}
              >
                <span className="ih-stock-name">
                  <b>{r.name}</b>
                  <small>{r.securityId}</small>
                </span>
                <span className="ih-row-tags">
                  {rule && (
                    <small className="ih-tag" data-active={!!r.matched}>
                      {r.matched ? '符合' : r.matched == null ? '未知' : '未符合'}
                    </small>
                  )}
                </span>
                <Sparkline trend={trend && trend.digest === r.basis?.digest ? trend : undefined} />
                <span className="ih-main-reading">
                  {value && (
                    <>
                      <b>{showValue(value)}</b>
                      <small>{field?.name}</small>
                    </>
                  )}
                </span>
              </button>
            )
          })}
          {!filtered.length && (
            <div className="ih-no-results">
              <p>此范围没有匹配的证券。</p>
              {(filter !== 'all' || search) && (
                <button onClick={() => changeMode('all', '')}>查看全部</button>
              )}
            </div>
          )}
        </SampleList>
      </div>
      {details.error ? (
        <p role="alert">
          {details.error} <button onClick={hub.reload}>重新读取</button>
        </p>
      ) : details.loading ? (
        <p role="status">正在读取判定依据…</p>
      ) : (
        selected && (
          <section className="ih-trial-proof" key={selected.securityId}>
            <header className="ih-head">
              <h3>
                {selected.name} · {t.plan ? '发布依据' : '试算依据'}
              </h3>
              <button onClick={() => hub.openStock(selected.securityId)}>
                证券详情
                <HubIcon name="open" size={14} />
              </button>
            </header>
            <ReadingDetails hub={hub} study={d} row={selected} day={t.targetDate} />
          </section>
        )
      )}
    </aside>
  )
}

type Profile = {
  cursor?: string
  items?: StudyRow[]
  stock: StudyRow | null
  targetDate: string
  minBars: number
  subjects: number
  securities: Record<string, string>
  references: { id: string; version: number; name: string }[]
  report: { admission?: { samples: number; evidence: string } }
  createdAt?: string
  distribution: Record<
    string,
    {
      unit: string
      min?: number
      max?: number
      median?: number
      count: number
      missing: number
      categories?: Record<string, number>
      bins?: number[]
    }
  >
}
function Distribution({ data, current }: { data: Profile['distribution'][string]; current?: Value }) {
  const { bins, min, max } = data
  if (!bins?.length || min == null || max == null) return null
  const step = (max - min) / bins.length
  const at =
    typeof current?.value === 'number'
      ? step
        ? Math.min(bins.length - 1, Math.floor((current.value - min) / step))
        : 0
      : -1
  const highest = Math.max(...bins, 1)
  const edge = (v: number) => Number(v.toPrecision(5)) + data.unit
  return (
    <div
      className="ih-histogram"
      role="img"
      aria-label={'有效读数分布，' + data.count + ' 只，最高分组 ' + highest + ' 只'}
    >
      {bins.map((count, i) => (
        <div
          key={i}
          data-active={i === at}
          aria-description={
            (step ? edge(min + i * step) + ' 至 ' + edge(min + (i + 1) * step) : edge(min)) +
            ' · ' +
            count +
            ' 只' +
            (i === at ? ' · 选中证券所在区间' : '')
          }
        >
          <span>{count || ''}</span>
          <i style={{ height: (100 * count) / highest + '%' }} />
        </div>
      ))}
    </div>
  )
}

export function MetricDetail({
  hub,
  metric: m,
  derive,
}: {
  hub: Hub
  metric: Metric
  derive: (params: Params) => void
}) {
  const { metricParams: params = m.params, securityId: sid } = hub.route
  const setParams = (next: Params) =>
    hub.replace({ ...hub.route, metricParams: next === m.params ? undefined : next })
  const setSid = (securityId: string) => hub.replace({ ...hub.route, securityId })
  const focusStock = React.useRef(!!sid)
  const selected = React.useRef(sid)
  selected.current = sid
  const [profile, setProfile] = React.useState<Profile>()
  const [error, setError] = React.useState('')
  React.useEffect(() => {
    let ignore = false
    setProfile(undefined)
    setError('')
    const timer = setTimeout(
      () =>
        query<Profile>('metric', {
          id: m.id,
          version: m.version,
          params,
          paged: true,
          securityId: selected.current,
          targetDate: hub.date,
        })
          .then((data) => {
            if (!ignore) setProfile(data)
          })
          .catch((e) => {
            if (!ignore) setError(messageOf(e))
          }),
      params === m.params ? 0 : 160,
    )
    return () => {
      ignore = true
      clearTimeout(timer)
    }
  }, [m.id, m.version, params, hub.date, hub.refresh])
  const id = sid ?? profile?.stock?.securityId
  const fetchId =
    profile?.cursor && id && id !== profile.stock?.securityId && id in profile.securities ? id : undefined
  const extra = useResultPage<StudyRow>(
    profile?.cursor,
    fetchId ? [{ securityId: fetchId, reason: '', matched: null, changed: null }] : [],
  )
  const row = fetchId
    ? extra.items[0]
    : profile?.stock?.securityId === id
      ? profile?.stock
      : profile?.items?.find((r) => r.securityId === id)
  // 公式和个股依据共用本次窗口，原定义仍用于恢复默认。
  const d = React.useMemo(() => {
    if (params === m.params) return m.definition
    const fields = { ...m.definition.params }
    for (const [key, value] of Object.entries(params)) {
      const field = fields[key]
      if (field) fields[key] = { ...field, default: value }
    }
    return { ...m.definition, params: fields }
  }, [m, params])
  return (
    <div className="ih-split ih-metric-view" data-focused={focusStock.current}>
      <section className="ih-card" tabIndex={-1} aria-label="定义与参数">
        <header className="ih-head">
          <h3>
            <HubIcon name="metrics" />
            指标档案 · v{m.version}
          </h3>
          <InspectorJump>查看分布</InspectorJump>
        </header>
        <p>{d.meaning}</p>
        <div>
          {d.readings.map((r) => (
            <div className="ih-evidence" key={r.id}>
              <div>
                <b>
                  {r.name} · {m.units[r.id]}
                </b>
                <small>{describeExpr(r.expr, d, hub.catalog)}</small>
              </div>
            </div>
          ))}
        </div>
        <p>{d.limits}</p>
        {Object.keys(m.params).length > 0 && (
          <>
            <h3>试调参数</h3>
            <ParameterFields rule={m} params={params} change={setParams} />
            <small>
              仅改变本页试算。默认{' '}
              {Object.entries(m.fields)
                .map(([k, f]) => f.label + ' ' + m.params[k] + f.unit)
                .join(' · ')}
            </small>
          </>
        )}
        <div className="ih-actions">
          <button onClick={() => setParams(m.params)}>恢复默认</button>
          <button onClick={() => derive(params)}>以当前值派生</button>
        </div>
        <MetricInputs hub={hub} item={m} params={params} />
        {profile && (
          <>
            <h3>版本引用 · {profile.references.length}</h3>
            <MetricGroups hub={hub} metric={m} />
            <div className="ih-actions">
              {profile.references.map((r) => (
                <button
                  key={r.id + r.version}
                  onClick={() =>
                    hub.go({
                      section: hub.catalog.metrics.some((x) => x.id === r.id) ? 'metrics' : 'rules',
                      detail: r.id,
                      version: r.version,
                      securityId: sid,
                    })
                  }
                >
                  {r.name} v{r.version}
                </button>
              ))}
            </div>
            {profile.report.admission && (
              <small>
                {profile.report.admission.evidence} 有效输出 {profile.report.admission.samples} 项。
              </small>
            )}
          </>
        )}
      </section>
      <aside className="ih-card" tabIndex={-1} aria-label="候选分布">
        <header className="ih-head">
          <h3>
            <HubIcon name="chart" />
            候选分布
          </h3>
          <small>{hub.date}</small>
          <InspectorJump>定义与参数</InspectorJump>
        </header>
        {!profile && <p role={error ? 'alert' : 'status'}>{error || '正在计算读数…'}</p>}
        {profile && (
          <>
            <small>
              范围 {profile.subjects} 只 · 最少 {profile.minBars} 根 · 仅统计有效读数
            </small>
            <label className="ih-metric-stock">
              核对证券{' '}
              <select aria-label="核对证券" value={id ?? ''} onChange={(e) => setSid(e.target.value)}>
                <option value="">仅看分布</option>
                {id && !(id in profile.securities) && <option value={id}>{id} · 不在范围内</option>}
                {Object.entries(profile.securities).map(([k, v]) => (
                  <option value={k} key={k}>
                    {v} · {k}
                  </option>
                ))}
              </select>
            </label>
            {d.readings.map((r) => {
              const dist = profile.distribution[r.id]!
              return (
                <div key={r.id} className="ih-distribution">
                  <div className="ih-head">
                    <b>
                      {r.name} · {dist.unit}
                    </b>
                    <small>
                      有效 {dist.count} · 缺失 {dist.missing}
                    </small>
                  </div>
                  {row?.readings?.[r.id] && (
                    <div className="ih-bin-label">
                      {profile.securities[row.securityId] ?? row.securityId}{' '}
                      <b>{showValue(row.readings[r.id]!)}</b>
                    </div>
                  )}
                  <Distribution data={dist} current={row?.readings?.[r.id]} />
                  {dist.median != null ? (
                    <div className="ih-readings">
                      <span>
                        最低 <b>{Number(dist.min!.toFixed(4))}</b>
                      </span>
                      <span>
                        中位 <b>{Number(dist.median.toFixed(4))}</b>
                      </span>
                      <span>
                        最高 <b>{Number(dist.max!.toFixed(4))}</b>
                      </span>
                    </div>
                  ) : (
                    <p>
                      {Object.entries(dist.categories ?? {})
                        .map(([k, v]) => (k === 'True' ? '是' : k === 'False' ? '否' : k) + ' ' + v)
                        .join(' · ')}
                    </p>
                  )}
                </div>
              )
            })}
            {extra.error ? (
              <p role="alert">
                {extra.error} <button onClick={hub.reload}>重新读取</button>
              </p>
            ) : extra.loading ? (
              <p role="status">正在读取当日依据…</p>
            ) : !id ? null : row ? (
              <ReadingDetails hub={hub} study={d} row={row} day={profile.targetDate} />
            ) : (
              <p>当日候选范围内没有该证券。</p>
            )}
          </>
        )}
      </aside>
    </div>
  )
}

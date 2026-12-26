import * as React from 'react'
import { messageOf } from './error.ts'
import { query, type Hub, type Params } from './hub-model.ts'
import { Differences, ParameterFields } from './hub-fields.tsx'
import { describeExpr } from './studio-expression.tsx'
import { showValue, type Metric, type StudyRow, type Trial, type Study, type Value } from './studio-model.ts'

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
              实际 {showValue({ value: c.actual, unit: c.unit })} · {c.limits.length > 1 ? '区间' : '门槛'}{' '}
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
  select: (s: string) => void
  sid?: string
}) {
  const [filter, setFilter] = React.useState('all')
  const [search, setSearch] = React.useState('')
  const [page, setPage] = React.useState(0)
  const rule = d.kind === 'rule'
  const filtered = t.items.filter((r) => {
    if (search && !(r.name + r.securityId).toLowerCase().includes(search.toLowerCase())) return false
    if (filter === 'matched') return r.matched
    if (filter === 'changed') return r.changed
    if (filter === 'unknown') return r.matched == null
    if (filter === 'all') return true
    return r.public?.[filter]
  })
  const position = filtered.findIndex((r) => r.securityId === sid)
  React.useEffect(() => {
    if (position >= 0) setPage(Math.floor(position / 8))
  }, [position, sid])
  const index = Math.min(page, Math.max(0, Math.ceil(filtered.length / 8) - 1))
  const visible = filtered.slice(index * 8, index * 8 + 8)
  const selected = visible.find((r) => r.securityId === sid) ?? visible.find((r) => r.matched) ?? visible[0]
  const modes = [
    ['all', '范围', t.subjects],
    ['matched', '符合', t.matched],
    ['changed', '信号', t.changed],
    ['unknown', '未知', t.unknown],
  ] as const
  return (
    <aside className="ih-stack">
      <header className="ih-head">
        <h3>{t.plan ? '原发布结果' : '试算结果'}</h3>
        <small>
          {t.targetDate || '暂无已收盘行情'} · 至少 {t.minBars} 根
        </small>
      </header>
      {rule && (
        <>
          <div className="ih-figures">
            {modes.map(([id, label, n]) => (
              <button
                key={id}
                aria-pressed={filter === id}
                onClick={() => {
                  setFilter(id)
                  setPage(0)
                  select('')
                }}
              >
                {label}
                <b>{n}</b>
              </button>
            ))}
          </div>
          {d.public.length > 0 && (
            <div className="ih-actions">
              {d.public.map((o) => (
                <button
                  key={o.id}
                  aria-pressed={filter === o.id}
                  onClick={() => {
                    setFilter(o.id)
                    setPage(0)
                    select('')
                  }}
                >
                  {o.name} {t.items.filter((r) => r.public?.[o.id]).length}
                </button>
              ))}
            </div>
          )}
        </>
      )}
      {t.diff && (
        <Differences
          diff={t.diff}
          open={(id) => {
            setFilter('all')
            setSearch('')
            select(id)
          }}
        />
      )}
      <div>
        <div className="ih-head">
          <input
            type="search"
            aria-label="查找试算证券"
            placeholder="按证券名称或代码查找"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value)
              setPage(0)
              select('')
            }}
          />
          <small>{filtered.length} 只</small>
        </div>
        {visible.map((r) => (
          <button
            className="ih-sample"
            key={r.securityId}
            aria-pressed={selected?.securityId === r.securityId}
            onClick={() => select(r.securityId)}
          >
            <span>
              {r.name} <small>{r.securityId}</small>
            </span>
            <span>
              {rule
                ? r.matched
                  ? '符合'
                  : r.matched == null
                    ? '未知'
                    : '未符合'
                : showValue(r.readings?.[d.readings[0]?.id ?? ''])}
            </span>
          </button>
        ))}
        {!filtered.length && <p>此范围没有匹配的证券。</p>}
        {filtered.length > 8 && (
          <div className="ih-actions">
            <button disabled={!index} onClick={() => setPage(index - 1)}>
              上一页
            </button>
            <small>
              {index + 1} / {Math.ceil(filtered.length / 8)}
            </small>
            <button disabled={index * 8 + 8 >= filtered.length} onClick={() => setPage(index + 1)}>
              下一页
            </button>
          </div>
        )}
      </div>
      {selected && (
        <>
          <header className="ih-head">
            <h3>
              {selected.name} · {t.plan ? '发布依据' : '试算依据'}
            </h3>
            <button onClick={() => hub.openStock(selected.securityId)}>证券详情</button>
          </header>
          <ReadingDetails hub={hub} study={d} row={selected} day={t.targetDate} />
        </>
      )}
    </aside>
  )
}

type Profile = {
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
    }
  >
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
  const [params, setParams] = React.useState(m.params)
  const [sid, setSid] = React.useState(hub.route.securityId)
  const [profile, setProfile] = React.useState<Profile>()
  const [error, setError] = React.useState('')
  React.useEffect(() => {
    let ignore = false
    setProfile(undefined)
    setError('')
    const timer = setTimeout(
      () =>
        query<Profile>('metric', { id: m.id, version: m.version, params, securityId: sid, targetDate: hub.date })
          .then((data) => {
            if (!ignore) setProfile(data)
          })
          .catch((e) => {
            if (!ignore) setError(messageOf(e))
          }),
      180,
    )
    return () => {
      ignore = true
      clearTimeout(timer)
    }
  }, [m.id, m.version, params, hub.date, sid, hub.refresh])
  const d = m.definition
  return (
    <div className="ih-split">
      <section className="ih-card">
        <h3>指标档案 · v{m.version}</h3>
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
        {profile && (
          <>
            <h3>版本引用 · {profile.references.length}</h3>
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
      <aside className="ih-card">
        <h3>{hub.date} · 候选分布</h3>
        {!profile && <p role={error ? 'alert' : 'status'}>{error || '正在计算读数…'}</p>}
        {profile && (
          <>
            <small>
              范围 {profile.subjects} 只 · 最少 {profile.minBars} 根 · 仅统计有效读数
            </small>
            {d.readings.map((r) => {
              const dist = profile.distribution[r.id]!
              return (
                <div key={r.id} className="ih-stack">
                  <div className="ih-head">
                    <b>
                      {r.name} · {dist.unit}
                    </b>
                    <small>
                      有效 {dist.count} · 缺失 {dist.missing}
                    </small>
                  </div>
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
            <label>
              核对证券{' '}
              <select value={sid ?? profile.stock?.securityId ?? ''} onChange={(e) => setSid(e.target.value)}>
                <option value="">选择证券</option>
                {Object.entries(profile.securities).map(([k, v]) => (
                  <option value={k} key={k}>
                    {v} · {k}
                  </option>
                ))}
              </select>
            </label>
            {profile.stock ? (
              <ReadingDetails hub={hub} study={d} row={profile.stock} day={profile.targetDate} />
            ) : (
              <p>当日候选范围内没有该证券。</p>
            )}
          </>
        )}
      </aside>
    </div>
  )
}

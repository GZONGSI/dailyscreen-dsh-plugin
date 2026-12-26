import * as React from 'react'
import { messageOf } from './error.ts'
import { commit, query, ruleFor, type Hub, type Location, type Plan } from './hub-model.ts'
import { showValue, type Value } from './studio-model.ts'
import { outputs, states, type Step } from './tracking-model.ts'

type PlanReason = {
  kind: 'plan'
  planId: string
  planVersion: number
  ruleId: string
  ruleVersion: number
  evaluationId: string
  event: string
  name: string
  label: string
  matched: boolean | null
  reason: string
  readings: Record<string, Value>
  classification: string
}
type TrackReason = {
  kind: 'track'
  batchId: string
  start: string
  name: string
  event: Step['status']
  step: Step
  reason: string
  planId?: string
}
type Reason = PlanReason | TrackReason
type Item = { securityId: string; name: string; reasons: Reason[] }
type Today = {
  targetDate: string
  published: number
  counts: { securities: number; multiple: number; plans: number; tracks: number }
  items: Item[]
}

export function PlanEvents({ hub, plan }: { hub: Hub; plan: Plan }) {
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const r = ruleFor(hub.catalog, plan)
  const events = hub.catalog.preferences[plan.id]?.events ?? ['changed']
  async function toggle(event: string) {
    setBusy(true)
    setError('')
    try {
      const next = events.includes(event) ? events.filter((k) => k !== event) : [...events, event]
      await commit('preferences', { id: plan.id, events: next })
      hub.reload()
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div>
      <div className="ih-actions">
        {r &&
          outputs(r).map((o) => (
            <label key={o.id}>
              <input
                type="checkbox"
                disabled={busy}
                checked={events.includes(o.id)}
                onChange={() => void toggle(o.id)}
              />
              {o.name}
              <small> · {o.kind === 'state' ? '每日状态' : '事件'}</small>
            </label>
          ))}
      </div>
      {error && <p role="alert">{error}</p>}
    </div>
  )
}

function ReasonCard({ hub, reason: r, sid }: { hub: Hub; reason: Reason; sid: string }) {
  if (r.kind === 'track') {
    const t = r.step
    return (
      <article className="ih-group">
        <header className="ih-head">
          <h3>
            {r.name} · {states[r.event]}
          </h3>
          <small>跟踪 · {r.start} 发起</small>
        </header>
        <p>
          第 {t.stage + 1} 段 · {t.stageName} · {r.reason}
        </p>
        {t.lock && (
          <p>
            固定参照 {t.lock.date} · {showValue(t.lock)}
          </p>
        )}
        {t.invalidate?.passed && typeof t.invalidate.actual === 'number' && (
          <p>
            失效读数 {Number(t.invalidate.actual.toFixed(4))}
            {t.invalidate.unit} · 门槛 {t.invalidate.value}
            {t.invalidate.unit}
          </p>
        )}
        <div className="ih-actions">
          <button
            onClick={() => hub.go({ section: 'tracking', batchId: r.batchId, securityId: sid, planId: r.planId })}
          >
            查看本轮依据
          </button>
        </div>
      </article>
    )
  }
  const rule = hub.catalog.rules.find((i) => i.id === r.ruleId && i.version === r.ruleVersion)
  return (
    <article className="ih-group">
      <header className="ih-head">
        <h3>
          {r.name} · {r.label}
        </h3>
        <small>方案 v{r.planVersion}</small>
      </header>
      <p>
        {r.reason} · {r.classification}
      </p>
      <div className="ih-readings">
        {rule?.definition?.readings
          ?.filter((m) => rule.definition?.display?.columns.includes(m.id))
          .map((m) => (
            <span key={m.id}>
              {m.name} <b>{showValue(r.readings[m.id])}</b>
              {r.readings[m.id]?.start && <small> {r.readings[m.id]?.start} 起</small>}
            </span>
          ))}
      </div>
      <div className="ih-actions">
        <button
          onClick={() =>
            hub.go({
              section: 'board',
              planId: r.planId,
              securityId: sid,
              evaluationId: r.evaluationId,
              slice: ['changed', 'matched'].includes(r.event) ? r.event : 'public:' + r.event,
            })
          }
        >
          当日方案名单
        </button>
        <button
          onClick={() =>
            hub.go({
              section: 'rules',
              detail: r.ruleId,
              version: r.ruleVersion,
              securityId: sid,
              evaluationId: r.evaluationId,
            })
          }
        >
          原规则 v{r.ruleVersion}
        </button>
      </div>
    </article>
  )
}

export function TodayWorkspace({ hub }: { hub: Hub }) {
  const { route } = hub
  const [data, setData] = React.useState<Today>()
  const [problem, setProblem] = React.useState('')
  const [subscriptions, setSubscriptions] = React.useState(false)
  React.useEffect(() => {
    let ignore = false
    setProblem('')
    query<Today>('today', { targetDate: hub.date })
      .then((t) => {
        if (!ignore) setData(t)
      })
      .catch((e) => {
        if (!ignore) setProblem(messageOf(e))
      })
    return () => {
      ignore = true
    }
  }, [hub.date, hub.refresh])
  const result = data && (data.targetDate ?? '') === hub.date ? data : undefined
  const { tab = 'all', page = 0, search = '', order = 'code', securityId } = route
  const counts = result?.counts ?? { securities: 0, plans: 0, tracks: 0, multiple: 0 }
  const modes = [
    ['all', '全部证券', counts.securities],
    ['plan', '方案信号', counts.plans],
    ['track', '跟踪变化', counts.tracks],
    ['many', '多条依据', counts.multiple],
  ] as const
  const visible = (result?.items ?? []).filter(
    (i) =>
      (tab === 'all' || (tab === 'many' ? i.reasons.length > 1 : i.reasons.some((r) => r.kind === tab))) &&
      [i.name, i.securityId, ...i.reasons.map((r) => r.name)]
        .join(' ')
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
  )
  if (order === 'name') visible.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  const index = Math.min(page, Math.max(0, Math.ceil(visible.length / 12) - 1))
  const rows = visible.slice(index * 12, index * 12 + 12)
  const selected = rows.find((i) => i.securityId === securityId) ?? rows[0]
  function browse(next: Partial<Location>) {
    hub.replace({ ...route, page: 0, securityId: undefined, ...next })
  }
  return (
    <div className="ih-stack">
      <header className="ih-head">
        <div>
          <h2>今日关注</h2>
          <p>
            {hub.date || '暂无已收盘行情'} · {counts.plans + counts.tracks} 条变化，合并为{' '}
            <b>{counts.securities} 只股票</b>
          </p>
        </div>
        <div className="ih-actions">
          <button aria-expanded={subscriptions} onClick={() => setSubscriptions(!subscriptions)}>
            关注来源
          </button>
          <button
            className="ih-primary"
            onClick={() =>
              hub.go({
                section: 'tracking',
                track: { source: '今日关注', securityIds: selected ? [selected.securityId] : [] },
              })
            }
          >
            发起跟踪
          </button>
        </div>
      </header>
      {subscriptions && (
        <section className="ih-card">
          <h3>关注来源 · 采用当前订阅回看历史</h3>
          <p>提醒与常用显示、运行状态和自动跟踪分别设置。在持续跟踪中可单独设置各批次。</p>
          {hub.catalog.plans.map((p) => (
            <div key={p.id}>
              <b>{p.name}</b>
              <PlanEvents hub={hub} plan={p} />
            </div>
          ))}
          <button onClick={() => hub.go({ section: 'tracking' })}>管理批次提醒</button>
        </section>
      )}
      {problem && (
        <p role="alert">
          {problem} <button onClick={hub.reload}>重新读取</button>
        </p>
      )}
      {!result && !problem && <p role="status">正在核对当日发布和跟踪变化…</p>}
      {result && (
        <div className="ih-split">
          <section className="ih-card">
            <div className="ih-figures">
              {modes.map(([k, name, n]) => (
                <button key={k} aria-pressed={tab === k} onClick={() => browse({ tab: k })}>
                  {name}
                  <b>{n}</b>
                </button>
              ))}
            </div>
            <div className="ih-head">
              <input
                type="search"
                className="ih-grow"
                placeholder="名称、代码或来源"
                aria-label="查找当日证券"
                value={search}
                onChange={(e) => browse({ search: e.target.value })}
              />
              <select aria-label="关注排序" value={order} onChange={(e) => browse({ order: e.target.value })}>
                <option value="code">证券代码</option>
                <option value="name">证券名称</option>
              </select>
            </div>
            <div>
              {rows.map((item) => (
                <button
                  className="ih-sample"
                  key={item.securityId}
                  aria-pressed={item === selected}
                  onClick={() => browse({ page: index, securityId: item.securityId })}
                >
                  <span>
                    <b>{item.name}</b>
                    <small>{item.securityId}</small>
                  </span>
                  <span>
                    {item.reasons.slice(0, 2).map((r, i) => (
                      <small key={i} className="ih-tag" data-active={r.kind === 'plan'}>
                        {r.kind === 'plan' ? r.name : '跟踪' + states[r.event]}
                      </small>
                    ))}
                    {item.reasons.length > 2 ? ' +' + (item.reasons.length - 2) : ''}
                  </span>
                </button>
              ))}
              {!rows.length && (
                <p>
                  {result.items.length
                    ? '没有符合筛选的证券。'
                    : !hub.date
                      ? '请先准备行情与交易日历。'
                      : result.published
                        ? '当日没有已订阅的变化。'
                        : '当日暂无正式发布，可在方案看板评估。'}
                </p>
              )}
            </div>
            {visible.length > 12 && (
              <div className="ih-actions">
                <button disabled={!index} onClick={() => browse({ page: index - 1 })}>
                  上一页
                </button>
                <small>
                  {index + 1} / {Math.ceil(visible.length / 12)}
                </small>
                <button disabled={(index + 1) * 12 >= visible.length} onClick={() => browse({ page: index + 1 })}>
                  下一页
                </button>
              </div>
            )}
          </section>
          <section className="ih-card">
            {selected ? (
              <>
                <header className="ih-head">
                  <h2>
                    {selected.name} <small>{selected.securityId}</small>
                  </h2>
                  <button onClick={() => hub.openStock(selected.securityId)}>证券详情</button>
                </header>
                <p>
                  {hub.date} · 全部 {selected.reasons.length} 条依据
                </p>
                {selected.reasons.map((r, i) => (
                  <ReasonCard key={i} hub={hub} reason={r} sid={selected.securityId} />
                ))}
              </>
            ) : (
              <>
                <h3>查看方案和跟踪</h3>
                <p>按证券合并每次变化，选择一只股票可查看全部来源。</p>
                <div className="ih-actions">
                  <button onClick={() => hub.go({ section: 'board' })}>方案看板</button>
                  <button onClick={() => hub.go({ section: 'tracking' })}>持续跟踪</button>
                </div>
              </>
            )}
          </section>
        </div>
      )}
    </div>
  )
}

import * as React from 'react'
import { messageOf } from './error.ts'
import { commit, query, ruleFor, type Hub, type Location, type Plan } from './hub-model.ts'
import { showValue, type Value } from './studio-model.ts'
import { outputs, states, type Step } from './tracking-model.ts'

import { HubIcon } from './hub-icons.tsx'
import { Sparkline, StockTrend, useTrends, type Marker } from './hub-trend.tsx'
import { HubSearch, SampleList } from './hub-list.tsx'
import { ToolbarPopup } from './toolbar-popup.tsx'

type PlanReason = {
  digest?: string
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
  step: Pick<Step, 'status' | 'stage' | 'stageName' | 'lock' | 'basis' | 'confirm' | 'invalidate'>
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

function ruleOf(hub: Hub, r: PlanReason) {
  return hub.catalog.rules.find((i) => i.id === r.ruleId && i.version === r.ruleVersion)?.definition
}

function markersFor(hub: Hub, item: Item) {
  const markers: Marker[] = []
  for (const reason of item.reasons) {
    if (reason.kind === 'track') {
      const date = reason.step.lock?.date
      if (date && !markers.some((m) => m.fixed && m.date === date))
        markers.push({ date, label: '固定参照', fixed: true })
      continue
    }
    const rule = ruleOf(hub, reason)
    for (const m of rule?.readings ?? []) {
      const v = reason.readings[m.id]
      if (
        !rule?.display.columns.includes(m.id) ||
        !Array.isArray(m.expr) ||
        m.expr[0] !== 'return' ||
        !v?.start ||
        v.end !== hub.date ||
        v.value == null ||
        markers.some((mark) => !mark.fixed && mark.date === v.start)
      )
        continue
      markers.push({ date: v.start, label: m.name + '起点' })
    }
  }
  return markers
}
const rounded = (n: number) => Number(n.toFixed(2))
function summary(v?: Value) {
  if (typeof v?.value !== 'number' || v.unit === '倍') return showValue(v)
  const n = rounded(v.value)
  return n === 0 && v.value !== 0 ? showValue(v) : n + (v.unit === '*' ? '' : v.unit)
}
function ReasonCard({ hub, reason: r, sid }: { hub: Hub; reason: Reason; sid: string }) {
  if (r.kind === 'track') {
    const t = r.step
    const test = t.invalidate?.passed ? t.invalidate : t.confirm
    return (
      <article className="ih-reason">
        <header>
          <span className="ih-tag" data-status={r.event}>
            跟踪 · {states[r.event]}
          </span>
          <h3>{r.name}</h3>
          <small>{r.start.slice(5).replace('-', '/')} 发起</small>
        </header>
        <div className="ih-readings">
          {t.lock && (
            <span>
              固定参照 {t.lock.date.slice(5).replace('-', '/')} <b>{showValue(t.lock)}</b>
            </span>
          )}
          {test && typeof test.actual === 'number' && (
            <span>
              {test.kind === 'return' ? '相对涨跌' : test === t.invalidate ? '失效读数' : '确认读数'}{' '}
              <b>
                {rounded(test.actual)}
                {test.unit}
              </b>
            </span>
          )}
          {test?.value != null && (
            <span>
              {test === t.invalidate ? '失效' : '确认'}门槛{' '}
              <b>
                {test.value}
                {test.unit}
              </b>
            </span>
          )}
        </div>
        <footer>
          <small>
            第 {t.stage + 1} 段 · {t.stageName} · {r.reason}
          </small>
          <button
            className="ih-jump"
            onClick={() =>
              hub.go({ section: 'tracking', batchId: r.batchId, securityId: sid, planId: r.planId })
            }
          >
            查看本轮依据
            <HubIcon name="next" size={14} />
          </button>
        </footer>
      </article>
    )
  }
  const rule = ruleOf(hub, r)
  return (
    <article className="ih-reason">
      <header>
        <span className="ih-tag" data-active="true">
          方案 · {r.classification}
        </span>
        <h3>{r.name}</h3>
        <small>方案 v{r.planVersion}</small>
      </header>
      <div className="ih-readings">
        {rule?.readings
          .filter((m) => rule.display.columns.includes(m.id))
          .map((m) => {
            const v = r.readings[m.id]
            return (
              <span
                key={m.id}
                aria-description={[m.name, showValue(v), v?.start, v?.end && '至 ' + v.end, v?.reason]
                  .filter(Boolean)
                  .join(' ')}
              >
                {m.name} <b>{summary(v)}</b>
              </span>
            )
          })}
      </div>
      <footer>
        <small>
          {r.label} · {r.reason}
        </small>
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
        <button
          className="ih-jump"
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
          <HubIcon name="next" size={14} />
        </button>
      </footer>
    </article>
  )
}

export function TodayWorkspace({ hub, onCount }: { hub: Hub; onCount: (value: { day: string; refresh: number; count: number }) => void }) {
  const { route } = hub
  const [data, setData] = React.useState<Today>()
  const [problem, setProblem] = React.useState('')
  const [subscriptions, setSubscriptions] = React.useState(false)
  React.useEffect(() => {
    let ignore = false
    setProblem('')
    query<Today>('today', { targetDate: hub.date, brief: true })
      .then((t) => {
        if (ignore) return
        setData(t)
        onCount({ day: t.targetDate ?? '', refresh: hub.refresh, count: t.counts.securities })
      })
      .catch((e) => {
        if (!ignore) setProblem(messageOf(e))
      })
    return () => {
      ignore = true
    }
  }, [hub.date, hub.refresh])
  const result = data && (data.targetDate ?? '') === hub.date ? data : undefined
  const { tab = 'all', page = 0, search = '', order = 'multi', securityId } = route
  const counts = result?.counts ?? { securities: 0, plans: 0, tracks: 0, multiple: 0 }
  const modes = [
    ['all', '全部', counts.securities],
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
  if (order === 'multi') visible.sort((a, b) => Number(b.reasons.length > 1) - Number(a.reasons.length > 1))
  const index = Math.min(page, Math.max(0, Math.ceil(visible.length / 12) - 1))
  const rows = visible.slice(index * 12, index * 12 + 12)
  const selected = rows.find((i) => i.securityId === securityId) ?? rows[0]
  function browse(next: Partial<Location>) {
    hub.replace({ ...route, page: 0, securityId: undefined, ...next })
  }
  const trends = useTrends(
    hub,
    rows.map((row) => row.securityId),
  )
  function forItem(item: Item) {
    const trend = trends.items?.[item.securityId]
    if (
      trend &&
      item.reasons.some((r) => (r.kind === 'plan' ? r.digest : r.step.basis?.digest) !== trend.digest)
    )
      return
    return trend
  }
  const chart = selected && forItem(selected)
  return (
    <div className="ih-today">
      <header className="ih-head ih-heading">
        <div>
          <p>
            {hub.date || '暂无已收盘行情'}
            {result && (
              <>
                {' '}
                · {counts.plans + counts.tracks} 条变化，合并为 <b>{counts.securities} 只股票</b>
              </>
            )}
          </p>
        </div>
        <div className="ih-actions">
          <div className="ih-subscriptions">
            <button
              aria-haspopup="dialog"
              aria-expanded={subscriptions}
              onClick={() => setSubscriptions(!subscriptions)}
            >
              <HubIcon name="adjust" />
              关注来源
            </button>
            {subscriptions && (
              <ToolbarPopup label="关注来源" onClose={() => setSubscriptions(false)}>
                <header className="ih-head">
                  <h3>关注来源</h3>
                  <button aria-label="关闭关注来源" onClick={() => setSubscriptions(false)}>
                    <HubIcon name="close" />
                  </button>
                </header>
                <p>勾选后立即生效。查看历史时也使用当前订阅。</p>
                {hub.catalog.plans.map((p) => (
                  <div className="ih-source" key={p.id}>
                    <b>{p.name}</b>
                    <PlanEvents hub={hub} plan={p} />
                  </div>
                ))}
                <button onClick={() => hub.go({ section: 'tracking' })}>
                  管理批次提醒
                  <HubIcon name="next" size={14} />
                </button>
              </ToolbarPopup>
            )}
          </div>
          <button
            className="ih-primary"
            aria-description={selected ? '跟踪所选证券 · ' + selected.name : '选择跟踪成员和条件'}
            onClick={() =>
              hub.go({
                section: 'tracking',
                track: { source: '今日关注', securityIds: selected ? [selected.securityId] : [] },
              })
            }
          >
            <HubIcon name="plus" />
            发起跟踪
          </button>
        </div>
      </header>
      {problem && (
        <p role="alert">
          {problem} <button onClick={hub.reload}>重新读取</button>
        </p>
      )}
      {!result && !problem && <p role="status">正在核对当日发布和跟踪变化…</p>}
      {result && (
        <div className="ih-focus">
          <section className="ih-list ih-watch" aria-label="当日变化">
            <div className="ih-watch-tools">
              <div className="ih-figures ih-counts">
                {modes.map(([k, name, n]) => (
                  <button
                    key={k}
                    data-highlight={k === 'many' && n > 0 ? true : undefined}
                    aria-pressed={tab === k}
                    onClick={() => browse({ tab: k })}
                  >
                    {name} <b>{n}</b>
                  </button>
                ))}
              </div>
              <div className="ih-filters">
                <HubSearch
                  label="查找当日证券"
                  placeholder="搜索名称、代码或来源"
                  value={search}
                  onChange={(search) => browse({ search })}
                />
                <select
                  aria-label="关注排序"
                  value={order}
                  onChange={(e) => browse({ order: e.target.value })}
                >
                  <option value="multi">多依据优先</option>
                  <option value="code">证券代码</option>
                  <option value="name">证券名称</option>
                </select>
              </div>
            </div>
            <SampleList
              selected={selected?.securityId}
              label="当日证券"
              total={visible.length}
              index={index}
              pageSize={12}
              pick={(i) => browse({ page: Math.floor(i / 12), securityId: visible[i]!.securityId })}
            >
              {rows.map((item) => (
                <button
                  key={item.securityId}
                  className="ih-sample ih-stock-row"
                  aria-pressed={item === selected}
                  tabIndex={item === selected ? 0 : -1}
                  onClick={() => browse({ page: index, securityId: item.securityId })}
                >
                  <span className="ih-stock-name">
                    <b>{item.name}</b>
                    <small>{item.securityId}</small>
                  </span>
                  <span className="ih-row-tags">
                    {item.reasons.slice(0, 2).map((r, i) => (
                      <small key={i} className="ih-tag" data-active={r.kind === 'plan'} data-status={r.event}>
                        {r.kind === 'plan' ? r.name : '跟踪' + states[r.event].replace(/^已/, '')}
                      </small>
                    ))}
                    {item.reasons.length > 2 && <small>+{item.reasons.length - 2}</small>}
                  </span>
                  <Sparkline trend={forItem(item)} />
                  <HubIcon name="next" size={14} />
                </button>
              ))}
              {!rows.length && (
                <div className="ih-no-results">
                  <p>
                    {result.items.length
                      ? '没有符合筛选的证券。'
                      : !hub.date
                        ? '请先准备行情与交易日历。'
                        : result.published
                          ? '当日没有已订阅的变化。'
                          : '当日暂无正式发布，可在方案看板评估。'}
                  </p>
                  {!!result.items.length && (
                    <button onClick={() => browse({ tab: 'all', search: '' })}>清除筛选</button>
                  )}
                </div>
              )}
            </SampleList>
          </section>
          <section className="ih-list ih-details" key={selected?.securityId} aria-label="证券与依据">
            {selected ? (
              <React.Fragment>
                <StockTrend
                  key={hub.date}
                  hub={hub}
                  sid={selected.securityId}
                  name={selected.name}
                  trend={chart}
                  markers={markersFor(hub, selected)}
                  error={trends.error}
                  corrected={!chart && !!trends.items?.[selected.securityId]}
                />
                <div className="ih-reasons">
                  <h3>全部 {selected.reasons.length} 条依据</h3>
                  {selected.reasons.map((r, i) => (
                    <ReasonCard key={i} hub={hub} reason={r} sid={selected.securityId} />
                  ))}
                </div>
              </React.Fragment>
            ) : (
              <div className="ih-no-results">
                <h3>查看方案和跟踪</h3>
                <p>选择一只股票可查看当日的所有来源。</p>
                <div className="ih-actions">
                  <button onClick={() => hub.go({ section: 'board' })}>方案看板</button>
                  <button onClick={() => hub.go({ section: 'tracking' })}>持续跟踪</button>
                </div>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  )
}

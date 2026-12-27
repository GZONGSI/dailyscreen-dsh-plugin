import * as React from 'react'
import { signalHints } from './daily-model.ts'
import { messageOf } from './error.ts'
import { commit, query, ruleFor, type DisplaySource, type Hub, type Plan } from './hub-model.ts'
import { HubIcon } from './hub-icons.tsx'
import { HubSearch } from './hub-list.tsx'

type Source = { events: string[]; hits: Record<string, string[]> }
type Selection = Source & { id: string; published: boolean }
type Batch = Source & { batchId: string; start: string; goal: string; source: string; subscribed: boolean }
type Settings = { targetDate: string | null; plans: Selection[]; batches: Batch[] }
type Entry = DisplaySource & { hub: Hub }

const options = [['changed', '只看信号'], ['matched', '全部符合'], ['', '不显示']] as const
const changes = [
  ['advanced', '进入下一阶段', '达到当前阶段的推进条件'],
  ['confirmed', '确认条件达成', '跟踪目标已达成'],
  ['invalidated', '失效条件触发', '原先的判断已失效'],
  ['expired', '等待到期', '到期仍未确认'],
  ['gap', '数据不足', '暂时无法判断进展'],
  ['stopped', '手动结束', '主动结束了跟踪'],
] as const
const toggle = (ids: string[], id: string) => ids.includes(id) ? ids.filter(k => k !== id) : [...ids, id]
const same = (a: string[], b: string[]) => a.length === b.length && a.every(k => b.includes(k))

// 同一股票可能同时出现在多个方案、多个条件和多个跟踪批次中。
export function previewFocus({ plans, batches }: Settings) {
  const names = new Set<string>()
  function count(source: Source) {
    let n = 0
    for (const event of source.events) {
      const ids = source.hits[event] ?? []
      n += ids.length
      for (const sid of ids) names.add(sid)
    }
    return n
  }
  const signals = plans.reduce((n, p) => n + count(p), 0)
  const tracks = batches.reduce((n, b) => n + (b.subscribed ? count(b) : 0), 0)
  return { signals, tracks, total: names.size }
}

function PlanOptions({ hub, plan, item, update }: {
  hub: Hub; plan: Plan; item: Selection; update: (events: string[]) => void
}) {
  const rule = ruleFor(hub.catalog, plan)
  const extra = rule?.kind === 'studio' ? rule.definition?.public ?? [] : []
  const { events, hits, published } = item
  const selected = events.filter(k => k !== 'matched' && k !== 'changed')
  return (
    <div className="ih-display-row" data-plan={plan.id}>
      <div className="ih-display-title">
        <h3>{plan.name}</h3>
        {(!published || !plan.enabled) && <small>{[!plan.enabled && '已暂停', !published && '当日未发布'].filter(Boolean).join(' · ')}</small>}
      </div>
      <p>{signalHints[plan.ruleId] ?? '只看信号会列出触发本方案信号的股票。全部符合会列出当天符合选股条件的股票。'}</p>
      <div className="ih-display-options" role="group" aria-label={plan.name}>
        {options.map(([id, name]) => (
          <button key={name} data-mode={id} aria-pressed={id ? events.includes(id) : !events.length}
            onClick={() => update(id ? [id, ...selected] : [])}>
            {name}{id && published && <small>{hits[id]?.length ?? 0} 只</small>}
          </button>
        ))}
      </div>
      {!!extra.length && (
        <details className="ih-display-extra">
          <summary>自选条件{selected.length ? ' · 已选 ' + selected.length + ' 项' : ''}</summary>
          <p>满足任一勾选条件也会显示。只想看这些条件时，先选「不显示」，再勾选下方条件。</p>
          <div className="ih-display-checks">
            {extra.map(o => (
              <label key={o.id}>
                <input type="checkbox" checked={events.includes(o.id)} onChange={() => update(toggle(events, o.id))} />
                <span>{o.name}{published && ' · ' + (hits[o.id]?.length ?? 0) + ' 只'}
                  <small>{o.description || (o.kind === 'state' ? '符合期间每天显示' : '只在触发当天显示')}</small>
                </span>
              </label>
            ))}
          </div>
        </details>
      )}
    </div>
  )
}

function BatchOptions({ item, update, expanded }: {
  item: Batch; update: (batch: Batch) => void; expanded: boolean
}) {
  const [open, setOpen] = React.useState(expanded)
  const { subscribed, events } = item
  return (
    <details className="ih-display-row" open={open} onToggle={e => setOpen(e.currentTarget.open)}>
      <summary>
        <b>{item.goal}</b> · {item.start} 发起
        <small>{item.source} · {subscribed && events.length ? '显示 ' + events.length + ' 类进展' : '不显示'}</small>
      </summary>
      {open && <>
        <label className="ih-display-watch">
          <input type="checkbox" checked={subscribed} onChange={() => update({ ...item, subscribed: !subscribed,
            events: !subscribed && !events.length ? changes.map(([id]) => id) : events })} />
          在今日关注显示本批次
        </label>
        <fieldset className="ih-display-checks" disabled={!subscribed}>
          {changes.map(([id, title, hint]) => (
            <label key={id}>
              <input type="checkbox" checked={events.includes(id)} onChange={() => {
                const next = toggle(events, id)
                update({ ...item, events: next, subscribed: next.length > 0 })
              }} />
              <span>{title}<small>{hint}</small></span>
            </label>
          ))}
        </fieldset>
      </>}
    </details>
  )
}

export function TodaySettings({ hub, planId, batchId }: Entry) {
  return (
    <button aria-haspopup="dialog" onClick={() => hub.showSettings({ planId, batchId })}>
      <HubIcon name="adjust" />{batchId || planId ? '今日关注显示设置' : '显示设置'}
    </button>
  )
}

export function SettingsDialog({ hub, planId, batchId, close }: Entry & { close: () => void }) {
  const dialog = React.useRef<HTMLDialogElement>(null)
  const [saved, setSaved] = React.useState<Settings>()
  const [draft, setDraft] = React.useState<Settings>()
  const [track, setTrack] = React.useState(!!batchId)
  const [search, setSearch] = React.useState('')
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [retry, setRetry] = React.useState(0)
  React.useLayoutEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])
  React.useEffect(() => {
    let ignore = false
    setError('')
    query<Settings>('todaySettings', { targetDate: hub.date }).then(value => {
      if (ignore) return
      const data = {
        ...value,
        plans: value.plans.sort((a, b) => Number(b.id === planId) - Number(a.id === planId)),
        batches: value.batches.sort((a, b) => Number(b.batchId === batchId) - Number(a.batchId === batchId)),
      }
      setSaved(data)
      setDraft(data)
    }).catch(e => { if (!ignore) setError(messageOf(e)) })
    return () => { ignore = true }
  }, [hub.date, planId, batchId, retry])
  const before = React.useMemo(() => saved && previewFocus(saved), [saved])
  const preview = React.useMemo(() => draft && previewFocus(draft), [draft])
  const diff = (preview?.total ?? 0) - (before?.total ?? 0)
  async function apply() {
    if (!saved || !draft || busy) return
    const plans = draft.plans.filter((p, i) => !same(p.events, saved.plans[i]!.events)).map(({ id, events }) => ({ id, events }))
    const batches = draft.batches.filter((b, i) => b.subscribed !== saved.batches[i]!.subscribed || !same(b.events, saved.batches[i]!.events))
      .map(({ batchId, events, subscribed }) => ({ batchId, events, subscribed }))
    if (!plans.length && !batches.length) return close()
    setBusy(true)
    setError('')
    try {
      await commit('saveTodaySettings', { plans, batches })
      close()
      hub.reload()
    } catch (e) {
      setError(messageOf(e))
      setBusy(false)
    }
  }
  function reset() {
    if (!draft) return
    setSearch('')
    setDraft(track
      ? { ...draft, batches: draft.batches.map(b => ({ ...b, subscribed: true, events: changes.map(([id]) => id) })) }
      : { ...draft, plans: draft.plans.map(p => ({ ...p, events: ['changed'] })) })
  }
  const plans = new Map(hub.catalog.plans.map(p => [p.id, p]))
  const visiblePlans = draft?.plans.filter(p => plans.get(p.id)?.name.toLowerCase().includes(search.trim().toLowerCase())) ?? []
  const visibleBatches = draft?.batches.filter(b => [b.goal, b.source, b.start].some(t => t.toLowerCase().includes(search.trim().toLowerCase()))) ?? []
  return (
    <dialog className="ih ih-display" ref={dialog} aria-label="今日关注显示设置"
      onCancel={e => { e.preventDefault(); if (!busy) close() }}>
      <div className="ih-display-top">
        <div className="ih-head">
          <h2>今日关注显示设置</h2>
          <button aria-label="关闭显示设置" disabled={busy} onClick={close}><HubIcon name="close" /></button>
        </div>
        <p>{track ? '按跟踪批次选择要看的进展。关闭显示后，跟踪仍会继续。' : '只看信号会列出当天触发信号的股票。全部符合还会列出持续符合的股票。'}</p>
        <div className="ih-display-tabs">
          {['方案选股', '跟踪进展'].map((name, i) => (
            <button key={name} aria-pressed={track === !!i} onClick={() => { setTrack(!!i); setSearch('') }}>{name}</button>
          ))}
        </div>
      </div>
      <fieldset disabled={busy} className="ih-display-body" key={String(track)}>
        {!draft && !error && <p role="status">正在读取当日名单…</p>}
        {draft && <>
          {(track ? draft.batches : draft.plans).length > 6 && (
            <HubSearch label="查找显示来源" placeholder={track ? '搜索跟踪目标、来源或发起日期' : '搜索方案名称'} value={search} onChange={setSearch} />
          )}
          {track ? <>
            <p>只在发生所选进展的当天显示。</p>
            {!visibleBatches.length && <p>{search ? '没有匹配的跟踪批次。' : '尚未发起跟踪。发起后可在这里设置每个批次。'}</p>}
            {visibleBatches.map((item, i) => (
              <BatchOptions key={item.batchId} item={item} expanded={i === 0}
                update={next => setDraft({ ...draft, batches: draft.batches.map(b => b === item ? next : b) })} />
            ))}
          </> : <>
            {!visiblePlans.length && <p>没有匹配的方案。</p>}
            {visiblePlans.map(item => (
              <PlanOptions key={item.id} hub={hub} item={item} plan={plans.get(item.id)!}
                update={events => setDraft({ ...draft, plans: draft.plans.map(p => p === item ? { ...p, events } : p) })} />
            ))}
          </>}
        </>}
      </fieldset>
      <div className="ih-display-bottom">
        {preview && <div className="ih-display-preview" aria-live="polite">
          <span>{draft?.targetDate || '暂无判定日'} · 方案 {preview.signals} 条 · 跟踪 {preview.tracks} 条</span>
          <span>合并后 <b>{preview.total} 只股票</b>{diff !== 0 && <em>（{diff > 0 ? '+' : ''}{diff} 只）</em>}</span>
        </div>}
        <p>同股合并，保留各条依据。设置也适用于历史日期，不改变方案运行或跟踪进度。</p>
        {error && <p role="alert">{error} {!saved && <button onClick={() => setRetry(n => n + 1)}>重新读取</button>}</p>}
        <div className="ih-display-actions">
          <button disabled={busy || !draft} onClick={reset}>恢复本页默认</button>
          <button disabled={busy} onClick={close}>取消</button>
          <button className="ih-primary" disabled={busy || !draft} onClick={() => void apply()}>{busy ? '正在保存…' : '应用设置'}</button>
        </div>
      </div>
    </dialog>
  )
}

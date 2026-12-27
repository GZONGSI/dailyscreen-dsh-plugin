import * as React from 'react'
import { query, sections, type Hub, type Location, type Section } from './hub-model.ts'
import { boardChoices, type MonitorPreferences, type PageId } from './monitor-preferences.ts'
import { keys } from './daily-model.ts'
import { HubIcon, type HubIconName } from './hub-icons.tsx'
import { ToolbarPopup } from './toolbar-popup.tsx'

type Links = {
  signals: Record<string, number>
  matched: Record<string, number>
  batches: { id: string; name: string; planId?: string; start: string; count: number }[]
}
function Shortcuts({
  hub,
  page,
  options,
  close,
}: {
  hub: Hub
  page: PageId
  options: MonitorPreferences
  close: () => void
}) {
  const { catalog, route } = hub
  const [data, setData] = React.useState<{ day: string; value: Links }>()
  const [failed, setFailed] = React.useState(false)
  const monitor = page === 'daily' || page === 'business'
  React.useEffect(() => {
    if (!monitor || !hub.date) return
    let cancelled = false
    setFailed(false)
    query<Links>('shortcuts', { targetDate: hub.date })
      .then((value) => {
        if (!cancelled) setData({ day: hub.date, value })
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [monitor, hub.date, hub.refresh])
  const links = !failed && data?.day === hub.date ? data.value : undefined
  const enter = (next: Location) => {
    close()
    hub.go(next)
  }
  function link(
    key: string,
    icon: HubIconName,
    title: string,
    next: Location,
    active: boolean,
    count?: number,
  ) {
    return (
      <button
        key={key}
        data-active={active}
        aria-label={title}
        aria-description={title + (count == null ? '' : ' · ' + count + ' 只')}
        onClick={() => enter(next)}
      >
        <HubIcon name={icon} size={15} />
        <span>{title}</span>
        {count != null && <small>{count}</small>}
      </button>
    )
  }
  if (!monitor) {
    const rules = catalog.rules.filter((r) => r.kind === 'builtin')
    return (
      <div className="ih-shortcuts">
        <h3>内置规则</h3>
        {rules.map((r) =>
          link(
            r.id,
            'trend',
            r.name,
            { section: 'rules', detail: r.id, version: r.version },
            route.section === 'rules' && route.detail === r.id,
          ),
        )}
        <h3>常用方案</h3>
        {catalog.plans
          .filter((p) => catalog.preferences[p.id]?.favorite !== false)
          .map((p) =>
            link(
              p.id,
              'plans',
              p.name,
              { section: 'plans', planId: p.id, detail: p.id },
              route.section === 'plans' && route.detail === p.id,
            ),
          )}
      </div>
    )
  }
  const activeBoard = route.section === 'board' || route.section === 'performance'
  const comparing = route.section === 'performance' && (route.tab === 'compare' || route.tab === 'compared')
  const choices = boardChoices(
    {
      ...options,
      hidden: [
        ...options.hidden,
        ...catalog.plans.filter((p) => catalog.preferences[p.id]?.favorite === false).map((p) => p.id),
      ],
    },
    catalog.plans.map((p) => p.id).filter((id) => !keys.includes(id)),
  )
  function planLink(id: string) {
    const p = catalog.plans.find((p) => p.id === id)
    if (!p) return null
    const next: Location = { section: page === 'business' ? 'performance' : 'board', planId: id }
    const icon = p.ruleId === 'volumeMove' ? 'daily' : p.ruleId === 'drawdownRepair' ? 'chart' : 'trend'
    if (!activeBoard) return link(id, icon, p.name, next, false, links?.signals[id])
    const signals = links?.signals[id],
      matched = links?.matched?.[id]
    const selected = !comparing && hub.plan.id === id
    return (
      <button
        key={id}
        data-active={selected}
        aria-pressed={selected}
        aria-label={p.name}
        aria-description={p.name + ' · 已发布信号 ' + (signals ?? '—') + ' · 全部符合 ' + (matched ?? '—')}
        onClick={() => {
          close()
          hub.replace(next)
        }}
      >
        <strong>{p.name}</strong>
        <span className="db-counts">
          <b>{signals ?? '—'}</b>
          <small>{matched ?? '—'}</small>
        </span>
      </button>
    )
  }
  return (
    <div className="ih-shortcuts">
      <h3>
        常用方案
        <small aria-description={activeBoard ? '已发布的当日信号 / 全部符合' : undefined}>
          {activeBoard ? '发布信号/符合' : '当日信号'}
        </small>
      </h3>
      {activeBoard ? (
        <div className="ih-board-tabs">{choices.tabs.map(planLink)}</div>
      ) : (
        choices.tabs.map(planLink)
      )}
      {choices.more.map(planLink)}
      <button className="ih-all" onClick={() => enter({ section: 'plans' })}>
        <HubIcon name="next" size={14} />
        全部方案
      </button>
      <h3>
        最近批次<small>发起只数</small>
      </h3>
      {links?.batches.map((b) =>
        link(
          b.id,
          'tracking',
          b.start.slice(5).replace('-', '/') + ' ' + b.name,
          {
            section: page === 'business' ? 'review' : 'tracking',
            planId: b.planId ?? undefined,
            batchId: b.id,
          },
          route.batchId === b.id,
          b.count,
        ),
      )}
      {failed ? (
        <button onClick={hub.reload}>重新读取</button>
      ) : (
        (!hub.date || links?.batches.length === 0) && <p>暂无跟踪批次</p>
      )}
    </div>
  )
}

export function HubNavigation({
  hub,
  options,
  page,
  section,
  previous,
  children,
  back,
  rail,
  active,
}: {
  hub?: Hub
  options: MonitorPreferences
  page: PageId
  section: Section
  previous?: Section
  children: React.ReactNode
  back: () => void
  rail: boolean
  active: boolean
}) {
  const [open, setOpen] = React.useState(false)
  React.useEffect(() => setOpen(false), [section, page, rail, active])
  if (page === 'research' && !previous) return null
  const close = () => setOpen(false)
  const links = hub && active && <Shortcuts hub={hub} page={page} options={options} close={close} />
  return (
    <div className="ih ih-nav" data-rail={rail}>
      {!rail && hub && (
        <div className="ih-quick">
          <button
            aria-label="快捷访问"
            aria-description="常用方案与最近批次"
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <HubIcon name="panel" />
          </button>
          {open && (
            <ToolbarPopup label="快捷访问" onClose={close}>
              {links}
            </ToolbarPopup>
          )}
        </div>
      )}
      {previous && (
        <button
          className="ih-back"
          onClick={back}
          aria-label={'‹ 返回' + sections[previous]}
          aria-description={'返回' + sections[previous]}
        >
          <HubIcon name="prev" size={14} />
          <span>返回{sections[previous]}</span>
        </button>
      )}
      {children}
      {rail && links}
    </div>
  )
}

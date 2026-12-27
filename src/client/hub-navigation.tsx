import * as React from 'react'
import { children, sections, type Hub, type Location, type Section } from './hub-model.ts'
import { boardChoices, monitorPages, type MonitorPreferences, type PageId } from './monitor-preferences.ts'
import { keys, type Board } from './daily-model.ts'
import { HubIcon } from './hub-icons.tsx'
import { GearIcon } from './icons.tsx'

type Props = {
  hub?: Hub
  options: MonitorPreferences
  page: PageId
  section: Section
  mode: 'full' | 'icons' | 'drawer'
  drawer: boolean
  toggle: () => void
  navigate: (section: Section, restore?: boolean) => void
  select: (location: Location) => void
  onSettings: (trigger: HTMLElement) => void
  counts?: Board['counts']
  today?: number
}

const branches: Section[] = ['board', 'performance', 'plans', 'rules', 'metrics']

// 这里只投影目录和已经加载的看板。展开目录不切路由，也不发查询。
function Entries({ hub, options, section, select, counts }: Pick<Props, 'hub' | 'options' | 'section' | 'select' | 'counts'>) {
  if (!hub) return null
  const { catalog, route } = hub
  const active = section === route.section
  function item(name: string, next: Location, selected: boolean, stats?: Board['counts'][string]) {
    const label = stats ? name + ' · 信号 ' + stats.changed + ' · 符合 ' + stats.matched : name
    return (
      <button key={next.detail ?? next.planId} className="ih-object" aria-pressed={active && selected}
        aria-label={name} aria-description={label} onClick={() => select(next)}>
        <strong>{name}</strong>
        {stats && <span className="db-counts"><b>{stats.changed}</b><small>{stats.matched}</small></span>}
      </button>
    )
  }
  if (section === 'rules' || section === 'metrics') {
    const entries = section === 'rules' ? catalog.rules : catalog.metrics
    // 同一规则的历史版本留在详情中，目录只保留最新名称。
    const latest = new Map<string, typeof entries[number]>()
    for (const entry of entries) {
      if (entry.version > (latest.get(entry.id)?.version ?? 0)) latest.set(entry.id, entry)
    }
    return <>{Array.from(latest.values(), r =>
      item(r.name, { section, detail: r.id, version: r.version }, route.detail === r.id),
    )}</>
  }
  const plans = new Map(catalog.plans.map(p => [p.id, p]))
  const choices = boardChoices({
    ...options,
    hidden: [...options.hidden, ...catalog.plans.filter(p => catalog.preferences[p.id]?.favorite === false).map(p => p.id)],
  }, [...plans.keys()].filter(id => !keys.includes(id)))
  const library = section === 'plans'
  const comparison = section === 'performance' && (route.tab === 'compare' || route.tab === 'compared')
  const showCounts = !library && active && counts && !comparison
  const plan = (id: string) => {
    const p = plans.get(id)
    if (!p) return null
    return item(p.name, { section, planId: id, detail: library ? id : undefined },
      library ? route.detail === id : !comparison && hub.plan.id === id, showCounts ? counts[id] : undefined)
  }
  return <>
    {showCounts && <div className="ih-count-label" aria-description="当日发布信号和全部符合的证券数">
      <span>方案</span><span className="db-counts"><span>信号</span><span>符合</span></span>
    </div>}
    <div className={library ? undefined : 'ih-board-tabs'}>{choices.tabs.map(plan)}</div>
    {choices.more.map(plan)}
    <button className="ih-library-link" onClick={() => select({ section: 'plans' })}>
      查看全部方案<HubIcon name={library ? 'next' : 'open'} size={13}/>
    </button>
  </>
}

export function HubNavigation(props: Props) {
  const { page, section, mode, drawer, toggle, navigate, select } = props
  const icons = mode === 'icons'
  const mobile = mode === 'drawer'
  const [opened, setOpened] = React.useState<PageId | null>(page)
  const [expanded, setExpanded] = React.useState<Partial<Record<Section, boolean>>>({
    board: true, performance: true, plans: true, [section]: true,
  })
  const panel = React.useRef<HTMLElement>(null)
  const id = React.useId()
  const target = props.hub?.route.detail ?? props.hub?.route.planId
  React.useLayoutEffect(() => {
    setOpened(page)
    if (branches.includes(section)) setExpanded(old => old[section] ? old : { ...old, [section]: true })
  }, [page, section, target])
  React.useLayoutEffect(() => {
    const nav = panel.current
    if (!drawer || !nav) return
    const trigger = nav.closest('.ih-shell')?.querySelector<HTMLButtonElement>('.ih-drawer-trigger')
    nav.querySelector<HTMLButtonElement>('.ih-toggle')?.focus({ preventScroll: true })
    return () => trigger?.focus({ preventScroll: true })
  }, [drawer])
  React.useLayoutEffect(() => {
    if (icons || (mobile && !drawer) || opened !== page) return
    const nav = panel.current
    const selected = nav?.querySelector<HTMLElement>('.ih-object[aria-pressed=true]') ??
      nav?.querySelector<HTMLElement>('.ih-page-link[aria-current=page]')
    selected?.scrollIntoView({ block: 'nearest' })
  }, [section, target, mode, drawer, opened, page, !!props.hub])
  function enter(action: () => void) {
    if (drawer || icons) toggle()
    action()
  }
  function disclosure(label: string, key: string, open: boolean, change: () => void) {
    return <button className="ih-disclose" aria-expanded={open} aria-controls={id + key}
      aria-label={(open ? '收起' : '展开') + label} onClick={change}><HubIcon name="next" size={14}/></button>
  }
  function sub(s: Section) {
    const branch = branches.includes(s)
    const open = !!expanded[s]
    return <div key={s}>
      <div className="ih-node" data-current={section === s}>
        <button className="ih-page-link" data-section={s} aria-label={s === 'today' ? sections[s] : undefined}
          aria-description={s === 'today' && props.today != null ? props.today + ' 只股票' : undefined}
          aria-current={section === s ? 'page' : undefined}
          onClick={() => {
            if (branch) setExpanded(old => ({ ...old, [s]: true }))
            enter(() => navigate(s))
          }}>
          <HubIcon name={s} size={16}/>{sections[s]}
          {s === 'today' && props.today != null && <small aria-hidden="true">{props.today}</small>}
        </button>
        {branch && disclosure(sections[s], s, open, () => setExpanded(old => ({ ...old, [s]: !open })))}
      </div>
      {branch && <div id={id + s} className="ih-objects" hidden={!open}>
        {open && <Entries {...props} section={s} select={next => enter(() => select(next))}/>}
      </div>}
    </div>
  }
  const toggleLabel = mobile ? '关闭导航' : icons ? '展开侧栏' : '收起侧栏'
  return <>
    {drawer && <div className="ih-drawer-shade" onClick={toggle}/>}
    <aside className="ih-nav" data-mode={mode} ref={panel} hidden={mobile && !drawer}
      aria-label="投研中枢导航" role={mobile ? 'dialog' : undefined} aria-modal={mobile || undefined}
      onKeyDown={e => {
        if (!drawer) return
        if (e.key === 'Escape') { e.stopPropagation(); toggle() }
        if (e.key === 'Tab') {
          const buttons = [...e.currentTarget.querySelectorAll('button')].filter(b => b.offsetWidth)
          const first = buttons[0], last = buttons.at(-1)
          if (e.target === (e.shiftKey ? first : last)) {
            e.preventDefault()
            ;(e.shiftKey ? last : first)?.focus()
          }
        }
      }}>
      <div className="ih-nav-head">
        {!icons && <strong>投研中枢</strong>}
        <button className="ih-toggle" aria-label={toggleLabel} aria-description={toggleLabel}
          aria-expanded={!icons} onClick={toggle}><HubIcon name={mobile ? 'close' : 'panel'} size={17}/></button>
      </div>
      <nav aria-label="投研中枢页面">
        {(Object.keys(monitorPages) as PageId[]).map(key => {
          const label = monitorPages[key]
          const open = opened === key
          const group = key !== 'research'
          return <div className="ih-workspace" key={key} data-workspace={key}>
            <div className="ih-area" data-current={page === key}>
              <button aria-label={label} aria-description={icons ? label : undefined}
                aria-current={page === key ? group ? 'true' : 'page' : undefined}
                onClick={() => {
                  setOpened(key)
                  enter(() => navigate(children[key][0]!, true))
                }}>
                <HubIcon name={key} size={18}/>{!icons && label}
              </button>
              {group && !icons && disclosure(label, key, open, () => setOpened(open ? null : key))}
            </div>
            {group && !icons && <div id={id + key} hidden={!open}>{open && children[key].map(sub)}</div>}
          </div>
        })}
      </nav>
      <button className="ih-nav-settings" aria-label="投研中枢设置" aria-description="投研中枢设置"
        onClick={e => {
          const trigger = drawer ? panel.current?.closest('.ih-shell')?.querySelector<HTMLElement>('.ih-drawer-trigger') : null
          if (drawer) toggle()
          props.onSettings(trigger ?? e.currentTarget)
        }}><GearIcon size={17}/>{!icons && '中枢设置'}</button>
    </aside>
  </>
}

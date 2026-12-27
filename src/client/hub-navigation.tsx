import * as React from 'react'
import { children, parent, sections, type Hub, type Location, type Plan, type Section } from './hub-model.ts'
import { boardChoices, monitorPages, type MonitorPreferences, type PageId } from './monitor-preferences.ts'
import { keys } from './daily-model.ts'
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
  today?: number
}

const branches: Section[] = ['board', 'performance']

// 侧栏沿用树形文字目录，窄屏快捷栏补充规则图标和统计。
export function planButton({ plan, selected, onSelect, counts, hint, tab=false }: {
  plan: Pick<Plan, 'id' | 'ruleId' | 'name' | 'enabled'>
  selected: boolean
  onSelect: () => void
  counts?: React.ReactNode
  tab?: boolean
  hint?: string
}) {
  const { id, ruleId, name, enabled } = plan
  const label = enabled ? name : name + '（暂停）'
  const icon = !enabled ? 'pause'
    : ruleId === 'volumeMove' ? 'candles'
    : ruleId === 'steadyRise' ? 'trend'
    : ruleId === 'drawdownRepair' ? 'recovery' : 'creation'
  return (
    <button
      type="button"
      key={id}
      className={tab ? 'ih-plan-choice' : 'ih-object'}
      aria-pressed={selected}
      aria-label={tab ? undefined : label}
      aria-description={hint ?? label}
      onClick={() => { if (!selected) onSelect() }}
    >
      {tab ? (
        <span className="ih-plan-name">
          <HubIcon name={icon} />
          <strong>{name}</strong>
        </span>
      ) : <strong>{name}</strong>}
      {!enabled && <span className="ds-monitor-sr-only">（暂停）</span>}
      {counts}
    </button>
  )
}

// 这里只展示目录。展开目录不切路由，也不发查询。
function Entries({ hub, options, section, select }: Pick<Props, 'hub' | 'options' | 'section' | 'select'>) {
  if (!hub) return null
  const { catalog, route } = hub
  const active = section === route.section
  const plans = new Map(catalog.plans.map((p) => [p.id, p]))
  const choices = boardChoices(
    {
      ...options,
      hidden: [
        ...options.hidden,
        ...catalog.plans.filter((p) => catalog.preferences[p.id]?.favorite === false).map((p) => p.id),
      ],
    },
    [...plans.keys()].filter((id) => !keys.includes(id)),
  )
  const comparison = section === 'performance' && (route.tab === 'compare' || route.tab === 'compared')
  const plan = (id: string) => {
    const p = plans.get(id)
    if (!p) return null
    return planButton({
      plan: p,
      selected: active && !comparison && hub.plan.id === id,
      onSelect: () => select({ section, planId: id }),
    })
  }
  return (
    <>
      <div className="ih-board-tabs">{choices.tabs.map(plan)}</div>
      {choices.more.map(plan)}
      <button className="ih-library-link" onClick={() => select({ section: 'plans' })}>
        查看全部方案
        <HubIcon name="open" size={13} />
      </button>
    </>
  )
}

// 同库列表只有一个返回目标。跨库或从其他业务页进入时，两种返回操作并列。
export function LibraryLinks({ hub }: { hub: Hub }) {
  const { origin, route, catalog } = hub
  const separate =
    origin &&
    (origin.section !== route.section ||
      (origin.detail && (origin.detail !== route.detail || origin.version !== route.version)))
  const source =
    origin?.detail &&
    (origin.section === 'plans'
      ? catalog.plans.find((p) => p.id === origin.detail)?.name
      : origin.section === 'rules' || origin.section === 'metrics'
        ? catalog[origin.section].find(
            (r) => r.id === origin.detail && (!origin.version || r.version === origin.version),
          )?.name
        : undefined)
  const list = route.section === 'plans' ? '方案' : route.section === 'rules' ? '规则' : '指标'
  return (
    <div className="ih-library-links">
      {origin && separate && (
        <button type="button" onClick={hub.back}>
          <HubIcon name="prev" size={15} />
          回到{source || sections[origin.section]}
        </button>
      )}
      <button type="button" onClick={hub.showList}>
        <HubIcon name="board" size={15} />
        查看全部{list}
      </button>
    </div>
  )
}

export function OriginLink({ hub }: { hub: Hub }) {
  const { origin, route } = hub
  if (!origin || (origin.section === route.section && parent(route.section) === 'creation')) return null
  const label =
    origin.tab === 'compared'
      ? '比较结果'
      : origin.section === 'review' && route.section === 'review'
        ? '批次列表'
        : origin.section === 'tracking' && route.section === 'tracking'
          ? origin.batchId
            ? '原跟踪批次'
            : '跟踪列表'
          : sections[origin.section]
  return (
    <button type="button" className="ih-origin-link" onClick={hub.back}>
      <HubIcon name="prev" size={14} />
      回到{label}
    </button>
  )
}

export function HubNavigation(props: Props) {
  const { page, section, mode, drawer, toggle, navigate } = props
  const icons = mode === 'icons'
  const mobile = mode === 'drawer'
  const [expanded, setExpanded] = React.useState<Partial<Record<PageId | Section, boolean>>>({
    board: true,
    performance: true,
    [page]: true,
    [section]: true,
  })
  function flip(key: PageId | Section) {
    setExpanded((old) => ({ ...old, [key]: !old[key] }))
  }
  const panel = React.useRef<HTMLElement>(null)
  const id = React.useId()
  const target =
    props.hub?.route.detail ??
    (section === 'board' || section === 'performance' ? props.hub?.route.planId : undefined)
  React.useLayoutEffect(() => {
    // 路由切换成功后才展开目标路径，取消离开编辑页时保持目录原样。
    setExpanded((old) => {
      if (old[page] && (!branches.includes(section) || old[section])) return old
      return { ...old, [page]: true, [section]: true }
    })
  }, [page, section, target])
  React.useLayoutEffect(() => {
    const nav = panel.current
    if (!drawer || !nav) return
    const trigger = nav.closest('.ih-shell')?.querySelector<HTMLButtonElement>('.ih-drawer-trigger')
    nav.querySelector<HTMLButtonElement>('.ih-toggle')?.focus({ preventScroll: true })
    return () => trigger?.focus({ preventScroll: true })
  }, [drawer])
  React.useLayoutEffect(() => {
    if (icons || (mobile && !drawer)) return
    const nav = panel.current
    const selected =
      nav?.querySelector<HTMLElement>('.ih-object[aria-pressed=true]') ??
      nav?.querySelector<HTMLElement>('.ih-page-link[aria-current=page]')
    selected?.scrollIntoView({ block: 'nearest' })
  }, [section, target, mode, drawer, page, !!props.hub, expanded[section], expanded[page]])
  function disclosure(label: string, key: PageId | Section) {
    const open = !!expanded[key]
    return (
      <button
        className="ih-disclose"
        aria-expanded={open}
        aria-controls={id + key}
        aria-label={(open ? '收起' : '展开') + label}
        onClick={() => flip(key)}
      >
        <HubIcon name="next" size={14} />
      </button>
    )
  }
  function sub(s: Section) {
    const branch = branches.includes(s)
    const open = !!expanded[s]
    return (
      <div key={s}>
        <div className="ih-node" data-current={section === s}>
          <button
            className="ih-page-link"
            data-section={s}
            aria-label={s === 'today' ? sections[s] : undefined}
            aria-description={s === 'today' && props.today != null ? props.today + ' 只股票' : undefined}
            aria-current={section === s ? 'page' : undefined}
            aria-expanded={branch ? open : undefined}
            aria-controls={branch ? id + s : undefined}
            onClick={() => {
              if (branch && section === s) flip(s)
              else navigate(s)
            }}
          >
            <HubIcon name={s} size={16} />
            {sections[s]}
            {s === 'today' && props.today != null && <small aria-hidden="true">{props.today}</small>}
          </button>
          {branch && disclosure(sections[s], s)}
        </div>
        {branch && (
          <div id={id + s} className="ih-objects" hidden={!open}>
            {open && <Entries {...props} section={s} />}
          </div>
        )}
      </div>
    )
  }
  const toggleLabel = mobile ? '关闭导航' : icons ? '展开侧栏' : '收起侧栏'
  return (
    <>
      {drawer && <div className="ih-drawer-shade" onClick={toggle} />}
      <aside
        className="ih-nav"
        data-mode={mode}
        ref={panel}
        hidden={mobile && !drawer}
        aria-label="投研中枢导航"
        role={mobile ? 'dialog' : undefined}
        aria-modal={mobile || undefined}
        onKeyDown={(e) => {
          if (!drawer) return
          if (e.key === 'Escape') {
            e.stopPropagation()
            toggle()
          }
          if (e.key === 'Tab') {
            const buttons = [...e.currentTarget.querySelectorAll('button')].filter((b) => b.offsetWidth)
            const first = buttons[0],
              last = buttons.at(-1)
            if (e.target === (e.shiftKey ? first : last)) {
              e.preventDefault()
              ;(e.shiftKey ? last : first)?.focus()
            }
          }
        }}
      >
        <div className="ih-nav-head">
          {!icons && <strong>投研中枢</strong>}
          <button
            className="ih-toggle"
            aria-label={toggleLabel}
            aria-description={toggleLabel}
            aria-expanded={!icons}
            onClick={toggle}
          >
            <HubIcon name={mobile ? 'close' : 'panel'} size={17} />
          </button>
        </div>
        <nav aria-label="投研中枢页面">
          {(Object.keys(monitorPages) as PageId[]).map((key) => {
            const label = monitorPages[key]
            const open = !!expanded[key]
            const group = key !== 'research'
            return (
              <div className="ih-workspace" key={key} data-workspace={key}>
                <div className="ih-area" data-current={page === key}>
                  <button
                    aria-label={label}
                    aria-description={icons ? label : undefined}
                    aria-current={page === key ? (group ? 'true' : 'page') : undefined}
                    aria-expanded={group && !icons ? open : undefined}
                    aria-controls={group && !icons ? id + key : undefined}
                    onClick={() => {
                      if (icons) toggle()
                      if (group && key === page) {
                        if (icons) setExpanded((old) => ({ ...old, [key]: true }))
                        else flip(key)
                        return
                      }
                      navigate(children[key][0]!, true)
                    }}
                  >
                    <HubIcon name={key} size={18} />
                    {!icons && label}
                  </button>
                  {group && !icons && disclosure(label, key)}
                </div>
                {group && !icons && (
                  <div id={id + key} hidden={!open}>
                    {open && children[key].map(sub)}
                  </div>
                )}
              </div>
            )
          })}
        </nav>
        <button
          className="ih-nav-settings"
          aria-label="投研中枢设置"
          aria-description="投研中枢设置"
          onClick={(e) => props.onSettings(e.currentTarget)}
        >
          <GearIcon size={17} />
          {!icons && '中枢设置'}
        </button>
      </aside>
    </>
  )
}

import * as React from 'react'

import {
  MAX_CANDIDATE_SEARCH_CHARS, type CandidateFilters, type CandidateScope, type CandidateSelectionKind, type CandidateState,
} from '../contracts/api.ts'
import { CandidateCalendar } from './candidate-calendar.tsx'
import { GearIcon } from './icons.tsx'
import { candidateScopeLabel } from './labels.ts'

export const DEFAULT_CANDIDATE_FILTERS: CandidateFilters = {
  importDate: null, selectionKinds: ['first', 'repeat'], scopes: ['unprocessed', 'processed'], observation: 'all',
}

const panels = { date: '日期', filters: '筛选', search: '查找', manage: '管理' } as const
type Panel = keyof typeof panels
type Mode = 'card' | 'list'
type Scope = CandidateScope | 'all'
type Kind = CandidateSelectionKind | 'all'
type FilterDraft = {
  scope: Scope
  kind: Kind
  observation: CandidateFilters['observation']
  result: CandidateState | null
}

const defaultDraft: FilterDraft = { scope: 'all', kind: 'all', observation: 'all', result: null }
const scopes: Scope[] = ['all', 'unprocessed', 'processed']
const icons = {
  list: 'M9 6h11M9 12h11M9 18h11M4 6h.1M4 12h.1M4 18h.1',
  card: 'M3 5h18v14H3zM9 5v14m3-9h6m-6 4h5',
  date: 'M3 5h18v16H3zM7 3v4m10-4v4M3 10h18m-13 4h2m4 0h2m-8 4h2',
  filters: 'M3 5h18l-7 8v5l-4 2v-7L3 5z',
  search: 'M16 10.5a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0Zm-1 4.5 4 4',
}

/** 「管理」和全局次级入口同用一个齿轮，不再用三点。 */
function ToolIcon({ name }: { name: Panel | Mode }): React.ReactElement {
  if (name === 'manage') return <GearIcon size={18} />
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={icons[name]} />
  </svg>
}

function Choices<T extends string | null>(props: {
  label: string
  options: ReadonlyArray<readonly [T, string]>
  value: T
  onChange: (value: T) => void
  initialFocus?: boolean
}): React.ReactElement {
  return <fieldset className="ds-candidate-filter-group">
    <legend>{props.label}</legend>
    <div className="ds-filter-switch">
      {props.options.map(([value, label]) => <button key={label} type="button" aria-pressed={props.value === value}
        data-initial-focus={props.initialFocus && props.value === value || undefined}
        onClick={() => props.onChange(value)}
      >{label}</button>)}
    </div>
  </fieldset>
}

function OtherFilters(props: { applied: FilterDraft; onApply: (value: FilterDraft) => void }): React.ReactElement {
  const [draft, setDraft] = React.useState(props.applied)
  return <>
    <Choices<Scope> label="处理范围" value={draft.scope} initialFocus
      options={scopes.map((scope) => [scope, candidateScopeLabel(scope)])}
      onChange={(scope) => setDraft({ ...draft, scope, result: scope === 'unprocessed' ? null : draft.result })}
    />
    <Choices<Kind> label="入选情况" value={draft.kind}
      options={[[ 'all', '全部' ], ['first', '首次入选'], ['repeat', '再次入选']]}
      onChange={(kind) => setDraft({ ...draft, kind })}
    />
    <Choices<CandidateFilters['observation']> label="观察关系" value={draft.observation}
      options={[[ 'all', '全部' ], ['member', '在观察组'], ['nonmember', '未在观察组']]}
      onChange={(observation) => setDraft({ ...draft, observation })}
    />
    {draft.scope === 'unprocessed' ? null : <Choices<CandidateState | null> label="上次决定" value={draft.result}
      options={[[null, '全部'], ['dismissed', '暂不关注'], ['cleared', '已清理']]}
      onChange={(result) => setDraft({ ...draft, result })}
    />}
    <div className="ds-candidate-tool-footer">
      <button type="button" onClick={() => setDraft(defaultDraft)}>重置</button>
      <button type="button" className="ds-candidate-apply" onClick={() => props.onApply(draft)}>应用</button>
    </div>
  </>
}

interface CandidateToolbarProps {
  active: boolean
  ready: boolean
  busy: boolean
  mode: Mode
  filters: CandidateFilters
  latestDate?: string
  rangeSupported: boolean
  result: CandidateState | null
  search: string
  canResetSort: boolean
  canCleanup: boolean
  canReclassify: boolean
  onMode: (mode: Mode) => void
  onDate: (start: string | null, end: string | null) => void
  onFilters: (filters: Omit<CandidateFilters, 'importDate' | 'importDateEnd'>, result: CandidateState | null) => void
  onSearch: (search: string) => void
  onResetSort: () => void
  onCleanup: () => void
  onReclassify: () => void
}

export function CandidateToolbar(props: CandidateToolbarProps): React.ReactElement {
  const [open, setOpen] = React.useState<Panel | null>(null)
  const [search, setSearch] = React.useState('')
  const [confirmCleanup, setConfirmCleanup] = React.useState(false)
  const root = React.useRef<HTMLDivElement>(null)
  const panel = React.useRef<HTMLDivElement>(null)
  const panelId = React.useId()
  const scope = props.filters.scopes.length === 1 ? props.filters.scopes[0] ?? 'all' : 'all'
  const kind = props.filters.selectionKinds.length === 1 ? props.filters.selectionKinds[0] ?? 'all' : 'all'
  const filterCount = Number(scope !== 'all') + Number(kind !== 'all')
    + Number(props.filters.observation !== 'all') + Number(props.result !== null)
  const { importDate: start, importDateEnd: end } = props.filters
  const range = Boolean(start && end && start !== end)
  const dateLabel = start ? range ? start + ' 至 ' + end : start : '全部日期'
  const dateValue = start ? range ? start.slice(5) + ' 至 ' + end?.slice(5) : start.slice(5) : ''

  React.useEffect(() => { if (!props.active) setOpen(null) }, [props.active])

  const close = React.useCallback((restoreFocus: boolean) => {
    if (restoreFocus && open) {
      root.current?.querySelector<HTMLButtonElement>('[data-candidate-tool="' + open + '"]')
        ?.focus({ preventScroll: true })
    }
    setOpen(null)
  }, [open])

  React.useLayoutEffect(() => {
    const toolbar = root.current, popup = panel.current
    if (!open || !toolbar || !popup) return
    const trigger = toolbar.querySelector('[data-candidate-tool="' + open + '"]')
    const place = () => {
      if (!trigger) return
      const left = trigger.getBoundingClientRect().left - toolbar.getBoundingClientRect().left
      popup.style.left = Math.max(8, Math.min(left, toolbar.clientWidth - popup.offsetWidth - 8)) + 'px'
    }
    place()
    popup.querySelector<HTMLElement>('[data-initial-focus]:not([disabled])')?.focus({ preventScroll: true })
    const observer = new ResizeObserver(place)
    observer.observe(toolbar)
    observer.observe(popup)
    return () => observer.disconnect()
  }, [open])

  React.useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) close(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && root.current?.contains(document.activeElement)) {
        event.preventDefault()
        close(true)
      }
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [close, open])

  const switchPanel = (next: Panel) => {
    if (next === open) { close(true); return }
    setSearch(props.search)
    setConfirmCleanup(false)
    setOpen(next)
  }
  const changeMode = (next: Mode) => { close(false); props.onMode(next) }
  const submitSearch = (value: string) => { close(true); props.onSearch(value.trim()) }
  const nextMode = props.mode === 'card' ? 'list' : 'card'
  const modeLabel = nextMode === 'list' ? '切换到列表，当前为卡片' : '切换到卡片，当前为列表'
  const trigger = (name: Panel, active = false, value = '', title: string = panels[name]) =>
    <button type="button" className="ds-candidate-tool" data-candidate-tool={name}
      data-active={active || undefined} title={title} aria-label={title} aria-expanded={open === name}
      aria-controls={open === name ? panelId : undefined} aria-haspopup="dialog"
      disabled={!props.ready || props.busy} onClick={() => switchPanel(name)}>
      <ToolIcon name={name} /><span>{panels[name]}</span>
      {value ? <small>{value}</small> : null}
    </button>

  return <div className="ds-candidate-toolbar" ref={root}
    onBlur={(event) => {
      if (open && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) close(false)
    }}>
    <div className="ds-candidate-tools" role="group" aria-label="候选工具栏">
      <div className="ds-filter-switch ds-candidate-view" role="group" aria-label="候选视图">
        <button type="button" aria-pressed={props.mode === 'list'} onClick={() => changeMode('list')}>列表</button>
        <button type="button" aria-pressed={props.mode === 'card'} onClick={() => changeMode('card')}>卡片</button>
      </div>
      <button type="button" className="ds-candidate-tool ds-candidate-view-compact" aria-label={modeLabel}
        title={modeLabel} onClick={() => changeMode(nextMode)}><ToolIcon name={props.mode} /></button>
      {trigger('date', Boolean(start), dateValue, '日期，' + dateLabel)}
      {trigger('filters', filterCount > 0, filterCount ? String(filterCount) : '', filterCount ? '筛选，已有 ' + filterCount + ' 项生效' : '筛选')}
      {trigger('search', Boolean(props.search), '', props.search ? '查找，当前关键词 ' + props.search : '查找')}
      {trigger('manage')}
    </div>
    {!open ? null : <div id={panelId} ref={panel} className="ds-candidate-popover" data-panel={open}
      role="dialog" aria-label={panels[open]}>
      {open === 'manage' ? null : <h3>{open === 'date' ? '日期筛选' : open === 'search' ? '查找候选' : panels[open]}</h3>}
      {open === 'date' ? <CandidateCalendar start={start} end={end ?? null} latest={props.latestDate} rangeSupported={props.rangeSupported}
        onApply={(from, to) => { close(true); props.onDate(from, to) }} /> : null}
      {open === 'filters' ? <OtherFilters applied={{ scope, kind, observation: props.filters.observation, result: props.result }}
        onApply={(value) => {
          close(true)
          props.onFilters({
            scopes: value.scope === 'all' ? DEFAULT_CANDIDATE_FILTERS.scopes : [value.scope],
            selectionKinds: value.kind === 'all' ? DEFAULT_CANDIDATE_FILTERS.selectionKinds : [value.kind],
            observation: value.observation,
          }, value.result)
        }} /> : null}
      {open === 'search' ? <form className="ds-candidate-search" role="search"
        onSubmit={(event) => { event.preventDefault(); submitSearch(search) }}>
        <input type="search" data-initial-focus aria-label="按名称或代码查找" placeholder="按名称或代码查找"
          maxLength={MAX_CANDIDATE_SEARCH_CHARS} value={search} onChange={(event) => setSearch(event.target.value)} />
        {props.search ? <button type="button" onClick={() => submitSearch('')}>清除查找</button> : null}
        <button type="submit" className="ds-candidate-apply" aria-label="查找候选">查找</button>
      </form> : null}
      {open === 'manage' && !confirmCleanup ? <div className="ds-candidate-manage">
        <button type="button" data-initial-focus disabled={!props.canResetSort}
          onClick={() => { close(true); props.onResetSort() }}>恢复队列顺序</button>
        <button type="button" data-initial-focus disabled={!props.canReclassify}
          onClick={() => { close(true); props.onReclassify() }}>重新归类</button>
        <button type="button" className="ds-candidate-confirm" data-initial-focus disabled={!props.canCleanup || range}
          onClick={() => setConfirmCleanup(true)}>清理待归类池</button>
        {range ? <p>当前筛选为多日区间，请切换到单日或全部日期后清理。</p> : null}
      </div> : null}
      {open === 'manage' && confirmCleanup ? <>
        <h3>清理待归类池</h3>
        <p>将把{start ? '导入日 ' + start + ' 的' : '整个'}待归类池中的候选标为「已清理」。导入、来源与处理记录都会保留。</p>
        <div className="ds-candidate-tool-footer">
          <button type="button" ref={(element) => element?.focus({ preventScroll: true })} onClick={() => close(true)}>取消</button>
          <button type="button" className="ds-candidate-confirm" disabled={!props.canCleanup || range}
            onClick={() => { close(true); props.onCleanup() }}>确认清理</button>
        </div>
      </> : null}
    </div>}
  </div>
}

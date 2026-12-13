/**
 * 候选归类工具栏：列表/卡片、日期、筛选、查找、管理、摘要。
 *
 * 五个状态按 Q24 多选取并集，再与日期、观察关系取交集；查找只作用于当前工作队列；
 * 「管理」里的三项批量操作按 Q31 只处理当前勾选的股票，并显示可处理数量；「摘要」
 * 按 Q10 显示当前队列统计与全库历史积压，积压总数与两个分类都是直接入口。
 * @module client/candidate-toolbar
 */

import * as React from 'react'

import {
  CANDIDATE_STATES,
  MAX_CANDIDATE_SEARCH_CHARS,
  type CandidateAction,
  type CandidateBacklog,
  type CandidateFilters,
  type CandidateRoundCounts,
  type CandidateSort,
  type CandidateState,
} from '../contracts/api.ts'
import { batchActionLabel, type BatchCandidateAction } from './candidate-actions.ts'
import { CandidateCalendar } from './candidate-calendar.tsx'
import { GearIcon } from './icons.tsx'
import { candidateStateName } from './labels.ts'

export const DEFAULT_CANDIDATE_FILTERS: CandidateFilters = {
  states: [...CANDIDATE_STATES], observation: 'all', importDate: null, library: false, backlog: false,
}

const panels = { date: '日期', filters: '筛选', search: '查找', manage: '管理', summary: '摘要' } as const
type Panel = keyof typeof panels
type Mode = 'card' | 'list'
type FilterDraft = {
  states: CandidateState[]
  observation: CandidateFilters['observation']
}
export type CandidateSummary = { queue: CandidateRoundCounts; backlog: CandidateBacklog }
export type BacklogEntry = 'all' | 'pending' | 'later'

const defaultDraft: FilterDraft = { states: [...CANDIDATE_STATES], observation: 'all' }
const icons = {
  list: 'M9 6h11M9 12h11M9 18h11M4 6h.1M4 12h.1M4 18h.1',
  card: 'M3 5h18v14H3zM9 5v14m3-9h6m-6 4h5',
  date: 'M3 5h18v16H3zM7 3v4m10-4v4M3 10h18m-13 4h2m4 0h2m-8 4h2',
  filters: 'M3 5h18l-7 8v5l-4 2v-7L3 5z',
  search: 'M16 10.5a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0Zm-1 4.5 4 4',
  summary: 'M4 5h16v14H4zM8 15V9m4 6V7m4 8v-4',
}

/** 「管理」和全局次级入口同用一个齿轮，不再用三点。 */
function ToolIcon({ name }: { name: Panel | Mode }): React.ReactElement {
  if (name === 'manage') return <GearIcon size={18} />
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={icons[name]} />
  </svg>
}

function Choices<T extends string>(props: {
  label: string
  options: ReadonlyArray<readonly [T, string] | readonly [T, string, string]>
  value: T
  onChange: (value: T) => void
}): React.ReactElement {
  return <fieldset className="ds-candidate-filter-group">
    <legend>{props.label}</legend>
    <div className="ds-filter-switch">
      {props.options.map(([value, label]) => <button key={label} type="button" aria-pressed={props.value === value}
        onClick={() => props.onChange(value)}
      >{label}</button>)}
    </div>
  </fieldset>
}

function States(props: { value: CandidateState[]; onChange: (value: CandidateState[]) => void }): React.ReactElement {
  return <fieldset className="ds-candidate-filter-group">
    <legend>归类状态（可多选）</legend>
    <div className="ds-filter-switch">
      {CANDIDATE_STATES.map((state) => {
        const selected = props.value.includes(state)
        return <button key={state} type="button" aria-pressed={selected}
          onClick={() => props.onChange(selected
            ? props.value.filter((item) => item !== state)
            : CANDIDATE_STATES.filter((item) => item === state || props.value.includes(item)))}
        >{candidateStateName(state)}</button>
      })}
    </div>
    {props.value.length === 0 ? <p>至少保留一项归类状态。</p> : null}
  </fieldset>
}

function FilterPanel(props: {
  applied: CandidateFilters
  onApply: (filters: Partial<CandidateFilters>) => void
}): React.ReactElement {
  const [draft, setDraft] = React.useState<FilterDraft>({
    states: [...props.applied.states], observation: props.applied.observation,
  })
  return <>
    <States value={draft.states} onChange={(states) => setDraft({ ...draft, states })} />
    <Choices<CandidateFilters['observation']> label="观察关系" value={draft.observation}
      options={[['all', '全部'], ['member', '在观察组'], ['nonmember', '未在观察组']]}
      onChange={(observation) => setDraft({ ...draft, observation })}
    />
    <div className="ds-candidate-tool-footer">
      <button type="button" onClick={() => setDraft(defaultDraft)}>重置</button>
      <button type="button" className="ds-candidate-apply" disabled={draft.states.length === 0}
        onClick={() => props.onApply({ states: draft.states, observation: draft.observation })}>应用</button>
    </div>
  </>
}

function SummaryPanel(props: {
  summary: CandidateSummary
  onBacklog: (entry: BacklogEntry) => void
}): React.ReactElement {
  const queue = props.summary.queue
  const backlog = props.summary.backlog
  const progress = Math.round(queue.progress * 100)
  const entry = (label: string, count: number, kind: BacklogEntry): React.ReactElement =>
    <button type="button" className="ds-candidate-summary-entry" onClick={() => props.onBacklog(kind)}>
      <span>{label}</span><strong>{count}</strong><span aria-hidden="true">›</span>
    </button>
  return <>
    <section className="ds-candidate-summary" aria-label="当前工作队列统计">
      <h3>当前工作队列</h3>
      <p className="ds-candidate-summary-progress">
        已归类 {queue.processed} / 共 {queue.total} 只 · 完成进度 {progress}%
      </p>
      <dl>
        <div><dt>待决定（未查看）</dt><dd>{queue.pendingUnviewed}</dd></div>
        <div><dt>待决定（已查看）</dt><dd>{queue.pendingViewed}</dd></div>
        <div><dt>稍后处理</dt><dd>{queue.later}</dd></div>
        <div><dt>已归类</dt><dd>{queue.processed}</dd></div>
      </dl>
    </section>
    <section className="ds-candidate-summary" aria-label="历史积压">
      <h3>
        历史积压
        <span className="ds-candidate-summary-count" data-warn={backlog.warn || undefined}
          title={backlog.warn ? `超过 ${backlog.threshold} 只` : undefined}>{backlog.total}</span>
      </h3>
      <p className="ds-observation-note">
        最近一次有效入选早于今天（{backlog.today}）且仍待归类的全库证券；今日再次入选的不计入。
      </p>
      <div className="ds-candidate-summary-list">
        {entry('历史积压总计', backlog.total, 'all')}
        {entry('待决定', backlog.pending, 'pending')}
        {entry('稍后处理', backlog.later, 'later')}
      </div>
      <p className="ds-observation-note">点击入口按对应全库范围替换当前工作队列。</p>
    </section>
  </>
}

interface CandidateToolbarProps {
  active: boolean
  ready: boolean
  busy: boolean
  mode: Mode
  filters: CandidateFilters
  latestDate?: string
  search: string
  sort: CandidateSort
  summary: CandidateSummary | null
  selectionCount: number
  batchCounts: Record<'reclassify' | 'later' | 'clear', number>
  canResetSort: boolean
  onMode: (mode: Mode) => void
  onDate: (start: string | null, end: string | null) => void
  onFilters: (filters: Partial<CandidateFilters>) => void
  onSearch: (search: string) => void
  onResetSort: () => void
  onBatch: (action: BatchCandidateAction) => void
  onBacklog: (entry: BacklogEntry) => void
}

export function CandidateToolbar(props: CandidateToolbarProps): React.ReactElement {
  const [open, setOpen] = React.useState<Panel | null>(null)
  const [search, setSearch] = React.useState('')
  const root = React.useRef<HTMLDivElement>(null)
  const panel = React.useRef<HTMLDivElement>(null)
  const panelId = React.useId()
  const filterCount = Number(props.filters.states.length !== CANDIDATE_STATES.length)
    + Number(props.filters.observation !== 'all')
  const { importDate: start, importDateEnd: end } = props.filters
  const range = Boolean(start && end && start !== end)
  // 摘要入口生成的整库/历史积压范围没有日期，仍需在工具栏显示已生效的范围（Q10）。
  const scopeLabel = props.filters.backlog ? '历史积压'
    : props.filters.library ? '全库'
      : start ? range ? start + ' 至 ' + end : start : '最近有效导入日'
  const dateValue = props.filters.backlog || props.filters.library
    ? scopeLabel
    : start ? range ? start.slice(5) + ' 至 ' + end?.slice(5) : start.slice(5) : ''
  const backlog = props.summary?.backlog ?? null
  const batchCounts = props.batchCounts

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
      {trigger('date', Boolean(start) || props.filters.library || props.filters.backlog, dateValue, '日期，' + scopeLabel)}
      {trigger('filters', filterCount > 0, filterCount ? String(filterCount) : '', filterCount ? '筛选，已有 ' + filterCount + ' 项生效' : '筛选')}
      {trigger('search', Boolean(props.search), '', props.search ? '查找，当前关键词 ' + props.search : '查找')}
      {trigger('manage')}
      <span className="ds-candidate-summary-tool">
        {trigger('summary', backlog?.warn === true, '', backlog === null ? '摘要' : '摘要，全库历史积压 ' + backlog.total + ' 只')}
        {backlog === null ? null : (
          <span className="ds-candidate-summary-badge" data-warn={backlog.warn || undefined}
            aria-hidden="true">{backlog.total}</span>
        )}
      </span>
    </div>
    {!open ? null : <div id={panelId} ref={panel} className="ds-candidate-popover" data-panel={open}
      role="dialog" aria-label={panels[open]}>
      {open === 'manage' || open === 'summary' ? null
        : <h3>{open === 'date' ? '日期筛选' : open === 'search' ? '查找候选' : panels[open]}</h3>}
      {open === 'date' ? <CandidateCalendar start={start} end={end ?? null} latest={props.latestDate}
        rangeSupported onApply={(from, to) => { close(true); props.onDate(from, to) }} /> : null}
      {open === 'filters' ? <FilterPanel applied={props.filters}
        onApply={(filters) => { close(true); props.onFilters(filters) }} /> : null}
      {open === 'search' ? <form className="ds-candidate-search" role="search"
        onSubmit={(event) => { event.preventDefault(); submitSearch(search) }}>
        <input type="search" data-initial-focus aria-label="在当前工作队列中按名称或代码查找"
          placeholder="在当前工作队列中查找" maxLength={MAX_CANDIDATE_SEARCH_CHARS} value={search}
          onChange={(event) => setSearch(event.target.value)} />
        {props.search ? <button type="button" onClick={() => submitSearch('')}>清除查找</button> : null}
        <button type="submit" className="ds-candidate-apply" aria-label="查找候选">查找</button>
      </form> : null}
      {open === 'manage' ? <div className="ds-candidate-manage">
        <p className="ds-observation-note">批量操作只作用于当前勾选的股票（支持跨页全选），没有可处理项时不可用。</p>
        <button type="button" data-initial-focus disabled={!props.canResetSort}
          onClick={() => { close(true); props.onResetSort() }}>恢复队列顺序</button>
        {(['reclassify', 'later', 'clear'] as const).map((action) => (
          <button key={action} type="button" disabled={batchCounts[action] === 0 || props.busy}
            onClick={() => { close(true); props.onBatch(action) }}>
            {batchActionLabel[action]}（{batchCounts[action]}）
          </button>
        ))}
        {props.selectionCount === 0 ? <p>先在列表里勾选股票。</p> : null}
      </div> : null}
      {open === 'summary' && props.summary !== null ? <SummaryPanel summary={props.summary}
        onBacklog={(entry) => { close(true); props.onBacklog(entry) }} /> : null}
      {open === 'summary' && props.summary === null ? <p className="ds-observation-note">摘要读取中…</p> : null}
    </div>}
  </div>
}

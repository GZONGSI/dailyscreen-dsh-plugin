/**
 * 候选列表：固定名单的一页、勾选、排序与行内/右键操作。
 *
 * 列表内点击股票名称或行正文都直接定位并打开详情（Q34）；勾选框、行内按钮和齿轮
 * 不触发定位。行内与右键动作按当前状态给出（Q4/Q32），批量动作只统计勾选里符合
 * 条件的股票（Q31）。同名按钮与 Core 的状态门共用同一份规则投影。
 * @module client/candidate-list
 */

import * as React from 'react'

import type { CandidateAction, CandidateRow, CandidateSort, CandidateSortColumn } from '../contracts/api.ts'
import {
  batchEligible, candidateControlText, candidateControls, type BatchCandidateAction, type CandidateRowAction,
} from './candidate-actions.ts'
import { GearIcon, SortArrow } from './icons.tsx'
import { candidateStateLabel, candidateStateTone, candidateViewedLabel } from './labels.ts'
import { badge, numeric, note, table, td, th } from './theme.ts'

export interface CandidateListProps {
  rows: CandidateRow[]
  currentId: string | null
  selection: ReadonlyMap<string, CandidateRow>
  allSelected: boolean
  sort: CandidateSort
  active: boolean
  loading: boolean
  actionBlocked: boolean
  scrollRef: React.MutableRefObject<HTMLDivElement | null>
  /** 点击名称或行正文：定位并打开详情。 */
  onOpen: (candidateId: string) => void
  onAction: (candidate: CandidateRow, action: CandidateRowAction, anchor: HTMLElement | DOMRect) => void
  onBatch: (action: BatchCandidateAction, rows: CandidateRow[], selectedCount: number) => void
  onRefresh: (row: CandidateRow) => void
  refreshing: boolean
  onCopy: (text: string) => void
  onClear: () => void
  onToggle: (candidateId: string, shift: boolean) => void
  onToggleAll: () => void
  onSort: (column: CandidateSortColumn) => void
}

const SORTABLE: { key: CandidateSortColumn; label: string }[] = [
  { key: 'name', label: '证券' },
  { key: 'code', label: '代码' },
  { key: 'lastSelectedOn', label: '最近导入日期' },
  { key: 'close', label: '收盘价' },
  { key: 'changePct', label: '涨跌幅' },
  { key: 'state', label: '处理状态' },
  { key: 'observed', label: '已观察' },
  { key: 'sourceCount', label: '导入批次' },
]
const headingCell: React.CSSProperties = { ...th, padding: 'var(--ds-candidate-cell-padding)', textAlign: 'center' }
const bodyCell: React.CSSProperties = {
  ...td, padding: 'var(--ds-candidate-cell-padding)', verticalAlign: 'middle', textAlign: 'center',
}

interface MenuTarget {
  candidateId: string
  trigger: HTMLElement
  x: number
  y: number
  context: boolean
}

interface MenuItem {
  label: string
  run: (anchor: DOMRect) => void
  disabled?: boolean
}

export function CandidateList(props: CandidateListProps): React.ReactElement {
  const some = props.selection.size > 0
  const selectAllRef = React.useRef<HTMLInputElement>(null)
  const menu = React.useRef<HTMLDivElement>(null)
  const menuId = React.useId()
  const [target, setTarget] = React.useState<MenuTarget | null>(null)
  const menuRow = props.rows.find((candidate) => candidate.candidateId === target?.candidateId)
  const supportsNewSorts = props.rows.some((row) => row.close !== undefined)
  const blocked = props.loading || props.actionBlocked

  React.useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = some && !props.allSelected
  }, [some, props.allSelected])

  React.useLayoutEffect(() => {
    const popup = menu.current
    if (!popup) return
    if (!target || !menuRow || !props.active) {
      if (popup.matches(':popover-open')) popup.hidePopover()
      if (target) setTarget(null)
      return
    }
    if (!popup.matches(':popover-open')) popup.showPopover()
    popup.style.left = Math.max(8, Math.min(target.x, window.innerWidth - popup.offsetWidth - 8)) + 'px'
    popup.style.top = Math.max(8, Math.min(target.y, window.innerHeight - popup.offsetHeight - 8)) + 'px'
    const first = popup.querySelector<HTMLElement>('button:not(:disabled)') ?? popup
    first.focus({ preventScroll: true })
  }, [target, menuRow, props.active])

  React.useEffect(() => {
    const popup = menu.current
    if (!popup) return
    const clearAfterDismiss = () => { if (!popup.matches(':popover-open')) setTarget(null) }
    popup.addEventListener('toggle', clearAfterDismiss)
    return () => popup.removeEventListener('toggle', clearAfterDismiss)
  }, [])

  const closeMenu = (restoreFocus: boolean) => {
    if (menu.current?.matches(':popover-open')) menu.current.hidePopover()
    setTarget(null)
    if (restoreFocus) target?.trigger.focus({ preventScroll: true })
  }

  const openContext = (row: CandidateRow, trigger: HTMLElement, x: number, y: number) =>
    setTarget({ candidateId: row.candidateId, trigger, x, y, context: true })

  const actionItem = (row: CandidateRow, action: CandidateRowAction): MenuItem => ({
    label: candidateControlText(row, action),
    disabled: blocked,
    run: anchor => props.onAction(row, action, anchor),
  })

  const checked = target?.context && menuRow && props.selection.has(menuRow.candidateId) && props.selection.size > 1
    ? [...props.selection.values()] : []
  const batch = (action: BatchCandidateAction): MenuItem => {
    const rows = batchEligible(action, checked)
    const label = action === 'reclassify' ? '批量重新归类' : action === 'later' ? '批量稍后处理' : '批量清理'
    return {
      label: `${label}（${rows.length}）`,
      disabled: blocked || rows.length === 0,
      run: () => props.onBatch(action, rows, checked.length),
    }
  }
  const menuItems: MenuItem[] = checked.length > 0 ? [
    batch('reclassify'),
    batch('later'),
    batch('clear'),
    { label: '复制所选代码', run: () => props.onCopy(checked.map((row) => row.code).join('\n')) },
    { label: '取消选择', disabled: blocked, run: props.onClear },
  ] : menuRow ? [
    { label: '查看证券卡', disabled: props.loading, run: () => props.onOpen(menuRow.candidateId) },
    ...candidateControls(menuRow).filter((action) => action !== 'newNote' && action !== 'allNotes')
      .map((action) => actionItem(menuRow, action)),
    ...(target?.context ? [actionItem(menuRow, 'newNote')] : []),
    actionItem(menuRow, 'allNotes'),
    { label: '单股更新', disabled: blocked || props.refreshing, run: () => props.onRefresh(menuRow) },
    { label: '复制代码', run: () => props.onCopy(menuRow.code) },
    { label: '复制名称', run: () => props.onCopy(menuRow.name) },
  ] : []

  return (<>
    <div ref={props.scrollRef} aria-busy={props.loading} data-candidate-list="" tabIndex={-1}
      onScroll={() => { if (target) closeMenu(false) }}>
      <table style={table}>
        <thead>
          <tr>
            <th style={headingCell} scope="col" data-column="check">
              <input ref={selectAllRef} type="checkbox" aria-label="全选当前筛选结果"
                checked={props.allSelected} disabled={props.rows.length === 0 || props.loading} onChange={props.onToggleAll} />
            </th>
            {SORTABLE.map(({ key, label }) => {
              const direction = props.sort.column === key ? props.sort.direction : null
              return <th key={key} scope="col" style={headingCell} data-column={key}
                aria-sort={direction ? direction === 'asc' ? 'ascending' : 'descending' : undefined}>
                {!supportsNewSorts && ['close', 'changePct', 'observed'].includes(key) ? label :
                  <button type="button" className="ds-candidate-sort" aria-label={`按${label}排序`} onClick={() => props.onSort(key)}>
                    {label}{direction ? <SortArrow order={direction === 'asc' ? 'ascending' : 'descending'} /> : null}
                  </button>}
              </th>
            })}
            <th style={headingCell} scope="col" data-column="actions">操作</th>
          </tr>
        </thead>
        <tbody>
          {props.rows.map((row) => {
            const selected = props.selection.has(row.candidateId)
            const current = row.candidateId === props.currentId
            const controls = candidateControls(row)
            return (
              <tr key={row.candidateId} data-candidate-id={row.candidateId}
                data-current={current || undefined} data-batch-selected={selected || undefined}
                aria-current={current || undefined} aria-selected={selected} tabIndex={0}
                onClick={() => { if (!blocked) props.onOpen(row.candidateId) }}
                onContextMenu={(event) => {
                  event.preventDefault()
                  const trigger = event.currentTarget.querySelector<HTMLElement>('[data-candidate-actions]:enabled') ?? event.currentTarget
                  const rect = trigger.getBoundingClientRect()
                  openContext(row, trigger, event.clientX || rect.left, event.clientY || rect.bottom)
                }}
                onKeyDown={(event) => {
                  if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                    event.preventDefault()
                    if (!blocked) props.onOpen(row.candidateId)
                    return
                  }
                  if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
                  event.preventDefault()
                  const trigger = event.target as HTMLElement
                  const rect = trigger.getBoundingClientRect()
                  openContext(row, trigger, rect.left, rect.bottom)
                }}>
                <td style={bodyCell} data-column="check">
                  <input type="checkbox" aria-label={`选择 ${row.name}（${row.code}）`}
                    checked={selected} disabled={props.loading}
                    onClick={(event) => { event.stopPropagation(); props.onToggle(row.candidateId, event.shiftKey) }}
                    onChange={() => undefined} />
                </td>
                <td style={bodyCell} data-column="name">
                  <button type="button" className="ds-candidate-row-button" disabled={props.loading} data-open-candidate=""
                    aria-label={`打开 ${row.name}（${row.code}）卡片`} aria-description={row.name}
                    onClick={(event) => { event.stopPropagation(); props.onOpen(row.candidateId) }}>
                    {row.name}
                  </button>
                </td>
                <td style={{ ...bodyCell, ...numeric }} data-column="code">{row.code}</td>
                <td style={bodyCell} data-column="lastSelectedOn">{row.matchedSelectedOn ?? row.lastSelectedOn ?? '—'}</td>
                <td style={bodyCell} data-column="close" aria-description={row.quoteTradeDate ?? undefined}>
                  {row.close == null ? '—' : row.close.toFixed(2)}
                </td>
                <td style={bodyCell} data-column="changePct" aria-description={row.quoteTradeDate ?? undefined}
                  data-tone={row.changePct == null || row.changePct === 0 ? undefined : row.changePct > 0 ? 'rise' : 'fall'}>
                  {row.changePct == null ? '—' : (row.changePct > 0 ? '+' : '') + row.changePct.toFixed(2) + '%'}
                </td>
                <td style={bodyCell} data-column="state">
                  <span style={{ ...badge(candidateStateTone(row.state)), padding: '2px 4px' }}>
                    {candidateStateLabel(row.state)}
                  </span>
                  <span className="ds-candidate-viewed" data-viewed={row.viewed === true}>
                    {candidateViewedLabel(row.viewed)}
                  </span>
                </td>
                <td style={bodyCell} data-column="observed">{row.observed ? '已观察' : '—'}</td>
                <td style={bodyCell} data-column="sourceCount">{row.sourceCount}</td>
                <td style={bodyCell} data-column="actions">
                  <div className="ds-candidate-row-actions">
                    {controls.map((action) => (
                      <button key={action} type="button" className="ds-candidate-row-button" data-row-action={action} aria-haspopup={action === 'observe' || action === 'leave' ? 'dialog' : undefined}
                        disabled={blocked}
                        onClick={(event) => { event.stopPropagation(); props.onAction(row, action, event.currentTarget) }}>
                        {candidateControlText(row, action)}
                      </button>
                    ))}
                    <button type="button" className="ds-candidate-row-button" data-candidate-actions=""
                      aria-haspopup="menu" aria-label={`${row.name}（${row.code}）更多操作`}
                      aria-expanded={target?.candidateId === row.candidateId && !target.context}
                      aria-controls={menuId} disabled={props.loading}
                      onClick={(event) => {
                        event.stopPropagation()
                        if (target?.trigger === event.currentTarget && !target.context) { closeMenu(true); return }
                        const rect = event.currentTarget.getBoundingClientRect()
                        setTarget({ candidateId: row.candidateId, trigger: event.currentTarget, x: rect.right - 172, y: rect.bottom + 4, context: false })
                      }}>
                      <GearIcon size={14} />
                    </button>
                  </div>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      {props.rows.length === 0 ? <p style={{ ...note, padding: '8px 12px' }}>没有符合筛选条件的证券。</p> : null}
    </div>
    <div ref={menu} id={menuId} {...{ popover: 'auto' }} data-candidate-menu="" tabIndex={-1} role="menu"
      aria-label={checked.length > 0 ? '批量操作' : menuRow ? `${menuRow.name}的证券操作` : '证券操作'}
      onKeyDown={(event) => {
        if (event.key === 'Escape' || event.key === 'Tab') {
          if (event.key === 'Escape') event.preventDefault()
          closeMenu(true)
          return
        }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
        event.preventDefault()
        const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
        const index = items.findIndex((element) => element === document.activeElement)
        const step = event.key === 'ArrowUp' ? -1 : 1
        const next = event.key === 'Home' ? 0 : event.key === 'End' || (index < 0 && step < 0)
          ? items.length - 1 : (index + step + items.length) % items.length
        items[next]?.focus()
      }}>
      {menuRow ? <strong>{checked.length > 0 ? `已选 ${checked.length} 只` : `${menuRow.name} · ${menuRow.code}`}</strong> : null}
      {menuItems.map((item) => <button type="button" key={item.label} role="menuitem" tabIndex={-1} disabled={item.disabled}
        onClick={event => {
          const anchor = event.currentTarget.getBoundingClientRect()
          closeMenu(true)
          item.run(anchor)
        }}>{item.label}</button>)}
    </div>
  </>)
}

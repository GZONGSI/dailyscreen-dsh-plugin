/**
 * 候选列表：勾选与队列位置分开显示，当前证券与批量勾选互不覆盖。
 *
 * 行点击选择当前证券，名称按钮打开卡片。勾选框只改批量选择。Shift 连选以最近一次
 * 点击为锚点，勾选全部只作用于当前筛选结果。排序请求发回服务端，本地不复制规则。
 * @module client/candidate-list
 */

import * as React from 'react'

import type { CandidateRow, CandidateSort, CandidateSortColumn } from '../contracts/api.ts'
import { candidateControlLabel, candidateControls, type CandidateControl, type CandidateRowPanelAction } from './candidate-actions.ts'
import { candidateStateLabel, candidateStateTone } from './labels.ts'
import { badge, button, color, mono, note, row, stack, table, td, th } from './theme.ts'

export interface CandidateListProps {
  rows: CandidateRow[]
  currentId: string | null
  selection: ReadonlyMap<string, CandidateRow>
  allSelected: boolean
  sort: CandidateSort
  loading: boolean
  actionBlocked: boolean
  scrollRef: React.MutableRefObject<HTMLDivElement | null>
  onSelect: (candidateId: string) => void
  onOpen: (candidateId: string) => void
  onAction: (candidate: CandidateRow, action: CandidateControl | CandidateRowPanelAction) => void
  onToggle: (candidateId: string, shift: boolean) => void
  onToggleAll: () => void
  onSort: (column: CandidateSortColumn) => void
}

const SORTABLE: { key: CandidateSortColumn; label: string }[] = [
  { key: 'name', label: '股票' },
  { key: 'code', label: '代码' },
  { key: 'lastSelectedOn', label: '最近入选' },
  { key: 'sourceCount', label: '来源' },
  { key: 'state', label: '状态' },
]

function sortMark(sort: CandidateSort, column: CandidateSortColumn): string {
  if (sort.column !== column) return ''
  return sort.direction === 'asc' ? ' ↑' : ' ↓'
}

export function CandidateList(props: CandidateListProps): React.ReactElement {
  const some = props.selection.size > 0
  const selectAllRef = React.useRef<HTMLInputElement>(null)
  const menu = React.useRef<HTMLDialogElement>(null)
  const menuTitle = React.useId()
  const [menuId, setMenuId] = React.useState<string | null>(null)
  const menuRow = props.rows.find((candidate) => candidate.candidateId === menuId)

  React.useEffect(() => {
    if (selectAllRef.current !== null) selectAllRef.current.indeterminate = some && !props.allSelected
  }, [some, props.allSelected])

  return (<>
    <div
      ref={props.scrollRef}
      style={{ maxHeight: '62vh', overflow: 'auto', border: `1px solid ${color.border}`, borderRadius: 8 }}
      aria-busy={props.loading}
      data-candidate-list=""
      tabIndex={-1}
    >
      <table style={table}>
        <thead>
          <tr>
            <th style={{ ...th, width: 28 }}>
              <input
                ref={selectAllRef}
                type="checkbox"
                aria-label="全选当前筛选结果"
                checked={props.allSelected}
                disabled={props.rows.length === 0 || props.loading}
                onChange={props.onToggleAll}
              />
            </th>
            {SORTABLE.map((column) => (
              <th key={column.key} style={th}>
                <button
                  type="button"
                  style={{ ...button(false), padding: 0, border: 'none', background: 'transparent', color: 'inherit', fontSize: 12 }}
                  onClick={() => props.onSort(column.key)}
                  aria-label={`按${column.label}排序`}
                >
                  {column.label}
                  {sortMark(props.sort, column.key)}
                </button>
              </th>
            ))}
            <th style={th} scope="col">操作</th>
          </tr>
        </thead>
        <tbody>
          {props.rows.map((row) => {
            const selected = props.selection.has(row.candidateId)
            const current = row.candidateId === props.currentId
            return (
              <tr
                key={row.candidateId}
                data-candidate-id={row.candidateId}
                data-current={current ? 'true' : undefined}
                data-batch-selected={selected ? 'true' : undefined}
                aria-current={current ? 'true' : undefined}
                aria-selected={selected}
                onClick={() => { if (!props.loading) props.onSelect(row.candidateId) }}
                style={{
                  cursor: 'pointer',
                  background: current ? color.surface2 : selected ? color.surface : 'transparent',
                  boxShadow: current ? `inset 3px 0 0 ${color.accent}` : undefined,
                }}
              >
                <td style={td} onClick={(event) => event.stopPropagation()}>
                  <input
                    type="checkbox"
                    aria-label={`选择 ${row.name}（${row.code}）`}
                    checked={selected}
                    disabled={props.loading}
                    onClick={(event) => {
                      event.stopPropagation()
                      props.onToggle(row.candidateId, event.shiftKey)
                    }}
                    onChange={() => undefined}
                  />
                </td>
                <td style={{ ...td, fontWeight: current ? 600 : 400 }}>
                  <button type="button" disabled={props.loading} data-open-candidate=""
                    aria-label={`打开 ${row.name}（${row.code}）卡片`}
                    title={current ? '打开当前候选卡片' : '临时查看（不改变队列位置）'}
                    style={{ ...button(false), padding: 0, border: 'none', textAlign: 'left' }}
                    onClick={(event) => {
                      event.stopPropagation()
                      props.onOpen(row.candidateId)
                    }}>
                    {row.name}
                  </button>
                  {current ? <span style={{ ...note, marginLeft: 6 }}>当前</span> : null}
                </td>
                <td style={{ ...td, ...mono }}>{row.code}</td>
                <td style={td}>{row.lastSelectedOn ?? '—'}</td>
                <td style={td}>{row.sourceCount}</td>
                <td style={td}>
                  <span style={badge(candidateStateTone(row.state))}>{candidateStateLabel(row.state, row.viewedAt)}</span>
                </td>
                <td style={td} onClick={(event) => event.stopPropagation()}>
                  <button type="button" aria-haspopup="dialog" aria-label={`${row.name}（${row.code}）快捷归类`} data-candidate-actions=""
                    style={button(false)} disabled={props.loading || props.actionBlocked} onClick={() => {
                      setMenuId(row.candidateId)
                      menu.current?.showModal()
                    }}>
                    操作
                  </button>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      {props.rows.length === 0 ? <p style={{ ...note, padding: '10px 12px' }}>没有符合筛选条件的股票。</p> : null}
    </div>
    <dialog ref={menu} aria-labelledby={menuTitle} data-candidate-menu="" onClose={() => setMenuId(null)}
      style={{ maxWidth: 'calc(100% - 32px)', borderRadius: 10, color: color.text, border: `1px solid ${color.borderStrong}`, background: color.surface }}>
      <div style={stack}>
        <div style={{ ...row, justifyContent: 'space-between' }}>
          <strong id={menuTitle}>{menuRow === undefined ? '快捷归类' : `${menuRow.name}（${menuRow.code}）`}</strong>
          <button type="button" style={button(false)} onClick={() => menu.current?.close()}>取消</button>
        </div>
        {menuRow === undefined ? null : (
          <div style={row}>
            <button type="button" style={button(false)} onClick={() => {
              menu.current?.close()
              props.onOpen(menuRow.candidateId)
            }}>查看股票卡</button>
            {candidateControls(menuRow).filter(({ unavailable }) => unavailable === undefined).map(({ action }) => (
              <button key={action} type="button" style={button(false, action === 'dismiss')} disabled={props.loading || props.actionBlocked}
                onClick={() => {
                  menu.current?.close()
                  props.onAction(menuRow, action)
                }}>
                {candidateControlLabel[action]}
              </button>
            ))}
            <button type="button" style={button(false)} onClick={() => { menu.current?.close(); props.onAction(menuRow, 'newNote') }}>新增笔记</button>
            <button type="button" style={button(false)} onClick={() => { menu.current?.close(); props.onAction(menuRow, 'allNotes') }}>查看全部笔记</button>
          </div>
        )}
      </div>
    </dialog>
  </>)
}

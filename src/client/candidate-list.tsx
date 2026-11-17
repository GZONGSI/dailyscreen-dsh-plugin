/**
 * 候选列表：勾选与队列位置分开显示，当前证券与批量勾选互不覆盖。
 *
 * 行点击打开详情（服务端记录浏览步骤）；勾选框只改批量选择。Shift 连选以最近一次
 * 点击为锚点，勾选全部只作用于当前筛选结果。排序请求发回服务端，本地不复制规则。
 * @module client/candidate-list
 */

import * as React from 'react'

import type { CandidateRow, CandidateSort, CandidateSortColumn, CandidateState } from '../contracts/api.ts'
import { candidateStateLabel } from './labels.ts'
import { badge, button, color, mono, note, table, td, th } from './theme.ts'

export interface CandidateListProps {
  rows: CandidateRow[]
  currentId: string | null
  selection: ReadonlySet<string>
  sort: CandidateSort
  loading: boolean
  scrollRef: React.MutableRefObject<HTMLDivElement | null>
  onSelect: (candidateId: string) => void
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

/** 候选行状态的徽标色调：待办醒目，已处理安静。 */
function stateTone(state: CandidateState): 'ok' | 'warn' | 'idle' {
  if (state === 'pending' || state === 'later') return 'warn'
  if (state === 'observed') return 'ok'
  return 'idle'
}

export function CandidateList(props: CandidateListProps): React.ReactElement {
  const all = props.rows.length > 0 && props.rows.every((row) => props.selection.has(row.candidateId))
  const some = props.rows.some((row) => props.selection.has(row.candidateId))
  const selectAllRef = React.useRef<HTMLInputElement>(null)

  React.useEffect(() => {
    if (selectAllRef.current !== null) selectAllRef.current.indeterminate = some && !all
  }, [some, all])

  return (
    <div
      ref={props.scrollRef}
      style={{ maxHeight: '62vh', overflow: 'auto', border: `1px solid ${color.border}`, borderRadius: 8 }}
      aria-busy={props.loading}
      data-candidate-list=""
    >
      <table style={table}>
        <thead>
          <tr>
            <th style={{ ...th, width: 28 }}>
              <input
                ref={selectAllRef}
                type="checkbox"
                aria-label="全选当前筛选结果"
                checked={all}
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
            <th style={th}>队位</th>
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
                onClick={() => props.onSelect(row.candidateId)}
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
                  {row.name}
                  {current ? <span style={{ ...note, marginLeft: 6 }}>当前</span> : null}
                </td>
                <td style={{ ...td, ...mono }}>{row.code}</td>
                <td style={td}>{row.lastSelectedOn ?? '—'}</td>
                <td style={td}>{row.sourceCount}</td>
                <td style={td}>
                  <span style={badge(stateTone(row.state))}>{candidateStateLabel(row.state, row.viewedAt)}</span>
                </td>
                <td style={{ ...td, color: color.muted }}>{row.queueOrder}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
      {props.rows.length === 0 ? <p style={{ ...note, padding: '10px 12px' }}>没有符合筛选条件的股票。</p> : null}
    </div>
  )
}

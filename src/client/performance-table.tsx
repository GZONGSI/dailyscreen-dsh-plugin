import * as React from 'react'
import { fmt } from './daily-model.ts'
import type { Measure, OpenGroup } from './performance-model.ts'

export const ratio = (a: number | null, b: number) => (b && a != null ? fmt((a * 100) / b) : '—')
export const exclusions = (m: { excluded: Record<string, number> }) =>
  Object.entries(m.excluded)
    .map(([reason, n]) => reason + ' ' + n)
    .join(' · ')

export function Measures({
  title,
  rows,
  open,
  context,
}: {
  title: string
  rows: { name: string; measure: Measure; action?: React.ReactNode; selected?: boolean }[]
  open: OpenGroup
  context?: string
}) {
  return (
    <div className="db-scroll ps-table">
      <table aria-label={title}>
        <thead>
          <tr>
            <th>{title}</th>
            <th>有效 / 总数</th>
            <th>去重证券</th>
            <th>涨跌中位</th>
            <th>上涨占比</th>
            <th>相对中位</th>
            <th>回撤幅度中位</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ name, measure: m, action, selected }, i) => {
            const link = (value: string | number) => (
              <button
                className="db-link"
                disabled={!m.total}
                onClick={() => open((context ? context + ' · ' : '') + name, m.group)}
              >
                {value}
              </button>
            )
            return (
              <tr key={i} data-current={selected}>
                <th>
                  {name} {action}
                </th>
                <td>
                  {link(m.count + ' / ' + m.total)}
                  {exclusions(m) && <small>{exclusions(m)}</small>}
                </td>
                <td>{link(m.securities)}</td>
                <td>{link(fmt(m.median, '%', true))}</td>
                <td>{link(ratio(m.positive, m.count))}</td>
                <td>
                  {link(fmt(m.relative, ' 点', true))}
                  <small>{m.relativeCount} 有效</small>
                </td>
                <td>{link(fmt(m.medianDrawdown))}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

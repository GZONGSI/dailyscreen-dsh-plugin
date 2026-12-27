import * as React from 'react'
import { fmt } from './daily-model.ts'
import { ColumnOptions, MissingReadings } from './performance-breakdown.tsx'
import { Measures } from './performance-table.tsx'
import type { ChangePerformance, OpenGroup, Report } from './performance-model.ts'

function Capacity({ value, change }: { value: number; change: ChangePerformance }) {
  const [draft, setDraft] = React.useState(String(value))
  const n = Number(draft)
  const valid = Number.isSafeInteger(n) && n > 0
  return (
    <>
      <label>
        每天前 N 只{' '}
        <input
          aria-label="排序每日名额"
          type="number"
          min={1}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
      </label>
      <button disabled={!valid || n === value} onClick={() => change({ capacity: n })}>
        应用名额
      </button>
      {!valid && <small>名额须为正整数</small>}
    </>
  )
}

export function RankingPanel({
  report,
  open,
  change,
}: {
  report: Report
  open: OpenGroup
  change: ChangePerformance
}) {
  const r = report.ranking
  if (!r) return null
  if ('reason' in r)
    return (
      <section className="ps-section">
        <p>{r.reason}</p>
        <MissingReadings report={report} />
        <button onClick={() => change({ view: 'overview' })}>查看基础表现</button>
      </section>
    )
  const cap = r.capacity
  const labels = [
    '前 ' + cap + ' 名',
    '第 ' + (cap + 1) + ' 至 ' + cap * 2 + ' 名',
    '第 ' + (cap * 2 + 1) + ' 名起',
  ]
  const sequence = (dir: string) => (dir === 'asc' ? '升序' : '降序')
  return (
    <>
      <section className="ps-section">
        <div className="db-line">
          <b>验证每日排序 · 后 {report.primary} 日</b>
          <span>
            默认按{r.default.name}（{r.default.unit}）{sequence(r.defaultDirection)}
          </span>
        </div>
        <div className="db-tools">
          <label>
            对照读数{' '}
            <select
              aria-label="排序对照读数"
              value={r.alternative.id}
              onChange={(e) => change({ rankBy: e.target.value, direction: r.direction })}
            >
              <ColumnOptions columns={report.columns.filter((c) => c.numeric)} />
            </select>
          </label>
          <select
            aria-label="对照排序方向"
            value={r.direction}
            onChange={(e) =>
              change({ rankBy: r.alternative.id, direction: e.target.value === 'asc' ? 'asc' : 'desc' })
            }
          >
            <option value="desc">降序</option>
            <option value="asc">升序</option>
          </select>
          <Capacity value={cap} change={change} />
        </div>
        {r.warning && <p>{r.warning}</p>}
        <MissingReadings report={report} />
        <small>
          在当日{report.list === 'matched' ? '全部符合' : '信号'}筛选结果中先取前 {cap}{' '}
          名，再查后续。空值排后，缺价和未到期保留名额。
        </small>
        <div className="db-line">
          <b>对照减默认 · 涨跌中位差 {fmt(r.delta, ' 个百分点', true)}</b>
          {r.delta == null && <small>至少一侧没有有效样本</small>}
        </div>
        <Measures
          title="同额入选"
          open={open}
          rows={[
            { name: '默认前 ' + cap, measure: r.before[0]! },
            { name: '对照前 ' + cap, measure: r.after[0]! },
            { name: '重合', measure: r.kept },
            { name: '换入', measure: r.added },
            { name: '换出', measure: r.removed },
          ]}
        />
      </section>
      <section className="ps-section">
        <Measures
          title="每日排名分层"
          open={open}
          rows={labels.flatMap((label, i) => [
            { name: '默认 · ' + label, measure: r.before[i]! },
            { name: '对照 · ' + label, measure: r.after[i]! },
          ])}
        />
        <div className="db-scroll ps-table ps-periods">
          <table aria-label="逐日排名">
            <thead>
              <tr>
                <th>判定日</th>
                <th>候选</th>
                <th>各取</th>
                <th>重合</th>
                <th>换入 / 换出</th>
                <th>查看完整顺序</th>
              </tr>
            </thead>
            <tbody>
              {r.days.map((d) => (
                <tr key={d.date}>
                  <th>{d.date}</th>
                  <td>{d.total}</td>
                  <td>{d.selected}</td>
                  <td>{d.same}</td>
                  <td>
                    {d.added} / {d.added}
                  </td>
                  <td>
                    {(['before', 'after'] as const).map((k) => {
                      const label = k === 'before' ? '默认排名' : '对照排名'
                      return (
                        <button
                          key={k}
                          className="db-link"
                          disabled={!d.total}
                          onClick={() => open(d.date + ' · ' + label, d[k])}
                        >
                          {label}
                        </button>
                      )
                    })}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  )
}

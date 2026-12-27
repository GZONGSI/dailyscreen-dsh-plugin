import * as React from 'react'
import { fmt } from './daily-model.ts'
import { exclusions, Measures, ratio } from './performance-table.tsx'
import type { ChangePerformance, PerformanceOptions, Report, OpenGroup } from './performance-model.ts'

type Props = { report: Report; change: ChangePerformance; open: OpenGroup; options: PerformanceOptions }
const terms = { day: '日', week: '周', month: '月' } as const

export function PeriodTrend({ report, options, open, change }: Props) {
  const unit = options.unit ?? 'week'
  const rows = report.periods
  const max = Math.max(0.01, ...rows.map((r) => Math.abs(r.measure.median ?? 0)))
  const scope = report.list === 'matched' ? '全部符合' : '当日信号'
  return (
    <section className="ps-section" data-block="periods">
      <div className="db-line">
        <h3>
          分期趋势{' '}
          <small>
            按判定日 · {scope} · 后 {report.primary} 日
          </small>
        </h3>
        <div className="db-segment">
          {(Object.keys(terms) as (keyof typeof terms)[]).map((k) => (
            <button key={k} aria-pressed={unit === k} onClick={() => change({ unit: k })}>
              按{terms[k]}
            </button>
          ))}
        </div>
      </div>
      <div className="db-scroll ps-table ps-periods">
        <table aria-label="分期趋势">
          <thead>
            <tr>
              <th>判定区间</th>
              <th>涨跌中位</th>
              <th>有效 / 总数</th>
              <th>上涨占比</th>
              <th>相对中位</th>
              <th>回撤幅度</th>
              <th>信号 / 符合</th>
              <th>覆盖天数</th>
              <th>排除项</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ start, end, days, covered, matches, signals, measure: m }) => {
              const name = start === end ? start : start.slice(5) + ' 至 ' + end.slice(5)
              const enter = () => open(scope + ' · ' + start + (start === end ? '' : ' 至 ' + end), m.group)
              const sign = Math.sign(m.median ?? 0)
              return (
                <tr key={start}>
                  <th>
                    <button
                      className="db-link"
                      disabled={!m.total}
                      onClick={enter}
                      aria-description={start + ' 至 ' + end}
                    >
                      {name}
                    </button>
                  </th>
                  <td>
                    <button className="db-link ps-trend" disabled={!m.total} onClick={enter} data-sign={sign}>
                      <i>
                        <b style={{ width: (Math.abs(m.median ?? 0) * 50) / max + '%' }} />
                      </i>
                      {fmt(m.median, '%', true)}
                    </button>
                  </td>
                  <td>
                    <button className="db-link" disabled={!m.total} onClick={enter}>
                      {m.count} / {m.total}
                    </button>
                  </td>
                  <td>{ratio(m.positive, m.count)}</td>
                  <td>{fmt(m.relative, ' 点', true)}</td>
                  <td>{fmt(m.medianDrawdown)}</td>
                  <td>{covered ? signals + ' / ' + matches : '—'}</td>
                  <td>
                    {covered} / {days}
                  </td>
                  <td>
                    <small>{!covered ? '未发布' : !m.total ? '无样本' : exclusions(m) || '无'}</small>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </section>
  )
}

export const targets = { gain: '首次触及涨幅', drop: '首次达到回撤幅度', recovery: '本轮收复前高' }
export function Follow({ report, options, open, change }: Props) {
  const [gain, setGain] = React.useState(String(options.gain ?? 5))
  const [drop, setDrop] = React.useState(String(options.drop ?? 5))
  const [selected, select] = React.useState<keyof typeof targets>('gain')
  const active = report.follow?.find((f) => f.id === selected)
  if (!active) return null
  return (
    <section className="ps-section" data-block="follow">
      <div className="db-line">
        <h3>
          信号后续{' '}
          <small>
            {report.list === 'matched' ? '全部符合' : '当日信号'} · 后 {report.primary} 日
          </small>
        </h3>
        <div className="db-tools">
          <label>
            涨幅{' '}
            <input
              aria-label="首次涨幅门槛"
              type="number"
              min="0"
              step="any"
              value={gain}
              onChange={(e) => setGain(e.target.value)}
            />{' '}
            %
          </label>
          <label>
            回撤幅度{' '}
            <input
              aria-label="首次回撤门槛"
              type="number"
              min="0"
              max="100"
              step="any"
              value={drop}
              onChange={(e) => setDrop(e.target.value)}
            />{' '}
            %
          </label>
          <button
            disabled={!(+gain > 0 && +drop > 0 && +drop <= 100)}
            onClick={() => change({ gain: +gain, drop: +drop })}
          >
            应用目标
          </button>
        </div>
      </div>
      <div className="db-tools">
        {report.follow?.map((f) => (
          <button key={f.id} aria-pressed={selected === f.id} onClick={() => select(f.id)}>
            {targets[f.id]}
            {f.target == null ? '' : ' ' + f.target + '%'}
          </button>
        ))}
        {active.medianDays != null && <small>达到用时中位 {active.medianDays} 个交易日</small>}
      </div>
      {!report.follow?.some((f) => f.id === 'recovery') && (
        <small>没有同一价格周期的明确前高与低点依据，不计算收复。</small>
      )}
      {!!active.rows.length ? (
        <Measures title="完整窗口内的结果" context={targets[selected]} rows={active.rows} open={open} />
      ) : (
        <small>当前名单没有可核对的信号。</small>
      )}
      <small>逐日按收盘价核对，回撤从判定日以来的最高收盘价起算。整窗不完整时单列原因。</small>
    </section>
  )
}

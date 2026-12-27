import * as React from 'react'
import { fmt, keys, origins, rules, states } from './daily-model.ts'
import { ratio, exclusions } from './performance-table.tsx'
import type { Report, Result, OpenGroup } from './performance-model.ts'

type Props = { report: Report; open: OpenGroup }
const unavailable = ['未到次日', '出范围或缺数据', '跨版不可比']
const labels: Record<string, string> = {
  classification: '信号触发时归类',
  streak: '连续符合 · 股日',
  gaps: '判定缺口',
  insufficient: '样本不足',
  uncertain: '信号未知',
}

export function Outcomes({ report, open }: Props) {
  const rows: [string, (r: Result) => string, ('relativeIds' | 'excludedIds')?][] = [
    ['有效样本 / 去重股票', (r) => r.count + ' / ' + r.stocks],
    ['平均涨跌', (r) => fmt(r.mean, '%', true)],
    ['涨跌中位', (r) => fmt(r.median, '%', true)],
    ['上涨占比', (r) => ratio(r.positive, r.count)],
    ['回撤幅度中位', (r) => fmt(r.medianDrawdown)],
    ['最差回撤幅度', (r) => fmt(r.worstDrawdown)],
    ['同期池中位', (r) => fmt(r.benchmark, '%', true), 'relativeIds'],
    ['相对中位 / 有效数', (r) => fmt(r.relative, ' 点', true) + ' / ' + r.relativeCount, 'relativeIds'],
    ['未到期与排除', (r) => exclusions(r) || '无', 'excludedIds'],
  ]
  return (
    <section className="ps-section">
      <h3>观察期对照</h3>
      <div className="db-scroll ps-table">
        <table>
          <thead>
            <tr>
              <th>完整收盘窗口</th>
              {Object.keys(report.performance).map((h) => (
                <th key={h}>后 {h} 日</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(([label, format, selection]) => (
              <tr key={label}>
                <th>{label}</th>
                {Object.entries(report.performance).map(([h, r]) => (
                  <td key={h}>
                    <button
                      className="db-link"
                      disabled={!r[selection ?? 'valid'].length}
                      onClick={() => open(h + ' 日 · ' + label, h + ':' + (selection ?? 'valid'), +h)}
                    >
                      {format(r)}
                    </button>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <small>
        基准取判定日完整范围，同日逐个样本减去该基准后再取中位。停牌、缺价排除整窗，观察期可重叠。
      </small>
    </section>
  )
}

export function CoverageGaps({ report, open, slice }: Props & { slice?: string }) {
  const short = slice === 'insufficient' || slice === 'unknown'
  return (
    <details open={short}>
      <summary>判定缺口与信号未知</summary>
      <div className="db-tools">
        {['insufficient', 'gaps', 'uncertain'].map((k) => (
          <div key={k} data-current={slice === k || (slice === 'unknown' && k === 'gaps')}>
            {labels[k]}　
            {!report.groups[k]
              ? '0'
              : Object.entries(report.groups[k]!).map(([name, ids]) => (
                  <span key={name}>
                    {name}{' '}
                    <button
                      className="db-link"
                      disabled={!ids.length}
                      onClick={() => open(name, k + ':' + name)}
                    >
                      {ids.length}
                    </button>{' '}
                  </span>
                ))}
          </div>
        ))}
      </div>
    </details>
  )
}

export function Coverage({ report, open, rule, slice }: Props & { rule: string; slice?: string }) {
  const days = report.days.filter((d) => !d.missing)
  const total = (field: 'subjects' | 'assessed' | 'matched' | 'changed') =>
    days.reduce((n, d) => n + d[field].length, 0)
  const data = report.days.map((d) => d[report.list] ?? [])
  const max = Math.max(1, ...data.map((ids) => ids.length))
  const bars = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    if (bars.current) bars.current.scrollLeft = bars.current.scrollWidth
  }, [report])
  const link = (title: string, key: string, n: number) => (
    <button className="db-link" disabled={!n} onClick={() => open(title, key)}>
      {n}
    </button>
  )
  return (
    <>
      <section className="ps-section">
        <h3>判定覆盖</h3>
        <div className="db-kpis">
          {(
            [
              ['范围股日', 'subjects'],
              ['可评估股日', 'assessed'],
              ['符合股日', 'matched'],
              ['信号次数', 'changed'],
            ] as const
          ).map(([label, field]) => (
            <div key={field}>
              {label}
              {link(label, field, total(field))}
            </div>
          ))}
          <div>
            区间符合率<b>{ratio(total('matched'), total('assessed'))}</b>
          </div>
          <div>触发信号的股票{link('触发信号的股票', 'changed', report.stocks)}</div>
          <div>
            重复股票{link('重复股票', 'repeat', new Set(report.repeat.map((i) => report.securities[i])).size)}
          </div>
        </div>
        <CoverageGaps report={report} open={open} slice={slice} />
      </section>
      <section className="ps-section">
        <h3>
          每日{report.list === 'matched' ? '符合' : '信号'}{' '}
          <small>虚线表示没有发布，0 表示发布后未命中</small>
        </h3>
        <div className="db-scroll" ref={bars}>
          <div className="db-bars">
            {report.days.map((d, i) => (
              <button
                key={d.date}
                disabled={!data[i]?.length}
                aria-description={d.date + ' ' + (d.missing ? '未发布' : data[i]!.length + ' 只')}
                onClick={() => open(d.date, d.date + ':' + report.list)}
              >
                {d.missing ? '—' : data[i]!.length}
                <i
                  className={d.missing ? 'gap' : ''}
                  style={{ height: d.missing ? 32 : Math.round((data[i]!.length / max) * 66) + 1 }}
                />
                {d.date.slice(5)}
              </button>
            ))}
          </div>
        </div>
        <details>
          <summary>每日构成、版本和覆盖</summary>
          {report.days.map((d) => (
            <div className="db-line" key={d.date}>
              {d.date}{' '}
              {d.missing ? (
                '未发布'
              ) : (
                <>
                  方案 v{d.version} · 规则 v{d.ruleVersion} · {origins[d.source] ?? '原发布'}
                  <span>
                    可评估 {link(d.date, d.date + ':assessed', d.assessed.length)}/
                    {link(d.date, d.date + ':subjects', d.subjects.length)}
                  </span>
                  <span>符合 {link(d.date, d.date + ':matched', d.matched.length)}</span>
                  <span>信号 {link(d.date, d.date + ':changed', d.changed.length)}</span>
                  {Object.entries(d.parts).map(([k, ids]) => (
                    <span key={k}>
                      {k} {link(d.date + ' ' + k, d.date + ':kind:' + k, ids.length)}
                    </span>
                  ))}
                  <small>{d.evaluationId}</small>
                </>
              )}
            </div>
          ))}
        </details>
      </section>
      <section className="ps-section">
        <details>
          <summary>本方案信号与其他内置方案同日符合</summary>
          <small>统一回算时，其他内置方案各自采用现行参数。</small>
          {keys
            .filter((k) => k !== rule)
            .map((k) => {
              const group = report.groups[k] ?? {},
                same = group['重叠']?.length ?? 0,
                unknown = group['未知']?.length ?? 0
              const known = total('changed') - unknown
              return (
                <div key={k} className="db-line">
                  {rules[k]} {link('同日重叠', k + ':重叠', same)} / {known} 可比 · {ratio(same, known)}　未知{' '}
                  {link('不可比', k + ':未知', unknown)}
                </div>
              )
            })}
        </details>
        <div className="db-panels">
          {Object.entries(report.groups)
            .filter(([k]) => !keys.includes(k) && !['insufficient', 'gaps', 'uncertain'].includes(k))
            .map(([k, group]) => {
              const duration = report.durations[k] ?? []
              const comparable = Object.entries(group)
                .filter(([n]) => !unavailable.includes(n))
                .flatMap(([, ids]) => ids)
              return (
                <article key={k}>
                  <h3>{labels[k] ?? k}</h3>
                  {k.endsWith('次日') && (
                    <small>
                      可比 {comparable.length}
                      {k === '趋势次日' &&
                        ' · 退出率 ' +
                          ratio(comparable.length - (group['持续']?.length ?? 0), comparable.length)}
                    </small>
                  )}
                  {Object.entries(group).map(([name, ids]) => (
                    <div className="db-line" key={name}>
                      <span>{states[name] ?? name}</span>
                      {k === 'classification' && (
                        <small>{new Set(ids.map((i) => report.securities[i])).size} 只</small>
                      )}
                      {link(name, k + ':' + name, ids.length)}
                      {k.endsWith('次日') &&
                        !unavailable.includes(name) &&
                        ratio(ids.length, comparable.length)}
                    </div>
                  ))}
                  {!!duration.length && (
                    <small>
                      平均耗时 {(duration.reduce((n, d) => n + d.days, 0) / duration.length).toFixed(1)}{' '}
                      个交易日
                    </small>
                  )}
                </article>
              )
            })}
        </div>
      </section>
    </>
  )
}

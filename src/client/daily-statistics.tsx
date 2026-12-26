import * as React from 'react'
import { HubReference } from './hub-reference.tsx'
import { periods, type MonitorPreferences } from './monitor-preferences.ts'
import { dailyRules } from './api.ts'
import { RuleDetail } from './daily-chart.tsx'
import { fmt, keys, origins, rules, states, type Board, type Filters, type Rule } from './daily-model.ts'

type Sample = {
  date: string
  securityId: string
  name: string
  version: number
  evaluationId?: string
  reason: string
  kind: string
}
type Day = {
  date: string
  version: number
  source: string
  missing?: boolean
  subjects: number[]
  assessed: number[]
  matched: number[]
  changed: number[]
  parts: Record<string, number[]>
}
type EventResult = {
  index: number
  excluded?: string
  gapDate?: string
  returnPct?: number
  drawdown?: number
  peak?: string
  valley?: string
  benchmark?: number
  relative?: number
  available?: number
  pool?: number
  endDate?: string
  startPrice?: number
  endPrice?: number
}
type Result = {
  valid: number[]
  relativeIds: number[]
  excludedIds: number[]
  count: number
  stocks: number
  positive: number
  mean: number
  median: number
  medianDrawdown: number
  worstDrawdown: number
  benchmark: number
  relative: number
  relativeCount: number
  excluded: Record<string, number>
}
type Report = {
  cursor: string
  securities: string[]
  days: Day[]
  start: string
  end: string
  stocks: number
  repeat: number[]
  warnings: string[]
  groups: Record<string, Record<string, number[]>>
  durations: Record<string, { index: number; days: number }[]>
  performance: Record<string, Result>
}
type List = { title: string; ids: number[]; horizon?: number }
type Page = {
  cursor: string
  progress?: { stage: string; done: number; total: number }
  chunk?: string
  next?: number
}
function release(ruleKey: Rule, cursor: string) {
  void dailyRules('statistics', { ruleKey, cursor, cancel: true }).catch(() => {})
}

const ratio = (a: number, b: number) => (b ? fmt((a * 100) / b) : '—')
const labels: Record<string, string> = {
  classification: '信号触发时归类',
  streak: '连续符合 · 股日',
  gaps: '不可评估股日',
  uncertain: '对照缺口',
}

export function DailyStatistics({
  replay, horizons, rememberDisplay,
  rule,
  date,
  period,
  start,
  filters,
  refresh,
  narrow,
  onChanged,
  active,
}: {
  rememberDisplay: (patch:Partial<MonitorPreferences>)=>void
  replay: boolean
  horizons: number[]
  rule: Rule
  date: string
  period: number
  start: string
  filters: Filters
  refresh: number
  narrow?: boolean
  onChanged?: () => void
  active: boolean
}) {
  const [selection, setSelection] = React.useState<number | 'current' | undefined>(replay ? 'current' : undefined)
  const [versions, setVersions] = React.useState<number[]>([])
  const version = selection === 'current' ? versions[0] : selection
  const [terms, setTerms] = React.useState(horizons)
  const [report, setReport] = React.useState<Report>()
  const [page, setPage] = React.useState<(Sample & { event?: EventResult })[]>([])
  const [progress, setProgress] = React.useState('')
  const cancel = React.useRef<() => void>(() => {})
  React.useEffect(() => {
    if (report) return () => release(rule, report.cursor)
  }, [report])
  const [error, setError] = React.useState('')
  const [list, setList] = React.useState<List>()
  const [focus, setFocus] = React.useState<Sample>()
  const [detail, setDetail] = React.useState<Board>()
  const [offset, setOffset] = React.useState(0)
  const dialog = React.useRef<HTMLDialogElement>(null)
  const [revision, reload] = React.useReducer((n: number) => n + 1, 0)
  const timeline = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    const el = timeline.current
    if (el) el.scrollLeft = el.scrollWidth
  }, [report])
  const [debounced, setDebounced] = React.useState(filters)
  React.useEffect(() => {
    const timer = setTimeout(() => setDebounced(filters), 200)
    return () => clearTimeout(timer)
  }, [filters])
  React.useEffect(() => {
    if (!active) return
    let ignore = false
    dailyRules<{ version: number; history: { version: number }[] }>('parameters', { ruleKey: rule })
      .then((data) => {
        if (!ignore) setVersions([data.version, ...data.history.map(h => h.version).reverse().filter(v => v !== data.version)])
      })
      .catch((e) => {
        if (!ignore) setError(String(e))
      })
    return () => {
      ignore = true
    }
  }, [active, refresh, rule, revision])
  React.useEffect(() => {
    if (!active || !date || (selection === 'current' && !version)) return
    // 样本索引只对打开弹窗时的那份统计有效。
    const modal = dialog.current
    if (modal?.open) {
      modal.addEventListener('close', reload, { once: true })
      return () => modal.removeEventListener('close', reload)
    }
    let ignore = false
    setError('')
    setReport(undefined)
    if (!period && !start) {
      setError('请选择统计起日')
      return
    }
    let cursor: string | undefined
    setProgress('')
    cancel.current = () => {
      ignore = true
      setError('统计已取消')
    }
    async function load() {
      let response = await dailyRules<Page>('statistics', {
        targetDate: date, ruleKey: rule, filters: debounced, horizons: terms,
        version, paged: true, ...(period ? { period } : { start }),
      })
      cursor = response.cursor
      let text = ''
      while (!ignore) {
        if (response.progress) {
          const { stage, done, total } = response.progress
          setProgress(stage + ' · ' + done + '/' + total)
        } else {
          text += response.chunk
          if (!response.next) {
            setReport({ ...JSON.parse(text), cursor })
            cursor = undefined // 交由报表持有，弹窗关闭前仍可查样本。
            return
          }
        }
        response = await dailyRules<Page>('statistics', { ruleKey: rule, cursor, offset: response.next })
      }
    }
    void load().catch((e) => {
      if (!ignore) setError(String(e))
    }).finally(() => {
      if (cursor) release(rule, cursor)
    })
    return () => {
      ignore = true
    }
  }, [active, rule, date, debounced, period, start, terms, version, selection, refresh, revision])
  React.useEffect(() => {
    if (!report || !list) return
    let ignore = false
    setPage([])
    dailyRules<{ rows: (Sample & { event?: EventResult })[] }>('statistics', {
      ruleKey: rule, cursor: report.cursor, indices: list.ids.slice(offset, offset + 50), horizon: list.horizon,
    }).then(({ rows }) => {
      if (!ignore) setPage(rows)
    }).catch((e) => {
      if (!ignore) {
        setError(String(e))
        dialog.current?.close()
      }
    })
    return () => { ignore = true }
  }, [report, list, offset, rule])
  React.useEffect(() => {
    if (!focus) return
    let ignore = false
    setDetail(undefined)
    dailyRules<Board>('board', {
      ruleKey: rule,
      targetDate: focus.date,
      focus: focus.securityId,
      evaluationId: focus.evaluationId,
      version,
    })
      .then((data) => {
        if (!ignore) setDetail(data)
      })
      .catch((e) => {
        if (!ignore) {
          setError(String(e))
          dialog.current?.close()
        }
      })
    return () => {
      ignore = true
    }
  }, [focus, rule, version])
  function show(title: string, ids: number[], horizon?: number) {
    setList({ title, ids, horizon })
    setFocus(undefined)
    setOffset(0)
    dialog.current?.showModal()
  }
  const link = (title: string, ids: number[], text: React.ReactNode = ids.length) => (
    <button className="db-link" disabled={!ids.length} onClick={() => show(title, ids)}>
      {text}
    </button>
  )
  const days = report?.days.filter((d) => !d.missing) ?? []
  const assessed = days.flatMap((d) => d.assessed),
    matched = days.flatMap((d) => d.matched),
    signals = days.flatMap((d) => d.changed)
  const unique = (indices: number[]) => new Set(indices.map((i) => report?.securities[i])).size
  const stock = detail?.items.find((i) => i.securityId === focus?.securityId)
  const max = Math.max(1, ...days.map((d) => d.changed.length))
  return (
    <div className="db-stats">
      <div className="db-tools">
        <select
          aria-label="统计依据"
          value={version ?? ''}
          onChange={(e) => {
            setSelection(+e.target.value || undefined)
            rememberDisplay({replay:!!e.target.value})
          }}
        >
          <option value="">历史实际</option>
          {versions.map((v) => (
            <option key={v} value={v}>
              统一回算 v{v}
            </option>
          ))}
        </select>
        {report && (
          <small>
            {report.start} 至 {report.end} · 覆盖 {days.length}/{report.days.length} 日 ·{' '}
            {Array.from(new Set(days.map((d) => 'v' + d.version))).join(' / ')}
          </small>
        )}
      </div>
      {error ? (
        <p role="alert">{error} <button onClick={reload}>重新查询</button></p>
      ) : !report ? (
        <p role="status">{progress || '正在核对逐日范围与完整行情…'} <button onClick={() => cancel.current()}>取消统计</button></p>
      ) : (
        <>
          {report.warnings.length > 0 && <p>{report.warnings[0]}</p>}
          {!days.length && <p>区间没有可用发布，可切换统一回算。</p>}
          <div className="db-kpis">
            {(
              [
                ['范围股日', days.flatMap((d) => d.subjects)],
                ['可评估股日', assessed],
                ['符合股日', matched],
                ['信号次数', signals],
                ['触发信号的股票', signals, report.stocks],
                ['重复股票', report.repeat, unique(report.repeat)],
              ] as [string, number[], number?][]
            ).map(([label, ids, count]) => (
              <div key={label}>
                {label}
                {link(label, ids, count ?? ids.length)}
              </div>
            ))}
            <div>
              区间符合率<b>{ratio(matched.length, assessed.length)}</b>
            </div>
          </div>
          <h3>
            每日信号 <small>按交易日，虚线表示没有发布</small>
          </h3>
          <div className="db-scroll" ref={timeline}>
            <div className="db-bars">
              {report.days.map((d) => (
                <button
                  key={d.date}
                  disabled={!d.changed?.length}
                  aria-description={
                    d.date +
                    ' ' +
                    (d.missing
                      ? '未发布'
                      : Object.entries(d.parts)
                          .map(([k, v]) => k + ' ' + v.length)
                          .join(' · '))
                  }
                  onClick={() => show(d.date, d.changed)}
                >
                  {d.missing ? '—' : d.changed.length}
                  <i
                    style={{ height: d.missing ? 32 : Math.round((d.changed.length / max) * 66) + 1 }}
                    className={d.missing ? 'gap' : ''}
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
                    v{d.version} {origins[d.source]} · 可评估 {link(d.date, d.assessed)}/{link(d.date, d.subjects)}{' '}
                    · 符合 {link(d.date, d.matched)}
                    {Object.entries(d.parts).map(([k, ids]) => (
                      <span key={k}>
                        {k} {link(d.date + k, ids)}
                      </span>
                    ))}
                  </>
                )}
              </div>
            ))}
          </details>
          {version && <small>重叠对照采用其他内置榜各自的现行参数。</small>}
          <div className="db-panels">
            {keys
              .filter((k) => k !== rule)
              .map((k) => {
                const groups = report.groups[k] ?? {},
                  same = groups['重叠'] ?? [],
                  unknown = groups['未知'] ?? [],
                  n = signals.length - unknown.length
                return (
                  <article key={k}>
                    <h3>同日符合 · {rules[k]}</h3>
                    {link('同日重叠', same)} / {n} 可比 · {ratio(same.length, n)}　未知 {link('不可比', unknown)}
                  </article>
                )
              })}
            {Object.entries(report.groups)
              .filter(([k]) => !keys.includes(k as Rule))
              .map(([k, groups]) => {
                const duration = report.durations[k] ?? []
                const comparable = Object.entries(groups)
                  .filter(([name]) => !['未到次日', '出范围或缺数据'].includes(name))
                  .flatMap(([, v]) => v)
                return (
                  <article key={k}>
                    <h3>{labels[k] ?? k}</h3>
                    {k.endsWith('次日') && (
                      <p>
                        可比 {link(k, comparable)}{' '}
                        {k === '趋势次日'
                          ? ' · 退出率 ' +
                            ratio(comparable.length - (groups['持续']?.length ?? 0), comparable.length)
                          : ''}
                      </p>
                    )}
                    {Object.entries(groups).map(([name, ids]) => (
                      <div key={name} className="db-line">
                        <span>{states[name] ?? name}</span>
                        {k === 'classification' && <small>{unique(ids)} 只</small>}
                        {link(name, ids)}
                        {k.endsWith('次日') &&
                          !['未到次日', '出范围或缺数据'].includes(name) &&
                          ratio(ids.length, comparable.length)}
                      </div>
                    ))}
                    {duration.length > 0 && (
                      <p>
                        平均耗时 {(duration.reduce((a, b) => a + b.days, 0) / duration.length).toFixed(1)} 个交易日
                      </p>
                    )}
                  </article>
                )
              })}
          </div>
          <h3>
            信号后的表现 <small>每次信号等权 · 观察期可重叠</small>
          </h3>
          <div className="db-tools">
            {periods.map((h) => (
              <button
                key={h}
                aria-pressed={terms.includes(h)}
                disabled={terms.length===1 && terms.includes(h)}
                onClick={() => {
                  const next = terms.includes(h) ? terms.filter(n=>n!==h) : [...terms,h].sort((a,b)=>a-b)
                  setTerms(next)
                  rememberDisplay({horizons:next})
                }}
              >
                {h} 日
              </button>
            ))}
          </div>
          <div className="db-scroll">
            <table>
              <thead>
                <tr>
                  <th>完整收盘窗口</th>
                  {terms.map((h) => (
                    <th key={h}>{h} 日</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {Object.entries({
                  '有效事件 / 去重股票': (r: Result) => r.count + ' / ' + r.stocks,
                  平均涨跌: (r: Result) => fmt(r.mean, '%', true),
                  涨跌中位: (r: Result) => fmt(r.median, '%', true),
                  上涨占比: (r: Result) => ratio(r.positive, r.count),
                  最大回撤中位: (r: Result) => fmt(r.medianDrawdown),
                  最差最大回撤: (r: Result) => fmt(r.worstDrawdown),
                  同期池中位: (r: Result) => fmt(r.benchmark, '%', true),
                  '相对中位 / 有效数': (r: Result) => fmt(r.relative, ' 点', true) + ' / ' + r.relativeCount,
                  未到期与排除: (r: Result) =>
                    Object.entries(r.excluded)
                      .map(([n, c]) => n + ' ' + c)
                      .join(' · ') || '无',
                }).map(([label, format]) => (
                  <tr key={label}>
                    <td>{label}</td>
                    {terms.map((h) => {
                      const r = report.performance[h]
                      if (!r) return <td key={h}>…</td>
                      const events = label === '未到期与排除' ? r.excludedIds
                        : label.includes('相对') || label.includes('同期') ? r.relativeIds : r.valid
                      return (
                        <td key={h}>
                          <button
                            disabled={!events.length}
                            className="db-link"
                            onClick={() =>
                              show(
                                h + ' 日 · ' + label,
                                events,
                                h,
                              )
                            }
                          >
                            {format(r)}
                          </button>
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <small>
            基准固定为事件当日完整监控池，不随筛选变化。先求每个事件相对同期池中位数的差，再取中位数。停牌或缺日排除整窗，可能产生选择偏差。
          </small>
        </>
      )}
      <dialog
        className="db-dialog"
        ref={dialog}
        onClose={(event) => {
          if (event.target !== event.currentTarget) return
          setFocus(undefined)
          setList(undefined)
        }}
      >
        <div className="db-line">
          <strong>
            {list?.title} · {list?.ids.length} 条
          </strong>
          <button onClick={() => dialog.current?.close()}>返回统计</button>
        </div>
        {focus && !detail && <p>正在回读当日依据…</p>}
        {focus && detail && !stock && <p>当日判定不可用</p>}
        {focus && stock && detail && <HubReference label={focus.name+' · '+focus.date+' · '+list?.title}
          object={{kind:'review',id:rule,targetDate:focus.date,securityIds:[focus.securityId],version:focus.version,
            evaluationId:focus.evaluationId,slice:list?.title,conditions:{filters,start:report?.start,end:report?.end,horizon:list?.horizon}}}/>}
        {focus && stock && detail && (
          <RuleDetail
            stock={stock}
            board={detail}
            rule={detail.meta?.ruleId??rule}
            narrow={narrow}
            onClose={() => setFocus(undefined)}
            onChanged={onChanged}
          />
        )}
        {list?.ids.slice(offset, offset + 50).map((id, i) => {
          const s = page[i], r = s?.event
          return (
            s && (
              <button className="db-sample" key={id} onClick={() => { setDetail(undefined); setFocus(s) }}>
                {s.date} · {s.name} {s.securityId} · v{s.version} · {s.kind} · {s.reason}
                {r && (
                  <small>
                    {r.excluded
                      ? r.excluded + ' ' + (r.gapDate ?? '')
                      : `截至 ${r.endDate} · ${r.startPrice} → ${r.endPrice} · ${fmt(r.returnPct)} · 回撤 ${fmt(r.drawdown)}（${r.peak} → ${r.valley}） · 同期池 ${fmt(r.benchmark)}（${r.available}/${r.pool}） · 相对 ${fmt(r.relative, ' 点')}`}
                  </small>
                )}
              </button>
            )
          )
        })}
        {list && list.ids.length > 50 && (
          <div className="db-tools">
            <button disabled={!offset} onClick={() => setOffset(offset - 50)}>
              上一页
            </button>
            <button disabled={offset + 50 >= list.ids.length} onClick={() => setOffset(offset + 50)}>
              下一页
            </button>
          </div>
        )}
      </dialog>
    </div>
  )
}

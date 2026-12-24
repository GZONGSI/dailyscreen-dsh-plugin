import * as React from 'react'
import { dailyRules } from './api.ts'
import { DailyParameters } from './daily-parameters.tsx'
import { Chart, Detail } from './daily-chart.tsx'
import { DailyStatistics } from './daily-statistics.tsx'
import {
  ascending,
  clearFilters,
  fields,
  keys,
  kinds,
  metric,
  origins,
  rules,
  states,
  values,
  type Board,
  type Filters,
  type Rule,
  type Stock,
} from './daily-model.ts'
import type { MonitoringWorkspaceProps } from './monitoring-workspace.tsx'

const layouts = ['行情表', '走势墙', '左右分栏']
const views = ['今日变化', '当前符合', '统计']
function preferences(key: Rule) {
  let layout = 0
  try {
    layout = Number(localStorage.getItem('daily-layout-' + key))
  } catch {}
  return {
    layout: layouts[layout] ? layout : 0,
    filters: clearFilters,
    sort: 0,
    asc: ascending(key),
    selected: '',
  }
}
export function DailyBoards(props: MonitoringWorkspaceProps & {
  day: string
  view: number
  setView: (value: number) => void
  period: number
  start: string
  onCalendar: (board: Board) => void
  onLatest: () => void
}) {
  const [key, setKey] = React.useState<Rule>('volumeMove')
  const { day, view, setView, onCalendar } = props
  const [prefs, setPrefs] = React.useState(() => ({
    volumeMove: preferences('volumeMove'),
    steadyRise: preferences('steadyRise'),
    drawdownRepair: preferences('drawdownRepair'),
  }))
  const pref = prefs[key]
  const { layout, filters, asc, sort, selected } = pref
  const [board, setBoard] = React.useState<Board>()
  const [error, setError] = React.useState('')
  const [revision, bump] = React.useReducer((n: number) => n + 1, 0)
  const [busy, setBusy] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [seen, setSeen] = React.useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(sessionStorage.getItem('daily-browsed') ?? '[]'))
    } catch {
      return new Set()
    }
  })
  const [more, setMore] = React.useState(false)
  const detail = React.useRef<HTMLDialogElement>(null)
  const root = React.useRef<HTMLDivElement>(null)
  const update = (changes: Partial<typeof pref>) =>
    setPrefs((all) => ({ ...all, [key]: { ...all[key], ...changes } }))
  const filter = (changes: Partial<Filters>) => update({ filters: { ...filters, ...changes } })
  function chooseLayout(layout: number) {
    update({ layout })
    try {
      localStorage.setItem('daily-layout-' + key, String(layout))
    } catch {}
  }
  React.useEffect(() => {
    if (!props.active) return
    // 后台补算可能更新发布。读完当前详情后再切换榜单快照。
    const modal = detail.current
    if (modal?.open) {
      modal.addEventListener('close', bump, { once: true })
      return () => modal.removeEventListener('close', bump)
    }
    let ignore = false
    setLoading(true)
    setError('')
    dailyRules<Board>('board', { targetDate: day, ruleKey: key })
      .then((data) => {
        if (!ignore) {
          setBoard(data)
          onCalendar(data)
        }
      })
      .catch((e) => {
        if (!ignore) {
          setError(String(e))
          setBoard(undefined)
        }
      })
      .finally(() => {
        if (!ignore) setLoading(false)
      })
    return () => {
      ignore = true
    }
  }, [day, key, revision, props.active, props.factsToken, onCalendar])
  React.useEffect(() => {
    if (!props.active) return
    const handle = (e: KeyboardEvent) => {
      if (
        !root.current?.getClientRects().length ||
        e.altKey ||
        e.metaKey ||
        e.ctrlKey ||
        e.shiftKey ||
        view === 2 ||
        !/^[123]$/.test(e.key)
      )
        return
      if (
        (e.target as HTMLElement)?.closest?.('input,select,textarea,[contenteditable=true],dialog') ||
        document.querySelector('dialog[open],[role=dialog]')
      )
        return
      if (
        !root.current.contains(e.target as Node) &&
        document.querySelectorAll('.db-root').length > 1 &&
        !root.current.matches(':hover')
      )
        return
      chooseLayout(+e.key - 1)
    }
    window.addEventListener('keydown', handle)
    return () => window.removeEventListener('keydown', handle)
  }, [props.active, key, view])
  const date = board?.targetDate ?? ''
  const count = board?.counts[key]
  const rows = (board?.items ?? [])
    .filter(
      (r) =>
        (view !== 0 || r.changed) &&
        (!filters.kind || filters.kind === r.kind) &&
        (!filters.state || filters.state === (r.scope.classification ?? 'unknown')) &&
        (!filters.group || r.scope.groupIds?.includes(filters.group)) &&
        (r.securityId + r.name).toLowerCase().includes(filters.query.trim().toLowerCase()),
    )
    .sort((a, b) => {
      const x = values(key, a.measurements)[sort],
        y = values(key, b.measurements)[sort]
      const delta = x == null ? (y == null ? 0 : 1) : y == null ? -1 : (x - y) * (asc ? 1 : -1)
      return delta || a.securityId.localeCompare(b.securityId)
    })
  const position = Math.max(
    0,
    rows.findIndex((r) => r.securityId === selected),
  )
  const current = rows[position]
  function visit(s: Stock) {
    const next = new Set(seen).add(s.securityId)
    setSeen(next)
    try {
      sessionStorage.setItem('daily-browsed', JSON.stringify([...next]))
    } catch {}
    update({ selected: s.securityId })
  }
  function inspect(s: Stock) {
    visit(s)
    if (layout !== 2) detail.current?.showModal()
  }
  function openSecurity(id: string) {
    const s = rows.find((r) => r.securityId === id)
    if (s) visit(s)
    else setSeen((prev) => new Set(prev).add(id))
    detail.current?.close()
    props.onOpenSecurityDetail?.(id)
  }
  const name = (s: Stock) => (
    <button
      className={'db-name' + (seen.has(s.securityId) ? ' db-seen' : '')}
      onClick={(e) => {
        e.stopPropagation()
        openSecurity(s.securityId)
      }}
    >
      {s.name} <small>{s.securityId}</small>
    </button>
  )
  const badge = (s: Stock) => (
    <span className="db-badge" data-kind={s.kind}>
      {s.kind}
    </span>
  )
  const tags = (s: Stock) => (
    <span>
      {states[s.scope.classification ?? 'unknown']} ·{' '}
      {s.currentGroups.some((g) => g.startsWith('★')) ? '当前 ★ · ' : ''}
      {s.changed == null ? '变化未知' : s.changed ? '变化' : '持续'}
    </span>
  )
  const metrics = (s: Stock) => (
    <div className="db-values">
      {fields[key].map((f, i) => (
        <span key={f}>
          {f}
          <b>{metric(key, s.measurements, i)}</b>
        </span>
      ))}
    </div>
  )
  const panel =
    current && board?.meta ? (
      <>
        <div className="db-line">
          <button disabled={!position} onClick={() => visit(rows[position - 1]!)}>
            上一只
          </button>
          {position + 1} / {rows.length}
          <button disabled={position === rows.length - 1} onClick={() => visit(rows[position + 1]!)}>
            下一只
          </button>
          {layout !== 2 && <button onClick={() => detail.current?.close()}>返回榜单</button>}
        </div>
        <Detail stock={current} board={board} rule={key} open={() => openSecurity(current.securityId)} />
      </>
    ) : null
  const calendar = board?.job.calendar
  const [retrying, setRetrying] = React.useState(false)
  React.useEffect(() => {
    if (!retrying) return
    const timer = setTimeout(() => {
      setRetrying(false)
      bump()
    }, 2000)
    return () => clearTimeout(timer)
  }, [retrying])
  const gaps = board?.gaps ?? []
  const shortCalendar = gaps.filter(g => g.status === 'calendar')
  const shortSeries = gaps.filter(g => g.status === 'insufficient')
  const missing = gaps.filter(g => g.status === 'missing')
  const filtered = Object.values(filters).some(Boolean)
  const empty = !board?.latest
    ? calendar ? '正在等待交易日历，暂时无法确定收盘日。' : '尚无已收盘行情，请先更新行情。'
    : !count
      ? '当日尚未评估或规则已停用。'
      : !count.subjects
        ? '当日监控范围为空。'
        : !count.evaluated
          ? shortCalendar.length ? '交易日历覆盖不足，暂时无法确认回撤周期。' : '当日样本均有缺口，暂时无法判定。'
          : !count.matched
            ? '评估完成，当日没有符合条件的股票。'
            : !view && !count.changed
              ? '今日没有新增变化。'
              : '没有符合筛选的股票。'
  async function retryCalendar() {
    setBusy(true)
    setError('')
    try {
      await dailyRules('control', { action: 'calendar' })
      setRetrying(true)
      bump()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  async function evaluate() {
    setBusy(true)
    setError('')
    try {
      await dailyRules('evaluate', { targetDate: date })
      bump()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="db-root" ref={root} data-active={props.active}>
      <div className="db-tabs">
        {keys.map((k) => (
          <button
            key={k}
            aria-pressed={key === k}
            onClick={() => {
              if (k !== key) {
                setLoading(true)
                setKey(k)
              }
            }}
          >
            <strong>{rules[k]}</strong>
            <span>
              变化 <b>{board?.counts[k]?.changed ?? '—'}</b>　符合 {board?.counts[k]?.matched ?? '—'}
            </span>
          </button>
        ))}
      </div>
      <div className={'db-tools db-bar' + (more ? ' db-expanded' : '')}>
        <div className="db-segment">
          {views.map((v, i) => (
            <button key={v} aria-pressed={view === i} onClick={() => setView(i)}>
              {v}
            </button>
          ))}
        </div>
        <button className="db-more" aria-expanded={more} onClick={() => setMore(!more)}>
          {more ? '收起' : '更多'}
          {filtered ? ' •' : ''}
        </button>
        <div className="db-extras">
          {view !== 2 && (
            <select aria-label="布局" value={layout} onChange={(e) => chooseLayout(+e.target.value)}>
              {layouts.map((l, i) => (
                <option key={l} value={i}>
                  {l}
                </option>
              ))}
            </select>
          )}
          <select aria-label="类型" value={filters.kind} onChange={(e) => filter({ kind: e.target.value })}>
            <option value="">类型</option>
            {kinds[key].map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
          <select aria-label="归类" value={filters.state} onChange={(e) => filter({ state: e.target.value })}>
            <option value="">归类</option>
            {Object.entries(states).map(([k, n]) => (
              <option key={k} value={k}>
                {n}
              </option>
            ))}
          </select>
          <select aria-label="观察组" value={filters.group} onChange={(e) => filter({ group: e.target.value })}>
            <option value="">观察组</option>
            {Object.entries(board?.groups ?? {}).map(([k, n]) => (
              <option key={k} value={k}>
                {n}
              </option>
            ))}
          </select>
          <input
            type="search"
            aria-label="名称或代码"
            placeholder="名称 / 代码"
            value={filters.query}
            onChange={(e) => filter({ query: e.target.value })}
          />
          {view !== 2 && (
            <div className="db-segment">
              <select aria-label="排序依据" value={sort} onChange={(e) => update({ sort: +e.target.value })}>
                {fields[key].map((f, i) => (
                  <option key={f} value={i}>
                    {f}
                  </option>
                ))}
              </select>
              <button title="切换升降序" onClick={() => update({ asc: !asc })}>
                {asc ? '↑' : '↓'}
              </button>
            </div>
          )}
          <DailyParameters onApplied={bump} />
          <button disabled={!date || busy || props.busy || loading} onClick={() => void evaluate()}>
            {busy ? '评估中…' : '评估'}
          </button>
        </div>
      </div>
      {filtered && (
        <div className="db-tools">
          筛选 ·{' '}
          {[filters.kind, states[filters.state], board?.groups[filters.group] ?? filters.group, filters.query]
            .filter(Boolean)
            .join(' / ')}
          <button onClick={() => update({ filters: clearFilters })}>清除</button>
        </div>
      )}
      {error && (
        <p role="alert">
          {error}{' '}
          <button
            onClick={() => {
              props.onLatest()
              bump()
            }}
          >
            回到最新
          </button>
        </p>
      )}
      {board?.job.state !== 'idle' && board && (
        <small>
          补算 {board.job.done}/{board.job.total} ·{' '}
          {board.job.error ?? (board.job.state === 'paused' ? '暂停' : '处理中')}
        </small>
      )}
      {calendar && (
        <div className="db-tools" role="status">
          <span>
            最新行情的交易日历已覆盖 {calendar.covered} 日，最低需 {calendar.minimum} 日。
            {calendar.covered >= calendar.minimum && '已达最低要求，额外前史用于确认原前高。'}
            {board?.job.state === 'paused' ? '补算已暂停，请在三榜参数中继续。'
              : calendar.error ? `${calendar.month} 补齐失败，稍后自动重试。`
              : `正在补齐 ${calendar.month}，目标 ${calendar.target} 日。完成后自动重评。`}
          </span>
          {calendar.error && board?.job.state !== 'paused' && (
            <button title={calendar.error} disabled={retrying || busy || props.busy} onClick={() => void retryCalendar()}>
              重新补齐日历
            </button>
          )}
        </div>
      )}
      {loading && <p role="status">读取榜单…</p>}
      {view === 2 && date ? (
        <DailyStatistics
          rule={key}
          date={day || board?.latest || date}
          period={props.period}
          start={props.start}
          filters={filters}
          refresh={revision + (props.factsToken ?? 0)}
          open={openSecurity}
          active={props.active}
        />
      ) : (
        !loading &&
        board && (
          <>
            <div className="db-summary">
              <span>
                {board.meta ? (origins[board.meta.source] ?? '原发布') : '未发布'}{' '}
                {board.meta && 'v' + board.meta.version}　
                {count && `可评估 ${count.evaluated}/${count.subjects} · 显示 ${rows.length} 只`}
              </span>
              {!!board.gaps.length && (
                <details>
                  <summary>
                    缺口 {gaps.length}
                    {!!shortCalendar.length && ` · 交易日历不足 ${shortCalendar.length}`}
                    {!!shortSeries.length && ` · 首根日线后样本不足 ${shortSeries.length}`}
                    {!!missing.length && ` · 行情或前史缺失 ${missing.length}`}
                  </summary>
                  {board.gaps.map((g) => (
                    <p key={g.securityId}>
                      {g.securityId}　{g.reason}
                    </p>
                  ))}
                </details>
              )}
            </div>
            {board.meta?.coverage.scopeWarning && <p>{board.meta.coverage.scopeWarning}</p>}
            {!rows.length ? (
              <p className="db-empty">
                {empty}{' '}
                {!view && !!count?.matched && (
                  <button onClick={() => setView(1)}>查看当前符合 {count.matched} 只</button>
                )}
              </p>
            ) : layout === 0 ? (
              <div className="db-scroll db-quotes">
                <table>
                  <thead>
                    <tr>
                      <th>证券</th>
                      <th>类型 / 归类</th>
                      <th>走势</th>
                      {fields[key].map((f, i) => (
                        <th key={f}>
                          <button onClick={() => update({ sort: i, asc: sort === i ? !asc : ascending(key) })}>
                            {f}
                            {sort === i ? (asc ? ' ↑' : ' ↓') : ''}
                          </button>
                        </th>
                      ))}
                      <th>判定依据</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((s) => (
                      <tr key={s.securityId} data-selected={selected === s.securityId} onClick={() => inspect(s)}>
                        <td>{name(s)}</td>
                        <td>
                          {badge(s)}
                          <small>{tags(s)}</small>
                        </td>
                        <td>
                          <Chart stock={s} rule={key} />
                        </td>
                        {fields[key].map((f, i) => (
                          <td data-label={f} key={f}>
                            {metric(key, s.measurements, i)}
                          </td>
                        ))}
                        <td>
                          <button
                            onClick={(e) => {
                              e.stopPropagation()
                              inspect(s)
                            }}
                          >
                            {s.reason}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : layout === 1 ? (
              <div className="db-wall">
                {rows.map((s) => (
                  <article key={s.securityId} data-selected={selected === s.securityId} onClick={() => inspect(s)}>
                    <div className="db-line">
                      {name(s)}
                      {badge(s)}
                    </div>
                    <Chart stock={s} rule={key} />
                    {metrics(s)}
                    <div className="db-line">
                      <small>{tags(s)}</small>
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          inspect(s)
                        }}
                      >
                        {s.reason}
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            ) : (
              <div className="db-split">
                <aside>
                  {rows.map((s) => (
                    <button key={s.securityId} aria-pressed={s === current} onClick={() => visit(s)}>
                      <span className={seen.has(s.securityId) ? 'db-seen' : ''}>
                        {s.name} · {s.securityId}
                      </span>
                      <b>
                        {s.kind} {metric(key, s.measurements, 0)}
                      </b>
                      <small>{tags(s)}</small>
                    </button>
                  ))}
                </aside>
                <article>{panel}</article>
              </div>
            )}
            <dialog ref={detail} className="db-dialog">
              {panel}
            </dialog>
          </>
        )
      )}
    </div>
  )
}

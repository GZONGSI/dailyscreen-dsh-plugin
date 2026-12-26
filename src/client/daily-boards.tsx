import * as React from 'react'
import { dailyRules } from './api.ts'
import { DailyParameters } from './daily-parameters.tsx'
import { Chart, RuleDetail, Signal } from './daily-chart.tsx'
import { DailyStatistics } from './daily-statistics.tsx'
import { DetailIcon } from './icons.tsx'
import { ToolbarPopup } from './toolbar-popup.tsx'
import {
  clearFilters,
  boardModel,
  keys,
  kindLabel,
  kinds,
  origins,
  rules,
  states,
  typeHeaders,
  type Board,
  type BoardOrder,
  type Filters,
  type Rule,
  type Stock,
} from './daily-model.ts'
import { boardChoices, monitorChoice, type MonitorPreferences } from './monitor-preferences.ts'
import { preferenceKey, remember, saveSurfacePreference, type PreferenceSurface } from './preferences.ts'
import type { MonitoringWorkspaceProps } from './monitoring-workspace.tsx'

const splitMinWidth = 760
const layouts = [
  { label: '行情表', icon: 'table' },
  { label: '走势墙', icon: 'grid' },
  { label: '左右分栏', icon: 'columns' },
] as const
const signalHints: Record<Rule, string> = {
  volumeMove: '单日达标即触发信号。仅两日达标时，首次触发或方向反转才计入。',
  steadyRise: '首次符合或重新符合稳步上升条件时触发信号，持续符合不重复计入。',
  drawdownRepair: '本轮低点后首次达到初步反弹、接近前高或收复前高时触发信号，同一阶段不重复计入。',
}
const allMatchesHint = '所选交易日符合规则的全部股票，包括触发信号和持续符合的股票。'
const observationFilters: Record<string, string> = { '@observed': '在观察组内', '@unobserved': '不在观察组' }

function matchesGroup(group: string, ids: string[] | null) {
  if (!group) return true
  if (ids == null) return false
  if (group === '@observed') return ids.length > 0
  if (group === '@unobserved') return ids.length === 0
  return ids.includes(group)
}

function initialLayout(key: Rule, surface: PreferenceSurface) {
  if (!remember('display')) return 0
  const name = 'daily-layout-' + key
  try {
    return Number(localStorage.getItem(preferenceKey(name, surface)) ?? (surface === 'main' ? localStorage.getItem(name) : null))
  } catch { return 0 }
}

function savedOrder(key:string, surface:PreferenceSurface, fallback:BoardOrder):BoardOrder {
  if (remember('display')) {
    try {
      const value = JSON.parse(localStorage.getItem(preferenceKey('daily-sort-'+key,surface)) ?? 'null')
      if (typeof value?.sort==='string' && typeof value.asc==='boolean') return value
    } catch {}
  }
  return fallback
}

function preferences(defaultSort: BoardOrder, layout: number) {
  return {
    layout: layouts[layout] ? layout : 0,
    filters: clearFilters,
    ...defaultSort,
    selected: '',
  }
}

function BoardSort({ model, sort, asc, onChange }: BoardOrder & {
  model: ReturnType<typeof boardModel>
  onChange: (next: BoardOrder) => void
}) {
  const [open, setOpen] = React.useState(false)
  const { columns, defaultSort, indicators } = model
  const options = columns.includes(defaultSort.sort) ? columns : [defaultSort.sort, ...columns]
  const isDefault = sort === defaultSort.sort && asc === defaultSort.asc
  function apply(next: BoardOrder) {
    onChange(next)
    setOpen(false)
  }
  return (
    <div className="db-sort">
      <button type="button" aria-label="排序" aria-haspopup="dialog" aria-expanded={open}
        title={'按' + indicators[sort]!.label + (asc ? '升序' : '降序')}
        data-custom={!isDefault} onClick={() => setOpen(!open)}>
        <DetailIcon name={asc ? 'sortUp' : 'sortDown'} />
        <span>排序</span>
      </button>
      {open && (
        <ToolbarPopup label="榜单排序" onClose={() => setOpen(false)}>
          <div className="db-sort-heading">
            <strong>排序指标</strong>
            <button type="button" disabled={isDefault} onClick={() => apply(defaultSort)}>恢复默认排序</button>
          </div>
          {options.map(id => (
            <div key={id} className="db-sort-row">
              <span>{indicators[id]!.label}</span>
              {[true, false].map(up => (
                <button key={String(up)} type="button" aria-pressed={id === sort && asc === up}
                  aria-label={indicators[id]!.label + (up ? '升序' : '降序')}
                  onClick={() => apply({ sort: id, asc: up })}>
                  {up ? '↑ 升序' : '↓ 降序'}
                </button>
              ))}
            </div>
          ))}
        </ToolbarPopup>
      )}
    </div>
  )
}

export function DailyBoards(props: MonitoringWorkspaceProps & {
  options: MonitorPreferences
  rememberDisplay: (patch:Partial<MonitorPreferences>)=>void
  day: string
  view: number
  setView: (value: number) => void
  period: number
  start: string
  onCalendar: (board: Board) => void
  onLatest: () => void
}) {
  const { day, view, setView, onCalendar, options, surface } = props
  const [choice, selectRule] = React.useState(() => monitorChoice('board', surface))
  const [customs, setCustoms] = React.useState<Board['customs']>()
  const choices = boardChoices(options, Object.keys(customs ?? {}))
  const key = choices.visible.includes(choice) ? choice : choices.visible[0] ?? keys[0]!
  function setKey(next: string) {
    selectRule(next)
    saveSurfacePreference('monitor-board', next, surface)
  }
  const [snapshot, setBoard] = React.useState<{key:string; data:Board}>()
  const board = snapshot?.key === key ? snapshot.data : undefined
  const [prefs, setPrefs] = React.useState<Record<string, ReturnType<typeof preferences>>>({})
  const model = boardModel(key, board?.custom)
  const { columns, defaultSort, indicators, metric } = model
  const custom = !keys.includes(key)
  const boardName = custom ? customs?.[key]?.name ?? key : rules[key]
  const tabName = (id:string) => {
    const entry = customs?.[id]
    return entry ? entry.name + (entry.enabled ? '' : '（停用）') : rules[id]
  }
  const inMore = choices.more.includes(key)
  const prefKey = custom ? key + ':' + board?.meta?.version : key
  const pref = prefs[prefKey] ?? preferences(savedOrder(prefKey, surface, defaultSort), initialLayout(key, surface))
  const { filters, selected } = pref
  const { sort, asc } = indicators[pref.sort] ? pref : defaultSort
  const sortMetric = indicators[sort]!
  const order = asc ? '升序' : '降序'
  const [error, setError] = React.useState('')
  const [revision, bump] = React.useReducer((n: number) => n + 1, 0)
  const [busy, setBusy] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [more, setMore] = React.useState(false)
  const [inspecting, setInspecting] = React.useState(false)
  const loaded = React.useRef('')
  const root = React.useRef<HTMLDivElement>(null)
  const [canSplit, setCanSplit] = React.useState(false)
  // 缩窄时保留每榜的布局偏好。若已打开详情浮层，等关闭后再恢复分栏。
  const layout = pref.layout === 2 && (!canSplit || inspecting) ? 0 : pref.layout
  React.useEffect(() => {
    const element = root.current
    if (!element) return
    const observer = new window.ResizeObserver(([entry]) => {
      const width = entry?.contentRect.width ?? 0
      if (width > 0) setCanSplit(width >= splitMinWidth)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const update = (changes: Partial<typeof pref>) => {
    if (changes.sort) saveSurfacePreference('daily-sort-'+prefKey, JSON.stringify({sort:changes.sort,asc:changes.asc}),surface)
    setPrefs((all) => ({ ...all, [prefKey]: { ...(all[prefKey] ?? pref), ...changes } }))
  }
  function filter(changes: Partial<Filters>) {
    const next = { ...filters, ...changes }
    // 跨日重入、稍后处理和清理都可能保留组关系，只解除业务上互斥的条件。
    const conflict = (next.state === 'observed' && next.group === '@unobserved') ||
      (next.state === 'dismissed' && next.group !== '' && next.group !== '@unobserved')
    if (conflict) {
      if ('state' in changes) next.group = ''
      else next.state = ''
    }
    update({ filters: next })
  }
  function chooseSort(id: typeof sort) {
    update({ sort: id, asc: id === sort ? !asc : defaultSort.asc })
  }
  function chooseLayout(layout: number) {
    if (layout === 2 && !canSplit) return
    update({ layout })
    saveSurfacePreference('daily-layout-' + key, String(layout), surface)
  }
  React.useEffect(() => {
    // 后台补算可能更新发布。读完当前详情后再切换榜单快照。
    if (!props.active || inspecting) return
    let ignore = false
    const identity = key + day
    setLoading(loaded.current !== identity)
    setError('')
    dailyRules<Board>('board', { targetDate: day, ruleKey: key, chartDays: options.chartDays })
      .then((data) => {
        if (!ignore) {
          loaded.current = identity
          setCustoms(data.customs ?? {})
          setBoard({key, data})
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
  }, [day, key, options.chartDays, revision, props.active, props.factsToken, onCalendar, inspecting])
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
  }, [props.active, key, view, canSplit, prefKey])
  const date = board?.targetDate ?? ''
  const count = board?.counts[key]
  const evaluateLabel = busy ? '评估中…' : count ? '重新评估' : '评估'
  const dayLabel = date && board?.latest && date < board.latest ? '当日' : '今日'
  const signalLabel = dayLabel + '信号'
  const views = [
    { label: signalLabel, hint: custom ? '完整条件从不符合变为符合才提示，前值未知不新增。' : signalHints[key] },
    { label: '全部符合', hint: allMatchesHint },
    { label: '统计', hint: undefined },
  ]
  const trendTitle = options.chartDays ? `近${options.chartDays}日走势` : key === 'drawdownRepair'
    ? '调整周期走势'
    : `近${key === 'volumeMove' ? 15 : (board?.custom?.display.chart ?? board?.meta?.params.days ?? 20)}日走势`
  const rows = (board?.items ?? [])
    .filter(
      (r) =>
        (view !== 0 || r.changed) &&
        (!filters.kind || filters.kind === r.kind) &&
        (!filters.state || filters.state === (r.scope.classification ?? 'unknown')) &&
        matchesGroup(filters.group, r.scope.groupIds) &&
        (r.securityId + r.name).toLowerCase().includes(filters.query.trim().toLowerCase()),
    )
    .sort((a, b) => {
      const x = sortMetric.read(a.measurements),
        y = sortMetric.read(b.measurements)
      const delta = x == null ? (y == null ? 0 : 1) : y == null ? -1 : (x - y) * (asc ? 1 : -1)
      return delta || a.securityId.localeCompare(b.securityId)
    })
  const position = Math.max(
    0,
    rows.findIndex((r) => r.securityId === selected),
  )
  const current = rows[position]
  function selectStock(s: Stock) {
    update({ selected: s.securityId })
  }
  function inspect(s: Stock) {
    selectStock(s)
    setInspecting(true)
  }
  const name = (s: Stock) => (
    <button
      className="db-name"
      onClick={(e) => {
        e.stopPropagation()
        inspect(s)
      }}
    >
      {s.name} <small>{s.securityId}</small>
    </button>
  )
  const metrics = (s: Stock) => (
    <div className="db-values">
      {columns.map(f => (
        <span key={f}>
          {indicators[f]!.label}
          <b>{metric(f, s.measurements)}</b>
        </span>
      ))}
    </div>
  )
  const panel =
    props.active && current && board?.meta && (inspecting || layout === 2) ? (
      <RuleDetail
        stock={current}
        board={board}
        rule={key}
        embedded={layout === 2}
        narrow={props.narrow}
        onClose={() => setInspecting(false)}
        onChanged={props.onSecurityChanged}
        navigation={
          <div className="db-line db-navigation">
            <button disabled={!position} onClick={() => selectStock(rows[position - 1]!)}>上一只</button>
            {position + 1} / {rows.length}
            <button disabled={position === rows.length - 1} onClick={() => selectStock(rows[position + 1]!)}>下一只</button>
          </div>
        }
      />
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
  const groupLabel = observationFilters[filters.group] ?? board?.groups[filters.group] ?? filters.group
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
              ? dayLabel + '没有触发信号。'
              : '没有符合筛选的股票。'
  async function retryCalendar() {
    setBusy(true)
    setError('')
    try {
      await dailyRules('control', { ruleKey: key, action: 'calendar' })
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
      await dailyRules('evaluate', { ruleKey: key, targetDate: date })
      bump()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  if (customs && !choices.visible.length) return (
    <div className="db-root" ref={root}>
      <p>所有榜单均已隐藏。可在统计监控设置中重新勾选。</p>
      <button type="button" onClick={e => props.onSettings(e.currentTarget)}>统计监控设置</button>
    </div>
  )
  return (
    <div className="db-root" ref={root} data-active={props.active}>
      <div className="db-tabs" data-count={choices.tabs.length} style={{'--db-count': choices.tabs.length} as React.CSSProperties}>
        {choices.tabs.map(k => (
          <button
            key={k}
            title={customs?.[k] ? tabName(k) + ' · v' + customs[k]!.version : signalHints[k]}
            aria-pressed={key === k}
            onClick={() => {
              if (k !== key) {
                setLoading(true)
                setKey(k)
              }
            }}
          >
            <strong>{tabName(k)}</strong>
            <span className="db-counts">
              <span>{signalLabel} <b>{board?.counts[k]?.changed ?? '—'}</b></span>
              <span title={allMatchesHint}>全部符合 {board?.counts[k]?.matched ?? '—'}</span>
            </span>
          </button>
        ))}
      </div>
      <div className={'db-tools db-bar' + (more ? ' db-expanded' : '')}>
        {choices.more.length>0 && (
          <select className="db-board-picker" aria-label="更多榜单"
            data-active={inMore} value={inMore ? key : ''}
            title={inMore ? boardName : '更多榜单'}
            onChange={e=>{ setLoading(true); setKey(e.target.value) }}>
            <option value="" disabled>更多榜单（{choices.more.length}）</option>
            {choices.more.map(id=><option key={id} value={id}>
              {tabName(id)}{customs?.[id] && ' · v'+customs[id]!.version}
            </option>)}
          </select>
        )}
        <div className="db-segment">
          {views.map(({ label, hint }, i) => (
            <button key={i} title={hint} aria-pressed={view === i} onClick={() => setView(i)}>
              {label}
            </button>
          ))}
        </div>
        {view !== 2 && (
          <div className="db-segment db-layout" role="group" aria-label="布局">
            {layouts.map(({ label, icon }, i) => (
              <button
                key={icon}
                type="button"
                aria-label={label}
                disabled={i === 2 && !canSplit}
                title={i === 2 && !canSplit ? `左右分栏需要至少 ${splitMinWidth} 像素的榜单宽度` : label + '（' + (i + 1) + '）'}
                aria-pressed={layout === i}
                onClick={() => chooseLayout(i)}
              >
                <DetailIcon name={icon} />
              </button>
            ))}
          </div>
        )}
        <button className="db-more" aria-expanded={more} onClick={() => setMore(!more)}>
          {more ? '收起' : '更多'}
          {filtered ? ' •' : ''}
        </button>
        <div className="db-extras">
          <select aria-label={custom ? '命中类型' : typeHeaders[key]} value={filters.kind} onChange={(e) => filter({ kind: e.target.value })}>
            <option value="">{key === 'volumeMove' ? '全部方向' : key === 'steadyRise' ? '全部量能' : custom ? '全部类型' : '全部阶段'}</option>
            {(custom ? (board?.custom ? [board.custom.display.type] : []) : kinds[key]!).map((k) => (
              <option key={k} value={k}>{custom ? k : kindLabel(k)}</option>
            ))}
          </select>
          <select aria-label="归类" title="按判定日的归类状态筛选" value={filters.state} onChange={(e) => filter({ state: e.target.value })}>
            <option value="">全部归类</option>
            {Object.entries(states).map(([k, n]) => (
              <option key={k} value={k}>
                {n}
              </option>
            ))}
          </select>
          <select aria-label="观察组" title="按判定日所属的观察组筛选" value={filters.group} onChange={(e) => filter({ group: e.target.value })}>
            <option value="">不限观察组</option>
            {Object.entries(observationFilters).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
            {board && Object.keys(board.groups).length > 0 && <hr />}
            {Object.entries(board?.groups ?? {}).map(([k, n]) => (
              <option key={k} value={k}>
                {n}
              </option>
            ))}
          </select>
          {view !== 2 && props.active && <>
            <select aria-label="走势图窗口" title="走势图窗口" value={options.chartDays}
              onChange={e=>props.rememberDisplay({chartDays:+e.target.value})}>
              <option value={0}>跟随规则</option>
              {[20,60,120,250].map(n=><option key={n} value={n}>近 {n} 日</option>)}
            </select>
            <BoardSort key={key} model={model} sort={sort} asc={asc} onChange={update} />
          </>}
          <input
            type="search"
            aria-label="名称或代码"
            placeholder="名称/代码"
            value={filters.query}
            onChange={(e) => filter({ query: e.target.value })}
          />
        </div>
        <div className="db-actions">
          <DailyParameters key={key} name={boardName} ruleKey={key} narrow={props.narrow} factsToken={props.factsToken ?? 0} onApplied={bump} />
          <button type="button" className="db-evaluate" aria-label={evaluateLabel}
            title={evaluateLabel + ' · ' + boardName + (date ? ' · ' + date : '')}
            disabled={!date || busy || props.busy || loading} onClick={() => void evaluate()}>
            <DetailIcon name="update" />
            {!props.narrow && evaluateLabel}
          </button>
        </div>
      </div>
      {filtered && (
        <div className="db-tools">
          {filters.state || filters.group ? '按判定日筛选' : '筛选'} ·{' '}
          {[filters.kind, states[filters.state], groupLabel, filters.query]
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
          {board.job.error ?? (board.job.state === 'paused' ? '暂停' : board.job.state === 'waiting' ? '等待自动评估或扩大补算范围' : '处理中')}
        </small>
      )}
      {calendar && (
        <div className="db-tools" role="status">
          <span>
            最新行情的交易日历已覆盖 {calendar.covered} 日，最低需 {calendar.minimum} 日。
            {calendar.covered >= calendar.minimum && '已达最低要求，额外前史用于确认原前高。'}
            {board?.job.state === 'paused' ? '补算已暂停，请在本榜参数中继续。'
              : calendar.error ? `${calendar.month} 补齐失败，稍后自动重试。`
              : `正在补齐 ${calendar.month}，目标 ${calendar.target} 日。`}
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
        <DailyStatistics key={key} rememberDisplay={props.rememberDisplay}
          replay={options.replay} horizons={options.horizons}
          rule={key}
          date={day || board?.latest || date}
          period={props.period}
          start={props.start}
          filters={filters}
          refresh={revision + (props.factsToken ?? 0)}
          narrow={props.narrow}
          onChanged={props.onSecurityChanged}
          active={props.active}
        />
      ) : (
        !loading &&
        board && (
          <>
            <div className="db-summary">
              <span>
                {custom && board.custom && board.custom.name + ' · '}
                {board.meta ? (origins[board.meta.source] ?? '原发布') : '未发布'}{' '}
                {board.meta && 'v' + board.meta.version}
                {count && ` · 可评估 ${count.evaluated}/${count.subjects} · 显示 ${rows.length} 只`}
                {count && ' · 按' + sortMetric.label + order}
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
                  <button onClick={() => setView(1)}>查看全部符合 {count.matched} 只</button>
                )}
              </p>
            ) : layout === 0 ? (
              <div className="db-scroll db-quotes" data-rule={key}>
                <table>
                  <thead>
                    <tr>
                      <th>证券</th>
                      <th>{custom ? '命中类型' : typeHeaders[key]}</th>
                      <th className="db-trend-column">{trendTitle}</th>
                      {columns.map(f => (
                        <th key={f} aria-sort={sort === f ? (asc ? 'ascending' : 'descending') : undefined}>
                          <button onClick={() => chooseSort(f)}>
                            {indicators[f]!.label}
                            {sort === f ? (asc ? ' ↑' : ' ↓') : ''}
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
                          <Signal rule={key} stock={s} />
                        </td>
                        <td className="db-trend-column" data-trend={trendTitle}>
                          <Chart stock={s} rule={key} />
                        </td>
                        {columns.map(f => (
                          <td data-label={indicators[f]!.label} key={f}>
                            {metric(f, s.measurements)}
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
                      <Signal rule={key} stock={s} />
                    </div>
                    <Chart stock={s} rule={key} />
                    {metrics(s)}
                    <div className="db-line">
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
                <aside aria-label="榜单股票">
                  {rows.map((s) => (
                    <button key={s.securityId} aria-pressed={s === current} onClick={() => selectStock(s)}>
                      <span className="db-stock-heading">
                        <strong title={s.name}>{s.name}</strong>
                        <Signal rule={key} stock={s} badgeOnly />
                      </span>
                      <span className="db-stock-meta">
                        <small>{s.securityId}</small>
                        <small title={sortMetric.label}>
                          {sort === 'matchedMultiple' ? '量比' : sortMetric.label} {metric(sort, s.measurements)}
                        </small>
                      </span>
                    </button>
                  ))}
                </aside>
                <article>{panel}</article>
              </div>
            )}
            {layout !== 2 && panel}
          </>
        )
      )}
    </div>
  )
}

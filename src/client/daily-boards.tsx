import * as React from 'react'
import { dailyRules } from './api.ts'
import { Chart, RuleDetail, Signal, WallMetrics } from './daily-chart.tsx'
import { PlanComparison, useComparisonSnapshot } from './plan-comparison.tsx'
import { DailyStatistics } from './daily-statistics.tsx'
import { DetailIcon } from './icons.tsx'
import { ToolbarPopup } from './toolbar-popup.tsx'
import {
  clearFilters,
  boardModel,
  judgmentBasis,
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
import { planSummary, query, ruleFor, type Hub, type Params } from './hub-model.ts'
import { pageSize, useResultPage } from './hub-page.ts'
import { moveInList, PageControls } from './hub-list.tsx'
import { HubIcon } from './hub-icons.tsx'
import { Parameters } from './hub-fields.tsx'
import { boardTrack, BoardSettings, BoardHistory, SlicePicker, Slices, Tune } from './board-tools.tsx'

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
        aria-description={'按' + indicators[sort]!.label + (asc ? '升序' : '降序')}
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
  hub?: Hub
  keepComparison?: boolean
  options: MonitorPreferences
  rememberDisplay: (patch:Partial<MonitorPreferences>)=>void
  day: string
  view: number
  setView: (value: number) => void
  period: number
  start: string
  onCalendar: (board: Board, current?: boolean) => void
  onLatest: () => void
}) {
  const { day, view, setView, onCalendar, options, surface } = props
  const [choice, selectRule] = React.useState(() => monitorChoice('board', surface))
  const [customs, setCustoms] = React.useState<Board['customs']>()
  const hub = props.hub
  const comparing = !!hub && view===2 && (hub.route.tab==='compare'||hub.route.tab==='compared')
  const comparison=useComparisonSnapshot(hub?.route.tab==='compared'||!!props.keepComparison,hub?.refresh)
  const available = hub?.catalog.plans.filter(p=>hub.catalog.preferences[p.id]?.favorite!==false)
  const choices = boardChoices(available ? {...options,hidden:[...options.hidden,...hub!.catalog.plans
    .filter(p=>!available.includes(p)).map(p=>p.id)]} : options,
    available?.map(p=>p.id).filter(id=>!keys.includes(id)) ?? Object.keys(customs ?? {}))
  const key = hub?.plan.id ?? (choices.visible.includes(choice) ? choice : choices.visible[0] ?? keys[0]!)
  function setKey(next: string) {
    if(hub) hub.replace({section:hub.route.section,planId:next})
    selectRule(next)
    saveSurfacePreference('monitor-board', next, surface)
  }
  const [trial,setTrial]=React.useState<{
    key:string; date:string; version:number; params:Params
    slice:string; chartDays:number; refresh:number; board?:Board
  }>()
  const adjust=trial&&trial.key===key&&trial.date===hub?.date&&trial.version===hub?.plan.version&&props.active&&view!==2
    ? trial.params:undefined
  const slice=hub?.route.slice??(view===0?'changed':'matched')
  const [checked,setChecked]=React.useState<string[]>([])
  const [snapshot, setBoard] = React.useState<{key:string; data:Board}>()
  const board = snapshot?.key === key ? snapshot.data : undefined
  const [prefs, setPrefs] = React.useState<Record<string, Partial<ReturnType<typeof preferences>>>>({})
  const ruleId = board?.meta?.ruleId ?? hub?.plan.ruleId ?? key
  const model = React.useMemo(()=>boardModel(ruleId, board?.custom),[ruleId,board?.custom])
  const { columns, defaultSort, indicators, metric } = model
  const custom = !keys.includes(ruleId)
  const boardName = hub?.plan.name ?? (custom ? customs?.[key]?.name ?? key : rules[key])
  const tabName = (id:string) => {
    const entry = hub?.catalog.plans.find(p=>p.id===id) ?? customs?.[id]
    return entry ? entry.name + (entry.enabled ? '' : '（停用）') : rules[id]
  }
  const inMore = choices.more.includes(key)
  const prefKey = custom && !hub ? key + ':' + board?.meta?.version : key
  // 定义随发布结果异步返回。只覆盖用户改过的项，切布局时不固定初次加载的占位排序。
  const pref = {
    ...preferences(savedOrder(prefKey, surface, defaultSort), initialLayout(key, surface)),
    ...prefs[prefKey],
  }
  const { filters, selected } = pref
  const [widths,setWidths]=React.useState<Record<string,number>>({})
  React.useEffect(()=>{
    setChecked([])
    setInspecting(false)
  },[key,day,slice,adjust,props.active,hub?.route.evaluationId])
  React.useEffect(()=>{
    if(!props.active||view===2||hub?.date!==trial?.date||key!==trial?.key||hub?.plan.version!==trial?.version)setTrial(undefined)
  },[key,props.active,view,hub?.date,hub?.plan.version])
  React.useEffect(()=>{
    try{setWidths(remember('display')?JSON.parse(localStorage.getItem(preferenceKey('daily-widths-'+key,surface))??'{}'):{})}
    catch{setWidths({})}
  },[key,surface])
  function resize(id:string,width:number) {
    const next={...widths,[id]:Math.max(72,Math.min(460,Math.round(width)))}
    setWidths(next)
    saveSurfacePreference('daily-widths-'+key,JSON.stringify(next),surface)
  }
  function chooseSlice(value:string) {
    if(hub)hub.replace({...hub.route,securityId:undefined,slice:value==='matched'||value==='changed'?undefined:value})
    setView(value==='changed'?0:1)
  }
  function toggle(id:string) {setChecked(old=>old.includes(id)?old.filter(s=>s!==id):[...old,id])}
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
    setPrefs((all) => ({ ...all, [prefKey]: { ...all[prefKey], ...changes } }))
  }
  function filter(changes: Partial<Filters>) {
    if (hub?.route.securityId) hub.replace({...hub.route,securityId:undefined})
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
    if (!props.active || inspecting || comparing) return
    let ignore = false
    const identity = [key,day,slice,hub?.route.evaluationId,hub?.route.version,JSON.stringify(adjust)].join('|')
    setLoading(loaded.current !== identity)
    setError('')
    // 一次试算已含当前窗口的名单。切换筛选、窗口或刷新后再读取新截面。
    const prepared = adjust && trial?.slice===slice && trial.chartDays===options.chartDays
      && trial.refresh===hub?.refresh && trial.board
    const request = prepared ? Promise.resolve(prepared) : dailyRules<Board>('board', { targetDate: day, ruleKey: key, chartDays: options.chartDays,
      ...(hub?{slice,paged:true}:{}),
      ...(adjust?{version:hub?.plan.version,adjust}:hub?.route.version?{version:hub.route.version}:{evaluationId:hub?.route.evaluationId}) })
    request
      .then((data) => {
        if (!ignore) {
          loaded.current = identity
          setCustoms(data.customs ?? {})
          setBoard({key, data})
          onCalendar(data, !adjust && !hub?.route.version && !hub?.route.evaluationId)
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
  }, [day, key, options.chartDays, revision, props.active, comparing, props.factsToken, onCalendar, inspecting,hub?.refresh,hub?.route.evaluationId,hub?.route.version,slice,adjust])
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
    { label: signalLabel, hint: custom ? '完整条件从不符合变为符合才提示，前值未知不新增。' : signalHints[ruleId] },
    { label: '全部符合', hint: allMatchesHint },
    { label: '统计', hint: undefined },
  ]
  const trendTitle = options.chartDays ? `近${options.chartDays}日走势` : ruleId === 'drawdownRepair'
    ? '调整周期走势'
    : `近${ruleId === 'volumeMove' ? 15 : (board?.custom?.display.chart ?? board?.meta?.params.days ?? 20)}日走势`
  const marked=new Set(checked)
  const keyword=filters.query.trim().toLowerCase()
  const scoped = !!hub
  const rows = React.useMemo(() => (props.active && view!==2 && board?.items || [])
    .filter(
      (r) =>
        (scoped || view !== 0 || r.changed) &&
        (!filters.kind || filters.kind === r.kind) &&
        (!filters.state || filters.state === (r.scope.classification ?? 'unknown')) &&
        matchesGroup(filters.group, r.scope.groupIds) &&
        (!keyword||(r.securityId + r.name).toLowerCase().includes(keyword)),
    )
    .sort((a, b) => {
      const x = sortMetric.read(a.measurements),
        y = sortMetric.read(b.measurements)
      const delta = x == null ? (y == null ? 0 : 1) : y == null ? -1 :
        (typeof x==='string'||typeof y==='string'?String(x).localeCompare(String(y),'zh-CN'):Number(x)-Number(y)) * (asc ? 1 : -1)
      return delta || a.securityId.localeCompare(b.securityId)
    }), [props.active, view, board?.items, scoped, filters, keyword, sortMetric, asc])
  const focus = props.active && hub?.route.securityId
  const position = Math.max(0, rows.findIndex((r) => r.securityId === (focus||selected)))
  const page = board?.cursor ? Math.floor(position/pageSize) : 0
  const sliceRows=board?.cursor ? rows.slice(page*pageSize,(page+1)*pageSize) : rows
  const detail=useResultPage(loading ? undefined:board?.cursor,sliceRows)
  const current=detail.items[position-page*pageSize]
  const keyFocus = React.useRef(false)
  React.useEffect(()=>{
    const list=root.current?.querySelector('.db-quotes, .db-wall, .db-split aside')
    if(list)list.scrollTop=0
  },[page,filters.query,filters.state,filters.kind,filters.group,sort,asc])
  React.useEffect(()=>{
    if(!focus || !board || loading || !board.items.some(i=>i.securityId===focus)) return
    if(focus!==selected || !rows.some(i=>i.securityId===focus)) {
      update({selected:focus,filters:clearFilters})
    }
  },[focus,board,loading])
  React.useEffect(()=>{
    if(!focus || focus!==selected || loading || detail.loading || inspecting) return
    const node=root.current?.querySelector('[data-selected="true"], .db-split aside [aria-pressed="true"]')
    node?.scrollIntoView?.({block:'nearest',inline:'nearest'})
  },[focus,selected,layout,loading,detail.loading])
  React.useLayoutEffect(() => {
    if(!keyFocus.current||detail.loading)return
    keyFocus.current=false
    const list=root.current?.querySelector('.db-split aside')
    const active=document.activeElement
    if(!list || (active!==document.body&&!list.contains(active)))return
    const button=list.querySelector<HTMLButtonElement>('[aria-pressed=true]')
    button?.focus({preventScroll:true})
    button?.scrollIntoView({block:'nearest'})
  },[current,detail.loading])
  function selectStock(s: Stock) {
    if (hub?.route.securityId && s.securityId!==hub.route.securityId) hub.replace({...hub.route,securityId:undefined})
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
  const panel =
    props.active && !detail.loading && !detail.error && current && board?.meta && (inspecting || layout === 2) ? (
      <RuleDetail
        key={current.securityId+date}
        stock={current}
        board={board}
        hub={hub}
        rule={ruleId}
        embedded={layout === 2}
        narrow={props.narrow}
        onClose={() => setInspecting(false)}
        onChanged={props.onSecurityChanged}
        navigation={
          <div className="db-line db-navigation">
            <button disabled={!position} onClick={() => selectStock(rows[position - 1]!)}>上一只</button>
            {position + 1} / {rows.length}
            {hub&&board.meta?.plan&&<button onClick={()=>{
              setInspecting(false)
              hub.go({section:'tracking',track:boardTrack(board,slice,[current.securityId],adjust)})
            }}>发起跟踪</button>}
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
  const [pending,setPending]=React.useState<{ruleKey:string;targetDate:string;snapshot:string;subjects:number;matched:number;changed:number;unknown:number}>()
  React.useEffect(()=>setPending(undefined),[key,date,adjust,props.active,view,hub?.plan.version])
  async function evaluate(confirm=false) {
    setBusy(true)
    setError('')
    try {
      const request={ruleKey:key,targetDate:date}
      if(!confirm&&hub) {
        setPending(await query('previewRun',request))
        return
      }
      await dailyRules('evaluate', {...request,snapshot:pending?.snapshot})
      setPending(undefined)
      bump()
      hub?.reload()
    } catch (e) {
      setPending(undefined)
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  if (!props.active) return <div hidden ref={root}/>
  if (comparing) return (
    <div className="db-root" ref={root} data-active data-hub data-stats>
      <PlanComparison hub={hub} start={props.start} snapshot={comparison}/>
    </div>
  )
  if (!hub && customs && !choices.visible.length) return (
    <div className="db-root" ref={root}>
      <p>所有榜单均已隐藏。可在投研中枢设置中重新勾选。</p>
      <button type="button" onClick={e => props.onSettings(e.currentTarget)}>投研中枢设置</button>
    </div>
  )
  return (
    <div className="db-root" ref={root} data-active={props.active} data-hub={!!hub} data-stats={view===2} aria-busy={loading||detail.loading}>
      {hub && <div className="ih ih-board-head">
        <div className="ih-board-title">
          <div>
            <select aria-label="查看方案" value={key} aria-description={'查看方案 · '+hub.plan.name} onChange={e=>setKey(e.target.value)}>
              {hub.catalog.plans.map(p=><option key={p.id} value={p.id}>{p.name}{p.enabled?'':'（暂停）'}</option>)}
            </select>
            <small aria-description={planSummary(hub.catalog,hub.plan)}>{planSummary(hub.catalog,hub.plan)}</small>
          </div>
          <BoardSettings hub={hub} key={'settings:'+key}/>
          {board&&date&&view!==2&&!adjust&&props.active&&<BoardHistory key={'history:'+key} hub={hub} board={board}/>}
          {view!==2 && !hub.route.evaluationId && !hub.route.version?
            <Tune key={[key,hub.date,hub.plan.ruleId,hub.plan.ruleVersion,props.active].join('.')} hub={hub}
              window={{ slice, chartDays: options.chartDays }}
              onTrial={(params,board)=>setTrial(params?{key,date:hub.date,version:hub.plan.version,params,
                slice,chartDays:options.chartDays,refresh:hub.refresh,board}:undefined)}/>:
            board?.meta?.plan && ruleFor(hub.catalog,board.meta.plan) &&
              <Parameters rule={ruleFor(hub.catalog,board.meta.plan)} params={board.meta.plan.params}/>}
        </div>
        {(hub.route.evaluationId||hub.route.version)&&<div className="ih-head ih-origin">
          <small>正在查看{hub.route.evaluationId?'原发布':'指定版本回算'} · 方案 v{board?.meta?.version??'…'}</small>
          <button onClick={()=>hub.replace({section:'board',planId:key})}>查看当前结果<HubIcon name="next" size={14}/></button>
        </div>}
      </div>}
      {!!choices.tabs.length && <div className="db-tabs" data-count={choices.tabs.length} style={{'--db-count': choices.tabs.length} as React.CSSProperties}>
        {choices.tabs.map(k => (
          <button
            key={k}
            aria-description={customs?.[k] ? tabName(k) + ' · v' + customs[k]!.version : signalHints[k]}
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
              <span aria-description={allMatchesHint}>全部符合 {board?.counts[k]?.matched ?? '—'}</span>
            </span>
          </button>
        ))}
      </div>}
      <div className={'db-tools db-bar' + (more ? ' db-expanded' : '')}>
        {!hub && choices.more.length>0 && (
          <select className="db-board-picker" aria-label="更多榜单"
            data-active={inMore} value={inMore ? key : ''}
            aria-description={inMore ? boardName : '更多榜单'}
            onChange={e=>{ setLoading(true); setKey(e.target.value) }}>
            <option value="" disabled>更多榜单（{choices.more.length}）</option>
            {choices.more.map(id=><option key={id} value={id}>
              {tabName(id)}{customs?.[id] && ' · v'+customs[id]!.version}
            </option>)}
          </select>
        )}
        {hub&&board&&view!==2&&board.meta?.plan?
          <SlicePicker hub={hub} board={board} slice={slice} choose={chooseSlice} wide={canSplit}/>:
          <div className="db-segment">
          {views.map(({ label, hint }, i) => (
            <button key={i} aria-description={hint} aria-pressed={view===2?i===2:slice===['changed','matched'][i]} onClick={() => i===2||!hub?setView(i):chooseSlice(i?'matched':'changed')}>
              {label}
            </button>
          ))}
        </div>}
        {hub&&board?.meta?.plan&&view!==2&&<button type="button" className="db-open-stats" aria-label="统计"
          aria-description="查看当前方案的区间统计" onClick={()=>setView(2)}><HubIcon name="chart" size={15}/><span>统计</span></button>}
        {view !== 2 && (
          <div className="db-segment db-layout" role="group" aria-label="布局">
            {layouts.map(({ label, icon }, i) => (
              <button
                key={icon}
                type="button"
                aria-label={label}
                disabled={i === 2 && !canSplit}
                aria-description={i === 2 && !canSplit ? `左右分栏需要至少 ${splitMinWidth} 像素的榜单宽度` : label + '（' + (i + 1) + '）'}
                aria-pressed={layout === i}
                onClick={() => chooseLayout(i)}
              >
                <DetailIcon name={icon} />
              </button>
            ))}
          </div>
        )}
        <button className="db-more" aria-label={more?'收起':'更多'} aria-description={more?'收起筛选':'更多筛选和走势窗口'} aria-expanded={more} data-filtered={filtered} onClick={() => setMore(!more)}>
          <HubIcon name="filter" size={15}/><span>{more ? '收起' : '更多'}</span>
        </button>
        <div className="db-extras">
          <select aria-label={custom ? '命中类型' : typeHeaders[ruleId]} data-filtered={!!filters.kind}
            className={custom ? 'db-wide-filter' : undefined} aria-description={custom && filters.kind || undefined}
            value={filters.kind} onChange={(e) => filter({ kind: e.target.value })}>
            <option value="">{ruleId === 'volumeMove' ? '全部方向' : ruleId === 'steadyRise' ? '全部量能' : custom ? '全部类型' : '全部阶段'}</option>
            {(custom ? Array.from(new Set(board?.items.map(r=>r.kind)??[])) : kinds[ruleId]!).map((k) => (
              <option key={k} value={k}>{custom ? k : kindLabel(k)}</option>
            ))}
          </select>
          <select aria-label="归类" aria-description="按判定日的归类状态筛选" data-filtered={!!filters.state}
            value={filters.state} onChange={(e) => filter({ state: e.target.value })}>
            <option value="">全部归类</option>
            {Object.entries(states).map(([k, n]) => (
              <option key={k} value={k}>
                {n}
              </option>
            ))}
          </select>
          <select aria-label="观察组" className="db-wide-filter" data-filtered={!!filters.group}
            aria-description={board?.groups[filters.group] ? '判定日观察组 · ' + board.groups[filters.group] : '按判定日所属的观察组筛选'}
            value={filters.group} onChange={(e) => filter({ group: e.target.value })}>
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
          {view !== 2 && props.active && (
            <select aria-label="走势图窗口" aria-description="走势图窗口" value={options.chartDays}
              onChange={e=>props.rememberDisplay({chartDays:+e.target.value})}>
              <option value={0}>跟随规则</option>
              {[20,60,120,250].map(n=><option key={n} value={n}>近 {n} 日</option>)}
            </select>
          )}
          <input
            type="search"
            aria-label="名称或代码"
            placeholder="名称/代码"
            data-filtered={!!filters.query}
            value={filters.query}
            onChange={(e) => filter({ query: e.target.value })}
          />
          {view !== 2 && props.active && (
            <BoardSort key={key} model={model} sort={sort} asc={asc} onChange={update} />
          )}
        </div>
        <div className="db-actions">
          <button type="button" className="db-evaluate" aria-label={evaluateLabel}
            aria-description={evaluateLabel + ' · ' + boardName + (date ? ' · ' + date : '')}
            disabled={!date || busy || props.busy || loading || !!adjust || !!hub?.route.evaluationId || !!hub?.route.version || (hub && !hub.plan.enabled)} onClick={() => void evaluate()}>
            <DetailIcon name="update" />
            {!props.narrow && <span>{evaluateLabel}</span>}
          </button>
        </div>
      </div>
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
      {pending&&pending.ruleKey===key&&pending.targetDate===date&&<div className="ih ih-summary" role="alertdialog" aria-label="核对正式评估">
        <b>{boardName} · {date} · 完整范围 {pending.subjects} 只</b>
        <p>符合 {pending.matched} · 信号 {pending.changed} · 未知 {pending.unknown}。按当日方案发布，可能发起或推进跟踪。相同依据复用原发布，临时筛选不参与。</p>
        <div className="ih-actions"><button onClick={()=>setPending(undefined)} disabled={busy}>取消</button>
          <button className="ih-primary" disabled={busy} onClick={()=>void evaluate(true)}>确认正式评估</button>
        </div>
      </div>}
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
            {board?.job.state === 'paused' ? '补算已暂停，请在发布历史与回算中继续。'
              : calendar.error ? `${calendar.month} 补齐失败，稍后自动重试。`
              : `正在补齐 ${calendar.month}，目标 ${calendar.target} 日。`}
          </span>
          {calendar.error && board?.job.state !== 'paused' && (
            <button aria-description={calendar.error} disabled={retrying || busy || props.busy} onClick={() => void retryCalendar()}>
              重新补齐日历
            </button>
          )}
        </div>
      )}
      {loading && <p role="status">读取榜单…</p>}
      {view===2&&date&&hub&&<PlanComparison hub={hub} start={props.start} snapshot={comparison}/>}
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
        props.active && !loading &&
        board && (
          <>
            {hub&&<Slices hub={hub} board={board} conditions={{filters,sort,asc}} current={current} rows={rows} slice={slice} choose={chooseSlice} checked={checked} check={setChecked} adjust={adjust}/>}
            <div className="db-summary">
              <span>
                {!hub && custom && board.custom && board.custom.name + ' · '}
                {adjust ? '临时试调 · 基于方案' : board.meta ? (origins[board.meta.source] ?? '原发布') : '未发布'}{' '}
                {board.meta && 'v' + board.meta.version}
                {count && ` · 可评估 ${count.evaluated}/${count.subjects} · 显示 ${rows.length} 只`}
                {count && ' · 按' + sortMetric.label + order}
              </span>
              {filtered&&<button className="db-reset" onClick={()=>filter(clearFilters)}>清除筛选</button>}
              {board.cursor&&<PageControls index={page} total={rows.length} pageSize={pageSize} go={n=>selectStock(rows[n*pageSize]!)}/>}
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
            {detail.error?<p role="alert">{detail.error} <button onClick={()=>{setInspecting(false);setTrial(t=>t&&{...t,board:undefined});bump()}}>重新读取</button></p>:
              detail.loading?<p role="status">正在读取第 {page+1} 页走势与依据…</p>:
              !rows.length ? (
              <div className="db-empty">
                <span>{filtered&&board.items.length?'当前筛选没有匹配的股票。':hub?.route.slice&&board.meta?'当前名单没有股票。':empty}</span>
                {filtered&&!!board.items.length?<button onClick={()=>filter(clearFilters)}>清除筛选</button>:
                  !view && !!count?.matched && <button onClick={() => chooseSlice('matched')}>查看全部符合 {count.matched} 只</button>}
                {hub && !filtered && !count?.matched && board.funnel?.some(f=>f.near>0) && (
                  <div className="db-near">
                    <small>查看只差一项条件的股票，名单可能重叠</small>
                    {board.funnel.filter(f=>f.near>0).map(f=>
                      <button key={f.id} onClick={()=>chooseSlice('near:'+f.id)}>
                        仅差{f.name} <b>{f.near}</b><HubIcon name="next" size={13}/>
                      </button>)}
                  </div>
                )}
              </div>
            ) : layout === 0 ? (
              <div className="db-scroll db-quotes" data-rule={ruleId}>
                <table>
                  <thead>
                    <tr>
                      <th>证券</th>
                      <th>{custom ? '命中类型' : typeHeaders[ruleId]}</th>
                      <th className="db-trend-column">{trendTitle}</th>
                      {columns.map(f => (
                        <th key={f} style={widths[f]?{width:widths[f],minWidth:widths[f]}:undefined} aria-sort={sort === f ? (asc ? 'ascending' : 'descending') : undefined}>
                          <button onClick={() => chooseSort(f)}>
                            {indicators[f]!.label}
                            {sort === f ? (asc ? ' ↑' : ' ↓') : ''}
                          </button>
                          {hub&&<span role="separator" className="ih-resize" tabIndex={0} aria-orientation="vertical"
                            aria-label={'调整'+indicators[f]!.label+'列宽'} aria-valuenow={widths[f]??100}
                            aria-valuemin={72} aria-valuemax={460}
                            onKeyDown={e=>{if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();resize(f,(widths[f]??100)+(e.key==='ArrowLeft'?-10:10))}}}
                            onPointerDown={e=>{
                              e.preventDefault()
                              const handle=e.currentTarget,x=e.clientX,w=handle.parentElement!.offsetWidth
                              handle.setPointerCapture(e.pointerId)
                              handle.onpointermove=event=>resize(f,w+event.clientX-x)
                              handle.onlostpointercapture=()=>{handle.onpointermove=null}
                            }}/>}

                        </th>
                      ))}
                      <th>判定依据</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.items.map((s) => (
                      <tr key={s.securityId} data-selected={selected === s.securityId} onClick={() => inspect(s)}>
                        <td>{hub&&<input type="checkbox" aria-label={'选取'+s.name} checked={marked.has(s.securityId)}
                          onClick={e=>e.stopPropagation()} onChange={()=>toggle(s.securityId)}/>}{name(s)}</td>
                        <td>
                          <Signal rule={ruleId} stock={s} />
                        </td>
                        <td className="db-trend-column" data-trend={trendTitle}>
                          <Chart stock={s} rule={ruleId} />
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
                            {judgmentBasis(ruleId, s, slice)}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : layout === 1 ? (
              <div className="db-wall">
                {detail.items.map((s) => (
                  <button key={s.securityId} type="button" aria-haspopup="dialog"
                    data-selected={selected === s.securityId} onClick={() => inspect(s)}>
                    <span className="db-wall-heading">
                      <strong className="db-wall-name" aria-description={s.name}>{s.name}</strong>
                      <small>{s.securityId}</small>
                      <Signal rule={ruleId} stock={s} />
                    </span>
                    <span className="db-wall-plot"><Chart stock={s} rule={ruleId} /></span>
                    <WallMetrics rule={ruleId} model={model} sort={sort} stock={s} />
                  </button>
                ))}
              </div>
            ) : (
              <div className="db-split">
                <aside aria-label="榜单股票">
                  {detail.items.map((s,i) => (
                    <button key={s.securityId} aria-pressed={s === current} tabIndex={s === current?0:-1}
                      onKeyDown={e=>{
                        if(e.altKey||e.metaKey||e.ctrlKey||e.shiftKey)return
                        const next=moveInList(e.key,page*pageSize+i,pageSize,rows.length)
                        if(next==null)return
                        e.preventDefault()
                        if(next!==position){
                          keyFocus.current=true
                          selectStock(rows[next]!)
                        }
                      }} onClick={() => selectStock(s)}>
                      <span className="db-stock-heading">
                        <strong aria-description={s.name}>{s.name}</strong>
                        <Signal rule={ruleId} stock={s} />
                      </span>
                      <span className="db-stock-meta">
                        <small>{s.securityId}</small>
                        <small aria-description={sortMetric.label}>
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

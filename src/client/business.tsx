import { InvestmentEffect } from './investment-effect.tsx'
import { importWindow } from './daily-model.ts'
import { typography } from './theme.ts'
import paginationCss from './pagination.css'
import selectCss from './select.css'
import { useListPage } from './pagination.tsx'
import * as React from 'react'
import { prefillDeliveryDraft } from './session-delivery.ts'
import { useTooltips } from './tooltips.ts'
import tooltipsCss from './tooltips.css'
import paletteCss from './palette.css'
import businessCss from './business.css'
import { businessHistory, type OperationRecord, businessState, type BusinessMode, type BusinessState } from './api.ts'

export const labels = { read: '只读研究', smart: '智能协作', auto: '自主操作' }
export const descriptions = {
  read: '只研究，不修改个人业务记录。按需行情补取另有开关。',
  smart: '指定的常规变更最多 10 项免确认。AI 代选、超量或重要变更须确认。',
  auto: '仅在本次明确任务中，AI 可自行选择并直接处理最多 50 项常规变更。重要变更仍须确认。指定范围行情可超过 200 只。',
}
const actions: Record<string, string> = {
  investment: '投研中枢',
  custom: '自定义规则',
  indicator: '指标变更',
  parameters: '调整每日规则参数',
  later: '稍后处理', dismiss: '暂不关注', clear: '清理归类任务', reclassify: '重新归类',
  join: '加入观察组', leave: '移出观察组', star: '调整星标',
  'group.create': '新建观察组', 'group.rename': '重命名观察组', 'group.delete': '删除观察组（不可撤销）',
  'note.create': '新增笔记', 'note.update': '修改笔记', 'note.delete': '删除笔记（不可撤销）',
}
const statuses: Record<string, string> = {
  submitted: '已提交行情请求，请核对实际覆盖', pending: '待本人确认', running: '正在执行', done: '已处理', stopped: '已停止', denied: '已拒绝', failed: '需要重新核对',
}
const button: React.CSSProperties = { color: 'inherit', border: '1px solid var(--ds-control-border)', borderRadius: 8, padding: '4px 8px', background: 'transparent', cursor: 'pointer' }

const states: Record<string, string> = { pending: '待归类', observed: '观察中', dismissed: '暂不关注', later: '稍后处理', cleared: '已清理' }

function fields(value: unknown): string {
  if (Array.isArray(value)) return value.map(fields).join('、') || '无'
  if (value && typeof value === 'object') return Object.entries(value).map(([k, v]) =>
    (k === 'groupIds' ? '观察组' : k) + ' ' + fields(v)).join('，') || '无'
  return typeof value === 'boolean' ? (value ? '开启' : '关闭') : String(value ?? '无')
}

function RuleChange({ effect }: { effect: Record<string, unknown> }) {
  const rule = effect.definition as { name:string; display:{type:string; chart:number; direction:string; sort:number; columns:number[]} }
  const counts = effect.counts as Record<string,number>
  const view = rule.display
  return <div>
    {effect.enabled ? '启用' : effect.wasEnabled ? '停用' : '保存为停用'} · {rule.name} v{String(effect.version)}
    <div>{String(effect.before)} → {String(effect.after)}</div>
    {effect.parameters != null && <div>锁定内置参数 {fields(effect.parameters)}</div>}
    <div>{String(effect.targetDate)} · 导入股票跟踪期限 {importWindow(Number(effect.importDays))} · {counts.total} 只</div>
    <div>符合 {counts.before} → {counts.after}，保留 {counts.kept}，新增 {counts.added}，排除 {counts.removed}，缺口 {counts.gap}</div>
    {effect.admission === true && <div>同时验证入库{String(effect.admissionName ?? '趋势效率')}</div>}
    <div>{view.type} · 显示 {view.columns.map(i=>i+1).join('、')} 列 · 第 {view.sort+1} 列{view.direction==='asc'?'升序':'降序'} · {view.chart} 日走势</div>
  </div>
}

function target(i: Record<string, unknown>) {
  return [i.securityId, i.noteId, i.name].filter(Boolean).join(' · ')
}

function Skipped({ items }: { items: OperationRecord['skipped'] }) {
  return items.length ? <details><summary>已符合 · {items.length} 项</summary>
    {items.map((i, index) => <div key={index}>{actions[String(i.action)]} {target(i)} {String(i.groupId ?? '')}
      {i.action === 'star' && (i.starred ? ' 加星' : ' 取消星标')}</div>)}
  </details> : null
}

function OperationItem({ row, active, pending, undo }: {
  row: OperationRecord['items'][number]; active: boolean; pending?: boolean; undo: boolean
}) {
  const i = row.item
  const g = row.before.group as { name?: string } | undefined
  const sid = String(i.securityId ?? row.before.security_id ?? '')
  const who = row.securityName ? row.securityName + ' ' + sid.split('.')[0] : target(i) || sid
  const previous = states[String(row.before.state)]
  const next = states[String(row.effect.state)]
  return <details>
    <summary>{!pending && <>{row.restoredBy ? '已恢复' : row.committedAt ? '已完成' : row.failure ? row.failure : row.started && active ? '核对中' : active ? '等待执行' : '未执行'} · </>}
      <strong>{who}</strong> {String(g?.name ?? row.before.name ?? i.groupId ?? '')}
      {next && previous && <span className="ds-change-state">{previous} → {next}</span>}
      {(!next || !previous || ['join','leave','star'].includes(String(i.action))) && <> {undo && '撤销'}{actions[String(i.action)]}</>}
      {row.effect.deleteGroup === true && ' · 仅删除仍未变更的原空组及浏览位置（不可撤销）'}
      {row.effect.deleteNote === true && ' · 删除原笔记（不可撤销）'}
      {row.effect.removeMember === true && ' · 移出观察组'}
      {i.action==='investment'&&<InvestmentEffect effect={row.effect}/>}
      {i.action === 'custom' && <RuleChange effect={row.effect} />}
      {i.action === 'indicator' && <div>
        {({ save: '验证入库与同步更新', delete: '删除全部试验版本', fault: '标记异常并暂停关联计算', archive: '归档' } as Record<string, string>)[String(row.effect.operation)]}
        {String((i.indicator as Record<string, unknown>)?.reason ?? '')}
        {Array.isArray(row.effect.impact) && row.effect.impact.map(r => <div key={r.id + ':' + r.version}>
          {r.name}（{r.id} v{r.version}）{r.enabled === false ? ' · 保持停用' : r.enabled ? ' · 已启用' : ''}
          {r.usage && ' · 使用区间 ' + r.usage.join(' 至 ')}
          {r.before && <div>原定义 {JSON.stringify(r.before)} · 原试算 {fields(r.oldTrial)}</div>}
          {r.after && <div>新定义 {JSON.stringify(r.after)} · 样本试算 {fields(r.trial)}</div>}
        </div>)}
      </div>}
      {i.action === 'parameters' && Array.isArray(row.effect.diff) && row.effect.diff.map(d =>
        <div key={d.label}>{d.label}　{String(d.before)} → {String(d.after)}</div>)}
      {row.effect.removedStar === true && ' · 清除星标'}
      {row.effect.starred != null && (row.effect.starred ? ' · 恢复星标' : ' · 恢复为无星标')}
      {row.effect.joinedAt != null && ' · 恢复入组时间 ' + new Date(String(row.effect.joinedAt)).toLocaleString()}
      {row.effect.restoreBody != null && ' · 恢复正文 ' + String(row.effect.restoreBody)}
      {row.effect.restoreName != null && ' · 恢复组名 ' + String(row.effect.restoreName)}
      {!undo && i.action === 'star' && (i.starred ? ' 加星' : ' 取消星标')}
      {!undo && i.body != null && ' 正文 ' + String(i.body)}
      {row.effect.emptyGroup === true && ' 清空观察组'}
      {i.action === 'group.delete' && <div>涉及 {String(row.effect.memberCount)} 只，离开全部组 {String(row.effect.exitAllCount)} 只，
        清除 {String(row.effect.stars)} 个星标，转为暂不关注 {String(row.effect.observedToDismissed)} 只。
        {String(row.effect.notice)}</div>}
      {row.effect.lastGroup === true && ' 离开全部观察组'}
      {row.effect.state != null && !previous && ' 归类变为 ' + (next ?? String(row.effect.state))}
      {row.effect.changedSince === true && <span role="alert">已有后续改动，将保留新内容</span>}
    </summary>
    {i.action==='investment'&&<div>
      <b>采用条件</b><div>{fields(i.request)}</div>
      {row.committedAt&&<><b>实际回执</b><div>{fields(row.after)}</div></>}
    </div>}
    {row.before.body != null && <div>原正文 · {String(row.before.body)}</div>}
    {row.before.state != null && <div>原归类 · {states[String(row.before.state)] ?? String(row.before.state)}</div>}
    {row.committedAt && <div>完成于 {new Date(row.committedAt).toLocaleString()}</div>}
    {row.restoredBy && <div>已撤销</div>}
    {row.unavailable && <div>{row.unavailable}</div>}
  </details>
}

function outcome(record: OperationRecord) {
  const restored = record.items.filter(row => row.restoredBy).length
  return [
    record.done && (record.undo ? '恢复 ' : '成功 ') + record.done + ' 项',
    restored && '其中已恢复 ' + restored + ' 项',
    record.unchanged && '无变化 ' + record.unchanged + ' 项',
    record.failed && '失败 ' + record.failed + ' 项',
    record.remaining && (record.status === 'running' ? '剩余 ' : '未执行 ') + record.remaining + ' 项',
  ].filter(Boolean).join(' · ')
}

function headline(plan: OperationRecord) {
  const { items, status, undo, market } = plan
  if (market) return statuses[status] + ' · ' + (market.full ? '全量行情更新' : '行情补取')
  if (status === 'running') return '正在执行 · ' + plan.done + ' / ' + plan.total
  if (status !== 'pending') {
    if (status === 'done' && plan.done) return (undo ? '已恢复 ' : '已完成 ') + plan.done + ' 项操作'
    return statuses[status]
  }
  if (undo) return '确认撤销 ' + plan.total + ' 项操作？'
  const action = String(items[0]?.item.action)
  if (items.every(r => r.item.action === action) && actions[action]) {
    if (action === 'later' || action === 'dismiss') return 'AI 想把 ' + plan.total + ' 只标为「' + actions[action] + '」'
    return 'AI 请求' + actions[action] + ' · ' + plan.total + ' 项'
  }
  return 'AI 请求修改 ' + plan.count + ' 个对象'
}

function ContinuePlan({ record }: { record: OperationRecord }) {
  const [notice, setNotice] = React.useState('')
  if (record.undo || record.market || !['failed','stopped'].includes(record.status) ||
      !record.failed && !record.remaining) return null
  if (record.continued) return <small>已另行继续，请核对后续记录。</small>
  return <div>
    <button type="button" style={button} disabled={!!notice} onClick={async () => {
      setNotice('正在准备…')
      const prompt = '请先核对计划 ' + record.id + ' 的回执，只继续未提交的部分，使用 resume，不要重复已完成的操作。'
      const result = await prefillDeliveryDraft(record.sessionId, prompt, 'append')
      setNotice(result.kind === 'result' && result.result === 'applied'
        ? result.openFailed ? '已写入原会话，请打开核对后发送。' : '已加入草稿，请核对后发送。'
        : '未写入，请稍后重新打开记录再试。')
    }}>在原会话准备继续</button>
    <small role="status">{notice || '核对回执，仅继续未提交项。'}</small>
  </div>
}

function PlanPanel({ plan, busy, act }: {
  plan: OperationRecord; busy: boolean; act(op: string): void
}) {
  const pending = plan.status === 'pending'
  const active = pending || plan.status === 'running'
  const undo = !!plan.undo
  const reversible = plan.items.filter(row => row.reversible).length
  const rows = <>
    {plan.market?.securityIds.join('、')}
    {plan.items.map(row => <OperationItem key={row.requestId} row={row} active={active} pending={pending} undo={undo}/>)}
    <Skipped items={plan.skipped} />
  </>
  return <section className="ds-mode-plan">
    <strong aria-live="polite">{headline(plan)}</strong>
    <small>{undo ? '撤销将保留后续修改' : plan.intent === 'choose' ? '由 AI 选择' : '按你的指令'} · {plan.source}</small>
    {plan.error && <div role="alert">{plan.error}</div>}
    {!pending && !plan.market && <div>{outcome(plan)}</div>}
    {active ? <div className="ds-mode-items">{rows}</div> : !plan.market &&
      <details><summary>查看明细 · {plan.total + plan.unchanged} 项</summary>{rows}</details>}
    {pending && !plan.market && !undo && <small>{reversible === plan.total ? '完成后可在保留期内申请撤销' :
      reversible ? '其中 ' + (plan.total - reversible) + ' 项不可撤销' : '本次操作不可撤销'}。仅允许本次，不改变协作模式。</small>}
    {active && <div className="ds-mode-actions">
      {pending && <button type="button" className="ds-mode-primary" disabled={busy} onClick={() => act('allow')}>{undo ? '确认撤销' : '允许本次'}</button>}
      <button type="button" disabled={busy} onClick={() => act(pending ? 'deny' : 'stop')}>
        {pending ? undo ? '取消撤销' : '拒绝' : '停止后续操作'}</button>
      {!pending && <small>已提交项将保留</small>}
    </div>}
    {!!plan.recoverable && <button className="ds-mode-undo" type="button" disabled={busy} onClick={() => act('undo')}>撤销本次操作</button>}
    <ContinuePlan record={plan} />
  </section>
}
export function BusinessControl(props: { sessionId: string; current(): boolean; open(): void; icon: React.ReactNode }) {
  const [state, setState] = React.useState<BusinessState>()
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const panel = React.useRef<HTMLDivElement>(null)
  const trigger = React.useRef<HTMLButtonElement>(null)
  const [open, setOpen] = React.useState(false)
  const [manage, setManage] = React.useState(false)
  useTooltips(trigger)
  const panelId = React.useId()
  const seq = React.useRef(0)
  const saving = React.useRef(false)
  const reading = React.useRef(false)
  const current = React.useRef(props.current)
  current.current = props.current
  const refresh = React.useCallback(async (input?: Parameters<typeof businessState>[1]) => {
    if (saving.current || !current.current()) return
    const token = ++seq.current
    reading.current = true
    if (input) { saving.current = true; setBusy(true); setError('') }
    try {
      const next = await businessState(props.sessionId, input, !!panel.current?.matches(':popover-open'))
      if (token === seq.current) {
        setState(next)
        if (input) setError('')
      }
    } catch (cause) {
      if (token === seq.current) {
        setError(cause instanceof Error ? cause.message : '操作失败，请刷新')
      }
    } finally {
      if (token === seq.current) reading.current = false
      if (input) { saving.current = false; setBusy(false) }
    }
  }, [props.sessionId])
  const plan = state?.plan
  const record = plan?.items ? { ...plan, sessionId: props.sessionId } : undefined
  const pending = plan?.status === 'pending'
  const active = pending || plan?.status === 'running'
  React.useEffect(() => { void refresh({ op: 'remember' }) }, [refresh])
  React.useEffect(() => {
    const timer = setInterval(() => {
      if (!current.current()) panel.current?.hidePopover()
      else if (!document.hidden && !reading.current) void refresh()
    }, active ? 650 : 2500)
    return () => clearInterval(timer)
  }, [active, refresh])
  React.useLayoutEffect(() => {
    const popup = panel.current!
    const anchor = trigger.current!
    const position = () => {
      const rect = anchor.getBoundingClientRect()
      const above = rect.top >= innerHeight - rect.bottom
      popup.style.bottom = above ? (innerHeight - rect.top + 6) + 'px' : 'auto'
      popup.style.top = above ? 'auto' : (rect.bottom + 6) + 'px'
      popup.style.maxHeight = Math.max(0, (above ? rect.top : innerHeight - rect.bottom) - 16) + 'px'
      popup.style.left = Math.max(8, Math.min(rect.left, innerWidth - popup.offsetWidth - 8)) + 'px'
    }
    const toggle = () => {
      const visible = popup.matches(':popover-open')
      setOpen(visible)
      if (visible) {
        position()
        void refresh()
      } else {
        setManage(false)
        popup.scrollTop = 0
      }
    }
    popup.addEventListener('toggle', toggle)
    const observer = new ResizeObserver(position)
    observer.observe(anchor)
    observer.observe(popup)
    window.addEventListener('resize', position)
    return () => {
      popup.removeEventListener('toggle', toggle)
      observer.disconnect()
      window.removeEventListener('resize', position)
    }
  }, [refresh])
  React.useLayoutEffect(() => {
    if (!open) return
    const popup = panel.current!
    popup.scrollTop = 0
    popup.focus({ preventScroll: true })
  }, [manage, open, plan?.id, plan?.status])
  const mode = state ? labels[state.mode] : '核对模式'
  const status = pending ? '待确认' : active ? plan?.total ? plan.done + '/' + plan.total : '执行中' : mode
  return <>
    <style>{paletteCss + businessCss + paginationCss + selectCss + tooltipsCss}</style>
    <button ref={trigger} type="button" style={typography} className="ds-mode-trigger" aria-label={'DailyScreen AI 协作 · ' + status} data-active={active || undefined}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={panelId}
      aria-description={'DailyScreen · ' + mode + (active ? ' · ' + status : '')}
      {...{ popovertarget: panelId }}>
      <span className="ds-mode-icon" data-active={active || undefined}>{props.icon}</span>
      <span className="ds-mode-text">{status}</span>
      <svg className="ds-mode-arrow" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
        <path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
      </svg>
    </button>
    <div ref={panel} id={panelId} {...{ popover: 'auto' }} role="dialog" aria-label="DailyScreen AI 协作" tabIndex={-1}
      style={typography} className="ds-mode-popup" data-wide={!!plan || manage || undefined} onClick={e => e.stopPropagation()}>
      <div className="ds-mode-heading">
        {manage && <button type="button" onClick={() => setManage(false)}>‹ 返回</button>}
        {manage ? '当前会话 · 操作记录' : 'DailyScreen · AI 协作'}
      </div>
      {error && <div role="alert">{error} <button type="button" onClick={() => { setError(''); void refresh() }}>重新读取</button></div>}
      {state && <>
        {!manage && record && <PlanPanel key={record.id} plan={record} busy={busy || !!error}
          act={op => void refresh({ op, planId: record.id })} />}
        {!manage && plan && !record && <p role="status">正在核对操作…</p>}
        {!manage && <details className="ds-mode-options" key={plan ? 'plan' : 'idle'} open={!plan}>
          <summary>当前会话 · {mode}</summary>
        {(Object.keys(labels) as BusinessMode[]).map(value =>
          <button type="button" className="ds-mode-row" key={value} disabled={busy} aria-pressed={value === state.mode}
            onClick={() => void refresh({ op: 'mode', mode: value })}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d={value === 'read' ? 'M2 12Q12 -3 22 12Q12 27 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0' :
                value === 'smart' ? 'M12 3 4 6v6q0 6 8 9 8-3 8-9V6ZM8.5 12l2.5 2.5 5-5' : 'M14 2 4 14h7l-1 8 10-12h-7Z'} />
            </svg>
            <span>{labels[value]}<small>{descriptions[value]}</small></span>
            {value === state.mode && <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <path d="m3 8 3.5 3.5L13 5" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>}
          </button>)}
          <small>提问和追问不需要切换模式。新会话默认值在「设置 → AI 协作」中调整。</small>
        </details>}
        {!manage && <div className="ds-mode-footer">
          <button type="button" onClick={() => setManage(true)}>操作记录</button>
          <button type="button" onClick={() => { panel.current?.hidePopover(); props.open() }}>打开工作台</button>
        </div>}
        {open && manage && <div className="ds-mode-management">
          <OperationHistory revision={plan?.id + '/' + plan?.status} sessionId={props.sessionId} changed={() => void refresh()} />
        </div>}
      </>}
    </div>
  </>
}

function TechnicalDetails({ record }: { record: OperationRecord }) {
  const [open, setOpen] = React.useState(false)
  return <details onToggle={e => setOpen(e.currentTarget.open)}><summary>技术详情</summary>
    {open && <pre style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(record, null, 2)}</pre>}
  </details>
}

export function OperationHistory({ sessionId, changed, revision }: { sessionId?: string; changed?: () => void; revision?: string }) {
  const [records, setRecords] = React.useState<OperationRecord[]>([])
  const [reload, refresh] = React.useReducer(n => n + 1, 0)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [query, setQuery] = React.useState('')
  React.useEffect(() => {
    if (busy) { setRecords([]); return }
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    async function load() {
      try {
        const started = Date.now()
        const result = await businessHistory(sessionId)
        if (!live) return
        setRecords(result.records)
        if (result.expiresInMs != null) {
          const remaining = result.expiresInMs - (Date.now() - started)
          timer = setTimeout(() => { setRecords([]); refresh() }, Math.min(2_000_000_000, Math.max(0, remaining)))
        }
      } catch (cause) {
        if (live) { setRecords([]); setError(String(cause)) }
      }
    }
    void load()
    return () => { live = false; clearTimeout(timer) }
  }, [sessionId, revision, reload, busy])
  async function act(record: OperationRecord, op: string) {
    setBusy(true)
    setError('')
    try {
      await businessState(record.sessionId, { op, planId: record.id })
      changed?.()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '请重新核对操作')
    } finally { setBusy(false) }
  }
  const search = query.trim()
  const matches = React.useMemo(() => search ? records.filter(r => JSON.stringify(r).includes(search)) : records, [records, search])
  const history = useListPage('操作记录', matches, 10, JSON.stringify([sessionId, search]))
  return <div style={{ display: 'grid', gap: 8, overflowWrap: 'anywhere' }}>
      <small>保留期限见 AI 协作设置。撤销会保留后续人工修改。删除和规则变更不可撤销。</small>
      <div style={{ display: 'flex', gap: 8 }}>
        <input aria-label="搜索操作记录" placeholder="搜索指令、证券或编号" value={query}
          onChange={e => setQuery(e.target.value)} style={{ flex: 1, minWidth: 0, padding: 8, border: '1px solid var(--ds-control-border)', borderRadius: 8 }} />
        <button type="button" style={button} disabled={busy} onClick={() => { setError(''); refresh() }}>刷新</button>
      </div>
      {error && <div role="alert">{error}</div>}
      {!error && !matches.length && (search ? '没有匹配的记录' : '暂无操作记录')}
      {history.pager}
      {history.items.map(r =>
        <section key={r.id} style={{ borderTop: '1px solid var(--ds-border)', paddingTop: 8 }}>
          <small>{new Date(r.createdAt).toLocaleString()} · {statuses[r.status]}</small>
          <div><strong>{r.undo ? '撤销 · ' : ''}{r.source}</strong></div>
          {r.status !== 'pending' && <div>{outcome(r)}</div>}
          {r.error && <div role="alert">{r.error}</div>}
          <ContinuePlan record={r} />
          <details open={r.status === 'pending' && !!r.undo}>
            <summary>查看明细 · {r.total + r.unchanged} 项</summary>
            {r.partial && <small>部分明细已过期</small>}
            {r.items.map(row => <OperationItem key={row.requestId} row={row} active={r.status === 'running'} pending={r.status === 'pending'} undo={!!r.undo} />)}
            <Skipped items={r.skipped} />
            {!sessionId && <TechnicalDetails record={r} />}
          </details>
          {!!r.recoverable && <button type="button" style={button} disabled={busy}
            onClick={() => void act(r, 'undo')}>撤销本次操作</button>}
          {r.status === 'pending' && r.undo && <>
            <button type="button" style={button} disabled={busy} onClick={() => void act(r, 'allow')}>确认撤销</button>{' '}
            <button type="button" style={button} disabled={busy} onClick={() => void act(r, 'deny')}>取消撤销</button>
          </>}
        </section>)}
    </div>
}

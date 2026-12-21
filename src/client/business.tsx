import * as React from 'react'
import { businessHistory, type OperationRecord, businessState, type BusinessMode, type BusinessState } from './api.ts'

const labels = { read: '只读研究', smart: '智能协作', auto: '自主操作' }
const descriptions = {
  read: '只研究，不修改个人业务记录。按需行情补取另有开关。',
  smart: '明确指定的常规变更最多 10 项直接执行。委托 AI 选择、超过 10 项或重要变更均须确认。',
  auto: '仅在本次明确任务中，AI 可自行选择并直接处理最多 50 项常规变更。重要变更仍须确认。指定范围行情可超过 200 只。',
}
const actions: Record<string, string> = {
  later: '稍后处理', dismiss: '暂不关注', clear: '清理归类任务', reclassify: '重新归类',
  join: '加入观察组', leave: '移出观察组', star: '调整星标', rule: '修改监控规则',
  'group.create': '新建观察组', 'group.rename': '重命名观察组', 'group.delete': '删除观察组（不可撤销）',
  'note.create': '新增笔记', 'note.update': '修改笔记', 'note.delete': '删除笔记（不可撤销）',
}
const statuses: Record<string, string> = {
  submitted: '已提交行情请求，请核对实际覆盖', pending: '待本人确认', running: '正在执行', done: '已处理', stopped: '已停止', denied: '已拒绝', failed: '需要重新核对',
}
const button: React.CSSProperties = { color: 'inherit', border: '1px solid GrayText', borderRadius: 8, padding: '4px 8px', background: 'transparent', cursor: 'pointer' }

function OperationItem({ row, active, undo }: {
  row: OperationRecord['items'][number]; active: boolean; undo: boolean
}) {
  const i = row.item
  const g = row.before.group as { name?: string } | undefined
  return <details>
    <summary>{row.committedAt ? '已完成' : row.failure ? row.failure : row.started && active ? '核对中' : '未执行'} · {undo && '撤销'}{actions[String(i.action)]}
      {' '}{String(i.securityId ?? i.noteId ?? i.ruleKey ?? i.name ?? '')} {String(g?.name ?? row.before.name ?? i.groupId ?? '')}
      {row.effect.deleteGroup === true && ' · 仅删除仍未变更的原空组及浏览位置（不可撤销）'}
      {row.effect.deleteNote === true && ' · 删除原笔记（不可撤销）'}
      {row.effect.removeMember === true && ' · 移出观察组'}
      {i.action === 'rule' && ' · 不可撤销'}
      {row.effect.restoreBody != null && ' · 恢复正文 ' + String(row.effect.restoreBody)}
      {row.effect.restoreName != null && ' · 恢复组名 ' + String(row.effect.restoreName)}
      {row.effect.reason != null && ' · 恢复理由 ' + String(row.effect.reason)}
      {!undo && i.action === 'star' && (i.starred ? ' 加星' : ' 取消星标')}
      {!undo && i.reason != null && ' 理由 ' + String(i.reason)}
      {!undo && i.body != null && ' 正文 ' + String(i.body)}
      {row.effect.removedReason != null && ' 清除理由 ' + String(row.effect.removedReason)}
      {row.effect.emptyGroup === true && ' 清空观察组'}
      {i.action === 'group.delete' && <div>涉及 {String(row.effect.memberCount)} 只，离开全部组 {String(row.effect.exitAllCount)} 只，
        清除 {String(row.effect.stars)} 个星标和 {String(row.effect.reasons)} 条理由，转为暂不关注 {String(row.effect.observedToDismissed)} 只。
        {String(row.effect.notice)}</div>}
      {row.effect.lastGroup === true && ' 离开全部观察组'}
      {row.effect.state != null && ' 归类变为 ' + String(row.effect.state)}
    </summary>
    <pre style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(row, null, 2)}</pre>
  </details>
}

export function BusinessControl(props: { sessionId: string; current(): boolean; open(): void; icon: React.ReactNode }) {
  const [state, setState] = React.useState<BusinessState>()
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const panel = React.useRef<HTMLDialogElement>(null)
  const seq = React.useRef(0)
  const saving = React.useRef(false)
  const current = React.useRef(props.current)
  current.current = props.current
  const refresh = React.useCallback(async (input?: Parameters<typeof businessState>[1]) => {
    if (saving.current || !current.current()) return
    const token = ++seq.current
    if (input) { saving.current = true; setBusy(true) }
    try {
      const next = await businessState(props.sessionId, input)
      if (token === seq.current) { setState(next); setError('') }
    } catch (cause) {
      if (token === seq.current) {
        setState(undefined)
        setError(cause instanceof Error ? cause.message : '操作失败，请刷新')
      }
    } finally {
      if (input) { saving.current = false; setBusy(false) }
    }
  }, [props.sessionId])
  const plan = state?.plan
  const pending = plan?.status === 'pending'
  const active = pending || plan?.status === 'running'
  React.useEffect(() => { void refresh({ op: 'remember' }) }, [refresh])
  React.useEffect(() => {
    const timer = setInterval(() => {
      if (!current.current()) panel.current?.close()
      else if (!document.hidden) void refresh()
    }, active ? 650 : 2500)
    return () => clearInterval(timer)
  }, [active, refresh])
  const mode = state ? labels[state.mode] : '核对模式'
  return <>
    <style>{'@media(max-width: 800px){.ds-mode-label{display:none}}'}</style>
    <button type="button" aria-label="DailyScreen 研究范围" title={'DailyScreen · ' + mode}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: pending ? 'Highlight' : 'inherit', whiteSpace: 'nowrap', padding: 4, cursor: 'pointer' }}
      onClick={() => { panel.current?.showModal(); void refresh() }}>
      {props.icon}<span className="ds-mode-label">DailyScreen · </span>{pending ? '待确认' : active ? plan?.done + '/' + plan?.total : mode}
    </button>
    <dialog ref={panel} aria-label="DailyScreen 协作模式"
      style={{ position: 'fixed', margin: 'auto', width: 'min(440px, 94vw)', maxHeight: '80vh', padding: 16,
        background: 'Canvas', color: 'CanvasText', border: '1px solid GrayText', borderRadius: 12, overflow: 'auto', fontSize: 14 }}
      onClick={e => e.stopPropagation()}>
      <div style={{ display: 'grid', gap: 12 }}>
        <div><button type="button" style={{ ...button, float: 'right' }} onClick={() => panel.current?.close()}>关闭</button>
          <strong>DailyScreen · {mode}</strong></div>
        {error && <div role="alert">{error} <button type="button" style={button} onClick={() => void refresh()}>重新读取</button></div>}
        {state && <>
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            {(Object.keys(labels) as BusinessMode[]).map(value =>
              <button type="button" key={value} disabled={busy} aria-pressed={value === state.mode}
                style={{ ...button, ...(value === state.mode ? { background: 'Highlight', color: 'HighlightText' } : {}) }}
                onClick={() => void refresh({ op: 'mode', mode: value })}>{labels[value]}</button>)}
          </div>
          <div>{descriptions[state.mode]}</div>
          <div>新会话默认 · {labels[state.defaultMode]}{' '}
            {state.defaultMode !== state.mode && <button type="button" disabled={busy} style={button}
              onClick={() => void refresh({ op: 'default', mode: state.mode })}>将{mode}设为新会话默认</button>}</div>
          <div>待发送范围以输入框引用标签为准。<button type="button" style={button}
            onClick={() => { panel.current?.close(); props.open() }}>打开工作台</button></div>
          <OperationHistory key={props.sessionId} sessionId={props.sessionId} changed={() => void refresh()} />
          {plan?.status !== 'running' && <div>当前没有已批准的业务操作</div>}
          {plan && <section style={{ display: 'grid', gap: 8, overflowWrap: 'anywhere' }}>
            <strong>{statuses[plan.status]} · {plan.market ? (plan.market.full ? '全量行情更新' : '行情补取') : plan.undo ? '撤销操作' : '业务变更'} · {plan.count} 个对象</strong>
            <div>{plan.intent === 'choose' ? 'AI 选择' : '指令依据'} · {plan.source}</div>
            {!plan.market && <div>已完成 {plan.done} / {plan.total} · 无变化 {plan.unchanged} · 失败 {plan.failed} · 剩余 {plan.remaining}</div>}
            {plan.error && <div role="alert">{plan.error}</div>}
            <div style={{ overflowY: 'auto', maxHeight: '32vh' }}>
              {plan.market?.securityIds.join('、')}
              {plan.items.map(row => <OperationItem key={row.requestId} row={row} active={active} undo={!!plan.undo} />)}
              {plan.unchanged > 0 && <details><summary>已符合项</summary>{JSON.stringify(plan.skipped)}</details>}
            </div>
            {active && <div>
              {pending && <button type="button" style={button} disabled={busy} onClick={() => void refresh({ op: 'allow', planId: plan.id })}>允许本次</button>}{' '}
              <button type="button" style={button} disabled={busy} onClick={() => void refresh({ op: pending ? 'deny' : 'stop', planId: plan.id })}>{pending ? '拒绝' : '停止后续操作'}</button>
            </div>}
            {!plan.undo && ['stopped', 'failed'].includes(plan.status) && <div>如需继续，请在会话中明确要求继续剩余操作，并提供计划编号 {plan.id}。</div>}
          </section>}
        </>}
      </div>
    </dialog>
  </>
}

export function OperationHistory({ sessionId, changed }: { sessionId?: string; changed?: () => void }) {
  const [records, setRecords] = React.useState<OperationRecord[]>([])
  const [open, setOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [query, setQuery] = React.useState('')
  React.useEffect(() => {
    if (!open) return
    let live = true
    async function load() {
      try {
        const result = await businessHistory(sessionId)
        if (live) setRecords(result.records)
      } catch (cause) {
        if (live) { setRecords([]); setError(String(cause)) }
      }
    }
    void load()
    const timer = setInterval(() => void load(), 2500)
    return () => { live = false; clearInterval(timer) }
  }, [sessionId, open, busy])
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
  return <details onToggle={e => setOpen(e.currentTarget.open)} style={{ overflowWrap: 'anywhere' }}>
    <summary style={{ cursor: 'pointer', fontWeight: 600 }}>AI 操作记录与撤销</summary>
    {open && <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
      <small>保留 60 天。撤销只恢复版本一致的项目，保留后续人工修改。删除和规则变更不可撤销。</small>
      <input aria-label="搜索操作记录" placeholder="搜索指令、证券或编号" value={query}
        onChange={e => setQuery(e.target.value)} style={{ padding: 8, border: '1px solid GrayText', borderRadius: 8 }} />
      {error && <div role="alert">{error}</div>}
      {!records.length && '暂无操作记录'}
      {records.filter(r => JSON.stringify(r).includes(query.trim())).map(r =>
        <section key={r.id} style={{ borderTop: '1px solid GrayText', paddingTop: 8 }}>
          <small>{new Date(r.createdAt).toLocaleString()} · {statuses[r.status]}</small>
          <div><strong>{r.undo ? '撤销 · ' : ''}{r.source}</strong></div>
          <div>{r.undo ? '恢复' : '成功'} {r.done} · 失败 {r.failed} · 无变化 {r.unchanged} · 未执行 {r.remaining}</div>
          <details open={r.status === 'pending' && !!r.undo}>
            <summary>查看明细 · {r.total + r.unchanged} 项</summary>
            <small>编号 {r.id}{r.undo && ' · 原操作 ' + r.undo}</small>
            {r.items.map(row => <OperationItem key={row.requestId} row={row} active={r.status === 'running'} undo={!!r.undo} />)}
            {r.skipped.map((i, index) => <div key={index}>无变化 · {JSON.stringify(i)}</div>)}
          </details>
          {!!r.recoverable && <button type="button" style={button} disabled={busy}
            onClick={() => void act(r, 'undo')}>撤销本次操作</button>}
          {r.status === 'pending' && r.undo && <>
            <button type="button" style={button} disabled={busy} onClick={() => void act(r, 'allow')}>确认撤销</button>{' '}
            <button type="button" style={button} disabled={busy} onClick={() => void act(r, 'deny')}>取消撤销</button>
          </>}
        </section>)}
    </div>}
  </details>
}

import * as React from 'react'
import { dailyRules } from './api.ts'
import { rules, type Rule } from './daily-model.ts'
import { DetailIcon } from './icons.tsx'

type Values = Record<string, Record<string, number | boolean>>
type Diff = { label: string; before: number | boolean; after: number | boolean }
interface Catalog {
  version: number
  latest: string | null
  config: Values
  rules: Record<string, { name: string; formula: string }>
  fields: Record<string, { label: string; unit: string; integer: boolean; min: number; max: number | null }>
  history: { version: number; effectiveDate?: string; source: string; reason?: string; diff: Diff[] }[]
  job: { state: string; done: number; total: number; error?: string; nextDate?: string }
}
type Summary = { matched: string[]; changed: string[]; added: string[]; removed: string[]; intersection: string[]; unknown: string[] }
type Trial = { snapshot: string; days: { targetDate: string; variants: Record<string, Summary>[] }[]; version: number; dates: string[] }
type Actual = { evaluations: { ruleKey: string; version: number; source: string; publishedAt: string; evaluationId: string; matched: number; changed: number; algorithmVersion: number }[] }
function Publication({ day, entry }: { day: string; entry: Actual['evaluations'][number] }) {
  const [ids, setIds] = React.useState<string[]>([])
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  return <>
    {ids.join('、')}
    {error && <span role="alert">{error}</span>}
    {ids.length < entry.matched && <button type="button" disabled={busy} onClick={async () => {
      setBusy(true)
      setError('')
      try {
        const page = await dailyRules<{ securityIds: string[] }>('results', {
          targetDate: day, evaluationId: entry.evaluationId, matchedOffset: ids.length,
        })
        setIds([...ids, ...page.securityIds])
      } catch (e) { setError(String(e)) }
      finally { setBusy(false) }
    }}>{ids.length ? '继续加载' : '查看符合股票'} {ids.length}/{entry.matched}</button>}
  </>
}

const sources: Record<string, string> = {
  creation: '规则创造', conversation: '原生会话', workbench: '工作台', default: '初始配置', actual: '当日发布',
  backfill: '迟到补算', parameters: '调参重评', correction: '数据更正',
}
const value = (v: boolean | number) => typeof v === 'boolean' ? (v ? '启用' : '停用') : String(v)
const diffText = (rows: Diff[]) => rows.map(d => d.label + ' ' + value(d.before) + ' → ' + value(d.after)).join('，')

export function DailyParameters({ ruleKey, name = rules[ruleKey], factsToken, onApplied, narrow }: {
  name?: string
  ruleKey: Rule
  factsToken: number
  onApplied?: () => void
  narrow?: boolean
}) {
  const ref = React.useRef<HTMLDialogElement>(null)
  const [catalog, setCatalog] = React.useState<Catalog>()
  // 只保存本人编辑的字段，外部发布后其余读数随新版本更新。
  const [edits, setEdits] = React.useState<Values>({})
  const draft: Values = { [ruleKey]: { ...catalog?.config[ruleKey], ...edits[ruleKey] } }
  const synced = React.useRef(factsToken)
  const [pending, setPending] = React.useState<{ input: object; diff: Diff[] }>()
  const [variants, setVariants] = React.useState<Values[]>([])
  const [day, setDay] = React.useState('')
  const [start, setStart] = React.useState('')
  const [version, setVersion] = React.useState(1)
  const [trial, setTrial] = React.useState<Trial>()
  const stop = React.useRef(false)
  const [running, setRunning] = React.useState(false)
  const [actual, setActual] = React.useState<Actual>()
  const [busy, setBusy] = React.useState(false)
  const [message, setMessage] = React.useState('')
  const [reason, setReason] = React.useState('')
  async function run(action: () => Promise<void>) {
    setMessage('')
    setBusy(true)
    try { await action() } catch (e) { setMessage(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }
  async function refresh(keepEdits = false) {
    const data = await dailyRules<Catalog>('parameters', { ruleKey })
    setCatalog(data)
    synced.current = factsToken
    if (keepEdits && catalog?.version === data.version) return
    setPending(undefined)
    setTrial(undefined)
    setActual(undefined)
    if (keepEdits && catalog) {
      if (version === catalog.version) setVersion(data.version)
      setMessage('本榜已更新至 v' + data.version + '，已保留编辑的字段，请核对并重新预览。')
      return
    }
    setVersion(data.version)
    setEdits({})
    setVariants([])
    setReason('')
    setDay(data.latest ?? '')
    setStart('')
  }
  React.useEffect(() => {
    if (busy || !ref.current?.open || synced.current === factsToken) return
    synced.current = factsToken
    void run(() => refresh(true))
  }, [factsToken, busy])
  const changes: Values = {}
  for (const [key, fields] of Object.entries(draft)) {
    for (const [name, v] of Object.entries(fields)) {
      if (catalog?.config[key]?.[name] !== v) (changes[key] ??= {})[name] = v
    }
  }
  function preview(restore?: number | string) {
    void run(async () => {
      setPending(undefined)
      const input = { ruleKey, expectedVersion: catalog?.version, reason, ...(restore ? { restore } : { changes }) }
      const { diff } = await dailyRules<{ diff: Diff[] }>('preview', input)
      setPending({ input, diff })
    })
  }
  async function compare(previous?: Trial) {
    setRunning(true)
    stop.current = false
    try {
      const input = { ruleKey, targetDate: day, start: start || day, version, variants }
      const { dates, snapshot } = previous ?? await dailyRules<Pick<Trial, 'dates' | 'snapshot'>>(
        'trial', { ...input, datesOnly: true })
      const days = [...(previous?.days ?? [])]
      setTrial({ snapshot, days, dates, version })
      while (!stop.current && days.length < dates.length) {
        const batch = await dailyRules<Pick<Trial, 'days'>>('trial', { ...input, dayOffset: days.length, snapshot })
        if (batch.days.length !== 1 || batch.days[0]?.targetDate !== dates[days.length]) {
          throw new Error('回算日期有变化，请重新开始。')
        }
        days.push(...batch.days)
        setTrial({ snapshot, version, dates, days: [...days] })
      }
    } finally { setRunning(false) }
  }
  const job = catalog?.job
  function edit(key: string, field: string, v: boolean | number) {
    const fields = { ...edits[key] }
    if (v === catalog?.config[key]?.[field]) delete fields[field]
    else fields[field] = v
    setEdits({ [key]: fields })
    setPending(undefined)
    setTrial(undefined)
    setMessage('')
  }
  const row: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBlock: 10 }
  return <>
    <button type="button" onClick={() => { ref.current?.showModal(); void run(refresh) }}
      aria-label={name + '参数'} aria-description={name + '参数'}>
      <DetailIcon name="sliders" />
      {!narrow && '参数'}
    </button>
    <dialog ref={ref} onClose={() => { stop.current = true }} aria-label={name + '参数与历史'} style={{ width: 'min(840px, 92vw)', maxHeight: '85vh', overflow: 'auto',
      background: 'Canvas', color: 'CanvasText', border: '1px solid GrayText', borderRadius: 12, padding: 16, fontSize: 'var(--ds-size-body)' }}>
      <div style={row}><strong style={{ marginRight: 'auto', fontSize: 'var(--ds-size-section)' }}>{name}参数与历史 {catalog && '· v' + catalog.version}</strong>
        <button type="button" disabled={busy} onClick={() => void run(refresh)}>重新读取</button>
        <button type="button" onClick={() => ref.current?.close()}>关闭</button></div>
      {message && <p role="status" style={{ whiteSpace: 'normal' }}>{message}</p>}
      {running ? <button type="button" onClick={() => { stop.current = true }}>停止回算 · {trial?.days.length ?? 0}/{trial?.dates.length ?? '…'}</button> : busy && <p>正在处理…</p>}
      {catalog && job && <fieldset disabled={busy} style={{ border: 0, padding: 0, minWidth: 0, whiteSpace: 'normal', textAlign: 'left' }}>
        <div style={row}>最近可用日 {catalog.latest ?? '待补行情'} · 补算 {job.done}/{job.total}
          {job.state==='waiting' && ' · 等待自动评估或扩大补算范围'} {job.nextDate && ' · 下一日 ' + job.nextDate} {job.error}
          <button type="button" onClick={() => void run(async () => {
            const action = ['paused','failed'].includes(job.state) ? 'resume' : 'pause'
            const next = await dailyRules<Catalog['job']>('control', { ruleKey, action })
            setCatalog({ ...catalog, job: next })
            onApplied?.()
          })}>{['paused','failed'].includes(job.state) ? '继续补算' : '暂停补算'}</button>
          <button type="button" onClick={() => void run(() => refresh(true))}>刷新进度</button></div>
        {Object.entries(catalog.rules).map(([key, rule]) => <section key={key} style={{ borderTop: '1px solid GrayText', paddingTop: 8 }}>
          <strong>{rule.name}</strong>　{typeof draft[key]?.enabled === 'boolean' &&
          <label><input type="checkbox" checked={Boolean(draft[key].enabled)} onChange={e => edit(key, 'enabled', e.target.checked)} />启用</label>}
          <div style={row}>{Object.entries(draft[key] ?? {}).map(([name,v]) => {
            const field = catalog.fields[name]
            if (!field || name === 'importDays' || typeof v === 'boolean') return null
            return <label key={name}>{field.label} <input style={{ width: 74 }} type="number" min={field.min} max={field.max ?? undefined}
              step={field.integer ? 1 : 'any'} value={Number.isNaN(v) ? '' : v} onChange={e => edit(key, name, e.target.valueAsNumber)} /> {field.unit}</label>
          })}</div><p style={{ opacity: .8 }}>{rule.formula}</p></section>)}
        <div style={row}>
          <input placeholder="变更原因（可选）" value={reason} onChange={e => { setReason(e.target.value); setPending(undefined) }} />
          <button type="button" onClick={() => preview()}>预览修改</button>
          <button type="button" onClick={() => preview('default')}>预览恢复默认</button>
          <button type="button" onClick={() => void run(async () => {
            await dailyRules('preview', { ruleKey, expectedVersion: catalog.version, changes })
            setVariants([...variants, changes]); setEdits({}); setPending(undefined); setTrial(undefined)
          })}>加入试算档</button>
        </div>
        {pending && <div style={row}>{diffText(pending.diff) || '配置相同，恢复仍会生成新版本'}
          <button type="button" onClick={() => void run(async () => {
            const data = await dailyRules<{ version: number; reevaluation: string }>('apply', pending.input)
            onApplied?.()
            await refresh()
            setMessage('已保存 v' + data.version + ' · ' + (data.reevaluation === 'published' ? '最新交易日已重评' : data.reevaluation === 'disabled' ? '本榜已停用' : '等待可用行情'))
          })}>确认生效</button>
          <button type="button" onClick={() => setPending(undefined)}>取消</button></div>}
        <details><summary>版本与变更记录</summary>
          {catalog.history.slice().reverse().map(h => <div key={h.version} style={row}>v{h.version} {h.effectiveDate} {sources[h.source]} {diffText(h.diff)} {h.reason}
            <button type="button" onClick={() => preview(h.version)}>预览恢复此版</button></div>)}</details>
        <h3>发布与回算</h3>
        <div style={row}><label>结束日 <input type="date" value={day} onChange={e => { setDay(e.target.value); setTrial(undefined); setActual(undefined) }} /></label>
          <button type="button" onClick={() => void run(async () => {
            setActual(await dailyRules<Actual>('results', { ruleKey, targetDate: day, history: true, summary: true }))
          })}>查当日各次发布</button>
          <label>回算起日 <input type="date" value={start} onChange={e => { setStart(e.target.value); setTrial(undefined) }} /></label>
          <select aria-label="回算版本" value={version} onChange={e => { setVersion(Number(e.target.value)); setTrial(undefined) }}>
            {catalog.history.map(h => <option key={h.version} value={h.version}>v{h.version}</option>)}</select>
          <button type="button" onClick={() => void run(() => compare())}>{variants.length ? '比较 ' + variants.length + ' 档' : '按此版回算'}</button>
          {trial && trial.days.length < trial.dates.length &&
            <button type="button" onClick={() => void run(() => compare(trial))}>继续回算 {trial.days.length}/{trial.dates.length}</button>}</div>
        {variants.map((v,i) => <div key={i}>第 {i+1} 档　{Object.entries(v).flatMap(([k,fields]) => Object.entries(fields).map(([f,n]) =>
          catalog.rules[k]?.name + ' · ' + (catalog.fields[f]?.label ?? '启用') + ' ' + value(n))).join('，')}
          <button type="button" onClick={() => { setVariants(variants.filter((_,index) => index !== i)); setTrial(undefined) }}>移除</button></div>)}
        {actual && !actual.evaluations.length && <p>当日暂无正式发布</p>}
        {actual?.evaluations.map(a => <details key={a.evaluationId}>
          <summary>{sources[a.source] ?? '原发布'} · {new Date(a.publishedAt).toLocaleString()} · v{a.version} · 算法 {a.algorithmVersion} · {catalog.rules[a.ruleKey]?.name} · 当日信号 {a.changed} · 全部符合 {a.matched}</summary>
          <Publication day={day} entry={a} />
        </details>)}
        {trial?.days.map(d => <section key={d.targetDate}><h4>{d.targetDate} · v{trial.version} 只读回算</h4>
          {d.variants.map((v,i) => Object.entries(v).map(([k,s]) => <details key={i+k}>
            <summary>{i ? '第 ' + i + ' 档' : '基准'} · {catalog.rules[k]?.name} · 当日信号 {s.changed.length} · 全部符合 {s.matched.length} · 未知 {s.unknown.length} · 新增 {s.added.length} · 减少 {s.removed.length}</summary>
            {(['intersection','added','removed','unknown'] as const).map((f,j) => <p key={f}>{['交集','新增','减少','未知'][j]}　{s[f].join('、') || '无'}</p>)}
          </details>))}</section>)}
      </fieldset>}
    </dialog>
  </>
}

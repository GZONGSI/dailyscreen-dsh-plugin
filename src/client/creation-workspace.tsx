import * as React from 'react'
import { DailyParameters } from './daily-parameters.tsx'
import { dailyRules } from './api.ts'
import { prefillDeliveryDraft, readSessionTargetsFromClient } from './collaboration.tsx'
import { messageOf } from './error.ts'
import { useReferenceAttachment } from './reference.tsx'

type Measure = { metric?: string; groupId?: string; window?: number; offset?: number; ref?: ['ref', string, number, number | null, 'value'] }
type Condition = [number, string, number | { column: number; factor: number }]
type Definition = {
  id: string; name: string; base: string | null; join: 'all' | 'any'
  measures: Measure[]; conditions: Condition[]
  display: { columns: number[]; sort: number; direction: string; chart: number; type: string }
}
type Rule = { definition: Definition; indicator?: Field; version?: number; date?: string; op?: 'save' | 'enable' | 'disable' }
type Draft = { rule: Rule; snapshot: string; securityIds: string[] | null }
type Core = { id:string; name:string; version:number|null; conditions:string
  parameters: {label:string; value:number; unit:string}[] }
type Builtin = Core & { enabled:boolean; importDays:number; indicators:string[]; signal:string }
type Saved = Rule & { version:number; enabled:boolean; explanation:string; importDays:number
  core?:Core; indicators:string[]; builtinIds:string[] }
type Library = { mode: string; draft?: Draft; examples: Definition[]; rules: Saved[]; latest?: string
  builtins:Builtin[]; builtinIndicators:Record<string,{name:string; unit:string; formula:string; meaning:string}>
  groups: Record<string,string>; metrics: Record<string, string[]>; operators: Record<string, string> }
type Field = { id?: string; name: string; formula: unknown; meaning: string; limits: string; unit: string
  version: number; window?: number; minBars?: number }
type Reading = { value: number | null; net?: number; path?: number; reason?: string }
type Item = { securityId: string; name: string; before: boolean | null; matched: boolean | null; group: string
  reason?: string; values: Reading[]; checks: (boolean | null)[]; forward: { returnPct?: number; excluded?: string } }
type Trial = {
  core?:Core; snapshot: string; admission: boolean; admissionName?: string; wasEnabled: boolean; targetDate: string; mode: string; importDays: number
  before: string; after: string; baseVersion?: number; parameters?: Record<string, unknown>
  fields: Field[]; counts: Record<string, number>; items: Item[]; coverage: { scopeWarning?: string }
  performance: Record<string, { total: number; valid: number; median: number | null }>
}
type Archive = { definition: Field; version: number; minBars?: number; status: string; paused?:boolean }
type Profile = Archive & { verifiedAt?: string; references?: { name: string; version: number }[]
  history?: { version: number }[]; report: { minBars: number; real: Record<string, Reading>; evidence: string; uncovered: string[] } }

const groups: Record<string, string> = { before: '原规则', after: '试验规则', kept: '保留', removed: '排除', added: '新增', gap: '缺口', total: '全部' }
const operations = { save: '保存为停用', enable: '保存并启用', disable: '停用' }
const fmt = (n?: number | null) => n == null ? '—' : n.toFixed(2)
const unit = (s: string) => s === 'yuan' ? '元' : s === 'ratio' ? '比值' : s
const available = (a:Archive) => a.status==='active' && !a.paused
const archiveStatus = (a:Archive) => a.status==='archived'?'已归档':a.paused || a.status==='fault'?'暂停使用':'已验证'
const customId = () => 'custom_'+crypto.randomUUID().slice(0,8)

function Parameters({core}:{core:Core}) {
  return <div className="cr-params">{core.parameters.map(p=>
    <span key={p.label}>{p.label} <b>{p.value}{p.unit}</b></span>)}</div>
}

function CoreSummary({core}:{core:Core}) {
  return <div className="cr-base">
    <strong>{core.name} · {core.version?'内置 v'+core.version:'历史参数'}</strong>
    <p>{core.conditions}</p>
    <details><summary>原榜参数</summary><Parameters core={core}/></details>
  </div>
}

const trendText = '趋势效率 = 净位移 ÷ 累计绝对变化。范围 −1 至 1，接近 1 表示上涨较直接，接近 −1 表示下跌较直接，接近 0 表示往返或横盘。横盘记 0。'
const formula = (f: Field) => f.id === 'trendEfficiency' ? trendText : f.meaning
function caption(f: Field, m?: Measure) {
  return f.name + (f.window ? ' ' + f.window + ' 日' : '') + (m?.offset ? ' · ' + m.offset + ' 日前' : '')
}

function Distribution({ items, column }: { items: Item[]; column: number }) {
  const values = items.flatMap(i => i.values[column]?.value ?? [])
  if (!values.length) return <p>没有有效读数</p>
  const low = Math.min(...values), high = Math.max(...values)
  const bins = Array<number>(low === high ? 1 : 10).fill(0)
  for (const v of values) {
    const j = low === high ? 0 : Math.min(9, Math.floor((v-low)*10/(high-low)))
    bins[j] = bins[j]! + 1
  }
  const max = Math.max(...bins)
  return <div className="cr-dist">
    <div className="cr-bars">{bins.map((n, i) => <div key={i} title={fmt(low+(high-low)*i/10) + ' 至 ' + fmt(low+(high-low)*(i+1)/10)}>
      {n || ''}<i style={{height: 2 + n/max * 56}} /></div>)}</div>
    <small className="cr-line"><span>{fmt(low)}</span>有效 {values.length} · 缺失 {items.length-values.length}<span>{fmt(high)}</span></small>
  </div>
}

function Results({ data, column, pick, selected, group, filter, open }: {
  data: Trial; column: number; pick: (id: string) => void; selected: string; group: string
  filter: (v: string) => void; open?: (id: string) => void
}) {
  const [page, setPage] = React.useState(0)
  const rows = data.items.filter(r => group === 'total' || (group === 'before' ? r.before : group === 'after' ? r.matched : r.group === group))
  const start = Math.min(page, Math.max(0, Math.ceil(rows.length/15)-1))*15
  const perf = data.performance[group]
  return <section className="cr-panel cr-results">
    <div className="cr-line"><strong>试算对比</strong><small>{data.targetDate} · 仅试算</small></div>
    <div className="cr-counts">{Object.entries(groups).map(([key, name]) =>
      <button type="button" key={key} aria-pressed={group===key} onClick={() => {filter(key); setPage(0)}}>
        {name}<b>{data.counts[key]}</b></button>)}</div>
    <small>近 {data.importDays} 个交易日导入及当时观察组。缺口单列，未归入排除或新增。{data.coverage.scopeWarning}</small>
    <div className="cr-line"><strong>{data.fields[column]?.name}分布 {data.fields[column] && '· '+unit(data.fields[column]!.unit)}</strong><small>{groups[group]} · {rows.length} 只</small></div>
    <Distribution items={rows} column={column} />
    <div className="cr-forward">
      <strong>后 5 日涨跌中位数</strong>
      <div className="cr-line">{Object.entries(data.performance).map(([k,p]) =>
        <span key={k}>{groups[k]} <b>{p.median == null ? '—' : fmt(p.median)+'%'}</b> <small>{p.valid}/{p.total}</small></span>)}</div>
      <small>有效数 / 组内数。未到期、行情缺失或停牌不计。{perf && !perf.valid ? '当前组暂无到期有效样本。' : ''}</small>
    </div>
    <div className="cr-table"><table><thead><tr><th>证券</th><th>读数</th><th>变化</th><th>后 5 日</th></tr></thead>
      <tbody>{rows.slice(start,start+15).map(r => <tr key={r.securityId} data-selected={selected===r.securityId}>
        <td><button type="button" onClick={() => pick(r.securityId)}>{r.name}<small>{r.securityId}</small></button></td>
        <td>{fmt(r.values[column]?.value)}</td><td>{groups[r.group] ?? '均未入选'}</td>
        <td>{r.forward.returnPct == null ? r.forward.excluded : fmt(r.forward.returnPct)+'%'}</td>
      </tr>)}</tbody></table></div>
    {!rows.length && <small>这一组没有证券，切换上方分组查看。</small>}
    <div className="cr-line">{!!selected && <button type="button" onClick={() => open?.(selected)}>打开 {selected} 详情</button>}
      {rows.length>15 && <span><button type="button" disabled={!start} onClick={() => setPage(start/15-1)}>上一页</button>
        {start/15+1} / {Math.ceil(rows.length/15)}
        <button type="button" disabled={start+15>=rows.length} onClick={() => setPage(start/15+1)}>下一页</button></span>}</div>
  </section>
}

function Explanation({ data, rule, column, selected, close, archive }: {
  data: Trial; rule: Definition; column: number; selected?: Item; close: () => void; archive: (f: Field) => void
}) {
  const f = data.fields[column]!
  const r = selected?.values[column]
  return <aside className="cr-info">
    <div className="cr-line"><strong>{caption(f,rule.measures[column])} · v{f.version}</strong>
      <button onClick={close} type="button">关闭解释</button></div>
    <p>{formula(f)}</p>
    {selected && <div><strong>{selected.name}</strong> · {r?.value == null ? r?.reason ?? '数据不足' : <>
      {r.net != null && <>净变化 {fmt(r.net)} 元，路程 {fmt(r.path)} 元，</>}读数 <b>{fmt(r.value)}</b></>}
      {selected.reason && <p>{selected.reason}</p>}</div>}
    {rule.conditions.map(([i, op, rhs], j) => i===column && <div key={j}>
      门槛 {({gte:'≥', gt:'>', lt:'<', lte:'≤', eq:'='} as Record<string,string>)[op]} {typeof rhs==='number' ? fmt(rhs) :
        caption(data.fields[rhs.column]!,rule.measures[rhs.column])+' × '+rhs.factor}
      {selected && (selected.checks[j] == null ? ' · 不可计算' : selected.checks[j] ? ' · 达到' : ' · 未达到')}</div>)}
    <details><summary>公式与边界</summary>
      <p>{unit(f.unit)} {f.minBars && '· 至少 '+f.minBars+' 根'} · 缺失不补零</p>
      <code>{typeof f.formula==='string' ? f.formula : JSON.stringify(f.formula)}</code>
      <p>{f.limits}</p>
      {f.id && <button type="button" onClick={() => archive(f)}>查看指标档案</button>}
    </details>
  </aside>
}

function IndicatorList({catalog,search,add,derive,full}:{
  catalog:Library; search:string; add:(key:string)=>void; derive:(r:Builtin)=>void; full:boolean
}) {
  const rows=Object.entries(catalog.builtinIndicators).filter(([key,f])=>
    [key,f.name,f.formula,f.meaning].some(s=>s.toLowerCase().includes(search)))
  return <>
    <div className="cr-line"><strong>内置指标 · {rows.length}</strong><small>指标库已锁定 · 可查阅和复用</small></div>
    <div className="cr-metrics">{rows.map(([key,f])=>{
      const owners=catalog.builtins.filter(b=>b.indicators.includes(key))
      const refs=catalog.rules.filter(r=>r.builtinIds.includes(key)).map(r=>r.definition.name+' v'+r.version)
      const noGroup=key==='member' && !Object.keys(catalog.groups).length
      return <details key={key} data-metric={key}>
        <summary>{f.name} <small>{f.unit}</small></summary>
        <p>{f.formula}</p><small>{f.meaning}</small>
        {owners.map(b=><p key={b.id}>{b.name} v{b.version} · {b.conditions}</p>)}
        <p>自定义引用 · {refs.join('、')||'无'}</p>
        {catalog.metrics[key] ? <button type="button" disabled={full || noGroup} onClick={()=>add(key)}>
          {noGroup?'请先创建观察组':full?'试验条件已满':'添加到当前试验'}
        </button> : owners.map(b=><button key={b.id} type="button" onClick={()=>derive(b)}>随「{b.name}」派生</button>)}
      </details>
    })}</div>
  </>
}

function RuleLibrary({catalog,derive,manage,readOnly,factsToken,refresh}:{
  catalog:Library; derive:(r:Builtin)=>void; manage:(r:Saved)=>void
  readOnly:boolean; factsToken:number; refresh:()=>void
}) {
  const params=(id:string,name:string)=>!readOnly &&
    <DailyParameters ruleKey={id} name={name} factsToken={factsToken} onApplied={refresh}/>
  return <section className="cr-panel">
    <div className="cr-line"><strong>内置规则 · {catalog.builtins.length}</strong>
      <small>{readOnly?'只读研究 · 可派生试算':'通过「参数」调整、启停或恢复原榜。派生规则单独保存。'}</small>
    </div>
    <div className="cr-rules">{catalog.builtins.map(b=>
      <article key={b.id} data-rule={b.id}>
        <div className="cr-line"><strong>{b.name} · v{b.version}</strong><small>{b.enabled?'已启用':'已停用'} · 跟踪 {b.importDays} 日</small></div>
        <p>{b.conditions}</p>
        <small>信号 · {b.signal}</small>
        <details><summary>使用指标与参数</summary>
          <p>{b.indicators.map(k=>catalog.builtinIndicators[k]!.name).join('、')}</p>
          <Parameters core={b}/>
        </details>
        <div className="cr-line">{params(b.id,b.name)}
          <button type="button" className="cr-derive" aria-label={'从'+b.name+'派生'} onClick={()=>derive(b)}>派生自定义规则</button>
        </div>
      </article>)}</div>
    <strong>自定义规则 · {catalog.rules.length}</strong>
    {!catalog.rules.length && <small>从上方任一规则派生，或在创造工作台保存试验。</small>}
    {catalog.rules.map(r=><article className="cr-base" key={r.definition.id} data-custom={r.definition.id}>
      <div className="cr-line"><strong>{r.definition.name} · v{r.version}</strong>
        <small>{r.enabled?'已启用':'已停用'} · 跟踪 {r.importDays} 日</small></div>
      <p>{r.explanation}</p>
      <small>指标 · {r.indicators.join('、')}</small>
      {r.core && <details><summary>保存时的内置条件</summary><CoreSummary core={r.core}/></details>}
      <div className="cr-line">{params(r.definition.id,r.definition.name)}
        <button type="button" onClick={()=>manage(r)}>对照与管理</button></div>
    </article>)}
  </section>
}

export function CreationWorkspace(props: {active: boolean; factsToken?: number; busy?: boolean; onOpenSecurityDetail?: (id:string)=>void}) {
  const context = useReferenceAttachment()
  const sid = context?.sessionId ?? undefined
  return props.active ? <Workspace key={sid ?? '*'} sessionId={sid} {...props} /> : null
}

function Workspace(props: {sessionId?: string; factsToken?: number; busy?: boolean; onOpenSecurityDetail?: (id:string)=>void}) {
  const [target,setTarget] = React.useState(props.sessionId ?? '')
  const [catalog,setCatalog] = React.useState<Library>()
  const [rule,setRule] = React.useState<Rule>()
  const [scope,setScope] = React.useState<string[] | null>(null)
  const [trial,setTrial] = React.useState<Trial>()
  const [section,setSection] = React.useState('创造工作台')
  const [revision,refresh] = React.useReducer(n=>n+1,0)
  const [column,setColumn] = React.useState(0)
  const [show,setShow] = React.useState(false)
  const [selected,pick] = React.useState('')
  const [group,filter] = React.useState('before')
  const [notice,tell] = React.useState('')
  const [error,fail] = React.useState('')
  const [saving,busy] = React.useState(false)
  const [confirm,ask] = React.useState(false)
  const [archives,setArchives] = React.useState<Archive[]>([])
  const [profile,setProfile] = React.useState<Profile>()
  const profileCard = React.useRef<HTMLDivElement>(null)
  React.useEffect(()=>{if(profile) profileCard.current?.scrollIntoView({block:'nearest'})},[profile])
  const [search,find] = React.useState('')
  const seen = React.useRef('')
  const sessionId = target || undefined
  const readOnly = catalog?.mode==='read' || !!scope
  const d = rule?.definition

  const empty=!!d && !d.conditions.length
  const full=!d || d.measures.length>=12 || d.conditions.length>=16
  const original=catalog?.builtins.find(b=>b.id===d?.base)
  const currentCore=trial?.core ?? (rule?.version ? catalog?.rules.find(r=>r.definition.id===d?.id)?.core : original)

  function derive(base:Builtin) {
    const name=base.name+' · 副本'
    load({definition:{id:customId(),name,base:base.id,join:'all',measures:[],conditions:[],
      display:{columns:[],sort:0,direction:'desc',chart:60,type:name}},date:catalog?.latest},scope)
    tell('已复制「'+base.name+'」。添加辅助条件后可对照试算，保存只会创建自定义规则。')
  }
  function load(next: Rule, ids: string[] | null = null) {
    setShow(false); setProfile(undefined); tell(''); setRule(next); setScope(ids); setColumn(0); pick(''); filter('before')
    setTrial(undefined); ask(false); setSection('创造工作台'); fail('')
  }
  function receive(draft: Draft) {
    seen.current = draft.snapshot
    load(draft.rule, draft.securityIds)
    tell('已载入当前会话试算，未修改正式规则。')
  }
  React.useEffect(() => {
    let stop = false
    const input = {sessionId}
    Promise.all([dailyRules<Library>('creation',input), dailyRules<{items:Archive[]}>('indicators',{indicator:{search:''}})]).then(([c,a]) => {
      if (stop) return
      setCatalog(c); setArchives(a.items)
      if (c.draft && seen.current!==c.draft.snapshot) receive(c.draft)
      else setRule(prev=>{
        if(prev) return prev
        const saved=c.rules.find(r=>r.definition.id===c.examples[0]?.id)
        return {definition:saved?.definition??c.examples[0]!,version:saved?.version,date:c.latest}
      })
    }).catch(e=>{if (!stop) fail(messageOf(e))})
    const timer = setInterval(() => {
      void dailyRules<Pick<Library,'mode'|'draft'>>('creation',{sessionId,poll:true}).then(c=>{
        if(stop) return
        setCatalog(prev=>prev && prev.mode !== c.mode ? {...prev,mode:c.mode} : prev)
        if(c.draft && c.draft.snapshot!==seen.current) receive(c.draft)
      }).catch(()=>{})
    },2500)
    return ()=>{stop=true; clearInterval(timer)}
  },[sessionId,revision,props.factsToken])

  React.useEffect(()=>{
    if(!rule || section!=='创造工作台') return
    setTrial(undefined); fail('')
    if(empty) return
    let stop=false
    const timer=setTimeout(()=>{
      void dailyRules<Trial>('creation',{sessionId,rule,securityIds:scope}).then(data=>{
        if(!stop) setTrial(data)
      }).catch(e=>{if(!stop) fail(messageOf(e))})
    },180)
    return ()=>{stop=true;clearTimeout(timer)}
  },[rule,sessionId,scope,revision,props.factsToken,empty,section])

  function edit(change: Partial<Definition>) {
    if(!rule || !d) return
    const definition={...d,...change}
    const indicator=rule.indicator && definition.measures.some(m=>m.ref?.[1]===rule.indicator?.id)
      ? rule.indicator : undefined
    setTrial(undefined)
    setRule({...rule,definition,indicator,op:'save'})
    ask(false)
  }
  function update(fn:(value:Definition)=>void) {
    if(!d) return
    const next=structuredClone(d); fn(next); edit(next)
  }
  function removeCondition(j:number) {
    update(x=>{
      x.conditions.splice(j,1)
      if(!x.conditions.length) {
        x.measures=[]
        x.display.columns=[]
        x.display.sort=0
        return
      }
      const used=x.conditions.flatMap(([i,,r])=>typeof r==='number'?[i]:[i,r.column])
      const remaining=x.measures.map((_,i)=>i).filter(i=>used.includes(i)||x.measures[i]?.metric==='volumeRatio')
      x.measures=remaining.map(i=>x.measures[i]!)
      x.display.columns=x.display.columns.map(i=>remaining.indexOf(i)).filter(i=>i>=0)
      if(!x.display.columns.length) x.display.columns=[0]
      x.display.sort=Math.max(0,remaining.indexOf(x.display.sort))
      for(const c of x.conditions) {
        c[0]=remaining.indexOf(c[0])
        if(typeof c[2]!=='number') c[2].column=remaining.indexOf(c[2].column)
      }
    })
    setColumn(0); setShow(false)
  }
  function addCondition(key:string) {
    if(!d || !catalog || !key || full) return
    const indicator=archives.find(a=>available(a) && 'ref:'+a.definition.id===key)
    if (indicator) key=key.slice(4)
    const measure: Measure=indicator ? {ref:['ref',key,indicator.version,indicator.definition.window??null,'value']} :
      key==='trendEfficiency' ? catalog.examples[0]!.measures[0]! :
      key==='member' ? {metric:key,groupId:Object.keys(catalog.groups)[0]} :
      {metric:key,...(['return','volume','rising'].includes(key)?{window:5}:{})}
    const index=d.measures.length
    update(x=>{
      x.measures.push(measure)
      x.conditions.push([index,'gte',key==='trendEfficiency'?0.4:1])
      x.display.columns.push(index)
    })
    tell(''); setSection('创造工作台'); inspect(index)
  }
  function inspect(i:number) { setColumn(i); setShow(true) }
  function profileFor(f:Field) {
    setSection('指标库'); setProfile(undefined)
    const indicator = rule?.indicator && rule.indicator.id===f.id ? {definition:rule.indicator} :
      trial?.admission && f.id==='trendEfficiency' && !archives.some(a=>a.definition.id===f.id)
      ? {definition:catalogTemplate(f)} : {id:f.id,version:f.version}
    void dailyRules<Profile & {candidate?:Profile[]}>('indicators',{indicator})
      .then(x=>setProfile(x.candidate?.[0] ?? x)).catch(e=>fail(messageOf(e)))
  }
  async function prompt(text:string) {
    try {
      if(!target) {await navigator.clipboard.writeText(text); tell('已复制，请粘贴到 DSH 原生会话。'); return}
      const result=await prefillDeliveryDraft(target,text,'append')
      tell(result.kind==='result' && result.result==='applied' ? '已填入会话草稿，尚未发送。' : '未能填入草稿，请在原生会话中继续。')
    } catch(e){fail(messageOf(e))}
  }
  async function save(){
    if(!trial || !rule || !d || readOnly || saving) return
    busy(true)
    try {
      await dailyRules('publish',{sessionId,rule:{...rule,snapshot:trial.snapshot}})
      const version=(rule.version??0)+1
      load({definition:d,version,date:rule.date})
      tell(d.name+' v'+version+(rule.op==='enable'?' 已启用。':' 已保存，当前停用。'))
      setSection('规则库');refresh()
    } catch(e){fail(messageOf(e));ask(false)}
    finally{busy(false)}
  }
  function changeSection(next:string) {
    if(next===section) return
    ask(false); setProfile(undefined)
    if(catalog) fail('')
    setSection(next)
  }
  const term=search.trim().toLowerCase()
  const matches=archives.filter(a=>JSON.stringify(a.definition).toLowerCase().includes(term))
  const row=trial?.items.find(r=>r.securityId===selected)
  const op=rule?.op ?? 'save'
  const sessions=props.sessionId ? [] : readSessionTargetsFromClient() ?? []
  const actions=<div className="cr-line">
    <button type="button" onClick={()=>void prompt('请用规则创造 Skill 试算「'+d?.name+'」，解释条件和历史缺口，先不保存。定义 '+JSON.stringify(rule))}>{target?'填入会话草稿':'复制研究示例'}</button>
    <button type="button" disabled={!trial || !!scope} onClick={()=>void prompt('请用 dailyscreen_monitor 的 creation 按以下试算对象复核，按当前范围用 dailyscreen_outcome 的 comparison 动作导出普通 Markdown 研究比较，含版本、范围、条件差异、分组名单、后续表现与局限。不要改规则。'+JSON.stringify(rule))}>{target?'填入导出请求':'复制导出请求'}</button>
  </div>
  return <div className="ds-creation">
    <div className="cr-line">
      <nav>{['创造工作台','指标库','规则库'].map(s=><button type="button" key={s} aria-pressed={section===s} onClick={()=>changeSection(s)}>{s}</button>)}</nav>
      {!props.sessionId && <select aria-label="关联原生会话" value={target} disabled={saving} onChange={e=>{
        setTarget(e.target.value);setProfile(undefined);seen.current='';setRule(undefined);setTrial(undefined);setScope(null);setCatalog(undefined);ask(false)
      }}><option value="">选择原生会话</option>{sessions.map(s=><option key={s.sessionId} value={s.sessionId}>{s.title || s.sessionId}</option>)}</select>}
      <button type="button" onClick={refresh}>刷新</button>
    </div>
    {notice && <div role="status">{notice}</div>}
    {error && <p role="alert">{error}</p>}
    {section==='创造工作台' && d && catalog && rule && <div className="cr-layout">
      <section className="cr-panel cr-editor">
        <div className="cr-line"><strong>试验条件</strong><small>{readOnly?'只读研究':'正式规则未改变'}</small></div>
        <div className="cr-line">
          <select aria-label="研究示例" value={catalog.examples.some(e=>e.id===d.id)?d.id:''} onChange={e=>{
            const def=catalog.examples.find(x=>x.id===e.target.value)!
            const existing=catalog.rules.find(r=>r.definition.id===def.id)
            load({definition:existing?.definition??def,version:existing?.version,date:rule.date})
          }}><option value="" disabled>研究示例</option>{catalog.examples.map(e=><option key={e.id} value={e.id}>{e.name}</option>)}</select>
          <input aria-label="判定日" type="date" max={catalog.latest} value={rule.date??trial?.targetDate??''} onChange={e=>{ask(false);setRule({...rule,date:e.target.value})}}/>
        </div>
        {currentCore && <CoreSummary core={currentCore}/>}
        {(!currentCore || rule.version) && <small>原条件 · {trial?.before ?? (error?'暂不可用':'读取中')}</small>}
        <div className="cr-line"><strong>{d.name} {rule.version?' · v'+rule.version:' · 草稿'}</strong>
          <button type="button" onClick={()=>load({definition:{...d,id:customId(),name:d.name+' 副本'},indicator:rule.indicator,date:rule.date},scope)}>另建副本</button></div>
        <label>规则名称<input aria-label="规则名称" maxLength={48} value={d.name} onChange={e=>{
          const name=e.target.value
          edit({name,...(d.display.type===d.name?{display:{...d.display,type:name}}:{})})
        }}/></label>
        {trial && <small className="cr-summary">{trial.targetDate} · 原规则 {trial.counts.before} → 试验 {trial.counts.after} · 缺口 {trial.counts.gap}</small>}
        <div className="cr-line">{d.base?'核心条件成立，且辅助条件':'条件组合'}<select aria-label="条件组合" value={d.join} onChange={e=>edit({join:e.target.value as Definition['join']})}>
          <option value="all">全部满足</option><option value="any">任一满足</option></select></div>
        {d.conditions.map(([i,s,r],j)=>{
          const m=d.measures[i]!
          const id=m.ref?.[1]
          const field=trial?.fields[i]
          const label=field?.name ?? (m.metric ? catalog.metrics[m.metric]?.[0] :
            archives.find(a=>a.definition.id===id)?.definition.name ??
            (rule.indicator && rule.indicator.id===id ? rule.indicator.name : id==='trendEfficiency'?'趋势效率':id))
          const n=m.ref?.[3]??m.window
          return <div className="cr-condition" key={j}>
            <button type="button" aria-pressed={show && column===i} onClick={()=>inspect(i)}>{label} ⓘ</button>
            {n!=null && <label><input type="number" aria-label={'窗口 '+(j+1)} min={m.ref?2:1} max={250} value={n}
              onChange={e=>update(x=>{const a=x.measures[i]!;if(a.ref)a.ref[3]=Number(e.target.value);else a.window=Number(e.target.value)})}/> 日</label>}
            {m.metric==='member' && <select aria-label={'观察组 '+(j+1)} value={m.groupId}
              onChange={e=>update(x=>{x.measures[i]!.groupId=e.target.value})}>
              {m.groupId && !catalog.groups[m.groupId] && <option value={m.groupId}>历史组 {m.groupId}</option>}
              {Object.entries(catalog.groups).map(([id,name])=><option key={id} value={id}>{name}</option>)}
            </select>}
            {m.offset ? <small>截至 {m.offset} 日前</small>:null}
            <select aria-label={'比较 '+(j+1)} value={s} onChange={e=>update(x=>{x.conditions[j]![1]=e.target.value})}>
              {Object.entries(catalog.operators).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select>
            {typeof r!=='number' && <button type="button" onClick={()=>inspect(r.column)}>{trial?caption(trial.fields[r.column]!,d.measures[r.column]):'对照列'} ×</button>}
            <input aria-label={'门槛 '+(j+1)} type="number" step="0.01" value={typeof r==='number'?r:r.factor}
              onChange={e=>update(x=>{const value=Number(e.target.value);x.conditions[j]![2]=typeof r==='number'?value:{...r,factor:value}})}/>
            {field && <small>{typeof r==='number'?unit(field.unit):'倍'}</small>}
            {(d.conditions.length>1 || d.base) && <button type="button" aria-label={'移除条件 '+(j+1)} onClick={()=>removeCondition(j)}>×</button>}
          </div>
        })}
        <select aria-label="添加条件" value="" disabled={full}
          onChange={e=>addCondition(e.target.value)}>
          <option value="">＋ 添加辅助条件</option>
          {!archives.some(a=>a.definition.id==='trendEfficiency') && <option value="trendEfficiency">趋势效率 · 临时</option>}
          {archives.filter(available).map(a=><option key={a.definition.id} value={'ref:'+a.definition.id}>{a.definition.name} v{a.version}</option>)}
          {Object.entries(catalog.metrics).map(([key,meta])=><option key={key} value={key} disabled={key==='member' && !Object.keys(catalog.groups).length}>{meta[0]}</option>)}
        </select>
        {show && trial?.fields[column] && <Explanation data={trial} rule={d} column={column} selected={row} close={()=>setShow(false)} archive={f=>{find(''); profileFor(f)}}/>}
        <details><summary>显示与排序</summary>
          <label>类型<input value={d.display.type} onChange={e=>update(x=>{x.display.type=e.target.value})}/></label>
          {d.measures.map((m,i)=><label key={i}><input type="checkbox" checked={d.display.columns.includes(i)} onChange={e=>update(x=>{
            x.display.columns=e.target.checked?[...x.display.columns,i]:x.display.columns.filter(k=>k!==i)
          })}/>{trial?caption(trial.fields[i]!,m):'列 '+(i+1)}</label>)}
          <label>排序<select value={d.display.sort} onChange={e=>update(x=>{x.display.sort=Number(e.target.value)})}>{d.measures.map((m,i)=>
            <option key={i} value={i}>{trial?caption(trial.fields[i]!,m):'列 '+(i+1)}</option>)}</select></label>
          <select aria-label="排序方向" value={d.display.direction} onChange={e=>update(x=>{x.display.direction=e.target.value})}><option value="asc">升序</option><option value="desc">降序</option></select>
          <select aria-label="走势窗口" value={d.display.chart} onChange={e=>update(x=>{x.display.chart=Number(e.target.value)})}>{[20,60,120,250].map(n=><option key={n} value={n}>收盘 {n} 日</option>)}</select>
        </details>
        {trial?.admission && <small>{trial.admissionName}已通过临时验证，{readOnly?'只读试算未入库。':'确认保存时同步入库。'}</small>}
        {scope && <small>限本次引用范围。正式保存前请在无引用的会话中核对完整范围。</small>}
        {!readOnly && <div className="cr-line">{(['save','enable','disable'] as const).map(key=>
          (key!=='disable'||catalog.rules.some(r=>r.definition.id===d.id && r.enabled)) && <button key={key} type="button" disabled={!trial || saving || props.busy}
            onClick={()=>{setRule({...rule,op:key});ask(true)}}>{operations[key]}</button>)}</div>}
        {confirm && trial && !readOnly && <div className="cr-info" role="group" aria-label="确认规则变更">
          <strong>{operations[op]} · {d.name} v{(rule.version??0)+1}</strong>
          <p>{trial.before} → {trial.after}</p>
          {trial.core && <CoreSummary core={trial.core}/>}
          <p>近 {trial.importDays} 个交易日导入及观察组 · {trial.targetDate} · 符合 {trial.counts.before} → {trial.counts.after}，新增 {trial.counts.added}，排除 {trial.counts.removed}，缺口 {trial.counts.gap}</p>
          <p>显示列 {d.display.columns.map(i=>caption(trial.fields[i]!, d.measures[i])).join('、')}</p>
          <p>{d.display.type} · {trial.fields[d.display.sort]?.name} {d.display.direction==='asc'?'升序':'降序'} · {d.display.chart} 日收盘</p>
          {trial.wasEnabled && op==='save' && <p>保存后将停用当前规则。</p>}
          <button type="button" disabled={saving} onClick={()=>void save()}>确认{operations[op]}</button>
          <button type="button" onClick={()=>ask(false)}>取消</button>
        </div>}
        {!empty && actions}
      </section>
      {trial ? <Results data={trial} column={column} selected={selected} pick={id=>{pick(id);setShow(true)}} group={group} filter={filter} open={props.onOpenSecurityDetail}/> :
        <section className="cr-panel">{empty?'请先添加一项辅助条件，再比较原榜与副本的入选名单。':error?'请核对条件或补齐交易日历与行情。':'正在按判定日核对行情与业务事实…'}</section>}
    </div>}
    {section==='指标库' && catalog && <section className="cr-panel">
      <input aria-label="查找指标" placeholder="名称、别名或定义" value={search} onChange={e=>{find(e.target.value); setProfile(undefined)}}/>
      {profile && <div ref={profileCard} className="cr-info"><strong>{profile.definition.name} · v{profile.version} · {profile.verifiedAt?archiveStatus(profile):'临时验证'}</strong>
        <button type="button" onClick={()=>setProfile(undefined)}>关闭档案</button>
        {profile.definition.window && <p>默认窗口 {profile.definition.window} 日 · 可在试验中指定 2～250 日</p>}
        <p>{formula(profile.definition)} {profile.definition.limits}</p>
        <p>至少 {profile.report.minBars} 根 · {unit(profile.definition.unit)} · 缺失不可计算</p>
        <code>{JSON.stringify(profile.definition.formula)}</code>
        <p>{profile.report.evidence}。未覆盖 {profile.report.uncovered.join('、')}</p>
        {Object.entries(profile.report.real).map(([id,v])=><div key={id}>{id} · {v.reason??fmt(v.value)}</div>)}
        <p>引用方 {profile.references?.map(r=>r.name+' v'+r.version).join('、')||'无'}</p>
        {profile.history?.map(h=><button type="button" key={h.version} onClick={()=>profileFor({...profile.definition,version:h.version})}>v{h.version}</button>)}
      </div>}
      <IndicatorList catalog={catalog} search={term} add={addCondition} derive={derive} full={full}/>
      <div className="cr-line"><strong>自定义指标 · {matches.length}</strong><small>档案只读 · 仅复用可用版本</small></div>
      {!matches.length && <small>{term?'没有匹配的自定义指标。':'保存引用临时指标的规则后，可在这里查看验证档案。'}</small>}
      {matches.map(a=><div key={a.definition.id} className="cr-line">
        <button type="button" onClick={()=>profileFor({...a.definition,version:a.version})}>{a.definition.name} · v{a.version} · {archiveStatus(a)}</button>
        <small>{a.definition.meaning}</small>
        {available(a) && <button type="button" disabled={full} onClick={()=>addCondition('ref:'+a.definition.id)}>添加到当前试验</button>}
      </div>)}
    </section>}
    {section==='规则库' && catalog && <RuleLibrary catalog={catalog} readOnly={readOnly} factsToken={props.factsToken??0}
      refresh={refresh} derive={derive} manage={r=>load({definition:r.definition,version:r.version,date:catalog.latest},scope)}/>}
  </div>
}

function catalogTemplate(f:Field) {
  const {version,minBars,...definition}=f
  return definition
}

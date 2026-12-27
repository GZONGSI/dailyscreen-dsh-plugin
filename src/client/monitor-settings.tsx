import * as React from 'react'
import type { PolicyName, PolicyValues, SettingsChange, PluginSettings } from './api.ts'
import { importWindow, rules } from './daily-model.ts'
import { boardChoices, customGroup, readMonitor, saveMonitor, type MonitorPreferences } from './monitor-preferences.ts'
import { writePreference, type PreferenceSurface } from './preferences.ts'
import { entryKey, query, sections, type Catalog } from './hub-model.ts'
import { messageOf } from './error.ts'

export function MonitorDisplay({side,save}:{side:PreferenceSurface; save:(action:()=>void)=>void}) {
  const surface = side
  const [catalog,setCatalog]=React.useState<Catalog>()
  const [error,setError]=React.useState('')
  React.useEffect(()=>{
    let stop=false
    query<Catalog>('catalog').then(data=>{if(!stop)setCatalog(data)})
      .catch(e=>{if(!stop)setError(messageOf(e))})
    return ()=>{stop=true}
  },[])
  const pref=readMonitor(surface,true)
  let entry=''
  try {entry=localStorage.getItem(entryKey)??''} catch { /* 无本地存储时按默认入口 */ }
  const plans=new Map(catalog?.plans?.map(plan=>[plan.id,plan]))
  const choices=boardChoices(pref,[...plans.keys()].filter(id=>!Object.hasOwn(rules,id)))
  const label=(id:string)=>id===customGroup?'其他研究方案':plans.get(id)?.name??rules[id]??id
  function change(patch:Partial<MonitorPreferences>) {
    save(()=>saveMonitor(surface,{...pref,...patch}))
  }
  function ordering(ids:string[], field:'order'|'customOrder') {
    function move(index:number,step:number) {
      const next=ids.slice()
      next.splice(index+step,0,...next.splice(index,1))
      change({[field]:next})
    }
    return ids.map((id,i)=>{
      const hidden=pref.hidden.includes(id)
      const group=id===customGroup
      return <React.Fragment key={id}>
        <div className="ds-setting-info ds-monitor-order" data-child={field==='customOrder'}>
          <label>
            <input type="checkbox" aria-label={'显示'+label(id)} checked={!hidden} onChange={()=>
              change({hidden:hidden?pref.hidden.filter(k=>k!==id):[...pref.hidden,id]})}/>
            <span>{label(id)}{plans.get(id)?.enabled===false && '（已暂停）'}</span>
          </label>
          {catalog?.preferences[id]?.favorite===false && <small>未设常用</small>}
          <div>
            <button type="button" aria-label={'上移'+label(id)} disabled={!catalog || !i} onClick={()=>move(i,-1)}>↑</button>
            <button type="button" aria-label={'下移'+label(id)} disabled={!catalog || i===ids.length-1} onClick={()=>move(i,1)}>↓</button>
          </div>
        </div>
        {group && ordering(choices.customOrder,'customOrder')}
      </React.Fragment>
    })
  }
  const order=choices.customOrder.length ? choices.order : choices.order.filter(id=>id!==customGroup)
  return <>
    <h3>投研中枢入口</h3>
    <div className="ds-settings-group">
      <label><span>首选入口<small>主工作台和会话右栏共用。下次打开时生效。</small></span>
        <select aria-label="首选入口" value={entry} onChange={e=>{
          const value=e.target.value
          save(()=>writePreference(entryKey,value||null))
        }}><option value="">沿用已有位置，首次为今日关注</option>
          {Object.entries(sections).map(([id,name])=><option key={id} value={id}>{name}</option>)}
        </select>
      </label>
    </div>
    <h3>方案看板 · {surface === 'main' ? '主工作台' : '会话右栏'}</h3>
    <div className="ds-settings-group ds-board-manager">
      <label>
        <span>常用入口数<small>窄屏快捷栏按下方顺序显示常用方案。可在侧栏点击“查看全部方案”。</small></span>
        <select aria-label="最多显示" value={pref.limit} onChange={e=>change({limit:+e.target.value})}>
          <option value={3}>3 个</option>
          <option value={4}>4 个</option>
        </select>
      </label>
      {ordering(order,'order')}
      {!choices.visible.length && <p>本页已隐藏所有常用入口。</p>}
      <p>隐藏不影响评估和统计。可在研究方案库管理常用显示、启停和关注事件。</p>
      {error && <p role="alert">{error}</p>}
    </div>
  </>
}

const defaults:Record<PolicyName,PolicyValues> = {
  tracking: {imports:true, observed:true, dismissed:true, importDays:60, auto:true, newDay:true,
    poolChange:true, corrections:true, backfill:true, depth:0},
  collab: {confirmAll:false, days:60},
  quotes: {hour:16, attempts:7, fill:true, observedOnly:false},
  care: {backup:false, copies:3, years:0, cache:false},
}

const titles = {tracking:'监控范围', collab:'操作确认与记录', quotes:'自动补取策略', care:'自动维护'}
const equal = (a:PolicyValues,b:PolicyValues) => Object.keys(a).every(k=>a[k]===b[k])

export function PolicyEditor({name,state,commit,busy}:{
  name:PolicyName; state:PluginSettings; commit:(change:SettingsChange)=>void; busy:boolean
}) {
  const value = state.policies![name]
  const [pending,setPending] = React.useState<{expected:PolicyValues; next:PolicyValues; prompt:string}>()
  function save(next:PolicyValues, expected=value) {
    setPending(undefined)
    commit({key:name, value:next, expected})
  }
  function select(key:string, n:number, title:string, label:string) {
    const next = {...value,[key]:n}
    const shorter = key==='years' ? n>0 && (!value.years || n<Number(value.years)) :
      (key==='days' || key==='copies') && n<Number(value[key])
    if (shorter) setPending({expected:value, next, prompt:`将${title}改为${label}后，${key==='copies'?'多余的自动备份':'超期数据'}会被清理。`})
    else save(next)
  }
  const field = (key:string, title:string, hint:string, choices?:number[], format?:(n:number)=>string) => {
    const lastSource = name==='tracking' && ((key==='imports' && !value.observed) || (key==='observed' && !value.imports))
    return <label><span>{title}{hint && <small>{hint}</small>}{lastSource && <small>至少保留一种监控来源</small>}</span>
      {choices
        ? <select aria-label={title} value={Number(value[key])}
            onChange={e=>select(key,+e.target.value,title,format?.(+e.target.value) ?? e.target.value)}>
          {choices.map(n=><option key={n} value={n}>{format ? format(n) : n}</option>)}</select>
        : <input aria-label={title} type="checkbox" checked={!!value[key]} disabled={lastSource}
            onChange={e=>save({...value,[key]:e.target.checked})}/>}
    </label>
  }
  const group = (children:React.ReactNode) => <fieldset className="ds-settings-group" disabled={busy}>{children}</fieldset>
  const maintenance = state.careStatus
  return <>
    <h3>{titles[name]}</h3>
    {name==='tracking' && <>
      {group(<>
        {field('imports','自动纳入导入股票','')}
        {field('importDays','导入股票跟踪期限','所有榜单共用，从最近一次导入起计算',[60,120,250,-1],importWindow)}
        {field('observed','持续跟踪观察组','不受导入期限限制')}
        {field('dismissed','继续跟踪暂不关注的股票','关闭后从上述范围中排除')}
      </>)}
      <h3>自动评估与历史补算</h3>
      {group(<>
        {field('auto','自动评估','关闭后仍可手动评估，保留待补任务')}
        {value.auto && <>
          {field('newDay','新交易日行情就绪后评估','')}
          {field('poolChange','监控对象变化后评估','导入、归类或观察关系变化')}
          {field('corrections','行情更正后重新评估','保留更正前的发布')}
          {field('backfill','自动补算历史','关闭时只自动处理最新日')}
          {value.backfill && field('depth','自动补算范围','超出范围的待补日期继续保留',[0,20,60,120],n=>n?'近 '+n+' 个交易日':'全部待补日期')}
        </>}
      </>)}
    </>}
    {name==='collab' && group(<>
      {field('confirmAll','每次 AI 业务变更都确认','关闭后按会话模式执行，高影响变更仍需确认')}
      {field('days','操作记录与撤销期限','缩短后超期记录将清理，无法撤销相关操作',[30,60,90,180],n=>n+' 天')}
    </>)}
    {name==='quotes' && group(<>
      {field('hour','开始时间','北京时间，最晚 22:30 结束',[16,17,18,19,20,21,22],n=>n+':30')}
      {field('attempts','未完成时重试','每小时检查一次，已补齐的跳过',[1,2,4,7],n=>n===1?'不重试':'最多重试 '+(n-1)+' 次')}
      {field('fill','白天启动补缺','启动时检查上一收盘日未完成的行情')}
      {field('observedOnly','自动更新仅限观察组','关闭时更新已导入及观察中的股票。手动更新和导入后补取独立。')}
    </>)}
    {name==='care' && group(<>
      {field('backup','每日自动备份','当天首次空闲时备份业务库和导入原件')}
      {field('years','历史行情保留期限','启用后每天先备份，再删除超期日线和换手率，可能影响历史回算。',[0,1,3,5],n=>n?n+' 年':'不自动删除')}
      {(value.backup || !!value.years) && field('copies','保留自动备份','只轮换自动备份，保留版本切换恢复点',[1,3,5,10],n=>n+' 份')}
      {field('cache','每日清理行情缓存','仅清理可重新下载的缓存文件')}
      {maintenance && <p>上次维护 {maintenance.day} · {maintenance.error || '完成'} {maintenance.backup}</p>}
    </>)}
    {pending ? <div className="ds-policy-actions">
      <p>{pending.prompt}</p>
      <button onClick={()=>setPending(undefined)}>取消</button>
      <button className="ds-settings-primary" disabled={busy} onClick={()=>save(pending.next,pending.expected)}>确认</button>
    </div> : !equal(value,defaults[name]) && <div className="ds-policy-actions">
      <button disabled={busy} onClick={()=>setPending({expected:value,next:defaults[name],
        prompt:'将恢复此组的共享设置，其他端也会生效。'})}>恢复{name==='tracking'?'监控与评估':titles[name]}默认值</button>
    </div>}
  </>
}

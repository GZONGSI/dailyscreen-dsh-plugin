import * as React from 'react'
import { dailyRules, type MonitorPolicy, type SettingsChange } from './api.ts'
import { rules } from './daily-model.ts'
import { boardChoices, customGroup, monitorPages, periods, readMonitor, saveMonitor, type MonitorPreferences } from './monitor-preferences.ts'
import type { PreferenceSurface } from './preferences.ts'
import { messageOf } from './error.ts'

type Catalog = {rules:Record<string,{name:string}>; config:Record<string,{enabled:boolean}>}
const days = (n:number) => n+' 个交易日'

export function MonitorDisplay({side,save}:{side:PreferenceSurface; save:(action:()=>void)=>void}) {
  const [surface,setSurface]=React.useState(side)
  const [catalog,setCatalog]=React.useState<Catalog>()
  const [error,setError]=React.useState('')
  React.useEffect(()=>{
    let stop=false
    dailyRules<Catalog>('parameters').then(data=>{if(!stop)setCatalog(data)})
      .catch(e=>{if(!stop)setError(messageOf(e))})
    return ()=>{stop=true}
  },[])
  const pref=readMonitor(surface)
  const choices=boardChoices(pref,Object.keys(catalog?.rules??{}).filter(id=>!Object.hasOwn(rules,id)))
  const label=(id:string)=>id===customGroup?'自定义榜单':catalog?.rules[id]?.name??rules[id]??id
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
      return <div key={id} className="ds-setting-info ds-monitor-order">
        <label><input type="checkbox" aria-label={'显示'+label(id)} checked={!hidden} onChange={()=>
          change({hidden:hidden?pref.hidden.filter(k=>k!==id):[...pref.hidden,id]})}/>{label(id)}
          {catalog?.config[id]?.enabled===false && '（已停用）'}</label>
        <div><button type="button" aria-label={'上移'+label(id)} disabled={!i} onClick={()=>move(i,-1)}>↑</button>
          <button type="button" aria-label={'下移'+label(id)} disabled={i===ids.length-1} onClick={()=>move(i,1)}>↓</button></div>
      </div>
    })
  }
  return <>
    <h3>默认行为</h3>
    <div className="ds-settings-group">
      <label><span>编辑位置<small>显示偏好仅在本端对应位置生效</small></span>
        <select aria-label="编辑位置" value={surface} onChange={e=>setSurface(e.target.value as PreferenceSurface)}>
          <option value="main">主工作台</option><option value="session">会话右栏</option>
        </select>
      </label>
      <label>默认子页面<select aria-label="默认子页面" value={pref.page} onChange={e=>change({page:e.target.value})}>
        <option value="">记住上次</option>
        {Object.entries(monitorPages).map(([id,name])=><option key={id} value={id}>{name}</option>)}
      </select></label>
      <label>默认榜单<select aria-label="默认榜单" disabled={!catalog || !choices.visible.length}
        value={pref.board && !choices.visible.includes(pref.board)?'@first':pref.board} onChange={e=>change({board:e.target.value})}>
        <option value="">记住上次</option><option value="@first">首个可见榜单</option>
        {choices.visible.map(id=><option key={id} value={id}>{label(id)}</option>)}
      </select></label>
    </div>
    <h3>榜单展示</h3>
    <div className="ds-settings-group">
      <label>默认名单<select aria-label="默认名单" value={pref.view} onChange={e=>change({view:+e.target.value})}>
        <option value={0}>当日信号</option><option value={1}>全部符合</option>
      </select></label>
      <label>默认布局<select aria-label="默认布局" value={pref.layout} onChange={e=>change({layout:+e.target.value})}>
        <option value={-1}>记住各榜上次布局</option><option value={0}>行情表</option>
        <option value={1}>走势墙</option><option value={2}>左右分栏（窄栏用行情表）</option>
      </select></label>
      <label>走势图窗口<select aria-label="走势图窗口" value={pref.chartDays} onChange={e=>change({chartDays:+e.target.value})}>
        <option value={0}>跟随规则</option>{[20,60,120,250].map(n=><option key={n} value={n}>{days(n)}</option>)}
      </select></label>
      <details><summary>榜单显隐与顺序</summary>
        <p>隐藏只改变显示，评估和统计照常进行。在规则库管理启停。</p>
        {ordering(choices.order,'order')}
        {!!choices.customOrder.length && <><small>自定义组内顺序</small>{ordering(choices.customOrder,'customOrder')}</>}
        {!choices.visible.length && <p>全部已隐藏。勾选榜单后即可查看。</p>}
      </details>
      {error && <p role="alert">{error}</p>}
    </div>
    <h3>规则统计</h3>
    <div className="ds-settings-group">
      <label>默认统计周期<select aria-label="默认统计周期" value={pref.period} onChange={e=>change({period:+e.target.value})}>
        {periods.map(n=><option key={n} value={n}>近 {days(n)}</option>)}
      </select></label>
      <label>默认统计依据<select aria-label="默认统计依据" value={Number(pref.replay)} onChange={e=>change({replay:e.target.value==='1'})}>
        <option value={0}>历史实际</option><option value={1}>按当前版本统一回算</option>
      </select></label>
      <div className="ds-setting-info ds-monitor-terms"><span>后续表现<small>至少保留一个期限</small></span>
        <div>{periods.map(n=>{
          const active=pref.horizons.includes(n)
          return <button type="button" key={n} aria-pressed={active} disabled={active && pref.horizons.length===1}
            onClick={()=>change({horizons:active?pref.horizons.filter(h=>h!==n):[...pref.horizons,n]})}>{n} 日</button>
        })}</div>
      </div>
    </div>
  </>
}

const defaults:MonitorPolicy={auto:true,backfill:true,importDays:0}
export function EvaluationPolicy({value,commit}:{value:MonitorPolicy; commit:(change:SettingsChange)=>void}) {
  const [draft,edit]=React.useState(value)
  const changed=Object.keys(value).some(k=>draft[k as keyof MonitorPolicy]!==value[k as keyof MonitorPolicy])
  return <>
    <label><span>自动评估<small>关闭后保留已有发布，可手动评估</small></span>
      <input aria-label="自动评估" type="checkbox" checked={draft.auto} onChange={e=>edit({...draft,auto:e.target.checked})}/></label>
    <label><span>自动补算历史<small>自动评估开启时，关闭此项只评估最新日。重新开启后继续补算</small></span>
      <input aria-label="自动补算历史" type="checkbox" disabled={!draft.auto} checked={draft.backfill}
        onChange={e=>edit({...draft,backfill:e.target.checked})}/></label>
    <label><span>新规则默认跟踪期限<small>只影响新建规则的导入范围，观察组始终纳入</small></span>
      <select aria-label="新规则默认跟踪期限" value={draft.importDays} onChange={e=>edit({...draft,importDays:+e.target.value})}>
        <option value={0}>随原榜，独立规则 60 日</option>
        {[...periods,250].map(n=><option key={n} value={n}>{days(n)}</option>)}
      </select></label>
    <div className="ds-setting-info ds-monitor-terms">
      <button type="button" onClick={()=>edit(defaults)}>恢复共享默认值</button>
      {changed && <div><small>共享设置尚未应用</small><button type="button" onClick={()=>edit(value)}>取消</button>
        <button type="button" onClick={()=>commit({key:'monitoring',value:draft,expected:value})}>确认应用到各端</button></div>}
    </div>
  </>
}

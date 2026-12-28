import * as React from 'react'
import * as api from './api.ts'
import { labels, descriptions, OperationHistory } from './business.tsx'
import { useChartSettings } from './chart-settings.tsx'
import { defaults, saveLayout } from './chart-preferences.ts'
import { memoryKeys, remember, PREFETCH, prefetchEnabled, subscribePreferences, writePreference } from './preferences.ts'
import { OpenInApp } from './research-workspace.tsx'
import { DetailIcon, GearIcon } from './icons.tsx'
import { PolicyEditor, MonitorDisplay } from './monitor-settings.tsx'
import { saveMonitor } from './monitor-preferences.ts'
import { entryKey } from './hub-model.ts'
import { StorageSettings } from './storage-settings.tsx'
import { messageOf } from './error.ts'

const categories = ['常规', 'AI 协作', '行情数据', '投研中枢', '数据管理', '运行与诊断'] as const
export type Category = typeof categories[number]
type Reset = '常规' | '投研中枢' | '全部'
const resetDetails = { 常规:'浏览记忆与预取开关', 投研中枢:'本端首选入口、主工作台和会话右栏的看板顺序、显隐和浏览偏好', 全部:'本端常规、图表样式及监控偏好' }

function CategoryIcon({ name }: { name: Category }) {
  if (name === '常规') return <GearIcon />
  const paths = {
    'AI 协作': 'M12 2v4M9 2h6M5 6h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2ZM8 11v2m8-2v2M10 16h4',
    '行情数据': 'M3 19h18M3 14l6-6 4 4 8-8m-6 0h6v6',
    '投研中枢': 'M3 3v18h18M7 17v-5m5 5V7m5 10v-7',
    '数据管理': 'M3 6a9 3.5 0 1 0 18 0 9 3.5 0 1 0-18 0Zm0 0v12a9 3.5 0 0 0 18 0V6M3 12a9 3.5 0 0 0 18 0',
    '运行与诊断': 'M2 12h5l3-9 4 18 3-9h5',
  }
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>
}

function Setting({ title, hint, children }: { title: string; hint: string; children: React.ReactElement }) {
  return <label><span>{title}<small>{hint}</small></span>{children}</label>
}

function restore(which: Reset) {
  if (which === '投研中枢' || which === '全部') {
    writePreference(entryKey, null)
    saveMonitor('main')
    saveMonitor('session')
    if (which === '投研中枢') return
  }
  for (const key of [memoryKeys.position, memoryKeys.display, PREFETCH]) writePreference(key, null)
  if (which === '全部') saveLayout({ main: defaults })
}

function SharedSettings({ category, diagnose }: { category: Category; diagnose(): void }) {
  const [state, setState] = React.useState<api.PluginSettings>()
  const [conflict, setConflict] = React.useState(false)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const pending = React.useRef<Promise<unknown> | null>(null)
  const saving = React.useRef(false)
  const policy: api.PolicyName = category==='投研中枢' ? 'tracking' :
    category==='行情数据' ? 'quotes' : category==='数据管理' ? 'care' : 'collab'
  const market = category === '行情数据'

  async function reload(change?: api.SettingsChange) {
    if (saving.current || (!change && pending.current)) return
    const writing = !!change
    saving.current = writing
    const request = pending.current = api.pluginSettings(change)
    if (writing) setBusy(true)
    try {
      const result = await request
      if (request !== pending.current) return
      setConflict(result.decisionRequired)
      setState(result.decisionRequired ? undefined : result)
      setError('')
    } catch (cause) {
      if (request !== pending.current) return
      const unsupported = cause instanceof api.ApiFailure && ['unknown-read-kind', 'unknown-command'].includes(cause.code)
      setError(unsupported ? '当前 Core 不支持独立设置，请在运行与诊断核对版本。'
        : (writing ? '未能核对保存结果，请重新读取。' : '读取失败。') + messageOf(cause))
    } finally {
      if (request === pending.current) pending.current = null
      if (writing) saving.current = false
      if (writing) setBusy(false)
    }
  }
  React.useEffect(() => {
    void reload()
    const timer = setInterval(() => { if (!document.hidden) void reload() }, 4000)
    return () => clearInterval(timer)
  }, [])
  return <>
    {(market || category === 'AI 协作') && <h3>{market ? '行情更新' : '会话偏好'}</h3>}
    {conflict && <p role="alert">两端的自动补取配置不一致，请先在运行与诊断确认目录采用值。
      <button onClick={diagnose}>运行与诊断</button></p>}
    {error && <p role="alert">{error}
      <button disabled={busy} onClick={() => void reload()}>重新读取</button>
      <button onClick={diagnose}>运行与诊断</button></p>}
    {!state && !error && !conflict && <p>正在读取设置…</p>}
    {state && (market || category === 'AI 协作') && <fieldset className="ds-settings-group" disabled={busy || !!error}>
      {!market && <>
        <Setting title="新会话默认模式" hint={descriptions[state.defaultMode]}>
          <select aria-label="新会话默认模式" value={state.defaultMode} onChange={e => void reload({ key: 'defaultMode', value: e.target.value as api.BusinessMode })}>
            {Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Setting>
      </>}
      {market && <>
        {state.marketAuto !== null && <>
          <Setting title="后台定时更新" hint={`北京时间 ${state.window}${state.marketAuto !== state.scheduled ? '。已保存，等待 Core 应用。' : ''}`}>
            <input aria-label="后台定时更新" type="checkbox" checked={state.marketAuto}
              onChange={e => void reload({ key: 'scheduled', value: e.target.checked })} />
          </Setting>
          <Setting title="导入后自动补取" hint="导入成功后，补取新增证券的行情">
            <input aria-label="导入后自动补取" type="checkbox" checked={state.fetchOnImport}
              onChange={e => void reload({ key: 'fetchOnImport', value: e.target.checked })} />
          </Setting>
        </>}
        <Setting title="允许 AI 按需补取行情" hint="单次新增超过 200 只须确认，自主操作除外。全量更新始终须确认。关闭后仍可手动刷新，已启动的更新继续执行。">
          <input aria-label="允许 AI 按需补取行情" type="checkbox" checked={state.research}
            onChange={e => void reload({ key: 'research', value: e.target.checked })} />
        </Setting>
        <details><summary>行情来源</summary><p>{state.source}</p></details>
      </>}
    </fieldset>}
    {state && (state.policies ?
      <PolicyEditor name={policy} state={state} commit={change=>void reload(change)} busy={busy || !!error}/>
    : <p>当前 Core 暂不支持运行策略，请在运行与诊断核对版本。</p>)}
    <p>使用同一数据目录的各端共享运行策略，仅本人可修改。{category==='AI 协作' && '默认模式只影响新会话。'}</p>
    {busy && <small role="status">正在保存…</small>}
  </>
}

function Directory() {
  const [path, setPath] = React.useState('')
  const [notice, setNotice] = React.useState('')
  React.useEffect(() => {
    void api.fetchStatus().then(s => {
      if (s.isolation.dataDir) setPath(s.isolation.dataDir)
      else setNotice('数据目录尚未就绪，请查看运行与诊断。')
    }).catch(e => setNotice(messageOf(e)))
  }, [])
  return <>
    <h3>当前数据目录</h3>
    {path && <div className="ds-settings-group ds-directory"><p className="ds-settings-path">{path}</p>
      <div className="ds-settings-actions">
        <button onClick={() => void Promise.resolve().then(() => navigator.clipboard.writeText(path)).then(() => setNotice('路径已复制'))
          .catch(() => setNotice('请选中上方路径手动复制'))}>复制路径</button>
        <OpenInApp directory={path} />
      </div></div>}
    <p role="status">{notice}</p>
    <StorageSettings directory={path} />
  </>
}

export function PluginSettingsDialog({ page, compact, versionGap, onNavigate, onClose, children }: {
  page: Category; compact: boolean; versionGap: boolean; onNavigate(page: Category): void
  onClose(): void; children: React.ReactNode
}) {
  const dialog = React.useRef<HTMLDialogElement>(null)
  const [list, setList] = React.useState(compact && page === '常规')
  const [reset, setReset] = React.useState<Reset>()
  const [feedback, setFeedback] = React.useState('')
  const [, sync] = React.useReducer(n => n + 1, 0)
  const { surface } = useChartSettings()
  React.useLayoutEffect(() => {
    const modal = dialog.current!
    modal.showModal()
    const observer = new ResizeObserver(([entry]) => {
      if (entry) modal.style.maxWidth = Math.max(0, entry.contentRect.width - 16) + 'px'
    })
    observer.observe(modal.parentElement!)
    const unsubscribe = subscribePreferences(sync)
    return () => { observer.disconnect(); unsubscribe() }
  }, [])
  const [localError, setLocalError] = React.useState(false)
  function checkLocal() {
    try { localStorage.getItem(PREFETCH); setLocalError(false) }
    catch { setLocalError(true) }
  }
  React.useLayoutEffect(checkLocal, [])
  function save(action: () => void) {
    try { action(); setFeedback(page === '投研中枢' ? '本端显示与统计偏好已保存' : '已保存'); setReset(undefined) }
    catch (error) { setFeedback('保存失败，请重试。' + messageOf(error)) }
  }
  function navigate(next: Category, back = false) {
    onNavigate(back ? '常规' : next)
    setList(back)
    setReset(undefined)
    setFeedback('')
  }
  const visible = !compact || !list
  const diagnose = () => navigate('运行与诊断')
  React.useLayoutEffect(() => {
    if (visible && page === '运行与诊断') dialog.current?.querySelector<HTMLElement>('.ds-diagnostics-section')?.focus({ preventScroll: true })
  }, [visible, page])
  const resetTarget = page === '数据管理' ? '全部' : page === '常规' || page === '投研中枢' ? page : null
  return <dialog className="ds-settings" aria-label="插件设置" ref={dialog} data-compact={compact}
    onClose={onClose}
    onKeyDown={e => { if (reset && e.key === 'Escape') { e.preventDefault(); setReset(undefined) } }}>
    <header>
      {compact && visible && <button onClick={() => navigate(page, true)}>‹ 返回</button>}
      <strong>{compact && visible ? page : '插件设置'}</strong>
      <button className="ds-settings-close" aria-label="关闭插件设置" onClick={() => dialog.current?.close()}><DetailIcon name="close" /></button>
    </header>
    <div className="ds-settings-layout">
      {(!compact || list) && <nav aria-label="设置分类">{categories.map(name =>
        <button key={name} aria-label={name === '运行与诊断' && versionGap ? '运行与诊断（运行版本与本端准备的不同）' : name}
          aria-current={!compact && name === page ? 'page' : undefined}
          onClick={() => navigate(name)}><CategoryIcon name={name} />{name}
          {name === '运行与诊断' && versionGap && <span className="ds-settings-badge" aria-hidden="true" />}
          {compact && <span aria-hidden="true">›</span>}</button>)}</nav>}
      {visible && <section key={page} aria-label={page}>
        {localError && resetTarget && <p role="alert">无法读取本地偏好。<button onClick={checkLocal}>重新读取</button></p>}
        {!localError && page === '常规' && <>
          <h3>浏览与显示</h3>
          <div className="ds-settings-group">
            {(['position','display'] as const).map(kind=>{
              const title = kind==='position' ? '记住上次浏览位置' : '记住上次显示方式'
              return <Setting key={kind} title={title} hint={kind==='position'?'页面、子页面、榜单和观察组':'列表、卡片、布局、排序和统计周期'}>
                <input type="checkbox" aria-label={title} checked={remember(kind)}
                  onChange={e=>save(()=>writePreference(memoryKeys[kind],e.target.checked ? null : 'off'))}/>
              </Setting>
            })}
            <Setting title="预取 K 线数据" hint="预读本地行情以加快切换，不触发联网更新">
              <input aria-label="预取 K 线数据" type="checkbox" checked={prefetchEnabled()}
                onChange={e => save(() => writePreference(PREFETCH, e.target.checked ? null : 'off'))} />
            </Setting>
          </div>
          <p>主工作台与会话右栏分别记忆，下次打开生效。历史日期和临时搜索不恢复。K 线样式在证券详情中设置。</p>
        </>}
        {!localError && page === '投研中枢' && <MonitorDisplay side={surface} save={save}/>}
        {['AI 协作','行情数据','投研中枢','数据管理'].includes(page) && <SharedSettings category={page} diagnose={diagnose}/>}
        {page === 'AI 协作' && <AllOperations />}
        {page === '数据管理' && <Directory />}
        {page === '运行与诊断' && children}
        {!localError && resetTarget && <footer>
          {!reset ? <button onClick={() => setReset(resetTarget)}>{resetTarget === '全部' ? '恢复全部本端偏好' : page === '投研中枢' ? '恢复本端监控偏好' : '恢复本页默认设置'}</button>
            : <><p>将恢复{resetDetails[reset]}。{reset === '投研中枢' || reset === '全部' ? '同时清除监控页记住的榜单、子页面和布局。' : '保留浏览位置。'}共享设置、权限和业务数据不变。</p>
              <button onClick={() => setReset(undefined)}>取消</button>{' '}
              <button onClick={() => save(() => restore(reset))}>确认恢复</button></>}
          <small role="status">{feedback}</small>
        </footer>}
      </section>}
    </div>
    <p className="ds-settings-disclaimer" role="note">本插件不提供任何投资建议，股市有风险，投资需谨慎。</p>
  </dialog>
}

function AllOperations() {
  const [open, setOpen] = React.useState(false)
  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>全部会话操作记录</summary>
    {open && <OperationHistory />}
  </details>
}

import * as React from 'react'
import * as api from './api.ts'
import { labels, descriptions } from './business.tsx'
import { ChartFields, useChartSettings } from './chart-settings.tsx'
import { defaults, saveChart, saveLayout, setChartSharing } from './chart-preferences.ts'
import { fixedChoice, preferenceKey, PREFETCH, prefetchEnabled, subscribePreferences, writePreference } from './preferences.ts'
import { OpenInApp } from './research-workspace.tsx'
import { StorageSettings } from './storage-settings.tsx'
import { messageOf } from './error.ts'
import { TABS, topbarLabels } from './workbench-chrome.ts'
import css from './plugin-settings.css'

const categories = ['常规', 'AI 协作', '行情数据', '图表显示', '数据管理', '运行与诊断'] as const
export type Category = typeof categories[number]
const surfaces = { main: '主工作台', session: '会话右栏' }
const tabs = topbarLabels('zh')
const views = ['card', 'list'] as const
type Reset = '常规' | '图表显示' | '全部'
const resetDetails = { 常规: '主区与右栏的启动页和候选视图', 图表显示: '两面的图表样式、共用方式和预取选项', 全部: '本端常规和图表显示偏好' }

function restore(which: Reset) {
  if (which !== '图表显示') {
    for (const side of ['main', 'session'] as const) {
      for (const key of ['fixed-tab', 'fixed-candidate-view']) writePreference(preferenceKey(key, side), null)
    }
  }
  if (which !== '常规') {
    saveLayout({ main: defaults })
    writePreference(PREFETCH, null)
  }
}

function SharedSettings({ category, diagnose }: { category: Category; diagnose(): void }) {
  const [state, setState] = React.useState<api.PluginSettings>()
  const [conflict, setConflict] = React.useState(false)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const pending = React.useRef<Promise<unknown> | null>(null)
  const saving = React.useRef(false)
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
    <p>与使用同一数据目录的其他端共享。仅本人可修改。</p>
    {conflict && <p role="alert">两端的自动补取配置不一致，请先在运行与诊断确认目录采用值。
      <button onClick={diagnose}>运行与诊断</button></p>}
    {error && <p role="alert">{error}
      <button disabled={busy} onClick={() => void reload()}>重新读取</button>
      <button onClick={diagnose}>运行与诊断</button></p>}
    {!state && !error && !conflict && <p>正在读取设置…</p>}
    <fieldset disabled={busy || !!error}>
      {state && !market && <>
        <label>新会话默认模式<select value={state.defaultMode} onChange={e => void reload({ key: 'defaultMode', value: e.target.value as api.BusinessMode })}>
          {Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <p>{descriptions[state.defaultMode]}已有会话、排队消息和文件权限不变。</p>
        <p>操作记录与撤销数据保留 60 天，过期不可查看或撤销。</p>
      </>}
      {market && state && <>
        {state.marketAuto !== null && <>
          <label>后台定时更新<input type="checkbox" checked={state.marketAuto}
            onChange={e => void reload({ key: 'scheduled', value: e.target.checked })} /></label>
          <p>北京时间 {state.window}。{state.marketAuto !== state.scheduled && '已保存，等待 Core 应用。'}</p>
          <label>导入后自动补取<input type="checkbox" checked={state.fetchOnImport}
            onChange={e => void reload({ key: 'fetchOnImport', value: e.target.checked })} /></label>
          <p>导入成功后，补取新增证券的行情。</p>
        </>}
        <label>允许 AI 按需补取行情<input type="checkbox" checked={state.research}
          onChange={e => void reload({ key: 'research', value: e.target.checked })} /></label>
        <p>单次任务新增超过 200 只须确认，自主操作除外。全量更新始终须确认。关闭后仍可手动刷新，已启动的更新继续执行。</p>
        <details><summary>行情来源</summary><p>{state.source}</p></details>
      </>}
    </fieldset>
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
    <h4>当前数据目录</h4>
    {path && <><p className="ds-settings-path">{path}</p>
      <div className="ds-settings-actions">
        <button onClick={() => void Promise.resolve().then(() => navigator.clipboard.writeText(path)).then(() => setNotice('路径已复制'))
          .catch(() => setNotice('请选中上方路径手动复制'))}>复制路径</button>
        <OpenInApp directory={path} />
      </div></>}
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
  const { settings, shared, surface } = useChartSettings()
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
    try { action(); setFeedback('已保存'); setReset(undefined) }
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
  const resetTarget = page === '数据管理' ? '全部' : page === '常规' || page === '图表显示' ? page : null
  return <dialog className="ds-settings" aria-label="插件设置" ref={dialog} data-compact={compact}
    onClose={onClose}
    onKeyDown={e => { if (reset && e.key === 'Escape') { e.preventDefault(); setReset(undefined) } }}>
    <style>{css}</style>
    <header>
      {compact && visible && <button onClick={() => navigate(page, true)}>‹ 返回</button>}
      <strong>{compact && visible ? page : '插件设置'}</strong>
      <button aria-label="关闭插件设置" onClick={() => dialog.current?.close()}>×</button>
    </header>
    <div className="ds-settings-layout">
      {(!compact || list) && <nav aria-label="设置分类">{categories.map(name =>
        <button key={name} aria-label={name === '运行与诊断' && versionGap ? '运行与诊断（运行版本与本端准备的不同）' : name}
          aria-current={!compact && name === page ? 'page' : undefined}
          onClick={() => navigate(name)}>{name}
          {name === '运行与诊断' && versionGap && <span className="ds-settings-badge" aria-hidden="true" />}
          {compact && <span aria-hidden="true">›</span>}</button>)}</nav>}
      {visible && <section key={page} aria-label={page}>
        {!compact && <h3>{page}</h3>}
        {localError && resetTarget && <p role="alert">无法读取本地偏好。<button onClick={checkLocal}>重新读取</button></p>}
        {!localError && page === '常规' && <>
          <p>仅本端生效。下次打开时使用，明确指定的跳转优先。</p>
          {(['main', 'session'] as const).map(side => <fieldset key={side}>
            <legend>{surfaces[side]}</legend>
            <label>启动页面<select value={fixedChoice('tab', TABS, side)}
              onChange={e => save(() => writePreference(preferenceKey('fixed-tab', side), e.target.value || null))}>
              <option value="">记住上次</option>
              {TABS.map(tab => <option key={tab} value={tab}>{tabs[tab]}</option>)}
            </select></label>
            <label>候选默认视图<select value={fixedChoice('candidate-view', views, side)}
              onChange={e => save(() => writePreference(preferenceKey('fixed-candidate-view', side), e.target.value || null))}>
              <option value="">记住上次</option><option value="list">列表</option><option value="card">卡片</option>
            </select></label>
          </fieldset>)}
        </>}
        {(page === 'AI 协作' || page === '行情数据') && <SharedSettings category={page} diagnose={diagnose} />}
        {!localError && page === '图表显示' && <>
          <p>仅本端生效。与个股详情的 K 线设置同步。</p>
          <label>图表样式<select value={shared ? 'shared' : 'separate'} onChange={e =>
            save(() => setChartSharing(e.target.value !== 'separate', e.target.value === 'session' ? 'session' : 'main'))}>
            {shared && <option value="shared">两面共用</option>}
            <option value="separate">分别保存</option>
            {!shared && <><option value="main">共用主工作台样式</option><option value="session">共用右栏样式</option></>}
          </select></label>
          {!shared && <p>正在编辑{surfaces[surface]}。选择共用后，将替换另一面的样式。</p>}
          <ChartFields draft={settings} setDraft={value => save(() => saveChart(surface, value))} />
          <label>预取 K 线数据<input type="checkbox" checked={prefetchEnabled()}
            onChange={e => save(() => writePreference(PREFETCH, e.target.checked ? null : 'off'))} /></label>
          <p>预读本地行情以加快切换，不触发联网更新。</p>
        </>}
        {page === '数据管理' && <Directory />}
        {page === '运行与诊断' && children}
        {!localError && resetTarget && <footer>
          {!reset ? <button onClick={() => setReset(resetTarget)}>{resetTarget === '全部' ? '恢复全部本端偏好' : '恢复本页默认设置'}</button>
            : <><p>将恢复{resetDetails[reset]}。保留浏览位置、共享开关、权限和业务数据。</p>
              <button onClick={() => setReset(undefined)}>取消</button>{' '}
              <button onClick={() => save(() => restore(reset))}>确认恢复</button></>}
          <small role="status">{feedback}</small>
        </footer>}
      </section>}
    </div>
  </dialog>
}

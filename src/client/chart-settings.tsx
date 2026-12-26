import * as React from 'react'

import { defaults, MA_PERIODS, readLayout, saveLayout, type ChartSettings } from './chart-preferences.ts'
import type { ChartAdjustment } from '../contracts/api.ts'
import { DetailIcon, GearIcon } from './icons.tsx'
import { remember, subscribePreferences, type PreferenceSurface } from './preferences.ts'
import { button } from './theme.ts'

export { MA_PERIODS, type AveragePeriod } from './chart-preferences.ts'

const Context = React.createContext({ settings: defaults, surface: 'main' as PreferenceSurface,
  coreSupportsChartSettings: true, setCoreSupportsChartSettings: (_supported: boolean): void => {},
  shared: true, error: '', save: (_settings: ChartSettings): boolean => false })

export function useChartSettings() {
  return React.useContext(Context)
}

export function ChartSettingsProvider({ surface, children }: { surface: PreferenceSurface; children: React.ReactNode }) {
  const [layout, setLayout] = React.useState<ReturnType<typeof readLayout>>(() =>
    remember('display') ? readLayout() : {main:defaults})
  const settings = layout[surface] ?? layout.main
  const [coreSupportsChartSettings, setCoreSupportsChartSettings] = React.useState(true)
  const [error, setError] = React.useState('')
  const save = (next: ChartSettings) => {
    try {
      if (remember('display')) {
        const stored = readLayout()
        saveLayout({main:stored.main, session:stored.session ?? stored.main, [surface]:next})
      } else setLayout(prev=>({...prev,[surface]:next}))
      setError('')
      return true
    }
    catch { setError('图表设置未保存，请检查本地存储并重试。'); return false }
  }
  React.useEffect(() => subscribePreferences(() => { if (remember('display')) setLayout(readLayout()) }), [])
  return <Context.Provider value={{ settings, shared: !layout.session, save, error, surface, coreSupportsChartSettings, setCoreSupportsChartSettings }}>{children}</Context.Provider>
}

export function StockDetailMenu({ children }: { children: React.ReactNode }) {
  const { error } = useChartSettings()
  const menu = React.useRef<HTMLDetailsElement>(null)
  const trigger = React.useRef<HTMLElement>(null)
  const dialog = React.useRef<HTMLDialogElement>(null)
  const title = React.useId()

  React.useEffect(() => {
    const close = (event: PointerEvent): void => {
      if (menu.current?.open && event.target instanceof Node && !menu.current.contains(event.target)) menu.current.open = false
    }
    document.addEventListener('pointerdown', close, true)
    return () => document.removeEventListener('pointerdown', close, true)
  }, [])

  return <>
    <details ref={menu} className="ds-stock-detail-menu" onKeyDown={event => {
      if (event.key === 'Escape' && menu.current?.open) {
        menu.current.open = false
        trigger.current?.focus()
      }
    }}>
      <summary ref={trigger} className="ds-stock-menu-trigger" aria-label="证券操作" aria-description="证券操作"><GearIcon size={17} /></summary>
      <div onClick={event => {
        const target = event.target
        if (target instanceof Element && target.closest('[data-close-stock-menu]') && menu.current?.contains(target)) menu.current.open = false
      }}>
        <button type="button" data-close-stock-menu style={button(false)} aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}>K 线设置</button>
        {children}
      </div>
    </details>
    <dialog className="ds-settings ds-chart-settings" ref={dialog} aria-labelledby={title} onClose={() => trigger.current?.focus()}>
      <header>
        <strong id={title}>K 线设置</strong>
        <button type="button" className="ds-settings-close" aria-label="关闭 K 线设置" onClick={() => dialog.current?.close()}><DetailIcon name="close" /></button>
      </header>
      <div className="ds-settings-group"><ChartFields /></div>
      {error && <p role="alert">{error}</p>}
    </dialog>
  </>
}

function ChartFields() {
  const { settings, save, coreSupportsChartSettings } = useChartSettings()
  const value = coreSupportsChartSettings ? settings : { ...settings, adjustment: 'qfq' as const, showJoins: false }
  return <>
  <label>复权<select value={value.adjustment} onChange={event => save({ ...value, adjustment: event.target.value as ChartAdjustment })}>
    <option value="qfq">前复权</option><option value="raw" disabled={!coreSupportsChartSettings}>不复权</option>
  </select></label>
  <label>主图指标<select value={value.main} onChange={event => save({ ...value, main: event.target.value as ChartSettings['main'] })}>
    <option value="none">无</option><option value="ma">MA</option><option value="boll">BOLL（20，2）</option>
  </select></label>
  <label>副图指标<select value={value.lower} onChange={event => save({ ...value, lower: event.target.value as ChartSettings['lower'] })}>
    <option value="none">无</option><option value="volume">成交量</option><option value="macd">MACD（12，26，9）</option>
  </select></label>
  <label>阳线样式<select value={value.hollow ? 'hollow' : 'solid'} onChange={event => save({ ...value, hollow: event.target.value === 'hollow' })}>
    <option value="solid">实心阳线</option><option value="hollow">空心阳线</option>
  </select></label>
  <label>显示观察组加入日<input type="checkbox" disabled={!coreSupportsChartSettings} checked={value.showJoins && coreSupportsChartSettings}
    onChange={event => save({ ...value, showJoins: event.target.checked })} /></label>
  {coreSupportsChartSettings ? null : <small>切换到新版 Core 后可使用不复权和观察组加入日。</small>}
  {value.main === 'ma' && <div className="ds-average-periods" role="group" aria-label="均线周期"><span>均线周期</span> {MA_PERIODS.map(period =>
    <label key={period}><input type="checkbox" checked={value.averages.includes(period)}
      onChange={event => save({ ...value, averages: event.target.checked
        ? [...value.averages, period] : value.averages.filter(p => p !== period) })} />{period} 日</label>)}</div>}
  </>
}

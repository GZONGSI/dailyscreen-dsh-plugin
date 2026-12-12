import * as React from 'react'

import type { ChartAdjustment } from '../contracts/api.ts'
import { GearIcon } from './icons.tsx'
import { preferenceKey, type PreferenceSurface } from './preferences.ts'
import { button, row } from './theme.ts'

export const MA_PERIODS = [10, 20, 60] as const
export type AveragePeriod = typeof MA_PERIODS[number]

interface ChartSettings {
  adjustment: ChartAdjustment
  main: 'none' | 'ma' | 'boll'
  lower: 'none' | 'volume' | 'macd'
  hollow: boolean
  showJoins: boolean
  averages: AveragePeriod[]
}

const defaults: ChartSettings = {
  adjustment: 'qfq', main: 'none', lower: 'volume', hollow: false, showJoins: false, averages: [],
}
const Context = React.createContext({ settings: defaults, surface: 'main' as PreferenceSurface,
  coreSupportsChartSettings: true, setCoreSupportsChartSettings: (_supported: boolean): void => {},
  save: (_settings: ChartSettings): void => {} })

export function useChartSettings() {
  return React.useContext(Context)
}

function readSettings(key: string): ChartSettings {
  try {
    const value: Partial<ChartSettings> = JSON.parse(localStorage.getItem(key) ?? '{}')
    return {
      adjustment: value.adjustment === 'raw' ? 'raw' : defaults.adjustment,
      main: value.main === 'ma' || value.main === 'boll' ? value.main : defaults.main,
      lower: value.lower === 'none' || value.lower === 'macd' ? value.lower : defaults.lower,
      hollow: value.hollow === true,
      showJoins: value.showJoins === true,
      averages: Array.isArray(value.averages) ? MA_PERIODS.filter(period => value.averages?.includes(period)) : [],
    }
  } catch {
    return defaults
  }
}

export function ChartSettingsProvider({ surface, children }: { surface: PreferenceSurface; children: React.ReactNode }) {
  const key = preferenceKey('chart', surface)
  const [settings, set] = React.useState(() => readSettings(key))
  const [coreSupportsChartSettings, setCoreSupportsChartSettings] = React.useState(true)
  const save = (next: ChartSettings): void => {
    set(next)
    try { localStorage.setItem(key, JSON.stringify(next)) } catch { /* 当前工作台仍可使用设置。 */ }
  }
  React.useEffect(() => {
    const sync = (event: StorageEvent): void => { if (event.key === key) set(readSettings(key)) }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [key])
  return <Context.Provider value={{ settings, save, surface, coreSupportsChartSettings, setCoreSupportsChartSettings }}>{children}</Context.Provider>
}

export function StockDetailMenu({ children }: { children: React.ReactNode }) {
  const { settings, save, coreSupportsChartSettings } = useChartSettings()
  const [draft, setDraft] = React.useState(settings)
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
      <summary ref={trigger} className="ds-stock-menu-trigger" aria-label="证券操作" title="证券操作"><GearIcon size={17} /></summary>
      <div onClick={event => {
        const target = event.target
        if (target instanceof Element && target.closest('[data-close-stock-menu]') && menu.current?.contains(target)) menu.current.open = false
      }}>
        <button type="button" data-close-stock-menu style={button(false)} aria-haspopup="dialog" onClick={() => {
          setDraft(coreSupportsChartSettings ? settings : { ...settings, adjustment: 'qfq', showJoins: false })
          dialog.current?.showModal()
        }}>K 线设置</button>
        {children}
      </div>
    </details>
    <dialog className="ds-observation-dialog ds-chart-settings" ref={dialog} aria-labelledby={title} onClose={() => trigger.current?.focus()}>
      <form onSubmit={event => { event.preventDefault(); save(draft); dialog.current?.close() }}>
        <h3 id={title}>K 线设置</h3>
        <label>复权<select value={draft.adjustment} onChange={event => setDraft({ ...draft, adjustment: event.target.value as ChartAdjustment })}>
          <option value="qfq">前复权</option><option value="raw" disabled={!coreSupportsChartSettings}>不复权</option>
        </select></label>
        <label>主图指标<select value={draft.main} onChange={event => setDraft({ ...draft, main: event.target.value as ChartSettings['main'] })}>
          <option value="none">无</option><option value="ma">MA</option><option value="boll">BOLL（20，2）</option>
        </select></label>
        <label>副图指标<select value={draft.lower} onChange={event => setDraft({ ...draft, lower: event.target.value as ChartSettings['lower'] })}>
          <option value="none">无</option><option value="volume">成交量</option><option value="macd">MACD（12，26，9）</option>
        </select></label>
        <label>阳线样式<select value={draft.hollow ? 'hollow' : 'solid'} onChange={event => setDraft({ ...draft, hollow: event.target.value === 'hollow' })}>
          <option value="solid">实心阳线</option><option value="hollow">空心阳线</option>
        </select></label>
        <label>显示观察组加入日<input type="checkbox" disabled={!coreSupportsChartSettings} checked={draft.showJoins && coreSupportsChartSettings}
          onChange={event => setDraft({ ...draft, showJoins: event.target.checked })} /></label>
        {coreSupportsChartSettings ? null : <small>切换到新版 Core 后可使用不复权和观察组加入日。</small>}
        <div style={{ ...row, justifyContent: 'end' }}>
          <button type="button" style={button(false)} onClick={() => dialog.current?.close()}>取消</button>
          <button type="submit" style={button(true)}>应用</button>
        </div>
      </form>
    </dialog>
  </>
}

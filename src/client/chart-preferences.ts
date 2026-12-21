import type { ChartAdjustment } from '../contracts/api.ts'
import { preferenceKey, writePreference, type PreferenceSurface } from './preferences.ts'

export const MA_PERIODS = [10, 20, 60] as const
export type AveragePeriod = typeof MA_PERIODS[number]

export interface ChartSettings {
  adjustment: ChartAdjustment
  main: 'none' | 'ma' | 'boll'
  lower: 'none' | 'volume' | 'macd'
  hollow: boolean
  showJoins: boolean
  averages: AveragePeriod[]
}

export const defaults: ChartSettings = {
  adjustment: 'qfq', main: 'none', lower: 'volume', hollow: false, showJoins: false, averages: [],
}

function parseSettings(raw: string | ChartSettings): ChartSettings {
  try {
    const value: Partial<ChartSettings> = typeof raw === 'string' ? JSON.parse(raw) : raw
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

const layoutKey = preferenceKey('chart-layout')
interface Layout { main: ChartSettings; session?: ChartSettings }

export function readLayout(): Layout {
  try {
    const raw = localStorage.getItem(layoutKey)
    if (raw) {
      const layout = JSON.parse(raw)
      return { main: parseSettings(layout.main),
        ...(layout.session ? { session: parseSettings(layout.session) } : {}) }
    }
    const primary = localStorage.getItem(preferenceKey('chart'))
    const secondary = localStorage.getItem(preferenceKey('chart', 'session'))
    const main = parseSettings(primary ?? secondary ?? '{}')
    const session = parseSettings(secondary ?? '{}')
    return primary && secondary && JSON.stringify(main) !== JSON.stringify(session) ? { main, session } : { main }
  } catch { return { main: defaults } }
}

export function saveLayout(layout: Layout) {
  writePreference(layoutKey, JSON.stringify(layout))
}

export function setChartSharing(shared: boolean, source: PreferenceSurface) {
  const layout = readLayout()
  const settings = layout[source] ?? layout.main
  saveLayout(shared ? { main: settings } : { main: settings, session: settings })
}

export function saveChart(surface: PreferenceSurface, settings: ChartSettings) {
  const layout = readLayout()
  saveLayout(layout.session ? { ...layout, [surface]: settings } : { main: settings })
}

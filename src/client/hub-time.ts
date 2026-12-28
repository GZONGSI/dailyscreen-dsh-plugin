import type { Location } from './hub-model.ts'
import { preferenceKey, remember, type PreferenceSurface } from './preferences.ts'

export type Selection = { anchor: string; mode: 'day' | 'custom' | 'all' | number; start?: string }
export type ResearchMode = 'local' | 'workspace' | null
export const single: Selection = { anchor: '', mode: 'day' }
export const unlimited: Selection = { anchor: '', mode: 'all' }
export const businessDays = 30
export const performanceDays = 60
export const intervals = {
  business: [7, 30, 90, 180],
  performance: [20, 60, 120, 250],
  review: [30, 90, 180],
  local: [30, 90, 180],
  workspace: [30, 90, 180],
}

export function defaultDates() {
  return {
    today: single, board: single, tracking: single,
    plans: single, history: single, rules: single, metrics: single,
    business: { mode: businessDays, anchor: '' } as Selection,
    performance: { mode: performanceDays, anchor: '' } as Selection,
    review: { mode: 90, anchor: '' } as Selection,
    local: unlimited, workspace: unlimited,
  }
}
type Dates = ReturnType<typeof defaultDates>
export type TimeMode = keyof Dates
export function timeMode(route: Location, research: ResearchMode): TimeMode | null {
  switch (route.section) {
    case 'research': return research
    case 'tracking': return route.track ? null : 'tracking'
    case 'plans':
    case 'metrics':
    case 'rules':
      if (!route.detail && !route.edit && !route.source) return null
      return route.section === 'plans' && route.history ? 'history' : route.section
    default: return route.section
  }
}

export function trading(key: TimeMode) {
  return key === 'performance' || !(key in intervals)
}

function validDay(day: string) {
  return /^\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(Date.parse(day)) && shift(day, 0) === day
}

export function readDates(surface: PreferenceSurface): Dates {
  const result = defaultDates()
  if (!remember('display')) return result
  try {
    const stored = JSON.parse(localStorage.getItem(preferenceKey('hub-dates', surface)) ?? '{}')
    for (const key of Object.keys(result) as TimeMode[]) {
      const entry: Selection | undefined = stored?.[key]
      if (!entry || (entry.anchor !== '' && !validDay(entry.anchor))) continue
      const { mode, start, anchor } = entry
      if (mode === 'day') result[key] = { mode, anchor }
      else if (key in intervals) {
        if (mode === 'all' && !trading(key) && key !== 'business') result[key] = unlimited
        if (mode === 'custom' && start && validDay(start) && start <= anchor) result[key] = { mode, start, anchor }
        if (typeof mode === 'number' && intervals[key as keyof typeof intervals].includes(mode))
          result[key] = { mode, anchor }
      }
    }
  } catch { /* 浏览器未启用本地存储仍可使用默认日期。 */ }
  return result
}

export function writeDates(surface: PreferenceSurface, dates: Dates) {
  if (!remember('display')) return
  try {
    localStorage.setItem(preferenceKey('hub-dates', surface), JSON.stringify(dates))
  } catch { /* 当前工作台仍保留本次选择。 */ }
}

function shift(day: string, by: number) {
  return new Date(Date.parse(day) + by * 86400000).toISOString().slice(0, 10)
}

// 空锚点跟随最新收盘或北京时间今天。明确选中的单日与自定义区间不随日历滚动。
export function dateRange(key: TimeMode, value: Selection, days: string[], today: string) {
  if (value.mode === 'all') return null
  const market = trading(key)
  const end = value.anchor || (market ? days.at(-1) ?? '' : today)
  let start = end
  if (value.mode === 'custom') start = value.start || end
  if (typeof value.mode === 'number' && end) {
    start = market ? days[Math.max(0, days.indexOf(end) + 1 - value.mode)] ?? end : shift(end, 1 - value.mode)
  }
  return { start, end }
}

export function shiftSelection(key: TimeMode, value: Selection, days: string[], today: string, by: number): Selection | null {
  const range = dateRange(key, value, days, today)
  if (!range?.end) return null
  const { start, end } = range
  const market = trading(key)
  const length = (Date.parse(end) - Date.parse(start)) / 86400000 + 1
  const move = (day: string) => market ? days[days.indexOf(day) + by] : shift(day, length * by)
  const anchor = move(end)
  const from = value.mode === 'custom' ? move(start) : undefined
  if (!anchor || (value.mode === 'custom' && !from)) return null
  return from ? { mode: 'custom', anchor, start: from } : { mode: value.mode, anchor }
}

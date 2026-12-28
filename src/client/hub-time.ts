import type { Catalog, Location } from './hub-model.ts'
import { preferenceKey, remember, type PreferenceSurface } from './preferences.ts'

type Rolling = 'day' | 'all' | number
// 只有明确固定时才保存日期，follow 保留解除固定后应恢复的周期。
export type Selection = { anchor: string; mode: Rolling | 'custom'; start?: string; follow?: Rolling }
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
      const { mode, start, anchor, follow } = entry
      const rolling = (m: unknown): m is Rolling =>
        (m === 'day' && key !== 'performance') ||
        (m === 'all' && !trading(key) && key !== 'business') ||
        (typeof m === 'number' && key in intervals && intervals[key as keyof typeof intervals].includes(m))
      if (anchor && rolling(follow)) {
        if (mode === 'day') result[key] = { mode, anchor, follow }
        if (mode === 'custom' && key in intervals && start && validDay(start) && start <= anchor)
          result[key] = { mode, start, anchor, follow }
      } else if (rolling(mode) && (!anchor || typeof mode === 'number')) {
        // 旧版手动翻日期也会落盘。升级后只继承滚动周期。
        result[key] = { mode, anchor: '' }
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

export function following(key: TimeMode, saved: Selection): { mode: Rolling; anchor: '' } {
  const mode = saved.follow ?? (saved.mode === 'custom' ? defaultDates()[key].mode : saved.mode)
  return { mode: mode === 'custom' ? 'day' : mode, anchor: '' }
}

export function pinRange(key: TimeMode, saved: Selection, range: {start: string; end: string}): Selection {
  const follow = following(key, saved).mode
  return range.start === range.end
    ? { mode: 'day', anchor: range.end, follow }
    : { mode: 'custom', start: range.start, anchor: range.end, follow }
}

// 与 Core 的 calendar_window 一致，不能跨过缺月向前凑足交易日。
export function continuousDays(days: string[], months: string[] | undefined, end: string) {
  if (!months || !end) return days
  const covered = new Set(months)
  let first = end.slice(0, 7)
  let last = first
  if (!covered.has(first)) return []
  for (const step of [-1, 1]) {
    const cursor = new Date(end.slice(0, 7) + '-01')
    while (true) {
      cursor.setUTCMonth(cursor.getUTCMonth() + step)
      const next = cursor.toISOString().slice(0, 7)
      if (!covered.has(next)) break
      if (step < 0) first = next
      else last = next
    }
  }
  return days.filter(day => day >= first && day.slice(0, 7) <= last)
}

export function marketNotice(clock: Catalog['marketClock'], latest: string) {
  if (!clock) return
  const suffix = latest ? '最近可用收盘日为 ' + latest + '。' : '暂无可用收盘行情。'
  if (clock.missingMonth) return { label: '日历缺失', short: '缺日历', detail: clock.missingMonth + ' 交易日历未核实，请先补齐日历。' + suffix }
  const rest = clock.session === 'rest'
  const before = clock.session === 'beforeClose'
  const prefix = rest ? '今日休市。' : before ? '今日收盘数据在北京时间 16:30 后确认。' : ''
  if (!latest) return { label: '暂无行情', short: '无行情', detail: prefix + suffix + '请更新行情。' }
  if (clock.expected && latest < clock.expected)
    return { label: '行情延迟', short: '延迟', detail: prefix + '应有收盘日为 ' + clock.expected + '。' + suffix + '请检查行情更新。' }
  if (rest || before) return { label: rest ? '今日休市' : '收盘前', short: rest ? '休市' : '待收盘', detail: prefix + suffix }
}

// 空锚点跟随最新收盘或北京时间今天。明确选中的单日与自定义区间不随日历滚动。
export function dateRange(key: TimeMode, value: Selection, days: string[], today: string) {
  if (value.mode === 'all') return null
  const market = trading(key)
  const end = value.anchor || (market ? days.at(-1) ?? '' : today)
  let start = end
  if (value.mode === 'custom') start = value.start || end
  if (typeof value.mode === 'number' && end) {
    const index = market ? days.indexOf(end) : -1
    start = !market ? shift(end, 1 - value.mode) : index < 0 ? end : days[Math.max(0, index + 1 - value.mode)]!
  }
  return { start, end }
}

export function shiftSelection(key: TimeMode, value: Selection, days: string[], today: string, by: number): Selection | null {
  const range = dateRange(key, value, days, today)
  if (!range?.end) return null
  const { start, end } = range
  const market = trading(key)
  if (market && (!days.includes(end) || !days.includes(start))) return null
  const length = (Date.parse(end) - Date.parse(start)) / 86400000 + 1
  const move = (day: string) => market ? days[days.indexOf(day) + by] : shift(day, length * by)
  const anchor = move(end)
  const from = value.mode === 'custom' ? move(start) : undefined
  if (!anchor || (value.mode === 'custom' && !from)) return null
  return from ? { mode: 'custom', anchor, start: from } : { mode: value.mode, anchor }
}

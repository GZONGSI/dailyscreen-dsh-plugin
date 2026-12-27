import type { MarketPeriod, MarketSeriesView, ObservationGroup } from '../contracts/api.ts'
import { beijingStamp } from './time.ts'

// 与 Core 的聚合规则一致：周一开始的自然周、自然月。K 线日期是周期内最后一个交易日。
function periodKey(day: string, period: MarketPeriod): string {
  if (period === 'day') return day
  if (period === 'month') return day.slice(0, 7)
  const monday = new Date(day + 'T00:00:00Z')
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7)
  return monday.toISOString().slice(0, 10)
}

export function chartJoins(
  groups: ReadonlyArray<Pick<ObservationGroup, 'groupId' | 'name' | 'joinedAt' | 'performanceStartDate'>>,
  bars: ReadonlyArray<{ date: string }>,
  series: Pick<MarketSeriesView, 'firstDate' | 'period'> | null,
) {
  const markers = new Map<string, Array<{ groupId: string; group: string; date: string; startDate: string }>>()
  if (!series || !bars.length) return markers
  for (const group of groups) {
    const startDate = group.performanceStartDate
    if (!group.joinedAt || !startDate || (series.firstDate && startDate < series.firstDate)) continue
    const date = beijingStamp(group.joinedAt).slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || startDate > date) continue
    const candle = bars.find(bar => bar.date >= startDate)
    if (!candle || periodKey(candle.date, series.period) !== periodKey(startDate, series.period)) continue
    const entries = markers.get(candle.date) ?? []
    entries.push({ date, startDate, groupId: group.groupId, group: group.name })
    markers.set(candle.date, entries)
  }
  return new Map([...markers].sort(([a], [b]) => a.localeCompare(b)))
}

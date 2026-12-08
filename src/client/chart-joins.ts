import type { MarketSeriesView, ObservationGroup } from '../contracts/api.ts'
import { beijingStamp } from './time.ts'

export function chartJoins(groups: ReadonlyArray<Pick<ObservationGroup, 'name' | 'joinedAt'>>, bars: ReadonlyArray<{ date: string }>,
  series: Pick<MarketSeriesView, 'firstDate' | 'previousBarDate' | 'earlierAvailable'> | null) {
  const markers = new Map<string, Array<{ group: string; date: string }>>()
  if (series === null || !bars.length) return markers
  for (const group of groups) {
    if (!group.joinedAt) continue
    const date = beijingStamp(group.joinedAt).slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || (series.firstDate && date < series.firstDate)) continue
    // 页前最后一根 K 线限定首根 K 线能承接的加入日期。
    const previous = series.previousBarDate ?? (series.earlierAvailable ? bars[0]!.date : null)
    if (previous !== null && (date < previous || (date === previous && series.previousBarDate != null))) continue
    const candle = bars.find(bar => bar.date >= date)
    if (candle === undefined) continue
    const entries = markers.get(candle.date) ?? []
    entries.push({ date, group: group.name })
    markers.set(candle.date, entries)
  }
  return new Map([...markers].sort(([a], [b]) => a.localeCompare(b)))
}

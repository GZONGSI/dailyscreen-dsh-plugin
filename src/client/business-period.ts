import type { StatsRange } from '../contracts/statistics.ts'
import type { Catalog } from './hub-model.ts'

export function tradingPeriod(
  { start, end }: StatsRange,
  catalog: Pick<Catalog, 'calendarMonths' | 'dates' | 'latest'>,
) {
  const months = new Set(catalog.calendarMonths)
  const last = catalog.latest
  if (!last || start > last) return { message: '该区间尚无可用收盘日。' }
  const stop = end > last ? last : end
  let m = start.slice(0, 7)
  while (m <= stop.slice(0, 7)) {
    if (!months.has(m)) return { message: m + ' 的交易日历有缺口，请先补齐。' }
    const month = Number(m.slice(5, 7))
    m = month === 12 ? Number(m.slice(0, 4)) + 1 + '-01' : m.slice(0, 5) + String(month + 1).padStart(2, '0')
  }
  const days = catalog.dates.filter((d) => d >= start && d <= stop)
  const first = days[0]
  const final = days.at(-1)
  if (!first || !final) return { message: '该区间没有交易日。' }
  return {
    start: first,
    end: final,
    message: '判定 ' + first + ' 至 ' + final + ' · ' + days.length + ' 个交易日',
  }
}

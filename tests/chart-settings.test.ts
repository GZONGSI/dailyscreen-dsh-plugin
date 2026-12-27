import assert from 'node:assert/strict'
import { test } from 'node:test'

import { bollinger, macd } from '../src/client/chart-indicators.ts'
import { chartJoins } from '../src/client/chart-joins.ts'

test('BOLL 只显示完整的 20 周期窗口，并按两倍标准差展开', () => {
  const bars = Array.from({ length: 20 }, (_, index) => ({ date: String(index + 1), close: index % 2 ? 12 : 8 }))
  assert.deepEqual(bollinger(bars), {
    middle: [{ time: '20', value: 10 }], upper: [{ time: '20', value: 14 }], lower: [{ time: '20', value: 6 }],
  })
})

test('MACD 在恒定价格下归零，并显示价格抬升后的 DIF、DEA 和柱高', () => {
  const bars = [{ date: '1', close: 20 }, { date: '2', close: 20 }, { date: '3', close: 40 }]
  const { dif, dea, histogram } = macd(bars)
  assert.equal(histogram[1]?.value, 0)
  assert.equal(dif[2]?.value.toFixed(6), '1.595442')
  assert.equal(dea[2]?.value.toFixed(6), '0.319088')
  assert.equal(histogram[2]?.value.toFixed(6), '1.276353')
})

const series = { firstDate: '2026-01-01', period: 'day' } as const
const weekend = { groupId: 'weekend', name: '中集集团所在组', joinedAt: '2026-12-13T09:29:51.121Z', performanceStartDate: '2026-12-11' }
const bars = (...days: string[]) => days.map(date => ({ date }))

test('中集集团：周日入组，日线和周线落在前周五，提示保留两个日期', () => {
  for (const period of ['day', 'week'] as const) {
    const dots = chartJoins([weekend], bars('2026-12-11', '2026-12-14'), { ...series, period })
    assert.deepEqual([...dots], [['2026-12-11', [
      { date: '2026-12-13', startDate: '2026-12-11', groupId: 'weekend', group: weekend.name },
    ]]])
  }
})

test('同根周线合并不同起算日，实际加入日期按北京时间显示', () => {
  const midweek = { groupId: 'mid', name: '甲组', joinedAt: '2026-12-08T17:00:00Z', performanceStartDate: '2026-12-09' }
  const dots = chartJoins([midweek, weekend], bars('2026-12-11'), { ...series, period: 'week' })
  assert.deepEqual(dots.get('2026-12-11'), [
    { date: '2026-12-09', startDate: '2026-12-09', groupId: 'mid', group: '甲组' },
    { date: '2026-12-13', startDate: '2026-12-11', groupId: 'weekend', group: weekend.name },
  ])
})

test('跨月周末按上月起算，月线按该月最后一根实际交易日定位', () => {
  const group = { groupId: 'a', name: '甲', joinedAt: '2026-11-01T10:00:00+08:00', performanceStartDate: '2026-10-30' }
  const dots = chartJoins([group, weekend], bars('2026-10-30', '2026-11-30', '2026-12-31'), { ...series, period: 'month' })
  assert.deepEqual([...dots.keys()], ['2026-10-30', '2026-12-31'])
})

test('起算日对应 K 线不在当前页或缺失时，不顺延到另一周期', () => {
  for (const period of ['day', 'week', 'month'] as const) {
    assert.equal(chartJoins([weekend], bars('2027-01-04'), { ...series, period }).size, 0)
  }
  assert.equal(chartJoins([weekend], bars('2026-12-10', '2026-12-14'), series).size, 0)
  assert.equal(chartJoins([weekend], bars('2026-12-14'), { ...series, period: 'week' }).size, 0)
})

test('日历缺失、未知加入日、尚无行情或早于行情首日均不画点', () => {
  const page = bars('2026-12-11')
  assert.equal(chartJoins([{ ...weekend, performanceStartDate: null }, { ...weekend, joinedAt: null },
    { ...weekend, joinedAt: '无法解析' }], page, series).size, 0)
  assert.equal(chartJoins([weekend], page, { ...series, firstDate: '2026-12-14' }).size, 0)
  assert.equal(chartJoins([weekend], [], series).size, 0)
  assert.equal(chartJoins([weekend], page, null).size, 0)
})

test('同一天加入多组各留一条，标记按交易日升序', () => {
  const later = { groupId: 'b', name: '乙', joinedAt: '2026-12-14T09:00:00Z', performanceStartDate: '2026-12-14' }
  const dots = chartJoins([later, weekend, { ...weekend, groupId: 'c', name: '丙' }], bars('2026-12-11', '2026-12-14'), series)
  assert.deepEqual([...dots.keys()], ['2026-12-11', '2026-12-14'])
  assert.equal(dots.get('2026-12-11')?.length, 2)
})

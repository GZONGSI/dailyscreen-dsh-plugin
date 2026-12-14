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

test('观察组加入日按北京时间保留真实日期，并在同根 K 线上合并', () => {
  const groups = [
    { name: 'A', joinedAt: '2026-12-04T17:00:00Z' },
    { name: 'B', joinedAt: '2026-12-07T09:00:00Z' },
    { name: 'C', joinedAt: '2026-12-07T11:00:00Z' },
    { name: '旧组', joinedAt: '2026-12-04T09:00:00Z' },
    { name: '未知', joinedAt: null },
    { name: '尚无行情', joinedAt: '2026-12-12T09:00:00Z' },
  ]
  const boundary = { firstDate: '2026-12-01', previousBarDate: '2026-12-04', earlierAvailable: true }
  const daily = chartJoins(groups, [{ date: '2026-12-07' }, { date: '2026-12-11' }], boundary)
  const entries = [{ group: 'A', date: '2026-12-05' }, { group: 'B', date: '2026-12-07' }, { group: 'C', date: '2026-12-07' }]
  assert.deepEqual([...daily], [['2026-12-07', entries]])
  assert.deepEqual([...chartJoins(groups, [{ date: '2026-12-11' }], boundary)], [['2026-12-11', entries]])
})

// 工单 03d：入组日映射的页边界（与上一条共用 chartJoins）。

test('入组日映射：第一页只承接不早于已加载上一根的加入日', () => {
  const bars = [{ date: '2026-11-10' }, { date: '2026-11-11' }, { date: '2026-11-12' }]
  const series = { firstDate: '2026-11-10', previousBarDate: '2026-11-10', earlierAvailable: false }
  const markers = chartJoins(
    [
      // 与上一页最后一根同一天：已在上一页标记，本页不重复。
      { name: '甲', joinedAt: '2026-11-10T10:00:00+08:00' },
      // 更早：本页之前就应显示。
      { name: '乙', joinedAt: '2026-11-09T10:00:00+08:00' },
      // 本页范围内。
      { name: '丙', joinedAt: '2026-11-11T10:00:00+08:00' },
    ],
    bars,
    series,
  )
  assert.deepEqual([...markers.keys()], ['2026-11-11'])
  assert.deepEqual(markers.get('2026-11-11'), [{ date: '2026-11-11', group: '丙' }])
})

test('入组日映射：更早页没有上一根时，页首当天的加入挂到第一根可见 K 线', () => {
  const bars = [{ date: '2026-11-10' }, { date: '2026-11-11' }]
  const markers = chartJoins(
    [{ name: '甲', joinedAt: '2026-11-10T10:00:00+08:00' }],
    bars,
    { firstDate: '2025-01-02', previousBarDate: null, earlierAvailable: true },
  )
  assert.deepEqual(markers.get('2026-11-10'), [{ date: '2026-11-10', group: '甲' }])
})

test('入组日映射：早于序列首日或晚于最后一根不产生标记', () => {
  const bars = [{ date: '2026-11-10' }, { date: '2026-11-11' }]
  const markers = chartJoins(
    [
      { name: '甲', joinedAt: '2026-11-09T10:00:00+08:00' },
      { name: '乙', joinedAt: '2026-11-13T10:00:00+08:00' },
      { name: '丙', joinedAt: '无法解析' },
    ],
    bars,
    { firstDate: '2026-11-10', previousBarDate: null, earlierAvailable: false },
  )
  assert.equal(markers.size, 0)
})

test('入组日映射：同一天多个组各留一条，按日期升序', () => {
  const bars = [{ date: '2026-11-10' }, { date: '2026-11-11' }, { date: '2026-11-12' }]
  const markers = chartJoins(
    [
      { name: '乙组', joinedAt: '2026-11-12T09:00:00+08:00' },
      { name: '甲组', joinedAt: '2026-11-11T09:00:00+08:00' },
    ],
    bars,
    { firstDate: '2026-11-10', previousBarDate: null, earlierAvailable: false },
  )
  assert.deepEqual([...markers.keys()], ['2026-11-11', '2026-11-12'])
  assert.equal(markers.get('2026-11-11')?.[0]?.group, '甲组')
})

test('入组日映射：没有 K 线或没有序列时不生成标记', () => {
  const group = [{ name: '甲', joinedAt: '2026-11-11T09:00:00+08:00' }]
  assert.equal(chartJoins(group, [], { firstDate: '2026-11-10', previousBarDate: null, earlierAvailable: false }).size, 0)
  assert.equal(chartJoins(group, [{ date: '2026-11-11' }], null).size, 0)
})

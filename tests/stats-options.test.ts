/**
 * 业务统计 ECharts option 构造：只断言纯数据映射、配色与格式化接线。
 *
 * 不加载 ECharts 运行时、不测 DOM；`stats-options.ts` 的 `import type` 在 Node 下被
 * 擦除，所以这里可以直接执行。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  buildBarOption,
  buildLineOption,
  buildPieOption,
  resolveStatsPalette,
  type StatsBarSeries,
  type StatsPalette,
  type StatsPieSlice,
} from '../src/client/stats-options.ts'

/** 测试用调色板：颜色值刻意与回退色不同，便于断言调用方传入的颜色生效。 */
const palette: StatsPalette = {
  text: '#101010',
  muted: '#505050',
  border: '#d0d0d0',
  accent: '#0066ff',
  surface: '#ffffff',
  series: ['#110000', '#220000', '#330000'],
}

type Obj = Record<string, unknown>

function asObject(value: unknown): Obj {
  assert.equal(typeof value, 'object')
  assert.notEqual(value, null)
  return value as Obj
}

function asArray(value: unknown): unknown[] {
  assert.ok(Array.isArray(value))
  return value as unknown[]
}

function seriesOf(option: unknown): Obj[] {
  return asArray(asObject(option).series).map(asObject)
}

function formatterOf(container: unknown, name = 'formatter'): (...args: unknown[]) => string {
  const formatter = asObject(container)[name]
  assert.equal(typeof formatter, 'function')
  return formatter as (...args: unknown[]) => string
}

/** Canvas 只会收到显式颜色；任何 CSS 变量都算接线错误。 */
function assertNoCssVariables(value: unknown): void {
  assert.equal(JSON.stringify(value).includes('var(--'), false)
}

// --- 折线 ---------------------------------------------------------------

test('折线 option：x 轴 label、null 断线与 0 基线', () => {
  const option = buildLineOption({
    points: [
      { key: 'd1', label: '11-20', value: 3 },
      { key: 'd2', label: '11-21', value: null },
      { key: 'd3', label: '11-22', value: 7 },
    ],
    palette,
  })
  const xAxis = asObject(asObject(option).xAxis)
  assert.deepEqual(xAxis.data, ['11-20', '11-21', '11-22'])
  assert.equal(xAxis.boundaryGap, false)
  assert.equal(asObject(xAxis.axisLabel).color, palette.muted)

  const series = seriesOf(option)[0]
  assert.ok(series !== undefined)
  assert.deepEqual(series.data, [3, null, 7])
  assert.equal(series.connectNulls, false)
  assert.equal(asObject(asObject(option).yAxis).min, 0)

  const areaStyle = asObject(series.areaStyle)
  assert.equal(areaStyle.color, palette.accent)
  assert.ok(typeof areaStyle.opacity === 'number' && areaStyle.opacity > 0 && areaStyle.opacity < 0.5)
  assert.equal(asObject(asObject(option).tooltip).backgroundColor, palette.surface)
  assertNoCssVariables(option)
})

test('折线 option：负值进入 y 轴下界，显式颜色覆盖强调色', () => {
  const option = buildLineOption({
    points: [
      { key: 'a', label: 'A', value: -4 },
      { key: 'b', label: 'B', value: 2 },
    ],
    palette,
    color: '#ff8800',
  })
  assert.equal(asObject(asObject(option).yAxis).min, -4)
  const series = seriesOf(option)[0]
  assert.ok(series !== undefined)
  assert.equal(asObject(series.lineStyle).color, '#ff8800')
})

test('折线 option：空输入与全 null 都不抛错', () => {
  const empty = buildLineOption({ points: [], palette })
  assert.deepEqual(asObject(asObject(empty).xAxis).data, [])
  assert.deepEqual(seriesOf(empty)[0]?.data, [])
  assert.equal(asObject(asObject(empty).yAxis).min, 0)

  const allNull = buildLineOption({
    points: [
      { key: 'a', label: 'A', value: null },
      { key: 'b', label: 'B', value: null },
    ],
    palette,
  })
  assert.deepEqual(seriesOf(allNull)[0]?.data, [null, null])
})

test('折线 tooltip 使用 formatValue 格式化数值', () => {
  const seen: number[] = []
  const option = buildLineOption({
    points: [{ key: 'd1', label: '11-20', value: 1234.5 }],
    palette,
    formatValue: (value) => {
      seen.push(value)
      return `${value.toFixed(1)} 手`
    },
  })
  const text = formatterOf(asObject(option).tooltip)([{ axisValueLabel: '11-20', data: 1234.5 }])
  assert.match(text, /11-20/)
  assert.match(text, /1234\.5 手/)
  assert.deepEqual(seen, [1234.5])
})

// --- 分组柱 -------------------------------------------------------------

test('分组柱 option：分组、空值跳过、图例与抽稀标签', () => {
  const groups = [
    { key: 'w1', label: '第 1 周' },
    { key: 'w2', label: '第 2 周' },
  ]
  const series: StatsBarSeries[] = [
    { key: 'imports', label: '新增入选', color: '#ff0000', values: [2, null] },
    { key: 'actions', label: '归类动作', values: [0, 5] },
  ]
  const option = buildBarOption({ groups, series, palette })

  assert.deepEqual(asObject(asObject(option).xAxis).data, ['第 1 周', '第 2 周'])
  assert.equal(asObject(asObject(asObject(option).xAxis).axisLabel).interval, 'auto')

  const built = seriesOf(option)
  assert.equal(built.length, 2)
  assert.deepEqual(built[0]?.data, [2, null], '空值应作为缺口而不是 0')
  assert.deepEqual(built[1]?.data, [0, 5])
  assert.equal(asObject(built[0]?.itemStyle).color, '#ff0000', '调用方颜色优先')
  assert.equal(asObject(built[1]?.itemStyle).color, palette.series[1], '缺省颜色按色序轮转')
  assert.deepEqual(asObject(option).color, ['#ff0000', palette.series[1]])

  const legend = asObject(asObject(option).legend)
  assert.equal(legend.show, true)
  assert.deepEqual(legend.data, ['新增入选', '归类动作'])
  assertNoCssVariables(option)
})

test('分组柱 option：负值柱可见，空输入不抛错', () => {
  const option = buildBarOption({
    groups: [{ key: 'a', label: 'A' }],
    series: [{ key: 's', label: 'S', values: [-3] }],
    palette,
  })
  assert.equal(asObject(asObject(option).yAxis).min, -3)

  const empty = buildBarOption({ groups: [], series: [], palette })
  assert.deepEqual(seriesOf(empty), [])
  assert.deepEqual(asObject(asObject(empty).xAxis).data, [])
  assert.equal(asObject(asObject(empty).legend).show, false)
})

test('分组柱 tooltip 逐系列使用 formatValue', () => {
  const seen: number[] = []
  const option = buildBarOption({
    groups: [{ key: 'w1', label: '第 1 周' }],
    series: [
      { key: 'a', label: '新增入选', values: [2] },
      { key: 'b', label: '归类动作', values: [0] },
    ],
    palette,
    formatValue: (value) => {
      seen.push(value)
      return `${value} 只`
    },
  })
  const text = formatterOf(asObject(option).tooltip)([
    { axisValueLabel: '第 1 周', seriesName: '新增入选', data: 2, marker: '●' },
    { axisValueLabel: '第 1 周', seriesName: '归类动作', data: 0, marker: '●' },
  ])
  assert.match(text, /第 1 周/)
  assert.match(text, /新增入选：2 只/)
  assert.match(text, /归类动作：0 只/)
  assert.deepEqual(seen, [2, 0])
})

// --- 饼图 ---------------------------------------------------------------

const slices: StatsPieSlice[] = [
  { key: 'pending', label: '待归类', value: 6, color: '#ff0000' },
  { key: 'watched', label: '观察中', value: 3 },
  { key: 'ignored', label: '暂不关注', value: 1 },
]

test('饼图 option：data 带原始 key、配色与选中状态', () => {
  const option = buildPieOption({ slices, palette, selectedKey: 'watched' })
  const series = seriesOf(option)[0]
  assert.ok(series !== undefined)
  assert.equal(series.type, 'pie')
  assert.equal(series.selectedMode, 'single')

  const data = asArray(series.data).map(asObject)
  assert.deepEqual(data.map((item) => item.key), ['pending', 'watched', 'ignored'])
  assert.deepEqual(data.map((item) => item.name), ['待归类', '观察中', '暂不关注'])
  assert.deepEqual(data.map((item) => item.value), [6, 3, 1])
  assert.equal(asObject(data[0]?.itemStyle).color, '#ff0000')
  assert.equal(asObject(data[1]?.itemStyle).color, palette.series[1])
  assert.deepEqual(data.map((item) => item.selected), [false, true, false])
  assertNoCssVariables(option)
})

test('饼图图例显示名称、数值与占比', () => {
  const option = buildPieOption({ slices, palette })
  const legend = asObject(asObject(option).legend)
  assert.deepEqual(legend.data, ['待归类', '观察中', '暂不关注'])
  const text = formatterOf(legend)('待归类')
  assert.match(text, /待归类/)
  assert.match(text, /6/)
  assert.match(text, /60%/)
})

test('饼图图例与 tooltip 使用 formatValue', () => {
  const seen: number[] = []
  const option = buildPieOption({
    slices,
    palette,
    formatValue: (value) => {
      seen.push(value)
      return `${value} 只`
    },
  })
  assert.match(formatterOf(asObject(asObject(option).legend))('观察中'), /3 只/)

  const text = formatterOf(asObject(asObject(option).tooltip))({
    data: { key: 'watched' },
    value: 3,
    name: '观察中',
    marker: '●',
  })
  assert.match(text, /观察中/)
  assert.match(text, /3 只/)
  assert.match(text, /30%/)
  assert.deepEqual(seen, [3, 3])
})

test('饼图 option：空输入与合计 0 不抛错', () => {
  const empty = buildPieOption({ slices: [], palette })
  assert.deepEqual(seriesOf(empty)[0]?.data, [])
  assert.deepEqual(asObject(asObject(empty).legend).data, [])

  const zero = buildPieOption({
    slices: [{ key: 'a', label: '待归类', value: 0 }],
    palette,
  })
  assert.match(formatterOf(asObject(asObject(zero).legend))('待归类'), /0%/)
})

// --- 调色板 -------------------------------------------------------------

test('无 document 时 resolveStatsPalette 返回明暗两用回退色', () => {
  const resolved = resolveStatsPalette()
  assert.equal(typeof resolved.text, 'string')
  assert.notEqual(resolved.text, '')
  assert.equal(resolved.series.length, 6)
  assert.deepEqual(resolved.series.slice(0, 2), ['#0b829a', '#8054d3'])
  assert.equal(new Set(resolved.series).size, 6)
  assert.equal(resolved.series.every((value) => value.startsWith('#')), true)
  assertNoCssVariables(resolved)
})

/**
 * 业务统计图表的 ECharts option 纯构造：只做数据映射与显式配色，不触达 DOM。
 *
 * 折线看期末走势、分组柱比较各期动作量、饼图看单一时点的状态占比。Canvas 画不出
 * CSS 变量，所以调用方传入已解析的 `StatsPalette`，这里只输出具体颜色；本模块可在
 * Node 测试里直接执行（`import type` 不加载 ECharts 运行时）。
 * @module client/stats-options
 */

import type { EChartsCoreOption } from 'echarts/core'

import { fontFamily, resolveThemeColor } from './theme.ts'

/** 图表使用的已解析颜色；由 `resolveStatsPalette` 从宿主主题读出或回退。 */
export interface StatsPalette {
  text: string
  muted: string
  border: string
  accent: string
  surface: string
  /** 多序列的固定色序，至少含一个颜色。 */
  series: string[]
}

/** 折线图的一个数据点；`value` 为 null 表示该期无数据，折线在此断开。 */
export interface StatsLinePoint {
  key: string
  label: string
  value: number | null
}

/** 柱状图 x 轴的分组（周、月或自然日）。 */
export interface StatsBarGroup {
  key: string
  label: string
}

/** 柱状图的一条序列；`values` 与 groups 按下标对齐，null 表示该组没有动作。 */
export interface StatsBarSeries {
  key: string
  label: string
  color?: string
  values: (number | null)[]
}

/** 饼图的一个状态切片；value 为数量（占比由总值算出）。 */
export interface StatsPieSlice {
  key: string
  label: string
  value: number
  color?: string
}

/** 数值格式化；图例、tooltip 与调用方共用同一种单位口径。 */
export type StatsFormatValue = (value: number) => string

export interface StatsLineInput {
  points: readonly StatsLinePoint[]
  palette: StatsPalette
  formatValue?: StatsFormatValue
  /** 折线颜色；缺省用 palette.accent。 */
  color?: string
}

export interface StatsBarInput {
  groups: readonly StatsBarGroup[]
  series: readonly StatsBarSeries[]
  palette: StatsPalette
  formatValue?: StatsFormatValue
}

export interface StatsPieInput {
  slices: readonly StatsPieSlice[]
  palette: StatsPalette
  formatValue?: StatsFormatValue
  /** 选中的切片 key；命中时对应扇区带 selected 状态。 */
  selectedKey?: string
}

/** 暗色/亮色都还能读的回退色；仅在没有 DOM 或探针失败时使用。 */
const SERIES_FALLBACK = ['#2563eb', '#047857', '#9a460c', '#b91c1c', '#7c3aed', '#0891b2'] as const

const FALLBACK_PALETTE: StatsPalette = {
  text: '#64748b',
  muted: '#64748b',
  border: '#cbd5e1',
  accent: '#2563eb',
  surface: '#ffffff',
  series: [...SERIES_FALLBACK],
}

/**
 * 色板每一位的来源：能取 token 的取 token（主色、成功、警示），其余保持固定色，
 * 让相邻系列仍能区分。涨跌色不给统计系列用——那是行情语义。
 */
const SERIES_SLOTS: readonly { token: string | null; fallback: string }[] = [
  { token: '--ds-accent', fallback: SERIES_FALLBACK[0] },
  { token: '--ds-success', fallback: SERIES_FALLBACK[1] },
  { token: '--ds-warn', fallback: SERIES_FALLBACK[2] },
  { token: null, fallback: SERIES_FALLBACK[3] },
  { token: null, fallback: SERIES_FALLBACK[4] },
  { token: null, fallback: SERIES_FALLBACK[5] },
]

/**
 * 读取宿主主题色。`--ds-*` 定义在 `.dailyscreen-workbench` 上且可能是 `light-dark()`，
 * 由 `resolveThemeColor` 挂探针算成具体颜色；无 document、找不到工作台根节点或读不到
 * 变量时退回固定的明暗两用色。
 *
 * 禁止在模块顶层调用：只有组件真正要画图时才读主题。
 */
export function resolveStatsPalette(): StatsPalette {
  const fallback = (): StatsPalette => ({ ...FALLBACK_PALETTE, series: [...FALLBACK_PALETTE.series] })
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return fallback()
  const root = document.querySelector<HTMLElement>('.dailyscreen-workbench')
  if (root === null) return fallback()
  const read = (name: string, fallbackColor: string): string => resolveThemeColor(name, fallbackColor, root)
  return {
    text: read('--ds-ink', FALLBACK_PALETTE.text),
    muted: read('--ds-muted', FALLBACK_PALETTE.muted),
    border: read('--ds-border', FALLBACK_PALETTE.border),
    accent: read('--ds-accent', FALLBACK_PALETTE.accent),
    surface: read('--ds-surface', FALLBACK_PALETTE.surface),
    // 色板前四位取自主题 token，其余几条只做区分；主题切换后由组件重建选项。
    series: SERIES_SLOTS.map((slot) => (slot.token === null
      ? slot.fallback
      : read(slot.token, slot.fallback))),
  }
}

/** tooltip formatter 收到的是 ECharts 的内部对象，这里只按需要的字段读。 */
interface TooltipItem {
  axisValue?: unknown
  axisValueLabel?: unknown
  data?: unknown
  dataIndex?: unknown
  marker?: unknown
  name?: unknown
  seriesName?: unknown
  value?: unknown
}

function tooltipItems(params: unknown): TooltipItem[] {
  const list = Array.isArray(params) ? params : [params]
  return list.filter((item): item is TooltipItem => typeof item === 'object' && item !== null)
}

function tooltipKey(item: TooltipItem): string | null {
  if (typeof item.data !== 'object' || item.data === null) return null
  const key = (item.data as { key?: unknown }).key
  return typeof key === 'string' ? key : null
}

function tooltipValue(item: TooltipItem): number | null {
  if (typeof item.data === 'number' && Number.isFinite(item.data)) return item.data
  if (typeof item.value === 'number' && Number.isFinite(item.value)) return item.value
  return null
}

function tooltipLabel(item: TooltipItem): string {
  if (typeof item.axisValueLabel === 'string') return item.axisValueLabel
  if (typeof item.axisValue === 'string') return item.axisValue
  if (typeof item.name === 'string') return item.name
  if (typeof item.dataIndex === 'number') return String(item.dataIndex)
  return ''
}

function tooltipMarker(item: TooltipItem): string {
  return typeof item.marker === 'string' ? item.marker : ''
}

function formatWith(formatValue: StatsFormatValue | undefined, value: number): string {
  if (formatValue !== undefined) return formatValue(value)
  if (!Number.isFinite(value)) return '—'
  return String(Number(value.toFixed(2)))
}

/** 占比文本：总值为 0 或非有限数时明确显示 0%，不产生 NaN。 */
function percentText(value: number, total: number): string {
  if (!Number.isFinite(value) || !Number.isFinite(total) || total <= 0) return '0%'
  return `${Number(((value / total) * 100).toFixed(1))}%`
}

/** 序列色：显式颜色优先，否则按固定色序轮转；空色序时退回强调色。 */
function seriesColor(palette: StatsPalette, index: number): string {
  if (palette.series.length === 0) return palette.accent
  return palette.series[index % palette.series.length] ?? palette.accent
}

/** 数值轴下界：全部非负时从 0 起，有负值时露出负值柱/线。 */
function axisMinimum(values: readonly (number | null)[]): number {
  let minimum = 0
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value < minimum) minimum = value
  }
  return minimum
}

function baseText(palette: StatsPalette): Record<string, unknown> {
  return { color: palette.text, fontSize: 12, fontFamily }
}

function tooltipBox(palette: StatsPalette): Record<string, unknown> {
  return {
    confine: true,
    backgroundColor: palette.surface,
    borderColor: palette.border,
    borderWidth: 1,
    textStyle: baseText(palette),
  }
}

function valueAxis(palette: StatsPalette, minimum: number): Record<string, unknown> {
  return {
    type: 'value',
    min: minimum,
    axisLine: { show: false },
    axisTick: { show: false },
    splitLine: { lineStyle: { color: palette.border } },
    axisLabel: { color: palette.muted, fontSize: 12, fontFamily },
  }
}

function categoryAxis(palette: StatsPalette, labels: readonly string[]): Record<string, unknown> {
  return {
    type: 'category',
    data: [...labels],
    axisLine: { lineStyle: { color: palette.border } },
    axisTick: { show: false },
    // 标签过密时由 ECharts 自动抽稀，避免周/月切换后文字重叠。
    axisLabel: { color: palette.muted, fontSize: 12, fontFamily, interval: 'auto', hideOverlap: true },
  }
}

/** 折线图 option：null 断线、面积淡填充、y 轴含 0 基线并可见负值。 */
export function buildLineOption(input: StatsLineInput): EChartsCoreOption {
  const { points, palette, formatValue, color } = input
  const lineColor = color ?? palette.accent
  const values = points.map((point) => (point.value !== null && Number.isFinite(point.value) ? point.value : null))
  return {
    backgroundColor: 'transparent',
    textStyle: baseText(palette),
    animationDuration: 300,
    grid: { left: 8, right: 14, top: 14, bottom: 4, containLabel: true },
    tooltip: {
      ...tooltipBox(palette),
      trigger: 'axis',
      formatter: (params: unknown): string => {
        const items = tooltipItems(params)
        const first = items[0]
        if (first === undefined) return ''
        const label = tooltipLabel(first)
        const value = tooltipValue(first)
        const text = value === null ? '—' : formatWith(formatValue, value)
        return `${label}${label === '' ? '' : '<br/>'}${text}`
      },
    },
    xAxis: { ...categoryAxis(palette, points.map((point) => point.label)), boundaryGap: false },
    yAxis: valueAxis(palette, axisMinimum(values)),
    series: [
      {
        name: '数值',
        type: 'line',
        data: values,
        connectNulls: false,
        showSymbol: true,
        showAllSymbol: true,
        symbol: 'circle',
        symbolSize: points.length <= 60 ? 5 : 3,
        lineStyle: { color: lineColor, width: 2 },
        itemStyle: { color: lineColor },
        areaStyle: { color: lineColor, opacity: 0.12 },
        emphasis: { focus: 'series' },
      },
    ],
  }
}

/** 分组柱 option：每个 series 一组柱，空值跳过，图例与 tooltip 使用统一格式化。 */
export function buildBarOption(input: StatsBarInput): EChartsCoreOption {
  const { groups, series, palette, formatValue } = input
  const colors = series.map((item, index) => item.color ?? seriesColor(palette, index))
  const values = series.flatMap((item) => item.values)
  return {
    backgroundColor: 'transparent',
    textStyle: baseText(palette),
    color: colors,
    animationDuration: 300,
    grid: { left: 8, right: 14, top: 30, bottom: 4, containLabel: true },
    legend: {
      show: series.length > 0,
      top: 0,
      left: 0,
      itemWidth: 10,
      itemHeight: 8,
      textStyle: baseText(palette),
      data: series.map((item) => item.label),
    },
    tooltip: {
      ...tooltipBox(palette),
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      formatter: (params: unknown): string => {
        const items = tooltipItems(params)
        const first = items[0]
        if (first === undefined) return ''
        const heading = tooltipLabel(first)
        const rows = items.map((item) => {
          const name = typeof item.seriesName === 'string' ? `${item.seriesName}：` : ''
          const value = tooltipValue(item)
          return `${tooltipMarker(item)}${name}${value === null ? '—' : formatWith(formatValue, value)}`
        })
        return heading === '' ? rows.join('<br/>') : `${heading}<br/>${rows.join('<br/>')}`
      },
    },
    xAxis: categoryAxis(palette, groups.map((group) => group.label)),
    yAxis: valueAxis(palette, axisMinimum(values)),
    series: series.map((item, index) => ({
      name: item.label,
      type: 'bar',
      // 按下标对齐 groups；缺失或非有限值用 null，ECharts 不画这根柱。
      data: groups.map((_group, groupIndex) => {
        const value = item.values[groupIndex]
        return typeof value === 'number' && Number.isFinite(value) ? value : null
      }),
      barMaxWidth: 26,
      itemStyle: { color: colors[index] ?? palette.accent, borderRadius: [2, 2, 0, 0] },
      emphasis: { focus: 'series' },
    })),
  }
}

/** 饼图 option：data 每项带原始 key，图例显示名称、数值与占比，点击由组件接线。 */
export function buildPieOption(input: StatsPieInput): EChartsCoreOption {
  const { slices, palette, formatValue, selectedKey } = input
  const total = slices.reduce((sum, slice) => sum + (Number.isFinite(slice.value) ? slice.value : 0), 0)
  const colors = slices.map((slice, index) => slice.color ?? seriesColor(palette, index))
  const legendLabels = [...new Set(slices.map((slice) => slice.label))]
  const valueByLabel = new Map<string, number>()
  for (const slice of slices) {
    valueByLabel.set(slice.label, (valueByLabel.get(slice.label) ?? 0) + (Number.isFinite(slice.value) ? slice.value : 0))
  }
  return {
    backgroundColor: 'transparent',
    textStyle: baseText(palette),
    color: colors,
    animationDuration: 300,
    tooltip: {
      ...tooltipBox(palette),
      trigger: 'item',
      formatter: (params: unknown): string => {
        const item = tooltipItems(params)[0]
        if (item === undefined) return ''
        const key = tooltipKey(item)
        const slice = key === null ? undefined : slices.find((entry) => entry.key === key)
        const value = slice?.value ?? tooltipValue(item) ?? 0
        const label = slice?.label ?? tooltipLabel(item)
        return `${tooltipMarker(item)}${label}：${formatWith(formatValue, value)}（${percentText(value, total)}）`
      },
    },
    legend: {
      show: slices.length > 0,
      orient: 'vertical',
      right: 0,
      top: 'middle',
      itemWidth: 10,
      itemHeight: 10,
      itemGap: 6,
      textStyle: baseText(palette),
      data: legendLabels,
      formatter: (name: string): string => {
        const value = valueByLabel.get(name) ?? 0
        return `${name} ${formatWith(formatValue, value)}（${percentText(value, total)}）`
      },
    },
    series: [
      {
        name: '状态占比',
        type: 'pie',
        center: ['36%', '50%'],
        radius: ['42%', '70%'],
        avoidLabelOverlap: true,
        selectedMode: 'single',
        itemStyle: { borderColor: palette.surface, borderWidth: 2, borderRadius: 2 },
        label: { show: false },
        labelLine: { show: false },
        emphasis: { scale: true, scaleSize: 4 },
        data: slices.map((slice, index) => ({
          key: slice.key,
          name: slice.label,
          value: slice.value,
          itemStyle: { color: colors[index] ?? palette.accent },
          selected: selectedKey !== undefined && selectedKey === slice.key,
        })),
      },
    ],
  }
}

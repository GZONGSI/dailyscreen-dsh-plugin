/**
 * 业务统计图表的 React 封装：按需注册 ECharts 折线/分组柱/饼图，容器自适应宽度。
 *
 * 只在浏览器且拿到真实容器后初始化图表；无数据时不初始化，只显示「暂无数据」。
 * 这里必须用 `import * as React from 'react'` 与 `React.createElement`（宿主模块表
 * 只保证 'react'，没有 'react/jsx-runtime'）。
 * @module client/stats-charts
 */

import * as React from 'react'

import * as echarts from 'echarts/core'
import type { EChartsCoreOption, EChartsType } from 'echarts/core'
import {
  BarChart as BarChartInstaller,
  LineChart as LineChartInstaller,
  PieChart as PieChartInstaller,
} from 'echarts/charts'
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'

import {
  buildBarOption,
  buildLineOption,
  buildPieOption,
  resolveStatsPalette,
  type StatsBarGroup,
  type StatsBarSeries,
  type StatsFormatValue,
  type StatsLinePoint,
  type StatsPalette,
  type StatsPieSlice,
} from './stats-options.ts'
import { color, textSize } from './theme.ts'
import { useThemeVersion } from './theme-watch.ts'

// 只注册用到的图表/组件，避免把整个 ECharts 打进客户端包。
echarts.use([
  LineChartInstaller,
  BarChartInstaller,
  PieChartInstaller,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  CanvasRenderer,
])

const DEFAULT_HEIGHT = 220

export interface LineChartProps {
  points: StatsLinePoint[]
  height?: number
  /** 折线颜色；缺省用主题强调色。 */
  color?: string
  ariaLabel?: string
  formatValue?: StatsFormatValue
  /** 点击某个点时回传它在 points 里的下标（折线只有一个系列）。 */
  onSelectIndex?: (index: number) => void
  palette?: StatsPalette
}

export interface BarChartProps {
  groups: StatsBarGroup[]
  series: StatsBarSeries[]
  height?: number
  ariaLabel?: string
  formatValue?: StatsFormatValue
  /** 点击某组柱子时回传分组下标与被点中的系列下标。 */
  onSelectIndex?: (index: number, seriesIndex?: number) => void
  palette?: StatsPalette
}

export interface PieChartProps {
  slices: StatsPieSlice[]
  height?: number
  ariaLabel?: string
  formatValue?: StatsFormatValue
  selectedKey?: string
  /** 点击扇区时回传该切片的原始 key。 */
  onSelect?: (key: string) => void
  palette?: StatsPalette
}

const emptyStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: '100%',
  boxSizing: 'border-box',
  border: `1px dashed ${color.border}`,
  borderRadius: 8,
  color: color.muted,
  fontSize: textSize.caption,
  background: 'transparent',
}

function chartHeight(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return DEFAULT_HEIGHT
  return value
}

function hasLineData(points: readonly StatsLinePoint[]): boolean {
  return points.some((point) => point.value !== null && Number.isFinite(point.value))
}

function hasBarData(groups: readonly StatsBarGroup[], series: readonly StatsBarSeries[]): boolean {
  if (groups.length === 0 || series.length === 0) return false
  return series.some((item) => item.values.some((value) => value !== null && Number.isFinite(value)))
}

function hasPieData(slices: readonly StatsPieSlice[]): boolean {
  const total = slices.reduce((sum, slice) => sum + (Number.isFinite(slice.value) ? slice.value : 0), 0)
  return total > 0
}

interface TooltipData {
  data?: unknown
  dataIndex?: unknown
  seriesIndex?: unknown
}

/**
 * 图表生命周期：数据就绪后 init、option 变化时 setOption、容器尺寸变化时 resize。
 *
 * 假 React 渲染（`workbench-render.test.ts`）里 ref 永远是 null，所以必须先用
 * `if (!element) return` 兜底；window / ResizeObserver / document 都做存在性判断。
 */
function useChart(
  option: EChartsCoreOption | null,
  height: number,
  hasData: boolean,
  onSelectKey?: (key: string) => void,
  onSelectIndex?: (index: number, seriesIndex?: number) => void,
): React.MutableRefObject<HTMLDivElement | null> {
  const container = React.useRef<HTMLDivElement | null>(null)
  const chart = React.useRef<EChartsType | null>(null)
  const selectKey = React.useRef<((key: string) => void) | undefined>(onSelectKey)
  const selectIndex = React.useRef<
    ((index: number, seriesIndex?: number) => void) | undefined
  >(onSelectIndex)
  selectKey.current = onSelectKey
  selectIndex.current = onSelectIndex

  React.useEffect(() => {
    if (!hasData) return
    const element = container.current
    if (!element) return
    if (typeof echarts.init !== 'function') return
    const instance = echarts.init(element)
    chart.current = instance

    instance.on('click', (params: unknown): void => {
      const payload = params as TooltipData | null
      const data = payload?.data
      if (typeof data === 'object' && data !== null) {
        const key = (data as { key?: unknown }).key
        if (typeof key === 'string') {
          selectKey.current?.(key)
          return
        }
      }
      if (typeof payload?.dataIndex === 'number') {
        selectIndex.current?.(
          payload.dataIndex,
          typeof payload.seriesIndex === 'number' ? payload.seriesIndex : undefined,
        )
      }
    })

    let observer: ResizeObserver | null = null
    const resize = (): void => {
      if (chart.current === instance) instance.resize()
    }
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(resize)
      observer.observe(element)
    } else if (typeof window !== 'undefined') {
      window.addEventListener('resize', resize)
    }

    return () => {
      observer?.disconnect()
      if (typeof window !== 'undefined') window.removeEventListener('resize', resize)
      instance.dispose()
      chart.current = null
    }
  }, [hasData])

  React.useEffect(() => {
    const instance = chart.current
    if (instance === null || option === null) return
    instance.setOption(option, { notMerge: true })
  }, [option])

  React.useEffect(() => {
    chart.current?.resize()
  }, [height])

  return container
}

function Placeholder(props: { height: number; ariaLabel: string }): React.ReactElement {
  return (
    <div role="status" aria-label={`${props.ariaLabel}：暂无数据`} style={{ ...emptyStyle, height: props.height }}>
      暂无数据
    </div>
  )
}

function ChartSurface(props: {
  container: React.MutableRefObject<HTMLDivElement | null>
  height: number
  ariaLabel: string
  kind: 'line' | 'bar' | 'pie'
}): React.ReactElement {
  return (
    <div role="img" aria-label={props.ariaLabel} style={{ position: 'relative', width: '100%', height: props.height }}>
      <div
        ref={props.container}
        data-ds-stats-chart={props.kind}
        style={{ width: '100%', height: '100%' }}
      />
    </div>
  )
}

/** 期末走势折线图；null 断线，负值与 0 基线都可见。 */
export function LineChart(props: LineChartProps): React.ReactElement {
  const { points, height, color: lineColor, ariaLabel = '业务统计折线图', formatValue, onSelectIndex, palette } = props
  const chartSize = chartHeight(height)
  const ready = hasLineData(points)
  // 主题变了要重建选项，ECharts 才会用新的颜色重画。
  const themeVersion = useThemeVersion()
  const option = React.useMemo(
    () => (ready
      ? buildLineOption({
        points,
        palette: palette ?? resolveStatsPalette(),
        ...(formatValue === undefined ? {} : { formatValue }),
        ...(lineColor === undefined ? {} : { color: lineColor }),
      })
      : null),
    [ready, points, palette, formatValue, lineColor, themeVersion],
  )
  const container = useChart(option, chartSize, ready, undefined, onSelectIndex)
  if (!ready) return <Placeholder height={chartSize} ariaLabel={ariaLabel} />
  return <ChartSurface container={container} height={chartSize} ariaLabel={ariaLabel} kind="line" />
}

/** 各期动作量分组柱状图；空值跳过，x 轴标签过密时自动抽稀。 */
export function BarChart(props: BarChartProps): React.ReactElement {
  const { groups, series, height, ariaLabel = '业务统计分组柱状图', formatValue, onSelectIndex, palette } = props
  const chartSize = chartHeight(height)
  const ready = hasBarData(groups, series)
  const themeVersion = useThemeVersion()
  const option = React.useMemo(
    () => (ready
      ? buildBarOption({
        groups,
        series,
        palette: palette ?? resolveStatsPalette(),
        ...(formatValue === undefined ? {} : { formatValue }),
      })
      : null),
    [ready, groups, series, palette, formatValue, themeVersion],
  )
  const container = useChart(option, chartSize, ready, undefined, onSelectIndex)
  if (!ready) return <Placeholder height={chartSize} ariaLabel={ariaLabel} />
  return <ChartSurface container={container} height={chartSize} ariaLabel={ariaLabel} kind="bar" />
}

/** 单一时点的状态占比饼图；图例带数值与占比，点击扇区回传原始 key。 */
export function PieChart(props: PieChartProps): React.ReactElement {
  const {
    slices,
    height,
    ariaLabel = '业务统计占比饼图',
    formatValue,
    selectedKey,
    onSelect,
    palette,
  } = props
  const chartSize = chartHeight(height)
  const ready = hasPieData(slices)
  const themeVersion = useThemeVersion()
  const option = React.useMemo(
    () => (ready
      ? buildPieOption({
        slices,
        palette: palette ?? resolveStatsPalette(),
        ...(formatValue === undefined ? {} : { formatValue }),
        ...(selectedKey === undefined ? {} : { selectedKey }),
      })
      : null),
    [ready, slices, palette, formatValue, selectedKey, themeVersion],
  )
  const container = useChart(option, chartSize, ready, onSelect)
  if (!ready) return <Placeholder height={chartSize} ariaLabel={ariaLabel} />
  return <ChartSurface container={container} height={chartSize} ariaLabel={ariaLabel} kind="pie" />
}
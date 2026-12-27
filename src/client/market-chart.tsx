/**
 * 个股行情图：日 / 周 / 月切换、缩放、拖动与自动补充历史行情。
 *
 * 图表只消费 `/market/series` 的规范前复权序列；缺失值不补零，视口在打开笔记、
 * 切换观察组或单股更新后保留（同一证券的周期与逻辑区间保存在当前工作台）。
 * @module client/market-chart
 */

import { DetailIcon } from './icons.tsx'
import * as React from 'react'
import { BannerContext } from './feedback-banner.tsx'
import type {
  IChartApi,
  ISeriesApi,
  MouseEventParams,
  Time,
} from 'lightweight-charts'

import type { MarketBar, MarketPeriod, MarketSeriesView, ObservationGroup } from '../contracts/api.ts'
import * as api from './api.ts'
import { createChartPaletteCache, type ChartPalette, type ChartPaletteCache } from './chart-palette.ts'
import { ChartPages, PAGE } from './chart-pages.ts'
import { bollinger, macd } from './chart-indicators.ts'
import { chartJoins } from './chart-joins.ts'
import { ChartJoinLane } from './chart-join-lane.tsx'
import { MA_PERIODS, useChartSettings, type AveragePeriod } from './chart-settings.tsx'
import { recoverCommand, rejected } from './commands.ts'
import { messageOf } from './error.ts'
import { defaultChartRange, resolveWindow, zoomChartRange } from './market-window.ts'
import { movingAverage } from './moving-average.ts'
import { badge, button, color, fontFamily, note, row, stack, textSize } from './theme.ts'
import { watchTheme } from './theme-watch.ts'

const PERIOD_LABELS: Record<MarketPeriod, string> = { day: '日线', week: '周线', month: '月线' }
const PERIODS: MarketPeriod[] = ['day', 'week', 'month']
// undefined 用于不参与预取的独立图表，null 表示宿主页签已隐藏。
export const ChartScope = React.createContext<ChartPages | null | undefined>(undefined)
const MA_COLORS = { 10: 'gold', 20: 'rule-line', 60: 'subject-bar' } as const
const NO_GROUPS: readonly ObservationGroup[] = []

/** 时间轴刻度：年、月、日按刻度类型分别格式化，日刻度带月份，避免只出现「13日」。 */
function tickMark(time: Time, type: number): string {
  const parts = typeof time === 'string'
    ? { year: Number(time.slice(0, 4)), month: Number(time.slice(5, 7)), day: Number(time.slice(8, 10)) }
    : typeof time === 'number'
      ? (() => {
          const date = new Date(time * 1000)
          return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() }
        })()
      : { year: time.year, month: time.month, day: time.day }
  if (type === 0) return `${parts.year}年` // TickMarkType.Year
  if (type === 1) return `${parts.month}月` // TickMarkType.Month
  return `${parts.month}月${parts.day}日`
}

interface ViewState {
  /** 日期范围不含右侧空位，另存相对最后一根的逻辑位置以保持柱宽。 */
  endOffsets?: { from: number; to: number }
  period: MarketPeriod
  range: { from: string; to: string }
  /** 保存时窗口右端是否就是当时最后一根：是的话数据变长后要跟到最新一根。 */
  anchoredEnd: boolean
}

/** 同一证券的图表视口缓存：组件卸载后仍能回到原来的周期与区间。 */
export const ChartViews = React.createContext(new Map<string, ViewState>())

/** 点选时抢先读首屏；相邻预读只在前台操作结束后启动。 */
export function useChartPreview() {
  const pages = React.useContext(ChartScope)
  const views = React.useContext(ChartViews)
  const { settings, surface, coreSupportsChartSettings } = useChartSettings()
  const adjust = coreSupportsChartSettings ? settings.adjustment : 'qfq'
  const read = React.useCallback((id: string) =>
    pages!.get(id, views.get(`${surface}:detail:${id}`)?.period ?? 'day', adjust), [pages, views, surface, adjust])
  const start = React.useCallback((id: string) => {
    if (!pages) return
    pages.cancel()
    void read(id).catch(() => undefined)
  }, [pages, read])
  const warm = React.useCallback((ids: readonly string[]) => {
    if (!pages?.prefetch) return
    if (ids.length === 0 || document.visibilityState !== 'visible') pages.cancel()
    else void pages.warm(ids, read)
  }, [pages, read])
  return { start, warm, pages }
}

function useNearbyCharts(ids: readonly string[] | undefined, container: React.RefObject<HTMLDivElement | null>) {
  const { warm, pages } = useChartPreview()
  const first = ids?.[0]
  const second = ids?.[1]
  React.useEffect(() => {
    const element = container.current
    if (!pages?.prefetch || !first || !element) return
    let timer: ReturnType<typeof setTimeout>
    let visible = false
    const schedule = () => {
      clearTimeout(timer)
      pages.cancel()
      if (visible && document.visibilityState === 'visible') {
        timer = setTimeout(() => warm(second ? [first, second] : [first]), 120)
      }
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting === true
      schedule()
    })
    observer.observe(element)
    document.addEventListener('visibilitychange', schedule)
    return () => {
      clearTimeout(timer)
      observer.disconnect()
      document.removeEventListener('visibilitychange', schedule)
      pages.cancel()
    }
  }, [pages, first, second, warm, container])
}

interface MarketChartProps {
  signalDate?: string
  securityId: string
  name?: string
  code?: string
  onUpdated?: () => void | Promise<void>
  configurable?: boolean
  nearby?: readonly string[]
  observationGroups?: readonly ObservationGroup[]
}

/** 成交量与 MACD 用同一组涨跌色，靠透明度压到背景里。 */
function withAlpha(color: string, alpha: number): string {
  const text = color.trim()
  const hex = /^#([0-9a-f]{6})$/i.exec(text)
  if (hex !== null) {
    const value = Number.parseInt(hex[1] ?? '', 16)
    return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`
  }
  const match = /^rgba?\(([^)]+)\)$/.exec(text)
  if (match === null) return text
  const [red, green, blue] = (match[1] ?? '').split(/[,\s/]+/).filter(Boolean).map(Number)
  if (red === undefined || green === undefined || blue === undefined) return text
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`
}

/** 等待一轮后台更新结束后再读取序列；返回实际终态。 */
async function waitForRun(runId: string, alive: React.MutableRefObject<boolean>): Promise<string> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (!alive.current) return 'running'
    try {
      const update = await api.fetchMarketUpdate(runId)
      const status = update.run?.status
      if (update.run?.runId === runId && status !== undefined && status !== 'running' && status !== 'queued') return status
    } catch {
      // 读取失败不结束等待；下一次轮询继续核对。
    }
    await new Promise((resolve) => setTimeout(resolve, 1500))
  }
  return 'running'
}

export function MarketChart({ securityId, name, code, onUpdated, configurable = false, signalDate,
  nearby, observationGroups = NO_GROUPS }: MarketChartProps): React.ReactElement {
  const pages = React.useContext(ChartScope)
  const sharedViews = React.useContext(ChartViews)
  // 历史判定从日线开始查看，不覆盖普通详情的周期与视口。
  const views = React.useMemo(() => signalDate ? new Map<string, ViewState>() : sharedViews, [signalDate, sharedViews])
  const container = React.useRef<HTMLDivElement>(null)
  const chartRef = React.useRef<IChartApi | null>(null)
  // 配色按图表实例缓存：初始化和主题变化时解析，普通切股重绘复用。
  const paletteRef = React.useRef<ChartPaletteCache | null>(null)
  // 列表/隐藏页中保留实例时，主题变化只记标记，等容器恢复可见时一次性同步。
  const pendingTheme = React.useRef(false)
  const paletteCache = paletteRef.current ?? (paletteRef.current = createChartPaletteCache())
  const candleRef = React.useRef<ISeriesApi<'Candlestick'> | null>(null)
  const volumeRef = React.useRef<ISeriesApi<'Histogram'> | null>(null)
  const lowerLines = React.useRef<ISeriesApi<'Line'>[]>([])
  const refreshMarker = React.useRef<((color: string) => void) | null>(null)
  const lowerMode = React.useRef<string | null>(null)
  const bollLines = React.useRef<ISeriesApi<'Line'>[]>([])
  const library = React.useRef<typeof import('lightweight-charts') | null>(null)
  const [chartForJoins, setChartForJoins] = React.useState<IChartApi | null>(null)
  const averageLines = React.useRef(new Map<AveragePeriod, ISeriesApi<'Line'>>())
  const averagePoints = React.useRef(new Map<AveragePeriod, ReturnType<typeof movingAverage>>())
  const { settings, save, surface, coreSupportsChartSettings, setCoreSupportsChartSettings } = useChartSettings()
  const [localAverages, setLocalAverages] = React.useState<AveragePeriod[]>([])
  const averages = configurable ? settings.averages : localAverages
  const main = configurable ? settings.main : 'ma'
  const lower = configurable ? settings.lower : 'volume'
  const hollow = configurable && settings.hollow
  const adjustment = configurable && coreSupportsChartSettings ? settings.adjustment : 'qfq'
  const viewKey = `${surface}:${configurable ? 'detail' : 'monitoring'}:${securityId}`
  const display = React.useRef({ averages, main, lower, hollow, adjustment })
  display.current = { averages, main, lower, hollow, adjustment }
  const viewRef = React.useRef(viewKey)
  const saved = views.get(viewKey)
  const [period, setPeriod] = React.useState<MarketPeriod>(saved?.period ?? 'day')
  const [series, setSeries] = React.useState<MarketSeriesView | null>(null)
  const [bars, setBars] = React.useState<MarketBar[]>([])
  const joins = React.useMemo(() => configurable && settings.showJoins && coreSupportsChartSettings
    ? chartJoins(observationGroups, bars, series) : new Map(),
  [configurable, settings.showJoins, coreSupportsChartSettings, observationGroups, bars, series])
  const [loading, setLoading] = React.useState(false)
  const [loadingEarlier, setLoadingEarlier] = React.useState(false)
  const [earlierError, setEarlierError] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const notify = React.useContext(BannerContext)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [hover, setHover] = React.useState<MarketBar | null>(null)
  const [updating, setUpdating] = React.useState(false)
  const [pendingRequest, setPendingRequest] = React.useState<string | null>(null)
  const [lastVisible, setLastVisible] = React.useState<string | null>(null)
  /** 图表还没排版时，保留原本要恢复的窗口。 */
  const pendingRange = React.useRef<{ saved: ViewState | null } | null>(null)
  // 绘制后让读数行重新取一次均线/指标值；计数本身不参与渲染。
  const [, setReadoutTick] = React.useState(0)
  const refreshReadout = React.useCallback(() => setReadoutTick((count) => count + 1), [])
  const alive = React.useRef(true)
  const stateRef = React.useRef({ period, bars })
  const loadEpoch = React.useRef(0)
  const updateEpoch = React.useRef(0)

  stateRef.current = { period, bars }

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const applyRange = React.useCallback((saved: ViewState | null, items: MarketBar[]) => {
    const chart = chartRef.current
    if (chart === null || items.length === 0) return
    if (!container.current?.clientWidth) {
      pendingRange.current = { saved }
      return
    }
    pendingRange.current = null
    // 记下来的窗口可能比这批数据旧：贴着末端的那种要跟到最新一根，
    // 否则最新几根落在窗口右边、看起来像「少了几根」。
    const window = resolveWindow(saved === null ? null : { from: saved.range.from, to: saved.range.to, anchoredEnd: saved.anchoredEnd }, items)
    if (window !== null) {
      if (saved?.endOffsets && window.to === items.at(-1)?.date) {
        const last = items.length - 1
        chart.timeScale().setVisibleLogicalRange({
          from: last + saved.endOffsets.from, to: last + saved.endOffsets.to,
        })
      } else {
        chart.timeScale().setVisibleRange(window)
      }
      return
    }
    const index = signalDate && stateRef.current.period === 'day' ? items.findIndex(bar => bar.date === signalDate) : -1
    const end = index < 0 ? items.length : Math.min(items.length, index + 61)
    chart.timeScale().setVisibleLogicalRange(defaultChartRange(end))
  }, [signalDate])

  const paint = React.useCallback((items: MarketBar[]) => {
    const candle = candleRef.current
    const chart = chartRef.current
    const lib = library.current
    const element = container.current
    if (candle === null || chart === null || lib === null || element === null) return
    // 普通重绘复用实例缓存；主题变化由 retheme 先刷新缓存。
    const palette = paletteCache.get(element)
    const options = display.current
    if (lowerMode.current !== options.lower) {
      for (const line of lowerLines.current) chart.removeSeries(line)
      lowerLines.current = []
      if (volumeRef.current !== null) chart.removeSeries(volumeRef.current)
      volumeRef.current = null
      lowerMode.current = options.lower
      if (options.lower !== 'none') {
        const histogram = chart.addSeries(lib.HistogramSeries, {
          priceFormat: options.lower === 'volume' ? { type: 'volume' } : { type: 'price', precision: 3, minMove: .001 },
          priceLineVisible: false, lastValueVisible: false,
        }, 1)
        volumeRef.current = histogram
        histogram.getPane().setStretchFactor(candle.getPane().getStretchFactor() / 4)
        histogram.priceScale().applyOptions({ scaleMargins: { top: 0.12, bottom: 0.07 } })
        if (options.lower === 'macd') {
          lowerLines.current = [palette.blue, palette.gold].map(color => chart.addSeries(lib.LineSeries, {
            color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false,
            priceFormat: { type: 'price', precision: 3, minMove: .001 },
          }, 1))
        }
      }
    }
    candle.applyOptions({
      upColor: options.hollow ? 'transparent' : palette.rise,
      downColor: palette.fall,
      borderUpColor: palette.rise,
      borderDownColor: palette.fall,
      wickUpColor: palette.rise,
      wickDownColor: palette.fall,
    })
    candle.setData(
      items.map((bar) => ({
        time: bar.date as Time,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
      })),
    )
    if (options.lower === 'macd') {
      const values = macd(items)
      volumeRef.current?.setData(values.histogram.map(point => ({
        ...point,
        color: point.value >= 0 ? withAlpha(palette.rise, .53) : withAlpha(palette.fall, .53),
      })))
      lowerLines.current[0]?.setData(values.dif)
      lowerLines.current[1]?.setData(values.dea)
    } else volumeRef.current?.setData(
      items.map((bar) => ({
        time: bar.date as Time,
        value: bar.volumeLots,
        color: bar.close >= bar.open ? withAlpha(palette.rise, .33) : withAlpha(palette.fall, .33),
      })),
    )
    for (const [period, line] of averageLines.current) {
      const visible = options.main === 'ma' && options.averages.includes(period)
      line.applyOptions({ visible })
      const points = visible ? movingAverage(items, period) : []
      line.setData(points)
      averagePoints.current.set(period, points)
    }
    const bands = options.main === 'boll' ? bollinger(items) : null
    const levels = bands === null ? [] : [bands.upper, bands.middle, bands.lower]
    bollLines.current.forEach((line, index) => {
      line.applyOptions({ visible: bands !== null })
      line.setData(levels[index] ?? [])
    })
    // 读数行从 averagePoints（ref）取值，绘制发生在 effect 里；
    // 不在这里补一次渲，刚开启的那条均线在读数里会一直是「—」。
    refreshReadout()
  }, [])

  React.useEffect(() => {
    const chart = chartRef.current
    const range = chart?.timeScale().getVisibleLogicalRange()
    paint(stateRef.current.bars)
    if (range) chart?.timeScale().setVisibleLogicalRange(range)
  }, [averages, main, lower, hollow, paint])

  const rememberRange = React.useCallback(() => {
    // 首次排版可能先报出一个临时范围，等恢复后再写入缓存。
    if (pendingRange.current !== null) return
    const element = container.current
    const visible = chartRef.current?.timeScale().getVisibleRange()
    const firstLoaded = stateRef.current.bars[0]?.date
    const lastLoaded = stateRef.current.bars.at(-1)?.date
    if (visible !== null && visible !== undefined && firstLoaded !== undefined && lastLoaded !== undefined &&
        element && element.clientWidth > 0) {
      const range = { from: String(visible.from), to: String(visible.to) }
      const logical = chartRef.current?.timeScale().getVisibleLogicalRange()
      const last = stateRef.current.bars.length - 1
      views.set(viewRef.current, {
        endOffsets: logical && logical.to > last
          ? { from: logical.from - last, to: logical.to - last } : undefined,
        period: stateRef.current.period,
        range,
        // 窗口右端贴着当时最后一根：数据以后变长时要跟过去，否则最新几根看不见。
        anchoredEnd: range.to >= lastLoaded,
      })
      setLastVisible(`${range.from} — ${range.to}`)
    }
  }, [views])

  // 图表库按页面懒加载：未打开个股详情时不初始化整套图表，导入页不背这份开销。
  React.useEffect(() => {
    const element = container.current
    if (element === null) return
    let disposed = false
    let chart: IChartApi | null = null
    let observer: ResizeObserver | null = null
    let onMove: ((param: MouseEventParams<Time>) => void) | null = null
    let stopTheme: (() => void) | null = null

    const setup = async (): Promise<void> => {
      const lib = await import('lightweight-charts')
      if (disposed) return
      // 主题切换与首次挂载共用布局，避免主图、成交量之间残留旧主题的分隔线。
      const layout = (colors: ChartPalette) => ({
        background: { type: lib.ColorType.Solid, color: colors.background },
        textColor: colors.text,
        fontSize: textSize.caption,
        fontFamily,
        panes: { separatorColor: colors.border, separatorHoverColor: colors.grid },
      } as const)
      const palette = paletteCache.get(element)
      chart = lib.createChart(element, {
        width: Math.max(1, element.clientWidth),
        height: Math.max(120, Math.round(element.clientHeight)),
        layout: layout(palette),
        grid: {
          vertLines: { color: palette.grid },
          horzLines: { color: palette.grid },
        },
        rightPriceScale: { borderColor: palette.border, minimumWidth: 65 },
        timeScale: {
          borderColor: palette.border,
          timeVisible: false,
          rightOffset: 8,
          barSpacing: 6,
          tickMarkFormatter: tickMark,
        },
        crosshair: { mode: 0 },
        handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
        handleScale: { axisPressedMouseMove: true, mouseWheel: true, pinch: true },
        localization: { locale: 'zh-CN' },
        autoSize: false,
      })
      const candle = chart.addSeries(lib.CandlestickSeries, {
        upColor: palette.rise,
        downColor: palette.fall,
        borderUpColor: palette.rise,
        borderDownColor: palette.fall,
        wickUpColor: palette.rise,
        wickDownColor: palette.fall,
        // 最后价由下方读数行承担，避免额外标签盖住价格刻度。
        lastValueVisible: false,
      })
      library.current = lib
      chartRef.current = chart
      candleRef.current = candle
      bollLines.current = [palette.blue, palette.gold, palette.blue].map(color => chart!.addSeries(lib.LineSeries, {
        color, lineWidth: 1, visible: false, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false,
      }))
      for (const window of MA_PERIODS) {
        averageLines.current.set(window, chart.addSeries(lib.LineSeries, {
          color: palette[MA_COLORS[window]],
          lineWidth: 1,
          visible: false,
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
        }))
      }

      onMove = (param: MouseEventParams<Time>): void => {
        if (!param.point || param.time === undefined) {
          setHover(null)
          return
        }
        const index = stateRef.current.bars.findIndex((bar) => bar.date === String(param.time))
        setHover(index >= 0 ? stateRef.current.bars[index] ?? null : null)
      }
      chart.subscribeCrosshairMove(onMove)

      chart.timeScale().subscribeVisibleLogicalRangeChange(rememberRange)

      const repaintTheme = (): void => {
        if (chart === null) return
        const next = paletteCache.refresh(element)
        for (const [period, line] of averageLines.current) line.applyOptions({ color: next[MA_COLORS[period]] })
        bollLines.current.forEach((line, i) => line.applyOptions({ color: i === 1 ? next.gold : next.blue }))
        lowerLines.current.forEach((line, i) => line.applyOptions({ color: i === 1 ? next.gold : next.blue }))
        refreshMarker.current?.(next.gold)
        chart.applyOptions({
          layout: layout(next),
          grid: { vertLines: { color: next.grid }, horzLines: { color: next.grid } },
          rightPriceScale: { borderColor: next.border },
          timeScale: { borderColor: next.border },
        })
        paint(stateRef.current.bars)
      }
      const isShown = (): boolean => element.clientWidth > 0 && element.clientHeight > 0
      observer = new ResizeObserver(() => {
        if (element.clientWidth === 0 || chart === null) return
        // 隐藏期间主题变化不解析/不绘制，恢复可见时再刷新一次并补回视口说明。
        if (pendingTheme.current) {
          pendingTheme.current = false
          repaintTheme()
        }
        const box = element.clientWidth
        // 容器高度由页面决定（候选卡占满剩余高度时由弹性布局撑开）；
        // 图表库按像素高度绘制，宽度和高度都要跟着容器走。
        const height = Math.max(120, Math.round(element.clientHeight))
        const pending = pendingRange.current
        const cached = views.get(viewRef.current)
        // 图表会在同一次绘制中先调整尺寸，再应用已经排队的范围。
        if (pending !== null) {
          applyRange(pending.saved, stateRef.current.bars)
        } else if (cached?.period === stateRef.current.period) {
          applyRange(cached, stateRef.current.bars)
        }
        chart.resize(box, height, true)
        rememberRange()
      })
      observer.observe(element)
      const cached = views.get(viewRef.current)
      paint(stateRef.current.bars)
      applyRange(cached?.period === stateRef.current.period ? cached : null, stateRef.current.bars)
      setChartForJoins(chart)

      // 主题切换只重设颜色并重绘，不重建图表：周期、可见区间与缩放都保留。
      stopTheme = watchTheme(() => {
        if (disposed || chart === null || candle === null) return
        // 列表/隐藏页中不解析颜色也不重绘，等恢复可见由 ResizeObserver 同步。
        if (!isShown()) {
          pendingTheme.current = true
          return
        }
        const range = chart.timeScale().getVisibleLogicalRange()
        repaintTheme()
        if (range !== null && range !== undefined) chart.timeScale().setVisibleLogicalRange(range)
      })
    }

    void setup().catch((cause) => {
      if (!disposed) setError(messageOf(cause))
    })
    return () => {
      disposed = true
      stopTheme?.()
      observer?.disconnect()
      if (chart !== null) {
        if (onMove !== null) chart.unsubscribeCrosshairMove(onMove)
        chart.remove()
      }
      chartRef.current = null
      paletteCache.clear()
      pendingTheme.current = false
      pendingRange.current = null
      candleRef.current = null
      volumeRef.current = null
      lowerMode.current = null
      lowerLines.current = []
      bollLines.current = []
      library.current = null
      averageLines.current.clear()
      averagePoints.current.clear()
    }
    // 主题跟随宿主：颜色在挂载时读一次，之后由 watchTheme 重设，不重建图表以免丢视口。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyRange, paint, views, rememberRange])

  const load = React.useCallback(
    async (nextPeriod: MarketPeriod) => {
      const requested = display.current.adjustment
      const epoch = ++loadEpoch.current
      pages?.cancel()
      pendingRange.current = null
      stateRef.current = { period: nextPeriod, bars: [] }
      chartRef.current?.clearCrosshairPosition()
      setSeries(null)
      setBars([])
      setHover(null)
      setLastVisible(null)
      setLoading(true)
      setLoadingEarlier(false)
      setEarlierError(null)
      setError(null)
      const cached = views.get(viewKey)
      const savedView = cached?.period === nextPeriod ? cached : null
      try {
        const latest = pages?.take(securityId, nextPeriod, requested) ?? await (pages?.get(securityId, nextPeriod, requested) ??
          api.fetchMarketSeries(securityId, nextPeriod, PAGE, undefined, requested))
        if (!alive.current || epoch !== loadEpoch.current) return false
        if (latest.securityId !== securityId || latest.period !== nextPeriod) {
          throw new Error('行情与当前证券或周期不一致，请重新读取。')
        }
        if (configurable) setCoreSupportsChartSettings(latest.chartSettingsSupported !== false)
        const effective = latest.chartSettingsSupported === false ? 'qfq' : requested
        if (latest.adjust !== effective) throw new Error('读回的复权方式与所选方式不一致。')
        let view = latest
        let items = latest.bars
        const from = savedView?.range.from ?? (nextPeriod === 'day' ? signalDate : undefined)
        while (alive.current && epoch === loadEpoch.current && from && items.length > 0 &&
               view.earlierAvailable && view.nextBefore && items[0]!.date > from) {
          const older = await api.fetchMarketSeries(securityId, nextPeriod, PAGE, view.nextBefore, effective)
          if (!alive.current || epoch !== loadEpoch.current) return false
          if (older.securityId !== securityId || older.period !== nextPeriod ||
              older.adjust !== effective || older.seriesVersion !== latest.seriesVersion) {
            pages?.invalidate(securityId)
            throw new Error('行情刚有更新，请重新读取图表。')
          }
          if (older.bars.length === 0) break
          items = [...older.bars, ...items]
          view = older
        }
        if (!alive.current || epoch !== loadEpoch.current || requested !== display.current.adjustment) return false
        stateRef.current = { period: nextPeriod, bars: items }
        setSeries({ ...latest, bars: items, nextBefore: view.nextBefore, earlierAvailable: view.earlierAvailable, previousBarDate: view.previousBarDate })
        setBars(items)
        paint(items)
        applyRange(savedView, items)
        return true
      } catch (cause) {
        if (alive.current && epoch === loadEpoch.current) setError(messageOf(cause))
        return false
      } finally {
        if (alive.current && epoch === loadEpoch.current) setLoading(false)
      }
    },
    [pages, views, applyRange, paint, securityId, viewKey, configurable, setCoreSupportsChartSettings, signalDate],
  )

  // 复用画布，但在浏览器呈现新标题前同步移除旧股读数和图形。
  React.useLayoutEffect(() => {
    const changed = viewRef.current !== viewKey
    ++updateEpoch.current
    setUpdating(false)
    viewRef.current = viewKey
    if (changed) {
      const next = views.get(viewKey)?.period ?? 'day'
      stateRef.current = { period: next, bars: [] }
      setPeriod(next)
      setPendingRequest(null)
      setNotice(null)
      setError(null)
    }
    setHover(null)
    if (pages !== null) void load(stateRef.current.period)
    return () => { ++loadEpoch.current }
  }, [viewKey, adjustment, pages, load])

  React.useLayoutEffect(() => pages?.onPublish(ids => {
    if (!ids || ids.has(securityId)) void load(stateRef.current.period)
  }), [pages, securityId, load])

  const changePeriod = async (next: MarketPeriod): Promise<void> => {
    if (next === period) return
    setPeriod(next)
    setHover(null)
    await load(next)
  }

  const loadEarlier = React.useCallback(async (): Promise<void> => {
    if (loading || loadingEarlier || !series?.earlierAvailable || series.securityId !== securityId ||
        series.period !== period || series.adjust !== adjustment || bars.length === 0) return
    const epoch = ++loadEpoch.current
    setLoadingEarlier(true)
    setEarlierError(null)
    try {
      const before = series?.nextBefore ?? bars[0]?.date
      if (before === undefined) return
      const view = await api.fetchMarketSeries(securityId, period, PAGE, before, adjustment)
      if (!alive.current || epoch !== loadEpoch.current || adjustment !== display.current.adjustment) return
      if (view.securityId !== securityId || view.period !== period || view.adjust !== adjustment) {
        throw new Error('历史行情与当前证券、周期或复权方式不一致。')
      }
      if (view.seriesVersion !== series.seriesVersion) {
        pages?.invalidate(securityId)
        await load(period)
        return
      }
      if (view.bars.length === 0) {
        setSeries({ ...series, earlierAvailable: false })
        return
      }
      // 等待期间用户仍可拖动或缩放。保留此刻的逻辑坐标，包括两端空白和小数位置。
      const scale = chartRef.current?.timeScale()
      const range = scale?.getVisibleLogicalRange()
      const added = view.bars.length
      const merged = [...view.bars, ...bars]
      stateRef.current = { period, bars: merged }
      setBars(merged)
      setSeries({ ...series, bars: merged, nextBefore: view.nextBefore, earlierAvailable: view.earlierAvailable, previousBarDate: view.previousBarDate })
      paint(merged)
      if (range) scale?.setVisibleLogicalRange({ from: range.from + added, to: range.to + added })
    } catch (cause) {
      if (alive.current && epoch === loadEpoch.current) setEarlierError(messageOf(cause))
    } finally {
      if (alive.current && epoch === loadEpoch.current) setLoadingEarlier(false)
    }
  }, [loading, loadingEarlier, series, adjustment, bars, securityId, period, pages, load, paint])

  React.useEffect(() => {
    if (!chartForJoins || !series?.earlierAvailable || loading || loadingEarlier || earlierError !== null) return
    const scale = chartForJoins.timeScale()
    const epoch = loadEpoch.current
    let frame = 0
    const check = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        if (epoch !== loadEpoch.current || pendingRange.current || !container.current?.clientWidth) return
        const range = scale.getVisibleLogicalRange()
        if (range && range.from <= 60) void loadEarlier()
      })
    }
    scale.subscribeVisibleLogicalRangeChange(check)
    check()
    return () => {
      cancelAnimationFrame(frame)
      scale.unsubscribeVisibleLogicalRangeChange(check)
    }
  }, [chartForJoins, series, loading, loadingEarlier, earlierError, loadEarlier])

  const zoom = (factor: number): void => {
    const chart = chartRef.current
    if (chart === null || bars.length === 0) return
    const range = chart.timeScale().getVisibleLogicalRange()
    if (range === null) return
    chart.timeScale().setVisibleLogicalRange(zoomChartRange(range, bars.length, factor))
  }

  const updateCurrent = async (retry = false): Promise<void> => {
    const token = ++updateEpoch.current
    const current = () => alive.current && token === updateEpoch.current
    setUpdating(true)
    setNotice(null)
    setError(null)
    const requestId = retry && pendingRequest !== null ? pendingRequest : crypto.randomUUID()
    try {
      const result = await recoverCommand('market.refresh', { mode: 'single', securityId }, requestId, retry)
      if (!current()) return
      setPendingRequest(null)
      if (result.status === 'queued') {
        setNotice(
          typeof result.nextStep === 'string'
            ? result.nextStep
            : '当前轮不含该证券；已排队，本轮结束后自动补取。',
        )
      }
      const runId = typeof result.runId === 'string' ? result.runId : null
      const status = runId === null ? 'unknown' : await waitForRun(runId, alive)
      pages?.invalidate(securityId)
      if (!current()) return
      const readBack = status === 'running' ? false : await load(stateRef.current.period)
      if (!current()) return
      if (status === 'cancelled' || (status === 'success' && readBack)) {
        setNotice(null)
        notify(status === 'cancelled' ? '更新已取消，已保存的行情保留。' : '单股更新完成，已读回最新行情。')
      } else {
        setNotice(
          status === 'success' ? '单股更新完成，图表读回失败，可重新打开详情。'
            : status === 'partial' ? '更新已结束但仍有未补齐项；已保存的行情保留，可在数据中心重试。'
              : status === 'failed' ? '更新失败；已保留最后可用行情，可在数据中心查看失败原因并重试。'
                : '更新仍在后台进行；可稍后点顶栏「刷新」回读，或在数据中心查看进度。',
        )
      }
      if (readBack) void onUpdated?.()
    } catch (cause) {
      if (!current()) return
      if (rejected(cause)) {
        setPendingRequest(null)
        setError(messageOf(cause))
      } else {
        setPendingRequest(requestId)
        setError('没有拿到更新的确定结果；可用原请求重试，不会重复启动采集。')
      }
    } finally {
      if (current()) setUpdating(false)
    }
  }

  const readout = (hover === null ? null : bars.find((bar) => bar.date === hover.date)) ?? bars.at(-1) ?? null
  const available = series?.available === true && bars.length > 0
  const signalBar = signalDate && period === 'day' ? bars.find(bar => bar.date === signalDate) : undefined
  React.useLayoutEffect(() => {
    if (!available || !signalBar || !chartForJoins || !library.current || !candleRef.current) return
    if (!container.current) return
    const marker = (color: string) => ({
      time: signalBar.date, position: 'aboveBar', shape: 'arrowDown', color, text: '判定日',
    } as const)
    const markers = library.current.createSeriesMarkers(candleRef.current, [marker(paletteCache.get(container.current).gold)])
    refreshMarker.current = color => markers.setMarkers([marker(color)])
    return () => {
      refreshMarker.current = null
      markers.detach()
    }
  }, [available, signalBar, chartForJoins, paletteCache])
  useNearbyCharts(available && !loading && !loadingEarlier && !updating ? nearby : undefined, container)
  // setData 在下一次动画帧才真正绘制。同尺寸 resize 不会强制重绘，先遮住旧像素。
  React.useLayoutEffect(() => {
    const element = container.current
    if (!element) return
    element.style.visibility = 'hidden'
    if (!available || !chartForJoins) return
    const frame = requestAnimationFrame(() => {
      // 两股日期完全一致时图表库不会再通知范围变化。
      rememberRange()
      element.style.visibility = 'visible'
    })
    return () => cancelAnimationFrame(frame)
  }, [available, chartForJoins, securityId, period, adjustment, rememberRange])
  const source = series?.source ?? null
  const toggleAverage = (window: AveragePeriod): void => {
    const next = averages.includes(window) ? averages.filter(item => item !== window) : [...averages, window]
    if (configurable) save({ ...settings, averages: next })
    else setLocalAverages(next)
  }

  return (
    <section className="ds-market-chart" style={{ ...stack, gap: 8 }} aria-label={`${name ?? code ?? securityId} 行情图`}>
      <div className="ds-market-toolbar">
        <div className="ds-market-period" role="group" aria-label="行情周期">
          {PERIODS.map((item) => (
            <button key={item} type="button" aria-pressed={period === item} onClick={() => void changePeriod(item)}>
              {PERIOD_LABELS[item]}
            </button>
          ))}
        </div>
        <div className="ds-market-zoom" role="group" aria-label="图表缩放">
          <button type="button" aria-label="放大图表" aria-description="放大" onClick={() => zoom(0.8)}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M5 12h14M12 5v14" /></svg>
          </button>
          <button type="button" aria-label="缩小图表" aria-description="缩小" onClick={() => zoom(1.25)}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M5 12h14" /></svg>
          </button>
        </div>
        {main === 'ma' ? <div className="ds-market-averages" role="group" aria-label="均线">
          {MA_PERIODS.map((window) => (
            <button key={window} type="button" className="ds-market-average"
              aria-pressed={averages.includes(window)} disabled={!available}
              onClick={() => toggleAverage(window)}>
              <span aria-hidden="true" className="ds-ma-swatch" style={{ background: `var(--ds-${MA_COLORS[window]})` }} />
              MA{window}
            </button>
          ))}
        </div> : main === 'boll' ? <span style={note}>BOLL（20，2）</span> : null}
        {lower === 'macd' ? <span style={note}>MACD（12，26，9）</span> : null}
        <span className="ds-market-spacer" />
        <button type="button" className="ds-market-update ds-observation-header-control ds-detail-icon" disabled={updating}
          aria-busy={updating} aria-label="更新当前证券" aria-description={updating ? '正在更新当前证券…' : '更新当前证券'}
          onClick={() => void updateCurrent()}>
          <DetailIcon name="update" />
        </button>
      </div>
      {signalDate && available && !signalBar && (
        <small>{period === 'day' ? `判定日 ${signalDate} 无日线，未标记。` : '切换到日线查看判定日标记。'}</small>
      )}
      <div className="ds-market-frame" data-ds-market-chart={available ? securityId : undefined}>
        <div ref={container} className="ds-market-chart-canvas" />
        {available && joins.size > 0 && chartForJoins !== null ? (
          <ChartJoinLane key={`${viewKey}:${period}:${adjustment}`} chart={chartForJoins} joins={joins} />
        ) : null}
        {available ? null : (
          <div style={{ ...note, display: 'grid', placeItems: 'center', height: '100%' }}>
            {loading ? '正在读取行情…' : (series?.reason ?? error ?? '行情暂未取得；导入、候选归类与笔记不受影响。')}
          </div>
        )}
      </div>
      {available && readout !== null ? (
        <div className="ds-market-readout" aria-label="行情读数" style={row}>
          <span>{readout.date}</span>
          <span>开 {readout.open.toFixed(2)}</span>
          <span>高 {readout.high.toFixed(2)}</span>
          <span>低 {readout.low.toFixed(2)}</span>
          <span>收 {readout.close.toFixed(2)}</span>
          <span style={{ color: color.subject }}>成交量 {readout.volumeLots.toFixed(0)} 手</span>
          {readout.turnoverPct === null ? null : <span style={{ color: color.rule }}>换手率 {readout.turnoverPct.toFixed(2)}%</span>}
          {main === 'ma' ? MA_PERIODS.filter((window) => averages.includes(window)).map((window) => {
            const value = averagePoints.current.get(window)?.find((point) => point.time === readout.date)?.value
            return <span key={window} className="ds-market-average-value">
              <span aria-hidden="true" className="ds-ma-swatch" style={{ background: `var(--ds-${MA_COLORS[window]})` }} />
              MA{window} {value?.toFixed(2) ?? '—'}
            </span>
          }) : null}
        </div>
      ) : null}
      {available ? (
        <div className="ds-market-caption">
          <span aria-description={source === null ? undefined : `来源标识 ${source} · 序列 v${series?.seriesVersion ?? '—'}`}>
            {series?.adjustLabel} · 数据截至 {series?.targetTradeDate}
            {series?.upToDate === false ? ' · 尚未补齐' : ''}
            {series?.firstDate === null || series?.firstDate === undefined ? '' : ` · 已保存 ${series.firstDate} 起`}
          </span>
          <span className="ds-market-spacer" />
          {lastVisible === null ? null : <span className="ds-market-visible">当前显示 {lastVisible}</span>}
          {loadingEarlier ? <span role="status">正在加载更早行情…</span> : null}
          {earlierError === null ? null : <>
            <span role="alert" style={{ color: color.error }}>{earlierError}</span>
            <button type="button" className="ds-detail-link" onClick={() => void loadEarlier()}>重试加载更早行情</button>
          </>}
        </div>
      ) : null}
      {error === null ? null : <div style={row}>
        <span role="alert" style={{ ...note, color: color.error }}>{error}</span>
        {series?.adjust === adjustment ? null : <button type="button" className="ds-detail-link" onClick={() => void load(period)}>重新读取</button>}
      </div>}
      {notice === null ? null : <span style={note} role="status">{notice}</span>}
      {pendingRequest === null ? null : (
        <button type="button" style={button(false)} disabled={updating} onClick={() => void updateCurrent(true)}>
          用原请求重试更新
        </button>
      )}
      {!available || series.earlierAvailable !== false ? null : (
        <span style={badge('idle')}>已到已保存历史起点</span>
      )}
    </section>
  )
}





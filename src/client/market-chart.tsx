/**
 * 个股行情图：日 / 周 / 月切换、缩放、拖动与「看更早」。
 *
 * 图表只消费 `/market/series` 的规范前复权序列；缺失值不补零，视口在打开笔记、
 * 切换观察组或单股更新后保留（同一证券的周期与逻辑区间缓存在模块内）。
 * @module client/market-chart
 */

import * as React from 'react'
import type {
  IChartApi,
  ISeriesApi,
  LogicalRange,
  MouseEventParams,
  Time,
} from 'lightweight-charts'

import type { MarketBar, MarketPeriod, MarketSeriesView } from '../contracts/api.ts'
import * as api from './api.ts'
import { recoverCommand, rejected } from './commands.ts'
import { messageOf } from './error.ts'
import { badge, button, color, mono, note, row, stack } from './theme.ts'

const PERIOD_LABELS: Record<MarketPeriod, string> = { day: '日线', week: '周线', month: '月线' }
const PERIODS: MarketPeriod[] = ['day', 'week', 'month']
const PAGE = 400

interface ViewState {
  period: MarketPeriod
  range: LogicalRange | null
}

/** 同一证券的图表视口缓存：组件卸载后仍能回到原来的周期与区间。 */
const VIEWS = new Map<string, ViewState>()

interface MarketChartProps {
  securityId: string
  name?: string
  code?: string
}

function chartColors(): { background: string; text: string; grid: string; border: string } {
  if (typeof window === 'undefined') {
    return { background: '#ffffff', text: '#1f2937', grid: '#eef2f7', border: '#d7dee8' }
  }
  const style = getComputedStyle(document.documentElement)
  const read = (name: string, fallback: string): string => style.getPropertyValue(name).trim() || fallback
  return {
    background: read('--ds-surface', '#ffffff'),
    text: read('--ds-ink', '#1f2937'),
    grid: read('--ds-border', '#eef2f7'),
    border: read('--ds-border-strong', '#d7dee8'),
  }
}

/** 等待一轮后台更新结束后再读取序列；返回实际终态。 */
async function waitForRun(runId: string, alive: React.MutableRefObject<boolean>): Promise<string> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (!alive.current) return 'running'
    try {
      const update = await api.fetchMarketUpdate(runId)
      const status = update.run?.status
      if (status !== undefined && status !== 'running') return status
    } catch {
      // 读取失败不结束等待；下一次轮询继续核对。
    }
    await new Promise((resolve) => setTimeout(resolve, 1500))
  }
  return 'running'
}

export function MarketChart({ securityId, name, code }: MarketChartProps): React.ReactElement {
  const container = React.useRef<HTMLDivElement>(null)
  const chartRef = React.useRef<IChartApi | null>(null)
  const candleRef = React.useRef<ISeriesApi<'Candlestick'> | null>(null)
  const volumeRef = React.useRef<ISeriesApi<'Histogram'> | null>(null)
  const saved = VIEWS.get(securityId)
  const [period, setPeriod] = React.useState<MarketPeriod>(saved?.period ?? 'day')
  const [series, setSeries] = React.useState<MarketSeriesView | null>(null)
  const [bars, setBars] = React.useState<MarketBar[]>([])
  const [loading, setLoading] = React.useState(false)
  const [loadingEarlier, setLoadingEarlier] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [hover, setHover] = React.useState<MarketBar | null>(null)
  const [updating, setUpdating] = React.useState(false)
  const [pendingRequest, setPendingRequest] = React.useState<string | null>(null)
  const [lastVisible, setLastVisible] = React.useState<string | null>(null)
  const alive = React.useRef(true)
  const stateRef = React.useRef({ period, bars })

  stateRef.current = { period, bars }

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const storeView = React.useCallback((nextPeriod: MarketPeriod, range: LogicalRange | null) => {
    VIEWS.set(securityId, { period: nextPeriod, range })
  }, [securityId])

  const applyRange = React.useCallback((range: LogicalRange | null, count: number, reset = false) => {
    const chart = chartRef.current
    if (chart === null || count === 0) return
    if (!reset && range !== null) {
      const from = Math.max(range.from, -0.5)
      const to = Math.min(range.to, count - 1)
      if (to > from) {
        chart.timeScale().setVisibleLogicalRange({ from, to })
        return
      }
    }
    const from = Math.max(0, count - 120)
    chart.timeScale().setVisibleLogicalRange({ from, to: count - 1 })
  }, [])

  const paint = React.useCallback((items: MarketBar[]) => {
    const candle = candleRef.current
    const volume = volumeRef.current
    if (candle === null || volume === null) return
    candle.setData(
      items.map((bar) => ({
        time: bar.date as Time,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
      })),
    )
    volume.setData(
      items.map((bar) => ({
        time: bar.date as Time,
        value: bar.volumeLots,
        color: bar.close >= bar.open ? '#ef444488' : '#10b98188',
      })),
    )
  }, [])

  // 图表库按页面懒加载：未打开个股详情时不初始化整套图表，导入页不背这份开销。
  React.useEffect(() => {
    const element = container.current
    if (element === null) return
    let disposed = false
    let chart: IChartApi | null = null
    let observer: ResizeObserver | null = null
    let onMove: ((param: MouseEventParams<Time>) => void) | null = null

    const setup = async (): Promise<void> => {
      const lib = await import('lightweight-charts')
      if (disposed) return
      const palette = chartColors()
      chart = lib.createChart(element, {
        width: element.clientWidth,
        height: 360,
        layout: {
          background: { type: lib.ColorType.Solid, color: palette.background },
          textColor: palette.text,
          fontSize: 12,
        },
        grid: {
          vertLines: { color: palette.grid },
          horzLines: { color: palette.grid },
        },
        rightPriceScale: { borderColor: palette.border, minimumWidth: 65 },
        timeScale: { borderColor: palette.border, timeVisible: false, rightOffset: 4, barSpacing: 6 },
        crosshair: { mode: 0 },
        handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
        handleScale: { axisPressedMouseMove: true, mouseWheel: true, pinch: true },
        localization: { locale: 'zh-CN' },
        autoSize: false,
      })
      const candle = chart.addSeries(lib.CandlestickSeries, {
        upColor: '#dc2626',
        downColor: '#059669',
        borderUpColor: '#dc2626',
        borderDownColor: '#059669',
        wickUpColor: '#dc2626',
        wickDownColor: '#059669',
      })
      const volume = chart.addSeries(lib.HistogramSeries, {
        priceFormat: { type: 'volume' as const },
        priceScaleId: '',
        color: '#94a3b8',
      })
      chart.priceScale('').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } })
      chartRef.current = chart
      candleRef.current = candle
      volumeRef.current = volume

      onMove = (param: MouseEventParams<Time>): void => {
        if (!param.point || param.time === undefined) {
          setHover(null)
          return
        }
        const index = stateRef.current.bars.findIndex((bar) => bar.date === String(param.time))
        setHover(index >= 0 ? stateRef.current.bars[index] ?? null : null)
      }
      chart.subscribeCrosshairMove(onMove)

      chart.timeScale().subscribeVisibleLogicalRangeChange(() => {
        const range = chart?.timeScale().getVisibleLogicalRange()
        if (range === null || range === undefined) return
        storeView(stateRef.current.period, range)
        const visible = chart?.timeScale().getVisibleRange()
        if (visible !== null && visible !== undefined) {
          setLastVisible(`${String(visible.from)} — ${String(visible.to)}`)
        }
      })

      observer = new ResizeObserver(() => {
        if (container.current === null || chart === null) return
        chart.applyOptions({ width: container.current.clientWidth })
        const range = VIEWS.get(securityId)?.range ?? null
        applyRange(range, stateRef.current.bars.length)
      })
      observer.observe(element)
      paint(stateRef.current.bars)
      const cached = VIEWS.get(securityId)
      const range = cached !== null && cached !== undefined && cached.period === stateRef.current.period
        ? cached.range
        : null
      applyRange(range, stateRef.current.bars.length, range === null)
    }

    void setup()
    return () => {
      disposed = true
      observer?.disconnect()
      if (chart !== null) {
        if (onMove !== null) chart.unsubscribeCrosshairMove(onMove)
        chart.remove()
      }
      chartRef.current = null
      candleRef.current = null
      volumeRef.current = null
    }
    // 主题跟随宿主；只在证券切换或首次挂载时重建，避免每次渲染丢视口。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [securityId, applyRange, storeView, paint])

  const load = React.useCallback(
    async (nextPeriod: MarketPeriod, preserveViewport = false) => {
      setLoading(true)
      setError(null)
      const chart = chartRef.current
      const visible = preserveViewport ? chart?.timeScale().getVisibleRange() ?? null : null
      const visibleFrom = visible === null ? null : String(visible.from)
      const visibleTo = visible === null ? null : String(visible.to)
      const loaded = preserveViewport ? stateRef.current.bars.length : 0
      try {
        // 单股更新后重读时至少取回已加载的根数，避免更早的历史因固定 400 根而被截掉。
        const limit = Math.min(1000, Math.max(PAGE, loaded + 50))
        const view = await api.fetchMarketSeries(securityId, nextPeriod, limit)
        if (!alive.current) return
        setSeries(view)
        setBars(view.bars)
        paint(view.bars)
        const cached = VIEWS.get(securityId)
        const cachedRange =
          cached !== null && cached !== undefined && cached.period === nextPeriod ? cached.range : null
        if (visibleFrom !== null && visibleTo !== null) {
          const from = view.bars.findIndex((bar) => bar.date >= visibleFrom)
          let to = view.bars.length - 1
          for (let index = view.bars.length - 1; index >= 0; index -= 1) {
            if (view.bars[index]!.date <= visibleTo) {
              to = index
              break
            }
          }
          if (from >= 0 && to >= from) {
            chart?.timeScale().setVisibleLogicalRange({ from, to })
            return
          }
        }
        applyRange(cachedRange, view.bars.length, cachedRange === null)
      } catch (cause) {
        if (alive.current) setError(messageOf(cause))
      } finally {
        if (alive.current) setLoading(false)
      }
    },
    [applyRange, paint, securityId],
  )

  React.useEffect(() => {
    // 切换证券时恢复该证券自己的周期；没有缓存则回到日线。
    const cached = VIEWS.get(securityId)
    const next = cached?.period ?? 'day'
    setPeriod(next)
    setBars([])
    setSeries(null)
    setHover(null)
    void load(next)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [securityId])

  const changePeriod = async (next: MarketPeriod): Promise<void> => {
    if (next === period) return
    const chart = chartRef.current
    storeView(period, chart?.timeScale().getVisibleLogicalRange() ?? null)
    setPeriod(next)
    setHover(null)
    await load(next)
  }

  const loadEarlier = async (): Promise<void> => {
    if (loadingEarlier || series === null || bars.length === 0) return
    setLoadingEarlier(true)
    setError(null)
    const chart = chartRef.current
    const range = chart?.timeScale().getVisibleLogicalRange() ?? null
    try {
      const before = series?.nextBefore ?? bars[0]?.date
      if (before === undefined) return
      const view = await api.fetchMarketSeries(securityId, period, PAGE, before)
      if (!alive.current) return
      if (view.bars.length === 0) {
        setSeries({ ...view, earlierAvailable: false })
        return
      }
      const added = view.bars.length
      const merged = [...view.bars, ...bars]
      setBars(merged)
      setSeries({ ...view, bars: merged, earlierAvailable: view.earlierAvailable })
      paint(merged)
      if (range !== null) {
        chart?.timeScale().setVisibleLogicalRange({ from: range.from + added, to: range.to + added })
      }
    } catch (cause) {
      if (alive.current) setError(messageOf(cause))
    } finally {
      if (alive.current) setLoadingEarlier(false)
    }
  }

  const zoom = (factor: number): void => {
    const chart = chartRef.current
    if (chart === null || bars.length === 0) return
    const range = chart.timeScale().getVisibleLogicalRange()
    if (range === null) return
    const width = range.to - range.from
    const next = Math.min(Math.max(width * factor, 20), bars.length * 2)
    const center = (range.from + range.to) / 2
    let from = center - next / 2
    let to = center + next / 2
    if (to > bars.length - 1) {
      to = bars.length - 1
      from = Math.max(-0.5, to - next)
    }
    chart.timeScale().setVisibleLogicalRange({ from, to })
  }

  const updateCurrent = async (retry = false): Promise<void> => {
    setUpdating(true)
    setNotice(null)
    setError(null)
    const requestId = retry && pendingRequest !== null ? pendingRequest : crypto.randomUUID()
    try {
      const result = await recoverCommand('market.refresh', { mode: 'single', securityId }, requestId, retry)
      setPendingRequest(null)
      if (result.status === 'queued') {
        setNotice(
          typeof result.nextStep === 'string'
            ? result.nextStep
            : '当前轮不含该证券；已排队，本轮结束后自动补取。',
        )
        return
      }
      const runId = typeof result.runId === 'string' ? result.runId : null
      const status = runId === null ? 'success' : await waitForRun(runId, alive)
      await load(period, true)
      if (!alive.current) return
      setNotice(
        status === 'success'
          ? '单股更新完成，已读回最新行情；仍留在当前证券与图表位置。'
          : status === 'partial'
            ? '更新已结束但仍有未补齐项；已保存的行情保留，可在数据中心重试。'
            : status === 'failed'
              ? '更新失败；已保留最后可用行情，可在数据中心查看失败原因并重试。'
              : status === 'cancelled'
                ? '更新已取消；已保存的行情保留。'
                : '更新仍在后台进行；可稍后刷新或在数据中心查看进度。',
      )
    } catch (cause) {
      if (rejected(cause)) {
        setPendingRequest(null)
        setError(messageOf(cause))
      } else {
        setPendingRequest(requestId)
        setError('没有拿到更新的确定结果；可用原请求重试，不会重复启动采集。')
      }
    } finally {
      if (alive.current) setUpdating(false)
    }
  }

  const readout = hover ?? bars[bars.length - 1] ?? null
  const available = series?.available === true && bars.length > 0
  const source = series?.source ?? null

  return (
    <section style={{ ...stack, gap: 8 }} aria-label={`${name ?? code ?? securityId} 行情图`}>
      <div style={row}>
        {PERIODS.map((item) => (
          <button
            key={item}
            type="button"
            style={button(false)}
            aria-pressed={period === item}
            onClick={() => void changePeriod(item)}
          >
            {PERIOD_LABELS[item]}
          </button>
        ))}
        <button type="button" style={button(false)} aria-label="放大图表" onClick={() => zoom(0.8)}>＋</button>
        <button type="button" style={button(false)} aria-label="缩小图表" onClick={() => zoom(1.25)}>－</button>
        <span style={{ flex: 1 }} />
        {series === null ? null : (
          <span style={note}>
            {series.adjustLabel} · 来源 {source ?? '未知'} · 目标 {series.targetTradeDate}
            {series.upToDate === false ? ' · 尚未补齐' : ''}
          </span>
        )}
        <button type="button" style={button(false)} disabled={updating} onClick={() => void updateCurrent()}>
          {updating ? '正在更新…' : '更新当前证券'}
        </button>
      </div>
      <div
        ref={container}
        data-ds-market-chart={securityId}
        style={{ width: '100%', height: 360, border: `1px solid ${color.border}`, borderRadius: 10, overflow: 'hidden' }}
      />
      {available ? null : (
        <div style={{ padding: 18, textAlign: 'center', border: `1px dashed ${color.borderStrong}`, borderRadius: 10 }}>
          <div style={{ color: color.muted, fontSize: 13 }}>
            {loading ? '正在读取行情…' : (series?.reason ?? error ?? '行情暂未取得；导入、候选归类与笔记不受影响。')}
          </div>
        </div>
      )}
      {available && readout !== null ? (
        <div style={{ ...row, ...mono, fontSize: 12 }}>
          <span>{readout.date}</span>
          <span>开 {readout.open.toFixed(2)}</span>
          <span>高 {readout.high.toFixed(2)}</span>
          <span>低 {readout.low.toFixed(2)}</span>
          <span>收 {readout.close.toFixed(2)}</span>
          <span>量 {readout.volumeLots.toFixed(0)} 手</span>
          {readout.turnoverPct === null ? null : <span>换手 {readout.turnoverPct.toFixed(2)}%</span>}
        </div>
      ) : null}
      {available ? (
        <div style={row}>
          <span style={note}>
            已存 {series?.firstDate ?? '—'} — {series?.latestDate ?? '—'}
            {lastVisible === null ? '' : ` · 可见 ${lastVisible}`}
          </span>
          <span style={{ flex: 1 }} />
          <button
            type="button"
            style={button(false)}
            disabled={loadingEarlier || series?.earlierAvailable !== true}
            onClick={() => void loadEarlier()}
          >
            {loadingEarlier ? '正在加载更早行情…' : '看更早'}
          </button>
        </div>
      ) : null}
      {error === null ? null : <span role="alert" style={{ ...note, color: color.error }}>{error}</span>}
      {notice === null ? null : <span style={note} role="status">{notice}</span>}
      {pendingRequest === null ? null : (
        <button type="button" style={button(false)} disabled={updating} onClick={() => void updateCurrent(true)}>
          用原请求重试更新
        </button>
      )}
      {series === null || series.earlierAvailable !== false ? null : (
        <span style={badge('idle')}>已到已保存历史起点</span>
      )}
    </section>
  )
}

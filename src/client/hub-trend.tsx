import * as React from 'react'
import { query, type Hub } from './hub-model.ts'
import { HubIcon } from './hub-icons.tsx'
import { messageOf } from './error.ts'

type Bar = [string, number | null, number | null]
export type Trend = { digest: string; bars: Bar[] }
type Series = Record<string, Trend>
export type Marker = { date: string; label: string; fixed?: boolean }

// 只取本页可见集合。缩小筛选时复用这一页，切日或行情变动时绝不沿用旧数据。
export function useTrends(hub: Hub, ids: string[], date = hub.date) {
  const scope = date + '|' + hub.refresh
  const key = ids.join(',')
  const [data, setData] = React.useState<{ scope: string; items: Series; error?: string }>()
  const items = data?.scope === scope ? data.items : undefined
  const missing = ids.some((id) => !items?.[id])
  React.useEffect(() => {
    if (!date || !missing) return
    let current = true
    query<Series>('trends', { targetDate: date, securityIds: key.split(',') })
      .then((items) => {
        if (current) setData({ scope, items })
      })
      .catch((e) => {
        if (current) setData({ scope, items: {}, error: messageOf(e) })
      })
    return () => {
      current = false
    }
  }, [key, scope, missing, date])
  return { items, error: items ? data?.error : undefined }
}

const day = (s: string) => s.slice(5).replace('-', '/')
const round = (n: number) => Math.round(n * 100) / 100

// 缺行情的交易日占位，线和面积都在缺口断开。列表与大图共用同一组坐标。
export function plot(bars: Bar[], width: number, height: number, left = 2, top = 2) {
  const closes = bars.flatMap(([, c]) => (c == null ? [] : [c]))
  if (!closes.length) return
  const high = Math.max(...closes),
    low = Math.min(...closes)
  const x = (i: number) => round(left + width * (bars.length > 1 ? i / (bars.length - 1) : 0.5))
  const y = (v: number) => round(top + height * (high === low ? 0.5 : (high - v) / (high - low)))
  let line = '',
    area = '',
    dots = ''
  for (let i = 0; i < bars.length; i++) {
    const v = bars[i]![1]
    if (v == null) continue
    const start = bars[i - 1]?.[1] == null,
      end = bars[i + 1]?.[1] == null
    const point = x(i) + ',' + y(v)
    line += (start ? 'M' : 'L') + point
    if (start && end) dots += 'M' + point + 'h.01'
    area +=
      (start ? 'M' + x(i) + ',' + (top + height) + 'L' : 'L') +
      point +
      (end ? 'V' + (top + height) + 'Z' : '')
  }
  return { x, y, low, high, line: line + dots, area }
}

// 与报价涨跌幅同用相邻交易日的前复权收盘。平盘或缺任一天时保持中性。
function dailyChange(bars: Bar[], index: number) {
  const close = bars[index]?.[1]
  const prev = bars[index - 1]?.[1]
  return close != null && prev ? round((close / prev - 1) * 100) : null
}

function movement(change: number | null) {
  return !change ? undefined : change > 0 ? 'rise' : 'fall'
}

export function Sparkline({ trend }: { trend?: Trend }) {
  const shape = trend && plot(trend.bars, 88, 26, 2, 3)
  const last = trend?.bars.at(-1)?.[1]
  const change = trend ? dailyChange(trend.bars, trend.bars.length - 1) : null
  return (
    <svg
      role="img"
      aria-hidden={change == null}
      aria-label={change == null ? undefined : '当日涨跌幅 ' + (change > 0 ? '+' : '') + change.toFixed(2) + '%'}
      className="ih-spark"
      data-move={movement(change)}
      viewBox="0 0 94 32"
    >
      {shape && trend && (
        <>
          <path fill="currentColor" opacity=".09" d={shape.area} />
          <path
            fill="none"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinejoin="round"
            strokeLinecap="round"
            d={shape.line}
          />
          {last != null && (
            <circle cx={shape.x(trend.bars.length - 1)} cy={shape.y(last)} r={2.1} fill="currentColor" />
          )}
        </>
      )}
    </svg>
  )
}

type QuoteProps = {
  hub: Hub
  sid: string
  name: string
  date?: string
  trend?: Trend
  error?: string
  markers?: Marker[]
  corrected?: boolean
}
export function StockTrend({
  hub,
  sid,
  name,
  trend,
  error,
  markers = [],
  corrected,
  date = hub.date,
}: QuoteProps) {
  const gradient = 'trend-' + React.useId().replace(/:/g, '')
  const [cursor, setCursor] = React.useState<number>()
  const [width, setWidth] = React.useState(480)
  const ref = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    const el = ref.current!
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width
      if (width) setWidth(Math.round(width))
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const bars = corrected ? [] : (trend?.bars ?? [])
  const compact = width < 390
  const height = compact ? 156 : 202,
    top = 14,
    left = 18,
    right = width - 54
  const h = height - (compact ? 84 : 93),
    bottom = height - 29
  const shape = plot(bars, Math.max(1, right - left), h, left, top)
  const n = bars.length,
    end = n - 1
  const active = cursor != null && cursor < n ? cursor : end
  const [today, close, volume] = bars[active] ?? [date, null, null]
  const change = dailyChange(bars, active)
  const maxVolume = Math.max(1, ...bars.map((b) => b[2] ?? 0))
  const ticks = Math.min(n, Math.max(2, Math.floor((right - left) / 80) + 1))
  const labels = Array.from({ length: ticks }, (_, i) =>
    ticks === 1 ? 0 : Math.round((i * end) / (ticks - 1)),
  )
  const indexAt = (x: number) => Math.max(0, Math.min(end, Math.round(((x - left) / (right - left)) * end)))
  const unavailable = corrected
    ? '行情已修订，保留下方原始依据。'
    : error
      ? '走势读取失败 · ' + error
      : trend
        ? '这段时间没有可用的收盘价。'
        : '正在读取走势…'
  return (
    <div className="ih-quote" ref={ref} data-security={sid}>
      <header>
        <div>
          <button
            className="ih-instrument"
            aria-label="证券详情"
            aria-description={'查看' + name + '的证券详情'}
            onClick={() => hub.openStock(sid)}
          >
            <strong>{name}</strong>
            <small>{sid}</small>
            <HubIcon name="open" size={14} />
          </button>
          <small>
            {today} · {corrected ? '原判定日' : '前复权收盘'}
          </small>
        </div>
        {close != null && (
          <div className="ih-close">
            <strong>
              {close.toFixed(2)}
              <small> 元</small>
            </strong>
            {change != null && (
              <b data-value={Math.sign(change)}>
                {change > 0 ? '+' : ''}
                {change.toFixed(2)}%
              </b>
            )}
          </div>
        )}
      </header>
      {!shape ? (
        <p role="status" className="ih-no-quote" data-loading={!trend && !error}>
          {unavailable}
        </p>
      ) : (
        <>
          <svg
            className="ih-price-chart"
            height={height}
            viewBox={`0 0 ${width} ${height}`}
            tabIndex={0}
            role="slider"
            aria-label={name + '前复权收盘与成交量'}
            aria-valuemin={1}
            aria-valuemax={n}
            aria-valuenow={active + 1}
            aria-valuetext={today + '，收盘' + (close ?? '暂无') + '，成交量' + (volume ?? '暂无') + '手'}
            aria-description="移动指针或按左右方向键逐日查看，Home 和 End 跳至首尾"
            onPointerMove={(e) =>
              setCursor(indexAt(e.clientX - e.currentTarget.getBoundingClientRect().left))
            }
            onPointerDown={(e) =>
              setCursor(indexAt(e.clientX - e.currentTarget.getBoundingClientRect().left))
            }
            onPointerLeave={() => setCursor(undefined)}
            onBlur={() => setCursor(undefined)}
            onKeyDown={(e) => {
              const next: Record<string, number> = {
                ArrowLeft: active - 1,
                ArrowRight: active + 1,
                Home: 0,
                End: end,
                Escape: end,
              }
              if (e.key in next) {
                e.preventDefault()
                e.stopPropagation()
                setCursor(Math.min(end, Math.max(0, next[e.key]!)))
              }
            }}
          >
            <defs>
              <linearGradient id={gradient} x2="0" y2="1">
                <stop stopColor="var(--ds-accent)" stopOpacity=".16" />
                <stop offset="1" stopColor="var(--ds-accent)" stopOpacity=".01" />
              </linearGradient>
            </defs>
            {(shape.high === shape.low
              ? [shape.low]
              : [shape.high, (shape.high + shape.low) / 2, shape.low]
            ).map((v, i) => (
              <g key={i}>
                <line x1="4" x2={right} y1={shape.y(v)} y2={shape.y(v)} strokeDasharray="3 4" />
                <text x={width - 1} y={shape.y(v) + 4} textAnchor="end">
                  {v.toFixed(2)}
                </text>
              </g>
            ))}
            <path d={shape.area} fill={'url(#' + gradient + ')'} />
            <path
              d={shape.line}
              stroke="currentColor"
              fill="none"
              strokeWidth="2.1"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            {bars.map(([d, , v], i) => {
              if (v == null) return null
              const w = Math.min(12, ((right - left) / n) * 0.56),
                vh = round((v / maxVolume) * (compact ? 24 : 30))
              return (
                <rect
                  key={d}
                  data-move={movement(dailyChange(bars, i))}
                  x={shape.x(i) - w / 2}
                  y={bottom - vh}
                  width={w}
                  height={vh}
                  fill="currentColor"
                  opacity={i === active ? 1 : 0.44}
                  rx={1.4}
                />
              )
            })}
            <text x={width - 1} y={bottom - 5} textAnchor="end">
              成交量
            </text>
            {labels.map((i) => (
              <text textAnchor="middle" x={shape.x(i)} y={height - 7} key={i}>
                {day(bars[i]![0])}
              </text>
            ))}
            {[...markers, { date: today, label: '收盘', fixed: false }].map((mark, j) => {
              const i = bars.findIndex((b) => b[0] === mark.date)
              const price = bars[i]?.[1]
              if (price == null) return null
              const cursor = j === markers.length
              return (
                <g key={j} data-fixed={mark.fixed} data-marker={mark.date}>
                  <line
                    x1={shape.x(i)}
                    x2={shape.x(i)}
                    y1={top - 4}
                    y2={bottom}
                    strokeDasharray="3 4"
                    style={{ stroke: 'currentColor' }}
                    opacity={cursor ? 0.8 : 0.6}
                  />
                  <circle
                    cx={shape.x(i)}
                    cy={shape.y(price)}
                    r={cursor ? 4.3 : 4}
                    fill="currentColor"
                    stroke="var(--ds-surface)"
                    strokeWidth="1.6"
                  />
                </g>
              )
            })}
          </svg>
          <div className="ih-legend">
            {markers.map((m, i) => (
              <span key={i} data-fixed={m.fixed}>
                {m.label} {day(m.date)}
                {!bars.some((b) => b[0] === m.date) ? '（图外）' : ''}
              </span>
            ))}
            <small>
              {volume == null
                ? '暂无成交量'
                : volume.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' 手'}
            </small>
          </div>
        </>
      )}
    </div>
  )
}

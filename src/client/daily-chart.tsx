import * as React from 'react'
import { SecurityDetailOverlay } from './security-detail.tsx'
import { importWindow, boardModel, keys, kindLabel, origins, rules, signalNote, states, thresholds, type Rule, type Stock, type Board } from './daily-model.ts'

export function Signal({ rule, stock, badgeOnly }: { rule: Rule; stock: Stock; badgeOnly?: boolean }) {
  const label = keys.includes(rule) ? kindLabel(stock.kind) : stock.kind
  const badge = <span className="db-badge" data-kind={stock.kind} title={label}>{label}</span>
  if (badgeOnly) return badge
  const note = stock.matched ? signalNote(rule, stock) : ''
  return (
    <span className="db-signal">
      {badge}
      {note && <small title={note}>{note}</small>}
    </span>
  )
}

// SVG 的 y 轴向下。同色线段共用一条路径，断点两侧不连线。
function colorPolyline(points: ({ x: number; y: number } | null)[]) {
  const paths = new Map<string, string>()
  const flat = 'var(--ds-muted)'
  let endColor = flat
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1], to = points[i]
    if (!from || !to) {
      endColor = flat
      continue
    }
    const color = to.y < from.y ? 'var(--ds-up)' : to.y > from.y ? 'var(--ds-down)' : flat
    paths.set(color, (paths.get(color) ?? '') + `M${from.x},${from.y}L${to.x},${to.y}`)
    endColor = color
  }
  return { paths, endColor }
}

export function Chart({ stock, rule }: { stock: Stock; rule: Rule }) {
  const bars = stock.chart
  const m = stock.measurements
  const move = rule === 'volumeMove'
  // 只在原回归窗口内画拟合线，缩短图窗时仍按真实交易日序号取值。
  const start = bars.length - (stock.fitDays ?? bars.length)
  const fit = rule === 'steadyRise' && m.intercept != null
    ? bars.slice(Math.max(0, start)).map((_, i) => Math.exp(m.intercept! + m.beta! * (i - Math.min(0, start)))) : []
  const prices = [...bars.map((b) => b[1]), ...fit].filter((x): x is number => x != null)
  if (!prices.length) return <small>原行情缺失或已更正</small>
  const w = 160,
    h = 52
  const low = Math.min(...prices),
    high = Math.max(...prices),
    span = Math.max(high - low, high * 0.035)
  const x = (i: number) => 4 + (i * (w - 8)) / Math.max(bars.length - 1, 1)
  const y = (v: number) => h * (move ? 0.34 : 0.5) - ((v - (low + high) / 2) / span) * h * (move ? 0.55 : 0.79)
  const volume = Math.max(1, ...bars.map((b) => b[2] ?? 0))
  const points = bars.map(([date, v], i) => v == null ? null : { date, x: x(i), y: y(v) })
  const { paths, endColor } = colorPolyline(points)
  return (
    <div className="db-chart" data-bars={bars.length}>
      <svg
        viewBox={'0 0 ' + w + ' ' + h}
        role="img"
        aria-label={stock.name + ' ' + (keys.includes(rule) ? rules[rule] : stock.kind) + '走势'}
      >
        {move && (
          <>
            <rect
              x={x(Math.max(bars.length - 2, 0)) - 4}
              width={w - x(Math.max(bars.length - 2, 0)) + 4}
              height={h}
              fill="currentColor"
              opacity=".07"
            />
            {bars.map(([d, v, vol], i) =>
              vol == null ? null : (
                <rect
                  key={d}
                  x={x(i) - (w / bars.length) * 0.28}
                  width={(w / bars.length) * 0.56}
                  y={h - (h * 0.29 * vol) / volume}
                  height={(h * 0.29 * vol) / volume}
                  fill={(v ?? 0) >= (bars[i - 1]?.[1] ?? v ?? 0) ? 'var(--ds-up)' : 'var(--ds-down)'}
                  opacity={i >= bars.length - 2 ? 0.9 : 0.42}
                />
              ),
            )}
          </>
        )}
        {fit.length > 0 && (
          <path
            d={fit.map((v, i) => (i ? 'L' : 'M') + x(i + Math.max(0, start)) + ',' + y(v)).join(' ')}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeDasharray="4 3"
            opacity=".7"
          />
        )}
        {rule === 'drawdownRepair' &&
          [m.peak, m.low].map((v, i) =>
            v == null ? null : (
              <line
                key={i}
                x1="0"
                x2={w}
                y1={y(v)}
                y2={y(v)}
                stroke="currentColor"
                strokeDasharray="4 3"
                opacity=".45"
              />
            ),
          )}
        {Array.from(paths, ([color, d]) => (
          <path key={color} d={d} stroke={color} strokeWidth={1.75} fill="none" strokeLinecap="round" />
        ))}
        {points.map((point, i) =>
          point && (i === points.length - 1 || point.date === m.peakDate || point.date === m.lowDate) ? (
            <circle
              key={point.date}
              cx={point.x}
              cy={point.y}
              r={2.4}
              fill={i === points.length - 1 ? endColor : 'currentColor'}
            />
          ) : null,
        )}
      </svg>
    </div>
  )
}

export function RuleDetail({
  stock: s, board, rule, navigation, embedded, narrow, onClose, onChanged,
}: {
  stock: Stock
  board: Board
  rule: Rule
  navigation?: React.ReactNode
  embedded?: boolean
  narrow?: boolean
  onClose: () => void
  onChanged?: () => void
}) {
  const m = s.measurements
  if (!board.meta) return null
  const { columns, indicators, metric } = boardModel(rule, board.custom)
  return (
    <SecurityDetailOverlay
      key={s.securityId}
      securityId={s.securityId}
      signalDate={board.targetDate}
      signalClassification={s.scope.classification}
      navigation={navigation}
      embedded={embedded}
      narrow={!!narrow}
      onClose={onClose}
      onChanged={onChanged}
    >
      <section className="db-detail" aria-label="规则判定">
        <div className="db-line">
          <strong>{board.custom?.name ?? rules[rule]}</strong>
          <small>{board.targetDate} · {origins[board.meta.source] ?? '当日判定'} v{board.meta.version}</small>
          <Signal rule={rule} stock={s} />
          {s.reason !== s.kind && <span>{s.reason}</span>}
        </div>
        <div className="db-values">
          {columns.map(f => (
            <span key={f} title={metric(f, m, true)}>
              {indicators[f]!.label}
              <b>{metric(f, m)}</b>
            </span>
          ))}
        </div>
        <details>
          <summary>规则参数与当日依据</summary>
          <p>{board.custom?.formula ?? thresholds(rule, board.meta.params)}</p>
          {board.custom?.definition.base && board.custom.baseParams &&
            <p>{thresholds(board.custom.definition.base, board.custom.baseParams)}</p>}
          {rule === 'volumeMove' && (
            <p>
              {[
                m.single?.matched ? '单日达标' : '',
                m.pair?.matched ? '两日达标' : '',
                m.direction === 'upThenDown' ? '先涨后跌' : m.direction === 'downThenUp' ? '先跌后涨' : '',
                m.extreme === 'high' ? '收盘新高' : m.extreme === 'low' ? '收盘新低' : '',
                m.single?.reason,
                m.pair?.reason,
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          )}
          {m.peakDate && (
            <p>
              前高 {m.peakDate} · 低点 {m.lowDate}
            </p>
          )}
          {m.streakGap && <p>{m.streakGap}</p>}
          <small>
            判定日归类 {states[s.scope.classification ?? 'unknown']} · 当日观察组{' '}
            {s.scope.groupIds?.map((id) => board.groups[id] ?? id).join('、') || (s.scope.groupIds ? '无' : '未知')} ·
            最近导入 {s.scope.lastImport ?? '无'}{board.meta && ' · 导入股票跟踪期限 ' + importWindow(board.meta.coverage.importDays)}
          </small>
        </details>
      </section>
    </SecurityDetailOverlay>
  )
}

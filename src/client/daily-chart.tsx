import * as React from 'react'
import { fields, metric, rules, states, thresholds, type Rule, type Stock, type Board } from './daily-model.ts'

export function Chart({ stock, rule, large = false }: { stock: Stock; rule: Rule; large?: boolean }) {
  const [index, setIndex] = React.useState(-1)
  const bars = stock.chart
  const m = stock.measurements
  const move = rule === 'volumeMove'
  const fit =
    rule === 'steadyRise' && m.intercept != null ? bars.map((_, i) => Math.exp(m.intercept! + m.beta! * i)) : []
  const prices = [...bars.map((b) => b[1]), ...fit].filter((x): x is number => x != null)
  if (!prices.length) return <small>原行情缺失或已更正</small>
  const w = large ? 600 : 160,
    h = large ? 178 : 52
  const low = Math.min(...prices),
    high = Math.max(...prices),
    span = Math.max(high - low, high * 0.035)
  const x = (i: number) => 4 + (i * (w - 8)) / Math.max(bars.length - 1, 1)
  const y = (v: number) => h * (move ? 0.34 : 0.5) - ((v - (low + high) / 2) / span) * h * (move ? 0.55 : 0.79)
  const volume = Math.max(1, ...bars.map((b) => b[2] ?? 0))
  const path = (values: (number | null)[]) =>
    values.map((v, i) => (v == null ? '' : (values[i - 1] == null ? 'M' : 'L') + x(i) + ',' + y(v))).join(' ')
  const position = index >= 0 && bars[index] ? index : bars.length - 1
  const bar = bars[position]!
  const color = prices[prices.length - 1]! >= prices[0]! ? 'var(--ds-up)' : 'var(--ds-down)'
  return (
    <div className={large ? 'db-chart db-large' : 'db-chart'}>
      <svg
        viewBox={'0 0 ' + w + ' ' + h}
        role="img"
        aria-label={stock.name + ' ' + rules[rule] + '走势'}
        onPointerMove={
          large
            ? (e) => {
                const r = e.currentTarget.getBoundingClientRect()
                setIndex(
                  Math.round(
                    Math.max(0, Math.min(1, (((e.clientX - r.left) / r.width) * w - 4) / (w - 8))) *
                      (bars.length - 1),
                  ),
                )
              }
            : undefined
        }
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
            d={path(fit)}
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
        <path
          d={path(bars.map((b) => b[1]))}
          stroke={color}
          strokeWidth={large ? 2.2 : 1.75}
          fill="none"
          strokeLinejoin="round"
        />
        {bars.map(([d, v], i) =>
          v != null && (i === bars.length - 1 || d === m.peakDate || d === m.lowDate) ? (
            <circle
              key={d}
              cx={x(i)}
              cy={y(v)}
              r={large ? 3.8 : 2.4}
              fill={i === bars.length - 1 ? color : 'currentColor'}
            />
          ) : null,
        )}
        {large && <line x1={x(position)} x2={x(position)} y1="0" y2={h} stroke="currentColor" opacity=".5" />}
      </svg>
      {large && (
        <>
          <div className="db-line">
            <span>{bars[0]?.[0]}</span>
            <b>
              {bar[0]} · 收 {bar[1] ?? '缺失'}{' '}
              {move
                ? ' · 量 ' + (bar[2] ?? '—') + ' 手'
                : fit[position] != null
                  ? ' · 拟合 ' + fit[position]!.toFixed(2)
                  : ''}
            </b>
            <span>{bars.at(-1)?.[0]}</span>
          </div>
          <input
            aria-label="逐日查看"
            type="range"
            min={0}
            max={bars.length - 1}
            value={position}
            onChange={(e) => setIndex(e.target.valueAsNumber)}
          />
        </>
      )}
    </div>
  )
}

export function Detail({
  stock: s,
  board,
  rule,
  open,
}: {
  stock: Stock
  board: Board
  rule: Rule
  open: () => void
}) {
  const m = s.measurements
  return (
    <section className="db-detail">
      <div className="db-line">
        <button className="db-name" onClick={open}>
          {s.name} ↗
        </button>
        <span>
          {s.securityId} · {board.targetDate} · v{board.meta?.version}
        </span>
        <b>{s.kind}</b>
      </div>
      <p>
        {s.reason} {s.changed == null ? ' · 变化未知' : s.changed ? ' · 今日变化' : ''}
      </p>
      <Chart key={s.securityId} stock={s} rule={rule} large />
      <div className="db-values">
        {fields[rule].map((f, i) => (
          <span key={f}>
            {f}
            <b>{metric(rule, m, i, true)}</b>
          </span>
        ))}
      </div>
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
      <p>{thresholds(rule, board.meta!.params)}</p>
      <small>
        当日 {states[s.scope.classification ?? 'unknown']} · 观察组{' '}
        {s.scope.groupIds?.map((id) => board.groups[id] ?? id).join('、') || (s.scope.groupIds ? '无' : '未知')} ·
        最近导入 {s.scope.lastImport ?? '无'} · 跟踪 {board.meta?.coverage.importDays} 日
      </small>
      <p>当前观察组与星标　{s.currentGroups.join('、') || '无'}</p>
    </section>
  )
}

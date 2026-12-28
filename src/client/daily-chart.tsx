import * as React from 'react'
import { colorPolyline } from './trend-line.ts'
import { BoardEvidence } from './board-tools.tsx'
import type { Hub } from './hub-model.ts'
import { SecurityDetailOverlay } from './security-detail.tsx'
import { importWindow, boardModel, judgmentBasis, keys, kindLabel, origins, rules, signalNote, states, thresholds, type Rule, type Stock, type Board } from './daily-model.ts'

export function Signal({ rule, stock }: { rule: Rule; stock: Stock }) {
  const label = keys.includes(rule) ? kindLabel(stock.kind) : stock.kind
  return <span className="db-badge" data-kind={stock.kind} aria-description={label}>{label}</span>
}

type ChartProps={stock:Stock;rule:Rule;choose?:(day:string)=>void;selected?:string}

export function Chart({stock,rule,choose,selected}:ChartProps) {
  return React.useMemo(()=>plotChart({stock,rule,choose,selected}),[stock,rule,choose,selected])
}

function plotChart({ stock, rule, choose, selected }:ChartProps) {
  const bars = stock.chart
  const { readings: m, details: { intercept, beta } = {} } = stock
  const move = rule === 'volumeMove'
  // 只在原回归窗口内画拟合线，缩短图窗时仍按真实交易日序号取值。
  const start = bars.length - (stock.fitDays ?? bars.length)
  const fit = rule === 'steadyRise' && intercept != null && beta != null
    ? bars.slice(Math.max(0, start)).map((_, i) => Math.exp(intercept + beta * (i - Math.min(0, start)))) : []
  const prices = [...bars.map((b) => b[1]), ...fit].filter((x): x is number => x != null)
  if (!prices.length) return <small>原行情缺失或已更正</small>
  const w = 160,
    h = 52
  const low = Math.min(...prices),
    high = Math.max(...prices),
    span = Math.max(high - low, high * 0.035)
  const x = (i: number) => 4 + (i * (w - 8)) / Math.max(bars.length - 1, 1)
  const y = (v: number) => h * (move ? 0.34 : 0.5) - ((v - (low + high) / 2) / span) * h * (move ? 0.55 : 0.79)
  const volumePaths=['','','','']
  if(move){
    // 量柱只有涨跌色与最近两日的透明度不同。同色柱合并，长窗口也只生成四个图形。
    const volume = Math.max(1, ...bars.map((b) => b[2] ?? 0))
    const width=w/bars.length*.56
    bars.forEach(([,v,vol],i)=>{
      if(vol==null)return
      const up=(v??0)>=(bars[i-1]?.[1]??v??0)
      const group=(up?0:1)+(i>=bars.length-2?2:0)
      volumePaths[group]+=`M${x(i)-width/2},${h}V${h-h*.29*vol/volume}h${width}V${h}Z`
    })
  }
  const points = bars.map(([date, v], i) => v == null ? null : { date, close: v, x: x(i), y: y(v) })
  const { paths, endColor } = colorPolyline(points)
  return (
    <span className="db-chart" data-bars={bars.length}>
      <svg
        viewBox={'0 0 ' + w + ' ' + h}
        style={choose?{cursor:'crosshair'}:undefined}
        onClick={choose?e=>{
          const matrix=e.currentTarget.getScreenCTM()
          if(!matrix)return
          const point=new DOMPoint(e.clientX,e.clientY).matrixTransform(matrix.inverse())
          const u=(point.x-4)/(w-8)
          choose(bars[Math.max(0,Math.min(bars.length-1,Math.round(u*(bars.length-1))))]![0])
        }:undefined}
        role="img"
        aria-label={stock.name + ' ' + (keys.includes(rule) ? rules[rule] : stock.kind) + '走势'}
      >
        {selected&&bars.map(([day],i)=>day===selected&&<line key={day} x1={x(i)} y1="0" x2={x(i)} y2={h}
          stroke="var(--ds-accent)" strokeWidth="1" strokeDasharray="2 2"/>)}
        {move && (
          <>
            <rect
              x={x(Math.max(bars.length - 2, 0)) - 4}
              width={w - x(Math.max(bars.length - 2, 0)) + 4}
              height={h}
              fill="currentColor"
              opacity=".07"
            />
            {volumePaths.map((d,i)=>d&&<path key={i} d={d}
              fill={i%2===0?'var(--ds-up)':'var(--ds-down)'} opacity={i>=2?.9:.42}/>)}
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
          [m.peak?.value, m.low?.value].map((v, i) =>
            typeof v !== 'number' ? null : (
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
          point && (i === points.length - 1 || point.date === m.peakDate?.value || point.date === m.lowDate?.value) ? (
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
    </span>
  )
}

export function WallMetrics({ rule, model, sort, stock }: {
  rule: Rule
  model: ReturnType<typeof boardModel>
  sort: string
  stock: Stock
}) {
  const { columns, indicators, metric } = model
  const m = stock.readings
  if (rule === 'volumeMove') {
    const maximum = indicators.matchedMultiple!.read(m)
    return (
      <span className="db-wall-metrics">
        {(['single', 'pair'] as const).map(period => {
          const pct = m[period + 'returnPct']?.value
          const change = typeof pct === 'number' ? pct : 0
          const multiple = period + 'Multiple'
          // 非达标窗口的量比即使更大，也不参与默认排序。
          const ranked = sort === multiple || (sort === 'matchedMultiple' && maximum != null &&
            stock.details?.[period]?.matched && m[period + 'multiple']?.value === maximum)
          return (
            <span key={period}>
              <span className="db-wall-return">
                {period === 'single' ? '单日' : '两日'}
                <b data-change={change > 0 ? 'up' : change < 0 ? 'down' : undefined}>
                  {metric(period + 'Return', m)}
                </b>
              </span>
              <small data-ranked={!!ranked}>量比 {metric(multiple, m)}</small>
            </span>
          )
        })}
      </span>
    )
  }
  const preferred = rule === 'steadyRise' ? ['residualPct', 'returnPct', 'streak']
    : rule === 'drawdownRepair' ? ['progressPct', 'depthPct', 'age'] : columns
  const fields = [sort, ...preferred.filter(id => id !== sort)].slice(0, 3)
  return (
    <span className="db-wall-metrics">
      {fields.map(id => (
        <span key={id} aria-description={indicators[id]!.label + ' ' + metric(id, m, true)}>
          <small>{indicators[id]!.label}</small>
          <b>{metric(id, m)}</b>
        </span>
      ))}
    </span>
  )
}

export function RuleDetail({
  stock: s, board, rule, navigation, embedded, narrow, onClose, onChanged, hub,
}: {
  stock: Stock
  board: Board
  rule: Rule
  hub?:Hub
  navigation?: React.ReactNode
  embedded?: boolean
  narrow?: boolean
  onClose: () => void
  onChanged?: () => void
}) {
  const m = s.readings
  const extreme = m.extreme?.value
  const [date,setDate]=React.useState(board.targetDate??'')
  if (!board.meta) return null
  const { columns, indicators, metric } = boardModel(rule, board.custom)
  return (
    <SecurityDetailOverlay
      key={s.securityId}
      securityId={s.securityId}
      signalDate={board.targetDate}
      signalClassification={s.scope.classification}
      factsToken={hub?.refresh}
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
          <span>{judgmentBasis(rule, s)}</span>
        </div>
        <div className="db-values">
          {columns.map(f => (
            <span key={f} aria-description={metric(f, m, true)}>
              {indicators[f]!.label}
              <b>{metric(f, m)}</b>
            </span>
          ))}
        </div>
        {hub&&board.meta.plan&&<details className="ih-drill">
          <summary>逐日核对读数与事件</summary>
          <Chart stock={s} rule={rule} choose={setDate} selected={date}/>
          <BoardEvidence hub={hub} board={board} stock={s} day={date} choose={setDate}/>
        </details>}
        <details>
          <summary>规则参数与当日依据</summary>
          {s.matched && <p>{signalNote(rule, s)}</p>}
          <p>{board.custom?.formula ?? thresholds(rule, board.meta.params)}</p>
          {board.custom?.definition.base && board.custom.baseParams &&
            <p>{thresholds(board.custom.definition.base, board.custom.baseParams)}</p>}
          {rule === 'volumeMove' && (extreme === '新高' || extreme === '新低') &&
            <p>收盘价创近 {board.meta.params.extremeDays} 个交易日{extreme}。</p>}
          {rule === 'volumeMove' && s.matched && s.changed == null && <p>{s.reason}</p>}
          {rule === 'volumeMove' && s.changed && s.details?.pair?.reason && <p>两日数据不足，{s.details.pair.reason}</p>}
          {m.peakDate?.value && (
            <p>
              前高 {m.peakDate.value} · 低点 {m.lowDate?.value}
            </p>
          )}
          {s.details?.streakGap && <p>{s.details?.streakGap}</p>}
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

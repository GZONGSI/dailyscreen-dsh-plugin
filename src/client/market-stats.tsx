/**
 * 区间业务统计：只读已保存的规范序列，显示实际采用范围、覆盖与缺失。
 *
 * 统计不改行情、不触发更新；日期范围由用户显式提交，失败与缺数据都保留原结果。
 * @module client/market-stats
 */

import * as React from 'react'

import type { MarketStatisticsView } from '../contracts/api.ts'
import * as api from './api.ts'
import { messageOf } from './error.ts'
import { badge, button, card, cardHeader, cardTitle, color, mono, note, row, stack } from './theme.ts'

interface MarketStatsProps {
  securityId: string
  compact?: boolean
}

function defaultRange(): { start: string; end: string } {
  const end = new Date()
  const start = new Date(end.getTime() - 180 * 24 * 60 * 60 * 1000)
  return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) }
}

function formatPct(value: number | null): string {
  if (value === null) return '—'
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}%`
}

function formatAmount(value: number | null): string {
  if (value === null) return '—'
  if (value >= 100_000_000) return `${(value / 100_000_000).toFixed(2)} 亿`
  if (value >= 10_000) return `${(value / 10_000).toFixed(1)} 万`
  return value.toFixed(0)
}

export function MarketStats({ securityId, compact = false }: MarketStatsProps): React.ReactElement {
  const initial = React.useMemo(defaultRange, [])
  const [start, setStart] = React.useState(initial.start)
  const [end, setEnd] = React.useState(initial.end)
  const [stats, setStats] = React.useState<MarketStatisticsView | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const load = React.useCallback(
    async (nextStart?: string, nextEnd?: string) => {
      setLoading(true)
      setError(null)
      try {
        const view = await api.fetchMarketStatistics(securityId, nextStart, nextEnd)
        setStats(view)
        if (view.requestedStart !== null) setStart(view.requestedStart)
        if (view.requestedEnd !== null) setEnd(view.requestedEnd)
      } catch (cause) {
        setError(messageOf(cause))
      } finally {
        setLoading(false)
      }
    },
    [securityId],
  )

  React.useEffect(() => {
    setStats(null)
    setError(null)
    void load()
  }, [load])

  const metrics = stats?.metrics ?? null
  const coverage = stats?.coverage

  return (
    <section style={{ ...(compact ? { ...card, padding: 12 } : card), gap: 8 }} aria-label="区间业务统计">
      <div style={cardHeader}>
        <span style={cardTitle}>区间统计</span>
        <span style={badge('idle')}>{stats?.adjustLabel ?? '前复权'}</span>
        <span style={{ flex: 1 }} />
        <span style={note}>只读取已保存数据，不触发更新</span>
      </div>
      <div style={row}>
        <label style={note}>
          起始 <input type="date" value={start} max={end} onChange={(event) => setStart(event.target.value)} />
        </label>
        <label style={note}>
          结束 <input type="date" value={end} min={start} onChange={(event) => setEnd(event.target.value)} />
        </label>
        <button type="button" style={button(true)} disabled={loading} onClick={() => void load(start, end)}>
          {loading ? '统计中…' : '统计'}
        </button>
        {stats?.source === null || stats?.source === undefined ? null : (
          <span style={note}>来源 {stats.source} · 序列 v{stats.seriesVersion ?? '—'}</span>
        )}
      </div>
      {error === null ? null : <span role="alert" style={{ ...note, color: color.error }}>{error}</span>}
      {stats === null ? (
        <span style={note}>{loading ? '正在读取已保存行情…' : '选择日期范围后点「统计」。'}</span>
      ) : metrics === null ? (
        <span style={{ ...note, color: color.warn }}>{stats.reason ?? '该范围没有可统计的行情。'}</span>
      ) : (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr max-content 1fr', gap: '4px 10px', fontSize: 13 }}>
            <span style={note}>实际范围</span>
            <span style={mono}>{stats.actualStart} — {stats.actualEnd}</span>
            <span style={note}>区间涨跌</span>
            <span style={mono}>{formatPct(metrics.returnPct)}</span>
            <span style={note}>首 / 末收盘</span>
            <span style={mono}>{metrics.startClose.toFixed(2)} → {metrics.endClose.toFixed(2)}</span>
            <span style={note}>最高 / 最低</span>
            <span style={mono}>{metrics.high.toFixed(2)}（{metrics.highDate}）/ {metrics.low.toFixed(2)}（{metrics.lowDate}）</span>
            <span style={note}>日均量 / 额</span>
            <span style={mono}>{metrics.avgVolumeLots === null ? '—' : metrics.avgVolumeLots.toFixed(0)} 手 / {formatAmount(metrics.avgAmountYuan)}</span>
            <span style={note}>日均换手率</span>
            <span style={mono}>{metrics.avgTurnoverPct === null ? '—' : `${metrics.avgTurnoverPct.toFixed(2)}%`}</span>
            <span style={note}>交易日覆盖</span>
            <span style={mono}>
              {coverage?.coveredDays ?? 0} / {coverage?.expectedDays ?? 0}
              {(coverage?.missingDays ?? 0) > 0 ? `（缺 ${coverage?.missingDays} 日）` : ''}
              {coverage === undefined ? '' : ` · 换手率 ${coverage.turnoverCoveredDays} / ${coverage.turnoverExpectedDays}`}
            </span>
          </div>
          {coverage !== undefined && coverage.missingDates.length > 0 ? (
            <div style={note}>
              缺失交易日：{coverage.missingDates.join('、')}
              {coverage.missingTruncated ? ' 等（仅列前 60 日）' : ''}
            </div>
          ) : null}
          {coverage?.calendarCovered === false ? (
            <div style={note}>
              交易日历只覆盖 {coverage.calendarFrom ?? '—'} — {coverage.calendarTo ?? '—'}；
              更早区间的应有交易日无法完整判定，覆盖按已缓存日历统计。
            </div>
          ) : null}
          {stats.reason === null ? null : <div style={{ ...note, color: color.warn }}>{stats.reason}</div>}
          {stats.upToDate ? null : (
            <div style={note}>最新已保存行情 {stats.actualEnd}，落后目标交易日 {stats.targetTradeDate}；可在个股详情更新。</div>
          )}
        </>
      )}
    </section>
  )
}

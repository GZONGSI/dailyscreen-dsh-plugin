/**
 * 区间业务统计：只读取已保存的规范序列，显示实际采用范围、覆盖与缺失。
 *
 * 统计不改行情、不触发更新；日期范围由用户显式提交，失败与缺数据都保留原结果。
 * @module client/market-stats
 */

import * as React from 'react'

import type { MarketStatisticsView } from '../contracts/api.ts'
import * as api from './api.ts'
import { messageOf } from './error.ts'
import { badge, button, card, cardHeader, cardTitle, color, note, numeric, row } from './theme.ts'
import { beijingDate } from './time.ts'
import { sourceLabel } from './market-labels.ts'

interface MarketStatsProps {
  securityId: string
  compact?: boolean
}

function defaultRange(): { start: string; end: string } {
  const end = beijingDate()
  const start = beijingDate(new Date(Date.now() - 180 * 24 * 60 * 60 * 1000))
  return { start, end }
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  // 用 UTC 解析，避免东八区本地零点换算成前一天。
  const date = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

/**
 * 日期输入：可键入 `YYYY-MM-DD`，右侧日历按钮打开宿主日期选择器。
 *
 * 原生 date 控件按系统语言显示成 `2026/10/01`，与页面其它日期的 `2026-10-01`
 * 不一致；这里用文本输入显示统一格式，选择器只负责取值。
 */
function DateField(props: {
  label: string
  value: string
  min?: string
  max?: string
  disabled?: boolean
  onChange: (value: string) => void
}): React.ReactElement {
  const picker = React.useRef<HTMLInputElement>(null)
  const [draft, setDraft] = React.useState(props.value)

  React.useEffect(() => setDraft(props.value), [props.value])

  const commit = (): void => {
    if (isIsoDate(draft)) {
      if (draft !== props.value) props.onChange(draft)
      return
    }
    setDraft(props.value)
  }

  return (
    <label className="ds-date-field" style={note}>
      <span>{props.label}</span>
      <span className="ds-date-control">
        <input className="ds-date-text" type="text" inputMode="numeric" maxLength={10}
          aria-label={`${props.label}日期，格式为年-月-日`} placeholder="YYYY-MM-DD"
          value={draft} disabled={props.disabled}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return
            event.preventDefault()
            commit()
          }} />
        <span className="ds-date-pick">
          <button type="button" aria-label={`选择${props.label}日期`} disabled={props.disabled}
            onClick={() => {
              const input = picker.current
              if (input === null) return
              try {
                input.showPicker()
              } catch {
                input.click()
              }
            }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
              <path d="M4 6h16v15H4zM8 3v5m8-5v5M4 11h16" />
            </svg>
          </button>
          <input ref={picker} className="ds-date-native" type="date" tabIndex={-1} aria-hidden="true"
            value={isIsoDate(draft) ? draft : props.value} min={props.min} max={props.max}
            disabled={props.disabled}
            onChange={(event) => {
              const next = event.currentTarget.value
              if (!isIsoDate(next)) return
              setDraft(next)
              props.onChange(next)
            }} />
        </span>
      </span>
    </label>
  )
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
    <section className="ds-market-stats" style={{ ...(compact ? { ...card, padding: 12 } : card), gap: 8 }} aria-label="区间业务统计">
      <div style={cardHeader}>
        <span style={cardTitle}>区间统计</span>
        <span style={badge('idle')}>{stats?.adjustLabel ?? '前复权'}</span>
        <span style={{ flex: 1 }} />
        <span style={note}>只读取已保存数据，不触发更新</span>
      </div>
      <div style={row}>
        <DateField label="起始" value={start} max={end} disabled={loading} onChange={setStart} />
        <DateField label="结束" value={end} min={start} disabled={loading} onChange={setEnd} />
        <button type="button" style={button(true)} disabled={loading} onClick={() => void load(start, end)}>
          {loading ? '统计中…' : '统计'}
        </button>
        {stats?.source === null || stats?.source === undefined ? null : (
          <span style={note} title={`来源标识 ${stats.source} · 序列 v${stats.seriesVersion ?? '—'}`}>
            来源：{sourceLabel(stats.source)}
          </span>
        )}
      </div>
      {error === null ? null : <span role="alert" style={{ ...note, color: color.error }}>{error}</span>}
      {stats === null ? (
        <span style={note}>{loading ? '正在读取已保存行情…' : '选择日期范围后点「统计」。'}</span>
      ) : metrics === null ? (
        <span style={{ ...note, color: color.warn }}>{stats.reason ?? '该范围没有可统计的行情。'}</span>
      ) : (
        <>
          <div className="ds-market-stats-grid">
            <span style={note}>实际范围</span>
            <span style={numeric}>{stats.actualStart} — {stats.actualEnd}</span>
            <span style={note}>区间涨跌</span>
            <span style={numeric}>{formatPct(metrics.returnPct)}</span>
            <span style={note}>首 / 末收盘</span>
            <span style={numeric}>{metrics.startClose.toFixed(2)} → {metrics.endClose.toFixed(2)}</span>
            <span style={note}>最高 / 最低</span>
            <span style={numeric}>{metrics.high.toFixed(2)}（{metrics.highDate}）/ {metrics.low.toFixed(2)}（{metrics.lowDate}）</span>
            <span style={note}>日均量 / 额</span>
            <span style={numeric}>{metrics.avgVolumeLots === null ? '—' : metrics.avgVolumeLots.toFixed(0)} 手 / {formatAmount(metrics.avgAmountYuan)}</span>
            <span style={note}>日均换手率</span>
            <span style={numeric}>{metrics.avgTurnoverPct === null ? '—' : `${metrics.avgTurnoverPct.toFixed(2)}%`}</span>
            <span style={note}>交易日覆盖</span>
            <span style={numeric}>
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
            <div style={note}>最新已保存 {stats.actualEnd}，尚未更新到 {stats.targetTradeDate}；可在个股详情更新。</div>
          )}
        </>
      )}
    </section>
  )
}

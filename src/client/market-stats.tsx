/**
 * 区间业务统计：只读已保存的规范序列，显示实际采用范围、覆盖与缺失。
 *
 * 统计不改行情、不触发更新；日期范围由用户显式提交，失败与缺数据都保留原结果。
 * @module client/market-stats
 */

import * as React from 'react'

import type { MarketStatisticsView } from '../contracts/api.ts'
import type { SnapshotSummary } from '../contracts/research.ts'
import * as api from './api.ts'
import { messageOf } from './error.ts'
import { SnapshotCapturedCard } from './research-workspace.tsx'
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

/**
 * 从统计入口固定本次输入：确认证券、请求区间与口径后，由 Research 保存完整数据、
 * 采集时点、实际范围、覆盖/缺失、单位与来源。固定后不会因后续更新或筛选改变。
 */
function SnapshotCaptureButton(props: { securityId: string; start: string; end: string }): React.ReactElement {
  const [open, setOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [requestId, setRequestId] = React.useState<string | null>(null)
  const [result, setResult] = React.useState<SnapshotSummary | null>(null)
  const dialog = React.useRef<HTMLDialogElement | null>(null)

  React.useEffect(() => {
    if (!open) return
    const element = dialog.current
    if (element !== null && !element.open) element.showModal()
  }, [open])

  const capture = async (): Promise<void> => {
    const identity = requestId ?? crypto.randomUUID()
    setRequestId(identity)
    setBusy(true)
    setError(null)
    try {
      setResult(await api.captureSnapshot(
        { securities: [{ securityId: props.securityId }], start: props.start, end: props.end },
        identity,
      ))
      setRequestId(null)
    } catch (cause) {
      setError(`${messageOf(cause)}（本次 requestId 为 ${identity}；重试会沿用同一个身份，不会重复固定）`)
    } finally {
      setBusy(false)
    }
  }

  const close = (): void => {
    if (busy) return
    setOpen(false)
    setResult(null)
    setError(null)
    setRequestId(null)
  }

  return (
    <>
      <button type="button" style={button(false)} disabled={props.start === '' || props.end === ''}
        aria-haspopup="dialog" onClick={() => setOpen(true)}>
        固定本次输入
      </button>
      {open ? (
        <dialog ref={dialog} className="ds-collab-dialog" aria-label="固定本次输入" onCancel={(event) => {
          event.preventDefault()
          close()
        }}>
          <div style={stack}>
            <div style={cardHeader}>
              <h2 className="ds-collab-title">固定本次输入</h2>
              <span style={{ flex: 1 }} />
              <button type="button" style={button(false)} disabled={busy} onClick={close}>关闭</button>
            </div>
            {result === null ? (
              <section style={{ ...card, gap: 6 }}>
                <span style={note}>采用 {props.securityId} 在已保存行情中的以下口径；固定后不可被后续更新改写：</span>
                <span style={note}>请求区间：{props.start} — {props.end}</span>
                <span style={note}>复权与单位：前复权；价格/成交额/成交量/换手率以元、手、% 记录</span>
                <span style={note}>
                  保存内容：完整日线、真实换手率、区间统计、实际首末日、覆盖/缺失、来源与序列版本；
                  预览只显示最近几根，完整数据按需读取。
                </span>
                {error === null ? null : <p style={{ ...note, color: color.error }} role="alert">{error}</p>}
                <div style={{ ...row, justifyContent: 'flex-end' }}>
                  <button type="button" style={button(false)} disabled={busy} onClick={close}>取消</button>
                  <button type="button" style={button(true)} disabled={busy} onClick={() => void capture()}>
                    {busy ? '正在固定…' : requestId === null ? '确认固定' : '用原 requestId 重试'}
                  </button>
                </div>
              </section>
            ) : (
              <SnapshotCapturedCard result={result} onClose={close} />
            )}
          </div>
        </dialog>
      ) : null}
    </>
  )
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
        <SnapshotCaptureButton securityId={securityId} start={start} end={end} />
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

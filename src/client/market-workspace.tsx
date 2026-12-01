/**
 * 数据中心：行情覆盖、本轮进度、逐股结果与失败原因、更新与重试入口。
 *
 * 更新命令只负责登记业务操作；界面按轮次读取真实进度与覆盖，不把「采集结束」
 * 显示成「数据完整」。重复点击不会启动相同共享更新。
 * @module client/market-workspace
 */

import * as React from 'react'

import type {
  MarketRun,
  MarketStatusView,
  MarketUpdateView,
} from '../contracts/api.ts'
import * as api from './api.ts'
import { ApiFailure } from './api.ts'
import { recoverCommand, rejected } from './commands.ts'
import { messageOf } from './error.ts'
import { MarketStats } from './market-stats.tsx'
import { useRefreshSignal } from './refresh-signal.ts'
import { badge, button, card, cardHeader, cardTitle, color, mono, note, row, stack, table, td, th } from './theme.ts'
import { beijingStamp } from './time.ts'

const STATE_LABELS: Record<string, string> = {
  updated: '已更新',
  suspended: '全天停牌',
  pending: '待补齐',
  unconfirmed: '状态待确认',
}

const ITEM_TONES: Record<string, 'ok' | 'warn' | 'error' | 'idle'> = {
  ok: 'ok',
  running: 'warn',
  partial: 'warn',
  failed: 'error',
  unknown: 'idle',
}

const ITEM_LABELS: Record<string, string> = {
  ok: '已更新',
  running: '更新中',
  partial: '部分完成',
  failed: '待补齐',
  unknown: '未确认',
}

const RUN_LABELS: Record<string, string> = {
  queued: '已排队',
  running: '进行中',
  success: '成功',
  partial: '部分完成',
  failed: '失败',
  cancelled: '已取消',
}

function toneForState(state: string): 'ok' | 'warn' | 'error' | 'idle' {
  if (state === 'updated') return 'ok'
  if (state === 'suspended') return 'idle'
  if (state === 'pending') return 'warn'
  return 'error'
}

function progressPercent(run: MarketRun | null, pending: number, total: number): number {
  if (run === null) return 0
  if (run.status === 'running' || run.status === 'queued') {
    return run.total > 0 ? Math.round((run.done / run.total) * 100) : 0
  }
  if (total === 0) return 100
  return Math.round(((total - pending) / total) * 100)
}

function phaseLabel(phase: string): string {
  if (phase === 'calendar') return '正在读取交易日历'
  if (phase === 'status') return '正在读取股票状态'
  if (phase === 'quotes') return '正在更新日线'
  if (phase === 'turnover') return '正在补取日换手率'
  if (phase === 'finish') return '正在按实际覆盖收尾'
  return '正在准备更新'
}

interface PendingCommand {
  name: string
  input: Record<string, string>
  requestId: string
  label: string
}

export interface MarketWorkspaceProps {
  /** 工作区是否可见；隐藏时不发读取请求。 */
  active: boolean
  /** 顶栏「刷新」的一次性回读信号：变化且本页可见时重读行情覆盖与轮次。 */
  refreshSignal?: number
}

export function MarketWorkspace({ active, refreshSignal = 0 }: MarketWorkspaceProps): React.ReactElement {
  const [status, setStatus] = React.useState<MarketStatusView | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [cancelling, setCancelling] = React.useState(false)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState<PendingCommand | null>(null)
  const [showAll, setShowAll] = React.useState(false)
  const [selected, setSelected] = React.useState<string>('')
  const [runItems, setRunItems] = React.useState<MarketUpdateView | null>(null)
  const [runItemOffset, setRunItemOffset] = React.useState(0)
  const [runItemError, setRunItemError] = React.useState<string | null>(null)
  const alive = React.useRef(true)
  const statusRef = React.useRef<MarketStatusView | null>(null)
  /** 每次整页回读递增；只在最新一代响应上落状态，较晚返回的旧响应直接丢弃。 */
  const generation = React.useRef(0)
  /** 在途的整页回读；手动刷新与轮询同时到达时合并成同一次请求。 */
  const inFlight = React.useRef<Promise<void> | null>(null)
  const appending = React.useRef(false)

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const load = React.useCallback(async (append: boolean, gen: number) => {
    const current = statusRef.current
    const offset = append ? current?.stocks.length ?? 0 : 0
    try {
      const next = await api.fetchMarketStatus(
        append ? 200 : Math.min(1000, Math.max(200, current?.stocks.length ?? 0)),
        offset,
      )
      if (!alive.current || gen !== generation.current) return
      setStatus((previous) => {
        const merged = append && previous !== null
          ? { ...next, stocks: [...previous.stocks, ...next.stocks] }
          : next
        statusRef.current = merged
        return merged
      })
      setError(null)
      setSelected((value) => {
        if (value !== '') return value
        return next.stocks.find((stock) => stock.state !== 'updated')?.securityId
          ?? next.stocks[0]?.securityId
          ?? ''
      })
    } catch (cause) {
      if (alive.current && gen === generation.current) setError(messageOf(cause))
    }
  }, [])

  const refresh = React.useCallback((append = false, force = false): Promise<void> => {
    if (!append) {
      const running = inFlight.current
      // 普通刷新与轮询合并到在途回读；提交/取消后的回读必须重新读取，否则会复用
      // 提交前发出、轮次尚未落盘的旧响应，界面就一直看不到新进度。
      if (running !== null && !force) return running
      const gen = ++generation.current
      let promise: Promise<void>
      promise = load(false, gen).finally(() => {
        if (inFlight.current === promise) inFlight.current = null
      })
      inFlight.current = promise
      return promise
    }
    if (appending.current) return Promise.resolve()
    appending.current = true
    const appendPage = async (): Promise<void> => {
      // 整页回读在途时先等它落地，再按最新已载入数量取下一页，避免两页重叠。
      const running = inFlight.current
      if (running !== null) await running
      await load(true, generation.current)
    }
    return appendPage().finally(() => {
      appending.current = false
    })
  }, [load])

  // 数据中心一直挂载着；切到本页签时必须重新核对，不能沿用进入前的旧状态。
  React.useEffect(() => {
    if (active) void refresh()
  }, [active, refresh])

  // 顶栏「刷新」只回读当前页：保留展开状态、选中证券与正在进行的更新轮次。
  useRefreshSignal(refreshSignal, active, () => { void refresh() })

  const run = status?.lastRun ?? null
  const runId = run?.runId
  const running = run?.status === 'running' || run?.status === 'queued'
  React.useEffect(() => {
    if (!active || !running) return
    const timer = window.setInterval(() => void refresh(), 2000)
    return () => window.clearInterval(timer)
  }, [active, running, refresh])

  React.useEffect(() => {
    setRunItemOffset(0)
  }, [runId])

  React.useEffect(() => {
    if (!active || runId === undefined) return
    let current = true
    setRunItemError(null)
    void api.fetchMarketUpdate(runId, 20, runItemOffset).then((result) => {
      if (current) setRunItems(result)
    }).catch((cause) => {
      if (current) setRunItemError(messageOf(cause))
    })
    return () => { current = false }
  }, [active, runId, run?.status, run?.done, runItemOffset])

  const send = React.useCallback(
    async (command: PendingCommand, retry = false): Promise<void> => {
      setBusy(true)
      setError(null)
      setNotice(null)
      try {
        const result = await recoverCommand(command.name, command.input, command.requestId, retry)
        if (!alive.current) return
        setPending(null)
        setNotice(typeof result.nextStep === 'string' ? result.nextStep : `${command.label}已提交。`)
        // 回执和轮次同事务落盘，提交后强制新读一次；不能复用提交前已在途的旧状态，
        // 否则旧响应没有活动轮次时，2 秒轮询不会启动，进度要等下次进页才出现。
        void refresh(false, true)
      } catch (cause) {
        if (!alive.current) return
        if (rejected(cause) || (cause instanceof ApiFailure && cause.code === 'state-conflict')) {
          setPending(null)
          setError(messageOf(cause))
        } else {
          setPending(command)
          setError('没有拿到更新的确定结果；可用原请求核对，不会重复启动相同采集。')
        }
      } finally {
        if (alive.current) setBusy(false)
      }
    },
    [refresh],
  )

  const startUpdate = (mode: 'manual' | 'retry', securityId?: string): void => {
    const label = securityId === undefined
      ? mode === 'retry' ? '重试未完成项' : '更新数据'
      : `更新 ${securityId}`
    const input: Record<string, string> = { mode }
    if (securityId !== undefined) {
      input.mode = 'single'
      input.securityId = securityId
    }
    const command: PendingCommand = {
      name: 'market.refresh',
      input,
      requestId: crypto.randomUUID(),
      label,
    }
    void send(command)
  }

  const cancel = async (): Promise<void> => {
    const run = status?.lastRun
    if (run === null || run === undefined) return
    setCancelling(true)
    setError(null)
    try {
      await recoverCommand(
        'market.cancel',
        { runId: run.runId },
        crypto.randomUUID(),
        false,
      )
      setNotice('已请求取消；已保存的结果保留，尚未开始的采集不再请求。')
      await refresh(false, true)
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      if (alive.current) setCancelling(false)
    }
  }

  const stocks = status?.stocks ?? []
  const pendingStocks = stocks.filter((stock) => stock.needsRetry)
  const visible = showAll ? stocks : pendingStocks
  const displayedItems = runItems?.run?.runId === runId ? runItems : null
  const pendingCount = status?.pendingCount ?? 0
  const retryCount = status?.retryCount ?? 0
  const retrySourceCount = status?.retrySources?.length ?? 0
  const retryLabel = retrySourceCount === 0 ? String(retryCount)
    : retryCount === 0 ? `${retrySourceCount} 项来源` : `${retryCount} 只、${retrySourceCount} 项来源`
  const canRetry = retryCount > 0 || retrySourceCount > 0
  const percent = progressPercent(run, pendingCount, status?.scopeCount ?? stocks.length)

  return (
    <div style={stack}>
      <section style={card}>
        <div style={cardHeader}>
          <span style={cardTitle}>数据中心</span>
          <span style={badge(running || canRetry ? 'warn' : 'ok')}>
            {running ? '更新进行中' : status === null ? '正在读取' : !canRetry ? '行情已覆盖'
              : retrySourceCount === 0 ? `待补齐或重试 ${retryCount} 只` : `待补齐或重试 ${retryLabel}`}
          </span>
          <span style={{ flex: 1 }} />
          <button type="button" style={button(true)} disabled={busy || running} onClick={() => startUpdate('manual')}>
            {running ? '更新进行中…' : '更新数据'}
          </button>
          <button type="button" style={button(false)} disabled={busy || !canRetry || running} onClick={() => startUpdate('retry')}>
            重试未完成（{retryLabel}）
          </button>
          {running ? (
            <button type="button" style={button(false, true)} disabled={cancelling || run?.cancelRequested} onClick={() => void cancel()}>
              {run?.cancelRequested ? '正在取消…' : '取消更新'}
            </button>
          ) : null}
        </div>
        <div style={note}>
          {status?.auto.window ?? '16:30–22:30 每小时补取'} · 仅补未完成数据，错过时点合并补一次，截止后仍可手动更新。
          时间均按北京时间显示。
        </div>
        {status === null ? null : (
          <div style={row}>
            <span style={note}>
              今日已执行 {status.auto.rounds.length} 轮自动补取
              {status.auto.rounds.some((round) => round.slot === 0) ? '（含启动补更）' : ''}
            </span>
            <span style={note}>{status.auto.reason ?? ''}</span>
            <span style={{ flex: 1 }} />
            <span style={note}>目标交易日 {status.targetTradeDate} · {status.targetSource === 'calendar' ? '交易日历' : '工作日回落'}</span>
            <span style={note}>更新范围：{status.scopeLabel}（{status.scopeCount} 只）</span>
          </div>
        )}
        {error === null ? null : <span role="alert" style={{ ...note, color: color.error }}>{error}</span>}
        {notice === null ? null : <span style={note} role="status">{notice}</span>}
        {pending === null ? null : (
          <div style={row}>
            <span style={note}>上一次{pending.label}没有拿到确定结果。</span>
            <button type="button" style={button(false)} disabled={busy} onClick={() => void send(pending, true)}>
              用原请求核对
            </button>
          </div>
        )}
      </section>

      {status === null ? null : (
        <>
          <section style={card} aria-label="分项状态">
            <div style={cardHeader}><span style={cardTitle}>分项覆盖与时效</span></div>
            <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 6 }}>
              {status.items.map((item) => (
                <li key={item.key} style={{ ...row, alignItems: 'flex-start' }}>
                  <span style={{ minWidth: 72, fontWeight: 600, fontSize: 13 }}>{item.label}</span>
                  <span style={badge(ITEM_TONES[item.state] ?? 'idle')}>{ITEM_LABELS[item.state] ?? item.state}</span>
                  <span style={{ ...note, flex: 1 }}>{item.message}</span>
                </li>
              ))}
            </ul>
            <div style={note}>数据来源：{status.sourceLabel}</div>
          </section>

          <section style={card} aria-label="本轮进度" data-market-run={runId}>
            <div style={cardHeader}>
              <span style={cardTitle}>本轮更新</span>
              {run === null ? <span style={note}>还没有更新记录</span> : (
                <>
                  <span style={badge(run.status === 'success' ? 'ok' : run.status === 'failed' ? 'error' : 'warn')}>
                    {RUN_LABELS[run.status] ?? run.status}
                  </span>
                  <span style={note}>开始 {beijingStamp(run.startedAt)}</span>
                </>
              )}
            </div>
            {run === null ? null : (
              <>
                <div style={{ height: 8, borderRadius: 999, background: 'var(--ds-hover)', overflow: 'hidden' }}>
                  <div style={{ height: '100%', width: `${percent}%`, background: color.accent }} />
                </div>
                <div style={row}>
                  <span style={note}>{run.done} / {run.total} 只</span>
                  <span style={note}>{run.status === 'running' ? phaseLabel(run.phase) : RUN_LABELS[run.status]}</span>
                  {run.currentSecurity === null ? null : <span style={{ ...note, ...mono }}>正在处理 {run.currentSecurity}</span>}
                  <span style={{ flex: 1 }} />
                  <span style={note}>成功 {Math.max(run.done - run.failed, 0)} · 失败 {run.failed} · 跳过 {run.skipped}</span>
                </div>
                {run.message === null ? null : <div style={note}>{run.message}</div>}
                {runItemError === null ? null : <div style={note} role="alert">{runItemError}</div>}
                {displayedItems !== null && displayedItems.items.length > 0 ? (
                  <>
                    <ul aria-label="本轮逐股结果">
                      {displayedItems.items.map((item) => (
                        <li key={item.securityId} style={note}>
                          {item.securityId} · {item.status === 'ok' ? '成功' : item.status === 'failed' ? '失败' : '无数据'}
                          {item.latestAfter === null ? '' : ` · ${item.latestAfter}`}
                          {item.message === null ? '' : ` · ${item.message}`}
                        </li>
                      ))}
                    </ul>
                    <div style={row}>
                      {runItemOffset === 0 ? null : (
                        <button type="button" style={button(false)} onClick={() => setRunItemOffset(Math.max(0, runItemOffset - 20))}>上一页结果</button>
                      )}
                      {displayedItems.itemsHasMore ? (
                        <button type="button" style={button(false)} onClick={() => setRunItemOffset(runItemOffset + 20)}>下一页结果</button>
                      ) : null}
                    </div>
                  </>
                ) : null}
              </>
            )}
            {status.turnover.windowDays === 0 ? null : (
              <div style={note}>
                日换手率窗口 {status.turnover.windowStart} — {status.turnover.windowEnd}
                {status.turnover.latestDate === null ? '：尚未取得' : `（最新 ${status.turnover.latestDate}，来源 ${status.turnover.source ?? '未知'}）`}：
                {status.turnover.pendingCount === 0 ? '已覆盖' : `仍有 ${status.turnover.pendingCount} 只待补齐，保留已有资料`}
              </div>
            )}
            {run === null || run.status !== 'running' ? (
              <span style={note}>最近一次：{run === null ? '无' : RUN_LABELS[run.status] ?? run.status}
                {run?.elapsedMs != null ? `，用时 ${(run.elapsedMs / 1000).toFixed(1)} 秒` : ''}
              </span>
            ) : null}
          </section>

          <section style={card} aria-label="逐股覆盖">
            <div style={cardHeader}>
              <span style={cardTitle}>逐股覆盖</span>
              <span style={{ flex: 1 }} />
              <button type="button" style={button(false)} onClick={() => setShowAll((value) => !value)}>
                {showAll ? '只看失败或未完成' : '显示全部证券'}
              </button>
            </div>
            <div style={{ overflowX: 'auto' }}>
              <table style={table}>
                <thead>
                  <tr>
                    <th style={th}>股票</th>
                    <th style={th}>状态</th>
                    <th style={th}>最新行情</th>
                    <th style={th}>来源</th>
                    <th style={th}>原因 / 失败</th>
                    <th style={th}>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((stock) => (
                    <tr key={stock.securityId}>
                      <td style={td}>
                        <strong>{stock.name || stock.code}</strong>
                        <div style={{ ...note, ...mono }}>{stock.securityId}</div>
                      </td>
                      <td style={td}><span style={badge(toneForState(stock.state))}>{STATE_LABELS[stock.state] ?? stock.state}</span></td>
                      <td style={td}>{stock.latestDate ?? '—'}</td>
                      <td style={td}>{stock.source ?? '暂无行情来源'}</td>
                      <td style={{ ...td, maxWidth: 320 }}>
                        <div style={note}>{stock.reason ?? ''}</div>
                        {stock.turnoverPending ? <div style={note}>换手率待补齐</div> : null}
                        {stock.lastError === null ? null : <div style={{ ...note, color: color.error }}>{stock.lastError}</div>}
                      </td>
                      <td style={td}>
                        <button type="button" style={button(false)} disabled={busy || running} onClick={() => startUpdate('manual', stock.securityId)}>
                          更新
                        </button>
                      </td>
                    </tr>
                  ))}
                  {visible.length === 0 ? (
                    <tr>
                      <td style={td} colSpan={6}>
                        <span style={note}>
                          {stocks.length === 0
                            ? '更新范围内暂无股票：成功导入后，这里显示覆盖与失败结果。'
                            : '暂无失败或未完成的股票更新结果。'}
                        </span>
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
            {status.stocksHasMore ? (
              <div style={row}>
                <span style={note}>已载入 {stocks.length} / {status.stockTotal} 只</span>
                <span style={{ flex: 1 }} />
                <button type="button" style={button(false)} disabled={busy} onClick={() => void refresh(true)}>
                  加载更多证券
                </button>
              </div>
            ) : (
              <span style={note}>已载入全部 {status.stockTotal} 只。</span>
            )}
          </section>

          <section style={card} aria-label="更新记录">
            <div style={cardHeader}><span style={cardTitle}>更新记录</span></div>
            {status.history.length === 0 ? <span style={note}>暂无更新记录。</span> : (
              <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 4 }}>
                {status.history.map((entry) => (
                  <li key={entry.runId} style={row}>
                    <span style={note}>{beijingStamp(entry.finishedAt ?? entry.startedAt)}</span>
                    <span style={badge(entry.status === 'success' ? 'ok' : entry.status === 'failed' ? 'error' : 'warn')}>
                      {RUN_LABELS[entry.status] ?? entry.status}
                    </span>
                    <span style={note}>成功 {Math.max(entry.done - entry.failed, 0)} / 失败 {entry.failed}</span>
                    <span style={{ ...note, flex: 1 }}>{entry.message ?? ''}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section style={card} aria-label="区间统计入口">
            <div style={cardHeader}>
              <span style={cardTitle}>业务统计</span>
              <select value={selected} onChange={(event) => setSelected(event.target.value)} aria-label="选择统计证券">
                {stocks.map((stock) => (
                  <option key={stock.securityId} value={stock.securityId}>
                    {stock.name || stock.code} {stock.securityId}
                  </option>
                ))}
              </select>
            </div>
            {selected === '' ? <span style={note}>更新范围内暂无证券。</span> : <MarketStats securityId={selected} compact />}
          </section>
        </>
      )}
    </div>
  )
}

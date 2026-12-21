/**
 * 数据中心：行情覆盖、异常、本轮进度与更新操作。
 *
 * 更新命令只负责登记业务操作；界面按轮次读取真实进度与覆盖，不把「采集结束」
 * 显示成「数据完整」。重复点击不会启动相同共享更新。
 * @module client/market-workspace
 */

import * as React from 'react'
import { BannerContext } from './feedback-banner.tsx'

import type {
  MarketExceptionGroup,
  MarketRun,
  MarketStatusView,
  MarketStockStatus,
} from '../contracts/api.ts'
import * as api from './api.ts'
import { ApiFailure } from './api.ts'
import { recoverCommand, rejected } from './commands.ts'
import { messageOf } from './error.ts'
import { marketSourceMessage } from './market-labels.ts'
import { useRefreshSignal } from './refresh-signal.ts'
import { badge, button, card, cardTitle, errorText, list, note, row, stack, textButton } from './theme.ts'
import { formatTime, readFailure } from './time.ts'

const STATUS = {
  covered: { label: '成功', tone: 'ok' },
  pending: { label: '待补齐', tone: 'warn' },
  unconfirmed: { label: '状态待确认', tone: 'idle' },
} as const

const SHARED_LABELS = { calendar: '交易日历', marketStatus: '证券状态', securities: '证券名单' }
const EXCEPTION_LIMIT = 6
const GENERIC_REASONS = new Set(['暂无行情', '未补齐，状态待确认', '缺行情且状态无法确认（未补齐，状态待确认）'])

function coverageOf(stock: MarketStockStatus): keyof typeof STATUS {
  if (stock.coverageGroup !== undefined) {
    return Object.hasOwn(STATUS, stock.coverageGroup) ? stock.coverageGroup : 'unconfirmed'
  }
  // 旧 Core 的分组依据限于本页已读到的字段。
  if (stock.state !== 'pending' && stock.state !== 'updated' && stock.state !== 'suspended') return 'unconfirmed'
  return stock.needsRetry || stock.state === 'pending' ? 'pending' : 'covered'
}

function coverageBadge(group: keyof typeof STATUS): React.ReactElement {
  const { label, tone } = STATUS[group]
  return <span style={badge(tone)}>{label}</span>
}

function stockName(stock: { name: string; code: string }): string {
  return stock.name ? `${stock.name}（${stock.code}）` : stock.code
}

function exceptionReason(stock: MarketStockStatus, group: MarketExceptionGroup): string {
  if (group === 'unconfirmed') return '交易状态待确认'
  const reason = stock.reason
  if (reason?.startsWith('最新行情')) return '尚未覆盖目标交易日'
  if (reason !== null && reason !== '暂无行情') {
    return marketSourceMessage(reason.split(/[：；。]/, 1)[0] ?? reason)
  }
  if (stock.latestDate === null) return '日线待补齐'
  return stock.turnoverPending ? '日换手率待补齐' : '上次更新失败'
}

export function phaseLabel(phase: string): string {
  if (phase === 'securities') return '正在更新证券名单'
  if (phase === 'calendar') return '正在读取交易日历'
  if (phase === 'status') return '正在读取证券状态'
  if (phase === 'quotes') return '正在更新日线'
  if (phase === 'turnover') return '正在补取日换手率'
  if (phase === 'finish') return '正在按实际覆盖收尾'
  return '正在准备更新'
}

export function settledRunLabel(run: MarketRun): string {
  if (run.status === 'cancelled') return '更新已取消，已保存的数据保留。'
  if (run.scope === 'securities' && run.status === 'success') return '证券名单已更新。'
  if (run.scope === 'securities' && run.status === 'partial') return '部分市场更新失败，继续使用上一份有效名单。'
  if (run.status === 'failed') return '本轮更新失败，已保留可用数据。'
  if (run.status === 'partial') {
    return run.failed > 0
      ? `本轮已处理 ${run.done} 只，${run.failed} 只更新遇到问题，已保留可用数据。`
      : '本轮更新结束，仍有数据待补齐。'
  }
  if (run.status !== 'success') return '本轮更新状态待确认。'
  return run.done > 0 ? `本轮更新完成，已处理 ${run.done} 只。` : '本轮更新完成，无需逐股补取。'
}

interface ExceptionPage {
  group: MarketExceptionGroup
  offset: number
}

interface PendingCommand {
  name: string
  input: Record<string, string>
  requestId: string
  label: string
}

function ResearchMarketSetting() {
  const [enabled, setEnabled] = React.useState<boolean | null>(null)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  React.useEffect(() => {
    let live = true
    void api.researchMarketSetting().then(value => { if (live) setEnabled(value.enabled) })
      .catch(cause => { if (live) setError(messageOf(cause)) })
    return () => { live = false }
  }, [])
  return <label style={row} title="只影响会话中的 AI 请求，人工刷新和后台自动更新保持原设置">
    <input type="checkbox" checked={enabled === true} disabled={busy || enabled === null}
      onChange={async event => {
        setBusy(true)
        setError('')
        try { setEnabled((await api.researchMarketSetting(event.target.checked)).enabled) }
        catch (cause) { setError(messageOf(cause)) }
        finally { setBusy(false) }
      }} />
    允许 AI 按需补取行情{error && <span role="alert" style={errorText}>{error}</span>}
  </label>
}

export interface MarketWorkspaceProps {
  /** 工作区是否可见；隐藏时不发读取请求。 */
  active: boolean
  /** 顶栏「刷新」的一次性回读信号：变化且本页可见时重读行情覆盖与轮次。 */
  refreshSignal?: number
  onGoImport: () => void
  onRun?: (run: MarketRun | null) => void
}

export function MarketWorkspace({ active, refreshSignal = 0, onGoImport, onRun }: MarketWorkspaceProps): React.ReactElement {
  const [status, setStatus] = React.useState<MarketStatusView | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [readError, setReadError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [cancelling, setCancelling] = React.useState(false)
  const notify = React.useContext(BannerContext)
  const [pending, setPending] = React.useState<PendingCommand | null>(null)
  const alive = React.useRef(true)
  const lastRead = React.useRef<string | null>(null)
  const statusRef = React.useRef<MarketStatusView | null>(null)
  /** 每次整页回读递增；只在最新一代响应上落状态，较晚返回的旧响应直接丢弃。 */
  const generation = React.useRef(0)
  /** 在途的整页回读；手动刷新与轮询同时到达时合并成同一次请求。 */
  const inFlight = React.useRef<{ page: ExceptionPage | null; promise: Promise<void> } | null>(null)

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const load = React.useCallback(async (page: ExceptionPage | null, gen: number) => {
    try {
      const next = await api.fetchMarketStatus(page === null ? 1 : EXCEPTION_LIMIT, page?.offset, page?.group)
      if (!alive.current || gen !== generation.current) return
      lastRead.current = new Date().toISOString()
      statusRef.current = next
      setStatus(next)
      onRun?.(next.lastRun)
      setReadError(null)
    } catch (cause) {
      if (alive.current && gen === generation.current) setReadError(messageOf(cause))
    }
  }, [onRun])

  const refresh = React.useCallback((force = false, page?: ExceptionPage): Promise<void> => {
    const current = inFlight.current
    const previous = statusRef.current
    const lastPage = previous?.stockGroup === undefined ? null : {
      group: previous.stockGroup, offset: previous.stockOffset,
    }
    const target = page ?? (current === null ? lastPage : current.page)
    // 普通刷新与轮询合并。同一页的提交/取消后回读必须晚于命令生效。
    if (!force && current !== null && current.page?.group === target?.group &&
        current.page?.offset === target?.offset) return current.promise
    const gen = ++generation.current
    const promise = load(target, gen).finally(() => {
      if (inFlight.current?.promise === promise) inFlight.current = null
    })
    inFlight.current = { page: target, promise }
    return promise
  }, [load])

  // 数据中心一直挂载着；切到本页签时必须重新核对，不能沿用进入前的旧状态。
  React.useEffect(() => {
    if (active) void refresh()
  }, [active, refresh])

  // 顶栏刷新保留正在浏览的异常组及页码。
  useRefreshSignal(refreshSignal, active, () => { void refresh() })

  const run = status?.lastRun ?? null
  const running = run?.status === 'running' || run?.status === 'queued'
  React.useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh()
    }, running ? 2000 : 15_000)
    return () => window.clearInterval(timer)
  }, [active, running, refresh])

  const send = React.useCallback(
    async (command: PendingCommand, retry = false): Promise<void> => {
      setBusy(true)
      setError(null)
      try {
        const result = await recoverCommand(command.name, command.input, command.requestId, retry)
        if (!alive.current) return
        setPending(null)
        if (result.status === 'up-to-date') notify('本轮无需补取。')
        // 回执和轮次同事务落盘，提交后强制新读一次；不能复用提交前已在途的旧状态，
        // 否则旧响应没有活动轮次时，2 秒轮询不会启动，进度要等下次进页才出现。
        await refresh(true)
      } catch (cause) {
        if (!alive.current) return
        if (rejected(cause) || (cause instanceof ApiFailure && cause.code === 'state-conflict')) {
          setPending(null)
          setError(messageOf(cause))
        } else {
          setPending(command)
        }
      } finally {
        if (alive.current) setBusy(false)
      }
    },
    [refresh, notify],
  )

  const startUpdate = (mode: 'manual' | 'retry', label: string): void => {
    const command: PendingCommand = {
      name: 'market.refresh',
      input: { mode },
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
      await refresh(true)
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      if (alive.current) setCancelling(false)
    }
  }

  const stocks = status?.stocks ?? []
  const counts = status?.coverageCounts
  const stockTotal = status?.stockTotal ?? 0
  const retryCount = status?.retryCount ?? 0
  const sharedKeys = status?.retrySources ?? []
  const shared = sharedKeys.map((source) => SHARED_LABELS[source] ?? '共享行情数据')
  const retryLabel = retryCount > 0 ? '重试待补齐' : shared.length === 1 ? '补齐' + shared[0] : '补齐共享数据'
  const updateBlocked = busy || running || pending !== null

  return (
    <div style={stack} className="ds-market-workspace">
      <header className="ds-market-header">
        <div style={stack}>
          <h2 className="ds-work-area-title">
            {status === null ? (readError === null ? '正在读取数据中心' : '暂时无法读取数据中心')
              : stockTotal === 0 ? '还没有可更新的证券'
              : counts === undefined ? '当前运行的 Core 尚未提供覆盖汇总'
              : <>截至 <span>{status.targetTradeDate}</span>，<span>{stockTotal} 只中 {counts.covered} 只已覆盖</span>
                  {counts.pending > 0 ? <>，<span>{counts.pending} 只待补齐</span></> : null}
                  {counts.unconfirmed > 0 ? <>，<span>{counts.unconfirmed} 只状态待确认</span></> : null}
                </>}
          </h2>
          {counts !== undefined && stockTotal > 0 ? (
            <div className="ds-market-meter" aria-hidden="true">
              {(Object.keys(counts) as Array<keyof typeof STATUS>).map((group) =>
                counts[group] === 0 ? null : <span key={group} data-coverage={group} style={{ flexGrow: counts[group] }} />,
              )}
            </div>
          ) : null}
        </div>
        <div className="ds-market-actions" style={row}>
          <ResearchMarketSetting />
          {status === null ? null : (
            <button type="button" style={button(true)} disabled={updateBlocked} onClick={() => startUpdate('manual', '更新数据')}>
              更新数据
            </button>
          )}
          {status !== null && stockTotal === 0 ? (
            <button type="button" style={button(false)} onClick={onGoImport}>去导入证券</button>
          ) : null}
          {running ? (
            <button type="button" style={button(false)} disabled={cancelling || run?.cancelRequested} onClick={() => void cancel()}>
              {run?.cancelRequested ? '正在取消…' : '取消更新'}
            </button>
          ) : null}
        </div>
      </header>

      {readError === null ? null : <p role="alert" style={errorText}>
        读取失败。{readFailure(marketSourceMessage(readError), lastRead.current)}{' '}
        <button type="button" style={textButton} onClick={() => void refresh()}>重新读取</button>
      </p>}
      {error === null ? null : <p role="alert" style={errorText}>{marketSourceMessage(error)}</p>}
      {pending === null ? null : (
        <div style={row}>
          <span style={note} role="alert">上一次{pending.label}的结果待确认。</span>
          <button type="button" style={button(false)} disabled={busy} onClick={() => void send(pending, true)}>用原请求核对</button>
        </div>
      )}

      {status === null ? null : (
        <>
          <section style={{ ...card, display: 'grid' }} className="ds-market-overview" aria-label="数据状态">
            <section aria-label="异常" style={stack}>
              <h3 style={cardTitle}>异常</h3>
              {stockTotal === 0 ? <span style={note}>导入证券后，在这里查看行情覆盖。</span>
                : counts !== undefined && counts.pending + counts.unconfirmed === 0 && shared.length === 0
                  ? <span style={note}>没有待补齐的证券。</span> : null}
              {retryCount > 0 || shared.length > 0 ? (
                <div className="ds-market-exception" data-coverage="pending" style={stack}>
                  <div style={{ ...row, justifyContent: 'space-between' }}>
                    <strong>{retryCount > 0 ? '可重试 ' + retryCount + ' 只' : shared.join('、') + '待补齐'}</strong>
                    <button type="button" style={button(false)} disabled={updateBlocked} onClick={() => startUpdate('retry', retryLabel)}>
                      {retryLabel}
                    </button>
                  </div>
                  {retryCount > 0 && shared.length > 0 ? <span style={note}>同时补齐{shared.join('、')}。</span> : null}
                </div>
              ) : null}
              {(['pending', 'unconfirmed'] as const).map((group) => {
                const preview = status.exceptions?.[group] ?? stocks.filter((stock) => coverageOf(stock) === group)
                const total = counts?.[group] ?? preview.length
                if (total === 0) return null
                const paged = status.stockGroup === group
                const offset = paged ? status.stockOffset : 0
                const visible = paged ? stocks : preview.slice(0, EXCEPTION_LIMIT)
                const more = paged ? status.stocksHasMore : total > visible.length
                return (
                  <div className="ds-market-exception" data-coverage={group} key={group} style={stack}>
                    <strong>{STATUS[group].label} {total} 只</strong>
                    <ul style={list}>
                      {visible.map((stock) => {
                        const reason = exceptionReason(stock, group)
                        const details = [...new Set([stock.reason, stock.lastError].filter(
                          (value): value is string => value !== null && value !== '' && value !== reason && !GENERIC_REASONS.has(value),
                        ))].join('。')
                        return (
                          <li key={stock.securityId} className="ds-market-exception-stock">
                            <strong>{stockName(stock)}</strong>
                            <span style={note}>{stock.latestDate === null ? '暂无行情'
                              : <>行情截至 <time dateTime={stock.latestDate}>{stock.latestDate}</time></>}</span>
                            <span style={note}>{reason}
                              {group === 'unconfirmed' && stock.needsRetry ? ' · 行情缺项可重试' : null}</span>
                            {details === '' ? null : (
                              <details className="ds-market-exception-reason" style={note}>
                                <summary>查看原因</summary>
                                <div>{marketSourceMessage(details)}</div>
                              </details>
                            )}
                          </li>
                        )
                      })}
                    </ul>
                    {offset > 0 || more ? (
                      <div style={row}>
                        {offset > 0 ? (
                          <button type="button" style={textButton} aria-label={`上一页${STATUS[group].label}`}
                            onClick={() => void refresh(false, { group, offset: Math.max(0, offset - EXCEPTION_LIMIT) })}>上一页</button>
                        ) : null}
                        {more ? (
                          <button type="button" style={textButton} aria-label={`下一页${STATUS[group].label}`}
                            onClick={() => void refresh(false, { group, offset: offset + EXCEPTION_LIMIT })}>
                            {offset === 0 ? '查看更多' : '下一页'}
                          </button>
                        ) : null}
                        <span style={note}>{offset + 1}–{offset + visible.length} / {total}</span>
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </section>
            <section aria-label="分项状态" style={stack}>
              <h3 style={cardTitle}>分项覆盖与时效</h3>
              <table className="ds-market-coverage" aria-label="分项覆盖与时效">
                <tbody>
                  {status.items.map((item) => {
                    const blocked = sharedKeys.some((key) => key === item.key)
                    const group = blocked || item.state === 'partial' || item.state === 'failed'
                      ? 'pending' : item.state === 'ok' ? 'covered' : 'unconfirmed'
                    const message = item.key === 'calendar'
                      ? blocked ? '部分月份的交易日历待补齐' : '目标交易日 ' + status.targetTradeDate
                      : item.key === 'turnover' && group === 'covered' ? '换手率窗口已覆盖' : item.message
                    return <tr key={item.key}>
                      <th scope="row">{marketSourceMessage(item.label)}</th>
                      <td>{coverageBadge(group)}</td>
                      <td style={note}>{marketSourceMessage(message)}</td>
                    </tr>
                  })}
                </tbody>
              </table>
              <details className="ds-work-area-details">
                <summary>说明</summary>
                <p style={note}>{marketSourceMessage(status.scopeLabel)}。目标交易日按{status.targetSource === 'calendar' ? '交易日历' : '工作日回落'}计算。
                  已覆盖包含确认全天停牌的证券。</p>
                {status.items.filter((item) => item.key === 'calendar' || item.key === 'turnover').map((item) => (
                  <p key={item.key} style={note}>{marketSourceMessage(item.message)}</p>
                ))}
                {status.turnover.windowDays > 0 ? (
                  <p style={note}>换手率窗口 {status.turnover.windowStart} 至 {status.turnover.windowEnd}。
                    {status.turnover.latestDate ? '最新 ' + status.turnover.latestDate : '尚未取得'}。</p>
                ) : null}
                <details className="ds-work-area-details">
                  <summary>技术详情</summary>
                  <p style={note}>数据来源：{status.sourceLabel}</p>
                  {status.turnover.source ? <p style={note}>换手率来源：{status.turnover.source}</p> : null}
                </details>
              </details>
            </section>
          </section>

          <footer className="ds-market-update-summary" style={note}>
            <div style={note} aria-label="自动补取">
              {status.auto.enabled ? status.auto.window : '自动补取已关闭'} · 今日 {status.auto.rounds.length} 轮
            </div>
            <div role="status" style={note} className="ds-market-run-summary">
              {busy ? '正在提交更新…' : running && run !== null ? (
                <>
                  {run.cancelRequested ? '正在取消更新' : run.status === 'queued' ? '更新已排队' : phaseLabel(run.phase)}
                  {run.total > 0 ? <> · 已处理 {run.done} / {run.total} 只</> : null}
                  {run.currentSecurity ? <> · {stockName({
                    name: run.currentSecurityName ?? '', code: run.currentSecurity.split('.')[0]!,
                  })}</> : null}
                </>
              ) : run === null ? null : (
                <>{run.finishedAt ? <time dateTime={run.finishedAt}>{formatTime(run.finishedAt)} · </time> : null}
                  {settledRunLabel(run)}</>
              )}
            </div>
            {running && run !== null && run.total > 0 ? (
              <progress className="ds-market-run-progress" aria-label="本轮更新进度" value={run.done} max={run.total} />
            ) : null}
            <div>更新时间均按北京时间显示。</div>
          </footer>
        </>
      )}
    </div>
  )
}

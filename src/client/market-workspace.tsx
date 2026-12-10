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
  MarketStockStatus,
  MarketUpdateView,
} from '../contracts/api.ts'
import * as api from './api.ts'
import { ApiFailure } from './api.ts'
import { recoverCommand, rejected } from './commands.ts'
import { messageOf } from './error.ts'
import { marketSourceMessage } from './market-labels.ts'
import { useRefreshSignal } from './refresh-signal.ts'
import { badge, button, card, cardTitle, errorText, list, note, row, stack, textButton } from './theme.ts'
import { beijingStamp } from './time.ts'

const STATUS = {
  covered: { label: '成功', tone: 'ok' },
  pending: { label: '待补齐', tone: 'warn' },
  unconfirmed: { label: '状态待确认', tone: 'idle' },
} as const

/** 覆盖条固定按这个顺序拼接，避免跟着后端字段顺序变化。 */
const METER_ORDER = ['covered', 'pending', 'unconfirmed'] as const

const SHARED_LABELS = { calendar: '交易日历', marketStatus: '股票状态' }
const STOCK_PAGE = 20
const EXCEPTION_LIMIT = 6

const RUN_LABELS: Record<string, string> = {
  queued: '已排队',
  running: '进行中',
  success: '成功',
  partial: '待补齐',
  failed: '待补齐',
  cancelled: '已取消',
}

function coverageOf(stock: MarketStockStatus): keyof typeof STATUS {
  if (stock.coverageGroup !== undefined) return stock.coverageGroup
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

function stockReason(stock: MarketStockStatus): string {
  const reason = [stock.turnoverPending ? '日换手率待补齐' : '', stock.lastError, stock.reason]
  return marketSourceMessage([...new Set(reason.filter(Boolean))].join('。'))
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
  onGoImport: () => void
}

export function MarketWorkspace({ active, refreshSignal = 0, onGoImport }: MarketWorkspaceProps): React.ReactElement {
  const [status, setStatus] = React.useState<MarketStatusView | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [readError, setReadError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [cancelling, setCancelling] = React.useState(false)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState<PendingCommand | null>(null)
  const [runOpen, setRunOpen] = React.useState(false)
  const stockDetails = React.useRef<HTMLDetailsElement | null>(null)
  const [runItems, setRunItems] = React.useState<MarketUpdateView | null>(null)
  const [runItemOffset, setRunItemOffset] = React.useState(0)
  const [runItemError, setRunItemError] = React.useState<string | null>(null)
  const alive = React.useRef(true)
  const statusRef = React.useRef<MarketStatusView | null>(null)
  /** 每次整页回读递增；只在最新一代响应上落状态，较晚返回的旧响应直接丢弃。 */
  const generation = React.useRef(0)
  /** 在途的整页回读；手动刷新与轮询同时到达时合并成同一次请求。 */
  const inFlight = React.useRef<{ offset: number; promise: Promise<void> } | null>(null)

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const load = React.useCallback(async (offset: number, gen: number) => {
    try {
      let next = await api.fetchMarketStatus(STOCK_PAGE, offset)
      if (offset > 0 && offset >= next.stockTotal && gen === generation.current) {
        const last = Math.max(0, Math.ceil(next.stockTotal / STOCK_PAGE) - 1)
        next = await api.fetchMarketStatus(STOCK_PAGE, last * STOCK_PAGE)
      }
      if (!alive.current || gen !== generation.current) return
      statusRef.current = next
      setStatus(next)
      setReadError(null)
    } catch (cause) {
      if (alive.current && gen === generation.current) setReadError(messageOf(cause))
    }
  }, [])

  const refresh = React.useCallback((force = false, offset?: number): Promise<void> => {
    const current = inFlight.current
    const target = offset ?? current?.offset ?? statusRef.current?.stockOffset ?? 0
    // 普通刷新与轮询合并。同一页的提交/取消后回读必须晚于命令生效。
    if (!force && current?.offset === target) return current.promise
    const gen = ++generation.current
    const promise = load(target, gen).finally(() => {
      if (inFlight.current?.promise === promise) inFlight.current = null
    })
    inFlight.current = { offset: target, promise }
    return promise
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
    if (!active || !runOpen || runId === undefined) return
    let current = true
    setRunItemError(null)
    void api.fetchMarketUpdate(runId, 20, runItemOffset).then((result) => {
      if (current) setRunItems(result)
    }).catch((cause) => {
      if (current) setRunItemError(messageOf(cause))
    })
    return () => { current = false }
  }, [active, runOpen, runId, run?.status, run?.done, runItemOffset, refreshSignal])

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
        void refresh(true)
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

  const startUpdate = (mode: 'manual' | 'retry', label: string, securityId?: string): void => {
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
  const displayedItems = runItems?.run?.runId === runId ? runItems : null
  const start = status?.stockOffset ?? 0
  const byId = new Map(stocks.map((stock) => [stock.securityId, stock]))
  const displaySecurity = (id: string, name?: string | null): string => {
    const stock = byId.get(id)
    return stock === undefined ? stockName({ name: name ?? '', code: id.split('.')[0]! }) : stockName(stock)
  }
  const expandStocks = (): void => {
    if (stockDetails.current === null) return
    stockDetails.current.open = true
    stockDetails.current.querySelector('summary')?.focus()
  }

  return (
    <div style={stack} className="ds-market-workspace">
      <header className="ds-market-header">
        <div style={stack}>
          <div style={note}>数据中心</div>
          <h2 className="ds-work-area-title">
            {running && run !== null ? (
              <>{run.status === 'queued' ? '行情更新已排队' : phaseLabel(run.phase)}
                {run.total > 0 ? <>，<span>已处理 {run.done} / {run.total} 只</span></> : null}</>
            ) : status === null ? (readError === null ? '正在读取数据中心' : '暂时无法读取数据中心')
              : stockTotal === 0 ? '还没有可更新的证券'
              : counts === undefined ? '当前运行的 Core 尚未提供覆盖汇总'
              : <>截至 <span>{status.targetTradeDate}</span>，<span>{stockTotal} 只中 {counts.covered} 只已覆盖</span>
                  {counts.pending > 0 ? <>，<span>{counts.pending} 只待补齐</span></> : null}
                  {counts.unconfirmed > 0 ? <>，<span>{counts.unconfirmed} 只状态待确认</span></> : null}
                </>}
          </h2>
          {status === null || stockTotal === 0 ? null : (
            <div className="ds-market-meta" style={{ ...row, ...note }}>
              <span>更新范围 {stockTotal} 只</span>
              {run?.finishedAt ? <span>最近更新 {beijingStamp(run.finishedAt)}</span> : null}
              {running && run?.currentSecurity ? <span>正在处理 {displaySecurity(run.currentSecurity, run.currentSecurityName)}</span> : null}
              {running ? <span>覆盖范围显示最近一次读取结果</span> : null}
            </div>
          )}
          {!running && counts !== undefined && stockTotal > 0 ? (
            <div className="ds-market-meter" aria-hidden="true">
              {METER_ORDER.map((group) =>
                counts[group] === 0 ? null : <span key={group} data-coverage={group} style={{ flexGrow: counts[group] }} />,
              )}
            </div>
          ) : null}
        </div>
        <div className="ds-market-actions" style={row}>
          {status === null ? null : stockTotal === 0 ? (
            <button type="button" style={button(false)} onClick={onGoImport}>去导入股票</button>
          ) : (
            <button type="button" style={button(true)} disabled={updateBlocked} onClick={() => startUpdate('manual', '更新数据')}>
              {running ? '更新进行中…' : '更新数据'}
            </button>
          )}
          {running ? (
            <button type="button" style={button(false)} disabled={cancelling || run?.cancelRequested} onClick={() => void cancel()}>
              {run?.cancelRequested ? '正在取消…' : '取消更新'}
            </button>
          ) : null}
        </div>
      </header>

      {readError === null ? null : <p role="alert" style={errorText}>
        {status === null ? '读取失败。' : '读取失败，显示上次结果。'}{marketSourceMessage(readError)}{' '}
        <button type="button" style={textButton} onClick={() => void refresh()}>重新读取</button>
      </p>}
      {error === null ? null : <p role="alert" style={errorText}>{marketSourceMessage(error)}</p>}
      {notice === null ? null : <p style={note} role="status">{marketSourceMessage(notice)}</p>}
      {pending === null ? null : (
        <div style={row}>
          <span style={note}>上一次{pending.label}时没有拿到确定结果。</span>
          <button type="button" style={button(false)} disabled={busy} onClick={() => void send(pending, true)}>用原请求核对</button>
        </div>
      )}

      {status === null ? null : (
        <>
          <section style={{ ...card, display: 'grid' }} className="ds-market-overview" aria-label="数据状态">
            <section aria-label="异常" style={stack}>
              <h3 style={cardTitle}>异常</h3>
              {stockTotal === 0 ? <span style={note}>导入股票后，在这里查看行情覆盖。</span>
                : counts !== undefined && counts.pending + counts.unconfirmed === 0 && shared.length === 0
                  ? <span style={note}>没有待补齐的证券。</span> : null}
              {retryCount === 0 && shared.length > 0 ? (
                <div className="ds-market-block" data-coverage="pending" style={stack}>
                  <div className="ds-market-block-head">
                    <strong>{shared.join('、')}待补齐</strong>
                    <button type="button" style={button(false)} disabled={updateBlocked} onClick={() => startUpdate('retry', retryLabel)}>
                      {retryLabel}
                    </button>
                  </div>
                </div>
              ) : null}
              {(['pending', 'unconfirmed'] as const).map((group) => {
                const preview = status.exceptions?.[group] ?? stocks.filter((stock) => coverageOf(stock) === group)
                const total = counts?.[group]
                if ((total ?? preview.length) === 0) return null
                const shown = preview.slice(0, EXCEPTION_LIMIT)
                const reasons = shown.map((stock) => stockReason(stock) || STATUS[group].label)
                // 同一组里原因通常一致：只写一遍，逐股只列名称，省掉整列重复文字。
                const sharedReason = reasons.every((reason) => reason === reasons[0]) ? reasons[0] : null
                return (
                  <div className="ds-market-block" data-coverage={group} key={group} style={stack}>
                    <div className="ds-market-block-head">
                      <strong>{STATUS[group].label}{total === undefined ? '' : ` ${total} 只`}</strong>
                      {group === 'pending' && (retryCount > 0 || shared.length > 0) ? (
                        <button type="button" style={button(false)} disabled={updateBlocked} onClick={() => startUpdate('retry', retryLabel)}>
                          {retryLabel}
                        </button>
                      ) : null}
                    </div>
                    {sharedReason === null ? null : <span style={note}>{sharedReason}</span>}
                    {group === 'pending' && retryCount > 0 && shared.length > 0
                      ? <span style={note}>同时补齐{shared.join('、')}。</span> : null}
                    <ul style={list}>
                      {shown.map((stock) => (
                        <li key={stock.securityId} className="ds-market-block-stock">
                          <strong>{stockName(stock)}</strong>
                          {sharedReason === null ? <span style={note}>{stockReason(stock) || STATUS[group].label}</span> : null}
                          {group === 'unconfirmed' && stock.needsRetry
                            ? <span style={note}>本轮可重试该证券的行情缺项。</span> : null}
                        </li>
                      ))}
                    </ul>
                    {(total ?? preview.length) > EXCEPTION_LIMIT ? (
                      <button type="button" style={{ ...textButton, alignSelf: 'flex-start' }} onClick={expandStocks}>查看逐股结果</button>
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
                      <th scope="row">{item.label}</th>
                      <td>{coverageBadge(group)}</td>
                      <td style={note}>{marketSourceMessage(message)}</td>
                    </tr>
                  })}
                </tbody>
              </table>
            </section>
            <details className="ds-work-area-details ds-market-note">
              <summary>说明</summary>
              <p style={note}>{status.scopeLabel}。目标交易日按{status.targetSource === 'calendar' ? '交易日历' : '工作日回落'}计算。
                已覆盖包含确认全天停牌的证券。</p>
              <p style={note}>{status.auto.window}。今日已执行 {status.auto.rounds.length} 轮自动补取。
                {marketSourceMessage(status.auto.reason ?? '')}</p>
              {status.turnover.windowDays > 0 ? (
                <p style={note}>换手率窗口 {status.turnover.windowStart} 至 {status.turnover.windowEnd}。
                  {status.turnover.latestDate ? '最新 ' + status.turnover.latestDate : '尚未取得'}。</p>
              ) : null}
              <details className="ds-work-area-details ds-market-tech">
                <summary>技术详情</summary>
                <p style={note}>数据来源：{status.sourceLabel}</p>
                {status.turnover.source ? <p style={note}>换手率来源：{status.turnover.source}</p> : null}
              </details>
            </details>
          </section>

          {stockTotal > 0 ? (
            <details ref={stockDetails} style={card} className="ds-work-area-details ds-disclosure">
              <summary>逐股结果 · {stockTotal} 只</summary>
              <div style={stack} className="ds-market-detail-body">
                {stockTotal > STOCK_PAGE ? (
                  <div className="ds-pager">
                    <button type="button" disabled={start === 0}
                      onClick={() => void refresh(false, Math.max(0, start - STOCK_PAGE))}>上一页</button>
                    <button type="button" disabled={!status.stocksHasMore}
                      onClick={() => void refresh(false, start + STOCK_PAGE)}>下一页</button>
                    <span style={note}>第 {start + 1}–{Math.min(start + STOCK_PAGE, stockTotal)} 只，异常优先</span>
                  </div>
                ) : <span style={note}>第 1–{stockTotal} 只，异常优先</span>}
                <ul style={list}>
                  {stocks.map((stock) => (
                    <li key={stock.securityId} className="ds-market-stock-detail">
                      <strong>{stockName(stock)}</strong>
                      {coverageBadge(coverageOf(stock))}
                      <span style={note}>{stock.latestDate ?? '暂无行情日期'}</span>
                      <span style={note}>{stockReason(stock)}</span>
                      {stock.needsRetry ? <span style={note}>可重试</span> : null}
                      <button type="button" className="ds-quiet" disabled={updateBlocked}
                        aria-label={'更新' + stockName(stock)}
                        onClick={() => startUpdate('manual', '更新' + stockName(stock), stock.securityId)}>更新</button>
                    </li>
                  ))}
                </ul>
              </div>
            </details>
          ) : null}

          <details style={card} className="ds-work-area-details ds-disclosure" onToggle={(event) => setRunOpen(event.currentTarget.open)}>
            <summary>更新记录</summary>
            <div style={stack} className="ds-market-detail-body" data-market-run={runId}>
              <h3 style={cardTitle}>本轮更新</h3>
              {run === null ? <span style={note}>暂无更新记录。</span> : (
                <>
                  <div style={row}>
                    <span style={badge(run.status === 'success' ? 'ok' : 'idle')}>{RUN_LABELS[run.status] ?? STATUS.unconfirmed.label}</span>
                    <span style={note}>开始 {beijingStamp(run.startedAt)}</span>
                    {run.total > 0 ? <span style={note}>{run.done} / {run.total} 只</span> : null}
                  </div>
                  {run.message ? <p style={note}>{marketSourceMessage(run.message)}</p> : null}
                  {runItemError ? <p style={errorText} role="alert">{marketSourceMessage(runItemError)}</p> : null}
                  {displayedItems !== null && displayedItems.items.length > 0 ? (
                    <>
                      <ul aria-label="本轮逐股结果" style={list}>
                        {displayedItems.items.map((item) => (
                          <li key={item.securityId} style={note}>
                            {displaySecurity(item.securityId, item.name)} · {item.status === 'ok' ? '成功'
                              : item.status === 'failed' ? '待补齐' : '状态待确认'}
                            {item.latestAfter === null ? '' : ' · ' + item.latestAfter}
                            {item.message === null ? '' : ' · ' + marketSourceMessage(item.message)}
                          </li>
                        ))}
                      </ul>
                      <div style={row}>
                        {runItemOffset > 0 ? (
                          <button type="button" style={button(false)} onClick={() => setRunItemOffset(runItemOffset - 20)}>上一页结果</button>
                        ) : null}
                        {displayedItems.itemsHasMore ? (
                          <button type="button" style={button(false)} onClick={() => setRunItemOffset(runItemOffset + 20)}>下一页结果</button>
                        ) : null}
                      </div>
                    </>
                  ) : null}
                </>
              )}
              {status.history.length > 0 ? (
                <ul style={list} aria-label="最近更新">
                  {status.history.map((entry) => (
                    <li key={entry.runId} style={row}>
                      <span style={note}>{beijingStamp(entry.finishedAt ?? entry.startedAt)}</span>
                      <span style={badge(entry.status === 'success' ? 'ok' : 'idle')}>{RUN_LABELS[entry.status] ?? STATUS.unconfirmed.label}</span>
                      <span style={note}>{marketSourceMessage(entry.message ?? '')}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          </details>
          <footer style={note}>更新时间均按北京时间显示。</footer>
        </>
      )}
    </div>
  )
}

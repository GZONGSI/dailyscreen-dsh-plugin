/**
 * DailyScreen 插件 client 半体：侧栏条目 + 主工作台。
 *
 * 工作台按用户任务组织：导入、候选归类（观察与笔记由后续工单接入），
 * 底下常驻"运行与诊断"，显示准备结论并能执行一次真实调用。
 * @module client
 */

import * as React from 'react'

import { API_PREFIX, MAX_SEARCH_CHARS, MAX_SEARCH_ROWS, type SecuritySearchItem, type SecuritySearchResponse, type StatusPayload } from '../contracts/api.ts'
import { CandidateWorkspace } from './candidate-workspace.tsx'
import * as api from './api.ts'
import { recoverCommand, rejected } from './commands.ts'
import { messageOf } from './error.ts'
import { ImportWorkspace } from './import-workspace.tsx'
import { candidateStateLabel, candidateStateTone } from './labels.ts'
import { ObservationWorkspace } from './observation-workspace.tsx'
import { badge, button, card, cardHeader, cardTitle, errorText, header, list, mono, note, root, row, tab as tabStyle, title } from './theme.ts'

/** client 侧宿主上下文切片（只声明用到的部分）。 */
interface SlotRegistration {
  name: string
  id?: string
  key?: string
  order?: number
  label?: string | (() => string)
}

interface ClientSlots {
  inject(key: string, callback: () => () => void): () => void
  register(options: SlotRegistration, component: (props: Record<string, unknown>) => React.ReactNode): () => void
}

interface ClientContext {
  slots: ClientSlots
  effect(callback: () => () => void, label?: string): unknown
}

/** 侧栏条目与它打开的主面板共用同一个 id。 */
const PANEL_ID = 'dailyscreen'

/** 侧栏的全局面板图标槽位（list，id 与主面板 key 对应）。 */
const SIDEBAR_SLOT = 'sidebar.panellist'

/** 主区域的 keyed 面板槽位（key 是侧栏条目 id）。 */
const MAIN_SLOT = 'main'

/** 依赖的宿主 client 服务。 */
export const inject = ['slots']

type Tab = 'import' | 'queue' | 'observation'

/** 面板一次调用的可读记录。 */
interface CallRecord {
  at: string
  requestId: string
  status: string
  echo: string
}

/** 工作台：页头 + 三个直达工作区 + 常驻的运行与诊断。 */
function DailyScreenPanel(): React.ReactElement {
  const [status, setStatus] = React.useState<StatusPayload | null>(null)
  const [statusError, setStatusError] = React.useState<string | null>(null)
  const [tab, setTab] = React.useState<Tab>('import')
  const [candidateEpoch, setCandidateEpoch] = React.useState(0)
  const [observationEpoch, setObservationEpoch] = React.useState(0)
  const [busy, setBusy] = React.useState(false)
  const [lastCall, setLastCall] = React.useState<CallRecord | null>(null)
  const [query, setQuery] = React.useState('')
  const [searching, setSearching] = React.useState(false)
  const [search, setSearch] = React.useState<SecuritySearchResponse | null>(null)
  const [searchError, setSearchError] = React.useState<string | null>(null)
  const [pendingOpen, setPendingOpen] = React.useState<{
    item: SecuritySearchItem
    target: 'queue' | 'observation'
    requestId: string
  } | null>(null)
  // 传输断了只代表结果未知：用同一个 requestId 重试，绝不换身份盲目重发。
  const [pendingRequestId, setPendingRequestId] = React.useState<string | null>(null)
  const alive = React.useRef(true)

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const refreshStatus = React.useCallback(async () => {
    try {
      const next = await api.fetchStatus()
      if (alive.current) {
        setStatus(next)
        setStatusError(null)
      }
    } catch (cause) {
      if (alive.current) setStatusError(messageOf(cause))
    }
  }, [])

  React.useEffect(() => {
    void refreshStatus()
  }, [refreshStatus])

  const onRetryPreparation = async (): Promise<void> => {
    setBusy(true)
    try {
      const next = await api.retryPreparation().catch(() => null)
      if (alive.current && next !== null) {
        setStatus(next)
        setStatusError(null)
      }
      await refreshStatus()
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const onDiagnosticCall = async (): Promise<void> => {
    const requestId = pendingRequestId ?? crypto.randomUUID()
    setBusy(true)
    try {
      const response = await api.execute(requestId, {
        name: 'smoke.echo',
        input: { message: '来自工作台的一次真实调用' },
      })
      // 回执单独再读一次，确认它真的落库了，而不是只拿到内存里的返回。
      const receipt = await api.fetchReceipt(response.requestId).catch(() => null)
      const echo = typeof response.result.echo === 'string' ? response.result.echo : ''
      if (alive.current) {
        setLastCall({
          at: new Date().toLocaleTimeString(),
          requestId: response.requestId,
          status: receipt === null ? `${response.status}（回执读取失败）` : `${receipt.receipt.status}`,
          echo,
        })
        setPendingRequestId(null)
        setStatusError(null)
      }
      await refreshStatus()
    } catch (cause) {
      if (alive.current) {
        setPendingRequestId(requestId)
        setStatusError(messageOf(cause))
      }
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const runSearch = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    const term = query.trim()
    if (term === '') {
      setSearch(null)
      setSearchError(null)
      return
    }
    setSearching(true)
    setSearchError(null)
    setPendingOpen(null)
    try {
      setSearch(await api.searchSecurities(term, MAX_SEARCH_ROWS))
    } catch (cause) {
      setSearchError(messageOf(cause))
      setSearch(null)
    } finally {
      setSearching(false)
    }
  }

  const openSearchResult = async (
    item: SecuritySearchItem,
    target: 'queue' | 'observation',
    retry = false,
  ): Promise<void> => {
    if (searching || (pendingOpen !== null && !retry)) return
    const operation = retry && pendingOpen !== null
      ? pendingOpen
      : { item, target, requestId: crypto.randomUUID() }
    setSearching(true)
    setSearchError(null)
    try {
      if (operation.target === 'queue') {
        await recoverCommand(
          'candidate.view',
          { candidateId: operation.item.candidateId },
          operation.requestId,
          retry,
        )
      } else {
        await recoverCommand(
          'observation.focus',
          { securityId: operation.item.securityId },
          operation.requestId,
          retry,
        )
      }
      setPendingOpen(null)
      setTab(operation.target)
      if (operation.target === 'queue') setCandidateEpoch((value) => value + 1)
      else setObservationEpoch((value) => value + 1)
      setSearch(null)
    } catch (cause) {
      if (rejected(cause)) {
        setPendingOpen(null)
        setSearchError(messageOf(cause))
      } else {
        setPendingOpen(operation)
        setSearchError('没有拿到打开结果的确定结果；可用原请求核对，不会重复移动。')
      }
    } finally {
      setSearching(false)
    }
  }

  const ready = status?.ready === true
  const nextStep = status?.python.nextStep
  const startupError = status?.worker.phase === 'failed' ? status.worker.lastExit?.reason : undefined

  return (
    <div style={root}>
      <div style={header}>
        <span style={title}>DailyScreen</span>
        <span style={badge(ready ? 'ok' : 'warn')}>{ready ? '运行准备就绪' : '运行准备未完成'}</span>
        {status === null ? null : <span style={note}>插件 {status.plugin.version}</span>}
        <span style={{ flex: 1 }} />
        <button type="button" style={tabStyle(tab === 'import')} onClick={() => setTab('import')}>
          导入
        </button>
        <button type="button" style={tabStyle(tab === 'queue')} onClick={() => setTab('queue')}>
          候选归类
        </button>
        <button type="button" style={tabStyle(tab === 'observation')} onClick={() => setTab('observation')}>
          观察
        </button>
      </div>

      <div style={row}>
        <form style={row} onSubmit={(event) => void runSearch(event)}>
          <input
            type="search"
            aria-label="查找已导入股票"
            placeholder="按名称或代码查找已导入股票"
            value={query}
            maxLength={MAX_SEARCH_CHARS}
            onChange={(event) => setQuery(event.target.value)}
            style={{ minWidth: 220, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,140,0.5))', background: 'transparent', color: 'inherit' }}
          />
          <button type="submit" style={button(false)} disabled={searching} aria-label="查找证券">
            {searching ? '正在查找…' : '查找证券'}
          </button>
          {search === null ? null : (
            <button type="button" style={button(false)} onClick={() => setSearch(null)}>
              清除查找
            </button>
          )}
        </form>
        <span style={note}>查找只读，不改变候选筛选、观察组、排序或当前证券。</span>
      </div>

      {searchError === null ? null : <p style={errorText} role="alert">{searchError}</p>}
      {pendingOpen === null ? null : (
        <button type="button" style={button(false)} disabled={searching}
          onClick={() => void openSearchResult(pendingOpen.item, pendingOpen.target, true)}>
          用原请求重试打开
        </button>
      )}
      {search === null ? null : (
        <section style={card} aria-label="证券查找结果">
          <div style={cardHeader}>
            <span style={cardTitle}>查找「{search.query}」</span>
            <span style={badge(search.items.length === 0 ? 'idle' : 'ok')}>{search.total} 只</span>
            <span style={note}>选择要打开的详情；观察详情仅对已在观察组的证券可用。</span>
          </div>
          {search.items.length === 0 ? (
            <span style={note}>没有找到已导入的证券；换一个名称或代码再试。</span>
          ) : (
            <ul style={list}>
              {search.items.map((item) => (
                <li key={item.securityId} style={{ ...row, borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,140,0.28))', paddingTop: 4 }}>
                  <span style={{ minWidth: 160 }}>
                    <strong>{item.name}</strong> <span style={mono}>{item.code}</span>
                  </span>
                  <span style={badge(candidateStateTone(item.state))}>
                    {candidateStateLabel(item.state, item.viewedAt)}
                  </span>
                  {item.observed ? <span style={badge('ok')}>在观察组</span> : <span style={note}>未观察</span>}
                  <span style={{ flex: 1 }} />
                  <button type="button" style={button(false)} disabled={searching || pendingOpen !== null}
                    onClick={() => void openSearchResult(item, 'queue')}>
                    打开候选
                  </button>
                  <button type="button" style={button(false)} disabled={searching || pendingOpen !== null || !item.observed}
                    onClick={() => void openSearchResult(item, 'observation')}>
                    打开观察
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {statusError === null ? null : <p style={errorText}>{statusError}</p>}
      {statusError === null && startupError !== undefined ? <p style={errorText}>{startupError}</p> : null}
      {nextStep === undefined ? null : <span style={note}>下一步：{nextStep}</span>}

      <ImportWorkspace
        status={status}
        active={tab === 'import'}
        onReloadStatus={refreshStatus}
        onStartClassification={() => setTab('queue')}
      />
      <CandidateWorkspace
        active={tab === 'queue'}
        refreshToken={candidateEpoch}
        onGoImport={() => setTab('import')}
      />
      <ObservationWorkspace
        active={tab === 'observation'}
        refreshToken={observationEpoch}
        onOpenCandidate={() => {
          setTab('queue')
          setCandidateEpoch((value) => value + 1)
        }}
      />

      <section style={card}>
        <div style={cardHeader}>
          <span style={cardTitle}>运行与诊断</span>
          <span style={note}>数据、解释器与 worker 的实际位置</span>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', columnGap: '10px', rowGap: '2px', fontSize: '12px' }}>
          <span style={note}>数据目录</span>
          <span style={mono}>{status?.isolation.dataDir ?? '（待解析）'}</span>
          <span style={note}>DSH Home</span>
          <span style={mono}>{status?.isolation.dshHome ?? '（待解析）'}</span>
          <span style={note}>Python</span>
          <span style={mono}>
            {status === null ? '（待检测）' : `${status.python.executable ?? '未找到'}（${status.python.source}）`}
          </span>
          <span style={note}>Worker</span>
          <span style={mono}>
            {status === null
              ? '（未启动）'
              : `${status.worker.phase}${status.worker.pid === undefined ? '' : ` · pid ${status.worker.pid}`} · 重启 ${status.worker.restartCount} 次`}
          </span>
          <span style={note}>宿主进程</span>
          <span style={mono}>pid {status?.isolation.hostPid ?? '—'}</span>
          <span style={note}>API 前缀</span>
          <span style={mono}>{API_PREFIX}</span>
        </div>
        <ul style={list}>
          {(status?.python.checks ?? []).map((check) => (
            <li key={check.name} style={note}>
              {check.ok ? '✓' : '✗'} {check.name}：{check.detail}
            </li>
          ))}
        </ul>
        <div style={row}>
          <button type="button" style={button(true)} disabled={busy} onClick={() => void onDiagnosticCall()}>
            {pendingRequestId === null ? '执行一次测试调用' : '用原 requestId 重试'}
          </button>
          <button type="button" style={button(false)} disabled={busy} onClick={() => void refreshStatus()}>
            刷新状态
          </button>
          <button type="button" style={button(false)} disabled={busy} onClick={() => void onRetryPreparation()}>
            重新准备并重试
          </button>
        </div>
        {pendingRequestId === null ? null : (
          <span style={note}>上一次调用没有拿到确定结果，重试会沿用 requestId {pendingRequestId}</span>
        )}
        {lastCall === null ? null : (
          <div style={note}>
            上次调用 {lastCall.at} · requestId {lastCall.requestId} · 回执 {lastCall.status}
            {lastCall.echo === '' ? '' : ` · 回显「${lastCall.echo}」`}
          </div>
        )}
        <span style={note}>插件停用后 worker 会自行收尾；同一数据目录同时只有一个活动的核心进程。</span>
      </section>
    </div>
  )
}

/** 侧栏条目的图标（尺寸与选中态由宿主传入）。 */
function DailyScreenIcon(props: { size?: number; active?: boolean }): React.ReactElement {
  const size = props.size ?? 18
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={props.active === true ? 2 : 1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="13" rx="2" />
      <path d="M7 20h10" />
      <path d="M7 8.5h4l2 3 2-5 2 2h0" />
    </svg>
  )
}

/**
 * client 半体加载入口：在侧栏加一个 DailyScreen 条目，点击后在主区域打开工作台。
 * @param ctx - 宿主 client 上下文。
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(
    () =>
      ctx.slots.inject(SIDEBAR_SLOT, () =>
        ctx.slots.register({ name: SIDEBAR_SLOT, id: PANEL_ID, order: 40, label: () => 'DailyScreen' }, DailyScreenIcon),
      ),
    'dailyscreen:sidebar',
  )
  ctx.effect(
    () => ctx.slots.inject(MAIN_SLOT, () => ctx.slots.register({ name: MAIN_SLOT, key: PANEL_ID }, DailyScreenPanel)),
    'dailyscreen:panel',
  )
}

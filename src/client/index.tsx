/**
 * DailyScreen 插件 client 半体：侧栏条目 + 主工作台。
 *
 * 工作台按用户任务组织：导入、候选归类、观察与笔记，运行准备与诊断从页头打开。
 * @module client
 */

import * as React from 'react'

import { API_PREFIX, MAX_SEARCH_CHARS, MAX_SEARCH_ROWS, type SecuritySearchItem, type SecuritySearchResponse, type StatusPayload } from '../contracts/api.ts'
import { CandidateWorkspace } from './candidate-workspace.tsx'
import * as api from './api.ts'
import { collaborationFactsSignature } from './collaboration-facts.ts'
import { CollaborationConflictToast, CollaborationPanel, installCollaborationClient, subscribeCollaborationPanelOpen } from './collaboration.tsx'
import { recoverCommand, rejected } from './commands.ts'
import { messageOf } from './error.ts'
import { ImportWorkspace } from './import-workspace.tsx'
import { candidateStateLabel, candidateStateTone } from './labels.ts'
import { MarketWorkspace } from './market-workspace.tsx'
import { ObservationWorkspace } from './observation-workspace.tsx'
import { readPreference, savePreference } from './preferences.ts'
import { ResearchWorkspace, subscribeResearchOpen } from './research-workspace.tsx'
import { badge, button, cardHeader, cardTitle, errorText, list, mono, note, row, stack } from './theme.ts'
import { WencaiWorkspace } from './wencai-workspace.tsx'
import type { FileActions } from './wencai-transfer.ts'
import css from './workbench.css'
import liteLogo from './lite-logo.svg'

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
  /** Cordis 服务查找；`fileActions` 由宿主应用提供，可缺省。 */
  get?(name: string): unknown
  /** 等服务就绪后再取；服务可能晚于插件装载。 */
  inject?(deps: string[], callback: (child: { fileActions?: FileActions }) => (() => void) | void): () => void
}

/** 侧栏条目与它打开的主面板共用同一个 id。 */
const PANEL_ID = 'dailyscreen'

/**
 * Agent 写入后的协作事实轮询间隔。工作台面板挂载且浏览器可见时每 20 秒读一次
 * `/collaboration/overview`；只有计数或关联会话的交付/输入数变化才回读工作区。
 * 没有采用「最近 5 分钟有活动才轮询」的折中：overview 是轻量投影，保持轮询能让
 * Agent 刚写入的事实及时出现，同时读取不影响人工浏览位置。
 */
const COLLABORATION_POLL_MS = 20_000

/** 侧栏的全局面板图标槽位（list，id 与主面板 key 对应）。 */
const SIDEBAR_SLOT = 'sidebar.panellist'

/** 主区域的 keyed 面板槽位（key 是侧栏条目 id）。 */
const MAIN_SLOT = 'main'

/** 依赖的宿主 client 服务。 */
export const inject = ['slots']

/**
 * 草稿预填的纯客户端入口。导出它是为了让 `client-bundle.test.ts` 在假宿主里
 * 直接验证三个宿主服务都以正确接收者调用；它不属于宿主消费的模块面。
 */
export { prefillDeliveryDraft } from './collaboration.tsx'

const TABS = ['wencai', 'import', 'queue', 'observation', 'data', 'research'] as const
type Tab = typeof TABS[number]
const tabLabels: Record<Tab, string> = { wencai: '问财', import: '导入', queue: '候选归类', observation: '观察组', data: '数据中心', research: '成果' }

/** 面板一次调用的可读记录。 */
interface CallRecord {
  at: string
  requestId: string
  status: string
  echo: string
}

/** 一套导航与查找服务三个独立滚动的业务页。 */
function DailyScreenPanel(props: { getFileActions?: () => FileActions | undefined }): React.ReactElement {
  const prefillBlocked = React.useRef(false)
  const onPrefillBlocked = React.useCallback((blocked: boolean) => {
    prefillBlocked.current = blocked
  }, [])
  const [status, setStatus] = React.useState<StatusPayload | null>(null)
  const [statusError, setStatusError] = React.useState<string | null>(null)
  const [tab, setActiveTab] = React.useState(() => readPreference('tab', TABS, 'import'))
  const [candidateEpoch, setCandidateEpoch] = React.useState(0)
  const [observationEpoch, setObservationEpoch] = React.useState(0)
  // 协作操作（交付/挂起/冲突收尾）只回读业务事实，不推进人工浏览位置。
  const [candidateFacts, setCandidateFacts] = React.useState(0)
  const [observationFacts, setObservationFacts] = React.useState(0)
  const [collabOpen, setCollabOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [lastCall, setLastCall] = React.useState<CallRecord | null>(null)
  const [query, setQuery] = React.useState('')
  const [searching, setSearching] = React.useState(false)
  const [fullscreen, setFullscreen] = React.useState(false)
  const [fullscreenError, setFullscreenError] = React.useState<string | null>(null)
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
  const workbench = React.useRef<HTMLDivElement>(null)
  const diagnostics = React.useRef<HTMLDialogElement>(null)
  const searchInput = React.useRef<HTMLInputElement>(null)

  const setTab = (next: Tab): void => {
    setActiveTab(next)
    savePreference('tab', next)
  }

  const closeSearch = (restoreFocus = false): void => {
    if (pendingOpen !== null || searching) return
    setSearch(null)
    setSearchError(null)
    if (restoreFocus) searchInput.current?.focus()
  }

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  // 人工写入撞上在途 Agent 写入时，API 层会记下提示；顶部提示条的按钮统一打开协作面板。
  React.useEffect(() => subscribeCollaborationPanelOpen(() => setCollabOpen(true)), [])
  // 固定输入完成后可从统计入口直接切到成果页；事件只做导航，不推进任何业务位置。
  React.useEffect(() => subscribeResearchOpen(() => setTab('research')), [])

  // 有界轮询协作事实：面板挂载且浏览器可见时每 20 秒一次；关闭面板（卸载）或切走
  // 页签（visibility）即停止。只有读数变化才递增工作区 factsToken，读取本身不推进游标。
  React.useEffect(() => {
    let disposed = false
    let timer: number | undefined
    let previous: string | null = null
    const tick = async (): Promise<void> => {
      if (document.visibilityState !== 'visible') return
      // 宿主把工作台切走后可能只是隐藏而不卸载；隐藏时不再打扰 Host。
      if (workbench.current === null || workbench.current.offsetParent === null) return
      try {
        const overview = await api.fetchCollaborationOverview()
        if (disposed) return
        const signature = collaborationFactsSignature(overview)
        const changed = previous !== null && previous !== signature
        previous = signature
        if (changed) {
          setCandidateFacts((value) => value + 1)
          setObservationFacts((value) => value + 1)
        }
      } catch {
        // Host 协作路由尚未装载或暂不可用时静默跳过；主动打开协作面板会看到可诊断错误。
      }
    }
    void tick()
    timer = window.setInterval(() => {
      void tick()
    }, COLLABORATION_POLL_MS)
    return () => {
      disposed = true
      if (timer !== undefined) window.clearInterval(timer)
    }
  }, [])

  React.useEffect(() => {
    const syncFullscreen = (): void => {
      setFullscreen(workbench.current !== null && document.fullscreenElement === workbench.current)
    }
    document.addEventListener('fullscreenchange', syncFullscreen)
    return () => document.removeEventListener('fullscreenchange', syncFullscreen)
  }, [])

  const toggleFullscreen = async (): Promise<void> => {
    try {
      if (document.fullscreenElement === workbench.current) await document.exitFullscreen()
      else await workbench.current?.requestFullscreen()
      setFullscreenError(null)
    } catch {
      setFullscreenError('当前窗口无法切换工作台全屏。')
    }
  }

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
  const needsAttention = (status !== null && !ready) || statusError !== null || startupError !== undefined

  return (
    <div className="dailyscreen-workbench" ref={workbench}>
      <style>{css}</style>
      <header className="ds-topbar" onKeyDown={(event) => {
        if (event.key === 'Escape' && (search !== null || searchError !== null)) closeSearch(true)
      }}>
        <div className="ds-brand">
          <img className="ds-brand-icon" src={liteLogo} width={32} height={32} alt="" />
          DailyScreen Lite
        </div>
        <nav className="ds-nav" aria-label="DailyScreen 工作区">
          {TABS.map((view) => (
            <button key={view} type="button" aria-pressed={tab === view} aria-current={tab === view ? 'page' : undefined}
              onClick={() => { closeSearch(); setTab(view) }}>
              {tabLabels[view]}
            </button>
          ))}
        </nav>
        <div className="ds-tools">
          <form className="ds-search" onSubmit={(event) => void runSearch(event)}>
            <input
              ref={searchInput}
              type="search"
              aria-label="查找已导入股票"
              placeholder="搜索已导入股票"
              value={query}
              maxLength={MAX_SEARCH_CHARS}
              onChange={(event) => setQuery(event.target.value)}
            />
            <button type="submit" disabled={searching} aria-label="查找证券" title="查找证券">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                <circle cx="10.8" cy="10.8" r="6.3"/><path d="m16 16 4.5 4.5"/>
              </svg>
            </button>
          </form>
          {document.fullscreenEnabled ? (
            <button type="button" className="ds-fullscreen" aria-label={fullscreen ? '退出工作台全屏' : '工作台全屏'}
              title={fullscreen ? '退出工作台全屏' : '工作台全屏'} aria-pressed={fullscreen} onClick={() => void toggleFullscreen()}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                <path d={fullscreen ? 'M4 13h7v7m0-7-7 7m16-9h-7V4m0 7 7-7' : 'M14 4h6v6m0-6-7 7M10 20H4v-6m0 6 7-7'} />
              </svg>
            </button>
          ) : null}
          <button type="button" aria-haspopup="dialog" onClick={() => setCollabOpen(true)}>
            协作
          </button>
          <button type="button" aria-haspopup="dialog" className={needsAttention ? 'ds-diagnostics-trigger ds-status-issue' : 'ds-diagnostics-trigger'}
            onClick={() => diagnostics.current?.showModal()}>
            {needsAttention ? '查看运行状态' : '运行与诊断'}
          </button>
        </div>
        {fullscreenError === null ? null : <p className="ds-fullscreen-error" style={errorText} role="alert">{fullscreenError}</p>}
        {search === null && searchError === null && pendingOpen === null ? null : (
          <section className="ds-lookup" aria-label="证券查找结果" style={stack}>
            <div style={cardHeader}>
              <span style={cardTitle}>{search === null ? '查找证券' : `查找「${search.query}」`}</span>
              {search === null ? null : <span style={note}>{search.total} 只</span>}
              <span style={{ flex: 1 }} />
              <button type="button" style={button(false)} disabled={searching || pendingOpen !== null}
                onClick={() => closeSearch(true)}>关闭查找</button>
            </div>
            {searchError === null ? null : <p style={errorText} role="alert">{searchError}</p>}
            {pendingOpen === null ? null : (
              <button type="button" style={button(false)} disabled={searching}
                onClick={() => void openSearchResult(pendingOpen.item, pendingOpen.target, true)}>
                用原请求重试打开
              </button>
            )}
            {search === null ? null : search.items.length === 0 ? (
              <span style={note}>没有找到已导入的证券，换一个名称或代码再试。</span>
            ) : (
              <ul style={list}>
                {search.items.map((item) => (
                  <li key={item.securityId} style={{ ...row, borderTop: '1px solid var(--ds-border)', paddingBlock: 6 }}>
                    <span><strong>{item.name}</strong> <span style={mono}>{item.code}</span></span>
                    <span style={badge(candidateStateTone(item.state))}>{candidateStateLabel(item.state, item.viewedAt)}</span>
                    <span style={{ flex: 1 }} />
                    <button type="button" style={button(false)} disabled={searching || pendingOpen !== null}
                      onClick={() => void openSearchResult(item, 'queue')}>打开候选</button>
                    <button type="button" style={button(false)} disabled={searching || pendingOpen !== null || !item.observed}
                      onClick={() => void openSearchResult(item, 'observation')}>打开观察</button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </header>

      <WorkspacePage name="import" active={tab === 'import'}>
        <ImportWorkspace
          status={status}
          active={tab === 'import'}
          onReloadStatus={refreshStatus}
          onStartClassification={() => setTab('queue')}
          onPrefillBlocked={onPrefillBlocked}
        />
      </WorkspacePage>
      <WorkspacePage name="wencai" active={tab === 'wencai'}>
        <WencaiWorkspace
          active={tab === 'wencai'}
          getFileActions={props.getFileActions}
          canPrefillDraft={() => !prefillBlocked.current}
          onGoImport={() => setTab('import')}
        />
      </WorkspacePage>
      <WorkspacePage name="queue" active={tab === 'queue'}>
        <CandidateWorkspace
          active={tab === 'queue'}
          refreshToken={candidateEpoch}
          factsToken={candidateFacts}
          onGoImport={() => setTab('import')}
        />
      </WorkspacePage>
      <WorkspacePage name="observation" active={tab === 'observation'}>
        <ObservationWorkspace
          active={tab === 'observation'}
          refreshToken={observationEpoch}
          factsToken={observationFacts}
          onOpenCandidate={() => {
            setTab('queue')
            setCandidateEpoch((value) => value + 1)
          }}
        />
      </WorkspacePage>
      <WorkspacePage name="data" active={tab === 'data'}>
        <MarketWorkspace active={tab === 'data'} />
      </WorkspacePage>
      <WorkspacePage name="research" active={tab === 'research'}>
        <ResearchWorkspace active={tab === 'research'} factsToken={candidateFacts} />
      </WorkspacePage>

      <dialog className="ds-diagnostics" ref={diagnostics} aria-label="运行与诊断">
        <div style={stack}>
          <div style={cardHeader}>
            <h2>运行与诊断</h2>
            <span style={badge(ready ? 'ok' : 'warn')}>
              {ready ? '运行准备就绪' : status === null && statusError === null ? '正在检查' : '运行准备未完成'}
            </span>
            {status === null ? null : <span style={note}>插件 {status.plugin.version}</span>}
            <span style={{ flex: 1 }} />
            <button type="button" style={button(false)} onClick={() => diagnostics.current?.close()}>关闭诊断</button>
          </div>
          {statusError === null ? null : <p style={errorText} role="alert">{statusError}</p>}
          {statusError === null && startupError !== undefined ? <p style={errorText} role="alert">{startupError}</p> : null}
          {nextStep === undefined ? null : <span style={note}>下一步：{nextStep}</span>}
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
        </div>
      </dialog>

      <CollaborationConflictToast />

      <CollaborationPanel
        open={collabOpen}
        onClose={() => setCollabOpen(false)}
        onChanged={() => {
          setCandidateFacts((value) => value + 1)
          setObservationFacts((value) => value + 1)
        }}
      />
    </div>
  )
}

function WorkspacePage({ name, active, children }: { name: Tab; active: boolean; children: React.ReactNode }): React.ReactElement {
  const heading = React.useId()
  return (
    <section className="ds-page" data-ds-page={name} hidden={!active} aria-labelledby={heading}>
      <div className="ds-page-content">
        <h1 id={heading} className="ds-page-title">{tabLabels[name]}</h1>
        {children}
      </div>
    </section>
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
  // 公共文件保存服务由宿主应用提供，可能晚于插件挂载。
  const fileActions: { current: FileActions | undefined } = { current: undefined }
  if (typeof ctx.get === 'function') {
    const direct = ctx.get('fileActions') as FileActions | undefined
    if (direct !== undefined) fileActions.current = direct
  }
  if (typeof ctx.inject === 'function') {
    ctx.effect(
      () => ctx.inject!(['fileActions'], (child) => {
        fileActions.current = child.fileActions
        return () => {
          fileActions.current = undefined
        }
      }),
      'dailyscreen:file-actions',
    )
  }
  const getFileActions = (): FileActions | undefined => fileActions.current
  // 协作入口在按钮/面板渲染时才解析宿主服务；服务晚于插件装载也能生效。
  ctx.effect(() => installCollaborationClient(ctx), 'dailyscreen:collaboration-client')
  ctx.effect(
    () =>
      ctx.slots.inject(SIDEBAR_SLOT, () =>
        ctx.slots.register({ name: SIDEBAR_SLOT, id: PANEL_ID, order: 40, label: () => 'DailyScreen' }, DailyScreenIcon),
      ),
    'dailyscreen:sidebar',
  )
  ctx.effect(
    () =>
      ctx.slots.inject(MAIN_SLOT, () =>
        ctx.slots.register({ name: MAIN_SLOT, key: PANEL_ID }, () => <DailyScreenPanel getFileActions={getFileActions} />),
      ),
    'dailyscreen:panel',
  )
}

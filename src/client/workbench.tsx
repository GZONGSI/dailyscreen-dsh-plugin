import { OperationHistory } from './business.tsx'
/**
 * 共用工作台壳：独立主区（`main` 槽）与会话右栏（`sidebar.right.pane.tab`）复用同一套页面。
 *
 * 壳只负责挂载面差异：右栏隐藏全屏、按容器宽度收紧布局、在原生 turn 结束、窗口重新
 * 可见、协作事实签名变化或各自业务发布签名变化时回读业务事实；页面内容（六个页签 +
 * 搜索 + 诊断 + 协作冲突提示）与数据流保持不变。行情签名只回读候选/观察/监控，
 * 监控按 `monitoring.signal` 的发布签名单独回读。引用能力由 `ReferenceProvider` 提供：
 * 会话面带上当前会话与原生输入动作，主区没有会话。
 *
 * @module client/workbench
 */

import * as React from 'react'
import { BannerContext, useBannerHost } from './feedback-banner.tsx'

import {
  API_PREFIX,
  MAX_SEARCH_CHARS,
  MAX_SEARCH_ROWS,
  type CandidateFilters,
  type CandidateQueueResponse,
  type SecuritySearchItem,
  type SecuritySearchResponse,
  type MarketRun,
  type StatusPayload,
} from '../contracts/api.ts'
import type { ContextIssue } from '../contracts/collaboration.ts'
import { newerCore } from '../contracts/runtime.ts'
import { CandidateWorkspace } from './candidate-workspace.tsx'
import { ObservationGroupCache } from './observation-group-cache.ts'
import * as api from './api.ts'
import { marketFactsSignature, collaborationFactsSignature } from './collaboration-facts.ts'
import { CollaborationConflictToast, CollaborationPanel, subscribeCollaborationPanelOpen } from './collaboration.tsx'
import { recoverCommand, rejected } from './commands.ts'
import { messageOf } from './error.ts'
import { ImportWorkspace } from './import-workspace.tsx'
import { GearIcon } from './icons.tsx'
import { candidateStateLabel, candidateStateTone } from './labels.ts'
import { ChartScope, ChartViews } from './market-chart.tsx'
import { ChartPages } from './chart-pages.ts'
import { MarketWatch } from './market-watch.ts'
import { ChartSettingsProvider } from './chart-settings.tsx'
import { MarketWorkspace, phaseLabel, settledRunLabel } from './market-workspace.tsx'
import { MonitoringWorkspace } from './monitoring-workspace.tsx'
import { ObservationWorkspace } from './observation-workspace.tsx'
import { PendingOperationsBanner } from './pending-operations.tsx'
import {
  initialChoice, prefetchEnabled, subscribePreferences,
  saveSurfacePreference,
} from './preferences.ts'
import { ReferenceProvider, type InputActionsLike } from './reference.tsx'
import { SecurityDetailOverlay } from './security-detail.tsx'
import { badge, button, cardHeader, cardTitle, color, errorText, list, mono, note, row, stack, textButton } from './theme.ts'
import { formatTime } from './time.ts'
import { WencaiWorkspace } from './wencai-workspace.tsx'
import type { FileActions } from './wencai-transfer.ts'
import {
  TABS,
  pageTitle,
  topbarLabels,
  topbarLayout,
  topbarOrder,
  navIsTight,
  tabVisibleLabel,
  languageOf,
  type Tab,
  type TopbarLayout,
  type WorkbenchLanguage,
} from './workbench-chrome.ts'
import { PluginSettingsDialog, type Category } from './plugin-settings.tsx'
import css from './workbench.css'
import monitoringCss from './monitoring.css'
import liteLogo from './lite-logo.svg'

/** 宿主 client 上下文里工作台需要的结构化切片（不 import 宿主包）。 */
export interface WorkbenchHostContext {
  get?(name: string): unknown
}

/** 工作台挂载面。 */
export type WorkbenchSurface = 'main' | 'session'

/** 新建分析会话的结果；失败时 message 是给用户看的中文原因与下一步。 */
export interface StartAnalysisOutcome {
  requiresNavigation?: boolean
  ok: boolean
  message: string
}

/** 工作台壳的 props。 */
export interface WorkbenchProps {
  /** 独立主区还是会话右栏。 */
  surface: WorkbenchSurface
  /** 会话面的当前原生会话；主区没有。 */
  sessionId?: string
  /** 会话面宿主的原生输入动作；主区或宿主未提供时为 null。 */
  inputActions?: InputActionsLike | null
  /** 宿主服务查找（`get`），用于把会话身份交给引用插入与工作区入口。 */
  host: WorkbenchHostContext
  /** 主区页头「新建分析会话」；缺省时不渲染该入口。 */
  onStartAnalysis?: () => StartAnalysisOutcome | Promise<StartAnalysisOutcome>
  /** 会话面原生 turn 结束后的刷新信号；每次递增回读一次业务事实。 */
  turnSignal?: number
  /** 主区可用的宿主文件保存服务（问财 TXT 输出）。 */
  getFileActions?: () => FileActions | undefined
}

/** 行情回读的轮询间隔：行情更新完成后把新事实并入候选/观察 token。 */
const MARKET_FACTS_POLL_MS = 15_000
/** 工作台保持打开时核对数据目录与 Core 运行实例的间隔；只在身份变化时换代缓存。 */
const CORE_IDENTITY_POLL_MS = 15_000

function marketRunning(run: MarketRun | null | undefined): boolean {
  return run?.status === 'running' || run?.status === 'queued'
}

function progressTitle(run: MarketRun): string {
  if (!marketRunning(run)) return settledRunLabel(run)
  const phase = run.cancelRequested ? '正在取消更新' : run.status === 'queued' ? '更新已排队' : phaseLabel(run.phase)
  return [phase, run.total > 0 && `已处理 ${run.done} / ${run.total} 只`,
    [run.currentSecurityName, run.currentSecurity].filter(Boolean).join(' '),
    run.failed > 0 && `${run.failed} 只异常`].filter(Boolean).join(' · ')
}

/** 监控发布回读的轮询间隔：只比较监控自身的发布签名，变化才回读。 */
const MONITORING_FACTS_POLL_MS = 15_000

/** 协作回读的轮询间隔：其他会话的 Agent 写入没有本地 turn 结束信号可等。 */
const COLLAB_FACTS_POLL_MS = 20_000

/** 只有这些页签展示依赖协作事实（候选、观察、监控）；其它页签不轮询。 */
const COLLAB_FACT_TABS: readonly Tab[] = ['queue', 'observation', 'monitoring']

/** 主区和右栏共用样式，热重载时按当前客户端更新页面中的旧样式。 */
const STYLE_ATTRIBUTE = 'data-dailyscreen-workbench-style'
const stylesheet = `${css}\n${monitoringCss}`

function ensureWorkbenchStyle(): void {
  if (typeof document === 'undefined') return
  try {
    const current = document.querySelector<HTMLStyleElement>(`style[${STYLE_ATTRIBUTE}]`)
    if (current !== null) {
      if (current.textContent !== stylesheet) current.textContent = stylesheet
      return
    }
    const element = document.createElement('style')
    element.setAttribute(STYLE_ATTRIBUTE, '')
    element.textContent = stylesheet
    document.head.append(element)
  } catch {
    // 没有可写 head 的环境（例如受限的嵌入页）继续用宿主样式，不阻断工作台。
  }
}

/** 面板一次调用的可读记录。 */
interface CallRecord {
  at: string
  requestId: string
  status: string
  echo: string
}

/** Core 连接状态的中文标签：用户看到的是「正在重连」，不是内部枚举。 */
const WORKER_PHASE_LABELS: Record<StatusPayload['worker']['phase'], string> = {
  stopped: '未连接',
  starting: '正在启动',
  ready: '已连接',
  reconnecting: '正在重连',
  failed: '不可用',
  stopping: '正在收尾',
}

function workerPhaseLabel(phase: StatusPayload['worker']['phase']): string {
  return WORKER_PHASE_LABELS[phase] ?? phase
}

/** 缺可选能力时给用户看的后果，而不是内部能力名。 */
const DISABLED_CAPABILITY_LABELS: Record<string, string> = {
  heartbeat: '心跳保活不可用，改按请求超时判断连接',
  'multi-connection': '这个 Core 只服务单端连接，另一端会被拒绝',
  'version-switch': '维护切换入口已关闭，需先停用旧版包迁移',
}

function disabledCapabilityLabel(name: string): string {
  return DISABLED_CAPABILITY_LABELS[name] ?? name
}

/** 宿主 `locale` 服务里工作台用到的只读切片。 */
interface LocaleServiceLike {
  getLocale?(): unknown
  subscribe?(listener: () => void): () => void
}

function readLocaleService(host: WorkbenchHostContext): LocaleServiceLike | null {
  try {
    const service = host.get?.('locale')
    if (typeof service !== 'object' || service === null) return null
    return service as LocaleServiceLike
  } catch {
    // 服务尚未装载时按缺失处理：沿用现有中文界面。
    return null
  }
}

/**
 * 读取宿主当前界面语言并跟随切换。
 *
 * 只读公开的 `locale` 服务，不注册插件词典；页签文案由 workbench-chrome 提供。
 * 宿主没有该服务时保持中文，不阻断工作台。
 * @param host - 宿主 client 服务查找面。
 * @returns 顶栏文案语言。
 */
function useWorkbenchLanguage(host: WorkbenchHostContext): WorkbenchLanguage {
  const current = (): WorkbenchLanguage => languageOf(readLocaleService(host)?.getLocale?.())
  const [language, setLanguage] = React.useState<WorkbenchLanguage>(current)
  React.useEffect(() => {
    const service = readLocaleService(host)
    setLanguage(languageOf(service?.getLocale?.()))
    if (service?.subscribe === undefined) return undefined
    return service.subscribe(() => setLanguage(languageOf(service.getLocale?.())))
  }, [host])
  return language
}


/**
 * 共用工作台壳。
 * @param props - 挂载面、会话身份、输入动作、宿主服务与刷新信号。
 */
export function Workbench(props: WorkbenchProps): React.ReactElement {
  const { surface, host } = props
  const language = useWorkbenchLanguage(host)
  const labels = topbarLabels(language)
  // 页签与页面内视图偏好都按挂载面显式读写；不再依赖焦点或渲染先后推断。
  const sessionId = typeof props.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : undefined
  const inputActions = surface === 'session' ? props.inputActions ?? null : null
  const [status, setStatus] = React.useState<StatusPayload | null>(null)
  const [statusError, setStatusError] = React.useState<string | null>(null)
  /** 运行状态回读在途：诊断「结论」先显示正在检查，不拿旧结论冒充当前状态。 */
  const [statusRefreshing, setStatusRefreshing] = React.useState(false)
  /** 只让最新一次状态回读落状态；打开诊断与「重新读取状态」并发时旧响应不能覆盖新结论。 */
  const statusSeq = React.useRef(0)
  const [tab, setActiveTab] = React.useState<Tab>(() => initialChoice('tab', TABS, surface, 'import'))
  const [highlightedHandoff, setHighlightedHandoff] = React.useState<string | null>(null)
  /** 顶栏「刷新」的一次性回读信号：导入、数据中心与问财按它重读当前页事实。 */
  const [refreshSignal, setRefreshSignal] = React.useState(0)
  const chartSlot = React.useRef<{ background?: Promise<unknown> }>({}).current
  const chartViews = React.useMemo(() => new Map(), [status?.isolation.dataDir, status?.worker.instanceId])
  const groupCache = React.useMemo(() => new ObservationGroupCache(api.fetchObservationGroups),
    [status?.isolation.dataDir, status?.worker.instanceId])
  const [prefetch, setPrefetch] = React.useState(prefetchEnabled)
  React.useEffect(() => subscribePreferences(() => setPrefetch(prefetchEnabled())), [])
  const chartPages = React.useMemo(() => new ChartPages(api.fetchMarketSeries, chartSlot, prefetch),
    [chartSlot, chartViews, refreshSignal, prefetch])
  React.useLayoutEffect(() => () => chartPages.clear(), [chartPages])
  const [candidateEpoch, setCandidateEpoch] = React.useState(0)
  // 业务事实回读只刷新页面数据，不推进人工浏览位置。候选、观察与监控各有一个
  // 信号：触发点只推进与本次变化相关的区域，不再无差别三连推（见下方 bumpFactsForTab）。
  const [candidateFacts, setCandidateFacts] = React.useState(0)
  const [observationFacts, setObservationFacts] = React.useState(0)
  /**
   * 监控事实的回读信号：监控页签可见时按 `monitoring.signal` 的发布签名推进；
   * 可见性、协作回执与原生 turn 也会推进当前区域。Market 行情签名只用于候选/
   * 观察；监控按发布签名单独回读，不再冒充监控发布状态。
   */
  const [monitoringFacts, setMonitoringFacts] = React.useState(0)
  const [collabOpen, setCollabOpen] = React.useState(false)
  /** 从写入冲突提示打开面板时要定位的冲突；普通打开时为 null。 */
  const [pendingConflictId, setPendingConflictId] = React.useState<string | null>(null)
  /** 最近一次读到的引用绑定诊断；渲染时按当前会话过滤。 */
  const [contextIssues, setContextIssues] = React.useState<ContextIssue[]>([])
  const [busy, setBusy] = React.useState(false)
  const [lastCall, setLastCall] = React.useState<CallRecord | null>(null)
  /** 维护入口（终止无响应 Core）的最近结果；不影响普通业务提示。 */
  const [recoverNotice, setRecoverNotice] = React.useState<string | null>(null)
  /** 版本切换或目录配置确认的最近一句话结果。 */
  const [maintenanceNotice, setMaintenanceNotice] = React.useState<string | null>(null)
  const [rollbackTarget, setRollbackTarget] = React.useState<string | null>(null)
  /** 技术详情里最近一次复制的字段；用于就地反馈，不影响业务状态。 */
  const [copiedField, setCopiedField] = React.useState<string | null>(null)
  const [copyError, setCopyError] = React.useState<string | null>(null)
  const [query, setQuery] = React.useState('')
  const [searching, setSearching] = React.useState(false)
  /** 窄栏搜索浮层：一行模式没有浮层，输入框常驻工具行。 */
  const [searchPaneOpen, setSearchPaneOpen] = React.useState(false)
  /** 顶栏「⚙」次级入口菜单（插件设置、运行与诊断、宿主可用时的新建分析会话）。 */
  const [menuOpen, setMenuOpen] = React.useState(false)
  const [fullscreen, setFullscreen] = React.useState(false)
  const [fullscreenError, setFullscreenError] = React.useState<string | null>(null)
  const [search, setSearch] = React.useState<SecuritySearchResponse | null>(null)
  const [searchError, setSearchError] = React.useState<string | null>(null)
  const [tight, setTight] = React.useState(false)
  const [compactNav, setCompactNav] = React.useState(false)
  const [analysisBusy, setAnalysisBusy] = React.useState(false)
  const [analysisNotice, setAnalysisNotice] = React.useState<StartAnalysisOutcome | null>(null)
  // 传输断了只代表结果未知：用同一个 requestId 重试，绝不换身份盲目重发。
  const [pendingRequestId, setPendingRequestId] = React.useState<string | null>(null)
  /**
   * 独立「证券详情」浮层（Spec Q47）：全局搜索、监控提醒、统计与研究成果引用的同一
   * 入口。只读打开证券详情，不切页签、不写候选队列位置、观察位置或查看标记。
   */
  const [securityDetail, setSecurityDetail] = React.useState<{ securityId: string; nonce: number } | null>(null)
  const openSecurityDetail = (securityId: string): void => {
    if (securityId.trim() === '') return
    setSecurityDetail((current) => ({ securityId: securityId.trim(), nonce: (current?.nonce ?? 0) + 1 }))
  }
  /** Q21：导入页「开始归类」的当前队列摘要；有剩余任务时先让用户选择。 */
  const [startDialog, setStartDialog] = React.useState<{
    queue: CandidateQueueResponse | null
    requestId: string
    error: string | null
    busy: boolean
  } | null>(null)
  /**
   * 从个股详情/观察组进入周期复盘的预填。
   *
   * `nonce` 每次显式进入都递增，让“同一只证券/同一个组再次进入”也重新应用并切到
   * 复盘页；工作台只传预填身份，不伪造任何浏览位置。
   */
  const [monitoringPrefill, setMonitoringPrefill] = React.useState<{
    securityId?: string
    groupId?: string
    nonce: number
  } | null>(null)
  /** 顶栏形态：只在跨断点时换值，拖动宽度时不会逐像素重渲染整棵工作台。 */
  const [topbar, setTopbar] = React.useState<TopbarLayout>(() => topbarLayout(0))
  const stacked = topbar.stacked
  const narrow = topbar.narrow
  const alive = React.useRef(true)
  const workbench = React.useRef<HTMLDivElement>(null)
  const [settingsPage, setSettingsPage] = React.useState<Category | null>(null)
  const settingsTrigger = React.useRef<HTMLElement | null>(null)
  const [historyOpen, setHistoryOpen] = React.useState(false)
  const diagnostics = React.useRef<HTMLDialogElement>(null)
  const diagnosticsConclusion = React.useRef<HTMLElement>(null)
  const nav = React.useRef<HTMLElement>(null)
  const searchInput = React.useRef<HTMLInputElement>(null)
  const searchTrigger = React.useRef<HTMLButtonElement>(null)
  const moreMenu = React.useRef<HTMLDivElement>(null)
  const moreTrigger = React.useRef<HTMLButtonElement>(null)
  const moreFirstItem = React.useRef<HTMLButtonElement>(null)
  const statusStrip = React.useRef<HTMLButtonElement>(null)
  /** 诊断关闭后要交还焦点的触发控件（异常状态条或「⚙」）。 */
  const diagnosticsReturnFocus = React.useRef<HTMLElement | null>(null)
  /** 从诊断转到协作面板时，不把焦点抢回旧触发按钮。 */
  const suppressDiagnosticsFocus = React.useRef(false)
  const turnSeen = React.useRef(props.turnSignal ?? 0)

  /**
   * 读一次引用绑定诊断：绑定失败不阻断会话，这里只给会话面一行提示。
   * 读取失败静默忽略（诊断不可用不影响工作台），渲染时再按当前会话过滤。
   */
  const refreshContextIssues = React.useCallback(async (): Promise<void> => {
    if (surface !== 'session' || sessionId === undefined) return
    try {
      const result = await api.fetchCollaborationBlocked()
      if (alive.current) setContextIssues(result.contextIssues ?? [])
    } catch {
      // 可选提示：读不到时保留上次读数，等下一次 turn/焦点再试。
    }
  }, [surface, sessionId])

  React.useLayoutEffect(() => {
    ensureWorkbenchStyle()
  }, [])

  const setTab = (next: Tab): void => {
    setActiveTab(next)
    saveSurfacePreference('tab', next, surface)
  }

  /** 只推进候选事实：导入/归类等候选动作。 */
  const bumpCandidateFacts = (): void => setCandidateFacts((value) => value + 1)
  /** 只推进观察事实：观察关系与组内星标。 */
  const bumpObservationFacts = (): void => setObservationFacts((value) => value + 1)
  /** 只推进监控事实：监控运行、规则版本与提示浏览/已读。 */
  const bumpMonitoringFacts = (): void => setMonitoringFacts((value) => value + 1)
  /**
   * 无法细分到具体业务对象的信号（可见性、行情发布、协作回执、原生 turn）只回读
   * 当前可见区域；其它页签在切换时按 `active` 自行回读，不在这里无差别三连推。
   * 候选与观察共用候选事实；导入页不维护业务列表，不推任何计数。
   */
  const bumpFactsForTab = (current: Tab): void => {
    if (current === 'queue') bumpCandidateFacts()
    else if (current === 'observation') bumpObservationFacts()
    else if (current === 'monitoring') bumpMonitoringFacts()
  }

  /**
   * 行情发布只回读候选/观察：监控有自己的发布签名（`monitoring.signal`），
   * 不再靠行情轮次推断监控是否发布了新结果。
   */
  const bumpMarketFactsForTab = (current: Tab): void => {
    if (current === 'queue') bumpCandidateFacts()
    else if (current === 'observation') bumpObservationFacts()
  }

  const closeSearch = (restoreFocus = false): boolean => {
    if (searching) return false
    setSearch(null)
    setSearchError(null)
    if (restoreFocus) searchInput.current?.focus()
    return true
  }

  /** 关闭窄栏搜索浮层；结果与请求仍在途时保持打开，避免把可见结果藏起来。 */
  const closeSearchPane = (restoreFocus = false): void => {
    if (!closeSearch(false)) return
    setSearchPaneOpen(false)
    if (restoreFocus) searchTrigger.current?.focus()
  }

  const openSearchPane = (): void => {
    setMenuOpen(false)
    setSearchPaneOpen(true)
  }

  /** 菜单收起后把焦点交还触发按钮（键盘打开、Esc 关闭的可预期落点）。 */
  const closeMoreMenu = (restoreFocus = false): void => {
    setMenuOpen(false)
    if (restoreFocus) moreTrigger.current?.focus()
  }

  function showSettings(page: Category) {
    settingsTrigger.current = menuOpen ? moreTrigger.current : document.activeElement as HTMLElement
    closeMoreMenu()
    setSettingsPage(page)
  }

  /** 打开诊断对话框；先回读一次运行状态，从异常状态条进入时直接定位到「结论」。 */
  const openDiagnostics = (focusConclusion = false, from: 'menu' | 'status' = 'menu'): void => {
    diagnosticsReturnFocus.current = from === 'status' ? statusStrip.current : moreTrigger.current
    closeMoreMenu()
    // 工作台打开后 Core 仍可能再失败：诊断不能只展示进入工作台时的旧结论。
    void refreshStatus()
    const dialog = diagnostics.current
    if (dialog === null) return
    if (!dialog.open) dialog.showModal()
    if (focusConclusion) {
      const conclusion = diagnosticsConclusion.current
      conclusion?.scrollIntoView?.({ block: 'start' })
      conclusion?.focus?.({ preventScroll: true })
    }
  }

  /** 对话框关闭（含 `Esc`）后把焦点交还打开它的控件；协作面板接管时不抢焦点。 */
  const onDiagnosticsClose = (): void => {
    setHistoryOpen(false)
    if (suppressDiagnosticsFocus.current) {
      suppressDiagnosticsFocus.current = false
      return
    }
    const target = diagnosticsReturnFocus.current ?? moreTrigger.current
    diagnosticsReturnFocus.current = null
    target?.focus?.()
  }

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  // 人工写入撞上在途 Agent 写入时，API 层会记下提示；提示条的按钮带上冲突身份打开协作面板。
  React.useEffect(() => subscribeCollaborationPanelOpen((options) => {
    setPendingConflictId(options?.conflictId ?? null)
    setCollabOpen(true)
  }), [])

  // 窗口重新可见（窗口 focus / visibilitychange）时回读当前区域的事实，不恢复 UI 轮询。
  React.useEffect(() => {
    const refreshIfVisible = (): void => {
      if (document.visibilityState !== 'visible') return
      // 宿主把工作台切走后可能只是隐藏而不卸载；隐藏时不再打扰 Host。
      if (workbench.current === null || workbench.current.offsetParent === null) return
      bumpFactsForTab(tab)
      void refreshContextIssues()
    }
    window.addEventListener('focus', refreshIfVisible)
    document.addEventListener('visibilitychange', refreshIfVisible)
    return () => {
      window.removeEventListener('focus', refreshIfVisible)
      document.removeEventListener('visibilitychange', refreshIfVisible)
    }
  }, [tab, refreshContextIssues])

  // 仅跟踪本次打开工作台后观察到的轮次，首次读取的历史结果不弹提示。
  const [progress, setProgress] = React.useState<MarketRun | null>(null)
  const lastRun = React.useRef<MarketRun | null | undefined>(undefined)
  /**
   * 上次已核对的行情事实签名。必须放在工作台组件上而不是轮询 effect 内：
   * 切页签会重建 effect，但缓存仍在；丢失基线会把离页期间的发布误当作首份读数，漏掉失效。
   * MarketWatch 按 ChartPages 实例归属，手动刷新或 Core 变化换代时自动重新取基线。
   */
  const marketWatch = React.useRef<MarketWatch | null>(null)
  const watchMarket = marketWatch.current ?? (marketWatch.current = new MarketWatch())
  const receiveRun = React.useCallback((run: MarketRun | null) => {
    const previous = lastRun.current
    lastRun.current = run
    if (!run || run.status === 'cancelled') { setProgress(null); return }
    if (marketRunning(run) || (previous !== undefined &&
        (previous?.runId !== run.runId || marketRunning(previous)))) setProgress(run)
  }, [])
  const complete = progress?.status === 'success'
  const warning = progress?.status === 'failed' || progress?.status === 'partial'
  React.useEffect(() => {
    if (warning && tab === 'data') setProgress(null)
  }, [warning, tab])
  React.useEffect(() => {
    if (!complete) return
    const timer = setTimeout(() => setProgress(null), 3000)
    return () => clearTimeout(timer)
  }, [complete, progress])

  // 数据后台已在读取同一份进度。其他页空闲时沿用签名轮询，提交后立即核对。
  React.useEffect(() => {
    if (tab === 'data') return
    let timer: ReturnType<typeof setTimeout>
    let sequence = 0
    const pollMarket = async (): Promise<void> => {
      clearTimeout(timer)
      const current = ++sequence
      try {
        if (document.visibilityState !== 'visible' || !workbench.current?.offsetParent) return
        const status = await api.fetchMarketStatus(1, 0)
        if (current !== sequence) return
        receiveRun(status.lastRun)
        const signature = marketFactsSignature(status)
        if (watchMarket.observe(chartPages, signature) === 'changed') {
          const run = status.lastRun
          if (!marketRunning(run)) {
            // 完整的小批次按实际发布名单失效。大轮次或缺少明细时整代清空。
            const update = run && run.total > 0 && run.total <= 100
              ? await api.fetchMarketUpdate(run.runId, 100).catch(() => null) : null
            if (current !== sequence) return
            const complete = run && update?.run?.runId === run.runId && !update.itemsHasMore &&
              update.items.length === run.total
            chartPages.publish(complete ? new Set(update.items.map(item => item.securityId)) : undefined)
          }
          bumpMarketFactsForTab(tab)
        }
      } catch {
        // 短暂断连时保留上次进度。
      } finally {
        if (current === sequence && document.visibilityState === 'visible') {
          timer = setTimeout(pollMarket, marketRunning(lastRun.current) ? 2000 : MARKET_FACTS_POLL_MS)
        }
      }
    }
    document.addEventListener('visibilitychange', pollMarket)
    window.addEventListener(api.MARKET_REQUESTED, pollMarket)
    void pollMarket()
    return () => {
      sequence++
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', pollMarket)
      window.removeEventListener(api.MARKET_REQUESTED, pollMarket)
    }
  }, [tab, receiveRun, chartPages])

  // 监控页签可见时每 15s 只比较监控自身的发布签名（publishedSignature）：
  // 签名变化说明有新的发布结果，才回读监控事实。工作台隐藏时跳过，不打扰 Host。
  React.useEffect(() => {
    if (tab !== 'monitoring') return undefined
    let baseline: string | null = null
    let timer: ReturnType<typeof setInterval> | null = null
    let stopped = false

    const pollSignal = async (): Promise<void> => {
      if (stopped || document.visibilityState !== 'visible') return
      if (workbench.current === null || workbench.current.offsetParent === null) return
      try {
        const signal = await api.fetchMonitoringSignal()
        if (stopped) return
        // 首份签名也触发回读，覆盖页面初读与签名读取之间的发布。
        if (signal.publishedSignature === baseline) return
        baseline = signal.publishedSignature
        bumpMonitoringFacts()
      } catch {
        // 监控发布回读是可选增强：失败静默，等下一轮或下次可见时再试。
      }
    }

    const stopTimer = (): void => {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    }
    const startTimer = (): void => {
      stopTimer()
      timer = setInterval(() => void pollSignal(), MONITORING_FACTS_POLL_MS)
    }
    const onVisibility = (): void => {
      if (document.visibilityState !== 'visible') {
        stopTimer()
        return
      }
      startTimer()
      void pollSignal()
    }

    document.addEventListener('visibilitychange', onVisibility)
    if (document.visibilityState === 'visible') {
      startTimer()
      void pollSignal()
    }
    return () => {
      stopped = true
      stopTimer()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [tab])

  // 其他会话的 Agent 写入不会给本工作台 turn 信号：在相关页签可见时每 20s 只比较
  // 协作事实签名（回执数量/最新回执、冲突与在途数量），变化才回读当前区域。
  // 轮询不驱动任何界面状态，也不移动人工浏览位置。
  React.useEffect(() => {
    if (!COLLAB_FACT_TABS.includes(tab)) return undefined
    let baseline: string | null = null
    let timer: ReturnType<typeof setInterval> | null = null
    let stopped = false

    const pollCollab = async (): Promise<void> => {
      if (stopped || document.visibilityState !== 'visible') return
      if (workbench.current === null || workbench.current.offsetParent === null) return
      try {
        const overview = await api.fetchCollaborationOverview()
        if (stopped) return
        const signature = collaborationFactsSignature(overview)
        // 第一次只记基线：打开工作台前已存在的回执与冲突不触发一次无谓回读。
        if (baseline === null) {
          baseline = signature
          return
        }
        if (signature === baseline) return
        baseline = signature
        // 回执无法分辨影响区域：只回读当前可见区域，其它区域切换页签时自行回读。
        bumpFactsForTab(tab)
        void refreshContextIssues()
      } catch {
        // 协作回读是可选增强：失败静默，等下一轮或下次可见时再试。
      }
    }

    const stopTimer = (): void => {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    }
    const startTimer = (): void => {
      stopTimer()
      timer = setInterval(() => void pollCollab(), COLLAB_FACTS_POLL_MS)
    }
    const onVisibility = (): void => {
      if (document.visibilityState !== 'visible') {
        stopTimer()
        return
      }
      startTimer()
      void pollCollab()
    }

    document.addEventListener('visibilitychange', onVisibility)
    if (document.visibilityState === 'visible') {
      startTimer()
      void pollCollab()
    }
    return () => {
      stopped = true
      stopTimer()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [tab, refreshContextIssues])

  // 会话面的原生 turn 结束后由 tab Body 递增 turnSignal：回读当前区域一次。
  React.useEffect(() => {
    const next = props.turnSignal ?? 0
    if (next === turnSeen.current) return
    turnSeen.current = next
    bumpFactsForTab(tab)
    void refreshContextIssues()
  }, [props.turnSignal, tab, refreshContextIssues])

  // 右栏宽度由宿主决定：用容器宽度而不是视口宽度决定顶栏形态。
  // 只在跨断点时更新 state；首帧在 layout effect 里先量一次，窄栏不会先画一帧一行顶栏。
  React.useLayoutEffect(() => {
    const element = workbench.current
    if (element === null) return undefined
    const measure = (width: number): void => {
      if (!(width > 0)) return
      const next = topbarLayout(width)
      setTopbar((current) => (current.narrow === next.narrow && current.stacked === next.stacked
        ? current
        : next))
    }
    measure(element.getBoundingClientRect().width)
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver((entries) => measure(entries[0]?.contentRect.width ?? 0))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  // 页签带可用宽度会被品牌、工具和状态条共同挤压；不足时收成首字并居中。
  React.useEffect(() => {
    const strip = nav.current
    if (strip === null || typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0
      if (width > 0) {
        setTight(navIsTight(width))
        setCompactNav(width < 560)
      }
    })
    observer.observe(strip)
    return () => observer.disconnect()
  }, [])

  // 跨「内联输入框 / 图标浮层」两条分支时表单会被重建：变宽把焦点交回内联输入框，
  // 变窄且已有查询或结果时直接展开浮层，避免输入与结果看起来消失了。
  React.useEffect(() => {
    if (narrow) {
      if (query !== '' || search !== null) setSearchPaneOpen(true)
      return
    }
    if (!searchPaneOpen) return
    setSearchPaneOpen(false)
    searchInput.current?.focus()
  }, [narrow])

  // 窄栏搜索浮层展开后自动聚焦；`Esc` 关闭并交还触发按钮焦点。
  React.useEffect(() => {
    if (searchPaneOpen) searchInput.current?.focus()
  }, [searchPaneOpen])

  // 页签切换后把当前页签滚入可视区：窄栏页签带可独立横向滚动。
  React.useEffect(() => {
    const strip = nav.current
    if (strip === null) return
    const active = strip.querySelector<HTMLButtonElement>('button[aria-current="page"]')
    if (active === null) return
    // 用视口坐标而不是 `offsetLeft`：页签带不是定位祖先，offsetLeft 可能相对整个工作台。
    const stripRect = strip.getBoundingClientRect()
    const activeRect = active.getBoundingClientRect()
    const start = activeRect.left - stripRect.left + strip.scrollLeft
    // 数据后台的进度在按钮右侧，横向滚动时一起带入可视区。
    const progressRect = active.querySelector('.ds-run-percent')?.getBoundingClientRect()
    const end = (progressRect ?? activeRect).right - stripRect.left + strip.scrollLeft
    if (start < strip.scrollLeft) strip.scrollTo({ left: Math.max(0, start - 8) })
    else if (end > strip.scrollLeft + strip.clientWidth) {
      strip.scrollTo({ left: end - strip.clientWidth + 8 })
    }
  }, [tab, language, narrow, tight, compactNav])

  // 菜单展开时聚焦第一项；点击菜单外收起。关闭后的焦点落点由调用方决定。
  React.useEffect(() => {
    if (!menuOpen) return undefined
    moreFirstItem.current?.focus()
    const onPointerDown = (event: PointerEvent): void => {
      const root = moreMenu.current
      if (root !== null && event.target instanceof Node && !root.contains(event.target)) setMenuOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [menuOpen])

  // 桌面端问财页与工作台同属主栏，全屏时一起显示。
  const fullscreenTarget = () => workbench.current?.closest('[data-global-panel]') ?? workbench.current
  React.useEffect(() => {
    const syncFullscreen = (): void => {
      setFullscreen(workbench.current !== null && document.fullscreenElement === fullscreenTarget())
    }
    document.addEventListener('fullscreenchange', syncFullscreen)
    return () => document.removeEventListener('fullscreenchange', syncFullscreen)
  }, [])

  const toggleFullscreen = async (): Promise<void> => {
    try {
      if (document.fullscreenElement === fullscreenTarget()) await document.exitFullscreen()
      else await fullscreenTarget()?.requestFullscreen()
      setFullscreenError(null)
    } catch {
      setFullscreenError('当前窗口无法切换工作台全屏。')
    }
  }

  const refreshStatus = React.useCallback(async () => {
    const seq = ++statusSeq.current
    setStatusRefreshing(true)
    try {
      const next = await api.fetchStatus()
      if (alive.current && seq === statusSeq.current) {
        setStatus(next)
        setStatusError(null)
      }
    } catch (cause) {
      if (alive.current && seq === statusSeq.current) setStatusError(messageOf(cause))
    } finally {
      // 较新的回读已经落地时，旧的迟到响应结束不得把「正在检查」重新点亮或熄灭。
      if (alive.current && seq === statusSeq.current) setStatusRefreshing(false)
    }
  }, [])

  React.useEffect(() => {
    void refreshStatus()
  }, [refreshStatus])

  // 行情缓存按数据目录与 Core 运行实例换代。工作台保持打开时，宿主可能换库或重启
  // Core；定期核对轻量运行身份，只有变化才落状态，避免整页无谓重渲染。
  React.useEffect(() => {
    let stopped = false
    const checkCoreIdentity = async (): Promise<void> => {
      if (stopped || document.visibilityState !== 'visible') return
      if (workbench.current === null || workbench.current.offsetParent === null) return
      try {
        const next = await api.fetchStatus()
        if (stopped) return
        setStatus((current) => {
          if (current === null) return next
          const same = current.isolation.dataDir === next.isolation.dataDir &&
            current.worker.instanceId === next.worker.instanceId
          return same ? current : next
        })
      } catch {
        // Core 重连窗口内读取可能失败；下一轮再核对，不把旧实例身份当作新缓存代次。
      }
    }
    const timer = window.setInterval(() => void checkCoreIdentity(), CORE_IDENTITY_POLL_MS)
    const checkWhenVisible = (): void => {
      if (document.visibilityState === 'visible') void checkCoreIdentity()
    }
    document.addEventListener('visibilitychange', checkWhenVisible)
    window.addEventListener('focus', checkWhenVisible)
    return () => {
      stopped = true
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', checkWhenVisible)
      window.removeEventListener('focus', checkWhenVisible)
    }
  }, [])

  React.useEffect(() => {
    if (!status?.runtime?.upgradePending || busy) return
    const timer = setInterval(() => void refreshStatus(), 5000)
    return () => clearInterval(timer)
  }, [status?.runtime?.upgradePending, busy, refreshStatus])

  /**
   * 显式「回读当前页事实」：候选、观察、监控沿用原事实信号；导入、数据中心与问财
   * 按 `refreshSignal` 重读各自已加载的事实。所有区域只在可见时读，不移动浏览位置。
   * 运行状态与协作诊断属于按需入口，不随这次页面回读自动请求。
   */
  const refreshFacts = (): void => {
    // 只推进当前页自己的事实信号。隐藏页签在切换时按 `active` 自行回读；
    // 这里若顺手推进它们，切过去会先补一次、入页再读一次，留下重复请求。
    bumpFactsForTab(tab)
    setRefreshSignal((value) => value + 1)
  }

  const { notify, banner } = useBannerHost()
  const onStartAnalysis = async (): Promise<void> => {
    if (props.onStartAnalysis === undefined || analysisBusy) return
    setAnalysisBusy(true)
    setAnalysisNotice(null)
    try {
      const outcome = await props.onStartAnalysis()
      if (!alive.current) return
      if (outcome.ok && !outcome.requiresNavigation) notify(outcome.message)
      else setAnalysisNotice(outcome)
    } catch (cause) {
      if (alive.current) setAnalysisNotice({ ok: false, message: `新建分析会话失败：${messageOf(cause)}` })
    } finally {
      if (alive.current) setAnalysisBusy(false)
    }
  }

  const onRetryPreparation = async (): Promise<void> => {
    setBusy(true)
    try {
      const next = await api.retryPreparation().catch(() => null)
      if (alive.current && next !== null) {
        setStatus(next)
        setStatusError(null)
        setRecoverNotice(null)
      }
      await refreshStatus()
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  /**
   * 维护入口：只按状态报文里实际报告的实例 ID 与 PID 终止无响应的 Core。
   * 身份不一致时服务端拒绝；这里不猜测、不按进程名杀进程。
   */
  const onRecoverCore = async (): Promise<void> => {
    const worker = status?.worker
    if (worker?.instanceId === undefined || worker.pid === undefined) return
    setBusy(true)
    setRecoverNotice(null)
    try {
      const next = await api.recoverCore({
        action: 'terminate-unresponsive',
        instanceId: worker.instanceId,
        pid: worker.pid,
      })
      if (!alive.current) return
      setStatus(next)
      setStatusError(null)
      setRecoverNotice(api.recoverNotice({ instanceId: worker.instanceId, pid: worker.pid }, next))
    } catch (cause) {
      if (alive.current) setRecoverNotice(`终止失败：${messageOf(cause)}`)
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  /**
   * 显式维护切换：只对运行记录里已经准备完整的候选发起。
   * 切换会短暂冻结写入；失败时服务端保留维护阶段、备份位置和原因。
   */
  const onSwitchVersion = async (targetVersion: string): Promise<void> => {
    setBusy(true)
    setMaintenanceNotice(null)
    try {
      const next = await api.switchRunVersion(targetVersion)
      if (!alive.current) return
      setStatus(next)
      setStatusError(null)
      const maintenance = next.runtime.maintenance
      setMaintenanceNotice(
        maintenance?.phase === 'resumed'
          ? `已切换到运行版本 ${next.runtime.currentVersion ?? targetVersion}；原回执与既有业务事实保留。`
          : `切换已完成，但维护阶段是 ${maintenance?.phase ?? '未知'}；请重新读取状态核对。`,
      )
    } catch (cause) {
      if (alive.current) setMaintenanceNotice(`切换未完成：${messageOf(cause)}`)
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  /** 确认目录级自动补取采用值；之后两端不再按启动顺序决定日程。 */
  const onAdoptConfig = async (marketAuto: boolean): Promise<void> => {
    setBusy(true)
    setMaintenanceNotice(null)
    try {
      const next = await api.adoptDirectoryConfig(marketAuto)
      if (!alive.current) return
      setStatus(next)
      setStatusError(null)
      setMaintenanceNotice(`已确认目录采用「自动补取${marketAuto ? '开启' : '关闭'}」；下次启动或重连生效。`)
    } catch (cause) {
      if (alive.current) setMaintenanceNotice(`确认目录配置失败：${messageOf(cause)}`)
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
          at: formatTime(new Date().toISOString()),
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
    try {
      setSearch(await api.searchSecurities(term, MAX_SEARCH_ROWS))
    } catch (cause) {
      setSearchError(messageOf(cause))
      setSearch(null)
    } finally {
      setSearching(false)
    }
  }

  /**
   * 全局搜索是外部引用：统一打开独立「证券详情」（Q47），不切页签，也不写候选队列
   * 位置、观察位置或查看标记。打开浮层本身不产生任何业务写入。
   */
  const openSearchResult = (item: SecuritySearchItem): void => {
    if (searching) return
    openSecurityDetail(item.securityId)
  }

  /**
   * 导入页「开始归类」（Q21/Q23）。
   *
   * 没有当前工作队列或队列已全部归类时直接生成最新默认队列并跳转；仍有待决定或
   * 稍后处理的证券时先读取当前范围与最新有效导入日，让用户选择继续或开始最新。
   */
  const startClassification = async (): Promise<void> => {
    try {
      const queue = await api.fetchQueue(1, 0)
      const current = queue.summary.queue
      if (queue.initialized === false || current.total === 0 || current.unprocessed === 0) {
        await recoverCommand('candidate.start', {}, crypto.randomUUID(), false)
        setCandidateEpoch((value) => value + 1)
        setTab('queue')
        return
      }
      setStartDialog({ queue, requestId: crypto.randomUUID(), error: null, busy: false })
    } catch (cause) {
      setStartDialog({ queue: null, requestId: crypto.randomUUID(), error: messageOf(cause), busy: false })
    }
  }

  const startLatestClassification = async (retry = false): Promise<void> => {
    if (startDialog === null || startDialog.busy) return
    setStartDialog({ ...startDialog, busy: true, error: null })
    try {
      await recoverCommand('candidate.start', {}, startDialog.requestId, retry)
      setStartDialog(null)
      setCandidateEpoch((value) => value + 1)
      setTab('queue')
    } catch (cause) {
      if (rejected(cause)) {
        setStartDialog({ ...startDialog, busy: false, error: messageOf(cause) })
      } else {
        setStartDialog({ ...startDialog, busy: false, error: '没有拿到确定结果；可用原请求核对，不会重复生成队列。' })
      }
    }
  }

  const continueCurrentClassification = async (): Promise<void> => {
    if (startDialog === null) return
    // 正在回看上一轮时先返回当前轮，再切到候选页（Q21/Q28）。
    if (startDialog.queue?.view === 'previous') {
      setStartDialog({ ...startDialog, busy: true, error: null })
      try {
        await recoverCommand('candidate.round', { action: 'return' }, crypto.randomUUID(), false)
      } catch (cause) {
        setStartDialog({ ...startDialog, busy: false, error: messageOf(cause) })
        return
      }
    }
    setStartDialog(null)
    setCandidateEpoch((value) => value + 1)
    setTab('queue')
  }

  const describeFilters = (filters: CandidateFilters, search: string): string => {
    const parts: string[] = []
    parts.push(filters.states.length === 5 ? '全部状态' : filters.states.map((state) => candidateStateLabel(state)).join('、'))
    if (filters.observation !== 'all') parts.push(filters.observation === 'member' ? '在观察组' : '未在观察组')
    if (filters.importDate !== null) {
      parts.push(filters.importDateEnd === undefined || filters.importDateEnd === null || filters.importDateEnd === filters.importDate
        ? `导入日 ${filters.importDate}` : `导入日 ${filters.importDate} 至 ${filters.importDateEnd}`)
    } else if (filters.backlog) {
      parts.push('历史积压（最近一次入选早于今天）')
    } else if (filters.library) {
      parts.push('全库范围')
    } else {
      parts.push('最近有效导入日')
    }
    if (search !== '') parts.push(`查找「${search}」`)
    return parts.join(' · ')
  }

  /**
   * 从个股详情/观察组进入周期复盘：记录预填身份并切到监控页签。
   * 预填只带对象身份，日期范围沿用监控页默认值；真正浏览结果仍由用户显式发起。
   */
  const openMonitoringReview = (input: { securityId?: string; groupId?: string }): void => {
    setMonitoringPrefill((current) => ({
      ...(input.securityId === undefined ? {} : { securityId: input.securityId }),
      ...(input.groupId === undefined ? {} : { groupId: input.groupId }),
      nonce: (current?.nonce ?? 0) + 1,
    }))
    setTab('monitoring')
  }

  const ready = status?.ready === true
  const nextStep = status?.python.nextStep
  const startupError = status?.worker.phase === 'failed' ? status.worker.lastExit?.reason : undefined
  const runtime = status?.runtime ?? null
  const maintenance = runtime?.maintenance ?? null
  const maintenanceCandidates = (runtime?.versions ?? []).filter((entry) => entry.ready && !entry.selected)
  const versionSwitchOff = (status?.worker.disabledCapabilities ?? []).includes('version-switch')
  const preparedVersion = runtime?.preparedVersion ?? null
  const activeVersion = status?.worker.runVersion ?? runtime?.currentVersion ?? null
  const activeDigest = runtime?.versions.find((entry) => entry.version === activeVersion)?.digest
  const reused = activeDigest && preparedVersion !== activeVersion &&
    runtime?.versions.find((entry) => entry.version === preparedVersion)?.digest === activeDigest
  const versionGap = preparedVersion !== null && activeVersion !== null && preparedVersion !== activeVersion &&
    !reused && !newerCore(activeVersion, preparedVersion)
    ? { prepared: preparedVersion, active: activeVersion }
    : null
  /**
   * 结论组只给「本端刚准备的那个候选」一个切换入口。
   * 每次切换都会冻结写入、取备份并重启 Core，把一排历史版本都做成按钮，
   * 一次误点就会把日用实例降级；其余候选只在技术详情里只读列出。
   */
  const rollback = maintenance?.reason === 'auto' && maintenance.phase === 'resumed' &&
    maintenance.targetVersion === activeVersion
    ? maintenanceCandidates.find((entry) => entry.version === maintenance.sourceVersion)
    : undefined
  const promotedCandidate = versionGap === null
    ? null
    : maintenanceCandidates.find((entry) => entry.version === preparedVersion) ?? null
  const otherCandidates = maintenanceCandidates.filter((entry) => entry !== promotedCandidate)
  const sharedConfig = runtime?.shared ?? null
  const needsAttention = (status !== null && (!ready || status.worker.phase === 'failed'))
    || statusError !== null
    || startupError !== undefined
    || runtime?.problem != null
  const contextIssueCount = surface === 'session' && sessionId !== undefined
    ? contextIssues.filter((issue) => issue.sessionId === sessionId).length
    : 0
  const showFullscreen = surface === 'main' && typeof document !== 'undefined' && document.fullscreenEnabled
  /** 当前运行版本对应的 schema；维护记录里也有，但这里按实际采用的版本显示。 */
  const currentSchema = runtime === null || runtime.currentVersion === null
    ? null
    : runtime.versions.find((entry) => entry.version === runtime.currentVersion)?.schemaVersion ?? null
  /** 结论组里优先展示的失败原因：读取失败、启动失败、版本问题或 Core 退出原因。 */
  const attentionReason = statusError
    ?? startupError
    ?? runtime?.problem?.message
    ?? (status?.worker.phase === 'failed' ? status.worker.detail ?? status.worker.lastExit?.reason : undefined)
  const attentionStep = nextStep
    ?? runtime?.maintenance?.failure?.message
    ?? (status?.worker.code === 'core-unresponsive' ? 'Core 连续无响应：可终止无响应实例后重新准备。' : undefined)
  /** 结论组不能只看 Python 预检：Core 阶段失败、状态读取失败或运行版本问题时同样未完成。 */
  const corePhase = status?.worker.phase
  const operational = status !== null
    && ready
    && corePhase !== 'failed'
    && statusError === null
    && runtime?.problem == null
  const conclusionBadge = statusRefreshing || (status === null && statusError === null)
    ? '正在检查'
    : operational
      ? corePhase === 'ready' ? '运行准备就绪' : `Core ${workerPhaseLabel(corePhase ?? 'stopped')}`
      : '运行准备未完成'
  const conclusionText = statusRefreshing
    ? '正在重新读取运行状态…'
    : status === null && statusError === null
      ? '正在检查运行准备…'
      : operational
        ? corePhase === 'ready'
          ? 'Core 已连接，可以正常读取与写入业务事实。'
          : corePhase === 'stopped'
            ? '运行准备就绪；首次使用业务时会启动 Core。'
            : '正在连接 Core；期间读写的实际结果以下方阶段与业务页面为准。'
        : attentionReason ?? '运行还没有就绪；可先重试准备，细节在「技术详情」里。'
  const attachment = {
    sessionId: surface === 'session' ? sessionId ?? null : null,
    inputActions: surface === 'session' ? inputActions : null,
    host,
  }

  /**
   * 复制技术详情里的完整原值：窄栏界面可能省略路径显示，但复制拿到的是全量。
   * @param field - 字段名，用于就地反馈。
   * @param value - 完整原值。
   */
  const copyDiagnostic = async (field: string, value: string): Promise<void> => {
    setCopyError(null)
    try {
      await navigator.clipboard.writeText(value)
      setCopiedField(field)
      window.setTimeout(() => setCopiedField((current) => (current === field ? null : current)), 1500)
    } catch {
      setCopiedField(null)
      setCopyError(`复制「${field}」失败：请手动选择原值复制。`)
    }
  }

  /**
   * 技术详情的一行：标签、等宽原值、需要时给复制按钮。原值始终完整渲染，
   * 窄栏只省略视觉显示（见 CSS），复制和读屏拿到的是同一份全部内容。
   */
  const diagnosticRow = (label: string, value: React.ReactNode, copy?: string, path = false) => (
    <React.Fragment key={label}>
      <span className="ds-diag-label" style={note}>{label}</span>
      <span className={path ? 'ds-diag-value ds-diag-path' : 'ds-diag-value'} style={mono}>{value}</span>
      {copy === undefined || copy === '' ? <span /> : (
        <button type="button" className="ds-diag-copy" style={textButton}
          aria-label={`复制${label}`} title={`复制${label}的完整原值`}
          onClick={() => void copyDiagnostic(label, copy)}>
          {copiedField === label ? '已复制' : '复制'}
        </button>
      )}
    </React.Fragment>
  )

  /** 只有真实值存在时才提供复制；缺值仍显示占位，不把占位复制出去。 */
  const pathRow = (label: string, value: string | null | undefined, fallback = '（待解析）') => (
    diagnosticRow(label, value ?? fallback, value ?? undefined, true)
  )

  const searchForm = (
    <form className="ds-search" onSubmit={(event) => void runSearch(event)}>
      <input
        ref={searchInput}
        type="search"
        aria-label="查找已导入证券"
        placeholder="搜索已导入证券"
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
  )

  // 查找结果：一行模式悬在顶栏下方，收成图标时放进搜索浮层卡片。
  const lookupPanel = search === null && searchError === null ? null : (
    <section className="ds-lookup" aria-label="证券查找结果" style={stack}>
      <div style={cardHeader}>
        <span style={cardTitle}>{search === null ? '查找证券' : `查找「${search.query}」`}</span>
        {search === null ? null : <span style={note}>{search.total} 只</span>}
        <span style={{ flex: 1 }} />
        <button type="button" style={button(false)} disabled={searching}
          onClick={() => closeSearch(true)}>关闭查找</button>
      </div>
      {searchError === null ? null : <p style={errorText} role="alert">{searchError}</p>}
      {search === null ? null : search.items.length === 0 ? (
        <span style={note}>没有找到已导入的证券，换一个名称或代码再试。</span>
      ) : (
        <ul style={list}>
          {search.items.map((item) => (
            <li key={item.securityId} style={{ ...row, borderTop: '1px solid var(--ds-border)', paddingBlock: 4 }}>
              <button type="button" style={{ ...button(false), flex: 1, justifyContent: 'flex-start', gap: 8 }}
                aria-label={`打开证券详情 ${item.name} ${item.code}`}
                disabled={searching} onClick={() => openSearchResult(item)}>
                <strong>{item.name}</strong> <span style={mono}>{item.code}</span>
              </button>
              <span style={badge(candidateStateTone(item.state))}>{candidateStateLabel(item.state)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )

  // 窄栏视觉顺序是「品牌 + 工具」在上、「页签」在下；DOM 顺序跟随可见顺序，
  // 键盘 Tab 才不会先走第二行页签、再跳回第一行工具。
  const brandSegment = (
    <div className="ds-brand">
      <img className="ds-brand-icon" src={liteLogo} width={32} height={32} alt="" />
      <span className="ds-brand-name">DailyScreen Lite</span>
    </div>
  )
  // 热更新可能暂时保留旧样式表；页签间距和字号内联，避免升级后仍按旧值挤在一起。
  // 首尾自动外边距在装得下时把整组居中；装不下时自动归零，首项从可视区左缘开始，
  // 不会像 `justify-content: center` 那样把溢出的一半藏到不可滚动的负方向。
  const percent = complete ? 100 : progress && progress.total > 0
    ? Math.min(100, Math.floor(progress.done * 100 / progress.total)) : null
  const navSegment = (
    <nav className="ds-nav" ref={nav} aria-label="DailyScreen 工作区"
      style={{ justifyContent: 'flex-start', gap: stacked ? 16 : narrow ? 12 : compactNav ? 8 : 'var(--ds-nav-gap, 24px)' }}>
      {TABS.map((view, index) => {
        const label = labels[view]
        return (
          <button key={view} type="button" aria-pressed={tab === view} aria-current={tab === view ? 'page' : undefined}
            className={view === 'data' ? 'ds-data-tab' : undefined}
            aria-label={tight || view === 'data' ? label : undefined}
            aria-description={view === 'data' && progress ? progressTitle(progress) : undefined}
            title={view === 'data' && progress ? progressTitle(progress) : tight ? label : undefined}
            style={{
              padding: narrow || compactNav ? '4px 8px' : '5px 12px',
              fontSize: narrow ? 13 : 14,
              marginInlineStart: index === 0 ? 'auto' : undefined,
              marginInlineEnd: index === TABS.length - 1 ? 'auto' : undefined,
            }}
            onClick={() => {
              setSearchPaneOpen(false)
              closeSearch()
              setTab(view)
            }}>
            {tabVisibleLabel(view, language, tight)}
            {view === 'data' && <>
              {!narrow && !compactNav && <span aria-hidden="true" className="ds-run-percent"
                data-value={warning ? '异常' : percent === null ? '' : `${percent}%`} />}
              {progress && <span aria-hidden="true" className="ds-run-line"
                data-state={warning ? 'warning' : complete ? 'success' : percent === null ? 'preparing' : 'running'}>
                <span style={{ width: warning ? '100%' : percent === null ? '35%' : `${percent}%` }} />
              </span>}
            </>}
          </button>
        )
      })}
    </nav>
  )
  const toolsSegment = (
    <div className="ds-tools">
      {needsAttention ? (
        <button type="button" ref={statusStrip} className="ds-status-strip"
          onClick={() => openDiagnostics(true, 'status')}
          title={statusError ?? startupError ?? runtime?.problem?.message ?? '运行与诊断'}>
          运行未就绪 · 查看
        </button>
      ) : null}
      {narrow ? (
        <>
          <button type="button" ref={searchTrigger} className="ds-search-trigger"
            aria-label="查找已导入证券" aria-expanded={searchPaneOpen} aria-haspopup="dialog"
            title="查找已导入证券"
            onClick={() => (searchPaneOpen ? closeSearchPane(true) : openSearchPane())}>
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
              <circle cx="10.8" cy="10.8" r="6.3"/><path d="m16 16 4.5 4.5"/>
            </svg>
          </button>
          {searchPaneOpen ? (
            <div className="ds-search-pane" role="dialog" aria-label="查找已导入证券">
              {searchForm}
              {lookupPanel}
            </div>
          ) : null}
        </>
      ) : searchForm}
      <button type="button" className="ds-refresh" aria-label="刷新"
        title="刷新当前页，保留浏览位置、筛选和正在编辑的内容"
        onClick={refreshFacts}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M20 10a8 8 0 1 0-.8 6M20 4v6h-6" />
        </svg>
      </button>
      {showFullscreen ? (
        <button type="button" className="ds-fullscreen" aria-label={fullscreen ? '退出工作台全屏' : '工作台全屏'}
          title={fullscreen ? '退出工作台全屏' : '工作台全屏'} aria-pressed={fullscreen} onClick={() => void toggleFullscreen()}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
            <path d={fullscreen ? 'M4 13h7v7m0-7-7 7m16-9h-7V4m0 7 7-7' : 'M14 4h6v6m0-6-7 7M10 20H4v-6m0 6 7-7'} />
          </svg>
        </button>
      ) : null}
      <div className="ds-more" ref={moreMenu}>
        <button type="button" ref={moreTrigger} className="ds-more-trigger" aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={versionGap === null ? '更多入口' : '更多入口（运行版本与本端准备的不同）'}
          title={surface === 'main' && props.onStartAnalysis !== undefined
            ? '插件设置、运行与诊断、新建分析会话'
            : '插件设置、运行与诊断'}
          onClick={() => (menuOpen ? closeMoreMenu() : setMenuOpen(true))}>
          <GearIcon size={18} />
          {versionGap === null ? null : <span className="ds-more-badge" aria-hidden="true" />}
        </button>
        {menuOpen ? (
          <div className="ds-more-menu" role="menu" aria-label="更多入口">
            <button type="button" role="menuitem" ref={moreFirstItem} onClick={() => showSettings('常规')}>插件设置</button>
            <button type="button" role="menuitem"
              aria-label={versionGap === null ? undefined : '运行与诊断（运行版本与本端准备的不同）'}
              onClick={() => openDiagnostics(false)}>
              运行与诊断
              {versionGap === null ? null : <span className="ds-more-badge" aria-hidden="true" />}
            </button>
            {surface === 'main' && props.onStartAnalysis !== undefined ? (
              <button type="button" role="menuitem" disabled={analysisBusy}
                onClick={() => {
                  closeMoreMenu()
                  void onStartAnalysis()
                }}>
                {analysisBusy ? '正在新建…' : '新建分析会话'}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  )

  return (
    <ReferenceProvider value={attachment}>
      <ChartViews.Provider value={chartViews}>
      <BannerContext.Provider value={notify}>
      <ChartSettingsProvider surface={surface}>
      <div
        className="dailyscreen-workbench"
        data-dailyscreen-surface={surface}
        data-dailyscreen-narrow={narrow ? 'true' : 'false'}
        data-dailyscreen-stacked={stacked ? 'true' : 'false'}
        data-dailyscreen-tight={tight ? 'true' : 'false'}
        // 热更新可能暂时保留上一版样式表（没有第三行）；固定三段网格，
        // 避免待核对段或空占位吃掉 1fr，把当前页推到窗口底部。
        style={{ gridTemplateRows: 'auto auto minmax(0, 1fr)' }}
        ref={workbench}
      >
        <header className="ds-topbar" onKeyDown={(event) => {
          if (event.key !== 'Escape') return
          if (searchPaneOpen) {
            closeSearchPane(true)
            return
          }
          if (menuOpen) {
            closeMoreMenu(true)
            return
          }
          if (search !== null || searchError !== null) closeSearch(true)
        }}>
          {topbarOrder(stacked).map((segment) => (
            <React.Fragment key={segment}>
              {segment === 'brand' ? brandSegment : segment === 'nav' ? navSegment : toolsSegment}
            </React.Fragment>
          ))}
          {fullscreenError === null ? null : <p className="ds-fullscreen-error" style={errorText} role="alert">{fullscreenError}</p>}
          {analysisNotice === null ? null : (
            <p className={analysisNotice.ok ? 'ds-analysis-notice' : 'ds-analysis-notice ds-analysis-failed'}
              style={analysisNotice.ok ? note : errorText} role={analysisNotice.ok ? 'status' : 'alert'}>
              {analysisNotice.message}
            </p>
          )}
          {contextIssueCount === 0 ? null : (
            <div className="ds-context-issue-notice" role="status"
              style={{ ...row, alignItems: 'center', gap: 8, paddingBlock: 4 }}>
              <span style={note}>
                有 {contextIssueCount} 条引用未绑定到消息：只读依据不可用，会话照常继续。
              </span>
              <button type="button" style={button(false)} onClick={() => setCollabOpen(true)}>
                查看协作诊断
              </button>
            </div>
          )}
          {narrow ? null : lookupPanel}
        </header>

        {banner}
        <PendingOperationsBanner />

        <WorkspacePage name="import" active={tab === 'import'}>
          <ImportWorkspace
            highlightedHandoff={highlightedHandoff}
            status={status}
            active={tab === 'import'}
            refreshSignal={refreshSignal}
            onReloadStatus={refreshStatus}
            onStartClassification={() => void startClassification()}
          />
        </WorkspacePage>
        <WorkspacePage name="wencai" active={tab === 'wencai'}>
          <WencaiWorkspace
            surface={surface}
            active={tab === 'wencai'}
            refreshSignal={refreshSignal}
            getFileActions={props.getFileActions}
            onGoImport={(id) => {
              setHighlightedHandoff(id)
              setTab('import')
            }}
          />
        </WorkspacePage>
        <WorkspacePage name="queue" active={tab === 'queue'}>
          <ChartScope.Provider value={tab === 'queue' ? chartPages : null}>
            <CandidateWorkspace
              groupCache={groupCache}
              active={tab === 'queue'}
              surface={surface}
              refreshToken={candidateEpoch}
              factsToken={candidateFacts}
              onGoImport={() => setTab('import')}
              onGoObservation={() => setTab('observation')}
              onOpenMonitoringReview={(input) => openMonitoringReview(input)}
            />
          </ChartScope.Provider>
        </WorkspacePage>
        <WorkspacePage name="observation" active={tab === 'observation'}>
          <ChartScope.Provider value={tab === 'observation' ? chartPages : null}>
            <ObservationWorkspace
              active={tab === 'observation'}
              factsToken={observationFacts}
              onOpenMonitoringReview={(input) => openMonitoringReview(input)}
            />
          </ChartScope.Provider>
        </WorkspacePage>
        <WorkspacePage name="monitoring" active={tab === 'monitoring'}>
          <MonitoringWorkspace
            active={tab === 'monitoring'}
            factsToken={monitoringFacts}
            initialSecurityId={monitoringPrefill?.securityId}
            initialGroupId={monitoringPrefill?.groupId}
            initialNonce={monitoringPrefill?.nonce}
            onOpenSecurityDetail={openSecurityDetail}
          />
        </WorkspacePage>
        <WorkspacePage name="data" active={tab === 'data'}>
          <MarketWorkspace onSettings={() => showSettings('行情数据')} active={tab === 'data'} onRun={receiveRun} refreshSignal={refreshSignal} onGoImport={() => setTab('import')} />
        </WorkspacePage>

        {settingsPage && <PluginSettingsDialog initial={settingsPage} compact={stacked}
          onClose={diagnose => {
            setSettingsPage(null)
            if (diagnose) openDiagnostics()
            else settingsTrigger.current?.focus({ preventScroll: true })
          }} />}
        <dialog className="ds-diagnostics" ref={diagnostics} aria-label="运行与诊断"
          onClose={onDiagnosticsClose}>
          <div style={stack}>
            <div style={cardHeader}>
              <h2>运行与诊断</h2>
              {status === null ? null : <span style={note}>插件 {status.plugin.version}</span>}
              <span style={{ flex: 1 }} />
              <button type="button" style={button(false)} aria-haspopup="dialog"
                title="查看已关联会话、在途写入与待裁决冲突（打开时才读取）"
                onClick={() => {
                  suppressDiagnosticsFocus.current = true
                  diagnostics.current?.close()
                  setCollabOpen(true)
                }}>
                协作诊断
              </button>
              <button type="button" style={button(false)} onClick={() => diagnostics.current?.close()}>关闭诊断</button>
            </div>

            <details open={historyOpen} onToggle={e => setHistoryOpen(e.currentTarget.open)}>
              <summary>AI 操作记录与撤销</summary>
              {historyOpen && <OperationHistory />}
            </details>
            {/* 第一组：用户先要知道「能不能用、为什么、下一步」。 */}
            <section className="ds-diagnostics-section" aria-label="结论" ref={diagnosticsConclusion} tabIndex={-1}>
              <div style={cardHeader}>
                <h3 className="ds-diag-heading">结论</h3>
                <span style={badge(operational ? 'ok' : 'warn')}>{conclusionBadge}</span>
              </div>
              <p className="ds-diag-conclusion" role="status">{conclusionText}</p>
              {attentionStep === undefined ? null : <span style={note}>下一步：{attentionStep}</span>}
              <div style={row}>
                <button type="button" style={button(!operational)} disabled={busy} onClick={() => void onRetryPreparation()}>
                  重新准备并重试
                </button>
                <button type="button" style={button(false)} disabled={busy} onClick={() => void refreshStatus()}>
                  重新读取状态
                </button>
                {status?.worker.code !== 'core-unresponsive' ||
                status.worker.instanceId === undefined ||
                status.worker.pid === undefined ? null : (
                  <button
                    type="button"
                    style={button(false)}
                    disabled={busy}
                    title="只按状态报告的实际实例 ID 与 PID 终止；身份不一致时服务端会拒绝"
                    onClick={() => void onRecoverCore()}
                  >
                    终止无响应的 Core
                  </button>
                )}
              </div>
              {recoverNotice === null ? null : <span style={note}>{recoverNotice}</span>}
              {maintenanceNotice === null ? null : <span style={note}>{maintenanceNotice}</span>}
              {runtime?.legacyLock === true ? (
                <p style={note} role="status">
                  旧版受管 worker 仍占用数据目录：请先在 Web 与桌面端停用旧插件，等它退出后点「重新准备并重试」，
                  新版会沿用原数据库、原件与缓存。
                </p>
              ) : null}
              {sharedConfig?.decisionRequired === true ? (
                <div style={row}>
                  <span style={note}>
                    两端登记的自动补取配置不一致（{sharedConfig.values.map((value) => (value ? '开启' : '关闭')).join(' / ')}）：
                    确认后，两端采用同一定时更新策略。尚未单独设置的导入补取会沿用该值。
                  </span>
                  <button type="button" style={button(false)} disabled={busy} onClick={() => void onAdoptConfig(true)}>
                    采用「自动补取开启」
                  </button>
                  <button type="button" style={button(false)} disabled={busy} onClick={() => void onAdoptConfig(false)}>
                    采用「自动补取关闭」
                  </button>
                </div>
              ) : null}
              {versionGap === null ? null : (
                <p style={{ ...note, color: color.error, margin: 0 }} role="status">
                  <strong>版本偏差：</strong>运行中的 Core 是 {versionGap.active}，本端插件准备的是 {versionGap.prepared}。
                  {runtime?.upgradeNotice ?? '无法确认自动升级条件，请核对运行版本后手动切换。'}
                </p>
              )}
              {reused ? <span style={note}>Core 文件相同，已复用当前运行版本，无需切换。</span> : null}
              {rollback && !versionGap ? (
                <div style={row}>
                  {rollbackTarget === rollback.version ? <>
                    <span style={note}>仅回退程序，保留当前数据。两端会短暂暂停写入。</span>
                    <button type="button" style={button(false)} disabled={busy || versionSwitchOff}
                      onClick={() => { setRollbackTarget(null); void onSwitchVersion(rollback.version) }}>
                      确认回退到 {rollback.version}
                    </button>
                    <button type="button" style={button(false)} onClick={() => setRollbackTarget(null)}>取消</button>
                  </> : <button type="button" style={button(false)} disabled={busy || versionSwitchOff}
                    onClick={() => setRollbackTarget(rollback.version)}>回退上次自动升级</button>}
                </div>
              ) : null}
              {promotedCandidate === null ? null : (
                <div style={row}>
                  <button
                    type="button"
                    style={button(false)}
                    disabled={busy || versionSwitchOff || status?.worker.phase !== 'ready'}
                    title={
                      versionSwitchOff
                        ? '当前 Core 不支持维护切换；请先停用两端旧版插件'
                        : '先核对在线端兼容性，再冻结写入、取得一致备份、迁移并自检'
                    }
                    onClick={() => void onSwitchVersion(promotedCandidate.version)}
                  >
                    切换到运行版本 {promotedCandidate.version}
                  </button>
                  <span style={note}>切换会先冻结写入、取得一致备份，再交班到目标版本。</span>
                </div>
              )}
              {versionSwitchOff ? (
                <span style={note}>
                  当前 Core 缺少 version-switch 能力：维护切换入口已关闭。先停用两端旧版插件，等旧 Core 释放数据目录后再启动新版。
                </span>
              ) : null}
            </section>

            {/* 第二组：正在运行的 Core 的阶段、版本与最近连接时间。 */}
            <section className="ds-diagnostics-section" aria-label="运行中的 Core">
              <h3 className="ds-diag-heading">运行中的 Core</h3>
              <div className="ds-diag-list">
                {diagnosticRow('阶段', status === null ? '（未连接）' : workerPhaseLabel(status.worker.phase))}
                {diagnosticRow(
                  '运行版本',
                  runtime === null || runtime.currentVersion === null
                    ? status?.worker.runVersion ?? '（数据目录尚未确认运行版本）'
                    : runtime.currentVersion,
                )}
                {diagnosticRow('本端准备版本', preparedVersion ?? '（未准备）')}
                {status?.worker.startedAt === undefined
                  ? null
                  : diagnosticRow('最近一次成功连接', formatTime(status.worker.startedAt))}
              </div>
              {status?.worker.startedAt === undefined ? null : <span style={note}>时间按北京时间显示。</span>}
            </section>

            {/* 第三组：默认折叠的技术详情；路径、ID、PID 与原始时间留在这里。 */}
            <details className="ds-diagnostics-detail">
              <summary>技术详情</summary>
              <div className="ds-diagnostics-detail-body" style={stack}>
                <div className="ds-diag-list">
                  {pathRow('数据目录', status?.isolation.dataDir)}
                  {pathRow('DSH Home', status?.isolation.dshHome)}
                  {diagnosticRow(
                    'Python',
                    status === null ? '（待检测）' : `${status.python.executable ?? '未找到'}（${status.python.source}）`,
                    status?.python.executable ?? undefined,
                    true,
                  )}
                  {pathRow('运行目录', runtime?.launch?.dir, '（无启动计划）')}
                  {diagnosticRow('历史可切换版本', otherCandidates.length === 0
                    ? '—'
                    : `${otherCandidates.map((entry) => entry.version).join('、')}（结论组不提供一键切换，避免误降级）`)}
                  {diagnosticRow('启动计划', runtime?.launch === null || runtime?.launch === undefined
                    ? '（无）'
                    : `${runtime.launch.version}（${runtime.launch.mode}）· ${runtime.launch.python}`)}
                  {diagnosticRow('Core 实例', [
                    status?.worker.instanceId ?? '—',
                    status?.worker.port === undefined ? '' : ` · 127.0.0.1:${status.worker.port}`,
                    status?.worker.runVersion === undefined ? '' : ` · 版本 ${status.worker.runVersion}`,
                    status?.worker.pid === undefined ? '' : ` · pid ${status.worker.pid}`,
                  ].join(''), status?.worker.instanceId)}
                  {diagnosticRow('宿主进程', `pid ${status?.isolation.hostPid ?? '—'}`)}
                  {diagnosticRow('自动重启', `${status?.worker.restartCount ?? 0} 次`)}
                  {diagnosticRow('维护阶段', maintenance === null
                    ? '—'
                    : `${maintenance.phase}${maintenance.sourceVersion === undefined ? '' : ` · 原版本 ${maintenance.sourceVersion}`}${maintenance.targetVersion === undefined ? '' : ` · 目标 ${maintenance.targetVersion}`}`)}
                  {diagnosticRow('切换备份', maintenance === null || maintenance.backupDir === null
                    ? '—'
                    : `${maintenance.backupDir}${maintenance.backupAvailable ? '' : '（清单不可读）'}`,
                  maintenance?.backupDir ?? undefined, true)}
                  {diagnosticRow('恢复接单', maintenance?.resumeBoundary === undefined
                    ? '—'
                    : `${maintenance.resumeBoundary.at} · ${maintenance.resumeBoundary.receipts} 条回执 · schema ${maintenance.resumeBoundary.schemaVersion}`)}
                  {diagnosticRow('维护失败', maintenance?.failure === undefined
                    ? '—'
                    : `${maintenance.failure.stage} / ${maintenance.failure.code}：${maintenance.failure.message}`)}
                  {diagnosticRow('目录配置', sharedConfig === null
                    ? '—'
                    : `定时更新${sharedConfig.confirmed
                      ? sharedConfig.marketAuto === true ? '开启（已确认）' : '关闭（已确认）'
                      : `待确认：${sharedConfig.values.map((value) => (value ? '开启' : '关闭')).join(' / ') || '尚未登记'}`}`)}
                  {diagnosticRow('schema', currentSchema === null ? '—' : String(currentSchema))}
                  {diagnosticRow('协议', status?.protocol === null || status?.protocol === undefined ? '—' : String(status.protocol))}
                  {diagnosticRow('API 前缀', API_PREFIX)}
                  {diagnosticRow('关闭的入口', status?.worker.disabledCapabilities === undefined
                    || status.worker.disabledCapabilities.length === 0
                    ? '—'
                    : status.worker.disabledCapabilities.map(disabledCapabilityLabel).join('；'))}
                  {diagnosticRow('可用协议', status?.worker.supportedProtocols === undefined
                    ? '—'
                    : status.worker.supportedProtocols.join('、'))}
                  {diagnosticRow('能力缺口', status?.worker.missingCapabilities === undefined
                    ? '—'
                    : `缺少 ${status.worker.missingCapabilities.join('、')}；该 Core 可用 ${(status.worker.availableCapabilities ?? []).join('、') || '未知'}`)}
                  {diagnosticRow('连接状态', status?.worker.detail ?? '—')}
                  {diagnosticRow('原因码', status?.worker.code === undefined
                    ? '—'
                    : `${status.worker.code}${status.worker.retryAfter === undefined ? '' : ` · ${status.worker.retryAfter} 后可自动重试`}`)}
                </div>
                <div>
                  <span style={note}>自检</span>
                  <ul style={list}>
                    {(status?.python.checks ?? []).map((check) => (
                      <li key={check.name} style={note}>
                        {check.ok ? '✓' : '✗'} {check.name}：{check.detail}
                      </li>
                    ))}
                  </ul>
                </div>
                <div style={row}>
                  <button type="button" style={button(false)} disabled={busy} onClick={() => void onDiagnosticCall()}>
                    {pendingRequestId === null ? '执行一次测试调用' : '用原 requestId 重试'}
                  </button>
                </div>
                {copyError === null ? null : <p style={errorText} role="alert">{copyError}</p>}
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
            </details>
          </div>
        </dialog>

        <CollaborationConflictToast />

        {securityDetail === null ? null : (
          <ChartScope.Provider value={chartPages}>
          <SecurityDetailOverlay
            key={`${securityDetail.securityId}:${securityDetail.nonce}`}
            securityId={securityDetail.securityId}
            narrow={narrow}
            onClose={() => setSecurityDetail(null)}
            onChanged={() => {
              // Q36：笔记/观察关系变化只同步业务事实，不切页签、不动浏览位置。
              bumpCandidateFacts()
              bumpObservationFacts()
            }}
            onOpenMonitoringReview={(input) => {
              setSecurityDetail(null)
              openMonitoringReview(input)
            }}
          />
          </ChartScope.Provider>
        )}

        {startDialog === null ? null : (
          <div style={{ position: 'fixed', inset: 0, zIndex: 45, background: 'rgba(0,0,0,0.35)', display: 'grid', placeItems: 'center', padding: 16 }}>
            <section role="dialog" aria-modal="true" aria-label="开始归类"
              style={{ width: 'min(560px, 100%)', background: color.surface, color: color.text, border: `1px solid ${color.borderStrong}`, borderRadius: 12, padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <strong>开始归类</strong>
              {startDialog.queue === null ? null : (
                <>
                  <span style={cardTitle}>当前工作队列</span>
                  <p style={{ margin: 0, ...note }}>
                    {describeFilters(startDialog.queue.filters, startDialog.queue.search)}
                  </p>
                  <p style={{ margin: 0 }}>
                    共 {startDialog.queue.summary.queue.total} 只 · 待归类 {startDialog.queue.summary.queue.unprocessed} 只
                    （待决定 {startDialog.queue.summary.queue.pending}、稍后处理 {startDialog.queue.summary.queue.later}）
                    · 已归类 {startDialog.queue.summary.queue.processed} 只
                  </p>
                  <span style={note}>
                    最新有效导入日 {startDialog.queue.latestImportDate ?? '—'}，当日去重 {startDialog.queue.latestImportTotal} 只。
                  </span>
                </>
              )}
              {startDialog.error === null ? null : <p style={errorText} role="alert">{startDialog.error}</p>}
              <div style={{ ...row, justifyContent: 'flex-end' }}>
                <button type="button" style={button(false)} disabled={startDialog.busy}
                  onClick={() => setStartDialog(null)}>取消</button>
                {startDialog.queue === null ? null : (
                  <>
                    <button type="button" style={button(false)} disabled={startDialog.busy}
                      onClick={() => void continueCurrentClassification()}>继续当前归类</button>
                    <button type="button" style={button(true)} disabled={startDialog.busy}
                      onClick={() => void startLatestClassification()}>
                      {startDialog.busy ? '正在生成…' : '开始最新归类'}
                    </button>
                  </>
                )}
              </div>
            </section>
          </div>
        )}

        <CollaborationPanel
          open={collabOpen}
          focusConflictId={pendingConflictId}
          onClose={() => {
            setCollabOpen(false)
            setPendingConflictId(null)
          }}
          onChanged={() => {
            // 面板动作可能来自人工或 Agent，无法细分对象；只回读当前可见区域。
            bumpFactsForTab(tab)
          }}
        />
      </div>
      </ChartSettingsProvider>
      </BannerContext.Provider>
      </ChartViews.Provider>
    </ReferenceProvider>
  )
}

function WorkspacePage({ name, active, children }: { name: Tab; active: boolean; children: React.ReactNode }): React.ReactElement {
  const heading = React.useId()
  return (
    <section className="ds-page" data-ds-page={name} hidden={!active} aria-labelledby={heading}>
      <div className="ds-page-content">
        <h1 id={heading} className="ds-page-title">{pageTitle(name)}</h1>
        {children}
      </div>
    </section>
  )
}



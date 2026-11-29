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

import {
  API_PREFIX,
  MAX_SEARCH_CHARS,
  MAX_SEARCH_ROWS,
  type SecuritySearchItem,
  type SecuritySearchResponse,
  type StatusPayload,
} from '../contracts/api.ts'
import type { ContextIssue } from '../contracts/collaboration.ts'
import { CandidateWorkspace } from './candidate-workspace.tsx'
import * as api from './api.ts'
import { marketFactsSignature, collaborationFactsSignature } from './collaboration-facts.ts'
import { CollaborationConflictToast, CollaborationPanel, subscribeCollaborationPanelOpen } from './collaboration.tsx'
import { recoverCommand, rejected } from './commands.ts'
import { messageOf } from './error.ts'
import { ImportWorkspace } from './import-workspace.tsx'
import { candidateStateLabel, candidateStateTone } from './labels.ts'
import { MarketWorkspace } from './market-workspace.tsx'
import { MonitoringWorkspace } from './monitoring-workspace.tsx'
import { ObservationWorkspace } from './observation-workspace.tsx'
import { PendingOperationsBanner } from './pending-operations.tsx'
import {
  readSurfacePreference,
  saveSurfacePreference,
} from './preferences.ts'
import { ReferenceProvider, type InputActionsLike } from './reference.tsx'
import { badge, button, cardHeader, cardTitle, errorText, list, mono, note, row, stack } from './theme.ts'
import { WencaiWorkspace } from './wencai-workspace.tsx'
import type { FileActions } from './wencai-transfer.ts'
import css from './workbench.css'
import liteLogo from './lite-logo.svg'

/** 宿主 client 上下文里工作台需要的结构化切片（不 import 宿主包）。 */
export interface WorkbenchHostContext {
  get?(name: string): unknown
}

/** 工作台挂载面。 */
export type WorkbenchSurface = 'main' | 'session'

/** 新建分析会话的结果；失败时 message 是给用户看的中文原因与下一步。 */
export interface StartAnalysisOutcome {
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

const TABS = ['wencai', 'import', 'queue', 'observation', 'monitoring', 'data'] as const
type Tab = typeof TABS[number]
const tabLabels: Record<Tab, string> = {
  wencai: '问财',
  import: '导入',
  queue: '候选归类',
  observation: '观察组',
  monitoring: '监控',
  data: '数据中心',
}

/** 右栏紧凑布局的容器宽度断点：更窄的右栏用更紧的间距。 */
const COMPACT_WIDTH = 720

/** 行情回读的轮询间隔：行情更新完成后把新事实并入候选/观察 token。 */
const MARKET_FACTS_POLL_MS = 15_000

/** 监控发布回读的轮询间隔：只比较监控自身的发布签名，变化才回读。 */
const MONITORING_FACTS_POLL_MS = 15_000

/** 协作回读的轮询间隔：其他会话的 Agent 写入没有本地 turn 结束信号可等。 */
const COLLAB_FACTS_POLL_MS = 20_000

/** 只有这些页签展示依赖协作事实（候选、观察、监控）；其它页签不轮询。 */
const COLLAB_FACT_TABS: readonly Tab[] = ['queue', 'observation', 'monitoring']

/** 工作台样式只注入一次：主区与右栏可能同时挂载，重复的 `<style>` 没有必要。 */
const STYLE_ATTRIBUTE = 'data-dailyscreen-workbench-style'
let styleInjected = false

function ensureWorkbenchStyle(): void {
  if (styleInjected || typeof document === 'undefined') return
  styleInjected = true
  try {
    if (document.querySelector(`style[${STYLE_ATTRIBUTE}]`) !== null) return
    const element = document.createElement('style')
    element.setAttribute(STYLE_ATTRIBUTE, '')
    element.textContent = css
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

/**
 * 共用工作台壳。
 * @param props - 挂载面、会话身份、输入动作、宿主服务与刷新信号。
 */
export function Workbench(props: WorkbenchProps): React.ReactElement {
  const { surface, host } = props
  // 页签与页面内视图偏好都按挂载面显式读写；不再依赖焦点或渲染先后推断。
  const sessionId = typeof props.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : undefined
  const inputActions = surface === 'session' ? props.inputActions ?? null : null
  const prefillBlocked = React.useRef(false)
  const onPrefillBlocked = React.useCallback((blocked: boolean) => {
    prefillBlocked.current = blocked
  }, [])
  const [status, setStatus] = React.useState<StatusPayload | null>(null)
  const [statusError, setStatusError] = React.useState<string | null>(null)
  const [tab, setActiveTab] = React.useState<Tab>(() => readSurfacePreference('tab', TABS, surface, 'import'))
  const [candidateEpoch, setCandidateEpoch] = React.useState(0)
  const [observationEpoch, setObservationEpoch] = React.useState(0)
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
  const [query, setQuery] = React.useState('')
  const [searching, setSearching] = React.useState(false)
  const [fullscreen, setFullscreen] = React.useState(false)
  const [fullscreenError, setFullscreenError] = React.useState<string | null>(null)
  const [search, setSearch] = React.useState<SecuritySearchResponse | null>(null)
  const [searchError, setSearchError] = React.useState<string | null>(null)
  const [compact, setCompact] = React.useState(false)
  const [analysisBusy, setAnalysisBusy] = React.useState(false)
  const [analysisNotice, setAnalysisNotice] = React.useState<StartAnalysisOutcome | null>(null)
  const [pendingOpen, setPendingOpen] = React.useState<{
    item: SecuritySearchItem
    target: 'queue' | 'observation'
    requestId: string
  } | null>(null)
  // 传输断了只代表结果未知：用同一个 requestId 重试，绝不换身份盲目重发。
  const [pendingRequestId, setPendingRequestId] = React.useState<string | null>(null)
  /**
   * 从监控提示只读定位候选：只带证券身份和递增 nonce 切到候选页，
   * 由候选页按 `candidate.detail` 打开临时详情；不写 `candidate.view` 游标。
   * 读取失败时再点一次「打开候选（只读）」即用新 nonce 重试。
   */
  const [candidateOpen, setCandidateOpen] = React.useState<{ securityId: string; nonce: number } | null>(null)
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
  const alive = React.useRef(true)
  const workbench = React.useRef<HTMLDivElement>(null)
  const diagnostics = React.useRef<HTMLDialogElement>(null)
  const searchInput = React.useRef<HTMLInputElement>(null)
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

  // 行情更新由数据中心自己轮询；工作台可见时每 15s 只看签名，变化才回读当前区域。
  // 行情只影响候选/观察/监控；监控发布由下面的 monitoring.signal 轮询。
  React.useEffect(() => {
    let baseline: string | null = null
    let timer: ReturnType<typeof setInterval> | null = null
    let stopped = false

    const pollMarket = async (): Promise<void> => {
      if (stopped || document.visibilityState !== 'visible') return
      if (workbench.current === null || workbench.current.offsetParent === null) return
      try {
        const status = await api.fetchMarketStatus(1, 0)
        if (stopped) return
        const signature = marketFactsSignature(status)
        // 第一次只记基线：启动时已有的历史轮次不触发一次无谓回读。
        if (baseline === null) {
          baseline = signature
          return
        }
        if (signature === baseline) return
        baseline = signature
        bumpMarketFactsForTab(tab)
      } catch {
        // 行情回读是可选增强：失败静默，等下一轮或下次可见时再试。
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
      timer = setInterval(() => void pollMarket(), MARKET_FACTS_POLL_MS)
    }
    const onVisibility = (): void => {
      if (document.visibilityState !== 'visible') {
        stopTimer()
        return
      }
      startTimer()
      void pollMarket()
    }

    document.addEventListener('visibilitychange', onVisibility)
    if (document.visibilityState === 'visible') {
      startTimer()
      void pollMarket()
    }
    return () => {
      stopped = true
      stopTimer()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [tab])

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

  // 右栏宽度由宿主决定：用容器宽度而不是视口宽度收紧间距。
  React.useEffect(() => {
    const element = workbench.current
    if (element === null || typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0
      if (width > 0) setCompact(width < COMPACT_WIDTH)
    })
    observer.observe(element)
    return () => observer.disconnect()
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

  /** 显式「刷新工作台事实」：用户主动要求，全部区域各回读一次。 */
  const refreshFacts = (): void => {
    bumpCandidateFacts()
    bumpObservationFacts()
    bumpMonitoringFacts()
  }

  const onStartAnalysis = async (): Promise<void> => {
    if (props.onStartAnalysis === undefined || analysisBusy) return
    setAnalysisBusy(true)
    setAnalysisNotice(null)
    try {
      const outcome = await props.onStartAnalysis()
      if (!alive.current) return
      setAnalysisNotice(outcome)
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
          : `切换已完成，但维护阶段是 ${maintenance?.phase ?? '未知'}；请刷新状态核对。`,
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

  /**
   * 从监控提示只读定位候选：切到候选页并给出证券身份 + nonce。
   *
   * 候选页按递增的 nonce 只读加载 `candidate.detail`，不写 `candidate.view` 游标；
   * 只有用户在临时详情里点「从这里继续归类」才保存位置。读取失败时再次点击本按钮
   * 即用新 nonce 重试，不会替用户移动队列。
   */
  const openCandidateFromMonitoring = (securityId: string): void => {
    setCandidateOpen((current) => ({ securityId, nonce: (current?.nonce ?? 0) + 1 }))
    setTab('queue')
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
  const sharedConfig = runtime?.shared ?? null
  const needsAttention = (status !== null && !ready) || statusError !== null || startupError !== undefined || runtime?.problem != null
  const contextIssueCount = surface === 'session' && sessionId !== undefined
    ? contextIssues.filter((issue) => issue.sessionId === sessionId).length
    : 0
  const showFullscreen = surface === 'main' && typeof document !== 'undefined' && document.fullscreenEnabled
  const attachment = {
    sessionId: surface === 'session' ? sessionId ?? null : null,
    inputActions: surface === 'session' ? inputActions : null,
    host,
  }

  return (
    <ReferenceProvider value={attachment}>
      <div
        className="dailyscreen-workbench"
        data-dailyscreen-surface={surface}
        data-dailyscreen-compact={compact ? 'true' : 'false'}
        ref={workbench}
      >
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
            <button type="button" aria-label="刷新工作台事实" title="重新读取候选、观察、监控与协作事实（不改变浏览位置）"
              onClick={refreshFacts}>
              刷新
            </button>
            {showFullscreen ? (
              <button type="button" className="ds-fullscreen" aria-label={fullscreen ? '退出工作台全屏' : '工作台全屏'}
                title={fullscreen ? '退出工作台全屏' : '工作台全屏'} aria-pressed={fullscreen} onClick={() => void toggleFullscreen()}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                  <path d={fullscreen ? 'M4 13h7v7m0-7-7 7m16-9h-7V4m0 7 7-7' : 'M14 4h6v6m0-6-7 7M10 20H4v-6m0 6 7-7'} />
                </svg>
              </button>
            ) : null}
            {surface === 'main' && props.onStartAnalysis !== undefined ? (
              <button type="button" className="ds-analysis-trigger" aria-label="新建分析会话" title="新建 DSH 分析会话并在右栏打开 DailyScreen 工作台"
                disabled={analysisBusy} onClick={() => void onStartAnalysis()}>
                {analysisBusy ? '正在新建…' : '新建分析会话'}
              </button>
            ) : null}
            <button type="button" aria-haspopup="dialog" className={needsAttention ? 'ds-diagnostics-trigger ds-status-issue' : 'ds-diagnostics-trigger'}
              onClick={() => diagnostics.current?.showModal()}>
              {needsAttention ? '查看运行状态' : '运行与诊断'}
            </button>
          </div>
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

        <PendingOperationsBanner />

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
            surface={surface}
            refreshToken={candidateEpoch}
            factsToken={candidateFacts}
            openSecurityId={candidateOpen?.securityId}
            openNonce={candidateOpen?.nonce}
            onGoImport={() => setTab('import')}
            onOpenMonitoringReview={(input) => openMonitoringReview(input)}
          />
        </WorkspacePage>
        <WorkspacePage name="observation" active={tab === 'observation'}>
          <ObservationWorkspace
            active={tab === 'observation'}
            refreshToken={observationEpoch}
            factsToken={observationFacts}
            onOpenMonitoringReview={(input) => openMonitoringReview(input)}
            onOpenCandidate={() => {
              setTab('queue')
              setCandidateEpoch((value) => value + 1)
            }}
          />
        </WorkspacePage>
        <WorkspacePage name="monitoring" active={tab === 'monitoring'}>
          <MonitoringWorkspace
            active={tab === 'monitoring'}
            factsToken={monitoringFacts}
            initialSecurityId={monitoringPrefill?.securityId}
            initialGroupId={monitoringPrefill?.groupId}
            initialNonce={monitoringPrefill?.nonce}
            onOpenCandidate={(securityId) => void openCandidateFromMonitoring(securityId)}
          />
        </WorkspacePage>
        <WorkspacePage name="data" active={tab === 'data'}>
          <MarketWorkspace active={tab === 'data'} />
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
              <button type="button" style={button(false)} aria-haspopup="dialog"
                title="查看已关联会话、在途写入与待裁决冲突（打开时才读取）"
                onClick={() => {
                  diagnostics.current?.close()
                  setCollabOpen(true)
                }}>
                协作诊断
              </button>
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
              <span style={note}>Core</span>
              <span style={mono}>
                {status === null
                  ? '（未连接）'
                  : `${workerPhaseLabel(status.worker.phase)}${status.worker.pid === undefined ? '' : ` · pid ${status.worker.pid}`} · 自动重启 ${status.worker.restartCount} 次`}
              </span>
              <span style={note}>Core 实例</span>
              <span style={mono}>
                {status?.worker.instanceId ?? '—'}
                {status?.worker.port === undefined ? '' : ` · 127.0.0.1:${status.worker.port}`}
                {status?.worker.runVersion === undefined ? '' : ` · 版本 ${status.worker.runVersion}`}
              </span>
              <span style={note}>运行版本</span>
              <span style={mono}>
                {runtime === null || runtime.currentVersion === null
                  ? '（数据目录尚未确认运行版本）'
                  : `${runtime.currentVersion}${runtime.launch === null ? '' : ` · 启动计划 ${runtime.launch.version}（${runtime.launch.mode}）`}`}
                {runtime?.launch === undefined || runtime?.launch === null ? '' : ` · ${runtime.launch.python}`}
              </span>
              {runtime?.launch === null || runtime?.launch === undefined ? null : (
                <>
                  <span style={note}>运行目录</span>
                  <span style={mono}>{runtime.launch.dir}</span>
                </>
              )}
              {sharedConfig === null ? null : (
                <>
                  <span style={note}>目录配置</span>
                  <span style={mono}>
                    自动补取
                    {sharedConfig.confirmed
                      ? sharedConfig.marketAuto === true ? '开启（已确认）' : '关闭（已确认）'
                      : `待确认：${sharedConfig.values.map((value) => (value ? '开启' : '关闭')).join(' / ') || '尚未登记'}`}
                  </span>
                </>
              )}
              {maintenance === null ? null : (
                <>
                  <span style={note}>维护阶段</span>
                  <span style={mono}>
                    {maintenance.phase}
                    {maintenance.sourceVersion === undefined ? '' : ` · 原版本 ${maintenance.sourceVersion}`}
                    {maintenance.targetVersion === undefined ? '' : ` · 目标 ${maintenance.targetVersion}`}
                  </span>
                  {maintenance.owner === undefined ? null : (
                    <>
                      <span style={note}>维护发起端</span>
                      <span style={mono}>
                        {maintenance.owner.label ?? maintenance.owner.profileKey ?? maintenance.owner.hostKey ?? '未知宿主'}
                        {maintenance.ownerOnline === undefined ? '' : maintenance.ownerOnline ? '（在线）' : '（已断开）'}
                      </span>
                    </>
                  )}
                  {maintenance.backupDir === null ? null : (
                    <>
                      <span style={note}>切换备份</span>
                      <span style={mono}>
                        {maintenance.backupDir}
                        {maintenance.backupAvailable ? '' : '（清单不可读）'}
                      </span>
                    </>
                  )}
                  {maintenance.resumeBoundary === undefined ? null : (
                    <>
                      <span style={note}>恢复接单</span>
                      <span style={mono}>
                        {maintenance.resumeBoundary.at} · {maintenance.resumeBoundary.receipts} 条回执 · schema {maintenance.resumeBoundary.schemaVersion}
                      </span>
                    </>
                  )}
                  {maintenance.failure === undefined ? null : (
                    <>
                      <span style={note}>维护失败</span>
                      <span style={mono}>
                        {maintenance.failure.stage} / {maintenance.failure.code}：{maintenance.failure.message}
                      </span>
                    </>
                  )}
                </>
              )}
              {status?.worker.disabledCapabilities === undefined || status.worker.disabledCapabilities.length === 0 ? null : (
                <>
                  <span style={note}>关闭的入口</span>
                  <span style={mono}>
                    {status.worker.disabledCapabilities.map(disabledCapabilityLabel).join('；')}
                  </span>
                </>
              )}
              {status?.worker.supportedProtocols === undefined ? null : (
                <>
                  <span style={note}>可用协议</span>
                  <span style={mono}>{status.worker.supportedProtocols.join('、')}</span>
                </>
              )}
              {status?.worker.missingCapabilities === undefined ? null : (
                <>
                  <span style={note}>能力缺口</span>
                  <span style={mono}>
                    缺少 {status.worker.missingCapabilities.join('、')}；该 Core 可用
                    {` ${(status.worker.availableCapabilities ?? []).join('、') || '未知'}`}
                  </span>
                </>
              )}
              {status?.worker.detail === undefined ? null : (
                <>
                  <span style={note}>连接状态</span>
                  <span style={mono}>{status.worker.detail}</span>
                </>
              )}
              {status?.worker.code === undefined ? null : (
                <>
                  <span style={note}>原因码</span>
                  <span style={mono}>
                    {status.worker.code}
                    {status.worker.retryAfter === undefined ? '' : ` · ${status.worker.retryAfter} 后可自动重试`}
                  </span>
                </>
              )}
              <span style={note}>宿主进程</span>
              <span style={mono}>pid {status?.isolation.hostPid ?? '—'}</span>
              <span style={note}>API 前缀</span>
              <span style={mono}>{API_PREFIX}</span>
            </div>
            {runtime?.legacyLock === true ? (
              <p style={note} role="status">
                旧版受管 worker 仍占用数据目录：请先在 Web 与桌面端停用旧插件，等它退出后点「重新准备并重试」，
                新版会沿用原数据库、原件与缓存。
              </p>
            ) : null}
            {runtime?.problem === null || runtime?.problem === undefined ? null : (
              <p style={errorText} role="alert">
                运行版本：{runtime.problem.message}（{runtime.problem.code}）
              </p>
            )}
            {sharedConfig?.decisionRequired === true ? (
              <div style={row}>
                <span style={note}>
                  两端登记的自动补取配置不一致（{sharedConfig.values.map((value) => (value ? '开启' : '关闭')).join(' / ')}）：
                  确认目录采用值后，两端启动与重连都按它执行。
                </span>
                <button type="button" style={button(false)} disabled={busy} onClick={() => void onAdoptConfig(true)}>
                  采用「自动补取开启」
                </button>
                <button type="button" style={button(false)} disabled={busy} onClick={() => void onAdoptConfig(false)}>
                  采用「自动补取关闭」
                </button>
              </div>
            ) : null}
            {maintenanceCandidates.length === 0 ? null : (
              <div style={row}>
                {maintenanceCandidates.map((entry) => (
                  <button
                    key={entry.version}
                    type="button"
                    style={button(false)}
                    disabled={busy || versionSwitchOff || status?.worker.phase !== 'ready'}
                    title={
                      versionSwitchOff
                        ? '当前 Core 不支持维护切换；请先停用两端旧版插件'
                        : '先核对在线端兼容性，再冻结写入、取得一致备份、迁移并自检'
                    }
                    onClick={() => void onSwitchVersion(entry.version)}
                  >
                    切换到运行版本 {entry.version}
                  </button>
                ))}
              </div>
            )}
            {versionSwitchOff ? (
              <span style={note}>
                当前 Core 缺少 version-switch 能力：维护切换入口已关闭。先停用两端旧版插件，等旧 Core 释放数据目录后再启动新版。
              </span>
            ) : null}
            {maintenanceNotice === null ? null : <span style={note}>{maintenanceNotice}</span>}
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
                  终止无响应的 Core（pid {status.worker.pid}）
                </button>
              )}
            </div>
            {recoverNotice === null ? null : <span style={note}>{recoverNotice}</span>}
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
    </ReferenceProvider>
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

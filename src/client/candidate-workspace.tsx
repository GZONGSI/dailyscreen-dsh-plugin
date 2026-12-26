/**
 * 候选归类工作台：固定名单、两轮切换、单股决定与批量处理。
 *
 * 位置由 Core 的固定工作队列决定：列表名称/行正文定位（Q34）、上一个/下一个只移动
 * 一位（Q1/Q3）、当前股票的决定成功后由 Core 自动前进（Q35）、队尾按 Q25/Q26 进入
 * 下一轮或继续处理、上一轮与当前轮双向切换（Q27–Q29）。筛选与排序会重新生成队列
 * （Q41/Q42），查找只过滤当前队列（Q46）。写入串行；响应按选择代际作废；保存成功
 * 而回读失败时保留回执并提示重试。
 * @module client/candidate-workspace
 */

import { renderPager } from './pagination.tsx'
import * as React from 'react'
import { TrackingLink } from './tracking-link.ts'

import {
  CANDIDATE_STATES,
  type CandidateAction,
  type CandidateActionItem,
  type CandidateActionOutcome,
  type CandidateFilters,
  type CandidateQueueResponse,
  type CandidateRoundAction,
  type CandidateRow,
  type CandidateSortColumn,
  type CandidateState,
  type ObservationGroup,
} from '../contracts/api.ts'
import type { JsonObject } from '../contracts/protocol.ts'
import * as api from './api.ts'
import { ApiFailure } from './api.ts'
import { batchEligible, batchRequests, type BatchCandidateAction, type CandidateRowAction, type CandidateRowPanelAction } from './candidate-actions.ts'
import { CandidateBatchBar, CandidateBatchDialog, CandidateBatchResults, batchCounts } from './candidate-batch.tsx'
import { ChartScope } from './market-chart.tsx'
import { CandidateDetailCard } from './candidate-detail.tsx'
import { CandidateList } from './candidate-list.tsx'
import { CandidateQueueList } from './candidate-queue-list.tsx'
import { CandidateRowPanel } from './candidate-row-panel.tsx'
import type { ObservationGroupCache } from './observation-group-cache.ts'
import { CandidateToolbar, DEFAULT_CANDIDATE_FILTERS, type BacklogEntry, type CandidateSummary } from './candidate-toolbar.tsx'
import { deliveryFilters } from './collaboration-facts.ts'
import { DeliverToSessionButton, securitiesScope } from './collaboration.tsx'
import { messageOf } from './error.ts'
import { candidateActionLabel } from './labels.ts'
import { recoverCommand, recoverCommandOutcome, type PendingCommand } from './commands.ts'
import { remember, initialChoice, saveSurfacePreference, type PreferenceSurface } from './preferences.ts'
import { badge, button, card, cardHeader, cardTitle, color, note, row, stack, textSize } from './theme.ts'

const NARROW_WIDTH = 760
const VIEW_MODES = ['card', 'list'] as const
type ViewMode = typeof VIEW_MODES[number]
const PAGE_SIZE = 100

export interface CandidateWorkspaceProps {
  active: boolean
  groupCache?: ObservationGroupCache
  /** 挂载面：视图偏好按面分别保存，主区与会话右栏不会互相覆盖。 */
  surface: PreferenceSurface
  /** 工作台内跨入口打开目标证券时递增，用于同一页签内重新定位。 */
  refreshToken?: number
  /** Agent 写入或协作操作后递增；只回读业务事实，不移动人工浏览位置。 */
  factsToken?: number
  onGoImport: () => void
  onGoObservation: () => void
}

async function invoke(name: string, input: Record<string, unknown>, requestId: string): Promise<JsonObject> {
  return (await api.execute(requestId, { name, input: input as JsonObject })).result
}

async function recover(name: string, input: Record<string, unknown>, requestId: string, retry: boolean): Promise<JsonObject> {
  return recoverCommand(name, input as JsonObject, requestId, retry)
}

function rejected(cause: unknown): boolean {
  return cause instanceof ApiFailure && (cause.rejected || cause.code === 'not-found' || cause.code === 'invalid-input')
}

interface PendingCommandView {
  name: 'candidate.navigate' | 'candidate.view' | 'candidate.filter' | 'candidate.round' | 'candidate.start'
  input: Record<string, unknown>
  requestId: string
}

interface PendingAction {
  action: CandidateAction
  requests: { requestId: string; items: CandidateActionItem[] }[]
  scope: { kind: 'single'; markViewed: boolean } | { kind: 'batch' }
}

interface PendingObservation {
  command: PendingCommand
  candidateId: string
  candidateName: string
  candidateCode: string
}

/** 候选归类工作区。 */
export function CandidateWorkspace(props: CandidateWorkspaceProps): React.ReactElement {
  const startTracking=React.useContext(TrackingLink)
  const [queue, setQueue] = React.useState<CandidateQueueResponse | null>(null)
  const [showResult, setShowResult] = React.useState(false)
  const completed = queue?.view === 'current' && queue.finished && queue.counts.total > 0
  const resultVisible = completed && showResult
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | { saved: string; message: string } | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [navError, setNavError] = React.useState<string | null>(null)
  const [pendingCommand, setPendingCommand] = React.useState<PendingCommandView | null>(null)
  const [pendingAction, setPendingAction] = React.useState<PendingAction | null>(null)
  const [pendingObservation, setPendingObservation] = React.useState<PendingObservation | null>(null)
  const [collapsedPending, setCollapsedPending] = React.useState<PendingAction | PendingObservation | PendingCommandView | null>(null)
  const [selection, setSelection] = React.useState<ReadonlyMap<string, CandidateRow>>(() => new Map())
  const [selectionToken, setSelectionToken] = React.useState<string | null>(null)
  const [anchor, setAnchor] = React.useState<string | null>(null)
  const [batchDialog, setBatchDialog] = React.useState<{ action: BatchCandidateAction; rows: CandidateRow[]; selected: number } | null>(null)
  const [batchResult, setBatchResult] = React.useState<CandidateActionOutcome | null>(null)
  const [narrow, setNarrow] = React.useState(false)
  const [queueCollapsed, setQueueCollapsed] = React.useState(false)
  const [mode, setMode] = React.useState(() => initialChoice('candidate-view', VIEW_MODES, props.surface))
  const [rowPanel, setRowPanel] = React.useState<{ candidate: CandidateRow; action: CandidateRowPanelAction; anchor?: HTMLElement | DOMRect } | null>(null)
  const [quoteBusy, setQuoteBusy] = React.useState(false)
  const pendingQuotes = React.useRef(new Map<string, string>())

  const queueRef = React.useRef<CandidateQueueResponse | null>(null)
  const writeRef = React.useRef(false)
  // 仅导航期间允许继续点队列。用最新版本串行提交最后一次点选。
  const switching = React.useRef(false)
  const queuedPick = React.useRef<string | null>(null)
  const [pickTarget, setPickTarget] = React.useState<string | null>(null)
  const commandSeq = React.useRef(0)
  const readSeq = React.useRef(0)
  // 翻页被另一条读取或命令取代时，旧请求的 finally 不再负责清除加载态。
  const nextRead = React.useCallback((spinner = false) => {
    setLoading(spinner)
    return ++readSeq.current
  }, [])
  const opened = React.useRef(0)
  const rootRef = React.useRef<HTMLDivElement | null>(null)
  const listRef = React.useRef<HTMLDivElement | null>(null)
  const listScroll = React.useRef(0)
  const listOffset = React.useRef(0)
  const listEntry = React.useRef<string | null>(null)
  const queueId = React.useId()

  /**
   * 采用一份队列快照。`navigationRevision` 只增不减：迟到或回执重放的旧快照
   * （版本更小）不能覆盖另一入口已经推进的位置与工作队列。
   */
  const applyQueue = React.useCallback((next: CandidateQueueResponse) => {
    const current = queueRef.current
    if (current !== null && next.navigationRevision < current.navigationRevision) return false
    // 首次进入卡片页的已完成队列默认展示结果页；同一队列从待处理变为完成时也自动展示。
    // 翻页、刷新和回看保留用户选择；换了新的队列范围则重新从详情开始。
    const completedNow = next.finished && next.view === 'current' && next.counts.total > 0
    if (!completedNow || (current !== null && next.selectionRevision !== current.selectionRevision)) {
      setShowResult(false)
    } else if (current === null || (current.view === 'current' && !current.finished)) {
      setShowResult(true)
    }
    if (current !== null && next.selectionRevision !== current.selectionRevision) {
      setSelection(new Map())
      setSelectionToken(null)
      setAnchor(null)
      setBatchDialog(null)
      setBatchResult(null)
    }
    queueRef.current = next
    setQueue(next)
    if (listOffset.current === next.offset) listScroll.current = listRef.current?.scrollTop ?? listScroll.current
    return true
  }, [])

  /** 当前候选身份；只有它的单股决定才自动前进、才直接采用回执里的新页。 */
  const currentCandidateId = React.useCallback(
    () => queueRef.current?.current?.candidateId ?? null, [],
  )

  /** 重读一页队列；返回是否拿到了可用事实（被作废的旧读取不算失败）。 */
  const load = React.useCallback(
    async (showSpinner = true, keepError = false, offset = queueRef.current?.offset ?? 0, propagate = false) => {
      const generation = commandSeq.current
      const read = nextRead(showSpinner)
      try {
        let next = await api.fetchQueue(PAGE_SIZE, offset, props.surface)
        if (offset > 0 && next.items.length === 0) {
          const lastOffset = Math.max(0, Math.ceil(next.total / PAGE_SIZE) - 1) * PAGE_SIZE
          next = await api.fetchQueue(PAGE_SIZE, lastOffset, props.surface)
        }
        if (generation !== commandSeq.current || read !== readSeq.current) return true
        applyQueue(next)
        if (!keepError) setError(null)
        return true
      } catch (cause) {
        if (propagate) throw cause
        if (read === readSeq.current && generation === commandSeq.current) setError(messageOf(cause))
        return false
      } finally {
        if (read === readSeq.current) setLoading(false)
      }
    },
    [applyQueue, nextRead],
  )

  /**
   * 回执重放后按最新事实读取当前证券所在页。读取接口按显式页偏移分页，
   * 所以先读第一页拿到真实位置，再按位置换算页偏移；不沿用旧回执里的页号。
   */
  const firstOpen = React.useRef(true)
  const loadCurrentPage = React.useCallback(async (): Promise<boolean> => {
    const read = nextRead()
    try {
      let next = await api.fetchQueue(PAGE_SIZE, 0, props.surface)
      if (read !== readSeq.current) return true
      if (firstOpen.current) {
        firstOpen.current = false
        const resetSort = !remember('display') && next.sort?.column && next.sort.column!=='queue'
        if (next.search || next.filters?.importDate || resetSort) {
          await recover('candidate.filter', {
            search:'', ...(next.filters?.importDate ? {filterPatch:{importDate:null,importDateEnd:null}} : {}),
            ...(resetSort ? {sort:{column:'queue',direction:'asc'}} : {}),
            ...(props.surface==='session'?{surface:'session'}:{}),
          }, crypto.randomUUID(), false)
          next = await api.fetchQueue(PAGE_SIZE,0,props.surface)
          if (read !== readSeq.current) return true
        }
      }
      const page = next.position === null
        ? 0
        : Math.floor((next.position - 1) / PAGE_SIZE) * PAGE_SIZE
      if (page !== 0) {
        next = await api.fetchQueue(PAGE_SIZE, page, props.surface)
        if (read !== readSeq.current) return true
      }
      return applyQueue(next)
    } catch (cause) {
      if (read === readSeq.current) setError(messageOf(cause))
      return false
    }
  }, [applyQueue, nextRead])

  const revealDetail = React.useCallback(() => {
    if (listRef.current !== null) {
      listScroll.current = listRef.current.scrollTop
      listOffset.current = queueRef.current?.offset ?? 0
    }
    setMode('card')
  }, [])

  /** 只回读业务事实：Agent 写入或协作操作后刷新，不推进队列位置。 */
  const reloadFacts = React.useCallback(async () => {
    const generation = commandSeq.current
    const read = nextRead()
    try {
      const next = await api.fetchQueue(PAGE_SIZE, queueRef.current?.offset ?? 0, props.surface)
      // 与 `load` 一致：命令提交或更新的读取开始后，旧响应不再落状态。
      if (generation !== commandSeq.current || read !== readSeq.current) return
      applyQueue(next)
    } catch (cause) {
      if (generation === commandSeq.current && read === readSeq.current) setError(messageOf(cause))
    }
  }, [applyQueue, nextRead])

  const factsSeen = React.useRef(props.factsToken ?? 0)

  React.useEffect(() => {
    const cache = props.groupCache
    if (!cache) return
    const refresh = () => {
      if (props.active && document.visibilityState === 'visible') cache.warm()
    }
    const changed = () => {
      cache.invalidate()
      refresh()
    }
    window.addEventListener(api.OBSERVATION_GROUPS_CHANGED, changed)
    document.addEventListener('visibilitychange', refresh)
    refresh()
    const timer = props.active ? window.setInterval(refresh, 30_000) : undefined
    return () => {
      window.removeEventListener(api.OBSERVATION_GROUPS_CHANGED, changed)
      document.removeEventListener('visibilitychange', refresh)
      window.clearInterval(timer)
    }
  }, [props.active, props.groupCache, props.factsToken, props.refreshToken])

  React.useEffect(() => {
    if (!props.active) return
    factsSeen.current = props.factsToken ?? 0
    if (props.refreshToken !== undefined && props.refreshToken !== opened.current) {
      opened.current = props.refreshToken
      setShowResult(false)
      revealDetail()
    }
    // 恢复已有队列或刚生成新队列时，服务端的当前位置才是准的：先读第一页拿到
    // 真实位置再取所在页，避免重开后列表停在第 1 页而详情在别处（Q9/Q23/Q42）。
    void loadCurrentPage()
  }, [props.active, props.refreshToken, loadCurrentPage, revealDetail])

  React.useEffect(() => {
    const token = props.factsToken ?? 0
    if (token === factsSeen.current) return
    if (!props.active) return
    factsSeen.current = token
    void reloadFacts()
  }, [props.active, props.factsToken, reloadFacts])

  React.useEffect(() => {
    const element = rootRef.current
    if (element === null) return undefined
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0
      if (width > 0) setNarrow(width < NARROW_WIDTH)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const applyCommandResult = React.useCallback((result: JsonObject | unknown): boolean => {
    try {
      return applyQueue(api.readCandidateQueue(result as JsonObject))
    } catch {
      return false
    }
  }, [applyQueue])

  /**
   * 采用导航/查看命令的紧凑回执（`compact`）：服务端只回报位置、当前证券、查看标记
   * 与计数，`items` 为空、本页行不变。页偏移或轮次变了就返回 false，由调用方按最新
   * 事实回读那一页——跨页导航仍只有一次必要读取。
   */
  const applyNavigationPatch = React.useCallback((result: JsonObject): boolean => {
    const current = queueRef.current
    const patch = result as unknown as Partial<CandidateQueueResponse> & { compact?: boolean }
    if (current === null || patch.compact !== true) return false
    if (typeof patch.navigationRevision !== 'number' || patch.navigationRevision < current.navigationRevision) return false
    if (patch.offset !== current.offset || patch.view !== current.view) return false
    if (patch.position === undefined || patch.counts === undefined || patch.summary === undefined) return false
    const currentId = patch.current?.candidateId ?? null
    const items = patch.current?.viewed === true
      ? current.items.map((row) => (
        row.candidateId === currentId && row.viewed !== true ? { ...row, viewed: true } : row))
      : current.items
    const next: CandidateQueueResponse = {
      ...current,
      items,
      current: patch.current ?? null,
      position: patch.position ?? null,
      counts: patch.counts,
      summary: patch.summary,
      tail: patch.tail ?? null,
      nextRound: patch.nextRound ?? null,
      finished: patch.finished ?? current.finished,
      hasPrevious: patch.hasPrevious ?? current.hasPrevious,
      hasNext: patch.hasNext ?? current.hasNext,
      inFilter: patch.inFilter ?? current.inFilter,
      nextSecurityIds: patch.nextSecurityIds ?? current.nextSecurityIds,
      navigationRevision: patch.navigationRevision,
      nextStep: patch.nextStep ?? current.nextStep,
      ...(patch.total !== undefined ? { total: patch.total } : {}),
      ...(patch.queueTotal !== undefined ? { queueTotal: patch.queueTotal } : {}),
    }
    queueRef.current = next
    setQueue(next)
    return true
  }, [])

  /**
   * 执行一条会改变工作队列位置的命令；成功时直接应用返回的队列快照。
   * 没有确定结果时保留原 requestId 供用户核对；明确的业务拒绝则回读真实状态。
   */
  const runCommand = React.useCallback(async function run(
    operation: PendingCommandView, retry = false,
  ): Promise<boolean> {
    if (writeRef.current || (pendingCommand !== null && !retry)) return false
    writeRef.current = true
    const generation = ++commandSeq.current
    // 命令开始前发出的读取，快照可能早于这次导航；返回时必须作废。
    nextRead()
    switching.current = !retry && (operation.name === 'candidate.navigate' || operation.name === 'candidate.view')
    if (operation.name === 'candidate.view' && typeof operation.input.candidateId === 'string') {
      setPickTarget(operation.input.candidateId)
    }
    let succeeded = false
    // 导航的写锁在本次调用内同步生效，足够拦住连点；先不为约 30 ms 内就会结束的
    // 快速切换提交一轮禁用态，等回执/失败结果真正需要界面反馈时再提交状态。
    if (operation.name !== 'candidate.navigate') setBusy(true)
    setError(null)
    setNavError(null)
    try {
      const outcome = await recoverCommandOutcome(
        operation.name, (props.surface==='session'?{...operation.input,surface:'session'}:operation.input) as JsonObject, operation.requestId, retry,
      )
      if (generation !== commandSeq.current) return false
      // 命令在途期间开始的读取也可能读到提交前的快照；统一在采用结果前作废。
      nextRead()
      setPendingCommand(null)
      // 回执重放只证明命令已提交；其中的位置快照可能已被另一入口推进，
      // 按最新事实回读，不凭旧行号继续导航（Q48）。
      // 导航/查看的紧凑回执只合并位置与当前证券；跨页或换轮时返回 false 走完整回读。
      const applied = !outcome.replayed && (outcome.result?.['compact'] === true
        ? applyNavigationPatch(outcome.result)
        : applyCommandResult(outcome.result))
      // 回执重放或回执里的队列不可用时，按最新事实读当前证券所在页；
      // 不沿用旧回执或旧列表的页偏移（03b/03c）。
      succeeded = applied || await loadCurrentPage()
      return succeeded
    } catch (cause) {
      if (generation !== commandSeq.current) return false
      if (rejected(cause)) {
        setPendingCommand(null)
        setError(messageOf(cause))
        await load(false, true)
      } else {
        setPendingCommand(operation)
        setNavError('没有拿到确定结果；可用原请求核对，不会重复推进位置。')
      }
      return false
    } finally {
      writeRef.current = false
      switching.current = false
      setBusy(false)
      const target = queuedPick.current
      queuedPick.current = null
      setPickTarget(null)
      const current = queueRef.current
      if (succeeded && target && current && target !== current.current?.candidateId) {
        void run({
          name: 'candidate.view',
          input: { candidateId: target, expectedRevision: current.navigationRevision, compact: true },
          requestId: crypto.randomUUID(),
        })
      }
    }
  }, [applyCommandResult, applyNavigationPatch, load, loadCurrentPage, nextRead, pendingCommand])

  const runRound = React.useCallback((action: CandidateRoundAction) => {
    void runCommand({ name: 'candidate.round', input: { action }, requestId: crypto.randomUUID() })
  }, [runCommand])

  /**
   * 卡片视图会直接展示当前候选的详情：只有这时才补记「已查看」（Q12）。
   * 列表视图只换当前位置，不写查看标记；同一位置失败后不自动重发。
   */
  const marking = React.useRef<string | null>(null)
  React.useEffect(() => {
    if (!props.active || mode !== 'card' || resultVisible) return
    const current = queue?.current
    if (current === null || current === undefined || current.viewed !== false) return
    if (busy || writeRef.current || pendingCommand !== null) return
    const revision = queue?.navigationRevision ?? 0
    const key = `${current.candidateId}:${revision}`
    if (marking.current === key) return
    marking.current = key
    void runCommand({
      name: 'candidate.view',
      input: { candidateId: current.candidateId, expectedRevision: revision, compact: true },
      requestId: crypto.randomUUID(),
    })
  }, [props.active, mode, resultVisible, queue, busy, pendingCommand, runCommand])

  const submitObservation = React.useCallback(async (operation: PendingObservation, retry = false): Promise<boolean> => {
    if (writeRef.current || pendingCommand !== null) return false
    writeRef.current = true
    const generation = ++commandSeq.current
    nextRead()
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const outcome = await recoverCommandOutcome(
        operation.command.name, (props.surface==='session'?{...operation.command.input,surface:'session'}:operation.command.input) as JsonObject, operation.command.requestId, retry,
      )
      if (generation !== commandSeq.current) return false
      nextRead()
      setPendingObservation(null)
      const result = outcome.result
      if (!outcome.replayed && operation.command.name === 'observation.observe' && Array.isArray(result.groups)) {
        props.groupCache?.observe(result.groups as unknown as ObservationGroup[])
      } else if (outcome.replayed) {
        props.groupCache?.invalidate()
        props.groupCache?.warm()
      }
      setNotice(typeof result.nextStep === 'string' ? result.nextStep : '观察动作已完成。')
      // 回执重放的位置快照按最新事实核对；只有刚提交、目标仍是当前候选且版本不旧时
      // 才直接采用。对非当前股票的动作按当前页回读，避免跨页时跳到别的位置。
      const targetsCurrent = operation.candidateId === currentCandidateId()
      if (!outcome.replayed && targetsCurrent && result.queue !== undefined && result.queue !== null &&
          applyCommandResult(result.queue)) {
        return true
      }
      // 重放或当前股票的动作按最新位置读当前页；非当前股票的行内动作保持当前页。
      const refreshed = outcome.replayed || targetsCurrent
        ? await loadCurrentPage()
        : await load(false)
      if (!refreshed) {
        setError(`${operation.candidateName}：观察动作已保存；读取最新候选队列失败，请稍后重新读取。`)
      }
      return true
    } catch (cause) {
      if (generation !== commandSeq.current) return false
      if (rejected(cause)) {
        setPendingObservation(null)
        props.groupCache?.invalidate()
        props.groupCache?.warm()
        setError(messageOf(cause))
        await load(false, true)
      } else {
        // 原请求交由工作台核对，不能再让模态选组框挡住核对入口。
        setPendingObservation(operation)
        setRowPanel(null)
      }
      return false
    } finally {
      writeRef.current = false
      setBusy(false)
    }
  }, [applyCommandResult, currentCandidateId, load, loadCurrentPage, nextRead, pendingCommand, props.groupCache])

  const submitAction = React.useCallback(async (operation: PendingAction, retry = false) => {
    if (writeRef.current || pendingCommand !== null) return
    writeRef.current = true
    const generation = ++commandSeq.current
    nextRead()
    setBusy(true)
    setError(null)
    setNotice(null)
    let appliedQueue = false
    let replayed = false
    // 只有目标是动作前的当前候选时，回执页才是界面应采用的下一页；对非当前股票的
    // 动作保持当前页并按最新事实回读（跨页允许必要回读，Q35/03c）。
    const currentBefore = currentCandidateId()
    const targetIsCurrent = (request: PendingAction['requests'][number]): boolean =>
      currentBefore !== null && request.items.length === 1 &&
      request.items[0]?.candidateId === currentBefore
    try {
      const outcomes: CandidateActionOutcome[] = []
      for (const request of operation.requests) {
        try {
          const outcome = await recoverCommandOutcome('candidate.act', {
            ...(props.surface==='session'?{surface:'session'}:{}),
            action: operation.action,
            mode: operation.scope.kind,
            ...(operation.scope.kind === 'single' && operation.scope.markViewed ? { markViewed: true } : {}),
            items: request.items,
          } as unknown as JsonObject, request.requestId, retry)
          nextRead()
          outcomes.push(api.readCandidateAction(outcome.result))
          if (outcome.replayed) {
            // 重放只证明决定已保存；位置快照可能已被另一入口推进。
            replayed = true
          } else if (operation.scope.kind === 'single' && targetIsCurrent(request) &&
              outcome.result.queue !== undefined && outcome.result.queue !== null) {
            appliedQueue = applyCommandResult(outcome.result.queue) || appliedQueue
          }
        } catch (cause) {
          if (!rejected(cause) || operation.scope.kind !== 'batch') throw cause
          outcomes.push({
            action: operation.action, requestId: request.requestId, requestIds: [],
            succeeded: 0, failed: request.items.length, nextStep: messageOf(cause),
            results: request.items.map((item) => ({
              candidateId: item.candidateId, code: item.candidateId.split('.')[0]!, name: '',
              success: false, state: null, revision: null, error: { code: 'rejected', message: messageOf(cause) },
            })),
          })
        }
      }
      setPendingAction(null)
      const result: CandidateActionOutcome = {
        requestId: operation.requests[0]!.requestId,
        requestIds: outcomes.flatMap((outcome) => outcome.requestIds ?? [outcome.requestId]),
        action: operation.action,
        results: outcomes.flatMap((outcome) => outcome.results),
        succeeded: outcomes.reduce((sum, outcome) => sum + outcome.succeeded, 0),
        failed: outcomes.reduce((sum, outcome) => sum + outcome.failed, 0),
        nextStep: '处理结果已记录。',
      }
      if (operation.scope.kind === 'batch') {
        setBatchResult(result)
        await load(false)
        if (result.failed === 0) {
          // Q33：批量操作全部成功后清空勾选（含勾选里不符合条件的行）。
          setSelection(new Map())
          setSelectionToken(null)
        } else {
          const failed = new Set(result.results.filter((entry) => !entry.success).map((entry) => entry.candidateId))
          setSelection((previous) => new Map([...previous].filter(([id]) => failed.has(id))))
        }
        setAnchor(null)
        return
      }
      const entry = result.results[0]
      if (entry === undefined) {
        setError('动作结果为空，请重新读取候选队列。')
        await load(false)
        return
      }
      if (!entry.success) {
        setError(`${entry.name || entry.code}：${entry.error?.message ?? '动作没有生效'}`)
        await load(false, true)
        return
      }
      const saved = `${entry.name || entry.code}：${candidateActionLabel(operation.action)}已保存`
      setNotice(saved)
      // 单股决定正常带着匹配当前页的队列回执，不再重复读同一页（03c）；
      // 回执重放、当前股票跨页但队列不可用时按最新位置读当前页；非当前股票的动作
      // 保持当前页回读。回读失败也保留“已保存”，另说跳转未确认。
      const singleCurrent = operation.scope.kind === 'single' && currentBefore !== null &&
        operation.requests.every((request) => targetIsCurrent(request))
      if (replayed || !appliedQueue) {
        const refreshed = replayed || singleCurrent ? await loadCurrentPage() : await load(false)
        if (!refreshed) {
          setError({ saved, message: '读取最新候选队列失败，请稍后重新读取。' })
        }
      }
    } catch (cause) {
      if (!rejected(cause)) {
        setPendingAction(operation)
      } else {
        setPendingAction(null)
        setError(messageOf(cause))
        await load(false, true)
      }
    } finally {
      if (generation === commandSeq.current) setBusy(false)
      writeRef.current = false
    }
  }, [applyCommandResult, currentCandidateId, load, loadCurrentPage, nextRead, pendingCommand])

  const submitSingleAction = React.useCallback((action: CandidateAction, item: CandidateActionItem) => {
    const requests: PendingAction['requests'] = [{ requestId: crypto.randomUUID(), items: [item] }]
    // 提交时固定卡片意图，结果未知时沿用同一载荷核对。
    const markViewed = props.active && mode === 'card' && action !== 'reclassify'
    void submitAction({ action, scope: { kind: 'single', markViewed }, requests })
  }, [submitAction, props.active, mode])

  const openCandidate = React.useCallback((candidateId: string) => {
    const current = queueRef.current
    if (switching.current && pendingCommand === null) {
      queuedPick.current = candidateId
      setPickTarget(candidateId)
      return
    }
    if (current === null || writeRef.current || busy || pendingCommand !== null) return
    if (listRef.current !== null) listEntry.current = candidateId
    setShowResult(false)
    revealDetail()
    if (current.current?.candidateId === candidateId) return
    void runCommand({
      name: 'candidate.view',
      input: { candidateId, expectedRevision: current.navigationRevision, compact: true },
      requestId: crypto.randomUUID(),
    })
  }, [busy, pendingCommand, revealDetail, runCommand])

  const navigate = React.useCallback((direction: 'previous' | 'next') => {
    const current = queueRef.current
    if (current === null || writeRef.current || busy || pendingCommand !== null) return
    void runCommand({
      name: 'candidate.navigate',
      input: {
        direction,
        expectedCursor: current.position === null ? -1 : current.position - 1,
        expectedRevision: current.navigationRevision,
        // 卡片视图会立即打开详情；列表视图只换当前位置，不标已查看（Q12）。
        markViewed: mode === 'card',
        compact: true,
      },
      requestId: crypto.randomUUID(),
    })
  }, [busy, mode, pendingCommand, runCommand])

  const retryCommand = React.useCallback(() => {
    if (pendingCommand === null) return
    void runCommand(pendingCommand, true)
  }, [pendingCommand, runCommand])

  const retryAction = React.useCallback(() => {
    if (pendingAction === null) return
    void submitAction(pendingAction, true)
  }, [pendingAction, submitAction])

  const applyView = React.useCallback((input: Record<string, unknown>) => {
    void runCommand({ name: 'candidate.filter', input, requestId: crypto.randomUUID() })
  }, [runCommand])

  const applyFilters = React.useCallback((patch: Partial<CandidateFilters>) => {
    applyView({ filterPatch: patch })
  }, [applyView])

  const setSearch = React.useCallback((value: string) => {
    applyView({ search: value })
  }, [applyView])

  const changeDate = React.useCallback((start: string | null, end: string | null) => {
    applyView({ filterPatch: { importDate: start, importDateEnd: end, library: false, backlog: false } })
  }, [applyView])

  const changeSort = React.useCallback((column: CandidateSortColumn) => {
    const current = queueRef.current
    if (current === null) return
    const direction = current.sort.column === column && current.sort.direction === 'asc' ? 'desc' : 'asc'
    applyView({ sort: { column, direction } })
  }, [applyView])

  const openBacklog = React.useCallback((entry: BacklogEntry) => {
    const states: CandidateState[] = entry === 'all' ? ['pending', 'later']
      : entry === 'pending' ? ['pending'] : ['later']
    applyView({
      // Q10：摘要入口按对应全库范围替换队列，原日期与搜索词不得缩小范围；
      // 再次点击同一入口时 refresh 让成员按最新状态重新生成。
      filters: { states, observation: 'all', importDate: null, importDateEnd: null, library: true, backlog: true },
      // Q44：历史积压默认按最近一次有效导入日从早到晚排列。
      sort: { column: 'lastSelectedOn', direction: 'asc' },
      search: '',
      refresh: true,
    })
  }, [applyView])

  const startLatest = React.useCallback(() => {
    void runCommand({ name: 'candidate.start', input: {}, requestId: crypto.randomUUID() })
  }, [runCommand])

  const openBatch = React.useCallback((action: BatchCandidateAction, rows?: CandidateRow[], selectedCount?: number) => {
    if (busy || writeRef.current || pendingCommand !== null) return
    const selectedRows = rows ?? [...selection.values()]
    const eligible = batchEligible(action, selectedRows)
    if (eligible.length === 0) {
      setError('勾选里没有可处理的股票。')
      return
    }
    setBatchResult(null)
    setBatchDialog({ action, rows: eligible, selected: selectedCount ?? selectedRows.length })
  }, [busy, pendingCommand, selection])

  const confirmBatch = React.useCallback(() => {
    if (batchDialog === null) return
    const items = batchDialog.rows.map((row) => ({ candidateId: row.candidateId, expectedRevision: row.revision }))
    setBatchDialog(null)
    const requests = batchRequests(items)
    void submitAction({ action: batchDialog.action, scope: { kind: 'batch' }, requests })
  }, [batchDialog, submitAction])

  const retryFailed = React.useCallback(async () => {
    if (batchResult === null) return
    const failed = batchResult.results.filter((entry) => !entry.success)
    if (writeRef.current || failed.length === 0) return
    writeRef.current = true
    setBusy(true)
    const items: CandidateActionItem[] = []
    try {
      for (const entry of failed) {
        try {
          const current = await api.fetchCandidate(entry.candidateId,0,props.surface)
          items.push({ candidateId: entry.candidateId, expectedRevision: current.revision })
        } catch (cause) {
          if (!(cause instanceof ApiFailure) || cause.code !== 'not-found') throw cause
        }
      }
    } catch (cause) {
      setError(messageOf(cause))
      return
    } finally {
      writeRef.current = false
      setBusy(false)
    }
    if (items.length === 0) {
      setError('这些候选已不存在，无法重试。')
      return
    }
    const requests = batchRequests(items)
    void submitAction({ action: batchResult.action, scope: { kind: 'batch' }, requests })
  }, [batchResult, submitAction])

  const toggleSelected = React.useCallback((candidateId: string, shift: boolean) => {
    const current = queueRef.current
    if (current === null || writeRef.current || pendingCommand !== null) return
    setSelectionToken(null)
    if (shift && anchor !== null) {
      const ids = current.items.map((item) => item.candidateId)
      const from = ids.indexOf(anchor)
      const to = ids.indexOf(candidateId)
      if (from >= 0 && to >= 0) {
        const [low, high] = from <= to ? [from, to] : [to, from]
        setSelection((previous) => {
          const next = new Map(previous)
          for (const item of current.items.slice(low, high + 1)) next.set(item.candidateId, item)
          return next
        })
        setAnchor(candidateId)
        return
      }
    }
    const selected = current.items.find((item) => item.candidateId === candidateId)
    if (selected === undefined) return
    setSelection((previous) => {
      const next = new Map(previous)
      if (next.has(candidateId)) next.delete(candidateId)
      else next.set(candidateId, selected)
      return next
    })
    setAnchor(candidateId)
  }, [anchor, pendingCommand])

  const toggleAll = React.useCallback(async () => {
    const current = queueRef.current
    if (current === null || writeRef.current || pendingCommand !== null) return
    const all = selection.size === current.total && (
      selectionToken === current.selectionToken ||
      (current.items.length === current.total && current.items.every((item) => selection.has(item.candidateId)))
    )
    if (all) {
      setSelection(new Map())
      setSelectionToken(null)
      setAnchor(null)
      return
    }
    writeRef.current = true
    setBusy(true)
    setError(null)
    try {
      const rows = new Map<string, CandidateRow>()
      for (let offset = 0; offset < current.total; offset += PAGE_SIZE) {
        const page = await api.fetchQueue(PAGE_SIZE, offset, props.surface)
        if (page.selectionRevision !== current.selectionRevision || page.selectionToken !== current.selectionToken) {
          throw new Error('候选范围已变化，请重新读取后重新全选。')
        }
        for (const item of page.items) rows.set(item.candidateId, item)
      }
      if (rows.size !== current.total) throw new Error('候选范围已变化，请重新读取后重新全选。')
      setSelection(rows)
      setSelectionToken(current.selectionToken)
      setAnchor(null)
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      writeRef.current = false
      setBusy(false)
    }
  }, [pendingCommand, selection, selectionToken])

  const backToList = async (focusRow = false, focusCandidateId?: string): Promise<void> => {
    const candidateId = listEntry.current ?? focusCandidateId ?? null
    listEntry.current = null
    if (listOffset.current !== queueRef.current?.offset) await load(false, false, listOffset.current)
    setMode('list')
    saveSurfacePreference('candidate-view', 'list', props.surface)
    requestAnimationFrame(() => {
      if (listRef.current === null) return
      listRef.current.scrollTop = listScroll.current
      if (!focusRow) return
      const selector = candidateId === null
        ? '[data-current] [data-open-candidate]'
        : `[data-candidate-id="${CSS.escape(candidateId)}"] [data-open-candidate]`
      const target = listRef.current.querySelector<HTMLButtonElement>(selector) ?? listRef.current
      target.focus({ preventScroll: true })
    })
  }

  const changeMode = (next: ViewMode): void => {
    if (next === 'card') {
      saveSurfacePreference('candidate-view', 'card', props.surface)
      revealDetail()
    } else if (next !== mode) {
      void backToList(listEntry.current !== null)
    }
  }

  const current = queue?.current ?? null
  const currentId = current?.candidateId ?? null
  const selectedRows = [...selection.values()]
  const counts = batchCounts(selectedRows)
  const allSelected = queue !== null && queue.total > 0 && queue.total === selection.size && (
    queue.selectionToken === selectionToken ||
    (queue.items.length === queue.total && queue.items.every((item) => selection.has(item.candidateId)))
  )
  const filters = queue?.filters ?? DEFAULT_CANDIDATE_FILTERS
  const queueToggleLabel = queueCollapsed ? '展开队列' : '收起队列'
  const actionBlocked = busy || pendingAction !== null || pendingObservation !== null
  const rowActionBlocked = actionBlocked || pendingCommand !== null
  const chartPages = React.useContext(ChartScope)
  const summary: CandidateSummary | null = queue?.summary ?? null
  const emptySearch = queue !== null && queue.search !== '' && queue.total === 0
  /** 有筛选条件（或来自摘要的整库/积压范围）但结果为空，与「还没有任何导入」不是一回事。 */
  const filteredEmpty = queue !== null && queue.total === 0 && queue.search === '' &&
    (queue.filters.library || queue.filters.backlog || queue.filters.importDate !== null ||
      (queue.filters.importDateEnd ?? null) !== null ||
      queue.filters.observation !== 'all' || queue.filters.states.length !== CANDIDATE_STATES.length)
  const emptyQueue = queue !== null && queue.queueTotal === 0 && !filteredEmpty
  const emptyFilter = filteredEmpty && !emptySearch

  const runRowAction = (candidate: CandidateRow, action: CandidateRowAction, anchor?: HTMLElement | DOMRect): void => {
    if (rowActionBlocked || writeRef.current) return
    if (action === 'observe' || action === 'leave' || action === 'newNote' || action === 'allNotes') {
      setRowPanel({ candidate, action, anchor })
      return
    }
    const item = { candidateId: candidate.candidateId, expectedRevision: candidate.revision }
    if (action === 'reclassify' || action === 'dismiss' || action === 'later') submitSingleAction(action, item)
  }

  const submitRowObservation = async (command: PendingCommand): Promise<boolean> => {
    if (rowPanel === null || rowActionBlocked || writeRef.current) return false
    const { candidateId, name, code } = rowPanel.candidate
    const decision = props.active && mode === 'card'
      ? { ...command, input: { ...command.input, markViewed: true } } : command
    return submitObservation({ command: decision, candidateId, candidateName: name, candidateCode: code })
  }

  const copyText = async (text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      setError(null)
      setNotice('已复制到剪贴板。')
    } catch {
      setNotice(null)
      setError('剪贴板不可用，请重试。')
    }
  }

  const refreshQuote = async (candidate: CandidateRow): Promise<void> => {
    if (quoteBusy || writeRef.current || pendingCommand !== null) return
    const { securityId, name } = candidate
    const pending = pendingQuotes.current.get(securityId)
    const requestId = pending ?? crypto.randomUUID()
    setQuoteBusy(true)
    setError(null)
    try {
      const result = await recover('market.refresh', { mode: 'single', securityId }, requestId, pending !== undefined)
      chartPages?.invalidate(securityId)
      pendingQuotes.current.delete(securityId)
      const message = typeof result.nextStep === 'string' ? result.nextStep : '已请求更新行情，可在数据中心查看进度。'
      setNotice(`${name}：${message}`)
    } catch (cause) {
      if (rejected(cause)) {
        pendingQuotes.current.delete(securityId)
        setError(messageOf(cause))
      } else {
        pendingQuotes.current.set(securityId, requestId)
        setError(`${name}：更新结果待核对，再点「单股更新」会按原请求重试。`)
      }
    } finally {
      setQuoteBusy(false)
    }
  }

  const closeRowPanel = (message?: string): void => {
    const candidateId = rowPanel?.candidate.candidateId
    setRowPanel(null)
    if (typeof message === 'string') setNotice(message)
    if (candidateId === undefined) return
    requestAnimationFrame(() => {
      const trigger = rowPanel?.anchor
      if (trigger instanceof HTMLElement && trigger.isConnected && !trigger.matches(':disabled')) {
        trigger.focus({ preventScroll: true })
        return
      }
      const list = listRef.current
      const selector = `[data-candidate-id="${CSS.escape(candidateId)}"] [data-candidate-actions]:enabled`
      const target = list?.querySelector<HTMLElement>(selector) ?? list
      if (target) target.focus({ preventScroll: true })
      else rootRef.current?.querySelector<HTMLElement>('.ds-security-actions button:enabled')?.focus({ preventScroll: true })
    })
  }

  const showSideQueue = mode === 'card' && !narrow
  const openResult = () => {
    setShowResult(true)
    if (mode === 'list') revealDetail()
  }
  const resultButton = completed && !emptySearch ? (
    <button type="button" style={{ ...button(false), padding: '2px 8px' }}
      disabled={rowActionBlocked} onClick={openResult}>归类结果</button>
  ) : null
  const pagination = queue && renderPager({
    label: '候选', offset: queue.offset, limit: PAGE_SIZE, total: queue.total,
    disabled: loading || busy || pendingCommand !== null,
    onPage: offset => void load(true, false, offset),
  })

  const roundActionBlocked = rowActionBlocked || queue === null
  const pending = pendingAction ?? pendingObservation ?? pendingCommand
  const collapsed = pending !== null && pending === collapsedPending && !error
  const closeFeedback = (): void => {
    setError(null)
    setNotice(null)
    setCollapsedPending(pending)
  }
  React.useEffect(() => {
    if (!notice || typeof window === 'undefined') return
    const timer = window.setTimeout(() => setNotice(null), 3500)
    return () => window.clearTimeout(timer)
  }, [notice])

  return (
    <div ref={rootRef} className="ds-candidate-workspace" data-view={mode}
      data-fill={showSideQueue ? 'detail' : undefined} hidden={!props.active}>
      <div className="ds-candidate-feedback-anchor">
        {collapsed ? (
          <button type="button" className="ds-candidate-reopen" onClick={() => setCollapsedPending(null)}>
            待核对
          </button>
        ) : error || pending || notice || loading ? (
          <section className="ds-candidate-feedback" aria-label="候选操作状态"
            data-tone={error ? 'error' : pending ? 'pending' : 'info'}>
            <div className="ds-candidate-feedback-body">
              {error && typeof error !== 'string' && <span role="status">{error.saved}</span>}
              {error && <span role="alert">{typeof error === 'string' ? error : error.message}</span>}
              {pendingAction && <>
                <span role="alert">归类结果待确认。</span>
                <button type="button" style={button(false)} disabled={busy} onClick={retryAction}>用原请求重试</button>
              </>}
              {pendingObservation && <>
                <span role="alert">观察动作结果未知（{pendingObservation.candidateName} · {pendingObservation.candidateCode}）。</span>
                <button type="button" style={button(false)} disabled={busy}
                  onClick={() => void submitObservation(pendingObservation, true)}>核对观察结果</button>
              </>}
              {pendingCommand && <>
                <span role="alert">{navError ?? '正在核对队列操作…'}</span>
                <button type="button" style={button(false)} disabled={busy} onClick={retryCommand}>
                  {pendingCommand.name === 'candidate.navigate' ? '重试切换' : '核对队列操作回执'}
                </button>
              </>}
              {!error && !pending && <span role="status">{loading ? '正在读取候选队列…' : notice}</span>}
            </div>
            {error || pending || !loading ? (
              <button type="button" className="ds-candidate-feedback-close" aria-label="关闭候选提示"
                onClick={closeFeedback}>×</button>
            ) : null}
          </section>
        ) : null}
      </div>
      <div className="ds-candidate-content" style={stack}>
        <CandidateToolbar
          active={props.active}
          ready={queue !== null}
          busy={busy || pendingCommand !== null}
          mode={mode}
          filters={filters}
          latestDate={queue?.dates[0]}
          search={queue?.search ?? ''}
          sort={queue?.sort ?? { column: 'queue', direction: 'asc' }}
          summary={summary}
          selectionCount={selection.size}
          batchCounts={counts}
          canResetSort={queue !== null && queue.sort.column !== 'queue'}
          onMode={changeMode}
          onDate={changeDate}
          onFilters={applyFilters}
          onSearch={setSearch}
          onResetSort={() => applyView({ sort: { column: 'queue', direction: 'asc' } })}
          onBatch={(action) => openBatch(action)}
          onBacklog={openBacklog}
        />


        {mode === 'list' && selection.size > 0 ? (
          <CandidateBatchBar
            selected={selection.size}
            counts={counts}
            busy={rowActionBlocked}
            onOpen={(action) => openBatch(action)}
            onClear={() => { setSelection(new Map()); setAnchor(null) }}
            deliverSlot={queue === null ? undefined : (<>
              {startTracking&&<button type="button" className="ds-observation-header-control"
                disabled={actionBlocked} onClick={()=>startTracking({source:'候选列表',securityIds:selectedRows.map(r=>r.securityId)})}>发起跟踪</button>}
              <DeliverToSessionButton
                source="candidate-list"
                scope={securitiesScope(
                  `候选列表 ${selection.size} 只`,
                  [...selection.values()].map((item) => ({
                    securityId: item.securityId,
                    code: item.code,
                    name: item.name,
                  })),
                  deliveryFilters(queue),
                )}
                disabled={actionBlocked}
                label={`把选中的 ${selection.size} 只发送到会话`}
                onDelivered={() => reloadFacts()}
              />
            </>)}
          />
        ) : null}

        {mode !== 'list' || batchResult === null ? null : (
          <CandidateBatchResults outcome={batchResult} busy={actionBlocked} onRetry={() => void retryFailed()} onClose={() => setBatchResult(null)} />
        )}

        <div
          className="ds-candidate-results"
          style={{
            display: 'grid',
            gridTemplateColumns: showSideQueue
              ? queueCollapsed ? '28px minmax(0, 1fr)' : 'minmax(190px, 240px) minmax(0, 1fr)'
              : 'minmax(0, 1fr)',
            gap: queueCollapsed ? 0 : 16,
            alignItems: mode === 'list' || !narrow ? 'stretch' : 'start',
          }}
        >
          {mode === 'list' ? (
            <div className="ds-candidate-list-pane" style={stack}>
              {queue === null ? null : <span style={note}>{queue.total} 只符合当前条件 {resultButton}</span>}
              <CandidateList
                rows={queue?.items ?? []}
                currentId={currentId}
                selection={selection}
                allSelected={allSelected}
                sort={queue?.sort ?? { column: 'queue', direction: 'asc' }}
                loading={loading || busy || pendingCommand !== null}
                actionBlocked={rowActionBlocked}
                active={props.active}
                scrollRef={listRef}
                onOpen={openCandidate}
                onAction={runRowAction}
                onBatch={(action, rows, selectedCount) => openBatch(action, rows, selectedCount)}
                onRefresh={(candidate) => void refreshQuote(candidate)}
                refreshing={quoteBusy}
                onClear={() => { setSelection(new Map()); setAnchor(null) }}
                onCopy={(text) => void copyText(text)}
                onToggle={toggleSelected}
                onToggleAll={() => void toggleAll()}
                onSort={changeSort}
              />
              {pagination}
            </div>
          ) : null}

          {showSideQueue ? (
            <div className="ds-candidate-queue-shell" data-collapsed={queueCollapsed || undefined}>
            <section id={queueId} className="ds-candidate-queue" style={queueCollapsed ? { ...card, display: 'none' } : card} aria-label="候选队列">
              <div className="ds-candidate-queue-head" style={{ ...cardHeader, alignItems: 'center' }}>
                <span style={cardTitle}>{queue?.view === 'previous' ? '上一轮队列' : '候选队列'}</span>
                {!resultVisible && resultButton ? resultButton : <span style={note}>{queue?.queueTotal ?? 0} 只</span>}
              </div>
              <CandidateQueueList key={queue?.offset} items={queue?.items ?? []} currentId={resultVisible ? null : currentId}
                active={props.active && !queueCollapsed} pendingId={pickTarget}
                disabled={loading || (busy && pickTarget === null) || pendingCommand !== null} onOpen={openCandidate} />
              {pagination}
            </section>
            <button type="button" aria-label={queueToggleLabel} aria-description={queueToggleLabel}
              aria-controls={queueId} aria-expanded={!queueCollapsed} className="ds-candidate-queue-toggle"
              onClick={() => setQueueCollapsed((collapsed) => !collapsed)}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d={queueCollapsed ? 'm9 6 6 6-6 6' : 'm15 6-6 6 6 6'} />
              </svg>
            </button>
            </div>
          ) : null}

          {mode === 'card' || (mode === 'list' && current !== null && !emptyQueue && !emptySearch && !emptyFilter) ? (
            <div data-detail-kept="true" style={{ display: mode === 'card' ? 'contents' : 'none' }}>
            {emptyQueue ? (
              <section style={{ ...card, borderStyle: 'dashed' }} aria-label="还没有候选">
                <div style={cardHeader}>
                  <span style={cardTitle}>还没有候选</span>
                </div>
                <p style={{ margin: 0 }}>还没有有效导入记录。先在「导入」里提交一个来源，发布成功后即可开始归类。</p>
                <div style={row}>
                  <button type="button" style={button(true)} onClick={props.onGoImport}>去导入</button>
                  <button type="button" style={button(false)} disabled={rowActionBlocked} onClick={startLatest}>
                    开始最新归类
                  </button>
                </div>
              </section>
            ) : emptySearch ? (
              <section style={{ ...card, borderStyle: 'dashed' }} aria-label="查找没有匹配">
                <div style={cardHeader}>
                  <span style={cardTitle}>查找没有匹配</span>
                </div>
                <p style={{ margin: 0 }}>当前工作队列里没有名称或代码匹配「{queue?.search}」的证券。队列位置保持不变。</p>
                <div style={row}>
                  <button type="button" style={button(true)} disabled={rowActionBlocked} onClick={() => setSearch('')}>
                    清除查找
                  </button>
                  <button type="button" style={button(false)} onClick={() => backToList(true)}>返回列表</button>
                  <button type="button" style={button(false)} onClick={props.onGoImport}>去导入</button>
                </div>
              </section>
            ) : emptyFilter ? (
              <section style={{ ...card, borderStyle: 'dashed' }} aria-label="没有匹配的候选">
                <div style={cardHeader}>
                  <span style={cardTitle}>没有匹配的候选</span>
                </div>
                <p style={{ margin: 0 }}>当前条件下没有候选；可以调整筛选或恢复默认队列。</p>
                <div style={row}>
                  <button type="button" style={button(true)} disabled={rowActionBlocked} onClick={startLatest}>
                    开始最新归类
                  </button>
                  <button type="button" style={button(false)} onClick={() => backToList(true)}>返回列表</button>
                </div>
              </section>
            ) : resultVisible ? (
              <section aria-label="归类结果" className="ds-candidate-complete" style={card}>
                <div style={{ ...stack, alignItems: 'center', gap: 24, margin: 'auto', textAlign: 'center' }}>
                  <div role="status" style={{ ...stack, alignItems: 'center', gap: 8 }}>
                    <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke={color.success}
                      strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <circle cx="12" cy="12" r="10" /><path d="m7 12 3.5 3.5L17 9" />
                    </svg>
                    <h2 style={{ margin: 0, fontSize: textSize.headline }}>当前队列已归类完成</h2>
                    <span style={note}>共完成 {queue.counts.total} 只</span>
                  </div>
                  <dl style={{ ...row, justifyContent: 'center', gap: 24, margin: 0 }}>
                    {(['observed', 'dismissed', 'cleared'] as const).map(key =>
                      key === 'cleared' && !queue.counts.cleared ? null : (
                        <div key={key}>
                          <dt style={note}>{{ observed: '已观察', dismissed: '暂不关注', cleared: '已清理' }[key]}</dt>
                          <dd style={{ margin: 0, fontSize: textSize.headline, fontWeight: 600 }}>{queue.counts[key]}</dd>
                        </div>
                      ))}
                  </dl>
                  <div style={{ ...row, justifyContent: 'center' }}>
                    <button type="button" style={button(true)} onClick={props.onGoObservation}>查看自选观察</button>
                    <button type="button" style={button(false)} onClick={() => backToList(true)}>返回列表</button>
                    {queue.previousRound && <button type="button" style={button(false)} disabled={rowActionBlocked}
                      onClick={() => runRound('previous')}>上一轮（{queue.previousRound.total}）</button>}
                  </div>
                  <span style={note}>{showSideQueue && !queueCollapsed ? '点击左侧证券可回看归类结果' : '返回列表可回看归类结果'}</span>
                </div>
              </section>
            ) : current === null ? (
              <section style={{ ...card, borderStyle: 'dashed' }} aria-label="没有当前候选">
                <span style={note}>当前工作队列还没有定位；从左侧队列选择一只证券开始归类。</span>
                <button type="button" style={button(false)} onClick={() => backToList(true)}>返回列表</button>
              </section>
            ) : (
              <CandidateDetailCard
                candidate={current}
                nearby={props.active && !rowActionBlocked && !loading ? queue?.nextSecurityIds : undefined}
                quote={queue?.items.find((item) => item.candidateId === current.candidateId) ?? null}
                position={queue?.position ?? null}
                queueSize={queue?.queueTotal ?? 0}
                inFilter={queue?.inFilter ?? true}
                busy={rowActionBlocked}
                navigationBusy={busy}
                hasPrevious={queue?.hasPrevious ?? false}
                hasNext={queue?.hasNext ?? false}
                tail={queue?.tail ?? null}
                view={queue?.view ?? 'current'}
                previousRound={queue?.previousRound ?? null}
                currentRound={queue?.currentRound ?? null}
                onNextRound={() => runRound('next')}
                onContinueRound={() => runRound('continue')}
                onPreviousRound={() => runRound('previous')}
                onReturnCurrent={() => runRound('return')}
                onAction={(action, anchor) => runRowAction(current, action, anchor)}
                onReclassify={() => runRowAction(current, 'reclassify')}
                onPrevious={() => navigate('previous')}
                onNext={() => navigate('next')}
                onBack={() => backToList(true)}
                onShowResult={completed && (narrow || queueCollapsed) ? openResult : undefined}
                onReload={() => void load(false)}
                deliverFilters={queue === null ? null : deliveryFilters(queue)}
                onDelivered={() => reloadFacts()}
              />
            )}
            </div>
          ) : null}
        </div>

        {queue !== null && queue.view === 'previous' ? (
          <p className="ds-observation-note" role="status">
            正在回看上一轮（{queue.counts.total} 只，位置 {queue.position ?? '—'}）。
            当前轮还剩 {queue.currentRound?.remaining ?? 0} 只；返回当前轮时会把这次回看期间重新归类的证券追加到队列末尾。
          </p>
        ) : null}

        {queue !== null && queue.tail !== null && mode === 'list' ? (
          <div style={row}>
            {queue.tail.kind === 'next-round' ? (
              <button type="button" style={button(true)} disabled={roundActionBlocked} onClick={() => runRound('next')}>
                下一轮（{queue.tail.remaining}）
              </button>
            ) : null}
            {queue.tail.kind === 'continue' ? (
              <button type="button" style={button(true)} disabled={roundActionBlocked} onClick={() => runRound('continue')}>
                继续处理（{queue.tail.remaining}）
              </button>
            ) : null}
            {queue.tail.kind === 'done' ? <span style={badge('ok')}>当前队列已完成</span> : null}
            {queue.previousRound === null ? null : (
              <button type="button" style={button(false)} disabled={roundActionBlocked} onClick={() => runRound('previous')}>
                上一轮（{queue.previousRound.total} 只）
              </button>
            )}
          </div>
        ) : null}
      </div>

      {rowPanel === null ? null : (
        <CandidateRowPanel anchor={rowPanel.anchor} candidate={rowPanel.candidate} action={rowPanel.action} disabled={rowActionBlocked}
          groupCache={props.groupCache}
          initialDetail={current?.candidateId === rowPanel.candidate.candidateId ? current : null}
          onObservationSubmit={submitRowObservation} onNotesChanged={async () => { await load(false) }} onClose={closeRowPanel} />
      )}

      {batchDialog === null ? null : (
        <CandidateBatchDialog
          action={batchDialog.action}
          rows={batchDialog.rows}
          selectedCount={batchDialog.selected}
          busy={busy}
          onConfirm={confirmBatch}
          onCancel={() => setBatchDialog(null)}
        />
      )}
    </div>
  )
}

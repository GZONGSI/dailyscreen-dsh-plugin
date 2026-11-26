/**
 * 候选归类工作台：筛选、队列、当前候选与批量处理。
 *
 * 读取与写入次序都在这里：浏览命令按服务端返回的游标与修订号推进，写入串行；
 * 归类动作与导航是两个请求，导航失败只重试导航，不重复归类。快速切换 A→B 时以
 * 较新的选择为准（响应按选择代际作废）。已应用条件与浏览路径由 Core 持久化，
 * 重开工作台或重启 worker 后恢复同一位置。
 * @module client/candidate-workspace
 */

import * as React from 'react'

import {
  MAX_CANDIDATE_ACTION_ITEMS,
  MAX_CANDIDATE_SEARCH_CHARS,
  type CandidateAction,
  type CandidateActionItem,
  type CandidateActionOutcome,
  type CandidateDetail,
  type CandidateFilters,
  type CandidateQueueResponse,
  type CandidateRow,
  type CandidateScope,
  type CandidateSelectionKind,
  type CandidateSort,
  type CandidateSortColumn,
  type CandidateState,
} from '../contracts/api.ts'
import type { JsonObject } from '../contracts/protocol.ts'
import * as api from './api.ts'
import { ApiFailure } from './api.ts'
import { skipObservation, type CandidateControl, type CandidateRowPanelAction } from './candidate-actions.ts'
import { CandidateBatchBar, CandidateBatchDialog, CandidateBatchResults } from './candidate-batch.tsx'
import { CandidateDetailCard } from './candidate-detail.tsx'
import { CandidateList } from './candidate-list.tsx'
import { CandidateRowPanel } from './candidate-row-panel.tsx'
import { deliveryFilters } from './collaboration-facts.ts'
import { DeliverToSessionButton, securitiesScope } from './collaboration.tsx'
import { messageOf } from './error.ts'
import { candidateActionLabel, candidateScopeLabel, candidateStateLabel, candidateStateTone } from './labels.ts'
import type { PendingCommand } from './commands.ts'
import { readSurfacePreference, saveSurfacePreference, type PreferenceSurface } from './preferences.ts'
import { openCandidateIntent, previewInQueue } from './preview.ts'
import { badge, button, card, cardHeader, cardTitle, color, errorText, list, listItem, note, row, stack } from './theme.ts'

const RESULT_OPTIONS: { value: CandidateState; label: string }[] = [
  { value: 'dismissed', label: '暂不关注' },
  { value: 'cleared', label: '已清理' },
]

const NARROW_WIDTH = 760
const VIEW_MODES = ['card', 'list'] as const
type ViewMode = typeof VIEW_MODES[number]
const PAGE_SIZE = 100
const DEFAULT_FILTERS: CandidateFilters = { importDate: null, selectionKinds: ['first', 'repeat'], scopes: ['unprocessed', 'processed'], observation: 'all' }

export interface CandidateWorkspaceProps {
  active: boolean
  /** 挂载面：视图偏好按面分别保存，主区与会话右栏不会互相覆盖。 */
  surface: PreferenceSurface
  /** 工作台内跨入口打开目标证券时递增，用于同一页签内重新定位。 */
  refreshToken?: number
  /** Agent 写入或协作操作后递增；只回读业务事实，不移动人工浏览位置。 */
  factsToken?: number
  /**
   * 外部入口（例如监控提示「打开候选」）的只读定位证券。
   *
   * 按 `candidate.detail` 加载临时详情，不写 `candidate.view` 游标；只有用户点
   * 「从这里继续归类」才保存位置。配合递增的 `openNonce` 使用：同一只证券再次
   * 打开（失败重试）也会重新加载。
   */
  openSecurityId?: string
  /** 外部只读定位的序号；每次显式打开都递增。 */
  openNonce?: number
  onGoImport: () => void
  /** 从当前候选的个股详情进入周期复盘；缺省不显示入口。 */
  onOpenMonitoringReview?: (input: { securityId: string }) => void
}

/** 把候选队列已应用的条件映射成交付依据；契约没有的字段不臆造。 */
async function invoke(name: string, input: Record<string, unknown>, requestId: string): Promise<JsonObject> {
  return (await api.execute(requestId, { name, input: input as JsonObject })).result
}

async function recover(name: string, input: Record<string, unknown>, requestId: string, retry: boolean): Promise<JsonObject> {
  const receipt = retry ? await api.fetchReceipt(requestId) : null
  return receipt === null ? invoke(name, input, requestId) : receipt.result
}

function rejected(cause: unknown): boolean {
  return cause instanceof ApiFailure && (cause.rejected || cause.code === 'not-found')
}

interface PendingNavigation {
  requestId: string
  direction: 'previous' | 'next'
  cursor: number
  revision: number
  afterSave: boolean
}

type QueuePosition = Pick<PendingNavigation, 'cursor' | 'revision'>
type ActionTarget = { kind: 'single'; item: CandidateActionItem } | { kind: 'batch'; items: CandidateActionItem[] }

interface PendingAction {
  action: CandidateAction
  requests: { requestId: string; items: CandidateActionItem[] }[]
  scope: { kind: 'single'; navigation: QueuePosition } | { kind: 'batch' }
  unresolvedId?: string
}

interface PendingObservation {
  command: PendingCommand
  candidateId: string
  candidateName: string
  candidateCode: string
  navigation: QueuePosition
}

interface PendingCleanup {
  requestId: string
  importDate: string | null
}

type PendingView = {
  name: 'candidate.filter' | 'candidate.restart'
  input: Record<string, unknown>
  requestId: string
}

type PendingSelection = {
  candidateId: string
  expectedRevision: number
  requestId: string
}

const inputStyle: React.CSSProperties = {
  padding: '3px 6px',
  borderRadius: 6,
  border: `1px solid ${color.borderStrong}`,
  background: 'transparent',
  color: 'inherit',
  fontSize: 12,
}

/** 候选归类工作区。 */
export function CandidateWorkspace(props: CandidateWorkspaceProps): React.ReactElement {
  const [queue, setQueue] = React.useState<CandidateQueueResponse | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [navBusy, setNavBusy] = React.useState(false)
  const [selectBusy, setSelectBusy] = React.useState(false)
  const [navError, setNavError] = React.useState<string | null>(null)
  const [pendingNav, setPendingNav] = React.useState<PendingNavigation | null>(null)
  const [pendingAction, setPendingAction] = React.useState<PendingAction | null>(null)
  const [pendingCleanup, setPendingCleanup] = React.useState<PendingCleanup | null>(null)
  const [pendingView, setPendingView] = React.useState<PendingView | null>(null)
  const [pendingSelection, setPendingSelection] = React.useState<PendingSelection | null>(null)
  const [pendingObservation, setPendingObservation] = React.useState<PendingObservation | null>(null)
  const [selection, setSelection] = React.useState<ReadonlyMap<string, CandidateRow>>(() => new Map())
  const [selectionToken, setSelectionToken] = React.useState<string | null>(null)
  const [anchor, setAnchor] = React.useState<string | null>(null)
  const [batchAction, setBatchAction] = React.useState<CandidateAction | null>(null)
  const [batchResult, setBatchResult] = React.useState<CandidateActionOutcome | null>(null)
  const [cleanupConfirm, setCleanupConfirm] = React.useState(false)
  const [search, setSearch] = React.useState('')
  const [narrow, setNarrow] = React.useState(false)
  const [queueCollapsed, setQueueCollapsed] = React.useState(false)
  const [mode, setMode] = React.useState(() => readSurfacePreference('candidate-view', VIEW_MODES, props.surface))
  const [rowPanel, setRowPanel] = React.useState<{ candidate: CandidateRow; action: CandidateRowPanelAction } | null>(null)
  /** 临时详情：从列表只读打开、尚未写入业务游标的候选。 */
  const [preview, setPreview] = React.useState<CandidateDetail | null>(null)
  const [previewLoading, setPreviewLoading] = React.useState(false)

  const queueRef = React.useRef<CandidateQueueResponse | null>(null)
  const writeRef = React.useRef(false)
  const selectSeq = React.useRef(0)
  const selecting = React.useRef<number | null>(null)
  const readSeq = React.useRef(0)
  const opened = React.useRef(0)
  const settleRef = React.useRef(false)
  const rootRef = React.useRef<HTMLDivElement | null>(null)
  const listRef = React.useRef<HTMLDivElement | null>(null)
  const listScroll = React.useRef(0)
  const previewRef = React.useRef<CandidateDetail | null>(null)
  const previewSeq = React.useRef(0)
  /** 外部只读定位已应用过的 `nonce|securityId`；重复渲染不重复读取。 */
  const openSeen = React.useRef<string | null>(null)

  const applyPreview = React.useCallback((next: CandidateDetail | null) => {
    previewRef.current = next
    setPreview(next)
    if (next === null) setPreviewLoading(false)
  }, [])

  /** 收起临时详情，并作废仍在路上的只读读取（不发任何业务命令）。 */
  const clearPreview = React.useCallback(() => {
    ++previewSeq.current
    applyPreview(null)
    setPreviewLoading(false)
  }, [applyPreview])

  const applyQueue = React.useCallback((next: CandidateQueueResponse) => {
    if (queueRef.current?.selectionToken !== next.selectionToken) {
      const visible = new Set(next.items.map((item) => item.candidateId))
      const previousOffset = queueRef.current?.offset
      setSelection((previous) => previousOffset === next.offset && next.total <= PAGE_SIZE
        ? new Map([...previous].filter(([id]) => visible.has(id)))
        : previous)
    }
    queueRef.current = next
    setQueue(next)
    setSearch(next.search)
  }, [])

  const load = React.useCallback(
    async (showSpinner = true, keepError = false, offset = queueRef.current?.offset ?? 0, propagate = false) => {
      const generation = selectSeq.current
      const read = ++readSeq.current
      if (showSpinner) setLoading(true)
      try {
        let next = await api.fetchQueue(PAGE_SIZE, offset)
        if (offset > 0 && next.items.length === 0) {
          const lastOffset = Math.max(0, Math.ceil(next.total / PAGE_SIZE) - 1) * PAGE_SIZE
          next = await api.fetchQueue(PAGE_SIZE, lastOffset)
        }
        if (generation !== selectSeq.current || read !== readSeq.current) return
        applyQueue(next)
        if (!keepError) setError(null)
        if (!next.current && !next.ended && next.items.length > 0 && !settleRef.current && !writeRef.current &&
            previewRef.current === null) {
          // 恢复上次位置只在没有临时详情时做：临时查看期间刷新不推进业务游标。
          const first = next.items[0]
          if (first === undefined) return
          settleRef.current = true
          const token = ++selectSeq.current
          await invoke('candidate.view', { candidateId: first.candidateId, expectedRevision: next.navigationRevision }, crypto.randomUUID())
          const opened = await api.fetchQueue(PAGE_SIZE, next.offset)
          if (token === selectSeq.current) applyQueue(opened)
        }
      } catch (cause) {
        if (propagate) throw cause
        settleRef.current = false
        if (read === readSeq.current && generation === selectSeq.current) setError(messageOf(cause))
      } finally {
        if (read === readSeq.current) setLoading(false)
      }
    },
    [applyQueue],
  )

  const revealDetail = React.useCallback(() => {
    listScroll.current = listRef.current?.scrollTop ?? listScroll.current
    setMode('card')
  }, [])

  /**
   * 只读刷新临时详情（笔记、观察关系或其他会话写入后）；不碰业务游标。
   */
  const refreshPreview = React.useCallback(async (): Promise<void> => {
    const shown = previewRef.current
    if (shown === null) return
    const token = ++previewSeq.current
    try {
      const next = await api.fetchCandidate(shown.candidateId)
      if (token === previewSeq.current && previewRef.current?.candidateId === shown.candidateId) applyPreview(next)
    } catch (cause) {
      if (token === previewSeq.current) setError(messageOf(cause))
    }
  }, [applyPreview])

  /**
   * 只回读业务事实：用于 Agent 写入/协作操作后的刷新。
   * 不触发 `candidate.view`，所以不会替用户推进浏览游标；已打开的临时详情也按
   * 同一信号只读刷新一次，避免展示旧修订号。
   */
  const reloadFacts = React.useCallback(async () => {
    const read = ++readSeq.current
    try {
      const next = await api.fetchQueue(PAGE_SIZE, queueRef.current?.offset ?? 0)
      if (read !== readSeq.current) return
      applyQueue(next)
      await refreshPreview()
    } catch (cause) {
      if (read === readSeq.current) setError(messageOf(cause))
    }
  }, [applyQueue, refreshPreview])

  const factsSeen = React.useRef(props.factsToken ?? 0)

  React.useEffect(() => {
    if (!props.active) {
      // 离开页签后不保留临时详情；隐藏期间的事实信号不记为已读，切回时随下面的
      // load() 补一次回读。
      clearPreview()
      return
    }
    // 回到页签：按 Core 保存的游标重新读取，并把隐藏期间积累的事实信号一并补齐。
    factsSeen.current = props.factsToken ?? 0
    if (props.refreshToken !== undefined && props.refreshToken !== opened.current) {
      opened.current = props.refreshToken
      // 显式打开（例如顶部查找）已经写了业务游标：收起临时详情看当前卡。
      clearPreview()
      revealDetail()
    }
    void load()
  }, [props.active, props.refreshToken, load, revealDetail, clearPreview])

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

  /**
   * 显式保存候选业务游标（`candidate.view`）：列表/临时详情里点「从这里继续归类」、
   * 上一个/下一个与动作后的前进都走这里。成功后收起临时详情；返回 true 表示 Core
   * 已经接受这次位置（失败按既有 requestId 恢复语义处理）。卡片队列行点击只打开
   * 临时详情，不走这里。
   */
  const selectCandidate = React.useCallback(
    async (candidateId: string): Promise<boolean> => {
      const starting = queueRef.current
      if (starting === null || writeRef.current) return false
      const previous = pendingSelection?.candidateId === candidateId ? pendingSelection : null
      if (starting.current?.candidateId === candidateId && selecting.current === null && pendingSelection === null) {
        // 已经是 Core 保存的当前位置：只收起临时详情，不重复写游标。
        clearPreview()
        return true
      }
      let operation = previous ?? { candidateId, expectedRevision: starting.navigationRevision, requestId: crypto.randomUUID() }
      const token = ++selectSeq.current
      ++readSeq.current
      setLoading(false)
      selecting.current = token
      setSelectBusy(true)
      setNavError(null)
      setPendingNav(null)
      setPendingSelection(null)
      try {
        const recoverExisting = previous !== null
        while (token === selectSeq.current) {
          try {
            await recover('candidate.view', { candidateId, expectedRevision: operation.expectedRevision },
              operation.requestId, recoverExisting)
            break
          } catch (cause) {
            if (!(cause instanceof ApiFailure) || cause.code !== 'state-conflict') throw cause
            const latest = await api.fetchQueue(PAGE_SIZE, starting.offset)
            if (recoverExisting) {
              if (token === selectSeq.current) applyQueue(latest)
              return false
            }
            operation = { candidateId, expectedRevision: latest.navigationRevision, requestId: crypto.randomUUID() }
          }
        }
        if (token === selectSeq.current) {
          const read = ++readSeq.current
          const opened = await api.fetchQueue(PAGE_SIZE, starting.offset)
          if (token === selectSeq.current && read === readSeq.current) {
            applyQueue(opened)
            // 显式继续成功：临时详情收起，详情卡回到 Core 保存的当前候选。
            clearPreview()
            return true
          }
        }
        return false
      } catch (cause) {
        if (token === selectSeq.current) {
          if (!rejected(cause)) setPendingSelection(operation)
          setError(messageOf(cause))
        }
        return false
      } finally {
        if (selecting.current === token) {
          selecting.current = null
          setSelectBusy(false)
        }
      }
    },
    [applyQueue, clearPreview, pendingSelection],
  )

  const navigateWith = React.useCallback(
    async (navigation: PendingNavigation, retry = false) => {
      const { requestId, direction, cursor, revision, afterSave } = navigation
      const generation = ++selectSeq.current
      setNavBusy(true)
      setNavError(null)
      try {
        await recover('candidate.navigate', {
          direction,
          expectedCursor: cursor,
          expectedRevision: revision,
        }, requestId, retry)
        if (generation !== selectSeq.current) return
        await load(false, false, queueRef.current?.offset ?? 0, true)
        if (generation === selectSeq.current) setPendingNav(null)
      } catch {
        if (generation !== selectSeq.current) return
        setPendingNav(navigation)
        setNavError(afterSave ? '已保存，切换失败。归类结果已保留。' : '切换失败，请重试。')
      } finally {
        setNavBusy(false)
      }
    },
    [load],
  )

  const navigate = React.useCallback(
    (direction: 'previous' | 'next') => {
      const current = queueRef.current
      if (current === null || writeRef.current || navBusy || selecting.current !== null) return
      void navigateWith({ requestId: crypto.randomUUID(), direction, cursor: current.cursor,
        revision: current.navigationRevision, afterSave: false })
    },
    [navigateWith, navBusy],
  )

  const retryNavigation = React.useCallback(() => {
    if (pendingNav === null || writeRef.current) return
    void navigateWith(pendingNav, true)
  }, [navigateWith, pendingNav])

  const finishSingleAction = React.useCallback(async (
    candidateId: string, navigation: QueuePosition | null, message: string,
  ) => {
    setError(null)
    setNotice(message)
    await load(false)
    const current = queueRef.current
    if (navigation !== null && current?.current?.candidateId === candidateId &&
        current.cursor === navigation.cursor && current.navigationRevision === navigation.revision) {
      await navigateWith({ ...navigation, direction: 'next', requestId: crypto.randomUUID(), afterSave: true })
    }
  }, [load, navigateWith])

  const performObservation = React.useCallback(async (operation: PendingObservation, retry = false) => {
    if (writeRef.current || navBusy || selecting.current !== null) return
    writeRef.current = true
    ++selectSeq.current
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const { command, candidateId, navigation } = operation
      let result: JsonObject
      try {
        result = await recover(command.name, command.input, command.requestId, retry)
      } catch (cause) {
        if (rejected(cause)) {
          setPendingObservation(null)
          setError(messageOf(cause))
          await load(false, true)
        } else {
          setPendingObservation(operation)
        }
        return
      }
      setPendingObservation(null)
      const nextStep = typeof result.nextStep === 'string' ? result.nextStep : '观察动作已完成。'
      await finishSingleAction(candidateId, navigation, nextStep)
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      writeRef.current = false
      setBusy(false)
    }
  }, [finishSingleAction, load, navBusy])

  const submitObservation = (command: PendingCommand): boolean => {
    const queue = queueRef.current
    const current = queue?.current
    if (!queue || !current || current.candidateId !== command.input.candidateId ||
        current.revision !== command.input.expectedRevision || writeRef.current ||
        navBusy || selecting.current !== null || pendingObservation !== null ||
        pendingAction !== null || pendingCleanup !== null) return false
    void performObservation({
      command,
      candidateId: current.candidateId,
      candidateName: current.name,
      candidateCode: current.code,
      navigation: { cursor: queue.cursor, revision: queue.navigationRevision },
    })
    return true
  }

  const performAction = React.useCallback(
    async (operation: PendingAction, retry = false) => {
      if (writeRef.current) return
      writeRef.current = true
      ++selectSeq.current
      const { action, scope, requests } = operation
      let unresolvedId = requests[0]!.requestId
      setBusy(true)
      setError(null)
      setNotice(null)
      try {
        const outcomes: CandidateActionOutcome[] = []
        for (const request of requests) {
          unresolvedId = request.requestId
          try {
            const outcome = await recover('candidate.act', { action, items: request.items }, request.requestId, retry)
            outcomes.push(api.readCandidateAction(outcome))
          } catch (cause) {
            if (!rejected(cause) || scope.kind !== 'batch') throw cause
            outcomes.push({
              action, requestId: request.requestId, requestIds: [], succeeded: 0, failed: request.items.length,
              nextStep: messageOf(cause),
              results: request.items.map((item) => ({
                candidateId: item.candidateId, code: item.candidateId.split('.')[0]!, name: '',
                success: false, state: null, revision: null, error: { code: 'rejected', message: messageOf(cause) },
              })),
            })
          }
        }
        setPendingAction(null)
        const result: CandidateActionOutcome = {
          requestId: requests[0]!.requestId,
          requestIds: outcomes.flatMap((outcome) => outcome.requestIds ?? [outcome.requestId]),
          action,
          results: outcomes.flatMap((outcome) => outcome.results),
          succeeded: outcomes.reduce((sum, outcome) => sum + outcome.succeeded, 0),
          failed: outcomes.reduce((sum, outcome) => sum + outcome.failed, 0),
          nextStep: '处理结果已记录。',
        }
        if (scope.kind === 'batch') {
          setBatchResult(result)
          await load(false)
          const failed = new Set(
            result.results.filter((entry) => !entry.success).map((entry) => entry.candidateId),
          )
          setSelection((previous) => new Map([...previous].filter(([id]) => failed.has(id))))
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
          setError(`${entry.name}：${entry.error?.message ?? '动作没有生效'}`)
          // 重新读取队列时保留刚才的业务原因：过期动作要提示刷新，而不是一闪而过。
          await load(false, true)
          return
        }
        await finishSingleAction(entry.candidateId, action === 'reclassify' ? null : scope.navigation,
          `${entry.name}：${candidateActionLabel(action)}已保存（回执 ${result.requestId}）`)
      } catch (cause) {
        if (!rejected(cause)) {
          setPendingAction({ ...operation, unresolvedId })
          setError('没有拿到确定结果；可用原 requestId 重试，不会重复写入。')
        } else {
          setPendingAction(null)
          setError(messageOf(cause))
          await load(false, true)
        }
      } finally {
        writeRef.current = false
        setBusy(false)
      }
    },
    [finishSingleAction, load],
  )

  const submitAction = React.useCallback((action: CandidateAction, target: ActionTarget) => {
    if (writeRef.current || selecting.current !== null || pendingAction !== null || pendingCleanup !== null || pendingObservation !== null || navBusy) return
    const current = queueRef.current
    let scope: PendingAction['scope'] = { kind: 'batch' }
    if (target.kind === 'single') {
      if (current === null || current.current?.candidateId !== target.item.candidateId) return
      scope = { kind: 'single', navigation: { cursor: current.cursor, revision: current.navigationRevision } }
    }
    const items = target.kind === 'single' ? [target.item] : target.items
    const requests: PendingAction['requests'] = []
    for (let start = 0; start < items.length; start += MAX_CANDIDATE_ACTION_ITEMS) {
      requests.push({ requestId: crypto.randomUUID(), items: items.slice(start, start + MAX_CANDIDATE_ACTION_ITEMS) })
    }
    if (requests.length > 0) void performAction({ action, scope, requests })
  }, [navBusy, pendingAction, pendingCleanup, pendingObservation, performAction])

  const runSingleAction = React.useCallback(
    (action: CandidateAction) => {
      const current = queueRef.current?.current
      if (current === null || current === undefined || selecting.current !== null) return
      submitAction(action, { kind: 'single', item: { candidateId: current.candidateId, expectedRevision: current.revision } })
    },
    [submitAction],
  )

  const retryAction = React.useCallback(() => {
    if (pendingAction === null) return
    void performAction(pendingAction, true)
  }, [pendingAction, performAction])

  const writeView = React.useCallback(
    async (operation: PendingView, retry = false) => {
      if (writeRef.current) return
      writeRef.current = true
      ++selectSeq.current
      setBusy(true)
      setError(null)
      try {
        await recover(operation.name, operation.input, operation.requestId, retry)
        setPendingView(null)
        settleRef.current = false
        setPendingNav(null)
        setNavError(null)
        // 筛选、轮次或搜索变了：临时详情对应的列表范围可能已经不同，收起按新范围展示。
        clearPreview()
        if (operation.name === 'candidate.filter') {
          setSelection(new Map())
          setAnchor(null)
          setBatchResult(null)
        }
        await load(false, false, 0, true)
      } catch (cause) {
        setPendingView(rejected(cause) ? null : operation)
        setError(messageOf(cause))
      } finally {
        writeRef.current = false
        setBusy(false)
      }
    },
    [clearPreview, load],
  )

  const applyView = (input: { filters?: CandidateFilters; search?: string; result?: CandidateState | null; sort?: CandidateSort }): void => {
    if (pendingView === null) void writeView({ name: 'candidate.filter', input, requestId: crypto.randomUUID() })
  }

  const confirmCleanup = React.useCallback(async (retry = false) => {
    if (writeRef.current || (pendingCleanup !== null && !retry)) return
    writeRef.current = true
    ++selectSeq.current
    const operation = pendingCleanup ?? {
      requestId: crypto.randomUUID(), importDate: queueRef.current?.filters.importDate ?? null,
    }
    setCleanupConfirm(false)
    setBusy(true)
    setError(null)
    try {
      const outcome = await recover('candidate.cleanup', { importDate: operation.importDate }, operation.requestId, retry)
      const result = api.readCandidateCleanup(outcome)
      setPendingCleanup(null)
      setNotice(`${result.nextStep}（回执 ${result.requestId}）`)
      // 清理会改变候选状态：临时详情可能已过期，收起后按新队列展示。
      clearPreview()
      await load(false)
      setSelection(new Map())
      setBatchResult(null)
    } catch (cause) {
      setPendingCleanup(rejected(cause) ? null : operation)
      setError(messageOf(cause))
    } finally {
      writeRef.current = false
      setBusy(false)
    }
  }, [clearPreview, load, pendingCleanup])

  const toggleSelected = React.useCallback(
    (candidateId: string, shift: boolean) => {
      const current = queueRef.current
      if (current === null || writeRef.current) return
      setSelectionToken(null)
      if (shift && anchor !== null) {
        const ids = current.items.map((row) => row.candidateId)
        const from = ids.indexOf(anchor)
        const to = ids.indexOf(candidateId)
        if (from >= 0 && to >= 0) {
          const [low, high] = from <= to ? [from, to] : [to, from]
          setSelection((previous) => {
            const next = new Map(previous)
            for (const row of current.items.slice(low, high + 1)) next.set(row.candidateId, row)
            return next
          })
          setAnchor(candidateId)
          return
        }
      }
      const selected = current.items.find((row) => row.candidateId === candidateId)
      if (selected === undefined) return
      setSelection((previous) => {
        const next = new Map(previous)
        if (next.has(candidateId)) next.delete(candidateId)
        else next.set(candidateId, selected)
        return next
      })
      setAnchor(candidateId)
    },
    [anchor],
  )

  const toggleAll = React.useCallback(async () => {
    const current = queueRef.current
    if (current === null || writeRef.current) return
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
        const page = await api.fetchQueue(PAGE_SIZE, offset)
        if (page.navigationRevision !== current.navigationRevision || page.selectionToken !== current.selectionToken) {
          throw new Error('候选范围已变化，请刷新后重新全选。')
        }
        for (const row of page.items) rows.set(row.candidateId, row)
      }
      if (rows.size !== current.total) throw new Error('候选范围已变化，请刷新后重新全选。')
      setSelection(rows)
      setSelectionToken(current.selectionToken)
      setAnchor(null)
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      writeRef.current = false
      setBusy(false)
    }
  }, [selection, selectionToken])

  const confirmBatch = React.useCallback(() => {
    const current = queueRef.current
    if (current === null || batchAction === null) return
    const items = [...selection.values()]
      .map((row) => ({ candidateId: row.candidateId, expectedRevision: row.revision }))
    if (items.length === 0) return
    setBatchAction(null)
    submitAction(batchAction, { kind: 'batch', items })
  }, [batchAction, submitAction, selection])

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
          const current = await api.fetchCandidate(entry.candidateId)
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
    submitAction(batchResult.action, { kind: 'batch', items })
  }, [batchResult, submitAction])

  const scope: CandidateScope | 'all' = (() => {
    const scopes = queue?.filters.scopes ?? ['unprocessed', 'processed']
    if (scopes.length === 2) return 'all'
    return scopes[0] ?? 'all'
  })()

  const changeScope = (next: CandidateScope | 'all'): void => {
    if (queue === null) return
    const scopes: CandidateScope[] = next === 'all' ? ['unprocessed', 'processed'] : [next]
    void applyView({ filters: { ...queue.filters, scopes }, result: next === 'processed' ? queue.result : null })
  }

  const toggleKind = (kind: CandidateSelectionKind): void => {
    if (queue === null) return
    const kinds = queue.filters.selectionKinds
    const next = kinds.includes(kind)
      ? kinds.filter((value) => value !== kind)
      : [...kinds, kind]
    if (next.length === 0) return
    void applyView({ filters: { ...queue.filters, selectionKinds: next } })
  }

  const changeDate = (value: string): void => {
    if (queue === null) return
    void applyView({ filters: { ...queue.filters, importDate: value === '' ? null : value } })
  }

  const changeResult = (value: string): void => {
    if (queue === null) return
    void applyView({ result: value === '' ? null : (value as CandidateState) })
  }

  const changeSort = (column: CandidateSortColumn): void => {
    if (queue === null) return
    const direction = queue.sort.column === column && queue.sort.direction === 'asc' ? 'desc' : 'asc'
    void applyView({ sort: { column, direction } })
  }

  const submitSearch = (event: React.FormEvent): void => {
    event.preventDefault()
    if (queue === null) return
    void applyView({ search: search.slice(0, MAX_CANDIDATE_SEARCH_CHARS) })
  }

  /** 返回列表：恢复滚动位置与行焦点，并收起临时详情。 */
  const backToList = (focusRow = false, focusCandidateId?: string): void => {
    clearPreview()
    setMode('list')
    saveSurfacePreference('candidate-view', 'list', props.surface)
    requestAnimationFrame(() => {
      if (listRef.current === null) return
      listRef.current.scrollTop = listScroll.current
      if (!focusRow) return
      const selector = focusCandidateId === undefined
        ? '[data-current] [data-open-candidate]'
        : `[data-candidate-id="${CSS.escape(focusCandidateId)}"] [data-open-candidate]`
      listRef.current.querySelector<HTMLButtonElement>(selector)?.focus({ preventScroll: true })
    })
  }

  /**
   * 列表里打开详情：只读加载为临时详情，不发 `candidate.view`；
   * 目标就是 Core 保存的当前位置时直接展示当前卡。
   */
  const openDetail = (candidateId: string): void => {
    if (writeRef.current) return
    revealDetail()
    const intent = openCandidateIntent(queueRef.current?.current?.candidateId ?? null, candidateId)
    if (intent === 'current') {
      clearPreview()
      return
    }
    void openPreview(candidateId)
  }

  /** 只读读取一只候选作为临时详情；失败时提示原因并回到列表。 */
  const openPreview = async (candidateId: string): Promise<void> => {
    const token = ++previewSeq.current
    applyPreview(null)
    setPreviewLoading(true)
    setError(null)
    try {
      const next = await api.fetchCandidate(candidateId)
      if (token === previewSeq.current) applyPreview(next)
    } catch (cause) {
      if (token !== previewSeq.current) return
      applyPreview(null)
      setError(messageOf(cause))
      backToList()
    } finally {
      if (token === previewSeq.current) setPreviewLoading(false)
    }
  }

  /**
   * 外部只读定位（监控提示「打开候选」）：按 `candidate.detail` 打开临时详情，
   * 不写 `candidate.view`。先置 `settleRef`，让队列回读不会顺便恢复业务游标；
   * 只有用户点「从这里继续归类」才走 `selectCandidate` 保存位置。
   */
  React.useEffect(() => {
    if (!props.active) return
    const securityId = props.openSecurityId?.trim() ?? ''
    if (securityId === '') return
    const identity = `${props.openNonce ?? 0}|${securityId}`
    if (openSeen.current === identity) return
    openSeen.current = identity
    // 只读定位不推进游标：挡住 load() 里“没有当前位置就写 candidate.view”的恢复。
    settleRef.current = true
    revealDetail()
    if (openCandidateIntent(queueRef.current?.current?.candidateId ?? null, securityId) === 'current') {
      clearPreview()
      return
    }
    void openPreview(securityId)
  }, [props.active, props.openSecurityId, props.openNonce, revealDetail, clearPreview])

  const changeMode = (next: ViewMode): void => {
    if (next === 'card') {
      saveSurfacePreference('candidate-view', 'card', props.surface)
      revealDetail()
    } else if (next !== mode) {
      backToList()
    }
  }

  const current = queue?.current ?? null
  const currentId = current?.candidateId ?? null
  const selectedRows = [...selection.values()]
  const allSelected = queue !== null && queue.total > 0 && queue.total === selection.size && (
    queue.selectionToken === selectionToken ||
    (queue.items.length === queue.total && queue.items.every((item) => selection.has(item.candidateId)))
  )
  const canPrevious = (queue?.cursor ?? -1) > 0
  const filters = queue?.filters ?? DEFAULT_FILTERS
  const actionBlocked = busy || pendingAction !== null || pendingCleanup !== null || pendingObservation !== null
  const rowActionBlocked = actionBlocked || navBusy || selectBusy || pendingNav !== null || pendingSelection !== null || pendingView !== null

  const prepareRowAction = async (candidateId: string): Promise<boolean> => {
    if (rowActionBlocked || writeRef.current || selecting.current !== null) return false
    if (queueRef.current?.current?.candidateId !== candidateId) await selectCandidate(candidateId)
    return !writeRef.current && selecting.current === null && queueRef.current?.current?.candidateId === candidateId
  }

  const submitRowObservation = async (command: PendingCommand): Promise<boolean> => {
    const { candidateId } = command.input
    if (typeof candidateId !== 'string' || !(await prepareRowAction(candidateId))) return false
    if (queueRef.current?.current?.revision !== command.input.expectedRevision) {
      setError('候选状态已变化，请重新打开该行的快捷操作。')
      return false
    }
    return submitObservation(command)
  }

  const runRowAction = async (candidate: CandidateRow, action: CandidateControl | CandidateRowPanelAction): Promise<void> => {
    if (rowActionBlocked || writeRef.current || selecting.current !== null) return
    if (action === 'observe' || action === 'leave' || action === 'newNote' || action === 'allNotes') {
      setRowPanel({ candidate, action })
    } else if (action === 'skip') {
      await submitRowObservation(skipObservation(candidate))
    } else if (await prepareRowAction(candidate.candidateId)) {
      submitAction(action, { kind: 'single', item: { candidateId: candidate.candidateId, expectedRevision: candidate.revision } })
    }
  }

  const closeRowPanel = (message?: string): void => {
    const candidateId = rowPanel?.candidate.candidateId
    setRowPanel(null)
    if (message !== undefined) setNotice(message)
    if (candidateId === undefined) return
    requestAnimationFrame(() => {
      const list = listRef.current
      const selector = `[data-candidate-id="${CSS.escape(candidateId)}"] [data-candidate-actions]:enabled`
      const target = list?.querySelector<HTMLElement>(selector) ?? list
      target?.focus({ preventScroll: true })
    })
  }
  const pagination = queue !== null && queue.total > PAGE_SIZE ? (
    <div style={row}>
      <button type="button" style={button(false)} disabled={loading || busy || queue.offset === 0}
        onClick={() => void load(true, false, Math.max(0, queue.offset - PAGE_SIZE))}>候选上一页</button>
      <span style={note}>{queue.offset + 1}–{queue.offset + queue.items.length} / {queue.total}</span>
      <button type="button" style={button(false)} disabled={loading || busy || queue.offset + queue.items.length >= queue.total}
        onClick={() => void load(true, false, queue.offset + PAGE_SIZE)}>候选下一页</button>
    </div>
  ) : null

  return (
    <div ref={rootRef} className="ds-candidate-workspace" style={{ display: props.active ? 'block' : 'none' }}>
      <div style={stack}>
        <section className="ds-candidate-toolbar" aria-label="候选筛选">
          <div className="ds-candidate-filters" style={row}>
            <div role="group" aria-label="候选视图" className="ds-filter-switch">
              <button type="button" aria-pressed={mode === 'list'} onClick={() => changeMode('list')}>列表</button>
              <button type="button" aria-pressed={mode === 'card'} onClick={() => changeMode('card')}>卡片</button>
            </div>
            <label className="ds-filter-field">
              日期
              <select value={filters.importDate ?? ''} disabled={busy} onChange={(event) => changeDate(event.target.value)}>
                <option value="">全部日期</option>
                {(queue?.dates ?? []).map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <div className="ds-filter-field" role="group" aria-label="入选情况">
              <label><input type="checkbox" checked={filters.selectionKinds.includes('first')} disabled={busy}
                onChange={() => toggleKind('first')} /> 首次入选</label>
              <label><input type="checkbox" checked={filters.selectionKinds.includes('repeat')} disabled={busy}
                onChange={() => toggleKind('repeat')} /> 再次入选</label>
            </div>
            <div className="ds-filter-switch" role="group" aria-label="处理范围">
              <button type="button" aria-pressed={scope === 'unprocessed'} disabled={busy} onClick={() => changeScope('unprocessed')}>
                {candidateScopeLabel('unprocessed')}（{queue?.counts.unprocessed ?? 0}）
              </button>
              <button type="button" aria-pressed={scope === 'processed'} disabled={busy} onClick={() => changeScope('processed')}>
                {candidateScopeLabel('processed')}（{queue?.counts.processed ?? 0}）
              </button>
              <button type="button" aria-pressed={scope === 'all'} disabled={busy} onClick={() => changeScope('all')}>
                {candidateScopeLabel('all')}
              </button>
            </div>
            <label className="ds-filter-field">
              观察关系
              <select value={filters.observation} disabled={busy}
                onChange={(event) => void applyView({ filters: { ...filters, observation: event.target.value as CandidateFilters['observation'] } })}>
                <option value="all">全部</option>
                <option value="member">在观察组</option>
                <option value="nonmember">未在观察组</option>
              </select>
            </label>
            {scope === 'processed' || scope === 'all' ? (
              <label className="ds-filter-field">
                上次决定
                <select value={queue?.result ?? ''} disabled={busy} onChange={(event) => changeResult(event.target.value)}>
                  <option value="">全部已处理</option>
                  {RESULT_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <button type="button" style={button(false)} disabled={busy || queue?.sort.column === 'queue'} onClick={() => void applyView({ sort: { column: 'queue', direction: 'asc' } })}>
              按队列顺序
            </button>
            <form style={row} onSubmit={submitSearch}>
              <input
                type="search"
                style={{ ...inputStyle, minWidth: 160 }}
                placeholder="按名称或代码查找"
                aria-label="按名称或代码查找"
                value={search}
                maxLength={MAX_CANDIDATE_SEARCH_CHARS}
                onChange={(event) => setSearch(event.target.value)}
              />
              <button type="submit" style={button(false)} disabled={busy} aria-label="查找候选">
                查找
              </button>
              {queue?.search ? (
                <button
                  type="button"
                  style={button(false)}
                  disabled={busy}
                  onClick={() => {
                    setSearch('')
                    void applyView({ search: '' })
                  }}
                >
                  清除查找
                </button>
              ) : null}
            </form>
            <button type="button" style={button(false)} disabled={loading || busy}
              onClick={() => {
                // 刷新队列事实；临时详情也按同一动作只读刷新，不移动游标。
                void load()
                void refreshPreview()
              }}>刷新</button>
            <button type="button" style={button(false)} disabled={actionBlocked || loading} onClick={() => setCleanupConfirm(true)}>清理待归类池</button>
          </div>

          {cleanupConfirm ? (
            <div style={{ ...row, padding: '6px 8px', border: `1px solid ${color.warn}`, borderRadius: 8 }}>
              <span style={note}>
                {queue?.filters.importDate
                  ? `将把导入日 ${queue.filters.importDate} 的待归类候选清理为「已清理」；`
                  : '将把待归类池里的候选清理为「已清理」；'}
                导入、来源与处理记录都会保留，提交后显示实际清理数量。
              </span>
              <button type="button" style={button(false, true)} disabled={busy} onClick={() => void confirmCleanup()}>
                确认清理
              </button>
              <button type="button" style={button(false)} disabled={busy} onClick={() => setCleanupConfirm(false)}>
                取消
              </button>
            </div>
          ) : null}

          {error === null ? null : <p style={errorText} role="alert">{error}</p>}
          {notice === null ? null : <span style={note} role="status">{notice}</span>}
          {pendingAction === null ? null : (
            <div style={row}>
              <span style={note}>动作结果未知（requestId {pendingAction.unresolvedId}）。</span>
              <button type="button" style={button(false)} disabled={busy} onClick={retryAction}>
                用原 requestId 重试
              </button>
            </div>
          )}
          {pendingObservation === null ? null : (
            <div style={row}>
              <span style={note}>
                观察动作结果未知（{pendingObservation.candidateName} · {pendingObservation.candidateCode}）。
              </span>
              <button type="button" style={button(false)} disabled={busy || navBusy || selectBusy}
                onClick={() => void performObservation(pendingObservation, true)}>
                核对观察结果
              </button>
            </div>
          )}
          {pendingCleanup === null ? null : (
            <div style={row}>
              <span style={note}>清理结果未知（requestId {pendingCleanup.requestId}）。</span>
              <button type="button" style={button(false)} disabled={busy} onClick={() => void confirmCleanup(true)}>
                核对清理回执
              </button>
            </div>
          )}
          {pendingView === null ? null : (
            <button type="button" style={button(false)} disabled={busy} onClick={() => void writeView(pendingView, true)}>
              核对浏览回执
            </button>
          )}
          {pendingSelection === null ? null : (
            <button type="button" style={button(false)} disabled={busy || selectBusy}
              onClick={() => void selectCandidate(pendingSelection.candidateId)}>
              核对选股回执
            </button>
          )}
          {navError === null ? null : (
            <div style={row}>
              <span style={{ ...note, color: color.error }} role="alert">{navError}</span>
              <button type="button" style={button(false)} disabled={busy || navBusy} onClick={retryNavigation}>
                重试切换
              </button>
            </div>
          )}
          {loading ? <span style={note}>正在读取候选队列…</span> : null}
        </section>

        {mode === 'list' && selection.size > 0 ? (
          <CandidateBatchBar
            count={selection.size}
            busy={actionBlocked}
            onOpen={(action) => {
              setBatchResult(null)
              setBatchAction(action)
            }}
            onClear={() => {
              setSelection(new Map())
              setAnchor(null)
            }}
            deliverSlot={queue === null ? undefined : (
              <DeliverToSessionButton
                source="candidate-list"
                scope={securitiesScope(
                  `候选列表 ${selection.size} 只`,
                  [...selection.values()].map((row) => ({
                    securityId: row.securityId,
                    code: row.code,
                    name: row.name,
                  })),
                  deliveryFilters(queue),
                )}
                disabled={actionBlocked}
                label={`把选中的 ${selection.size} 只交给会话`}
                onDelivered={() => reloadFacts()}
              />
            )}
          />
        ) : null}

        {mode !== 'list' || batchResult === null ? null : (
          <CandidateBatchResults outcome={batchResult} busy={actionBlocked} onRetry={() => void retryFailed()} onClose={() => setBatchResult(null)} />
        )}

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: mode === 'card' && !narrow && !queueCollapsed ? 'minmax(190px, 240px) minmax(0, 1fr)' : 'minmax(0, 1fr)',
            gap: 16,
            alignItems: mode === 'card' && !narrow ? 'stretch' : 'start',
          }}
        >
          {mode === 'list' ? (
            <div style={stack}>
              {current !== null || queue?.ended ? (
                <div style={row}>
                  <button type="button" style={button(false)} onClick={revealDetail}>
                    {queue?.ended ? '回看本轮' : '打开当前证券'}
                  </button>
                </div>
              ) : null}
              <CandidateList
                rows={queue?.items ?? []}
                currentId={currentId}
                selection={selection}
                allSelected={allSelected}
                sort={queue?.sort ?? { column: 'queue', direction: 'asc' }}
                loading={loading || busy}
                actionBlocked={rowActionBlocked}
                scrollRef={listRef}
                onSelect={(candidateId) => openDetail(candidateId)}
                onOpen={openDetail}
                onAction={(candidate, action) => void runRowAction(candidate, action)}
                onToggle={toggleSelected}
                onToggleAll={() => void toggleAll()}
                onSort={changeSort}
              />
              <span style={note}>
                共 {queue?.total ?? 0} 只；勾选后可用同一动作批量处理，Shift 连选，表头可排序。
              </span>
              {pagination}
            </div>
          ) : null}

          {mode === 'card' && !narrow && queueCollapsed ? (
            <button type="button" className="ds-candidate-show-queue" style={button(false)} onClick={() => setQueueCollapsed(false)}>展开队列</button>
          ) : null}
          {mode === 'card' && !narrow && !queueCollapsed ? (
            <section className="ds-candidate-queue" style={card} aria-label="候选队列">
              <div style={{ ...cardHeader, alignItems: 'center' }}>
                <span style={cardTitle}>候选队列</span>
                <span style={note}>{queue?.total ?? 0} 只</span>
                <button type="button" aria-label="收起队列" title="收起队列" className="ds-queue-collapse" style={button(false)}
                  onClick={() => setQueueCollapsed(true)}>‹</button>
              </div>
              <ul style={{ ...list, overflow: 'auto', maxHeight: '62vh' }}>
                {(queue?.items ?? []).map((candidate) => (
                  <li key={candidate.candidateId}>
                    <button type="button" data-candidate-id={candidate.candidateId}
                      data-current={candidate.candidateId === currentId ? 'true' : undefined}
                      aria-current={candidate.candidateId === currentId}
                      style={{ ...listItem(candidate.candidateId === currentId), flexWrap: 'wrap', gap: '4px 8px' }}
                      disabled={loading || busy || navBusy} onClick={() => openDetail(candidate.candidateId)}>
                      <strong style={{ flex: 1 }}>{candidate.name}</strong>
                      <span style={note}>{candidate.code}</span>
                      <span style={{ ...note, width: '100%', color: badge(candidateStateTone(candidate.state)).color }}>
                        {candidateStateLabel(candidate.state, candidate.viewedAt)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              <p style={{ ...note, margin: 0 }}>本轮浏览 {queue?.round.viewed ?? 0} 只 · 已处理 {queue?.round.processed ?? 0} 只</p>
              {pagination}
            </section>
          ) : null}

          {mode === 'card' ? (
            previewLoading && preview === null ? (
              <section style={card} aria-label="正在读取临时详情">
                <span style={note}>正在读取候选详情…</span>
              </section>
            ) : preview !== null ? (
              <CandidateDetailCard
                key={`preview:${preview.candidateId}:${preview.revision}:${preview.sourceCount}`}
                candidate={preview}
                position={null}
                queueSize={queue?.pendingTotal ?? 0}
                inFilter={previewInQueue(queue?.items ?? [], preview.candidateId)}
                busy={actionBlocked}
                navigationBusy={busy || navBusy || selectBusy}
                // 另一次选股在途（selectBusy）时仍允许改选，最新一次由 Core 与 selectSeq 裁定；
                // 正在导航或写入时继续按钮仍禁用。
                continueDisabled={actionBlocked || navBusy}
                hasPrevious={false}
                hasNext={false}
                preview
                onContinue={() => void selectCandidate(preview.candidateId)}
                onAction={runSingleAction}
                onPrevious={() => undefined}
                onNext={() => undefined}
                onBack={() => backToList(true, preview.candidateId)}
                onReload={refreshPreview}
                onObservationSubmit={submitObservation}
                deliverFilters={queue === null ? null : deliveryFilters(queue)}
                onDelivered={() => reloadFacts()}
                onOpenMonitoringReview={props.onOpenMonitoringReview}
              />
            ) : queue?.ended ? (
              <section style={card} aria-label="本轮结束">
                <div style={cardHeader}>
                  <span style={cardTitle}>本轮结束</span>
                  <span style={badge('ok')}>已处理 {queue.round.processed} 只</span>
                </div>
                <p style={{ margin: 0 }}>
                  本轮浏览 {queue.round.viewed} 只 · 已处理 {queue.round.processed} 只 · 池内还剩 {queue.round.remaining} 只。
                </p>
                <span style={note}>
                  当前筛选范围里已经没有尚未查看的待归类候选。可以回看前面的股票、调整筛选，或开始新一轮。
                </span>
                <div style={row}>
                  <button type="button" style={button(false)} onClick={() => backToList(true)}>返回列表</button>
                  <button type="button" style={button(false)} disabled={!canPrevious || navBusy} onClick={() => navigate('previous')}>
                    上一个
                  </button>
                  <button type="button" style={button(false)} disabled={!queue.hasNext || navBusy} onClick={() => navigate('next')}>
                    下一个
                  </button>
                  <button type="button" style={button(true)} disabled={busy || pendingView !== null}
                    onClick={() => void writeView({ name: 'candidate.restart', input: {}, requestId: crypto.randomUUID() })}>
                    开始新一轮
                  </button>
                  <button type="button" style={button(false)} onClick={props.onGoImport}>
                    去导入
                  </button>
                </div>
              </section>
            ) : current === null ? (
              <section style={{ ...card, borderStyle: 'dashed' }} aria-label="没有当前候选">
                <span style={note}>
                  {(queue?.items.length ?? 0) === 0
                    ? '当前筛选没有匹配的候选；可以调整筛选或清除条件。'
                    : '选择一只股票开始归类。'}
                </span>
                <button type="button" style={button(false)} onClick={() => backToList(true)}>返回列表</button>
              </section>
            ) : (
              <CandidateDetailCard
                key={`${current.candidateId}:${current.revision}:${current.sourceCount}`}
                candidate={current}
                position={queue?.pendingPosition ?? null}
                queueSize={queue?.pendingTotal ?? 0}
                inFilter={queue?.inFilter ?? true}
                busy={actionBlocked}
                navigationBusy={busy || navBusy || selectBusy}
                hasPrevious={canPrevious}
                hasNext={queue?.hasNext ?? false}
                onAction={runSingleAction}
                onPrevious={() => navigate('previous')}
                onNext={() => navigate('next')}
                onBack={() => backToList(true)}
                onReload={() => load(false)}
                onObservationSubmit={submitObservation}
                deliverFilters={queue === null ? null : deliveryFilters(queue)}
                onDelivered={() => reloadFacts()}
                onOpenMonitoringReview={props.onOpenMonitoringReview}
              />
            )
          ) : null}
        </div>

      </div>

      {rowPanel === null ? null : (
        <CandidateRowPanel candidate={rowPanel.candidate} action={rowPanel.action} disabled={rowActionBlocked}
          onObservationSubmit={submitRowObservation} onNotesChanged={() => load(false)} onClose={closeRowPanel} />
      )}

      {batchAction === null ? null : (
        <CandidateBatchDialog
          action={batchAction}
          rows={selectedRows}
          busy={busy}
          onConfirm={confirmBatch}
          onCancel={() => setBatchAction(null)}
        />
      )}
    </div>
  )
}

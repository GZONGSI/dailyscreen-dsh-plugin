/**
 * 观察工作区：顶部切换组，下方并排显示观察股票与共用个股详情。
 *
 * 组、排序与当前证券保存在 Core；读取不改变位置，只有显式选择、排序、切组或跨工作区
 * 打开才写入。窄面板在列表与详情间往返并恢复列表滚动位置。组关系编辑与候选归类
 * 状态分开：这里只改观察关系，不替用户完成本次归类。
 * @module client/observation-workspace
 */

import * as React from 'react'
import { ToolbarPopup } from './toolbar-popup.tsx'

import type {
  ObservationSecurityDetail,
  ObservationGroup,
  ObservationSort,
  ObservationView,
} from '../contracts/api.ts'
import { MAX_GROUP_NAME } from '../contracts/api.ts'
import {
  MAX_SCOPE_SECURITIES,
  type CollaborationScope,
  type ScopeFilters,
  type ScopeSecurity,
} from '../contracts/collaboration.ts'
import type { JsonObject } from '../contracts/protocol.ts'
import * as api from './api.ts'
import { canClassify } from './candidate-actions.ts'
import { recoverCommand, rejected, type PendingCommand } from './commands.ts'
import { DeliverToSessionDialog, observationGroupScope, securitiesScope } from './collaboration.tsx'
import { ApiFailure } from './api.ts'
import { messageOf } from './error.ts'
import { GearIcon } from './icons.tsx'
import { ObservationDetailCard } from './observation-detail.tsx'
import { ObservationMembers } from './observation-members.tsx'
import { observationPreviewInFilter, selectObservationIntent } from './preview.ts'
import { button, card, errorText, note, row, stack } from './theme.ts'

const NARROW_WIDTH = 760
const SORT_LABELS: Record<ObservationSort, string> = {
  joined: '加入日期 · 最新',
  joined_asc: '加入日期 · 最早',
  name: '名称 · 升序',
  name_desc: '名称 · 降序',
  code: '代码 · 升序',
  code_desc: '代码 · 降序',
  close: '收盘价 · 升序',
  close_desc: '收盘价 · 降序',
  changePct: '涨跌幅 · 升序',
  changePct_desc: '涨跌幅 · 降序',
  performance: '入选至今 · 升序',
  performance_desc: '入选至今 · 降序',
}

export interface ObservationWorkspaceProps {
  active: boolean
  /** 工作台内跨入口打开目标证券时递增，用于同一页签内重新定位。 */
  refreshToken?: number
  /** Agent 写入或协作操作后递增；只回读业务事实，不移动人工浏览位置。 */
  factsToken?: number
  openSecurity?: { securityId: string; nonce: number } | null
  /** 切到候选工作区，已在待归类池时只读打开目标。 */
  onOpenCandidate: (securityId: string, readOnly?: boolean) => void
  /**
   * 进入周期复盘：观察组行带 `groupId`，个股详情带 `securityId`；
   * 由工作台切到监控页并预填对象。缺省时不显示入口。
   */
  onOpenMonitoringReview?: (input: { securityId?: string; groupId?: string }) => void
}

/** 观察来源的已应用条件：有当前组才带 groupId，没有就不传（不伪造关系筛选）。 */
function observationDeliveryFilters(
  groupId: string | null,
  sort: ObservationSort | null,
): ScopeFilters {
  return {
    ...(groupId === null ? {} : { groupId }),
    ...(sort === null ? {} : { sort }),
  }
}

interface PendingClassify {
  candidateId: string
  securityId: string
  expectedRevision: number
  requestId: string
}

interface PendingOpen {
  candidateId: string
  securityId: string
  requestId: string
}

/** 观察工作区。 */
export function ObservationWorkspace(props: ObservationWorkspaceProps): React.ReactElement {
  const [view, setView] = React.useState<ObservationView | null>(null)
  const [allStocks, setAllStocks] = React.useState<ObservationView['stocks'] | null>(null)
  const [detail, setDetail] = React.useState<ObservationSecurityDetail | null>(null)
  /** 临时详情：从观察列表只读打开、尚未写入观察游标的证券。 */
  const [preview, setPreview] = React.useState<ObservationSecurityDetail | null>(null)
  const [previewLoading, setPreviewLoading] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [detailLoading, setDetailLoading] = React.useState(false)
  const [sortOpen, setSortOpen] = React.useState(false)
  const [savingSort, setSavingSort] = React.useState<ObservationSort | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [narrow, setNarrow] = React.useState(true)
  const [detailOpen, setDetailOpen] = React.useState(false)
  const [expanded, setExpanded] = React.useState(false)
  const [groupActionsId, setGroupActionsId] = React.useState<string | null>(null)
  const [creatingGroup, setCreatingGroup] = React.useState(false)
  const [newName, setNewName] = React.useState('')
  const [editing, setEditing] = React.useState<ObservationGroup | null>(null)
  const [editName, setEditName] = React.useState('')
  const [deleting, setDeleting] = React.useState<ObservationGroup | null>(null)
  const [pendingView, setPendingView] = React.useState<PendingCommand | null>(null)
  const [pendingGroup, setPendingGroup] = React.useState<PendingCommand | null>(null)
  const [pendingClassify, setPendingClassify] = React.useState<PendingClassify | null>(null)
  const [pendingOpen, setPendingOpen] = React.useState<PendingOpen | null>(null)
  const [groupScope, setGroupScope] = React.useState<CollaborationScope | null>(null)
  const [collecting, setCollecting] = React.useState(false)
  const groupActionsPanelId = React.useId()

  const viewRef = React.useRef<ObservationView | null>(null)
  const rootRef = React.useRef<HTMLDivElement | null>(null)
  const listRef = React.useRef<HTMLDivElement | null>(null)
  const detailRef = React.useRef<HTMLDivElement | null>(null)
  const groupActionsRef = React.useRef<HTMLDivElement | null>(null)
  const groupStrip = React.useRef<HTMLUListElement | null>(null)
  const groupActionsTrigger = React.useRef<HTMLButtonElement | null>(null)
  const deleteDialog = React.useRef<HTMLDialogElement | null>(null)
  const listScroll = React.useRef(0)
  const readSeq = React.useRef(0)
  const detailSeq = React.useRef(0)
  const writeRef = React.useRef(false)
  const pendingGroupStock = React.useRef<string>()
  const collectingRef = React.useRef(false)
  const opened = React.useRef(0)
  const previewRef = React.useRef<ObservationSecurityDetail | null>(null)
  const previewSeq = React.useRef(0)

  const applyView = React.useCallback((next: ObservationView) => {
    viewRef.current = next
    setView(next)
  }, [])

  const applyPreview = React.useCallback((next: ObservationSecurityDetail | null) => {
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

  const loadDetail = React.useCallback(async (securityId: string | null): Promise<void> => {
    const token = ++detailSeq.current
    if (securityId === null) {
      setDetail(null)
      setDetailLoading(false)
      setExpanded(false)
      return
    }
    setDetail((current) => (current?.securityId === securityId ? current : null))
    setDetailLoading(true)
    try {
      const next = await api.fetchObservationSecurity(securityId)
      if (token === detailSeq.current) setDetail(next)
    } catch (cause) {
      if (token === detailSeq.current) {
        if (cause instanceof ApiFailure && cause.code === 'not-found') {
          setDetail(null)
          setError('当前证券已不在候选或观察范围，请重新选择。')
        } else {
          setError(messageOf(cause))
        }
      }
    } finally {
      if (token === detailSeq.current) setDetailLoading(false)
    }
  }, [])

  const load = React.useCallback(async (
    showSpinner = true, keepError = false, offset = viewRef.current?.offset ?? 0, around?: string,
    backgroundDetail = false,
  ): Promise<void> => {
    const token = ++readSeq.current
    if (!backgroundDetail) setAllStocks(null)
    if (showSpinner) setLoading(true)
    try {
      let next = await api.fetchObservationView(offset, around === undefined ? undefined : { around })
      if (next.stocks.length === 0 && offset > 0) {
        next = await api.fetchObservationView(Math.max(0, Math.ceil(next.filteredTotal / next.limit) - 1) * next.limit)
      }
      if (token !== readSeq.current) return
      const previous = viewRef.current
      if (next.offset === 0 && next.stocks.length === next.total && next.stocks.every(stock => stock.groupIds.length === 1)) {
        // 单一归属时，组内加入时间和汇总加入时间相同，可沿用当前排序。仅在连续切组时复用。
        setAllStocks(next.stocks)
      } else if (previous?.total !== next.total || previous.state.sort !== next.state.sort ||
        previous.groups.length !== next.groups.length || next.groups.some((group, i) =>
          group.groupId !== previous.groups[i]?.groupId || group.revision !== previous.groups[i]?.revision)) {
        setAllStocks(null)
      }
      applyView(next)
      if (!keepError) setError(null)
      // 详情有独立的请求序号，不应阻塞切组或排序。
      const readingDetail = loadDetail(next.state.currentSecurityId)
      if (!backgroundDetail) await readingDetail
    } catch (cause) {
      if (token === readSeq.current) setError(messageOf(cause))
    } finally {
      if (token === readSeq.current) setLoading(false)
    }
  }, [applyView, loadDetail])

  const revealDetail = React.useCallback(() => {
    listScroll.current = listRef.current?.scrollTop ?? listScroll.current
    setDetailOpen(true)
  }, [])

  /** 只读刷新临时详情（笔记、观察关系或其他会话写入后）；不碰观察游标。 */
  const reloadPreview = React.useCallback(async (): Promise<void> => {
    const shown = previewRef.current
    if (shown === null) return
    const token = ++previewSeq.current
    try {
      const next = await api.fetchObservationSecurity(shown.securityId)
      if (token === previewSeq.current && previewRef.current?.securityId === shown.securityId) applyPreview(next)
    } catch (cause) {
      if (token === previewSeq.current) setError(messageOf(cause))
    }
  }, [applyPreview])

  const factsSeen = React.useRef(props.factsToken ?? 0)

  React.useEffect(() => {
    if (!props.active) {
      // 离开页签后不保留临时详情；隐藏期间的事实信号不记为已读，切回时随下面的
      // load() 补一次回读。
      clearPreview()
      setSortOpen(false)
      setGroupActionsId(null)
      setEditing(null)
      return
    }
    const factsChanged = (props.factsToken ?? 0) !== factsSeen.current
    factsSeen.current = props.factsToken ?? 0
    if (props.refreshToken !== undefined && props.refreshToken !== opened.current) {
      opened.current = props.refreshToken
      // 跨入口显式打开已经写了观察位置：收起临时详情看当前对象。
      clearPreview()
      revealDetail()
    }
    void load().then(() => {
      // facts 信号可能来自其他会话：队列与当前详情读回后，已打开的临时详情再只读刷新一次。
      if (factsChanged) void reloadPreview()
    })
  }, [props.active, props.refreshToken, props.factsToken, load, revealDetail, clearPreview, reloadPreview])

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

  React.useEffect(() => {
    if (!narrow) setDetailOpen(false)
  }, [narrow])

  /** 返回观察列表：恢复布局、滚动位置与行焦点，并收起临时详情。 */
  const backToList = React.useCallback((focusSecurityId?: string): void => {
    clearPreview()
    setDetailOpen(false)
    setExpanded(false)
    requestAnimationFrame(() => {
      if (listRef.current === null) return
      listRef.current.scrollTop = listScroll.current
      if (focusSecurityId === undefined) return
      const selector = `button[data-security-id="${CSS.escape(focusSecurityId)}"]`
      listRef.current.querySelector<HTMLButtonElement>(selector)?.focus({ preventScroll: true })
    })
  }, [clearPreview])

  /** 只读读取一只证券作为临时详情；失败时提示原因并回到列表。 */
  const openPreview = React.useCallback(async (securityId: string): Promise<void> => {
    const token = ++previewSeq.current
    applyPreview(null)
    setPreviewLoading(true)
    setError(null)
    try {
      const next = await api.fetchObservationSecurity(securityId)
      if (token === previewSeq.current) applyPreview(next)
    } catch (cause) {
      if (token !== previewSeq.current) return
      applyPreview(null)
      setError(messageOf(cause))
      backToList()
    } finally {
      if (token === previewSeq.current) setPreviewLoading(false)
    }
  }, [applyPreview, backToList])

  const writeView = React.useCallback(async (
    input: JsonObject,
    retry = false,
    groupStock?: string,
  ): Promise<boolean> => {
    const current = viewRef.current
    if (current === null || writeRef.current || (pendingView !== null && !retry)) return false
    writeRef.current = true
    ++readSeq.current
    ++detailSeq.current
    setLoading(false)
    setBusy(true)
    setError(null)
    const preferredStock = retry ? pendingGroupStock.current : groupStock
    const operation = retry && pendingView !== null
      ? pendingView
      : {
          name: 'observation.update',
          input: { ...input, expectedRevision: current.navigationRevision },
          requestId: crypto.randomUUID(),
        }
    try {
      await recoverCommand(operation.name, operation.input, operation.requestId, retry)
      setPendingView(null)
      pendingGroupStock.current = undefined
      if ('groupId' in operation.input) {
        clearPreview()
        setDetailOpen(false)
        setExpanded(false)
        setGroupActionsId(null)
        setEditing(null)
        listScroll.current = 0
        if (listRef.current !== null) listRef.current.scrollTop = 0
      }
      await load(false, false, 'currentSecurityId' in operation.input ? current.offset : 0, preferredStock,
        ('groupId' in operation.input || 'sort' in operation.input) && preferredStock === undefined)
      if (preferredStock !== undefined && viewRef.current?.stocks.some((stock) => stock.securityId === preferredStock)) {
        if (viewRef.current.state.currentSecurityId !== preferredStock) await openPreview(preferredStock)
        requestAnimationFrame(() => {
          listRef.current?.querySelector<HTMLButtonElement>(
            `button[data-security-id="${CSS.escape(preferredStock)}"]`,
          )?.focus()
        })
      }
      return true
    } catch (cause) {
      if (rejected(cause)) {
        setPendingView(null)
        pendingGroupStock.current = undefined
        setError(messageOf(cause))
        await load(false, true)
      } else {
        setPendingView(operation)
        pendingGroupStock.current = preferredStock
        setError('没有拿到观察位置的确定结果；可用原请求核对，不会重复移动。')
      }
      return false
    } finally {
      writeRef.current = false
      setBusy(false)
    }
  }, [clearPreview, load, openPreview, pendingView])

  /** 显式「定位观察对象」：保存观察游标成功后才收起临时详情。 */
  const locatePreview = async (): Promise<void> => {
    const shown = previewRef.current
    if (shown === null || writeRef.current || pendingView !== null) return
    if (await writeView({ currentSecurityId: shown.securityId })) clearPreview()
  }

  // null 指全部，undefined 指没有待保存的选择。业务操作仍以回读确认的 view 为准。
  const [selection, setSelection] = React.useState<string | null | undefined>(undefined)
  const latestSelection = React.useRef<string | null | undefined>(undefined)
  const shownGroupId = selection === undefined ? view?.state.groupId : selection
  const switching = shownGroupId !== view?.state.groupId
  const selectGroup = async (group: ObservationGroup | null): Promise<void> => {
    const groupId = group?.groupId ?? null
    if (view === null || shownGroupId === groupId) return
    setSelection(groupId)
    setDetailOpen(false)
    setExpanded(false)
    const saving = latestSelection.current !== undefined
    latestSelection.current = groupId
    if (saving) return
    try {
      // 连点只追写最后一次选择，必须等前一次回读确认后再使用新的 navigationRevision。
      let target = groupId
      while (await writeView({ groupId: target })) {
        if (viewRef.current?.state.groupId !== target || latestSelection.current === target) break
        target = latestSelection.current
      }
    } finally {
      latestSelection.current = undefined
      setSelection(undefined)
    }
  }

  const openedSecurity = React.useRef<number | null>(null)
  const targetSecurity = props.openSecurity
  React.useEffect(() => {
    if (!props.active || targetSecurity == null || openedSecurity.current === targetSecurity.nonce) return
    openedSecurity.current = targetSecurity.nonce
    revealDetail()
    void openPreview(targetSecurity.securityId)
  }, [props.active, targetSecurity, revealDetail, openPreview])

  /**
   * 观察列表行点击：默认只读打开临时详情，不发 `observation.update`。
   * 点击已定位的证券回到当前详情；点击正在临时的证券不重复加载。
   */
  const selectStock = (securityId: string): void => {
    if (view === null || busy || pendingView !== null) return
    if (narrow) revealDetail()
    const intent = selectObservationIntent(
      view.state.currentSecurityId,
      previewRef.current?.securityId ?? null,
      securityId,
    )
    if (intent === 'current') {
      clearPreview()
      return
    }
    if (intent === 'none') return
    void openPreview(securityId)
  }

  const saveGroup = async (operation: PendingCommand, retry = false): Promise<void> => {
    if (writeRef.current || (pendingGroup !== null && !retry)) return
    writeRef.current = true
    setBusy(true)
    setError(null)
    try {
      await recoverCommand(operation.name, operation.input, operation.requestId, retry)
      setPendingGroup(null)
      if (operation.name === 'observation.group.create') {
        setNewName('')
        setCreatingGroup(false)
      }
      if (operation.name === 'observation.group.rename') setEditing(null)
      if (operation.name === 'observation.group.delete') setDeleting(null)
      await load(false)
      // 组关系变化后临时详情里的组标签也要刷新（只读，不写游标）。
      await reloadPreview()
    } catch (cause) {
      if (rejected(cause)) {
        setPendingGroup(null)
        setError(messageOf(cause))
        await load(false, true)
      } else {
        setPendingGroup(operation)
        setDeleting(null)
        setError('观察组操作结果未知，可用原请求核对。')
      }
    } finally {
      writeRef.current = false
      setBusy(false)
    }
  }

  const createGroup = (): void => {
    const name = newName.trim()
    if (name && !busy) {
      void saveGroup({ name: 'observation.group.create', input: { name }, requestId: crypto.randomUUID() })
    }
  }

  const renameGroup = (): void => {
    const name = editName.trim()
    if (editing === null || !name || busy) return
    void saveGroup({
      name: 'observation.group.rename',
      input: { groupId: editing.groupId, name, expectedRevision: editing.revision },
      requestId: crypto.randomUUID(),
    })
  }

  const removeGroup = (): void => {
    if (deleting === null || busy) return
    void saveGroup({
      name: 'observation.group.delete',
      input: { groupId: deleting.groupId, expectedRevision: deleting.revision },
      requestId: crypto.randomUUID(),
    })
  }

  const openCandidate = async (operation: PendingOpen, retry: boolean): Promise<boolean> => {
    try {
      await recoverCommand(
        'candidate.view',
        { candidateId: operation.candidateId },
        operation.requestId,
        retry,
      )
      setPendingOpen(null)
      // 显式去归类会切到候选工作区；离开前收起临时详情，回来按 Core 游标展示。
      clearPreview()
      props.onOpenCandidate(operation.securityId)
      return true
    } catch (cause) {
      if (rejected(cause)) {
        setPendingOpen(null)
        setError(messageOf(cause))
        await load(false, true)
      } else {
        setPendingOpen(operation)
        setError('候选位置结果未知，可用原请求核对并打开候选。')
      }
      return false
    }
  }

  const retryOpen = async (): Promise<void> => {
    if (pendingOpen === null || busy) return
    setBusy(true)
    setError(null)
    try {
      await openCandidate(pendingOpen, true)
    } finally {
      setBusy(false)
    }
  }

  const classify = async (original: PendingClassify | null = null): Promise<void> => {
    // 临时查看时按正在看的证券去归类；不先把观察游标偷偷定位到它。
    const current = previewRef.current ?? detail
    const target = original ?? current
    if (target === null || busy || pendingOpen !== null || (original === null && pendingClassify !== null)) return
    const operation = original ?? (current !== null && !canClassify(current)
      ? {
          candidateId: current.candidateId,
          securityId: current.securityId,
          expectedRevision: current.revision,
          requestId: crypto.randomUUID(),
        } : null)
    setBusy(true)
    setError(null)
    try {
      if (operation === null) {
        clearPreview()
        props.onOpenCandidate(target.securityId, true)
        return
      }
      let result: ReturnType<typeof api.readCandidateAction>
      try {
        result = api.readCandidateAction(await recoverCommand('candidate.act', {
          action: 'reclassify',
          items: [{ candidateId: operation.candidateId, expectedRevision: operation.expectedRevision }],
        }, operation.requestId, original !== null))
      } catch (cause) {
        if (rejected(cause)) {
          setPendingClassify(null)
          setError(messageOf(cause))
          await load(false, true)
        } else {
          setPendingClassify(operation)
          setError('归类结果未知；可用原请求核对，不会重复提交。')
        }
        return
      }
      setPendingClassify(null)
      const [entry] = result.results
      if (entry?.success !== true) {
        setError(entry?.error?.message ?? '重新归类没有生效')
        await load(false, true)
        return
      }
      await openCandidate({
        candidateId: target.candidateId,
        securityId: target.securityId,
        requestId: crypto.randomUUID(),
      }, false)
    } finally {
      setBusy(false)
    }
  }

  /**
   * 把当前观察范围（当前组或全部观察股票）整理成一次交付。
   * 只读分页，不写浏览位置；超过契约上限时明确拒绝而不是截断。
   */
  const collectGroupScope = async (): Promise<void> => {
    const current = viewRef.current
    if (current === null || collectingRef.current || busy || pendingView !== null) return
    collectingRef.current = true
    setCollecting(true)
    setError(null)
    try {
      if (current.filteredTotal > MAX_SCOPE_SECURITIES) {
        setError(`当前观察范围超过 ${MAX_SCOPE_SECURITIES} 只，请切到具体的观察组后再交付。`)
        return
      }
      const securities: ScopeSecurity[] = []
      const groupRevisions = (snapshot: ObservationView) => JSON.stringify(
        snapshot.groups.filter((group) => current.state.groupId === null || group.groupId === current.state.groupId)
          .map((group) => [group.groupId, group.revision]).sort(),
      )
      const initialRevisions = groupRevisions(current)
      let offset = 0
      for (;;) {
        const page = await api.fetchObservationView(offset, { stableOrder: true })
        if (page.navigationRevision !== current.navigationRevision || page.state.groupId !== current.state.groupId ||
            page.filteredTotal !== current.filteredTotal || groupRevisions(page) !== initialRevisions) {
          setError('当前观察范围已经变化，请刷新后重新发起交付。')
          return
        }
        for (const stock of page.stocks) {
          securities.push({ securityId: stock.securityId, code: stock.code, name: stock.name })
        }
        if (securities.length > MAX_SCOPE_SECURITIES) {
          setError(`当前观察范围超过 ${MAX_SCOPE_SECURITIES} 只，请切到具体的观察组或缩小范围后再交付。`)
          return
        }
        offset += page.stocks.length
        if (page.stocks.length === 0 || offset >= current.filteredTotal) break
      }
      if (securities.length === 0) {
        setError('当前观察列表没有可交付的证券。')
        return
      }
      const group = (viewRef.current?.groups ?? []).find((item) => item.groupId === current.state.groupId) ?? null
      const filters = observationDeliveryFilters(current.state.groupId, current.state.sort)
      if (current.state.groupId === null) {
        setGroupScope(securitiesScope(`观察列表 ${securities.length} 只`, securities, filters))
      } else {
        setGroupScope(observationGroupScope(
          group === null ? `观察组 ${current.state.groupId}` : `观察组 ${group.name}`,
          securities,
          current.state.groupId,
          filters,
        ))
      }
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      collectingRef.current = false
      setCollecting(false)
    }
  }

  const sortValue = savingSort ?? view?.state.sort ?? 'joined'
  const selectSort = async (sort: ObservationSort) => {
    setSortOpen(false)
    if (sort === sortValue || writeRef.current) return
    setSavingSort(sort)
    try {
      await writeView({ sort })
    } finally {
      setSavingSort(null)
    }
  }
  const currentId = switching ? null : view?.state.currentSecurityId ?? null
  const viewBusy = busy || pendingView !== null
  const selectionBusy = pendingView !== null || (busy && selection === undefined)
  const groupBusy = busy || pendingGroup !== null
  const showList = !expanded && (!narrow || !detailOpen)
  const showDetail = expanded || !narrow || detailOpen
  const groups = view?.groups ?? []
  const selectedGroup = groups.find((group) => group.groupId === shownGroupId) ?? null
  const count = switching ? selectedGroup?.memberCount ?? view?.total ?? 0 : view?.filteredTotal ?? 0
  const projected = switching && allStocks !== null
    ? allStocks.filter(stock => shownGroupId == null || stock.groupIds.includes(shownGroupId))
    : []
  const stocks = switching ? (projected.length === count ? projected : []) : view?.stocks ?? []
  const quoteSortSupported = stocks.some((stock) => stock.performance !== undefined)
  const groupActions = groups.find((group) => group.groupId === groupActionsId)
  const shownSecurityId = previewLoading ? null : preview?.securityId ?? currentId
  const expandDetail = !narrow && !expanded ? () => {
    listScroll.current = listRef.current?.scrollTop ?? 0
    setExpanded(true)
  } : undefined
  const collapseDetail = !narrow && expanded ? () => {
    setExpanded(false)
    requestAnimationFrame(() => {
      if (listRef.current !== null) listRef.current.scrollTop = listScroll.current
      detailRef.current?.querySelector<HTMLButtonElement>('[data-expand-observation]')?.focus({ preventScroll: true })
    })
  } : undefined

  React.useEffect(() => {
    if (props.active && (expanded || (narrow && detailOpen))) detailRef.current?.focus()
  }, [props.active, expanded, narrow, detailOpen])

  React.useEffect(() => {
    const popup = groupActionsRef.current
    const trigger = groupActionsTrigger.current
    if (popup === null || trigger === null) return
    if (!popup.matches(':popover-open')) popup.showPopover()
    const position = () => {
      const bounds = trigger.getBoundingClientRect()
      const left = Math.max(8, Math.min(bounds.right - popup.offsetWidth, document.documentElement.clientWidth - popup.offsetWidth - 8))
      const top = bounds.bottom + popup.offsetHeight + 14 <= window.innerHeight
        ? bounds.bottom + 6 : Math.max(8, bounds.top - popup.offsetHeight - 6)
      popup.style.left = `${left}px`
      popup.style.top = `${top}px`
    }
    position()
    popup.querySelector<HTMLElement>(editing === null ? 'button:enabled' : 'input:enabled')?.focus({ preventScroll: true })
    const dismiss = () => {
      if (popup.matches(':popover-open')) return
      setGroupActionsId(null)
      setEditing(null)
    }
    popup.addEventListener('toggle', dismiss)
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      popup.removeEventListener('toggle', dismiss)
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
    }
  }, [groupActions, editing])

  React.useEffect(() => {
    if (deleting !== null && deleteDialog.current?.open === false) deleteDialog.current.showModal()
  }, [deleting])

  // 组筛选条是单行横向滚动的：切组或组数变化后把当前组滚入视野，
  // 否则打开时当前组可能停在可视区外，看起来像「没有选中任何组」。
  React.useEffect(() => {
    const strip = groupStrip.current
    const active = strip?.querySelector<HTMLElement>('.ds-observation-group-option[data-selected]')
    if (strip === null || strip === undefined || active === null || active === undefined) return
    const box = strip.getBoundingClientRect()
    const chip = active.getBoundingClientRect()
    if (chip.left < box.left) strip.scrollTo({ left: strip.scrollLeft + chip.left - box.left - 8 })
    else if (chip.right > box.right) strip.scrollTo({ left: strip.scrollLeft + chip.right - box.right + 8 })
  }, [shownGroupId, groups.length])

  return (
    <div ref={rootRef} className="ds-observation-workspace" role="region" aria-label="观察工作区" style={{ display: props.active ? 'block' : 'none' }}>
      <div style={stack}>
        <section className="ds-observation-groups" style={card} aria-label="观察组列表">
          <div className="ds-observation-group-bar">
            <ul className="ds-observation-group-options" aria-label="观察组筛选" ref={groupStrip}>
              <li className="ds-observation-group-option" data-selected={shownGroupId === null ? '' : undefined}>
                <button type="button" className="ds-observation-group-select"
                  aria-current={shownGroupId === null}
                  disabled={view === null || selectionBusy}
                  onClick={() => selectGroup(null)}>
                  <span className="ds-observation-group-name">全部观察证券</span>
                  <span className="ds-observation-count">{view?.total ?? 0}</span>
                </button>
              </li>
              {groups.map((group) => {
                const selected = shownGroupId === group.groupId
                const actionsOpen = groupActionsId === group.groupId
                return (
                  <li key={group.groupId} className="ds-observation-group-option"
                    data-selected={selected ? '' : undefined}>
                    <button type="button" className="ds-observation-group-select" aria-current={selected}
                      disabled={selectionBusy} title={group.name} onClick={() => selectGroup(group)}>
                      <span className="ds-observation-group-name">{group.name}</span>
                      <span className="ds-observation-count">{group.memberCount}</span>
                    </button>
                    <button type="button" className="ds-observation-group-menu"
                      aria-label={`观察组操作 ${group.name}`}
                      {...{ popovertarget: groupActionsPanelId }}
                      aria-expanded={actionsOpen} aria-controls={actionsOpen ? groupActionsPanelId : undefined}
                      disabled={groupBusy}
                      onClick={(event) => {
                        event.preventDefault()
                        event.currentTarget.focus({ preventScroll: true })
                        groupActionsTrigger.current = event.currentTarget
                        setGroupActionsId(actionsOpen ? null : group.groupId)
                        setEditing(null)
                      }}>
                      <GearIcon size={14} />
                    </button>
                  </li>
                )
              })}
            </ul>
            <button type="button" style={button(false)} aria-expanded={creatingGroup}
              disabled={view === null || groupBusy}
              onClick={() => setCreatingGroup((open) => !open)}>
              新建观察组
            </button>
          </div>
          {view !== null && groups.length === 0 ? <span style={note}>还没有观察组</span> : null}
          {creatingGroup ? (
            <form style={row} onSubmit={(event) => {
              event.preventDefault()
              createGroup()
            }}>
              <input className="ds-observation-group-input" aria-label="新观察组名称" placeholder="新观察组名称"
                autoFocus value={newName} maxLength={MAX_GROUP_NAME} disabled={groupBusy}
                onChange={(event) => setNewName(event.target.value)} />
              <button type="submit" style={button(true)} disabled={groupBusy || !newName.trim()}>创建</button>
              <button type="button" style={button(false)} disabled={busy} onClick={() => setCreatingGroup(false)}>取消</button>
            </form>
          ) : null}
          {groupActions === undefined ? null : (
            <div id={groupActionsPanelId} className="ds-observation-group-actions"
              {...{ popover: 'auto' }}
              ref={groupActionsRef} role="group" aria-label={`管理观察组 ${groupActions.name}`} tabIndex={-1}
              onKeyDown={(event) => {
                if (event.key !== 'Escape') return
                event.stopPropagation()
                setGroupActionsId(null)
                setEditing(null)
                groupActionsTrigger.current?.focus()
              }}>
              {editing?.groupId === groupActions.groupId ? (
                <form style={row} onSubmit={(event) => {
                  event.preventDefault()
                  void renameGroup()
                }}>
                  <input className="ds-observation-group-input" aria-label={`重命名观察组 ${groupActions.name}`}
                    autoFocus value={editName} maxLength={MAX_GROUP_NAME} disabled={groupBusy}
                    onChange={(event) => setEditName(event.target.value)} />
                  <button type="submit" style={button(true)} disabled={groupBusy || !editName.trim()}>保存组名</button>
                  <button type="button" style={button(false)} disabled={busy} onClick={() => {
                    setEditing(null)
                    groupActionsRef.current?.focus()
                  }}>取消</button>
                </form>
              ) : (
                <div style={row}>
                  <strong>{groupActions.name}</strong>
                  <button type="button" style={button(false)} disabled={groupBusy}
                    aria-label={`重命名 ${groupActions.name}`}
                    onClick={() => {
                      setEditing(groupActions)
                      setEditName(groupActions.name)
                    }}>
                    重命名
                  </button>
                  {props.onOpenMonitoringReview === undefined ? null : (
                    <button type="button" style={button(false)} disabled={groupBusy}
                      aria-label={`按观察组 ${groupActions.name} 进入周期复盘`}
                              onClick={() => {
                                setGroupActionsId(null)
                                props.onOpenMonitoringReview?.({ groupId: groupActions.groupId })
                              }}>
                      周期复盘
                    </button>
                  )}
                  <button type="button" style={button(false, true)} disabled={groupBusy}
                    aria-label={`删除 ${groupActions.name}`}
                    onClick={() => {
                      setGroupActionsId(null)
                      groupActionsTrigger.current?.focus({ preventScroll: true })
                      setDeleting(groupActions)
                    }}>
                    删除
                  </button>
                </div>
              )}
            </div>
          )}
        </section>
        <section className="ds-observation-toolbar" aria-label="观察筛选">
          {error === null ? null : <p style={errorText} role="alert">{error}</p>}
          {pendingClassify === null ? null : (
            <button type="button" style={button(false)} disabled={busy} onClick={() => void classify(pendingClassify)}>
              用原请求核对归类结果
            </button>
          )}
          {pendingOpen === null ? null : (
            <button type="button" style={button(false)} disabled={busy} onClick={() => void retryOpen()}>
              重试打开候选
            </button>
          )}
          {pendingView === null ? null : (
            <button type="button" style={button(false)} disabled={busy}
              onClick={() => void writeView({}, true)}>
              核对观察位置回执
            </button>
          )}
          {pendingGroup === null ? null : (
            <button type="button" style={button(false)} disabled={busy} onClick={() => void saveGroup(pendingGroup, true)}>
              核对观察组操作回执
            </button>
          )}
          {loading ? <span style={note}>正在读取观察列表…</span> : null}
        </section>

        <div className="ds-observation-grid" data-observation-layout={narrow || expanded ? 'single' : 'split'}>

          {showList ? (
              <section className="ds-observation-stock-card" style={{ ...card, padding: '12px 8px' }} aria-label="观察证券">
                <header className="ds-observation-stock-tools">
                  <div className="ds-observation-stock-title">
                    <h3 title={selectedGroup?.name}>{selectedGroup?.name ?? '全部观察证券'}</h3>
                    <span className="ds-observation-count">{count} 只</span>
                  </div>
                  <div className="ds-observation-sort">
                    <button type="button" className="ds-observation-header-control" aria-label="观察证券排序"
                      aria-haspopup="dialog" aria-expanded={sortOpen} value={sortValue}
                      disabled={view === null || viewBusy} onClick={() => setSortOpen(!sortOpen)}>
                      {SORT_LABELS[sortValue]}
                    </button>
                    {sortOpen && props.active && !viewBusy ? (
                      <ToolbarPopup label="排序方式" onClose={() => setSortOpen(false)}>
                        {Object.entries(SORT_LABELS).map(([value, label]) => (
                          <button key={value} type="button" aria-pressed={value === sortValue}
                            disabled={!quoteSortSupported && /^(close|changePct|performance)/.test(value)}
                            onClick={() => void selectSort(value as ObservationSort)}>{label}</button>
                        ))}
                      </ToolbarPopup>
                    ) : null}
                  </div>
                  {narrow && currentId !== null ? (
                    <button className="ds-observation-header-control" type="button" disabled={busy}
                      aria-label="打开当前观察证券" title="打开当前观察证券"
                      onClick={() => {
                        // 显式打开当前对象：收起临时详情，展示 Core 保存的当前位置。
                        clearPreview()
                        revealDetail()
                      }}>
                      当前证券
                    </button>
                  ) : null}
                  <button className="ds-observation-header-control" type="button"
                    disabled={viewBusy || collecting || (view?.filteredTotal ?? 0) === 0}
                    aria-label={collecting ? '正在整理观察范围' : '把当前观察范围交给会话'}
                    title={selectedGroup === null
                      ? '把当前观察列表的全部证券固定为交付范围'
                      : `把观察组「${selectedGroup.name}」的成员固定为交付范围`}
                    onClick={() => void collectGroupScope()}>
                    {collecting ? '正在整理…' : '范围交给会话'}
                  </button>
                </header>
                {!switching && view !== null && view.filteredTotal > view.limit ? (
                  <div style={row}>
                    <button type="button" style={button(false)} disabled={loading || busy || view.offset === 0}
                      onClick={() => void load(true, false, Math.max(0, view.offset - view.limit))}>观察上一页</button>
                    <span style={note}>{view.offset + 1}–{view.offset + stocks.length} / {view.filteredTotal}</span>
                    <button type="button" style={button(false)} disabled={loading || busy || view.offset + stocks.length >= view.filteredTotal}
                      onClick={() => void load(true, false, view.offset + view.limit)}>观察下一页</button>
                  </div>
                ) : null}
                <div ref={listRef} data-observation-list>
                  {stocks.length > 0 ? (
                    <ObservationMembers
                      stocks={stocks}
                      groups={groups}
                      selectedId={shownSecurityId}
                      sort={view?.state.sort ?? 'joined'}
                      quoteSortSupported={quoteSortSupported}
                      disabled={viewBusy}
                      onSort={selectSort}
                      onStock={selectStock}
                      onGroup={(group, securityId) => {
                        if (view?.state.groupId === group.groupId) selectStock(securityId)
                        else void writeView({ groupId: group.groupId }, false, securityId)
                      }}
                    />
                  ) : null}
                  {switching && count > 0 && stocks.length === 0 ? <span style={note}>正在读取观察列表…</span> : null}
                  {view !== null && !loading && stocks.length === 0 && (!switching || count === 0) ? (
                    <p style={{ ...note, padding: 12, margin: 0, textAlign: 'center' }}>
                      {selectedGroup === null
                        ? '还没有观察证券；在候选归类里加入观察后就会出现在这里。'
                        : '这个组还没有证券；切到「全部观察证券」或在候选归类里加入本组。'}
                    </p>
                  ) : null}
                </div>
              </section>
          ) : null}

          {showDetail ? (
            <div ref={detailRef} tabIndex={-1} role="region" aria-label="证券详情栏" className="ds-observation-detail">
            {switching ? null : previewLoading && preview === null ? (
              <section style={card} aria-label="正在读取临时详情"><span style={note}>正在读取个股详情…</span></section>
            ) : preview !== null ? (
              <ObservationDetailCard
                key={`preview:${preview.securityId}`}
                candidate={preview}
                listedQuote={stocks.find((stock) => stock.securityId === preview.securityId)}
                groupId={view?.state.groupId ?? null}
                busy={busy || pendingView !== null}
                classifyBlocked={pendingClassify !== null || pendingOpen !== null}
                inFilter={observationPreviewInFilter(view?.state.groupId ?? null, preview.groupIds)}
                preview
                refreshToken={props.factsToken}
                onExpand={expandDetail}
                onCollapse={collapseDetail}
                // 只有窄栏把列表换成详情时才需要「返回观察列表」：宽栏两栏并存、展开态有「恢复双栏」，
                // 这时再给返回按钮是多余的——每只股票的详情本来就是独立打开的。
                onBack={narrow ? () => backToList(preview.securityId) : undefined}
                onReload={async () => {
                  await load(false)
                  await reloadPreview()
                }}
                onFeedback={(message, isError) => {
                  if (isError === true) setError(message)
                  else setError(null)
                }}
                onClassify={() => void classify()}
                onLocate={() => void locatePreview()}
                deliverFilters={observationDeliveryFilters(
                  view?.state.groupId ?? null,
                  view?.state.sort ?? null,
                )}
                onDelivered={() => load(false)}
                onOpenMonitoringReview={props.onOpenMonitoringReview}
              />
            ) : detailLoading && detail === null ? (
              <section style={card} aria-label="观察详情"><span style={note}>正在读取个股详情…</span></section>
            ) : detail === null ? (
              <section style={{ ...card, borderStyle: 'dashed' }} aria-label="没有观察详情">
                <span style={note}>
                  {narrow || expanded ? '没有可显示的证券详情。' : '从左侧列表选择证券。'}
                </span>
                {narrow || expanded ? (
                  <button type="button" style={button(false)} onClick={() => backToList()}>返回观察列表</button>
                ) : null}
              </section>
            ) : (
              <ObservationDetailCard
                key={detail.securityId}
                candidate={detail}
                listedQuote={stocks.find((stock) => stock.securityId === detail.securityId)}
                groupId={view?.state.groupId ?? null}
                busy={busy}
                classifyBlocked={pendingClassify !== null || pendingOpen !== null}
                inFilter={view?.inFilter ?? true}
                refreshToken={props.factsToken}
                onBack={narrow ? () => backToList(detail.securityId) : undefined}
                onExpand={expandDetail}
                onCollapse={collapseDetail}
                onReload={() => load(false)}
                onFeedback={(message, isError) => {
                  if (isError === true) setError(message)
                  else setError(null)
                }}
                onClassify={() => void classify()}
                deliverFilters={observationDeliveryFilters(
                  view?.state.groupId ?? null,
                  view?.state.sort ?? null,
                )}
                onDelivered={() => load(false)}
                onOpenMonitoringReview={props.onOpenMonitoringReview}
              />
            )}
            </div>
          ) : null}
        </div>
      </div>

      {groupScope === null ? null : (
        <DeliverToSessionDialog
          scope={groupScope}
          source="observation-list"
          onClose={() => setGroupScope(null)}
          onDelivered={() => load(false)}
        />
      )}

      {deleting === null ? null : (
          <dialog ref={deleteDialog} className="ds-observation-dialog" role="dialog" aria-label="删除观察组"
            onCancel={(event) => { if (busy) event.preventDefault() }} onClose={() => setDeleting(null)}>
            <strong>删除观察组「{deleting.name}」？</strong>
            <span style={note}>将移除此组的 {deleting.memberCount} 条成员关系。</span>
            <div style={{ ...row, justifyContent: 'flex-end' }}>
              <button type="button" style={button(false)} disabled={busy} onClick={() => setDeleting(null)}>
                取消
              </button>
              <button type="button" style={button(false, true)} disabled={busy} onClick={() => void removeGroup()}>
                删除这个组
              </button>
            </div>
          </dialog>
      )}
    </div>
  )
}




/**
 * 观察工作区：顶部切换组，下方并排显示观察股票与共用个股详情。
 *
 * 组、每个范围的排序与当前证券保存在 Core（Spec Q38–Q40）：切换范围、改排序和重启
 * 都按范围自己的记录恢复，新组使用默认排序。列表内点击即选中并立即展示详情，后台
 * 只合并保存最后一次选择（Q16）；不再有「临时查看」说明和「定位观察对象」入口。
 * 标题栏直接提供「调整观察关系」（Q15），这里不提供重新归类入口。归属调整按 Q17 与
 * Q37 更新状态和就近定位。窄面板在列表与详情间往返并恢复列表滚动位置。
 * @module client/observation-workspace
 */

import { renderPager } from './pagination.tsx'
import * as React from 'react'
import { GroupColors, GroupMark, GroupPalette } from './group-colors.tsx'
import { TrackingLink } from './tracking-link.ts'
import { ToolbarPopup } from './toolbar-popup.tsx'

import type {
  ObservationGroupDeletePreview,
  ObservationSecurityDetail,
  ObservationGroup,
  ObservationSort,
  ObservationView,
  ObservationViewState,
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
import { recoverCommand, recoverCommandOutcome, rejected, type PendingCommand } from './commands.ts'
import { attachReference, useReferenceAttachment } from './reference.tsx'
import { DeliverToSessionDialog, researchTarget, observationGroupScope, securitiesScope } from './collaboration.tsx'
import { ApiFailure } from './api.ts'
import { remember, saveGroupColor, type PreferenceSurface } from './preferences.ts'
import { messageOf } from './error.ts'
import { DetailIcon, GearIcon } from './icons.tsx'
import { useChartPreview } from './market-chart.tsx'
import { SecurityDetailCard } from './observation-detail.tsx'
import { ObservationMembers } from './observation-members.tsx'
import { button, card, errorText, note, row, stack } from './theme.ts'

const NARROW_WIDTH = 760
const SORT_LABELS: Record<ObservationSort, string> = {
  joined: '本轮观察日期 · 最新',
  joined_asc: '本轮观察日期 · 最早',
  name: '名称 · 升序',
  name_desc: '名称 · 降序',
  code: '代码 · 升序',
  code_desc: '代码 · 降序',
  close: '收盘价 · 升序',
  close_desc: '收盘价 · 降序',
  changePct: '涨跌幅 · 升序',
  changePct_desc: '涨跌幅 · 降序',
  performance: '观察至今 · 升序',
  performance_desc: '观察至今 · 降序',
}

export interface ObservationWorkspaceProps {
  surface?: PreferenceSurface
  active: boolean
  /** Agent 写入或协作操作后递增；只回读业务事实，不移动人工浏览位置。 */
  factsToken?: number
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

interface PendingFocus {
  securityId: string
  requestId: string
}

/** 观察工作区。 */
export function ObservationWorkspace(props: ObservationWorkspaceProps): React.ReactElement {
  const startTracking=React.useContext(TrackingLink)
  const [view, setView] = React.useState<ObservationView | null>(null)
  const [detail, setDetail] = React.useState<ObservationSecurityDetail | null>(null)
  /** 点选后尚未被 Core 确认的证券：先展示详情，后台合并保存最后一次选择（Q16）。 */
  const [selected, setSelected] = React.useState<string | null>(null)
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
  const groupColors = React.useContext(GroupColors)
  const [newColor, setNewColor] = React.useState('')
  const [newName, setNewName] = React.useState('')
  const [editing, setEditing] = React.useState<ObservationGroup | null>(null)
  const [editName, setEditName] = React.useState('')
  const [deleting, setDeleting] = React.useState<{
    group: ObservationGroup
    preview: ObservationGroupDeletePreview | null
    error: string | null
  } | null>(null)
  const [pendingView, setPendingView] = React.useState<PendingCommand | null>(null)
  const [pendingGroup, setPendingGroup] = React.useState<PendingCommand | null>(null)
  const [pendingFocus, setPendingFocus] = React.useState<PendingFocus | null>(null)
  const attachment = useReferenceAttachment()
  const attachHere = attachment?.sessionId && attachment.inputActions
  const [added, setAdded] = React.useState('')
  const [groupScope, setGroupScope] = React.useState<CollaborationScope | null>(null)
  const [collecting, setCollecting] = React.useState(false)
  const groupActionsPanelId = React.useId()

  const viewRef = React.useRef<ObservationView | null>(null)
  const selectedRef = React.useRef<string | null>(null)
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
  /** 按证券合并在途详情读取；只影响请求次数，不缓存业务事实。 */
  const detailPending = React.useRef(new Map<string, Promise<ObservationSecurityDetail>>())
  const writeRef = React.useRef(false)
  const focusFlight = React.useRef(false)
  const focusSettled = React.useRef<Promise<void> | null>(null)
  const focusQueued = React.useRef<string | null>(null)
  const focusPending = React.useRef<PendingFocus | null>(null)
  const latestSelection = React.useRef<string | null | undefined>(undefined)
  const collectingRef = React.useRef(false)

  /**
   * 采用一次观察列表读取。版本只增不减：另一入口已经推进位置后，迟到的旧读取
   * 不能把它拉回去（Q48）；同版本的业务事实照常刷新。
   */
  const applyView = React.useCallback((next: ObservationView) => {
    const current = viewRef.current
    if (current !== null && next.navigationRevision < current.navigationRevision) return false
    viewRef.current = next
    setView(next)
    return true
  }, [])

  const applySelection = React.useCallback((next: string | null) => {
    selectedRef.current = next
    setSelected(next)
  }, [])

  /** 把命令回执里已经确认的观察位置写回界面；随后读回整页。 */
  /**
   * 把回执里已确认的位置合进当前视图；返回是否可安全合并。
   *
   * 只合并同一范围（组与排序）的位置。另一个入口切换了范围时，服务端当前的
   * `state` 与本入口仍在显示的列表不是同一份事实，必须整体回读而不能只换 state
   * （否则会出现「列表是旧组、当前位置是新组」的错位，Q48/E7）。
   */
  const applyPosition = React.useCallback((result: JsonObject): boolean => {
    const current = viewRef.current
    if (current === null) return false
    const state = result.state as ObservationViewState | undefined
    const revision = typeof result.navigationRevision === 'number' ? result.navigationRevision : current.navigationRevision
    if (state === undefined) return false
    if (state.groupId !== current.state.groupId || state.sort !== current.state.sort) return false
    // 回执重放或迟到响应带着更旧的版本时，不把位置拉回去。
    if (revision < current.navigationRevision) return false
    applyView({ ...current, state, navigationRevision: revision })
    return true
  }, [applyView])

  const loadDetail = React.useCallback(async (securityId: string | null): Promise<void> => {
    const token = ++detailSeq.current
    if (securityId === null) {
      setDetail(null)
      setDetailLoading(false)
      setExpanded(false)
      return
    }
    // 等待期间隐藏整张旧卡，保留画布实例。只有目标详情到达后才允许交互。
    setDetailLoading(true)
    try {
      // 同一证券的在途详情读取合并：连点或列表与详情同时触发时只发一次 GET，
      // 两个调用方各自按请求序号决定是否采用同一份结果。
      let reading = detailPending.current.get(securityId)
      if (reading === undefined) {
        const started = api.fetchObservationSecurity(securityId)
        reading = started
        detailPending.current.set(securityId, started)
        const clear = (): void => {
          if (detailPending.current.get(securityId) === started) detailPending.current.delete(securityId)
        }
        started.then(clear, clear)
      }
      const next = await reading
      if (next.securityId !== securityId) throw new Error('证券详情与所选证券不一致，请重新读取。')
      if (token === detailSeq.current) setDetail(next)
    } catch (cause) {
      if (token === detailSeq.current) {
        setDetail(null)
        if (cause instanceof ApiFailure && cause.code === 'not-found') {
          setError('当前证券已不在候选或观察范围，请重新选择。')
        } else {
          setError(messageOf(cause))
        }
      }
    } finally {
      if (token === detailSeq.current) setDetailLoading(false)
    }
  }, [])

  /**
   * 读取观察工作区。不传 `offset` 时由 Core 定位到当前范围记住的证券所在的页，
   * 切换范围、改排序和重启都直接恢复（Q38–Q40）。
   *
   * 返回是否拿到了可用事实：被更晚请求作废的旧读取不算失败。
   */
  const firstOpen = React.useRef(true)
  const load = React.useCallback(async (options?: {
    spinner?: boolean
    offset?: number
    keepError?: boolean
  }): Promise<boolean> => {
    const token = ++readSeq.current
    if (options?.spinner !== false) setLoading(true)
    try {
      let next = await api.fetchObservationView(options?.offset, {surface:props.surface})
      if (token !== readSeq.current) return true
      if (firstOpen.current) {
        firstOpen.current = false
        const position = !remember('position')
        const display = !remember('display')
        if ((position && (next.state.groupId || next.state.currentSecurityId)) || (display && next.state.sort!=='joined')) {
          await recoverCommand('observation.update', {
            expectedRevision:next.navigationRevision,
            ...(position ? {groupId:null,currentSecurityId:null}:{}),
            ...(display ? {sort:'joined'}:{}),
            ...(props.surface==='session'?{surface:'session'}:{}),
          },crypto.randomUUID(),false)
          next = await api.fetchObservationView(undefined,{surface:props.surface})
        }
      }
      if (token !== readSeq.current) return true
      // 旧读取（版本落后）连详情也不跟随，避免迟到响应把当前证券换回旧目标。
      if (!applyView(next)) return true
      applySelection(null)
      if (options?.keepError !== true) setError(null)
      // 详情有独立的请求序号，不应阻塞切组或排序。
      void loadDetail(next.state.currentSecurityId)
      return true
    } catch (cause) {
      if (token !== readSeq.current) return true
      setError(messageOf(cause))
      return false
    } finally {
      if (token === readSeq.current) setLoading(false)
    }
  }, [applySelection, applyView, loadDetail])

  const revealDetail = React.useCallback(() => {
    listScroll.current = listRef.current?.scrollTop ?? listScroll.current
    setDetailOpen(true)
  }, [])

  const factsSeen = React.useRef(props.factsToken ?? 0)

  React.useEffect(() => {
    if (!props.active) {
      // 离开页签后收起浮层与组菜单；隐藏期间的事实信号不记为已读，切回时补一次回读。
      setSortOpen(false)
      setGroupActionsId(null)
      setEditing(null)
      return
    }
    factsSeen.current = props.factsToken ?? 0
    void load()
  }, [props.active, props.factsToken, load])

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

  /** 返回观察列表：恢复布局、滚动位置与行焦点。 */
  const backToList = React.useCallback((focusSecurityId?: string): void => {
    setDetailOpen(false)
    setExpanded(false)
    requestAnimationFrame(() => {
      if (listRef.current === null) return
      listRef.current.scrollTop = listScroll.current
      if (focusSecurityId === undefined) return
      const selector = `button[data-security-id="${CSS.escape(focusSecurityId)}"]`
      listRef.current.querySelector<HTMLButtonElement>(selector)?.focus({ preventScroll: true })
    })
  }, [])

  const { start, warm } = useChartPreview()

  /**
   * 保存观察位置（Q16）：点选后立即展示详情，保存放到后台串行执行；连点时只追写
   * 最后一次，先前请求的迟到响应不能覆盖新选择。结果未知时保留原请求身份供核对。
   */
  const saveFocus = React.useCallback(async (securityId: string, retry = false): Promise<void> => {
    if (focusFlight.current) {
      focusQueued.current = securityId
      return
    }
    focusFlight.current = true
    let releaseFocus!: () => void
    const settled = new Promise<void>((resolve) => { releaseFocus = resolve })
    focusSettled.current = settled
    const pending = retry ? focusPending.current : null
    let retrying = pending !== null
    let target: string | null = pending?.securityId ?? securityId
    let reconcile = false
    try {
      while (target !== null) {
        focusQueued.current = null
        ++readSeq.current
        const operation: PendingFocus = retrying && focusPending.current !== null
          ? focusPending.current
          : { securityId: target, requestId: crypto.randomUUID() }
        const usingRetry = retrying
        retrying = false
        focusPending.current = operation
        try {
          const outcome = await recoverCommandOutcome(
            'observation.focus',
            { securityId: operation.securityId, ...(props.surface==='session'?{surface:'session'}:{}) },
            operation.requestId,
            usingRetry,
          )
          ++readSeq.current
          focusPending.current = null
          setPendingFocus(null)
          if (outcome.replayed || !applyPosition(outcome.result)) {
            // 回执重放只证明位置已保存；另一入口可能已经再次移动或切换了范围，
            // 按最新事实整体回读。
            reconcile = true
          } else if (selectedRef.current === operation.securityId) {
            applySelection(null)
          }
        } catch (cause) {
          if (rejected(cause)) {
            focusPending.current = null
            setPendingFocus(null)
            setError(messageOf(cause))
          } else {
            setPendingFocus(focusPending.current)
            setError('观察位置结果未知；可用原请求核对，不会重复移动。')
            break
          }
        }
        target = focusQueued.current
      }
    } finally {
      focusFlight.current = false
      focusQueued.current = null
      if (focusSettled.current === settled) focusSettled.current = null
      releaseFocus()
    }
    // 串行的是写入。回读期间的新点选立即发出，并通过 readSeq 作废这次回读。
    if (reconcile && !await load({ spinner: false, keepError: true })) {
      setError('观察位置已保存；读取最新观察列表失败，请稍后重新读取。')
    }
  }, [applyPosition, applySelection, load])

  /** 点选即选中（Q16）：立即展示详情，后台合并保存最后一次选择。 */
  const selectStock = React.useCallback((securityId: string): void => {
    if (viewRef.current === null) return
    if (narrow) revealDetail()
    applySelection(securityId)
    start(securityId)
    void loadDetail(securityId)
    void saveFocus(securityId)
  }, [applySelection, loadDetail, narrow, revealDetail, saveFocus, start])

  /** 结果未知时用原 requestId 核对观察位置。 */
  const retryFocus = async (): Promise<void> => {
    const operation = pendingFocus
    if (operation === null || focusFlight.current) return
    setBusy(true)
    setError(null)
    try {
      await saveFocus(operation.securityId, true)
    } finally {
      setBusy(false)
    }
  }

  /** 切组或改排序：保存后由 Core 恢复目标范围自己的位置与顺序。 */
  const writeView = React.useCallback(async (
    input: JsonObject,
    retry = false,
  ): Promise<boolean> => {
    // 先等已发出的观察焦点写入落定，再读取最新 navigationRevision 提交切组/排序；
    // 否则慢 focus 回包期间发出的 update 会拿旧版本被拒，导致刚选的组或排序丢失。
    const focusing = focusSettled.current
    if (focusing !== null) await focusing
    const current = viewRef.current
    if (current === null || writeRef.current || (pendingView !== null && !retry) || pendingFocus !== null) return false
    writeRef.current = true
    ++readSeq.current
    setLoading(false)
    setBusy(true)
    setError(null)
    const operation = retry && pendingView !== null
      ? pendingView
      : {
          name: 'observation.update',
          input: { ...input, expectedRevision: current.navigationRevision },
          requestId: crypto.randomUUID(),
        }
    try {
      const outcome = await recoverCommandOutcome(
        operation.name, props.surface==='session'?{...operation.input,surface:'session'}:operation.input, operation.requestId, retry,
      )
      ++readSeq.current
      setPendingView(null)
      // 重放的旧位置不直接采用；下面的回读会给出最新位置。
      if (!outcome.replayed) applyPosition(outcome.result)
      if ('groupId' in operation.input) {
        setDetailOpen(false)
        setExpanded(false)
        setGroupActionsId(null)
        setEditing(null)
        listScroll.current = 0
        if (listRef.current !== null) listRef.current.scrollTop = 0
      }
      await load({ spinner: false })
      return true
    } catch (cause) {
      if (rejected(cause)) {
        setPendingView(null)
        setError(messageOf(cause))
        await load({ spinner: false, keepError: true })
      } else {
        setPendingView(operation)
        setError('没有拿到观察位置的确定结果；可用原请求核对，不会重复移动。')
      }
      return false
    } finally {
      writeRef.current = false
      setBusy(false)
    }
  }, [applyPosition, load, pendingFocus, pendingView])

  // null 指全部，undefined 指没有待保存的选择。业务操作仍以回读确认的 view 为准。
  const [selection, setSelection] = React.useState<string | null | undefined>(undefined)
  const shownGroupId = selection === undefined ? view?.state.groupId : selection
  const switching = shownGroupId !== view?.state.groupId
  /**
   * 切换观察范围。返回本次调用是否真的把范围切到了目标组：已经有切换在途时
   * 只追写最后一次选择并返回 false，调用方不能在这个位置保存证券焦点
   * （服务端范围还不是目标组，`observation.focus` 会因目标不在范围内被拒）。
   */
  const selectGroup = async (group: ObservationGroup | null): Promise<boolean> => {
    const groupId = group?.groupId ?? null
    if (view === null || shownGroupId === groupId) return view?.state.groupId === groupId
    setSelection(groupId)
    setDetailOpen(false)
    setExpanded(false)
    const saving = latestSelection.current !== undefined
    latestSelection.current = groupId
    if (saving) return false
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
    return viewRef.current?.state.groupId === groupId
  }

  const saveGroup = async (operation: PendingCommand, retry = false): Promise<void> => {
    if (writeRef.current || (pendingGroup !== null && !retry)) return
    writeRef.current = true
    setBusy(true)
    setError(null)
    try {
      const outcome = await recoverCommandOutcome(
        operation.name, props.surface==='session'?{...operation.input,surface:'session'}:operation.input, operation.requestId, retry,
      )
      ++readSeq.current
      setPendingGroup(null)
      let colorSaved = true
      if (operation.name === 'observation.group.create') {
        const group = outcome.result.group as { groupId: string }
        if (newColor) colorSaved = saveGroupColor(group.groupId, newColor)
        setNewColor('')
        setNewName('')
        setCreatingGroup(false)
      }
      if (operation.name === 'observation.group.rename') setEditing(null)
      if (operation.name === 'observation.group.delete') {
        if (!outcome.replayed) applyPosition(outcome.result)
        saveGroupColor(String(operation.input.groupId), '')
        setDeleting(null)
      }
      if (!colorSaved) setError('观察组已创建，颜色未能保存在本机。')
      await load({ spinner: false, keepError: !colorSaved })
    } catch (cause) {
      if (rejected(cause)) {
        setPendingGroup(null)
        setError(messageOf(cause))
        await load({ spinner: false, keepError: true })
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

  /** 打开删除确认：先只读读取影响面数量（Q18），取消不写任何东西。 */
  const openDelete = async (group: ObservationGroup): Promise<void> => {
    setDeleting({ group, preview: null, error: null })
    try {
      const preview = await api.fetchObservationGroupPreview(group.groupId)
      setDeleting((current) => current !== null && current.group.groupId === group.groupId
        ? { ...current, preview } : current)
    } catch (cause) {
      setDeleting((current) => current !== null && current.group.groupId === group.groupId
        ? { ...current, error: messageOf(cause) } : current)
    }
  }

  const removeGroup = (): void => {
    if (deleting === null || deleting.preview === null || busy) return
    void saveGroup({
      name: 'observation.group.delete',
      input: { groupId: deleting.group.groupId, expectedRevision: deleting.preview.revision },
      requestId: crypto.randomUUID(),
    })
  }

  /**
   * 把当前观察范围（当前组或全部观察股票）整理成一次交付。
   * 只读分页，不写浏览位置；超过契约上限时明确拒绝而不是截断。
   */
  React.useEffect(() => { setAdded('') }, [attachment?.sessionId, view?.navigationRevision, view?.filteredTotal, view?.state.groupId])
  const collectGroupScope = async (track=false, other=false): Promise<void> => {
    const current = viewRef.current
    if (current === null || collectingRef.current || busy || pendingView !== null) return
    collectingRef.current = true
    setAdded('')
    setCollecting(true)
    setError(null)
    try {
      if (!track && current.filteredTotal > MAX_SCOPE_SECURITIES) {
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
        const page = await api.fetchObservationView(offset, { stableOrder: true, surface:props.surface })
        if (page.navigationRevision !== current.navigationRevision || page.state.groupId !== current.state.groupId ||
            page.filteredTotal !== current.filteredTotal || groupRevisions(page) !== initialRevisions) {
          setError('当前观察范围已经变化，请刷新后重新发起交付。')
          return
        }
        for (const stock of page.stocks) {
          securities.push({ securityId: stock.securityId, code: stock.code, name: stock.name })
        }
        if (!track && securities.length > MAX_SCOPE_SECURITIES) {
          setError(`当前观察范围超过 ${MAX_SCOPE_SECURITIES} 只，请切到具体的观察组或缩小范围后再交付。`)
          return
        }
        offset += page.stocks.length
        if (page.stocks.length === 0 || offset >= current.filteredTotal) break
      }
      if (securities.length !== current.filteredTotal || new Set(securities.map(item => item.securityId)).size !== securities.length ||
          viewRef.current?.navigationRevision !== current.navigationRevision) {
        setError('观察成员收集不完整或页面已变化，请刷新后重新选择。')
        return
      }
      if (securities.length === 0) {
        setError('当前观察列表没有可交付的证券。')
        return
      }
      const group = (viewRef.current?.groups ?? []).find((item) => item.groupId === current.state.groupId) ?? null
      if(track&&startTracking){
        startTracking({source:group?'观察组 '+group.name:'全部观察',securityIds:securities.map(s=>s.securityId)})
        return
      }
      const filters = observationDeliveryFilters(current.state.groupId, current.state.sort)
      const scope = current.state.groupId === null
        ? securitiesScope(`全部观察 · ${securities.length} 只`, securities, filters)
        : observationGroupScope(`观察组 ${group?.name ?? current.state.groupId}`, securities, current.state.groupId, filters)
      if (!other && attachment && attachHere) {
        const result = await attachReference(attachment, researchTarget(scope, 'observation-list'))
        if (result.kind === 'unavailable') setError(result.message)
        else if (viewRef.current?.navigationRevision === current.navigationRevision) setAdded(result.message)
      } else setGroupScope(scope)
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      collectingRef.current = false
      setCollecting(false)
    }
  }

  const sortLabels = view?.state.groupId ? {
    ...SORT_LABELS, joined: '加入本组日期 · 最新', joined_asc: '加入本组日期 · 最早',
  } : SORT_LABELS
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
  const shownSecurityId = selected ?? (switching ? null : view?.state.currentSecurityId ?? null)
  const viewBusy = busy || pendingView !== null || pendingFocus !== null
  const selectionBusy = pendingView !== null || pendingFocus !== null || (busy && selection === undefined)
  const groupBusy = busy || pendingGroup !== null
  const showList = !expanded && (!narrow || !detailOpen)
  const showDetail = expanded || !narrow || detailOpen
  const groups = view?.groups ?? []
  const selectedGroup = groups.find((group) => group.groupId === shownGroupId) ?? null
  const count = switching ? selectedGroup?.memberCount ?? view?.total ?? 0 : view?.filteredTotal ?? 0
  const stocks = switching ? [] : view?.stocks ?? []
  const quoteSortSupported = stocks.some((stock) => stock.performance !== undefined)
  const groupActions = groups.find((group) => group.groupId === groupActionsId)
  const position = stocks.findIndex(stock => stock.securityId === shownSecurityId)
  const nearby = props.active && showDetail && !switching && !viewBusy && !loading && !detailLoading && position >= 0
    ? stocks.slice(position + 1, position + 3).map(stock => stock.securityId) : undefined
  const shownDetail = !switching && detail?.securityId === shownSecurityId ? detail : null
  const detailBusy = busy || detailLoading || pendingView !== null || pendingFocus !== null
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
  }, [groupActions, editing, narrow])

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
                  onClick={() => void selectGroup(null)}>
                  <span className="ds-observation-group-name">全部观察证券</span>
                  <span className="ds-observation-count">{view?.total ?? 0}</span>
                </button>
              </li>
              {groups.map((group) => {
                const selected = shownGroupId === group.groupId
                const actionsOpen = groupActionsId === group.groupId
                return (
                  <li key={group.groupId} className="ds-observation-group-option"
                    style={{ '--ds-group-color': groupColors[group.groupId] } as React.CSSProperties}
                    data-selected={selected ? '' : undefined}>
                    <button type="button" className="ds-observation-group-select" aria-current={selected}
                      disabled={selectionBusy} aria-description={group.name} onClick={() => void selectGroup(group)}>
                      <GroupMark id={group.groupId} />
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
            <button type="button" aria-expanded={creatingGroup} aria-label="新建观察组"
              aria-description={narrow ? '新建观察组' : undefined}
              className={narrow ? 'ds-observation-header-control ds-detail-icon' : undefined}
              style={narrow ? undefined : button(false)}
              disabled={view === null || groupBusy}
              onClick={() => setCreatingGroup((open) => !open)}>
              {narrow ? <DetailIcon name="plus" /> : '新建观察组'}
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
              <button type="button" style={button(false)} disabled={groupBusy} onClick={() => {
                setCreatingGroup(false)
                setNewColor('')
                setNewName('')
              }}>取消</button>
              <GroupPalette value={newColor} disabled={groupBusy} onChange={setNewColor} />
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
                <div>
                  <div className="ds-group-action-grid">
                    <button type="button" style={{ ...button(false), paddingInline: 4 }} disabled={groupBusy}
                      aria-description="重命名" aria-label={`重命名 ${groupActions.name}`}
                      onClick={() => {
                        setEditing(groupActions)
                        setEditName(groupActions.name)
                      }}>
                      重命名
                    </button>
                    <button type="button" style={{ ...button(false, true), paddingInline: 4 }} disabled={groupBusy}
                      aria-description="删除" aria-label={`删除 ${groupActions.name}`}
                      onClick={() => {
                        setGroupActionsId(null)
                        groupActionsTrigger.current?.focus({ preventScroll: true })
                        void openDelete(groupActions)
                      }}>
                      删除
                    </button>
                  </div>
                  <GroupPalette value={groupColors[groupActions.groupId] ?? ''} disabled={groupBusy}
                    onChange={value => {
                      if (!saveGroupColor(groupActions.groupId, value)) setError('颜色未能保存在本机。')
                    }} />
                </div>
              )}
            </div>
          )}
        </section>
        <section className="ds-observation-toolbar" aria-label="观察筛选">
          {error === null ? null : <p style={errorText} role="alert">{error}</p>}
          {pendingFocus === null ? null : (
            <button type="button" style={button(false)} disabled={busy} onClick={() => void retryFocus()}>
              用原请求核对观察位置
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
                    <h3 aria-description={selectedGroup?.name}>
                      {selectedGroup && <GroupMark id={selectedGroup.groupId} />}{selectedGroup?.name ?? '全部观察证券'}
                    </h3>
                    <span className="ds-observation-count">{count} 只</span>
                  </div>
                  <div className="ds-observation-sort">
                    <button type="button" className="ds-observation-header-control" aria-label="观察证券排序"
                      aria-haspopup="dialog" aria-expanded={sortOpen} value={sortValue}
                      disabled={view === null || viewBusy} onClick={() => setSortOpen(!sortOpen)}>
                      {sortLabels[sortValue]}
                    </button>
                    {sortOpen && props.active && !viewBusy ? (
                      <ToolbarPopup label="排序方式" onClose={() => setSortOpen(false)}>
                        {Object.entries(sortLabels).map(([value, label]) => (
                          <button key={value} type="button" aria-pressed={value === sortValue}
                            disabled={!quoteSortSupported && /^(close|changePct|performance)/.test(value)}
                            onClick={() => void selectSort(value as ObservationSort)}>{label}</button>
                        ))}
                      </ToolbarPopup>
                    ) : null}
                  </div>
                  <button className="ds-observation-header-control" type="button"
                    disabled={viewBusy || collecting || (view?.filteredTotal ?? 0) === 0}
                    aria-label={collecting ? '正在整理观察范围' : attachHere ? '添加到当前会话' : '添加到会话…'}
                    aria-description={selectedGroup === null
                      ? '把当前观察列表的全部证券固定为研究范围'
                      : `把观察组「${selectedGroup.name}」的成员固定为研究范围`}
                    onClick={() => void collectGroupScope()}>
                    {collecting ? '正在整理…' : attachHere ? '添加到当前会话' : '添加到会话…'}
                  </button>
                  {attachHere && <button className="ds-observation-header-control" type="button"
                    disabled={viewBusy || collecting || !view?.filteredTotal} onClick={() => void collectGroupScope(false, true)}>添加到其他会话…</button>}
                  {startTracking&&<button type="button" className="ds-observation-header-control"
                    disabled={viewBusy||collecting||!view?.filteredTotal} onClick={()=>void collectGroupScope(true)}>发起跟踪</button>}
                </header>
                {added && <span role="status">{added}</span>}
                {!switching && view && renderPager({
                  label: '观察', offset: view.offset, limit: view.limit, total: view.filteredTotal,
                  disabled: loading || busy, onPage: offset => void load({ offset }),
                })}
                <div ref={listRef} data-observation-list>
                  {stocks.length > 0 ? (
                    <ObservationMembers
                      allGroups={view?.state.groupId === null}
                      stocks={stocks}
                      groups={groups}
                      selectedId={shownSecurityId}
                      sort={view?.state.sort ?? 'joined'}
                      quoteSortSupported={quoteSortSupported}
                      disabled={viewBusy}
                      onSort={selectSort}
                      onStock={selectStock}
                      onHover={props.active && !viewBusy && !loading && !detailLoading ? warm : undefined}
                      onGroup={(group, securityId) => {
                        if (view?.state.groupId === group.groupId) selectStock(securityId)
                        else void selectGroup(group).then((switched) => {
                          // 范围没落到目标组（已有切换在途或最终切到别的组）就不写焦点，
                          // 避免把不在当前范围的证券当成已选中。
                          if (switched) selectStock(securityId)
                        })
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

          <div hidden={!showDetail} ref={detailRef} tabIndex={-1} role="region" aria-label="证券详情栏" className="ds-observation-detail">
            <div hidden={!shownDetail}>
              {detail === null ? null : (
                <SecurityDetailCard
                  candidate={detail}
                  availableGroups={view?.groupTotal === groups.length ? groups : undefined}
                  nearby={nearby}
                  listedQuote={stocks.find((stock) => stock.securityId === detail.securityId)}
                  groupId={view?.state.groupId ?? null}
                  busy={detailBusy}
                  onExpand={expandDetail}
                  onCollapse={collapseDetail}
                  // 只有窄栏把列表换成详情时才需要「返回观察列表」：宽栏两栏并存、展开态有「恢复双栏」。
                  onBack={narrow ? () => backToList(detail.securityId) : undefined}
                  onReload={() => void load({ spinner: false })}
                  onFeedback={(message, isError) => {
                    if (isError === true) setError(message)
                    else setError(null)
                  }}
                  deliverFilters={observationDeliveryFilters(
                    view?.state.groupId ?? null,
                    view?.state.sort ?? null,
                  )}
                  onDelivered={() => void load({ spinner: false })}
                />
              )}
            </div>
            {switching || shownDetail !== null ? null : detailLoading ? (
              <section style={card} aria-label="证券详情"><span style={note}>正在读取证券详情…</span></section>
            ) : (
              <section style={{ ...card, borderStyle: 'dashed' }} aria-label="没有观察详情">
                <span style={note}>
                  {narrow || expanded ? '没有可显示的证券详情。' : '从左侧列表选择证券。'}
                </span>
                {narrow || expanded ? (
                  <button type="button" style={button(false)} onClick={() => backToList()}>返回观察列表</button>
                ) : null}
              </section>
            )}
          </div>
        </div>
      </div>

      {groupScope === null ? null : (
        <DeliverToSessionDialog
          scope={groupScope}
          source="observation-list"
          onClose={() => setGroupScope(null)}
          onDelivered={() => void load({ spinner: false })}
        />
      )}

      {deleting === null ? null : (
          <dialog ref={deleteDialog} className="ds-observation-dialog" role="dialog" aria-label="删除观察组"
            onCancel={(event) => { if (busy) event.preventDefault() }} onClose={() => setDeleting(null)}>
            <strong>删除观察组「{deleting.group.name}」？</strong>
            {deleting.preview === null ? (
              deleting.error === null
                ? <span style={note}>正在读取组内成员…</span>
                : <p style={errorText} role="alert">{deleting.error}</p>
            ) : (
              <>
                <span style={note}>
                  组内共 {deleting.preview.memberCount} 只，其中 {deleting.preview.otherGroupCount} 只还属于其他观察组，
                  {deleting.preview.exitAllCount} 只将退出全部观察组；
                  其中 {deleting.preview.observedToDismissed} 只已观察证券会改为暂不关注。
                </span>
                <span style={note}>证券数据、笔记和处理历史都会保留。</span>
              </>
            )}
            <div style={{ ...row, justifyContent: 'flex-end' }}>
              <button type="button" style={button(false)} disabled={busy} onClick={() => setDeleting(null)}>
                取消
              </button>
              <button type="button" style={button(false, true)}
                disabled={busy || deleting.preview === null || deleting.error !== null}
                onClick={() => void removeGroup()}>
                {busy ? '正在删除…' : '删除这个组'}
              </button>
            </div>
          </dialog>
      )}
    </div>
  )
}

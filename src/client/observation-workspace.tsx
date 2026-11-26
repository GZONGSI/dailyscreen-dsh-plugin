/**
 * 观察工作区：组列表、按证券去重的观察股票表与共用个股详情。
 *
 * 组、排序与当前证券保存在 Core；读取不改变位置，只有显式选择、排序、切组或跨工作区
 * 打开才写入。窄面板在列表与详情间往返并恢复列表滚动位置。组关系编辑与候选归类
 * 状态分开：这里只改观察关系，不替用户完成本次归类。
 * @module client/observation-workspace
 */

import * as React from 'react'

import type {
  CandidateDetail,
  ObservationGroup,
  ObservationSort,
  ObservationStock,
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
import { recoverCommand, rejected, type PendingCommand } from './commands.ts'
import { DeliverToSessionButton, DeliverToSessionDialog, observationGroupScope, securitiesScope } from './collaboration.tsx'
import { ApiFailure } from './api.ts'
import { messageOf } from './error.ts'
import { candidateStateLabel, candidateStateTone } from './labels.ts'
import { ObservationDetailCard } from './observation-detail.tsx'
import { observationPreviewInFilter, selectObservationIntent } from './preview.ts'
import { badge, button, card, cardHeader, cardTitle, color, errorText, list, listItem, note, row, stack, table, td, th } from './theme.ts'

const NARROW_WIDTH = 760
const WIDE_WIDTH = 1100
const columns = {
  narrow: 'minmax(0, 1fr)',
  medium: 'minmax(300px, 1fr) minmax(0, 1fr)',
  wide: 'minmax(180px, 220px) minmax(320px, 1.2fr) minmax(0, 1fr)',
} as const

export interface ObservationWorkspaceProps {
  active: boolean
  /** 工作台内跨入口打开目标证券时递增，用于同一页签内重新定位。 */
  refreshToken?: number
  /** Agent 写入或协作操作后递增；只回读业务事实，不移动人工浏览位置。 */
  factsToken?: number
  /** 详情里的「去归类/重新归类」已完成定位，切到候选工作区。 */
  onOpenCandidate: (securityId: string) => void
  /**
   * 进入周期复盘：观察组行带 `groupId`，个股详情带 `securityId`；
   * 由工作台切到监控页并预填对象。缺省时不显示入口。
   */
  onOpenMonitoringReview?: (input: { securityId?: string; groupId?: string }) => void
}

function formatDate(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })
}

function nextSort(current: ObservationSort, column: 'joined' | 'name' | 'code'): ObservationSort {
  if (column === 'joined') return current === 'joined' ? 'joined_asc' : 'joined'
  if (column === 'name') return current === 'name' ? 'name_desc' : 'name'
  return current === 'code' ? 'code_desc' : 'code'
}

function sortDirection(current: ObservationSort, column: 'joined' | 'name' | 'code'): 'asc' | 'desc' | null {
  if (column === 'joined') return current === 'joined' ? 'desc' : current === 'joined_asc' ? 'asc' : null
  if (column === 'name') return current === 'name' ? 'asc' : current === 'name_desc' ? 'desc' : null
  return current === 'code' ? 'asc' : current === 'code_desc' ? 'desc' : null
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
  const [detail, setDetail] = React.useState<CandidateDetail | null>(null)
  /** 临时详情：从观察列表只读打开、尚未写入观察游标的证券。 */
  const [preview, setPreview] = React.useState<CandidateDetail | null>(null)
  const [previewLoading, setPreviewLoading] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [detailLoading, setDetailLoading] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [layout, setLayout] = React.useState<keyof typeof columns>('narrow')
  const narrow = layout === 'narrow'
  const [detailOpen, setDetailOpen] = React.useState(false)
  const [expanded, setExpanded] = React.useState(false)
  const [manageGroups, setManageGroups] = React.useState(false)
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

  const viewRef = React.useRef<ObservationView | null>(null)
  const rootRef = React.useRef<HTMLDivElement | null>(null)
  const listRef = React.useRef<HTMLDivElement | null>(null)
  const listScroll = React.useRef(0)
  const readSeq = React.useRef(0)
  const detailSeq = React.useRef(0)
  const writeRef = React.useRef(false)
  const collectingRef = React.useRef(false)
  const opened = React.useRef(0)
  const previewRef = React.useRef<CandidateDetail | null>(null)
  const previewSeq = React.useRef(0)

  const applyView = React.useCallback((next: ObservationView) => {
    viewRef.current = next
    setView(next)
  }, [])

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
      const next = await api.fetchCandidate(securityId)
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
    showSpinner = true, keepError = false, offset = viewRef.current?.offset ?? 0,
  ): Promise<void> => {
    const token = ++readSeq.current
    if (showSpinner) setLoading(true)
    try {
      let next = await api.fetchObservationView(offset)
      if (next.stocks.length === 0 && offset > 0) {
        next = await api.fetchObservationView(Math.max(0, Math.ceil(next.filteredTotal / next.limit) - 1) * next.limit)
      }
      if (token !== readSeq.current) return
      applyView(next)
      if (!keepError) setError(null)
      await loadDetail(next.state.currentSecurityId)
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
      const next = await api.fetchCandidate(shown.securityId)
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
      if (width > 0) setLayout(width < NARROW_WIDTH ? 'narrow' : width < WIDE_WIDTH ? 'medium' : 'wide')
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  React.useEffect(() => {
    if (!narrow) setDetailOpen(false)
  }, [narrow])

  const writeView = React.useCallback(async (
    input: JsonObject,
    retry = false,
  ): Promise<boolean> => {
    const current = viewRef.current
    if (current === null || writeRef.current || (pendingView !== null && !retry)) return false
    writeRef.current = true
    ++readSeq.current
    ++detailSeq.current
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
      await recoverCommand(operation.name, operation.input, operation.requestId, retry)
      setPendingView(null)
      await load(false, false, 'currentSecurityId' in operation.input ? current.offset : 0)
      return true
    } catch (cause) {
      if (rejected(cause)) {
        setPendingView(null)
        setError(messageOf(cause))
        await load(false, true)
      } else {
        setPendingView(operation)
        setError('没有拿到观察位置的确定结果；可用原请求核对，不会重复移动。')
      }
      return false
    } finally {
      writeRef.current = false
      setBusy(false)
    }
  }, [load, pendingView])

  /** 返回观察列表：恢复布局、滚动位置与行焦点，并收起临时详情。 */
  const backToList = (focusSecurityId?: string): void => {
    clearPreview()
    setDetailOpen(false)
    setExpanded(false)
    requestAnimationFrame(() => {
      if (listRef.current === null) return
      listRef.current.scrollTop = listScroll.current
      if (focusSecurityId === undefined) return
      const selector = `[data-security-id="${CSS.escape(focusSecurityId)}"] button`
      listRef.current.querySelector<HTMLButtonElement>(selector)?.focus({ preventScroll: true })
    })
  }

  /** 只读读取一只证券作为临时详情；失败时提示原因并回到列表。 */
  const openPreview = async (securityId: string): Promise<void> => {
    const token = ++previewSeq.current
    applyPreview(null)
    setPreviewLoading(true)
    setError(null)
    try {
      const next = await api.fetchCandidate(securityId)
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

  /** 显式「定位观察对象」：保存观察游标成功后才收起临时详情。 */
  const locatePreview = async (): Promise<void> => {
    const shown = previewRef.current
    if (shown === null || writeRef.current || pendingView !== null) return
    if (await writeView({ currentSecurityId: shown.securityId })) clearPreview()
  }

  const selectGroup = (group: ObservationGroup | null): void => {
    if (view === null || view.state.groupId === (group?.groupId ?? null)) return
    void writeView({ groupId: group?.groupId ?? null })
  }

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

  const changeSort = (column: 'joined' | 'name' | 'code'): void => {
    if (view === null) return
    void writeView({ sort: nextSort(view.state.sort, column) })
  }

  const saveGroup = async (operation: PendingCommand, retry = false): Promise<void> => {
    if (writeRef.current || (pendingGroup !== null && !retry)) return
    writeRef.current = true
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const result = await recoverCommand(operation.name, operation.input, operation.requestId, retry)
      setPendingGroup(null)
      if (operation.name === 'observation.group.create') setNewName('')
      if (operation.name === 'observation.group.rename') setEditing(null)
      if (operation.name === 'observation.group.delete') setDeleting(null)
      await load(false)
      // 组关系变化后临时详情里的组标签也要刷新（只读，不写游标）。
      await reloadPreview()
      if (typeof result.nextStep === 'string') setNotice(result.nextStep)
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
    const operation = original ?? (current !== null && current.state !== 'pending' && current.state !== 'later'
      ? {
          candidateId: current.candidateId,
          securityId: current.securityId,
          expectedRevision: current.revision,
          requestId: crypto.randomUUID(),
        } : null)
    setBusy(true)
    setError(null)
    try {
      if (operation !== null) {
        let result: JsonObject
        try {
          result = await recoverCommand(
            'candidate.act',
            {
              action: 'reclassify',
              items: [{ candidateId: operation.candidateId, expectedRevision: operation.expectedRevision }],
            },
            operation.requestId,
            original !== null,
          )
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
        const results = result.results as { success?: boolean; error?: { message?: string } }[] | undefined
        if (results?.[0]?.success !== true) {
          setPendingClassify(null)
          setError(results?.[0]?.error?.message ?? '重新归类没有生效')
          await load(false, true)
          return
        }
        setPendingClassify(null)
        setNotice('已重新归类，正在打开候选…')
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
      const securities: ScopeSecurity[] = []
      let offset = 0
      let total = current.filteredTotal
      for (;;) {
        const page = offset === 0 ? current : await api.fetchObservationView(offset)
        if (page.state.groupId !== current.state.groupId) {
          setError('观察视图的当前分组已经变化，请刷新后重新发起交付。')
          return
        }
        total = page.filteredTotal
        for (const stock of page.stocks) {
          securities.push({ securityId: stock.securityId, code: stock.code, name: stock.name })
        }
        if (securities.length > MAX_SCOPE_SECURITIES) {
          setError(`当前观察范围超过 ${MAX_SCOPE_SECURITIES} 只，请切到具体的观察组或缩小范围后再交付。`)
          return
        }
        offset += page.stocks.length
        if (page.stocks.length === 0 || offset >= total) break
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

  const currentId = view?.state.currentSecurityId ?? null
  const viewBusy = busy || pendingView !== null
  const groupBusy = busy || pendingGroup !== null
  const showList = !expanded && (!narrow || !detailOpen)
  const showDetail = expanded || !narrow || detailOpen
  const groups = view?.groups ?? []
  const selectedGroup = groups.find((group) => group.groupId === view?.state.groupId) ?? null
  const stocks = view?.stocks ?? []

  return (
    <div ref={rootRef} className="ds-observation-workspace" role="region" aria-label="观察工作区" style={{ display: props.active ? 'block' : 'none' }}>
      <div style={stack}>
        <section className="ds-observation-toolbar" aria-label="观察筛选">
          <div style={cardHeader}>
            <span style={{ flex: 1 }} />
            {layout === 'medium' ? (
              <>
                <select aria-label="选择观察组" style={{ ...button(false), maxWidth: '100%', background: color.surface }}
                  value={selectedGroup?.groupId ?? ''} disabled={view === null || viewBusy}
                  onChange={(event) => selectGroup(groups.find((group) => group.groupId === event.target.value) ?? null)}>
                  <option value="">全部观察股票</option>
                  {groups.map((group) => <option key={group.groupId} value={group.groupId}>{group.name}（{group.memberCount} 只）</option>)}
                </select>
                <button type="button" style={button(false)} aria-expanded={manageGroups} onClick={() => setManageGroups((open) => !open)}>
                  管理观察组
                </button>
              </>
            ) : null}
            <button type="button" style={button(false)} disabled={loading || busy}
              onClick={() => {
                // 刷新观察事实；临时详情也按同一动作只读刷新，不移动游标。
                void load()
                void reloadPreview()
              }}>
              刷新
            </button>
          </div>
          {error === null ? null : <p style={errorText} role="alert">{error}</p>}
          {notice === null ? null : <span style={note} role="status">{notice}</span>}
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

        <div className="ds-observation-grid" data-observation-layout={layout} style={{ display: 'grid', gridTemplateColumns: expanded ? columns.narrow : columns[layout], gap: 16, alignItems: 'start' }}>
          {showList && (layout !== 'medium' || manageGroups) ? (
              <section style={{ ...card, gridColumn: layout === 'medium' ? '1 / -1' : undefined }} aria-label="观察组列表">
                <div style={cardHeader}>
                  <span style={cardTitle}>观察组</span>
                  <span style={badge('idle')}>{view?.groups.length ?? 0} 个</span>
                </div>
                <ul style={{ ...list, maxHeight: '44vh', overflow: 'auto' }}>
                  <li>
                    <button type="button" aria-current={view?.state.groupId === null} style={listItem(view?.state.groupId === null)}
                      disabled={viewBusy}
                      onClick={() => selectGroup(null)}>
                      <span style={{ flex: 1 }}>全部观察股票</span>
                      <span style={note}>{view?.total ?? 0} 只</span>
                    </button>
                  </li>
                  {groups.map((group) => (
                    <li key={group.groupId}>
                      {editing?.groupId === group.groupId ? (
                        <form style={row} onSubmit={(event) => {
                          event.preventDefault()
                          void renameGroup()
                        }}>
                          <input
                            aria-label={`重命名观察组 ${group.name}`}
                            value={editName}
                            maxLength={MAX_GROUP_NAME}
                            disabled={groupBusy}
                            onChange={(event) => setEditName(event.target.value)}
                            style={{ flex: 1, minWidth: 0, padding: '4px 6px', borderRadius: 6, border: `1px solid ${color.borderStrong}`, background: 'transparent', color: 'inherit' }}
                          />
                          <button type="submit" style={button(false)} disabled={groupBusy || !editName.trim()}>
                            保存组名
                          </button>
                          <button type="button" style={button(false)} disabled={busy} onClick={() => setEditing(null)}>
                            取消
                          </button>
                        </form>
                      ) : (
                        <div style={row}>
                          <button type="button" style={{ ...listItem(view?.state.groupId === group.groupId), minWidth: 0 }}
                            aria-current={view?.state.groupId === group.groupId}
                            disabled={viewBusy}
                            onClick={() => selectGroup(group)}>
                            <span style={{ flex: 1, overflowWrap: 'anywhere' }}>{group.name}{group.isDefault ? '（默认）' : ''}</span>
                            <span style={{ ...note, whiteSpace: 'nowrap' }}>{group.memberCount} 只</span>
                          </button>
                          <button type="button" style={button(false)} disabled={groupBusy}
                            aria-label={`重命名 ${group.name}`}
                            onClick={() => {
                              setEditing(group)
                              setEditName(group.name)
                            }}>
                            重命名
                          </button>
                          {props.onOpenMonitoringReview === undefined ? null : (
                            <button type="button" style={button(false)} disabled={groupBusy}
                              aria-label={`按观察组 ${group.name} 进入周期复盘`}
                              title={`预填观察组「${group.name}」进入周期复盘`}
                              onClick={() => props.onOpenMonitoringReview?.({ groupId: group.groupId })}>
                              周期复盘
                            </button>
                          )}
                          <button type="button" style={button(false, true)} disabled={groupBusy}
                            aria-label={`删除 ${group.name}`}
                            onClick={() => setDeleting(group)}>
                            删除
                          </button>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
                {view !== null && view.groups.length === 0 ? (
                  <span style={note}>还没有观察组，先新建一个，再在候选归类里加入观察。</span>
                ) : null}
                <form style={row} onSubmit={(event) => {
                  event.preventDefault()
                  void createGroup()
                }}>
                  <input
                    aria-label="新观察组名称"
                    placeholder="新观察组名称"
                    value={newName}
                    maxLength={MAX_GROUP_NAME}
                    disabled={groupBusy}
                    onChange={(event) => setNewName(event.target.value)}
                    style={{ flex: 1, minWidth: 0, padding: '4px 6px', borderRadius: 6, border: `1px solid ${color.borderStrong}`, background: 'transparent', color: 'inherit' }}
                  />
                  <button type="submit" style={button(false)} disabled={groupBusy || !newName.trim()}>
                    新建观察组
                  </button>
                </form>
              </section>
          ) : null}

          {showList ? (
              <section className="ds-observation-stock-card" style={card} aria-label="观察股票">
                <div style={cardHeader}>
                  <span style={cardTitle}>{selectedGroup === null ? '全部观察股票' : selectedGroup.name}</span>
                  <span style={badge('idle')}>{view?.filteredTotal ?? 0} 只</span>
                  {narrow && currentId !== null ? (
                    <button type="button" style={button(false)} disabled={busy}
                      onClick={() => {
                        // 显式打开当前对象：收起临时详情，展示 Core 保存的当前位置。
                        clearPreview()
                        revealDetail()
                      }}>
                      打开当前观察证券
                    </button>
                  ) : null}
                  <button type="button" style={button(false)}
                    disabled={viewBusy || collecting || (view?.filteredTotal ?? 0) === 0}
                    title={selectedGroup === null
                      ? '把当前观察列表的全部股票固定为交付范围'
                      : `把观察组「${selectedGroup.name}」的成员固定为交付范围`}
                    onClick={() => void collectGroupScope()}>
                    {collecting ? '正在整理观察范围…' : '把当前观察范围交给会话'}
                  </button>
                </div>
                {view !== null && view.filteredTotal > view.limit ? (
                  <div style={row}>
                    <button type="button" style={button(false)} disabled={loading || busy || view.offset === 0}
                      onClick={() => void load(true, false, Math.max(0, view.offset - view.limit))}>观察上一页</button>
                    <span style={note}>{view.offset + 1}–{view.offset + stocks.length} / {view.filteredTotal}</span>
                    <button type="button" style={button(false)} disabled={loading || busy || view.offset + stocks.length >= view.filteredTotal}
                      onClick={() => void load(true, false, view.offset + view.limit)}>观察下一页</button>
                  </div>
                ) : null}
                <div ref={listRef} data-observation-list style={{ overflow: 'auto', maxHeight: '52vh' }}>
                  <table className="ds-observation-table" aria-label="观察股票列表" style={{ ...table, overflowWrap: 'anywhere' }}>
                    <thead>
                      <tr>
                        <th style={th}>
                          <button type="button" style={{ ...button(false), padding: 0, border: 'none' }} disabled={viewBusy}
                            onClick={() => changeSort('name')}>
                            名称{sortDirection(view?.state.sort ?? 'joined', 'name') === null ? '' : sortDirection(view?.state.sort ?? 'joined', 'name') === 'asc' ? ' ↑' : ' ↓'}
                          </button>
                          <span aria-hidden="true"> / </span>
                          <button type="button" style={{ ...button(false), padding: 0, border: 'none' }} disabled={viewBusy}
                            aria-label="按代码排序"
                            onClick={() => changeSort('code')}>
                            代码{sortDirection(view?.state.sort ?? 'joined', 'code') === 'asc' ? ' ↑' : sortDirection(view?.state.sort ?? 'joined', 'code') === 'desc' ? ' ↓' : ''}
                          </button>
                        </th>
                        <th style={th}>状态</th>
                        <th style={th}>所属组</th>
                        <th style={th}>
                          <button type="button" style={{ ...button(false), padding: 0, border: 'none' }} disabled={viewBusy}
                            onClick={() => changeSort('joined')}>
                            加入日期{sortDirection(view?.state.sort ?? 'joined', 'joined') === 'asc' ? ' ↑' : sortDirection(view?.state.sort ?? 'joined', 'joined') === 'desc' ? ' ↓' : ''}
                          </button>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {stocks.map((stock: ObservationStock) => (
                        <tr
                          key={stock.securityId}
                          data-security-id={stock.securityId}
                          aria-selected={stock.securityId === currentId}
                          onClick={() => selectStock(stock.securityId)}
                          style={{ cursor: 'pointer', background: stock.securityId === currentId ? color.surface2 : undefined }}
                        >
                          <td style={td}>
                            <button type="button" disabled={viewBusy}
                              style={{ ...button(false), padding: 0, border: 'none', textAlign: 'left' }}
                              onClick={(event) => {
                                event.stopPropagation()
                                selectStock(stock.securityId)
                              }}>
                              <span style={{ display: 'block' }}>{stock.name}</span>
                              <span style={{ display: 'block', fontSize: 11, color: color.muted }}>{stock.code}</span>
                            </button>
                          </td>
                          <td style={td}>
                            <span style={{ ...badge(candidateStateTone(stock.state)), whiteSpace: 'normal' }}>
                              {candidateStateLabel(stock.state, stock.viewedAt)}
                            </span>
                          </td>
                          <td style={td}>
                            <span style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                              {stock.groupIds.map((groupId) => {
                                const group = groups.find((entry) => entry.groupId === groupId)
                                // 组内星标是关系上的业务事实：只做展示，不改变浏览位置。
                                const star = stock.groupStars?.find((entry) => entry.groupId === groupId)
                                const starred = star?.starred === true
                                return (
                                  <span
                                    key={groupId}
                                    title={starred ? `已加星${star?.reason == null ? '' : `：${star.reason}`}` : undefined}
                                    style={{ ...badge(starred ? 'ok' : 'idle'), whiteSpace: 'normal' }}
                                  >
                                    {starred ? '★ ' : ''}{group?.name ?? groupId}
                                  </span>
                                )
                              })}
                            </span>
                          </td>
                          <td style={{ ...td, whiteSpace: 'nowrap' }}>{formatDate(stock.joinedAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {stocks.length === 0 ? (
                    <p style={{ ...note, padding: 12, margin: 0, textAlign: 'center' }}>
                      {selectedGroup === null
                        ? '还没有观察股票；在候选归类里加入观察后就会出现在这里。'
                        : '这个组还没有股票；切到「全部观察股票」或在候选归类里加入本组。'}
                    </p>
                  ) : null}
                </div>
              </section>
          ) : null}

          {showDetail ? (
            previewLoading && preview === null ? (
              <section style={card} aria-label="正在读取临时详情"><span style={note}>正在读取个股详情…</span></section>
            ) : preview !== null ? (
              <ObservationDetailCard
                key={`preview:${preview.securityId}`}
                candidate={preview}
                busy={busy || pendingView !== null}
                classifyBlocked={pendingClassify !== null || pendingOpen !== null}
                inFilter={observationPreviewInFilter(view?.state.groupId ?? null, preview.groupIds)}
                preview
                onBack={() => backToList(preview.securityId)}
                onReload={async () => {
                  await load(false)
                  await reloadPreview()
                }}
                onFeedback={(message, isError) => {
                  if (isError === true) setError(message)
                  else {
                    setError(null)
                    setNotice(message)
                  }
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
                  {stocks.length === 0 ? '当前视图还没有股票。' : '从观察列表选择一只股票查看详情。'}
                </span>
                {narrow || expanded ? (
                  <button type="button" style={button(false)} onClick={() => backToList()}>返回观察列表</button>
                ) : null}
              </section>
            ) : (
              <ObservationDetailCard
                key={detail.securityId}
                candidate={detail}
                busy={busy}
                classifyBlocked={pendingClassify !== null || pendingOpen !== null}
                inFilter={view?.inFilter ?? true}
                onBack={narrow || expanded ? () => backToList() : undefined}
                onExpand={narrow || expanded ? undefined : () => {
                  listScroll.current = listRef.current?.scrollTop ?? 0
                  setExpanded(true)
                }}
                onReload={() => load(false)}
                onFeedback={(message, isError) => {
                  if (isError === true) setError(message)
                  else {
                    setError(null)
                    setNotice(message)
                  }
                }}
                onClassify={() => void classify()}
                deliverFilters={observationDeliveryFilters(
                  view?.state.groupId ?? null,
                  view?.state.sort ?? null,
                )}
                onDelivered={() => load(false)}
                onOpenMonitoringReview={props.onOpenMonitoringReview}
              />
            )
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
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 45, padding: 16 }}>
          <section role="dialog" aria-modal="true" aria-label="删除观察组" style={{ width: 'min(420px, 100%)', background: color.surface, color: color.text, border: `1px solid ${color.borderStrong}`, borderRadius: 10, padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <strong>删除观察组「{deleting.name}」？</strong>
            <span style={note}>只删除这个组的关系；股票在其他组的归属、来源、处理记录与笔记都保留。</span>
            <div style={{ ...row, justifyContent: 'flex-end' }}>
              <button type="button" style={button(false)} disabled={busy} onClick={() => setDeleting(null)}>
                取消
              </button>
              <button type="button" style={button(false, true)} disabled={busy} onClick={() => void removeGroup()}>
                删除这个组
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  )
}


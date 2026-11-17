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
  type CandidateFilters,
  type CandidateQueueResponse,
  type CandidateScope,
  type CandidateSelectionKind,
  type CandidateSort,
  type CandidateSortColumn,
  type CandidateState,
} from '../contracts/api.ts'
import type { JsonObject } from '../contracts/protocol.ts'
import * as api from './api.ts'
import { ApiFailure } from './api.ts'
import { CandidateBatchBar, CandidateBatchDialog, CandidateBatchResults } from './candidate-batch.tsx'
import { CandidateDetailCard } from './candidate-detail.tsx'
import { CandidateList } from './candidate-list.tsx'
import { messageOf } from './error.ts'
import { candidateActionLabel, candidateScopeLabel } from './labels.ts'
import { badge, button, card, cardHeader, cardTitle, color, errorText, note, row, stack, tab } from './theme.ts'

const RESULT_OPTIONS: { value: CandidateState; label: string }[] = [
  { value: 'dismissed', label: '暂不关注' },
  { value: 'cleared', label: '已清理' },
]

const NARROW_WIDTH = 760

export interface CandidateWorkspaceProps {
  active: boolean
  onGoImport: () => void
}

interface Invoked {
  requestId: string
  status: string
  result: JsonObject
}

async function invoke(name: string, input: Record<string, unknown>, requestId?: string): Promise<Invoked> {
  const id = requestId ?? crypto.randomUUID()
  const response = await api.execute(id, { name, input: input as JsonObject })
  return { requestId: response.requestId, status: response.status, result: response.result }
}

interface PendingNavigation {
  direction: 'previous' | 'next'
  cursor: number
  revision: number
  afterSave: boolean
}

interface PendingAction {
  requestId: string
  action: CandidateAction
  items: CandidateActionItem[]
  batch: boolean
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
  const [navError, setNavError] = React.useState<string | null>(null)
  const [pendingNav, setPendingNav] = React.useState<PendingNavigation | null>(null)
  const [pendingAction, setPendingAction] = React.useState<PendingAction | null>(null)
  const [selection, setSelection] = React.useState<ReadonlySet<string>>(() => new Set())
  const [anchor, setAnchor] = React.useState<string | null>(null)
  const [batchAction, setBatchAction] = React.useState<CandidateAction | null>(null)
  const [batchResult, setBatchResult] = React.useState<CandidateActionOutcome | null>(null)
  const [cleanupConfirm, setCleanupConfirm] = React.useState(false)
  const [search, setSearch] = React.useState('')
  const [narrow, setNarrow] = React.useState(false)
  const [detailOpen, setDetailOpen] = React.useState(false)

  const queueRef = React.useRef<CandidateQueueResponse | null>(null)
  const selectSeq = React.useRef(0)
  const settleRef = React.useRef(false)
  const rootRef = React.useRef<HTMLDivElement | null>(null)
  const listRef = React.useRef<HTMLDivElement | null>(null)
  const listScroll = React.useRef(0)

  const applyQueue = React.useCallback((next: CandidateQueueResponse) => {
    queueRef.current = next
    setQueue(next)
    setSearch(next.search)
    setSelection((current) => {
      if (current.size === 0) return current
      const present = new Set(next.items.map((row) => row.candidateId))
      const kept = [...current].filter((id) => present.has(id))
      return kept.length === current.size ? current : new Set(kept)
    })
  }, [])

  const load = React.useCallback(
    async (showSpinner = true, keepError = false) => {
      if (showSpinner) setLoading(true)
      try {
        const next = await api.fetchQueue()
        applyQueue(next)
        if (!keepError) setError(null)
        if (!next.current && !next.ended && next.items.length > 0 && !settleRef.current) {
          const first = next.items[0]
          if (first === undefined) return
          settleRef.current = true
          const token = ++selectSeq.current
          const opened = await invoke('candidate.view', { candidateId: first.candidateId })
          if (token === selectSeq.current) applyQueue(api.readCandidateQueue(opened.result))
        }
      } catch (cause) {
        setError(messageOf(cause))
      } finally {
        if (showSpinner) setLoading(false)
      }
    },
    [applyQueue],
  )

  React.useEffect(() => {
    if (!props.active) return
    void load()
  }, [props.active, load])

  React.useEffect(() => {
    const element = rootRef.current
    if (element === null) return undefined
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0
      setNarrow(width < NARROW_WIDTH)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  React.useEffect(() => {
    if (!narrow) setDetailOpen(false)
  }, [narrow])

  const selectCandidate = React.useCallback(
    async (candidateId: string) => {
      const token = ++selectSeq.current
      setNavError(null)
      setPendingNav(null)
      try {
        const opened = await invoke('candidate.view', { candidateId })
        if (token !== selectSeq.current) return
        applyQueue(api.readCandidateQueue(opened.result))
      } catch (cause) {
        if (token === selectSeq.current) setError(messageOf(cause))
      }
    },
    [applyQueue],
  )

  const navigateWith = React.useCallback(
    async (direction: 'previous' | 'next', cursor: number, revision: number, afterSave: boolean) => {
      setNavBusy(true)
      setNavError(null)
      try {
        const outcome = await invoke('candidate.navigate', {
          direction,
          expectedCursor: cursor,
          expectedRevision: revision,
        })
        setPendingNav(null)
        applyQueue(api.readCandidateQueue(outcome.result))
      } catch {
        setPendingNav({ direction, cursor, revision, afterSave })
        setNavError(afterSave ? '已保存，切换失败。归类结果已保留。' : '切换失败，请重试。')
      } finally {
        setNavBusy(false)
      }
    },
    [applyQueue],
  )

  const navigate = React.useCallback(
    (direction: 'previous' | 'next') => {
      const current = queueRef.current
      if (current === null) return
      void navigateWith(direction, current.cursor, current.navigationRevision, false)
    },
    [navigateWith],
  )

  const retryNavigation = React.useCallback(() => {
    if (pendingNav === null) return
    void navigateWith(pendingNav.direction, pendingNav.cursor, pendingNav.revision, pendingNav.afterSave)
  }, [navigateWith, pendingNav])

  const performAction = React.useCallback(
    async (
      action: CandidateAction,
      items: CandidateActionItem[],
      batch: boolean,
      requestId: string,
    ) => {
      setBusy(true)
      setError(null)
      setNotice(null)
      try {
        const outcome = await invoke('candidate.act', { action, items }, requestId)
        const result = api.readCandidateAction(outcome.result)
        setPendingAction(null)
        if (batch) {
          setBatchResult(result)
          await load(false)
          const failed = new Set(
            result.results.filter((entry) => !entry.success).map((entry) => entry.candidateId),
          )
          const present = new Set((queueRef.current?.items ?? []).map((row) => row.candidateId))
          setSelection(new Set([...failed].filter((id) => present.has(id))))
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
        setNotice(`${entry.name}：${candidateActionLabel(action)}已保存（回执 ${result.requestId}）`)
        if (action === 'reclassify') {
          await load(false)
          return
        }
        const current = queueRef.current
        if (current !== null) {
          await navigateWith('next', current.cursor, current.navigationRevision, true)
        }
      } catch (cause) {
        if (cause instanceof ApiFailure && cause.status === 0) {
          setPendingAction({ requestId, action, items, batch })
          setError('没有拿到确定结果；可用原 requestId 重试，不会重复写入。')
        } else {
          setError(messageOf(cause))
          await load(false, true)
        }
      } finally {
        setBusy(false)
      }
    },
    [load, navigateWith],
  )

  const runSingleAction = React.useCallback(
    (action: CandidateAction) => {
      const current = queueRef.current?.current
      if (current === null || current === undefined) return
      void performAction(action, [{ candidateId: current.candidateId, expectedRevision: current.revision }], false, crypto.randomUUID())
    },
    [performAction],
  )

  const retryAction = React.useCallback(() => {
    if (pendingAction === null) return
    void performAction(pendingAction.action, pendingAction.items, pendingAction.batch, pendingAction.requestId)
  }, [pendingAction, performAction])

  const applyView = React.useCallback(
    async (changes: { filters?: CandidateFilters; search?: string; result?: CandidateState | null; sort?: CandidateSort }) => {
      setBusy(true)
      setError(null)
      try {
        const outcome = await invoke('candidate.filter', changes)
        applyQueue(api.readCandidateQueue(outcome.result))
        settleRef.current = false
        setPendingNav(null)
        setNavError(null)
        setSelection(new Set())
        setAnchor(null)
        setBatchResult(null)
      } catch (cause) {
        setError(messageOf(cause))
      } finally {
        setBusy(false)
      }
    },
    [applyQueue],
  )

  const restart = React.useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const outcome = await invoke('candidate.restart', {})
      applyQueue(api.readCandidateQueue(outcome.result))
      setPendingNav(null)
      setNavError(null)
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(false)
    }
  }, [applyQueue])

  const confirmCleanup = React.useCallback(async () => {
    const current = queueRef.current
    setCleanupConfirm(false)
    setBusy(true)
    setError(null)
    try {
      const outcome = await invoke('candidate.cleanup', { importDate: current?.filters.importDate ?? null })
      const result = api.readCandidateCleanup(outcome.result)
      setNotice(`${result.nextStep}（回执 ${result.requestId}）`)
      await load(false)
      setSelection(new Set())
      setBatchResult(null)
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(false)
    }
  }, [load])

  const toggleSelected = React.useCallback(
    (candidateId: string, shift: boolean) => {
      const current = queueRef.current
      if (current === null) return
      if (shift && anchor !== null) {
        const ids = current.items.map((row) => row.candidateId)
        const from = ids.indexOf(anchor)
        const to = ids.indexOf(candidateId)
        if (from >= 0 && to >= 0) {
          const [low, high] = from <= to ? [from, to] : [to, from]
          setSelection((previous) => {
            const next = new Set(previous)
            for (const id of ids.slice(low, high + 1)) next.add(id)
            return next
          })
          setAnchor(candidateId)
          return
        }
      }
      setSelection((previous) => {
        const next = new Set(previous)
        if (next.has(candidateId)) next.delete(candidateId)
        else next.add(candidateId)
        return next
      })
      setAnchor(candidateId)
    },
    [anchor],
  )

  const toggleAll = React.useCallback(() => {
    const current = queueRef.current
    if (current === null) return
    const all = current.items.every((row) => selection.has(row.candidateId))
    if (all) {
      setSelection(new Set())
      setAnchor(null)
      return
    }
    const capped = current.items.slice(0, MAX_CANDIDATE_ACTION_ITEMS)
    setSelection(new Set(capped.map((row) => row.candidateId)))
    setAnchor(null)
    if (current.items.length > MAX_CANDIDATE_ACTION_ITEMS) {
      setNotice(
        `当前筛选有 ${current.items.length} 只，一次最多处理 ${MAX_CANDIDATE_ACTION_ITEMS} 只；已选择前 ${MAX_CANDIDATE_ACTION_ITEMS} 只。`,
      )
    }
  }, [selection])

  const confirmBatch = React.useCallback(() => {
    const current = queueRef.current
    if (current === null || batchAction === null) return
    const items = current.items
      .filter((row) => selection.has(row.candidateId))
      .map((row) => ({ candidateId: row.candidateId, expectedRevision: row.revision }))
    if (items.length === 0) return
    if (items.length > MAX_CANDIDATE_ACTION_ITEMS) {
      setError(`一次最多处理 ${MAX_CANDIDATE_ACTION_ITEMS} 只，请减少选择后重试。`)
      return
    }
    setBatchAction(null)
    void performAction(batchAction, items, true, crypto.randomUUID())
  }, [batchAction, performAction, selection])

  const retryFailed = React.useCallback(() => {
    const current = queueRef.current
    if (current === null || batchResult === null) return
    const failed = new Set(
      batchResult.results.filter((entry) => !entry.success).map((entry) => entry.candidateId),
    )
    const items = current.items
      .filter((row) => failed.has(row.candidateId))
      .map((row) => ({ candidateId: row.candidateId, expectedRevision: row.revision }))
    if (items.length === 0) return
    void performAction(batchResult.action, items, true, crypto.randomUUID())
  }, [batchResult, performAction])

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

  const openDetail = (candidateId: string): void => {
    if (narrow) {
      listScroll.current = listRef.current?.scrollTop ?? 0
      setDetailOpen(true)
    }
    void selectCandidate(candidateId)
  }

  const backToList = (): void => {
    setDetailOpen(false)
    requestAnimationFrame(() => {
      if (listRef.current !== null) listRef.current.scrollTop = listScroll.current
    })
  }

  const current = queue?.current ?? null
  const currentId = current?.candidateId ?? null
  const pendingIndex = current === null ? -1 : (queue?.pending.findIndex((row) => row.candidateId === current.candidateId) ?? -1)
  const selectedRows = (queue?.items ?? []).filter((row) => selection.has(row.candidateId))
  const canPrevious = (queue?.cursor ?? -1) > 0
  const showList = !narrow || !detailOpen
  const showDetail = !narrow || detailOpen
  const filters = queue?.filters ?? { importDate: null, selectionKinds: ['first', 'repeat'], scopes: ['unprocessed', 'processed'] }

  return (
    <div ref={rootRef} style={{ display: props.active ? 'block' : 'none' }}>
      <div style={stack}>
        <section style={card} aria-label="候选筛选">
          <div style={cardHeader}>
            <span style={cardTitle}>候选归类</span>
            <span style={badge((queue?.counts.unprocessed ?? 0) > 0 ? 'warn' : 'idle')}>
              待归类 {queue?.counts.unprocessed ?? 0} 只
            </span>
            <span style={note}>本轮浏览 {queue?.round.viewed ?? 0} 只 · 已处理 {queue?.round.processed ?? 0} 只</span>
            <span style={{ flex: 1 }} />
            <button type="button" style={button(false)} disabled={loading || busy} onClick={() => void load()}>
              刷新
            </button>
            <button type="button" style={button(false)} onClick={props.onGoImport}>
              去导入
            </button>
          </div>

          <div style={row}>
            <button type="button" style={tab(scope === 'unprocessed')} disabled={busy} onClick={() => changeScope('unprocessed')}>
              {candidateScopeLabel('unprocessed')}（{queue?.counts.unprocessed ?? 0}）
            </button>
            <button type="button" style={tab(scope === 'processed')} disabled={busy} onClick={() => changeScope('processed')}>
              {candidateScopeLabel('processed')}（{queue?.counts.processed ?? 0}）
            </button>
            <button type="button" style={tab(scope === 'all')} disabled={busy} onClick={() => changeScope('all')}>
              {candidateScopeLabel('all')}
            </button>
            <span style={{ flex: 1 }} />
            <button type="button" style={button(false)} disabled={busy || loading} onClick={() => setCleanupConfirm(true)}>
              清理待归类池
            </button>
          </div>

          <div style={row}>
            <label style={note}>
              导入日{' '}
              <select style={inputStyle} value={filters.importDate ?? ''} disabled={busy} onChange={(event) => changeDate(event.target.value)}>
                <option value="">全部日期</option>
                {(queue?.dates ?? []).map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <label style={note}>
              <input
                type="checkbox"
                checked={filters.selectionKinds.includes('first')}
                disabled={busy}
                onChange={() => toggleKind('first')}
              />{' '}
              首次入选
            </label>
            <label style={note}>
              <input
                type="checkbox"
                checked={filters.selectionKinds.includes('repeat')}
                disabled={busy}
                onChange={() => toggleKind('repeat')}
              />{' '}
              再次入选
            </label>
            {scope === 'processed' || scope === 'all' ? (
              <label style={note}>
                处理结果{' '}
                <select style={inputStyle} value={queue?.result ?? ''} disabled={busy} onChange={(event) => changeResult(event.target.value)}>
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
            <span style={{ flex: 1 }} />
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
              <button type="submit" style={button(false)} disabled={busy}>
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
              <span style={note}>动作结果未知（requestId {pendingAction.requestId}）。</span>
              <button type="button" style={button(false)} disabled={busy} onClick={retryAction}>
                用原 requestId 重试
              </button>
            </div>
          )}
          {navError === null ? null : (
            <div style={row}>
              <span style={{ ...note, color: color.error }} role="alert">{navError}</span>
              <button type="button" style={button(false)} disabled={navBusy} onClick={retryNavigation}>
                重试切换
              </button>
            </div>
          )}
          {loading ? <span style={note}>正在读取候选队列…</span> : null}
        </section>

        {selection.size > 0 ? (
          <CandidateBatchBar
            count={selection.size}
            busy={busy}
            onOpen={(action) => {
              setBatchResult(null)
              setBatchAction(action)
            }}
            onClear={() => {
              setSelection(new Set())
              setAnchor(null)
            }}
          />
        ) : null}

        {batchResult === null ? null : (
          <CandidateBatchResults outcome={batchResult} busy={busy} onRetry={retryFailed} onClose={() => setBatchResult(null)} />
        )}

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: narrow ? '1fr' : 'minmax(320px, 460px) minmax(0, 1fr)',
            gap: 12,
            alignItems: 'start',
          }}
        >
          {showList ? (
            <div style={stack}>
              <CandidateList
                rows={queue?.items ?? []}
                currentId={currentId}
                selection={selection}
                sort={queue?.sort ?? { column: 'queue', direction: 'asc' }}
                loading={loading}
                scrollRef={listRef}
                onSelect={openDetail}
                onToggle={toggleSelected}
                onToggleAll={toggleAll}
                onSort={changeSort}
              />
              <span style={note}>
                共 {queue?.total ?? 0} 只；勾选后可用同一动作批量处理，Shift 连选，表头可排序。
              </span>
            </div>
          ) : null}

          {showDetail ? (
            queue?.ended ? (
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
                  {narrow ? (
                    <button type="button" style={button(false)} onClick={backToList}>
                      返回列表
                    </button>
                  ) : null}
                  <button type="button" style={button(false)} disabled={!canPrevious || navBusy} onClick={() => navigate('previous')}>
                    上一个
                  </button>
                  <button type="button" style={button(false)} disabled={!queue.hasNext || navBusy} onClick={() => navigate('next')}>
                    下一个
                  </button>
                  <button type="button" style={button(true)} disabled={busy} onClick={() => void restart()}>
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
                    : '从左侧选择一只股票开始归类。'}
                </span>
                {narrow ? (
                  <button type="button" style={button(false)} onClick={backToList}>
                    返回列表
                  </button>
                ) : null}
              </section>
            ) : (
              <CandidateDetailCard
                candidate={current}
                position={pendingIndex >= 0 ? pendingIndex + 1 : null}
                queueSize={queue?.pending.length ?? 0}
                inFilter={queue?.inFilter ?? true}
                busy={busy}
                navigationBusy={navBusy}
                hasPrevious={canPrevious}
                hasNext={queue?.hasNext ?? false}
                onAction={runSingleAction}
                onPrevious={() => navigate('previous')}
                onNext={() => navigate('next')}
                onBack={narrow ? backToList : undefined}
              />
            )
          ) : null}
        </div>

        <span style={note}>
          归类动作与浏览分开提交：保存后自动沿本轮路径前进，切换失败可单独重试；已提交的决定不会因回看被改写。
        </span>
      </div>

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

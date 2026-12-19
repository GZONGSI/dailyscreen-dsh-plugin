/**
 * 导入工作区：统一录入来源，查看本次提交或历史批次。
 *
 * 文件、粘贴文本、链接和问财交接进入同一个待提交列表，可以混合提交、逐批查看结果。
 * 批次停在待选择/待确认时，在**原批次内**选工作表、
 * 选代码列或补录链接代码，沿用原来源与导入日。提交后停在结果页（不强制跳走），
 * 由用户点「开始归类」进入候选队列；传输失败时保留这次提交的 requestId 与来源，
 * 提供「核对本次提交」。
 * @module client/import-workspace
 */

import * as React from 'react'
import { BannerContext } from './feedback-banner.tsx'
import { formatTime, readFailure } from './time.ts'

import {
  MAX_CODE_LINES,
  MAX_SOURCES,
  type ImportBatchDetail,
  type ImportBatchSummary,
  type ImportRequest,
  type ImportResult,
  type ImportStockRow,
  type PendingHandoff,
  type SourceKind,
  type StatusPayload,
} from '../contracts/api.ts'
import * as api from './api.ts'
import { recoverCommand } from './commands.ts'
import { messageOf } from './error.ts'
import { effectLabel, kindLabel, outcomeLabel, statusStyle } from './labels.ts'
import { useRefreshSignal } from './refresh-signal.ts'
import {
  badge,
  button,
  card,
  cardHeader,
  cardTitle,
  color,
  errorText,
  list,
  listItem,
  mono,
  note,
  row,
  stack,
  table,
  td,
  textButton,
  th,
} from './theme.ts'

/** 逐股明细一页的行数；与 Python 侧的默认值一致，改动要同步 Core。 */
const STOCK_PAGE = 100

const BATCH_PAGE = 20

/** 原件不可用的错误码：这些批次没有原件，不能显示「原件已保存」。 */
const ARCHIVE_PROBLEMS = new Set(['source-missing', 'source-corrupt', 'source-unreadable'])

/** 粘贴本文与链接来源的固定显示名（受理身份的一部分，改名等于换了来源）。 */
const TEXT_SOURCE_NAME = '粘贴文本'
const LINK_SOURCE_NAME = '问财链接'

interface PendingSource {
  id: string
  name: string
  kind: SourceKind
  stagingId: string
  size?: number
  codeCount?: number
  receivedAt?: string
  displayName?: string
}

/** 已经发出去的一次提交（结果未知时锁住，重试只按这份快照续跑）。 */
interface RetryState {
  requestId: string
  sources: { kind: SourceKind; name: string; stagingId: string }[]
}

interface ResolveChoice {
  sheet?: string
  columnIndex?: number
  codes?: string
}

/** 结果未知的确认动作：沿用同一个 requestId 重发。 */
interface PendingAction {
  requestId: string
  batchId: string
  mode: 'resolve' | 'retry'
  choice: ResolveChoice
}

interface BatchActionFeedback {
  notice?: string
  error?: string
  pending?: PendingAction
}

export interface ImportWorkspaceProps {
  highlightedHandoff?: string | null
  status: StatusPayload | null
  active: boolean
  /** 顶栏「刷新」的一次性回读信号：变化且本页可见时重读已加载的批次与明细。 */
  refreshSignal?: number
  onReloadStatus: () => Promise<void>
  onStartClassification: () => void
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function countsLine(counts: ImportBatchSummary['counts']): string {
  const parts = [
    `解析 ${counts.parsed}`,
    `识别 ${counts.recognized}`,
    `新增 ${counts.new}`,
    `合并 ${counts.merged}`,
    `重新归类 ${counts.reopened}`,
    `跳过 ${counts.skipped}`,
  ]
  return parts.join(' · ')
}

/** 把实际读法写成一句话：编码、分隔符、工作表与代码列。 */
function readAsLine(readAs: Record<string, string>): string {
  const parts: string[] = []
  if (readAs.encoding) parts.push(readAs.encoding.toUpperCase())
  if (readAs.delimiter) parts.push(`分隔符「${readAs.delimiter === '\t' ? '制表符' : readAs.delimiter}」`)
  if (readAs.delimiter === 'whitespace') parts.push('空白分隔')
  if (readAs.sheet) parts.push(`工作表「${readAs.sheet}」`)
  if (readAs.code_column) parts.push(`代码列「${readAs.code_column}」`)
  if (readAs.has_header === 'true') parts.push('有表头')
  if (readAs.input_mode === 'pure_codes') parts.push('每行一个代码')
  if (readAs.supplemented === 'true') parts.push('补录代码')
  return parts.length === 0 ? '没有解析记录（来源未读出）' : parts.join(' · ')
}

/** 文件扩展名 → 来源类型；不认识的返回 null（面板先挡掉，Core 仍会给出批次结果）。 */
function kindOfFile(name: string): SourceKind | null {
  if (/\.(csv|tsv)$/i.test(name)) return 'csv'
  if (/\.(xlsx|xlsm)$/i.test(name)) return 'xlsx'
  if (/\.txt$/i.test(name)) return 'text'
  return null
}

/** 每行独立链接各成一份来源；保留其余文本块的列与原始内容。 */
function splitSourceInput(input: string): Array<{ kind: 'text' | 'link'; body: string }> {
  const sources: Array<{ kind: 'text' | 'link'; body: string }> = []
  let start = 0
  for (const line of input.matchAll(/^[^\r\n]+/gm)) {
    const body = line[0].trim()
    if (!/^https?:\/\/\S+$/i.test(body)) continue
    const before = input.slice(start, line.index)
    if (before.trim() !== '') sources.push({ kind: 'text', body: before })
    sources.push({ kind: 'link', body })
    start = line.index + line[0].length
  }
  const remaining = input.slice(start)
  if (remaining.trim() !== '') sources.push({ kind: 'text', body: remaining })
  return sources
}

export function ImportWorkspace(props: ImportWorkspaceProps): React.ReactElement {
  const ready = props.status?.ready === true
  const sourceInputId = React.useId()
  const [pending, setPendingState] = React.useState<PendingSource[]>([])
  // 已选来源的当前值：分两次选文件时要按它算剩余名额，不能按首次渲染时的空列表算。
  const pendingRef = React.useRef<PendingSource[]>([])
  const [handoffs, setHandoffs] = React.useState<PendingHandoff[]>([])
  const [handoffError, setHandoffError] = React.useState<string | null>(null)
  const [removing, setRemoving] = React.useState(false)
  const removeActive = React.useRef(false)
  const handoffLoad = React.useRef<Promise<void> | null>(null)
  const visibleSources: PendingSource[] = [
    ...pending,
    ...handoffs.map((source) => ({ ...source, id: source.stagingId, kind: 'text' as const })),
  ]
  // 在 React 更新按钮状态前也要挡住新的上传、拖放和提交。
  const uploadActive = React.useRef(false)
  const setPending = React.useCallback((next: PendingSource[]): void => {
    pendingRef.current = next
    setPendingState(next)
  }, [])
  const [sourceInput, setSourceInput] = React.useState('')
  const [uploading, setUploading] = React.useState<{ done: number; total: number } | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [retry, setRetry] = React.useState<RetryState | null>(null)
  const notify = React.useContext(BannerContext)
  const [error, setError] = React.useState<string | null>(null)
  const [submitRejected, setSubmitRejected] = React.useState(false)
  const batchReadAt = React.useRef<string | null>(null)
  const detailReadAt = React.useRef<string | null>(null)
  const [batchError, setBatchError] = React.useState<string | null>(null)
  const [detailError, setDetailError] = React.useState<string | null>(null)
  const [result, setResult] = React.useState<ImportResult | null>(null)
  const [batches, setBatches] = React.useState<ImportBatchSummary[]>([])
  const [batchTotal, setBatchTotal] = React.useState(0)
  const [batchOffset, setBatchOffset] = React.useState(0)
  // 已载入的批次属于哪一页：翻页请求还没回来时，区间要按已载入的那一页显示，
  // 不能按新的 offset 算（否则会出现「第 21–40 个 / 共 27 个」这种不存在的范围）。
  const [batchesFrom, setBatchesFrom] = React.useState(0)
  const [unfinished, setUnfinished] = React.useState<ImportRequest[]>([])
  const [currentBatch, setCurrentBatch] = React.useState<{ id: string; offset: number } | null>(null)
  const [historyBatch, setHistoryBatch] = React.useState<{ id: string; offset: number } | null>(null)
  // 最新批次只跟随首页，翻阅历史列表不改变默认结果。
  const [latestBatch, setLatestBatch] = React.useState<{ id: string; offset: number } | null>(null)
  const activeBatch = historyBatch ?? currentBatch ?? latestBatch
  const selectedId = activeBatch?.id ?? null
  const detailOffset = activeBatch?.offset ?? 0
  const [expandedId, setExpandedId] = React.useState<string | null>(null)
  // 已发布批次的结果和统计都在列表中。待确认批次仍需主动读取选择项。
  const published = batches.find(batch => batch.batchId === selectedId && batch.status === 'published')
  const needsDetail = !published || expandedId === selectedId
  const [detail, setDetail] = React.useState<ImportBatchDetail | null>(null)
  const [dragging, setDragging] = React.useState(false)
  const [resolveBusy, setResolveBusy] = React.useState(false)
  const [batchFeedback, setBatchFeedback] = React.useState<Record<string, BatchActionFeedback>>({})
  const feedback = selectedId === null ? undefined : batchFeedback[selectedId]
  const pendingAction = feedback?.pending
  const [supplement, setSupplement] = React.useState('')
  // "稍后处理"：当前视图收起选项（不改业务事实，批次仍待确认）；切换批次后重新显示。
  const [dismissedSelection, setDismissedSelection] = React.useState<string | null>(null)
  const fileInput = React.useRef<HTMLInputElement | null>(null)
  const resultTitle = React.useRef<HTMLHeadingElement | null>(null)
  const historyTrigger = React.useRef<HTMLButtonElement | null>(null)
  const alive = React.useRef(true)
  /** 批次/请求与明细各自的在途回读；同一参数重复触发时合并成一次请求。 */
  const batchSeq = React.useRef(0)
  const batchLoad = React.useRef<{ key: string; promise: Promise<void> } | null>(null)
  const detailSeq = React.useRef(0)
  const detailLoad = React.useRef<{ key: string; promise: Promise<void> } | null>(null)
  /** 连续点击顶栏刷新时合并回读。 */
  const refreshCycle = React.useRef<Promise<void> | null>(null)
  // 结果未知时来源已锁定：编辑过的列表不能混进原来那个 requestId。
  const locked = retry !== null

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const loadHandoffs = React.useCallback((force = false): Promise<void> => {
    if (!ready) return Promise.resolve()
    if (!force && handoffLoad.current !== null) return handoffLoad.current
    const request = api.listImportHandoffs().then((sources) => {
      if (alive.current && handoffLoad.current === request) {
        setHandoffs(sources)
        setHandoffError(null)
      }
    }).catch((cause: unknown) => {
      if (alive.current && handoffLoad.current === request) setHandoffError(messageOf(cause))
    }).finally(() => {
      if (handoffLoad.current === request) handoffLoad.current = null
    })
    handoffLoad.current = request
    return request
  }, [ready])

  React.useEffect(() => {
    if (props.active) void loadHandoffs(true)
  }, [props.active, loadHandoffs])

  // 读最近批次与未完成请求；已经选中批次时不抢用户的选择。
  const loadBatches = React.useCallback(async (force = false): Promise<void> => {
    if (!ready) return
    const key = String(batchOffset)
    const running = batchLoad.current
    if (!force && running !== null && running.key === key) return running.promise
    const id = ++batchSeq.current
    const promise = (async () => {
      try {
        const [listed, requests] = await Promise.all([api.listBatches(BATCH_PAGE, batchOffset), api.listRequests()])
        if (!alive.current || id !== batchSeq.current) return
        batchReadAt.current = new Date().toISOString()
        if (listed.offset === 0) {
          const latest = listed.batches[0]?.batchId
          setLatestBatch(previous => !latest ? null : previous?.id === latest ? previous : { id: latest, offset: 0 })
        }
        setBatches(listed.batches)
        setBatchTotal(listed.total)
        setBatchesFrom(listed.offset)
        setUnfinished(requests.requests)
        setBatchError(null)
      } catch (cause) {
        if (alive.current && id === batchSeq.current) setBatchError(messageOf(cause))
      }
    })()
    const entry = { key, promise }
    batchLoad.current = entry
    try {
      await promise
    } finally {
      if (batchLoad.current === entry) batchLoad.current = null
    }
  }, [ready, batchOffset])
  const activeBatches = React.useRef(loadBatches)
  activeBatches.current = loadBatches

  // 选中批次 / 翻页后读取明细；刷新时同一批次、同一页在途则直接合并。
  const loadDetail = React.useCallback(async (force = false): Promise<void> => {
    if (selectedId === null || !needsDetail) {
      detailSeq.current += 1
      detailLoad.current = null
      setDetail(null)
      setDetailError(null)
      return
    }
    const key = `${selectedId}|${detailOffset}`
    const running = detailLoad.current
    if (!force && running !== null && running.key === key) return running.promise
    const id = ++detailSeq.current
    const promise = (async () => {
      try {
        const loaded = await api.fetchBatch(selectedId, STOCK_PAGE, detailOffset)
        if (alive.current && id === detailSeq.current) {
          detailReadAt.current = new Date().toISOString()
          setDetail(loaded)
          setDetailError(null)
        }
      } catch (cause) {
        if (alive.current && id === detailSeq.current) {
          setDetailError(messageOf(cause))
        }
      }
    })()
    const entry = { key, promise }
    detailLoad.current = entry
    try {
      await promise
    } finally {
      if (detailLoad.current === entry) detailLoad.current = null
    }
  }, [selectedId, detailOffset, needsDetail])
  const activeDetail = React.useRef(loadDetail)
  activeDetail.current = loadDetail

  React.useEffect(() => {
    if (props.active) void loadBatches()
  }, [props.active, loadBatches])

  React.useEffect(() => {
    void loadDetail()
  }, [loadDetail])

  React.useEffect(() => {
    if (!props.active || !busy || !ready) return
    const timer = window.setInterval(() => void loadBatches(), 1500)
    return () => window.clearInterval(timer)
  }, [props.active, busy, ready, loadBatches])

  // 换到另一个批次时清掉上一个批次的补录文本、确认提示与"稍后处理"。
  React.useEffect(() => {
    setSupplement('')
    setDetailError(null)
    setDismissedSelection(null)
    setExpandedId(id => id === selectedId ? id : null)
  }, [selectedId])

  const refresh = React.useCallback((): void => {
    if (!ready || refreshCycle.current !== null) return
    const cycle = Promise.all([loadBatches(), loadDetail(), loadHandoffs()]).then(() => undefined)
    refreshCycle.current = cycle
    void cycle.finally(() => {
      if (refreshCycle.current === cycle) refreshCycle.current = null
    })
  }, [ready, loadBatches, loadDetail, loadHandoffs])

  // 顶栏刷新保留已选批次、翻页位置、已添加的来源和正在编辑的内容。
  useRefreshSignal(props.refreshSignal, props.active, refresh)

  const stageSource = React.useCallback(
    async (name: string, kind: SourceKind, body: Blob, displayName?: string): Promise<string | null> => {
      try {
        const staged = await api.stageFile(name, kind, body)
        if (!alive.current) return null
        setPending([
          ...pendingRef.current,
          { id: staged.stagingId, name: staged.name, kind: staged.kind, stagingId: staged.stagingId, size: staged.size, displayName },
        ])
        return staged.stagingId
      } catch (cause) {
        if (alive.current) setError(`上传 ${name} 失败：${messageOf(cause)}；可以重新选择文件再试`)
        return null
      }
    },
    [setPending],
  )

  const uploadFiles = React.useCallback(
    async (files: File[]) => {
      if (removeActive.current) return
      if (uploadActive.current) {
        setError('请等当前文件上传完成，再添加其他来源。')
        return
      }
      const typed = files
        .map((file) => ({ file, kind: kindOfFile(file.name) }))
        .filter((entry): entry is { file: File; kind: SourceKind } => entry.kind !== null)
      const rejected = files.length - typed.length
      const room = Math.max(0, MAX_SOURCES - pendingRef.current.length - handoffs.length)
      const accepted = typed.slice(0, room)
      const overflow = typed.length - accepted.length
      const skipped: string[] = []
      if (rejected > 0) skipped.push(`跳过 ${rejected} 个不支持的格式`)
      if (overflow > 0) skipped.push(`一次最多 ${MAX_SOURCES} 个来源，忽略 ${overflow} 个`)
      if (skipped.length > 0) setError(`已${skipped.join('；')}`)
      if (accepted.length === 0) return
      if (skipped.length === 0) setError(null)
      uploadActive.current = true
      try {
        for (let index = 0; index < accepted.length; index += 1) {
          const entry = accepted[index]!
          setUploading({ done: index, total: accepted.length })
          const staged = await stageSource(entry.file.name, entry.kind, entry.file)
          if (staged === null) break
        }
      } finally {
        uploadActive.current = false
        if (alive.current) setUploading(null)
      }
    },
    [stageSource, handoffs.length],
  )

  const addInput = async (): Promise<void> => {
    if (uploadActive.current || uploadRefDisabled()) return
    const sources = splitSourceInput(sourceInput)
    if (sources.length === 0) return
    if (sources.length + pendingRef.current.length + handoffs.length > MAX_SOURCES) {
      setError(`一次最多 ${MAX_SOURCES} 个来源`)
      return
    }
    uploadActive.current = true
    setError(null)
    try {
      for (const [index, { body, kind }] of sources.entries()) {
        setUploading({ done: index, total: sources.length })
        const staged = await stageSource(
          kind === 'link' ? LINK_SOURCE_NAME : TEXT_SOURCE_NAME, kind, new Blob([body], { type: 'text/plain' }),
          kind === 'link' ? body : undefined,
        )
        if (staged === null) break
        setSourceInput(sources.slice(index + 1).map((entry) => entry.body).join('\n'))
      }
    } finally {
      uploadActive.current = false
      if (alive.current) setUploading(null)
    }
  }

  /** 上传在途、结果未知或环境未就绪时不再接受新来源。 */
  function uploadRefDisabled(): boolean {
    return busy || locked || removing || removeActive.current || uploading !== null || !ready
  }

  const onFilesPicked = (event: React.ChangeEvent<HTMLInputElement>): void => {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    // 在途上传交给 uploadFiles 给出"请等当前文件上传完成"的说明，这里只挡未就绪与已锁定。
    if (files.length > 0 && ready && !busy && !locked) void uploadFiles(files)
  }

  const onDrop = (event: React.DragEvent<HTMLDivElement>): void => {
    event.preventDefault()
    setDragging(false)
    const files = Array.from(event.dataTransfer?.files ?? [])
    if (files.length > 0 && !uploadRefDisabled()) void uploadFiles(files)
  }

  const removeSources = async (sources: PendingSource[]): Promise<void> => {
    if (uploadRefDisabled() || uploadActive.current) return
    const stagingIds = sources.filter((source) => source.codeCount !== undefined).map((source) => source.stagingId)
    const selected = new Set(sources.map((source) => source.stagingId))
    setError(null)
    if (stagingIds.length === 0) {
      setPending(pendingRef.current.filter((source) => !selected.has(source.stagingId)))
      return
    }
    removeActive.current = true
    setRemoving(true)
    try {
      await recoverCommand('import.handoff.remove', { stagingIds }, crypto.randomUUID(), false)
      if (!alive.current) return
      setHandoffs((current) => current.filter((source) => !selected.has(source.stagingId)))
      setPending(pendingRef.current.filter((source) => !selected.has(source.stagingId)))
    } catch (cause) {
      if (alive.current) setError(`移除来源时未收到成功确认：${messageOf(cause)}`)
    } finally {
      removeActive.current = false
      if (alive.current) {
        setRemoving(false)
        void loadHandoffs(true)
      }
    }
  }

  const applySuccess = (payload: ImportResult, requestId: string, sources: RetryState['sources']): void => {
    setResult(payload)
    const accepted = new Set(sources.map((source) => source.stagingId))
    setPending(pendingRef.current.filter((source) => !accepted.has(source.stagingId)))
    setHandoffs((current) => current.filter((source) => !accepted.has(source.stagingId)))
    void loadHandoffs(true)
    setRetry((current) => (current?.requestId === requestId ? null : current))
    setError(null)
    const first = payload.sources[0]
    setCurrentBatch(first === undefined ? null : { id: first.batchId, offset: 0 })
    setHistoryBatch(null)
    setBatchOffset(0)
    if (batchOffset === 0) void loadBatches(true)
    if (first?.batchId === selectedId && detailOffset === 0) void loadDetail(true)
  }

  const submittedSources = (): RetryState['sources'] =>
    [
      ...pendingRef.current.map(({ kind, name, stagingId }) => ({ kind, name, stagingId })),
      ...handoffs.map(({ name, stagingId }) => ({ kind: 'text' as const, name, stagingId })),
    ]

  /** 发出一次提交；结果未知时保留原来源和请求身份。 */
  const send = async (
    requestId: string,
    sources: RetryState['sources'],
  ): Promise<void> => {
    if (busy || uploadActive.current || removeActive.current) return
    setBusy(true)
    setError(null)
    setSubmitRejected(false)
    try {
      const response = await recoverCommand('import.submit', { sources }, requestId, retry?.requestId === requestId)
      if (!alive.current) return
      applySuccess(api.readImportResult(response), requestId, sources)
    } catch (cause) {
      if (!alive.current) return
      if (cause instanceof api.ApiFailure && cause.rejected) {
        setRetry(null)
        setSubmitRejected(true)
        setError(`本次提交未受理。 ${cause.message} 可以修改来源后再提交。`)
        void loadHandoffs(true)
        refresh()
      } else {
        const reason =
          cause instanceof api.ApiFailure && (cause.status === 401 || cause.status === 403)
            ? '宿主拒绝了这次请求（可能需要重新登录），目前不确定它是否已经提交。'
            : `结果未知：${messageOf(cause)}。`
        setRetry({ requestId, sources })
        setError(
          `${reason}这次提交的 ${sources.length} 个来源已锁定；` +
            '点「核对本次提交」先查回执，查不到再按原请求续跑。',
        )
      }
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const submit = async (): Promise<void> => {
    // 结果未知时只按首次提交的快照重试：来源此时已锁定，编辑过的列表不会混进原 requestId。
    const sources = retry?.sources ?? submittedSources()
    if (sources.length === 0) return
    if (sources.length > MAX_SOURCES) {
      setError(`一次最多 ${MAX_SOURCES} 个来源，请先移除多余来源。`)
      return
    }
    await send(retry?.requestId ?? crypto.randomUUID(), sources)
  }

  const resume = async (request: ImportRequest): Promise<void> => {
    if (busy || uploadActive.current || removeActive.current) return
    setBusy(true)
    setError(null)
    try {
      const sources = request.sources.map(({ kind, name, stagingId }) => ({
        kind: kind as SourceKind, name, stagingId,
      }))
      const response = await api.execute(request.requestId, { name: 'import.submit', input: { sources } })
      if (alive.current) applySuccess(api.readImportResult(response.result), request.requestId, sources)
    } catch (cause) {
      if (alive.current) {
        setError(`继续导入失败：${messageOf(cause)}`)
      }
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  /** 批次内确认或从原件重试：沿用原批次身份与原导入日。 */
  const runAction = async (
    action: 'resolve' | 'retry',
    batchId: string,
    choice: ResolveChoice,
    requestId: string = crypto.randomUUID(),
  ): Promise<void> => {
    const retained = batchFeedback[batchId]?.pending
    if (resolveBusy || (retained !== undefined && retained.requestId !== requestId)) return
    const showFeedback = (next: BatchActionFeedback): void =>
      setBatchFeedback((current) => ({ ...current, [batchId]: next }))
    setResolveBusy(true)
    showFeedback({ pending: retained })
    try {
      const command =
        action === 'retry'
          ? { name: 'import.retry', input: { batchId } }
          : { name: 'import.resolve', input: { batchId, ...choice } }
      const response = await recoverCommand(command.name, command.input, requestId, retained !== undefined)
      const outcome = api.readActionOutcome(response)
      if (!alive.current) return
      if (outcome.batch.status === 'published') {
        showFeedback({})
        notify(`已导入 ${outcome.batch.counts.recognized} 只，跳过 ${outcome.batch.counts.skipped} 只`)
      } else {
        showFeedback({
          notice: outcome.outcome === 'awaiting'
            ? `还在等你的选择：${outcome.nextStep}`
            : `${statusStyle(outcome.batch.status).label}：${outcome.nextStep}`,
        })
      }
      setResult((current) => current === null ? null : {
        ...current,
        sources: current.sources.map((source) => source.batchId === batchId ? outcome.batch : source),
      })
      void activeBatches.current(true)
      void activeDetail.current(true)
    } catch (cause) {
      if (!alive.current) return
      if (cause instanceof api.ApiFailure && cause.rejected) {
        showFeedback({ error: cause.message })
        void activeDetail.current(true)
      } else {
        showFeedback({
          pending: { requestId, batchId, mode: action, choice },
          error: `结果未知：${messageOf(cause)}。请核对这次确认。`,
        })
      }
    } finally {
      if (alive.current) setResolveBusy(false)
    }
  }

  const retryPreparation = async (): Promise<void> => {
    setBusy(true)
    try {
      await api.retryPreparation().catch(() => null)
      await props.onReloadStatus()
      refresh()
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const setDetailOffset = (change: (offset: number) => number): void => {
    const setBatch = historyBatch ? setHistoryBatch : currentBatch ? setCurrentBatch : setLatestBatch
    setBatch((view) => view === null ? null : { ...view, offset: change(view.offset) })
  }

  const matchingDetail = detail?.batchId === selectedId ? detail : null
  const selected = published ?? matchingDetail
  const page = matchingDetail?.offset === detailOffset ? matchingDetail : null
  const defaultLabel = currentBatch ? '本次结果' : latestBatch ? '最新批次' : '批次结果'
  const resultLabel = historyBatch ? '历史批次' : defaultLabel
  const returnToCurrent = historyBatch === null ? null : (
    <button type="button" style={textButton} onClick={() => {
      setHistoryBatch(null)
      window.requestAnimationFrame(() => historyTrigger.current?.focus())
    }}>返回{defaultLabel}</button>
  )
  const publishedBatches = result?.sources.filter((source) => source.status === 'published') ?? []
  const waiting = result?.sources.filter((source) =>
    source.status === 'awaiting_confirmation' || source.status === 'awaiting_selection').length ?? 0
  const conclusion = busy ? (locked ? '正在核对本次提交…' : '正在提交导入…')
    : locked ? '上一次提交没有拿到确定结果'
    : submitRejected && error !== null ? '本次提交未受理'
    : visibleSources.length > 0 ? `${visibleSources.length} 个来源待提交`
    : result === null ? null
    : waiting > 0 ? `${waiting} 个批次需要确认`
    : !result.complete ? '本次提交已受理，还有来源等待处理'
    : publishedBatches.length === 1 && result.sources.length === 1
      ? `已导入 ${publishedBatches[0]!.counts.recognized} 只，跳过 ${publishedBatches[0]!.counts.skipped} 只`
      : publishedBatches.length > 0 ? `${publishedBatches.length} 个批次已发布` : '本次处理完成，请查看批次结果'
  const recognizedInSelection = selected !== null && selected.counts.recognized > 0
  const stockRange = page === null ? '' : `${page.offset + 1}–${page.offset + page.stocks.length} 行 / 共 ${page.stockTotal} 行`
  const selection = published ? null : matchingDetail?.selection ?? null
  const preview = selection?.preview ?? null
  const supplementLines = supplement.split('\n').filter((line) => line.trim() !== '').length

  return (
    <div style={{ display: props.active ? 'block' : 'none' }}>
      {ready ? null : (
        <div style={card}>
          <div style={cardHeader}>
            <span style={cardTitle}>运行准备未完成</span>
            <span style={badge('warn')}>暂时不能导入</span>
          </div>
          <span style={note}>{props.status?.python.nextStep ?? '正在检查 Python 环境、数据目录与证券名单…'}</span>
          <ul style={list}>
            {(props.status?.python.checks ?? []).map((check) => (
              <li key={check.name} style={note}>
                {check.ok ? '✓' : '✗'} {check.name}：{check.detail}
              </li>
            ))}
          </ul>
          <div style={row}>
            <button type="button" style={button(true)} disabled={busy} onClick={() => void retryPreparation()}>
              重新准备并重试
            </button>
          </div>
        </div>
      )}

      <div className="ds-import-layout">
        <div style={stack}>
          {conclusion === null ? null : <h2 className="ds-work-area-title">{conclusion}</h2>}
          <section className="ds-import-entry" style={{ ...card, display: 'grid' }}>
            <div>
              <label className="ds-import-heading" data-import-entry-title={conclusion === null || undefined} htmlFor={sourceInputId}>股票代码、表格文本或链接</label>
              <div className="ds-import-source-box" data-dragging={dragging || undefined}
                onDragOver={(event) => {
                  if (!event.dataTransfer.types.includes("Files")) return
                  event.preventDefault()
                  event.dataTransfer.dropEffect = uploadRefDisabled() ? "none" : "copy"
                  setDragging(!uploadRefDisabled())
                }}
                onDragLeave={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false)
                }} onDrop={onDrop}>
                <textarea id={sourceInputId} value={sourceInput} onChange={(event) => setSourceInput(event.target.value)}
                  disabled={uploadRefDisabled()} rows={3} spellCheck={false} aria-describedby={sourceInputId + "-help"}
                  placeholder="每行一个代码或一个链接，也可以粘贴表格" style={{ ...textareaStyle, borderColor: 'transparent' }} />
                <input ref={fileInput} type="file" accept=".csv,.tsv,.txt,.xlsx,.xlsm" multiple hidden
                  disabled={uploadRefDisabled()} onChange={onFilesPicked} />
                <div className="ds-import-source-toolbar" style={row}>
                  <span style={note} id={sourceInputId + "-help"} role="status">
                    {uploading === null ? "可拖入 CSV、TSV、TXT、XLSX 或 XLSM 文件"
                      : "正在上传 " + (uploading.done + 1) + "/" + uploading.total + "…"}
                  </span>
                  <span className="ds-import-source-actions" style={row}>
                    <button type="button" style={button(false)} disabled={uploadRefDisabled()}
                      onClick={() => fileInput.current?.click()}>添加文件</button>
                    <button type="button" style={button(false)} disabled={uploadRefDisabled() || sourceInput.trim() === ""}
                      onClick={() => void addInput()}>加入待提交</button>
                  </span>
                </div>
              </div>
            </div>
            <div className="ds-import-pending">
              <h2 className="ds-import-heading">待提交</h2>
              {handoffError === null ? null : (
                <p style={errorText} role="alert">
                  读取待提交问财结果失败：{handoffError}{' '}
                  <button type="button" style={textButton} onClick={() => void loadHandoffs()}>重新读取</button>
                </p>
              )}
              {visibleSources.length === 0 ? (
                <span style={note}>还没有待提交的来源。</span>
              ) : (
                <ul style={list}>
                  {visibleSources.map((source) => (
                    <li key={source.id} style={{ ...row, justifyContent: 'space-between' }}
                      data-handoff-highlight={source.id === props.highlightedHandoff || undefined}>
                      <span style={{ ...row, minWidth: 0, overflowWrap: 'anywhere' }}>
                        <span style={source.id === props.highlightedHandoff
                          ? { ...badge(), background: color.accent, color: 'var(--ds-on-accent)', fontWeight: 700 }
                          : badge()}>{source.codeCount === undefined ? kindLabel(source.kind) : '问财'}</span>
                        <span style={{ ...mono, fontSize: '12px', overflowWrap: 'anywhere' }}>{source.displayName ?? source.name}</span>
                        {source.receivedAt === undefined ? null : (
                          <time style={note} dateTime={source.receivedAt}>{formatTime(source.receivedAt)}</time>
                        )}
                      </span>
                      <span style={row}>
                        <span style={source.id === props.highlightedHandoff
                          ? { color: color.accent, fontSize: 14, fontWeight: 700 } : note}>
                          {source.codeCount === undefined ? formatSize(source.size ?? 0) : `${source.codeCount} 个代码`}
                        </span>
                        <button type="button" style={button(false, true)} disabled={uploadRefDisabled()}
                          onClick={() => void removeSources([source])}>
                          移除
                        </button>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="ds-submit-row" style={row}>
              {retry !== null || visibleSources.length > 0 ? (
                <button type="button" style={button(false)} disabled={!ready || busy || removing || uploading !== null}
                  onClick={() => {
                    if (retry === null) {
                      void removeSources(visibleSources)
                      return
                    }
                    setPending([])
                    setRetry(null)
                    setError(null)
                    void loadHandoffs(true)
                  }}>
                  {retry === null ? "清空" : "改用新来源重新提交"}
                </button>
              ) : null}
              <button type="button" style={button(retry !== null || visibleSources.length > 0)}
                disabled={!ready || busy || removing || uploading !== null || (retry === null && visibleSources.length === 0)}
                onClick={() => void submit()}>
                {busy ? "正在提交…" : retry !== null ? "核对本次提交"
                  : visibleSources.length === 0 ? "先选择来源" : "提交导入（" + visibleSources.length + " 个来源）"}
              </button>
            </div>
            {retry === null ? null : <span className="ds-import-feedback" style={note}>
              结果待确认 · 已保留原来的 {retry.sources.length} 个来源。
            </span>}
            {error === null ? null : <p className="ds-import-feedback" style={errorText} role="alert">{error}</p>}
          </section>

          {unfinished.length === 0 ? null : (
            <section style={card}>
              <div style={cardHeader}>
                <span style={cardTitle}>已受理的提交</span>
                <span style={badge('warn')}>{unfinished.length} 个</span>
              </div>
              <span style={note}>还有来源在等待处理，继续时沿用原请求和导入日。</span>
              <ul style={list}>
                {unfinished.map((entry) => {
                  const left = entry.sources.filter((source) => source.batchId === null).length
                  return (
                    <li key={entry.requestId} style={{ ...listItem(false), flexWrap: 'wrap', alignItems: 'flex-start' }}>
                      <div style={{ ...stack, gap: '4px', flex: 1, minWidth: 0 }}>
                        <div style={row}>
                          <span style={note}>导入日 {entry.importDate}</span>
                          <span style={note}>{left} 个来源未结束</span>
                        </div>
                        <ul style={list}>
                          {entry.sources.map((source) => {
                            const tone = source.status === 'unfinished' ? null : statusStyle(source.status)
                            return (
                              <li
                                key={source.position}
                                style={{ ...row, justifyContent: 'space-between', gap: '4px' }}
                                title={`原件摘要 ${source.contentDigest.slice(0, 12)}…`}
                              >
                                <span style={{ ...mono, fontSize: '12px', flex: 1, minWidth: 0 }}>
                                  {source.position + 1}. {source.name}
                                </span>
                                <span style={badge(tone?.tone ?? 'warn')}>{tone?.label ?? '未结束'}</span>
                              </li>
                            )
                          })}
                        </ul>
                        <span style={note}>{entry.nextStep}</span>
                      </div>
                      <button type="button" style={button(false)} disabled={busy || locked || uploading !== null} onClick={() => void resume(entry)}>
                        继续
                      </button>
                    </li>
                  )
                })}
              </ul>
            </section>
          )}

          <div className="ds-import-activity">
            <div className="ds-import-result-column" style={stack}>
          {detailError === null ? null : <p style={errorText} role="alert">
            {published ? '逐行明细读取失败。' : '结果读取失败。'}{readFailure(detailError, page ? detailReadAt.current : null)}{' '}
            <button type="button" style={textButton} onClick={() => void loadDetail()}>重新读取</button>
          </p>}
          {result === null || historyBatch !== null ? null : (
            <details className="ds-import-receipt" style={card} key={result.requestId} open={result.sources.length > 1}>
              <summary>
                <span style={cardTitle}>本次提交结果</span>
                <span style={badge(result.complete ? 'ok' : 'warn')}>{result.complete ? '处理完成' : '已受理'}</span>
                <span style={note}>导入日 {result.importDate}</span>
              </summary>
              <span style={note}>{result.nextStep}</span>
              <ul style={list}>
                {result.sources.map((source) => {
                  const tone = statusStyle(source.status)
                  return (
                    <li key={source.batchId}>
                      <button
                        type="button"
                        data-batch-id={source.batchId}
                        style={listItem(source.batchId === selectedId)}
                        onClick={() => setCurrentBatch({ id: source.batchId, offset: 0 })}
                      >
                        <span style={note}>{source.position + 1}.</span>
                        <span style={badge(tone.tone)}>{tone.label}</span>
                        <span style={{ flex: 1, minWidth: 0 }}>{source.name}</span>
                        <span style={note}>{countsLine(source.counts)}</span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            </details>
          )}

          {selected === null ? (
            <section className={selectedId === null ? 'ds-import-result-empty' : undefined} style={card}>
              <div style={cardHeader}>
                <h2 className="ds-import-heading" ref={resultTitle} tabIndex={-1}>{resultLabel}</h2>
                {returnToCurrent}
              </div>
              {selectedId === null ? <ImportMetrics batch={null} /> : (
                <span style={note}>{detailError === null ? '正在读取批次…' : '暂时无法查看批次。'}</span>
              )}
            </section>
          ) : (
            <section className="ds-import-result" data-result-id={selected.batchId} style={card} aria-label="批次导入结果">
              <div className="ds-import-result-header" style={cardHeader}>
                <h2 className="ds-import-heading" ref={resultTitle} tabIndex={-1}>{resultLabel}</h2>
                <span style={badge(statusStyle(selected.status).tone)}>{statusStyle(selected.status).label}</span>
                {returnToCurrent}
                <span className="ds-import-result-source" data-import-batch-name style={note}>{selected.name}</span>
              </div>
              {selected.status === 'published' ? (
                <strong style={{ color: color.success }}>已导入 {selected.counts.recognized} 只，跳过 {selected.counts.skipped} 只</strong>
              ) : null}
              <span style={note}>{selected.nextStep}</span>
              {selected.error === null ? null : (
                <p style={errorText}>
                  {selected.error.code}：{selected.error.message}
                </p>
              )}
              {selected.status === 'published' ? <span style={note}>
                新增 {selected.counts.new} · 合并 {selected.counts.merged} · 重新归类 {selected.counts.reopened}
              </span> : null}
              <button
                type="button"
                className="ds-import-classify"
                style={button(recognizedInSelection)}
                disabled={!recognizedInSelection}
                onClick={props.onStartClassification}
              >
                开始归类
                <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none"
                  stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M4 12h16m-7-7 7 7-7 7" />
                </svg>
              </button>
              <details className="ds-work-area-details">
                <summary>批次详情</summary>
              <ImportMetrics batch={selected} />
              <span style={note}>
                {kindLabel(selected.kind)} · 受理于 {formatTime(selected.receivedAt)} · 读取方式：{readAsLine(selected.readAs)} · 原件摘要 {selected.sourceDigest.slice(0, 12)}…
              </span>
              {selected.sourceRef === '' ? null : <p style={note}>
                {selected.error !== null && ARCHIVE_PROBLEMS.has(selected.error.code)
                  ? '原件不可用，见上方原因'
                  : `原件已保存（${selected.sourceRef}）`}
              </p>}
              </details>
              {selected.retryable ? (
              <div style={row}>
                  <button
                    type="button"
                    style={button(false)}
                    disabled={resolveBusy || pendingAction !== undefined}
                    onClick={() => void runAction('retry', selected.batchId, {})}
                  >
                    从原件重试
                  </button>
              </div>
              ) : null}

              {selection === null ? null : (
                <div style={{ ...stack, gap: '4px', borderTop: `1px solid ${color.border}`, paddingTop: '8px' }}>
                  <div style={row}>
                    <span style={badge('warn')}>
                      {selection.kind === 'link' ? '待补录' : selection.kind === 'sheet' ? '选工作表' : '选代码列'}
                    </span>
                    <span style={note}>{selection.message ?? '需要你确认才能继续这个批次。'}</span>
                  </div>
                  {selection.kind === 'link' ? (
                    <span style={note}>
                      链接本身已保存在原件里（{selection.url ?? '见原件'}）。把这次查询结果里的股票代码粘贴进来，
                      确认后会按原导入日发布。
                    </span>
                  ) : null}
                  {preview === null ? null : (
                    <div style={{ overflowX: 'auto' }}>
                      <table style={table}>
                        <thead>
                          <tr>
                            <th style={th}>#</th>
                            {preview.headers.map((header, index) => (
                              <th key={`${header}-${index}`} style={th}>
                                {header}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {preview.rows.map((cells, rowIndex) => (
                            <tr key={`row-${rowIndex}`}>
                              <td style={{ ...td, color: color.muted }}>{rowIndex + 1}</td>
                              {preview.headers.map((_, cellIndex) => (
                                <td key={`cell-${rowIndex}-${cellIndex}`} style={{ ...td, ...mono }}>
                                  {cells[cellIndex] ?? ''}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      {preview.width > preview.headers.length ? (
                        <span style={note}>只预览了前 {preview.headers.length} 列，表格共 {preview.width} 列。</span>
                      ) : null}
                    </div>
                  )}
                  {dismissedSelection === selected.batchId ? (
                    <div style={row}>
                      <span style={note}>
                        已稍后处理：这个批次仍是待确认，可以从「最近导入记录」重新打开继续。
                      </span>
                      <button type="button" style={button(false)} onClick={() => setDismissedSelection(null)}>
                        继续选择
                      </button>
                    </div>
                  ) : (
                    <>
                      {(selection.options ?? []).length === 0 ? null : (
                        <div style={row}>
                          {(selection.options ?? []).map((option) => (
                            <button
                              key={`${selection.kind}-${option.value}`}
                              type="button"
                              style={button(false)}
                              disabled={resolveBusy || pendingAction !== undefined}
                              title={option.detail}
                              onClick={() =>
                                void runAction(
                                  'resolve',
                                  selected.batchId,
                                  selection.kind === 'sheet'
                                    ? { sheet: option.value }
                                    : { columnIndex: Number(option.value) },
                                )
                              }
                            >
                              {selection.kind === 'sheet' ? `工作表「${option.label}」` : `代码列「${option.label}」`}
                              <span style={note}> · {option.detail}</span>
                            </button>
                          ))}
                        </div>
                      )}
                      {selection.kind === 'link' ? (
                        <>
                          <textarea
                            value={supplement}
                            onChange={(event) => setSupplement(event.target.value)}
                            spellCheck={false}
                            rows={5}
                            aria-label="补录代码"
                            placeholder={'把这次结果里的代码粘进来：\n000001\n600519'}
                            style={textareaStyle}
                          />
                          <div style={row}>
                            <button
                              type="button"
                              style={button(true)}
                              disabled={resolveBusy || pendingAction !== undefined || supplement.trim() === ''}
                              onClick={() => void runAction('resolve', selected.batchId, { codes: supplement })}
                            >
                              补录并发布（{supplementLines} 行）
                            </button>
                            <span style={note}>最多 {MAX_CODE_LINES} 行；识别与去重沿用正常导入规则。</span>
                          </div>
                        </>
                      ) : null}
                      <div style={row}>
                        <button
                          type="button"
                          style={button(false)}
                          disabled={resolveBusy}
                          onClick={() => setDismissedSelection(selected.batchId)}
                        >
                          稍后处理
                        </button>
                        <span style={note}>
                          这个批次仍待确认，可以从「最近导入记录」回来继续。
                        </span>
                      </div>
                    </>
                  )}
                </div>
              )}

              {feedback?.notice === undefined ? null : <span style={note}>{feedback.notice}</span>}
              {feedback?.error === undefined ? null : <p style={errorText} role="alert">{feedback.error}</p>}
              {pendingAction === undefined ? null : (
                <div style={row}>
                  <button
                    type="button"
                    style={button(false)}
                    disabled={resolveBusy}
                    onClick={() =>
                      void runAction(pendingAction.mode, pendingAction.batchId, pendingAction.choice, pendingAction.requestId)
                    }
                  >
                    核对这次确认
                  </button>
                </div>
              )}

              {selected.detailAvailable ? (
                <details className="ds-work-area-details" key={selected.batchId}
                  onToggle={event => setExpandedId(event.currentTarget.open ? selected.batchId : null)}>
                  <summary>逐行明细（{page?.stockTotal ?? selected.counts.parsed} 行）</summary>
                  {page === null ? (
                    <span style={note}>{detailError ? '暂时无法查看明细。' : '正在读取明细…'}</span>
                  ) : <>
                    <div className="ds-import-stock-table"><table style={table} aria-label="导入明细">
                      <thead>
                        <tr>
                          <th style={th}>位置</th>
                          <th style={th}>证券名称</th>
                          <th style={th}>股票代码</th>
                          <th style={th}>导入结果</th>
                          <th style={th}>备注</th>
                        </tr>
                      </thead>
                      <tbody>
                        {page.stocks.map((stock: ImportStockRow) => (
                          <tr key={`${stock.label}-${stock.rawCode}-${stock.outcome}`}>
                            <td style={td}>{stock.label}</td>
                            <td style={td}>{stock.name === '' ? '—' : stock.name}</td>
                            <td style={{ ...td, ...mono }} title={`原始代码：${stock.rawCode}`}>{stock.code || stock.normalizedCode || stock.rawCode}</td>
                            <td style={td}>
                              <span style={badge(stock.effect === 'new' ? 'ok' : stock.effect === 'reopened' ? 'warn' : 'idle')}>
                                {stock.effect ? effectLabel(stock.effect) : outcomeLabel(stock.outcome)}
                              </span>
                            </td>
                            <td style={{ ...td, color: color.muted }}>{stock.reason ?? '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table></div>
                    <div style={row}>
                      <button
                        type="button"
                        style={button(false)}
                        disabled={page.offset === 0}
                        onClick={() => setDetailOffset((value) => Math.max(0, value - STOCK_PAGE))}
                      >
                        上一页
                      </button>
                      <button
                        type="button"
                        style={button(false)}
                        disabled={page.offset + page.stocks.length >= page.stockTotal}
                        onClick={() => setDetailOffset((value) => value + STOCK_PAGE)}
                      >
                        下一页
                      </button>
                      <span style={note}>{stockRange}</span>
                    </div>
                  </>}
                </details>
              ) : (
                <span style={note}>
                  {selected.counts.parsed === 0
                    ? selection === null
                      ? '这个批次没有解析出任何代码。'
                      : '还没有解析出代码：先完成上面的选择。'
                    : '没有可显示的代码行。'}
                </span>
              )}
            </section>
          )}
            </div>
          <section aria-label="导入历史" style={card}>
            <div style={cardHeader}>
              <h2 className="ds-import-heading">最近导入记录</h2>
              {batchTotal === 0 ? null : <span style={note}>共 {batchTotal} 个</span>}
            </div>
            {batchError === null ? null : <p style={errorText} role="alert">
              最近记录读取失败。{readFailure(batchError, batches.length ? batchReadAt.current : null)}{' '}
              <button type="button" style={textButton} onClick={() => void loadBatches()}>重新读取</button>
            </p>}
            {batches.length === 0 ? (
              batchError === null ? <span style={note}>还没有导入记录。</span> : null
            ) : (
              <ul style={list}>
                {batches.map((batch) => {
                  const tone = statusStyle(batch.status)
                  return (
                    <li key={batch.batchId}>
                      <button
                        type="button"
                        data-batch-id={batch.batchId}
                        style={listItem(batch.batchId === selectedId)}
                        aria-current={batch.batchId === selectedId || undefined}
                        onClick={(event) => {
                          historyTrigger.current = event.currentTarget
                          setHistoryBatch({ id: batch.batchId, offset: 0 })
                          window.requestAnimationFrame(() => resultTitle.current?.focus())
                        }}
                      >
                        <span style={badge(tone.tone)}>{tone.label}</span>
                        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {batch.name}
                        </span>
                        <span style={note}>{batch.counts.recognized} 只</span>
                        <span style={note}>{batch.importDate}</span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
            {batchTotal > 0 ? (
              <div style={row}>
                <button
                  type="button"
                  style={button(false)}
                  disabled={batchOffset === 0}
                  onClick={() => setBatchOffset((value) => Math.max(0, value - BATCH_PAGE))}
                >
                  上一页
                </button>
                <button
                  type="button"
                  style={button(false)}
                  disabled={batchOffset + batches.length >= batchTotal}
                  onClick={() => setBatchOffset((value) => value + BATCH_PAGE)}
                >
                  下一页
                </button>
                <span style={note}>
                  第 {batchesFrom + 1}–{batchesFrom + batches.length} 个 / 共 {batchTotal} 个
                </span>
              </div>
            ) : null}
          </section>
          </div>
        </div>
      </div>
    </div>
  )
}

function ImportMetrics({ batch }: { batch: ImportBatchSummary | null }): React.ReactElement {
  const counts = batch?.counts
  return (
    <dl className="ds-import-metrics">
      {([
        ['来源总数', counts?.declared], ['解析条数', counts?.parsed],
        ['去重证券', counts?.unique], ['识别证券', counts?.recognized],
        ['跳过', counts?.skipped], ['新增候选项', counts?.new],
        ['合并候选项', counts?.merged], ['重新归类', counts?.reopened],
        ['导入日', batch?.importDate],
      ] as const).map(([label, value]) => (
        <div key={label}><dt>{label}</dt><dd>{value ?? '—'}</dd></div>
      ))}
    </dl>
  )
}

const textareaStyle: React.CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
  fontSize: '12px',
  lineHeight: '1.5',
  padding: '8px',
  borderRadius: '8px',
  border: `1px solid ${color.border}`,
  background: 'transparent',
  color: 'inherit',
  resize: 'vertical',
}

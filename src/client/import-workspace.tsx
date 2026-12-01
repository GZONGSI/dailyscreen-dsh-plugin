/**
 * 导入工作区：左边提交来源与最近批次，右边展示选中批次的结果。
 *
 * 来源有三种入口：文件（CSV/文本/XLSX）、粘贴文本、保留的链接。它们进入同一个待提交
 * 列表，可以混合提交、逐批查看结果。批次停在待选择/待确认时，在**原批次内**选工作表、
 * 选代码列或补录链接代码，沿用原来源与导入日。提交后停在结果页（不强制跳走），
 * 由用户点「开始归类」进入候选队列；传输失败时保留这次提交的 requestId 与来源，
 * 按钮变成「用原 requestId 重试」。
 * @module client/import-workspace
 */

import * as React from 'react'

import {
  MAX_CODE_LINES,
  MAX_SOURCES,
  type ImportBatchDetail,
  type ImportBatchSummary,
  type ImportRequest,
  type ImportResult,
  type ImportStockRow,
  type SourceKind,
  type StatusPayload,
} from '../contracts/api.ts'
import * as api from './api.ts'
import { messageOf } from './error.ts'
import { ImportDraft } from './import-draft.tsx'
import { effectLabel, kindLabel, outcomeLabel, statusStyle } from './labels.ts'
import { useRefreshSignal } from './refresh-signal.ts'
import {
  badge,
  button,
  card,
  cardHeader,
  cardTitle,
  color,
  dropZone,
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

/** 逐股明细一页的行数（与 Python 侧默认值一致）。 */
const STOCK_PAGE = 100

/** 最近批次一页的条数。 */
const BATCH_PAGE = 20

/** 原件不可用的错误码：这些批次没有原件，不能显示「原件已保存」。 */
const ARCHIVE_PROBLEMS = new Set(['source-missing', 'source-corrupt', 'source-unreadable'])

/** 粘贴本文与链接来源的固定显示名（受理身份的一部分，改名等于换了来源）。 */
const TEXT_SOURCE_NAME = '粘贴文本'
const LINK_SOURCE_NAME = '问财链接'

/** 待提交的一份来源：文件/文本/链接已上传到插件的数据目录。 */
interface PendingSource {
  id: string
  name: string
  kind: SourceKind
  stagingId: string
  size: number
}

/** 已经发出去的一次提交（结果未知时锁住，重试只按这份快照续跑）。 */
interface RetryState {
  requestId: string
  sources: { kind: SourceKind; name: string; stagingId: string }[]
  clearPending: boolean
}

/** 批次内确认的一次选择：工作表、代码列或补录代码。 */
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

type SourceMode = 'file' | 'text' | 'link'

export interface ImportWorkspaceProps {
  status: StatusPayload | null
  active: boolean
  /** 顶栏「刷新」的一次性回读信号：变化且本页可见时重读已加载的批次与明细。 */
  refreshSignal?: number
  onReloadStatus: () => Promise<void>
  onStartClassification: () => void
  onPrefillBlocked: (blocked: boolean) => void
}

function formatStamp(value: string | null): string {
  if (value === null || value === '') return '—'
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString()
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

/** 把实际读法写成一句话：来源是按什么编码、分隔符、工作表与代码列读出来的。 */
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

/** 导入工作区。 */
export function ImportWorkspace(props: ImportWorkspaceProps): React.ReactElement {
  const ready = props.status?.ready === true
  const [pending, setPendingState] = React.useState<PendingSource[]>([])
  // 已选来源的当前值：分两次选文件时要按它算剩余名额，不能按首次渲染时的空列表算。
  const pendingRef = React.useRef<PendingSource[]>([])
  // 在 React 更新按钮状态前也要挡住新的上传、拖放和提交。
  const uploadActive = React.useRef(false)
  const setPending = React.useCallback((next: PendingSource[]): void => {
    pendingRef.current = next
    setPendingState(next)
  }, [])
  const [mode, setMode] = React.useState<SourceMode>('file')
  const [textInput, setTextInput] = React.useState('')
  const [linkInput, setLinkInput] = React.useState('')
  const [uploading, setUploading] = React.useState<{ done: number; total: number } | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [retry, setRetry] = React.useState<RetryState | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [result, setResult] = React.useState<ImportResult | null>(null)
  const [batches, setBatches] = React.useState<ImportBatchSummary[]>([])
  const [batchTotal, setBatchTotal] = React.useState(0)
  const [batchOffset, setBatchOffset] = React.useState(0)
  // 已载入的批次属于哪一页：翻页请求还没回来时，区间要按已载入的那一页显示，
  // 不能按新的 offset 算（否则会出现「第 21–40 个 / 共 27 个」这种不存在的范围）。
  const [batchesFrom, setBatchesFrom] = React.useState(0)
  const [unfinished, setUnfinished] = React.useState<ImportRequest[]>([])
  const [selectedId, setSelectedId] = React.useState<string | null>(null)
  const [detail, setDetail] = React.useState<ImportBatchDetail | null>(null)
  const [detailOffset, setDetailOffset] = React.useState(0)
  const [reloadToken, setReloadToken] = React.useState(0)
  const [dragging, setDragging] = React.useState(false)
  const [resolveBusy, setResolveBusy] = React.useState(false)
  const [resolveError, setResolveError] = React.useState<string | null>(null)
  const [actionNotice, setActionNotice] = React.useState<string | null>(null)
  const [pendingAction, setPendingAction] = React.useState<PendingAction | null>(null)
  const [supplement, setSupplement] = React.useState('')
  // "稍后处理"：当前视图收起选项（不改业务事实，批次仍待确认）；切换批次后重新显示。
  const [dismissedSelection, setDismissedSelection] = React.useState<string | null>(null)
  const fileInput = React.useRef<HTMLInputElement | null>(null)
  const alive = React.useRef(true)
  /** 批次/请求与明细各自的在途回读；同一参数重复触发时合并成一次请求。 */
  const batchSeq = React.useRef(0)
  const batchLoad = React.useRef<{ key: string; promise: Promise<void> } | null>(null)
  const detailSeq = React.useRef(0)
  const detailLoad = React.useRef<{ key: string; promise: Promise<void> } | null>(null)
  /** 一次顶栏刷新周期；连续点击只保留第一次，草稿读取也随周期只触发一次。 */
  const refreshCycle = React.useRef<Promise<void> | null>(null)
  // 结果未知时来源已锁定：编辑过的列表不能混进原来那个 requestId。
  const locked = retry !== null

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  // 读最近批次与未完成请求；已经选中批次时不抢用户的选择。
  const loadBatches = React.useCallback(async (): Promise<void> => {
    if (!ready) return
    const key = String(batchOffset)
    const running = batchLoad.current
    if (running !== null && running.key === key) return running.promise
    const id = ++batchSeq.current
    const promise = (async () => {
      try {
        const [listed, requests] = await Promise.all([api.listBatches(BATCH_PAGE, batchOffset), api.listRequests()])
        if (!alive.current || id !== batchSeq.current) return
        setBatches(listed.batches)
        setBatchTotal(listed.total)
        setBatchesFrom(listed.offset)
        setUnfinished(requests.requests)
        setSelectedId((current) => current ?? listed.batches[0]?.batchId ?? null)
      } catch (cause) {
        if (alive.current && id === batchSeq.current) setError(messageOf(cause))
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

  // 选中批次 / 翻页后读取明细；刷新时同一批次、同一页在途则直接合并。
  const loadDetail = React.useCallback(async (): Promise<void> => {
    if (selectedId === null) {
      setDetail(null)
      return
    }
    const key = `${selectedId}|${detailOffset}`
    const running = detailLoad.current
    if (running !== null && running.key === key) return running.promise
    const id = ++detailSeq.current
    const promise = (async () => {
      try {
        const loaded = await api.fetchBatch(selectedId, STOCK_PAGE, detailOffset)
        if (alive.current && id === detailSeq.current) setDetail(loaded)
      } catch (cause) {
        if (alive.current && id === detailSeq.current) {
          setDetail(null)
          setError(messageOf(cause))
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
  }, [selectedId, detailOffset])

  React.useEffect(() => {
    void loadBatches()
  }, [loadBatches])

  React.useEffect(() => {
    void loadDetail()
  }, [loadDetail])

  // 换到另一个批次时清掉上一个批次的补录文本、确认提示与"稍后处理"。
  React.useEffect(() => {
    setSupplement('')
    setResolveError(null)
    setActionNotice(null)
    setDismissedSelection(null)
  }, [selectedId])

  const refresh = React.useCallback((): void => {
    if (!ready || refreshCycle.current !== null) return
    // 草稿与交接也只在一次刷新周期里重读一次；批次和明细则由各自的合并器去重。
    setReloadToken((value) => value + 1)
    const cycle = Promise.all([loadBatches(), loadDetail()]).then(() => undefined)
    refreshCycle.current = cycle
    void cycle.finally(() => {
      if (refreshCycle.current === cycle) refreshCycle.current = null
    })
  }, [ready, loadBatches, loadDetail])

  // 顶栏「刷新」只回读当前页：保留已选批次、翻页位置、来源草稿与正在编辑的内容。
  useRefreshSignal(props.refreshSignal, props.active, refresh)

  const stageSource = React.useCallback(
    async (name: string, kind: SourceKind, body: Blob): Promise<string | null> => {
      try {
        const staged = await api.stageFile(name, kind, body)
        if (!alive.current) return null
        setPending([
          ...pendingRef.current,
          { id: staged.stagingId, name: staged.name, kind: staged.kind, stagingId: staged.stagingId, size: staged.size },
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
      if (uploadActive.current) {
        setError('请等当前文件上传完成，再添加其他来源。')
        return
      }
      const typed = files
        .map((file) => ({ file, kind: kindOfFile(file.name) }))
        .filter((entry): entry is { file: File; kind: SourceKind } => entry.kind !== null)
      const rejected = files.length - typed.length
      const room = Math.max(0, MAX_SOURCES - pendingRef.current.length)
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
    [stageSource],
  )

  const addTextSource = async (): Promise<void> => {
    const body = textInput
    if (body.trim() === '' || uploadActive.current || uploadRefDisabled()) return
    const room = MAX_SOURCES - pendingRef.current.length
    if (room <= 0) {
      setError(`一次最多 ${MAX_SOURCES} 个来源`)
      return
    }
    uploadActive.current = true
    setUploading({ done: 0, total: 1 })
    setError(null)
    try {
      const staged = await stageSource(TEXT_SOURCE_NAME, 'text', new Blob([body], { type: 'text/plain' }))
      if (staged !== null && alive.current) setTextInput('')
    } finally {
      uploadActive.current = false
      if (alive.current) setUploading(null)
    }
  }

  const addLinkSource = async (): Promise<void> => {
    const url = linkInput.trim()
    if (uploadActive.current || uploadRefDisabled()) return
    if (!/^https?:\/\/\S+$/i.test(url)) {
      setError('链接来源需要一行完整的 http(s) 地址，例如问财结果页的地址。')
      return
    }
    const room = MAX_SOURCES - pendingRef.current.length
    if (room <= 0) {
      setError(`一次最多 ${MAX_SOURCES} 个来源`)
      return
    }
    uploadActive.current = true
    setUploading({ done: 0, total: 1 })
    setError(null)
    try {
      const staged = await stageSource(LINK_SOURCE_NAME, 'link', new Blob([url], { type: 'text/plain' }))
      if (staged !== null && alive.current) setLinkInput('')
    } finally {
      uploadActive.current = false
      if (alive.current) setUploading(null)
    }
  }

  /** 上传在途或结果未知时不允许再添来源。 */
  function uploadRefDisabled(): boolean {
    return busy || locked || uploading !== null || !ready
  }

  const onFilesPicked = (event: React.ChangeEvent<HTMLInputElement>): void => {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    // 在途上传交给 uploadFiles 给出"请等当前文件上传完成"的说明，这里只挡未就绪与已锁定。
    if (files.length > 0 && ready && !locked) void uploadFiles(files)
  }

  const onDrop = (event: React.DragEvent<HTMLDivElement>): void => {
    event.preventDefault()
    setDragging(false)
    const files = Array.from(event.dataTransfer?.files ?? [])
    if (files.length > 0 && ready && !locked) void uploadFiles(files)
  }

  const removeSource = (id: string): void => {
    setPending(pendingRef.current.filter((source) => source.id !== id))
    setError(null)
  }

  const applySuccess = (payload: ImportResult, requestId: string, clearPending: boolean): void => {
    setResult(payload)
    if (clearPending) setPending([])
    setRetry((current) => (current?.requestId === requestId ? null : current))
    setError(null)
    setSelectedId(payload.sources[0]?.batchId ?? null)
    setDetailOffset(0)
    setBatchOffset(0)
    refresh()
  }

  const submittedSources = (): RetryState['sources'] =>
    pendingRef.current.map((source) => ({ kind: source.kind, name: source.name, stagingId: source.stagingId }))

  /** 发出一次提交；返回是否拿到了确定结果（结果未知时由界面给出重试入口）。 */
  const send = async (
    requestId: string,
    sources: RetryState['sources'],
    clearPending: boolean,
  ): Promise<boolean> => {
    if (busy || uploadActive.current) return false
    setBusy(true)
    setError(null)
    try {
      if (retry !== null && retry.requestId === requestId) {
        // 第一次可能已经提交：先按原身份查回执，查到就直接读回，不再发一次。
        const receipt = await api.fetchReceipt(requestId).catch(() => null)
        if (receipt !== null) {
          if (alive.current) applySuccess(api.readImportResult(receipt.result), requestId, clearPending)
          return true
        }
      }
      const response = await api.execute(requestId, { name: 'import.submit', input: { sources } })
      if (!alive.current) return true
      applySuccess(api.readImportResult(response.result), requestId, clearPending)
      return true
    } catch (cause) {
      if (!alive.current) return false
      if (cause instanceof api.ApiFailure && cause.rejected) {
        setRetry(null)
        setError(`${cause.message}（${cause.code}）`)
        refresh()
      } else {
        const reason =
          cause instanceof api.ApiFailure && (cause.status === 401 || cause.status === 403)
            ? '宿主拒绝了这次请求（可能需要重新登录），目前不确定它是否已经提交。'
            : `结果未知：${messageOf(cause)}。`
        setRetry({ requestId, sources, clearPending })
        setError(
          `${reason}这次提交的 ${sources.length} 个来源已锁定；` +
            '点「用原 requestId 重试」会先查回执，查不到再按当时的来源续跑。',
        )
      }
      return false
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const submit = async (): Promise<void> => {
    // 结果未知时只按首次提交的快照重试：来源此时已锁定，编辑过的列表不会混进原 requestId。
    const sources = retry?.sources ?? submittedSources()
    if (sources.length === 0) return
    await send(retry?.requestId ?? crypto.randomUUID(), sources, retry?.clearPending ?? true)
  }

  /** 明确提交草稿：把它作为文本来源走同一条导入链，只有这次提交会发布候选。 */
  const submitDraft = async (body: string): Promise<boolean> => {
    if (busy || uploadActive.current || locked) {
      throw new Error('先把上一个提交的结果处理完（重试或改用新来源），再提交草稿。')
    }
    uploadActive.current = true
    setUploading({ done: 0, total: 1 })
    const staged = await api.stageFile(TEXT_SOURCE_NAME, 'text', new Blob([body], { type: 'text/plain' })).finally(() => {
      uploadActive.current = false
      if (alive.current) setUploading(null)
    })
    if (!alive.current) return false
    return send(crypto.randomUUID(), [{ kind: 'text', name: TEXT_SOURCE_NAME, stagingId: staged.stagingId }], false)
  }

  const resume = async (request: ImportRequest): Promise<void> => {
    if (busy || uploadActive.current) return
    setBusy(true)
    setError(null)
    try {
      const response = await api.execute(request.requestId, {
        name: 'import.submit',
        input: {
          sources: request.sources.map((source) => ({
            kind: source.kind as SourceKind,
            name: source.name,
            stagingId: source.stagingId,
          })),
        },
      })
      if (alive.current) {
        const clearPending = retry?.requestId === request.requestId && retry.clearPending
        applySuccess(api.readImportResult(response.result), request.requestId, clearPending)
      }
    } catch (cause) {
      if (alive.current) {
        setError(`继续 ${request.requestId} 失败：${messageOf(cause)}`)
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
    if (resolveBusy) return
    setResolveBusy(true)
    setResolveError(null)
    setActionNotice(null)
    try {
      const command =
        action === 'retry'
          ? { name: 'import.retry', input: { batchId } }
          : { name: 'import.resolve', input: { batchId, ...choice } }
      const response = await api.execute(requestId, command)
      const outcome = api.readActionOutcome(response.result)
      if (!alive.current) return
      setPendingAction(null)
      setSelectedId(batchId)
      setDetailOffset(0)
      setActionNotice(
        outcome.outcome === 'awaiting'
          ? `还在等你的选择：${outcome.nextStep}`
          : `${statusStyle(outcome.batch.status).label}：${outcome.nextStep}`,
      )
      refresh()
    } catch (cause) {
      if (!alive.current) return
      if (cause instanceof api.ApiFailure && cause.rejected) {
        setPendingAction(null)
        setResolveError(`${cause.message}（${cause.code}）`)
        refresh()
      } else {
        setPendingAction({ requestId, batchId, mode: action, choice })
        setResolveError(
          `结果未知：${messageOf(cause)}。可以按原 requestId 重试这次确认，不会重复发布。`,
        )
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

  const openBatch = (batchId: string): void => {
    setSelectedId(batchId)
    setDetailOffset(0)
  }

  const selected = detail
  const recognizedInSelection = selected !== null && selected.counts.recognized > 0
  const stockRange = selected === null ? '' : `${selected.offset + 1}–${selected.offset + selected.stocks.length} 行 / 共 ${selected.stockTotal} 行`
  const selection = selected?.selection ?? null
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

      <div className="ds-import-columns">
        <div style={stack}>
          <section className="ds-import-entry" style={card}>
            <div style={cardHeader}>
              <h2>选择导入方式</h2>
            </div>
            <div className="ds-import-modes" role="group" aria-label="导入方式">
              <button type="button" aria-pressed={mode === 'link'} onClick={() => setMode('link')}>
                链接
              </button>
              <button type="button" aria-pressed={mode === 'file'} onClick={() => setMode('file')}>
                文件
              </button>
              <button type="button" aria-pressed={mode === 'text'} onClick={() => setMode('text')}>
                粘贴文本
              </button>
            </div>

            {mode === 'file' ? (
              <>
                <div
                  className="ds-import-drop" style={dropZone(dragging)}
                  onDragOver={(event) => {
                    event.preventDefault()
                    setDragging(true)
                  }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={onDrop}
                >
                  把 CSV / 文本 / XLSX 文件拖到这里，或点下面的按钮选择
                </div>
                <input
                  ref={fileInput}
                  type="file"
                  accept=".csv,.tsv,.txt,.xlsx,.xlsm,text/csv,text/plain,text/tab-separated-values"
                  multiple
                  style={{ display: 'none' }}
                  onChange={onFilesPicked}
                />
                <div style={row}>
                  <button
                    type="button"
                    style={button(false)}
                    disabled={uploadRefDisabled()}
                    onClick={() => fileInput.current?.click()}
                  >
                    选择文件
                  </button>
                  <span style={note}>
                    {uploading !== null
                      ? `正在上传 ${uploading.done + 1}/${uploading.total}…`
                      : locked
                        ? '上一次提交的来源已锁定：重试会按当时那份来源续跑'
                        : '支持 CSV/TSV、UTF-8 与 GBK 文本、XLSX（多工作表或多代码列时在批次内选择）'}
                  </span>
                </div>
              </>
            ) : null}

            {mode === 'text' ? (
              <>
                <textarea
                  value={textInput}
                  onChange={(event) => setTextInput(event.target.value)}
                  spellCheck={false}
                  rows={6}
                  aria-label="粘贴文本"
                  placeholder={'每行一个代码，或粘贴整张表格：\n000001\n600519'}
                  style={textareaStyle}
                />
                <div style={row}>
                  <button
                    type="button"
                    style={button(false)}
                    disabled={uploadRefDisabled() || textInput.trim() === ''}
                    onClick={() => void addTextSource()}
                  >
                    加入待提交
                  </button>
                  <span style={note}>纯代码文本不会在正文里猜代码；粘贴表格会按列识别。</span>
                </div>
              </>
            ) : null}

            {mode === 'link' ? (
              <>
                <input
                  type="text"
                  value={linkInput}
                  onChange={(event) => setLinkInput(event.target.value)}
                  aria-label="链接地址"
                  placeholder="https://www.iwencai.com/screener/result?w=…"
                  style={inputStyle}
                />
                <div style={row}>
                  <button
                    type="button"
                    style={button(false)}
                    disabled={uploadRefDisabled() || linkInput.trim() === ''}
                    onClick={() => void addLinkSource()}
                  >
                    加入待提交
                  </button>
                  <span style={note}>
                    链接会按原样保留；问财结果的完整读取与一键交接在「问财」页签。提交后仍可在批次里补录这次结果里的代码。
                  </span>
                </div>
              </>
            ) : null}

            {pending.length === 0 ? (
              <span style={note}>还没有待提交的来源。选择文件、粘贴文本或加入链接后会列在这里，可以逐项移除。</span>
            ) : (
              <ul style={list}>
                {pending.map((source) => (
                  <li key={source.id} style={{ ...row, justifyContent: 'space-between' }}>
                    <span style={row}>
                      <span style={badge('idle')}>{kindLabel(source.kind)}</span>
                      <span style={{ ...mono, fontSize: '12px' }}>{source.name}</span>
                    </span>
                    <span style={row}>
                      <span style={note}>{formatSize(source.size)}</span>
                      <button type="button" style={button(false, true)} disabled={locked} onClick={() => removeSource(source.id)}>
                        移除
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            )}

            <div className="ds-submit-row" style={row}>
              <button
                type="button"
                style={button(false)}
                disabled={busy || uploading !== null || (retry === null && pending.length === 0)}
                onClick={() => {
                  if (retry?.clearPending ?? true) setPending([])
                  setRetry(null)
                  setError(null)
                }}
              >
                {retry === null ? '清空待提交' : '改用新来源重新提交'}
              </button>
              <button
                type="button"
                style={button(true)}
                disabled={!ready || busy || uploading !== null || (retry === null && pending.length === 0)}
                onClick={() => void submit()}
              >
                {retry === null
                  ? `提交导入（${pending.length} 个来源）`
                  : `用原 requestId 重试（${retry.sources.length} 个来源）`}
              </button>
            </div>
            {retry === null ? null : (
              <span style={note}>
                上一次提交没有拿到确定结果：requestId {retry.requestId}，共 {retry.sources.length} 个来源。
                重试会先查这份回执，查不到再按当时的来源续跑；要换来源，点「改用新来源重新提交」。
              </span>
            )}
            {error === null ? null : (
              <p style={errorText}>
                {error}{' '}
                <button type="button" style={textButton} disabled={busy || !ready}
                  onClick={() => { setError(null); refresh() }}>
                  重新读取
                </button>
              </p>
            )}
          </section>

          {unfinished.length === 0 ? null : (
            <section style={card}>
              <div style={cardHeader}>
                <span style={cardTitle}>未完成的提交</span>
                <span style={badge('warn')}>{unfinished.length} 个</span>
              </div>
              <span style={note}>这些请求已经受理，但还有来源没有结束；继续会沿用原 requestId 和导入日。</span>
              <ul style={list}>
                {unfinished.map((entry) => {
                  const left = entry.sources.filter((source) => source.batchId === null).length
                  return (
                    <li key={entry.requestId} style={{ ...listItem(false), flexWrap: 'wrap', alignItems: 'flex-start' }}>
                      <div style={{ ...stack, gap: '4px', flex: 1, minWidth: 0 }}>
                        <div style={row}>
                          <span style={{ ...mono, fontSize: '11px' }}>{entry.requestId}</span>
                          <span style={note}>导入日 {entry.importDate}</span>
                          <span style={note}>{left} 个来源未结束</span>
                        </div>
                        <ul style={list}>
                          {entry.sources.map((source) => {
                            const tone = source.status === 'unfinished' ? null : statusStyle(source.status)
                            return (
                              <li
                                key={source.position}
                                style={{ ...row, justifyContent: 'space-between', gap: '6px' }}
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
                      <button type="button" style={button(false)} disabled={busy || uploading !== null} onClick={() => void resume(entry)}>
                        继续
                      </button>
                    </li>
                  )
                })}
              </ul>
            </section>
          )}

          <section aria-label="导入历史" style={card}>
            <div style={cardHeader}>
              <h2 className="ds-import-heading">最近导入记录</h2>
              {batchTotal === 0 ? null : <span style={note}>共 {batchTotal} 个</span>}
            </div>
            {batches.length === 0 ? (
              <span style={note}>还没有导入记录。提交一个来源后，这里会列出每个来源的批次结果。</span>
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
                        onClick={() => openBatch(batch.batchId)}
                      >
                        <span style={badge(tone.tone)}>{tone.label}</span>
                        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {batch.name}
                        </span>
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
          <ImportDraft
            active={props.active}
            refreshToken={reloadToken}
            submitBlocked={busy || locked || uploading !== null || !ready}
            onSubmitDraft={submitDraft}
              onPrefillBlocked={props.onPrefillBlocked}
          />
        </div>

        <div style={stack}>
          {result === null ? null : (
            <details className="ds-import-receipt" style={card} key={result.requestId} open={result.sources.length > 1}>
              <summary>
                <span style={cardTitle}>本次提交结果</span>
                <span style={badge('ok')}>回执 {result.complete ? '已提交' : '部分完成'}</span>
                <span style={note}>导入日 {result.importDate}</span>
              </summary>
              <span style={note}>requestId {result.requestId}</span>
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
                        onClick={() => openBatch(source.batchId)}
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
            <section style={card}>
              <h2 className="ds-import-heading">本次导入结果</h2>
              <span style={note}>选中一个批次后，这里会显示导入日、新增/合并/重新归类/跳过数量与逐股明细。</span>
            </section>
          ) : (
            <section className="ds-import-result" style={card} aria-label="批次导入结果">
              <div className="ds-import-result-header" style={cardHeader}>
                <h2 className="ds-import-heading">本次导入结果</h2>
                <span style={badge(statusStyle(selected.status).tone)}>{statusStyle(selected.status).label}</span>
                <span className="ds-import-result-source" data-import-batch-name style={note}>{selected.name}</span>
                <button type="button" style={button(true)} disabled={!recognizedInSelection} onClick={props.onStartClassification}>
                  开始归类
                </button>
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
              <span style={note}>{countsLine(selected.counts)}</span>
              <dl className="ds-import-metrics">
                {([
                  ['来源总数', selected.counts.declared ?? '—'], ['解析条数', selected.counts.parsed],
                  ['去重股票', selected.counts.unique], ['识别股票', selected.counts.recognized],
                  ['跳过', selected.counts.skipped], ['新增候选项', selected.counts.new],
                  ['合并候选项', selected.counts.merged], ['重新归类', selected.counts.reopened],
                  ['导入日', selected.importDate],
                ] as const).map(([label, value]) => (
                  <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
                ))}
              </dl>
              <div style={row}>
                {selected.retryable ? (
                  <button
                    type="button"
                    style={button(false)}
                    disabled={resolveBusy}
                    onClick={() => void runAction('retry', selected.batchId, {})}
                  >
                    从原件重试
                  </button>
                ) : null}
                {selected.sourceRef === '' ? null : (
                  <span style={note}>
                    {selected.error !== null && ARCHIVE_PROBLEMS.has(selected.error.code)
                      ? `原件不可用（${selected.error.code}）：见上方原因与下一步`
                      : `原件已保存（${selected.sourceRef}）`}
                  </span>
                )}
              </div>
              <span style={note}>
                {kindLabel(selected.kind)} · 受理于 {formatStamp(selected.receivedAt)} · 读取方式：{readAsLine(selected.readAs)} · 原件摘要 {selected.sourceDigest.slice(0, 12)}…
              </span>

              {selection === null ? null : (
                <div style={{ ...stack, gap: '6px', borderTop: `1px solid ${color.border}`, paddingTop: '8px' }}>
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
                              disabled={resolveBusy}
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
                              disabled={resolveBusy || supplement.trim() === ''}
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

              {actionNotice === null ? null : <span style={note}>{actionNotice}</span>}
              {resolveError === null ? null : <p style={errorText}>{resolveError}</p>}
              {pendingAction === null ? null : (
                <div style={row}>
                  <button
                    type="button"
                    style={button(false)}
                    disabled={resolveBusy}
                    onClick={() =>
                      void runAction(pendingAction.mode, pendingAction.batchId, pendingAction.choice, pendingAction.requestId)
                    }
                  >
                    用原 requestId 重试这次确认
                  </button>
                  <span style={note}>requestId {pendingAction.requestId}</span>
                </div>
              )}

              {selected.detailAvailable ? (
                <>
                  <div className="ds-import-stock-table"><table style={table} aria-label="导入明细">
                    <thead>
                      <tr>
                        <th style={th}>位置</th>
                        <th style={th}>股票名称</th>
                        <th style={th}>股票代码</th>
                        <th style={th}>导入结果</th>
                        <th style={th}>备注</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selected.stocks.map((stock: ImportStockRow) => (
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
                      disabled={selected.offset === 0}
                      onClick={() => setDetailOffset((value) => Math.max(0, value - STOCK_PAGE))}
                    >
                      上一页
                    </button>
                    <button
                      type="button"
                      style={button(false)}
                      disabled={selected.offset + selected.stocks.length >= selected.stockTotal}
                      onClick={() => setDetailOffset((value) => value + STOCK_PAGE)}
                    >
                      下一页
                    </button>
                    <span style={note}>{stockRange}</span>
                  </div>
                </>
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
      </div>
    </div>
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

const inputStyle: React.CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  fontSize: '12px',
  padding: '6px 8px',
  borderRadius: '8px',
  border: `1px solid ${color.border}`,
  background: 'transparent',
  color: 'inherit',
}

/**
 * 导入工作区：左边提交来源与最近批次，右边展示选中批次的结果。
 *
 * 提交后停在结果页（不强制跳走），由用户点「开始归类」进入候选队列；
 * 传输失败时保留这次提交的 requestId 与来源，按钮变成「用原 requestId 重试」。
 * @module client/import-workspace
 */

import * as React from 'react'

import {
  MAX_SOURCES,
  type ImportBatchDetail,
  type ImportBatchSummary,
  type ImportRequest,
  type ImportResult,
  type ImportStockRow,
  type StatusPayload,
} from '../contracts/api.ts'
import * as api from './api.ts'
import { messageOf } from './error.ts'
import { effectLabel, outcomeLabel, statusStyle } from './labels.ts'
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
  th,
} from './theme.ts'

/** 逐股明细一页的行数（与 Python 侧默认值一致）。 */
const STOCK_PAGE = 100

/** 最近批次一页的条数。 */
const BATCH_PAGE = 20

/** 原件不可用的错误码：这些批次没有原件，不能显示「原件已保存」。 */
const ARCHIVE_PROBLEMS = new Set(['source-missing', 'source-corrupt', 'source-unreadable'])

/** 待提交的一份来源：文件已上传到插件的数据目录。 */
interface PendingSource {
  id: string
  name: string
  kind: 'csv'
  stagingId: string
  size: number
}

/** 已经发出去的一次提交（结果未知时锁住，重试只按这份快照续跑）。 */
interface RetryState {
  requestId: string
  sources: { kind: 'csv'; name: string; stagingId: string }[]
}

export interface ImportWorkspaceProps {
  status: StatusPayload | null
  active: boolean
  onReloadStatus: () => Promise<void>
  onStartClassification: () => void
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

/** 把实际读法写成一句话：来源是按什么编码、分隔符和代码列读出来的。 */
function readAsLine(readAs: Record<string, string>): string {
  const parts: string[] = []
  if (readAs.encoding) parts.push(readAs.encoding.toUpperCase())
  if (readAs.delimiter) parts.push(`分隔符「${readAs.delimiter === '\t' ? '制表符' : readAs.delimiter}」`)
  if (readAs.code_column) parts.push(`代码列「${readAs.code_column}」`)
  if (readAs.has_header === 'true') parts.push('有表头')
  return parts.length === 0 ? '没有解析记录（来源未读出）' : parts.join(' · ')
}

function isCsvName(name: string): boolean {
  return /\.(csv|tsv)$/i.test(name)
}

/** 导入工作区。 */
export function ImportWorkspace(props: ImportWorkspaceProps): React.ReactElement {
  const ready = props.status?.ready === true
  const [pending, setPendingState] = React.useState<PendingSource[]>([])
  // 已选来源的当前值：分两次选文件时要按它算剩余名额，不能按首次渲染时的空列表算。
  const pendingRef = React.useRef<PendingSource[]>([])
  // 在 React 更新按钮状态前也要挡住新的选文件、拖放和提交。
  const uploadActive = React.useRef(false)
  const setPending = React.useCallback((next: PendingSource[]): void => {
    pendingRef.current = next
    setPendingState(next)
  }, [])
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
  const fileInput = React.useRef<HTMLInputElement | null>(null)
  const alive = React.useRef(true)
  // 结果未知时来源已锁定：编辑过的列表不能混进原来那个 requestId。
  const locked = retry !== null

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  // 读最近批次与未完成请求；已经选中批次时不抢用户的选择。
  React.useEffect(() => {
    if (!ready) return undefined
    let active = true
    void (async () => {
      try {
        const [listed, requests] = await Promise.all([api.listBatches(BATCH_PAGE, batchOffset), api.listRequests()])
        if (!active) return
        setBatches(listed.batches)
        setBatchTotal(listed.total)
        setBatchesFrom(listed.offset)
        setUnfinished(requests.requests)
        setSelectedId((current) => current ?? listed.batches[0]?.batchId ?? null)
      } catch (cause) {
        if (active) setError(messageOf(cause))
      }
    })()
    return () => {
      active = false
    }
  }, [ready, reloadToken, batchOffset])

  // 选中批次 / 翻页 / 刷新后读取明细。
  React.useEffect(() => {
    if (selectedId === null) {
      setDetail(null)
      return undefined
    }
    let active = true
    void (async () => {
      try {
        const loaded = await api.fetchBatch(selectedId, STOCK_PAGE, detailOffset)
        if (active) setDetail(loaded)
      } catch (cause) {
        if (active) {
          setDetail(null)
          setError(messageOf(cause))
        }
      }
    })()
    return () => {
      active = false
    }
  }, [selectedId, detailOffset, reloadToken])

  const refresh = React.useCallback(() => setReloadToken((value) => value + 1), [])

  const uploadFiles = React.useCallback(async (files: File[]) => {
    if (uploadActive.current) {
      setError('请等当前文件上传完成，再添加其他来源。')
      return
    }
    const csvFiles = files.filter((file) => isCsvName(file.name))
    const rejected = files.length - csvFiles.length
    const room = Math.max(0, MAX_SOURCES - pendingRef.current.length)
    const accepted = csvFiles.slice(0, room)
    const overflow = csvFiles.length - accepted.length
    const skipped: string[] = []
    if (rejected > 0) skipped.push(`跳过 ${rejected} 个非 CSV 文件`)
    if (overflow > 0) skipped.push(`一次最多 ${MAX_SOURCES} 个来源，忽略 ${overflow} 个`)
    if (skipped.length > 0) setError(`已${skipped.join('；')}`)
    if (accepted.length === 0) return
    if (skipped.length === 0) setError(null)
    uploadActive.current = true
    try {
      for (let index = 0; index < accepted.length; index += 1) {
        const file = accepted[index]!
        setUploading({ done: index, total: accepted.length })
        try {
          const staged = await api.stageFile(file.name, file)
          if (!alive.current) return
          setPending([
            ...pendingRef.current,
            { id: staged.stagingId, name: staged.name, kind: 'csv', stagingId: staged.stagingId, size: staged.size },
          ])
        } catch (cause) {
          if (alive.current) {
            setError(`上传 ${file.name} 失败：${messageOf(cause)}；可以重新选择文件再试`)
          }
          break
        }
      }
    } finally {
      uploadActive.current = false
      if (alive.current) setUploading(null)
    }
  }, [setPending])

  const onFilesPicked = (event: React.ChangeEvent<HTMLInputElement>): void => {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (files.length > 0 && ready && !busy && !locked) void uploadFiles(files)
  }

  const onDrop = (event: React.DragEvent<HTMLDivElement>): void => {
    event.preventDefault()
    setDragging(false)
    const files = Array.from(event.dataTransfer?.files ?? [])
    if (files.length > 0 && ready && !busy && !locked) void uploadFiles(files)
  }

  const removeSource = (id: string): void => {
    setPending(pendingRef.current.filter((source) => source.id !== id))
    setError(null)
  }

  const applySuccess = (payload: ImportResult, clearDraft: boolean): void => {
    setResult(payload)
    if (clearDraft) {
      setPending([])
      setRetry(null)
    }
    setError(null)
    setSelectedId(payload.sources[0]?.batchId ?? null)
    setDetailOffset(0)
    setBatchOffset(0)
    refresh()
  }

  const submittedSources = (): RetryState['sources'] =>
    pendingRef.current.map((source) => ({ kind: source.kind, name: source.name, stagingId: source.stagingId }))

  const submit = async (): Promise<void> => {
    if (busy || uploadActive.current) return
    // 结果未知时只按首次提交的快照重试：来源此时已锁定，编辑过的列表不会混进原 requestId。
    const sources = retry?.sources ?? submittedSources()
    if (sources.length === 0) return
    const requestId = retry?.requestId ?? crypto.randomUUID()
    setBusy(true)
    setError(null)
    try {
      if (retry !== null) {
        // 第一次可能已经提交：先按原身份查回执，查到就直接读回，不再发一次。
        const receipt = await api.fetchReceipt(retry.requestId).catch(() => null)
        if (receipt !== null) {
          if (alive.current) applySuccess(api.readImportResult(receipt.result), true)
          return
        }
      }
      const response = await api.execute(requestId, { name: 'import.submit', input: { sources } })
      if (!alive.current) return
      applySuccess(api.readImportResult(response.result), true)
    } catch (cause) {
      if (!alive.current) return
      if (cause instanceof api.ApiFailure && cause.rejected) {
        setRetry(null)
        setError(`${cause.message}（${cause.code}）`)
        refresh()
      } else {
        const reason =
          cause instanceof api.ApiFailure && (cause.status === 401 || cause.status === 403)
            ? '宿主拒绝了这次请求（可能需要重新登录），目前不确定它是否已经提交。'
            : `结果未知：${messageOf(cause)}。`
        setRetry({ requestId, sources })
        setError(
          `${reason}这次提交的 ${sources.length} 个来源已锁定；` +
            '点「用原 requestId 重试」会先查回执，查不到再按当时的来源续跑。',
        )
      }
    } finally {
      if (alive.current) setBusy(false)
    }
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
            kind: source.kind,
            name: source.name,
            stagingId: source.stagingId,
          })),
        },
      })
      if (alive.current) applySuccess(api.readImportResult(response.result), retry?.requestId === request.requestId)
    } catch (cause) {
      if (alive.current) {
        setError(`继续 ${request.requestId} 失败：${messageOf(cause)}`)
      }
    } finally {
      if (alive.current) setBusy(false)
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

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '12px', alignItems: 'start' }}>
        <div style={stack}>
          <section style={card}>
            <div style={cardHeader}>
              <span style={cardTitle}>提交来源</span>
              <span style={note}>每个文件独立成批</span>
            </div>
            <div
              style={dropZone(dragging)}
              onDragOver={(event) => {
                event.preventDefault()
                setDragging(true)
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
            >
              把 CSV 文件拖到这里，或点下面的按钮选择
            </div>
            <input
              ref={fileInput}
              type="file"
              accept=".csv,.tsv,text/csv,text/tab-separated-values"
              multiple
              style={{ display: 'none' }}
              onChange={onFilesPicked}
            />
            <div style={row}>
              <button
                type="button"
                style={button(false)}
                disabled={!ready || busy || locked || uploading !== null}
                onClick={() => fileInput.current?.click()}
              >
                选择 CSV 文件
              </button>
              <span style={note}>
                {uploading !== null
                  ? `正在上传 ${uploading.done + 1}/${uploading.total}…`
                  : locked
                    ? '上一次提交的来源已锁定：重试会按当时那份来源续跑'
                    : '支持 UTF-8、UTF-8 BOM 与 GBK，逗号/分号/制表符/竖线分隔'}
              </span>
            </div>

            {pending.length === 0 ? (
              <span style={note}>还没有待提交的来源。选择或拖入 CSV 后会列在这里，可以逐项移除。</span>
            ) : (
              <ul style={list}>
                {pending.map((source) => (
                  <li key={source.id} style={{ ...row, justifyContent: 'space-between' }}>
                    <span style={{ ...mono, fontSize: '12px' }}>{source.name}</span>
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

            <div style={row}>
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
              <button
                type="button"
                style={button(false)}
                disabled={busy || uploading !== null || (retry === null && pending.length === 0)}
                onClick={() => {
                  setPending([])
                  setRetry(null)
                  setError(null)
                }}
              >
                {retry === null ? '清空待提交' : '改用新来源重新提交'}
              </button>
            </div>
            {retry === null ? null : (
              <span style={note}>
                上一次提交没有拿到确定结果：requestId {retry.requestId}，共 {retry.sources.length} 个来源。
                重试会先查这份回执，查不到再按当时的来源续跑；要换来源，点「改用新来源重新提交」。
              </span>
            )}
            {error === null ? null : <p style={errorText}>{error}</p>}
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

          <section style={card}>
            <div style={cardHeader}>
              <span style={cardTitle}>最近导入批次</span>
              {batchTotal === 0 ? null : <span style={note}>共 {batchTotal} 个</span>}
            </div>
            {batches.length === 0 ? (
              <span style={note}>还没有导入记录。提交一个 CSV 来源后，这里会列出每个来源的批次结果。</span>
            ) : (
              <ul style={list}>
                {batches.map((batch) => {
                  const tone = statusStyle(batch.status)
                  return (
                    <li key={batch.batchId}>
                      <button type="button" style={listItem(batch.batchId === selectedId)} onClick={() => openBatch(batch.batchId)}>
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
        </div>

        <div style={stack}>
          {result === null ? null : (
            <section style={card}>
              <div style={cardHeader}>
                <span style={cardTitle}>本次提交结果</span>
                <span style={badge('ok')}>回执 {result.complete ? '已提交' : '部分完成'}</span>
                <span style={note}>导入日 {result.importDate}</span>
              </div>
              <span style={note}>requestId {result.requestId}</span>
              <span style={note}>{result.nextStep}</span>
              <ul style={list}>
                {result.sources.map((source) => {
                  const tone = statusStyle(source.status)
                  return (
                    <li key={source.batchId}>
                      <button type="button" style={listItem(source.batchId === selectedId)} onClick={() => openBatch(source.batchId)}>
                        <span style={note}>{source.position + 1}.</span>
                        <span style={badge(tone.tone)}>{tone.label}</span>
                        <span style={{ flex: 1, minWidth: 0 }}>{source.name}</span>
                        <span style={note}>{countsLine(source.counts)}</span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            </section>
          )}

          {selected === null ? (
            <section style={card}>
              <span style={note}>选中一个批次后，这里会显示导入日、新增/合并/重新归类/跳过数量与逐股明细。</span>
            </section>
          ) : (
            <section style={card}>
              <div style={cardHeader}>
                <span style={cardTitle}>{selected.name}</span>
                <span style={badge(statusStyle(selected.status).tone)}>{statusStyle(selected.status).label}</span>
                <span style={note}>导入日 {selected.importDate}</span>
                <span style={note}>受理于 {formatStamp(selected.receivedAt)}</span>
              </div>
              <span style={note}>{selected.nextStep}</span>
              {selected.error === null ? null : (
                <p style={errorText}>
                  {selected.error.code}：{selected.error.message}
                </p>
              )}
              <span style={note}>{countsLine(selected.counts)}</span>
              <span style={note}>
                读取方式：{readAsLine(selected.readAs)} · 原件摘要 {selected.sourceDigest.slice(0, 12)}…
              </span>
              <div style={row}>
                <button
                  type="button"
                  style={button(true)}
                  disabled={!recognizedInSelection}
                  onClick={props.onStartClassification}
                >
                  开始归类
                </button>
                <button type="button" style={button(false)} disabled={busy} onClick={refresh}>
                  刷新结果
                </button>
                {selected.sourceRef === '' ? null : (
                  <span style={note}>
                    {selected.error !== null && ARCHIVE_PROBLEMS.has(selected.error.code)
                      ? `原件不可用（${selected.error.code}）：见上方原因与下一步`
                      : `原件已保存（${selected.sourceRef}）`}
                  </span>
                )}
              </div>

              {selected.detailAvailable ? (
                <>
                  <table style={table}>
                    <thead>
                      <tr>
                        <th style={th}>位置</th>
                        <th style={th}>原始代码</th>
                        <th style={th}>代码</th>
                        <th style={th}>名称</th>
                        <th style={th}>结果</th>
                        <th style={th}>影响</th>
                        <th style={th}>说明</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selected.stocks.map((stock: ImportStockRow) => (
                        <tr key={`${stock.label}-${stock.rawCode}-${stock.outcome}`}>
                          <td style={td}>{stock.label}</td>
                          <td style={{ ...td, ...mono }}>{stock.rawCode}</td>
                          <td style={{ ...td, ...mono }}>{stock.code ?? stock.normalizedCode}</td>
                          <td style={td}>{stock.name === '' ? '—' : stock.name}</td>
                          <td style={td}>{outcomeLabel(stock.outcome)}</td>
                          <td style={td}>{effectLabel(stock.effect)}</td>
                          <td style={{ ...td, color: color.muted }}>{stock.reason ?? ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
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
                <span style={note}>这个批次没有逐股明细：{selected.counts.parsed === 0 ? '来源没有解析出任何代码。' : '没有可显示的代码行。'}</span>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  )
}

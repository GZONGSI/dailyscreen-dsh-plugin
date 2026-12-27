import * as React from 'react'
import type { ImportBatchDetail, SecurityEvidencePage, SecurityRecords } from '../contracts/api.ts'
import { fetchBatch, fetchSecurityRecords } from './api.ts'
import { renderBatchStocks, ImportMetrics } from './batch-details.tsx'
import { messageOf } from './error.ts'
import { DetailIcon } from './icons.tsx'
import { WENCAI_SOURCE_LABEL } from '../contracts/wencai.ts'
import { kindLabel } from './labels.ts'
import { renderPager } from './pagination.tsx'
import { formatTime } from './time.ts'
import { note, stack } from './theme.ts'

function batchKind(item: { kind: string; name: string }): string {
  if (item.kind === 'text' && (item.name === WENCAI_SOURCE_LABEL || item.name.startsWith(WENCAI_SOURCE_LABEL + ' · '))) return '问财'
  return kindLabel(item.kind)
}

export function RecordDialog({ title, children, onClose }: {
  title: string; children: React.ReactNode; onClose: () => void
}): React.ReactElement {
  const ref = React.useRef<HTMLDialogElement>(null)
  React.useEffect(() => { ref.current?.showModal() }, [])
  return <dialog ref={ref} className="ds-record-dialog" aria-label={title} onClose={event => { if (event.target === event.currentTarget) onClose() }}
    onClick={event => {
      if (event.target !== event.currentTarget) return
      const box = event.currentTarget.getBoundingClientRect()
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) {
        event.currentTarget.close()
      }
    }}>
    <header><strong>{title}</strong>
      <button className="ds-stock-menu-trigger" type="button" aria-label="关闭记录" aria-description="关闭"
        onClick={() => ref.current?.close()}><DetailIcon name="close" /></button>
    </header>
    {children}
  </dialog>
}

export function useRecordPage<T>(read: (offset: number) => Promise<T>) {
  const [offset, setOffset] = React.useState(0)
  const [retry, setRetry] = React.useState(0)
  const [page, setPage] = React.useState<T | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  React.useEffect(() => {
    let active = true
    setError(null)
    setPage(null)
    void read(offset).then(value => {
      if (active) setPage(value)
    }, cause => {
      if (active) setError(messageOf(cause))
    })
    return () => { active = false }
  }, [read, offset, retry])
  const status = error ? <div role="alert">{error} <button type="button" className="ds-detail-link"
    onClick={() => setRetry(value => value + 1)}>重试</button></div> : <span style={note}>正在读取…</span>
  return { page, status, setOffset }
}

export function BatchDialog({ id, onClose }: { id: string; onClose: () => void }): React.ReactElement {
  const read = React.useCallback((offset: number) => fetchBatch(id, 100, offset), [id])
  const { page, status, setOffset } = useRecordPage<ImportBatchDetail>(read)
  return <RecordDialog title="导入批次详情" onClose={onClose}>
    {page === null ? status : <div style={stack}>
      <strong style={{ overflowWrap: 'anywhere' }}>{page.name}</strong>
      <span style={note}>{batchKind(page)} · {formatTime(page.receivedAt)}</span>
      <ImportMetrics batch={page} />
      {renderBatchStocks(page, setOffset)}
    </div>}
  </RecordDialog>
}

type Stock = Pick<SecurityEvidencePage, 'firstSelectedOn' | 'lastSelectedOn' | 'sourceCount'> & { securityId: string }

export function SecurityRecordsView({ stock, records }: {
  stock: Stock; records: 'imports' | 'observation'
}): React.ReactElement {
  const [batch, setBatch] = React.useState<string | null>(null)
  const read = React.useCallback((offset: number) => fetchSecurityRecords(stock.securityId, records, offset),
    // 详情回读后可能已移出再加入同一组，组列表和证券 ID 都没有变化。
    [stock, records])
  const { page, status, setOffset } = useRecordPage<SecurityRecords>(read)
  if (!page) return status
  const imports = 'days' in page
  return <div className="ds-records">
    {imports ? <>
      <dl className="ds-record-summary">
        <div><dt>首次导入</dt><dd>{stock.firstSelectedOn ?? '—'}</dd></div>
        <div><dt>最近导入</dt><dd>{stock.lastSelectedOn ?? '—'}</dd></div>
        <div><dt>导入天数</dt><dd>{page.total} 天</dd></div>
        <div><dt>导入批次</dt><dd>{stock.sourceCount} 批</dd></div>
      </dl>
      {page.days.map(day => <section key={day.date}>
        <header><strong>{day.date}</strong><span style={note}>{day.batches.length} 批</span></header>
        {day.batches.map(item => <button key={item.batchId} type="button" className="ds-record-batch"
          aria-haspopup="dialog" aria-description={item.name} onClick={() => setBatch(item.batchId)}>
          <span>{batchKind(item)}</span>
          <span>{item.name.replace(/^问财结果 · /, '') || '未命名批次'}</span>
          <time>{formatTime(item.receivedAt).slice(11)}</time><span aria-hidden="true">›</span>
        </button>)}
      </section>)}
      {batch && <BatchDialog id={batch} onClose={() => setBatch(null)} />}
    </> : <>
      <header><strong>观察记录</strong><span style={note}>{page.total} 条</span></header>
      {page.changes.map((change, index) => (
        <div key={index} className="ds-record-change" data-boundary={change.cycleStart || undefined}>
          <time>{formatTime(change.at)}</time>
          <div>
            {change.left.length > 0 && <div>移出「{change.left.join('」、「')}」{change.deleted && '（观察组已删除）'}</div>}
            {change.joined.length > 0 && <div>加入「{change.joined.join('」、「')}」{change.legacy && '（历史补录）'}</div>}
          </div>
        </div>
      ))}
    </>}
    {page.total === 0 && <span style={note}>{imports ? '暂无导入记录' : '暂无观察组变更'}</span>}
    {renderPager({ label: imports ? '导入日期' : '观察记录', offset: page.offset, limit: page.limit,
      total: page.total, onPage: setOffset })}
  </div>
}

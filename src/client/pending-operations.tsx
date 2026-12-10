/**
 * 待核对操作：提交后应答丢失、页面或宿主重开时，按原 requestId 找回真实结果。
 *
 * 只显示观察与恢复入口，不自动重发写操作；用户明确点「重试」才用原身份继续，
 * 因而同一请求最多产生一份业务事实。
 * @module client/pending-operations
 */

import * as React from 'react'

import type { PendingOperationView, ReceiptResponse } from '../contracts/api.ts'
import * as api from './api.ts'
import { ApiFailure } from './api.ts'

const LABELS: Record<string, string> = {
  'import.submit': '提交导入',
  'import.resolve': '确认导入批次',
  'import.retry': '重试导入批次',
  'import.draft.write': '保存代码草稿',
  'import.draft.handoff': '登记选股交接',
  'import.draft.apply': '处理选股交接',
  'candidate.act': '归类候选',
  'candidate.cleanup': '清理待归类池',
  'candidate.restart': '开始新一轮归类',
  'observation.group.create': '新建观察组',
  'observation.group.rename': '观察组改名',
  'observation.group.delete': '删除观察组',
  'observation.membership.save': '保存观察关系',
  'observation.observe': '加入观察',
  'observation.skip': '跳过候选',
  'observation.leave': '移出观察组',
  'observation.update': '保存观察位置',
  'observation.focus': '定位观察对象',
  'observation.star.set': '设置组内星标',
  'note.create': '新建笔记',
  'note.update': '修改笔记',
  'note.delete': '删除笔记',
  'market.refresh': '更新行情',
  'market.cancel': '取消行情更新',
  'monitoring.run': '运行监控评估',
  'monitoring.rule.update': '调整监控规则',
  'monitoring.review.save': '留存周期复盘',
  'monitoring.hit.view': '记录监控浏览',
  'collaboration.deliver': '交给会话',
  'collaboration.hold': '挂起会话',
  'collaboration.resume': '继续会话',
  'collaboration.conflict.choose': '裁决写入冲突',
  'collaboration.conflict.commit': '提交人工优先结果',
}

function labelOf(record: PendingOperationView): string {
  return LABELS[record.commandName] ?? record.commandName
}

function statusText(record: PendingOperationView): string {
  if (record.status === 'committed') return '已提交，可读回执'
  if (record.status === 'accepted') return '已受理，等待业务结算'
  if (record.status === 'publishing') return '导入已受理，正在逐来源发布'
  if (record.status === 'unavailable') return '待核对，暂时无法读取 Core 的结果'
  if (record.known === false) return '待核对：Core 没有这条请求的回执或受理记录'
  return '待核对：结果未知，可能尚未提交'
}

function timeText(value: string): string {
  const moment = new Date(value)
  if (Number.isNaN(moment.getTime())) return value
  return moment.toLocaleString('zh-CN', { hour12: false })
}

const styles = {
  banner: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap' as const,
    padding: '6px 12px',
    borderBottom: '1px solid var(--ds-border, #d8d8d8)',
    background: 'color-mix(in srgb, var(--ds-warn, #d18b00) 12%, transparent)',
    fontSize: 13,
  },
  panel: {
    padding: '8px 12px 12px',
    borderBottom: '1px solid var(--ds-border, #d8d8d8)',
    background: 'var(--ds-surface, #fff)',
  },
  item: {
    display: 'flex',
    gap: 8,
    alignItems: 'flex-start',
    flexWrap: 'wrap' as const,
    padding: '6px 0',
    borderTop: '1px solid var(--ds-border, #e5e5e5)',
  },
  button: {
    font: 'inherit',
    padding: '2px 8px',
    borderRadius: 4,
    border: '1px solid var(--ds-border, #c8c8c8)',
    background: 'var(--ds-surface, #fff)',
    color: 'var(--ds-ink, #172b4d)',
    cursor: 'pointer',
  },
} as const

/** 顶部待核对条：有记录才出现，可展开处理。 */
export function PendingOperationsBanner(): React.ReactElement | null {
  const [items, setItems] = React.useState<PendingOperationView[]>([])
  const [open, setOpen] = React.useState(false)
  const [busy, setBusy] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [receipt, setReceipt] = React.useState<ReceiptResponse | null>(null)
  const loading = React.useRef(false)

  const refresh = React.useCallback(async (): Promise<void> => {
    if (loading.current) return
    loading.current = true
    try {
      setItems(await api.fetchPendingOperations())
    } catch {
      // 状态读取失败不打扰业务：保留上一次列表，等下次焦点/刷新。
    } finally {
      loading.current = false
    }
  }, [])

  React.useEffect(() => {
    void refresh()
    const onFocus = (): void => { void refresh() }
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') void refresh()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [refresh])

  const recover = async (record: PendingOperationView): Promise<void> => {
    setBusy(record.requestId)
    setError(null)
    setNotice(null)
    setReceipt(null)
    try {
      if (record.status === 'committed') {
        const found = await api.fetchReceipt(record.requestId)
        if (found === null) throw new Error('暂未读到原回执，请重新读取后再核对')
        setReceipt(found)
        return
      }
      const response = await api.retryPendingOperation(record.requestId)
      if (response.status === 'conflict') {
        setNotice(`「${labelOf(record)}」仍有写入冲突，请在协作面板裁决。`)
      } else if (response.receipt === null) {
        setNotice(`「${labelOf(record)}」已受理，之后可按同一请求核对结果。`)
      } else {
        setReceipt({ ok: true, receipt: response.receipt, result: response.result })
      }
      await refresh()
      setOpen(true)
    } catch (cause) {
      setError(cause instanceof ApiFailure ? cause.message : `重试失败：${String(cause)}`)
      await refresh()
    } finally {
      setBusy(null)
    }
  }

  const dismiss = async (record: PendingOperationView): Promise<void> => {
    setBusy(record.requestId)
    setError(null)
    setReceipt(null)
    setNotice(null)
    try {
      await api.dismissPendingOperation(record.requestId)
      await refresh()
    } catch (cause) {
      setError(cause instanceof ApiFailure ? cause.message : `清理失败：${String(cause)}`)
    } finally {
      setBusy(null)
    }
  }

  if (items.length === 0) return null
  // 空列表连外层占位一起不渲染：热更新后旧样式表只有两行网格，空的第三段会吃掉
  // 1fr 行高，把当前页推到窗口最底部（Desktop 问财页出现大片空白）。
  return (
    <div className="ds-workbench-banner">
      <div style={styles.banner} role="status">
        <span>有 {items.length} 个操作需要核对：已提交而应答丢失时，可按原请求找回。</span>
        <button type="button" style={styles.button} onClick={() => setOpen((value) => !value)}>
          {open ? '收起' : '查看与核对'}
        </button>
        <button type="button" style={styles.button} onClick={() => void refresh()}>重新读取</button>
      </div>
      {open ? (
        <section style={styles.panel} aria-label="待核对操作">
          {error === null ? null : <p role="alert" style={{ color: 'var(--ds-danger, #b00020)', margin: '4px 0' }}>{error}</p>}
          {notice === null ? null : <p role="status" style={{ margin: '4px 0' }}>{notice}</p>}
          {items.map((record) => (
            <div key={record.requestId} style={styles.item}>
              <div style={{ minWidth: 220, flex: '1 1 320px' }}>
                <strong>{labelOf(record)}</strong>
                <span style={{ opacity: 0.75 }}> · {timeText(record.createdAt)}</span>
                <div>{statusText(record)}</div>
                <div style={{ opacity: 0.65, fontSize: 12, wordBreak: 'break-all' }}>requestId {record.requestId}</div>
              </div>
              <button type="button" style={styles.button} disabled={busy !== null}
                onClick={() => void recover(record)}>
                {record.status === 'committed' ? '读回结果' : '用原请求重试'}
              </button>
              <button type="button" style={styles.button} disabled={busy !== null}
                onClick={() => void dismiss(record)}>
                标记已处理
              </button>
            </div>
          ))}
          {receipt === null ? null : (
            <pre aria-label="原请求回执" style={{ maxHeight: 240, overflow: 'auto', whiteSpace: 'pre-wrap' }}>
              {JSON.stringify({ receipt: receipt.receipt, result: receipt.result }, null, 2)}
            </pre>
          )}
        </section>
      ) : null}
    </div>
  )
}

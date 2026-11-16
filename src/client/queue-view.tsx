/**
 * 候选归类工作区的入口：先核对本次导入生成的待处理候选。
 *
 * 逐股处理、筛选与「上一个／下一个」由候选归类工单补齐；这里只读，不改业务事实。
 * @module client/queue-view
 */

import * as React from 'react'

import type { QueueResponse } from '../contracts/api.ts'
import * as api from './api.ts'
import { messageOf } from './error.ts'
import { badge, button, card, cardHeader, cardTitle, errorText, mono, note, row, stack, table, td, th } from './theme.ts'

const PAGE = 50

export interface QueueViewProps {
  active: boolean
  onGoImport: () => void
}

/** 候选队列（只读）。 */
export function QueueView(props: QueueViewProps): React.ReactElement {
  const [queue, setQueue] = React.useState<QueueResponse | null>(null)
  const [offset, setOffset] = React.useState(0)
  const [error, setError] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(false)
  const alive = React.useRef(true)

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  React.useEffect(() => {
    if (!props.active) return undefined
    let current = true
    setLoading(true)
    void (async () => {
      try {
        const loaded = await api.listQueue(PAGE, offset)
        if (current && alive.current) {
          setQueue(loaded)
          setError(null)
        }
      } catch (cause) {
        if (current && alive.current) setError(messageOf(cause))
      } finally {
        if (current && alive.current) setLoading(false)
      }
    })()
    return () => {
      current = false
    }
  }, [props.active, offset])

  const total = queue?.total ?? 0
  const shown = queue?.items.length ?? 0
  const range = shown === 0 ? '' : `${offset + 1}–${offset + shown} 只 / 共 ${total} 只`

  return (
    <div style={{ display: props.active ? 'block' : 'none' }}>
      <div style={stack}>
        <section style={card}>
          <div style={cardHeader}>
            <span style={cardTitle}>候选队列</span>
            <span style={badge(total > 0 ? 'ok' : 'idle')}>{total > 0 ? `待处理 ${total} 只` : '暂无待处理候选'}</span>
            <button type="button" style={button(false)} onClick={props.onGoImport}>
              去导入
            </button>
          </div>
          <span style={note}>
            本版本先提供队列核对：同一证券同一天的来源已合并成一条每日入选。逐股处理、筛选与回看将在后续版本提供。
          </span>
          {error === null ? null : <p style={errorText}>{error}</p>}
          {loading ? <span style={note}>正在读取候选队列…</span> : null}
          {total === 0 ? (
            <span style={note}>还没有候选：先在「导入」里提交一个 CSV 来源，发布成功后这里会出现待处理候选。</span>
          ) : (
            <>
              <table style={table}>
                <thead>
                  <tr>
                    <th style={th}>队列</th>
                    <th style={th}>代码</th>
                    <th style={th}>名称</th>
                    <th style={th}>市场</th>
                    <th style={th}>最近入选</th>
                    <th style={th}>来源</th>
                    <th style={th}>状态</th>
                  </tr>
                </thead>
                <tbody>
                  {(queue?.items ?? []).map((item) => (
                    <tr key={item.candidateId}>
                      <td style={td}>{item.queueOrder}</td>
                      <td style={{ ...td, ...mono }}>{item.code}</td>
                      <td style={td}>{item.name}</td>
                      <td style={td}>{item.exchange}</td>
                      <td style={td}>{item.lastSelectedOn ?? '—'}</td>
                      <td style={td}>{item.sourceCount}</td>
                      <td style={td}>{item.state === 'pending' ? '待处理' : item.state}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div style={row}>
                <button
                  type="button"
                  style={button(false)}
                  disabled={offset === 0}
                  onClick={() => setOffset((value) => Math.max(0, value - PAGE))}
                >
                  上一页
                </button>
                <button
                  type="button"
                  style={button(false)}
                  disabled={offset + shown >= total}
                  onClick={() => setOffset((value) => value + PAGE)}
                >
                  下一页
                </button>
                <span style={note}>{range}</span>
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  )
}

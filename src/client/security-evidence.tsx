import * as React from 'react'

import type { ImportStatus, SecurityEvidencePage } from '../contracts/api.ts'
import { messageOf } from './error.ts'
import { candidateActionLabel, candidateStateName, kindLabel, statusStyle } from './labels.ts'
import { formatTime } from './time.ts'
import { button, cardTitle, color, note, row, stack, table, td, th } from './theme.ts'

function historyActor(actorId: string): string {
  switch (actorId) {
    case 'import':
      return '导入'
    case 'web-panel':
    case '':
      return '工作台'
    default:
      return actorId
  }
}

export function SecurityEvidence({ initial, readPage }: { initial: SecurityEvidencePage; readPage: (offset: number) => Promise<SecurityEvidencePage> }): React.ReactElement {
  const [loaded, setLoaded] = React.useState<{
    initial: SecurityEvidencePage
    page: SecurityEvidencePage
    loading: boolean
    error: string | null
  } | null>(null)
  const current = loaded?.initial === initial ? loaded : null
  const page = current?.page ?? initial
  const loading = current?.loading === true
  const error = current?.error ?? null
  const changePage = async (offset: number): Promise<void> => {
    const request = { initial, page, loading: true, error: null }
    setLoaded(request)
    try {
      const next = await readPage(offset)
      setLoaded((active) => active === request ? { ...request, page: next, loading: false } : active)
    } catch (cause) {
      setLoaded((active) => active === request ? { ...request, loading: false, error: messageOf(cause) } : active)
    }
  }
  return (
    <div style={stack}>
      <div style={{ overflowX: 'auto' }}>
        <div style={{ ...cardTitle, marginBottom: 4 }}>来源</div>
        <table style={table}>
          <thead>
            <tr>
              <th style={th}>批次</th>
              <th style={th}>类型</th>
              <th style={th}>导入日</th>
              <th style={th}>状态</th>
              <th style={th}>收到</th>
            </tr>
          </thead>
          <tbody>
            {page.sources.map((source) => {
              const style = statusStyle(source.status as ImportStatus)
              return (
                <tr key={source.batchId}>
                  <td style={td}>{source.name}</td>
                  <td style={td}>{kindLabel(source.kind)}</td>
                  <td style={td}>{source.importDate}</td>
                  <td style={td}>{style.label}</td>
                  <td style={td}>{formatTime(source.receivedAt)}</td>
                </tr>
              )
            })}
            {page.sources.length === 0 ? (
              <tr>
                <td style={td} colSpan={5}>
                  <span style={note}>还没有来源记录。</span>
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      <div>
        <div style={{ ...cardTitle, marginBottom: 4 }}>入选日期</div>
        <div style={note}>首次 {initial.firstSelectedOn ?? '—'} · 最近 {initial.lastSelectedOn ?? '—'}</div>
        <div style={row}>
          {page.selections.map((selection) => (
            <span key={`${selection.importDate}-${selection.batchId}`} style={{ ...note, border: `1px solid ${color.border}`, borderRadius: 999, padding: '0 8px' }} title={selection.batchId}>
              {selection.importDate}
            </span>
          ))}
          {page.selections.length === 0 ? <span style={note}>本页没有每日入选记录。</span> : null}
        </div>
      </div>

      <div style={{ overflowX: 'auto' }}>
        <div style={{ ...cardTitle, marginBottom: 4 }}>处理记录</div>
        <table style={table}>
          <thead>
            <tr>
              <th style={th}>时间</th>
              <th style={th}>动作</th>
              <th style={th}>状态变化</th>
              <th style={th}>操作者</th>
            </tr>
          </thead>
          <tbody>
            {page.history.map((entry, index) => (
              <tr key={`${entry.actedAt}-${index}`}>
                <td style={td}>{formatTime(entry.actedAt)}</td>
                <td style={td}>{candidateActionLabel(entry.action)}</td>
                <td style={td}>
                  {candidateStateName(entry.fromState)} → {candidateStateName(entry.toState)}
                </td>
                <td style={td}>{historyActor(entry.actorId)}</td>
              </tr>
            ))}
            {page.history.length === 0 ? (
              <tr>
                <td style={td} colSpan={4}>
                  <span style={note}>还没有人工处理记录。</span>
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      {page.evidenceOffset > 0 || page.moreEvidence ? (
        <div style={row}>
          <button type="button" style={button(false)} disabled={loading || page.evidenceOffset === 0}
            onClick={() => void changePage(page.evidenceOffset - page.evidenceLimit)}>记录上一页</button>
          <button type="button" style={button(false)} disabled={loading || !page.moreEvidence}
            onClick={() => void changePage(page.evidenceOffset + page.evidenceLimit)}>记录下一页</button>
        </div>
      ) : null}
      {error === null ? null : <span role="alert" style={note}>{error}</span>}
    </div>
  )
}

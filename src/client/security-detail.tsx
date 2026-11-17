/**
 * 共用个股证据：来源、每日入选与处理记录（候选卡与观察详情共用）。
 *
 * 证据分页只影响详情里的记录列表，不改变工作台已保存的浏览位置。
 * @module client/security-detail
 */

import * as React from 'react'

import type { CandidateDetail, ImportStatus } from '../contracts/api.ts'
import { fetchCandidate } from './api.ts'
import { messageOf } from './error.ts'
import { candidateActionLabel, candidateStateName, kindLabel, statusStyle } from './labels.ts'
import { button, cardTitle, color, note, row, stack, table, td, th } from './theme.ts'

export function formatTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', { hour12: false })
}

export function historyActor(actorId: string): string {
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

export interface SecurityEvidenceProps {
  candidate: CandidateDetail
  onReload: () => void | Promise<void>
}

/** 来源、每日入选与处理记录，带独立分页。 */
export function SecurityEvidence(props: SecurityEvidenceProps): React.ReactElement {
  const { candidate } = props
  const [evidence, setEvidence] = React.useState<CandidateDetail | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const page = evidence ?? candidate
  const changePage = async (offset: number): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      setEvidence(await fetchCandidate(candidate.candidateId, offset))
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setLoading(false)
    }
  }
  return (
    <div style={stack}>
      <div>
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
        <div style={{ ...cardTitle, marginBottom: 4 }}>每日入选</div>
        <div style={row}>
          {page.selections.map((selection) => (
            <span key={`${selection.importDate}-${selection.batchId}`} style={{ ...note, border: `1px solid ${color.border}`, borderRadius: 999, padding: '0 8px' }} title={selection.batchId}>
              {selection.importDate}
            </span>
          ))}
          {page.selections.length === 0 ? <span style={note}>本页没有每日入选记录。</span> : null}
        </div>
      </div>

      <div>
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
      <span style={{ ...note, color: color.muted }}>
        动作保存后工作台沿本轮路径前进；已提交的决定不会因为回看或重新打开而被改写。
      </span>
    </div>
  )
}

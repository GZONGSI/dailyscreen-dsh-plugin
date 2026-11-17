/**
 * 当前候选卡：状态、来源、每日入选与历次处理结果。
 *
 * 动作按钮只提交业务动作；保存后的前进由工作台另行发起导航（动作与导航是两个确认
 * 步骤）。卡片不复制状态门：可执行哪些动作来自候选项当前状态，结果以服务端回执为准。
 * @module client/candidate-detail
 */

import * as React from 'react'

import type { CandidateAction, CandidateDetail, ImportStatus } from '../contracts/api.ts'
import { fetchCandidate } from './api.ts'
import { messageOf } from './error.ts'
import { candidateActionLabel, candidateStateLabel, candidateStateName, candidateStateTone, kindLabel, statusStyle } from './labels.ts'
import { badge, button, card, cardHeader, cardTitle, color, mono, note, row, stack, table, td, th } from './theme.ts'

export interface CandidateDetailCardProps {
  candidate: CandidateDetail
  /** 待归类队列里的位置（从 1 开始）；不在待归类池时为 null。 */
  position: number | null
  queueSize: number
  inFilter: boolean
  busy: boolean
  navigationBusy: boolean
  hasPrevious: boolean
  hasNext: boolean
  onAction: (action: CandidateAction) => void
  onPrevious: () => void
  onNext: () => void
  /** 窄面板从列表进入详情时提供返回入口。 */
  onBack?: () => void
}

function formatTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', { hour12: false })
}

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

/** 当前候选卡。 */
export function CandidateDetailCard(props: CandidateDetailCardProps): React.ReactElement {
  const { candidate } = props
  const [evidence, setEvidence] = React.useState<CandidateDetail | null>(null)
  const [evidenceLoading, setEvidenceLoading] = React.useState(false)
  const [evidenceError, setEvidenceError] = React.useState<string | null>(null)
  const evidencePage = evidence ?? candidate
  const changeEvidencePage = async (offset: number): Promise<void> => {
    setEvidenceLoading(true)
    setEvidenceError(null)
    try {
      setEvidence(await fetchCandidate(candidate.candidateId, offset))
    } catch (cause) {
      setEvidenceError(messageOf(cause))
    } finally {
      setEvidenceLoading(false)
    }
  }
  const pendingStates = candidate.state === 'pending' || candidate.state === 'later'
  return (
    <section style={card} aria-label="当前候选">
      <div style={cardHeader}>
        {props.onBack === undefined ? null : (
          <button type="button" style={button(false)} onClick={props.onBack}>
            返回列表
          </button>
        )}
        <span style={{ fontWeight: 600, fontSize: 15 }}>{candidate.name}</span>
        <span style={mono}>{candidate.code}</span>
        <span style={note}>{candidate.exchange}</span>
        <span style={badge(candidateStateTone(candidate.state))}>
          {candidateStateLabel(candidate.state, candidate.viewedAt)}
        </span>
        {props.position === null ? (
          <span style={note}>不在待归类池</span>
        ) : (
          <span style={note}>
            待归类第 {props.position} / {props.queueSize} 只
          </span>
        )}
        {props.inFilter ? null : <span style={badge('idle')}>不在当前筛选内</span>}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', columnGap: 10, rowGap: 2, fontSize: 12 }}>
        <span style={note}>首次入选</span>
        <span>{candidate.firstSelectedOn ?? '—'}</span>
        <span style={note}>最近入选</span>
        <span>{candidate.lastSelectedOn ?? '—'}</span>
        <span style={note}>最近打开</span>
        <span>{candidate.viewedAt === null ? '尚未打开' : formatTime(candidate.viewedAt)}</span>
        <span style={note}>来源</span>
        <span>{candidate.sourceCount} 个批次</span>
        <span style={note}>最后处理</span>
        <span>
          {candidate.lastActionAt === null
            ? '—'
            : `${candidateActionLabel(candidate.lastAction ?? '')} · ${formatTime(candidate.lastActionAt)}`}
        </span>
      </div>

      <div style={row}>
        {pendingStates ? (
          <>
            <button
              type="button"
              style={button(false)}
              disabled={props.busy || props.navigationBusy}
              onClick={() => props.onAction('later')}
            >
              稍后处理
            </button>
            <button
              type="button"
              style={button(false, true)}
              disabled={props.busy || props.navigationBusy || candidate.observed}
              onClick={() => props.onAction('dismiss')}
            >
              暂不关注
            </button>
          </>
        ) : (
          <button
            type="button"
            style={button(false)}
            disabled={props.busy || props.navigationBusy}
            onClick={() => props.onAction('reclassify')}
          >
            重新归类
          </button>
        )}
        <span style={{ flex: 1 }} />
        <button
          type="button"
          style={button(false)}
          disabled={!props.hasPrevious || props.navigationBusy}
          onClick={props.onPrevious}
        >
          上一个
        </button>
        <button
          type="button"
          style={button(false)}
          disabled={!props.hasNext || props.navigationBusy}
          onClick={props.onNext}
        >
          下一个
        </button>
      </div>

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
              {evidencePage.sources.map((source) => {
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
              {evidencePage.sources.length === 0 ? (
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
            {evidencePage.selections.map((selection) => (
              <span key={`${selection.importDate}-${selection.batchId}`} style={badge('idle')} title={selection.batchId}>
                {selection.importDate}
              </span>
            ))}
            {evidencePage.selections.length === 0 ? <span style={note}>本页没有每日入选记录。</span> : null}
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
              {evidencePage.history.map((entry, index) => (
                <tr key={`${entry.actedAt}-${index}`}>
                  <td style={td}>{formatTime(entry.actedAt)}</td>
                  <td style={td}>{candidateActionLabel(entry.action)}</td>
                  <td style={td}>
                    {candidateStateName(entry.fromState)} → {candidateStateName(entry.toState)}
                  </td>
                  <td style={td}>{historyActor(entry.actorId)}</td>
                </tr>
              ))}
              {evidencePage.history.length === 0 ? (
                <tr>
                  <td style={td} colSpan={4}>
                    <span style={note}>还没有人工处理记录。</span>
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        {evidencePage.evidenceOffset > 0 || evidencePage.moreEvidence ? (
          <div style={row}>
            <button type="button" style={button(false)} disabled={evidenceLoading || evidencePage.evidenceOffset === 0}
              onClick={() => void changeEvidencePage(evidencePage.evidenceOffset - evidencePage.evidenceLimit)}>记录上一页</button>
            <button type="button" style={button(false)} disabled={evidenceLoading || !evidencePage.moreEvidence}
              onClick={() => void changeEvidencePage(evidencePage.evidenceOffset + evidencePage.evidenceLimit)}>记录下一页</button>
          </div>
        ) : null}
        {evidenceError === null ? null : <span role="alert" style={note}>{evidenceError}</span>}
        <span style={{ ...note, color: color.muted }}>
          动作保存后工作台沿本轮路径前进；已提交的决定不会因为回看或重新打开而被改写。
        </span>
      </div>
    </section>
  )
}

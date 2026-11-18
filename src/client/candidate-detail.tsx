/**
 * 当前候选卡：状态、观察关系、来源、每日入选、处理记录与笔记。
 *
 * 动作按钮只提交业务动作；保存后的前进由工作台另行发起导航（动作与导航是两个确认
 * 步骤）。卡片不复制状态门：可执行哪些动作来自候选项当前状态，结果以服务端回执为准。
 * @module client/candidate-detail
 */

import * as React from 'react'

import type { CandidateAction, CandidateDetail } from '../contracts/api.ts'
import { candidateActionLabel, candidateStateLabel, candidateStateTone } from './labels.ts'
import { NoteSection } from './notes.tsx'
import { ObservationActions, type ObservationPending } from './observation-actions.tsx'
import { SecurityEvidence, formatTime } from './security-detail.tsx'
import { badge, button, card, cardHeader, color, mono, note, row } from './theme.ts'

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
  /** 提交观察动作时的浏览位置，供响应丢失后按原请求恢复。 */
  navigation: { cursor: number; revision: number } | null
  onPrevious: () => void
  onNext: () => void
  /** 窄面板从列表进入详情时提供返回入口。 */
  onBack?: () => void
  /** 观察关系或笔记变化后重新读取候选与队列。 */
  onReload: () => void | Promise<void>
  onObservationSaved: (message: string) => Promise<void>
  onObservationPending: (pending: ObservationPending) => void
  onObservationPendingCleared: () => void
  /** 观察动作的结果与错误回到工作台提示区。 */
  onFeedback: (message: string, error?: boolean) => void
}

/** 当前候选卡。 */
export function CandidateDetailCard(props: CandidateDetailCardProps): React.ReactElement {
  const { candidate } = props
  const pendingStates = candidate.state === 'pending' || candidate.state === 'later'
  const groups = candidate.groups ?? []
  const notes = candidate.notes ?? []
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
        {groups.length === 0 ? null : (
          <span style={{ ...note, display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            观察组：
            {groups.map((group) => <span key={group.groupId} style={badge('ok')}>{group.name}</span>)}
          </span>
        )}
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
              title={candidate.observed ? '仍在观察组，请使用跳过或移出观察组' : undefined}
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
        <ObservationActions
          candidate={candidate}
          navigation={props.navigation}
          disabled={props.busy || props.navigationBusy}
          onChanged={props.onReload}
          onFeedback={props.onFeedback}
          onSaved={props.onObservationSaved}
          onPending={props.onObservationPending}
          onPendingCleared={props.onObservationPendingCleared}
        />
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

      <SecurityEvidence candidate={candidate} />
      <NoteSection
        securityId={candidate.securityId}
        name={candidate.name}
        code={candidate.code}
        notes={notes}
        noteTotal={candidate.noteTotal ?? notes.length}
        notesLimit={candidate.notesLimit ?? 20}
        disabled={props.busy || props.navigationBusy}
        onChanged={props.onReload}
      />
      <span style={{ ...note, color: color.muted }}>
        动作保存后工作台沿本轮路径前进；观察关系与笔记不改变候选处理状态。
      </span>
    </section>
  )
}

/**
 * 观察详情：共用个股证据、笔记与观察关系编辑；入口决定「去归类」或「重新归类」。
 *
 * 详情以证券为身份，与候选卡共用来源、处理记录和笔记；观察关系编辑不改变处理状态。
 * @module client/observation-detail
 */

import * as React from 'react'

import type { CandidateDetail } from '../contracts/api.ts'
import { candidateStateLabel, candidateStateTone } from './labels.ts'
import { NoteSection } from './notes.tsx'
import { ObservationGroupEditor } from './observation-actions.tsx'
import { SecurityEvidence } from './security-detail.tsx'
import { badge, button, card, cardHeader, color, mono, note, row } from './theme.ts'

export interface ObservationDetailCardProps {
  candidate: CandidateDetail
  busy: boolean
  classifyBlocked: boolean
  inFilter: boolean
  onBack?: () => void
  onReload: () => void | Promise<void>
  onFeedback: (message: string, error?: boolean) => void
  /** 去归类/重新归类并切到候选工作区；由工作区完成命令与跳转。 */
  onClassify: () => void
}

/** 观察工作区的当前个股详情。 */
export function ObservationDetailCard(props: ObservationDetailCardProps): React.ReactElement {
  const { candidate } = props
  const pending = candidate.state === 'pending' || candidate.state === 'later'
  return (
    <section style={card} aria-label="观察详情">
      <div style={cardHeader}>
        {props.onBack === undefined ? null : (
          <button type="button" style={button(false)} onClick={props.onBack}>
            返回观察列表
          </button>
        )}
        <span style={{ fontWeight: 600, fontSize: 15 }}>{candidate.name}</span>
        <span style={mono}>{candidate.code}</span>
        <span style={note}>{candidate.exchange}</span>
        <span style={badge(candidateStateTone(candidate.state))}>
          {candidateStateLabel(candidate.state, candidate.viewedAt)}
        </span>
        {props.inFilter ? null : <span style={badge('idle')}>不在当前观察组</span>}
        <span style={{ flex: 1 }} />
      </div>

      <div style={row}>
        <span style={note}>所属观察组</span>
        {(candidate.groups ?? []).map((group) => (
          <span key={group.groupId} style={badge('ok')}>{group.name}</span>
        ))}
        {(candidate.groups ?? []).length === 0 ? <span style={note}>已不在任何观察组</span> : null}
      </div>

      <div style={row}>
        <ObservationGroupEditor
          candidate={candidate}
          disabled={props.busy}
          onChanged={props.onReload}
          onFeedback={props.onFeedback}
        />
        <button type="button" style={button(false)} disabled={props.busy || props.classifyBlocked} onClick={props.onClassify}>
          {pending ? '去归类' : '重新归类'}
        </button>
        <span style={{ flex: 1 }} />
        <span style={note}>观察关系调整不改变候选处理状态。</span>
      </div>

      <SecurityEvidence candidate={candidate} />
      <NoteSection
        securityId={candidate.securityId}
        name={candidate.name}
        code={candidate.code}
        notes={candidate.notes ?? []}
        noteTotal={candidate.noteTotal ?? 0}
        notesLimit={candidate.notesLimit ?? 20}
        disabled={props.busy}
        onChanged={props.onReload}
      />
      <span style={{ ...note, color: color.muted }}>
        这里与候选详情共用同一证券的来源、处理记录与笔记；返回时保留观察组、排序与当前证券。
      </span>
    </section>
  )
}

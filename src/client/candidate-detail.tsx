/**
 * 当前候选卡：状态、观察关系、来源、每日入选、处理记录与笔记。
 *
 * 动作按钮只提交业务动作；保存后的前进由工作台另行发起导航（动作与导航是两个确认
 * 步骤）。卡片不复制状态门：可执行哪些动作来自候选项当前状态，结果以服务端回执为准。
 * @module client/candidate-detail
 */

import * as React from 'react'

import type { CandidateAction, CandidateDetail } from '../contracts/api.ts'
import type { ScopeFilters } from '../contracts/collaboration.ts'
import { candidateControlLabel, candidateControls, skipObservation } from './candidate-actions.ts'
import { DeliverToSessionButton, securityScope } from './collaboration.tsx'
import type { PendingCommand } from './commands.ts'
import { GroupPickerDialog } from './observation-actions.tsx'
import { previewCopy } from './preview.ts'
import { SecurityDetail } from './security-detail.tsx'
import { badge, button, note } from './theme.ts'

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
  onBack: () => void
  /** 观察关系或笔记变化后重新读取候选与队列。 */
  onReload: () => void | Promise<void>
  onObservationSubmit: (command: PendingCommand) => boolean
  /** 交付时固定的列表条件（当前候选队列已应用的筛选）。 */
  deliverFilters?: ScopeFilters | null
  /** 交付登记成功后回读当前事实；不移动浏览位置。 */
  onDelivered?: () => void | Promise<void>
  /**
   * 临时查看：由列表只读加载，不在队列位置上。状态类动作与上一个/下一个隐藏，
   * 只有显式「从这里继续归类」才保存业务游标。
   */
  preview?: boolean
  /** 临时查看时显式继续：由工作台提交 `candidate.view` 并收起临时详情。 */
  onContinue?: () => void
  /**
   * 临时查看「从这里继续归类」的独立禁用条件；不传时沿用 `busy || navigationBusy`。
   * 另一次选股在途时允许用户改选（最新一次生效），其它列表动作仍按 navigationBusy 禁用。
   */
  continueDisabled?: boolean
  /** 从这只证券进入周期复盘；缺省不显示入口。 */
  onOpenMonitoringReview?: (input: { securityId: string }) => void
}

/** 当前候选卡。 */
export function CandidateDetailCard(props: CandidateDetailCardProps): React.ReactElement {
  const { candidate } = props
  const preview = props.preview === true
  const copy = previewCopy('candidate')
  const [groupAction, setGroupAction] = React.useState<'observe' | 'leave' | null>(null)
  const disabled = props.busy || props.navigationBusy
  const continueDisabled = props.continueDisabled ?? disabled
  return (
    <SecurityDetail
      label={preview ? '临时查看候选' : '当前候选'}
      candidate={candidate}
      busy={disabled}
      back={{ label: copy.backLabel, onClick: props.onBack }}
      onReload={props.onReload}
      reference={{ source: 'candidate-list', filters: props.deliverFilters ?? null }}
      onOpenMonitoringReview={props.onOpenMonitoringReview}
      context={preview ? <>
        <span style={note}>{copy.note}</span>
        {props.inFilter ? null : <span style={badge('idle')}>不在当前筛选内</span>}
      </> : <>
        <span style={note}>{props.position === null ? '不在待归类池' : `待归类第 ${props.position} / ${props.queueSize} 只`}</span>
        {props.inFilter ? null : <span style={badge('idle')}>不在当前筛选内</span>}
      </>}
      actions={preview ? <>
        <button type="button" style={button(true)} disabled={continueDisabled} onClick={props.onContinue}>
          {copy.continueLabel}
        </button>
        <DeliverToSessionButton
          source="security-detail"
          scope={securityScope(
            { securityId: candidate.securityId, code: candidate.code, name: candidate.name },
            props.deliverFilters ?? null,
          )}
          disabled={disabled}
          onDelivered={props.onDelivered}
        />
        <span style={{ flex: 1 }} />
      </> : <>
        {candidateControls(candidate).map(({ action, unavailable }) => (
          <button key={action} type="button" style={button(action === 'observe', action === 'dismiss')}
            title={unavailable} disabled={disabled || unavailable !== undefined}
            onClick={() => {
              if (action === 'observe' || action === 'leave') setGroupAction(action)
              else if (action === 'skip') props.onObservationSubmit(skipObservation(candidate))
              else props.onAction(action)
            }}>
            {candidateControlLabel[action]}
          </button>
        ))}
        {groupAction === null ? null : (
          <GroupPickerDialog mode={groupAction} candidate={candidate} currentGroups={candidate.groups ?? []}
            disabled={disabled} onSubmit={props.onObservationSubmit} onClose={() => setGroupAction(null)} />
        )}
        <DeliverToSessionButton
          source="security-detail"
          scope={securityScope(
            { securityId: candidate.securityId, code: candidate.code, name: candidate.name },
            props.deliverFilters ?? null,
          )}
          disabled={disabled}
          onDelivered={props.onDelivered}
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
          style={button(true)}
          disabled={!props.hasNext || props.navigationBusy}
          onClick={props.onNext}
        >
          下一个
        </button>
      </>}
    />
  )
}

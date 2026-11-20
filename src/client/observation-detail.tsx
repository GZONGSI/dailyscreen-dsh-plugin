/**
 * 观察详情：共用个股证据、笔记与观察关系编辑；入口决定「去归类」或「重新归类」。
 *
 * 详情以证券为身份，与候选卡共用来源、处理记录和笔记；观察关系编辑不改变处理状态。
 * @module client/observation-detail
 */

import * as React from 'react'

import type { CandidateDetail } from '../contracts/api.ts'
import type { ScopeFilters } from '../contracts/collaboration.ts'
import { DeliverToSessionButton, securityScope } from './collaboration.tsx'
import { ObservationGroupEditor } from './observation-actions.tsx'
import { SecurityDetail } from './security-detail.tsx'
import { badge, button } from './theme.ts'

export interface ObservationDetailCardProps {
  candidate: CandidateDetail
  busy: boolean
  classifyBlocked: boolean
  inFilter: boolean
  onBack?: () => void
  onExpand?: () => void
  onReload: () => void | Promise<void>
  onFeedback: (message: string, error?: boolean) => void
  /** 去归类/重新归类并切到候选工作区；由工作区完成命令与跳转。 */
  onClassify: () => void
  /** 交付时固定的观察条件（当前组与排序）。 */
  deliverFilters?: ScopeFilters | null
  /** 交付登记成功后回读当前事实；不移动浏览位置。 */
  onDelivered?: () => void | Promise<void>
}

/** 观察工作区的当前个股详情。 */
export function ObservationDetailCard(props: ObservationDetailCardProps): React.ReactElement {
  const { candidate } = props
  const pending = candidate.state === 'pending' || candidate.state === 'later'
  return (
    <SecurityDetail
      label="观察详情"
      candidate={candidate}
      busy={props.busy}
      back={props.onBack === undefined ? undefined : { label: '返回观察列表', onClick: props.onBack }}
      onExpand={props.onExpand}
      context={props.inFilter ? null : <span style={badge('idle')}>不在当前观察组</span>}
      onReload={props.onReload}
      actions={<>
        <ObservationGroupEditor
          candidate={candidate}
          disabled={props.busy}
          onChanged={props.onReload}
          onFeedback={props.onFeedback}
        />
        <DeliverToSessionButton
          source="security-detail"
          scope={securityScope(
            { securityId: candidate.securityId, code: candidate.code, name: candidate.name },
            props.deliverFilters ?? null,
          )}
          disabled={props.busy}
          onDelivered={props.onDelivered}
        />
        <button type="button" style={button(false)} disabled={props.busy || props.classifyBlocked} onClick={props.onClassify}>
          {pending ? '去归类' : '重新归类'}
        </button>
      </>}
    />
  )
}

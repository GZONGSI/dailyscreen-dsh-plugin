/**
 * 观察详情：共用个股证据、笔记与观察关系编辑；入口决定「去归类」或「重新归类」。
 *
 * 详情以证券为身份，与候选卡共用来源、处理记录和笔记；观察关系编辑不改变处理状态。
 * 临时查看（从观察列表打开、尚未写入观察游标）只读加载详情，显式「定位观察对象」
 * 才由工作台保存观察位置；「去归类」仍按这只证券打开候选队列，不改变观察位置。
 * @module client/observation-detail
 */

import * as React from 'react'

import type { CandidateDetail } from '../contracts/api.ts'
import type { ScopeFilters } from '../contracts/collaboration.ts'
import { DeliverToSessionButton, securityScope } from './collaboration.tsx'
import { ObservationGroupEditor } from './observation-actions.tsx'
import { previewCopy } from './preview.ts'
import { SecurityDetail } from './security-detail.tsx'
import { badge, button, note } from './theme.ts'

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
  /**
   * 临时查看：由观察列表只读加载，尚未写入观察游标。显式「定位观察对象」
   * 由工作台提交 `observation.update`；临时态不显示「展开详情」。
   */
  preview?: boolean
  /** 临时查看时显式定位：由工作台提交 `observation.update` 并收起临时详情。 */
  onLocate?: () => void
  /** 从这只观察证券进入周期复盘；缺省不显示入口。 */
  onOpenMonitoringReview?: (input: { securityId: string }) => void
}

/** 观察工作区的当前个股详情。 */
export function ObservationDetailCard(props: ObservationDetailCardProps): React.ReactElement {
  const { candidate } = props
  const preview = props.preview === true
  const copy = previewCopy('observation')
  const pending = candidate.state === 'pending' || candidate.state === 'later'
  return (
    <SecurityDetail
      label={preview ? '临时查看观察对象' : '观察详情'}
      candidate={candidate}
      busy={props.busy}
      back={props.onBack === undefined ? undefined : { label: copy.backLabel, onClick: props.onBack }}
      onExpand={preview ? undefined : props.onExpand}
      context={preview ? <>
        <span style={note}>{copy.note}</span>
        {props.inFilter ? null : <span style={badge('idle')}>不在当前观察组</span>}
      </> : (props.inFilter ? null : <span style={badge('idle')}>不在当前观察组</span>)}
      onReload={props.onReload}
      reference={{ source: 'observation-list', filters: props.deliverFilters ?? null }}
      onOpenMonitoringReview={props.onOpenMonitoringReview}
      actions={<>
        {preview ? (
          <button type="button" style={button(true)} disabled={props.busy} onClick={props.onLocate}>
            {copy.continueLabel}
          </button>
        ) : null}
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
        <button type="button" style={button(false)} disabled={props.busy || props.classifyBlocked}
          title={preview ? '按这只证券打开候选队列继续归类；观察列表的当前位置不变' : undefined}
          onClick={props.onClassify}>
          {pending ? '去归类' : '重新归类'}
        </button>
        {preview ? <span style={note}>去归类只打开候选队列，不改变观察列表位置。</span> : null}
      </>}
    />
  )
}

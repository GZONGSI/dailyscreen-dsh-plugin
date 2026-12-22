/**
 * 批量归类：确认框显示实际影响的证券与数量，结果面板留在原列表并允许只重试失败项。
 *
 * 三项批量动作只作用于当前勾选的股票，支持跨页全选（Q31）；适用条件由调用方按
 * `batchEligible` 先筛好，这里只负责确认、提交与展示逐股结果。批量动作不推进位置，
 * 全部成功后清空勾选，部分失败时只保留失败项。
 * @module client/candidate-batch
 */

import { useListPage } from './pagination.tsx'
import * as React from 'react'

import type { CandidateActionOutcome, CandidateRow } from '../contracts/api.ts'
import { batchActionLabel, batchEligible, type BatchCandidateAction } from './candidate-actions.ts'
import { candidateActionLabel, candidateStateLabel } from './labels.ts'
import { badge, button, color, note, row, table, td, th, textSize } from './theme.ts'

export interface CandidateBatchBarProps {
  selected: number
  /** 勾选里各批量动作可处理的项数（Q31/Q32 的数量提示）。 */
  counts: Record<BatchCandidateAction, number>
  busy: boolean
  onOpen: (action: BatchCandidateAction) => void
  onClear: () => void
  /** 「交给会话」入口：由工作区用当前选区与已应用条件构造，交付不改变归类状态。 */
  deliverSlot?: React.ReactNode
}

/** 勾选后出现的批量操作条。 */
export function CandidateBatchBar(props: CandidateBatchBarProps): React.ReactElement {
  const actions: Array<'reclassify' | 'later' | 'clear'> = ['reclassify', 'later', 'clear']
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        flexWrap: 'wrap',
        padding: '4px 8px',
        borderRadius: 8,
        border: `1px solid ${color.borderStrong}`,
        background: color.surface2,
      }}
      role="region"
      aria-label="批量处理"
    >
      <strong style={{ fontSize: textSize.caption }}>已选 {props.selected} 只</strong>
      <span style={note}>只处理勾选里符合条件的股票；结果会留在列表里。</span>
      <span style={{ flex: 1 }} />
      {actions.map((action) => (
        <button key={action} type="button" style={button(false)}
          disabled={props.busy || props.counts[action] === 0}
          onClick={() => props.onOpen(action)}>
          {batchActionLabel[action]}（{props.counts[action]}）
        </button>
      ))}
      {props.deliverSlot ?? null}
      <button type="button" style={button(false)} disabled={props.busy} onClick={props.onClear}>
        清除选择
      </button>
    </div>
  )
}

export interface CandidateBatchDialogProps {
  action: BatchCandidateAction
  /** 实际会提交的股票（已按适用条件筛好）。 */
  rows: CandidateRow[]
  /** 勾选总数，用于说明被排除的数量。 */
  selectedCount: number
  busy: boolean
  onConfirm: () => void
  onCancel: () => void
}

function excludedLabel(action: BatchCandidateAction, excluded: number): string {
  switch (action) {
    case 'reclassify':
      return `仍是待归类 ${excluded} 只（待决定或稍后处理）：不提交，也不计作失败。`
    case 'later':
      return `不是待决定 ${excluded} 只（稍后处理或已归类）：不在批量稍后处理的范围内。`
    case 'clear':
      return `已归类 ${excluded} 只：不在批量清理的范围内。`
    default:
      return `不在范围内 ${excluded} 只。`
  }
}

/** 提交前的确认：列出实际会被处理的证券与数量。 */
export function CandidateBatchDialog(props: CandidateBatchDialogProps): React.ReactElement {
  const page = useListPage('批量确认', props.rows, 12, props.action)
  const excluded = Math.max(0, props.selectedCount - props.rows.length)
  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0,0,0,0.35)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 40,
        padding: 16,
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-label="确认批量处理"
        style={{
          width: 'min(560px, 100%)',
          maxHeight: '80vh',
          overflow: 'auto',
          background: color.surface,
          color: color.text,
          border: `1px solid ${color.borderStrong}`,
          borderRadius: 12,
          padding: 12,
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
          <strong>{batchActionLabel[props.action]}</strong>
          <span style={note}>已选 {props.selectedCount} 只 · 将处理 {props.rows.length} 只</span>
        </div>
        {excluded > 0 ? <span style={note}>{excludedLabel(props.action, excluded)}</span> : null}
        {page.pager}
        <table style={table}>
          <thead>
            <tr>
              <th style={th}>代码</th>
              <th style={th}>名称</th>
              <th style={th}>当前状态</th>
            </tr>
          </thead>
          <tbody>
            {page.items.map((row) => (
              <tr key={row.candidateId}>
                <td style={td}>{row.code}</td>
                <td style={td}>{row.name}</td>
                <td style={td}>{candidateStateLabel(row.state)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <span style={note}>
          保留观察关系、笔记与处理历史；状态已变化的证券会逐项返回原因，不会静默覆盖。
        </span>
        <div style={{ ...row, justifyContent: 'flex-end' }}>
          <button type="button" style={button(false)} disabled={props.busy} onClick={props.onCancel}>
            取消
          </button>
          <button type="button" style={button(true)} disabled={props.busy || props.rows.length === 0}
            onClick={props.onConfirm}>
            {props.busy ? '正在提交…' : `确认${batchActionLabel[props.action].replace('批量', '')}`}
          </button>
        </div>
      </section>
    </div>
  )
}

export interface CandidateBatchResultsProps {
  outcome: CandidateActionOutcome
  busy: boolean
  onRetry: () => void
  onClose: () => void
}

/** 逐股结果：成功后留在列表，失败项可只重试这些。 */
export function CandidateBatchResults(props: CandidateBatchResultsProps): React.ReactElement {
  const page = useListPage('批量结果', props.outcome.results, 12, props.outcome.requestId)
  const failed = props.outcome.results.filter((entry) => !entry.success)
  return (
    <section
      aria-label="批量处理结果"
      style={{
        border: `1px solid ${failed.length === 0 ? color.border : color.warn}`,
        borderRadius: 8,
        padding: '8px',
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
      }}
    >
      <div style={row}>
        <span style={{ fontWeight: 600, fontSize: textSize.caption }}>
          {candidateActionLabel(props.outcome.action)}结果
        </span>
        <span style={badge('ok')}>成功 {props.outcome.succeeded}</span>
        {failed.length === 0 ? null : <span style={badge('error')}>失败 {failed.length}</span>}
        <span style={{ flex: 1 }} />
        {failed.length === 0 ? null : (
          <button type="button" style={button(false)} disabled={props.busy} onClick={props.onRetry}>
            {props.busy ? '正在重试…' : '重试失败项'}
          </button>
        )}
        <button type="button" style={button(false)} onClick={() => props.onClose()}>
          关闭结果
        </button>
      </div>
      {page.pager}
      <table style={table}>
        <thead>
          <tr>
            <th style={th}>代码</th>
            <th style={th}>名称</th>
            <th style={th}>结果</th>
            <th style={th}>当前状态</th>
            <th style={th}>说明</th>
          </tr>
        </thead>
        <tbody>
          {page.items.map((entry) => (
            <tr key={entry.candidateId}>
              <td style={td}>{entry.code}</td>
              <td style={td}>{entry.name}</td>
              <td style={td}>
                <span style={badge(entry.success ? 'ok' : 'error')}>{entry.success ? '已提交' : '未处理'}</span>
              </td>
              <td style={td}>{candidateStateLabel(entry.state ?? '')}</td>
              <td style={td}>{entry.error?.message ?? props.outcome.nextStep}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}

/** 勾选里各批量动作的可处理数量（Q31/Q32），与提交名单共用同一条件。 */
export function batchCounts(rows: readonly CandidateRow[]): Record<BatchCandidateAction, number> {
  return {
    reclassify: batchEligible('reclassify', rows).length,
    later: batchEligible('later', rows).length,
    clear: batchEligible('clear', rows).length,
  }
}

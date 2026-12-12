/**
 * 批量归类：确认框显示将处理的证券，结果面板留在原列表并允许只重试失败项。
 *
 * 批量与逐股共用 `candidate.act`：状态门、版本核对与回执都由 Core 判定，界面只负责
 * 选谁、确认和展示逐股结果。成功后不跳转，失败项保留勾选供重试。
 * @module client/candidate-batch
 */

import * as React from 'react'

import type { CandidateAction, CandidateActionOutcome, CandidateRow } from '../contracts/api.ts'
import { candidateActionLabel, candidateStateLabel, candidateStateName } from './labels.ts'
import { badge, button, color, note, row, table, td, th } from './theme.ts'

export interface CandidateBatchBarProps {
  count: number
  busy: boolean
  canClassify: boolean
  skipSupported: boolean
  onOpen: (action: 'later' | 'skip') => void
  onClear: () => void
  /** 「交给会话」入口：由工作区用当前选区与已应用条件构造，交付不改变归类状态。 */
  deliverSlot?: React.ReactNode
}

/** 勾选后出现的批量操作条。 */
export function CandidateBatchBar(props: CandidateBatchBarProps): React.ReactElement {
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
      <strong style={{ fontSize: 12 }}>已选 {props.count} 只</strong>
      <span style={note}>同一动作逐股执行；结果会留在列表里。</span>
      <span style={{ flex: 1 }} />
      <button type="button" style={button(false)} disabled={props.busy || !props.canClassify} onClick={() => props.onOpen('later')}>
        批量稍后处理
      </button>
      <button type="button" style={button(false)} disabled={props.busy || !props.canClassify || !props.skipSupported}
        title={props.skipSupported ? undefined : '切换到新版 Core 后可用'}
        onClick={() => props.onOpen('skip')}>
        批量跳过
      </button>
      {props.deliverSlot ?? null}
      <button type="button" style={button(false)} disabled={props.busy} onClick={props.onClear}>
        清除选择
      </button>
    </div>
  )
}

export interface CandidateBatchDialogProps {
  action: CandidateAction
  rows: CandidateRow[]
  busy: boolean
  onConfirm: () => void
  onCancel: () => void
}

/** 提交前的确认：列出将被处理的证券与实际动作。 */
export function CandidateBatchDialog(props: CandidateBatchDialogProps): React.ReactElement {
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
          <strong>{candidateActionLabel(props.action)}</strong>
          <span style={note}>将处理 {props.rows.length} 只证券</span>
        </div>
        <table style={table}>
          <thead>
            <tr>
              <th style={th}>代码</th>
              <th style={th}>名称</th>
              <th style={th}>当前状态</th>
            </tr>
          </thead>
          <tbody>
            {props.rows.map((row) => (
              <tr key={row.candidateId}>
                <td style={td}>{row.code}</td>
                <td style={td}>{row.name}</td>
                <td style={td}>{candidateStateLabel(row.state, row.viewedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <span style={note}>
          状态已变化的证券会逐项返回原因，不会静默覆盖；其余项照常提交。
        </span>
        <div style={{ ...row, justifyContent: 'flex-end' }}>
          <button type="button" style={button(false)} disabled={props.busy} onClick={props.onCancel}>
            取消
          </button>
          <button type="button" style={button(true)} disabled={props.busy} onClick={props.onConfirm}>
            {props.busy ? '正在提交…' : `确认${candidateActionLabel(props.action)}`}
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
        <span style={{ fontWeight: 600, fontSize: 12 }}>
          {candidateActionLabel(props.outcome.action)}结果
        </span>
        <span style={badge('ok')}>成功 {props.outcome.succeeded}</span>
        {failed.length === 0 ? null : <span style={badge('error')}>失败 {failed.length}</span>}
        {props.outcome.requestIds?.length === 0 ? null : (
          <details style={note}>
            <summary>技术详情</summary>
            回执 {(props.outcome.requestIds ?? [props.outcome.requestId]).join('、')}
          </details>
        )}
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
          {props.outcome.results.map((entry) => (
            <tr key={entry.candidateId}>
              <td style={td}>{entry.code}</td>
              <td style={td}>{entry.name}</td>
              <td style={td}>
                <span style={badge(entry.success ? 'ok' : 'error')}>{entry.success ? '已提交' : '未处理'}</span>
              </td>
              <td style={td}>{candidateStateName(entry.state)}</td>
              <td style={td}>{entry.error?.message ?? props.outcome.nextStep}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}

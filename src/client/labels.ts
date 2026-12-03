/**
 * 业务状态与逐行结果的中文标签：界面文案只在这里出现一份。
 * @module client/labels
 */

import type { CandidateState, ImportStatus } from '../contracts/api.ts'

export type LabelTone = 'ok' | 'warn' | 'error' | 'idle'

/** 批次状态 → 中文标签与徽标色调。 */
export function statusStyle(status: ImportStatus): { label: string; tone: LabelTone } {
  switch (status) {
    case 'published':
      return { label: '已发布', tone: 'ok' }
    case 'empty':
      return { label: '真实零结果', tone: 'idle' }
    case 'all_unknown':
      return { label: '全部未识别', tone: 'warn' }
    case 'awaiting_selection':
      return { label: '待选择', tone: 'warn' }
    case 'awaiting_confirmation':
      return { label: '待确认', tone: 'warn' }
    case 'rejected':
    default:
      return { label: '已被拒绝', tone: 'error' }
  }
}

/** 来源类型 → 中文。 */
export function kindLabel(kind: string): string {
  switch (kind) {
    case 'text':
      return '文本'
    case 'xlsx':
      return 'XLSX'
    case 'link':
      return '链接'
    case 'csv':
    default:
      return 'CSV'
  }
}

/** 逐行发布影响 → 中文。 */
export function effectLabel(effect: string | null): string {
  switch (effect) {
    case 'new':
      return '新增'
    case 'merged':
      return '合并'
    case 'reopened':
      return '重新归类'
    case 'source_only':
      return '仅追加来源'
    default:
      return '—'
  }
}

/** 逐行识别结果 → 中文。 */
export function outcomeLabel(outcome: string): string {
  switch (outcome) {
    case 'imported':
      return '已识别'
    case 'duplicate':
      return '批次内重复'
    case 'skipped':
      return '跳过'
    default:
      return outcome
  }
}

/** 处理记录里的状态名：不带「未查看/已查看」的浏览区分。 */
export function candidateStateName(state: string | null): string {
  switch (state) {
    case 'pending':
      return '待归类'
    case 'later':
      return '稍后处理'
    case 'dismissed':
      return '暂不关注'
    case 'cleared':
      return '已清理'
    case 'observed':
      return '已观察'
    case 'skipped':
      return '已跳过'
    case null:
    case undefined:
      return '—'
    default:
      return state
  }
}

/** 候选状态 → 中文；待归类项按是否打开过区分「未查看 / 已查看」。 */
export function candidateStateLabel(state: CandidateState | string, viewedAt: string | null): string {
  switch (state) {
    case 'pending':
      return viewedAt ? '已查看' : '未查看'
    case 'later':
      return '稍后处理'
    case 'dismissed':
      return '暂不关注'
    case 'cleared':
      return '已清理'
    case 'observed':
      return '已观察'
    case 'skipped':
      return '已跳过'
    default:
      return state
  }
}

/** 候选状态 → 徽标色调；待归类（含稍后处理）仍是待办。 */
export function candidateStateTone(state: CandidateState | string): LabelTone {
  switch (state) {
    case 'pending':
    case 'later':
      return 'warn'
    case 'observed':
      return 'ok'
    case 'dismissed':
    case 'skipped':
    case 'cleared':
      return 'idle'
    default:
      return 'idle'
  }
}

/** 处理动作 → 中文（动作按钮与历次处理记录共用）。 */
export function candidateActionLabel(action: string): string {
  switch (action) {
    case 'skip':
      return '跳过'
    case 'later':
      return '稍后处理'
    case 'dismiss':
      return '暂不关注'
    case 'dismissed':
      return '暂不关注'
    case 'reclassify':
      return '重新归类'
    case 'reclassified':
      return '主动重新归类'
    case 'cleared':
      return '清理出待归类池'
    case 'reopened':
      return '新日期入选，重新待归类'
    case 'observed':
      return '加入或保留观察'
    case 'skipped':
      return '跳过（保持观察）'
    case 'left_groups':
      return '移出观察组'
    case 'selected':
      return '首次入选'
    default:
      return action
  }
}

/** 处理范围页签 → 中文。 */
export function candidateScopeLabel(scope: 'unprocessed' | 'processed' | 'all'): string {
  switch (scope) {
    case 'unprocessed':
      return '待归类'
    case 'processed':
      return '已处理'
    default:
      return '全部'
  }
}

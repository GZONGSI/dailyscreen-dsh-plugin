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
      return { label: '已被拒绝', tone: 'error' }
    default:
      return { label: '状态待确认', tone: 'idle' }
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
      return 'CSV'
    default:
      return '未知来源'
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
      return '同日追加批次'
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
      return '状态待确认'
  }
}

/** 归类状态 → 中文；五项状态与 Spec Q13 一致。 */
export function candidateStateName(state: string | null): string {
  switch (state) {
    case 'pending':
      return '待决定'
    case 'later':
      return '稍后处理'
    case 'observed':
      return '已观察'
    case 'dismissed':
      return '暂不关注'
    case 'cleared':
      return '已清理'
    case 'skipped':
      // 升级前的历史记录；新状态不会再产生。
      return '已跳过（旧）'
    case null:
    case undefined:
      return '—'
    default:
      return '状态待确认'
  }
}

/**
 * 归类状态标签。
 *
 * 查看标记只属于所属工作队列（Q11/Q12），因此不再用它替换状态文字；需要显示
 * 查看情况时用 `candidateViewedLabel` 单独呈现。
 */
export function candidateStateLabel(state: CandidateState | string): string {
  return candidateStateName(state)
}

/** 队列查看标记（Q11）；与其他业务入口无关。 */
export function candidateViewedLabel(viewed: boolean | undefined): string {
  return viewed === true ? '已查看' : '未查看'
}

/** 浏览标记使用中性色，稍后处理保留待办色。 */
export function candidateStateTone(state: CandidateState | string): LabelTone | 'subject' {
  switch (state) {
    case 'later':
      return 'warn'
    case 'observed':
      return 'subject'
    default:
      return 'idle'
  }
}

/** 处理动作 → 中文（动作按钮与历次处理记录共用）。 */
export function candidateActionLabel(action: string): string {
  switch (action) {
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
    case 'clear':
      return '清理'
    case 'cleared':
      return '清理出待归类'
    case 'reopened':
      return '跨日再次导入，重新待归类'
    case 'observed':
      return '加入或保留观察'
    case 'skipped':
      // 升级前的历史记录；新状态不会再产生。
      return '跳过（旧版）'
    case 'left_groups':
      return '移出观察组'
    case 'selected':
      return '首次导入'
    default:
      return '状态待确认'
  }
}

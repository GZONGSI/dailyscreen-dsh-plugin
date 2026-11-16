/**
 * 业务状态与逐行结果的中文标签：界面文案只在这里出现一份。
 * @module client/labels
 */

import type { ImportStatus } from '../contracts/api.ts'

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

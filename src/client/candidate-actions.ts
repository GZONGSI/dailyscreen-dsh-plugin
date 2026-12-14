/**
 * 候选操作规则的纯投影：单股决定、观察关系动作与批量适用条件。
 *
 * 规则来自 Spec Q4/Q5/Q31/Q35：待归类的单股决定分「加入观察 / 暂不关注 / 稍后处理」
 * 与「保留观察 / 移出观察 / 稍后处理」两组；已归类只提供「重新归类」。批量重新归类
 * 只处理已归类、批量稍后处理只处理待决定、批量清理只处理待归类。界面只做适用条件与
 * 数量提示，状态门仍由 Core 判定。
 * @module client/candidate-actions
 */

import { MAX_CANDIDATE_ACTION_ITEMS, type CandidateAction, type CandidateActionItem, type CandidateRow } from '../contracts/api.ts'

/** 初次确认与失败重试遵守同一请求上限，每包独立核对回执。 */
export function batchRequests(items: CandidateActionItem[]): { requestId: string; items: CandidateActionItem[] }[] {
  const requests = []
  for (let start = 0; start < items.length; start += MAX_CANDIDATE_ACTION_ITEMS) {
    requests.push({ requestId: crypto.randomUUID(), items: items.slice(start, start + MAX_CANDIDATE_ACTION_ITEMS) })
  }
  return requests
}

/** 批量动作只有三项：重新归类、稍后处理与清理（Q31）。 */
export type BatchCandidateAction = 'reclassify' | 'later' | 'clear'

export type CandidateControl = 'observe' | 'leave' | 'dismiss' | 'later' | 'reclassify'
export type CandidateRowPanelAction = 'observe' | 'leave' | 'newNote' | 'allNotes' | 'reclassify'
export type CandidateRowAction = CandidateControl | CandidateRowPanelAction

export const candidateControlLabel: Record<CandidateRowAction, string> = {
  observe: '加入观察',
  leave: '移出观察',
  dismiss: '暂不关注',
  later: '稍后处理',
  reclassify: '重新归类',
  newNote: '新增笔记',
  allNotes: '查看全部笔记',
}

/** 待归类：还没完成本次归类，可以继续做决定。 */
export function canClassify({ state }: Pick<CandidateRow, 'state'>): boolean {
  return state === 'pending' || state === 'later'
}

/** 已归类：只能重新归类后再决定。 */
export function canReclassify({ state }: Pick<CandidateRow, 'state'>): boolean {
  return !canClassify({ state })
}

export function observationControl(candidate: Pick<CandidateRow, 'observed'>): 'observe' | 'leave' {
  return candidate.observed ? 'leave' : 'observe'
}

/** 已在观察组的待归类股票用「保留观察」表达同一个加入动作。 */
export function candidateControlText(
  candidate: Pick<CandidateRow, 'observed'>,
  action: CandidateRowAction,
): string {
  if (action === 'observe' && candidate.observed) return '保留观察'
  return candidateControlLabel[action]
}

/** 当前状态可用的单股动作；顺序即界面顺序（Q4）。 */
export function candidateControls(
  candidate: Pick<CandidateRow, 'state' | 'observed'>,
): CandidateRowAction[] {
  if (!canClassify(candidate)) return ['reclassify']
  return candidate.observed
    ? ['observe', 'leave', 'later']
    : ['observe', 'dismiss', 'later']
}

/** 批量动作的适用条件（Q31）：数量提示与提交名单都按这里筛。 */
export function batchEligible(action: CandidateAction, rows: readonly CandidateRow[]): CandidateRow[] {
  switch (action) {
    case 'reclassify':
      return rows.filter(canReclassify)
    case 'later':
      return rows.filter((row) => row.state === 'pending')
    case 'clear':
      return rows.filter(canClassify)
    default:
      return []
  }
}

/** 批量动作名称（只有三项：批量暂不关注不存在，Q31/Q32）。 */
export const batchActionLabel: Record<BatchCandidateAction, string> = {
  later: '批量稍后处理',
  reclassify: '批量重新归类',
  clear: '批量清理',
}

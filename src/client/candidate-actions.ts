import type { CandidateRow } from '../contracts/api.ts'

export type CandidateControl = 'observe' | 'leave' | 'skip' | 'later'
export type CandidateRowPanelAction = 'observe' | 'leave' | 'newNote' | 'allNotes'
export type CandidateRowAction = CandidateControl | CandidateRowPanelAction

export const candidateControlLabel: Record<CandidateRowAction, string> = {
  observe: '加入观察',
  leave: '移出观察',
  skip: '跳过',
  later: '稍后处理',
  newNote: '新增笔记',
  allNotes: '查看全部笔记',
}

export function canClassify({ state }: Pick<CandidateRow, 'state'>): boolean {
  return state === 'pending' || state === 'later'
}

export function observationControl(candidate: Pick<CandidateRow, 'observed'>): 'observe' | 'leave' {
  return candidate.observed ? 'leave' : 'observe'
}

export function candidateControls(candidate: Pick<CandidateRow, 'state' | 'observed'>, updatedCore: boolean): CandidateControl[] {
  if (!canClassify(candidate)) {
    const canLeave = candidate.observed && (updatedCore || candidate.state === 'observed' || candidate.state === 'skipped')
    return canLeave ? ['leave'] : []
  }
  return [observationControl(candidate), 'skip', 'later']
}

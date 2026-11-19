import type { CandidateAction, CandidateRow } from '../contracts/api.ts'
import type { PendingCommand } from './commands.ts'

export type CandidateControl = CandidateAction | 'observe' | 'skip' | 'leave'
export type CandidateRowPanelAction = 'observe' | 'leave' | 'newNote' | 'allNotes'

export const candidateControlLabel: Record<CandidateControl, string> = {
  observe: '加入 / 保留观察',
  skip: '跳过',
  leave: '移出观察组',
  later: '稍后处理',
  dismiss: '暂不关注',
  reclassify: '重新归类',
}

export function candidateControls({ state, observed }: Pick<CandidateRow, 'state' | 'observed'>): {
  action: CandidateControl
  unavailable?: string
}[] {
  if (state === 'pending' || state === 'later') {
    return [
      { action: 'observe' },
      { action: 'skip', unavailable: observed ? undefined : '只有已在观察组的股票可以跳过' },
      { action: 'leave', unavailable: observed ? undefined : '该股票尚未加入观察组' },
      { action: 'later' },
      { action: 'dismiss', unavailable: observed ? '仍在观察组，请使用跳过或移出观察组' : undefined },
    ]
  }
  return observed && (state === 'observed' || state === 'skipped')
    ? [{ action: 'leave' }, { action: 'reclassify' }]
    : [{ action: 'reclassify' }]
}

export function skipObservation(candidate: Pick<CandidateRow, 'candidateId' | 'revision'>): PendingCommand {
  return {
    name: 'observation.skip',
    input: { candidateId: candidate.candidateId, expectedRevision: candidate.revision },
    requestId: crypto.randomUUID(),
  }
}

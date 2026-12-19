import type { Receipt } from './protocol.ts'
import type { OutcomeStamp } from './outcome.ts'
export { OUTCOME_DEFAULT_DIRECTORY as RESEARCH_DIRECTORY } from './outcome.ts'

export const BUILTIN_RESEARCH_METHODS = ['dailyscreen-method-selection-review'] as const
export const PROJECT_SKILL_DIRECTORY = '.agents/skills'

export interface ResearchReceipt extends Receipt {
  result: Record<string, unknown>
  candidateChanges: Array<{ candidateId: string; before: string; after: string }>
}

export interface ResearchReceipts {
  items: ResearchReceipt[]
  nextBefore: number | null
}

export type ResearchFileRequest =
  | { action: 'read'; sessionId: string; path: string }
  | { action: 'save'; sessionId: string; path: string; version: string; text: string }
  | { action: 'read-method'; sessionId: string; name: string }
  | { action: 'save-method'; sessionId: string; name: string; path: string; version: string; text: string }
  | { action: 'copy-method'; sessionId: string; name: string }

export interface ResearchTextFile {
  path: string
  version: string
  text: string
  methodName?: string
  archiveWarning?: string
}

export interface ResearchFileDescription {
  title: string
  stamp: OutcomeStamp | null
  modifiedAt: string
}

export const LOCAL_RESEARCH_LIMIT = 8 * 1024 * 1024
export type ResearchKind = 'files' | 'methods'
export interface LocalResearchFile extends ResearchFileDescription {
  directory?: string
  description?: string
  id: string
  path: string
}

export interface ResearchMethod {
  name: string
  description: string
  whenToUse?: string
  path?: string
}

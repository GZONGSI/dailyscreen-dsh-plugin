import * as React from 'react'

import type { CandidateDetail, CandidateRow } from '../contracts/api.ts'
import { fetchCandidate } from './api.ts'
import type { CandidateRowPanelAction } from './candidate-actions.ts'
import type { PendingCommand } from './commands.ts'
import { messageOf } from './error.ts'
import { NoteSection } from './notes.tsx'
import { GroupPickerDialog } from './observation-actions.tsx'
import { button, card, color, errorText, note, row } from './theme.ts'

interface CandidateRowPanelProps {
  candidate: CandidateRow
  action: CandidateRowPanelAction
  disabled: boolean
  onObservationSubmit: (command: PendingCommand) => Promise<boolean>
  onNotesChanged: () => Promise<void>
  onClose: (notice?: string) => void
}

/** 快捷入口用只读详情。选组确认时才由工作区更新归类位置。 */
export function CandidateRowPanel(props: CandidateRowPanelProps): React.ReactElement {
  const [detail, setDetail] = React.useState<CandidateDetail | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const readSequence = React.useRef(0)
  const candidateId = props.candidate.candidateId

  const readDetail = React.useCallback(async (): Promise<void> => {
    const sequence = ++readSequence.current
    setError(null)
    try {
      const next = await fetchCandidate(candidateId)
      if (sequence === readSequence.current) setDetail(next)
    } catch (cause) {
      if (sequence === readSequence.current) setError(messageOf(cause))
    }
  }, [candidateId])

  React.useEffect(() => {
    void readDetail()
    return () => { ++readSequence.current }
  }, [readDetail])

  if (detail === null) {
    return (
      <div style={{ position: 'fixed', inset: 0, zIndex: 45, background: 'rgba(0,0,0,0.35)', display: 'grid', placeItems: 'center', padding: 16 }}>
        <section role="dialog" aria-modal="true" aria-label="读取股票资料" style={{ ...card, width: 'min(420px, 100%)', color: color.text }}>
          <strong>{props.candidate.name} · {props.candidate.code}</strong>
          {error === null ? <span style={note} role="status">正在读取股票资料…</span> : <p style={errorText} role="alert">{error}</p>}
          <div style={row}>
            <button type="button" style={button(false)} onClick={() => props.onClose()}>取消</button>
            {error === null ? null : <button type="button" style={button(false)} onClick={() => void readDetail()}>重试读取</button>}
          </div>
        </section>
      </div>
    )
  }

  if (props.action === 'observe' || props.action === 'leave') {
    return <GroupPickerDialog mode={props.action} candidate={detail} currentGroups={detail.groups ?? []}
      disabled={props.disabled} onSubmit={props.onObservationSubmit} onClose={props.onClose} />
  }

  const notes = detail.notes ?? []
  return (
    <NoteSection securityId={detail.securityId} name={detail.name} code={detail.code}
      notes={notes} noteTotal={detail.noteTotal ?? notes.length} notesLimit={detail.notesLimit ?? 20}
      disabled={props.disabled} entry={{ surface: props.action === 'newNote' ? 'new' : 'all', onClose: props.onClose }}
      onChanged={async () => { await Promise.all([readDetail(), props.onNotesChanged()]) }} />
  )
}

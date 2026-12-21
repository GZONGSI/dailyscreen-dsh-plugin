import * as React from 'react'

import type { CandidateDetail, CandidateRow } from '../contracts/api.ts'
import { fetchCandidate } from './api.ts'
import { candidateControlText, candidateControls, type CandidateRowPanelAction } from './candidate-actions.ts'
import type { PendingCommand } from './commands.ts'
import { messageOf } from './error.ts'
import { NoteSection } from './notes.tsx'
import { GroupPickerDialog, GroupPopup } from './observation-actions.tsx'
import type { ObservationGroupCache } from './observation-group-cache.ts'
import { button, card, color, errorText, note, row } from './theme.ts'

interface CandidateRowPanelProps {
  anchor?: HTMLElement | DOMRect
  candidate: CandidateRow
  initialDetail?: CandidateDetail | null
  groupCache?: ObservationGroupCache
  action: CandidateRowPanelAction
  disabled: boolean
  onObservationSubmit: (command: PendingCommand) => Promise<boolean>
  onNotesChanged: () => Promise<void>
  onClose: (notice?: string) => void
}

/** 只读加载选组资料和笔记。归类写入由工作区提交。 */
export function CandidateRowPanel(props: CandidateRowPanelProps): React.ReactElement {
  const action = props.action
  const groupAction = action === 'observe' || action === 'leave'
  const [detail, setDetail] = React.useState<CandidateDetail | null>(() =>
    groupAction && props.initialDetail?.groups ? props.initialDetail : null)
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
    if (detail === null) void readDetail()
    return () => { ++readSequence.current }
  }, [readDetail, detail])

  const changed = detail !== null && groupAction && !candidateControls(detail).includes(action)
  if (detail === null || changed) {
    const status = <>
      <strong>{props.candidate.name} · {props.candidate.code}</strong>
      {changed ? <p style={errorText} role="alert">候选状态已变化，请关闭后重试。</p>
        : error === null ? <span style={note} role="status">正在读取证券资料…</span> : <p style={errorText} role="alert">{error}</p>}
      <div style={row}>
        <button type="button" style={button(false)} onClick={() => props.onClose()}>取消</button>
        {error === null ? null : <button type="button" style={button(false)} onClick={() => void readDetail()}>重试读取</button>}
      </div>
    </>
    if (groupAction && props.anchor) {
      return <GroupPopup anchor={props.anchor} label="读取证券资料" onClose={props.onClose}>{status}</GroupPopup>
    }
    return (
      <div style={{ position: 'fixed', inset: 0, zIndex: 45, background: 'rgba(0,0,0,0.35)', display: 'grid', placeItems: 'center', padding: 16 }}>
        <section role="dialog" aria-modal="true" aria-label="读取证券资料" style={{ ...card, width: 'min(420px, 100%)', color: color.text }}>
          {status}
        </section>
      </div>
    )
  }

  if (groupAction) {
    const title = candidateControlText(detail, action)
    const picker = <GroupPickerDialog inline={!!props.anchor} mode={action} title={title} candidate={detail} currentGroups={detail.groups ?? []}
      groupCache={props.groupCache}
      disabled={props.disabled} onSubmit={props.onObservationSubmit} onClose={props.onClose} />
    return props.anchor
      ? <GroupPopup anchor={props.anchor} label={title} onClose={props.onClose}>{picker}</GroupPopup>
      : picker
  }

  const notes = detail.notes ?? []
  return (
    <NoteSection securityId={detail.securityId} name={detail.name} code={detail.code}
      notes={notes} noteTotal={detail.noteTotal ?? notes.length} notesLimit={detail.notesLimit ?? 20}
      disabled={props.disabled} entry={{ surface: props.action === 'newNote' ? 'new' : 'all', onClose: props.onClose }}
      onChanged={async () => { await Promise.all([readDetail(), props.onNotesChanged()]) }} />
  )
}

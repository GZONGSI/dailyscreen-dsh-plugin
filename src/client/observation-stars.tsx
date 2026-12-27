import * as React from 'react'
import { GroupMark } from './group-colors.tsx'

import type { ObservationGroup, ObservationSecurity } from '../contracts/api.ts'
import { setObservationStar } from './api.ts'
import { rejected } from './commands.ts'
import { formatTime } from './time.ts'
import { messageOf } from './error.ts'
import { GroupPickerDialog } from './observation-actions.tsx'
import { button, color, note } from './theme.ts'

interface PendingStar {
  requestId: string
  groupId: string
  starred: boolean
  expectedRevision: number
}

export interface GroupStarSectionProps {
  security: ObservationSecurity
  busy?: boolean
  /** 星标成功后的业务事实回读；由调用方重新读取候选/详情。 */
  onChanged: () => void | Promise<void>
}

export function GroupStarSection(props: GroupStarSectionProps): React.ReactElement {
  const groups = props.security.groups ?? []
  const [joinOpen, setJoinOpen] = React.useState(false)
  const [pending, setPending] = React.useState<PendingStar | null>(null)
  const [busyGroup, setBusyGroup] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const disabled = props.busy === true

  const submit = async (group: ObservationGroup, starred: boolean, retry = false): Promise<void> => {
    if (busyGroup !== null || disabled || (pending !== null && !retry)) return
    const operation: PendingStar = retry && pending !== null
      ? pending
      : {
          requestId: crypto.randomUUID(),
          groupId: group.groupId,
          starred,
          expectedRevision: group.revision,
        }
    setBusyGroup(group.groupId)
    setError(null)
    try {
      await setObservationStar(operation.requestId, {
        groupId: group.groupId,
        securityId: props.security.securityId,
        starred: operation.starred,
        expectedRevision: operation.expectedRevision,
      })
      setPending(null)
      await props.onChanged()
    } catch (cause) {
      if (rejected(cause)) {
        setPending(null)
        setError(messageOf(cause))
        // 组版本已推进或关系已变化：重读后由用户按新事实再操作，不自动重发。
        await props.onChanged()
      } else {
        setPending(operation)
        setError('没有拿到星标的确定结果；可用原请求核对，不会重复写入。')
      }
    } finally {
      setBusyGroup(null)
    }
  }

  return (
    <section className="ds-star-section" aria-label="当前观察组">
      <header><strong>当前观察组</strong><span style={note}>{groups.length} 个</span></header>
      {groups.length === 0 ? (
        <button type="button" className="ds-detail-link" disabled={disabled} onClick={() => setJoinOpen(true)}>
          加入观察组
        </button>
      ) : (
        <ul>
          {groups.map(group => {
            const label = (group.starred ? '取消星标' : '加星') + ' · ' + group.name
            return <li key={group.groupId}>
              <button type="button" className="ds-star-toggle" data-group-id={group.groupId}
                aria-label={label} aria-description={label} aria-pressed={!!group.starred} aria-busy={busyGroup === group.groupId}
                disabled={disabled || busyGroup !== null || pending !== null}
                onClick={() => void submit(group, !group.starred)}>
                <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor"
                  strokeWidth="1.7" strokeLinejoin="round" fill={group.starred ? 'currentColor' : 'none'}>
                  <path d="M12 2.5l3 6.1 6.8 1-4.9 4.8 1.2 6.7-6.1-3.2-6.1 3.2 1.2-6.7-4.9-4.8 6.8-1z" />
                </svg>
              </button>
              <span><GroupMark id={group.groupId} />{group.name}</span>
              {group.joinedAt && <time style={note}>加入本组日期 {formatTime(group.joinedAt).slice(0, 10)}</time>}
            </li>
          })}
        </ul>
      )}
      {error === null ? null : <p style={{ ...note, color: color.error, margin: 0 }} role="alert">{error}</p>}
      {pending === null ? null : (
        <button type="button" style={button(false)} disabled={disabled || busyGroup !== null}
          onClick={() => {
            const group = groups.find((entry) => entry.groupId === pending.groupId)
            if (group === undefined) {
              setPending(null)
              setError('目标观察组已不在当前关系里，请重新读取后再设置星标。')
              return
            }
            void submit(group, pending.starred, true)
          }}>
          用原请求核对星标结果
        </button>
      )}
      {joinOpen ? (
        <GroupPickerDialog
          mode="observe"
          candidate={props.security}
          currentGroups={[]}
          disabled={disabled}
          onChanged={props.onChanged}
          onFeedback={(message, isError) => {
            if (isError === true) setError(message)
            else setError(null)
          }}
          onClose={() => setJoinOpen(false)}
        />
      ) : null}
    </section>
  )
}

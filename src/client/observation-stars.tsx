import * as React from 'react'

import type { ObservationGroup, ObservationSecurity } from '../contracts/api.ts'
import { setObservationStar } from './api.ts'
import { rejected } from './commands.ts'
import { messageOf } from './error.ts'
import { GroupPickerDialog, MAX_STAR_REASON } from './observation-actions.tsx'
import { badge, button, card, cardHeader, cardTitle, color, list, note, row, stack } from './theme.ts'

/**
 * 将观察关系的组内星标字段归一成完整的展示值。
 * 老数据没有星标字段时按「未加星、无理由」处理，不把缺失当错误。
 */
type GroupStarState = ObservationGroup & { starred: boolean; reason: string | null }

export function normalizeGroupStars(groups: readonly ObservationGroup[]): GroupStarState[] {
  return groups.map((group) => {
    return {
      ...group,
      starred: group.starred === true,
      reason: group.reason ?? null,
    }
  })
}

interface PendingStar {
  requestId: string
  groupId: string
  starred: boolean
  reason: string | null
  expectedRevision: number
}

export interface GroupStarSectionProps {
  security: ObservationSecurity
  busy?: boolean
  /** 未入组时是否给出「加入观察组并加星」入口；由各入口决定是否提供。 */
  allowJoin?: boolean
  /** 观察详情使用单一目标组；null 表示由用户选择。 */
  focusGroupId?: string | null
  /** 嵌在个股详情卡里时用分隔线代替第二层卡片，避免卡中卡。 */
  flat?: boolean
  /** 星标成功后的业务事实回读；由调用方重新读取候选/详情。 */
  onChanged: () => void | Promise<void>
}

/**
 * 个股详情里的组内星标区：逐组显示星标与理由，可直接加星/取消或编辑理由。
 *
 * 星标只挂在已存在的观察关系上；未入组时只能先「加入观察组并加星」，不伪造关系。
 * `expectedRevision` 用当前读到的组版本，组已变化时提示重新读取。
 */
export function GroupStarSection(props: GroupStarSectionProps): React.ReactElement {
  const groups = normalizeGroupStars(props.security.groups ?? [])
  const [joinOpen, setJoinOpen] = React.useState(false)
  const [editing, setEditing] = React.useState<{ groupId: string; reason: string } | null>(null)
  const [pending, setPending] = React.useState<PendingStar | null>(null)
  const [busyGroup, setBusyGroup] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [target, setTarget] = React.useState<string | null>(null)
  const disabled = props.busy === true
  const focused = props.focusGroupId !== undefined
  const currentGroup = groups.find((group) => group.groupId === (target ?? props.focusGroupId))

  React.useEffect(() => {
    setTarget(null)
    setEditing(null)
  }, [props.focusGroupId])

  const submit = async (group: GroupStarState, starred: boolean, reason: string | null, retry = false): Promise<void> => {
    if (busyGroup !== null || disabled || (pending !== null && !retry)) return
    const operation: PendingStar = retry && pending !== null
      ? pending
      : {
          requestId: crypto.randomUUID(),
          groupId: group.groupId,
          starred,
          reason: starred ? reason : null,
          expectedRevision: group.revision,
        }
    setBusyGroup(group.groupId)
    setError(null)
    try {
      await setObservationStar(operation.requestId, {
        groupId: group.groupId,
        securityId: props.security.securityId,
        starred: operation.starred,
        reason: operation.reason,
        expectedRevision: operation.expectedRevision,
      })
      setPending(null)
      setEditing(null)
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
    <section className="ds-star-section" data-flat={props.flat === true ? '' : undefined}
      style={props.flat === true
        ? { ...card, border: 0, borderTop: `1px solid ${color.border}`, borderRadius: 0, padding: '10px 0 0', gap: 6, background: 'transparent' }
        : { ...card, gap: 8 }}
      aria-label="组内星标">
      <div style={cardHeader}>
        <span style={props.flat === true ? { ...cardTitle, fontSize: 13, fontWeight: 650, color: color.muted } : cardTitle}>组内星标</span>
        {groups.length === 0
          ? <span style={badge('idle')}>未加入观察组</span>
          : props.flat === true ? null : <span style={note}>星标按观察组分别生效。</span>}
        <span style={{ flex: 1 }} />
      </div>
      {groups.length === 0 ? (
        <>
          <span style={note}>星标只属于某个观察组。加入观察组时可同时加星，也可以先加入、稍后再设置理由。</span>
          <div style={row}>
            {props.allowJoin === false ? (
              <span style={note}>这只证券尚未加入观察组。</span>
            ) : (
              <button type="button" style={button(true)} disabled={disabled} onClick={() => setJoinOpen(true)}>
                加入观察组并加星
              </button>
            )}
          </div>
        </>
      ) : (
        <>
        {focused ? (
          <select aria-label="星标所属观察组" value={currentGroup?.groupId ?? ''}
            disabled={disabled || busyGroup !== null || pending !== null}
            onChange={(event) => {
              setTarget(event.currentTarget.value)
              setEditing(null)
            }}>
            <option value="" disabled>选择星标所属组</option>
            {groups.map((group) => <option key={group.groupId} value={group.groupId}>{group.name}</option>)}
          </select>
        ) : null}
        <ul style={list}>
          {(focused ? groups.filter((group) => group.groupId === currentGroup?.groupId) : groups).map((group) => {
            const rowBusy = busyGroup === group.groupId
            const isEditing = editing?.groupId === group.groupId
            const locked = disabled || busyGroup !== null || pending !== null
            return (
              <li key={group.groupId} style={{ ...stack, gap: 4, paddingBlock: 6, borderTop: `1px solid ${color.border}` }}>
                <div style={row}>
                  <strong>{group.name}</strong>
                  {group.isDefault ? <span style={note}>默认组</span> : null}
                  <span style={badge(group.starred ? 'ok' : 'idle')}>{group.starred ? '★ 已加星' : '未加星'}</span>
                  <span style={note}>{group.memberCount} 只</span>
                  <span style={{ flex: 1 }} />
                  {rowBusy ? <span style={note}>正在保存…</span> : group.starred ? (
                    <>
                      <button type="button" style={button(false)} disabled={locked}
                        onClick={() => void submit(group, false, null)}>
                        取消星标
                      </button>
                      <button type="button" style={button(focused)} disabled={locked}
                        onClick={() => setEditing({ groupId: group.groupId, reason: group.reason ?? '' })}>
                        {focused ? '改理由' : '编辑理由'}
                      </button>
                    </>
                  ) : (
                    <>
                      <button type="button" style={button(props.flat === true ? false : true)} disabled={locked}
                        onClick={() => {
                          if (focused) setEditing({ groupId: group.groupId, reason: '' })
                          else void submit(group, true, null)
                        }}>
                        加星
                      </button>
                      {focused ? null : props.flat === true ? (
                        <button type="button" className="ds-detail-link" disabled={locked}
                          onClick={() => setEditing({ groupId: group.groupId, reason: '' })}>
                          加星并写理由
                        </button>
                      ) : (
                        <button type="button" style={button(false)} disabled={locked}
                          onClick={() => setEditing({ groupId: group.groupId, reason: '' })}>
                          加星并写理由
                        </button>
                      )}
                    </>
                  )}
                </div>
                {isEditing ? (
                  <form style={row} onSubmit={(event) => {
                    event.preventDefault()
                    if (editing !== null) void submit(group, true, editing.reason)
                  }}>
                    <input
                      type="text"
                      aria-label={`${group.name} 的星标理由`}
                      placeholder="组内关注理由（可选）"
                      value={editing.reason}
                      maxLength={MAX_STAR_REASON}
                      disabled={locked}
                      onChange={(event) => setEditing({ groupId: group.groupId, reason: event.target.value })}
                      style={{ flex: 1, minWidth: 0, padding: '4px 6px', borderRadius: 6, border: `1px solid ${color.borderStrong}`, background: 'transparent', color: 'inherit' }}
                    />
                    <button type="submit" style={button(true)} disabled={locked}>
                      {group.starred ? '保存理由' : '加星并保存理由'}
                    </button>
                    <button type="button" style={button(false)} disabled={locked} onClick={() => {
                      setEditing(null)
                    }}>
                      取消
                    </button>
                  </form>
                ) : props.flat === true ? (
                  group.starred && group.reason !== null
                    ? <span style={{ ...note, overflowWrap: 'anywhere' }}>理由：{group.reason}</span>
                    : null
                ) : (
                  <span style={note}>
                    {group.starred
                      ? group.reason === null ? '没有填写理由。' : `理由：${group.reason}`
                      : '未加星；可加星或加入时写理由。'}
                  </span>
                )}
              </li>
            )
          })}
        </ul>
        </>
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
            void submit(group, pending.starred, pending.reason, true)
          }}>
          用原请求核对星标结果
        </button>
      )}
      {joinOpen ? (
        <GroupPickerDialog
          mode="observe"
          candidate={props.security}
          currentGroups={[]}
          initialStar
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

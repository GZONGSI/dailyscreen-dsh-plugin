/**
 * 观察关系动作：加入/保留观察、跳过、移出观察组与调整已观察股票的多组归属。
 *
 * 状态门与版本核对在 Core：界面只收集组选择、提交带候选版本和受影响组版本的命令，
 * 过期时提示重新读取。关系整组替换不改变候选处理状态。
 * @module client/observation-actions
 */

import * as React from 'react'

import type {
  CandidateDetail,
  ObservationCandidateResult,
  ObservationGroup,
} from '../contracts/api.ts'
import { MAX_GROUP_NAME } from '../contracts/api.ts'
import type { JsonObject } from '../contracts/protocol.ts'
import * as api from './api.ts'
import { ApiFailure } from './api.ts'
import { recoverCommand, rejected, type PendingCommand } from './commands.ts'
import { messageOf } from './error.ts'
import { candidateStateLabel } from './labels.ts'
import { badge, button, color, errorText, note, row } from './theme.ts'

/** 响应丢失后保留在工作台的观察动作；刷新重建详情也不会丢掉原请求。 */
export interface ObservationPending {
  command: PendingCommand
  candidateId: string
  candidateName: string
  candidateCode: string
  kind: 'skip' | 'observe' | 'leave'
  navigation: { cursor: number; revision: number } | null
}

interface PickerProps {
  mode: 'observe' | 'leave' | 'membership'
  candidate: CandidateDetail
  currentGroups: ObservationGroup[]
  navigation?: { cursor: number; revision: number } | null
  disabled?: boolean
  onChanged: () => void | Promise<void>
  onFeedback: (message: string, error?: boolean) => void
  onSaved?: (message: string) => void | Promise<void>
  onPending?: (pending: ObservationPending) => void
  onPendingCleared?: () => void
  onClose: () => void
}

function pendingOf(
  operation: PendingCommand,
  candidate: CandidateDetail,
  kind: ObservationPending['kind'],
  navigation: ObservationPending['navigation'],
): ObservationPending {
  return {
    command: { name: operation.name, input: operation.input, requestId: operation.requestId },
    candidateId: candidate.candidateId,
    candidateName: candidate.name,
    candidateCode: candidate.code,
    kind,
    navigation,
  }
}

const TITLES = {
  observe: '加入 / 保留观察',
  leave: '移出观察组',
  membership: '调整观察关系',
} as const

function conflict(cause: unknown): boolean {
  return cause instanceof ApiFailure && cause.code === 'state-conflict'
}

/** 组选择对话框；三种模式共用加载、新建与版本核对。 */
function GroupPickerDialog(props: PickerProps): React.ReactElement {
  const [groups, setGroups] = React.useState<ObservationGroup[]>(props.mode === 'leave' ? props.currentGroups : [])
  const [selected, setSelected] = React.useState<string[]>([])
  const [loading, setLoading] = React.useState(props.mode !== 'leave')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [newName, setNewName] = React.useState('')
  const [creating, setCreating] = React.useState(false)
  const [pending, setPending] = React.useState<(PendingCommand & { onSaved: PickerProps['onSaved'] }) | null>(null)
  const [pendingCreate, setPendingCreate] = React.useState<PendingCommand | null>(null)
  const loaded = React.useRef(false)
  const flight = React.useRef(false)
  const currentIds = React.useMemo(
    () => props.currentGroups.map((group) => group.groupId),
    [props.currentGroups],
  )

  const loadGroups = React.useCallback(async (): Promise<void> => {
    if (props.mode === 'leave') {
      setGroups(props.currentGroups)
      setSelected(currentIds)
      loaded.current = true
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const result = await api.fetchObservationGroups()
      setGroups(result.groups)
      if (!loaded.current) {
        const defaults = result.groups.filter((group) => group.isDefault).map((group) => group.groupId)
        setSelected(currentIds.length > 0 ? currentIds : defaults)
        loaded.current = true
      }
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setLoading(false)
    }
  }, [currentIds, props.currentGroups, props.mode])

  React.useEffect(() => {
    void loadGroups()
  }, [loadGroups])

  const createGroup = async (retry = false): Promise<void> => {
    const name = newName.trim()
    if (!name || flight.current || pending !== null || (pendingCreate !== null && !retry)) return
    const operation = retry && pendingCreate !== null
      ? pendingCreate : { name: 'observation.group.create', input: { name }, requestId: crypto.randomUUID() }
    flight.current = true
    setCreating(true)
    setError(null)
    try {
      const result = (await recoverCommand(operation.name, operation.input, operation.requestId, retry)) as unknown as {
        group: ObservationGroup
      }
      setPendingCreate(null)
      setGroups((values) => [...values, result.group])
      setSelected((values) => [...values, result.group.groupId])
      setNewName('')
    } catch (cause) {
      setPendingCreate(rejected(cause) ? null : operation)
      setError(rejected(cause) ? messageOf(cause) : '新建观察组结果未知，可用原请求核对。')
    } finally {
      flight.current = false
      setCreating(false)
    }
  }

  const revisions = React.useMemo(() => {
    const map = new Map<string, number>()
    for (const group of groups) map.set(group.groupId, group.revision)
    return map
  }, [groups, props.currentGroups])

  const prepare = (): PendingCommand | null => {
    if (selected.length === 0 && props.mode !== 'membership') {
      setError('请至少选择一个观察组')
      return null
    }
    const union = [...new Set([...currentIds, ...selected])]
    const expectedGroups = union.flatMap((groupId) => {
      const revision = revisions.get(groupId)
      return revision === undefined ? [] : [{ groupId, revision }]
    })
    if (expectedGroups.length !== union.length) {
      setError('观察组列表已变化，请重新读取后再保存')
      return null
    }
    const command = props.mode === 'observe'
      ? 'observation.observe'
      : props.mode === 'leave'
        ? 'observation.leave'
        : 'observation.membership.save'
    const input: JsonObject = props.mode === 'membership'
      ? {
          securityId: props.candidate.securityId,
          groupIds: selected,
          expectedGroups,
        }
      : {
          candidateId: props.candidate.candidateId,
          groupIds: selected,
          expectedRevision: props.candidate.revision,
          expectedGroups,
        }
    return { name: command, input, requestId: crypto.randomUUID() }
  }

  const submit = async (retry = false): Promise<void> => {
    if (flight.current || pendingCreate !== null || (pending !== null && !retry)) return
    const command = retry ? pending : prepare()
    if (command === null) return
    const operation = retry && pending !== null ? pending : { ...command, onSaved: props.onSaved }
    flight.current = true
    setBusy(true)
    setError(null)
    try {
      const result = await recoverCommand(operation.name, operation.input, operation.requestId, retry)
      const nextStep = typeof result.nextStep === 'string'
        ? result.nextStep
        : props.mode === 'membership'
          ? '观察关系已保存。'
          : '本次归类已保存。'
      setPending(null)
      props.onPendingCleared?.()
      if (operation.onSaved !== undefined) {
        await operation.onSaved(nextStep)
      } else {
        await props.onChanged()
        props.onFeedback(nextStep)
      }
      props.onClose()
    } catch (cause) {
      if (rejected(cause)) {
        setPending(null)
        props.onPendingCleared?.()
        setError(messageOf(cause))
        if (conflict(cause)) {
          await props.onChanged()
          await loadGroups()
          props.onFeedback(messageOf(cause), true)
        }
      } else {
        setPending(operation)
        if (props.mode !== 'membership') {
          props.onPending?.(pendingOf(operation, props.candidate, props.mode, props.navigation ?? null))
        }
        setError('没有拿到确定结果；可用原请求核对，不会重复写入。')
      }
    } finally {
      flight.current = false
      setBusy(false)
    }
  }

  const locked = busy || creating || pending !== null || pendingCreate !== null

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 45, padding: 16 }}>
      <section
        role="dialog"
        aria-modal="true"
        aria-label={TITLES[props.mode]}
        style={{ width: 'min(480px, 100%)', maxHeight: '80vh', overflow: 'auto', background: 'var(--dsw-alias-bg-layer-1, #1f1f24)', color: color.text, border: `1px solid ${color.borderStrong}`, borderRadius: 10, padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}
      >
        <div style={row}>
          <strong>{TITLES[props.mode]}</strong>
          <span style={note}>{props.candidate.name} · {props.candidate.code}</span>
          <span style={{ flex: 1 }} />
          <span style={badge('idle')}>{candidateStateLabel(props.candidate.state, props.candidate.viewedAt)}</span>
        </div>
        {props.mode === 'observe' ? (
          <span style={note}>加入或保留所选观察组；原有关系保留，不改变已完成的其他组关系。</span>
        ) : null}
        {props.mode === 'leave' ? (
          <span style={note}>
            移出所选观察组；若仍在其他组则记为跳过，全部移出则记为暂不关注。取消不会改变状态。
          </span>
        ) : null}
        {props.mode === 'membership' ? (
          <span style={note}>勾选即属于该组；未勾选的组会移出。只改关系，不改变候选处理状态。</span>
        ) : null}
        {loading ? <span role="status" style={note}>正在读取观察组…</span> : null}
        {error === null ? null : <p style={errorText} role="alert">{error}</p>}
        {props.mode !== 'leave' ? (
          <form style={row} onSubmit={(event) => {
            event.preventDefault()
            void createGroup()
          }}>
            <input
              type="text"
              aria-label="新观察组名称"
              placeholder="新观察组名称"
              value={newName}
              maxLength={MAX_GROUP_NAME}
              disabled={locked || loading}
              onChange={(event) => setNewName(event.target.value)}
              style={{ flex: 1, minWidth: 0, padding: '4px 6px', borderRadius: 6, border: `1px solid ${color.borderStrong}`, background: 'transparent', color: 'inherit' }}
            />
            <button type="submit" style={button(false)} disabled={locked || loading || !newName.trim()}>
              {creating ? '正在新建…' : '新建观察组'}
            </button>
          </form>
        ) : null}
        <fieldset disabled={locked || loading} style={{ border: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
          <legend style={note}>观察组</legend>
          {groups.map((group) => (
            <label key={group.groupId} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <input
                type="checkbox"
                checked={selected.includes(group.groupId)}
                onChange={(event) => {
                  setSelected((values) => event.target.checked
                    ? [...values, group.groupId]
                    : values.filter((id) => id !== group.groupId))
                }}
              />
              <span>{group.name}{group.isDefault ? '（默认）' : ''}</span>
              <span style={note}>{group.memberCount} 只</span>
            </label>
          ))}
          {!loading && groups.length === 0 ? <span style={note}>还没有观察组，先新建一个。</span> : null}
        </fieldset>
        {props.mode === 'leave' && selected.length > 0 ? (
          <span style={note} role="status">
            {currentIds.some((id) => !selected.includes(id))
              ? '移出后仍在其他观察组，将以跳过完成本次归类。'
              : '移出后将完全离开观察组，并记为暂不关注。'}
          </span>
        ) : null}
        {pending === null ? null : (
          <button type="button" style={button(false)} disabled={busy} onClick={() => void submit(true)}>
            用原请求核对结果
          </button>
        )}
        {pendingCreate === null ? null : (
          <button type="button" style={button(false)} disabled={creating} onClick={() => void createGroup(true)}>
            核对新建观察组结果
          </button>
        )}
        <div style={{ ...row, justifyContent: 'flex-end' }}>
          <button type="button" style={button(false)} disabled={locked} onClick={props.onClose}>
            取消
          </button>
          <button
            type="button"
            style={button(true)}
            disabled={locked || loading || (props.mode !== 'membership' && selected.length === 0)}
            onClick={() => void submit()}
          >
            {busy ? '正在保存…' : props.mode === 'observe' ? '确认并完成归类' : props.mode === 'leave' ? '确认移出' : '保存观察关系'}
          </button>
        </div>
      </section>
    </div>
  )
}

export interface ObservationActionsProps {
  candidate: CandidateDetail
  /** 提交时的浏览位置；结果未知后即使详情按新修订重建，也能按原请求前进。 */
  navigation: { cursor: number; revision: number } | null
  disabled?: boolean
  onChanged: () => void | Promise<void>
  onFeedback: (message: string, error?: boolean) => void
  onSaved: (message: string) => Promise<void>
  onPending: (pending: ObservationPending) => void
  onPendingCleared: () => void
}

/** 候选卡里的观察动作。 */
export function ObservationActions(props: ObservationActionsProps): React.ReactElement | null {
  const [dialog, setDialog] = React.useState<'observe' | 'leave' | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const flight = React.useRef(false)
  const [pending, setPending] = React.useState<(PendingCommand & { onSaved: ObservationActionsProps['onSaved'] }) | null>(null)
  const pendingStates = props.candidate.state === 'pending' || props.candidate.state === 'later'
  const canLeave = props.candidate.observed &&
    (pendingStates || props.candidate.state === 'observed' || props.candidate.state === 'skipped')

  const skip = async (retry = false): Promise<void> => {
    if (flight.current || (pending !== null && !retry)) return
    const operation = retry && pending !== null ? pending : {
      name: 'observation.skip',
      input: { candidateId: props.candidate.candidateId, expectedRevision: props.candidate.revision },
      requestId: crypto.randomUUID(),
      onSaved: props.onSaved,
    }
    flight.current = true
    setBusy(true)
    setError(null)
    try {
      const result = (await recoverCommand(operation.name, operation.input, operation.requestId, retry)) as unknown as ObservationCandidateResult
      setPending(null)
      props.onPendingCleared()
      await operation.onSaved(result.nextStep)
    } catch (cause) {
      setPending(rejected(cause) ? null : operation)
      if (rejected(cause)) props.onPendingCleared()
      else props.onPending(pendingOf(operation, props.candidate, 'skip', props.navigation))
      const message = rejected(cause) ? messageOf(cause) : '跳过结果未知，可用原请求核对。'
      setError(message)
      props.onFeedback(message, true)
      if (conflict(cause)) await props.onChanged()
    } finally {
      flight.current = false
      setBusy(false)
    }
  }

  return (
    <>
      {pendingStates ? <button
        type="button"
        style={button(false)}
        disabled={props.disabled || busy || pending !== null}
        onClick={() => setDialog('observe')}
      >
        加入 / 保留观察
      </button> : null}
      {pendingStates ? <button
        type="button"
        style={button(false)}
        disabled={props.disabled || busy || pending !== null || !props.candidate.observed}
        title={props.candidate.observed ? '完成本次归类，观察关系保持不变' : '只有已在观察组的股票可以跳过'}
        onClick={() => void skip()}
      >
        跳过
      </button> : null}
      {pendingStates || canLeave ? <button
        type="button"
        style={button(false)}
        disabled={props.disabled || busy || pending !== null || !canLeave}
        onClick={() => setDialog('leave')}
      >
        移出观察组
      </button> : null}
      {pending === null ? null : (
        <button type="button" style={button(false)} disabled={busy} onClick={() => void skip(true)}>
          核对跳过结果
        </button>
      )}
      {error === null ? null : <span style={{ ...note, color: color.error }} role="alert">{error}</span>}
      {dialog === null ? null : (
        <GroupPickerDialog
          mode={dialog}
          candidate={props.candidate}
          currentGroups={props.candidate.groups ?? []}
          navigation={props.navigation}
          disabled={props.disabled}
          onChanged={props.onChanged}
          onSaved={props.onSaved}
          onFeedback={props.onFeedback}
          onPending={props.onPending}
          onPendingCleared={props.onPendingCleared}
          onClose={() => setDialog(null)}
        />
      )}
    </>
  )
}

export interface ObservationGroupEditorProps {
  candidate: CandidateDetail
  disabled?: boolean
  onChanged: () => void | Promise<void>
  onFeedback: (message: string, error?: boolean) => void
}

/** 观察详情里的多组归属编辑。 */
export function ObservationGroupEditor(props: ObservationGroupEditorProps): React.ReactElement {
  const [open, setOpen] = React.useState(false)
  return (
    <>
      <button type="button" style={button(false)} disabled={props.disabled} onClick={() => setOpen(true)}>
        调整观察关系
      </button>
      {open ? (
        <GroupPickerDialog
          mode="membership"
          candidate={props.candidate}
          currentGroups={props.candidate.groups ?? []}
          disabled={props.disabled}
          onChanged={props.onChanged}
          onFeedback={props.onFeedback}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  )
}

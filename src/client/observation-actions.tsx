/**
 * 观察关系动作：加入/保留观察、跳过、移出观察组与调整已观察股票的多组归属。
 *
 * 状态门与版本核对在 Core：界面只收集组选择、提交带候选版本和受影响组版本的命令，
 * 过期时提示重新读取。关系整组替换不改变候选处理状态。
 * @module client/observation-actions
 */

import { saveGroupColor } from './preferences.ts'
import { DetailIcon } from './icons.tsx'
import * as React from 'react'
import { GroupMark, GroupPalette } from './group-colors.tsx'

import type {
  ObservationSecurity,
  ObservationGroup,
} from '../contracts/api.ts'
import { MAX_GROUP_NAME } from '../contracts/api.ts'
import type { JsonObject } from '../contracts/protocol.ts'
import * as api from './api.ts'
import { ApiFailure } from './api.ts'
import { recoverCommand, rejected, type PendingCommand } from './commands.ts'
import { messageOf } from './error.ts'
import { candidateStateLabel } from './labels.ts'
import type { ObservationGroupCache } from './observation-group-cache.ts'
import { badge, button, color, errorText, note, row, stack } from './theme.ts'

export function GroupPopup({ anchor, label, onClose, children }: {
  anchor: HTMLElement | DOMRect
  label: string
  onClose: () => void
  children: React.ReactNode
}): React.ReactElement {
  const ref = React.useRef<HTMLDialogElement>(null)
  React.useLayoutEffect(() => {
    const panel = ref.current!
    const root = panel.closest('.dailyscreen-workbench')!
    const position = () => {
      const box = anchor instanceof HTMLElement ? anchor.getBoundingClientRect() : anchor
      const bounds = root.getBoundingClientRect()
      const left = Math.max(0, bounds.left) + 8
      const right = Math.min(innerWidth, bounds.right) - 8
      panel.style.maxWidth = right - left + 'px'
      // 让确认按钮与触发点基本对齐，顶部空间不足时向下展开。
      const center = box.left + box.width / 2
      const nearLeft = center < left + panel.offsetWidth / 2
      panel.toggleAttribute('data-left', nearLeft)
      const x = center - (nearLeft ? 58 : panel.offsetWidth - 58)
      const above = box.top - 6 - panel.offsetHeight
      const below = box.bottom + 6
      const flip = above < 8 && innerHeight - box.bottom > box.top
      panel.toggleAttribute('data-below', flip)
      panel.style.left = Math.max(left, Math.min(x, right - panel.offsetWidth)) + 'px'
      panel.style.top = Math.max(8, Math.min(flip ? below : above, innerHeight - panel.offsetHeight - 8)) + 'px'
    }
    panel.showModal()
    panel.querySelector<HTMLInputElement>('input[type=checkbox]:enabled')?.focus({ preventScroll: true })
    position()
    const observer = new ResizeObserver(position)
    observer.observe(panel)
    observer.observe(root)
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
      panel.close()
    }
  }, [anchor])
  const dismiss = () => {
    if (!ref.current?.querySelector('[data-detail-cancel]:disabled')) onClose()
  }
  return <dialog ref={ref} className="ds-group-popup" aria-label={label}
    onKeyDown={event => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
        event.preventDefault()
        event.stopPropagation()
        dismiss()
      }
    }}
    onCancel={event => { event.preventDefault(); dismiss() }}
    onClick={event => { if (event.target === event.currentTarget) dismiss() }}>
    <div>{children}</div>
  </dialog>
}

interface PickerProps {
  mode: 'observe' | 'leave' | 'membership'
  candidate: ObservationSecurity
  currentGroups: ObservationGroup[]
  availableGroups?: ObservationGroup[]
  groupCache?: ObservationGroupCache
  disabled?: boolean
  inline?: boolean
  title?: string
  onSubmit?: (command: PendingCommand) => boolean | Promise<boolean>
  onChanged?: () => void | Promise<void>
  onFeedback?: (message: string, error?: boolean) => void
  onClose: () => void
}

const TITLES = {
  observe: '加入 / 保留观察',
  leave: '移出观察组',
  membership: '调整观察关系',
} as const

function conflict(cause: unknown): boolean {
  return cause instanceof ApiFailure && cause.code === 'state-conflict'
}

function initialGroups({ mode, currentGroups, availableGroups, groupCache }: PickerProps): ObservationGroup[] | null {
  if (mode === 'leave') return currentGroups
  const cached = availableGroups ?? groupCache?.groups
  if (!cached) return null
  // 其他入口可能刚建组并加入当前证券。快照缺组时先补全，避免提交隐藏的勾选项。
  if (currentGroups.some(group => !cached.some(item => item.groupId === group.groupId))) return null
  return cached.map(group => currentGroups.find(item =>
    item.groupId === group.groupId && item.revision > group.revision) ?? group)
}

/** 组选择对话框；三种模式共用加载、新建与版本核对。 */
export function GroupPickerDialog(props: PickerProps): React.ReactElement {
  const [initial] = React.useState(() => initialGroups(props))
  const [groups, setGroups] = React.useState<ObservationGroup[]>(initial ?? [])
  const [selected, setSelected] = React.useState<string[]>(() => {
    if (!initial) return []
    const checked = props.currentGroups.length ? props.currentGroups : initial.filter(group => group.isDefault)
    return checked.map(group => group.groupId)
  })
  const [loading, setLoading] = React.useState(initial === null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [newColor, setNewColor] = React.useState('')
  const [newName, setNewName] = React.useState('')
  const [creating, setCreating] = React.useState(false)
  const [pending, setPending] = React.useState<PendingCommand | null>(null)
  const [pendingCreate, setPendingCreate] = React.useState<PendingCommand | null>(null)
  const loaded = React.useRef(initial !== null)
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
      const next = props.groupCache ? await props.groupCache.refresh() : (await api.fetchObservationGroups()).groups
      setGroups(next)
      setError(null)
      if (!loaded.current) {
        const defaults = next.filter((group) => group.isDefault).map((group) => group.groupId)
        setSelected(currentIds.length > 0 ? currentIds : defaults)
        loaded.current = true
      }
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setLoading(false)
    }
  }, [currentIds, props.currentGroups, props.mode, props.groupCache])

  React.useEffect(() => {
    if (!loaded.current) void loadGroups()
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
      if (newColor && !saveGroupColor(result.group.groupId, newColor)) setError('观察组已创建，颜色未能保存在本机。')
      setNewColor('')
      setNewName('')
      // 新建已单独保存，即使取消调整，工作表也要能看到新组。
      if (props.availableGroups) void props.onChanged?.()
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
    if (props.onSubmit !== undefined) {
      flight.current = true
      setBusy(true)
      setError(null)
      try {
        if (await props.onSubmit(command)) props.onClose()
        else setError('候选位置或状态已变化，请关闭窗口并核对工作台上的结果。')
      } finally {
        flight.current = false
        setBusy(false)
      }
      return
    }
    flight.current = true
    setBusy(true)
    setError(null)
    try {
      await recoverCommand(command.name, command.input, command.requestId, retry)
      setPending(null)
      await props.onChanged?.()
      props.onClose()
    } catch (cause) {
      if (rejected(cause)) {
        setPending(null)
        setError(messageOf(cause))
        if (conflict(cause)) {
          await props.onChanged?.()
          await loadGroups()
          props.onFeedback?.(messageOf(cause), true)
        }
      } else {
        setPending(command)
        setError('没有拿到确定结果；可用原请求核对，不会重复写入。')
      }
    } finally {
      flight.current = false
      setBusy(false)
    }
  }

  const locked = props.disabled || busy || creating || pending !== null || pendingCreate !== null

  const confirmLabel = props.mode === 'membership' ? '保存观察关系'
    : props.mode === 'leave' ? '确认移出'
    : !props.inline ? '确认并完成归类'
    : props.currentGroups.length ? '确认保留' : '确认加入'
  const content = (
    <>
      <div style={row}>
        <strong>{props.title ?? TITLES[props.mode]}</strong>
        <span style={note}>{props.candidate.name} · {props.candidate.code}</span>
        <span style={{ flex: 1 }} />
        {!props.inline && <span style={badge('idle')}>{candidateStateLabel(props.candidate.state)}</span>}
      </div>
      {!props.inline && props.mode === 'observe' ? (
        <span style={note}>加入或保留所选观察组。</span>
      ) : null}
      {!props.inline && props.mode === 'leave' ? (
        <span style={note}>
          移出所选观察组；仍在其他组时本次归类为已观察，全部移出则为暂不关注。
        </span>
      ) : null}
      {props.mode === 'membership' ? (
        <span style={note}>勾选即属于该组；未勾选的组会移出。</span>
      ) : null}
      {loading ? <span role="status" style={note}>正在读取观察组…</span> : null}
      {!loading && !loaded.current ? <button type="button" style={button(false)} onClick={() => void loadGroups()}>重新读取观察组</button> : null}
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
            style={{ flex: '1 1 100px', minWidth: 0, padding: '4px', borderRadius: 8, border: `1px solid ${color.borderStrong}`, background: 'transparent', color: 'inherit' }}
          />
          <button type="submit" style={button(false)} disabled={locked || loading || !newName.trim()}>
            {creating ? '正在新建…' : '新建观察组'}
          </button>
          {newName.trim() && <GroupPalette value={newColor} disabled={locked || loading} onChange={setNewColor} />}
        </form>
      ) : null}
      <fieldset disabled={locked || loading} style={{ border: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
        <legend style={note}>{props.inline ? `${props.mode === 'leave' ? '选择要移出的组' : '观察组'} · 已选 ${selected.length}` : '观察组'}</legend>
        {groups.map((group) => (
          <label key={group.groupId} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <input
              type="checkbox"
              checked={selected.includes(group.groupId)}
              onChange={(event) => {
                setSelected((values) => event.target.checked
                  ? [...values, group.groupId]
                  : values.filter((id) => id !== group.groupId))
              }}
            />
            <span><GroupMark id={group.groupId} />{group.name}{group.isDefault ? '（默认）' : ''}</span>
            <span style={note}>{group.memberCount} 只</span>
          </label>
        ))}
        {!loading && groups.length === 0 ? <span style={note}>还没有观察组，先新建一个。</span> : null}
      </fieldset>
      {props.mode === 'leave' && selected.length > 0 ? (
        <span style={note} role="status">
          {currentIds.some((id) => !selected.includes(id))
            ? '移出后仍属于其他观察组，本次归类为已观察。'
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
      <div className="ds-picker-actions" style={{ ...row, justifyContent: 'flex-end' }}>
        <button type="button" data-detail-cancel="" style={button(false)} disabled={locked} onClick={() => props.onClose()}>
          取消
        </button>
        <button
          type="button"
          style={props.mode === 'leave' ? button(false, true) : button(true)}
          disabled={locked || loading || !loaded.current || (props.mode !== 'membership' && selected.length === 0)}
          onClick={() => void submit()}
        >
          {busy ? '正在保存…' : confirmLabel}
        </button>
      </div>
    </>
  )
  if (props.inline) return content
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'var(--ds-scrim)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 45, padding: 16 }}>
      <section
        role="dialog"
        aria-modal="true"
        aria-label={props.title ?? TITLES[props.mode]}
        style={{ width: 'min(480px, 100%)', maxHeight: '80vh', overflow: 'auto', background: color.surface, color: color.text, border: `1px solid ${color.borderStrong}`, borderRadius: 12, padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}
      >
        {content}
      </section>
    </div>
  )
}

export interface ObservationGroupEditorProps {
  availableGroups?: ObservationGroup[]
  candidate: ObservationSecurity
  disabled?: boolean
  onChanged: () => void | Promise<void>
  onFeedback: (message: string, error?: boolean) => void
}

/** 观察详情里的多组归属编辑。 */
export function ObservationGroupEditor(props: ObservationGroupEditorProps): React.ReactElement {
  const [anchor, setAnchor] = React.useState<HTMLElement | null>(null)
  return (
    <>
      <button type="button" className="ds-observation-header-control ds-detail-icon" disabled={props.disabled} onClick={event => setAnchor(event.currentTarget)}
        aria-label="调整观察关系" aria-description="调整观察关系" aria-haspopup="dialog" aria-expanded={!!anchor}>
        <DetailIcon name="groups" />
      </button>
      {anchor ? (
        <GroupPopup anchor={anchor} label={TITLES.membership} onClose={() => setAnchor(null)}>
          <GroupPickerDialog inline
            mode="membership"
            availableGroups={props.availableGroups}
            candidate={props.candidate}
            currentGroups={props.candidate.groups ?? []}
            disabled={props.disabled}
            onChanged={props.onChanged}
            onFeedback={props.onFeedback}
            onClose={() => setAnchor(null)}
          />
        </GroupPopup>
      ) : null}
    </>
  )
}

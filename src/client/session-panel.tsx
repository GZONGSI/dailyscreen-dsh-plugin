/**
 * 会话页头的挂起/继续入口：读取当前会话的协作状态，显示一个小按钮。
 *
 * `none`/`released` → 「挂起」，`held` → 「已挂起 · 继续」。动作成功后回读真实状态，
 * 绝不在失败时假装切换。Host 没有协作路由（读状态 404/405）时安静降级，不渲染按钮。
 *
 * @module client/session-panel
 */

import * as React from 'react'

import type { SessionHoldState } from '../contracts/collaboration.ts'
import { ApiFailure, fetchCollaborationSession, holdCollaborationSession, resumeCollaborationSession } from './api.ts'
import { messageOf } from './error.ts'

/** 手动挂起的理由；协作面板里可读到这条人类可理解的说明。 */
const HOLD_REASON = '用户从会话页头手动挂起，等待显式继续。'

/** 页头按钮的一行文案；导出给测试与自动化验收核对。 */
export interface HoldActionView {
  kind: 'hold' | 'resume'
  label: string
  ariaLabel: string
}

/**
 * 把协作挂起状态映射成按钮文案。
 * @param state - 会话挂起状态；未知/未挂起都按可挂起处理。
 * @returns 按钮文本、可访问名称与动作类型。
 */
export function holdActionFor(state: SessionHoldState | null | undefined): HoldActionView {
  if (state === 'held') {
    return { kind: 'resume', label: '已挂起 · 继续', ariaLabel: 'DailyScreen 继续' }
  }
  return { kind: 'hold', label: '挂起', ariaLabel: 'DailyScreen 挂起' }
}

/** 页头按钮的轻量样式：不依赖工作台内部的 `--ds-*` 变量。 */
const buttonStyle: React.CSSProperties = {
  padding: '3px 10px',
  borderRadius: 8,
  border: '1px solid transparent',
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
  fontSize: 12,
  lineHeight: 1.5,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
}

type HoldStatus =
  | { phase: 'loading' }
  | { phase: 'ready'; state: SessionHoldState }
  | { phase: 'hidden' }
  | { phase: 'error'; message: string }

/** Host 未装载协作路由：没有可显示的状态，也不该显示错误。 */
function routeMissing(cause: unknown): boolean {
  return cause instanceof ApiFailure && (cause.status === 404 || cause.status === 405)
}

/**
 * 会话页头的挂起/继续按钮。
 * @param props.sessionId - 宿主注入的当前会话 id。
 * @returns 按钮；无会话、路由缺失或首次读取未完成时不渲染。
 */
export function SessionHoldAction(props: { sessionId?: string }): React.ReactElement | null {
  const sessionId = typeof props.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : undefined
  const [status, setStatus] = React.useState<HoldStatus>({ phase: 'loading' })
  const [busy, setBusy] = React.useState(false)
  const alive = React.useRef(true)

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const load = React.useCallback(async (): Promise<void> => {
    if (sessionId === undefined) {
      setStatus({ phase: 'hidden' })
      return
    }
    try {
      const read = await fetchCollaborationSession(sessionId)
      if (alive.current) setStatus({ phase: 'ready', state: read.session.hold.state })
    } catch (cause) {
      if (!alive.current) return
      if (routeMissing(cause)) setStatus({ phase: 'hidden' })
      else setStatus({ phase: 'error', message: messageOf(cause) })
    }
  }, [sessionId])

  React.useEffect(() => {
    void load()
  }, [load])

  if (status.phase === 'hidden' || status.phase === 'loading') return null

  const state = status.phase === 'ready' ? status.state : null
  const action = holdActionFor(state)
  const reason = status.phase === 'error' ? status.message : null
  const title = reason !== null
    ? `挂起状态不可用：${reason}`
    : busy
      ? '正在向宿主确认挂起状态…'
      : action.kind === 'resume'
        ? '解除挂起，让原生队列按宿主实际状态继续'
        : '把这个会话挂起，原生队列会停在它上面'

  const onToggle = async (): Promise<void> => {
    if (sessionId === undefined || busy || reason !== null) return
    setBusy(true)
    try {
      if (action.kind === 'resume') await resumeCollaborationSession(sessionId)
      else await holdCollaborationSession(sessionId, HOLD_REASON)
      await load()
    } catch (cause) {
      if (alive.current) setStatus({ phase: 'error', message: messageOf(cause) })
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  return (
    <button
      type="button"
      style={buttonStyle}
      className="ds-session-hold"
      data-dailyscreen-hold={state ?? 'unknown'}
      aria-label={action.ariaLabel}
      aria-pressed={state === 'held'}
      title={title}
      disabled={busy || reason !== null}
      onClick={() => void onToggle()}
    >
      {action.label}
    </button>
  )
}

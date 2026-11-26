/**
 * 「人工写入撞上在途 Agent 写入」的跨工作区提示。
 *
 * `POST /execute` 在返回 `status:'conflict'` 时原请求没有提交、也没有回执；API 层在这里
 * 记下这次冲突，工作台顶部的提示条展示同一条可定位原因并提供「打开协作面板」。状态和
 * 订阅都放在 React 之外，笔记、候选、观察等入口不需要各自复制一套提示逻辑。
 *
 * 提示同时持久到 `sessionStorage`：页面刷新后仍能恢复原因与冲突身份，让协作面板定位到
 * 原业务操作对应的那一条待裁决冲突。`dismissWriteConflict()` 只清内存提示，不删持久
 * 记录；只有冲突已收尾（面板确认或用户完成裁决）才用 `clearPersistedWriteConflict()`
 * 清掉。
 *
 * @module client/write-conflict
 */

import type { CollaborationConflict } from '../contracts/collaboration.ts'

/** 一条待处理的写入冲突提示；`conflict` 缺失时（例如刷新后恢复）只展示文字与打开面板的动作。 */
export interface WriteConflictNotice {
  message: string
  conflict: CollaborationConflict | null
  /** 冲突身份；刷新后仍能定位到协作面板里的同一条。 */
  conflictId: string | null
}

/**
 * 记下一次冲突提示的入参。冲突对象自带身份时不必重复传 `conflictId`，
 * API 层现有调用点因此不需要改。
 */
export interface WriteConflictInput {
  message: string
  conflict: CollaborationConflict | null
  conflictId?: string | null
}

/** 持久化记录；页面刷新后用它恢复提示与冲突定位。 */
export interface PersistedWriteConflict {
  conflictId: string | null
  message: string
  at: number
}

const STORAGE_KEY = 'dailyscreen.write-conflict'

let current: WriteConflictNotice | null = null
const listeners = new Set<(notice: WriteConflictNotice | null) => void>()

function publish(): void {
  for (const listener of [...listeners]) {
    try {
      listener(current)
    } catch {
      // 单个订阅者失败不影响其它提示入口。
    }
  }
}

function resolveConflictId(input: WriteConflictInput): string | null {
  const explicit = typeof input.conflictId === 'string' && input.conflictId !== '' ? input.conflictId : null
  if (explicit !== null) return explicit
  const fromConflict = input.conflict?.conflictId
  return typeof fromConflict === 'string' && fromConflict !== '' ? fromConflict : null
}

/** 读取持久记录；存储不可用或内容不合法时返回 null。 */
export function readPersistedWriteConflict(): PersistedWriteConflict | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (raw === null) return null
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return null
    const record = parsed as { conflictId?: unknown; message?: unknown; at?: unknown }
    if (typeof record.message !== 'string' || record.message === '') return null
    return {
      conflictId: typeof record.conflictId === 'string' && record.conflictId !== '' ? record.conflictId : null,
      message: record.message,
      at: typeof record.at === 'number' && Number.isFinite(record.at) ? record.at : 0,
    }
  } catch {
    return null
  }
}

function persist(record: PersistedWriteConflict): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(record))
  } catch {
    // 存储不可用时仍保留内存提示，刷新后无法找回属于可接受的降级。
  }
}

/** 从持久记录恢复当前提示（模块初始化与测试刷新场景共用）；没有记录时保持现状。 */
export function restorePersistedWriteConflict(): WriteConflictNotice | null {
  const saved = readPersistedWriteConflict()
  if (saved === null) return current
  current = { message: saved.message, conflict: null, conflictId: saved.conflictId }
  publish()
  return current
}

/** 记下一次明确的写入冲突（同一时间只展示最新一条），并持久化原因与冲突身份。 */
export function noteWriteConflict(input: WriteConflictInput): void {
  const conflictId = resolveConflictId(input)
  current = { message: input.message, conflict: input.conflict, conflictId }
  persist({ conflictId, message: input.message, at: Date.now() })
  publish()
}

/** 用户已读或已打开协作面板；只清内存提示，保留持久记录以便刷新后找回。 */
export function dismissWriteConflict(): void {
  current = null
  publish()
}

/**
 * 冲突已收尾时清掉持久记录；传 `conflictId` 时只清对应那条，避免误删另一条冲突的提示。
 * 内存里仍指向同一条冲突的提示也一并收起，避免刷新外的入口继续显示过期原因。
 * @param conflictId - 已收尾的冲突身份；缺省清空全部持久记录。
 */
export function clearPersistedWriteConflict(conflictId?: string): void {
  const saved = readPersistedWriteConflict()
  const matches = conflictId === undefined || (saved !== null && saved.conflictId === conflictId)
  if (matches) {
    try {
      sessionStorage.removeItem(STORAGE_KEY)
    } catch {
      // 存储不可用时没有持久记录可清。
    }
  }
  if (current !== null && (conflictId === undefined || current.conflictId === conflictId)) {
    current = null
    publish()
  }
}

/** 当前待展示的提示；组件挂载时用它初始化，避免错过挂载前的事件。 */
export function currentWriteConflict(): WriteConflictNotice | null {
  return current
}

/** 订阅提示变化；立即回调一次当前值，返回退订函数。 */
export function subscribeWriteConflict(listener: (notice: WriteConflictNotice | null) => void): () => void {
  listeners.add(listener)
  try {
    listener(current)
  } catch {
    // 初始化回调失败不应阻止订阅。
  }
  return () => {
    listeners.delete(listener)
  }
}

// 页面刷新后模块重新求值：把上次未收尾的冲突恢复成当前提示，toast 与面板定位因此不丢。
restorePersistedWriteConflict()

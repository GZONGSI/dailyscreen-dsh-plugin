/**
 * 「人工写入撞上在途 Agent 写入」的跨工作区提示。
 *
 * `POST /execute` 在返回 `status:'conflict'` 时原请求没有提交、也没有回执；API 层在这里
 * 记下这次冲突，工作台顶部的提示条展示同一条可定位原因并提供「打开协作面板」。状态和
 * 订阅都放在 React 之外，笔记、候选、观察等入口不需要各自复制一套提示逻辑。
 * @module client/write-conflict
 */

import type { CollaborationConflict } from '../contracts/collaboration.ts'

/** 一条待处理的写入冲突提示；`conflict` 缺失时只展示文字与打开面板的动作。 */
export interface WriteConflictNotice {
  message: string
  conflict: CollaborationConflict | null
}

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

/** 记下一次明确的写入冲突（同一时间只展示最新一条）。 */
export function noteWriteConflict(notice: WriteConflictNotice): void {
  current = notice
  publish()
}

/** 用户已读或已打开协作面板。 */
export function dismissWriteConflict(): void {
  current = null
  publish()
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

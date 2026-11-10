/**
 * 数据目录的独占锁：一个数据目录同时只允许一个活动的 Core worker。
 *
 * 锁是用 `wx` 独占创建出来的，所以"先到先得"由文件系统保证：
 * 第二个宿主连覆盖的机会都没有，只能看到 `EEXIST`。
 * 陈旧锁（记录的宿主进程已不在）会被下一个启动者接管。
 * @module host/worker-lock
 */

import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import * as path from 'node:path'

import { isRecord } from '../contracts/protocol.ts'

/** 锁文件名（与 Python 侧 `protocol.WORKER_LOCK` 一致）。 */
export const LOCK_FILENAME = 'worker.lock'

/** 锁文件内容；握手前 `pid` 暂时等于宿主进程。 */
export interface WorkerLockRecord {
  pid: number
  hostPid: number
  startedAt: string
}

/** 数据目录已被别的活动宿主/worker 占用。 */
export class LockBusyError extends Error {
  readonly code = 'data-dir-busy'

  constructor(message: string) {
    super(message)
    this.name = 'LockBusyError'
  }
}

function lockPath(dataDir: string): string {
  return path.join(dataDir, LOCK_FILENAME)
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return isRecord(error) && error.code === 'EPERM'
  }
}

/** 读锁文件；不存在或内容不可用时返回 null。 */
export function readLock(dataDir: string): WorkerLockRecord | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(lockPath(dataDir), 'utf8'))
    if (!isRecord(parsed)) return null
    const { pid, hostPid, startedAt } = parsed
    if (typeof pid !== 'number' || typeof hostPid !== 'number') return null
    return { pid, hostPid, startedAt: typeof startedAt === 'string' ? startedAt : '' }
  } catch {
    return null
  }
}

/**
 * 抢锁；成功时返回被接管的陈旧记录（没有则 null），被占用时抛 `LockBusyError`。
 * @param dataDir - 数据目录（已确保存在）。
 * @param startedAt - 本次占用开始时间，写进锁文件供排查。
 */
export function claimLock(dataDir: string, startedAt: string): WorkerLockRecord | null {
  const body = JSON.stringify({ pid: process.pid, hostPid: process.pid, startedAt } satisfies WorkerLockRecord)
  let stale: WorkerLockRecord | null = null

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(lockPath(dataDir), body, { encoding: 'utf8', flag: 'wx' })
      return stale
    } catch (error) {
      if (!(isRecord(error) && error.code === 'EEXIST')) throw error
    }
    const existing = readLock(dataDir)
    if (existing !== null && (isAlive(existing.hostPid) || isAlive(existing.pid))) {
      throw new LockBusyError(
        `数据目录 ${dataDir} 已被宿主 pid ${existing.hostPid}（worker pid ${existing.pid}）占用；` +
          '一个数据目录只允许一个活动 Core worker',
      )
    }
    stale = existing
    try {
      unlinkSync(lockPath(dataDir))
    } catch {
      // 已经被别人清掉：下一轮重新尝试独占创建
    }
  }
  throw new LockBusyError(`数据目录 ${dataDir} 的 worker 锁无法独占创建`)
}

/** 握完手后把 worker pid 写进锁文件（宿主 pid 保持不变）。 */
export function writeLockOwner(dataDir: string, record: WorkerLockRecord): void {
  try {
    writeFileSync(lockPath(dataDir), JSON.stringify(record), 'utf8')
  } catch {
    // 锁只是跨进程提示；写不进去不影响本次调用，进程内登记表仍然有效。
  }
}

/** 只删属于自己的锁；pid 对不上说明已被别人接管。 */
export function releaseLock(dataDir: string, pid: number): void {
  const existing = readLock(dataDir)
  if (existing === null || existing.pid !== pid) return
  try {
    unlinkSync(lockPath(dataDir))
  } catch {
    // 已经不存在
  }
}

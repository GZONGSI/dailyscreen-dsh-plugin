/**
 * 数据目录的独占锁：一个数据目录同时只允许一个活动的 Core worker。
 *
 * 锁是用 `wx` 独占创建出来的，所以"先到先得"由文件系统保证：
 * 第二个宿主连覆盖的机会都没有，只能看到 `EEXIST`。
 * 陈旧锁（记录的宿主进程已不在）会被下一个启动者接管。
 * @module host/worker-lock
 */

import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import * as path from 'node:path'

import { isRecord } from '../contracts/protocol.ts'

/** 锁文件名（与 Python 侧 `protocol.WORKER_LOCK` 一致）。 */
export const LOCK_FILENAME = 'worker.lock'

/**
 * 锁文件只有「独占创建」和「原子替换」两种写入方式：
 * 独占创建保证跨进程先到先得，`rename` 保证读方永远看不到半截内容。
 * 因此读不到内容只可能是别的进程刚创建还没写满（发布窗口内），
 * 这种锁只在超过宽限期后才按陈旧处理。
 */
const PUBLISH_GRACE_MS = 10_000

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

/** 锁文件的年龄（毫秒）；文件不在时返回 null。 */
function lockAgeMs(dataDir: string, nowMs: number): number | null {
  try {
    return nowMs - statSync(lockPath(dataDir)).mtimeMs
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
    if (existing === null) {
      // 读不到内容 = 别人刚独占创建还没写满（发布窗口）。此时删掉就是删别人的活动锁，
      // 会让两个宿主同时抢到同一个数据目录，所以只在宽限期过后才按陈旧锁处理。
      const age = lockAgeMs(dataDir, Date.now())
      if (age === null) continue
      if (age < PUBLISH_GRACE_MS) {
        throw new LockBusyError(
          `数据目录 ${dataDir} 的 worker 锁正在发布（${Math.round(age)}ms 前创建、内容尚不可读）；` +
            '若确认没有活动 worker，请删除该锁文件后重试',
        )
      }
      stale = null
      try {
        unlinkSync(lockPath(dataDir))
      } catch {
        // 已经被别人清掉：下一轮重新尝试独占创建
      }
      continue
    }
    if (isAlive(existing.hostPid) || isAlive(existing.pid)) {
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

/**
 * 握完手后把 worker pid 写进锁文件（宿主 pid 保持不变）。
 * 先写临时文件再 `rename` 原子替换：读方看到的要么是旧内容，要么是新内容，不会是空文件。
 */
export function writeLockOwner(dataDir: string, record: WorkerLockRecord): void {
  const target = lockPath(dataDir)
  const temp = `${target}.tmp`
  try {
    writeFileSync(temp, JSON.stringify(record), 'utf8')
    renameSync(temp, target)
  } catch {
    // 锁只是跨进程提示；写不进去不影响本次调用，进程内登记表仍然有效。
    try {
      unlinkSync(temp)
    } catch {
      // 临时文件可能根本没建出来
    }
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

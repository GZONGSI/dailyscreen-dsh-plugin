/**
 * 数据目录里的 Core 记录文件：连接端点、最近一次启动失败、OS 锁与诊断日志尾部。
 *
 * 这些读取都发生在启动关键路径上，因此一律同步、**从不抛错**：文件缺失、写了一半、
 * 或来自旧版本而形状不符时只当没有记录，让调用方回到「没找到可连接的 Core」，
 * 再走启动候选或提示用户，而不是把宿主请求拖进未捕获异常。
 * @module host/core-files
 */

import { createHash } from 'node:crypto'
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import * as path from 'node:path'

import { isRecord } from '../contracts/protocol.ts'

/** 连接记录文件名；Core 完成启动准备后原子发布。 */
export const CORE_ENDPOINT_FILE = 'core-endpoint.json'

/** 最近一次启动失败的文件名；只用于诊断。 */
export const CORE_STARTUP_FILE = 'core-startup.json'

/** 共享启动失败预算的文件名；按数据目录与目标运行版本累计。 */
export const CORE_FAILURES_FILE = 'core-failures.json'

/** 独立 Core 的诊断日志文件名。 */
export const CORE_LOG_FILE = 'core.log'

/** OS 锁文件名；沿用现有 Python worker 的锁，跨进程只允许一个写者。 */
export const CORE_LOCK_FILE = 'worker.lock'

/** 一份已发布的 Core 连接记录。 */
export interface CoreEndpoint {
  protocol: number
  instanceId: string
  dataDir: string
  host: string
  port: number
  token: string
  pid: number
  startedAt: string
  runVersion: string
  python: string
  schemaVersion: number
  capabilities: string[]
}

/** 最近一次启动失败的记录。 */
export interface CoreStartupFailure {
  at: string
  pid: number
  attempt: string
  /** 失败候选自己的实例 ID；用于预算去重（旧记录可能没有）。 */
  instanceId?: string
  code: string
  message: string
  durationMs: number
  dataDir: string
}

/** `worker.lock` 的内容快照；诊断用，真正的互斥由 Python 的 OS 锁裁定。 */
export interface CoreLockRecord {
  pid: number
  hostPid?: number
  startedAt?: string
}

/** 诊断日志尾部最多回读的字节数。 */
const LOG_TAIL_BYTES = 64 * 1024

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** 读取并解析一个 JSON 对象；任何失败都当作没有记录。 */
function readJsonRecord(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** 去掉结尾分隔符，但保留盘符根目录（`C:\` 不能变成 `C:`）。 */
function trimTrailingSeparators(value: string): string {
  const root = path.parse(value).root
  let end = value.length
  while (end > root.length && (value[end - 1] === '\\' || value[end - 1] === '/')) end -= 1
  return value.slice(0, end)
}

function endpointToken(value: Record<string, unknown>): string | null {
  if (value.runtimeCredential !== true) return isText(value.token) ? value.token : null
  if (!isText(value.dataDir) || !isText(value.instanceId)) return null
  const xdgRuntimeDir = process.env.XDG_RUNTIME_DIR ?? ''
  const base = process.platform === 'win32'
    ? path.join(path.dirname(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local')), 'LocalLow', 'DailyScreen')
    : path.join(path.isAbsolute(xdgRuntimeDir) ? xdgRuntimeDir : path.join(homedir(), '.local', 'state'), 'dailyscreen')
  const filename = `${createHash('sha256').update(value.dataDir).digest('hex')}.json`
  const credential = readJsonRecord(path.join(base, 'run', filename))
  return credential?.instanceId === value.instanceId && isText(credential.token) ? credential.token : null
}

function toEndpoint(value: Record<string, unknown>): CoreEndpoint | null {
  const capabilities = value.capabilities
  const token = endpointToken(value)
  if (
    !isPositiveInteger(value.protocol) ||
    !isText(value.instanceId) ||
    !isText(value.dataDir) ||
    !isText(value.host) ||
    !isPositiveInteger(value.port) ||
    token === null ||
    !isPositiveInteger(value.pid) ||
    !isText(value.startedAt) ||
    // 运行版本由宿主在启动候选时传入；直接运行的 Core 可能为空，仍应按有效记录读取。
    typeof value.runVersion !== 'string' ||
    !isText(value.python) ||
    !isPositiveInteger(value.schemaVersion) ||
    !Array.isArray(capabilities) ||
    !capabilities.every(isText)
  ) {
    return null
  }
  return {
    protocol: value.protocol,
    instanceId: value.instanceId,
    dataDir: value.dataDir,
    host: value.host,
    port: value.port,
    token,
    pid: value.pid,
    startedAt: value.startedAt,
    runVersion: value.runVersion,
    python: value.python,
    schemaVersion: value.schemaVersion,
    capabilities: [...capabilities],
  }
}

function toStartupFailure(value: Record<string, unknown>): CoreStartupFailure | null {
  if (
    !isText(value.at) ||
    !isPositiveInteger(value.pid) ||
    !isText(value.attempt) ||
    !isText(value.code) ||
    !isText(value.message) ||
    !isNonNegativeNumber(value.durationMs) ||
    !isText(value.dataDir)
  ) {
    return null
  }
  const failure: CoreStartupFailure = {
    at: value.at,
    pid: value.pid,
    attempt: value.attempt,
    code: value.code,
    message: value.message,
    durationMs: value.durationMs,
    dataDir: value.dataDir,
  }
  if (isText(value.instanceId)) failure.instanceId = value.instanceId
  return failure
}

function toLockRecord(value: Record<string, unknown>): CoreLockRecord | null {
  if (!isPositiveInteger(value.pid)) return null
  const record: CoreLockRecord = { pid: value.pid }
  // 可选字段只在形状正确时保留；旧版本留下的半个文件仍可用于诊断。
  if (isPositiveInteger(value.hostPid)) record.hostPid = value.hostPid
  if (isText(value.startedAt)) record.startedAt = value.startedAt
  return record
}

/**
 * 把目录变成可用于比较的绝对路径；目录存在时解析符号链接与 Windows junction。
 * 返回值保留文件系统给出的实际大小写。
 */
export function canonicalDir(value: string): string {
  const resolved = path.resolve(value)
  try {
    return realpathSync.native(resolved)
  } catch {
    try {
      return realpathSync(resolved)
    } catch {
      return resolved
    }
  }
}

/** 两个路径是否指向同一个数据目录；Windows 上大小写不敏感。 */
export function sameDir(left: string, right: string): boolean {
  const a = trimTrailingSeparators(canonicalDir(left))
  const b = trimTrailingSeparators(canonicalDir(right))
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** 读取已发布的连接记录；缺失、损坏或形状不符时为 null。 */
export function readCoreEndpoint(dataDir: string): CoreEndpoint | null {
  const record = readJsonRecord(path.join(dataDir, CORE_ENDPOINT_FILE))
  return record === null ? null : toEndpoint(record)
}

/**
 * 读取仍属于当前持锁进程的连接记录；陈旧记录一律按 null 处理。
 *
 * 连接记录与锁记录不是一次原子读取：另一个 Core 可能刚取得锁并发布新记录。
 * 因此这里只做「组合快照」判断，**不删除任何文件**——删除会在两次读取之间
 * 误删新实例的记录。真正的清理由 Core 自己在收尾时按实例 ID 完成。
 */
export function readActiveCoreEndpoint(dataDir: string): CoreEndpoint | null {
  const lock = readCoreLock(dataDir)
  if (lock === null || !isProcessAlive(lock.pid)) return null
  const record = readCoreEndpoint(dataDir)
  if (record === null || record.pid !== lock.pid) return null
  return record
}

/** 读取最近一次启动失败；只用于说明「为什么没起来」。 */
export function readCoreStartupFailure(dataDir: string): CoreStartupFailure | null {
  const record = readJsonRecord(path.join(dataDir, CORE_STARTUP_FILE))
  return record === null ? null : toStartupFailure(record)
}

/** 读取锁文件快照；只有 pid 是硬性要求。 */
export function readCoreLock(dataDir: string): CoreLockRecord | null {
  const record = readJsonRecord(path.join(dataDir, CORE_LOCK_FILE))
  return record === null ? null : toLockRecord(record)
}

/** 进程是否仍然存在。没有权限发信号（EPERM）说明进程活着。 */
export function isProcessAlive(pid: number): boolean {
  if (!isPositiveInteger(pid)) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** 读取 `core.log` 的尾部若干行；只回读最后 64 KiB，缺失或不可读时返回空数组。 */
export function readCoreLogTail(dataDir: string, maxLines = 20): string[] {
  const limit = Number.isFinite(maxLines) ? Math.floor(maxLines) : 0
  if (limit <= 0) return []
  const file = path.join(dataDir, CORE_LOG_FILE)
  let fd: number | undefined
  try {
    const size = statSync(file).size
    if (size === 0) return []
    const length = Math.min(size, LOG_TAIL_BYTES)
    const buffer = Buffer.alloc(length)
    fd = openSync(file, 'r')
    const bytesRead = readSync(fd, buffer, 0, length, size - length)
    return buffer
      .subarray(0, bytesRead)
      .toString('utf8')
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.trim() !== '')
      .slice(-limit)
  } catch {
    return []
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // 文件已经不可用；尾部读取本来也只是诊断
      }
    }
  }
}

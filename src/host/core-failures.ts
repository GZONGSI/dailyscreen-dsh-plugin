/**
 * 共享启动失败预算：按「数据目录 + 目标运行版本」累计短命的启动失败。
 *
 * 两个宿主同时盯着同一个坏版本时，各自重试会互相放大；预算文件放在数据目录里，
 * 两端读到同一份连续失败次数，到上限后一起冷却。它只是诊断和限流用的旁路记录，
 * **任何 I/O 错误都必须被吞掉**——预算写不进去不能拦住宿主启动。
 * @module host/core-failures
 */

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import * as path from 'node:path'

import { isRecord } from '../contracts/protocol.ts'
import { CORE_FAILURES_FILE } from './core-files.ts'

/** 预算文件内容；目标运行版本决定归属，解释器只作为诊断记录。 */
export interface CoreFailureState {
  version: string
  python: string
  consecutive: number
  lastAt: string
  lastCode?: string
  lastMessage?: string
  blockedUntil?: string
}

/**
 * 预算的配置与注入点。
 *
 * `python` 只用于记录最近一次尝试的解释器，不参与归属判断：两端可能使用各自的
 * 隔离 venv，但指向同一数据目录与同一运行版本时必须共享同一个自动重试上限。
 */
export interface CoreFailureStoreOptions {
  dataDir: string
  runVersion: string
  python: string
  now?: () => number
  maxConsecutive?: number
  cooldownMs?: number
  windowMs?: number
  shortLivedMs?: number
}

const DEFAULT_MAX_CONSECUTIVE = 3
const DEFAULT_COOLDOWN_MS = 60_000
const DEFAULT_WINDOW_MS = 10 * 60_000
const DEFAULT_SHORT_LIVED_MS = 60_000

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function isTimestamp(value: unknown): value is string {
  return isText(value) && Number.isFinite(Date.parse(value))
}

function failureFile(dataDir: string): string {
  return path.join(dataDir, CORE_FAILURES_FILE)
}

function toFailureState(value: Record<string, unknown>): CoreFailureState | null {
  if (
    !isText(value.version) ||
    !isText(value.python) ||
    !isPositiveInteger(value.consecutive) ||
    !isTimestamp(value.lastAt)
  ) {
    return null
  }
  if (value.lastCode !== undefined && !isText(value.lastCode)) return null
  if (value.lastMessage !== undefined && !isText(value.lastMessage)) return null
  if (value.blockedUntil !== undefined && !isTimestamp(value.blockedUntil)) return null
  const state: CoreFailureState = {
    version: value.version,
    python: value.python,
    consecutive: value.consecutive,
    lastAt: value.lastAt,
  }
  if (value.lastCode !== undefined) state.lastCode = value.lastCode
  if (value.lastMessage !== undefined) state.lastMessage = value.lastMessage
  if (value.blockedUntil !== undefined) state.blockedUntil = value.blockedUntil
  return state
}

function readFailureState(dataDir: string): CoreFailureState | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(failureFile(dataDir), 'utf8'))
    return isRecord(parsed) ? toFailureState(parsed) : null
  } catch {
    return null
  }
}

function writeFailureState(dataDir: string, state: CoreFailureState): void {
  try {
    mkdirSync(dataDir, { recursive: true })
    const file = failureFile(dataDir)
    // 两个宿主可能同时写预算：临时文件名带进程与随机后缀，避免互相覆盖对方的
    // 半成品后 rename 出一个不完整文件。
    const temp = `${file}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`
    writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    // 原子发布：另一端读到的要么是旧预算，要么是完整的新预算。
    renameSync(temp, file)
  } catch {
    // 诊断预算不能影响启动；写不进去就只丢这一条记录
  }
}

function removeFailureFile(dataDir: string): void {
  try {
    unlinkSync(failureFile(dataDir))
  } catch {
    // 文件可能已经不存在，或另一端正持有；都按「已清空」处理
  }
}

/** 一个数据目录上的共享启动失败预算。 */
export class CoreFailureStore {
  readonly #dataDir: string
  readonly #runVersion: string
  readonly #python: string
  readonly #now: () => number
  readonly #maxConsecutive: number
  readonly #cooldownMs: number
  readonly #windowMs: number
  readonly #shortLivedMs: number

  constructor(options: CoreFailureStoreOptions) {
    this.#dataDir = options.dataDir
    this.#runVersion = options.runVersion
    this.#python = options.python
    this.#now = options.now ?? Date.now
    this.#maxConsecutive = options.maxConsecutive ?? DEFAULT_MAX_CONSECUTIVE
    this.#cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS
    this.#windowMs = options.windowMs ?? DEFAULT_WINDOW_MS
    this.#shortLivedMs = options.shortLivedMs ?? DEFAULT_SHORT_LIVED_MS
  }

  /** 当前目标版本的预算；没有记录、记录损坏或属于别的运行版本时为 null。 */
  get state(): CoreFailureState | null {
    const state = readFailureState(this.#dataDir)
    if (state === null) return null
    if (state.version !== this.#runVersion) return null
    return state
  }

  /** 仍在生效的冷却截止时间（epoch ms）；没有冷却、已过期或目标不符时为 null。 */
  blockedUntil(): number | null {
    const state = this.state
    if (state?.blockedUntil === undefined) return null
    const at = Date.parse(state.blockedUntil)
    return Number.isFinite(at) && at > this.#now() ? at : null
  }

  /**
   * 记录一次启动失败。
   *
   * 正常争锁（`data-dir-busy`）不是坏版本；活过 `shortLivedMs` 的进程失败在启动之后，
   * 也不构成启动循环——这两种都不计入预算。
   */
  recordFailure(input: { code: string; message: string; durationMs: number }): void {
    if (input.code === 'data-dir-busy') return
    if (input.durationMs > this.#shortLivedMs) return

    const now = this.#now()
    const existing = this.state
    const previousAt = existing === null ? Number.NaN : Date.parse(existing.lastAt)
    const withinWindow = Number.isFinite(previousAt) && now - previousAt <= this.#windowMs
    const consecutive = existing !== null && withinWindow ? existing.consecutive + 1 : 1

    const candidate = consecutive >= this.#maxConsecutive ? now + this.#cooldownMs : null
    const previousBlockedText = existing?.blockedUntil
    const previousBlocked = previousBlockedText === undefined ? Number.NaN : Date.parse(previousBlockedText)
    // 已有的冷却更长时不要缩短：另一端可能刚按更长的冷却写入过。
    const blockedUntil =
      Number.isFinite(previousBlocked) && previousBlocked > now && (candidate === null || previousBlocked > candidate)
        ? previousBlocked
        : candidate

    const state: CoreFailureState = {
      version: this.#runVersion,
      python: this.#python,
      consecutive,
      lastAt: new Date(now).toISOString(),
      lastCode: input.code,
      lastMessage: input.message,
    }
    if (blockedUntil !== null) state.blockedUntil = new Date(blockedUntil).toISOString()
    writeFailureState(this.#dataDir, state)
  }

  /** 启动成功后清空本目标的预算；不会动其他版本的预算。 */
  recordSuccess(): void {
    if (this.state === null) return
    removeFailureFile(this.#dataDir)
  }

  /** 无条件删除预算文件（维护或测试用）。 */
  clear(): void {
    removeFailureFile(this.#dataDir)
  }
}

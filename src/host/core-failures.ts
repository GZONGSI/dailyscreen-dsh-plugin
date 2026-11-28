/**
 * 共享启动失败预算：按「数据目录 + 目标运行版本」累计短命的启动失败。
 *
 * 两个宿主同时盯着同一个坏版本时，各自重试会互相放大；预算文件放在数据目录里，
 * 两端读到同一份连续失败记录，到上限后一起冷却。它只是诊断和限流用的旁路记录，
 * **任何 I/O 错误都必须被吞掉**——预算写不进去不能拦住宿主启动。
 *
 * 文件格式是只追加的 JSONL 事件，而不是「读计数 → 原子替换」的单个对象：
 * 两个宿主可能同时读到计数 N 再各写回 N+1，原子替换只保证文件完整，仍会少计。
 * 追加一行由 OS 追加写入原子完成，读时再归并：
 * - 失败事件带 `instanceId` 时按实例去重（同一 Core 崩溃会被两端同时看到）；
 * - 成功事件（`ok: true`）之前的失败不再计入，相当于清空预算；
 * - 窗口外的旧事件忽略。
 * 旧版本留下的单个 JSON 对象仍可读，会转换成等价的失败事件。
 * @module host/core-failures
 */

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import * as path from 'node:path'

import { isRecord } from '../contracts/protocol.ts'
import { CORE_FAILURES_FILE } from './core-files.ts'

/** 预算状态；由事件流即时归并得出，不是落盘对象的原样回读。 */
export interface CoreFailureState {
  version: string
  python: string
  consecutive: number
  lastAt: string
  lastCode?: string
  lastMessage?: string
  lastInstanceId?: string
  blockedUntil?: string
}

/** 一条失败事件。 */
interface CoreFailureEvent {
  version: string
  python: string
  at: string
  code: string
  message: string
  durationMs?: number
  instanceId?: string
}

/** 一条成功事件：表示此前的失败连续记录到此为止。 */
interface CoreSuccessEvent {
  version: string
  at: string
  ok: true
}

type CoreEvent = CoreFailureEvent | CoreSuccessEvent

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
/** 单次读取最多回看的事件行数，避免异常大的文件拖慢启动路径。 */
const MAX_EVENTS = 256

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

function isSuccessRecord(value: Record<string, unknown>): value is CoreSuccessEvent & Record<string, unknown> {
  return value.ok === true && isText(value.version) && isTimestamp(value.at)
}

/** 联合类型里识别成功事件（不依赖索引签名）。 */
function isSuccessEvent(value: CoreEvent): value is CoreSuccessEvent {
  return 'ok' in value && value.ok === true
}

function toFailureEvent(value: Record<string, unknown>): CoreFailureEvent | null {
  if (!isText(value.version) || !isTimestamp(value.at) || !isText(value.code)) return null
  const event: CoreFailureEvent = {
    version: value.version,
    python: isText(value.python) ? value.python : '',
    at: value.at,
    code: value.code,
    message: typeof value.message === 'string' ? value.message : '',
  }
  if (typeof value.durationMs === 'number' && Number.isFinite(value.durationMs) && value.durationMs >= 0) {
    event.durationMs = value.durationMs
  }
  if (isText(value.instanceId)) event.instanceId = value.instanceId
  return event
}

/**
 * 旧格式（单个 JSON 对象）迁移成事件。
 *
 * 旧记录的 `consecutive` 可能是 1..N；给每条生成不同的合成实例 ID，
 * 让新的「按实例去重」规则不会把它们合并成一次。
 */
function legacyEvents(value: Record<string, unknown>): CoreEvent[] | null {
  if (!isText(value.version) || !isPositiveInteger(value.consecutive) || !isTimestamp(value.lastAt)) return null
  const count = Math.min(value.consecutive, MAX_EVENTS)
  const last = Date.parse(value.lastAt)
  const events: CoreEvent[] = []
  for (let index = 0; index < count; index += 1) {
    events.push({
      version: value.version,
      python: isText(value.python) ? value.python : '',
      at: new Date(last - (count - 1 - index)).toISOString(),
      code: isText(value.lastCode) ? value.lastCode : 'startup-timeout',
      message: isText(value.lastMessage) ? value.lastMessage : '',
      instanceId: `legacy-${index}`,
    })
  }
  return events
}

/** 读取全部事件；损坏的行跳过，旧对象格式自动迁移。 */
function readEvents(dataDir: string): CoreEvent[] {
  let raw: string
  try {
    raw = readFileSync(failureFile(dataDir), 'utf8')
  } catch {
    return []
  }
  const trimmed = raw.trim()
  if (trimmed === '') return []
  // 旧格式是完整 JSON（可能带缩进换行）；先整体解析一次，失败再按行读。
  try {
    const whole: unknown = JSON.parse(trimmed)
    if (isRecord(whole)) {
      const migrated = legacyEvents(whole)
      if (migrated !== null) return migrated
    }
  } catch {
    // 不是单个 JSON 对象，按 JSONL 处理
  }
  const events: CoreEvent[] = []
  for (const line of trimmed.split(/\r?\n/)) {
    const text = line.trim()
    if (text === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      continue
    }
    if (!isRecord(parsed)) continue
    if (isSuccessRecord(parsed)) {
      events.push({ version: parsed.version, at: parsed.at, ok: true })
      continue
    }
    const event = toFailureEvent(parsed)
    if (event !== null) events.push(event)
  }
  return events.slice(-MAX_EVENTS)
}

/** 追加一条事件；失败只会丢这一条诊断，不影响宿主启动。 */
function appendEvent(dataDir: string, event: CoreEvent): void {
  try {
    mkdirSync(dataDir, { recursive: true })
    appendFileSync(failureFile(dataDir), `${JSON.stringify(event)}\n`, 'utf8')
  } catch {
    // 诊断预算不能影响启动；写不进去就只丢这一条记录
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

  /** 「短命」上限：超过这个存活时间的失败不算启动循环。 */
  get shortLivedMs(): number {
    return this.#shortLivedMs
  }

  /** 当前目标版本的预算；没有记录或属于别的运行版本时为 null。 */
  get state(): CoreFailureState | null {
    const events = readEvents(this.#dataDir)
    // 最后一条「本目标版本」的成功事件之后才是这一轮连续失败；其他版本的
    // 成功只能清它自己的预算，不能顺带清掉本版本。
    let start = 0
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event !== undefined && isSuccessEvent(event) && event.version === this.#runVersion) {
        start = index + 1
        break
      }
    }
    const now = this.#now()
    const windowStart = now - this.#windowMs
    const seenInstances = new Set<string>()
    let consecutive = 0
    let last: CoreFailureEvent | null = null
    for (const event of events.slice(start)) {
      if (isSuccessEvent(event)) continue
      const failure = event
      if (failure.version !== this.#runVersion) continue
      const at = Date.parse(failure.at)
      if (!Number.isFinite(at) || at < windowStart) continue
      // 两个宿主会同时观察同一个实例的退出；按实例只计一次。
      if (failure.instanceId !== undefined) {
        if (seenInstances.has(failure.instanceId)) continue
        seenInstances.add(failure.instanceId)
      }
      consecutive += 1
      if (last === null || at >= Date.parse(last.at)) last = failure
    }
    if (last === null) return null
    const state: CoreFailureState = {
      version: this.#runVersion,
      python: last.python === '' ? this.#python : last.python,
      consecutive,
      lastAt: last.at,
    }
    if (last.code !== '') state.lastCode = last.code
    if (last.message !== '') state.lastMessage = last.message
    if (last.instanceId !== undefined) state.lastInstanceId = last.instanceId
    const blockedAt = Date.parse(last.at) + this.#cooldownMs
    if (consecutive >= this.#maxConsecutive && blockedAt > now) {
      state.blockedUntil = new Date(blockedAt).toISOString()
    }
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
   * 也不构成启动循环——这两种都不计入预算。同一实例的重复记录（两个宿主同时观察
   * 到一次退出）在读取时按 `instanceId` 去重。
   *
   * `version` 是这次失败所属的 Core 运行版本。本端启动的候选默认使用目标版本；
   * 接上另一端已有的 Core 时，失败必须记到实际连接的 `runVersion`，否则会把
   * 另一个版本的失败算进本端目标版本的预算。
   */
  recordFailure(input: {
    code: string
    message: string
    durationMs: number
    instanceId?: string
    version?: string
  }): void {
    if (input.code === 'data-dir-busy') return
    if (input.durationMs > this.#shortLivedMs) return
    const version = input.version !== undefined && input.version.trim() !== '' ? input.version : this.#runVersion

    const event: CoreFailureEvent = {
      version,
      python: this.#python,
      at: new Date(this.#now()).toISOString(),
      code: input.code,
      message: input.message,
      durationMs: Math.max(0, Math.round(input.durationMs)),
    }
    if (input.instanceId !== undefined && input.instanceId !== '') event.instanceId = input.instanceId
    appendEvent(this.#dataDir, event)
  }

  /** 实例稳定存活后清空对应运行版本的连续失败；不会动其他版本的预算。 */
  recordSuccess(version?: string): void {
    const resolved = version !== undefined && version.trim() !== '' ? version : this.#runVersion
    appendEvent(this.#dataDir, {
      version: resolved,
      at: new Date(this.#now()).toISOString(),
      ok: true,
    })
  }

  /** 无条件清空（维护或测试用）；与 `recordSuccess()` 同一语义。 */
  clear(): void {
    this.recordSuccess()
  }
}

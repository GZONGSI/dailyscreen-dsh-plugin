/**
 * 已发送但还没拿到明确结果的工作台写操作。
 *
 * 浏览器/宿主在断链、崩溃或提交后关闭时可能收不到应答；请求已提交却没有回执，
 * 用户重开后必须能按原 `requestId` 找到它。这里在**发送前**把命令与载荷落到
 * 数据目录（每个宿主一份），成功后删除；下次打开工作台时逐条核对回执或受理记录。
 *
 * 只保存定位与重试所需的最小信息：命令、输入、请求身份与时间。文件按 requestId
 * 的摘要命名，避免任意 requestId 变成路径。
 * @module host/pending-store
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import type { Command, JsonObject } from '../contracts/protocol.ts'

/** 有业务结果、值得跨重开核对的命令；只读查询与纯浏览不记录。 */
const DURABLE_COMMANDS = new Set([
  'import.submit',
  'import.resolve',
  'import.retry',
  'import.handoff.receive',
  'import.handoff.remove',
  'candidate.act',
  'candidate.start',
  'candidate.round',
  'observation.group.create',
  'observation.group.rename',
  'observation.group.delete',
  'observation.membership.save',
  'observation.observe',
  'observation.leave',
  'observation.update',
  'observation.focus',
  'observation.star.set',
  'note.create',
  'note.update',
  'note.delete',
  'market.refresh',
  'market.cancel',
  'monitoring.daily.evaluate',
  'monitoring.daily.commit',
  'monitoring.daily.apply',
  'monitoring.daily.control',
  'collaboration.hold',
  'collaboration.resume',
  'collaboration.conflict.choose',
  'collaboration.conflict.commit',
])

const RETIRED_COMMANDS = new Set(['import.draft.write', 'import.draft.handoff', 'import.draft.apply'])

export function isDurableCommand(name: string): boolean {
  return DURABLE_COMMANDS.has(name)
}

/** 一条待核对操作。 */
export interface PendingRecord {
  collaborationVersion?: number
  requestId: string
  commandName: string
  input: JsonObject
  hostKey: string
  label: string
  createdAt: string
  updatedAt: string
}

function fileKey(requestId: string): string {
  return createHash('sha256').update(requestId).digest('hex').slice(0, 32)
}

/** 一个 Profile 的待核对操作目录。 */
export class PendingStore {
  readonly #directory: string
  readonly #hostKey: string
  readonly #label: string
  readonly #now: () => string

  constructor(options: { dataDir: string; hostKey: string; label: string; now?: () => string }) {
    const root = join(options.dataDir, 'pending')
    this.#directory = join(root, options.hostKey)
    this.#hostKey = options.hostKey
    this.#label = options.label
    this.#now = options.now ?? (() => new Date().toISOString())
    this.#pruneRetiredRecords(root)
  }

  #pruneRetiredRecords(root: string): void {
    try {
      for (const profile of readdirSync(root, { withFileTypes: true })) {
        if (!profile.isDirectory()) continue
        const directory = join(root, profile.name)
        for (const file of readdirSync(directory, { withFileTypes: true })) {
          if (file.isFile() && /^[a-f0-9]{32}\.json(?:\.\d+\.tmp)?$/.test(file.name)) {
            this.#read(join(directory, file.name))
          }
        }
      }
    } catch {
      // 存储目录可能尚未建立。
    }
  }

  /** 发送前记录；同 requestId 只保留一份，已记录的载荷不被后来的同 ID 请求覆盖。 */
  record(requestId: string, command: Command): 'created' | 'existing' | 'conflict' | 'untracked' {
    const existing = this.get(requestId)
    if (existing !== null) {
      return existing.commandName === command.name && isDeepStrictEqual(existing.input, command.input ?? {})
        ? 'existing'
        : 'conflict'
    }
    if (!isDurableCommand(command.name)) return 'untracked'
    const stamp = this.#now()
    const record: PendingRecord = {
      ...(command.name.startsWith('collaboration.') ? { collaborationVersion: 2 } : {}),
      requestId,
      commandName: command.name,
      input: command.input ?? {},
      hostKey: this.#hostKey,
      label: this.#label,
      createdAt: stamp,
      updatedAt: stamp,
    }
    mkdirSync(this.#directory, { recursive: true })
    const target = this.#path(requestId)
    const temporary = `${target}.${process.pid}.tmp`
    try {
      writeFileSync(temporary, JSON.stringify(record), 'utf8')
      renameSync(temporary, target)
    } catch (error) {
      try { unlinkSync(temporary) } catch { /* 未生成临时文件 */ }
      throw error
    }
    return 'created'
  }

  /** 拿到明确结果后删除。 */
  remove(requestId: string): void {
    try {
      unlinkSync(this.#path(requestId))
    } catch {
      // 文件本来就不存在。
    }
  }

  get(requestId: string): PendingRecord | null {
    return this.#read(this.#path(requestId))
  }

  /** 本宿主全部待核对操作；按最后写入时间倒序。 */
  list(): PendingRecord[] {
    let names: string[]
    try {
      names = readdirSync(this.#directory)
    } catch {
      return []
    }
    const records: PendingRecord[] = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const record = this.#read(join(this.#directory, name))
      if (record !== null) records.push(record)
    }
    records.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    return records
  }

  #path(requestId: string): string {
    return join(this.#directory, `${fileKey(requestId)}.json`)
  }

  #read(path: string): PendingRecord | null {
    try {
      const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (raw === null || typeof raw !== 'object') return null
      const row = raw as Partial<PendingRecord>
      if (
        typeof row.requestId !== 'string' ||
        typeof row.commandName !== 'string' ||
        typeof row.createdAt !== 'string' ||
        typeof row.updatedAt !== 'string'
      ) {
        return null
      }
      if (RETIRED_COMMANDS.has(row.commandName) || (row.commandName.startsWith('collaboration.') && row.collaborationVersion !== 2)) {
        unlinkSync(path)
        return null
      }
      return {
        requestId: row.requestId,
        commandName: row.commandName,
        input: (row.input ?? {}) as JsonObject,
        hostKey: typeof row.hostKey === 'string' ? row.hostKey : this.#hostKey,
        label: typeof row.label === 'string' ? row.label : this.#label,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      }
    } catch {
      return null
    }
  }
}

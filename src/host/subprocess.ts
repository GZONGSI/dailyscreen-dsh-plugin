/**
 * Host `subprocess` 服务的结构化视图（只声明本插件用到的那部分契约）。
 *
 * 不 import `@deepseek-ai/*`：这些包在 Profile 里不一定能解析到，
 * 一旦引入就会让整个 host 半体加载失败（本票要避免的故障模式）。
 * 这里的接口与宿主 `SubprocessSpawnSpec` / `SubprocessHandle` 逐字段一致。
 * @module host/subprocess
 */

import type { Readable, Writable } from 'node:stream'

/** 宿主接受的 stdio 配置子集：本插件只用 pipe 形态。 */
export interface SubprocessStdioSpec {
  stdin: 'ignore' | 'pipe'
  stdout: 'pipe'
  stderr: 'pipe'
  control?: 'pipe'
}

/** `spawn` 的入参。 */
export interface SubprocessSpawnSpec {
  argv: readonly string[]
  cwd: string
  stdio: SubprocessStdioSpec
  /** 拒绝后留给进程自行收尾的时间。 */
  graceMs: number
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
}

/** 进程退出结果。 */
export interface SubprocessOutcome {
  exitCode: number | null
  signal: string | null
}

/** 一个受管进程；`done` 在退出后 resolve。 */
export interface SubprocessHandle {
  stdin?: Writable
  stdout?: Readable
  stderr?: Readable
  done: Promise<SubprocessOutcome>
  terminate(): void
  waitForExit(signal?: AbortSignal): Promise<boolean>
}

/** 宿主注入的 `subprocess` 服务。 */
export interface SubprocessService {
  spawn(spec: SubprocessSpawnSpec): SubprocessHandle
}

/** 只保留最后若干行的环形缓冲，用来把 stderr 变成人能看懂的失败原因。 */
export class TailCollector {
  readonly #lines: string[] = []
  readonly #maxLines: number

  constructor(maxLines = 20) {
    this.#maxLines = maxLines
  }

  /** 追加一段文本；内部按行切分并只保留尾部。 */
  push(chunk: string): void {
    for (const line of chunk.split(/\r?\n/)) {
      const trimmed = line.trimEnd()
      if (trimmed === '') continue
      this.#lines.push(trimmed)
      if (this.#lines.length > this.#maxLines) this.#lines.shift()
    }
  }

  /** 当前尾部内容（副本）。 */
  lines(): string[] {
    return [...this.#lines]
  }
}

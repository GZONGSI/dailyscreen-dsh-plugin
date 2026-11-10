/**
 * 插件运行态：准备结论 + worker 客户端的组合面，路由与面板都只看这一层。
 *
 * 这里刻意把"准备失败"当成正常状态返回（不抛给宿主）：
 * 没装 Python 时用户仍然能看到具体原因和下一步，普通 DSH 会话完全不受影响。
 * @module host/runtime
 */

import { randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'

import {
  PLUGIN_ID,
  type ExecuteResponse,
  type ReceiptResponse,
  type StatusPayload,
  type WorkerRuntime,
} from '../contracts/api.ts'
import { isRecord, type Actor, type JsonObject } from '../contracts/protocol.ts'
import { CoreClient, CoreClientError } from './core-client.ts'
import { type CheckRunner, type Preparation, prepare } from './preparation.ts'
import type { SubprocessService } from './subprocess.ts'

/** 插件配置（来自 `cordis.patch.yml` 的 `config`）。 */
export interface PluginConfig {
  /** 显式数据目录；缺省用 `<DSH_HOME>/dailyscreen`。 */
  dataDir?: string
  /** 显式 Python 解释器；缺省按 DAILYSCREEN_PYTHON → 隔离 venv → PATH 解析。 */
  python?: string
  /** 插件启用即启动 worker；默认 false，首次业务调用时才启动。 */
  autoStart?: boolean
}

/** 运行态构造参数。 */
export interface PluginRuntimeOptions {
  pluginRoot: string
  version: string
  config?: PluginConfig
  subprocess: SubprocessService
  env?: NodeJS.ProcessEnv
  home?: string
  now?: () => string
  onLog?: (line: string) => void
}

const EMPTY_WORKER: WorkerRuntime = { phase: 'stopped', restartCount: 0, stderrTail: [] }

function readStream(stream: Readable | undefined, maxBytes: number): Promise<string> {
  if (stream === undefined) return Promise.resolve('')
  return new Promise((resolve) => {
    const chunks: string[] = []
    let total = 0
    stream.setEncoding('utf8')
    stream.on('data', (chunk: string) => {
      if (total >= maxBytes) return
      total += chunk.length
      chunks.push(chunk)
    })
    stream.on('end', () => resolve(chunks.join('')))
    stream.on('close', () => resolve(chunks.join('')))
    stream.on('error', () => resolve(chunks.join('')))
  })
}

/**
 * 一个插件实例的运行态；由 `apply` 创建，随 `ctx.effect` 清理释放。
 */
export class PluginRuntime {
  readonly #options: PluginRuntimeOptions
  #preparation: Preparation | null = null
  #preparing: Promise<Preparation> | null = null
  #client: CoreClient | null = null
  #disposed = false

  constructor(options: PluginRuntimeOptions) {
    this.#options = options
  }

  /** 当前数据目录（准备后可知）。 */
  get dataDir(): string | null {
    return this.#preparation?.dataDir ?? null
  }

  /** 只读状态：准备结论 + worker 运行态。不会因准备失败而抛错。 */
  async status(): Promise<StatusPayload> {
    const preparation = await this.prepare()
    void this.#maybeAutoStart(preparation)
    // 自动启动是同步置位 'starting' 的，所以这里读到的 worker 状态已是最新一相。
    const client = this.#client
    return {
      plugin: { name: PLUGIN_ID, version: this.#options.version },
      ready: preparation.ready,
      now: this.#now(),
      isolation: {
        hostPid: process.pid,
        dshHome: preparation.dshHome,
        dataDir: preparation.dataDir,
      },
      python: preparation.python,
      worker: client?.runtime ?? EMPTY_WORKER,
      protocol: client?.protocol ?? null,
    }
  }

  /** 一次真实跨进程调用：`smoke.echo` 之类的命令由面板触发。 */
  async execute(body: unknown, actor: Actor): Promise<ExecuteResponse> {
    const input = isRecord(body) && body.requestId === undefined ? { ...body, requestId: randomUUID() } : body
    const parsed = readExecute(body, input)
    const client = await this.#readyClient()
    const result = await client.execute({ requestId: parsed.requestId, actor, command: parsed.command })
    return {
      ok: true,
      requestId: result.requestId,
      status: result.status,
      receipt: result.receipt,
      result: result.result,
    }
  }

  /** 按 requestId 读回既存回执。 */
  async receipt(requestId: string): Promise<ReceiptResponse> {
    const client = await this.#readyClient()
    const found = await client.receipt(requestId)
    return { ok: true, receipt: found.receipt, result: found.result }
  }

  /** 用户显式重试：丢掉旧结论与旧客户端，重新准备并启动。 */
  async retry(): Promise<StatusPayload> {
    const client = this.#client
    this.#client = null
    this.#preparation = null
    this.#preparing = null
    await client?.stop().catch(() => undefined)
    const preparation = await this.prepare()
    if (preparation.ready) {
      const fresh = this.#ensureClient(preparation)
      await fresh?.start().catch((error: unknown) => {
        this.#log(`重试启动失败：${error instanceof Error ? error.message : String(error)}`)
      })
    }
    return this.status()
  }

  /** 准备结论（缓存一次；`retry()` 会清掉缓存）。 */
  async prepare(): Promise<Preparation> {
    if (this.#preparation !== null) return this.#preparation
    if (this.#preparing !== null) return this.#preparing
    const config = this.#options.config ?? {}
    const task = prepare({
      pluginRoot: this.#options.pluginRoot,
      dataDir: config.dataDir,
      python: config.python,
      runCheck: this.#checkRunner(),
      ...(this.#options.env === undefined ? {} : { env: this.#options.env }),
      ...(this.#options.home === undefined ? {} : { home: this.#options.home }),
    })
    this.#preparing = task
    try {
      const preparation = await task
      this.#preparation = preparation
      return preparation
    } finally {
      this.#preparing = null
    }
  }

  /** 释放：停 worker、清锁。（幂等） */
  async dispose(): Promise<void> {
    if (this.#disposed) return
    this.#disposed = true
    const client = this.#client
    this.#client = null
    await client?.stop().catch((error: unknown) => {
      this.#log(`停止 worker 失败：${error instanceof Error ? error.message : String(error)}`)
    })
  }

  #now(): string {
    return this.#options.now?.() ?? new Date().toISOString()
  }

  #log(line: string): void {
    this.#options.onLog?.(line)
  }

  #ensureClient(preparation: Preparation): CoreClient | null {
    if (this.#client !== null) return this.#client
    const { dataDir } = preparation
    const python = preparation.python.executable
    if (!preparation.ready || dataDir === null || python === null) return null
    const client = new CoreClient({
      subprocess: this.#options.subprocess,
      python,
      dataDir,
      pluginRoot: this.#options.pluginRoot,
      ...(this.#options.env === undefined ? {} : { env: this.#options.env }),
      onLog: (line) => this.#log(line),
      ...(this.#options.now === undefined ? {} : { now: this.#options.now }),
    })
    this.#client = client
    return client
  }

  async #readyClient(): Promise<CoreClient> {
    const preparation = await this.prepare()
    if (!preparation.ready) {
      throw new CoreClientError(
        'not-ready',
        preparation.python.nextStep ?? '运行准备未通过：请在 DailyScreen 面板查看具体原因',
      )
    }
    const client = this.#ensureClient(preparation)
    if (client === null) throw new CoreClientError('not-ready', '缺少数据目录或可用的 Python 解释器')
    return client
  }

  #maybeAutoStart(preparation: Preparation): void {
    if (this.#options.config?.autoStart !== true) return
    const client = this.#ensureClient(preparation)
    if (client === null || client.runtime.phase !== 'stopped') return
    void client.start().catch((error: unknown) => {
      this.#log(`自动启动 worker 失败：${error instanceof Error ? error.message : String(error)}`)
    })
  }

  /** 用宿主 subprocess 服务跑 `python -m dailyscreen_plugin --check`。 */
  #checkRunner(): CheckRunner {
    return async ({ argv, cwd, env }) => {
      const handle = this.#options.subprocess.spawn({
        argv,
        cwd,
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
        graceMs: 2_000,
        env: { ...env, PYTHONIOENCODING: 'utf-8' },
      })
      const timer = setTimeout(() => {
        this.#log('自检进程超时，改为终止')
        handle.terminate()
      }, 30_000)
      timer.unref?.()
      try {
        const [stdout, stderr, outcome] = await Promise.all([
          readStream(handle.stdout, 256 * 1024),
          readStream(handle.stderr, 64 * 1024),
          handle.done,
        ])
        return { code: outcome.exitCode, stdout, stderr }
      } finally {
        clearTimeout(timer)
      }
    }
  }
}

/** 校验并收敛 `execute` 的业务入参。 */
function readExecute(
  body: unknown,
  input: unknown,
): { requestId: string; command: { name: string; input?: JsonObject } } {
  if (!isRecord(body)) throw new CoreClientError('invalid-input', '请求体必须是 JSON 对象')
  const requestId = isRecord(input) ? input.requestId : undefined
  if (typeof requestId !== 'string' || requestId === '') {
    throw new CoreClientError('invalid-request-id', 'requestId 必须是非空字符串')
  }
  const command = body.command
  if (!isRecord(command) || typeof command.name !== 'string' || command.name === '') {
    throw new CoreClientError('invalid-command', 'command.name 必须是非空字符串')
  }
  if (command.input !== undefined && !isRecord(command.input)) {
    throw new CoreClientError('invalid-command', 'command.input 必须是 JSON 对象')
  }
  if (requestId.length > 128) throw new CoreClientError('invalid-request-id', 'requestId 长度不得超过 128')
  return {
    requestId,
    command: command.input === undefined ? { name: command.name } : { name: command.name, input: command.input as JsonObject },
  }
}

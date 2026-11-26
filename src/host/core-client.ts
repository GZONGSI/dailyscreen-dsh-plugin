/**
 * Core worker 的宿主侧客户端：启停、帧关联、有界重启与数据目录独占。
 *
 * 生命周期约定（见 docs/architecture.md）：
 * - 一次数据目录只允许一个活动 worker：进程内用登记表、跨进程由 Python 的 OS 锁裁定；
 * - 停用时先发 `shutdown`，再关 stdin（EOF），最后才受管终止进程树；
 * - 意外退出只做有界重启，绝不无限重试；重试入口交给用户显式触发。
 * @module host/core-client
 */

import { randomUUID } from 'node:crypto'
import * as path from 'node:path'

import type { WorkerRuntime } from '../contracts/api.ts'
import {
  PROTOCOL_VERSION,
  isRecord,
  type Actor,
  type Command,
  type ExecuteResult,
  type JsonObject,
  type ReadyFrame,
  type Receipt,
  type RequestFrame,
  type ResponseFrame,
} from '../contracts/protocol.ts'
import { FrameChannel, writeFrame } from './frames.ts'
import {
  TailCollector,
  type SubprocessHandle,
  type SubprocessOutcome,
  type SubprocessService,
} from './subprocess.ts'

/** 本进程内已被某个客户端占用的数据目录（绝对值）。 */
const claimedDirs = new Set<string>()

/** 正在收尾的客户端；同目录的新客户端先等它放手，避免停用→再启用时撞上旧锁。 */
const pendingStops = new Map<string, Promise<void>>()

/** 带错误码的客户端错误；路由层据此回具体原因。 */
export class CoreClientError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'CoreClientError'
    this.code = code
  }
}

/** 客户端配置。 */
export interface CoreClientOptions {
  subprocess: SubprocessService
  /** Python 解释器的绝对路径（或 PATH 上的裸名）。 */
  python: string
  /** 数据目录；worker 与宿主共享这一唯一真源。 */
  dataDir: string
  /** 插件安装目录，用于拼 `PYTHONPATH`。 */
  pluginRoot: string
  cwd?: string
  env?: NodeJS.ProcessEnv
  /** 等握手的最长时间。 */
  readyTimeoutMs?: number
  /** 单次请求的等待上限。 */
  requestTimeoutMs?: number
  /** 关闭流程（shutdown 帧 / 等待退出）的上限。 */
  shutdownTimeoutMs?: number
  /** 本进程生命周期内允许的受管重启次数；默认 1，避免崩溃循环。 */
  maxManagedRestarts?: number
  /** 自动补取开关；传给 worker 的 `DAILYSCREEN_MARKET_AUTO`，默认关闭。 */
  marketAuto?: boolean
  /** 固定行情来源文件；隔离验收用，传给 `DAILYSCREEN_MARKET_FIXTURE`。 */
  marketFixture?: string
  now?: () => string
  onLog?: (line: string) => void
}

/** 等待中的一次请求。 */
interface PendingRequest {
  resolve: (result: JsonObject) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 一个数据目录上的 Core worker 客户端。
 *
 * 所有公开方法都保证：失败时抛 `CoreClientError`，不会把宿主的 HTTP 处理拖进未捕获异常。
 */
export class CoreClient {
  readonly #options: Required<
    Omit<
      CoreClientOptions,
      'env' | 'cwd' | 'now' | 'onLog' | 'marketAuto' | 'marketFixture'
    >
  > & {
    env?: NodeJS.ProcessEnv
    cwd?: string
    now: () => string
    onLog?: (line: string) => void
    marketAuto: boolean
    marketFixture?: string
  }

  readonly #stderr = new TailCollector(20)
  readonly #pending = new Map<string, PendingRequest>()
  #runtime: WorkerRuntime = { phase: 'stopped', restartCount: 0, stderrTail: [] }
  #handle: SubprocessHandle | null = null
  #channel: FrameChannel | null = null
  #starting: Promise<void> | null = null
  #stopping: Promise<void> | null = null
  #protocol: number | null = null
  #claimed = false
  #disposed = false

  constructor(options: CoreClientOptions) {
    this.#options = {
      subprocess: options.subprocess,
      python: options.python,
      dataDir: path.resolve(options.dataDir),
      pluginRoot: options.pluginRoot,
      readyTimeoutMs: options.readyTimeoutMs ?? 15_000,
      requestTimeoutMs: options.requestTimeoutMs ?? 20_000,
      shutdownTimeoutMs: options.shutdownTimeoutMs ?? 5_000,
      maxManagedRestarts: options.maxManagedRestarts ?? 1,
      marketAuto: options.marketAuto ?? false,
      marketFixture: options.marketFixture,
      env: options.env,
      cwd: options.cwd,
      now: options.now ?? (() => new Date().toISOString()),
      onLog: options.onLog,
    }
  }

  /** 当前运行态快照（含 stderr 尾部）。 */
  get runtime(): WorkerRuntime {
    const snapshot: WorkerRuntime = {
      phase: this.#runtime.phase,
      restartCount: this.#runtime.restartCount,
      stderrTail: this.#stderr.lines(),
    }
    if (this.#runtime.pid !== undefined) snapshot.pid = this.#runtime.pid
    if (this.#runtime.startedAt !== undefined) snapshot.startedAt = this.#runtime.startedAt
    if (this.#runtime.lastExit !== undefined) snapshot.lastExit = { ...this.#runtime.lastExit }
    return snapshot
  }

  /** 握手时 worker 声明的协议版本；未握手为 null。 */
  get protocol(): number | null {
    return this.#protocol
  }

  /** 数据目录（绝对值）。 */
  get dataDir(): string {
    return this.#options.dataDir
  }

  /** 确保 worker 已就绪；并发调用共享同一次启动。 */
  async start(): Promise<void> {
    if (this.#disposed) throw new CoreClientError('disposed', '客户端已释放，不能再启动 worker')
    if (this.#runtime.phase === 'stopping') throw new CoreClientError('stopping', 'worker 正在停止，请稍后重试')
    if (this.#handle !== null && this.#runtime.phase === 'ready') return
    if (this.#starting !== null) return this.#starting
    if (this.#handle !== null) throw new CoreClientError('worker-still-running', '旧 worker 尚未退出，请稍后重试')
    const attempt = this.#launch().finally(() => {
      this.#starting = null
    })
    this.#starting = attempt
    return attempt
  }

  /** 只读查询。 */
  async read(kind: string, input?: JsonObject): Promise<JsonObject> {
    const payload: { method: 'read'; kind: string; input?: JsonObject } = { method: 'read', kind }
    if (input !== undefined) payload.input = input
    return this.#request(payload)
  }

  /** 执行一条命令并返回回执。 */
  async execute(input: { requestId: string; actor: Actor; command: Command }): Promise<ExecuteResult> {
    const result = await this.#request({
      method: 'execute',
      requestId: input.requestId,
      actor: input.actor,
      command: input.command,
    })
    return CoreClient.toExecuteResult(result)
  }

  /** 按 requestId 读回回执。 */
  async receipt(requestId: string): Promise<{ receipt: Receipt; result: JsonObject }> {
    const result = await this.#request({ method: 'receipt', requestId })
    const receipt = CoreClient.toReceipt(result.receipt)
    if (!isRecord(result.result)) throw new CoreClientError('invalid-result', '回执结果不是对象')
    return { receipt, result: result.result as JsonObject }
  }

  /**
   * 优雅收尾：shutdown 帧 → 关 stdin（EOF）→ 等待退出 → 必要时受管终止。
   * 幂等，可重复调用。
   */
  async stop(): Promise<void> {
    if (this.#stopping !== null) return this.#stopping
    const key = this.#options.dataDir
    const attempt = this.#shutdown().finally(() => {
      this.#stopping = null
      if (pendingStops.get(key) === attempt) pendingStops.delete(key)
    })
    this.#stopping = attempt
    pendingStops.set(key, attempt)
    return attempt
  }

  async #shutdown(): Promise<void> {
    this.#disposed = true
    const handle = this.#handle
    if (handle === null) {
      this.#runtime.phase = 'stopped'
      this.#releaseClaim()
      return
    }

    this.#runtime.phase = 'stopping'
    // 先请求 worker 自己收尾（它会在写完这一帧后退出），再关 stdin 兜底。
    await this.#sendShutdown()
    try {
      handle.stdin?.end()
    } catch {
      // 管道可能已经关闭；EOF 收尾本来就是这个分支
    }

    const deadline = AbortSignal.timeout(this.#options.shutdownTimeoutMs)
    const exited = await handle.waitForExit(deadline).catch(() => false)
    if (!exited) {
      this.#log('worker 没有在宽限期内退出，改为受管终止')
      handle.terminate()
      await handle.done.catch(() => undefined)
    }

    this.#channel?.close()
    this.#channel = null
    this.#handle = null
    this.#rejectPending(new CoreClientError('stopped', '插件已停用：worker 已停止'))
    this.#runtime.phase = 'stopped'
    this.#runtime.pid = undefined
    this.#releaseClaim()
  }

  /** 发一帧 shutdown 并等它的回帧；超时就不等了（反正随后关 stdin）。 */
  async #sendShutdown(): Promise<void> {
    const stdin = this.#handle?.stdin
    if (stdin === undefined) return
    const id = randomUUID()
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        resolve()
      }, this.#options.shutdownTimeoutMs)
      timer.unref?.()
      this.#pending.set(id, {
        resolve: () => {
          clearTimeout(timer)
          resolve()
        },
        reject: () => {
          clearTimeout(timer)
          resolve()
        },
        timer,
      })
      try {
        writeFrame(stdin, { id, method: 'shutdown' })
      } catch {
        clearTimeout(timer)
        this.#pending.delete(id)
        resolve()
      }
    })
  }

  async #launch(): Promise<void> {
    // 上一个客户端可能正在收尾（例如插件在进程内被停用后又启用）：等它放手再抢锁。
    const key = this.#options.dataDir
    const pending = pendingStops.get(key)
    if (pending !== undefined) await pending.catch(() => undefined)
    if (this.#disposed) throw new CoreClientError('disposed', '插件已停用，取消 worker 启动')
    try {
      this.#claim()
    } catch (error) {
      this.#runtime.phase = 'failed'
      throw error instanceof CoreClientError ? error : new CoreClientError('spawn-failed', messageOf(error))
    }
    this.#runtime.phase = 'starting'
    let handle: SubprocessHandle | null = null
    try {
      handle = this.#spawn()
      await this.#awaitReady(handle)
    } catch (error) {
      const failure = error instanceof CoreClientError ? error : new CoreClientError('spawn-failed', messageOf(error))
      this.#runtime.phase = 'failed'
      this.#runtime.lastExit = {
        code: null,
        signal: null,
        at: this.#options.now(),
        unexpected: true,
        reason: failure.message,
      }
      // 必须等旧进程真的退出再放锁：否则紧接着的重试会与新进程并存两个 worker。
      await this.#discardHandle(handle)
      this.#releaseClaim()
      throw failure
    }
  }

  #spawn(): SubprocessHandle {
    // 工作目录用数据目录，**不要用插件安装目录**：Windows 上以某目录为 cwd 的进程会锁住
    // 该目录，pnpm 升级插件时无法 `rename` 旧的包目录（EPERM）。Python 模块靠环境里的
    // PYTHONPATH 定位，不需要 cwd；数据目录本来就属于这个 worker。
    const handle = this.#options.subprocess.spawn({
      argv: [this.#options.python, '-m', 'dailyscreen_plugin', '--data-dir', this.#options.dataDir],
      cwd: this.#options.cwd ?? this.#options.dataDir,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: this.#options.shutdownTimeoutMs,
      env: this.#workerEnv(),
    })
    this.#handle = handle
    handle.stderr?.setEncoding('utf8')
    handle.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim() !== '') this.#log(line)
      }
      this.#stderr.push(chunk)
    })
    // 管道关闭只会以异步 error 事件出现：同步 try/catch 抓不到 EPIPE，
    // 不接住就会变成宿主进程的未捕获异常。
    handle.stdin?.on('error', (error: Error) => {
      if (this.#handle !== handle) return
      this.#log(`worker stdin 出错：${error.message}`)
      this.#failTransport(handle, new CoreClientError('write-failed', `写入 worker stdin 失败：${error.message}`))
    })
    const handleExit = async (outcome: SubprocessOutcome): Promise<void> => {
      // exit 可以早于 stdout 排空。启动结论先由握手帧或 EOF 决定，
      // 否则这里关掉通道会丢失 startup-error，还会误消耗一次重启。
      if (this.#starting !== null) await this.#starting.catch(() => undefined)
      this.#onExit(handle, outcome)
    }
    void handle.done.then(handleExit, () => handleExit({ exitCode: null, signal: null }))
    return handle
  }

  async #awaitReady(handle: SubprocessHandle): Promise<void> {
    const stdout = handle.stdout
    if (stdout === undefined) throw new CoreClientError('spawn-failed', 'worker 没有可读的 stdout')

    await new Promise<void>((resolve, reject) => {
      let settled = false
      const finish = (error?: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error === undefined) resolve()
        else reject(error)
      }
      const timer = setTimeout(() => {
        finish(new CoreClientError('handshake-timeout', `worker 在 ${this.#options.readyTimeoutMs}ms 内没有完成握手`))
      }, this.#options.readyTimeoutMs)
      timer.unref?.()

      this.#channel = new FrameChannel(stdout, {
        onReady: (frame: ReadyFrame) => {
          if (frame.protocol !== PROTOCOL_VERSION) {
            finish(
              new CoreClientError(
                'protocol-mismatch',
                `worker 协议版本 ${frame.protocol} 与宿主支持的 ${PROTOCOL_VERSION} 不一致`,
              ),
            )
            return
          }
          this.#protocol = frame.protocol
          this.#runtime.phase = 'ready'
          this.#runtime.pid = frame.pid
          this.#runtime.startedAt = this.#options.now()
          finish()
        },
        onStartupError: (frame) => {
          const error = frame.protocol === PROTOCOL_VERSION
            ? new CoreClientError(frame.error.code, frame.error.message)
            : new CoreClientError('protocol-mismatch', `不支持 worker 协议版本 ${frame.protocol}`)
          if (settled) this.#failTransport(handle, error)
          else finish(error)
        },
        onResponse: (frame: ResponseFrame) => this.#settlePending(frame),
        onViolation: (message: string) => {
          const error = new CoreClientError('protocol-violation', `worker 输出不合规：${message}`)
          if (settled) this.#failTransport(handle, error)
          else finish(error)
        },
        onEnd: (reason: string) => {
          const error = new CoreClientError('worker-exited', `worker stdout 已断开（${reason}）`)
          if (settled) this.#failTransport(handle, error)
          else finish(error)
        },
      })
    })
  }

  #workerEnv(): NodeJS.ProcessEnv {
    const base = this.#options.env ?? process.env
    const packagePath = path.join(this.#options.pluginRoot, 'python', 'src')
    const inherited = base.PYTHONPATH
    return {
      ...base,
      PYTHONPATH: inherited ? `${packagePath}${path.delimiter}${inherited}` : packagePath,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
      DAILYSCREEN_MARKET_AUTO: this.#options.marketAuto ? '1' : '0',
      // 自动补取关闭的隔离/测试环境也不触发导入后的真实行情下载。
      DAILYSCREEN_MARKET_FETCH_ON_IMPORT: this.#options.marketAuto ? '1' : '0',
      ...(this.#options.marketFixture === undefined
        ? {}
        : { DAILYSCREEN_MARKET_FIXTURE: this.#options.marketFixture }),
      DAILYSCREEN_HOST_PID: String(process.pid),
    }
  }

  #log(line: string): void {
    this.#options.onLog?.(line)
  }

  #settlePending(frame: ResponseFrame): void {
    const pending = this.#pending.get(frame.id)
    if (pending === undefined) {
      this.#log(`收到没有等待者的响应 ${frame.id}`)
      return
    }
    this.#pending.delete(frame.id)
    clearTimeout(pending.timer)
    if (frame.ok) pending.resolve(frame.result)
    else pending.reject(new CoreClientError(frame.error.code, frame.error.message))
  }

  #rejectPending(error: Error): void {
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
      this.#pending.delete(id)
    }
  }

  /** 管道失效后不再接单，仍等真实退出后才释放目录和进行有界重启。 */
  #failTransport(handle: SubprocessHandle, error: CoreClientError): void {
    if (this.#handle !== handle) return
    this.#rejectPending(error)
    this.#channel?.close()
    this.#channel = null
    // 正常停用也会关闭管道，交给 shutdown 等待 worker 自行清理。
    if (this.#disposed || this.#runtime.phase === 'stopping') return
    this.#runtime.phase = 'starting'
    try { handle.terminate() } catch { /* 退出事件负责最终收尾 */ }
  }

  #onExit(handle: SubprocessHandle, outcome: SubprocessOutcome): void {
    // 迟到的退出回调（例如启动失败后已经换了新 handle）不能动当前状态。
    if (this.#handle !== handle) return
    this.#channel?.close()
    this.#channel = null
    this.#handle = null
    this.#protocol = null

    const wasRunning = this.#runtime.phase === 'ready' || this.#runtime.phase === 'starting'
    const unexpected = wasRunning && this.#runtime.phase !== 'stopping'
    this.#runtime.lastExit = {
      code: outcome.exitCode,
      signal: outcome.signal,
      at: this.#options.now(),
      unexpected,
    }
    this.#rejectPending(
      new CoreClientError('worker-exited', `worker 已退出（exitCode=${String(outcome.exitCode)}）`),
    )
    this.#releaseClaim()

    if (this.#disposed || this.#runtime.phase === 'stopping') {
      this.#runtime.phase = 'stopped'
      this.#runtime.pid = undefined
      return
    }
    if (unexpected && this.#runtime.restartCount < this.#options.maxManagedRestarts) {
      this.#runtime.restartCount += 1
      this.#runtime.phase = 'starting'
      this.#log(`worker 意外退出，做第 ${this.#runtime.restartCount} 次受管重启`)
      void this.start().catch((error: unknown) => {
        this.#runtime.phase = 'failed'
        this.#log(`重启失败：${messageOf(error)}`)
      })
      return
    }
    this.#runtime.phase = 'failed'
    if (unexpected) this.#log('worker 意外退出且已达重启上限，等用户显式重试')
  }

  /** 丢弃一个（可能是启动失败的）handle：终止并**等它真的退出**，再让出状态。 */
  async #discardHandle(handle: SubprocessHandle | null): Promise<void> {
    if (handle === null) return
    if (this.#handle === handle) {
      this.#channel?.close()
      this.#channel = null
    }
    try {
      handle.terminate()
    } catch {
      // 已经退出
    }
    const exited = await handle
      .waitForExit(AbortSignal.timeout(this.#options.shutdownTimeoutMs))
      .catch(() => false)
    if (!exited) throw new CoreClientError('worker-still-running', '终止请求已发送，但旧 worker 尚未确认退出；保留目录占用')
    await handle.done.catch(() => undefined)
    if (this.#handle === handle) {
      this.#handle = null
      this.#protocol = null
      this.#runtime.pid = undefined
    }
  }

  /** 先在进程内占位；跨进程互斥由 worker 在打开数据库前获取。 */
  #claim(): void {
    if (this.#claimed) return
    const key = this.#options.dataDir
    if (claimedDirs.has(key)) {
      throw new CoreClientError(
        'data-dir-busy',
        `本进程已有 worker 占用数据目录 ${key}；一个数据目录只允许一个活动 Core worker`,
      )
    }
    claimedDirs.add(key)
    this.#claimed = true
  }

  #releaseClaim(): void {
    if (!this.#claimed) return
    this.#claimed = false
    claimedDirs.delete(this.#options.dataDir)
  }

  async #request(payload: { method: 'read' | 'execute' | 'receipt' } & Record<string, unknown>): Promise<JsonObject> {
    await this.start()
    const stdin = this.#handle?.stdin
    if (stdin === undefined) throw new CoreClientError('worker-exited', 'worker 的 stdin 不可用')

    const id = randomUUID()
    const frame = { ...payload, id } as unknown as RequestFrame
    return new Promise<JsonObject>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(
          new CoreClientError(
            'request-timeout',
            `worker 在 ${this.#options.requestTimeoutMs}ms 内没有回应 ${payload.method}`,
          ),
        )
      }, this.#options.requestTimeoutMs)
      timer.unref?.()
      this.#pending.set(id, { resolve, reject, timer })
      try {
        writeFrame(stdin, frame)
      } catch (error) {
        clearTimeout(timer)
        this.#pending.delete(id)
        reject(new CoreClientError('write-failed', `写入 worker stdin 失败：${messageOf(error)}`))
      }
    })
  }

  static toReceipt(value: unknown): Receipt {
    if (
      !isRecord(value) ||
      typeof value.requestId !== 'string' ||
      typeof value.commandName !== 'string' ||
      typeof value.actorId !== 'string' ||
      typeof value.status !== 'string' ||
      typeof value.createdAt !== 'string'
    ) {
      throw new CoreClientError('invalid-result', 'worker 返回的回执结构不合法')
    }
    return {
      requestId: value.requestId,
      commandName: value.commandName,
      actorId: value.actorId,
      status: value.status,
      createdAt: value.createdAt,
    }
  }

  static toExecuteResult(value: JsonObject): ExecuteResult {
    const status = value.status
    if (
      status !== 'committed' &&
      status !== 'replayed' &&
      status !== 'conflict' &&
      status !== 'accepted'
    ) {
      throw new CoreClientError('invalid-result', 'worker 返回的执行状态不合法')
    }
    if (typeof value.requestId !== 'string') {
      throw new CoreClientError('invalid-result', 'worker 返回的执行结果不合法')
    }
    if (status === 'conflict') {
      // 人工写入与在途 Agent 写入相撞：原请求没有提交，也没有回执。
      if (!isRecord(value.conflict)) {
        throw new CoreClientError('invalid-result', '冲突响应缺少 conflict 对象')
      }
      return {
        requestId: value.requestId,
        status: 'conflict',
        receipt: null,
        result: {},
        conflict: value.conflict as JsonObject,
      }
    }
    if (!isRecord(value.result)) {
      throw new CoreClientError('invalid-result', 'worker 返回的执行结果不合法')
    }
    if (status === 'accepted') {
      // 异步命令只完成受理：此时没有已提交回执，不能伪造一条。
      return {
        requestId: value.requestId,
        status: 'accepted',
        receipt: null,
        result: value.result as JsonObject,
      }
    }
    return {
      requestId: value.requestId,
      status,
      receipt: CoreClient.toReceipt(value.receipt),
      result: value.result as JsonObject,
    }
  }
}

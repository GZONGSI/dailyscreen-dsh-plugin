/**
 * 宿主侧的 Core 连接管理：发现已有实例、按需启动候选、握手、重连与维护。
 *
 * 生命周期约定（见 docs/architecture/shared-core.md）：
 * - 一个数据目录只允许一个活动 Core：跨进程由 Python 的 OS 锁裁定，连接记录只用于发现；
 * - 本端停用只关闭自己的连接，不主动结束共享 Core；最后一次使用离开后由 Core 自己收尾；
 * - 连接中断先在宽限期内找同一实例，找不到且有使用需求时才做一次有界重启；
 * - 自动启动失败按数据目录与目标运行版本共享预算，避免两端轮流拉起坏版本；
 * - 只有用户显式重试才清除失败预算并重新走发现/启动流程。
 * @module host/core-client
 */

import { randomUUID } from 'node:crypto'
import * as path from 'node:path'

import type { WorkerRuntime } from '../contracts/api.ts'
import {
  CORE_ERRORS,
  isRecord,
  type Actor,
  type Command,
  type ExecuteResult,
  type JsonObject,
  type Receipt,
} from '../contracts/protocol.ts'
import { CoreConnection, CoreConnectionError, type CoreClientIdentity } from './core-connection.ts'
import {
  isProcessAlive,
  readCoreEndpoint,
  readCoreLock,
  readCoreLogTail,
  readCoreStartupFailure,
  removeCoreEndpoint,
} from './core-files.ts'
import { CoreFailureStore } from './core-failures.ts'
import { spawnCore, type CoreProcessSpawner } from './launcher.ts'

/** 带错误码的客户端错误；路由层据此回具体原因。 */
export class CoreClientError extends Error {
  readonly code: string
  readonly retryAfter?: string

  constructor(code: string, message: string, retryAfter?: string) {
    super(message)
    this.name = 'CoreClientError'
    this.code = code
    if (retryAfter !== undefined) this.retryAfter = retryAfter
  }
}

/** 客户端配置。 */
export interface CoreClientOptions {
  /** Python 解释器的绝对路径（或 PATH 上的裸名）。 */
  python: string
  /** 数据目录；Core 与宿主共享这一唯一真源。 */
  dataDir: string
  /** 插件安装目录，用于拼 `PYTHONPATH`。 */
  pluginRoot: string
  /** 数据目录选定的运行版本；传给候选并写进连接记录。 */
  runVersion: string
  env?: NodeJS.ProcessEnv
  /** 发现已有实例 + 启动候选的总期限。 */
  readyTimeoutMs?: number
  /** 单次请求的等待上限。 */
  requestTimeoutMs?: number
  /** 连接意外中断后查找/启动继任实例的宽限。 */
  reconnectGraceMs?: number
  /** 轻量心跳间隔。 */
  heartbeatIntervalMs?: number
  /** 心跳无回应的判定上限；超过即把 Core 视为假死并进入恢复。 */
  heartbeatTimeoutMs?: number
  /** 本进程生命周期内允许的受管重启次数；默认 1，避免崩溃循环。 */
  maxManagedRestarts?: number
  /** 自动补取开关；传给候选的 `DAILYSCREEN_MARKET_AUTO`，默认关闭。 */
  marketAuto?: boolean
  /** 固定行情来源文件；隔离验收用，传给 `DAILYSCREEN_MARKET_FIXTURE`。 */
  marketFixture?: string
  /** 本端身份；只用于 Core 日志与连接记录。 */
  clientKind?: 'web' | 'desktop' | 'test'
  /** 进程启动器注入点；测试可替换，默认 detached 启动。 */
  spawn?: CoreProcessSpawner
  now?: () => string
  onLog?: (line: string) => void
}

const POLL_MS = 120
const RECONNECT_POLL_MS = 250
const MIN_CONNECT_MS = 300
/** 超过这个时长仍持锁但无法握手，才按「旧版/无响应」而不是「正在启动」处理。 */
const STARTUP_GRACE_MS = 90_000

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function isoMs(moment: number): string {
  return new Date(moment).toISOString()
}

/** 一次发现的结果。 */
type AttachOutcome =
  | { kind: 'attached'; connection: CoreConnection }
  | { kind: 'none' }
  | { kind: 'starting'; pid: number | null; detail: string }
  | { kind: 'closing'; pid: number | null; detail: string }
  | {
      kind: 'incompatible'
      pid: number | null
      instanceId: string | null
      code: string
      message: string
    }
  | { kind: 'unresponsive'; pid: number | null; instanceId: string | null; code: string; message: string }

/**
 * 一个数据目录上的 Core 连接管理。
 *
 * 所有公开方法失败时抛 `CoreClientError`，不会把宿主的 HTTP 处理拖进未捕获异常。
 */
export class CoreClient {
  readonly #dataDir: string
  readonly #options: Required<
    Omit<
      CoreClientOptions,
      'env' | 'spawn' | 'now' | 'onLog' | 'marketAuto' | 'marketFixture' | 'clientKind'
    >
  > & {
    env?: NodeJS.ProcessEnv
    spawn?: CoreProcessSpawner
    now: () => string
    onLog?: (line: string) => void
    marketAuto: boolean
    marketFixture?: string
    clientKind: 'web' | 'desktop' | 'test'
  }
  readonly #failureStore: CoreFailureStore

  #connection: CoreConnection | null = null
  #connecting: Promise<CoreConnection> | null = null
  #reconnecting: Promise<void> | null = null
  #phase: WorkerRuntime['phase'] = 'stopped'
  #restartCount = 0
  #connectedAt: string | null = null
  #code: string | undefined
  #retryAfter: string | undefined
  #detail: string | undefined
  #lastExit: WorkerRuntime['lastExit'] | undefined
  #lastKnownPid: number | undefined
  #lastKnownInstanceId: string | undefined
  #lastKnownPort: number | undefined
  #lastKnownStartedAt: string | undefined
  /** 连续心跳超时次数：一次可能只是暂时卡顿，两次即按假死进入维护状态。 */
  #heartbeatFailures = 0
  /** 上一次心跳超时的实例；只有换到新实例才清零计数。 */
  #heartbeatSuspect: string | null = null
  #epoch = 0
  #stopping = false
  #disposed = false

  constructor(options: CoreClientOptions) {
    this.#dataDir = path.resolve(options.dataDir)
    this.#options = {
      python: options.python,
      dataDir: this.#dataDir,
      pluginRoot: options.pluginRoot,
      runVersion: options.runVersion,
      readyTimeoutMs: options.readyTimeoutMs ?? 20_000,
      requestTimeoutMs: options.requestTimeoutMs ?? 30_000,
      reconnectGraceMs: options.reconnectGraceMs ?? 15_000,
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 5_000,
      heartbeatTimeoutMs: options.heartbeatTimeoutMs ?? 15_000,
      maxManagedRestarts: options.maxManagedRestarts ?? 1,
      env: options.env,
      spawn: options.spawn,
      now: options.now ?? (() => new Date().toISOString()),
      onLog: options.onLog,
      marketAuto: options.marketAuto ?? false,
      marketFixture: options.marketFixture,
      clientKind: options.clientKind ?? 'web',
    }
    this.#failureStore = new CoreFailureStore({
      dataDir: this.#dataDir,
      runVersion: this.#options.runVersion,
      python: this.#options.python,
    })
  }

  /** 数据目录（绝对值）。 */
  get dataDir(): string {
    return this.#dataDir
  }

  /** 已握手 Core 的协议版本；未连接为 null。 */
  get protocol(): number | null {
    return this.#connection?.ready.protocol ?? null
  }

  /** 当前运行态快照（含 Core 诊断日志尾部）。 */
  get runtime(): WorkerRuntime {
    const connection = this.#connection
    const record = connection === null ? readCoreEndpoint(this.#dataDir) : null
    const snapshot: WorkerRuntime = {
      phase: this.#phase,
      restartCount: this.#restartCount,
      stderrTail: readCoreLogTail(this.#dataDir),
    }
    const pid = connection?.pid ?? record?.pid
    if (pid !== undefined) snapshot.pid = pid
    const instanceId = connection?.instanceId ?? record?.instanceId
    if (instanceId !== undefined) snapshot.instanceId = instanceId
    const runVersion = connection?.ready.runVersion || record?.runVersion || this.#options.runVersion
    if (runVersion !== '') snapshot.runVersion = runVersion
    const port = connection?.address.port ?? record?.port
    if (port !== undefined) snapshot.port = port
    const startedAt = this.#connectedAt ?? connection?.ready.startedAt ?? record?.startedAt
    if (startedAt !== undefined && startedAt !== '') snapshot.startedAt = startedAt
    if (this.#lastExit !== undefined) snapshot.lastExit = { ...this.#lastExit }
    if (this.#code !== undefined) snapshot.code = this.#code
    if (this.#retryAfter !== undefined) snapshot.retryAfter = this.#retryAfter
    if (this.#detail !== undefined) snapshot.detail = this.#detail
    return snapshot
  }

  /** 确保连上 Core；并发调用共享同一次发现/启动。 */
  async start(): Promise<void> {
    await this.#ensureConnection()
  }

  /** 只读查询。 */
  async read(kind: string, input?: JsonObject): Promise<JsonObject> {
    const connection = await this.#ensureConnection()
    return this.#map(() => connection.read(kind, input))
  }

  /** 执行一条命令并返回回执。 */
  async execute(input: { requestId: string; actor: Actor; command: Command }): Promise<ExecuteResult> {
    const connection = await this.#ensureConnection()
    const result = await this.#map(() => connection.execute(input))
    return CoreClient.toExecuteResult(result)
  }

  /** 按 requestId 读回回执。 */
  async receipt(requestId: string): Promise<{ receipt: Receipt; result: JsonObject }> {
    const connection = await this.#ensureConnection()
    const result = await this.#map(() => connection.receipt(requestId))
    const receipt = CoreClient.toReceipt(result.receipt)
    if (!isRecord(result.result)) throw new CoreClientError('invalid-result', '回执结果不是对象')
    return { receipt, result: result.result as JsonObject }
  }

  /**
   * 本端停用：只关闭自己的连接，不结束共享 Core。
   * 幂等；停用后不再自动重连。
   */
  async stop(): Promise<void> {
    this.#stopping = true
    this.#epoch += 1
    const connection = this.#connection
    this.#connection = null
    connection?.close()
    const reconnecting = this.#reconnecting
    this.#reconnecting = null
    await reconnecting?.catch(() => undefined)
    this.#phase = 'stopped'
    this.#detail = undefined
  }

  /** 用户显式重试：清除共享失败预算，重新发现/启动。 */
  async retry(): Promise<void> {
    if (this.#disposed) throw new CoreClientError('disposed', '插件已停用')
    this.#stopping = false
    this.#epoch += 1
    this.#failureStore.clear()
    this.#restartCount = 0
    this.#heartbeatFailures = 0
    this.#heartbeatSuspect = null
    this.#code = undefined
    this.#retryAfter = undefined
    this.#lastExit = undefined
    const connection = this.#connection
    this.#connection = null
    connection?.close()
    this.#phase = 'stopped'
    this.#detail = '正在重新查找或启动 Core'
    await this.#ensureConnection()
  }

  /**
   * 按真实进程身份终止一个无响应的 Core（维护入口）。
   *
   * 只接受状态报文里实际报告的实例与 PID，并与数据目录的锁记录交叉核对；
   * 任一项不一致就拒绝，避免误杀复用了 PID 的无关进程。
   */
  async recoverUnresponsive(input: { instanceId: string; pid: number }): Promise<void> {
    // 只处理本端已经判定为「持有锁但不再回应」的实例；健康实例不能通过维护入口终止。
    if (this.#phase !== 'failed' || this.#code !== 'core-unresponsive') {
      throw new CoreClientError(
        'not-unresponsive',
        `当前无需终止 Core（状态 ${this.#phase}${this.#code === undefined ? '' : ` / ${this.#code}`}）；请先刷新状态`,
      )
    }
    const record = readCoreEndpoint(this.#dataDir)
    if (record === null || record.instanceId !== input.instanceId || record.pid !== input.pid) {
      throw new CoreClientError('identity-mismatch', '连接记录与当前实例不一致；请刷新状态后重试')
    }
    const lock = readCoreLock(this.#dataDir)
    if (lock !== null && lock.pid !== input.pid) {
      throw new CoreClientError('identity-mismatch', '锁记录属于另一个进程；已拒绝终止，请刷新状态')
    }
    const connection = this.#connection
    this.#connection = null
    connection?.close()
    this.#epoch += 1
    if (!isProcessAlive(input.pid)) {
      removeCoreEndpoint(this.#dataDir, record.instanceId)
      this.#phase = 'stopped'
      return
    }
    this.#log(`按用户维护操作终止无响应的 Core（pid ${input.pid}，实例 ${input.instanceId}）`)
    try {
      process.kill(input.pid, 'SIGTERM')
    } catch (error) {
      this.#log(`发送终止信号失败：${messageOf(error)}`)
    }
    if (!(await this.#waitProcessGone(input.pid, 5_000))) {
      try {
        process.kill(input.pid, 'SIGKILL')
      } catch (error) {
        this.#log(`发送强制终止失败：${messageOf(error)}`)
      }
      await this.#waitProcessGone(input.pid, 5_000)
    }
    removeCoreEndpoint(this.#dataDir, record.instanceId)
    this.#phase = 'stopped'
    this.#code = undefined
    this.#retryAfter = undefined
    this.#lastExit = undefined
    this.#lastKnownPid = undefined
    this.#lastKnownInstanceId = undefined
    this.#lastKnownPort = undefined
    this.#lastKnownStartedAt = undefined
    this.#detail = '已终止无响应的 Core；可以重新准备并重试'
  }

  /** 显式请求 Core 收尾（只用于维护与测试；宿主停用只关闭自己的连接）。 */
  async shutdownCore(): Promise<void> {
    const connection = this.#connection
    if (connection !== null && !connection.closed) {
      await connection.shutdown().catch((error: unknown) => {
        this.#log(`请求 Core 收尾失败：${messageOf(error)}`)
      })
    }
    this.#connection = null
    connection?.close()
    await this.#waitCoreGone(10_000)
    this.#phase = 'stopped'
  }

  /** 释放资源：关闭连接并停止自动重连（幂等）。 */
  async dispose(): Promise<void> {
    this.#disposed = true
    await this.stop()
  }

  // --- 连接建立与恢复 ---

  async #ensureConnection(): Promise<CoreConnection> {
    if (this.#disposed) throw new CoreClientError('disposed', '插件已停用')
    if (this.#stopping) throw new CoreClientError('stopped', '插件已停用：核心连接已关闭')
    for (;;) {
      const connection = this.#connection
      if (connection !== null && !connection.closed) return connection
      if (this.#phase === 'failed') {
        throw new CoreClientError(
          this.#code ?? 'worker-failed',
          this.#lastExit?.reason ?? 'Core 已停止，请使用「重新准备并重试」',
          this.#retryAfter,
        )
      }
      if (this.#reconnecting !== null) {
        await this.#reconnecting.catch(() => undefined)
        continue
      }
      if (this.#connecting !== null) return this.#connecting
      const task = this.#connectOrLaunch()
      this.#connecting = task
      try {
        const attached = await task
        this.#adopt(attached)
        return attached
      } finally {
        if (this.#connecting === task) this.#connecting = null
      }
    }
  }

  async #connectOrLaunch(): Promise<CoreConnection> {
    const startedAt = this.#monotonic()
    const deadline = startedAt + this.#options.readyTimeoutMs
    this.#setPhase('starting', '正在查找数据目录已有的 Core，或按需启动候选')
    let attempt: string | null = null
    let spawnCount = 0
    let sawClosing = false
    while (this.#monotonic() < deadline) {
      if (this.#stopping || this.#disposed) throw new CoreClientError('disposed', '插件已停用')
      const remaining = Math.max(MIN_CONNECT_MS, deadline - this.#monotonic())
      const outcome = await this.#attachExisting(Math.min(2_000, remaining))
      if (outcome.kind === 'attached') {
        this.#failureStore.recordSuccess()
        return outcome.connection
      }
      if (outcome.kind === 'incompatible') {
        // 协议或必需能力不相交是可区分的失败状态，不混同为「无响应」。
        throw this.#fail(outcome.code, outcome.message, { instanceId: outcome.instanceId, pid: outcome.pid })
      }
      if (outcome.kind === 'unresponsive') {
        throw this.#fail('core-unresponsive', outcome.message, { instanceId: outcome.instanceId, pid: outcome.pid })
      }
      if (outcome.kind === 'closing') {
        sawClosing = true
        this.#setPhase('starting', '旧 Core 正在收尾，等它释放数据目录后再启动继任实例')
        await this.#waitLockReleased(Math.min(2_000, Math.max(MIN_CONNECT_MS, deadline - this.#monotonic())))
        continue
      }
      const lock = readCoreLock(this.#dataDir)
      const lockAlive = lock !== null && isProcessAlive(lock.pid)
      if (attempt === null && !lockAlive && spawnCount < 3) {
        // 只限制「自动启动」；已有健康实例时仍优先发现并接回，不因预算跳过发现。
        const blockedUntil = this.#failureStore.blockedUntil()
        if (blockedUntil !== null) {
          const until = isoMs(blockedUntil)
          throw this.#fail(
            'startup-budget',
            `同一数据目录与目标版本连续启动失败，已暂停自动重试；可在 ${until} 后或点「重新准备并重试」立即重试`,
            { retryAfter: until },
          )
        }
        attempt = this.#launchCandidate()
        spawnCount += 1
        this.#setPhase('starting', `已启动 Core 候选（${attempt}），等待本机连接记录`)
      }
      if (attempt !== null) {
        const failure = readCoreStartupFailure(this.#dataDir)
        if (failure !== null && failure.attempt === attempt) {
          if (failure.code === CORE_ERRORS.dataDirBusy) {
            // 正常并发争锁：另一个候选赢了就等它的记录；它随后退出则允许再试一次。
            this.#log('候选没有取得数据目录锁，等待持有者发布连接记录或退出')
            this.#setPhase('starting', '另一个进程持有数据目录锁，等待它发布连接记录')
            attempt = null
            await sleep(Math.max(POLL_MS, Math.min(400, deadline - this.#monotonic())))
          } else {
            this.#failureStore.recordFailure({
              code: failure.code,
              message: failure.message,
              durationMs: failure.durationMs,
            })
            await this.#waitLockReleased(1_000)
            throw this.#fail(failure.code, failure.message)
          }
        }
      }
      await sleep(POLL_MS)
    }

    // 超期：按实际持有的锁与连接记录给出可操作的原因。
    const lock = readCoreLock(this.#dataDir)
    const record = readCoreEndpoint(this.#dataDir)
    const lockAlive = lock !== null && isProcessAlive(lock.pid)
    const duration = this.#monotonic() - startedAt
    if (lockAlive) {
      const age = this.#lockAgeMs(lock.startedAt)
      // 首次打开/迁移或旧实例收尾可能慢于本端等待上限：这段时间属于「正在启动」，
      // 不是坏版本，也不该把维护终止按钮指向一个可能仍健康的 Core。
      const stillStarting = age === null || age < STARTUP_GRACE_MS
      if (stillStarting) {
        throw this.#fail(
          'core-starting-timeout',
          record === null
            ? `另一个 Core 已取得数据目录锁（pid ${lock.pid}），但尚未发布本机连接；首次打开或迁移可能较慢，请稍后点「重新准备并重试」`
            : `Core（pid ${record.pid}）刚发布连接记录或正在收尾，本端还没完成握手；请稍后点「重新准备并重试」`,
        )
      }
      if (record === null) {
        this.#failureStore.recordFailure({
          code: 'core-locked',
          message: '数据目录被一个尚未发布本机连接的 Core 长期占用',
          durationMs: duration,
        })
        throw this.#fail(
          'core-locked',
          `数据目录被另一个尚未发布本机连接的 Core 长期占用（pid ${lock.pid}）；更可能是旧版插件的受管 worker。请先停用旧插件，再点「重新准备并重试」`,
        )
      }
      this.#failureStore.recordFailure({
        code: 'core-unresponsive',
        message: 'Core 持有数据目录锁但没有完成握手',
        durationMs: duration,
      })
      throw this.#fail(
        'core-unresponsive',
        `Core（pid ${record.pid}）持有数据目录锁，但在本机回环端口上无法完成握手；请用维护入口按实例 ID 与 PID 终止后重试`,
        { instanceId: record.instanceId, pid: record.pid },
      )
    }
    this.#failureStore.recordFailure({
      code: 'startup-timeout',
      message: '候选没有在期限内发布可连接的连接记录',
      durationMs: duration,
    })
    throw this.#fail(
      'startup-timeout',
      `Core 没有在 ${this.#options.readyTimeoutMs}ms 内就绪；可查看诊断日志尾部后点「重新准备并重试」${
        sawClosing ? '（旧实例可能仍在收尾）' : ''
      }`,
    )
  }

  /** 查找并连接数据目录已有的 Core；不启动新候选。 */
  async #attachExisting(connectTimeoutMs: number): Promise<AttachOutcome> {
    const lock = readCoreLock(this.#dataDir)
    const lockAlive = lock !== null && isProcessAlive(lock.pid)
    let record = readCoreEndpoint(this.#dataDir)
    // 锁是归属真源：没有活动锁，或记录不属于持锁进程，就是上次遗留的地址。
    if (record !== null && (!lockAlive || record.pid !== lock.pid)) {
      removeCoreEndpoint(this.#dataDir, record.instanceId)
      record = null
    }
    if (!lockAlive) return { kind: 'none' }
    if (record === null) {
      return { kind: 'starting', pid: lock.pid, detail: 'Core 已取得数据目录锁，正在发布本机连接' }
    }
    const epoch = this.#epoch
    try {
      const connection = await CoreConnection.open({
        endpoint: record,
        dataDir: this.#dataDir,
        expectedInstanceId: record.instanceId,
        client: this.#identity(),
        connectTimeoutMs,
        requestTimeoutMs: this.#options.requestTimeoutMs,
        heartbeatIntervalMs: this.#options.heartbeatIntervalMs,
        heartbeatTimeoutMs: this.#options.heartbeatTimeoutMs,
        onClosed: (reason) => {
          if (epoch !== this.#epoch) return
          this.#handleConnectionClosed(reason)
        },
      })
      this.#lastKnownPid = record.pid
      this.#lastKnownInstanceId = record.instanceId
      this.#lastKnownPort = record.port
      this.#lastKnownStartedAt = record.startedAt
      return { kind: 'attached', connection }
    } catch (error) {
      const code = error instanceof CoreConnectionError ? error.code : 'connect-failed'
      const message = messageOf(error)
      if (code === CORE_ERRORS.coreClosing || code === CORE_ERRORS.coreDraining) {
        return { kind: 'closing', pid: record.pid, detail: `${message}（${code}）` }
      }
      if (
        code === 'connection-refused' ||
        code === 'connect-timeout' ||
        code === 'connection-closed' ||
        code === 'connect-failed'
      ) {
        const age = this.#lockAgeMs(lock.startedAt)
        if (age !== null && age < STARTUP_GRACE_MS) {
          return { kind: 'starting', pid: record.pid, detail: 'Core 已取得数据目录锁，但本机连接尚未就绪' }
        }
        return {
          kind: 'unresponsive',
          pid: record.pid,
          instanceId: record.instanceId,
          code,
          message: `Core（pid ${record.pid}）没有在本机回环端口上响应：${message}`,
        }
      }
      if (code === 'capability-missing' || code === CORE_ERRORS.protocolMismatch) {
        return {
          kind: 'incompatible',
          pid: record.pid,
          instanceId: record.instanceId,
          code,
          message: `数据目录里的 Core 与本端不兼容：${message}`,
        }
      }
      // 凭据/实例/目录不匹配：记录指向的实例无法安全使用。
      return {
        kind: 'unresponsive',
        pid: record.pid,
        instanceId: record.instanceId,
        code,
        message: `数据目录里的 Core 连接记录无法核对：${message}`,
      }
    }
  }

  #launchCandidate(): string {
    const attempt = randomUUID()
    try {
      spawnCore({
        python: this.#options.python,
        pluginRoot: this.#options.pluginRoot,
        dataDir: this.#dataDir,
        env: this.#workerEnv(),
        attempt,
        ...(this.#options.spawn === undefined ? {} : { spawn: this.#options.spawn }),
      })
    } catch (error) {
      this.#failureStore.recordFailure({ code: 'spawn-failed', message: messageOf(error), durationMs: 0 })
      throw this.#fail('spawn-failed', `无法启动 Core 进程：${messageOf(error)}`)
    }
    this.#log(`已启动 Core 候选进程（attempt ${attempt}）`)
    return attempt
  }

  #adopt(connection: CoreConnection): void {
    const previous = this.#connection
    if (previous !== null && previous !== connection) previous.close()
    this.#connection = connection
    this.#connectedAt = this.#now()
    this.#lastKnownPid = connection.pid
    this.#lastKnownInstanceId = connection.instanceId
    this.#lastKnownPort = connection.address.port
    this.#lastKnownStartedAt = connection.ready.startedAt
    this.#heartbeatFailures = this.#heartbeatSuspect !== null && connection.instanceId !== this.#heartbeatSuspect
      ? 0
      : this.#heartbeatFailures
    if (this.#heartbeatFailures === 0) this.#heartbeatSuspect = null
    this.#setPhase('ready', undefined)
    this.#code = undefined
    this.#retryAfter = undefined
    this.#lastExit = undefined
    this.#failureStore.recordSuccess()
    this.#log(
      `已连接 Core ${connection.instanceId}（pid ${connection.pid}，端口 ${connection.address.port}）`,
    )
  }

  #handleConnectionClosed(reason: string): void {
    if (this.#disposed || this.#stopping) return
    if (this.#phase === 'failed') return
    if (this.#reconnecting !== null) return
    const epoch = this.#epoch
    this.#connection = null
    if (reason === 'heartbeat-timeout') {
      this.#heartbeatFailures += 1
      this.#heartbeatSuspect = this.#lastKnownInstanceId ?? null
      if (this.#heartbeatFailures >= 2) {
        // 连续两轮心跳都没有回应：按假死进入可区分的无响应状态，维护入口可
        // 按实例 ID + PID 终止；不继续在同一个冻结实例上反复重连。
        const error = this.#fail(
          'core-unresponsive',
          `Core（实例 ${this.#lastKnownInstanceId ?? '未知'}，pid ${this.#lastKnownPid ?? '未知'}）在连接保持期间连续心跳超时；请用维护入口按实例 ID 与 PID 终止后重试`,
          { instanceId: this.#lastKnownInstanceId ?? null, pid: this.#lastKnownPid ?? null },
        )
        this.#log(`Core 假死：${error.message}`)
        return
      }
      this.#setPhase('reconnecting', 'Core 心跳超时，正在宽限期内重连或启动继任实例')
    } else {
      this.#setPhase('reconnecting', '与 Core 的连接中断，正在宽限期内重连')
    }
    this.#log(`Core 连接中断（${reason}），进入重连宽限期`)
    const task = this.#reconnect(epoch, reason).finally(() => {
      if (this.#reconnecting === task) this.#reconnecting = null
    })
    this.#reconnecting = task
    task.catch((error: unknown) => {
      if (epoch !== this.#epoch || this.#disposed || this.#stopping) return
      this.#log(`重连失败：${messageOf(error)}`)
    })
  }

  async #reconnect(epoch: number, reason: string): Promise<void> {
    const deadline = this.#monotonic() + this.#options.reconnectGraceMs
    while (this.#monotonic() < deadline) {
      if (epoch !== this.#epoch || this.#disposed || this.#stopping) return
      const outcome = await this.#attachExisting(1_500)
      if (outcome.kind === 'attached') {
        this.#adopt(outcome.connection)
        return
      }
      if (outcome.kind === 'incompatible') {
        throw this.#fail(outcome.code, outcome.message, { instanceId: outcome.instanceId, pid: outcome.pid })
      }
      if (outcome.kind === 'unresponsive') {
        throw this.#fail('core-unresponsive', outcome.message, {
          instanceId: outcome.instanceId,
          pid: outcome.pid,
        })
      }
      if (outcome.kind === 'none') {
        // 数据目录已经没有活动锁：原实例确实退出，不必等满宽限期。
        break
      }
      if (outcome.kind === 'closing') {
        await this.#waitLockReleased(500)
      }
      await sleep(RECONNECT_POLL_MS)
    }
    if (epoch !== this.#epoch || this.#disposed || this.#stopping) return
    if (this.#restartCount >= this.#options.maxManagedRestarts) {
      throw this.#fail(
        'connection-lost',
        `与 Core 的连接已断开（${reason}），重连宽限期结束且已达自动重启上限；请点「重新准备并重试」`,
      )
    }
    this.#restartCount += 1
    this.#setPhase('reconnecting', `原实例不可用，正在启动新实例（第 ${this.#restartCount} 次）`)
    const connection = await this.#connectOrLaunch()
    this.#adopt(connection)
  }

  // --- 维护与诊断 ---

  async #waitLockReleased(timeoutMs: number): Promise<void> {
    const deadline = this.#monotonic() + timeoutMs
    while (this.#monotonic() < deadline) {
      const lock = readCoreLock(this.#dataDir)
      if (lock === null || !isProcessAlive(lock.pid)) return
      await sleep(POLL_MS)
    }
  }

  async #waitCoreGone(timeoutMs: number): Promise<void> {
    const deadline = this.#monotonic() + timeoutMs
    while (this.#monotonic() < deadline) {
      const lock = readCoreLock(this.#dataDir)
      const lockAlive = lock !== null && isProcessAlive(lock.pid)
      const record = readCoreEndpoint(this.#dataDir)
      if (!lockAlive) {
        if (record !== null) removeCoreEndpoint(this.#dataDir, record.instanceId)
        return
      }
      await sleep(POLL_MS)
    }
  }

  async #waitProcessGone(pid: number, timeoutMs: number): Promise<boolean> {
    const deadline = this.#monotonic() + timeoutMs
    while (this.#monotonic() < deadline) {
      if (!isProcessAlive(pid)) return true
      await sleep(100)
    }
    return !isProcessAlive(pid)
  }

  #lockAgeMs(startedAt: string | undefined): number | null {
    if (startedAt === undefined) return null
    const parsed = Date.parse(startedAt)
    if (Number.isNaN(parsed)) return null
    return Math.max(0, Date.now() - parsed)
  }

  #identity(): CoreClientIdentity {
    return { kind: this.#options.clientKind, pid: process.pid, version: this.#options.runVersion }
  }

  #workerEnv(): NodeJS.ProcessEnv {
    const base = this.#options.env ?? process.env
    return {
      ...base,
      DAILYSCREEN_MARKET_AUTO: this.#options.marketAuto ? '1' : '0',
      // 自动补取关闭的隔离/测试环境也不触发导入后的真实行情下载。
      DAILYSCREEN_MARKET_FETCH_ON_IMPORT: this.#options.marketAuto ? '1' : '0',
      DAILYSCREEN_RUN_VERSION: this.#options.runVersion,
      ...(this.#options.marketFixture === undefined
        ? {}
        : { DAILYSCREEN_MARKET_FIXTURE: this.#options.marketFixture }),
    }
  }

  #setPhase(phase: WorkerRuntime['phase'], detail: string | undefined): void {
    this.#phase = phase
    this.#detail = detail
  }

  /** 单调时钟：断线宽限、空闲与等待上限都不受系统时间调整影响。 */
  #monotonic(): number {
    return performance.now()
  }

  #fail(
    code: string,
    message: string,
    options: {
      instanceId?: string | null
      pid?: number | null
      retryAfter?: string
    } = {},
  ): CoreClientError {
    this.#phase = 'failed'
    this.#code = code
    this.#detail = undefined
    this.#retryAfter = options.retryAfter
    if (options.pid !== undefined && options.pid !== null) this.#lastKnownPid = options.pid
    if (options.instanceId !== undefined && options.instanceId !== null) {
      this.#lastKnownInstanceId = options.instanceId
    }
    this.#lastExit = {
      code: null,
      signal: null,
      at: this.#now(),
      unexpected: true,
      reason: message,
    }
    this.#log(`Core 不可用（${code}）：${message}`)
    return new CoreClientError(code, message, options.retryAfter)
  }

  async #map<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation()
    } catch (error) {
      if (error instanceof CoreClientError) throw error
      if (error instanceof CoreConnectionError) throw new CoreClientError(error.code, error.message)
      throw new CoreClientError('internal', messageOf(error))
    }
  }

  #log(line: string): void {
    this.#options.onLog?.(line)
  }

  #now(): string {
    return this.#options.now()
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

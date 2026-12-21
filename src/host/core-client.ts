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
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import * as path from 'node:path'

import type { WorkerRuntime } from '../contracts/api.ts'
import {
  CORE_ERRORS,
  isRecord,
  type Actor,
  type Command,
  type ExecuteResult,
  type HostIdentity,
  type JsonObject,
  type Receipt,
} from '../contracts/protocol.ts'
import type { LaunchPlan } from '../contracts/runtime.ts'
import { CoreConnection, CoreConnectionError, type CoreClientIdentity } from './core-connection.ts'
import {
  isProcessAlive,
  readActiveCoreEndpoint,
  readCoreEndpoint,
  readCoreLock,
  readCoreLogTail,
  readCoreStartupFailure,
} from './core-files.ts'
import type { CoreEndpoint } from './core-files.ts'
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
  /**
   * 本端插件包版本（`hello.client.version`）。与数据目录运行版本分开：维护切换
   * 需要判断在线宿主包与目标 Core 版本的兼容性。
   */
  clientVersion?: string
  /**
   * 每次启动时解析版本目录与解释器；不传时用上面三项构造「当前版本」计划。
   * 维护切换后同一客户端会按运行记录改从目标版本目录启动。
   */
  resolveLaunch?: () => LaunchPlan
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
  /** 维护终止时每一步等待进程退出的上限；默认 5s。 */
  terminateGraceMs?: number
  /** 自动补取开关；传给候选的 `DAILYSCREEN_MARKET_AUTO`，默认关闭。 */
  marketAuto?: boolean
  /** 固定行情来源文件；隔离验收用，传给 `DAILYSCREEN_MARKET_FIXTURE`。 */
  marketFixture?: string
  /** 本端 Profile 身份；跨端浏览位置、协作归属与连接恢复按它区分。 */
  identity?: HostIdentity
  /** 本端身份；只用于 Core 日志与连接记录。 */
  clientKind?: 'web' | 'desktop' | 'test'
  /** 进程启动器注入点；测试可替换，默认 detached 启动。 */
  spawn?: CoreProcessSpawner
  now?: () => string
  onLog?: (line: string) => void
}

const POLL_MS = 120
const RECONNECT_POLL_MS = 250
/** 超过这个时长仍持锁但无法握手，才按「旧版/无响应」而不是「正在启动」处理。 */
const STARTUP_GRACE_MS = 90_000
/**
 * 见过 `core-closing`/`core-draining` 后，连接拒绝在这段时间内仍按「旧实例收尾」处理。
 *
 * Core 的最终关闭会先停止监听、结算在途请求、清理记录，最后才释放锁；这段时间里
 * 新连接只会被拒绝。不能把一个正在正常关闭的实例误判成假死并引导用户终止它。
 * 上限覆盖默认 30s 结算期再加一段余量。
 */
const CLOSING_GRACE_MS = 45_000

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
  | { kind: 'starting'; pid: number | null; detail: string; unreachable?: boolean }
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
      | 'env'
      | 'spawn'
      | 'now'
      | 'onLog'
      | 'marketAuto'
      | 'marketFixture'
      | 'clientKind'
      | 'identity'
      | 'clientVersion'
      | 'resolveLaunch'
    >
  > & {
    env?: NodeJS.ProcessEnv
    spawn?: CoreProcessSpawner
    now: () => string
    onLog?: (line: string) => void
    marketAuto: boolean
    marketFixture?: string
    clientKind: 'web' | 'desktop' | 'test'
    identity: HostIdentity
    clientVersion: string
    resolveLaunch?: () => LaunchPlan
  }
  /** 失败预算按目标运行版本分别持有：切换后换版本不能让旧预算挡住新版本。 */
  readonly #failureStores = new Map<string, CoreFailureStore>()

  #connection: CoreConnection | null = null
  #connecting: Promise<CoreConnection> | null = null
  #reconnecting: Promise<void> | null = null
  #phase: WorkerRuntime['phase'] = 'stopped'
  #restartCount = 0
  #connectedAt: string | null = null
  #code: string | undefined
  #retryAfter: string | undefined
  #detail: string | undefined
  /** 本次维护入口增加的最大等待时间（切换后迁移/自检可能更久）。 */
  #readyTimeoutOverrideMs: number | undefined
  #lastExit: WorkerRuntime['lastExit'] | undefined
  #lastKnownPid: number | undefined
  #lastKnownInstanceId: string | undefined
  #lastKnownRunVersion: string | undefined
  /** 最近一次不兼容握手给出的能力缺口与可用集合；面板据此给原因。 */
  #incompatible: { missing?: string[]; available?: string[]; supportedProtocols?: number[] } | null = null
  /** 最近一次连接已协商的能力；未连接时保留上一次快照供状态页展示。 */
  #capabilities: string[] = []
  #disabledCapabilities: string[] = []
  /** 连续心跳超时次数：一次可能只是暂时卡顿，两次即按假死进入维护状态。 */
  #heartbeatFailures = 0
  /** 上一次心跳超时的实例；只有换到新实例才清零计数。 */
  #heartbeatSuspect: string | null = null
  /** Core 实例开始时刻（epoch ms）；用于识别短命实例。 */
  #instanceStartedAtMs: number | null = null
  /** 实例稳定存活到 `shortLivedMs` 后清空预算；断线时取消。 */
  #stabilityTimer: NodeJS.Timeout | null = null
  /** 见过收尾握手错误的实例；键为实例 ID，值为首次观察的单调时刻。 */
  #closingObserved = new Map<string, number>()
  #epoch = 0
  #stopping = false
  #disposed = false
  #resume: { connectionId: string; token: string } | null | undefined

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
      terminateGraceMs: options.terminateGraceMs ?? 5_000,
      env: options.env,
      spawn: options.spawn,
      now: options.now ?? (() => new Date().toISOString()),
      onLog: options.onLog,
      marketAuto: options.marketAuto ?? false,
      marketFixture: options.marketFixture,
      clientKind: options.clientKind ?? 'web',
      identity: options.identity ?? {
        hostKey: `profile-${options.clientKind ?? 'web'}`,
        profileKey: `profile-${options.clientKind ?? 'web'}`,
        label: options.clientKind ?? 'web',
      },
      clientVersion: options.clientVersion ?? options.runVersion,
      resolveLaunch: options.resolveLaunch,
    }
  }

  /** 某个目标运行版本的共享失败预算；同一实例上按版本隔离。 */
  #failureStoreFor(version: string): CoreFailureStore {
    const cached = this.#failureStores.get(version)
    if (cached !== undefined) return cached
    const store = new CoreFailureStore({
      dataDir: this.#dataDir,
      runVersion: version,
      python: this.#options.python,
    })
    this.#failureStores.set(version, store)
    return store
  }

  /** 数据目录（绝对值）。 */
  get dataDir(): string {
    return this.#dataDir
  }

  /** 已握手 Core 的协议版本；未连接为 null。 */
  get protocol(): number | null {
    return this.#connection?.ready.protocol ?? null
  }

  /** 当前连接在 Core 侧的身份；未连接为 null。协作写入按它结算。 */
  get connectionId(): string | null {
    return this.#connection?.ready.connectionId ?? null
  }

  /** 当前运行态快照（含 Core 诊断日志尾部）。 */
  get runtime(): WorkerRuntime {
    const connection = this.#connection
    // 只展示仍属于活动锁持有者的记录；陈旧文件可能指向已经退出或被复用的 PID。
    const record = connection === null ? readActiveCoreEndpoint(this.#dataDir) : null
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
    if (this.#capabilities.length > 0) snapshot.capabilities = [...this.#capabilities]
    if (this.#disabledCapabilities.length > 0) snapshot.disabledCapabilities = [...this.#disabledCapabilities]
    if (this.#incompatible !== null) {
      if (this.#incompatible.missing !== undefined) snapshot.missingCapabilities = [...this.#incompatible.missing]
      if (this.#incompatible.available !== undefined) snapshot.availableCapabilities = [...this.#incompatible.available]
      if (this.#incompatible.supportedProtocols !== undefined) {
        snapshot.supportedProtocols = [...this.#incompatible.supportedProtocols]
      }
    }
    return snapshot
  }

  /** 确保连上 Core；并发调用共享同一次发现/启动。 */
  async start(): Promise<void> {
    await this.#ensureConnection()
  }

  /** 只读查询。 */
  async read(kind: string, input?: JsonObject): Promise<JsonObject> {
    const connection = await this.#ensureConnection()
    if (kind === 'market.series') {
      const chartSettingsSupported = connection.supports('chart-settings')
      const request = input?.adjust === 'raw' && !chartSettingsSupported ? { ...input, adjust: 'qfq' } : input
      const result = await this.#map(() => connection.read(kind, request))
      return { ...result, chartSettingsSupported }
    }
    if (kind === 'security.detail' || kind === 'observation.memberships') {
      if (connection.supports('stock-detail-reads')) return this.#map(() => connection.read(kind, input))
      const result = await this.#map(() => connection.read('candidate.detail', {
        candidateId: input?.securityId ?? '',
        offset: kind === 'security.detail' ? input?.offset ?? 0 : 0,
      }))
      const fields = ['securityId', 'candidateId', 'name', 'code', 'state', 'viewedAt', 'revision', 'groups']
      if (kind === 'security.detail') {
        fields.push('exchange', 'groupIds', 'notes', 'noteTotal', 'notesLimit',
          'firstSelectedOn', 'lastSelectedOn', 'sourceCount', 'selections', 'sources', 'history',
          'evidenceOffset', 'evidenceLimit', 'moreEvidence')
      }
      return Object.fromEntries(Object.entries(result).filter(([key]) => fields.includes(key)))
    }
    const result = await this.#map(() => connection.read(kind, input))
    return kind === 'candidate.queue'
      ? { ...result, dateRangeSupported: connection.supports('candidate-date-range') }
      : result
  }

  /** 执行一条命令并返回回执。 */
  async execute(input: { requestId: string; actor: Actor; command: Command }): Promise<ExecuteResult> {
    const connection = await this.#ensureConnection()
    const filters = input.command.input?.filters
    if (input.command.name === 'candidate.filter' && !connection.supports('candidate-date-range')
      && (input.command.input?.filterPatch != null || (isRecord(filters) && filters.importDateEnd != null))) {
      throw new CoreClientError('invalid-input', '当前运行版本只支持单日。请在「运行与诊断」切换到新版后再应用区间。')
    }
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
   * 显式维护动作：冻结、备份、交班、状态。
   *
   * 走独立维护帧而不是业务命令：冻结会明确拒绝业务写入，但维护仍要能继续。
   * 调用方负责按阶段顺序执行并处理失败；这里只把错误原样映射成 CoreClientError。
   */
  async maintenance(action: string, input?: JsonObject, expectedInstance?: string): Promise<JsonObject> {
    const connection = await this.#ensureConnection()
    if (expectedInstance !== undefined && connection.instanceId !== expectedInstance) {
      throw new CoreClientError('maintenance-busy', 'Core 实例已变化，稍后重新核对版本')
    }
    return this.#map(() => connection.maintenance(action, input))
  }

  async withNativeEffect<T>(effect: () => Promise<T>): Promise<T> {
    const connection = await this.#ensureConnection()
    if (!connection.supports('native-maintenance-guard')) {
      if (connection.supports('version-switch')) {
        const status = await this.#map(() => connection.maintenance('status'))
        if (status.frozen === true) throw new CoreClientError(CORE_ERRORS.maintenanceBusy, 'Core 正在维护，原生操作仍待执行')
      }
      return effect()
    }
    const input = { operationId: randomUUID() }
    try {
      await this.#map(() => connection.maintenance('native-begin', input))
      return await effect()
    } finally {
      // Release on the issuing socket. Its loss is handled by Core's disconnect grace.
      await connection.maintenance('native-end', input).catch(() => undefined)
    }
  }

  /** 当前连接是否支持运行版本切换（缺 `version-switch` 时入口应关闭）。 */
  get versionSwitchSupported(): boolean {
    const connection = this.#connection
    if (connection !== null) return connection.supports('version-switch')
    return !this.#disabledCapabilities.includes('version-switch')
  }

  /** 当前连接声明的能力与缺少的可选能力；未连接时保留上一次快照。 */
  get capabilities(): { available: string[]; disabled: string[] } {
    const connection = this.#connection
    if (connection !== null) {
      return { available: [...connection.capabilities], disabled: [...connection.disabledCapabilities] }
    }
    return { available: [...this.#capabilities], disabled: [...this.#disabledCapabilities] }
  }

  /**
   * 本端停用：只关闭自己的连接，不结束共享 Core。
   * 幂等；停用后不再自动重连。
   */
  async stop(): Promise<void> {
    this.#stopping = true
    this.#epoch += 1
    this.#cancelStability()
    this.#instanceStartedAtMs = null
    this.#closeCurrentConnection()
    const reconnecting = this.#reconnecting
    this.#reconnecting = null
    await reconnecting?.catch(() => undefined)
    // 重连可能在停用期间完成握手；`#adopt` 前后都有 epoch/stopping 守卫，
    // 这里再收一次兜底，确保停用后不再有心跳连接留在共享 Core 上。
    this.#closeCurrentConnection()
    this.#phase = 'stopped'
    this.#detail = undefined
  }

  /** 关闭并清空本端当前连接；不触发重连。 */
  #closeCurrentConnection(): void {
    const current = this.#connection
    this.#connection = null
    current?.close()
  }

  /**
   * 用户显式重试：清除共享失败预算，重新发现/启动。
   *
   * `readyTimeoutMs` 只给显式维护使用：交班后要等旧实例结算、候选迁移和自检，
   * 比日常冷启动允许更长的单次等待；成功后恢复默认。
   */
  async retry(options: { readyTimeoutMs?: number } = {}): Promise<void> {
    if (this.#disposed) throw new CoreClientError('disposed', '插件已停用')
    this.#stopping = false
    this.#epoch += 1
    this.#cancelStability()
    this.#instanceStartedAtMs = null
    this.#closingObserved.clear()
    for (const store of this.#failureStores.values()) store.clear()
    this.#restartCount = 0
    this.#heartbeatFailures = 0
    this.#heartbeatSuspect = null
    this.#code = undefined
    this.#retryAfter = undefined
    this.#lastExit = undefined
    this.#incompatible = null
    this.#readyTimeoutOverrideMs = options.readyTimeoutMs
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
   * 终止前重新核对三件事，任何一项不成立都只拒绝、不发信号：
   * 1. 连接记录与锁记录属于同一实例、同一 PID，且该 PID 仍然存在；
   * 2. 本机端口仍接受连接但无法完成 hello 握手（真正的假死，而不是已经退出或正在收尾）；
   * 3. 紧邻终止前再次读取记录，期间没有换成继任实例。
   * 如果 Core 已经恢复响应，直接接回该实例并返回，不终止任何进程。
   */
  async recoverUnresponsive(input: { instanceId: string; pid: number }): Promise<void> {
    // 只处理本端已经判定为「持有锁但不再回应」的实例；健康实例不能通过维护入口终止。
    if (this.#phase !== 'failed' || this.#code !== 'core-unresponsive') {
      throw new CoreClientError(
        'not-unresponsive',
        `当前无需终止 Core（状态 ${this.#phase}${this.#code === undefined ? '' : ` / ${this.#code}`}）；请先刷新状态`,
      )
    }
    if (this.#disposed || this.#stopping) {
      throw new CoreClientError(this.#disposed ? 'disposed' : 'stopped', '插件已停用，无法执行维护操作')
    }
    const record = this.#terminationTarget(input.instanceId, input.pid)
    if (record === null) {
      throw new CoreClientError(
        'identity-mismatch',
        '连接记录或锁记录与当前实例不一致；未发送终止信号，请刷新状态后重试',
      )
    }

    let epoch = this.#epoch
    const assertCurrent = (connection?: CoreConnection): void => {
      if (!this.#disposed && !this.#stopping && epoch === this.#epoch) return
      connection?.close()
      throw new CoreClientError(this.#disposed ? 'disposed' : 'stopped', '维护操作被停用或重试取消')
    }
    const probe = await this.#probeEndpoint(record)
    assertCurrent(probe.kind === 'ready' ? probe.connection : undefined)
    if (probe.kind === 'ready') {
      const recovered = await this.#adoptAfterProbe(probe.connection, epoch)
      assertCurrent()
      if (recovered === null) return
      this.#detail =
        recovered.instanceId === input.instanceId
          ? 'Core 已恢复响应；未发送终止信号'
          : `旧实例已退出，当前实例 ${recovered.instanceId} 已接管；未发送终止信号`
      return
    }
    if (probe.kind !== 'hung') {
      this.#detail = probe.detail
      throw new CoreClientError('not-unresponsive', probe.detail)
    }

    // 探针到终止之间仍可能发生接管/退出：紧邻信号前再核对一次记录。
    if (this.#terminationTarget(input.instanceId, input.pid) === null) {
      const detail = '目标进程或数据目录记录在终止前发生变化；未发送终止信号，请刷新状态'
      this.#detail = detail
      throw new CoreClientError('identity-mismatch', detail)
    }

    const connection = this.#connection
    this.#connection = null
    connection?.close()
    epoch = ++this.#epoch
    this.#cancelStability()
    this.#instanceStartedAtMs = null
    this.#log(`按用户维护操作终止无响应的 Core（pid ${input.pid}，实例 ${input.instanceId}）`)
    try {
      process.kill(input.pid, 'SIGTERM')
    } catch (error) {
      this.#log(`发送终止信号失败：${messageOf(error)}`)
    }

    // SIGTERM 之后不能只按数字 PID 判断，更不能直接对同一个数字发 SIGKILL：
    // 旧进程可能已开始正常结算并停止监听，或已经退出而 PID 被系统复用。先等
    // 进程退出；仍在时重新核对记录/锁/实例身份，并重新做一次活体探针。
    const grace = this.#options.terminateGraceMs
    const terminated = await this.#waitProcessGone(input.pid, grace)
    assertCurrent()
    if (!terminated) {
      const current = this.#terminationTarget(input.instanceId, input.pid)
      if (current === null) {
        if (isProcessAlive(input.pid)) {
          const detail = `SIGTERM 后目标实例的记录或锁已变化，pid ${input.pid} 仍存活但不能确认是原 Core；未发送强制终止信号，请刷新状态`
          this.#detail = detail
          throw new CoreClientError('terminate-failed', detail)
        }
      } else {
        const reprobe = await this.#probeEndpoint(current)
        assertCurrent(reprobe.kind === 'ready' ? reprobe.connection : undefined)
        if (reprobe.kind === 'ready') {
          await this.#adoptAfterProbe(reprobe.connection, epoch)
          assertCurrent()
          this.#detail = 'Core 在收到终止信号后恢复响应；已接回，未发送强制终止信号'
          return
        }
        if (reprobe.kind !== 'hung') {
          // 端口关闭/被拒/正在收尾：这可能是正常的结算过程。强制终止会中断
          // 已受理写入，因此只等它在同一期限内自行退出，绝不因 PID 仍在就补发。
          const exited = await this.#waitProcessGone(input.pid, grace)
          assertCurrent()
          if (!exited && isProcessAlive(input.pid)) {
            const detail = `Core 在收到终止信号后已停止监听（${reprobe.detail}），但进程 ${input.pid} 仍在运行；未发送强制终止信号，请检查后重试`
            this.#detail = detail
            throw new CoreClientError('terminate-failed', detail)
          }
        } else {
          // 仍能建立 TCP 但不回应 hello，且记录/锁/实例/PID 都没有变化：
          // 紧邻强制信号前再核对一次，避免命中已经换成继任实例或复用 PID 的进程。
          const beforeKill = this.#terminationTarget(input.instanceId, input.pid)
          if (beforeKill === null) {
            const detail = '目标进程或数据目录记录在强制终止前发生变化；未发送强制终止信号，请刷新状态'
            this.#detail = detail
            throw new CoreClientError('identity-mismatch', detail)
          }
          this.#log(`Core 收到 SIGTERM 后仍未退出且不回应握手，发送强制终止（pid ${input.pid}）`)
          try {
            process.kill(input.pid, 'SIGKILL')
          } catch (error) {
            this.#log(`发送强制终止失败：${messageOf(error)}`)
          }
          await this.#waitProcessGone(input.pid, grace)
          assertCurrent()
        }
      }
    }

    if (isProcessAlive(input.pid)) {
      // 进程仍在运行：绝不清记录、绝不报告成功，让用户继续看到可诊断的失败状态。
      const detail = `终止信号已发送，但进程 ${input.pid} 仍在运行；未清理任何记录，请检查后重试`
      this.#detail = detail
      throw new CoreClientError('terminate-failed', detail)
    }
    this.#phase = 'stopped'
    this.#code = undefined
    this.#retryAfter = undefined
    this.#lastExit = undefined
    this.#lastKnownPid = undefined
    this.#lastKnownInstanceId = undefined
    this.#lastKnownRunVersion = undefined
    this.#detail = '已终止无响应的 Core；可以重新准备并重试'
  }

  /**
   * 维护终止的身份核对：记录、锁、实例与 PID 必须仍指向同一个存活进程。
   * 只读文件，不发信号；用于 SIGTERM 后和 SIGKILL 前的复验。
   */
  #terminationTarget(instanceId: string, pid: number): CoreEndpoint | null {
    const record = readCoreEndpoint(this.#dataDir)
    const lock = readCoreLock(this.#dataDir)
    if (
      record === null ||
      record.instanceId !== instanceId ||
      record.pid !== pid ||
      lock === null ||
      lock.pid !== pid ||
      !isProcessAlive(pid)
    ) {
      return null
    }
    return record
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
      if (this.#connecting !== null) {
        // 只让真正发起尝试的那次调用收养连接；其他并发调用等它结束后重查，
        // 避免停用/重试期间多个调用同时收养同一条连接。
        await this.#connecting.catch(() => undefined)
        continue
      }
      const epoch = this.#epoch
      const task = this.#connectOrLaunch()
      this.#connecting = task
      try {
        const attached = await task
        if (this.#disposed || this.#stopping) {
          attached.close()
          throw new CoreClientError(
            this.#disposed ? 'disposed' : 'stopped',
            '插件已停用：Core 连接已取消',
          )
        }
        if (epoch !== this.#epoch) {
          // 等待期间用户重试/停用过：这次尝试已经过期，交给新一轮处理。
          attached.close()
          continue
        }
        this.#adopt(attached)
        return attached
      } finally {
        if (this.#connecting === task) this.#connecting = null
      }
    }
  }

  async #connectOrLaunch(): Promise<CoreConnection> {
    const epoch = this.#epoch
    const assertCurrent = (connection?: CoreConnection): void => {
      if (!this.#disposed && !this.#stopping && epoch === this.#epoch) return
      connection?.close()
      throw new CoreClientError(this.#disposed ? 'disposed' : 'stopped', 'Core 连接尝试已被停用或重试取消')
    }
    const startedAt = this.#monotonic()
    const deadline = startedAt + this.#readyTimeoutMs()
    const remaining = (): number => Math.max(0, deadline - this.#monotonic())
    const pause = (ms = POLL_MS): Promise<void> => sleep(Math.min(ms, remaining()))
    this.#setPhase('starting', '正在查找数据目录已有的 Core，或按需启动候选')
    let attempt: string | null = null
    /** 当前候选的目标运行版本；失败预算按它归属。 */
    let attemptVersion: string | null = null
    let spawnCount = 0
    let sawClosing = false
    /** 无响应/陈旧记录时，最多用一次候选进程去核验 OS 锁的真实归属。 */
    let lockProbed = false
    /** 候选已明确报告 data-dir-busy：锁确实由另一个活动进程持有。 */
    let probeBusy = false
    while (this.#monotonic() < deadline) {
      assertCurrent()
      const attachTimeout = Math.min(2_000, remaining())
      const outcome = await this.#attachExisting(attachTimeout)
      assertCurrent(outcome.kind === 'attached' ? outcome.connection : undefined)
      if (outcome.kind === 'attached') return outcome.connection
      if (outcome.kind === 'incompatible') {
        // 协议或必需能力不相交是可区分的失败状态，不混同为「无响应」。
        throw this.#fail(outcome.code, outcome.message, { instanceId: outcome.instanceId, pid: outcome.pid })
      }
      if (outcome.kind === 'closing') {
        sawClosing = true
        this.#setPhase('starting', '旧 Core 正在收尾，等它释放数据目录后再启动继任实例')
        await this.#waitLockReleased(Math.min(2_000, remaining()))
        continue
      }
      const lock = readCoreLock(this.#dataDir)
      const lockAlive = lock !== null && isProcessAlive(lock.pid)
      const record = readCoreEndpoint(this.#dataDir)
      // 候选结果必须在任何 continue 之前读取。旧实现先进入无响应分支等待候选，
      // 永远读不到 data-dir-busy，超时后反而提示用户终止一个维护探针会拒绝
      // （端口已关闭）的目标。
      if (attempt !== null) {
        const failure = readCoreStartupFailure(this.#dataDir)
        if (failure !== null && failure.attempt === attempt) {
          if (failure.code === CORE_ERRORS.dataDirBusy) {
            // 正常并发争锁：另一个候选赢了就等它的记录；锁确实有人持有。
            this.#log('候选没有取得数据目录锁，等待持有者发布连接记录或退出')
            probeBusy = true
            this.#setPhase('starting', '另一个进程持有数据目录锁，等待它发布连接记录')
            attempt = null
            await pause(400)
            continue
          }
          this.#failureStoreFor(attemptVersion ?? this.#options.runVersion).recordFailure({
            code: failure.code,
            message: failure.message,
            durationMs: failure.durationMs,
            ...(failure.instanceId === undefined ? {} : { instanceId: failure.instanceId }),
          })
          await this.#waitLockReleased(Math.min(1_000, remaining()))
          assertCurrent()
          throw this.#fail(failure.code, failure.message)
        }
      }
      // 连接记录缺失、不属于仍存活的持锁进程，或端口拒绝连接：OS 锁才是
      // 归属真源，但文件里的 PID 可能已被系统复用。启动一个候选去抢锁：
      // 抢到就会发布真实新记录，报 busy 则说明锁确实被另一个活动 Core 持有。
      // 记录缺失时也要探针：文件可能指向已释放锁的陈旧 PID，不尝试取锁
      // 会把可用目录误报成 core-locked。
      const recordMismatch = lockAlive && lock !== null && record !== null && record.pid !== lock.pid
      const needsLockProbe =
        lockAlive &&
        (record === null ||
          recordMismatch ||
          outcome.kind === 'unresponsive' ||
          (outcome.kind === 'starting' && outcome.unreachable === true))
      if (needsLockProbe && !lockProbed && !probeBusy && attempt === null && spawnCount < 3) {
        lockProbed = true
        const plan = this.#planOrFail()
        const blockedUntil = this.#failureStoreFor(plan.version).blockedUntil()
        if (blockedUntil !== null) {
          const until = isoMs(blockedUntil)
          throw this.#fail(
            'startup-budget',
            `同一数据目录与目标版本连续启动失败，已暂停自动重试；可在 ${until} 后或点「重新准备并重试」立即重试`,
            { retryAfter: until },
          )
        }
        attempt = this.#launchCandidate(plan)
        attemptVersion = plan.version
        spawnCount += 1
        this.#setPhase('starting', '正在用候选核验数据目录锁是否仍由记录中的实例持有')
        await pause()
        continue
      }
      if (outcome.kind === 'unresponsive') {
        // 候选进程启动需要几百毫秒（Python 导入、取锁、打开库、发布记录）。
        // 在它给出结论前按陈旧快照判死会误报 core-unresponsive，并在维护入口
        // 再拒绝（端口已关闭）后把用户卡住。等候选改写锁/记录或写出启动失败。
        if (attempt !== null) {
          this.#setPhase('starting', '正在核验数据目录锁归属，等待候选发布新记录')
          await pause()
          continue
        }
        if (lockProbed) {
          if (
            probeBusy && outcome.code === 'handshake-timeout' && attachTimeout === 2_000 &&
            outcome.instanceId !== null && outcome.pid !== null &&
            this.#terminationTarget(outcome.instanceId, outcome.pid) !== null
          ) {
            // 锁确实被活动进程持有，且端口接受连接但不回应 hello：维护探针
            // 会得到同样的结论，可以按实例身份终止。
            throw this.#fail('core-unresponsive', outcome.message, {
              instanceId: outcome.instanceId,
              pid: outcome.pid,
            })
          }
          if (probeBusy) {
            // 候选明确报告锁被持有，但端点拒绝连接/正在关闭：维护入口对同一个
            // 关闭端口会拒绝执行。等期限后按 core-locked 解释，不提供无法执行的动作。
            this.#setPhase('starting', '候选确认数据目录锁由另一个活动 Core 持有')
            await pause()
            continue
          }
          this.#setPhase('starting', '候选已启动但尚未给出锁归属结论')
          await pause()
          continue
        }
        throw this.#fail('core-unresponsive', outcome.message, { instanceId: outcome.instanceId, pid: outcome.pid })
      }
      if (attempt === null && !lockAlive && spawnCount < 3) {
        // 只限制「自动启动」；已有健康实例时仍优先发现并接回，不因预算跳过发现。
        const plan = this.#planOrFail()
        const blockedUntil = this.#failureStoreFor(plan.version).blockedUntil()
        if (blockedUntil !== null) {
          const until = isoMs(blockedUntil)
          throw this.#fail(
            'startup-budget',
            `同一数据目录与目标版本连续启动失败，已暂停自动重试；可在 ${until} 后或点「重新准备并重试」立即重试`,
            { retryAfter: until },
          )
        }
        attempt = this.#launchCandidate(plan)
        attemptVersion = plan.version
        spawnCount += 1
        this.#setPhase('starting', `已启动 Core 候选（${attempt}），等待本机连接记录`)
      }
      await pause()
    }

    // 超期：按实际持有的锁与连接记录给出可操作的原因。
    assertCurrent()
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
      if (probeBusy) {
        // 候选已经明确报告 data-dir-busy，且端点无法连接：锁被另一个活动进程
        // 持有，维护入口对同一个关闭端口也会拒绝。给出可执行诊断，不提示终止。
        const detail =
          record === null
            ? `数据目录锁由活动 pid ${lock.pid} 持有，但该进程一直没有发布可连接的记录；请查看诊断日志或先停用旧版插件`
            : `数据目录锁由活动 pid ${lock.pid} 持有，但连接记录（实例 ${record.instanceId}）无法在本机端口上连接；维护探针也会拒绝，请查看诊断日志或先停用旧版插件`
        throw this.#fail('core-locked', detail)
      }
      if (attempt !== null || lockProbed) {
        // 本端启动过候选但它在期限内没有给出可连接记录：不要把这个状态当成
        // 「可终止的假死」，候选进程本身可能仍在启动或已失败退出。
        throw this.#fail(
          'core-starting-timeout',
          `已启动 Core 候选，但数据目录锁或连接记录在 ${this.#readyTimeoutMs()}ms 内没有稳定下来；请稍后点「重新准备并重试」`,
        )
      }
      if (record !== null && record.pid !== lock.pid) {
        // 记录与持锁进程不是同一个实例，且持锁者一直没发布记录：没有可安全
        // 终止的目标（维护入口会拒绝身份不一致），给用户可执行的诊断与下一步。
        const detail = `数据目录锁由 pid ${lock.pid} 持有，但连接记录属于 pid ${record.pid}；没有可安全终止的目标，请查看诊断日志或先停用占用目录的旧插件`
        throw this.#fail('core-locked', detail)
      }
      if (record !== null && this.#isClosingObserved(record.instanceId)) {
        // 旧实例已经明确告知正在收尾：停止监听后的连接拒绝不是假死，继续等锁释放。
        throw this.#fail(
          'core-starting-timeout',
          `旧 Core（pid ${record.pid}）已停止监听并在收尾；等它释放数据目录后再点「重新准备并重试」`,
        )
      }
      if (record === null) {
        throw this.#fail(
          'core-locked',
          `数据目录被另一个尚未发布本机连接的 Core 长期占用（pid ${lock.pid}）；更可能是旧版插件的受管 worker。请先停用旧插件，再点「重新准备并重试」`,
        )
      }
      throw this.#fail(
        'core-starting-timeout',
        `Core（pid ${record.pid}）仍持有数据目录锁；连接期限已结束，请稍后点「重新准备并重试」`,
      )
    }
    this.#failureStoreFor(attemptVersion ?? this.#options.runVersion).recordFailure({
      code: 'startup-timeout',
      message: '候选没有在期限内发布可连接的连接记录',
      durationMs: duration,
    })
    throw this.#fail(
      'startup-timeout',
      `Core 没有在 ${this.#readyTimeoutMs()}ms 内就绪；可查看诊断日志尾部后点「重新准备并重试」${
        sawClosing ? '（旧实例可能仍在收尾）' : ''
      }`,
    )
  }

  /** 查找并连接数据目录已有的 Core；不启动新候选。 */
  async #attachExisting(connectTimeoutMs: number): Promise<AttachOutcome> {
    const lock = readCoreLock(this.#dataDir)
    const lockAlive = lock !== null && isProcessAlive(lock.pid)
    const record = readCoreEndpoint(this.#dataDir)
    // 锁是归属真源。这里只判断记录能不能用，**绝不删除文件**：锁记录与连接记录
    // 是两次独立读取，另一个进程可能刚取得锁并原子发布新记录；按旧锁快照删除
    // 会误删健康 Core 的记录，让后续宿主一直找不到它。陈旧文件由下一次发布覆盖。
    if (!lockAlive) return { kind: 'none' }
    if (record === null) {
      return { kind: 'starting', pid: lock.pid, detail: 'Core 已取得数据目录锁，正在发布本机连接' }
    }
    if (record.pid !== lock.pid) {
      return {
        kind: 'starting',
        pid: lock.pid,
        detail: `连接记录属于 pid ${record.pid}，与当前持锁 pid ${lock.pid} 不一致；等待新记录`,
      }
    }
    const epoch = this.#epoch
    try {
      const connection = await CoreConnection.open({
        endpoint: record,
        dataDir: this.#dataDir,
        expectedInstanceId: record.instanceId,
        client: this.#identity(true),
        connectTimeoutMs,
        requestTimeoutMs: this.#options.requestTimeoutMs,
        heartbeatIntervalMs: this.#options.heartbeatIntervalMs,
        heartbeatTimeoutMs: this.#options.heartbeatTimeoutMs,
        onHeartbeat: (connection) => this.#confirmHeartbeat(connection),
        onClosed: (reason) => {
          if (epoch !== this.#epoch) return
          this.#handleConnectionClosed(reason)
        },
      })
      return { kind: 'attached', connection }
    } catch (error) {
      const code = error instanceof CoreConnectionError ? error.code : 'connect-failed'
      const message = messageOf(error)
      if (code === CORE_ERRORS.connectionInUse) {
        // 同一 Profile 已有活跃连接或旧连接仍在宽限期：不创建第二个身份，
        // 由启动/重连循环稍后重试；旧连接带着 resumeToken 时应在上面直接接回。
        this.#log(`同一 Profile 的协作连接仍在活跃或宽限期内：${message}`)
        return {
          kind: 'starting',
          pid: record.pid,
          detail: `同一 Profile 的协作连接仍活跃或在宽限期内：${message}`,
        }
      }
      if (code === CORE_ERRORS.coreClosing || code === CORE_ERRORS.coreDraining) {
        this.#noteClosing(record.instanceId)
        return { kind: 'closing', pid: record.pid, detail: `${message}（${code}）` }
      }
      if (
        code === 'connection-refused' ||
        code === 'handshake-timeout' ||
        code === 'connect-timeout' ||
        code === 'connection-closed' ||
        code === 'connect-failed'
      ) {
        // 已经见过这个实例明确告知的收尾握手：停止监听后的拒绝属于正常关闭窗口，
        // 不能按「假死」引导用户终止一个正在结算的 Core。
        if (this.#isClosingObserved(record.instanceId)) {
          return { kind: 'closing', pid: record.pid, detail: `旧实例已停止监听并在收尾：${message}` }
        }
        const age = this.#lockAgeMs(lock.startedAt)
        if (age !== null && age < STARTUP_GRACE_MS) {
          // 记录已发布却连不上：正常 Core 在发布记录前已经监听，因此这更像
          // 陈旧记录 + 被复用的 PID。交给 connectOrLaunch 用候选抢锁核验。
          return {
            kind: 'starting',
            pid: record.pid,
            detail: 'Core 已取得数据目录锁，但本机连接尚未就绪',
            unreachable: true,
          }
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
        if (error instanceof CoreConnectionError && error.details !== undefined) {
          const details = error.details
          this.#incompatible = {
            missing: Array.isArray(details.missing)
              ? details.missing.filter((item): item is string => typeof item === 'string')
              : undefined,
            available: Array.isArray(details.capabilities)
              ? details.capabilities.filter((item): item is string => typeof item === 'string')
              : undefined,
            supportedProtocols: Array.isArray(details.supportedProtocols)
              ? details.supportedProtocols.filter((item): item is number => typeof item === 'number')
              : undefined,
          }
        }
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

  /** 解析本端启动计划；失败映射成可区分的 CoreClientError。 */
  #planOrFail(): LaunchPlan {
    try {
      return this.#resolveLaunch()
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
          ? (error as { code: string }).code
          : 'launch-plan-failed'
      throw this.#fail(code, messageOf(error))
    }
  }

  #resolveLaunch(): LaunchPlan {
    const plan = this.#options.resolveLaunch?.()
    if (plan !== undefined) return plan
    return {
      version: this.#options.runVersion,
      pluginRoot: this.#options.pluginRoot,
      python: this.#options.python,
      marketAuto: this.#options.marketAuto,
      mode: 'current',
    }
  }

  /** 维护切换后允许单次更长等待；其它路径沿用配置的期限。 */
  #readyTimeoutMs(): number {
    return this.#readyTimeoutOverrideMs ?? this.#options.readyTimeoutMs
  }

  #launchCandidate(plan: LaunchPlan): string {
    const attempt = randomUUID()
    try {
      spawnCore({
        python: plan.python,
        pluginRoot: plan.pluginRoot,
        dataDir: this.#dataDir,
        env: this.#workerEnv(plan),
        attempt,
        ...(this.#options.spawn === undefined ? {} : { spawn: this.#options.spawn }),
      })
    } catch (error) {
      this.#failureStoreFor(plan.version).recordFailure({ code: 'spawn-failed', message: messageOf(error), durationMs: 0 })
      throw this.#fail('spawn-failed', `无法启动 Core 进程：${messageOf(error)}`)
    }
    this.#log(`已启动 Core 候选进程（attempt ${attempt}，运行版本 ${plan.version}，${plan.mode}）`)
    return attempt
  }

  #adopt(connection: CoreConnection): void {
    const previous = this.#connection
    if (previous !== null && previous !== connection) previous.close()
    this.#connection = connection
    this.#connectedAt = this.#now()
    this.#readyTimeoutOverrideMs = undefined
    this.#capabilities = [...connection.capabilities]
    this.#disabledCapabilities = [...connection.disabledCapabilities]
    this.#incompatible = null
    // Core 自己报告的实例开始时刻（epoch ms）；时钟异常时以本端当前时刻兜底。
    const parsedStarted = Date.parse(connection.ready.startedAt)
    this.#instanceStartedAtMs = Number.isFinite(parsedStarted)
      ? Math.min(parsedStarted, Date.now())
      : Date.now()
    if (this.#lastKnownRunVersion !== undefined && this.#lastKnownRunVersion !== connection.ready.runVersion) {
      this.#restartCount = 0
    }
    this.#lastKnownPid = connection.pid
    this.#lastKnownInstanceId = connection.instanceId
    this.#lastKnownRunVersion = connection.ready.runVersion
    this.#heartbeatFailures = this.#heartbeatSuspect !== null && connection.instanceId !== this.#heartbeatSuspect
      ? 0
      : this.#heartbeatFailures
    if (this.#heartbeatFailures === 0) this.#heartbeatSuspect = null
    this.#setPhase('ready', undefined)
    this.#code = undefined
    this.#retryAfter = undefined
    this.#lastExit = undefined
    // 握手本身不能证明版本健康：短命实例退出时仍要计入共享预算。只有稳定
    // 存活到 shortLivedMs 才清空连续失败，避免「启动成功 → 立刻退出 → 再启动」
    // 的循环被每次握手清零。
    this.#cancelStability()
    const instanceId = connection.instanceId
    const runVersion = connection.ready.runVersion
    const timer = setTimeout(() => {
      if (this.#connection !== connection || connection.closed) return
      if (this.#connection.instanceId !== instanceId) return
      this.#failureStoreFor(runVersion).recordSuccess(runVersion)
    }, this.#failureStoreFor(runVersion).shortLivedMs)
    timer.unref?.()
    this.#stabilityTimer = timer
    this.#log(
      `已连接 Core ${connection.instanceId}（pid ${connection.pid}，端口 ${connection.address.port}）`,
    )
    this.#saveResume(connection)
  }

  /** 连接身份持久文件：同一 Profile 在宽限内重启后接回原连接。 */
  #resumePath(): string {
    return path.join(this.#dataDir, '.core-host', `${this.#options.identity.profileKey}.json`)
  }

  #readResume(): { connectionId: string; token: string } | null {
    try {
      const raw: unknown = JSON.parse(readFileSync(this.#resumePath(), 'utf8'))
      if (!isRecord(raw)) return null
      const { connectionId, token } = raw
      return typeof connectionId === 'string' && connectionId !== '' && typeof token === 'string' && token !== ''
        ? { connectionId, token }
        : null
    } catch {
      return null
    }
  }

  #saveResume(connection: CoreConnection): void {
    const ready = connection.ready
    if (ready.connectionId === undefined || ready.resumeToken === undefined) return
    // 运行中的客户端只用自己握手取得的凭据，避免读到继任者换发的凭据并反复抢回连接。
    this.#resume = { connectionId: ready.connectionId, token: ready.resumeToken }
    const directory = path.dirname(this.#resumePath())
    try {
      mkdirSync(directory, { recursive: true })
      const target = this.#resumePath()
      const temporary = `${target}.${process.pid}.tmp`
      writeFileSync(temporary, JSON.stringify({
        instanceId: ready.instanceId,
        connectionId: ready.connectionId,
        token: ready.resumeToken,
        savedAt: this.#now(),
      }), 'utf8')
      renameSync(temporary, target)
    } catch {
      // 恢复身份只是优化：写不了文件时仍可正常使用新连接。
    }
  }

  #handleConnectionClosed(reason: string): void {
    if (this.#disposed || this.#stopping) return
    if (this.#phase === 'failed') return
    if (this.#reconnecting !== null) return
    const epoch = this.#epoch
    this.#connection = null
    this.#cancelStability()
    // 已握手却很快退出的实例同样属于「启动循环」：两个宿主会同时看到同一次
    // 退出，预算按 instanceId 去重，不会因观察者数量重复计数。但单条 TCP 连接
    // 断开不等于 Core 退出：同一实例仍持有锁并活着时，只走重连，不写退出预算。
    const lifetime = this.#instanceLifetimeMs()
    const instanceId = this.#lastKnownInstanceId
    const pid = this.#lastKnownPid
    const runVersion = this.#lastKnownRunVersion
    let recordedExit = false
    const recordExit = (): void => {
      if (
        recordedExit || reason === 'heartbeat-timeout' || lifetime === null ||
        instanceId === undefined || pid === undefined || this.#isClosingObserved(instanceId) ||
        isProcessAlive(pid)
      ) return
      recordedExit = true
      this.#failureStoreFor(runVersion ?? this.#options.runVersion).recordFailure({
        code: 'core-exited',
        message: `Core 实例（${instanceId}）在 ${Math.round(lifetime)}ms 后断开并退出（${reason}）`,
        durationMs: lifetime,
        instanceId,
        ...(runVersion === undefined ? {} : { version: runVersion }),
      })
    }
    recordExit()
    this.#instanceStartedAtMs = null
    if (reason === 'heartbeat-timeout') {
      this.#heartbeatFailures += 1
      this.#heartbeatSuspect = this.#lastKnownInstanceId ?? null
      this.#setPhase('reconnecting', 'Core 心跳超时，正在宽限期内重连或启动继任实例')
    } else {
      this.#setPhase('reconnecting', '与 Core 的连接中断，正在宽限期内重连')
    }
    this.#log(`Core 连接中断（${reason}），进入重连宽限期`)
    const task = this.#reconnect(epoch, reason, recordExit).finally(() => {
      if (epoch === this.#epoch && !this.#stopping && !this.#disposed) recordExit()
      if (this.#reconnecting === task) this.#reconnecting = null
    })
    this.#reconnecting = task
    task.catch((error: unknown) => {
      if (epoch !== this.#epoch || this.#disposed || this.#stopping) return
      this.#log(`重连失败：${messageOf(error)}`)
    })
  }

  async #reconnect(epoch: number, reason: string, recordExit: () => void): Promise<void> {
    if (reason === 'heartbeat-timeout' && this.#heartbeatFailures >= 2) {
      const record = readActiveCoreEndpoint(this.#dataDir)
      if (record !== null && record.instanceId === this.#heartbeatSuspect && record.pid === this.#lastKnownPid) {
        const probe = await this.#probeEndpoint(record)
        if (epoch !== this.#epoch || this.#disposed || this.#stopping) {
          if (probe.kind === 'ready') probe.connection.close()
          return
        }
        if (probe.kind === 'hung' && this.#terminationTarget(record.instanceId, record.pid) !== null) {
          throw this.#fail('core-unresponsive', `${probe.detail}；可按实例身份执行维护`, {
            instanceId: record.instanceId,
            pid: record.pid,
          })
        }
        if (probe.kind === 'ready') {
          const connection = probe.connection
          const pong = await connection.ping(this.#options.heartbeatTimeoutMs).then(() => true, () => false)
          if (epoch !== this.#epoch || this.#disposed || this.#stopping) {
            connection.close()
            return
          }
          if (!pong) {
            connection.close()
            throw this.#fail('core-heartbeat-timeout', 'Core 可以握手，但没有回应心跳；请重新准备并重试')
          }
          const recovered = await this.#adoptAfterProbe(connection, epoch)
          if (recovered !== null) this.#confirmHeartbeat(recovered)
          return
        }
      }
    }
    const deadline = this.#monotonic() + this.#options.reconnectGraceMs
    let unresponsive: Extract<AttachOutcome, { kind: 'unresponsive' }> | null = null
    while (this.#monotonic() < deadline) {
      if (epoch !== this.#epoch || this.#disposed || this.#stopping) return
      const outcome = await this.#attachExisting(1_500)
      // 握手是异步的：停用或用户重试可能已在这段时间里发生，刚建立的连接必须
      // 立刻关掉，不能让它留下来继续发心跳、阻止共享 Core 空闲退出。
      if (epoch !== this.#epoch || this.#disposed || this.#stopping) {
        if (outcome.kind === 'attached') outcome.connection.close()
        return
      }
      if (outcome.kind === 'attached') {
        this.#adopt(outcome.connection)
        return
      }
      if (outcome.kind === 'incompatible') {
        throw this.#fail(outcome.code, outcome.message, { instanceId: outcome.instanceId, pid: outcome.pid })
      }
      if (outcome.kind === 'unresponsive') {
        // 不在重连循环里直接判死：锁记录里的 PID 可能已被复用，交给下面的
        // 启动路径用候选抢锁核验；核验失败时再由它给出 core-unresponsive。
        unresponsive = outcome
        break
      }
      if (outcome.kind === 'none' && this.#restartCount < this.#options.maxManagedRestarts) {
        // 可以启动时无需等满；达到上限时仍留出宽限给另一端发布继任实例。
        break
      }
      if (outcome.kind === 'closing') {
        await this.#waitLockReleased(500)
      }
      await sleep(RECONNECT_POLL_MS)
    }
    if (epoch !== this.#epoch || this.#disposed || this.#stopping) return
    // TCP 可能先于进程退出。重启候选前再核对原进程，让本次退出参与同一版本的预算。
    recordExit()
    if (this.#restartCount >= this.#options.maxManagedRestarts) {
      if (unresponsive !== null) {
        // 与启动路径一样，维护提示必须先经过活体探针：端口已关闭/被拒/正在
        // 收尾时不能引导用户执行一个维护入口必然拒绝的终止动作。
        const record = readActiveCoreEndpoint(this.#dataDir)
        if (
          record !== null &&
          record.instanceId === unresponsive.instanceId &&
          record.pid === unresponsive.pid
        ) {
          const probe = await this.#probeEndpoint(record)
          if (epoch !== this.#epoch || this.#disposed || this.#stopping) {
            if (probe.kind === 'ready') probe.connection.close()
            return
          }
          if (probe.kind === 'ready') {
            await this.#adoptAfterProbe(probe.connection, epoch)
            return
          }
          if (probe.kind === 'hung' && this.#terminationTarget(record.instanceId, record.pid) !== null) {
            throw this.#fail('core-unresponsive', unresponsive.message, {
              instanceId: record.instanceId,
              pid: record.pid,
            })
          }
          if (probe.kind === 'unavailable') {
            throw this.#fail('core-locked', `Core 当前无法安全核对：${probe.detail}`, {
              instanceId: record.instanceId,
              pid: record.pid,
            })
          }
        }
      }
      throw this.#fail(
        'connection-lost',
        `与 Core 的连接已断开（${reason}），重连宽限期结束且已达自动重启上限；请点「重新准备并重试」`,
      )
    }
    this.#restartCount += 1
    this.#setPhase('reconnecting', `原实例不可用，正在启动新实例（第 ${this.#restartCount} 次）`)
    const connection = await this.#connectOrLaunch()
    if (epoch !== this.#epoch || this.#disposed || this.#stopping) {
      connection.close()
      return
    }
    this.#adopt(connection)
  }

  // --- 维护与诊断 ---

  #confirmHeartbeat(connection: CoreConnection): void {
    if (connection !== this.#connection) return
    this.#heartbeatFailures = 0
    this.#heartbeatSuspect = null
  }

  async #waitLockReleased(timeoutMs: number): Promise<void> {
    const deadline = this.#monotonic() + timeoutMs
    while (this.#monotonic() < deadline) {
      const lock = readCoreLock(this.#dataDir)
      if (lock === null || !isProcessAlive(lock.pid)) return
      await sleep(Math.min(POLL_MS, Math.max(0, deadline - this.#monotonic())))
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

  /** 已连接实例存活了多久（epoch ms）；没有实例时为 null。 */
  #instanceLifetimeMs(): number | null {
    if (this.#instanceStartedAtMs === null) return null
    return Math.max(0, Date.now() - this.#instanceStartedAtMs)
  }

  #cancelStability(): void {
    if (this.#stabilityTimer === null) return
    clearTimeout(this.#stabilityTimer)
    this.#stabilityTimer = null
  }

  /** 记录一次明确的收尾握手；用于区分「正在关闭」与「假死」。 */
  #noteClosing(instanceId: string): void {
    if (!this.#closingObserved.has(instanceId)) {
      this.#closingObserved.set(instanceId, this.#monotonic())
    }
  }

  #isClosingObserved(instanceId: string): boolean {
    const at = this.#closingObserved.get(instanceId)
    if (at === undefined) return false
    if (this.#monotonic() - at > CLOSING_GRACE_MS) {
      this.#closingObserved.delete(instanceId)
      return false
    }
    return true
  }

  /** 探针只证明 Core 仍可响应。业务调用必须另外用本端 Profile 握手。 */
  async #adoptAfterProbe(probe: CoreConnection, epoch: number): Promise<CoreConnection | null> {
    probe.close()
    const outcome = await this.#attachExisting(2_500)
    if (epoch !== this.#epoch || this.#disposed || this.#stopping) {
      if (outcome.kind === 'attached') outcome.connection.close()
      return null
    }
    if (outcome.kind === 'attached') {
      this.#adopt(outcome.connection)
      return outcome.connection
    }
    const detail = outcome.kind === 'none' ? '连接记录已变化' : 'detail' in outcome ? outcome.detail : outcome.message
    const code = outcome.kind === 'incompatible' ? outcome.code : 'core-locked'
    throw this.#fail(code, `Core 探针已收到回应，但本端 Profile 尚未接回：${detail}`)
  }

  /**
   * 维护终止前的活体探针。
   *
   * - `ready`：Core 已恢复，直接接回，绝不终止；
   * - `hung`：TCP 能连上但 hello 没有回应，才是真正的假死；
   * - `unavailable`：端口拒绝连接/握手被拒/正在收尾，说明没有可安全终止的目标。
   */
  async #probeEndpoint(
    record: CoreEndpoint,
  ): Promise<
    | { kind: 'ready'; connection: CoreConnection }
    | { kind: 'hung'; detail: string }
    | { kind: 'unavailable'; detail: string }
  > {
    try {
      const connection = await CoreConnection.open({
        endpoint: record,
        dataDir: this.#dataDir,
        client: this.#identity(),
        // 回环连接本身是瞬时的；2.5s 主要用于区分「端口在但不回应」。
        connectTimeoutMs: 2_500,
        requestTimeoutMs: this.#options.requestTimeoutMs,
        heartbeatIntervalMs: this.#options.heartbeatIntervalMs,
        heartbeatTimeoutMs: this.#options.heartbeatTimeoutMs,
      })
      return { kind: 'ready', connection }
    } catch (error) {
      if (!(error instanceof CoreConnectionError)) {
        return { kind: 'unavailable', detail: `无法核对 Core：${messageOf(error)}；未发送终止信号` }
      }
      if (error.code === 'handshake-timeout') {
        return { kind: 'hung', detail: `Core 仍在本机端口上接受连接，但没有完成握手（${error.message}）` }
      }
      if (error.code === CORE_ERRORS.coreClosing || error.code === CORE_ERRORS.coreDraining) {
        this.#noteClosing(record.instanceId)
        return { kind: 'unavailable', detail: 'Core 正在收尾；未发送终止信号，请稍后重试' }
      }
      return {
        kind: 'unavailable',
        detail: `Core 当前无法安全核对（${error.code}）：${error.message}；未发送终止信号`,
      }
    }
  }

  #identity(resume = false): CoreClientIdentity {
    // `version` 是本端插件包版本；数据目录运行版本由 ready.runVersion 单独报告。
    if (!resume) {
      return { kind: this.#options.clientKind, pid: process.pid, version: this.#options.clientVersion }
    }
    if (this.#resume === undefined) this.#resume = this.#readResume()
    return {
      kind: this.#options.clientKind,
      pid: process.pid,
      version: this.#options.clientVersion,
      hostKey: this.#options.identity.hostKey,
      profileKey: this.#options.identity.profileKey,
      label: this.#options.identity.label,
      ...(this.#resume === null ? {} : { resume: this.#resume }),
    }
  }

  #workerEnv(plan: LaunchPlan): NodeJS.ProcessEnv {
    const base = this.#options.env ?? process.env
    return {
      ...base,
      DAILYSCREEN_MARKET_AUTO: plan.marketAuto ? '1' : '0',
      // 未单独保存导入偏好时，沿用目录采用值。新版 Core 优先读取独立设置。
      DAILYSCREEN_MARKET_FETCH_ON_IMPORT: plan.marketAuto ? '1' : '0',
      DAILYSCREEN_RUN_VERSION: plan.version,
      DAILYSCREEN_RUN_DIR: plan.pluginRoot,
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

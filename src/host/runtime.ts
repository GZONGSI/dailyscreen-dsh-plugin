/**
 * 插件运行态：准备结论 + worker 客户端的组合面，路由与面板都只看这一层。
 *
 * 这里刻意把"准备失败"当成正常状态返回（不抛给宿主）：
 * 没装 Python 时用户仍然能看到具体原因和下一步，普通 DSH 会话完全不受影响。
 * @module host/runtime
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Readable } from 'node:stream'

import {
  MAX_SOURCE_BYTES,
  PLUGIN_ID,
  type CoreRecoverRequest,
  type ExecuteResponse,
  type PendingOperationView,
  type ReceiptResponse,
  type SourceKind,
  type StagingResponse,
  type StatusPayload,
  type WorkerRuntime,
} from '../contracts/api.ts'
import type { CollaborationConflict } from '../contracts/collaboration.ts'
import { isRecord, type Actor, type Command, type ExecuteResult, type JsonObject } from '../contracts/protocol.ts'
import { CoreClient, CoreClientError } from './core-client.ts'
import { resolveHostIdentity } from './identity.ts'
import type { CoreProcessSpawner } from './launcher.ts'
import { PendingStore, isDurableCommand, type PendingRecord } from './pending-store.ts'
import { type CheckRunner, type Preparation, prepare } from './preparation.ts'
import type { SubprocessService } from './subprocess.ts'

/** 插件配置（来自 `cordis.patch.yml` 的 `config`）。 */
export interface PluginConfig {
  /** 显式数据目录；缺省用 `<DSH_HOME>/dailyscreen`。 */
  dataDir?: string
  /** 显式 Python 解释器；缺省按 DAILYSCREEN_PYTHON → 隔离 venv → PATH 解析。 */
  python?: string
  /** 自动补取；缺省关闭。生产包在 `cordis.patch.yml` 中启用。 */
  marketAuto?: boolean
  /** 固定行情来源文件；隔离验收用。 */
  marketFixture?: string
}

/** 运行态构造参数。 */
export interface PluginRuntimeOptions {
  pluginRoot: string
  version: string
  config?: PluginConfig
  subprocess: SubprocessService
  /** Core 进程启动器注入点；测试可替换，默认 detached 启动。 */
  spawn?: CoreProcessSpawner
  env?: NodeJS.ProcessEnv
  home?: string
  /** 宿主注入的 `profileContext`；用于解析跨端稳定的 Profile 身份。 */
  profile?: unknown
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
  /** 本端 Profile 身份；同一 Profile 内稳定，跨 DSH Home/Profile 隔离。 */
  readonly identity: ReturnType<typeof resolveHostIdentity>
  #preparation: Preparation | null = null
  #preparing: Promise<Preparation> | null = null
  #client: CoreClient | null = null
  #pending: PendingStore | null = null
  readonly #sendingPending = new Set<string>()
  #disposed = false
  #disposing: Promise<void> | null = null
  readonly #checks = new Set<ReturnType<SubprocessService['spawn']>>()

  constructor(options: PluginRuntimeOptions) {
    this.#options = options
    this.identity = resolveHostIdentity({
      profile: options.profile,
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.home === undefined ? {} : { home: options.home }),
    })
  }

  /** 当前数据目录（准备后可知）。 */
  get dataDir(): string | null {
    return this.#preparation?.dataDir ?? null
  }

  /** worker 是否已握手就绪；只读快照，不触发准备/启动。 */
  get workerReady(): boolean {
    return this.#client?.runtime.phase === 'ready'
  }

  /** 自动补取是否启用：显式环境变量优先，其次插件配置，默认关闭。 */
  #marketAuto(): boolean {
    const raw = (this.#options.env ?? process.env).DAILYSCREEN_MARKET_AUTO
    if (raw === '0' || raw === 'false') return false
    if (raw === '1' || raw === 'true') return true
    return this.#options.config?.marketAuto === true
  }

  /** 固定行情来源：显式环境变量优先（隔离验收），其次插件配置。 */
  #marketFixture(): string | undefined {
    const raw = (this.#options.env ?? process.env).DAILYSCREEN_MARKET_FIXTURE
    if (raw !== undefined && raw !== '') return raw
    return this.#options.config?.marketFixture
  }

  /**
   * 自动补取启用时，插件加载即准备并启动 worker（不必先打开工作台）。
   * 启动失败只记日志：状态页仍会给出具体原因与重试入口。
   */
  async startForAutoUpdate(): Promise<void> {
    if (!this.#marketAuto()) return
    try {
      await this.#readyClient()
    } catch (error) {
      this.#log(`自动补取启动准备失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** 只读状态：准备结论 + worker 运行态。不会因准备失败而抛错。 */
  async status(): Promise<StatusPayload> {
    const preparation = await this.prepare()
    const client = this.#client
    return {
      plugin: { name: PLUGIN_ID, version: this.#options.version },
      ready: preparation.ready,
      now: this.#now(),
      isolation: {
        hostPid: process.pid,
        dshHome: preparation.dshHome,
        dataDir: preparation.dataDir,
        hostKey: this.identity.hostKey,
        profileKey: this.identity.profileKey,
        profileLabel: this.identity.label,
      },
      python: preparation.python,
      worker: client?.runtime ?? EMPTY_WORKER,
      protocol: client?.protocol ?? null,
    }
  }

  /**
   * 一次真实跨进程调用：`smoke.echo` 之类的命令由面板触发。
   * 调用方必须自带 `requestId`——换身份重试等于重复写入。
   */
  async execute(body: unknown, actor: Actor): Promise<ExecuteResponse> {
    const parsed = readExecute(body)
    if (parsed.command.name === 'collaboration.session.claim' || parsed.command.name === 'collaboration.native-hold.settle') {
      throw new CoreClientError('unknown-command', '此操作由协作宿主核验并回报')
    }
    const client = await this.#readyClient()
    const pending = await this.#pendingStore()
    let record: ReturnType<PendingStore['record']>
    try {
      if (pending === null && isDurableCommand(parsed.command.name)) throw new Error('数据目录尚未就绪')
      record = pending?.record(parsed.requestId, parsed.command) ?? 'untracked'
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new CoreClientError('write-failed', `保存待核对请求失败，本次请求尚未发出：${reason}`)
    }
    if (record === 'conflict') {
      // 已受理导入以原件内容为身份。同内容重传会得到新暂存引用，由 Core 核对摘要。
      const original = pending?.get(parsed.requestId)
      const canCheckImport = parsed.command.name === 'import.submit' && original?.commandName === 'import.submit'
      const accepted = canCheckImport && (await client.read('request.status', { requestId: parsed.requestId })).known === true
      if (!accepted) {
        throw new CoreClientError('request-conflict', '该 requestId 已用于另一条待核对操作，请沿用原载荷或新建请求')
      }
      record = 'existing'
    }
    const tracked = record !== 'untracked'
    if (tracked) {
      if (this.#sendingPending.has(parsed.requestId)) {
        throw new CoreClientError('busy', '该请求仍在处理中，请稍后按原请求核对')
      }
      this.#sendingPending.add(parsed.requestId)
    }
    try {
      const result = await client.execute({ requestId: parsed.requestId, actor, command: parsed.command })
      // 拿到结果也不在这里删记录：HTTP 应答可能还没到页面。浏览器确认已收到后
      // 调 `/pending/ack` 再清理；页面此刻断开时，重开后仍能按原 requestId 找回。
      return {
        ok: true,
        ...(tracked ? { pendingAck: true as const } : {}),
        requestId: result.requestId,
        status: result.status,
        receipt: result.receipt,
        result: result.result,
        ...(result.conflict === undefined
          ? {}
          : { conflict: result.conflict as unknown as CollaborationConflict }),
      }
    } catch (error) {
      // 服务端已经看过并明确拒绝：这次结果确定，不再留在待核对列表里。
      if (record === 'created' && error instanceof CoreClientError && DEFINITIVE_WRITE_ERRORS.has(error.code)) {
        pending?.remove(parsed.requestId)
      }
      throw error
    } finally {
      if (tracked) this.#sendingPending.delete(parsed.requestId)
    }
  }

  /** 浏览器已收到本次应答：确认后清理本端的待核对记录。 */
  async ackPending(requestId: string): Promise<void> {
    const store = await this.#pendingStore()
    if (!this.#sendingPending.has(requestId)) store?.remove(requestId)
  }

  /** 当前宿主的待核对操作；逐条按回执/受理记录核对后再返回。 */
  async pendingOperations(): Promise<PendingOperationView[]> {
    const store = await this.#pendingStore()
    if (store === null) return []
    const records = store.list()
    if (records.length === 0) return []
    const client = await this.#readyClient().catch(() => null)
    const items: PendingOperationView[] = []
    for (const record of records) {
      items.push(client?.runtime.phase === 'ready'
        ? await this.#pendingView(client, record)
        : { ...record, status: 'unavailable', known: false })
    }
    return items
  }

  /** 按原 requestId 重试一条待核对操作；相同载荷不会重复产生业务事实。 */
  async retryPending(requestId: string, actor: Actor): Promise<ExecuteResponse> {
    const store = await this.#pendingStore()
    const record = store?.get(requestId) ?? null
    if (record === null) {
      throw new CoreClientError('pending-not-found', '没有这条待核对操作；可能已经在另一端处理或已清理')
    }
    return this.execute(
      { requestId: record.requestId, command: { name: record.commandName, input: record.input } },
      actor,
    )
  }

  /** 用户确认不再需要后清理一条待核对记录；不改变 Core 里已经提交的事实。 */
  async dismissPending(requestId: string): Promise<void> {
    const store = await this.#pendingStore()
    store?.remove(requestId)
  }

  async #pendingStore(): Promise<PendingStore | null> {
    if (this.#pending !== null) return this.#pending
    const preparation = await this.prepare()
    if (!preparation.ready || preparation.dataDir === null) return null
    this.#pending = new PendingStore({
      dataDir: preparation.dataDir,
      hostKey: this.identity.hostKey,
      label: this.identity.label,
      ...(this.#options.now === undefined ? {} : { now: this.#options.now }),
    })
    return this.#pending
  }

  async #pendingView(client: CoreClient, record: PendingRecord): Promise<PendingOperationView> {
    try {
      const status = await client.read('request.status', { requestId: record.requestId })
      return {
        ...record,
        status: typeof status.state === 'string' ? status.state : 'unknown',
        known: status.known === true,
      }
    } catch (error) {
      if (!(error instanceof CoreClientError) || error.code !== 'unknown-read-kind') {
        return { ...record, status: 'unavailable', known: false }
      }
    }
    try {
      await client.receipt(record.requestId)
      return { ...record, status: 'committed', known: true }
    } catch (error) {
      return {
        ...record,
        status: error instanceof CoreClientError && error.code === 'receipt-not-found' ? 'unknown' : 'unavailable',
        known: false,
      }
    }
  }

  /**
   * 协作 Adapter 的原样命令通道：错误码原样抛出，由 Adapter 映射成工具/路由结果。
   * 与 `execute` 的区别只是不解析 HTTP 请求体、不把结果包装成面板响应。
   */
  async command(input: { requestId: string; actor: Actor; command: Command }): Promise<ExecuteResult & { pendingAck?: true }> {
    if (input.command.name === 'collaboration.deliver') {
      const { requestId, status, receipt, result, pendingAck } = await this.execute(input, input.actor)
      return { requestId, status, receipt, result, ...(pendingAck === true ? { pendingAck } : {}) }
    }
    const client = await this.#readyClient()
    return client.execute(input)
  }

  /** 按 requestId 读回既存回执。 */
  async receipt(requestId: string): Promise<ReceiptResponse> {
    const client = await this.#readyClient()
    const found = await client.receipt(requestId)
    return { ok: true, receipt: found.receipt, result: found.result }
  }

  /**
   * 写一份上传暂存：只落原始字节，不解析、不发布。
   *
   * 受理时 Core 会把原件复制到自己的 `imports/` 再清掉暂存，所以这里只负责
   * 把文件安全地放进数据目录并给面板一个引用；路径永远由插件生成，不信任文件名。
   * `kind` 是面板声明的来源类型（CSV/文本/XLSX/链接），随引用一起交回，提交时原样声明。
   */
  async stage(name: string, kind: SourceKind, data: Buffer): Promise<StagingResponse> {
    if (data.length > MAX_SOURCE_BYTES) {
      throw new CoreClientError(
        'invalid-input',
        `文件超过 ${MAX_SOURCE_BYTES / (1024 * 1024)}MB 上限，请拆分后再提交`,
      )
    }
    const preparation = await this.prepare()
    this.#assertActive()
    if (!preparation.ready || preparation.dataDir === null) {
      throw new CoreClientError('not-ready', preparation.python.nextStep ?? '运行准备未通过：无法上传文件')
    }
    const directory = join(preparation.dataDir, 'staging')
    await mkdir(directory, { recursive: true })
    await this.#pruneStaging(directory)
    const stagingId = randomUUID().replace(/-/g, '')
    await writeFile(join(directory, stagingId), data)
    return { ok: true, stagingId, name, kind, size: data.length }
  }

  /** 只读查询的薄封装；`kind` 与入参由路由按白名单校验。 */
  async read(kind: string, input?: JsonObject): Promise<JsonObject> {
    const client = await this.#readyClient()
    return client.read(kind, input)
  }

  /** 清掉超过 24 小时仍没人受理的上传暂存。 */
  async #pruneStaging(directory: string): Promise<void> {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000
    try {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (!entry.isFile()) continue
        const path = join(directory, entry.name)
        const info = await stat(path).catch(() => null)
        if (info !== null && info.mtimeMs < cutoff) await unlink(path).catch(() => undefined)
      }
    } catch {
      // 清理只是卫生工作，失败不影响这次上传。
    }
  }

  /** 用户显式重试：清除共享启动失败预算，重新发现/启动 Core。 */
  async retry(): Promise<StatusPayload> {
    this.#assertActive()
    this.#preparation = null
    this.#preparing = null
    const preparation = await this.prepare()
    this.#assertActive()
    if (preparation.ready) {
      const client = this.#ensureClient(preparation)
      if (client !== null) await client.retry()
    }
    return this.status()
  }

  /**
   * 维护入口：按状态报文里的实例 ID 与 PID 终止一个无响应的 Core。
   * 身份不匹配时拒绝；锁仍被持有时不会启动第二个写者。
   */
  async recoverCore(input: CoreRecoverRequest): Promise<StatusPayload> {
    this.#assertActive()
    if (input.action !== 'terminate-unresponsive') {
      throw new CoreClientError('invalid-input', `不支持的维护动作：${String(input.action)}`)
    }
    if (typeof input.instanceId !== 'string' || input.instanceId === '' || !Number.isInteger(input.pid) || input.pid <= 0) {
      throw new CoreClientError('invalid-input', '需要提供实际实例 ID 与 PID')
    }
    const client = this.#client
    if (client === null) throw new CoreClientError('not-ready', '还没有 Core 连接可供维护')
    await client.recoverUnresponsive({ instanceId: input.instanceId, pid: input.pid })
    return this.status()
  }

  /** 准备结论（缓存一次；`retry()` 会清掉缓存）。 */
  async prepare(): Promise<Preparation> {
    this.#assertActive()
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
      if (this.#preparing === task) this.#preparation = preparation
      return preparation
    } finally {
      if (this.#preparing === task) this.#preparing = null
    }
  }

  /** 释放：停 worker、清锁。（幂等） */
  async dispose(): Promise<void> {
    if (this.#disposing !== null) return this.#disposing
    this.#disposed = true
    const client = this.#client
    this.#client = null
    this.#disposing = (async () => {
      const stopping = client?.stop().catch((error: unknown) => {
        this.#log(`停止 worker 失败：${error instanceof Error ? error.message : String(error)}`)
      })
      for (const handle of this.#checks) {
        try { handle.terminate() } catch { /* 退出中的进程仍由 done 核对 */ }
      }
      await Promise.all([...this.#checks].map((handle) => handle.done.catch(() => undefined)))
      await stopping
    })()
    return this.#disposing
  }

  #assertActive(): void {
    if (this.#disposed) throw new CoreClientError('disposed', '插件已停用')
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
      python,
      dataDir,
      pluginRoot: this.#options.pluginRoot,
      runVersion: this.#options.version,
      identity: this.identity,
      marketAuto: this.#marketAuto(),
      marketFixture: this.#marketFixture(),
      ...(this.#options.spawn === undefined ? {} : { spawn: this.#options.spawn }),
      ...(this.#options.env === undefined ? {} : { env: this.#options.env }),
      onLog: (line) => this.#log(line),
      ...(this.#options.now === undefined ? {} : { now: this.#options.now }),
    })
    this.#client = client
    return client
  }

  async #readyClient(): Promise<CoreClient> {
    const preparation = await this.prepare()
    // 准备是异步的：这期间插件可能已经被停用，此时不能再造 worker。
    if (this.#disposed) throw new CoreClientError('disposed', '插件已停用：运行准备期间被取消')
    if (!preparation.ready) {
      throw new CoreClientError(
        'not-ready',
        preparation.python.nextStep ?? '运行准备未通过：请在 DailyScreen 面板查看具体原因',
      )
    }
    const client = this.#ensureClient(preparation)
    if (client === null) throw new CoreClientError('not-ready', '缺少数据目录或可用的 Python 解释器')
    // 失败状态由 CoreClient 给出可操作原因；这里不替它自动重试。
    await client.start()
    if (this.#disposed) {
      // 启动也是异步的：停用先到就把刚建立的连接收掉，别让它留到下一次启用。
      if (this.#client === client) this.#client = null
      await client.stop().catch(() => undefined)
      throw new CoreClientError('disposed', '插件已停用：Core 连接过程中被取消')
    }
    return client
  }

  /** 用宿主 subprocess 服务跑 `python -m dailyscreen_plugin --check`。 */
  #checkRunner(): CheckRunner {
    return async ({ argv, cwd, env }) => {
      this.#assertActive()
      const handle = this.#options.subprocess.spawn({
        argv,
        cwd,
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
        graceMs: 2_000,
        env: { ...env, PYTHONIOENCODING: 'utf-8' },
      })
      this.#checks.add(handle)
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
        this.#checks.delete(handle)
      }
    }
  }
}

/** 结果已确定、不需要继续保留待核对记录的失败码。 */
const DEFINITIVE_WRITE_ERRORS = new Set([
  'invalid-input',
  'invalid-request-id',
  'invalid-command',
  'unknown-command',
  'request-conflict',
  'state-conflict',
  'not-found',
  'staging-missing',
  'session-held',
  'session-not-linked',
  'session-not-owned',
  'session-ambiguous',
  'out-of-scope',
  'core-closing',
  'core-draining',
  'busy',
])

/** 校验并收敛 `execute` 的业务入参；`requestId` 由调用方提供，缺了就拒绝。 */
function readExecute(body: unknown): { requestId: string; command: { name: string; input?: JsonObject } } {
  if (!isRecord(body)) throw new CoreClientError('invalid-input', '请求体必须是 JSON 对象')
  const requestId = body.requestId
  if (typeof requestId !== 'string' || requestId.trim() === '') {
    throw new CoreClientError('invalid-request-id', 'requestId 必须是非空字符串（调用方提供，宿主不会代造）')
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

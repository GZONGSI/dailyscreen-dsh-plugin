/**
 * 插件运行态：准备结论 + worker 客户端的组合面，路由与面板都只看这一层。
 *
 * 这里刻意把"准备失败"当成正常状态返回（不抛给宿主）：
 * 没装 Python 时用户仍然能看到具体原因和下一步，普通 DSH 会话完全不受影响。
 * @module host/runtime
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmSync } from 'node:fs'
import { readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Readable } from 'node:stream'

import {
  MAX_SOURCE_BYTES,
  PLUGIN_ID,
  type CoreRecoverRequest,
  type ExecuteResponse,
  type MaintenanceView,
  type PendingOperationView,
  type ReceiptResponse,
  type RunVersionView,
  type RuntimeView,
  type SharedConfigView,
  type SourceKind,
  type StagingResponse,
  type StatusPayload,
  type WorkerRuntime,
} from '../contracts/api.ts'
import type { CollaborationConflict } from '../contracts/collaboration.ts'
import { isRecord, type Actor, type Command, type ExecuteResult, type JsonObject } from '../contracts/protocol.ts'
import { newerCore, type LaunchPlan, type MaintenanceState, type RunVersionEntry } from '../contracts/runtime.ts'
import { CoreClient, CoreClientError } from './core-client.ts'
import { isProcessAlive, readCoreEndpoint, readCoreLock } from './core-files.ts'
import { resolveHostIdentity } from './identity.ts'
import type { CoreProcessSpawner } from './launcher.ts'
import { PendingStore, isDurableCommand, type PendingRecord } from './pending-store.ts'
import { type CheckRunner, type Preparation, prepare, resolveDataDir } from './preparation.ts'
import {
  backupAvailable,
  adoptSharedConfig,
  launchPlanFor,
  prepareRunVersion,
  readRuntimeRecord,
  registerConfigClaim,
  sharedConfigDecision,
  updateRuntimeRecord,
  withRuntimeLock,
} from './run-versions.ts'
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

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 等旧 Core 真正退出再重连：交班后短时间内它仍在结算，不能接回旧实例。 */
async function waitForPidGone(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return !isProcessAlive(pid)
}

function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code
  }
  return 'runtime-unavailable'
}

/** 维护记录投影：备份位置与失败原因都原样交给面板。 */
function maintenanceViewOf(state: MaintenanceState | null): MaintenanceView | null {
  if (state === null) return null
  const view: MaintenanceView = {
    phase: state.phase,
    backupDir: state.backupDir ?? null,
    backupAvailable: backupAvailable(state.backupDir),
  }
  if (typeof state.reason === 'string') view.reason = state.reason
  if (typeof state.source?.version === 'string') view.sourceVersion = state.source.version
  if (typeof state.target?.version === 'string') view.targetVersion = state.target.version
  if (state.resumeBoundary !== undefined && state.resumeBoundary !== null) {
    view.resumeBoundary = {
      at: state.resumeBoundary.at,
      version: state.resumeBoundary.version,
      schemaVersion: state.resumeBoundary.schemaVersion,
      receipts: state.resumeBoundary.receipts,
      instanceId: state.resumeBoundary.instanceId,
    }
  }
  if (state.failure !== undefined && state.failure !== null) view.failure = { ...state.failure }
  if (state.rollback !== undefined && state.rollback !== null) view.rollback = { ...state.rollback }
  if (typeof state.updatedAt === 'string') view.updatedAt = state.updatedAt
  return view
}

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
  /** 本端准备出来的运行版本（候选）；启动计划由数据目录运行记录决定。 */
  #runVersion: RunVersionEntry | null = null
  /** 运行版本准备或启动计划解析失败的原因；不阻塞普通 DSH 会话。 */
  #runVersionProblem: { code: string; message: string } | null = null
  #client: CoreClient | null = null
  #pending: PendingStore | null = null
  #switching = false
  #upgradeTimer?: ReturnType<typeof setTimeout>
  #upgradeTask: Promise<void> | null = null
  #upgradeNotice?: string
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

  get pluginRoot(): string { return this.#options.pluginRoot }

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
    const dataDir = resolveDataDir(this.#options.config?.dataDir, this.#options.env, this.#options.home)
    if (dataDir === null) return
    try {
      this.#pending ??= this.#openPendingStore(dataDir)
      const { decision } = registerConfigClaim(dataDir, this.identity.hostKey, this.#marketAuto(), this.#options.now)
      await this.#autoUpgrade(dataDir)
      if (decision.marketAuto === true && !decision.decisionRequired) {
        await this.#readyClient()
      }
    } catch (error) {
      this.#log(`自动补取启动准备失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** 只在加载和延后重试时检查。普通读写与重连不会反复发起维护。 */
  #autoUpgrade(dataDir: string): Promise<void> {
    this.#upgradeTask ??= this.#attemptUpgrade(dataDir).finally(() => { this.#upgradeTask = null })
    return this.#upgradeTask
  }

  async #attemptUpgrade(dataDir: string): Promise<void> {
    if (this.#disposed || this.#switching) return
    clearTimeout(this.#upgradeTimer)
    this.#upgradeTimer = undefined
    this.#upgradeNotice = undefined
    try {
      const { current } = readRuntimeRecord(dataDir)
      if (!current || !newerCore(this.#options.version, current.version)) return
      await this.prepare()
      const candidate = this.#runVersion
      if (!candidate || this.#disposed) return
      const record = readRuntimeRecord(dataDir)
      const active = record.current
      if (!active || !newerCore(candidate.version, active.version)) return
      if (candidate.digest && candidate.digest === record.versions[active.version]?.digest) return
      const state = record.maintenance
      if (state && state.phase !== 'resumed' && state.target?.version === candidate.version &&
          (state.phase === 'failed' || state.phase === 'rolled-back')) {
        this.#upgradeNotice = '上次升级未完成，已暂停重试该版本。请检查维护记录并更新插件。'
        return
      }
      if (state && !['resumed', 'failed', 'rolled-back'].includes(state.phase)) {
        throw new CoreClientError('maintenance-busy', '另一端正在维护')
      }
      if (state?.reason === 'user' && state.source && newerCore(state.source.version, active.version)
          && !newerCore(candidate.version, state.source.version)) {
        this.#upgradeNotice = '已保留手动回退的运行版本。'
        return
      }
      if (this.#switching) return
      this.#upgradeNotice = '正在检查在线宿主并自动升级 Core。'
      await this.#runSwitch(candidate.version, true)
      this.#upgradeNotice = undefined
    } catch (error) {
      if (this.#disposed) return
      const retry = ['maintenance-busy', 'maintenance-incompatible'].includes(errorCode(error))
      this.#upgradeNotice = messageOf(error) + (retry ? '。稍后自动重试。' : '。请检查运行与诊断中的故障信息。')
      this.#log(this.#upgradeNotice)
      if (retry) {
        this.#upgradeTimer = setTimeout(() => void this.#autoUpgrade(dataDir), 15_000)
        this.#upgradeTimer.unref()
      }
    }
  }

  /** 只读状态：准备结论 + worker 运行态。不会因准备失败而抛错。 */
  async status(): Promise<StatusPayload> {
    const preparation = await this.prepare()
    const worker = this.#client?.runtime ?? EMPTY_WORKER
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
      worker,
      protocol: this.#client?.protocol ?? null,
      runtime: this.#runtimeView(worker),
    }
  }

  /**
   * 一次真实跨进程调用：`smoke.echo` 之类的命令由面板触发。
   * 调用方必须自带 `requestId`——换身份重试等于重复写入。
   */
  async execute(body: unknown, actor: Actor): Promise<ExecuteResponse> {
    const parsed = readExecute(body)
    if (parsed.command.name.startsWith('business.') || parsed.command.name === 'settings.update' || parsed.command.name === 'collaboration.native-hold.settle') {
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
    this.#pending ??= this.#openPendingStore(preparation.dataDir)
    return this.#pending
  }

  #openPendingStore(dataDir: string): PendingStore {
    return new PendingStore({
      dataDir,
      hostKey: this.identity.hostKey,
      label: this.identity.label,
      ...(this.#options.now === undefined ? {} : { now: this.#options.now }),
    })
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
    await this.#upgradeTask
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
    const dataDir = preparation.dataDir
    const directory = join(dataDir, 'staging')
    const stagingId = randomUUID().replace(/-/g, '')
    const temporary = join(dataDir, `.upload-${stagingId}.tmp`)
    const expired = await this.#expiredStaging(directory)
    try {
      await writeFile(temporary, data)
      withRuntimeLock(dataDir, () => {
        const phase = readRuntimeRecord(dataDir).maintenance?.phase
        if (phase !== undefined && phase !== 'resumed' && phase !== 'rolled-back') {
          throw new CoreClientError('maintenance-frozen', '数据目录正在维护，恢复接单后可重新上传')
        }
        mkdirSync(directory, { recursive: true })
        renameSync(temporary, join(directory, stagingId))
        for (const file of expired) {
          try { rmSync(file, { force: true }) } catch { /* 暂存清理失败不影响上传 */ }
        }
      })
    } finally {
      await unlink(temporary).catch(() => undefined)
    }
    return { ok: true, stagingId, name, kind, size: data.length }
  }

  /** 只读查询的薄封装；`kind` 与入参由路由按白名单校验。 */
  async read(kind: string, input?: JsonObject): Promise<JsonObject> {
    const client = await this.#readyClient()
    return client.read(kind, input)
  }

  async manageData(input: JsonObject): Promise<JsonObject> {
    if (this.#switching) throw new CoreClientError('maintenance-busy', '正在切换版本')
    const client = await this.#readyClient()
    return client.maintenance('data-management', { ...input, owner: true })
  }

  async withNativeEffect<T>(effect: () => Promise<T>): Promise<T> {
    const client = await this.#readyClient()
    return client.withNativeEffect(effect)
  }

  /** 清掉超过 24 小时仍没人受理的上传暂存。 */
  async #expiredStaging(directory: string): Promise<string[]> {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000
    const expired: string[] = []
    try {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (!entry.isFile()) continue
        const path = join(directory, entry.name)
        const info = await stat(path).catch(() => null)
        if (info !== null && info.mtimeMs < cutoff) expired.push(path)
      }
    } catch {
      // 清理只是卫生工作，失败不影响这次上传。
    }
    return expired
  }

  /** 用户显式重试：清除共享启动失败预算，重新准备运行版本并连接/启动 Core。 */
  async retry(): Promise<StatusPayload> {
    await this.#upgradeTask
    this.#assertActive()
    this.#preparation = null
    this.#preparing = null
    this.#runVersion = null
    this.#runVersionProblem = null
    const preparation = await this.prepare()
    this.#assertActive()
    if (preparation.ready) {
      const client = this.#ensureClient(preparation)
      if (client !== null) await client.retry()
    }
    return this.status()
  }

  /** 只接受用户确认过的上一版。状态变化时不得取消正在排队的自动升级。 */
  async rollbackUpgrade(expectedVersion: string): Promise<StatusPayload> {
    if (this.#runtimeView().recoveryVersion !== expectedVersion) {
      throw new CoreClientError('state-conflict', '当前没有可回退的自动升级故障，请刷新运行状态。')
    }
    return this.#runSwitch(expectedVersion, false)
  }

  async #runSwitch(targetVersion: string, automatic: boolean): Promise<StatusPayload> {
    if (this.#switching) throw new CoreClientError('maintenance-busy', '本端已有一个维护切换正在进行')
    clearTimeout(this.#upgradeTimer)
    this.#upgradeTimer = undefined
    if (!automatic) this.#upgradeNotice = undefined
    this.#switching = true
    try {
      return await this.#switchVersion(targetVersion, automatic)
    } finally {
      this.#switching = false
    }
  }

  async #switchVersion(targetVersion: string, automatic: boolean): Promise<StatusPayload> {
    this.#assertActive()
    const preparation = await this.prepare()
    this.#assertActive()
    if (!preparation.ready || preparation.dataDir === null) {
      throw new CoreClientError('not-ready', preparation.python.nextStep ?? '运行准备未通过：不能切换运行版本')
    }
    if (this.#runVersionProblem !== null) {
      throw new CoreClientError(this.#runVersionProblem.code, this.#runVersionProblem.message)
    }
    const dataDir = preparation.dataDir
    const record = readRuntimeRecord(dataDir)
    const target = record.versions[targetVersion]
    if (target === undefined || !target.ready) {
      throw new CoreClientError(
        'run-version-unavailable',
        `运行版本 ${targetVersion} 还没有准备完整；请先在对应端更新插件包并刷新状态`,
      )
    }
    if (record.current !== null && record.current.version === targetVersion) {
      throw new CoreClientError('state-conflict', `数据目录已经在运行版本 ${targetVersion}`)
    }
    if (!automatic) {
      // failed 状态不接受普通连接，先恢复维护通道，不能绕过冻结和备份。
      if (this.#runtimeView().recoveryVersion !== targetVersion || !this.#client) {
        throw new CoreClientError('state-conflict', '故障状态已变化，请刷新运行状态。')
      }
      await this.#client.retry()
    }
    const client = await this.#connectClient()
    const capabilities = client.capabilities
    if (capabilities.disabled.includes('version-switch')) {
      const available = capabilities.available.length > 0 ? capabilities.available.join('、') : '未知'
      throw new CoreClientError(
        'maintenance-unsupported',
        `运行中的 Core（${client.runtime.runVersion ?? '未知版本'}）不支持维护切换；可用能力 ${available}。` +
          '请先停用两端的旧版插件，等旧 Core 释放数据目录后再启动新版',
      )
    }

    // 先核对在线宿主与目标版本的协议/必需能力，避免冻结后才发现切换不可用。
    const status = await client.maintenance('status')
    if (!automatic && (status.runVersion !== record.current?.version || typeof status.instanceId !== 'string')) {
      throw new CoreClientError('state-conflict', '运行版本已变化，请刷新运行状态。')
    }
    if (automatic) {
      if (status.runVersion !== record.current?.version || typeof status.instanceId !== 'string' ||
          typeof status.runVersion !== 'string' || !newerCore(targetVersion, status.runVersion) ||
          status.frozen || status.pending !== 0) {
        throw new CoreClientError('maintenance-busy', 'Core 正在处理请求或切换实例')
      }
      const market = await client.read('market.status', { stockLimit: 1 })
      // 冻结前连接的仍是来源版本。旧 Core 还可能有已受理的手工队列。
      const legacy = Number(status.schemaVersion) < 40
      const monitoring = await client.read(legacy ? 'monitoring.status' : 'monitoring.daily.signal')
      const last = market.lastRun
      if ((isRecord(last) && (last.status === 'running' || last.status === 'queued')) ||
          monitoring.running || (legacy && Number(monitoring.queued) > 0)) {
        throw new CoreClientError('maintenance-busy', '等待行情或监控任务完成')
      }
      this.#assertActive()
    }
    const rawClients: unknown = status.clients
    const clients = (Array.isArray(rawClients) ? rawClients : [])
      .map((item) => (isRecord(item) ? item : null))
      .filter((item): item is Record<string, unknown> => item !== null)
    const problems: string[] = []
    for (const entry of clients) {
      const label = typeof entry.label === 'string' && entry.label !== '' ? entry.label : '未知宿主'
      if (target.capabilities.includes('runtime-credential')) {
        const supportsRuntimeCredential = Array.isArray(entry.adapterCapabilities)
          ? entry.adapterCapabilities.includes('runtime-credential')
          // Pre-credential Core versions report the Adapter version but not its features.
          : entry.version === this.#options.version
        if (!supportsRuntimeCredential) {
          problems.push(`${label} 需要更新插件才能读取目标 Core 的用户运行凭据`)
          continue
        }
      }
      const protocols = Array.isArray(entry.protocols)
        ? entry.protocols.filter((item): item is number => typeof item === 'number')
        : []
      const required = Array.isArray(entry.requiredCapabilities)
        ? entry.requiredCapabilities.filter((item): item is string => typeof item === 'string')
        : []
      if (protocols.length > 0 && target.protocols.length > 0 && !protocols.some((item) => target.protocols.includes(item))) {
        problems.push(`${label} 只支持协议 ${protocols.join('、')}，目标版本支持 ${target.protocols.join('、')}`)
        continue
      }
      const missing = required.filter((capability) => !target.capabilities.includes(capability))
      if (missing.length > 0) {
        problems.push(`${label} 需要能力 ${missing.join('、')}，目标版本没有声明`)
      }
    }
    if (problems.length > 0) {
      throw new CoreClientError(
        'maintenance-incompatible',
        `目标版本 ${targetVersion} 与在线宿主不兼容：${problems.join('；')}。请先更新或停用对应端，再切换`,
      )
    }

    const targetRef = {
      version: target.version,
      dir: target.dir,
      python: target.python,
      schemaVersion: target.schemaVersion,
    }
    let frozen: JsonObject
    try {
      frozen = await client.maintenance('freeze', { target: targetRef, reason: automatic ? 'auto' : 'user' },
        status.instanceId as string)
    } catch (error) {
      if (['maintenance-busy', 'maintenance-incompatible', 'run-version-unavailable'].includes(errorCode(error))) throw error
      // 冻结帧超时或断线时不能让 Core 留在无人负责的冻结态：重连后补一次 abort，
      // 必要时等旧进程退出并重启原版本。真实原因仍按冻结失败返回给用户。
      await this.#cancelMaintenance(client)
      throw new CoreClientError(
        'maintenance-failed',
        `冻结请求未完成，已尝试取消本次切换：${messageOf(error)}`,
      )
    }
    const owner = isRecord(frozen.owner) ? frozen.owner : null
    if (
      owner !== null &&
      (owner.hostKey !== this.identity.hostKey || owner.profileKey !== this.identity.profileKey)
    ) {
      const label = typeof owner.label === 'string' && owner.label !== '' ? owner.label : '另一端'
      throw new CoreClientError(
        'maintenance-busy',
        `维护冻结由 ${label} 发起；请由发起端继续，或等它断开后再试`,
      )
    }
    const writersStopped =
      frozen.monitoringStopped === true &&
      frozen.marketStopped === true &&
      frozen.collaborationStopped === true
    if (!writersStopped) {
      await this.#cancelMaintenance(client)
      throw new CoreClientError(
        'maintenance-failed',
        '行情、监控或协作结算线程未在期限内停止，本次切换已取消；业务写入已恢复，后台任务在重启后恢复。请查看诊断日志后重试',
      )
    }
    // 冻结帧只负责停止后台写入，不阻塞等待已受理请求结算；这里按 status.pending
    // 轮询，避免冻结请求本身等到宿主请求超时，留下没有发起端的冻结。
    const settled = await this.#waitMaintenanceSettled(client, frozen)
    if (!settled) {
      await this.#cancelMaintenance(client)
      throw new CoreClientError(
        'maintenance-failed',
        '已受理工作未在期限内结算，本次切换已取消；业务写入已恢复。请稍后重试',
      )
    }
    try {
      await client.maintenance('backup')
    } catch (error) {
      // 备份失败：没有交班，中止并恢复写入；维护记录保留失败原因与备份位置。
      await this.#cancelMaintenance(client)
      throw new CoreClientError(
        'maintenance-failed',
        `取得一致备份失败，本次切换已取消：${messageOf(error)}。业务写入已恢复`,
      )
    }
    const handoverPid = client.runtime.pid
    try {
      await client.maintenance('handover')
    } catch (error) {
      const state = readRuntimeRecord(dataDir).maintenance
      if (state?.target?.version !== targetVersion ||
          !['handover', 'migrating', 'self-checking', 'resumed'].includes(state.phase)) {
        await this.#cancelMaintenance(client)
        throw error
      }
    }

    // 交班后旧实例退出；候选取得同一把锁迁移、自检并写下恢复接单边界。
    // 先断开本端并等旧进程真正退出，避免重连窗口里又接回仍会收尾的旧实例。
    await client.stop()
    if (typeof handoverPid === 'number') await waitForPidGone(handoverPid, 120_000)
    this.#assertActive()
    await client.retry({ readyTimeoutMs: 120_000 })
    const after = readRuntimeRecord(dataDir)
    if (after.current === null || after.current.version !== targetVersion) {
      const state = after.maintenance
      const detail =
        state?.failure !== undefined && state.failure !== null
          ? `失败阶段 ${state.failure.stage}：${state.failure.message}；备份在 ${state.backupDir ?? '未取得'}`
          : `当前版本仍为 ${after.current?.version ?? '未记录'}，维护阶段 ${state?.phase ?? '无'}`
      throw new CoreClientError('maintenance-failed', `切换未完成：${detail}。可用「重新准备并重试」回到原版本`)
    }
    return this.status()
  }

  /** 冻结后轮询已受理请求是否结算；不把 30s 结算期限压进一次冻结请求。 */
  async #waitMaintenanceSettled(
    client: CoreClient,
    frozen: JsonObject,
    timeoutMs = 30_000,
  ): Promise<boolean> {
    if (frozen.settled === true) return true
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      const status = await client.maintenance('status').catch(() => null)
      if (status !== null && status.pending === 0) return true
    }
    return false
  }

  /**
   * 取消本次维护：先尝试原地中止；Core 报告后台线程停不下来时，等旧进程退出后
   * 重启原版本。任何失败都只记日志，真正原因仍由调用方返回给用户。
   */
  async #cancelMaintenance(client: CoreClient): Promise<void> {
    const pid = client.runtime.pid
    try {
      const result = await client.maintenance('abort')
      if (result.restartRequired !== true) {
        // 冻结期间的握手没有登记 Profile 身份；Core 恢复后会关闭这条连接。
        // 主动重连一次，让后续协作与业务继续使用带身份的连接。
        await client.retry({ readyTimeoutMs: 120_000 }).catch((error: unknown) => {
          this.#log(`取消维护后重连失败：${messageOf(error)}`)
        })
        return
      }
      await client.stop().catch(() => undefined)
      if (typeof pid === 'number') await waitForPidGone(pid, 60_000)
      await client.retry({ readyTimeoutMs: 120_000 })
    } catch (error) {
      if (errorCode(error) === 'maintenance-busy') {
        // 另一个在线发起端仍在维护：不能为了“取消”而重启/打断它的冻结。
        this.#log(`维护由另一端持有，未执行重启：${messageOf(error)}`)
        return
      }
      this.#log(`取消维护切换失败：${messageOf(error)}；尝试重启原版本`)
      await client.retry({ readyTimeoutMs: 120_000 }).catch((retryError: unknown) => {
        this.#log(`取消维护后重启原版本失败：${messageOf(retryError)}`)
      })
    }
  }

  /** 确认目录级行情自动补取采用值；之后两端启动与重连都用它。 */
  async adoptDirectoryConfig(marketAuto: boolean, expected?: boolean): Promise<StatusPayload> {
    this.#assertActive()
    const preparation = await this.prepare()
    this.#assertActive()
    if (preparation.dataDir === null) {
      throw new CoreClientError('not-ready', preparation.python.nextStep ?? '运行准备未通过：没有可用的数据目录')
    }
    adoptSharedConfig(preparation.dataDir, marketAuto, this.identity.hostKey, this.#options.now, expected)
    // 正常设置变更由运行中的 Core 定时读取，不打断会话和共用更新。
    if (expected !== undefined) return this.status()
    // 之前的启动可能因配置未确认停在 failed；用户已明确采用值，清除该失败并重连。
    const client = this.#client
    if (client !== null) await client.retry().catch(() => undefined)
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
    const prepared = task.then(async (preparation) => {
      if (preparation.ready && preparation.dataDir !== null && preparation.python.executable !== null) {
        await this.#prepareRuntime(preparation)
      }
      return preparation
    })
    this.#preparing = prepared
    try {
      const preparation = await prepared
      if (this.#preparing === prepared) this.#preparation = preparation
      return preparation
    } finally {
      if (this.#preparing === prepared) this.#preparing = null
    }
  }

  /**
   * 准备本端可选的运行版本并登记目录配置主张。
   *
   * 只把完整文件复制进数据目录的版本目录并跑一次候选自检；失败时不阻止普通
   * 会话和准备页面，而是把原因留在 `runtime.problem`，由诊断页给出下一步。
   */
  async #prepareRuntime(preparation: Preparation): Promise<void> {
    const dataDir = preparation.dataDir
    const python = preparation.python.executable
    if (dataDir === null || python === null) return
    this.#runVersionProblem = null
    try {
      registerConfigClaim(dataDir, this.identity.hostKey, this.#marketAuto(), this.#options.now)
    } catch (error) {
      this.#runVersionProblem = {
        code: 'config-unconfirmed',
        message: `无法登记目录级配置主张：${messageOf(error)}`,
      }
      return
    }
    try {
      this.#runVersion = await prepareRunVersion({
        pluginRoot: this.#options.pluginRoot,
        dataDir,
        version: this.#options.version,
        python,
        runCheck: this.#checkRunner(),
        ...(this.#options.env === undefined ? {} : { env: this.#options.env }),
        ...(this.#options.now === undefined ? {} : { now: this.#options.now }),
        onLog: (line) => this.#log(line),
      })
    } catch (error) {
      const code = typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : 'run-version-unavailable'
      this.#runVersion = null
      this.#runVersionProblem = { code, message: messageOf(error) }
      this.#log(`运行版本 ${this.#options.version} 准备未完成：${messageOf(error)}`)
    }
  }

  /** 释放：停 worker、清锁。（幂等） */
  async dispose(): Promise<void> {
    if (this.#disposing !== null) return this.#disposing
    this.#disposed = true
    clearTimeout(this.#upgradeTimer)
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

  /** 运行版本、维护阶段与目录级配置的只读视图；任何读取失败都变成可见原因。 */
  #runtimeView(worker = this.#client?.runtime): RuntimeView {
    const shared: SharedConfigView = {
      marketAuto: null,
      confirmed: false,
      values: [],
      decisionRequired: false,
      claims: [],
    }
    const view: RuntimeView = {
      hostVersion: this.#options.version,
      // 本端只准备候选版本；数据目录的 current 才决定实际运行版本。
      preparedVersion: this.#runVersion?.version ?? null,
      ...(this.#upgradeNotice ? { upgradeNotice: this.#upgradeNotice } : {}),
      upgradePending: this.#switching || this.#upgradeTimer !== undefined,
      currentVersion: null,
      launch: null,
      versions: [],
      maintenance: null,
      shared,
      legacyLock: false,
      problem: this.#runVersionProblem,
    }
    const dataDir = this.#preparation?.dataDir ?? null
    if (dataDir === null) return view
    const record = readRuntimeRecord(dataDir)
    const decision = sharedConfigDecision(record)
    view.currentVersion = record.current?.version ?? null
    view.shared = {
      marketAuto: decision.marketAuto,
      confirmed: decision.confirmed,
      values: [...decision.values],
      decisionRequired: decision.decisionRequired,
      claims: Object.entries(decision.claims)
        .map(([hostKey, claim]) => ({ hostKey, marketAuto: claim.marketAuto, at: claim.at }))
        .sort((left, right) => left.hostKey.localeCompare(right.hostKey)),
    }
    if (this.#preparation !== null && this.#preparation.python.executable !== null) {
      try {
        const plan = this.#launchPlan(this.#preparation, false)
        view.launch = { version: plan.version, dir: plan.pluginRoot, python: plan.python, mode: plan.mode }
        if (plan.recovery !== undefined && view.problem === null) {
          view.problem = { code: plan.recovery.code, message: plan.recovery.message }
        }
      } catch (error) {
        if (view.problem === null) view.problem = { code: errorCode(error), message: messageOf(error) }
      }
    }
    view.versions = Object.values(record.versions)
      .map((entry) => ({
        version: entry.version,
        ready: entry.ready,
        dir: entry.dir,
        python: entry.python,
        schemaVersion: entry.schemaVersion,
        protocols: [...entry.protocols],
        capabilities: [...entry.capabilities],
        ...(entry.digest === undefined ? {} : { digest: entry.digest }),
        selected: entry.version === view.currentVersion,
      }))
      .sort((left, right) => left.version.localeCompare(right.version))
    view.maintenance = maintenanceViewOf(record.maintenance)
    const last = view.maintenance
    if (worker?.phase === 'failed' && !worker.disabledCapabilities?.includes('version-switch') &&
        !view.problem && last?.reason === 'auto' && last.phase === 'resumed' &&
        last.targetVersion === view.currentVersion && last.sourceVersion &&
        (!worker.runVersion || worker.runVersion === view.currentVersion) &&
        view.versions.some(entry => entry.version === last.sourceVersion && entry.ready && !entry.selected)) {
      view.recoveryVersion = last.sourceVersion
    }
    const lock = readCoreLock(dataDir)
    const endpoint = readCoreEndpoint(dataDir)
    view.legacyLock =
      lock !== null && isProcessAlive(lock.pid) && endpoint === null && view.currentVersion === null
    return view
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
      runVersion: this.#runVersion?.version ?? this.#options.version,
      clientVersion: this.#options.version,
      resolveLaunch: () => this.#launchPlan(preparation, true),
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

  /** 每次启动都按数据目录的运行记录选择版本目录、解释器与目录级配置。 */
  #launchPlan(preparation: Preparation, recover: boolean): LaunchPlan {
    const dataDir = preparation.dataDir
    const python = preparation.python.executable
    if (dataDir === null || python === null) {
      throw new CoreClientError('not-ready', '缺少数据目录或可用的 Python 解释器')
    }
    const fallback = {
      version: this.#options.version,
      pluginRoot: this.#options.pluginRoot,
      python,
      marketAuto: this.#marketAuto(),
    }
    let plan = launchPlanFor(readRuntimeRecord(dataDir), fallback)
    if (recover && plan.recovery !== undefined) {
      // 目标目录/解释器在启动 Python 前就不可用：先把维护阶段推进为失败，候选没有
      // 机会自己登记 failed；随后按原版本启动，让 Core 走备份回退/恢复接单路径。
      try {
        updateRuntimeRecord(dataDir, (recordValue) => {
          plan = launchPlanFor(recordValue, fallback)
          const failure = plan.recovery
          if (failure === undefined) return
          const state: MaintenanceState = { ...(recordValue.maintenance ?? { phase: 'failed' }) }
          state.phase = 'failed'
          state.failure = {
            stage: failure.stage,
            code: failure.code,
            message: failure.message,
            at: this.#now(),
          }
          state.updatedAt = this.#now()
          recordValue.maintenance = state
        })
      } catch (error) {
        throw new CoreClientError(
          'maintenance-failed',
          `无法登记运行版本维护失败：${messageOf(error)}`,
        )
      }
      if (plan.recovery !== undefined) this.#log(
        `目标版本 ${plan.recovery.fromVersion} 启动前不可用（${plan.recovery.code}）：` +
          `已登记维护失败，改按 ${plan.version} 回退`,
      )
    }
    return plan
  }

  async #readyClient(): Promise<CoreClient> {
    // 插件加载与首个业务请求可能同时到达。等本端交班结束再把请求交给新实例。
    await this.#upgradeTask
    return this.#connectClient()
  }

  async #connectClient(): Promise<CoreClient> {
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

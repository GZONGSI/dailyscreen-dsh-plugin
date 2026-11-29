/**
 * 数据目录的运行版本目录与目录级共享配置。
 *
 * 插件包只负责准备候选：把完整 Core 代码与随包静态资源复制成不可变版本目录，
 * 跑一次候选自检，文件齐全且通过后才登记为可选。启动、重连和冷启动都从数据
 * 目录的 `current` 选择版本目录与解释器，因此首启动端更新或卸载插件包后，另一
 * 端仍在运行的 Core 及下一次启动都不依赖那个包。
 *
 * 维护阶段的推进由 Core 写入（切换必须持锁），本模块只读它决定启动计划；目录级
 * 行情自动补取配置由各端登记主张，两端不一致时不按启动顺序决胜，要求用户确认。
 * @module host/run-versions
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import * as path from 'node:path'

import {
  RUNTIME_FILE,
  RUN_VERSION_SCHEMA,
  VERSIONS_DIR,
  type LaunchPlan,
  type MaintenanceState,
  type RunVersionEntry,
  type RuntimeRecord,
  type SharedConfigState,
} from '../contracts/runtime.ts'
import { isRecord } from '../contracts/protocol.ts'
import { isProcessAlive, readCoreLock } from './core-files.ts'
import type { CheckRunner, PythonReport } from './preparation.ts'

/** 运行版本相关的可读失败；路由层按 `code` 映射状态。 */
export class RunVersionError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'RunVersionError'
    this.code = code
  }
}

/** 候选准备需要的输入。 */
export interface PrepareRunVersionOptions {
  pluginRoot: string
  dataDir: string
  version: string
  python: string
  runCheck: CheckRunner
  env?: NodeJS.ProcessEnv
  now?: () => string
  onLog?: (line: string) => void
}

/** 版本目录里必须存在的文件；缺一个就不能用这个版本启动。 */
const REQUIRED_FILES = [
  'python/src/dailyscreen_plugin/__main__.py',
  'python/src/dailyscreen_plugin/core.py',
  'python/src/dailyscreen_plugin/server.py',
  'resources/securities.json',
]

/** 版本清单文件名。 */
export const VERSION_MANIFEST = 'version.json'

function nowIso(now?: () => string): string {
  return now?.() ?? new Date().toISOString()
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function safeVersionName(version: string): string {
  const cleaned = version.replace(/[^0-9A-Za-z._-]/g, '_')
  return cleaned === '' ? 'unknown' : cleaned
}

/** 版本目录绝对路径。 */
export function versionDirFor(dataDir: string, version: string): string {
  return path.join(path.resolve(dataDir), VERSIONS_DIR, safeVersionName(version))
}

/** 运行记录路径。 */
export function runtimePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), RUNTIME_FILE)
}

function emptyShared(): SharedConfigState {
  return { marketAuto: null, confirmed: false, claims: {} }
}

function toNumberArray(value: unknown): number[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is number => typeof item === 'number' && Number.isFinite(item))
}

function toTextArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
}

function toEntry(value: unknown): RunVersionEntry | null {
  if (!isRecord(value) || !isText(value.version) || !isText(value.dir) || !isText(value.python)) return null
  const entry: RunVersionEntry = {
    version: value.version,
    dir: value.dir,
    python: value.python,
    protocols: toNumberArray(value.protocols),
    capabilities: toTextArray(value.capabilities),
    schemaVersion:
      typeof value.schemaVersion === 'number' && Number.isInteger(value.schemaVersion) ? value.schemaVersion : null,
    preparedAt: isText(value.preparedAt) ? value.preparedAt : new Date(0).toISOString(),
    ready: value.ready === true,
  }
  if (isText(value.digest)) entry.digest = value.digest
  if (typeof value.fileCount === 'number' && Number.isInteger(value.fileCount)) entry.fileCount = value.fileCount
  return entry
}

function toMaintenance(value: unknown): MaintenanceState | null {
  if (!isRecord(value) || !isText(value.phase)) return null
  return value as unknown as MaintenanceState
}

function toShared(value: unknown): SharedConfigState {
  const shared = emptyShared()
  if (!isRecord(value)) return shared
  if (typeof value.marketAuto === 'boolean') shared.marketAuto = value.marketAuto
  shared.confirmed = value.confirmed === true
  if (value.autoConfirmed === true) shared.autoConfirmed = true
  if (isText(value.confirmedBy)) shared.confirmedBy = value.confirmedBy
  if (isRecord(value.claims)) {
    for (const [key, claim] of Object.entries(value.claims)) {
      if (!isRecord(claim) || typeof claim.marketAuto !== 'boolean') continue
      shared.claims[key] = {
        marketAuto: claim.marketAuto,
        at: isText(claim.at) ? claim.at : '',
      }
    }
  }
  return shared
}

/** 把磁盘上的任意形状收敛成可安全读写的记录。 */
export function normalizeRecord(raw: unknown, dataDir: string): RuntimeRecord {
  const record: RuntimeRecord = {
    schema: RUN_VERSION_SCHEMA,
    dataDir: path.resolve(dataDir),
    current: null,
    versions: {},
    shared: emptyShared(),
    maintenance: null,
  }
  if (!isRecord(raw)) return record
  if (typeof raw.schema === 'number') record.schema = raw.schema
  if (isText(raw.dataDir)) record.dataDir = raw.dataDir
  if (typeof raw.updatedAt === 'string') record.updatedAt = raw.updatedAt
  const current = toEntry(raw.current)
  if (current !== null) record.current = current
  if (isRecord(raw.versions)) {
    for (const [key, value] of Object.entries(raw.versions)) {
      const entry = toEntry(value)
      if (entry !== null) record.versions[key] = entry
    }
  }
  record.shared = toShared(raw.shared)
  record.maintenance = toMaintenance(raw.maintenance)
  return record
}

// --- 跨进程互斥 -----------------------------------------------------------

/**
 * 运行记录锁目录。
 *
 * 宿主（准备候选、登记目录配置主张）与 Core（确认当前版本、维护阶段）都会
 * 读—改—写整份记录。只做原子替换只能保证文件不撕裂，不能防止两边拿旧快照
 * 互相覆盖，因此所有修改入口先取得跨进程锁：目录由 `mkdir` 原子创建，锁内
 * 再读取最新记录，写回后释放。锁目录带拥有者令牌与时间；崩溃留下的锁按 PID
 * 存活和年龄清理，不会永久占住数据目录。
 */
const RUNTIME_LOCK_DIR = 'core-runtime.lock'
const RUNTIME_LOCK_OWNER = 'owner.json'
const RUNTIME_LOCK_TIMEOUT_MS = 5_000
const RUNTIME_LOCK_STALE_MS = 60_000
const RUNTIME_LOCK_UNOWNED_STALE_MS = 2_000

interface RuntimeLockOwner {
  pid: number
  token: string
  at: string
}

/** 同一进程内已经持有的锁：同步读改写之间没有让出点，可安全重入。 */
const heldRuntimeLocks = new Map<string, { depth: number; token: string }>()

function lockDirFor(dataDir: string): string {
  return path.join(path.resolve(dataDir), RUNTIME_LOCK_DIR)
}

function readLockOwner(lockDir: string): RuntimeLockOwner | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(lockDir, RUNTIME_LOCK_OWNER), 'utf8'))
    if (!isRecord(parsed) || typeof parsed.pid !== 'number' || typeof parsed.token !== 'string') return null
    return {
      pid: parsed.pid,
      token: parsed.token,
      at: typeof parsed.at === 'string' ? parsed.at : new Date(0).toISOString(),
    }
  } catch {
    return null
  }
}

function lockIsStale(lockDir: string, owner: RuntimeLockOwner | null): boolean {
  if (owner === null) {
    try {
      return Date.now() - statSync(lockDir).mtimeMs > RUNTIME_LOCK_UNOWNED_STALE_MS
    } catch {
      return true
    }
  }
  if (owner.pid === process.pid) return false
  if (!isProcessAlive(owner.pid)) return true
  const since = Date.parse(owner.at)
  return Number.isFinite(since) && Date.now() - since > RUNTIME_LOCK_STALE_MS
}

/** 同步等待一小段时间：运行记录写入都是同步 API，不能用异步 sleep。 */
function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

/** 取锁并执行；`action` 内不要再调用会取同一把锁的公开修改入口。 */
export function withRuntimeLock<T>(dataDir: string, action: () => T): T {
  const lockDir = lockDirFor(dataDir)
  const held = heldRuntimeLocks.get(lockDir)
  if (held !== undefined) {
    held.depth += 1
    try {
      return action()
    } finally {
      held.depth -= 1
    }
  }
  const token = `${process.pid}-${randomUUID()}`
  mkdirSync(path.dirname(lockDir), { recursive: true })
  const deadline = Date.now() + RUNTIME_LOCK_TIMEOUT_MS
  for (;;) {
    try {
      mkdirSync(lockDir)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (lockIsStale(lockDir, readLockOwner(lockDir))) {
        const stale = `${lockDir}.stale-${token}`
        try {
          renameSync(lockDir, stale)
          rmSync(stale, { recursive: true, force: true })
        } catch {
          // 另一个进程已经清理或接管；下一轮重新读取拥有者。
        }
        continue
      }
      if (Date.now() >= deadline) {
        throw new RunVersionError(
          'runtime-lock-busy',
          `运行记录正被另一个进程修改（${lockDir}），本次未写入；请稍后重试`,
        )
      }
      sleepSync(20)
    }
  }
  try {
    writeFileSync(
      path.join(lockDir, RUNTIME_LOCK_OWNER),
      JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }),
      'utf8',
    )
  } catch (error) {
    rmSync(lockDir, { recursive: true, force: true })
    throw error
  }
  heldRuntimeLocks.set(lockDir, { depth: 1, token })
  try {
    return action()
  } finally {
    const current = heldRuntimeLocks.get(lockDir)
    if (current !== undefined) heldRuntimeLocks.delete(lockDir)
    // 只有仍持有自己的令牌时才删除；避免误删别的进程刚接管的锁。
    if (readLockOwner(lockDir)?.token === token) {
      rmSync(lockDir, { recursive: true, force: true })
    }
  }
}

/** 读取运行记录；缺失或损坏时返回空记录（不抛错）。 */
export function readRuntimeRecord(dataDir: string): RuntimeRecord {
  try {
    const parsed: unknown = JSON.parse(readFileSync(runtimePath(dataDir), 'utf8'))
    return normalizeRecord(parsed, dataDir)
  } catch {
    return normalizeRecord(null, dataDir)
  }
}

function writeRuntimeRecordUnlocked(dataDir: string, record: RuntimeRecord): void {
  const target = runtimePath(dataDir)
  mkdirSync(path.dirname(target), { recursive: true })
  const payload = {
    ...record,
    schema: RUN_VERSION_SCHEMA,
    dataDir: path.resolve(dataDir),
    updatedAt: new Date().toISOString(),
  }
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(temporary, JSON.stringify(payload, null, 2), 'utf8')
  renameSync(temporary, target)
}

/**
 * 原子写回整份记录。
 *
 * 只用于初始化与测试；正常修改请用 `updateRuntimeRecord`，否则调用方用旧快照
 * 覆盖并发写入时，锁只能防止文件撕裂，不能替它保留别人的字段。
 */
export function writeRuntimeRecord(dataDir: string, record: RuntimeRecord): void {
  withRuntimeLock(dataDir, () => writeRuntimeRecordUnlocked(dataDir, record))
}

/** 读—改—原子写回；读取在锁内完成，不会覆盖并发写入。 */
export function updateRuntimeRecord(
  dataDir: string,
  mutate: (record: RuntimeRecord) => void,
): RuntimeRecord {
  return withRuntimeLock(dataDir, () => {
    const record = readRuntimeRecord(dataDir)
    mutate(record)
    writeRuntimeRecordUnlocked(dataDir, record)
    return record
  })
}

// --- 目录级共享配置 -------------------------------------------------------

/** 尚未确认且两端主张不一致：必须先由用户确认采用值。 */
export interface SharedConfigDecision {
  confirmed: boolean
  marketAuto: boolean | null
  /** 各主张的取值（去重后）；已确认时只有采用值。 */
  values: boolean[]
  /** true 表示需要用户确认，不能直接启动 Core。 */
  decisionRequired: boolean
  claims: SharedConfigState['claims']
}

/** 已确认采用值的视图；调用方保证取值来自用户确认或唯一主张。 */
function confirmedDecision(shared: SharedConfigState, value: boolean): SharedConfigDecision {
  return {
    confirmed: true,
    marketAuto: value,
    values: [value],
    decisionRequired: false,
    claims: shared.claims,
  }
}

/** 当前目录级配置视图；两端主张不一致且尚未经用户确认时要求用户选择。 */
export function sharedConfigDecision(record: RuntimeRecord): SharedConfigDecision {
  const shared = record.shared
  const values = [...new Set(Object.values(shared.claims).map((claim) => claim.marketAuto))]
  const adopted = shared.confirmed && typeof shared.marketAuto === 'boolean' ? shared.marketAuto : null
  // 用户明确确认过就按采用值；自动确认只在一个取值时成立，出现不同主张后要重新确认。
  if (adopted !== null && (shared.autoConfirmed !== true || values.length <= 1)) {
    return confirmedDecision(shared, adopted)
  }
  if (values.length > 1) {
    return {
      confirmed: false,
      marketAuto: null,
      values,
      decisionRequired: true,
      claims: shared.claims,
    }
  }
  if (adopted !== null) return confirmedDecision(shared, adopted)
  return {
    confirmed: false,
    marketAuto: null,
    values,
    decisionRequired: false,
    claims: shared.claims,
  }
}

/** 登记本端的目录配置主张；只有一个取值时自动确认。 */
export function registerConfigClaim(
  dataDir: string,
  hostKey: string,
  marketAuto: boolean,
  now?: () => string,
): { decision: SharedConfigDecision; record: RuntimeRecord } {
  const record = updateRuntimeRecord(dataDir, (value) => {
    value.shared.claims[hostKey] = { marketAuto, at: nowIso(now) }
    const values = new Set(Object.values(value.shared.claims).map((claim) => claim.marketAuto))
    if (values.size > 1) {
      // 先启动的一端不能凭顺序决定日程：撤销自动确认，等用户明确采用值。
      if (value.shared.autoConfirmed === true) {
        value.shared.confirmed = false
        value.shared.marketAuto = null
        delete value.shared.confirmedBy
        value.shared.autoConfirmed = false
      }
      return
    }
    if (!value.shared.confirmed) {
      value.shared.marketAuto = marketAuto
      value.shared.confirmed = true
      value.shared.autoConfirmed = true
      value.shared.confirmedBy = hostKey
    }
  })
  return { decision: sharedConfigDecision(record), record }
}

/** 用户明确确认目录采用值；之后所有启动都用它。 */
export function adoptSharedConfig(
  dataDir: string,
  marketAuto: boolean,
  hostKey: string,
  now?: () => string,
): RuntimeRecord {
  return updateRuntimeRecord(dataDir, (record) => {
    record.shared.marketAuto = marketAuto
    record.shared.confirmed = true
    record.shared.autoConfirmed = false
    record.shared.confirmedBy = hostKey
    record.shared.claims[hostKey] = { marketAuto, at: nowIso(now) }
  })
}

// --- 版本目录准备 ---------------------------------------------------------

function collectFiles(root: string, relative = ''): string[] {
  const directory = path.join(root, relative)
  const found: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === '__pycache__' || entry.name.endsWith('.pyc')) continue
    const next = relative === '' ? entry.name : `${relative}/${entry.name}`
    if (entry.isDirectory()) found.push(...collectFiles(root, next))
    else if (entry.isFile()) found.push(next)
  }
  return found
}

/** 待复制的包内文件：完整 Core 代码与必需的静态资源。 */
export function versionPayloadFiles(pluginRoot: string): string[] {
  const files: string[] = []
  const pythonRoot = path.join(pluginRoot, 'python', 'src')
  if (existsSync(pythonRoot)) {
    for (const relative of collectFiles(pythonRoot)) files.push(`python/src/${relative}`)
  }
  const snapshot = path.join(pluginRoot, 'resources', 'securities.json')
  if (existsSync(snapshot)) files.push('resources/securities.json')
  const pyproject = path.join(pluginRoot, 'python', 'pyproject.toml')
  if (existsSync(pyproject)) files.push('python/pyproject.toml')
  return files
}

function digestOf(root: string, files: string[]): string {
  const hash = createHash('sha256')
  for (const relative of [...files].sort()) {
    hash.update(relative)
    hash.update('\0')
    hash.update(createHash('sha256').update(readFileSync(path.join(root, relative))).digest())
    hash.update('\n')
  }
  return hash.digest('hex')
}

function readManifest(dir: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(dir, VERSION_MANIFEST), 'utf8'))
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** 版本目录是否完整：清单、必需文件与清单摘要都一致才可用。 */
export function versionDirReady(dir: string): boolean {
  const manifest = readManifest(dir)
  if (manifest === null || manifest.ready !== true) return false
  for (const relative of REQUIRED_FILES) {
    if (!existsSync(path.join(dir, relative))) return false
  }
  const files = typeof manifest.digest === 'string' ? versionPayloadFiles(dir) : []
  if (files.length === 0) return false
  if (digestOf(dir, files) !== manifest.digest) return false
  return true
}

function parseCheck(stdout: string): PythonReport | null {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
  const last = lines.at(-1)
  if (last === undefined) return null
  try {
    const value: unknown = JSON.parse(last)
    return isRecord(value) ? (value as unknown as PythonReport) : null
  } catch {
    return null
  }
}

function reportProtocols(report: PythonReport): number[] {
  const declared = (report as PythonReport & { protocols?: unknown }).protocols
  if (Array.isArray(declared)) {
    const values = declared.filter((item): item is number => typeof item === 'number')
    if (values.length > 0) return values
  }
  return typeof report.protocol === 'number' ? [report.protocol] : []
}

function interpreterProblem(python: string): string | null {
  if (!path.isAbsolute(python)) return null
  if (existsSync(python)) return null
  return `记录里的 Python 解释器不存在：${python}`
}

/**
 * 准备一个不可变的运行版本目录，并登记到运行记录。
 *
 * 复制完整 Core 代码与随包证券名单后，用候选目录实际跑一次 `--check`：文件完整、
 * 解释器可用且自检通过才登记 `ready`。同一版本重复准备时按内容摘要复用，不重写
 * 目录；版本号变了但内容相同的包仍各占一个目录，避免运行中的 Core 被替换文件。
 */
export async function prepareRunVersion(options: PrepareRunVersionOptions): Promise<RunVersionEntry> {
  const dataDir = path.resolve(options.dataDir)
  const version = options.version.trim()
  if (version === '') throw new RunVersionError('invalid-input', '插件包没有可用版本号，无法准备运行版本')
  const files = versionPayloadFiles(options.pluginRoot)
  if (files.length === 0) {
    throw new RunVersionError(
      'run-version-unavailable',
      `插件包缺少可复制的 Core 代码：${path.join(options.pluginRoot, 'python', 'src')}`,
    )
  }
  const digest = digestOf(options.pluginRoot, files)
  const finalDir = versionDirFor(dataDir, version)
  const existing = readRuntimeRecord(dataDir).versions[version]
  if (
    existing !== undefined &&
    existing.ready &&
    path.resolve(existing.dir) === path.resolve(finalDir) &&
    existing.digest === digest &&
    versionDirReady(finalDir)
  ) {
    return existing
  }

  // 同名版本目录不允许被悄悄替换：正在运行的 Core 可能还在加载其中的模块。
  // 这里先快速失败给用户；最终判定与发布仍在运行记录锁内重新核对，避免两个候选
  // 同时准备同名版本时后完成者删掉已经发布的目录。
  if (existsSync(finalDir)) {
    const manifest = readManifest(finalDir)
    const existingDigest = manifest !== null && typeof manifest.digest === 'string' ? manifest.digest : null
    if (versionDirReady(finalDir) && existingDigest !== digest) {
      throw new RunVersionError(
        'run-version-unavailable',
        `运行版本 ${version} 已有内容不同的完整目录；请提升插件包版本号后再准备候选，不能替换正在使用的运行文件`,
      )
    }
    const lock = readCoreLock(dataDir)
    if (lock !== null && isProcessAlive(lock.pid)) {
      throw new RunVersionError(
        'run-version-unavailable',
        `运行版本 ${version} 的目录不完整，且数据目录正由 Core（pid ${lock.pid}）使用；请先停用它再重新准备`,
      )
    }
  }

  mkdirSync(path.dirname(finalDir), { recursive: true })
  const staging = `${finalDir}.tmp-${process.pid}-${Date.now()}`
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { recursive: true })
  try {
    for (const relative of files) {
      const destination = path.join(staging, relative)
      mkdirSync(path.dirname(destination), { recursive: true })
      copyFileSync(path.join(options.pluginRoot, relative), destination)
    }
    const modulePath = path.join(staging, 'python', 'src')
    const checkEnv: NodeJS.ProcessEnv = {
      ...(options.env ?? process.env),
      PYTHONIOENCODING: 'utf-8',
      PYTHONPATH: modulePath,
    }
    let stdout = ''
    let stderr = ''
    try {
      const outcome = await options.runCheck({
        argv: [options.python, '-m', 'dailyscreen_plugin', '--check', '--data-dir', dataDir],
        cwd: staging,
        env: checkEnv,
      })
      stdout = outcome.stdout
      stderr = outcome.stderr
    } catch (error) {
      throw new RunVersionError(
        'run-version-unavailable',
        `候选版本自检无法运行：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const report = parseCheck(stdout)
    if (report === null) {
      throw new RunVersionError(
        'run-version-unavailable',
        `候选版本自检没有输出可解析结论（${stderr.trim() || '无 stderr'}）`,
      )
    }
    if (report.ok !== true) {
      const reasons = (report.reasons ?? []).filter((reason) => reason.trim() !== '')
      throw new RunVersionError(
        'run-version-unavailable',
        `候选版本自检未通过：${reasons.length > 0 ? reasons.join('；') : '未知原因'}`,
      )
    }
    const protocols = reportProtocols(report)
    const capabilities = Array.isArray(report.capabilities) ? report.capabilities.filter(isText) : []
    if (protocols.length === 0) {
      throw new RunVersionError('run-version-unavailable', '候选版本自检没有声明可协商的协议版本')
    }
    const manifest = {
      schema: RUN_VERSION_SCHEMA,
      version,
      python: options.python,
      digest,
      fileCount: files.length,
      preparedAt: nowIso(options.now),
      protocols,
      capabilities,
      ready: true,
    }
    writeFileSync(path.join(staging, VERSION_MANIFEST), JSON.stringify(manifest, null, 2), 'utf8')
    const entry: RunVersionEntry = {
      version,
      dir: finalDir,
      python: options.python,
      protocols,
      capabilities,
      schemaVersion: null,
      preparedAt: manifest.preparedAt,
      ready: true,
      digest,
      fileCount: files.length,
    }
    // 发布目录与登记记录必须作为一个整体判定：另一个候选可能在这段时间里已经
    // 发布同名版本。锁内始终以磁盘上的完整目录为准，绝不再删除完整目录。
    return withRuntimeLock(dataDir, () => {
      const current = readRuntimeRecord(dataDir)
      const recorded = current.versions[version]
      if (
        recorded !== undefined &&
        recorded.ready &&
        path.resolve(recorded.dir) === path.resolve(finalDir) &&
        recorded.digest === digest &&
        versionDirReady(finalDir)
      ) {
        rmSync(staging, { recursive: true, force: true })
        return recorded
      }
      if (existsSync(finalDir)) {
        const existingManifest = readManifest(finalDir)
        const existingDigest =
          existingManifest !== null && typeof existingManifest.digest === 'string' ? existingManifest.digest : null
        if (versionDirReady(finalDir)) {
          if (existingDigest !== digest) {
            throw new RunVersionError(
              'run-version-unavailable',
              `运行版本 ${version} 已有内容不同的完整目录；请提升插件包版本号后再准备候选，不能替换正在使用的运行文件`,
            )
          }
          // 另一个准备进程刚发布了相同内容：复用其目录并把记录补登记完整。
          const sharedEntry: RunVersionEntry = {
            ...entry,
            dir: finalDir,
            preparedAt:
              existingManifest !== null && typeof existingManifest.preparedAt === 'string'
                ? existingManifest.preparedAt
                : entry.preparedAt,
          }
          const previous = current.versions[version]
          current.versions[version] = sharedEntry
          writeRuntimeRecordUnlocked(dataDir, current)
          rmSync(staging, { recursive: true, force: true })
          if (previous === undefined) options.onLog?.(`已复用已发布的运行版本 ${version}：${finalDir}`)
          return sharedEntry
        }
        const coreLock = readCoreLock(dataDir)
        if (coreLock !== null && isProcessAlive(coreLock.pid)) {
          throw new RunVersionError(
            'run-version-unavailable',
            `运行版本 ${version} 的目录不完整，且数据目录正由 Core（pid ${coreLock.pid}）使用；请先停用它再重新准备`,
          )
        }
        rmSync(finalDir, { recursive: true, force: true })
      }
      renameSync(staging, finalDir)
      const previous = current.versions[version]
      current.versions[version] = entry
      // 当前版本换了目录（例如包内代码更新但版本号未变）时以新目录为准。
      if (current.current !== null && current.current.version === version) {
        current.current = { ...current.current, dir: entry.dir, digest, fileCount: files.length }
      }
      writeRuntimeRecordUnlocked(dataDir, current)
      if (previous === undefined) options.onLog?.(`已准备运行版本 ${version}：${finalDir}`)
      return entry
    })
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
}

// --- 启动计划 -------------------------------------------------------------

/** 没有可回退版本号的来源：旧受管包、未知来源或直接运行。 */
const LEGACY_SOURCE_VERSIONS = new Set([undefined, '', 'legacy', 'unknown'])

/** 版本引用是否只表示「旧来源」，没有可启动的目录。 */
function isLegacySource(ref: { version: string } | null | undefined): boolean {
  return ref === null || ref === undefined || LEGACY_SOURCE_VERSIONS.has(ref.version)
}

/** 取本端刚准备好的候选；没有登记时用插件包目录构造一个待校验条目。 */
function fallbackEntry(
  record: RuntimeRecord,
  fallback: { version: string; pluginRoot: string; python: string },
): RunVersionEntry {
  const recorded = record.versions[fallback.version]
  if (recorded !== undefined) return recorded
  return {
    version: fallback.version,
    dir: fallback.pluginRoot,
    python: fallback.python,
    protocols: [],
    capabilities: [],
    schemaVersion: null,
    preparedAt: new Date(0).toISOString(),
    ready: false,
  }
}

/** 把维护记录里的版本引用解析成可检查的条目；旧来源回退到本端候选。 */
function entryFor(
  record: RuntimeRecord,
  ref: { version: string; dir?: string; python?: string } | null,
  fallback: { version: string; pluginRoot: string; python: string },
): RunVersionEntry {
  if (ref === null) return fallbackEntry(record, fallback)
  const recorded = record.versions[ref.version]
  if (recorded !== undefined) return recorded
  if (isLegacySource(ref)) return fallbackEntry(record, fallback)
  return {
    version: ref.version,
    dir: ref.dir ?? versionDirFor(record.dataDir ?? '', ref.version),
    python: ref.python ?? fallback.python,
    protocols: [],
    capabilities: [],
    schemaVersion: null,
    preparedAt: new Date(0).toISOString(),
    ready: false,
  }
}

/** 校验一个条目能直接启动；返回原因而不是抛错，供目标失败时改走回退。 */
function entryProblem(entry: RunVersionEntry): { code: string; message: string } | null {
  if (!versionDirReady(entry.dir)) {
    return {
      code: 'run-version-unavailable',
      message: `运行版本 ${entry.version} 的目录不完整或自检未通过：${entry.dir}；请重新准备候选版本`,
    }
  }
  const problem = interpreterProblem(entry.python)
  if (problem !== null) {
    return { code: 'interpreter-missing', message: `${problem}；请重新准备并确认解释器` }
  }
  return null
}

/**
 * 决定这次启动用哪个版本目录。
 *
 * - `handover`/`migrating`/`self-checking`：继续切换，启动目标版本；
 * - `failed`/`frozen`/`backed-up`：回退原版本（优先 `source`，与 Core 的判定一致）；
 * - 其他：使用数据目录当前版本；还没有记录时用本端刚准备的候选（首次迁移）。
 *
 * 目标版本在启动 Python 之前就发现目录或解释器不可用时，不能一直重试同一个坏目标：
 * 返回原版本的回退计划并带上 `recovery` 原因，由调用方先登记维护失败。旧来源
 * （`legacy`/`unknown`）没有自己的版本目录，回退到本端刚准备的修复包。
 */
export function launchPlanFor(
  record: RuntimeRecord,
  fallback: { version: string; pluginRoot: string; python: string; marketAuto: boolean },
): LaunchPlan {
  const phase = record.maintenance?.phase
  let mode: LaunchPlan['mode'] = 'current'
  let ref: { version: string; dir?: string; python?: string } | null = null
  if (phase === 'handover' || phase === 'migrating' || phase === 'self-checking') {
    mode = 'target'
    ref = record.maintenance?.target ?? null
  } else if (phase === 'failed' || phase === 'frozen' || phase === 'backed-up') {
    mode = 'recovery'
    ref = record.maintenance?.source ?? record.current ?? null
  } else {
    // 还没有当前版本时，用本端刚准备的候选（首次迁移）；它必须已经登记为可选。
    ref = record.current ?? record.versions[fallback.version] ?? null
  }
  const entry = entryFor(record, ref, fallback)
  let recovery: LaunchPlan['recovery']
  const problem = entryProblem(entry)
  if (problem !== null && mode === 'target') {
    // 目标在启动前就不可用：改走原版本回退，并让调用方把真实原因登记为维护失败，
    // 否则每次重试都会在 Python 启动之前再次拒绝，原版本永远没有恢复机会。
    const recoveryRef = record.maintenance?.source ?? record.current ?? null
    const recoveryEntry = entryFor(record, recoveryRef, fallback)
    const recoveryProblem = entryProblem(recoveryEntry)
    if (recoveryProblem === null && recoveryRef !== null) {
      ref = recoveryRef
      mode = 'recovery'
      recovery = {
        stage: 'handover',
        code: problem.code,
        message: problem.message,
        fromVersion: entry.version,
      }
      return finishLaunchPlan(record, recoveryEntry, fallback, mode, recovery)
    }
    if (recoveryProblem === null) {
      ref = null
      mode = 'recovery'
      recovery = {
        stage: 'handover',
        code: problem.code,
        message: problem.message,
        fromVersion: entry.version,
      }
      return finishLaunchPlan(record, recoveryEntry, fallback, mode, recovery)
    }
    throw new RunVersionError(
      problem.code,
      `${problem.message}；原版本也无法启动：${recoveryProblem.message}`,
    )
  }
  if (problem !== null) throw new RunVersionError(problem.code, problem.message)
  return finishLaunchPlan(record, entry, fallback, mode, recovery)
}

function finishLaunchPlan(
  record: RuntimeRecord,
  entry: RunVersionEntry,
  fallback: { version: string; pluginRoot: string; python: string; marketAuto: boolean },
  mode: LaunchPlan['mode'],
  recovery: LaunchPlan['recovery'],
): LaunchPlan {
  const shared = sharedConfigDecision(record)
  if (shared.decisionRequired) {
    const values = shared.values.map((value) => (value ? '开启' : '关闭')).join('、')
    throw new RunVersionError(
      'config-unconfirmed',
      `两端登记的行情自动补取配置不一致（${values}）；请先确认目录采用值`,
    )
  }
  const marketAuto = shared.confirmed && shared.marketAuto !== null ? shared.marketAuto : fallback.marketAuto
  const plan: LaunchPlan = {
    version: entry.version,
    pluginRoot: entry.dir,
    python: entry.python,
    marketAuto,
    mode,
  }
  if (recovery !== undefined) plan.recovery = recovery
  return plan
}

/** 备份目录是否仍存在且带清单；面板据此给出真实位置。 */
export function backupAvailable(backupDir: string | null | undefined): boolean {
  if (typeof backupDir !== 'string' || backupDir === '') return false
  try {
    return statSync(path.join(backupDir, 'backup.json')).isFile()
  } catch {
    return false
  }
}

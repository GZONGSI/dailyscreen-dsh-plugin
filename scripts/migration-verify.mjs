/**
 * 工单 03：旧受管 stdio 包迁移与运行版本切换（真实隔离 Web 宿主）。
 *
 * 用现行 `0.8.0-native.*` 包的安装目录打成旧包，配合日用数据目录的一致副本，
 * 在隔离 DSH Home/Profile 中核对：旧 worker 持锁时的停用提示、两端停用后候选
 * 接入原目录并迁移（迁移前备份、schema、回执/原件/监控/会话保留）、两端共用一个
 * Core，以及在真实宿主上发起维护切换后另一兼容端重连并读回原回执。
 *
 * 只读日用 `~/.dsh/dailyscreen` 与日用旧包目录；所有写入落在 `.local/dev-migration-03/`。
 * 只操作本脚本记录的宿主/Core PID，不强杀日用实例。
 *
 * 用法：node scripts/migration-verify.mjs verify
 */

import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { request as httpRequest } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  assertInsideDev,
  createReporter,
  dshCliEntry,
  isAlive,
  loginToHost,
  redactTokens,
  requestJson,
  startSession,
  waitFor,
} from './lib/isolation.mjs'
import { createDshCli } from './lib/dsh-cli.mjs'
import { venvPython } from './lib/venv.mjs'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const lock = JSON.parse(readFileSync(path.join(root, 'host-lock.json'), 'utf8'))
const meta = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const devRoot = path.join(root, '.local', 'dev-migration-03')
const packagesDir = path.join(root, '.local', 'pkgs')
const evidenceRoot = path.join(root, '.local', 'acceptance', '03-upgrade-and-recover')
const runStamp = new Date().toISOString().replace(/[:.]/g, '-')
const evidenceDir = path.join(evidenceRoot, runStamp)
const dataDir = path.join(devRoot, `data-migration-${runStamp}`)
const python = venvPython(path.join(root, '.local', 'dev-rework'))
const liveHome = path.join(process.env.USERPROFILE ?? '', '.dsh')
const liveDataDir = path.join(liveHome, 'dailyscreen')
const oldPackageDir = path.join(liveHome, 'profiles', 'web', 'node_modules', 'dailyscreen-plugin')

const reporter = createReporter('migration')
const { step, ok, bad, assert, require } = reporter
const evidence = {
  run: runStamp,
  ticket: '03-upgrade-and-recover-core',
  plugin: { name: meta.name, version: meta.version },
  oldPackage: { path: oldPackageDir, tarball: null, version: null },
  host: { dsh: lock.dsh, cliEntry: dshCliEntry() },
  python,
  liveDataDir,
  dataDir,
  backupDir: null,
  receipts: {},
  timingMs: {},
  scenarios: [],
  failures: [],
}
const hosts = []
const knownCorePids = new Set()

function recordScenario(name, passed, detail) {
  evidence.scenarios.push({ name, passed, detail, at: new Date().toISOString() })
  if (passed) ok(`${name}（${detail}）`)
  else bad(`${name}（${detail}）`)
}

function hostEnv(home, profile) {
  assertInsideDev(devRoot, home, 'DSH_HOME')
  assertInsideDev(devRoot, dataDir, '插件数据目录')
  const env = { ...process.env, DSH_HOME: home, DSH_PROFILE: profile }
  delete env.DSH_PROFILE_DIR
  env.DAILYSCREEN_DATA_DIR = dataDir
  env.DAILYSCREEN_MARKET_AUTO = '0'
  env.DAILYSCREEN_PYTHON = python
  env.DAILYSCREEN_CORE_IDLE_SECONDS = process.env.DAILYSCREEN_CORE_IDLE_SECONDS ?? '2'
  env.DAILYSCREEN_CORE_SETTLE_SECONDS = process.env.DAILYSCREEN_CORE_SETTLE_SECONDS ?? '2'
  return env
}

function dshCli(home, profile, version) {
  return createDshCli({
    root,
    devRoot,
    dshVersion: lock.dsh,
    home,
    profile,
    env: () => hostEnv(home, profile),
    packagesDir,
    packageName: meta.name,
    version,
  })
}

const statusPath = '/dailyscreen/api/status'
const executePath = '/dailyscreen/api/execute'
const receiptPath = '/dailyscreen/api/receipt'

function spawnHost(node) {
  const env = hostEnv(node.home, node.profile)
  const child = spawn(
    process.execPath,
    [dshCliEntry(), '--profile', node.profile, '--host', '127.0.0.1', '--no-open', '--port', '0'],
    { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const session = startSession({ child, needles: [`--profile ${node.profile}`] })
  const host = { node, child, session, stdout: '', stderr: '', originUrl: null, cookie: null }
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    host.stdout += chunk
    process.stdout.write(redactTokens(chunk))
  })
  child.stderr.on('data', (chunk) => {
    host.stderr += chunk
  })
  host.api = async (route, init = {}) => requestJson(host.originUrl, route, init, host.cookie)
  host.ready = async (timeoutMs = 120_000) => {
    const found = await waitFor(() => /https?:\/\/127\.0\.0\.1:\d+/.test(host.stdout), timeoutMs)
    if (!found) throw new Error(`${node.label} 没有在 ${timeoutMs}ms 内启动：${host.stderr}`)
    host.originUrl = /https?:\/\/127\.0\.0\.1:\d+/.exec(host.stdout)[0]
    host.cookie = (await loginToHost(host.originUrl, host)).cookie
    const ready = await waitFor(async () => {
      const status = await host.api(statusPath).catch(() => null)
      return status !== null && status.status === 200 && status.body?.ready === true
    }, timeoutMs)
    if (!ready) throw new Error(`${node.label} 插件未就绪：${host.stderr}`)
    return host
  }
  hosts.push(host)
  return host
}

async function stopHost(host) {
  if (host === null || host.child.exitCode !== null) return
  host.child.kill('SIGTERM')
  await waitFor(() => host.child.exitCode !== null, 30_000)
}

function coreRecord() {
  return JSON.parse(readFileSync(path.join(dataDir, 'core-endpoint.json'), 'utf8'))
}

function runtimeRecord() {
  return JSON.parse(readFileSync(path.join(dataDir, 'core-runtime.json'), 'utf8'))
}

function trackCore() {
  try {
    const record = coreRecord()
    if (typeof record.pid === 'number') knownCorePids.add(record.pid)
  } catch {
    // Core 尚未发布记录
  }
}

function sqliteJson(script, args = []) {
  const result = spawnSync(python, ['-c', script, ...args], { encoding: 'utf8', timeout: 120_000 })
  if (result.status !== 0) throw new Error(`SQLite 辅助脚本失败：${result.stderr || result.stdout}`)
  const lines = (result.stdout ?? '').trim().split(/\r?\n/)
  return JSON.parse(lines.at(-1))
}

/** 用 SQLite backup API 复制日用库；只读源库，不接触其 WAL 文件。 */
function copyLiveDatabase() {
  mkdirSync(dataDir, { recursive: true })
  const target = path.join(dataDir, 'dailyscreen.sqlite3')
  const source = path.join(liveDataDir, 'dailyscreen.sqlite3')
  require(existsSync(source), `日用数据库存在：${source}`)
  const script = [
    'import json, sqlite3, sys',
    'source, target = sys.argv[1], sys.argv[2]',
    'src = sqlite3.connect(f"file:{source}?mode=ro", uri=True)',
    'dst = sqlite3.connect(target)',
    'src.backup(dst)',
    'dst.close(); src.close()',
    'conn = sqlite3.connect(target)',
    'def count(table):',
    '    try: return conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]',
    '    except sqlite3.Error: return None',
    'row = conn.execute("SELECT version FROM schema_meta").fetchone()',
    'sample = conn.execute("SELECT request_id, command_name FROM receipts ORDER BY created_at DESC LIMIT 1").fetchone()',
    'print(json.dumps({',
    '  "schema": row[0] if row else None,',
    '  "receipts": count("receipts"),',
    '  "batches": count("import_batches"),',
    '  "monitorRuns": count("monitor_runs"),',
    '  "collabSessions": count("collab_sessions"),',
    '  "sampleReceipt": {"requestId": sample[0], "command": sample[1]} if sample else None,',
    '}))',
    'conn.close()',
  ].join('\n')
  const result = spawnSync(python, ['-c', script, source, target], { encoding: 'utf8', timeout: 120_000 })
  if (result.status !== 0) throw new Error(`复制日用数据库失败：${result.stderr || result.stdout}`)
  const summary = JSON.parse((result.stdout ?? '').trim().split(/\r?\n/).at(-1))
  for (const name of ['imports', 'staging']) {
    const from = path.join(liveDataDir, name)
    if (!existsSync(from)) continue
    cpSync(from, path.join(dataDir, name), { recursive: true })
  }
  return summary
}

/** 把日用旧包安装目录打成可安装 tarball。 */
function packOldPackage() {
  require(existsSync(path.join(oldPackageDir, 'package.json')), `日用旧包目录存在：${oldPackageDir}`)
  const oldVersion = JSON.parse(readFileSync(path.join(oldPackageDir, 'package.json'), 'utf8')).version
  const staging = path.join(devRoot, 'old-package', runStamp, 'package')
  rmSync(path.dirname(staging), { recursive: true, force: true })
  mkdirSync(staging, { recursive: true })
  cpSync(oldPackageDir, staging, { recursive: true })
  const tarball = path.join(devRoot, 'old-package', `dailyscreen-plugin-${oldVersion}.tgz`)
  const tarred = spawnSync('tar', ['-czf', tarball, '-C', path.dirname(staging), 'package'], {
    encoding: 'utf8',
    timeout: 120_000,
  })
  if (tarred.status !== 0) throw new Error(`打包旧插件失败：${tarred.stderr}`)
  evidence.oldPackage = { path: oldPackageDir, tarball, version: oldVersion }
  return { version: oldVersion, tarball }
}

function fail(message) {
  evidence.failures.push({ message, at: new Date().toISOString() })
  throw new Error(message)
}

/** 等待谓词返回非空值并把它带出来；`waitFor` 只返回布尔。 */
async function waitForValue(predicate, timeoutMs = 60_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate().catch(() => null)
    if (value !== null && value !== undefined && value !== false) return value
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return null
}

async function verify() {
  mkdirSync(evidenceDir, { recursive: true })
  assertInsideDev(devRoot, dataDir, '迁移测试数据目录')
  assertInsideDev(evidenceRoot, evidenceDir, '证据目录')

  step('准备旧库副本、旧包与隔离 Profile')
  const live = copyLiveDatabase()
  evidence.receipts.live = live
  ok(`旧库副本：schema ${live.schema}，${live.receipts} 条回执，${live.batches} 个导入批次，${live.monitorRuns} 次监控运行`)
  if (live.schema !== 25) fail(`期望旧库 schema 25，实际 ${live.schema}`)
  if ((live.receipts ?? 0) < 1) fail('旧库没有可核对回执')
  const old = packOldPackage()
  ok(`旧包：${old.version}（${old.tarball}）`)

  const oldNode = {
    home: path.join(devRoot, 'old', '.dsh'),
    profile: 'dailyscreen-migration-old',
    label: '旧端',
    cli: dshCli(path.join(devRoot, 'old', '.dsh'), 'dailyscreen-migration-old', old.version),
  }
  const newNodeA = {
    home: path.join(devRoot, 'new-a', '.dsh'),
    profile: 'dailyscreen-migration-a',
    label: '新端 A',
    cli: dshCli(path.join(devRoot, 'new-a', '.dsh'), 'dailyscreen-migration-a', meta.version),
  }
  const newNodeB = {
    home: path.join(devRoot, 'new-b', '.dsh'),
    profile: 'dailyscreen-migration-b',
    label: '新端 B',
    cli: dshCli(path.join(devRoot, 'new-b', '.dsh'), 'dailyscreen-migration-b', meta.version),
  }
  for (const node of [oldNode, newNodeA, newNodeB]) {
    node.cli.ensureProfile()
  }
  oldNode.cli.installTarball(old.tarball)
  newNodeA.cli.installPlugin()
  newNodeB.cli.installPlugin()
  ok('旧包装入隔离旧 Profile，候选包装入两个隔离新 Profile')

  step('旧 worker 持锁：新端给出停用旧插件提示')
  const oldHost = spawnHost(oldNode)
  await oldHost.ready()
  const trigger = await oldHost.api(executePath, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      requestId: `migration-old-${runStamp}`,
      command: { name: 'smoke.echo', input: { message: '旧端写入' } },
    }),
  })
  assert(trigger.status === 200 && trigger.body?.ok === true, `旧端业务调用成功（HTTP ${trigger.status}）`)
  const lockHeld = await waitFor(() => existsSync(path.join(dataDir, 'worker.lock')), 30_000)
  require(lockHeld, '旧受管 worker 已持有数据目录锁')
  require(!existsSync(path.join(dataDir, 'core-endpoint.json')), '旧 worker 没有发布本机连接记录')
  // 模拟用户已经在旧包上工作了一段时间：锁记录的时间戳只用于诊断，改早它等价于
  // “旧 worker 长期持锁”，让宿主越过首次启动宽限并给出可执行的停用提示。
  const staleLockPath = path.join(dataDir, 'worker.lock')
  const staleLock = JSON.parse(readFileSync(staleLockPath, 'utf8'))
  staleLock.startedAt = new Date(Date.now() - 10 * 60_000).toISOString()
  writeFileSync(staleLockPath, JSON.stringify(staleLock))

  const newAHold = spawnHost(newNodeA)
  await newAHold.ready()
  const holding = await waitForValue(async () => {
    const result = await newAHold.api(statusPath).catch(() => null)
    return result !== null && result.status === 200 && result.body?.runtime?.legacyLock === true ? result.body : null
  }, 30_000)
  if (holding === null) fail('新端没有把旧 worker 的锁识别为旧包占用')
  evidence.receipts.legacyLock = {
    legacy: holding.runtime?.legacyLock === true,
    note: 'status.runtime.legacyLock 触发诊断页停用旧插件提示',
  }
  recordScenario('旧 worker 持锁时新端给出停用提示', true, 'runtime.legacyLock=true')

  // 显式重试一次，确认宿主在旧 worker 长期持锁时给出可操作的 core-locked 原因，
  // 而不是一直停在“正在启动”。重试请求本身可能等到超时才有状态，结论从 /status 读。
  await newAHold.api('/dailyscreen/api/retry', { method: 'POST' }).catch(() => undefined)
  const lockedStatus = await waitForValue(async () => {
    const result = await newAHold.api(statusPath).catch(() => null)
    return result !== null && result.status === 200 && result.body?.worker?.code === 'core-locked' ? result.body : null
  }, 120_000)
  if (lockedStatus === null) {
    const current = await newAHold.api(statusPath).catch(() => null)
    fail(`新端没有报告旧 worker 占用数据目录（当前 ${JSON.stringify({
      code: current?.body?.worker?.code,
      phase: current?.body?.worker?.phase,
      detail: current?.body?.worker?.detail,
      legacy: current?.body?.runtime?.legacyLock,
    })}）`)
  }
  evidence.receipts.legacyLock.code = lockedStatus.worker.code
  evidence.receipts.legacyLock.detail = lockedStatus.worker.detail
  recordScenario('旧 worker 长期持锁时给出可操作的停用原因', true, 'core-locked')
  await stopHost(oldHost)
  await stopHost(newAHold)
  // 终止进程时 worker 来不及删除锁记录文件；OS 锁已随进程退出释放，判定以 PID 为准。
  const lockReleased = await waitFor(() => {
    try {
      const record = JSON.parse(readFileSync(path.join(dataDir, 'worker.lock'), 'utf8'))
      return !isAlive(record.pid)
    } catch {
      return true
    }
  }, 60_000)
  if (!lockReleased) fail('停用旧插件后旧 worker 没有释放数据目录锁')
  ok('两端停用旧插件后锁已释放')

  step('候选接入原目录并迁移（迁移前备份、schema、回执/原件/监控/会话保留）')
  const startedAt = Date.now()
  const newA = spawnHost(newNodeA)
  await newA.ready()
  // 自动补取关闭时 Core 懒启动；显式重试触发连接/启动，迁移在这条路径里完成。
  await newA.api('/dailyscreen/api/retry', { method: 'POST' }).catch(() => undefined)
  const migrated = await waitForValue(async () => {
    const result = await newA.api(statusPath).catch(() => null)
    return result !== null && result.status === 200 && result.body?.runtime?.currentVersion === meta.version
      ? result.body
      : null
  }, 120_000)
  if (migrated === null) fail('候选没有完成首次迁移并登记当前版本')
  evidence.timingMs.migrationReady = Date.now() - startedAt
  evidence.backupDir = migrated.runtime?.maintenance?.backupDir ?? null
  trackCore()

  const record = runtimeRecord()
  const dbNow = sqliteJson([
    'import sqlite3, sys, json',
    'conn = sqlite3.connect(sys.argv[1])',
    'row = conn.execute("SELECT version FROM schema_meta").fetchone()',
    'def count(table):',
    '    try: return conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]',
    '    except sqlite3.Error: return None',
    'print(json.dumps({',
    '  "schema": row[0] if row else None,',
    '  "receipts": count("receipts"),',
    '  "batches": count("import_batches"),',
    '  "monitorRuns": count("monitor_runs"),',
    '  "collabSessions": count("collab_sessions"),',
    '}))',
    'conn.close()',
  ].join('\n'), [path.join(dataDir, 'dailyscreen.sqlite3')])
  evidence.receipts.afterMigration = dbNow
  const backupManifest = evidence.backupDir === null
    ? null
    : JSON.parse(readFileSync(path.join(evidence.backupDir, 'backup.json'), 'utf8'))
  evidence.receipts.backup = backupManifest === null
    ? null
    : { schema: backupManifest.schemaVersion, receipts: backupManifest.receipts }
  const originals = existsSync(path.join(dataDir, 'imports'))
    ? readdirSync(path.join(dataDir, 'imports')).filter((name) => name.endsWith('.src'))
    : []
  // 旧端在副本里又提交了一次 smoke.echo：迁移前基线 = 旧库回执 + 这 1 条。
  const expectedReceipts = (live.receipts ?? 0) + 1
  evidence.receipts.expectedBeforeMigration = expectedReceipts
  const preserved =
    dbNow.schema === 28 &&
    dbNow.receipts === expectedReceipts &&
    (dbNow.batches ?? 0) >= (live.batches ?? 0) &&
    (dbNow.monitorRuns ?? 0) >= (live.monitorRuns ?? 0) &&
    (dbNow.collabSessions ?? 0) >= (live.collabSessions ?? 0) &&
    originals.length > 0 &&
    backupManifest !== null &&
    backupManifest.schemaVersion === 25 &&
    backupManifest.receipts === expectedReceipts &&
    record.current?.version === meta.version &&
    record.maintenance?.phase === 'resumed'
  recordScenario(
    '候选接入原目录：迁移前备份、schema 与业务事实保留',
    preserved,
    `schema ${dbNow.schema}，回执 ${dbNow.receipts}/${live.receipts}，原件 ${originals.length}，备份 schema ${backupManifest?.schemaVersion ?? '无'}`,
  )
  if (!preserved) fail(`迁移后核对未通过：${JSON.stringify({ dbNow, backup: evidence.receipts.backup, current: record.current?.version })}`)

  if (live.sampleReceipt !== null) {
    const receipt = await newA.api(`${receiptPath}?requestId=${encodeURIComponent(live.sampleReceipt.requestId)}`)
    const readable = receipt.status === 200 && receipt.body?.ok === true &&
      receipt.body.receipt?.requestId === live.sampleReceipt.requestId
    evidence.receipts.sample = { ...live.sampleReceipt, readable, status: receipt.status }
    recordScenario('按旧库原 requestId 读回既有回执', readable, `${live.sampleReceipt.command} / HTTP ${receipt.status}`)
    if (!readable) fail(`无法读回旧回执 ${live.sampleReceipt.requestId}`)
  }

  step('两端共用一个 Core')
  const newB = spawnHost(newNodeB)
  await newB.ready()
  await newB.api('/dailyscreen/api/retry', { method: 'POST' }).catch(() => undefined)
  const shared = await waitForValue(async () => {
    const a = await newA.api(statusPath).catch(() => null)
    const b = await newB.api(statusPath).catch(() => null)
    const ai = a?.body?.worker?.instanceId
    const bi = b?.body?.worker?.instanceId
    return ai !== undefined && ai === bi ? { a, b } : null
  }, 60_000)
  if (shared === null) fail('两个新端没有连到同一个 Core 实例')
  evidence.receipts.sharedCore = {
    instanceId: shared.a.body.worker.instanceId,
    pid: shared.a.body.worker.pid,
    runVersion: shared.a.body.worker.runVersion,
  }
  recordScenario('两端共用一个 Core 实例', true, `实例 ${shared.a.body.worker.instanceId}`)

  step('真实宿主维护切换到第二候选版本，另一兼容端重连并读回原回执')
  const currentDir = record.current.dir
  const nextVersion = `${meta.version}-b`
  const nextDir = path.join(path.dirname(currentDir), nextVersion)
  cpSync(currentDir, nextDir, { recursive: true })
  const manifestPath = path.join(nextDir, 'version.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.version = nextVersion
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
  const entry = structuredClone(record.versions[meta.version])
  entry.version = nextVersion
  entry.dir = nextDir
  record.versions[nextVersion] = entry
  writeFileSync(path.join(dataDir, 'core-runtime.json'), JSON.stringify(record, null, 2))
  ok(`已准备第二候选版本目录：${nextDir}`)

  const switchStart = Date.now()
  const switched = await newA.api('/dailyscreen/api/maintenance/switch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ targetVersion: nextVersion }),
  })
  if (switched.status !== 200 || switched.body?.ok === false) {
    fail(`维护切换失败（HTTP ${switched.status}）：${JSON.stringify(switched.body?.error ?? switched.body)}`)
  }
  evidence.timingMs.switch = Date.now() - switchStart
  evidence.receipts.switch = {
    currentVersion: switched.body.runtime?.currentVersion,
    phase: switched.body.runtime?.maintenance?.phase,
    backupAvailable: switched.body.runtime?.maintenance?.backupAvailable,
  }
  trackCore()
  recordScenario(
    '显式维护切换在真实宿主完成',
    switched.body.runtime?.currentVersion === nextVersion &&
      switched.body.runtime?.maintenance?.phase === 'resumed' &&
      switched.body.runtime?.maintenance?.backupAvailable === true,
    `${switched.body.runtime?.currentVersion} / ${switched.body.runtime?.maintenance?.phase} / ${evidence.timingMs.switch}ms`,
  )

  const bReconnected = await waitForValue(async () => {
    const result = await newB.api(statusPath).catch(() => null)
    return result !== null && result.status === 200 && result.body?.worker?.runVersion === nextVersion
      ? result.body
      : null
  }, 60_000)
  if (bReconnected === null) fail('兼容端没有按新记录重连到目标版本')
  recordScenario('另一兼容端重连到目标运行版本', true, `${nextVersion} / pid ${bReconnected.worker.pid}`)

  if (live.sampleReceipt !== null) {
    const receipt = await newB.api(`${receiptPath}?requestId=${encodeURIComponent(live.sampleReceipt.requestId)}`)
    const readable = receipt.status === 200 && receipt.body?.ok === true
    evidence.receipts.sampleAfterSwitch = { ...live.sampleReceipt, readable, status: receipt.status }
    recordScenario('切换后另一端仍按原 requestId 读回回执', readable, `HTTP ${receipt.status}`)
    if (!readable) fail('切换后无法从另一端读回原回执')
  }

  await stopHost(newA)
  await stopHost(newB)
  const idleOk = await waitFor(() => !existsSync(path.join(dataDir, 'core-endpoint.json')) && !existsSync(path.join(dataDir, 'worker.lock')), 60_000)
  recordScenario('验收结束后 Core 按空闲规则收尾', idleOk, idleOk ? '记录与锁已释放' : '仍有残留')
}

async function cleanup() {
  for (const host of hosts) {
    if (host.child.exitCode === null) {
      host.child.kill('SIGTERM')
      await waitFor(() => host.child.exitCode !== null, 20_000)
    }
  }
  for (const pid of knownCorePids) {
    if (!isAlive(pid)) continue
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // 已退出
    }
  }
}

function finalize() {
  const failed = evidence.scenarios.filter((scenario) => !scenario.passed)
  const tarball = path.join(packagesDir, `${meta.name}-${meta.version}.tgz`)
  evidence.package = {
    path: tarball,
    sha256: existsSync(tarball) ? createHash('sha256').update(readFileSync(tarball)).digest('hex').toUpperCase() : null,
  }
  evidence.counts = { passed: evidence.scenarios.length - failed.length, failed: failed.length }
  evidence.finishedAt = new Date().toISOString()
  mkdirSync(evidenceDir, { recursive: true })
  writeFileSync(path.join(evidenceDir, 'evidence.json'), JSON.stringify(evidence, null, 2))
  const lines = [
    '# 工单 03 旧包迁移与运行版本切换（真实隔离 Web 宿主）',
    '',
    `- 运行：${runStamp}`,
    `- 候选包：${meta.name}@${meta.version}（${evidence.package.sha256 ?? '未找到 tarball'}）`,
    `- 旧包：${evidence.oldPackage.version}`,
    `- 宿主：DSH ${lock.dsh}（Web CLI）`,
    `- 旧库副本：schema ${evidence.receipts.live?.schema}，${evidence.receipts.live?.receipts} 条回执`,
    `- 数据目录：\`${dataDir}\``,
    `- 迁移前备份：\`${evidence.backupDir ?? '无'}\``,
    `- 迁移就绪：${evidence.timingMs.migrationReady ?? '?'} ms；维护切换：${evidence.timingMs.switch ?? '?'} ms`,
    `- 结果：${failed.length === 0 ? '通过' : '失败'}（${evidence.scenarios.length} 项场景）`,
    '',
    '| 场景 | 结果 |',
    '| --- | --- |',
    ...evidence.scenarios.map((scenario) => `| ${scenario.name} | ${scenario.passed ? '通过' : '失败'} |`),
    '',
  ]
  if (failed.length > 0) {
    lines.push('## 失败', '', ...failed.map((scenario) => `- ${scenario.name}：${scenario.detail}`), '')
  }
  writeFileSync(path.join(evidenceDir, 'summary.md'), lines.join('\n'))
  if (failed.length > 0) process.exitCode = 1
  console.log(`\n证据：${evidenceDir}`)
}

const command = process.argv[2]
if (command !== 'verify') {
  console.error('用法：node scripts/migration-verify.mjs verify')
  process.exit(2)
}
try {
  await verify()
} catch (error) {
  evidence.failures.push({ message: error instanceof Error ? error.stack ?? error.message : String(error), at: new Date().toISOString() })
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
} finally {
  await cleanup()
  finalize()
}

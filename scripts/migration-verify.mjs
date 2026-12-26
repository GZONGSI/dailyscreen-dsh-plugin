/**
 * 工单 03：旧受管 stdio 包迁移与运行版本切换（真实隔离 Web 宿主）。
 *
 * 用现行 `0.8.0-native.*` 包的安装目录打成旧包，配合日用数据目录的一致副本，
 * 在隔离 DSH Home/Profile 中核对：旧 worker 持锁时的停用提示、两端停用后候选
 * 接入原目录并迁移（迁移前备份、schema、回执/原件/监控/会话保留）、两端共用一个
 * Core，以及真实宿主自动升级后另一兼容端重连并读回原回执。
 *
 * 只读日用 `~/.dsh/dailyscreen` 与日用旧包目录；所有写入落在 `.local/dev-migration-03/`。
 * 只操作本脚本记录的宿主/Core PID，不强杀日用实例。
 *
 * 用法：node scripts/migration-verify.mjs {verify|verify-desktop}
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
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  assertInsideDev,
  createReporter,
  dshCliEntry,
  isAlive,
  logRunArtifacts,
  loginToHost,
  redactTokens,
  removeRunArtifacts,
  requestJson,
  startSession,
  waitFor,
} from './lib/isolation.mjs'
import { readAsarText } from './asar-index.mjs'
import { createDshCli, desktopInstallRoot } from './lib/dsh-cli.mjs'
import { venvPython } from './lib/venv.mjs'
import { prepareMarketFixture } from './lib/market-fixture.mjs'
import { readCoreEndpoint } from '../src/host/core-files.ts'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const lock = JSON.parse(readFileSync(path.join(root, 'host-lock.json'), 'utf8'))
const meta = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const command = process.argv[2]
const useDesktop = command === 'verify-desktop'
const verifyPlans = process.argv.includes('--plans')
const hostLabel = useDesktop ? '官方 Electron 内置宿主 + Web CLI' : 'Web CLI'
const devRoot = path.join(root, '.local', 'dev-migration-03', ...(useDesktop ? ['desktop'] : []))
const packagesDir = path.join(root, '.local', 'pkgs')
const evidenceRoot = path.join(root, '.local', 'acceptance', '03-upgrade-and-recover')
const runStamp = new Date().toISOString().replace(/[:.]/g, '-')
const evidenceDir = path.join(evidenceRoot, runStamp)
const dataDir = path.join(devRoot, `data-migration-${runStamp}`)
const python = venvPython(path.join(root, '.local', 'dev-rework'))
const liveHome = path.join(homedir(), '.dsh')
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
  if (verifyPlans) env.DAILYSCREEN_MARKET_FIXTURE = path.join(devRoot, 'market-fixture.json')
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
  let executable = process.execPath
  let argv = [dshCliEntry(), '--profile', node.profile, '--host', '127.0.0.1', '--no-open', '--port', '0']
  let needle = `--profile ${node.profile}`
  if (node.desktop) {
    const install = desktopInstallRoot()
    const resources = path.join(install, 'resources')
    const asar = path.join(resources, 'app.asar')
    const bundled = JSON.parse(readAsarText(asar, 'dsh/package.json'))
    require(bundled.version === lock.dsh, `官方 Electron 内置宿主版本为 ${lock.dsh}`)
    const dsh = path.join(asar, 'dsh')
    const runtime = path.join(resources, 'runtime', 'primary-runtime')
    const runtimeBin = path.join(resources, 'runtime', 'bin')
    executable = path.join(install, 'DeepSeek Harness.exe')
    argv = [
      '--expose-internals', path.join(dsh, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js'),
      dsh, node.cli.profileDir, runtime, path.join(runtime, 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'), runtimeBin,
    ]
    needle = node.cli.profileDir
    env.ELECTRON_RUN_AS_NODE = '1'
    env.DSH_DESKTOP_NODE_EXECUTABLE = executable
    env.PATH = `${runtimeBin}${path.delimiter}${env.PATH ?? ''}`
  }
  const child = spawn(executable, argv, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const session = startSession({ child, needles: [needle] })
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
  if (host === null || host.child.exitCode !== null || host.child.signalCode !== null) return
  host.child.kill('SIGTERM')
  await waitFor(() => host.child.exitCode !== null || host.child.signalCode !== null, 30_000)
}

function coreRecord() {
  const record = readCoreEndpoint(dataDir)
  if (record === null) throw new Error('未找到当前 Core 连接凭据')
  return record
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

/**
 * 用一条真实本机维护连接冻结/中止 Core。
 *
 * 不伪造 HTTP：复用 Core 的 JSONL 握手与独立维护帧，确认真实宿主中的 Core 在
 * 冻结后能由发起端中止并恢复业务，而不是只能在单元测试里模拟。
 */
function maintenanceProbe(actions) {
  const record = coreRecord()
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: record.host, port: record.port })
    let buffer = ''
    let index = 0
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error('维护探针超时'))
    }, 30_000)
    const finish = (error, value) => {
      clearTimeout(timer)
      socket.destroy()
      if (error !== null) reject(error)
      else resolve(value)
    }
    const send = (frame) => socket.write(`${JSON.stringify(frame)}\n`)
    const nextAction = (ready) => {
      if (index >= actions.length) {
        finish(null, ready)
        return
      }
      const action = actions[index]
      index += 1
      if (action.hello === true) {
        send({
          id: `hello-${index}`,
          method: 'hello',
          protocol: record.protocol,
          adapterCapabilities: ['runtime-credential', 'native-maintenance-guard'],
          ...(action.protocols === undefined ? {} : { protocols: action.protocols }),
          ...(action.requiredCapabilities === undefined ? {} : { requiredCapabilities: action.requiredCapabilities }),
          token: record.token,
          dataDir: record.dataDir,
          instanceId: record.instanceId,
          client: { kind: 'test', pid: process.pid, version: 'migration-probe', profileKey: 'migration-probe' },
        })
        return
      }
      send({
        id: `maintenance-${index}`,
        method: 'maintenance',
        action: action.action,
        ...(action.input === undefined ? {} : { input: action.input }),
      })
    }
    socket.setEncoding('utf8')
    socket.on('error', (error) => finish(error))
    socket.on('connect', () => nextAction(null))
    socket.on('data', (chunk) => {
      buffer += chunk
      for (;;) {
        const newline = buffer.indexOf('\n')
        if (newline < 0) break
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (line === '') continue
        let frame
        try {
          frame = JSON.parse(line)
        } catch (error) {
          finish(new Error(`维护探针收到畸形帧：${line.slice(0, 200)}`))
          return
        }
        if (frame.type === 'startup-error') {
          if (actions[index - 1]?.expectedError === frame.error?.code) {
            finish(null, frame.error)
            return
          }
          finish(new Error(`维护探针握手失败：${frame.error?.code} ${frame.error?.message}`))
          return
        }
        if (frame.type === 'ready') {
          nextAction(frame)
          continue
        }
        if (frame.ok !== true) {
          finish(new Error(`维护动作失败：${frame.error?.code} ${frame.error?.message}`))
          return
        }
        nextAction(frame.result)
      }
    })
  })
}

function sqliteJson(script, args = []) {
  const result = spawnSync(python, ['-c', script, ...args], { encoding: 'utf8', timeout: 120_000 })
  if (result.status !== 0) throw new Error(`SQLite 辅助脚本失败：${result.stderr || result.stdout}`)
  const lines = (result.stdout ?? '').trim().split(/\r?\n/)
  return JSON.parse(lines.at(-1))
}

/** 用 SQLite backup API 复制数据库；只读源库，不接触其 WAL 文件。 */
function copyDatabase(source, target) {
  mkdirSync(path.dirname(target), { recursive: true })
  const script = [
    'import sqlite3, sys',
    'from pathlib import Path',
    'src = sqlite3.connect(Path(sys.argv[1]).resolve().as_uri() + "?mode=ro", uri=True)',
    'dst = sqlite3.connect(sys.argv[2])',
    'src.backup(dst)',
    'dst.close(); src.close()',
  ].join('\n')
  const result = spawnSync(python, ['-c', script, source, target], { encoding: 'utf8', timeout: 120_000 })
  if (result.status !== 0) throw new Error(`复制数据库失败：${result.stderr || result.stdout}`)
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/** 目录内所有文件按相对路径排序后的内容摘要；用于核对原件/缓存未被改动。 */
function treeDigest(root) {
  if (!existsSync(root)) return { files: 0, sha256: null }
  const entries = []
  const walk = (directory, relative = '') => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const next = relative === '' ? entry.name : `${relative}/${entry.name}`
      if (entry.isDirectory()) walk(path.join(directory, entry.name), next)
      else if (entry.isFile()) entries.push({ relative: next, file: path.join(directory, entry.name) })
    }
  }
  walk(root)
  entries.sort((left, right) => left.relative.localeCompare(right.relative))
  const hash = createHash('sha256')
  for (const entry of entries) {
    hash.update(entry.relative)
    hash.update('\0')
    hash.update(readFileSync(entry.file))
    hash.update('\n')
  }
  return { files: entries.length, sha256: entries.length === 0 ? null : hash.digest('hex') }
}

/** 用 SQLite backup API 复制日用库；只读源库，不接触其 WAL 文件。 */
function copyLiveDatabase() {
  mkdirSync(dataDir, { recursive: true })
  const target = path.join(dataDir, 'dailyscreen.sqlite3')
  const source = path.join(liveDataDir, 'dailyscreen.sqlite3')
  require(existsSync(source), `日用数据库存在：${source}`)
  copyDatabase(source, target)
  const script = [
    'import json, sqlite3, sys',
    'target = sys.argv[1]',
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
  const result = spawnSync(python, ['-c', script, target], { encoding: 'utf8', timeout: 120_000 })
  if (result.status !== 0) throw new Error(`复制日用数据库失败：${result.stderr || result.stdout}`)
  const summary = JSON.parse((result.stdout ?? '').trim().split(/\r?\n/).at(-1))
  for (const name of ['imports', 'staging', 'market-cache']) {
    const from = path.join(liveDataDir, name)
    if (!existsSync(from)) continue
    cpSync(from, path.join(dataDir, name), { recursive: true })
  }
  summary.originals = treeDigest(path.join(dataDir, 'imports'))
  summary.cache = treeDigest(path.join(dataDir, 'market-cache'))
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

/** 派生少一项可选能力的候选，验证真实插件更新、兼容握手和维护交班。 */
function makeVersionedTarball(version) {
  const base = path.join(packagesDir, `${meta.name}-${meta.version}.tgz`)
  require(existsSync(base), `候选包存在：${base}`)
  const staging = path.join(devRoot, 'candidates', runStamp, version)
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { recursive: true })
  const extracted = spawnSync('tar', ['-xzf', base, '-C', staging], { encoding: 'utf8', timeout: 120_000 })
  if (extracted.status !== 0) throw new Error(`解包候选包失败：${extracted.stderr}`)
  const manifestPath = path.join(staging, 'package', 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.version = version
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
  const protocolPath = path.join(staging, 'package', 'python', 'src', 'dailyscreen_plugin', 'protocol.py')
  const wireContract = readFileSync(protocolPath, 'utf8')
  const nextContract = wireContract.replace('OPTIONAL_CAPABILITIES = ("heartbeat", ', 'OPTIONAL_CAPABILITIES = (')
  if (nextContract === wireContract) throw new Error('第二候选的握手能力夹具未生效')
  writeFileSync(protocolPath, nextContract)
  const tarball = path.join(devRoot, 'candidates', `${meta.name}-${version}.tgz`)
  const packed = spawnSync('tar', ['-czf', tarball, '-C', staging, 'package'], {
    encoding: 'utf8',
    timeout: 120_000,
  })
  if (packed.status !== 0) throw new Error(`打包第二候选失败：${packed.stderr}`)
  return tarball
}

/**
 * 用旧包自己的 Python 代码打开迁移后的库：旧 schema 只支持到 25，必须明确拒绝
 * 写入当前 schema，而不是把新库当成旧库继续写。
 */
function oldPackageRejectsCurrentSchema() {
  const oldPython = path.join(oldPackageDir, 'python', 'src')
  require(existsSync(oldPython), `旧包 Python 代码存在：${oldPython}`)
  const checkDir = path.join(devRoot, 'old-schema-check', runStamp)
  rmSync(checkDir, { recursive: true, force: true })
  mkdirSync(checkDir, { recursive: true })
  const copiedDb = path.join(checkDir, 'dailyscreen.sqlite3')
  copyDatabase(path.join(dataDir, 'dailyscreen.sqlite3'), copiedDb)
  const before = sha256File(copiedDb)
  const env = {
    ...process.env,
    PYTHONPATH: oldPython,
    PYTHONIOENCODING: 'utf-8',
    DAILYSCREEN_DATA_DIR: checkDir,
    DAILYSCREEN_MARKET_AUTO: '0',
    DAILYSCREEN_RUN_VERSION: evidence.oldPackage.version,
  }
  const result = spawnSync(python, ['-m', 'dailyscreen_plugin', '--data-dir', checkDir], {
    cwd: oldPackageDir,
    env,
    input: '',
    encoding: 'utf8',
    timeout: 60_000,
  })
  const after = existsSync(copiedDb) ? sha256File(copiedDb) : null
  let failure = null
  try {
    failure = JSON.parse(readFileSync(path.join(checkDir, 'core-startup.json'), 'utf8'))
  } catch {
    failure = null
  }
  return {
    exitCode: result.status,
    changed: before !== after,
    failure,
    stdoutTail: (result.stdout ?? '').trim().split(/\r?\n/).slice(-4),
    stderrTail: (result.stderr ?? '').trim().split(/\r?\n/).slice(-4),
  }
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

/** 本轮从上一份正式规则包启动，不依赖日用 Home 中已退役的 stdio 包。 */
async function verifyPlanUpgrade() {
  const previous = '0.9.0-core.181'
  const home = path.join(devRoot, 'plans', '.dsh')
  const profile = 'dailyscreen-plans'
  const program = path.join(root, 'scripts', 'migration-plans.py')
  const check = (cli, baseline) => {
    const args = [program, path.join(cli.profileDir,'node_modules',meta.name), dataDir]
    if (baseline) args.push(JSON.stringify(baseline))
    const run = spawnSync(python, args, {encoding:'utf8', timeout:120_000})
    if (run.status !== 0) throw Error(run.stderr || run.stdout || run.error?.message)
    return JSON.parse(run.stdout.trim())
  }
  const start = async (cli, version) => {
    const host=await spawnHost({home,profile,cli,label:version}).ready()
    // status 只准备运行目录。第一个真实业务请求才会启动原 Core 或触发维护交接。
    const first = (await host.api(statusPath)).body
    require(first?.plugin?.version===version && first?.isolation?.dataDir===dataDir, '开始前核对包与隔离数据目录')
    await host.api('/dailyscreen/api/monitoring/daily/parameters',{method:'POST',body:'{}'})
    const status=await waitForValue(async()=>{
      const probe=(await host.api(statusPath)).body
      return probe?.runtime?.currentVersion===version && probe
    },45_000)
    require(status?.plugin?.version===version && status?.isolation?.dataDir===dataDir, '隔离宿主及实际 Core 版本 '+version)
    if (version===meta.version) {
      const hub=await host.api('/dailyscreen/api/monitoring/daily/hub',{method:'POST',body:JSON.stringify({op:'catalog'})})
      require(hub.body?.plans?.length===4, '宿主读回三榜和使用过的一份自定义方案')
    }
    await stopHost(host)
    require(await waitFor(()=>!existsSync(path.join(dataDir,'worker.lock')),30_000),'该轮 Core 已释放数据目录')
  }
  try {
    const source=dshCli(home, profile, previous)
    source.ensureProfile()
    prepareMarketFixture(devRoot)
    source.installPlugin({reuse:true})
    const baseline=check(source)
    ok('旧包独立样本 · schema '+baseline.schema+' · '+baseline.evaluations.length+' 次正式发布 · '+sha256File(source.tarball))
    await start(source,previous)
    const candidate=dshCli(home,profile,meta.version)
    candidate.installPlugin()
    for (const phase of ['升级','冷启动']) {
      await start(candidate,meta.version)
      const result=check(candidate,baseline)
      ok(phase+' · schema '+result.schema+' · 参数与停用状态、发布身份、回执、会话引用均保留，未重复发信号或新建跟踪')
    }
    const backups=path.join(dataDir,'backups')
    require(readdirSync(backups).some(folder=>{
      const file=path.join(backups,folder,'backup.json')
      return existsSync(file) && JSON.parse(readFileSync(file,'utf8')).schemaVersion===baseline.schema
    }),'保留迁移前的 schema '+baseline.schema+' 备份')
    ok('本轮包 SHA-256 '+sha256File(candidate.tarball))
  } finally {
    for (const host of hosts) await stopHost(host)
    if(await waitFor(()=>!existsSync(path.join(dataDir,'worker.lock')),30_000)) {
      logRunArtifacts(removeRunArtifacts(devRoot,[dataDir]))
    }
  }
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
    desktop: useDesktop,
    cli: dshCli(path.join(devRoot, 'old', '.dsh'), 'dailyscreen-migration-old', old.version),
  }
  const newNodeA = {
    home: path.join(devRoot, 'new-a', '.dsh'),
    profile: 'dailyscreen-migration-a',
    label: '新端 A',
    desktop: useDesktop,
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
  const originalsNow = treeDigest(path.join(dataDir, 'imports'))
  const cacheNow = treeDigest(path.join(dataDir, 'market-cache'))
  evidence.receipts.originals = { before: live.originals, after: originalsNow }
  evidence.receipts.cache = { before: live.cache, after: cacheNow }
  const originalsPreserved =
    originalsNow.files === (live.originals?.files ?? 0) &&
    originalsNow.sha256 === (live.originals?.sha256 ?? null)
  const cachePreserved =
    cacheNow.files === (live.cache?.files ?? 0) &&
    cacheNow.sha256 === (live.cache?.sha256 ?? null)
  const expectedReceipts = (live.receipts ?? 0) + 1
  evidence.receipts.expectedBeforeMigration = expectedReceipts
  const preserved =
    dbNow.schema === 28 &&
    dbNow.receipts === expectedReceipts &&
    (dbNow.batches ?? 0) >= (live.batches ?? 0) &&
    (dbNow.monitorRuns ?? 0) >= (live.monitorRuns ?? 0) &&
    (dbNow.collabSessions ?? 0) >= (live.collabSessions ?? 0) &&
    originalsPreserved &&
    cachePreserved &&
    backupManifest !== null &&
    backupManifest.schemaVersion === 25 &&
    backupManifest.receipts === expectedReceipts &&
    record.current?.version === meta.version &&
    record.maintenance?.phase === 'resumed'
  recordScenario(
    '候选接入原目录：迁移前备份、schema、全部原件与行情缓存保留',
    preserved,
    `schema ${dbNow.schema}，回执 ${dbNow.receipts}/${live.receipts}，原件 ${originalsNow.files}，缓存 ${cacheNow.files}，备份 schema ${backupManifest?.schemaVersion ?? '无'}`,
  )
  if (!preserved) fail(`迁移后核对未通过：${JSON.stringify({ dbNow, originals: evidence.receipts.originals, cache: evidence.receipts.cache, backup: evidence.receipts.backup, current: record.current?.version })}`)

  step('旧包代码打开迁移后的当前 schema：必须明确拒绝而不是继续写')
  const oldCheck = oldPackageRejectsCurrentSchema()
  evidence.oldSchemaCheck = oldCheck
  const combined = [...oldCheck.stdoutTail, ...oldCheck.stderrTail].join('\n')
  const refused = oldCheck.exitCode !== 0 && oldCheck.changed === false &&
    (oldCheck.failure?.code === 'storage-unavailable' ||
      /storage-unavailable/.test(combined) ||
      /schema 版本 28|schema.*28.*25/i.test(JSON.stringify(oldCheck.failure)) ||
      /schema 版本 28|schema.*28.*25/i.test(combined))
  recordScenario(
    '旧包打开当前 schema 时明确拒绝且不改库',
    refused,
    `退出码 ${oldCheck.exitCode}，code ${oldCheck.failure?.code ?? (/storage-unavailable/.test(combined) ? 'storage-unavailable' : '未记录')}，库${oldCheck.changed ? '已改变' : '未改变'}`,
  )
  if (!refused) fail(`旧包没有安全拒绝当前 schema：${JSON.stringify(oldCheck)}`)

  step('真实宿主 Core：冻结后由发起端中止并恢复业务')
  const freezeStarted = Date.now()
  const aborted = await maintenanceProbe([
    { hello: true },
    { action: 'freeze', input: { target: { version: record.current?.version ?? meta.version } } },
    { action: 'abort' },
  ])
  evidence.timingMs.freezeAbort = Date.now() - freezeStarted
  const afterAbort = await newA.api(executePath, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      requestId: `after-freeze-abort-${runStamp}`,
      command: { name: 'smoke.echo', input: { message: '冻结中止后恢复' } },
    }),
  })
  recordScenario(
    '真实宿主 Core 冻结后发起端中止，业务恢复',
    aborted.thawed === true && aborted.phase === 'rolled-back' && afterAbort.status === 200 && afterAbort.body?.ok === true,
    `abort ${evidence.timingMs.freezeAbort}ms / ${aborted.phase} / HTTP ${afterAbort.status}`,
  )
  if (aborted.thawed !== true || afterAbort.body?.ok !== true) fail(`冻结中止未恢复业务：${JSON.stringify(aborted)}`)
  const beforeSwitchDb = sqliteJson([
    'import sqlite3, sys, json',
    'conn = sqlite3.connect(sys.argv[1])',
    'def count(table):',
    '    try: return conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]',
    '    except sqlite3.Error: return None',
    'print(json.dumps({"receipts": count("receipts"), "monitorRuns": count("monitor_runs")}))',
    'conn.close()',
  ].join('\n'), [path.join(dataDir, 'dailyscreen.sqlite3')])
  evidence.receipts.beforeSwitch = beforeSwitchDb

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

  step('真实插件更新到第二候选，并按候选准备入口完成滚动切换')
  const nextVersion = meta.version.replace(/-core\.(\d+)$/, (_, n) => `-core.${Number(n) + 1}`)
  require(nextVersion !== meta.version, '迁移验收需要正式编号的 Core 版本')
  const candidateB = makeVersionedTarball(nextVersion)
  await stopHost(newA)
  newNodeA.cli.installTarball(candidateB, { verify: true })
  ok(`新端 A 已通过官方插件管理器更新到 ${nextVersion}`)
  const switchStart = Date.now()
  const observedCheck = waitForValue(async () => {
    const state = runtimeRecord().maintenance
    if (state?.target?.version !== nextVersion) return null
    return state.phase === 'self-checking' || state.phase === 'resumed' ? state.phase : null
  }, 120_000, 20)
  const switchingHost = spawnHost(newNodeA)
  await switchingHost.ready()
  const prepared = await waitForValue(async () => {
    const result = await switchingHost.api(statusPath).catch(() => null)
    const versions = result?.body?.runtime?.versions ?? []
    const found = versions.find((entry) => entry.version === nextVersion && entry.ready === true)
    return found ?? null
  }, 120_000)
  if (prepared === null) fail(`更新后没有通过候选准备入口登记 ${nextVersion}`)
  const candidateRecord = runtimeRecord()
  const preparedDir = prepared.dir
  const expectedDir = path.join(dataDir, 'versions', nextVersion)
  require(path.resolve(preparedDir) === path.resolve(expectedDir), `候选目录由插件准备入口写入数据目录：${preparedDir}`)
  require(existsSync(path.join(preparedDir, 'version.json')), '候选目录带版本清单')
  evidence.candidate = {
    version: nextVersion,
    dir: preparedDir,
    digest: prepared.digest,
    manifest: JSON.parse(readFileSync(path.join(preparedDir, 'version.json'), 'utf8')),
  }
  recordScenario(
    '第二候选由插件准备入口复制到数据目录',
    candidateRecord.versions?.[nextVersion]?.ready === true,
    `${nextVersion} / ${prepared.digest?.slice(0, 12) ?? '无摘要'}`,
  )

  const selfChecking = (await observedCheck) === 'self-checking'
  const switched = await waitForValue(async () => {
    const result = await switchingHost.api(statusPath)
    return result.body?.runtime?.currentVersion === nextVersion &&
      result.body.runtime.maintenance?.phase === 'resumed' ? result : null
  }, 120_000)
  if (!switched) fail('等待第二候选自动升级超时')
  evidence.timingMs.switch = Date.now() - switchStart
  const originalsAfterSwitch = treeDigest(path.join(dataDir, 'imports'))
  const cacheAfterSwitch = treeDigest(path.join(dataDir, 'market-cache'))
  const afterSwitchDb = sqliteJson([
    'import sqlite3, sys, json',
    'conn = sqlite3.connect(sys.argv[1])',
    'def count(table):',
    '    try: return conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]',
    '    except sqlite3.Error: return None',
    'print(json.dumps({"receipts": count("receipts"), "monitorRuns": count("monitor_runs")}))',
    'conn.close()',
  ].join('\n'), [path.join(dataDir, 'dailyscreen.sqlite3')])
  evidence.receipts.afterSwitch = {
    originals: originalsAfterSwitch,
    cache: cacheAfterSwitch,
    db: afterSwitchDb,
    selfCheckingObserved: selfChecking,
  }
  evidence.receipts.switch = {
    currentVersion: switched.body.runtime?.currentVersion,
    phase: switched.body.runtime?.maintenance?.phase,
    backupAvailable: switched.body.runtime?.maintenance?.backupAvailable,
  }
  trackCore()
  recordScenario(
    '真实宿主完成自动升级',
    switched.body.runtime?.currentVersion === nextVersion &&
      switched.body.runtime?.maintenance?.reason === 'auto' &&
      switched.body.runtime?.maintenance?.phase === 'resumed' &&
      switched.body.runtime?.maintenance?.backupAvailable === true,
    `${switched.body.runtime?.currentVersion} / ${switched.body.runtime?.maintenance?.phase} / ${evidence.timingMs.switch}ms`,
  )
  recordScenario(
    '切换自检与切换期间不清理原件/缓存，也不产生新业务写入',
    originalsAfterSwitch.sha256 === originalsNow.sha256 &&
      cacheAfterSwitch.sha256 === cacheNow.sha256 &&
      selfChecking &&
      afterSwitchDb.receipts === beforeSwitchDb.receipts &&
      afterSwitchDb.monitorRuns === beforeSwitchDb.monitorRuns,
    `原件 ${originalsAfterSwitch.files}/${originalsNow.files}，缓存 ${cacheAfterSwitch.files}/${cacheNow.files}，自检阶段${!selfChecking ? '未捕获' : '已捕获'}，回执/监控 ${afterSwitchDb.receipts}/${afterSwitchDb.monitorRuns}`,
  )

  const bReconnected = await waitForValue(async () => {
    const result = await newB.api(statusPath).catch(() => null)
    return result !== null && result.status === 200 && result.body?.worker?.runVersion === nextVersion
      ? result.body
      : null
  }, 60_000)
  if (bReconnected === null) fail('兼容端没有按新记录重连到目标版本')
  recordScenario('另一兼容端重连到目标运行版本', true, `${nextVersion} / pid ${bReconnected.worker.pid}`)

  const withoutHeartbeat = bReconnected.worker.disabledCapabilities?.includes('heartbeat') === true
  const missingRequired = await maintenanceProbe([
    { hello: true, requiredCapabilities: ['read', 'execute', 'receipt', 'heartbeat'], expectedError: 'capability-missing' },
  ])
  const incompatibleProtocol = await maintenanceProbe([
    { hello: true, protocols: [coreRecord().protocol + 100], expectedError: 'protocol-mismatch' },
  ])
  const bStillOnline = await newB.api(statusPath)
  const negotiationPassed = withoutHeartbeat && missingRequired.code === 'capability-missing' &&
    incompatibleProtocol.code === 'protocol-mismatch' && bStillOnline.body?.worker?.instanceId === bReconnected.worker.instanceId
  recordScenario('真实跨版本组合：缺可选能力仍接回；缺必需能力或协议不相交时兼容端仍服务',
    negotiationPassed, `heartbeat ${withoutHeartbeat ? '已关闭' : '仍启用'} / ${missingRequired.code} / ${incompatibleProtocol.code}`)
  if (!negotiationPassed) fail('跨版本真实契约核对失败')

  if (live.sampleReceipt !== null) {
    const receipt = await newB.api(`${receiptPath}?requestId=${encodeURIComponent(live.sampleReceipt.requestId)}`)
    const readable = receipt.status === 200 && receipt.body?.ok === true
    evidence.receipts.sampleAfterSwitch = { ...live.sampleReceipt, readable, status: receipt.status }
    recordScenario('切换后另一端仍按原 requestId 读回回执', readable, `HTTP ${receipt.status}`)
    if (!readable) fail('切换后无法从另一端读回原回执')
  }

  step('恢复接单后提交笔记，再中断隔离 Core，核对双端、笔记回执和原件')
  const requestId = `after-resume-note-${runStamp}`
  const noteBody = `恢复接单后的验收笔记 ${runStamp}`
  const note = await newB.api(executePath, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId, command: { name: 'note.create', input: { securityId: '000001.SZ', body: noteBody } } }),
  })
  require(note.status === 200 && note.body?.receipt?.status === 'committed', '新版已返回笔记成功及原请求回执')
  const beforeCrash = coreRecord()
  require(path.resolve(beforeCrash.dataDir) === dataDir && beforeCrash.runVersion === nextVersion &&
    beforeCrash.instanceId === bReconnected.worker.instanceId && beforeCrash.pid === bReconnected.worker.pid &&
    isAlive(beforeCrash.pid), '仅中断已核对身份及位置的本轮隔离 Core')
  const crashStarted = Date.now()
  process.kill(beforeCrash.pid, 'SIGKILL')
  const recovered = await waitForValue(async () => {
    const [a, b] = await Promise.all([switchingHost, newB].map(host => host.api(statusPath).catch(() => null)))
    const worker = a?.body?.worker
    if (worker?.phase !== 'ready' || b?.body?.worker?.phase !== 'ready' || worker.runVersion !== nextVersion ||
        worker.instanceId === beforeCrash.instanceId || worker.instanceId !== b.body.worker.instanceId) return null
    return worker
  }, 30_000)
  if (recovered === null) fail('接单后的 Core 中断后两端未自动接回同一继任实例')
  trackCore()
  evidence.timingMs.afterResumeCrash = Date.now() - crashStarted
  const recoveredNotes = await Promise.all([switchingHost, newB].map(host =>
    host.api(`${receiptPath}?requestId=${encodeURIComponent(requestId)}`)))
  const notesPreserved = recoveredNotes.every(result => result.status === 200 &&
    result.body?.receipt?.requestId === requestId && result.body?.receipt?.status === 'committed' &&
    result.body?.result?.note?.noteId === note.body.result.note.noteId && result.body?.result?.note?.body === noteBody)
  const originalsPreservedAfterCrash = treeDigest(path.join(dataDir, 'imports')).sha256 === originalsAfterSwitch.sha256
  const acceptedState = runtimeRecord()
  const resumed = acceptedState.maintenance?.phase === 'resumed' && acceptedState.maintenance?.resumeBoundary?.version === nextVersion
  evidence.receipts.afterResumeCrash = { requestId, noteId: note.body.result.note.noteId, from: beforeCrash.instanceId,
    to: recovered.instanceId, pid: recovered.pid, notesPreserved, originalsPreserved: originalsPreservedAfterCrash, resumed }
  recordScenario('恢复接单后突然中断，两端自动接回且保留新版笔记、回执和原件',
    notesPreserved && originalsPreservedAfterCrash && resumed, `${recovered.instanceId} / ${evidence.timingMs.afterResumeCrash}ms`)

  step('真实卸载首启动端插件包后，另一端仍从数据目录版本目录继续业务')
  await stopHost(switchingHost)
  newNodeA.cli.removePlugin()
  require(newNodeA.cli.readProfile()?.dependencies?.[meta.name] === undefined, '首启动端 Profile 已不再登记插件包')
  const stillServing = await waitForValue(async () => {
    const result = await newB.api(statusPath).catch(() => null)
    return result !== null && result.status === 200 && result.body?.worker?.phase === 'ready' &&
      result.body?.worker?.runVersion === nextVersion
      ? result.body
      : null
  }, 30_000)
  if (stillServing === null) fail('卸载首启动端插件包后另一端失去 Core')
  const afterRemoval = await newB.api(executePath, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      requestId: `after-uninstall-${runStamp}`,
      command: { name: 'smoke.echo', input: { message: '卸载后仍可用' } },
    }),
  })
  recordScenario(
    '卸载首启动端插件包后另一端继续业务',
    afterRemoval.status === 200 && afterRemoval.body?.ok === true,
    `Core ${stillServing.worker.instanceId} / HTTP ${afterRemoval.status}`,
  )

  await stopHost(newB)
  const idleOk = await waitFor(() => !existsSync(path.join(dataDir, 'core-endpoint.json')) && !existsSync(path.join(dataDir, 'worker.lock')), 60_000)
  recordScenario('验收结束后 Core 按空闲规则收尾', idleOk, idleOk ? '记录与锁已释放' : '仍有残留')
}

async function cleanup() {
  for (const host of hosts) {
    await stopHost(host)
  }
  for (const pid of knownCorePids) {
    if (!isAlive(pid)) continue
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // 已退出
    }
  }
  // 本轮旧库副本（含日用行情缓存副本）与三类暂存目录都是本跑一次性的，收尾即删；
  // 旧包/候选的 tarball 与 old、new-a、new-b 三套固定 Profile 跨轮复用，保留。
  step('收尾：清理本轮数据目录与暂存目录')
  evidence.runArtifacts = removeRunArtifacts(devRoot, [
    dataDir,
    path.join(devRoot, 'old-package', runStamp),
    path.join(devRoot, 'candidates', runStamp),
    path.join(devRoot, 'old-schema-check', runStamp),
  ])
  logRunArtifacts(evidence.runArtifacts)
}

function finalize() {
  const failed = evidence.scenarios.filter((scenario) => !scenario.passed)
  const tarball = path.join(packagesDir, `${meta.name}-${meta.version}.tgz`)
  evidence.package = {
    path: tarball,
    sha256: existsSync(tarball) ? createHash('sha256').update(readFileSync(tarball)).digest('hex').toUpperCase() : null,
  }
  evidence.counts = { passed: evidence.scenarios.length - failed.length, failed: failed.length }
  evidence.hostMode = hostLabel
  evidence.finishedAt = new Date().toISOString()
  mkdirSync(evidenceDir, { recursive: true })
  writeFileSync(path.join(evidenceDir, 'evidence.json'), JSON.stringify(evidence, null, 2))
  const lines = [
    '# 工单 03 旧包迁移与运行版本切换',
    '',
    `- 运行：${runStamp}`,
    `- 候选包：${meta.name}@${meta.version}（${evidence.package.sha256 ?? '未找到 tarball'}）`,
    `- 旧包：${evidence.oldPackage.version}`,
    `- 宿主：DSH ${lock.dsh}（${hostLabel}）`,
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

if (command !== 'verify' && !useDesktop) {
  console.error('用法：node scripts/migration-verify.mjs {verify|verify-desktop}')
  process.exit(2)
}
if (verifyPlans) {
  await verifyPlanUpgrade()
} else {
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
}

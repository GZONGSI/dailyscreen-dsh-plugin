/**
 * 工单 01/02：两个隔离 Web 宿主共用同一数据目录的 Core 生命周期与跨端业务核对。
 *
 * 用真实 DSH Web 宿主（两个独立 DSH Home/Profile，指向同一个 `DAILYSCREEN_DATA_DIR`）
 * 核对：并发首启只有一个 Core、跨端写入与回执、跨批导入与两端独立浏览位置、
 * 待核对操作恢复、协作 Profile 归属/挂起意图与同 ID 隔离、任一端正常退出/强杀/
 * 停用后另一端继续使用原实例、宿主重启接回同一实例、陈旧记录替换、Core 崩溃后的
 * 双端有界恢复、独立数据目录隔离，以及最后一端离开后的空闲收尾。
 *
 * 日用 `~/.dsh`、日用 Web 与桌面实例一律不读写。只操作 `.local/dev-rework/` 下的
 * 隔离 Home、Profile、数据目录与解释器；只按本次记录的 PID 结束进程。
 *
 * 用法：node scripts/core-lifecycle-verify.mjs verify
 */

import { createHash, randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  assertInsideDev,
  createReporter,
  dshCliEntry,
  hasExited,
  isAlive,
  logRunArtifacts,
  loginToHost,
  redactTokens,
  removeRunArtifacts,
  requestJson,
  startSession,
  waitFor,
} from './lib/isolation.mjs'
import { createDshCli } from './lib/dsh-cli.mjs'
import { venvPython } from './lib/venv.mjs'
import { CoreConnection } from '../src/host/core-connection.ts'
import { readCoreEndpoint, readCoreLogTail } from '../src/host/core-files.ts'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const lock = JSON.parse(readFileSync(path.join(root, 'host-lock.json'), 'utf8'))
const meta = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const devRoot = path.join(root, '.local', 'dev-rework')
const packagesDir = path.join(root, '.local', 'pkgs')
const evidenceDir = path.join(root, '.local', 'acceptance', '01-core-lifecycle')
const runStamp = new Date().toISOString().replace(/[:.]/g, '-')
// 每轮证据写自己的时间戳子目录：通过/失败的轮次互不覆盖，旧轮次保持原样供排查与复核。
const runEvidenceDir = path.join(evidenceDir, runStamp)
const baseDataDir = path.resolve(devRoot, `data-core-lifecycle-${runStamp}`)
const otherDataDir = path.resolve(devRoot, `data-core-lifecycle-${runStamp}-b`)
const python = venvPython(devRoot)
const cliEntry = dshCliEntry()

const reporter = createReporter('core')
const { step, ok, bad, assert, require } = reporter

const createdHosts = []
const knownCorePids = new Set()
const scenarios = []
const recoveryTimes = {}
const observations = { hosts: {}, cores: {}, requests: [], final: {} }

function recordScenario(name, passed, detail) {
  scenarios.push({ name, passed, detail, at: new Date().toISOString() })
  console.log(`   ${passed ? '✓' : '✗'} ${name}（${detail}）`)
}

/** 本次隔离实例的进程环境；Home/Profile/数据目录/解释器都钉在隔离根内。 */
function hostEnv(home, profile, dataDir = baseDataDir) {
  assertInsideDev(devRoot, home, 'DSH_HOME')
  assertInsideDev(devRoot, dataDir, '插件数据目录')
  const env = { ...process.env, DSH_HOME: home, DSH_PROFILE: profile }
  delete env.DSH_PROFILE_DIR
  env.DAILYSCREEN_DATA_DIR = dataDir
  env.DAILYSCREEN_MARKET_AUTO = '0'
  // 最后一个宿主离开后 Core 自行收尾；缩短等待以便脚本在有限时间内核对。
  env.DAILYSCREEN_CORE_IDLE_SECONDS = process.env.DAILYSCREEN_CORE_IDLE_SECONDS ?? '2'
  env.DAILYSCREEN_PYTHON = python
  return env
}

/** 三个隔离 profile：A、B 共用主数据目录，C 用另一数据目录核对隔离。 */
const nodes = {
  A: { home: path.join(devRoot, 'core-a', '.dsh'), profile: 'dailyscreen-core-a', label: '宿主 A' },
  B: { home: path.join(devRoot, 'core-b', '.dsh'), profile: 'dailyscreen-core-b', label: '宿主 B' },
  C: { home: path.join(devRoot, 'core-c', '.dsh'), profile: 'dailyscreen-core-c', label: '宿主 C（独立目录）' },
}

for (const node of Object.values(nodes)) {
  node.cli = createDshCli({
    root,
    devRoot,
    dshVersion: lock.dsh,
    home: node.home,
    profile: node.profile,
    env: () => hostEnv(node.home, node.profile),
    packagesDir,
    packageName: meta.name,
    version: meta.version,
  })
}

/** 启动前的目标核对：版本、CLI、tarball、解释器、隔离路径。 */
function checkTargets() {
  step('启动前核对隔离路径、宿主版本、解释器与插件包')
  require(existsSync(cliEntry), `dsh CLI 入口存在：${cliEntry}`)
  require(existsSync(python), `隔离 Python 解释器存在：${python}`)
  assertInsideDev(devRoot, baseDataDir, '主数据目录')
  assertInsideDev(devRoot, otherDataDir, '独立数据目录')
  for (const node of Object.values(nodes)) {
    assertInsideDev(devRoot, node.home, `${node.label} 的 DSH_HOME`)
  }
  const version = nodes.A.cli.hostVersion()
  require(version === lock.dsh, `宿主版本 ${version} 与锁定值 ${lock.dsh} 一致`)
  require(existsSync(nodes.A.cli.tarball), `插件包已打包：${nodes.A.cli.tarball}`)
  ok(`隔离根：${devRoot}`)
  ok(`插件包：${nodes.A.cli.tarball}`)
}

/** 准备并安装三个隔离 profile（已存在则复用）。 */
function prepareProfiles() {
  step('准备隔离 Profile 并安装候选包')
  for (const node of Object.values(nodes)) {
    node.cli.ensureProfile()
  }
  for (const node of Object.values(nodes)) {
    node.cli.installPlugin()
    assert(node.cli.readProfile()?.dependencies?.[meta.name] !== undefined, `${node.label} 的隔离 profile 已登记本插件`)
  }
}

const STATUS = '/dailyscreen/api/status'
const PROBE = '/dailyscreen/api/candidates?limit=1'
const EXECUTE = '/dailyscreen/api/execute'
const RECEIPT = '/dailyscreen/api/receipt'

/**
 * 启动一个隔离 Web 宿主并记录本次启动的进程归属。
 * @returns 运行中的宿主句柄（origin/api 由 `ready()` 建立）
 */
function spawnHost(node, options = {}) {
  const dataDir = options.dataDir ?? baseDataDir
  const env = hostEnv(node.home, node.profile, dataDir)
  // 只按本次隔离 profile 的 `--profile` 归属宿主进程；共享 Core 的命令行是
  // `--data-dir <数据目录>`，不包含 profile 名，不会被误算进宿主会话。
  const needles = [`--profile ${node.profile}`]
  const child = spawn(
    process.execPath,
    [cliEntry, '--profile', node.profile, '--host', '127.0.0.1', '--no-open', '--port', '0'],
    { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const session = startSession({ child, needles })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    stdout += chunk
    process.stdout.write(redactTokens(chunk))
  })
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const host = {
    node,
    dataDir,
    child,
    session,
    exited: false,
    get stdout() {
      return stdout
    },
    get stderr() {
      return stderr
    },
    async origin(timeoutMs = 120_000) {
      const found = await waitFor(() => /https?:\/\/127\.0\.0\.1:\d+/.test(stdout), timeoutMs)
      if (!found) throw new Error(`${node.label} 没有在 ${timeoutMs}ms 内打印 Web 地址\n${stdout}\n${stderr}`)
      return /https?:\/\/127\.0\.0\.1:\d+/.exec(stdout)[0]
    },
    async ready(timeoutMs = 120_000) {
      const origin = await this.origin(timeoutMs)
      const { cookie } = await loginToHost(origin, this)
      const api = (route, init) => requestJson(origin, route, init, cookie)
      let lastStatus = null
      const ready = await waitFor(async () => {
        lastStatus = await api(STATUS).catch(() => null)
        return lastStatus !== null && lastStatus.status === 200 && lastStatus.body?.ready === true
      }, timeoutMs)
      if (!ready) {
        throw new Error(
          `${node.label} 的插件路由没有在 ${timeoutMs}ms 内就绪（HTTP ${lastStatus?.status ?? '未知'}，准备检查 ${JSON.stringify(lastStatus?.body?.python?.checks ?? [])}）\n${stderr.split(/\r?\n/).slice(-20).join('\n')}`,
        )
      }
      this.originUrl = origin
      this.cookie = cookie
      this.api = api
      return this
    },
  }
  createdHosts.push(host)
  return host
}

async function statusOf(host) {
  const response = await host.api(STATUS)
  return { status: response.status, body: response.body }
}

async function probeReady(host) {
  const status = await statusOf(host).catch(() => null)
  if (status?.status !== 200 || status.body?.worker?.phase !== 'ready' || !Number.isInteger(status.body?.worker?.pid)) {
    return null
  }
  return status.body
}

/** 触发一次真实业务读取：Core 按需启动，`/status` 本身不会拉起进程。 */
async function triggerBusiness(host) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await host.api(PROBE).catch((error) => ({ status: 0, body: { error: String(error) } }))
    if (response?.status === 200) return true
    console.log(`   [${host.node.label}] 触发业务读取返回 ${response?.status}：${JSON.stringify(response?.body?.error ?? response?.body).slice(0, 300)}`)
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return false
}

async function waitHostReady(host, timeoutMs = 60_000, { trigger = true } = {}) {
  if (trigger) await triggerBusiness(host)
  const ready = await waitFor(async () => (await probeReady(host)) !== null, timeoutMs)
  if (!ready) {
    const status = await statusOf(host).catch((error) => ({ status: 0, body: { error: String(error) } }))
    console.log(`   [${host.node.label}] 未就绪状态：${JSON.stringify(status.body).slice(0, 1500)}`)
    console.log(`   [${host.node.label}] stderr 尾部：\n${host.stderr.split(/\r?\n/).slice(-15).join('\n')}`)
  }
  assert(ready, `${host.node.label} 在 ${timeoutMs}ms 内进入 ready`)
  return probeReady(host)
}

async function execute(host, requestId, message, label) {
  const response = await host.api(EXECUTE, {
    method: 'POST',
    body: JSON.stringify({ requestId, command: { name: 'smoke.echo', input: { message } } }),
  })
  const body = response.body
  assert(
    response.status === 200 && body?.status === 'committed' && body?.result?.echo === message,
    `${label}：${host.node.label} 的写入 committed（HTTP ${response.status} / ${body?.result?.echo}）`,
  )
  await ackPending(host, requestId)
  return body
}

async function readReceipt(host, requestId, expectedEcho, label) {
  const response = await host.api(`${RECEIPT}?requestId=${encodeURIComponent(requestId)}`)
  const body = response.body
  assert(
    response.status === 200 && body?.receipt?.requestId === requestId && body?.result?.echo === expectedEcho,
    `${label}：${host.node.label} 按原 requestId 读回跨端回执（HTTP ${response.status}）`,
  )
  return body
}

/** 两步同源调用：先上传暂存，再在指定宿主提交业务命令。 */
async function runCommand(host, requestId, name, input, label = name) {
  const response = await host.api(EXECUTE, {
    method: 'POST',
    body: JSON.stringify({ requestId, command: { name, input } }),
  })
  assert(
    response.status === 200 && response.body?.ok === true,
    `${label}：${host.node.label} 执行 ${name} 成功（HTTP ${response.status} / ${JSON.stringify(response.body?.error ?? '').slice(0, 200)}）`,
  )
  // 模拟工作台页面已收到应答：Host 收到确认后才清理待核对记录。
  await ackPending(host, requestId)
  return response.body
}

/** 页面已收到应答的确认；普通命令由工作台自动发，脚本按同一语义模拟。 */
async function ackPending(host, requestId) {
  await host.api('/dailyscreen/api/pending/ack', {
    method: 'POST',
    body: JSON.stringify({ requestId }),
  }).catch(() => undefined)
}

/**
 * 提交后不等应答：请求已完整发出，服务端处理完并开始应答时立刻断开，
 * 页面既读不到正文也不会发 ack。用于验证「已提交但应答丢失」的恢复入口。
 */
function submitWithoutResponse(host, requestId, name, input) {
  return new Promise((resolve, reject) => {
    const origin = new URL(host.originUrl)
    const payload = JSON.stringify({ requestId, command: { name, input } })
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      if (error === undefined) resolve()
      else reject(error)
    }
    const req = httpRequest({
      hostname: origin.hostname,
      port: origin.port,
      path: EXECUTE,
      method: 'POST',
      headers: {
        cookie: host.cookie,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
    }, (res) => {
      // 服务端已经开始应答：业务已经执行完；页面侧丢弃正文并断开。
      res.destroy()
      req.destroy()
      finish()
    })
    req.setTimeout(15_000, () => {
      req.destroy()
      finish()
    })
    req.on('error', (error) => {
      // 主动 destroy 后也可能收到 ECONNRESET；应答头已经到达时按成功处理。
      if (!settled) finish(error)
    })
    req.end(payload)
  })
}

/** 等一条已提交的待核对记录出现（页面没 ack，所以 Host 必须保留它）。 */
async function waitPendingCommitted(host, requestId, label) {
  let item = null
  const found = await waitFor(async () => {
    const response = await host.api('/dailyscreen/api/pending')
    item = Array.isArray(response.body?.items)
      ? response.body.items.find((row) => row?.requestId === requestId)
      : undefined
    return item?.status === 'committed' ? item : null
  }, 20_000)
  assert(found && item !== null, `${label}：重开后按原 requestId 找到已提交的待核对记录`)
  return item
}

async function noteCount(host, securityId, body) {
  const response = await host.api(`/dailyscreen/api/notes?securityId=${encodeURIComponent(securityId)}`)
  const notes = Array.isArray(response.body?.notes) ? response.body.notes : []
  return notes.filter((note) => note?.body === body).length
}

async function stageFile(host, filePath, name, kind = 'csv') {
  const bytes = readFileSync(filePath)
  const response = await fetch(
    `${host.originUrl}/dailyscreen/api/staging?name=${encodeURIComponent(name)}&kind=${kind}`,
    {
      method: 'POST',
      headers: { cookie: host.cookie, 'content-type': 'application/octet-stream' },
      body: bytes,
      signal: AbortSignal.timeout(20_000),
    },
  )
  const body = await response.json().catch(() => null)
  assert(response.status === 200 && typeof body?.stagingId === 'string', `上传 ${name} 取得暂存引用（HTTP ${response.status}）`)
  return body
}

function endpointRecord(dataDir = baseDataDir) {
  try {
    return JSON.parse(readFileSync(path.join(dataDir, 'core-endpoint.json'), 'utf8'))
  } catch {
    return null
  }
}

function lockRecord(dataDir = baseDataDir) {
  try {
    return JSON.parse(readFileSync(path.join(dataDir, 'worker.lock'), 'utf8'))
  } catch {
    return null
  }
}

function trackCore(dataDir = baseDataDir) {
  const record = endpointRecord(dataDir)
  if (record !== null && Number.isInteger(record.pid)) knownCorePids.add(record.pid)
  return record
}

async function stopHost(host, { force = false } = {}) {
  const pid = host.child.pid
  if (!force && !hasExited(host.child)) {
    host.child.kill('SIGTERM')
    await waitFor(() => hasExited(host.child), 20_000)
  }
  if (force && typeof pid === 'number') {
    spawnSync('taskkill', ['/pid', String(pid), '/F'], { stdio: 'ignore' })
    await waitFor(() => hasExited(host.child), 20_000)
  }
  host.exited = true
}

async function stopAllHosts() {
  for (const host of createdHosts) {
    if (!host.exited) await stopHost(host).catch(() => undefined)
  }
}

/** 等数据目录空闲：连接记录与锁都释放（Core 进程随锁释放退出）。 */
async function waitCoreIdle(dataDir = baseDataDir, timeoutMs = 40_000) {
  return waitFor(() => endpointRecord(dataDir) === null && lockRecord(dataDir) === null, timeoutMs)
}

async function scenario(name, body) {
  step(name)
  const failuresBefore = reporter.failures.length
  try {
    await body()
  } catch (error) {
    bad(`${name} 异常：${error instanceof Error ? error.message : String(error)}`)
  }
  recordScenario(name, reporter.failures.length === failuresBefore, `失败 ${reporter.failures.length - failuresBefore} 项`)
}

async function main() {
  checkTargets()
  mkdirSync(runEvidenceDir, { recursive: true })
  prepareProfiles()

  let hostA = null
  let hostB = null
  let shared = null
  let pendingAfterRestart = null
  let restartNoteBody = null

  await scenario('并发首启：两个隔离 Home 指向同一数据目录，只有一个 Core', async () => {
    const first = spawnHost(nodes.A)
    const second = spawnHost(nodes.B)
    const [a, b] = await Promise.all([first.ready(), second.ready()])
    hostA = a
    hostB = b
    // 两端并发触发首次业务读取：Core 按需启动，争锁的一方退出、另一端接上同一实例。
    await Promise.all([triggerBusiness(a), triggerBusiness(b)])
    const sa = await waitHostReady(a, 60_000, { trigger: false })
    const sb = await waitHostReady(b, 60_000, { trigger: false })
    shared = { instanceId: sa.worker.instanceId, pid: sa.worker.pid }
    observations.hosts = {
      A: { hostPid: sa.isolation.hostPid, corePid: sa.worker.pid, instanceId: sa.worker.instanceId },
      B: { hostPid: sb.isolation.hostPid, corePid: sb.worker.pid, instanceId: sb.worker.instanceId },
    }
    observations.cores.initial = { pid: sa.worker.pid, instanceId: sa.worker.instanceId, dataDir: sa.isolation.dataDir }

    assert(sa.worker.phase === 'ready' && sb.worker.phase === 'ready', '两端都完成握手')
    assert(sa.worker.instanceId === sb.worker.instanceId, `两端连到同一实例（${sa.worker.instanceId} / ${sb.worker.instanceId}）`)
    assert(sa.worker.pid === sb.worker.pid, `两端报告同一个 Core PID（${sa.worker.pid} / ${sb.worker.pid}）`)
    assert(sa.worker.runVersion === meta.version, `连接记录里的运行版本是 ${meta.version}（实际 ${sa.worker.runVersion}）`)
    assert(sa.isolation.dataDir === path.resolve(baseDataDir), `数据目录为本次隔离目录（${sa.isolation.dataDir}）`)
    assert(sa.isolation.hostPid !== sb.isolation.hostPid, '两个宿主是不同进程')
    assert(isAlive(sa.worker.pid), `Core 进程存活（pid ${sa.worker.pid}）`)

    const record = trackCore()
    assert(record !== null && record.instanceId === shared.instanceId && record.pid === shared.pid, '连接记录指向该 Core')
    const lockRecordValue = lockRecord()
    assert(lockRecordValue !== null && lockRecordValue.pid === shared.pid, `锁记录属于同一 Core（${lockRecordValue?.pid}）`)
  })
  if (shared === null) return

  await scenario('跨端业务：一端写入，另一端读回同一回执', async () => {
    const run = randomUUID().slice(0, 8)
    const requestA = `core-verify-a-${run}`
    const requestB = `core-verify-b-${run}`
    await execute(hostA, requestA, 'A 端写入', '跨端业务')
    await readReceipt(hostB, requestA, 'A 端写入', '跨端业务')
    await execute(hostB, requestB, 'B 端写入', '跨端业务')
    await readReceipt(hostA, requestB, 'B 端写入', '跨端业务')
    observations.requests.push(
      { requestId: requestA, echo: 'A 端写入', writtenBy: 'A', readBy: 'B' },
      { requestId: requestB, echo: 'B 端写入', writtenBy: 'B', readBy: 'A' },
    )
  })

  await scenario('跨端业务事实、各自浏览位置与待核对操作', async () => {
    const run = randomUUID().slice(0, 8)
    const sample = path.join(root, 'resources', 'samples', 'csv', 'watchlist-utf8.csv')
    const secondSample = path.join(root, 'resources', 'samples', 'csv', 'pool-gbk-semicolon.csv')
    const liteSample = path.join(root, 'resources', 'samples', 'csv', 'wencai-api-20260910.csv')
    const staging = await stageFile(hostA, sample, `core02-watchlist-${run}.csv`)
    const stagingSecond = await stageFile(hostA, secondSample, `core02-pool-${run}.csv`)
    const stagingLite = await stageFile(hostA, liteSample, `core02-wencai-${run}.csv`)
    const importRequest = `core02-import-${run}`
    const existingReceipt = observations.requests[0]
    require(existingReceipt !== undefined, '已保留上一场景的跨端写入回执')
    const time = async (perform) => {
      const start = performance.now()
      return { value: await perform(), ms: Math.round(performance.now() - start) }
    }
    const importInFlight = time(() => runCommand(
      hostA,
      importRequest,
      'import.submit',
      {
        sources: [
          { kind: 'csv', name: `core02-watchlist-${run}.csv`, stagingId: staging.stagingId },
          { kind: 'csv', name: `core02-pool-${run}.csv`, stagingId: stagingSecond.stagingId },
          { kind: 'csv', name: `core02-wencai-${run}.csv`, stagingId: stagingLite.stagingId },
        ],
      },
      '跨端导入',
    ))
    const [submitted, query, receipt] = await Promise.all([
      importInFlight,
      time(() => hostB.api('/dailyscreen/api/candidates?limit=10')),
      time(() => readReceipt(hostB, existingReceipt.requestId, existingReceipt.echo, '导入期间查既有回执')),
    ])
    observations.concurrentImport = {
      sample: path.basename(liteSample),
      sha256: createHash('sha256').update(readFileSync(liteSample)).digest('hex'),
      requestId: importRequest,
      importMs: submitted.ms,
      queryMs: query.ms,
      receiptMs: receipt.ms,
    }
    assert(submitted.value.status === 'committed', `跨批导入已提交（${submitted.value.status}）`)
    assert(query.value.status === 200 && query.ms < 30_000 && receipt.ms < 30_000,
      `Lite 原件导入期间另一端能查事实和回执（查询 ${query.ms}ms / 回执 ${receipt.ms}ms / 导入 ${submitted.ms}ms）`)

    const endpoint = readCoreEndpoint(baseDataDir)
    require(endpoint !== null && endpoint.instanceId === shared.instanceId, '队列测试限定到本轮共享 Core')
    const busyConnection = await CoreConnection.open({ endpoint, dataDir: baseDataDir,
      expectedInstanceId: shared.instanceId, client: { kind: 'test', pid: process.pid, version: meta.version } })
    try {
      const burst = Promise.allSettled(Array.from({ length: 128 }, () => busyConnection.read('system.status')))
      const available = await time(() => readReceipt(hostB, existingReceipt.requestId, existingReceipt.echo, '单连接饱和期间查回执'))
      const results = await burst
      const busy = results.filter(item => item.status === 'rejected' && item.reason?.code === 'busy').length
      const writerClosed = busyConnection.closed && readCoreLogTail(baseDataDir).some(line => line.includes('出站队列已满'))
      observations.connectionPressure = { sent: results.length, busy, writerClosed, otherHostReceiptMs: available.ms }
      assert((busy > 0 || writerClosed) && available.ms < 30_000,
        `单连接压力下${writerClosed ? '出站队列已满，故障连接关闭' : `明确返回 busy（${busy}/${results.length}）`}，另一端查回执 ${available.ms}ms`)
    } finally {
      busyConnection.close()
    }

    // 另一端读到同一份跨批批次与候选事实。
    const batchesB = await hostB.api('/dailyscreen/api/import/batches?limit=5')
    const batchRows = Array.isArray(batchesB.body?.batches) ? batchesB.body.batches : []
    assert(
      batchesB.status === 200 && batchRows.filter((row) => row?.requestId === importRequest).length === 3,
      `B 端读到 A 端提交的三个导入批次（${batchRows.length} 条）`,
    )
    const candidatesB = await hostB.api('/dailyscreen/api/candidates?limit=50')
    assert(
      candidatesB.status === 200 && Array.isArray(candidatesB.body?.items) && candidatesB.body.items.length >= 4,
      `B 端读到共享候选（${candidatesB.body?.items?.length ?? 0} 只）`,
    )

    // 两端分别筛选：条件与当前位置互不覆盖。
    await runCommand(hostA, `core02-filter-a-${run}`, 'candidate.filter', {
      filters: { states: ['pending', 'later'] },
      sort: { column: 'name', direction: 'desc' },
    }, 'A 端筛选')
    await runCommand(hostB, `core02-filter-b-${run}`, 'candidate.filter', {
      filters: { states: ['pending', 'later'] },
      sort: { column: 'code', direction: 'asc' },
    }, 'B 端筛选')
    const viewA = await hostA.api('/dailyscreen/api/candidates?limit=1')
    const viewB = await hostB.api('/dailyscreen/api/candidates?limit=1')
    assert(
      viewA.body?.sort?.column === 'name' && viewB.body?.sort?.column === 'code',
      `两端保留各自排序（A=${viewA.body?.sort?.column} / B=${viewB.body?.sort?.column}）`,
    )

    // 应答丢失：请求已提交，页面在收到正文前断开且没有确认；重开后必须找回原结果。
    const lostRequest = `core02-lost-note-${run}`
    const lostBody = `应答丢失的笔记 ${run}`
    await submitWithoutResponse(hostA, lostRequest, 'note.create', {
      securityId: '000001.SZ',
      body: lostBody,
    })
    const pendingItem = await waitPendingCommitted(hostA, lostRequest, '应答丢失')
    assert(pendingItem.known === true, '待核对记录能核对到真实回执，而不是靠重试才首次提交')
    assert(
      await noteCount(hostA, '000001.SZ', lostBody) === 1,
      '应答丢失前业务已经提交且只有一份笔记事实',
    )
    const retried = await hostA.api('/dailyscreen/api/pending/retry', {
      method: 'POST',
      body: JSON.stringify({ requestId: lostRequest }),
    })
    assert(
      retried.status === 200 && ['replayed', 'committed'].includes(retried.body?.status),
      `按原 requestId 重试读回原回执（HTTP ${retried.status} / ${retried.body?.status}）`,
    )
    assert(
      await noteCount(hostA, '000001.SZ', lostBody) === 1,
      '同一 requestId 重试不产生第二份业务事实',
    )
    await ackPending(hostA, lostRequest)
    const pendingAfter = await hostA.api('/dailyscreen/api/pending')
    assert(
      !pendingAfter.body?.items?.some((item) => item.requestId === lostRequest),
      '页面确认收到应答后才清理待核对入口',
    )
  })

  await scenario('跨端原生协作：Profile 归属、挂起意图与同 ID 隔离', async () => {
    const run = randomUUID().slice(0, 8)
    const scope = {
      kind: 'securities',
      label: '跨端协作',
      securities: [{ securityId: '000001.SZ', code: '000001', name: '平安银行' }],
      filters: null,
      groupId: null,
    }
    const reference = {
      source: 'candidate-list',
      applied: null,
      securityCount: 1,
      securities: scope.securities,
    }
    const deliver = (host, requestId) => runCommand(host, requestId, 'collaboration.deliver', {
      sessionId: `core02-native-${run}`,
      scope,
      reference,
      label: '跨端协作',
    }, '协作交付')
    // 所属端 A 先建立会话；B 尚未投递，跨端挂起应命中 A 的记录。
    const a = await deliver(hostA, `core02-deliver-a-${run}`)
    const hold = await runCommand(hostB, `core02-hold-b-${run}`, 'collaboration.hold', {
      sessionId: `core02-native-${run}`,
      reason: '跨端验收挂起',
    }, '跨端挂起')
    assert(hold.result?.session?.hold?.state === 'held', 'Core 立即记录挂起状态')
    assert(hold.result?.session?.nativeHold?.state === 'pending', '原生挂起意图等待所属端执行')
    assert(hold.result?.session?.ownerProfileKey === a.result?.session?.ownerProfileKey, '跨端挂起命中所属端会话')
    assert(hold.result?.native === undefined || hold.result?.native?.held !== true, '非所属端不声称已完成原生挂起')
    const overviewA = await hostA.api('/dailyscreen/api/collaboration/overview')
    const sessionA = (overviewA.body?.sessions ?? []).find((row) => row?.sessionId === `core02-native-${run}`)
    assert(sessionA !== undefined, '所属端读到同一会话')
    assert(
      sessionA?.hold?.state === 'held' && sessionA?.nativeHold?.state === 'pending',
      `所属端看到待执行的原生挂起意图（${sessionA?.nativeHold?.state}）`,
    )

    // 显式继续后恢复业务写入；原生释放同样由所属端执行。
    const resumed = await runCommand(hostB, `core02-resume-b-${run}`, 'collaboration.resume', {
      sessionId: `core02-native-${run}`,
    }, '跨端继续')
    assert(resumed.result?.session?.hold?.state === 'released', '显式继续解除业务挂起')
    assert(
      resumed.result?.session?.nativeHold?.state === 'release-pending',
      '原生继续仍等待所属端执行',
    )

    // 同一原生会话 ID 在另一个 Profile 投递时建立独立记录，不与所属端混用。
    const b = await deliver(hostB, `core02-deliver-b-${run}`)
    assert(a.result?.session?.sessionKey !== b.result?.session?.sessionKey, '同一原生会话 ID 在两个 Profile 各有一条记录')
    assert(
      a.result?.session?.ownerProfileKey !== b.result?.session?.ownerProfileKey,
      `两端各自的所属 Profile 不同（${a.result?.session?.ownerProfileKey} / ${b.result?.session?.ownerProfileKey}）`,
    )

    // 两端各自用本端交付令牌绑定固定输入：同名原生 ID 不得互相串用。
    const bindA = await runCommand(hostA, `core02-bind-a-${run}`, 'collaboration.input.bind', {
      sessionId: `core02-native-${run}`,
      nativeMessageId: `core02-msg-a-${run}`,
      token: a.result.delivery.token,
    }, 'A 端绑定输入')
    const bindB = await runCommand(hostB, `core02-bind-b-${run}`, 'collaboration.input.bind', {
      sessionId: `core02-native-${run}`,
      nativeMessageId: `core02-msg-b-${run}`,
      token: b.result.delivery.token,
    }, 'B 端绑定输入')
    assert(
      bindA.result?.input?.sessionKey === a.result?.session?.sessionKey &&
      bindB.result?.input?.sessionKey === b.result?.session?.sessionKey,
      '同名会话的固定输入各自落在所属端的内部记录',
    )

    // A 的 Agent 在途写入撞上 B 的人工操作：挂起与解除都必须命中 A 的会话。
    const candidates = await hostA.api('/dailyscreen/api/candidates?limit=50')
    const candidate = (candidates.body?.items ?? []).find((item) => item?.securityId === '000001.SZ')
    assert(candidate !== undefined, '跨端协作找到共享候选对象')
    const domainRequest = `core02-domain-${run}`
    await runCommand(hostA, `core02-begin-a-${run}`, 'collaboration.write.begin', {
      requestId: domainRequest,
      sessionId: `core02-native-${run}`,
      inputId: bindA.result.input.inputId,
      objects: [{ kind: 'candidate', id: candidate.candidateId }],
    }, 'A 端登记 Agent 在途写入')
    const conflicted = await runCommand(hostB, `core02-human-b-${run}`, 'candidate.act', {
      action: 'later',
      items: [{ candidateId: candidate.candidateId, expectedRevision: candidate.revision }],
    }, 'B 端人工写入')
    assert(conflicted.status === 'conflict' && conflicted.conflict?.conflictId, '人工写入登记冲突而不是直接提交')
    const conflictId = conflicted.conflict.conflictId
    const choseHuman = await runCommand(hostB, `core02-choose-human-${run}`, 'collaboration.conflict.choose', {
      conflictId,
      choice: 'human',
    }, 'B 端选择人工优先')
    assert(
      choseHuman.result?.sessions?.[0]?.sessionKey === a.result?.session?.sessionKey,
      '人工优先挂起的是写入所属端 A 的会话，而不是 B 自己的同名会话',
    )
    const heldA = await hostA.api('/dailyscreen/api/collaboration/overview')
    const heldSessionA = (heldA.body?.sessions ?? []).find((row) => row?.sessionKey === a.result?.session?.sessionKey)
    assert(heldSessionA?.hold?.state === 'held', 'A 的会话被挂起')
    const choseAgent = await runCommand(hostB, `core02-choose-agent-${run}`, 'collaboration.conflict.choose', {
      conflictId,
      choice: 'agent',
    }, 'B 端改判 Agent 优先')
    assert(
      choseAgent.result?.sessions?.[0]?.sessionKey === a.result?.session?.sessionKey,
      '改判 Agent 优先解除的仍是 A 的会话',
    )
    const releasedA = await hostA.api('/dailyscreen/api/collaboration/overview')
    const releasedSessionA = (releasedA.body?.sessions ?? []).find((row) => row?.sessionKey === a.result?.session?.sessionKey)
    assert(releasedSessionA?.hold?.state === 'released', '改判后 A 的业务挂起解除')
    assert(
      releasedSessionA?.nativeHold?.state === 'release-pending',
      '改判后 A 收到结束原生占位的意图，而不是继续挂起',
    )
    const overviewBAfter = await hostB.api('/dailyscreen/api/collaboration/overview')
    const sessionBAfter = (overviewBAfter.body?.sessions ?? []).find((row) => row?.sessionKey === b.result?.session?.sessionKey)
    assert(sessionBAfter?.hold?.state === 'none', 'B 自己的同名会话没有被误挂起')
    await runCommand(hostA, `core02-settle-a-${run}`, 'collaboration.write.settle', {
      requestId: domainRequest,
      status: 'failed',
      note: '跨端验收占位写入，不提交业务事实',
    }, '结算 A 端占位写入')
  })

  await scenario('首端进程结束（SIGTERM）：另一端继续使用原实例', async () => {
    // 真实提交后丢弃应答：记录落在 A 的宿主目录，A 重开后仍可按原 requestId 找回。
    const run = randomUUID().slice(0, 8)
    pendingAfterRestart = `core02-restart-note-${run}`
    restartNoteBody = `重启前的应答丢失笔记 ${run}`
    await submitWithoutResponse(hostA, pendingAfterRestart, 'note.create', {
      securityId: '000001.SZ',
      body: restartNoteBody,
    })
    await waitPendingCommitted(hostA, pendingAfterRestart, 'A 退出前')
    await stopHost(hostA)
    const record = endpointRecord()
    assert(record !== null && record.pid === shared.pid, '一端退出后连接记录仍在、PID 不变')
    assert(isAlive(shared.pid), '共享 Core 进程仍存活')
    const sb = await waitHostReady(hostB)
    assert(sb.worker.instanceId === shared.instanceId && sb.worker.pid === shared.pid, 'B 端仍报告原实例与 PID')
    await execute(hostB, 'core-verify-after-a-exit', 'A 退出后 B 继续写', '首端进程结束')
    await readReceipt(hostB, 'core-verify-after-a-exit', 'A 退出后 B 继续写', '首端进程结束')
  })

  await scenario('首端在空闲等待内重启：接回同一实例与待核对操作', async () => {
    hostA = await spawnHost(nodes.A).ready()
    const sa = await waitHostReady(hostA)
    assert(sa.worker.instanceId === shared.instanceId, `重启后接回原实例（${sa.worker.instanceId}）`)
    assert(sa.worker.pid === shared.pid, `重启后仍是原 PID（${sa.worker.pid}）`)
    const statusAfter = await statusOf(hostA)
    assert(
      statusAfter.body?.isolation?.hostKey !== undefined,
      `重开后仍有稳定 Profile 身份（${statusAfter.body?.isolation?.hostKey}）`,
    )
    if (pendingAfterRestart !== null) {
      await waitPendingCommitted(hostA, pendingAfterRestart, 'A 重开后')
      const retried = await hostA.api('/dailyscreen/api/pending/retry', {
        method: 'POST',
        body: JSON.stringify({ requestId: pendingAfterRestart }),
      })
      assert(
        retried.status === 200 && ['replayed', 'committed'].includes(retried.body?.status),
        '按原 requestId 读回重开前的提交结果',
      )
      assert(
        restartNoteBody !== null && await noteCount(hostA, '000001.SZ', restartNoteBody) === 1,
        '重开后重试仍只有一份业务事实',
      )
      await ackPending(hostA, pendingAfterRestart)
    }
    await execute(hostA, 'core-verify-a-return', 'A 重启后写入', '首端重启接回')
    await readReceipt(hostB, 'core-verify-a-return', 'A 重启后写入', '首端重启接回')
  })

  await scenario('停用 A 的插件：B 继续使用原实例；重装后 A 接回原实例', async () => {
    await stopHost(hostA)
    nodes.A.cli.removePlugin()
    assert(nodes.A.cli.readProfile()?.dependencies?.[meta.name] === undefined, 'A 的隔离 profile 已移除插件')
    const plainAHost = spawnHost(nodes.A)
    const plainA = await plainAHost.origin()
    const { cookie } = await loginToHost(plainA, plainAHost)
    const gone = await waitFor(async () => {
      const probe = await requestJson(plainA, STATUS, undefined, cookie).catch(() => null)
      return probe !== null && probe.status === 404
    }, 60_000)
    assert(gone, '停用后 A 的插件路由不再注册（404）')
    assert(lockRecord()?.pid === shared.pid, 'A 停用期间 B 仍持有原实例')
    await execute(hostB, 'core-verify-during-disable', 'A 停用期间 B 写入', '停用 A 插件')
    await stopHost(plainAHost)

    nodes.A.cli.installPlugin()
    hostA = await spawnHost(nodes.A).ready()
    const sa = await waitHostReady(hostA)
    assert(sa.worker.instanceId === shared.instanceId && sa.worker.pid === shared.pid, '重装后 A 接回原实例')
    await readReceipt(hostA, 'core-verify-during-disable', 'A 停用期间 B 写入', '停用 A 插件')
  })

  await scenario('强制终止 B 宿主：A 与原实例不受影响，B 重启后接回', async () => {
    const bHostPid = hostB.child.pid
    await stopHost(hostB, { force: true })
    assert(!isAlive(bHostPid), 'B 宿主进程已按实际 PID 强制结束')
    assert(isAlive(shared.pid), 'Core 未被宿主级强杀带走')
    const sa = await waitHostReady(hostA)
    assert(sa.worker.instanceId === shared.instanceId && sa.worker.pid === shared.pid, 'A 仍使用原实例')
    await execute(hostA, 'core-verify-after-b-kill', 'B 强杀后 A 写入', '强制终止 B')
    hostB = await spawnHost(nodes.B).ready()
    const sb = await waitHostReady(hostB)
    assert(sb.worker.instanceId === shared.instanceId && sb.worker.pid === shared.pid, 'B 重启后接回原实例')
    await readReceipt(hostB, 'core-verify-after-b-kill', 'B 强杀后 A 写入', '强制终止 B')
  })

  await scenario('临时关闭全部宿主：Core 按空闲规则收尾并清理记录与锁', async () => {
    await stopAllHosts()
    const idle = await waitCoreIdle()
    assert(idle, '最后一端离开后 Core 空闲收尾（端点与锁都清理）')
    const exited = await waitFor(() => !isAlive(shared.pid), 10_000)
    assert(exited, `Core 进程已经退出（pid ${shared.pid}）`)
    const log = readFileSync(path.join(baseDataDir, 'core.log'), 'utf8')
    assert(/收尾完成/.test(log), '诊断日志记录了收尾完成')
  })

  await scenario('陈旧连接记录：新宿主启动新实例并替换记录', async () => {
    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
    const deadPid = dead.pid ?? 2_147_483_000
    const stale = {
      kind: 'dailyscreen-core',
      protocol: 2,
      instanceId: 'core-stale-dead',
      dataDir: path.resolve(baseDataDir),
      host: '127.0.0.1',
      port: 9,
      token: '0'.repeat(64),
      pid: deadPid,
      startedAt: new Date().toISOString(),
      runVersion: meta.version,
      python: '3.14.6',
      schemaVersion: 25,
      capabilities: ['read', 'execute', 'receipt', 'heartbeat', 'multi-connection'],
    }
    writeFileSync(path.join(baseDataDir, 'core-endpoint.json'), JSON.stringify(stale), 'utf8')
    writeFileSync(
      path.join(baseDataDir, 'worker.lock'),
      JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString() }),
      'utf8',
    )
    hostA = await spawnHost(nodes.A).ready()
    const sa = await waitHostReady(hostA)
    assert(sa.worker.instanceId !== stale.instanceId, `新实例替换陈旧记录（${sa.worker.instanceId}）`)
    assert(sa.worker.pid !== deadPid, `新 Core PID ${sa.worker.pid} 不是陈旧 PID ${deadPid}`)
    const record = trackCore()
    assert(record !== null && record.pid === sa.worker.pid, '连接记录已指向新实例')
    await stopHost(hostA)
    assert(await waitCoreIdle(), '独立启动后按空闲规则收尾')
  })

  await scenario('Core 崩溃：双端有界恢复并保留已提交事实', async () => {
    const crashDir = baseDataDir
    hostA = await spawnHost(nodes.A, { dataDir: crashDir }).ready()
    hostB = await spawnHost(nodes.B, { dataDir: crashDir }).ready()
    const sa = await waitHostReady(hostA)
    const sb = await waitHostReady(hostB)
    assert(sa.worker.instanceId === sb.worker.instanceId, '崩溃前两端连到同一实例')
    await execute(hostA, 'core-verify-before-crash', '崩溃前写入', 'Core 崩溃恢复')
    const oldPid = sa.worker.pid
    knownCorePids.add(oldPid)

    const startedAt = Date.now()
    process.kill(oldPid, 'SIGKILL')
    const recovered = await waitFor(async () => {
      const a = await probeReady(hostA)
      const b = await probeReady(hostB)
      return a !== null && b !== null && a.worker.pid !== oldPid && b.worker.pid === a.worker.pid &&
        a.worker.instanceId === b.worker.instanceId
    }, 40_000)
    recoveryTimes.coreCrashMs = Date.now() - startedAt
    observations.cores.afterCrash = {
      oldPid,
      newPid: (await statusOf(hostA)).body.worker.pid,
      instanceId: (await statusOf(hostA)).body.worker.instanceId,
      recoveryMs: recoveryTimes.coreCrashMs,
    }
    assert(recovered, `两端在 ${recoveryTimes.coreCrashMs}ms 内连到同一继任实例`)

    const afterA = await statusOf(hostA)
    const afterB = await statusOf(hostB)
    assert(afterA.body.worker.pid !== oldPid, `Core PID 已变化（${oldPid} → ${afterA.body.worker.pid}）`)
    assert(afterA.body.worker.instanceId === afterB.body.worker.instanceId, '继任实例 ID 一致')
    assert(afterA.body.worker.restartCount >= 1, `至少一端做了有界自动重启（${afterA.body.worker.restartCount}）`)
    trackCore(crashDir)
    await readReceipt(hostA, 'core-verify-before-crash', '崩溃前写入', 'Core 崩溃恢复')
    await readReceipt(hostB, 'core-verify-before-crash', '崩溃前写入', 'Core 崩溃恢复')
    assert(lockRecord()?.pid === afterA.body.worker.pid, '锁记录已指向继任实例')
  })

  await scenario('独立数据目录：各自运行自己的 Core，互不影响', async () => {
    const mainPid = (await statusOf(hostA)).body.worker.pid
    const hostC = await spawnHost(nodes.C, { dataDir: otherDataDir }).ready()
    const sc = await waitHostReady(hostC)
    assert(sc.worker.pid !== mainPid, `独立目录的 Core PID 不同（${sc.worker.pid} / ${mainPid}）`)
    assert(sc.isolation.dataDir === path.resolve(otherDataDir), 'C 报告自己的数据目录')
    knownCorePids.add(sc.worker.pid)
    await execute(hostC, 'core-verify-c-1', '独立目录写入', '独立数据目录')
    const mainAfter = await statusOf(hostA)
    assert(mainAfter.body.worker.pid === mainPid, '主目录 Core 不受独立目录影响')
    await stopHost(hostC)
    const cGone = await waitFor(() => {
      const record = endpointRecord(otherDataDir)
      return record === null && lockRecord(otherDataDir) === null
    }, 40_000)
    assert(cGone, '独立目录 Core 按自己的空闲规则收尾')
    assert(isAlive(mainPid), '主目录 Core 仍在服务另一端的宿主')
  })

  await scenario('最终收尾：最后一端离开后连接记录、锁与进程都释放', async () => {
    await stopAllHosts()
    const idle = await waitCoreIdle()
    assert(idle, '连接记录与锁已清理')
    const record = endpointRecord()
    assert(record === null, '当前实例的连接记录已删除')
    const log = readFileSync(path.join(baseDataDir, 'core.log'), 'utf8')
    assert(/收尾完成/.test(log), '诊断日志记录最终收尾')
    const survivors = [...knownCorePids].filter((pid) => isAlive(pid))
    observations.final = { corePids: [...knownCorePids], survivors }
    assert(survivors.length === 0, `没有本次启动的 Core 残留（${survivors.join(',') || '无'}）`)
  })
}

function finalize() {
  const report = {
    run: runStamp,
    evidenceDir: runEvidenceDir,
    ticket: '01-shared-core-lifecycle,02-cross-host-business-and-collaboration',
    plugin: { name: meta.name, version: meta.version, tarball: nodes.A.cli.tarball },
    host: { dsh: lock.dsh, cliEntry },
    python,
    devRoot,
    dataDir: baseDataDir,
    otherDataDir,
    scenarios,
    recoveryTimes,
    observations,
    tarball: {
      path: nodes.A.cli.tarball,
      sha256: createHash('sha256').update(readFileSync(nodes.A.cli.tarball)).digest('hex').toUpperCase(),
    },
    failures: reporter.failures,
    counts: { passed: reporter.stats.passed, failed: reporter.stats.failed },
    finishedAt: new Date().toISOString(),
  }
  // 每轮证据不可变：只写本轮目录，不改动或删除此前轮次的 evidence.json / summary.md。
  mkdirSync(runEvidenceDir, { recursive: true })
  writeFileSync(path.join(runEvidenceDir, 'evidence.json'), JSON.stringify(report, null, 2), 'utf8')
  const lines = [
    '# 工单 01/02 双端共用 Core 与跨端业务验收（真实隔离 Web 宿主）',
    '',
    `- 运行：${runStamp}`,
    `- 插件：${meta.name}@${meta.version}`,
    `- 宿主：DSH ${lock.dsh}（Web CLI）`,
    `- 数据目录：\`${baseDataDir}\``,
    `- 独立目录：\`${otherDataDir}\``,
    `- 结果：${report.counts.failed === 0 ? '通过' : `失败 ${report.counts.failed} 项`}（${report.counts.passed} 项断言）`,
    '',
    '| 场景 | 结果 |',
    '| --- | --- |',
    ...scenarios.map((entry) => `| ${entry.name} | ${entry.passed ? '通过' : '失败'} |`),
    '',
    recoveryTimes.coreCrashMs === undefined ? '' : `Core 崩溃到双端恢复：${recoveryTimes.coreCrashMs}ms`,
    '',
  ]
  writeFileSync(path.join(runEvidenceDir, 'summary.md'), lines.join('\n'), 'utf8')
  return runEvidenceDir
}

async function cleanup() {
  for (const host of createdHosts) {
    if (!host.exited && !hasExited(host.child)) {
      try {
        spawnSync('taskkill', ['/pid', String(host.child.pid), '/F'], { stdio: 'ignore' })
      } catch {
        // 已经退出
      }
    }
  }
  for (const pid of knownCorePids) {
    if (isAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // 已经退出
      }
    }
  }
  // 两个数据目录是本轮按时间戳新建的，收尾即删；宿主 Home/Profile 与 venv 跨轮复用，保留。
  step('收尾：清理本轮数据目录')
  observations.cleanup = removeRunArtifacts(devRoot, [baseDataDir, otherDataDir])
  logRunArtifacts(observations.cleanup)
}

const commands = {
  async verify() {
    step('工单 01/02：双端共用 Core 生命周期与跨端业务（真实隔离 Web 宿主）')
    try {
      await main()
    } finally {
      await stopAllHosts().catch(() => undefined)
      await cleanup()
      const dir = finalize()
      // finish 失败时只打印失败清单，这里补印本轮证据目录，失败证据也能直接找到。
      if (reporter.stats.failed > 0) console.log(`证据：${dir}`)
      process.exitCode = reporter.finish(
        reporter.stats.failed === 0
          ? `双端共用 Core 生命周期核对通过（${reporter.stats.passed} 项断言）。证据：${dir}`
          : `双端共用 Core 生命周期核对未通过（${reporter.stats.failed} 项）。证据：${dir}`,
      )
    }
  },
}

const command = commands[process.argv[2]]
if (command === undefined) {
  console.error('用法：node scripts/core-lifecycle-verify.mjs verify')
  process.exit(2)
}
await command()

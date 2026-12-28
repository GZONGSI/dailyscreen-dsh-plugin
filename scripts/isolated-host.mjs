/**
 * 隔离开发宿主：在 `.local/dev-rework/` 准备独立 DSH Home + Profile，安装本插件，
 * 并做一次真实的端到端核对。绝不读取或改写日用 `~/.dsh`。
 *
 * 用法：node scripts/isolated-host.mjs {profile|model|unmodel|install|start|wencai|smoke|verify|verify:restart|outcome|release}
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { copyFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  accessToken,
  assertInsideDev,
  authenticatedGet,
  comboResourcePath,
  createReporter,
  dshCliEntry,
  isAlive,
  logRunArtifacts,
  loginToHost,
  redactTokens,
  removeRunArtifacts,
  requestJson,
  startSession,
  stopSession,
  waitFor,
} from './lib/isolation.mjs'
import { createDshCli } from './lib/dsh-cli.mjs'
import { verifyWorkbench } from './lib/browser.mjs'
import { verifyImportFlow, verifyFormatsAndHandoffs, verifyClassification, verifyObservation } from './lib/import-check.mjs'
import { verifyNativeReference } from './lib/collaboration-check.mjs'
import { verifyRestart } from './lib/restart-check.mjs'
import { removeModelConfig, seedModelConfig } from './lib/model-config.mjs'
import { prepareMarketFixture } from './lib/market-fixture.mjs'
import { verifyOutcome } from './lib/outcome-check.mjs'
import { verifyResearch } from './lib/research-check.mjs'
import { mergeReporterFailures, verifyDisableEnable } from './lib/release-flow.mjs'
import { copyBaselineData, prepareRestoreData, verifyCombinedPath, verifyRestore, verifyUpgrade } from './lib/release-check.mjs'
import { MULTI_QUERY, SINGLE_QUERY, verifyWencaiWeb } from './lib/wencai-check.mjs'
import { venvPython } from './lib/venv.mjs'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const lock = JSON.parse(readFileSync(path.join(root, 'host-lock.json'), 'utf8'))
const meta = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const devRoot = path.join(root, '.local', 'dev-rework')
const home = path.join(devRoot, '.dsh')
// `verify:restart` 会改成专用数据目录（见该命令）；其余命令沿用现有约定。
let dataDir = path.resolve(devRoot, process.env.DAILYSCREEN_WEB_VERIFY_DATA_DIR ?? 'data')
const profile = process.env.DAILYSCREEN_PROFILE ?? 'dailyscreen-dev-rework'
const profileDir = path.join(home, 'profiles', profile)
const packagesDir = path.join(root, '.local', 'pkgs')
const workbenchOnly = process.env.DAILYSCREEN_VERIFY_WORKBENCH_ONLY === '1'
const recordFile = path.join(devRoot, 'host-record.json')
const packageName = meta.name
const cliEntry = dshCliEntry()

// 命令行归属标记：隔离根路径（worker 的 --data-dir、模型与插件路径）与隔离 profile 名
// （宿主进程只带 `--profile <名>`）。日用实例的命令行两者都不会命中。
const needles = [`${devRoot}${path.sep}`, `--profile ${profile}`]

const reporter = createReporter('host')
const { step, ok, bad, assert, require } = reporter

/**
 * 本轮新建、收尾要删的目录。只登记按时间戳新建的那些：固定的 `data`、
 * 隔离 Home/Profile 与 venv 跨轮复用，登记进来就会被下一次收尾删掉。
 */
const runArtifacts = []

/** 按时间戳新建本轮数据目录；显式指定 `DAILYSCREEN_WEB_VERIFY_DATA_DIR` 时由使用者负责。 */
function ownRunDataDir(prefix, runStamp) {
  const explicit = process.env.DAILYSCREEN_WEB_VERIFY_DATA_DIR
  if (explicit !== undefined && explicit !== '') return path.resolve(devRoot, explicit)
  const dir = path.resolve(devRoot, `${prefix}-${runStamp}`)
  runArtifacts.push({ root: devRoot, path: dir })
  return dir
}

/** 隔离实例的进程环境：Home/Profile/数据目录/解释器全部钉在隔离根内。 */
function dshEnv() {
  const env = { ...process.env, DSH_HOME: home, DSH_PROFILE: profile }
  delete env.DSH_PROFILE_DIR
  assertInsideDev(devRoot, home, 'DSH_HOME')
  assertInsideDev(devRoot, dataDir, '数据目录')
  env.DAILYSCREEN_DATA_DIR = dataDir
  // 隔离验收不触发真实行情下载；行情来源用固定样本或显式手动更新。
  env.DAILYSCREEN_MARKET_AUTO = '0'
  // 共享 Core 在最后一条宿主连接离开后按空闲规则退出；隔离验收缩短等待，
  // 让「宿主退出→Core 收尾」在脚本的等待窗口内自然完成，而不是靠强杀兜底。
  env.DAILYSCREEN_CORE_IDLE_SECONDS = process.env.DAILYSCREEN_CORE_IDLE_SECONDS ?? '3'
  // 研究验收需要在固定样本上更新行情后才能从统计入口固定输入；不设时沿用无行情状态。
  const fixture = process.env.DAILYSCREEN_WEB_VERIFY_MARKET_FIXTURE
  if (fixture !== undefined && fixture !== '') {
    assertInsideDev(devRoot, fixture, '行情固定样本')
    env.DAILYSCREEN_MARKET_FIXTURE = fixture
    env.DAILYSCREEN_MARKET_INLINE = '1'
  }
  const python = venvPython(devRoot)
  if (existsSync(python)) env.DAILYSCREEN_PYTHON = python
  return env
}

const dsh = createDshCli({
  root,
  devRoot,
  dshVersion: lock.dsh,
  home,
  profile,
  packagesDir,
  packageName,
  version: meta.version,
  env: dshEnv,
})
const { hostVersion, readProfile, ensureProfile, installPlugin, removePlugin } = dsh

/** 启动前的核对：目标目录、宿主版本、CLI 入口，全部在启动之前摊开。 */
function checkTargets() {
  step('启动前核对目标目录、宿主版本与 CLI')
  assertInsideDev(devRoot, home, 'DSH_HOME')
  ok(`隔离根：${devRoot}`)
  ok(`DSH Home：${home}`)
  ok(`插件数据目录：${dataDir}`)
  ok(`隔离 profile：${profile}（${dsh.profileDir}）`)
  const version = hostVersion()
  // 版本不符就停下：拿别的宿主跑出来的结果不能当作锁定版本的验证。
  require(version === lock.dsh, `宿主版本 ${version} 与锁定值 ${lock.dsh} 一致`)
  require(existsSync(cliEntry), `dsh CLI 入口：${cliEntry}`)
  const python = venvPython(devRoot)
  assertInsideDev(devRoot, python, 'Python 解释器')
  ok(`Python 解释器：${existsSync(python) ? python : `${python}（尚未创建，先运行 pnpm run python:prepare）`}`)
  require(existsSync(dsh.tarball), `插件包已打包：${dsh.tarball}（缺失时先运行 pnpm run pack:plugin）`)
}

const STATUS = '/dailyscreen/api/status'
const EXECUTE = '/dailyscreen/api/execute'
const RECEIPT = '/dailyscreen/api/receipt'

/** 启动隔离宿主并等它打印 Web 地址。 */
function launchHost({ port = 0 } = {}) {
  const child = spawn(
    process.execPath,
    [cliEntry, '--profile', profile, '--host', '127.0.0.1', '--no-open', '--port', String(port)],
    { cwd: root, env: dshEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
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
  // 注意：不能用 Object.assign 挂 getter（它会把当前值抄成数据属性），必须 defineProperties。
  Object.defineProperties(session, {
    stdout: { get: () => stdout },
    stderr: { get: () => stderr },
    origin: {
      value: async (timeoutMs = 120_000) => {
        const found = await waitFor(() => /https?:\/\/127\.0\.0\.1:\d+/.test(stdout), timeoutMs)
        if (!found) throw new Error(`宿主没有在 ${timeoutMs}ms 内打印 Web 地址\n${stdout}\n${stderr}`)
        return /https?:\/\/127\.0\.0\.1:\d+/.exec(stdout)[0]
      },
    },
  })
  return session
}

/** 一轮完整的加载 → 调用 → 收尾核对。 */
async function exercise(label, { smoke = false, previous = null } = {}) {
  step(`${label}：启动隔离宿主并核对加载`)
  const session = launchHost()
  const facts = { origin: null, hostPid: null, workerPid: null, dataDir: null }
  try {
    const origin = await session.origin()
    facts.origin = origin
    console.log(`   Web 地址：${origin}`)
    const { token, cookie } = await loginToHost(origin, session)
    const api = (route, init) => requestJson(origin, route, init, cookie)

    const started = await waitFor(async () => {
      const probe = await api(STATUS).catch(() => null)
      return probe !== null && probe.status === 200
    }, 120_000)
    if (!started) {
      const probe = await api(STATUS).catch((error) => ({ status: 0, body: String(error) }))
      bad(`${label}：插件路由未在 120s 内就绪（${probe.status} ${JSON.stringify(probe.body).slice(0, 400)}）`)
      console.log(session.stderr.split(/\r?\n/).slice(-20).join('\n'))
      return facts
    }

    const status = await api(STATUS)
    const payload = status.body
    assert(status.status === 200, `${label}：GET ${STATUS} → 200`)
    assert(payload?.plugin?.name === packageName, `${label}：状态报文来自 ${packageName}（实际 ${payload?.plugin?.name}）`)
    if (smoke || workbenchOnly || process.env.DAILYSCREEN_VERIFY_STATS_ONLY === '1') {
      require(payload?.plugin?.version === meta.version, `${label}：加载候选版本 ${meta.version}`)
      require(payload?.isolation?.dataDir === dataDir, `${label}：实际数据目录与本轮一致`)
    }

    // 进程归属：报告的宿主进程必须是本次启动新出现的、命令行可归属的进程。
    facts.hostPid = payload?.isolation?.hostPid ?? null
    const evidence = typeof facts.hostPid === 'number' ? session.evidenceFor(facts.hostPid) : null
    assert(evidence !== null, `${label}：宿主进程归属为本次启动（pid ${facts.hostPid}，命令行含 ${evidence ?? '未匹配'}）`)

    facts.dataDir = payload?.isolation?.dataDir ?? null
    if (typeof facts.dataDir === 'string') {
      assertInsideDev(devRoot, facts.dataDir, '报告的数据目录')
      ok(`${label}：数据目录在隔离目录内（${facts.dataDir}）`)
    } else {
      bad(`${label}：状态报文缺少数据目录`)
    }
    assert(
      payload?.python?.source === 'env' || payload?.python?.source === 'config',
      `${label}：解释器来自隔离环境（source ${payload?.python?.source}）`,
    )
    assert((payload?.python?.executable ?? '').startsWith(devRoot), `${label}：解释器在隔离 venv 内（${payload?.python?.executable}）`)
    assert(payload?.ready === true, `${label}：环境准备就绪`)
    if (payload?.ready !== true) {
      for (const check of payload?.python?.checks ?? []) console.log(`      ${check.ok ? '✓' : '✗'} ${check.name}：${check.detail}`)
      if (payload?.python?.nextStep) console.log(`      下一步：${payload.python.nextStep}`)
    }

    const requestId = `verify-${Date.now()}`
    const body = { requestId, command: { name: 'smoke.echo', input: { message: `${label} 的真实调用` } } }
    const execute = { method: 'POST', body: JSON.stringify(body) }
    const anonymous = await requestJson(origin, EXECUTE, execute)
    assert(anonymous.status === 401, `${label}：无会话写入被拒绝（HTTP ${anonymous.status}）`)
    const executed = await api(EXECUTE, execute)
    assert(executed.status === 200 && executed.body?.ok === true, `${label}：一次跨进程调用成功（HTTP ${executed.status}）`)
    assert(executed.body?.status === 'committed', `${label}：调用结果 committed（实际 ${executed.body?.status}）`)
    assert(executed.body?.result?.echo === `${label} 的真实调用`, `${label}：结果回显与请求一致`)

    const replay = await api(EXECUTE, execute)
    assert(replay.body?.status === 'replayed', `${label}：同一 requestId 重放返回 replayed（实际 ${replay.body?.status}）`)

    const conflict = await api(EXECUTE, {
      method: 'POST',
      body: JSON.stringify({ requestId, command: { name: 'smoke.echo', input: { message: '另一份内容' } } }),
    })
    assert(conflict.status === 409, `${label}：同一 requestId 换内容被拒（HTTP ${conflict.status}）`)

    const receiptsPath = `${RECEIPT}?requestId=${encodeURIComponent(requestId)}`
    const anonymousReceipt = await requestJson(origin, receiptsPath)
    assert(anonymousReceipt.status === 401, `${label}：无会话回执读取被拒绝（HTTP ${anonymousReceipt.status}）`)
    const receipt = await api(receiptsPath)
    assert(receipt.status === 200 && receipt.body?.receipt?.requestId === requestId, `${label}：回执可按 requestId 读回`)
    assert(receipt.body?.result?.echo === `${label} 的真实调用`, `${label}：读回的回执带着同一次调用的结果`)

    const after = await api(STATUS)
    facts.workerPid = after.body?.worker?.pid ?? null
    assert(after.body?.worker?.phase === 'ready', `${label}：worker 处于 ready（实际 ${after.body?.worker?.phase}）`)
    assert(typeof facts.workerPid === 'number' && isAlive(facts.workerPid), `${label}：worker 进程存在（pid ${facts.workerPid}）`)
    if (typeof facts.dataDir === 'string') {
      const lockFile = path.join(facts.dataDir, 'worker.lock')
      if (existsSync(lockFile)) {
        const recorded = JSON.parse(readFileSync(lockFile, 'utf8'))
        assert(recorded.pid === facts.workerPid, `${label}：数据目录只有一个活动 worker（锁 pid ${recorded.pid}）`)
      } else {
        bad(`${label}：缺少 worker.lock`)
      }
    }

    if (previous) {
      const imported = previous.imported
      require(imported, '停用前已记录导入请求和批次')
      const receipt = await api(`${RECEIPT}?requestId=${encodeURIComponent(imported.requestId)}`)
      const sources = receipt.body?.result?.sources
      assert(receipt.status === 200 && sources?.[0]?.batchId === imported.firstBatchId &&
        sources?.[1]?.batchId === imported.secondBatchId, '重新启用后原导入回执仍对应相同的两个批次')
      const batch = await api(`/dailyscreen/api/import/batch?batchId=${encodeURIComponent(imported.firstBatchId)}&limit=100`)
      assert(batch.status === 200 && batch.body?.stocks?.some(row => row.code === '000001' && row.name === '平安银行'),
        '重新启用后仍能读到原批次中的平安银行')
      await verifyWorkbench({ origin, token, cookie, devRoot, label, reporter, smoke })
      return facts
    }
    if (!smoke && process.env.DAILYSCREEN_VERIFY_INDICATORS) {
      const { verifyIndicators } = await import('./lib/indicator-check.mjs')
      await verifyIndicators(api, origin, assert)
      return facts
    }
    if (!smoke && (process.env.DAILYSCREEN_VERIFY_CHART || process.env.DAILYSCREEN_VERIFY_IMPORT_DATA_ONLY === '1')) {
      await verifyWorkbench({ origin, token, cookie, devRoot, label, reporter })
      return facts
    }

    const page = await authenticatedGet(origin, cookie, '/')
    assert(page.status === 200, `${label}：带 cookie 的页面可访问（HTTP ${page.status}）`)
    const comboPath = comboResourcePath(page.body, packageName)
    assert(comboPath !== null, `${label}：页面资源清单含本插件的客户端半体`)
    if (comboPath !== null) {
      const bundle = await authenticatedGet(origin, cookie, comboPath)
      assert(bundle.status === 200, `${label}：客户端半体可下载（HTTP ${bundle.status}）`)
      assert(bundle.body.includes(`id: "${packageName}"`), `${label}：客户端半体是宿主约定的模块形态`)
    }

    step(`${label}：通过插件入口完成一次真实的 CSV 导入`)
    facts.imported = await verifyImportFlow({ origin, cookie, label, reporter })
    if (!smoke && process.env.DAILYSCREEN_VERIFY_STATS_ONLY === '1') {
      await verifyWorkbench({ origin, token, cookie, devRoot, label, reporter })
      return facts
    }

    step(`${label}：通过插件入口核对文本、XLSX、链接来源与批次内确认`)
    await verifyFormatsAndHandoffs({ origin, cookie, label, reporter: { assert } })
    const afterImport = await requestJson(origin, STATUS, undefined, cookie)
    facts.workerPid = afterImport.body?.worker?.pid ?? facts.workerPid

    step(`${label}：通过插件入口核对候选队列、归类与连续导航`)
    const classification = await verifyClassification({
      origin,
      cookie,
      label,
      reporter: { assert },
      dataDir: facts.dataDir,
    })

    step(`${label}：通过插件入口核对观察组、关系版本与个股笔记`)
    const observation = await verifyObservation({
      origin,
      cookie,
      label,
      reporter: { assert },
      classification,
    })

    if (smoke || workbenchOnly) {
      await verifyWorkbench({ origin, token, cookie, devRoot, label, reporter, smoke, classification, observation })
      return facts
    }

    step(`${label}：工单01 原生页面对象引用（右栏工作台/附引用/入队绑定）`)
    const nativeReference = await verifyNativeReference({
      origin,
      cookie,
      token,
      devRoot,
      label,
      reporter: { assert },
      dataDir: typeof facts.dataDir === 'string' ? facts.dataDir : dataDir,
      home,
      classification,
    })
    assert(nativeReference.blocked === null, `${label}：工单01 原生引用核对走完全部步骤（阻塞：${nativeReference.blocked ?? '无'}）`)
    assert(nativeReference.firstFailure === null, `${label}：工单01 原生引用断言全部通过（第一处：${nativeReference.firstFailure ?? '无'}）`)

    await verifyWorkbench({ origin, token, cookie, devRoot, label, reporter, classification, observation })
  } finally {
    step(`${label}：停止宿主并核对收尾`)
    await stopSession(session)
    const exited = await waitFor(() => session.child.exitCode !== null || session.child.signalCode !== null, 15_000)
    assert(exited, `${label}：隔离宿主已退出`)
    const gone = await waitFor(() => facts.workerPid === null || !isAlive(facts.workerPid), 20_000)
    assert(gone, `${label}：worker 随宿主退出（pid ${facts.workerPid}）`)
    assert(await waitFor(() => session.newPids().length === 0, 15_000), `${label}：没有残留的受管进程`)
    if (typeof facts.dataDir === 'string') {
      const lockFile = path.join(facts.dataDir, 'worker.lock')
      // 正常停用会自己删锁；宿主被强杀时 worker 可能来不及收尾，此时只要求「锁是陈旧的」。
      if (!existsSync(lockFile)) {
        ok(`${label}：worker.lock 已清理`)
      } else {
        let stalePid = null
        try {
          stalePid = JSON.parse(readFileSync(lockFile, 'utf8'))?.pid ?? null
        } catch {
          stalePid = null
        }
        assert(
          typeof stalePid === 'number' && !isAlive(stalePid),
          `${label}：残留锁已陈旧（pid ${stalePid} 不再存活，下次启动会忽略）`,
        )
        rmSync(lockFile, { force: true })
      }
    }
  }
  return facts
}

/**
 * 隔离宿主用真实模型核对工具调用时，把“当前桌面 profile”的模型配置与凭据复制进隔离
 * Home/Profile。只读日用文件，只写 `.local/dev-rework`；凭据随后由 `removeModelConfig`
 * 清理。实现见 `lib/model-config.mjs`（`verify:restart` 复用同一逻辑）。
 */

const commands = {
  async replace() {
    dataDir = ownRunDataDir('data-replace', Date.now())
    checkTargets()
    const { verifyReplacement } = await import('./lib/replace-check.mjs')
    await verifyReplacement({ dsh, devRoot, launchHost, meta })
  },

  async profile() {
    checkTargets()
    mkdirSync(devRoot, { recursive: true })
    await ensureProfile()
    const bundles = readProfile()?.dsh?.profile?.bundles ?? []
    assert(bundles.includes('@deepseek-ai/dsh-web-app'), `profile 含 Web GUI 束（${bundles.join(', ')}）`)
  },

  async model() {
    checkTargets()
    await ensureProfile()
    seedModelConfig({ home, profileDir, ok })
  },

  async unmodel() {
    checkTargets()
    const restore = removeModelConfig({ home, profileDir, ok })
    // 不能只打印“保留了文件”就成功退出：无法确认原状时隔离环境已经不可信。
    if (restore.restored !== true) {
      bad(`模型配置未完整恢复：${restore.reason ?? '原因未知'}；隔离 Home/Profile 需要手工检查后再使用`)
    }
  },

  async install() {
    checkTargets()
    await ensureProfile()
    installPlugin()
    const profileJson = readProfile()
    assert(profileJson?.dependencies?.[packageName] !== undefined, `profile 依赖已登记 ${packageName}`)
    assert(existsSync(path.join(profileDir, 'node_modules', packageName)), `profile node_modules 里有 ${packageName}`)
  },

  async start() {
    checkTargets()
    const session = launchHost({ port: Number(process.env.DAILYSCREEN_PORT ?? 0) })
    const origin = await session.origin()
    // 地址与 token 可能分段到达；与登录核对共用提取逻辑，并等到 token 真正出现。
    const tokenReady = await waitFor(
      () => accessToken(session.stdout) !== null || session.child.exitCode !== null || session.child.signalCode !== null,
      20_000,
    )
    const token = accessToken(session.stdout)
    if (!tokenReady || token === null) {
      await stopSession(session)
      throw new Error('隔离宿主没有在 20s 内提供登录 token，不能记录为已就绪')
    }
    writeFileSync(
      recordFile,
      `${JSON.stringify({ profile, home, origin, token, hostPid: session.child.pid, startedAt: new Date().toISOString() }, null, 2)}\n`,
      'utf8',
    )
    console.log(`\n隔离宿主运行中：${origin}`)
    console.log(`宿主 pid ${session.child.pid}；记录写入 ${recordFile}；Ctrl+C 退出`)
    const shutdown = async () => {
      await stopSession(session)
      rmSync(recordFile, { force: true })
      process.exit(reporter.finish('隔离宿主已停止。'))
    }
    process.on('SIGINT', () => void shutdown())
    process.on('SIGTERM', () => void shutdown())
    await new Promise((resolve) => session.child.on('exit', resolve))
    bad('隔离宿主自行退出')
  },

  async wencai() {
    const runStamp = new Date().toISOString().replace(/[:.]/g, '-')
    dataDir = ownRunDataDir('data-wencai', runStamp)
    checkTargets()
    await ensureProfile()
    installPlugin()
    const session = launchHost()
    let facts = null
    try {
      const origin = await session.origin()
      const { token, cookie } = await loginToHost(origin, session)
      const ready = await waitFor(async () => {
        const probe = await requestJson(origin, STATUS, undefined, cookie).catch(() => null)
        return probe !== null && probe.status === 200
      }, 120_000)
      require(ready, '插件路由在 120s 内就绪')
      const status = await requestJson(origin, STATUS, undefined, cookie)
      require(path.resolve(status.body?.isolation?.dataDir ?? '') === dataDir, '实际插件数据目录与本轮测试目录一致')
      step(`Web 端问财交接：用本地夹具核对连接、分页、待提交、TXT 与状态恢复（${SINGLE_QUERY} / ${MULTI_QUERY}）`)
      // 例行回归写到 tmp；工单只把最终通过的一轮复制到 .local/acceptance。
      const tmpRoot = path.join(root, '.local', 'tmp', 'wencai-verify')
      const runDir = path.join(tmpRoot, runStamp)
      runArtifacts.push({ root: tmpRoot, path: runDir })
      mkdirSync(runDir, { recursive: true })
      facts = await verifyWencaiWeb({
        origin,
        token,
        cookie,
        label: 'Web 问财',
        reporter,
        devRoot,
        evidenceDir: runDir,
      })
      writeFileSync(
        path.join(runDir, 'wencai-web-report.json'),
        `${JSON.stringify({ at: new Date().toISOString(), queries: { single: SINGLE_QUERY, multi: MULTI_QUERY }, facts }, null, 2)}\n`,
        'utf8',
      )
      ok(`Web 问财核对结果已写入 ${path.join(runDir, 'wencai-web-report.json')}`)
    } finally {
      step('停止隔离宿主并核对收尾')
      await stopSession(session)
      const exited = await waitFor(() => session.child.exitCode !== null || session.child.signalCode !== null, 15_000)
      assert(exited, '隔离宿主已退出')
      assert(await waitFor(() => session.newPids().length === 0, 20_000), '没有残留的受管进程')
    }
    return facts
  },

  async 'verify:restart'() {
    // 专用数据目录：与 `verify`/`wencai` 的固定数据目录分开，避免共享 worker 锁。
    const runStamp = new Date().toISOString().replace(/[:.]/g, '-')
    dataDir = ownRunDataDir('data-01-restart', runStamp)
    assertInsideDev(devRoot, dataDir, '数据目录')
    mkdirSync(dataDir, { recursive: true })
    checkTargets()
    await ensureProfile()
    installPlugin()
    const facts = await verifyRestart({
      root,
      devRoot,
      home,
      dataDir,
      profileDir,
      packageName,
      dshVersion: lock.dsh,
      pluginVersion: meta.version,
      label: '工单01 重启恢复',
      launchHost,
      modelConfig: { seed: seedModelConfig, remove: removeModelConfig },
      reporter: { assert, ok, bad, step },
    })
    return facts
  },

  async research() {
    dataDir = ownRunDataDir('data-10-research', Date.now())
    checkTargets()
    await ensureProfile()
    installPlugin()
    return verifyResearch({ root, devRoot, home, profileDir, dataDir, launchHost,
      label: 'web', hostVersion: lock.dsh, pluginVersion: meta.version })
  },

  async outcome() {
    const runStamp = new Date().toISOString().replace(/[:.]/g, '-')
    dataDir = ownRunDataDir('data-02-outcome', runStamp)
    assertInsideDev(devRoot, dataDir, '数据目录')
    mkdirSync(dataDir, { recursive: true })
    checkTargets()
    await ensureProfile()
    installPlugin()
    return verifyOutcome({
      root,
      devRoot,
      home,
      dataDir,
      profileDir,
      packageName,
      pluginVersion: meta.version,
      hostVersion: lock.dsh,
      label: 'Web 成果',
      launchHost,
      modelConfig: { seed: seedModelConfig, remove: removeModelConfig },
      reporter: { assert, ok, bad, step },
    })
  },

  smoke() {
    return commands.verify(true)
  },

  async verify(smoke = false) {
    if (smoke) {
      dataDir = ownRunDataDir('data-smoke', Date.now())
    } else if (process.env.DAILYSCREEN_VERIFY_INDICATORS) {
      dataDir = ownRunDataDir('data-indicators', Date.now())
    } else if (process.env.DAILYSCREEN_VERIFY_CHART) {
      dataDir = ownRunDataDir('data-chart', Date.now())
      const { seedChartSample } = await import('./lib/chart-check.mjs')
      seedChartSample(venvPython(devRoot), dataDir)
    } else if (process.env.DAILYSCREEN_VERIFY_IMPORT_DATA_ONLY === '1') {
      dataDir = ownRunDataDir('data-06-import-data', new Date().toISOString().replace(/[:.]/g, '-'))
    } else if (process.env.DAILYSCREEN_VERIFY_STATS_ONLY === '1') {
      dataDir = ownRunDataDir('data-stats', Date.now())
      if (!process.env.DAILYSCREEN_WEB_VERIFY_DATA_DIR) {
        const { seedHubSample } = await import('./lib/hub-check.mjs')
        seedHubSample(venvPython(devRoot),dataDir)
      }
    } else {
      // 普通验收也要求首批候选尚未处理，不能沿用上一轮的归类版本。
      dataDir = ownRunDataDir(workbenchOnly ? 'data-workbench' : 'data-verify', Date.now())
    }
    checkTargets()
    await ensureProfile()
    installPlugin({ reuse: smoke || workbenchOnly || process.env.DAILYSCREEN_VERIFY_STATS_ONLY === '1' })
    // 监控与业务统计需要一个可重复的已提交行情样本；不是 Research 固定输入。
    const marketFixture = prepareMarketFixture(devRoot)
    process.env.DAILYSCREEN_WEB_VERIFY_MARKET_FIXTURE = marketFixture
    ok(`行情固定样本：${marketFixture}`)
    const enabledFacts = await exercise(smoke ? 'Web 快速验收' : '启用态', { smoke })
    const focused = workbenchOnly || process.env.DAILYSCREEN_VERIFY_INDICATORS || process.env.DAILYSCREEN_VERIFY_CHART ||
      process.env.DAILYSCREEN_VERIFY_STATS_ONLY === '1' || process.env.DAILYSCREEN_VERIFY_IMPORT_DATA_ONLY === '1'
    const reinstall = smoke ? process.argv.includes('--reinstall') : !focused
    if (!reinstall) return enabledFacts
    const failuresBeforeDisable = reporter.failures.length

    step('停用插件（从 profile 移除）')
    removePlugin()
    assert(readProfile()?.dependencies?.[packageName] === undefined, `profile 依赖已移除 ${packageName}`)
    {
      const session = launchHost()
      try {
        const origin = await session.origin()
        const { cookie } = await loginToHost(origin, session)
        const routeGone = await waitFor(async () => {
          const probe = await requestJson(origin, STATUS, undefined, cookie).catch(() => null)
          return probe !== null && probe.status === 404
        }, 60_000)
        assert(routeGone, '停用后插件路由不再注册（404）')
      } finally {
        await stopSession(session)
        const exited = await waitFor(() => session.child.exitCode !== null || session.child.signalCode !== null, 15_000)
        assert(exited && await waitFor(() => session.newPids().length === 0, 15_000), '停用态宿主已退出')
      }
    }

    step('重新启用插件')
    installPlugin()
    if (reporter.failures.length > failuresBeforeDisable) console.log('   注意：停用环节已有失败，重新启用照常跑完以确认可恢复')
    await exercise('重新启用', { smoke: true, previous: enabledFacts })

    assert(readProfile()?.dependencies?.[packageName] !== undefined, '最终 profile 仍登记本插件')
  },

  async release() {
    checkTargets()
    await ensureProfile()
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const acceptanceDir = path.join(root, '.local', 'acceptance', '05', 'web')
    mkdirSync(acceptanceDir, { recursive: true })
    // 本轮新建目录：不删除/覆盖任何固定验收目录，避免误删仍被进程或 Profile 使用的数据。
    const upgradeDataDir = path.join(devRoot, `data-05-upgrade-web-${stamp}`)
    const combinedDataDir = path.join(devRoot, `data-05-combined-web-${stamp}`)
    const baselineDataDir = path.join(devRoot, 'data-08-web-main')
    const calibrationDataDir = path.join(root, '.local', 'acceptance', '03', 'calibration-data')
    const baselineTarball = path.join(packagesDir, `${packageName}-0.7.0-knowledge.2.tgz`)
    require(existsSync(baselineTarball), `首轮基线包存在：${baselineTarball}`)
    require(existsSync(baselineDataDir), `首轮 Web 数据存在：${baselineDataDir}`)
    copyBaselineData(baselineDataDir, upgradeDataDir, { allowedRoot: devRoot })
    copyBaselineData(calibrationDataDir, combinedDataDir, { allowedRoot: devRoot })
    ok(`升级数据：${upgradeDataDir}`)
    ok(`组合数据：${combinedDataDir}`)
    const fixtureSource = path.join(calibrationDataDir, 'real-market-fixture.json')
    require(existsSync(fixtureSource), `真实行情样本存在：${fixtureSource}`)
    const fixture = path.join(devRoot, `market-fixture-release-${stamp}.json`)
    copyFileSync(fixtureSource, fixture)
    process.env.DAILYSCREEN_WEB_VERIFY_MARKET_FIXTURE = fixture

    const evidence = {
      at: new Date().toISOString(),
      ticket: '05',
      host: 'web',
      dsh: lock.dsh,
      candidate: { version: meta.version, tarball: dsh.tarball, sha256: createHash('sha256').update(readFileSync(dsh.tarball)).digest('hex') },
      baseline: { version: '0.7.0-knowledge.2', tarball: baselineTarball },
      run: { stamp, devRoot },
      data: { upgrade: upgradeDataDir, combined: combinedDataDir, restore: null, marketFixture: fixture },
      upgrade: null,
      combined: null,
      restore: null,
      disabled: null,
      reenabled: null,
      failures: [],
    }
    try {
      dataDir = upgradeDataDir
      dsh.installTarball(baselineTarball)
      step('首轮基线包读取 schema 16 数据，再升级到候选包并再次冷启动')
      evidence.upgrade = await verifyUpgrade({
        launchHost,
        home,
        devRoot,
        evidenceDir: acceptanceDir,
        dataDir: upgradeDataDir,
        baselineVersion: '0.7.0-knowledge.2',
        pluginVersion: meta.version,
        label: 'Web',
        assert,
        installCandidate: () => dsh.installTarball(dsh.tarball, { verify: true }),
      })

      dataDir = combinedDataDir
      step('候选包组合路径：导入 → R1 → 原生引用 → 成果 → 星标 → 复盘 → 统计 → 补数 → 冷启动')
      evidence.combined = await verifyCombinedPath({
        root,
        launchHost,
        devRoot,
        home,
        dataDir: combinedDataDir,
        marketFixturePath: fixture,
        pluginVersion: meta.version,
        label: 'Web',
        assert,
        evidenceDir: acceptanceDir,
        modelConfig: {
          seed: () => {
            seedModelConfig({ home, profileDir: dsh.profileDir, ok })
            return () => {
              const restored = removeModelConfig({ home, profileDir: dsh.profileDir, ok })
              assert(restored.restored === true, `模型配置与凭据已还原（${restored.reason ?? 'ok'}）`)
            }
          },
        },
      })

      step('备份恢复：停止宿主后取一致副本，冷启动读回候选、复盘、星标与统计')
      const restoreDir = prepareRestoreData(combinedDataDir, devRoot, stamp)
      evidence.data.restore = restoreDir
      dataDir = restoreDir
      try {
        evidence.restore = await verifyRestore({
          launchHost,
          restoreDir,
          sourceDataDir: combinedDataDir,
          pluginVersion: meta.version,
          label: 'Web',
          assert,
          facts: evidence.combined,
        })
      } finally {
        dataDir = combinedDataDir
      }

      step('停用与重新启用候选包，核对路由与 worker 收尾')
      await verifyDisableEnable({
        launchHost,
        removePlugin: dsh.removePlugin,
        installTarball: dsh.installTarball,
        tarball: dsh.tarball,
        version: meta.version,
        label: 'Web',
        assert,
        evidence,
      })
    } catch (error) {
      evidence.failures.push(error instanceof Error ? error.message : String(error))
      bad(`候选包两端组合验收失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      mergeReporterFailures(reporter, evidence)
      evidence.confirmed = evidence.failures.length === 0
      const file = path.join(acceptanceDir, `web-release-${stamp}.json`)
      writeFileSync(file, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
      ok(`证据：${file}`)
      if (evidence.failures.length > 0) console.log(`   本轮失败 ${evidence.failures.length} 项，证据已保留`)
    }
  },
}

const command = process.argv[2]
if (command === undefined || commands[command] === undefined) {
  console.error(`用法：node scripts/isolated-host.mjs {${Object.keys(commands).join('|')}}`)
  process.exit(2)
}

try {
  await commands[command]()
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  if (!reporter.failures.includes(message)) reporter.bad(message)
} finally {
  // 本轮按时间戳新建的数据目录与暂存目录一律回收；排查失败时用 DAILYSCREEN_KEEP_DATA=1 保留。
  for (const artifact of runArtifacts) {
    logRunArtifacts(removeRunArtifacts(artifact.root, [artifact.path]))
  }
}

process.exit(reporter.finish('全部核对通过。'))

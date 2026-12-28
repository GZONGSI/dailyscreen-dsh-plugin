/**
 * 隔离的桌面端（官方 Electron 安装）加载核对。
 *
 * 桌面版把「插件宿主」作为 Node 模式的独立进程启动（Electron 主进程用同一 argv 拉起它），
 * 所以这里直接用安装包里的宿主入口复现那条启动路径：
 *   <安装根>\DeepSeek Harness.exe --expose-internals <app.asar>\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\index.js …
 * 好处是不进入 Electron 浏览器进程，也就完全不碰 userData（`--user-data-dir` 会被该可执行文件拒绝），
 * 也不影响系统 `dsh://` 协议关联与日用实例。
 *
 * 用法：node scripts/isolated-desktop.mjs {profile|install|smoke|verify|release|outcome}
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { copyFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { asarHas, readAsarText } from './asar-index.mjs'
import { verifyWorkbench } from './lib/browser.mjs'
import { verifyWencaiWeb } from './lib/wencai-check.mjs'
import { verifyImportFlow, verifyFormatsAndHandoffs, verifyClassification, verifyObservation } from './lib/import-check.mjs'
import { prepareMarketFixture } from './lib/market-fixture.mjs'
import { verifyOutcome } from './lib/outcome-check.mjs'
import { verifyResearch } from './lib/research-check.mjs'
import { mergeReporterFailures, verifyDisableEnable } from './lib/release-flow.mjs'
import { copyBaselineData, prepareRestoreData, verifyCombinedPath, verifyRestore, verifyUpgrade } from './lib/release-check.mjs'
import { removeModelConfig, seedModelConfig } from './lib/model-config.mjs'
import { createDshCli, desktopInstallRoot } from './lib/dsh-cli.mjs'
import {
  assertInsideDev,
  createReporter,
  isAlive,
  logRunArtifacts,
  loginToHost,
  processExecutable,
  redactTokens,
  removeRunArtifacts,
  requestJson,
  startSession,
  stopSession,
  waitFor,
} from './lib/isolation.mjs'
import { ensureVenv, venvPython } from './lib/venv.mjs'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const lock = JSON.parse(readFileSync(path.join(root, 'host-lock.json'), 'utf8'))
const meta = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const devRoot = path.join(root, '.local', 'dev-desktop-rework')
const home = path.join(devRoot, '.dsh')
let dataDir = path.resolve(devRoot, process.env.DAILYSCREEN_DESKTOP_VERIFY_DATA_DIR ?? 'data')
const profile = process.env.DAILYSCREEN_DESKTOP_PROFILE ?? 'dailyscreen-desktop-rework'
const profileDir = path.join(home, 'profiles', profile)
const packagesDir = path.join(root, '.local', 'pkgs')
const workbenchOnly = process.env.DAILYSCREEN_VERIFY_WORKBENCH_ONLY === '1'
const packageName = meta.name

const installRoot = desktopInstallRoot()
const exePath = path.join(installRoot, 'DeepSeek Harness.exe')
const resourcesDir = path.join(installRoot, 'resources')
const asarPath = path.join(resourcesDir, 'app.asar')
const dshDir = path.join(asarPath, 'dsh')
const hostEntry = path.join(dshDir, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js')
const hostEntryInAsar = 'dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js'
const primaryRuntime = path.join(resourcesDir, 'runtime', 'primary-runtime')
const pnpmCli = path.join(primaryRuntime, 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')
const runtimeBin = path.join(resourcesDir, 'runtime', 'bin')

// 命令行归属标记：桌面隔离根（宿主 argv 里的 profile 目录、worker 的 --data-dir 都在其中）。
// 日用桌面实例的 profile 目录在用户自己的 DSH Home 下，不含隔离根，因此不会命中。
const needles = [`${devRoot}${path.sep}`, `--profile ${profile}`]

const PROTOCOL_KEY = 'HKCU\\Software\\Classes\\dsh\\shell\\open\\command'
const STATUS = '/dailyscreen/api/status'
const EXECUTE = '/dailyscreen/api/execute'
const RECEIPT = '/dailyscreen/api/receipt'

const reporter = createReporter('desktop')
const { step, ok, bad, assert, require } = reporter

/** 本轮新建、收尾要删的目录。固定的 `data`、隔离 Home/Profile 与 venv 跨轮复用，不登记。 */
const runArtifacts = []

/** 按时间戳新建本轮数据目录；显式指定 `DAILYSCREEN_DESKTOP_VERIFY_DATA_DIR` 时由使用者负责。 */
function ownRunDataDir(prefix, runStamp) {
  const explicit = process.env.DAILYSCREEN_DESKTOP_VERIFY_DATA_DIR
  if (explicit !== undefined && explicit !== '') return path.resolve(devRoot, explicit)
  const dir = path.resolve(devRoot, `${prefix}-${runStamp}`)
  runArtifacts.push({ root: devRoot, path: dir })
  return dir
}

/** 桌面隔离实例的进程环境：Home、Profile、数据目录和解释器都在同一隔离根。 */
function dshEnv() {
  const env = { ...process.env, DSH_HOME: home, DSH_PROFILE: profile }
  delete env.DSH_PROFILE_DIR
  assertInsideDev(devRoot, home, '桌面 DSH_HOME')
  assertInsideDev(devRoot, dataDir, '桌面数据目录')
  env.DAILYSCREEN_DATA_DIR = dataDir
  // 隔离验收不触发真实行情下载；行情来源用固定样本或显式手动更新。
  env.DAILYSCREEN_MARKET_AUTO = '0'
  // 共享 Core 在最后一条宿主连接离开后按空闲规则退出；隔离验收缩短等待，
  // 让收尾在脚本的等待窗口内自然完成，而不是靠强杀兜底。
  env.DAILYSCREEN_CORE_IDLE_SECONDS = process.env.DAILYSCREEN_CORE_IDLE_SECONDS ?? '3'
  // 工单 06：研究验收使用固定行情样本；与真实联网验证分开记录。
  const fixture = process.env.DAILYSCREEN_DESKTOP_VERIFY_MARKET_FIXTURE
  if (fixture !== undefined && fixture !== '') {
    assertInsideDev(devRoot, fixture, '桌面行情固定样本')
    env.DAILYSCREEN_MARKET_FIXTURE = fixture
    env.DAILYSCREEN_MARKET_INLINE = '1'
  }
  const python = venvPython(devRoot)
  assertInsideDev(devRoot, python, '桌面 Python 解释器')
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
const { hostVersion, readProfile, ensureProfile, installPlugin, installTarball, removePlugin } = dsh

/**
 * 系统 `dsh://` 协议关联的当前目标。
 *
 * 真实 `reg query … /ve` 的输出行形如 `    (Default)    REG_SZ    "…exe" "%1"`——
 * 值名在最前、类型列在中间，所以不能用 `startsWith('REG_SZ')` 判断。
 * 未注册、读取失败、解析失败必须分开返回，否则「两边都读不到」会被误判成「没变化」。
 */
function protocolRegistration() {
  const result = spawnSync('reg', ['query', PROTOCOL_KEY, '/ve'], { encoding: 'utf8' })
  const stdout = result.stdout ?? ''
  const stderr = result.stderr ?? ''
  if (result.status !== 0) {
    const combined = `${stdout}${stderr}`
    if (/unable to find|找不到|未能找到/i.test(combined)) return { state: 'unregistered' }
    const detail = combined.trim().split(/\r?\n/)[0] ?? `reg 退出码 ${String(result.status)}`
    return { state: 'error', detail }
  }
  for (const line of stdout.split(/\r?\n/)) {
    const match = /(?:^|\s)REG_SZ\s+(.*)$/.exec(line.trim())
    if (match !== null) return { state: 'registered', value: match[1].trim() }
  }
  return { state: 'unparsed', detail: stdout.trim().split(/\r?\n/).join(' | ') }
}

function describeRegistration(registration) {
  if (registration.state === 'registered') return `已注册 → ${registration.value}`
  if (registration.state === 'unregistered') return '未注册'
  return `${registration.state}：${registration.detail ?? '无详情'}`
}

/** 只有状态一致（且都注册到同一目标）才算没被改写。 */
function sameRegistration(before, after) {
  if (before.state !== after.state) return false
  return before.state !== 'registered' || before.value === after.value
}

function checkInstallation() {
  step('启动前核对桌面端安装与隔离目录')
  assertInsideDev(devRoot, home, '桌面 DSH_HOME')
  ok(`桌面隔离根：${devRoot}`)
  ok(`桌面 DSH Home：${home}`)
  ok(`桌面数据目录：${dataDir}`)
  ok(`桌面隔离 profile：${profile}（${dsh.profileDir}）`)
  const hasExe = existsSync(exePath)
  assert(hasExe, `桌面端可执行文件存在（${exePath}）`)
  // 宿主入口在 app.asar 里：文件系统看不到它，只能查 asar 目录表。
  const hasHost = existsSync(asarPath) && asarHas(asarPath, hostEntryInAsar)
  assert(hasHost, `桌面宿主入口存在（app.asar:${hostEntryInAsar}）`)
  assert(existsSync(primaryRuntime), `桌面运行时就绪（${primaryRuntime}）`)
  if (!hasExe || !hasHost) throw new Error('桌面端安装不完整，无法继续')
  // 桌面端自带的宿主版本以 asar 内的 dsh/package.json 为准（全局 npm CLI 未必同版本）。
  const bundled = JSON.parse(readAsarText(asarPath, 'dsh/package.json'))
  require(bundled.version === lock.dsh, `桌面宿主版本 ${bundled.version} 与锁定值 ${lock.dsh} 一致`)
  const cliVersion = hostVersion()
  require(cliVersion === lock.dsh, `用于创建隔离 Profile 的 CLI 版本 ${cliVersion} 与锁定值 ${lock.dsh} 一致`)
  ok(`桌面宿主 CLI 入口：app.asar:dsh/lib/bin.js（插件管理走 app.asar:dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js）`)
  const versions = JSON.parse(readFileSync(path.join(resourcesDir, 'runtime', 'versions.json'), 'utf8'))
  console.log(`   运行时版本：node ${versions.node ?? '?'} / pnpm ${versions.pnpm ?? '?'}；锁定宿主 ${lock.dsh}`)
  mkdirSync(devRoot, { recursive: true })
  const python = ensureVenv(devRoot, { log: (line) => console.log(`   ${line}`) })
  assertInsideDev(devRoot, python, '桌面 Python 解释器')
  ok(`桌面 Python 解释器：${python}`)
}

/** 用桌面端自己的宿主入口启动（Node 模式，不进入 Electron 浏览器进程）。 */
function launchDesktopHost() {
  const env = {
    ...dshEnv(),
    ELECTRON_RUN_AS_NODE: '1',
    DSH_DESKTOP_NODE_EXECUTABLE: exePath,
    PATH: `${runtimeBin}${path.delimiter}${process.env.PATH ?? ''}`,
  }
  const child = spawn(exePath, ['--expose-internals', hostEntry, dshDir, profileDir, primaryRuntime, pnpmCli, runtimeBin], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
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
  })
  // 0.3 桌面宿主由父进程通过 IPC 建立本次会话，ready 消息给出实际监听地址。
  const secret = randomBytes(32).toString('base64url')
  session.desktopSecret = secret
  let origin
  child.on('message', message => {
    if (message?.type === 'ready') origin = new URL(message.url).origin
  })
  child.send({ type: 'desktop-auth', secret })
  session.origin = async () => {
    await waitFor(() => origin !== undefined || child.exitCode !== null || child.signalCode !== null, 120_000)
    if (!origin) throw new Error(`桌面宿主未就绪（退出码 ${child.exitCode}）\n${stderr}`)
    return origin
  }
  return session
}

/** 桌面宿主加载插件、完成一次真实调用，再停掉并核对收尾。 */
async function exercise(label, { smoke = false } = {}) {
  step(`${label}：启动桌面宿主并核对加载`)
  const before = protocolRegistration()
  const session = launchDesktopHost()
  const facts = { hostPid: null, workerPid: null }
  try {
    const origin = await session.origin()
    console.log(`   桌面宿主 HTTP 地址：${origin}`)
    const { token, cookie } = await loginToHost(origin, session)
    const api = (route, init) => requestJson(origin, route, init, cookie)

    const started = await waitFor(async () => {
      const probe = await api(STATUS).catch(() => null)
      return probe !== null && probe.status === 200
    }, 120_000)
    if (!started) {
      const probe = await api(STATUS).catch((error) => ({ status: 0, body: String(error) }))
      bad(`${label}：插件路由未就绪（${probe.status} ${JSON.stringify(probe.body).slice(0, 300)}）`)
      console.log(session.stderr.split(/\r?\n/).slice(-20).join('\n'))
      return facts
    }

    const status = await api(STATUS)
    const payload = status.body
    assert(status.status === 200, `${label}：桌面宿主内 GET ${STATUS} → 200`)
    assert(payload?.plugin?.name === packageName, `${label}：状态报文来自 ${packageName}`)
    facts.hostPid = payload?.isolation?.hostPid ?? null
    const evidence = typeof facts.hostPid === 'number' ? session.evidenceFor(facts.hostPid) : null
    assert(facts.hostPid === session.child.pid && evidence !== null, `${label}：宿主进程就是本次启动的进程（pid ${facts.hostPid}）`)
    const reportedDataDir = payload?.isolation?.dataDir
    if (smoke || workbenchOnly || process.env.DAILYSCREEN_VERIFY_STATS_ONLY === '1') {
      require(payload?.plugin?.version === meta.version, `${label}：加载候选版本 ${meta.version}`)
      require(reportedDataDir === dataDir, `${label}：实际数据目录与本轮一致`)
    }
    if (typeof reportedDataDir === 'string') {
      assertInsideDev(devRoot, reportedDataDir, '报告的桌面数据目录')
      ok(`${label}：数据目录在桌面隔离根内（${reportedDataDir}）`)
    } else {
      bad(`${label}：状态报文缺少数据目录`)
    }
    assert(payload?.ready === true, `${label}：环境准备就绪`)
    assert(payload?.python?.executable === venvPython(devRoot), `${label}：解释器在本轮隔离 venv 内`)

    const requestId = `desktop-${Date.now()}`
    const body = { requestId, command: { name: 'smoke.echo', input: { message: `${label} 的桌面端调用` } } }
    const execute = { method: 'POST', body: JSON.stringify(body) }
    const anonymous = await requestJson(origin, EXECUTE, execute)
    assert(anonymous.status === 401, `${label}：无会话写入被拒绝（HTTP ${anonymous.status}）`)
    const executed = await api(EXECUTE, execute)
    assert(executed.status === 200 && executed.body?.status === 'committed', `${label}：桌面宿主里完成一次跨进程调用（HTTP ${executed.status}）`)
    assert(executed.body?.result?.echo === `${label} 的桌面端调用`, `${label}：结果回显一致`)
    const replay = await api(EXECUTE, execute)
    assert(replay.body?.status === 'replayed', `${label}：同一 requestId 重放返回 replayed`)
    const receiptPath = `${RECEIPT}?requestId=${encodeURIComponent(requestId)}`
    const anonymousReceipt = await requestJson(origin, receiptPath)
    assert(anonymousReceipt.status === 401, `${label}：无会话回执读取被拒绝（HTTP ${anonymousReceipt.status}）`)
    const receipt = await api(receiptPath)
    assert(receipt.status === 200 && receipt.body?.receipt?.requestId === requestId, `${label}：回执可按 requestId 读回`)

    const after = await api(STATUS)
    facts.workerPid = after.body?.worker?.pid ?? null
    assert(after.body?.worker?.phase === 'ready', `${label}：worker 处于 ready`)
    assert(typeof facts.workerPid === 'number' && isAlive(facts.workerPid), `${label}：worker 进程存在（pid ${facts.workerPid}）`)
    if (!smoke && process.env.DAILYSCREEN_VERIFY_INDICATORS) {
      const { verifyIndicators } = await import('./lib/indicator-check.mjs')
      await verifyIndicators(api, origin, assert)
      return facts
    }
    if (!smoke && (process.env.DAILYSCREEN_VERIFY_CHART || process.env.DAILYSCREEN_VERIFY_IMPORT_DATA_ONLY === '1')) {
      await verifyWorkbench({ origin, token, cookie, devRoot, label, reporter })
      if (process.env.DAILYSCREEN_VERIFY_CHART) return
      await verifyWencaiWeb({
        origin, token, cookie, devRoot, reporter, handoffOnly: true,
        label: `${label}问财夹具`,
        evidenceDir: path.join(process.env.DAILYSCREEN_VERIFY_IMPORT_DATA_EVIDENCE || dataDir, 'wencai'),
      })
      return
    }
    if (process.platform === 'win32') {
      // 官方桌面宿主是没有控制台的 GUI 子系统进程：控制台子进程会新建可见窗口。
      // 这里直接核对真实进程映像，确保启动器用的是 pythonw.exe 而不是 python.exe。
      const workerExe = processExecutable(facts.workerPid)
      assert(
        /pythonw\.exe$/i.test(workerExe ?? ''),
        `${label}：Core 由 pythonw 启动，不创建控制台窗口（${workerExe ?? '无法读取进程映像'}）`,
      )
    }

    // 在独立浏览器中验证桌面宿主实际提供的页面，不启动 Electron 窗口。
    step(`${label}：在桌面宿主里通过插件入口完成一次真实的 CSV 导入`)
    await verifyImportFlow({ origin, cookie, label, reporter: { assert } })
    if (!smoke && process.env.DAILYSCREEN_VERIFY_STATS_ONLY === '1') {
      await verifyWorkbench({ origin, token, cookie, devRoot, label, reporter })
      return facts
    }

    step(`${label}：在桌面宿主里核对文本、XLSX、链接来源与批次内确认`)
    await verifyFormatsAndHandoffs({ origin, cookie, label, reporter: { assert } })
    const afterImport = await requestJson(origin, STATUS, undefined, cookie)
    facts.workerPid = afterImport.body?.worker?.pid ?? facts.workerPid

    step(`${label}：在桌面宿主里核对候选队列、归类与连续导航`)
    const classification = await verifyClassification({
      origin,
      cookie,
      label,
      reporter: { assert },
      dataDir: reportedDataDir,
    })

    step(`${label}：在桌面宿主里核对观察组、关系版本与个股笔记`)
    const observation = await verifyObservation({
      origin,
      cookie,
      label,
      reporter: { assert },
      classification,
    })

    await verifyWorkbench({ origin, token, cookie, devRoot, label, reporter, smoke, classification, observation })
  } finally {
    step(`${label}：停止桌面宿主并核对收尾`)
    await stopSession(session)
    const exited = await waitFor(() => session.child.exitCode !== null || session.child.signalCode !== null, 15_000)
    assert(exited, `${label}：桌面宿主已退出`)
    const gone = await waitFor(() => facts.workerPid === null || !isAlive(facts.workerPid), 20_000)
    assert(gone, `${label}：worker 随之退出（pid ${facts.workerPid}）`)
    assert(await waitFor(() => session.newPids().length === 0, 15_000), `${label}：没有残留的受管进程`)
    const after = protocolRegistration()
    // 读不到 / 解析不了都不能算「没变化」：那只是没看见，不是没发生。
    require(
      before.state === 'registered' || before.state === 'unregistered',
      `${label}：启动前能读到 dsh:// 关联状态（${describeRegistration(before)}）`,
    )
    require(
      after.state === 'registered' || after.state === 'unregistered',
      `${label}：停止后能读到 dsh:// 关联状态（${describeRegistration(after)}）`,
    )
    assert(sameRegistration(before, after), `${label}：系统 dsh:// 协议关联未被改写（${describeRegistration(after)}）`)
  }
  return facts
}

const commands = {
  async replace() {
    dataDir = ownRunDataDir('data-replace', Date.now())
    checkInstallation()
    const { verifyReplacement } = await import('./lib/replace-check.mjs')
    await verifyReplacement({ dsh, devRoot, launchHost: launchDesktopHost, meta })
  },

  async profile() {
    checkInstallation()
    ensureProfile()
    const bundles = readProfile()?.dsh?.profile?.bundles ?? []
    assert(bundles.includes('@deepseek-ai/dsh-web-app'), `桌面隔离 profile 含 Web GUI 束（${bundles.join(', ')}）`)
  },

  async install() {
    checkInstallation()
    ensureProfile()
    installPlugin()
    assert(readProfile()?.dependencies?.[packageName] !== undefined, `桌面隔离 profile 依赖已登记 ${packageName}`)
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
      if (!process.env.DAILYSCREEN_DESKTOP_VERIFY_DATA_DIR) {
        const { seedHubSample } = await import('./lib/hub-check.mjs')
        seedHubSample(venvPython(devRoot),dataDir)
      }
    } else {
      // 普通验收也要求首批候选尚未处理，不能沿用上一轮的归类版本。
      dataDir = ownRunDataDir(workbenchOnly ? 'data-workbench' : 'data-verify', Date.now())
    }
    checkInstallation()
    ensureProfile()
    installPlugin({ reuse: smoke || workbenchOnly || process.env.DAILYSCREEN_VERIFY_STATS_ONLY === '1' })
    const marketFixture = prepareMarketFixture(devRoot)
    process.env.DAILYSCREEN_DESKTOP_VERIFY_MARKET_FIXTURE = marketFixture
    ok(`行情固定样本：${marketFixture}`)
    await exercise(smoke ? '桌面内置宿主快速验收' : '桌面端启用态', { smoke })
    assert(readProfile()?.dependencies?.[packageName] !== undefined, '最终桌面隔离 profile 仍登记本插件')
  },

  async release() {
    checkInstallation()
    ensureProfile()
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const acceptanceDir = path.join(root, '.local', 'acceptance', '05', 'desktop')
    mkdirSync(acceptanceDir, { recursive: true })
    // 本轮新建目录：不删除/覆盖任何固定验收目录，避免误删仍被进程或 Profile 使用的数据。
    const upgradeDataDir = path.join(devRoot, `data-05-upgrade-desktop-${stamp}`)
    const combinedDataDir = path.join(devRoot, `data-05-combined-desktop-${stamp}`)
    const baselineDataDir = path.join(root, '.local', 'acceptance', '05', 'desktop-baseline')
    const calibrationDataDir = path.join(root, '.local', 'acceptance', '03', 'calibration-data')
    const baselineTarball = path.join(packagesDir, `${packageName}-0.7.0-knowledge.2.tgz`)
    require(existsSync(baselineTarball), `首轮基线包存在：${baselineTarball}`)
    require(existsSync(baselineDataDir), `桌面首轮数据存在：${baselineDataDir}`)
    copyBaselineData(baselineDataDir, upgradeDataDir, { allowedRoot: devRoot })
    copyBaselineData(calibrationDataDir, combinedDataDir, { allowedRoot: devRoot })
    ok(`升级数据：${upgradeDataDir}`)
    ok(`组合数据：${combinedDataDir}`)
    const fixtureSource = path.join(calibrationDataDir, 'real-market-fixture.json')
    require(existsSync(fixtureSource), `真实行情样本存在：${fixtureSource}`)
    const fixture = path.join(devRoot, `market-fixture-release-${stamp}.json`)
    copyFileSync(fixtureSource, fixture)
    process.env.DAILYSCREEN_DESKTOP_VERIFY_MARKET_FIXTURE = fixture

    const evidence = {
      at: new Date().toISOString(),
      ticket: '05',
      host: 'desktop',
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
      installTarball(baselineTarball)
      step('桌面首轮基线包读取 schema 16 数据，再升级到候选包并再次冷启动')
      evidence.upgrade = await verifyUpgrade({
        launchHost: launchDesktopHost,
        home,
        devRoot,
        evidenceDir: acceptanceDir,
        dataDir: upgradeDataDir,
        baselineVersion: '0.7.0-knowledge.2',
        pluginVersion: meta.version,
        label: '桌面端',
        assert,
        installCandidate: () => installTarball(dsh.tarball, { verify: true }),
      })

      dataDir = combinedDataDir
      step('桌面候选包组合路径：导入 → R1 → 原生引用 → 成果 → 星标 → 复盘 → 统计 → 补数 → 冷启动')
      evidence.combined = await verifyCombinedPath({
        root,
        launchHost: launchDesktopHost,
        devRoot,
        home,
        dataDir: combinedDataDir,
        marketFixturePath: fixture,
        pluginVersion: meta.version,
        label: '桌面端',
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

      step('桌面备份恢复：停止宿主后取一致副本，冷启动读回候选、复盘、星标与统计')
      const restoreDir = prepareRestoreData(combinedDataDir, devRoot, stamp)
      evidence.data.restore = restoreDir
      dataDir = restoreDir
      try {
        evidence.restore = await verifyRestore({
          launchHost: launchDesktopHost,
          restoreDir,
          sourceDataDir: combinedDataDir,
          pluginVersion: meta.version,
          label: '桌面端',
          assert,
          facts: evidence.combined,
        })
      } finally {
        dataDir = combinedDataDir
      }

      step('桌面停用与重新启用候选包，核对路由与 worker 收尾')
      await verifyDisableEnable({
        launchHost: launchDesktopHost,
        removePlugin,
        installTarball,
        tarball: dsh.tarball,
        version: meta.version,
        label: '桌面端',
        assert,
        evidence,
      })
    } catch (error) {
      evidence.failures.push(error instanceof Error ? error.message : String(error))
      bad(`桌面候选包组合验收失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      mergeReporterFailures(reporter, evidence)
      evidence.confirmed = evidence.failures.length === 0
      const file = path.join(acceptanceDir, `desktop-release-${stamp}.json`)
      writeFileSync(file, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
      ok(`证据：${file}`)
      if (evidence.failures.length > 0) console.log(`   本轮失败 ${evidence.failures.length} 项，证据已保留`)
    }
  },

  async research() {
    dataDir = ownRunDataDir('data-10-research', Date.now())
    checkInstallation()
    ensureProfile()
    installPlugin()
    return verifyResearch({ root, devRoot, home, profileDir, dataDir, launchHost: launchDesktopHost,
      label: 'desktop', hostVersion: lock.dsh, pluginVersion: meta.version })
  },

  async outcome() {
    const runStamp = new Date().toISOString().replace(/[:.]/g, '-')
    dataDir = ownRunDataDir('data-02-outcome', runStamp)
    assertInsideDev(devRoot, dataDir, '桌面数据目录')
    mkdirSync(dataDir, { recursive: true })
    checkInstallation()
    ensureProfile()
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
      label: '桌面宿主成果',
      launchHost: launchDesktopHost,
      modelConfig: { seed: seedModelConfig, remove: removeModelConfig },
      reporter: { assert, ok, bad, step },
    })
  },
}

const command = process.argv[2]
if (command === undefined || commands[command] === undefined) {
  console.error(`用法：node scripts/isolated-desktop.mjs {${Object.keys(commands).join('|')}}`)
  process.exit(2)
}

try {
  await commands[command]()
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  if (!reporter.failures.includes(message)) reporter.bad(message)
} finally {
  // 本轮按时间戳新建的数据目录一律回收；排查失败时用 DAILYSCREEN_KEEP_DATA=1 保留。
  for (const artifact of runArtifacts) {
    logRunArtifacts(removeRunArtifacts(artifact.root, [artifact.path]))
  }
}

process.exit(reporter.finish('桌面端核对通过。'))

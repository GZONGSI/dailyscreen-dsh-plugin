/**
 * 隔离开发宿主：在 `.local/dev/` 里准备一个独立 DSH Home + Profile，安装本插件，
 * 并做一次真实的端到端核对。绝不读取或改写日用 `~/.dsh`。
 *
 * 用法：node scripts/isolated-host.mjs {profile|install|start|verify}
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  redactTokens,
  requestJson,
  startSession,
  stopSession,
  waitFor,
} from './lib/isolation.mjs'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const lock = JSON.parse(readFileSync(path.join(root, 'host-lock.json'), 'utf8'))
const meta = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const devRoot = path.join(root, '.local', 'dev')
const home = path.join(devRoot, '.dsh')
const dataDir = path.join(devRoot, 'data')
const profile = process.env.DAILYSCREEN_PROFILE ?? 'dailyscreen-dev'
const profileDir = path.join(home, 'profiles', profile)
const packagesDir = path.join(root, '.local', 'pkgs')
const recordFile = path.join(devRoot, 'host-record.json')
const packageName = meta.name
const cliEntry = dshCliEntry()

// 命令行归属标记：隔离根路径（worker 的 --data-dir、模型与插件路径）与隔离 profile 名
// （宿主进程只带 `--profile <名>`）。日用实例的命令行两者都不会命中。
const needles = [`${devRoot}${path.sep}`, `--profile ${profile}`]

const reporter = createReporter('host')
const { step, ok, bad, assert } = reporter

function dshEnv() {
  const env = { ...process.env, DSH_HOME: home, DSH_PROFILE: profile }
  delete env.DSH_PROFILE_DIR
  assertInsideDev(devRoot, home, 'DSH_HOME')
  assertInsideDev(devRoot, dataDir, '数据目录')
  env.DAILYSCREEN_DATA_DIR = dataDir
  const venvPython = venvPythonPath()
  if (existsSync(venvPython)) env.DAILYSCREEN_PYTHON = venvPython
  return env
}

function venvPythonPath() {
  return process.platform === 'win32'
    ? path.join(devRoot, 'venv', 'Scripts', 'python.exe')
    : path.join(devRoot, 'venv', 'bin', 'python')
}

function runDsh(args) {
  if (!existsSync(cliEntry)) {
    throw new Error(`找不到 dsh CLI 入口：${cliEntry}；可设置 DAILYSCREEN_DSH_ENTRY 指向 lib/bin.js`)
  }
  const result = spawnSync(process.execPath, [cliEntry, ...args], {
    cwd: root,
    env: dshEnv(),
    encoding: 'utf8',
    timeout: 180_000,
  })
  if (result.error) throw new Error(`无法运行 dsh：${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(
      `dsh ${args.join(' ')} 退出码 ${String(result.status)}\n${(result.stdout ?? '').trim()}\n${(result.stderr ?? '').trim()}`,
    )
  }
  return result
}

function hostVersion() {
  const result = runDsh(['--version'])
  return (result.stdout ?? '').trim() || (result.stderr ?? '').trim()
}

function readProfile() {
  const file = path.join(profileDir, 'package.json')
  if (!existsSync(file)) return null
  return JSON.parse(readFileSync(file, 'utf8'))
}

function pickInstallTarget() {
  const tarball = path.join(packagesDir, `${packageName}-${meta.version}.tgz`)
  if (existsSync(tarball)) return tarball
  console.log(`   注意：未找到 ${tarball}，改用仓库目录安装（先运行 pnpm run pack:plugin 可验证打包产物）`)
  return root
}

/** 启动前的核对：目标目录、宿主版本、CLI 入口，全部在启动之前摊开。 */
function checkTargets() {
  step('启动前核对目标目录、宿主版本与 CLI')
  assertInsideDev(devRoot, home, 'DSH_HOME')
  ok(`隔离根：${devRoot}`)
  ok(`DSH Home：${home}`)
  ok(`插件数据目录：${dataDir}`)
  ok(`隔离 profile：${profile}（${profileDir}）`)
  const version = hostVersion()
  assert(version === lock.dsh, `宿主版本 ${version} 与锁定值 ${lock.dsh} 一致`)
  const cliOk = existsSync(cliEntry)
  assert(cliOk, `dsh CLI 入口：${cliEntry}`)
  if (!cliOk) throw new Error('找不到 dsh CLI 入口，无法继续')
  const python = venvPythonPath()
  ok(`Python 解释器：${existsSync(python) ? python : `${python}（尚未创建，先运行 pnpm run python:prepare）`}`)
}

function ensureProfile() {
  mkdirSync(home, { recursive: true })
  if (existsSync(path.join(profileDir, 'package.json'))) {
    console.log(`复用已有隔离 profile：${profileDir}`)
    return
  }
  console.log(`创建隔离 profile ${profile}（模板 web）：${profileDir}`)
  // 该命令会用模板重建 profile 并打印配置后退出，不会常驻。
  runDsh(['--profile', profile, '--from-default-profile', 'web', '--dump-config'])
}

function removePlugin() {
  const result = runDsh(['plugin', '--profile', profile, 'remove', packageName])
  console.log((result.stdout ?? '').trim().split(/\r?\n/).slice(-4).join('\n'))
}

function installPlugin() {
  // pnpm 遇到内容相同的 file: 依赖会跳过复制，先移掉再装，保证跑的就是刚打出来的 tarball。
  if (readProfile()?.dependencies?.[packageName] !== undefined) removePlugin()
  const target = pickInstallTarget()
  console.log(`安装 ${packageName} → profile ${profile}（来源 ${target}）`)
  const result = runDsh(['plugin', '--profile', profile, 'add', target])
  console.log((result.stdout ?? '').trim().split(/\r?\n/).slice(-4).join('\n'))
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
async function exercise(label) {
  step(`${label}：启动隔离宿主并核对加载`)
  const session = launchHost()
  const facts = { origin: null, hostPid: null, workerPid: null, dataDir: null }
  try {
    const origin = await session.origin()
    facts.origin = origin
    console.log(`   Web 地址：${origin}`)

    const started = await waitFor(async () => {
      const probe = await requestJson(origin, STATUS).catch(() => null)
      return probe !== null && probe.status === 200
    }, 120_000)
    if (!started) {
      const probe = await requestJson(origin, STATUS).catch((error) => ({ status: 0, body: String(error) }))
      bad(`${label}：插件路由未在 120s 内就绪（${probe.status} ${JSON.stringify(probe.body).slice(0, 400)}）`)
      console.log(session.stderr.split(/\r?\n/).slice(-20).join('\n'))
      return facts
    }

    const status = await requestJson(origin, STATUS)
    const payload = status.body
    assert(status.status === 200, `${label}：GET ${STATUS} → 200`)
    assert(payload?.plugin?.name === packageName, `${label}：状态报文来自 ${packageName}（实际 ${payload?.plugin?.name}）`)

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
    const executed = await requestJson(origin, EXECUTE, { method: 'POST', body: JSON.stringify(body) })
    assert(executed.status === 200 && executed.body?.ok === true, `${label}：一次跨进程调用成功（HTTP ${executed.status}）`)
    assert(executed.body?.status === 'committed', `${label}：调用结果 committed（实际 ${executed.body?.status}）`)
    assert(executed.body?.result?.echo === `${label} 的真实调用`, `${label}：结果回显与请求一致`)

    const replay = await requestJson(origin, EXECUTE, { method: 'POST', body: JSON.stringify(body) })
    assert(replay.body?.status === 'replayed', `${label}：同一 requestId 重放返回 replayed（实际 ${replay.body?.status}）`)

    const conflict = await requestJson(origin, EXECUTE, {
      method: 'POST',
      body: JSON.stringify({ requestId, command: { name: 'smoke.echo', input: { message: '另一份内容' } } }),
    })
    assert(conflict.status === 409, `${label}：同一 requestId 换内容被拒（HTTP ${conflict.status}）`)

    const receipt = await requestJson(origin, `${RECEIPT}?requestId=${encodeURIComponent(requestId)}`)
    assert(receipt.status === 200 && receipt.body?.receipt?.requestId === requestId, `${label}：回执可按 requestId 读回`)

    const after = await requestJson(origin, STATUS)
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

    // 浏览器半体：像浏览器那样用一次性 token 换 cookie，再确认宿主把本插件的客户端资源发了出来。
    const token = accessToken(session.stdout)
    if (token === null) {
      bad(`${label}：宿主没有打印访问 token，无法核对页面`)
    } else {
      const page = await authenticatedGet(origin, token, '/')
      assert(page.status === 200, `${label}：带 cookie 的页面可访问（HTTP ${page.status}）`)
      const comboPath = comboResourcePath(page.body, packageName)
      assert(comboPath !== null, `${label}：页面资源清单含本插件的客户端半体`)
      if (comboPath !== null) {
        const bundle = await authenticatedGet(origin, token, comboPath)
        assert(bundle.status === 200, `${label}：客户端半体可下载（HTTP ${bundle.status}）`)
        assert(bundle.body.includes(`id: "${packageName}"`), `${label}：客户端半体是宿主约定的模块形态`)
        assert(bundle.body.includes('settings.plugins.tab'), `${label}：客户端半体注册设置里的插件页签`)
      }
    }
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

const commands = {
  async profile() {
    checkTargets()
    mkdirSync(devRoot, { recursive: true })
    await ensureProfile()
    const bundles = readProfile()?.dsh?.profile?.bundles ?? []
    assert(bundles.includes('@deepseek-ai/dsh-web-app'), `profile 含 Web GUI 束（${bundles.join(', ')}）`)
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
    writeFileSync(
      recordFile,
      `${JSON.stringify({ profile, home, origin, hostPid: session.child.pid, startedAt: new Date().toISOString() }, null, 2)}\n`,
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

  async verify() {
    checkTargets()
    await ensureProfile()
    installPlugin()

    await exercise('启用态')
    const failuresBeforeDisable = reporter.failures.length

    step('停用插件（从 profile 移除）')
    removePlugin()
    assert(readProfile()?.dependencies?.[packageName] === undefined, `profile 依赖已移除 ${packageName}`)
    {
      const session = launchHost()
      const origin = await session.origin()
      const routeGone = await waitFor(async () => {
        const probe = await requestJson(origin, STATUS).catch(() => null)
        return probe !== null && probe.status === 404
      }, 60_000)
      assert(routeGone, '停用后插件路由不再注册（404）')
      await stopSession(session)
      assert(await waitFor(() => session.newPids().length === 0, 15_000), '停用态宿主已退出')
    }

    step('重新启用插件')
    installPlugin()
    if (reporter.failures.length > failuresBeforeDisable) console.log('   注意：停用环节已有失败，重新启用照常跑完以确认可恢复')
    await exercise('重新启用')

    assert(readProfile()?.dependencies?.[packageName] !== undefined, '最终 profile 仍登记本插件')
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
  console.error(`\n执行失败：${error instanceof Error ? error.message : String(error)}`)
  reporter.failures.push(error instanceof Error ? error.message : String(error))
}

process.exit(reporter.finish('全部核对通过。'))

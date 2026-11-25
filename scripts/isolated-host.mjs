/**
 * 隔离开发宿主：在 `.local/dev-rework/` 准备独立 DSH Home + Profile，安装本插件，
 * 并做一次真实的端到端核对。绝不读取或改写日用 `~/.dsh`。
 *
 * 用法：node scripts/isolated-host.mjs {profile|install|start|verify}
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs'
import os from 'node:os'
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
  loginToHost,
  redactTokens,
  requestJson,
  startSession,
  stopSession,
  waitFor,
} from './lib/isolation.mjs'
import { createDshCli } from './lib/dsh-cli.mjs'
import { verifyWorkbench } from './lib/browser.mjs'
import { verifyImportFlow, verifyFormatsAndDrafts, verifyClassification, verifyObservation } from './lib/import-check.mjs'
import { verifyNativeReference, verifyCollaboration } from './lib/collaboration-check.mjs'
import { verifyResearch, verifyKnowledge, prepareResearchFixture, writeResearchReport } from './lib/research-check.mjs'
import { MULTI_QUERY, SINGLE_QUERY, verifyWencaiWeb } from './lib/wencai-check.mjs'
import { venvPython } from './lib/venv.mjs'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const lock = JSON.parse(readFileSync(path.join(root, 'host-lock.json'), 'utf8'))
const meta = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const devRoot = path.join(root, '.local', 'dev-rework')
const home = path.join(devRoot, '.dsh')
const dataDir = path.resolve(devRoot, process.env.DAILYSCREEN_WEB_VERIFY_DATA_DIR ?? 'data')
const profile = process.env.DAILYSCREEN_PROFILE ?? 'dailyscreen-dev-rework'
const profileDir = path.join(home, 'profiles', profile)
const packagesDir = path.join(root, '.local', 'pkgs')
const recordFile = path.join(devRoot, 'host-record.json')
const packageName = meta.name
const cliEntry = dshCliEntry()

// 命令行归属标记：隔离根路径（worker 的 --data-dir、模型与插件路径）与隔离 profile 名
// （宿主进程只带 `--profile <名>`）。日用实例的命令行两者都不会命中。
const needles = [`${devRoot}${path.sep}`, `--profile ${profile}`]

const reporter = createReporter('host')
const { step, ok, bad, assert, require } = reporter

/** 隔离实例的进程环境：Home/Profile/数据目录/解释器全部钉在隔离根内。 */
function dshEnv() {
  const env = { ...process.env, DSH_HOME: home, DSH_PROFILE: profile }
  delete env.DSH_PROFILE_DIR
  assertInsideDev(devRoot, home, 'DSH_HOME')
  assertInsideDev(devRoot, dataDir, '数据目录')
  env.DAILYSCREEN_DATA_DIR = dataDir
  // 隔离验收不触发真实行情下载；行情来源用固定样本或显式手动更新。
  env.DAILYSCREEN_MARKET_AUTO = '0'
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
async function exercise(label) {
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
    await verifyImportFlow({ origin, cookie, label, reporter: { assert } })

    step(`${label}：通过插件入口核对文本、XLSX、链接来源与批次内确认`)
    await verifyFormatsAndDrafts({ origin, cookie, label, reporter: { assert } })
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

    step(`${label}：工单05 协作（交付/原生发送/挂起/冲突）`)
    await verifyCollaboration({
      origin,
      cookie,
      token,
      devRoot,
      label,
      reporter: { assert },
      dataDir: typeof facts.dataDir === 'string' ? facts.dataDir : dataDir,
      home,
      installedRoot: path.join(profileDir, 'node_modules', packageName),
      classification,
      skillProbe: true,
    })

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

    step(`${label}：工单06 固定输入（预览/完整数据/交付绑定）`)
    const research = await verifyResearch({
      origin,
      cookie,
      label,
      reporter: { assert },
      runKey: label,
    })

    step(`${label}：工单07 共享知识/方法只读发现入口`)
    const knowledge = await verifyKnowledge({
      origin,
      cookie,
      label,
      reporter: { assert },
    })

    await verifyWorkbench({ origin, token, cookie, devRoot, label, reporter: { assert }, classification, observation, research, knowledge })
    facts.research = research
    facts.knowledge = knowledge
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
 * 清理。真实模型核对的用法见工单 01 评论与 docs/development.md。
 */
const LIVE_HOME = path.join(os.homedir(), '.dsh')
const LIVE_DESKTOP_PATCH = path.join(LIVE_HOME, 'profiles', 'desktop', 'cordis.patch.yml')
const MODEL_BLOCK_IDS = new Set(['llm-pi-ai', 'agent-default-model'])

function extractPatchBlocks(text) {
  const blocks = []
  let current = null
  for (const line of text.split(/\r?\n/)) {
    if (/^- id: /.test(line)) {
      if (current !== null) blocks.push(current)
      current = { id: line.replace(/^- id: /, '').trim(), lines: [line] }
      continue
    }
    if (current !== null) current.lines.push(line)
  }
  if (current !== null) blocks.push(current)
  return blocks
}

function seedModelConfig() {
  if (!existsSync(LIVE_DESKTOP_PATCH)) throw new Error(`找不到当前桌面 profile 的补丁：${LIVE_DESKTOP_PATCH}`)
  const liveCreds = path.join(LIVE_HOME, '.credentials.yaml')
  if (!existsSync(liveCreds)) throw new Error(`找不到当前凭据库：${liveCreds}`)
  const wanted = extractPatchBlocks(readFileSync(LIVE_DESKTOP_PATCH, 'utf8'))
    .filter((block) => MODEL_BLOCK_IDS.has(block.id))
  if (wanted.length !== MODEL_BLOCK_IDS.size) {
    throw new Error(`桌面 profile 缺少模型配置块：${[...MODEL_BLOCK_IDS].join('、')}`)
  }
  const patchPath = path.join(profileDir, 'cordis.patch.yml')
  const current = readFileSync(patchPath, 'utf8')
  const header = current.split(/^- id: /m)[0].trimEnd()
  const kept = extractPatchBlocks(current).filter((block) => !MODEL_BLOCK_IDS.has(block.id))
  const text = [header, ...kept.map((block) => block.lines.join('\n')), ...wanted.map((block) => block.lines.join('\n'))]
    .filter((part) => part.trim() !== '')
    .join('\n') + '\n'
  writeFileSync(patchPath, text)
  // 只在隔离 Home 里临时放一份当前凭据；`unmodel` 用备份恢复隔离 Home 原有的凭据文件。
  const isolatedCreds = path.join(home, '.credentials.yaml')
  const backup = `${isolatedCreds}.dailyscreen-backup`
  if (existsSync(isolatedCreds) && !existsSync(backup)) copyFileSync(isolatedCreds, backup)
  copyFileSync(liveCreds, isolatedCreds)
  ok(`隔离 profile 已使用当前桌面 profile 的模型配置与凭据（${[...MODEL_BLOCK_IDS].join('、')}）`)
}

function removeModelConfig() {
  const patchPath = path.join(profileDir, 'cordis.patch.yml')
  const current = readFileSync(patchPath, 'utf8')
  const header = current.split(/^- id: /m)[0].trimEnd()
  const kept = extractPatchBlocks(current).filter((block) => !MODEL_BLOCK_IDS.has(block.id))
  const text = [header, ...kept.map((block) => block.lines.join('\n'))]
    .filter((part) => part.trim() !== '')
    .join('\n') + '\n'
  writeFileSync(patchPath, text)
  const isolatedCreds = path.join(home, '.credentials.yaml')
  const backup = `${isolatedCreds}.dailyscreen-backup`
  if (existsSync(backup)) {
    copyFileSync(backup, isolatedCreds)
    rmSync(backup, { force: true })
  } else {
    // 没有备份时（例如首次运行前就带着当前凭据做的核对）不能确定原状，保留文件但提示。
    ok(`隔离 Home 没有凭据备份；保留 ${isolatedCreds}，如需完全还原请自行删除`)
    return
  }
  ok('已从隔离 profile 移除模型配置并恢复隔离 Home 原有凭据')
}

const commands = {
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
    seedModelConfig()
  },

  async unmodel() {
    checkTargets()
    removeModelConfig()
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
      step(`Web 端问财交接：用本地夹具核对连接、分页、草稿与 TXT（${SINGLE_QUERY} / ${MULTI_QUERY}）`)
      facts = await verifyWencaiWeb({
        origin,
        token,
        cookie,
        label: 'Web 问财',
        reporter,
        devRoot,
      })
      const runStamp = new Date().toISOString().replace(/[:.]/g, '-')
      const acceptanceDir = path.join(root, '.local', 'acceptance', '04', runStamp)
      mkdirSync(acceptanceDir, { recursive: true })
      writeFileSync(
        path.join(acceptanceDir, 'wencai-web-report.json'),
        `${JSON.stringify({ at: new Date().toISOString(), queries: { single: SINGLE_QUERY, multi: MULTI_QUERY }, facts }, null, 2)}\n`,
        'utf8',
      )
      ok(`Web 问财核对结果已写入 ${path.join(acceptanceDir, 'wencai-web-report.json')}`)
    } finally {
      step('停止隔离宿主并核对收尾')
      await stopSession(session)
      const exited = await waitFor(() => session.child.exitCode !== null || session.child.signalCode !== null, 15_000)
      assert(exited, '隔离宿主已退出')
      assert(await waitFor(() => session.newPids().length === 0, 20_000), '没有残留的受管进程')
    }
    return facts
  },

  async verify() {
    checkTargets()
    await ensureProfile()
    installPlugin()
    // 工单 06 的研究验收使用固定行情样本（600000.SH 在 2026-11-10 有意留缺口），
    // 与真实联网验证分开记录；宿主通过环境变量读取该样本。
    const researchFixture = prepareResearchFixture(devRoot)
    process.env.DAILYSCREEN_WEB_VERIFY_MARKET_FIXTURE = researchFixture
    ok(`研究固定样本：${researchFixture}`)

    const enabledFacts = await exercise('启用态')
    if (enabledFacts?.research !== undefined) {
      const report = writeResearchReport({
        root,
        kind: 'web',
        pluginVersion: meta.version,
        hostVersion: lock.dsh,
        fixture: researchFixture,
        research: enabledFacts.research,
        knowledge: enabledFacts.knowledge,
      })
      ok(`报告：${report}`)
    }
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

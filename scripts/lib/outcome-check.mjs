/**
 * 工单 02 的隔离宿主验收（Web CLI 与官方 Electron 宿主共用）：
 *
 * A. 真实模型在带两个页面对象引用的原生消息里读取 Market：两只证券成功、范围外
 *    证券被拒绝；核对 requested/applied/actual、marketDataAsOf 与 coverage 缺口。
 * B. 同一分析用 `dailyscreen_outcome` 保存 Markdown/HTML/Word/PDF 四种格式：
 *    返回实际工作区路径，写后 validation 通过；文件戳、对象、缘由、实际范围与
 *    行情截至日可核对；Markdown/HTML/PDF 在真实浏览器里打开。
 * C. 一次写入失败（把目标指向目录）返回可重试的真实原因，而不是静默成功。
 * D. 另开一条原生会话，用原生 `@` 补全插入文件引用并回答其中两行，证明跨会话续谈。
 *
 * 为让原生 `@` 只列会话工作区内的文件，脚本临时把隔离 profile 的默认工作区
 * 指向隔离根内的 `outcome-session-workspace/`，收尾恢复；成果、清理与目录
 * 都按脚本预先构造的路径逐项核对，不信任任意返回路径。
 *
 * 只操作本轮启动的隔离宿主、隔离数据目录与本次 headless 浏览器；真实模型配置由
 * `lib/model-config.mjs` 临时复制并在 finally 恢复。引用/临时详情等 01 已验收的
 * 行为不重复展开，只作为本票读取范围的前提。
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { requestBytes, requestJson, loginToHost, stopSession, waitFor } from './isolation.mjs'
import {
  NativeUi,
  poll,
  readSessionJournal,
  turnEnds,
  waitForJournal,
} from './collaboration-check.mjs'
import { SAMPLE_WATCHLIST } from './import-check.mjs'
import { prepareResearchFixture } from './research-check.mjs'
import { parseOutcomeMarker, validateOutcomeStamp } from '../../src/contracts/outcome.ts'
import { extractOutcomeText } from '../../src/host/outcome-files.ts'

const API = '/dailyscreen/api'
const GAP = { securityId: '600000.SH', date: '2026-11-10' }
const TARGET_END = '2026-11-13'
const RANGE = { start: '2026-09-01', end: TARGET_END }
const TIMEOUT_TURN = 240_000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 清理前核对真实路径是否仍在隔离根内，并且沿途没有重解析点。
 * 这里只接受本轮显式构造的路径；绝不按工具返回值扩展删除范围。
 */
function isReparsePoint(target) {
  try {
    return lstatSync(target).isSymbolicLink()
  } catch {
    return true
  }
}

function hasReparseAncestor(root, target) {
  const resolvedRoot = path.resolve(root)
  let current = path.resolve(target)
  for (;;) {
    if (isReparsePoint(current)) return true
    if (current === resolvedRoot) return false
    const parent = path.dirname(current)
    if (parent === current || !current.startsWith(`${resolvedRoot}${path.sep}`)) return true
    current = parent
  }
}

function realPathInside(root, target) {
  try {
    const realRoot = realpathSync.native(root)
    const realTarget = realpathSync.native(target)
    return realTarget !== realRoot && realTarget.startsWith(`${realRoot}${path.sep}`)
  } catch {
    return false
  }
}

/**
 * 把隔离 profile 的默认工作区临时指向隔离目录。原生 @ 补全只列会话工作区内的
 * 文件；这样既不写日用工作区，又能走真实的原生引用链路。收尾恢复原工作区路径。
 */
function switchProfileWorkspace(home, workspaceDir) {
  const file = path.join(home, 'storages', 'workspace.json')
  const text = readFileSync(file, 'utf8')
  const data = JSON.parse(text)
  const id = data?.global?.defaultWorkspaceId
  const workspace = id === undefined ? undefined : data?.tables?.workspaces?.[id]
  if (typeof id !== 'string' || workspace === undefined || typeof workspace.path !== 'string') return null
  const record = {
    file,
    id,
    path: workspace.path,
    title: typeof workspace.title === 'string' ? workspace.title : null,
    nextPath: path.resolve(workspaceDir),
  }
  workspace.path = record.nextPath
  workspace.title = 'outcome-session-workspace'
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  return record
}

function restoreProfileWorkspace(record) {
  if (record === null) return { restored: false, reason: '没有临时切换工作区' }
  const data = JSON.parse(readFileSync(record.file, 'utf8'))
  const workspace = data?.tables?.workspaces?.[record.id]
  if (workspace === undefined) return { restored: false, reason: '隔离 profile 里找不到原工作区记录' }
  if (path.resolve(workspace.path) !== record.nextPath) {
    return { restored: false, reason: `工作区已被改成 ${workspace.path}，不覆盖` }
  }
  workspace.path = record.path
  if (record.title === null) delete workspace.title
  else workspace.title = record.title
  writeFileSync(record.file, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  return { restored: true }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

async function execute(request, requestId, name, input) {
  const response = await request(`${API}/execute`, {
    method: 'POST',
    body: JSON.stringify({ requestId, command: { name, input } }),
  })
  return response
}

async function seedImport(request, stamp, label) {
  const name = path.basename(SAMPLE_WATCHLIST)
  const staged = await requestBytes(
    new URL(request.base).origin,
    `${API}/staging?name=${encodeURIComponent(name)}`,
    readFileSync(SAMPLE_WATCHLIST),
    request.cookie,
  )
  if (staged.status !== 200 || typeof staged.body?.stagingId !== 'string') {
    throw new Error(`${label}：CSV 样本暂存失败（HTTP ${staged.status}）`)
  }
  return execute(request, `outcome-import-${stamp}`, 'import.submit', {
    sources: [{ kind: 'csv', name, stagingId: staged.body.stagingId }],
  })
}

function toolPairs(events) {
  const calls = new Map()
  for (const event of events) {
    if (event.type === 'tool/call') {
      const data = event.data ?? {}
      if (typeof data.callId === 'string' && typeof data.name === 'string') {
        calls.set(data.callId, { callId: data.callId, name: data.name, arguments: data.arguments ?? '', result: null })
      }
    }
  }
  for (const event of events) {
    if (event.type !== 'tool/result') continue
    const data = event.data ?? {}
    const callId = data.toolCallId ?? data.message?.toolCallId
    const text = (data.message?.content ?? [])
      .map((block) => (typeof block?.text === 'string' ? block.text : ''))
      .join('')
    const entry = calls.get(callId)
    if (entry !== undefined) entry.result = text
  }
  return [...calls.values()]
}

function assistantText(events) {
  return events
    .filter((event) => event.type === 'assistant/message')
    .flatMap((event) => (event.data?.message?.content ?? []))
    .map((block) => (block?.type === 'text' ? block.text : ''))
    .join('\n')
}

function parseJson(text) {
  if (typeof text !== 'string') return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

async function sendAndWait(ui, home, sessionId, text, label, sendOptions = undefined) {
  const before = readSessionJournal(home, sessionId).filter((event) => event.type === 'turn/end').length
  await ui.sendText(text, sendOptions ?? {})
  const { hit, events } = await waitForJournal(home, sessionId, (events) => {
    const ends = turnEnds(events)
    return ends.length > before ? ends[ends.length - 1] : null
  }, TIMEOUT_TURN)
  if (hit === null) throw new Error(`${label}：真实模型 turn 未在 ${TIMEOUT_TURN / 1000}s 内结束`)
  return events
}

async function createTarget(ui, url) {
  const created = await ui.cdp.send('Target.createTarget', { url: 'about:blank' })
  const targetId = created.result?.targetId
  if (typeof targetId !== 'string') throw new Error('浏览器未能创建核对页签')
  const attached = await ui.cdp.send('Target.attachToTarget', { targetId, flatten: true })
  const sessionId = attached.result?.sessionId
  if (typeof sessionId !== 'string') throw new Error('浏览器未能附加核对页签')
  await ui.cdp.send('Page.navigate', { url }, sessionId)
  return { targetId, sessionId }
}

async function evaluateIn(ui, sessionId, expression) {
  const response = await ui.cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  }, sessionId)
  return response.result?.result?.value
}

async function closeTarget(ui, targetId) {
  await ui.cdp.send('Target.closeTarget', { targetId }).catch(() => undefined)
}

/**
 * @param {{
 *   root: string,
 *   devRoot: string,
 *   home: string,
 *   dataDir: string,
 *   profileDir: string,
 *   packageName: string,
 *   pluginVersion: string,
 *   hostVersion: string,
 *   label: string,
 *   launchHost: () => any,
 *   modelConfig: { seed: Function, remove: Function },
 *   reporter: { assert: Function, ok: Function, bad: Function, step: Function },
 * }} options
 */
export async function verifyOutcome(options) {
  const {
    root, devRoot, home, dataDir, profileDir, pluginVersion, hostVersion, label,
    launchHost, modelConfig, reporter,
  } = options
  const { assert, ok, bad, step } = reporter
  assert(existsSync(path.join(root, 'dist', 'index.js')), '插件已构建（dist/index.js 存在）')
  assert(existsSync(path.join(root, 'resources', 'outcome-writer.py')), '成果写入助手随包存在')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const evidenceDir = path.join(root, '.local', 'acceptance', '02')
  mkdirSync(evidenceDir, { recursive: true })
  // 隔离根内的成果目录与会话工作区：不写日用 DSH 工作区，便于收尾只删除本轮产物。
  // 原生 @ 补全只列会话工作区内的文件，所以成果必须落在这个隔离工作区里。
  const workspaceDir = path.join(devRoot, 'outcome-session-workspace')
  mkdirSync(workspaceDir, { recursive: true })
  const outcomeRoot = path.join(workspaceDir, 'outcome-workspace')
  mkdirSync(outcomeRoot, { recursive: true })
  // 本轮四个成果的预定路径：保存核对与收尾清理都只认这一份，不按工具返回值扩展。
  const outcomePaths = {
    markdown: path.join(outcomeRoot, `${stamp}-outcome.md`),
    html: path.join(outcomeRoot, `${stamp}-outcome.html`),
    docx: path.join(outcomeRoot, `${stamp}-outcome.docx`),
    pdf: path.join(outcomeRoot, `${stamp}-outcome.pdf`),
  }
  const evidenceFile = path.join(evidenceDir, `outcome-${label}-${stamp}.json`)
  const evidence = {
    at: new Date().toISOString(),
    label,
    pluginVersion,
    hostVersion,
    dataDir,
    profileDir,
    fixture: { path: null, targetEnd: TARGET_END, gap: GAP },
    checks: [],
    failures: [],
    blocked: [],
    uncovered: [],
    files: [],
    tools: {},
    crossSession: null,
    model: { seeded: false, restored: null },
    outcomeRoot,
    workspace: { dir: workspaceDir, switched: false, restored: null },
    permissionMode: null,
  }
  const check = (condition, message, opts = {}) => {
    const entry = { at: new Date().toISOString(), message, ok: condition === true }
    evidence.checks.push(entry)
    if (condition === true) ok(message)
    else {
      bad(message)
      evidence.failures.push(message)
      if (opts.required === true) throw new Error(message)
    }
    return condition === true
  }
  const block = (reason) => {
    evidence.blocked.push(reason)
    bad(reason)
  }
  const uncover = (reason) => {
    evidence.uncovered.push(reason)
    console.log(`   未覆盖：${reason}`)
  }

  let ui = null
  let session = null
  let modelSeeded = false
  let workspaceBackup = null
  // 隔离 profile 的默认工作区临时指向隔离目录：原生 @ 补全只列会话工作区。收尾恢复。
  workspaceBackup = switchProfileWorkspace(home, workspaceDir)
  evidence.workspace.switched = workspaceBackup !== null
  if (workspaceBackup === null) {
    block('无法把隔离 profile 的默认工作区指向隔离目录，原生 @ 文件引用无法验收')
    throw new Error('隔离 profile 缺少可切换的默认工作区')
  }
  // 核对成果写入时让隔离宿主使用 danger-full-access：本轮成果固定写到隔离根内的
  // outcome-workspace，不依赖（也不写）日用 DSH 默认工作区。收尾恢复原环境值。
  const previousPermissionMode = process.env.DSH_PERMISSION_MODE
  const previousWebFixture = process.env.DAILYSCREEN_WEB_VERIFY_MARKET_FIXTURE
  const previousDesktopFixture = process.env.DAILYSCREEN_DESKTOP_VERIFY_MARKET_FIXTURE
  process.env.DSH_PERMISSION_MODE = 'danger-full-access'
  evidence.permissionMode = process.env.DSH_PERMISSION_MODE
  try {
    step(`${label}：复制当前桌面模型配置并启动隔离宿主`)
    try {
      modelConfig.seed({ home, profileDir, ok })
      modelSeeded = true
      evidence.model.seeded = true
    } catch (error) {
      block(`真实模型配置不可用：${messageOf(error)}`)
      throw new Error('没有真实模型配置，无法核对 Agent 工具链路')
    }

    const fixture = prepareResearchFixture(devRoot)
    evidence.fixture.path = fixture
    process.env.DAILYSCREEN_WEB_VERIFY_MARKET_FIXTURE = fixture
    process.env.DAILYSCREEN_DESKTOP_VERIFY_MARKET_FIXTURE = fixture
    ok(`固定行情样本（含 ${GAP.securityId} ${GAP.date} 缺口）：${fixture}`)

    session = launchHost()
    const origin = await session.origin()
    const { token, cookie } = await loginToHost(origin, session)
    const request = (route, init) => requestJson(origin, route, init, cookie)
    request.base = origin
    request.cookie = cookie
    const ready = await waitFor(async () => {
      const probe = await request(`${API}/status`).catch(() => null)
      return probe !== null && probe.status === 200 ? probe : null
    }, 120_000)
    check(ready !== null, `${label}：插件路由就绪`, { required: true })
    const status = await request(`${API}/status`)
    const statusBody = status.body ?? {}
    check(statusBody?.isolation?.dataDir === dataDir, `${label}：插件数据目录是本轮隔离目录（${statusBody?.isolation?.dataDir}）`)

    step(`${label}：经正式入口导入固定 CSV 并更新固定行情样本`)
    const imported = await seedImport(request, stamp, label)
    check(imported.status === 200 && imported.body?.status === 'committed', `${label}：固定 CSV 导入 committed（HTTP ${imported.status}）`)
    const importedSources = imported.body?.result?.sources ?? []
    check(importedSources.length >= 1 && importedSources.every((source) => source.status === 'published'), `${label}：导入来源均已发布候选`)
    const refreshed = await execute(request, `outcome-market-${stamp}`, 'market.refresh', { mode: 'manual' })
    check(refreshed.status === 200 && refreshed.body?.status === 'committed', `${label}：登记固定样本行情更新（HTTP ${refreshed.status}）`)
    const marketReady = await waitFor(async () => {
      const probe = await request(`${API}/market/status?stockLimit=1000`)
      const stocks = probe.body?.stocks ?? []
      const found = stocks.find((stock) => stock.securityId === GAP.securityId)
      return found?.latestDate === TARGET_END ? probe.body : null
    }, 120_000)
    check(marketReady !== null, `${label}：${GAP.securityId} 的已提交行情到 ${TARGET_END}`, { required: true })

    step(`${label}：新建原生会话，从两只个股详情各附一个页面对象引用`)
    ui = new NativeUi({ devRoot, origin, token, label, evidenceDir, stamp })
    await ui.start()
    await ui.screenshot('00-outcome-boot')
    const mainOpened = await ui.openMainWorkbench()
    check(mainOpened === 'open', `${label}：独立主区工作台可打开（${mainOpened}）`)
    const started = await ui.clickByAria('新建分析会话')
    check(started === 'clicked', `${label}：「新建分析会话」可点击（${started}）`)
    const sessionId = await poll(async () => {
      const surface = await ui.evaluate(`(() => {
        const el = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        return el !== null && el.getBoundingClientRect().width > 0
      })()`)
      const current = await ui.currentSessionId()
      return surface === true && typeof current === 'string' && current !== '' ? current : null
    }, 30_000)
    check(sessionId !== null, `${label}：新建分析会话后右栏出现共用工作台（session=${sessionId}）`, { required: true })
    evidence.sessionId = sessionId
    const usedSessions = new Set([sessionId])

    const queue = await request(`${API}/candidates?limit=1000`)
    const candidateIds = (queue.body?.items ?? []).map((item) => item.securityId).filter((id) => typeof id === 'string')
    const desired = [GAP.securityId, '000001.SZ']
    check(desired.every((id) => candidateIds.includes(id)), `${label}：两只目标证券都在候选队列（${desired.join('、')}）`)
    // 进入候选页并切到列表；之后按证券代码精确打开对应的临时详情，不靠行序猜。
    // 右栏首次渲染可能慢一拍：即便这次没直接渲染详情，也继续按代码打开（下一步会轮询行）。
    const seeded = await ui.openRightCandidate([])
    if (seeded?.state === 'opened' || seeded?.state === 'already-detail') {
      await ui.clickWorkbenchBack()
    } else {
      console.log(`   右栏候选页首次渲染：${seeded?.state ?? 'unknown'}；继续按代码打开详情`)
    }
    const openCandidateByCode = async (securityId) => {
      const code = securityId.slice(0, 6)
      const listed = await poll(() => ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        if (root === null) return null
        const visible = (el) => el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
        return [...root.querySelectorAll('[data-candidate-id]')].filter(visible).length > 0 ? 'rows' : null
      })()`), 20_000)
      if (listed !== 'rows') return { state: 'no-rows' }
      const clicked = await ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        if (root === null) return 'missing'
        const visible = (el) => el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
        const rows = [...root.querySelectorAll('[data-candidate-id]')].filter(visible)
        const row = rows.find((el) => (el.innerText ?? '').includes(${JSON.stringify(code)}))
        if (row === undefined) return 'no-row'
        ;(row.querySelector('[data-open-candidate]') ?? row).click()
        return 'clicked'
      })()`)
      if (clicked !== 'clicked') return { state: clicked }
      const detail = await poll(() => ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        if (root === null) return false
        const visible = (el) => el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
        const text = root.innerText ?? ''
        return text.includes(${JSON.stringify(code)})
          && [...root.querySelectorAll('button')].some((el) => visible(el) && ((el.innerText ?? '').trim()) === '附上引用')
      })()`), 20_000)
      return { state: detail === true ? 'opened' : 'no-detail' }
    }
    const firstOpened = await openCandidateByCode(GAP.securityId)
    check(firstOpened.state === 'opened', `${label}：右栏临时打开 ${GAP.securityId} 详情（${firstOpened.state}）`)
    const firstChip = await ui.attachReference()
    check(typeof firstChip === 'string', `${label}：第一次「附上引用」插入 composer chip（${typeof firstChip === 'string' ? 'ok' : firstChip}）`)
    const back = await ui.clickWorkbenchBack()
    check(back === 'clicked', `${label}：详情可返回原列表（${back}）`)
    const secondOpened = await openCandidateByCode('000001.SZ')
    check(secondOpened.state === 'opened', `${label}：右栏临时打开 000001.SZ 详情（${secondOpened.state}）`)
    const secondChip = await ui.attachReference()
    check(typeof secondChip === 'string', `${label}：第二次「附上引用」插入第二个 chip`)
    const composerText = await ui.composerText()
    const chipIds = [...String(composerText ?? '').matchAll(/dsref_[0-9a-f]{12}/g)].map((match) => match[0])
    const distinctChips = [...new Set(chipIds)]
    const atCount = typeof composerText === 'string' ? composerText.split('@').length - 1 : 0
    check(distinctChips.length >= 2 || atCount >= 2, `${label}：composer 里可见两个引用（ref ${distinctChips.length} / @ ${atCount}）`)
    evidence.contextRefs = distinctChips
    await ui.screenshot('01-two-reference-chips')

    step(`${label}：真实模型按两个引用读取行情，并尝试范围外证券`)
    const readPrompt = [
      '只做只读行情核对，不要调用任何写入工具，不要向用户提问。',
      `请严格依次调用三次 dailyscreen_read：① 参数 {"kind":"market","securityId":"${GAP.securityId}","start":"${RANGE.start}","end":"${RANGE.end}","limit":5}；`,
      '② 参数 {"kind":"market","securityId":"000001.SZ","start":"2026-09-01","end":"2026-11-13","limit":5}；',
      '③ 参数 {"kind":"market","securityId":"300750.SZ","start":"2026-09-01","end":"2026-11-13","limit":5}。',
      '完成后用中文回答：每次返回的 actual.start/actual.end、marketDataAsOf、statistics.coverage.missingDates，以及第三次调用的错误码。',
    ].join(' ')
    const readEvents = await sendAndWait(ui, home, sessionId, readPrompt, `${label} 行情读取`)
    const sentRefs = [...new Set(readEvents
      .filter((event) => event.type === 'user/message')
      .flatMap((event) => (event.data?.content ?? []))
      .map((block) => (typeof block?.text === 'string' ? block.text : ''))
      .flatMap((text) => [...text.matchAll(/<dailyscreen-context[^>]*?ref="(dsref_[0-9a-f]{12})"/g)].map((match) => match[1])))]
    check(sentRefs.length >= 2, `${label}：发送的消息里带两个不同页面对象引用（${sentRefs.join('、')}）`)
    if (evidence.contextRefs.length === 0) evidence.contextRefs = sentRefs
    const readPairs = toolPairs(readEvents)
    evidence.tools.read = readPairs.map((pair) => ({ name: pair.name, arguments: pair.arguments, result: pair.result }))
    const marketReads = readPairs
      .filter((pair) => pair.name === 'dailyscreen_read')
      .map((pair) => ({ args: parseJson(pair.arguments), result: parseJson(pair.result) }))
      .filter((entry) => entry.args?.kind === 'market')
    check(marketReads.length >= 3, `${label}：模型实际发出至少 3 次 kind=market 读取（实际 ${marketReads.length}）`, { required: true })
    const readFor = (securityId) => marketReads.find((entry) => entry.args?.securityId === securityId)
    const firstRead = readFor(GAP.securityId)
    const secondRead = readFor('000001.SZ')
    const outsideRead = readFor('300750.SZ')
    check(firstRead !== undefined && secondRead !== undefined && outsideRead !== undefined, `${label}：目标与范围外证券都有读取结果`)
    check(firstRead?.result?.scope?.source === 'reference', `${label}：读取按页面对象引用范围执行（source=${firstRead?.result?.scope?.source}）`)
    const scopeIds = firstRead?.result?.scope?.securityIds ?? []
    check(
      Array.isArray(scopeIds) && desired.every((id) => scopeIds.includes(id)),
      `${label}：读取范围含两个引用证券（${scopeIds.join('、')}）`,
    )
    for (const [entry, expectedId] of [[firstRead, GAP.securityId], [secondRead, '000001.SZ']]) {
      const result = entry?.result ?? {}
      check(result.securityId === expectedId, `${label}：${expectedId} 读取返回同一声明身份`)
      check(result.actual?.start === RANGE.start && result.actual?.end === TARGET_END, `${label}：${expectedId} 实际首末日如实返回（${result.actual?.start}—${result.actual?.end}）`)
      check(result.marketDataAsOf === TARGET_END, `${label}：${expectedId} 行情数据截至 ${TARGET_END}（实际 ${result.marketDataAsOf}）`)
      check(result.requested?.start === RANGE.start && result.requested?.end === RANGE.end, `${label}：${expectedId} 请求区间可核对`)
      check(result.window?.returned > 0 && result.window.returned <= 5, `${label}：${expectedId} 分页窗口按 limit=5 返回（${result.window?.returned}）`)
      check(typeof result.source === 'string' && result.source.length > 0, `${label}：${expectedId} 返回行情来源（${result.source}）`)
    }
    const firstMissing = firstRead?.result?.statistics?.coverage?.missingDates ?? []
    check(firstMissing.includes(GAP.date), `${label}：${GAP.securityId} 的缺口 ${GAP.date} 如实返回（${firstMissing.join(',')}）`)
    check(
      Number(firstRead?.result?.statistics?.coverage?.turnoverCoveredDays ?? 0) > 0,
      `${label}：区间统计包含真实换手率覆盖（${firstRead?.result?.statistics?.coverage?.turnoverCoveredDays}）`,
    )
    check(outsideRead?.result?.error?.code === 'out-of-scope', `${label}：范围外 300750.SZ 被拒绝（${outsideRead?.result?.error?.code}）`)
    await ui.screenshot('02-market-read')

    step(`${label}：再次采用同一批引用，为保存成果准备本条输入依据`)
    const reopened = await ui.ensureRightWorkbench()
    check(reopened === 'open' || reopened === 'opened', `${label}：右栏工作台仍在会话内可见（${reopened}）`)
    const backToSaveList = await ui.clickWorkbenchBack()
    if (backToSaveList !== 'clicked') {
      // 当前可能已在列表或不在候选页：用候选导航兜底。
      await ui.openRightCandidate([])
      await ui.clickWorkbenchBack()
    }
    const saveFirst = await openCandidateByCode(GAP.securityId)
    check(saveFirst.state === 'opened', `${label}：保存前重新打开 ${GAP.securityId} 详情（${saveFirst.state}）`)
    const saveChipA = await ui.attachReference()
    check(typeof saveChipA === 'string', `${label}：保存输入重新采用第一个引用`)
    await ui.clickWorkbenchBack()
    const saveSecond = await openCandidateByCode('000001.SZ')
    check(saveSecond.state === 'opened', `${label}：保存前重新打开 000001.SZ 详情（${saveSecond.state}）`)
    const saveChipB = await ui.attachReference()
    check(typeof saveChipB === 'string', `${label}：保存输入重新采用第二个引用`)
    await ui.screenshot('03-save-reference-chips')

    step(`${label}：真实模型用 dailyscreen_outcome 保存四种格式并核对失败路径`)
    const failureTarget = dataDir
    const runTitle = `银行股区间观察-${stamp}`
    const saveBody = '# 区间观察\\n\\n两只银行股在样本区间内稳步上行。' +
      '\\n\\n2026-11-10 缺少一根已保存行情，判断时已如实保留缺口。' +
      '\\n\\n覆盖与口径以工具返回的统计为准。'
    const savePrompt = [
      '现在按下面的参数逐步调用工具保存分析，不要省略步骤，不要向用户提问。',
      `A. dailyscreen_outcome，参数 {"action":"prepare","format":"markdown","title":"${runTitle}","purpose":"核对两个引用对象的区间表现与覆盖","start":"${RANGE.start}","end":"${RANGE.end}"}。`,
      `B. dailyscreen_outcome，参数 {"action":"save","format":"markdown","title":"${runTitle}","purpose":"核对两个引用对象的区间表现与覆盖","start":"${RANGE.start}","end":"${RANGE.end}","body":"${saveBody}","path":${JSON.stringify(outcomePaths.markdown)}}。`,
      `C. dailyscreen_outcome，参数 {"action":"save","format":"html","title":"${runTitle}","purpose":"核对两个引用对象的区间表现与覆盖","start":"${RANGE.start}","end":"${RANGE.end}","body":"${saveBody}","path":${JSON.stringify(outcomePaths.html)}}。`,
      `D. dailyscreen_outcome，参数 {"action":"save","format":"docx","title":"${runTitle}","purpose":"核对两个引用对象的区间表现与覆盖","start":"${RANGE.start}","end":"${RANGE.end}","body":"${saveBody}","path":${JSON.stringify(outcomePaths.docx)}}。`,
      `E. dailyscreen_outcome，参数 {"action":"save","format":"pdf","title":"${runTitle}","purpose":"核对两个引用对象的区间表现与覆盖","start":"${RANGE.start}","end":"${RANGE.end}","body":"${saveBody}","path":${JSON.stringify(outcomePaths.pdf)}}。`,
      `F. 再调用一次 dailyscreen_outcome，参数 {"action":"save","format":"markdown","title":"失败路径核对","purpose":"核对写入失败的真实返回","start":"${RANGE.start}","end":"${RANGE.end}","body":"失败路径","path":${JSON.stringify(failureTarget)}}。`,
      '完成后用中文回答：每种格式 save 返回的 path 与 validation.valid，以及失败调用的 error.code 和 error.message。',
    ].join(' ')
    const saveEvents = await sendAndWait(ui, home, sessionId, savePrompt, `${label} 成果保存`)
    const saveSentRefs = [...new Set(saveEvents
      .filter((event) => event.type === 'user/message')
      .flatMap((event) => (event.data?.content ?? []))
      .map((block) => (typeof block?.text === 'string' ? block.text : ''))
      .flatMap((text) => [...text.matchAll(/<dailyscreen-context[^>]*?ref="(dsref_[0-9a-f]{12})"/g)].map((match) => match[1])))]
    check(saveSentRefs.length >= 2, `${label}：保存消息复用两个页面对象引用（${saveSentRefs.join('、')}）`)
    const savePairs = toolPairs(saveEvents)
    evidence.tools.outcome = savePairs.map((pair) => ({ name: pair.name, arguments: pair.arguments, result: pair.result }))
    const outcomeCalls = savePairs
      .filter((pair) => pair.name === 'dailyscreen_outcome')
      .map((pair) => ({ args: parseJson(pair.arguments), result: parseJson(pair.result) }))
    const saves = outcomeCalls.filter((entry) => entry.args?.action === 'save' && entry.result?.action === 'save')
    check(saves.length >= 4, `${label}：四种格式都实际调用 save（实际 ${saves.length} 次成功 save）`, { required: true })
    const formats = ['markdown', 'html', 'docx', 'pdf']
    const expectedSavedPaths = new Map()
    for (const format of formats) expectedSavedPaths.set(format, path.resolve(outcomePaths[format]))
    const saved = new Map()
    for (const format of formats) {
      const entry = saves.find((item) => item.args?.format === format)
      check(entry !== undefined, `${label}：${format} 保存调用有返回`)
      if (entry === undefined) continue
      check(entry.result.validation?.valid === true, `${label}：${format} 写后 validation 通过（missing=${(entry.result.validation?.missing ?? []).join(',')}）`)
      if (typeof entry.result.path !== 'string') {
        check(false, `${label}：${format} 返回真实工作区路径（${String(entry.result.path)}）`, { required: true })
        continue
      }
      check(existsSync(entry.result.path), `${label}：${format} 返回的文件真实存在（${entry.result.path}）`)
      const resolvedSaved = path.resolve(entry.result.path)
      const expectedSaved = expectedSavedPaths.get(format)
      // 返回路径必须与脚本预先构造的路径逐字一致：不能靠“在隔离根内”就信任
      // 工具返回的任意路径，更不能把它交给后面的读取或清理。
      check(
        expectedSaved !== undefined
          && resolvedSaved === expectedSaved
          && resolvedSaved.startsWith(`${path.resolve(devRoot)}${path.sep}`),
        `${label}：${format} 路径与请求一致且在隔离根内（${entry.result.path}）`,
        { required: true },
      )
      saved.set(format, entry.result)
      check(entry.result.operation === 'create', `${label}：${format} 首次保存为 create（${entry.result.operation}）`)
      const stampData = entry.result.stamp ?? {}
      check(stampData.generatedAtBeijing?.length === 19, `${label}：${format} 戳含可读北京时间（${stampData.generatedAtBeijing}）`)
      check(stampData.timezone === 'Asia/Shanghai' && stampData.timezoneOffset === 'UTC+08:00', `${label}：${format} 戳含时区（${stampData.timezone}）`)
      check(stampData.purpose === '核对两个引用对象的区间表现与覆盖', `${label}：${format} 戳含形成缘由`)
      check(stampData.requestedStart === RANGE.start && stampData.requestedEnd === RANGE.end, `${label}：${format} 戳含实际分析区间`)
      check(stampData.marketDataAsOf === TARGET_END, `${label}：${format} 戳含行情数据截至日（${stampData.marketDataAsOf}）`)
      const objectIds = (stampData.objects ?? []).map((object) => object.securityId)
      check(desired.every((id) => objectIds.includes(id)), `${label}：${format} 戳含两个稳定对象身份（${objectIds.join('、')}）`)
    }
    const failureEntry = outcomeCalls.reverse().find((entry) => entry.result?.error)
    check(failureEntry?.result?.error?.code === 'file-write-failed', `${label}：写入目录失败返回 file-write-failed（${failureEntry?.result?.error?.code}）`)
    check(String(failureEntry?.result?.error?.message ?? '').includes(failureTarget), `${label}：失败结果含实际尝试路径`)
    check(String(failureEntry?.result?.error?.nextStep ?? '').length > 0, `${label}：失败结果给出可重试的下一步`)
    await ui.screenshot('03-outcome-saved')

    step(`${label}：按实际路径读回四种文件并核对戳与可见正文`)
    for (const [format, result] of saved) {
      const filePath = result.path
      const bytes = readFileSync(filePath)
      const text = extractOutcomeText(format, bytes)
      check(text !== null, `${label}：${format} 文件正文可提取（${bytes.length} 字节）`)
      const parsedStamp = text === null ? null : parseOutcomeMarker(text)
      check(parsedStamp !== null, `${label}：${format} 文件含可解析的机器戳`)
      const validation = validateOutcomeStamp(parsedStamp, format)
      check(validation.valid, `${label}：${format} 文件戳字段完整（missing=${validation.missing.join(',')}）`)
      check(text?.includes('生成时间：') === true, `${label}：${format} 文件含可读生成时间`)
      check(text?.includes('形成缘由：') === true, `${label}：${format} 文件含形成缘由`)
      check(text?.includes(`行情数据截至：${TARGET_END}`) === true, `${label}：${format} 文件含行情数据截至日`)
      check(parsedStamp?.objects?.length === 2, `${label}：${format} 文件记录两个对象`)
      evidence.files.push({
        format,
        path: filePath,
        bytes: bytes.length,
        validation,
        stamp: parsedStamp === null ? null : {
          generatedAt: parsedStamp.generatedAt,
          generatedAtBeijing: parsedStamp.generatedAtBeijing,
          timezone: parsedStamp.timezone,
          purpose: parsedStamp.purpose,
          requestedStart: parsedStamp.requestedStart,
          requestedEnd: parsedStamp.requestedEnd,
          marketDataAsOf: parsedStamp.marketDataAsOf,
          objects: parsedStamp.objects.map((object) => ({
            securityId: object.securityId,
            actualStart: object.actualStart,
            actualEnd: object.actualEnd,
            marketDataAsOf: object.marketDataAsOf,
          })),
        },
      })
    }

    step(`${label}：在真实浏览器打开 Markdown、HTML 与 PDF 成果`)
    for (const format of ['markdown', 'html']) {
      const result = saved.get(format)
      if (result === undefined) continue
      const target = await createTarget(ui, pathToFileURL(result.path).href)
      const rendered = await poll(async () => {
        const text = await evaluateIn(ui, target.sessionId, 'document.body?.innerText ?? ""')
        return typeof text === 'string' && text.includes('生成时间：') ? text : null
      }, 20_000)
      check(rendered !== null, `${label}：${format} 在浏览器打开后正文含生成时间`)
      check(rendered?.includes(`行情数据截至：${TARGET_END}`) === true, `${label}：${format} 浏览器正文含行情数据截至日`)
      check(rendered?.includes('核对两个引用对象的区间表现与覆盖') === true, `${label}：${format} 浏览器正文含形成缘由`)
      evidence[`opened${format}`] = { path: result.path, url: pathToFileURL(result.path).href, visibleChars: rendered.length }
      const shot = await ui.cdp.send('Page.captureScreenshot', { format: 'png' }, target.sessionId)
      if (typeof shot.result?.data === 'string') {
        const file = path.join(evidenceDir, `${stamp}-opened-${format}.png`)
        writeFileSync(file, Buffer.from(shot.result.data, 'base64'))
        evidence[`opened${format}`].screenshot = file
      }
      await closeTarget(ui, target.targetId)
    }
    const pdfResult = saved.get('pdf')
    if (pdfResult !== undefined) {
      const target = await createTarget(ui, pathToFileURL(pdfResult.path).href)
      await sleep(3_000)
      const shot = await ui.cdp.send('Page.captureScreenshot', { format: 'png' }, target.sessionId)
      if (typeof shot.result?.data === 'string') {
        const file = path.join(evidenceDir, `${stamp}-opened-pdf.png`)
        writeFileSync(file, Buffer.from(shot.result.data, 'base64'))
        evidence.openedPdf = { path: pdfResult.path, screenshot: file }
        check(existsSync(file) && readFileSync(file).length > 10_000, `${label}：PDF 在浏览器 PDF 查看器打开并截图（${readFileSync(file).length} 字节）`)
      } else {
        uncover('PDF 浏览器查看器未截图成功')
      }
      await closeTarget(ui, target.targetId)
    }
    console.log('    Word（docx）：本脚本只做 OOXML 正文提取；Microsoft Word 图形界面打开由单独证据核对（见工单 02）')

    step(`${label}：另一条原生会话用 @ 文件引用带入成果并回答其中两行`)
    const secondSession = await ui.newSession(usedSessions)
    usedSessions.add(secondSession.sessionId)
    const markdownPath = saved.get('markdown')?.path
    check(typeof markdownPath === 'string', `${label}：跨会话引用使用 Markdown 实际路径`, { required: true })
    const relativeOutcomeRoot = path.relative(workspaceDir, outcomeRoot).split(path.sep).join('/')
    const markdownRelative = path.relative(workspaceDir, markdownPath).split(path.sep).join('/')
    check(
      !markdownRelative.startsWith('..') && !path.isAbsolute(markdownRelative),
      `${label}：成果路径在会话工作区内，可走原生 @ 补全（${markdownRelative}）`,
    )
    const native = await ui.insertFileReference(
      `${relativeOutcomeRoot}/${path.basename(markdownPath)}`,
      path.basename(markdownPath),
      `@${markdownRelative}`,
    )
    check(native.options.length > 0, `${label}：输入 @ 后出现原生文件补全候选（${native.options.length} 项）`)
    check(native.picked === 'picked', `${label}：从原生补全菜单选中成果文件（${native.picked}）`)
    check(native.chip !== null, `${label}：composer 出现原生文件引用 chip`)
    check(
      native.chip?.source === 'reference'
        && native.chip?.text.includes(path.basename(markdownPath)) === true,
      `${label}：文件引用 chip 指向实际成果（${native.chip?.source ?? '无来源'} / ${native.chip?.text ?? '无文本'}）`,
    )
    const crossPrompt = [
      '上面引用的是刚保存的 DailyScreen 成果文件。请用 read 工具读取它，然后只回复两行中文：',
      '1) 形成缘由：后面紧跟的原文；2) 文件里行情数据截至所在的那一行原文。',
      '不要调用任何 DailyScreen 工具，不要向用户提问。',
    ].join(' ')
    const crossEvents = await sendAndWait(ui, home, secondSession.sessionId, crossPrompt, `${label} 跨会话续谈`, {
      expectToken: path.basename(markdownPath),
    })
    const crossUserText = crossEvents
      .filter((event) => event.type === 'user/message')
      .flatMap((event) => (event.data?.content ?? []))
      .map((block) => (typeof block?.text === 'string' ? block.text : ''))
      .join('\n')
    check(crossUserText.includes(native.mention), `${label}：发送后的原生消息带同一个 @ 文件引用（${native.mention}）`)
    const crossPairs = toolPairs(crossEvents)
    const readPair = crossPairs.find((pair) => pair.name === 'read' && String(pair.arguments).includes(path.basename(markdownPath)))
    check(readPair !== undefined, `${label}：新会话用原生 read 读取了成果文件`)
    check(String(readPair?.result ?? '').includes('核对两个引用对象的区间表现与覆盖'), `${label}：新会话读到形成缘由`)
    const reply = assistantText(crossEvents)
    check(reply.includes('核对两个引用对象的区间表现与覆盖'), `${label}：新会话回复引用形成缘由`)
    check(reply.includes(`行情数据截至：${TARGET_END}`), `${label}：新会话回复引用行情数据截至行`)
    evidence.crossSession = {
      sessionId: secondSession.sessionId,
      filePath: markdownPath,
      nativeReference: {
        mention: native.mention,
        chip: native.chip,
        options: native.options.map((option) => option.text).slice(0, 10),
      },
      tool: readPair === undefined ? null : { name: readPair.name, arguments: readPair.arguments },
      reply: reply.slice(0, 2_000),
    }
    await ui.screenshot('04-cross-session')
  } catch (error) {
    evidence.failures.push(messageOf(error))
    throw error
  } finally {
    try {
      if (ui !== null) await ui.close()
    } catch (error) {
      evidence.failures.push(`关闭浏览器失败：${messageOf(error)}`)
    }
    try {
      if (session !== null) await stopSession(session)
    } catch (error) {
      evidence.failures.push(`停止隔离宿主失败：${messageOf(error)}`)
    }
    try {
      if (workspaceBackup !== null) {
        evidence.workspace.restored = restoreProfileWorkspace(workspaceBackup)
        if (evidence.workspace.restored?.restored !== true) {
          bad(`隔离工作区未恢复：${evidence.workspace.restored?.reason ?? '原因未知'}`)
        }
      }
    } catch (error) {
      evidence.workspace.restored = { restored: false, reason: messageOf(error) }
      bad(`隔离工作区恢复异常：${messageOf(error)}`)
    }
    try {
      if (modelSeeded) {
        evidence.model.restored = modelConfig.remove({ home, profileDir, ok })
        if (evidence.model.restored?.restored !== true) {
          bad(`模型配置未完整恢复：${evidence.model.restored?.reason ?? '原因未知'}`)
        }
      }
    } catch (error) {
      evidence.model.restored = { restored: false, reason: messageOf(error) }
      bad(`模型配置恢复异常：${messageOf(error)}`)
    }
    if (previousPermissionMode === undefined) delete process.env.DSH_PERMISSION_MODE
    else process.env.DSH_PERMISSION_MODE = previousPermissionMode
    if (previousWebFixture === undefined) delete process.env.DAILYSCREEN_WEB_VERIFY_MARKET_FIXTURE
    else process.env.DAILYSCREEN_WEB_VERIFY_MARKET_FIXTURE = previousWebFixture
    if (previousDesktopFixture === undefined) delete process.env.DAILYSCREEN_DESKTOP_VERIFY_MARKET_FIXTURE
    else process.env.DAILYSCREEN_DESKTOP_VERIFY_MARKET_FIXTURE = previousDesktopFixture
    // 只清理本轮显式构造的四个成果路径；工具返回的其他路径一律不进入删除范围。
    // 删除前核对真实路径仍在隔离根内，且沿途没有重解析点；失败只记录、不越界重试。
    evidence.cleanup = []
    const cleanupTargets = [...new Set(Object.values(outcomePaths).map((item) => path.resolve(item)))]
    for (const resolved of cleanupTargets) {
      let info
      try {
        info = lstatSync(resolved)
      } catch {
        continue
      }
      if (!info.isFile() || isReparsePoint(resolved) || hasReparseAncestor(devRoot, resolved)) {
        evidence.cleanup.push({ path: resolved, removed: false, reason: '不是普通文件或路径含重解析点，拒绝删除' })
        bad(`本轮成果路径不是普通文件或含重解析点，未删除：${resolved}`)
        continue
      }
      if (!realPathInside(devRoot, resolved)) {
        evidence.cleanup.push({ path: resolved, removed: false, reason: '解析后的真实路径不在隔离根内，拒绝删除' })
        bad(`本轮成果路径解析后不在隔离根内，未删除：${resolved}`)
        continue
      }
      try {
        rmSync(resolved)
        evidence.cleanup.push({ path: resolved, removed: true })
      } catch (error) {
        evidence.cleanup.push({ path: resolved, removed: false, reason: messageOf(error) })
        bad(`清理本轮成果失败：${resolved}（${messageOf(error)}）`)
      }
    }
    const resolvedOutcomeRoot = path.resolve(outcomeRoot)
    try {
      const rootInfo = lstatSync(resolvedOutcomeRoot)
      if (
        rootInfo.isDirectory()
        && !isReparsePoint(resolvedOutcomeRoot)
        && realPathInside(devRoot, resolvedOutcomeRoot)
      ) {
        rmdirSync(resolvedOutcomeRoot)
        evidence.cleanup.push({ directory: resolvedOutcomeRoot, removed: true })
      }
    } catch {
      // 目录不存在、非空或含重解析点：保留，不递归删除。
    }
    try {
      const workspaceInfo = lstatSync(workspaceDir)
      if (
        workspaceInfo.isDirectory()
        && !isReparsePoint(workspaceDir)
        && realPathInside(devRoot, workspaceDir)
      ) {
        rmdirSync(workspaceDir)
        evidence.cleanup.push({ directory: path.resolve(workspaceDir), removed: true })
      }
    } catch {
      // 会话工作区仍非空或不存在：保留，不递归删除。
    }
    writeFileSync(evidenceFile, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
    ok(`证据：${evidenceFile}`)
    if (evidence.failures.length > 0) {
      bad(`本轮失败 ${evidence.failures.length} 项，证据已保留`)
    }
  }
  return evidence
}

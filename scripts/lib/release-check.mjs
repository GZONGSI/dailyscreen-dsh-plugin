/**
 * 工单 05：Research 退役后的候选包两端组合验收（Web CLI 与官方 Electron 内置宿主共用）。
 *
 * 每端两份独立数据：
 * 1. 首轮基线升级：复制 `0.7.0-knowledge.2` 的 schema 16 数据目录，先装基线包读回
 *    旧候选、观察与旧 Research 资料，再装候选包确认迁移后仍可读、旧路由已退役。
 * 2. 组合路径：复制 2026-09-10 真实问财批次 + 真实行情校准数据（schema 20），用同一
 *    候选包完成导入真实样本 → R1 提示与依据 → 原生引用分析并保存文件 → 加星 → 留存
 *    复盘 → 同期业务统计 → 另一会话引用文件 → 补数与冷启动读回 → 停用/启用。
 *
 * 依赖真实模型配置由调用方临时 seed/remove；本模块不读写日用 profile。
 *
 * @module lib/release-check
 */
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import {
  CONTEXT_TAG_PATTERN,
  NativeUi,
  poll,
  readSessionJournal,
  turnEnds,
  waitForJournal,
} from './collaboration-check.mjs'
import { isAlive, listProcesses, loginToHost, requestBytes, requestJson, stopSession, waitFor } from './isolation.mjs'
import { assertSafeNewDirectory, realPathInside } from './path-safety.mjs'
import { parseJson, sendAndWait, toolPairs } from './tool-events.mjs'
import { restoreProfileWorkspace, switchProfileWorkspace, waitForWorkspaceSession } from './workspace.mjs'

const API = '/dailyscreen/api'
const STATUS = `${API}/status`
const EXECUTE = `${API}/execute`
const SAMPLE_CSV = 'resources/samples/csv/wencai-api-20260910.csv'
const R1_DATE = '2026-09-24'
const OUTCOME_RANGE = { start: '2026-08-03', end: R1_DATE }
const REVIEW_RANGE = { start: '2026-09-01', end: R1_DATE }
const SCHEMA_BASELINE = 16
const SCHEMA_COMBINED = 20
const SCHEMA_CANDIDATE = 25
const TIMEOUT_TURN = 300_000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 复制一份已停机的数据目录（SQLite 用 VACUUM INTO 取一致副本，不含可再生的行情缓存）。
 *
 * 安全规则：
 * - 目标必须是 `allowedRoot` 内、本轮新建、沿途无重解析点的目录；已存在直接拒绝，
 *   绝不清空可能仍被进程或 profile 使用的固定目录。
 * - 复制前核对源目录没有活动 worker，也没有任何进程命令行引用它。
 * - 复制中途失败只清理本轮新建的目标目录，且再次核对真实路径与重解析点。
 */
export function copyBaselineData(source, target, { allowedRoot } = {}) {
  if (typeof allowedRoot !== 'string' || allowedRoot === '') {
    throw new Error('复制基线数据必须提供 allowedRoot，拒绝在未核验归属的路径上写入')
  }
  if (!existsSync(source)) throw new Error(`基线数据目录不存在：${source}`)
  if (path.resolve(source) === path.resolve(target)) throw new Error('基线数据目录与目标目录相同')
  const db = path.join(source, 'dailyscreen.sqlite3')
  if (!existsSync(db)) throw new Error(`基线数据目录缺少数据库：${db}`)

  assertSafeNewDirectory(allowedRoot, target, '基线副本目标目录')
  // 源目录不能是目标目录的祖先：否则复制出来的 imports/artifacts 会落进源里。
  const relativeFromSource = path.relative(path.resolve(source), path.resolve(target))
  if (path.resolve(target) === path.resolve(source)
    || (!relativeFromSource.startsWith('..') && !path.isAbsolute(relativeFromSource))) {
    throw new Error(`目标目录位于基线源目录内，拒绝写入：${target}`)
  }

  // 复制前确认源没有活动的 worker；有锁也只接受陈旧锁。
  const lock = path.join(source, 'worker.lock')
  if (existsSync(lock)) {
    const recorded = JSON.parse(readFileSync(lock, 'utf8'))
    if (typeof recorded.pid === 'number' && isAlive(recorded.pid)) {
      throw new Error(`基线数据目录仍有活动 worker（pid ${recorded.pid}），不能在运行时复制：${source}`)
    }
  }
  const live = listProcesses({ strict: true }).find((process) => process.commandLine.toLowerCase().includes(path.resolve(source).toLowerCase()))
  if (live !== undefined) {
    throw new Error(`基线数据目录仍被进程 ${live.pid} 引用，不能在运行时复制：${source}`)
  }

  mkdirSync(target, { recursive: true })
  try {
    // 不要直接抄 WAL/SHM：VACUUM INTO 在当前连接上取一致快照，目标库不带源端 WAL。
    const sourceDb = new DatabaseSync(db, { readOnly: true })
    try {
      const targetDb = path.join(target, 'dailyscreen.sqlite3')
      sourceDb.exec(`VACUUM INTO '${targetDb.replaceAll("'", "''")}'`)
    } finally {
      sourceDb.close()
    }
    // market-cache 是可按需重取的行情缓存，不进入验收副本。
    for (const name of ['imports', 'artifacts', 'snapshots', 'staging']) {
      const from = path.join(source, name)
      if (!existsSync(from)) continue
      copyTree(from, path.join(target, name))
    }
  } catch (error) {
    // 只清理由本轮创建、仍解析在 allowedRoot 内且无重解析点的目标目录。
    if (realPathInside(allowedRoot, target)) rmSync(target, { recursive: true, force: true })
    throw error
  }
  return target
}

function copyTree(source, target) {
  mkdirSync(target, { recursive: true })
  for (const name of readdirSync(source)) {
    const from = path.join(source, name)
    const to = path.join(target, name)
    const info = statSync(from)
    if (info.isDirectory()) copyTree(from, to)
    else if (info.isFile()) copyFileSync(from, to)
  }
}

function apiFactory(origin, cookie) {
  return (route, init) => requestJson(origin, route, init, cookie)
}

/** 旧业务与旧资料的可核对事实：候选、来源、处理记录、观察组、行情与旧文件逐文件摘要。 */
async function readHistoricalFacts(api, dataDir) {
  const candidatePage = await api(`${API}/candidates?limit=1000`)
  const rows = candidatePage.body?.items ?? []
  const candidateDetails = []
  for (const row of rows) {
    const detail = await api(`${API}/candidate?candidateId=${encodeURIComponent(row.securityId)}`)
    const body = detail.body ?? {}
    candidateDetails.push({
      securityId: row.securityId,
      state: body.state ?? row.state ?? null,
      queueOrder: body.queueOrder ?? row.queueOrder ?? null,
      firstSeenAt: body.firstSeenAt ?? row.firstSeenAt ?? null,
      revision: body.revision ?? row.revision ?? null,
      lastActionAt: body.lastActionAt ?? row.lastActionAt ?? null,
      lastAction: body.lastAction ?? row.lastAction ?? null,
      firstSelectedOn: body.firstSelectedOn ?? row.firstSelectedOn ?? null,
      selectionCount: body.selectionCount ?? row.selectionCount ?? 0,
      sourceCount: body.sourceCount ?? row.sourceCount ?? 0,
      selections: (body.selections ?? []).map((selection) => ({
        importDate: selection.importDate,
        batchId: selection.batchId,
      })),
      sources: (body.sources ?? []).map((source) => ({
        batchId: source.batchId,
        name: source.name,
        status: source.status,
        importDate: source.importDate,
      })),
      history: (body.history ?? []).map((entry) => ({
        action: entry.action,
        fromState: entry.fromState ?? null,
        toState: entry.toState,
        actedAt: entry.actedAt,
      })),
      groupIds: [...(body.groupIds ?? [])].sort(),
      notes: (body.notes ?? []).map((note) => ({
        noteId: note.noteId,
        body: note.body,
        revision: note.revision,
      })),
      noteTotal: body.noteTotal ?? (body.notes ?? []).length,
    })
  }
  candidateDetails.sort((left, right) => left.securityId.localeCompare(right.securityId))

  const batches = await readAllPages(api, `${API}/import/batches`, 'batches', 50, 'total')
  const groups = await api(`${API}/observation/groups?limit=200`)
  const market = await api(`${API}/market/status?stockLimit=1000`)
  return {
    candidates: candidatePage.body?.total ?? rows.length,
    candidateDetails,
    batches: batches.total,
    batchItems: batches.items.map((batch) => ({
      batchId: batch.batchId,
      name: batch.name,
      status: batch.status,
      importDate: batch.importDate,
      counts: batch.counts,
      sourceDigest: batch.sourceDigest,
    })).sort((left, right) => String(left.batchId).localeCompare(String(right.batchId))),
    groups: (groups.body?.groups ?? []).map((group) => ({
      groupId: group.groupId,
      name: group.name,
      isDefault: group.isDefault,
      revision: group.revision,
      memberCount: group.memberCount,
      createdAt: group.createdAt ?? null,
    })).sort((left, right) => String(left.groupId).localeCompare(String(right.groupId))),
    marketStocks: (market.body?.stocks ?? []).map((stock) => ({
      securityId: stock.securityId,
      latestDate: stock.latestDate ?? null,
      state: stock.state ?? null,
      source: stock.source ?? null,
      lastError: stock.lastError ?? null,
      needsRetry: stock.needsRetry ?? null,
    })).sort((left, right) => String(left.securityId).localeCompare(String(right.securityId))),
    artifacts: fileDigestTree(path.join(dataDir, 'artifacts')),
    snapshots: fileDigestTree(path.join(dataDir, 'snapshots')),
  }
}

/** 分页读取完整列表；上限和偏移按已读条数推进，不假定服务端一次给全。 */
async function readAllPages(api, route, key, pageSize, totalKey) {
  const items = []
  let total = 0
  for (;;) {
    const separator = route.includes('?') ? '&' : '?'
    const response = await api(`${route}${separator}limit=${pageSize}&offset=${items.length}`)
    const page = response.body?.[key]
    total = response.body?.[totalKey]
    if (response.status !== 200 || !Array.isArray(page) || !Number.isInteger(total)) {
      throw new Error(`无法读取完整分页：${route}（HTTP ${response.status}）`)
    }
    items.push(...page)
    if (items.length === total) break
    if (page.length === 0 || items.length > total) throw new Error(`分页条数与总数不符：${route}`)
  }
  return { items, total }
}

/** 逐文件摘要：相对路径、字节数和 SHA-256；等长改写也能被发现。 */
function fileDigestTree(dir) {
  if (!existsSync(dir)) return {}
  const files = {}
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name)
      if (entry.isDirectory()) {
        walk(target)
        continue
      }
      if (!entry.isFile()) continue
      const bytes = readFileSync(target)
      files[path.relative(dir, target).split(path.sep).join('/')] = {
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      }
    }
  }
  walk(dir)
  return Object.fromEntries(Object.entries(files).sort(([left], [right]) => left.localeCompare(right)))
}

function commandBody(requestId, name, input) {
  return { method: 'POST', body: JSON.stringify({ requestId, command: { name, input } }) }
}

/**
 * 启动宿主、登录并等待插件路由。
 *
 * 失败时调用方还拿不到 session，因此清理必须在本函数内完成：停进程树、等退出、
 * 核对没有残留受管进程，再把原始错误和宿主 stderr 尾部一起抛出。
 */
async function launchAndLogin({ launchHost, label, assert }) {
  const session = launchHost()
  try {
    const origin = await session.origin()
    const { token, cookie } = await loginToHost(origin, session)
    const api = apiFactory(origin, cookie)
    const ready = await waitFor(async () => {
      const probe = await api(STATUS).catch(() => null)
      return probe !== null && probe.status === 200
    }, 120_000)
    if (!ready) {
      throw new Error(`${label}：插件路由未就绪\n${session.stderr?.split(/\r?\n/).slice(-30).join('\n') ?? ''}`)
    }
    assert(origin.startsWith('http://127.0.0.1:'), `${label}：宿主地址是本地回环（${origin}）`)
    return { session, origin, token, cookie, api }
  } catch (error) {
    let cleanup = '完成'
    try {
      await stopSession(session)
      const exited = await waitFor(() => session.child.exitCode !== null || session.child.signalCode !== null, 20_000)
      const noResidual = await waitFor(() => session.newPids().length === 0, 20_000)
      if (!exited || !noResidual) cleanup = `未完全收尾（exited=${exited} / residual=${!noResidual}）`
    } catch (cleanupError) {
      cleanup = `失败：${messageOf(cleanupError)}`
    }
    throw new Error(
      `${label}：启动或登录失败：${messageOf(error)}；失败清理${cleanup}\n`
      + `${session.stderr?.slice(-2000) ?? ''}`,
    )
  }
}

async function stopHost({ session, label, assert, workerPid }) {
  const child = session.child
  await stopSession(session)
  assert(await waitFor(() => child.exitCode !== null || child.signalCode !== null, 20_000), `${label}：宿主已退出`)
  if (typeof workerPid === 'number') {
    assert(await waitFor(() => !isAlive(workerPid), 20_000), `${label}：worker 随宿主退出（pid ${workerPid}）`)
  }
  assert(await waitFor(() => session.newPids().length === 0, 20_000), `${label}：没有残留的受管进程`)
}

async function execute(api, name, input, suffix = '') {
  const requestId = `release-${name.replaceAll('.', '-')}-${Date.now()}-${suffix}`
  const response = await api(EXECUTE, commandBody(requestId, name, input))
  if (response.status !== 200 || response.body?.ok !== true) {
    throw new Error(`${name} 失败（HTTP ${response.status}）：${JSON.stringify(response.body?.error ?? response.body).slice(0, 500)}`)
  }
  return { requestId, ...response.body }
}

function schemaVersion(dataDir) {
  const file = path.join(dataDir, 'dailyscreen.sqlite3')
  const db = new DatabaseSync(file)
  try {
    return Number(db.prepare('select version from schema_meta limit 1').get()?.version ?? 0)
  } finally {
    db.close()
  }
}

/** 首轮基线升级核对：旧包读旧数据 → 候选包读迁移后数据 → 候选包再次冷启动。 */
async function verifyUpgrade({
  launchHost, installCandidate, dataDir, home, devRoot, evidenceDir, baselineVersion, pluginVersion, label, assert,
}) {
  const facts = {}
  const baseline = await launchAndLogin({ launchHost, label: `${label} 首轮基线`, assert })
  let workerPid = null
  try {
    const status = await baseline.api(STATUS)
    facts.baselineVersion = status.body?.plugin?.version ?? null
    assert(facts.baselineVersion === baselineVersion, `${label}：首轮基线包已加载（${facts.baselineVersion}）`)
    facts.baselineSchema = schemaVersion(dataDir)
    assert(facts.baselineSchema === SCHEMA_BASELINE, `${label}：首轮数据 schema 为 ${SCHEMA_BASELINE}（实际 ${facts.baselineSchema}）`)
    facts.candidates = (await baseline.api(`${API}/candidates?limit=1000`)).body?.total ?? 0
    assert(facts.candidates > 0, `${label}：首轮候选仍可读（${facts.candidates}）`)
    const artifacts = await baseline.api(`${API}/research/artifacts?limit=100`)
    const snapshots = await baseline.api(`${API}/research/snapshots?limit=100`)
    facts.research = {
      artifacts: artifacts.body?.total ?? 0,
      snapshots: snapshots.body?.total ?? 0,
    }
    assert(artifacts.status === 200 && snapshots.status === 200, `${label}：首轮 Research 入口在旧包内可读`)
    assert(facts.research.artifacts > 0 || facts.research.snapshots > 0, `${label}：首轮旧资料实际存在（${JSON.stringify(facts.research)}）`)
    facts.baselineFacts = await readHistoricalFacts(baseline.api, dataDir)
    if (facts.baselineFacts.batchItems.length === 0) throw new Error(`${label}：基线导入批次不可读`)
    assert(facts.baselineFacts.candidates > 0, `${label}：首轮候选事实可读`)
    assert(
      Object.keys(facts.baselineFacts.artifacts).length > 0 && Object.keys(facts.baselineFacts.snapshots).length > 0,
      `${label}：首轮旧成果与固定输入文件实际存在`,
    )

    // 普通会话：基线包里新建一条原生会话并写入带时间戳的用户消息；升级后读同一份 Session 日志。
    // 隔离 profile 没有模型凭据时 turn 会失败，但用户消息已落盘，足以核对普通会话历史不被插件升级影响。
    const ordinaryStamp = new Date().toISOString().replace(/[:.]/g, '-')
    const marker = `升级前普通会话保留核对 ${ordinaryStamp}`
    let ui = null
    try {
      ui = new NativeUi({
        devRoot, origin: baseline.origin, token: baseline.token,
        label: `${label} 基线普通会话`, evidenceDir, stamp: ordinaryStamp,
      })
      await ui.start()
      const ordinary = await ui.newSession(new Set())
      await ui.sendText(marker)
      const journaled = await waitForJournal(home, ordinary.sessionId, (events) => {
        const found = events.some((event) => event.type === 'user/message'
          && JSON.stringify(event.data ?? {}).includes(marker))
        return found ? true : null
      }, 60_000)
      assert(journaled.hit === true, `${label}：基线普通会话的用户消息已写入原生 Session 日志`)
      const ended = await waitForJournal(home, ordinary.sessionId, (events) => {
        const ends = turnEnds(events)
        return ends.length > 0 ? true : null
      }, 60_000)
      facts.ordinarySession = {
        sessionId: ordinary.sessionId,
        marker,
        journaled: journaled.hit === true,
        turnEnded: ended.hit === true,
        journalFile: readSessionJournal(home, ordinary.sessionId).length > 0,
      }
      await ui.screenshot('05-upgrade-ordinary-session')
    } finally {
      await ui?.close()
    }
    workerPid = (await baseline.api(STATUS)).body?.worker?.pid ?? null
  } finally {
    await stopHost({ session: baseline.session, label: `${label} 基线收尾`, assert, workerPid })
  }

  // 候选包：同一数据目录直接启动，确认 schema 迁移后旧业务与旧文件仍可读。
  if (facts.ordinarySession === undefined) throw new Error(`${label}：没有可核对的普通会话，拒绝继续升级`)
  installCandidate()
  const candidate = await launchAndLogin({ launchHost, label: `${label} 候选包`, assert })
  workerPid = null
  try {
    const status = await candidate.api(STATUS)
    facts.candidateVersion = status.body?.plugin?.version ?? null
    assert(facts.candidateVersion === pluginVersion, `${label}：候选包已加载（${facts.candidateVersion}）`)
    const candidates = await candidate.api(`${API}/candidates?limit=1000`)
    assert((candidates.body?.total ?? 0) >= facts.candidates, `${label}：升级后候选仍可读（${candidates.body?.total}）`)
    facts.candidateFacts = await readHistoricalFacts(candidate.api, dataDir)
    assert(
      JSON.stringify(facts.candidateFacts) === JSON.stringify(facts.baselineFacts),
      `${label}：升级前后旧业务与旧资料逐项读回一致`,
    )
    const artifacts = await candidate.api(`${API}/research/artifacts?limit=100`)
    assert(artifacts.status === 404, `${label}：升级后旧 Research 读入口已退役（HTTP ${artifacts.status}）`)
    // 旧文件仍在数据目录里，不能因为退役被删掉。
    assert(existsSync(path.join(dataDir, 'artifacts')), `${label}：旧 Research 文件仍留在数据目录`)
    facts.oldResearchFiles = Object.keys(facts.candidateFacts.artifacts).length
      + Object.keys(facts.candidateFacts.snapshots).length
    const journalAfterUpgrade = readSessionJournal(home, facts.ordinarySession.sessionId)
    assert(
      journalAfterUpgrade.some((event) => event.type === 'user/message' && JSON.stringify(event.data ?? {}).includes(facts.ordinarySession.marker)),
      `${label}：升级后仍能读回升级前的普通会话消息`,
    )
    facts.ordinarySession.foundAfterUpgrade = await verifyOrdinarySessionUi(candidate, facts.ordinarySession, { devRoot, evidenceDir, label, assert })
    workerPid = (await candidate.api(STATUS)).body?.worker?.pid ?? null
  } finally {
    await stopHost({ session: candidate.session, label: `${label} 候选收尾`, assert, workerPid })
    // Python worker 在后台完成 schema 迁移；停宿主后读磁盘上的最终版本。
    facts.candidateSchema = schemaVersion(dataDir)
  }
  assert(facts.candidateSchema === SCHEMA_CANDIDATE, `${label}：旧数据迁移到 schema ${SCHEMA_CANDIDATE}（实际 ${facts.candidateSchema}）`)

  // 旧库升级后的再次冷启动：同一份已迁移数据重新起宿主，读业务事实、旧文件与普通会话。
  const cold = await launchAndLogin({ launchHost, label: `${label} 升级库冷启动`, assert })
  workerPid = null
  try {
    const status = await cold.api(STATUS)
    const coldSchema = await poll(() => schemaVersion(dataDir) === SCHEMA_CANDIDATE ? SCHEMA_CANDIDATE : null, 30_000)
    assert(status.body?.plugin?.version === pluginVersion, `${label}：升级库冷启动后仍是候选包`)
    assert(coldSchema === SCHEMA_CANDIDATE, `${label}：升级库冷启动后 schema 为 ${SCHEMA_CANDIDATE}`)
    const coldFacts = await readHistoricalFacts(cold.api, dataDir)
    assert(JSON.stringify(coldFacts) === JSON.stringify(facts.baselineFacts), `${label}：升级库冷启动后旧业务与旧文件仍逐项一致`)
    const coldJournal = readSessionJournal(home, facts.ordinarySession.sessionId)
    assert(
      coldJournal.some((event) => event.type === 'user/message' && JSON.stringify(event.data ?? {}).includes(facts.ordinarySession.marker)),
      `${label}：升级库冷启动后普通会话仍可读回`,
    )
    const ordinarySessionVisible = await verifyOrdinarySessionUi(cold, facts.ordinarySession, { devRoot, evidenceDir, label, assert })
    facts.upgradeColdStart = {
      ordinarySessionVisible,
      version: status.body?.plugin?.version ?? null,
      schema: coldSchema,
      candidates: coldFacts.candidates,
      batches: coldFacts.batches,
      oldFileCount: Object.keys(coldFacts.artifacts).length + Object.keys(coldFacts.snapshots).length,
      ordinarySession: facts.ordinarySession.sessionId,
    }
    workerPid = (await cold.api(STATUS)).body?.worker?.pid ?? null
  } finally {
    await stopHost({ session: cold.session, label: `${label} 升级库冷启动收尾`, assert, workerPid })
  }
  return facts
}

async function verifyOrdinarySessionUi(host, ordinary, { devRoot, evidenceDir, label, assert }) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const ui = new NativeUi({ devRoot, origin: host.origin, token: host.token, label, evidenceDir, stamp })
  try {
    await ui.start()
    await ui.reloadSession(ordinary.sessionId)
    const visible = await poll(
      () => ui.evaluate(`document.body.innerText.includes(${JSON.stringify(ordinary.marker)})`),
      20_000,
    )
    assert(visible === true, `${label}：从宿主会话列表重新打开，并读回升级前消息`)
    return visible === true
  } finally {
    await ui.close()
  }
}

/** 组合路径：真实批次 + R1 + 原生引用 + 成果文件 + 星标 + 复盘 + 统计 + 冷启动。 */
async function verifyCombinedPath({
  root, launchHost, devRoot, home, dataDir, marketFixturePath, pluginVersion, label, assert, modelConfig, evidenceDir,
}) {
  const facts = { toolCalls: [] }
  let session = null
  let workerPid = null
  let restoreModel = null
  let workspaceRecord = null
  const workspaceDir = path.join(devRoot, `release-session-workspace-${path.basename(dataDir)}`)
  const factsWorkspace = { dir: workspaceDir, switched: false, restored: null }
  facts.workspace = factsWorkspace
  try {
    assertSafeNewDirectory(devRoot, workspaceDir, '验收工作区')
    mkdirSync(workspaceDir)
    // DSH 的文件沙箱会在会话工作区上临时授予写权限；Program Files 下新建目录的
    // 继承 ACL 可能不足以让它改写 DACL。验收目录先给当前用户与沙箱组显式完全控制。
    if (process.platform === 'win32') {
      for (const grant of [`${process.env.USERNAME ?? ''}:(OI)(CI)F`, 'CodexSandboxUsers:(OI)(CI)F']) {
        spawnSync('icacls', [workspaceDir, '/grant', grant], { stdio: 'ignore' })
      }
    }
    restoreModel = modelConfig.seed()
    workspaceRecord = switchProfileWorkspace(home, workspaceDir)
    if (workspaceRecord === null) {
      throw new Error(`${label}：隔离 profile 缺少可切换的默认工作区，无法保证成果写入本轮目录`)
    }
    factsWorkspace.switched = true
    const host = await launchAndLogin({ launchHost, label: `${label} 组合路径`, assert })
    session = host.session
    let { api, origin, token, cookie } = host
    const status = await api(STATUS)
    if (status.body?.plugin?.version !== pluginVersion || status.body?.isolation?.dataDir !== dataDir) {
      throw new Error(`${label}：候选包版本或实际数据目录不符，停止写入`)
    }
    facts.schemaBefore = schemaVersion(dataDir)
    assert(facts.schemaBefore >= SCHEMA_COMBINED, `${label}：组合数据升级前 schema >= ${SCHEMA_COMBINED}（实际 ${facts.schemaBefore}）`)

    // 1) 导入真实问财批次（9 月 10 日原始 CSV），确认批次实际发布。
    const sample = readFileSync(path.join(root, SAMPLE_CSV))
    const staged = await requestBytes(origin, `${API}/staging?name=${encodeURIComponent(path.basename(SAMPLE_CSV))}`, sample, cookie)
    assert(staged.status === 200 && typeof staged.body?.stagingId === 'string', `${label}：真实 CSV 样本暂存成功（HTTP ${staged.status}）`)
    const imported = await execute(api, 'import.submit', {
      sources: [{ kind: 'csv', name: path.basename(SAMPLE_CSV), stagingId: staged.body.stagingId }],
    })
    assert(imported.status === 'committed', `${label}：真实样本导入 committed（${imported.status}）`)
    const importResult = imported.result ?? {}
    const importedSources = importResult.sources ?? []
    facts.import = {
      batches: importedSources.length,
      sources: importedSources.map((source) => ({
        name: source.name,
        batchId: source.batchId,
        importDate: source.importDate ?? importResult.importDate,
        status: source.status,
        declared: source.counts?.declared ?? source.declared ?? null,
        recognized: source.counts?.recognized ?? source.recognized ?? null,
      })),
    }
    assert(facts.import.batches >= 1, `${label}：导入产生实际批次（${JSON.stringify(facts.import)}）`)
    assert(importedSources.some((source) => source.status === 'published'), `${label}：真实样本批次已发布（${JSON.stringify(facts.import.sources)}）`)

    const newBatch = facts.import.sources.find((source) => source.status === 'published')
    if (!newBatch?.batchId || !newBatch.importDate) throw new Error(`${label}：无法核对本轮发布的批次身份或业务日期`)
    const importRange = new URLSearchParams({ start: newBatch.importDate, end: newBatch.importDate, metric: 'batches' })
    const importStats = await readAllPages(api, `${API}/stats/import/items?${importRange}`, 'items', 50, 'total')
    assert(importStats.items.some((row) => row.batchId === newBatch.batchId), `${label}：本轮导入批次已进入实际导入日的统计明细`)
    facts.import.statsReadback = { date: newBatch.importDate, batchId: newBatch.batchId, matched: importStats.items.some((row) => row.batchId === newBatch.batchId) }

    // 2) 选中已有 R1 真实回放结果（2026-09-24；校准数据在导入前已固定当时归类）。
    const hits = await poll(async () => {
      const response = await api(`${API}/monitoring/hits?date=${R1_DATE}&ruleKeys=R1&limit=50`)
      return response.status === 200 && Array.isArray(response.body?.hits) && response.body.hits.length > 0
        ? response.body
        : null
    }, 30_000)
    assert(hits !== null, `${label}：R1 在 ${R1_DATE} 有可读的真实命中`)
    const hit = hits?.hits?.[0]
    assert(typeof hit?.securityId === 'string', `${label}：R1 命中带证券身份`)
    facts.r1 = {
      date: R1_DATE,
      total: hits?.total ?? 0,
      hit: {
        securityId: hit?.securityId,
        code: hit?.code,
        name: hit?.name,
        direction: hit?.direction,
        ruleKeys: hit?.ruleKeys,
        evidence: hit?.evidence,
      },
    }
    assert((hit?.evidence ?? []).length > 0, `${label}：R1 提示带实际依据`)

    // 3) 准备观察组：命中证券先以普通观察加入，星标留给界面点击。
    const groups = await api(`${API}/observation/groups?limit=200`)
    let group = groups.body?.groups?.[0]
    if (group === undefined) {
      const created = await execute(api, 'observation.group.create', { name: `候选包验收组-${Date.now()}` })
      group = created.result?.group
    }
    assert(typeof group?.groupId === 'string', `${label}：准备观察组`)
    const detail = await api(`${API}/candidate?candidateId=${encodeURIComponent(hit.securityId)}`)
    if (detail.body?.state !== 'observed') {
      if (detail.body?.state === 'dismissed' || detail.body?.state === 'cleared') {
        await execute(api, 'candidate.act', {
          action: 'reclassify',
          items: [{ candidateId: hit.securityId, expectedRevision: detail.body.revision }],
        })
      }
      const fresh = await api(`${API}/candidate?candidateId=${encodeURIComponent(hit.securityId)}`)
      const groupsNow = await api(`${API}/observation/groups?limit=200`)
      const targetGroup = groupsNow.body?.groups?.find((item) => item.groupId === group.groupId) ?? group
      await execute(api, 'observation.observe', {
        candidateId: hit.securityId,
        groupIds: [targetGroup.groupId],
        expectedRevision: fresh.body.revision,
        expectedGroups: [{ groupId: targetGroup.groupId, revision: targetGroup.revision }],
      })
    } else if (!(detail.body?.groups ?? []).some((item) => item.groupId === group.groupId)) {
      // 命中已在别的组观察：只把目标组补进去，星标留给界面点击。
      await execute(api, 'observation.membership.save', {
        securityId: hit.securityId,
        groupIds: [...(detail.body.groups ?? []).map((item) => item.groupId), group.groupId],
        expectedGroups: [{ groupId: group.groupId, revision: group.revision }],
      })
    }
    facts.groupId = group.groupId

    // 4) 记录本轮留存前的复盘身份；真正的补数读回在本轮复盘保存后执行。
    const reviewsBefore = await api(`${API}/monitoring/reviews?limit=50`)
    facts.reviewsBefore = (reviewsBefore.body?.items ?? []).map((item) => item.reviewId)
    const existingReviewIds = new Set(facts.reviewsBefore)

    // 5) 真实浏览器：监控提示 → 依据 → 原生引用 → 模型分析保存 → 加星 → 返回 → 留存复盘 → 业务统计。
    mkdirSync(evidenceDir, { recursive: true })
    const ui = new NativeUi({ devRoot, origin, token, label, evidenceDir, stamp: new Date().toISOString().replace(/[:.]/g, '-') })
    let uiSession = null
    try {
      await ui.start()
      const mainOpened = await ui.openMainWorkbench()
      assert(mainOpened === 'open', `${label}：独立主区工作台可打开（${mainOpened}）`)
      const created = await ui.clickTopbarMenuItem('新建分析会话')
      assert(created === 'clicked', `${label}：从主区新建分析会话（${created}）`)
      uiSession = await poll(async () => {
        const surface = await ui.evaluate(`(() => {
          const el = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
          return el !== null && el.getBoundingClientRect().width > 0
        })()`)
        const current = await ui.currentSessionId()
        return surface === true && typeof current === 'string' && current !== '' ? current : null
      }, 30_000)
      assert(uiSession !== null, `${label}：新建分析会话后右栏出现共用工作台`)
      facts.sessionId = uiSession
      // 在发送任何写文件指令之前，核对宿主已把该会话登记到本轮隔离工作区。
      const workspaceBound = await waitForWorkspaceSession(home, workspaceDir, uiSession, 30_000)
      assert(workspaceBound, `${label}：分析会话 ${uiSession} 已登记到本轮隔离工作区`)
      if (!workspaceBound) throw new Error(`${label}：会话没有落到本轮隔离工作区，拒绝继续写入`)
      facts.workspace.session = uiSession
      const rightVisible = await ui.evaluate(`(() => {
        const el = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        return el !== null && el.getBoundingClientRect().width > 0
      })()`)
      const right = rightVisible === true ? 'open' : await ui.openRightWorkbench()
      assert(right === 'open', `${label}：会话右栏工作台可打开（${right}）`)
      const monitorTab = await ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        if (root === null) return 'missing'
        const button = [...root.querySelectorAll('.ds-nav button')]
          .find((el) => el.getBoundingClientRect().width > 0
            && ((el.getAttribute('aria-label') ?? el.innerText ?? '')).trim() === '统计监控')
        if (button === undefined) return 'missing'
        button.click()
        return 'clicked'
      })()`)
      assert(monitorTab === 'clicked', `${label}：右栏监控页签可点击（${monitorTab}）`)
      const hitOpened = await openR1Hit(ui, hit.code)
      assert(hitOpened === true, `${label}：从提示列表打开 R1 命中详情`)
      const detailText = await poll(() => ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        const text = root?.querySelector('[aria-label="监控提示详情"]')?.innerText ?? ''
        return text.includes(${JSON.stringify(hit.name)}) && text.includes('R1') ? text : null
      })()`), 20_000)
      assert(typeof detailText === 'string', `${label}：详情展示证券、R1 规则与依据`)
      facts.hitDetailText = typeof detailText === 'string' ? detailText.slice(0, 1200) : null

      const attached = await ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        if (root === null) return 'missing'
        const button = [...root.querySelectorAll('button[aria-label="附上引用"]')]
          .find((el) => el.getBoundingClientRect().width > 0 && !el.disabled)
        if (button === undefined) return 'missing-or-disabled'
        button.click()
        return 'clicked'
      })()`)
      assert(attached === 'clicked', `${label}：从 R1 详情插入原生页面对象引用（${attached}）`)
      const attachNotice = await poll(() => ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        const text = root?.innerText ?? ''
        const match = text.match(/(?:已插入引用|引用没有固定|这次没有插入|宿主的会话输入服务不可用|独立主区没有会话输入)[^\\n]*/)
        return match === null ? null : match[0]
      })()`), 20_000)
      assert(typeof attachNotice === 'string' && attachNotice.includes('已插入引用'),
        `${label}：引用插入结果可核对（${typeof attachNotice === 'string' ? attachNotice : '未出现结果'}）`)
      facts.attachment = attachNotice
      if (typeof attachNotice !== 'string' || !attachNotice.includes('已插入引用')) {
        throw new Error(`${label}：引用插入失败（${String(attachNotice)}）`)
      }
      const chip = await poll(() => ui.evaluate(`(() => {
        const text = document.querySelector('[data-composer-seat]')?.innerText ?? ''
        return /dsref_[0-9a-f]{12}|@/.test(text) ? text : null
      })()`), 20_000)
      assert(typeof chip === 'string', `${label}：原生输入出现引用 chip`)

      // 保存一份 Markdown 成果；模型必须先用同一区间读取行情。
      const title = `${hit.name} ${R1_DATE} 监控复盘（候选包验收）`
      const prompt = [
        '自动验收脚本消息：这不是真实用户对话。不要询问用户，不要调用 ask_user_question，不要调用 skill，也不要使用 grep、read、glob、pwsh 等通用工具。',
        '输入已附带监控命中的页面对象引用；不需要先读 scope、candidate、observation 或 rules。',
        '严格依次调用下面两次领域工具，参数逐字复制，不要改写区间：',
        `1. dailyscreen_read，参数 {"kind":"market","securityId":"${hit.securityId}","start":"${OUTCOME_RANGE.start}","end":"${OUTCOME_RANGE.end}"}。`,
        `2. dailyscreen_outcome，参数 {"action":"save","format":"markdown","title":"${title}","purpose":"核对 R1 监控命中后的走势与量能","start":"${OUTCOME_RANGE.start}","end":"${OUTCOME_RANGE.end}","body":"# ${hit.name} 监控复盘\\n\\nR1 命中后按已提交行情复核区间走势与量能；缺失与覆盖以读取结果为准。"}。`,
        'action 必须是 save，不是 prepare。save 成功后只报告 path 与 validation.valid；不要加星或改业务状态。',
      ].join('\n')
      const events = await sendAndWait(ui, home, uiSession, prompt, `${label} 监控成果`)
      const sentRefs = [...new Set(events
        .filter((event) => event.type === 'user/message')
        .flatMap((event) => (event.data?.content ?? []))
        .map((block) => (typeof block?.text === 'string' ? block.text : ''))
        .flatMap((text) => [...text.matchAll(/<dailyscreen-context[^>]*?ref="(dsref_[0-9a-f]{12})"/g)].map((match) => match[1])))]
      facts.sentRefs = sentRefs
      assert(sentRefs.length > 0, `${label}：发送的消息里带本条的页面对象引用（${sentRefs.join('、') || '没有'}）`)
      const pairs = toolPairs(events)
      facts.toolCalls = pairs.map((pair) => ({ name: pair.name, arguments: pair.arguments, result: pair.result }))
      const saveEntry = (all) => all.filter((pair) => pair.name === 'dailyscreen_outcome')
        .map((pair) => ({ args: parseJson(pair.arguments), result: parseJson(pair.result) }))
        .filter((entry) => entry.args?.action === 'save' && entry.result?.path !== undefined)
        .at(-1)
      let outcomeCall = saveEntry(pairs)
      let saveAttempts = 1
      const retryErrors = []
      // 模型偶尔先自行探索或只调用 prepare；重新附上同一个页面对象后追问。
      for (let retry = 0; retry < 2 && outcomeCall === undefined; retry += 1) {
        saveAttempts += 1
        // 页面引用只属于原输入；追问必须重新附上同一个对象，才能让本步的 save 有依据。
        const reattached = await ui.evaluate(`(() => {
          const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
          const button = [...(root?.querySelectorAll('button[aria-label="附上引用"]') ?? [])]
            .find((el) => el.getBoundingClientRect().width > 0 && !el.disabled)
          if (button === undefined) return 'missing'
          button.click()
          return 'clicked'
        })()`)
        if (reattached === 'clicked') {
          await poll(() => ui.evaluate(`(() => {
            const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
            return /已插入引用/.test(root?.innerText ?? '') ? true : null
          })()`), 20_000)
        }
        const followUp = [
          '上一次没有完成保存（可能只调用了 prepare）。现在只调用一次 dailyscreen_outcome，action 必须是 save，不是 prepare：',
          `参数 {"action":"save","format":"markdown","title":"${title}","purpose":"核对 R1 监控命中后的走势与量能","start":"${OUTCOME_RANGE.start}","end":"${OUTCOME_RANGE.end}","body":"# ${hit.name} 监控复盘\\n\\nR1 命中后按已提交行情复核区间走势与量能。"}。`,
          '不要调用其他工具，不要传 contextRefs；完成后只报告 path 与 validation.valid。',
        ].join('\n')
        try {
          const more = await sendAndWait(ui, home, uiSession, followUp, `${label} 监控成果补存 ${retry + 1}`)
          pairs.push(...toolPairs(more))
          facts.toolCalls = pairs.map((pair) => ({ name: pair.name, arguments: pair.arguments, result: pair.result }))
          outcomeCall = saveEntry(pairs)
          facts.retryAttachment = reattached
        } catch (error) {
          retryErrors.push(messageOf(error))
          break
        }
      }
      facts.modelSaveAttempts = saveAttempts
      if (retryErrors.length > 0) facts.retryErrors = retryErrors
      assert(outcomeCall !== undefined, `${label}：真实模型通过 dailyscreen_outcome 保存成果`)
      if (outcomeCall === undefined) {
        const seen = pairs.map((pair) => `${pair.name}(${String(pair.arguments).slice(0, 160)})`).join('；')
        throw new Error(`${label}：模型没有成功保存成果（尝试 ${saveAttempts} 次；调用 ${seen || '无'}）`)
      }
      const returnedPath = String(outcomeCall?.result?.path)
      const savedPath = path.isAbsolute(returnedPath) ? returnedPath : path.resolve(workspaceDir, returnedPath)
      facts.outcome = {
        path: savedPath,
        returnedPath,
        range: OUTCOME_RANGE,
        validation: outcomeCall?.result?.validation?.valid,
        stamp: outcomeCall?.result?.stamp ?? outcomeCall?.result?.validation?.stamp ?? null,
      }
      assert(facts.outcome.validation === true, `${label}：成果写后校验通过`)
      assert(existsSync(facts.outcome.path), `${label}：成果文件实际存在（${facts.outcome.path}）`)
      const savedText = readFileSync(facts.outcome.path, 'utf8')
      assert(
        savedText.includes(hit.name) && savedText.includes(R1_DATE) && savedText.includes('形成缘由'),
        `${label}：成果文件含对象、实际区间与形成缘由`,
      )
      facts.outcome.fileName = path.basename(facts.outcome.path)
      await ui.screenshot('05-outcome-saved')

      // 模型 turn 结束后的监控回读可能把详情重置到最新评估日。
      const detailStillOpen = await ui.evaluate(`Boolean(document.querySelector('[data-dailyscreen-surface="session"] [aria-label="监控提示详情"]'))`)
      if (!detailStillOpen && !(await openR1Hit(ui, hit.code))) {
        throw new Error(`${label}：模型 turn 后无法重新打开 R1 命中详情`)
      }

      // 加星：目标组已在 API 里加入，这里点击详情里的「加星」。
      const starred = await poll(() => ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        const stars = [...(root?.querySelectorAll('[aria-label="监控提示详情"] summary') ?? [])]
          .find((element) => element.innerText.trim() === '观察组与组内星标')
        if (!stars?.offsetParent) return false
        stars.parentElement.open = true
        const button = [...(root?.querySelectorAll('button') ?? [])].find((el) => {
          const visible = el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
          return visible && !el.disabled && (el.innerText ?? '').trim() === '加星'
        })
        if (button === undefined) return false
        button.click()
        return true
      })()`), 30_000)
      assert(starred === true, `${label}：在提示详情对目标组点击加星`)
      const starRead = await poll(async () => {
        const observed = await api(`${API}/candidate?candidateId=${encodeURIComponent(hit.securityId)}`)
        const row = (observed.body?.groups ?? []).find((item) => item.groupId === facts.groupId)
        return row?.starred === true ? row : null
      }, 30_000)
      assert(starRead !== null, `${label}：加星后正式事实读回 starred=true`)
      facts.star = starRead === null ? null : { groupId: starRead.groupId, starred: starRead.starred, reason: starRead.reason ?? null }
      const back = await ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        const button = [...(root?.querySelectorAll('[aria-label="监控提示详情"] button') ?? [])]
          .find((el) => (el.innerText ?? '').trim() === '返回提示列表')
        if (button === undefined) return 'missing'
        button.click()
        return 'clicked'
      })()`)
      assert(back === 'clicked', `${label}：加星后返回提示列表`)
      const listVisible = await poll(() => ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        const list = root?.querySelector('[aria-label="提示列表"]')
        return list !== null && list !== undefined && list.getBoundingClientRect().height > 0 ? true : false
      })()`), 20_000)
      assert(listVisible === true, `${label}：返回后提示列表可见`)
      const reopened = await poll(() => ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        const rows = [...(root?.querySelectorAll('[aria-label="提示列表"] button') ?? [])]
        const row = rows.find((el) => (el.innerText ?? '').includes(${JSON.stringify(hit.code ?? '')}))
        if (row === undefined) return false
        row.click()
        return true
      })()`), 20_000)
      assert(reopened === true, `${label}：返回列表后可再次打开同一命中`)

      // 留存复盘：从提示预填范围，浏览后留存；再读取固定结果。
      const reviewOpen = await poll(() => ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        const section = root?.querySelector('[aria-label="监控提示详情"]')
        if (section === null || section === undefined) return false
        const button = [...section.querySelectorAll('button')].find((el) => ['准备复盘', '留存本次复盘'].includes((el.innerText ?? '').trim()))
        if (button === undefined) return false
        button.click()
        return true
      })()`), 20_000)
      assert(reviewOpen === true, `${label}：从提示打开复盘预填`)
      const reviewSection = await poll(() => ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        const section = root?.querySelector('[aria-label="周期复盘"]')
        return section !== null && section !== undefined && section.getBoundingClientRect().height > 0 ? true : false
      })()`), 20_000)
      assert(reviewSection === true, `${label}：周期复盘页可见`)
      const reviewRange = await ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        const section = root?.querySelector('[aria-label="周期复盘"]')
        const inputs = [...(section?.querySelectorAll('input[type="date"]') ?? [])]
        return inputs.map((el) => el.value)
      })()`)
      assert(Array.isArray(reviewRange) && reviewRange.length >= 2 && reviewRange[0] !== '' && reviewRange[1] !== '',
        `${label}：复盘预填日期范围（${JSON.stringify(reviewRange)}）`)
      // 把复盘范围扩到本轮导入所在的 9 月，让「同期业务统计」不是只看一个没有业务记录的评估日。
      const widened = await ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        const section = root?.querySelector('[aria-label="周期复盘"]')
        const inputs = [...(section?.querySelectorAll('input[type="date"]') ?? [])]
        if (inputs.length < 2) return null
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        const setValue = (el, value) => {
          setter.call(el, value)
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new Event('change', { bubbles: true }))
        }
        setValue(inputs[0], ${JSON.stringify(REVIEW_RANGE.start)})
        setValue(inputs[1], ${JSON.stringify(REVIEW_RANGE.end)})
        return [inputs[0].value, inputs[1].value]
      })()`)
      assert(
        Array.isArray(widened) && widened[0] === REVIEW_RANGE.start && widened[1] === REVIEW_RANGE.end,
        `${label}：复盘范围覆盖校准样本的原始入选日（${JSON.stringify(widened)}）`,
      )
      facts.reviewRange = { start: widened[0], end: widened[1] }
      const browsed = await poll(() => ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        const section = root?.querySelector('[aria-label="周期复盘"]')
        const button = [...(section?.querySelectorAll('button') ?? [])].find((el) => (el.innerText ?? '').trim() === '浏览匹配结果')
        if (button === undefined || button.disabled) return false
        button.click()
        return true
      })()`), 20_000)
      assert(browsed === true, `${label}：复盘可以浏览匹配结果`)
      const reviewReady = await poll(() => ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        const section = root?.querySelector('[aria-label="周期复盘"]')
        return section !== null && section !== undefined
          && section.innerText.includes('匹配结果') && /\\d+ (条|次命中)/.test(section.innerText)
          && !section.innerText.includes('正在读取') ? true : false
      })()`), 60_000)
      assert(reviewReady === true, `${label}：复盘匹配结果已读回`)
      const saveReviewClicked = await poll(() => ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        const section = root?.querySelector('[aria-label="周期复盘"]')
        const button = [...(section?.querySelectorAll('button') ?? [])].find((el) => (el.innerText ?? '').trim() === '留存本次复盘')
        if (button === undefined || button.disabled) return false
        button.click()
        return true
      })()`), 20_000)
      assert(saveReviewClicked === true, `${label}：留存本次复盘`)
      const reviewNotice = await poll(() => ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        const section = root?.querySelector('[aria-label="周期复盘"]')
        return section !== null && section !== undefined && /已留存|留存成功|已保存/.test(section.innerText) ? section.innerText : null
      })()`), 30_000)
      assert(typeof reviewNotice === 'string', `${label}：留存后显示成功提示`)

      // 找到本轮新留存的复盘（不是预置复盘），读取固定结果行；后续补数读回同一条。
      const savedReview = await findSavedReview(api, facts.reviewRange, existingReviewIds)
      assert(savedReview !== null, `${label}：本轮留存复盘可在列表中找到（${facts.reviewRange.start}—${facts.reviewRange.end}）`)
      if (savedReview === null) throw new Error(`${label}：找不到本轮留存的复盘，无法核对补数读回`)
      const savedReviewDetail = await api(`${API}/monitoring/review?reviewId=${encodeURIComponent(savedReview.reviewId)}`)
      const savedSignature = reviewSignature(savedReviewDetail.body)
      assert(savedSignature.length > 0, `${label}：本轮留存复盘带固定结果行（${savedSignature.length} 行）`)
      facts.savedReview = {
        reviewId: savedReview.reviewId,
        rows: savedSignature.length,
        signature: savedSignature,
        range: { start: savedReview.startDate, end: savedReview.endDate },
        createdAt: savedReview.createdAt ?? null,
      }
      assert(
        savedReview.startDate === facts.reviewRange.start && savedReview.endDate === facts.reviewRange.end,
        `${label}：留存复盘的日期范围与界面预填一致`,
      )

      // 同期业务统计：复盘范围带入统计，核对范围、汇总数字、图表与三个分类的实际值。
      const statsClicked = await poll(() => ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        const section = root?.querySelector('[aria-label="周期复盘"]')
        const button = [...(section?.querySelectorAll('button') ?? [])].find((el) => (el.innerText ?? '').trim() === '查看同期业务统计')
        if (button === undefined || button.disabled) return false
        button.click()
        return true
      })()`), 20_000)
      assert(statsClicked === true, `${label}：从复盘打开同期业务统计`)
      const statsRange = await poll(() => ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        const panel = root?.querySelector('[aria-label="业务统计"]')
        const inputs = [...(panel?.querySelectorAll('input[type="date"]') ?? [])]
        return panel !== null && panel !== undefined && inputs.length >= 2 ? inputs.map((el) => el.value) : null
      })()`), 20_000)
      assert(statsRange !== null, `${label}：业务统计显示日期范围`)
      facts.statsRange = { start: statsRange[0], end: statsRange[1] }
      assert(
        facts.statsRange.start === facts.reviewRange.start && facts.statsRange.end === facts.reviewRange.end,
        `${label}：业务统计与复盘使用同一日期范围（${JSON.stringify(facts.statsRange)} vs ${JSON.stringify(facts.reviewRange)}）`,
      )
      const statsReady = await poll(() => ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        const panel = root?.querySelector('[aria-label="业务统计"]')
        const volume = [...(panel?.querySelectorAll('summary') ?? [])].find((item) => item.innerText.trim() === '各期活动量')
        if (!volume?.offsetParent) return false
        volume.parentElement.open = true
        return panel.innerText.includes('发布批次') && [...panel.querySelectorAll('canvas')].filter((canvas) => canvas.offsetWidth > 0).length >= 2
          ? true : false
      })()`), 30_000)
      assert(statsReady === true, `${label}：业务统计读取汇总并渲染图表`)
      const statsBefore = await readBusinessStats(api, facts.statsRange)
      assert(statsBefore.status === 200, `${label}：业务统计接口按复盘范围返回 200（HTTP ${statsBefore.status}）`)
      const statsView = statsBefore.body ?? {}
      assert(
        statsView.range?.start === facts.statsRange.start && statsView.range?.end === facts.statsRange.end,
        `${label}：统计接口范围与复盘/界面一致（${JSON.stringify(statsView.range)}）`,
      )
      assert((statsView.periods ?? []).length > 0, `${label}：统计返回实际分桶（${(statsView.periods ?? []).length} 个）`)
      await assertStatsUi(ui, statsView, facts, label, assert)
      await ui.screenshot('05-monitoring-review-stats')

      // 真实补数/更正：更正固定样本中该证券在 R1 评估日的收盘价，经产品 single 更新落库；
      // 本轮留存的复盘必须仍读回原结果行，业务统计仍按业务记录与同一日期范围查询。
      const statsAfter = await verifyBackfill({
        api, hit, fixturePath: marketFixturePath, reviewId: savedReview.reviewId,
        signature: savedSignature, statsBefore: statsView, range: facts.statsRange, label, assert,
      })
      facts.reviewBackfill = statsAfter.backfill
      facts.statsAfterBackfill = statsAfter.stats
      // 界面刷新统计：补数后仍按同一范围读取业务记录，数字不变。
      const refreshedUi = await refreshStatsUi(ui)
      assert(refreshedUi === true, `${label}：补数后统计界面可刷新并重新读取`)
      const cardsAfter = await readStatsCards(ui)
      assert(
        JSON.stringify(cardsAfter) === JSON.stringify(facts.statsUi.import),
        `${label}：补数后导入统计划面数字不变（${JSON.stringify(cardsAfter)}）`,
      )
      facts.statsUiAfterBackfill = cardsAfter

      // 另一条会话用原生 @ 引用成果文件。
      const relativeOutcome = path.relative(workspaceDir, facts.outcome.path).split(path.sep).join('/')
      assert(!relativeOutcome.startsWith('..'), `${label}：成果落在本轮会话工作区内（${relativeOutcome}）`)
      const second = await ui.newSession(new Set([uiSession]))
      const secondBound = await waitForWorkspaceSession(home, workspaceDir, second.sessionId, 30_000)
      assert(secondBound, `${label}：另一会话 ${second.sessionId} 也登记在本轮隔离工作区`)
      if (!secondBound) throw new Error(`${label}：另一会话没有落到本轮隔离工作区，拒绝继续引用`)
      const inserted = await ui.insertFileReference(
        relativeOutcome,
        facts.outcome.fileName,
        `@${relativeOutcome}`,
      )
      assert(inserted.picked === 'picked', `${label}：另一会话从原生 @ 补全选中成果文件（${inserted.picked}）`)
      assert(inserted.chip !== null, `${label}：另一会话 composer 出现文件引用 chip`)
      await ui.sendText(`请读取刚引用的成果文件 ${facts.outcome.fileName}，只回答文件标题。`)
      const crossEnded = await waitForJournal(home, second.sessionId, (events) => {
        const ends = turnEnds(events)
        return ends.length > 0 ? ends[ends.length - 1] : null
      }, TIMEOUT_TURN)
      assert(crossEnded.hit !== null, `${label}：另一会话完成一次真实模型 turn`)
      facts.crossSession = {
        sessionId: second.sessionId,
        reference: `@${relativeOutcome}`,
        chip: inserted.chip,
        workspaceBound: secondBound,
        journalHasFile: readSessionJournal(home, second.sessionId)
          .some((event) => event.type === 'user/message' && JSON.stringify(event.data ?? {}).includes(facts.outcome.fileName)),
      }
      await ui.screenshot('05-cross-session-file')
    } finally {
      await ui.close()
    }
    // 6) 冷启动读回：停宿主 → 同一数据目录重启 → 读业务事实、复盘与文件。
    workerPid = (await api(STATUS)).body?.worker?.pid ?? null
    await stopHost({ session, label: `${label} 冷启动前收尾`, assert, workerPid })
    session = null
    const restarted = await launchAndLogin({ launchHost, label: `${label} 冷启动`, assert })
    session = restarted.session
    api = restarted.api
    const afterStatus = await api(STATUS)
    facts.restart = {
      version: afterStatus.body?.plugin?.version ?? null,
      schema: await poll(() => schemaVersion(dataDir) === SCHEMA_CANDIDATE ? SCHEMA_CANDIDATE : null, 30_000),
      workerPid: afterStatus.body?.worker?.pid ?? null,
    }
    assert(facts.restart.version === pluginVersion, `${label}：冷启动后仍是候选包`)
    assert(facts.restart.schema === SCHEMA_CANDIDATE, `${label}：冷启动后 schema 为 ${SCHEMA_CANDIDATE}`)
    const hitsAfter = await api(`${API}/monitoring/hits?date=${R1_DATE}&ruleKeys=R1&limit=50`)
    assert((hitsAfter.body?.hits ?? []).length > 0, `${label}：冷启动后 R1 提示仍可读`)
    const reviewsAfter = await api(`${API}/monitoring/reviews?limit=50`)
    assert((reviewsAfter.body?.items ?? []).length > 0, `${label}：冷启动后已留存复盘列表可读`)
    const newReview = (reviewsAfter.body?.items ?? []).find((item) => item.reviewId === facts.savedReview.reviewId)
    assert(newReview !== undefined, `${label}：冷启动后按 reviewId 找到本轮留存复盘`)
    const newReviewDetail = await api(`${API}/monitoring/review?reviewId=${encodeURIComponent(facts.savedReview.reviewId)}`)
    const coldSignature = reviewSignature(newReviewDetail.body)
    assert(
      JSON.stringify(coldSignature) === JSON.stringify(facts.savedReview.signature),
      `${label}：冷启动后本轮复盘仍读回同一组固定结果行（${coldSignature.length} 行）`,
    )
    const observed = await api(`${API}/candidate?candidateId=${encodeURIComponent(hit.securityId)}`)
    const starRow = (observed.body?.groups ?? []).find((item) => item.groupId === facts.groupId)
    assert(starRow?.starred === true, `${label}：冷启动后组内星标仍在`)
    assert(existsSync(facts.outcome.path), `${label}：冷启动后成果文件仍在（${facts.outcome.path}）`)
    const statsAfterRestart = await readBusinessStats(api, facts.statsRange)
    assert(
      statsAfterRestart.status === 200
        && JSON.stringify(comparableStats(statsAfterRestart.body)) === JSON.stringify(facts.statsAfterBackfill),
      `${label}：冷启动后业务统计仍按同一范围返回同一组记录口径`,
    )
    facts.restart.reviewId = facts.savedReview.reviewId
    facts.restart.stats = comparableStats(statsAfterRestart.body)
    workerPid = (await api(STATUS)).body?.worker?.pid ?? null
    facts.restart.workerPid = workerPid
    await stopHost({ session, label: `${label} 冷启动收尾`, assert, workerPid })
    session = null
  } finally {
    if (session !== null) {
      try { await stopHost({ session, label: `${label} 组合收尾`, assert, workerPid }) } catch (error) { assert(false, `${label}：收尾失败 ${messageOf(error)}`) }
    }
    try {
      if (workspaceRecord !== null) {
        try {
          const restored = restoreProfileWorkspace(workspaceRecord)
          facts.workspace.restored = restored
          assert(restored.restored === true, `${label}：隔离工作区已恢复（${restored.reason ?? 'ok'}）`)
        } catch (error) {
          facts.workspace.restored = { restored: false, reason: messageOf(error) }
          assert(false, `${label}：隔离工作区恢复异常（${messageOf(error)}）`)
        }
      }
    } finally {
      try {
        restoreModel?.()
      } catch (error) {
        assert(false, `${label}：模型配置恢复异常（${messageOf(error)}）`)
      }
    }
  }
  return facts
}

/** 复盘详情的固定结果行签名；只读身份与依据，不依赖列表顺序。 */
async function openR1Hit(ui, code) {
  const selectedDate = await poll(() => ui.evaluate(`(() => {
    const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
    const select = root?.querySelector('[aria-label="选择已评估交易日"]')
    if (select === null || select === undefined || select.disabled) return null
    if (![...select.options].some((option) => option.value === ${JSON.stringify(R1_DATE)})) return null
    select.value = ${JSON.stringify(R1_DATE)}
    select.dispatchEvent(new Event('change', { bubbles: true }))
    return select.value
  })()`), 30_000)
  if (selectedDate !== R1_DATE) return false
  await sleep(800)
  return poll(() => ui.evaluate(`(() => {
    const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
    const rows = [...(root?.querySelectorAll('[aria-label="提示列表"] button') ?? [])]
    const row = rows.find((el) => (el.innerText ?? '').includes(${JSON.stringify(code ?? '')}))
    if (row === undefined) return false
    row.click()
    return true
  })()`), 30_000)
}

function reviewSignature(body) {
  const results = Array.isArray(body?.results) ? body.results : []
  return results
    .map((row) => [
      (row?.evidence ?? []).map((entry) => entry.resultId).sort().join(','),
      row?.targetDate ?? '',
      row?.subjectKind ?? '',
      row?.subjectId ?? '',
      JSON.stringify(row?.evidence ?? []),
    ].join('|'))
    .sort()
}

/** 本轮新留存的复盘：按身份排除留存前已有的记录，避免把预置复盘当成刚保存的。 */
async function findSavedReview(api, range, existingIds, timeoutMs = 30_000) {
  return poll(async () => {
    const response = await api(`${API}/monitoring/reviews?limit=100`)
    const items = response.body?.items ?? []
    return items.find((item) => item.startDate === range.start
      && item.endDate === range.end
      && !existingIds.has(item.reviewId)) ?? null
  }, timeoutMs, 500)
}

async function readBusinessStats(api, range) {
  return api(`${API}/stats/business?start=${encodeURIComponent(range.start)}&end=${encodeURIComponent(range.end)}`)
}

/** 统计口径只比较三类视图；generatedAt 每次读取都会变，不参与「补数前后一致」核对。 */
function comparableStats(body) {
  return {
    range: body?.range ?? null,
    granularity: body?.granularity ?? null,
    groupId: body?.groupId ?? null,
    import: body?.import ?? null,
    classification: body?.classification ?? null,
    observation: body?.observation ?? null,
  }
}

/** 当前统计面板里可见的指标卡：标签取第一段 span，数字取 strong。
 *  MetricCard 在数字可点开时是 button，值为未知/不可点时是 div；两种都要读。 */
async function readStatsCards(ui) {
  return ui.evaluate(`(() => {
    const panel = document.querySelector('[aria-label="业务统计"]')
    if (panel === null) return null
    const visible = (el) => el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
    const cards = {}
    for (const el of panel.querySelectorAll('button, div')) {
      if (!visible(el)) continue
      const children = [...el.children]
      const label = children.find((child) => child.tagName === 'SPAN' && !child.querySelector('strong'))?.innerText?.trim() ?? ''
      const count = children.find((child) => child.tagName === 'STRONG')?.innerText?.trim()
      if (label !== '' && count !== undefined && cards[label] === undefined) cards[label] = count
    }
    return cards
  })()`)
}

async function clickStatsDomain(ui, text) {
  return poll(() => ui.evaluate(`(() => {
    const panel = document.querySelector('[aria-label="业务统计"]')
    if (panel === null) return null
    const button = [...panel.querySelectorAll('button')]
      .find((el) => (el.innerText ?? '').trim() === ${JSON.stringify(text)} && el.getBoundingClientRect().width > 0)
    if (button === undefined) return null
    button.click()
    return true
  })()`), 15_000)
}

function assertCards(cards, expected, scope, label, assert) {
  assert(cards !== null, `${label}：${scope}指标卡可读取`)
  for (const [name, value] of Object.entries(expected)) {
    const shown = cards?.[name]
    const wanted = value === null || value === undefined ? '未知' : String(value)
    assert(shown === wanted, `${label}：${scope}「${name}」界面数字 ${shown} 与接口 ${wanted} 一致`)
  }
}

/** 三个分类的界面数字都要对回同一份统计接口，不只是日期框与图表出现。 */
async function assertStatsUi(ui, statsView, facts, label, assert) {
  const breakdown = await ui.evaluate(`(() => {
    const panel = document.querySelector('[aria-label="业务统计"]')
    const section = [...(panel?.querySelectorAll('summary') ?? [])].find((item) => item.innerText.trim() === '入选构成与来源')
    if (!section?.offsetParent) return false
    section.parentElement.open = true
    return true
  })()`)
  assert(breakdown === true, `${label}：导入可展开入选构成与来源`)
  const importCards = await readStatsCards(ui)
  const importTotals = statsView.import?.totals ?? {}
  assertCards(importCards, {
    发布批次: importTotals.batches,
    去重证券: importTotals.securities,
    按日入选: importTotals.selections,
    首次入选: importTotals.firstSelections,
    跨日再次入选: importTotals.repeatSelections,
    区间内多次入选: importTotals.multiSelections,
    来源行: importTotals.sources,
    批次内重复行: importTotals.duplicateRows,
    同日多来源证券: importTotals.sameDayMultiSource,
  }, '导入', label, assert)

  const classificationClicked = await clickStatsDomain(ui, '归类')
  assert(classificationClicked === true, `${label}：统计可切到归类分类`)
  const classificationReady = await poll(() => ui.evaluate(`(() => {
    const panel = document.querySelector('[aria-label="归类统计"]')
    return panel !== null && panel.getBoundingClientRect().height > 0 ? true : null
  })()`), 15_000)
  assert(classificationReady === true, `${label}：归类统计区域可见`)
  const classificationCards = await readStatsCards(ui)
  const classificationTotals = statsView.classification?.totals ?? {}
  assertCards(classificationCards, {
    成功动作: classificationTotals.actions,
    涉及证券: classificationTotals.securities,
    首次入队: classificationTotals.enqueued,
  }, '归类', label, assert)

  const observationClicked = await clickStatsDomain(ui, '观察组')
  assert(observationClicked === true, `${label}：统计可切到观察组分类`)
  const observationReady = await poll(() => ui.evaluate(`(() => {
    const panel = document.querySelector('[aria-label="观察组统计"]')
    return panel !== null && panel.getBoundingClientRect().height > 0 ? true : null
  })()`), 15_000)
  assert(observationReady === true, `${label}：观察组统计区域可见`)
  const observationCards = await readStatsCards(ui)
  const observationTotals = statsView.observation?.totals ?? {}
  assertCards(observationCards, {
    加入: observationTotals.joins,
    移出: observationTotals.leaves,
    '期末观察证券（去重）': observationTotals.endSecurities,
  }, '观察组', label, assert)

  facts.statsUi = {
    import: importCards,
    classification: classificationCards,
    observation: observationCards,
  }
}

/** 补数后刷新统计：回到导入分类，点刷新并等到重新读完。 */
async function refreshStatsUi(ui) {
  const back = await clickStatsDomain(ui, '导入')
  if (back !== true) return false
  const clicked = await poll(() => ui.evaluate(`(() => {
    const panel = document.querySelector('[aria-label="业务统计"]')
    if (panel === null) return null
    const button = [...panel.querySelectorAll('button')]
      .find((el) => ['重新读取统计', '正在读取…'].includes((el.innerText ?? '').trim()) && el.getBoundingClientRect().width > 0)
    if (button === undefined) return null
    if ((button.innerText ?? '').trim() === '正在读取…') return true
    button.click()
    return true
  })()`), 15_000)
  if (clicked !== true) return false
  return poll(() => ui.evaluate(`(() => {
    const panel = document.querySelector('[aria-label="业务统计"]')
    if (panel === null) return null
    return panel.innerText.includes('发布批次') && !panel.innerText.includes('正在读取') ? true : null
  })()`), 30_000)
}

/**
 * 可核对的补数/更正：更正固定样本中该证券在 R1 评估日的收盘价，经产品 `market.refresh single`
 * 真正落库；用本轮 runId 等到终态，核对日线与序列版本实际变化，再读回本轮留存的复盘
 * 与同一日期的业务统计。复盘/统计都只认已保存记录，不因行情更正而改写。
 */
async function verifyBackfill({ api, hit, fixturePath, reviewId, signature, statsBefore, range, label, assert }) {
  if (typeof fixturePath !== 'string' || !existsSync(fixturePath)) {
    throw new Error(`${label}：缺少本轮可修改的行情固定样本，无法执行可核对补数（${String(fixturePath)}）`)
  }
  const seriesPath = `${API}/market/series?securityId=${encodeURIComponent(hit.securityId)}&period=day&start=2026-08-03&end=2026-11-25&limit=150`
  const beforeResponse = await api(seriesPath)
  const beforeSeries = beforeResponse.body ?? {}
  assert(beforeResponse.status === 200 && beforeSeries.available === true, `${label}：补数前可读取该证券已保存日线`)
  const beforeBars = beforeSeries.bars ?? []
  assert(beforeBars.length > 0, `${label}：补数前存在可比较的日线`)
  const originalR1 = hit.evidence.find((entry) => entry.ruleKey === 'R1')
  if (!originalR1?.resultId) throw new Error('缺少原 R1 结果 ID')
  const correction = applyFixtureCorrection(fixturePath, hit.securityId, R1_DATE)

  const refresh = await execute(api, 'market.refresh', { mode: 'single', securityId: hit.securityId })
  assert(refresh.status === 'committed', `${label}：单股补数请求已受理（${refresh.status}）`)
  const runId = refresh.result?.runId ?? refresh.result?.run?.runId
  assert(typeof runId === 'string', `${label}：补数回执带本轮 runId（${String(runId)}）`)
  if (typeof runId !== 'string') throw new Error(`${label}：补数回执没有 runId`)
  const finished = await poll(async () => {
    const response = await api(`${API}/market/update?runId=${encodeURIComponent(runId)}&itemLimit=200`)
    const run = response.body?.run
    return run !== undefined && run !== null && ['success', 'partial', 'failed', 'cancelled'].includes(run.status)
      ? response.body
      : null
  }, 180_000)
  assert(finished !== null, `${label}：本轮补数按 runId ${runId} 在 180s 内到达终态`)
  assert(finished?.run?.runId === runId, `${label}：读回的终态属于本轮 runId`)
  assert(['success', 'partial'].includes(finished?.run?.status), `${label}：本轮补数完成（实际 ${finished?.run?.status}）`)
  const item = (finished?.items ?? []).find((entry) => entry.securityId === hit.securityId)
  const turnoverStillMissing = finished?.run?.status === 'partial' && item?.status === 'failed'
    && /^缺少换手率：[^；]+$/.test(item.message ?? '')
  assert(item?.status === 'ok' || turnoverStillMissing, `${label}：日线更正的逐股结果（${item?.status ?? '缺失'}：${item?.message ?? ''}）`)

  const afterResponse = await api(seriesPath)
  const afterSeries = afterResponse.body ?? {}
  const afterBars = afterSeries.bars ?? []
  assert(afterResponse.status === 200 && afterSeries.available === true, `${label}：补数后仍可读取该证券日线`)
  assert(
    typeof beforeSeries.seriesVersion === 'number' && typeof afterSeries.seriesVersion === 'number'
      && afterSeries.seriesVersion > beforeSeries.seriesVersion,
    `${label}：补数后序列版本实际增加（${beforeSeries.seriesVersion} → ${afterSeries.seriesVersion}）`,
  )
  const beforeBar = beforeBars.find((bar) => bar.date === correction.barDate)
  const afterBar = afterBars.find((bar) => bar.date === correction.barDate)
  const barsExceptCorrectedClose = (bars) => bars.map((bar) => bar.date === correction.barDate
    ? { ...bar, close: null }
    : bar)
  const changed = Number(beforeBar?.close) === correction.beforeClose && Number(afterBar?.close) === correction.afterClose
  assert(changed, `${label}：R1 评估日 ${correction.barDate} 收盘由 ${beforeBar?.close} 更正为 ${afterBar?.close}`)
  assert(
    JSON.stringify(barsExceptCorrectedClose(beforeBars)) === JSON.stringify(barsExceptCorrectedClose(afterBars)),
    `${label}：其他日线字段及换手率均未变化`,
  )
  if (!changed) throw new Error(`${label}：更正未落库，无法验证留存复盘`)

  const run = await execute(api, 'monitoring.run', { targetDate: R1_DATE, ruleKeys: ['R1'] })
  const receipt = await poll(async () => {
    const response = await api(`${API}/receipt?requestId=${encodeURIComponent(run.requestId)}`)
    return response.status === 200 ? response.body : null
  }, 120_000)
  const current = await api(`${API}/monitoring/hits?date=${R1_DATE}&ruleKeys=R1&limit=50`)
  const currentR1 = current.body?.hits?.find((row) => row.securityId === hit.securityId)
    ?.evidence.find((entry) => entry.ruleKey === 'R1')
  const republished = receipt !== null && current.status === 200 && Boolean(currentR1?.resultId)
    && currentR1.resultId !== originalR1.resultId && currentR1.evaluationId !== originalR1.evaluationId
  assert(republished, `${label}：原评估日已发布不同 R1 结果（${originalR1.resultId} → ${currentR1?.resultId}）`)

  const reviewAfter = await api(`${API}/monitoring/review?reviewId=${encodeURIComponent(reviewId)}`)
  const reviewAfterSignature = reviewSignature(reviewAfter.body)
  assert(
    JSON.stringify(reviewAfterSignature) === JSON.stringify(signature),
    `${label}：补数后本轮留存复盘仍读回原 ${signature.length} 行结果`,
  )

  const statsAfter = await readBusinessStats(api, range)
  assert(statsAfter.status === 200, `${label}：补数后业务统计接口仍返回 200`)
  assert(
    JSON.stringify(comparableStats(statsAfter.body)) === JSON.stringify(comparableStats(statsBefore)),
    `${label}：补数后业务统计按同一日期范围仍返回同一组业务记录`,
  )

  return {
    backfill: {
      method: 'fixture-correction-through-market.refresh',
      runId,
      runStatus: finished?.run?.status ?? null,
      itemStatus: item?.status ?? null,
      itemMessage: item?.message ?? null,
      turnoverStillMissing,
      securityId: hit.securityId,
      barDate: correction.barDate,
      closeBefore: correction.beforeClose,
      closeAfter: correction.afterClose,
      seriesVersionBefore: beforeSeries.seriesVersion,
      seriesVersionAfter: afterSeries.seriesVersion,
      changed,
      originalResultId: originalR1.resultId,
      latestResultId: currentR1?.resultId ?? null,
      republished,
      reviewId,
      reviewRows: signature.length,
      reviewUnchanged: JSON.stringify(reviewAfterSignature) === JSON.stringify(signature),
      statsUnchanged: JSON.stringify(comparableStats(statsAfter.body)) === JSON.stringify(comparableStats(statsBefore)),
    },
    stats: comparableStats(statsAfter.body),
  }
}

/** 修改固定样本中 R1 评估日的收盘价。 */
function applyFixtureCorrection(fixturePath, securityId, barDate) {
  const data = JSON.parse(readFileSync(fixturePath, 'utf8'))
  const node = data?.series?.[securityId]
  if (node === undefined || !Array.isArray(node.bars) || node.bars.length === 0) {
    throw new Error(`固定样本里没有 ${securityId} 的日线，无法执行补数核对`)
  }
  const bar = node.bars.find((row) => row.date === barDate)
  if (!bar) throw new Error(`固定样本里没有 ${securityId} 在 ${barDate} 的日线`)
  const beforeClose = Number(bar.close)
  const afterClose = Number((beforeClose + (beforeClose + 0.05 <= Number(bar.high) ? 0.05 : -0.05)).toFixed(2))
  if (afterClose < Number(bar.low) || afterClose > Number(bar.high)) throw new Error('无法在日内价格范围内更正收盘价')
  bar.close = afterClose
  const temporary = `${fixturePath}.tmp-${process.pid}`
  writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  renameSync(temporary, fixturePath)
  return { securityId, barDate, beforeClose, afterClose }
}

/** 备份恢复的数据副本：目标必须是本轮新建目录，拒绝覆盖。 */
export function prepareRestoreData(sourceDataDir, devRoot, stamp) {
  const target = path.join(devRoot, `data-05-restore-${stamp}`)
  copyBaselineData(sourceDataDir, target, { allowedRoot: devRoot })
  return target
}

/** 用恢复副本冷启动，读回业务事实、本轮复盘、星标与统计；调用方负责临时切换 launchHost 的数据目录。 */
export async function verifyRestore({ launchHost, restoreDir, sourceDataDir, pluginVersion, label, assert, facts }) {
  const restored = await launchAndLogin({ launchHost, label: `${label} 备份恢复`, assert })
  let workerPid = null
  try {
    const status = await restored.api(STATUS)
    assert(status.body?.plugin?.version === pluginVersion, `${label}：恢复副本加载候选包 ${pluginVersion}`)
    assert(status.body?.isolation?.dataDir === restoreDir, `${label}：恢复宿主使用本轮恢复目录（${status.body?.isolation?.dataDir}）`)
    const schema = await poll(() => schemaVersion(restoreDir) === SCHEMA_CANDIDATE ? SCHEMA_CANDIDATE : null, 30_000)
    assert(schema === SCHEMA_CANDIDATE, `${label}：恢复副本 schema 为 ${SCHEMA_CANDIDATE}`)
    const candidates = await restored.api(`${API}/candidates?limit=1000`)
    assert((candidates.body?.total ?? 0) > 0, `${label}：恢复副本候选可读（${candidates.body?.total}）`)
    const hits = await restored.api(`${API}/monitoring/hits?date=${R1_DATE}&ruleKeys=R1&limit=50`)
    assert((hits.body?.hits ?? []).length > 0, `${label}：恢复副本 R1 提示可读`)
    const review = await restored.api(`${API}/monitoring/review?reviewId=${encodeURIComponent(facts.savedReview.reviewId)}`)
    assert(
      JSON.stringify(reviewSignature(review.body)) === JSON.stringify(facts.savedReview.signature),
      `${label}：恢复副本读回本轮复盘原结果行`,
    )
    const observed = await restored.api(`${API}/candidate?candidateId=${encodeURIComponent(facts.r1.hit.securityId)}`)
    const star = (observed.body?.groups ?? []).find((row) => row.groupId === facts.groupId)
    assert(star?.starred === true, `${label}：恢复副本星标仍在`)
    const stats = await readBusinessStats(restored.api, facts.statsRange)
    assert(
      stats.status === 200
        && JSON.stringify(comparableStats(stats.body)) === JSON.stringify(facts.statsAfterBackfill),
      `${label}：恢复副本业务统计仍按同一日期范围返回同一组记录`,
    )
    facts.restore = {
      method: 'stopped-consistent-copy-then-cold-start',
      sourceDataDir,
      restoreDir,
      schema,
      candidates: candidates.body?.total ?? 0,
      reviewId: facts.savedReview.reviewId,
      stats: comparableStats(stats.body),
      files: {
        artifacts: Object.keys(fileDigestTree(path.join(restoreDir, 'artifacts'))).length,
        snapshots: Object.keys(fileDigestTree(path.join(restoreDir, 'snapshots'))).length,
      },
    }
    workerPid = (await restored.api(STATUS)).body?.worker?.pid ?? null
  } finally {
    await stopHost({ session: restored.session, label: `${label} 备份恢复收尾`, assert, workerPid })
  }
  return facts.restore
}

export { verifyUpgrade, verifyCombinedPath }

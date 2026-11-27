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
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
import { isAlive, loginToHost, requestBytes, requestJson, stopSession, waitFor } from './isolation.mjs'

const API = '/dailyscreen/api'
const STATUS = `${API}/status`
const EXECUTE = `${API}/execute`
const SAMPLE_CSV = 'resources/samples/csv/wencai-api-20260910.csv'
const R1_DATE = '2026-09-24'
const REVIEW_RANGE = { start: '2026-09-01', end: R1_DATE }
const SCHEMA_BASELINE = 16
const SCHEMA_COMBINED = 20
const SCHEMA_CANDIDATE = 25
const TIMEOUT_TURN = 300_000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 复制一份已停机的数据目录（SQLite 用 VACUUM INTO 取一致副本，不含可再生的行情缓存）。 */
export function copyBaselineData(source, target) {
  if (!existsSync(source)) throw new Error(`基线数据目录不存在：${source}`)
  if (path.resolve(source) === path.resolve(target)) throw new Error('基线数据目录与目标目录相同')
  if (existsSync(target)) rmSync(target, { recursive: true, force: true })
  mkdirSync(target, { recursive: true })
  const db = path.join(source, 'dailyscreen.sqlite3')
  if (!existsSync(db)) throw new Error(`基线数据目录缺少数据库：${db}`)
  // 复制前确认源没有活动的 worker；有锁也只接受陈旧锁。
  const lock = path.join(source, 'worker.lock')
  if (existsSync(lock)) {
    const recorded = JSON.parse(readFileSync(lock, 'utf8'))
    if (typeof recorded.pid === 'number' && isAlive(recorded.pid)) {
      throw new Error(`基线数据目录仍有活动 worker（pid ${recorded.pid}），不能在运行时复制：${source}`)
    }
  }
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

/** 旧业务与旧资料的可核对摘要：业务接口计数 + 旧文件内容。 */
async function readHistoricalFacts(api, dataDir) {
  const candidates = await api(`${API}/candidates?limit=1000`)
  const first = candidates.body?.items?.[0] ?? null
  const batches = await api(`${API}/import/batches?limit=1`)
  const groups = await api(`${API}/observation/groups?limit=200`)
  const market = await api(`${API}/market/status?stockLimit=1000`)
  let detail = null
  let notes = 0
  if (typeof first?.securityId === 'string') {
    detail = await api(`${API}/candidate?candidateId=${encodeURIComponent(first.securityId)}`)
    const notePage = await api(`${API}/notes?securityId=${encodeURIComponent(first.securityId)}&limit=50`)
    notes = notePage.body?.total ?? notePage.body?.items?.length ?? 0
  }
  const artifacts = oldFileSummary(path.join(dataDir, 'artifacts'))
  const snapshots = oldFileSummary(path.join(dataDir, 'snapshots'))
  return {
    candidates: candidates.body?.total ?? 0,
    firstCandidate: typeof first?.securityId === 'string' ? first.securityId : null,
    firstCandidateState: detail?.body?.state ?? null,
    batches: batches.body?.total ?? 0,
    groups: groups.body?.total ?? 0,
    marketStocks: (market.body?.stocks ?? []).length,
    notes,
    artifacts,
    snapshots,
  }
}

function oldFileSummary(dir) {
  if (!existsSync(dir)) return { files: 0, bytes: 0, sample: null }
  let files = 0
  let bytes = 0
  let sample = null
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name)
      if (entry.isDirectory()) {
        walk(target)
        continue
      }
      if (!entry.isFile()) continue
      files += 1
      bytes += statSync(target).size
      if (sample === null) sample = readFileSync(target).subarray(0, 120).toString('utf8')
    }
  }
  walk(dir)
  return { files, bytes, sample }
}

function commandBody(requestId, name, input) {
  return { method: 'POST', body: JSON.stringify({ requestId, command: { name, input } }) }
}

/** 启动宿主、登录并等待插件路由；失败时给出宿主 stderr 尾部。 */
async function launchAndLogin({ launchHost, label, assert }) {
  const session = launchHost()
  let origin
  try {
    origin = await session.origin()
  } catch (error) {
    throw new Error(`${label}：宿主未启动：${messageOf(error)}\n${session.stderr?.slice(-2000) ?? ''}`)
  }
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

/** 首轮基线升级核对：旧包读旧数据 → 候选包读迁移后数据。 */
async function verifyUpgrade({ launchHost, installCandidate, dataDir, baselineVersion, pluginVersion, label, assert }) {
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
    assert(facts.baselineFacts.candidates > 0, `${label}：首轮候选事实可读`)
    assert(facts.baselineFacts.artifacts.files > 0 && facts.baselineFacts.artifacts.bytes > 0, `${label}：首轮旧成果文件有正文`)
    workerPid = (await baseline.api(STATUS)).body?.worker?.pid ?? null
  } finally {
    await stopHost({ session: baseline.session, label: `${label} 基线收尾`, assert, workerPid })
  }

  // 候选包：同一数据目录直接启动，确认 schema 迁移后旧业务与旧文件仍可读。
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
      `${label}：升级前后旧业务与旧资料读回一致（${JSON.stringify(facts.candidateFacts)}）`,
    )
    const artifacts = await candidate.api(`${API}/research/artifacts?limit=100`)
    assert(artifacts.status === 404, `${label}：升级后旧 Research 读入口已退役（HTTP ${artifacts.status}）`)
    // 旧文件仍在数据目录里，不能因为退役被删掉。
    assert(existsSync(path.join(dataDir, 'artifacts')), `${label}：旧 Research 文件仍留在数据目录`)
    facts.oldResearchFiles = facts.candidateFacts.artifacts.files + facts.candidateFacts.snapshots.files
    workerPid = (await candidate.api(STATUS)).body?.worker?.pid ?? null
  } finally {
    await stopHost({ session: candidate.session, label: `${label} 候选收尾`, assert, workerPid })
    // Python worker 在后台完成 schema 迁移；停宿主后读磁盘上的最终版本。
    facts.candidateSchema = schemaVersion(dataDir)
  }
  assert(facts.candidateSchema === SCHEMA_CANDIDATE, `${label}：旧数据迁移到 schema ${SCHEMA_CANDIDATE}（实际 ${facts.candidateSchema}）`)
  return facts
}

/** 组合路径：真实批次 + R1 + 原生引用 + 成果文件 + 星标 + 复盘 + 统计 + 冷启动。 */
async function verifyCombinedPath({ root, launchHost, devRoot, home, dataDir, pluginVersion, label, assert, modelConfig, evidenceDir }) {
  const facts = { toolCalls: [] }
  let session = null
  let workerPid = null
  const modelSeeded = modelConfig.seed()
  const workspaceDir = path.join(devRoot, 'release-session-workspace')
  mkdirSync(workspaceDir, { recursive: true })
  // DSH 的文件沙箱会在会话工作区上临时授予写权限；Program Files 下新建目录的
  // 继承 ACL 可能不足以让它改写 DACL。验收目录先给当前用户与沙箱组显式完全控制。
  if (process.platform === 'win32') {
    for (const grant of [`${process.env.USERNAME ?? ''}:(OI)(CI)F`, 'CodexSandboxUsers:(OI)(CI)F']) {
      spawnSync('icacls', [workspaceDir, '/grant', grant], { stdio: 'ignore' })
    }
  }
  const workspaceRecord = switchProfileWorkspace(home, workspaceDir)
  try {
    const host = await launchAndLogin({ launchHost, label: `${label} 组合路径`, assert })
    session = host.session
    let { api, origin, token, cookie } = host
    const status = await api(STATUS)
    assert(status.body?.plugin?.version === pluginVersion, `${label}：候选包版本 ${pluginVersion}`)
    assert(status.body?.isolation?.dataDir === dataDir, `${label}：插件数据目录是本轮独立目录`)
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
        status: source.status,
        declared: source.counts?.declared ?? source.declared ?? null,
        recognized: source.counts?.recognized ?? source.recognized ?? null,
      })),
    }
    assert(facts.import.batches >= 1, `${label}：导入产生实际批次（${JSON.stringify(facts.import)}）`)
    assert(importedSources.some((source) => source.status === 'published'), `${label}：真实样本批次已发布（${JSON.stringify(facts.import.sources)}）`)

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

    // 4) 补数（同一真实行情重新发布）前后，已留存复盘必须读回原结果 ID。
    const reviewsBefore = await api(`${API}/monitoring/reviews?limit=50`)
    const oldReview = (reviewsBefore.body?.items ?? []).find((item) => item.startDate === REVIEW_RANGE.start && item.endDate === REVIEW_RANGE.end)
      ?? (reviewsBefore.body?.items ?? [])[0]
    assert(oldReview !== undefined, `${label}：存在已留存复盘可用于补数读回`)
    const oldReviewDetail = await api(`${API}/monitoring/review?reviewId=${encodeURIComponent(oldReview.reviewId)}`)
    const oldSignature = reviewSignature(oldReviewDetail.body)
    assert(oldSignature.length > 0, `${label}：已留存复盘带固定结果行`)
    const marketStatus = async () => {
      const response = await api(`${API}/market/status?stockLimit=1000`)
      const stock = (response.body?.stocks ?? []).find((item) => item.securityId === hit.securityId)
      return {
        latestDate: stock?.latestDate ?? null,
        seriesVersion: stock?.seriesVersion ?? null,
        stockCount: (response.body?.stocks ?? []).length,
      }
    }
    const marketBefore = await marketStatus()
    const refresh = await execute(api, 'market.refresh', { mode: 'manual' })
    assert(refresh.status === 'committed', `${label}：补数请求已受理（${refresh.status}）`)
    const refreshed = await poll(async () => {
      const probe = await api(`${API}/market/status?stockLimit=1000`)
      const stocks = probe.body?.stocks ?? []
      return stocks.some((stock) => typeof stock.latestDate === 'string' && stock.latestDate >= R1_DATE) ? probe.body : null
    }, 120_000)
    assert(refreshed !== null, `${label}：补数后的行情仍覆盖评估日`)
    const marketAfter = await marketStatus()
    const oldReviewAfter = await api(`${API}/monitoring/review?reviewId=${encodeURIComponent(oldReview.reviewId)}`)
    const oldSignatureAfter = reviewSignature(oldReviewAfter.body)
    assert(
      JSON.stringify(oldSignatureAfter) === JSON.stringify(oldSignature),
      `${label}：补数后已留存复盘仍读回原结果行（${oldSignature.length} 行）`,
    )
    facts.reviewBackfill = {
      reviewId: oldReview.reviewId,
      rows: oldSignature.length,
      unchanged: true,
      marketBefore,
      marketAfter,
      // 固定样本已到 2026-11-25 时 refresh 是幂等的；changed=false 如实记录没有真实增量。
      changed: marketBefore.latestDate !== marketAfter.latestDate || marketBefore.seriesVersion !== marketAfter.seriesVersion,
    }

    // 5) 真实浏览器：监控提示 → 依据 → 原生引用 → 模型分析保存 → 加星 → 返回 → 留存复盘 → 业务统计。
    mkdirSync(evidenceDir, { recursive: true })
    const ui = new NativeUi({ devRoot, origin, token, label, evidenceDir, stamp: new Date().toISOString().replace(/[:.]/g, '-') })
    await ui.start()
    let uiSession = null
    try {
      const mainOpened = await ui.openMainWorkbench()
      assert(mainOpened === 'open', `${label}：独立主区工作台可打开（${mainOpened}）`)
      const created = await ui.clickByAria('新建分析会话')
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
          .find((el) => el.getBoundingClientRect().width > 0 && (el.innerText ?? '').trim() === '监控')
        if (button === undefined) return 'missing'
        button.click()
        return 'clicked'
      })()`)
      assert(monitorTab === 'clicked', `${label}：右栏监控页签可点击（${monitorTab}）`)
      const selectedDate = await poll(() => ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        const select = root?.querySelector('[aria-label="选择已评估交易日"]')
        if (select === null || select === undefined || select.disabled) return null
        if (![...select.options].some((option) => option.value === ${JSON.stringify(R1_DATE)})) return null
        select.value = ${JSON.stringify(R1_DATE)}
        select.dispatchEvent(new Event('change', { bubbles: true }))
        return select.value
      })()`), 30_000)
      assert(selectedDate === R1_DATE, `${label}：监控页选择 R1 评估日 ${R1_DATE}（${selectedDate}）`)
      await sleep(800)
      const hitOpened = await poll(() => ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        const rows = [...(root?.querySelectorAll('[aria-label="提示列表"] button') ?? [])]
        const row = rows.find((el) => (el.innerText ?? '').includes(${JSON.stringify(hit.code ?? '')}))
        if (row === undefined) return false
        row.click()
        return true
      })()`), 30_000)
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
        '请立即、依次执行下面三次领域工具调用，不要先分析或征求确认；三次调用必须使用同一组 start/end（2026-08-03 至 2026-11-25），不要改写：',
        `1. dailyscreen_read，参数 {"kind":"market","securityId":"${hit.securityId}","start":"2026-08-03","end":"2026-11-25"}。`,
        `2. dailyscreen_outcome，参数 {"action":"prepare","format":"markdown","title":"${title}","purpose":"核对 R1 监控命中后的走势与量能","start":"2026-08-03","end":"2026-11-25"}。`,
        `3. dailyscreen_outcome，参数 {"action":"save","format":"markdown","title":"${title}","purpose":"核对 R1 监控命中后的走势与量能","start":"2026-08-03","end":"2026-11-25","body":"# ${hit.name} 监控复盘\\n\\nR1 命中后按已提交行情复核区间走势与量能；缺失与覆盖以读取结果为准。"}。`,
        '4. 三次调用完成后用中文简短报告 path 与 validation.valid；不要创建文件以外的写入，不要加星或改业务状态。如果 dailyscreen_* 工具不可用，只回答“领域工具不可用”，不要做其他尝试。',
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
      if (outcomeCall === undefined) {
        // 模型有时先自行探索、漏掉保存；用同一会话追问一次，并采用它刚读取的实际区间。
        const marketRead = pairs.filter((pair) => pair.name === 'dailyscreen_read')
          .map((pair) => ({ args: parseJson(pair.arguments), result: parseJson(pair.result) }))
          .filter((entry) => entry.args?.kind === 'market' && entry.result?.actual?.start)
          .at(-1)
        const range = marketRead?.result?.actual ?? { start: '2026-08-03', end: '2026-11-25' }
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
          '不要解释，也不要调用其他工具。只调用一次 dailyscreen_outcome：',
          `参数 {"action":"save","format":"markdown","title":"${title}","purpose":"核对 R1 监控命中后的走势与量能","start":"${range.start}","end":"${range.end}","body":"# ${hit.name} 监控复盘\\n\\nR1 命中后按已提交行情复核区间走势与量能。"}。`,
          '使用本步输入已附上的页面对象引用；不要传 contextRefs，Core 会自动采用本步引用。调用后只报告 path 与 validation.valid。',
        ].join('\n')
        const more = await sendAndWait(ui, home, uiSession, followUp, `${label} 监控成果补存`)
        pairs.push(...toolPairs(more))
        outcomeCall = saveEntry(pairs)
        facts.modelSaveAttempts = 2
        facts.retryAttachment = reattached
      }
      assert(outcomeCall !== undefined, `${label}：真实模型通过 dailyscreen_outcome 保存成果`)
      if (outcomeCall === undefined) throw new Error(`${label}：模型没有成功保存成果`)
      const returnedPath = String(outcomeCall?.result?.path)
      const savedPath = path.isAbsolute(returnedPath) ? returnedPath : path.resolve(workspaceDir, returnedPath)
      facts.outcome = {
        path: savedPath,
        returnedPath,
        validation: outcomeCall?.result?.validation?.valid,
        stamp: outcomeCall?.result?.stamp ?? outcomeCall?.result?.validation?.stamp ?? null,
      }
      assert(facts.outcome.validation === true, `${label}：成果写后校验通过`)
      assert(existsSync(facts.outcome.path), `${label}：成果文件实际存在（${facts.outcome.path}）`)
      const savedText = readFileSync(facts.outcome.path, 'utf8')
      assert(
        savedText.includes(hit.name) && savedText.includes('2026-11-25') && savedText.includes('形成缘由'),
        `${label}：成果文件含对象、实际区间与形成缘由`,
      )
      facts.outcome.fileName = path.basename(facts.outcome.path)
      await ui.screenshot('05-outcome-saved')

      // 加星：目标组已在 API 里加入，这里点击详情里的「加星」。
      const starred = await poll(() => ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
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
        const button = [...section.querySelectorAll('button')].find((el) => (el.innerText ?? '').trim() === '留存本次复盘')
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
      facts.reviewRange = { start: reviewRange[0], end: reviewRange[1] }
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
          && section.innerText.includes('匹配结果') && /\\d+ 条/.test(section.innerText)
          && !section.innerText.includes('正在读取') ? true : false
      })()`), 60_000)
      assert(reviewReady === true, `${label}：复盘匹配结果已读回`)
      const savedReview = await poll(() => ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        const section = root?.querySelector('[aria-label="周期复盘"]')
        const button = [...(section?.querySelectorAll('button') ?? [])].find((el) => (el.innerText ?? '').trim() === '留存本次复盘')
        if (button === undefined || button.disabled) return false
        button.click()
        return true
      })()`), 20_000)
      assert(savedReview === true, `${label}：留存本次复盘`)
      const reviewNotice = await poll(() => ui.evaluate(`(() => {
        const root = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        const section = root?.querySelector('[aria-label="周期复盘"]')
        return section !== null && section !== undefined && /已留存|留存成功|已保存/.test(section.innerText) ? section.innerText : null
      })()`), 30_000)
      assert(typeof reviewNotice === 'string', `${label}：留存后显示成功提示`)

      // 同期业务统计：复盘范围带入统计，核对两处输入一致。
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
        return panel !== null && panel !== undefined && panel.innerText.includes('发布批次') && panel.querySelectorAll('canvas').length >= 2
          ? true : false
      })()`), 30_000)
      assert(statsReady === true, `${label}：业务统计读取汇总并渲染图表`)
      await ui.screenshot('05-monitoring-review-stats')

      // 另一条会话用原生 @ 引用成果文件。
      const relativeOutcome = path.relative(workspaceDir, facts.outcome.path).split(path.sep).join('/')
      assert(!relativeOutcome.startsWith('..'), `${label}：成果落在本轮会话工作区内（${relativeOutcome}）`)
      const second = await ui.newSession(new Set([uiSession]))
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
    const newReview = (reviewsAfter.body?.items ?? []).find((item) => item.startDate === facts.reviewRange.start && item.endDate === facts.reviewRange.end)
    assert(newReview !== undefined, `${label}：冷启动后找到本轮留存复盘`)
    const newReviewDetail = await api(`${API}/monitoring/review?reviewId=${encodeURIComponent(newReview.reviewId)}`)
    assert(reviewSignature(newReviewDetail.body).length > 0, `${label}：冷启动后留存复盘仍固定结果行`)
    const observed = await api(`${API}/candidate?candidateId=${encodeURIComponent(hit.securityId)}`)
    const starRow = (observed.body?.groups ?? []).find((item) => item.groupId === facts.groupId)
    assert(starRow?.starred === true, `${label}：冷启动后组内星标仍在`)
    assert(existsSync(facts.outcome.path), `${label}：冷启动后成果文件仍在（${facts.outcome.path}）`)
    workerPid = facts.restart.workerPid
  } finally {
    if (session !== null) {
      try { await stopHost({ session, label: `${label} 组合收尾`, assert, workerPid }) } catch (error) { assert(false, `${label}：收尾失败 ${messageOf(error)}`) }
    }
    restoreProfileWorkspace(workspaceRecord)
    modelSeeded()
  }
  return facts
}

/** 复盘详情的固定结果行签名；只读身份与依据，不依赖列表顺序。 */
function reviewSignature(body) {
  const results = Array.isArray(body?.results) ? body.results : []
  return results
    .map((row) => [
      row?.targetDate ?? '',
      row?.subjectKind ?? '',
      row?.subjectId ?? '',
      JSON.stringify(row?.evidence ?? []),
    ].join('|'))
    .sort()
}

function parseJson(text) {
  if (typeof text !== 'string') return null
  try { return JSON.parse(text) } catch { return null }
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
    const text = (data.message?.content ?? []).map((block) => (typeof block?.text === 'string' ? block.text : '')).join('')
    const entry = calls.get(callId)
    if (entry !== undefined) entry.result = text
  }
  return [...calls.values()]
}

async function sendAndWait(ui, home, sessionId, text, label) {
  const before = readSessionJournal(home, sessionId).filter((event) => event.type === 'turn/end').length
  await ui.sendText(text)
  const { hit, events } = await waitForJournal(home, sessionId, (all) => {
    const ends = turnEnds(all)
    return ends.length > before ? ends[ends.length - 1] : null
  }, TIMEOUT_TURN)
  if (hit === null) throw new Error(`${label}：真实模型 turn 未在 ${TIMEOUT_TURN / 1000}s 内结束`)
  return events
}

/** 临时把隔离 profile 的默认工作区指向隔离目录；收尾按记录恢复。 */
function switchProfileWorkspace(home, workspaceDir) {
  const file = path.join(home, 'storages', 'workspace.json')
  if (!existsSync(file)) return null
  const data = JSON.parse(readFileSync(file, 'utf8'))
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
  workspace.title = 'release-session-workspace'
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  return record
}

function restoreProfileWorkspace(record) {
  if (record === null) return false
  const data = JSON.parse(readFileSync(record.file, 'utf8'))
  const workspace = data?.tables?.workspaces?.[record.id]
  if (workspace === undefined) return false
  workspace.path = record.path
  workspace.title = record.title
  writeFileSync(record.file, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  return true
}

export { verifyUpgrade, verifyCombinedPath }

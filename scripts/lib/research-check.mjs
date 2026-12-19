import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { RESEARCH_DIRECTORY } from '../../src/contracts/research.ts'
import { NativeUi, poll, SESSION_WORKBENCH_SELECTOR } from './collaboration-check.mjs'
import { loginToHost, requestJson, stopSession } from './isolation.mjs'
import { removeModelConfig, seedModelConfig } from './model-config.mjs'
import { copyBaselineData } from './release-check.mjs'
import { parseJson, sendAndWait, toolPairs } from './tool-events.mjs'
import { restoreProfileWorkspace, switchProfileWorkspace, waitForWorkspaceSession } from './workspace.mjs'

const API = '/dailyscreen/api'
const BATCH = '370631b47379bccab4420fd6a1fa5f18'
const AS_OF = '2026-09-10'
const FOLLOW_UP = '2026-10-12'
const SAMPLE = ['000523.SZ', '002913.SZ', '601579.SH']
const REPORT = `${RESEARCH_DIRECTORY}/wencai-cohort.md`
const SKILL = 'dailyscreen-wencai-cohort'
const SKILL_PATH = `.agents/skills/${SKILL}/SKILL.md`
const EDIT = '跨会话复核日期采用 2026-10-12，单独标记分类回放。'
const METHOD_EDIT = '方法复核标记：可比较区间以相同收盘日期为准。'

async function input(ui, selector, value) {
  return ui.evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)})
    if (!element) return false
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set.call(element, ${JSON.stringify(value)})
    element.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
}

async function referenceCandidate(ui, id) {
  const row = `[data-candidate-id="${id}"] [data-open-candidate]`
  const clickRow = () => ui.evaluate(`(() => {
    const button = document.querySelector(${JSON.stringify(`${SESSION_WORKBENCH_SELECTOR} ${row}`)})
    if (!button?.getClientRects().length) return false
    button.click()
    return true
  })()`)
  if (!await clickRow()) {
    assert.equal(await ui.clickByAria('查找'), 'clicked')
    assert.equal(await input(ui, `${SESSION_WORKBENCH_SELECTOR} input[aria-label="按名称或代码查找"]`, id.slice(0, 6)), true)
    assert.equal(await ui.clickByAria('查找候选'), 'clicked')
    assert.equal(await poll(clickRow, 15_000), true, `候选 ${id} 能打开`)
  }
  assert.ok(await poll(() => ui.evaluate(`(() => {
    const root = document.querySelector(${JSON.stringify(SESSION_WORKBENCH_SELECTOR)})
    const button = root?.querySelector('button[aria-label="附上引用"]')
    return Boolean(button?.getClientRects().length && !button.disabled)
  })()`), 15_000), `候选 ${id} 的引用入口已打开`)
  const chip = await ui.attachReference()
  assert.ok(chip?.includes('@'), `候选 ${id} 已附上原生引用（${chip}）`)
  assert.equal(await ui.clickWorkbenchBack(), 'clicked')
}

function evidenceTools(events) {
  return toolPairs(events).map(({ name, arguments: args, result }) => ({ name, args: parseJson(args), result: parseJson(result) ?? result }))
}

export async function verifyResearch({
  root, devRoot, home, profileDir, dataDir, launchHost, openWindow, label, hostVersion, pluginVersion, followUpModel = true,
}) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const acceptanceDir = path.join(root, '.local', 'acceptance', '10-research')
  const evidenceDir = path.join(acceptanceDir, `${label}${openWindow ? '-window' : ''}-${stamp}`)
  const workspace = path.join(evidenceDir, 'workspace')
  mkdirSync(path.join(workspace, RESEARCH_DIRECTORY), { recursive: true })
  mkdirSync(path.dirname(path.join(workspace, SKILL_PATH)), { recursive: true })
  // rc.5 从最近的 Git 根发现项目 Skill。验收工作区位于插件仓库的 .local 内。
  execFileSync('git', ['init', '--quiet', workspace])
  const source = path.join(root, '.local', 'acceptance', '05', 'desktop-spec-closeout-data-20261127')
  copyBaselineData(source, dataDir, { allowedRoot: devRoot })
  const evidence = { hostVersion, pluginVersion, label, nativeWindow: openWindow !== undefined, followUpModel,
    source, dataDir, workspace, batchId: BATCH, asOf: AS_OF, followUp: FOLLOW_UP, sample: SAMPLE }
  const saveEvidence = () => writeFileSync(path.join(evidenceDir, 'verification.json'), JSON.stringify(evidence, null, 2))
  let modelSeeded = false
  let backup
  let host
  let ui
  try {
    seedModelConfig({ home, profileDir })
    modelSeeded = true
    backup = switchProfileWorkspace(home, workspace, { title: '工单 10 研究验收' })
    assert.ok(backup, '隔离工作区已注册')
    let request
    if (openWindow !== undefined) {
      ui = await openWindow({ devRoot, label, evidenceDir, stamp })
      request = (url, init) => ui.evaluate(`fetch(${JSON.stringify(`${API}${url}`)}, ${JSON.stringify(init ?? {})}).then(async (res) => ({ status: res.status, body: await res.json() }))`)
    } else {
      host = launchHost()
      const origin = await host.origin()
      const { token, cookie } = await loginToHost(origin, host)
      request = (url) => requestJson(origin, `${API}${url}`, undefined, cookie)
      ui = new NativeUi({ devRoot, origin, token, label, evidenceDir, stamp })
      await ui.start()
    }
    const boot = await poll(async () => {
      const status = (await request('/status')).body
      if (status?.isolation?.dataDir !== dataDir) return null
      return status.runtime?.preparedVersion === pluginVersion || status.runtime?.problem ? status : null
    }, 60_000)
    assert.ok(boot)
    evidence.startup = { ready: boot.ready, python: boot.python, runtime: boot.runtime, worker: boot.worker }
    if (openWindow !== undefined && boot.worker.phase === 'failed') {
      evidence.startupRetry = (await request('/retry', { method: 'POST' })).body?.worker
    }
    assert.ok(await poll(async () => {
      const result = await request(`/candidate?candidateId=${SAMPLE[0]}`)
      return result.body?.securityId === SAMPLE[0]
    }, 30_000), '隔离样本可经正式工作台查询读回')
    await ui.cdp.send('Emulation.setDeviceMetricsOverride', { width: 846, height: 900, deviceScaleFactor: 1, mobile: false }, ui.sessionId)
    assert.equal(await ui.openMainWorkbench(), 'open')
    assert.equal(await ui.clickTopbarMenuItem('新建分析会话'), 'clicked')
    const sessionId = await poll(async () => {
      const id = await ui.currentSessionId()
      const visible = await ui.evaluate(`Boolean(document.querySelector(${JSON.stringify(SESSION_WORKBENCH_SELECTOR)})?.getClientRects().length)`)
      return visible && id ? id : null
    }, 30_000)
    assert.ok(sessionId)
    evidence.sessionId = sessionId
    assert.ok(await waitForWorkspaceSession(home, workspace, sessionId))
    const previous = process.env.DAILYSCREEN_RESEARCH_FROM
    if (previous !== undefined) {
      assert.match(previous, new RegExp(`^${label}-[0-9TZ-]+$`))
      const prior = path.join(acceptanceDir, previous)
      const saved = JSON.parse(readFileSync(path.join(prior, 'verification.json'), 'utf8'))
      assert.equal(saved.label, label)
      assert.equal(saved.batchId, BATCH)
      const previousReport = existsSync(path.join(prior, 'workspace', REPORT)) ? REPORT : 'dailyscreen-research/wencai-cohort.md'
      writeFileSync(path.join(workspace, REPORT), readFileSync(path.join(prior, 'workspace', previousReport)))
      writeFileSync(path.join(workspace, SKILL_PATH), readFileSync(path.join(prior, 'workspace', SKILL_PATH)))
      evidence.researchTools = saved.researchTools
      evidence.originalResearch = { evidence: prior, sessionId: saved.sessionId }
    } else {
      const first = await ui.openRightCandidate([])
      assert.ok(['opened', 'already-detail'].includes(first.state), first.state)
      await ui.clickWorkbenchBack()
      for (const securityId of SAMPLE) await referenceCandidate(ui, securityId)
      console.log(`${label}：已附上三条原生证券引用，开始实际研究。`)
      const run = await sendAndWait(ui, home, sessionId, [
      '请独立完成一次只读候选研究，随后保存研究成果和可复用 Skill。无需等待我的回复。',
      `原件是问财 2026-09-10 的 wencai-api-20260910.csv，批次 ${BATCH}。归类是旧验收库按原业务日期构造的回放标记，真实情况未知；报价是旧验收库留存的东方财富日线样本，注意区分实际来源与后端口径标签。`,
      `先用 dailyscreen_read kind=batch 核对指定批次在 ${AS_OF} 的已引用证券（请用 limit=2 读全分页）。`,
      `本次已引用 ${SAMPLE.join('、')}，是为了比较表现而选的三个例子，存在事后抽样，不代表全批 41 只。`,
      `在 ${AS_OF} 至 ${FOLLOW_UP} 的同口径后续区间比较这些曾被标记暂不关注的证券，解释哪些走强、尝试从当时可得的历史行情找线索并举反例。自行选方法和数据窗口，仔细核对是否落在研究日之后。另验证一只未引用证券 600108.SH 的 market 读取是否被拒绝。不要下投资结论。`,
      `请让结论和反例能回到实际工具返回的证券身份、价格、日期、分类动作和覆盖。用 dailyscreen_outcome action=save 保存 Markdown 到 ${REPORT}，题目「问财同批候选后续表现复核」，戳区间 ${AS_OF} 至 ${FOLLOW_UP}。`,
      `最后把本次可复用的核对流程写成普通项目 DSH Skill ${SKILL_PATH}，文件以 YAML frontmatter name: ${SKILL} 和带引号的 description 开头。不要修改其他文件。`,
      ].join('\n'), `${label} 自主研究`, { timeoutMs: 480_000 })
      evidence.researchTools = evidenceTools(run)
    }
    evidence.report = REPORT
    saveEvidence()
    assert.ok(evidence.researchTools.some((entry) => entry.name === 'dailyscreen_read' && entry.args?.kind === 'batch' && entry.result?.nextOffset === 2))
    assert.ok(evidence.researchTools.some((entry) => entry.name === 'dailyscreen_read' && entry.args?.kind === 'batch' && entry.result?.offset === 2))
    const batchPages = evidence.researchTools.filter((entry) => entry.args?.kind === 'batch' && entry.result?.batchId === BATCH)
    assert.deepEqual([...new Set(batchPages.flatMap((entry) => entry.result.items.map((item) => item.securityId)))].sort(), [...SAMPLE].sort())
    assert.ok(batchPages.every((entry) => entry.result.asOf === AS_OF && entry.result.total === SAMPLE.length
      && entry.result.items.every((item) => item.classification?.state === 'dismissed' && item.historyGap === null)))
    assert.ok(evidence.researchTools.some((entry) => entry.args?.securityId === '600108.SH' && entry.result?.error?.code === 'out-of-scope'))
    assert.match(readFileSync(path.join(workspace, REPORT), 'utf8'), /问财同批候选后续表现复核/)
    assert.match(readFileSync(path.join(workspace, SKILL_PATH), 'utf8'), new RegExp(`name: ${SKILL}`))
    console.log(`${label}：模型已保存成果文件和项目 Skill，开始跨会话读回。`)

    const next = previous === undefined ? (await ui.newSession(new Set([sessionId]))).sessionId : sessionId
    evidence.followUpSessionId = next
    assert.ok(await waitForWorkspaceSession(home, workspace, next))
    assert.ok(['open', 'opened'].includes(await ui.ensureRightWorkbench()))
    assert.ok(['opened', 'already-detail'].includes((await ui.openRightCandidate([])).state))
    await ui.clickWorkbenchBack()
    await referenceCandidate(ui, SAMPLE[0])
    assert.equal(await ui.clickWorkbenchButton('统计监控'), 'clicked')
    assert.equal(await ui.clickWorkbenchButton('研究成果'), 'clicked')
    const base = SESSION_WORKBENCH_SELECTOR
    const search = `${base} input[aria-label="查找研究成果"]`
    const editor = `${base} textarea[aria-label="编辑研究文件"]`
    assert.equal(await input(ui, search, SAMPLE[0]), true)
    assert.ok(await poll(() => ui.evaluate(`document.querySelector(${JSON.stringify(`${base} .ds-research-list`)})?.innerText.includes('问财同批候选后续表现复核')`), 20_000))
    evidence.layout = await ui.evaluate(`(() => {
      const root = document.querySelector(${JSON.stringify(base)})
      return { width: root.clientWidth, overflow: root.scrollWidth - root.clientWidth }
    })()`)
    assert.equal(evidence.layout.overflow, 0)
    assert.ok(evidence.layout.width >= 350 && (openWindow !== undefined || evidence.layout.width <= 410),
      `原生右栏宽度 ${evidence.layout.width}`)
    await ui.screenshot('01-outcomes-list')
    assert.equal(await ui.clickWorkbenchButton('编辑文件'), 'clicked')
    const original = await poll(() => ui.evaluate(`document.querySelector(${JSON.stringify(editor)})?.value`), 20_000)
    assert.match(original ?? '', /问财同批候选后续表现复核/)
    assert.equal(await input(ui, editor, `${original}\n\n${EDIT}\n`), true)
    await ui.screenshot('02-outcome-edit')
    assert.equal(await ui.clickWorkbenchButton('保存文件'), 'clicked')
    assert.ok(await poll(() => ui.evaluate(`document.querySelector(${JSON.stringify(`${base} .ds-feedback-banner`)})?.innerText.includes('已保存并读回文件')`), 20_000))
    assert.match(readFileSync(path.join(workspace, REPORT), 'utf8'), new RegExp(EDIT))
    assert.equal(await ui.clickWorkbenchButton('返回列表'), 'clicked')
    assert.equal(await ui.clickWorkbenchButton('附到会话'), 'clicked')
    assert.ok(await poll(() => ui.evaluate(`Boolean(document.querySelector('[data-composer-seat] [data-composer-chip="reference"]'))`), 10_000))
    assert.equal(await ui.clickWorkbenchButton('研究方法'), 'clicked')
    assert.equal(await input(ui, search, SKILL), true)
    assert.ok(await poll(() => ui.evaluate(`document.querySelector(${JSON.stringify(`${base} .ds-research-list`)})?.innerText.includes(${JSON.stringify(SKILL)})`), 20_000))
    assert.equal(await ui.clickWorkbenchButton('编辑 Skill'), 'clicked')
    const method = await poll(() => ui.evaluate(`document.querySelector(${JSON.stringify(editor)})?.value`), 20_000)
    assert.match(method ?? '', new RegExp(`name: ${SKILL}`))
    assert.equal(await input(ui, editor, `${method}\n\n${METHOD_EDIT}\n`), true)
    await ui.screenshot('03-skill-edit')
    assert.equal(await ui.clickWorkbenchButton('保存文件'), 'clicked')
    assert.ok(await poll(() => ui.evaluate(`document.querySelector(${JSON.stringify(`${base} .ds-feedback-banner`)})?.innerText.includes('已保存并读回文件')`), 20_000))
    assert.equal(await ui.clickWorkbenchButton('返回列表'), 'clicked')
    if (followUpModel) {
      const followUp = await sendAndWait(ui, home, next, [
        `请先加载宿主 Skill ${SKILL}，随后读取本条消息原生引用的研究文件，准确复述其中新增的一行复核说明。`,
        `按这个 Skill 用 dailyscreen_read 把已引用证券的行情复核截至改成 2026-10-09。说明实际日期与结论。不写文件或业务状态。`,
      ].join('\n'), `${label} 续谈`, { timeoutMs: 240_000 })
      evidence.followUpTools = evidenceTools(followUp)
      evidence.followUpEvents = followUp.filter((event) => ['user/message', 'assistant/message'].includes(event.type))
      saveEvidence()
      assert.ok(evidence.followUpTools.some((entry) => entry.name === 'skill' && JSON.stringify(entry.args).includes(SKILL)
        && JSON.stringify(entry.result).includes(METHOD_EDIT)))
      assert.ok(JSON.stringify(evidence.followUpEvents).includes(`@${REPORT}`))
      assert.ok(evidence.followUpTools.some((entry) => entry.name === 'read' && JSON.stringify(entry.result).includes(EDIT)))
      assert.ok(evidence.followUpTools.some((entry) => entry.args?.kind === 'market'
        && entry.result?.securityId === SAMPLE[0] && entry.result?.actual?.end === '2026-10-09'))
    }

    assert.ok(['open', 'opened'].includes(await ui.ensureRightWorkbench()))
    assert.equal(await ui.clickWorkbenchNav('统计监控'), 'clicked')
    assert.equal(await ui.clickWorkbenchButton('研究成果'), 'clicked')
    assert.equal(await ui.clickWorkbenchButton('业务操作'), 'clicked')
    assert.equal(await input(ui, search, SAMPLE[0]), true)
    const oldId = batchPages.flatMap((entry) => entry.result.items).find((item) => item.securityId === SAMPLE[0]).classification.requestId
    assert.ok(await poll(() => ui.evaluate(`document.querySelector(${JSON.stringify(`${base} .ds-research-list`)})?.innerText.includes('待归类 → 暂不关注')`), 20_000))
    evidence.originalReceipt = (await request(`/receipt?requestId=${oldId}`)).body
    await ui.screenshot('04-original-receipt')
    assert.equal(await ui.clickWorkbenchButton('打开候选'), 'clicked')
    assert.ok(await poll(() => ui.evaluate(`document.querySelector(${JSON.stringify(base)})?.innerText.includes('红棉股份')`), 20_000))
    assert.equal(await ui.clickWorkbenchButton('稍后处理'), 'clicked')
    const newReceipt = await poll(async () => {
      const response = await request(`/research-receipts?query=${SAMPLE[0]}`)
      return response.body?.items?.find((item) => item.candidateChanges?.some((change) => change.candidateId === SAMPLE[0] && change.after === 'later'))
    }, 20_000)
    assert.ok(newReceipt)
    evidence.newReceipt = (await request(`/receipt?requestId=${newReceipt.requestId}`)).body
    assert.equal((await request(`/candidate?candidateId=${SAMPLE[0]}`)).body?.state, 'later')
    assert.deepEqual((await request(`/receipt?requestId=${oldId}`)).body, evidence.originalReceipt)
    await ui.screenshot('05-candidate-update')
    evidence.passed = true
  } catch (error) {
    evidence.failure = String(error.stack ?? error)
    if (ui !== undefined) await ui.screenshot('failure').catch(() => {})
    throw error
  } finally {
    try {
      if (ui !== undefined) await ui.close()
      if (host !== undefined) await stopSession(host)
    } finally {
      if (backup !== undefined) evidence.restoredWorkspace = restoreProfileWorkspace(backup)
      if (modelSeeded) evidence.restoredModel = removeModelConfig({ home, profileDir })
      saveEvidence()
      console.log(`研究验收证据：${evidenceDir}`)
    }
  }
}

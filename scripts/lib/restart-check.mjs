/**
 * 工单 01 剩余三项验证（可复跑）：`node scripts/isolated-host.mjs verify:restart`
 *
 * A) 队列编辑与取消换引用：首轮真实模型 turn 运行中发送第二条带 `dsref_` 引用的消息，
 *    进入原生排队；「编辑排队消息」追加正文并「保存排队消息」；首轮结束后第二条被领取，
 *    正文仍含同一 ref，绑定行的 native_message_id 就是该消息。再排队第三条带另一只证券
 *    引用（ref2）的消息并「删除排队消息」，确认队列消失、该消息没有被领取；随后附上
 *    另一条不同引用（ref1，第一只证券）重新发送，新消息正文断言 ref1、绑定 ref1，
 *    且对象与被取消消息的 ref2 不同。
 * B) 宿主重启后的草稿与引用恢复：同一 profile、同一 origin 端口重启宿主，页面刷新后同一
 *    会话的 composer 仍有引用 chip；发送后 Host 按原生消息绑定重启前的同一 refId，
 *    `GET /collaboration/context` 按 nativeMessageId 读回同一对象与条件。
 * C) 冷启动恢复：重启前对有链接的会话 POST hold（原生占位生效）并排入一条普通消息；
 *    重启后 overview 仍显示已挂起、待裁决冲突仍在；工作台「运行与诊断 → 协作诊断」可找回；
 *    POST resume 后原生占位释放并被领取；冲突 choose('human') + commit 走 Core 真实收尾。
 *
 * 真实模型不可用时 A 记为阻塞并继续 B/C；证据 JSON 的 blocked/uncovered/notes 如实写明。
 * 真实在途 Agent 写入触发冲突无法稳定制造时，用 `node:sqlite` 直插一条 pending 冲突行，
 * 证据里明确标注 synthetic 与构造方式（不得伪称真实业务冲突）。
 *
 * 只操作本轮启动的隔离宿主、隔离数据目录与 headless 浏览器；不读写日用 `~/.dsh`
 * （真实模型配置只由 `lib/model-config.mjs` 临时复制一份到隔离 Home）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { hasExited, isAlive, loginToHost, requestBytes, requestJson, stopSession, waitFor, hostPageUrl } from './isolation.mjs'
import {
  COLLAB_DIALOG_SELECTOR,
  COMPOSER_SELECTOR,
  NativeUi,
  freePort,
  inboxInsertions,
  journalTrace,
  poll,
  readCollabDb,
  readSessionJournal,
  referenceSecurities,
  textOfMessage,
  turnEnds,
  turnStarts,
  userMessages,
  waitForJournal,
} from './collaboration-check.mjs'
import { SAMPLE_POOL, SAMPLE_WATCHLIST, resetClassificationFilters } from './import-check.mjs'

const STATUS = '/dailyscreen/api/status'
const API = '/dailyscreen/api'
const OVERVIEW = `${API}/collaboration/overview`
const DELIVER = `${API}/collaboration/deliver`
const HOLD = `${API}/collaboration/hold`
const RESUME = `${API}/collaboration/resume`
const CONFLICT = `${API}/collaboration/conflict`
const CONTEXT = `${API}/collaboration/context`

const QUEUE_DOCK_SELECTOR = '[data-queue-dock]'
const NEW_SESSION_SELECTOR = 'button[aria-label="新建会话"]'
const QUEUE_EDIT = '编辑排队消息'
const QUEUE_SAVE = '保存排队消息'
const QUEUE_REMOVE = '删除排队消息'
const ATTACH_REFERENCE_ARIA = '附上引用'
const LONG_PROMPT_SUFFIX =
  '请用不少于 800 个汉字详细解释复利与单利的区别，并各举一个具体例子。不要调用任何工具，直接输出正文。'
const EDIT_SUFFIX = '\n\n编辑追加：请根据上面的内容，用不少于 400 字直接输出一段总结。不要调用任何工具，不要向用户提问，不要等待确认，直接输出正文。'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function parseJson(text) {
  try {
    return JSON.parse(String(text))
  } catch {
    return null
  }
}

/** 一条消息所在日志事件的正文（spliced 的 inserted 数组或 user/message 本身）。 */
function insertedMessages(events) {
  return inboxInsertions(events).flatMap((event) =>
    (event.data.inserted ?? []).map((message) => ({ event, message })))
}

/** 当前 `[data-queue-dock]` 的真实 DOM 状态。 */
function queueDom(ui) {
  return ui.evaluate(`(() => {
    const visible = (el) => el !== null && el !== undefined && el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
    const dock = document.querySelector(${JSON.stringify(QUEUE_DOCK_SELECTOR)})
    const buttons = dock === null ? [] : [...dock.querySelectorAll('button')].filter(visible)
    const editor = dock === null ? null : dock.querySelector('textarea[aria-label=${JSON.stringify(QUEUE_EDIT)}]')
    return {
      visible: visible(dock),
      labels: buttons.map((button) => button.getAttribute('aria-label') ?? '').filter((label) => label !== ''),
      text: dock === null ? '' : dock.innerText,
      editor: editor === null ? null : editor.value,
    }
  })()`)
}

/** 在队列 dock 内点一个 aria-label 按钮（只点可见的）。 */
function clickQueueAction(ui, label) {
  return ui.evaluate(`(() => {
    const visible = (el) => el !== null && el !== undefined && el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
    const dock = document.querySelector(${JSON.stringify(QUEUE_DOCK_SELECTOR)})
    if (dock === null) return 'missing'
    const button = [...dock.querySelectorAll('button')].find((el) => visible(el) && (el.getAttribute('aria-label') ?? '') === ${JSON.stringify(label)})
    if (button === undefined) return 'missing'
    button.click()
    return 'clicked'
  })()`)
}

/** 在队列行内按钮出现/消失上做有界轮询。 */
async function waitForQueue(ui, predicate, timeoutMs = 15_000) {
  return poll(async () => {
    const state = await queueDom(ui)
    return predicate(state) ? state : null
  }, timeoutMs, 200)
}

/**
 * 用 `node:sqlite` 向隔离 Core 库直插一条 pending 冲突（synthetic）。
 * 构造方式与标注会写进证据；真实在途 Agent 写入触发的冲突不在这里伪造。
 */
async function insertSyntheticConflict({ dataDir, sessionId, securityId, stamp }) {
  const file = path.join(dataDir, 'dailyscreen.sqlite3')
  if (!existsSync(file)) throw new Error(`隔离数据目录里没有 Core 库：${file}`)
  const conflictId = `conflict-synthetic-${stamp}`
  const humanRequestId = `human-synthetic-${stamp}`
  const createdAt = new Date().toISOString()
  const humanInput = { securityId, body: `重启恢复核对：合成冲突待提交的人工笔记 ${stamp}` }
  const objects = [{ kind: 'security', id: securityId }]
  const agentWrites = [{
    requestId: `agent-write-synthetic-${stamp}`,
    sessionId,
    inputId: `input-synthetic-${stamp}`,
    toolCallId: `call-synthetic-${stamp}`,
  }]
  let lastError = null
  for (let attempt = 0; attempt < 8; attempt += 1) {
    let database = null
    try {
      database = new DatabaseSync(file)
      database.exec('PRAGMA busy_timeout = 5000')
      database.prepare(
        `INSERT INTO collab_conflicts (
          conflict_id, object_kind, object_id, agent_session_id, agent_write_request_id,
          agent_input_id, agent_tool_call_id, human_request_id, human_actor_id, human_command,
          human_input_json, human_fingerprint, objects_json, agent_writes_json, human_summary,
          state, created_at, decided_at, note
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL)`,
      ).run(
        conflictId, 'security', securityId, sessionId, agentWrites[0].requestId,
        agentWrites[0].inputId, agentWrites[0].toolCallId, humanRequestId, 'web:restart-verify',
        'note.create', JSON.stringify(humanInput), '', JSON.stringify(objects),
        JSON.stringify(agentWrites), '人工新建笔记', createdAt,
      )
      const row = database.prepare('SELECT * FROM collab_conflicts WHERE conflict_id = ?').get(conflictId)
      return {
        conflictId,
        humanRequestId,
        humanCommand: 'note.create',
        humanInput,
        objects,
        agentWrites,
        state: row?.state ?? 'pending',
        createdAt,
        synthetic: true,
        construction: 'node:sqlite 直插 collab_conflicts（未经真实在途 Agent 写入触发）；human_fingerprint 留空由 Core 按原载荷重算',
      }
    } catch (error) {
      lastError = error
      if (!/busy|locked/i.test(messageOf(error))) throw error
      await sleep(500)
    } finally {
      database?.close()
    }
  }
  throw new Error(`插入合成冲突失败（库一直忙？）：${messageOf(lastError)}`)
}

/**
 * 工单01 的宿主重启核对。断言失败继续收集证据；缺少必需前置时抛出并记录阻塞点。
 * @param {{
 *   root: string, devRoot: string, home: string, dataDir: string, profileDir: string,
 *   packageName: string, dshVersion: string, pluginVersion: string, label: string,
 *   launchHost: (options: { port?: number }) => object,
 *   modelConfig: { seed: Function, remove: Function },
 *   reporter: { assert(condition: boolean, message: string): boolean, ok: Function, bad: Function, step: Function },
 * }} options
 */
export async function verifyRestart({
  root,
  devRoot,
  home,
  dataDir,
  profileDir,
  packageName,
  dshVersion,
  pluginVersion,
  label,
  launchHost,
  modelConfig,
  reporter,
}) {
  const { assert } = reporter
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const evidenceDir = path.join(root, '.local', 'acceptance', '01')
  mkdirSync(evidenceDir, { recursive: true })
  const evidence = {
    ticket: '01',
    kind: 'native-restart-host-verification',
    label,
    command: 'node scripts/isolated-host.mjs verify:restart',
    argv: process.argv.slice(2),
    startedAt: new Date().toISOString(),
    host: { dsh: dshVersion, pluginVersion, profile: path.basename(profileDir) },
    dataDir,
    dshHome: home,
    selectors: {
      nativeNewSession: NEW_SESSION_SELECTOR,
      nativeComposer: COMPOSER_SELECTOR,
      queueDock: QUEUE_DOCK_SELECTOR,
      queueEdit: `aria-label="${QUEUE_EDIT}"`,
      queueSave: `aria-label="${QUEUE_SAVE}"`,
      queueRemove: `aria-label="${QUEUE_REMOVE}"`,
      attachReference: `aria-label="${ATTACH_REFERENCE_ARIA}"`,
      contextTag: '<dailyscreen-context ref="dsref_..." object="security:..." label="..." />',
      collabDialog: COLLAB_DIALOG_SELECTOR,
    },
    hosts: {},
    model: {},
    sessions: {},
    references: {},
    queue: {},
    restart: {},
    coldStart: {},
    screenshots: {},
    timings: [],
    journal: {},
    checks: [],
    uncovered: [],
    notes: [],
  }
  let firstFailure = null
  let blocked = null
  const checks = evidence.checks
  const check = (condition, message, { required = false } = {}) => {
    const passed = Boolean(condition)
    assert(passed, message)
    checks.push({ status: passed ? 'passed' : 'failed', message })
    if (!passed) {
      if (firstFailure === null) firstFailure = message
      if (required) throw new Error(`前置条件未成立：${message}`)
    }
    return passed
  }
  const mark = (stepName, detail = {}) => evidence.timings.push({ at: new Date().toISOString(), step: stepName, ...detail })

  let ui = null
  const hostBoots = []
  let modelSeeded = false
  const usedSessions = new Set()
  let origin = null
  let cookie = null
  let token = null
  let api = null
  let post = null
  let labelOf = (suffix) => `${label}：${suffix}`

  const apiAt = (route, init) => requestJson(origin, route, init, cookie)
  const postAt = (route, body) => apiAt(route, { method: 'POST', body: JSON.stringify(body) })

  async function bootHost(port) {
    const session = launchHost({ port })
    const boot = { session, origin: null, cookie: null, token: null }
    hostBoots.push(boot)
    try {
      const found = await session.origin()
      const auth = await loginToHost(found, session)
      const ready = await waitFor(async () => {
        const probe = await requestJson(found, STATUS, undefined, auth.cookie).catch(() => null)
        return probe !== null && probe.status === 200
      }, 120_000)
      if (!ready) {
        const probe = await requestJson(found, STATUS, undefined, auth.cookie).catch((error) => ({ status: 0, body: messageOf(error) }))
        throw new Error(`插件路由未在 120s 内就绪（${probe.status} ${JSON.stringify(probe.body).slice(0, 300)}）`)
      }
      boot.origin = found
      boot.cookie = auth.cookie
      boot.token = auth.token
      return boot
    } catch (error) {
      // 启动中途失败也要把这次拉起来的宿主停掉，避免残留进程。
      await stopSession(session).catch(() => undefined)
      throw error
    }
  }

  async function shutdownHost(boot, phase) {
    const status = boot.origin === null
      ? null
      : await requestJson(boot.origin, STATUS, undefined, boot.cookie).catch(() => null)
    const workerPid = status?.body?.worker?.pid ?? null
    await stopSession(boot.session)
    const exited = await waitFor(() => hasExited(boot.session.child), 20_000)
    const workerGone = workerPid === null ? true : await waitFor(() => !isAlive(workerPid), 20_000)
    const portFree = boot.origin === null
      ? true
      : await waitFor(async () => {
        try {
          await fetch(`http://127.0.0.1:${new URL(boot.origin).port}/`, { signal: AbortSignal.timeout(1_000) })
          return false
        } catch {
          return true
        }
      }, 20_000)
    return {
      phase,
      origin: boot.origin,
      hostPid: boot.session.child.pid ?? null,
      workerPid,
      exitCode: boot.session.child.exitCode,
      signalCode: boot.session.child.signalCode,
      exited,
      workerGone,
      portFree,
      stderrTail: String(boot.session.stderr ?? '').split(/\r?\n/).slice(-8).join('\n'),
    }
  }

  /** 重启页面后等宿主客户端真正可用（导航会换掉执行上下文，轮询里吞掉瞬时错误）。 */
  async function navigateAfterRestart(nextOrigin, nextToken) {
    await ui.cdp.send('Page.navigate', { url: await hostPageUrl(ui.cdp, nextOrigin, nextToken) }, ui.sessionId)
    const ready = await poll(async () => {
      try {
        const state = await ui.evaluate("document.readyState === 'complete' && document.body !== null && document.body.innerText.length > 50")
        return state === true ? true : null
      } catch {
        return null
      }
    }, 60_000)
    if (ready !== true) throw new Error('页面刷新后没有在 60s 内加载完成')
    await ui.dismissOverlays()
  }

  /** 可见右栏工作台根节点表达式（keepMounted 会留下同选择器的隐藏实例）。 */
  const VISIBLE_RIGHT_ROOT = "[...document.querySelectorAll('[data-dailyscreen-surface=\"session\"].dailyscreen-workbench')].find((el) => el.checkVisibility({ visibilityProperty: true }) && el.getBoundingClientRect().left < innerWidth) ?? null"

  /** 在可见右栏工作台里打开一只候选详情（跳过 skipCodes）。 */
  async function openRightCandidateScoped(skipCodes = []) {
    const root = VISIBLE_RIGHT_ROOT
    const nav = await ui.evaluate(`(() => {
      const visible = (el) => el !== null && el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
      const root = ${root}
      if (root === null) return 'missing-root'
      const button = [...root.querySelectorAll('.ds-nav button')].find((el) => visible(el) && (((el.getAttribute('aria-label') ?? el.innerText ?? '')).trim()) === '候选归类')
      if (button === undefined) return 'missing-nav'
      button.click()
      return 'clicked'
    })()`)
    if (nav !== 'clicked') return nav
    await ui.evaluate(`(() => {
      const visible = (el) => el !== null && el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
      const root = ${root}
      if (root === null) return 'missing-root'
      const button = [...root.querySelectorAll('button')].find((el) => visible(el) && ((el.innerText ?? '').trim()) === '列表')
      if (button !== undefined && button.getAttribute('aria-pressed') !== 'true') button.click()
      if (button === undefined) {
        root.querySelector('.ds-candidate-view-compact[aria-label^="切换到列表"]')?.click()
      }
      return 'ok'
    })()`)
    const ready = await poll(() => ui.evaluate(`(() => {
      const visible = (el) => el !== null && el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
      const root = ${root}
      if (root === null) return null
      const rows = [...root.querySelectorAll('[data-candidate-id]')].filter((row) =>
        visible(row) && !(row.querySelector('[data-open-candidate]') ?? row).disabled)
      const detail = [...root.querySelectorAll('button')].some((el) => visible(el) && (el.getAttribute('aria-label') ?? '') === ${JSON.stringify(ATTACH_REFERENCE_ARIA)})
      return rows.length > 0 || detail ? 'ready' : null
    })()`), 20_000)
    if (ready !== 'ready') return 'no-rows'
    const opened = await ui.evaluate(`(() => {
      const visible = (el) => el !== null && el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
      const root = ${root}
      if (root === null) return null
      const back = [...root.querySelectorAll('button')].find((el) => visible(el) && ((el.innerText ?? '').trim()) === '返回列表')
      const rows = [...root.querySelectorAll('[data-candidate-id]')].filter((row) =>
        visible(row) && !(row.querySelector('[data-open-candidate]') ?? row).disabled)
      if (rows.length === 0) return back === undefined ? null : 'already-detail'
      const skip = ${JSON.stringify(skipCodes)}
      const row = rows.find((el) => !skip.some((code) => (el.innerText ?? '').includes(code))) ?? rows[0]
      if (row === undefined) return null
      const trigger = row.querySelector('[data-open-candidate]') ?? row
      trigger.click()
      return 'opened'
    })()`)
    if (opened === null) return 'missing'
    const shown = await poll(() => ui.evaluate(`(() => {
      const visible = (el) => el !== null && el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
      const root = ${root}
      return root !== null && [...root.querySelectorAll('button')].some((el) => visible(el) && (el.getAttribute('aria-label') ?? '') === ${JSON.stringify(ATTACH_REFERENCE_ARIA)})
    })()`), 20_000)
    return shown === true ? 'opened' : 'no-detail'
  }

  /** 只从可见右栏工作台点「附上引用」，并等原生 composer 多出 chip。 */
  async function attachReferenceScoped() {
    const before = await ui.composerText()
    const beforeCount = typeof before === 'string' ? before.split('@').length - 1 : 0
    const clicked = await ui.evaluate(`(() => {
      const visible = (el) => el !== null && el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
      const root = ${VISIBLE_RIGHT_ROOT}
      if (root === null) return 'missing-root'
      const button = [...root.querySelectorAll('button')].find((el) => visible(el) && (el.getAttribute('aria-label') ?? '') === ${JSON.stringify(ATTACH_REFERENCE_ARIA)})
      if (button === undefined) return 'missing'
      button.click()
      return 'clicked'
    })()`)
    if (clicked !== 'clicked') return clicked
    return await poll(async () => {
      const text = await ui.composerText()
      if (typeof text !== 'string') return null
      return text.split('@').length - 1 > beforeCount ? text : null
    }, 20_000)
  }

  async function reloadSessionRobust(sessionId, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const hasRows = await ui.evaluate(`document.querySelector('[data-row-key^="session:"]') !== null`)
      if (hasRows !== true) {
        await ui.clickByAria('打开侧边栏')
        await sleep(700)
        continue
      }
      const exists = await ui.evaluate(`document.querySelector(${JSON.stringify(`[data-row-key="session:${sessionId}"]`)}) !== null`)
      if (exists === true) {
        await ui.reloadSession(sessionId)
        return true
      }
      await sleep(400)
    }
    return false
  }

  async function rightWorkbenchVisible() {
    // 右栏页签 keepMounted：同一个 pane 里会同时存在多个会话的工作台（旧的隐藏）。
    // 只看第一个 querySelector 会命中隐藏实例，必须检查是否有任意一个真的可见。
    return ui.evaluate(`(() => {
      return [...document.querySelectorAll('[data-dailyscreen-surface="session"].dailyscreen-workbench')]
        .some((el) => el.getBoundingClientRect().width > 0)
    })()`)
  }

  /** 用真实鼠标点击一个元素中心（右栏「更多工具」菜单行用 .click() 不生效）。 */
  async function realClickRect(rect) {
    await ui.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 }, ui.sessionId)
    await ui.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 }, ui.sessionId)
    await sleep(250)
  }

  /** 找可见元素中心：按 selector、aria-label 精确匹配或 innerText 精确匹配。 */
  async function visibleCenter({ aria = null, text = null, selector = null }) {
    return poll(async () => {
      const rect = await ui.evaluate(`(() => {
        const visible = (el) => el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
        const aria = ${JSON.stringify(aria)}
        const text = ${JSON.stringify(text)}
        const selector = ${JSON.stringify(selector)}
        const el = selector !== null
          ? (() => { const found = document.querySelector(selector); return found !== null && visible(found) ? found : undefined })()
          : [...document.querySelectorAll('button, [role="menuitem"], [role="button"], [role="tab"], a')]
            .find((candidate) => {
              if (!visible(candidate)) return false
              if (aria !== null) return (candidate.getAttribute('aria-label') ?? '') === aria
              return ((candidate.innerText ?? '').trim()) === text
            })
        if (el === undefined) return null
        const r = el.getBoundingClientRect()
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height }
      })()`)
      return rect ?? null
    }, 8_000, 200)
  }

  /**
   * 打开当前会话右栏的 DailyScreen 工作台。
   *
   * 原生「新建会话」不会触发插件的新建分析会话自动开页签；冷启动后右栏也可能整体折叠。
   * 这里按宿主公开入口固定为：自动打开 → 展开右侧边栏 → 激活已有工作台页签 →
   * 右栏「开始」页里与工作区文件/新建终端/浏览器同级的 DailyScreen 卡片。
   */
  async function openRightWorkbenchRobust() {
    const diag = { steps: [] }
    const note = (step, value) => { diag.steps.push(`${step}=${value}`) }
    if ((await rightWorkbenchVisible()) === true) return 'already-open'
    if ((await poll(rightWorkbenchVisible, 5_000, 250)) === true) return 'auto'
    const expand = await ui.clickByAria('打开右侧边栏')
    note('expand', expand)
    if (expand === 'clicked') {
      await sleep(900)
      if ((await poll(rightWorkbenchVisible, 5_000, 250)) === true) return 'sidebar-expanded'
    }
    // 右栏已经开着工作台页签但不在前台：点页签把它切到前台。
    const tab = await visibleCenter({ text: 'DailyScreen 工作台' })
    note('tab', tab === null ? 'missing' : 'found')
    if (tab !== null) {
      await realClickRect(tab)
      if ((await poll(rightWorkbenchVisible, 8_000, 250)) === true) return 'tab-activated'
    }
    // 「开始」页里的 DailyScreen 卡片与工作区文件、新建终端、浏览器同级（不是「更多工具」子菜单）。
    const guide = await visibleCenter({ selector: '[data-sidebar-right-guide-entry="dailyscreen"]' })
    note('guide', guide === null ? 'missing' : 'found')
    if (guide !== null) {
      await realClickRect(guide)
      const visibleAfter = await poll(rightWorkbenchVisible, 10_000, 250)
      note('after-guide', visibleAfter === true)
      if (visibleAfter === true) return 'guide-entry'
    }
    // 兼容仍把入口放在「更多工具」菜单里的旧宿主/旧包。
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const more = await visibleCenter({ aria: '更多工具' })
      note(`more${attempt}`, more === null ? 'missing' : 'found')
      if (more === null) break
      await realClickRect(more)
      const item = await visibleCenter({ text: 'DailyScreen 工作台' })
      note(`item${attempt}`, item === null ? 'missing' : 'found')
      if (item !== null) {
        await realClickRect(item)
        const visibleAfter = await poll(rightWorkbenchVisible, 10_000, 250)
        note(`after${attempt}`, visibleAfter === true)
        if (visibleAfter === true) return 'guide-menu'
      }
      await sleep(600)
    }
    // 轮询与真实点击之间常有半拍延迟：返回前再确认一次，避免把刚打开的工作台判成失败。
    if ((await rightWorkbenchVisible()) === true) return 'late-open'
    const snapshot = await ui.evaluate(`(() => ({
      current: document.querySelector('[data-conversation-session]')?.getAttribute('data-conversation-session') ?? null,
      rightPanes: [...document.querySelectorAll('[class*="_tabHost_"], [class*="pane"]')]
        .filter((el) => el.getBoundingClientRect().width > 0)
        .map((el) => (el.innerText ?? '').replace(/\\s+/g, ' ').trim().slice(0, 160)).slice(0, 6),
      workbenches: [...document.querySelectorAll('.dailyscreen-workbench')].map((el) => ({
        surface: el.getAttribute('data-dailyscreen-surface'),
        width: el.getBoundingClientRect().width,
      })),
      buttons: [...document.querySelectorAll('button')].filter((el) => el.getBoundingClientRect().width > 0)
        .map((el) => el.getAttribute('aria-label')).filter(Boolean).slice(0, 40),
    }))()`)
    diag.snapshot = snapshot
    try {
      diag.screenshot = await ui.screenshot(`debug-rightpane-${Date.now()}`)
    } catch {
      diag.screenshot = null
    }
    console.log(`   右栏打开诊断：${JSON.stringify(diag)}`)
    return `hidden:${diag.steps.join(',')}`
  }

  /** 从可见右栏工作台的候选详情附一个引用；详情不在时先返回列表再打开目标候选。 */
  async function attachOnSecurity(skipCodes = [], { switchCandidate = false } = {}) {
    const hasAttach = await ui.evaluate(`(() => {
      const visible = (el) => el !== null && el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
      const root = ${VISIBLE_RIGHT_ROOT}
      return root !== null && [...root.querySelectorAll('button')].some((el) => visible(el) && (el.getAttribute('aria-label') ?? '') === ${JSON.stringify(ATTACH_REFERENCE_ARIA)})
    })()`)
    if (hasAttach !== true || switchCandidate) {
      if (hasAttach === true) {
        await ui.evaluate(`(() => {
          const visible = (el) => el !== null && el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
          const root = ${VISIBLE_RIGHT_ROOT}
          const back = root === null ? undefined : [...root.querySelectorAll('button')].find((el) => visible(el) && ((el.innerText ?? '').trim()) === '返回列表')
          if (back === undefined) return 'no-back'
          back.click()
          return 'clicked'
        })()`)
        await sleep(500)
      }
      const opened = await openRightCandidateScoped(skipCodes)
      if (opened !== 'opened' && opened !== 'already-detail') return opened
    }
    return await attachReferenceScoped()
  }

  async function overviewSession(sessionId, predicate = () => true, timeoutMs = 20_000) {
    return poll(async () => {
      const response = await apiAt(OVERVIEW)
      const session = (response.body?.sessions ?? []).find((entry) => entry.sessionId === sessionId)
      return session !== undefined && predicate(session) ? session : null
    }, timeoutMs, 250)
  }

  try {
    // --- 前置：真实模型配置（只写隔离 Home/Profile） ----------------------
    reporter.step(`${label}：准备真实模型配置（临时复制桌面 profile 模型块与凭据）`)
    try {
      const seeded = modelConfig.seed({ home, profileDir, ok: reporter.ok })
      modelSeeded = true
      evidence.model = { seeded: true, blocks: seeded.blocks, source: '当前桌面 profile 的 llm-pi-ai / agent-default-model 块 + ~/.dsh/.credentials.yaml' }
    } catch (error) {
      evidence.model = { seeded: false, problem: messageOf(error) }
      evidence.notes.push(`真实模型配置不可用：${messageOf(error)}；A（队列编辑）跳过，B/C 仍按原生领取流程核对（模型请求会以预期失败结算）。`)
      console.log(`   ⚠️ 真实模型不可用：${messageOf(error)}`)
    }
    check(evidence.model.seeded !== false, `${label}：隔离 profile 临时使用当前桌面真实模型（${evidence.model.seeded ? '已复制' : '不可用'}）`)
    if (!evidence.model.seeded) {
      evidence.uncovered.push('A（队列编辑/取消换引用）未覆盖：真实模型配置不可用，无法让首轮 turn 持续运行到可以排队。')
      checks.push({ status: 'blocked', message: 'A 阻塞：真实模型配置不可用' })
    }

    // --- 首次启动（固定端口，重启时同端口保持 origin） --------------------
    reporter.step(`${label}：首次启动隔离宿主并打开真实浏览器`)
    const port = await freePort()
    evidence.hosts.port = port
    const boot1 = await bootHost(port)
    origin = boot1.origin
    cookie = boot1.cookie
    token = boot1.token
    api = apiAt
    post = postAt
    const firstOrigin = origin
    const firstUrl = new URL(origin)
    check(firstUrl.port === String(port), `${label}：首次宿主使用固定端口 ${port}（实际 ${firstUrl.port}）`)
    evidence.hosts.first = { origin, hostPid: boot1.session.child.pid ?? null, port }
    ui = await new NativeUi({ devRoot, origin, token, label, evidenceDir, stamp }).start()
    await ui.screenshot('00-first-boot')

    // 专用新数据目录还没有证券：先用固定 CSV 样本经正式入口导入，导入与候选都是真实业务事实。
    reporter.step(`${label}：导入固定 CSV 样本，准备本轮真实证券`)
    await resetClassificationFilters({ origin, cookie })
    const seedSources = []
    for (const file of [SAMPLE_WATCHLIST, SAMPLE_POOL]) {
      const name = path.basename(file)
      const staged = await requestBytes(origin, `/dailyscreen/api/staging?name=${encodeURIComponent(name)}`, readFileSync(file), cookie)
      check(staged.status === 200 && typeof staged.body?.stagingId === 'string', `${label}：CSV 样本 ${name} 经插件入口上传暂存（HTTP ${staged.status}）`, { required: true })
      seedSources.push({ kind: 'csv', name, stagingId: staged.body?.stagingId })
    }
    const importRequestId = `verify-restart-import-${stamp}`
    const importSubmit = await post('/dailyscreen/api/execute', {
      requestId: importRequestId,
      command: { name: 'import.submit', input: { sources: seedSources } },
    })
    check(importSubmit.status === 200 && importSubmit.body?.status === 'committed', `${label}：固定 CSV 样本导入 committed（HTTP ${importSubmit.status} / ${importSubmit.body?.status}）`, { required: true })
    const importSources = importSubmit.body?.result?.sources ?? []
    check(importSources.length === 2 && importSources.every((source) => source.status === 'published'), `${label}：两个导入来源都发布为候选（${importSources.map((source) => source.status).join('/')}）`)
    evidence.imports = {
      requestId: importRequestId,
      samples: seedSources.map((source) => source.name),
      sources: importSources.map((source) => ({
        batchId: source.batchId ?? null,
        status: source.status ?? null,
        importDate: source.importDate ?? null,
        counts: source.counts ?? null,
      })),
    }
    const candidateReady = await poll(async () => {
      const response = await requestJson(origin, `${API}/candidates?limit=1000`, undefined, cookie)
      const items = response.body?.items ?? []
      return items.length >= 2 ? items : null
    }, 20_000)
    check(candidateReady !== null, `${label}：候选队列可按正式入口读取（${candidateReady?.length ?? 0} 条）`, { required: true })

    const securities = await referenceSecurities(origin, cookie, null)
    check(securities.length >= 2, `${label}：取到至少 2 只本轮真实证券用于引用核对（${securities.map((item) => item.code).join('/')}）`, { required: true })
    const first = securities[0]
    const second = securities[1]
    evidence.securities = securities.slice(0, 3)
    // A 固定引用后改用真实固定的对象；模型不可用而跳过 A 时退回第一只候选。
    let scopeSecurity = { securityId: first.securityId, code: first.code, name: first.name }

    // --- 会话 A：右栏工作台 + 个股详情 ------------------------------------
    reporter.step(`${label}：会话 A（新建分析会话 + 右栏工作台）`)
    const mainOpened = await ui.openMainWorkbench()
    check(mainOpened === 'open', `${label}：侧栏 DailyScreen 条目可打开独立主区工作台（${mainOpened}）`)
    const startedA = await ui.clickTopbarMenuItem('新建分析会话')
    check(startedA === 'clicked', `${label}：独立主区「新建分析会话」可点击（${startedA}）`)
    const sessionAId = await poll(async () => {
      const surface = await ui.evaluate(`(() => {
        const el = document.querySelector('[data-dailyscreen-surface="session"].dailyscreen-workbench')
        return el !== null && el.getBoundingClientRect().width > 0
      })()`)
      const current = await ui.currentSessionId()
      return surface === true && typeof current === 'string' && current !== '' ? current : null
    }, 30_000)
    check(sessionAId !== null, `${label}：新建分析会话后右栏自动出现共用工作台（session=${sessionAId}）`, { required: true })
    const sessionA = sessionAId
    usedSessions.add(sessionA)
    evidence.sessions.queue = { sessionId: sessionA, createdFrom: 'main-workbench 新建分析会话' }
    const candidateAState = async () => {
      // 右栏在新会话创建后还要等宿主完成挂载/页签切换；首次点击可能落在旧帧上，
      // 与 attach 流程一样重试几次再判定（不会写业务游标）。
      let state = await openRightCandidateScoped()
      for (let attempt = 0; attempt < 4 && state !== 'opened' && state !== 'already-detail'; attempt += 1) {
        await sleep(1_000)
        state = await openRightCandidateScoped()
      }
      return state
    }
    const candidateA = await candidateAState()
    check(candidateA === 'opened', `${label}：右栏工作台可临时打开个股详情（${candidateA}）`)

    // --- A-1：首轮长 turn 中排队带引用消息并编辑 ---------------------------
    if (evidence.model.seeded) {
      reporter.step(`${label}：A 队列编辑（首轮运行中排队第二条带引用消息 → 编辑 → 保存 → 领取）`)
      let active = null
      for (let attempt = 1; attempt <= 2 && active === null; attempt += 1) {
        const marker = `LONG-${stamp}-${attempt}`
        const longPrompt = `【${marker}】${LONG_PROMPT_SUFFIX}`
        const sent = await ui.sendText(longPrompt)
        const found = await waitForJournal(home, sessionA, (events) => {
          const inserted = insertedMessages(events).find(({ message }) => textOfMessage(message).includes(marker))
          if (inserted === undefined) return null
          const start = turnStarts(events).find((event) => event.seq > inserted.event.seq)
          if (start === undefined) return null
          const ended = turnEnds(events).some((event) => event.seq > start.seq)
          return { ...inserted, start, ended, sent, marker, longPrompt }
        }, 60_000)
        if (found.hit === null) continue
        if (found.hit.ended) {
          evidence.notes.push(`第 ${attempt} 次首轮 ${marker} 在排队前已结束；用更长的真实模型轮次重试。`)
          continue
        }
        active = found.hit
      }
      check(active !== null, `${label}：首轮真实模型 turn 正在运行（未在排队前结束）`, { required: true })
      evidence.queue.firstTurn = {
        marker: active.marker,
        messageId: active.message.id,
        turnStartSeq: active.start.seq,
        sentAt: active.sent.sentAt,
      }
      // 候选列表的先后由工作台偏好决定：以实际固定的引用为准，不假设第一行就是 securities[0]。
      const refRowsForA = () => (readCollabDb(dataDir)?.references ?? []).filter((row) => row.session_id === sessionA)
      const refsBeforeFirst = new Set(refRowsForA().map((row) => row.ref_id))
      const attached1 = await attachOnSecurity()
      check(typeof attached1 === 'string' && attached1.includes('@'), `${label}：首轮运行中可从个股详情附上引用（chip=${typeof attached1 === 'string' ? attached1.slice(0, 60) : attached1}）`, { required: true })
      const ref1 = await poll(() => {
        const rows = refRowsForA()
        const fresh = rows.filter((row) => !refsBeforeFirst.has(row.ref_id))
        if (fresh.length > 0) return fresh.at(-1)
        // 复用旧引用（同一会话同对象同条件）时按 chip 文本里的名称+代码匹配。
        return rows.map((row) => ({ row, object: parseJson(row.object_json) ?? {} }))
          .find(({ object }) => typeof object.code === 'string' && typeof object.name === 'string'
            && String(attached1).includes(object.code) && String(attached1).includes(object.name))?.row ?? null
      }, 10_000)
      check(ref1 !== null, `${label}：首条引用已固定在 Core（${ref1?.ref_id ?? '未出现'}）`, { required: true })
      const ref1Object = parseJson(ref1.object_json) ?? {}
      const firstCode = ref1Object.code ?? first.code
      /** 本条核对后续交付/冲突使用真实固定的对象，不再按候选队列顺序假设。 */
      scopeSecurity = {
        securityId: ref1Object.id ?? first.securityId,
        code: firstCode,
        name: ref1Object.name ?? first.name,
      }
      evidence.references.first = {
        refId: ref1.ref_id,
        object: ref1.object_json,
        conditions: ref1.conditions_json,
        label: ref1.label,
        resolvedCode: firstCode,
      }

      const q2Marker = `QUEUE-EDIT-${stamp}`
      const sent2 = await ui.sendText(`排队中的第二问，值得继续观察吗？${q2Marker}`)
      const queued2 = await waitForJournal(home, sessionA, (events) => {
        const inserted = insertedMessages(events).find(({ event, message }) =>
          event.seq > active.start.seq && textOfMessage(message).includes(q2Marker))
        return inserted === undefined ? null : inserted
      }, 30_000)
      check(queued2.hit !== null, `${label}：第二条带引用消息进入原生排队（inbox spliced）`, { required: true })
      const queuedMessage = queued2.hit.message
      const queuedText = textOfMessage(queuedMessage)
      check(queuedText.includes(`ref="${ref1.ref_id}"`), `${label}：排队消息正文含同一引用标签（${ref1.ref_id}）`)
      const queueVisible = await waitForQueue(ui, (state) => state.visible && state.labels.includes(QUEUE_EDIT))
      check(queueVisible !== null, `${label}：原生队列出现「${QUEUE_EDIT}」入口（${queueVisible?.text?.slice(0, 60) ?? '未出现'}）`, { required: true })
      check(!userMessages(queued2.events).some((event) => event.data.id === queuedMessage.id), `${label}：排队中的消息尚未被领取（无 user/message）`)
      const bindingWhileQueued = await poll(() => {
        const rows = readCollabDb(dataDir)?.referenceBindings ?? []
        return rows.find((row) => row.session_id === sessionA && row.native_message_id === queuedMessage.id && row.ref_id === ref1.ref_id) ?? null
      }, 15_000)
      check(bindingWhileQueued !== null, `${label}：排队中的消息已按原生消息提前绑定引用（native_message_id=${queuedMessage.id}）`)
      evidence.queue.edit = {
        nativeMessageId: queuedMessage.id,
        originalText: queuedText.slice(0, 400),
        bindingWhileQueued: bindingWhileQueued?.binding_id ?? null,
        sourceRpcId: queuedMessage.source?.rpcId ?? null,
        sentAt: sent2.sentAt,
      }

      const editClicked = await clickQueueAction(ui, QUEUE_EDIT)
      check(editClicked === 'clicked', `${label}：「${QUEUE_EDIT}」可点击（${editClicked}）`)
      const editorBefore = await poll(async () => {
        const state = await queueDom(ui)
        return typeof state.editor === 'string' ? state : null
      }, 10_000)
      check(editorBefore !== null, `${label}：队列行进入编辑器（textarea[aria-label="${QUEUE_EDIT}"]）`)
      check(typeof editorBefore?.editor === 'string' && editorBefore.editor.includes(ref1.ref_id), `${label}：编辑器正文保留同一引用标签（${String(editorBefore?.editor).slice(0, 120)}）`)
      const appendMarker = `EDIT-APPEND-${stamp}`
      const appendText = `${EDIT_SUFFIX}【${appendMarker}】`
      await ui.evaluate(`(() => {
        const editor = document.querySelector('[data-queue-dock] textarea[aria-label=${JSON.stringify(QUEUE_EDIT)}]')
        if (editor === null) return 'missing'
        editor.focus()
        editor.setSelectionRange(editor.value.length, editor.value.length)
        return 'ready'
      })()`)
      await ui.cdp.send('Input.insertText', { text: appendText }, ui.sessionId)
      const editorAfter = await poll(async () => {
        const state = await queueDom(ui)
        return typeof state.editor === 'string' && state.editor.includes(appendMarker) ? state : null
      }, 10_000)
      check(editorAfter !== null, `${label}：真实键盘输入把追加文字写进编辑器（${appendMarker}）`)
      const saved = await clickQueueAction(ui, QUEUE_SAVE)
      check(saved === 'clicked', `${label}：「${QUEUE_SAVE}」可点击（${saved}）`)
      const editorGone = await poll(async () => {
        const state = await queueDom(ui)
        return state.editor === null ? true : null
      }, 10_000)
      check(editorGone === true, `${label}：保存后退出编辑器`)
      const afterSaveQueue = await waitForQueue(ui, (state) => state.text.includes(appendMarker))
      check(afterSaveQueue !== null, `${label}：保存后队列行正文包含追加文字（编辑已替换 content）`)
      const replaced = await waitForJournal(home, sessionA, (events) => {
        const event = events.find((entry) =>
          entry.type === 'agent/inbox/spliced'
          && entry.seq > queued2.hit.event.seq
          && (entry.data.inserted ?? []).some((message) => message.id === queuedMessage.id && textOfMessage(message).includes(appendMarker)))
        return event ?? null
      }, 15_000)
      check(replaced.hit !== null, `${label}：会话日志记录同一条消息的正文替换（同一 message id）`)
      const replacedText = replaced.hit === null ? '' : textOfMessage((replaced.hit.data.inserted ?? []).find((message) => message.id === queuedMessage.id))
      check(replacedText.includes(`ref="${ref1.ref_id}"`), `${label}：替换后的正文仍含同一 ref（${ref1.ref_id}）`)
      check(replaced.hit?.data.removedCount === 1, `${label}：替换事件移除 1 条旧队列行（removedCount=${replaced.hit?.data.removedCount}）`)

      // 首轮结束 → 第二条被领取。
      const firstEnded = await waitForJournal(home, sessionA, (events) => {
        const end = turnEnds(events).find((event) => event.seq > active.start.seq)
        return end ?? null
      }, 240_000)
      check(firstEnded.hit !== null, `${label}：首轮 turn 在 240s 内结束（等待第二条被领取）`, { required: true })
      const claimed2 = await waitForJournal(home, sessionA, (events) => {
        const user = userMessages(events).find((event) => event.data.id === queuedMessage.id)
        if (user === undefined) return null
        const start = turnStarts(events).find((event) => event.seq > (replaced.hit?.seq ?? queued2.hit.event.seq))
        return start === undefined ? null : { user, start }
      }, 90_000)
      check(claimed2.hit !== null, `${label}：首轮结束后被编辑的第二条消息被原生领取（user/message + turn/start）`, { required: true })
      const claimedText = textOfMessage(claimed2.hit.user.data)
      check(claimedText.includes(`ref="${ref1.ref_id}"`), `${label}：领取后的正文仍含同一引用（${ref1.ref_id}）`)
      check(claimedText.includes(appendMarker), `${label}：领取后的正文包含编辑追加内容（${appendMarker}）`)
      check(claimed2.hit.user.data.source?.rpcId === queuedMessage.source?.rpcId, `${label}：编辑替换保留原 prompt 关联信息（rpcId ${queuedMessage.source?.rpcId}）`)
      const bindingFinal = await poll(() => {
        const rows = (readCollabDb(dataDir)?.referenceBindings ?? []).filter((row) =>
          row.session_id === sessionA && row.native_message_id === queuedMessage.id)
        return rows.find((row) => row.ref_id === ref1.ref_id) ?? null
      }, 20_000)
      check(bindingFinal !== null, `${label}：领取后绑定行的 native_message_id 等于该消息 id（${queuedMessage.id}）`)
      check(rowsForMessage(dataDir, sessionA, queuedMessage.id).length === 1, `${label}：同一条消息只有一条引用绑定（${rowsForMessage(dataDir, sessionA, queuedMessage.id).length} 条）`)
      if (bindingWhileQueued !== null && bindingFinal !== null) {
        check(bindingFinal.binding_id === bindingWhileQueued.binding_id, `${label}：编辑替换复用同一绑定（${bindingWhileQueued.binding_id}）`)
      }
      evidence.queue.edit = {
        ...evidence.queue.edit,
        editedText: replacedText.slice(0, 500),
        claimedMessageId: claimed2.hit.user.data.id,
        claimedText: claimedText.slice(0, 600),
        bindingId: bindingFinal?.binding_id ?? null,
        turnStartSeq: claimed2.hit.start.seq,
      }
      evidence.journal.queueEdit = journalTrace(readSessionJournal(home, sessionA), Math.max(0, queued2.hit.event.seq - 1))

      // --- A-2：第二条 turn 运行中排队第三条 → 删除 → 换引用重发 --------
      reporter.step(`${label}：A 取消与换引用（第二条 turn 运行中排队 → 删除 → 换引用重发）`)
      const active2Start = claimed2.hit.start
      const refsBeforeSecond = new Set(refRowsForA().map((row) => row.ref_id))
      const attached2 = await attachOnSecurity([firstCode], { switchCandidate: true })
      check(typeof attached2 === 'string' && attached2.includes('@'), `${label}：第二条 turn 运行中可附第二只证券引用（${typeof attached2 === 'string' ? 'chip' : attached2}）`, { required: true })
      const ref2 = await poll(() => {
        const rows = refRowsForA().filter((row) => row.ref_id !== ref1.ref_id)
        const fresh = rows.filter((row) => !refsBeforeSecond.has(row.ref_id))
        if (fresh.length > 0) return fresh.at(-1)
        return rows.map((row) => ({ row, object: parseJson(row.object_json) ?? {} }))
          .find(({ object }) => typeof object.code === 'string' && typeof object.name === 'string'
            && String(attached2).includes(object.code) && String(attached2).includes(object.name))?.row ?? null
      }, 10_000)
      check(ref2 !== null, `${label}：第二只证券固定出另一条引用（${ref2?.ref_id ?? '未出现'}）`, { required: true })
      check(ref2?.object_id !== ref1.object_id, `${label}：第二条引用对象与第一条不同（${ref1.object_id} → ${ref2?.object_id}）`)
      const ref2Object = parseJson(ref2.object_json) ?? {}
      evidence.references.second = {
        refId: ref2.ref_id,
        object: ref2.object_json,
        conditions: ref2.conditions_json,
        label: ref2.label,
        resolvedCode: ref2Object.code ?? null,
      }

      const q3Marker = `QUEUE-CANCEL-${stamp}`
      await ui.sendText(`排队后要删除的第三问 ${q3Marker}`)
      const queued3 = await waitForJournal(home, sessionA, (events) => {
        const inserted = insertedMessages(events).find(({ event, message }) =>
          event.seq > active2Start.seq && textOfMessage(message).includes(q3Marker))
        return inserted === undefined ? null : inserted
      }, 30_000)
      check(queued3.hit !== null, `${label}：第三条带引用消息进入原生排队（inbox spliced）`, { required: true })
      const queued3Message = queued3.hit.message
      check(textOfMessage(queued3Message).includes(`ref="${ref2.ref_id}"`), `${label}：排队待取消消息含第二只证券引用（${ref2.ref_id}）`)
      const bindingQueued3 = await poll(() => {
        const rows = readCollabDb(dataDir)?.referenceBindings ?? []
        return rows.find((row) => row.session_id === sessionA && row.native_message_id === queued3Message.id && row.ref_id === ref2.ref_id) ?? null
      }, 15_000)
      check(bindingQueued3 !== null, `${label}：待取消消息也按原生消息绑定引用（${bindingQueued3?.binding_id ?? '未出现'}）`)
      const removeClicked = await clickQueueAction(ui, QUEUE_REMOVE)
      check(removeClicked === 'clicked', `${label}：「${QUEUE_REMOVE}」可点击（${removeClicked}）`)
      const queueGone = await poll(async () => {
        const state = await queueDom(ui)
        return state.visible === true ? null : true
      }, 15_000)
      check(queueGone === true, `${label}：删除后原生队列消失`)
      const removed = await waitForJournal(home, sessionA, (events) => {
        const event = events.find((entry) =>
          entry.type === 'agent/inbox/spliced'
          && entry.seq > queued3.hit.event.seq
          && (entry.data.removedCount ?? 0) > 0
          && (entry.data.inserted ?? []).length === 0)
        return event ?? null
      }, 15_000)
      check(removed.hit !== null, `${label}：会话日志记录第三条队列消息被移除（removedCount=${removed.hit?.data.removedCount ?? '未出现'}）`)
      const secondEnded = await waitForJournal(home, sessionA, (events) => {
        const end = turnEnds(events).find((event) => event.seq > active2Start.seq)
        return end ?? null
      }, 120_000)
      let secondEnd = secondEnded.hit
      if (secondEnd === null) {
        // 真实模型可能在这一轮调用工具甚至向用户提问：用宿主公开的「停止生成」结束本轮，
        // 这样删除后的消息仍可核对“没有被领取”，后续换引用重发也不会永远排队。
        const stopped = await ui.clickByAria('停止生成')
        evidence.notes.push(`第二条 turn 在 120s 内没有自行结束（模型可能停在工具/提问），尝试原生「停止生成」：${stopped}`)
        const afterStop = await waitForJournal(home, sessionA, (events) => {
          const end = turnEnds(events).find((event) => event.seq > active2Start.seq)
          return end ?? null
        }, 60_000)
        secondEnd = afterStop.hit
      }
      check(secondEnd !== null, `${label}：第二条 turn 结束（用于确认删除的消息没有被领取）`, { required: true })
      await sleep(3_000)
      const afterRemoval = readSessionJournal(home, sessionA)
      const canceledClaimed = userMessages(afterRemoval).some((event) => event.data.id === queued3Message.id)
      const turnAfterRemoval = turnStarts(afterRemoval).filter((event) => event.seq > (removed.hit?.seq ?? 0))
      check(!canceledClaimed && turnAfterRemoval.length === 0, `${label}：删除后的消息没有被领取（user/message=${canceledClaimed}，后续 turn/start=${turnAfterRemoval.length}）`)
      evidence.queue.cancel = {
        nativeMessageId: queued3Message.id,
        refId: ref2.ref_id,
        removedSeq: removed.hit?.seq ?? null,
        canceledClaimed,
        turnAfterRemoval: turnAfterRemoval.length,
      }

      // 被取消的 queued3 用 ref2（第二只证券）；重发必须换成另一条引用 ref1（第一只证券）。
      // switchCandidate 跳过 ref2 的证券，把候选详情切回 ref1 的对象；同一会话同对象同条件
      // 由 Core 复用原引用，因此重发正文应出现 ref1，才能证明“取消后换引用”而不是原样重发。
      const attached3 = await attachOnSecurity([ref2Object.code], { switchCandidate: true })
      check(typeof attached3 === 'string' && attached3.includes('@'), `${label}：取消后附上另一条不同引用（${typeof attached3 === 'string' ? 'chip' : attached3}）`, { required: true })
      const attached3Code = typeof ref1Object.code === 'string' && ref1Object.code !== '' ? ref1Object.code : firstCode
      const attached3Name = typeof ref1Object.name === 'string' ? ref1Object.name : ''
      check(
        typeof attached3 === 'string'
          && attached3.includes(attached3Code)
          && (attached3Name === '' || attached3.includes(attached3Name)),
        `${label}：取消后附上的引用是 ref1 的证券（${attached3Code} ${attached3Name}），不是被取消消息的 ref2 对象（${ref2Object.code ?? '?'}）`,
      )
      const replacementMarker = `REPLACED-${stamp}`
      await ui.sendText(`取消后换引用重新发送 ${replacementMarker}`)
      const replacement = await waitForJournal(home, sessionA, (events) => {
        const inserted = insertedMessages(events).find(({ message }) =>
          textOfMessage(message).includes(replacementMarker) && textOfMessage(message).includes(`ref="${ref1.ref_id}"`))
        if (inserted === undefined) return null
        const user = userMessages(events).find((event) => event.data.id === inserted.message.id)
        const start = turnStarts(events).find((event) => event.seq > inserted.event.seq)
        return user !== undefined && start !== undefined ? { ...inserted, user, start } : null
      }, 120_000)
      check(
        replacement.hit !== null,
        `${label}：取消的消息用 ref2（${ref2.ref_id}），重发用不同引用 ref1（${ref1.ref_id}）并被领取`,
        { required: true },
      )
      const replacementBinding = await poll(() => {
        const rows = readCollabDb(dataDir)?.referenceBindings ?? []
        return rows.find((row) => row.session_id === sessionA && row.native_message_id === replacement.hit.message.id && row.ref_id === ref1.ref_id) ?? null
      }, 20_000)
      check(replacementBinding !== null, `${label}：重发消息绑定 ref1（${ref1.ref_id}），不是被取消消息的 ref2（${ref2.ref_id}）`)
      check(ref1.object_id !== ref2.object_id, `${label}：重发引用对象与被取消消息引用对象不同（ref2 ${ref2.object_id} → ref1 ${ref1.object_id}）`)
      const replacementRows = rowsForMessage(dataDir, sessionA, replacement.hit.message.id)
      check(
        replacementRows.length === 1 && replacementRows[0]?.ref_id === ref1.ref_id,
        `${label}：重发消息只绑定 ref1（${replacementRows.map((row) => row.ref_id).join('/') || '无绑定'}），没有沿用被取消消息的 ref2`,
      )
      evidence.queue.replacement = {
        nativeMessageId: replacement.hit.message.id,
        refId: ref1.ref_id,
        bindingId: replacementBinding?.binding_id ?? null,
        previousNativeMessageId: queued3Message.id,
        previousRefId: ref2.ref_id,
        previousObject: ref2.object_id,
        newObject: ref1.object_id,
        turnStartSeq: replacement.hit.start.seq,
      }
      evidence.journal.queueCancel = journalTrace(readSessionJournal(home, sessionA), Math.max(0, queued3.hit.event.seq - 1))
      // 换引用重发的 turn 不要求本轮结束：模型可能继续读引用或长回答；随后的 hold 会按
      // 真实业务语义取消在途执行并建立原生占位，不依赖这一轮自然结束。
    }

    // --- C-1：重启前的挂起 + 合成待裁决冲突 -------------------------------
    reporter.step(`${label}：C 重启前（链接会话挂起 + 挂起期间消息 + 待裁决冲突）`)
    const deliverC = await post(DELIVER, {
      requestId: `verify-restart-deliver-${stamp}`,
      sessionId: sessionA,
      label: `${label} 重启核对范围`,
      scope: {
        kind: 'securities',
        label: `${label} 重启核对范围`,
        securities: [scopeSecurity],
        filters: null,
      },
      reference: { source: 'candidate-list', applied: null, securityCount: 1, securities: [scopeSecurity] },
    })
    check(deliverC.status === 200 && deliverC.body?.session?.sessionId === sessionA, `${label}：交付把会话 A 登记为已关联（HTTP ${deliverC.status}）`, { required: true })
    const holdA = await post(HOLD, { sessionId: sessionA, reason: `${label} 冷启动挂起 ${stamp}` })
    check(holdA.status === 200, `${label}：POST /collaboration/hold 成功（HTTP ${holdA.status}）`)
    check(holdA.body?.session?.hold?.state === 'held', `${label}：Core 挂起状态为 held（${holdA.body?.session?.hold?.state}）`)
    check(holdA.body?.native?.held === true, `${label}：Host 原生占位成功（native.held=${holdA.body?.native?.held}，${holdA.body?.native?.reason ?? 'ok'}）`, { required: true })
    const heldOverview = await overviewSession(sessionA, (session) => session.hold?.state === 'held')
    check(heldOverview !== null, `${label}：重启前 overview 显示会话 A 已挂起`)
    const heldMarker = `HELD-${stamp}`
    await ui.sendText(`挂起期间的普通消息 ${heldMarker}`)
    const heldInserted = await waitForJournal(home, sessionA, (events) => {
      const inserted = insertedMessages(events).find(({ message }) => textOfMessage(message).includes(heldMarker))
      return inserted === undefined ? null : inserted
    }, 20_000)
    check(heldInserted.hit !== null, `${label}：挂起期间的消息进入原生 inbox（agent/inbox/spliced）`, { required: true })
    const heldMessageId = heldInserted.hit.message.id
    await sleep(2_500)
    const heldEvents = readSessionJournal(home, sessionA)
    const claimedWhileHeld = userMessages(heldEvents).some((event) => event.data.id === heldMessageId)
    const turnsWhileHeld = turnStarts(heldEvents).filter((event) => event.seq > heldInserted.hit.event.seq)
    check(!claimedWhileHeld && turnsWhileHeld.length === 0, `${label}：挂起期间该消息没有被领取（无 user/message、无新 turn/start）`)

    const conflictSecurity = second
    const synthetic = await insertSyntheticConflict({ dataDir, sessionId: sessionA, securityId: conflictSecurity.securityId, stamp })
    evidence.coldStart.conflict = synthetic
    evidence.notes.push(`待裁决冲突为 synthetic：${synthetic.construction}。真实在途 Agent 写入触发冲突的路径未用真实模型制造（易受轮次时序影响）。`)
    const conflictOverview = await poll(async () => {
      const response = await api(OVERVIEW)
      const conflict = (response.body?.conflicts ?? []).find((entry) => entry.conflictId === synthetic.conflictId)
      const session = (response.body?.sessions ?? []).find((entry) => entry.sessionId === sessionA)
      return conflict !== undefined && session !== undefined && session.pendingConflicts >= 1 ? { conflict, session } : null
    }, 20_000, 250)
    check(conflictOverview !== null, `${label}：重启前 overview 已投影待裁决冲突（${synthetic.conflictId}）`)
    evidence.coldStart.beforeRestart = {
      session: sessionA,
      hold: holdA.body?.session?.hold ?? null,
      native: holdA.body?.native ?? null,
      heldMessageId,
      heldMarker,
      conflictId: synthetic.conflictId,
      conflictState: conflictOverview?.conflict?.state ?? null,
      pendingConflicts: conflictOverview?.session?.pendingConflicts ?? null,
    }
    evidence.journal.held = journalTrace(heldEvents, Math.max(0, heldInserted.hit.event.seq - 1))
    await ui.screenshot('01-before-restart')

    // --- B-1：重启前的原生草稿（含引用 chip，不发送） ---------------------
    reporter.step(`${label}：B 重启前（新会话形成含引用 chip 的原生草稿）`)
    // 先把 A 的右栏保持在打开状态，切到新会话后右栏会直接显示「开始」页与其中的 DailyScreen 卡片。
    const rightBeforeDraft = await openRightWorkbenchRobust()
    // 用宿主原生「新建会话」：A 非空白，因此会真的新建会话；不依赖主区新建分析会话的导航时序。
    const sessionB = await ui.newSession(usedSessions)
    const sessionDId = sessionB.sessionId
    check(sessionDId !== sessionA, `${label}：草稿会话与 A 不同（session=${sessionDId}，点击 ${sessionB.attempts} 次）`, { required: true })
    usedSessions.add(sessionDId)
    evidence.sessions.draft = { sessionId: sessionDId, createdBy: '原生「新建会话」', attempts: sessionB.attempts, rightPaneBefore: rightBeforeDraft }
    const rightD = await openRightWorkbenchRobust()
    check(
      ['already-open', 'auto', 'sidebar-expanded', 'tab-activated', 'guide-entry', 'guide-menu', 'late-open'].includes(rightD),
      `${label}：草稿会话右栏可打开共用工作台（${rightD}）`,
      { required: true },
    )
    const candidateD = await openRightCandidateScoped()
    check(candidateD === 'opened', `${label}：草稿会话右栏可打开个股详情（${candidateD}）`, { required: true })
    const attachedD = await attachReferenceScoped()
    check(typeof attachedD === 'string' && attachedD.includes('@'), `${label}：草稿会话可附上引用形成 chip（${typeof attachedD === 'string' ? attachedD.slice(0, 60) : attachedD}）`, { required: true })
    const draftRefRows = (readCollabDb(dataDir)?.references ?? []).filter((row) => row.session_id === sessionDId)
    check(draftRefRows.length === 1, `${label}：草稿会话固定一条引用（${draftRefRows.length} 条）`, { required: true })
    const draftRef = draftRefRows[0]
    const composerDraft = await ui.composerText()
    check(typeof composerDraft === 'string' && composerDraft.includes('@'), `${label}：composer 显示引用 chip（${String(composerDraft).slice(0, 80)}）`)
    const draftStorageKey = `dsh.conversation.${sessionDId}`
    const draftStorage = await poll(async () => {
      const raw = await ui.evaluate(`localStorage.getItem(${JSON.stringify(draftStorageKey)})`)
      return typeof raw === 'string' && raw.includes(draftRef.ref_id) ? raw : null
    }, 10_000)
    check(draftStorage !== null, `${label}：同 origin localStorage 已保存含引用的原生草稿（${draftStorageKey}）`)
    const draftTextSnapshot = await ui.evaluate(`(() => {
      const raw = localStorage.getItem(${JSON.stringify(draftStorageKey)})
      if (raw === null) return null
      const parsed = JSON.parse(raw)
      return parsed?.draft ?? null
    })()`)
    evidence.references.draft = {
      sessionId: sessionDId,
      refId: draftRef.ref_id,
      object: draftRef.object_json,
      conditions: draftRef.conditions_json,
      label: draftRef.label,
      composerText: composerDraft,
      storageKey: draftStorageKey,
      storageDraft: draftTextSnapshot,
    }
    evidence.sessions.draft.composerText = composerDraft
    await ui.screenshot('02-draft-before-restart')

    // --- 重启宿主：同一 profile、同一端口 ---------------------------------
    reporter.step(`${label}：重启隔离宿主（同一 profile、同一端口 ${port}）`)
    const beforeRestartOverview = await api(OVERVIEW)
    evidence.restart.beforeStop = {
      overviewSessions: (beforeRestartOverview.body?.sessions ?? []).map((session) => ({
        sessionId: session.sessionId,
        hold: session.hold?.state ?? null,
        pendingConflicts: session.pendingConflicts ?? null,
      })),
      conflicts: (beforeRestartOverview.body?.conflicts ?? []).map((conflict) => ({ conflictId: conflict.conflictId, state: conflict.state })),
    }
    const firstShutdown = await shutdownHost(boot1, 'first')
    evidence.restart.firstExit = firstShutdown
    check(firstShutdown.exited, `${label}：首次宿主已退出（code=${firstShutdown.exitCode} signal=${firstShutdown.signalCode}）`)
    check(firstShutdown.workerGone, `${label}：worker 随首次宿主退出（pid ${firstShutdown.workerPid}）`)
    check(firstShutdown.portFree, `${label}：首次宿主退出后端口 ${port} 已释放（重启可复用同一 origin）`)

    const boot2 = await bootHost(port)
    origin = boot2.origin
    cookie = boot2.cookie
    token = boot2.token
    api = apiAt
    post = postAt
    evidence.hosts.second = { origin, hostPid: boot2.session.child.pid ?? null, port }
    check(origin === firstOrigin, `${label}：冷启动宿主复用同一 origin（${firstOrigin} → ${origin}）`, { required: true })
    const status2 = await api(STATUS)
    check(status2.status === 200, `${label}：冷启动后插件路由就绪（HTTP ${status2.status}）`)
    check(path.resolve(status2.body?.isolation?.dataDir ?? '') === dataDir, `${label}：冷启动后数据目录与重启前一致（${status2.body?.isolation?.dataDir}）`)
    const afterRestartOverview = await overviewSession(sessionA, () => true)
    check(afterRestartOverview !== null, `${label}：冷启动后 overview 仍列出会话 A`)
    check(afterRestartOverview?.hold?.state === 'held', `${label}：冷启动后 overview 仍显示会话 A 已挂起（${afterRestartOverview?.hold?.state}）`)
    const persistedConflict = (await api(OVERVIEW)).body?.conflicts?.find((entry) => entry.conflictId === synthetic.conflictId)
    check(persistedConflict?.state === 'pending', `${label}：冷启动后待裁决冲突仍在（${persistedConflict?.state ?? '未找到'}）`)
    evidence.restart.afterStart = {
      origin,
      session: afterRestartOverview,
      conflict: persistedConflict ?? null,
    }

    // 页面刷新（同 origin，带新 token）：B 的草稿与 C 的挂起状态都从宿主重新加载。
    await navigateAfterRestart(origin, token)
    await ui.screenshot('03-after-restart')

    // --- B-2：重启后草稿仍在 → 发送 → 同一 refId 绑定 ---------------------
    reporter.step(`${label}：B 重启后（草稿恢复 → 发送 → 同一 refId 绑定 → 按消息读回）`)
    const reopenedD = await reloadSessionRobust(sessionDId)
    check(reopenedD, `${label}：重启后页面能重新打开草稿会话（${sessionDId}）`, { required: true })
    const restoredDraft = await poll(async () => {
      const text = await ui.composerText()
      return typeof text === 'string' && text.includes('@') ? text : null
    }, 20_000)
    check(restoredDraft !== null, `${label}：重启并刷新后 composer 里的引用 chip 仍在（${restoredDraft === null ? '丢失' : String(restoredDraft).slice(0, 80)}）`, { required: true })
    const restoredStorage = await ui.evaluate(`localStorage.getItem(${JSON.stringify(draftStorageKey)})`)
    check(typeof restoredStorage === 'string' && restoredStorage.includes(draftRef.ref_id), `${label}：重启后同 origin localStorage 草稿仍含同一 refId`)
    await ui.screenshot('04-draft-restored')
    const focus = await ui.focusComposer()
    check(focus !== 'missing', `${label}：重启后原生 composer 可聚焦（${focus}）`)
    const submittedAt = Date.now()
    await ui.pressKey('Enter', 'Enter', 13)
    const cleared = await poll(async () => {
      const text = await ui.composerText()
      return typeof text === 'string' && text.trim() === '' ? true : null
    }, 15_000, 100)
    check(cleared === true, `${label}：重启后发送草稿（composer 清空）`)
    const draftJournal = await waitForJournal(home, sessionDId, (events) => {
      const inserted = insertedMessages(events).find(({ message }) => textOfMessage(message).includes(`ref="${draftRef.ref_id}"`))
      if (inserted === undefined) return null
      const user = userMessages(events).find((event) => event.data.id === inserted.message.id)
      const start = turnStarts(events).find((event) => event.seq > inserted.event.seq)
      return user !== undefined && start !== undefined ? { ...inserted, user, start } : null
    }, 60_000)
    check(draftJournal.hit !== null, `${label}：重启后发送的草稿消息真实入队并被领取`, { required: true })
    const draftMessageText = textOfMessage(draftJournal.hit.message)
    check(draftMessageText.includes(`ref="${draftRef.ref_id}"`), `${label}：消息正文含重启前固定的同一 ref（${draftRef.ref_id}）`)
    const draftBinding = await poll(() => {
      const rows = readCollabDb(dataDir)?.referenceBindings ?? []
      return rows.find((row) => row.session_id === sessionDId && row.native_message_id === draftJournal.hit.message.id) ?? null
    }, 20_000)
    check(draftBinding?.ref_id === draftRef.ref_id, `${label}：重启后 Host 按原生消息绑定同一 refId（${draftBinding?.ref_id}）`)
    check(draftBinding?.native_message_id === draftJournal.hit.message.id, `${label}：绑定行 native_message_id 等于重启后发送的消息 id（${draftJournal.hit.message.id}）`)
    const contextRead = await api(`${CONTEXT}?sessionId=${encodeURIComponent(sessionDId)}&nativeMessageId=${encodeURIComponent(draftJournal.hit.message.id)}`)
    const contextBinding = (contextRead.body?.bindings ?? []).find((entry) => entry.contextRef === draftRef.ref_id)
    check(contextRead.status === 200, `${label}：GET /collaboration/context 按 nativeMessageId 可读（HTTP ${contextRead.status}）`)
    check(contextBinding !== undefined, `${label}：读回该消息的引用绑定（${contextBinding?.contextRef ?? '未找到'}）`)
    const draftObject = parseJson(draftRef.object_json) ?? {}
    const draftConditions = parseJson(draftRef.conditions_json) ?? {}
    check(contextBinding?.reference?.object?.id === draftObject.id, `${label}：读回对象与重启前一致（${contextBinding?.reference?.object?.id} = ${draftObject.id}）`)
    check(stableJson(contextBinding?.reference?.conditions) === stableJson(draftConditions), `${label}：读回条件与重启前一致（${draftConditions.source}）`)
    evidence.references.restored = {
      sessionId: sessionDId,
      refId: draftRef.ref_id,
      nativeMessageId: draftJournal.hit.message.id,
      bindingId: draftBinding?.binding_id ?? null,
      messageText: draftMessageText.slice(0, 400),
      context: contextRead.body,
      submittedAt: new Date(submittedAt).toISOString(),
    }
    evidence.journal.draftAfterRestart = journalTrace(readSessionJournal(home, sessionDId))

    // --- C-2：重启后挂起/冲突面板、显式继续、冲突收尾 ---------------------
    reporter.step(`${label}：C 重启后（挂起状态 → 协作诊断面板 → 显式继续 → 冲突 choose/commit）`)
    const reopenedA = await reloadSessionRobust(sessionA)
    check(reopenedA, `${label}：重启后页面能重新打开会话 A（${sessionA}）`, { required: true })
    await sleep(2_500)
    const coldEvents = readSessionJournal(home, sessionA)
    const coldClaimed = userMessages(coldEvents).some((event) => event.data.id === heldMessageId)
    const coldTurns = turnStarts(coldEvents).filter((event) => event.seq > heldInserted.hit.event.seq)
    check(!coldClaimed && coldTurns.length === 0, `${label}：冷启动后挂起期间的消息仍未被领取（user/message=${coldClaimed}，新 turn/start=${coldTurns.length}）`)
    // 冷启动后的全新页面里右栏状态属于宿主；用独立主区工作台打开协作诊断（同一共用实现）。
    const workbenchSurface = 'main'
    const mainFallback = await ui.openMainWorkbench()
    check(mainFallback === 'open', `${label}：冷启动后独立主区工作台可打开（${mainFallback}）`)
    const panelOpened = await ui.openCollaborationPanel()
    check(panelOpened.state === 'clicked', `${label}：重启后「运行与诊断 → 协作诊断」可打开协作面板（${panelOpened.state}）`)
    const dialogText = await poll(async () => ui.evaluate(`(() => {
      const dialogs = [...document.querySelectorAll('.dailyscreen-workbench dialog[aria-label="协作"]')]
      const open = dialogs.find((dialog) => dialog.open === true)
      const text = open?.innerText ?? ''
      return text.includes('已关联会话') && text.includes(${JSON.stringify(sessionA)}) ? text : null
    })()`), 20_000)
    check(typeof dialogText === 'string', `${label}：协作面板读到冷启动后的 overview（含会话 A）`, { required: true })
    const panelText = typeof dialogText === 'string' ? dialogText : ''
    check(panelText.includes('已挂起'), `${label}：协作面板显示会话 A「已挂起」`)
    check(panelText.includes('待裁决冲突'), `${label}：协作面板渲染「待裁决冲突」区`)
    check(panelText.includes(conflictSecurity.code) || panelText.includes(synthetic.conflictId), `${label}：协作面板列出该冲突对象/编号（${conflictSecurity.code}）`)
    check(panelText.includes('人工新建笔记'), `${label}：协作面板显示冲突的人工请求摘要（人工新建笔记）`)
    evidence.coldStart.panel = {
      sessionId: sessionA,
      surface: workbenchSurface,
      dialogText: panelText.slice(0, 4000),
      conflictVisible: panelText.includes('待裁决冲突') && (panelText.includes(conflictSecurity.code) || panelText.includes(synthetic.conflictId)),
    }
    evidence.screenshots.panelHeld = await ui.screenshot('05-panel-held-after-restart')
    evidence.notes.push('冷启动后的全新页面里，会话右栏状态由宿主重新建立；「运行与诊断 → 协作诊断」按共用工作台的独立主区入口打开（与右栏共用同一实现），面板内容仍读冷启动后的 Cold Start overview。')

    const resumeA = await post(RESUME, { sessionId: sessionA })
    check(resumeA.status === 200, `${label}：POST /collaboration/resume 成功（HTTP ${resumeA.status}）`)
    check(resumeA.body?.session?.hold?.state === 'released', `${label}：Core 挂起状态变为 released（${resumeA.body?.session?.hold?.state}）`)
    check(resumeA.body?.native?.held === false, `${label}：原生占位释放（native.held=${resumeA.body?.native?.held}，${resumeA.body?.native?.reason ?? '无原因'}）`, { required: true })
    const resumedClaim = await waitForJournal(home, sessionA, (events) => {
      const user = userMessages(events).find((event) => event.data.id === heldMessageId)
      if (user === undefined) return null
      const start = turnStarts(events).find((event) => event.seq > heldInserted.hit.event.seq)
      return start === undefined ? null : { user, start }
    }, 60_000)
    check(resumedClaim.hit !== null, `${label}：显式继续后挂起期间的消息被原生领取（user/message + turn/start）`, { required: true })
    evidence.coldStart.afterRestart = {
      session: sessionA,
      resume: resumeA.body,
      claimedMessageId: resumedClaim.hit?.user?.data?.id ?? null,
      claimTurnStartSeq: resumedClaim.hit?.start?.seq ?? null,
    }
    evidence.journal.resumed = journalTrace(readSessionJournal(home, sessionA), Math.max(0, heldInserted.hit.event.seq - 1))

    const choose = await post(CONFLICT, { action: 'choose', conflictId: synthetic.conflictId, choice: 'human' })
    check(choose.status === 200, `${label}：冲突 choose('human') 成功（HTTP ${choose.status} / ${choose.body?.error?.code ?? 'ok'}）`)
    check(choose.body?.conflict?.state === 'human-wins', `${label}：冲突按人工优先收尾（state=${choose.body?.conflict?.state}）`)
    check(choose.body?.receipt?.requestId === synthetic.humanRequestId, `${label}：收尾回执按原人工 requestId 保留（${choose.body?.receipt?.requestId}）`)
    check(choose.body?.conflict?.note !== undefined && String(choose.body?.conflict?.note).includes('人工动作已按最新事实提交'), `${label}：冲突说明记录人工优先已提交（${choose.body?.conflict?.note}）`)
    const commit = await post(CONFLICT, { action: 'commit', conflictId: synthetic.conflictId })
    check(commit.status === 200, `${label}：冲突 commit 成功（HTTP ${commit.status} / ${commit.body?.error?.code ?? 'ok'}）`)
    check(commit.body?.conflict?.state === 'human-wins', `${label}：commit 后冲突仍为 human-wins（${commit.body?.conflict?.state}）`)
    check(commit.body?.receipt?.requestId === synthetic.humanRequestId, `${label}：commit 读回同一人工回执（${commit.body?.receipt?.requestId}）`)
    const resolvedOverview = await api(OVERVIEW)
    const stillActive = (resolvedOverview.body?.conflicts ?? []).some((entry) => entry.conflictId === synthetic.conflictId)
    check(stillActive === false, `${label}：收尾后 overview 的待裁决冲突不再包含该条`)
    evidence.coldStart.conflictOutcome = {
      choose: choose.body,
      commit: commit.body,
      stillActive,
    }
    evidence.uncovered.push('C 的待裁决冲突是 node:sqlite 直插的 synthetic 行（human_fingerprint 留空由 Core 重算）；choose/commit 走 Core 真实命令重放与回执，但“真实在途 Agent 写入触发冲突”的路径未覆盖。')
    evidence.uncovered.push('C 的真实业务落库只核对回执：合成冲突的人工请求是 note.create，commit 后没有在 UI 里核对新笔记内容。')

    reporter.step(`${label}：停止冷启动宿主并核对收尾`)
    const secondShutdown = await shutdownHost(boot2, 'second')
    evidence.restart.secondExit = secondShutdown
    check(secondShutdown.exited, `${label}：冷启动宿主已退出（code=${secondShutdown.exitCode} signal=${secondShutdown.signalCode}）`)
    check(secondShutdown.workerGone, `${label}：worker 随冷启动宿主退出（pid ${secondShutdown.workerPid}）`)
    const noManaged = await waitFor(() => boot2.session.newPids().length === 0, 15_000)
    check(noManaged, `${label}：冷启动宿主退出后没有残留的受管进程`)
  } catch (error) {
    blocked = messageOf(error)
    checks.push({ status: 'blocked', message: blocked })
    console.log(`\n   ⛔ 工单01 重启核对停在这一步：${blocked}`)
    if (firstFailure !== null) console.log(`   第一处失败断言：${firstFailure}`)
  } finally {
    if (ui !== null) {
      try {
        await ui.close()
      } catch (error) {
        console.log(`   ⚠️ 浏览器收尾失败：${messageOf(error)}`)
      }
    }
    // 第二宿主若还活着也要停掉（正常路径已在流程内停过一次）。
    for (const boot of hostBoots) {
      if (!hasExited(boot.session.child)) {
        try {
          const shutdown = await shutdownHost(boot, 'cleanup')
          evidence.notes.push(`收尾停止宿主：${JSON.stringify({ phase: shutdown.phase, exited: shutdown.exited, workerGone: shutdown.workerGone })}`)
        } catch (error) {
          console.log(`   ⚠️ 宿主收尾失败：${messageOf(error)}`)
        }
      }
    }
    if (modelSeeded) {
      try {
        const restore = modelConfig.remove({ home, profileDir, ok: reporter.ok })
        // 模型配置/凭据是否还原是验收事实，不能只 console：写进 checks 与 evidence。
        check(
          restore.restored === true,
          `${label}：模型配置与凭据已恢复（${restore.restored === true ? '补丁原文与 Home 原状均已还原' : restore.reason ?? '原因未知'}）`,
        )
        evidence.model.restore = { restored: restore.restored === true, reason: restore.reason ?? null }
        if (restore.restored !== true) {
          evidence.notes.push(`模型配置未完整还原：${restore.reason ?? '原因未知'}（隔离 Home/Profile 需要手工检查）`)
        }
      } catch (error) {
        console.log(`   ⚠️ 模型配置还原失败：${messageOf(error)}`)
        evidence.notes.push(`模型配置还原失败：${messageOf(error)}（隔离 Home/Profile 需要手工检查）`)
        check(false, `${label}：模型配置与凭据已恢复（还原时异常：${messageOf(error)}）`)
        evidence.model.restore = { restored: false, reason: messageOf(error) }
      }
    }
  }

  evidence.uncovered.push(
    '未覆盖：模型侧 dailyscreen_read kind=context 的真实工具调用；本次只用 GET /collaboration/context 按 nativeMessageId 读回，工具参数解析仍由 tests/collaboration-adapter.test.ts 覆盖。',
    '未覆盖：官方 Electron 窗口中的同一流程；本核对只跑隔离 Web 宿主。',
    '未覆盖：队列「steer」动作与多行队列折叠展开；本轮只核对编辑与删除（单行队列）。',
    '未覆盖：真实宿主重启时原子性（进程内正在写会话文件的瞬间）；本核对在 turn 结束后的静止点重启。',
    '未覆盖：B 的草稿持久化只核对同 origin localStorage；其他浏览器存储形态（IndexedDB）未涉及。',
  )
  if (blocked === null && firstFailure !== null) {
    evidence.notes.push(`本轮仍有失败断言（第一处：${firstFailure}）；已继续收集后续证据。`)
  }
  evidence.blocked = blocked
  evidence.firstFailure = firstFailure
  evidence.finishedAt = new Date().toISOString()
  evidence.checksSummary = checks.reduce((summary, entry) => {
    summary[entry.status] = (summary[entry.status] ?? 0) + 1
    return summary
  }, {})
  const evidenceFile = path.join(evidenceDir, `native-restart-${stamp}.json`)
  writeFileSync(evidenceFile, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
  evidence.evidenceFile = evidenceFile
  console.log(`   工单01 重启恢复核对证据：${evidenceFile}`)
  console.log(`   断言统计：通过 ${evidence.checksSummary.passed ?? 0} / 失败 ${evidence.checksSummary.failed ?? 0} / 阻塞 ${evidence.checksSummary.blocked ?? 0}`)
  if (firstFailure !== null) console.log(`   第一处失败断言：${firstFailure}`)
  if (blocked !== null) console.log(`   阻塞点：${blocked}`)
  return evidence
}

/** 某条原生消息的引用绑定行（只读）。 */
function rowsForMessage(dataDir, sessionId, nativeMessageId) {
  return (readCollabDb(dataDir)?.referenceBindings ?? []).filter((row) =>
    row.session_id === sessionId && row.native_message_id === nativeMessageId)
}

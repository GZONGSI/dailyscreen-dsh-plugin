/**
 * 工单 05（协作/挂起/冲突）的隔离 Web 宿主核对。
 *
 * 三层证据各管一段，互不冒充：
 * 1. **正式 HTTP 入口**：`/collaboration/deliver|hold|resume|conflict|overview|sessions`
 *    的请求/回执、重放与冲突语义。
 * 2. **真实原生 UI（CDP）**：用原生「新建会话」造会话，在 `[data-composer-seat]` 里
 *    `Input.insertText` + `Enter` 发送交付草稿；面板「协作」对话框与三个交付按钮的位置。
 * 3. **宿主自己的持久事实**：Core 的 SQLite（只读）与原生 Session 日志（zstd 多帧）。
 *    本脚本核对时 `/collaboration/session` 投影路由尚不存在，输入/交付与原生消息 id
 *    的对应关系读这两处；该路由后来已补（`GET /collaboration/session?sessionId=`），
 *    新核对可直接用它，不要再伪造不存在的端点。
 *
 * 隔离 profile 没有模型凭据：原生 turn 会真实走到模型请求并以 `MISSING_CREDENTIAL`
 * 失败。这是预期结果，不代表本核对失败；真实的工具调用/冲突裁决在宿主层未覆盖，
 * 在证据里逐条写明，绝不用假回执凑断言。
 *
 * @module lib/collaboration-check
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'

import { requestJson, waitFor } from './isolation.mjs'
import { resetClassificationFilters } from './import-check.mjs'

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)))
const lock = JSON.parse(readFileSync(path.join(root, 'host-lock.json'), 'utf8'))

const API = '/dailyscreen/api'
const OVERVIEW = `${API}/collaboration/overview`
const SESSIONS = `${API}/collaboration/sessions`
const DELIVER = `${API}/collaboration/deliver`
const HOLD = `${API}/collaboration/hold`
const RESUME = `${API}/collaboration/resume`
const CONFLICT = `${API}/collaboration/conflict`

const PANEL_LABEL = 'DailyScreen'
const COMPOSER_SELECTOR = '[data-composer-seat] [data-composer-input="true"]'
const NEW_SESSION_SELECTOR = 'button[aria-label="新建会话"]'
const SESSION_ROW_SELECTOR = '[data-row-key="session:<sessionId>"]'
const COLLAB_DIALOG_SELECTOR = '.dailyscreen-workbench dialog[aria-label="协作"]'
const TOKEN_PATTERN = /dsi_[0-9a-f]{16}/

const BROWSER_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
]

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 轮询到第一个真值并返回（`waitFor` 只回布尔）。 */
async function poll(predicate, timeoutMs, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value !== null && value !== undefined && value !== false && value !== '') return value
    await sleep(intervalMs)
  }
  return null
}

function findBrowser() {
  const found = BROWSER_CANDIDATES.find((candidate) => existsSync(candidate))
  if (found === undefined) throw new Error(`找不到 Edge/Chrome（试过 ${BROWSER_CANDIDATES.join('、')}）`)
  return found
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('没有拿到空闲端口'))))
    })
  })
}

/** 极简 CDP 会话：与 `browser.mjs` 同样的自写实现，另加截图与输入注入。 */
class CdpSession {
  constructor(socket) {
    this.socket = socket
    this.nextId = 0
    this.pending = new Map()
    this.exceptions = []
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)
      if (message.id !== undefined) {
        const settle = this.pending.get(message.id)
        if (settle !== undefined) {
          this.pending.delete(message.id)
          settle(message)
        }
        return
      }
      if (message.method === 'Runtime.exceptionThrown') {
        const details = message.params.exceptionDetails
        this.exceptions.push(details?.exception?.description ?? details?.text)
      }
    })
  }

  send(method, params = {}, sessionId) {
    const id = ++this.nextId
    const payload = { id, method, params }
    if (sessionId !== undefined) payload.sessionId = sessionId
    this.socket.send(JSON.stringify(payload))
    return new Promise((resolve) => this.pending.set(id, resolve))
  }

  close() {
    this.socket.close()
  }
}

/**
 * 原生页面的一轮真实浏览器会话：打开隔离宿主、定位 composer、新建/切换会话、截图。
 * 只操作本次启动的 headless 浏览器与隔离根内的资料目录。
 */
class NativeUi {
  constructor({ devRoot, origin, token, label, evidenceDir, stamp }) {
    this.devRoot = devRoot
    this.origin = origin
    this.token = token
    this.label = label
    this.evidenceDir = evidenceDir
    this.stamp = stamp
    this.browser = null
    this.cdp = null
    this.sessionId = null
    this.profileDir = null
    this.shots = []
  }

  async start() {
    const port = await freePort()
    const browserPath = findBrowser()
    const browserRoot = realpathSync(this.devRoot)
    this.profileDir = mkdtempSync(path.join(browserRoot, 'collab-browser-'))
    this.browser = spawn(
      browserPath,
      [
        '--headless=new',
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${this.profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--disable-background-networking',
        'about:blank',
      ],
      { stdio: 'ignore', windowsHide: true },
    )
    const version = await poll(async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/version`)
        return response.ok ? await response.json() : null
      } catch {
        return null
      }
    }, 30_000)
    if (version === null) throw new Error('浏览器调试端口未就绪')
    const socket = new WebSocket(version.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true })
      socket.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')), { once: true })
    })
    this.cdp = new CdpSession(socket)
    const created = await this.cdp.send('Target.createTarget', { url: `${this.origin}/?token=${this.token}` })
    const targetId = created.result?.targetId
    if (typeof targetId !== 'string') throw new Error('浏览器没有打开隔离宿主页面')
    const attached = await this.cdp.send('Target.attachToTarget', { targetId, flatten: true })
    this.sessionId = attached.result?.sessionId
    if (typeof this.sessionId !== 'string') throw new Error('页面会话未建立')
    await this.cdp.send('Runtime.enable', {}, this.sessionId)
    await this.cdp.send('Page.enable', {}, this.sessionId)
    const ready = await poll(
      () => this.evaluate("document.readyState === 'complete' && document.body !== null && document.body.innerText.length > 50"),
      60_000,
    )
    if (ready !== true) throw new Error('页面没有在 60s 内加载完成')
    await this.dismissOverlays()
    return this
  }

  evaluate(expression) {
    return this.cdp
      .send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, sessionId: this.sessionId }, this.sessionId)
      .then((reply) => {
        if (reply.result?.exceptionDetails !== undefined) {
          throw new Error(`页面表达式失败：${JSON.stringify(reply.result.exceptionDetails).slice(0, 400)}`)
        }
        return reply.result?.result?.value
      })
  }

  bodyText() {
    return this.evaluate('document.body.innerText')
  }

  turnOffSidebarOverlay() {
    return this.pressKey('Escape', 'Escape', 27)
  }

  pressKey(key, code, windowsVirtualKeyCode) {
    return this.cdp
      .send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode, ...(key === 'Enter' ? { text: '\r' } : {}) }, this.sessionId)
      .then(() => this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode }, this.sessionId))
  }

  /** 关掉预览说明与可能弹出的侧栏弹层，留下可聚焦的原生 composer。 */
  async dismissOverlays() {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const clicked = await this.evaluate(`(() => {
        const button = [...document.querySelectorAll('button')].find((el) => ((el.innerText ?? '').trim()) === '继续' && el.getBoundingClientRect().width > 0)
        if (button === undefined) return false
        button.click()
        return true
      })()`)
      if (!clicked) break
      await sleep(900)
    }
    // 窄窗口下侧栏是模态弹层（aria-modal），会抢走 composer 焦点；先按 Escape 收起。
    const overlay = await this.evaluate(`document.querySelector('[data-shortcut-modal="sidebar"]') !== null`)
    if (overlay === true) {
      await this.turnOffSidebarOverlay()
      await sleep(400)
    }
  }

  currentSessionId() {
    return this.evaluate(`document.querySelector('[data-conversation-session]')?.getAttribute('data-conversation-session') ?? null`)
  }

  composerText() {
    return this.evaluate(`document.querySelector(${JSON.stringify(COMPOSER_SELECTOR)})?.innerText ?? null`)
  }

  /** 点原生「新建会话」；返回新出现的原生 session id（必须不在用过集合里）。 */
  async newSession(usedIds) {
    const seen = []
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const clicked = await this.evaluate(`(() => {
        const candidates = [...document.querySelectorAll('button')].filter((el) => (el.getAttribute('aria-label') ?? '') === '新建会话' && el.getBoundingClientRect().width > 0)
        if (candidates.length === 0) return 'missing'
        candidates[0].click()
        return 'clicked'
      })()`)
      if (clicked !== 'clicked') throw new Error(`原生「新建会话」按钮不可点击（${clicked}）`)
      await sleep(900)
      const sessionId = await this.currentSessionId()
      seen.push(sessionId)
      if (typeof sessionId === 'string' && sessionId !== '' && !usedIds.has(sessionId)) {
        const composer = await poll(() => this.evaluate(`document.querySelector(${JSON.stringify(COMPOSER_SELECTOR)}) !== null`), 10_000)
        if (composer !== true) throw new Error(`新会话 ${sessionId} 没有出现原生输入区`)
        return { sessionId, attempts: attempt + 1, seen }
      }
    }
    throw new Error(`连续点击「新建会话」仍得到已用过的会话：${seen.join('、')}`)
  }

  /** 聚焦 `[data-composer-seat]` 内的可编辑元素；优先 element.focus()，失败再用真实鼠标点击。 */
  async focusComposer() {
    const method = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(COMPOSER_SELECTOR)})
      if (el === null) return 'missing'
      el.focus()
      return document.activeElement === el ? 'focus()' : 'focus() rejected'
    })()`)
    if (method === 'focus()') return method
    if (method === 'missing') return method
    const rect = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(COMPOSER_SELECTOR)})
      if (el === null) return null
      const r = el.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })()`)
    if (rect === null) return 'missing'
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 }, this.sessionId)
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 }, this.sessionId)
    await sleep(200)
    const active = await this.evaluate(`document.activeElement === document.querySelector(${JSON.stringify(COMPOSER_SELECTOR)})`)
    return active === true ? 'mouse click' : 'mouse click rejected'
  }

  /** 原生发送：focus → `Input.insertText` → `Enter`（按下/抬起各一次）。 */
  async sendText(text, { expectToken = null } = {}) {
    const focus = await this.focusComposer()
    if (focus === 'missing' || focus === 'focus() rejected' || focus === 'mouse click rejected') {
      throw new Error(`无法聚焦原生 composer（${focus}）`)
    }
    const insertedAt = new Date().toISOString()
    await this.cdp.send('Input.insertText', { text }, this.sessionId)
    await sleep(200)
    const typed = await this.composerText()
    if (typeof typed !== 'string' || typed.trim() === '') {
      throw new Error('Input.insertText 后原生 composer 仍为空')
    }
    if (expectToken !== null && !typed.includes(expectToken)) {
      throw new Error(`原生 composer 里没有输入依据标记 ${expectToken}`)
    }
    const sentAt = Date.now()
    await this.pressKey('Enter', 'Enter', 13)
    const cleared = await poll(async () => (await this.composerText())?.trim() === '', 10_000, 100)
    if (cleared !== true) throw new Error('Enter 之后原生 composer 没有清空（可能没有真正发送）')
    return { focus, typed, insertedAt, sentAt: new Date(sentAt).toISOString(), sentAtMs: sentAt }
  }

  /** 在原生页面里点某个 aria-label 的按钮（可指定必须可见）。 */
  clickByAria(aria) {
    return this.evaluate(`(() => {
      const all = [...document.querySelectorAll('button, [role="button"]')].filter((el) => (el.getAttribute('aria-label') ?? '') === ${JSON.stringify(aria)})
      const visible = all.find((el) => el.getBoundingClientRect().width > 0)
      if (visible === undefined) return all.length === 0 ? 'missing' : 'hidden'
      visible.click()
      return 'clicked'
    })()`)
  }

  async openWorkbench() {
    const mounted = await this.evaluate(`(() => {
      const panel = document.querySelector('.dailyscreen-workbench')
      return panel !== null && panel.getBoundingClientRect().width > 0
    })()`)
    if (mounted === true) return true
    const clicked = await this.evaluate(`(() => {
      const all = [...document.querySelectorAll('*')]
      const entry = all.find((el) => {
        const label = el.getAttribute('aria-label') ?? ''
        const title = el.getAttribute('title') ?? ''
        return (label === ${JSON.stringify(PANEL_LABEL)} || title === ${JSON.stringify(PANEL_LABEL)}) && el.getBoundingClientRect().width > 0
      })
      if (entry === undefined) return 'missing'
      entry.click()
      return 'clicked'
    })()`)
    if (clicked !== 'clicked') return false
    const panel = await poll(
      () => this.evaluate(`document.querySelector('.dailyscreen-workbench .ds-nav [aria-current="page"]') !== null`),
      30_000,
    )
    return panel === true
  }

  /** 只点当前可见页面里的按钮：工作台所有页都保持挂载，隐藏页的同名按钮不算。 */
  clickWorkbenchButton(text) {
    return this.evaluate(`(() => {
      const visible = (el) => el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
      const buttons = [...document.querySelectorAll('.dailyscreen-workbench button')]
      const button = buttons.find((el) => visible(el) && ((el.innerText ?? '').trim()) === ${JSON.stringify(text)})
      if (button === undefined) return 'missing'
      button.click()
      return 'clicked'
    })()`)
  }

  /** 当前可见页面里是否有文本精确匹配的按钮。 */
  hasVisibleWorkbenchButton(text) {
    return this.evaluate(`(() => {
      const visible = (el) => el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
      return [...document.querySelectorAll('.dailyscreen-workbench button')].some((el) => visible(el) && ((el.innerText ?? '').trim()) === ${JSON.stringify(text)})
    })()`)
  }

  clickWorkbenchNav(label) {
    return this.evaluate(`(() => {
      const visible = (el) => el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
      const button = [...document.querySelectorAll('.dailyscreen-workbench .ds-nav button')].find((el) => visible(el) && ((el.innerText ?? '').trim()) === ${JSON.stringify(label)})
      if (button === undefined) return 'missing'
      button.click()
      return 'clicked'
    })()`)
  }

  workbenchText() {
    return this.evaluate(`document.querySelector('.dailyscreen-workbench')?.innerText ?? ''`)
  }

  async reloadSession(sessionId) {
    const hasRows = await this.evaluate(`document.querySelector('[data-row-key^="session:"]') !== null`)
    if (hasRows !== true) {
      const opened = await this.clickByAria('打开侧边栏')
      if (opened === 'missing') throw new Error('侧栏没有打开入口，无法回到目标会话')
      await sleep(700)
    }
    const clicked = await this.evaluate(`(() => {
      const row = document.querySelector(${JSON.stringify('[data-row-key="session:' + sessionId + '"]')})
      if (row === null) return 'missing'
      row.click()
      return 'clicked'
    })()`)
    if (clicked !== 'clicked') throw new Error(`侧栏里找不到会话 ${sessionId} 的行（${clicked}）`)
    const changed = await poll(async () => (await this.currentSessionId()) === sessionId, 10_000)
    if (changed !== true) throw new Error(`点击侧栏后原生会话仍不是 ${sessionId}`)
    return true
  }

  async screenshot(name) {
    const reply = await this.cdp.send('Page.captureScreenshot', { format: 'png' }, this.sessionId)
    const file = path.join(this.evidenceDir, `${this.stamp}-${name}.png`)
    writeFileSync(file, Buffer.from(reply.result.data, 'base64'))
    this.shots.push(file)
    return file
  }

  async close() {
    await this.cdp?.send('Browser.close').catch(() => undefined)
    this.cdp?.close()
    this.cdp = null
    await waitFor(() => this.browser === null || this.browser.exitCode !== null || this.browser.signalCode !== null, 15_000)
    if (this.browser !== null && this.browser.exitCode === null && this.browser.signalCode === null) {
      spawnSync('taskkill', ['/pid', String(this.browser.pid), '/T', '/F'], { stdio: 'ignore' })
      await waitFor(() => this.browser.exitCode !== null || this.browser.signalCode !== null, 15_000)
    }
    if (this.profileDir !== null && existsSync(this.profileDir)) {
      const parent = path.dirname(realpathSync(this.profileDir))
      if (parent === realpathSync(this.devRoot)) await rm(this.profileDir, { recursive: true, maxRetries: 8, retryDelay: 250 })
    }
  }
}

// --- 原生 Session 日志与 Core 持久事实 -------------------------------------

/** 原生 Session 日志是多个 zstd 帧顺序追加的 JSONL；逐帧解开。 */
function decodeSessionJournal(buffer) {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const starts = []
  let index = 0
  while ((index = buffer.indexOf(magic, index)) !== -1) {
    starts.push(index)
    index += 4
  }
  const lines = []
  for (let i = 0; i < starts.length; i += 1) {
    try {
      const chunk = zstdDecompressSync(buffer.subarray(starts[i], starts[i + 1] ?? buffer.length)).toString('utf8')
      for (const line of chunk.split('\n')) {
        if (line.trim() !== '') lines.push(line)
      }
    } catch {
      // 尾部可能正被追加：跳过解不开的帧，下一轮再读。
    }
  }
  return lines
}

function sessionJournalFile(home, sessionId) {
  const sessionRoot = path.join(home, 'sessions')
  if (!existsSync(sessionRoot)) return null
  for (const entry of readdirSync(sessionRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const file = path.join(sessionRoot, entry.name, sessionId, 'session.v4.jsonl.zstd')
    if (existsSync(file)) return file
  }
  return null
}

/** 读原生 Session 日志为事件数组；文件还没落盘时返回 `[]`。 */
function readSessionJournal(home, sessionId) {
  const file = sessionJournalFile(home, sessionId)
  if (file === null) return []
  let buffer
  try {
    buffer = readFileSync(file)
  } catch {
    return []
  }
  const events = []
  for (const line of decodeSessionJournal(buffer)) {
    try {
      const event = JSON.parse(line)
      if (typeof event?.type === 'string') events.push(event)
    } catch {
      // 半行：忽略。
    }
  }
  return events
}

async function waitForJournal(home, sessionId, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let events = []
  while (Date.now() < deadline) {
    events = readSessionJournal(home, sessionId)
    const hit = predicate(events)
    if (hit !== null && hit !== undefined && hit !== false) return { hit, events }
    await sleep(150)
  }
  return { hit: null, events }
}

function inboxInsertions(events) {
  return events.filter((event) => event.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted) && event.data.inserted.length > 0)
}

function turnStarts(events) {
  return events.filter((event) => event.type === 'turn/start')
}

function userMessages(events) {
  return events.filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'user')
}

function turnEnds(events) {
  return events.filter((event) => event.type === 'turn/end')
}

function textOfMessage(message) {
  return (message?.content ?? [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** 原生 turn 的真实结算错误文本（隔离环境应是缺凭据）。 */
function modelFailureOf(events) {
  for (const event of turnEnds(events)) {
    const reason = event.data?.reason
    if (reason?.kind === 'error' && typeof reason.error?.message === 'string') return reason.error.message
    if (typeof reason?.error?.message === 'string') return reason.error.message
  }
  for (const event of events) {
    if (event.type !== 'assistant/attempt') continue
    for (const stream of event.data?.stream ?? []) {
      const failure = stream?.chunk?.reason?.failure
      if (typeof failure?.message === 'string') return failure.message
    }
  }
  return null
}

/** 一小段会话事件顺序（只保留定位本轮行为需要的类型）。 */
function journalTrace(events, sinceSeq = 0) {
  const keep = new Set(['agent/inbox/spliced', 'turn/start', 'user/message', 'step/start', 'step/end', 'turn/end', 'session/title'])
  return events
    .filter((event) => typeof event.seq === 'number' && event.seq >= sinceSeq && keep.has(event.type))
    .map((event) => ({
      seq: event.seq,
      type: event.type,
      time: event.time,
      at: typeof event.time === 'number' ? new Date(event.time).toISOString() : null,
      ...(event.type === 'agent/inbox/spliced'
        ? {
            inserted: (event.data?.inserted ?? []).map((message) => ({ id: message.id, text: textOfMessage(message) })),
            removedCount: event.data?.removedCount ?? 0,
          }
        : {}),
      ...(event.type === 'turn/start' ? { turn: event.data?.turn } : {}),
      ...(event.type === 'user/message' ? { messageId: event.data?.id } : {}),
      ...(event.type === 'turn/end' ? { reason: event.data?.reason?.kind ?? null, error: event.data?.reason?.error?.message ?? null } : {}),
    }))
}

function readCollabDb(dataDir) {
  const file = path.join(dataDir, 'dailyscreen.sqlite3')
  if (!existsSync(file)) return null
  let database
  try {
    database = new DatabaseSync(file, { readOnly: true })
  } catch {
    return null
  }
  try {
    const rows = (table) => {
      try {
        return database.prepare(`SELECT * FROM ${table}`).all()
      } catch {
        return []
      }
    }
    return {
      sessions: rows('collab_sessions'),
      deliveries: rows('collab_deliveries'),
      inputs: rows('collab_inputs'),
      writes: rows('collab_writes'),
      conflicts: rows('collab_conflicts'),
    }
  } finally {
    database.close()
  }
}

async function waitForInputRow(dataDir, deliveryId, timeoutMs = 20_000) {
  return poll(() => {
    const snapshot = readCollabDb(dataDir)
    const row = snapshot?.inputs.find((input) => input.delivery_id === deliveryId)
    return row ?? null
  }, timeoutMs, 150)
}

async function waitForOverviewSession(api, sessionId, predicate = () => true, timeoutMs = 20_000) {
  return poll(async () => {
    const response = await api(OVERVIEW)
    const session = (response.body?.sessions ?? []).find((entry) => entry.sessionId === sessionId)
    return session !== undefined && predicate(session) ? session : null
  }, timeoutMs, 250)
}

// --- 核对主流程 -----------------------------------------------------------

/**
 * 工单 05 的宿主层核对。断言失败不会中断（继续收集证据）；缺少必需前置时抛出并记录阻塞点。
 * @param {{
 *   origin: string, cookie: string, token: string, devRoot: string, label: string,
 *   reporter: { assert(condition: boolean, message: string): boolean },
 *   dataDir: string, home: string, installedRoot: string | null,
 *   classification?: { picks: Array<{ securityId: string, code: string, name: string }> } | null,
 *   skillProbe?: boolean,
 * }} options
 */
export async function verifyCollaboration({
  origin,
  cookie,
  token,
  devRoot,
  label,
  reporter,
  dataDir,
  home,
  installedRoot = null,
  classification = null,
  skillProbe = false,
}) {
  const { assert } = reporter
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const evidenceDir = path.join(root, '.local', 'acceptance', '05')
  mkdirSync(evidenceDir, { recursive: true })
  const startedAt = new Date().toISOString()
  const evidence = {
    ticket: '05',
    kind: 'collaboration-host-verification',
    label,
    command: 'node scripts/isolated-host.mjs verify',
    argv: process.argv.slice(2),
    startedAt,
    host: { origin, dsh: lock.dsh },
    dataDir,
    dshHome: home,
    selectors: {
      nativeNewSession: NEW_SESSION_SELECTOR,
      nativeComposer: COMPOSER_SELECTOR,
      nativeComposerNote: 'composer = [data-composer-seat] 内 data-composer-input="true" 的 contenteditable Lexical 节点',
      nativeSessionIdSource: '[data-conversation-session] 的 data-conversation-session 属性',
      nativeSidebarSessionRow: SESSION_ROW_SELECTOR,
      workbenchEntry: `aria-label="${PANEL_LABEL}" 的侧栏条目`,
      workbenchNav: '.dailyscreen-workbench .ds-nav button',
      collabPanelButton: '页头文本为「协作」的按钮',
      collabDialog: COLLAB_DIALOG_SELECTOR,
      deliverButtons: ['个股详情「交给会话」', '候选批量条「把选中的 N 只交给会话」', '观察页头「把当前观察范围交给会话」'],
    },
    sessions: {},
    deliveries: {},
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
  const api = (route, init) => requestJson(origin, route, init, cookie)
  const post = (route, body) => api(route, { method: 'POST', body: JSON.stringify(body) })
  const mark = (step, detail = {}) => evidence.timings.push({ at: new Date().toISOString(), step, ...detail })

  const usedSessions = new Set()
  let ui = null

  /**
   * 取本轮真实候选：优先用 `exercise()` 传入的归类结果，否则读候选队列。
   * @returns {Promise<Array<{ securityId: string, code: string, name: string }>>}
   */
  const resolveSecurities = async () => {
    const passed = (classification?.picks ?? []).map((pick) => ({
      securityId: pick.securityId,
      code: pick.code,
      name: pick.name,
    }))
    if (passed.length >= 3) return passed
    const queue = await api(`${API}/candidates?limit=1000`)
    return (queue.body?.items ?? [])
      .filter((row) => typeof row?.securityId === 'string' && typeof row?.code === 'string' && typeof row?.name === 'string')
      .slice(0, 5)
      .map((row) => ({ securityId: row.securityId, code: row.code, name: row.name }))
  }

  const deliverBody = ({ sessionId, kind, label: scopeLabel, securities, source, requestId }) => {
    const filters = null
    const scope = { kind, label: scopeLabel, securities, filters }
    return {
      requestId,
      sessionId,
      label: `${scopeLabel}`,
      scope,
      reference: { source, applied: filters, securityCount: securities.length, securities },
    }
  }

  const nowScopeLabel = (suffix) => `verify05 ${suffix} ${stamp}`

  try {
    // --- 前置：随包 SKILL.md 与初始冲突表 ---------------------------------
    if (installedRoot !== null) {
      const skillFile = path.join(installedRoot, 'skills', 'dailyscreen-collaboration', 'SKILL.md')
      let installedSkill = null
      try {
        const raw = readFileSync(skillFile, 'utf8')
        const name = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)?.[1]?.match(/^name:\s*(.+)$/m)?.[1]?.trim() ?? null
        installedSkill = { file: skillFile, exists: true, name, bytes: raw.length }
      } catch {
        installedSkill = { file: skillFile, exists: false }
      }
      evidence.packagedSkill = installedSkill
      check(installedSkill.exists === true, `${label}：安装包内包含 skills/dailyscreen-collaboration/SKILL.md（${skillFile}）`)
      check(installedSkill.name === 'dailyscreen-collaboration', `${label}：随包 SKILL.md 的 frontmatter name 为 dailyscreen-collaboration（${installedSkill.name}）`)
    }

    const overviewBefore = await api(OVERVIEW)
    check(overviewBefore.status === 200, `${label}：协作 overview 可读（HTTP ${overviewBefore.status}）`)
    check((overviewBefore.body?.conflicts ?? []).length === 0, `${label}：初始没有待裁决冲突（${(overviewBefore.body?.conflicts ?? []).length} 条）`)
    check((overviewBefore.body?.writes ?? []).length === 0, `${label}：初始没有在途写入（${(overviewBefore.body?.writes ?? []).length} 条）`)

    const securities = await resolveSecurities()
    check(securities.length >= 3, `${label}：取到至少 3 只本轮真实候选用于交付（${securities.map((item) => item.code).join('/')}）`, { required: true })
    evidence.securities = securities.slice(0, 3)
    const single = securities[0]
    const listSecurities = securities.slice(1, 3)

    // --- 浏览器：原生会话 --------------------------------------------------
    ui = await new NativeUi({ devRoot, origin, token, label, evidenceDir, stamp }).start()
    mark('browser-ready')
    const bootSession = await ui.currentSessionId()
    evidence.bootSessionId = bootSession
    await ui.screenshot('00-native-boot')

    // 会话 A：单只证券交付 + 原生发送。
    const sessionA = await ui.newSession(usedSessions)
    usedSessions.add(sessionA.sessionId)
    evidence.sessions.single = { sessionId: sessionA.sessionId, createdBy: NEW_SESSION_SELECTOR, attempts: sessionA.attempts }
    check(typeof sessionA.sessionId === 'string' && sessionA.sessionId !== '', `${label}：原生「新建会话」得到会话 A（${sessionA.sessionId}，点击 ${sessionA.attempts} 次）`)
    if (sessionA.sessionId === bootSession) {
      evidence.notes.push('启动后本来就是一个空白会话：点「新建会话」沿用了这个空白会话 id（首次真正建会话发生在发送时），会话身份仍由原生 UI 给出。')
    }
    await ui.screenshot('01-session-a')

    const requestA = `verify05-single-${stamp}`
    const bodyA = deliverBody({
      sessionId: sessionA.sessionId,
      kind: 'security',
      label: nowScopeLabel(`个股 ${single.code} ${single.name}`),
      securities: [single],
      source: 'security-detail',
      requestId: requestA,
    })
    const deliverA = await post(DELIVER, bodyA)
    mark('deliver-single', { status: deliverA.status })
    const deliveryA = deliverA.body?.delivery
    check(deliverA.status === 200, `${label}：个股交付登记成功（HTTP ${deliverA.status}）`, { required: true })
    check(typeof deliveryA?.deliveryId === 'string' && deliveryA.deliveryId !== '', `${label}：交付返回 deliveryId（${deliveryA?.deliveryId}）`)
    check(TOKEN_PATTERN.test(deliveryA?.token ?? ''), `${label}：交付 token 匹配 dsi_[0-9a-f]{16}（${deliveryA?.token}）`)
    check(deliveryA?.scope?.kind === 'security' && deliveryA?.scope?.securities?.length === 1, `${label}：交付范围是个股单只（${deliveryA?.scope?.securities?.length} 只）`)
    check(
      deliveryA?.scope?.securities?.[0]?.securityId === single.securityId,
      `${label}：交付范围的证券与提交一致（${deliveryA?.scope?.securities?.[0]?.securityId} = ${single.securityId}）`,
    )
    check(deliveryA?.reference?.securityCount === 1, `${label}：交付 reference.securityCount = 1（${deliveryA?.reference?.securityCount}）`)
    check(deliveryA?.state === 'draft', `${label}：交付初始状态为 draft（${deliveryA?.state}）`)
    check((deliveryA?.draftText ?? '').includes(deliveryA?.token ?? '###'), `${label}：草稿正文包含交付 token`)
    check((deliveryA?.draftText ?? '').includes('范围：个股详情（1 只）'), `${label}：草稿正文含个股范围行`)
    check((deliveryA?.draftText ?? '').includes(single.code), `${label}：草稿正文含证券代码 ${single.code}`)
    evidence.deliveries.single = {
      requestId: requestA,
      deliveryId: deliveryA?.deliveryId,
      token: deliveryA?.token,
      draftText: deliveryA?.draftText,
      state: deliveryA?.state,
      scope: deliveryA?.scope,
      reference: deliveryA?.reference,
    }

    const replayA = await post(DELIVER, bodyA)
    check(replayA.status === 200 && replayA.body?.delivery?.deliveryId === deliveryA?.deliveryId, `${label}：同 requestId 重放返回同一 deliveryId（${replayA.body?.delivery?.deliveryId}）`)
    const conflictA = await post(DELIVER, {
      ...bodyA,
      label: `${bodyA.label} 改过内容`,
      scope: { ...bodyA.scope, label: `${bodyA.scope.label} 改过内容` },
    })
    check(
      conflictA.status === 409 && conflictA.body?.error?.code === 'request-conflict',
      `${label}：同 requestId 换内容返回 409 request-conflict（HTTP ${conflictA.status} / ${conflictA.body?.error?.code}）`,
    )
    mark('deliver-single-replay-conflict', { replay: replayA.status, conflict: conflictA.status })

    const sessionsAfterDeliver = await api(SESSIONS)
    const targetA = (sessionsAfterDeliver.body?.items ?? []).find((item) => item.sessionId === sessionA.sessionId)
    check(targetA?.linked === true, `${label}：/collaboration/sessions 里会话 A 已关联（linked=${targetA?.linked}）`)

    // 原生发送交付草稿：insertText + Enter。
    mark('send-single-start')
    const sendA = await ui.sendText(deliveryA.draftText, { expectToken: deliveryA.token })
    mark('send-single-enter', { sentAt: sendA.sentAt })
    const inputA = await waitForInputRow(dataDir, deliveryA.deliveryId)
    check(inputA !== null, `${label}：原生发送后 Core 出现该交付的输入依据行（inputId ${inputA?.input_id ?? '未出现'}）`, { required: true })
    const overviewA = await waitForOverviewSession(api, sessionA.sessionId, (session) => session.inputCount >= 1)
    check(overviewA?.inputCount === 1 && overviewA?.deliveryCount === 1, `${label}：overview 里会话 A 输入/交付计数为 1（${overviewA?.inputCount}/${overviewA?.deliveryCount}）`)
    const dbA = readCollabDb(dataDir)
    const deliveryRowA = dbA?.deliveries.find((row) => row.delivery_id === deliveryA.deliveryId)
    check(deliveryRowA?.state === 'delegated', `${label}：Core 里交付状态变为 delegated（${deliveryRowA?.state}）`)
    evidence.deliveries.single.state = deliveryRowA?.state ?? deliveryA?.state
    evidence.deliveries.single.createdAt = deliveryRowA?.created_at ?? deliveryA?.createdAt ?? null
    check(
      deliveryRowA?.input_id === inputA?.input_id && deliveryRowA?.native_message_id === inputA?.native_message_id,
      `${label}：交付行绑定到同一 inputId/nativeMessageId`,
    )
    const journalA = await waitForJournal(
      home,
      sessionA.sessionId,
      (events) => {
        const inserted = inboxInsertions(events).find((event) => (event.data.inserted ?? []).some((message) => textOfMessage(message).includes(deliveryA.token)))
        if (inserted === undefined) return null
        const message = inserted.data.inserted.find((entry) => textOfMessage(entry).includes(deliveryA.token))
        const user = userMessages(events).find((event) => event.data.id === message.id)
        if (user === undefined) return null
        const end = turnEnds(events).find((event) => event.seq > user.seq)
        return end === undefined ? null : { inserted, message, user, end }
      },
      20_000,
    )
    check(journalA.hit !== null, `${label}：原生会话日志出现带 token 的 inbox 插入与 user/message`, { required: true })
    check(
      journalA.hit?.message?.id === inputA?.native_message_id,
      `${label}：Core 的 nativeMessageId 与原生消息一致（${inputA?.native_message_id} = ${journalA.hit?.message?.id}）`,
    )
    const failureA = journalA.hit === null
      ? null
      : modelFailureOf(journalA.events.filter((event) =>
        event.seq >= journalA.hit.user.seq && event.seq <= journalA.hit.end.seq))
    check(typeof failureA === 'string' && /no API key|MISSING_CREDENTIAL/i.test(failureA), `${label}：原生 turn 真实到达模型请求并按预期失败（${failureA?.slice(0, 120)}）`)
    evidence.failures = { single: failureA }
    evidence.journal.single = journalTrace(journalA.events)
    evidence.deliveries.single.inputId = inputA?.input_id ?? null
    evidence.deliveries.single.nativeMessageId = inputA?.native_message_id ?? null
    evidence.sessions.single.inputCount = overviewA?.inputCount ?? null
    evidence.timings.push({
      at: sendA.sentAt,
      step: 'deliver-to-input-landed',
      elapsedMs: inputA?.created_at ? Date.parse(String(inputA.created_at)) - sendA.sentAtMs : null,
      inputId: inputA?.input_id ?? null,
      note: '耗时按 Core 的 created_at（UTC ISO 文本）与 Enter 时刻之差；轮询间隔 150ms',
    })

    // 工单 07：真实宿主 Skills 目录与正文加载。动态方法 Skill 的注册内容由
    // `knowledge-integration.mjs` 的真实 Adapter + 真实 worker 探针覆盖；这里用
    // 同一个宿主 Skill 服务上的静态知识 Skill 证明「关联会话目录可见 + 正文可加载」。
    if (skillProbe) {
    mark('skill-catalog-start')
    const catalogText = journalA.events
      .filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'skill-catalog')
      .map((event) => textOfMessage(event.data))
      .join('\n')
    check(catalogText.includes('dailyscreen-knowledge'), `${label}：真实宿主会话目录列出 DailyScreen 知识 Skill`)
    check(catalogText.includes('dailyscreen-collaboration'), `${label}：真实宿主会话目录列出 DailyScreen 协作 Skill`)
    evidence.skillCatalog = {
      hasKnowledge: catalogText.includes('dailyscreen-knowledge'),
      hasCollaboration: catalogText.includes('dailyscreen-collaboration'),
    }
    const sendSkill = await ui.sendText('/dailyscreen-knowledge')
    mark('skill-load-sent', { sentAt: sendSkill.sentAt })
    const loadedSkill = await waitForJournal(
      home,
      sessionA.sessionId,
      (events) => {
        const messages = events
          .filter((event) => event.type === 'user/message')
          .map((event) => textOfMessage(event.data))
        return messages.find((text) => text.includes('<skill_content name="dailyscreen-knowledge"')) ?? null
      },
      20_000,
    )
    check(
      typeof loadedSkill.hit === 'string' && loadedSkill.hit.includes('共享知识与方法'),
      `${label}：真实宿主按 /dailyscreen-knowledge 加载到知识 Skill 正文`,
      { required: true },
    )
    evidence.skillLoad = {
      command: '/dailyscreen-knowledge',
      bytes: typeof loadedSkill.hit === 'string' ? loadedSkill.hit.length : 0,
      loaded: typeof loadedSkill.hit === 'string',
    }
    await poll(
      () => {
        const ends = turnEnds(loadedSkill.events)
        return ends.length > 0 || null
      },
      10_000,
    )
    }

    // --- 挂起 + 面板（挂起态） --------------------------------------------
    mark('hold-request-start', { sessionId: sessionA.sessionId })
    const holdA = await post(HOLD, { sessionId: sessionA.sessionId, reason: `verify05 挂起 ${stamp}` })
    mark('hold-single', { status: holdA.status, native: holdA.body?.native })
    check(holdA.status === 200, `${label}：POST /collaboration/hold 成功（HTTP ${holdA.status}）`)
    check(holdA.body?.session?.hold?.state === 'held', `${label}：Core 挂起状态为 held（${holdA.body?.session?.hold?.state}）`)
    check(holdA.body?.native?.held === true, `${label}：Host 原生占位成功（native.held=${holdA.body?.native?.held}，${holdA.body?.native?.reason ?? 'ok'}）`, { required: true })
    const overviewHeld = await waitForOverviewSession(api, sessionA.sessionId, (session) => session.hold?.state === 'held')
    check(overviewHeld !== null, `${label}：overview 里会话 A 显示为 held`)

    const workbench = await ui.openWorkbench()
    check(workbench, `${label}：侧栏 DailyScreen 条目可打开工作台`)
    const panelButton = await ui.clickWorkbenchButton('协作')
    check(panelButton === 'clicked', `${label}：页头「协作」按钮可点击（${panelButton}）`)
    const dialogOpen = await poll(
      () => ui.evaluate(`document.querySelector(${JSON.stringify(COLLAB_DIALOG_SELECTOR)})?.open === true`),
      10_000,
    )
    check(dialogOpen === true, `${label}：协作对话框打开（dialog[aria-label="协作"]）`)
    // 面板打开后异步读 overview：等真实内容出现再断言，避免把「正在读取协作状态…」当结果。
    const dialogLoadedHeld = await poll(
      () => ui.evaluate(`(() => {
        const dialog = document.querySelector(${JSON.stringify(COLLAB_DIALOG_SELECTOR)})
        const text = dialog?.innerText ?? ''
        return text.includes('已关联会话') && text.includes('${sessionA.sessionId}') ? text : null
      })()`),
      15_000,
    )
    check(typeof dialogLoadedHeld === 'string', `${label}：协作面板读到并渲染了 overview（含会话 A）`)
    const dialogTextHeld = typeof dialogLoadedHeld === 'string'
      ? dialogLoadedHeld
      : await ui.evaluate(`document.querySelector(${JSON.stringify(COLLAB_DIALOG_SELECTOR)})?.innerText ?? ''`)
    check(dialogTextHeld.includes(sessionA.sessionId), `${label}：协作面板列出会话 A（${sessionA.sessionId}）`)
    check(dialogTextHeld.includes('已挂起'), `${label}：协作面板显示会话 A 挂起状态（已挂起）`)
    check(dialogTextHeld.includes('没有待裁决的同对象写入冲突'), `${label}：协作面板冲突区渲染空状态`)
    evidence.screenshots = { panelHeld: await ui.screenshot('02-panel-held') }
    evidence.dialogTextHeld = dialogTextHeld.slice(0, 4000)
    evidence.hold = {
      request: { sessionId: sessionA.sessionId, reason: `verify05 挂起 ${stamp}` },
      core: holdA.body?.session?.hold ?? null,
      native: holdA.body?.native ?? null,
      overview: overviewHeld,
    }
    await ui.clickWorkbenchButton('关闭')

    // 回到会话 A 的原生输入区，发送一条挂起期间的普通消息。
    await ui.reloadSession(sessionA.sessionId)
    mark('back-to-session-a', { sessionId: sessionA.sessionId })
    const heldInputs = (readCollabDb(dataDir)?.inputs ?? []).filter((row) => row.session_id === sessionA.sessionId)
    check(heldInputs.length === 1, `${label}：挂起前会话 A 的输入依据只有 1 条（${heldInputs.length}）`)
    const plainHeld = `verify05 挂起期间普通消息 ${stamp}`
    const sendHeld = await ui.sendText(plainHeld)
    mark('send-held-plain', { sentAt: sendHeld.sentAt })
    const heldInsert = await waitForJournal(
      home,
      sessionA.sessionId,
      (events) => {
        const inserted = inboxInsertions(events).find((event) => (event.data.inserted ?? []).some((message) => textOfMessage(message).includes(plainHeld)))
        return inserted ?? null
      },
      10_000,
    )
    check(heldInsert.hit !== null, `${label}：挂起期间的消息真的进入原生 inbox（agent/inbox/spliced）`)
    const heldMessage = heldInsert.hit?.data?.inserted?.find((message) => textOfMessage(message).includes(plainHeld))
    const firstSeqAfterInsert = heldInsert.hit?.seq ?? 0
    // 等一段时间确认没有被领取（maintenance 占住 driver）。
    await sleep(2500)
    const journalWhileHeld = readSessionJournal(home, sessionA.sessionId)
    const claimedWhileHeld = turnStarts(journalWhileHeld).filter((event) => event.seq > firstSeqAfterInsert)
    check(claimedWhileHeld.length === 0, `${label}：挂起期间该消息没有被领取（无新的 turn/start，${claimedWhileHeld.length} 个）`)
    const inputsWhileHeld = (readCollabDb(dataDir)?.inputs ?? []).filter((row) => row.session_id === sessionA.sessionId)
    check(inputsWhileHeld.length === 1, `${label}：普通消息没有产生新的协作输入依据（仍 ${inputsWhileHeld.length} 条）`)
    const domWhileHeld = await ui.bodyText()
    const queueLikeLines = domWhileHeld.split('\n').filter((line) => /排队|队列|待发送|等待执行|处理中/.test(line))
    evidence.holdQueueDom = {
      nativeMessageId: heldMessage?.id ?? null,
      queueLikeLines,
      inboxSplicedSeq: firstSeqAfterInsert,
      note: queueLikeLines.length === 0
        ? '原生 UI 没有独立的“排队”文案；使用会话日志的 agent/inbox/spliced（无后续 turn/start）作为留在 inbox 的证据'
        : '原生 UI 出现排队相关文案',
    }
    evidence.sessions.single.heldMessageNativeId = heldMessage?.id ?? null
    await ui.screenshot('03-native-held-message')

    // --- 继续：队列被领取 --------------------------------------------------
    const resumeStartedMs = Date.now()
    const resumeA = await post(RESUME, { sessionId: sessionA.sessionId })
    mark('resume-single', { status: resumeA.status, native: resumeA.body?.native })
    check(resumeA.status === 200, `${label}：POST /collaboration/resume 成功（HTTP ${resumeA.status}）`)
    check(resumeA.body?.session?.hold?.state === 'released', `${label}：Core 挂起状态变为 released（${resumeA.body?.session?.hold?.state}）`)
    const claimed = await waitForJournal(
      home,
      sessionA.sessionId,
      (events) => {
        const start = turnStarts(events).find((event) => event.seq > firstSeqAfterInsert)
        const user = userMessages(events).find((event) => event.data.id === heldMessage?.id)
        return start !== undefined && user !== undefined ? { start, user } : null
      },
      20_000,
    )
    check(claimed.hit !== null, `${label}：显式继续后挂起期间的消息被领取（新的 turn/start 与 user/message）`, { required: true })
    const claimElapsed = Date.now() - resumeStartedMs
    evidence.timings.push({
      step: 'resume-to-claim',
      elapsedMs: claimElapsed,
      turnStartSeq: claimed.hit?.start?.seq ?? null,
      note: '从 POST /resume 返回到轮询到该消息的 turn/start 的墙钟耗时',
    })
    const overviewReleased = await waitForOverviewSession(api, sessionA.sessionId, (session) => session.hold?.state === 'released')
    check(overviewReleased !== null, `${label}：overview 里会话 A 显示为 released`)
    // 被领取后是真实 turn；模型请求照旧失败（预期），但领取事件是真实结算。
    const afterClaim = await waitForJournal(home, sessionA.sessionId, (events) => {
      const end = turnEnds(events).find((event) => event.seq > (claimed.hit?.start?.seq ?? 0))
      return end ?? null
    }, 20_000)
    const failureClaimed = modelFailureOf(afterClaim.events)
    check(typeof failureClaimed === 'string' && /no API key|MISSING_CREDENTIAL/i.test(failureClaimed), `${label}：被领取的普通消息也真实到达模型请求并失败（${failureClaimed?.slice(0, 120)}）`)
    evidence.failures.claimed = failureClaimed
    evidence.journal.held = journalTrace(readSessionJournal(home, sessionA.sessionId), Math.max(0, firstSeqAfterInsert - 1))
    evidence.resume = {
      request: { sessionId: sessionA.sessionId },
      core: resumeA.body?.session?.hold ?? null,
      native: resumeA.body?.native ?? null,
      claimElapsedMs: claimElapsed,
      claimTurnStartSeq: claimed.hit?.start?.seq ?? null,
      claimUserMessageId: claimed.hit?.user?.data?.id ?? null,
      queuedMessageId: heldMessage?.id ?? null,
      order: [
        { step: 'hold:core held', at: evidence.hold?.core?.heldAt ?? null },
        { step: 'plain-message:agent/inbox/spliced', seq: firstSeqAfterInsert, at: journalWhileHeld.find((event) => event.seq === firstSeqAfterInsert)?.time ? new Date(journalWhileHeld.find((event) => event.seq === firstSeqAfterInsert).time).toISOString() : null },
        { step: 'resume:core released', at: resumeA.body?.session?.hold?.releasedAt ?? null },
        { step: 'resume:claimed turn/start', seq: claimed.hit?.start?.seq ?? null, at: claimed.hit?.start?.time ? new Date(claimed.hit.start.time).toISOString() : null },
        { step: 'resume:user/message', seq: claimed.hit?.user?.seq ?? null, at: claimed.hit?.user?.time ? new Date(claimed.hit.user.time).toISOString() : null },
      ],
    }
    await ui.screenshot('04-native-resumed')

    // --- 会话 B：列表范围（≥2 只） ----------------------------------------
    const sessionB = await ui.newSession(usedSessions)
    usedSessions.add(sessionB.sessionId)
    evidence.sessions.list = { sessionId: sessionB.sessionId, createdBy: NEW_SESSION_SELECTOR, attempts: sessionB.attempts }
    check(sessionB.sessionId !== sessionA.sessionId, `${label}：第二个原生会话与 A 不同（${sessionB.sessionId}）`)
    const requestB = `verify05-list-${stamp}`
    const bodyB = deliverBody({
      sessionId: sessionB.sessionId,
      kind: 'securities',
      label: nowScopeLabel(`列表 ${listSecurities.length} 只`),
      securities: listSecurities,
      source: 'candidate-list',
      requestId: requestB,
    })
    const deliverB = await post(DELIVER, bodyB)
    mark('deliver-list', { status: deliverB.status })
    const deliveryB = deliverB.body?.delivery
    check(deliverB.status === 200, `${label}：列表交付登记成功（HTTP ${deliverB.status}）`, { required: true })
    check(deliveryB?.token !== deliveryA?.token, `${label}：两次交付使用不同 token（${deliveryB?.token}）`)
    check(TOKEN_PATTERN.test(deliveryB?.token ?? ''), `${label}：列表交付 token 形状正确（${deliveryB?.token}）`)
    check(deliveryB?.scope?.kind === 'securities' && deliveryB?.scope?.securities?.length === listSecurities.length, `${label}：列表交付范围是 ${listSecurities.length} 只（${deliveryB?.scope?.securities?.length}）`)
    check(
      JSON.stringify((deliveryB?.scope?.securities ?? []).map((item) => item.securityId).sort()) ===
        JSON.stringify(listSecurities.map((item) => item.securityId).sort()),
      `${label}：列表交付范围的证券与提交一致`,
    )
    check(deliveryB?.reference?.securityCount === listSecurities.length, `${label}：列表交付 reference.securityCount = ${listSecurities.length}（${deliveryB?.reference?.securityCount}）`)
    check((deliveryB?.draftText ?? '').includes('范围：候选/观察列表（2 只）'), `${label}：列表草稿正文含列表范围行`)
    evidence.deliveries.list = {
      requestId: requestB,
      deliveryId: deliveryB?.deliveryId,
      token: deliveryB?.token,
      draftText: deliveryB?.draftText,
      state: deliveryB?.state,
      scope: deliveryB?.scope,
      reference: deliveryB?.reference,
    }
    const sendB = await ui.sendText(deliveryB.draftText, { expectToken: deliveryB.token })
    mark('send-list-enter', { sentAt: sendB.sentAt })
    const inputB = await waitForInputRow(dataDir, deliveryB.deliveryId)
    check(inputB !== null, `${label}：列表交付的原生发送也绑定到输入依据（inputId ${inputB?.input_id ?? '未出现'}）`, { required: true })
    const overviewB = await waitForOverviewSession(api, sessionB.sessionId, (session) => session.inputCount >= 1)
    check(overviewB?.inputCount === 1 && overviewB?.deliveryCount === 1, `${label}：overview 里会话 B 输入/交付计数为 1（${overviewB?.inputCount}/${overviewB?.deliveryCount}）`)
    const dbB = readCollabDb(dataDir)
    const deliveryRowB = dbB?.deliveries.find((row) => row.delivery_id === deliveryB.deliveryId)
    check(deliveryRowB?.state === 'delegated', `${label}：Core 里列表交付状态为 delegated（${deliveryRowB?.state}）`)
    evidence.deliveries.list.state = deliveryRowB?.state ?? deliveryB?.state
    evidence.sessions.list.inputCount = overviewB?.inputCount ?? null
    const journalB = await waitForJournal(
      home,
      sessionB.sessionId,
      (events) => {
        const inserted = inboxInsertions(events).find((event) => (event.data.inserted ?? []).some((message) => textOfMessage(message).includes(deliveryB.token)))
        if (inserted === undefined) return null
        const message = inserted.data.inserted.find((entry) => textOfMessage(entry).includes(deliveryB.token))
        return { inserted, message }
      },
      20_000,
    )
    check(journalB.hit?.message?.id === inputB?.native_message_id, `${label}：列表交付的 nativeMessageId 与原生消息一致（${inputB?.native_message_id}）`)
    evidence.deliveries.list.inputId = inputB?.input_id ?? null
    evidence.deliveries.list.nativeMessageId = inputB?.native_message_id ?? null
    evidence.journal.list = journalTrace(journalB.events)
    const sessionsAfterB = await api(SESSIONS)
    const targetB = (sessionsAfterB.body?.items ?? []).find((item) => item.sessionId === sessionB.sessionId)
    check(targetB?.linked === true, `${label}：/collaboration/sessions 里会话 B 已关联`)

    // --- 会话 C：未关联会话的普通消息 -------------------------------------
    const sessionC = await ui.newSession(usedSessions)
    usedSessions.add(sessionC.sessionId)
    evidence.sessions.ordinary = { sessionId: sessionC.sessionId, createdBy: NEW_SESSION_SELECTOR, attempts: sessionC.attempts }
    check(sessionC.sessionId !== sessionA.sessionId && sessionC.sessionId !== sessionB.sessionId, `${label}：第三个原生会话未关联（${sessionC.sessionId}）`)
    const plainC = `verify05 未关联普通消息 ${stamp}`
    const sendC = await ui.sendText(plainC)
    mark('send-unlinked-plain', { sentAt: sendC.sentAt })
    const journalC = await waitForJournal(
      home,
      sessionC.sessionId,
      (events) => {
        const inserted = inboxInsertions(events).find((event) => (event.data.inserted ?? []).some((message) => textOfMessage(message).includes(plainC)))
        if (inserted === undefined) return null
        const message = inserted.data.inserted.find((entry) => textOfMessage(entry).includes(plainC))
        const end = turnEnds(events).find((event) => event.seq > inserted.seq)
        return { inserted, message, end }
      },
      25_000,
    )
    check(journalC.hit?.message?.id !== undefined, `${label}：未关联会话的普通消息真的发送并进入原生 turn`)
    check(journalC.hit?.end !== undefined, `${label}：未关联会话的普通消息真实结算（模型请求失败，预期）`)
    const dbC = readCollabDb(dataDir)
    const coreSessionC = dbC?.sessions.find((row) => row.session_id === sessionC.sessionId)
    check(coreSessionC === undefined, `${label}：Core 没有为未关联会话 C 建关联（${coreSessionC ? '意外存在' : '无'}）`)
    const inputsC = (dbC?.inputs ?? []).filter((row) => row.session_id === sessionC.sessionId)
    check(inputsC.length === 0, `${label}：普通消息没有产生协作输入依据（${inputsC.length} 条）`)
    const overviewC = await api(OVERVIEW)
    check((overviewC.body?.sessions ?? []).every((session) => session.sessionId !== sessionC.sessionId), `${label}：overview 不包含未关联会话 C`)
    const deliveryBAfter = (readCollabDb(dataDir)?.deliveries ?? []).find((row) => row.delivery_id === deliveryB.deliveryId)
    check(deliveryBAfter?.state === 'delegated', `${label}：普通消息不影响已有交付 B 的状态（仍 ${deliveryBAfter?.state}）`)
    const projectionRoute = await api(`${API}/collaboration/session?sessionId=${encodeURIComponent(sessionC.sessionId)}`)
    check(projectionRoute.status === 404, `${label}：/collaboration/session 对未关联会话返回 404（HTTP ${projectionRoute.status}，路由未实现）`)
    evidence.notes.push('/collaboration/session 投影路由在 src/host/routes.ts 中不存在；此 404 是“未知路由”，不是 Core 的 session-not-linked。input/nativeMessageId 改用只读 SQLite + 原生 Session 日志核对。')
    evidence.sessions.ordinary.nativeMessageId = journalC.hit?.message?.id ?? null
    evidence.journal.ordinary = journalTrace(journalC.events)

    // --- 冲突：真实工具冲突不可造，只核对空表与未知 id ---------------------
    const overviewConflictFree = await api(OVERVIEW)
    check((overviewConflictFree.body?.conflicts ?? []).length === 0, `${label}：overview 的 conflicts 为空（${(overviewConflictFree.body?.conflicts ?? []).length} 条）`)
    const chooseMissing = await post(CONFLICT, { action: 'choose', conflictId: `missing-${stamp}`, choice: 'agent' })
    check(
      chooseMissing.status === 404 && chooseMissing.body?.error?.code === 'conflict-not-found',
      `${label}：choose 未知冲突返回 404 conflict-not-found（HTTP ${chooseMissing.status} / ${chooseMissing.body?.error?.code}）`,
    )
    const commitMissing = await post(CONFLICT, { action: 'commit', conflictId: `missing-${stamp}` })
    check(
      commitMissing.status === 404 && commitMissing.body?.error?.code === 'conflict-not-found',
      `${label}：commit 未知冲突返回 404 conflict-not-found（HTTP ${commitMissing.status} / ${commitMissing.body?.error?.code}）`,
    )
    evidence.conflict = { choose: { status: chooseMissing.status, code: chooseMissing.body?.error?.code }, commit: { status: commitMissing.status, code: commitMissing.body?.error?.code } }

    // --- 面板：已关联会话/挂起状态与三个交付按钮 ---------------------------
    // 候选页的浏览条件（搜索/当前证券/列表或详情）是持久状态：按正式命令恢复默认，
    // 否则上一轮验收留下的“已处理 + 某只详情”会让列表行不出现。
    await resetClassificationFilters({ origin, cookie })
    const workbenchVisible = await ui.evaluate(`(() => {
      const panel = document.querySelector('.dailyscreen-workbench')
      return panel !== null && panel.getBoundingClientRect().width > 0
    })()`)
    if (workbenchVisible !== true) {
      const reopened = await ui.openWorkbench()
      check(reopened, `${label}：重新打开工作台`)
    }
    const openCollab = await ui.clickWorkbenchButton('协作')
    check(openCollab === 'clicked', `${label}：再次打开协作面板（${openCollab}）`)
    await poll(() => ui.evaluate(`document.querySelector(${JSON.stringify(COLLAB_DIALOG_SELECTOR)})?.open === true`), 10_000)
    const dialogText = await poll(
      () => ui.evaluate(`(() => {
        const text = document.querySelector(${JSON.stringify(COLLAB_DIALOG_SELECTOR)})?.innerText ?? ''
        return text.includes('已关联会话') && text.includes('${sessionA.sessionId}') && text.includes('${sessionB.sessionId}') ? text : null
      })()`),
      15_000,
    )
    check(typeof dialogText === 'string', `${label}：协作面板读到并渲染了 overview（含两个已关联会话）`)
    check(typeof dialogText === 'string' && dialogText.includes(sessionA.sessionId) && dialogText.includes(sessionB.sessionId), `${label}：协作面板列出两个已关联会话`)
    check(typeof dialogText === 'string' && dialogText.includes('已继续'), `${label}：协作面板显示会话 A 的挂起历史（已继续）`)
    check(typeof dialogText === 'string' && dialogText.includes('没有待裁决的同对象写入冲突') && dialogText.includes('没有在途的领域写入'), `${label}：协作面板空状态（冲突与在途写入）`)
    evidence.screenshots.panelFinal = await ui.screenshot('05-panel-overview')
    evidence.dialogTextFinal = typeof dialogText === 'string' ? dialogText.slice(0, 5000) : null
    await ui.clickWorkbenchButton('关闭')

    // 个股详情交付按钮：候选页可能停在列表，也可能停在上一轮的详情视图，两种都兼容。
    const queueNav = await ui.clickWorkbenchNav('候选归类')
    check(queueNav === 'clicked', `${label}：可以切到候选归类（${queueNav}）`)
    const queueView = await poll(
      () => ui.evaluate(`(() => {
        const visible = (el) => el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
        const workbench = document.querySelector('.dailyscreen-workbench')
        const rows = [...workbench.querySelectorAll('[data-candidate-id]')].filter(visible).length
        const back = [...workbench.querySelectorAll('button')].some((el) => visible(el) && ((el.innerText ?? '').trim()) === '返回列表')
        const loading = (workbench.innerText ?? '').includes('正在读取候选队列')
        if (rows > 0) return 'list'
        if (back) return 'detail'
        return loading ? null : null
      })()`),
      30_000,
    )
    check(queueView !== null, `${label}：候选页加载出列表或详情（${queueView}）`)
    let detailButton = 'not-checked'
    if (queueView === 'detail') {
      const detailShown = await poll(() => ui.hasVisibleWorkbenchButton('交给会话'), 15_000)
      detailButton = detailShown === true ? 'present' : 'missing'
      check(detailButton === 'present', `${label}：个股详情有「交给会话」交付按钮`)
      const back = await ui.clickWorkbenchButton('返回列表')
      check(back === 'clicked', `${label}：从个股详情返回候选列表（${back}）`)
    } else if (queueView === 'list') {
      const opened = await ui.evaluate(`(() => {
        const visible = (el) => el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
        const rows = [...document.querySelectorAll('.dailyscreen-workbench [data-candidate-id]')].filter(visible)
        if (rows.length === 0) return 'missing'
        const trigger = rows[0].querySelector('[data-open-candidate]') ?? rows[0]
        trigger.click()
        return 'clicked'
      })()`)
      check(opened === 'clicked', `${label}：可以打开某只候选详情（${opened}）`)
      const detailShown = await poll(() => ui.hasVisibleWorkbenchButton('交给会话'), 15_000)
      detailButton = detailShown === true ? 'present' : 'missing'
      check(detailButton === 'present', `${label}：个股详情有「交给会话」交付按钮`)
      const back = await ui.clickWorkbenchButton('返回列表')
      check(back === 'clicked', `${label}：从个股详情返回候选列表（${back}）`)
    }
    const listRows = await poll(
      () => ui.evaluate(`(() => {
        const visible = (el) => el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
        return [...document.querySelectorAll('.dailyscreen-workbench [data-candidate-id]')].filter(visible).length
      })()`),
      20_000,
    )
    check(listRows > 0, `${label}：候选列表有可勾选的行（${listRows} 行可见）`)

    // 候选批量条交付按钮
    let batchButton = 'not-checked'
    const selected = await ui.evaluate(`(() => {
      const visible = (el) => el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
      const box = [...document.querySelectorAll('.dailyscreen-workbench input[type="checkbox"]')]
        .find((el) => visible(el) && (el.getAttribute('aria-label') ?? '').startsWith('选择 '))
      if (box === undefined) return 'missing'
      box.click()
      return box.getAttribute('aria-label')
    })()`)
    check(typeof selected === 'string' && selected.startsWith('选择 '), `${label}：可以勾选一只候选以显示批量条（${selected}）`)
    const batchShown = await poll(() => ui.hasVisibleWorkbenchButton('把选中的 1 只交给会话'), 10_000)
    batchButton = batchShown === true ? 'present' : 'missing'
    check(batchButton === 'present', `${label}：候选批量条有「把选中的 1 只交给会话」交付按钮`)

    // 观察页头交付按钮
    const observationNav = await ui.clickWorkbenchNav('观察组')
    check(observationNav === 'clicked', `${label}：可以切到观察组（${observationNav}）`)
    await poll(() => ui.evaluate(`document.querySelector('.dailyscreen-workbench [data-observation-list]') !== null`), 30_000)
    const observationShown = await poll(() => ui.hasVisibleWorkbenchButton('把当前观察范围交给会话'), 15_000)
    const observationButton = observationShown === true ? 'present' : 'missing'
    check(observationButton === 'present', `${label}：观察页头有「把当前观察范围交给会话」交付按钮`)
    evidence.deliverButtons = { detail: detailButton, batch: batchButton, observation: observationButton }
    evidence.screenshots.deliverButtons = await ui.screenshot('06-observation-deliver-button')

    check(
      [detailButton, batchButton, observationButton].filter((state) => state === 'present').length >= 2,
      `${label}：至少两个入口存在交付按钮（详情=${detailButton}，批量条=${batchButton}，观察=${observationButton}）`,
    )

    check(ui.cdp.exceptions.length === 0, `${label}：原生页面没有未捕获异常（${ui.cdp.exceptions.join(' | ') || '无'}）`)
  } catch (error) {
    blocked = messageOf(error)
    checks.push({ status: 'blocked', message: blocked })
    console.log(`\n   ⛔ 工单05 协作核对停在这一步：${blocked}`)
    if (firstFailure !== null) console.log(`   第一处失败断言：${firstFailure}`)
  } finally {
    if (ui !== null) {
      try {
        await ui.close()
      } catch (error) {
        console.log(`   ⚠️ 浏览器收尾失败：${messageOf(error)}`)
      }
    }
  }

  // --- 未覆盖项（如实分层） ----------------------------------------------
  evidence.uncovered = [
    '未覆盖：真实模型调用/工具可见性/工具调用。隔离 profile 没有模型 provider；原生 turn 在模型请求处以 MISSING_CREDENTIAL 失败，无法观察 dailyscreen_read/decide/note 的声明与执行。',
    '未覆盖：Agent 工具产生的同对象在途写入与冲突裁决（agent 在途写入 + 人工请求）。宿主层没有真实模型就造不出在途写入；没有伪造回执。冲突仅覆盖 Core/Node 单测与本轮的“空冲突表 + 未知 id 404 + 面板空状态”。',
    '未覆盖：子代理协作（subagent/start 登记、子会话继承父范围）与 Skills 在模型侧的可见性；随包 SKILL.md 只核对安装文件存在与 frontmatter。',
    '/collaboration/session 投影路由不存在；input/nativeMessageId 的对应关系来自只读 SQLite 与原生 Session 日志，不是该 HTTP 端点。',
  ]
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
  const evidenceFile = path.join(evidenceDir, `collaboration-${stamp}.json`)
  writeFileSync(evidenceFile, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
  evidence.evidenceFile = evidenceFile
  console.log(`   工单05 协作核对证据：${evidenceFile}`)
  console.log(`   断言统计：通过 ${evidence.checksSummary.passed ?? 0} / 失败 ${evidence.checksSummary.failed ?? 0} / 阻塞 ${evidence.checksSummary.blocked ?? 0}`)
  if (firstFailure !== null) console.log(`   第一处失败断言：${firstFailure}`)
  if (blocked !== null) {
    console.log(`   阻塞点：${blocked}`)
  }
  return evidence
}

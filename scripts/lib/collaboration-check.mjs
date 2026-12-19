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

import { requestJson, waitFor, hostPageUrl } from './isolation.mjs'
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
const REFERENCE = `${API}/collaboration/reference`
const CONTEXT = `${API}/collaboration/context`
const BLOCKED = `${API}/collaboration/blocked`

const PANEL_LABEL = 'DailyScreen'
const COMPOSER_SELECTOR = '[data-composer-seat] [data-composer-input="true"]'
const NEW_SESSION_SELECTOR = 'button[aria-label="新建会话"]'
const SESSION_ROW_SELECTOR = '[data-row-key="session:<sessionId>"]'
const COLLAB_DIALOG_SELECTOR = '.dailyscreen-workbench dialog[aria-label="协作"]'
const TOKEN_PATTERN = /dsi_[0-9a-f]{16}/
/** 工单 01：右栏页签菜单里的工作台条目文本（plugin tab 标题）。 */
const WORKBENCH_OPEN_ARIA = 'DailyScreen 工作台'
/** 会话右栏里的工作台根元素；`data-dailyscreen-surface` 由共用壳统一提供。 */
const SESSION_WORKBENCH_SELECTOR = '[data-dailyscreen-surface="session"].dailyscreen-workbench'
/** 个股详情「附上引用」按钮（src/client/reference.tsx）。 */
const ATTACH_REFERENCE_ARIA = '附上引用'
/** 模型可见的引用标签；Host 只解析 `ref`。 */
const CONTEXT_TAG_PATTERN = /<dailyscreen-context ref="(dsref_[0-9a-f]{12})" object="([^"]+)" label="([^"]*)"/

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
    const created = await this.cdp.send('Target.createTarget', { url: await hostPageUrl(this.cdp, this.origin, this.token) })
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

  /**
   * 用原生 `@` 补全插入文件引用：输入 `@<query>`，从候选菜单选中文件，核对
   * composer 里出现引用 chip。返回候选、插入结果与当前 composer 文本，供验收记录。
   */
  async insertFileReference(query, expectedLabel, expectedMention) {
    const focus = await this.focusComposer()
    if (focus === 'missing' || focus === 'focus() rejected' || focus === 'mouse click rejected') {
      throw new Error(`无法聚焦原生 composer（${focus}）`)
    }
    await this.cdp.send('Input.insertText', { text: `@${query}` }, this.sessionId)
    const options = await poll(() => this.evaluate(`(() => {
      const list = document.querySelector('[data-trigger-menu] [role="listbox"]')
      if (list === null) return null
      const items = [...list.querySelectorAll('[role="option"]')]
      return items.length === 0 ? null : items.map((el) => ({ text: el.innerText ?? '' }))
    })()`), 20_000)
    if (options === null) throw new Error(`原生 @ 补全没有出现候选（query=${query}）`)
    const picked = await this.evaluate(`(() => {
      const list = document.querySelector('[data-trigger-menu] [role="listbox"]')
      if (list === null) return 'missing'
      const option = [...list.querySelectorAll('[role="option"]')]
        .find((el) => (el.innerText ?? '').includes(${JSON.stringify(expectedLabel)}))
      if (option === undefined) return 'no-match'
      option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
      return 'picked'
    })()`)
    const chip = await poll(() => this.evaluate(`(() => {
      const seat = document.querySelector('[data-composer-seat]')
      if (seat === null) return null
      const chips = [...seat.querySelectorAll('[data-composer-chip]')]
      const chip = chips.find((el) => (el.innerText ?? '').includes(${JSON.stringify(expectedLabel)}))
      return chip === undefined ? null : {
        source: chip.getAttribute('data-composer-chip'),
        text: chip.innerText ?? '',
      }
    })()`), 10_000)
    const composer = await this.composerText()
    return { typed: `@${query}`, mention: expectedMention, options, picked, chip, composer }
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

  /**
   * 打开顶栏「⋯」菜单并点其中一项（工单 02 把「新建分析会话」收进了菜单）。
   * 主区与会话右栏可能各有一个工作台，依次展开所有可见菜单再找目标文案。
   */
  async clickTopbarMenuItem(text) {
    const opened = await this.evaluate(`(() => {
      const triggers = [...document.querySelectorAll('.dailyscreen-workbench .ds-more-trigger')]
        .filter((el) => el.getBoundingClientRect().width > 0)
      if (triggers.length === 0) return 'missing'
      for (const trigger of triggers) {
        if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click()
      }
      return 'opened'
    })()`)
    if (opened !== 'opened') return opened
    const clicked = await poll(async () => {
      const value = await this.evaluate(`(() => {
        const item = [...document.querySelectorAll('.dailyscreen-workbench .ds-more-menu [role="menuitem"]')]
          .find((el) => (el.innerText ?? '').trim() === ${JSON.stringify(text)})
        if (item === undefined) return 'missing'
        if (item.disabled) return 'disabled'
        item.click()
        return 'clicked'
      })()`)
      return value === 'clicked' ? value : null
    }, 5_000, 100)
    return clicked ?? 'missing'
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
      const button = buttons.find((el) => visible(el) && ((el.getAttribute('aria-label') ?? el.innerText ?? '').trim()) === ${JSON.stringify(text)})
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
      const button = [...document.querySelectorAll('.dailyscreen-workbench .ds-nav button')].find((el) => visible(el) && (((el.getAttribute('aria-label') ?? el.innerText ?? '')).trim()) === ${JSON.stringify(label)})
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

  /** 打开独立主区工作台（侧栏 DailyScreen 条目）；右栏开着时不能拿它当主区。 */
  async openMainWorkbench() {
    const surface = await this.evaluate(`(() => {
      const el = document.querySelector('[data-dailyscreen-surface="main"].dailyscreen-workbench')
      return el !== null && el.getBoundingClientRect().width > 0
    })()`)
    if (surface === true) return 'open'
    const clicked = await this.evaluate(`(() => {
      const visible = (el) => el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
      const entry = [...document.querySelectorAll('*')].find((el) => {
        const label = el.getAttribute('aria-label') ?? ''
        const title = el.getAttribute('title') ?? ''
        return (label === '${PANEL_LABEL}' || title === '${PANEL_LABEL}') && visible(el)
      })
      if (entry === undefined) return 'missing'
      entry.click()
      return 'clicked'
    })()`)
    if (clicked !== 'clicked') return clicked
    const ready = await poll(() => this.evaluate(`(() => {
      const el = document.querySelector('[data-dailyscreen-surface="main"].dailyscreen-workbench')
      return el !== null && el.getBoundingClientRect().width > 0
    })()`), 20_000)
    return ready === true ? 'open' : 'hidden'
  }

  /** 会话右栏的「开始」页入口：优先点同级卡片（页签类型自带的 guide 条目），再退回页签菜单。 */
  async openRightWorkbench() {
    // 与工作区文件、新建终端、浏览器同级的 DailyScreen 卡片。
    const guideEntry = await this.evaluate(`(() => {
      const el = document.querySelector('[data-sidebar-right-guide-entry="dailyscreen"]')
      if (el === null || el.getBoundingClientRect().width === 0) return 'missing'
      el.click()
      return 'clicked'
    })()`)
    if (guideEntry === 'clicked') {
      const ready = await poll(() => this.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(SESSION_WORKBENCH_SELECTOR)})
        return el !== null && el.getBoundingClientRect().width > 0
      })()`), 20_000)
      if (ready === true) return 'open'
    }
    // 再试页签菜单里的条目（宿主把已注册页签类型列在右栏工具菜单）。
    const menuItem = await this.evaluate(`(() => {
      const visible = (el) => el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
      const trigger = [...document.querySelectorAll('button, [role="button"]')]
        .find((el) => visible(el) && /更多工具|打开页签|添加页签|页签菜单/.test((el.getAttribute('aria-label') ?? '') + (el.getAttribute('title') ?? '')))
      if (trigger !== undefined) trigger.click()
      const item = [...document.querySelectorAll('[role="menuitem"], button, [role="button"]')]
        .find((el) => visible(el) && ((el.innerText ?? '').trim()) === 'DailyScreen 工作台')
      if (item === undefined) return trigger === undefined ? 'missing' : 'no-item'
      item.click()
      return 'clicked'
    })()`)
    if (menuItem === 'no-item') {
      // 菜单可能稍后才渲染；再等一拍。
      const late = await poll(() => this.evaluate(`(() => {
        const visible = (el) => el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
        const item = [...document.querySelectorAll('[role="menuitem"], button, [role="button"]')]
          .find((el) => visible(el) && ((el.innerText ?? '').trim()) === 'DailyScreen 工作台')
        return item === undefined ? null : 'found'
      })()`), 5_000)
      if (late === 'found') {
        await this.evaluate(`(() => {
          const visible = (el) => el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
          const item = [...document.querySelectorAll('[role="menuitem"], button, [role="button"]')]
            .find((el) => visible(el) && ((el.innerText ?? '').trim()) === 'DailyScreen 工作台')
          item?.click()
          return 'clicked'
        })()`)
      }
    }
    if (menuItem === 'missing') return menuItem
    const ready = await poll(() => this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(SESSION_WORKBENCH_SELECTOR)})
      return el !== null && el.getBoundingClientRect().width > 0
    })()`), 20_000)
    return ready === true ? 'open' : 'hidden'
  }

  /** 在会话右栏工作台切到候选页，并只读打开一只候选详情。 */
  async openRightCandidate(skipCodes = []) {
    const nav = await this.evaluate(`(() => {
      const visible = (el) => el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
      const root = document.querySelector(${JSON.stringify(SESSION_WORKBENCH_SELECTOR)})
      if (root === null) return 'missing'
      const button = [...root.querySelectorAll('.ds-nav button')].find((el) => visible(el) && (((el.getAttribute('aria-label') ?? el.innerText ?? '')).trim()) === '候选归类')
      if (button === undefined) return 'missing'
      button.click()
      return 'clicked'
    })()`)
    if (nav !== 'clicked') return { state: nav }
    // 右栏可以按自身宽度把列表／卡片切换收成单图标。
    await this.evaluate(`(() => {
      const visible = (el) => el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
      const root = document.querySelector(${JSON.stringify(SESSION_WORKBENCH_SELECTOR)})
      if (root === null) return 'missing'
      const button = [...root.querySelectorAll('.ds-candidate-tools button')].find((el) => visible(el)
        && ((el.innerText ?? '').trim() === '列表' || el.getAttribute('aria-label')?.startsWith('切换到列表')))
      if (button === undefined) return 'no-toggle'
      if (button.getAttribute('aria-pressed') === 'true') return 'already-list'
      button.click()
      return 'clicked'
    })()`)
    const ready = await poll(() => this.evaluate(`(() => {
      const root = document.querySelector(${JSON.stringify(SESSION_WORKBENCH_SELECTOR)})
      if (root === null) return null
      const visible = (el) => el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
      const rows = [...root.querySelectorAll('[data-candidate-list] [data-open-candidate]:enabled')].filter(visible)
      const detail = [...root.querySelectorAll('[aria-label="${ATTACH_REFERENCE_ARIA}"]:enabled')].some(visible)
      return rows.length > 0 || detail ? 'ready' : null
    })()`), 30_000)
    if (ready === null) return { state: 'no-rows' }
    const opened = await this.evaluate(`(() => {
      const root = document.querySelector(${JSON.stringify(SESSION_WORKBENCH_SELECTOR)})
      const visible = (el) => el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
      const detail = [...root.querySelectorAll('[aria-label="${ATTACH_REFERENCE_ARIA}"]:enabled')].find(visible)
      const rows = [...root.querySelectorAll('[data-candidate-list] [data-open-candidate]:enabled')].filter(visible)
      if (rows.length === 0) {
        // 已经是详情（例如上次偏好停在卡片）：直接采用当前详情。
        return detail === undefined ? null : 'already-detail'
      }
      const skip = ${JSON.stringify(skipCodes)}
      const trigger = rows.find((el) => !skip.some((code) => (el.closest('tr')?.innerText ?? '').includes(code))) ?? rows[0]
      const rowText = trigger.closest('tr')?.innerText.trim() ?? ''
      trigger.click()
      return rowText
    })()`)
    if (opened === null) return { state: 'missing' }
    const detailShown = await poll(() => this.evaluate(`(() => {
      const root = document.querySelector(${JSON.stringify(SESSION_WORKBENCH_SELECTOR)})
      if (root === null) return false
      const visible = (el) => el.getBoundingClientRect().width > 0 && el.getClientRects().length > 0
      return [...root.querySelectorAll('button')].some((el) => visible(el) && ((el.innerText ?? '').trim()) === '${ATTACH_REFERENCE_ARIA}')
    })()`), 20_000)
    return { state: detailShown === true ? 'opened' : 'no-detail', rowText: opened }
  }

  /** 确认右栏工作台在当前会话可见；切会话回来若被收起，用输入工具行入口重新打开。 */
  async ensureRightWorkbench() {
    const open = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(SESSION_WORKBENCH_SELECTOR)})
      return el !== null && el.getBoundingClientRect().width > 0
    })()`)
    if (open === true) return 'open'
    const opened = await this.openRightWorkbench()
    return opened === 'open' ? 'opened' : opened
  }

  /** 在个股详情点「附上引用」，等原生 composer 真的多出一个引用 chip。 */
  async attachReference() {
    const before = await this.composerText()
    const beforeCount = typeof before === 'string' ? before.split('@').length - 1 : 0
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const clicked = await this.clickByAria(ATTACH_REFERENCE_ARIA)
      if (clicked !== 'clicked') return clicked
      const chip = await poll(async () => {
        const text = await this.composerText()
        if (typeof text !== 'string') return null
        return text.split('@').length - 1 > beforeCount ? text : null
      }, 20_000)
      if (chip !== null) return chip
    }
    return 'missing-chip'
  }

  /** 工作台里点「返回列表」（临时详情 → 列表）。 */
  clickWorkbenchBack() {
    return this.clickWorkbenchButton('返回列表')
  }

  /**
   * 协作总览已从页头移入「运行与诊断」（工单 01 第 8 条）：先开顶栏「⋯」菜单，
   * 再点「运行与诊断」，最后点「协作诊断」并等协作对话框渲染。
   */
  async openCollaborationPanel() {
    const trigger = await this.clickTopbarMenuItem('运行与诊断')
    if (trigger !== 'clicked') return { state: trigger }
    const diagnostics = await poll(() => this.evaluate(`document.querySelector('.dailyscreen-workbench dialog[aria-label="运行与诊断"]')?.open === true`), 5_000)
    if (diagnostics !== true) return { state: 'no-diagnostics' }
    const opened = await this.clickWorkbenchButton('协作诊断')
    if (opened !== 'clicked') return { state: opened }
    const panel = await poll(
      () => this.evaluate(`document.querySelector(${JSON.stringify(COLLAB_DIALOG_SELECTOR)})?.open === true`),
      10_000,
    )
    return { state: panel === true ? 'clicked' : 'no-panel' }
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
      references: rows('collab_references'),
      referenceBindings: rows('collab_reference_bindings'),
    }
  } finally {
    database.close()
  }
}

/** 只读轮询一条原生消息的引用绑定；用于确认入队绑定真的落库。 */
async function waitForReferenceBinding(dataDir, sessionId, refId, timeoutMs = 20_000) {
  return poll(() => {
    const snapshot = readCollabDb(dataDir)
    const row = snapshot?.referenceBindings.find((entry) => entry.session_id === sessionId && entry.ref_id === refId)
    return row ?? null
  }, timeoutMs, 150)
}

/**
 * 在隔离数据目录的 Core 库里删除一条引用（只用于“入队后绑定失败”的场景）。
 * 与 worker 的短事务并存：busy_timeout 等它让出写锁。
 */
function deleteReferenceRow(dataDir, refId) {
  const file = path.join(dataDir, 'dailyscreen.sqlite3')
  const database = new DatabaseSync(file)
  try {
    database.exec('PRAGMA busy_timeout = 5000')
    const result = database.prepare('DELETE FROM collab_references WHERE ref_id = ?').run(refId)
    return Number(result.changes ?? 0)
  } finally {
    database.close()
  }
}

/** 从归类/候选数据里取至少两只本轮真实证券。 */
async function referenceSecurities(origin, cookie, classification) {
  const passed = (classification?.picks ?? []).map((pick) => ({
    securityId: pick.securityId,
    code: pick.code,
    name: pick.name,
  }))
  if (passed.length >= 2) return passed.slice(0, 3)
  const queue = await requestJson(origin, `${API}/candidates?limit=1000`, undefined, cookie)
  return (queue.body?.items ?? [])
    .filter((row) => typeof row?.securityId === 'string' && typeof row?.code === 'string' && typeof row?.name === 'string')
    .slice(0, 5)
    .map((row) => ({ securityId: row.securityId, code: row.code, name: row.name }))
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
      deliverButtons: ['个股详情「交给会话」', '候选批量条「把选中的 N 只交给会话」', '观察列表「范围交给会话」'],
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

    // Research 退役后，旧 DB 方法迁为随包静态 DSH Skill。这里用真实宿主 Skill
    // 目录与正文加载证明：关联会话能看到并加载迁移后的方法 Skill。
    if (skillProbe) {
      mark('skill-catalog-start')
      const catalogText = journalA.events
        .filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'skill-catalog')
        .map((event) => textOfMessage(event.data))
        .join('\n')
      check(catalogText.includes('dailyscreen-method-selection-review'), `${label}：真实宿主会话目录列出综合研究方法`)
      check(catalogText.includes('dailyscreen-collaboration'), `${label}：真实宿主会话目录列出 DailyScreen 协作 Skill`)
      evidence.skillCatalog = {
        hasMethod: catalogText.includes('dailyscreen-method-selection-review'),
        hasCollaboration: catalogText.includes('dailyscreen-collaboration'),
      }
      const sendSkill = await ui.sendText('/dailyscreen-method-selection-review')
      mark('skill-load-sent', { sentAt: sendSkill.sentAt })
      const loadedSkill = await waitForJournal(
        home,
        sessionA.sessionId,
        (events) => {
          const messages = events
            .filter((event) => event.type === 'user/message')
            .map((event) => textOfMessage(event.data))
          return messages.find((text) => text.includes('<skill_content name="dailyscreen-method-selection-review"')) ?? null
        },
        20_000,
      )
      check(
        typeof loadedSkill.hit === 'string' && loadedSkill.hit.includes('个人选股与观察体系综合研究'),
        `${label}：真实宿主按 /dailyscreen-method-selection-review 加载到方法 Skill 正文`,
        { required: true },
      )
      evidence.skillLoad = {
        command: '/dailyscreen-method-selection-review',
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
    const panelOpened = await ui.openCollaborationPanel()
    check(panelOpened.state === 'clicked', `${label}：运行与诊断里的「协作诊断」可打开协作面板（${panelOpened.state}）`)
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
        return end === undefined ? null : { inserted, message, end }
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
    const openCollab = await ui.openCollaborationPanel()
    check(openCollab.state === 'clicked', `${label}：再次从运行与诊断打开协作面板（${openCollab.state}）`)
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
    const detailDeliverVisible = async () => {
      await ui.evaluate(`(() => {
        const menu = [...document.querySelectorAll('.ds-security-detail .ds-stock-detail-menu')]
          .find(el => el.getClientRects().length > 0)
        if (menu && !menu.open) menu.querySelector('summary')?.click()
      })()`)
      return ui.hasVisibleWorkbenchButton('交给会话')
    }
    let detailButton = 'not-checked'
    if (queueView === 'detail') {
      const detailShown = await poll(detailDeliverVisible, 15_000)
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
      const detailShown = await poll(detailDeliverVisible, 15_000)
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
    const observationNav = await ui.clickWorkbenchNav('自选观察')
    check(observationNav === 'clicked', `${label}：可以切到观察组（${observationNav}）`)
    await poll(() => ui.evaluate(`document.querySelector('.dailyscreen-workbench [data-observation-list]') !== null`), 30_000)
    const observationShown = await poll(() => ui.hasVisibleWorkbenchButton('范围交给会话'), 15_000)
    const observationButton = observationShown === true ? 'present' : 'missing'
    check(observationButton === 'present', `${label}：观察列表有「范围交给会话」交付按钮`)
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

// --- 工单 01：原生页面对象引用核对 ----------------------------------------

/**
 * 工单 01 的宿主层核对：插入时固定引用、原生 chip、序列化失败保留草稿、
 * 入队后按原生消息绑定、只读引用不授权写入、绑定失败的诊断与继续执行。
 *
 * 与工单 05 一样分三层：正式 HTTP 入口、真实原生 UI（CDP）、宿主持久事实
 * （Core SQLite 与原生 Session 日志）。隔离 profile 没有模型凭据，turn 会在
 * 模型请求处失败；绑定发生在模型请求之前，因此不影响本核对的断言。
 *
 * @param {{
 *   origin: string, cookie: string, token: string, devRoot: string, label: string,
 *   reporter: { assert(condition: boolean, message: string): boolean },
 *   dataDir: string, home: string,
 *   classification?: { picks: Array<{ securityId: string, code: string, name: string }> } | null,
 * }} options
 */
export async function verifyNativeReference({
  origin,
  cookie,
  token,
  devRoot,
  label,
  reporter,
  dataDir,
  home,
  classification = null,
}) {
  const { assert } = reporter
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const evidenceDir = path.join(root, '.local', 'acceptance', '01')
  mkdirSync(evidenceDir, { recursive: true })
  const evidence = {
    ticket: '01',
    kind: 'native-reference-host-verification',
    label,
    command: 'node scripts/isolated-host.mjs verify',
    startedAt: new Date().toISOString(),
    host: { origin, dsh: lock.dsh },
    dataDir,
    dshHome: home,
    selectors: {
      workbenchOpen: `aria-label="${WORKBENCH_OPEN_ARIA}"`,
      sessionWorkbench: SESSION_WORKBENCH_SELECTOR,
      attachReference: `aria-label="${ATTACH_REFERENCE_ARIA}"`,
      composer: COMPOSER_SELECTOR,
      contextTag: '<dailyscreen-context ref="dsref_..." object="security:<id>" label="..." />',
      contextIssueSource: 'GET /collaboration/blocked → contextIssues',
    },
    sessions: {},
    references: {},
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
  const api = (route, init) => requestJson(origin, route, init, cookie)
  const post = (route, body) => api(route, { method: 'POST', body: JSON.stringify(body) })
  const mark = (stepName, detail = {}) => evidence.timings.push({ at: new Date().toISOString(), step: stepName, ...detail })
  const usedSessions = new Set()
  let ui = null

  try {
    const securities = await referenceSecurities(origin, cookie, classification)
    check(securities.length >= 2, `${label}：取到至少 2 只本轮真实证券用于引用核对（${securities.map((item) => item.code).join('/')}）`, { required: true })
    const first = securities[0]
    const second = securities[1]
    evidence.securities = securities.slice(0, 3)

    ui = await new NativeUi({ devRoot, origin, token, label, evidenceDir, stamp }).start()
    mark('browser-ready')
    await ui.screenshot('00-native-boot')

    // --- 会话 A：独立主区新建分析会话 → 右栏工作台 → 从个股详情附引用 ---------
    // 空白会话的原生页头不渲染 utilities 槽（hideChrome），所以主入口是从独立主区
    // 「新建分析会话」：创建/复用空白会话、导航并自动打开右栏工作台。
    const mainOpened = await ui.openMainWorkbench()
    check(mainOpened === 'open', `${label}：侧栏 DailyScreen 条目可打开独立主区工作台（${mainOpened}）`)
    const bootSessionId = await ui.currentSessionId()
    const started = await ui.clickTopbarMenuItem('新建分析会话')
    check(started === 'clicked', `${label}：独立主区「新建分析会话」可点击（${started}）`)
    const sessionAId = await poll(async () => {
      const surface = await ui.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(SESSION_WORKBENCH_SELECTOR)})
        return el !== null && el.getBoundingClientRect().width > 0
      })()`)
      const current = await ui.currentSessionId()
      return surface === true && typeof current === 'string' && current !== '' ? current : null
    }, 30_000)
    check(sessionAId !== null, `${label}：新建分析会话后右栏自动出现共用工作台（session=${sessionAId}）`, { required: true })
    const sessionA = { sessionId: sessionAId }
    usedSessions.add(sessionA.sessionId)
    evidence.sessions.single = { sessionId: sessionA.sessionId, createdFrom: 'main-workbench 新建分析会话', bootSessionId }
    evidence.screenshots.rightWorkbench = await ui.screenshot('01-right-workbench')

    const candidateA = await ui.openRightCandidate()
    check(candidateA.state === 'opened', `${label}：右栏工作台可临时打开个股详情（${candidateA.state}）`)
    mark('candidate-detail', { row: candidateA.rowText ?? null })

    const attached = await ui.attachReference()
    check(typeof attached === 'string' && attached.includes('@'), `${label}：个股详情可把引用插入原生输入（chip=${typeof attached === 'string' ? attached.slice(0, 60) : attached}）`, { required: true })
    evidence.screenshots.chip = await ui.screenshot('02-reference-chip')

    // 同一会话同一对象再插一次：复用同一个 refId（同一引用可重复采用）。
    const attachedAgain = await ui.attachReference()
    check(typeof attachedAgain === 'string', `${label}：同一引用可在会话内再次采用（${typeof attachedAgain === 'string' ? 'chip' : attachedAgain}）`)
    const refsAfterAttach = readCollabDb(dataDir)?.references.filter((row) => row.session_id === sessionA.sessionId) ?? []
    check(refsAfterAttach.length === 1, `${label}：同一会话同一对象只固定一条引用（${refsAfterAttach.length} 条）`)
    const refRow = refsAfterAttach[0]
    check(typeof refRow?.ref_id === 'string' && /^dsref_[0-9a-f]{12}$/.test(refRow.ref_id), `${label}：引用 id 形状为 dsref_ + 12 位十六进制（${refRow?.ref_id}）`)
    evidence.references.fixed = {
      refId: refRow?.ref_id ?? null,
      object: refRow?.object_json ?? null,
      conditions: refRow?.conditions_json ?? null,
      label: refRow?.label ?? null,
      createdAt: refRow?.created_at ?? null,
    }

    // 正式 HTTP：用落库的同一对象与条件再插入，返回同一个 refId（幂等）。
    const objectJson = JSON.parse(String(refRow?.object_json ?? '{}'))
    const conditionsJson = JSON.parse(String(refRow?.conditions_json ?? '{}'))
    const fixAgain = await post(REFERENCE, {
      sessionId: sessionA.sessionId,
      object: objectJson,
      conditions: conditionsJson,
      label: refRow?.label,
    })
    check(fixAgain.status === 200, `${label}：POST /collaboration/reference 成功（HTTP ${fixAgain.status}）`)
    check(fixAgain.body?.reference?.refId === refRow?.ref_id, `${label}：同会话同对象同条件复用同一 refId（${fixAgain.body?.reference?.refId}）`)
    check(
      typeof fixAgain.body?.serialized === 'string' && fixAgain.body.serialized.includes(`ref="${refRow?.ref_id}"`) && fixAgain.body.serialized.includes('object="'),
      `${label}：插入结果带模型可见序列化文本（${String(fixAgain.body?.serialized).slice(0, 100)}）`,
    )
    const readReference = await api(`${REFERENCE}?refId=${encodeURIComponent(String(refRow?.ref_id))}`)
    check(readReference.status === 200 && readReference.body?.reference?.object?.id === objectJson.id, `${label}：GET /collaboration/reference 按 refId 读回对象（HTTP ${readReference.status}）`)
    const missingReference = await api(`${REFERENCE}?refId=dsref_ffffffffffff`)
    check(missingReference.status === 404 && missingReference.body?.error?.code === 'context-unavailable', `${label}：未知 refId 返回 404 context-unavailable（HTTP ${missingReference.status} / ${missingReference.body?.error?.code}）`)
    mark('reference-api', { fix: fixAgain.status, read: readReference.status, missing: missingReference.status })

    // --- 序列化失败：宿主必须保留草稿，不发消息 ----------------------------
    const beforeFailInsertions = inboxInsertions(readSessionJournal(home, sessionA.sessionId)).length
    await ui.evaluate(`(() => {
      if (window.__dsOriginalFetch === undefined) window.__dsOriginalFetch = window.fetch
      window.fetch = (input, init) => {
        const url = typeof input === 'string' ? input : (input && input.url) || ''
        if (url.includes('/collaboration/reference?refId=')) {
          return Promise.resolve(new Response(JSON.stringify({ error: { code: 'context-unavailable', message: '模拟：引用序列化失败' } }), { status: 404, headers: { 'content-type': 'application/json' } }))
        }
        return window.__dsOriginalFetch(input, init)
      }
      return 'patched'
    })()`)
    await ui.focusComposer()
    await ui.pressKey('Enter', 'Enter', 13)
    const failureNotice = await poll(async () => {
      const text = await ui.bodyText()
      return text.includes('引用不可用') ? text : null
    }, 15_000)
    check(failureNotice !== null, `${label}：序列化失败在输入区给出可读原因（引用不可用）`)
    const draftAfterFailure = await ui.composerText()
    check(typeof draftAfterFailure === 'string' && draftAfterFailure.includes('@'), `${label}：序列化失败后引用草稿被保留（${String(draftAfterFailure).slice(0, 60)}）`)
    const afterFailInsertions = inboxInsertions(readSessionJournal(home, sessionA.sessionId)).length
    check(afterFailInsertions === beforeFailInsertions, `${label}：序列化失败时没有消息入队（${beforeFailInsertions} → ${afterFailInsertions}）`)
    await ui.evaluate(`(() => { if (window.__dsOriginalFetch !== undefined) { window.fetch = window.__dsOriginalFetch; delete window.__dsOriginalFetch } return 'restored' })()`)

    // --- 正常发送：按原生消息绑定引用 ---------------------------------------
    const question = `这只股票值得继续观察吗？${stamp}`
    const sent = await ui.sendText(question)
    mark('send-with-reference', { sentAt: sent.sentAt })
    const journalA = await waitForJournal(
      home,
      sessionA.sessionId,
      (events) => {
        const inserted = inboxInsertions(events).find((event) =>
          (event.data.inserted ?? []).some((message) => CONTEXT_TAG_PATTERN.test(textOfMessage(message))))
        if (inserted === undefined) return null
        const message = inserted.data.inserted.find((entry) => CONTEXT_TAG_PATTERN.test(textOfMessage(entry)))
        const user = userMessages(events).find((event) => event.data.id === message.id)
        if (user === undefined) return null
        const start = turnStarts(events).find((event) => event.seq > inserted.seq)
        const end = start === undefined ? undefined : turnEnds(events).find((event) => event.seq > start.seq)
        return start && end ? { inserted, message, user, start, end } : null
      },
      25_000,
    )
    check(journalA.hit !== null, `${label}：带引用的原生消息入队并被领取（inbox + turn/start）`, { required: true })
    if (journalA.hit !== null) {
      const messageText = textOfMessage(journalA.hit.message)
      const tagMatch = CONTEXT_TAG_PATTERN.exec(messageText)
      check(tagMatch !== null, `${label}：模型可见正文含引用标签（${messageText.slice(0, 160)}）`)
      check(tagMatch?.[1] === refRow?.ref_id, `${label}：正文里的 ref 与插入时固定的一致（${tagMatch?.[1]} = ${refRow?.ref_id}）`)
      check(tagMatch?.[2] === `security:${objectJson.id}`, `${label}：正文标签的对象与插入时一致（${tagMatch?.[2]}）`)
      const bindingRow = await waitForReferenceBinding(dataDir, sessionA.sessionId, String(refRow?.ref_id))
      check(bindingRow !== null, `${label}：Core 按 (session, nativeMessageId, ref) 绑定引用（${bindingRow?.binding_id}）`)
      check(bindingRow?.native_message_id === journalA.hit.message.id, `${label}：绑定的原生消息 id 与日志一致（${bindingRow?.native_message_id} = ${journalA.hit.message.id}）`)
      const messageBindings = (readCollabDb(dataDir)?.referenceBindings ?? [])
        .filter((row) => row.session_id === sessionA.sessionId && row.native_message_id === journalA.hit.message.id)
      check(messageBindings.length === 1, `${label}：正文里重复采用同一引用只产生一条绑定（${messageBindings.length} 条）`)
      evidence.references.binding = {
        nativeMessageId: journalA.hit.message.id,
        refId: refRow?.ref_id ?? null,
        bindingId: bindingRow?.binding_id ?? null,
        messageText: messageText.slice(0, 400),
      }
    }
    // 真实 turn 会走到模型请求并以预期方式失败：证明会话继续，没有被引用阻断。
    const failureA = journalA.hit === null ? null : modelFailureOf(journalA.events.filter((event) =>
      event.seq >= journalA.hit.user.seq && event.seq <= journalA.hit.end.seq))
    check(typeof failureA === 'string' && /no API key|MISSING_CREDENTIAL/i.test(failureA), `${label}：引用没有阻断原生 turn（按预期到达模型请求：${String(failureA).slice(0, 80)}）`)
    evidence.journal.send = journalTrace(journalA.events)

    // 切会话再回来：原生草稿（含引用 chip）由宿主恢复，不是页面内状态。
    // 会话 A 已经发送过消息（非空白），此时原生「新建会话」才会真的建新会话。
    const attachedForDraft = await ui.attachReference()
    check(typeof attachedForDraft === 'string', `${label}：切会话前再次采用同一引用形成草稿（${typeof attachedForDraft === 'string' ? 'chip' : attachedForDraft}）`)
    const sessionB = await ui.newSession(usedSessions)
    usedSessions.add(sessionB.sessionId)
    evidence.sessions.switch = { from: sessionA.sessionId, to: sessionB.sessionId }
    await ui.reloadSession(sessionA.sessionId)
    const restoredDraft = await poll(async () => {
      const text = await ui.composerText()
      return typeof text === 'string' && text.includes('@') ? text : null
    }, 15_000)
    check(restoredDraft !== null, `${label}：切到另一会话再回来，草稿里的引用仍在（${restoredDraft === null ? '丢失' : '恢复'}）`)

    // --- 一步两个不同引用：恢复的草稿 + 另一只证券 ---------------------------
    const rightAfterSwitch = await ui.ensureRightWorkbench()
    check(rightAfterSwitch === 'open' || rightAfterSwitch === 'opened', `${label}：切回会话后右栏工作台仍可用（${rightAfterSwitch}）`)
    const firstCode = JSON.parse(String(refRow?.object_json ?? '{}')).code ?? first.code
    const refsBefore = new Set((readCollabDb(dataDir)?.references ?? [])
      .filter((row) => row.session_id === sessionA.sessionId).map((row) => row.ref_id))
    const candidateB = await ui.openRightCandidate([firstCode])
    check(candidateB.state === 'opened', `${label}：打开第二只候选详情（${candidateB.state}）`)
    const attachedSecond = await ui.attachReference()
    check(typeof attachedSecond === 'string', `${label}：第二只证券的引用进入同一条草稿（${typeof attachedSecond === 'string' ? 'chip' : attachedSecond}）`)
    const refsNow = (readCollabDb(dataDir)?.references ?? []).filter((row) => row.session_id === sessionA.sessionId)
    const refB = refsNow.find((row) => !refsBefore.has(row.ref_id))
    check(refB !== undefined, `${label}：第二只证券固定出第二条引用（${refB?.ref_id ?? '无'}）`)
    const secondQuestion = `这两只相比如何？${stamp}`
    await ui.sendText(secondQuestion)
    const journalMulti = await waitForJournal(
      home,
      sessionA.sessionId,
      (events) => {
        // user/message 出现即表示已领取；turn/start 可能在它之前（与第一条消息相同），
        // 不再拿 seq 先后判断领取，只看正文里的不同引用数。
        const messages = userMessages(events)
          .filter((event) => contextRefIdsOf(textOfMessage(event.data)).length >= 2)
        const last = messages.at(-1)
        return last === undefined ? null : { last }
      },
      25_000,
    )
    check(journalMulti.hit !== null, `${label}：同一步两个不同引用进入同一条消息并被领取`, { required: true })
    if (journalMulti.hit !== null) {
      const refs = contextRefIdsOf(textOfMessage(journalMulti.hit.last.data))
      const rows = (readCollabDb(dataDir)?.referenceBindings ?? [])
        .filter((row) => row.session_id === sessionA.sessionId && row.native_message_id === journalMulti.hit.last.data.id)
      check(refs.length === 2, `${label}：消息正文含两个不同 ref（${refs.join('、')}）`)
      check(rows.length === 2, `${label}：两条引用都绑到同一原生消息（${rows.length} 条）`)
      evidence.references.multi = { messageId: journalMulti.hit.last.data.id, refs, bindings: rows.map((row) => row.binding_id) }
    }

    // --- 入队后只读绑定失败：会话继续，读取工具给 context-unavailable --------
    // 继续在会话 A 里做：引用绑定失败的语义与哪个会话无关，避免再受“新建分析会话”
    // 复用已挂载空白会话时的自动打开时序影响（该路径已由会话 A 的创建覆盖）。
    const rightForFailure = await ui.ensureRightWorkbench()
    check(rightForFailure === 'open' || rightForFailure === 'opened', `${label}：绑定失败核对前右栏工作台可用（${rightForFailure}）`)
    const candidateForFailure = await ui.openRightCandidate([first.code, second.code])
    check(candidateForFailure.state === 'opened', `${label}：绑定失败核对可打开个股详情（${candidateForFailure.state}）`)
    const attachedC = await ui.attachReference()
    check(typeof attachedC === 'string', `${label}：绑定失败核对可附引用（${typeof attachedC === 'string' ? 'chip' : attachedC}）`)
    // 发送时把序列化结果换成一条不存在的 ref：入队成功、绑定失败（模拟引用已失效）。
    await ui.evaluate(`(() => {
      if (window.__dsOriginalFetch === undefined) window.__dsOriginalFetch = window.fetch
      window.fetch = (input, init) => {
        const url = typeof input === 'string' ? input : (input && input.url) || ''
        if (url.includes('/collaboration/reference?refId=')) {
          const payload = {
            reference: { refId: 'dsref_ffffffffffff', sessionId: '${sessionA.sessionId}', object: { kind: 'security', id: '000000.SZ', code: '000000', name: '已失效引用' }, conditions: { source: 'security-detail', filters: null, groupId: null }, label: '已失效引用 000000.SZ', fixedAt: '2026-11-25T00:00:00.000Z' },
            serialized: '<dailyscreen-context ref="dsref_ffffffffffff" object="security:000000.SZ" label="已失效引用 000000.SZ" />',
          }
          return Promise.resolve(new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } }))
        }
        return window.__dsOriginalFetch(input, init)
      }
      return 'patched'
    })()`)
    const sentC = await ui.sendText(`引用失效时继续问 ${stamp}`)
    const journalC = await waitForJournal(
      home,
      sessionA.sessionId,
      (events) => {
        const inserted = inboxInsertions(events).find((event) =>
          (event.data.inserted ?? []).some((message) => textOfMessage(message).includes('dsref_ffffffffffff')))
        if (inserted === undefined) return null
        const message = inserted.data.inserted.find((entry) => textOfMessage(entry).includes('dsref_ffffffffffff'))
        const user = userMessages(events).find((event) => event.data.id === message.id)
        if (user === undefined) return null
        const starts = turnStarts(events).filter((event) => event.seq > inserted.seq)
        return starts.length > 0 ? { inserted, message, user, start: starts[0] } : null
      },
      25_000,
    )
    check(journalC.hit !== null, `${label}：引用绑定失败时原生消息仍入队并被领取（会话继续）`, { required: true })
    const issues = await poll(async () => {
      const response = await api(BLOCKED)
      const list = response.body?.contextIssues ?? []
      const found = list.find((entry) => entry.contextRef === 'dsref_ffffffffffff')
      return found ?? null
    }, 15_000)
    check(issues !== null, `${label}：绑定失败在 GET /collaboration/blocked 的 contextIssues 留下可定位记录（${issues?.contextRef ?? '无'}）`)
    const failedBindings = (readCollabDb(dataDir)?.referenceBindings ?? [])
      .filter((row) => row.session_id === sessionA.sessionId && row.native_message_id === journalC.hit?.message?.id)
    check(failedBindings.length === 0, `${label}：失效引用没有落绑定（${failedBindings.length} 条）`)
    evidence.references.bindingFailure = {
      sessionId: sessionA.sessionId,
      nativeMessageId: journalC.hit?.message?.id ?? null,
      contextIssue: issues,
      turnStarted: journalC.hit?.start?.seq ?? null,
    }
    await ui.evaluate(`(() => { if (window.__dsOriginalFetch !== undefined) { window.fetch = window.__dsOriginalFetch; delete window.__dsOriginalFetch } return 'restored' })()`)
    mark('binding-failure-checked', { sessionId: sessionA.sessionId })

    check(ui.cdp.exceptions.length === 0, `${label}：原生页面没有未捕获异常（${ui.cdp.exceptions.join(' | ') || '无'}）`)
  } catch (error) {
    blocked = messageOf(error)
    checks.push({ status: 'blocked', message: blocked })
    console.log(`\n   ⛔ 工单01 原生引用核对停在这一步：${blocked}`)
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

  evidence.uncovered = [
    '未覆盖：模型侧 dailyscreen_read kind=context 的真实工具调用。隔离 profile 没有模型凭据，turn 在模型请求处失败；工具解析由 tests/collaboration-adapter.test.ts 的 fake Core 用例覆盖。',
    '未覆盖：官方 Electron 窗口中的同一流程；本核对只跑隔离 Web 宿主。',
    '本轮不核对真实宿主重启与队列编辑；由 `node scripts/isolated-host.mjs verify:restart` 在同一隔离根补验草稿引用读回、排队消息编辑与取消后换引用重发。',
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
  const evidenceFile = path.join(evidenceDir, `native-reference-${stamp}.json`)
  writeFileSync(evidenceFile, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
  evidence.evidenceFile = evidenceFile
  console.log(`   工单01 原生引用核对证据：${evidenceFile}`)
  console.log(`   断言统计：通过 ${evidence.checksSummary.passed ?? 0} / 失败 ${evidence.checksSummary.failed ?? 0} / 阻塞 ${evidence.checksSummary.blocked ?? 0}`)
  if (firstFailure !== null) console.log(`   第一处失败断言：${firstFailure}`)
  if (blocked !== null) console.log(`   阻塞点：${blocked}`)
  return evidence
}

/** 从一段正文里取出引用 id（与宿主解析同一正则）。 */
function contextRefIdsOf(text) {
  const found = []
  for (const match of String(text).matchAll(new RegExp(CONTEXT_TAG_PATTERN.source, 'g'))) {
    if (match[1] !== undefined && !found.includes(match[1])) found.push(match[1])
  }
  return found
}

// 工单01 的 `verify:restart` 复用同一套原生 UI 与只读事实读取（见 `lib/restart-check.mjs`）。
export {
  CdpSession,
  NativeUi,
  COLLAB_DIALOG_SELECTOR,
  COMPOSER_SELECTOR,
  CONTEXT_TAG_PATTERN,
  NEW_SESSION_SELECTOR,
  SESSION_WORKBENCH_SELECTOR,
  contextRefIdsOf,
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
  waitForInputRow,
  waitForJournal,
  waitForReferenceBinding,
}


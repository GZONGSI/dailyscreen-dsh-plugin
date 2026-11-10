/**
 * 真实浏览器核对：用 headless Edge/Chrome（独立资料目录）+ CDP 打开隔离宿主页面，
 * 点侧栏的 DailyScreen 条目，点面板上的调用按钮，核对页面上真的出现了结果。
 *
 * 这一步独立于 HTTP 断言：面板没渲染、按钮没接线、注册 id 不一致，这里都会失败。
 * 浏览器资料目录放在隔离根里，不碰日用浏览器配置。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'

import { waitFor } from './isolation.mjs'

/** 轮询到第一个真值并把它返回（`isolation.mjs` 的 `waitFor` 只回布尔）。 */
async function poll(predicate, timeoutMs, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value !== null && value !== undefined && value !== false && value !== '') return value
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return null
}

/** 侧栏条目与主面板共用的 id（与 src/client/index.tsx 的 PANEL_ID 一致）。 */
const PANEL_LABEL = 'DailyScreen'

/** 面板上的调用按钮文案（与 src/client/index.tsx 一致）。 */
const CALL_BUTTON = '执行一次测试调用'

const BROWSER_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
]

function findBrowser() {
  const found = BROWSER_CANDIDATES.find((candidate) => existsSync(candidate))
  if (found === undefined) {
    throw new Error(`找不到 Edge/Chrome（试过 ${BROWSER_CANDIDATES.join('、')}）：真实面板核对需要有浏览器`)
  }
  return found
}

/** 让操作系统挑一个空闲端口（Chromium 的调试端口不接受 0）。 */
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

/** 极简 CDP 会话：只做本核对需要的几件事。 */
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
        this.exceptions.push(details.exception?.description ?? details.text)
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
 * 在真实浏览器里核对面板与调用链路。
 * @param {{ origin: string, token: string, devRoot: string, label: string, reporter: { assert(condition: boolean, message: string): boolean } }} options
 */
export async function verifyWorkbench({ origin, token, devRoot, label, reporter }) {
  const { assert } = reporter
  const profileDir = path.join(devRoot, 'browser-profile')
  const port = await freePort()
  const browserPath = findBrowser()

  rmSync(profileDir, { recursive: true, force: true })
  mkdirSync(profileDir, { recursive: true })

  const browser = spawn(
    browserPath,
    [
      '--headless=new',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      'about:blank',
    ],
    { stdio: 'ignore', windowsHide: true },
  )

  let session = null
  try {
    const version = await poll(async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/version`)
        return response.ok ? await response.json() : null
      } catch {
        return null
      }
    }, 30_000)
    assert(version !== null, `${label}：浏览器调试端口就绪（${path.basename(browserPath)}，端口 ${port}）`)
    if (version === null) return

    const socket = new WebSocket(version.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true })
      socket.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')), { once: true })
    })
    session = new CdpSession(socket)

    const target = await session.send('Target.createTarget', { url: `${origin}/?token=${token}` })
    const targetId = target.result?.targetId
    assert(typeof targetId === 'string', `${label}：浏览器打开了隔离宿主的页面`)
    if (typeof targetId !== 'string') return

    const attached = await session.send('Target.attachToTarget', { targetId, flatten: true })
    const sessionId = attached.result?.sessionId
    assert(typeof sessionId === 'string', `${label}：页面会话已建立`)
    if (typeof sessionId !== 'string') return

    await session.send('Runtime.enable', {}, sessionId)
    await session.send('Page.enable', {}, sessionId)

    const evaluate = async (expression) => {
      const reply = await session.send(
        'Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true, sessionId },
        sessionId,
      )
      if (reply.result?.exceptionDetails !== undefined) {
        throw new Error(`页面表达式失败：${JSON.stringify(reply.result.exceptionDetails).slice(0, 300)}`)
      }
      return reply.result?.result?.value
    }

    const ready = await poll(
      () => evaluate("document.readyState === 'complete' && document.body !== null && document.body.innerText.length > 50"),
      60_000,
    )
    assert(ready === true, `${label}：页面加载完成（带一次性 token 换的 cookie）`)
    if (ready !== true) return

    // 入场弹窗（预览说明 / 登录提示）会挡住点击，能关就关掉。
    await evaluate(`(() => {
      const closer = [...document.querySelectorAll('button')].find((el) => (el.getAttribute('aria-label') ?? '') === '关闭')
      if (closer !== undefined) closer.click()
      return closer !== undefined
    })()`)

    const entry = await evaluate(`(() => {
      const all = [...document.querySelectorAll('*')]
      const button = all.find((el) => {
        const label = el.getAttribute('aria-label') ?? ''
        const title = el.getAttribute('title') ?? ''
        return label === ${JSON.stringify(PANEL_LABEL)} || title === ${JSON.stringify(PANEL_LABEL)}
      })
      if (button === undefined) return 'missing'
      button.click()
      return 'clicked'
    })()`)
    assert(entry === 'clicked', `${label}：侧栏出现 DailyScreen 条目并可点击（${entry}）`)

    const panel = await poll(() => evaluate(`document.body.innerText.includes(${JSON.stringify(CALL_BUTTON)})`), 30_000)
    assert(panel === true, `${label}：点开侧栏条目后主区域出现 DailyScreen 面板`)
    if (panel !== true) return

    const clicked = await evaluate(`(() => {
      const button = [...document.querySelectorAll('button')].find((el) => (el.innerText ?? '').trim() === ${JSON.stringify(CALL_BUTTON)})
      if (button === undefined) return 'missing'
      button.click()
      return 'clicked'
    })()`)
    assert(clicked === 'clicked', `${label}：面板上的调用按钮可点击（${clicked}）`)

    const outcome = await poll(
      () => evaluate(`(() => {
        const line = (document.body.innerText.match(/上次调用[^\\n]*/) ?? [])[0]
        if (line === undefined) return null
        return (line.includes('committed') || line.includes('replayed')) ? line : null
      })()`),
      90_000,
    )
    assert(typeof outcome === 'string', `${label}：面板显示了一次真实调用的结果（${outcome ?? '未出现'}）`)
    if (typeof outcome === 'string') {
      assert(outcome.includes('回显「'), `${label}：结果里带着 Python Core 的回显`)
      const requestId = /requestId ([0-9a-f-]{8,})/.exec(outcome)
      assert(requestId !== null, `${label}：结果里带着请求身份（${requestId?.[1] ?? '未出现'}）`)
    }

    assert(session.exceptions.length === 0, `${label}：页面没有未捕获异常（${session.exceptions.join(' | ') || '无'}）`)
  } finally {
    await session?.send('Browser.close').catch(() => undefined)
    session?.close()
    const closed = await waitFor(() => browser.exitCode !== null || browser.signalCode !== null, 15_000)
    if (closed !== true) spawnSync('taskkill', ['/pid', String(browser.pid), '/T', '/F'], { stdio: 'ignore' })
    await waitFor(() => browser.exitCode !== null || browser.signalCode !== null, 15_000)
    rmSync(profileDir, { recursive: true, force: true })
  }
}

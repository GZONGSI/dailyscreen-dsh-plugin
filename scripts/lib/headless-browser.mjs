/**
 * 验收脚本共用的 headless 浏览器启动、CDP 连接与收尾。
 *
 * host:verify / desktop 的共用浏览器核对与问财离线回归都跑在独立资料目录里；
 * 启动参数、调试端口探测、强退兜底和临时目录清理只在这一处维护，避免两套
 * 收尾逻辑在失败路径上留下浏览器进程或临时 Profile。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'

import { wait, waitFor } from './isolation.mjs'

const BROWSER_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
]

/** 找本机 Edge/Chrome；验收需要有浏览器才能核对真实渲染。 */
export function findBrowser() {
  const found = BROWSER_CANDIDATES.find((candidate) => existsSync(candidate))
  if (found === undefined) throw new Error(`找不到 Edge/Chrome（试过 ${BROWSER_CANDIDATES.join('、')}）：浏览器核对需要有浏览器`)
  return found
}

/** 让操作系统挑一个空闲端口（Chromium 的调试端口不接受 0）。 */
export function freePort() {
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

/** 极简 CDP 会话：请求/响应、事件监听与页面异常收集。 */
export class CdpConnection {
  constructor(socket) {
    this.socket = socket
    this.nextId = 0
    this.pending = new Map()
    this.listeners = new Map()
    this.exceptions = []
    this.closed = false
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)
      if (message.id !== undefined) {
        const settle = this.pending.get(message.id)
        if (settle !== undefined) {
          this.pending.delete(message.id)
          settle.resolve(message)
        }
        return
      }
      if (message.method === 'Runtime.exceptionThrown') {
        const details = message.params.exceptionDetails
        this.exceptions.push(details.exception?.description ?? details.text)
      }
      this.listeners.get(message.method)?.(message.params, message.sessionId)
    })
    // CDP 断线后挂起的请求必须结束；否则收尾会一直等 `Browser.close`，
    // 后续强退与临时目录清理都执行不到。
    socket.addEventListener('close', () => this.failPending(new Error('CDP 连接已关闭')))
    socket.addEventListener('error', () => this.failPending(new Error('CDP 连接失败')))
  }

  failPending(cause) {
    this.closed = true
    for (const settle of this.pending.values()) settle.reject(cause)
    this.pending.clear()
  }

  on(method, listener) {
    this.listeners.set(method, listener)
  }

  send(method, params = {}, sessionId) {
    if (this.closed) return Promise.reject(new Error('CDP 连接已关闭'))
    const id = ++this.nextId
    const payload = { id, method, params }
    if (sessionId !== undefined) payload.sessionId = sessionId
    this.socket.send(JSON.stringify(payload))
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }))
  }

  close() {
    this.failPending(new Error('CDP 会话已关闭'))
    try {
      this.socket.close()
    } catch {
      // 已关闭。
    }
  }
}

/** 轮询到 predicate 返回真值；超时返回 null。 */
export async function pollValue(predicate, timeoutMs, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value !== null && value !== undefined && value !== false && value !== '') return value
    await wait(intervalMs)
  }
  return null
}

/** 等浏览器调起调试端口并建立 WebSocket。 */
export async function connectBrowser(port) {
  const deadline = Date.now() + 30_000
  let version = null
  while (Date.now() < deadline && version === null) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`)
      version = response.ok ? await response.json() : null
    } catch {
      version = null
    }
    if (version === null) await wait(250)
  }
  if (version === null) throw new Error(`浏览器调试端口 ${port} 没有就绪`)
  const socket = new WebSocket(version.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')), { once: true })
  })
  return new CdpConnection(socket)
}

/** 启动一个带调试端口的独立 headless 浏览器。 */
export function launchHeadlessBrowser({ port, profileDir, extraArgs = [] }) {
  return spawn(
    findBrowser(),
    [
      '--headless=new',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      ...extraArgs,
      'about:blank',
    ],
    { stdio: 'ignore', windowsHide: true },
  )
}

/** 给可能永远不返回的 CDP 请求加一个可清理的超时，避免定时器吊住收尾进程。 */
async function withTimeout(promise, ms) {
  let timer = null
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, ms)
  })
  try {
    await Promise.race([promise, timeout])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

/** 关掉浏览器并删除本次临时资料目录；失败路径也走这里，不留进程和 Profile。 */
export async function closeHeadlessBrowser({ browser, cdp, profileDir, rootDir }) {
  // CDP 可能已经断线或对端不再回应；等待关闭请求不能无限挂住收尾。
  const closeRequest = cdp === undefined
    ? Promise.resolve()
    : cdp.send('Browser.close').catch(() => undefined)
  await withTimeout(closeRequest, 2_000)
  cdp?.close()
  const exited = () => browser.exitCode !== null || browser.signalCode !== null
  if (!(await waitFor(exited, 15_000))) {
    // 只强退本次验收启动的 headless 浏览器，不碰任何日常桌面实例。
    if (Number.isInteger(browser.pid) && browser.pid > 0) {
      spawnSync('taskkill', ['/pid', String(browser.pid), '/T', '/F'], { stdio: 'ignore' })
    }
    if (!(await waitFor(exited, 15_000)) && Number.isInteger(browser.pid) && browser.pid > 0) {
      spawnSync('taskkill', ['/pid', String(browser.pid), '/T', '/F'], { stdio: 'ignore' })
      await waitFor(exited, 10_000)
    }
  }
  if (rootDir !== undefined) {
    const root = realpathSync(rootDir)
    const profile = existsSync(profileDir) ? realpathSync(profileDir) : path.resolve(profileDir)
    if (profile !== root && path.dirname(profile) !== root) {
      throw new Error(`浏览器资料目录不在本次隔离根内：${profileDir}`)
    }
  }
  // Windows 上浏览器退出后，文件句柄可能还需要一点时间释放。
  await rm(profileDir, { recursive: true, maxRetries: 8, retryDelay: 250 })
}

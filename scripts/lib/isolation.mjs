/**
 * 隔离核对脚本的共用工具：报告、等待、HTTP 探测，以及**按命令行归属进程**。
 *
 * 进程归属是这里最要紧的一条：验证脚本会终止自己拉起的进程树，
 * 所以只能动「命令行里带着本次隔离根或隔离 profile」的进程——
 * 按进程名（node/python）做差集会把日用实例也算进去，那是不可接受的。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, rmSync } from 'node:fs'
import path from 'node:path'

/** 一次核对过程的报告器：同一个失败清单贯穿全部步骤，并保留断言计数供证据收口。 */
export function createReporter(label) {
  const failures = []
  const stats = { passed: 0, failed: 0 }
  const ok = (message) => {
    stats.passed += 1
    console.log(`   ✓ ${message}`)
  }
  const bad = (message) => {
    stats.failed += 1
    failures.push(message)
    console.log(`   ✗ ${message}`)
  }
  return {
    failures,
    stats,
    step(name) {
      console.log(`\n== ${name}`)
    },
    ok,
    bad,
    /** 断言并记录；返回布尔值方便提前跳出。 */
    assert(condition, message) {
      if (condition) ok(message)
      else bad(message)
      return Boolean(condition)
    },
    /**
     * 前置条件断言：不满足就记录失败并**立刻抛出**。
     * 用于「不满足就必须停下」的项（宿主版本不符、缺少打包产物等），
     * 避免脚本把后面的安装/启动继续跑完，让人误以为验证通过。
     */
    require(condition, message) {
      if (condition) {
        ok(message)
        return true
      }
      bad(message)
      throw new Error(message)
    },
    /** 收尾：打印失败清单并返回退出码。 */
    finish(successMessage) {
      if (failures.length === 0) {
        console.log(`\n${successMessage}`)
        return 0
      }
      console.error(`\n未通过 ${failures.length} 项：`)
      for (const failure of failures) console.error(` - ${failure}`)
      return 1
    },
    get tag() {
      return label
    },
  }
}

export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 轮询直到 predicate 为真或超时。 */
export async function waitFor(predicate, timeoutMs, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await wait(intervalMs)
  }
  return false
}

export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** 读取一个进程的可执行文件路径；仅 Windows，读不到时返回 null。 */
export function processExecutable(pid) {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return null
  const script = `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object -ExpandProperty ExecutablePath`
  const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 15_000,
  })
  if (result.status !== 0) return null
  const value = (result.stdout ?? '').trim()
  return value === '' ? null : value
}

/** 目标必须落在隔离根内，否则拒绝执行（防止误触日用安装/数据）。 */
export function assertInsideDev(devRoot, target, label) {
  const relative = path.relative(devRoot, path.resolve(target))
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`${label} 不在隔离目录内：${target}（应位于 ${devRoot}）`)
  }
}

/**
 * 读出候选进程的 pid 与完整命令行（CIM 查询，只读）。
 * 只收 node/python/桌面端这四类名字；归属判断仍由 `ownedProcesses()` 按命令行做。
 */
export function listProcesses({ strict = false } = {}) {
  const script =
    `Get-CimInstance Win32_Process -Filter "Name=$([char]39)node.exe$([char]39) OR Name=$([char]39)python.exe$([char]39) OR Name=$([char]39)pythonw.exe$([char]39) OR Name=$([char]39)DeepSeek Harness.exe$([char]39)" | ` +
    'Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress -Depth 3'
  const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  })
  if (result.status !== 0) {
    if (strict) throw new Error('无法枚举进程以确认数据目录处于停机状态')
    return []
  }
  const text = (result.stdout ?? '').trim()
  if (text === '') return []
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    if (strict) throw new Error('无法解析进程枚举结果', { cause: error })
    return []
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  return rows
    .filter((row) => typeof row?.ProcessId === 'number' && typeof row?.CommandLine === 'string')
    .map((row) => ({ pid: row.ProcessId, name: String(row.Name ?? ''), commandLine: row.CommandLine }))
}

/**
 * 按命令行归属：只留下命令行里带某个隔离标记的进程。
 * @param needles - 必须出现的子串（隔离根路径、`--profile <隔离名>` 等）。
 */
export function ownedProcesses(needles) {
  const patterns = needles.filter((needle) => typeof needle === 'string' && needle !== '')
  if (patterns.length === 0) throw new Error('归属核对至少要一个命令行标记，拒绝按进程名猜')
  return listProcesses().filter((process) => patterns.some((needle) => process.commandLine.includes(needle)))
}

/** 抓一个本次启动的会话：记录基线，只把新增的、且命令行可归属的进程算作自己的。 */
export function startSession({ child, needles }) {
  const baseline = new Set(ownedProcesses(needles).map((process) => process.pid))
  return {
    child,
    needles,
    /** 本次启动新出现、且命令行归属本隔离环境的进程。 */
    newProcesses() {
      return ownedProcesses(needles).filter((process) => !baseline.has(process.pid))
    },
    newPids() {
      return this.newProcesses().map((process) => process.pid)
    },
    /** 某个 pid 的归属证据（命令行片段），用于打印核对依据。 */
    evidenceFor(pid) {
      const found = ownedProcesses(needles).find((process) => process.pid === pid)
      if (found === undefined) return null
      const needle = needles.find((candidate) => found.commandLine.includes(candidate))
      return needle === undefined ? null : needle
    },
  }
}

/**
 * 删除本轮验收自己创建的数据目录与暂存目录。
 *
 * 收尾必须自己回收本轮产物，否则每跑一轮就在隔离根里留一份（旧库副本含
 * 行情缓存时可到几百 MB）。规则见 `docs/local-artifacts.md`。
 *
 * - 只接受 `allowedRoot` 内的路径，越界一律拒绝删除，否则日用数据可能被误删。
 * - `DAILYSCREEN_KEEP_DATA=1` 时全部保留，用于排查失败。
 * - 顶层是重解析点（联结）时只摘链接，不进入目标。
 *
 * 返回逐项结果，调用方写进证据，便于事后核对「确实收尾了」。
 */
export function removeRunArtifacts(allowedRoot, targets) {
  const keep = process.env.DAILYSCREEN_KEEP_DATA === '1'
  const results = []
  for (const target of targets) {
    if (typeof target !== 'string' || target === '') continue
    const resolved = path.resolve(target)
    try {
      assertInsideDev(allowedRoot, resolved, '本轮产物')
    } catch (error) {
      results.push({ path: resolved, removed: false, reason: error.message })
      continue
    }
    if (!existsSync(resolved)) {
      results.push({ path: resolved, removed: false, reason: '本轮未创建' })
      continue
    }
    if (keep) {
      results.push({ path: resolved, removed: false, reason: 'DAILYSCREEN_KEEP_DATA=1，保留供排查' })
      continue
    }
    try {
      if (lstatSync(resolved).isSymbolicLink()) rmSync(resolved, { force: true })
      else rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      results.push({ path: resolved, removed: true })
    } catch (error) {
      results.push({ path: resolved, removed: false, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  return results
}

/** 打印收尾结果：删掉的逐条说清，保留的给出理由；没创建过的静默跳过。 */
export function logRunArtifacts(results) {
  for (const result of results) {
    if (result.removed) console.log(`   已清理本轮产物：${result.path}`)
    else if (result.reason !== '本轮未创建') console.log(`   保留本轮产物：${result.path}（${result.reason}）`)
  }
}

export function hasExited(child) {
  // Windows 上被终止的进程只有 signalCode，exitCode 一直是 null
  return child.exitCode !== null || child.signalCode !== null
}

/** 先礼后兵地停掉本次启动的进程树，只动命令行可归属的进程。 */
export async function stopSession(session) {
  const { child } = session
  if (session.desktopSecret && child.connected) {
    child.send({ type: 'shutdown' })
    await waitFor(() => hasExited(child), 15_000)
  }
  if (!hasExited(child)) {
    child.kill('SIGTERM')
    await waitFor(() => hasExited(child), 15_000)
  }
  // 宿主退出后 worker 会从 stdin EOF 自行收尾：先给它机会，再兜底强杀。
  await waitFor(() => session.newPids().length === 0, 8_000, 100)
  const survivors = new Set(session.newPids())
  if (typeof child.pid === 'number' && isAlive(child.pid)) survivors.add(child.pid)
  for (const pid of survivors) {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' })
  }
  if (survivors.size > 0) await waitFor(() => session.newPids().length === 0, 20_000)
}

export async function requestJson(origin, routePath, init, cookie) {
  const response = await fetch(`${origin}${routePath}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}), ...(cookie === undefined ? {} : { cookie }) },
    signal: AbortSignal.timeout(20_000),
  })
  const text = await response.text()
  let body = null
  try {
    body = text === '' ? null : JSON.parse(text)
  } catch {
    body = text
  }
  return { status: response.status, body }
}

/** 打印宿主输出时隐去访问 token。 */
export function redactTokens(text) {
  return text.replace(/token=[^\s&]+/g, 'token=***')
}

/** 从宿主输出里取一次性访问 token。 */
export function accessToken(stdout) {
  return /token=([A-Za-z0-9_-]+)/.exec(stdout)?.[1] ?? null
}

/** 通过宿主启动链接换取会话 cookie，供同一轮 HTTP 核对复用。 */
export async function loginToHost(origin, session) {
  if (session.desktopSecret) {
    return { token: { desktopSecret: session.desktopSecret }, cookie: `dsh-desktop-session=${session.desktopSecret}` }
  }
  await waitFor(() => accessToken(session.stdout) !== null || hasExited(session.child), 20_000)
  const token = accessToken(session.stdout)
  if (token === null) throw new Error('宿主未提供访问 token，无法核对已登录的插件入口')
  const handshake = await fetch(`${origin}/?token=${encodeURIComponent(token)}`, {
    redirect: 'manual', signal: AbortSignal.timeout(20_000),
  })
  const cookies = (handshake.headers.getSetCookie?.() ?? []).map((value) => value.split(';')[0])
  if (cookies.length === 0) throw new Error(`宿主登录未返回会话 cookie（HTTP ${handshake.status}）`)
  return { token, cookie: cookies.join('; ') }
}

/** 隔离浏览器复用本轮桌面会话，桌面凭据不进入 URL。 */
export async function hostPageUrl(cdp, origin, token) {
  if (typeof token === 'string') return `${origin}/?token=${encodeURIComponent(token)}`
  const result = await cdp.send('Storage.setCookies', { cookies: [
    { name: 'dsh-desktop-session', value: token.desktopSecret, url: origin, httpOnly: true },
  ] })
  if (result.error) throw new Error('无法为隔离桌面宿主设置会话')
  return origin + '/'
}

/** 用已取得的宿主会话读取页面与客户端资源。 */
export async function authenticatedGet(origin, cookie, routePath) {
  const response = await fetch(`${origin}${routePath}`, {
    headers: { cookie }, signal: AbortSignal.timeout(20_000),
  })
  return { status: response.status, body: await response.text() }
}

/** 上传原始字节（例如 CSV 样本）并解析 JSON 响应。 */
export async function requestBytes(origin, routePath, bytes, cookie) {
  const response = await fetch(`${origin}${routePath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', ...(cookie === undefined ? {} : { cookie }) },
    body: bytes,
    signal: AbortSignal.timeout(60_000),
  })
  const text = await response.text()
  let body = null
  try {
    body = text === '' ? null : JSON.parse(text)
  } catch {
    body = text
  }
  return { status: response.status, body }
}

/**
 * 页面里引用本插件客户端半体的那一条组合资源地址。
 *
 * 宿主的 `dsh-client-modules` 把每个插件的客户端半体合进按启动分组的
 * `plugins/??<id>/client.js,…&rev=<hash>` 清单，浏览器一次性取回；单独取
 * `plugins/<id>/client.js` 需要清单里的 rev，因此核对就照浏览器那样取组合地址。
 */
export function comboResourcePath(html, id) {
  const needle = `${id}/client.js`
  for (const match of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
    if (!match[1].includes(needle)) continue
    const decoded = match[1].replaceAll('&amp;', '&').replaceAll('&quot;', '"')
    const normalized = decoded.startsWith('./')
      ? decoded.slice(1)
      : decoded.startsWith('/')
        ? decoded
        : `/${decoded}`
    // 只有组合清单（`??`）才包含本条目；单条目地址会被单独核对。
    if (normalized.includes('/??')) return normalized
  }
  return null
}

/** dsh CLI 入口（不经 shell，避免带空格路径被拆开、也便于终止进程树）。 */
export function dshCliEntry() {
  return (
    process.env.DAILYSCREEN_DSH_ENTRY ??
    path.join(process.env.APPDATA ?? '', 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  )
}

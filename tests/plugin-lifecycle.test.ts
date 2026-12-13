/**
 * 进程内「停用 → 再启用」的端到端路径：真 Python Core、真 HTTP。
 *
 * 与 `plugin-apply.test.ts` 的分工：那里只验证注册契约（假 ctx），这里验证
 * 停用只关闭本端连接、再启用接回同一个共享 Core；只有最后一端离开后 Core
 * 才按空闲规则退出。Core 的独立进程生命周期由 `core-client.test.ts` 覆盖。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import path from 'node:path'
import { after, test } from 'node:test'

import { API_PREFIX } from '../src/contracts/api.ts'
import { apply } from '../src/index.ts'
import { CoreClientError } from '../src/host/core-client.ts'
import { PluginRuntime } from '../src/host/runtime.ts'
import type { SubprocessOutcome } from '../src/host/subprocess.ts'
import { createLocalSubprocess, isAlive, makeTempDir, removeDir, repoRoot, waitFor, workerPython } from './harness.ts'

const tempDirs: string[] = []
const testCookie = 'test-session=verified'
const previousIdle = process.env.DAILYSCREEN_CORE_IDLE_SECONDS

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let settle: (value: T) => void = () => {}
  const promise = new Promise<T>((resolve) => { settle = resolve })
  return { promise, resolve: settle }
}

after(async () => {
  if (previousIdle === undefined) delete process.env.DAILYSCREEN_CORE_IDLE_SECONDS
  else process.env.DAILYSCREEN_CORE_IDLE_SECONDS = previousIdle
  for (const dir of tempDirs) {
    // Core 以数据目录为 cwd：必须等它退出后再删，否则 Windows 会锁住目录。
    const endpoint = readEndpoint(dir) as { pid?: unknown } | null
    if (typeof endpoint?.pid === 'number' && isAlive(endpoint.pid)) {
      try {
        process.kill(endpoint.pid, 'SIGKILL')
      } catch {
        // 已经退出
      }
      await waitFor(() => !isAlive(endpoint.pid as number), 10_000)
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        removeDir(dir)
        break
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
    }
  }
})

interface Route {
  kind: string
  path: string
  handler: (req: IncomingMessage, res: import('node:http').ServerResponse, peer?: object) => void
}

/** 最小 HostContext：webServer 记路由，subprocess 用本地实现，effect 记 disposer。 */
function hostContext() {
  const routes: Route[] = []
  const disposers: Array<() => void> = []
  let connectionReady = true
  const ctx = {
    webServer: {
      register(route: Route): () => void {
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index >= 0) routes.splice(index, 1)
        }
      },
    },
    subprocess: createLocalSubprocess(),
    get() {
      return connectionReady ? {
        requestRejection(req: IncomingMessage): 401 | undefined {
          return req.headers.cookie === testCookie ? undefined : 401
        },
      } : undefined
    },
    effect(callback: () => (() => void) | void): void {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  return { ctx, routes, disposers, setConnectionReady: (ready: boolean) => { connectionReady = ready } }
}

async function listen(routes: Route[], peer?: object): Promise<{ server: Server; origin: string }> {
  const server = createServer((req, res) => {
    const route = routes.find((candidate) => (req.url ?? '').startsWith(candidate.path))
    if (route === undefined) {
      res.writeHead(404).end('{}')
      return
    }
    void route.handler(req, res, peer)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('无法确定监听端口')
  return { server, origin: `http://127.0.0.1:${address.port}` }
}

async function call(origin: string, requestId: string, authenticated = true): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${origin}${API_PREFIX}/execute`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(authenticated ? { cookie: testCookie } : {}) },
    body: JSON.stringify({ requestId, command: { name: 'smoke.echo', input: { message: '停用再启用' } } }),
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

function readEndpoint(dataDir: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path.join(dataDir, 'core-endpoint.json'), 'utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

test('DSH 0.3 由 webServer 传入已认证 Peer，缺少 Peer 和旧接口时拒绝请求', async () => {
  const dataDir = makeTempDir()
  tempDirs.push(dataDir)
  const { ctx, routes, disposers } = hostContext()
  const admitted = await listen(routes, {})
  const missing = await listen(routes)
  try {
    apply({ ...ctx, get: () => ({ authentication: {} }) }, { dataDir, python: workerPython() })
    for (const [host, status] of [[admitted, 200], [missing, 503]] as const) {
      const response = await fetch(host.origin + API_PREFIX + '/status')
      assert.equal(response.status, status)
      await response.json()
    }
  } finally {
    for (const dispose of disposers) dispose()
    admitted.server.close()
    missing.server.close()
  }
})

test('停用只关闭本端连接，再启用接回同一个 Core，最后一端离开后按空闲收尾', async () => {
  process.env.DAILYSCREEN_CORE_IDLE_SECONDS = '0.6'
  const dataDir = makeTempDir()
  tempDirs.push(dataDir)
  const { ctx, routes, disposers, setConnectionReady } = hostContext()
  const config = { dataDir, python: workerPython() }
  const { server, origin } = await listen(routes)
  try {
    apply(ctx as never, config)
    assert.equal(routes.length, 1)

    setConnectionReady(false)
    assert.equal((await call(origin, 'life-1')).status, 503)
    setConnectionReady(true)
    assert.equal((await call(origin, 'life-1', false)).status, 401)
    const first = await call(origin, 'life-1')
    assert.equal(first.status, 200, JSON.stringify(first.body))
    assert.equal(first.body.status, 'committed')
    const anonymousReceipt = await fetch(`${origin}${API_PREFIX}/receipt?requestId=life-1`)
    assert.equal(anonymousReceipt.status, 401)
    await anonymousReceipt.json()

    const endpoint = readEndpoint(dataDir)
    assert.ok(endpoint !== null, '应当发布连接记录')
    const instanceId = endpoint.instanceId
    const pid = endpoint.pid

    // 停用：宿主会调用 effect 的 disposer（这里刻意不 await，模拟宿主同步清理）。
    for (const dispose of disposers.splice(0)) dispose()
    assert.equal(routes.length, 0)
    assert.equal(readEndpoint(dataDir)?.instanceId, instanceId, '停用本端不应结束共享 Core')

    // 再启用：新 runtime 发现并接回同一个 Core，而不是重新启动。
    apply(ctx as never, config)
    assert.equal(routes.length, 1)
    const second = await call(origin, 'life-2')
    assert.equal(second.status, 200, JSON.stringify(second.body))
    assert.equal(second.body.status, 'committed')
    assert.equal(readEndpoint(dataDir)?.instanceId, instanceId, '再启用后仍应连到原实例')
    assert.equal(readEndpoint(dataDir)?.pid, pid)

    // 最后一端也停用：Core 进入空闲等待并自行收尾。
    for (const dispose of disposers.splice(0)) dispose()
    const gone = await waitFor(
      () => !existsSync(path.join(dataDir, 'core-endpoint.json')) && !existsSync(path.join(dataDir, 'worker.lock')),
      20_000,
    )
    assert.equal(gone, true, '最后一端离开后应按空闲规则清理')
  } finally {
    for (const dispose of disposers.splice(0)) dispose()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('准备期间被停用时不再启动 Core 候选', async () => {
  const dataDir = makeTempDir()
  tempDirs.push(dataDir)
  const firstCheck = deferred<SubprocessOutcome>()
  let checks = 0
  let coreSpawns = 0
  const runtime = new PluginRuntime({
    pluginRoot: repoRoot,
    version: '0.0.0',
    config: { dataDir, python: workerPython() },
    subprocess: {
      spawn(spec) {
        if (!spec.argv.includes('--check')) throw new Error(`测试不期望其他子进程：${spec.argv.join(' ')}`)
        checks += 1
        return {
          done: firstCheck.promise,
          terminate: () => firstCheck.resolve({ exitCode: null, signal: 'SIGTERM' }),
          waitForExit: () => firstCheck.promise.then(() => true),
        }
      },
    },
    spawn: () => {
      coreSpawns += 1
      throw new Error('准备期间停用不应该启动 Core')
    },
  })
  try {
    const pending = runtime
      .execute({ requestId: 'race-1', command: { name: 'smoke.echo', input: { message: '准备期间停用' } } }, { id: 'test' })
      .then(() => null, (error: unknown) => error)
    await runtime.dispose()
    const error = await pending
    assert.ok(error instanceof CoreClientError, `应当被拒绝，实际 ${String(error)}`)
    assert.equal(error.code, 'disposed')
    assert.equal(coreSpawns, 0, '停用后不得再启动 Core 候选')
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(existsSync(path.join(dataDir, 'worker.lock')), false, '不应留下活动锁')
  } finally {
    await runtime.dispose()
  }
})

test('重试返回 Core 拒绝较新数据库的原因', async () => {
  process.env.DAILYSCREEN_CORE_IDLE_SECONDS = '0.6'
  const dataDir = makeTempDir()
  tempDirs.push(dataDir)
  const python = workerPython()
  const prepareDatabase = [
    'import sqlite3, sys',
    'with sqlite3.connect(sys.argv[1]) as db:',
    '    db.execute("CREATE TABLE schema_meta (version INTEGER NOT NULL)")',
    '    db.execute("INSERT INTO schema_meta VALUES (999)")',
  ].join('\n')
  execFileSync(python, ['-c', prepareDatabase, path.join(dataDir, 'dailyscreen.sqlite3')])
  const { ctx, routes, disposers } = hostContext()
  const { server, origin } = await listen(routes)
  try {
    apply(ctx as never, { dataDir, python })
    const retry = await fetch(`${origin}${API_PREFIX}/retry`, { method: 'POST', headers: { cookie: testCookie } })
    assert.equal(retry.status, 503)
    const body = await retry.json() as { error: { code: string; message: string } }
    assert.equal(body.error.code, 'storage-unavailable')
    assert.match(body.error.message, /schema 版本 999.*独立数据目录/)
    const response = await fetch(`${origin}${API_PREFIX}/status`, { headers: { cookie: testCookie } })
    const status = await response.json() as { worker: { phase: string; lastExit: { reason: string } } }
    assert.equal(status.worker.phase, 'failed')
    assert.equal(status.worker.lastExit.reason, body.error.message)
    assert.equal(existsSync(path.join(dataDir, 'worker.lock')), false)
  } finally {
    for (const dispose of disposers.splice(0)) dispose()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('调用方没带 requestId 时拒绝，不替它造新身份', async () => {
  const dataDir = makeTempDir()
  tempDirs.push(dataDir)
  const { ctx, routes, disposers } = hostContext()
  const config = { dataDir, python: workerPython() }
  const { server, origin } = await listen(routes)
  try {
    apply(ctx as never, config)
    const response = await fetch(`${origin}${API_PREFIX}/execute`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: testCookie },
      body: JSON.stringify({ command: { name: 'smoke.echo', input: { message: '缺身份' } } }),
    })
    const body = (await response.json()) as { error?: { code?: string } }
    assert.equal(response.status, 400)
    assert.equal(body.error?.code, 'invalid-request-id')
  } finally {
    for (const dispose of disposers.splice(0)) dispose()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('维护入口拒绝非法的恢复请求', async () => {
  const { ctx, routes, disposers } = hostContext()
  const dataDir = makeTempDir()
  tempDirs.push(dataDir)
  const { server, origin } = await listen(routes)
  try {
    apply(ctx as never, { dataDir, python: workerPython() })
    const response = await fetch(`${origin}${API_PREFIX}/core/recover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: testCookie },
      body: JSON.stringify({ action: 'terminate-unresponsive', instanceId: '', pid: 0 }),
    })
    assert.equal(response.status, 400)
    const body = await response.json() as { error?: { code?: string } }
    assert.equal(body.error?.code, 'invalid-input')
  } finally {
    for (const dispose of disposers.splice(0)) dispose()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await waitFor(() => !existsSync(path.join(dataDir, 'worker.lock')), 20_000)
  }
})

test('待核对操作保留已提交入口，直到页面确认收到应答', async () => {
  process.env.DAILYSCREEN_CORE_IDLE_SECONDS = '0.6'
  const dataDir = makeTempDir()
  tempDirs.push(dataDir)
  const { ctx, routes, disposers } = hostContext()
  const { server, origin } = await listen(routes)
  const headers = { 'content-type': 'application/json', cookie: testCookie }
  try {
    apply(ctx as never, { dataDir, python: workerPython() })
    const requestId = 'pending-committed-1'
    // 页面已提交但还没确认应答：模拟页面此时断开，只有请求本身到达 Host。
    const executed = await fetch(`${origin}${API_PREFIX}/execute`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        requestId,
        command: { name: 'observation.update', input: { sort: 'name_desc' } },
      }),
    })
    assert.equal(executed.status, 200)
    const executedBody = await executed.json() as { status: string }
    assert.equal(executedBody.status, 'committed')

    const changed = await fetch(`${origin}${API_PREFIX}/execute`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ requestId, command: { name: 'observation.update', input: { sort: 'name_asc' } } }),
    })
    assert.equal(changed.status, 409)
    assert.equal((await changed.json() as { error: { code: string } }).error.code, 'request-conflict')

    const listed = await fetch(`${origin}${API_PREFIX}/pending`, {
      headers: { cookie: testCookie },
    })
    const items = (await listed.json() as { items: Array<Record<string, unknown>> }).items
    const row = items.find((item) => item.requestId === requestId)
    assert.ok(row, '已提交但未确认的操作必须仍出现在列表中')
    assert.equal(row.status, 'committed')
    assert.equal(row.known, true)

    // 按原 requestId 重试只读回原回执，不重复推进业务事实。
    const retry = await fetch(`${origin}${API_PREFIX}/pending/retry`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ requestId }),
    })
    assert.equal(retry.status, 200)
    const retried = await retry.json() as { status: string }
    assert.equal(retried.status, 'replayed')
    const view = await fetch(`${origin}${API_PREFIX}/observation`, {
      headers: { cookie: testCookie },
    })
    const viewBody = await view.json() as {
      state: { sort: string }
      navigationRevision: number
    }
    assert.equal(viewBody.state.sort, 'name_desc')
    assert.equal(viewBody.navigationRevision, 1, '同 requestId 重试不得重复推进位置版本')

    // 页面确认收到应答后才清理。
    const ack = await fetch(`${origin}${API_PREFIX}/pending/ack`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ requestId }),
    })
    assert.equal(ack.status, 200)
    const after = await fetch(`${origin}${API_PREFIX}/pending`, {
      headers: { cookie: testCookie },
    })
    const remaining = (await after.json() as { items: Array<Record<string, unknown>> }).items
    assert.equal(remaining.some((item) => item.requestId === requestId), false)
  } finally {
    for (const dispose of disposers.splice(0)) dispose()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await waitFor(() => !existsSync(path.join(dataDir, 'worker.lock')), 20_000)
  }
})

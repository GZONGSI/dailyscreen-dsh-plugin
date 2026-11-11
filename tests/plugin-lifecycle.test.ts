/**
 * 进程内「停用 → 再启用」的端到端路径：真 subprocess、真 HTTP、真 Python worker。
 *
 * 与 `plugin-apply.test.ts` 的分工：那里只验证注册契约（假 ctx、假 subprocess），
 * 这里验证停用后再启用时**真的还能调用**——尤其是旧 worker 的收尾与新 worker 的抢锁不能打架。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { after, test } from 'node:test'

import { API_PREFIX } from '../src/contracts/api.ts'
import { PROTOCOL_VERSION } from '../src/contracts/protocol.ts'
import { apply } from '../src/index.ts'
import { CoreClientError } from '../src/host/core-client.ts'
import { PluginRuntime } from '../src/host/runtime.ts'
import type { SubprocessOutcome } from '../src/host/subprocess.ts'
import { createLocalSubprocess, makeTempDir, removeDir, repoRoot, workerPython } from './harness.ts'

const tempDirs: string[] = []
const testCookie = 'test-session=verified'

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let settle: (value: T) => void = () => {}
  const promise = new Promise<T>((resolve) => { settle = resolve })
  return { promise, resolve: settle }
}

after(() => {
  for (const dir of tempDirs) removeDir(dir)
})

interface Route {
  kind: string
  path: string
  handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void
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

async function listen(routes: Route[]): Promise<{ server: Server; origin: string }> {
  const server = createServer((req, res) => {
    const route = routes.find((candidate) => (req.url ?? '').startsWith(candidate.path))
    if (route === undefined) {
      res.writeHead(404).end('{}')
      return
    }
    void route.handler(req, res)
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

test('停用后同一数据目录再启用，跨进程调用仍然成功', async () => {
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
    assert.equal(existsSync(path.join(dataDir, 'worker.lock')), false)
    const first = await call(origin, 'life-1')
    assert.equal(first.status, 200, JSON.stringify(first.body))
    assert.equal(first.body.status, 'committed')
    const anonymousReceipt = await fetch(`${origin}${API_PREFIX}/receipt?requestId=life-1`)
    assert.equal(anonymousReceipt.status, 401)
    await anonymousReceipt.json()

    // 停用：宿主会调用 effect 的 disposer（这里刻意不 await，模拟宿主同步清理）。
    for (const dispose of disposers.splice(0)) dispose()
    assert.equal(routes.length, 0)

    // 再启用：新 runtime 立刻抢同一数据目录的锁——旧 worker 可能还在收尾。
    apply(ctx as never, config)
    assert.equal(routes.length, 1)

    const second = await call(origin, 'life-2')
    assert.equal(second.status, 200, JSON.stringify(second.body))
    assert.equal(second.body.status, 'committed')
  } finally {
    // 无论断言是否失败都要收掉 worker，否则残留子进程会把测试进程挂住。
    for (const dispose of disposers.splice(0)) dispose()
    await new Promise((resolve) => setTimeout(resolve, 800))
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

for (const operation of ['execute', 'retry'] as const) test(`${operation} 还在准备时被停用，不会再启动 worker`, async () => {
  const dataDir = makeTempDir()
  tempDirs.push(dataDir)
  const lockPath = path.join(dataDir, 'worker.lock')
  // 直接驱动 PluginRuntime：HTTP 层的 disposer 会先撤掉路由，
  // 反而测不到「handler 已经在跑、准备期间被停用」这条路径。
  const runtime = new PluginRuntime({
    pluginRoot: repoRoot,
    version: '0.0.0',
    config: { dataDir, python: workerPython() },
    subprocess: createLocalSubprocess(),
  })
  try {
    const operationResult = operation === 'retry' ? runtime.retry()
      : runtime.execute({ requestId: 'race-1', command: { name: 'smoke.echo', input: { message: '准备期间停用' } } }, { id: 'test' })
    const inflight = operationResult.then(() => null, (error: unknown) => error)
    await runtime.dispose()

    const error = await inflight
    assert.ok(error instanceof CoreClientError, `应当被拒绝，实际 ${String(error)}`)
    assert.equal(error.code, 'disposed')

    // 关键：停用之后不能留下 worker 与锁。
    assert.equal(existsSync(lockPath), false, '停用后不该留下活动锁')
    await new Promise((resolve) => setTimeout(resolve, 600))
    assert.equal(existsSync(lockPath), false, '也不该有迟到的 worker 抢锁')
  } finally {
    await runtime.dispose()
  }
})

test('迟到的旧自检失败不会覆盖重试成功后的准备结论', { timeout: 10_000 }, async () => {
  const dataDir = makeTempDir()
  tempDirs.push(dataDir)
  const real = createLocalSubprocess()
  const firstCheck = deferred<SubprocessOutcome>()
  let checkCount = 0
  const failOldCheck = () => firstCheck.resolve({ exitCode: 1, signal: null })
  const runtime = new PluginRuntime({
    pluginRoot: repoRoot,
    version: '0.0.0',
    config: { dataDir, python: workerPython() },
    subprocess: {
      spawn(spec) {
        if (!spec.argv.includes('--check') || ++checkCount !== 1) return real.spawn(spec)
        return {
          done: firstCheck.promise,
          terminate: failOldCheck,
          waitForExit: () => firstCheck.promise.then(() => true),
        }
      },
    },
  })
  try {
    const oldStatus = runtime.status()
    assert.equal((await runtime.retry()).ready, true)
    failOldCheck()
    assert.equal((await oldStatus).ready, false)

    const current = await runtime.status()
    assert.equal(current.ready, true)
    assert.equal(current.worker.phase, 'ready')
    assert.equal(checkCount, 2, '状态读取应复用重试成功的准备结论')
  } finally {
    failOldCheck()
    await runtime.dispose()
  }
})

test('重试正在关闭旧 worker 时停用，停用等待旧 worker 确认退出', { timeout: 10_000 }, async () => {
  const dataDir = makeTempDir()
  tempDirs.push(dataDir)
  const real = createLocalSubprocess()
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const shutdownId = deferred<string>()
  const workerExit = deferred<SubprocessOutcome>()
  stdin.once('data', (chunk: Buffer) => {
    const frame = JSON.parse(chunk.toString('utf8')) as { id: string; method: string }
    assert.equal(frame.method, 'shutdown')
    shutdownId.resolve(frame.id)
  })
  const finish = () => workerExit.resolve({ exitCode: 0, signal: null })
  const runtime = new PluginRuntime({
    pluginRoot: repoRoot,
    version: '0.0.0',
    config: { dataDir, python: workerPython() },
    subprocess: {
      spawn(spec) {
        if (spec.argv.includes('--check')) return real.spawn(spec)
        queueMicrotask(() => stdout.write(`${JSON.stringify({
          type: 'ready', protocol: PROTOCOL_VERSION, pid: process.pid, dataDir,
        })}\n`))
        return {
          stdin,
          stdout,
          done: workerExit.promise,
          terminate: finish,
          waitForExit: () => workerExit.promise.then(() => true),
        }
      },
    },
  })
  try {
    assert.equal((await runtime.retry()).worker.phase, 'ready')
    const retrying = runtime.retry().then(() => null, (error: unknown) => error)
    const id = await shutdownId.promise
    let disposed = false
    const disposing = runtime.dispose().then(() => { disposed = true })
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(disposed, false, '旧 worker 仍未报告退出')

    stdout.write(`${JSON.stringify({ id, ok: true, result: { stopped: true } })}\n`)
    finish()
    await disposing
    const error = await retrying
    assert.ok(error instanceof CoreClientError)
    assert.equal(error.code, 'disposed')
  } finally {
    finish()
    await runtime.dispose()
    stdin.destroy()
    stdout.destroy()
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
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
})

test('重试返回 worker 拒绝较新数据库的原因', async () => {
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

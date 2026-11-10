/**
 * 进程内「停用 → 再启用」的端到端路径：真 subprocess、真 HTTP、真 Python worker。
 *
 * 与 `plugin-apply.test.ts` 的分工：那里只验证注册契约（假 ctx、假 subprocess），
 * 这里验证停用后再启用时**真的还能调用**——尤其是旧 worker 的收尾与新 worker 的抢锁不能打架。
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import path from 'node:path'
import { after, test } from 'node:test'

import { API_PREFIX } from '../src/contracts/api.ts'
import { apply } from '../src/index.ts'
import { CoreClientError } from '../src/host/core-client.ts'
import { PluginRuntime } from '../src/host/runtime.ts'
import { createLocalSubprocess, makeTempDir, removeDir, repoRoot, workerPython } from './harness.ts'

const tempDirs: string[] = []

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
    effect(callback: () => (() => void) | void): void {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  return { ctx, routes, disposers }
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

async function call(origin: string, requestId: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${origin}${API_PREFIX}/execute`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId, command: { name: 'smoke.echo', input: { message: '停用再启用' } } }),
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

test('停用后同一数据目录再启用，跨进程调用仍然成功', async () => {
  const dataDir = makeTempDir()
  tempDirs.push(dataDir)
  const { ctx, routes, disposers } = hostContext()
  const config = { dataDir, python: workerPython() }
  const { server, origin } = await listen(routes)
  try {
    apply(ctx as never, config)
    assert.equal(routes.length, 1)

    const first = await call(origin, 'life-1')
    assert.equal(first.status, 200, JSON.stringify(first.body))
    assert.equal(first.body.status, 'committed')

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

test('首次调用还在准备时被停用，不会再启动 worker', async () => {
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
    const inflight = runtime
      .execute({ requestId: 'race-1', command: { name: 'smoke.echo', input: { message: '准备期间停用' } } }, { id: 'test' })
      .then(() => null, (error: unknown) => error)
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
      headers: { 'content-type': 'application/json' },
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

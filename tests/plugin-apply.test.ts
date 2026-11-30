/**
 * Host 入口的装载契约：`apply()` 只在 ctx.effect 里注册一次，
 * 停用（effect disposer）后必须把路由交还，重新启用时不会重复注册。
 *
 * 这里用假 HostContext 直接验证，而不是靠 `dsh plugin remove` 另起宿主——
 * 后者根本走不到同一个进程里的 disposer。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { API_PREFIX } from '../src/contracts/api.ts'
import { apply, inject } from '../src/index.ts'

interface FakeRoute {
  kind: string
  path: string
  handler: unknown
}

function fakeContext() {
  const routes: FakeRoute[] = []
  const disposers: Array<() => void> = []
  const labels: string[] = []
  const ctx = {
    webServer: {
      register(route: FakeRoute): () => void {
        if (routes.some((existing) => existing.path === route.path)) {
          throw new Error(`重复注册路由 ${route.path}`)
        }
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index >= 0) routes.splice(index, 1)
        }
      },
    },
    subprocess: {
      spawn(): never {
        throw new Error('装载阶段不该启动 worker')
      },
    },
    effect(callback: () => (() => void) | void, label?: string): () => void {
      if (label !== undefined) labels.push(label)
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {
        for (const item of disposers.splice(0)) item()
      }
    },
  }
  return { ctx, routes, disposers, labels }
}

test('apply 只注册一条前缀路由，并交给 effect 托管', (t) => {
  const { ctx, routes, disposers, labels } = fakeContext()
  assert.deepEqual([...inject].sort(), ['subprocess', 'webServer'])

  const dataDir = mkdtempSync(join(tmpdir(), 'dailyscreen-apply-'))
  t.after(() => rmSync(dataDir, { recursive: true }))
  apply(ctx as never, { dataDir })

  assert.equal(routes.length, 1)
  assert.equal(routes[0]?.kind, 'prefix')
  assert.equal(routes[0]?.path, API_PREFIX)
  assert.equal(typeof routes[0]?.handler, 'function')
  assert.equal(disposers.length, 1, '注册必须由 ctx.effect 托管，宿主才能清理')
  assert.deepEqual(labels, ['dailyscreen:api'])
})

test('停用后路由被交还，重新启用不会重复注册', (t) => {
  const { ctx, routes, disposers } = fakeContext()

  const dataDir = mkdtempSync(join(tmpdir(), 'dailyscreen-apply-'))
  t.after(() => rmSync(dataDir, { recursive: true }))
  apply(ctx as never, { dataDir })
  assert.equal(routes.length, 1)

  for (const dispose of disposers.splice(0)) dispose()
  assert.equal(routes.length, 0, '停用后路由必须注销')

  apply(ctx as never, { dataDir })
  assert.equal(routes.length, 1, '重新启用应重新注册且不叠加')
  assert.equal(routes[0]?.path, API_PREFIX)
})

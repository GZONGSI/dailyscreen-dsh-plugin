/**
 * 主题监听的接法与收尾：图表颜色由 JS 重设，所以「宿主切了主题」必须能被听到，
 * 而且只该在挂载期间听——没有 window 的测试渲染里不能抛错。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { watchTheme } from '../src/client/theme-watch.ts'

const scope = globalThis as unknown as Record<string, unknown>

type Listener = () => void

/** 假的 MutationObserver：记录被观察的目标与是否断开。 */
class FakeObserver {
  static instances: FakeObserver[] = []
  readonly targets: unknown[] = []
  disconnected = false
  readonly callback: Listener

  constructor(callback: Listener) {
    this.callback = callback
    FakeObserver.instances.push(this)
  }

  observe(target: unknown): void {
    this.targets.push(target)
  }

  disconnect(): void {
    this.disconnected = true
  }

  fire(): void {
    this.callback()
  }
}

test('没有 window 时 watchTheme 返回空订阅，不抛错', () => {
  const restore = scope.window
  delete scope.window
  try {
    const stop = watchTheme(() => {
      throw new Error('不该被调用')
    })
    assert.equal(typeof stop, 'function')
    assert.doesNotThrow(() => stop())
  } finally {
    if (restore !== undefined) scope.window = restore
  }
})

test('系统配色与根节点属性两条来源都会通知，取消订阅后停止', () => {
  const queries: string[] = []
  const listeners = new Set<Listener>()
  const media = {
    addEventListener(_type: string, listener: Listener) { listeners.add(listener) },
    removeEventListener(_type: string, listener: Listener) { listeners.delete(listener) },
  }
  const documentElement = { name: 'documentElement' }
  const body = { name: 'body' }
  const restoreWindow = scope.window
  const restoreDocument = scope.document
  const restoreObserver = scope.MutationObserver
  FakeObserver.instances = []
  scope.window = { matchMedia: (query: string) => { queries.push(query); return media } }
  scope.document = { documentElement, body }
  scope.MutationObserver = FakeObserver

  try {
    let notified = 0
    const stop = watchTheme(() => { notified += 1 })

    assert.deepEqual(queries, ['(prefers-color-scheme: dark)'], '要跟随系统配色')
    assert.equal(FakeObserver.instances.length, 1, '只建一个观察者')
    assert.deepEqual(FakeObserver.instances[0]?.targets, [documentElement], '只观察文档根节点')

    for (const listener of listeners) listener()
    assert.equal(notified, 1, '系统配色变化要通知')

    FakeObserver.instances[0]?.fire()
    assert.equal(notified, 2, '根节点属性变化也要通知')

    stop()
    assert.equal(listeners.size, 0, '取消后不再监听系统配色')
    assert.equal(FakeObserver.instances[0]?.disconnected, true, '取消后断开观察')

    for (const listener of listeners) listener()
    assert.equal(notified, 2, '取消后不再回调')
  } finally {
    scope.window = restoreWindow
    scope.document = restoreDocument
    scope.MutationObserver = restoreObserver
  }
})

/**
 * 工作台偏好：主区与会话右栏的键互不覆盖，页面内的视图偏好显式按挂载面读写。
 *
 * 用最小内存替身替换 `globalThis.localStorage`，不依赖真实浏览器存储；这里要固定的是
 * 「保存落在哪一面的键」与「会话面如何继承改造前的旧主区键」。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  initialChoice,
  readGroupColors,
  saveGroupColor,
  preferenceKey,
  readSurfacePreference,
  saveSurfacePreference,
} from '../src/client/preferences.ts'

import { readLayout, saveChart, setChartSharing } from '../src/client/chart-preferences.ts'

const VIEW_MODES = ['card', 'list'] as const
const MODE_KEY = 'candidate-view'
const MAIN_MODE_KEY = 'dailyscreen.workbench.candidate-view'
const SESSION_MODE_KEY = 'dailyscreen.workbench.candidate-view.session'

interface MemoryStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

function memoryStorage(initial: Record<string, string> = {}): { storage: MemoryStorage; values: Map<string, string> } {
  const values = new Map(Object.entries(initial))
  return {
    values,
    storage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => {
        values.set(key, value)
      },
      removeItem: (key) => {
        values.delete(key)
      },
    },
  }
}

function withLocalStorage<T>(storage: MemoryStorage, run: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true })
  try {
    return run()
  } finally {
    if (descriptor === undefined) Reflect.deleteProperty(globalThis, 'localStorage')
    else Object.defineProperty(globalThis, 'localStorage', descriptor)
  }
}

test('观察组颜色按组 ID 独立保存、恢复默认，最后一组重置时清除偏好', () => {
  const { storage, values } = memoryStorage()
  withLocalStorage(storage, () => {
    assert.ok(saveGroupColor('a', '#3078db'))
    assert.ok(saveGroupColor('b', '#a36399'))
    assert.deepEqual(readGroupColors(), { a: '#3078db', b: '#a36399' })
    assert.ok(saveGroupColor('a', ''))
    assert.deepEqual(readGroupColors(), { b: '#a36399' })
    assert.ok(saveGroupColor('b', ''))
    assert.equal(values.size, 0)
  })
})

test('观察组忽略无效颜色，本地存储不可写时返回失败而不抛出', () => {
  const { storage } = memoryStorage({ [preferenceKey('observation-colors')]: '{"a":"#187db6","b":"bad"}' })
  withLocalStorage(storage, () => {
    assert.deepEqual(readGroupColors(), { a: '#187db6' })
    storage.setItem = () => { throw new Error('不可写') }
    assert.equal(saveGroupColor('b', '#3078db'), false)
    assert.deepEqual(readGroupColors(), { a: '#187db6' })
  })
})

test('偏好键按挂载面分隔：会话面带 .session 后缀，主区沿用旧键', () => {
  assert.equal(preferenceKey(MODE_KEY, 'main'), MAIN_MODE_KEY)
  assert.equal(preferenceKey(MODE_KEY, 'session'), SESSION_MODE_KEY)
  // 未显式传面时按改造前的独立主区键处理，不会误写到会话面。
  assert.equal(preferenceKey('tab'), 'dailyscreen.workbench.tab')
})

test('saveSurfacePreference 只写指定面的键，另一面保持不变', () => {
  const { storage, values } = memoryStorage()
  withLocalStorage(storage, () => {
    saveSurfacePreference(MODE_KEY, 'card', 'session')
    assert.equal(values.get(SESSION_MODE_KEY), 'card')
    assert.equal(values.has(MAIN_MODE_KEY), false)

    saveSurfacePreference(MODE_KEY, 'list', 'main')
    assert.equal(values.get(MAIN_MODE_KEY), 'list')
    assert.equal(values.get(SESSION_MODE_KEY), 'card')
  })
})

test('readSurfacePreference 会话面优先自己的键，再继承旧主区键', () => {
  const both = memoryStorage({ [MAIN_MODE_KEY]: 'card', [SESSION_MODE_KEY]: 'list' })
  withLocalStorage(both.storage, () => {
    assert.equal(readSurfacePreference(MODE_KEY, VIEW_MODES, 'session'), 'list')
    assert.equal(readSurfacePreference(MODE_KEY, VIEW_MODES, 'main'), 'card')
  })

  const legacyOnly = memoryStorage({ [MAIN_MODE_KEY]: 'list' })
  withLocalStorage(legacyOnly.storage, () => {
    assert.equal(readSurfacePreference(MODE_KEY, VIEW_MODES, 'session'), 'list')
    assert.equal(readSurfacePreference(MODE_KEY, VIEW_MODES, 'main'), 'list')
  })
})

test('readSurfacePreference 忽略非法值并回退；存储不可用时仍可读写', () => {
  const invalid = memoryStorage({ [SESSION_MODE_KEY]: 'grid' })
  withLocalStorage(invalid.storage, () => {
    assert.equal(readSurfacePreference(MODE_KEY, VIEW_MODES, 'session', 'card'), 'card')
    assert.equal(readSurfacePreference(MODE_KEY, VIEW_MODES, 'main'), 'card')
  })

  const denied: MemoryStorage = {
    getItem: () => {
      throw new Error('storage denied')
    },
    setItem: () => {
      throw new Error('storage denied')
    },
    removeItem: () => {
      throw new Error('storage denied')
    },
  }
  withLocalStorage(denied, () => {
    assert.equal(readSurfacePreference(MODE_KEY, VIEW_MODES, 'session', 'list'), 'list')
    assert.doesNotThrow(() => saveSurfacePreference(MODE_KEY, 'card', 'session'))
  })
})

test('旧固定启动项不再覆盖最后浏览位置，两面独立且可关闭记忆', () => {
  const { storage } = memoryStorage({ [preferenceKey('fixed-tab')]: 'queue' })
  withLocalStorage(storage, () => {
    const tabs = ['import', 'queue', 'data'] as const
    saveSurfacePreference('tab', 'data', 'main')
    assert.equal(initialChoice('tab', tabs, 'main'), 'data')
    assert.equal(initialChoice('tab', tabs, 'session'), 'import')
    assert.equal(initialChoice('tab', ['import', 'data'], 'main'), 'data')
    storage.setItem(preferenceKey('remember-position'),'off')
    assert.equal(initialChoice('tab', tabs, 'main'), 'import')
  })
})

test('图表兼容一面旧值、两面不同值、用户选择共用来源及再次分开', () => {
  const { storage } = memoryStorage({ [preferenceKey('chart', 'session')]: '{"hollow":true}' })
  withLocalStorage(storage, () => {
    assert.equal(readLayout().main.hollow, true)
    assert.equal(readLayout().session, undefined)
    storage.setItem(preferenceKey('chart'), '{"main":"boll"}')
    assert.equal(readLayout().session?.hollow, true)
    assert.equal(readLayout().main.main, 'boll')
    setChartSharing(true, 'session')
    assert.equal(readLayout().main.hollow, true)
    assert.equal(readLayout().session, undefined)
    setChartSharing(false, 'main')
    assert.deepEqual(readLayout().session, readLayout().main)
    saveChart('session', { ...readLayout().main, hollow: false })
    assert.equal(readLayout().main.hollow, true)
    assert.equal(readLayout().session?.hollow, false)
  })
})

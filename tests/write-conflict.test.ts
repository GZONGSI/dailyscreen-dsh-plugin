/**
 * 写入冲突提示的持久化：刷新后仍能恢复原因与冲突身份，`dismiss` 不删持久记录，
 * 只有冲突收尾才按 id 清理。用最小内存替身替换 `globalThis.sessionStorage`，不依赖真实浏览器。
 *
 * 真实页面刷新无法在单进程测试里重演，因此直接调用模块导出的
 * `restorePersistedWriteConflict()` 走同一条恢复路径。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { CollaborationConflict } from '../src/contracts/collaboration.ts'
import {
  clearPersistedWriteConflict,
  currentWriteConflict,
  dismissWriteConflict,
  noteWriteConflict,
  readPersistedWriteConflict,
  restorePersistedWriteConflict,
  subscribeWriteConflict,
} from '../src/client/write-conflict.ts'

const STORAGE_KEY = 'dailyscreen.write-conflict'

interface MemoryStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

function memoryStorage(): { storage: MemoryStorage; values: Map<string, string> } {
  const values = new Map<string, string>()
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

function withSessionStorage<T>(storage: MemoryStorage, run: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  Object.defineProperty(globalThis, 'sessionStorage', { value: storage, configurable: true, writable: true })
  try {
    return run()
  } finally {
    if (descriptor === undefined) Reflect.deleteProperty(globalThis, 'sessionStorage')
    else Object.defineProperty(globalThis, 'sessionStorage', descriptor)
  }
}

/** 清空模块内存与持久记录，避免上一个用例的提示串到下一条。 */
function reset(): void {
  dismissWriteConflict()
  clearPersistedWriteConflict()
}

test('noteWriteConflict 持久化原因与冲突身份', () => {
  const { storage, values } = memoryStorage()
  withSessionStorage(storage, () => {
    reset()
    noteWriteConflict({ message: '同对象仍有在途 Agent 写入', conflict: null, conflictId: 'conflict-1' })

    assert.deepEqual(currentWriteConflict(), {
      message: '同对象仍有在途 Agent 写入',
      conflict: null,
      conflictId: 'conflict-1',
    })
    const saved = readPersistedWriteConflict()
    assert.equal(saved?.conflictId, 'conflict-1')
    assert.equal(saved?.message, '同对象仍有在途 Agent 写入')
    assert.equal(typeof saved?.at, 'number')

    const raw = values.get(STORAGE_KEY)
    assert.ok(raw !== undefined, '应按固定 key 写 sessionStorage')
    assert.equal((JSON.parse(raw) as { conflictId?: unknown }).conflictId, 'conflict-1')
  })
})

test('noteWriteConflict 未显式给身份时从冲突对象取', () => {
  const { storage } = memoryStorage()
  withSessionStorage(storage, () => {
    reset()
    const conflict = {
      conflictId: 'conflict-2',
      objectKind: 'candidate',
      objectId: '000001.SZ',
    } as unknown as CollaborationConflict
    noteWriteConflict({ message: '这次人工写入没有提交', conflict })

    assert.equal(currentWriteConflict()?.conflictId, 'conflict-2')
    assert.equal(readPersistedWriteConflict()?.conflictId, 'conflict-2')
  })
})

test('dismissWriteConflict 只清内存，刷新后按持久记录恢复', () => {
  const { storage } = memoryStorage()
  withSessionStorage(storage, () => {
    reset()
    noteWriteConflict({ message: '人工写入没有提交', conflict: null, conflictId: 'conflict-3' })
    dismissWriteConflict()
    assert.equal(currentWriteConflict(), null)
    assert.equal(readPersistedWriteConflict()?.conflictId, 'conflict-3')

    const restored = restorePersistedWriteConflict()
    assert.equal(restored?.conflictId, 'conflict-3')
    assert.equal(restored?.message, '人工写入没有提交')
    assert.equal(restored?.conflict, null, '刷新后没有冲突对象，只用消息与身份定位')
    assert.deepEqual(currentWriteConflict(), restored)
  })
})

test('clearPersistedWriteConflict 按冲突 id 清理，不影响另一条', () => {
  const { storage } = memoryStorage()
  withSessionStorage(storage, () => {
    reset()
    noteWriteConflict({ message: 'A', conflict: null, conflictId: 'conflict-a' })

    clearPersistedWriteConflict('conflict-b')
    assert.equal(readPersistedWriteConflict()?.conflictId, 'conflict-a')
    assert.equal(currentWriteConflict()?.conflictId, 'conflict-a')

    clearPersistedWriteConflict('conflict-a')
    assert.equal(readPersistedWriteConflict(), null)
    assert.equal(currentWriteConflict(), null)

    noteWriteConflict({ message: 'C', conflict: null, conflictId: 'conflict-c' })
    clearPersistedWriteConflict()
    assert.equal(readPersistedWriteConflict(), null)
    assert.equal(currentWriteConflict(), null)
  })
})

test('订阅先收到当前提示，收尾清理后收到 null', () => {
  const { storage } = memoryStorage()
  withSessionStorage(storage, () => {
    reset()
    noteWriteConflict({ message: '待裁决', conflict: null, conflictId: 'conflict-4' })
    const seen: (string | null)[] = []
    const unsubscribe = subscribeWriteConflict((notice) => seen.push(notice?.conflictId ?? null))
    assert.deepEqual(seen, ['conflict-4'])

    clearPersistedWriteConflict('conflict-4')
    assert.deepEqual(seen, ['conflict-4', null])
    unsubscribe()
  })
})

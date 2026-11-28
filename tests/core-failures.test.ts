/**
 * 共享启动失败预算：按数据目录 + 目标运行版本共享，解释器只作为诊断记录。
 *
 * 两端可能各自使用隔离 venv，却指向同一数据目录与同一运行版本；此时必须共享
 * 同一个自动重试上限，否则一端冷却、另一端继续敲坏版本。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import { CoreFailureStore } from '../src/host/core-failures.ts'
import { CORE_FAILURES_FILE } from '../src/host/core-files.ts'

const temps: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'dailyscreen-failures-'))
  temps.push(dir)
  return dir
}

after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

function store(dataDir: string, python: string, version = '0.9.0-core.1', now = () => 1_000_000): CoreFailureStore {
  return new CoreFailureStore({ dataDir, runVersion: version, python, now })
}

test('同一数据目录与运行版本共享预算，不同解释器不隔离', () => {
  const dir = tempDir()
  const web = store(dir, 'C:/venv-web/python.exe')
  const desktop = store(dir, 'C:/venv-desktop/python.exe')
  web.recordFailure({ code: 'startup-timeout', message: 'web 启动失败', durationMs: 5_000 })
  assert.notEqual(desktop.state, null, '另一个解释器必须读到同一目标的预算')
  assert.equal(desktop.state?.consecutive, 1)
  desktop.recordFailure({ code: 'startup-timeout', message: 'desktop 启动失败', durationMs: 5_000 })
  assert.equal(web.state?.consecutive, 2)
})

test('连续快速失败达到上限后共享冷却，正常争锁与长时间运行失败不计入', () => {
  let now = 1_000_000
  const dir = tempDir()
  const first = store(dir, 'python-a', '0.9.0-core.1', () => now)
  first.recordFailure({ code: 'data-dir-busy', message: '正常争锁', durationMs: 10 })
  first.recordFailure({ code: 'storage-unavailable', message: '活过一分钟后的失败', durationMs: 90_000 })
  assert.equal(first.state === null, true, '这两类失败都不进入预算')

  first.recordFailure({ code: 'startup-timeout', message: '1', durationMs: 1_000 })
  now += 1_000
  first.recordFailure({ code: 'startup-timeout', message: '2', durationMs: 1_000 })
  now += 1_000
  first.recordFailure({ code: 'startup-timeout', message: '3', durationMs: 1_000 })
  const capped = first.state
  assert.ok(capped !== null)
  assert.equal(capped.consecutive, 3)
  const until = first.blockedUntil()
  assert.ok(until !== null && until > now, '达到上限后应进入冷却')

  const secondInterpreter = store(dir, 'python-b', '0.9.0-core.1', () => now)
  assert.equal(secondInterpreter.blockedUntil(), until, '另一个解释器读到同一冷却')

  const otherVersion = store(dir, 'python-a', '0.9.0-core.2', () => now)
  assert.equal(otherVersion.state, null, '另一个目标运行版本有独立预算')
})

test('窗口外的失败重新计数，成功会清空本目标的预算', () => {
  let now = 1_000_000
  const dir = tempDir()
  const target = store(dir, 'python', '0.9.0-core.1', () => now)
  target.recordFailure({ code: 'startup-timeout', message: '1', durationMs: 1_000 })
  now += 11 * 60_000
  target.recordFailure({ code: 'startup-timeout', message: '2', durationMs: 1_000 })
  const restarted = target.state
  assert.ok(restarted !== null)
  assert.equal(restarted.consecutive, 1, '窗口外重新从 1 计数')

  target.recordSuccess()
  assert.equal(target.state, null)
  assert.equal(existsSync(path.join(dir, CORE_FAILURES_FILE)), false)
})

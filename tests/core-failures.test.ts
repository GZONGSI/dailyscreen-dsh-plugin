/**
 * 共享启动失败预算：按数据目录 + 目标运行版本共享，解释器只作为诊断记录。
 *
 * 两端可能各自使用隔离 venv，却指向同一数据目录与同一运行版本；此时必须共享
 * 同一个自动重试上限，否则一端冷却、另一端继续敲坏版本。预算文件是只追加的
 * 事件流：两个宿主同时记录也不会丢计数，同一实例的退出按 instanceId 去重。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

function store(dataDir: string, python: string, version = '0.9.0-core.2', now = () => 1_000_000): CoreFailureStore {
  return new CoreFailureStore({ dataDir, runVersion: version, python, now })
}

test('同一数据目录与运行版本共享预算，不同解释器不隔离', () => {
  const dir = tempDir()
  const web = store(dir, 'C:/venv-web/python.exe')
  const desktop = store(dir, 'C:/venv-desktop/python.exe')
  web.recordFailure({ code: 'startup-timeout', message: 'web 启动失败', durationMs: 5_000, instanceId: 'core-a' })
  assert.notEqual(desktop.state, null, '另一个解释器必须读到同一目标的预算')
  assert.equal(desktop.state?.consecutive, 1)
  desktop.recordFailure({ code: 'startup-timeout', message: 'desktop 启动失败', durationMs: 5_000, instanceId: 'core-b' })
  assert.equal(web.state?.consecutive, 2)
})

test('两个宿主同时看到同一个实例退出时只计一次', () => {
  const dir = tempDir()
  const web = store(dir, 'C:/venv-web/python.exe')
  const desktop = store(dir, 'C:/venv-desktop/python.exe')
  web.recordFailure({ code: 'core-exited', message: 'web 观察到退出', durationMs: 300, instanceId: 'core-crashed' })
  desktop.recordFailure({ code: 'core-exited', message: 'desktop 观察到退出', durationMs: 300, instanceId: 'core-crashed' })
  assert.equal(web.state?.consecutive, 1, '同一个 Core 实例的退出不能按观察者数量重复计数')
  assert.equal(desktop.state?.consecutive, 1)
  assert.equal(web.state?.lastInstanceId, 'core-crashed')
})

test('连续快速失败达到上限后共享冷却，正常争锁与长时间运行失败不计入', () => {
  let now = 1_000_000
  const dir = tempDir()
  const first = store(dir, 'python-a', '0.9.0-core.2', () => now)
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

  const secondInterpreter = store(dir, 'python-b', '0.9.0-core.2', () => now)
  assert.equal(secondInterpreter.blockedUntil(), until, '另一个解释器读到同一冷却')

  const otherVersion = store(dir, 'python-a', '0.9.0-core.3', () => now)
  assert.equal(otherVersion.state, null, '另一个目标运行版本有独立预算')
})

test('窗口外的失败重新计数，成功事件会清空本目标的预算', () => {
  let now = 1_000_000
  const dir = tempDir()
  const target = store(dir, 'python', '0.9.0-core.2', () => now)
  target.recordFailure({ code: 'startup-timeout', message: '1', durationMs: 1_000 })
  now += 11 * 60_000
  target.recordFailure({ code: 'startup-timeout', message: '2', durationMs: 1_000 })
  const restarted = target.state
  assert.ok(restarted !== null)
  assert.equal(restarted.consecutive, 1, '窗口外重新从 1 计数')

  target.recordSuccess()
  assert.equal(target.state, null, '成功事件之前的失败不再计入')
  assert.equal(existsSync(path.join(dir, CORE_FAILURES_FILE)), true, '成功事件也追加在文件里，不做删除式清空')
  assert.match(readFileSync(path.join(dir, CORE_FAILURES_FILE), 'utf8'), /"ok":true/)
})

test('旧格式的单对象预算仍可读，并换算成等价失败次数', () => {
  const dir = tempDir()
  writeFileSync(
    path.join(dir, CORE_FAILURES_FILE),
    JSON.stringify({
      version: '0.9.0-core.2',
      python: 'C:/Python314/python.exe',
      consecutive: 2,
      lastAt: new Date(1_000_000).toISOString(),
      lastCode: 'startup-timeout',
      lastMessage: '旧记录',
    }),
    'utf8',
  )
  const target = store(dir, 'python')
  const state = target.state
  assert.ok(state !== null)
  assert.equal(state.consecutive, 2)
  assert.equal(state.lastCode, 'startup-timeout')
})

test('另一个运行版本的成功事件不能清掉本版本的失败', () => {
  const dir = tempDir()
  const target = store(dir, 'python', '0.9.0-core.2')
  const otherVersion = store(dir, 'python', '0.9.0-core.3')
  target.recordFailure({ code: 'startup-timeout', message: 'v2-1', durationMs: 1_000, instanceId: 'v2-a' })
  target.recordFailure({ code: 'startup-timeout', message: 'v2-2', durationMs: 1_000, instanceId: 'v2-b' })
  otherVersion.recordSuccess()
  assert.equal(target.state?.consecutive, 2, '版本 3 的成功只清版本 3 的预算')
  target.recordSuccess()
  assert.equal(target.state, null)
})

test('两路并发追加不会丢事件', async () => {
  const dir = tempDir()
  const script = [
    "import { appendFileSync } from 'node:fs'",
    'const { FAIL_FILE, FAIL_AT, FAIL_INSTANCE } = process.env',
    "appendFileSync(FAIL_FILE, JSON.stringify({version:'0.9.0-core.2',python:'p',at:FAIL_AT,code:'startup-timeout',message:'concurrent',durationMs:1,instanceId:FAIL_INSTANCE})+'\\n')",
  ].join('\n')
  const file = path.join(dir, CORE_FAILURES_FILE)
  const { spawnSync } = await import('node:child_process')
  const at = new Date(1_000_000).toISOString()
  const runs = Array.from({ length: 6 }, (_, index) =>
    spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: { ...process.env, FAIL_FILE: file, FAIL_AT: at, FAIL_INSTANCE: `core-${index}` },
    }),
  )
  for (const run of runs) assert.equal(run.status, 0, run.stderr)
  const target = store(dir, 'python')
  assert.equal(target.state?.consecutive, 6, '每个实例的事件都要读到')
})

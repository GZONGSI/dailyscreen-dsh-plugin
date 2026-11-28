/**
 * 数据目录记录测试：端点、启动失败与锁文件的严格读取，目录等价判断、进程存活探测、
 * 诊断日志尾部，以及只清理「属于本实例 / 确实已死」的连接记录。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import {
  CORE_ENDPOINT_FILE,
  CORE_LOCK_FILE,
  CORE_LOG_FILE,
  CORE_STARTUP_FILE,
  canonicalDir,
  isProcessAlive,
  readActiveCoreEndpoint,
  readCoreEndpoint,
  readCoreLock,
  readCoreLogTail,
  readCoreStartupFailure,
  sameDir,
} from '../src/host/core-files.ts'
import type { CoreEndpoint, CoreStartupFailure } from '../src/host/core-files.ts'

const temps: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'dailyscreen-corefiles-'))
  temps.push(dir)
  return dir
}

function writeJson(dir: string, name: string, value: unknown): void {
  writeFileSync(path.join(dir, name), JSON.stringify(value), 'utf8')
}

const endpoint: CoreEndpoint = {
  protocol: 1,
  instanceId: 'core-1',
  dataDir: 'C:/data/dailyscreen',
  host: '127.0.0.1',
  port: 51234,
  token: 'secret-token',
  pid: 4321,
  startedAt: '2026-11-28T08:00:00.000Z',
  runVersion: '0.8.0-native.30',
  python: 'C:/Python314/python.exe',
  schemaVersion: 21,
  capabilities: ['read', 'execute', 'receipt'],
}

const startupFailure: CoreStartupFailure = {
  at: '2026-11-28T08:00:01.000Z',
  pid: 4321,
  attempt: 'attempt-1',
  code: 'spawn-failed',
  message: 'python 立即退出',
  durationMs: 250,
  dataDir: 'C:/data/dailyscreen',
}

/** 起一个立刻退出的子进程，返回一个系统认为已经退出的 pid。 */
async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true })
  const pid = child.pid
  assert.equal(typeof pid, 'number', '子进程应当有 pid')
  await once(child, 'exit')
  // Windows 上进程句柄释放可能比 exit 事件晚一点；等到系统真的查不到它。
  const deadline = Date.now() + 5_000
  while (pid !== undefined && isProcessAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.equal(pid !== undefined && isProcessAlive(pid), false, '子进程应当已经退出')
  return pid as number
}

after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

test('连接记录可以原样读回，缺失或形状不符时为 null', () => {
  const dir = tempDir()
  assert.equal(readCoreEndpoint(dir), null, '文件不存在不应抛错')

  writeJson(dir, CORE_ENDPOINT_FILE, endpoint)
  assert.deepEqual(readCoreEndpoint(dir), endpoint)

  // JSON 损坏
  writeFileSync(path.join(dir, CORE_ENDPOINT_FILE), '{ 不是 json', 'utf8')
  assert.equal(readCoreEndpoint(dir), null)

  // 必需字段类型错误
  writeJson(dir, CORE_ENDPOINT_FILE, { ...endpoint, port: '51234' })
  assert.equal(readCoreEndpoint(dir), null)
  writeJson(dir, CORE_ENDPOINT_FILE, { ...endpoint, pid: 0 })
  assert.equal(readCoreEndpoint(dir), null)
  writeJson(dir, CORE_ENDPOINT_FILE, { ...endpoint, token: '' })
  assert.equal(readCoreEndpoint(dir), null)
  writeJson(dir, CORE_ENDPOINT_FILE, { ...endpoint, capabilities: ['read', 3] })
  assert.equal(readCoreEndpoint(dir), null)

  // 顶层不是对象
  writeJson(dir, CORE_ENDPOINT_FILE, ['read'])
  assert.equal(readCoreEndpoint(dir), null)
})

test('目录等价判断处理结尾分隔符、相对写法与 Windows 大小写', () => {
  const dir = tempDir()
  const other = tempDir()

  assert.equal(canonicalDir(dir), path.resolve(dir))
  assert.equal(sameDir(dir, `${dir}${path.sep}`), true)
  assert.equal(sameDir(dir, path.join(dir, '..', path.basename(dir))), true)
  assert.equal(sameDir(dir, path.relative(process.cwd(), dir)), true)
  assert.equal(sameDir(dir, other), false)
  if (process.platform === 'win32') assert.equal(sameDir(dir, dir.toUpperCase()), true)
})

test('启动失败记录严格校验必需字段', () => {
  const dir = tempDir()
  assert.equal(readCoreStartupFailure(dir), null)

  writeJson(dir, CORE_STARTUP_FILE, startupFailure)
  assert.deepEqual(readCoreStartupFailure(dir), startupFailure)

  writeJson(dir, CORE_STARTUP_FILE, { ...startupFailure, durationMs: '250' })
  assert.equal(readCoreStartupFailure(dir), null)
  writeJson(dir, CORE_STARTUP_FILE, { ...startupFailure, pid: -1 })
  assert.equal(readCoreStartupFailure(dir), null)
  writeJson(dir, CORE_STARTUP_FILE, { ...startupFailure, message: '' })
  assert.equal(readCoreStartupFailure(dir), null)
})

test('锁文件只要求 pid，可选字段形状不对就丢弃', () => {
  const dir = tempDir()
  assert.equal(readCoreLock(dir), null)

  writeFileSync(path.join(dir, CORE_LOCK_FILE), '{ broken', 'utf8')
  assert.equal(readCoreLock(dir), null)

  writeJson(dir, CORE_LOCK_FILE, { pid: 42 })
  assert.deepEqual(readCoreLock(dir), { pid: 42 })

  writeJson(dir, CORE_LOCK_FILE, { pid: 42, hostPid: 43, startedAt: '2026-11-28T08:00:00.000Z' })
  assert.deepEqual(readCoreLock(dir), { pid: 42, hostPid: 43, startedAt: '2026-11-28T08:00:00.000Z' })

  writeJson(dir, CORE_LOCK_FILE, { pid: 42, hostPid: 0, startedAt: '' })
  assert.deepEqual(readCoreLock(dir), { pid: 42 })

  writeJson(dir, CORE_LOCK_FILE, { pid: '42' })
  assert.equal(readCoreLock(dir), null)
  writeJson(dir, CORE_LOCK_FILE, { pid: 0 })
  assert.equal(readCoreLock(dir), null)
})

test('进程存活探测：本进程为真，非法 pid 与已退出进程为假', async () => {
  assert.equal(isProcessAlive(process.pid), true)
  assert.equal(isProcessAlive(0), false)
  assert.equal(isProcessAlive(-1), false)
  assert.equal(isProcessAlive(1.5), false)
  assert.equal(isProcessAlive(await exitedPid()), false)
})

test('诊断日志只返回尾部若干行，缺失时为空的数组', () => {
  const dir = tempDir()
  assert.deepEqual(readCoreLogTail(dir), [])

  writeFileSync(path.join(dir, CORE_LOG_FILE), 'one\r\ntwo\nthree\n\n\n', 'utf8')
  assert.deepEqual(readCoreLogTail(dir, 2), ['two', 'three'])
  assert.deepEqual(readCoreLogTail(dir), ['one', 'two', 'three'])

  const many = Array.from({ length: 25 }, (_, index) => `line-${index + 1}`).join('\n')
  writeFileSync(path.join(dir, CORE_LOG_FILE), `${many}\n`, 'utf8')
  const tail = readCoreLogTail(dir)
  assert.equal(tail.length, 20)
  assert.equal(tail[0], 'line-6')
  assert.equal(tail.at(-1), 'line-25')
})

test('readActiveCoreEndpoint 只返回仍属于活动锁持有者的记录', async () => {
  const dir = tempDir()
  assert.equal(readActiveCoreEndpoint(dir), null, '没有锁和记录时为 null')

  // 有记录但没有锁：按陈旧记录处理，绝不据此展示 PID。
  writeJson(dir, CORE_ENDPOINT_FILE, { ...endpoint, pid: process.pid })
  assert.equal(readActiveCoreEndpoint(dir), null)

  // 锁与记录属于同一活进程：返回记录。
  writeJson(dir, CORE_LOCK_FILE, { pid: process.pid })
  assert.deepEqual(readActiveCoreEndpoint(dir), { ...endpoint, pid: process.pid })

  // 锁指向另一个活进程，记录不属于持锁者：不返回。
  writeJson(dir, CORE_LOCK_FILE, { pid: process.ppid })
  assert.equal(readActiveCoreEndpoint(dir), null)

  // 锁的进程已退出：不返回，即使记录里的 PID 恰好还被系统复用。
  const dead = await exitedPid()
  writeJson(dir, CORE_LOCK_FILE, { pid: dead })
  writeJson(dir, CORE_ENDPOINT_FILE, { ...endpoint, pid: dead })
  assert.equal(readActiveCoreEndpoint(dir), null)
})

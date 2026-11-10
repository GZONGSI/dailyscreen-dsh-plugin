/**
 * 数据目录锁：一个数据目录同时只允许一个活动 Core worker。
 *
 * 这里既测进程内的重复抢锁，也测真实子进程之间的竞态——
 * 独占创建是文件系统保证的，所以必须跨进程验证，不能只测同一个进程。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  LockBusyError,
  claimLock,
  readLock,
  releaseLock,
  writeLockOwner,
} from '../src/host/worker-lock.ts'

const tempDirs: string[] = []

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dailyscreen-lock-'))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

test('抢锁成功写入自己的身份，同进程再抢直接 busy', () => {
  const dir = makeDir()
  assert.equal(claimLock(dir, 'now'), null)

  const record = readLock(dir)
  assert.equal(record?.hostPid, process.pid)
  assert.equal(record?.pid, process.pid)

  assert.throws(() => claimLock(dir, 'now'), LockBusyError)
})

test('陈旧锁会被接管，且接管记录能报出来', () => {
  const dir = makeDir()
  const dead = 987_654
  writeFileSync(
    join(dir, 'worker.lock'),
    JSON.stringify({ pid: dead, hostPid: dead, startedAt: '2026-11-01T00:00:00.000Z' }),
    'utf8',
  )

  const stale = claimLock(dir, 'now')
  assert.equal(stale?.pid, dead)
  assert.equal(readLock(dir)?.hostPid, process.pid)
})

test('只删属于自己的锁', () => {
  const dir = makeDir()
  claimLock(dir, 'now')
  writeLockOwner(dir, { pid: 424_242, hostPid: process.pid, startedAt: 'now' })

  releaseLock(dir, process.pid)
  assert.equal(readLock(dir)?.pid, 424_242, 'pid 对不上时不能删别人的锁')

  releaseLock(dir, 424_242)
  assert.equal(readLock(dir), null)
})

test('真实子进程先抢到锁时，本进程必须 busy', async () => {
  const dir = makeDir()
  const script = join(dir, 'child.mjs')
  writeFileSync(
    script,
    [
      `import { claimLock } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '..', 'src', 'host', 'worker-lock.ts')).href)}`,
      `claimLock(process.argv[2], 'child')`,
      `process.stdout.write('claimed\\n')`,
      `setInterval(() => {}, 1000)`,
      '',
    ].join('\n'),
    'utf8',
  )

  const child = spawn(process.execPath, [script, dir], { stdio: ['ignore', 'pipe', 'inherit'] })
  const claimed = await new Promise<string>((resolve, reject) => {
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (chunk.includes('claimed')) resolve(chunk.trim())
    })
    child.on('exit', (code) => reject(new Error(`子进程提前退出：${String(code)}`)))
  })
  assert.equal(claimed, 'claimed')
  const childPid = child.pid
  assert.equal(readLock(dir)?.hostPid, childPid)

  assert.throws(() => claimLock(dir, 'parent'), LockBusyError)

  // 子进程退出后锁变成陈旧记录：下一个启动者接管，不会永久占死数据目录。
  const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()))
  child.kill('SIGKILL')
  await exited
  const taken = claimLock(dir, 'parent')
  assert.equal(taken?.hostPid, childPid)
  assert.equal(readLock(dir)?.hostPid, process.pid)
})

test('正在发布的空锁不能被当成陈旧锁删掉', () => {
  const dir = makeDir()
  // 独占创建成功、但内容还没落盘的瞬间：读不到，可它确实是别人的活动锁。
  writeFileSync(join(dir, 'worker.lock'), '', 'utf8')

  assert.equal(readLock(dir), null)
  assert.throws(() => claimLock(dir, 'now'), LockBusyError, '发布窗口内必须按占用处理')
  assert.equal(readFileSync(join(dir, 'worker.lock'), 'utf8'), '', '不能删别人的活动锁')
})

test('过了宽限期仍是空锁/坏锁，才按陈旧锁接管', () => {
  const dir = makeDir()
  const lockPath = join(dir, 'worker.lock')
  writeFileSync(lockPath, '{坏掉的 JSON', 'utf8')
  const old = (Date.now() - 60_000) / 1000
  utimesSync(lockPath, old, old)

  assert.equal(readLock(dir), null)
  assert.equal(claimLock(dir, 'now'), null)
  assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).hostPid, process.pid)
})

test('写锁采用原子替换：不留临时文件，读者看不到空文件', () => {
  const dir = makeDir()
  claimLock(dir, 'now')
  writeLockOwner(dir, { pid: 424_242, hostPid: process.pid, startedAt: 'now' })

  assert.equal(readLock(dir)?.pid, 424_242)
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.includes('worker.lock')),
    ['worker.lock'],
  )
})

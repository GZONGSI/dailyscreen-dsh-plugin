/**
 * CoreClient 生命周期测试：跑真实的 Python worker，覆盖握手、调用、回执、
 * EOF 收尾、意外退出后的有界重启，以及数据目录的单 worker 约束。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { after, test } from 'node:test'

import { CoreClient, CoreClientError } from '../src/host/core-client.ts'
import type { SubprocessHandle, SubprocessOutcome, SubprocessService } from '../src/host/subprocess.ts'
import { createLocalSubprocess, isAlive, makeTempDir, removeDir, repoRoot, waitFor, workerPython } from './harness.ts'

const tempDirs: string[] = []

function newDataDir(): string {
  const dir = makeTempDir()
  tempDirs.push(dir)
  return dir
}

function newClient(dataDir: string, overrides: Partial<ConstructorParameters<typeof CoreClient>[0]> = {}): CoreClient {
  return new CoreClient({
    subprocess: createLocalSubprocess(),
    python: workerPython(),
    dataDir,
    pluginRoot: repoRoot,
    ...overrides,
  })
}

/** 读取当前 worker 的 pid；没有 worker 就断言失败。 */
function pidOf(client: CoreClient): number {
  const pid = client.runtime.pid
  assert.equal(typeof pid, 'number', `期望 worker 已启动（phase ${client.runtime.phase}）`)
  return pid as number
}

after(() => {
  for (const dir of tempDirs) removeDir(dir)
})

test('start() 完成握手，锁文件记录的正是这个 worker', async () => {
  const dataDir = newDataDir()
  const client = newClient(dataDir)
  try {
    await client.start()
    assert.equal(client.runtime.phase, 'ready')
    assert.equal(client.protocol, 1)
    const workerPid = pidOf(client)
    assert.ok(isAlive(workerPid), 'worker 进程应当存在')

    const lock = JSON.parse(readFileSync(path.join(dataDir, 'worker.lock'), 'utf8'))
    assert.equal(lock.pid, workerPid)
    assert.equal(lock.hostPid, process.pid)
  } finally {
    await client.stop()
  }
})

test('一次调用写入回执，重放返回 replayed，回执可按 requestId 读回', async () => {
  const dataDir = newDataDir()
  const client = newClient(dataDir)
  try {
    const status = await client.read('system.status')
    assert.equal(status.receipts, 0)
    assert.equal(status.dataDir, dataDir)

    const requestId = 'req-core-1'
    const actor = { id: 'test-actor', label: '测试' }
    const command = { name: 'smoke.echo', input: { message: '你好' } }
    const first = await client.execute({ requestId, actor, command })
    assert.equal(first.status, 'committed')
    assert.ok(first.receipt !== null, 'committed 必须有回执')
    assert.equal(first.receipt.requestId, requestId)
    assert.equal(first.receipt.actorId, 'test-actor')
    assert.equal(first.result.echo, '你好')

    const replay = await client.execute({ requestId, actor, command })
    assert.equal(replay.status, 'replayed')
    assert.ok(replay.receipt !== null, 'replayed 必须有回执')
    assert.equal(replay.receipt.createdAt, first.receipt.createdAt, '重放不得覆盖既有回执')

    // 同一个 requestId 换了内容：宁可报冲突，也不能悄悄改掉已经落库的事实
    await assert.rejects(
      () => client.execute({ requestId, actor, command: { name: 'smoke.echo', input: { message: '别的' } } }),
      (error: unknown) => (error as { code?: string }).code === 'request-conflict',
    )

    const readBack = await client.receipt(requestId)
    assert.equal(readBack.receipt.requestId, requestId)
    assert.equal(readBack.result.echo, '你好')

    const after = await client.read('system.status')
    assert.equal(after.receipts, 1)
  } finally {
    await client.stop()
  }
})

test('stop() 后 worker 进程消失、锁文件清理', async () => {
  const dataDir = newDataDir()
  const client = newClient(dataDir)
  await client.start()
  const workerPid = pidOf(client)

  await client.stop()
  assert.equal(client.runtime.phase, 'stopped')
  assert.equal(await waitFor(() => !isAlive(workerPid), 10_000), true, 'worker 应当在收尾后退出')
  assert.equal(existsSync(path.join(dataDir, 'worker.lock')), false)

  // 幂等：重复 stop 不抛错
  await client.stop()
})

test('意外退出后只做一次有界重启，再退出则停在 failed', async () => {
  const dataDir = newDataDir()
  const client = newClient(dataDir)
  try {
    await client.start()
    const firstPid = pidOf(client)

    process.kill(firstPid, 'SIGKILL')
    const restarted = await waitFor(
      () => client.runtime.phase === 'ready' && client.runtime.pid !== firstPid,
      25_000,
    )
    assert.equal(restarted, true, `应当自动重启一次（当前 ${client.runtime.phase}）`)
    assert.equal(client.runtime.restartCount, 1)
    assert.equal(client.runtime.lastExit?.unexpected, true)

    // 重启后仍然可以正常业务调用
    const result = await client.execute({
      requestId: 'after-restart',
      actor: { id: 'test' },
      command: { name: 'smoke.echo', input: { message: '重启后' } },
    })
    assert.equal(result.status, 'committed')

    const secondPid = pidOf(client)
    process.kill(secondPid, 'SIGKILL')
    const failed = await waitFor(() => client.runtime.phase === 'failed', 25_000)
    assert.equal(failed, true, `第二次意外退出后应停在 failed（当前 ${client.runtime.phase}）`)
    assert.equal(client.runtime.restartCount, 1, '不得无限重启')
  } finally {
    await client.stop()
  }
})

test('未持有 OS 锁的旧 PID 记录不会阻止新 worker', async () => {
  const dataDir = newDataDir()
  const lockPath = path.join(dataDir, 'worker.lock')

  // 模拟强杀后 PID 已被无关进程复用。
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, hostPid: process.pid }), 'utf8')
  const client = newClient(dataDir)
  try {
    await client.start()
    assert.equal(client.runtime.phase, 'ready')
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
    assert.equal(lock.pid, client.runtime.pid, '启动后锁应换成本进程的 worker')
  } finally {
    await client.stop()
  }
})

test('旧 worker 未确认退出前保留占用，拒绝再次启动', async () => {
  const dataDir = newDataDir()
  const real = createLocalSubprocess()
  let exit: (outcome: {exitCode:number;signal:null}) => void = () => {}
  const done = new Promise<{exitCode:number;signal:null}>((resolve) => { exit = resolve })
  let spawns = 0
  const client = newClient(dataDir, {
    readyTimeoutMs: 200,
    shutdownTimeoutMs: 20,
    subprocess: { spawn(spec) {
      if (++spawns > 1) return real.spawn(spec)
      return {stdout:new PassThrough(),done,terminate(){},waitForExit:async()=>false}
    } },
  })
  const keepAlive = setInterval(() => {}, 1000)
  try {
    await assert.rejects(client.start(), {code:'worker-still-running'})
    await assert.rejects(client.start(), {code:'worker-still-running'})
    assert.equal(spawns, 1)
    exit({exitCode:1,signal:null})
    await done
    const healthy = newClient(dataDir)
    try { await healthy.start(); assert.equal(healthy.runtime.phase,'ready') }
    finally { await healthy.stop() }
  } finally {
    exit({exitCode:1,signal:null})
    await client.stop()
    clearInterval(keepAlive)
  }
})

test('握手失败会放掉锁，同一个数据目录随后仍能启动', async () => {
  const dataDir = newDataDir()
  const lockPath = path.join(dataDir, 'worker.lock')
  // 用 node 冒充解释器：它能启动，但不是我们的 worker，握手必然失败。
  const broken = newClient(dataDir, { python: process.execPath })
  await assert.rejects(broken.start())
  assert.equal(broken.runtime.phase, 'failed')
  assert.equal(existsSync(lockPath), false, '握手失败也必须放掉锁，否则重试永远撞 data-dir-busy')
  await broken.stop()

  const healthy = newClient(dataDir)
  try {
    await healthy.start()
    assert.equal(healthy.runtime.phase, 'ready')
  } finally {
    await healthy.stop()
  }
})

for (const ending of ['startup-error', 'eof'] as const) {
  test(`启动时进程先退出，仍消费随后排空的 ${ending} 并允许重试`, { timeout: 10_000 }, async () => {
    const dataDir = newDataDir()
    const stdout = new PassThrough()
    let exit: (outcome: SubprocessOutcome) => void = () => {}
    const done = new Promise<SubprocessOutcome>((resolve) => { exit = resolve })
    const real = createLocalSubprocess()
    let spawned = 0
    const client = newClient(dataDir, {
      // 同一客户端还要启动真实 Python worker，给慢速 Windows CI 留握手余量。
      readyTimeoutMs: 5_000,
      subprocess: {
        spawn(spec) {
          spawned += 1
          if (spawned > 1) return real.spawn(spec)
          return {
            stdout,
            done,
            terminate() {},
            waitForExit: () => done.then(() => true),
          }
        },
      },
    })
    const keepAlive = setInterval(() => {}, 1_000)
    try {
      const failed = assert.rejects(client.start(), {
        code: ending === 'startup-error' ? 'data-dir-busy' : 'worker-exited',
      })
      exit({ exitCode: 1, signal: null })
      // exit 不保证 stdout 已经排空，下一轮才交付最后的错误帧或 EOF。
      await new Promise<void>((resolve) => setImmediate(resolve))
      stdout.end(ending === 'startup-error' ? `${JSON.stringify({
        type: 'startup-error', protocol: 1,
        error: { code: 'data-dir-busy', message: '数据目录已有活动 Core worker' },
      })}\n` : undefined)
      await failed

      assert.equal(client.runtime.phase, 'failed')
      assert.equal(client.runtime.restartCount, 0, '明确的启动失败不消耗受管重启次数')
      assert.equal(spawned, 1)
      assert.equal(client.protocol, null)
      if (ending === 'startup-error') assert.match(client.runtime.lastExit?.reason ?? '', /已有活动 Core worker/)

      await client.start()
      assert.equal(client.runtime.phase, 'ready')
      assert.equal(spawned, 2)
      assert.equal((await client.read('system.status')).workerPid, client.runtime.pid)
    } finally {
      exit({ exitCode: 1, signal: null })
      await client.stop()
      stdout.destroy()
      clearInterval(keepAlive)
    }
  })
}

test('握手失败后立刻重试：旧进程的迟到退出不会破坏新 worker', async () => {
  const dataDir = newDataDir()
  const lockPath = path.join(dataDir, 'worker.lock')
  const real = createLocalSubprocess()
  let spawned = 0
  // 第一次 spawn 给一个「迟迟不退出」的假 worker：握手失败、等待退出超时，
  // 它会在新 worker 起来之后才退出——这正是会串台的窗口。
  const subprocess: SubprocessService = {
    spawn(spec) {
      spawned += 1
      if (spawned === 1) {
        return real.spawn({ ...spec, argv: [process.execPath, '-e', 'setTimeout(() => {}, 400)'] })
      }
      return real.spawn(spec)
    },
  }
  const client = newClient(dataDir, { subprocess, shutdownTimeoutMs: 50 })
  try {
    await assert.rejects(client.start())
    assert.equal(client.runtime.phase, 'failed')

    await client.start()
    assert.equal(client.runtime.phase, 'ready')
    const workerPid = pidOf(client)

    // 等旧进程真的退出（400ms 之后），它的 done 回调必须被忽略。
    await new Promise((resolve) => setTimeout(resolve, 700))
    assert.equal(client.runtime.phase, 'ready', '迟到的退出回调不能把新 worker 判成失败')
    assert.equal(pidOf(client), workerPid)
    assert.equal(isAlive(workerPid), true)

    const status = await client.read('system.status')
    assert.equal(status.workerPid, workerPid, '新 worker 仍然能正常应答')
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, workerPid)
  } finally {
    await client.stop()
  }
})

test('异步命令受理（accepted）不伪造业务回执', () => {
  const accepted = CoreClient.toExecuteResult({
    requestId: 'req-async-accepted',
    status: 'accepted',
    receipt: null,
    result: { status: 'accepted', runId: 'monrun-1', targetDates: ['2026-11-13'] },
  })
  assert.equal(accepted.status, 'accepted')
  assert.equal(accepted.receipt, null, '受理阶段没有已提交回执')
  assert.equal(accepted.result.runId, 'monrun-1')
  assert.equal(accepted.result.status, 'accepted')

  assert.throws(
    () => CoreClient.toExecuteResult({ requestId: 'req-bad-status', status: 'unknown' }),
    (error: unknown) => error instanceof CoreClientError && error.code === 'invalid-result',
  )
})

test('worker 的 stdin 异步出错时拒绝等待中的请求，而不是抛出未捕获异常', async () => {
  const dataDir = newDataDir()
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let settleDone: (outcome: { exitCode: number | null; signal: NodeJS.Signals | null }) => void = () => {}
  const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    settleDone = resolve
  })
  const handle: SubprocessHandle = {
    stdin,
    stdout,
    stderr: new PassThrough(),
    done,
    terminate() {
      settleDone({ exitCode: null, signal: 'SIGTERM' })
    },
    waitForExit: () => Promise.resolve(false),
  }
  const client = newClient(dataDir, { subprocess: { spawn: () => handle }, shutdownTimeoutMs: 100 })
  const starting = client.start()
  // 让握手帧先到：否则错误只会落在启动阶段，测不到「请求在途」这条路径。
  stdout.write(`${JSON.stringify({
    type: 'ready',
    protocol: 1,
    pid: 4_242,
    dataDir,
    dbPath: path.join(dataDir, 'dailyscreen.sqlite3'),
    schemaVersion: 2,
    python: '3.14.6',
    capabilities: ['read', 'execute', 'receipt'],
  })}\n`)
  await starting
  assert.equal(client.runtime.phase, 'ready')

  const pending = client.read('system.status')
  // 等请求真的挂上等待表（read → start → 写帧是异步的），再来模拟管道异步报错。
  await new Promise((resolve) => setTimeout(resolve, 50))
  stdin.emit('error', new Error('EPIPE: broken pipe'))
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof CoreClientError)
    assert.equal(error.code, 'write-failed')
    return true
  })
  await client.stop()
})

/**
 * CoreClient 生命周期测试：真实 detached Core、连接记录发现、双宿主共用、
 * 连接中断后的有界重启、共享失败预算、陈旧记录、无响应实例与空闲收尾。
 *
 * 进程身份一律以 Core 发布的连接记录为准：Windows 上 venv 的 `python.exe`
 * 是重定向器，`spawn` 的 PID 与实际打开数据库的解释器不同。
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import path from 'node:path'
import { after, test } from 'node:test'

import { CoreClient, CoreClientError } from '../src/host/core-client.ts'
import { CoreFailureStore } from '../src/host/core-failures.ts'
import { readCoreEndpoint, readCoreLock, type CoreEndpoint } from '../src/host/core-files.ts'
import { isAlive, makeTempDir, removeDir, repoRoot, waitFor, workerPython } from './harness.ts'

const tempDirs: string[] = []
const extraChildren: ChildProcess[] = []
const idleEnv = { DAILYSCREEN_CORE_IDLE_SECONDS: '1.2', DAILYSCREEN_CORE_SETTLE_SECONDS: '3' }

function newDataDir(): string {
  const dir = makeTempDir()
  tempDirs.push(dir)
  return dir
}

function newClient(dataDir: string, overrides: Partial<ConstructorParameters<typeof CoreClient>[0]> = {}): CoreClient {
  return new CoreClient({
    python: workerPython(),
    dataDir,
    pluginRoot: repoRoot,
    runVersion: '0.0.0-core-test',
    env: { ...process.env, ...idleEnv },
    ...overrides,
  })
}

function pidOf(client: CoreClient): number {
  const pid = client.runtime.pid
  assert.equal(typeof pid, 'number', `期望已连接 Core（当前 ${client.runtime.phase}）`)
  return pid as number
}

async function waitReady(client: CoreClient, timeoutMs = 30_000): Promise<void> {
  const ready = await waitFor(() => client.runtime.phase === 'ready', timeoutMs)
  assert.equal(ready, true, `应当在 ${timeoutMs}ms 内连上 Core（当前 ${client.runtime.phase}：${client.runtime.lastExit?.reason ?? ''}）`)
}

async function waitPhase(client: CoreClient, phase: string, timeoutMs = 30_000): Promise<void> {
  const reached = await waitFor(() => client.runtime.phase === phase, timeoutMs)
  assert.equal(reached, true, `应当到达 ${phase}（当前 ${client.runtime.phase}）`)
}

async function killCore(client: CoreClient): Promise<number> {
  const pid = pidOf(client)
  process.kill(pid, 'SIGKILL')
  return pid
}

/** 等数据目录完全空闲（连接记录与锁都释放）。 */
async function waitIdle(dataDir: string, timeoutMs = 20_000): Promise<boolean> {
  return waitFor(
    () => !existsSync(path.join(dataDir, 'core-endpoint.json')) && !existsSync(path.join(dataDir, 'worker.lock')),
    timeoutMs,
  )
}

function writeEndpoint(dataDir: string, overrides: Partial<CoreEndpoint> = {}): CoreEndpoint {
  const record: CoreEndpoint = {
    protocol: 2,
    instanceId: 'core-stale-dead',
    dataDir: path.resolve(dataDir),
    host: '127.0.0.1',
    port: 9,
    token: '0'.repeat(64),
    pid: 999_999,
    startedAt: new Date().toISOString(),
    runVersion: '0.0.0-core-test',
    python: '3.14.6',
    schemaVersion: 25,
    capabilities: ['read', 'execute', 'receipt', 'heartbeat', 'multi-connection'],
    ...overrides,
  }
  writeFileSync(path.join(dataDir, 'core-endpoint.json'), JSON.stringify(record), 'utf8')
  return record
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close()
        reject(new Error('无法分配回环端口'))
        return
      }
      const port = address.port
      server.close(() => resolve(port))
    })
  })
}

/** 伪造一次候选启动失败记录；attempt 必须与注入 spawner 收到的环境变量一致。 */
function writeStartupFailure(
  dataDir: string,
  attempt: string | undefined,
  code = 'data-dir-busy',
  message = '数据目录已有活动 Core worker',
): void {
  assert.ok(attempt !== undefined && attempt !== '', '候选必须带 attempt')
  writeFileSync(
    path.join(dataDir, 'core-startup.json'),
    JSON.stringify({
      at: new Date().toISOString(),
      pid: 4242,
      attempt,
      code,
      message,
      durationMs: 100,
      dataDir: path.resolve(dataDir),
    }),
    'utf8',
  )
}

/** 启动一个只持有数据目录锁、不开监听的 Python 进程，模拟旧版插件或卡住的候选。 */async function startLockHolder(dataDir: string): Promise<{ pid: number; stop: () => void }> {
  const script = [
    'import sys, time',
    'from pathlib import Path',
    'from dailyscreen_plugin.worker_lock import WorkerLock',
    'lock = WorkerLock(Path(sys.argv[1]))',
    "print('held', flush=True)",
    'time.sleep(120)',
    'lock.close()',
  ].join('\n')
  const child = spawn(workerPython(), ['-c', script, dataDir], {
    env: { ...process.env, PYTHONPATH: path.join(repoRoot, 'python', 'src'), PYTHONIOENCODING: 'utf-8' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  extraChildren.push(child)
  const lockPath = path.join(dataDir, 'worker.lock')
  const appeared = await waitFor(() => existsSync(lockPath), 20_000)
  assert.equal(appeared, true, '锁记录应当在期限内出现')
  const lock = readCoreLock(dataDir)
  assert.ok(lock !== null, '锁记录必须可读')
  return {
    pid: lock.pid,
    stop: () => {
      if (isAlive(lock.pid)) process.kill(lock.pid, 'SIGKILL')
    },
  }
}

after(async () => {
  for (const child of extraChildren) {
    if (child.exitCode === null && child.pid !== undefined) {
      try {
        child.kill('SIGKILL')
      } catch {
        // 已经退出
      }
    }
  }
  for (const dir of tempDirs) {
    const record = readCoreEndpoint(dir)
    // 测试里可能用当前进程 PID 伪造记录；清理时绝不能把测试进程自己杀掉。
    if (record !== null && record.pid !== process.pid && isAlive(record.pid)) {
      try {
        process.kill(record.pid, 'SIGKILL')
      } catch {
        // 已经退出
      }
      // Windows 上进程的 cwd 会锁住目录：必须等它真正退出再删。
      await waitFor(() => !isAlive(record.pid), 10_000)
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        removeDir(dir)
        break
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
    }
  }
})

test('start() 启动 detached Core，连接记录与状态一致，业务调用可用', async () => {
  const dataDir = newDataDir()
  const client = newClient(dataDir)
  try {
    await client.start()
    assert.equal(client.runtime.phase, 'ready')
    assert.equal(client.protocol, 2)
    const pid = pidOf(client)
    assert.ok(isAlive(pid), 'Core 进程应当存在')

    const record = readCoreEndpoint(dataDir)
    assert.ok(record !== null, '应当发布连接记录')
    assert.equal(record.pid, pid)
    assert.equal(record.instanceId, client.runtime.instanceId)
    assert.equal(record.runVersion, '0.0.0-core-test')
    assert.equal(record.dataDir, path.resolve(dataDir))
    assert.equal(client.runtime.port, record.port)
    const lock = readCoreLock(dataDir)
    assert.equal(lock?.pid, pid, '锁记录必须指向同一个 Core')

    const requestId = 'req-lifecycle-1'
    const actor = { id: 'test-actor', label: '测试' }
    const command = { name: 'smoke.echo', input: { message: '你好' } }
    const first = await client.execute({ requestId, actor, command })
    assert.equal(first.status, 'committed')
    assert.ok(first.receipt !== null, 'committed 必须有回执')
    const replay = await client.execute({ requestId, actor, command })
    assert.equal(replay.status, 'replayed')
    assert.equal(replay.receipt?.createdAt, first.receipt?.createdAt, '重放不得覆盖既有回执')
    const readBack = await client.receipt(requestId)
    assert.equal(readBack.result.echo, '你好')
  } finally {
    await client.stop()
  }
})

test('本端停用只关闭自己的连接，另一端接入同一实例并读到同一笔写入', async () => {
  const dataDir = newDataDir()
  const web = newClient(dataDir)
  const desktop = newClient(dataDir)
  try {
    await web.start()
    const instanceId = web.runtime.instanceId
    const pid = pidOf(web)
    await web.execute({
      requestId: 'shared-write-1',
      actor: { id: 'web' },
      command: { name: 'smoke.echo', input: { message: '两端共用' } },
    })

    // 第一端停用：不再主动关闭共享 Core。握手身份应先拿到，再用于核对接回。
    const connectionId = web.connectionId
    assert.equal(typeof connectionId, 'string', '握手应返回可恢复的连接身份')
    await web.stop()
    assert.equal(web.runtime.phase, 'stopped')
    const record = readCoreEndpoint(dataDir)
    assert.equal(record?.instanceId, instanceId, '停用一端后共享 Core 仍应继续运行')

    await desktop.start()
    assert.equal(desktop.runtime.instanceId, instanceId)
    assert.equal(pidOf(desktop), pid, '另一端必须连到同一个 Core 进程')
    assert.equal(desktop.connectionId, connectionId, '宽限期内按原连接身份接回，而不是另开一条')
    const receipt = await desktop.receipt('shared-write-1')
    assert.equal(receipt.result.echo, '两端共用')

    await desktop.execute({
      requestId: 'shared-write-2',
      actor: { id: 'desktop' },
      command: { name: 'smoke.echo', input: { message: '桌面端写入' } },
    })
    await desktop.stop()
    assert.equal(await waitIdle(dataDir), true, '最后一端离开后 Core 应按空闲规则收尾')
    assert.equal(await waitFor(() => !isAlive(pid), 10_000), true, '空闲收尾后 Core 进程应当退出')
  } finally {
    await web.stop()
    await desktop.stop()
  }
})

test('同一 Profile 接续后旧宿主只用原凭据，不会再替换新宿主', async () => {
  const dataDir = newDataDir()
  const original = newClient(dataDir, { reconnectGraceMs: 300, readyTimeoutMs: 4_000 })
  let successor: CoreClient | undefined
  try {
    await original.start()
    const connectionId = original.connectionId
    assert.ok(connectionId)
    successor = newClient(dataDir)
    await successor.start()
    assert.equal(successor.connectionId, connectionId)
    assert.equal(await waitFor(() => original.runtime.phase === 'failed', 7_000), true)
    assert.equal(successor.runtime.phase, 'ready')
    assert.equal(successor.connectionId, connectionId)
    assert.equal((await successor.read('system.status')).schemaVersion !== undefined, true)
  } finally {
    await original.stop()
    await successor?.stop()
    await waitIdle(dataDir)
  }
})

test('两个宿主同时首启只打开一个 Core，连接与回执各自可用', async () => {
  const dataDir = newDataDir()
  const web = newClient(dataDir, {
    clientKind: 'web',
    identity: { hostKey: 'host-web', profileKey: 'profile-web', label: 'Web' },
  })
  const desktop = newClient(dataDir, {
    clientKind: 'desktop',
    identity: { hostKey: 'host-desktop', profileKey: 'profile-desktop', label: 'Desktop' },
  })
  try {
    await Promise.all([web.start(), desktop.start()])
    await waitReady(web)
    await waitReady(desktop)
    assert.equal(web.runtime.instanceId, desktop.runtime.instanceId)
    assert.equal(pidOf(web), pidOf(desktop))
    const lock = readCoreLock(dataDir)
    assert.equal(lock?.pid, pidOf(web), '锁记录只能属于唯一的活动 Core')

    await web.execute({
      requestId: 'concurrent-1',
      actor: { id: 'web' },
      command: { name: 'smoke.echo', input: { message: '并发首启' } },
    })
    const receipt = await desktop.receipt('concurrent-1')
    assert.equal(receipt.result.echo, '并发首启')
  } finally {
    await web.stop()
    await desktop.stop()
  }
})

test('Core 崩溃后做一次有界重启，已提交事实保留；再次崩溃需手动重试', async () => {
  const dataDir = newDataDir()
  const client = newClient(dataDir, { reconnectGraceMs: 3_000 })
  try {
    await client.start()
    const firstPid = pidOf(client)
    const firstInstance = client.runtime.instanceId
    await client.execute({
      requestId: 'before-crash',
      actor: { id: 'test' },
      command: { name: 'smoke.echo', input: { message: '崩溃前' } },
    })

    await killCore(client)
    const restarted = await waitFor(
      () => client.runtime.phase === 'ready' && client.runtime.pid !== firstPid,
      20_000,
    )
    assert.equal(restarted, true, `应当自动启动继任实例（当前 ${client.runtime.phase}）`)
    assert.equal(client.runtime.restartCount, 1)
    assert.notEqual(client.runtime.instanceId, firstInstance)
    const replayed = await client.receipt('before-crash')
    assert.equal(replayed.result.echo, '崩溃前', '重启后既有回执必须保留')

    const secondPid = pidOf(client)
    process.kill(secondPid, 'SIGKILL')
    await waitPhase(client, 'failed', 20_000)
    assert.equal(client.runtime.restartCount, 1, '不得无限自动重启')
    await assert.rejects(() => client.start(), (error: unknown) => {
      assert.ok(error instanceof CoreClientError)
      assert.equal(error.code, 'connection-lost')
      return true
    })

    await client.retry()
    await waitReady(client)
    assert.notEqual(pidOf(client), secondPid)
    assert.equal(client.runtime.restartCount, 0, '手动重试重置本进程的重启计数')
  } finally {
    await client.stop()
  }
})

test('没有剩余重启预算的宿主仍在宽限内接回另一端启动的 Core', async () => {
  const dataDir = newDataDir()
  const peer = newClient(dataDir, { clientKind: 'desktop' })
  const observer = newClient(dataDir, { maxManagedRestarts: 0, reconnectGraceMs: 5_000 })
  try {
    await peer.start()
    await observer.start()
    const original = observer.runtime.instanceId
    await observer.execute({
      requestId: 'resume-without-a-spawn',
      actor: { id: 'test' },
      command: { name: 'smoke.echo', input: { message: '原回执' } },
    })
    await peer.stop()
    process.kill(pidOf(observer), 'SIGKILL')
    await waitPhase(observer, 'reconnecting')
    await peer.retry()
    await waitReady(observer)
    assert.notEqual(observer.runtime.instanceId, original)
    assert.equal(observer.runtime.instanceId, peer.runtime.instanceId)
    assert.equal(observer.runtime.restartCount, 0)
    assert.equal((await observer.receipt('resume-without-a-spawn')).result.echo, '原回执')
  } finally {
    await observer.stop()
    await peer.stop()
  }
})

test('启动失败给出 Core 的真实原因，手动重试在修正数据后恢复', async () => {
  const dataDir = newDataDir()
  const prepareDatabase = [
    'import sqlite3, sys',
    'with sqlite3.connect(sys.argv[1]) as db:',
    '    db.execute("CREATE TABLE schema_meta (version INTEGER NOT NULL)")',
    '    db.execute("INSERT INTO schema_meta VALUES (999)")',
  ].join('\n')
  execFileSync(workerPython(), ['-c', prepareDatabase, path.join(dataDir, 'dailyscreen.sqlite3')])

  const client = newClient(dataDir, { readyTimeoutMs: 20_000 })
  try {
    await assert.rejects(() => client.start(), (error: unknown) => {
      assert.ok(error instanceof CoreClientError)
      assert.equal(error.code, 'storage-unavailable')
      assert.match(error.message, /schema 版本 999/)
      return true
    })
    assert.equal(client.runtime.phase, 'failed')
    assert.equal(client.runtime.lastExit?.unexpected, true)
    assert.ok(client.runtime.stderrTail.some((line) => line.includes('storage-unavailable')), '诊断日志应保留失败原因')
    assert.equal(existsSync(path.join(dataDir, 'worker.lock')), false, '启动失败必须释放锁')

    // 修正数据后，用户显式重试清除失败预算并重新启动。
    execFileSync(workerPython(), ['-c', 'import sys; import os; os.remove(sys.argv[1])', path.join(dataDir, 'dailyscreen.sqlite3')])
    await client.retry()
    await waitReady(client)
    assert.equal(client.runtime.phase, 'ready')
  } finally {
    await client.stop()
  }
})

test('同一目录与目标版本共享启动失败预算，另一数据目录独立', async () => {
  const blockedDir = newDataDir()
  const otherDir = newDataDir()
  const attempt = async (dataDir: string): Promise<string | null> => {
    const client = new CoreClient({
      python: 'definitely-not-a-python-interpreter-xyz',
      dataDir,
      pluginRoot: repoRoot,
      runVersion: '0.0.0-budget-test',
      readyTimeoutMs: 700,
    })
    try {
      await client.start()
      return null
    } catch (error) {
      return error instanceof CoreClientError ? error.code : 'unknown'
    } finally {
      await client.stop()
    }
  }
  const codes: Array<string | null> = []
  for (let index = 0; index < 3; index += 1) codes.push(await attempt(blockedDir))
  assert.deepEqual(codes, ['startup-timeout', 'startup-timeout', 'startup-timeout'])
  assert.equal(await attempt(blockedDir), 'startup-budget', '连续短命失败后应暂停自动重试')

  // 另一个数据目录有自己的预算。
  const independent = await attempt(otherDir)
  assert.notEqual(independent, 'startup-budget')
})

test('陈旧连接记录不会阻止新实例，记录被替换而锁落到新 Core', async () => {
  const dataDir = newDataDir()
  const stale = writeEndpoint(dataDir)
  const dead = spawn(workerPython(), ['-c', 'pass'], { stdio: 'ignore' })
  await new Promise<void>((resolve) => dead.once('exit', () => resolve()))
  assert.ok(dead.pid !== undefined, '子进程应当有 PID')
  writeEndpoint(dataDir, { pid: dead.pid })

  const client = newClient(dataDir)
  try {
    await client.start()
    assert.equal(client.runtime.phase, 'ready')
    assert.notEqual(client.runtime.instanceId, stale.instanceId)
    assert.equal(readCoreEndpoint(dataDir)?.pid, client.runtime.pid)
  } finally {
    await client.stop()
  }
})

test('空闲等待结束后清理连接记录、锁与进程', async () => {
  const dataDir = newDataDir()
  const client = newClient(dataDir, { env: { ...process.env, DAILYSCREEN_CORE_IDLE_SECONDS: '0.3' } })
  await client.start()
  const pid = pidOf(client)
  await client.stop()
  assert.equal(await waitIdle(dataDir, 20_000), true, '空闲收尾应清理连接记录与锁')
  assert.equal(await waitFor(() => !isAlive(pid), 10_000), true, 'Core 进程应随空闲收尾退出')
  const log = readFileSync(path.join(dataDir, 'core.log'), 'utf8')
  assert.match(log, /收尾完成/)
})

/** 把锁记录的 startedAt 改成足够旧，模拟长期持锁的旧版 worker。 */
function ageLockRecord(dataDir: string, ageMs = 10 * 60_000): void {
  const lock = readCoreLock(dataDir)
  assert.ok(lock !== null, '锁记录必须可读')
  writeFileSync(
    path.join(dataDir, 'worker.lock'),
    JSON.stringify({ pid: lock.pid, startedAt: new Date(Date.now() - ageMs).toISOString() }),
    'utf8',
  )
}

test('持有锁但未发布连接的进程被报告为旧版/启动中，不会启动第二个写者', async () => {
  const dataDir = newDataDir()
  const holder = await startLockHolder(dataDir)
  ageLockRecord(dataDir)
  const client = newClient(dataDir, {
    readyTimeoutMs: 900,
    spawn: (spec) => {
      writeStartupFailure(dataDir, spec.env.DAILYSCREEN_STARTUP_ATTEMPT)
      return { pid: 4242, unref() {} }
    },
  })
  try {
    await assert.rejects(() => client.start(), (error: unknown) => {
      assert.ok(error instanceof CoreClientError)
      assert.equal(error.code, 'core-locked')
      assert.match(error.message, /旧版插件/)
      return true
    })
    assert.equal(client.runtime.phase, 'failed')
    assert.equal(readCoreEndpoint(dataDir), null, '不能为持锁进程发布假连接记录')
  } finally {
    holder.stop()
    await client.stop()
  }
})

test('无响应实例可按实例与 PID 终止，身份不一致时拒绝', async () => {
  const dataDir = newDataDir()
  const holder = await startLockHolder(dataDir)
  ageLockRecord(dataDir)
  const fake = await startFakeCoreServer({
    instanceId: 'core-unresponsive-test',
    pid: holder.pid,
    dataDir,
    mode: 'hang',
  })
  const record = writeEndpoint(dataDir, {
    pid: holder.pid,
    port: fake.port,
    instanceId: 'core-unresponsive-test',
    dataDir: path.resolve(dataDir),
  })
  const client = newClient(dataDir, {
    readyTimeoutMs: 8_000,
    // 候选只用于核验锁：真实锁仍由 holder 持有，候选应报告 busy。这样宿主
    // 仍按「端口能连上但不回应 hello」进入可维护的 core-unresponsive。
    spawn: (spec) => {
      writeStartupFailure(dataDir, spec.env.DAILYSCREEN_STARTUP_ATTEMPT)
      return { pid: 4242, unref() {} }
    },
  })
  try {
    await assert.rejects(() => client.start(), (error: unknown) => {
      assert.ok(error instanceof CoreClientError)
      assert.equal(error.code, 'core-unresponsive')
      return true
    })
    assert.equal(client.runtime.instanceId, record.instanceId)
    assert.equal(client.runtime.pid, holder.pid)

    await assert.rejects(
      () => client.recoverUnresponsive({ instanceId: 'core-other-instance', pid: holder.pid }),
      (error: unknown) => (error as CoreClientError).code === 'identity-mismatch',
    )
    await assert.rejects(
      () => client.recoverUnresponsive({ instanceId: record.instanceId, pid: holder.pid + 1 }),
      (error: unknown) => (error as CoreClientError).code === 'identity-mismatch',
    )
    // 锁记录缺失时不能只凭连接记录里的 PID 发信号：PID 可能已被复用。
    rmSync(path.join(dataDir, 'worker.lock'), { force: true })
    await assert.rejects(
      () => client.recoverUnresponsive({ instanceId: record.instanceId, pid: holder.pid }),
      (error: unknown) => (error as CoreClientError).code === 'identity-mismatch',
    )
    assert.equal(isAlive(holder.pid), true, '身份核对失败时绝不能终止进程')

    // 恢复锁记录后，活体探针确认端口在但不回应握手，才允许终止。
    writeFileSync(
      path.join(dataDir, 'worker.lock'),
      JSON.stringify({ pid: holder.pid, startedAt: new Date(Date.now() - 10 * 60_000).toISOString() }),
      'utf8',
    )
    await client.recoverUnresponsive({ instanceId: record.instanceId, pid: holder.pid })
    assert.equal(await waitFor(() => !isAlive(holder.pid), 10_000), true, '维护操作应按实际 PID 终止进程')
    // 宿主不删除连接记录：它可能已被继任实例原子替换，删除会误删新记录。
    assert.equal(readCoreEndpoint(dataDir)?.instanceId, record.instanceId)
    assert.equal(client.runtime.pid, undefined, '锁进程已退出后不得再展示陈旧 PID')
  } finally {
    holder.stop()
    await client.stop()
    await fake.close()
  }
})

test('维护入口在 Core 恢复响应或已不在监听时拒绝终止', async () => {
  const dataDir = newDataDir()
  const holderPid = startHolderProcess()
  const fake = await startFakeCoreServer({
    instanceId: 'core-recoverable',
    pid: holderPid,
    dataDir,
    mode: 'frozen',
    readyCount: 2,
  })
  const record = writeEndpoint(dataDir, {
    pid: holderPid,
    port: fake.port,
    instanceId: 'core-recoverable',
    dataDir: path.resolve(dataDir),
  })
  writeFileSync(
    path.join(dataDir, 'worker.lock'),
    JSON.stringify({ pid: holderPid, startedAt: new Date().toISOString() }),
    'utf8',
  )
  const client = newClient(dataDir, {
    heartbeatIntervalMs: 150,
    heartbeatTimeoutMs: 250,
    reconnectGraceMs: 500,
    readyTimeoutMs: 5_000,
    requestTimeoutMs: 5_000,
  })
  try {
    await client.start()
    assert.equal(await waitFor(() => client.runtime.phase === 'failed' && client.runtime.code === 'core-unresponsive', 15_000), true)

    // 无监听（端口已关闭）时没有可核验的目标：不得发信号。
    await fake.close()
    await assert.rejects(
      () => client.recoverUnresponsive({ instanceId: record.instanceId, pid: holderPid }),
      (error: unknown) => (error as CoreClientError).code === 'not-unresponsive',
    )
    assert.equal(isAlive(holderPid), true, '实例已不在监听时不得终止占位进程')
  } finally {
    await client.stop()
    if (isAlive(holderPid)) process.kill(holderPid, 'SIGKILL')
  }
})

test('维护入口发现 Core 已恢复响应时接回实例且不终止进程', async () => {
  const dataDir = newDataDir()
  const holderPid = startHolderProcess()
  const profileKeys: Array<string | undefined> = []
  const fake = await startFakeCoreServer({
    instanceId: 'core-revived',
    pid: holderPid,
    dataDir,
    mode: 'frozen',
    readyCount: 2,
    onHello: (profileKey) => profileKeys.push(profileKey),
  })
  const record = writeEndpoint(dataDir, {
    pid: holderPid,
    port: fake.port,
    instanceId: 'core-revived',
    dataDir: path.resolve(dataDir),
  })
  writeFileSync(
    path.join(dataDir, 'worker.lock'),
    JSON.stringify({ pid: holderPid, startedAt: new Date().toISOString() }),
    'utf8',
  )
  const client = newClient(dataDir, {
    heartbeatIntervalMs: 150,
    heartbeatTimeoutMs: 250,
    reconnectGraceMs: 500,
    readyTimeoutMs: 5_000,
    requestTimeoutMs: 5_000,
  })
  try {
    await client.start()
    assert.equal(await waitFor(() => client.runtime.phase === 'failed' && client.runtime.code === 'core-unresponsive', 15_000), true)
    // 假死实例恢复：下一次 hello 重新得到 ready。维护入口必须先探活，不能沿用旧超时判定。
    fake.setResponsive(true)
    await client.recoverUnresponsive({ instanceId: record.instanceId, pid: holderPid })
    assert.equal(client.runtime.phase, 'ready', '恢复响应后应接回实例')
    assert.equal(client.runtime.instanceId, 'core-revived')
    assert.deepEqual(profileKeys.slice(-2), [undefined, 'profile-web'], '探针只探活，业务需要重新以 Profile 握手')
    assert.equal(isAlive(holderPid), true, '已恢复的实例不得被终止')
  } finally {
    await client.stop()
    if (isAlive(holderPid)) process.kill(holderPid, 'SIGKILL')
    await fake.close()
  }
})

test('旧实例最终关闭期间返回的宿主会等锁释放后启动继任实例', async () => {
  const dataDir = newDataDir()
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address !== null && typeof address !== 'string')
  const port = address.port
  // 数据目录仍被「正在关闭的旧实例」持锁：锁属于一个仍存活的进程，连接记录指向
  // 一个只回 core-closing 的握手端点。宿主必须等锁释放，而不是抢占或永久失败。
  writeEndpoint(dataDir, {
    pid: process.pid,
    port,
    instanceId: 'core-closing-old',
    dataDir: path.resolve(dataDir),
  })
  writeFileSync(
    path.join(dataDir, 'worker.lock'),
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
    'utf8',
  )
  server.on('connection', (socket) => {
    socket.once('data', () => {
      socket.end(
        `${JSON.stringify({
          type: 'startup-error',
          protocol: 2,
          error: { code: 'core-closing', message: 'Core 正在收尾；请等旧实例释放数据目录后重连' },
          retryAfterMs: 200,
        })}\n`,
      )
    })
  })
  const releaseLock = setTimeout(() => {
    writeFileSync(path.join(dataDir, 'worker.lock'), '{}', 'utf8')
  }, 400)

  const client = newClient(dataDir, { readyTimeoutMs: 15_000 })
  try {
    await client.start()
    assert.equal(client.runtime.phase, 'ready')
    assert.notEqual(client.runtime.instanceId, 'core-closing-old')
    assert.equal(readCoreEndpoint(dataDir)?.pid, client.runtime.pid)
  } finally {
    clearTimeout(releaseLock)
    await client.stop()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

/** 进程内伪 Core 端点：可模拟正常握手、假死后不回应、收尾拒绝与快速退出。 */
type FakeMode = 'frozen' | 'mismatch' | 'hang' | 'close-after-ready' | 'slow-ready'

interface FakeCoreServer {
  server: import('node:net').Server
  port: number
  /** 当前仍打开的连接数；停用/重连后应回到 0。 */
  openConnections(): number
  /** 让之后的 hello 重新得到 ready（模拟假死实例恢复响应）。 */
  setResponsive(value: boolean): void
  /** 只断开当前连接，服务仍监听：用于验证「单条连接关闭不等于 Core 退出」。 */
  dropConnections(): void
  /** 只停止监听、保留进程：模拟收到终止信号后开始正常结算的 Core。 */
  stopListening(): void
  close(): Promise<void>
}

async function startFakeCoreServer(input: {
  instanceId: string
  pid: number
  dataDir: string
  mode?: FakeMode
  /** frozen 模式在「停止回应」前要回应几次 hello（心跳重连需要 2 次）。 */
  readyCount?: number
  /** 伪实例报告给宿主的运行版本；用于跨版本预算归属测试。 */
  runVersion?: string
  onHello?: (profileKey: string | undefined) => void
}): Promise<FakeCoreServer> {
  // hang 模式从不回应 hello；frozen 模式只回应前 N 条，之后停止回应所有连接。
  let responsive = input.mode !== 'hang'
  let readyRemaining = input.mode === 'frozen' ? (input.readyCount ?? 1) : Number.POSITIVE_INFINITY
  const sockets = new Set<import('node:net').Socket>()
  const sendReady = (socket: import('node:net').Socket): void => {
    if (socket.destroyed) return
    socket.write(
      `${JSON.stringify({
        type: 'ready',
        protocol: 2,
        instanceId: input.instanceId,
        pid: input.pid,
        dataDir: path.resolve(input.dataDir),
        dbPath: '',
        schemaVersion: 25,
        python: '3.14.6',
        runVersion: input.runVersion ?? '0.0.0-core-test',
        startedAt: new Date().toISOString(),
        capabilities: ['read', 'execute', 'receipt', 'heartbeat', 'multi-connection'],
      })}\n`,
    )
  }
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line !== '') {
          let frame: { method?: string; client?: { profileKey?: string } } = {}
          try {
            frame = JSON.parse(line) as typeof frame
          } catch {
            frame = {}
          }
          if (frame.method === 'hello') {
            input.onHello?.(frame.client?.profileKey)
            if (input.mode === 'mismatch') {
              socket.end(
                `${JSON.stringify({
                  type: 'startup-error',
                  protocol: 2,
                  error: { code: 'protocol-mismatch', message: '协议版本不相交' },
                })}\n`,
              )
            } else if (input.mode === 'slow-ready') {
              setTimeout(() => sendReady(socket), 400)
            } else if (responsive && readyRemaining > 0) {
              sendReady(socket)
              readyRemaining -= 1
              if (input.mode === 'frozen' && readyRemaining <= 0) responsive = false
              if (input.mode === 'close-after-ready') {
                setTimeout(() => {
                  socket.end()
                  try {
                    server.close()
                  } catch {
                    // 已经停止监听
                  }
                }, 100)
              }
            }
          }
          // frozen/hang 模式之后（或从不）回应心跳与业务帧。
        }
        index = buffer.indexOf('\n')
      }
    })
    socket.on('error', () => undefined)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address !== null && typeof address !== 'string')
  return {
    server,
    port: address.port,
    openConnections: () => sockets.size,
    setResponsive: (value: boolean) => {
      responsive = value
      // 恢复后允许后续连接继续握手（探针会新建一条连接）。
      if (value) readyRemaining = Number.POSITIVE_INFINITY
    },
    dropConnections: () => {
      for (const socket of sockets) socket.destroy()
    },
    stopListening: () => {
      try {
        server.close()
      } catch {
        // 已经停止监听
      }
    },
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/** 读取共享预算的事件行；文件不存在时返回空数组。 */
function readFailureEvents(dataDir: string): Array<Record<string, unknown>> {
  const file = path.join(dataDir, 'core-failures.json')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

/** 启动一个只占位、不监听端口的进程，用于伪造「锁记录里的 PID 仍存活」。 */
function startHolderProcess(): number {
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  extraChildren.push(holder)
  assert.ok(holder.pid !== undefined)
  return holder.pid
}

test('连接保持期间连续心跳超时被判定为假死，可按身份维护终止', async () => {
  const dataDir = newDataDir()
  const holderPid = startHolderProcess()
  const fake = await startFakeCoreServer({ instanceId: 'core-frozen', pid: holderPid, dataDir, mode: 'frozen', readyCount: 2 })
  writeEndpoint(dataDir, {
    pid: holderPid,
    port: fake.port,
    instanceId: 'core-frozen',
    dataDir: path.resolve(dataDir),
  })
  writeFileSync(
    path.join(dataDir, 'worker.lock'),
    JSON.stringify({ pid: holderPid, startedAt: new Date().toISOString() }),
    'utf8',
  )
  const client = newClient(dataDir, {
    heartbeatIntervalMs: 150,
    heartbeatTimeoutMs: 250,
    reconnectGraceMs: 500,
    readyTimeoutMs: 5_000,
    requestTimeoutMs: 5_000,
  })
  try {
    await client.start()
    assert.equal(client.runtime.instanceId, 'core-frozen')
    const failed = await waitFor(
      () => client.runtime.phase === 'failed' && client.runtime.code === 'core-unresponsive',
      15_000,
    )
    assert.equal(failed, true, `心跳超时后应进入 core-unresponsive（当前 ${client.runtime.phase}/${client.runtime.code}）`)
    assert.equal(client.runtime.instanceId, 'core-frozen')
    assert.equal(client.runtime.pid, holderPid)
    // 假死不是启动循环：进程还活着，不能按「短命退出」计入启动失败预算。
    const failures = path.join(dataDir, 'core-failures.json')
    assert.equal(
      existsSync(failures) && readFileSync(failures, 'utf8').includes('core-exited'),
      false,
      '心跳假死不应写成 Core 意外退出',
    )

    await client.recoverUnresponsive({ instanceId: 'core-frozen', pid: holderPid })
    assert.equal(await waitFor(() => !isAlive(holderPid), 10_000), true, '维护入口按身份终止冻结实例')
  } finally {
    await client.stop()
    await fake.close()
    if (isAlive(holderPid)) process.kill(holderPid, 'SIGKILL')
  }
})

test('Core 仍能握手但不回应心跳时不会显示终止入口', async () => {
  const dataDir = newDataDir()
  const fake = await startFakeCoreServer({ instanceId: 'core-no-pong', pid: process.pid, dataDir })
  writeEndpoint(dataDir, { instanceId: 'core-no-pong', pid: process.pid, port: fake.port })
  writeFileSync(path.join(dataDir, 'worker.lock'), JSON.stringify({ pid: process.pid }), 'utf8')
  const client = newClient(dataDir, { heartbeatIntervalMs: 60, heartbeatTimeoutMs: 120 })
  try {
    await client.start()
    await waitPhase(client, 'failed', 5_000)
    assert.equal(client.runtime.code, 'core-heartbeat-timeout')
    await assert.rejects(
      () => client.recoverUnresponsive({ instanceId: 'core-no-pong', pid: process.pid }),
      { code: 'not-unresponsive' },
    )
  } finally {
    await client.stop()
    await fake.close()
  }
})

test('协议不相交是可区分的失败状态，维护入口不会终止它', async () => {
  const dataDir = newDataDir()
  const holderPid = startHolderProcess()
  const fake = await startFakeCoreServer({ instanceId: 'core-incompatible', pid: holderPid, dataDir, mode: 'mismatch' })
  writeEndpoint(dataDir, {
    pid: holderPid,
    port: fake.port,
    instanceId: 'core-incompatible',
    dataDir: path.resolve(dataDir),
  })
  writeFileSync(
    path.join(dataDir, 'worker.lock'),
    JSON.stringify({ pid: holderPid, startedAt: new Date().toISOString() }),
    'utf8',
  )
  const client = newClient(dataDir, { readyTimeoutMs: 5_000 })
  try {
    await assert.rejects(() => client.start(), (error: unknown) => {
      assert.ok(error instanceof CoreClientError)
      assert.equal(error.code, 'protocol-mismatch')
      return true
    })
    assert.equal(client.runtime.phase, 'failed')
    assert.equal(client.runtime.code, 'protocol-mismatch')
    await assert.rejects(
      () => client.recoverUnresponsive({ instanceId: 'core-incompatible', pid: holderPid }),
      (error: unknown) => (error as CoreClientError).code === 'not-unresponsive',
    )
    assert.equal(isAlive(holderPid), true, '兼容性失败不应通过维护入口终止进程')
  } finally {
    await client.stop()
    await fake.close()
    if (isAlive(holderPid)) process.kill(holderPid, 'SIGKILL')
  }
})

test('已握手但很快退出的实例计入共享失败预算', async () => {
  const dataDir = newDataDir()
  const holderPid = startHolderProcess()
  const fake = await startFakeCoreServer({
    instanceId: 'core-flaky',
    pid: holderPid,
    dataDir,
    mode: 'close-after-ready',
  })
  writeEndpoint(dataDir, {
    pid: holderPid,
    port: fake.port,
    instanceId: 'core-flaky',
    dataDir: path.resolve(dataDir),
  })
  writeFileSync(
    path.join(dataDir, 'worker.lock'),
    JSON.stringify({ pid: holderPid, startedAt: new Date().toISOString() }),
    'utf8',
  )
  const client = newClient(dataDir, {
    reconnectGraceMs: 300,
    maxManagedRestarts: 0,
    readyTimeoutMs: 5_000,
  })
  try {
    await client.start()
    // 伪 Core 在 ready 后很快断开；同时让锁/记录消失并结束占位进程，
    // 表示这次是 Core 真的退出，而不是只断了一条 TCP 连接。
    process.kill(holderPid, 'SIGKILL')
    rmSync(path.join(dataDir, 'core-endpoint.json'), { force: true })
    rmSync(path.join(dataDir, 'worker.lock'), { force: true })
    await waitPhase(client, 'failed', 15_000)
    const events = readFileSync(path.join(dataDir, 'core-failures.json'), 'utf8')
    assert.match(events, /core-exited/, '快速退出必须记入共享预算，而不是被握手成功清零')
    assert.match(events, /core-flaky/, '预算事件应带实例 ID，供两端去重')
    const state = new CoreFailureStore({
      dataDir,
      runVersion: '0.0.0-core-test',
      python: workerPython(),
    }).state
    assert.equal(state?.consecutive, 1, '预算应真的累计一次，而不只是文件里有一行文字')
    assert.equal(state?.lastInstanceId, 'core-flaky')
  } finally {
    await client.stop()
    await fake.close()
    if (isAlive(holderPid)) process.kill(holderPid, 'SIGKILL')
  }
})

test('停用插件会关掉停用期间才完成握手的连接', async () => {
  const dataDir = newDataDir()
  const holderPid = startHolderProcess()
  const fake = await startFakeCoreServer({
    instanceId: 'core-slow',
    pid: holderPid,
    dataDir,
    mode: 'slow-ready',
  })
  writeEndpoint(dataDir, {
    pid: holderPid,
    port: fake.port,
    instanceId: 'core-slow',
    dataDir: path.resolve(dataDir),
  })
  writeFileSync(
    path.join(dataDir, 'worker.lock'),
    JSON.stringify({ pid: holderPid, startedAt: new Date().toISOString() }),
    'utf8',
  )
  const client = newClient(dataDir, { readyTimeoutMs: 10_000 })
  try {
    const starting = client.start().then(
      () => null,
      (error: unknown) => error,
    )
    await new Promise((resolve) => setTimeout(resolve, 100))
    await client.stop()
    const outcome = await starting
    assert.ok(outcome instanceof CoreClientError, '停用后启动应失败，而不是留下连接')
    assert.equal(outcome.code, 'stopped')
    await new Promise((resolve) => setTimeout(resolve, 700))
    assert.equal(fake.openConnections(), 0, '停用后不得留下会继续心跳的连接')
  } finally {
    await client.stop()
    await fake.close()
    if (isAlive(holderPid)) process.kill(holderPid, 'SIGKILL')
  }
})

test('并发发布窗口里不删除不属于当前锁的陈旧连接记录', async () => {
  const dataDir = newDataDir()
  const holderPid = startHolderProcess()
  const recordHolderPid = startHolderProcess()
  const stale = writeEndpoint(dataDir, {
    pid: recordHolderPid,
    instanceId: 'core-stale-other',
    dataDir: path.resolve(dataDir),
  })
  writeFileSync(
    path.join(dataDir, 'worker.lock'),
    JSON.stringify({ pid: holderPid, startedAt: new Date().toISOString() }),
    'utf8',
  )
  const client = newClient(dataDir, {
    readyTimeoutMs: 700,
    spawn: () => ({ pid: 4242, unref() {} }),
  })
  try {
    await assert.rejects(() => client.start())
    assert.equal(existsSync(path.join(dataDir, 'core-endpoint.json')), true, '宿主不能删除可能刚被新实例发布的记录')
    assert.equal(readCoreEndpoint(dataDir)?.instanceId, stale.instanceId)
  } finally {
    await client.stop()
    if (isAlive(holderPid)) process.kill(holderPid, 'SIGKILL')
    if (isAlive(recordHolderPid)) process.kill(recordHolderPid, 'SIGKILL')
  }
})

test('陈旧 PID 被复用时先等候选核验，不按快照判死', async () => {
  const dataDir = newDataDir()
  const holderPid = startHolderProcess()
  const closedPort = await freePort()
  writeEndpoint(dataDir, {
    pid: holderPid,
    port: closedPort,
    instanceId: 'core-stale-pid',
    dataDir: path.resolve(dataDir),
  })
  writeFileSync(
    path.join(dataDir, 'worker.lock'),
    JSON.stringify({ pid: holderPid, startedAt: new Date(Date.now() - 10 * 60_000).toISOString() }),
    'utf8',
  )
  // 候选需要几百毫秒才能取锁、发布记录；这里用一个伪候选在 350ms 后发布新记录，
  // 复现「陈旧快照先看到 unresponsive」的窗口。
  const fake = await startFakeCoreServer({ instanceId: 'core-probed', pid: process.pid, dataDir })
  let spawned = false
  const client = newClient(dataDir, {
    readyTimeoutMs: 8_000,
    spawn: () => {
      spawned = true
      setTimeout(() => {
        writeFileSync(
          path.join(dataDir, 'worker.lock'),
          JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
          'utf8',
        )
        writeEndpoint(dataDir, {
          pid: process.pid,
          port: fake.port,
          instanceId: 'core-probed',
          dataDir: path.resolve(dataDir),
        })
      }, 350)
      return { pid: process.pid, unref() {} }
    },
  })
  try {
    await client.start()
    assert.equal(spawned, true, '应当启动候选核验锁归属')
    assert.equal(client.runtime.phase, 'ready')
    assert.equal(client.runtime.instanceId, 'core-probed', '候选发布新记录后应接上新实例，而不是先报无响应')
  } finally {
    await client.stop()
    await fake.close()
    if (isAlive(holderPid)) process.kill(holderPid, 'SIGKILL')
  }
})

test('端点记录缺失但陈旧锁 PID 仍存活时，仍用候选抢锁核验', async () => {
  const dataDir = newDataDir()
  const holderPid = startHolderProcess()
  // worker.guard 实际没有持有者，但 worker.lock 仍指向一个存活 PID；连接记录已清。
  writeFileSync(
    path.join(dataDir, 'worker.lock'),
    JSON.stringify({ pid: holderPid, startedAt: new Date(Date.now() - 10 * 60_000).toISOString() }),
    'utf8',
  )
  const fake = await startFakeCoreServer({ instanceId: 'core-empty-endpoint', pid: process.pid, dataDir })
  let spawned = false
  const client = newClient(dataDir, {
    readyTimeoutMs: 8_000,
    spawn: () => {
      spawned = true
      setTimeout(() => {
        writeFileSync(
          path.join(dataDir, 'worker.lock'),
          JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
          'utf8',
        )
        writeEndpoint(dataDir, {
          pid: process.pid,
          port: fake.port,
          instanceId: 'core-empty-endpoint',
          dataDir: path.resolve(dataDir),
        })
      }, 300)
      return { pid: process.pid, unref() {} }
    },
  })
  try {
    await client.start()
    assert.equal(spawned, true, '记录缺失时也必须启动候选尝试取得 OS 锁')
    assert.equal(client.runtime.phase, 'ready')
    assert.equal(client.runtime.instanceId, 'core-empty-endpoint')
  } finally {
    await client.stop()
    await fake.close()
    if (isAlive(holderPid)) process.kill(holderPid, 'SIGKILL')
  }
})

test('候选报告 data-dir-busy 时说明锁被活动进程持有，不提示不可执行的终止', async () => {
  const dataDir = newDataDir()
  const holder = await startLockHolder(dataDir)
  ageLockRecord(dataDir)
  const closedPort = await freePort()
  writeEndpoint(dataDir, {
    pid: holder.pid,
    port: closedPort,
    instanceId: 'core-busy-closed',
    dataDir: path.resolve(dataDir),
  })
  const client = newClient(dataDir, {
    readyTimeoutMs: 1_500,
    spawn: (spec) => {
      writeStartupFailure(dataDir, spec.env.DAILYSCREEN_STARTUP_ATTEMPT)
      return { pid: 4242, unref() {} }
    },
  })
  try {
    await assert.rejects(() => client.start(), (error: unknown) => {
      assert.ok(error instanceof CoreClientError)
      assert.equal(error.code, 'core-locked', '候选已证明锁被活动进程持有')
      assert.match(error.message, /维护探针也会拒绝|旧插件/)
      return true
    })
    assert.equal(client.runtime.code, 'core-locked')
    assert.deepEqual(readFailureEvents(dataDir), [], '锁已被活动进程持有不应消耗启动预算')
  } finally {
    holder.stop()
    await client.stop()
  }
})

test('只断开一条 TCP 连接、同一实例仍存活时不写入 core-exited 预算', async () => {
  const dataDir = newDataDir()
  const holderPid = startHolderProcess()
  const fake = await startFakeCoreServer({ instanceId: 'core-one-socket', pid: holderPid, dataDir })
  writeEndpoint(dataDir, {
    pid: holderPid,
    port: fake.port,
    instanceId: 'core-one-socket',
    dataDir: path.resolve(dataDir),
  })
  writeFileSync(
    path.join(dataDir, 'worker.lock'),
    JSON.stringify({ pid: holderPid, startedAt: new Date().toISOString() }),
    'utf8',
  )
  const client = newClient(dataDir, { reconnectGraceMs: 2_000, readyTimeoutMs: 5_000 })
  try {
    await client.start()
    fake.dropConnections()
    assert.equal(
      await waitFor(() => client.runtime.phase === 'ready' && client.runtime.instanceId === 'core-one-socket', 10_000),
      true,
      '断线后应接回同一实例',
    )
    assert.equal(
      readFailureEvents(dataDir).some((event) => event.code === 'core-exited'),
      false,
      '单条连接关闭不是 Core 退出，不能消耗共享启动预算',
    )
  } finally {
    await client.stop()
    await fake.close()
    if (isAlive(holderPid)) process.kill(holderPid, 'SIGKILL')
  }
})

test('跨版本连接的退出计入该 Core 的运行版本，而不是本端目标版本', async () => {
  const dataDir = newDataDir()
  const holderPid = startHolderProcess()
  const fake = await startFakeCoreServer({
    instanceId: 'core-v1',
    pid: holderPid,
    dataDir,
    runVersion: 'core-v1',
  })
  writeEndpoint(dataDir, {
    pid: holderPid,
    port: fake.port,
    instanceId: 'core-v1',
    dataDir: path.resolve(dataDir),
    runVersion: 'core-v1',
  })
  writeFileSync(
    path.join(dataDir, 'worker.lock'),
    JSON.stringify({ pid: holderPid, startedAt: new Date().toISOString() }),
    'utf8',
  )
  const client = newClient(dataDir, {
    runVersion: 'adapter-v2',
    reconnectGraceMs: 300,
    maxManagedRestarts: 0,
    readyTimeoutMs: 5_000,
  })
  try {
    await client.start()
    process.kill(holderPid, 'SIGKILL')
    await fake.close()
    await waitPhase(client, 'failed', 15_000)
    const events = readFailureEvents(dataDir)
    const exited = events.find((event) => event.code === 'core-exited')
    assert.ok(exited, '真实退出的 Core 必须写入预算')
    assert.equal(exited.version, 'core-v1', '失败事件必须归属于实际运行的 Core 版本')
    const adapterBudget = new CoreFailureStore({
      dataDir,
      runVersion: 'adapter-v2',
      python: workerPython(),
    }).state
    assert.equal(adapterBudget, null, '另一个版本的失败不能占用本端目标版本预算')
  } finally {
    await client.stop()
    await fake.close()
    if (isAlive(holderPid)) process.kill(holderPid, 'SIGKILL')
  }
})

test('SIGTERM 后 Core 已开始收尾时不再按数字 PID 补发 SIGKILL', async () => {
  const dataDir = newDataDir()
  const holderPid = startHolderProcess()
  const fake = await startFakeCoreServer({
    instanceId: 'core-settling',
    pid: holderPid,
    dataDir,
    mode: 'hang',
  })
  const record = writeEndpoint(dataDir, {
    pid: holderPid,
    port: fake.port,
    instanceId: 'core-settling',
    dataDir: path.resolve(dataDir),
  })
  writeFileSync(
    path.join(dataDir, 'worker.lock'),
    JSON.stringify({ pid: holderPid, startedAt: new Date(Date.now() - 10 * 60_000).toISOString() }),
    'utf8',
  )
  const client = newClient(dataDir, {
    readyTimeoutMs: 8_000,
    terminateGraceMs: 150,
    spawn: (spec) => {
      writeStartupFailure(dataDir, spec.env.DAILYSCREEN_STARTUP_ATTEMPT)
      return { pid: 4242, unref() {} }
    },
  })
  const signals: Array<{ pid: number; signal: NodeJS.Signals | number }> = []
  try {
    await assert.rejects(() => client.start(), (error: unknown) => (error as CoreClientError).code === 'core-unresponsive')
    const originalKill = process.kill
    process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
      if (pid !== holderPid) return originalKill(pid, signal as NodeJS.Signals)
      signals.push({ pid, signal: signal as NodeJS.Signals })
      if (signal === 'SIGTERM') {
        // 收到终止信号后进入正常结算：停止监听，但进程仍在收尾。
        fake.stopListening()
      }
      return true
    }) as typeof process.kill
    try {
      await assert.rejects(
        () => client.recoverUnresponsive({ instanceId: record.instanceId, pid: holderPid }),
        (error: unknown) => (error as CoreClientError).code === 'terminate-failed',
      )
    } finally {
      process.kill = originalKill
    }
    assert.deepEqual(
      signals.filter((entry) => entry.signal !== 0).map((entry) => entry.signal),
      ['SIGTERM'],
      'Core 已停止监听并在结算时不得再发 SIGKILL',
    )
  } finally {
    await client.stop()
    await fake.close()
    if (isAlive(holderPid)) process.kill(holderPid, 'SIGKILL')
  }
})

test('发送 SIGTERM 后停用插件会取消仍在进行的维护', async () => {
  const dataDir = newDataDir()
  const holderPid = startHolderProcess()
  const fake = await startFakeCoreServer({ instanceId: 'core-stop-maintenance', pid: holderPid, dataDir, mode: 'hang' })
  const record = writeEndpoint(dataDir, { pid: holderPid, port: fake.port, instanceId: 'core-stop-maintenance' })
  writeFileSync(
    path.join(dataDir, 'worker.lock'),
    JSON.stringify({ pid: holderPid, startedAt: new Date(Date.now() - 10 * 60_000).toISOString() }),
    'utf8',
  )
  const client = newClient(dataDir, {
    readyTimeoutMs: 8_000,
    terminateGraceMs: 150,
    spawn: (spec) => {
      writeStartupFailure(dataDir, spec.env.DAILYSCREEN_STARTUP_ATTEMPT)
      return { pid: 4242, unref() {} }
    },
  })
  try {
    await assert.rejects(() => client.start(), { code: 'core-unresponsive' })
    const originalKill = process.kill
    const signals: Array<NodeJS.Signals | number | undefined> = []
    process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
      if (pid !== holderPid) return originalKill(pid, signal as NodeJS.Signals)
      if (signal !== 0) signals.push(signal)
      if (signal === 'SIGTERM') void client.stop()
      return true
    }) as typeof process.kill
    try {
      await assert.rejects(
        () => client.recoverUnresponsive({ instanceId: record.instanceId, pid: holderPid }),
        { code: 'stopped' },
      )
      assert.deepEqual(signals, ['SIGTERM'])
      assert.equal(client.runtime.phase, 'stopped')
    } finally {
      process.kill = originalKill
    }
  } finally {
    await client.stop()
    await fake.close()
    if (isAlive(holderPid)) process.kill(holderPid, 'SIGKILL')
  }
})

test('重连时遇到被复用的陈旧锁也不先判死，等候选接管', async () => {
  const dataDir = newDataDir()
  const first = await startFakeCoreServer({ instanceId: 'core-before-reconnect', pid: process.pid, dataDir })
  writeEndpoint(dataDir, {
    pid: process.pid,
    port: first.port,
    instanceId: 'core-before-reconnect',
    dataDir: path.resolve(dataDir),
  })
  writeFileSync(
    path.join(dataDir, 'worker.lock'),
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
    'utf8',
  )
  const stalePid = startHolderProcess()
  const recovered = await startFakeCoreServer({ instanceId: 'core-after-reconnect', pid: process.pid, dataDir })
  const closedPort = await freePort()
  const client = newClient(dataDir, {
    reconnectGraceMs: 300,
    readyTimeoutMs: 8_000,
    spawn: () => {
      setTimeout(() => {
        writeFileSync(
          path.join(dataDir, 'worker.lock'),
          JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
          'utf8',
        )
        writeEndpoint(dataDir, {
          pid: process.pid,
          port: recovered.port,
          instanceId: 'core-after-reconnect',
          dataDir: path.resolve(dataDir),
        })
      }, 350)
      return { pid: process.pid, unref() {} }
    },
  })
  try {
    await client.start()
    assert.equal(client.runtime.instanceId, 'core-before-reconnect')
    // 连接仍在时先把锁/记录换成「PID 被复用、端口已关闭」的陈旧快照；
    // 随后断开连接，重连必须走候选核验而不是直接失败。
    writeEndpoint(dataDir, {
      pid: stalePid,
      port: closedPort,
      instanceId: 'core-stale-after-crash',
      dataDir: path.resolve(dataDir),
    })
    writeFileSync(
      path.join(dataDir, 'worker.lock'),
      JSON.stringify({ pid: stalePid, startedAt: new Date(Date.now() - 10 * 60_000).toISOString() }),
      'utf8',
    )
    await first.close()
    const attached = await waitFor(
      () => client.runtime.phase === 'ready' && client.runtime.instanceId === 'core-after-reconnect',
      15_000,
    )
    assert.equal(attached, true, `重连应接到候选发布的新实例（当前 ${client.runtime.phase}/${client.runtime.code ?? ''}）`)
    assert.equal(client.runtime.restartCount, 1)
  } finally {
    await client.stop()
    await first.close()
    await recovered.close()
    if (isAlive(stalePid)) process.kill(stalePid, 'SIGKILL')
  }
})

test('终止后进程仍在运行时报 terminate-failed，且保留记录', async () => {
  const dataDir = newDataDir()
  const holder = await startLockHolder(dataDir)
  ageLockRecord(dataDir)
  const fake = await startFakeCoreServer({
    instanceId: 'core-unkillable',
    pid: holder.pid,
    dataDir,
    mode: 'hang',
  })
  const record = writeEndpoint(dataDir, {
    pid: holder.pid,
    port: fake.port,
    instanceId: 'core-unkillable',
    dataDir: path.resolve(dataDir),
  })
  const client = newClient(dataDir, {
    readyTimeoutMs: 8_000,
    terminateGraceMs: 150,
    spawn: (spec) => {
      writeStartupFailure(dataDir, spec.env.DAILYSCREEN_STARTUP_ATTEMPT)
      return { pid: 4242, unref() {} }
    },
  })
  try {
    await assert.rejects(() => client.start(), (error: unknown) => (error as CoreClientError).code === 'core-unresponsive')
    const originalKill = process.kill
    // 模拟「信号发出但进程不受影响」：不能因此清理记录或显示已终止。
    process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
      if (pid === holder.pid) return true
      return originalKill(pid, signal as NodeJS.Signals)
    }) as typeof process.kill
    try {
      await assert.rejects(
        () => client.recoverUnresponsive({ instanceId: record.instanceId, pid: holder.pid }),
        (error: unknown) => {
          assert.ok(error instanceof CoreClientError)
          assert.equal(error.code, 'terminate-failed')
          return true
        },
      )
    } finally {
      process.kill = originalKill
    }
    assert.equal(client.runtime.phase, 'failed')
    assert.equal(client.runtime.code, 'core-unresponsive')
    assert.match(client.runtime.detail ?? '', /仍在运行/)
    assert.equal(readCoreEndpoint(dataDir)?.instanceId, record.instanceId, '终止失败不得清理连接记录')
  } finally {
    holder.stop()
    await client.stop()
    await fake.close()
    if (isAlive(holder.pid)) process.kill(holder.pid, 'SIGKILL')
  }
})

test('旧实例停止监听后仍在收尾时，连接拒绝按收尾等待而不是假死', async () => {
  const dataDir = newDataDir()
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address !== null && typeof address !== 'string')
  let served = false
  server.on('connection', (socket) => {
    if (served) {
      socket.destroy()
      return
    }
    served = true
    socket.once('data', () => {
      socket.end(
        `${JSON.stringify({
          type: 'startup-error',
          protocol: 2,
          error: { code: 'core-closing', message: 'Core 正在收尾；请等旧实例释放数据目录后重连' },
        })}\n`,
      )
      // 旧实例随即停止监听，但还要过一会儿才释放锁。
      setTimeout(() => {
        server.close()
      }, 50)
    })
  })
  writeEndpoint(dataDir, {
    pid: process.pid,
    port: address.port,
    instanceId: 'core-closing-refused',
    dataDir: path.resolve(dataDir),
  })
  writeFileSync(
    path.join(dataDir, 'worker.lock'),
    JSON.stringify({ pid: process.pid, startedAt: new Date(Date.now() - 10 * 60_000).toISOString() }),
    'utf8',
  )
  const release = setTimeout(() => {
    writeFileSync(path.join(dataDir, 'worker.lock'), '{}', 'utf8')
  }, 3_600)
  const client = newClient(dataDir, { readyTimeoutMs: 20_000 })
  try {
    await client.start()
    assert.equal(client.runtime.phase, 'ready')
    assert.notEqual(client.runtime.instanceId, 'core-closing-refused')
  } finally {
    clearTimeout(release)
    await client.stop()
    await new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve()
        return
      }
      server.close(() => resolve())
    })
  }
})

test('两个独立数据目录各自启动独立 Core', async () => {
  const first = newDataDir()
  const second = newDataDir()
  const a = newClient(first)
  const b = newClient(second)
  try {
    await Promise.all([a.start(), b.start()])
    assert.notEqual(a.runtime.instanceId, b.runtime.instanceId)
    assert.notEqual(a.runtime.pid, b.runtime.pid)
    await a.execute({ requestId: 'dir-a', actor: { id: 'a' }, command: { name: 'smoke.echo' } })
    await assert.rejects(
      () => b.receipt('dir-a'),
      (error: unknown) => (error as CoreClientError).code === 'receipt-not-found',
    )
  } finally {
    await a.stop()
    await b.stop()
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

  assert.throws(
    () => CoreClient.toExecuteResult({ requestId: 'req-bad-status', status: 'unknown' }),
    (error: unknown) => error instanceof CoreClientError && error.code === 'invalid-result',
  )
})

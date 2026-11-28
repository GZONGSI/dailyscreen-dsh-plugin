/**
 * CoreClient 生命周期测试：真实 detached Core、连接记录发现、双宿主共用、
 * 连接中断后的有界重启、共享失败预算、陈旧记录、无响应实例与空闲收尾。
 *
 * 进程身份一律以 Core 发布的连接记录为准：Windows 上 venv 的 `python.exe`
 * 是重定向器，`spawn` 的 PID 与实际打开数据库的解释器不同。
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import path from 'node:path'
import { after, test } from 'node:test'

import { CoreClient, CoreClientError } from '../src/host/core-client.ts'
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
    if (record !== null && isAlive(record.pid)) {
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

    // 第一端停用：不再主动关闭共享 Core。
    await web.stop()
    assert.equal(web.runtime.phase, 'stopped')
    const record = readCoreEndpoint(dataDir)
    assert.equal(record?.instanceId, instanceId, '停用一端后共享 Core 仍应继续运行')

    await desktop.start()
    assert.equal(desktop.runtime.instanceId, instanceId)
    assert.equal(pidOf(desktop), pid, '另一端必须连到同一个 Core 进程')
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

test('两个宿主同时首启只打开一个 Core，连接与回执各自可用', async () => {
  const dataDir = newDataDir()
  const web = newClient(dataDir)
  const desktop = newClient(dataDir)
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
  const client = newClient(dataDir, { readyTimeoutMs: 900 })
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
  const port = await freePort()
  const record = writeEndpoint(dataDir, {
    pid: holder.pid,
    port,
    instanceId: 'core-unresponsive-test',
    dataDir: path.resolve(dataDir),
  })
  const client = newClient(dataDir, { readyTimeoutMs: 900 })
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

    await client.recoverUnresponsive({ instanceId: record.instanceId, pid: holder.pid })
    assert.equal(await waitFor(() => !isAlive(holder.pid), 10_000), true, '维护操作应按实际 PID 终止进程')
    assert.equal(readCoreEndpoint(dataDir), null, '终止后应清理本实例的连接记录')
  } finally {
    holder.stop()
    await client.stop()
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

/** 进程内伪 Core 端点：握手后不回应心跳（假死），或直接拒绝协议版本。 */
async function startFakeCoreServer(input: {
  instanceId: string
  pid: number
  dataDir: string
  mode?: 'frozen' | 'mismatch'
}): Promise<{ server: import('node:net').Server; port: number }> {
  const server = createServer((socket) => {
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line !== '') {
          const frame = JSON.parse(line) as { method?: string }
          if (frame.method === 'hello') {
            if (input.mode === 'mismatch') {
              socket.end(
                `${JSON.stringify({
                  type: 'startup-error',
                  protocol: 2,
                  error: { code: 'protocol-mismatch', message: '协议版本不相交' },
                })}\n`,
              )
            } else {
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
                  runVersion: '0.0.0-core-test',
                  startedAt: new Date().toISOString(),
                  capabilities: ['read', 'execute', 'receipt', 'heartbeat', 'multi-connection'],
                })}\n`,
              )
            }
          }
          // frozen 模式只完成握手：之后的心跳与业务帧一律不回应。
        }
        index = buffer.indexOf('\n')
      }
    })
    socket.on('error', () => undefined)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address !== null && typeof address !== 'string')
  return { server, port: address.port }
}

test('连接保持期间连续心跳超时被判定为假死，可按身份维护终止', async () => {
  const dataDir = newDataDir()
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  extraChildren.push(holder)
  assert.ok(holder.pid !== undefined)
  const holderPid = holder.pid
  const fake = await startFakeCoreServer({ instanceId: 'core-frozen', pid: holderPid, dataDir })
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

    await client.recoverUnresponsive({ instanceId: 'core-frozen', pid: holderPid })
    assert.equal(await waitFor(() => !isAlive(holderPid), 10_000), true, '维护入口按身份终止冻结实例')
  } finally {
    await client.stop()
    await new Promise<void>((resolve) => fake.server.close(() => resolve()))
    if (isAlive(holderPid)) process.kill(holderPid, 'SIGKILL')
  }
})

test('协议不相交是可区分的失败状态，维护入口不会终止它', async () => {
  const dataDir = newDataDir()
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  extraChildren.push(holder)
  assert.ok(holder.pid !== undefined)
  const holderPid = holder.pid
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
    await new Promise<void>((resolve) => fake.server.close(() => resolve()))
    if (isAlive(holderPid)) process.kill(holderPid, 'SIGKILL')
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

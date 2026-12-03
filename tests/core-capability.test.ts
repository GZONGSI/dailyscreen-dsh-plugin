/**
 * 跨版本握手：协议集合协商、必需能力缺口与可选能力降级。
 *
 * 用真实 Core 进程并通过环境变量收缩它声明的协议/能力（隔离验收手段），核对宿主
 * 得到的状态和错误形状：不相交必须带可用协议，缺必需能力要列出缺口，只缺可选
 * 能力时连接与业务照常、对应入口关闭。
 */
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { after, test } from 'node:test'

import type { CoreClientOptions } from '../src/host/core-client.ts'
import { CoreClient, CoreClientError } from '../src/host/core-client.ts'
import { isAlive, makeTempDir, repoRoot, workerPython } from './harness.ts'

const tempDirs: string[] = []
const pids = new Set<number>()

after(() => {
  for (const pid of pids) {
    if (isAlive(pid)) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        // 已经退出
      }
    }
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

function newClient(env: NodeJS.ProcessEnv, overrides: Partial<CoreClientOptions> = {}): { client: CoreClient; dataDir: string } {
  const dataDir = makeTempDir()
  tempDirs.push(dataDir)
  const client = new CoreClient({
    python: workerPython(),
    dataDir,
    pluginRoot: repoRoot,
    runVersion: '0.0.0-capability-test',
    env: { ...process.env, DAILYSCREEN_CORE_IDLE_SECONDS: '1', DAILYSCREEN_CORE_SETTLE_SECONDS: '1', ...env },
    readyTimeoutMs: 20_000,
    ...overrides,
  })
  return { client, dataDir }
}

function trackCore(dataDir: string): void {
  try {
    const record = JSON.parse(readFileSync(path.join(dataDir, 'core-endpoint.json'), 'utf8')) as { pid?: number }
    if (typeof record.pid === 'number') pids.add(record.pid)
  } catch {
    // 没有记录
  }
}

test('只缺可选能力时连接与业务照常，对应入口标记为关闭', async () => {
  const { client, dataDir } = newClient({ DAILYSCREEN_CORE_CAPABILITIES: 'read,execute,receipt' })
  try {
    await client.start()
    trackCore(dataDir)
    const runtime = client.runtime
    assert.equal(runtime.phase, 'ready')
    assert.deepEqual(
      [...(runtime.disabledCapabilities ?? [])].sort(),
      ['candidate-date-range', 'heartbeat', 'multi-connection', 'native-maintenance-guard', 'runtime-credential', 'version-switch'],
    )
    assert.equal(client.versionSwitchSupported, false)
    const result = await client.execute({
      requestId: 'cap-1',
      actor: { id: 'test', kind: 'human' },
      command: { name: 'smoke.echo', input: { message: 'ok' } },
    })
    assert.equal(result.status, 'committed')
    assert.equal((await client.receipt('cap-1')).receipt.requestId, 'cap-1')
    assert.equal((await client.read('candidate.queue')).dateRangeSupported, false)
    const actor = { id: 'test', kind: 'human' as const }
    const single = await client.execute({
      requestId: 'cap-single-date', actor,
      command: { name: 'candidate.filter', input: { filters: { importDate: '2026-11-16' } } },
    })
    assert.equal(single.status, 'committed')
    await assert.rejects(() => client.execute({
      requestId: 'cap-range', actor,
      command: {
        name: 'candidate.filter',
        input: { filterPatch: { importDate: '2026-11-30', importDateEnd: '2026-12-06' } },
      },
    }), { code: 'invalid-input' })
    assert.deepEqual((await client.read('candidate.queue')).filters, {
      importDate: '2026-11-16', selectionKinds: ['first', 'repeat'],
      scopes: ['unprocessed', 'processed'], observation: 'all',
    })
  } finally {
    await client.stop()
  }
})

test('缺一项必需能力时拒绝连接并列出缺口与可用能力', async () => {
  const { client, dataDir } = newClient({ DAILYSCREEN_CORE_CAPABILITIES: 'read,execute' })
  try {
    await assert.rejects(() => client.start(), (error: unknown) => {
      assert.ok(error instanceof CoreClientError)
      assert.equal(error.code, 'capability-missing')
      assert.match(error.message, /receipt/)
      return true
    })
    const runtime = client.runtime
    assert.equal(runtime.phase, 'failed')
    assert.equal(runtime.code, 'capability-missing')
    assert.deepEqual(runtime.missingCapabilities, ['receipt'])
    assert.deepEqual([...(runtime.availableCapabilities ?? [])].sort(), ['execute', 'read'])
    // Core 本身仍可为兼容的另一端服务：本端拒绝，但不要求它退出或删记录。
    trackCore(dataDir)
  } finally {
    await client.stop()
  }
})

test('协议集合不相交时给出可用协议，而不是笼统失败', async () => {
  const { client } = newClient({ DAILYSCREEN_CORE_PROTOCOLS: '3' })
  try {
    await assert.rejects(() => client.start(), (error: unknown) => {
      assert.ok(error instanceof CoreClientError)
      assert.equal(error.code, 'protocol-mismatch')
      assert.match(error.message, /3/)
      return true
    })
    const runtime = client.runtime
    assert.equal(runtime.code, 'protocol-mismatch')
    assert.deepEqual(runtime.supportedProtocols, [3])
  } finally {
    await client.stop()
  }
})

test('交集里选择最高协议版本', async () => {
  const { client, dataDir } = newClient({ DAILYSCREEN_CORE_PROTOCOLS: '1,2' })
  try {
    await client.start()
    trackCore(dataDir)
    assert.equal(client.protocol, 2)
    assert.equal(client.runtime.phase, 'ready')
  } finally {
    await client.stop()
  }
})

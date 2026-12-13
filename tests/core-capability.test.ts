/**
 * 跨版本握手：协议集合协商、必需能力缺口与可选能力降级。
 *
 * 用真实 Core 进程并通过环境变量收缩它声明的协议/能力（隔离验收手段），核对宿主
 * 得到的状态和错误形状：不相交必须带可用协议，缺必需能力要列出缺口，只缺可选
 * 能力时连接与业务照常、对应入口关闭。
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, test } from 'node:test'

import type { CoreClientOptions } from '../src/host/core-client.ts'
import type { JsonValue } from '../src/contracts/protocol.ts'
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
      ['candidate-date-range', 'chart-settings', 'heartbeat', 'multi-connection', 'native-maintenance-guard', 'runtime-credential', 'stock-detail-reads', 'version-switch'],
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
      importDate: '2026-11-16',
      states: ['pending', 'later', 'observed', 'dismissed', 'cleared'],
      observation: 'all',
      library: false,
      backlog: false,
    })
  } finally {
    await client.stop()
  }
})

test('有无详情读取能力时，观察详情及关系结果一致，候选旧契约继续可用', async () => {
  async function readDetails(env: NodeJS.ProcessEnv) {
    const { client, dataDir } = newClient({ DAILYSCREEN_MARKET_AUTO: '0', ...env })
    try {
      await client.start()
      trackCore(dataDir)
      mkdirSync(path.join(dataDir, 'staging'), { recursive: true })
      const sources = ['600000\n', '600000\n000001\n'].map((sample, index) => {
        const stagingId = String(index + 1).padStart(32, '0')
        writeFileSync(path.join(dataDir, 'staging', stagingId), sample)
        return { kind: 'text', name: `sample-${index}.txt`, stagingId }
      })
      const actor = { id: 'test', kind: 'human' as const }
      const imported = await client.execute({
        requestId: 'detail-import', actor, command: { name: 'import.submit', input: { sources } },
      })
      assert.equal(imported.status, 'committed')
      const securityId = '600000.SH'
      const unobserved = await client.read('observation.memberships', { securityId })
      assert.deepEqual(unobserved.groups, [])
      for (const name of ['重点', '复盘']) {
        const created = await client.execute({
          requestId: `detail-group-${name}`, actor,
          command: { name: 'observation.group.create', input: { name } },
        })
        assert.equal(created.status, 'committed')
      }
      const groups = (await client.read('observation.groups')).groups as { groupId: string; name: string; revision: number }[]
      const targets = groups.filter((group) => ['重点', '复盘'].includes(group.name))
      assert.equal(targets.length, 2)
      const focused = await client.execute({
        requestId: 'detail-observe', actor,
        command: { name: 'observation.observe', input: {
          candidateId: unobserved.candidateId!,
          expectedRevision: unobserved.revision!,
          groupIds: targets.map((group) => group.groupId),
          expectedGroups: targets.map(({ groupId, revision }) => ({ groupId, revision })),
        } },
      })
      assert.equal(focused.status, 'committed')
      const note = await client.execute({
        requestId: 'detail-note', actor,
        command: { name: 'note.create', input: { securityId, body: '跨入口共用的笔记' } },
      })
      assert.equal(note.status, 'committed')
      const pre = await client.read('candidate.detail', { candidateId: securityId })
      assert.equal(pre.sourceCount, 2)
      const memberships = await client.read('observation.memberships', { securityId })
      assert.equal(memberships.candidateId, pre.candidateId)
      assert.deepEqual(memberships.groups, pre.groups)
      assert.equal('sources' in memberships, false)
      assert.equal('notes' in memberships, false)
      const detail = await client.read('security.detail', { securityId })
      const next = await client.read('security.detail', { securityId, offset: 1 })
      const chart = await client.read('market.series', { securityId, adjust: 'raw' })
      const modern = env.DAILYSCREEN_CORE_CAPABILITIES === undefined
      assert.equal(chart.chartSettingsSupported, modern)
      assert.equal(chart.adjust, modern ? 'raw' : 'qfq')
      assert.deepEqual(detail.sources, pre.sources)
      assert.equal(Array.isArray(detail.notes) ? detail.notes.length : null, 1)
      assert.deepEqual(next.sources, (pre.sources as JsonValue[]).slice(1))
      assert.equal(next.evidenceOffset, 1)
      assert.equal('queueOrder' in detail, false)
      assert.equal('close' in detail, false)
      await assert.rejects(() => client.read('observation.memberships', { securityId: '600519.SH' }), {
        code: 'not-found',
        message: env.DAILYSCREEN_CORE_CAPABILITIES === undefined ? /证券尚未导入/ : /候选项不存在/,
      })
      assert.deepEqual(await client.read('candidate.detail', { candidateId: securityId }), pre)
      const groupNames = (memberships.groups as { name: string }[]).map((group) => group.name).sort()
      assert.deepEqual(groupNames, ['复盘', '重点'].sort())
      return { groupNames, detail, next }
    } finally {
      await client.stop()
    }
  }

  const current = await readDetails({})
  const legacy = await readDetails({ DAILYSCREEN_CORE_CAPABILITIES: 'read,execute,receipt' })
  // 独立导入产生各自的记录身份。对照分页和区块采用的事实。
  assert.deepEqual(legacy.groupNames, current.groupNames)
  for (const field of ['candidateId', 'state', 'revision', 'sourceCount', 'noteTotal', 'evidenceOffset', 'moreEvidence']) {
    assert.deepEqual(legacy.detail[field], current.detail[field], field)
    assert.deepEqual(legacy.next[field], current.next[field], field)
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

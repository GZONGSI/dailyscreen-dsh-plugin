/**
 * 运行版本目录：候选准备、完整性、启动计划与目录级共享配置。
 *
 * 这些规则决定两端在不同启动顺序下用同一个版本、解释器与目录配置；准备完整性
 * 和阶段选择都在这里钉住，避免把不完整的目录当成可启动版本。
 */
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import {
  adoptSharedConfig,
  launchPlanFor,
  prepareRunVersion,
  readRuntimeRecord,
  registerConfigClaim,
  sharedConfigDecision,
  updateRuntimeRecord,
  versionDirReady,
  versionDirFor,
  writeRuntimeRecord,
} from '../src/host/run-versions.ts'
import type { CheckRunner } from '../src/host/preparation.ts'
import type { RunVersionEntry, RuntimeRecord } from '../src/contracts/runtime.ts'

const tempDirs: string[] = []

function makeTempDir(prefix = 'dailyscreen-run-versions-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

/** 最小可用插件包：完整模块入口、Core 文件与随包证券名单。 */
function makePackage(): string {
  const root = makeTempDir('dailyscreen-pkg-')
  const moduleDir = path.join(root, 'python', 'src', 'dailyscreen_plugin')
  mkdirSync(moduleDir, { recursive: true })
  for (const name of ['__main__.py', 'core.py', 'server.py']) {
    writeFileSync(path.join(moduleDir, name), `# ${name}\n`, 'utf8')
  }
  mkdirSync(path.join(root, 'resources'), { recursive: true })
  writeFileSync(path.join(root, 'resources', 'securities.json'), '{"securities":[]}', 'utf8')
  return root
}

function passingCheck(overrides: Record<string, unknown> = {}): CheckRunner {
  return async () => ({
    code: 0,
    stdout: `${JSON.stringify({
      ok: true,
      python: '3.14.6',
      sqlite: '3.50.4',
      protocol: 2,
      protocols: [2],
      capabilities: ['read', 'execute', 'receipt', 'heartbeat', 'multi-connection', 'version-switch'],
      ...overrides,
    })}\n`,
    stderr: '',
  })
}

function prepare(pluginRoot: string, dataDir: string, version: string, check: CheckRunner = passingCheck()): Promise<RunVersionEntry> {
  return prepareRunVersion({
    pluginRoot,
    dataDir,
    version,
    python: 'python',
    runCheck: check,
  })
}

test('准备候选会把完整代码与证券名单复制进版本目录，重复准备复用同一目录', async () => {
  const pluginRoot = makePackage()
  const dataDir = makeTempDir()
  const entry = await prepare(pluginRoot, dataDir, '0.9.0-core.9')
  assert.equal(entry.ready, true)
  assert.equal(entry.dir, versionDirFor(dataDir, '0.9.0-core.9'))
  assert.deepEqual(entry.protocols, [2])
  assert.ok(entry.capabilities.includes('version-switch'))
  assert.equal(versionDirReady(entry.dir), true)
  assert.equal(existsSync(path.join(entry.dir, 'resources', 'securities.json')), true)
  assert.equal(existsSync(path.join(entry.dir, 'python', 'src', 'dailyscreen_plugin', 'core.py')), true)
  // 不把 __pycache__ 带进不可变版本目录。
  assert.equal(existsSync(path.join(entry.dir, 'python', 'src', 'dailyscreen_plugin', '__pycache__')), false)

  const again = await prepare(pluginRoot, dataDir, '0.9.0-core.9')
  assert.equal(again.digest, entry.digest)
  assert.equal(again.dir, entry.dir)
})

test('候选自检未通过时不登记可启动版本，也不留下半成品目录', async () => {
  const pluginRoot = makePackage()
  const dataDir = makeTempDir()
  const failing: CheckRunner = async () => ({
    code: 1,
    stdout: `${JSON.stringify({ ok: false, reasons: ['证券名单快照不存在'] })}\n`,
    stderr: '',
  })
  await assert.rejects(() => prepare(pluginRoot, dataDir, '0.9.0-core.9', failing), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'run-version-unavailable')
    assert.match((error as Error).message, /证券名单/)
    return true
  })
  const entryDir = versionDirFor(dataDir, '0.9.0-core.9')
  assert.equal(existsSync(entryDir), false, '自检失败不留可被误用的版本目录')
  assert.deepEqual(readRuntimeRecord(dataDir).versions, {})
})

test('版本目录被改动后不再视为完整，必须重新准备', async () => {
  const pluginRoot = makePackage()
  const dataDir = makeTempDir()
  const entry = await prepare(pluginRoot, dataDir, '0.9.0-core.9')
  writeFileSync(path.join(entry.dir, 'python', 'src', 'dailyscreen_plugin', 'core.py'), '# tampered\n', 'utf8')
  assert.equal(versionDirReady(entry.dir), false)
})

test('同名版本已有不同完整内容时拒绝替换运行文件', async () => {
  const pluginRoot = makePackage()
  const dataDir = makeTempDir()
  await prepare(pluginRoot, dataDir, '0.9.0-core.9')
  writeFileSync(path.join(pluginRoot, 'python', 'src', 'dailyscreen_plugin', 'core.py'), '# changed\n', 'utf8')
  await assert.rejects(() => prepare(pluginRoot, dataDir, '0.9.0-core.9'), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'run-version-unavailable')
    assert.match((error as Error).message, /提升插件包版本号/)
    return true
  })
})

function baseRecord(dataDir: string): RuntimeRecord {
  return {
    schema: 1,
    dataDir,
    current: null,
    versions: {},
    shared: { marketAuto: null, confirmed: false, claims: {} },
    maintenance: null,
  }
}

function entry(version: string, dataDir: string): RunVersionEntry {
  const dir = versionDirFor(dataDir, version)
  return {
    version,
    dir,
    python: 'python',
    protocols: [2],
    capabilities: ['read', 'execute', 'receipt', 'heartbeat', 'multi-connection', 'version-switch'],
    schemaVersion: 28,
    preparedAt: new Date().toISOString(),
    ready: true,
  }
}

test('启动计划按维护阶段选择当前、目标或回退版本', async () => {
  const pluginRoot = makePackage()
  const dataDir = makeTempDir()
  const a = await prepare(pluginRoot, dataDir, 'run-a')
  const b = await prepare(pluginRoot, dataDir, 'run-b')
  const fallback = { version: 'run-a', pluginRoot: a.dir, python: 'python', marketAuto: true }

  // 没有 current：用本端刚准备的候选（首次迁移）。
  let record = readRuntimeRecord(dataDir)
  record.current = null
  assert.equal(launchPlanFor(record, fallback).version, 'run-a')

  // 日常：当前版本。
  record = baseRecord(dataDir)
  record.versions = { 'run-a': a, 'run-b': b }
  record.current = a
  assert.equal(launchPlanFor(record, fallback).version, 'run-a')

  // 交班/迁移：目标版本。
  for (const phase of ['handover', 'migrating', 'self-checking'] as const) {
    const switching = baseRecord(dataDir)
    switching.versions = { 'run-a': a, 'run-b': b }
    switching.current = a
    switching.maintenance = { phase, source: { version: 'run-a' }, target: { version: 'run-b' } }
    const plan = launchPlanFor(switching, fallback)
    assert.equal(plan.version, 'run-b', phase)
    assert.equal(plan.mode, 'target', phase)
  }

  // 冻结后未交班 / 切换失败：回到原版本。
  for (const phase of ['frozen', 'backed-up', 'failed'] as const) {
    const recovering = baseRecord(dataDir)
    recovering.versions = { 'run-a': a, 'run-b': b }
    recovering.current = a
    recovering.maintenance = { phase, source: { version: 'run-a' }, target: { version: 'run-b' } }
    const plan = launchPlanFor(recovering, fallback)
    assert.equal(plan.version, 'run-a', phase)
    assert.equal(plan.mode, 'recovery', phase)
  }
})

test('启动计划拒绝不完整版本与缺失解释器', async () => {
  const pluginRoot = makePackage()
  const dataDir = makeTempDir()
  const a = await prepare(pluginRoot, dataDir, 'run-a')
  const record = baseRecord(dataDir)
  record.versions = { 'run-a': a }
  record.current = a
  // 版本目录被删除：不能静默改用别的目录。
  rmSync(a.dir, { recursive: true, force: true })
  assert.throws(
    () => launchPlanFor(record, { version: 'run-a', pluginRoot: a.dir, python: 'python', marketAuto: false }),
    (error: unknown) => (error as { code?: string }).code === 'run-version-unavailable',
  )

  const recovered = await prepare(pluginRoot, dataDir, 'run-a')
  const missingInterpreter = baseRecord(dataDir)
  missingInterpreter.versions = { 'run-a': { ...recovered, python: path.join(dataDir, 'no-such-python.exe') } }
  missingInterpreter.current = missingInterpreter.versions['run-a'] ?? null
  assert.throws(
    () =>
      launchPlanFor(missingInterpreter, {
        version: 'run-a',
        pluginRoot: recovered.dir,
        python: 'python',
        marketAuto: false,
      }),
    (error: unknown) => (error as { code?: string }).code === 'interpreter-missing',
  )
  void pluginRoot
})

test('目录配置主张不一致时要求明确确认，确认后两端采用同一值', async () => {
  const dataDir = makeTempDir()
  writeRuntimeRecord(dataDir, baseRecord(dataDir))
  const first = registerConfigClaim(dataDir, 'profile-web', true)
  assert.equal(first.decision.confirmed, true, '只有一个取值时自动确认')
  assert.equal(first.decision.marketAuto, true)

  // 另一个目录副本上模拟两端不同主张。
  const otherDir = makeTempDir()
  writeRuntimeRecord(otherDir, baseRecord(otherDir))
  const prepared = await prepare(makePackage(), otherDir, 'run-a')
  registerConfigClaim(otherDir, 'profile-web', true)
  const conflict = registerConfigClaim(otherDir, 'profile-desktop', false)
  assert.equal(conflict.decision.decisionRequired, true)
  assert.deepEqual(conflict.decision.values.sort(), [false, true])
  assert.throws(
    () =>
      launchPlanFor(readRuntimeRecord(otherDir), {
        version: prepared.version,
        pluginRoot: prepared.dir,
        python: 'python',
        marketAuto: true,
      }),
    (error: unknown) => (error as { code?: string }).code === 'config-unconfirmed',
  )

  assert.throws(() => adoptSharedConfig(otherDir, true, 'profile-web', undefined, false), /目录设置已变化/)
  const adopted = adoptSharedConfig(otherDir, false, 'profile-web')
  assert.equal(adopted.shared.confirmed, true)
  assert.equal(adopted.shared.autoConfirmed, false)
  assert.equal(adopted.shared.marketAuto, false)
  assert.equal(sharedConfigDecision(adopted).decisionRequired, false)
  assert.equal(adopted.shared.claims['profile-desktop']?.marketAuto, false)
})

test('运行记录读写保持未知字段并原子替换', () => {
  const dataDir = makeTempDir()
  const record = baseRecord(dataDir)
  record.versions = { 'run-a': entry('run-a', dataDir) }
  writeRuntimeRecord(dataDir, record)
  const raw = JSON.parse(readFileSync(path.join(dataDir, 'core-runtime.json'), 'utf8')) as Record<string, unknown>
  assert.equal(raw.schema, 1)
  assert.equal(typeof raw.updatedAt, 'string')
  // Core 写入的维护记录原样可读。
  updateRuntimeRecord(dataDir, (value) => {
    value.maintenance = {
      phase: 'handover',
      source: { version: 'run-a' },
      target: { version: 'run-b' },
      backupDir: path.join(dataDir, 'backups', 'switch-1'),
      backup: {
        at: '2026-11-29T00:00:00.000Z',
        dbBytes: 4096,
        dbSha256: 'a'.repeat(64),
        schemaVersion: 28,
        receipts: 3,
        originals: { imports: { files: 1, bytes: 8 } },
      },
    }
  })
  const read = readRuntimeRecord(dataDir)
  assert.equal(read.maintenance?.phase, 'handover')
  assert.equal(read.maintenance?.backup?.receipts, 3)
})

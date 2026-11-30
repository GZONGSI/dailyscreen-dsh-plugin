/**
 * 运行记录的跨进程互斥、目标失效回退与候选不可变发布。
 *
 * 复审缺陷都发生在进程/候选交错时：这里用真实 Python 进程持锁、并发准备同名
 * 版本和坏目标启动计划复现，而不是只测单进程顺序调用。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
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
  launchPlanFor,
  prepareRunVersion,
  readRuntimeRecord,
  updateRuntimeRecord,
  versionDirFor,
} from '../src/host/run-versions.ts'
import type { CheckRunner } from '../src/host/preparation.ts'
import type { RunVersionEntry, RuntimeRecord } from '../src/contracts/runtime.ts'
import { repoRoot, workerPython } from './harness.ts'

const tempDirs: string[] = []

function makeTempDir(prefix = 'dailyscreen-runtime-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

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

function passingCheck(): CheckRunner {
  return async () => ({
    code: 0,
    stdout: `${JSON.stringify({
      ok: true,
      protocol: 2,
      protocols: [2],
      capabilities: ['read', 'execute', 'receipt', 'heartbeat', 'multi-connection', 'version-switch'],
    })}\n`,
    stderr: '',
  })
}

function prepare(pluginRoot: string, dataDir: string, version: string, check: CheckRunner = passingCheck()): Promise<RunVersionEntry> {
  return prepareRunVersion({ pluginRoot, dataDir, version, python: 'python', runCheck: check })
}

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

test('宿主与 Core 的读改写不会互相覆盖字段', async () => {
  const dataDir = makeTempDir()
  const marker = path.join(dataDir, 'python-holds-lock')
  const script = [
    'import sys, time',
    'from pathlib import Path',
    'from dailyscreen_plugin import runtime_record',
    'def mutate(record):',
    '    state = dict(record.get("maintenance") or {})',
    '    state["phase"] = "handover"',
    '    record["maintenance"] = state',
    '    Path(sys.argv[2]).write_text("1")',
    '    time.sleep(0.6)',
    'runtime_record.update_record(Path(sys.argv[1]), mutate)',
  ].join('\n')
  const child = spawn(workerPython(), ['-c', script, dataDir, marker], {
    env: { ...process.env, PYTHONPATH: path.join(repoRoot, 'python', 'src') },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  const exit = new Promise<number>((resolve) => child.on('exit', (code) => resolve(code ?? 1)))
  try {
    const deadline = Date.now() + 10_000
    while (!existsSync(marker) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(existsSync(marker), true, 'Python 进程应先取得运行记录锁')
    const started = Date.now()
    updateRuntimeRecord(dataDir, (record) => {
      record.shared.claims['host-a'] = { marketAuto: true, at: new Date().toISOString() }
    })
    const waited = Date.now() - started
    assert.ok(waited >= 350, `宿主写入应先等 Python 释放锁（实际 ${waited}ms）`)
    assert.equal(await exit, 0)
    const record = readRuntimeRecord(dataDir)
    assert.equal(record.maintenance?.phase, 'handover')
    assert.equal(record.shared.claims['host-a']?.marketAuto, true)
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL')
  }
})

test('Core 等待宿主持有的记录锁，继续写入且宿主正常退出', async () => {
  const dataDir = makeTempDir()
  const marker = path.join(dataDir, 'node-holds-lock')
  const holder = spawn(process.execPath, [
    '--input-type=module', '-e', [
      "import { writeFileSync } from 'node:fs'",
      "import { updateRuntimeRecord } from './src/host/run-versions.ts'",
      'updateRuntimeRecord(process.argv[1], (record) => {',
      "  record.maintenance = { phase: 'handover' }",
      "  writeFileSync(process.argv[2], 'held')",
      '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 750)',
      '})',
    ].join('\n'), dataDir, marker,
  ], { cwd: repoRoot, stdio: 'ignore' })
  const holderExit = new Promise((resolve) => holder.once('exit', (code, signal) => resolve({ code, signal })))
  try {
    const deadline = Date.now() + 10_000
    while (!existsSync(marker) && Date.now() < deadline && holder.exitCode === null) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(existsSync(marker), true)
    const child = spawn(workerPython(), ['-c', [
      'import sys',
      'from dailyscreen_plugin import runtime_record',
      'def mutate(record):',
      '    assert record["maintenance"]["phase"] == "handover"',
      '    record["shared"]["confirmed"] = True',
      'runtime_record.update_record(sys.argv[1], mutate)',
    ].join('\n'), dataDir], {
      env: { ...process.env, PYTHONPATH: path.join(repoRoot, 'python', 'src') },
      stdio: 'inherit',
    })
    const coreExit = new Promise((resolve) => child.once('exit', (code) => resolve(code)))
    assert.deepEqual(await holderExit, { code: 0, signal: null })
    assert.equal(await coreExit, 0)
    assert.equal(readRuntimeRecord(dataDir).shared.confirmed, true)
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill()
  }
})

test('并发准备同名不同内容的候选：后完成者不能替换已发布目录', async () => {
  const pluginRoot = makePackage()
  const dataDir = makeTempDir()
  writeFileSync(path.join(pluginRoot, 'python', 'src', 'dailyscreen_plugin', 'core.py'), '# content-a\n', 'utf8')
  let checks = 0
  const check: CheckRunner = async () => {
    checks += 1
    await new Promise((resolve) => setTimeout(resolve, checks === 1 ? 50 : 250))
    return passingCheck()({ argv: [], cwd: '', env: {} })
  }
  const first = prepare(pluginRoot, dataDir, 'same-version', check)
  // 第二轮候选与第一轮不同内容，但版本号相同。
  await new Promise((resolve) => setTimeout(resolve, 10))
  writeFileSync(path.join(pluginRoot, 'python', 'src', 'dailyscreen_plugin', 'core.py'), '# content-b\n', 'utf8')
  const second = prepare(pluginRoot, dataDir, 'same-version', check)
  const outcomes = await Promise.allSettled([first, second])
  const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled')
  const rejected = outcomes.filter((outcome) => outcome.status === 'rejected')
  assert.equal(fulfilled.length, 1, `只能有一个候选发布成功：${JSON.stringify(outcomes)}`)
  assert.equal(rejected.length, 1)
  const error = (rejected[0] as PromiseRejectedResult).reason as { code?: string }
  assert.equal(error.code, 'run-version-unavailable')
  const record = readRuntimeRecord(dataDir)
  const entry = record.versions['same-version']
  assert.ok(entry)
  assert.equal(existsSync(path.join(entry.dir, 'python', 'src', 'dailyscreen_plugin', 'core.py')), true)
  assert.equal(readFileSync(path.join(entry.dir, 'version.json'), 'utf8').includes(entry.digest ?? ''), true)
})

test('目标版本启动前不可用时回退到原版本并给出失败原因', async () => {
  const pluginRoot = makePackage()
  const dataDir = makeTempDir()
  const a = await prepare(pluginRoot, dataDir, 'run-a')
  const b = await prepare(pluginRoot, dataDir, 'run-b')
  // 目标目录在准备后被破坏，模拟交班后文件缺失/被杀毒软件隔离。
  rmSync(b.dir, { recursive: true, force: true })
  const record = readRuntimeRecord(dataDir)
  record.versions['run-a'] = a
  record.versions['run-b'] = b
  record.current = a
  record.maintenance = {
    phase: 'handover',
    source: { version: 'run-a' },
    target: { version: 'run-b', dir: b.dir },
  }
  const plan = launchPlanFor(record, {
    version: 'run-a',
    pluginRoot,
    python: 'python',
    marketAuto: false,
  })
  assert.equal(plan.version, 'run-a')
  assert.equal(plan.mode, 'recovery')
  assert.equal(plan.recovery?.stage, 'handover')
  assert.equal(plan.recovery?.fromVersion, 'run-b')
  assert.equal(plan.recovery?.code, 'run-version-unavailable')
})

test('首次迁移中断后回退旧来源时使用本端已准备的修复包，不选择 versions/legacy', async () => {
  const pluginRoot = makePackage()
  const dataDir = makeTempDir()
  const prepared = await prepare(pluginRoot, dataDir, 'fixed-package')
  const record: RuntimeRecord = {
    ...baseRecord(dataDir),
    versions: { 'fixed-package': prepared },
    maintenance: {
      phase: 'failed',
      source: { version: 'legacy' },
      target: { version: 'fixed-package', dir: prepared.dir },
      backupDir: null,
      backup: null,
    },
  }
  const plan = launchPlanFor(record, {
    version: 'fixed-package',
    pluginRoot,
    python: 'python',
    marketAuto: false,
  })
  assert.equal(plan.version, 'fixed-package')
  assert.equal(plan.pluginRoot, prepared.dir)
  assert.notEqual(plan.pluginRoot, versionDirFor(dataDir, 'legacy'))
  assert.equal(plan.mode, 'recovery')
})

test('迁移目标丢失且原版本号是 legacy 时回退本端候选', async () => {
  const pluginRoot = makePackage()
  const dataDir = makeTempDir()
  const prepared = await prepare(pluginRoot, dataDir, 'fresh-package')
  const record: RuntimeRecord = {
    ...baseRecord(dataDir),
    versions: { 'fresh-package': prepared },
    maintenance: {
      phase: 'migrating',
      reason: 'first-start',
      source: { version: 'legacy' },
      target: { version: 'vanished', dir: versionDirFor(dataDir, 'vanished') },
    },
  }
  const plan = launchPlanFor(record, {
    version: 'fresh-package',
    pluginRoot,
    python: 'python',
    marketAuto: false,
  })
  assert.equal(plan.version, 'fresh-package')
  assert.equal(plan.mode, 'recovery')
  assert.equal(plan.recovery?.fromVersion, 'vanished')
})

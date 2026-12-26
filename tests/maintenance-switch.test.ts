/**
 * 运行版本切换与滚动更新（工单 03 的进程内证据）。
 *
 * 用真实插件运行态与真实 Python Core 验证：当前版本目录、候选准备、自动升级和故障回退
 * （冻结 → 一致备份 → 交班 → 迁移自检 → 恢复接单）、切换后读回原回执，以及首启动
 * 端插件包被移除后 Core 仍从数据目录的版本目录重启。
 */
import assert from 'node:assert/strict'
import {
  cpSync,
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

import { PluginRuntime, type PluginConfig } from '../src/host/runtime.ts'
import { CoreClient } from '../src/host/core-client.ts'
import { newerCore } from '../src/contracts/runtime.ts'
import { readRuntimeRecord, updateRuntimeRecord } from '../src/host/run-versions.ts'
import { createLocalSubprocess, isAlive, repoRoot, workerPython } from './harness.ts'

const tempDirs: string[] = []
const runtimes: PluginRuntime[] = []
const corePids = new Set<number>()

function makeTempDir(prefix = 'dailyscreen-switch-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/** 复制仓库内 Core 代码与证券名单，模拟一个可安装的插件包。 */
function makePackage(): string {
  const root = makeTempDir('dailyscreen-pkg-')
  mkdirSync(path.join(root, 'python'), { recursive: true })
  cpSync(path.join(repoRoot, 'python', 'src'), path.join(root, 'python', 'src'), {
    recursive: true,
    filter: (source) => !source.includes('__pycache__'),
  })
  mkdirSync(path.join(root, 'resources'), { recursive: true })
  cpSync(path.join(repoRoot, 'resources', 'securities.json'), path.join(root, 'resources', 'securities.json'))
  return root
}

function runtimeFor(options: {
  dataDir: string
  pluginRoot: string
  version: string
  marketAuto?: boolean
  /** 模拟不同 DSH Profile；同一路径会得到同一个 hostKey。 */
  profileDir?: string
}): PluginRuntime {
  const config: PluginConfig = {
    dataDir: options.dataDir,
    python: workerPython(),
    marketAuto: options.marketAuto ?? false,
  }
  const runtime = new PluginRuntime({
    pluginRoot: options.pluginRoot,
    version: options.version,
    config,
    subprocess: createLocalSubprocess(),
    env: {
      ...process.env,
      DAILYSCREEN_CORE_IDLE_SECONDS: '1.5',
      DAILYSCREEN_CORE_SETTLE_SECONDS: '2',
    },
    ...(options.profileDir === undefined ? {} : { profile: { dir: options.profileDir } }),
  })
  runtimes.push(runtime)
  return runtime
}

function recordCore(dataDir: string): number | null {
  try {
    const record = JSON.parse(readFileSync(path.join(dataDir, 'core-endpoint.json'), 'utf8')) as { pid?: number }
    if (typeof record.pid === 'number') {
      corePids.add(record.pid)
      return record.pid
    }
  } catch {
    // 没有记录说明 Core 已经退出
  }
  return null
}

/** 轮询异步条件；面板/维护等待真实进程状态时必须这样等，不能按固定睡眠猜。 */
async function waitForAsync(predicate: () => Promise<boolean>, timeoutMs = 40_000, intervalMs = 250): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate().catch(() => false)) return true
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return false
}

test('自动升级按数字比较 Core 版本，其他版本保持原状', () => {
  assert.ok(newerCore('0.9.0-core.100', '0.9.0-core.99'))
  assert.ok(!newerCore('0.9.0-core.9', '0.9.0-core.85'))
  assert.ok(!newerCore('0.9.0-core.85', '0.9.0-core.85'))
  assert.ok(!newerCore('0.9.0-core.85', '0.9.0-core.14-b'))
})

test('加载新版插件时相同内容复用实例，内容更新自动交班，旧端不降级，只有故障可回退', async t => {
  const dataDir = makeTempDir()
  const pluginRoot = makePackage()
  const web = runtimeFor({ dataDir, pluginRoot, version: '0.9.0-core.83', profileDir: '/profiles/web' })
  await executeEcho(web, 'before-auto')
  const pid = recordCore(dataDir)
  assert.ok(pid)
  const same = runtimeFor({ dataDir, pluginRoot, version: '0.9.0-core.84' })
  await same.startForAutoUpdate()
  assert.equal(recordCore(dataDir), pid)
  assert.equal((await same.status()).runtime.currentVersion, '0.9.0-core.83')
  await same.dispose()
  const another = runtimeFor({ dataDir, pluginRoot, version: '0.9.0-core.85' })
  await another.startForAutoUpdate()
  await another.dispose()
  const obsolete = path.join(dataDir, 'versions', '0.9.0-core.84')
  assert.ok(existsSync(obsolete))

  const changed = makePackage()
  writeFileSync(path.join(changed, 'python/src/release.py'), '# updated core')
  const desktop = runtimeFor({ dataDir, pluginRoot: changed, version: '0.9.0-core.86', profileDir: '/profiles/desktop' })
  await Promise.all([desktop.startForAutoUpdate(), executeEcho(desktop, 'during-auto')])
  const view = (await desktop.status()).runtime
  assert.equal(view.currentVersion, '0.9.0-core.86', view.upgradeNotice)
  assert.deepEqual(Object.keys(readRuntimeRecord(dataDir).versions).sort(), [
    '0.9.0-core.83', '0.9.0-core.85', '0.9.0-core.86',
  ])
  assert.ok(!existsSync(obsolete))
  assert.equal(view.maintenance?.reason, 'auto')
  assert.equal(view.maintenance?.phase, 'resumed')
  assert.ok(view.maintenance?.backupAvailable)
  assert.equal((await desktop.receipt('during-auto')).receipt.requestId, 'during-auto')
  const next = recordCore(dataDir)
  assert.ok(next && next !== pid)
  await web.startForAutoUpdate()
  assert.equal((await web.receipt('before-auto')).receipt.requestId, 'before-auto')
  assert.equal(recordCore(dataDir), next)
  assert.equal(view.recoveryVersion, undefined)
  await assert.rejects(desktop.rollbackUpgrade('0.9.0-core.83'), /没有可回退/)
  // 仅注入连接失败状态，重连、冻结、备份和回退均走真实 Core。
  const snapshot = (await desktop.status()).worker
  const failure = t.mock.getter(CoreClient.prototype, 'runtime', () => ({ ...snapshot, phase: 'failed' as const }))
  assert.equal((await desktop.status()).runtime.recoveryVersion, '0.9.0-core.83')
  await assert.rejects(desktop.rollbackUpgrade('0.9.0-core.85'), /没有可回退/)
  await desktop.rollbackUpgrade('0.9.0-core.83')
  failure.mock.restore()
  await desktop.startForAutoUpdate()
  const reverted = (await desktop.status()).runtime
  assert.equal(reverted.currentVersion, '0.9.0-core.83')
  assert.match(reverted.upgradeNotice ?? '', /手动回退/)
  assert.equal(reverted.upgradePending, false)
  recordCore(dataDir)
  await desktop.dispose()
  await web.dispose()
})

test('原生操作在途时不交班，结算后无需再次打开诊断即可自动升级', async t => {
  const dataDir = makeTempDir()
  const web = runtimeFor({ dataDir, pluginRoot: makePackage(), version: '0.9.0-core.84', profileDir: '/profiles/web' })
  const pluginRoot = makePackage()
  writeFileSync(path.join(pluginRoot, 'python/src/release.py'), '# changed')
  const desktop = runtimeFor({ dataDir, pluginRoot, version: '0.9.0-core.85', profileDir: '/profiles/desktop' })
  await web.withNativeEffect(async () => {
    const pid = recordCore(dataDir)
    // 只在安排自动重试时缩短 15 秒的等待，保留真实的定时回调、跨进程冻结和交班。
    const schedule = globalThis.setTimeout
    const timer = t.mock.method(globalThis, 'setTimeout', ((fn: () => void, ms?: number, ...args: unknown[]) =>
      schedule(fn, ms === 15_000 ? 500 : ms, ...args)) as typeof setTimeout)
    await desktop.startForAutoUpdate()
    timer.mock.restore()
    const view = (await desktop.status()).runtime
    assert.equal(view.currentVersion, '0.9.0-core.84')
    assert.ok(view.upgradePending)
    assert.match(view.upgradeNotice ?? '', /自动重试/)
    assert.equal(recordCore(dataDir), pid)
  })
  assert.ok(await waitForAsync(async () => {
    const view = (await desktop.status()).runtime
    return view.currentVersion === '0.9.0-core.85' && !view.upgradePending
  }))
  recordCore(dataDir)
  await desktop.dispose()
  await web.dispose()
})

async function shutdownRuntime(runtime: PluginRuntime): Promise<void> {
  await runtime.dispose().catch(() => undefined)
}

after(async () => {
  for (const runtime of runtimes) await shutdownRuntime(runtime)
  for (const pid of corePids) {
    if (!isAlive(pid)) continue
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // 已经退出
    }
  }
  for (const pid of corePids) {
    const deadline = Date.now() + 5_000
    while (isAlive(pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

async function executeEcho(runtime: PluginRuntime, requestId: string): Promise<void> {
  const result = await runtime.execute(
    { requestId, command: { name: 'smoke.echo', input: { message: requestId } } },
    { id: 'switch-test', kind: 'human' },
  )
  assert.equal(result.status, 'committed')
}

test('自动升级到候选版本：冻结、备份、交班、迁移自检后读回原回执', async () => {
  const dataDir = makeTempDir()
  const packageA = makePackage()
  const packageB = makePackage()
  writeFileSync(path.join(packageB, 'python/src/release.py'), '# updated core')
  const a = runtimeFor({ dataDir, pluginRoot: packageA, version: '0.9.0-core.1', profileDir: '/profiles/web' })
  await executeEcho(a, 'before-switch')
  recordCore(dataDir)
  const before = await a.status()
  assert.equal(before.runtime.currentVersion, '0.9.0-core.1')
  assert.equal(before.runtime.launch?.version, '0.9.0-core.1')
  assert.ok(before.runtime.versions.some((entry) => entry.version === '0.9.0-core.1' && entry.ready))

  // 另一端只准备自己的候选：切换前当前版本不变。
  const b = runtimeFor({ dataDir, pluginRoot: packageB, version: '0.9.0-core.2', profileDir: '/profiles/desktop' })
  await b.prepare()
  const prepared = await a.status()
  assert.ok(prepared.runtime.versions.some((entry) => entry.version === '0.9.0-core.2' && entry.ready))
  assert.equal(prepared.runtime.currentVersion, '0.9.0-core.1')

  await b.startForAutoUpdate()
  const switched = await b.status()
  assert.equal(switched.runtime.currentVersion, '0.9.0-core.2')
  assert.equal(switched.runtime.maintenance?.phase, 'resumed')
  assert.equal(switched.runtime.maintenance?.backupAvailable, true)
  assert.equal(switched.runtime.launch?.version, '0.9.0-core.2')
  recordCore(dataDir)

  // 切换后仍能按原 requestId 读回切换前的回执，并继续提交新业务。
  assert.ok(switched.worker.instanceId)
  assert.ok(await waitForAsync(async () => {
    const { worker } = await a.status()
    return worker.phase === 'ready' && worker.instanceId === switched.worker.instanceId
  }), '旧端应重新连接到自动升级后的实例')
  const found = await a.receipt('before-switch')
  assert.equal(found.receipt.requestId, 'before-switch')
  await executeEcho(a, 'after-switch')
  const after = await a.receipt('after-switch')
  assert.equal(after.receipt.status, 'committed')

  // 数据目录保留版本目录、维护记录与备份。
  const record = JSON.parse(readFileSync(path.join(dataDir, 'core-runtime.json'), 'utf8')) as {
    versions: Record<string, unknown>
    maintenance: { resumeBoundary?: { receipts?: number }; backupDir?: string }
  }
  assert.ok(record.versions['0.9.0-core.1'])
  assert.ok(record.versions['0.9.0-core.2'])
  assert.ok((record.maintenance.resumeBoundary?.receipts ?? 0) >= 1)
  assert.ok(existsSync(record.maintenance.backupDir ?? ''), '备份目录应当保留')

  // 首启动端的插件包被移除后，Core 仍从数据目录的版本目录重启并继续业务。
  rmSync(packageA, { recursive: true, force: true })
  const beforeKill = (await a.status()).worker.instanceId
  const pid = recordCore(dataDir)
  assert.equal(typeof pid, 'number')
  process.kill(pid as number, 'SIGKILL')
  // 进程死亡后连接层才会发现断开：必须等到换了新实例，不能只看上一次快照。
  const recovered = await waitForAsync(async () => {
    const status = await a.status()
    return status.worker.phase === 'ready' && status.worker.instanceId !== beforeKill
  })
  assert.equal(recovered, true, `移除首启动端插件包后仍应能从版本目录重启 Core（${JSON.stringify((await a.status()).worker)}）`)
  await executeEcho(a, 'after-package-removed')
  void b
})

test('交班后目标目录缺失：宿主登记失败并回到原版本，不反复重试坏目标', async () => {
  const dataDir = makeTempDir()
  const packageA = makePackage()
  const packageB = makePackage()
  const a = runtimeFor({ dataDir, pluginRoot: packageA, version: 'test-run-a' })
  await executeEcho(a, 'before-target-loss')
  const b = runtimeFor({ dataDir, pluginRoot: packageB, version: 'test-run-b' })
  await b.prepare()
  const record = readRuntimeRecord(dataDir)
  const target = record.versions['test-run-b']
  assert.ok(target)
  const pid = recordCore(dataDir)
  assert.equal(typeof pid, 'number')
  process.kill(pid as number, 'SIGKILL')
  assert.equal(await waitForAsync(async () => !isAlive(pid as number)), true)

  // 模拟交班后目标目录被删除/隔离：宿主在启动 Python 前就会发现，必须先把维护
  // 阶段推进为 failed，再按原版本启动，而不是永远在同一坏目标上重试。
  rmSync(target.dir, { recursive: true, force: true })
  updateRuntimeRecord(dataDir, (value) => {
    value.maintenance = {
      phase: 'handover',
      reason: 'user',
      source: { version: 'test-run-a' },
      target: { version: 'test-run-b', dir: target.dir, python: target.python },
      backupDir: null,
      backup: null,
    }
  })
  const status = await a.status()
  assert.equal(status.runtime.launch?.version, 'test-run-a')
  assert.equal(status.runtime.launch?.mode, 'recovery')
  const ready = await waitForAsync(async () => {
    try {
      const result = await a.read('system.status')
      return result.ready === true
    } catch {
      return false
    }
  }, 60_000)
  assert.equal(ready, true)
  const after = readRuntimeRecord(dataDir)
  assert.equal(after.current?.version, 'test-run-a')
  assert.equal(after.maintenance?.phase, 'rolled-back')
  assert.equal(after.maintenance?.failure?.stage, 'handover')
  assert.match(after.maintenance?.failure?.message ?? '', /目录不完整|不存在/)
  await executeEcho(a, 'after-target-loss')
})

test('两端目录配置主张不一致时拒绝启动，确认采用值后继续', async () => {
  const dataDir = makeTempDir()
  const packageA = makePackage()
  const packageB = makePackage()
  const a = runtimeFor({
    dataDir,
    pluginRoot: packageA,
    version: 'test-config-a',
    marketAuto: true,
    profileDir: '/profiles/web',
  })
  const b = runtimeFor({
    dataDir,
    pluginRoot: packageB,
    version: 'test-config-b',
    marketAuto: false,
    profileDir: '/profiles/desktop',
  })
  await b.startForAutoUpdate()
  await a.startForAutoUpdate()
  const status = await a.status()
  assert.equal(status.runtime.shared.decisionRequired, true)
  assert.deepEqual([...status.runtime.shared.values].sort(), [false, true])
  assert.equal(recordCore(dataDir), null)
  await assert.rejects(() => a.read('system.status'), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'config-unconfirmed')
    return true
  })

  const adopted = await a.adoptDirectoryConfig(false)
  assert.equal(adopted.runtime.shared.confirmed, true)
  assert.equal(adopted.runtime.shared.marketAuto, false)
  assert.equal(adopted.runtime.shared.decisionRequired, false)
  const started = await a.read('system.status')
  assert.equal(started.ready, true)
  recordCore(dataDir)
})

test('在线 Core 暂停冲突日程，并应用目录明确采用值', async () => {
  const dataDir = makeTempDir()
  const a = runtimeFor({
    dataDir, pluginRoot: makePackage(), version: 'online-config-a', marketAuto: true, profileDir: '/profiles/web',
  })
  const b = runtimeFor({
    dataDir, pluginRoot: makePackage(), version: 'online-config-b', marketAuto: false, profileDir: '/profiles/desktop',
  })
  const enabled = async (): Promise<unknown> => {
    const reply = await a.read('market.status')
    return (reply.auto as { enabled?: boolean } | undefined)?.enabled
  }
  assert.equal(await enabled(), true)
  const originalPid = recordCore(dataDir)
  await b.startForAutoUpdate()
  assert.equal((await b.status()).runtime.shared.decisionRequired, true)
  assert.equal(await waitForAsync(async () => (await enabled()) === false, 5_000), true)
  await b.adoptDirectoryConfig(true)
  assert.equal(await waitForAsync(async () => (await enabled()) === true, 5_000), true)
  assert.equal(recordCore(dataDir), originalPid)
})

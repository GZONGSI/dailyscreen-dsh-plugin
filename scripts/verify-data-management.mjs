/** 同一独立数据副本，分别使用锁定 Web 和 Electron 内置宿主。 */
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { copyBaselineData } from './lib/release-check.mjs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readAsarText } from './asar-index.mjs'
import { createDshCli, desktopInstallRoot } from './lib/dsh-cli.mjs'
import { dshCliEntry, hasExited, loginToHost, removeRunArtifacts, waitFor } from './lib/isolation.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const { name: packageName, version } = JSON.parse(readFileSync(path.join(root, 'package.json')))
const { dsh: dshVersion } = JSON.parse(readFileSync(path.join(root, 'host-lock.json')))
const tmp = path.join(root, '.local/tmp')
mkdirSync(tmp, { recursive: true })
assert.equal(realpathSync(tmp), tmp)
const devRoot = mkdtempSync(path.join(tmp, '20261222-data-management-'))
const home = path.join(devRoot, 'home')
const upgrade = process.argv.includes('--upgrade')
const dataDir = upgrade ? path.join(home, 'dailyscreen') : path.join(devRoot, 'data')
const packagesDir = path.join(devRoot, 'pkgs')
const python = path.join(root, '.local/dev-rework/venv/Scripts/python.exe')
const sessions = []
const install = desktopInstallRoot()
const exe = path.join(install, 'DeepSeek Harness.exe')
const asar = path.join(install, 'resources/app.asar')
const dsh = path.join(asar, 'dsh')
const runtime = path.join(install, 'resources/runtime')
const bin = path.join(runtime, 'bin')

async function start(profile, desktop, baseline = false) {
  const env = { ...process.env, DSH_HOME: home, DSH_PROFILE: profile, DAILYSCREEN_DATA_DIR: dataDir,
    DAILYSCREEN_PYTHON: python, DAILYSCREEN_MARKET_AUTO: '0', DAILYSCREEN_CORE_IDLE_SECONDS: '2' }
  delete env.DSH_PROFILE_DIR
  if (upgrade) delete env.DAILYSCREEN_DATA_DIR
  const cli = createDshCli({ root, devRoot, home, packagesDir, profile, packageName, version, dshVersion, env: () => ({ ...env }) })
  assert.equal(cli.hostVersion(), dshVersion)
  cli.ensureProfile()
  if (baseline) cli.installTarball(path.join(root, '.local/pkgs', packageName + '-0.9.0-core.139.tgz'))
  else cli.installPlugin()
  const args = desktop ? ['--expose-internals', path.join(dsh, 'node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js'),
    dsh, path.join(home, 'profiles', profile), path.join(runtime, 'primary-runtime'),
    path.join(runtime, 'primary-runtime/dependencies/pnpm/bin/pnpm.mjs'), bin]
    : [dshCliEntry(), '--profile', profile, '--host', '127.0.0.1', '--no-open', '--port', '0']
  if (desktop) Object.assign(env, { ELECTRON_RUN_AS_NODE: '1', DSH_DESKTOP_NODE_EXECUTABLE: exe, PATH: bin + path.delimiter + env.PATH })
  const child = spawn(desktop ? exe : process.execPath, args, { cwd: root, env, windowsHide: true,
    stdio: desktop ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'] })
  const session = { child, stdout: '', cli }
  sessions.push(session)
  let origin
  child.stdout.on('data', chunk => {
    session.stdout += chunk
    if (!desktop) origin = session.stdout.match(/https?:\/\/127\.0\.0\.1:\d+/)?.[0]
  })
  child.stderr.resume()
  if (desktop) {
    session.desktopSecret = randomBytes(32).toString('base64url')
    child.on('message', m => { if (m.type === 'ready') origin = new URL(m.url).origin })
    child.send({ type: 'desktop-auth', secret: session.desktopSecret })
  }
  await waitFor(() => !!origin || hasExited(child), 90000)
  assert.ok(origin, profile + ' 未启动')
  const { cookie } = await loginToHost(origin, session)
  const api = (name, body) => fetch(origin + '/dailyscreen/api/' + name, {
    // 模拟官方桌面协议转发，不能给内置宿主补上已经被移除的 Origin。
    headers: { cookie, ...(desktop ? {} : { origin }), 'content-type': 'application/json',
      ...(name === 'settings/storage' ? { 'x-dailyscreen-storage': '1' } : {}) },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  })
  assert.ok(await waitFor(async () => (await api('status')).ok, 30000))
  const status = await (await api('status')).json()
  assert.equal(status.isolation.dataDir, dataDir)
  if (baseline) {
    assert.equal(status.plugin.version, '0.9.0-core.139')
    await stop(session)
    assert.ok(await waitFor(() => !existsSync(path.join(dataDir, 'worker.lock')), 25000))
    sessions.pop()
    return
  }
  assert.equal(status.plugin.version, version)
  console.log(profile, dshVersion, version)
  const tool = await api('settings/cleanup.py')
  assert.equal(tool.status, 200)
  assert.equal(await tool.text(), readFileSync(path.join(root, 'python/src/dailyscreen_plugin/cleanup.py'), 'utf8'))
  return async (body, reject = false) => {
    const res = await api('settings/storage', body)
    const result = await res.json()
    assert.equal(res.ok, !reject, JSON.stringify(result).slice(0, 350))
    return result
  }
}

async function stop(session) {
  const child = session.child
  if (hasExited(child)) return
  if (child.connected) child.send({ type: 'shutdown' })
  else child.kill('SIGTERM')
  assert.ok(await waitFor(() => hasExited(child), 20000))
}

try {
  assert.equal(JSON.parse(readAsarText(asar, 'dsh/package.json')).version, dshVersion)
  mkdirSync(packagesDir)
  const tgz = packageName + '-' + version + '.tgz'
  copyFileSync(path.join(root, '.local/pkgs', tgz), path.join(packagesDir, tgz))
  copyBaselineData(path.join(root, '.local/acceptance/03/calibration-data'), dataDir, { allowedRoot: devRoot })
  mkdirSync(path.join(dataDir, 'market-cache'), { recursive: true })
  writeFileSync(path.join(dataDir, 'market-cache/hsjday.zip'), 'cache')
  if (upgrade) await start('storage-web', false, true)
  writeFileSync(path.join(dataDir, 'market-cache/package.json'), JSON.stringify({
    version: '2026-11-18', date: '2026-11-18', bytes: 5, sha256: createHash('sha256').update('cache').digest('hex'),
  }))
  const foreign = path.join(dataDir, 'imports', 'e'.repeat(32) + '.src')
  writeFileSync(foreign, 'unrelated')
  const web = await start('storage-web', false)
  const desktop = await start('storage-desktop', true)
  const inventory = { action: 'inventory' }
  const initial = await web(inventory)
  assert.ok(initial.market.bars > 0)
  assert.deepEqual((await desktop(inventory)).market, initial.market)
  const cache = await web({ action: 'cache' })
  assert.equal(cache.count, 2)
  await desktop({ token: cache.token }, true)
  await web({ token: cache.token })
  await web({ token: cache.token }, true)
  assert.deepEqual((await desktop(inventory)).market, initial.market)
  const remove = await desktop({ action: 'market', before: 'all' })
  // 持有旧读事务，让 Web 压缩停在 WAL 检查点，桌面端此时不得清理。
  const reader = new DatabaseSync(path.join(dataDir, 'dailyscreen.sqlite3'), { readOnly: true })
  reader.exec('BEGIN')
  reader.prepare('SELECT * FROM market_series LIMIT 1').get()
  await desktop({ token: remove.token })
  const blocked = await web({ action: 'compact' })
  const waiting = web({ token: blocked.token }, true)
  try {
    await new Promise(resolve => setTimeout(resolve, 400))
    await desktop({ action: 'cache' }, true)
    await waiting
  } finally { reader.close() }
  assert.equal((await web(inventory)).market.bars, 0)
  const compact = await web({ action: 'compact' })
  const result = await web({ token: compact.token })
  console.log('bars', initial.market.bars, 'initial', initial.sizes, 'prior', result.prior, 'after', result.sizes)
  assert.ok(result.sizes.database < result.prior.database)
  await stop(sessions[0])
  sessions[0].cli.removePlugin()
  assert.ok((await desktop(inventory)).sizes.database)
  await stop(sessions[1])
  sessions[1].cli.removePlugin()
  assert.ok(await waitFor(() => !existsSync(path.join(dataDir, 'worker.lock')), 25000))
  const tool = path.join(devRoot, 'cleanup.py')
  copyFileSync(path.join(root, 'python/src/dailyscreen_plugin/cleanup.py'), tool)
  const run = spawnSync(python, ['-I', '-X', 'utf8', tool, 'purge', dataDir, '--apply', '--backup', path.join(devRoot, 'saved.zip')],
    { input: path.basename(dataDir) + '\nDELETE\n', encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' } })
  assert.equal(run.status, 0, run.stderr)
  assert.ok(!existsSync(path.join(dataDir, 'dailyscreen.sqlite3')))
  assert.equal(readFileSync(foreign, 'utf8'), 'unrelated')
  console.log('uninstall and offline cleanup OK', run.stdout.split('保留或未识别').at(-1).slice(0, 500))
  assert.ok(!existsSync(path.join(dataDir, 'versions', version, 'version.json')))
} finally {
  for (const session of sessions) await stop(session)
  if (await waitFor(() => !existsSync(path.join(dataDir, 'worker.lock')), 25000)) {
    assert.equal(realpathSync(devRoot), devRoot)
    assert.ok(removeRunArtifacts(tmp, [devRoot])[0].removed)
  } else console.warn('仍有活动 Core，保留现场', devRoot)
}

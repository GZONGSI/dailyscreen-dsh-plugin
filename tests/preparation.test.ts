/**
 * 准备态测试：数据目录与解释器的解析顺序、自检失败时给出可读原因，以及
 * 插件包不完整时的具体提示。这些是「没装 Python 也能看到为什么」的保证。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import { expandHome, prepare, resolveDshHome } from '../src/host/preparation.ts'
import { repoRoot } from './harness.ts'

const temps: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'dailyscreen-prep-'))
  temps.push(dir)
  return dir
}

after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

const okReport = {
  ok: true,
  reasons: [] as string[],
  python: '3.14.6',
  executable: 'C:/Python314/python.exe',
  implementation: 'cpython',
  sqlite: '3.50.4',
  protocol: 1,
  capabilities: ['read', 'execute', 'receipt'],
  writable: true,
  sqliteOk: true,
}

test('DSH_HOME 优先于家目录默认值，并支持 ~ 展开', () => {
  assert.equal(resolveDshHome({ DSH_HOME: '~/custom' }, 'C:/home'), path.join('C:/home', 'custom'))
  assert.equal(resolveDshHome({ DSH_HOME: 'C:/abs/.dsh' }, 'C:/home'), path.resolve('C:/abs/.dsh'))
  assert.equal(resolveDshHome({}, 'C:/home'), path.join('C:/home', '.dsh'))
  assert.equal(expandHome('~/x', 'C:/home'), path.join('C:/home', 'x'))
  assert.equal(expandHome('C:/y', 'C:/home'), 'C:/y')
})

test('数据目录按 配置 → DAILYSCREEN_DATA_DIR → DSH_HOME/dailyscreen 解析', async () => {
  const configured = path.join(tempDir(), 'configured')
  const fromEnv = path.join(tempDir(), 'from-env')
  const dshHome = tempDir()
  const runCheck = async (): Promise<{ code: number; stdout: string; stderr: string }> => ({
    code: 0,
    stdout: JSON.stringify(okReport),
    stderr: '',
  })

  const prepared = await prepare({
    pluginRoot: repoRoot,
    dataDir: configured,
    env: { DSH_HOME: dshHome, DAILYSCREEN_DATA_DIR: fromEnv },
    home: dshHome,
    runCheck,
  })
  assert.equal(prepared.dataDir, configured)

  const fromEnvironment = await prepare({
    pluginRoot: repoRoot,
    env: { DSH_HOME: dshHome, DAILYSCREEN_DATA_DIR: fromEnv },
    home: dshHome,
    runCheck,
  })
  assert.equal(fromEnvironment.dataDir, fromEnv)

  const fromHome = await prepare({
    pluginRoot: repoRoot,
    env: { DSH_HOME: dshHome },
    home: dshHome,
    runCheck,
  })
  assert.equal(fromHome.dataDir, path.join(dshHome, 'dailyscreen'))
})

test('自检通过时准备就绪，检查项全部为真且没有下一步提示', async () => {
  const dataDir = path.join(tempDir(), 'data')
  const prepared = await prepare({
    pluginRoot: repoRoot,
    dataDir,
    python: 'C:/configured/python.exe',
    env: {},
    home: tempDir(),
    runCheck: async () => ({ code: 0, stdout: JSON.stringify(okReport), stderr: '' }),
  })
  assert.equal(prepared.ready, true)
  assert.equal(prepared.python.executable !== null, true)
  for (const check of prepared.python.checks) assert.equal(check.ok, true, `${check.name} 应当通过：${check.detail}`)
  assert.equal(prepared.python.nextStep, undefined)
})

test('自检跑不起来时给出具体的下一步，而不是抛错', async () => {
  const prepared = await prepare({
    pluginRoot: repoRoot,
    dataDir: path.join(tempDir(), 'data'),
    env: {},
    home: tempDir(),
    runCheck: async () => {
      throw new Error('spawn python ENOENT')
    },
  })
  assert.equal(prepared.ready, false)
  const interpreter = prepared.python.checks.find((check) => check.name === 'python-interpreter')
  assert.equal(interpreter?.ok, false)
  assert.match(interpreter?.detail ?? '', /ENOENT/)
  assert.match(prepared.python.nextStep ?? '', /Python 3\.11\+/)
})

test('已装包在独立环境缺失时给出准备命令，重查后使用数据目录内的 venv', async () => {
  const pluginRoot = tempDir()
  const module = path.join(pluginRoot, 'python', 'src', 'dailyscreen_plugin')
  mkdirSync(module, {recursive:true})
  writeFileSync(path.join(module, '__main__.py'), '')
  const dataDir = tempDir()
  const options = {pluginRoot,dataDir,env:{},runCheck:async () => ({code:0,stdout:JSON.stringify(okReport),stderr:''})}
  const first = await prepare(options)
  assert.equal(first.ready, false)
  assert.match(first.python.nextStep ?? '', /-m venv --without-pip/)
  const python = process.platform === 'win32' ? path.join(dataDir,'venv','Scripts','python.exe') : path.join(dataDir,'venv','bin','python')
  mkdirSync(path.dirname(python), {recursive:true})
  writeFileSync(python, '')
  const prepared = await prepare(options)
  assert.equal(prepared.ready, true)
  assert.equal(prepared.python.executable, python)
})

test('插件包缺少 Python 入口时明确说是包不完整', async () => {
  const pluginRoot = tempDir()
  mkdirSync(path.join(pluginRoot, 'python'), { recursive: true })
  const prepared = await prepare({
    pluginRoot,
    dataDir: path.join(tempDir(), 'data'),
    env: {},
    home: tempDir(),
    runCheck: async () => ({ code: 0, stdout: JSON.stringify(okReport), stderr: '' }),
  })
  assert.equal(prepared.ready, false)
  const moduleCheck = prepared.python.checks.find((check) => check.name === 'worker-module')
  assert.equal(moduleCheck?.ok, false)
  assert.match(prepared.python.nextStep ?? '', /插件包不完整/)
})

test('解释器按 配置 → DAILYSCREEN_PYTHON → 隔离 venv → PATH 的顺序解析', async () => {
  const seen: string[] = []
  const runCheck = async (spec: { argv: readonly string[] }): Promise<{ code: number; stdout: string; stderr: string }> => {
    seen.push(spec.argv[0] ?? '')
    return { code: 0, stdout: JSON.stringify(okReport), stderr: '' }
  }
  const base = { pluginRoot: repoRoot, dataDir: path.join(tempDir(), 'data'), home: tempDir(), runCheck }

  const configured = await prepare({ ...base, python: 'C:/custom/python.exe', env: { DAILYSCREEN_PYTHON: 'C:/env/python.exe' } })
  assert.equal(configured.python.source, 'config')

  const fromEnv = await prepare({ ...base, env: { DAILYSCREEN_PYTHON: 'C:/env/python.exe' } })
  assert.equal(fromEnv.python.source, 'env')

  const fromPath = await prepare({ ...base, env: {} })
  assert.equal(fromPath.python.source === 'venv' || fromPath.python.source === 'path', true)
  assert.equal(seen.length, 3)
})

/**
 * 准备隔离的 Python 环境：在 `.local/dev-rework/venv` 建一个只给本插件用的 venv，
 * 然后用它跑一次真实自检。业务模块随插件包分发（不 pip 安装），靠 PYTHONPATH 找到。
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { ensureVenv } from './lib/venv.mjs'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const devRoot = path.join(root, '.local', 'dev-rework')
const modulePath = path.join(root, 'python', 'src')
const dataDir = path.join(devRoot, 'data')

function env(extra = {}) {
  const inherited = process.env.PYTHONPATH ?? ''
  return {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    PYTHONPATH: inherited === '' ? modulePath : `${modulePath}${path.delimiter}${inherited}`,
    ...extra,
  }
}

function fail(message) {
  console.error(`准备失败：${message}`)
  process.exit(1)
}

let venvPython
try {
  venvPython = ensureVenv(devRoot, { log: (line) => console.log(line) })
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}

const version = spawnSync(
  venvPython,
  ['-c', 'import sys, dailyscreen_plugin; print(dailyscreen_plugin.__version__, sys.version.split()[0])'],
  { encoding: 'utf8', env: env() },
)
if (version.status !== 0) fail(`无法导入 dailyscreen_plugin：${(version.stderr ?? '').trim()}`)
console.log(`模块版本与解释器：${version.stdout.trim()}`)

mkdirSync(dataDir, { recursive: true })
const check = spawnSync(venvPython, ['-m', 'dailyscreen_plugin', '--check', '--data-dir', dataDir], {
  encoding: 'utf8',
  env: env(),
})
const output = (check.stdout ?? '').trim()
console.log(output === '' ? '自检没有输出' : `自检输出：${output}`)
const report = output === '' ? null : JSON.parse(output.split(/\r?\n/).at(-1))
if (report === null || report.ok !== true) {
  const reasons = Array.isArray(report?.reasons) ? report.reasons.join('；') : '自检未通过'
  fail(`Python 环境不可用：${reasons}`)
}
console.log(`隔离环境就绪：${report.executable}（数据目录 ${dataDir}）`)

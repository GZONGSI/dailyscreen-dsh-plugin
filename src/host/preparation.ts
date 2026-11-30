/**
 * 运行准备：确定数据目录、找到可用的 Python、跑一次真实自检。
 *
 * 每条检查都要说清"缺什么、去哪补"，因为这些结论会原样显示在准备页面里；
 * 准备工作失败也只是准备页面的内容，绝不影响普通 DSH 会话。
 * @module host/preparation
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import * as path from 'node:path'

import type { PreparationCheck } from '../contracts/api.ts'

/** 解释器来源，方便用户在准备页面核对是否用了隔离环境。 */
export type PythonSource = 'config' | 'env' | 'venv' | 'path' | 'missing'

/** `python -m dailyscreen_plugin --check` 的 JSON 报告（只声明本插件读取的字段）。 */
export interface PythonReport {
  ok: boolean
  reasons?: string[]
  python?: string
  executable?: string
  sqlite?: string
  dataDir?: string
  writable?: boolean
  sqliteOk?: boolean
  protocol?: number
  capabilities?: string[]
}

/** 跑一次自检的注入点：宿主实现用 subprocess 服务，测试可以直接替换。 */
export type CheckRunner = (input: {
  argv: readonly string[]
  cwd: string
  env: NodeJS.ProcessEnv
}) => Promise<{ code: number | null; stdout: string; stderr: string }>

/** 准备阶段的可配置输入。 */
export interface PreparationOptions {
  /** 插件安装目录（包根），用于定位 python/ 与隔离 venv。 */
  pluginRoot: string
  env?: NodeJS.ProcessEnv
  home?: string
  cwd?: string
  /** 用户显式配置的数据目录，优先级最高。 */
  dataDir?: string
  /** 用户显式配置的 Python 解释器。 */
  python?: string
  runCheck: CheckRunner
}

/** 一次准备的结论。 */
export interface Preparation {
  dshHome: string | null
  dataDir: string | null
  python: {
    executable: string | null
    source: PythonSource
    checks: PreparationCheck[]
    nextStep?: string
  }
  ready: boolean
}

/** 展开 `~` 前缀（宿主用 `DSH_HOME` 时常见）。 */
export function expandHome(value: string, home: string): string {
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(home, value.slice(2))
  return value
}

/**
 * 解析 DSH Home：`DSH_HOME` 优先，否则 `<home>/.dsh`。
 * 与宿主自带插件同一套规则，便于两处显示同一个目录。
 */
export function resolveDshHome(env: NodeJS.ProcessEnv = process.env, home = homedir()): string | null {
  const declared = env.DSH_HOME?.trim()
  if (declared) return path.resolve(expandHome(declared, home))
  return path.join(home, '.dsh')
}

export function resolveDataDir(
  configured: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string | null {
  const explicit = configured?.trim() || env.DAILYSCREEN_DATA_DIR?.trim()
  if (explicit) return path.resolve(expandHome(explicit, home))
  const dshHome = resolveDshHome(env, home)
  return dshHome === null ? null : path.join(dshHome, 'dailyscreen')
}

/** 仓库内隔离开发 venv 的解释器路径（不存在时会被跳过）。 */
export function isolatedVenvPython(pluginRoot: string): string {
  return process.platform === 'win32'
    ? path.join(pluginRoot, '.local', 'dev-rework', 'venv', 'Scripts', 'python.exe')
    : path.join(pluginRoot, '.local', 'dev-rework', 'venv', 'bin', 'python')
}

function detail(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseReport(stdout: string): PythonReport | null {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
  const last = lines.at(-1)
  if (last === undefined) return null
  try {
    const value: unknown = JSON.parse(last)
    return typeof value === 'object' && value !== null ? (value as PythonReport) : null
  } catch {
    return null
  }
}

function adviceFor(check: PreparationCheck): string {
  switch (check.name) {
    case 'worker-module':
      return '插件包不完整：重新安装插件（pnpm run pack:plugin 后重装）'
    case 'python-interpreter':
      return '安装 Python 3.11+，或设置 DAILYSCREEN_PYTHON 指向可用解释器'
    case 'data-dir':
      return '把数据目录指向可写位置（设置 DAILYSCREEN_DATA_DIR 或修正 DSH_HOME）'
    case 'sqlite':
      return '换一个本地磁盘目录作为数据目录：SQLite 需要可写文件系统'
    default:
      return '按上面的原因修正后点"重新检查"'
  }
}

/**
 * 做一次完整准备：解析目录 → 解析解释器 → 跑真实自检 → 汇总给用户看的检查项。
 */
export async function prepare(options: PreparationOptions): Promise<Preparation> {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const cwd = options.cwd ?? options.pluginRoot
  const dshHome = resolveDshHome(env, home)

  const dataDir = resolveDataDir(options.dataDir, env, home)

  const moduleEntry = path.join(options.pluginRoot, 'python', 'src', 'dailyscreen_plugin', '__main__.py')
  const hasModule = existsSync(moduleEntry)
  const moduleCheck: PreparationCheck = {
    name: 'worker-module',
    ok: hasModule,
    detail: hasModule ? `Python 模块入口：${moduleEntry}` : `缺少 Python 模块入口：${moduleEntry}`,
  }

  if (dataDir === null) {
    const checks: PreparationCheck[] = [
      { name: 'data-dir', ok: false, detail: '无法确定数据目录：DSH_HOME 不可用且没有配置 DAILYSCREEN_DATA_DIR' },
      moduleCheck,
    ]
    return {
      dshHome,
      dataDir,
      python: {
        executable: null,
        source: 'missing',
        checks,
        nextStep: '设置 DAILYSCREEN_DATA_DIR 指向一个可写目录',
      },
      ready: false,
    }
  }

  const configuredPython = options.python?.trim()
  const envPython = env.DAILYSCREEN_PYTHON?.trim()
  const dataPython = process.platform === 'win32'
    ? path.join(dataDir, 'venv', 'Scripts', 'python.exe')
    : path.join(dataDir, 'venv', 'bin', 'python')
  const venvPython = existsSync(dataPython) ? dataPython : isolatedVenvPython(options.pluginRoot)
  const venvExists = existsSync(venvPython)

  let executable: string | null = null
  let source: PythonSource = 'missing'
  if (configuredPython) {
    executable = expandHome(configuredPython, home)
    source = 'config'
  } else if (envPython) {
    executable = expandHome(envPython, home)
    source = 'env'
  } else if (venvExists) {
    executable = venvPython
    source = 'venv'
  } else {
    executable = process.platform === 'win32' ? 'python' : 'python3'
    source = 'path'
  }

  const checks: PreparationCheck[] = []
  let report: PythonReport | null = null
  let runFailure: string | null = null

  // Python 模块随插件包分发，不装进解释器：自检与 worker 都靠 PYTHONPATH 找到它。
  const modulePath = path.join(options.pluginRoot, 'python', 'src')
  const inherited = env.PYTHONPATH
  const checkEnv: NodeJS.ProcessEnv = {
    ...env,
    PYTHONIOENCODING: 'utf-8',
    PYTHONPATH: inherited === undefined || inherited === '' ? modulePath : `${modulePath}${path.delimiter}${inherited}`,
  }

  try {
    const outcome = await options.runCheck({
      argv: [executable, '-m', 'dailyscreen_plugin', '--check', '--data-dir', dataDir],
      cwd,
      env: checkEnv,
    })
    report = parseReport(outcome.stdout)
    if (report === null) {
      runFailure = `自检没有输出可解析的 JSON（退出码 ${String(outcome.code)}）${outcome.stderr.trim() ? `：${outcome.stderr.trim()}` : ''}`
    }
  } catch (error) {
    runFailure = `无法运行 ${executable}：${detail(error)}`
  }

  if (report === null) {
    checks.push({ name: 'python-interpreter', ok: false, detail: runFailure ?? '自检没有给出结论' })
  } else {
    const reasons = (report.reasons ?? []).filter((reason) => reason.trim() !== '')
    // 能拿到报告说明解释器本身可用；只有版本不达标才算解释器检查失败。
    const versionTooLow = reasons.some((reason) => reason.includes('Python 版本'))
    checks.push({
      name: 'python-interpreter',
      ok: !versionTooLow,
      detail: `Python ${report.python ?? '未知'}（${report.executable ?? executable}，来源 ${source}）`,
    })
    checks.push({
      name: 'data-dir',
      ok: report.writable !== false,
      detail: `${dataDir}（${report.writable === false ? '不可写' : '可写'}）`,
    })
    checks.push({
      name: 'sqlite',
      ok: report.sqliteOk !== false,
      detail: `SQLite ${report.sqlite ?? '未知'}${report.sqliteOk === false ? '（不可用）' : ''}`,
    })
    if (reasons.length > 0) {
      checks.push({ name: 'preflight', ok: false, detail: reasons.join('；') })
    }
  }
  checks.push(moduleCheck)
  if (source === 'path') {
    checks.push({ name: 'python-venv', ok: false, detail: '尚未创建 DailyScreen 独立 Python 环境' })
  }

  const failed = checks.filter((check) => !check.ok)
  const preparation: Preparation = {
    dshHome,
    dataDir,
    python: { executable, source, checks },
    ready: failed.length === 0,
  }
  const firstFailure = failed[0]
  if (firstFailure?.name === 'python-venv') {
    preparation.python.nextStep = `在终端运行 ${executable} -m venv --without-pip "${path.join(dataDir, 'venv')}"，然后点击「重新准备并重试」`
  } else if (firstFailure !== undefined) {
    preparation.python.nextStep = adviceFor(firstFailure)
  }
  return preparation
}

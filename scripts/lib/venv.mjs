/**
 * 隔离 venv 的唯一算法：脚本、测试都按同一套路径找解释器。
 *
 * 说明：本模块只负责"解释器在哪、必要时建一个"；业务模块随包分发，
 * 靠 `PYTHONPATH=<包根>/python/src` 加载，不需要 pip 安装进 venv。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'

/** 隔离根下的 venv 解释器路径（Windows 与 POSIX 各一份）。 */
export function venvPython(devRoot) {
  return process.platform === 'win32'
    ? path.join(devRoot, 'venv', 'Scripts', 'python.exe')
    : path.join(devRoot, 'venv', 'bin', 'python')
}

/** 建 venv 用的基解释器；可用 `DAILYSCREEN_BASE_PYTHON` 指定。 */
export function basePython() {
  if (process.env.DAILYSCREEN_BASE_PYTHON !== undefined) return process.env.DAILYSCREEN_BASE_PYTHON
  return process.platform === 'win32' ? 'python' : 'python3'
}

/** 确保 `<devRoot>/venv` 存在并返回其解释器；已存在就复用。 */
export function ensureVenv(devRoot, { log = console.log } = {}) {
  const existing = venvPython(devRoot)
  if (existsSync(existing)) return existing
  mkdirSync(devRoot, { recursive: true })
  const base = basePython()
  log(`创建隔离 venv：${path.join(devRoot, 'venv')}（基解释器 ${base}）`)
  const result = spawnSync(base, ['-m', 'venv', path.join(devRoot, 'venv')], { stdio: 'inherit' })
  if (result.status !== 0) {
    throw new Error(
      `创建 venv 失败（退出码 ${String(result.status)}）：请确认 ${base} 可用，或设置 DAILYSCREEN_BASE_PYTHON 指向解释器`,
    )
  }
  return venvPython(devRoot)
}

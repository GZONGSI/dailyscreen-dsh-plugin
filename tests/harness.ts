/**
 * 测试用的最小宿主替身：只实现本插件真正用到的 `subprocess` 与路径能力，
 * 让 CoreClient 的生命周期测试跑在真实的 Python worker 上。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'

import type { SubprocessHandle, SubprocessOutcome, SubprocessService, SubprocessSpawnSpec } from '../src/host/subprocess.ts'

/** 仓库根（测试文件在 `<root>/tests/`）。 */
export const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

/** 隔离 venv 的解释器；没准备 venv 时退回 PATH 上的 python。 */
export function workerPython(): string {
  const venv =
    process.platform === 'win32'
      ? path.join(repoRoot, '.local', 'dev-rework', 'venv', 'Scripts', 'python.exe')
      : path.join(repoRoot, '.local', 'dev-rework', 'venv', 'bin', 'python')
  return existsSync(venv) ? venv : process.platform === 'win32' ? 'python' : 'python3'
}

/** 用 node:child_process 实现宿主 subprocess 契约。 */
export function createLocalSubprocess(): SubprocessService {
  return {
    spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
      const child = spawn(spec.argv[0] ?? '', spec.argv.slice(1), {
        cwd: spec.cwd,
        env: (spec.env ?? process.env) as NodeJS.ProcessEnv,
        stdio: [
          spec.stdio.stdin === 'pipe' ? 'pipe' : 'ignore',
          spec.stdio.stdout === 'pipe' ? 'pipe' : 'ignore',
          spec.stdio.stderr === 'pipe' ? 'pipe' : 'ignore',
        ],
        windowsHide: true,
      })
      const done = new Promise<SubprocessOutcome>((resolve) => {
        child.on('exit', (code, signal) => resolve({ exitCode: code, signal: signal ?? null }))
        child.on('error', () => resolve({ exitCode: null, signal: null }))
      })
      const stdin: Writable | undefined = child.stdin ?? undefined
      const stdout: Readable | undefined = child.stdout ?? undefined
      const stderr: Readable | undefined = child.stderr ?? undefined
      return {
        ...(stdin === undefined ? {} : { stdin }),
        ...(stdout === undefined ? {} : { stdout }),
        ...(stderr === undefined ? {} : { stderr }),
        done,
        terminate() {
          child.kill('SIGKILL')
        },
        waitForExit(signal?: AbortSignal): Promise<boolean> {
          if (signal === undefined) return done.then(() => true)
          if (signal.aborted) return Promise.resolve(false)
          return Promise.race([
            done.then(() => true),
            new Promise<boolean>((resolve) => signal.addEventListener('abort', () => resolve(false), { once: true })),
          ])
        },
      }
    },
  }
}

/** 临时数据目录，用完删掉。 */
export function makeTempDir(prefix = 'dailyscreen-test-'): string {
  return mkdtempSync(path.join(tmpdir(), prefix))
}

export function removeDir(target: string): void {
  rmSync(target, { recursive: true, force: true })
}

/** 轮询等待条件成立。 */
export async function waitFor(predicate: () => boolean, timeoutMs = 20_000, intervalMs = 100): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return false
}

/** 进程是否还活着。 */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

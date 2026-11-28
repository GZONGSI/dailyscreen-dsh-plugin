/**
 * 按需启动一个独立的 Core 候选进程。
 *
 * **为什么必须 detached + 忽略 stdio：** 宿主 `ctx.subprocess` 启动的子进程会被放进
 * Windows 的 kill-on-close Job，宿主一退出（或崩溃）它们就一起被结束。共享 Core 必须
 * 比任一宿主活得久，才能让另一端的 Web/Desktop 继续用同一个实例（见
 * docs/architecture/shared-core.md）。独立进程组加上全丢弃的 stdio 让 Core 不依赖宿主
 * 的管道和生命周期；诊断输出由 Core 自己写进数据目录的 `core.log`。
 *
 * 启动失败（解释器不存在、权限不足等）由调用方映射成失败状态并计入共享预算；
 * 本模块不自行重试。
 * @module host/launcher
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as path from 'node:path'

/** 交给 spawner 的启动规格；字段取值固定为可分离的形态。 */
export interface CoreSpawnSpec {
  argv: readonly string[]
  cwd: string
  env: NodeJS.ProcessEnv
  detached: true
  windowsHide: true
  stdio: 'ignore'
}

/** spawner 返回的最小进程句柄；测试可注入替身。 */
export interface CoreChildHandle {
  pid?: number
  unref(): void
  kill(signal?: NodeJS.Signals): boolean
}

/** 进程启动器注入点；默认实现用 `node:child_process`。 */
export type CoreProcessSpawner = (spec: CoreSpawnSpec) => CoreChildHandle

/** `spawnCore` 的输入。 */
export interface CoreLaunchOptions {
  python: string
  pluginRoot: string
  dataDir: string
  env?: NodeJS.ProcessEnv
  attempt?: string
  spawn?: CoreProcessSpawner
}

function defaultSpawner(spec: CoreSpawnSpec): CoreChildHandle {
  const child = spawn(spec.argv[0] ?? '', spec.argv.slice(1), {
    cwd: spec.cwd,
    env: spec.env,
    detached: spec.detached,
    windowsHide: spec.windowsHide,
    stdio: spec.stdio,
  })
  // 分离进程组并释放事件循环引用：宿主退出不会 .kill() 它，也不会等它。
  child.unref()
  // spawn 的 ENOENT/EACCES 以异步 error 事件到达，没有监听器会升级成宿主进程的
  // 未捕获异常。启动结论交给端点记录与启动超时判定，这里只保证宿主不被带崩。
  child.on('error', () => undefined)
  return {
    ...(child.pid === undefined ? {} : { pid: child.pid }),
    unref: () => child.unref(),
    kill: (signal) => child.kill(signal),
  }
}

/**
 * 启动一个 Core 候选进程并立即返回它的身份信息。
 *
 * `attempt` 会传给 Core 并写进启动失败记录，便于把两端的同一次尝试对上。
 * spawn 的同步错误直接抛给调用方；成功返回不等待 Core 就绪。
 */
export function spawnCore(options: CoreLaunchOptions): { pid: number | null; attempt: string; argv: string[] } {
  const attempt = options.attempt ?? randomUUID()
  const argv = [options.python, '-m', 'dailyscreen_plugin', '--data-dir', options.dataDir]

  // Python 模块随插件包分发，不装进解释器：与 CoreClient 一样靠 PYTHONPATH 定位。
  const packagePath = path.join(options.pluginRoot, 'python', 'src')
  const inherited = options.env ?? process.env
  const inheritedPythonPath = inherited.PYTHONPATH
  const env: NodeJS.ProcessEnv = {
    ...inherited,
    PYTHONPATH:
      inheritedPythonPath === undefined || inheritedPythonPath === ''
        ? packagePath
        : `${packagePath}${path.delimiter}${inheritedPythonPath}`,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUNBUFFERED: '1',
    DAILYSCREEN_HOST_PID: String(process.pid),
    DAILYSCREEN_STARTUP_ATTEMPT: attempt,
  }

  // 工作目录用数据目录（与 CoreClient 一致）：Windows 上进程会锁住 cwd，不能锁插件包目录。
  const spec: CoreSpawnSpec = {
    argv,
    cwd: options.dataDir,
    env,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  }
  const spawner = options.spawn ?? defaultSpawner
  const handle = spawner(spec)
  handle.unref()
  return { pid: handle.pid ?? null, attempt, argv }
}

/**
 * 启动器测试：用注入的 spawner 检查候选进程的 argv、cwd、可分离规格、环境变量拼装，
 * 以及 attempt / pid / unref 的返回值契约。默认 spawner 不在这里执行（那会真的起 Python）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import { detachedExecutable, spawnCore } from '../src/host/launcher.ts'
import type { CoreChildHandle, CoreProcessSpawner, CoreSpawnSpec } from '../src/host/launcher.ts'

const temps: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'dailyscreen-launch-'))
  temps.push(dir)
  return dir
}

interface CapturedSpawn {
  spec: CoreSpawnSpec | null
  unrefs: number
}

function capturingSpawner(handle: CoreChildHandle = { pid: 4242, unref() {} }): {
  captured: CapturedSpawn
  spawn: CoreProcessSpawner
} {
  const captured: CapturedSpawn = { spec: null, unrefs: 0 }
  // 包一层记录 unref 调用次数，同时保持句柄的其他行为不变。
  const spawn: CoreProcessSpawner = (spec) => {
    captured.spec = spec
    return {
      ...(handle.pid === undefined ? {} : { pid: handle.pid }),
      unref: () => {
        captured.unrefs += 1
        handle.unref()
      },
    }
  }
  return { captured, spawn }
}

after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

test('注入 spawner 收到可分离规格，argv 与环境按契约拼装', () => {
  const dataDir = tempDir()
  const pluginRoot = path.join(tempDir(), 'plugin')
  const interpreterDir = tempDir()
  const python = path.join(interpreterDir, 'python.exe')
  writeFileSync(python, '', 'utf8')
  const inputEnv: NodeJS.ProcessEnv = {
    PATH: 'C:/bin',
    PYTHONPATH: 'C:/inherited',
    DAILYSCREEN_MARKET_AUTO: '0',
    DAILYSCREEN_NOW: '2026-11-28T00:00:00.000Z',
    CUSTOM_FLAG: 'yes',
  }
  const { captured, spawn } = capturingSpawner()

  const result = spawnCore({
    python,
    pluginRoot,
    dataDir,
    env: inputEnv,
    attempt: 'attempt-1',
    spawn,
  })

  const spec = captured.spec
  assert.notEqual(spec, null, 'spawner 必须被调用')
  if (spec === null) return
  assert.deepEqual(result.argv, [python, '-m', 'dailyscreen_plugin', '--data-dir', dataDir])
  assert.deepEqual(spec.argv, result.argv)
  assert.equal(result.attempt, 'attempt-1')
  assert.equal(result.pid, 4242)
  assert.equal(spec.cwd, dataDir)
  assert.equal(spec.detached, true)
  assert.equal(spec.windowsHide, true)
  assert.equal(spec.stdio, 'ignore')
  assert.equal(
    spec.env.PYTHONPATH,
    `${path.join(pluginRoot, 'python', 'src')}${path.delimiter}C:/inherited`,
  )
  assert.equal(spec.env.PYTHONIOENCODING, 'utf-8')
  assert.equal(spec.env.PYTHONUNBUFFERED, '1')
  assert.equal(spec.env.DAILYSCREEN_HOST_PID, String(process.pid))
  assert.equal(spec.env.DAILYSCREEN_STARTUP_ATTEMPT, 'attempt-1')
  // 其他环境变量原样透传
  assert.equal(spec.env.DAILYSCREEN_MARKET_AUTO, '0')
  assert.equal(spec.env.DAILYSCREEN_NOW, '2026-11-28T00:00:00.000Z')
  assert.equal(spec.env.CUSTOM_FLAG, 'yes')
  assert.equal(spec.env.PATH, 'C:/bin')
  assert.equal(inputEnv.PYTHONPATH, 'C:/inherited', '不得改写调用方传入的环境对象')
  assert.equal(captured.unrefs, 1, '返回的句柄必须 unref，宿主退出不等待 Core')
})

test('省略 attempt 时生成非空 UUID；没有继承 PYTHONPATH 时只用包路径', () => {
  const dataDir = tempDir()
  const pluginRoot = path.join(tempDir(), 'plugin')
  const { captured, spawn } = capturingSpawner()

  const result = spawnCore({ python: 'python', pluginRoot, dataDir, env: {}, spawn })

  assert.match(result.attempt, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
  const spec = captured.spec
  assert.notEqual(spec, null)
  if (spec === null) return
  assert.equal(spec.env.PYTHONPATH, path.join(pluginRoot, 'python', 'src'))
  assert.equal(spec.env.DAILYSCREEN_STARTUP_ATTEMPT, result.attempt)
  assert.equal(spec.cwd, dataDir)
})

test('句柄没有 pid 时返回 null，spawn 同步错误原样抛给调用方', () => {
  const dataDir = tempDir()
  const pluginRoot = path.join(tempDir(), 'plugin')
  const noPid = spawnCore({
    python: 'python',
    pluginRoot,
    dataDir,
    env: {},
    spawn: () => ({ unref() {} }),
  })
  assert.equal(noPid.pid, null)

  assert.throws(
    () =>
      spawnCore({
        python: 'python',
        pluginRoot,
        dataDir,
        env: {},
        spawn: () => {
          throw new Error('spawn 失败')
        },
      }),
    /spawn 失败/,
  )
})

test('Windows 上优先用同目录的 pythonw.exe 启动 Core，避免 GUI 宿主弹出控制台', () => {
  const dataDir = tempDir()
  const pluginRoot = path.join(tempDir(), 'plugin')
  const interpreterDir = tempDir()
  const python = path.join(interpreterDir, 'python.exe')
  const pythonw = path.join(interpreterDir, 'pythonw.exe')
  writeFileSync(python, '', 'utf8')
  writeFileSync(pythonw, '', 'utf8')

  if (process.platform === 'win32') {
    assert.equal(detachedExecutable(python), pythonw)
    assert.equal(detachedExecutable(pythonw), pythonw)
    const { captured, spawn } = capturingSpawner()
    const result = spawnCore({ python, pluginRoot, dataDir, env: {}, spawn })
    assert.equal(result.argv[0], pythonw)
    assert.equal(captured.spec?.argv[0], pythonw)
  } else {
    assert.equal(detachedExecutable(python), python)
  }

  // 没有同目录 pythonw.exe 时回退到调用方给出的解释器（旧行为）。
  const fallbackDir = tempDir()
  const fallbackPython = path.join(fallbackDir, 'python.exe')
  writeFileSync(fallbackPython, '', 'utf8')
  const { captured, spawn } = capturingSpawner()
  const result = spawnCore({ python: fallbackPython, pluginRoot, dataDir, env: {}, spawn })
  assert.equal(result.argv[0], fallbackPython)
  assert.equal(captured.spec?.argv[0], fallbackPython)
})

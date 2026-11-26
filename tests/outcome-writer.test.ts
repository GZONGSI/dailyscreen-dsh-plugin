/**
 * 成果文件宿主 I/O 的行为测试：文本走 `ctx.fs.writeText`，二进制走随包助手 +
 * `ctx.subprocess`，受限会话先经 `ctx.sandbox.confine`；失败必须可定位、可重试。
 *
 * 另用系统 Python 真实执行一次助手，核对目录创建、原子写入与 base64 长度。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'

import {
  createOutcomeFileWriter,
  readOutcomeFile,
  OutcomeFileFailure,
  type FileSystemLike,
  type FsTargetLike,
  type OutcomeWriterEnvironment,
  type SandboxProviderLike,
} from '../src/host/outcome-writer.ts'
import type { SubprocessHandle, SubprocessService, SubprocessSpawnSpec } from '../src/host/subprocess.ts'
import { workerPython } from './harness.ts'

interface FakeFs {
  files: Map<string, Buffer>
  dirs: Set<string>
  writes: Array<{ path: string; text: string }>
  fs: FileSystemLike
}

function fakeFs(): FakeFs {
  const files = new Map<string, Buffer>()
  const dirs = new Set<string>()
  const writes: Array<{ path: string; text: string }> = []
  const fs: FileSystemLike = {
    async resolve(target, opts) {
      const absolute = path.isAbsolute(target) ? path.normalize(target) : path.resolve(opts?.cwd ?? process.cwd(), target)
      return { displayPath: absolute, targetKey: absolute } satisfies FsTargetLike
    },
    processPath: (target) => target.displayPath,
    async stat(target) {
      const display = target.displayPath
      if (files.has(display)) return { type: 'file', size: files.get(display)?.length }
      if (dirs.has(display)) return { type: 'directory' }
      return undefined
    },
    async writeText(target, content) {
      writes.push({ path: target.displayPath, text: content })
      const operation = files.has(target.displayPath) ? 'update' : 'create'
      files.set(target.displayPath, Buffer.from(content, 'utf8'))
      return { operation }
    },
    async readBytes(target, _signal, maxBytes) {
      const data = files.get(target.displayPath)
      if (data === undefined) throw Object.assign(new Error('not found'), { code: 'FS_NOT_FOUND' })
      if (data.length > maxBytes) throw Object.assign(new Error('too large'), { code: 'FS_TOO_LARGE' })
      return new Uint8Array(data)
    },
  }
  return { files, dirs, writes, fs }
}

interface FakeSpawn {
  spec: SubprocessSpawnSpec
  stdin: string
}

function fakeSubprocess(options: {
  exitCode?: number
  stderr?: string
  stdinError?: string
  onStdin?: (payload: string, spec: SubprocessSpawnSpec) => void
} = {}): { service: SubprocessService; spawns: FakeSpawn[] } {
  const spawns: FakeSpawn[] = []
  const service: SubprocessService = {
    spawn(spec) {
      const record: FakeSpawn = { spec, stdin: '' }
      spawns.push(record)
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      let finished = false
      const done = new Promise<{ exitCode: number | null; signal: string | null }>((resolve) => {
        const finish = (): void => {
          if (finished) return
          finished = true
          options.onStdin?.(record.stdin, spec)
          if (options.stderr !== undefined && options.stderr !== '') stderr.write(options.stderr)
          stdout.end()
          stderr.end()
          resolve({ exitCode: options.exitCode ?? 0, signal: null })
        }
        stdin.on('data', (chunk: Buffer | string) => {
          record.stdin += String(chunk)
        })
        stdin.on('end', finish)
        stdin.on('error', finish)
      })
      // 模拟助手提前退出后管道异步报错：同一次 spawn 内先让 stdout/stderr 结束，
      // 再在下一 tick 触发 stdin 的 EPIPE，writer 必须在同一操作里接住。
      if (options.stdinError !== undefined) {
        process.nextTick(() => {
          const error = new Error(options.stdinError)
          Object.assign(error, { code: 'EPIPE' })
          stdin.emit('error', error)
        })
      }
      const handle: SubprocessHandle = {
        stdin,
        stdout,
        stderr,
        done,
        terminate() {},
        async waitForExit() {
          await done
          return true
        },
      }
      return handle
    },
  }
  return { service, spawns }
}

function baseEnv(overrides: Partial<OutcomeWriterEnvironment> = {}): OutcomeWriterEnvironment {
  return {
    pluginRoot: 'C:\\plugin',
    python: async () => 'C:\\python\\python.exe',
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: 'C:\\work' }) },
    ...overrides,
  }
}

test('文本成果走 ctx.fs.writeText，父目录缺失时先调用助手创建', async () => {
  const fs = fakeFs()
  const child = fakeSubprocess()
  const writer = createOutcomeFileWriter(baseEnv({ fs: fs.fs, subprocess: child.service }))
  const result = await writer({
    cwd: 'C:\\work',
    path: 'dailyscreen/outcomes/note.md',
    format: 'markdown',
    text: '# 标题\n\n正文\n',
    bytes: null,
  })
  assert.equal(result.displayPath, path.resolve('C:\\work', 'dailyscreen/outcomes/note.md'))
  assert.equal(result.operation, 'create')
  assert.equal(fs.writes.length, 1)
  assert.match(fs.writes[0]?.text ?? '', /# 标题/)
  assert.equal(child.spawns.length, 1, '只创建目录，不另外启动写入进程')
  assert.equal(child.spawns[0]?.spec.argv[2], '--mkdir')
  assert.equal(child.spawns[0]?.spec.argv[3], path.resolve('C:\\work', 'dailyscreen/outcomes'))
  assert.equal(child.spawns[0]?.spec.cwd, 'C:\\work')
})

test('二进制成果走助手写入：base64 经 stdin，路径与编码在 argv', async () => {
  const fs = fakeFs()
  fs.dirs.add('C:\\work')
  const child = fakeSubprocess({
    onStdin(payload, spec) {
      const index = spec.argv.indexOf('--write')
      const target = index >= 0 ? spec.argv[index + 1] : undefined
      if (target !== undefined) fs.files.set(target, Buffer.from(payload, 'base64'))
    },
  })
  const writer = createOutcomeFileWriter(baseEnv({ fs: fs.fs, subprocess: child.service }))
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x00, 0xff])
  const result = await writer({
    cwd: 'C:\\work',
    path: 'dailyscreen/outcomes/report.pdf',
    format: 'pdf',
    text: null,
    bytes,
  })
  assert.equal(result.displayPath, path.resolve('C:\\work', 'dailyscreen/outcomes/report.pdf'))
  assert.equal(result.operation, 'create')
  assert.equal(child.spawns.length, 1)
  assert.equal(child.spawns[0]?.spec.argv[3], result.displayPath)
  assert.equal(child.spawns[0]?.spec.argv[4], 'base64')
  assert.deepEqual(fs.files.get(result.displayPath), Buffer.from(bytes))
})

test('助手 stdin 异步管道错误转为可重试失败，不逃出工具调用', async () => {
  const fs = fakeFs()
  fs.dirs.add('C:\\work')
  fs.dirs.add(path.resolve('C:\\work', 'dailyscreen', 'outcomes'))
  const writer = createOutcomeFileWriter(baseEnv({
    fs: fs.fs,
    subprocess: fakeSubprocess({ stdinError: 'EPIPE: broken pipe' }).service,
  }))
  await assert.rejects(
    writer({
      cwd: 'C:\\work',
      path: 'dailyscreen/outcomes/report.pdf',
      format: 'pdf',
      text: null,
      bytes: new Uint8Array([1, 2, 3]),
    }),
    (error: unknown) => {
      assert.ok(error instanceof OutcomeFileFailure)
      assert.equal(error.code, 'file-write-failed')
      assert.match(error.message, /EPIPE|stdin/)
      return true
    },
  )
})

test('受限会话在启动助手前用 ctx.sandbox.confine 包住同一 argv 与策略', async () => {  const fs = fakeFs()
  fs.dirs.add('C:\\work')
  const child = fakeSubprocess({
    onStdin(payload, spec) {
      const index = spec.argv.indexOf('--write')
      const target = index >= 0 ? spec.argv[index + 1] : undefined
      if (target !== undefined) fs.files.set(target, Buffer.from(payload, 'base64'))
    },
  })
  const confined = [ 'sandbox-runner', '--policy', 'workspace-write', '--', 'C:\\python\\python.exe', 'helper', '--write', 'x' ]
  const policies: unknown[] = []
  const sandbox: SandboxProviderLike = {
    async confine(argv, policy) {
      policies.push({ argv: [...argv], policy })
      return { argv: ['sandbox-runner', '--policy', policy.mode, '--', ...argv], denialSignatures: ['access denied'] }
    },
  }
  const writer = createOutcomeFileWriter(baseEnv({
    fs: fs.fs,
    subprocess: child.service,
    sandbox,
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: 'C:\\work' }) },
  }))
  await writer({
    session: { id: 'session-1' },
    cwd: 'C:\\work',
    path: 'dailyscreen/outcomes/report.docx',
    format: 'docx',
    text: null,
    bytes: new Uint8Array([1, 2, 3]),
  })
  assert.equal(policies.length, 1)
  assert.deepEqual((policies[0] as { policy: { mode: string } }).policy.mode, 'workspace-write')
  assert.deepEqual(child.spawns[0]?.spec.argv.slice(0, 4), ['sandbox-runner', '--policy', 'workspace-write', '--'])
})

test('权限拒绝被归类为 sandbox-denied，并保留实际路径与重试提示', async () => {
  const fs = fakeFs()
  fs.dirs.add('C:\\work')
  const child = fakeSubprocess({ exitCode: 1, stderr: 'write failed: access denied while writing D:\\outside.pdf' })
  const sandbox: SandboxProviderLike = {
    async confine(argv) {
      return { argv: ['sandbox-runner', '--', ...argv], denialSignatures: ['access denied'] }
    },
  }
  const writer = createOutcomeFileWriter(baseEnv({
    fs: fs.fs,
    subprocess: child.service,
    sandbox,
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: 'C:\\work' }) },
  }))
  await assert.rejects(
    writer({
      session: {},
      cwd: 'C:\\work',
      path: 'D:\\outside.pdf',
      format: 'pdf',
      text: null,
      bytes: new Uint8Array([1]),
    }),
    (error: unknown) => {
      assert.ok(error instanceof OutcomeFileFailure)
      assert.equal(error.code, 'sandbox-denied')
      assert.equal(error.retryable, true)
      assert.match(error.message, /D:\\outside\.pdf/)
      assert.match(error.nextStep ?? '', /不要绕过权限/)
      return true
    },
  )
})

test('受限模式缺少 sandbox 服务时失败关闭，不静默放行', async () => {
  const fs = fakeFs()
  fs.dirs.add('C:\\work')
  const writer = createOutcomeFileWriter(baseEnv({
    fs: fs.fs,
    subprocess: fakeSubprocess().service,
    sandboxPolicy: { resolve: () => ({ mode: 'read-only', workspaceRoot: 'C:\\work' }) },
  }))
  await assert.rejects(
    writer({
      session: {},
      cwd: 'C:\\work',
      path: 'dailyscreen/outcomes/report.pdf',
      format: 'pdf',
      text: null,
      bytes: new Uint8Array([1]),
    }),
    (error: unknown) => {
      assert.ok(error instanceof OutcomeFileFailure)
      assert.equal(error.code, 'sandbox-unavailable')
      return true
    },
  )
})

test('宿主缺少 sandboxPolicy 时失败关闭：不能在未知权限下静默写入', async () => {
  const fs = fakeFs()
  fs.dirs.add('C:\\work')
  const writer = createOutcomeFileWriter(baseEnv({ fs: fs.fs, subprocess: fakeSubprocess().service, sandboxPolicy: undefined }))
  await assert.rejects(
    writer({ cwd: 'C:\\work', path: 'dailyscreen/outcomes/note.md', format: 'markdown', text: '# x', bytes: null }),
    (error: unknown) => {
      assert.ok(error instanceof OutcomeFileFailure)
      assert.equal(error.code, 'sandbox-unavailable')
      assert.match(error.message, /sandboxPolicy/)
      return true
    },
  )
  assert.equal(fs.writes.length, 0, '失败关闭时不能写任何文件')
})

test('宿主缺少 ctx.fs 时给出可诊断失败，而不是悄悄写入', async () => {
  const writer = createOutcomeFileWriter(baseEnv())
  await assert.rejects(
    writer({ cwd: 'C:\\work', path: 'x.md', format: 'markdown', text: '# x', bytes: null }),
    (error: unknown) => {
      assert.ok(error instanceof OutcomeFileFailure)
      assert.equal(error.code, 'file-write-failed')
      assert.match(error.message, /fs/)
      return true
    },
  )
})

test('readOutcomeFile 读回字节；缺失文件给出 file-read-failed', async () => {
  const fs = fakeFs()
  fs.files.set('C:\\work\\note.md', Buffer.from('内容', 'utf8'))
  const found = await readOutcomeFile({ fs: fs.fs }, { path: 'C:\\work\\note.md' })
  assert.equal(Buffer.from(found.bytes).toString('utf8'), '内容')
  await assert.rejects(
    readOutcomeFile({ fs: fs.fs }, { path: 'C:\\work\\missing.md' }),
    (error: unknown) => {
      assert.ok(error instanceof OutcomeFileFailure)
      assert.equal(error.code, 'file-read-failed')
      return true
    },
  )
})

test('随包助手的真实 Python 执行：创建目录、写入二进制并输出事实', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dailyscreen-outcome-'))
  try {
    const target = path.join(dir, 'nested', 'outcome.pdf')
    const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x00, 0xff])
    const helper = path.join(process.cwd(), 'resources', 'outcome-writer.py')
    const result = spawnSync(workerPython(), [helper, '--write', target, 'base64'], {
      input: bytes.toString('base64'),
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(readFileSync(target), bytes)
    const fact = JSON.parse(result.stdout.trim()) as { action: string; path: string; bytes: number }
    assert.equal(fact.action, 'write')
    assert.equal(fact.path, target)
    assert.equal(fact.bytes, bytes.length)

    const mkdir = spawnSync(workerPython(), [helper, '--mkdir', path.join(dir, 'another')], { encoding: 'utf8' })
    assert.equal(mkdir.status, 0, mkdir.stderr)
    assert.equal(JSON.parse(mkdir.stdout.trim()).action, 'mkdir')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

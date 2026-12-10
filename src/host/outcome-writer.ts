/**
 * 正式成果文件的宿主 I/O：把渲染好的字节写入当前会话的工作区，并读回校验。
 *
 * 两条链路都遵守「保存走当前 DSH 会话的权限」，不绕开宿主：
 * - Markdown / HTML 是 UTF-8 文本，走公共 `ctx.fs.writeText`（与宿主 `write` 工具同一
 *   文件服务与 sandbox 策略）；父目录用随包 Python 助手创建。
 * - Word / PDF 是二进制，公共 `ctx.fs` 只有文本写入；通过 `ctx.subprocess` 执行随包
 *   助手写字节，并在非 `danger-full-access` 时先经 `ctx.sandbox.confine` 用同一会话
 *   策略包住 argv。没有 sandbox 服务时不静默放行。
 *
 * 这里不 import 宿主包：服务契约只声明本插件用到的成员，避免 Profile 解析失败。
 * @module host/outcome-writer
 */

import { dirname, join } from 'node:path'

import type { OutcomeFormat } from '../contracts/outcome.ts'
import type { SubprocessHandle, SubprocessService } from './subprocess.ts'

/** 宿主 `ctx.fs` 的结构切片。 */
export interface FsTargetLike {
  readonly displayPath: string
  readonly targetKey?: unknown
}

export interface FsStatLike {
  readonly type: 'file' | 'directory' | 'other'
  readonly size?: number
  readonly version?: unknown
}

/** 宿主文件系统服务（只声明成果写入/读取用到的成员）。 */
export interface FileSystemLike {
  resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTargetLike>
  processPath(target: FsTargetLike): string
  stat(target: FsTargetLike, signal?: AbortSignal): Promise<FsStatLike | undefined>
  writeText(
    target: FsTargetLike,
    content: string,
    expected?: unknown,
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<{ operation: 'create' | 'update'; version?: string }>
  readBytes(target: FsTargetLike, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array>
}

/** `ctx.sandboxPolicy.resolve` 的部分结果。 */
export interface SandboxExecutionPolicyLike {
  mode: 'read-only' | 'workspace-write' | 'danger-full-access'
  workspaceRoot: string
  additionalWritableRoots?: readonly string[]
  sessionId?: unknown
}

export interface SandboxPolicyServiceLike {
  resolve(request?: { session?: unknown; mode?: string }): SandboxExecutionPolicyLike
}

export interface ConfinedArgvLike {
  argv: readonly string[]
  denialSignatures?: readonly string[]
  runnerFailureRules?: readonly {
    allowedExitCodes?: readonly number[]
    fatalSignatures: readonly string[]
    informationalLines?: readonly string[]
  }[]
}

export interface SandboxProviderLike {
  confine(
    argv: readonly string[],
    policy: SandboxExecutionPolicyLike & { mode: Exclude<SandboxExecutionPolicyLike['mode'], 'danger-full-access'> },
    signal?: AbortSignal,
  ): Promise<ConfinedArgvLike>
}

/** 成果写入/读取的可定位失败；工具边界统一转成 `{ error }` 信封。 */
export class OutcomeFileFailure extends Error {
  readonly code: string
  readonly nextStep: string | undefined
  readonly retryable: boolean
  readonly path: string | undefined

  constructor(code: string, message: string, nextStep?: string, path?: string) {
    super(message)
    this.name = 'OutcomeFileFailure'
    this.code = code
    this.nextStep = nextStep
    this.retryable = code === 'file-write-failed' || code === 'file-read-failed' || code === 'sandbox-denied'
    this.path = path
  }
}

/** 一次写入需要的宿主服务；由 Adapter 按调用时从真实 ctx 读取。 */
export interface OutcomeWriterEnvironment {
  pluginRoot: string
  /** 随包 Python 助手；缺省 `<pluginRoot>/resources/outcome-writer.py`。 */
  helperPath?: string
  subprocess?: SubprocessService
  fs?: FileSystemLike
  sandbox?: SandboxProviderLike
  sandboxPolicy?: SandboxPolicyServiceLike
  /** 插件已准备的 Python 解释器；未准备时返回 null。 */
  python: () => Promise<string | null>
  log?: (line: string) => void
}

/** 写入请求：文本与二进制二选一。 */
export interface OutcomeWriteRequest {
  /** 真实宿主 Session，用来解析当前沙箱策略。 */
  session?: unknown
  cwd?: string
  /** 相对路径按 `cwd` 解析；绝对路径由宿主判定是否可写。 */
  path: string
  format: OutcomeFormat
  text: string | null
  bytes: Uint8Array | null
  /** 宿主文本写入的版本条件。 */
  intent?: { kind: 'createIfAbsent' } | { kind: 'replaceIfVersion'; version: string }
  signal?: AbortSignal
}

export interface OutcomeWriteResult {
  displayPath: string
  absolutePath: string
  operation: 'create' | 'update'
  bytes: number
  version?: string
}

export interface OutcomeReadRequest {
  cwd?: string
  path: string
  signal?: AbortSignal
  maxBytes?: number
}

export interface OutcomeReadResult {
  displayPath: string
  absolutePath: string
  bytes: Uint8Array
}

const HELPER_TIMEOUT_GRACE_MS = 5_000
const MAX_HELPER_STDERR = 8_000

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function codeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code !== '') return code
  }
  return 'internal'
}

function ensureService<T>(value: T | undefined, name: string, path?: string): T {
  if (value === undefined) {
    throw new OutcomeFileFailure(
      'file-write-failed',
      `宿主没有提供 ${name} 服务，无法按当前会话的权限保存成果`,
      '在支持文件能力的 DSH 会话中重试；或在插件管理中确认宿主版本与文件服务已启用',
      path,
    )
  }
  return value
}

function resolvePolicy(env: OutcomeWriterEnvironment, session: unknown, path: string): SandboxExecutionPolicyLike {
  if (env.sandboxPolicy === undefined) {
    throw new OutcomeFileFailure(
      'sandbox-unavailable',
      '宿主没有提供 sandboxPolicy 服务，无法确认当前会话的文件权限；不会在未知权限下静默写入成果',
      '请确认宿主已装载 sandbox-policy 后重试；Word/PDF 与文本成果都需要同一份会话权限',
      path,
    )
  }
  try {
    return env.sandboxPolicy.resolve(session === undefined ? {} : { session })
  } catch (error) {
    throw new OutcomeFileFailure(
      'file-write-failed',
      `无法解析当前会话的文件权限：${codeOf(error)} ${messageOf(error)}`,
      '请确认会话有有效工作目录后重试；权限问题修好后可按原路径重试',
      path,
    )
  }
}

/** 收集子进程输出，只保留尾部，避免异常输出撑爆内存。 */
function collectTail(handle: SubprocessHandle, maxLines = 40): { text: () => string; dispose: () => void } {
  const lines: string[] = []
  const collect = (chunk: string): void => {
    for (const line of chunk.split(/\r?\n/)) {
      const trimmed = line.trimEnd()
      if (trimmed === '') continue
      lines.push(trimmed)
      if (lines.length > maxLines) lines.shift()
    }
  }
  const onStdout = (chunk: Buffer | string): void => collect(String(chunk))
  const onStderr = (chunk: Buffer | string): void => collect(String(chunk))
  const onStreamError = (error: Error): void => collect(`读取助手输出失败：${error.message}`)
  handle.stdout?.setEncoding?.('utf8')
  handle.stderr?.setEncoding?.('utf8')
  handle.stdout?.on('data', onStdout)
  handle.stderr?.on('data', onStderr)
  // 管道也可能以异步 error 事件失败；不接住会变成宿主进程的未捕获异常。
  // 收尾只摘掉 data 监听，error 监听保留到句柄自然释放，避免迟到的 EPIPE 无人接。
  handle.stdout?.on('error', onStreamError)
  handle.stderr?.on('error', onStreamError)
  return {
    text: () => lines.join('\n').slice(-MAX_HELPER_STDERR),
    dispose: () => {
      handle.stdout?.off('data', onStdout)
      handle.stderr?.off('data', onStderr)
    },
  }
}

function classifyFailure(
  env: OutcomeWriterEnvironment,
  detail: string,
  path: string,
  confined: ConfinedArgvLike | null,
  exitCode: number | null,
): never {
  const lower = detail.toLowerCase()
  const denied = confined?.denialSignatures?.some((signature) => lower.includes(signature.toLowerCase())) === true
  if (denied) {
    env.log?.(`成果写入被文件权限拒绝：${path}`)
    throw new OutcomeFileFailure(
      'sandbox-denied',
      `当前会话的文件权限拒绝写入 ${path}：${detail}`,
      '不要绕过权限：把成果保存到当前工作区可写的位置，或请用户调整会话权限后按原内容重试',
      path,
    )
  }
  const runnerFailure = confined?.runnerFailureRules?.some((rule) => (
    (rule.allowedExitCodes === undefined || (exitCode !== null && rule.allowedExitCodes.includes(exitCode)))
    && rule.fatalSignatures.some((signature) => lower.includes(signature.toLowerCase()))
  )) === true
  if (runnerFailure) {
    throw new OutcomeFileFailure(
      'file-write-failed',
      `沙箱运行器未能执行成果写入（${detail}）；命令没有真正运行`,
      '这是宿主沙箱问题，不是内容错误；稍后重试或请用户检查会话权限设置',
      path,
    )
  }
  throw new OutcomeFileFailure(
    'file-write-failed',
    `保存成果失败（${path}）：${detail}`,
    '确认路径在工作区内、目录可写后按原内容重试；已提交的部分不会被回滚',
    path,
  )
}

/** 用随包 Python 助手在宿主执行/权限链路里完成目录创建或二进制写入。 */
async function runHelper(
  env: OutcomeWriterEnvironment,
  args: string[],
  stdin: string | null,
  request: OutcomeWriteRequest,
  policy: SandboxExecutionPolicyLike,
): Promise<void> {
  const subprocess = ensureService(env.subprocess, 'subprocess', request.path)
  const python = await env.python()
  if (python === null || python === '') {
    throw new OutcomeFileFailure(
      'not-ready',
      'DailyScreen 的 Python 解释器尚未准备，无法创建成果目录或保存 Word/PDF 成果',
      '打开 DailyScreen 工作台完成「运行准备」后，按原内容重试',
      request.path,
    )
  }
  const helper = env.helperPath ?? join(env.pluginRoot, 'resources', 'outcome-writer.py')
  let argv: readonly string[] = [python, helper, ...args]
  let confined: ConfinedArgvLike | null = null
  if (policy.mode !== 'danger-full-access') {
    if (env.sandbox === undefined) {
      throw new OutcomeFileFailure(
        'sandbox-unavailable',
        '当前会话是受限文件权限，但宿主没有提供 sandbox 服务；不能静默放行二进制写入',
        '请把成果保存为 Markdown 或 HTML，或在启用沙箱的会话中重试',
        request.path,
      )
    }
    try {
      confined = await env.sandbox.confine(
        argv,
        policy as SandboxExecutionPolicyLike & { mode: 'read-only' | 'workspace-write' },
        request.signal,
      )
      argv = confined.argv
    } catch (error) {
      throw new OutcomeFileFailure(
        'sandbox-unavailable',
        `无法按当前会话权限准备成果写入：${codeOf(error)} ${messageOf(error)}`,
        '这是宿主沙箱问题；稍后重试，或请用户在插件诊断中查看会话权限',
        request.path,
      )
    }
  }
  let handle: SubprocessHandle
  try {
    handle = subprocess.spawn({
      argv,
      cwd: request.cwd ?? policy.workspaceRoot,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: HELPER_TIMEOUT_GRACE_MS,
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
      },
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    })
  } catch (error) {
    throw new OutcomeFileFailure(
      'file-write-failed',
      `无法启动成果写入进程：${messageOf(error)}`,
      '稍后重试；如果持续失败，请检查宿主 subprocess 服务与 Python 解释器',
      request.path,
    )
  }
  const tail = collectTail(handle)
  let stdinError: Error | null = null
  const onStdinError = (error: Error): void => {
    stdinError = error
  }
  // `stdin.end()` 只覆盖同步异常；助手提前退出时管道会异步发 error，必须接住。
  handle.stdin?.on('error', onStdinError)
  try {
    if (stdin !== null) handle.stdin?.end(stdin)
    else handle.stdin?.end()
  } catch {
    // 同步写入失败会在退出码/stderr 上体现，不另造错误。
  }
  let doneFailure: unknown
  const outcome = await handle.done.catch((error: unknown) => {
    doneFailure = error
    return { exitCode: null, signal: null }
  })
  // 不摘 stdin 的 error 监听：进程退出后迟到的 EPIPE 仍可能异步到达，监听器
  // 保留到句柄自然释放，避免重新变成宿主未捕获异常。
  const details = [tail.text()]
  if (stdinError !== null) details.push(`stdin 写入失败：${(stdinError as Error).message}`)
  if (doneFailure !== undefined) details.push(`读取助手退出状态失败：${messageOf(doneFailure)}`)
  const detail = details.filter((item) => item !== '').join('；') || `退出码 ${outcome.exitCode ?? 'null'}`
  tail.dispose()
  if (outcome.exitCode !== 0 || stdinError !== null || doneFailure !== undefined) {
    classifyFailure(env, detail, request.path, confined, outcome.exitCode)
  }
}

/** 父目录不存在时用助手创建；已存在则直接返回。 */
async function ensureParentDirectory(
  env: OutcomeWriterEnvironment,
  fs: FileSystemLike,
  request: OutcomeWriteRequest,
  policy: SandboxExecutionPolicyLike,
): Promise<void> {
  const parent = dirname(request.path)
  if (parent === '' || parent === '.' || parent === request.path) return
  let target: FsTargetLike
  try {
    target = await fs.resolve(parent, {
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    })
  } catch (error) {
    throw new OutcomeFileFailure(
      'file-write-failed',
      `无法解析成果保存目录 ${parent}：${codeOf(error)} ${messageOf(error)}`,
      '确认路径在当前工作区或已授权目录内后重试',
      request.path,
    )
  }
  const info = await fs.stat(target, request.signal).catch(() => undefined)
  if (info !== undefined && info.type === 'directory') return
  if (info !== undefined && info.type !== 'directory') {
    throw new OutcomeFileFailure(
      'file-write-failed',
      `成果保存路径的上级 ${parent} 不是目录`,
      '换一个工作区内的保存路径后重试',
      request.path,
    )
  }
  await runHelper(env, ['--mkdir', fs.processPath(target)], null, request, policy)
}

/** 构造一个按请求写入成果的函数；Adapter 每次调用时读取当前宿主服务。 */
export function createOutcomeFileWriter(
  env: OutcomeWriterEnvironment,
): (request: OutcomeWriteRequest) => Promise<OutcomeWriteResult> {
  return async (request: OutcomeWriteRequest): Promise<OutcomeWriteResult> => {
    if (request.path.trim() === '') {
      throw new OutcomeFileFailure('invalid-input', '成果保存路径不能为空', '提供工作区内的文件路径后重试')
    }
    if (request.text !== null && request.bytes !== null) {
      throw new OutcomeFileFailure('invalid-input', '一次成果写入只能提供文本或字节之一')
    }
    const fs = ensureService(env.fs, 'fs', request.path)
    const policy = resolvePolicy(env, request.session, request.path)
    let target: FsTargetLike
    try {
      target = await fs.resolve(request.path, {
        ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      })
    } catch (error) {
      throw new OutcomeFileFailure(
        'file-write-failed',
        `无法解析成果保存路径 ${request.path}：${codeOf(error)} ${messageOf(error)}`,
        '确认路径在当前工作区或已授权目录内后重试',
        request.path,
      )
    }
    const before = await fs.stat(target, request.signal).catch(() => undefined)
    if (before !== undefined && before.type === 'directory') {
      throw new OutcomeFileFailure('file-write-failed', `${target.displayPath} 是目录，不能写成成果文件`, '换一个文件路径后重试', target.displayPath)
    }
    const displayPath = target.displayPath
    let version: string | undefined
    if (request.text !== null) {
      if (request.intent?.kind !== 'replaceIfVersion') await ensureParentDirectory(env, fs, request, policy)
      try {
        const written = await fs.writeText(target, request.text, request.intent, request.signal, policy)
        version = written.version
      } catch (error) {
        throw new OutcomeFileFailure(
          'file-write-failed',
          `写入成果 ${displayPath} 失败：${codeOf(error)} ${messageOf(error)}`,
          '确认路径在工作区内、目录可写后按原内容重试',
          displayPath,
        )
      }
    } else {
      const bytes = request.bytes ?? new Uint8Array(0)
      const payload = Buffer.from(bytes).toString('base64')
      await runHelper(env, ['--write', fs.processPath(target), 'base64'], payload, request, policy)
    }
    const after = await fs.stat(target, request.signal).catch(() => undefined)
    if (after === undefined || after.type !== 'file') {
      throw new OutcomeFileFailure(
        'file-write-failed',
        `写入后读不到成果文件 ${displayPath}；不能确认保存成功`,
        '按原内容重试；若持续失败，请检查工作区路径是否被其他程序占用',
        displayPath,
      )
    }
    const size = request.text !== null ? Buffer.byteLength(request.text, 'utf8') : (request.bytes?.length ?? 0)
    return {
      displayPath,
      absolutePath: fs.processPath(target),
      operation: before === undefined ? 'create' : 'update',
      bytes: after.size ?? size,
      ...(version === undefined ? {} : { version }),
    }
  }
}

/** 按路径读回成果字节（校验用）；缺失、非文件、超限都给出可定位失败。 */
export async function readOutcomeFile(
  env: Pick<OutcomeWriterEnvironment, 'fs'>,
  request: OutcomeReadRequest,
): Promise<OutcomeReadResult> {
  const fs = ensureService(env.fs, 'fs', request.path)
  let target: FsTargetLike
  try {
    target = await fs.resolve(request.path, {
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    })
  } catch (error) {
    throw new OutcomeFileFailure(
      'file-read-failed',
      `无法解析成果路径 ${request.path}：${codeOf(error)} ${messageOf(error)}`,
      '确认路径存在且在当前工作区内后重试',
      request.path,
    )
  }
  const info = await fs.stat(target, request.signal).catch(() => undefined)
  if (info === undefined) {
    throw new OutcomeFileFailure('file-read-failed', `读不到成果文件 ${target.displayPath}`, '确认文件已保存后按实际路径重试', target.displayPath)
  }
  if (info.type !== 'file') {
    throw new OutcomeFileFailure('file-read-failed', `${target.displayPath} 不是普通文件`, '提供成果文件的完整路径后重试', target.displayPath)
  }
  try {
    const bytes = await fs.readBytes(target, request.signal, request.maxBytes ?? 8 * 1024 * 1024)
    return {
      displayPath: target.displayPath,
      absolutePath: fs.processPath(target),
      bytes,
    }
  } catch (error) {
    throw new OutcomeFileFailure(
      'file-read-failed',
      `读取成果文件 ${target.displayPath} 失败：${codeOf(error)} ${messageOf(error)}`,
      '确认当前会话有该文件的读取权限后重试',
      target.displayPath,
    )
  }
}

/**
 * 正式成果文件的宿主 I/O：把渲染好的字节写入当前会话的工作区，并读回校验。
 *
 * 文本和二进制均由宿主文件服务按当前会话权限创建父目录并原子写入。
 * 这里不 import 宿主包：服务契约只声明本插件用到的成员，避免 Profile 解析失败。
 * @module host/outcome-writer
 */

import type { OutcomeFormat } from '../contracts/outcome.ts'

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
  writeBytes(
    target: FsTargetLike,
    data: Uint8Array,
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
  fs?: FileSystemLike
  sandboxPolicy?: SandboxPolicyServiceLike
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
  /** 宿主写入的版本条件。 */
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
    let written: { operation: 'create' | 'update'; version?: string }
    try {
      written = request.text !== null
        ? await fs.writeText(target, request.text, request.intent, request.signal, policy)
        : await fs.writeBytes(target, request.bytes ?? new Uint8Array(0), request.intent, request.signal, policy)
    } catch (error) {
      const code = codeOf(error)
      if (code === 'FS_SANDBOX_DENIED') {
        throw new OutcomeFileFailure(
          'sandbox-denied',
          `当前会话的文件权限拒绝写入 ${displayPath}：${messageOf(error)}`,
          '请改用当前工作区内可写的位置，或调整会话权限后重试',
          displayPath,
        )
      }
      throw new OutcomeFileFailure(
        'file-write-failed',
        `写入成果 ${displayPath} 失败：${code} ${messageOf(error)}`,
        '确认路径在工作区内、目录可写后按原内容重试',
        displayPath,
      )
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
      operation: written.operation,
      bytes: after.size ?? size,
      ...(written.version === undefined ? {} : { version: written.version }),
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

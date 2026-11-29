/**
 * 宿主侧的 JSONL 帧通道：把 Core 连接（stdio 测试入口或本机 TCP）的字节流
 * 变成「握手帧 / 响应帧 / 违例」三种事件。
 *
 * 只有这一个地方解析连接上的行。任何不合规的行都升级为协议违例（而不是猜着继续读），
 * 因为静默跳过会让一次调用的 `id` 永远等不到回帧。
 * @module host/frames
 */

import type { Readable, Writable } from 'node:stream'

import {
  MAX_FRAME_BYTES,
  isRecord,
  type JsonObject,
  type ReadyFrame,
  type StartupErrorFrame,
  type RequestFrame,
  type ResponseFrame,
} from '../contracts/protocol.ts'

/** 帧层错误：行太长、不是 JSON、或缺少关联字段。 */
export class FrameReadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FrameReadError'
  }
}

/** 帧通道的事件接收方。 */
export interface FrameChannelHandlers {
  /** worker 的第一帧握手。 */
  onReady(frame: ReadyFrame): void
  onStartupError?(frame: StartupErrorFrame): void
  /** 一次请求的响应。 */
  onResponse(frame: ResponseFrame): void
  /** 协议违例：调用方应当关闭这条连接（候选进程则按失败处理）。 */
  onViolation(message: string): void
  /** stdout 结束或出错。 */
  onEnd(reason: string): void
}

/** 把一帧请求写进 worker 的 stdin。 */
export function writeFrame(stream: Writable, frame: RequestFrame): void {
  stream.write(`${JSON.stringify(frame)}\n`)
}

/**
 * 解析一行 stdout。
 * @returns 握手帧或响应帧。
 * @throws FrameReadError 当该行不是合法帧时。
 */
export function parseFrameLine(line: string): ReadyFrame | StartupErrorFrame | ResponseFrame {
  if (Buffer.byteLength(line, 'utf8') > MAX_FRAME_BYTES) {
    throw new FrameReadError(`帧超过 ${MAX_FRAME_BYTES} 字节上限`)
  }
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch (error) {
    throw new FrameReadError(`不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isRecord(value)) throw new FrameReadError('帧必须是 JSON 对象')
  if (value.type === 'startup-error') {
    if (typeof value.protocol !== 'number' || !isRecord(value.error) || typeof value.error.code !== 'string' || typeof value.error.message !== 'string') {
      throw new FrameReadError('启动错误帧缺少 protocol/error')
    }
    const frame: StartupErrorFrame = {
      type: 'startup-error',
      protocol: value.protocol,
      error: { code: value.error.code, message: value.error.message },
    }
    if (typeof value.retryAfterMs === 'number' && Number.isFinite(value.retryAfterMs) && value.retryAfterMs >= 0) {
      frame.retryAfterMs = value.retryAfterMs
    }
    if (isRecord(value.details)) frame.details = value.details as JsonObject
    return frame
  }
  if (value.type === 'ready') {
    if (
      typeof value.protocol !== 'number' ||
      typeof value.pid !== 'number' ||
      typeof value.dataDir !== 'string' ||
      typeof value.instanceId !== 'string' ||
      value.instanceId === ''
    ) {
      throw new FrameReadError('握手帧缺少 protocol/instanceId/pid/dataDir')
    }
    return {
      type: 'ready',
      protocol: value.protocol,
      instanceId: value.instanceId,
      pid: value.pid,
      dataDir: value.dataDir,
      dbPath: typeof value.dbPath === 'string' ? value.dbPath : '',
      schemaVersion: typeof value.schemaVersion === 'number' ? value.schemaVersion : 0,
      python: typeof value.python === 'string' ? value.python : '',
      runVersion: typeof value.runVersion === 'string' ? value.runVersion : '',
      startedAt: typeof value.startedAt === 'string' ? value.startedAt : '',
      capabilities: Array.isArray(value.capabilities)
        ? value.capabilities.filter((item): item is string => typeof item === 'string')
        : [],
      ...(Array.isArray(value.supportedProtocols)
        ? {
            supportedProtocols: value.supportedProtocols.filter(
              (item): item is number => typeof item === 'number' && Number.isFinite(item),
            ),
          }
        : {}),
      ...(typeof value.connections === 'number' ? { connections: value.connections } : {}),
      ...(typeof value.connectionId === 'string' && value.connectionId !== ''
        ? { connectionId: value.connectionId }
        : {}),
      ...(typeof value.resumeToken === 'string' && value.resumeToken !== ''
        ? { resumeToken: value.resumeToken }
        : {}),
      ...(typeof value.resumed === 'boolean' ? { resumed: value.resumed } : {}),
    }
  }
  if (typeof value.id !== 'string' || typeof value.ok !== 'boolean') {
    throw new FrameReadError('响应帧缺少 id/ok')
  }
  if (value.ok) {
    if (!isRecord(value.result)) throw new FrameReadError(`响应 ${value.id} 的 result 不是对象`)
    return { id: value.id, ok: true, result: value.result as JsonObject }
  }
  const error = value.error
  if (!isRecord(error) || typeof error.code !== 'string' || typeof error.message !== 'string') {
    throw new FrameReadError(`响应 ${value.id} 的 error 缺少 code/message`)
  }
  return { id: value.id, ok: false, error: { code: error.code, message: error.message } }
}

/**
 * 逐行读取 stdout。构造即开始监听，`close()` 之后不再产生事件。
 */
export class FrameChannel {
  readonly #stream: Readable
  readonly #handlers: FrameChannelHandlers
  #buffer = ''
  #closed = false

  constructor(stream: Readable, handlers: FrameChannelHandlers) {
    this.#stream = stream
    this.#handlers = handlers
    // setEncoding 用 StringDecoder 解码，跨 chunk 的多字节字符不会被切断。
    stream.setEncoding('utf8')
    stream.on('data', this.#onData)
    stream.on('end', this.#onEnd)
    stream.on('close', this.#onClose)
    stream.on('error', this.#onError)
  }

  /** 停止监听；幂等。 */
  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#stream.off('data', this.#onData)
    this.#stream.off('end', this.#onEnd)
    this.#stream.off('close', this.#onClose)
    this.#stream.off('error', this.#onError)
    this.#buffer = ''
  }

  readonly #onData = (chunk: string): void => {
    if (this.#closed) return
    this.#buffer += chunk
    let index = this.#buffer.indexOf('\n')
    while (index >= 0) {
      const line = this.#buffer.slice(0, index).trim()
      this.#buffer = this.#buffer.slice(index + 1)
      if (line !== '') this.#dispatch(line)
      if (this.#closed) return
      index = this.#buffer.indexOf('\n')
    }
    if (this.#buffer.length > MAX_FRAME_BYTES) {
      this.#fail(`stdout 上出现超过 ${MAX_FRAME_BYTES} 字节且没有换行的数据`)
    }
  }

  #dispatch(line: string): void {
    let frame: ReadyFrame | StartupErrorFrame | ResponseFrame
    try {
      frame = parseFrameLine(line)
    } catch (error) {
      this.#fail(error instanceof Error ? error.message : String(error))
      return
    }
    if ('type' in frame && frame.type === 'startup-error') {
      if (this.#handlers.onStartupError !== undefined) this.#handlers.onStartupError(frame)
      else this.#fail(`worker 启动失败：${frame.error.message}`)
      return
    }
    if ('type' in frame) {
      this.#handlers.onReady(frame)
      return
    }
    this.#handlers.onResponse(frame)
  }

  #fail(message: string): void {
    this.close()
    this.#handlers.onViolation(message)
  }

  readonly #onEnd = (): void => {
    if (this.#closed) return
    this.close()
    this.#handlers.onEnd('end')
  }

  readonly #onClose = (): void => {
    if (this.#closed) return
    this.close()
    this.#handlers.onEnd('close')
  }

  readonly #onError = (error: Error): void => {
    if (this.#closed) return
    this.close()
    this.#handlers.onEnd(`error: ${error.message}`)
  }
}

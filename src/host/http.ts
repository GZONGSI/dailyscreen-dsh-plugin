/**
 * 同源路由的最小 HTTP 工具：有上限地读 JSON、写 JSON、写错误。
 * @module host/http
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

import type { ErrorResponse } from '../contracts/api.ts'

/** 带 HTTP 状态的请求错误；路由层转成 `{ ok: false, error }`。 */
export class HttpError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = code
  }
}

/**
 * 读取 JSON 请求体；超过上限直接拒绝，绝不让一次面板点击吃光内存。
 * @param req - 原始请求。
 * @param maxBytes - 上限，默认 64 KiB。
 * @returns 解析后的 JSON 值；空体返回 `undefined`。
 */
export async function readJsonBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<unknown> {
  const body = await readRawBody(req, maxBytes)
  if (body.length === 0) return undefined
  try {
    return JSON.parse(body.toString('utf8'))
  } catch (error) {
    throw new HttpError(400, 'invalid-json', `请求体不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
}

/** 写一个 JSON 响应；总是禁止缓存，避免面板读到旧状态。 */
export function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  })
  res.end(payload)
}

/**
 * 写原始字节响应（页面助手 ZIP 下载与源码注入）；与 `writeJson` 一样禁止缓存，
 * `content-type` 等头部由调用方给定。
 */
export function writeBinary(
  res: ServerResponse,
  status: number,
  body: Buffer,
  headers: Record<string, string>,
): void {
  res.writeHead(status, {
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'content-length': String(body.length),
    ...headers,
  })
  res.end(body)
}

/** 写一个 `ErrorResponse`。 */
export function writeError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  extra?: Pick<ErrorResponse['error'], 'checks' | 'nextStep'>,
): void {
  const body: ErrorResponse = { ok: false, error: { code, message, ...(extra ?? {}) } }
  writeJson(res, status, body)
}

/**
 * 读取原始字节请求体（上传暂存用）；超过上限直接拒绝。
 * @param req - 原始请求。
 * @param maxBytes - 上限，默认 20 MiB（与单来源上限一致）。
 */
export async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer)
    total += buffer.length
    if (total > maxBytes) throw new HttpError(413, 'body-too-large', `请求体超过 ${maxBytes} 字节上限`)
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

/**
 * Host ↔ Python Core 的最小内部协议（JSONL，协议版本 1）。
 *
 * 设计约束（见 docs/architecture.md）：
 * - stdout 只承载协议帧，日志一律写 stderr；
 * - `id` 关联一次传输（请求 → 响应），`requestId` 关联持久业务身份（回执）；
 * - 启动握手返回协议版本与能力，宿主据此判断 worker 是否可用；
 * - 每帧有大小上限，超限视为协议违例而不是继续读下去。
 *
 * 本文件是 TypeScript 侧的唯一真源；Python 侧 python/src/dailyscreen_plugin/
 * protocol.py 必须与它逐字段保持一致（由 python/tests 与 tests/protocol 双向核对）。
 * @module contracts/protocol
 */

/** 协议版本；握手不一致时宿主拒绝该 worker。 */
export const PROTOCOL_VERSION = 1

/** 单帧上限（1 MiB）：超过即协议违例，避免无界内存占用。 */
export const MAX_FRAME_BYTES = 1024 * 1024

/** JSON 可序列化对象。 */
export type JsonObject = { [key: string]: JsonValue }

/** JSON 可序列化值。 */
export type JsonValue = string | number | boolean | null | JsonObject | JsonValue[]

/** worker 启动后发出的第一帧。 */
export interface ReadyFrame {
  type: 'ready'
  protocol: number
  pid: number
  dataDir: string
  dbPath: string
  schemaVersion: number
  python: string
  capabilities: string[]
}

/** 启动失败尚无请求 id，使用独立的握手错误帧。 */
export interface StartupErrorFrame {
  type: 'startup-error'
  protocol: number
  error: FrameError
}

/** 一次调用的发起者；由 Host Adapter 填写，worker 只记录不校验权限。 */
export interface Actor {
  id: string
  label?: string
}

/** 业务命令；ticket 01 只登记冒烟命令，后续模块按同一形状扩展。 */
export interface Command {
  name: string
  input?: JsonObject
}

/** 只读查询请求。 */
export interface ReadRequestFrame {
  id: string
  method: 'read'
  kind: string
  input?: JsonObject
}

/** 一次带持久业务身份的执行请求。 */
export interface ExecuteRequestFrame {
  id: string
  method: 'execute'
  requestId: string
  actor: Actor
  command: Command
}

/** 按 requestId 读回既存回执。 */
export interface ReceiptRequestFrame {
  id: string
  method: 'receipt'
  requestId: string
}

/** 请求 worker 有序退出（停用插件时先发它，再等待/受管终止）。 */
export interface ShutdownRequestFrame {
  id: string
  method: 'shutdown'
}

/** 宿主发给 worker 的任一帧。 */
export type RequestFrame =
  | ReadRequestFrame
  | ExecuteRequestFrame
  | ReceiptRequestFrame
  | ShutdownRequestFrame

/** worker 的错误形状。 */
export interface FrameError {
  code: string
  message: string
}

/** 成功响应。 */
export interface OkResponseFrame {
  id: string
  ok: true
  result: JsonObject
}

/** 失败响应。 */
export interface ErrResponseFrame {
  id: string
  ok: false
  error: FrameError
}

/** worker 发给宿主的任一帧。 */
export type ResponseFrame = OkResponseFrame | ErrResponseFrame

/** 业务回执：一次已提交命令的持久事实。 */
export interface Receipt {
  requestId: string
  commandName: string
  actorId: string
  status: string
  createdAt: string
}

/** `execute` 的成功结果。 */
export interface ExecuteResult {
  requestId: string
  status: 'committed' | 'replayed'
  receipt: Receipt
  result: JsonObject
}

/** 判断未知值是否为普通对象。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

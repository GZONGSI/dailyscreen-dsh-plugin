/**
 * 一条到本机 Core 的 TCP JSONL 连接：握手、请求关联、心跳与断开通知。
 *
 * 传输 id 只属于当前连接；连接断开后不自动重发业务请求——重连与恢复由
 * `CoreClient` 统一处理，业务结果按原 `requestId` 查询才是可靠的。
 * @module host/core-connection
 */

import { randomUUID } from 'node:crypto'
import { connect, type Socket } from 'node:net'

import {
  CORE_ERRORS,
  OPTIONAL_CAPABILITIES,
  PROTOCOL_VERSION,
  REQUIRED_CAPABILITIES,
  SUPPORTED_PROTOCOLS,
  type JsonObject,
  type ReadyFrame,
} from '../contracts/protocol.ts'
import { FrameChannel, writeFrame } from './frames.ts'
import { sameDir, type CoreEndpoint } from './core-files.ts'

/** 连接层错误；`code` 与 Core 的握手错误码或本端错误码一致。 */
export class CoreConnectionError extends Error {
  readonly code: string
  readonly retryAfterMs?: number
  /** Core 给出的结构化补充：可用协议、能力缺口、运行版本等。 */
  readonly details?: JsonObject

  constructor(code: string, message: string, retryAfterMs?: number, details?: JsonObject) {
    super(message)
    this.name = 'CoreConnectionError'
    this.code = code
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs
    if (details !== undefined) this.details = details
  }
}

/** 连接时由本端声明的信息；只用于 Core 诊断、跨端隔离与连接恢复。 */
export interface CoreClientIdentity {
  kind: 'web' | 'desktop' | 'test'
  pid: number
  version: string
  /** 宿主的稳定 Profile 身份。 */
  hostKey?: string
  profileKey?: string
  label?: string
  /** Core 上一次握手发回的可恢复连接身份。 */
  resume?: {
    connectionId?: string
    token?: string
  }
}

/** 连接配置。 */
export interface CoreConnectionOptions {
  endpoint: CoreEndpoint
  /** 本端认为的数据目录（用于再核对一次实际路径）。 */
  dataDir: string
  client: CoreClientIdentity
  /** 期望连接的实例；不一致即视为记录过期。 */
  expectedInstanceId?: string
  connectTimeoutMs?: number
  requestTimeoutMs?: number
  heartbeatIntervalMs?: number
  heartbeatTimeoutMs?: number
  /** 连接意外断开（非本端 close）时通知；用于启动重连。 */
  onClosed?: (reason: string) => void
  onHeartbeat?: (connection: CoreConnection) => void
}

interface Pending {
  resolve: (frame: JsonObject) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

/** 一条已握手的 Core 连接。 */
export class CoreConnection {
  readonly ready: ReadyFrame
  readonly address: { host: string; port: number }
  /** Core 声明的全部能力；`ready.capabilities` 的只读副本。 */
  readonly capabilities: string[]
  /** 本端可选能力中 Core 没有声明的部分；对应入口应关闭而不是假装可用。 */
  readonly disabledCapabilities: string[]
  #socket: Socket
  #channel: FrameChannel
  #pending = new Map<string, Pending>()
  #heartbeat: NodeJS.Timeout | null = null
  #closed = false
  #intentional = false
  #onClosed: ((reason: string) => void) | undefined
  readonly #requestTimeoutMs: number
  readonly #heartbeatIntervalMs: number
  readonly #heartbeatTimeoutMs: number

  private constructor(
    socket: Socket,
    ready: ReadyFrame,
    address: { host: string; port: number },
    options: CoreConnectionOptions,
  ) {
    this.#socket = socket
    this.ready = ready
    this.address = address
    this.capabilities = [...ready.capabilities]
    this.disabledCapabilities = OPTIONAL_CAPABILITIES.filter((name) => !ready.capabilities.includes(name))
    this.#onClosed = options.onClosed
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 30_000
    this.#heartbeatIntervalMs = options.heartbeatIntervalMs ?? 5_000
    this.#heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 15_000
    this.#channel = new FrameChannel(socket, {
      // 握手已经完成；再来 ready 帧说明 Core 行为异常，按连接故障收尾。
      onReady: () => this.#finish('unexpected-ready'),
      onStartupError: (frame) => this.#finish(`startup-error:${frame.error.code}`),
      onResponse: (frame) => this.#settle(frame),
      onViolation: (message) => this.#finish(`protocol-violation:${message}`),
      onEnd: (reason) => this.#finish(`closed:${reason}`),
    })
    this.#startHeartbeat(options.onHeartbeat)
  }

  /** 本端可选能力是否仍可用；缺 `version-switch` 时维护切换入口应关闭。 */
  supports(capability: string): boolean {
    return this.capabilities.includes(capability)
  }

  get instanceId(): string {
    return this.ready.instanceId
  }

  get pid(): number {
    return this.ready.pid
  }

  get closed(): boolean {
    return this.#closed
  }

  /** 本端主动关闭还是故障断开。 */
  get intentional(): boolean {
    return this.#intentional
  }

  /** 建立连接并完成 hello 握手；任何不匹配都在这里失败。 */
  static async open(options: CoreConnectionOptions): Promise<CoreConnection> {
    const { endpoint, dataDir, client } = options
    const timeoutMs = options.connectTimeoutMs ?? 3_000
    const socket = connect({ host: endpoint.host, port: endpoint.port })
    socket.setNoDelay(true)
    // 管道关闭的 error 事件必须先有人接住，否则会升级成宿主未捕获异常。
    socket.on('error', () => undefined)

    // 句柄放在对象里：TS 不会把回调内的赋值当作外层变量的类型收窄依据。
    const holder: { channel: FrameChannel | null } = { channel: null }
    // TCP 已连上但迟迟没有 ready，说明端口后面有一个不回应握手的进程（假死），
    // 与「根本没有监听」必须区分：维护入口只允许终止前者。
    let connected = false
    try {
      const ready = await new Promise<ReadyFrame>((resolve, reject) => {
        let settled = false
        const settle = (error?: Error, frame?: ReadyFrame): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (error === undefined && frame !== undefined) resolve(frame)
          else reject(error ?? new Error('握手失败'))
        }
        const timer = setTimeout(() => {
          settle(
            connected
              ? new CoreConnectionError(
                  'handshake-timeout',
                  `Core 已接受本机连接，但没有在 ${timeoutMs}ms 内完成握手`,
                )
              : new CoreConnectionError('connect-timeout', `Core 没有在 ${timeoutMs}ms 内建立连接`),
          )
        }, timeoutMs)
        timer.unref?.()
        socket.once('error', (error: Error) => {
          const code = (error as NodeJS.ErrnoException).code
          settle(
            new CoreConnectionError(
              code === 'ECONNREFUSED' ? 'connection-refused' : 'connect-failed',
              `无法连接 Core：${error.message}`,
            ),
          )
        })
        socket.once('connect', () => {
          connected = true
          holder.channel = new FrameChannel(socket, {
            onReady: (frame) => settle(undefined, frame),
            onStartupError: (frame) =>
              settle(new CoreConnectionError(frame.error.code, frame.error.message, frame.retryAfterMs, frame.details)),
            onResponse: () => undefined,
            onViolation: (message) =>
              settle(new CoreConnectionError('protocol-violation', `Core 输出不合规：${message}`)),
            onEnd: (reason) =>
              settle(new CoreConnectionError('connection-closed', `连接在握手前断开（${reason}）`)),
          })
          writeFrame(socket, {
            id: randomUUID(),
            method: 'hello',
            protocol: PROTOCOL_VERSION,
            protocols: [...SUPPORTED_PROTOCOLS],
            requiredCapabilities: [...REQUIRED_CAPABILITIES],
            adapterCapabilities: [...OPTIONAL_CAPABILITIES],
            token: endpoint.token,
            dataDir,
            ...(options.expectedInstanceId === undefined ? {} : { instanceId: options.expectedInstanceId }),
            client: {
              kind: client.kind,
              pid: client.pid,
              version: client.version,
              ...(client.hostKey === undefined ? {} : { hostKey: client.hostKey }),
              ...(client.profileKey === undefined ? {} : { profileKey: client.profileKey }),
              ...(client.label === undefined ? {} : { label: client.label }),
              ...(client.resume === undefined ? {} : { resume: client.resume }),
            },
          })
        })
      })

      const supported = ready.supportedProtocols ?? [ready.protocol]
      if (!SUPPORTED_PROTOCOLS.includes(ready.protocol as (typeof SUPPORTED_PROTOCOLS)[number])) {
        throw new CoreConnectionError(
          CORE_ERRORS.protocolMismatch,
          `Core 选定协议 ${ready.protocol}，本端只支持 ${SUPPORTED_PROTOCOLS.join('、')}（Core 支持 ${supported.join('、')}）`,
          undefined,
          { supportedProtocols: supported, clientProtocols: [...SUPPORTED_PROTOCOLS] },
        )
      }
      if (!sameDir(ready.dataDir, dataDir)) {
        throw new CoreConnectionError(CORE_ERRORS.dirMismatch, '握手里的数据目录与本次连接请求不一致')
      }
      if (options.expectedInstanceId !== undefined && ready.instanceId !== options.expectedInstanceId) {
        throw new CoreConnectionError(
          CORE_ERRORS.instanceMismatch,
          `期望连接实例 ${options.expectedInstanceId}，实际是 ${ready.instanceId}`,
        )
      }
      const missing = REQUIRED_CAPABILITIES.filter((capability) => !ready.capabilities.includes(capability))
      if (missing.length > 0) {
        throw new CoreConnectionError(
          CORE_ERRORS.capabilityMissing,
          `Core 缺少本端必需能力：${missing.join('、')}；可用能力 ${ready.capabilities.join('、') || '无'}`,
          undefined,
          {
            missing,
            capabilities: ready.capabilities,
            supportedProtocols: supported,
            runVersion: ready.runVersion,
          },
        )
      }
      holder.channel?.close()
      return new CoreConnection(socket, ready, { host: endpoint.host, port: endpoint.port }, options)
    } catch (error) {
      holder.channel?.close()
      socket.destroy()
      throw error
    }
  }

  /** 只读查询。 */
  read(kind: string, input?: JsonObject): Promise<JsonObject> {
    const payload: { method: 'read'; kind: string; input?: JsonObject } = { method: 'read', kind }
    if (input !== undefined) payload.input = input
    return this.request(payload)
  }

  /** 执行一条命令；返回 Core 的原始结果，由 CoreClient 收敛成 ExecuteResult。 */
  execute(input: { requestId: string; actor: unknown; command: { name: string; input?: JsonObject } }): Promise<JsonObject> {
    return this.request({
      method: 'execute',
      requestId: input.requestId,
      actor: input.actor,
      command: input.command,
    })
  }

  /** 按 requestId 读回回执。 */
  receipt(requestId: string): Promise<JsonObject> {
    return this.request({ method: 'receipt', requestId })
  }

  /** 显式维护动作：冻结、备份、交班、状态；走独立帧，不进业务队列。 */
  maintenance(action: string, input?: JsonObject): Promise<JsonObject> {
    const payload: { method: 'maintenance'; action: string; input?: JsonObject } = {
      method: 'maintenance',
      action,
    }
    if (input !== undefined) payload.input = input
    return this.request(payload, action === 'backup' || action === 'data-management'
      ? Math.max(this.#requestTimeoutMs, 120_000) : this.#requestTimeoutMs)
  }

  /**
   * 轻量心跳：响应由 FrameChannel 交给等待表。
   *
   * 超时只等 heartbeatTimeoutMs（默认 15s），比业务请求的等待短；长时间没有
   * pong 说明 Core 已假死，连接按 heartbeat-timeout 收尾，由 CoreClient 转入
   * 重连或可区分的无响应状态。业务查询由连接线程之外的同一分发循环执行，因此
   * 一个慢查询不会伪造心跳失败。
   */
  ping(timeoutMs = this.#heartbeatTimeoutMs): Promise<JsonObject> {
    return this.request({ method: 'ping' }, timeoutMs)
  }

  /** 一次请求 → 一帧响应；超时只影响这一问一答，连接保持。 */
  request(payload: { method: string } & Record<string, unknown>, timeoutMs = this.#requestTimeoutMs): Promise<JsonObject> {
    if (this.#closed) return Promise.reject(new CoreConnectionError('connection-lost', '与 Core 的连接已经断开'))
    const id = randomUUID()
    const frame = { ...payload, id }
    return new Promise<JsonObject>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new CoreConnectionError('request-timeout', `Core 在 ${timeoutMs}ms 内没有回应`))
      }, timeoutMs)
      timer.unref?.()
      this.#pending.set(id, { resolve, reject, timer })
      try {
        writeFrame(this.#socket, frame as never)
      } catch (error) {
        clearTimeout(timer)
        this.#pending.delete(id)
        reject(new CoreConnectionError('write-failed', `写入 Core 连接失败：${String(error)}`))
      }
    })
  }

  /** 请求 Core 有序收尾（只用于显式维护与测试）。 */
  async shutdown(): Promise<void> {
    await this.request({ method: 'shutdown' })
  }

  /** 主动关闭本端连接；不会影响另一端。 */
  close(): void {
    if (this.#closed) return
    this.#intentional = true
    this.#finish('intentional')
  }

  #startHeartbeat(onHeartbeat: CoreConnectionOptions['onHeartbeat']): void {
    if (this.disabledCapabilities.includes('heartbeat')) return
    this.#heartbeat = setInterval(() => {
      if (this.#closed) return
      // 心跳超时说明 Core 已不再回应：主动收尾连接，让 CoreClient 按
      // heartbeat-timeout 决定重连或在连续失败后进入 core-unresponsive。
      this.ping().then(() => onHeartbeat?.(this)).catch((error: unknown) => {
        if (this.#closed) return
        const code = error instanceof CoreConnectionError ? error.code : 'heartbeat-failed'
        this.#finish(code === 'request-timeout' ? 'heartbeat-timeout' : `heartbeat-failed:${code}`)
      })
    }, this.#heartbeatIntervalMs)
    this.#heartbeat.unref?.()
  }

  #settle(frame: { id: string; ok: boolean; result?: JsonObject; error?: { code: string; message: string } }): void {
    const pending = this.#pending.get(frame.id)
    if (pending === undefined) return
    this.#pending.delete(frame.id)
    clearTimeout(pending.timer)
    if (frame.ok) {
      pending.resolve(frame.result ?? {})
      return
    }
    pending.reject(
      new CoreConnectionError(frame.error?.code ?? 'unknown', frame.error?.message ?? 'Core 返回未知错误'),
    )
  }

  #finish(reason: string): void {
    if (this.#closed) return
    this.#closed = true
    if (this.#heartbeat !== null) {
      clearInterval(this.#heartbeat)
      this.#heartbeat = null
    }
    this.#channel.close()
    try {
      this.#socket.destroy()
    } catch {
      // 已经断开
    }
    this.#rejectPending(new CoreConnectionError('connection-lost', '与 Core 的连接已断开'))
    if (!this.#intentional) this.#onClosed?.(reason)
  }

  #rejectPending(error: Error): void {
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
      this.#pending.delete(id)
    }
  }
}

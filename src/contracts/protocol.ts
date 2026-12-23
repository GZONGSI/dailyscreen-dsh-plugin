/**
 * Host ↔ Python Core 的最小内部协议（JSONL，协议版本 2）。
 *
 * 设计约束（见 docs/architecture/shared-core.md）：
 * - 一个数据目录只运行一个 Core，两端宿主各自经 `127.0.0.1` 上的本机 JSONL 连接它；
 * - stdout（stdio 测试入口）与本机 TCP 连接复用同一套帧定义、大小上限和错误形状；
 * - `id` 只关联当前连接上的一问一答，`requestId` 才是持久业务身份（回执）；
 * - 每条连接先发 `hello` 核对实例、目录、协议与连接凭据，再进入 `read`/`execute`/`receipt`；
 * - `ping` 与握手独立于业务分发，长查询也不能让心跳失联；
 * - 每帧有大小上限，超限视为协议违例而不是继续读下去。
 *
 * 本文件是 TypeScript 侧的唯一真源；Python 侧 python/src/dailyscreen_plugin/
 * protocol.py 必须与它逐字段保持一致（由 python/tests/test_protocol_parity.py 核对）。
 * @module contracts/protocol
 */

/** 当前协议版本；`SUPPORTED_PROTOCOLS` 的最高项。 */
export const PROTOCOL_VERSION = 2

/**
 * 本端能说的协议版本集合。
 *
 * 握手不再要求「版本完全相等」：两端各自声明支持的集合，取交集里最高的一项。
 * 集合不相交才是 `protocol-mismatch`；旧端因此仍可与新 Core 协商到共同版本。
 */
export const SUPPORTED_PROTOCOLS = [2] as const

/** 单帧上限（1 MiB）：超过即协议违例，避免无界内存占用。 */
export const MAX_FRAME_BYTES = 1024 * 1024

/** 适配器必需能力：任缺一项就拒绝该 Core 并给出可读原因。 */
export const REQUIRED_CAPABILITIES = ['read', 'execute', 'receipt'] as const

/**
 * 可选能力：缺一项只关闭对应入口，连接和其余业务照常。
 *
 * - `heartbeat`：轻量保活；缺失时退化为按请求超时判断连接。
 * - `multi-connection`：Core 同时服务多个宿主；缺失时只提示不能双端共用。
 * - `version-switch`：运行版本目录与维护切换；缺失时关闭切换入口。
 */
export const OPTIONAL_CAPABILITIES = ['heartbeat', 'multi-connection', 'version-switch', 'native-maintenance-guard', 'runtime-credential', 'candidate-date-range', 'stock-detail-reads', 'chart-settings'] as const

/** Core 可声明的全部能力（必需 + 可选）。 */
export const CORE_CAPABILITIES = [...REQUIRED_CAPABILITIES, ...OPTIONAL_CAPABILITIES] as const

/** 握手/连接层错误码。业务错误码仍由各 Module 声明。 */
export const CORE_ERRORS = {
  /** 连接凭据与当前 Core 实例不匹配。 */
  invalidToken: 'invalid-token',
  /** 协议版本不相交。 */
  protocolMismatch: 'protocol-mismatch',
  /** 记录里的实例不再是当前监听的实例。 */
  instanceMismatch: 'instance-mismatch',
  /** 连接记录与请求方指向的数据目录不是同一实际路径。 */
  dirMismatch: 'dir-mismatch',
  /** 已进入最终关闭：宿主应等旧实例释放锁后重试。 */
  coreClosing: 'core-closing',
  /** 正在收尾：明确拒收新业务，已受理工作继续结算。 */
  coreDraining: 'core-draining',
  /** 单连接或整体分发队列已满。 */
  busy: 'busy',
  /** 同时连接数超过 Core 上限。 */
  tooManyConnections: 'too-many-connections',
  /** 首帧不是合法 hello 或超时。 */
  handshakeTimeout: 'handshake-timeout',
  /** 同一 Profile 仍有一条活跃或宽限期内的协作连接；稍后重试或带 resumeToken 接回。 */
  connectionInUse: 'connection-in-use',
  /** 候选进程没能取得数据目录的 OS 锁（正常并发争锁，不是坏版本）。 */
  dataDirBusy: 'data-dir-busy',
  /** Core 缺少本端必需能力；`details.missing` 列出缺口。 */
  capabilityMissing: 'capability-missing',
  /** 维护冻结期间的新业务写入；已受理工作仍在结算。 */
  maintenanceFrozen: 'maintenance-frozen',
  /** 维护动作与当前持久阶段不符（例如未冻结就要求备份）。 */
  maintenanceState: 'maintenance-state',
  /** 维护动作失败；阶段、备份与原因留在数据目录的维护记录里。 */
  maintenanceFailed: 'maintenance-failed',
  /** 运行中的 Core 不支持维护切换（缺 `version-switch`），只能停用旧包后迁移。 */
  maintenanceUnsupported: 'maintenance-unsupported',
  /** 在线宿主与目标运行版本的协议或必需能力不相交。 */
  maintenanceIncompatible: 'maintenance-incompatible',
  /** 维护动作与正在进行的其它动作或收尾冲突。 */
  maintenanceBusy: 'maintenance-busy',
  /** 两端的目录级共享配置尚未确认采用值。 */
  configUnconfirmed: 'config-unconfirmed',
  /** 运行版本目录缺失、不完整或自检未通过，暂不能用它启动。 */
  runVersionUnavailable: 'run-version-unavailable',
  /** 记录里的解释器已不存在；不能静默换用另一份解释器。 */
  interpreterMissing: 'interpreter-missing',
  /** 启动参数与数据目录已确认的共享配置不一致。 */
  configMismatch: 'config-mismatch',
} as const

/** JSON 可序列化对象。 */
export type JsonObject = { [key: string]: JsonValue }

/** JSON 可序列化值。 */
export type JsonValue = string | number | boolean | null | JsonObject | JsonValue[]

/** Core 启动后对一条已完成握手的连接发出的第一帧。 */
export interface ReadyFrame {
  type: 'ready'
  protocol: number
  /** Core 实例 ID：区分「同一实例重连」与「新实例」。 */
  instanceId: string
  pid: number
  dataDir: string
  dbPath: string
  schemaVersion: number
  python: string
  /** 数据目录选定的运行版本（来自数据目录的运行记录，不是宿主包版本）。 */
  runVersion: string
  startedAt: string
  capabilities: string[]
  /** Core 能协商的协议版本集合；旧 Core 没有该字段时按 `[protocol]` 处理。 */
  supportedProtocols?: number[]
  /** 握手完成时该实例的活动连接数。 */
  connections?: number
  /** 本端连接的稳定身份；协作在途写入按它结算，宽限内可恢复。 */
  connectionId?: string
  /** 恢复同一连接身份的凭据；只用于本机 Core 通信。 */
  resumeToken?: string
  /** true 表示本次握手接回了断线宽限内的原连接身份。 */
  resumed?: boolean
}

/** 一个 DSH Profile 的稳定身份；由宿主按 `profileContext` 或 DSH Home 解析。 */
export interface HostIdentity {
  /** 浏览位置等按宿主保存的状态键。 */
  hostKey: string
  /** Profile 身份；协作会话归属与旧会话认领按它判定。 */
  profileKey: string
  /** 面板可读的 Profile 名称（不包含本机绝对路径）。 */
  label: string
}

/** 握手失败或启动失败：尚无请求 id，使用独立的错误帧。 */
export interface StartupErrorFrame {
  type: 'startup-error'
  protocol: number
  error: FrameError
  /** `core-closing` 等场景给出的建议重试间隔。 */
  retryAfterMs?: number
  /** 结构化补充：可用协议/能力缺口/缺失的运行版本等，便于面板给出下一步。 */
  details?: JsonObject
}

/**
 * 一次调用的发起者；由 Host Adapter 从真实调用填入，Core 只记录不校验权限。
 *
 * `kind`/`sessionId`/`inputId`/`toolCallId` 用于协作授权：Core 用它们判定这条
 * 调用是人工写入还是某个已固定输入的 Agent 写入，不接受模型自报。
 */
export interface Actor {
  id: string
  label?: string
  /** `human`（工作台人工）、`agent`（原生 Session 的 Agent）或 `system`。 */
  kind?: 'human' | 'agent' | 'system'
  /** Agent 调用时由 Host 填入的真实 Session ID。 */
  sessionId?: string
  /** 本输入固定采用的 inputId；子会话可用其登记的父 input。 */
  inputId?: string
  /** 本次工具调用 id；同一次工具重试保持不变。 */
  toolCallId?: string | null
}

/** 业务命令。 */
export interface Command {
  name: string
  input?: JsonObject
}

/** 连接首帧：核对凭据、协议、实例与数据目录。 */
export interface HelloRequestFrame {
  id: string
  method: 'hello'
  protocol: number
  /** 本端支持的协议版本集合；新宿主发送，旧 Core 只读 `protocol`。 */
  protocols?: number[]
  /** 本端必需能力；Core 必须全部满足，否则回 `capability-missing`。 */
  requiredCapabilities?: string[]
  adapterCapabilities?: string[]
  /** 数据目录连接记录里发布的凭据；只用于宿主与 Core 的本机通信。 */
  token: string
  /** 调用方认为的实际数据目录（规范路径）；Core 再核对一次。 */
  dataDir: string
  /** 期望连接的实例 ID；省略表示任意当前实例。 */
  instanceId?: string
  client?: {
    kind?: 'web' | 'desktop' | 'test'
    pid?: number
    version?: string
    /** 本端 Profile 身份；跨端浏览位置与协作归属按它区分。 */
    hostKey?: string
    profileKey?: string
    /** 面板可读的 Profile 名称。 */
    label?: string
    /** 宽限内接回原连接身份；由 Core 上一次 `ready` 发回。 */
    resume?: {
      connectionId?: string
      token?: string
    }
  }
}

/** 维护动作：冻结、备份、交班、中止、状态。由宿主在显式维护入口发起。 */
export type MaintenanceAction = 'status' | 'freeze' | 'backup' | 'handover' | 'abort' | 'data-management'

/**
 * 显式维护请求。
 *
 * 走独立帧而不是业务命令：它必须能在业务分发队列排空、调度暂停后继续执行，
 * 且不属于任何一端的业务写入身份。同一个 Core 上的维护动作串行执行。
 */
export interface MaintenanceRequestFrame {
  id: string
  method: 'maintenance'
  action: MaintenanceAction
  input?: JsonObject
}

/** 轻量心跳：由连接线程直接回应，不进入业务分发队列。 */
export interface PingRequestFrame {
  id: string
  method: 'ping'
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

/** 按 requestId 读回回执。 */
export interface ReceiptRequestFrame {
  id: string
  method: 'receipt'
  requestId: string
}

/** 请求 Core 有序收尾；只用于显式维护入口和测试（宿主停用只关自己的连接）。 */
export interface ShutdownRequestFrame {
  id: string
  method: 'shutdown'
}

/** 宿主发给 Core 的任一帧。 */
export type RequestFrame =
  | HelloRequestFrame
  | PingRequestFrame
  | ReadRequestFrame
  | ExecuteRequestFrame
  | ReceiptRequestFrame
  | ShutdownRequestFrame
  | MaintenanceRequestFrame

/** Core 的错误形状。 */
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

/** Core 发给宿主的任一帧。 */
export type ResponseFrame = OkResponseFrame | ErrResponseFrame

/** 业务回执：一次已提交命令的持久事实。 */
export interface Receipt {
  requestId: string
  commandName: string
  actorId: string
  status: string
  createdAt: string
}

/**
 * `execute` 的结果。
 *
 * `conflict` 表示人工领域写入撞上同对象在途 Agent 写入：原请求**没有提交、没有回执**，
 * 只登记了待裁决冲突；工作台据此打开裁决，而不用普通失败误导用户。
 *
 * `accepted` 表示异步命令已经受理、但业务事实尚未结算：`receipt` 为空，不能用它
 * 冒充已提交事实；调用方按同一 `requestId` 读回执或按 `runId` 查看运行状态。
 */
export interface ExecuteResult {
  requestId: string
  status: 'committed' | 'replayed' | 'conflict' | 'accepted'
  /** 冲突响应没有回执；`accepted` 也还没有回执。 */
  receipt: Receipt | null
  result: JsonObject
  /** 冲突形状见 `contracts/collaboration.ts` 的 CollaborationConflict。 */
  conflict?: JsonObject
}

/** 判断未知值是否为普通对象。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

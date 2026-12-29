"""Host ↔ Core 的 JSONL 协议常量（版本 2）。

TypeScript 侧真源在 src/contracts/protocol.ts；本文件必须与它逐字段一致，
tests/test_protocol_parity.py 会核对关键常量与帧形状。

版本 2 的变化：一个数据目录一个 Core 通过本机 TCP 同时服务 Web 与 Electron；
每条连接先发 `hello`（凭据、协议、实例、实际目录），再进入 `read`/`execute`/`receipt`；
`ping` 由连接线程直接回应，不进入业务分发队列。stdio 入口保留为测试与离线入口。
"""

from __future__ import annotations

PROTOCOL_VERSION = 2
#: 本端能协商的协议版本；握手取双方集合交集的最高项，不相交才拒连。
SUPPORTED_PROTOCOLS = (2,)
MAX_FRAME_BYTES = 1024 * 1024

READY_TYPE = "ready"
STARTUP_ERROR_TYPE = "startup-error"
#: 适配器必需能力：任缺一项，Core 以 `capability-missing` 拒绝握手并给出缺口。
REQUIRED_CAPABILITIES = ("read", "execute", "receipt")
#: 可选能力：缺一项只关闭对应入口，连接和其余业务照常。
OPTIONAL_CAPABILITIES = ("heartbeat", "multi-connection", "version-switch", "native-maintenance-guard", "runtime-credential", "candidate-date-range", "stock-detail-reads", "chart-settings")
CAPABILITIES = REQUIRED_CAPABILITIES + OPTIONAL_CAPABILITIES
HELLO_METHOD = "hello"
PING_METHOD = "ping"
SHUTDOWN_METHOD = "shutdown"
#: 显式维护帧：冻结、备份、交班、状态；独立于业务分发队列。
MAINTENANCE_METHOD = "maintenance"

#: 数据目录里的记录与诊断文件；与 src/contracts/protocol.ts 的同名常量一致。
ENDPOINT_FILE = "core-endpoint.json"
STARTUP_FILE = "core-startup.json"
LOG_FILE = "core.log"
#: 运行版本、目录级共享配置与维护阶段的持久记录。
RUNTIME_FILE = "core-runtime.json"
#: 运行版本目录与维护备份目录（都在数据目录下，随数据一起保留）。
VERSIONS_DIR = "versions"
BACKUPS_DIR = "backups"

#: 维护阶段。切换只能沿这些阶段前进，回退与恢复按持久阶段和实际 schema 决定。
MAINTENANCE_PHASES = (
    "frozen",
    "backed-up",
    "handover",
    "migrating",
    "self-checking",
    "resumed",
    "failed",
    "rolled-back",
)

READ_KINDS = (
    "import.research-batch",
    "research.receipts",
    "system.status",
    "request.status",
    "import.batches",
    "import.batch",
    "import.requests",
    "import.handoffs",
    "candidate.queue",
    "candidate.detail",
    "security.detail",
    "observation.memberships",
    "observation.groups",
    "observation.group.preview",
    "observation.view",
    "security.search",
    "note.list",
    "market.status",
    "market.series",
    "market.analysis",
    "market.statistics",
    "market.update",
    "collaboration.overview",
    "collaboration.session",
    "settings.get",
    "business.state",
    "business.history",
    "collaboration.context",
    "collaboration.conflicts",
    "monitoring.daily.results",
    "monitoring.daily.board",
    "monitoring.daily.statistics",
    "monitoring.daily.creation",
    "monitoring.daily.indicators",
    "monitoring.daily.parameters",
    "monitoring.daily.preview",
    "monitoring.daily.trial",
    "monitoring.daily.signal",
    "monitoring.daily.hub",
    "stats.business",
    "stats.performance",
    "stats.pool-review",
    "stats.import.items",
    "stats.classification.items",
    "stats.observation.items",
    "stats.security.history",
)
COMMANDS = (
    "smoke.echo",
    "import.submit",
    "import.resolve",
    "import.retry",
    "import.handoff.receive",
    "import.handoff.remove",
    "candidate.act",
    "candidate.navigate",
    "candidate.view",
    "candidate.filter",
    "candidate.start",
    "candidate.round",
    "observation.group.create",
    "observation.group.rename",
    "observation.group.delete",
    "observation.membership.save",
    "observation.observe",
    "observation.leave",
    "observation.update",
    "observation.focus",
    "observation.star.set",
    "note.create",
    "note.update",
    "note.delete",
    "market.refresh",
    "market.cancel",
    "settings.update",
    "business.manage",
    "collaboration.reference.fix",
    "collaboration.reference.bind",
    "collaboration.child.register",
    "collaboration.hold",
    "collaboration.resume",
    "collaboration.native-hold.settle",
    "collaboration.conflict.choose",
    "collaboration.conflict.commit",
    "monitoring.daily.evaluate",
    "monitoring.daily.commit",
    "monitoring.daily.publish",
    "monitoring.daily.apply",
    "monitoring.daily.control",
)

#: 数据目录里的单 worker 锁文件；内容为 `{pid, hostPid, startedAt}`。
WORKER_LOCK = "worker.lock"

# 错误码：路由层按这些码决定 HTTP 状态与下一步提示。
ERR_INVALID_INPUT = "invalid-input"
ERR_INVALID_REQUEST_ID = "invalid-request-id"
ERR_INVALID_COMMAND = "invalid-command"
ERR_UNKNOWN_COMMAND = "unknown-command"
ERR_UNKNOWN_READ_KIND = "unknown-read-kind"
ERR_UNKNOWN_METHOD = "unknown-method"
ERR_RECEIPT_NOT_FOUND = "receipt-not-found"
ERR_NOT_FOUND = "not-found"
ERR_STAGING_MISSING = "staging-missing"
ERR_REQUEST_CONFLICT = "request-conflict"
ERR_STATE_CONFLICT = "state-conflict"
ERR_RESPONSE_TOO_LARGE = "response-too-large"
ERR_PROTOCOL = "protocol"
ERR_INTERNAL = "internal"

# 握手与连接层错误码：值与 src/contracts/protocol.ts 的 CORE_ERRORS 逐个一致。
ERR_INVALID_TOKEN = "invalid-token"
ERR_PROTOCOL_MISMATCH = "protocol-mismatch"
ERR_INSTANCE_MISMATCH = "instance-mismatch"
ERR_DIR_MISMATCH = "dir-mismatch"
ERR_CORE_CLOSING = "core-closing"
ERR_CORE_DRAINING = "core-draining"
ERR_BUSY = "busy"
ERR_TOO_MANY_CONNECTIONS = "too-many-connections"
ERR_HANDSHAKE_TIMEOUT = "handshake-timeout"
ERR_DATA_DIR_BUSY = "data-dir-busy"
ERR_STARTUP_CRASHED = "startup-crashed"
#: 同一 Profile 仍有一条活跃或宽限期内的协作连接；宿主应稍后重试或带凭据接回。
ERR_CONNECTION_IN_USE = "connection-in-use"
#: Core 缺少适配器必需能力；details.missing 列出缺口。
ERR_CAPABILITY_MISSING = "capability-missing"
#: 维护冻结期间的新业务写入；已受理工作仍在结算。
ERR_MAINTENANCE_FROZEN = "maintenance-frozen"
#: 维护动作与当前持久阶段不符（例如未冻结就要求备份）。
ERR_MAINTENANCE_STATE = "maintenance-state"
#: 维护动作失败；阶段、备份与原因留在数据目录的维护记录里。
ERR_MAINTENANCE_FAILED = "maintenance-failed"
#: 运行中的 Core 不支持维护切换（缺 version-switch），只能停用旧包后迁移。
ERR_MAINTENANCE_UNSUPPORTED = "maintenance-unsupported"
#: 在线宿主与目标运行版本的协议或必需能力不相交。
ERR_MAINTENANCE_INCOMPATIBLE = "maintenance-incompatible"
#: 关闭期间收到维护请求，或维护动作与业务互斥。
ERR_MAINTENANCE_BUSY = "maintenance-busy"
#: 两端的目录级共享配置尚未确认采用值。
ERR_CONFIG_UNCONFIRMED = "config-unconfirmed"
#: 数据目录记录与本次启动的运行版本不一致；不能悄悄换版本打开同一份数据。
ERR_RUN_VERSION_UNAVAILABLE = "run-version-unavailable"
#: 记录里的解释器已不存在；不能静默换用另一份解释器。
ERR_INTERPRETER_MISSING = "interpreter-missing"
#: 本次启动参数与数据目录已确认的共享配置不一致。
ERR_CONFIG_MISMATCH = "config-mismatch"

#: 握手/连接与维护层错误码的完整集合，顺序与 TS `CORE_ERRORS` 一致。
#: python/tests/test_protocol_parity.py 会逐个核对，避免一端新增原因码后另一端沉默。
CORE_ERRORS = (
    ERR_INVALID_TOKEN,
    ERR_PROTOCOL_MISMATCH,
    ERR_INSTANCE_MISMATCH,
    ERR_DIR_MISMATCH,
    ERR_CORE_CLOSING,
    ERR_CORE_DRAINING,
    ERR_BUSY,
    ERR_TOO_MANY_CONNECTIONS,
    ERR_HANDSHAKE_TIMEOUT,
    ERR_CONNECTION_IN_USE,
    ERR_DATA_DIR_BUSY,
    ERR_CAPABILITY_MISSING,
    ERR_MAINTENANCE_FROZEN,
    ERR_MAINTENANCE_STATE,
    ERR_MAINTENANCE_FAILED,
    ERR_MAINTENANCE_UNSUPPORTED,
    ERR_MAINTENANCE_INCOMPATIBLE,
    ERR_MAINTENANCE_BUSY,
    ERR_CONFIG_UNCONFIRMED,
    ERR_RUN_VERSION_UNAVAILABLE,
    ERR_INTERPRETER_MISSING,
    ERR_CONFIG_MISMATCH,
)

# 协作错误码：值与 src/contracts/collaboration.ts 的 COLLABORATION_ERRORS 逐个一致。
# Host 原样透出这些码，工具与工作台显示同一条可定位的原因。
ERR_SESSION_NOT_LINKED = "session-not-linked"
ERR_INPUT_MISSING = "input-missing"
ERR_INPUT_NOT_READY = "input-not-ready"
ERR_OUT_OF_SCOPE = "out-of-scope"
ERR_SESSION_HELD = "session-held"
ERR_CONFLICT_PENDING = "write-conflict-pending"
ERR_CONFLICT_NOT_FOUND = "conflict-not-found"
ERR_CONFLICT_STATE = "conflict-state"
ERR_AGENT_STILL_WRITING = "agent-still-writing"
ERR_DELIVERY_NOT_FOUND = "delivery-not-found"
ERR_TOKEN_MISMATCH = "token-mismatch"
#: 会话归另一个 Profile 所有；本端不能替它执行原生操作。
ERR_SESSION_NOT_OWNED = "session-not-owned"
#: 旧会话已被另一个 Profile 认领；本端按自己的会话身份独立继续。
ERR_CLAIM_CONFLICT = "claim-conflict"
#: 旧会话归属存在歧义；暂停原生写操作，等待用户确认。
ERR_SESSION_AMBIGUOUS = "session-ambiguous"
#: 页面对象引用不可读/不属于本条消息；Host 的 GET 路由据此返回 404。
ERR_CONTEXT_UNAVAILABLE = "context-unavailable"


# ---------------------------------------------------------------------------
# 本机连接生命周期默认值（秒）。测试用环境变量覆盖，生产沿用这几个值。
# ---------------------------------------------------------------------------

#: 最后一条连接断开后的空闲等待：期间重连仍回到同一实例。
DEFAULT_IDLE_SECONDS = 60.0
#: 进入最终关闭后等已受理请求结算的上限。
DEFAULT_SETTLE_SECONDS = 30.0
#: 单条连接上业务请求的排队上限；超过即返回 busy，另一端不受影响。
DEFAULT_CONNECTION_QUEUE = 32
#: 所有连接共享的业务分发队列上限。
DEFAULT_TOTAL_QUEUE = 128
#: 同时允许的宿主连接数。
DEFAULT_MAX_CONNECTIONS = 16
#: 第一条帧（hello）的等待上限。
DEFAULT_HANDSHAKE_SECONDS = 10.0
#: 已握手连接上两次收帧之间的最大间隔（宿主每几秒发一次 ping）。
DEFAULT_CONNECTION_IDLE_SECONDS = 45.0
#: 连接断开后仍可用原连接身份接回的宽限；超期后只结算该连接已受理的写入。
DEFAULT_CONNECTION_GRACE_SECONDS = 15.0
#: 维护发起端失联后自动中止冻结的宽限。冻结期间接受维护连接但不登记身份；
#: 发起端断开后无需等普通连接宽限，尽快恢复另一端可写。
DEFAULT_OWNER_GRACE_SECONDS = 5.0
#: 维护发起端在线但长期不推进状态时，视为卡死并允许看护线程自动中止。
DEFAULT_OWNER_LEASE_SECONDS = 120.0

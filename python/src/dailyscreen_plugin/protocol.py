"""Host ↔ Core 的 JSONL 协议常量（版本 2）。

TypeScript 侧真源在 src/contracts/protocol.ts；本文件必须与它逐字段一致，
tests/test_protocol_parity.py 会核对关键常量与帧形状。

版本 2 的变化：一个数据目录一个 Core 通过本机 TCP 同时服务 Web 与 Electron；
每条连接先发 `hello`（凭据、协议、实例、实际目录），再进入 `read`/`execute`/`receipt`；
`ping` 由连接线程直接回应，不进入业务分发队列。stdio 入口保留为测试与离线入口。
"""

from __future__ import annotations

PROTOCOL_VERSION = 2
MAX_FRAME_BYTES = 1024 * 1024

READY_TYPE = "ready"
STARTUP_ERROR_TYPE = "startup-error"
CAPABILITIES = ("read", "execute", "receipt", "heartbeat", "multi-connection")
HELLO_METHOD = "hello"
PING_METHOD = "ping"
SHUTDOWN_METHOD = "shutdown"

#: 数据目录里的记录与诊断文件；与 src/contracts/protocol.ts 的同名常量一致。
ENDPOINT_FILE = "core-endpoint.json"
STARTUP_FILE = "core-startup.json"
LOG_FILE = "core.log"

READ_KINDS = (
    "system.status",
    "request.status",
    "import.batches",
    "import.batch",
    "import.requests",
    "import.draft",
    "candidate.queue",
    "candidate.detail",
    "candidate.cleanup-pool",
    "observation.groups",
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
    "collaboration.input",
    "collaboration.context",
    "collaboration.conflicts",
    "monitoring.status",
    "monitoring.hits",
    "monitoring.hit",
    "monitoring.rules",
    "monitoring.reviews",
    "monitoring.review",
    "monitoring.signal",
    "monitoring.dates",
    "stats.business",
    "stats.import.items",
    "stats.classification.items",
    "stats.observation.items",
)
COMMANDS = (
    "smoke.echo",
    "import.submit",
    "import.resolve",
    "import.retry",
    "import.draft.write",
    "import.draft.handoff",
    "import.draft.apply",
    "candidate.act",
    "candidate.navigate",
    "candidate.view",
    "candidate.filter",
    "candidate.cleanup",
    "candidate.restart",
    "observation.group.create",
    "observation.group.rename",
    "observation.group.delete",
    "observation.membership.save",
    "observation.observe",
    "observation.skip",
    "observation.leave",
    "observation.update",
    "observation.focus",
    "observation.star.set",
    "note.create",
    "note.update",
    "note.delete",
    "market.refresh",
    "market.cancel",
    "collaboration.deliver",
    "collaboration.input.bind",
    "collaboration.reference.fix",
    "collaboration.reference.bind",
    "collaboration.child.register",
    "collaboration.write.begin",
    "collaboration.write.settle",
    "collaboration.hold",
    "collaboration.resume",
    "collaboration.native-hold.settle",
    "collaboration.session.claim",
    "collaboration.conflict.choose",
    "collaboration.conflict.commit",
    "monitoring.run",
    "monitoring.rule.update",
    "monitoring.review.save",
    "monitoring.hit.view",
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

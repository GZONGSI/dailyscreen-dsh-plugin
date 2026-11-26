"""Host ↔ Core 的 JSONL 协议常量（版本 1）。

TypeScript 侧真源在 src/contracts/protocol.ts；本文件必须与它逐字段一致，
tests/test_protocol_parity.py 会核对关键常量与帧形状。
"""

from __future__ import annotations

PROTOCOL_VERSION = 1
MAX_FRAME_BYTES = 1024 * 1024

READY_TYPE = "ready"
CAPABILITIES = ("read", "execute", "receipt")
READ_KINDS = (
    "system.status",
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
    "research.snapshots",
    "research.snapshot",
    "research.snapshot.data",
    "research.artifacts",
    "research.artifact",
    "research.selection",
    "research.compare",
    "research.knowledge.list",
    "research.knowledge",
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
    "research.capture",
    "research.artifact.adopt",
    "research.followup",
    "research.knowledge.create",
    "research.knowledge.revise",
    "research.knowledge.disable",
    "research.knowledge.adopt",
    "collaboration.deliver",
    "collaboration.input.bind",
    "collaboration.reference.fix",
    "collaboration.reference.bind",
    "collaboration.child.register",
    "collaboration.write.begin",
    "collaboration.write.settle",
    "collaboration.hold",
    "collaboration.resume",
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
#: 页面对象引用不可读/不属于本条消息；Host 的 GET 路由据此返回 404。
ERR_CONTEXT_UNAVAILABLE = "context-unavailable"

# Research 错误码：值与 src/contracts/research.ts 的 RESEARCH_ERRORS 逐个一致。
ERR_SNAPSHOT_NOT_FOUND = "snapshot-not-found"
ERR_SNAPSHOT_FILE_MISSING = "snapshot-file-missing"
ERR_SNAPSHOT_CORRUPT = "snapshot-corrupt"
ERR_SNAPSHOT_NOT_FIXED = "snapshot-not-fixed"
ERR_ARTIFACT_NOT_FOUND = "artifact-not-found"
ERR_ARTIFACT_FILE_MISSING = "artifact-file-missing"
ERR_ARTIFACT_CORRUPT = "artifact-corrupt"
ERR_SELECTION_INVALID = "selection-invalid"
ERR_FILE_WRITE_FAILED = "file-write-failed"

# 共享知识/方法（工单 07）：与 src/contracts/research.ts 的 Knowledge 错误码一致。
ERR_KNOWLEDGE_NOT_FOUND = "knowledge-not-found"
ERR_KNOWLEDGE_NOT_ADOPTED = "knowledge-not-adopted"

#: Research 的全部可解释错误码；与 src/contracts/research.ts 的 RESEARCH_ERRORS 一致。
RESEARCH_ERROR_CODES = (
    ERR_SNAPSHOT_NOT_FOUND,
    ERR_SNAPSHOT_FILE_MISSING,
    ERR_SNAPSHOT_CORRUPT,
    ERR_SNAPSHOT_NOT_FIXED,
    ERR_ARTIFACT_NOT_FOUND,
    ERR_ARTIFACT_FILE_MISSING,
    ERR_ARTIFACT_CORRUPT,
    ERR_SELECTION_INVALID,
    ERR_FILE_WRITE_FAILED,
    ERR_KNOWLEDGE_NOT_FOUND,
    ERR_KNOWLEDGE_NOT_ADOPTED,
)

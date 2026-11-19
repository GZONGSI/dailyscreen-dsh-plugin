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
    "observation.groups",
    "observation.view",
    "security.search",
    "note.list",
    "market.status",
    "market.series",
    "market.statistics",
    "market.update",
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
    "note.create",
    "note.update",
    "note.delete",
    "market.refresh",
    "market.cancel",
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

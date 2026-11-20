/**
 * 协作事实的可比较读数：工作台轮询用它决定是否回读业务视图。
 *
 * 只看冲突/在途数量不够：Agent 写入在两次轮询之间提交后，write 行会从 `writes` 里消失、
 * 冲突也可能已经收尾，但业务事实已经变了。`factsRevision`（回执数量 + 最新回执行）
 * 能把这类提交也纳入比较。
 * @module client/collaboration-facts
 */

import type { CollaborationOverview } from '../contracts/collaboration.ts'

/**
 * 一次 overview 读数是否与上次不同。纯函数，不读 React、不发起请求。
 * @param overview - `/collaboration/overview` 的投影。
 * @returns 可比较的签名字符串。
 */
export function collaborationFactsSignature(overview: CollaborationOverview): string {
  const sessions = overview.sessions
    .map((session) => [
      session.sessionId,
      session.inputCount,
      session.deliveryCount,
      session.hold.state,
      session.inflightWrites,
      session.pendingConflicts,
    ].join(':'))
    .sort()
  return JSON.stringify({
    // 缺失时 Host 已回空串；这里不再猜，保持签名稳定。
    factsRevision: overview.factsRevision,
    conflicts: overview.conflicts.length,
    writes: overview.writes.length,
    sessions,
  })
}

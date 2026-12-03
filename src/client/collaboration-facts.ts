/**
 * 协作与行情事实的可比较读数，以及候选筛选到交付依据的纯投影：工作台轮询用它决定
 * 是否回读业务视图，工作区入口用它固定「交付时已应用的条件」。
 *
 * 只看冲突/在途数量不够：Agent 写入在两次轮询之间提交后，write 行会从 `writes` 里消失、
 * 冲突也可能已经收尾，但业务事实已经变了。`factsRevision`（回执数量 + 最新回执行）
 * 能把这类提交也纳入比较。
 * @module client/collaboration-facts
 */

import type { CandidateQueueResponse, MarketStatusView } from '../contracts/api.ts'
import type { CollaborationOverview, ScopeFilters } from '../contracts/collaboration.ts'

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

/** 把候选队列已应用的条件映射成交付依据；契约没有的字段不臆造。 */
export function deliveryFilters(queue: CandidateQueueResponse): ScopeFilters {
  const scopes = queue.filters.scopes
  return {
    importDate: queue.filters.importDate,
    ...(queue.filters.importDateEnd ? { importDateEnd: queue.filters.importDateEnd } : {}),
    selectionKinds: [...queue.filters.selectionKinds],
    scope: scopes.length === 1 ? scopes[0] ?? null : null,
    observation: queue.filters.observation,
    result: queue.result ?? null,
    search: queue.search === '' ? null : queue.search,
    sort: `${queue.sort.column}:${queue.sort.direction}`,
    groupId: null,
  }
}

/**
 * 行情状态的可比较签名：只看轮次身份、轮次状态与待补数，不含同一轮内持续变化的
 * `done`，避免每次 15s 轮询都触发候选/观察回读。数据中心自己轮询时，一轮结束会把
 * 状态或待补数变化带到下一次签名里。
 * @param status - `/market/status` 的投影。
 * @returns 可比较的签名字符串。
 */
export function marketFactsSignature(status: MarketStatusView): string {
  return JSON.stringify({
    runId: status.lastRun?.runId ?? null,
    status: status.lastRun?.status ?? null,
    pendingCount: status.pendingCount,
  })
}

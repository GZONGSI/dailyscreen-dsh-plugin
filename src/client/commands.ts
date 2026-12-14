/**
 * 面板里多条命令共用的执行与恢复：结果未知时保留原 requestId 读回执或重试，
 * 不换身份盲目重发。读取与业务写入仍由各自模块解释。
 *
 * 回执是提交当时的快照；回执重放（同一 requestId 再次提交）只证明业务事实已提交，
 * 其中的浏览位置可能已经被另一入口推进。调用方用 `replayed` 区分「刚提交」与
 * 「读回旧快照」，后者按最新事实回读，不拿旧行号继续导航。
 * @module client/commands
 */

import type { JsonObject } from '../contracts/protocol.ts'
import * as api from './api.ts'
import { ApiFailure } from './api.ts'

export interface PendingCommand {
  name: string
  input: JsonObject
  requestId: string
}

/** 一次命令的真实结果，以及它是否是从既有回执读回的旧快照。 */
export interface CommandOutcome {
  result: JsonObject
  /** `true` 表示结果来自已保存的回执：业务事实已提交，位置快照不一定是最新。 */
  replayed: boolean
}

/** 服务端看过并明确拒绝：修正输入或换 requestId，不可能已经写入。 */
export function rejected(cause: unknown): boolean {
  return cause instanceof ApiFailure && (cause.rejected || (cause.status === 404 && cause.code === 'not-found'))
}

/**
 * 用稳定 requestId 执行一条命令，并说明结果是否来自回执重放。
 *
 * `retry` 时先按原 requestId 读回执；读不到才用同一身份重试。Core 对同一身份
 * 重放同一载荷返回 `status="replayed"`，业务事实只发生一次。
 */
export async function recoverCommandOutcome(
  name: string,
  input: JsonObject,
  requestId: string,
  retry: boolean,
): Promise<CommandOutcome> {
  if (retry) {
    const receipt = await api.fetchReceipt(requestId)
    if (receipt !== null) return { result: receipt.result, replayed: true }
  }
  const response = await api.execute(requestId, { name, input })
  return { result: response.result, replayed: response.status === 'replayed' }
}

/** 结果未知时优先按原 requestId 读回执，没有回执才用同一身份重试。 */
export async function recoverCommand(
  name: string,
  input: JsonObject,
  requestId: string,
  retry: boolean,
): Promise<JsonObject> {
  return (await recoverCommandOutcome(name, input, requestId, retry)).result
}

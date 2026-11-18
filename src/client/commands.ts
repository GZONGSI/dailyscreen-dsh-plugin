/**
 * 面板里多条命令共用的执行与恢复：结果未知时保留原 requestId 读回执或重试，
 * 不换身份盲目重发。读取与业务写入仍由各自模块解释。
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

/** 服务端看过并明确拒绝：修正输入或换 requestId，不可能已经写入。 */
export function rejected(cause: unknown): boolean {
  return cause instanceof ApiFailure && (cause.rejected || (cause.status === 404 && cause.code === 'not-found'))
}

/** 用稳定 requestId 执行一条命令。 */
export async function executeCommand(
  name: string,
  input: JsonObject,
  requestId: string,
): Promise<JsonObject> {
  return (await api.execute(requestId, { name, input })).result
}

/** 结果未知时优先按原 requestId 读回执，没有回执才用同一身份重试。 */
export async function recoverCommand(
  name: string,
  input: JsonObject,
  requestId: string,
  retry: boolean,
): Promise<JsonObject> {
  if (retry) {
    const receipt = await api.fetchReceipt(requestId)
    if (receipt !== null) return receipt.result
  }
  return executeCommand(name, input, requestId)
}

/**
 * 问财交接的两个去向：登记到导入草稿（沿用 02_2 的交接命令），或保存为 TXT。
 *
 * 这里不重新实现识别/去重/发布：草稿只接收代码，只有用户明确提交草稿时才走导入；
 * TXT 只输出同一份代码集合，使用宿主公开的文件保存能力（Web 下载 / Desktop 保存对话框）。
 * @module client/wencai-transfer
 */

import { WENCAI_SOURCE_LABEL, buildWencaiTxt, wencaiTxtName } from '../contracts/wencai.ts'
import type { HandoffResult } from '../contracts/api.ts'
import * as api from './api.ts'
import { recoverCommand } from './commands.ts'

/** 一次交接写入的结果未知时保留原身份重试。 */
export interface HandoffOperation {
  requestId: string
  codes: string[]
  source: string
  prefillIfEmpty: boolean
}

/** 草稿交接命令的回执；结构不完整时明确报错，不把半份数据当成功。 */
export function readHandoffResult(result: Awaited<ReturnType<typeof api.execute>>['result']): HandoffResult {
  const candidate = result as unknown as HandoffResult
  if (
    typeof candidate?.requestId !== 'string' ||
    typeof candidate?.handoff?.handoffId !== 'string' ||
    typeof candidate?.handoff?.codeCount !== 'number'
  ) {
    throw new api.ApiFailure(0, 'invalid-result', '交接回执的结构不完整，请用原 requestId 重试核对')
  }
  return candidate
}

/** 登记一次代码交接；失败结果未知时由界面用原 requestId 重试。 */
export async function registerHandoff(
  operation: HandoffOperation,
  retry: boolean,
): Promise<HandoffResult> {
  const result = await recoverCommand(
    'import.draft.handoff',
    { codes: operation.codes, source: operation.source, prefillIfEmpty: operation.prefillIfEmpty },
    operation.requestId,
    retry,
  )
  return readHandoffResult(result)
}

/** 宿主的公共文件保存服务（来自 `ctx.fileActions`）；只声明插件用到的部分。 */
export interface FileActionSource {
  name?: string
  mediaType?: string
  read?: (signal: AbortSignal) => Promise<Blob>
}

export interface FileActionSaveResult {
  status: 'cancelled' | 'requested' | 'saved'
  path?: string
}

export interface FileActions {
  readonly canSaveAs: boolean
  save(source: FileActionSource, mode: 'download' | 'saveAs'): Promise<FileActionSaveResult>
}

/** 一次 TXT 保存的结果说明。 */
export interface TxtSaveOutcome {
  kind: 'saved' | 'cancelled' | 'requested'
  message: string
}

/**
 * 保存同一份代码集合为 TXT。
 *
 * Desktop 走宿主原生保存对话框（`saveAs`，可取消）；Web 走浏览器下载（`download`，
 * 由浏览器管理保存位置）。公共服务尚不可用时提示用户重试。
 */
export async function saveCodesTxt(
  fileActions: FileActions | undefined,
  codes: string[],
  query: string | null,
  mode: 'download' | 'saveAs',
  now: Date = new Date(),
): Promise<TxtSaveOutcome> {
  const body = buildWencaiTxt(codes)
  const name = wencaiTxtName(query, now)
  if (fileActions === undefined || (mode === 'saveAs' && !fileActions.canSaveAs)) {
    throw new Error('宿主的文件保存服务尚不可用，请稍后重试。')
  }
  let result: FileActionSaveResult
  try {
    result = await fileActions.save(
      {
        name,
        mediaType: 'text/plain; charset=utf-8',
        read: async () => new Blob([body], { type: 'text/plain; charset=utf-8' }),
      },
      mode,
    )
  } catch (cause) {
    throw new Error(`保存 TXT 失败：${cause instanceof Error ? cause.message : String(cause)}`)
  }
  if (result.status === 'cancelled') return { kind: 'cancelled', message: '已取消保存，没有写出 TXT。' }
  if (result.status === 'saved') {
    return { kind: 'saved', message: `已保存 ${codes.length} 个代码到 ${result.path ?? name}。` }
  }
  return {
    kind: 'requested',
    message: `已交给浏览器下载 ${name}（${codes.length} 个代码）；保存位置由浏览器管理。`,
  }
}

/** 交接命令的来源标签（受 Python 侧 1..40 字符限制）。 */
export const HANDOFF_SOURCE = WENCAI_SOURCE_LABEL

/**
 * 原生 Session 工具日志的共用解析：Web/桌面 release 与 02 成果验收都读同一份事件流。
 *
 * @module lib/tool-events
 */
import { readSessionJournal, turnEnds, waitForJournal } from './collaboration-check.mjs'

/** 把 `tool/call` 与 `tool/result` 按 callId 配对；参数与结果是原始文本。 */
export function toolPairs(events) {
  const calls = new Map()
  for (const event of events) {
    if (event.type === 'tool/call') {
      const data = event.data ?? {}
      if (typeof data.callId === 'string' && typeof data.name === 'string') {
        calls.set(data.callId, { callId: data.callId, name: data.name, arguments: data.arguments ?? '', result: null })
      }
    }
  }
  for (const event of events) {
    if (event.type !== 'tool/result') continue
    const data = event.data ?? {}
    const callId = data.toolCallId ?? data.message?.toolCallId
    const text = (data.message?.content ?? []).map((block) => (typeof block?.text === 'string' ? block.text : '')).join('')
    const entry = calls.get(callId)
    if (entry !== undefined) entry.result = text
  }
  return [...calls.values()]
}

export function parseJson(text) {
  if (typeof text !== 'string') return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * 在原生输入里发送一段消息，并等到本轮真实模型 turn 结束。
 * `sendOptions` 透传给 `ui.sendText`（例如要求 composer 带 token）。
 */
export async function sendAndWait(ui, home, sessionId, text, label, { timeoutMs = 300_000, sendOptions } = {}) {
  const before = readSessionJournal(home, sessionId).filter((event) => event.type === 'turn/end').length
  await ui.sendText(text, sendOptions ?? {})
  const { hit, events } = await waitForJournal(home, sessionId, (all) => {
    const ends = turnEnds(all)
    return ends.length > before ? ends[ends.length - 1] : null
  }, timeoutMs)
  if (hit === null) throw new Error(`${label}：真实模型 turn 未在 ${timeoutMs / 1000}s 内结束`)
  return events
}

/**
 * 工作台把异常转成给用户看的一句话；不认识的异常也有确定文本。
 * @module client/error
 */

/** 任意抛出物 → 一行可读文本。 */
export function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

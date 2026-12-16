/** 候选侧栏虚拟窗口：按实际测量行高和滚动位置计算挂载窗口与占位高度。 */

export const QUEUE_ROW_GAP = 4
export const QUEUE_ROW_ESTIMATE = 47
export const QUEUE_OVERSCAN = 4

export interface QueueWindowLayout {
  heights: number[]
  starts: number[]
  total: number
  first: number
  last: number
  top: number
  bottom: number
}

export function queueWindowLayout(
  ids: readonly string[],
  measured: ReadonlyMap<string, number>,
  scrollTop: number,
  viewportHeight: number,
  pinnedId: string | null = null,
): QueueWindowLayout {
  const n = ids.length
  if (n === 0) return { heights: [], starts: [], total: 0, first: 0, last: -1, top: 0, bottom: 0 }
  const heights = ids.map((id) => Math.max(1, measured.get(id) ?? QUEUE_ROW_ESTIMATE))
  const starts: number[] = []
  let acc = 0
  for (const height of heights) {
    starts.push(acc)
    acc += height + QUEUE_ROW_GAP
  }
  const total = acc - QUEUE_ROW_GAP
  const topEdge = Math.max(0, scrollTop)
  const bottomEdge = topEdge + Math.max(0, viewportHeight)
  let firstVisible = heights.findIndex((height, index) => starts[index]! + height >= topEdge)
  if (firstVisible < 0) firstVisible = n - 1
  let lastVisible = firstVisible
  for (let i = firstVisible; i < n; i += 1) {
    if (starts[i]! > bottomEdge) break
    lastVisible = i
  }
  let first = Math.max(0, firstVisible - QUEUE_OVERSCAN)
  let last = Math.min(n - 1, lastVisible + QUEUE_OVERSCAN)
  if (pinnedId !== null) {
    const pinned = ids.indexOf(pinnedId)
    if (pinned >= 0) {
      first = Math.min(first, pinned)
      last = Math.max(last, pinned)
    }
  }
  const top = first === 0 ? 0 : starts[first]! - QUEUE_ROW_GAP
  const bottom = last >= n - 1 ? 0 : total - (starts[last]! + heights[last]!) - QUEUE_ROW_GAP
  return { heights, starts, total, first, last, top, bottom }
}

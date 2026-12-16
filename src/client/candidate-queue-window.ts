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
  /** 滚出可视区的键盘焦点行；作为独立一行保留，不能把中间整段一起拉进窗口。 */
  pinned: number | null
}

export function queueWindowLayout(
  ids: readonly string[],
  measured: ReadonlyMap<string, number>,
  scrollTop: number,
  viewportHeight: number,
  pinnedId: string | null = null,
): QueueWindowLayout {
  const n = ids.length
  if (n === 0) return { heights: [], starts: [], total: 0, first: 0, last: -1, top: 0, bottom: 0, pinned: null }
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
  const first = Math.max(0, firstVisible - QUEUE_OVERSCAN)
  const last = Math.min(n - 1, lastVisible + QUEUE_OVERSCAN)
  const focused = pinnedId === null ? -1 : ids.indexOf(pinnedId)
  const pinned = focused >= 0 && (focused < first || focused > last) ? focused : null
  const top = first === 0 ? 0 : starts[first]! - QUEUE_ROW_GAP
  const bottom = last >= n - 1 ? 0 : total - (starts[last]! + heights[last]!) - QUEUE_ROW_GAP
  return { heights, starts, total, first, last, top, bottom, pinned }
}

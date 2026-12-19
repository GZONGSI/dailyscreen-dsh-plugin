/**
 * 行情图「恢复哪个可见窗口」的判定。
 *
 * 图表会把当前可见窗口按日期记下来（切周期、切证券后要回到原处）。记下来的窗口
 * 可能比最新行情旧：例如当时最后一根是 12-08，之后 Core 又补到 12-10。这时如果
 * 原样恢复，最新几根就落在窗口右边、看不见——用户看到的是「K 线少了几根」。
 *
 * 规则：只有当时就贴着末端（窗口右端 = 当时最后一根）的窗口才跟着数据往新的一根
 * 走；用户自己翻到历史中间的窗口保持不动，刷新不会把人从 2024 年拽回今天。
 *
 * @module client/market-window
 */

/** 记下来的可见窗口：日期区间 + 保存时是否贴着当时最后一根。 */
export interface SavedWindow {
  from: string
  to: string
  /** 保存时窗口右端就是当时的最后一根（默认窗口、或用户停在最新一根）。 */
  anchoredEnd: boolean
}

/** 恢复窗口时用的最小 bar 形状（只要日期）。 */
export interface DatedBar {
  date: string
}

const DEFAULT_BARS = 120
const RIGHT_SPACE = 8
const DEFAULT_SPAN = DEFAULT_BARS + RIGHT_SPACE - 1

/** 逻辑区间包含两个端点。短历史从第 0 根起画，空位留在右侧。 */
export function defaultChartRange(count: number) {
  const from = Math.max(0, count - DEFAULT_BARS)
  return { from, to: from + DEFAULT_SPAN }
}

export function zoomChartRange(range: { from: number; to: number }, count: number, factor: number) {
  const span = Math.min(Math.max((range.to - range.from) * factor, 20), Math.max(DEFAULT_BARS, count) * 2)
  if (span >= count - 1) return { from: 0, to: span }
  const to = Math.min(count - 1, (range.from + range.to + span) / 2)
  return { from: to - span, to }
}

/**
 * 从记下来的窗口算出这次该应用哪一个。
 *
 * @param saved - 记下来的窗口；没有记录时传 `null`。
 * @param bars - 这次要画的全部 bar（按日期升序）。
 * @returns 要恢复的日期区间；`null` 表示用默认窗口（最近 120 根 + 右侧空位）。
 */
export function resolveWindow(
  saved: SavedWindow | null,
  bars: readonly DatedBar[],
): { from: string; to: string } | null {
  if (saved === null || bars.length === 0) return null
  const first = bars[0]!.date
  const last = bars[bars.length - 1]!.date
  // 记下的窗口已经出了这批数据的范围（换证券、换周期、复权变化）：用默认窗口。
  if (saved.from < first || saved.to > last) return null
  // 数据又长出新的一根，而当时窗口正贴着末端：跟到最新，别把最新几根挡在窗口外。
  if (saved.anchoredEnd && last > saved.to) return null
  return { from: saved.from, to: saved.to }
}

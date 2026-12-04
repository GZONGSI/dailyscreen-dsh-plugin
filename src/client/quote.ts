/**
 * 已保存日线收盘价与涨跌幅的显示格式（候选列表、候选卡与队列共用）。
 *
 * 这里只格式化候选读取到的事实；没有行情时保留「—」，不推断、不补零。
 * @module client/quote
 */

/** 收盘价：两位小数；缺值显示「—」。 */
export function quotePrice(close: number | null | undefined): string {
  return typeof close === 'number' && Number.isFinite(close) ? close.toFixed(2) : '—'
}

/** 涨跌幅：带符号两位小数和百分号；缺值显示「—」。 */
export function quoteChange(changePct: number | null | undefined): string {
  if (typeof changePct !== 'number' || !Number.isFinite(changePct)) return '—'
  return `${changePct > 0 ? '+' : ''}${changePct.toFixed(2)}%`
}

/** 涨跌方向：红涨绿跌与列表一致；零涨跌和缺值不染色。 */
export function quoteTone(changePct: number | null | undefined): 'rise' | 'fall' | null {
  if (typeof changePct !== 'number' || !Number.isFinite(changePct) || changePct === 0) return null
  return changePct > 0 ? 'rise' : 'fall'
}

/** 悬停说明：行情实际截至哪一天，避免把收盘价当成实时价。 */
export function quoteTitle(quoteTradeDate: string | null | undefined): string {
  return quoteTradeDate === null || quoteTradeDate === undefined || quoteTradeDate === ''
    ? '暂未取得已保存的日线行情'
    : `已保存日线收盘价，数据截至 ${quoteTradeDate}`
}

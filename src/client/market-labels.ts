/**
 * 行情来源的内部标识与界面名称。
 *
 * 图表与行情读数共用同一套名称；未登记的新来源原样显示，避免界面吞掉排查线索。
 * @module client/market-labels
 */

const SOURCE_NAMES: Record<string, string> = {
  'tdx.raw': '通达信日线',
  'sina.qfq-factor': '新浪复权因子',
  'tencent.turnover': '腾讯换手率',
  'eastmoney.turnover': '东方财富换手率',
  'szse.monthList': '深交所交易日历',
  'eastmoney.stock_tfp': '东方财富停复牌',
}

/** `tdx.raw+sina.qfq-factor` → `通达信日线 + 新浪复权因子`。 */
export function sourceLabel(source: string | null | undefined): string {
  if (source === null || source === undefined || source.trim() === '') return '未知来源'
  return source
    .split('+')
    .map((part) => part.split('|').map((item) => SOURCE_NAMES[item.trim()] ?? item.trim()).join(' / '))
    .join(' + ')
}

/** 保留业务原因，替换其中已知的供应商标识。 */
export function marketSourceMessage(message: string): string {
  for (const [source, label] of Object.entries(SOURCE_NAMES)) message = message.replaceAll(source, label)
  return message.replaceAll('股票状态', '证券状态').replaceAll('只股票', '只证券')
}

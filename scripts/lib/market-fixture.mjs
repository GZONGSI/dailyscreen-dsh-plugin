/**
 * 隔离宿主验收使用的行情固定样本（工单 02 起沿用）。
 *
 * 只生成两只证券的已提交日线/因子/换手率与 2026 年交易日历；`600000.SH` 在
 * 2026-11-10 有意留一个缺口，用来核对覆盖与“无行情不补值”。
 *
 * @module lib/market-fixture
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** 与固定样本一致的节假日集合；数据日与交易日历必须用同一份。 */
export const MARKET_HOLIDAYS = new Set([
  '2026-01-01', '2026-01-02', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19',
  '2026-02-20', '2026-02-23', '2026-04-06', '2026-05-01', '2026-05-04', '2026-05-05',
  '2026-06-19', '2026-09-25', '2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06',
  '2026-10-07', '2026-10-08', '2026-11-26',
])

export const MARKET_FIXTURE_GAP = { securityId: '600000.SH', date: '2026-11-10' }
export const MARKET_FIXTURE_END = '2026-11-13'

export function tradeDays(start, end) {
  const days = []
  const cursor = new Date(`${start}T00:00:00Z`)
  const last = new Date(`${end}T00:00:00Z`)
  while (cursor <= last) {
    const iso = cursor.toISOString().slice(0, 10)
    const weekday = cursor.getUTCDay()
    if (weekday >= 1 && weekday <= 5 && !MARKET_HOLIDAYS.has(iso)) days.push(iso)
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return days
}

function monthCalendar(year, month) {
  const days = []
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate()
  for (let day = 1; day <= last; day += 1) {
    const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    const weekday = new Date(`${iso}T00:00:00Z`).getUTCDay()
    if (weekday >= 1 && weekday <= 5 && !MARKET_HOLIDAYS.has(iso)) days.push(iso)
  }
  return days
}

/**
 * 在隔离根里生成行情固定样本，并返回宿主脚本要设置的环境变量值。
 * @param {string} devRoot 隔离运行根
 */
export function prepareMarketFixture(devRoot) {
  const target = path.join(devRoot, 'market-fixture.json')
  writeMarketFixture(target)
  return target
}

/**
 * 生成随包固定样本同形的行情夹具。
 * @param {string} target 写入路径（必须位于隔离根内）
 */
export function writeMarketFixture(target) {
  const days = tradeDays('2026-01-05', MARKET_FIXTURE_END)
  const series = {}
  for (const [position, securityId] of ['000001.SZ', '600000.SH'].entries()) {
    const bars = []
    for (const [index, day] of days.entries()) {
      if (securityId === MARKET_FIXTURE_GAP.securityId && day === MARKET_FIXTURE_GAP.date) continue
      const close = Number((10 + position + index * 0.01).toFixed(2))
      bars.push({
        date: day,
        open: Number((close - 0.05).toFixed(2)),
        high: Number((close + 0.1).toFixed(2)),
        low: Number((close - 0.1).toFixed(2)),
        close,
        volumeLots: 1000 + index,
        amountYuan: 1_000_000 + index * 1000,
      })
    }
    series[securityId] = {
      source: 'tdx.raw+sina.qfq-factor',
      bars,
      factors: [{ date: '2016-01-01', factor: 1.0 }, { date: '2026-06-01', factor: 2.0 }],
      turnover: days
        .filter((day) => day >= '2026-09-01')
        .map((day, index) => ({ date: day, pct: Number((1 + (index % 10) * 0.1).toFixed(2)) })),
    }
  }
  const calendarMonths = {}
  // 真实回放会触发 12 月交易日历刷新。缺月会使已经提交的样本失去判定依据。
  const through = process.env.DAILYSCREEN_REPLAY_HUB === '1' ? 12 : 11
  for (let month = 1; month <= through; month += 1) {
    calendarMonths[`2026-${String(month).padStart(2, '0')}`] = monthCalendar(2026, month)
  }
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(
    target,
    `${JSON.stringify({ source: 'fixture.market', series, calendarMonths, suspensions: [] }, null, 2)}\n`,
    'utf8',
  )
  return target
}

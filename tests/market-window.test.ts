/**
 * 行情图恢复窗口的判定：数据变长后，贴着末端的窗口要跟到最新一根，
 * 用户翻到历史中间的窗口不能被拽回来。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { defaultChartRange, resolveWindow, zoomChartRange } from '../src/client/market-window.ts'

test('短历史和正常行情共用 128 个横轴位置，首根靠左，长历史保留末端 8 个空位', () => {
  for (const count of [1, 2, 9, 119, 120]) {
    assert.deepEqual(defaultChartRange(count), { from: 0, to: 127 })
  }
  assert.deepEqual(defaultChartRange(300), { from: 180, to: 307 })
})

test('短历史手动缩放保持左对齐，缩小不会反而放大蜡烛', () => {
  const range = defaultChartRange(9)
  const wider = zoomChartRange(range, 9, 1.25)
  assert.equal(wider.from, 0)
  assert.ok(wider.to > range.to)
  assert.deepEqual(zoomChartRange(wider, 9, 0.8), range)
  assert.deepEqual(zoomChartRange({ from: 30, to: 130 }, 300, 0.8), { from: 40, to: 120 })
})

const bars = (...dates: string[]) => dates.map((date) => ({ date }))

const WEEK = bars('2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05')
const GROWN = bars('2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-08', '2026-12-09')

test('数据长出新的一根时，贴着末端的窗口跟到最新（否则最新几根看不见）', () => {
  const saved = { from: '2026-12-02', to: '2026-12-05', anchoredEnd: true }
  assert.equal(resolveWindow(saved, WEEK)?.to, '2026-12-05', '数据没变时原样恢复')
  assert.equal(resolveWindow(saved, GROWN), null, '数据变长时改用默认窗口，窗口跟着最新一根')
})

test('用户翻到历史中间的窗口不跟着数据走', () => {
  const saved = { from: '2026-12-01', to: '2026-12-03', anchoredEnd: false }
  assert.deepEqual(resolveWindow(saved, GROWN), { from: '2026-12-01', to: '2026-12-03' })
})

test('记下的窗口超出这批数据的范围时用默认窗口', () => {
  assert.equal(resolveWindow({ from: '2026-11-20', to: '2026-12-05', anchoredEnd: false }, WEEK), null, '起点早于第一根')
  assert.equal(resolveWindow({ from: '2026-12-02', to: '2026-12-09', anchoredEnd: false }, WEEK), null, '终点晚于最后一根')
})

test('没有记录或没有数据时用默认窗口', () => {
  assert.equal(resolveWindow(null, WEEK), null)
  assert.equal(resolveWindow({ from: '2026-12-02', to: '2026-12-05', anchoredEnd: true }, []), null)
})

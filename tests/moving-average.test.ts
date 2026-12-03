import assert from 'node:assert/strict'
import { test } from 'node:test'
import { movingAverage } from '../src/client/moving-average.ts'

test('均线使用完整的当前周期窗口，向后滑动一根', () => {
  const bars = Array.from({ length: 61 }, (_, i) => ({ date: String(i + 1), close: i + 1 }))
  assert.deepEqual(movingAverage(bars.slice(0, 9), 10), [])
  assert.deepEqual(movingAverage(bars, 10)[0], { time: '10', value: 5.5 })
  assert.deepEqual(movingAverage(bars, 20).at(-1), { time: '61', value: 51.5 })
  assert.deepEqual(movingAverage(bars, 60), [{ time: '60', value: 30.5 }, { time: '61', value: 31.5 }])
})

test('补载早期 K 线只补足缺失的窗口，已有均线与日期保持一致', () => {
  const bars = Array.from({ length: 90 }, (_, i) => ({ date: String(i + 1), close: i + 1 }))
  const visible = movingAverage(bars.slice(20), 60)
  const extended = movingAverage(bars, 60)
  assert.deepEqual(visible[0], { time: '80', value: 50.5 })
  assert.deepEqual(extended[0], { time: '60', value: 30.5 })
  assert.deepEqual(extended.slice(20), visible)
})

/**
 * 界面时间的北京时间换算：只覆盖显示层，不改变 Core 的 UTC 时间戳。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { beijingDate, beijingStamp, formatTime, readFailure } from '../src/client/time.ts'

test('UTC 时间戳按北京时间显示', () => {
  assert.equal(beijingStamp('2026-11-25T15:19:13.051Z'), '2026-11-25 23:19:13')
  assert.equal(beijingStamp('2026-11-25T00:00:00.000Z'), '2026-11-25 08:00:00')
})

test('北京时间跨日的 UTC 时刻归到次日', () => {
  assert.equal(beijingStamp('2026-11-24T16:30:00.000Z'), '2026-11-25 00:30:00')
  assert.equal(beijingStamp('2026-11-25T15:59:59.999Z'), '2026-11-25 23:59:59')
  assert.equal(beijingStamp('2026-11-25T16:00:00.000Z'), '2026-11-26 00:00:00')
})

test('已带时区的时间串换算结果不变', () => {
  assert.equal(beijingStamp('2026-11-25T23:19:13+08:00'), '2026-11-25 23:19:13')
})

test('无法解析的时间串原样返回', () => {
  assert.equal(beijingStamp('不是时间'), '不是时间')
  assert.equal(beijingStamp(''), '')
})

test('默认统计区间使用北京时间自然日', () => {
  assert.equal(beijingDate(new Date('2026-11-24T16:30:00.000Z')), '2026-11-25')
  assert.equal(beijingDate(new Date('2026-11-25T15:59:59.000Z')), '2026-11-25')
  assert.equal(beijingDate(new Date('2026-11-25T16:00:00.000Z')), '2026-11-26')
})

test('界面保留交易日，按北京时间显示到分钟，兼容已有成果时间', () => {
  assert.equal(formatTime('2026-11-25'), '2026-11-25')
  assert.equal(formatTime('2026-11-24T16:30:59.999Z'), '2026-11-25 00:30')
  assert.equal(formatTime('2026-11-25 00:30:00'), '2026-11-25 00:30')
  for (const value of [null, '', '无效', '2026-02-30']) {
    assert.equal(formatTime(value), '时间待确认')
  }
})

test('只在仍显示旧结果时附上最后读取时间，合并句末标点', () => {
  assert.equal(readFailure('连接中断。', null), '连接中断。')
  assert.equal(readFailure('连接中断。', '2026-11-24T16:30:00Z'), '连接中断。当前显示 2026-11-25 00:30 读取的结果。')
})

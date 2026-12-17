/** 候选侧栏虚拟窗口的纯计算：完整滚动范围、可视区缓冲、变高行与焦点钉住。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { QUEUE_OVERSCAN, QUEUE_ROW_ESTIMATE, queueFollowTop, queueWindowLayout } from '../src/client/candidate-queue-window.ts'

const ids = (count: number): string[] => Array.from({ length: count }, (_, index) => `${String(index).padStart(6, '0')}.SZ`)
const stride = (height = QUEUE_ROW_ESTIMATE): number => height + 4

test('切股跟随只在靠近边缘时滚动，远跳按实际行高定位并限制在首尾之间', () => {
  const rows = ids(100)
  const layout = queueWindowLayout(rows, new Map([[rows[55]!, 88]]), 0, 500)
  assert.equal(queueFollowTop(layout, 4, 0, 500), 0)
  assert.equal(queueFollowTop(layout, 55, 0, 500), layout.starts[55]! + 88 + 2 * stride() - 500)
  assert.equal(queueFollowTop(layout, 25, 3000, 500), layout.starts[25]! - 2 * stride())
  assert.equal(queueFollowTop(layout, 99, 0, 500), layout.total - 500)
  assert.equal(queueFollowTop(layout, 0, 3200, 500), 0)
  assert.equal(queueFollowTop(layout, -1, 800, 500), 800)
})

test('空队列不挂载行、不产生负占位', () => {
  assert.deepEqual(queueWindowLayout([], new Map(), 0, 576), { heights: [], starts: [], total: 0, first: 0, last: -1, top: 0, bottom: 0, pinned: null })
})

test('完整队列的总高度等于所有估算行高加间隔', () => {
  const layout = queueWindowLayout(ids(100), new Map(), 0, 576)
  assert.equal(layout.total, 100 * stride() - 4)
  assert.equal(layout.starts[0], 0)
  assert.equal(layout.starts[99], 99 * stride())
  assert.equal(layout.first, 0)
  assert.ok(layout.last >= 11 && layout.last <= 11 + QUEUE_OVERSCAN)
  assert.equal(layout.top, 0)
  assert.equal(layout.bottom, layout.total - (layout.starts[layout.last]! + layout.heights[layout.last]!) - 4)
})

test('中等滚动位置只挂载可视区与上下缓冲行，位置覆盖全队列', () => {
  const layout = queueWindowLayout(ids(100), new Map(), 2600, 576)
  assert.equal(layout.first, 47)
  assert.equal(layout.last, 66)
  assert.equal(layout.starts[layout.first], 47 * stride())
  assert.equal(layout.top, 47 * stride() - 4)
  const mountedEnd = layout.starts[layout.last]! + layout.heights[layout.last]!
  assert.equal(layout.bottom, layout.total - mountedEnd - 4)
  assert.ok(layout.starts[layout.last]! + layout.heights[layout.last]! >= 2600 + 576)
})

test('底部和超出最大值时仍挂载末行，没有负占位', () => {
  const bottom = queueWindowLayout(ids(100), new Map(), 4520, 576)
  assert.equal(bottom.first, 84)
  assert.equal(bottom.last, 99)
  assert.equal(bottom.bottom, 0)
  assert.ok(bottom.top > 0)
  const beyond = queueWindowLayout(ids(100), new Map(), 99999, 576)
  assert.equal(beyond.last, 99)
  assert.ok(beyond.bottom >= 0)
  assert.ok(beyond.first >= 0)
})

test('不足一屏的短队列不添加占位', () => {
  const layout = queueWindowLayout(ids(3), new Map(), 0, 576)
  assert.equal(layout.first, 0)
  assert.equal(layout.last, 2)
  assert.equal(layout.top, 0)
  assert.equal(layout.bottom, 0)
  assert.equal(layout.total, 3 * stride() - 4)
})

test('已测量的长行按实际高度排列，后续行和总高度同步移动', () => {
  const measured = new Map([['000003.SZ', 120], ['000050.SZ', 70]])
  const layout = queueWindowLayout(ids(100), measured, 0, 576)
  assert.equal(layout.heights[3], 120)
  assert.equal(layout.starts[4], 3 * stride() + 120 + 4)
  assert.equal(layout.total, 100 * stride() - 4 + 73 + 23)
  const aroundLong = queueWindowLayout(ids(100), measured, 250, 576)
  assert.ok(aroundLong.first <= 3 && aroundLong.last >= 3)
  assert.equal(aroundLong.heights[3], 120)
  assert.equal(aroundLong.starts[3], 3 * stride())
})

test('远端焦点行单独保留，不把中间整段拉进窗口，失焦后只留可视区窗口', () => {
  const pinned = queueWindowLayout(ids(100), new Map(), 4520, 576, '000002.SZ')
  assert.equal(pinned.first, 84)
  assert.equal(pinned.last, 99)
  assert.equal(pinned.pinned, 2)
  // 可视区+缓冲的连续窗口仍是 84..99；额外只多出焦点行 2，不是 2..99 的 98 行。
  assert.equal(pinned.last - pinned.first + 1 + (pinned.pinned === null ? 0 : 1), 17)
  const released = queueWindowLayout(ids(100), new Map(), 4520, 576, null)
  assert.equal(released.first, 84)
  assert.equal(released.last, 99)
  assert.equal(released.pinned, null)
})

test('焦点行滚到当前窗口另一侧时也只额外保留一行，并沿用完整行高', () => {
  const measured = new Map([['000099.SZ', 73]])
  const pinned = queueWindowLayout(ids(100), measured, 0, 576, '000099.SZ')
  assert.equal(pinned.first, 0)
  assert.equal(pinned.last, 15)
  assert.equal(pinned.pinned, 99)
  assert.equal(pinned.starts[99], 99 * stride())
  assert.equal(pinned.total, 100 * stride() - 4 + 26)
  // 焦点行进入可视区及其缓冲后不再重复保留。
  const within = queueWindowLayout(ids(100), measured, 0, 576, '000010.SZ')
  assert.equal(within.pinned, null)
})

test('滚动在首行或末行附近不会产生负索引', () => {
  for (const scrollTop of [0, 1, 47, 48, 51, 5049, 5096]) {
    const layout = queueWindowLayout(ids(100), new Map(), scrollTop, 576)
    assert.ok(layout.first >= 0)
    assert.ok(layout.last <= 99)
    assert.ok(layout.top >= 0)
    assert.ok(layout.bottom >= 0)
  }
})

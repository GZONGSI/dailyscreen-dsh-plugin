/**
 * 临时详情与显式业务游标的纯规则：打开意图、临时态文案与筛选提示。
 *
 * 候选队列的临时查看与「从这里继续归类」已按 Spec Q34 取消；候选列表内点击直接
 * 定位并打开详情。观察列表仍保留临时详情，点击不会发 `observation.update`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  observationPreviewInFilter,
  previewCopy,
  previewInList,
  selectObservationIntent,
} from '../src/client/preview.ts'

test('观察列表行点击：当前/临时/其他证券各自只读或回到当前', () => {
  assert.equal(selectObservationIntent('000001.SZ', null, '000001.SZ'), 'current')
  assert.equal(selectObservationIntent('000001.SZ', '000001.SZ', '000001.SZ'), 'current')
  assert.equal(selectObservationIntent('000001.SZ', null, '600519.SH'), 'preview')
  assert.equal(selectObservationIntent('000001.SZ', '600519.SH', '600519.SH'), 'none')
  assert.equal(selectObservationIntent(null, '600519.SH', '600519.SH'), 'none')
  assert.equal(selectObservationIntent(null, null, '600519.SH'), 'preview')
})

test('临时态文案说明没有改变持久位置，并给出唯一显式续做按钮', () => {
  assert.deepEqual(previewCopy('observation'), {
    note: '临时查看 · 未改变观察位置',
    continueLabel: '定位观察对象',
    backLabel: '返回观察列表',
  })
})

test('临时详情不在筛选内时给出提示依据', () => {
  assert.equal(observationPreviewInFilter(null, []), true)
  assert.equal(observationPreviewInFilter('group-1', ['group-1']), true)
  assert.equal(observationPreviewInFilter('group-1', ['group-2']), false)
  assert.equal(previewInList([{ candidateId: 'a' }, { candidateId: 'b' }], 'a'), true)
  assert.equal(previewInList([{ candidateId: 'a' }], 'b'), false)
  assert.equal(previewInList([], 'a'), false)
})

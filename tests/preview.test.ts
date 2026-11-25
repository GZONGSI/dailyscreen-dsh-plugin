/**
 * 临时详情与显式业务游标的纯规则：打开意图、临时态文案与筛选提示。
 * 这两条规则决定列表点击会不会发 `candidate.view` / `observation.update`，
 * 所以单独断言，避免以后又退回“点开详情就写游标”。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  observationPreviewInFilter,
  openCandidateIntent,
  previewCopy,
  previewInQueue,
  selectObservationIntent,
} from '../src/client/preview.ts'

test('候选列表打开详情：当前位置直接展示，其他候选进入临时详情', () => {
  assert.equal(openCandidateIntent('000001.SZ', '000001.SZ'), 'current')
  assert.equal(openCandidateIntent('000001.SZ', '600519.SH'), 'preview')
  assert.equal(openCandidateIntent(null, '600519.SH'), 'preview')
})

test('观察列表行点击：当前/临时/其他证券各自只读或回到当前', () => {
  assert.equal(selectObservationIntent('000001.SZ', null, '000001.SZ'), 'current')
  assert.equal(selectObservationIntent('000001.SZ', '000001.SZ', '000001.SZ'), 'current')
  assert.equal(selectObservationIntent('000001.SZ', null, '600519.SH'), 'preview')
  assert.equal(selectObservationIntent('000001.SZ', '600519.SH', '600519.SH'), 'none')
  assert.equal(selectObservationIntent(null, '600519.SH', '600519.SH'), 'none')
  assert.equal(selectObservationIntent(null, null, '600519.SH'), 'preview')
})

test('临时态文案说明没有改变持久位置，并给出唯一显式续做按钮', () => {
  assert.deepEqual(previewCopy('candidate'), {
    note: '临时查看 · 未改变队列位置',
    continueLabel: '从这里继续归类',
    backLabel: '返回列表',
  })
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
  assert.equal(previewInQueue([{ candidateId: 'a' }, { candidateId: 'b' }], 'a'), true)
  assert.equal(previewInQueue([{ candidateId: 'a' }], 'b'), false)
  assert.equal(previewInQueue([], 'a'), false)
})

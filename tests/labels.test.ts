import assert from 'node:assert/strict'
import { test } from 'node:test'

import { candidateActionLabel, candidateStateLabel, candidateStateTone, candidateViewedLabel, outcomeLabel, statusStyle } from '../src/client/labels.ts'
import { marketSourceMessage } from '../src/client/market-labels.ts'

test('五项归类状态使用 Spec 文案，查看标记独立呈现', () => {
  assert.equal(candidateStateLabel('pending'), '待决定')
  assert.equal(candidateStateLabel('later'), '稍后处理')
  assert.equal(candidateStateLabel('observed'), '已观察')
  assert.equal(candidateStateLabel('dismissed'), '暂不关注')
  assert.equal(candidateStateLabel('cleared'), '已清理')
  assert.equal(candidateViewedLabel(true), '已查看')
  assert.equal(candidateViewedLabel(false), '未查看')
  assert.equal(candidateViewedLabel(undefined), '未查看')
  assert.equal(candidateStateTone('pending'), 'idle')
  assert.equal(candidateStateTone('observed'), 'subject')
  assert.equal(candidateStateTone('later'), 'warn')
  // 升级前的历史记录仍能读回，但不再作为新状态使用。
  assert.equal(candidateStateLabel('skipped'), '已跳过（旧）')
})

test('未登记的状态不回显内部键，也不误报为拒绝', () => {
  assert.equal(candidateStateLabel('future'), '状态待确认')
  assert.equal(candidateActionLabel('future'), '状态待确认')
  assert.equal(outcomeLabel('future'), '状态待确认')
  assert.deepEqual(statusStyle('future' as Parameters<typeof statusStyle>[0]), { label: '状态待确认', tone: 'idle' })
  assert.equal(statusStyle('rejected').label, '已被拒绝')
})

test('行情摘要使用证券，保留交接用的股票代码', () => {
  assert.equal(marketSourceMessage('股票状态：3 只股票尚未补齐，核对股票代码'), '证券状态：3 只证券尚未补齐，核对股票代码')
})

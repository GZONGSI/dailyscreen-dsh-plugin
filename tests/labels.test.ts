import assert from 'node:assert/strict'
import { test } from 'node:test'

import { candidateActionLabel, candidateStateLabel, candidateStateTone, outcomeLabel, statusStyle } from '../src/client/labels.ts'
import { marketSourceMessage } from '../src/client/market-labels.ts'

test('候选浏览标记保持中性，归类结果使用业务名称', () => {
  assert.equal(candidateStateLabel('pending', null), '未查看')
  assert.equal(candidateStateLabel('pending', '2026-11-25'), '已查看')
  assert.equal(candidateStateTone('pending'), 'idle')
  assert.equal(candidateStateLabel('skipped', null), '已跳过')
})

test('未登记的状态不回显内部键，也不误报为拒绝', () => {
  assert.equal(candidateStateLabel('future', null), '状态待确认')
  assert.equal(candidateActionLabel('future'), '状态待确认')
  assert.equal(outcomeLabel('future'), '状态待确认')
  assert.deepEqual(statusStyle('future' as Parameters<typeof statusStyle>[0]), { label: '状态待确认', tone: 'idle' })
  assert.equal(statusStyle('rejected').label, '已被拒绝')
})

test('行情摘要使用证券，保留交接用的股票代码', () => {
  assert.equal(marketSourceMessage('股票状态：3 只股票尚未补齐，核对股票代码'), '证券状态：3 只证券尚未补齐，核对股票代码')
})

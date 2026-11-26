/**
 * 成果戳的纯函数校验：实际范围、截至日与请求区间必须自洽。
 *
 * 这些条件不依赖宿主或文件格式；保存与 validate 共用同一份 `validateOutcomeStamp`，
 * 所以在这里覆盖倒置、越界和“无数据却带截至日”的伪造输入。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  buildOutcomeStamp,
  type OutcomeObjectInput,
  type OutcomeStampInput,
  validateOutcomeStamp,
} from '../src/contracts/outcome.ts'

function object(overrides: Partial<OutcomeObjectInput> = {}): OutcomeObjectInput {
  return {
    securityId: '600000.SH',
    code: '600000',
    name: '浦发银行',
    actualStart: '2026-09-01',
    actualEnd: '2026-11-25',
    marketDataAsOf: '2026-11-25',
    targetTradeDate: '2026-11-25',
    upToDate: true,
    source: 'tdx.raw+sina.qfq-factor',
    adjustLabel: '前复权',
    coverage: { expectedDays: 58, coveredDays: 58, missingDays: 0 },
    reason: null,
    ...overrides,
  }
}

function stamp(overrides: Partial<OutcomeStampInput> = {}, objectOverrides: Partial<OutcomeObjectInput> = {}) {
  return buildOutcomeStamp({
    generatedAt: '2026-11-26T04:30:00.000Z',
    format: 'markdown',
    title: '范围核对',
    purpose: '验证戳的区间与截至日',
    requestedStart: '2026-09-01',
    requestedEnd: '2026-11-25',
    objects: [object(objectOverrides)],
    ...overrides,
  })
}

test('合法戳通过区间与截至日校验', () => {
  const result = validateOutcomeStamp(stamp(), 'markdown')
  assert.equal(result.valid, true)
  assert.deepEqual(result.missing, [])
})

test('拒绝倒置的实际范围', () => {
  const result = validateOutcomeStamp(stamp({}, {
    actualStart: '2026-11-25',
    actualEnd: '2026-09-01',
    marketDataAsOf: '2026-09-01',
  }))
  assert.equal(result.valid, false)
  assert.ok(result.missing.includes('actualRange'))
})

test('拒绝落在请求区间外的实际范围与截至日', () => {
  const outside = validateOutcomeStamp(stamp({}, {
    actualStart: '2026-08-01',
    actualEnd: '2026-11-25',
    marketDataAsOf: '2026-11-25',
  }))
  assert.ok(outside.missing.includes('actualRange'))

  const laterAsOf = validateOutcomeStamp(stamp({}, {
    actualStart: '2026-09-01',
    actualEnd: '2026-11-25',
    marketDataAsOf: '2026-11-26',
  }))
  assert.ok(laterAsOf.missing.includes('actualRange'))
  assert.ok(laterAsOf.missing.includes('marketDataAsOf'))
})

test('无实际行情时不能带截至日或反方向范围', () => {
  const withAsOf = validateOutcomeStamp(stamp({}, {
    actualStart: null,
    actualEnd: null,
    marketDataAsOf: '2026-11-25',
  }))
  assert.ok(withAsOf.missing.includes('actualRange'))
})

test('多对象整体截至日取最早的实际截至日', () => {
  const one = stamp()
  const two = stamp({}, { securityId: '000001.SZ', code: '000001', name: '平安银行' })
  const result = validateOutcomeStamp({
    ...one,
    objects: [...one.objects, ...two.objects],
    marketDataAsOf: '2026-11-20',
  })
  assert.equal(result.valid, false)
  assert.ok(result.missing.includes('marketDataAsOf'))

  const earliest = validateOutcomeStamp({
    ...one,
    objects: [...one.objects, ...two.objects],
    marketDataAsOf: '2026-11-25',
  })
  assert.equal(earliest.valid, true)
})

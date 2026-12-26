import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  blank,
  parameterUses,
  unbind,
  removeReading,
  inlineMetric,
  deriveStudy,
  readingUses,
} from '../src/client/studio-model.ts'

test('A3 观察周期四处联动，解绑保留试调值，派生不修改原件', () => {
  const source = blank('rule')
  source.params.days = { label: '观察周期', default: 20, unit: '交易日', min: 2 }
  source.readings = ['slope', 'residual', 'windowReturn', 'halfVolume'].map((id) => ({
    id,
    name: id,
    expr: [id, '$days'],
  }))
  const d = deriveStudy(source)
  d.params.days!.default = 30
  assert.notEqual(d.id, source.id)
  assert.equal(parameterUses(d, 'days').length, 4)
  d.readings[3]!.expr = ['halfVolume', unbind(d, '$days')]
  d.params.days!.default = 22
  assert.equal(source.params.days!.default, 20)
  assert.deepEqual(d.readings[3]!.expr, ['halfVolume', 30])
  assert.deepEqual(parameterUses(d, 'days'), ['slope', 'residual', 'windowReturn'])
})

test('删除读数列出间接影响，改绑保留条件，级联移除不留下失效引用', () => {
  const d = blank('rule')
  d.readings = [
    { id: 'a', name: '单日涨幅', expr: ['return', 1, 0] },
    { id: 'b', name: '两日涨幅', expr: ['return', 2, 0] },
  ]
  d.groups = [
    { id: 'g', name: '上涨', conditions: [{ id: 't', name: '涨幅够大', expr: ['gt', ['read', 'a'], 3] }] },
  ]
  d.public = [{ kind: 'state', id: 'x', name: '大涨', expr: ['test', 't'] }]
  d.display = { columns: ['a', 'b'], sort: 'a', direction: 'asc', chart: 60 }
  assert.deepEqual(readingUses(d, 'a'), ['涨幅够大', '大涨', '看板列', '默认排序'])
  const mapped = removeReading(d, 'a', 'b')
  assert.equal(mapped.groups[0]?.conditions.length, 1)
  assert.deepEqual(mapped.display.columns, ['b'])
  assert.deepEqual(mapped.groups[0]?.conditions[0]?.expr, ['gt', ['read', 'b'], 3])
  const removed = removeReading(d, 'a')
  assert.deepEqual(removed.public, [])
  assert.deepEqual(removed.groups[0]?.conditions, [])
  assert.equal(removed.display.sort, 'b')
  assert.equal(d.readings.length, 2)
})

test('A12 临时多输出指标只展开到本规则，内部引用和参数各自独立', () => {
  const rule = blank('rule')
  const metric = blank('metric')
  metric.params.n = { label: '天数', unit: '交易日', default: 5 }
  metric.readings = [
    { id: 'a', name: '近期涨幅', expr: ['return', '$n', 0] },
    { id: 'b', name: '上涨', expr: ['gt', ['read', 'a'], 0] },
  ]
  const result = inlineMetric(rule, metric)
  assert.equal(result.readings.length, 3)
  const [, a, b] = result.readings
  assert.notEqual(a?.id, 'a')
  assert.deepEqual(b?.expr, ['gt', ['read', a?.id], 0])
  assert.equal(parameterUses(result, Object.keys(result.params)[0]!).length, 1)
  assert.equal(rule.readings.length, 1)
})

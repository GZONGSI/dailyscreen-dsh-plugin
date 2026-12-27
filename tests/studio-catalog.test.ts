import assert from 'node:assert/strict'
import test from 'node:test'
import { isReturnReading, matchesSearch, metricInputs, studioIndex } from '../src/client/studio-catalog.ts'
import type { Catalog } from '../src/client/hub-model.ts'

test('三库索引按最新定义去重，保留方案固定版本与读数的实际引用版本', () => {
  const ref = ['ref', 'trendModel', 1, 'slope', {}]
  const catalog = {
    metrics: [
      { id: 'trendModel', version: 2, definition: { readings: [] } },
      { id: 'trendModel', version: 1, definition: { readings: [] } },
    ],
    rules: [
      { id: 'r', version: 1, definition: { readings: [] } },
      {
        id: 'r',
        version: 2,
        definition: {
          readings: [{ expr: ['add', ref, ref] }],
          groups: [{ conditions: [{ expr: ['gt', ref, 0] }] }],
        },
      },
      { id: 'builtin', version: 1, definition: { readings: [{ expr: ['slope', 20] }] } },
    ],
    plans: [{ id: 'p', ruleId: 'r', ruleVersion: 1 }],
  } as unknown as Catalog
  const index = studioIndex(catalog)
  assert.equal(index.metrics.get('trendModel')?.version, 2)
  assert.deepEqual(index.uses.get('trendModel'), [catalog.rules[1]])
  assert.deepEqual([...index.links.get(index.rules.get('r')!)!.direct], [catalog.metrics[1]])
  assert.equal(index.links.get(catalog.rules[2]!)!.all.size, 0)
  assert.equal(index.plans.get('r')?.[0]?.ruleVersion, 1)
})

test('组合指标按真实版本向上追溯，跟踪阶段绑定的旧规则仍在，独立派生只记来源', () => {
  const ref = ['ref', 'a', 1, 'x', { n: '$days' }]
  const catalog = {
    metrics: [
      { id: 'a', version: 1, params: { n: 5 }, definition: { readings: [] } },
      {
        id: 'b',
        version: 1,
        definition: { readings: [{ expr: ref }, { expr: ref }, { expr: ['ref', 'a', 1, 'y', { n: 2 }] }] },
      },
      { id: 'c', version: 1, definition: { origin: { id: 'a', version: 1 }, readings: [] } },
    ],
    rules: [
      { id: 'r', version: 2, definition: { readings: [] } },
      { id: 'r', version: 1, definition: { readings: [{ expr: ['ref', 'b', 1, 'out', {}] }] } },
      { id: 's', version: 1, definition: { readings: [{ expr: ['ref', 'c', 1, 'out', {}] }] } },
    ],
    plans: [
      {
        id: 'p',
        ruleId: 's',
        ruleVersion: 1,
        stages: [
          { ruleId: 'r', ruleVersion: 1 },
          { ruleId: 'r', ruleVersion: 1 },
        ],
      },
    ],
  } as unknown as Catalog
  const index = studioIndex(catalog)
  assert.deepEqual(index.uses.get('a'), [catalog.rules[1]])
  assert.deepEqual(index.plans.get('r'), catalog.plans)
  assert.deepEqual(index.components.get('a'), [catalog.metrics[1]])
  assert.deepEqual(index.derived.get('a'), [catalog.metrics[2]])
  assert.deepEqual(
    metricInputs(catalog.metrics[1]!.definition, catalog.metrics, { days: 20 }).map((x) => x.values),
    [{ n: 20 }, { n: 2 }],
  )
})

test('涨跌幅起点跟随固定版本和输出，组合值不冒用子读数的起点', () => {
  const metrics = [
    { id: 'm', version: 1, definition: { readings: [{ id: 'x', expr: ['return', 3, 0] }] } },
    { id: 'm', version: 2, definition: { readings: [{ id: 'x', expr: ['volume', 3, 0] }] } },
    { id: 'wrapper', version: 1, definition: { readings: [{ id: 'out', expr: ['ref', 'm', 1, 'x', {}] }] } },
  ] as unknown as Catalog['metrics']
  const d = metrics[2]!.definition
  assert.ok(isReturnReading(d, ['read', 'out'], metrics))
  assert.ok(isReturnReading(d, ['ref', 'wrapper', 1, 'out', {}], metrics))
  assert.ok(!isReturnReading(d, ['ref', 'm', 2, 'x', {}], metrics))
  assert.ok(!isReturnReading(d, ['div', ['read', 'out'], 2], metrics))
})

test('资源搜索支持多个字段组合，不忽略未匹配词', () => {
  assert.ok(matchesSearch('  升  roe ', ['稳步上升', 'ROE']))
  assert.ok(!matchesSearch('稳步 下降', ['稳步上升', undefined]))
})

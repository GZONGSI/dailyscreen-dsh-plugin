import assert from 'node:assert/strict'
import test from 'node:test'
import { matchesSearch, studioIndex } from '../src/client/studio-catalog.ts'
import type { Catalog } from '../src/client/hub-model.ts'

test('三库索引按最新定义去重，保留方案固定版本与读数的实际引用版本', () => {
  const ref = ['ref', 'trendModel', 1, 'slope', {}]
  const catalog = {
    metrics: [{ id: 'trendModel', version: 2 }, { id: 'trendModel', version: 1 }],
    rules: [
      { id: 'r', version: 1, definition: { readings: [] } },
      { id: 'r', version: 2, definition: {
        readings: [{ expr: ['add', ref, ref] }],
        groups: [{ conditions: [{ expr: ['gt', ref, 0] }] }],
      } },
      { id: 'builtin', version: 1, definition: { readings: [{ expr: ['slope', 20] }] } },
    ],
    plans: [{ id: 'p', ruleId: 'r', ruleVersion: 1 }],
  } as unknown as Catalog
  const index = studioIndex(catalog)
  assert.equal(index.metrics.get('trendModel')?.version, 2)
  assert.deepEqual(index.uses.get('trendModel'), [catalog.rules[1]])
  assert.deepEqual(index.links.get(index.rules.get('r')!)?.direct, [catalog.metrics[1]])
  assert.deepEqual(index.related.get('trendModel'), [catalog.rules[2]])
  assert.equal(index.plans.get('r')?.[0]?.ruleVersion, 1)
})

test('资源搜索支持多个字段组合，不忽略未匹配词', () => {
  assert.ok(matchesSearch('  升  roe ', ['稳步上升', 'ROE']))
  assert.ok(!matchesSearch('稳步 下降', ['稳步上升', undefined]))
})

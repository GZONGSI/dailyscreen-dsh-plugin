import test from 'node:test'
import assert from 'node:assert/strict'

import { ChartPages } from '../src/client/chart-pages.ts'
import { MarketWatch } from '../src/client/market-watch.ts'

test('优先批完成即刷新已缓存的候选 K 线，同轮重复轮询不影响其余图表', async () => {
  const watch = new MarketWatch()
  const reads: string[] = []
  const pages = new ChartPages(async (securityId, period, _, __, adjust) => {
    reads.push(securityId)
    return { securityId, period, adjust, bars: [{}], available: true } as Awaited<ReturnType<ChartPages['get']>>
  })
  const load = () => Promise.all(['A', 'B'].map(id => pages.get(id, 'day', 'qfq')))
  await load()
  const signals: unknown[] = []
  pages.onPublish(ids => signals.push(ids && [...ids]))
  const run = { runId: '1', priorityPublished: ['A'] }
  watch.publishPriority(pages, run)
  await load()
  watch.publishPriority(pages, run)
  await load()
  assert.deepEqual(reads, ['A', 'B', 'A'])
  assert.deepEqual(signals, [['A']])
  watch.publishPriority(pages, { runId: '2', priorityPublished: true })
  await load()
  assert.deepEqual(reads, ['A', 'B', 'A', 'A', 'B'])
})

test('行情轮询基线跨页签 effect 重建保留，只在同一 ChartPages 内报变化', () => {
  const watch = new MarketWatch()
  const first = {} as ChartPages
  const second = {} as ChartPages

  assert.equal(watch.observe(first, 'run-1:success:0'), 'initial')
  assert.equal(watch.observe(first, 'run-1:success:0'), 'unchanged')
  // 切到导入再回候选会重建轮询 effect；基线对象仍由工作台持有，不能重新当首份读数。
  assert.equal(watch.observe(first, 'run-2:success:0'), 'changed', '离页期间完成的外部刷新必须被识别')
  assert.equal(watch.observe(first, 'run-2:success:0'), 'unchanged')
  assert.equal(watch.observe(first, 'run-2:success:1'), 'changed', '待补数变化同样触发回读')

  // 手动刷新或 Core 更换会创建新的 ChartPages；新一代要从首份签名建立基线。
  assert.equal(watch.observe(second, 'run-2:success:1'), 'initial')
  assert.equal(watch.observe(second, 'run-3:success:0'), 'changed')
})

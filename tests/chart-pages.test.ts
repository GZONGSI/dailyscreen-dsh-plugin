import test from 'node:test'
import assert from 'node:assert/strict'
import { ChartPages } from '../src/client/chart-pages.ts'
import type { MarketSeriesView } from '../src/contracts/api.ts'

function sample(securityId: string, seriesVersion = 1): MarketSeriesView {
  return { securityId, seriesVersion, available: true, period: 'day', adjust: 'qfq', bars: [{}] } as MarketSeriesView
}

test('预读串行，点选接管同一请求，作废后迟到响应不回填', async () => {
  let resolve!: (value: MarketSeriesView) => void
  const first = new Promise<MarketSeriesView>(done => { resolve = done })
  const calls: string[] = []
  const pages = new ChartPages(async id => {
    calls.push(id)
    return calls.length === 1 ? first : sample(id, 2)
  })
  const read = (id: string) => pages.get(id, 'day', 'qfq')
  const warm = pages.warm(['A','B'], read)
  const click = read('A')
  assert.deepEqual(calls, ['A'])
  pages.invalidate('A')
  assert.equal((await read('A')).seriesVersion, 2)
  resolve(sample('A'))
  await Promise.all([click, warm])
  assert.equal((await read('A')).seriesVersion, 2)
  assert.deepEqual(calls, ['A','A'])
})

test('不缓存失败和空结果，按周期、复权和最近访问淘汰', async () => {
  const calls: string[] = []
  const pages = new ChartPages(async (id, period, _limit, _before, adjust) => {
    calls.push(id)
    if (calls.length === 1) throw Error('offline')
    return { ...sample(id), period, adjust, available: calls.length !== 2 }
  })
  const read = (id: string) => pages.get(id, 'day', 'qfq')
  await pages.warm(['A'], read)
  assert.equal((await read('A')).available, false)
  for (const id of 'ABCDEFGHAIB') await read(id)
  await pages.get('A','week','qfq')
  await pages.get('A','day','raw')
  assert.equal(calls.join(''), 'AAABCDEFGHIBAA')
})

test('换组时只保留最新计划，后台最多一个请求', async () => {
  const calls: string[] = []
  const pages = new ChartPages(async id => { calls.push(id); return sample(id) })
  const read = (id: string) => pages.get(id, 'day', 'qfq')
  await Promise.all([pages.warm(['A','B'],read), pages.warm(['C'],read), pages.warm(['D','E','F'],read)])
  assert.deepEqual(calls,['A','D','E'])
})

test('按发布范围淘汰同日修订，旧请求不会回填，释放订阅后停止通知', async () => {
  let version = 1
  const calls: string[] = []
  const pages = new ChartPages(async (id, period, limit, before, adjust) => {
    assert.equal(limit, 400)
    assert.equal(before, undefined)
    calls.push(id)
    return { ...sample(id, version), period, adjust, latestDate: '2026-12-11' }
  })
  const notices: string[] = []
  const unsubscribe = pages.onPublish(ids => notices.push(ids ? [...ids].join() : '*'))
  const read = (id: string) => pages.get(id, 'day', 'qfq')
  await read('D')
  await read('B')
  await pages.warm(['F', 'A'], read)
  await read('D')
  assert.deepEqual(calls, ['D', 'B', 'F', 'A'])
  version++
  pages.publish(new Set(['B', 'F']))
  assert.equal((await read('D')).seriesVersion, 1)
  assert.equal((await read('B')).seriesVersion, 2)
  assert.equal((await read('F')).seriesVersion, 2)
  pages.publish()
  assert.equal((await read('D')).seriesVersion, 2)
  unsubscribe()
  pages.publish()
  assert.deepEqual(notices, ['B,F', '*'])
})

test('旧代次未完成时新代次预读等待，关闭预读仍可前台读取', async () => {
  const slot = {}
  const calls: string[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const old = new ChartPages(async id => { calls.push(id); await gate; return sample(id) }, slot)
  const next = new ChartPages(async id => { calls.push(id); return sample(id, 2) }, slot)
  const previous = old.warm(['F', 'A'], id => old.get(id, 'day', 'qfq'))
  old.clear()
  const current = next.warm(['F'], id => next.get(id, 'day', 'qfq'))
  await Promise.resolve()
  assert.deepEqual(calls, ['F'])
  release()
  await Promise.all([previous, current])
  assert.deepEqual(calls, ['F', 'F'])
  assert.equal(old.take('F', 'day', 'qfq'), undefined)
  assert.equal(next.take('F', 'day', 'qfq')?.seriesVersion, 2)
  const off = new ChartPages(async id => { calls.push(id); return sample(id) }, slot, false)
  await off.warm(['X'], id => off.get(id, 'day', 'qfq'))
  await off.get('Y', 'day', 'qfq')
  assert.deepEqual(calls, ['F', 'F', 'Y'])
})

test('首屏缓存最多保留 8 个键，命中会更新最近使用顺序', async () => {
  const calls: string[] = []
  const pages = new ChartPages(async (id, period) => {
    calls.push(`${id}:${period}`)
    return { ...sample(id), period }
  })
  const read = (id: string, period: 'day' | 'week' = 'day') => pages.get(id, period, 'qfq')
  const ids = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']
  for (const id of ids) await read(id)
  await read('A') // 命中把 A 提到最近使用
  await read('I') // 淘汰最久未用的 B，而不是刚命中的 A
  assert.equal(calls.length, 9)
  await read('A')
  assert.equal(calls.length, 9, 'A 仍在 8 个缓存内，命中不重取')
  await read('B')
  assert.equal(calls.length, 10, 'B 已淘汰，需要重新读取')
  await read('C', 'week')
  await read('C', 'week')
  assert.equal(calls.filter(call => call === 'C:week').length, 1, '周期不同使用独立键并命中各自缓存')
  assert.equal(calls.includes('C:day'), true)
})

test('同一键的在途读取由所有调用方共享，作废后迟到结果不进入新缓存', async () => {
  const calls: string[] = []
  let release!: (view: MarketSeriesView) => void
  let gate = new Promise<MarketSeriesView>(resolve => { release = resolve })
  const pages = new ChartPages(async (id, period, _limit, _before, adjust) => {
    calls.push(`${id}:${period}:${adjust}`)
    if (calls.length === 1) return gate
    return { ...sample(id, 2), period, adjust }
  })
  const first = pages.get('A', 'day', 'qfq')
  const second = pages.get('A', 'day', 'qfq')
  const sameKeyDifferentAdjust = pages.get('A', 'day', 'raw')
  assert.equal(first, second, '同键返回同一个 Promise')
  assert.notEqual(first, sameKeyDifferentAdjust, '复权方式不同不能合并')
  assert.deepEqual(calls, ['A:day:qfq', 'A:day:raw'])
  pages.invalidate('A')
  release({ ...sample('A'), adjust: 'qfq' })
  await Promise.all([first, sameKeyDifferentAdjust])
  assert.equal(pages.take('A', 'day', 'qfq'), undefined, '失效后的迟到响应不能回填缓存')
  const fresh = await pages.get('A', 'day', 'qfq')
  assert.equal(fresh.seriesVersion, 2)
  assert.equal(calls.filter(call => call === 'A:day:qfq').length, 2)
})

test('空首屏、超出窗口和错误证券不缓存', async () => {
  for (const view of [{ ...sample('A'), bars: [] }, { ...sample('A'), bars: Array(401).fill({}) }, sample('B')]) {
    const pages = new ChartPages(async () => view)
    await pages.get('A', 'day', 'qfq')
    assert.equal(pages.take('A', 'day', 'qfq'), undefined)
  }
})

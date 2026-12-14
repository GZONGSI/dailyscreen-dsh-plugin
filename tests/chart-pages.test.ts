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

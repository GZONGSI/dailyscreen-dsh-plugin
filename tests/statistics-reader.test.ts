import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readStatistics } from '../src/client/statistics-reader.ts'
import { fromBoard, originalHistory, reviewReference } from '../src/client/performance-model.ts'
import { tradingPeriod } from '../src/client/business-period.ts'
import { reviewOutcomes } from '../src/client/tracking-model.ts'

test('业务同期只沿用已覆盖收盘日，周末和缺日历分别提示', () => {
  const data = {
    calendarMonths: ['2026-12'],
    latest: '2026-12-23',
    dates: ['2026-12-18', '2026-12-21', '2026-12-22', '2026-12-23'],
  }
  const period = (start: string, end: string) => tradingPeriod({ start, end }, data)
  assert.match(period('2026-11-30', '2026-12-21').message, /缺口/)
  assert.match(period('2026-12-19', '2026-12-20').message, /没有交易日/)
  const range = period('2026-12-19', '2026-12-27')
  assert.equal(range.start, '2026-12-21')
  assert.equal(range.end, '2026-12-23')
})

test('确认率仅含首次确认、失效和到期，其他状态不改分母', () => {
  const counts = { confirmed: 2, invalidated: 1, expired: 1 }
  const others = { waiting: 1, advanced: 1, gap: 1, stopped: 1 }
  assert.equal(reviewOutcomes(counts).rate, '50.0%')
  assert.deepEqual(reviewOutcomes({ ...counts, ...others }), reviewOutcomes(counts))
  assert.equal(reviewOutcomes(others).rate, '暂无分母')
})

test('区间入口保留原发布、名单与独立筛选，特殊名单定位条件或覆盖明细', () => {
  const filters = { query: '平安', group: '@observed', state: 'pending', kind: '量平' }
  const day = '2026-12-22'
  const source = { day, evaluationId: 'daily-1' }
  const current = fromBoard('changed', filters, source)
  assert.equal(current.originId, source.evaluationId)
  assert.equal(current.originDay, day)
  assert.equal(current.list, 'changed')
  assert.equal(current.view, 'overview')
  assert.deepEqual(current.filters, filters)
  assert.notEqual(current.filters, filters)
  assert.equal(fromBoard('matched', filters, source).list, 'matched')
  assert.equal(fromBoard('near:shrink', filters, source).condition, 'shrink')
  assert.equal(fromBoard('public:waiting', filters, source).view, 'conditions')
  for (const slice of ['unknown', 'insufficient']) {
    const entry = fromBoard(slice, filters, source)
    assert.equal(entry.view, 'overview')
    assert.equal(entry.slice, slice)
    assert.notEqual(entry.list, 'changed')
  }
  const trial = fromBoard('matched', filters, { day, version: 3, adjust: { ratio: 0.8 } })
  assert.equal(trial.view, 'conditions')
  assert.equal(trial.version, 3)
  assert.deepEqual(trial.adjust, { ratio: 0.8 })
  assert.equal(fromBoard('matched', filters, { day, version: 2 }).version, 2)
  for (const slice of ['near:shrink', 'public:waiting', 'unknown', 'insufficient', 'changed']) {
    const entry = fromBoard(slice, filters, { day, version: 3, adjust: { ratio: 0.8 } })
    const historical = originalHistory(entry)
    assert.equal(historical.slice, slice)
    assert.equal(historical.view, slice.includes(':') ? 'conditions' : 'overview')
    assert.equal(historical.version, undefined)
    assert.equal(historical.adjust, undefined)
    assert.equal(historical.reviewedAtVersion, undefined)
    assert.equal(entry.adjust?.ratio, 0.8)
  }
})

test('样本引用只带入该侧实际应用的参数，失效草稿不能覆盖原发布', () => {
  const sample = { date: '2026-12-22', securityId: '001306.SZ', version: 1 }
  const report = { start: '2026-12-21', end: sample.date, targetDate: '2026-12-23', list: 'matched' as const }
  const selection = { title: '试调新增', horizon: 1 }
  const options = { adjust: { ratio: 0.9 }, view: 'conditions' as const }
  const ref = (adjust?: { ratio: number }, evaluationId?: string) =>
    reviewReference('reviewPull', { ...sample, evaluationId }, report, selection, options, adjust)
  const trial = ref({ ratio: 0.8 })
  assert.equal(trial.targetDate, sample.date)
  assert.deepEqual(trial.adjust, { ratio: 0.8 })
  assert.equal(ref().adjust, undefined)
  assert.equal(ref({ ratio: 0.8 }, 'daily-1').adjust, undefined)
  assert.deepEqual(JSON.parse(JSON.stringify(trial.conditions)), {
    ...report,
    horizon: 1,
    view: 'conditions',
  })
})

test('统计仅在整段摘要读完后交付同一查询的游标', async () => {
  const requests: object[] = []
  const progress: string[] = []
  const pages = [
    { cursor: 'a', progress: { stage: '逐日比较', done: 1, total: 2 } },
    { cursor: 'a', chunk: '{"count":', next: 9 },
    { cursor: 'a', chunk: '10}' },
  ]
  let result: unknown
  await readStatistics(
    async (params) => {
      requests.push(params)
      return pages.shift()!
    },
    { start: '2026-12-14' },
    () => true,
    (s) => progress.push(s),
    (report) => {
      result = report
    },
  )
  assert.deepEqual(progress, ['逐日比较 · 1/2'])
  assert.deepEqual(requests, [
    { start: '2026-12-14', paged: true },
    { cursor: 'a', offset: undefined },
    { cursor: 'a', offset: 9 },
  ])
  assert.deepEqual(result, { cursor: 'a', count: 10 })
})

test('统计切换条件、读取中断或摘要损坏都释放已取得的游标', async () => {
  for (const scenario of ['changed', 'error', 'broken']) {
    let current = true
    const requests: object[] = []
    const read = async (params: object) => {
      requests.push(params)
      if ('cancel' in params) return { cursor: 'c' }
      if ('cursor' in params) throw Error('读取中断')
      if (scenario === 'changed') current = false
      return { cursor: 'c', chunk: '{', next: scenario === 'error' ? 1 : undefined }
    }
    const task = readStatistics(
      read,
      {},
      () => current,
      () => {},
      () => assert.fail('不应显示旧报告'),
    )
    if (scenario === 'changed') await task
    else await assert.rejects(task, scenario === 'broken' ? SyntaxError : /读取中断/)
    assert.deepEqual(requests.at(-1), { cursor: 'c', cancel: true })
    assert.equal(requests.length, scenario === 'error' ? 3 : 2)
  }
})

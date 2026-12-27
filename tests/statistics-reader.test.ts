import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readStatistics } from '../src/client/statistics-reader.ts'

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

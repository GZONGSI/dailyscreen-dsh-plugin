/**
 * 真实导入核对：通过插件的同源 HTTP 入口上传两份固定 CSV，核对批次结果、
 * 每日入选、重放/冲突、回执读回与未完成请求。Web 与桌面脚本共用同一套断言。
 *
 * 断言只看不随历史变化的事实（识别/跳过/重复数与来源证据），所以同一个数据目录
 * 里重复跑也会成立：第一次提交产生"新增"，之后再交只会是"合并/仅追加来源"。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { requestBytes, requestJson } from './isolation.mjs'

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)))
export const SAMPLE_WATCHLIST = path.join(root, 'resources', 'samples', 'csv', 'watchlist-utf8.csv')
export const SAMPLE_POOL = path.join(root, 'resources', 'samples', 'csv', 'pool-gbk-semicolon.csv')

/** 北京时间的今天（`YYYY-MM-DD`）。 */
export function beijingToday(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now)
}

/** 两份样本的预期（与 resources/samples/README.md 一致）。 */
const EXPECTED = {
  watchlist: { declared: 6, parsed: 6, unique: 5, recognized: 4, skipped: 1 },
  pool: { declared: 3, parsed: 3, unique: 3, recognized: 3, skipped: 0 },
}

/**
 * 走一遍真实导入。
 * @param {{ origin: string, cookie: string, label: string, reporter: { assert(condition: boolean, message: string): boolean } }} options
 */
export async function verifyImportFlow({ origin, cookie, label, reporter }) {
  const { assert } = reporter
  const api = (route, init) => requestJson(origin, route, init, cookie)
  const stageBytes = (name, bytes) =>
    requestBytes(origin, `/dailyscreen/api/staging?name=${encodeURIComponent(name)}`, bytes, cookie)
  const before = await api('/dailyscreen/api/import/batches?limit=1')
  const baseline = before.body?.total ?? 0

  const upload = async (file) => {
    const name = path.basename(file)
    const staged = await stageBytes(name, readFileSync(file))
    assert(
      staged.status === 200 && typeof staged.body?.stagingId === 'string',
      `${label}：CSV 样本 ${name} 经插件入口上传到暂存（HTTP ${staged.status}）`,
    )
    return { kind: 'csv', name, stagingId: staged.body?.stagingId }
  }

  const watchlist = await upload(SAMPLE_WATCHLIST)
  const pool = await upload(SAMPLE_POOL)
  const requestId = `verify-import-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  const command = { name: 'import.submit', input: { sources: [watchlist, pool] } }
  const execute = { method: 'POST', body: JSON.stringify({ requestId, command }) }

  const submitted = await api('/dailyscreen/api/execute', execute)
  assert(
    submitted.status === 200 && submitted.body?.status === 'committed',
    `${label}：两份 CSV 一次提交完成（HTTP ${submitted.status} / ${submitted.body?.status}）`,
  )
  const result = submitted.body?.result
  const sources = Array.isArray(result?.sources) ? result.sources : []
  assert(sources.length === 2, `${label}：结果按来源给出 2 个批次（实际 ${sources.length}）`)
  const [first, second] = sources
  if (first === undefined || second === undefined) return

  assert(first.status === 'published' && second.status === 'published', `${label}：两个来源都是 published（${first.status} / ${second.status}）`)
  assert(
    first.counts.declared === EXPECTED.watchlist.declared &&
      first.counts.parsed === EXPECTED.watchlist.parsed &&
      first.counts.unique === EXPECTED.watchlist.unique &&
      first.counts.recognized === EXPECTED.watchlist.recognized &&
      first.counts.skipped === EXPECTED.watchlist.skipped,
    `${label}：watchlist 计数为 6/6/5/4/1（${JSON.stringify(first.counts)}）`,
  )
  assert(
    second.counts.declared === EXPECTED.pool.declared &&
      second.counts.recognized === EXPECTED.pool.recognized &&
      second.counts.skipped === EXPECTED.pool.skipped,
    `${label}：pool 计数为 3/3/3/0（${JSON.stringify(second.counts)}）`,
  )
  const today = beijingToday()
  assert(first.importDate === today && second.importDate === today, `${label}：导入日固定为北京时间今天（${first.importDate} / ${second.importDate}，期望 ${today}）`)
  assert(
    typeof first.sourceDigest === 'string' && first.sourceDigest.length === 64,
    `${label}：受理时保存的原件摘要可核对（${first.sourceDigest?.slice(0, 8)}…）`,
  )
  assert(
    first.readAs?.encoding === 'utf-8' && first.readAs?.delimiter === ',' && first.readAs?.code_column === '代码',
    `${label}：UTF-8 逗号样本的实际读法（${JSON.stringify(first.readAs)}）`,
  )
  assert(
    second.readAs?.encoding === 'gbk' && second.readAs?.delimiter === ';' && second.readAs?.code_column === '证券代码',
    `${label}：GBK 分号样本的实际读法（${JSON.stringify(second.readAs)}）`,
  )

  // 逐股明细：前导零、名称、批次内重复与未识别原因、同日只追加来源。
  const detailFirst = await api(`/dailyscreen/api/import/batch?batchId=${encodeURIComponent(first.batchId)}&limit=100`)
  assert(detailFirst.status === 200 && detailFirst.body?.stockTotal === 6, `${label}：watchlist 明细可读（HTTP ${detailFirst.status}）`)
  const rows = Array.isArray(detailFirst.body?.stocks) ? detailFirst.body.stocks : []
  const pingan = rows.find((row) => row.rawCode === '000001')
  assert(pingan?.name === '平安银行' && pingan?.code === '000001', `${label}：明细保留前导零并带权威名称（${pingan?.code} ${pingan?.name}）`)
  assert(pingan?.outcome === 'imported', `${label}：000001 在首份来源里是已识别（${pingan?.outcome}）`)
  assert(
    ['new', 'merged', 'reopened', 'source_only'].includes(pingan?.effect),
    `${label}：000001 的首份来源带上发布影响（${pingan?.effect}）`,
  )
  const duplicate = rows.find((row) => row.outcome === 'duplicate')
  assert(duplicate !== undefined && duplicate.effect === null, `${label}：批次内重复行不标发布影响（${duplicate?.outcome}）`)
  const skipped = rows.find((row) => row.outcome === 'skipped')
  assert(skipped?.reason === '未在权威证券库中识别', `${label}：未识别行给出原因（${skipped?.reason}）`)

  const detailSecond = await api(`/dailyscreen/api/import/batch?batchId=${encodeURIComponent(second.batchId)}&limit=100`)
  const secondRows = Array.isArray(detailSecond.body?.stocks) ? detailSecond.body.stocks : []
  const secondPingan = secondRows.find((row) => row.rawCode === '000001')
  assert(secondPingan?.effect === 'source_only', `${label}：同一天第二份来源对 000001 只追加来源（${secondPingan?.effect}）`)

  // 同身份重放：读回同一结果，不新增批次。
  const replay = await api('/dailyscreen/api/execute', execute)
  assert(
    replay.body?.status === 'replayed',
    `${label}：同一 requestId 重放返回 replayed（HTTP ${replay.status} / ${replay.body?.error?.code ?? replay.body?.status}）`,
  )
  assert(
    JSON.stringify(replay.body?.result) === JSON.stringify(result),
    `${label}：重放结果与首次提交完全一致`,
  )
  const receipt = await api(`/dailyscreen/api/receipt?requestId=${encodeURIComponent(requestId)}`)
  assert(
    receipt.status === 200 && JSON.stringify(receipt.body?.result) === JSON.stringify(result),
    `${label}：回执可按原 requestId 读回同一结果（HTTP ${receipt.status}）`,
  )

  // 同一份文件重新上传（新的暂存引用）：内容没变，仍是同一次提交，读回同一份回执。
  const reuploaded = await api('/dailyscreen/api/execute', {
    method: 'POST',
    body: JSON.stringify({
      requestId,
      command: { name: 'import.submit', input: { sources: [await upload(SAMPLE_WATCHLIST), await upload(SAMPLE_POOL)] } },
    }),
  })
  assert(
    reuploaded.body?.status === 'replayed',
    `${label}：同名同内容换一个暂存引用仍是重放（HTTP ${reuploaded.status} / ${reuploaded.body?.error?.code ?? reuploaded.body?.status}）`,
  )
  assert(
    JSON.stringify(reuploaded.body?.result) === JSON.stringify(result),
    `${label}：同内容重新上传读回的回执与首次提交一致`,
  )

  // 同一个来源名换了一份内容：明确拒绝，不产生新批次。
  const poolName = path.basename(SAMPLE_POOL)
  const replacedStaged = await stageBytes(poolName, Buffer.from('证券代码;证券名称\n000001;平安银行\n', 'utf8'))
  assert(
    replacedStaged.status === 200 && typeof replacedStaged.body?.stagingId === 'string',
    `${label}：同名另一份内容经插件入口上传到暂存（HTTP ${replacedStaged.status}）`,
  )
  const conflict = await api('/dailyscreen/api/execute', {
    method: 'POST',
    body: JSON.stringify({
      requestId,
      command: {
        name: 'import.submit',
        input: { sources: [watchlist, { kind: 'csv', name: poolName, stagingId: replacedStaged.body?.stagingId }] },
      },
    }),
  })
  assert(
    conflict.status === 409 && conflict.body?.error?.code === 'request-conflict',
    `${label}：同一 requestId 换来源内容被拒（HTTP ${conflict.status} / ${conflict.body?.error?.code}）`,
  )

  const after = await api('/dailyscreen/api/import/batches?limit=1')
  assert(
    (after.body?.total ?? 0) === baseline + 2,
    `${label}：只新增了两个来源批次（${baseline} → ${after.body?.total}）`,
  )
  const unfinished = await api('/dailyscreen/api/import/requests')
  assert(unfinished.body?.total === 0, `${label}：提交完成后没有未完成请求（${unfinished.body?.total}）`)
  const queue = await api('/dailyscreen/api/candidates?limit=200')
  const candidate = (queue.body?.items ?? []).find((item) => item.code === '000001')
  assert(
    candidate !== undefined && candidate.name === '平安银行' && candidate.sourceCount >= 2,
    `${label}：000001 在候选队列里只有一条每日入选、来源至少 2 条（${candidate?.sourceCount}）`,
  )
  const batchesForOther = await api('/dailyscreen/api/import/batches?limit=50')
  const replacedBatches = (batchesForOther.body?.batches ?? []).filter(
    (batch) => batch.requestId === requestId,
  )
  assert(replacedBatches.length === 2, `${label}：换内容的请求没有新增批次（仍为 2 个）`)
  return { requestId, firstBatchId: first.batchId, secondBatchId: second.batchId }
}

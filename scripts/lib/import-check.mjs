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
export const SAMPLE_TEXT_CODES = path.join(root, 'resources', 'samples', 'text', 'pure-codes.txt')
export const SAMPLE_XLSX_REAL = path.join(root, 'resources', 'samples', 'xlsx', 'wencai-new-high-120d.xlsx')
export const SAMPLE_XLSX_COLUMNS = path.join(root, 'resources', 'samples', 'xlsx', 'two-code-columns.xlsx')
export const SAMPLE_XLSX_SHEETS = path.join(root, 'resources', 'samples', 'xlsx', 'two-sheets-two-code-columns.xlsx')
export const SAMPLE_XLSX_FORMULA = path.join(root, 'resources', 'samples', 'xlsx', 'formula-no-cache.xlsx')

/** Lite 留存原件里的真实问财结果地址（`data/runtime/archives/*-问财链接`）。 */
export const SAMPLE_LINK =
  'https://www.iwencai.com/screener/result?w=%E5%88%9B120%E6%97%A5%E6%96%B0%E9%AB%98%EF%BC%8C%E4%B8%8A%E5%B8%82%E6%BB%A11%E5%B9%B4&querytype=stock&sign=1792744297681'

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

/**
 * 文本、XLSX 与链接来源、批次内确认和代码草稿：全部经插件同源 HTTP 入口。
 *
 * 一次提交里同时包含已发布、待选择、待确认与被拒绝的来源；随后在原批次里选工作表、
 * 选代码列、补录链接代码并从原件重试。断言只看这次提交自己的批次，所以同一个数据
 * 目录里重复跑也成立。
 */
export async function verifyFormatsAndDrafts({ origin, cookie, label, reporter }) {
  const { assert } = reporter
  const api = (route, init) => requestJson(origin, route, init, cookie)
  const stage = (name, kind, bytes) =>
    requestBytes(
      origin,
      `/dailyscreen/api/staging?name=${encodeURIComponent(name)}&kind=${encodeURIComponent(kind)}`,
      bytes,
      cookie,
    )
  const execute = (requestId, command) =>
    api('/dailyscreen/api/execute', { method: 'POST', body: JSON.stringify({ requestId, command }) })
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`
  const today = beijingToday()
  const before = await api('/dailyscreen/api/import/batches?limit=1')
  const baseline = before.body?.total ?? 0

  const upload = async (file, kind) => {
    const name = path.basename(file)
    const staged = await stage(name, kind, readFileSync(file))
    assert(
      staged.status === 200 && staged.body?.kind === kind,
      `${label}：${kind} 样本 ${name} 经插件入口上传（HTTP ${staged.status} / ${staged.body?.kind}）`,
    )
    return { kind, name, stagingId: staged.body?.stagingId }
  }
  const uploadText = async (name, kind, text) => {
    const staged = await stage(name, kind, Buffer.from(text, 'utf8'))
    assert(staged.status === 200, `${label}：${kind} 来源 ${name} 上传成功（HTTP ${staged.status}）`)
    return { kind, name, stagingId: staged.body?.stagingId }
  }

  const textSource = await upload(SAMPLE_TEXT_CODES, 'text')
  const realXlsx = await upload(SAMPLE_XLSX_REAL, 'xlsx')
  const chainXlsx = await upload(SAMPLE_XLSX_SHEETS, 'xlsx')
  const linkSource = await uploadText('问财链接', 'link', SAMPLE_LINK)
  const formulaXlsx = await upload(SAMPLE_XLSX_FORMULA, 'xlsx')

  const requestId = `verify-formats-${stamp}`
  const command = {
    name: 'import.submit',
    input: { sources: [textSource, realXlsx, chainXlsx, linkSource, formulaXlsx] },
  }
  const submitted = await execute(requestId, command)
  assert(
    submitted.status === 200 && submitted.body?.status === 'committed',
    `${label}：文本、XLSX 与链接来源可以混合提交（HTTP ${submitted.status} / ${submitted.body?.error?.code ?? submitted.body?.status}）`,
  )
  const result = submitted.body?.result
  const byName = new Map((result?.sources ?? []).map((source) => [source.name, source]))
  const text = byName.get(textSource.name)
  const real = byName.get(realXlsx.name)
  const chain = byName.get(chainXlsx.name)
  const link = byName.get(linkSource.name)
  const formula = byName.get(formulaXlsx.name)
  assert(
    text !== undefined && real !== undefined && chain !== undefined && link !== undefined && formula !== undefined,
    `${label}：结果按来源给出 5 个批次（${(result?.sources ?? []).length}）`,
  )
  if (text === undefined || real === undefined || chain === undefined || link === undefined || formula === undefined) {
    return
  }
  assert(
    [text.status, real.status, chain.status, link.status, formula.status].join(',') ===
      'published,published,awaiting_selection,awaiting_confirmation,rejected',
    `${label}：五个来源分别是已发布/已发布/待选择/待确认/被拒绝（${[text.status, real.status, chain.status, link.status, formula.status].join(' / ')}）`,
  )
  assert(
    [text, real, chain, link, formula].every((source) => source.importDate === today),
    `${label}：五个来源共用北京时间今天的导入日（${today}）`,
  )
  assert(
    text.readAs?.input_mode === 'pure_codes' && text.counts.parsed === 3 && text.counts.recognized === 3,
    `${label}：纯代码文本按每行一个代码读出 3 只（${JSON.stringify(text.readAs)} / ${JSON.stringify(text.counts)}）`,
  )
  assert(
    real.readAs?.sheet === '选股结果' &&
      real.readAs?.code_column === '股票代码' &&
      real.counts.declared === 100 &&
      real.counts.recognized === 100,
    `${label}：真实 XLSX 读到工作表与代码列，100 行全部识别（${JSON.stringify(real.readAs)} / ${JSON.stringify(real.counts)}）`,
  )
  assert(
    chain.readAs?.sheet_count === '2' && chain.error?.code === 'ambiguous-sheet',
    `${label}：多工作表批次停在待选择（${chain.error?.code}）`,
  )
  assert(
    link.error?.code === 'link-needs-codes' && link.readAs?.kind === 'link',
    `${label}：链接来源停在待确认，链接按原样保留（${link.error?.code}）`,
  )
  assert(
    formula.error?.code === 'parse-failed' && formula.error.message.includes('公式') && formula.retryable === false,
    `${label}：公式无缓存的 XLSX 被拒绝并给出原因；解析失败是确定性的，不标"值得重试"（${formula.error?.message}）`,
  )
  assert(chain.retryable === false && link.retryable === false, `${label}：待选择/待确认的批次不显示"从原件重试"`)

  const beforeRestart = await api('/dailyscreen/api/status')
  const restarted = await api('/dailyscreen/api/retry', { method: 'POST' })
  const oldPid = beforeRestart.body?.worker?.pid
  const newPid = restarted.body?.worker?.pid
  const originalDataDir = beforeRestart.body?.isolation?.dataDir
  assert(
    restarted.status === 200 && Number.isInteger(oldPid) && Number.isInteger(newPid) && oldPid !== newPid &&
      typeof originalDataDir === 'string' && originalDataDir === restarted.body?.isolation?.dataDir,
    `${label}：混合提交后通过正式入口重开同一数据目录（worker ${oldPid} → ${newPid}）`,
  )

  // 批次内确认：先选工作表（仍待选择代码列），再选代码列，批次身份与导入日不变。
  const chainDetail = await api(
    `/dailyscreen/api/import/batch?batchId=${encodeURIComponent(chain.batchId)}&limit=100`,
  )
  const chainSelection = chainDetail.body?.selection
  assert(
    chainSelection?.kind === 'sheet' &&
      (chainSelection.options ?? []).map((option) => option.value).join(',') === '说明,候选' &&
      Array.isArray(chainSelection.preview?.rows) &&
      chainSelection.preview.rows.length > 0,
    `${label}：待选择批次带工作表选项与最小预览（${JSON.stringify(chainSelection?.options)}）`,
  )
  const codesOnTable = await execute(`verify-codes-on-table-${stamp}`, {
    name: 'import.resolve',
    input: { batchId: chain.batchId, codes: '000001\n' },
  })
  assert(
    codesOnTable.status === 400 && codesOnTable.body?.error?.code === 'invalid-input',
    `${label}：表格来源不接受补录代码（HTTP ${codesOnTable.status} / ${codesOnTable.body?.error?.code}）`,
  )
  const sheetResolve = await execute(`verify-sheet-${stamp}`, {
    name: 'import.resolve',
    input: { batchId: chain.batchId, sheet: '候选' },
  })
  assert(
    sheetResolve.status === 200 && sheetResolve.body?.result?.outcome === 'awaiting',
    `${label}：选了工作表后仍在等代码列（${sheetResolve.body?.result?.outcome ?? sheetResolve.body?.error?.code}）`,
  )
  assert(
    sheetResolve.body?.result?.batch?.selection?.kind === 'column' &&
      sheetResolve.body?.result?.batch?.resolved?.options?.sheet === '候选',
    `${label}：第二次确认给出代码列选项，并记住已选的工作表（${JSON.stringify(sheetResolve.body?.result?.batch?.resolved)}）`,
  )
  const columnResolve = await execute(`verify-column-${stamp}`, {
    name: 'import.resolve',
    input: { batchId: chain.batchId, columnIndex: 0 },
  })
  const resolvedChain = columnResolve.body?.result?.batch
  assert(
    columnResolve.status === 200 && columnResolve.body?.result?.outcome === 'resolved' && resolvedChain?.status === 'published',
    `${label}：选了代码列后在原批次发布（${resolvedChain?.status ?? columnResolve.body?.error?.code}）`,
  )
  assert(
    resolvedChain?.batchId === chain.batchId &&
      resolvedChain?.importDate === today &&
      resolvedChain?.resolved?.options?.sheet === '候选' &&
      resolvedChain?.resolved?.options?.code_column === 0,
    `${label}：原批次身份、导入日与实际选择都记下来了（${JSON.stringify(resolvedChain?.resolved)}）`,
  )
  const chainRows = await api(`/dailyscreen/api/import/batch?batchId=${encodeURIComponent(chain.batchId)}&limit=100`)
  const resolvedStocks = chainRows.body?.stocks ?? []
  assert(
    resolvedStocks.map((row) => row.code).join(',') === '000001,600519' &&
      resolvedStocks.map((row) => row.label).join(',') === '候选!第2行,候选!第3行',
    `${label}：确认后产生的股票来自选中的工作表与代码列（${resolvedStocks.map((row) => `${row.label}=${row.code}`).join(' / ')}）`,
  )
  assert(chainRows.body?.selection === null, `${label}：确认完成后批次不再显示待选择`)

  // 补录链接代码：沿用原导入日发布，并记下补录了多少行。
  const linkResolve = await execute(`verify-link-${stamp}`, {
    name: 'import.resolve',
    input: { batchId: link.batchId, codes: '000001\n600000\n600519\n000001\n' },
  })
  const resolvedLink = linkResolve.body?.result?.batch
  assert(
    linkResolve.status === 200 &&
      linkResolve.body?.result?.outcome === 'resolved' &&
      resolvedLink?.status === 'published' &&
      resolvedLink?.importDate === today,
    `${label}：补录链接代码后按原导入日发布（${resolvedLink?.status ?? linkResolve.body?.error?.code} / ${resolvedLink?.importDate}）`,
  )
  assert(
    resolvedLink?.counts?.parsed === 4 && resolvedLink?.counts?.unique === 3 && resolvedLink?.counts?.recognized === 3,
    `${label}：补录的 4 行按 3 只发布（批次内重复 1 行）（${JSON.stringify(resolvedLink?.counts)}）`,
  )
  const linkDetail = await api(`/dailyscreen/api/import/batch?batchId=${encodeURIComponent(link.batchId)}&limit=100`)
  assert(
    linkDetail.body?.readAs?.supplemented === 'true' && linkDetail.body?.stocks?.length === 4,
    `${label}：链接批次的读法写明"补录代码"，逐股明细保留 4 行（${JSON.stringify(linkDetail.body?.readAs)}）`,
  )

  // 从原件重试：确定性失败的批次按原批次身份重新运行仍是同一结论；已发布的批次不能重试。
  const retried = await execute(`verify-retry-${stamp}`, {
    name: 'import.retry',
    input: { batchId: formula.batchId },
  })
  assert(
    retried.status === 200 &&
      retried.body?.result?.outcome === 'resolved' &&
      retried.body?.result?.batch?.status === 'rejected' &&
      retried.body?.result?.batch?.batchId === formula.batchId,
    `${label}：被拒绝的批次可以按原批次身份重新运行，批次身份不变（${retried.body?.result?.batch?.status ?? retried.body?.error?.code}）`,
  )
  assert(
    retried.body?.result?.batch?.sourceDigest === formula.sourceDigest &&
      (retried.body?.result?.batch?.resolved?.steps ?? []).map((step) => step.action).join(',') === 'retry',
    `${label}：重试记在批次的确认记录里（${JSON.stringify(retried.body?.result?.batch?.resolved)}）`,
  )
  const wrongState = await execute(`verify-retry-published-${stamp}`, {
    name: 'import.retry',
    input: { batchId: text.batchId },
  })
  assert(
    wrongState.status === 409 && wrongState.body?.error?.code === 'state-conflict',
    `${label}：已发布的批次不能重试（HTTP ${wrongState.status} / ${wrongState.body?.error?.code}）`,
  )

  // 回执与重放：同一身份读回同一结果，没有多建批次。
  const replay = await execute(requestId, command)
  assert(replay.body?.status === 'replayed', `${label}：混合来源的提交可以按原 requestId 重放（${replay.body?.status}）`)
  assert(
    JSON.stringify(replay.body?.result) === JSON.stringify(result),
    `${label}：重放读回的回执与首次提交一致`,
  )
  const receipt = await api(`/dailyscreen/api/receipt?requestId=${encodeURIComponent(requestId)}`)
  assert(
    receipt.status === 200 && JSON.stringify(receipt.body?.result) === JSON.stringify(result),
    `${label}：混合来源的回执可以按 requestId 读回（HTTP ${receipt.status}）`,
  )
  const after = await api('/dailyscreen/api/import/batches?limit=1')
  assert(
    (after.body?.total ?? 0) === baseline + 5,
    `${label}：五个来源各成一批，确认与重试不再新增批次（${baseline} → ${after.body?.total}）`,
  )
  const unfinished = await api('/dailyscreen/api/import/requests')
  assert(unfinished.body?.total === 0, `${label}：混合来源全部结束后没有未完成请求（${unfinished.body?.total}）`)

  // 代码草稿与交接：保存、接收交接、由用户决定再提交；草稿本身不发布候选。
  const draftView = await api('/dailyscreen/api/import/draft')
  assert(draftView.status === 200, `${label}：草稿可按正式入口读取（HTTP ${draftView.status}）`)
  const revision = draftView.body?.draft?.revision ?? 0
  const saved = await execute(`verify-draft-save-${stamp}`, {
    name: 'import.draft.write',
    input: { body: '000001\n600519', expectedRevision: revision },
  })
  assert(
    saved.status === 200 && saved.body?.result?.draft?.revision === revision + 1,
    `${label}：草稿保存后修订号加一（${saved.body?.result?.draft?.revision ?? saved.body?.error?.code}）`,
  )
  const stale = await execute(`verify-draft-stale-${stamp}`, {
    name: 'import.draft.write',
    input: { body: '000001', expectedRevision: revision },
  })
  assert(
    stale.status === 409 && stale.body?.error?.code === 'state-conflict',
    `${label}：用旧修订保存草稿被明确拒绝（HTTP ${stale.status} / ${stale.body?.error?.code}）`,
  )
  const handed = await execute(`verify-handoff-${stamp}`, {
    name: 'import.draft.handoff',
    input: { codes: ['600000', '000001', '688981'], source: '问财结果' },
  })
  assert(
    handed.status === 200 && handed.body?.result?.handoff?.codeCount === 3,
    `${label}：交接收下 3 个代码并等用户决定（${handed.body?.result?.handoff?.codeCount ?? handed.body?.error?.code}）`,
  )
  const handoffId = handed.body?.result?.handoff?.handoffId
  const queueBefore = await api('/dailyscreen/api/candidates?limit=1')
  const applied = await execute(`verify-draft-apply-${stamp}`, {
    name: 'import.draft.apply',
    input: { handoffId, mode: 'append', expectedRevision: revision + 1 },
  })
  assert(
    applied.status === 200 && applied.body?.result?.draft?.revision === revision + 2,
    `${label}：用户选择追加后草稿修订号加一（${applied.body?.result?.draft?.revision ?? applied.body?.error?.code}）`,
  )
  const queueAfterApply = await api('/dailyscreen/api/candidates?limit=1')
  assert(
    (queueAfterApply.body?.total ?? 0) === (queueBefore.body?.total ?? 0),
    `${label}：保存草稿与处理交接都不会发布候选（${queueBefore.body?.total} → ${queueAfterApply.body?.total}）`,
  )
  const draftAfter = await api('/dailyscreen/api/import/draft')
  const body = draftAfter.body?.draft?.body ?? ''
  assert(
    body === '000001\n600519\n600000\n688981' && draftAfter.body?.handoff === null,
    `${label}：追加后草稿里没有重复代码，交接已处理（${JSON.stringify(body)}）`,
  )
  const queueBeforeSubmit = await api('/dailyscreen/api/candidates?limit=200')
  const sourceCountBefore = (queueBeforeSubmit.body?.items ?? []).find((item) => item.code === '000001')?.sourceCount ?? 0
  const draftSubmit = await execute(`verify-draft-submit-${stamp}`, {
    name: 'import.submit',
    input: { sources: [{ kind: 'text', name: '粘贴文本', stagingId: (await stage('粘贴文本', 'text', Buffer.from(body, 'utf8'))).body?.stagingId }] },
  })
  assert(
    draftSubmit.status === 200 && draftSubmit.body?.result?.sources?.[0]?.status === 'published',
    `${label}：明确提交草稿后才发布候选（${draftSubmit.body?.result?.sources?.[0]?.status ?? draftSubmit.body?.error?.code}）`,
  )
  const queueAfterSubmit = await api('/dailyscreen/api/candidates?limit=200')
  const pingan = (queueAfterSubmit.body?.items ?? []).find((item) => item.code === '000001')
  assert(
    (pingan?.sourceCount ?? 0) > sourceCountBefore,
    `${label}：提交草稿给 000001 追加了来源证据（${sourceCountBefore} → ${pingan?.sourceCount}）`,
  )
  assert(
    pingan.lastSelectedOn === today && pingan.sourceCount >= 3,
    `${label}：000001 今天有多条来源证据、仍只有一条每日入选（${pingan.sourceCount}）`,
  )
  return { requestId, chainBatchId: chain.batchId, linkBatchId: link.batchId, formulaBatchId: formula.batchId }
}



/**
 * 真实导入核对：通过插件的同源 HTTP 入口上传两份固定 CSV，核对批次结果、
 * 每日入选、重放/冲突、回执读回与未完成请求。Web 与桌面脚本共用同一套断言。
 *
 * 断言只看不随历史变化的事实（识别/跳过/重复数与来源证据），所以同一个数据目录
 * 里重复跑也会成立：第一次提交产生"新增"，之后再交只会是"合并/仅追加来源"。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

import { requestBytes, requestJson } from './isolation.mjs'

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)))
export const SAMPLE_WATCHLIST = path.join(root, 'resources', 'samples', 'csv', 'watchlist-utf8.csv')
export const SAMPLE_WENCAI_API = path.join(root, 'resources', 'samples', 'csv', 'wencai-api-20260910.csv')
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

/**
 * 今天已经入选过的证券身份（读业务库的业务事实，用来挑真正未入选的测试输入）。
 *
 * 只读、只用于选择测试代码；业务动作仍然全部经正式 HTTP 入口完成。
 */
function readSelectedToday(dataDir, today) {
  if (typeof dataDir !== 'string' || dataDir === '') return new Set()
  let database = null
  try {
    database = new DatabaseSync(path.join(dataDir, 'dailyscreen.sqlite3'), { readOnly: true })
    return new Set(
      database
        .prepare('SELECT security_id FROM daily_selections WHERE import_date = ?')
        .all(today)
        .map((row) => String(row.security_id)),
    )
  } catch {
    // 库还没建或正被写入：退化为"没有今天入选记录"，后面的断言会如实反映。
    return new Set()
  } finally {
    database?.close()
  }
}

/**
 * 把候选工作台恢复到默认条件（全部日期、首次+再次、全部处理范围、队列顺序）。
 *
 * 已应用条件属于持久业务状态：核对脚本在同一个数据目录重复运行时，先恢复默认条件，
 * 后面的队列读取才不会被上一轮留下的搜索或页签挡住。只改浏览条件，不动候选事实。
 */
export async function resetClassificationFilters({ origin, cookie }) {
  return requestJson(
    origin,
    '/dailyscreen/api/execute',
    {
      method: 'POST',
      body: JSON.stringify({
        requestId: `reset-filters-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
        command: {
          name: 'candidate.filter',
          input: {
            filters: { importDate: null, selectionKinds: ['first', 'repeat'], scopes: ['unprocessed', 'processed'] },
            search: '',
            result: null,
            sort: { column: 'queue', direction: 'asc' },
          },
        },
      }),
    },
    cookie,
  )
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
  // 候选工作台已应用的条件是持久状态：先恢复默认条件，队列读取不受上一轮影响。
  await resetClassificationFilters({ origin, cookie })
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
  const detail = await api('/dailyscreen/api/candidate?candidateId=000001.SZ')
  assert(
    detail.body?.name === '平安银行' && detail.body?.sourceCount >= 2,
    `${label}：000001 在候选详情里只有一条每日入选、来源至少 2 条（${detail.body?.sourceCount}）`,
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
  // 后面的队列读取只按默认条件核对来源证据，不受候选工作台上一轮的条件影响。
  await resetClassificationFilters({ origin, cookie })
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
  const oldInstance = beforeRestart.body?.worker?.instanceId
  const newInstance = restarted.body?.worker?.instanceId
  const originalDataDir = beforeRestart.body?.isolation?.dataDir
  // 共享 Core 语义：健康实例不因本端「重新准备并重试」而重启；重试只清除
  // 失败预算并重新走发现流程，仍应接回同一实例与同一数据目录。
  assert(
    restarted.status === 200 && Number.isInteger(oldPid) && newPid === oldPid &&
      oldInstance === newInstance &&
      typeof originalDataDir === 'string' && originalDataDir === restarted.body?.isolation?.dataDir,
    `${label}：混合提交后重试接回同一健康 Core（pid ${oldPid} / 实例 ${oldInstance} → ${newInstance}）`,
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
  const beforeSubmit = await api('/dailyscreen/api/candidate?candidateId=000001.SZ')
  const sourceCountBefore = beforeSubmit.body?.sourceCount ?? 0
  const draftSubmit = await execute(`verify-draft-submit-${stamp}`, {
    name: 'import.submit',
    input: { sources: [{ kind: 'text', name: '粘贴文本', stagingId: (await stage('粘贴文本', 'text', Buffer.from(body, 'utf8'))).body?.stagingId }] },
  })
  assert(
    draftSubmit.status === 200 && draftSubmit.body?.result?.sources?.[0]?.status === 'published',
    `${label}：明确提交草稿后才发布候选（${draftSubmit.body?.result?.sources?.[0]?.status ?? draftSubmit.body?.error?.code}）`,
  )
  const afterSubmit = await api('/dailyscreen/api/candidate?candidateId=000001.SZ')
  const pingan = afterSubmit.body
  assert(
    (pingan?.sourceCount ?? 0) > sourceCountBefore,
    `${label}：提交草稿给 000001 追加了来源证据（${sourceCountBefore} → ${pingan?.sourceCount}）`,
  )
  assert(
    pingan?.lastSelectedOn === today && pingan.sourceCount >= 3,
    `${label}：000001 今天有多条来源证据、仍只有一条每日入选（${pingan?.sourceCount}）`,
  )
  return { requestId, chainBatchId: chain.batchId, linkBatchId: link.batchId, formulaBatchId: formula.batchId }
}

/**
 * 候选归类：真实 CSV 生成多只已知候选，经正式入口核对队列、状态门、逐股与批量动作、
 * 连续导航、过期动作与重开恢复。返回本轮使用的证券，供真实浏览器接着点同一条路径。
 *
 * 每次运行从随包证券名单里挑一组没有在当前数据目录出现过的代码（按时间戳取偏移），
 * 因此同一个数据目录重复跑、以及同一次核对的启用/重新启用两轮互不影响。
 */
export async function verifyClassification({ origin, cookie, label, reporter, dataDir = null }) {
  const { assert } = reporter
  const api = (route, init) => requestJson(origin, route, init, cookie)
  const execute = (requestId, command) =>
    api('/dailyscreen/api/execute', { method: 'POST', body: JSON.stringify({ requestId, command }) })
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  const today = beijingToday()
  const securities = JSON.parse(readFileSync(path.join(root, 'resources', 'securities.json'), 'utf8')).securities
  const reserved = new Set(['000001', '600000', '600519', '300750', '000002', '601318', '688981'])
  // 与 02_1/02_2 固定样本重叠的代码：归类核对避开它们，别让两套核对的候选状态互相影响。
  // 同一个数据目录会被反复核对：今天已经入选过的代码再导入只会追加来源，不会回到待归类。
  // 从业务库里读今天的每日入选，只挑今天还没有入选过的证券，保证 5 只都是真的待归类。
  const selectedToday = readSelectedToday(dataDir, today)
  const pool = securities.filter(
    (entry) => !reserved.has(String(entry.code)) && !selectedToday.has(String(entry.security_id)),
  )
  let hash = 7
  for (const character of stamp) hash = (hash * 31 + character.charCodeAt(0)) >>> 0
  // 取同一 4 位代码前缀的一组成交候选：真实浏览器要用一个共同的查找词把两只同时筛出来，
  // 否则数据目录里累积的候选会把它们挤到 1000 行之外。
  const groups = new Map()
  for (const entry of pool) {
    const key = String(entry.code).slice(0, 4)
    const list = groups.get(key) ?? []
    list.push(entry)
    groups.set(key, list)
  }
  const blocks = [...groups.values()].filter((list) => list.length >= 5)
  const block =
    blocks[hash % Math.max(1, blocks.length)] ??
    pool.slice(hash % Math.max(1, pool.length - 6), hash % Math.max(1, pool.length - 6) + 5)
  const picks = block.slice(0, 5).map((entry) => ({
    securityId: String(entry.security_id),
    code: String(entry.code),
    name: String(entry.name),
  }))
  const searchPrefix = picks.length === 5 ? picks[0].code.slice(0, 4) : ''
  assert(picks.length === 5, `${label}：从随包证券名单取到 5 只今天尚未入选的候选（${picks.map((pick) => pick.code).join('/')}）`)
  if (picks.length !== 5) return null
  const [first, second, third, fourth, fifth] = picks

  const csv = `代码,名称\n${picks.map((entry) => `${entry.code},${entry.name}`).join('\n')}\n`
  const sourceName = `classify-${stamp}.csv`
  const staged = await requestBytes(
    origin,
    `/dailyscreen/api/staging?name=${encodeURIComponent(sourceName)}`,
    Buffer.from(csv, 'utf8'),
    cookie,
  )
  assert(staged.status === 200, `${label}：归类样本 ${sourceName} 上传到暂存（HTTP ${staged.status}）`)
  const requestId = `verify-classify-${stamp}`
  const submitted = await execute(requestId, {
    name: 'import.submit',
    input: { sources: [{ kind: 'csv', name: sourceName, stagingId: staged.body?.stagingId }] },
  })
  const source = submitted.body?.result?.sources?.[0]
  assert(
    submitted.status === 200 && source?.status === 'published' && source?.counts?.recognized === 5,
    `${label}：5 只新证券一次发布（${source?.status} / 识别 ${source?.counts?.recognized}）`,
  )
  assert(source?.importDate === today, `${label}：候选沿用北京时间今天的导入日（${source?.importDate}）`)

  let counter = 0
  const invoke = async (command) => {
    counter += 1
    const reply = await execute(`verify-classify-${stamp}-${counter}`, command)
    assert(reply.status === 200 && reply.body?.ok === true, `${label}：${command.name} 成功（HTTP ${reply.status} / ${reply.body?.error?.code}）`)
    return reply.body?.result
  }
  const filter = (changes) =>
    invoke({
      name: 'candidate.filter',
      input: {
        filters: { importDate: today, selectionKinds: ['first', 'repeat'], scopes: ['unprocessed', 'processed'] },
        search: '',
        result: null,
        sort: { column: 'queue', direction: 'asc' },
        ...changes,
      },
    })
  const detailOf = async (pick) => (await api(`/dailyscreen/api/candidate?candidateId=${encodeURIComponent(pick.securityId)}`)).body
  const item = (pick, revision) => ({ candidateId: pick.securityId, expectedRevision: revision })
  const act = async (action, items) =>
    (await invoke({ name: 'candidate.act', input: { action, items } })).results

  await filter({})
  const seeded = (await api('/dailyscreen/api/candidates?limit=1000')).body
  const seededCodes = new Set((seeded?.items ?? []).map((row) => row.code))
  assert(
    picks.every((pick) => seededCodes.has(pick.code)),
    `${label}：今天导入的 5 只候选都在已应用条件下可见（${picks.map((pick) => pick.code).join('/')}）`,
  )

  const detailFirst = await detailOf(first)
  assert(
    detailFirst?.state === 'pending' && detailFirst?.selections?.[0]?.importDate === today,
    `${label}：候选详情带每日入选日期（${detailFirst?.state} / ${detailFirst?.selections?.[0]?.importDate}）`,
  )
  assert(
    detailFirst?.sources?.[0]?.name === sourceName && detailFirst?.sources?.[0]?.kind === 'csv',
    `${label}：候选详情带来源批次与类型（${detailFirst?.sources?.[0]?.name}）`,
  )
  assert(detailFirst?.history?.length === 0, `${label}：新候选还没有人工处理记录`)

  const byName = await filter({ search: first.name })
  assert(
    (byName?.items ?? []).some((row) => row.code === first.code),
    `${label}：按名称查找到 ${first.name}`,
  )
  const byCode = await filter({ search: first.code })
  assert(
    byCode?.items?.length === 1 && byCode.items[0].code === first.code,
    `${label}：按代码查找只返回 ${first.code}（${byCode?.items?.length}）`,
  )
  const sorted = await filter({ search: '', sort: { column: 'code', direction: 'desc' } })
  const codes = (sorted?.items ?? []).map((row) => row.code)
  assert(
    codes.length > 1 && codes.every((code, index) => index === 0 || codes[index - 1] >= code),
    `${label}：列表按代码降序排序由服务端给出（前 3：${codes.slice(0, 3).join('/')}）`,
  )

  const later = await act('later', [item(first, 0)])
  assert(
    later?.[0]?.success === true && later[0].state === 'later' && later[0].revision === 1,
    `${label}：稍后处理保存为 later，版本 1（${JSON.stringify(later?.[0])}）`,
  )
  const dismissed = await act('dismiss', [item(second, 0)])
  assert(
    dismissed?.[0]?.success === true && dismissed[0].state === 'dismissed',
    `${label}：暂不关注离开待归类池（${dismissed?.[0]?.state}）`,
  )
  const reopened = await act('reclassify', [item(second, 1)])
  assert(
    reopened?.[0]?.success === true && reopened[0].state === 'pending' && reopened[0].revision === 2,
    `${label}：主动重新归类复用同一候选，版本 2（${reopened?.[0]?.state} / ${reopened?.[0]?.revision}）`,
  )
  const history = (await detailOf(second))?.history ?? []
  assert(
    history.map((entry) => entry.action).join(',') === 'reclassified,dismissed',
    `${label}：处理记录按时间留下「重新归类」「暂不关注」（${history.map((entry) => entry.action).join(',')}）`,
  )

  await act('later', [item(third, 0)])
  const stale = await act('dismiss', [item(third, 0)])
  assert(
    stale?.[0]?.success === false && stale[0].error?.code === 'state-conflict',
    `${label}：过期版本动作被 Core 拒绝（${stale?.[0]?.error?.code}）`,
  )
  assert((await detailOf(third))?.state === 'later', `${label}：被拒绝的过期动作没有改写候选状态`)
  const staleRetry = await act('dismiss', [item(third, 1)])
  assert(staleRetry?.[0]?.success === true, `${label}：刷新到最新版本后同一动作可以提交`)

  const mixed = await act('later', [item(fourth, 0), item(fifth, 0), item(first, 1)])
  assert(
    mixed?.length === 3 && mixed.every((entry) => entry.success),
    `${label}：批量稍后处理逐股提交成功（${mixed?.filter((entry) => entry.success).length}/3）`,
  )
  assert(
    mixed?.every((entry) => entry.state === 'later'),
    `${label}：批量结果逐股回报真实状态（${mixed?.map((entry) => entry.state).join('/')}）`,
  )
  const partial = await act('later', [item(fourth, 0), item(first, 2)])
  const partialByCode = new Map((partial ?? []).map((entry) => [entry.code, entry]))
  assert(
    partialByCode.get(first.code)?.success === true && partialByCode.get(fourth.code)?.success === false,
    `${label}：批量里一只成功、一只被过期版本拒绝（${JSON.stringify(partial?.map((entry) => [entry.code, entry.success]))}）`,
  )
  const failedRetry = await act('later', [item(fourth, 1)])
  assert(
    failedRetry?.[0]?.success === true,
    `${label}：只重试失败项并带上刷新后的版本即可提交（${failedRetry?.[0]?.revision}）`,
  )
  const gate = await act('reclassify', [item(first, 3)])
  assert(
    gate?.[0]?.success === false && gate[0].error?.message.includes('无需重新归类'),
    `${label}：对待归类候选重新归类被明确拒绝（${gate?.[0]?.error?.message}）`,
  )

  const narrowed = await filter({ search: fifth.code })
  assert(
    narrowed?.items?.length === 1 && narrowed.items[0].code === fifth.code,
    `${label}：筛选后列表只保留目标候选（${narrowed?.items?.length}）`,
  )
  const viewed = await invoke({ name: 'candidate.view', input: { candidateId: fifth.securityId } })
  assert(
    viewed?.current?.candidateId === fifth.securityId && viewed?.cursor === 0 && viewed?.ended === false,
    `${label}：打开候选建立本轮路径的第一步（cursor ${viewed?.cursor}）`,
  )
  const ended = await invoke({
    name: 'candidate.navigate',
    input: { direction: 'next', expectedCursor: viewed.cursor, expectedRevision: viewed.navigationRevision },
  })
  assert(
    ended?.ended === true && ended?.current === null && ended?.hasNext === false,
    `${label}：路径末端没有其他待归类项时显示本轮结束（ended ${ended?.ended} / hasNext ${ended?.hasNext}）`,
  )
  assert(
    ended?.round?.viewed === 1 && ended?.round?.processed === 0,
    `${label}：本轮统计与路径同源（${JSON.stringify(ended?.round)}）`,
  )
  const back = await invoke({
    name: 'candidate.navigate',
    input: { direction: 'previous', expectedCursor: ended.cursor, expectedRevision: ended.navigationRevision },
  })
  assert(
    back?.current?.candidateId === fifth.securityId,
    `${label}：上一个回到本轮访问过的候选（${back?.current?.candidateId}）`,
  )
  const restarted = await invoke({ name: 'candidate.restart', input: {} })
  assert(
    restarted?.current?.candidateId === fifth.securityId && restarted?.cursor === 0 && restarted?.round?.viewed === 1,
    `${label}：开始新一轮后从当前筛选首项重新落位（${restarted?.cursor}）`,
  )

  // 重开同一数据目录：筛选、当前候选与浏览路径都由 Core 恢复。共享 Core 下
  // 健康实例继续服务，重试只重新发现并接回同一实例。
  const restartedWorker = await api('/dailyscreen/api/retry', { method: 'POST' })
  assert(restartedWorker.status === 200, `${label}：归类后通过正式入口重新准备并接回 Core（HTTP ${restartedWorker.status}）`)
  const restored = await api('/dailyscreen/api/candidates?limit=1000')
  assert(
    restored.body?.current?.candidateId === fifth.securityId &&
      restored.body?.search === fifth.code &&
      restored.body?.ended === false,
    `${label}：重开后恢复搜索条件、当前候选与浏览路径（${restored.body?.current?.candidateId} / ${restored.body?.search}）`,
  )
  // 后面的浏览器核对从默认条件开始：清掉本轮留下的搜索与页签。
  await resetClassificationFilters({ origin, cookie })

  return {
    picks,
    searchPrefix,
    sourceName,
    requestId,
    today,
  }
}

/**
 * 观察组与个股笔记：用归类核对生成的真实候选，经正式入口核对加入/保留观察、
 * 多组归属、跳过/移出、笔记版本冲突、证券查找、观察位置恢复和删除组后的保留。
 */
export async function verifyObservation({ origin, cookie, label, reporter, classification }) {
  const { assert } = reporter
  const api = (route, init) => requestJson(origin, route, init, cookie)
  const execute = (requestId, command) =>
    api('/dailyscreen/api/execute', { method: 'POST', body: JSON.stringify({ requestId, command }) })
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  const pick = classification?.picks?.[0]
  assert(pick !== undefined, `${label}：观察核对复用归类样本`)
  if (pick === undefined) return null
  let counter = 0
  const invoke = async (command) => {
    counter += 1
    const reply = await execute(`verify-observation-${stamp}-${counter}`, command)
    assert(reply.status === 200 && reply.body?.ok === true, `${label}：${command.name} 成功（HTTP ${reply.status} / ${reply.body?.error?.code}）`)
    return reply.body?.result
  }
  const detail = async () => (await api(`/dailyscreen/api/candidate?candidateId=${encodeURIComponent(pick.securityId)}`)).body
  const groups = async () => {
    const all = []
    let total = 0
    for (let offset = 0; ;) {
      const page = (await api(`/dailyscreen/api/observation/groups?offset=${offset}`)).body
      const items = page?.groups ?? []
      if (items.length === 0) break
      all.push(...items)
      total = page?.total ?? all.length
      offset = all.length
      if (all.length >= total) break
    }
    return all
  }
  const revisions = async (ids) => {
    const all = await groups()
    return ids.map((groupId) => ({
      groupId,
      revision: all.find((group) => group.groupId === groupId)?.revision ?? -1,
    }))
  }
  const view = async () => (await api('/dailyscreen/api/observation')).body

  let current = await detail()
  if (!['pending', 'later'].includes(current.state)) {
    current = (await invoke({
      name: 'candidate.act',
      input: { action: 'reclassify', items: [{ candidateId: pick.securityId, expectedRevision: current.revision }] },
    })).results?.[0]
    current = await detail()
  }
  assert(['pending', 'later'].includes(current?.state), `${label}：观察核对从待归类候选开始（${current?.state}）`)

  const groupA = (await invoke({ name: 'observation.group.create', input: { name: `核对组A-${stamp}` } })).group
  const groupB = (await invoke({ name: 'observation.group.create', input: { name: `核对组B-${stamp}` } })).group
  assert(groupA?.revision === 0 && groupB?.revision === 0, `${label}：新建两个观察组（版本 0）`)
  const renamed = await invoke({
    name: 'observation.group.rename',
    input: { groupId: groupA.groupId, name: `核对核心组-${stamp}`, expectedRevision: 0 },
  })
  assert(renamed?.group?.revision === 1, `${label}：观察组改名推进组版本（${renamed?.group?.revision}）`)
  const staleRename = await execute(`verify-observation-${stamp}-rename-stale`, {
    name: 'observation.group.rename',
    input: { groupId: groupA.groupId, name: `过期改名-${stamp}`, expectedRevision: 0 },
  })
  assert(staleRename.status === 409 && staleRename.body?.error?.code === 'state-conflict', `${label}：过期组版本改名被拒绝`)

  const observed = await invoke({
    name: 'observation.observe',
    input: {
      candidateId: pick.securityId,
      groupIds: [groupA.groupId],
      expectedRevision: current.revision,
      expectedGroups: [{ groupId: groupA.groupId, revision: 1 }],
    },
  })
  assert(
    observed?.state === 'observed' && observed?.revision === current.revision + 1 && observed?.groupIds?.includes(groupA.groupId),
    `${label}：加入观察完成本次归类并写入 observed（${observed?.state} / ${observed?.revision}）`,
  )
  current = await detail()
  assert(
    current.history?.[0]?.action === 'observed' && current.groups?.some((group) => group.groupId === groupA.groupId),
    `${label}：候选详情读回观察组与 observed 处理记录`,
  )

  const saved = await invoke({
    name: 'observation.membership.save',
    input: {
      securityId: pick.securityId,
      groupIds: [groupA.groupId, groupB.groupId],
      expectedGroups: await revisions([groupA.groupId, groupB.groupId]),
    },
  })
  assert(
    saved?.groupIds?.length === 2 && (await detail()).revision === current.revision,
    `${label}：观察关系可调整到多组，且不推进候选版本（${saved?.groupIds?.length}）`,
  )
  const staleMembership = await execute(`verify-observation-${stamp}-membership-stale`, {
    name: 'observation.membership.save',
    input: {
      securityId: pick.securityId,
      groupIds: [groupA.groupId],
      expectedGroups: [{ groupId: groupA.groupId, revision: 1 }, { groupId: groupB.groupId, revision: 0 }],
    },
  })
  assert(
    staleMembership.status === 409 && staleMembership.body?.error?.code === 'state-conflict',
    `${label}：过期组版本的关系保存被拒绝且不盲写`,
  )
  assert((await detail()).groupIds?.length === 2, `${label}：被拒绝的关系保存没有改写现有多组归属`)

  const found = await api(`/dailyscreen/api/search?q=${encodeURIComponent(pick.code)}`)
  assert(
    found.status === 200 && found.body?.items?.[0]?.securityId === pick.securityId && found.body.items[0].observed === true,
    `${label}：按代码查找已导入证券并标注观察关系（${found.body?.items?.[0]?.code}）`,
  )
  const foundByName = await api(`/dailyscreen/api/search?q=${encodeURIComponent(pick.name)}`)
  assert(
    foundByName.body?.items?.some((item) => item.securityId === pick.securityId),
    `${label}：按名称查找同一证券（${pick.name}）`,
  )

  const noted = await invoke({
    name: 'note.create',
    input: { securityId: pick.securityId, body: `观察笔记 ${stamp}\n第二行` },
  })
  assert(noted?.note?.revision === 1, `${label}：观察详情可新增笔记（版本 ${noted?.note?.revision}）`)
  const noteDetail = await detail()
  assert(noteDetail.notes?.[0]?.noteId === noted.note.noteId, `${label}：候选详情读回同一证券的笔记`)
  const staleNote = await execute(`verify-observation-${stamp}-note-stale`, {
    name: 'note.update',
    input: { noteId: noted.note.noteId, body: '过期正文', expectedRevision: 99 },
  })
  assert(staleNote.status === 409 && staleNote.body?.error?.code === 'state-conflict', `${label}：过期笔记版本被拒绝`)
  const edited = await invoke({
    name: 'note.update',
    input: { noteId: noted.note.noteId, body: `观察笔记 ${stamp}\n已编辑`, expectedRevision: 1 },
  })
  assert(edited?.note?.revision === 2, `${label}：按读取版本更新笔记（${edited?.note?.revision}）`)

  const located = await invoke({
    name: 'observation.update',
    input: { groupId: groupA.groupId, sort: 'name', currentSecurityId: pick.securityId, expectedRevision: (await view()).navigationRevision },
  })
  assert(
    located?.state?.groupId === groupA.groupId && located.state.sort === 'name' && located.state.currentSecurityId === pick.securityId,
    `${label}：观察组、排序与当前证券由显式命令保存`,
  )
  await api('/dailyscreen/api/retry', { method: 'POST' })
  const restored = await view()
  assert(
    restored?.state?.groupId === groupA.groupId && restored.state.sort === 'name' && restored.state.currentSecurityId === pick.securityId,
    `${label}：重开 worker 后恢复观察组、排序与当前证券`,
  )

  current = await detail()
  await invoke({
    name: 'candidate.act',
    input: { action: 'reclassify', items: [{ candidateId: pick.securityId, expectedRevision: current.revision }] },
  })
  current = await detail()
  const skipped = await invoke({
    name: 'observation.skip',
    input: { candidateId: pick.securityId, expectedRevision: current.revision },
  })
  assert(skipped?.state === 'skipped' && skipped?.groupIds?.length === 2, `${label}：再次待归类时跳到 skipped 并保留两组关系`)

  current = await detail()
  const partialLeave = await invoke({
    name: 'observation.leave',
    input: {
      candidateId: pick.securityId,
      groupIds: [groupA.groupId],
      expectedRevision: current.revision,
      expectedGroups: await revisions([groupA.groupId, groupB.groupId]),
    },
  })
  assert(
    partialLeave?.state === 'skipped' && partialLeave.groupIds?.includes(groupB.groupId) && !partialLeave.groupIds.includes(groupA.groupId),
    `${label}：已跳过证券可以直接移出部分组并保留其他组`,
  )

  current = await detail()
  const fullLeave = await invoke({
    name: 'observation.leave',
    input: {
      candidateId: pick.securityId,
      groupIds: [groupB.groupId],
      expectedRevision: current.revision,
      expectedGroups: await revisions([groupB.groupId]),
    },
  })
  assert(fullLeave?.state === 'dismissed' && fullLeave.groupIds?.length === 0, `${label}：移出全部组后记为暂不关注`)

  const groupC = (await invoke({ name: 'observation.group.create', input: { name: `保留组C-${stamp}` } })).group
  await invoke({
    name: 'observation.membership.save',
    input: {
      securityId: pick.securityId,
      groupIds: [groupC.groupId],
      expectedGroups: await revisions([groupC.groupId]),
    },
  })
  const beforeDelete = await detail()
  const deleted = await invoke({
    name: 'observation.group.delete',
    input: { groupId: groupA.groupId, expectedRevision: (await groups()).find((group) => group.groupId === groupA.groupId)?.revision ?? 1 },
  })
  assert(deleted?.deleted === groupA.groupId, `${label}：删除观察组只移除该组关系`)
  const afterDelete = await detail()
  assert(
    afterDelete.groupIds?.length === 1 && afterDelete.groupIds.includes(groupC.groupId) &&
      afterDelete.state === beforeDelete.state &&
      afterDelete.notes?.[0]?.noteId === beforeDelete.notes?.[0]?.noteId &&
      afterDelete.sources?.length === beforeDelete.sources?.length &&
      afterDelete.history?.length === beforeDelete.history?.length,
    `${label}：删除组后其他关系、笔记、来源与处理记录仍可读回`,
  )
  await invoke({
    name: 'observation.group.delete',
    input: { groupId: groupC.groupId, expectedRevision: (await groups()).find((group) => group.groupId === groupC.groupId)?.revision ?? 0 },
  })
  assert((await detail()).groupIds?.length === 0, `${label}：全部组删除后证券仍在候选与笔记中可读`)

  // 后续浏览器核对仍以这只候选作为待归类目标：把关系核对结束后的状态恢复到待归类。
  current = await detail()
  if (!['pending', 'later'].includes(current.state)) {
    await invoke({
      name: 'candidate.act',
      input: { action: 'reclassify', items: [{ candidateId: pick.securityId, expectedRevision: current.revision }] },
    })
  }
  assert(['pending', 'later'].includes((await detail()).state), `${label}：观察核对结束后候选回到待归类，供浏览器继续`)

  return { pick, groupId: groupA.groupId, noteId: noted.note.noteId }
}




/**
 * 成果文件渲染器的 Host 侧测试：四种格式都能回读可核对的戳与机器标记。
 *
 * 重点不是“字符串里出现某段文字”，而是把生成结果当成真正的文件来核对：
 * docx 走 ZIP 中央目录解析出 `word/document.xml`，pdf 校验 xref 偏移、`/Length`
 * 与 `startxref` 指向，再从内容流里提取文本；同样输入必须得到同样的字节。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { listLocalResearch, readLocalResearch, storeLocalResearch } from '../src/host/local-research.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  buildOutcomeStamp,
  OUTCOME_EXTENSIONS,
  OUTCOME_MEDIA_TYPES,
  outcomeMarkerLine,
  parseOutcomeMarker,
  type OutcomeFormat,
  type OutcomeStamp,
} from '../src/contracts/outcome.ts'
import {
  extractOutcomeText,
  renderOutcomeFile,
  type OutcomeDocument,
} from '../src/host/outcome-files.ts'

const TITLE = '银行板块资金观察'

/** 正文同时覆盖标题、列表、加粗/行内代码、代码块与需要转义的尖括号文本。 */
const BODY = [
  '## 资金流向',
  '',
  '- 主力净流入 3.2 亿元，连续三日为正',
  '- 北向资金当日净买入',
  '',
  '**风险提示**：`本报告仅供复盘`，不构成投资建议。',
  '',
  '```',
  '指标,数值',
  '净流入,3.2',
  '```',
  '',
  '<script>alert("xss")</script> 这是一段带尖括号的说明。',
  '非 BMP 字符 😀 在 PDF 里应被替换。',
].join('\n')

/** 构造固定戳；格式随目标文件变化，标记里的 format 才能和文件对应。 */
function stampFor(format: OutcomeFormat): OutcomeStamp {
  return buildOutcomeStamp({
    generatedAt: '2026-11-26T04:30:00.000Z',
    format,
    title: TITLE,
    purpose: '复盘当日银行板块资金流向',
    requestedStart: '2026-10-01',
    requestedEnd: '2026-11-25',
    objects: [{
      securityId: '600000.SH',
      code: '600000',
      name: '浦发银行',
      actualStart: '2026-10-09',
      actualEnd: '2026-11-25',
      marketDataAsOf: '2026-11-25',
      targetTradeDate: '2026-11-25',
      upToDate: true,
      source: 'eastmoney',
      adjustLabel: '前复权',
      coverage: { expectedDays: 38, coveredDays: 38, missingDays: 0 },
    }],
  })
}

function documentFor(format: OutcomeFormat, body = BODY): OutcomeDocument {
  return { format, title: TITLE, stamp: stampFor(format), body }
}

/** 断言提取文本里能核对到可见戳与机器标记；四种格式共用。 */
function assertStampContent(text: string, stamp: OutcomeStamp): void {
  assert.ok(text.includes(TITLE), '应包含标题')
  assert.ok(text.includes('生成时间：2026-11-26 12:30:00'), '应包含可读生成时间')
  assert.ok(text.includes('形成缘由：复盘当日银行板块资金流向'), '应包含形成缘由')
  assert.ok(text.includes('分析区间：2026-10-01 至 2026-11-25'), '应包含分析区间')
  assert.ok(text.includes('分析对象：'), '应包含分析对象')
  assert.ok(text.includes('- security:600000.SH 浦发银行（600000）'), '应包含对象身份')
  assert.ok(text.includes('实际采用范围：2026-10-09 至 2026-11-25'), '应包含实际采用范围')
  assert.ok(text.includes('行情数据截至：2026-11-25'), '应包含实际数据截至日')
  assert.ok(text.includes('DailyScreen-Outcome v1 '), '应包含机器标记前缀')
  assert.deepEqual(parseOutcomeMarker(text), stamp, '机器标记必须能原样解析回戳')
}

interface ParsedZipEntry {
  name: string
  data: Buffer
}

/** 解析 store-only ZIP（只依赖中央目录），用来核对 docx 的部件与正文。 */
function parseOutcomeZip(zip: Buffer): ParsedZipEntry[] {
  const end = zip.length - 22
  assert.equal(zip.readUInt32LE(end), 0x06054b50, '缺少 ZIP 结尾目录签名')
  const count = zip.readUInt16LE(end + 10)
  const centralOffset = zip.readUInt32LE(end + 16)
  const entries: ParsedZipEntry[] = []
  let cursor = centralOffset
  for (let index = 0; index < count; index += 1) {
    assert.equal(zip.readUInt32LE(cursor), 0x02014b50, `第 ${index + 1} 个中央目录项签名不对`)
    const method = zip.readUInt16LE(cursor + 10)
    const size = zip.readUInt32LE(cursor + 24)
    const nameLength = zip.readUInt16LE(cursor + 28)
    const extraLength = zip.readUInt16LE(cursor + 30)
    const commentLength = zip.readUInt16LE(cursor + 32)
    const localOffset = zip.readUInt32LE(cursor + 42)
    const name = zip.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    cursor += 46 + nameLength + extraLength + commentLength
    assert.equal(method, 0, `${name} 必须用 store（不压缩）`)
    const localNameLength = zip.readUInt16LE(localOffset + 26)
    const localExtraLength = zip.readUInt16LE(localOffset + 28)
    const start = localOffset + 30 + localNameLength + localExtraLength
    entries.push({ name, data: zip.subarray(start, start + size) })
  }
  return entries
}

/**
 * 核对 PDF 结构：startxref 指向 xref、xref 偏移指向对象头、trailer 引用
 * `/Root`/`/Info`，且每个内容流的 `/Length` 等于实际数据长度。
 */
function assertPdfStructure(source: string): void {
  const startxref = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(source)
  assert.ok(startxref !== null, '必须带 startxref')
  const xrefOffset = Number(startxref[1])
  assert.equal(source.slice(xrefOffset, xrefOffset + 4), 'xref', 'startxref 必须指向 xref 关键字')

  const table = /^xref\s+0 (\d+)\s+([\s\S]*?)trailer/.exec(source.slice(xrefOffset))
  assert.ok(table !== null, 'xref 表必须紧接 trailer')
  const size = Number(table[1])
  const rows = [...(table[2] ?? '').matchAll(/(\d{10}) (\d{5}) ([nf])/g)]
  assert.equal(rows.length, size, 'xref 行数必须与 /Size 一致')
  assert.equal(rows[0]?.[3], 'f', '0 号对象必须是空闲项')
  for (let index = 1; index < size; index += 1) {
    const row = rows[index]
    assert.equal(row?.[3], 'n', `对象 ${index} 必须是有效项`)
    const offset = Number(row?.[1])
    const head = `${index} 0 obj`
    assert.equal(source.slice(offset, offset + head.length), head, `对象 ${index} 的 xref 偏移必须指向对象头`)
  }

  const trailer = /trailer\s*<<\s*([\s\S]*?)>>\s*startxref/.exec(source)
  assert.ok(trailer !== null, 'trailer 必须存在')
  assert.ok((trailer[1] ?? '').includes(`/Size ${size}`), 'trailer 的 /Size 必须与 xref 一致')
  assert.match(trailer[1] ?? '', /\/Root 1 0 R/, 'trailer 必须引用目录对象')
  assert.match(trailer[1] ?? '', /\/Info \d+ 0 R/, 'trailer 必须引用 /Info')

  const streams = [...source.matchAll(/<< \/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/g)]
  assert.ok(streams.length > 0, '至少应有一个内容流')
  for (const stream of streams) {
    assert.equal((stream[2] ?? '').length, Number(stream[1]), '/Length 必须等于流数据长度')
  }
}

test('markdown：标题、戳、标记与正文齐备，文本与字节一致', () => {
  const document = documentFor('markdown')
  const rendered = renderOutcomeFile(document)
  assert.equal(rendered.format, 'markdown')
  assert.equal(rendered.extension, OUTCOME_EXTENSIONS.markdown)
  assert.equal(rendered.mediaType, OUTCOME_MEDIA_TYPES.markdown)
  assert.equal(Buffer.from(rendered.bytes).toString('utf8'), rendered.text)

  const text = rendered.text
  assert.ok(text !== null)
  assert.ok(text.startsWith(`# ${TITLE}\n\n`), '应以一级标题开始')
  assert.ok(text.includes('## 资金流向'), '应保留正文标题')
  assert.ok(text.includes('- 主力净流入 3.2 亿元，连续三日为正'), '应保留列表')
  assert.ok(text.includes('<script>alert("xss")</script>'), 'Markdown 正文原样保留')
  assert.ok(text.endsWith('\n'), '应以换行结尾')
  assertStampContent(text, document.stamp)
})

test('html：完整文档、戳在 header、标记在 footer，正文按安全子集渲染并转义', () => {
  const document = documentFor('html')
  const rendered = renderOutcomeFile(document)
  assert.equal(rendered.extension, OUTCOME_EXTENSIONS.html)
  assert.equal(rendered.mediaType, OUTCOME_MEDIA_TYPES.html)
  const text = rendered.text
  assert.ok(text !== null)

  assert.ok(text.startsWith('<!doctype html>'), '必须以 doctype 开始')
  assert.ok(text.includes('<html lang="zh-CN">'), '必须声明中文文档语言')
  assert.ok(text.includes('<meta charset="utf-8">'), '必须声明 UTF-8')
  assert.ok(text.includes(`<title>${TITLE}</title>`), 'title 元素应包含标题')

  const header = /<header>([\s\S]*?)<\/header>/.exec(text)
  assert.ok(header !== null, '必须有 header')
  assert.ok((header[1] ?? '').includes('生成时间：2026-11-26 12:30:00'), '戳必须放在 header')
  const footer = /<footer>([\s\S]*?)<\/footer>/.exec(text)
  assert.ok(footer !== null, '必须有 footer')
  assert.ok((footer[1] ?? '').includes('DailyScreen-Outcome v1 '), '机器标记必须放在 footer')

  assert.ok(text.includes('<h2>资金流向</h2>'), '标题应渲染成 h2')
  assert.ok(text.includes('<li>主力净流入 3.2 亿元，连续三日为正</li>'), '列表应渲染成 li')
  assert.ok(text.includes('<strong>风险提示</strong>'), '加粗应渲染成 strong')
  assert.ok(text.includes('<code>本报告仅供复盘</code>'), '行内代码应渲染成 code')
  assert.ok(text.includes('<pre><code>'), '代码块应渲染成 pre/code')
  assert.ok(text.includes('指标,数值'), '代码块内容必须保留')
  assert.equal(/<script\b/i.test(text), false, '不得输出 script 标签')
  assert.ok(text.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'), '尖括号文本必须转义')
  assertStampContent(text, document.stamp)
})

test('docx：真实 OOXML、正文转义、提取文本可回读标记且字节确定', () => {
  const document = documentFor('docx')
  const rendered = renderOutcomeFile(document)
  assert.equal(rendered.extension, OUTCOME_EXTENSIONS.docx)
  assert.equal(rendered.mediaType, OUTCOME_MEDIA_TYPES.docx)
  assert.equal(rendered.text, null, '二进制格式不提供 text 字段')
  const bytes = Buffer.from(rendered.bytes)
  assert.equal(bytes.subarray(0, 2).toString('latin1'), 'PK', 'docx 应以 ZIP 签名开始')

  const entries = parseOutcomeZip(bytes)
  assert.deepEqual(
    entries.map((entry) => entry.name),
    ['[Content_Types].xml', '_rels/.rels', 'word/_rels/document.xml.rels', 'word/document.xml', 'word/styles.xml'],
    'OOXML 部件必须按固定顺序写入',
  )
  const documentXml = entries.find((entry) => entry.name === 'word/document.xml')?.data.toString('utf8') ?? ''
  assert.ok(documentXml.startsWith('<?xml '), '正文部件应是 XML')
  assert.ok(documentXml.includes('<w:pStyle w:val="Title"/>'), '标题必须用 Title 样式')
  assert.ok(documentXml.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'), '尖括号文本必须转义')
  assert.equal(documentXml.includes('<script>'), false, '不得输出原始 script 标签')
  assert.ok(
    !/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(documentXml),
    '正文里的 & 必须被转义成实体',
  )

  const extracted = extractOutcomeText('docx', rendered.bytes)
  assert.ok(extracted !== null, 'store-only ZIP 应能提取正文')
  assert.ok(extracted.includes('资金流向'), '应提取到正文标题')
  assert.ok(extracted.includes('主力净流入 3.2 亿元'), '应提取到列表内容')
  assert.ok(extracted.includes('风险提示'), '应提取到加粗内容')
  assertStampContent(extracted, document.stamp)

  const again = renderOutcomeFile(documentFor('docx'))
  assert.ok(Buffer.from(again.bytes).equals(bytes), '同样输入两次渲染必须字节一致')
})

test('pdf：结构自洽（xref/trailer/Length），文本可回读且非 BMP 字符被替换', () => {
  const document = documentFor('pdf')
  const rendered = renderOutcomeFile(document)
  assert.equal(rendered.extension, OUTCOME_EXTENSIONS.pdf)
  assert.equal(rendered.mediaType, OUTCOME_MEDIA_TYPES.pdf)
  assert.equal(rendered.text, null)
  const source = Buffer.from(rendered.bytes).toString('latin1')

  assert.ok(source.startsWith('%PDF-1.4'), '必须以 %PDF-1.4 开始')
  assert.ok(source.trimEnd().endsWith('%%EOF'), '必须以 %%EOF 结束')
  assert.ok(source.includes('/BaseFont /STSong-Light'), '必须引用非嵌入的 STSong-Light')
  assert.ok(source.includes('/Encoding /UniGB-UCS2-H'), '必须用 UniGB-UCS2-H 编码')
  assert.ok(source.includes('/Subtype /CIDFontType0'), '必须有 CIDFontType0 后代字体')
  assert.ok(source.includes('/Registry (Adobe) /Ordering (GB1)'), 'CIDSystemInfo 必须是 Adobe-GB1')
  assertPdfStructure(source)

  const extracted = extractOutcomeText('pdf', rendered.bytes)
  assert.ok(extracted !== null)
  assert.ok(extracted.includes('资金流向'), '应提取到正文标题')
  assert.ok(extracted.includes('主力净流入 3.2 亿元'), '应提取到列表内容')
  assert.equal(extracted.includes('😀'), false, '非 BMP 字符必须替换为 ?')
  assert.ok(extracted.includes('?'), '替换后的占位字符应出现在文本里')
  assertStampContent(extracted, document.stamp)
})

test('pdf：长正文自动分页，多页内容仍能完整回读戳与标记', () => {
  const longBody = [
    ...Array.from(
      { length: 120 },
      (_, index) => `第 ${index + 1} 行：银行板块资金流向的逐行说明，用于触发多页排版。`,
    ),
    '非 BMP 字符 😀 在 PDF 里应被替换。',
  ].join('\n')
  const document = documentFor('pdf', longBody)
  const rendered = renderOutcomeFile(document)
  const source = Buffer.from(rendered.bytes).toString('latin1')

  const pages = /\/Type \/Pages[^>]*\/Count (\d+)/.exec(source)
  assert.ok(pages !== null, '页树必须声明 /Count')
  const count = Number(pages[1])
  assert.ok(count > 1, `长正文应排成多页，实际 /Count = ${count}`)
  assert.equal((source.match(/\/Type \/Page(?!s)/g) ?? []).length, count, '页对象数量必须与 /Count 一致')
  assertPdfStructure(source)

  const extracted = extractOutcomeText('pdf', rendered.bytes)
  assert.ok(extracted !== null)
  assert.ok(extracted.includes('第 120 行'), '末页正文也应能提取')
  assertStampContent(extracted, document.stamp)
})

test('四种格式：渲染后提取文本都能回读标记与可读生成时间', () => {
  const formats: OutcomeFormat[] = ['markdown', 'html', 'docx', 'pdf']
  for (const format of formats) {
    const document = documentFor(format)
    const rendered = renderOutcomeFile(document)
    assert.equal(rendered.extension, OUTCOME_EXTENSIONS[format])
    assert.equal(rendered.mediaType, OUTCOME_MEDIA_TYPES[format])
    const extracted = extractOutcomeText(format, rendered.bytes)
    assert.ok(extracted !== null, `${format} 应能提取文本`)
    assert.deepEqual(parseOutcomeMarker(extracted), document.stamp, `${format} 的机器标记必须原样回读`)
    assert.ok(extracted.includes('2026-11-26 12:30:00'), `${format} 应包含可读生成时间`)
    assert.ok(extracted.includes('形成缘由'), `${format} 应包含形成缘由`)
  }
})

test('损坏或不受支持的内容返回 null', () => {
  assert.equal(extractOutcomeText('docx', Buffer.from('not a zip')), null)
  assert.equal(extractOutcomeText('docx', Buffer.alloc(0)), null)
  assert.equal(extractOutcomeText('pdf', Buffer.from('%PDF-1.4 broken')), null)
  assert.equal(extractOutcomeText('pdf', Buffer.from([0x25, 0x50, 0x44, 0x46])), null)
  assert.equal(extractOutcomeText('html', Buffer.from('plain text')), null)
})

test('本地成果支持四种格式、并发去重和同名不同版本', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ds-archive-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  assert.deepEqual(await listLocalResearch(dir), [])
  for (const format of ['markdown', 'html', 'docx', 'pdf'] as const) {
    const { bytes, extension } = renderOutcomeFile(documentFor(format))
    const save = () => storeLocalResearch(dir, 'report.' + extension, bytes)
    const [first, second] = await Promise.all([save(), save()])
    assert.equal(first.id, second.id)
    const { info, text, bytes: raw } = await readLocalResearch(dir, first.id)
    assert.equal(info.title, TITLE)
    assert.match(text, /资金流向/)
    assert.doesNotMatch(text, /DailyScreen-Outcome v1/)
    assert.deepEqual(raw, Buffer.from(bytes))
  }
  await storeLocalResearch(dir, 'report.md', Buffer.from('# 修订版'))
  assert.equal((await listLocalResearch(dir)).length, 5)
  await assert.rejects(readLocalResearch(dir, '../report.md'))
  await assert.rejects(storeLocalResearch(dir, 'bad.exe', Buffer.from('bad')))
})

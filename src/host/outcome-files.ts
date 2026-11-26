/**
 * 普通成果文件渲染器（工单 02，ADR 0006）：把标题、戳、机器标记与 Markdown 正文
 * 渲染成四种可交付的普通文件，并提供校验用的文本提取。
 *
 * 设计取舍：
 * - 只用 Node 内置能力与 `host/zip.ts`，不引第三方库；渲染不读系统时钟，同样输入
 *   得到同样字节。
 * - docx 是 store-only OOXML 包：`[Content_Types].xml`、`_rels/.rels`、
 *   `word/_rels/document.xml.rels`、`word/document.xml`、`word/styles.xml` 固定顺序
 *   写入，ZIP 时间戳固定。
 * - pdf 用非嵌入的 `/STSong-Light` + `/UniGB-UCS2-H`，文本只写 UTF-16BE 十六进制；
 *   打开时依赖阅读器自带的 CJK 字体替换（Acrobat/Chrome/SumatraPDF 一般都有）。
 *   正文按估算宽换行、必要时分页；机器标记行整体排版、字号自适应，保证一段 BT/ET
 *   文本块内就能完整回读。
 * - 提取用于“保存后回读校验”：markdown/html 直接 UTF-8 解码；docx 解析
 *   store-only ZIP 的中央目录；pdf 按 `BT`/`ET` 文本块合并——块内是同一逻辑行
 *   （视宽换行），块间是换行。
 *
 * @module host/outcome-files
 */

import {
  OUTCOME_EXTENSIONS,
  OUTCOME_MEDIA_TYPES,
  outcomeMarkerLine,
  outcomeStampText,
  type OutcomeFormat,
  type OutcomeStamp,
} from '../contracts/outcome.ts'
import { buildZip } from './zip.ts'

/** 待渲染的一份成果文件内容。 */
export interface OutcomeDocument {
  format: OutcomeFormat
  title: string
  stamp: OutcomeStamp
  /** Markdown 风格的正文；渲染器只理解一小部分安全子集。 */
  body: string
}

/** 渲染后的普通文件。 */
export interface RenderedOutcomeFile {
  format: OutcomeFormat
  /** 不带点的扩展名。 */
  extension: string
  mediaType: string
  bytes: Uint8Array
  /** markdown/html 的 UTF-8 文本；二进制格式为 null。 */
  text: string | null
}

/** 空白标题的占位，避免生成空标题文件。 */
const FALLBACK_TITLE = '未命名成果'

// ---------------------------------------------------------------------------
// 通用文本工具
// ---------------------------------------------------------------------------

/** 标题压成一行：页标题、Word 标题、PDF 标题都只需一行。 */
function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

/** 成果标题（空标题退回占位）。 */
function outcomeTitle(title: string): string {
  const line = oneLine(title)
  return line === '' ? FALLBACK_TITLE : line
}

/** 去掉 HTML 特殊字符；文本节点与属性都能用。 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** XML 1.0 不允许的控制字符直接丢掉，避免写出打不开的 docx。 */
function sanitizeXmlText(value: string): string {
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
}

/** 去掉正文里的行内 Markdown 记号，只留给人看的文字。 */
function stripInlineMarkdown(value: string): string {
  return value
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
}

/** 解析出的正文块；四种格式共用同一份切分结果。 */
type OutcomeBlock =
  | { kind: 'heading'; level: 1 | 2 | 3; text: string }
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'list'; items: string[] }
  | { kind: 'code'; lines: string[] }
  | { kind: 'blank' }

/**
 * 把 Markdown 风格正文切成块：标题（#..###### 只保留前三层）、段落、`-` 列表、
 * ``` 代码块与空行。解析失败的行按普通段落处理，绝不让渲染抛错。
 */
function parseOutcomeBlocks(body: string): OutcomeBlock[] {
  const blocks: OutcomeBlock[] = []
  let paragraph: string[] = []
  let list: string[] = []
  let code: string[] | null = null

  const flushParagraph = (): void => {
    if (paragraph.length === 0) return
    blocks.push({ kind: 'paragraph', lines: paragraph })
    paragraph = []
  }
  const flushList = (): void => {
    if (list.length === 0) return
    blocks.push({ kind: 'list', items: list })
    list = []
  }
  const flush = (): void => {
    flushParagraph()
    flushList()
  }

  for (const rawLine of body.replace(/\r\n?/g, '\n').split('\n')) {
    const line = rawLine.replace(/[ \t]+$/, '')
    if (code !== null) {
      if (/^\s*```/.test(line)) {
        blocks.push({ kind: 'code', lines: code })
        code = null
      } else {
        code.push(line)
      }
      continue
    }
    if (/^\s*```/.test(line)) {
      flush()
      code = []
      continue
    }
    if (line.trim() === '') {
      flush()
      if (blocks[blocks.length - 1]?.kind !== 'blank') blocks.push({ kind: 'blank' })
      continue
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading !== null) {
      flush()
      blocks.push({
        kind: 'heading',
        level: Math.min(heading[1]?.length ?? 1, 3) as 1 | 2 | 3,
        text: (heading[2] ?? '').trim(),
      })
      continue
    }
    const item = /^\s*[-*+]\s+(.*)$/.exec(line)
    if (item !== null) {
      flushParagraph()
      list.push((item[1] ?? '').trim())
      continue
    }
    flushList()
    paragraph.push(line)
  }
  if (code !== null) blocks.push({ kind: 'code', lines: code })
  flush()
  return blocks
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

/**
 * 渲染 Markdown 成果：标题、戳、机器标记、正文，保证以换行结尾。
 * @param document - 待渲染成果。
 * @param stampText - `outcomeStampText` 的可见戳文本。
 * @param marker - `outcomeMarkerLine` 的机器标记行。
 */
function renderMarkdown(document: OutcomeDocument, stampText: string, marker: string): string {
  const body = document.body.replace(/\r\n?/g, '\n').replace(/\s+$/, '')
  const parts: string[] = [`# ${outcomeTitle(document.title)}`, '', stampText, '', marker]
  if (body !== '') parts.push('', body)
  return `${parts.join('\n')}\n`
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

/** 行内 Markdown 子集：先转义，再把 `code` 与 **bold** 变成标签。 */
function renderHtmlInline(text: string): string {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
}

/** 正文块 → HTML 片段；代码块只转义、不做行内处理。 */
function renderHtmlBlocks(blocks: readonly OutcomeBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    switch (block.kind) {
      case 'heading':
        parts.push(`<h${block.level}>${renderHtmlInline(block.text)}</h${block.level}>`)
        break
      case 'paragraph':
        parts.push(`<p>${block.lines.map(renderHtmlInline).join('<br>')}</p>`)
        break
      case 'list':
        parts.push(`<ul>${block.items.map((item) => `<li>${renderHtmlInline(item)}</li>`).join('')}</ul>`)
        break
      case 'code':
        parts.push(`<pre><code>${escapeHtml(block.lines.join('\n'))}</code></pre>`)
        break
      case 'blank':
        break
    }
  }
  return parts.join('\n')
}

/**
 * 渲染完整 HTML 文档：戳放 `<header>`，机器标记放 `<footer>`，正文走安全子集。
 * 不引用任何外部资源，也不产生 `<script>`。
 */
function renderHtml(document: OutcomeDocument, stampText: string, marker: string): string {
  const title = outcomeTitle(document.title)
  const body = renderHtmlBlocks(parseOutcomeBlocks(document.body))
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    `<title>${escapeHtml(title)}</title>`,
    '<style>'
      + 'body{font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;'
      + 'max-width:52rem;margin:2rem auto;padding:0 1rem;line-height:1.7;color:#222}'
      + 'header pre,footer pre{white-space:pre-wrap;font-size:.8rem;color:#555}'
      + 'code{background:#f3f3f3;padding:0 .2em}'
      + '</style>',
    '</head>',
    '<body>',
    '<header>',
    `<pre class="dailyscreen-stamp">${escapeHtml(stampText)}</pre>`,
    '</header>',
    '<main>',
    body,
    '</main>',
    '<footer>',
    `<pre class="dailyscreen-marker">${escapeHtml(marker)}</pre>`,
    '</footer>',
    '</body>',
    '</html>',
    '',
  ].join('\n')
}

// ---------------------------------------------------------------------------
// DOCX（OOXML，store-only ZIP）
// ---------------------------------------------------------------------------

const DOCX_XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
const DOCX_NAMESPACE = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'

/** 与 XML 契约一致的转义；正文里的 `<script>` 等文本不会变成标签。 */
function escapeXmlText(value: string): string {
  return sanitizeXmlText(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** 一个段落；空段落写成 `<w:p/>`，带样式的空段落也保留 pPr。 */
function docxParagraph(text: string, style?: string): string {
  const escaped = escapeXmlText(text)
  if (escaped === '' && style === undefined) return '<w:p/>'
  const properties = style === undefined ? '' : `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>`
  const run = escaped === '' ? '' : `<w:r><w:t xml:space="preserve">${escaped}</w:t></w:r>`
  return `<w:p>${properties}${run}</w:p>`
}

const DOCX_CONTENT_TYPES = [
  DOCX_XML_DECLARATION,
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
  '<Default Extension="xml" ContentType="application/xml"/>',
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
  '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>',
  '</Types>',
  '',
].join('\n')

const DOCX_RELATIONSHIPS = [
  DOCX_XML_DECLARATION,
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>',
  '</Relationships>',
  '',
].join('\n')

/** 正文部件到样式部件的关系；缺了它，Word 会忽略标题/小标题样式。 */
const DOCX_DOCUMENT_RELATIONSHIPS = [
  DOCX_XML_DECLARATION,
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
  '</Relationships>',
  '',
].join('\n')

const DOCX_STYLES = [
  DOCX_XML_DECLARATION,
  `<w:styles xmlns:w="${DOCX_NAMESPACE}">`,
  '<w:docDefaults>',
  '<w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="宋体"/>'
    + '<w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr></w:rPrDefault>',
  '<w:pPrDefault><w:pPr><w:spacing w:after="120"/></w:pPr></w:pPrDefault>',
  '</w:docDefaults>',
  '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>',
  '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/>'
    + '<w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="240"/></w:pPr>'
    + '<w:rPr><w:sz w:val="48"/><w:szCs w:val="48"/><w:b/></w:rPr></w:style>',
  '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>'
    + '<w:next w:val="Normal"/><w:qFormat/><w:rPr><w:sz w:val="32"/><w:szCs w:val="32"/><w:b/></w:rPr></w:style>',
  '<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/>'
    + '<w:next w:val="Normal"/><w:qFormat/><w:rPr><w:sz w:val="28"/><w:szCs w:val="28"/><w:b/></w:rPr></w:style>',
  '<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/>'
    + '<w:next w:val="Normal"/><w:qFormat/><w:rPr><w:sz w:val="24"/><w:szCs w:val="24"/><w:b/></w:rPr></w:style>',
  '<w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/>'
    + '<w:rPr><w:rFonts w:ascii="Courier New" w:hAnsi="Courier New" w:eastAsia="Courier New"/>'
    + '<w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:style>',
  '</w:styles>',
  '',
].join('\n')

const DOCX_SECTION_PROPERTIES = '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
  + '<w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" '
  + 'w:header="851" w:footer="992" w:gutter="0"/></w:sectPr>'

/**
 * 渲染 docx：标题用 Title 样式，戳逐行成段，正文按块成段，标记单独一段。
 * @returns 固定顺序、固定时间戳的 store-only ZIP 字节。
 */
function renderDocx(document: OutcomeDocument, stampText: string, marker: string): Buffer {
  const paragraphs: string[] = [
    docxParagraph(outcomeTitle(document.title), 'Title'),
    docxParagraph(''),
  ]
  for (const line of stampText.split('\n')) paragraphs.push(docxParagraph(line))
  paragraphs.push(docxParagraph(''), docxParagraph(marker), docxParagraph(''))
  for (const block of parseOutcomeBlocks(document.body)) {
    switch (block.kind) {
      case 'heading':
        paragraphs.push(docxParagraph(stripInlineMarkdown(block.text), `Heading${block.level}`))
        break
      case 'paragraph':
        for (const line of block.lines) paragraphs.push(docxParagraph(stripInlineMarkdown(line)))
        break
      case 'list':
        for (const item of block.items) paragraphs.push(docxParagraph(`- ${stripInlineMarkdown(item)}`))
        break
      case 'code':
        for (const line of block.lines) paragraphs.push(docxParagraph(line, 'Code'))
        break
      case 'blank':
        paragraphs.push(docxParagraph(''))
        break
    }
  }
  const documentXml = [
    DOCX_XML_DECLARATION,
    `<w:document xmlns:w="${DOCX_NAMESPACE}">`,
    '<w:body>',
    paragraphs.join(''),
    DOCX_SECTION_PROPERTIES,
    '</w:body>',
    '</w:document>',
    '',
  ].join('\n')
  return buildZip([
    { name: '[Content_Types].xml', data: Buffer.from(DOCX_CONTENT_TYPES, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(DOCX_RELATIONSHIPS, 'utf8') },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(DOCX_DOCUMENT_RELATIONSHIPS, 'utf8') },
    { name: 'word/document.xml', data: Buffer.from(documentXml, 'utf8') },
    { name: 'word/styles.xml', data: Buffer.from(DOCX_STYLES, 'utf8') },
  ])
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

const PDF_PAGE_WIDTH = 595
const PDF_PAGE_HEIGHT = 842
const PDF_MARGIN_LEFT = 56
const PDF_MARGIN_RIGHT = 56
const PDF_MARGIN_TOP = 60
const PDF_MARGIN_BOTTOM = 60
const PDF_CONTENT_WIDTH = PDF_PAGE_WIDTH - PDF_MARGIN_LEFT - PDF_MARGIN_RIGHT
const PDF_PAGE_HEIGHT_AVAILABLE = PDF_PAGE_HEIGHT - PDF_MARGIN_TOP - PDF_MARGIN_BOTTOM
const PDF_LINE_HEIGHT = 1.55
const PDF_FONT_RESOURCE = 'F1'
const PDF_TITLE_SIZE = 17
const PDF_STAMP_SIZE = 9
const PDF_BODY_SIZE = 10.5
const PDF_CODE_SIZE = 9
const PDF_MARKER_MAX_SIZE = 7
const PDF_HEADING_SIZES: Record<1 | 2 | 3, number> = { 1: 15, 2: 12.5, 3: 11.5 }
const PDF_PRODUCER = 'DailyScreen DSH Plugin'
const PDF_CREATOR = 'DailyScreen'

/** 一行 PDF 文本：逻辑行 + 字号，换行在排版阶段按估算宽切开。 */
interface PdfTextLine {
  text: string
  size: number
}

/** 排版后的一行：同一逻辑行可能拆成多个视觉段（BT 块内用 `Td` 另起一行）。 */
interface PdfPlacedLine {
  size: number
  segments: string[]
}

/** 宽字符按 1em，ASCII 按 0.5em 估算。 */
function isWideCodePoint(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f)
    || (code >= 0x2e80 && code <= 0x303e)
    || (code >= 0x3041 && code <= 0x33ff)
    || (code >= 0x3400 && code <= 0x4dbf)
    || (code >= 0x4e00 && code <= 0x9fff)
    || (code >= 0xa000 && code <= 0xa4cf)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe30 && code <= 0xfe4f)
    || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6)
  )
}

/** 把非 BMP（含落单代理）与不可见控制字符处理成 UCS-2 能表达的样子。 */
function toUcs2Text(value: string): string {
  let output = ''
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (code > 0xffff || (code >= 0xd800 && code <= 0xdfff)) {
      output += '?'
    } else if (code < 0x20 && code !== 0x09) {
      output += ' '
    } else {
      output += char
    }
  }
  return output
}

/** UTF-16BE 十六进制文本；UniGB-UCS2-H 的 2 字节码直接对应 UCS-2 码值。 */
function utf16BeHex(value: string): string {
  const text = toUcs2Text(value)
  const buffer = Buffer.alloc(text.length * 2)
  for (let index = 0; index < text.length; index += 1) {
    buffer.writeUInt16BE(text.charCodeAt(index), index * 2)
  }
  return buffer.toString('hex').toUpperCase()
}

/** 按估算宽度把一行切成多个视觉段；空行保留一个空段以占位。 */
function wrapPdfText(value: string, size: number): string[] {
  const text = toUcs2Text(value)
  if (text === '') return ['']
  const segments: string[] = []
  let current = ''
  let width = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    const charWidth = (isWideCodePoint(code) ? 1 : 0.5) * size
    if (width + charWidth > PDF_CONTENT_WIDTH && current !== '') {
      segments.push(current)
      current = ''
      width = 0
    }
    current += char
    width += charWidth
  }
  if (current !== '') segments.push(current)
  return segments.length === 0 ? [''] : segments
}

/** 机器标记字号自适应，尽量让整行标记落在同一页的同一 BT 块里。 */
function markerFontSize(marker: string): number {
  const targetHeight = PDF_PAGE_HEIGHT_AVAILABLE * 0.92
  const length = Math.max(1, [...marker].length)
  const size = Math.sqrt((2 * PDF_CONTENT_WIDTH * targetHeight) / (PDF_LINE_HEIGHT * length))
  return Math.min(PDF_MARKER_MAX_SIZE, Math.max(3, size))
}

/** 把成果排成逻辑行序列（标题、戳、标记、正文）。 */
function pdfLogicalLines(
  document: OutcomeDocument,
  stampText: string,
  marker: string,
): PdfTextLine[] {
  const lines: PdfTextLine[] = []
  const pushBlank = (): void => {
    lines.push({ text: '', size: PDF_BODY_SIZE })
  }
  lines.push({ text: outcomeTitle(document.title), size: PDF_TITLE_SIZE })
  pushBlank()
  for (const line of stampText.split('\n')) lines.push({ text: line, size: PDF_STAMP_SIZE })
  pushBlank()
  lines.push({ text: marker, size: markerFontSize(marker) })
  pushBlank()
  for (const block of parseOutcomeBlocks(document.body)) {
    switch (block.kind) {
      case 'heading':
        lines.push({ text: stripInlineMarkdown(block.text), size: PDF_HEADING_SIZES[block.level] })
        pushBlank()
        break
      case 'paragraph':
        for (const line of block.lines) lines.push({ text: stripInlineMarkdown(line), size: PDF_BODY_SIZE })
        break
      case 'list':
        for (const item of block.items) lines.push({ text: `- ${stripInlineMarkdown(item)}`, size: PDF_BODY_SIZE })
        break
      case 'code':
        for (const line of block.lines) lines.push({ text: line, size: PDF_CODE_SIZE })
        break
      case 'blank':
        pushBlank()
        break
    }
  }
  return lines
}

/** 分页：整行优先；只有比整页还高的行才跨页拆段。 */
function paginatePdf(lines: readonly PdfTextLine[]): PdfPlacedLine[][] {
  const pages: PdfPlacedLine[][] = []
  let page: PdfPlacedLine[] = []
  let y = PDF_PAGE_HEIGHT - PDF_MARGIN_TOP
  for (const line of lines) {
    const segments = wrapPdfText(line.text, line.size)
    const leading = line.size * PDF_LINE_HEIGHT
    if (page.length > 0 && y - leading * segments.length < PDF_MARGIN_BOTTOM) {
      pages.push(page)
      page = []
      y = PDF_PAGE_HEIGHT - PDF_MARGIN_TOP
    }
    let remaining = segments
    while (remaining.length > 0) {
      const fit = Math.max(1, Math.floor((y - PDF_MARGIN_BOTTOM) / leading))
      const chunk = remaining.slice(0, fit)
      page.push({ size: line.size, segments: chunk })
      y -= chunk.length * leading
      remaining = remaining.slice(chunk.length)
      if (remaining.length > 0) {
        pages.push(page)
        page = []
        y = PDF_PAGE_HEIGHT - PDF_MARGIN_TOP
      }
    }
  }
  if (page.length > 0 || pages.length === 0) pages.push(page)
  return pages
}

/** PDF 实数：最多两位小数，去掉多余的 0。 */
function formatPdfNumber(value: number): string {
  return String(Number(value.toFixed(2)))
}

/** 一页内容流：每个逻辑行一个 `BT`/`ET` 块，块内换行用 `Td`。 */
function renderPdfPage(page: readonly PdfPlacedLine[]): string {
  const parts: string[] = []
  let y = PDF_PAGE_HEIGHT - PDF_MARGIN_TOP
  for (const line of page) {
    const leading = line.size * PDF_LINE_HEIGHT
    if (line.segments.join('') !== '') {
      parts.push('BT')
      parts.push(`/${PDF_FONT_RESOURCE} ${formatPdfNumber(line.size)} Tf`)
      parts.push(`1 0 0 1 ${formatPdfNumber(PDF_MARGIN_LEFT)} ${formatPdfNumber(y)} Tm`)
      line.segments.forEach((segment, index) => {
        if (index > 0) parts.push(`0 ${formatPdfNumber(-leading)} Td`)
        parts.push(`<${utf16BeHex(segment)}> Tj`)
      })
      parts.push('ET')
    }
    y -= leading * line.segments.length
  }
  return parts.join('\n')
}

/**
 * 组装 PDF 1.4：目录、页树、页对象、字体三元组、Info、内容流。
 * xref 偏移按实际字节位置计算，trailer 引用 `/Info` 与 `/Root`。
 */
function renderPdf(document: OutcomeDocument, stampText: string, marker: string): Buffer {
  const pages = paginatePdf(pdfLogicalLines(document, stampText, marker))
  const pageCount = pages.length
  const firstPageObject = 3
  const fontObject = firstPageObject + pageCount
  const cidFontObject = fontObject + 1
  const descriptorObject = cidFontObject + 1
  const infoObject = descriptorObject + 1
  const firstContentObject = infoObject + 1
  const totalObjects = firstContentObject + pageCount - 1

  const objects: string[] = new Array<string>(totalObjects).fill('')
  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>'
  const kids = Array.from({ length: pageCount }, (_, index) => `${firstPageObject + index} 0 R`).join(' ')
  objects[1] = `<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`
  const contents = pages.map((page) => renderPdfPage(page))
  for (let index = 0; index < pageCount; index += 1) {
    objects[firstPageObject - 1 + index] = '<< /Type /Page /Parent 2 0 R '
      + `/MediaBox [0 0 ${PDF_PAGE_WIDTH} ${PDF_PAGE_HEIGHT}] `
      + `/Resources << /Font << /${PDF_FONT_RESOURCE} ${fontObject} 0 R >> >> `
      + `/Contents ${firstContentObject + index} 0 R >>`
  }
  objects[fontObject - 1] = '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light '
    + `/Encoding /UniGB-UCS2-H /DescendantFonts [${cidFontObject} 0 R] >>`
  objects[cidFontObject - 1] = '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light '
    + '/CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> '
    + `/FontDescriptor ${descriptorObject} 0 R /DW 1000 >>`
  objects[descriptorObject - 1] = '<< /Type /FontDescriptor /FontName /STSong-Light /Flags 4 '
    + '/FontBBox [-25 -254 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 '
    + '/CapHeight 880 /StemV 93 >>'
  objects[infoObject - 1] = `<< /Title <FEFF${utf16BeHex(outcomeTitle(document.title))}> `
    + `/Producer (${PDF_PRODUCER}) /Creator (${PDF_CREATOR}) >>`
  for (let index = 0; index < pageCount; index += 1) {
    const content = contents[index] ?? ''
    objects[firstContentObject - 1 + index] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`
  }
  if (objects.some((body) => body === '')) throw new Error('PDF 对象没有填满')

  let output = '%PDF-1.4\n%\u00E2\u00E3\u00CF\u00D3\n'
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets.push(output.length)
    output += `${index + 1} 0 obj\n${body}\nendobj\n`
  })
  const xrefOffset = output.length
  let xref = `xref\n0 ${totalObjects + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) xref += `${String(offset).padStart(10, '0')} 00000 n \n`
  output += xref
  output += `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R /Info ${infoObject} 0 R >>`
    + `\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(output, 'latin1')
}

// ---------------------------------------------------------------------------
// 文本提取（保存后回读校验）
// ---------------------------------------------------------------------------

/** UTF-16BE 字节 → 字符串；顺带丢掉可能存在的 BOM。 */
function decodeUtf16Be(buffer: Buffer): string {
  let text = ''
  for (let index = 0; index + 1 < buffer.length; index += 2) {
    text += String.fromCharCode(buffer.readUInt16BE(index))
  }
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/** PDF 十六进制字符串（UTF-16BE）。 */
function decodeHexText(hex: string): string {
  const compact = hex.replace(/\s+/g, '')
  if (compact.length === 0 || compact.length % 4 !== 0) return ''
  return decodeUtf16Be(Buffer.from(compact, 'hex'))
}

/** PDF 字面字符串（仅支持我们可能写出的转义）。 */
function decodeLiteralText(literal: string): string {
  const bytes: number[] = []
  for (let index = 0; index < literal.length; index += 1) {
    const char = literal[index] ?? ''
    if (char !== '\\') {
      bytes.push(char.charCodeAt(0) & 0xff)
      continue
    }
    const next = literal[index + 1] ?? ''
    index += 1
    if (next === 'n') bytes.push(0x0a)
    else if (next === 'r') bytes.push(0x0d)
    else if (next === 't') bytes.push(0x09)
    else if (next === 'b') bytes.push(0x08)
    else if (next === 'f') bytes.push(0x0c)
    else if (/[0-7]/.test(next)) {
      const octal = literal.slice(index, index + 3)
      const digits = /^[0-7]{1,3}/.exec(octal)?.[0] ?? ''
      bytes.push(Number.parseInt(digits, 8) & 0xff)
      index += digits.length - 1
    } else bytes.push(next.charCodeAt(0) & 0xff)
  }
  return decodeUtf16Be(Buffer.from(bytes))
}

/** 从一个内容流里按 BT/ET 块取文本：块内拼接，块间由调用方加换行。 */
function pdfTextBlocks(stream: string): string[] {
  const blocks: string[] = []
  const blockPattern = /\bBT\b([\s\S]*?)\bET\b/g
  let block: RegExpExecArray | null
  while ((block = blockPattern.exec(stream)) !== null) {
    const body = block[1] ?? ''
    let text = ''
    const tokenPattern = /<([0-9A-Fa-f\s]*)>\s*Tj|\(((?:\\.|[^\\()])*)\)\s*Tj/g
    let token: RegExpExecArray | null
    while ((token = tokenPattern.exec(body)) !== null) {
      if (token[1] !== undefined) text += decodeHexText(token[1])
      else text += decodeLiteralText(token[2] ?? '')
    }
    if (text !== '') blocks.push(text)
  }
  return blocks
}

/** 提取 PDF 文本：按 `/Length` 切内容流，逐页按文本块顺序合并。 */
function extractPdfText(bytes: Buffer): string | null {
  if (bytes.length < 8) return null
  const source = bytes.toString('latin1')
  if (!source.startsWith('%PDF-')) return null
  const blocks: string[] = []
  const streamPattern = /<<\s*\/Length\s+(\d+)\s*>>\s*stream\r?\n/g
  let match: RegExpExecArray | null
  while ((match = streamPattern.exec(source)) !== null) {
    const length = Number(match[1])
    const start = match.index + match[0].length
    if (!Number.isFinite(length) || start + length > source.length) return null
    for (const text of pdfTextBlocks(source.slice(start, start + length))) blocks.push(text)
  }
  if (blocks.length === 0) return null
  return blocks.join('\n')
}

/** XML 实体解码（含数字实体）。 */
function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (entity) => {
    const body = /^&(.+);$/.exec(entity)?.[1] ?? ''
    if (body === 'amp') return '&'
    if (body === 'lt') return '<'
    if (body === 'gt') return '>'
    if (body === 'quot') return '"'
    if (body === 'apos') return "'"
    const code = body.startsWith('#x')
      ? Number.parseInt(body.slice(2), 16)
      : Number.parseInt(body.slice(1), 10)
    if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return entity
    return String.fromCodePoint(code)
  })
}

/** `word/document.xml` → 段落文本：去标签、解实体、段落之间换行。 */
function xmlToText(xml: string): string {
  const withBreaks = xml
    .replace(/<\?xml[^>]*\?>/g, '')
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
  const plain = decodeXmlEntities(withBreaks.replace(/<[^>]*>/g, ''))
  return plain
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
}

/** 从 store-only ZIP 的中央目录读一个条目的原始字节；不认识的格式返回 null。 */
function readStoredZipEntry(zip: Buffer, wanted: string): Buffer | null {
  if (zip.length < 22 || zip.readUInt32LE(0) !== 0x04034b50) return null
  let end = zip.length - 22
  const minimum = Math.max(0, zip.length - 22 - 0xffff)
  for (; end >= minimum; end -= 1) {
    if (zip.readUInt32LE(end) === 0x06054b50) break
  }
  if (end < minimum) return null
  const count = zip.readUInt16LE(end + 10)
  const centralOffset = zip.readUInt32LE(end + 16)
  let cursor = centralOffset
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > zip.length || zip.readUInt32LE(cursor) !== 0x02014b50) return null
    const method = zip.readUInt16LE(cursor + 10)
    const compressedSize = zip.readUInt32LE(cursor + 20)
    const size = zip.readUInt32LE(cursor + 24)
    const nameLength = zip.readUInt16LE(cursor + 28)
    const extraLength = zip.readUInt16LE(cursor + 30)
    const commentLength = zip.readUInt16LE(cursor + 32)
    const localOffset = zip.readUInt32LE(cursor + 42)
    const name = zip.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    cursor += 46 + nameLength + extraLength + commentLength
    if (name !== wanted) continue
    if (method !== 0 || size !== compressedSize) return null
    if (localOffset + 30 > zip.length || zip.readUInt32LE(localOffset) !== 0x04034b50) return null
    const localNameLength = zip.readUInt16LE(localOffset + 26)
    const localExtraLength = zip.readUInt16LE(localOffset + 28)
    const start = localOffset + 30 + localNameLength + localExtraLength
    if (start + size > zip.length) return null
    return zip.subarray(start, start + size)
  }
  return null
}

/** 提取 docx 文本；不是 store-only ZIP 或没有正文部件时返回 null。 */
function extractDocxText(bytes: Buffer): string | null {
  try {
    const documentXml = readStoredZipEntry(bytes, 'word/document.xml')
    if (documentXml === null) return null
    return xmlToText(documentXml.toString('utf8'))
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// 对外接口
// ---------------------------------------------------------------------------

/**
 * 把一份成果渲染成指定格式的普通文件。
 * @param document - 标题、戳、正文与目标格式。
 * @returns 字节、扩展名、媒体类型与可读文本（二进制格式为 null）。
 */
export function renderOutcomeFile(document: OutcomeDocument): RenderedOutcomeFile {
  const stampText = outcomeStampText(document.stamp)
  const marker = outcomeMarkerLine(document.stamp)
  switch (document.format) {
    case 'markdown': {
      const text = renderMarkdown(document, stampText, marker)
      return {
        format: 'markdown',
        extension: OUTCOME_EXTENSIONS.markdown,
        mediaType: OUTCOME_MEDIA_TYPES.markdown,
        bytes: Buffer.from(text, 'utf8'),
        text,
      }
    }
    case 'html': {
      const text = renderHtml(document, stampText, marker)
      return {
        format: 'html',
        extension: OUTCOME_EXTENSIONS.html,
        mediaType: OUTCOME_MEDIA_TYPES.html,
        bytes: Buffer.from(text, 'utf8'),
        text,
      }
    }
    case 'docx':
      return {
        format: 'docx',
        extension: OUTCOME_EXTENSIONS.docx,
        mediaType: OUTCOME_MEDIA_TYPES.docx,
        bytes: renderDocx(document, stampText, marker),
        text: null,
      }
    case 'pdf':
      return {
        format: 'pdf',
        extension: OUTCOME_EXTENSIONS.pdf,
        mediaType: OUTCOME_MEDIA_TYPES.pdf,
        bytes: renderPdf(document, stampText, marker),
        text: null,
      }
  }
  throw new Error(`不支持的成果格式：${String(document.format)}`)
}

/**
 * 从一份成果文件里提取可核对文本（保存后回读用）。
 * markdown/html 是原文本身；docx/pdf 只返回文字，不含版式。
 * @param format - 文件格式。
 * @param bytes - 文件字节。
 * @returns 提取出的文本；损坏或不受支持的内容返回 null。
 */
export function extractOutcomeText(format: OutcomeFormat, bytes: Uint8Array): string | null {
  const buffer = Buffer.from(bytes)
  switch (format) {
    case 'markdown':
      return buffer.toString('utf8')
    case 'html': {
      const text = buffer.toString('utf8')
      return /<html\b/i.test(text) && /<!doctype\s+html/i.test(text) ? text : null
    }
    case 'docx':
      return extractDocxText(buffer)
    case 'pdf':
      return extractPdfText(buffer)
  }
  return null
}

/**
 * 普通成果文件的元数据契约（工单 02，ADR 0006）。
 *
 * 正式成果是 DSH 工作区里的普通文件，不再登记结构化成果。DailyScreen 只负责
 * **准备并校验**可核对的信息：可读的生成时间与时区、稳定业务对象与实际采用范围、
 * 形成缘由，以及涉及行情时的实际数据截至日。正文与版式由会话按任务决定。
 *
 * 本文件只放纯函数与类型：Host 的 `dailyscreen_outcome` 工具、格式渲染器和测试
 * 共用同一份戳文本与机器标记，避免“保存时一处、校验时另一处”。
 *
 * @module contracts/outcome
 */

/** 正式成果支持的四种普通文件格式。 */
export type OutcomeFormat = 'markdown' | 'html' | 'docx' | 'pdf'

/** 全部格式（顺序即界面/提示里的列举顺序）。 */
export const OUTCOME_FORMATS: readonly OutcomeFormat[] = ['markdown', 'html', 'docx', 'pdf']

/** 格式 → 扩展名（不含点）。 */
export const OUTCOME_EXTENSIONS: Record<OutcomeFormat, string> = {
  markdown: 'md',
  html: 'html',
  docx: 'docx',
  pdf: 'pdf',
}

/** 格式 → 媒体类型。 */
export const OUTCOME_MEDIA_TYPES: Record<OutcomeFormat, string> = {
  markdown: 'text/markdown; charset=utf-8',
  html: 'text/html; charset=utf-8',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pdf: 'application/pdf',
}

/** 一次成果最多记录的对象数；超过时要求拆成多份，不静默截断。 */
export const MAX_OUTCOME_OBJECTS = 50

/** 单份成果正文上限（字符）；工具参数本身也有宿主限制。 */
export const MAX_OUTCOME_BODY = 60_000

/** 形成缘由上限。 */
export const MAX_OUTCOME_PURPOSE = 1_000

/** 标题上限。 */
export const MAX_OUTCOME_TITLE = 200

/** 机器标记版本；解析只接受这一版。 */
export const OUTCOME_MARKER_VERSION = 1

/** 机器标记前缀：所有格式里都以一行普通 ASCII 文本出现，便于校验与人工识别。 */
export const OUTCOME_MARKER_PREFIX = 'DailyScreen-Outcome'

/** 成果默认保存目录（相对会话工作目录）。 */
export const OUTCOME_DEFAULT_DIRECTORY = 'dailyscreen/outcomes'

/** 业务时区：日期口径与可读时间统一用北京时间。 */
export const OUTCOME_TIMEZONE = 'Asia/Shanghai'

/** 业务时区的固定偏移（北京无夏令时）。 */
export const OUTCOME_TIMEZONE_OFFSET = 'UTC+08:00'

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000

/** 一个稳定业务对象在成果里留下的戳。 */
export interface OutcomeObjectStamp {
  kind: 'security'
  /** 含交易所的稳定身份，如 `600000.SH`。 */
  securityId: string
  code: string
  name: string
  /** 调用方声明的分析区间。 */
  requestedStart: string
  requestedEnd: string
  /** 该区间内实际保存行情的第一天/最后一天；无行情时为 null。 */
  actualStart: string | null
  actualEnd: string | null
  /** 该对象实际行情数据截至日；无行情时为 null。 */
  marketDataAsOf: string | null
  /** Market 当前目标交易日（用于解释是否已更新）。 */
  targetTradeDate: string | null
  upToDate: boolean
  source: string | null
  adjustLabel: string | null
  coverage: { expectedDays: number; coveredDays: number; missingDays: number } | null
  /** 该对象在区间内缺行情时的可读说明。 */
  reason: string | null
}

/** 一份正式成果的固定元数据。 */
export interface OutcomeStamp {
  version: number
  /** ISO 时间戳（UTC），机器可核对。 */
  generatedAt: string
  /** 北京时间的可读形式 `YYYY-MM-DD HH:mm:ss`。 */
  generatedAtBeijing: string
  timezone: string
  timezoneOffset: string
  format: OutcomeFormat
  title: string
  /** 形成缘由：为什么保存这份成果。 */
  purpose: string
  requestedStart: string
  requestedEnd: string
  /** 全体对象中最早的行情数据截至日；无行情时为 null。 */
  marketDataAsOf: string | null
  objects: OutcomeObjectStamp[]
}

/** 构造戳时的单个对象输入。 */
export interface OutcomeObjectInput {
  securityId: string
  code: string
  name: string
  actualStart: string | null
  actualEnd: string | null
  marketDataAsOf: string | null
  targetTradeDate: string | null
  upToDate: boolean
  source: string | null
  adjustLabel: string | null
  coverage: { expectedDays: number; coveredDays: number; missingDays: number } | null
  reason?: string | null
}

/** 构造戳的总输入。 */
export interface OutcomeStampInput {
  generatedAt: string
  format: OutcomeFormat
  title: string
  purpose: string
  requestedStart: string
  requestedEnd: string
  objects: OutcomeObjectInput[]
}

/** 校验结论：缺了哪些必需信息，以及逐项核对结果。 */
export interface OutcomeValidationResult {
  valid: boolean
  /** 缺失项的稳定标识；为空表示全部通过。 */
  missing: string[]
  checks: Record<string, boolean>
  /** 保存后校验失败时可执行的下一步；通过时不带。 */
  nextStep?: string
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

/** 判断是否是 `YYYY-MM-DD` 且是真实日期。 */
export function isOutcomeDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

/** 判断是否是合法证券身份（代码.交易所，保留前导零）。 */
export function isOutcomeSecurityId(value: unknown): value is string {
  return typeof value === 'string' && /^\d{6}\.(SH|SZ|BJ)$/.test(value)
}

/** 把 ISO 时间转成北京时间的可读字段；无效时间返回 null。 */
export function beijingTimeParts(iso: string): { dateTime: string; offset: string } | null {
  const parsed = Date.parse(iso)
  if (Number.isNaN(parsed)) return null
  const shifted = new Date(parsed + BEIJING_OFFSET_MS)
  const pad = (value: number): string => String(value).padStart(2, '0')
  const dateTime = [
    shifted.getUTCFullYear(),
    '-',
    pad(shifted.getUTCMonth() + 1),
    '-',
    pad(shifted.getUTCDate()),
    ' ',
    pad(shifted.getUTCHours()),
    ':',
    pad(shifted.getUTCMinutes()),
    ':',
    pad(shifted.getUTCSeconds()),
  ].join('')
  return { dateTime, offset: OUTCOME_TIMEZONE_OFFSET }
}

/**
 * 构造固定戳。`marketDataAsOf` 取全体对象中最早的实际截至日：一份成果里只要有一只
 * 股票的行情停在更早的日期，就不该把整份成果标成更新的数据。
 * @param input - 生成时间、格式、理由、区间与对象戳。
 * @returns 可直接渲染与序列化的戳。
 */
export function buildOutcomeStamp(input: OutcomeStampInput): OutcomeStamp {
  const time = beijingTimeParts(input.generatedAt)
  if (time === null) throw new Error(`无法识别的生成时间：${input.generatedAt}`)
  const dates = input.objects
    .map((object) => object.marketDataAsOf)
    .filter((value): value is string => value !== null && value !== '')
    .sort()
  return {
    version: OUTCOME_MARKER_VERSION,
    generatedAt: input.generatedAt,
    generatedAtBeijing: time.dateTime,
    timezone: OUTCOME_TIMEZONE,
    timezoneOffset: time.offset,
    format: input.format,
    title: input.title,
    purpose: input.purpose,
    requestedStart: input.requestedStart,
    requestedEnd: input.requestedEnd,
    marketDataAsOf: dates[0] ?? null,
    objects: input.objects.map((object) => ({
      kind: 'security',
      securityId: object.securityId,
      code: object.code,
      name: object.name,
      requestedStart: input.requestedStart,
      requestedEnd: input.requestedEnd,
      actualStart: object.actualStart,
      actualEnd: object.actualEnd,
      marketDataAsOf: object.marketDataAsOf,
      targetTradeDate: object.targetTradeDate,
      upToDate: object.upToDate,
      source: object.source,
      adjustLabel: object.adjustLabel,
      coverage: object.coverage,
      reason: object.reason ?? null,
    })),
  }
}

function coverageText(object: OutcomeObjectStamp): string {
  if (object.marketDataAsOf === null) return '行情数据截至：无已保存行情'
  const source = object.source === null || object.source === '' ? '' : `；来源 ${object.source}`
  const adjust = object.adjustLabel === null || object.adjustLabel === '' ? '' : `；${object.adjustLabel}`
  const freshness = object.upToDate ? '；已是最新' : '；尚未更新到目标交易日'
  const missing = object.coverage !== null && object.coverage.missingDays > 0
    ? `；区间缺少 ${object.coverage.missingDays} 个交易日`
    : ''
  return `行情数据截至：${object.marketDataAsOf}${adjust}${source}${freshness}${missing}`
}

/** 生成人读的戳正文（Markdown/HTML/Word/PDF 共用同一组文字）。 */
export function outcomeStampText(stamp: OutcomeStamp): string {
  const lines: string[] = [
    'DailyScreen 分析成果',
    `生成时间：${stamp.generatedAtBeijing}（${stamp.timezone}，${stamp.timezoneOffset}）`,
    `形成缘由：${stamp.purpose}`,
    `分析区间：${stamp.requestedStart} 至 ${stamp.requestedEnd}`,
    '分析对象：',
  ]
  for (const object of stamp.objects) {
    lines.push(`- ${object.kind}:${object.securityId} ${object.name}（${object.code}）`)
    const range = object.actualStart === null || object.actualEnd === null
      ? '实际采用范围：无已保存行情'
      : `实际采用范围：${object.actualStart} 至 ${object.actualEnd}`
    lines.push(`  ${range}`)
    lines.push(`  ${coverageText(object)}`)
    if (object.reason !== null && object.reason !== '') lines.push(`  说明：${object.reason}`)
  }
  if (stamp.objects.length > 1) {
    const noData = stamp.objects.filter((object) => object.marketDataAsOf === null).length
    lines.push(
      stamp.marketDataAsOf === null
        ? '整体行情数据截至：无已保存行情'
        : `整体行情数据截至：${stamp.marketDataAsOf}（取对象中最早的实际截至日）`
          + (noData > 0 ? `；其中 ${noData} 个对象在本次区间内没有已保存行情` : ''),
    )
  }
  return lines.join('\n')
}

/** 机器可读标记行：普通 ASCII 文本，四种格式都原样携带。 */
export function outcomeMarkerLine(stamp: OutcomeStamp): string {
  const payload = JSON.stringify(stamp)
  const encoded = Buffer.from(payload, 'utf8').toString('base64')
  return `${OUTCOME_MARKER_PREFIX} v${stamp.version} ${encoded}`
}

/** 从一段已提取的文本里解析机器标记；找不到或损坏时返回 null。 */
export function parseOutcomeMarker(text: string): OutcomeStamp | null {
  const match = new RegExp(`${OUTCOME_MARKER_PREFIX} v(\\d+)\\s+([A-Za-z0-9+/=]+)`).exec(text)
  if (match === null || Number(match[1]) !== OUTCOME_MARKER_VERSION) return null
  try {
    const decoded = new TextDecoder().decode(Uint8Array.from(atob(match[2] ?? ''), (byte) => byte.charCodeAt(0)))
    const parsed: unknown = JSON.parse(decoded)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const stamp = parsed as OutcomeStamp
    if (stamp.version !== OUTCOME_MARKER_VERSION || !Array.isArray(stamp.objects)) return null
    return stamp
  } catch {
    return null
  }
}

/**
 * 校验一份戳的必需内容。调用方负责先从文件里读到戳与可见正文；
 * 这里只核对字段本身，返回稳定缺失项供模型修正后重试。
 * @param stamp - 解析出的戳；不可解析时传 null。
 * @param expectedFormat - 期望的文件格式；省略时按戳里的格式。
 */
export function validateOutcomeStamp(
  stamp: OutcomeStamp | null,
  expectedFormat?: OutcomeFormat,
): OutcomeValidationResult {
  const missing: string[] = []
  const checks: Record<string, boolean> = {}
  const stampOk = stamp !== null && stamp.version === OUTCOME_MARKER_VERSION
  checks.stamp = stampOk
  if (!stampOk) {
    missing.push('stamp')
    return { valid: false, missing, checks }
  }
  const time = beijingTimeParts(stamp.generatedAt)
  checks.generatedAt = time !== null
  if (!checks.generatedAt) missing.push('generatedAt')
  checks.generatedAtReadable = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(stamp.generatedAtBeijing)
  if (!checks.generatedAtReadable) missing.push('generatedAtReadable')
  checks.timezone = stamp.timezone === OUTCOME_TIMEZONE && stamp.timezoneOffset === OUTCOME_TIMEZONE_OFFSET
  if (!checks.timezone) missing.push('timezone')
  checks.format = expectedFormat === undefined || stamp.format === expectedFormat
  if (!checks.format) missing.push('format')
  checks.title = typeof stamp.title === 'string' && stamp.title.trim() !== ''
  if (!checks.title) missing.push('title')
  checks.purpose = typeof stamp.purpose === 'string' && stamp.purpose.trim() !== ''
  if (!checks.purpose) missing.push('purpose')
  checks.requestedRange = isOutcomeDate(stamp.requestedStart)
    && isOutcomeDate(stamp.requestedEnd)
    && stamp.requestedStart <= stamp.requestedEnd
  if (!checks.requestedRange) missing.push('requestedRange')
  checks.objects = Array.isArray(stamp.objects) && stamp.objects.length > 0
  if (!checks.objects) missing.push('objects')
  if (checks.objects) {
    checks.objectIdentity = stamp.objects.every((object) => (
      isOutcomeSecurityId(object.securityId)
      && typeof object.code === 'string'
      && object.code === object.securityId.slice(0, 6)
      && typeof object.name === 'string'
    ))
    if (!checks.objectIdentity) missing.push('objectIdentity')
    checks.objectRequestedRange = stamp.objects.every((object) => (
      object.requestedStart === stamp.requestedStart && object.requestedEnd === stamp.requestedEnd
    ))
    if (!checks.objectRequestedRange) missing.push('objectRequestedRange')
    checks.actualRange = stamp.objects.every((object) => {
      if (object.actualStart === null && object.actualEnd === null) {
        return object.marketDataAsOf === null
      }
      if (
        !isOutcomeDate(object.actualStart)
        || !isOutcomeDate(object.actualEnd)
        || object.actualStart > object.actualEnd
      ) {
        return false
      }
      // 实际采用范围必须落在请求区间内；截至日必须正好是该对象的实际末日，不能
      // 用全历史最新日冒充本次分析采用的数据。
      return checks.requestedRange === true
        && object.actualStart >= stamp.requestedStart
        && object.actualEnd <= stamp.requestedEnd
        && object.marketDataAsOf === object.actualEnd
    })
    if (!checks.actualRange) missing.push('actualRange')
  }
  const asOfs = stamp.objects
    .map((object) => object.marketDataAsOf)
    .filter((value): value is string => value !== null)
  const overallAsOf = stamp.marketDataAsOf
  checks.marketDataAsOf = overallAsOf === null
    ? asOfs.length === 0
    : checks.requestedRange === true
      && isOutcomeDate(overallAsOf)
      && overallAsOf >= stamp.requestedStart
      && overallAsOf <= stamp.requestedEnd
      && asOfs.length > 0
      && overallAsOf === [...asOfs].sort()[0]
  if (!checks.marketDataAsOf) missing.push('marketDataAsOf')
  const parsed = Object.values(checks).every(Boolean)
  return { valid: parsed && missing.length === 0, missing, checks }
}

/** 从标题生成稳定的文件名词干：去掉路径与通配符，保留可读中文。 */
export function outcomeSlug(title: string, limit = 40): string {
  const normalized = title
    .normalize('NFKC')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
  if (normalized === '') return 'outcome'
  return [...normalized].slice(0, limit).join('')
}

/** 默认文件名：`dailyscreen-<北京时间>-<标题>.<扩展名>`。 */
export function buildOutcomeFileName(
  title: string,
  format: OutcomeFormat,
  generatedAt: string,
): string {
  const time = beijingTimeParts(generatedAt)
  const stamp = time === null
    ? 'time-unknown'
    : time.dateTime.replace(/[-:]/g, '').replace(' ', '-')
  return `dailyscreen-${stamp}-${outcomeSlug(title)}.${OUTCOME_EXTENSIONS[format]}`
}

/** 从文件扩展名判断格式；不支持的扩展名返回 null。 */
export function outcomeFormatOfPath(path: string): OutcomeFormat | null {
  const match = /\.([A-Za-z0-9]+)$/.exec(path)
  if (match === null) return null
  const extension = match[1]?.toLowerCase()
  const found = OUTCOME_FORMATS.find((format) => OUTCOME_EXTENSIONS[format] === extension)
  return found ?? null
}

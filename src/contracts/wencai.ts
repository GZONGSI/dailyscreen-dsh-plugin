/**
 * 问财选股结果交接的共享契约。
 *
 * 两种页面承载（Web 用户浏览器里的页面助手、Desktop 插件自有租约 guest）都产出
 * 同一份“当前查询的完整代码集合”，再交给导入草稿或 TXT。这里只放两端都要遵守的
 * 协议形状、上限与少量纯函数；页面读取实现分别留在各自的 Adapter 里。
 *
 * 关键规则：
 * - 只收股票代码，保留前导零；名称、行情等字段不进入交接数据。
 * - 完整性必须由“声明总数 == 实际去重代码数 == 实际读取页数所覆盖的结果”共同证明，
 *   不把当前可见行或重新查询的结果冒充完整结果。
 * - 读取结果只在插件界面里流转；草稿/候选仍由既有导入命令识别、去重和发布。
 * @module contracts/wencai
 */

/** 问财结果页来源；页面助手只在这个来源上工作。 */
export const WENCAI_ORIGIN = 'https://www.iwencai.com'

/** 结果页地址前缀；`w` 是用户当前查询的问句。 */
export const WENCAI_RESULT_PREFIX = `${WENCAI_ORIGIN}/screener/result?querytype=stock&w=`

/** 交接数据的来源标签（写入 `import.handoff.receive` 的 `source`）。 */
export const WENCAI_SOURCE_LABEL = '问财结果'

/** 页面助手包在插件 API 下的路径（相对 `API_PREFIX`）。 */
export const WENCAI_ASSISTANT_BASE = '/wencai/assistant'

/** 页面助手包描述：下载入口与文件清单。 */
export interface WencaiAssistantDescriptor {
  version: string
  files: { name: string; size: number }[]
  zip: { filename: string; bytes: number }
  /** 安装/加载的下一步说明。 */
  nextStep: string
}

/** 页面助手消息的命名空间。 */
export const WENCAI_ASSISTANT_KIND = 'dailyscreen-wencai'

/** 页面助手协议版本；两端不匹配时说明下一步而不是勉强读取。 */
export const WENCAI_ASSISTANT_PROTOCOL = 3

/** 一次读取最多交接的代码数；与 Python 的 `MAX_CODE_LINES` 一致。 */
export const WENCAI_MAX_CODES = 5000

/** 读取分页的安全上限；超过就明确报告未读取完整，不静默截断。 */
export const WENCAI_MAX_PAGES = 200

/** 单页等待时间。 */
export const WENCAI_PAGE_TIMEOUT_MS = 20_000

/** 整次读取的等待上限。 */
export const WENCAI_READ_TIMEOUT_MS = 6 * 60_000

/** 长时间没有进度时提前给出可解释的失败，而不是一直等到整次超时。 */
export const WENCAI_STALL_TIMEOUT_MS = 90_000

/** Web 页面打开后等待页面助手报到的时间。 */
export const WENCAI_CONNECT_TIMEOUT_MS = 8_000

/** 页面助手在 Wencai 页面上看到的状态。 */
export interface WencaiPageProbe {
  /** `login`：需要登录；`results`：当前已是结果页；`loading`：页面还没准备好；`other`：其他页面。 */
  state: 'login' | 'results' | 'loading' | 'other'
  href: string
  title: string
  /** 当前结果页的查询问句；非结果页为 null。 */
  query: string | null
  /** 页面声明的结果总数；读不到时为 null（不能当作零结果）。 */
  declaredTotal: number | null
  /** 面向用户的补充说明（例如为什么要登录、页面哪里不符合预期）。 */
  message: string | null
}

/** 读取进度；两端都按同一形状展示。 */
export interface WencaiReadProgress {
  phase: 'starting' | 'reading' | 'verifying' | 'restoring' | 'done' | 'failed'
  /** 已读完的页码（从 1 起）；还没开始时为 0。 */
  page: number
  totalPages: number | null
  /** 已收集的去重代码数。 */
  codes: number
  declaredTotal: number | null
  message: string | null
}

/** 一次完整读取的结果；完整性由 `complete` + `reason` 表达。 */
export interface WencaiReadResult {
  query: string | null
  declaredTotal: number | null
  /** 保留前导零的代码，按页面顺序去重。 */
  codes: string[]
  pagesRead: number
  complete: boolean
  /** 不完整时说明具体差在哪；完整时为 null。 */
  reason: string | null
  loginRequired: boolean
  /** 读取结束时尽力恢复到的页码；没恢复时为 null。 */
  restoredPage: number | null
  readAt: string
}

/** 页面助手 → 插件。 */
export type WencaiAssistantOutbound =
  | { kind: typeof WENCAI_ASSISTANT_KIND; type: 'approval-required'; protocol: number }
  | {
    kind: typeof WENCAI_ASSISTANT_KIND
    type: 'hello'
    protocol: number
    version: string
    probe: WencaiPageProbe
  }
  | {
    kind: typeof WENCAI_ASSISTANT_KIND
    type: 'pong'
    protocol: number
    version: string
    probe: WencaiPageProbe
  }
  | {
    kind: typeof WENCAI_ASSISTANT_KIND
    type: 'progress'
    protocol: number
    requestId: string
    progress: WencaiReadProgress
  }
  | {
    kind: typeof WENCAI_ASSISTANT_KIND
    type: 'result'
    protocol: number
    requestId: string
    result: WencaiReadResult
  }
  | {
    kind: typeof WENCAI_ASSISTANT_KIND
    type: 'error'
    protocol: number
    requestId: string
    message: string
  }

/** 插件 → 页面助手。 */
export type WencaiAssistantInbound =
  | { type: 'connect' | 'ping' }
  | { type: 'read' | 'cancel'; requestId: string }

/** 页面承载 Adapter 的最小接口；Web 与 Desktop 各自实现，界面只认这一份。 */
export interface WencaiCarrier {
  /** 当前承载是否可用（Desktop 需要公开 guest 桥；Web 需要 window 环境）。 */
  readonly available: boolean
  /** 打开承载并加载结果页；`query` 为空时打开问财首页/结果入口。 */
  open(query: string): Promise<void>
  /** 页面当前状态；承载不可用或页面未就绪时返回 null。 */
  probe(): Promise<WencaiPageProbe | null>
  /** 读取当前结果页的完整代码集合；进度通过回调报告。 */
  read(onProgress: (progress: WencaiReadProgress) => void): Promise<WencaiReadResult>
  /** 释放页面、监听与连接；可重复调用。 */
  release(): Promise<void>
}

/** 页面助手连接状态（界面显示用）。 */
export type WencaiConnectionState = 'unavailable' | 'idle' | 'opening' | 'waiting' | 'approval' | 'connected' | 'missing' | 'reading' | 'done' | 'failed'

/** 一次读取后界面保留的结果。 */
export interface WencaiHandoffSnapshot {
  result: WencaiReadResult
  /** 交接登记后的回执说明；还没交给导入页时为 null。 */
  handoffNotice: string | null
  /** TXT 保存结果说明；还没保存时为 null。 */
  fileNotice: string | null
}

/** 消息只允许来自助手运行的问财来源。 */
export function isWencaiOrigin(origin: string): boolean {
  return origin === WENCAI_ORIGIN
}

/**
 * 解析页面助手发来的消息。只接受本协议、受支持的版本和完整形状；
 * 结构不完整时返回 null，绝不把半份数据当结果。
 */
export function parseWencaiAssistantMessage(data: unknown): WencaiAssistantOutbound | null {
  if (typeof data !== 'object' || data === null) return null
  const value = data as Record<string, unknown>
  if (value.kind !== WENCAI_ASSISTANT_KIND) return null
  if (typeof value.protocol !== 'number' || value.protocol !== WENCAI_ASSISTANT_PROTOCOL) return null
  if (value.type === 'approval-required') {
    return { kind: WENCAI_ASSISTANT_KIND, type: value.type, protocol: value.protocol }
  }
  if (value.type === 'hello' || value.type === 'pong') {
    if (typeof value.version !== 'string' || value.version === '') return null
    const probe = parseProbe(value.probe)
    if (probe === null) return null
    return { kind: WENCAI_ASSISTANT_KIND, type: value.type, protocol: value.protocol, version: value.version, probe }
  }
  if (value.type === 'progress') {
    if (typeof value.requestId !== 'string' || value.requestId === '') return null
    const progress = parseProgress(value.progress)
    if (progress === null) return null
    return { kind: WENCAI_ASSISTANT_KIND, type: 'progress', protocol: value.protocol, requestId: value.requestId, progress }
  }
  if (value.type === 'result') {
    if (typeof value.requestId !== 'string' || value.requestId === '') return null
    const result = parseReadResult(value.result)
    if (result === null) return null
    return { kind: WENCAI_ASSISTANT_KIND, type: 'result', protocol: value.protocol, requestId: value.requestId, result }
  }
  if (value.type === 'error') {
    if (typeof value.requestId !== 'string' || typeof value.message !== 'string') return null
    return { kind: WENCAI_ASSISTANT_KIND, type: 'error', protocol: value.protocol, requestId: value.requestId, message: value.message }
  }
  return null
}

export function parseProbe(value: unknown): WencaiPageProbe | null {
  if (typeof value !== 'object' || value === null) return null
  const probe = value as Record<string, unknown>
  if (probe.state !== 'login' && probe.state !== 'results' && probe.state !== 'loading' && probe.state !== 'other') return null
  if (typeof probe.href !== 'string' || typeof probe.title !== 'string') return null
  if (probe.query !== null && typeof probe.query !== 'string') return null
  if (probe.declaredTotal !== null && (typeof probe.declaredTotal !== 'number' || !Number.isInteger(probe.declaredTotal) || probe.declaredTotal < 0)) return null
  if (probe.message !== null && typeof probe.message !== 'string') return null
  return {
    state: probe.state,
    href: probe.href,
    title: probe.title,
    query: probe.query,
    declaredTotal: probe.declaredTotal,
    message: probe.message,
  }
}

export function parseProgress(value: unknown): WencaiReadProgress | null {
  if (typeof value !== 'object' || value === null) return null
  const progress = value as Record<string, unknown>
  if (progress.phase !== 'starting' && progress.phase !== 'reading' && progress.phase !== 'verifying'
    && progress.phase !== 'restoring' && progress.phase !== 'done' && progress.phase !== 'failed') return null
  if (typeof progress.page !== 'number' || typeof progress.codes !== 'number') return null
  if (progress.totalPages !== null && typeof progress.totalPages !== 'number') return null
  if (progress.declaredTotal !== null && typeof progress.declaredTotal !== 'number') return null
  if (progress.message !== null && typeof progress.message !== 'string') return null
  return {
    phase: progress.phase,
    page: progress.page,
    totalPages: progress.totalPages as number | null,
    codes: progress.codes,
    declaredTotal: progress.declaredTotal as number | null,
    message: progress.message as string | null,
  }
}

export function parseReadResult(value: unknown): WencaiReadResult | null {
  if (typeof value !== 'object' || value === null) return null
  const result = value as Record<string, unknown>
  if (!Array.isArray(result.codes) || typeof result.complete !== 'boolean') return null
  if (typeof result.pagesRead !== 'number' || typeof result.loginRequired !== 'boolean') return null
  if (result.query !== null && typeof result.query !== 'string') return null
  if (result.declaredTotal !== null && (typeof result.declaredTotal !== 'number'
    || !Number.isInteger(result.declaredTotal) || result.declaredTotal < 0)) return null
  if (result.reason !== null && typeof result.reason !== 'string') return null
  if (result.restoredPage !== null && typeof result.restoredPage !== 'number') return null
  if (typeof result.readAt !== 'string') return null
  const codes = result.codes.length === 0 && !result.complete ? [] : normalizeWencaiCodes(result.codes)
  if (codes === null) return null
  return {
    query: result.query,
    declaredTotal: result.declaredTotal,
    codes,
    pagesRead: result.pagesRead,
    complete: result.complete,
    reason: result.reason,
    loginRequired: result.loginRequired,
    restoredPage: result.restoredPage,
    readAt: result.readAt,
  }
}

/**
 * 规范化交接代码：只保留 6 位数字代码（字符串，前导零原样保留），
 * 去空白、去重、保持首次出现顺序。出现无法识别的内容时返回 null，
 * 由调用方明确报告“这次读取的数据不能交接”，不静默丢弃。
 */
export function normalizeWencaiCodes(codes: readonly unknown[]): string[] | null {
  if (!Array.isArray(codes) || codes.length === 0 || codes.length > WENCAI_MAX_CODES) return null
  const result: string[] = []
  const seen = new Set<string>()
  for (const raw of codes) {
    if (typeof raw !== 'string') return null
    const code = raw.trim()
    if (code === '') continue
    if (!/^\d{6}$/.test(code)) return null
    if (seen.has(code)) continue
    seen.add(code)
    result.push(code)
  }
  return result.length === 0 ? null : result
}

/** 完整性判定：声明总数、去重代码数与读取页数必须互相印证。 */
export function isWencaiReadComplete(result: WencaiReadResult): boolean {
  return result.complete &&
    !result.loginRequired &&
    result.codes.length > 0 &&
    result.codes.length <= WENCAI_MAX_CODES &&
    result.declaredTotal !== null &&
    result.codes.length === result.declaredTotal &&
    result.pagesRead > 0
}

/** 根据问句构造结果页地址；空问句打开问财结果入口。 */
export function buildWencaiReadUrl(query: string): string {
  const trimmed = query.trim()
  return trimmed === '' ? `${WENCAI_ORIGIN}/screener/result?querytype=stock` : `${WENCAI_RESULT_PREFIX}${encodeURIComponent(trimmed)}`
}

/** TXT 正文：每行一个代码，末尾换行；保留前导零。 */
export function buildWencaiTxt(codes: readonly string[]): string {
  return `${codes.join('\n')}\n`
}

/** TXT 文件名：用问句做可辨认前缀，过滤 Windows 保留字符并限制长度。 */
export function wencaiTxtName(query: string | null, now: Date): string {
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`
  const cleaned = (query ?? '').trim().replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  return cleaned === '' ? `wencai-codes-${stamp}.txt` : `wencai-${cleaned}-${stamp}.txt`
}

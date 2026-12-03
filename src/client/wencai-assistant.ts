/**
 * Web 端问财页面承载：在浏览器标签页打开问财，由用户安装的页面助手读结果。
 *
 * 普通页面的 JS 读不到跨域窗口的 DOM，因此这里只负责窗口生命周期与消息协议：
 * - 工作台发起连接，助手在用户确认来源后报到（hello）；
 * - 读取时插件发 `read`，助手回 progress/result/error；
 * - 只接受来自自己打开的窗口、且 origin 属于问财的消息。
 *
 * 切换或停用时 `release()` 只解除连接与监听，不关闭用户正在看的问财标签页；
 * 再次打开会优先复用仍然存活的窗口并重新握手。
 * @module client/wencai-assistant
 */

import {
  buildWencaiReadUrl,
  isWencaiOrigin,
  parseWencaiAssistantMessage,
  WENCAI_ASSISTANT_KIND,
  WENCAI_ASSISTANT_PROTOCOL,
  WENCAI_CONNECT_TIMEOUT_MS,
  WENCAI_ORIGIN,
  WENCAI_READ_TIMEOUT_MS,
  WENCAI_STALL_TIMEOUT_MS,
  type WencaiAssistantInbound,
  type WencaiAssistantOutbound,
  type WencaiCarrier,
  type WencaiConnectionState,
  type WencaiPageProbe,
  type WencaiReadProgress,
  type WencaiReadResult,
} from '../contracts/wencai.ts'

/** 打开问财用的窗口名；重复打开时浏览器会复用同名窗口。 */
const WINDOW_NAME = 'dailyscreen-wencai'

/** 新标签页导航完成后才能收到连接请求。 */
const CONNECT_INTERVAL_MS = 400

/** 探测连接的超时。 */
const PROBE_TIMEOUT_MS = 4_000

export interface WencaiAssistantCarrierOptions {
  /** 连接/断开/等待等状态变化。 */
  onState?: (state: WencaiConnectionState, message: string | null) => void
  /** 打开的窗口或助手返回的页面状态。 */
  onProbe?: (probe: WencaiPageProbe | null) => void
  /** 当前宿主浏览器窗口；测试可注入。 */
  browser?: Window & typeof globalThis
}

interface PendingRead {
  requestId: string
  resolve: (result: WencaiReadResult) => void
  reject: (error: Error) => void
  onProgress: (progress: WencaiReadProgress) => void
  timer: ReturnType<typeof setTimeout>
  stallTimer: ReturnType<typeof setTimeout>
}

function failure(message: string): Error {
  return new Error(message)
}

/** Web 端“打开问财并读取”的页面承载。 */
export class WebWencaiCarrier implements WencaiCarrier {
  readonly available: boolean
  readonly #browser: Window & typeof globalThis
  readonly #options: WencaiAssistantCarrierOptions
  #target: Window | null = null
  #lastUrl: string | null = null
  #state: WencaiConnectionState = 'idle'
  #probe: WencaiPageProbe | null = null
  #pending: PendingRead | null = null
  #connectTimer: ReturnType<typeof setTimeout> | null = null
  #connectRetry: ReturnType<typeof setInterval> | null = null
  #watch: ReturnType<typeof setInterval> | null = null
  #listening = false
  #version: string | null = null
  #lastMessage: string | null = null
  /** 每次 hello/pong 递增；probe() 用它判断收到的是不是这次 ping 的新状态。 */
  #probeSeq = 0
  /** 固定引用，释放时能精确移除同一个监听。 */
  readonly #onMessage = (event: MessageEvent): void => {
    if (!event.isTrusted) return
    if (this.#target === null || event.source !== this.#target) return
    if (!isWencaiOrigin(event.origin)) return
    const message = parseWencaiAssistantMessage(event.data)
    if (message === null) return
    this.#handle(message)
  }

  constructor(options: WencaiAssistantCarrierOptions = {}) {
    this.#options = options
    this.#browser = options.browser ?? window
    this.available = typeof this.#browser?.open === 'function'
  }

  /** 当前连接状态（界面显示用）。 */
  get state(): WencaiConnectionState {
    return this.#state
  }

  /** 页面助手版本；没连接时为 null。 */
  get assistantVersion(): string | null {
    return this.#version
  }

  /** 打开的窗口是否仍然存在。 */
  get windowOpen(): boolean {
    return this.#target !== null && this.#target.closed !== true
  }

  /** 最近一次打开/导航到的地址；窗口关闭后仍保留，用 `windowOpen` 判断是否还有效。 */
  get currentUrl(): string | null {
    return this.#lastUrl
  }

  /**
   * 打开/复用问财结果页。已有窗口存活时：同一个地址只重新握手，
   * 换了问句则让同一个命名窗口导航到新结果页（不另开标签）。
   */
  async open(query: string): Promise<void> {
    if (!this.available) throw failure('当前环境不能打开问财页面。')
    this.#attachListener()
    const url = buildWencaiReadUrl(query)
    const existing = this.#target
    if (existing !== null && existing.closed !== true) {
      if (this.#lastUrl === url) {
        this.#setState('waiting', '正在重新连接已打开的问财页面…')
        this.#armConnectTimer()
        this.#startClosureWatch()
        return
      }
      this.#setState('opening', '正在让已打开的问财页面转到新的结果页…')
      const navigated = this.#browser.open(url, WINDOW_NAME)
      if (navigated === null) {
        const message = '浏览器拦截了问财标签页的跳转。请允许工作台打开弹出窗口，再重试。'
        this.#setState('failed', message)
        throw failure(message)
      }
      this.#target = navigated
      this.#lastUrl = url
      this.#probe = null
      this.#armConnectTimer()
      return
    }
    this.#setState('opening', '正在打开问财结果页…')
    const opened = this.#browser.open(url, WINDOW_NAME)
    if (opened === null) {
      const message = '浏览器拦截了问财标签页。请允许工作台打开弹出窗口，再点「连接」。'
      this.#setState('failed', message)
      throw failure(message)
    }
    this.#target = opened
    this.#lastUrl = url
    this.#probe = null
    this.#version = null
    this.#armConnectTimer()
    this.#startClosureWatch()
  }

  /** 页面助手是否已连接并能响应 ping。 */
  async probe(): Promise<WencaiPageProbe | null> {
    if (!this.windowOpen) return null
    this.#attachListener()
    const before = this.#probeSeq
    this.#startClosureWatch()
    this.#post({ type: 'ping' })
    const deadline = Date.now() + PROBE_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (this.#probeSeq !== before) return this.#probe
      if (!this.windowOpen || this.#state === 'missing' || this.#state === 'failed') return null
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    return this.#probe
  }

  /** 让页面助手读取当前结果页的完整代码集合。 */
  async read(onProgress: (progress: WencaiReadProgress) => void): Promise<WencaiReadResult> {
    if (!this.windowOpen) throw failure('问财窗口已经关闭，请重新打开后再读取。')
    if (this.#pending !== null) throw failure('已经有一次读取在进行中，请等它结束。')
    this.#attachListener()
    const requestId = crypto.randomUUID()
    this.#setState('reading', '页面助手正在读取当前结果的所有分页…')
    return new Promise<WencaiReadResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.#pending
        this.#pending = null
        if (pending !== null) {
          this.#post({ type: 'cancel', requestId: pending.requestId })
          clearTimeout(pending.stallTimer)
        }
        this.#setState('failed', '读取超时：页面可能还在翻页或已经跳走。请回到结果页后重试。')
        reject(failure('读取超时：没有在限定时间内拿到完整结果。'))
      }, WENCAI_READ_TIMEOUT_MS)
      const stallTimer = setTimeout(() => this.#stall(), WENCAI_STALL_TIMEOUT_MS)
      this.#pending = { requestId, resolve, reject, onProgress, timer, stallTimer }
      this.#post({ type: 'read', requestId })
    })
  }

  /** 解除监听与连接；不关闭用户正在看的问财标签页。 */
  async release(): Promise<void> {
    this.#clearTimers()
    this.#cancelPending('读取已停止：问财连接被释放。')
    this.#detachListener()
    this.#setState('idle', this.windowOpen ? '已断开与问财页面的连接；重新打开会优先复用该页面。' : null)
  }

  /** 关闭并释放窗口（仅在用户明确要求时使用）。 */
  closeWindow(): void {
    this.#clearTimers()
    this.#cancelPending('问财窗口已经关闭，读取没有完成。')
    this.#detachListener()
    try {
      this.#target?.close()
    } catch {
      // 跨域窗口被浏览器拒绝关闭时保留页面，不属于插件错误。
    }
    this.#target = null
    this.#lastUrl = null
    this.#probe = null
    this.#setState('idle', null)
    this.#options.onProbe?.(null)
  }

  #post(message: WencaiAssistantInbound): void {
    const target = this.#target
    if (target === null || target.closed === true) return
    try {
      target.postMessage({ kind: WENCAI_ASSISTANT_KIND, protocol: WENCAI_ASSISTANT_PROTOCOL, ...message }, WENCAI_ORIGIN)
    } catch {
      // 页面还没到问财 origin 时 postMessage 会失败；由超时/重新握手给出下一步。
    }
  }

  #attachListener(): void {
    if (this.#listening) return
    this.#browser.addEventListener('message', this.#onMessage)
    this.#listening = true
  }

  #detachListener(): void {
    if (!this.#listening) return
    this.#browser.removeEventListener('message', this.#onMessage)
    this.#listening = false
  }

  #handle(message: WencaiAssistantOutbound): void {
    if (message.type === 'approval-required') {
      if (this.#state !== 'waiting' && this.#state !== 'approval' && this.#state !== 'missing') return
      this.#clearConnectTimer()
      this.#setState('approval', '在打开的问财标签页，打开浏览器扩展菜单里的「DailyScreen 问财页面助手」，点「允许连接」。')
      return
    }
    if (message.type === 'hello' || message.type === 'pong') {
      this.#version = message.version
      this.#probe = message.probe
      this.#probeSeq += 1
      this.#clearConnectTimer()
      this.#options.onProbe?.(message.probe)
      const hint = message.probe.state === 'login'
        ? '页面助手已连接，但问财要求登录：先在问财窗口完成登录，再点「重新检查」。'
        : message.probe.state === 'results'
          ? '页面助手已连接，可以读取当前结果。'
          : message.probe.message ?? '页面助手已连接；请在问财窗口打开一个条件选股结果页。'
      this.#setState('connected', hint)
      return
    }
    const pending = this.#pending
    if (pending === null || pending.requestId !== message.requestId) return
    if (message.type === 'progress') {
      // 每一条进度都重置停顿计时；真正卡住时不必等整次 6 分钟。
      clearTimeout(pending.stallTimer)
      pending.stallTimer = setTimeout(() => this.#stall(), WENCAI_STALL_TIMEOUT_MS)
      pending.onProgress(message.progress)
      return
    }
    clearTimeout(pending.timer)
    clearTimeout(pending.stallTimer)
    this.#pending = null
    if (message.type === 'error') {
      this.#setState('failed', message.message)
      pending.reject(failure(message.message))
      return
    }
    this.#setState('done', message.result.complete
      ? `已读取 ${message.result.codes.length} 个代码（声明总数 ${message.result.declaredTotal ?? '未知'}）。`
      : `读取没有完成：${message.result.reason ?? '结果不完整'}。可以回到问财结果页后重试。`)
    pending.resolve(message.result)
  }

  #armConnectTimer(): void {
    this.#clearConnectTimer()
    this.#setState('waiting', '正在连接问财页面助手…')
    this.#connectRetry = setInterval(() => this.#post({ type: 'connect' }), CONNECT_INTERVAL_MS)
    this.#connectTimer = setTimeout(() => {
      this.#clearConnectTimer()
      if (this.#state === 'waiting' || this.#state === 'opening') {
        this.#setState(
          'missing',
          '没有检测到页面助手。安装或更新助手后，回到这里点「连接」。已安装的话，请先刷新打开的问财标签页。',
        )
      }
    }, WENCAI_CONNECT_TIMEOUT_MS)
    this.#post({ type: 'connect' })
  }

  #clearConnectTimer(): void {
    if (this.#connectTimer !== null) {
      clearTimeout(this.#connectTimer)
      this.#connectTimer = null
    }
    if (this.#connectRetry !== null) {
      clearInterval(this.#connectRetry)
      this.#connectRetry = null
    }
  }

  #startClosureWatch(): void {
    this.#clearClosureWatch()
    this.#watch = setInterval(() => {
      if (this.#target !== null && this.#target.closed === true) {
        this.#clearClosureWatch()
        this.#target = null
        this.#probe = null
        this.#version = null
        this.#cancelPending('问财窗口已经关闭，读取没有完成。')
        this.#setState('idle', '问财窗口已关闭。重新打开后再读取。')
        this.#options.onProbe?.(null)
      }
    }, 1_000)
  }

  #clearClosureWatch(): void {
    if (this.#watch !== null) {
      clearInterval(this.#watch)
      this.#watch = null
    }
  }

  #clearTimers(): void {
    this.#clearConnectTimer()
    this.#clearClosureWatch()
  }

  /** 长时间没有进度：页面可能跳到登录页、被后台节流或已经停止响应。 */
  #stall(): void {
    if (this.#pending === null) return
    const message = '长时间没有读取进度：问财页面可能跳到了登录页、被后台节流，或已经停止响应。请让问财窗口保持打开并回到结果页后重试。'
    this.#cancelPending(message)
    this.#setState('failed', message)
  }

  #cancelPending(message: string): void {
    const pending = this.#pending
    if (pending === null) return
    this.#pending = null
    this.#post({ type: 'cancel', requestId: pending.requestId })
    clearTimeout(pending.timer)
    clearTimeout(pending.stallTimer)
    pending.reject(failure(message))
  }

  #setState(state: WencaiConnectionState, message: string | null): void {
    this.#state = state
    if (message !== null) this.#lastMessage = message
    this.#options.onState?.(state, message)
  }
}

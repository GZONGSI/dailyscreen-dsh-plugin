/**
 * Desktop 端插件自有的问财 guest：租约、挂载、导航、提取器注入与释放。
 *
 * 与官方 Sidebar Browser 的 ElectronWebViewImpl 共用同一套主进程契约：
 * `window.dshDesktop.browser.acquire()` 返回 `{lease, partition}`；webview 标签的
 * `name=lease`、`partition=partition`、`src="about:blank#lease"` 必须在 append 前
 * 全部就位。主进程 `will-attach-webview` 校验失败会直接 `preventDefault()`，并在
 * dom-ready 时再次核对 `getURL()` 仍是租约引导页，所以导航只能发生在 dom-ready
 * 之后，且一个租约只能挂载一次（重新挂载必须重新 acquire）。
 *
 * 这里只保留问财读取必需的最小面：一个容器、一个租约、一个提取器。页面切换或
 * 面板停用时由调用方 `release()`；释放后不再触碰 guest。
 *
 * 安全边界：只操作自己创建的 webview，不读取其它页签或 guest；只向页面注入
 * `loadExtractSource()` 给出的纯脚本，不注入 Node/宿主对象；只返回契约字段，
 * 不记录 Cookie 或页面正文。
 * @module client/wencai-desktop-guest
 */

import { WENCAI_READ_TIMEOUT_MS, type WencaiPageProbe, type WencaiReadProgress, type WencaiReadResult } from '../contracts/wencai.ts'
import { messageOf } from './error.ts'

/** 主进程返回的一个 guest 租约（`partition` 是 acquire 批准的存储分区）。 */
export interface DesktopBrowserLeaseLike {
  readonly lease: string
  readonly partition: string
}

/**
 * 桌面浏览器桥的最小形状，与 `window.dshDesktop.browser` 对齐。
 * 方法用方法语法声明，这样官方带品牌类型的 `DesktopBrowserBridge` 可以直接赋进来。
 */
export interface DesktopBrowserBridgeLike {
  /** @param workspace - 稳定存储身份（主进程只校验非空且不超过 4096 字符）。 */
  acquire(workspace: string): Promise<DesktopBrowserLeaseLike>
  /** @param lease - 本 guest 的租约。 @returns guest 销毁后返回。 */
  release(lease: string): Promise<void>
}

/** guest 对外暴露的阶段；界面按它说明“正在做什么、下一步怎么办”。 */
export interface DesktopWencaiGuestState {
  phase: 'idle' | 'acquiring' | 'loading' | 'ready' | 'failed' | 'released'
  message: string | null
  url: string | null
  title: string | null
}

/** 构造参数；`document` 与 `bridge` 只在测试里替换。 */
export interface DesktopWencaiGuestOptions {
  bridge: DesktopBrowserBridgeLike
  /** 存储分区身份，默认 `dailyscreen-wencai`；稳定即可。 */
  workspace?: string
  /** 由宿主路由提供的 `resources/page-assistant/extract.js` 源码。 */
  loadExtractSource: () => Promise<string>
  onState?: (state: DesktopWencaiGuestState) => void
  /** 测试注入用；浏览器里默认取全局 document。 */
  document?: Document
}

/** 默认存储分区身份：同一身份拿到同一个 partition，登录状态随窗口存活。 */
const DEFAULT_WORKSPACE = 'dailyscreen-wencai'

/** 等 guest dom-ready 的上限；主进程拒绝租约时不会有任何事件，必须靠超时解释。 */
const GUEST_READY_TIMEOUT_MS = 10_000

/** 读取 job 的轮询间隔。 */
const READ_POLL_INTERVAL_MS = 500

/** 提取器 job 连续缺失多久就判定页面已经跳走（例如跳登录页）。 */
const JOB_STALL_TIMEOUT_MS = 30_000

/** ERR_ABORTED：新导航取代旧导航，不是失败。 */
const ERR_ABORTED = -3

/** `__dailyscreenWencai.probe()` 的调用脚本。 */
const PROBE_SCRIPT = 'globalThis.__dailyscreenWencai && typeof globalThis.__dailyscreenWencai.probe === "function" ? globalThis.__dailyscreenWencai.probe() : null'

/** 读取 job 的轮询脚本；返回字符串，guest 到宿主的序列化最稳。 */
const JOB_SCRIPT = 'JSON.stringify(globalThis.__dailyscreenWencaiJob || null)'

/** 提取器维护的读取 job（与页面助手对齐的形状）。 */
interface ExtractorJob {
  state: 'running' | 'done' | 'error'
  progress: WencaiReadProgress | null
  result: unknown
  error: string | null
}

interface ReadyGate {
  readonly promise: Promise<void>
  resolve: () => void
  reject: (error: Error) => void
  settled: boolean
}

/**
 * 从 `window.dshDesktop` 读取桌面浏览器桥；不是 Desktop 渲染进程时返回 null，
 * 绝不抛异常。调用方据此决定展示“仅桌面端可用”还是走 Web 页面助手。
 */
export function desktopBrowser(): { bridge: DesktopBrowserBridgeLike } | null {
  try {
    if (typeof window === 'undefined') return null
    const carrier: unknown = (window as unknown as { dshDesktop?: unknown }).dshDesktop
    if (typeof carrier !== 'object' || carrier === null) return null
    const { protocolVersion, browser } = carrier as { protocolVersion?: unknown; browser?: unknown }
    if (protocolVersion !== 1) return null
    if (typeof browser !== 'object' || browser === null) return null
    const { acquire, release } = browser as { acquire?: unknown; release?: unknown }
    if (typeof acquire !== 'function' || typeof release !== 'function') return null
    return { bridge: browser as DesktopBrowserBridgeLike }
  } catch {
    return null
  }
}

/**
 * 一个受管问财 guest。
 *
 * 生命周期：`attach(container)`（acquire → append → 等 dom-ready）→ `load(url)` →
 * `probe()` / `read(onProgress)` → `release()`。释放后可以重新 `attach`（重新 acquire）。
 * 导航事件（dom-ready/did-navigate/did-navigate-in-page）会把注入标记失效，
 * 下一次 probe/read 会重新注入提取器。
 */
export class DesktopWencaiGuest {
  private readonly options: DesktopWencaiGuestOptions
  private readonly workspace: string
  private readonly doc: Document | undefined
  private stateValue: DesktopWencaiGuestState = { phase: 'idle', message: null, url: null, title: null }
  /** 每次释放/guest 丢失都自增，用来让在途操作作废。 */
  private epoch = 0
  private element: DesktopWebviewElement | undefined
  private container: HTMLElement | undefined
  private lease: string | undefined
  private ready = false
  private injected = false
  private injecting: Promise<void> | undefined
  private readyGate: ReadyGate | undefined
  private readyTimer: ReturnType<typeof setTimeout> | undefined
  private attaching: Promise<void> | undefined
  private releasing: Promise<void> | undefined
  /** 最近一次 load() 要求、但还没加载的目标地址。 */
  private pendingUrl: string | undefined
  private loadedUrl: string | undefined
  private navigation: Promise<void> | undefined
  private listeners: Array<() => void> = []
  /** 取消读取轮询等待；release 时立即唤醒。 */
  private wake: (() => void) | undefined
  /** 最近一次导航失败的可读说明（读取中据此提前报错）。 */
  private loadFailure: string | undefined

  constructor(options: DesktopWencaiGuestOptions) {
    this.options = options
    this.workspace = options.workspace ?? DEFAULT_WORKSPACE
    this.doc = options.document ?? (typeof document === 'undefined' ? undefined : document)
  }

  /** 当前阶段快照（只读）；每次变化会同步调用一次 `onState`。 */
  get state(): DesktopWencaiGuestState {
    return this.stateValue
  }

  /**
   * 在容器里挂载 guest：acquire → 按官方属性创建 webview → append → 等 dom-ready。
   * 已挂载到同一容器时幂等返回；换容器会先销毁旧 guest 再重新 acquire。
   * @param container - 承载 webview 的容器；容器由调用方负责移除。
   */
  async attach(container: HTMLElement): Promise<void> {
    if (this.element !== undefined) {
      if (this.container === container) return
      await this.detachGuest()
    }
    const attaching = this.attaching
    if (attaching !== undefined) {
      await attaching
      return this.attach(container)
    }
    const epoch = this.epoch
    const mounting = this.mount(container, epoch)
    this.attaching = mounting
    try {
      await mounting
    } finally {
      if (this.attaching === mounting) this.attaching = undefined
    }
  }

  /**
   * 记录并导航到结果页地址。
   * guest 还没挂载时只记录，等 attach 完成 dom-ready 后加载；挂载中则等 dom-ready 再加载。
   * @param url - 已校验的 http(s) 地址（由调用方用契约里的 buildWencaiReadUrl 生成）。
   */
  async load(url: string): Promise<void> {
    this.pendingUrl = url
    if (this.element === undefined) {
      this.updateState({ url })
      return
    }
    const gate = this.readyGate
    if (!this.ready && gate !== undefined) await gate.promise
    if (this.element === undefined) return
    await this.loadTarget()
  }

  /**
   * 读取页面当前状态：先注入提取器（导航后自动重注入），再调用
   * `__dailyscreenWencai.probe()`。承载不可用或页面未就绪时返回 null。
   */
  async probe(): Promise<WencaiPageProbe | null> {
    const element = this.element
    if (element === undefined || !this.ready) return null
    const epoch = this.epoch
    try {
      await this.ensureInjected()
      if (this.epoch !== epoch || this.element !== element) return null
      const value = await element.executeJavaScript(PROBE_SCRIPT)
      if (this.epoch !== epoch || this.element !== element) return null
      return normalizeProbe(value)
    } catch {
      return null
    }
  }

  /**
   * 读取当前结果页的完整代码集合。
   *
   * 启动方式与 lead 约定一致：`executeJavaScript(提取器源码 + ';__dailyscreenWencai.startRead();')`
   * 只负责启动，不等待整个 Promise；随后每 500ms 轮询
   * `JSON.stringify(globalThis.__dailyscreenWencaiJob || null)`，按 job.progress 回调进度，
   * job.state 为 done 时校验并返回结果、error 时抛出带原因的异常。
   * 超时、登录页、页面加载失败、release 都会给出可解释的错误，不静默返回空数组。
   */
  async read(onProgress: (progress: WencaiReadProgress) => void): Promise<WencaiReadResult> {
    const element = this.requireReady()
    const epoch = this.epoch
    // 先探一次：登录/离开结果页时立刻说明，不必等整次读取超时。
    const page = await this.probe()
    this.assertActive(epoch, element)
    if (page !== null && page.state === 'login') throw new Error('问财要求登录：请在打开的桌面页面里登录后重新读取。')
    if (page !== null && page.state === 'other') throw new Error('当前页面不在问财结果页，读取已停止；请先打开问财结果页。')

    const source = await this.loadSource()
    this.assertActive(epoch, element)
    this.injected = true
    let startFailure: Error | undefined
    void element.executeJavaScript(`${source}\n;__dailyscreenWencai.startRead();`).catch((cause: unknown) => {
      startFailure = cause instanceof Error ? cause : new Error(messageOf(cause))
    })

    const deadline = Date.now() + WENCAI_READ_TIMEOUT_MS
    let lastProgress = ''
    let lastJobAt = Date.now()
    for (;;) {
      this.assertActive(epoch, element)
      let raw: unknown
      try {
        raw = await element.executeJavaScript(JOB_SCRIPT)
      } catch (cause) {
        throw new Error(`读取问财页面时无法执行脚本：${messageOf(cause)}`)
      }
      this.assertActive(epoch, element)
      const job = normalizeJob(raw)
      if (job !== null) {
        lastJobAt = Date.now()
        if (job.progress !== null) {
          const key = JSON.stringify(job.progress)
          if (key !== lastProgress) {
            lastProgress = key
            onProgress(job.progress)
          }
        }
        if (job.state === 'done') return normalizeReadResult(job.result)
        if (job.state === 'error') throw new Error(job.error ?? '问财页面报告读取失败，但没有给出原因。')
      } else if (startFailure !== undefined) {
        throw new Error(`问财提取器启动失败：${messageOf(startFailure)}`)
      } else if (Date.now() - lastJobAt > JOB_STALL_TIMEOUT_MS) {
        // 页面跳转到登录页/别的地址后，注入的读取器随文档一起消失；不要一直等到整次上限。
        throw new Error('问财读取长时间没有进度：页面可能跳到了登录页或已经停止响应；请回到结果页后重试。')
      }
      if (this.loadFailure !== undefined) throw new Error(this.loadFailure)
      if (Date.now() >= deadline) throw await this.readTimeoutError()
      await this.sleep(READ_POLL_INTERVAL_MS)
    }
  }

  /**
   * 停止轮询/等待，移除 webview 与全部监听，并释放租约。
   * 可重复调用；之后可以重新 attach（会重新 acquire）。释放不会 reject。
   */
  release(): Promise<void> {
    const running = this.releasing
    if (running !== undefined) return running
    const releasing = this.teardown()
    this.releasing = releasing
    return releasing.finally(() => {
      if (this.releasing === releasing) this.releasing = undefined
    })
  }

  /** acquire → 建元素 → 绑事件 → append → 等 dom-ready → 加载已记录的目标。 */
  private async mount(container: HTMLElement, epoch: number): Promise<void> {
    this.updateState({ phase: 'acquiring', message: '正在获取桌面浏览分区…', url: this.pendingUrl ?? null, title: null })
    let reservation: DesktopBrowserLeaseLike
    try {
      reservation = await this.options.bridge.acquire(this.workspace)
    } catch (cause) {
      const message = `无法获取桌面浏览分区：${messageOf(cause)}`
      this.updateState({ phase: 'failed', message, url: this.pendingUrl ?? null, title: null })
      throw new Error(message)
    }
    if (this.epoch !== epoch) {
      // acquire 期间被 release：租约已经拿到，必须交还。
      await this.releaseLease(reservation.lease)
      return
    }
    this.lease = reservation.lease
    let element: DesktopWebviewElement
    try {
      element = this.createWebview(reservation)
    } catch (cause) {
      const message = messageOf(cause)
      this.lease = undefined
      await this.releaseLease(reservation.lease)
      this.updateState({ phase: 'failed', message, url: this.pendingUrl ?? null, title: null })
      throw new Error(message)
    }
    this.element = element
    this.container = container
    this.ready = false
    this.injected = false
    this.loadFailure = undefined
    const gate = this.createGate()
    this.readyGate = gate
    this.bindEvents(element, epoch)
    this.updateState({ phase: 'loading', message: '正在挂载桌面问财页面…', url: this.pendingUrl ?? null, title: null })
    container.append(element)
    this.startReadyTimer()
    try {
      await gate.promise
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(messageOf(cause))
      await this.abandonMount(element, epoch)
      throw error
    }
    if (this.epoch !== epoch || this.element !== element) return
    // 初始地址来自先前的 load()；导航失败已经写进 state，由等待中的 load() 收到同一次拒绝。
    await this.loadTarget().catch(() => {})
  }

  /** mount 失败（超时/did-fail-load/销毁）后的清理：移除元素、解绑、交还租约。 */
  private async abandonMount(element: DesktopWebviewElement, epoch: number): Promise<void> {
    this.clearReadyTimer()
    this.ready = false
    this.injected = false
    if (this.element === element) {
      this.element = undefined
      this.container = undefined
      this.detachElement(element)
    }
    if (this.epoch === epoch) this.readyGate = undefined
    const lease = this.lease
    this.lease = undefined
    if (lease !== undefined) await this.releaseLease(lease)
  }

  /** 换容器时的旧 guest 清理（不影响 state，随后立刻 mount）。 */
  private async detachGuest(): Promise<void> {
    this.epoch++
    this.wake?.()
    this.clearReadyTimer()
    this.ready = false
    this.injected = false
    this.pendingUrl = undefined
    this.navigation = undefined
    const element = this.element
    const lease = this.lease
    this.element = undefined
    this.container = undefined
    this.lease = undefined
    if (element !== undefined) this.detachElement(element)
    if (lease !== undefined) await this.releaseLease(lease)
  }

  /** 按官方属性建 webview；src 必须严格是 about:blank#lease，且不设 allowpopups。 */
  private createWebview(reservation: DesktopBrowserLeaseLike): DesktopWebviewElement {
    const doc = this.doc
    if (doc === undefined) throw new Error('当前环境没有 document，无法挂载桌面问财页面。')
    const element = doc.createElement('webview')
    element.setAttribute('name', reservation.lease)
    element.setAttribute('partition', reservation.partition)
    element.setAttribute('data-dailyscreen-wencai', 'guest')
    element.setAttribute('src', `about:blank#${reservation.lease}`)
    return element
  }

  private bindEvents(element: DesktopWebviewElement, epoch: number): void {
    this.unbindEvents()
    const on = (name: string, handler: (event: Event) => void): void => {
      element.addEventListener(name, handler)
      this.listeners.push(() => { element.removeEventListener(name, handler) })
    }
    on('dom-ready', () => { this.handleDomReady(element, epoch) })
    on('did-navigate', () => { this.handleNavigated(element, epoch) })
    on('did-navigate-in-page', (event) => { this.handleNavigatedInPage(element, epoch, event) })
    on('did-fail-load', (event) => { this.handleLoadFailed(element, epoch, event) })
    on('page-title-updated', (event) => { this.handleTitle(element, epoch, event) })
    on('render-process-gone', () => {
      this.handleGuestLost(element, epoch, '问财页面的渲染进程已退出，请重新打开。')
    })
    on('destroyed', () => {
      this.handleGuestLost(element, epoch, '桌面问财页面已被销毁，请重新打开。')
    })
  }

  private unbindEvents(): void {
    for (const off of this.listeners.splice(0)) {
      try {
        off()
      } catch {
        // 元素已销毁时解绑失败无需打断释放。
      }
    }
  }

  private handleDomReady(element: DesktopWebviewElement, epoch: number): void {
    if (this.element !== element || this.epoch !== epoch) return
    this.clearReadyTimer()
    this.ready = true
    // 新 document：之前注入的全局不能沿用。
    this.injected = false
    this.loadFailure = undefined
    const gate = this.readyGate
    if (gate !== undefined && !gate.settled) {
      gate.settled = true
      gate.resolve()
    }
    this.updateState({
      phase: 'ready',
      message: null,
      url: this.pendingUrl ?? this.stateValue.url,
      title: this.readTitle(element),
    })
  }

  private handleNavigated(element: DesktopWebviewElement, epoch: number): void {
    if (this.element !== element || this.epoch !== epoch) return
    this.injected = false
    this.loadFailure = undefined
    this.updateState({
      phase: this.navigation === undefined ? 'ready' : 'loading',
      message: this.navigation === undefined ? null : '正在加载问财页面…',
      url: this.readUrl(element) ?? this.stateValue.url,
      title: this.readTitle(element),
    })
  }

  private handleNavigatedInPage(element: DesktopWebviewElement, epoch: number, event: Event): void {
    if (isSubFrame(event)) return
    this.handleNavigated(element, epoch)
  }

  private handleLoadFailed(element: DesktopWebviewElement, epoch: number, event: Event): void {
    if (this.element !== element || this.epoch !== epoch) return
    if (isSubFrame(event)) return
    const failure = event as Event & { errorCode?: unknown; errorDescription?: unknown }
    const code = typeof failure.errorCode === 'number' ? failure.errorCode : 0
    if (code === ERR_ABORTED) return
    const description = typeof failure.errorDescription === 'string' && failure.errorDescription !== ''
      ? failure.errorDescription
      : '未知错误'
    this.injected = false
    this.loadFailure = `问财页面加载失败（${code}）：${description}`
    this.failReady(new Error(this.loadFailure))
  }

  private handleTitle(element: DesktopWebviewElement, epoch: number, event: Event): void {
    if (this.element !== element || this.epoch !== epoch) return
    const title = (event as Event & { title?: unknown }).title
    if (typeof title === 'string' && title !== '') this.updateState({ title })
  }

  /** guest 被销毁/渲染进程退出：状态复位，交还租约；之后仍可重新 attach。 */
  private handleGuestLost(element: DesktopWebviewElement, epoch: number, message: string): void {
    if (this.element !== element || this.epoch !== epoch) return
    this.epoch++
    this.wake?.()
    this.clearReadyTimer()
    this.ready = false
    this.injected = false
    this.loadFailure = message
    this.loadedUrl = undefined
    this.pendingUrl = undefined
    this.navigation = undefined
    const gate = this.readyGate
    this.readyGate = undefined
    if (gate !== undefined && !gate.settled) {
      gate.settled = true
      gate.reject(new Error(message))
    }
    const lease = this.lease
    this.lease = undefined
    this.element = undefined
    this.container = undefined
    this.detachElement(element)
    this.updateState({ phase: 'failed', message, url: null, title: null })
    if (lease !== undefined) void this.releaseLease(lease)
  }

  /** 等待中的 attach 立刻失败，或在已就绪时只更新失败状态。 */
  private failReady(error: Error): void {
    this.clearReadyTimer()
    const gate = this.readyGate
    if (gate !== undefined && !gate.settled) {
      gate.settled = true
      gate.reject(error)
    }
    this.updateState({ phase: 'failed', message: error.message, url: this.stateValue.url, title: this.stateValue.title })
  }

  private startReadyTimer(): void {
    this.clearReadyTimer()
    this.readyTimer = setTimeout(() => {
      this.readyTimer = undefined
      this.failReady(new Error(`桌面问财页面在 ${Math.round(GUEST_READY_TIMEOUT_MS / 1000)} 秒内没有就绪，主进程可能拒绝了该租约。`))
    }, GUEST_READY_TIMEOUT_MS)
  }

  private clearReadyTimer(): void {
    if (this.readyTimer === undefined) return
    clearTimeout(this.readyTimer)
    this.readyTimer = undefined
  }

  private createGate(): ReadyGate {
    let resolveGate: () => void = () => {}
    let rejectGate: (error: Error) => void = () => {}
    return {
      promise: new Promise<void>((resolve, reject) => {
        resolveGate = () => { resolve() }
        rejectGate = (error) => { reject(error) }
      }),
      resolve: () => { resolveGate() },
      reject: (error) => { rejectGate(error) },
      settled: false,
    }
  }

  /** 加载已记录的 pendingUrl；并发调用共享同一次导航。 */
  private loadTarget(): Promise<void> {
    const inFlight = this.navigation
    if (inFlight !== undefined) {
      // 上一次导航结束后再决定新的目标；失败已经写进 state，这里继续尝试新目标。
      return inFlight.then(() => this.loadTarget(), () => this.loadTarget())
    }
    const element = this.element
    const url = this.pendingUrl
    if (element === undefined || !this.ready || url === undefined) return Promise.resolve()
    this.pendingUrl = undefined
    if (this.loadedUrl === url) return Promise.resolve()
    let navigation: Promise<void> | undefined
    navigation = this.navigateElement(element, url).finally(() => {
      if (this.navigation === navigation) this.navigation = undefined
    })
    this.navigation = navigation
    return navigation
  }

  private async navigateElement(element: DesktopWebviewElement, url: string): Promise<void> {
    const epoch = this.epoch
    this.updateState({ phase: 'loading', message: '正在加载问财页面…', url, title: this.stateValue.title })
    try {
      await element.loadURL(url)
    } catch (cause) {
      if (this.epoch !== epoch || this.element !== element) throw new Error('页面导航已取消：桌面问财页面已释放。')
      if (isAbortedNavigation(cause)) {
        // 页面自己发起了新导航（例如跳登录页），不是失败；按当前地址收尾。
        this.injected = false
        this.updateState({ phase: 'ready', message: null, url: this.readUrl(element) ?? url, title: this.readTitle(element) })
        return
      }
      const message = `加载问财页面失败：${messageOf(cause)}`
      this.updateState({ phase: 'failed', message, url, title: this.stateValue.title })
      throw new Error(message)
    }
    if (this.epoch !== epoch || this.element !== element) return
    this.loadedUrl = url
    this.injected = false
    this.updateState({ phase: 'ready', message: null, url: this.readUrl(element) ?? url, title: this.readTitle(element) })
  }

  /** 注入提取器；导航事件已经把 injected 置回 false，所以每次导航后都会重注入。 */
  private ensureInjected(): Promise<void> {
    if (this.injected) return Promise.resolve()
    this.injecting ??= this.injectSource().finally(() => {
      this.injecting = undefined
    })
    return this.injecting
  }

  private async injectSource(): Promise<void> {
    const element = this.element
    if (element === undefined || !this.ready) throw new Error('桌面问财页面尚未就绪。')
    const epoch = this.epoch
    const source = await this.loadSource()
    if (this.epoch !== epoch || this.element !== element) throw new Error('提取器注入已取消：桌面问财页面已释放。')
    await element.executeJavaScript(source)
    if (this.epoch !== epoch || this.element !== element) throw new Error('提取器注入已取消：桌面问财页面已释放。')
    this.injected = true
  }

  private async loadSource(): Promise<string> {
    let source: string
    try {
      source = await this.options.loadExtractSource()
    } catch (cause) {
      throw new Error(`无法读取问财页面提取器：${messageOf(cause)}`)
    }
    if (typeof source !== 'string' || source.trim() === '') {
      throw new Error('问财页面提取器源码为空，无法读取页面。')
    }
    return source
  }

  private requireReady(): DesktopWebviewElement {
    const element = this.element
    if (element === undefined || !this.ready) throw new Error('桌面问财页面尚未就绪，无法读取页面。')
    return element
  }

  private assertActive(epoch: number, element: DesktopWebviewElement): void {
    if (this.epoch !== epoch || this.element !== element) throw new Error('读取已取消：桌面问财页面已释放或已销毁。')
  }

  /** 超时时先探一次页面，把“要登录/已离开结果页”与普通网络超时分开说明。 */
  private async readTimeoutError(): Promise<Error> {
    const page = await this.probe()
    if (page !== null && page.state === 'login') return new Error('问财要求登录：请在打开的桌面页面里登录后重新读取。')
    if (page !== null && page.state === 'other') return new Error('页面已离开问财结果页，读取已停止；请回到结果页后重试。')
    return new Error(`读取问财结果超时（${Math.round(WENCAI_READ_TIMEOUT_MS / 60_000)} 分钟）：页面没有报告完成，请检查网络后重新读取。`)
  }

  /** 可被 release 立即唤醒的等待，避免释放后还要空等一个轮询间隔。 */
  private sleep(milliseconds: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.wake = undefined
        resolve()
      }, milliseconds)
      this.wake = () => {
        clearTimeout(timer)
        this.wake = undefined
        resolve()
      }
    })
  }

  private async teardown(): Promise<void> {
    this.epoch++
    this.wake?.()
    this.clearReadyTimer()
    const gate = this.readyGate
    this.readyGate = undefined
    if (gate !== undefined && !gate.settled) {
      // 主动释放不算失败：让等待中的 attach 安静结束，后续操作会给出“尚未挂载”。
      gate.settled = true
      gate.resolve()
    }
    const element = this.element
    const lease = this.lease
    this.element = undefined
    this.container = undefined
    this.lease = undefined
    this.ready = false
    this.injected = false
    this.injecting = undefined
    this.loadFailure = undefined
    this.loadedUrl = undefined
    this.pendingUrl = undefined
    this.navigation = undefined
    if (element !== undefined) this.detachElement(element)
    if (lease !== undefined) await this.releaseLease(lease)
    this.updateState({ phase: 'released', message: null, url: null, title: null })
  }

  private detachElement(element: DesktopWebviewElement): void {
    this.unbindEvents()
    try {
      element.remove()
    } catch (cause) {
      console.error('DailyScreen: 移除桌面问财页面失败', cause)
    }
  }

  private async releaseLease(lease: string): Promise<void> {
    try {
      await this.options.bridge.release(lease)
    } catch (cause) {
      console.error('DailyScreen: 释放桌面浏览器租约失败', cause)
    }
  }

  private readTitle(element: DesktopWebviewElement): string | null {
    try {
      const title = element.getTitle()
      return typeof title === 'string' && title !== '' ? title : null
    } catch {
      return null
    }
  }

  private readUrl(element: DesktopWebviewElement): string | null {
    try {
      const url = element.getURL()
      return typeof url === 'string' && url !== '' && !url.startsWith('about:blank') ? url : null
    } catch {
      return null
    }
  }

  /** 合并一次状态变化；字段没变就不重复回调。 */
  private updateState(patch: Partial<DesktopWencaiGuestState>): void {
    const next: DesktopWencaiGuestState = {
      phase: patch.phase ?? this.stateValue.phase,
      message: patch.message !== undefined ? patch.message : this.stateValue.message,
      url: patch.url !== undefined ? patch.url : this.stateValue.url,
      title: patch.title !== undefined ? patch.title : this.stateValue.title,
    }
    const current = this.stateValue
    if (next.phase === current.phase && next.message === current.message
      && next.url === current.url && next.title === current.title) return
    this.stateValue = next
    try {
      this.options.onState?.(next)
    } catch (cause) {
      console.error('DailyScreen: 问财页面状态回调失败', cause)
    }
  }
}

function isSubFrame(event: Event): boolean {
  return (event as Event & { isMainFrame?: unknown }).isMainFrame === false
}

/** 与官方 ElectronWebViewImpl 一致：ERR_ABORTED 表示导航被新导航取代，不是失败。 */
function isAbortedNavigation(cause: unknown): boolean {
  return typeof cause === 'object' && cause !== null && 'code' in cause
    && (cause as { code?: unknown }).code === 'ERR_ABORTED'
}

function normalizeProbe(value: unknown): WencaiPageProbe | null {
  if (typeof value !== 'object' || value === null) return null
  const probe = value as Record<string, unknown>
  if (probe.state !== 'login' && probe.state !== 'results' && probe.state !== 'loading' && probe.state !== 'other') return null
  if (typeof probe.href !== 'string' || typeof probe.title !== 'string') return null
  if (probe.query !== null && typeof probe.query !== 'string') return null
  if (probe.declaredTotal !== null
    && (typeof probe.declaredTotal !== 'number' || !Number.isInteger(probe.declaredTotal) || probe.declaredTotal < 0)) return null
  if (probe.message !== null && typeof probe.message !== 'string') return null
  return {
    state: probe.state,
    href: probe.href,
    title: probe.title,
    query: probe.query as string | null,
    declaredTotal: probe.declaredTotal as number | null,
    message: probe.message as string | null,
  }
}

function normalizeJob(raw: unknown): ExtractorJob | null {
  if (typeof raw !== 'string' || raw === '' || raw === 'null' || raw === 'undefined') return null
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const job = value as Record<string, unknown>
  if (job.state !== 'running' && job.state !== 'done' && job.state !== 'error') return null
  return {
    state: job.state,
    progress: normalizeProgress(job.progress),
    result: job.result,
    error: typeof job.error === 'string' && job.error !== '' ? job.error : null,
  }
}

function normalizeProgress(value: unknown): WencaiReadProgress | null {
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

/** 只接受契约形状；拒绝时说明具体缺什么，绝不把半份数据当结果。 */
function normalizeReadResult(value: unknown): WencaiReadResult {
  if (typeof value !== 'object' || value === null) throw new Error('问财提取器没有返回读取结果，不能交接。')
  const result = value as Record<string, unknown>
  if (!Array.isArray(result.codes)) throw new Error('问财提取器返回的结果缺少代码列表，不能交接。')
  const codes: string[] = []
  for (const code of result.codes) {
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) {
      throw new Error('问财提取器返回的代码格式不正确（应为 6 位数字字符串），不能交接。')
    }
    codes.push(code)
  }
  const query = result.query
  if (query !== null && typeof query !== 'string') throw new Error('问财提取器返回的查询问句格式不正确，不能交接。')
  const declaredTotal = result.declaredTotal
  if (declaredTotal !== null
    && (typeof declaredTotal !== 'number' || !Number.isInteger(declaredTotal) || declaredTotal < 0)) {
    throw new Error('问财提取器返回的结果总数格式不正确，不能交接。')
  }
  const pagesRead = result.pagesRead
  if (typeof pagesRead !== 'number') throw new Error('问财提取器返回的结果缺少读取页数，不能交接。')
  const complete = result.complete
  if (typeof complete !== 'boolean') throw new Error('问财提取器返回的结果缺少完整性标记，不能交接。')
  const reason = result.reason
  if (reason !== null && typeof reason !== 'string') throw new Error('问财提取器返回的失败原因格式不正确，不能交接。')
  const loginRequired = result.loginRequired
  if (typeof loginRequired !== 'boolean') throw new Error('问财提取器返回的结果缺少登录标记，不能交接。')
  const restoredPage = result.restoredPage
  if (restoredPage !== null && typeof restoredPage !== 'number') throw new Error('问财提取器返回的恢复页码格式不正确，不能交接。')
  const readAt = result.readAt
  if (typeof readAt !== 'string') throw new Error('问财提取器返回的结果缺少读取时间，不能交接。')
  return {
    query: query as string | null,
    declaredTotal: declaredTotal as number | null,
    codes,
    pagesRead,
    complete,
    reason: reason as string | null,
    loginRequired,
    restoredPage: restoredPage as number | null,
    readAt,
  }
}

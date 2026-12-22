/**
 * 问财工作区：把当前条件选股结果里的完整股票代码加入导入页的待提交列表，或下载同一集合的 TXT。
 *
 * 两种页面承载在这里汇合，界面只认同一份“当前可读的页面状态”和“上一次读取结果”：
 * - Web：在新窗口打开问财结果页，靠用户安装的页面助手接收代码（跨域页面父窗口读不到 DOM）；
 * - Desktop：使用插件自有租约的受管 webview，页面由宿主批准，插件通过 executeJavaScript
 *   读取同一份结果；首次打开后默认保留 guest，切页签不释放、不重载，关闭插件或应用时释放。
 *
 * 面板只保留用户任务：打开/连接、读取、结果与两个去向。平台、地址、guest 次数和
 * 完整性明细不再显示在界面上，验收需要的状态通过 `data-wencai-*` 暴露。
 *
 * 用户在导入页提交已登记的来源后，才进入正式导入流程。
 * @module client/wencai-workspace
 */

import * as React from 'react'
import { BannerContext } from './feedback-banner.tsx'

import {
  buildWencaiReadUrl,
  isWencaiOrigin,
  isWencaiReadComplete,
  type WencaiAssistantDescriptor,
  type WencaiConnectionState,
  type WencaiPageProbe,
  type WencaiReadProgress,
  type WencaiReadResult,
} from '../contracts/wencai.ts'
import * as api from './api.ts'
import { rejected } from './commands.ts'
import { messageOf } from './error.ts'
import { useRefreshSignal } from './refresh-signal.ts'
import { badge, button, card, color, errorText, numeric, note, row, textSize } from './theme.ts'
import { WebWencaiCarrier } from './wencai-assistant.ts'
import { LOGIN_CLEARED, LOGIN_SAVED } from './wencai-login.ts'
import { DesktopWencaiGuest, desktopBrowser, type DesktopWencaiGuestOptions, type DesktopWencaiGuestState } from './wencai-desktop-guest.ts'
import {
  HANDOFF_SOURCE,
  registerHandoff,
  saveCodesTxt,
  type FileActions,
  type HandoffOperation,
} from './wencai-transfer.ts'

// DSH 切换主区会卸载 main 槽。webview 一旦脱离文档就会销毁，
// 因此只把桌面主区这一个页面放在稳定的主栏里，由面板内的锚点决定位置。
interface MainWencai {
  panel: Element
  container: HTMLDivElement
  options: DesktopWencaiGuestOptions
  guest: DesktopWencaiGuest
  ready: Promise<void>
}

let mainWencai: MainWencai | undefined

export function disposeMainWencai(): void {
  const page = mainWencai
  mainWencai = undefined
  if (!page) return
  delete page.options.onState
  void page.guest.release()
  page.container.remove()
}

export interface WencaiWorkspaceProps {
  surface?: 'main' | 'session'
  /** 工作区是否可见；Web 切走时释放连接与监听，Desktop 默认保留 guest。 */
  active: boolean
  /** 顶栏「刷新」的一次性回读信号：变化且本页可见时重跑一次页面探测（不重新导航）。 */
  refreshSignal?: number
  /** 宿主公开的文件保存服务读取器；点保存时再取，服务晚于插件装载也能用上。 */
  getFileActions?: () => FileActions | undefined
  /** 交接登记成功后切到导入页查看待提交来源。 */
  onGoImport: (stagingId: string) => void
}

/** 读取结果预览的代码数。 */
const PREVIEW_CODES = 24

/** 首屏唯一一句用途说明。 */
const INTRO = '读出问财结果中的股票代码，加入导入页的待提交列表或下载 TXT。'

/** 状态行末尾的免费选股提示；由用户确认的固定文案。 */
const FREE_PICKS = '50次免费选股'

type StatusTone = 'muted' | 'warn' | 'error'

interface StatusLine {
  text: string
  tone: StatusTone
}

/** 把状态、进度和结果收拢成面板上的一行提示；同一事件只解释一次。 */
export function wencaiStatus(input: {
  desktop: boolean
  connection: WencaiConnectionState
  connectionMessage: string | null
  probe: WencaiPageProbe | null
  guestPhase: DesktopWencaiGuestState['phase']
  confirmed: boolean
  reading: boolean
  progress: WencaiReadProgress | null
  hasResult: boolean
  hasError: boolean
}): StatusLine | null {
  if (input.reading) {
    return { text: input.progress === null ? '正在读取…' : progressLine(input.progress), tone: 'muted' }
  }
  if (input.hasError && !input.hasResult) return null
  if (input.connection === 'unavailable') return { text: '当前浏览器环境不支持打开问财窗口。', tone: 'error' }
  if (input.connection === 'failed') return null
  if (input.connection === 'missing') {
    return { text: input.connectionMessage ?? '没有检测到页面助手。', tone: 'warn' }
  }
  if (input.connection === 'approval') {
    return { text: input.connectionMessage ?? '请在问财标签页的扩展菜单里确认连接。', tone: 'muted' }
  }
  if (input.connection === 'waiting' || input.connection === 'opening') {
    return {
      text: input.desktop ? '正在打开问财页面…' : input.connectionMessage ?? '正在连接问财页面…',
      tone: 'muted',
    }
  }
  if (input.connection !== 'connected' && input.connection !== 'done') return null
  if (input.desktop
    && (input.guestPhase === 'idle' || input.guestPhase === 'acquiring'
      || input.guestPhase === 'loading' || input.guestPhase === 'released')) {
    return { text: '正在打开问财页面…', tone: 'muted' }
  }
  if (input.desktop && !input.confirmed) {
    return { text: '正在重新确认当前页面是否可读…', tone: 'muted' }
  }
  const probe = input.probe
  if (probe === null) {
    if (input.hasResult) return null
    return { text: '正在检查问财页面…', tone: 'muted' }
  }
  if (probe.state === 'login') {
    return {
      text: input.desktop
        ? '问财需要登录：请先在下方问财页面登录，再点「重新检查连接」。'
        : '问财需要登录：请先在问财页面登录，再点「重新检查连接」。',
      tone: 'muted',
    }
  }
  // 加载中与零结果属于当前页面的事实：即使还留着上次读取快照，也要照常说明，
  // 否则用户会以为旧结果就是这次查询的结果。普通就绪态才让位给结果摘要。
  if (probe.declaredTotal === 0) {
    return { text: '页面没有股票代码，换一个问句再试。', tone: 'warn' }
  }
  if (probe.state === 'loading') return { text: '问财页面正在加载…', tone: 'muted' }
  if (input.hasResult) return null
  if (probe.state === 'results') {
    return {
      text: probe.declaredTotal === null
        ? '已到问财结果页，可以读取。'
        : `页面共 ${probe.declaredTotal} 只，可以读取。`,
      tone: 'muted',
    }
  }
  return {
    text: input.desktop ? '请先在下方问财页面完成条件选股。' : '请先在问财页面完成条件选股。',
    tone: 'muted',
  }
}

/** 读取进度；保留“第 x / y 页”供验收脚本识别。 */
function progressLine(progress: WencaiReadProgress): string {
  if (progress.phase === 'starting') return '准备读取当前结果…'
  if (progress.phase === 'restoring') return `正在回到第一页…已读 ${progress.codes} 个`
  if (progress.phase === 'verifying') return `正在核对完整性…已读 ${progress.codes} 个`
  if (progress.phase === 'failed') return progress.message ?? '读取失败'
  const pages = progress.totalPages === null
    ? `第 ${progress.page} 页`
    : `第 ${progress.page} / ${progress.totalPages} 页`
  return `正在读取：${pages} · 已读 ${progress.codes} 个${progress.message === null ? '' : ` · ${progress.message}`}`
}

/** 解析问财来源地址；`about:blank` 等占位地址不会覆盖已保存的地址。 */
function wencaiPage(url: string | null): { url: string; parsed: URL } | null {
  if (url === null) return null
  try {
    const parsed = new URL(url)
    return isWencaiOrigin(parsed.origin) ? { url, parsed } : null
  } catch {
    return null
  }
}

/** 只接受问财来源的页面地址；保留原始字符串用于比较。 */
function wencaiPageUrl(url: string | null): string | null {
  return wencaiPage(url)?.url ?? null
}

/** 问财结果页地址；用于判断 Desktop 是否明确换了一个查询/结果页。 */
function isWencaiResultPath(parsed: URL): boolean {
  return parsed.pathname.includes('/screener/result')
}

/**
 * 打开问财时是否真的发起了新导航：窗口已关闭或目标地址变了才算。
 *
 * 只是复用仍打开的同一结果页属于重新握手，不丢弃上次快照；关闭标签页后用
 * 同一句话重开仍会导航到新页面，必须丢弃旧快照。
 * @param page - 当前承载窗口是否存活、最近一次打开的地址。
 * @param url - 这次要打开的结果页地址。
 */
export function isNewWencaiNavigation(
  page: { windowOpen: boolean; currentUrl: string | null },
  url: string,
): boolean {
  return !page.windowOpen || page.currentUrl !== url
}

/** 问财工作区。 */
export function WencaiWorkspace(props: WencaiWorkspaceProps): React.ReactElement {
  const desktop = React.useMemo(() => desktopBrowser(), [])
  const alive = React.useRef(true)
  const hostRef = React.useRef<HTMLDivElement | null>(null)
  const guestRef = React.useRef<DesktopWencaiGuest | null>(null)
  const webRef = React.useRef<WebWencaiCarrier | null>(null)
  const queryRef = React.useRef('')
  const lastUrlRef = React.useRef<string | null>(null)
  const lastSeenUrlRef = React.useRef<string | null>(null)
  const readPageRef = React.useRef<string | null>(null)
  const readProbeRef = React.useRef<WencaiPageProbe | null>(null)
  const probeAttempts = React.useRef(0)
  const probing = React.useRef(false)

  const [query, setQuery] = React.useState('')
  const [connection, setConnection] = React.useState<WencaiConnectionState>('idle')
  const connecting = connection === 'waiting' || connection === 'opening' || connection === 'approval'
  const [connectionMessage, setConnectionMessage] = React.useState<string | null>(null)
  /** 顶栏回读但页面尚未连接时的一句提示；连接成功后自动不再显示。 */
  const [refreshNotice, setRefreshNotice] = React.useState<string | null>(null)
  const [pageConfirmed, setPageConfirmed] = React.useState(false)
  const notify = React.useContext(BannerContext)
  const [loginNotice, setLoginNotice] = React.useState('')
  // 登录状态每两秒回报一次。只在状态变化时展示，避免横幅消失后再次弹出。
  const lastLoginNotice = React.useRef('')
  const [probe, setProbe] = React.useState<WencaiPageProbe | null>(null)
  const [guestState, setGuestState] = React.useState<DesktopWencaiGuestState>({ phase: 'idle', message: null, url: null, title: null })
  const [guestGeneration, setGuestGeneration] = React.useState(0)
  const [guestRemount, setGuestRemount] = React.useState(0)
  const [progress, setProgress] = React.useState<WencaiReadProgress | null>(null)
  const [result, setResult] = React.useState<WencaiReadResult | null>(null)
  const [reading, setReading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [assistant, setAssistant] = React.useState<WencaiAssistantDescriptor | null>(null)
  const [assistantError, setAssistantError] = React.useState<string | null>(null)
  const [fileError, setFileError] = React.useState<string | null>(null)
  const [pendingHandoff, setPendingHandoff] = React.useState<HandoffOperation | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [hasConnectedOnce, setHasConnectedOnce] = React.useState(false)
  /** 第一次打开问财页后，guest 默认在本次工作台存活期间保留，切页签不重载。 */
  const [everOpened, setEverOpened] = React.useState(props.active)

  React.useEffect(() => {
    if (props.active) setEverOpened(true)
  }, [props.active])

  // Desktop：切回页签后先按旧状态禁用读取，等当前页面重新探测通过再开放。
  React.useEffect(() => {
    if (desktop === null) return
    probeAttempts.current = 0
    setPageConfirmed(false)
  }, [desktop, props.active])

  /** 清掉上一次读取快照及其附带的提示；不碰待核对的交接身份。 */
  const clearResult = React.useCallback((): void => {
    setResult(null)
    setFileError(null)
    setError(null)
    readPageRef.current = null
    readProbeRef.current = null
  }, [])

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  // Web：页面助手包描述（版本与下载入口）只在 Web 端展示。
  React.useEffect(() => {
    if (desktop !== null) return undefined
    let active = true
    void api
      .fetchWencaiAssistant()
      .then((descriptor) => {
        if (active) {
          setAssistant(descriptor)
          setAssistantError(null)
        }
      })
      .catch((cause) => {
        if (active) setAssistantError(messageOf(cause))
      })
    return () => {
      active = false
    }
  }, [desktop])

  // Web 页面承载：一个组件实例一个；release 只断开连接和监听，不关闭用户标签页。
  if (desktop === null && webRef.current === null) {
    webRef.current = new WebWencaiCarrier({
      onState: (state, message) => {
        if (!alive.current) return
        setConnection(state)
        setConnectionMessage(message)
        if (state === 'connected' || state === 'done') setHasConnectedOnce(true)
      },
      onProbe: (next) => {
        if (alive.current) setProbe(next)
      },
    })
  }

  React.useEffect(
    () => () => {
      void webRef.current?.release()
      webRef.current = null
    },
    [],
  )

  // Desktop guest：首次打开问财页后默认保留；切页签不释放，关闭插件/应用才释放。
  const keepGuest = desktop !== null && (props.active || everOpened)
  React.useEffect(() => {
    const host = hostRef.current
    if (!desktop || !keepGuest || !host) return
    const panel = props.surface === 'main' ? host.closest('[data-global-panel]') : null
    if (panel && mainWencai && mainWencai.panel !== panel) disposeMainWencai()
    const saved = panel ? mainWencai : undefined
    const options = saved?.options ?? { bridge: desktop.bridge, loadExtractSource: api.fetchWencaiExtractSource }
    const guest = saved?.guest ?? new DesktopWencaiGuest(options)
    let cancelled = false
    guestRef.current = guest
    const onState = (state: DesktopWencaiGuestState) => {
      if (cancelled || !alive.current || guestRef.current !== guest) return
      const url = wencaiPageUrl(state.url)
      if (url !== null) {
        if (lastSeenUrlRef.current !== null && lastSeenUrlRef.current !== url) {
          setPageConfirmed(false)
          probeAttempts.current = 0
        }
        lastSeenUrlRef.current = url
        lastUrlRef.current = url
      }
      setGuestState(state)
      if (state.phase === 'failed') {
        setPageConfirmed(false)
        setConnection('failed')
        setConnectionMessage(state.message)
      } else if (state.phase === 'ready') {
        setConnection('connected')
        setConnectionMessage(null)
      } else if (state.phase === 'acquiring' || state.phase === 'loading') {
        setPageConfirmed(false)
        setConnection('opening')
        setConnectionMessage(null)
      } else if (state.phase === 'released') {
        setPageConfirmed(false)
      }
    }
    options.onState = onState
    options.onLogin = message => {
      if (lastLoginNotice.current === message) return
      lastLoginNotice.current = message
      if (message === LOGIN_SAVED || message === LOGIN_CLEARED) {
        setLoginNotice('')
        notify(message)
      } else setLoginNotice(message)
    }
    let container = saved?.container ?? host
    if (panel && !saved) {
      container = host.ownerDocument.createElement('div')
      container.className = 'ds-main-wencai-page'
      panel.append(container)
    }
    const ready = saved?.ready ?? guest.attach(container).then(() =>
      guest.load(lastUrlRef.current ?? buildWencaiReadUrl(queryRef.current)))
    if (panel) {
      mainWencai = { panel, container, guest, options, ready }
      container.hidden = false
    }
    if (saved) onState(guest.state)
    void ready.then(async () => {
      if (alive.current && !cancelled && guestRef.current === guest) {
        setGuestGeneration((value) => value + 1)
        const next = await guest.probe()
        if (alive.current && !cancelled && guestRef.current === guest) {
          setProbe(next)
          if (next === null) {
            setPageConfirmed(false)
            setConnection('failed')
            setConnectionMessage('问财页面没有响应，请重新打开问财页面。')
          } else {
            setPageConfirmed(true)
            setConnection('connected')
            setConnectionMessage(null)
          }
        }
      }
    }).catch((cause) => {
      if (!alive.current || cancelled) return
      setPageConfirmed(false)
      setConnection('failed')
      setConnectionMessage(messageOf(cause))
    })
    return () => {
      cancelled = true
      if (options.onState === onState) {
        delete options.onState
        delete options.onLogin
        if (panel) {
          container.hidden = true
          guest.cancelRead()
        } else void guest.release()
      }
      if (guestRef.current === guest) guestRef.current = null
    }
  }, [desktop, keepGuest, guestRemount, props.surface])

  // Web：切走时释放连接和监听（保留问财标签页），并清掉当前页面探测状态。
  React.useEffect(() => {
    if (desktop !== null) return
    if (!props.active) {
      void webRef.current?.release()
      setProbe(null)
    }
  }, [desktop, props.active])

  /**
   * 结果页是 SPA：页面助手报到时通常还在 loading，桌面 guest 的 dom-ready 也不等于结果已渲染。
   * 在“已连接但还不是结果页”时自动重查页面状态，最多约 60 秒；登录页/结果页出现即停止。
   */
  const silentProbe = React.useCallback(async (): Promise<void> => {
    if (probing.current) return
    const carrier = desktop !== null ? guestRef.current : webRef.current
    if (carrier === null) return
    probing.current = true
    try {
      const next = await carrier.probe()
      const current = desktop !== null ? guestRef.current : webRef.current
      if (!alive.current || current !== carrier) return
      if (next !== null) {
        setProbe(next)
        if (desktop !== null) setPageConfirmed(true)
      } else if (desktop !== null) {
        setPageConfirmed(false)
      }
    } catch {
      // 自动重查失败不覆盖已有状态；用户点「重新检查连接」会看到具体原因。
    } finally {
      probing.current = false
    }
  }, [desktop])

  React.useEffect(() => {
    if (!props.active) return undefined
    const confirmed = desktop === null || pageConfirmed
    if ((probe?.state === 'results' || probe?.state === 'login') && confirmed) {
      probeAttempts.current = 0
      return undefined
    }
    if (connection !== 'connected' && connection !== 'opening' && connection !== 'waiting') return undefined
    if (probeAttempts.current >= 40) return undefined
    const timer = setTimeout(() => {
      probeAttempts.current += 1
      void silentProbe()
    }, 1500)
    return () => clearTimeout(timer)
  }, [props.active, probe, connection, desktop, pageConfirmed, silentProbe])

  // Web：用户在外部问财标签页换了问句后，点「重新检查连接」确认到新问句时清掉旧快照。
  React.useEffect(() => {
    if (desktop !== null || result === null) return
    if (probe === null || probe === readProbeRef.current) return
    if (probe.state !== 'results' || probe.query === null || result.query === null) return
    if (probe.query !== result.query) clearResult()
  }, [desktop, probe, result, clearResult])

  // Desktop：嵌入页明确导航到另一个结果页后，旧快照不再代表当前页面。
  React.useEffect(() => {
    if (desktop === null || result === null) return
    const current = wencaiPage(guestState.url)
    if (current === null || !isWencaiResultPath(current.parsed)) return
    if (readPageRef.current === null) return
    if (current.url !== readPageRef.current) clearResult()
  }, [desktop, guestState.url, result, clearResult])

  const openPage = async (): Promise<void> => {
    if (busy || reading || connecting || desktop !== null) return
    setBusy(true)
    setError(null)
    probeAttempts.current = 0
    const url = buildWencaiReadUrl(queryRef.current)
    // 明确发起新查询时旧快照不再代表新导航后的页面；按是否真的换了页面判断，
    // 而不是只比较问句文字（关闭标签页后用同一句话重开也会发起新导航）。
    const carrier = webRef.current
    const navigating = carrier === null || isNewWencaiNavigation(carrier, url)
    if (navigating && result !== null) clearResult()
    lastUrlRef.current = url
    try {
      if (carrier === null) throw new Error('当前浏览器环境不支持打开问财窗口。')
      await carrier.open(queryRef.current)
    } catch (cause) {
      if (alive.current) setError(messageOf(cause))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const recheck = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    probeAttempts.current = 0
    try {
      if (desktop !== null) {
        const guest = guestRef.current
        if (guest === null) throw new Error('受管页面已经释放，请切回本页签重新打开。')
        setPageConfirmed(false)
        const next = await guest.probe()
        if (!alive.current || guestRef.current !== guest) return
        const phase = guest.state.phase
        if (next === null || phase === 'failed' || phase === 'released') {
          setProbe(null)
          setPageConfirmed(false)
          if (next === null) {
            setConnection('failed')
            setConnectionMessage(phase === 'failed' ? guest.state.message : '问财页面没有响应，请重新打开问财页面。')
          } else {
            setConnection('idle')
            setConnectionMessage(null)
          }
          return
        }
        setProbe(next)
        setPageConfirmed(true)
        setConnection('connected')
        setConnectionMessage(null)
      } else {
        const carrier = webRef.current
        if (carrier === null) throw new Error('页面助手还没有连接。')
        const next = await carrier.probe()
        if (alive.current) setProbe(next)
      }
    } catch (cause) {
      if (alive.current) setError(messageOf(cause))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const read = async (): Promise<void> => {
    if (reading || busy) return
    setReading(true)
    clearResult()
    setProgress({ phase: 'starting', page: 0, totalPages: null, codes: 0, declaredTotal: null, message: null })
    try {
      const outcome = desktop !== null
        ? await readDesktop()
        : await readWeb()
      if (!alive.current) return
      setResult(outcome)
      if (desktop === null) {
        readProbeRef.current = probe
      } else {
        const page = wencaiPage(guestState.url) ?? wencaiPage(lastUrlRef.current)
        readPageRef.current = page !== null && isWencaiResultPath(page.parsed) ? page.url : null
      }
      // 不完整结果由结果区独占说明，不再额外写入 error，避免同一事件解释两次。
    } catch (cause) {
      if (alive.current) {
        const reason = messageOf(cause)
        const detail = reason.startsWith('读取失败') ? reason : `读取失败：${reason}`
        const next = desktop === null ? '请回到问财结果页后重试。' : '请回到下方问财结果页后重试。'
        setError(`${detail.replace(/[。.]$/, '')}。${next}`)
      }
    } finally {
      if (alive.current) {
        setReading(false)
        setProgress(null)
      }
    }
  }

  const readDesktop = async (): Promise<WencaiReadResult> => {
    const guest = guestRef.current
    if (guest === null) throw new Error('受管页面已经释放，请切回本页签后重试。')
    return guest.read((next) => {
      if (alive.current) setProgress(next)
    })
  }

  const readWeb = async (): Promise<WencaiReadResult> => {
    const carrier = webRef.current
    if (carrier === null) throw new Error('页面助手还没有连接。')
    return carrier.read((next) => {
      if (alive.current) setProgress(next)
    })
  }

  const register = async (operation: HandoffOperation, retry: boolean): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const { handoff, nextStep } = await registerHandoff(operation, retry)
      if (!alive.current) return
      setPendingHandoff(null)
      props.onGoImport(handoff.stagingId)
      notify(nextStep)
    } catch (cause) {
      if (!alive.current) return
      if (rejected(cause)) {
        setPendingHandoff(null)
        setError(messageOf(cause))
      } else {
        setPendingHandoff(operation)
        setError(null)
      }
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const onHandoff = (): void => {
    if (result === null || busy || pendingHandoff !== null || !isWencaiReadComplete(result)) return
    const question = result.query?.trim()
    const source = Array.from(question ? HANDOFF_SOURCE + ' · ' + question : HANDOFF_SOURCE)
    const operation: HandoffOperation = {
      requestId: crypto.randomUUID(),
      codes: [...result.codes],
      source: source.length > 200 ? source.slice(0, 199).join('') + '…' : source.join(''),
    }
    void register(operation, false)
  }

  const onDownloadTxt = async (): Promise<void> => {
    if (result === null || busy || !isWencaiReadComplete(result)) return
    setBusy(true)
    setError(null)
    setFileError(null)
    try {
      const outcome = await saveCodesTxt(
        props.getFileActions?.(), result.codes, result.query, desktop === null ? 'download' : 'saveAs',
      )
      if (alive.current) notify(outcome.message)
    } catch (cause) {
      if (alive.current) {
        const reason = messageOf(cause)
        setFileError(reason.startsWith('保存 TXT 失败') ? reason : `保存 TXT 失败：${reason}`)
      }
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const onDownloadAssistant = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setAssistantError(null)
    try {
      const blob = await api.fetchWencaiAssistantZip()
      const name = assistant?.zip.filename ?? 'dailyscreen-wencai-assistant.zip'
      const fileActions = props.getFileActions?.()
      if (fileActions !== undefined) {
        const mode = fileActions.canSaveAs ? 'saveAs' : 'download'
        const outcome = await fileActions.save(
          { name, mediaType: 'application/zip', read: async () => blob },
          mode,
        )
        if (outcome.status === 'cancelled') setAssistantError('已取消保存页面助手包。')
        else if (outcome.status === 'saved') setNotice(`页面助手包已保存到 ${outcome.path ?? name}；解压后按下面的步骤加载。`)
        else setNotice(`已交给浏览器下载 ${name}；解压后按下面的步骤加载。`)
      } else {
        const url = URL.createObjectURL(blob)
        try {
          const anchor = document.createElement('a')
          anchor.href = url
          anchor.download = name
          document.body.append(anchor)
          anchor.click()
          anchor.remove()
        } finally {
          setTimeout(() => URL.revokeObjectURL(url), 30_000)
        }
        setNotice(`已开始下载 ${name}；解压后按下面的步骤加载。`)
      }
    } catch (cause) {
      if (alive.current) setAssistantError(messageOf(cause))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const retryGuest = (): void => {
    setError(null)
    setProbe(null)
    setPageConfirmed(false)
    if (mainWencai?.guest === guestRef.current) disposeMainWencai()
    setGuestRemount((value) => value + 1)
  }

  const connected = connection === 'connected' || connection === 'done'

  // 顶栏「刷新」：只重跑已有页面探测，不自动开标签页、不重建 guest、不读取结果。
  useRefreshSignal(props.refreshSignal, props.active, () => {
    if (!connected) {
      setRefreshNotice('还没有连接问财页面：先点「连接」再回读当前页面。')
      return
    }
    setRefreshNotice(null)
    void recheck()
  })
  const resultsReady = probe?.state === 'results'
  const zeroResults = probe?.declaredTotal === 0
  const confirmed = desktop === null || pageConfirmed
  const canRead = !reading && !busy && connected && resultsReady && !zeroResults && confirmed
  const complete = result !== null && isWencaiReadComplete(result)
  const connectPrimary = !connected && !complete
  const readPrimary = canRead && (result === null || !complete) && pendingHandoff === null
  const status = wencaiStatus({
    desktop: desktop !== null,
    connection,
    connectionMessage,
    probe,
    guestPhase: guestState.phase,
    confirmed,
    reading,
    progress,
    hasResult: result !== null,
    hasError: error !== null,
  })
  const showWeb = desktop === null
  const showIntro = result === null && !reading && (showWeb || !connected)
  const panelStyle: React.CSSProperties = showWeb ? card : { ...card, padding: '8px', gap: 4, borderRadius: 12 }
  const actionButton = (primary: boolean): React.CSSProperties => (
    showWeb
      ? button(primary)
      : { ...button(primary), fontSize: textSize.body, padding: '4px 8px', minHeight: 30, borderRadius: 8 }
  )
  const denseErrorText: React.CSSProperties = showWeb ? errorText : { ...errorText, fontSize: textSize.caption }
  const showInstall = showWeb && (
    connection === 'missing'
    || (!hasConnectedOnce && !connected && (connection === 'idle' || connection === 'waiting' || connection === 'opening'))
  )
  const canRetryGuest = !showWeb && (guestState.phase === 'failed' || connection === 'failed')
  const previewCodes = result === null ? [] : result.codes.slice(0, PREVIEW_CODES)
  const moreCodes = result !== null && result.codes.length > previewCodes.length
  const codePreview = result !== null && complete ? (
    <details className="ds-wencai-codes">
      <summary>{showWeb ? `查看代码（${result.codes.length} 个）` : '查看代码'}</summary>
      <div className="ds-wencai-code-list" style={numeric} aria-label="读取到的代码">
        {previewCodes.map((code) => <span key={code}>{code}</span>)}
        {moreCodes ? <span>… 共 {result.codes.length} 个</span> : null}
      </div>
      {moreCodes ? <span style={note}>仅预览前 {PREVIEW_CODES} 个；交接和 TXT 使用完整集合。</span> : null}
    </details>
  ) : null
  const failure = error ?? (connection === 'failed' ? connectionMessage : null)
  const statusLine = status === null ? null : (
    <p className="ds-wencai-status" data-tone={status.tone} role="status">
      {status.text}<span className="ds-wencai-free"> · {FREE_PICKS}</span>
    </p>
  )
  const readControls = (
    <>
      <button
        type="button"
        data-wencai-read=""
        data-wencai-primary={readPrimary ? '' : undefined}
        style={actionButton(readPrimary)}
        disabled={!canRead}
        onClick={() => void read()}
      >
        {reading ? '正在读取…' : '读取结果'}
      </button>
      {showWeb ? null : connected ? (
        <button type="button" style={actionButton(false)} disabled={busy || reading} onClick={() => void recheck()}>
          重新检查连接
        </button>
      ) : canRetryGuest ? (
        <button type="button" style={actionButton(false)} disabled={busy} onClick={retryGuest}>
          重新打开问财页面
        </button>
      ) : null}
    </>
  )

  return (
    <section
      className="ds-wencai-panel"
      style={panelStyle}
      aria-label="问财代码交接"
      data-wencai-workspace=""
      data-wencai-mode={showWeb ? 'web' : 'desktop'}
      data-wencai-connection={connection}
      data-wencai-page-state={probe?.state ?? 'unknown'}
      data-wencai-page-confirmed={confirmed ? 'true' : 'false'}
      data-wencai-declared-total={probe?.declaredTotal === null || probe?.declaredTotal === undefined ? '' : String(probe.declaredTotal)}
      data-wencai-query={probe?.query ?? ''}
    >
      {showIntro ? <>
        {showWeb ? <h2 className="ds-work-area-title">{canRead ? '可以读取问财结果' : connected ? '已连接问财' : '等待连接问财'}</h2> : null}
        <p className="ds-wencai-intro">{INTRO}</p>
      </> : null}

      {showWeb ? (
        <form
          className="ds-wencai-actions"
          onSubmit={(event) => {
            event.preventDefault()
            void openPage()
          }}
        >
          <input
            type="text"
            aria-label="问财问句"
            placeholder="输入问句（可选）"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              queryRef.current = event.target.value
            }}
            style={inputStyle}
          />
          <button
            type="submit"
            style={button(connectPrimary)}
            data-wencai-primary={connectPrimary ? '' : undefined}
            disabled={busy || reading || connecting}
          >
            {connected ? '打开问财结果页' : '连接'}
          </button>
          {connected ? (
            <button type="button" style={button(false)} disabled={busy || reading} onClick={() => void recheck()}>
              重新检查连接
            </button>
          ) : null}
        </form>
      ) : null}

      {showWeb ? (
        <>
          {statusLine}
          {showInstall ? (
            <details className="ds-wencai-install" data-wencai-install="" open={connection === 'missing' || undefined}>
              <summary>首次安装页面助手</summary>
              <div className="ds-wencai-install-body">
                <span style={note}>
                  解压下载的 ZIP，在 Edge 或 Chrome 扩展管理页开启开发人员模式，加载解压后的文件夹；升级时先停用旧助手。
                </span>
                <div style={row}>
                  <button type="button" style={button(false)} disabled={busy} onClick={() => void onDownloadAssistant()}>
                    下载页面助手（ZIP）
                  </button>
                </div>
                {assistantError === null ? null : <span style={errorText}>{assistantError}</span>}
                {notice === null ? null : <span style={note}>{notice}</span>}
              </div>
            </details>
          ) : null}
          <div className="ds-wencai-actions">{readControls}</div>
        </>
      ) : complete ? statusLine : (
        <div className="ds-wencai-toolbar" data-wencai-toolbar="">
          {statusLine ?? <span style={{ flex: 1 }} />}
          <div className="ds-wencai-actions">{readControls}</div>
        </div>
      )}

      {!showWeb && loginNotice ? <span style={note} role="status">{loginNotice}</span> : null}
      {refreshNotice === null || connected ? null : (
        <p className="ds-wencai-status" data-tone="warn" role="status">{refreshNotice}</p>
      )}

      {result === null ? null : complete ? (
        <div
          className="ds-wencai-result"
          data-wencai-result="complete"
          data-wencai-result-codes={String(result.codes.length)}
          data-wencai-result-declared={result.declaredTotal === null ? '' : String(result.declaredTotal)}
          data-wencai-result-pages={String(result.pagesRead)}
        >
          <div className="ds-wencai-result-head" data-wencai-toolbar={showWeb ? undefined : ''}>
            <span className="ds-wencai-result-summary" role="status">
              <strong>已读取 {result.codes.length} 个代码</strong>
              <span style={badge('ok')}>完整</span>
            </span>
            {showWeb ? null : codePreview}
            <div className="ds-wencai-actions" style={{ marginInlineStart: 'auto' }}>
              <button
                type="button"
                style={actionButton(true)}
                data-wencai-primary=""
                disabled={busy || pendingHandoff !== null}
                onClick={onHandoff}
              >
                传入导入页
              </button>
              <button type="button" style={actionButton(false)} disabled={busy} onClick={() => void onDownloadTxt()}>
                下载 TXT
              </button>
              {showWeb ? null : readControls}
            </div>
          </div>
          {showWeb ? codePreview : null}
          {fileError === null ? null : <span style={denseErrorText} role="alert">{fileError}</span>}
        </div>
      ) : (
        <div
          className="ds-wencai-result"
          data-wencai-result="incomplete"
          data-wencai-result-codes={String(result.codes.length)}
          data-wencai-result-declared={result.declaredTotal === null ? '' : String(result.declaredTotal)}
          data-wencai-result-pages={String(result.pagesRead)}
        >
          <strong style={{ color: color.error }}>读取不完整</strong>
          <p style={denseErrorText} role="alert">
            这次读取不完整：{result.reason ?? '结果与页面声明不一致'}。请回到问财结果页后重试；不完整的结果不能交接。
          </p>
        </div>
      )}

      {pendingHandoff === null ? null : (
        <div className="ds-wencai-pending" data-wencai-pending-handoff="">
          <span>上次交接没有拿到确定结果，可以按原请求核对回执，不会重复登记。</span>
          <button
            type="button"
            style={actionButton(false)}
            data-wencai-primary=""
            disabled={busy}
            onClick={() => void register(pendingHandoff, true)}
          >
            核对回执并重试交接
          </button>
        </div>
      )}

      {failure === null ? null : <p style={denseErrorText} role="alert">{failure}</p>}

      {showWeb ? null : (
        <div
          className="ds-wencai-carrier-wrap"
          data-wencai-guest-phase={guestState.phase}
          data-wencai-guest-generation={String(guestGeneration)}
        >
          <div
            ref={hostRef}
            data-wencai-anchor={props.surface === 'main' && props.active ? '' : undefined}
            className="ds-wencai-carrier"
            data-wencai-guest=""
            aria-busy={guestState.phase !== 'ready'}
          />
        </div>
      )}
    </section>
  )
}

const inputStyle: React.CSSProperties = {
  flex: '1 1 220px',
  minWidth: 0,
  boxSizing: 'border-box',
  fontSize: textSize.secondary,
  padding: '8px',
  borderRadius: '8px',
  border: `1px solid ${color.border}`,
  background: 'transparent',
  color: 'inherit',
}

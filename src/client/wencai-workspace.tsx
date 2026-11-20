/**
 * 问财工作区：把当前条件选股结果里的完整股票代码交给导入草稿，或下载同一集合的 TXT。
 *
 * 两种页面承载在这里汇合，界面只认同一份“已读取结果”：
 * - Web：在新窗口打开问财结果页，靠用户安装的页面助手接收代码（跨域页面父窗口读不到 DOM）；
 * - Desktop：使用插件自有租约的受管 webview，页面由宿主批准，插件通过 executeJavaScript
 *   读取同一份结果；切换页签或停用时释放 guest、连接和监听。
 *
 * 这里不发布候选：代码只登记为一次待处理交接，草稿里的「追加 / 替换 / 保留当前编辑」
 * 仍由用户决定，只有明确提交草稿才走既有导入流程。
 * @module client/wencai-workspace
 */

import * as React from 'react'

import {
  buildWencaiReadUrl,
  isWencaiReadComplete,
  WENCAI_MAX_CODES,
  type WencaiAssistantDescriptor,
  type WencaiConnectionState,
  type WencaiPageProbe,
  type WencaiReadProgress,
  type WencaiReadResult,
} from '../contracts/wencai.ts'
import * as api from './api.ts'
import { messageOf } from './error.ts'
import { rejected } from './commands.ts'
import { badge, button, card, cardHeader, cardTitle, color, errorText, mono, note, row, stack } from './theme.ts'
import { WebWencaiCarrier } from './wencai-assistant.ts'
import { DesktopWencaiGuest, desktopBrowser, type DesktopWencaiGuestState } from './wencai-desktop-guest.ts'
import {
  HANDOFF_SOURCE,
  registerHandoff,
  saveCodesTxt,
  type FileActions,
  type HandoffOperation,
} from './wencai-transfer.ts'

export interface WencaiWorkspaceProps {
  /** 工作区是否可见；切走时必须释放 guest/连接与监听。 */
  active: boolean
  /** 宿主公开的文件保存服务读取器；点保存时再取，服务晚于插件装载也能用上。 */
  getFileActions?: () => FileActions | undefined
  /** 交接登记成功后切到导入页，让用户在草稿里选择追加/替换。 */
  onGoImport: () => void
}

/** 读取结果预览的代码数。 */
const PREVIEW_CODES = 24

/** 连接状态的徽标与文案。 */
function connectionTone(state: WencaiConnectionState): 'ok' | 'warn' | 'error' | 'idle' {
  if (state === 'connected' || state === 'done') return 'ok'
  if (state === 'missing' || state === 'failed') return 'error'
  if (state === 'waiting' || state === 'opening' || state === 'reading') return 'warn'
  return 'idle'
}

function connectionLabel(state: WencaiConnectionState, web: boolean): string {
  switch (state) {
    case 'connected': return web ? '页面助手已连接' : '受管页面已就绪'
    case 'waiting': return '等待连接'
    case 'opening': return '正在打开'
    case 'missing': return '没有检测到页面助手'
    case 'reading': return '正在读取'
    case 'done': return '读取完成'
    case 'failed': return '读取失败'
    case 'unavailable': return '当前环境不支持'
    default: return '未连接'
  }
}

function probeLabel(probe: WencaiPageProbe | null): string {
  if (probe === null) return '页面状态未知'
  if (probe.state === 'login') return '问财要求登录'
  if (probe.state === 'results') return probe.declaredTotal === null ? '结果页（总数未知）' : `结果页 · 声明 ${probe.declaredTotal} 只`
  if (probe.state === 'loading') return '页面正在加载'
  return '还不是结果页'
}

function progressLine(progress: WencaiReadProgress): string {
  if (progress.phase === 'starting') return '准备读取当前结果…'
  if (progress.phase === 'restoring') return `正在回到第一页…已读 ${progress.codes} 个`
  if (progress.phase === 'verifying') return `正在核对完整性…已读 ${progress.codes} 个`
  if (progress.phase === 'failed') return progress.message ?? '读取失败'
  const pages = progress.totalPages === null ? `第 ${progress.page} 页` : `第 ${progress.page} / ${progress.totalPages} 页`
  return `读取中：${pages} · 已读 ${progress.codes} 个${progress.message === null ? '' : ` · ${progress.message}`}`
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

  const [query, setQuery] = React.useState('')
  const [connection, setConnection] = React.useState<WencaiConnectionState>(desktop ? 'idle' : 'idle')
  const [connectionMessage, setConnectionMessage] = React.useState<string | null>(null)
  const [probe, setProbe] = React.useState<WencaiPageProbe | null>(null)
  const [guestState, setGuestState] = React.useState<DesktopWencaiGuestState>({ phase: 'idle', message: null, url: null, title: null })
  const [guestGeneration, setGuestGeneration] = React.useState(0)
  const [progress, setProgress] = React.useState<WencaiReadProgress | null>(null)
  const [result, setResult] = React.useState<WencaiReadResult | null>(null)
  const [reading, setReading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [assistant, setAssistant] = React.useState<WencaiAssistantDescriptor | null>(null)
  const [assistantError, setAssistantError] = React.useState<string | null>(null)
  const [fileNotice, setFileNotice] = React.useState<string | null>(null)
  const [handoffNotice, setHandoffNotice] = React.useState<string | null>(null)
  const [pendingHandoff, setPendingHandoff] = React.useState<HandoffOperation | null>(null)
  const [busy, setBusy] = React.useState(false)
  const probeAttempts = React.useRef(0)
  const probing = React.useRef(false)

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

  // Desktop guest：页签可见时挂载，切走立即释放；再回来自动重新 acquire 并加载上次地址。
  React.useEffect(() => {
    if (desktop === null) return undefined
    if (!props.active) {
      const guest = guestRef.current
      guestRef.current = null
      if (guest !== null) {
        void guest.release()
        if (alive.current) {
          setGuestState({ phase: 'released', message: null, url: null, title: null })
        }
      }
      return undefined
    }
    let cancelled = false
    const guest = new DesktopWencaiGuest({
      bridge: desktop.bridge,
      loadExtractSource: api.fetchWencaiExtractSource,
      onState: (state) => {
        if (alive.current) {
          setGuestState(state)
          if (state.phase === 'failed') {
            setConnection('failed')
            setConnectionMessage(state.message)
          } else if (state.phase === 'ready') {
            setConnection('connected')
            setConnectionMessage('受管页面已就绪。')
          } else if (state.phase === 'acquiring' || state.phase === 'loading') {
            setConnection('opening')
            setConnectionMessage(state.message)
          }
        }
      },
    })
    guestRef.current = guest
    void (async () => {
      if (hostRef.current === null) return
      await guest.attach(hostRef.current)
      if (cancelled) {
        await guest.release()
        return
      }
      const url = lastUrlRef.current ?? buildWencaiReadUrl(queryRef.current)
      await guest.load(url)
      if (alive.current) setGuestGeneration((value) => value + 1)
      const next = await guest.probe()
      if (alive.current && !cancelled) {
        setProbe(next)
        setConnection('connected')
        setConnectionMessage(next?.state === 'login'
          ? '请在下方受管页面完成问财登录；登录后点「重新检查」。'
          : next?.state === 'results'
            ? '受管页面已就绪，可以读取当前结果。'
            : '受管页面已打开；请在页面里进入条件选股结果页。')
      }
    })().catch((cause) => {
      if (!alive.current || cancelled) return
      setConnection('failed')
      setConnectionMessage(messageOf(cause))
    })
    return () => {
      cancelled = true
      void guest.release()
      if (guestRef.current === guest) guestRef.current = null
    }
  }, [desktop, props.active])

  // Web：切走时释放连接和监听（保留问财标签页）。
  React.useEffect(() => {
    if (desktop !== null) return
    if (!props.active) void webRef.current?.release()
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
      if (alive.current && next !== null) setProbe(next)
    } catch {
      // 自动重查失败不覆盖已有状态；用户点「重新检查连接」会看到具体原因。
    } finally {
      probing.current = false
    }
  }, [desktop])

  React.useEffect(() => {
    if (!props.active) return undefined
    if (probe?.state === 'results' || probe?.state === 'login') {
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
  }, [props.active, probe, connection, desktop, silentProbe])

  const openPage = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    setNotice(null)
    setFileNotice(null)
    probeAttempts.current = 0
    const url = buildWencaiReadUrl(queryRef.current)
    lastUrlRef.current = url
    try {
      if (desktop !== null) {
        const guest = guestRef.current
        if (guest === null) throw new Error('受管页面还没有准备好，请稍后再试或切换页签重新打开。')
        await guest.load(url)
        const next = await guest.probe()
        if (alive.current) {
          setProbe(next)
          setConnection('connected')
          setConnectionMessage(next?.state === 'login'
            ? '请在下方受管页面完成问财登录；登录后点「重新检查」。'
            : next?.state === 'results'
              ? '受管页面已就绪，可以读取当前结果。'
              : '页面已打开；请在里面进入条件选股结果页。')
        }
      } else {
        const carrier = webRef.current
        if (carrier === null) throw new Error('当前浏览器环境不支持打开问财窗口。')
        await carrier.open(queryRef.current)
      }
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
        const next = await guest.probe()
        if (alive.current) {
          setProbe(next)
          setConnection(next?.state === 'login' ? 'connected' : 'connected')
          setConnectionMessage(next?.state === 'login'
            ? '页面仍在要求登录：完成登录后再点一次「重新检查」。'
            : next?.state === 'results'
              ? '页面已是结果页，可以读取当前结果。'
              : '页面已打开，但还没有结果；请在里面完成条件选股。')
        }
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
    setError(null)
    setNotice(null)
    setResult(null)
    setProgress({ phase: 'starting', page: 0, totalPages: null, codes: 0, declaredTotal: null, message: null })
    try {
      const outcome = desktop !== null
        ? await readDesktop()
        : await readWeb()
      if (!alive.current) return
      setResult(outcome)
      if (!isWencaiReadComplete(outcome)) {
        setError(
          `这次读取不完整：${outcome.reason ?? '结果与页面声明不一致'}。` +
            '没有把当前可见行或部分分页当作完整结果，也不会据此预填草稿。',
        )
      } else {
        setNotice(`已读取完整结果：${outcome.codes.length} 个代码（声明总数 ${outcome.declaredTotal}）。`)
      }
    } catch (cause) {
      if (alive.current) setError(`读取失败：${messageOf(cause)}`)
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
      const handoff = await registerHandoff(operation, retry)
      if (!alive.current) return
      setPendingHandoff(null)
      setHandoffNotice(
        `已把 ${handoff.handoff.codeCount} 个代码登记为一次待处理交接（${handoff.handoff.source}）；` +
          '还没有发布候选。请在导入页的草稿里选择追加、替换或保留当前编辑。',
      )
      props.onGoImport()
    } catch (cause) {
      if (!alive.current) return
      if (rejected(cause)) {
        setPendingHandoff(null)
        setError(messageOf(cause))
      } else {
        setPendingHandoff(operation)
        setError(`交接结果未知：${messageOf(cause)}。可以按原请求核对回执，不会重复登记。`)
      }
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const onHandoff = (): void => {
    if (result === null) return
    const operation: HandoffOperation = {
      requestId: crypto.randomUUID(),
      codes: [...result.codes],
      source: HANDOFF_SOURCE,
    }
    void register(operation, false)
  }

  const onDownloadTxt = async (): Promise<void> => {
    if (result === null || busy) return
    setBusy(true)
    setError(null)
    setFileNotice(null)
    try {
      const outcome = await saveCodesTxt(props.getFileActions?.(), result.codes, result.query)
      if (alive.current) setFileNotice(outcome.message)
    } catch (cause) {
      if (alive.current) setError(messageOf(cause))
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

  const connected = connection === 'connected' || connection === 'done'
  const resultsReady = probe?.state === 'results'
  const canRead = !reading && !busy && connected && resultsReady
  const showWeb = desktop === null
  const previewCodes = result === null ? [] : result.codes.slice(0, PREVIEW_CODES)

  return (
    <div style={stack} data-wencai-connection={connection}>
      <section style={card}>
        <div style={cardHeader}>
          <h2 className="ds-import-heading">问财代码交接</h2>
          <span style={badge(connectionTone(connection))}>{connectionLabel(connection, desktop === null)}</span>
          {desktop === null ? <span style={note}>Web · 页面助手</span> : <span style={note}>Desktop · 受管页面</span>}
          <span style={{ flex: 1 }} />
          {result === null ? null : <span style={badge(isWencaiReadComplete(result) ? 'ok' : 'error')}>
            {isWencaiReadComplete(result) ? `完整 ${result.codes.length} 个代码` : '读取不完整'}
          </span>}
        </div>
        <span style={note}>
          只交接当前条件选股结果里的股票代码（保留前导零），名称、行情等字段不会进入交接数据。
          传入导入页只是登记一次待处理交接，不会立即发布候选；TXT 与「传入导入页」使用同一份代码集合。
        </span>

        <div style={row}>
          <input
            type="text"
            aria-label="问财问句"
            placeholder="可选：输入问句，例如 创120日新高"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              queryRef.current = event.target.value
            }}
            style={inputStyle}
          />
          <button type="button" style={button(true)} disabled={busy} onClick={() => void openPage()}>
            {desktop === null ? '打开问财结果页' : '在受管页面打开'}
          </button>
          <button type="button" style={button(false)} disabled={busy} onClick={() => void recheck()}>
            重新检查连接
          </button>
          {desktop === null ? null : (
            <span style={note}>
              {guestState.phase === 'acquiring' || guestState.phase === 'loading'
                ? '正在准备受管页面…'
                : guestState.phase === 'failed'
                  ? guestState.message ?? '受管页面没有准备好'
                  : guestState.phase === 'released'
                    ? '切回本页签会重新打开受管页面。'
                    : `受管页面：第 ${guestGeneration} 次创建；切换页签或停用即释放。`}
            </span>
          )}
        </div>

        {connectionMessage === null ? null : <span style={note}>{connectionMessage}</span>}
        {probe === null ? null : <span style={note}>页面状态：{probeLabel(probe)}{probe.query === null ? '' : ` · 问句「${probe.query}」`}</span>}
        {desktop === null && probe?.state === 'login' ? (
          <span style={note}>问财要求登录：请在问财窗口完成登录后点「重新检查连接」，再读取结果。</span>
        ) : null}

        {showWeb ? (
          <div style={{ ...stack, gap: '6px', borderTop: `1px solid ${color.border}`, paddingTop: '8px' }}>
            <div style={row}>
              <span style={badge(assistant === null ? 'warn' : 'ok')}>
                {assistant === null ? '页面助手包未读取' : `页面助手 ${assistant.version}`}
              </span>
              <button type="button" style={button(false)} disabled={busy} onClick={() => void onDownloadAssistant()}>
                下载页面助手（ZIP）
              </button>
              {assistantError === null ? null : <span style={errorText}>{assistantError}</span>}
            </div>
            <span style={note}>
              一次安装：解压 ZIP，在 Edge/Chrome 的扩展管理里打开开发者模式，选择「加载解压缩的扩展」，
              指向解压后的文件夹。安装后回到这里点「打开问财结果页」；如果问财窗口已经打开，刷新一次页面再点「重新检查连接」。
            </span>
            {assistant === null || assistant.files.length === 0 ? null : (
              <span style={{ ...note, ...mono }}>
                包内文件：{assistant.files.map((file) => `${file.name}（${file.size} 字节）`).join('、')}
              </span>
            )}
          </div>
        ) : null}

        {desktop === null ? null : (
          <div className="ds-wencai-carrier-wrap">
            <div ref={hostRef} className="ds-wencai-carrier" data-wencai-guest>
              {guestState.phase === 'idle' || guestState.phase === 'released' ? (
                <span style={note}>受管页面在页签可见时创建；这里会显示真实的问财页面。</span>
              ) : null}
            </div>
            <span style={note}>
              {guestState.url === null ? '' : `当前地址：${guestState.url}`}
              {guestState.title === null ? '' : ` · ${guestState.title}`}
            </span>
          </div>
        )}

        <div style={{ ...row, borderTop: `1px solid ${color.border}`, paddingTop: '8px' }}>
          <button type="button" style={button(true)} disabled={!canRead} onClick={() => void read()}>
            {reading ? '正在读取完整结果…' : '读取当前完整结果'}
          </button>
          {reading ? <span style={note}>读取期间请让问财窗口保持打开；会自动翻完当前结果的分页。</span> : null}
          {!reading && !resultsReady ? <span style={note}>先在页面里完成条件选股，停在结果页，再读取。</span> : null}
        </div>
        {progress === null ? null : <span style={{ ...mono, fontSize: '12px' }}>{progressLine(progress)}</span>}
      </section>

      {result === null ? null : (
        <section style={card} data-wencai-result={result.complete ? 'complete' : 'incomplete'}>
          <div style={cardHeader}>
            <h2 className="ds-import-heading">读取结果</h2>
            <span style={badge(isWencaiReadComplete(result) ? 'ok' : 'error')}>
              {isWencaiReadComplete(result) ? '完整' : '不完整'}
            </span>
            {result.query === null ? null : <span style={note}>问句「{result.query}」</span>}
            <span style={note}>声明总数 {result.declaredTotal ?? '未知'} · 读 {result.pagesRead} 页 · {result.codes.length} 个代码</span>
          </div>
          {isWencaiReadComplete(result) ? null : (
            <p style={errorText}>
              这次读取没有满足完整性核对：{result.reason ?? '结果与页面声明不一致'}。
              请回到问财结果页（必要时重新查询）后重试；此时不能交接，避免把部分结果当成完整结果。
            </p>
          )}
          {previewCodes.length === 0 ? null : (
            <div className="ds-wencai-codes" style={mono} aria-label="读取到的代码">
              {previewCodes.map((code) => <span key={code}>{code}</span>)}
              {result.codes.length > previewCodes.length ? <span>… 共 {result.codes.length} 个</span> : null}
            </div>
          )}
          <div style={row}>
            <button
              type="button"
              style={button(true)}
              disabled={busy || !isWencaiReadComplete(result) || result.codes.length > WENCAI_MAX_CODES}
              onClick={onHandoff}
            >
              传入导入页
            </button>
            <button
              type="button"
              style={button(false)}
              disabled={busy || result.codes.length === 0}
              onClick={() => void onDownloadTxt()}
            >
              下载 TXT（{result.codes.length} 个）
            </button>
            {pendingHandoff === null ? null : (
              <button
                type="button"
                style={button(false)}
                disabled={busy}
                onClick={() => void register(pendingHandoff, true)}
              >
                核对回执并重试交接
              </button>
            )}
          </div>
          {handoffNotice === null ? null : <span style={note}>{handoffNotice}</span>}
          {fileNotice === null ? null : <span style={note}>{fileNotice}</span>}
          {notice === null ? null : <span style={{ ...note, ...mono }}>{notice}</span>}
          {error === null ? null : <p style={errorText}>{error}</p>}
        </section>
      )}

      {result === null && (error !== null || notice !== null) ? (
        <section style={card}>
          {notice === null ? null : <span style={note}>{notice}</span>}
          {error === null ? null : <p style={errorText}>{error}</p>}
        </section>
      ) : null}
    </div>
  )
}

const inputStyle: React.CSSProperties = {
  flex: 1,
  minWidth: '220px',
  boxSizing: 'border-box',
  fontSize: '13px',
  padding: '7px 9px',
  borderRadius: '8px',
  border: `1px solid ${color.border}`,
  background: 'transparent',
  color: 'inherit',
}

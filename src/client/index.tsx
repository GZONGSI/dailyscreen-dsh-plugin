/**
 * DailyScreen 插件 client 半体：侧栏条目、独立主区工作台、会话右栏页签与会话页头入口。
 *
 * 工作台本体在 `workbench.tsx`，独立主区与会话右栏共用它；这里只做宿主挂载：
 * - `sidebar.panellist` 的 DailyScreen 条目打开 `main` 槽里的主工作台（沿用旧行为）。
 * - 宿主提供 `sidebarRight` / `sidebarRightTabs` 时注册右栏页签类型与 body；
 *   服务缺失时安静降级，主区照常。
 * - 会话页头注册「工作台」与「挂起/继续」两个小入口。
 *
 * @module client
 */

import * as React from 'react'

import { installCollaborationClient } from './collaboration.tsx'
import { messageOf } from './error.ts'
import { installReferenceSource, type InputActionsLike } from './reference.tsx'
import { SessionHoldAction } from './session-panel.tsx'
import { Workbench, type StartAnalysisOutcome, type WorkbenchHostContext } from './workbench.tsx'
import type { FileActions } from './wencai-transfer.ts'

/** client 侧宿主上下文切片（只声明用到的部分）。 */
interface SlotRegistration {
  name: string
  id?: string
  key?: string
  order?: number
  label?: string | (() => string)
}

interface ClientSlots {
  inject(key: string, callback: () => (() => void) | void): () => void
  register(options: SlotRegistration, component: (props: Record<string, unknown>) => React.ReactNode): () => void
}

interface ClientScope {
  effect(callback: () => (() => void) | void, label?: string): unknown
  get?(name: string): unknown
  slots?: ClientSlots
}

interface ClientContext extends ClientScope {
  slots: ClientSlots
  /** 等服务就绪后再取；服务可能晚于插件装载。 */
  inject?(deps: string[], callback: (scope: Record<string, unknown>) => (() => void) | void): () => void
}

// --- 宿主服务 / 槽位的结构化切片（不 import 宿主包，避免包解析失败） --------

/** 右栏页签类型注册面（`ctx.sidebarRightTabs` 的结构子集）。 */
interface SidebarRightTabsLike {
  register(definition: {
    id: string
    kind: string
    title: (address: string) => string
    keepMounted?: boolean
  }): () => void
}

/** 右栏导航面（`ctx.sidebarRight` 的结构子集）。 */
interface SidebarRightLike {
  mounted?: {
    getSnapshot?(): unknown
    subscribe?(listener: () => void): () => void
  }
  openTab?(kind: string, options?: Record<string, unknown>): void
  isExpanded?(): boolean
  active?(): { kind?: string } | undefined
}

interface UiWorkspaceLike {
  connectWorkspace?(workspaceId: string): Promise<string>
  startSession?(workspaceId?: string): void
  /** 把某个会话选为主列；connectWorkspace 只创建不导航，需要它让 mounted 变成新会话。 */
  openSession?(target: string): void
}

interface SessionReferenceLike {
  release?(): void
}

interface SessionsLike {
  retain?(target: string, options: { source: string }): SessionReferenceLike | undefined
  list?: {
    getSnapshot?(): {
      ids?: readonly unknown[]
      byId?: Record<string, { updatedAt?: unknown } | undefined>
    }
  }
}

interface WorkspaceSummaryLike {
  workspaceId?: unknown
  sessionIds?: readonly unknown[]
}

interface WorkspacesLike {
  list?: {
    getSnapshot?(): { items?: readonly WorkspaceSummaryLike[] }
  }
}

/** 侧栏条目与它打开的主面板共用同一个 id。 */
export const PANEL_ID = 'dailyscreen'

/** 侧栏的全局面板图标槽位（list，id 与主面板 key 对应）。 */
export const SIDEBAR_SLOT = 'sidebar.panellist'

/** 主区域的 keyed 面板槽位（key 是侧栏条目 id）。 */
export const MAIN_SLOT = 'main'

/** 宿主右栏页签的 body 槽位。 */
export const RIGHT_TAB_SLOT = 'sidebar.right.pane.tab'

/** 会话页头的用具槽位（list）。 */
export const HEADER_SLOT = 'conversation.session.header.utilities'

/** 右栏页签实现 id（也是 body 注册的 key）。 */
export const WORKBENCH_TAB_ID = 'dailyscreen-plugin'

/** 右栏页签类型；`ctx.sidebarRight.openTab` 用它打开工作台。 */
export const WORKBENCH_TAB_KIND = 'dailyscreen'

/** 会话页头「工作台」入口的注册 id。 */
export const HEADER_WORKBENCH_ID = 'dailyscreen-workbench'

/** 会话页头「挂起/继续」入口的注册 id。 */
export const HEADER_HOLD_ID = 'dailyscreen-hold'

/** 依赖的宿主 client 服务。右栏与页头入口在 `ctx.inject` 里按可用性注册。 */
export const inject = ['slots']

/**
 * 草稿预填的纯客户端入口。导出它是为了让 `client-bundle.test.ts` 在假宿主里
 * 直接验证三个宿主服务都以正确接收者调用；它不属于宿主消费的模块面。
 */
export { prefillDeliveryDraft } from './collaboration.tsx'

/** 纯函数导出，供 `client-bundle.test.ts` 核对 surface 偏好键与按钮文案映射。 */
export { preferenceKey } from './preferences.ts'
export { holdActionFor } from './session-panel.tsx'

// --- 服务查找 -------------------------------------------------------------

function readService(scope: unknown, name: string): unknown {
  if (typeof scope !== 'object' || scope === null) return undefined
  const get = (scope as { get?: unknown }).get
  if (typeof get === 'function') {
    try {
      const found = (get as (this: unknown, name: string) => unknown).call(scope, name)
      if (found !== undefined) return found
    } catch {
      // 服务尚未装载时 Cordis 的读取可能抛出；按缺失处理。
    }
  }
  return (scope as Record<string, unknown>)[name]
}

function readMounted(sidebarRight: SidebarRightLike): string | null {
  try {
    const value = sidebarRight.mounted?.getSnapshot?.()
    return typeof value === 'string' && value !== '' ? value : null
  } catch {
    return null
  }
}

function workbenchShowing(sidebarRight: SidebarRightLike, sessionId: string): boolean {
  try {
    if (readMounted(sidebarRight) !== sessionId) return false
    if (typeof sidebarRight.isExpanded === 'function' && !sidebarRight.isExpanded()) return false
    const active = typeof sidebarRight.active === 'function' ? sidebarRight.active() : undefined
    return active === undefined ? true : active.kind === WORKBENCH_TAB_KIND
  } catch {
    return false
  }
}

// --- 会话页头：打开工作台 ------------------------------------------------

/** 页头按钮的轻量样式：不依赖工作台内部的 `--ds-*` 变量。 */
const headerButtonStyle: React.CSSProperties = {
  padding: '3px 10px',
  borderRadius: 8,
  border: '1px solid transparent',
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
  fontSize: 12,
  lineHeight: 1.5,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
}

/**
 * 会话页头的「工作台」按钮。会话右栏服务由 inject 闭包捕获（槽组件拿不到 ctx）。
 * @param props - 宿主注入的 sessionId 与闭包捕获的右栏服务。
 */
function WorkbenchHeaderAction(props: {
  sessionId?: string
  sidebarRight: SidebarRightLike
}): React.ReactElement | null {
  const { sessionId, sidebarRight } = props
  const [pressed, setPressed] = React.useState(false)
  const [notice, setNotice] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (sessionId === undefined) return undefined
    const sync = (): void => setPressed(workbenchShowing(sidebarRight, sessionId))
    sync()
    const mounted = sidebarRight.mounted
    if (typeof mounted?.subscribe !== 'function') return undefined
    try {
      return mounted.subscribe(sync)
    } catch {
      return undefined
    }
  }, [sidebarRight, sessionId])

  if (sessionId === undefined) return null

  const open = (): void => {
    try {
      if (typeof sidebarRight.openTab !== 'function') throw new Error('宿主没有提供 sidebarRight.openTab')
      sidebarRight.openTab(WORKBENCH_TAB_KIND)
      setPressed(true)
      setNotice(null)
    } catch (cause) {
      setPressed(false)
      setNotice(`右栏暂时无法打开：${messageOf(cause)}`)
    }
  }

  return (
    <button
      type="button"
      style={headerButtonStyle}
      className="ds-header-workbench"
      aria-label="DailyScreen 工作台"
      aria-pressed={pressed}
      title={notice ?? '在当前会话右栏打开 DailyScreen 工作台'}
      onClick={open}
    >
      工作台
    </button>
  )
}

// --- 主区页头：新建分析会话 ----------------------------------------------

interface PendingWorkbenchOpen {
  /** 等这个会话出现；null 表示等任意新的原生会话（startSession 无参的降级路径）。 */
  sessionId: string | null
  /** `sessionId` 为 null 时用来判断“新的”会话。 */
  before: string | null
  unsubscribe: () => void
  release?: () => void
  timer?: number
}

/** 只保留一个待打开意图：再次点击会取代上一次，不叠加监听。 */
let pendingOpen: PendingWorkbenchOpen | null = null

/** 待打开的右栏页签在 React 提交后再执行；首帧 store 尚未 mint 时会稍后重试。 */
let openRetryTimer: number | undefined

function scheduleWorkbenchTabOpen(sidebarRight: SidebarRightLike, attempt = 0): void {
  openRetryTimer = window.setTimeout(() => {
    openRetryTimer = undefined
    try {
      sidebarRight.openTab?.(WORKBENCH_TAB_KIND)
    } catch (cause) {
      // mounted 先于 React 提交变化：目标会话的右栏 store 可能还没 mint，稍后再试。
      if (attempt < 2) {
        scheduleWorkbenchTabOpen(sidebarRight, attempt + 1)
        return
      }
      console.warn('DailyScreen: 会话打开后自动打开右栏工作台失败', cause)
    }
  }, attempt === 0 ? 0 : 400)
}

function clearPendingOpen(): void {
  const current = pendingOpen
  if (current === null) return
  pendingOpen = null
  if (current.timer !== undefined) window.clearTimeout(current.timer)
  if (openRetryTimer !== undefined) {
    window.clearTimeout(openRetryTimer)
    openRetryTimer = undefined
  }
  try {
    current.unsubscribe()
  } catch {
    // 宿主 observable 的退订失败不影响结果。
  }
  try {
    current.release?.()
  } catch {
    // 引用可能已随宿主代际释放。
  }
}

/**
 * 等 `sidebarRight.mounted` 变成目标会话后打开一次工作台。
 * 订阅挂在 apply 的闭包上，主面板卸载后仍然有效。
 */
function scheduleWorkbenchOpen(
  sidebarRight: SidebarRightLike,
  target: { sessionId: string | null; before: string | null; release?: () => void },
): void {
  clearPendingOpen()
  let unsubscribe: () => void = () => {}
  const attempt = (): void => {
    const current = pendingOpen
    if (current === null) return
    const now = readMounted(sidebarRight)
    const matched = current.sessionId !== null
      ? now === current.sessionId
      : now !== null && now !== current.before
    if (!matched) return
    clearPendingOpen()
    // mounted 先于 React 渲染改变；目标会话的右栏 seat 在同一提交里才 mint store，
    // 所以把 openTab 推到提交之后再执行。
    scheduleWorkbenchTabOpen(sidebarRight)
  }
  const mounted = sidebarRight.mounted
  if (typeof mounted?.subscribe === 'function') {
    try {
      unsubscribe = mounted.subscribe(attempt)
    } catch {
      unsubscribe = () => {}
    }
  }
  pendingOpen = {
    sessionId: target.sessionId,
    before: target.before,
    unsubscribe,
    ...(target.release === undefined ? {} : { release: target.release }),
    timer: window.setTimeout(clearPendingOpen, 10 * 60 * 1000),
  }
  attempt()
}

/**
 * 取当前工作区：优先最近有会话更新的工作区，其次注册表第一项。
 * 拿不到时由调用方退回 `uiWorkspace.startSession()` 无参路径。
 */
function recentWorkspaceId(root: ClientContext): string | undefined {
  const workspaces = readService(root, 'workspaces') as WorkspacesLike | undefined
  const items = workspaces?.list?.getSnapshot?.().items
  if (!Array.isArray(items) || items.length === 0) return undefined
  const sessions = readService(root, 'sessions') as SessionsLike | undefined
  const snapshot = sessions?.list?.getSnapshot?.()
  const updatedAt = (sessionId: unknown): number => {
    if (typeof sessionId !== 'string') return Number.NEGATIVE_INFINITY
    const value = snapshot?.byId?.[sessionId]?.updatedAt
    return typeof value === 'number' && Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY
  }
  let best: string | undefined
  let bestTime = Number.NEGATIVE_INFINITY
  for (const item of items) {
    if (typeof item.workspaceId !== 'string' || item.workspaceId === '') continue
    let latest = Number.NEGATIVE_INFINITY
    for (const sessionId of item.sessionIds ?? []) latest = Math.max(latest, updatedAt(sessionId))
    if (latest > bestTime) {
      bestTime = latest
      best = item.workspaceId
    }
  }
  return best ?? (typeof items[0]?.workspaceId === 'string' ? items[0].workspaceId : undefined)
}

/**
 * 主区「新建分析会话」：创建/复用当前工作区的空白会话，并准备在它成为会话页主体时
 * 自动打开右栏工作台。失败时返回清楚的中文原因与下一步，绝不假装成功。
 * @param root - client 根上下文。
 */
function startAnalysisSession(root: ClientContext): StartAnalysisOutcome | Promise<StartAnalysisOutcome> {
  const uiWorkspace = readService(root, 'uiWorkspace') as UiWorkspaceLike | null
  const sidebarRight = readService(root, 'sidebarRight') as SidebarRightLike | null
  const sessions = readService(root, 'sessions') as SessionsLike | null
  if (sidebarRight === null || typeof sidebarRight.openTab !== 'function' || sidebarRight.mounted === undefined) {
    return {
      ok: false,
      message: '宿主没有提供会话右栏（sidebarRight），无法把工作台挂到分析会话旁。可继续使用独立主区；确认 DSH 版本包含右栏扩展后再试。',
    }
  }
  if (uiWorkspace === null || (typeof uiWorkspace.connectWorkspace !== 'function' && typeof uiWorkspace.startSession !== 'function')) {
    return {
      ok: false,
      message: '宿主没有提供工作区服务（uiWorkspace），无法新建分析会话。请先在 DSH 会话列表新建一个会话，再从会话页头点「工作台」进入。',
    }
  }
  if (sessions === null || typeof sessions.retain !== 'function') {
    return {
      ok: false,
      message: '宿主没有提供会话服务（sessions），无法准备分析会话。请先在 DSH 会话列表新建会话，再从会话页头点「工作台」进入。',
    }
  }
  const workspaceId = typeof uiWorkspace.connectWorkspace === 'function' ? recentWorkspaceId(root) : undefined
  if (workspaceId !== undefined && typeof uiWorkspace.connectWorkspace === 'function') {
    const connect = uiWorkspace.connectWorkspace.bind(uiWorkspace)
    const retain = sessions.retain.bind(sessions)
    return connect(workspaceId).then(
      (sessionId) => {
        if (typeof sessionId !== 'string' || sessionId === '') {
          return {
            ok: false,
            message: '宿主没有返回分析会话标识，无法在右栏打开工作台。请从 DSH 会话列表打开新会话，再从会话页头点「工作台」。',
          } satisfies StartAnalysisOutcome
        }
        let reference: SessionReferenceLike | undefined
        try {
          reference = retain(sessionId, { source: 'dailyscreen.workbench' })
        } catch {
          reference = undefined
        }
        scheduleWorkbenchOpen(sidebarRight, {
          sessionId,
          before: null,
          ...(reference === undefined
            ? {}
            : { release: () => { try { reference?.release?.() } catch { /* 已释放 */ } } }),
        })
        // connectWorkspace 只创建不导航；显式打开新会话，mounted 变化后右栏自动打开。
        let navigated = false
        if (typeof uiWorkspace.openSession === 'function') {
          try {
            uiWorkspace.openSession.bind(uiWorkspace)(sessionId)
            navigated = true
          } catch {
            navigated = false
          }
        }
        return {
          ok: true,
          message: navigated
            ? '已新建分析会话，右栏工作台正在打开。'
            : '已准备好分析会话。在 DSH 会话列表打开它后，DailyScreen 工作台会自动出现在会话右栏。',
        } satisfies StartAnalysisOutcome
      },
      (cause: unknown) => ({
        ok: false,
        message: `新建分析会话失败：${messageOf(cause)}。请确认工作区可用，或在 DSH 会话列表直接新建会话。`,
      } satisfies StartAnalysisOutcome),
    )
  }
  if (typeof uiWorkspace.startSession === 'function') {
    const before = readMounted(sidebarRight)
    try {
      uiWorkspace.startSession.bind(uiWorkspace)()
    } catch (cause) {
      return { ok: false, message: `新建分析会话失败：${messageOf(cause)}。请在 DSH 会话列表直接新建会话。` }
    }
    scheduleWorkbenchOpen(sidebarRight, { sessionId: null, before })
    return { ok: true, message: '已请求新建分析会话；会话打开后，DailyScreen 工作台会自动出现在右栏。' }
  }
  return {
    ok: false,
    message: '宿主没有提供可用的新建会话入口（uiWorkspace.connectWorkspace / startSession）。请在 DSH 会话列表新建会话，再从会话页头点「工作台」。',
  }
}

// --- 会话右栏：工作台页签 -------------------------------------------------

interface WorkbenchTabInfoLike {
  tab?: { visible?: boolean }
  panel?: { isFloating?: boolean }
}

/**
 * 右栏 tab body 的 inputActions 可能是 undefined 或缺少 `captureInsertion`（宿主版本差异）；
 * 只有结构满足时才交给引用按钮，否则按“没有会话输入”降级。
 */
function readInputActions(value: unknown): InputActionsLike | null {
  if (typeof value !== 'object' || value === null) return null
  const capture = (value as { captureInsertion?: unknown }).captureInsertion
  return typeof capture === 'function' ? value as InputActionsLike : null
}

/**
 * 会话右栏的工作台 body：把 sessionId / inputActions 交给共用壳，并在原生 turn
 * 结束时递增一次回读信号。
 * @param props - 宿主 session 槽标准 props（含 useTabInfo / useSession）。
 */
function WorkbenchTabBody(props: {
  sessionId?: unknown
  inputActions?: unknown
  useTabInfo?: unknown
  useSession?: unknown
  host: WorkbenchHostContext
}): React.ReactElement {
  const sessionId = typeof props.sessionId === 'string' ? props.sessionId : undefined
  const inputActions = readInputActions(props.inputActions)
  const useTabInfo = props.useTabInfo as (() => WorkbenchTabInfoLike) | undefined
  const useSession = props.useSession as
    | ((selector: (snapshot: { running?: boolean }) => boolean) => boolean)
    | undefined
  const tabInfo = typeof useTabInfo === 'function' ? useTabInfo() : null
  const running = typeof useSession === 'function' ? useSession((snapshot) => snapshot.running === true) : false
  const visible = tabInfo?.tab?.visible !== false
  const [turnSignal, setTurnSignal] = React.useState(0)
  const wasRunning = React.useRef(running)

  React.useEffect(() => {
    if (wasRunning.current && !running && visible) setTurnSignal((value) => value + 1)
    wasRunning.current = running
  }, [running, visible])

  return (
    <Workbench
      surface="session"
      sessionId={sessionId}
      inputActions={inputActions}
      host={props.host}
      turnSignal={turnSignal}
    />
  )
}

/**
 * 安装右栏页签类型、body 与会话页头「工作台」入口；服务形状不满足时什么都不注册。
 */
function installRightBar(scope: Record<string, unknown>, slots: ClientSlots, host: WorkbenchHostContext): void {
  const sidebarRight = readService(scope, 'sidebarRight') as SidebarRightLike | null
  const tabs = readService(scope, 'sidebarRightTabs') as SidebarRightTabsLike | null
  if (sidebarRight === null || typeof sidebarRight.openTab !== 'function' || sidebarRight.mounted === undefined) return
  if (tabs === null || typeof tabs.register !== 'function') return
  const effect = (scope as { effect?: ClientScope['effect'] }).effect
  if (typeof effect !== 'function') return
  effect.call(scope, () => {
    const disposers: (() => void)[] = []
    try {
      disposers.push(tabs.register({
        id: WORKBENCH_TAB_ID,
        kind: WORKBENCH_TAB_KIND,
        title: () => 'DailyScreen',
        keepMounted: true,
      }))
    } catch (cause) {
      console.warn('DailyScreen: 右栏页签类型注册失败（宿主可能已注册同名类型）。', cause)
      return () => {}
    }
    disposers.push(slots.inject(RIGHT_TAB_SLOT, () => slots.register(
      { name: RIGHT_TAB_SLOT, key: WORKBENCH_TAB_ID },
      (props: Record<string, unknown>) => (
        <WorkbenchTabBody
          sessionId={props.sessionId}
          inputActions={props.inputActions}
          useTabInfo={props.useTabInfo}
          useSession={props.useSession}
          host={host}
        />
      ),
    )))
    disposers.push(slots.inject(HEADER_SLOT, () => slots.register(
      { name: HEADER_SLOT, id: HEADER_WORKBENCH_ID, order: 60 },
      (props: Record<string, unknown>) => (
        <WorkbenchHeaderAction
          sessionId={typeof props.sessionId === 'string' ? props.sessionId : undefined}
          sidebarRight={sidebarRight}
        />
      ),
    )))
    return () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {
          // 单项交还失败不阻断其余清理。
        }
      }
    }
  }, 'dailyscreen:rightbar')
}

/**
 * client 半体加载入口。
 * @param ctx - 宿主 client 上下文。
 */
export function apply(ctx: ClientContext): void {
  // 公共文件保存服务由宿主应用提供，可能晚于插件挂载。
  const fileActions: { current: FileActions | undefined } = { current: undefined }
  const direct = readService(ctx, 'fileActions') as FileActions | undefined
  if (direct !== undefined) fileActions.current = direct
  if (typeof ctx.inject === 'function') {
    ctx.effect(() => {
      const dispose = ctx.inject!(['fileActions'], (child) => {
        fileActions.current = readService(child, 'fileActions') as FileActions | undefined
        return () => {
          fileActions.current = undefined
        }
      })
      return typeof dispose === 'function' ? dispose : () => {}
    }, 'dailyscreen:file-actions')
  }
  const getFileActions = (): FileActions | undefined => fileActions.current

  // 协作入口在按钮/面板渲染时才解析宿主服务；服务晚于插件装载也能生效。
  ctx.effect(() => installCollaborationClient(ctx), 'dailyscreen:collaboration-client')
  // 原生引用的 `@` 源：宿主没有 inputTriggers 时函数自己返回空卸载函数，不抛错。
  ctx.effect(() => {
    const dispose = installReferenceSource(ctx)
    return typeof dispose === 'function' ? dispose : () => {}
  }, 'dailyscreen:reference-source')

  ctx.effect(
    () =>
      ctx.slots.inject(SIDEBAR_SLOT, () =>
        ctx.slots.register({ name: SIDEBAR_SLOT, id: PANEL_ID, order: 40, label: () => 'DailyScreen' }, DailyScreenIcon),
      ),
    'dailyscreen:sidebar',
  )
  ctx.effect(
    () =>
      ctx.slots.inject(MAIN_SLOT, () =>
        ctx.slots.register({ name: MAIN_SLOT, key: PANEL_ID }, () => (
          <Workbench
            surface="main"
            host={ctx}
            getFileActions={getFileActions}
            onStartAnalysis={() => startAnalysisSession(ctx)}
          />
        )),
      ),
    'dailyscreen:panel',
  )

  // 会话页头的挂起/继续入口不依赖右栏服务：没有协作路由时按钮自己在运行时安静消失。
  ctx.effect(
    () =>
      ctx.slots.inject(HEADER_SLOT, () =>
        ctx.slots.register({ name: HEADER_SLOT, id: HEADER_HOLD_ID, order: 61 }, (props: Record<string, unknown>) => (
          <SessionHoldAction sessionId={typeof props.sessionId === 'string' ? props.sessionId : undefined} />
        )),
      ),
    'dailyscreen:session-hold',
  )

  // 右栏页签类型、body 与页头「工作台」入口：宿主没有右栏服务时安静降级（主区照常）。
  if (typeof ctx.inject === 'function') {
    ctx.effect(() => {
      const dispose = ctx.inject!(['sidebarRight', 'sidebarRightTabs'], (scope) => {
        installRightBar(scope, ctx.slots, ctx)
      })
      return typeof dispose === 'function' ? dispose : () => {}
    }, 'dailyscreen:rightbar')
  }

  // 插件停用时丢掉待打开的右栏意图与计时器，避免卸载后还去调用宿主服务。
  ctx.effect(() => () => {
    clearPendingOpen()
    if (openRetryTimer !== undefined) {
      window.clearTimeout(openRetryTimer)
      openRetryTimer = undefined
    }
  }, 'dailyscreen:pending-open')
}

/** 侧栏条目的图标（尺寸与选中态由宿主传入）。 */
function DailyScreenIcon(props: { size?: number; active?: boolean }): React.ReactElement {
  const size = props.size ?? 18
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={props.active === true ? 2 : 1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="13" rx="2" />
      <path d="M7 20h10" />
      <path d="M7 8.5h4l2 3 2-5 2 2h0" />
    </svg>
  )
}

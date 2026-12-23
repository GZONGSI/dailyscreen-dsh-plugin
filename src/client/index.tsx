/**
 * DailyScreen 插件 client 半体：侧栏条目、独立主区工作台与会话右栏页签。
 *
 * 工作台本体在 `workbench.tsx`，独立主区与会话右栏共用它；这里只做宿主挂载：
 * - `sidebar.panellist` 的 DailyScreen 条目打开 `main` 槽里的主工作台（沿用旧行为）。
 * - 宿主提供 `sidebarRight` / `sidebarRightTabs` 时注册右栏页签类型与 body；
 *   会话内入口是右栏「开始」页里与工作区文件、新建终端、浏览器同级的「DailyScreen 工作台」
 *   卡片（页签类型自带的 `guide` 条目），不再占「更多工具」子菜单；服务缺失时安静降级，主区照常。
 * - 挂起/继续只在工作台「插件设置 → 运行与诊断 → 协作诊断」里提供，不占会话页头。
 *
 * @module client
 */

import { BusinessControl } from './business.tsx'
import * as React from 'react'

import { PLUGIN_ID } from '../contracts/api.ts'
import { installCollaborationClient } from './collaboration.tsx'
import { messageOf } from './error.ts'
import { installReferenceSource, type InputActionsLike } from './reference.tsx'
import { Workbench, type StartAnalysisOutcome, type WorkbenchHostContext } from './workbench.tsx'
import { disposeMainWencai } from './wencai-workspace.tsx'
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
    /** 「开始」页的入口卡片；与宿主内置页签同级，而不是「更多工具」里的行。 */
    guide?: readonly SidebarRightGuideEntryLike[]
  }): () => void
}

/** 「开始」页里的一张入口卡片（`SidebarRightTabDefinition.guide` 的结构子集）。 */
interface SidebarRightGuideEntryLike {
  id: string
  order: number
  title: () => string
  description?: () => string
  icon?: (props: { size?: number; active?: boolean; className?: string }) => React.ReactNode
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
      byId?: Record<string, { updatedAt?: unknown; origin?: string } | undefined>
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

/** 右栏页签实现 id（也是 body 注册的 key），与插件 id 保持一致。 */
export const WORKBENCH_TAB_ID = PLUGIN_ID

/** 右栏页签类型；`ctx.sidebarRight.openTab` 用它打开工作台。 */
export const WORKBENCH_TAB_KIND = 'dailyscreen'

/** 工作台页签标题，也是「开始」页入口卡片的标题。 */
export const WORKBENCH_TITLE = 'DailyScreen 工作台'

/** 「开始」页入口卡片的 id（在页签类型内唯一）。 */
export const GUIDE_ENTRY_ID = 'workbench'

/** 依赖的宿主 client 服务。右栏页签在 `ctx.inject` 里按可用性注册。 */
export const inject = ['slots', 'remote', 'remote.workspaceFiles', 'remote.skills']

/**
 * 草稿预填的纯客户端入口。导出它是为了让 `client-bundle.test.ts` 在假宿主里
 * 直接验证三个宿主服务都以正确接收者调用；它不属于宿主消费的模块面。
 */
export { prefillDeliveryDraft } from './collaboration.tsx'

/** 纯函数导出，供 `client-bundle.test.ts` 核对 surface 偏好键与按钮文案映射。 */
export { preferenceKey } from './preferences.ts'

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

/**
 * 右栏页签类型：页签本体、标题与「开始」页入口卡片一次注册。
 * 不注册 `sidebar.right.tab.guide.actions`——那是「更多工具」子菜单，入口不应藏在那里。
 * @param tabs - 右栏页签类型注册面。
 * @returns 交还注册的函数。
 */
function registerWorkbenchTab(tabs: SidebarRightTabsLike): () => void {
  return tabs.register({
    id: WORKBENCH_TAB_ID,
    kind: WORKBENCH_TAB_KIND,
    title: () => WORKBENCH_TITLE,
    keepMounted: true,
    guide: [{
      id: GUIDE_ENTRY_ID,
      // 文件 10、终端 20、浏览器 30 之后，作为第四张同级卡片。
      order: 40,
      title: () => WORKBENCH_TITLE,
      description: () => '办理候选、观察组、行情与监控',
      icon: DailyScreenIcon,
    }],
  })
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
      message: '宿主没有提供工作区服务（uiWorkspace），无法新建分析会话。请先在 DSH 会话列表新建一个会话，再从输入框左侧点「DailyScreen 工作台」进入。',
    }
  }
  if (sessions === null || typeof sessions.retain !== 'function') {
    return {
      ok: false,
      message: '宿主没有提供会话服务（sessions），无法准备分析会话。请先在 DSH 会话列表新建会话，再从输入框左侧点「DailyScreen 工作台」进入。',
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
            message: '宿主没有返回分析会话标识，无法在右栏打开工作台。请从 DSH 会话列表打开新会话，再从输入框左侧点「DailyScreen 工作台」。',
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
          requiresNavigation: !navigated,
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
    message: '宿主没有提供可用的新建会话入口（uiWorkspace.connectWorkspace / startSession）。请在 DSH 会话列表新建会话，再从输入框左侧点「DailyScreen 工作台」。',
  }
}

// --- 会话右栏：工作台页签 -------------------------------------------------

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
  const useSession = props.useSession as
    | ((selector: (snapshot: { running?: boolean }) => boolean) => boolean)
    | undefined
  const running = typeof useSession === 'function' ? useSession((snapshot) => snapshot.running === true) : false
  const [turnSignal, setTurnSignal] = React.useState(0)
  const wasRunning = React.useRef(running)

  React.useEffect(() => {
    // 右栏被宿主隐藏时 turn 仍会结束：信号照常推进，恢复可见后由工作台按信号补读；
    // 隐藏期间的回读只是一次只读请求，不会移动人工浏览位置。
    if (wasRunning.current && !running) setTurnSignal((value) => value + 1)
    wasRunning.current = running
  }, [running])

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
 * 安装右栏页签类型、body 与「开始」页入口卡片（会话内入口）；服务形状不满足时
 * 什么都不注册（主区照常）。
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
      disposers.push(registerWorkbenchTab(tabs))
    } catch (cause) {
      console.warn('DailyScreen: 右栏页签类型注册失败（宿主可能已注册同名类型）。', cause)
      return () => {}
    }
    const available = ({ sessionId }: { sessionId: string }) => {
      const sessions = readService(host, 'sessions') as SessionsLike | undefined
      const summary = sessions?.list?.getSnapshot?.().byId?.[sessionId]
      return !!sessionId && readMounted(sidebarRight) === sessionId && summary?.origin !== 'subagent'
    }
    const open = (session: { sessionId: string }) => {
      if (available(session)) sidebarRight.openTab?.(WORKBENCH_TAB_KIND)
    }
    const inject = (host as ClientContext).inject
    if (inject) disposers.push(inject.call(host, ['commandUi'], services => {
      const commands = readService(services, 'commandUi') as { register(spec: unknown): () => void }
      try {
        return commands.register({
          name: 'dailyscreen', label: () => '启用 DailyScreen',
          description: () => '打开当前会话的研究工作台', available,
          ui: { kind: 'action', run: open },
        })
      } catch (cause) {
        console.warn('DailyScreen 命令不可用，请通过输入框按钮打开工作台。', cause)
      }
    }) ?? (() => {}))
    disposers.push(slots.inject('conversation.input.left', () => slots.register(
      { name: 'conversation.input.left', id: 'dailyscreen-research', order: 40, label: () => 'DailyScreen' },
      ({ sessionId }) => typeof sessionId === 'string' && available({ sessionId }) ? (
        <BusinessControl key={sessionId} sessionId={sessionId} current={() => available({ sessionId })}
          open={() => open({ sessionId })} icon={<DailyScreenIcon size={16} />} />
      ) : null,
    )))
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
  ctx.effect(() => disposeMainWencai, 'dailyscreen:wencai')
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

  // 右栏页签类型、body 与输入工具行入口：宿主没有右栏服务时安静降级（主区照常）。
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

/** 侧栏条目与右栏「开始」页卡片的图标（尺寸与选中态由宿主传入）。 */
function DailyScreenIcon(props: { size?: number; active?: boolean; className?: string }): React.ReactElement {
  const size = props.size ?? 18
  return (
    <svg
      className={props.className}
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

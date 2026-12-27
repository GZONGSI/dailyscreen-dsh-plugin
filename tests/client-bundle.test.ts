/**
 * 客户端半体的运行时验证：真的用 esbuild 打出浏览器包，在 vm 里按宿主约定执行，
 * 断言它注册了侧栏条目、主面板与会话右栏页签，并且 disposer 会把
 * 注册交还。
 *
 * 只读源码字符串（`includes('sidebar.panellist')`）证明不了任何运行时行为，
 * 所以这里把产物跑一遍——这也是「面板注册」这条验收能被自动化核对的原因。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'

import { build } from 'esbuild'

import { repoRoot } from './harness.ts'

interface Registration {
  name: string
  options: { name?: string; id?: string; key?: string; order?: number; label?: unknown }
  component: unknown
}

interface GuideEntryRegistration {
  id?: string
  order?: number
  title?: unknown
  description?: unknown
  icon?: unknown
}

interface TabTypeRegistration {
  id?: string
  kind?: string
  title?: unknown
  keepMounted?: boolean
  guide?: readonly GuideEntryRegistration[]
}

interface ReferenceSourceRegistration {
  trigger?: string
  name?: string
  order?: number
}

interface Effect {
  label?: string
  dispose?: () => void
}

interface LoadedModule {
  id?: string
  apply?: (ctx: unknown) => void
  inject?: string[]
  prefillDeliveryDraft?: (
    sessionId: string,
    prompt: string,
    whenDraftExists: 'keep' | 'append' | 'replace',
    parentSessionId?: string | null,
  ) => Promise<unknown>
  preferenceKey?: (key: string, surface?: 'main' | 'session') => string
}

/** 假的 React：只要能被调用、返回可识别的结构即可，不需要真实渲染。 */
const reactStub = {
  createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
  Fragment: 'fragment',
  createContext: (initial: unknown) => ({ Provider: 'provider', Consumer: 'consumer', _current: initial }),
  useContext: (context: { _current?: unknown } | null) => context?._current,
  useState: (initial: unknown) => [initial, () => undefined],
  useEffect: () => undefined,
  useLayoutEffect: () => undefined,
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
  useRef: (initial: unknown) => ({ current: initial }),
  useId: () => 'id',
}

async function bundleClient(): Promise<string> {
  const result = await build({
    entryPoints: [path.join(repoRoot, 'src', 'client', 'index.tsx')],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: 'chrome110',
    jsx: 'transform',
    jsxFactory: 'React.createElement',
    jsxFragment: 'React.Fragment',
    // 与 scripts/build.mjs 一致：空 tsconfigRaw 才能让 createElement 生效，
    // 否则 esbuild 采信 tsconfig 的 react-jsx，产物会 require 'react/jsx-runtime'。
    tsconfigRaw: '{}',
    external: ['react'],
    loader: { '.css': 'text', '.svg': 'dataurl' },
    logLevel: 'silent',
    absWorkingDir: repoRoot,
  })
  const output = result.outputFiles?.[0]
  assert.ok(output !== undefined, 'esbuild 应当产出客户端包')
  assert.equal(
    output.text.includes('jsx-runtime'),
    false,
    '客户端产物不得依赖 react/jsx-runtime：宿主模块表只保证有 react',
  )
  return output.text
}

/**
 * 一个最小宿主沙箱：记录插件注册了什么、暴露 React 与模块加载器。
 * `rightbar: false` 时不提供 `sidebarRight` / `sidebarRightTabs`，用来核对降级路径。
 */
function createHarness(options: { rightbar?: boolean } = {}) {
  const withRightbar = options.rightbar !== false
  const registrations: Registration[] = []
  const tabTypes: TabTypeRegistration[] = []
  const sources: ReferenceSourceRegistration[] = []
  const effects: Effect[] = []
  const injectCalls: string[][] = []
  const state: { loaded: LoadedModule | null; entryId: string | null } = { loaded: null, entryId: null }

  const slots = {
    inject(_key: string, callback: () => (() => void) | void): () => void {
      const dispose = callback()
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
    register(options: Registration['options'], component: unknown): () => void {
      const registration: Registration = { name: options.name ?? '', options, component }
      registrations.push(registration)
      return () => {
        const index = registrations.indexOf(registration)
        if (index >= 0) registrations.splice(index, 1)
      }
    },
  }

  const calls = {
    retain: 0,
    draft: 0,
    opened: '',
    rightbarOpens: 0,
    rightbarKind: '',
    startSessions: 0,
  }
  const sessions = {
    closed: false,
    list: { getSnapshot: () => ({ ids: [], byId: {} }) },
    retain(this: unknown, sessionId: string, options: { source: string }) {
      // 模拟宿主 ClientSessions.retain：方法体读取 this.closed。裸调用会丢 this 并抛出
      // "Cannot read properties of undefined (reading 'closed')"，正是真实窗口的失败形态。
      assert.equal(this, sessions, 'sessions.retain 必须以 sessions 为接收者')
      assert.equal(options.source, 'dailyscreen.delivery')
      calls.retain += 1
      return {
        ready: Promise.resolve({ sessionId }),
        release: () => undefined,
      }
    },
  }
  const conversation = {
    input: {
      requestDraftInitialization(this: unknown, _binding: unknown, _options: unknown) {
        assert.equal(this, conversation.input, 'requestDraftInitialization 必须以 input 为接收者')
        calls.draft += 1
        return 'applied'
      },
    },
  }
  const uiWorkspace = {
    openSession(this: unknown, sessionId: string) {
      assert.equal(this, uiWorkspace, 'openSession 必须以 uiWorkspace 为接收者')
      calls.opened = sessionId
    },
    startSession(this: unknown, _workspaceId?: string) {
      assert.equal(this, uiWorkspace, 'startSession 必须以 uiWorkspace 为接收者')
      calls.startSessions += 1
    },
    connectWorkspace(this: unknown, _workspaceId: string) {
      assert.equal(this, uiWorkspace, 'connectWorkspace 必须以 uiWorkspace 为接收者')
      return Promise.resolve('session-from-connect')
    },
  }
  const workspaces = {
    list: { getSnapshot: () => ({ items: [] }) },
  }

  const mountedListeners = new Set<() => void>()
  let mountedValue: string | undefined
  const sidebarRight = {
    mounted: {
      getSnapshot: () => mountedValue,
      subscribe(listener: () => void) {
        mountedListeners.add(listener)
        return () => {
          mountedListeners.delete(listener)
        }
      },
    },
    openTab(this: unknown, kind: string) {
      assert.equal(this, sidebarRight, 'sidebarRight.openTab 必须以 sidebarRight 为接收者')
      calls.rightbarOpens += 1
      calls.rightbarKind = kind
    },
    isExpanded: () => false,
    active: () => undefined,
  }
  const sidebarRightTabs = {
    register(this: unknown, definition: TabTypeRegistration) {
      assert.equal(this, sidebarRightTabs, 'sidebarRightTabs.register 必须以 sidebarRightTabs 为接收者')
      tabTypes.push(definition)
      return () => {
        const index = tabTypes.indexOf(definition)
        if (index >= 0) tabTypes.splice(index, 1)
      }
    },
  }
  const inputTriggers = {
    registerSource(this: unknown, source: ReferenceSourceRegistration) {
      assert.equal(this, inputTriggers, 'inputTriggers.registerSource 必须以 inputTriggers 为接收者')
      sources.push(source)
      let active = true
      return () => {
        if (!active) return
        active = false
        const index = sources.indexOf(source)
        if (index >= 0) sources.splice(index, 1)
      }
    },
  }

  const services: Record<string, unknown> = {
    sessions,
    conversation,
    uiWorkspace,
    workspaces,
    inputTriggers,
    ...(withRightbar ? { sidebarRight, sidebarRightTabs } : {}),
  }

  const context: Record<string, unknown> = {
    get(name: string): unknown {
      return services[name]
    },
    effect(callback: () => (() => void) | void, label?: string): void {
      const effect: Effect = { label }
      const dispose = callback()
      if (typeof dispose === 'function') effect.dispose = dispose
      effects.push(effect)
    },
    slots,
    locale: { register: () => undefined },
    inject(deps: string[], callback: (scope: Record<string, unknown>) => (() => void) | void): (() => void) | void {
      injectCalls.push([...deps])
      // 与 Cordis 的依赖门控一致：服务不齐就不调用回调（静默等待）。
      if (!deps.every((name) => services[name] !== undefined)) return undefined
      return callback(context)
    },
  }
  // Cordis 把服务也暴露为 ctx 上的属性；引用源注册直接读 `scope.inputTriggers`。
  Object.assign(context, services)

  const requireReact = (id: string): unknown => {
    if (id === 'react') return reactStub
    throw new Error(`客户端包不该 require(${id})`)
  }

  const sandbox: Record<string, unknown> = {
    React: reactStub,
    require: requireReact,
    window: {
      __ModuleLoader__: {
        load(entry: { id?: string; factory: (require: (id: string) => unknown) => unknown }) {
          state.entryId = entry.id ?? null
          state.loaded = entry.factory(requireReact) as LoadedModule | null
        },
      },
      setTimeout,
      clearTimeout,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    },
    console,
    setTimeout,
    clearTimeout,
    AbortSignal,
    navigator: { userAgent: 'node', userAgentData: undefined },
    fetch: async () => new Response('{}', { status: 200 }),
    crypto: { randomUUID: () => 'uuid-from-test' },
  }

  vm.createContext(sandbox)
  return {
    context,
    registrations,
    tabTypes,
    sources,
    effects,
    injectCalls,
    state,
    calls,
    run(script: string): void {
      new vm.Script(script).runInContext(sandbox)
    },
  }
}

/** 断言：侧栏条目、主面板、右栏页签 body 都在，且会话内入口只靠右栏页签菜单。 */
function expectWorkbench(registrations: Registration[]): void {
  const names = registrations.map((entry) => entry.name)
  assert.ok(names.includes('sidebar.panellist'), '应当注册侧栏条目')
  assert.ok(names.includes('main'), '应当注册主面板')
  assert.ok(names.includes('sidebar.right.pane.tab'), '应当注册会话右栏页签 body')
  assert.equal(
    registrations.some((entry) => entry.name === 'conversation.input.left'),
    true,
    '普通会话提供研究范围入口',
  )
  assert.equal(
    registrations.some((entry) => entry.name === 'conversation.session.header.utilities'),
    false,
    '会话页头不应再占工作台或挂起入口（挂起/继续在协作诊断里）',
  )
  assert.equal(
    registrations.some((entry) => entry.name === 'conversation.session.header.corner'),
    false,
    '不得占用会话页头的 corner 槽（会把官方右栏展开按钮顶掉）',
  )

  const sidebar = registrations.find((entry) => entry.name === 'sidebar.panellist')
  assert.ok(sidebar !== undefined)
  assert.equal(sidebar.options.id, 'dailyscreen')
  assert.equal(sidebar.options.order, 40)
  assert.equal(typeof sidebar.options.label, 'function')
  assert.equal((sidebar.options.label as () => string)(), 'DailyScreen')
  assert.equal(typeof sidebar.component, 'function')

  const panel = registrations.find((entry) => entry.name === 'main')
  assert.ok(panel !== undefined)
  assert.equal(panel.options.key, 'dailyscreen', '侧栏 id 与主面板 key 必须一致，否则点了不打开')
  assert.equal(typeof panel.component, 'function')

  const body = registrations.find((entry) => entry.name === 'sidebar.right.pane.tab')
  assert.ok(body !== undefined)
  assert.equal(body.options.key, 'dailyscreen-dsh-plugin', '右栏 body 的 key 必须是页签类型 id')
  assert.equal(typeof body.component, 'function')

  assert.equal(
    registrations.some((entry) => entry.name === 'sidebar.right.tab.guide.actions'),
    false,
    '会话内入口不应放进右栏「更多工具」子菜单，应与工作区文件/终端/浏览器同级',
  )
}

test('客户端半体在假宿主里注册工作台槽位与右栏「开始」页卡片，并随停用交还', async () => {
  const code = await bundleClient()

  // 1) 真实构建产物：必须按宿主约定自注册，并带正确的包名与 apply。
  const shipped = createHarness()
  const dist = readFileSync(path.join(repoRoot, 'dist', 'client.js'), 'utf8')
  assert.equal(dist.includes('jsx-runtime'), false, 'dist/client.js 也不得依赖 react/jsx-runtime')
  shipped.run(dist)

  assert.ok(shipped.state.loaded !== null, 'dist/client.js 必须通过 __ModuleLoader__ 自注册')
  assert.equal(shipped.state.entryId, 'dailyscreen-dsh-plugin')
  assert.ok(shipped.state.loaded.inject?.includes('remote:workspaceFiles'))
  const startup = shipped.state.loaded.apply
  assert.equal(typeof startup, 'function', '客户端半体必须导出 apply')
  assert.ok(startup !== undefined)

  startup(shipped.context)
  expectWorkbench(shipped.registrations)

  // 右栏页签类型：id/kind/title/keepMounted 与打开入口使用的 kind 一致。
  assert.equal(shipped.tabTypes.length, 1, '必须注册一个右栏页签类型')
  assert.equal(shipped.tabTypes[0]?.id, 'dailyscreen-dsh-plugin')
  assert.equal(shipped.tabTypes[0]?.kind, 'dailyscreen')
  assert.equal(shipped.tabTypes[0]?.keepMounted, true)
  assert.equal(typeof shipped.tabTypes[0]?.title, 'function')
  assert.equal((shipped.tabTypes[0]?.title as (address: string) => string)(''), 'DailyScreen 工作台')
  // 「开始」页入口：页签类型自带 guide 卡片，与工作区文件（10）、新建终端（20）、浏览器（30）同级。
  const guide = shipped.tabTypes[0]?.guide
  assert.ok(Array.isArray(guide) && guide.length === 1, '右栏页签类型应自带一张「开始」页入口卡片')
  assert.equal(guide[0]?.id, 'workbench')
  assert.equal(guide[0]?.order, 40, '入口卡片应排在浏览器之后，同属顶层卡片')
  assert.equal(typeof guide[0]?.title, 'function')
  assert.equal((guide[0]?.title as () => string)(), 'DailyScreen 工作台')
  assert.equal(typeof guide[0]?.description, 'function')
  assert.equal(typeof guide[0]?.icon, 'function')
  assert.ok(
    shipped.injectCalls.some((deps) => deps.includes('sidebarRight') && deps.includes('sidebarRightTabs')),
    '右栏注册必须在 sidebarRight/sidebarRightTabs 的 inject 作用域里',
  )

  // 原生 `@` 引用源：恰好一个，trigger/name 与进程内路由键一致。
  assert.equal(shipped.sources.length, 1, '应当注册一个 @ 引用源')
  assert.equal(shipped.sources[0]?.trigger, '@')
  assert.equal(shipped.sources[0]?.name, 'dailyscreen')

  for (const effect of shipped.effects) effect.dispose?.()
  assert.equal(shipped.registrations.length, 0, '停用后注册必须交还')
  assert.equal(shipped.tabTypes.length, 0, '停用后右栏页签类型必须交还')
  assert.equal(shipped.sources.length, 0, '停用后引用源必须交还')

  // 2) 现打的源码产物：证明当前源码（而不只是过期的 dist）也符合约定。
  const fresh = createHarness()
  fresh.run(
    `window.__ModuleLoader__.load({ id: 'dailyscreen-dsh-plugin', factory: function (require) { var module = { exports: {} }; var exports = module.exports; ${code} ; return module.exports; } })`,
  )
  const freshModule = fresh.state.loaded
  assert.ok(freshModule !== null)
  assert.equal(typeof freshModule.apply, 'function')
  freshModule.apply?.(fresh.context)
  expectWorkbench(fresh.registrations)

  // 纯函数：两面的偏好键互不覆盖。
  assert.equal(freshModule.preferenceKey?.('tab', 'main'), 'dailyscreen.workbench.tab')
  assert.equal(freshModule.preferenceKey?.('tab', 'session'), 'dailyscreen.workbench.tab.session')
})

test('宿主没有右栏服务时安静降级：只保留主区与侧栏', async () => {
  const code = await bundleClient()
  const degraded = createHarness({ rightbar: false })
  degraded.run(
    `window.__ModuleLoader__.load({ id: 'dailyscreen-dsh-plugin', factory: function (require) { var module = { exports: {} }; var exports = module.exports; ${code} ; return module.exports; } })`,
  )
  const module = degraded.state.loaded
  assert.ok(module !== null)
  assert.doesNotThrow(() => module.apply?.(degraded.context))

  const names = degraded.registrations.map((entry) => entry.name).sort()
  assert.deepEqual(names, [
    'main',
    'sidebar.panellist',
  ], '没有右栏服务时只保留主区与侧栏，右栏页签也不注册')
  assert.equal(degraded.tabTypes.length, 0)

  // 引用源与右栏服务无关：没有右栏也应注册并能在停用时交还。
  assert.equal(degraded.sources.length, 1)
  for (const effect of degraded.effects) effect.dispose?.()
  assert.equal(degraded.registrations.length, 0)
  assert.equal(degraded.sources.length, 0)
})

test('草稿预填以宿主服务对象为接收者调用三个方法', async () => {
  const code = await bundleClient()
  const fresh = createHarness()
  fresh.run(
    `window.__ModuleLoader__.load({ id: 'dailyscreen-dsh-plugin', factory: function (require) { var module = { exports: {} }; var exports = module.exports; ${code} ; return module.exports; } })`,
  )
  const module = fresh.state.loaded
  assert.ok(module !== null)
  module.apply?.(fresh.context)
  assert.equal(typeof module.prefillDeliveryDraft, 'function')

  const outcome = await module.prefillDeliveryDraft?.('session-prefill', '测试草稿', 'keep') as
    | { kind?: string; result?: string; openFailed?: boolean }
    | undefined
  assert.equal(outcome?.kind, 'result')
  assert.equal(outcome?.result, 'applied')
  assert.equal(outcome?.openFailed, false)
  assert.equal(fresh.calls.retain, 1)
  assert.equal(fresh.calls.draft, 1)
  assert.equal(fresh.calls.opened, 'session-prefill')
  const child = await module.prefillDeliveryDraft?.('child-prefill', '只交付已选证券', 'keep', 'session-prefill')
  assert.equal((child as { result?: string }).result, 'applied')
  assert.deepEqual(JSON.parse(JSON.stringify(fresh.calls.opened)), {
    parentSessionId: 'session-prefill', childSessionId: 'child-prefill', mode: 'unknown',
  })
})

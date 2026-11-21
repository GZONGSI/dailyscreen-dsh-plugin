/**
 * 客户端半体的运行时验证：真的用 esbuild 打出浏览器包，在 vm 里按宿主约定执行，
 * 断言它注册了侧栏条目与主面板两条槽位，并且 disposer 会把注册交还。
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
}

/** 假的 React：只要能被调用、返回可识别的结构即可，不需要真实渲染。 */
const reactStub = {
  createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
  Fragment: 'fragment',
  useState: (initial: unknown) => [initial, () => undefined],
  useEffect: () => undefined,
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
  useRef: (initial: unknown) => ({ current: initial }),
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

/** 一个最小宿主沙箱：记录插件注册了什么、暴露 React 与模块加载器。 */
function createHarness() {
  const registrations: Registration[] = []
  const effects: Effect[] = []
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

  const calls = { retain: 0, draft: 0, opened: '' }
  const sessions = {
    closed: false,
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
  }
  const services: Record<string, unknown> = { sessions, conversation, uiWorkspace }

  const context = {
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
    inject: (_services: string[], callback: (scope: unknown) => void) => callback(context),
  }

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
    effects,
    state,
    calls,
    run(script: string): void {
      new vm.Script(script).runInContext(sandbox)
    },
  }
}

/** 断言：侧栏一条 + 主面板一条，且都指向同一个 id。 */
function expectWorkbench(registrations: Registration[]): void {
  assert.equal(registrations.length, 2, '应当注册侧栏条目与主面板各一条')
  const names = registrations.map((entry) => entry.name).sort()
  assert.deepEqual(names, ['main', 'sidebar.panellist'])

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
}

test('客户端半体在假宿主里注册侧栏条目与主面板，并随停用交还', async () => {
  const code = await bundleClient()

  // 1) 真实构建产物：必须按宿主约定自注册，并带正确的包名与 apply。
  const shipped = createHarness()
  const dist = readFileSync(path.join(repoRoot, 'dist', 'client.js'), 'utf8')
  assert.equal(dist.includes('jsx-runtime'), false, 'dist/client.js 也不得依赖 react/jsx-runtime')
  shipped.run(dist)

  assert.ok(shipped.state.loaded !== null, 'dist/client.js 必须通过 __ModuleLoader__ 自注册')
  assert.equal(shipped.state.entryId, 'dailyscreen-plugin')
  const startup = shipped.state.loaded.apply
  assert.equal(typeof startup, 'function', '客户端半体必须导出 apply')
  assert.ok(startup !== undefined)

  startup(shipped.context)
  expectWorkbench(shipped.registrations)

  for (const effect of shipped.effects) effect.dispose?.()
  assert.equal(shipped.registrations.length, 0, '停用后注册必须交还')

  // 2) 现打的源码产物：证明当前源码（而不只是过期的 dist）也符合约定。
  const fresh = createHarness()
  fresh.run(
    `window.__ModuleLoader__.load({ id: 'dailyscreen-plugin', factory: function (require) { var module = { exports: {} }; var exports = module.exports; ${code} ; return module.exports; } })`,
  )
  const freshModule = fresh.state.loaded
  assert.ok(freshModule !== null)
  assert.equal(typeof freshModule.apply, 'function')
  freshModule.apply?.(fresh.context)
  expectWorkbench(fresh.registrations)
})

test('草稿预填以宿主服务对象为接收者调用三个方法', async () => {
  const code = await bundleClient()
  const fresh = createHarness()
  fresh.run(
    `window.__ModuleLoader__.load({ id: 'dailyscreen-plugin', factory: function (require) { var module = { exports: {} }; var exports = module.exports; ${code} ; return module.exports; } })`,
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

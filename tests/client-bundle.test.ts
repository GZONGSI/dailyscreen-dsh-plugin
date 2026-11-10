/**
 * 客户端半体的运行时验证：真的用 esbuild 打出浏览器包，在 vm 里按宿主约定执行，
 * 断言它确实注册了 `settings.plugins.tab`，并且 disposer 会把注册交还。
 *
 * 只读源码字符串（`includes('settings.plugins.tab')`）证明不了任何运行时行为，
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
  key: string
  options: { name?: string; id?: string; order?: number }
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
      const registration: Registration = { key: options.name ?? '', options, component }
      registrations.push(registration)
      return () => {
        const index = registrations.indexOf(registration)
        if (index >= 0) registrations.splice(index, 1)
      }
    },
  }

  const context = {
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
    fetch: async () => new Response('{}', { status: 200 }),
    crypto: { randomUUID: () => 'uuid-from-test' },
  }

  vm.createContext(sandbox)
  return {
    context,
    registrations,
    effects,
    state,
    run(script: string): void {
      new vm.Script(script).runInContext(sandbox)
    },
  }
}

test('客户端半体在假宿主里注册插件页签，并随停用交还', async () => {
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
  assert.equal(shipped.registrations.length, 1, '应当只注册一个页签')
  assert.equal(shipped.registrations[0]?.key, 'settings.plugins.tab')
  assert.equal(shipped.registrations[0]?.options.id, 'dailyscreen')
  assert.equal(typeof shipped.registrations[0]?.component, 'function')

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
  assert.equal(fresh.registrations[0]?.key, 'settings.plugins.tab')
})

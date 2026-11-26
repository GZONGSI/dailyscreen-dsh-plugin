/**
 * 工作台渲染冒烟：用 esbuild 打出真实的 Workbench（含全部页面），在假 React 里
 * 调用一次组件函数，确认渲染不抛错、监控页与复盘入口的 props 已接线。
 *
 * 这里不实现 DOM 渲染：React 替身只记录 createElement 的结构。它足以覆盖
 * “组件函数能跑完 + 传给页面组件的 props 正确”，不替代浏览器里的真实点击验收。
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'

import { build } from 'esbuild'

import { repoRoot } from './harness.ts'

/** 假 React：只提供组件函数在 render 期用到的成员。 */
const reactStub = {
  createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
  Fragment: 'fragment',
  createContext: (initial: unknown) => ({ Provider: 'provider', Consumer: 'consumer', _current: initial }),
  useContext: (context: { _current?: unknown } | null) => context?._current,
  useState: (initial: unknown) => [
    typeof initial === 'function' ? (initial as () => unknown)() : initial,
    () => undefined,
  ],
  useEffect: () => undefined,
  useLayoutEffect: () => undefined,
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
  useRef: (initial: unknown) => ({ current: initial }),
  useId: () => 'id',
}

interface ElementLike {
  type: unknown
  props: Record<string, unknown> | null
  children: unknown[]
}

interface BuiltModule {
  Workbench: (props: Record<string, unknown>) => unknown
  MonitoringWorkspace: (props: Record<string, unknown>) => unknown
  CandidateWorkspace: (props: Record<string, unknown>) => unknown
  ObservationWorkspace: (props: Record<string, unknown>) => unknown
}

/** 把客户端工作台打成 CJS，在 Node 里用假 React 求值。 */
async function buildWorkbenchModule(): Promise<BuiltModule> {
  const result = await build({
    stdin: {
      contents: [
        "export { Workbench } from './src/client/workbench.tsx'",
        "export { MonitoringWorkspace } from './src/client/monitoring-workspace.tsx'",
        "export { CandidateWorkspace } from './src/client/candidate-workspace.tsx'",
        "export { ObservationWorkspace } from './src/client/observation-workspace.tsx'",
      ].join('\n'),
      resolveDir: repoRoot,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: 'chrome110',
    jsx: 'transform',
    jsxFactory: 'React.createElement',
    jsxFragment: 'React.Fragment',
    // 与 scripts/build.mjs 一致：空 tsconfigRaw 才能让 createElement 生效。
    tsconfigRaw: '{}',
    external: ['react'],
    loader: {
      '.css': 'text',
      '.svg': 'dataurl',
    },
    logLevel: 'silent',
    absWorkingDir: repoRoot,
  })
  const output = result.outputFiles?.[0]
  assert.ok(output !== undefined, 'esbuild 应当产出工作台包')
  const module = { exports: {} as Record<string, unknown> }
  const requireStub = (id: string): unknown => {
    if (id === 'react') return reactStub
    throw new Error(`工作台包不应 require(${id})`)
  }
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const run = new Function('module', 'exports', 'require', `${output.text}\nreturn module.exports;`)
  return run(module, module.exports, requireStub) as BuiltModule
}

/** 展开 createElement 树（只走数组与元素节点）。 */
function collectElements(node: unknown, found: ElementLike[] = []): ElementLike[] {
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, found)
    return found
  }
  if (typeof node !== 'object' || node === null) return found
  const element = node as ElementLike
  if ('type' in element && 'props' in element) found.push(element)
  if (Array.isArray(element.children)) collectElements(element.children, found)
  return found
}

test('工作台渲染不回归：页面挂载、监控预填 props 与复盘入口回调都在', async () => {
  const workspace = await buildWorkbenchModule()
  const tree = workspace.Workbench({ surface: 'main', host: {}, turnSignal: 0 })
  assert.ok(tree !== null && tree !== undefined, 'Workbench 应返回元素树')
  const elements = collectElements(tree)

  const monitoring = elements.find((element) => element.type === workspace.MonitoringWorkspace)
  assert.ok(monitoring !== undefined, '工作台应挂载监控页')
  assert.equal(monitoring.props?.active, false)
  assert.equal(monitoring.props?.initialSecurityId, undefined, '未进入复盘时没有预填证券')
  assert.equal(monitoring.props?.initialGroupId, undefined)
  assert.equal(monitoring.props?.initialNonce, undefined)
  assert.equal(typeof monitoring.props?.onOpenCandidate, 'function')

  const candidate = elements.find((element) => element.type === workspace.CandidateWorkspace)
  assert.ok(candidate !== undefined, '工作台应挂载候选归类页')
  assert.equal(typeof candidate.props?.onOpenMonitoringReview, 'function', '候选详情要能进入周期复盘')

  const observation = elements.find((element) => element.type === workspace.ObservationWorkspace)
  assert.ok(observation !== undefined, '工作台应挂载观察组页')
  assert.equal(typeof observation.props?.onOpenMonitoringReview, 'function', '观察组要能进入周期复盘')

  // 入口回调在未挂载浏览器服务时也只做状态切换，不应抛错。
  const openFromCandidate = candidate.props?.onOpenMonitoringReview as (input: { securityId: string }) => void
  const openFromObservation = observation.props?.onOpenMonitoringReview as (input: { groupId: string }) => void
  assert.doesNotThrow(() => {
    openFromCandidate({ securityId: '600000.SH' })
    openFromObservation({ groupId: 'group-a' })
  })
})

test('监控页本身能渲染：有预填身份时仍返回复盘区域元素', async () => {
  const workspace = await buildWorkbenchModule()
  const tree = workspace.MonitoringWorkspace({
    active: true,
    factsToken: 0,
    initialSecurityId: '600000.SH',
    initialGroupId: '',
    initialNonce: 1,
    onOpenCandidate: () => undefined,
  })
  const elements = collectElements(tree)
  assert.ok(elements.length > 0, '监控页应返回元素树')
  assert.ok(
    elements.some((element) => element.props?.['aria-label'] === '监控工作区'),
    '监控页应包含工作区根节点',
  )
  assert.ok(
    elements.some((element) => element.type === 'button' && element.children.includes('周期复盘')),
    '监控页应包含周期复盘入口',
  )
})

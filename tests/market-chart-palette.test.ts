/**
 * MarketChart 配色接线回归：用假 React 运行时与假 lightweight-charts 真正执行组件函数，
 * 断言配色只在实例初始化与主题变化时解析、普通切股重绘复用、重建后重新解析、
 * 两个实例互不共享，并检查背景/网格/文字/涨跌/成交量颜色与兜底色。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { build } from 'esbuild'

import { repoRoot } from './harness.ts'

interface ElementLike {
  type: unknown
  props: Record<string, unknown> | null
  children: unknown[]
}

interface Runtime {
  render(props: Record<string, unknown>): void
  unmount(): void
  flush(): void
  tree: unknown
  /** 每次渲染提交后、运行 effect 前调用：React 在 effect 之前设置 ref。 */
  onTree?: (tree: unknown) => void
}

function sameDeps(previous: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (previous === undefined || next === undefined) return false
  if (previous.length !== next.length) return false
  return previous.every((value, index) => Object.is(value, next[index]))
}

interface HookCell {
  value?: unknown
  deps?: unknown[]
  cleanup?: unknown
}

type Effect = () => unknown

/** 极简 hooks 运行时：支持依赖比较、清理与 setState 触发的重渲染。 */
function createHooks(component: (props: Record<string, unknown>) => unknown): Runtime & { react: Record<string, any> } {
  let cells: Array<HookCell | undefined> = []
  let index = 0
  let layoutEffects: Array<{ cell: HookCell; effect: Effect }> = []
  let passiveEffects: Array<{ cell: HookCell; effect: Effect }> = []
  let dirty = false
  let mounted = false
  let props: Record<string, unknown> = {}
  let scheduled = false
  const runtime: Runtime & { react: Record<string, any> } = {
    tree: null as unknown,
    react: {},
    render(next: Record<string, unknown>): void {
      props = next
      mounted = true
      dirty = true
      this.flush()
    },
    flush(): void {
      scheduled = false
      let guard = 0
      while (dirty && mounted && guard < 20) {
        guard += 1
        dirty = false
        index = 0
        layoutEffects = []
        passiveEffects = []
        runtime.tree = component(props)
        runtime.onTree?.(runtime.tree)
        for (const entry of layoutEffects) runEffect(entry)
        for (const entry of passiveEffects) runEffect(entry)
      }
    },
    unmount(): void {
      mounted = false
      for (const cell of [...cells].reverse()) {
        if (typeof cell?.cleanup === 'function') (cell.cleanup as () => void)()
        if (cell) cell.cleanup = undefined
      }
      cells = []
    },
  }
  function schedule(): void {
    dirty = true
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => runtime.flush())
  }
  function runEffect(entry: { cell: HookCell; effect: Effect }): void {
    if (typeof entry.cell.cleanup === 'function') (entry.cell.cleanup as () => void)()
    entry.cell.cleanup = entry.effect() ?? undefined
  }
  function cellAt(): HookCell {
    const slot = index
    index += 1
    const cell = cells[slot] ?? (cells[slot] = {})
    return cell
  }
  function hookEffect(effect: Effect, deps: unknown[] | undefined, kind: 'layout' | 'passive'): void {
    const cell = cellAt()
    if (deps !== undefined && sameDeps(cell.deps, deps)) return
    cell.deps = deps
    ;(kind === 'layout' ? layoutEffects : passiveEffects).push({ cell, effect })
  }
  const react: Record<string, any> = {
    createElement: (type: unknown, elementProps: unknown, ...children: unknown[]): ElementLike => ({
      type,
      props: (elementProps ?? {}) as Record<string, unknown>,
      children,
    }),
    Fragment: 'fragment',
    createContext: (initial: unknown) => ({ _current: initial }),
    useContext: (context: { _current?: unknown } | null) => context?._current,
    useState: (initial: unknown) => {
      const cell = cellAt()
      if (!('value' in cell)) cell.value = typeof initial === 'function' ? (initial as () => unknown)() : initial
      const set = (next: unknown): void => {
        const value = typeof next === 'function' ? (next as (previous: unknown) => unknown)(cell.value) : next
        if (Object.is(value, cell.value)) return
        cell.value = value
        schedule()
      }
      return [cell.value, set]
    },
    useRef: (initial: unknown) => {
      const cell = cellAt()
      if (!('value' in cell)) cell.value = { current: initial }
      return cell.value
    },
    useCallback: (callback: unknown, deps: unknown[]) => {
      const cell = cellAt()
      if (sameDeps(cell.deps, deps)) return cell.value
      cell.value = callback
      cell.deps = deps
      return callback
    },
    useMemo: (factory: () => unknown, deps: unknown[]) => {
      const cell = cellAt()
      if (!sameDeps(cell.deps, deps)) {
        cell.value = factory()
        cell.deps = deps
      }
      return cell.value
    },
    useEffect: (effect: Effect, deps?: unknown[]) => hookEffect(effect, deps, 'passive'),
    useLayoutEffect: (effect: Effect, deps?: unknown[]) => hookEffect(effect, deps, 'layout'),
    useId: () => `hook-${index++}`,
  }
  runtime.react = react
  return runtime
}

interface Call {
  name: string
  args: unknown[]
}

/** 假 lightweight-charts：记录所有调用，提供组件实际用到的画布/序列接口。 */
function createLightweightCharts(): { lib: Record<string, unknown>; calls: Call[]; charts: Array<Record<string, unknown>>; created: number } {
  const calls: Call[] = []
  const charts: Array<Record<string, unknown>> = []
  let created = 0
  type Series = Record<string, unknown>
  const makeSeries = (kind: string, options: unknown): Series => {
    const history: Call[] = []
    const series: Series = {
      kind,
      options,
      history,
      getPane: () => ({ setStretchFactor: () => undefined, getStretchFactor: () => 4 }),
      priceScale: () => ({ applyOptions: () => undefined }),
      applyOptions: (next: unknown) => {
        series.options = { ...(series.options as object), ...(next as object) }
        history.push({ name: 'applyOptions', args: [next] })
        calls.push({ name: `${kind}.applyOptions`, args: [next] })
      },
      setData: (data: unknown) => {
        series.data = data
        history.push({ name: 'setData', args: [data] })
        calls.push({ name: `${kind}.setData`, args: [data] })
      },
    }
    return series
  }
  const lib = {
    ColorType: { Solid: 'solid' },
    CandlestickSeries: 'candlestick',
    HistogramSeries: 'histogram',
    LineSeries: 'line',
    createSeriesMarkers: (_series: unknown, markers: { time: string }[]) => {
      calls.push({ name: 'mark', args: markers.map(m => m.time) })
      return {
        setMarkers: (updated: { color: string }[]) => calls.push({ name: 'recolor', args: updated.map(m => m.color) }),
        detach: () => { calls.push({ name: 'detach', args: [] }) },
      }
    },
    createChart: (element: unknown, options: unknown) => {
      created += 1
      calls.push({ name: 'createChart', args: [element, options] })
      const series: Series[] = []
      let removed = false
      const chart: Record<string, unknown> = {
        id: created,
        element,
        options,
        series,
        removed: () => removed,
        addSeries: (ctor: unknown, seriesOptions?: unknown) => {
          const next = makeSeries(String(ctor), seriesOptions)
          series.push(next)
          return next
        },
        applyOptions: (next: unknown) => {
          chart.options = next as Record<string, unknown>
          calls.push({ name: 'chart.applyOptions', args: [next] })
        },
        resize: () => undefined,
        remove: () => {
          removed = true
          calls.push({ name: 'chart.remove', args: [] })
        },
        clearCrosshairPosition: () => undefined,
        subscribeCrosshairMove: () => undefined,
        unsubscribeCrosshairMove: () => undefined,
        timeScale: () => ({
          subscribeVisibleLogicalRangeChange: () => undefined,
          getVisibleLogicalRange: () => ({ from: 0, to: 100 }),
          setVisibleLogicalRange: () => undefined,
          setVisibleRange: () => undefined,
          getVisibleRange: () => ({ from: '2026-01-01', to: '2026-12-11' }),
        }),
      }
      charts.push(chart)
      return chart
    },
  }
  return { lib, calls, charts, get created() { return created } }
}

interface CaseEnv {
  paletteReads: number
  probeResolves: number
  theme: 'light' | 'dark'
  noVars: boolean
  observerCallbacks: Array<() => void>
  container: Record<string, unknown>
  /** 新建一组图表容器/主题父元素，可指定与主题背景不同的父级背景以验证实例隔离。 */
  newContainer(background?: string): { element: Record<string, unknown>; reads(): number }
  restore(): void
}

/**
 * 安装假 DOM：容器本身不作为主题父级，主题颜色由独立的父元素计算样式提供，
 * resolveThemeColors 仍走真实的 theme.ts 探针路径。
 */
function installEnv(): CaseEnv {
  const env: CaseEnv = {
    paletteReads: 0,
    probeResolves: 0,
    theme: 'light',
    noVars: false,
    observerCallbacks: [],
    container: {},
    newContainer: () => ({ element: {}, reads: () => 0 }),
    restore() {},
  }
  const parents = new Map<unknown, { background?: string }>()
  const parentReads = new Map<unknown, number>()
  const containers = new Set<unknown>()
  const makeContainer = (background?: string): { element: Record<string, unknown>; reads(): number } => {
    const parent = { name: 'themeParent' }
    parents.set(parent, { background })
    const element: Record<string, unknown> = {
      clientWidth: 800,
      clientHeight: 300,
      style: {},
      parentElement: parent,
      children: [] as unknown[],
      appendChild(child: unknown) {
        ;(element.children as unknown[]).push(child)
      },
      remove: () => undefined,
    }
    containers.add(element)
    return {
      element,
      reads: () => parentReads.get(parent) ?? 0,
    }
  }
  const defaultContainer = makeContainer()
  env.container = defaultContainer.element
  env.newContainer = (background) => makeContainer(background)
  const makeProbe = () => ({
    style: {} as Record<string, string>,
    setAttribute: () => undefined,
    remove: () => undefined,
    appendChild: () => undefined,
  })
  const vars = (): Record<string, string> => env.theme === 'dark'
    ? { '--ds-rise': 'rgb(248, 113, 113)', '--ds-fall': 'rgb(52, 211, 153)', '--ds-gold': 'rgb(248, 190, 62)' }
    : { '--ds-rise': 'rgb(191, 32, 32)', '--ds-fall': 'rgb(4, 120, 87)', '--ds-gold': 'rgb(170, 105, 12)' }
  const original = {
    document: globalThis.document,
    window: globalThis.window,
    getComputedStyle: globalThis.getComputedStyle,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    IntersectionObserver: globalThis.IntersectionObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  }
  const documentElement = { name: 'html' }
  const documentStub = {
    documentElement,
    visibilityState: 'visible',
    hidden: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    createElement: () => makeProbe(),
    querySelector: () => null,
  }
  class FakeMutationObserver {
    private readonly callback: () => void
    constructor(callback: () => void) {
      this.callback = callback
      env.observerCallbacks.push(() => this.callback())
    }
    observe(): void {}
    disconnect(): void {}
  }
  class NoopObserver {
    observe(): void {}
    disconnect(): void {}
    unobserve(): void {}
  }
  const windowStub = {
    matchMedia: () => ({ addEventListener: () => undefined, removeEventListener: () => undefined }),
  }
  ;(globalThis as Record<string, unknown>).document = documentStub
  ;(globalThis as Record<string, unknown>).window = windowStub
  ;(globalThis as Record<string, unknown>).MutationObserver = FakeMutationObserver
  ;(globalThis as Record<string, unknown>).ResizeObserver = NoopObserver
  ;(globalThis as Record<string, unknown>).IntersectionObserver = NoopObserver
  ;(globalThis as Record<string, unknown>).requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0)
  ;(globalThis as Record<string, unknown>).cancelAnimationFrame = (handle: unknown) => clearTimeout(handle as NodeJS.Timeout)
  ;(globalThis as Record<string, unknown>).getComputedStyle = (element: Record<string, unknown>) => {
    const parent = parents.get(element)
    if (parent !== undefined) {
      env.paletteReads += 1
      parentReads.set(element, (parentReads.get(element) ?? 0) + 1)
      const background = parent.background ?? (env.theme === 'dark' ? 'rgb(24, 36, 56)' : 'rgb(255, 255, 255)')
      return {
        backgroundColor: background,
        color: env.theme === 'dark' ? 'rgb(226, 232, 240)' : 'rgb(15, 23, 42)',
        borderTopColor: env.theme === 'dark' ? 'rgb(51, 65, 85)' : 'rgb(226, 232, 240)',
      }
    }
    const probeStyle = (element.style ?? {}) as Record<string, string>
    const color = probeStyle.color
    if (typeof color === 'string' && color.startsWith('var(--ds-')) {
      env.probeResolves += 1
      const name = /var\((--[\w-]+)\)/.exec(color)?.[1] ?? ''
      if (env.noVars) return { color: '' }
      return { color: vars()[name] ?? '' }
    }
    if (containers.has(element)) {
      return { getPropertyValue: (name: string) => (env.noVars ? '' : (vars()[name] ?? '')) }
    }
    return { color: '', backgroundColor: '', borderTopColor: '', getPropertyValue: () => '' }
  }
  env.restore = () => {
    const globals = globalThis as Record<string, unknown>
    globals.document = original.document
    globals.window = original.window
    globals.getComputedStyle = original.getComputedStyle
    globals.MutationObserver = original.MutationObserver
    globals.ResizeObserver = original.ResizeObserver
    globals.IntersectionObserver = original.IntersectionObserver
    globals.requestAnimationFrame = original.requestAnimationFrame
    globals.cancelAnimationFrame = original.cancelAnimationFrame
  }
  return env
}

function seriesView(securityId: string, firstDate = '2026-10-01'): Record<string, unknown> {
  return {
    securityId,
    period: 'day',
    adjust: 'qfq',
    adjustLabel: '前复权',
    targetTradeDate: '2026-12-11',
    seriesVersion: 3,
    available: true,
    source: 'fixture',
    firstDate: '2020-01-01',
    upToDate: true,
    bars: [
      { date: firstDate, open: 10.2, high: 10.8, low: 10.1, close: 10.6, volumeLots: 1000, turnoverPct: 1.2 },
      { date: '2026-12-11', open: 10.6, high: 11.1, low: 10.5, close: 10.9, volumeLots: 1200, turnoverPct: 1.3 },
    ],
    earlierAvailable: false,
    nextBefore: firstDate,
    previousBarDate: null,
    chartSettingsSupported: true,
  }
}

async function buildChartModule(react: Record<string, unknown>, lib: Record<string, unknown>): Promise<{
  MarketChart: (props: Record<string, unknown>) => unknown
  ChartScope: { _current?: unknown }
  ChartViews: { _current?: unknown }
  ChartPages: new (read: (...args: unknown[]) => Promise<unknown>, slot?: object, prefetch?: boolean) => unknown
}> {
  const entries = [
    "export { MarketChart, ChartScope, ChartViews } from './src/client/market-chart.tsx'",
    "export { ChartPages } from './src/client/chart-pages.ts'",
  ]
  const result = await build({
    stdin: { contents: entries.join('\n'), resolveDir: repoRoot, loader: 'ts' },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: 'chrome110',
    jsx: 'transform',
    jsxFactory: 'React.createElement',
    jsxFragment: 'React.Fragment',
    tsconfigRaw: '{}',
    external: ['react'],
    plugins: [{
      name: 'fake-lightweight-charts',
      setup(plugin) {
        plugin.onResolve({ filter: /^lightweight-charts$/ }, () => ({ path: 'lightweight-charts', namespace: 'fake-lwc' }))
        plugin.onLoad({ filter: /.*/, namespace: 'fake-lwc' }, () => ({
          loader: 'js',
          contents: [
            'const lib = globalThis.__fakeLwc',
            'export const ColorType = lib.ColorType',
            'export const CandlestickSeries = lib.CandlestickSeries',
            'export const HistogramSeries = lib.HistogramSeries',
            'export const LineSeries = lib.LineSeries',
            'export const createChart = lib.createChart',
            'export const createSeriesMarkers = lib.createSeriesMarkers',
          ].join('\n'),
        }))
      },
    }],
    loader: { '.css': 'text', '.svg': 'dataurl' },
    logLevel: 'silent',
    absWorkingDir: repoRoot,
  })
  const output = result.outputFiles?.[0]
  assert.ok(output !== undefined)
  const module = { exports: {} as Record<string, unknown> }
  const requireStub = (id: string): unknown => {
    if (id === 'react') return react
    throw new Error(`不应 require(${id})`)
  }
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const run = new Function('module', 'exports', 'require', `${output.text}\nreturn module.exports;`)
  return run(module, module.exports, requireStub) as never
}

function lastSeriesCall(chart: Record<string, unknown>, kind: string, name: string): Call | undefined {
  const series = (chart.series as Array<Record<string, unknown>>).filter((item) => item.kind === kind)
  for (const item of series.reverse()) {
    const history = item.history as Call[]
    for (let i = history.length - 1; i >= 0; i -= 1) {
      if (history[i]?.name === name) return history[i]
    }
  }
  return undefined
}

async function settle(runtime: Runtime, rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
    runtime.flush()
  }
}

/** 构建带假 React / 假 lightweight-charts 的 MarketChart，可多次挂载独立实例。 */
async function createChartHarness(env: CaseEnv) {
  const lwc = createLightweightCharts()
  ;(globalThis as Record<string, unknown>).__fakeLwc = lwc.lib
  const holder = { runtime: null as (Runtime & { react: Record<string, any> }) | null }
  const reactProxy: Record<string, unknown> = {
    createElement: (...args: unknown[]) => holder.runtime!.react.createElement!(...args),
    Fragment: 'fragment',
    createContext: (initial: unknown) => ({ _current: initial }),
    useContext: (context: { _current?: unknown } | null) => {
      assert.ok(holder.runtime, 'useContext 应在渲染期间调用')
      return context?._current
    },
    useState: (...args: unknown[]) => holder.runtime!.react.useState!(...args),
    useRef: (...args: unknown[]) => holder.runtime!.react.useRef!(...args),
    useCallback: (...args: unknown[]) => holder.runtime!.react.useCallback!(...args),
    useMemo: (...args: unknown[]) => holder.runtime!.react.useMemo!(...args),
    useEffect: (...args: unknown[]) => holder.runtime!.react.useEffect!(...args),
    useLayoutEffect: (...args: unknown[]) => holder.runtime!.react.useLayoutEffect!(...args),
    useId: () => 'hook',
  }
  const module = await buildChartModule(reactProxy, lwc.lib)
  const readIds: string[] = []
  module.ChartScope._current = new module.ChartPages((id: unknown) => {
    readIds.push(String(id))
    return Promise.resolve(seriesView(String(id)))
  }, {}, false)
  module.ChartViews._current = new Map()
  const mount = (props: Record<string, unknown>, container: Record<string, unknown>): Runtime => {
    const assignRefs = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const item of node) assignRefs(item)
        return
      }
      if (node === null || typeof node !== 'object') return
      const element = node as ElementLike
      if (element.props?.className === 'ds-market-chart-canvas' && element.props.ref !== undefined) {
        const ref = element.props.ref as { current: unknown }
        ref.current = container
      }
      if (Array.isArray(element.children)) for (const child of element.children) assignRefs(child)
    }
    const runtime = createHooks((current) => module.MarketChart(current))
    runtime.onTree = assignRefs
    holder.runtime = runtime
    runtime.render(props)
    return runtime
  }
  return { lwc, module, readIds, mount }
}

test('规则详情只标记判定日的日线，缺日不挪到相邻交易日，不覆盖普通详情视口', async () => {
  const env = installEnv()
  try {
    const { lwc, mount, module } = await createChartHarness(env)
    for (const signalDate of ['2026-10-01', '2026-10-02']) {
      const runtime = mount({ securityId: '000001.SZ', signalDate }, env.container)
      await settle(runtime)
      env.theme = 'dark'
      for (const fire of env.observerCallbacks) fire()
      await settle(runtime)
      runtime.unmount()
    }
    assert.deepEqual(lwc.calls.filter(c => c.name === 'recolor').map(c => c.args), [['rgb(248, 190, 62)']])
    assert.deepEqual(lwc.calls.filter(c => c.name === 'mark').map(c => c.args), [['2026-10-01']])
    assert.equal(lwc.calls.filter(c => c.name === 'detach').length, 1)
    assert.equal((module.ChartViews._current as Map<string, unknown>).size, 0)
  } finally {
    env.restore()
  }
})

test('MarketChart 配色只在实例初始化与主题变化时解析，切股复用同一实例，重建后重新解析', async () => {
  const env = installEnv()
  try {
    const harness = await createChartHarness(env)
    const { lwc, readIds: reads } = harness
    let runtime = harness.mount({ securityId: '000001.SZ', name: '甲', code: '000001' }, env.container)
    await settle(runtime)

    assert.equal(lwc.created, 1, '只创建一次图表实例')
    assert.equal(env.paletteReads, 1, '初始化只解析一次配色')
    assert.equal(env.probeResolves, 3, '只解析测试主题已定义的涨跌和金色')
    const chart = lwc.charts[0]! as Record<string, any>
    const createOptions = (lwc.calls.find((call) => call.name === 'createChart')?.args[1] ?? {}) as Record<string, any>
    assert.equal(createOptions.layout.background.color, 'rgb(255, 255, 255)')
    assert.equal(createOptions.layout.textColor, 'rgb(15, 23, 42)')
    assert.equal(createOptions.grid.vertLines.color, 'rgb(226, 232, 240)')
    assert.equal(createOptions.grid.horzLines.color, 'rgb(226, 232, 240)')
    assert.equal(createOptions.rightPriceScale.borderColor, 'rgb(226, 232, 240)')
    assert.equal(createOptions.timeScale.borderColor, 'rgb(226, 232, 240)')
    const candleAfterLoad = lastSeriesCall(chart, 'candlestick', 'applyOptions')
    assert.ok(candleAfterLoad)
    assert.equal((candleAfterLoad.args[0] as Record<string, unknown>).upColor, 'rgb(191, 32, 32)')
    assert.equal((candleAfterLoad.args[0] as Record<string, unknown>).downColor, 'rgb(4, 120, 87)')
    const volumeData = lastSeriesCall(chart, 'histogram', 'setData')?.args[0] as Array<{ color: string }>
    assert.equal(volumeData.length, 2)
    assert.equal(volumeData[0]?.color, 'rgba(191, 32, 32, 0.33)', '阳线成交量跟随涨色')
    assert.equal(volumeData[1]?.color, 'rgba(191, 32, 32, 0.33)')

    // 普通切股：同一组件/图表实例换证券，重绘不得重新解析主题。
    runtime.render({ securityId: '000002.SZ', name: '乙', code: '000002' })
    await settle(runtime)
    assert.deepEqual(reads, ['000001.SZ', '000002.SZ'])
    assert.equal(lwc.created, 1, '切股复用同一图表实例')
    assert.equal(env.paletteReads, 1, '普通切股重绘复用配色缓存')
    assert.equal(env.probeResolves, 3)

    // 切暗主题：同一图表实例刷新配色一次，背景/网格/文字/涨跌/成交量/指标同步。
    env.theme = 'dark'
    for (const fire of env.observerCallbacks) fire()
    await settle(runtime)
    assert.equal(env.paletteReads, 2, '主题变化重新解析一次')
    assert.equal(env.probeResolves, 6)
    assert.ok(lwc.calls.some(c => c.name === 'line.applyOptions'
      && (c.args[0] as { color?: string }).color === 'rgb(248, 190, 62)'), '金色指标线应跟随主题更新')
    assert.equal(lwc.created, 1)
    const chartApply = [...lwc.calls].reverse().find((call) => call.name === 'chart.applyOptions')?.args[0] as Record<string, any>
    assert.equal(chartApply.layout.background.color, 'rgb(24, 36, 56)')
    assert.equal(chartApply.layout.textColor, 'rgb(226, 232, 240)')
    assert.equal(chartApply.layout.panes.separatorColor, 'rgb(51, 65, 85)', '主副图分隔线同步切换深色')
    assert.equal(chartApply.layout.panes.separatorHoverColor, 'rgb(51, 65, 85)')
    assert.equal(chartApply.grid.vertLines.color, 'rgb(51, 65, 85)')
    assert.equal(chartApply.grid.horzLines.color, 'rgb(51, 65, 85)')
    assert.equal(chartApply.rightPriceScale.borderColor, 'rgb(51, 65, 85)')
    assert.equal(chartApply.timeScale.borderColor, 'rgb(51, 65, 85)')
    const darkCandle = lastSeriesCall(chart, 'candlestick', 'applyOptions')?.args[0] as Record<string, unknown>
    assert.equal(darkCandle.upColor, 'rgb(248, 113, 113)')
    assert.equal(darkCandle.downColor, 'rgb(52, 211, 153)')
    const darkVolume = lastSeriesCall(chart, 'histogram', 'setData')?.args[0] as Array<{ color: string }>
    assert.equal(darkVolume[0]?.color, 'rgba(248, 113, 113, 0.33)')

    // 卸载再重建：清理图表并丢弃缓存，新实例重新解析一次。
    runtime.unmount()
    assert.equal(chart.removed(), true, '卸载时移除图表实例')
    runtime = harness.mount({ securityId: '000003.SZ', name: '丙', code: '000003' }, env.container)
    await settle(runtime)
    assert.equal(lwc.created, 2, '重建创建新图表实例')
    assert.equal(env.paletteReads, 3, '重建后初始化重新解析一次')
    const rebuiltOptions = (lwc.charts[1]?.options ?? {}) as Record<string, any>
    assert.equal(rebuiltOptions.layout.background.color, 'rgb(24, 36, 56)', '重建沿用当前暗色主题')
    runtime.unmount()
  } finally {
    delete (globalThis as Record<string, unknown>).__fakeLwc
    env.restore()
  }
})

test('主区与窄栏两个图表实例各自解析、各自刷新，卸载一个不影响另一个', async () => {
  const env = installEnv()
  try {
    const harness = await createChartHarness(env)
    const { lwc } = harness
    const main = env.newContainer()
    const side = env.newContainer('rgb(250, 250, 245)')
    const mainRuntime = harness.mount({ securityId: '000001.SZ', name: '甲', code: '000001' }, main.element)
    await settle(mainRuntime)
    const sideRuntime = harness.mount({ securityId: '000001.SZ', name: '甲', code: '000001' }, side.element)
    await settle(sideRuntime)
    assert.equal(lwc.created, 2)
    assert.equal(main.reads(), 1, '主区实例自己解析一次')
    assert.equal(side.reads(), 1, '窄栏实例自己解析一次')
    const mainChart = lwc.charts.find((item) => item.element === main.element)!
    const sideChart = lwc.charts.find((item) => item.element === side.element)!
    assert.equal((mainChart.options as Record<string, any>).layout.background.color, 'rgb(255, 255, 255)')
    assert.equal((sideChart.options as Record<string, any>).layout.background.color, 'rgb(250, 250, 245)')

    env.theme = 'dark'
    for (const fire of env.observerCallbacks) fire()
    await settle(mainRuntime)
    await settle(sideRuntime)
    assert.equal(main.reads(), 2, '主题变化主区刷新一次')
    assert.equal(side.reads(), 2, '主题变化窄栏也自己刷新一次，不共用缓存')
    assert.equal((mainChart.options as Record<string, any>).layout.background.color, 'rgb(24, 36, 56)')
    assert.equal((mainChart.options as Record<string, any>).layout.textColor, 'rgb(226, 232, 240)')
    assert.equal((sideChart.options as Record<string, any>).layout.background.color, 'rgb(250, 250, 245)')
    assert.equal((sideChart.options as Record<string, any>).layout.textColor, 'rgb(226, 232, 240)')
    assert.equal(lastSeriesCall(mainChart, 'candlestick', 'applyOptions')?.args[0] &&
      (lastSeriesCall(mainChart, 'candlestick', 'applyOptions')!.args[0] as Record<string, unknown>).upColor, 'rgb(248, 113, 113)')
    assert.equal(lastSeriesCall(sideChart, 'candlestick', 'applyOptions')?.args[0] &&
      (lastSeriesCall(sideChart, 'candlestick', 'applyOptions')!.args[0] as Record<string, unknown>).upColor, 'rgb(248, 113, 113)')

    // 卸载主区后，主题再次变化只应刷新还在的窄栏。
    mainRuntime.unmount()
    env.theme = 'light'
    for (const fire of env.observerCallbacks) fire()
    await settle(sideRuntime)
    assert.equal(main.reads(), 2, '已卸载实例不再解析')
    assert.equal(side.reads(), 3, '存活实例继续刷新')
    assert.equal(env.paletteReads, 5, '主题变化只多了一次解析（窄栏）')
    sideRuntime.unmount()
  } finally {
    delete (globalThis as Record<string, unknown>).__fakeLwc
    env.restore()
  }
})

test('主题变量缺失时配色退回亮色 token 兜底，图表仍可创建与刷新', async () => {
  const env = installEnv()
  env.noVars = true
  try {
    const harness = await createChartHarness(env)
    const runtime = harness.mount({ securityId: '000001.SZ', name: '甲', code: '000001' }, env.container)
    await settle(runtime)
    assert.equal(env.paletteReads, 1)
    assert.equal(env.probeResolves, 0, '变量缺失时不必挂探针')
    const chart = harness.lwc.charts[0]!
    const createOptions = (harness.lwc.calls.find((call) => call.name === 'createChart')?.args[1] ?? {}) as Record<string, any>
    assert.equal(createOptions.layout.background.color, 'rgb(255, 255, 255)', '背景仍取父级计算样式')
    const candle = lastSeriesCall(chart, 'candlestick', 'applyOptions')?.args[0] as Record<string, unknown>
    assert.equal(candle.upColor, '#bf2020')
    assert.equal(candle.downColor, '#047857')
    const volume = lastSeriesCall(chart, 'histogram', 'setData')?.args[0] as Array<{ color: string }>
    assert.equal(volume[0]?.color, 'rgba(191, 32, 32, 0.33)')

    env.theme = 'dark'
    for (const fire of env.observerCallbacks) fire()
    await settle(runtime)
    assert.equal(env.paletteReads, 2)
    const refreshed = lastSeriesCall(chart, 'candlestick', 'applyOptions')?.args[0] as Record<string, unknown>
    assert.equal(refreshed.upColor, '#bf2020', '缺变量兜底不随主题变空')
    assert.equal(refreshed.downColor, '#047857')
    runtime.unmount()
  } finally {
    delete (globalThis as Record<string, unknown>).__fakeLwc
    env.restore()
  }
})

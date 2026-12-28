/**
 * 工作台渲染冒烟：用 esbuild 打出真实的 Workbench（含全部页面），在假 React 里
 * 调用一次组件函数，确认渲染不抛错、监控页与复盘入口的 props 已接线。
 *
 * 这里不实现 DOM 渲染：React 替身只记录 createElement 的结构。它足以覆盖
 * “组件函数能跑完 + 传给页面组件的 props 正确”，不替代浏览器里的真实点击验收。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { build } from 'esbuild'

import { repoRoot } from './harness.ts'
import { monitorDefaults } from '../src/client/monitor-preferences.ts'
import { previewCoverage } from '../src/client/hub-model.ts'
import { boardModel, indicators, judgmentBasis, rankings, signalNote, type Stock } from '../src/client/daily-model.ts'
import { ObservationGroupCache } from '../src/client/observation-group-cache.ts'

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
  SecurityDetailOverlay: (props: Record<string, unknown>) => unknown
  SecurityDetailCard: (props: Record<string, unknown>) => unknown
  ObservationGroupEditor: (props: Record<string, unknown>) => unknown
  GroupStarSection: (props: Record<string, unknown>) => unknown
  GroupPickerDialog: (props: Record<string, unknown>) => unknown
  Tune: (props: Record<string, unknown>) => unknown
  BoardChanges: (props: Record<string, unknown>) => unknown
  DailyBoards: (props: Record<string, unknown>) => unknown
  SlicePicker: (props: Record<string, unknown>) => unknown
  Chart: (props: Record<string, unknown>) => unknown
  plot: typeof import('../src/client/hub-trend.tsx').plot
  previewFocus: (props: Record<string, unknown>) => unknown
  Sparkline: (props: Record<string, unknown>) => unknown
  StockTrend: (props: Record<string, unknown>) => unknown
  WallMetrics: (props: Record<string, unknown>) => unknown
  PolicyEditor: (props: Record<string, unknown>) => unknown
  MonitoringWorkspace: (props: Record<string, unknown>) => unknown
  ResearchWorkspace: (props: Record<string, unknown>) => unknown
  GroupColors: { _current: Record<string, string> }
  BusinessStats: (props: Record<string, unknown>) => unknown
  MatrixView: (props: Record<string, unknown>) => unknown
  BriefView: (props: Record<string, unknown>) => unknown
  StatsView: (props: Record<string, unknown>) => unknown
  sortBoardRows: (rows: readonly unknown[], sort: string, ascending: boolean) => Array<Record<string, unknown>>
  summarize: (events: readonly unknown[]) => Array<Record<string, unknown>>
  viewedLabel: (hit: { isNew: boolean; viewedAt: string | null }) => string | null
  CandidateWorkspace: (props: Record<string, unknown>) => unknown
  CandidateDetailCard: (props: Record<string, unknown>) => unknown
  DeliverToSessionButton: (props: Record<string, unknown>) => unknown
  ObservationWorkspace: (props: Record<string, unknown>) => unknown
  ChartScope: { _current?: unknown }
  ChartPages: new (read: (id: string, period: string, limit: number, before: undefined, adjust: string) => Promise<unknown>) => {
    get(id: string, period: string, adjust: string): Promise<unknown>
    cancel(): void
  }
  ImportWorkspace: (props: Record<string, unknown>) => unknown
  MarketWorkspace: (props: Record<string, unknown>) => unknown
  WencaiWorkspace: (props: Record<string, unknown>) => unknown
}

/** 记录 effect 的假 React 扩展：让测试可以手动跑一次组件挂载后的 effect。 */
interface HookRuntime {
  react: Record<string, unknown>
  /** 执行当前渲染收集到的 effect（只在第一次渲染后运行）。 */
  runEffects(): void
  /** 重新渲染；复用已有 hook 状态。 */
  render(
    component: (props: Record<string, unknown>) => unknown,
    props: Record<string, unknown>,
    options?: { runEffects?: boolean },
  ): unknown
  reset(): void
  /** 只执行当前渲染收集到的 effect（可在状态更新后手动再跑一轮）。 */
  runPendingEffects(): void
}

/**
 * 极简 React hook 运行时：一次渲染按调用顺序分配 hook 单元，状态更新触发重渲染。
 *
 * 只覆盖工作台组件实际用到的 hook；不实现 DOM、生命周期或并发。这样可以在 Node 里
 * 让组件真的跑一遍 mount effect（例如读取临时详情），并断言发出了哪些 HTTP 调用。
 */
function createHookRuntime(trackEffects = false): HookRuntime {
  const committed = new Map<number, readonly unknown[]>()
  const cells: Array<{ value: unknown } | undefined> = []
  let index = 0
  let dirty = false
  let effects: Array<() => unknown> = []
  let effectsRan = false

  const react: Record<string, unknown> = {
    createElement: reactStub.createElement,
    Fragment: 'fragment',
    createContext: (initial: unknown) => ({ Provider: 'provider', Consumer: 'consumer', _current: initial }),
    useContext: (context: { _current?: unknown } | null) => context?._current,
    useState: (initial: unknown) => {
      const slot = index++
      if (cells[slot] === undefined) {
        cells[slot] = { value: typeof initial === 'function' ? (initial as () => unknown)() : initial }
      }
      const cell = cells[slot]!
      const set = (next: unknown): void => {
        const value = typeof next === 'function' ? (next as (previous: unknown) => unknown)(cell.value) : next
        if (!Object.is(value, cell.value)) {
          cell.value = value
          dirty = true
        }
      }
      return [cell.value, set]
    },
    useEffect: (effect: () => unknown, deps?: readonly unknown[]) => {
      if (!trackEffects || !deps) return effects.push(effect)
      const slot = index++
      const prev = committed.get(slot)
      if (prev?.length === deps.length && deps.every((value, i) => Object.is(value, prev[i]))) return
      effects.push(() => {
        committed.set(slot, deps)
        return effect()
      })
    },
    useLayoutEffect: () => undefined,
    useCallback: (callback: unknown) => callback,
    useMemo: (factory: () => unknown) => factory(),
    useRef: (initial: unknown) => {
      const slot = index++
      cells[slot] ??= { value: { current: initial } }
      return cells[slot]!.value
    },
    useId: () => `hook-${index++}`,
  }

  return {
    react,
    runEffects() {
      if (effectsRan) return
      effectsRan = true
      // effect 里的同步 setState 只让下一轮渲染看到新值；这里不重复跑 effect。
      for (const effect of effects.splice(0)) effect()
    },
    runPendingEffects() {
      // 状态更新后的下一轮渲染会收集新的 effect；测试可按需再跑一轮取数。
      for (const effect of effects.splice(0)) effect()
    },
    render(component, props, options = {}) {
      let tree: unknown = undefined
      for (let pass = 0; pass < 6; pass += 1) {
        index = 0
        effects = []
        dirty = false
        tree = component(props)
        if (!effectsRan && options.runEffects !== false) this.runEffects()
        if (!dirty) break
      }
      return tree
    },
    reset() {
      committed.clear()
      cells.length = 0
      index = 0
      dirty = false
      effects = []
      effectsRan = false
    },
  }
}

/** 构造 `Response` 替身：只实现 api.ts 用到的 ok/json。 */
function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response
}

/** 把客户端工作台打成 CJS，在 Node 里用假 React 求值。 */
async function buildWorkbenchModule(
  react: unknown = reactStub,
  entries: string[] = [
    "export { Workbench } from './src/client/workbench.tsx'",
    "export { SecurityDetailOverlay } from './src/client/security-detail.tsx'",
    "export { SecurityDetailCard } from './src/client/observation-detail.tsx'",
    "export { ObservationGroupEditor, GroupPickerDialog } from './src/client/observation-actions.tsx'",
    "export { GroupStarSection } from './src/client/observation-stars.tsx'",
    "export { MonitoringWorkspace } from './src/client/monitoring-workspace.tsx'",
    "export { ResearchWorkspace } from './src/client/research-workspace.tsx'",
    "export { GroupColors } from './src/client/group-colors.tsx'",
    "export { BusinessStats } from './src/client/business-stats.tsx'",
    "export { CandidateWorkspace } from './src/client/candidate-workspace.tsx'",
    "export { CandidateDetailCard } from './src/client/candidate-detail.tsx'",
    "export { DeliverToSessionButton } from './src/client/collaboration.tsx'",
    "export { ChartScope } from './src/client/market-chart.tsx'",
    "export { ChartPages } from './src/client/chart-pages.ts'",
    "export { ObservationWorkspace } from './src/client/observation-workspace.tsx'",
    "export { ImportWorkspace } from './src/client/import-workspace.tsx'",
    "export { MarketWorkspace } from './src/client/market-workspace.tsx'",
    "export { WencaiWorkspace } from './src/client/wencai-workspace.tsx'",
  ],
): Promise<BuiltModule> {
  const result = await build({
    stdin: {
      contents: entries.join('\n'),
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
    if (id === 'react') return react
    throw new Error(`工作台包不应 require(${id})`)
  }
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const run = new Function('module', 'exports', 'require', `${output.text}\nreturn module.exports;`)
  return run(module, module.exports, requireStub) as BuiltModule
}

test('工作台重新挂载会更新页面残留的旧样式，主区和右栏共用同一份', async () => {
  const workspace = await buildWorkbenchModule({
    ...reactStub,
    useLayoutEffect: (effect: () => void) => effect(),
  }, ["export { Workbench } from './src/client/workbench.tsx'"])
  const css = [readFileSync(path.join(repoRoot, 'src/client/palette.css'), 'utf8'),
    readFileSync(path.join(repoRoot, 'src/client/workbench.css'), 'utf8'),
    readFileSync(path.join(repoRoot, 'src/client/monitoring.css'), 'utf8'),
    readFileSync(path.join(repoRoot, 'src/client/daily.css'), 'utf8'),
    readFileSync(path.join(repoRoot, 'src/client/hub.css'), 'utf8'),
    readFileSync(path.join(repoRoot, 'src/client/hub-layout.css'), 'utf8'),
    readFileSync(path.join(repoRoot, 'src/client/hub-focus.css'), 'utf8'),
    readFileSync(path.join(repoRoot, 'src/client/today-settings.css'), 'utf8'),
    readFileSync(path.join(repoRoot, 'src/client/hub-board.css'), 'utf8'),
    readFileSync(path.join(repoRoot, 'src/client/hub-studio.css'), 'utf8'),
    readFileSync(path.join(repoRoot, 'src/client/hub-tracking.css'), 'utf8'),
    readFileSync(path.join(repoRoot, 'src/client/performance.css'), 'utf8'),
    readFileSync(path.join(repoRoot, 'src/client/pagination.css'), 'utf8'),
    readFileSync(path.join(repoRoot, 'src/client/plugin-settings.css'), 'utf8'),
    readFileSync(path.join(repoRoot, 'src/client/select.css'), 'utf8'),
    readFileSync(path.join(repoRoot, 'src/client/tooltips.css'), 'utf8')].join('\n')
  const style = { textContent: '.ds-candidate-toolbar { display: block }' }
  const head = [style]
  const originalDocument = globalThis.document
  const stub = {
    querySelector: (selector: string) => selector === 'style[data-dailyscreen-workbench-style]' ? head[0] ?? null : null,
    createElement: () => ({ textContent: '', setAttribute: () => undefined }),
    head: { append: (element: typeof style) => head.push(element) },
  }
  globalThis.document = stub as unknown as Document
  try {
    workspace.Workbench({ surface: 'main', host: {}, turnSignal: 0 })
    assert.equal(style.textContent === css, true, '主区挂载应把旧样式替换为当前包的样式')
    workspace.Workbench({ surface: 'session', host: {}, turnSignal: 0 })
    assert.deepEqual(head, [style], '右栏应复用已更新的同一份样式')
    head.length = 0
    workspace.Workbench({ surface: 'main', host: {}, turnSignal: 0 })
    assert.equal(head[0]?.textContent === css, true, '页面没有样式时应重新注入')
  } finally {
    if (originalDocument === undefined) Reflect.deleteProperty(globalThis, 'document')
    else globalThis.document = originalDocument
  }
})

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

test('投研中枢走势在无行情日留白，孤立收盘点和横盘也有位置', async () => {
  const { plot } = await buildWorkbenchModule(reactStub, [
    "export { plot } from './src/client/hub-trend.tsx'",
  ])
  const bars = [10, 12, null, 11, null, 10, 10].map((price, i): [string,number|null,number]=>[String(i), price, 0])
  const model = plot(bars, 120, 40, 0, 0)!
  assert.equal(model.x(3), 60)
  assert.equal(model.y(11), 20)
  assert.deepEqual([...model.paths], [
    ['var(--ds-up)', 'M0,40L20,0'],
    ['var(--ds-muted)', 'M60,20h.01M100,40L120,40'],
  ])
  assert.equal(model.endColor, 'var(--ds-muted)')
  assert.equal(model.area.split('Z').length - 1, 3)
  assert.equal(plot([['1', null, null]], 120, 40), undefined)
  const flat = plot([['1', 7, 0]], 120, 40, 0, 0)!
  assert.deepEqual([flat.x(0),flat.y(7)],[60,20])
})

test('显示设置预览按证券合并方案、自选条件和跟踪，保留各条依据', async () => {
  const { previewFocus } = await buildWorkbenchModule(reactStub, [
    "export { previewFocus } from './src/client/today-settings.tsx'",
  ])
  const plans = [
    { events: ['matched'], hits: { matched: ['a', 'b'], changed: ['a'] } },
    { events: ['entered', 'waiting'], hits: { entered: ['a'], waiting: ['a', 'c'] } },
    { events: [], hits: { changed: ['e'] } },
  ]
  const batches = [{ subscribed: true, events: ['confirmed'], hits: { confirmed: ['c', 'd'], gap: ['e'] } }]
  assert.deepEqual(previewFocus({ plans, batches }), { signals: 5, tracks: 2, total: 4 })
  batches[0]!.subscribed = false
  plans[0]!.events = ['changed']
  assert.deepEqual(previewFocus({ plans, batches }), { signals: 4, tracks: 0, total: 2 })
})

test('今日关注列表和详情按相邻收盘分段着色，保留量柱、参照与当前证券入口', async () => {
  const { Sparkline, StockTrend } = await buildWorkbenchModule(reactStub, [
    "export { Sparkline, StockTrend } from './src/client/hub-trend.tsx'",
  ])
  const series = (values: (number | null)[]) => ({
    bars: values.map((value, i) => [String(i), value, 100]),
  })
  const trend = series([10, 12, 12, 11, null, 13, 14, 13])
  const spark = collectElements(Sparkline({ trend }))
  const opened: string[] = []
  const props = {
    hub: { date: '7', openStock: (id: string) => opened.push(id) }, sid: '300695.SZ', name: '兆丰股份', trend,
    markers: [{ date: '1', fixed: true, label: '固定参照' }, { date: '5', label: '起点' }],
  }
  const detail = collectElements(StockTrend(props))
  for (const nodes of [spark, detail]) {
    const lines = nodes.filter(n => n.type === 'path' && n.props?.stroke)
    assert.deepEqual(lines.map(n => n.props?.stroke), ['var(--ds-up)', 'var(--ds-muted)', 'var(--ds-down)'])
    assert.deepEqual(lines.map(n => String(n.props?.d).split('L').length - 1), [2, 1, 2])
  }
  assert.equal(spark.filter(n => n.type === 'path').length, 3)
  assert.equal(spark.find(n => n.type === 'circle')?.props?.fill, 'var(--ds-down)')
  for (const prices of [[12], [12, 12], [12, null, 13]]) {
    const nodes = collectElements(Sparkline({ trend: series(prices) }))
    assert.equal(nodes.find(n => n.type === 'circle')?.props?.fill, 'var(--ds-muted)')
  }
  assert.equal(collectElements(Sparkline({ trend: series([12, null]) })).some(n => n.type === 'circle'), false)
  assert.deepEqual(detail.filter(n => n.type === 'rect').map(n => n.props?.['data-move']),
    [undefined, 'rise', undefined, 'fall', undefined, undefined, 'rise', 'fall'])
  assert.deepEqual(detail.filter(n => n.props?.['data-marker']).map(n => n.props?.['data-marker']), ['1', '5', '7'])
  const open = detail.find(n => n.type === 'button' && elementText(n.children).includes('查看完整 K 线'))
  ;(open?.props?.onClick as () => void)()
  assert.deepEqual(opened, ['300695.SZ'])
  const corrected = collectElements(StockTrend({ ...props, corrected: true }))
  assert.ok(!corrected.some(n => n.props?.className === 'ih-price-chart'))
})

function boardReadings(values: Record<string, number | null>) {
  return Object.fromEntries(Object.entries(values).map(([id, value]) => [id, { value, unit: '*' }]))
}

test('三榜迷你折线按走向着色，缺口断线，末点跟随最后一段，辅助线独立', async () => {
  const { Chart } = await buildWorkbenchModule(reactStub, [
    "export { Chart } from './src/client/daily-chart.tsx'",
  ])
  const render = (rule: string, prices: (number | null)[]) => collectElements(Chart({ rule, stock: {
    name: '样本', chart: prices.map((price, i) => [String(i), price, 100]),
    readings: boardReadings({ peak: 14, low: 10 }), details: { intercept: Math.log(10), beta: 0.01 },
  } }))
  for (const rule of ['volumeMove', 'steadyRise', 'drawdownRepair']) {
    const nodes = render(rule, [10, 12, 12, null, 13, 14, 13])
    const paths = nodes.filter(n => n.type === 'path' && n.props?.stroke && !n.props?.strokeDasharray)
    if (rule === 'volumeMove') {
      const bars = nodes.filter(n => n.type === 'path' && !n.props?.stroke)
      assert.ok(bars.length > 1 && bars.length <= 4)
      assert.equal(bars.map(n => n.props?.d).join('').split('Z').length - 1, 7)
    }
    assert.deepEqual(paths.map(n => n.props?.stroke), ['var(--ds-up)', 'var(--ds-muted)', 'var(--ds-down)'])
    assert.equal(paths.map(n => n.props?.d).join('').split('L').length - 1, 4)
    assert.equal(nodes.find(n => n.type === 'circle')?.props?.fill, 'var(--ds-down)')
    const guides = nodes.filter(n => n.props?.strokeDasharray)
    assert.equal(guides.length, rule === 'steadyRise' ? 1 : rule === 'drawdownRepair' ? 2 : 0)
    assert.ok(guides.every(n => n.props?.stroke === 'currentColor'))
  }
  for (const prices of [[10, 10], [10, 11, null, 12], [10]]) {
    const nodes = render('volumeMove', prices)
    assert.equal(nodes.find(n => n.type === 'circle')?.props?.fill, 'var(--ds-muted)')
  }
})

test('走势墙按周期配对量价，选出实际参与排序的量比，其他榜优先显示排序字段且最多三项', async () => {
  const { WallMetrics } = await buildWorkbenchModule(reactStub, [
    "export { WallMetrics } from './src/client/daily-chart.tsx'",
  ])
  const stock = {
    readings: boardReadings({ singlemultiple: 7, singlereturnPct: -1.5, pairmultiple: 5, pairreturnPct: 6.8, sortMultiple: 5 }),
    details: { single: { matched: false }, pair: { matched: true } },
  }
  const volume = (sort: string) => WallMetrics({ rule: 'volumeMove', model: boardModel('volumeMove'), stock, sort })
  const values = volume('matchedMultiple')
  assert.equal(elementText(values), '单日-1.50%量比 7.00×两日+6.80%量比 5.00×')
  const ranked = (tree: unknown) => collectElements(tree).filter(n => n.props?.['data-ranked']).map(elementText)
  assert.deepEqual(ranked(values), ['量比 5.00×'])
  assert.deepEqual(ranked(volume('singleMultiple')), ['量比 7.00×'])
  assert.deepEqual(collectElements(values).filter(n => n.type === 'b').map(n => n.props?.['data-change']), ['down', 'up'])
  const labels = (rule: string, sort: string, model = boardModel(rule)) =>
    collectElements(WallMetrics({ rule, model, sort, stock })).filter(n => n.type === 'small').map(elementText)
  assert.deepEqual(labels('steadyRise', 'residualPct'), ['残差波动', '窗口涨幅', '连续天数'])
  assert.deepEqual(labels('steadyRise', 'slopePct'), ['日斜率', '残差波动', '窗口涨幅'])
  assert.deepEqual(labels('drawdownRepair', 'progressPct'), ['修复进度', '回撤深度', '距前高'])
  assert.deepEqual(labels('drawdownRepair', 'low'), ['低点', '修复进度', '回撤深度'])
  const custom = boardModel('custom', {
    name: '自选', definition: { id: 'custom' }, formula: '自选',
    fields: ['甲','乙','丙','丁'].map(label => ({ label, unit: '%' })),
    display: { columns: [2, 1, 3], sort: 0, direction: 'asc', chart: 30, type: '回踩' },
  })
  assert.deepEqual(labels('custom', '0', custom), ['甲', '丙', '乙'])
  assert.deepEqual(labels('custom', '1', custom), ['乙', '丙', '丁'])
})

test('判定依据区分单日、两日、反向、数据不全与持续达标，是否新增信号单独解释', () => {
  const stock: Stock = {
    name: '英洛华', securityId: '000795.SZ', matched: true, changed: true, kind: '上涨',
    currentGroups: [], scope: { classification: null, groupIds: [], lastImport: null }, chart: [],
    readings: {}, details: { single: { matched: true }, pair: { matched: true } }, reason: '双窗同向达标', moveChange: '同向再触发',
  }
  const basis = (details: Stock['details'], label?: string) => judgmentBasis('volumeMove', { ...stock, details, label })
  assert.equal(basis(stock.details), '单日、两日均达标')
  assert.equal(basis({ single: { matched: true }, pair: { matched: null } }), '单日达标')
  assert.equal(basis({ single: { matched: false }, pair: { matched: true } }), '两日达标')
  assert.equal(basis({}, '先涨后跌'), '单日跌、两日涨')
  assert.equal(basis({}, '先跌后涨'), '单日涨、两日跌')
  assert.match(signalNote('volumeMove', stock), /再次触发/)
  assert.match(signalNote('volumeMove', { ...stock, changed: null }), /不足/)
  assert.match(signalNote('volumeMove', { ...stock, changed: false }), /不重复/)
  assert.equal(judgmentBasis('steadyRise', { ...stock, readings: boardReadings({ streak: 3 }), details: { streakTruncated: true } }), '至少连续 3 日达标')
  assert.equal(judgmentBasis('drawdownRepair', stock), '首次达到该阶段')
  assert.equal(judgmentBasis('drawdownRepair', { ...stock, changed: false }), '未进入更高阶段')
  assert.equal(judgmentBasis('custom', { ...stock, reason: '入组后新进入' }), '入组后达标')
  assert.equal(judgmentBasis('volumeMove', { ...stock, matched: null, reason: '日线缺失' }), '日线缺失')
  const gap = (distance:number,unit='倍') => judgmentBasis('pullback', {
    ...stock,matched:false,reason:'未符合',evidence:{
      shrink:{value:false,unit:'是/否',comparison:{actual:.7+distance,op:'lt',limits:[.7],unit,distance}},
    }
  },'near:shrink')
  assert.equal(gap(.0438761),'距门槛 0.04388倍')
  assert.equal(gap(.25,'%'),'距门槛 0.25 个百分点')
  assert.equal(gap(0),'等于门槛，未通过')
  assert.equal(gap(.00001234), '距门槛 0.00001234倍')
})

test('自定义榜沿用发布的列顺序和未单列的默认排序，读数独立于另一榜的同名版本', () => {
  const custom = {
    name: '缩量回踩', definition: { id: 'pullback' }, formula: '缩量',
    fields: [{ label: '缩量比', unit: 'ratio' }, { label: '涨跌', unit: '%' }],
    display: { columns: [1], sort: 0, direction: 'asc', chart: 60, type: '回踩' },
  }
  const model = boardModel('pullback', custom)
  assert.deepEqual(model.columns, ['1'])
  assert.deepEqual(model.defaultSort, { sort: '0', asc: true })
  const m = boardReadings({ v0: 0.613, v1: -5 })
  assert.equal(model.indicators['0']!.read(m), 0.613)
  assert.equal(model.metric('0', m), '0.61')
  assert.equal(model.metric('1', m), '-5.00%')
  assert.deepEqual(boardModel('other', custom).columns, [])
})

test('方案升级后读数改变位置，原排序和列宽仍指向同一项，删除后不套用到别项', () => {
  const model = (names: string[]) => boardModel('pull', {
    name: '回踩', formula: '量价',
    definition: { id: 'pull', readings: names.map(id => ({ id })) },
    fields: names.map(label => ({ label, unit: label === '量比' ? '倍' : '%' })),
    display: { columns: names.map((_, i) => i), sort: 0, direction: 'asc', chart: 60, type: '回踩' },
  })
  const original = model(['涨幅', '量比'])
  const ratio = original.columns[1]!
  const moved = model(['量比', '涨幅'])
  assert.equal(moved.columns[0], ratio)
  assert.equal(moved.indicators[ratio]!.label, '量比')
  assert.equal(moved.indicators[ratio]!.read(boardReadings({ 涨幅: 12, 量比: 0.7 })), 0.7)
  assert.equal(model(['涨幅', '回撤']).indicators[ratio], undefined)
})

test('量价榜默认只比较达标窗口最大量比，选择列后按该列原值排序', () => {
  const m = boardReadings({ singlemultiple: 7, pairmultiple: 5, sortMultiple: 5 })
  const primary = indicators[rankings.volumeMove.defaultSort.sort]
  assert.equal(primary.read(m), 5)
  assert.equal(indicators.singleMultiple.read(m), 7)
  m.sortMultiple!.value = 7
  assert.equal(primary.read(m), 7)
  assert.equal(indicators.pairMultiple.read(m), 5)
})

// 假 React 不会自动渲染子组件。把侧栏和主工作区放入同一次 hook 轮次。
function withNavigation(workspace: BuiltModule['MonitoringWorkspace']) {
  return (props: Record<string, unknown>) => {
    const tree = workspace(props)
    const nav = collectElements(tree).find(n => n.props?.navigate && n.props?.select)!
    return [tree, (nav.type as BuiltModule['MonitoringWorkspace'])(nav.props!)]
  }
}

const monitorProps = { surface: 'main', onSettings() {} }
const boardProps = { ...monitorProps, options: monitorDefaults }

test('更多名单只列额外名单，窄屏保留信号和符合入口，提示文字不占菜单项', async () => {
  const { SlicePicker } = await buildWorkbenchModule(reactStub, [
    "export { SlicePicker } from './src/client/board-tools.tsx'",
  ])
  const plan = { id: 'demo' }
  const board = {
    meta: { plan },
    counts: { demo: { changed: 0, matched: 8, subjects: 267, evaluated: 265, insufficient: 1 } },
    gaps: [{ securityId: '000001.SZ', status: 'missing', reason: '日线缺失' }],
    funnel: [{ id: 'shrink', name: '缩量', near: 12 }],
    public: [{ id: 'waiting', name: '等待缩量', count: 9 }],
  }
  const extra = ['near:shrink', 'public:waiting', 'unknown', 'insufficient', 'scope']
  const render = (wide: boolean, slice: string) => {
    const nodes = collectElements(SlicePicker({ hub: { plan }, board, wide, slice, choose() {} }))
    const select = nodes.find(n => n.type === 'select')!
    const options = nodes.filter(n => n.type === 'option' && !n.props?.hidden)
    assert.ok(options.every(n => !n.props?.disabled))
    assert.deepEqual(options.map(n => n.props?.value), wide ? extra : ['matched', 'changed', ...extra])
    assert.equal(elementText(options.find(n => n.props?.value === 'unknown')), '数据缺口 · 1')
    assert.equal(elementText(options.find(n => n.props?.value === 'insufficient')), '样本不足 · 1')
    assert.equal(nodes.filter(n => n.type === 'button').length, wide ? 2 : 0)
    return select
  }
  for (const slice of ['changed', 'matched']) {
    const picker = render(true, slice)
    assert.equal(picker.props?.value, '')
    assert.ok(collectElements(picker).some(n => n.props?.hidden && elementText(n) === '更多名单'))
    assert.equal(render(false, slice).props?.value, slice)
  }
  assert.equal(render(true, 'near:shrink').props?.value, 'near:shrink')
  assert.equal(render(false, 'insufficient').props?.['aria-description'], '查看名单 · 样本不足')
})

test('方案看板只缺样本时保留可评估数，不显示数据缺口提示', async () => {
  assert.equal(previewCoverage({ unknown: 1, insufficient: 1 }), ' · 样本不足 1')
  assert.equal(previewCoverage({ unknown: 2, insufficient: 1 }), ' · 样本不足 1 · 数据缺口 1')
  const hooks = createHookRuntime()
  hooks.react.useReducer = () => [0, () => undefined]
  const { DailyBoards } = await buildWorkbenchModule(hooks.react, [
    "export { DailyBoards } from './src/client/daily-boards.tsx'",
  ])
  const restore = stubBrowserGlobals()
  const plan = { id: 'steadyRise', name: '稳步上升', enabled: true, ruleId: 'steadyRise', scope: { kind: 'pool' } }
  const hub = { plan, route: {}, catalog: { preferences: {}, plans: [plan], groups: {} } }
  const stub = stubFetch(() => ({
    latest: '2026-12-25', targetDate: '2026-12-25', groups: {}, gaps: [], items: [], job: { state: 'idle' },
    counts: { steadyRise: { subjects: 312, evaluated: 311, insufficient: 1, matched: 0, changed: 0 } },
  }))
  try {
    const render = () => collectElements(hooks.render(DailyBoards, { ...boardProps, active: true, view: 1, hub, onCalendar() {} }))
    render()
    await new Promise(resolve => setImmediate(resolve))
    const tree = render()
    assert.match(elementText(tree.find(n => n.props?.className === 'ih-board-title')), /可评估 311 只/)
    assert.ok(!tree.some(n => n.props?.className === 'ih-gap-link'))
    assert.doesNotMatch(elementText(tree.find(n => n.props?.className === 'db-summary')), /缺口/)
  } finally { stub.restore(); restore() }
})

test('方案看板和方案表现的方案名只作标题，保留暂停状态、方案摘要和快捷切换', async () => {
  const hooks = createHookRuntime()
  hooks.react.useReducer = () => [0, () => undefined]
  const { DailyBoards } = await buildWorkbenchModule(hooks.react, [
    "export { DailyBoards } from './src/client/daily-boards.tsx'",
  ])
  const plan = {
    id: 'volumeMove', name: '量价异动', enabled: false, version: 3, ruleId: 'volumeMove', ruleVersion: 1,
    scope: { kind: 'pool' }, schedule: 'close',
  }
  const hub = { plan, route: {}, catalog: { preferences: {}, plans: [plan], rules: [], groups: {} } }
  const render = (view: number) => collectElements(hooks.render(DailyBoards, {
    ...boardProps, active: true, view, hub, onCalendar() {},
  }, { runEffects: false }))
  for (const view of [0, 1, 2]) {
    const nodes = render(view)
    const title = nodes.find(n => n.props?.className === 'ih-board-title')
    assert.equal(elementText(collectElements(title).find(n => n.type === 'h3')), '量价异动（暂停）')
    assert.match(elementText(title), /有效候选与观察组/)
    assert.doesNotMatch(elementText(title), /方案 v3|发布历史与回算/)
    assert.ok(!collectElements(title).some(n => n.type === 'select'))
    const tabs = collectElements(nodes.find(n => n.props?.className === 'db-tabs')).filter(n => n.type === 'button')
    assert.equal(tabs.filter(n => n.props?.['aria-pressed']).length, 1)
    const current = tabs.find(n => n.props?.['aria-pressed'])
    assert.match(elementText(current), /量价异动（暂停）/)
    assert.ok(collectElements(current).some(n => n.props?.name === 'pause'))
    assert.ok(collectElements(tabs[1]).some(n => n.props?.name === 'trend'))
  }
})

test('自定义方案读数尚未返回时切换布局，不把占位指标存成用户排序', async () => {
  const hooks = createHookRuntime()
  hooks.react.useReducer = () => [0, () => undefined]
  const { DailyBoards } = await buildWorkbenchModule(hooks.react, [
    "export { DailyBoards } from './src/client/daily-boards.tsx'",
  ])
  const restore = stubBrowserGlobals()
  const plan = {
    id: 'candidate', version: 1, enabled: true, ruleId: 'pullback', ruleVersion: 1,
    name: '候选池回踩', scope: { kind: 'pool' }, schedule: 'close',
  }
  const hub = { plan, route: {}, catalog: { preferences: {}, plans: [plan], rules: [], groups: {} } }
  const stub = stubFetch(() => ({
    counts: {}, groups: {}, gaps: [], job: { state: 'idle' }, items: [],
    custom: {
      name: '缩量回踩', definition: { id: 'pullback' },
      fields: [{ label: '涨幅', unit: '%' }, { label: '量比', unit: '倍' }],
      display: { columns: [0, 1], sort: 1, direction: 'asc', chart: 60 },
    },
  }))
  try {
    const onCalendar = () => {}
    const render = () => collectElements(hooks.render(DailyBoards, { ...boardProps, active: true, view: 1, hub, onCalendar }))
    const layout = render().find(el => el.props?.['aria-label'] === '走势墙')
    ;(layout!.props!.onClick as () => void)()
    await new Promise(resolve => setImmediate(resolve))
    const order = render().find(el => !!el.props?.model && 'sort' in el.props)?.props
    assert.deepEqual([order?.sort, order?.asc], ['1', true])
  } finally { stub.restore(); restore() }
})

test('三榜卡片与切换入口共用信号日期和规则说明，零信号仍能切到全部符合', async () => {
  const hooks = createHookRuntime()
  hooks.react.useReducer = () => [0, () => undefined]
  const { DailyBoards } = await buildWorkbenchModule(hooks.react, [
    "export { DailyBoards } from './src/client/daily-boards.tsx'",
  ])
  const restore = stubBrowserGlobals()
  const latest = '2026-12-24'
  let day = latest
  let view = 0
  const stub = stubFetch(() => ({
    latest, targetDate: day, groups: {}, gaps: [], items: [], job: { state: 'idle' },
    counts: { volumeMove: { subjects: 5, evaluated: 5, matched: 3, changed: 0 } },
  }))
  try {
    const render = () => collectElements(hooks.render(DailyBoards, { ...boardProps,
      active: true, day, view, setView: (v: number) => { view = v }, onCalendar() {},
    }))
    for (const [date, label] of [[latest, '今日信号'], ['2026-12-23', '当日信号']] as const) {
      day = date
      render()
      if (day !== latest) hooks.runPendingEffects()
      await new Promise(resolve => setImmediate(resolve))
      const tree = render()
      const tabs = collectElements(tree.find(n => n.props?.className === 'db-tabs')).filter(n => n.type === 'button')
      assert.equal(tabs.length, 3)
      assert.ok(tabs.every(tab => elementText(tab).includes(label) && elementText(tab).includes('全部符合')))
      assert.match(elementText(tabs[0]), /信号 0.*全部符合 3/)
      assert.match(String(tabs[0]?.props?.['aria-description']), /单日达标/)
      assert.match(String(tabs[1]?.props?.['aria-description']), /重新符合/)
      assert.match(String(tabs[2]?.props?.['aria-description']), /接近前高/)
      const button = (text: string) => tree.find(n => n.type === 'button' && elementText(n) === text)!
      assert.equal(button(label).props?.['aria-description'], tabs[0]?.props?.['aria-description'])
      assert.ok(button('全部符合'))
      assert.ok(tree.some(n => n.props?.className === 'db-empty' && elementText(n).includes('没有触发信号')))
    }
    const jump = render().find(n => n.type === 'button' && elementText(n) === '查看全部符合 3 只')!
    ;(jump.props!.onClick as () => void)()
    assert.equal(view, 1)
  } finally { stub.restore(); restore() }
})

test('评估入口区分首次与零命中重评，窄栏操作保留图标和可访问名称', async () => {
  const hooks = createHookRuntime()
  hooks.react.useReducer = () => [0, () => undefined]
  const { DailyBoards } = await buildWorkbenchModule(hooks.react, [
    "export { DailyBoards } from './src/client/daily-boards.tsx'",
  ])
  const restore = stubBrowserGlobals()
  let day = '2026-12-23'
  const stub = stubFetch(() => ({
    latest: '2026-12-24', targetDate: day, groups: {}, gaps: [], items: [], job: { state: 'idle' },
    dates: ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24'],
    publishedDates: ['2026-12-24', '2026-12-22', '2026-12-21'],
    counts: day === '2026-12-23' ? {} : { volumeMove: { subjects: 5, evaluated: 5, matched: 0, changed: 0 } },
  }))
  try {
    const onCalendar = () => {}
    let picked = ''
    const draw = (narrow: boolean) => collectElements(hooks.render(DailyBoards, {
      ...boardProps, active: true, day, view: 0, narrow, onCalendar,
      onPublished: (value: string) => { picked = value },
    }))
    for (const [date, label] of [['2026-12-23', '评估'], ['2026-12-24', '重新评估']] as const) {
      day = date
      draw(false)
      hooks.runPendingEffects()
      await new Promise(resolve => setImmediate(resolve))
      for (const narrow of [false, true]) {
        const nodes = draw(narrow)
        const empty = elementText(nodes.find(n => n.props?.className === 'db-empty'))
        const previous = nodes.find(n => n.type === 'button' && elementText(n).includes('查看上次发布'))
        if (label === '评估') {
          assert.match(empty, /2026-12-23 尚未发布/)
          assert.ok(previous)
          ;(previous.props!.onClick as () => void)()
          assert.equal(picked, '2026-12-22')
        } else {
          assert.match(empty, /评估完成，当日没有符合条件的股票/)
          assert.equal(previous, undefined)
        }
        const actions = nodes.find(n => n.props?.className === 'db-actions')!
        const [search, button] = actions.children as [ElementLike, ElementLike]
        assert.equal(search.props?.['aria-label'], '名称或代码')
        assert.equal(button.props?.['aria-label'], label)
        assert.equal(button.props?.['aria-description'], label + ' · 量价异动 · ' + date)
        assert.equal(elementText(button), narrow ? '' : label)
        assert.ok(collectElements(button).some(n => n.props?.name === 'update'))
      }
    }
  } finally { stub.restore(); restore() }
})

test('榜单布局不注册数字快捷键，不足 760px 时退回行情表，拉宽只恢复未被改选的分栏', async () => {
  const hooks = createHookRuntime()
  hooks.react.useLayoutEffect = hooks.react.useEffect
  hooks.react.useReducer = () => [0, () => undefined]
  const { DailyBoards } = await buildWorkbenchModule(hooks.react, [
    "export { DailyBoards } from './src/client/daily-boards.tsx'",
  ])
  const restore = stubBrowserGlobals()
  const stub = stubFetch(() => ({
    counts: {}, groups: { a: '甲组', b: '乙组' }, gaps: [], job: { state: 'idle' },
    items: [{
      securityId: '000795.SZ', name: '英洛华', kind: '上涨', matched: true, changed: true, moveChange: '同向再触发',
      scope: { classification: 'pending', groupIds: [] },
      currentGroups: ['甲组', '★ 乙组'],
      readings: boardReadings({ singlemultiple: 7.13, sortMultiple: 7.13 }), details: { single: { matched: true } },
    }],
  }))
  let resize: (width: number) => void
  let listensForKeys = false
  Object.assign(window, {
    ResizeObserver: class {
      constructor(notify: (entries: unknown[]) => void) {
        resize = width => notify([{ contentRect: { width } }])
      }
      observe() {}
    },
    addEventListener(type: string) { if (type === 'keydown') listensForKeys = true },
  })
  Object.assign(document, { querySelector: () => null })
  try {
    const render = () => collectElements(hooks.render(DailyBoards, { ...boardProps, active: true, view: 1, onCalendar() {} }, { runEffects: false }))
    const root = render().find(n => n.props?.className === 'db-root')!.props!.ref as { current: unknown }
    root.current = { clientWidth: 760, getClientRects: () => [{}], contains: () => true, querySelector: () => null }
    hooks.runEffects()
    await new Promise(resolve => setImmediate(resolve))
    const button = (label: string) => render().find(n => n.props?.['aria-label'] === label)!.props!
    const split = () => button('左右分栏')
    assert.equal(split().disabled, false, '首次测量不等待 ResizeObserver 回调')
    for (const label of ['行情表', '走势墙', '左右分栏']) {
      assert.equal(button(label)['aria-description'], label)
      assert.equal(button(label).title, undefined, '避免同时弹出桌面端原生提示')
    }
    assert.equal(split().disabled, false)
    ;(split().onClick as () => void)()
    assert.equal(split()['aria-pressed'], true)
    const list = render().find(n => n.props?.['aria-label'] === '榜单股票')!
    const card = collectElements(list).find(n => n.type === 'button')!
    assert.equal(card.props?.onKeyDown, undefined)
    assert.equal(card.props?.tabIndex, undefined)
    assert.equal(card.children.length, 2)
    const [heading, meta] = card.children as ElementLike[]
    const signal = heading!.children[1] as ElementLike
    const renderSignal = signal.type as (props: unknown) => unknown
    assert.equal(elementText(heading), '英洛华')
    assert.equal(elementText(renderSignal(signal.props)), '放量上涨')
    assert.equal(elementText(meta), '000795.SZ量比 7.13×')
    assert.doesNotMatch(elementText(card), /已观察|待决定|甲组|乙组|★/)
    resize!(759)
    assert.equal(split().disabled, true)
    assert.equal(split()['aria-description'], '左右分栏需要至少 760 像素的榜单宽度')
    assert.equal(button('行情表')['aria-pressed'], true)
    resize!(760)
    assert.equal(split()['aria-pressed'], true)
    resize!(360)
    ;(button('走势墙').onClick as () => void)()
    assert.equal(listensForKeys, false)
    resize!(960)
    assert.equal(button('走势墙')['aria-pressed'], true)
  } finally { stub.restore(); restore() }
})

test('方案看板三个布局共用逐股勾选，查看股票和自动退回行情表不改变名单', async () => {
  const hooks = createHookRuntime(true)
  hooks.react.useLayoutEffect = hooks.react.useEffect
  hooks.react.useReducer = () => [0, () => undefined]
  const { DailyBoards } = await buildWorkbenchModule(hooks.react, [
    "export { DailyBoards } from './src/client/daily-boards.tsx'",
  ])
  const restore = stubBrowserGlobals()
  const plan = { id: 'volumeMove', name: '量价异动', enabled: true, ruleId: 'volumeMove', scope: { kind: 'pool' } }
  const hub = { plan, route: {}, catalog: { preferences: {}, plans: [plan], groups: {} } }
  const items = ['甲', '乙', '丙'].map((name, i) => ({
    name, securityId: String(i), matched: true, changed: true, scope: { groupIds: [] },
    readings: boardReadings({ singlemultiple: 5, sortMultiple: 5 }), details: { single: { matched: true } },
  }))
  const stub = stubFetch(() => ({
    items, groups: {}, gaps: [], job: { state: 'idle' }, meta: { plan, coverage: {}, params: {} },
    counts: { volumeMove: { subjects: 3, evaluated: 3, matched: 3, changed: 3 } },
  }))
  let resize: (width: number) => void
  Object.assign(window, { ResizeObserver: class {
    constructor(notify: (entries: unknown[]) => void) {
      resize = width => notify([{ contentRect: { width } }])
    }
    observe() {}
  } })
  try {
    const props = { ...boardProps, active: true, view: 1, hub, onCalendar() {} }
    const render = () => collectElements(hooks.render(DailyBoards, props, { runEffects: false }))
    const root = render().find(n => n.props?.className === 'db-root')!.props!.ref as { current: unknown }
    root.current = { clientWidth: 900, querySelector: () => null }
    hooks.runEffects()
    await new Promise(resolve => setImmediate(resolve))
    const control = (name: string) => render().find(n => n.props?.['aria-label'] === name)!.props!
    const layout = (name: string) => (control(name).onClick as () => void)()
    const toggle = (name: string) => (control('选取' + name).onChange as () => void)()
    const verify = (ids: string[]) => {
      const nodes = render()
      assert.deepEqual(items.filter(s => control('选取' + s.name).checked).map(s => s.securityId), ids)
      assert.deepEqual(nodes.find(n => n.props?.check && n.props?.rows)?.props?.checked, ids)
      for (const b of nodes.filter(n => n.type === 'button')) {
        assert.ok(!collectElements(b).some(n => n.props?.type === 'checkbox'))
      }
    }
    toggle('甲')
    layout('走势墙')
    verify(['0'])
    toggle('丙')
    verify(['0', '2'])
    assert.ok(!render().some(n => n.props?.stock && n.props?.onClose))
    layout('左右分栏')
    verify(['0', '2'])
    const list = render().find(n => n.props?.['aria-label'] === '榜单股票')
    const second = collectElements(list).filter(n => n.type === 'button')[1]!
    ;(second.props!.onClick as () => void)()
    toggle('甲')
    verify(['2'])
    assert.equal(control('左右分栏')['aria-pressed'], true)
    assert.equal(render().find(n => n.props?.embedded)?.props?.stock, items[1])
    resize!(759)
    assert.equal(control('行情表')['aria-pressed'], true)
    verify(['2'])
    resize!(900)
    toggle('丙')
    layout('行情表')
    verify([])
  } finally { stub.restore(); restore() }
})

test('排序入口与表头联动，布局切换保留顺序，缺值始终排末尾', async () => {
  const hooks = createHookRuntime()
  hooks.react.useReducer = () => [0, () => undefined]
  const { DailyBoards } = await buildWorkbenchModule(hooks.react, [
    "export { DailyBoards } from './src/client/daily-boards.tsx'",
  ])
  const restore = stubBrowserGlobals()
  const stub = stubFetch(() => ({
    counts: {}, groups: {}, gaps: [], job: { state: 'idle' },
    items: [['B', 2], ['A', 2], ['C', 5], ['D', null]].map(([name, multiple], i) => ({
      name, securityId: name, scope: { groupIds: [] }, currentGroups: [], changed: true,
      readings: boardReadings({ singlemultiple: Number(multiple) || null, pairmultiple: 8, sortMultiple: i === 0 ? 8 : Number(multiple) || null }),
    })),
  }))
  try {
    const render = (view = 1) => collectElements(hooks.render(DailyBoards, { ...boardProps, active: true, view, onCalendar() {} }))
    const rows = () => render().filter(n => ['db-name', 'db-wall-name'].includes(String(n.props?.className))).map(n => n.children[0])
    const control = (n: ElementLike) => !!n.props?.model && 'sort' in n.props && 'onChange' in n.props
    const click = (n: ElementLike) => (n.props!.onClick as () => void)()
    const choose = (label: string) => {
      const draw = () => collectElements(hooks.render(() => {
        const sort = collectElements(DailyBoards({ ...boardProps, active: true, view: 1, onCalendar() {} })).find(control)!
        return (sort.type as (props: unknown) => unknown)(sort.props)
      }, {}))
      click(draw().find(n => n.props?.['aria-label'] === '排序')!)
      click(draw().find(n => n.props?.['aria-label'] === label || n.children.includes(label))!)
    }
    render()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(rows(), ['B', 'C', 'A', 'D'])
    choose('单日量比升序')
    assert.deepEqual(rows(), ['A', 'B', 'C', 'D'])
    click(render().find(n => n.type === 'button' && n.children.includes('单日量比'))!)
    assert.equal(render().find(control)?.props?.asc, false)
    click(render().find(n => n.props?.['aria-label'] === '走势墙')!)
    assert.deepEqual(rows(), ['C', 'A', 'B', 'D'])
    choose('恢复默认排序')
    assert.deepEqual(rows(), ['B', 'C', 'A', 'D'])
    assert.equal(render(2).find(control), undefined)
  } finally { stub.restore(); restore() }
})

test('三榜按判定日筛选，归类和观察组互斥时以最后选择为准，保留待决定且在组等有效组合', async () => {
  const hooks = createHookRuntime(true)
  hooks.react.useReducer = () => [0, () => undefined]
  const { DailyBoards } = await buildWorkbenchModule(hooks.react, [
    "export { DailyBoards } from './src/client/daily-boards.tsx'",
  ])
  const restore = stubBrowserGlobals()
  const stub = stubFetch(() => ({
    groups: { a: '甲组', b: '乙组' }, counts: {}, gaps: [], job: { state: 'idle' },
    targetDate: '2026-12-25',
    items: [['a', 'b'], ['b'], [], null, ['a'], ['b'], []].map((groupIds, i) => ({
      securityId: String(i), name: '股票' + i,
      scope: { groupIds, classification: ['observed','pending','dismissed',null,'later','cleared','pending'][i] },
      currentGroups: i === 2 ? ['甲组'] : [],
      changed: true, readings: {},
    })),
  }))
  try {
    let view = 0
    const render = () => collectElements(hooks.render(DailyBoards, { ...boardProps, active: true, view, onCalendar() {} }))
    const selector = (field='观察组') => render().find(n => n.props?.['aria-label'] === field)!
    const rows = () => render().filter(n => n.props?.className === 'db-name').map(n => n.children[0])
    const choose = (label: string, field='观察组') => {
      const picker = selector(field)
      const option = collectElements(picker).find(n => n.type === 'option' && elementText(n) === label)!
      const change = picker.props!.onChange as (event: unknown) => void
      change({ target: { value: option.props!.value } })
    }
    render()
    const filterButton = () => selector('筛选').props!
    assert.equal(filterButton()['aria-expanded'], false)
    assert.equal(selector('观察组'), undefined)
    ;(filterButton().onClick as () => void)()
    assert.equal(filterButton()['aria-expanded'], true)
    assert.ok(render().some(n => n.props?.label === '看板筛选'))
    for (const rule of ['量价异动', '稳步上升', '回撤修复']) {
      if (rule !== '量价异动') {
        const tab = render().find(n => n.type === 'button' && elementText(n).startsWith(rule))!
        ;(tab.props!.onClick as () => void)()
        render()
        hooks.runPendingEffects()
      }
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(selector().props!.value, '')
      assert.deepEqual(collectElements(selector()).filter(n => n.type === 'option').map(elementText),
        ['不限观察组', '在观察组内', '不在观察组', '甲组', '乙组'])
      choose('在观察组内')
      assert.equal(selector().props!['data-filtered'], true)
      assert.equal(render().some(n => n.type === 'button' && elementText(n) === '清除'), false)
      assert.equal(render().some(n => n.props?.className === 'db-tools'), false)
      assert.deepEqual(rows(), ['股票0', '股票1', '股票4', '股票5'])
      choose('暂不关注', '归类')
      assert.equal(selector().props!['data-filtered'], false)
      assert.equal(selector('归类').props!['data-filtered'], true)
      assert.equal(selector().props!.value, '')
      assert.deepEqual(rows(), ['股票2'])
      choose('甲组')
      assert.equal(selector('归类').props!.value, '')
      assert.deepEqual(rows(), ['股票0', '股票4'])
      choose('已观察', '归类')
      assert.equal(selector().props!.value, 'a')
      assert.deepEqual(rows(), ['股票0'])
      choose('不在观察组')
      assert.equal(selector('归类').props!.value, '')
      assert.deepEqual(rows(), ['股票2', '股票6'])
      choose('已观察', '归类')
      assert.equal(selector().props!.value, '')
      assert.deepEqual(rows(), ['股票0'])
      choose('乙组')
      choose('待决定', '归类')
      assert.deepEqual(rows(), ['股票1'])
      choose('甲组')
      assert.equal(selector('归类').props!.value, 'pending')
      assert.deepEqual(rows(), [])
      choose('稍后处理', '归类')
      assert.deepEqual(rows(), ['股票4'])
      choose('在观察组内')
      choose('已清理', '归类')
      assert.deepEqual(rows(), ['股票5'])
      choose('不限观察组')
      assert.equal(selector('归类').props!.value, 'cleared')
      choose('全部归类', '归类')
      assert.equal(rows().length, 7)
      assert.equal(selector('归类').props!['aria-description'], '按判定日的归类状态筛选')
      choose('待决定', '归类')
      view = 1
      assert.deepEqual(rows(), ['股票1', '股票6'])
      view = 2
      assert.equal(selector().props!['aria-description'], '按判定日所属的观察组筛选')
      assert.equal(selector('归类').props!.value, 'pending')
      const search = selector('名称或代码').props!
      ;(search.onChange as (event: unknown) => void)({ target: { value: '股票1' } })
      assert.equal(selector('名称或代码').props!['data-filtered'], true)
      assert.equal(filterButton()['data-filtered'], true)
      choose('全部归类', '归类')
      ;(selector('名称或代码').props!.onChange as (event: unknown) => void)({ target: { value: '' } })
      assert.equal(selector('名称或代码').props!['data-filtered'], false)
      assert.equal(filterButton()['data-filtered'], false)
      view = 0
    }
  } finally { stub.restore(); restore() }
})

test('名单总数不变时仍列出新增与移出，点击移出股票可查看详情', async () => {
  const hooks = createHookRuntime(true)
  const { BoardChanges } = await buildWorkbenchModule(hooks.react, [
    "export { BoardChanges } from './src/client/board-tools.tsx'",
  ])
  let selected = ''
  const hub = { date: '2026-12-23', openStock: (id: string) => { selected = id } }
  const changes = {
    previousAt: '2026-12-23 15:10', currentAt: '2026-12-23 15:15',
    added: ['000001.SZ'], removed: ['600519.SH'],
    names: { '000001.SZ': '平安银行', '600519.SH': '贵州茅台' },
  }
  const render = () => collectElements(hooks.render(BoardChanges, { hub, changes }))
  const click = (text: string) => {
    const button = render().find(n => n.type === 'button' && elementText(n).includes(text))!
    ;(button.props!.onClick as () => void)()
  }
  click('名单变化')
  const text = elementText(render()[0])
  assert.match(text, /新增 1 只.*平安银行.*移出 1 只.*贵州茅台/)
  click('贵州茅台')
  assert.equal(selected, '600519.SH')
  assert.equal(render().find(n => n.type === 'button')?.props?.['aria-expanded'], false)
})

test('试调期间其它入口发布新版本，保留编辑值、更新未编辑值并撤销确认', async () => {
  const hooks = createHookRuntime(true)
  const { Tune } = await buildWorkbenchModule(hooks.react, [
    "export { Tune } from './src/client/board-tools.tsx'",
  ])
  const original = globalThis.fetch
  const rule = { id:'steadyRise', version:1, fields:{days:{label:'窗口'},residualPct:{label:'波动',unit:'%'}} }
  const plan = { id:'p', name:'稳步上升', version:1, ruleId:rule.id, ruleVersion:1, params:{days:20, residualPct:2} }
  globalThis.fetch = async () => jsonResponse({before:structuredClone(plan), snapshot:'s',matched:5,changed:2})
  try {
    const hub = { plan, catalog:{rules:[rule]}, date:'2026-12-23' }
    const render = () => collectElements(hooks.render(Tune, {hub,onTrial:()=>{}}))
    const button = (name:string) => render().find(n => n.type==='button' && n.children.includes(name))
    const click = async (name:string) => {
      ;(button(name)!.props!.onClick as () => void)()
      await new Promise(resolve=>setImmediate(resolve))
    }
    await click('条件与试调')
    const fields=()=>render().find(n=>n.props?.openOnly)!.props!
    ;(fields().change as (v:unknown)=>void)({...plan.params,residualPct:1.5})
    await click('试算变化')
    assert.ok(button('应用到当前方案'))
    plan.params = {days:15,residualPct:2}
    plan.version++
    render()
    hooks.runPendingEffects()
    assert.deepEqual(fields().params, {days:15,residualPct:1.5})
    assert.equal(button('应用到当前方案'),undefined)
  } finally { globalThis.fetch = original }
})

test('工作台渲染不回归：保留证券详情入口，取消复盘预填', async () => {
  const workspace = await buildWorkbenchModule()
  const tree = workspace.Workbench({ surface: 'main', host: {}, turnSignal: 0 })
  assert.ok(tree !== null && tree !== undefined, 'Workbench 应返回元素树')
  const elements = collectElements(tree)

  const monitoring = elements.find((element) => element.type === workspace.MonitoringWorkspace)
  assert.ok(monitoring !== undefined, '工作台应挂载监控页')
  assert.equal(monitoring.props?.active, false)
  assert.equal(typeof monitoring.props?.onOpenSecurityDetail, 'function')

  const candidate = elements.find((element) => element.type === workspace.CandidateWorkspace)
  assert.ok(candidate !== undefined, '工作台应挂载候选归类页')
  assert.equal(candidate.props?.onOpenMonitoringReview, undefined)

  const observation = elements.find((element) => element.type === workspace.ObservationWorkspace)
  assert.ok(observation !== undefined, '工作台应挂载观察组页')
  assert.equal(observation.props?.onOpenMonitoringReview, undefined)

  const nav = elements.find((element) => element.type === 'nav')
  assert.ok(nav !== undefined, '工作台应有页签导航')
  const navTexts = collectElements(nav)
    .filter((element) => element.type === 'button')
    .map((element) => elementText(element.children).trim())
  assert.deepEqual(navTexts, ['问财选股', '导入股票', '候选归类', '自选观察', '投研中枢', '数据后台'],
    '六个顶栏页签按约定顺序显示')
  assert.ok(!elementText(nav).includes('成果'), 'Research 退役后没有「成果」页签')
})

// --- 监控只读定位候选（工单 03 第二轮评审） -----------------------------

const CANDIDATE_DETAIL = {
  candidateId: '600000.SH',
  securityId: '600000.SH',
  code: '600000',
  exchange: 'SH',
  name: '贵州茅台',
  state: 'pending',
  queueOrder: 1,
  firstSeenAt: '2026-11-20T00:00:00.000Z',
  lastActionAt: null,
  lastAction: null,
  viewedAt: null,
  revision: 1,
  firstSelectedOn: '2026-11-20',
  lastSelectedOn: '2026-11-20',
  selectionCount: 1,
  sourceCount: 1,
  selections: [],
  sources: [],
  history: [],
  groupIds: [],
  groups: [],
  notes: [],
  noteTotal: 0,
  notesOffset: 0,
  notesLimit: 20,
  moreNotes: false,
  evidenceLimit: 20,
  evidenceOffset: 0,
  moreEvidence: false,
}

const EMPTY_QUEUE = {
  items: [],
  pendingPosition: null,
  pendingTotal: 0,
  total: 0,
  selectionToken: 'token-1',
  limit: 100,
  offset: 0,
  dates: [],
  filters: {
    importDate: null,
    selectionKinds: ['first', 'repeat'],
    scopes: ['unprocessed', 'processed'],
    observation: 'all',
  },
  search: '',
  result: null,
  sort: { column: 'queue', direction: 'asc' },
  current: null,
  cursor: 0,
  navigationRevision: 0,
  ended: false,
  inFilter: true,
  hasNext: false,
  counts: { unprocessed: 0, processed: 0 },
  round: { viewed: 0, processed: 0, remaining: 0 },
  nextStep: '',
}

/**
 * 最简浏览器全局：让工作台挂载 effect（窗口焦点、可见性、计时器）能在 Node 里跑完。
 * 可见性固定为 hidden，轮询不会继续发起网络请求。
 */
function stubBrowserGlobals(): () => void {
  const host = globalThis as { window?: unknown; document?: unknown }
  host.window = {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    setInterval: () => 0,
    clearInterval: () => undefined,
    setTimeout: () => 0,
    clearTimeout: () => undefined,
    setFocus: () => undefined,
  }
  host.document = {
    visibilityState: 'hidden',
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    fullscreenEnabled: false,
    fullscreenElement: null,
    documentElement: { lang: 'zh-CN' },
  }
  return () => {
    delete host.window
    delete host.document
  }
}

/** 记录一次 HTTP 调用；只实现 api.ts 需要的 `ok`/`json`。 */
function stubFetch(handler: (url: string, init?: RequestInit) => unknown,
): { calls: Array<{ url: string; method: string; body: string | null }>; restore(): void } {
  const calls: Array<{ url: string; method: string; body: string | null }> = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    calls.push({
      url,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? init.body : null,
    })
    // 先 await：handler 抛错时让 fetch 真正拒绝，测试才能覆盖断链分支。
    return jsonResponse(await handler(url, init))
  }) as typeof fetch
  return {
    calls,
    restore() {
      globalThis.fetch = original
    },
  }
}

test('空观察列表立即切换分组，快速切回时按新版本保存最后选择', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  let release!: () => void
  const first = new Promise<void>(resolve => { release = resolve })
  const writes: unknown[] = []
  let groupId: string | null = null
  const stub = stubFetch(async (url, init) => {
    if (url.endsWith('/execute')) {
      const { input } = JSON.parse(String(init?.body)).command
      writes.push(input)
      await first
      groupId = input.groupId
      return { result: {} }
    }
    return {
      groups: [{ groupId: 'default', name: '默认观察组', memberCount: 0 }],
      stocks: [], total: 0, filteredTotal: 0, offset: 0, limit: 50,
      state: { groupId, sort: 'joined', currentSecurityId: null }, navigationRevision: writes.length,
    }
  })
  const render = () => collectElements(runtime.render(workspace.ObservationWorkspace, { active: true }))
    .filter(node => node.props?.className === 'ds-observation-group-select')
  try {
    render()
    await new Promise(resolve => setImmediate(resolve))
    const click = (index: number) => {
      const button = render()[index]!
      assert.equal(button.props?.disabled, false)
      ;(button.props?.onClick as () => void)()
      assert.equal(render()[index]?.props?.['aria-current'], true)
    }
    click(1)
    click(0)
    release()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(writes, [{ groupId: 'default', expectedRevision: 0 }, { groupId: null, expectedRevision: 1 }])
    assert.equal(render()[0]?.props?.['aria-current'], true)
  } finally {
    release()
    stub.restore()
  }
})

test('观察列表点击即定位：立即展示详情，后台只保存最后一次选择', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const a = { securityId: '000001.SZ', name: '平安银行', groupIds: ['default'] }
  const b = { securityId: '600000.SH', name: '浦发银行', groupIds: ['default'] }
  let current = a.securityId
  let revision = 0
  const writes: Array<{ name: string; input: Record<string, string> }> = []
  const stub = stubFetch(async (url, init) => {
    if (url.endsWith('/execute')) {
      const { command } = JSON.parse(String(init?.body)) as { command: { name: string; input: Record<string, string> } }
      writes.push(command)
      current = command.input.securityId!
      revision += 1
      return {
        result: {
          state: { groupId: null, sort: 'joined', currentSecurityId: current },
          navigationRevision: revision,
          focusedSecurityId: current,
        },
      }
    }
    if (url.includes('/observation/security?')) {
      const securityId = new URL(url, 'http://test').searchParams.get('securityId')
      const stock = [a, b].find(entry => entry.securityId === securityId)!
      return { ...stock, exchange: 'SZ', groupIds: stock.groupIds, notes: [] }
    }
    return {
      groups: [{ groupId: 'default', name: '默认观察组', memberCount: 2 }],
      total: 2, filteredTotal: 2, stocks: [a, b], offset: 0, limit: 50,
      state: { groupId: null, sort: 'joined', currentSecurityId: current },
      navigationRevision: revision,
    }
  })
  const render = () => {
    const nodes = collectElements(runtime.render(workspace.ObservationWorkspace, { active: true }))
    return {
      members: nodes.find(node => Array.isArray(node.props?.stocks) && typeof node.props?.onStock === 'function')?.props,
      candidate: nodes.find(node => node.props?.candidate)?.props?.candidate as { securityId?: string } | undefined,
    }
  }
  try {
    render()
    await tick()
    await tick()
    await tick()
    assert.equal(render().members?.selectedId, a.securityId, '首次进入以范围记住的证券为当前位置')
    const members = render().members
    ;(members?.onStock as (securityId: string) => void)(b.securityId)
    ;(members?.onStock as (securityId: string) => void)(a.securityId)
    render()
    await tick()
    await tick()
    assert.equal(render().candidate?.securityId, a.securityId, '最终展示最后一次选择')
    assert.deepEqual(writes.map(entry => entry.name), ['observation.focus', 'observation.focus'])
    assert.deepEqual(writes.map(entry => entry.input.securityId), [b.securityId, a.securityId],
      '后台按顺序合并保存最后一次选择')
  } finally {
    stub.restore()
  }
})

test('观察页切组：确认前不显示旧列表，确认后按目标范围自己的排序与位置恢复', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const a = { securityId: '000001.SZ', name: '平安银行', groupIds: ['default'] }
  const b = { securityId: '600000.SH', name: '浦发银行', groupIds: ['default'] }
  let releaseWrite!: () => void
  const gate = new Promise<void>(resolve => { releaseWrite = resolve })
  let groupId: string | null = null
  let revision = 0
  const stub = stubFetch(async (url, init) => {
    if (url.endsWith('/execute')) {
      await gate
      const { command } = JSON.parse(String(init?.body)) as { command: { input: { groupId?: string | null } } }
      groupId = command.input.groupId ?? null
      revision += 1
      return {
        result: {
          state: { groupId, sort: 'code_desc', currentSecurityId: b.securityId },
          navigationRevision: revision,
        },
      }
    }
    if (url.includes('/observation/security?')) {
      const securityId = new URL(url, 'http://test').searchParams.get('securityId')
      const stock = [a, b].find(entry => entry.securityId === securityId)!
      return { ...stock, exchange: 'SZ', notes: [] }
    }
    const scoped = groupId !== null
    const stocks = scoped ? [b] : [a, b]
    return {
      groups: [{ groupId: 'default', name: '默认观察组', memberCount: scoped ? 1 : 2 }],
      total: 2, filteredTotal: stocks.length, stocks, offset: 0, limit: 50,
      state: { groupId, sort: scoped ? 'code_desc' : 'joined', currentSecurityId: scoped ? b.securityId : a.securityId },
      navigationRevision: revision,
    }
  })
  const render = () => {
    const nodes = collectElements(runtime.render(workspace.ObservationWorkspace, { active: true }))
    return {
      chips: nodes.filter(node => node.props?.className === 'ds-observation-group-select'),
      stocks: nodes.find(node => Array.isArray(node.props?.stocks) && typeof node.props?.onStock === 'function')?.props?.stocks as unknown[] | undefined,
      sortLabel: nodes.find(node => node.props?.['aria-label'] === '观察证券排序')?.children,
    }
  }
  try {
    render()
    await tick()
    assert.equal(render().stocks?.length, 2)
    ;(render().chips[1]!.props?.onClick as () => void)()
    const switching = render()
    assert.equal(switching.chips[1]?.props?.['aria-current'], true, '立即高亮目标组')
    assert.equal(switching.stocks, undefined, '确认前不沿用旧列表')
    releaseWrite()
    await tick()
    await tick()
    const loaded = render()
    assert.deepEqual(loaded.stocks, [b], '确认后读取目标范围成员')
    assert.equal(elementText(loaded.sortLabel).trim(), '代码 · 降序', '目标范围恢复自己的排序')
  } finally {
    releaseWrite()
    await tick()
    stub.restore()
  }
})

test('多组证券切组时不沿用汇总加入时间，写入结果未知时恢复已确认列表', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const stocks = [{ securityId: '000001.SZ', groupIds: ['default', 'other'] }]
  const stub = stubFetch(async url => {
    if (url.endsWith('/execute')) throw new Error('offline')
    return {
      groups: [{ groupId: 'default', name: '默认观察组', memberCount: 1 }],
      stocks, total: 1, filteredTotal: 1, offset: 0, limit: 50,
      state: { groupId: null, sort: 'joined', currentSecurityId: null }, navigationRevision: 0,
    }
  })
  const render = () => collectElements(runtime.render(workspace.ObservationWorkspace, { active: true }))
  try {
    render()
    await new Promise(resolve => setImmediate(resolve))
    const group = render().find(node => node.props?.['aria-description'] === '默认观察组')
    ;(group?.props?.onClick as () => void)()
    assert.equal(render().some(node => node.props?.stocks), false)
    await new Promise(resolve => setImmediate(resolve))
    const restored = render()
    assert.deepEqual(restored.find(node => node.props?.stocks)?.props?.stocks, stocks)
    const all = restored.find(node => node.props?.className === 'ds-observation-group-select')
    assert.equal(all?.props?.['aria-current'], true)
    assert.equal(all?.props?.disabled, true)
  } finally {
    stub.restore()
  }
})

test('详情回读：暂不关注的证券加入观察组后，榜单详情标题展示现有归属', async t => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const props = { embedded: true, securityId: '300092.SZ', signalDate: '2026-12-28',
    signalClassification: 'dismissed', narrow: false, onClose() {} }
  let name = ''
  const api = stubFetch(() => ({
    securityId: props.securityId, code: '300092', name: '科新机电', exchange: 'SZ', state: 'dismissed',
    groups: name ? [{ groupId: 'focus', name }] : [], groupIds: name ? ['focus'] : [],
    selections: [], sources: [], history: [], notes: [], noteTotal: 0, sourceCount: 1,
  }))
  t.after(api.restore)
  const draw = () => collectElements(runtime.render(workspace.SecurityDetailOverlay, props))
  const card = () => draw().find(n => n.type === workspace.SecurityDetailCard)!.props!
  draw()
  await new Promise(resolve => setImmediate(resolve))
  name = '重点跟踪'
  await (card().onReload as () => Promise<void>)()
  assert.equal(api.calls.filter(c => c.url.includes('/observation/security?')).length, 2)
  assert.deepEqual((card().candidate as {groups: unknown[]}).groups, [{groupId:'focus', name}])
  const header = collectElements(workspace.SecurityDetailCard(card())).find(n => n.props?.className === 'ds-observation-security-heading')
  assert.match(elementText(header), /重点跟踪/)
  assert.match(elementText(header), /暂不关注/)
})

test('详情回读：投研中枢刷新时已打开的股票跟进观察关系，不触发写入通知', async t => {
  const runtime = createHookRuntime(true)
  const workspace = await buildWorkbenchModule(runtime.react)
  let changed = 0
  let group = '旧组'
  const api = stubFetch(() => ({securityId:'300092.SZ', state:'dismissed', groups:[{groupId:'g', name:group}]}))
  t.after(api.restore)
  const props = { securityId:'300092.SZ', signalDate:'2026-12-28', narrow:false, onClose() {},
    onChanged: () => { changed++ }, factsToken:0 }
  const draw = () => collectElements(runtime.render(workspace.SecurityDetailOverlay,props))
  const current = () => (draw().find(n => n.props?.candidate)!.props!.candidate as {groups: {name:string}[]}).groups[0]!.name
  draw()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(current(), '旧组')
  group = '新组'
  props.factsToken++
  draw()
  runtime.runPendingEffects()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(current(), '新组')
  group = '手动核对'
  const refresh = draw().find(n => n.props?.onRefresh)!.props!.onRefresh as () => Promise<void>
  await refresh()
  assert.equal(current(), '手动核对')
  assert.equal(changed, 0)
  assert.equal(api.calls.length, 3)
  assert.ok(api.calls.every(call => call.method === 'GET'))
})

test('详情回读：迟到的旧结果不覆盖新组，读取失败保留原详情并可重试', async t => {
  const runtime = createHookRuntime(true)
  const workspace = await buildWorkbenchModule(runtime.react)
  const props = { securityId: '300092.SZ', narrow: false, onClose() {}, factsToken: 0 }
  const detail = (name: string) => ({ securityId: props.securityId, groups: [{ groupId: 'g', name }] })
  let finish!: (value: unknown) => void
  const slow = new Promise(resolve => { finish = resolve })
  let reads = 0
  const api = stubFetch(() => {
    switch (++reads) {
      case 1: return slow
      case 2: return detail('新组')
      case 3: throw new Error('连接中断')
      default: return detail('重试后的组')
    }
  })
  t.after(api.restore)
  const draw = () => collectElements(runtime.render(workspace.SecurityDetailOverlay, props))
  const card = () => draw().find(el => el.type === workspace.SecurityDetailCard)!.props!
  draw()
  props.factsToken++
  draw()
  runtime.runPendingEffects()
  await new Promise(resolve => setImmediate(resolve))
  finish(detail('旧组'))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(card().candidate, detail('新组'))
  await (card().onRefresh as () => Promise<void>)()
  assert.deepEqual(card().candidate, detail('新组'))
  assert.match(elementText(draw().find(el => el.props?.role === 'alert')), /仍显示上次读取的详情/)
  const retry = draw().find(el => el.type === 'button' && elementText(el) === '重新读取')!
  ;(retry.props!.onClick as () => void)()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(card().candidate, detail('重试后的组'))
  assert.ok(!draw().some(el => el.props?.role === 'alert'))
})

test('独立证券详情：只读读取 security.detail，不写队列位置或查看标记', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react, [
    "export { SecurityDetailOverlay } from './src/client/security-detail.tsx'",
  ])
  const fetchStub = stubFetch((url) => {
    if (url.includes('/observation/security?')) {
      return {
        securityId: '600000.SH', candidateId: '600000.SH', code: '600000', name: '浦发银行',
        exchange: 'SH', state: 'observed', revision: 3, viewedAt: null, groups: [], groupIds: [],
        notes: [], noteTotal: 0, notesOffset: 0, notesLimit: 20, moreNotes: false,
        selections: [], sources: [], history: [], firstSelectedOn: null, lastSelectedOn: null,
        sourceCount: 1, evidenceLimit: 20, evidenceOffset: 0, moreEvidence: false, closingQuote: null,
      }
    }
    return {}
  })
  const tick = () => new Promise(resolve => setImmediate(resolve))
  try {
    let closed = false
    const props = { securityId: '600000.SH', narrow: false, onClose: () => { closed = true } }
    runtime.render(workspace.SecurityDetailOverlay, props)
    await tick()
    const nodes = collectElements(runtime.render(workspace.SecurityDetailOverlay, props))
    const card = nodes.find(node => node.props?.candidate)?.props?.candidate as { securityId?: string } | undefined
    assert.equal(card?.securityId, '600000.SH', '浮层展示目标证券详情')
    const closeButton = nodes.find(node => node.props?.['aria-label'] === '关闭证券详情')
    assert.ok(closeButton !== undefined, '浮层标题栏提供关闭入口')
    const modal = nodes.find(node => node.type === 'dialog')!
    let cancelled = false
    let innerClosed = false
    const inner = { querySelector: () => ({ click: () => { innerClosed = true } }) }
    ;(modal.props?.onKeyDown as Function)({
      key: 'Escape',
      currentTarget: { querySelectorAll: () => [inner] }, preventDefault: () => { cancelled = true },
    })
    assert.ok(cancelled && innerClosed && !closed, 'Esc 优先取消内层操作，保留外层详情')
    ;(modal.props?.onClose as Function)({ currentTarget: modal, target: inner })
    assert.equal(closed, false, '内层关闭不应关闭证券详情')
    ;(closeButton.props?.onClick as () => void)()
    assert.equal(closed, true, '关闭入口只通知外层收起浮层')
    assert.ok(
      fetchStub.calls.some(call => call.url.includes('/observation/security') && call.url.includes('securityId=600000.SH')),
      '外部详情应读取 security.detail',
    )
    assert.equal(
      fetchStub.calls.filter(call => call.url.endsWith('/execute')).length,
      0,
      '外部详情不写任何命令（含候选位置、查看标记与观察位置）',
    )
    assert.equal(fetchStub.calls.some(call => call.body?.includes('candidate.view')), false)
  } finally {
    fetchStub.restore()
  }
})

test('工作台把外部证券引用接成独立证券详情：不切页签，也不发写命令', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const fetchStub = stubFetch(() => ({}))
  try {
    const props = { surface: 'main', host: {}, turnSignal: 0 }
    let tree = runtime.render(workspace.Workbench, props, { runEffects: false })
    const monitoring = collectElements(tree).find(element => element.type === workspace.MonitoringWorkspace)
    assert.ok(monitoring !== undefined, '工作台应挂载监控页')
    const open = monitoring.props?.onOpenSecurityDetail as ((securityId: string) => void) | undefined
    assert.equal(typeof open, 'function')

    open?.('600000.SH')
    tree = runtime.render(workspace.Workbench, props, { runEffects: false })
    const elements = collectElements(tree)
    const overlay = elements.find(element => element.type === workspace.SecurityDetailOverlay)
    assert.ok(overlay !== undefined, '应挂载独立证券详情浮层')
    assert.equal(overlay?.props?.securityId, '600000.SH', '浮层显示被引用的证券')
    const active = (type: unknown): unknown => elements.find(element => element.type === type)?.props?.active
    assert.equal(active(workspace.CandidateWorkspace), false, '打开浮层不切到候选页')
    assert.equal(active(workspace.ObservationWorkspace), false, '打开浮层不切到观察页')
    assert.equal(active(workspace.MonitoringWorkspace), false, '打开浮层不切到监控页')
    assert.equal(fetchStub.calls.length, 0, '打开浮层本身不调用接口，更不会写业务位置')
  } finally {
    fetchStub.restore()
  }
})

test('候选名单到 500 只仍可添加，超出上限先提示且不截取前 500 只', async () => {
  const { DeliverToSessionButton } = await buildWorkbenchModule()
  for (const count of [1, 3, 100, 500, 501]) {
    const securities = Array.from({ length: count }, (_, i) => ({ securityId: String(i) }))
    const view = DeliverToSessionButton({ source: 'candidate-list', scope: { kind: 'securities', securities } })
    const button = collectElements(view).find(element => element.type === 'button')
    assert.equal(elementText(button), '添加到会话…')
    assert.equal(!!button?.props?.disabled, count > 500)
    assert.equal(elementText(view).includes('最多添加 500 只'), count > 500)
    assert.equal(securities.length, count)
  }
})

/** 把元素树里的文本递归拼起来，便于断言徽标与说明。 */
function elementText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map((item) => elementText(item)).join('')
  if (typeof node === 'object' && node !== null && 'children' in node) {
    return elementText((node as ElementLike).children)
  }
  return ''
}

test('候选详情股价和涨跌幅同色，平盘或涨跌幅缺失时保持默认色', async () => {
  const workspace = await buildWorkbenchModule()
  for (const [changePct, tone] of [[1.2, 'rise'], [-0.86, 'fall'], [0, undefined], [null, undefined]] as const) {
    const candidate = { ...candidateRow('A', '000039'), close: 10.36, changePct }
    const layout = workspace.CandidateDetailCard({ candidate, position: 1, queueSize: 1 }) as ElementLike
    assert.ok(typeof layout.type === 'function')
    const quote = collectElements(layout.type(layout.props)).find(el => el.props?.className === 'ds-security-quote')
    const elements = collectElements(quote)
    const price = elements.find(el => el.type === 'strong')
    const change = elements.find(el => el.props?.className === 'ds-security-change')
    assert.ok(price && change)
    assert.equal(price.props?.['data-tone'], tone)
    assert.equal(change.props?.['data-tone'], tone)
  }
})

test('候选卡保留所属组但不提供星标，候选选组也不加星', async () => {
  const workspace = await buildWorkbenchModule()
  const candidate = {
    ...candidateRow('A', '000001'), observed: true,
    groups: [{ groupId: 'g', name: '非周期股轮动', starred: true }],
  }
  const layout = workspace.CandidateDetailCard({ candidate, position: 1, queueSize: 1 }) as ElementLike
  assert.ok(typeof layout.type === 'function')
  const card = layout.type(layout.props)
  assert.match(elementText(card), /非周期股轮动/)
  assert.equal(collectElements(card).some(el => el.type === workspace.GroupStarSection), false)
  const picker = workspace.GroupPickerDialog({ mode: 'observe', candidate, currentGroups: candidate.groups })
  assert.doesNotMatch(elementText(picker), /加星/)
  assert.equal(collectElements(picker).some(el => el.props?.['aria-label'] === '组内星标理由'), false)
})

test('证券详情标题栏直接提供调整观察关系，不再有重新归类与临时定位入口', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const candidate = {
    securityId: '000001.SZ', candidateId: '000001.SZ', code: '000001', name: '平安银行', exchange: 'SZ',
    state: 'observed', revision: 2, viewedAt: null, groupIds: ['default'],
    groups: [{
      groupId: 'default', name: '默认观察组', isDefault: true, revision: 1, createdAt: '',
      memberCount: 2, starred: false, reason: null,
    }],
    notes: [], noteTotal: 0, notesOffset: 0, notesLimit: 20, moreNotes: false,
    selections: [], sources: [], history: [], firstSelectedOn: null, lastSelectedOn: null, sourceCount: 0,
    evidenceLimit: 20, evidenceOffset: 0, moreEvidence: false, closingQuote: null,
  }
  const tree = workspace.SecurityDetailCard({
    candidate, busy: false, groupId: 'default', onExpand: () => undefined,
    onReload: () => undefined, onFeedback: () => undefined, onClose: () => undefined,
  })
  const elements = collectElements(tree)
  const heading = elements.find(element => element.props?.className === 'ds-observation-security-heading')
  assert.deepEqual(elements.filter(el => el.props?.role === 'tab').map(el => elementText(el.children).trim()),
    ['行情', '观察', '笔记', '导入记录'])
  const groupTree = workspace.GroupStarSection({ security: { ...candidate, groups: [
    { ...candidate.groups[0], starred: true, reason: '历史理由' },
    { ...candidate.groups[0], groupId: 'other', name: '另一组' },
  ] } })
  const stars = collectElements(groupTree).filter(el => el.type === 'button')
  assert.deepEqual(stars.map(el => el.props?.['aria-pressed']), [true, false])
  assert.ok(stars.every(el => elementText(el).trim() === ''))
  assert.doesNotMatch(elementText(groupTree), /理由|已加星|未加星|取消星标/)
  assert.ok(elements.some(element => element.type === workspace.GroupStarSection), '观察详情保留组内星标')
  assert.ok(heading !== undefined, '详情要有标题栏')
  assert.doesNotMatch(elementText(heading), /当前归类/)
  for (const [state, signalClassification, expected] of [
    ['observed', 'observed', '当前归类 已观察'],
    ['pending', null, '当前归类 待决定'],
    ['dismissed', 'pending', '判定日归类 待决定 →当前归类 暂不关注'],
    ['observed', 'later', '判定日归类 稍后处理 →当前归类 已观察'],
  ]) {
    const boardDetail = workspace.SecurityDetailCard({
      candidate: { ...candidate, state, groups: state === 'observed' ? candidate.groups : [] },
      signalDate: '2026-12-25', signalClassification, groupId: null, busy: false,
    })
    const header = collectElements(boardDetail).find(el => el.props?.className === 'ds-observation-security-heading')!
    const status = collectElements(header).find(el => el.props?.className === 'ds-observation-identity-meta ds-board-current-state')!
    assert.equal(elementText(status), expected)
    assert.match(elementText(header), state === 'observed' ? /观察组 默认观察组/ : /未加入观察组/)
  }
  assert.ok(
    collectElements(heading).some(element => element.type === workspace.ObservationGroupEditor),
    '标题栏直接提供调整观察关系',
  )
  const labels = elements.filter(element => element.type === 'button').map(element => elementText(element.children).trim())
  assert.equal(labels.includes('重新归类'), false, '观察页不再提供重新归类入口')
  assert.equal(elementText(tree).includes('临时查看'), false, '临时查看说明已取消')
  assert.equal(elementText(tree).includes('定位观察对象'), false, '定位观察对象入口已取消')

  const editor = workspace.ObservationGroupEditor({
    candidate, onChanged: () => undefined, onFeedback: () => undefined,
  })
  for (const [container, label] of [[heading, '展开详情'], [editor, '调整观察关系']] as const) {
    const control = collectElements(container).find(el => el.type === 'button' && el.props?.['aria-label'] === label)
    assert.equal(control?.props?.['aria-description'], label)
    assert.equal(elementText(control?.children).trim(), '')
  }
})

test('删除观察组前读取影响面数量，确认后按预览版本提交一次', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const group = { groupId: 'default', name: '默认观察组', isDefault: true, revision: 3, createdAt: '', memberCount: 6 }
  const writes: Array<{ name: string; input: Record<string, unknown> }> = []
  const stub = stubFetch(async (url, init) => {
    if (url.includes('/observation/group/preview?')) {
      return {
        groupId: 'default', name: '默认观察组', revision: 3, memberCount: 6,
        otherGroupCount: 2, exitAllCount: 4, observedToDismissed: 2, nextStep: '',
      }
    }
    if (url.endsWith('/execute')) {
      const { command } = JSON.parse(String(init?.body)) as { command: { name: string; input: Record<string, unknown> } }
      writes.push(command)
      return {
        result: {
          deleted: 'default', affectedSecurityIds: [], dismissedSecurityIds: ['000004.SZ', '000006.SZ'],
          state: { groupId: null, sort: 'joined', currentSecurityId: null },
        },
      }
    }
    if (url.includes('/observation/security?')) {
      return { securityId: '000001.SZ', name: '平安银行', groups: [], notes: [] }
    }
    return {
      groups: [group], stocks: [], total: 0, filteredTotal: 0, offset: 0, limit: 50,
      state: { groupId: null, sort: 'joined', currentSecurityId: null }, navigationRevision: 0,
    }
  })
  const render = () => collectElements(runtime.render(workspace.ObservationWorkspace, { active: true }))
  try {
    render()
    await tick()
    const menu = render().find(element => element.props?.['aria-label'] === '观察组操作 默认观察组')
    assert.ok(menu !== undefined, '组上提供管理入口')
    ;(menu.props?.onClick as (event: unknown) => void)({ preventDefault: () => undefined, currentTarget: { focus: () => undefined } })
    const remove = render().find(element => element.props?.['aria-label'] === '删除 默认观察组')
    assert.ok(remove !== undefined, '组管理里有删除入口')
    ;(remove.props?.onClick as () => void)()
    await tick()
    await tick()
    const dialog = render().find(element => element.props?.['aria-label'] === '删除观察组')
    assert.ok(dialog !== undefined, '确认框已打开')
    const text = elementText(dialog)
    assert.ok(text.includes('6 只'), '显示组内成员总数')
    assert.ok(text.includes('2 只还属于其他观察组'), '显示仍有其他归属的数量')
    assert.ok(text.includes('4 只将退出全部观察组'), '显示将退出全部观察组的数量')
    assert.ok(text.includes('2 只已观察证券会改为暂不关注'), '显示状态转换数量')
    assert.ok(
      stub.calls.some(call => call.url.includes('/observation/group/preview') && call.url.includes('groupId=default')),
      '确认前只读读取影响面',
    )
    assert.equal(writes.length, 0, '打开确认框不写业务')

    const confirm = collectElements(dialog)
      .find(element => element.type === 'button' && elementText(element.children).includes('删除这个组'))
    assert.ok(confirm !== undefined, '确认按钮可用')
    ;(confirm.props?.onClick as () => void)()
    await tick()
    await tick()
    assert.equal(writes.length, 1, '确认只提交一次删除')
    assert.equal(writes[0]?.name, 'observation.group.delete')
    assert.deepEqual(writes[0]?.input, { groupId: 'default', expectedRevision: 3 })
  } finally {
    stub.restore()
  }
})

const BUSINESS_STATS = {
  range: { start: '2026-11-16', end: '2026-11-17' },
  granularity: 'day',
  groupId: null,
  periods: [
    { key: '2026-11-16', label: '11-16', start: '2026-11-16', end: '2026-11-16', partial: false, index: 0 },
    { key: '2026-11-17', label: '11-17', start: '2026-11-17', end: '2026-11-17', partial: false, index: 1 },
  ],
  generatedAt: '2026-11-27T00:00:00.000Z',
  import: {
    totals: {
      batches: 3, securities: 3, selections: 5, firstSelections: 3, repeatSelections: 2,
      multiSelections: 2, sameDayMultiSource: 1, sources: 6, duplicateRows: 1,
    },
    series: [
      {
        periodKey: '2026-11-16', batches: 3, securities: 3, selections: 3,
        firstSelections: 3, repeatSelections: 0, sameDayMultiSource: 1, sources: 4, duplicateRows: 1,
      },
      {
        periodKey: '2026-11-17', batches: 1, securities: 2, selections: 2,
        firstSelections: 0, repeatSelections: 2, sameDayMultiSource: 0, sources: 2, duplicateRows: 0,
      },
    ],
    coverage: { start: '2026-11-16', end: '2026-11-17', complete: true, note: '记录覆盖 2026-11-16 至 2026-11-17。' },
  },
  classification: {
    totals: {
      actions: 2,
      securities: 2,
      byAction: {
        later: 1, dismissed: 1, reclassified: 0, observed: 0, skipped: 0, left_groups: 0, reopened: 0, cleared: 0, other: 0,
      },
      enqueued: 3,
      states: { pending: 1, later: 1, dismissed: 1, cleared: 0, observed: 0, skipped: 0, other: 0 },
      stateTotal: 3,
    },
    series: [
      {
        periodKey: '2026-11-16', actions: 0, securities: 0,
        byAction: {
          later: 0, dismissed: 0, reclassified: 0, observed: 0, skipped: 0, left_groups: 0, reopened: 0, cleared: 0, other: 0,
        },
        enqueued: 3,
        states: { pending: 3, later: 0, dismissed: 0, cleared: 0, observed: 0, skipped: 0, other: 0 },
        stateTotal: 3,
      },
      {
        periodKey: '2026-11-17', actions: 2, securities: 2,
        byAction: {
          later: 1, dismissed: 1, reclassified: 0, observed: 0, skipped: 0, left_groups: 0, reopened: 0, cleared: 0, other: 0,
        },
        enqueued: 0,
        states: { pending: 1, later: 1, dismissed: 1, cleared: 0, observed: 0, skipped: 0, other: 0 },
        stateTotal: 3,
      },
    ],
    coverage: { start: '2026-11-16', end: '2026-11-17', complete: true, note: '记录覆盖 2026-11-16 至 2026-11-17。' },
  },
  observation: {
    totals: {
      joins: 2, leaves: 1, net: 1, endMembers: 2, endSecurities: 2,
      startSecurities: 0, netSecurities: 2, movedSecurities: 0,
      groups: [{ groupId: 'group-a', name: '观察组A', deleted: false, joins: 2, leaves: 1, net: 1, endMembers: 2 }],
    },
    series: [
      {
        periodKey: '2026-11-16', joins: 1, leaves: 0, net: 1, endMembers: 1, endSecurities: 1,
        startSecurities: 0, netSecurities: 1, movedSecurities: 0,
        groups: [{ groupId: 'group-a', name: '观察组A', deleted: false, joins: 1, leaves: 0, net: 1, endMembers: 1 }],
      },
      {
        periodKey: '2026-11-17', joins: 1, leaves: 1, net: 0, endMembers: 2, endSecurities: 2,
        startSecurities: 1, netSecurities: 1, movedSecurities: 0,
        groups: [{ groupId: 'group-a', name: '观察组A', deleted: false, joins: 2, leaves: 1, net: 1, endMembers: 2 }],
      },
    ],
    coverage: { start: '2026-11-16', end: '2026-11-17', complete: true, note: '记录覆盖 2026-11-16 至 2026-11-17。' },
    groupsTruncated: false,
    groupsSeriesOmitted: false,
  },
  nextStep: '',
}

test('业务统计：汇总数字、分类切换、粒度切换与点数字读明细都按同一范围', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const fetchStub = stubFetch((url) => {
    if (url.includes('/stats/business')) return BUSINESS_STATS
    if (url.includes('/stats/import/items')) {
      return {
        metric: 'batches',
        range: { start: '2026-11-16', end: '2026-11-17' },
        items: [],
        total: 0,
        offset: 0,
        limit: 50,
        nextStep: '',
      }
    }
    return {}
  })
  try {
    runtime.render(workspace.BusinessStats, { active: true, factsToken: 0 })
    await new Promise((resolve) => setTimeout(resolve, 30))
    const tree = runtime.render(workspace.BusinessStats, { active: true, factsToken: 0 }, { runEffects: false })
    const text = elementText(tree)
    assert.match(text, /业务统计/, '统计视图有明确标题')
    assert.match(text, /记录覆盖 2026-11-16 至 2026-11-17/, '显示可核对的历史覆盖')

    assert.ok(
      fetchStub.calls.some((call) => call.url.includes('/stats/business') && call.url.includes('granularity=day')),
      '默认按日读取统计',
    )

    // 汇总数字由 MetricCard 渲染；假 React 不展开函数组件，按 props 核对标签与数字。
    const elements = collectElements(tree)
    const metric = (label: string): ElementLike | undefined => (
      elements.find((element) => element.props?.label === label)
    )
    assert.equal(metric('发布批次')?.props?.value, 3, '发布批次汇总数字来自 Core')
    assert.equal(metric('按日去重导入')?.props?.value, 5, '按日去重导入按记录计数')
    assert.equal(metric('首次导入')?.props?.value, 3, '首次导入单独统计')
    assert.equal(metric('跨日再次导入')?.props?.value, 2, '跨日再次导入单独统计')
    assert.equal(metric('区间内多日导入')?.props?.value, 2, '区间内多日导入按证券去重')
    assert.equal(metric('批次内重复行')?.props?.value, 1, '批次内重复行可核对')

    const batches = metric('发布批次')
    assert.equal(typeof batches?.props?.onClick, 'function', '发布批次数字可点开构成')
    ;(batches?.props?.onClick as () => void)()
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.ok(
      fetchStub.calls.some((call) => call.url.includes('/stats/import/items') && call.url.includes('metric=batches')),
      '点发布批次读取构成明细',
    )

    // 点柱状图的系列按「该周期 + 该指标」打开明细，不再一律打开按日去重导入。
    const importBar = elements.find((element) => (
      Array.isArray(element.props?.series)
      && (element.props?.series as Array<{ key: string }>)[0]?.key === 'batches'
      && typeof element.props?.onSelectIndex === 'function'
    ))
    assert.ok(importBar !== undefined, '导入柱状图可点')
    ;(importBar.props?.onSelectIndex as (index: number, seriesIndex?: number) => void)(0, 1)
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.ok(
      fetchStub.calls.some((call) => (
        call.url.includes('/stats/import/items')
        && call.url.includes('metric=selections')
        && call.url.includes('start=2026-11-16')
        && call.url.includes('end=2026-11-16')
      )),
      '点「按日去重导入」柱打开该周期的按日去重导入明细',
    )

    // 归类柱状图的第 2 个系列是暂不关注；点它按该周期和动作筛选。
    const classificationNav = elements.find((element) => (
      element.type === 'button' && elementText(element.children).trim() === '归类'
    ))
    assert.ok(classificationNav !== undefined, '分类切换有「归类」按钮')
    ;(classificationNav.props?.onClick as () => void)()
    const classificationTree = runtime.render(
      workspace.BusinessStats,
      { active: true, factsToken: 0 },
      { runEffects: false },
    )
    const classificationBar = collectElements(classificationTree).find((element) => (
      Array.isArray(element.props?.series)
      && (element.props?.series as Array<{ label: string }>)[0]?.label === '稍后处理'
      && typeof element.props?.onSelectIndex === 'function'
    ))
    assert.ok(classificationBar !== undefined, '归类柱状图可点')
    ;(classificationBar.props?.onSelectIndex as (index: number, seriesIndex?: number) => void)(1, 1)
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.ok(
      fetchStub.calls.some((call) => (
        call.url.includes('/stats/classification/items')
        && call.url.includes('action=dismissed')
        && call.url.includes('start=2026-11-17')
        && call.url.includes('end=2026-11-17')
      )),
      '点「暂不关注」柱打开该周期的动作明细',
    )

    const weekly = elements.find((element) => element.type === 'button' && elementText(element.children).trim() === '周')
    assert.ok(weekly !== undefined, '粒度切换有「周」按钮')
    ;(weekly.props?.onClick as () => void)()
    runtime.render(workspace.BusinessStats, { active: true, factsToken: 0 }, { runEffects: false })
    runtime.runPendingEffects()
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.ok(
      fetchStub.calls.some((call) => call.url.includes('/stats/business') && call.url.includes('granularity=week')),
      '切到周后按周重新读取',
    )

    // 从周期复盘带入日期范围：prefill 生效后按同一范围读取。
    runtime.reset()
    const beforePrefill = fetchStub.calls.length
    const prefilled = { startDate: '2026-09-08', endDate: '2026-09-13', nonce: 7 }
    runtime.render(workspace.BusinessStats, { active: true, prefill: prefilled })
    runtime.render(workspace.BusinessStats, { active: true, prefill: prefilled }, { runEffects: false })
    runtime.runPendingEffects()
    await new Promise((resolve) => setTimeout(resolve, 30))
    const prefillCall = fetchStub.calls
      .slice(beforePrefill)
      .find((call) => call.url.includes('/stats/business') && call.url.includes('start=2026-09-08'))
    assert.ok(prefillCall !== undefined, '复盘预填后按带入的起始日读取业务统计')
    assert.match(prefillCall.url, /end=2026-09-13/)
  } finally {
    fetchStub.restore()
  }
})

test('业务统计：图表与数字打开同口径明细，观察期末可追溯到证券', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const emptyItems = { items: [], total: 0, offset: 0, limit: 50, nextStep: '' }
  const fetchStub = stubFetch((url) => {
    if (url.includes('/stats/business')) return BUSINESS_STATS
    if (url.includes('/stats/classification/items')) {
      return { ...emptyItems, kind: 'actions', range: BUSINESS_STATS.range, action: null, state: null, stateAt: '2026-11-17' }
    }
    if (url.includes('/stats/observation/items')) {
      return { ...emptyItems, kind: 'members', range: BUSINESS_STATS.range, groupId: null, stateAt: '2026-11-17' }
    }
    return {}
  })
  try {
    const prefilled = { startDate: '2026-11-16', endDate: '2026-11-17', nonce: 3 }
    runtime.render(workspace.BusinessStats, { active: true, factsToken: 0, prefill: prefilled })
    runtime.runPendingEffects()
    await new Promise((resolve) => setTimeout(resolve, 30))
    let tree = runtime.render(
      workspace.BusinessStats,
      { active: true, factsToken: 0, prefill: prefilled },
      { runEffects: false },
    )
    let elements = collectElements(tree)

    const classificationNav = elements.find((element) => (
      element.type === 'button' && elementText(element.children).trim() === '归类'
    ))
    assert.ok(classificationNav !== undefined)
    ;(classificationNav.props?.onClick as () => void)()
    elements = collectElements(runtime.render(
      workspace.BusinessStats,
      { active: true, factsToken: 0, prefill: prefilled },
      { runEffects: false },
    ))
    const classificationBar = elements.find((element) => (
      Array.isArray(element.props?.series)
      && (element.props?.series as Array<{ label: string }>)[0]?.label === '稍后处理'
      && typeof element.props?.onSelectIndex === 'function'
    ))
    assert.ok(classificationBar !== undefined, '归类柱状图可点')
    // 第 6 个系列是「其他动作」；必须带动作筛选，不能打开全部动作。
    ;(classificationBar.props?.onSelectIndex as (index: number, seriesIndex?: number) => void)(1, 5)
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.ok(
      fetchStub.calls.some((call) => (
        call.url.includes('/stats/classification/items')
        && call.url.includes('kind=actions')
        && call.url.includes('action=other')
        && call.url.includes('start=2026-11-17')
        && call.url.includes('end=2026-11-17')
      )),
      '点「其他动作」柱按合并动作筛选明细',
    )

    // 待归类折线是 pending + later：打开 backlog，而不是所有期末状态。
    const statusLine = elements.find((element) => element.props?.['ariaLabel'] === '归类期末待归类走势折线图')
    assert.ok(statusLine !== undefined, '归类折线可点')
    ;(statusLine.props?.onSelectIndex as (index: number) => void)(1)
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.ok(
      fetchStub.calls.some((call) => (
        call.url.includes('/stats/classification/items')
        && call.url.includes('kind=backlog')
        && call.url.includes('stateAt=2026-11-17')
        && call.url.includes('start=2026-11-17')
        && call.url.includes('end=2026-11-17')
      )),
      '点待归类折线按待归类+稍后处理打开明细',
    )

    const observationNav = elements.find((element) => (
      element.type === 'button' && elementText(element.children).trim() === '观察组'
    ))
    assert.ok(observationNav !== undefined)
    ;(observationNav.props?.onClick as () => void)()
    elements = collectElements(runtime.render(
      workspace.BusinessStats,
      { active: true, factsToken: 0, prefill: prefilled },
      { runEffects: false },
    ))
    const endSecurities = elements.find((element) => element.props?.label === '期末观察证券（去重）')
    assert.equal(typeof endSecurities?.props?.onClick, 'function', '期末人数可点开证券清单')
    ;(endSecurities?.props?.onClick as () => void)()
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.ok(
      fetchStub.calls.some((call) => (
        call.url.includes('/stats/observation/items')
        && call.url.includes('kind=members')
        && call.url.includes('stateAt=2026-11-17')
        && call.url.includes('start=2026-11-16')
        && call.url.includes('end=2026-11-17')
      )),
      '期末人数卡片按范围结束时点打开成员证券',
    )

    const observationLine = elements.find((element) => element.props?.['ariaLabel'] === '观察组期末证券走势折线图')
    assert.ok(observationLine !== undefined, '观察折线可点')
    ;(observationLine.props?.onSelectIndex as (index: number) => void)(0)
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.ok(
      fetchStub.calls.some((call) => (
        call.url.includes('/stats/observation/items')
        && call.url.includes('kind=members')
        && call.url.includes('stateAt=2026-11-16')
        && call.url.includes('start=2026-11-16')
        && call.url.includes('end=2026-11-16')
      )),
      '点观察折线按该期期末打开成员证券',
    )

    const pie = elements.find((element) => element.props?.['ariaLabel'] === '观察组期末成员占比饼图')
    assert.ok(pie !== undefined, '观察组饼图可点')
    ;(pie.props?.onSelect as (key: string) => void)('group-a')
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.ok(
      fetchStub.calls.some((call) => (
        call.url.includes('/stats/observation/items')
        && call.url.includes('kind=members')
        && call.url.includes('groupId=group-a')
      )),
      '点饼图扇区按该组期末打开成员证券',
    )
  } finally {
    fetchStub.restore()
  }
})

test('业务统计：长范围按所选期末补查观察组饼图，保留默认色或应用组颜色', async () => {
  const runtime = createHookRuntime()
  const { BusinessStats, GroupColors } = await buildWorkbenchModule(runtime.react)
  const fetchStub = stubFetch((url) => {
    if (url.includes('start=2026-11-17') && url.includes('end=2026-11-17')) return BUSINESS_STATS
    return {
      ...BUSINESS_STATS,
      observation: { ...BUSINESS_STATS.observation, groupsSeriesOmitted: true },
    }
  })
  try {
    const props = { active: true, prefill: { startDate: '2026-09-01', endDate: '2026-11-17', nonce: 6 } }
    runtime.render(BusinessStats, props)
    runtime.runPendingEffects()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const elements = collectElements(runtime.render(BusinessStats, props, { runEffects: false }))
    const observation = elements.find((element) => (
      element.type === 'button' && elementText(element.children).trim() === '观察组'
    ))
    ;(observation?.props?.onClick as () => void)()
    runtime.render(BusinessStats, props, { runEffects: false })
    runtime.runPendingEffects()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.ok(fetchStub.calls.some((call) => call.url.includes('start=2026-11-17&end=2026-11-17')))
    const pie = collectElements(runtime.render(BusinessStats, props, { runEffects: false }))
      .find((element) => element.props?.ariaLabel === '观察组期末成员占比饼图')
    assert.deepEqual(pie?.props?.slices, [{ key: 'group-a', label: '观察组A', value: 2 }])
    GroupColors._current = { 'group-a': '#9853ce' }
    const colored = collectElements(runtime.render(BusinessStats, props, { runEffects: false }))
      .find((element) => element.props?.ariaLabel === '观察组期末成员占比饼图')
    assert.deepEqual(colored?.props?.slices, [{ key: 'group-a', label: '观察组A', value: 2, color: '#9853ce' }])
  } finally {
    fetchStub.restore()
  }
})

test('业务统计：关闭明细或切换日期后，迟到响应不会把列表重新打开', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const originalFetch = globalThis.fetch
  let resolveDetail: (() => void) | null = null
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/stats/business')) return jsonResponse(BUSINESS_STATS)
    if (url.includes('/stats/import/items')) {
      return await new Promise<Response>((resolve) => {
        resolveDetail = () => resolve(jsonResponse({
          metric: 'batches',
          range: { start: '2026-11-16', end: '2026-11-17' },
          items: [],
          total: 0,
          offset: 0,
          limit: 50,
          nextStep: '',
        }))
      })
    }
    return jsonResponse({})
  }) as typeof fetch
  try {
    const prefilled = { startDate: '2026-11-16', endDate: '2026-11-17', nonce: 4 }
    runtime.render(workspace.BusinessStats, { active: true, factsToken: 0, prefill: prefilled })
    runtime.runPendingEffects()
    await new Promise((resolve) => setTimeout(resolve, 30))
    let tree = runtime.render(
      workspace.BusinessStats,
      { active: true, factsToken: 0, prefill: prefilled },
      { runEffects: false },
    )
    let elements = collectElements(tree)
    const batches = elements.find((element) => element.props?.label === '发布批次')
    assert.equal(typeof batches?.props?.onClick, 'function')
    ;(batches?.props?.onClick as () => void)()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.ok(resolveDetail !== null, '明细请求处于在途状态')

    tree = runtime.render(
      workspace.BusinessStats,
      { active: true, factsToken: 0, prefill: prefilled },
      { runEffects: false },
    )
    elements = collectElements(tree)
    const close = elements.find((element) => (
      element.type === 'button' && elementText(element.children).trim() === '关闭明细'
    ))
    assert.ok(close !== undefined, '明细打开后可以关闭')
    ;(close?.props?.onClick as () => void)()
    ;(resolveDetail as unknown as () => void)()
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(
      collectElements(runtime.render(
        workspace.BusinessStats,
        { active: true, factsToken: 0, prefill: prefilled },
        { runEffects: false },
      )).some((element) => element.props?.['aria-label'] === '统计明细'),
      false,
      '关闭后迟到的明细响应不能重新打开列表',
    )

    // 切换日期同样作废在途请求：旧范围的迟到响应不能覆盖新条件下的显示。
    tree = runtime.render(
      workspace.BusinessStats,
      { active: true, factsToken: 0, prefill: prefilled },
      { runEffects: false },
    )
    const reopened = collectElements(tree).find((element) => element.props?.label === '发布批次')
    ;(reopened?.props?.onClick as () => void)()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.ok(resolveDetail !== null)
    const staleResolve = resolveDetail as unknown as () => void
    tree = runtime.render(
      workspace.BusinessStats,
      { active: true, factsToken: 0, prefill: prefilled },
      { runEffects: false },
    )
    assert.ok(!collectElements(tree).some(element => element.props?.type === 'date'))
    const range = { start: '2026-11-15', end: '2026-11-17' }
    const duringChange = collectElements(runtime.render(
      workspace.BusinessStats,
      { active: true, factsToken: 0, range },
      { runEffects: false },
    ))
    assert.ok(!duringChange.some((element) => element.props?.label === '发布批次'),
      '新日期未加载时旧汇总已不可点击')
    runtime.runPendingEffects()
    staleResolve()
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(
      collectElements(runtime.render(
        workspace.BusinessStats,
        { active: true, factsToken: 0, range },
        { runEffects: false },
      )).some((element) => element.props?.['aria-label'] === '统计明细'),
      false,
      '切换日期后迟到的明细响应不能重新打开列表',
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('业务统计：未知的期末成员与缺口事件不打开看似完整的明细', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const unknown = JSON.parse(JSON.stringify(BUSINESS_STATS)) as unknown as {
    observation: {
      series: Array<Record<string, unknown>>
      totals: Record<string, unknown>
    }
  }
  const first = unknown.observation.series[0]!
  first.joins = null
  first.leaves = null
  first.net = null
  first.endSecurities = null
  first.startSecurities = null
  first.netSecurities = null
  first.movedSecurities = null
  unknown.observation.totals.endSecurities = null
  unknown.observation.totals.joins = null
  const fetchStub = stubFetch((url) => {
    if (url.includes('/stats/business')) return unknown
    return { items: [], total: 0, offset: 0, limit: 50, nextStep: '' }
  })
  try {
    const prefilled = { startDate: '2026-11-16', endDate: '2026-11-17', nonce: 5 }
    runtime.render(workspace.BusinessStats, { active: true, factsToken: 0, prefill: prefilled })
    runtime.runPendingEffects()
    await new Promise((resolve) => setTimeout(resolve, 30))
    let tree = runtime.render(
      workspace.BusinessStats,
      { active: true, factsToken: 0, prefill: prefilled },
      { runEffects: false },
    )
    let elements = collectElements(tree)
    const observationNav = elements.find((element) => (
      element.type === 'button' && elementText(element.children).trim() === '观察组'
    ))
    assert.ok(observationNav !== undefined)
    ;(observationNav.props?.onClick as () => void)()
    elements = collectElements(runtime.render(
      workspace.BusinessStats,
      { active: true, factsToken: 0, prefill: prefilled },
      { runEffects: false },
    ))
    const endSecurities = elements.find((element) => element.props?.label === '期末观察证券（去重）')
    assert.equal(endSecurities?.props?.onClick, undefined, '期末人数未知时不给明细入口')
    const line = elements.find((element) => element.props?.['ariaLabel'] === '观察组期末证券走势折线图')
    const bar = elements.find((element) => (
      Array.isArray(element.props?.series)
      && (element.props?.series as Array<{ key: string }>)[0]?.key === 'joins'
    ))
    assert.ok(line !== undefined && bar !== undefined)
    ;(line.props?.onSelectIndex as (index: number) => void)(0)
    ;(bar.props?.onSelectIndex as (index: number, seriesIndex?: number) => void)(0, 0)
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(
      fetchStub.calls.some((call) => call.url.includes('/stats/observation/items')),
      false,
      '未知周期不应打开成员或加入/移出明细',
    )
  } finally {
    fetchStub.restore()
  }
})

test('研究成果只提供成果文件和研究方法', async () => {
  const workspace = await buildWorkbenchModule()
  const tree = workspace.ResearchWorkspace({ active: true, factsToken: 0 })
  const sources = collectElements(tree).find(element => element.props?.['aria-label'] === '成果来源')
  assert.ok(sources)
  const labels = collectElements(sources.children)
    .filter(element => element.type === 'button')
    .map(element => elementText(element.children).trim())
  assert.deepEqual(labels, ['成果文件', '研究方法'])
})

test('切换会话后不能把草稿保存到另一工作区，返回原会话可继续编辑', async () => {
  const runtime = createHookRuntime()
  const list = async (id: string, location: unknown) => {
    assert.equal(id, 'original')
    assert.deepEqual(location, { path: 'D:/研究 记录/dailyscreen/outcomes' })
    return { ok: true, value: { entries: [{ type: 'file', name: 'a.md' }], truncated: false } }
  }
  let opened = ''
  const services: Record<string, unknown> = {
    sessions: { binding: (id: string) => id === 'original' ? { session: { getSnapshot: () => ({ cwd: 'D:\\研究 记录\\' }) } } : undefined },
    remote: { workspaceFiles: { list } },
    sidebarRight: { openResource: (address: string) => { opened = address } },
  }
  const attachment = { sessionId: 'original', host: { get: (name: string) => services[name] } }
  runtime.react.useContext = (ctx: { _current: unknown }) => ctx._current === null ? attachment : ctx._current
  const workspace = await buildWorkbenchModule(runtime.react)
  const api = stubFetch(() => ({ path: 'dailyscreen/outcomes/a.md', text: '原文', version: '1', stamp: null, title: 'a' }))
  const render = () => collectElements(runtime.render(workspace.ResearchWorkspace, { active: true, factsToken: 0 }))
  const tick = () => new Promise(resolve => setImmediate(resolve))
  try {
    render()
    await tick()
    assert.ok(clickButton(render(), '打开文件'))
    assert.equal(opened, `dsh-resource://file/session/original/D:/${encodeURIComponent('研究 记录')}/dailyscreen/outcomes/a.md`)
    assert.ok(clickButton(render(), '编辑文件'))
    await tick()
    const editor = render().find(el => el.type === 'textarea')
    assert.ok(editor)
    const change = editor.props?.onChange as (event: { target: { value: string } }) => void
    change({ target: { value: '草稿' } })
    attachment.sessionId = 'another'
    assert.equal(clickButton(render(), '保存文件'), false)
    attachment.sessionId = 'original'
    assert.equal(render().find(el => el.type === 'textarea')?.props?.value, '草稿')
    assert.ok(clickButton(render(), '保存文件'))
    await tick()
    assert.deepEqual(JSON.parse(api.calls.at(-1)!.body!), {
      action: 'save', sessionId: 'original', path: 'dailyscreen/outcomes/a.md', text: '草稿', version: '1',
    })
  } finally {
    api.restore()
  }
})

test('首选入口为指标库，在方案目录返回前切到看板仍恢复上次选中的方案', async t => {
  t.after(stubBrowserGlobals())
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const choices = new Map([
    ['dailyscreen.workbench.hub-entry', 'metrics'],
    ['dailyscreen.workbench.monitor-board', 'second'],
  ])
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (key: string) => choices.get(key) ?? null },
  })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const stub = stubFetch(() => ({ plans: [{ id: 'first' }, { id: 'second' }], dates: [] }))
  t.after(stub.restore)
  const draw = () => collectElements(runtime.render(withNavigation(workspace.MonitoringWorkspace), { ...monitorProps, active: true }))
  const button = (name: string) => draw().find(el => el.type === 'button' && elementText(el.children).trim() === name)!
  assert.equal(button('指标库').props?.['aria-current'], 'page')
  ;(draw().find(n => n.props?.['aria-label'] === '展开选股监控')!.props!.onClick as () => void)()
  ;(button('选股监控').props!.onClick as () => void)()
  ;(button('方案看板').props!.onClick as () => void)()
  await new Promise(resolve => setImmediate(resolve))
  const hub = draw().find(el => el.props?.onCalendar)?.props?.hub as { plan: { id: string } }
  assert.equal(hub.plan.id, 'second')
})

test('顶部日期按页独立记忆，交易日跳过周末，从看板进入统计不覆盖独立区间', async t => {
  t.after(stubBrowserGlobals())
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const nodes = () => collectElements(runtime.render(withNavigation(workspace.MonitoringWorkspace), { ...monitorProps, active: true }))
  const board = () => nodes().find(n => n.props?.onCalendar)?.props
  const label = () => nodes().find(n => n.props?.className === 'ds-monitor-date')?.props?.['aria-description']
  function click(text: string) {
    const button = nodes().find(n => n.type === 'button' &&
      (n.props?.['aria-label'] === text || elementText(n.children).trim() === text))
    assert.ok(button && !button.props?.disabled, text)
    ;(button.props?.onClick as () => void)()
  }
  function select(from: string, to: string) {
    click('自定义')
    const calendar = nodes().find(n => n.props?.startInRange)
    assert.ok(calendar)
    ;(calendar.props?.onApply as (a: string, b: string) => void)(from, to)
  }
  const days = ['2026-12-18', '2026-12-21', '2026-12-22']
  ;(board()?.onCalendar as (value: unknown) => void)({ latest: days[2], dates: days, publishedDates: [days[2]] })
  click('方案看板')
  assert.equal(label(), days[2])
  click('前一交易日')
  click('前一交易日')
  assert.equal(label(), days[0])
  click('展开统计复盘')
  click('方案表现')
  assert.equal(board()?.period, 60)
  click('120日')
  assert.equal(label(), '2026-12-18 至 2026-12-22', '侧栏首次复盘取最近交易日，不继承看板翻到的历史单日')
  click('方案看板')
  assert.equal(label(), days[0])
  assert.ok(!nodes().some(n => n.type === 'button' && elementText(n) === '自定义'))
  ;(board()?.setView as (n: number) => void)(2)
  assert.equal(board()?.period, 120)
  assert.equal(label(), days[0])
  select('2026-12-18', '2026-12-21')
  assert.equal(board()?.view, 2)
  assert.equal(board()?.start, days[0])
  click('业务统计')
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())
  const ago = (days: number) => new Date(Date.parse(today) - days * 86400000).toISOString().slice(0, 10)
  const business = () => nodes().find(n => n.props?.onPeriod)?.props?.range
  assert.deepEqual(business(), { start: ago(29), end: today })
  click('上一周期')
  assert.deepEqual(business(), { start: ago(59), end: ago(30) })
  click('30日')
  assert.deepEqual(business(), { start: ago(29), end: today })
  click('今天')
  assert.deepEqual(business(), { start: today, end: today })
  select('2026-10-01', '2026-10-31')
  click('研究成果')
  assert.equal(label(), '全部日期')
  select('2026-11-07', '2026-11-08')
  click('业务统计')
  assert.equal(label(), '2026-10-01 至 2026-10-31')
  click('下一周期')
  assert.equal(label(), '2026-11-01 至 2026-12-01')
  click('方案表现')
  assert.equal(label(), '2026-12-18 至 2026-12-22')
  assert.equal(board()?.period, 120)
  select(days[1]!, days[2]!)
  assert.equal(label(), '2026-12-21 至 2026-12-22')
  click('跟踪复盘')
  assert.equal(label(), ago(89) + ' 至 ' + today)
  click('全部')
  click('方案表现')
  assert.equal(label(), '2026-12-21 至 2026-12-22')
  click('跟踪复盘')
  assert.equal(label(), '全部日期')
  click('研究成果')
  assert.equal(label(), '2026-11-07 至 2026-11-08')
  click('全部')
  assert.equal(label(), '全部日期')
})

test('共享策略的开关直接提交单项变更，保留其他值与并发校验', async () => {
  const { PolicyEditor } = await buildWorkbenchModule(reactStub, [
    "export { PolicyEditor } from './src/client/monitor-settings.tsx'",
  ])
  const policies = {
    tracking: {imports:true, observed:true, dismissed:true, auto:true, backfill:true, newDay:true,
      corrections:true, poolChange:true, importDays:120, depth:20},
    collab: {confirmAll:false, days:90},
    quotes: {fill:true, observedOnly:false, hour:18, attempts:2},
    care: {backup:true, cache:false, years:0, copies:3},
  }
  const changes: unknown[] = []
  const render = (name:string) => collectElements(PolicyEditor({ name, state:{policies}, busy:false,
    commit:(change:unknown)=>changes.push(change) }))
  for (const [name,values] of Object.entries(policies)) {
    const toggles = render(name).filter(n=>n.props?.type==='checkbox')
    const fields = Object.entries(values).filter(([,v])=>typeof v==='boolean')
    assert.equal(toggles.length,fields.length)
    for (const control of toggles) {
      const before = changes.length
      const checked = !control.props!.checked
      ;(control.props!.onChange as (e:unknown)=>void)({target:{checked}})
      assert.equal(changes.length,before+1)
      const change = changes[before] as {key:string; expected:unknown; value:Record<string,unknown>}
      assert.equal(change.key,name)
      assert.deepEqual(change.expected,values)
      const diff = Object.entries(values).filter(([k,v])=>change.value[k]!==v)
      assert.equal(diff.length,1)
      assert.equal(change.value[diff[0]![0]],checked)
    }
  }
  const tracking = render('tracking')
  const period = tracking.find(n=>n.props?.['aria-label']==='导入股票跟踪期限')!
  assert.equal(period.props?.value,120)
  assert.deepEqual(collectElements(period).filter(n=>n.type==='option').map(n=>n.props?.value),[60,120,250,-1])
  ;(period.props!.onChange as (e:unknown)=>void)({target:{value:'-1'}})
  assert.deepEqual(changes.at(-1),{key:'tracking',expected:policies.tracking,value:{...policies.tracking,importDays:-1}})
  policies.tracking.imports = false
  assert.equal(render('tracking').find(n=>n.props?.['aria-label']==='持续跟踪观察组')!.props?.disabled,true)
})

test('窄栏保留日历与监控设置图标，快捷区间以选中的截止日计算，切页保留高亮和日期', async t => {
  t.after(stubBrowserGlobals())
  const runtime = createHookRuntime()
  const { MonitoringWorkspace } = await buildWorkbenchModule(runtime.react)
  const nodes = (narrow = true) => collectElements(runtime.render(withNavigation(MonitoringWorkspace), { ...monitorProps, active: true, narrow }))
  const trigger = () => nodes().find(n => n.props?.className === 'ds-monitor-date')!
  const board = () => nodes().find(n => n.props?.onCalendar)!.props!
  const click = (node: ElementLike) => (node.props!.onClick as () => void)()
  const page = (name: string) => click(nodes().find(n => n.type === 'button' && elementText(n) === name)!)
  function shortcuts(anchor: string) {
    click(trigger())
    const calendar = nodes().find(n => n.props?.quickActions)!
    return collectElements((calendar.props!.quickActions as (day: string) => unknown)(anchor))
  }
  const dates = [15, 16, 17, 18, 21, 22].map(d => '2026-12-' + d)
  ;(board().onCalendar as (v: unknown) => void)({ dates, latest: dates[5], publishedDates: [] })
  assert.equal(elementText(trigger()), '')
  assert.equal(trigger().props?.['aria-description'], dates[5])
  assert.equal(trigger().props?.['data-highlight'], undefined)
  assert.deepEqual(nodes().filter(n => n.type === 'button' && n.props?.['aria-current']==='page').map(n=>elementText(n)), ['今日关注'])
  page('方案看板')
  assert.ok(nodes().some(n => n.props?.['aria-label'] === '投研中枢设置'))
  assert.ok(!shortcuts(dates[5]!).some(n => n.type === 'select'))
  click(trigger())
  click(nodes().find(n => n.props?.['aria-label'] === '展开统计复盘')!)
  page('方案表现')
  const menu = shortcuts('2026-12-21').find(n => n.type === 'select')!
  ;(menu.props!.onChange as (e: unknown) => void)({ target: { value: '20' } })
  assert.equal(board().view, 2)
  assert.equal(trigger().props?.['aria-description'], '2026-12-15 至 2026-12-21')
  assert.equal(trigger().props?.['data-highlight'], true)
  page('业务统计')
  assert.equal(trigger().props?.['data-highlight'], undefined)
  const recent = trigger().props?.['aria-description']
  assert.match(String(recent), / 至 /)
  click(shortcuts('').find(n => elementText(n) === '今天')!)
  assert.equal(trigger().props?.['data-highlight'], true)
  const one = shortcuts('').find(n => n.type === 'select')!
  ;(one.props!.onChange as (e: unknown) => void)({ target: { value: '30' } })
  assert.equal(trigger().props?.['aria-description'], recent)
  page('研究成果')
  assert.equal(trigger().props?.['aria-description'], '全部日期')
  page('方案表现')
  assert.equal(trigger().props?.['aria-description'], '2026-12-15 至 2026-12-21')
  assert.equal(elementText(nodes(false).find(n => n.props?.className === 'ds-monitor-date')), trigger().props?.['aria-description'])
  click(shortcuts('2026-12-21').find(n => elementText(n) === '最新')!)
  assert.equal(trigger().props?.['data-highlight'], undefined)
  assert.equal(board().day, '')
})

test('投研中枢的工作区、页面与展开按钮分层，展开不触发导航', async t => {
  t.after(stubBrowserGlobals())
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const fetchStub = stubFetch(() => ({}))
  try {
    const tree = runtime.render(withNavigation(workspace.MonitoringWorkspace), { ...monitorProps, active: true, factsToken: 0, onOpenCandidate: () => undefined })
    const nav = collectElements(tree).find((element) => element.props?.['aria-label'] === '投研中枢页面')
    assert.ok(nav !== undefined, '监控页有主导航')
    const labels = collectElements(nav.children)
      .filter(element => element.props?.['data-workspace'])
      .map(element => element.props?.['data-workspace'])
    assert.deepEqual(labels, ['daily', 'creation', 'business', 'research'])
    const arrow = collectElements(nav.children).find(el => el.props?.['aria-label'] === '展开策略工坊')!
    assert.equal(arrow.props?.['aria-expanded'], false)
    ;(arrow.props!.onClick as () => void)()
    const next = collectElements(runtime.render(withNavigation(workspace.MonitoringWorkspace), { ...monitorProps, active: true }))
    assert.ok(next.some(n => n.props?.['data-section'] === 'metrics'))
    assert.ok(next.some(n => n.props?.['data-section'] === 'today'), '展开工坊不收起选股监控')
    assert.equal(elementText(next.find(n => n.type === 'h2')), '今日关注')
  } finally {
    fetchStub.restore()
  }
})

test('固定名单编辑和切回固定范围均按证券去重，保留第一次输入的顺序', async () => {
  const runtime = createHookRuntime()
  const { ScopeFields } = await buildWorkbenchModule(runtime.react, [
    "export { ScopeFields } from './src/client/hub-fields.tsx'",
  ]) as unknown as { ScopeFields: BuiltModule['MonitoringWorkspace'] }
  let scope: import('../src/client/hub-model.ts').Scope = { kind: 'fixed' }
  function change(type: string, value: string) {
    const nodes = collectElements(runtime.render(ScopeFields, {
      scope, catalog: { groups: {} }, day: '2026-11-11', change: (v: typeof scope) => { scope = v },
    }))
    const field = nodes.find(n => n.type === type)!
    ;(field.props!.onChange as (e: unknown) => void)({ target: { value } })
  }
  change('textarea', '600519.sh，000001.SZ、600519.SH  000001.sz')
  assert.deepEqual(scope.securityIds, ['600519.SH', '000001.SZ'])
  change('select', 'pool')
  change('select', 'fixed')
  assert.deepEqual(scope.securityIds, ['600519.SH', '000001.SZ'])
})

test('时间状态跟随新增收盘日，临时查看不覆盖固定日期，解除固定恢复原周期', async t => {
  t.after(stubBrowserGlobals())
  const runtime = createHookRuntime()
  const { MonitoringWorkspace } = await buildWorkbenchModule(runtime.react)
  const nodes = () => collectElements(runtime.render(withNavigation(MonitoringWorkspace), { ...monitorProps, active: true }))
  const board = () => nodes().find(n => n.props?.onCalendar)!.props!
  const bar = () => nodes().find(n => n.props?.className === 'ds-monitor-date')!.props!
  function click(name: string) {
    const b = nodes().find(n => n.type === 'button' &&
      (n.props?.['aria-label'] === name || elementText(n.children).trim() === name))
    assert.ok(b && !b.props?.disabled, name)
    ;(b.props?.onClick as () => void)()
  }
  function calendar(...dates: string[]) {
    ;(board().onCalendar as (v: unknown) => void)({ latest: dates.at(-1), dates, publishedDates: dates.slice(0, 1) })
  }
  const fri = '2026-12-18', mon = '2026-12-21', tue = '2026-12-22', wed = '2026-12-23'
  calendar(fri)
  click('方案看板')
  assert.equal(bar()['data-time-state'], '跟随最新')
  calendar(fri, mon)
  assert.equal(bar()['data-end'], mon)
  ;(board().onPublished as (day: string) => void)(fri)
  assert.equal(bar()['data-end'], fri)
  click('时间状态 · 临时查看')
  click('固定当前日期')
  calendar(fri, mon, tue)
  assert.equal(bar()['data-end'], fri)
  click('后一交易日')
  assert.equal(bar()['data-end'], mon)
  click('时间状态 · 临时查看')
  click('回到已固定日期')
  assert.equal(bar()['data-end'], fri)
  click('时间状态 · 已固定')
  click('恢复跟随')
  assert.equal(bar()['data-end'], tue)
  click('展开统计复盘')
  click('方案表现')
  click('120日')
  click('时间状态 · 跟随最新')
  click('固定当前日期')
  calendar(fri, mon, tue, wed)
  assert.equal(bar()['data-end'], tue)
  assert.equal(board().period, 0)
  click('时间状态 · 已固定')
  click('恢复跟随')
  assert.equal(board().period, 120)
  assert.equal(bar()['data-end'], wed)
})

test('原发布切换区间统计可逐级回到原发布和今日关注', async t => {
  t.after(stubBrowserGlobals())
  const runtime = createHookRuntime()
  const { MonitoringWorkspace } = await buildWorkbenchModule(runtime.react)
  const dates = ['2026-11-02', '2026-11-09', '2026-11-10', '2026-11-11']
  const stub = stubFetch(() => ({ latest: dates[3], dates, plans: [{ id: 'selected' }] }))
  t.after(stub.restore)
  const draw = () => collectElements(runtime.render(MonitoringWorkspace, { ...monitorProps, active: true }))
  const hub = () => draw().find(n => n.props?.onCalendar)!.props!.hub as import('../src/client/hub-model.ts').Hub
  draw()
  await new Promise(resolve => setImmediate(resolve))
  for (const custom of [false, true]) {
    hub().go({ section: 'board', evaluationId: 'daily-a', securityId: '600519.SH', planId: 'selected' }, dates[2])
    assert.equal(draw().find(n => n.props?.className === 'ds-monitor-date')?.props?.disabled, true)
    ;(draw().find(n => n.props?.onCalendar)!.props!.setView as (n: number) => void)(2)
    if (custom) {
      const button = draw().find(n => n.type === 'button' && elementText(n) === '自定义')!
      ;(button.props!.onClick as () => void)()
      const calendar = draw().find(n => n.props?.startInRange)!
      ;(calendar.props!.onApply as (a: string, b: string) => void)(dates[0]!, dates[1]!)
    }
    assert.equal(hub().route.section, 'performance')
    assert.equal(hub().origin?.section, 'board')
    hub().back()
    assert.equal(hub().route.evaluationId, 'daily-a')
    assert.equal(hub().route.securityId, '600519.SH')
    assert.equal(hub().date, dates[2])
    hub().back()
    assert.equal(hub().route.section, 'today')
  }
})

test('公共时间栏按业务模式恢复，跟踪发起区间、观察截止与临时来源分别生效', async t => {
  t.after(stubBrowserGlobals())
  const runtime = createHookRuntime()
  const { MonitoringWorkspace } = await buildWorkbenchModule(runtime.react)
  const dates = ['2026-12-18', '2026-12-21', '2026-12-22', '2026-12-23']
  const stub = stubFetch(() => ({ latest: dates[3], dates, plans: [{ id: 'selected' }] }))
  t.after(stub.restore)
  const draw = () => collectElements(runtime.render(MonitoringWorkspace, { ...monitorProps, active: true }))
  const hub = () => draw().find(n => n.props?.onCalendar)!.props!.hub as import('../src/client/hub-model.ts').Hub
  const bar = () => draw().find(n => n.props?.className === 'ds-monitor-date')?.props
  const prev = () => (draw().find(n => n.props?.['aria-label'] === '前一交易日')!.props!.onClick as () => void)()
  draw()
  await new Promise(resolve => setImmediate(resolve))
  hub().replace({ section: 'plans' })
  assert.equal(bar(), undefined)
  hub().replace({ section: 'plans', detail: 'selected' })
  prev()
  hub().replace({ ...hub().route, history: true })
  assert.equal(bar()?.['data-owner'], 'history')
  assert.equal(hub().date, dates[3])
  prev()
  prev()
  assert.equal(hub().trialDate, dates[2])
  hub().replace({ ...hub().route, history: false })
  assert.equal(hub().date, dates[2])
  hub().replace({ section: 'review' })
  const initial = hub().started
  hub().replace({ section: 'business' })
  const period = { start: dates[0]!, end: dates[1]! }
  hub().go({ section: 'performance' }, undefined, period)
  hub().go({ section: 'review', reviewUntil: dates[2], filter: { pid: 'selected' } }, undefined, period)
  assert.deepEqual(hub().started, period)
  assert.equal(hub().date, dates[2])
  hub().go({ ...hub().route, batchId: 'some-batch' })
  assert.equal(hub().date, dates[2])
  assert.deepEqual(hub().started, period)
  hub().back()
  hub().back()
  assert.equal(hub().date, dates[1])
  assert.equal(bar()?.['data-start'], dates[0])
  hub().back()
  assert.equal(bar()?.['data-owner'], 'business')
  hub().replace({ section: 'review' })
  assert.deepEqual(hub().started, initial)
  assert.equal(hub().date, dates[3])
})

test('投研侧栏各层标题单击开合，互不收起，折叠再打开保留子项状态', async t => {
  t.after(stubBrowserGlobals())
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const draw = () => collectElements(runtime.render(withNavigation(workspace.MonitoringWorkspace),
    { ...monitorProps, active: true }, { runEffects: false }))
  function button(label: string) {
    const row = draw().find(n => n.type === 'button' && (n.props?.['aria-label'] === label || elementText(n) === label))
    assert.ok(row, label)
    return row.props!
  }
  const click = (name: string) => (button(name).onClick as () => void)()
  const open = (name: string) => button(name)['aria-expanded']
  // 此渲染器不执行布局效果，先用箭头打开两个未选中的分组。
  click('展开策略工坊')
  click('展开统计复盘')
  assert.equal(button('选股监控')['aria-current'], 'true')
  for (const name of ['策略工坊', '选股监控', '策略工坊', '统计复盘', '方案看板', '方案表现', '方案看板']) {
    click(name)
    assert.equal(button(name)['aria-current'], name.startsWith('方案') ? 'page' : 'true', name)
    assert.equal(open(name), true, name)
    click(name)
    assert.equal(open(name), false, name)
    click(name)
    assert.equal(open(name), true, name)
  }
  click('规则库')
  click('规则库')
  assert.equal(button('规则库')['aria-current'], 'page')
  click('收起选股监控')
  assert.equal(button('规则库')['aria-current'], 'page')
  click('展开选股监控')
  click('统计复盘')
  click('策略工坊')
  assert.equal(button('规则库')['aria-current'], 'page')
  for (const name of ['研究方案库', '规则库', '指标库', '研究成果', '持续跟踪']) assert.equal(open(name), undefined)
  for (const name of ['选股监控', '策略工坊', '统计复盘', '方案看板', '方案表现']) assert.equal(open(name), true)
})

test('问财工作区：桌面主区卸载再进入保留已登录的原页，停用才释放', async () => {
  const runtime = createHookRuntime()
  const cleanups: (() => void)[] = []
  const views: Array<EventTarget & { signedIn: boolean }> = []
  let leases = 0
  let releases = 0
  const browser = {
    acquire: async () => ({ lease: String(++leases), partition: 'same' }),
    release: async () => { releases++ },
  }
  const panel = { append() {} }
  const doc = {
    createElement: (tag: string) => {
      const element = Object.assign(new EventTarget(), {
        signedIn: false, style: {}, setAttribute() {}, remove() {},
        append(child: EventTarget) { queueMicrotask(() => child.dispatchEvent(new Event('dom-ready'))) },
        async loadURL() { this.signedIn = false },
        getURL: () => 'https://www.iwencai.com/',
        getTitle: () => '问财',
        executeJavaScript: async () => null,
      })
      if (tag === 'webview') views.push(element)
      return element
    },
  }
  const host = globalThis as { window?: unknown; document?: unknown }
  host.window = { dshDesktop: { protocolVersion: 1, browser } }
  host.document = doc
  const fetchStub = stubFetch(() => ({}))
  try {
    const workspace = await buildWorkbenchModule({
      ...runtime.react,
      useEffect: (effect: () => void | (() => void)) => {
        (runtime.react.useEffect as (fn: () => void) => void)(() => {
          const cleanup = effect()
          if (cleanup) cleanups.push(cleanup)
        })
      },
    }, ["export * from './src/client/wencai-workspace.tsx'"])
    const enter = async () => {
      const tree = runtime.render(workspace.WencaiWorkspace, { active: true, surface: 'main' }, { runEffects: false })
      const carrier = collectElements(tree).find(el => el.props?.['data-wencai-guest'] === '')
      const ref = carrier?.props?.ref as { current: unknown }
      ref.current = Object.assign(doc.createElement('div'), { closest: () => panel, ownerDocument: doc })
      runtime.runEffects()
      await new Promise(resolve => setImmediate(resolve))
    }
    const leave = () => {
      for (const cleanup of cleanups.splice(0)) cleanup()
      runtime.reset()
    }
    await enter()
    views[0]!.signedIn = true
    leave()
    await enter()
    assert.equal(views.at(-1)?.signedIn, true)
    assert.equal(leases, 1)
    assert.equal(releases, 0)
    leave()
    ;(workspace as unknown as { disposeMainWencai: () => void }).disposeMainWencai()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(releases, 1)
  } finally {
    fetchStub.restore()
    delete host.window
    delete host.document
  }
})

test('问财工作区：Desktop 用紧凑工具栏并保留初始说明', async () => {
  const host = globalThis as { window?: unknown }
  host.window = {
    dshDesktop: {
      protocolVersion: 1,
      browser: { acquire: () => undefined, release: () => undefined },
    },
  }
  try {
    const workspace = await buildWorkbenchModule(reactStub, [
      "export { WencaiWorkspace } from './src/client/wencai-workspace.tsx'",
    ]) as unknown as { WencaiWorkspace: (props: Record<string, unknown>) => unknown }
    const tree = workspace.WencaiWorkspace({
      active: true,
      onGoImport: () => undefined,
    })
    const elements = collectElements(tree)
    const root = elements.find((element) => element.props !== null && 'data-wencai-workspace' in element.props)
    assert.ok(root !== undefined, '问财面板应渲染')
    assert.equal(root.props?.['data-wencai-mode'], 'desktop', '有桌面桥时走 Desktop 分支')
    assert.equal(root.props?.['data-wencai-page-confirmed'], 'false', 'Desktop 初始未确认页面可读')
    assert.equal((root.props?.style as React.CSSProperties | undefined)?.padding, '8px', '桌面面板收紧内边距（工单 08 的五档间距）')
    const toolbar = elements.find((element) => element.props !== null && 'data-wencai-toolbar' in element.props)
    assert.ok(toolbar !== undefined, '桌面分支应把状态与读取操作放在同一行')
    const read = collectElements(toolbar).find((element) => element.props !== null && 'data-wencai-read' in element.props)
    assert.ok(read !== undefined, '读取按钮在工具栏内')
    assert.equal((read.props?.style as React.CSSProperties | undefined)?.fontSize, 14, '桌面工具栏按钮使用 14px 字号')
    assert.ok(
      elements.some((element) => element.props?.className === 'ds-wencai-intro'),
      '未连接时仍保留用途说明',
    )
  } finally {
    delete host.window
  }
})

// --- 工单 02：顶栏骨架、唯一刷新与诊断入口 --------------------------------

const ZH_TABS = ['问财选股', '导入股票', '候选归类', '自选观察', '投研中枢', '数据后台']
const EN_TABS = ['Wencai Screener', 'Stock Import', 'Candidate Review', 'Watchlist', 'Investment Hub', 'Data Operations']

/** 只取 `nav` 里的页签按钮文本，顺序即显示顺序。 */
function navLabels(elements: ElementLike[]): string[] {
  const nav = elements.find((element) => element.type === 'nav')
  if (nav === undefined) return []
  return collectElements(nav)
    .filter((element) => element.type === 'button')
    .map((element) => elementText(element.children).trim())
}

function refreshButtons(elements: ElementLike[]): ElementLike[] {
  return elements.filter(element => element.type === 'button' && element.props?.['aria-label'] === '刷新')
}

function openDiagnostics(runtime: HookRuntime, workspace: BuiltModule, props: Record<string, unknown>, fromStatus = false) {
  const read = () => collectElements(runtime.render(workspace.Workbench, props, { runEffects: false }))
  const trigger = read().find(el => el.props?.className === (fromStatus ? 'ds-status-strip' : 'ds-settings-trigger'))
  assert.ok(trigger)
  ;(trigger.props?.onClick as (event: unknown) => void)({ currentTarget: {} })
  if (!fromStatus) {
    const settings = read().find(el => el.props?.page === '常规' && el.props.onNavigate)
    assert.ok(settings)
    ;(settings.props?.onNavigate as (name: string) => void)('运行与诊断')
  }
  const result = read()
  assert.ok(result.some(el => el.props?.page === '运行与诊断' && el.props.onNavigate))
  return result
}

test('顶栏骨架：宽屏一行三段的品牌、六个页签与唯一「刷新」，齿轮直达插件设置', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const props = { surface: 'main', host: {}, turnSignal: 0 }
  runtime.render(workspace.Workbench, props, { runEffects: false })
  let elements = collectElements(runtime.render(workspace.Workbench, props, { runEffects: false }))

  assert.deepEqual(navLabels(elements), ZH_TABS, '六个中文页签按约定顺序显示')
  assert.ok(
    elements.some((element) => element.props?.className === 'ds-brand'),
    '顶栏保留品牌段',
  )
  const banner = elements.find((element) => element.props?.className === 'ds-workbench-banner')
  assert.equal(banner, undefined, '没有待核对记录时不渲染空占位段，避免占掉网格行高')

  const nav = elements.find((element) => element.props?.className === 'ds-nav')
  const navStyle = nav?.props?.style as React.CSSProperties | undefined
  assert.equal(navStyle?.justifyContent, 'flex-start', '页签带用首尾自动外边距居中，溢出时仍可从左缘滚动')
  assert.equal(navStyle?.gap, 'var(--ds-nav-gap, 24px)', '宽屏间距随页签带宽度收紧，旧样式表回退到 24px')
  const firstTab = elements.find((element) => element.type === 'button' && elementText(element.children) === '问财选股')
  const firstTabStyle = firstTab?.props?.style as {
    fontSize?: number
    padding?: string
    marginInlineStart?: string
  } | undefined
  assert.equal(firstTabStyle?.fontSize, 14, '宽屏页签字号内联')
  assert.equal(firstTabStyle?.padding, '5px 8px', '宽屏图文页签留白内联')
  assert.equal(firstTabStyle?.marginInlineStart, 'auto', '首项自动外边距：装得下时居中，装不下时从 0 开始')
  const tabs = elements.filter((element) => element.type === 'button' && element.props?.['aria-pressed'] !== undefined)
  const lastTabStyle = tabs.at(-1)?.props?.style as { marginInlineEnd?: string } | undefined
  assert.equal(lastTabStyle?.marginInlineEnd, 'auto', '末项自动外边距与首项共同居中')

  const refresh = refreshButtons(elements)
  assert.equal(refresh.length, 1, '常态下可见按钮里只有一个「刷新」')
  assert.equal(elementText(refresh[0]?.children), '')
  assert.ok(collectElements(refresh[0]?.children).some(element => element.type === 'svg' && element.props?.['aria-hidden'] === 'true'))

  assert.equal(
    elements.some((element) => element.type === 'button' && elementText(element.children).includes('运行与诊断')),
    false,
    '常态顶栏不出现「运行与诊断」按钮',
  )
  const gear = elements.find(el => el.props?.['aria-label'] === '插件设置')
  assert.ok(gear)
  ;(gear.props?.onClick as (event: unknown) => void)({ currentTarget: {} })
  elements = collectElements(runtime.render(workspace.Workbench, props, { runEffects: false }))
  assert.ok(elements.some(el => el.props?.page === '常规'))
  assert.ok(!elements.some(el => el.props?.role === 'menuitem' || el.props?.className === 'ds-diagnostics'))

  runtime.reset()
  const withAnalysis = { ...props, onStartAnalysis: () => ({ ok: true, message: '已新建分析会话。' }) }
  runtime.render(workspace.Workbench, withAnalysis, { runEffects: false })
  elements = collectElements(runtime.render(workspace.Workbench, withAnalysis, { runEffects: false }))
  assert.ok(elements.some(el => el.props?.['aria-label'] === '新建分析会话'))
})

test('插件设置页在六个分类持续显示投资风险提示', async () => {
  const react = {
    ...reactStub,
    useReducer: (_reducer: unknown, initial: unknown): [unknown, () => void] => [initial, () => undefined],
  }
  const workspace = await buildWorkbenchModule(
    react,
    ["export { PluginSettingsDialog } from './src/client/plugin-settings.tsx'"],
  ) as unknown as {
    PluginSettingsDialog: (props: Record<string, unknown>) => unknown
  }
  for (const page of ['常规', 'AI 协作', '行情数据', '投研中枢', '数据管理', '运行与诊断']) {
    const tree = workspace.PluginSettingsDialog({
      page, compact: false, versionGap: false, onNavigate: () => undefined, onClose: () => undefined, children: null,
    })
    const elements = collectElements(tree)
    const dialog = elements.find(el => el.type === 'dialog' && el.props?.className === 'ds-settings')
    assert.ok(dialog, `${page} 出现在插件设置对话框中`)
    const note = collectElements(dialog).find(el => el.props?.role === 'note')
    assert.ok(note, `${page} 分类应显示风险提示`)
    assert.equal(elementText(note.children), '本插件不提供任何投资建议，股市有风险，投资需谨慎。')
  }
})

test('顶栏页签跟随宿主语言，切换语言时保持当前页签与导航目标', async () => {
  const restoreGlobals = stubBrowserGlobals()
  const fetchStub = stubFetch((url) => {
    if (url.includes('/status')) return FAILED_STATUS
    if (url.includes('/market/status')) return { lastRun: null, pendingCount: 0 }
    if (url.includes('/pending')) return { items: [] }
    return {}
  })
  const listeners: Array<() => void> = []
  let active = 'en'
  const locale = {
    getLocale: () => ({ active }),
    subscribe: (listener: () => void) => {
      listeners.push(listener)
      return () => undefined
    },
  }
  const host = { get: (name: string) => (name === 'locale' ? locale : undefined) }
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  try {
    const props = { surface: 'main', host, turnSignal: 0 }
    runtime.render(workspace.Workbench, props)
    let elements = collectElements(runtime.render(workspace.Workbench, props, { runEffects: false }))
    assert.deepEqual(navLabels(elements), EN_TABS, '英文界面只显示英文页签')

    active = 'zh'
    for (const listener of listeners) listener()
    elements = collectElements(runtime.render(workspace.Workbench, props, { runEffects: false }))
    assert.deepEqual(navLabels(elements), ZH_TABS, '切回中文后同一组页签与顺序')
    const current = elements.find((element) => (
      element.type === 'button' && element.props?.['aria-current'] === 'page'
    ))
    assert.equal(elementText(current?.children).trim(), '导入股票', '切换语言不改变当前页签')
  } finally {
    fetchStub.restore()
    restoreGlobals()
  }
})

test('顶栏刷新：一次点击把同一刷新信号交给导入、数据中心与问财', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const props = { surface: 'main', host: {}, turnSignal: 0 }
  runtime.render(workspace.Workbench, props, { runEffects: false })
  let elements = collectElements(runtime.render(workspace.Workbench, props, { runEffects: false }))

  const tokens = (nodes: ElementLike[]): Record<string, unknown> => ({
    import: nodes.find((element) => element.type === workspace.ImportWorkspace)?.props?.refreshSignal,
    market: nodes.find((element) => element.type === workspace.MarketWorkspace)?.props?.refreshSignal,
    wencai: nodes.find((element) => element.type === workspace.WencaiWorkspace)?.props?.refreshSignal,
  })
  assert.deepEqual(tokens(elements), { import: 0, market: 0, wencai: 0 })

  const refresh = elements.find((element) => (
    element.type === 'button' && element.props?.['aria-label'] === '刷新'
  ))
  assert.ok(refresh !== undefined)
  ;(refresh.props?.onClick as () => void)()
  elements = collectElements(runtime.render(workspace.Workbench, props, { runEffects: false }))
  assert.deepEqual(tokens(elements), { import: 1, market: 1, wencai: 1 }, '三处共用同一次刷新信号')
})

test('顶栏刷新只推进当前页事实，隐藏页签不积累补读信号', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const props = { surface: 'main', host: {}, turnSignal: 0 }
  runtime.render(workspace.Workbench, props, { runEffects: false })
  let elements = collectElements(runtime.render(workspace.Workbench, props, { runEffects: false }))
  const facts = (nodes: ElementLike[]): Record<string, unknown> => ({
    candidate: nodes.find((element) => element.type === workspace.CandidateWorkspace)?.props?.factsToken,
    observation: nodes.find((element) => element.type === workspace.ObservationWorkspace)?.props?.factsToken,
    monitoring: nodes.find((element) => element.type === workspace.MonitoringWorkspace)?.props?.factsToken,
  })
  assert.deepEqual(facts(elements), { candidate: 0, observation: 0, monitoring: 0 })

  const refresh = (): void => {
    const button = elements.find((element) => (
      element.type === 'button' && element.props?.['aria-label'] === '刷新'
    ))
    ;(button?.props?.onClick as () => void)()
    elements = collectElements(runtime.render(workspace.Workbench, props, { runEffects: false }))
  }
  refresh()
  assert.deepEqual(facts(elements), { candidate: 0, observation: 0, monitoring: 0 }, '导入页刷新不推进候选/观察/监控信号')

  const monitorTab = elements.find((element) => element.type === 'button' && elementText(element.children) === '投研中枢')
  ;(monitorTab?.props?.onClick as () => void)()
  elements = collectElements(runtime.render(workspace.Workbench, props, { runEffects: false }))
  refresh()
  assert.deepEqual(facts(elements), { candidate: 0, observation: 0, monitoring: 1 }, '监控页刷新只推进监控信号')
})

test('诊断打开与手动重读并发时，较旧的状态响应不覆盖新结论', async () => {
  const restoreGlobals = stubBrowserGlobals()
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const ready = {
    ...FAILED_STATUS,
    ready: true,
    worker: { ...FAILED_STATUS.worker, phase: 'ready', detail: undefined, lastExit: undefined },
    runtime: { ...FAILED_STATUS.runtime, problem: null },
  }
  let statusCalls = 0
  const gates: Array<() => void> = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/status')) {
      statusCalls += 1
      if (statusCalls === 1) return jsonResponse(ready)
      const call = statusCalls
      return await new Promise<Response>((resolve) => {
        gates.push(() => resolve(jsonResponse(call === 2 ? ready : FAILED_STATUS)))
      })
    }
    if (url.includes('/market/status')) return jsonResponse({ lastRun: null, pendingCount: 0 })
    if (url.includes('/pending')) return jsonResponse({ items: [] })
    return jsonResponse({})
  }) as typeof fetch
  try {
    const props = { surface: 'main', host: {}, turnSignal: 0 }
    runtime.render(workspace.Workbench, props)
    await new Promise((resolve) => setTimeout(resolve, 30))
    let elements = collectElements(runtime.render(workspace.Workbench, props, { runEffects: false }))
    elements = openDiagnostics(runtime, workspace, props)
    const reread = elements.find((element) => (
      element.type === 'button' && elementText(element.children).trim() === '重新读取状态'
    ))
    assert.ok(reread !== undefined, '在途时仍可主动重读状态')
    ;(reread.props?.onClick as () => void)()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(gates.length, 2, '打开诊断与手动重读各发一次状态请求')

    // 新请求先返回失败，旧请求后返回就绪；结论必须停在较新的失败上。
    gates[1]?.()
    await new Promise((resolve) => setTimeout(resolve, 30))
    gates[0]?.()
    await new Promise((resolve) => setTimeout(resolve, 30))
    elements = collectElements(runtime.render(workspace.Workbench, props, { runEffects: false }))
    const conclusion = elements.find((element) => element.props?.['aria-label'] === '结论')
    assert.match(elementText(conclusion), /运行准备未完成/, '旧的就绪响应不能覆盖新的失败结论')
    assert.equal(elementText(conclusion).includes('Core 已连接，可以正常读取与写入业务事实。'), false)
  } finally {
    globalThis.fetch = original
    restoreGlobals()
  }
})

test('设置内的运行与诊断：结论 / 运行中的 Core 分组，技术详情默认折叠', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const props = { surface: 'main', host: {}, turnSignal: 0 }
  const elements = openDiagnostics(runtime, workspace, props)

  const conclusion = elements.find((element) => element.props?.['aria-label'] === '结论')
  assert.ok(conclusion !== undefined, '第一组是结论')
  assert.match(elementText(conclusion), /正在检查|运行准备未完成|运行准备就绪/)
  const core = elements.find((element) => element.props?.['aria-label'] === '运行中的 Core')
  assert.ok(core !== undefined, '第二组是运行中的 Core')
  assert.match(elementText(core), /阶段/)
  assert.match(elementText(core), /运行版本/)

  const detail = elements.find((element) => element.type === 'details' && element.props?.className === 'ds-diagnostics-detail')
  assert.ok(detail !== undefined, '第三组是技术详情')
  assert.equal(detail.props?.open, undefined, '技术详情默认折叠')
  const summary = collectElements(detail).find((element) => element.type === 'summary')
  assert.equal(elementText(summary?.children).trim(), '技术详情')
  const detailText = elementText(detail)
  assert.match(detailText, /数据目录/)
  assert.match(detailText, /API 前缀/)
  assert.match(detailText, /自检/)
  assert.equal(refreshButtons(elements).length, 1, '诊断不增加第二个「刷新」')
})

test('问财：顶栏刷新在未连接时只提示先连接，不发起探测或导航', async () => {
  const restoreGlobals = stubBrowserGlobals()
  const fetchStub = stubFetch((url) => {
    if (url.includes('/wencai/assistant')) return { installed: false, version: null, downloadUrl: null }
    return {}
  })
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  try {
    const props = {
      active: true,
      refreshSignal: 0,
      onGoImport: () => undefined,
      getFileActions: () => undefined,
    }
    runtime.render(workspace.WencaiWorkspace, props)
    await new Promise((resolve) => setTimeout(resolve, 30))
    runtime.render(workspace.WencaiWorkspace, { ...props, refreshSignal: 1 }, { runEffects: false })
    runtime.runPendingEffects()
    await new Promise((resolve) => setTimeout(resolve, 30))
    const elements = collectElements(runtime.render(
      workspace.WencaiWorkspace,
      { ...props, refreshSignal: 1 },
      { runEffects: false },
    ))
    const text = elements.map((element) => elementText(element.children)).join('\n')
    assert.match(text, /还没有连接问财页面：先点「连接」再回读当前页面/, '未连接时给出先连接的提示')
    assert.equal(
      fetchStub.calls.some((call) => call.url.includes('/wencai/probe') || call.url.includes('/wencai/read')),
      false,
      '未连接时不做页面探测，也不读取结果',
    )
  } finally {
    fetchStub.restore()
    restoreGlobals()
  }
})

const FAILED_STATUS = {
  plugin: { name: 'dailyscreen-dsh-plugin', version: '0.9.0-core.14' },
  ready: false,
  now: '2026-11-30T10:00:00.000Z',
  isolation: { hostPid: 4321, dshHome: 'C:/dsh', dataDir: 'C:/dsh/dailyscreen' },
  python: { executable: 'C:/python.exe', source: 'path', checks: [] },
  worker: {
    phase: 'failed',
    restartCount: 0,
    startedAt: '2026-11-30T09:59:00.000Z',
    detail: 'Core 启动后立即退出',
    lastExit: { code: 1, signal: null, at: '2026-11-30T09:59:30.000Z', unexpected: true, reason: '启动自检失败' },
  },
  protocol: null,
  runtime: {
    hostVersion: '0.9.0-core.14',
    preparedVersion: '0.9.0-core.14',
    currentVersion: '0.9.0-core.14',
    launch: null,
    versions: [],
    maintenance: null,
    shared: { marketAuto: null, confirmed: false, values: [], decisionRequired: false },
    legacyLock: false,
    problem: null,
  },
}

test('运行未就绪时顶栏出现状态条，点开停在诊断「结论」', async () => {
  const restoreGlobals = stubBrowserGlobals()
  const fetchStub = stubFetch((url) => {
    if (url.includes('/status')) return FAILED_STATUS
    if (url.includes('/market/status')) return { lastRun: null, pendingCount: 0 }
    if (url.includes('/pending')) return { items: [] }
    return {}
  })
  try {
    const runtime = createHookRuntime()
    const workspace = await buildWorkbenchModule(runtime.react)
    const props = { surface: 'main', host: {}, turnSignal: 0 }
    runtime.render(workspace.Workbench, props)
    await new Promise((resolve) => setTimeout(resolve, 30))
    const elements = collectElements(runtime.render(workspace.Workbench, props, { runEffects: false }))

    const strip = elements.find((element) => element.props?.className === 'ds-status-strip')
    assert.ok(strip !== undefined, '异常时出现可点状态条')
    assert.equal(elementText(strip.children).trim(), '运行未就绪 · 查看')
    assert.equal(typeof strip.props?.onClick, 'function')
    assert.equal(
      elements.some((element) => element.type === 'button' && elementText(element.children).includes('运行与诊断')),
      false,
      '状态条替换而不是叠加诊断按钮',
    )
    const diagnostics = openDiagnostics(runtime, workspace, props, true)
    const core = diagnostics.find(element => element.props?.['aria-label'] === '运行中的 Core')
    assert.match(elementText(core), /不可用/, 'Core 阶段显示未就绪')
    assert.match(elementText(core), /2026-11-30 17:59/, '最近一次成功连接按北京时间显示')
  } finally {
    fetchStub.restore()
    restoreGlobals()
  }
})

test('Python 预检通过但 Core 失败时，结论仍显示未完成并给出原因', async () => {
  const restoreGlobals = stubBrowserGlobals()
  const fetchStub = stubFetch((url) => {
    if (url.includes('/status')) return { ...FAILED_STATUS, ready: true }
    if (url.includes('/market/status')) return { lastRun: null, pendingCount: 0 }
    if (url.includes('/pending')) return { items: [] }
    return {}
  })
  try {
    const runtime = createHookRuntime()
    const workspace = await buildWorkbenchModule(runtime.react)
    const props = { surface: 'main', host: {}, turnSignal: 0 }
    runtime.render(workspace.Workbench, props)
    await new Promise((resolve) => setTimeout(resolve, 30))
    openDiagnostics(runtime, workspace, props, true)
    await new Promise(resolve => setImmediate(resolve))
    const elements = collectElements(runtime.render(workspace.Workbench, props, { runEffects: false }))
    const conclusion = elements.find((element) => element.props?.['aria-label'] === '结论')
    assert.match(elementText(conclusion), /运行准备未完成/, 'Core 失败不能被 Python 预检结果盖住')
    assert.match(elementText(conclusion), /启动自检失败|Core 启动后立即退出/, '结论里给出实际原因')
    assert.ok(
      elements.some((element) => element.props?.className === 'ds-status-strip'),
      '仍显示可点的未就绪状态条',
    )
  } finally {
    fetchStub.restore()
    restoreGlobals()
  }
})

test('导入页只亮显本次传入的问财来源，移除后不转移亮显', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const sources = ['a', 'b'].map((stagingId, i) => ({
    stagingId, name: '问财结果', receivedAt: '2026-12-18T09:02:00Z', codeCount: 50 + i,
  }))
  const stub = stubFetch(async (url, init) => {
    if (url.includes('/import/handoffs')) return { sources: [...sources] }
    if (url.endsWith('/execute')) {
      const { command } = JSON.parse(String(init?.body))
      assert.deepEqual(command.input.stagingIds, ['a'])
      sources.shift()
      return { status: 'committed', result: {} }
    }
    if (url.includes('/import/batches')) return { batches: [], total: 0, offset: 0 }
    return { requests: [] }
  })
  const highlights = (id: string) => collectElements(runtime.render(workspace.ImportWorkspace, {
    active: true, status: { ready: true }, highlightedHandoff: id,
  })).filter(node => node.props?.['data-handoff-highlight'])
  try {
    highlights('b')
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(highlights('b').map(node => elementText(node).includes('51 个代码')), [true])
    assert.deepEqual(highlights('a').map(node => elementText(node).includes('50 个代码')), [true])
    assert.ok(clickButton(collectElements(highlights('a')[0]), '移除'))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(highlights('a').length, 0)
    assert.equal(highlights('b').length, 1)
  } finally {
    stub.restore()
  }
})

test('导入页：切换已发布批次立即显示摘要，展开才读逐行明细，迟到响应不串批', async () => {
  const restore = stubBrowserGlobals()
  window.requestAnimationFrame = () => 0
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const batches = ['a', 'b', 'c'].map(batchId => ({
    batchId, name: batchId, status: batchId === 'c' ? 'awaiting_selection' : 'published',
    counts: { recognized: 1, parsed: 1 }, sourceDigest: '', sourceRef: '', readAs: {},
    receivedAt: '2026-12-17T00:00:00Z', error: null, detailAvailable: true,
  }))
  let release!: () => void
  const slow = new Promise<void>(resolve => { release = resolve })
  const reads: string[] = []
  const fetchStub = stubFetch(async url => {
    if (url.includes('/import/batches')) return { batches, total: 3, offset: 0 }
    if (url.includes('/import/requests')) return { requests: [] }
    if (url.includes('/import/handoffs')) return { sources: [] }
    const id = /batchId=(\w+)/.exec(url)?.[1]
    if (!id) return {}
    reads.push(id)
    if (id === 'b') await slow
    const offset = Number(new URL(url, 'http://localhost').searchParams.get('offset'))
    if (offset === 100 && reads.length === 3) throw new Error('读取中断')
    return { ...batches.find(batch => batch.batchId === id), offset, limit: 100, stockTotal: 101,
      stocks: [{ name: '明细' + id, outcome: 'imported' }], selection: id === 'c' ? { kind: 'sheet' } : null }
  })
  try {
    const render = () => collectElements(runtime.render(workspace.ImportWorkspace, {
      active: true, status: { ready: true }, refreshSignal: 0,
    }))
    const settle = () => new Promise(resolve => setImmediate(resolve))
    const choose = (id: string) => {
      const button = render().find(node => node.props?.['data-batch-id'] === id)
      ;(button!.props!.onClick as Function)({ currentTarget: {} })
      const nodes = render()
      runtime.runPendingEffects()
      return nodes
    }
    render()
    await settle()
    const nodes = choose('b')
    const hasReturn = (items: ElementLike[]) => items.some(node => node.type === 'button' && elementText(node) === '返回最新批次')
    assert.equal(hasReturn(nodes), true)
    assert.ok(nodes.some(node => node.props?.['data-result-id'] === 'b'))
    assert.deepEqual(reads, [])
    const expand = () => {
      const rows = render().find(node => node.type === 'details' && elementText(node).includes('逐行明细'))
      ;(rows!.props!.onToggle as Function)({ currentTarget: { open: true } })
      render()
      runtime.runPendingEffects()
    }
    expand()
    assert.deepEqual(reads, ['b'])
    const latest = choose('a')
    assert.ok(latest.some(node => node.props?.['data-result-id'] === 'a'))
    assert.equal(hasReturn(latest), false, '点回最新批次后不再显示返回链接')
    release()
    await settle()
    assert.ok(render().some(node => node.props?.['data-result-id'] === 'a'))
    expand()
    await settle()
    assert.ok(render().some(node => node.type === 'td' && elementText(node) === '明细a'))
    assert.ok(clickButton(render(), '批次证券下一页'))
    render()
    runtime.runPendingEffects()
    await settle()
    assert.ok(render().some(node => elementText(node).includes('逐行明细读取失败')))
    assert.ok(clickButton(render(), '重新读取'))
    await settle()
    assert.ok(render().some(node => elementText(node).includes('101–101 / 101')))
    choose('c')
    await settle()
    assert.deepEqual(reads, ['b', 'a', 'a', 'a', 'c'])
    assert.ok(render().some(node => elementText(node).includes('选工作表')))
  } finally {
    release()
    fetchStub.restore()
    restore()
  }
})

test('导入页：顶栏刷新信号重读已加载批次，不重置页面草稿状态', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const fetchStub = stubFetch((url) => {
    if (url.includes('/import/batches')) return { batches: [], total: 0, offset: 0, limit: 20 }
    if (url.includes('/import/requests')) return { requests: [] }
    if (url.includes('/import/handoffs')) return { sources: [] }
    return {}
  })
  try {
    const props = {
      status: { ready: true },
      active: true,
      refreshSignal: 0,
      onReloadStatus: async () => undefined,
      onStartClassification: () => undefined,
    }
    runtime.render(workspace.ImportWorkspace, props)
    runtime.runPendingEffects()
    await new Promise((resolve) => setTimeout(resolve, 30))
    const before = fetchStub.calls.filter((call) => call.url.includes('/import/batches')).length
    assert.ok(before >= 1, '首次进入读取批次')

    runtime.render(workspace.ImportWorkspace, { ...props, refreshSignal: 1 }, { runEffects: false })
    runtime.runPendingEffects()
    await new Promise((resolve) => setTimeout(resolve, 30))
    const after = fetchStub.calls.filter((call) => call.url.includes('/import/batches')).length
    assert.ok(after > before, '刷新信号重读已加载批次')
  } finally {
    fetchStub.restore()
  }
})

test('数据中心：顶栏刷新信号重读行情覆盖与轮次', async () => {
  const restoreGlobals = stubBrowserGlobals()
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const status = {
    targetTradeDate: '2026-11-27',
    targetSource: 'tdx',
    calendarAvailable: true,
    adjust: 'qfq',
    adjustLabel: '前复权',
    scopeCount: 0,
    scopeLabel: '全部证券',
    stocks: [],
    stockTotal: 0,
    stockOffset: 0,
    stockLimit: 200,
    stocksHasMore: false,
    pendingCount: 0,
    items: [],
    retryCount: 0,
    retrySources: [],
    lastRun: null,
    history: [],
    auto: {
      enabled: false,
      window: '16:30–22:30 每小时补取',
      slot: null,
      startupPending: false,
      rounds: [],
      completable: false,
      reason: null,
    },
    turnover: {
      windowDays: 0,
      windowStart: null,
      windowEnd: null,
      pendingCount: 0,
      pendingSecurityIds: [],
      latestDate: null,
      source: null,
    },
    sourceLabel: '通达信',
    nextStep: '',
  }
  const fetchStub = stubFetch((url) => {
    if (url.includes('/market/status')) return status
    return {}
  })
  try {
    const props = { active: true, refreshSignal: 0 }
    runtime.render(workspace.MarketWorkspace, props)
    await new Promise((resolve) => setTimeout(resolve, 30))
    const before = fetchStub.calls.filter((call) => call.url.includes('/market/status')).length
    assert.ok(before >= 1, '切到数据中心时读取状态')

    runtime.render(workspace.MarketWorkspace, { ...props, refreshSignal: 1 }, { runEffects: false })
    runtime.runPendingEffects()
    await new Promise((resolve) => setTimeout(resolve, 30))
    const after = fetchStub.calls.filter((call) => call.url.includes('/market/status')).length
    assert.ok(after > before, '刷新信号重读行情状态')
  } finally {
    fetchStub.restore()
    restoreGlobals()
  }
})

test('问财状态：有旧快照时仍显示当前页面的加载中与零结果', async () => {
  const runtime = createHookRuntime()
  const module = await buildWorkbenchModule(runtime.react, [
    "export { wencaiStatus } from './src/client/wencai-workspace.tsx'",
  ]) as unknown as {
    wencaiStatus: (input: Record<string, unknown>) => { text: string } | null
  }
  const probe = (state: string, declaredTotal: number | null) => ({
    state,
    href: 'https://www.iwencai.com/screener/result?w=x',
    title: '问财',
    query: '创新高',
    declaredTotal,
    message: null,
  })
  const base = {
    desktop: false,
    connection: 'connected',
    connectionMessage: null,
    guestPhase: 'ready',
    confirmed: true,
    reading: false,
    progress: null,
    hasResult: true,
    hasError: false,
  }
  const loading = module.wencaiStatus({ ...base, probe: probe('loading', null) })
  assert.match(loading?.text ?? '', /正在加载/, '有旧快照也要说明当前页面还在加载')
  const zero = module.wencaiStatus({ ...base, probe: probe('results', 0) })
  assert.match(zero?.text ?? '', /没有股票代码/, '零结果不能被旧快照盖住')
  const ready = module.wencaiStatus({ ...base, probe: probe('results', 7) })
  assert.equal(ready, null, '普通就绪态让位给结果摘要，不重复解释')
})

test('问财：只有真的发起新导航才丢弃上次快照', async () => {
  const runtime = createHookRuntime()
  const module = await buildWorkbenchModule(runtime.react, [
    "export { isNewWencaiNavigation } from './src/client/wencai-workspace.tsx'",
  ]) as unknown as {
    isNewWencaiNavigation: (page: { windowOpen: boolean; currentUrl: string | null }, url: string) => boolean
  }
  const url = 'https://www.iwencai.com/screener/result?querytype=stock&w=%E4%BB%8A%E6%97%A5%E6%B6%A8%E5%81%9C'
  assert.equal(
    module.isNewWencaiNavigation({ windowOpen: true, currentUrl: url }, url),
    false,
    '复用同一结果页只是重新握手，保留快照',
  )
  assert.equal(
    module.isNewWencaiNavigation({ windowOpen: false, currentUrl: url }, url),
    true,
    '关闭标签页后同一句话重开会导航，必须丢弃旧快照',
  )
  assert.equal(
    module.isNewWencaiNavigation({ windowOpen: true, currentUrl: url }, `${url}&page=2`),
    true,
    '换了地址就是新查询',
  )
})

test('导入页：连续刷新在批次读取在途时合并成一次', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  let batchCalls = 0
  const gates: Array<() => void> = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/import/batches')) {
      batchCalls += 1
      if (batchCalls === 1) {
        return await new Promise<Response>((resolve) => {
          gates.push(() => resolve(jsonResponse({ batches: [], total: 0, offset: 0, limit: 20 })))
        })
      }
      return jsonResponse({ batches: [], total: 0, offset: 0, limit: 20 })
    }
    if (url.includes('/import/requests')) return jsonResponse({ requests: [] })
    if (url.includes('/import/handoffs')) return jsonResponse({ sources: [] })
    return jsonResponse({})
  }) as typeof fetch
  try {
    const props = {
      status: { ready: true },
      active: true,
      refreshSignal: 0,
      onReloadStatus: async () => undefined,
      onStartClassification: () => undefined,
    }
    runtime.render(workspace.ImportWorkspace, props)
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(batchCalls, 1, '首次进入读取批次')

    runtime.render(workspace.ImportWorkspace, { ...props, refreshSignal: 1 }, { runEffects: false })
    runtime.runPendingEffects()
    runtime.render(workspace.ImportWorkspace, { ...props, refreshSignal: 2 }, { runEffects: false })
    runtime.runPendingEffects()
    assert.equal(batchCalls, 1, '首次读取在途时，连续刷新合并到同一次批次回读')
    gates[0]?.()
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(batchCalls, 1, '合并不额外补发批次请求')
  } finally {
    globalThis.fetch = original
  }
})

test('数据中心：手动刷新与轮询在途时合并成一次回读', async () => {
  const restoreGlobals = stubBrowserGlobals()
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const status = {
    targetTradeDate: '2026-11-27',
    targetSource: 'tdx',
    calendarAvailable: true,
    adjust: 'qfq',
    adjustLabel: '前复权',
    scopeCount: 0,
    scopeLabel: '全部证券',
    stocks: [],
    stockTotal: 0,
    stockOffset: 0,
    stockLimit: 200,
    stocksHasMore: false,
    pendingCount: 0,
    items: [],
    retryCount: 0,
    retrySources: [],
    lastRun: null,
    history: [],
    auto: {
      enabled: false,
      window: '16:30–22:30 每小时补取',
      slot: null,
      startupPending: false,
      rounds: [],
      completable: false,
      reason: null,
    },
    turnover: {
      windowDays: 0,
      windowStart: null,
      windowEnd: null,
      pendingCount: 0,
      pendingSecurityIds: [],
      latestDate: null,
      source: null,
    },
    sourceLabel: '通达信',
    nextStep: '',
  }
  const original = globalThis.fetch
  const calls: string[] = []
  const gates: Array<() => void> = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    calls.push(url)
    if (url.includes('/market/status')) {
      if (gates.length === 0 && calls.filter((entry) => entry.includes('/market/status')).length === 1) {
        return await new Promise<Response>((resolve) => {
          gates.push(() => resolve(jsonResponse(status)))
        })
      }
      return jsonResponse(status)
    }
    return jsonResponse({})
  }) as typeof fetch
  try {
    const props = { active: true, refreshSignal: 0 }
    runtime.render(workspace.MarketWorkspace, props)

    // 第一次整页回读还没落地时，手动刷新与下一次轮询都到达。
    runtime.render(workspace.MarketWorkspace, { ...props, refreshSignal: 1 }, { runEffects: false })
    runtime.runPendingEffects()
    runtime.render(workspace.MarketWorkspace, { ...props, refreshSignal: 2 }, { runEffects: false })
    runtime.runPendingEffects()
    const statusCalls = () => calls.filter((entry) => entry.includes('/market/status')).length
    assert.equal(statusCalls(), 1, '在途的整页回读被合并，不重复请求')
    gates[0]?.()
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.ok(statusCalls() >= 1)
  } finally {
    globalThis.fetch = original
    restoreGlobals()
  }
})

test('数据中心：提交后强制新读，不复用提交前的在途状态', async () => {
  const restoreGlobals = stubBrowserGlobals()
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const base = {
    targetTradeDate: '2026-11-27',
    targetSource: 'tdx',
    calendarAvailable: true,
    adjust: 'qfq',
    adjustLabel: '前复权',
    scopeCount: 10,
    scopeLabel: '全部证券',
    stocks: [],
    stockTotal: 10,
    stockOffset: 0,
    stockLimit: 200,
    stocksHasMore: false,
    pendingCount: 0,
    coverageCounts: { covered: 10, pending: 0, unconfirmed: 0 },
    items: [],
    retryCount: 0,
    retrySources: [],
    lastRun: null,
    history: [],
    auto: {
      enabled: true,
      window: '16:30–22:30 每小时补取',
      slot: null,
      startupPending: false,
      rounds: [{ runDate: '2026-11-27', slot: 1, runId: 'auto-1', startedAt: '2026-11-27T08:30:00Z' }],
      completable: false,
      reason: null,
    },
    turnover: {
      windowDays: 0,
      windowStart: null,
      windowEnd: null,
      pendingCount: 0,
      pendingSecurityIds: [],
      latestDate: null,
      source: null,
    },
    sourceLabel: '通达信',
    nextStep: '',
  }
  let statusCalls = 0
  let run = {
    runId: 'run-1', status: 'running', total: 10, done: 2, failed: 0, skipped: 0,
    startedAt: '2026-11-30T10:00:00.000Z', phase: 'quotes', currentSecurity: null, cancelRequested: false,
  }
  const gates: Array<() => void> = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/market/status')) {
      statusCalls += 1
      if (statusCalls === 1) return jsonResponse(base)
      if (statusCalls === 2) {
        return await new Promise<Response>((resolve) => {
          gates.push(() => resolve(jsonResponse(base)))
        })
      }
      return jsonResponse({
        ...base,
        lastRun: run,
      })
    }
    if (url.includes('/market/update')) return jsonResponse({ run: null, items: [] })
    if (url.includes('/execute')) {
      return jsonResponse({ requestId: 'req-1', status: 'accepted', result: { nextStep: '已提交行情更新。' } })
    }
    return jsonResponse({})
  }) as typeof fetch
  try {
    const props = { active: true, refreshSignal: 1 }
    runtime.render(workspace.MarketWorkspace, { ...props, refreshSignal: 0 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    runtime.render(workspace.MarketWorkspace, props)
    runtime.runPendingEffects()
    await new Promise((resolve) => setTimeout(resolve, 0))
    let elements = collectElements(runtime.render(workspace.MarketWorkspace, props, { runEffects: false }))
    assert.equal(statusCalls, 2, '加载已有证券后，在途刷新与更新命令并发')
    const schedule = elements.find((element) => element.props?.['aria-label'] === '自动补取')
    assert.match(elementText(schedule?.children), /16:30–22:30.*今日 1 轮/)

    const update = elements.find((element) => element.type === 'button' && elementText(element.children).trim() === '更新数据')
    assert.ok(update !== undefined)
    ;(update.props?.onClick as () => void)()
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(statusCalls, 3, '提交成功后必须发一次新的状态读取')

    // 旧请求此时才返回「没有活动轮次」；它属于上一代，不能覆盖提交后的进度。
    gates[0]?.()
    await new Promise((resolve) => setTimeout(resolve, 30))
    elements = collectElements(runtime.render(workspace.MarketWorkspace, props, { runEffects: false }))
    const text = elements.map((element) => elementText(element.children)).join('\n')
    assert.match(text, /正在更新日线/, '接单后应显示进度而不是停留在无轮次状态')
    assert.match(text, /2 \/ 10 只/, '显示新读取的轮次进度')
    assert.equal(statusCalls, 3, '迟到的旧响应不触发额外请求')

    const outcomes = [
      { status: 'success', done: 2, failed: 0, label: '本轮更新完成，已处理 2 只。' },
      { status: 'success', done: 0, failed: 0, label: '本轮更新完成，无需逐股补取。' },
      { status: 'failed', done: 2, failed: 2, label: '本轮更新失败，已保留可用数据。' },
      { status: 'cancelled', done: 0, failed: 0, label: '更新已取消，已保存的数据保留。' },
    ]
    for (const [index, { label, ...result }] of outcomes.entries()) {
      run = { ...run, ...result }
      const next = { ...props, refreshSignal: index + 2 }
      runtime.render(workspace.MarketWorkspace, next, { runEffects: false })
      runtime.runPendingEffects()
      await new Promise((resolve) => setTimeout(resolve, 0))
      const after = collectElements(runtime.render(workspace.MarketWorkspace, next, { runEffects: false }))
      assert.equal(elementText(after.find((element) => element.props?.role === 'status')?.children), label)
      assert.equal(after.some((element) => element.type === 'progress'), false)
    }
  } finally {
    globalThis.fetch = original
    restoreGlobals()
  }
})

test('打开诊断先回读运行状态，结论里不再显示 Core PID', async () => {
  const restoreGlobals = stubBrowserGlobals()
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const status = {
    ...FAILED_STATUS,
    worker: {
      ...FAILED_STATUS.worker,
      phase: 'stopped',
      code: 'core-unresponsive',
      instanceId: 'core-1',
      pid: 9876,
      detail: 'Core 连续没有响应',
    },
  }
  const fetchStub = stubFetch((url) => {
    if (url.includes('/status')) return status
    if (url.includes('/market/status')) return { lastRun: null, pendingCount: 0 }
    if (url.includes('/pending')) return { items: [] }
    return {}
  })
  try {
    const props = { surface: 'main', host: {}, turnSignal: 0 }
    runtime.render(workspace.Workbench, props)
    await new Promise((resolve) => setTimeout(resolve, 30))
    const before = fetchStub.calls.filter((call) => call.url.includes('/status')).length
    let elements = openDiagnostics(runtime, workspace, props)
    await new Promise((resolve) => setTimeout(resolve, 30))
    const after = fetchStub.calls.filter((call) => call.url.includes('/status')).length
    assert.ok(after > before, '打开诊断会主动回读运行状态')

    elements = collectElements(runtime.render(workspace.Workbench, props, { runEffects: false }))
    const conclusion = elements.find((element) => element.props?.['aria-label'] === '结论')
    assert.ok(conclusion !== undefined)
    const conclusionText = elementText(conclusion)
    assert.equal(conclusionText.includes('pid 9876'), false, 'PID 不留在结论分组')
    const stop = elements.find((element) => (
      element.type === 'button' && elementText(element.children).trim() === '终止无响应的 Core'
    ))
    assert.ok(stop !== undefined, '结论里保留终止动作，不带 PID')
    const detail = elements.find((element) => element.type === 'details' && element.props?.className === 'ds-diagnostics-detail')
    assert.match(elementText(detail), /pid 9876/, 'PID 放进默认折叠的技术详情')
  } finally {
    fetchStub.restore()
    restoreGlobals()
  }
})

const defaultGroup = { groupId: 'g', name: '默认组', revision: 7, memberCount: 4, isDefault: true, createdAt: '' }

test('候选页提前加载观察组，冷启动共用在途请求，静默刷新失败仍能打开选组框', async () => {
  const restore = stubBrowserGlobals()
  Object.defineProperty(document, 'visibilityState', { value: 'visible' })
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let reads = 0
  const cache = new ObservationGroupCache(async () => {
    if (++reads > 1) throw Error('网络暂不可用')
    await gate
    return { groups: [defaultGroup], total: 1, nextStep: '' }
  })
  const candidate = candidateRow('A', '000001')
  const fetchStub = stubFetch(() => candidateQueue([candidate], { position: 1, revision: 1, viewedIds: ['A'] }))
  try {
    runtime.render(workspace.CandidateWorkspace, { active: true, surface: 'main', groupCache: cache })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(reads, 1)
    runtime.reset()
    const open = () => runtime.render(workspace.GroupPickerDialog, {
      mode: 'observe', candidate, currentGroups: [], groupCache: cache,
    })
    assert.match(elementText(open()), /正在读取观察组/)
    release()
    await new Promise(resolve => setImmediate(resolve))
    assert.match(elementText(open()), /默认组/)
    assert.equal(reads, 1)
    cache.warm()
    await new Promise(resolve => setImmediate(resolve))
    runtime.reset()
    assert.match(elementText(open()), /默认组/)
    assert.equal(reads, 2)
  } finally {
    release()
    fetchStub.restore()
    restore()
  }
})

test('观察组缓存合并读取，连续归类采用提交回执，早先的静默刷新不会倒退版本', async () => {
  let reads = 0
  let release!: () => void
  const slow = new Promise<void>(resolve => { release = resolve })
  const cache = new ObservationGroupCache(async () => {
    if (++reads === 2) await slow
    return { groups: [defaultGroup], total: 1, nextStep: '' }
  })
  cache.warm()
  await cache.refresh()
  assert.equal(reads, 1)
  const pending = cache.refresh()
  cache.observe([{ ...defaultGroup, revision: 8, memberCount: 5, starred: true }])
  cache.observe([{ ...defaultGroup, revision: 9, memberCount: 6 }])
  release()
  assert.deepEqual(await pending, [{ ...defaultGroup, revision: 9, memberCount: 6 }])
  assert.equal(reads, 2)
  cache.invalidate()
  assert.equal(cache.groups, null)
})

test('当前股票使用已有详情，加入、保留和移出直接可用，提交仍带打开时的候选与组版本', async () => {
  const runtime = createHookRuntime()
  const module = await buildWorkbenchModule(runtime.react, [
    "export { CandidateRowPanel } from './src/client/candidate-row-panel.tsx'",
    "export { GroupPickerDialog } from './src/client/observation-actions.tsx'",
  ]) as unknown as Record<'CandidateRowPanel' | 'GroupPickerDialog', (props: Record<string, unknown>) => unknown>
  const fetchStub = stubFetch(() => { throw Error('不应重新读取详情或组') })
  try {
    for (const mode of ['加入', '保留', '移出']) {
      const candidate = { ...candidateRow('A', '000001'), state: 'pending', revision: 3,
        observed: mode !== '加入', groups: mode === '加入' ? [] : [defaultGroup] }
      const groupCache = new ObservationGroupCache(async () => { throw Error('不应阻塞弹窗') })
      if (mode !== '移出') groupCache.groups = [defaultGroup]
      const commands: unknown[] = []
      runtime.reset()
      const anchor = { left: 20, top: 500, width: 80, bottom: 536 }
      const popup = runtime.render(module.CandidateRowPanel, {
        anchor, candidate, initialDetail: candidate, action: mode === '移出' ? 'leave' : 'observe', groupCache,
        onObservationSubmit: (command: { input: unknown }) => { commands.push(command.input); return true },
        onClose: () => undefined,
      }) as ElementLike
      assert.equal(popup.props?.anchor, anchor)
      assert.equal(popup.props?.label, mode + '观察')
      const panel = popup.children[0] as ElementLike
      assert.equal(panel.type, module.GroupPickerDialog)
      assert.equal(panel.props?.inline, true)
      runtime.reset()
      const render = () => runtime.render(module.GroupPickerDialog, panel.props!)
      assert.doesNotMatch(elementText(render()), /正在读取/)
      groupCache.groups = [{ ...defaultGroup, revision: 8 }]
      const nodes = collectElements(render())
      const submit = nodes.find(node => node.type === 'button' && elementText(node).startsWith('确认'))
      assert.equal(submit?.props?.disabled, false)
      ;(submit!.props!.onClick as () => void)()
      assert.deepEqual(commands, [{ candidateId: 'A', expectedRevision: 3,
        groupIds: ['g'], expectedGroups: [{ groupId: 'g', revision: 7 }] }])
    }
    assert.equal(fetchStub.calls.length, 0)
  } finally {
    fetchStub.restore()
  }
})

test('加入观察对话框的「取消」不把点击事件当作提示文案', async () => {
  const runtime = createHookRuntime()
  const module = await buildWorkbenchModule(runtime.react, [
    "export { GroupPickerDialog } from './src/client/observation-actions.tsx'",
  ]) as unknown as {
    GroupPickerDialog: (props: Record<string, unknown>) => unknown
  }
  const calls: unknown[][] = []
  const tree = runtime.render(module.GroupPickerDialog, {
    mode: 'observe',
    candidate: {
      candidateId: '600000.SH',
      securityId: '600000.SH',
      code: '600000',
      name: '浦发银行',
      revision: 1,
      state: 'pending',
      viewedAt: null,
    },
    currentGroups: [],
    onClose: (...args: unknown[]) => { calls.push(args) },
  }, { runEffects: false })
  const cancel = collectElements(tree).find((element) => (
    element.type === 'button' && elementText(element.children).trim() === '取消'
  ))
  assert.ok(cancel !== undefined, '对话框有「取消」按钮')
  const onClick = cancel.props?.onClick as ((event: unknown) => void) | undefined
  assert.equal(typeof onClick, 'function')
  onClick?.({ type: 'click', nativeEvent: {} })
  assert.deepEqual(calls, [[]], '取消只关闭对话框，不把事件对象交给提示文案')
})

test('批量结果关闭不把点击事件当回调参数', async () => {
  const runtime = createHookRuntime()
  const module = await buildWorkbenchModule(runtime.react, [
    "export { CandidateBatchResults } from './src/client/candidate-batch.tsx'",
  ]) as unknown as {
    CandidateBatchResults: (props: Record<string, unknown>) => unknown
  }
  const calls: unknown[][] = []
  const tree = runtime.render(module.CandidateBatchResults, {
    outcome: {
      requestId: 'req-1',
      action: 'skip',
      succeeded: 1,
      failed: 0,
      nextStep: '已处理 1 只。',
      results: [{
        candidateId: '600000.SH',
        code: '600000',
        name: '浦发银行',
        success: true,
        state: 'skipped',
        revision: 2,
        error: null,
      }],
    },
    busy: false,
    onRetry: () => undefined,
    onClose: (...args: unknown[]) => { calls.push(args) },
  }, { runEffects: false })
  const close = collectElements(tree).find((element) => (
    element.type === 'button' && elementText(element.children).trim() === '关闭结果'
  ))
  assert.ok(close !== undefined, '批量结果有「关闭结果」按钮')
  const onClick = close.props?.onClick as ((event: unknown) => void) | undefined
  assert.equal(typeof onClick, 'function')
  onClick?.({ type: 'click', nativeEvent: {} })
  assert.deepEqual(calls, [[]], '关闭结果不把事件对象传给关闭回调')
})


/** 插件更新只登记候选版本，运行中的 Core 可能仍是旧版本。 */
const SKEWED_STATUS = {
  plugin: { name: 'dailyscreen-dsh-plugin', version: '0.9.0-core.27' },
  ready: true,
  now: '2026-12-03T07:40:00.000Z',
  isolation: { hostPid: 4321, dshHome: 'C:/dsh', dataDir: 'C:/dsh/dailyscreen' },
  python: { executable: 'C:/python.exe', source: 'path', checks: [] },
  worker: { phase: 'ready', runVersion: '0.9.0-core.14-b', restartCount: 0, stderrTail: [] },
  protocol: 2,
  runtime: {
    hostVersion: '0.9.0-core.27',
    preparedVersion: '0.9.0-core.27',
    currentVersion: '0.9.0-core.14-b',
    launch: { version: '0.9.0-core.14-b', dir: 'C:/versions/0.9.0-core.14-b', python: 'C:/python.exe', mode: 'current' },
    versions: [
      {
        version: '0.9.0-core.14-b', ready: true, dir: 'C:/versions/0.9.0-core.14-b', python: 'C:/python.exe',
        schemaVersion: 28, protocols: [2], capabilities: ['read', 'execute', 'receipt', 'version-switch'], selected: true,
      },
      {
        version: '0.9.0-core.26', ready: true, dir: 'C:/versions/0.9.0-core.26', python: 'C:/python.exe',
        schemaVersion: 28, protocols: [2], capabilities: ['read', 'execute', 'receipt', 'version-switch'], selected: false,
      },
      {
        version: '0.9.0-core.27', ready: true, dir: 'C:/versions/0.9.0-core.27', python: 'C:/python.exe',
        schemaVersion: 28, protocols: [2], capabilities: ['read', 'execute', 'receipt', 'version-switch'], selected: false,
      },
    ],
    maintenance: null,
    shared: { marketAuto: true, confirmed: true, values: [true], decisionRequired: false, claims: [] },
    legacyLock: false,
    problem: null,
  },
}

test('本端准备版本与运行中的 Core 不同：诊断页红字说明，入口带角标', async () => {
  const restoreGlobals = stubBrowserGlobals()
  const fetchStub = stubFetch((url) => {
    if (url.includes('/status')) return SKEWED_STATUS
    if (url.includes('/market/status')) return { lastRun: null, pendingCount: 0 }
    if (url.includes('/pending')) return { items: [] }
    return {}
  })
  try {
    const runtime = createHookRuntime()
    const workspace = await buildWorkbenchModule(runtime.react)
    const props = { surface: 'main', host: {}, turnSignal: 0 }
    runtime.render(workspace.Workbench, props)
    await new Promise((resolve) => setTimeout(resolve, 30))
    const elements = openDiagnostics(runtime, workspace, props)
    const gap = elements.find((element) => (
      element.props?.role === 'status' && elementText(element.children).includes('版本偏差')
    ))
    assert.ok(gap !== undefined, '两个版本不同时结论组给出偏差说明')
    const gapText = elementText(gap.children)
    assert.match(gapText, /0\.9\.0-core\.14-b/, '说明里给出实际运行版本')
    assert.match(gapText, /0\.9\.0-core\.27/, '说明里给出本端准备版本')
    assert.match(gapText, /继续使用原版本/)
    assert.equal((gap.props?.style as { color?: string }).color, 'var(--ds-error)', '偏差说明用错误色显示')

    const core = elements.find((element) => element.props?.['aria-label'] === '运行中的 Core')
    assert.ok(core !== undefined)
    assert.match(elementText(core), /本端准备版本/, '运行中的 Core 组补齐本端准备版本')
    assert.match(elementText(core), /0\.9\.0-core\.27/)

    assert.ok(!elements.some(element => element.type === 'button' &&
      /切换到运行版本|回退上次自动升级/.test(elementText(element.children))))
    const detail = elements.find((element) => element.props?.className === 'ds-diagnostics-detail')
    assert.ok(detail !== undefined)
    assert.doesNotMatch(elementText(detail), /历史可切换版本|0\.9\.0-core\.26/, '技术详情不展示历史候选')

    const gear = elements.find(el => el.props?.className === 'ds-settings-trigger')
    assert.equal(gear?.props?.['aria-label'], '插件设置（运行版本与本端准备的不同）')
    assert.ok(collectElements(gear).some(el => el.props?.className === 'ds-settings-badge'))
    assert.ok(elements.some(el => el.props?.page === '运行与诊断' && el.props.versionGap))
  } finally {
    fetchStub.restore()
    restoreGlobals()
  }
})

test('自动升级后 Core 故障才提供上次版本回退，二次确认后提交', async () => {
  const restoreGlobals = stubBrowserGlobals()
  const failed = {
    ...SKEWED_STATUS,
    worker: { ...SKEWED_STATUS.worker, phase: 'failed', runVersion: '0.9.0-core.27' },
    runtime: { ...SKEWED_STATUS.runtime, currentVersion: '0.9.0-core.27', recoveryVersion: '0.9.0-core.26' },
  }
  const fetchStub = stubFetch(url => url.endsWith('/status') || url.endsWith('/maintenance/rollback')
    ? failed : { items: [] })
  try {
    const runtime = createHookRuntime()
    const workspace = await buildWorkbenchModule(runtime.react)
    const props = { surface: 'main', host: {}, turnSignal: 0 }
    runtime.render(workspace.Workbench, props)
    await new Promise(resolve => setTimeout(resolve, 30))
    openDiagnostics(runtime, workspace, props)
    await new Promise(resolve => setImmediate(resolve))
    const click = (label: string) => {
      const elements = collectElements(runtime.render(workspace.Workbench, props, { runEffects: false }))
      const button = elements.find(el => el.type === 'button' && elementText(el.children).trim() === label)
      assert.ok(button && !button.props?.disabled, label)
      ;(button.props?.onClick as () => void)()
    }
    const requests = () => fetchStub.calls.filter(call => call.url.includes('/maintenance/'))
    click('回退上次自动升级')
    assert.equal(requests().length, 0)
    click('确认回退到 0.9.0-core.26')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(requests().length, 1)
    assert.ok(requests()[0]?.url.endsWith('/maintenance/rollback'))
    assert.equal(requests()[0]?.body, JSON.stringify({ targetVersion: '0.9.0-core.26' }))
  } finally {
    fetchStub.restore()
    restoreGlobals()
  }
})

for (const active of ['0.9.0-core.27', '0.9.0-core.26', '0.9.0-core.28']) {
test(`运行版本 ${active} 与本端 .27 一致、内容相同或更新时不提示切换`, async () => {
  const restoreGlobals = stubBrowserGlobals()
  const aligned = {
    ...SKEWED_STATUS,
    worker: { ...SKEWED_STATUS.worker, runVersion: active },
    runtime: {
      ...SKEWED_STATUS.runtime,
      currentVersion: active,
      versions: SKEWED_STATUS.runtime.versions.map((entry) => ({
        ...entry,
        digest: active === '0.9.0-core.26' ? 'same' : entry.version,
        selected: entry.version === active,
      })),
    },
  }
  const fetchStub = stubFetch((url) => {
    if (url.includes('/status')) return aligned
    if (url.includes('/market/status')) return { lastRun: null, pendingCount: 0 }
    if (url.includes('/pending')) return { items: [] }
    return {}
  })
  try {
    const runtime = createHookRuntime()
    const workspace = await buildWorkbenchModule(runtime.react)
    const props = { surface: 'main', host: {}, turnSignal: 0 }
    runtime.render(workspace.Workbench, props)
    await new Promise((resolve) => setTimeout(resolve, 30))
    const elements = openDiagnostics(runtime, workspace, props)
    assert.equal(
      elements.some((element) => element.props?.role === 'status' && elementText(element.children).includes('版本偏差')),
      false,
      '版本一致时不出现偏差说明',
    )
    assert.equal(
      elements.some((element) => element.type === 'button' && elementText(element.children).includes('切换到运行版本')),
      false,
      '本端准备版本已在运行时，结论组不提供切换入口',
    )
    assert.equal(
      elements.some((element) => element.props?.className === 'ds-settings-badge'),
      false,
      '版本一致时入口没有角标',
    )
  } finally {
    fetchStub.restore()
    restoreGlobals()
  }
})
}

// --- 工单 03：两入口同步与读取链 ---

/** 候选行样本：A/B/C 代码升序，默认待决定、未查看。 */
function candidateRow(id: string, code: string): Record<string, unknown> {
  return {
    candidateId: id, securityId: id, code, exchange: 'SZ', name: `样本${id}`,
    observed: false, state: 'pending', firstSeenAt: '2026-12-13T01:00:00.000Z',
    lastActionAt: null, lastAction: null, viewedAt: null, viewed: false, revision: 1,
    firstSelectedOn: '2026-12-13', lastSelectedOn: '2026-12-13', selectionCount: 1, sourceCount: 1,
    close: 10, changePct: 1, quoteTradeDate: '2026-12-12',
  }
}

function candidateCounts(total: number, processed = 0): Record<string, unknown> {
  return {
    total, pending: total - processed, later: 0, observed: 0, dismissed: 0, cleared: 0,
    unprocessed: total - processed, processed, viewed: 0, pendingUnviewed: total - processed,
    pendingViewed: 0, progress: total === 0 ? 0 : processed / total, phase: 'current',
  }
}

/** 候选队列样本：`viewedIds` 按当前队列的查看标记，`current` 取第 `position` 只。 */
function candidateQueue(
  rows: readonly Record<string, unknown>[],
  options: { position: number; revision: number; viewedIds?: readonly string[]; offset?: number },
): Record<string, unknown> {
  const viewed = new Set(options.viewedIds ?? [])
  const items = rows.map((row) => ({ ...row, viewed: viewed.has(String(row.candidateId)) }))
  const current = items[options.position - 1] ?? null
  const counts = candidateCounts(rows.length)
  return {
    items,
    total: rows.length,
    queueTotal: rows.length,
    offset: options.offset ?? 0,
    limit: 100,
    initialized: true,
    filters: { states: [], observation: 'all', importDate: null, library: false, backlog: false },
    search: '',
    sort: { column: 'queue', direction: 'asc' },
    current: current === null ? null : {
      ...current, selections: [], sources: [], history: [], groupIds: [], groups: [],
      notes: [], noteTotal: 0, notesOffset: 0, notesLimit: 20, moreNotes: false,
      evidenceLimit: 20, evidenceOffset: 0, moreEvidence: false,
    },
    position: options.position,
    view: 'current',
    counts,
    summary: {
      queue: counts,
      backlog: { total: 0, pending: 0, later: 0, warn: false, threshold: 100, today: '2026-12-13' },
    },
    previousRound: null,
    currentRound: null,
    tail: null,
    nextRound: null,
    finished: false,
    hasPrevious: options.position > 1,
    hasNext: options.position < rows.length,
    inFilter: true,
    latestImportDate: '2026-12-13',
    latestImportTotal: rows.length,
    dates: ['2026-12-13'],
    navigationRevision: options.revision,
    selectionRevision: 0,
    selectionToken: `token-${options.revision}`,
    nextSecurityIds: [],
    nextStep: '',
  }
}

function candidateActionOutcome(
  row: Record<string, unknown>,
  queue: Record<string, unknown>,
): Record<string, unknown> {
  return {
    requestId: 'act-1',
    action: 'later',
    results: [{
      candidateId: row.candidateId, code: row.code, name: row.name, success: true,
      state: 'later', revision: 2, error: null,
    }],
    succeeded: 1,
    failed: 0,
    nextStep: '已记录。',
    advance: { kind: 'next' },
    queue,
  }
}

interface CandidateCardProps {
  candidate?: { candidateId?: string; viewed?: boolean }
  position?: number | null
  busy?: boolean
  navigationBusy?: boolean
  onAction?: (action: string) => void
  onNext?: () => void
  onPrevious?: () => void
  onReload?: () => void | Promise<void>
}

interface ObservationDetailProps {
  candidate?: { securityId?: string }
  onReload?: () => void | Promise<void>
  onBack?: () => void
}

/** 找到按钮并点击；用于反馈区的「用原请求重试」。 */
function clickButton(elements: readonly ElementLike[], text: string): boolean {
  const button = elements.find((element) => (
    element.type === 'button' && (elementText(element.children).includes(text) || element.props?.['aria-label'] === text)
  ))
  ;(button?.props?.onClick as (() => void) | undefined)?.()
  return button !== undefined
}

test('候选批量重试：跨页全选 502 只，501 项冲突只重试失败项并重新分包', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  const rows = Array.from({ length: 502 }, (_, i) => candidateRow(String(i), String(i).padStart(6, '0')))
  const frame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = () => 0
  type Item = { candidateId: string; expectedRevision: number }
  const batches: Item[][] = []
  const ids = new Set<string>()
  const stub = stubFetch(async (url, init) => {
    const query = new URL(url, 'http://test').searchParams
    if (url.includes('/candidates?')) {
      const offset = Number(query.get('offset'))
      const queue = candidateQueue(rows, { position: 1, revision: 1, viewedIds: ['0'], offset })
      return { ...queue, items: rows.slice(offset, offset + 100) }
    }
    if (url.includes('/candidate?')) return { ...rows[Number(query.get('candidateId'))], revision: 2 }
    if (!url.endsWith('/execute')) throw new Error(url)
    const { requestId, command } = JSON.parse(String(init?.body))
    ids.add(requestId)
    const items: Item[] = command.input.items
    batches.push(items)
    const results = items.map(({ candidateId, expectedRevision }) => ({
      candidateId, success: candidateId === '0' || expectedRevision === 2,
    }))
    const succeeded = results.filter((entry) => entry.success).length
    return { result: { requestId, action: 'clear', results, succeeded, failed: items.length - succeeded } }
  })
  const render = () => collectElements(runtime.render(workspace.CandidateWorkspace, { active: true, surface: 'main' }))
  const toolbar = () => render().find((node) => node.props?.onMode)?.props
  try {
    render()
    await tick()
    ;(toolbar()?.onMode as (mode: string) => void)('list')
    const list = render().find((node) => node.props?.onToggleAll)?.props
    ;(list?.onToggleAll as () => void)()
    await tick()
    assert.equal(toolbar()?.selectionCount, 502)
    ;(toolbar()?.onBatch as (action: string) => void)('clear')
    const dialog = render().find((node) => node.props?.onConfirm && node.props?.action === 'clear')
    ;(dialog?.props?.onConfirm as () => void)()
    await tick()
    assert.equal(toolbar()?.selectionCount, 501)
    const result = render().find((node) => node.props?.outcome && node.props?.onRetry)
    ;(result?.props?.onRetry as () => void)()
    await tick()
    assert.deepEqual(batches.map((batch) => batch.length), [500, 2, 500, 1])
    assert.deepEqual(batches.slice(2).flat(), rows.slice(1).map(({ candidateId }) => ({ candidateId, expectedRevision: 2 })))
    assert.equal(ids.size, 4)
    assert.equal(toolbar()?.selectionCount, 0)
  } finally {
    stub.restore()
    globalThis.requestAnimationFrame = frame
  }
})

test('候选：队尾单股决定自动换轮后清空旧勾选', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  const rows = [candidateRow('A', '000001'), candidateRow('B', '000002')]
  const frame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = () => 0
  const stub = stubFetch(async (url) => {
    if (url.includes('/candidates')) return candidateQueue(rows, { position: 2, revision: 1, viewedIds: ['B'] })
    if (url.endsWith('/execute')) {
      const queue = candidateQueue(rows.slice(0, 1), { position: 1, revision: 2 })
      return { result: { ...candidateActionOutcome(rows[1]!, { ...queue, selectionRevision: 2 }),
        action: 'dismiss', advance: { kind: 'round' } } }
    }
    throw new Error(url)
  })
  const render = () => collectElements(runtime.render(workspace.CandidateWorkspace, { active: true, surface: 'main' }))
  const toolbar = () => render().find((node) => node.props?.onMode)?.props
  try {
    render()
    await tick()
    ;(toolbar()?.onMode as (mode: string) => void)('list')
    const list = render().find((node) => node.props?.onToggleAll)?.props
    ;(list?.onToggle as (id: string, shift: boolean) => void)('A', false)
    assert.equal(toolbar()?.selectionCount, 1)
    ;(list?.onAction as (row: unknown, action: string) => void)(rows[1], 'dismiss')
    await tick()
    await tick()
    assert.equal(toolbar()?.selectionCount, 0)
  } finally {
    stub.restore()
    globalThis.requestAnimationFrame = frame
  }
})

test('候选完成页保留队列，可回看原位、返回结果并重新归类', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const row = candidateRow('A', '000001')
  let observed = false
  let finished = false
  const snapshot = () => ({
    ...candidateQueue([{ ...row, state: finished ? 'dismissed' : 'pending' }],
      { position: 1, revision: 0, viewedIds: ['A'] }),
    counts: { ...candidateCounts(1, Number(finished)), dismissed: Number(finished) },
    finished,
  })
  const stub = stubFetch(async (url, init) => {
    if (url.includes('/candidates')) return snapshot()
    const { command } = JSON.parse(String(init?.body))
    assert.equal(command.name, 'candidate.act')
    finished = command.input.action === 'dismiss'
    return { status: 'committed', result: {
      ...candidateActionOutcome(row, snapshot()), action: command.input.action,
      advance: { kind: finished ? 'done' : 'stay' },
    } }
  })
  const render = () => collectElements(runtime.render(workspace.CandidateWorkspace, {
    active: true, surface: 'main', onGoObservation: () => { observed = true },
  }))
  const card = () => render().find(node => node.type === workspace.CandidateDetailCard)?.props as CandidateCardProps
  const side = () => render().find(node => node.props?.items && node.props?.onOpen)?.props
  try {
    render()
    await tick()
    card().onAction?.('dismiss')
    await tick()
    assert.equal(card(), undefined)
    assert.equal(side()?.currentId, null)
    assert.ok(clickButton(render(), '查看自选观察'))
    assert.ok(observed)
    ;(side()?.onOpen as (id: string) => void)('A')
    assert.equal(card().candidate?.candidateId, 'A')
    assert.ok(clickButton(render(), '归类结果'))
    assert.equal(card(), undefined)
    ;(side()?.onOpen as (id: string) => void)('A')
    ;(card() as CandidateCardProps & { onReclassify: () => void }).onReclassify()
    await tick()
    assert.equal(finished, false)
    assert.equal(side()?.currentId, 'A')
    assert.equal(clickButton(render(), '归类结果'), false)
  } finally {
    stub.restore()
  }
})

test('候选：首次进入已完成队列的卡片页默认显示归类结果', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const row = candidateRow('A', '000001')
  let observed = false
  const calls: string[] = []
  const snapshot = () => ({
    ...candidateQueue([row], { position: 1, revision: 2 }),
    counts: { ...candidateCounts(1, 1), dismissed: 1 },
    finished: true,
  })
  const stub = stubFetch(async (url, init) => {
    if (url.includes('/candidates')) {
      calls.push('queue')
      return snapshot()
    }
    if (url.endsWith('/execute')) {
      calls.push(JSON.parse(String(init?.body)).command.name)
      throw new Error('已完成队列首次进入不应发送命令')
    }
    throw new Error(`未预期的请求：${url}`)
  })
  const resultSection = (nodes: readonly ElementLike[]) => nodes.some((node) => (
    node.type === 'section' && node.props?.['aria-label'] === '归类结果'
  ))
  const render = () => collectElements(runtime.render(workspace.CandidateWorkspace, {
    active: true, surface: 'main', onGoObservation: () => { observed = true },
  }))
  const side = () => render().find(node => node.props?.items && node.props?.onOpen)?.props
  const card = () => render().find(node => node.type === workspace.CandidateDetailCard)?.props as CandidateCardProps | undefined
  try {
    render()
    await tick()
    await tick()
    assert.equal(resultSection(render()), true, '已完成队列首次打开即显示归类完成页')
    assert.equal(card(), undefined, '默认结果页不先渲染当前候选详情')
    assert.equal(side()?.currentId, null, '完成页不把队列高亮为当前候选')
    assert.equal((side()?.items as unknown[]).length, 1, '左侧队列仍保留证券')
    runtime.runPendingEffects()
    await tick()
    await tick()
    assert.equal(calls.includes('candidate.view'), false, '默认展示完成页时不写查看标记')
    assert.equal(clickButton(render(), '查看自选观察'), true)
    assert.equal(observed, true)
    ;(side()?.onOpen as (id: string) => void)('A')
    const detail = render()
    assert.equal(resultSection(detail), false)
    assert.equal(card()?.candidate?.candidateId, 'A')
    assert.equal(clickButton(render(), '归类结果'), true)
    assert.equal(resultSection(render()), true, '回看后可返回归类结果页')
  } finally {
    stub.restore()
  }
})

test('候选单股决定：回执带已查看的下一只，不再重复读队列或发送查看命令', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  const rows = [candidateRow('A', '000001'), candidateRow('B', '000002'), candidateRow('C', '000006')]
  let revision = 0
  let position = 1
  const viewed = new Set<string>(['A'])
  const calls: string[] = []
  const stub = stubFetch(async (url, init) => {
    if (url.includes('/candidates')) {
      calls.push('queue')
      return candidateQueue(rows, { position, revision, viewedIds: [...viewed] })
    }
    if (url.endsWith('/execute')) {
      const { command } = JSON.parse(String(init?.body)) as { command: { name: string } }
      calls.push(command.name)
      if (command.name === 'candidate.act') {
        assert.equal(JSON.parse(String(init?.body)).command.input.markViewed, true)
        viewed.add('B')
        revision += 1
        position += 1
        return {
          status: 'committed',
          result: candidateActionOutcome(
            rows[0]!, candidateQueue(rows, { position, revision, viewedIds: [...viewed] }),
          ),
        }
      }
      if (command.name === 'candidate.view') {
        revision += 1
        viewed.add(String(rows[position - 1]!.candidateId))
        return {
          status: 'committed',
          result: candidateQueue(rows, { position, revision, viewedIds: [...viewed] }),
        }
      }
    }
    throw new Error(`未预期的请求：${url}`)
  })
  const render = () => {
    const nodes = collectElements(runtime.render(
      workspace.CandidateWorkspace,
      { active: true, surface: 'main', onGoImport: () => undefined },
    ))
    return {
      nodes,
      card: nodes.find((element) => element.type === workspace.CandidateDetailCard)?.props as
        CandidateCardProps | undefined,
    }
  }
  try {
    render()
    await tick()
    await tick()
    assert.equal(render().card?.candidate?.candidateId, 'A', '首次读取定位当前候选')
    const sideQueue = render().nodes.find(node => node.props?.['aria-label'] === '候选队列')
    assert.ok(sideQueue)
    assert.doesNotMatch(elementText(sideQueue), /已归类|待归类/)

    // 当前股票单股决定：Core 回执已含自动前进后的队列，界面直接采用。
    ;(render().card?.onAction as (action: string) => void)('later')
    await tick()
    await tick()
    const acted = render()
    assert.equal(acted.card?.candidate?.candidateId, 'B', '决定成功后进入下一只')
    assert.deepEqual(calls, ['queue', 'candidate.act'], '保存后不再重复读取候选队列')

    // 卡片收到已查看的下一只后，不应再补发 candidate.view。
    runtime.runPendingEffects()
    await tick()
    await tick()
    const marked = render()
    assert.ok(!calls.includes('candidate.view'), '单次归类不再额外写入查看标记')
    assert.equal(marked.card?.candidate?.viewed, true, '新当前候选标记已查看')
  } finally {
    stub.restore()
  }
})

test('候选：迟到的队列读取不覆盖另一入口已经推进的位置', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  const rows = [candidateRow('A', '000001'), candidateRow('B', '000002'), candidateRow('C', '000006')]
  let revision = 0
  let position = 1
  let releaseStale!: () => void
  const stale = new Promise<void>((resolve) => { releaseStale = resolve })
  let queueReads = 0
  const calls: string[] = []
  const stub = stubFetch(async (url, init) => {
    if (url.includes('/candidates')) {
      queueReads += 1
      calls.push(`queue:${queueReads}`)
      if (queueReads > 1) {
        // 另一入口已推进位置后才返回的旧读取：版本 0、位置 1。
        await stale
        return candidateQueue(rows, { position: 1, revision: 0, viewedIds: ['A'] })
      }
      return candidateQueue(rows, { position, revision, viewedIds: ['A'] })
    }
    if (url.endsWith('/execute')) {
      const { command } = JSON.parse(String(init?.body)) as { command: { name: string } }
      calls.push(command.name)
      assert.equal(command.name, 'candidate.navigate')
      revision = 1
      position = 2
      return {
        status: 'committed',
        result: candidateQueue(rows, { position, revision, viewedIds: ['A', 'B'] }),
      }
    }
    throw new Error(`未预期的请求：${url}`)
  })
  const render = () => collectElements(runtime.render(
    workspace.CandidateWorkspace,
    { active: true, surface: 'main', onGoImport: () => undefined },
  ))
  const card = (nodes: readonly ElementLike[]): CandidateCardProps | undefined => nodes.find(
    (element) => element.type === workspace.CandidateDetailCard,
  )?.props as CandidateCardProps | undefined
  try {
    render()
    await tick()
    await tick()
    assert.equal(card(render())?.candidate?.candidateId, 'A')

    // 一次界面回读在途（例如刷新后的事实读取），同时本入口前进一位。
    void (card(render())?.onReload as () => Promise<void>)()
    await tick()
    ;(card(render())?.onNext as () => void)()
    await tick()
    await tick()
    assert.equal(card(render())?.candidate?.candidateId, 'B', '本入口前进到 B')

    // 旧读取最后返回：不能把位置和当前候选拉回 A。
    releaseStale()
    await tick()
    await tick()
    const final = render()
    assert.equal(card(final)?.candidate?.candidateId, 'B', '迟到的旧读取不覆盖新位置')
    assert.equal(card(final)?.position, 2, '位置保持最新')
  } finally {
    stub.restore()
  }
})

test('候选：选组提交结果未知时关闭弹窗，按原请求核对观察结果且不重复写入', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const row = candidateRow('A', '000001')
  const command = {
    name: 'observation.observe', requestId: 'observe-1',
    input: { candidateId: 'A', expectedRevision: 1, groupIds: ['g1'], expectedGroups: [{ groupId: 'g1', revision: 1 }] },
  }
  const stub = stubFetch(url => {
    if (url.includes('/candidates')) return candidateQueue([row], { position: 1, revision: 0, viewedIds: ['A'] })
    if (url.endsWith('/execute')) throw new Error('提交后断链')
    if (url.endsWith(`/receipt?requestId=${command.requestId}`)) {
      return { receipt: { requestId: command.requestId }, result: { nextStep: '已加入观察。' } }
    }
    throw new Error(`未预期的请求：${url}`)
  })
  const render = () => collectElements(runtime.render(workspace.CandidateWorkspace, { active: true, surface: 'main' }))
  const picker = (nodes: ElementLike[]) => nodes.find(node => node.props?.onObservationSubmit)
  try {
    render()
    await tick()
    const card = render().find(node => node.type === workspace.CandidateDetailCard)
    ;(card?.props as CandidateCardProps).onAction!('observe')
    const submit = picker(render())?.props?.onObservationSubmit as (command: unknown) => Promise<boolean>
    await submit(command)
    const pending = render()
    assert.equal(picker(pending), undefined, '选组弹窗不能挡住核对入口')
    const retry = pending.find(node => node.type === 'button' && elementText(node.children) === '核对观察结果')
    assert.equal(retry?.props?.disabled, false)
    ;(retry?.props?.onClick as () => void)()
    await tick()
    const writes = stub.calls.filter(call => call.url.endsWith('/execute'))
    assert.equal(writes.length, 1, '已有回执时不重复提交')
    assert.equal(JSON.parse(writes[0]!.body!).requestId, command.requestId)
    assert.equal(stub.calls.filter(call => call.url.includes('/receipt?')).length, 1)
    assert.ok(render().some(node => node.props?.role === 'status' && elementText(node.children).includes('已加入观察')))
  } finally {
    stub.restore()
  }
})

test('候选：保存成功而回执未知时，重试读旧快照并按最新事实回位', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  const rows = [candidateRow('A', '000001'), candidateRow('B', '000002'), candidateRow('C', '000006')]
  let actRequestId = ''
  let failAct = true
  let queueReads = 0
  const calls: string[] = []
  const stub = stubFetch(async (url, init) => {
    if (url.includes('/candidates')) {
      queueReads += 1
      calls.push(`queue:${queueReads}`)
      // 首次读取位置 1；重试核对后的最新事实已被另一入口推进到位置 3。
      return queueReads === 1
        ? candidateQueue(rows, { position: 1, revision: 0, viewedIds: ['A'] })
        : candidateQueue(rows, { position: 3, revision: 2, viewedIds: ['A', 'B'] })
    }
    if (url.includes('/receipt')) {
      calls.push('receipt')
      return {
        receipt: { requestId: actRequestId },
        // 提交当时的快照：位置 2、版本 1。
        result: candidateActionOutcome(
          rows[0]!, candidateQueue(rows, { position: 2, revision: 1, viewedIds: ['A', 'B'] }),
        ),
      }
    }
    if (url.endsWith('/execute')) {
      const body = JSON.parse(String(init?.body)) as { requestId: string; command: { name: string } }
      calls.push(body.command.name)
      actRequestId = body.requestId
      if (failAct) {
        failAct = false
        throw new Error('连接在应答前断开')
      }
      throw new Error('保存结果未知时不得换身份重发')
    }
    throw new Error(`未预期的请求：${url}`)
  })
  const render = () => collectElements(runtime.render(
    workspace.CandidateWorkspace,
    { active: true, surface: 'main', onGoImport: () => undefined },
  ))
  const card = (nodes: readonly ElementLike[]): CandidateCardProps | undefined => nodes.find(
    (element) => element.type === workspace.CandidateDetailCard,
  )?.props as CandidateCardProps | undefined
  try {
    render()
    await tick()
    await tick()
    ;(card(render())?.onAction as (action: string) => void)('later')
    await tick()
    await tick()
    // 结果未知：保留原请求身份，界面不谎称已经保存。
    const pending = render()
    assert.ok(pending.some((element) => (
      element.props?.role === 'alert' && elementText(element.children).includes('归类结果待确认')
    )), '断链后提示结果待确认')
    const close = pending.find(node => node.props?.['aria-label'] === '关闭候选提示')
    ;(close?.props?.onClick as () => void)()
    const collapsed = render()
    assert.equal(collapsed.some(node => node.props?.['aria-label'] === '候选操作状态'), false)
    assert.equal(card(collapsed)?.busy, true, '收起提示不能解除待核对写锁')
    assert.equal(clickButton(collapsed, '待核对'), true)
    assert.equal(clickButton(render(), '用原请求重试'), true, '重新展开后保留原请求核对入口')

    await tick()
    await tick()
    await tick()
    const reconciled = render()
    assert.equal(calls.filter((call) => call === 'candidate.act').length, 1, '重试不换身份重发写入')
    assert.equal(queueReads, 2, '回执重放后按最新事实读一次队列')
    assert.equal(card(reconciled)?.candidate?.candidateId, 'C', '显示最新位置，而不是回执里的旧快照')
    assert.equal(card(reconciled)?.position, 3)
    assert.ok(reconciled.some((element) => (
      element.props?.role === 'status' && elementText(element.children).includes('已保存')
    )), '界面仍明确说明决定已保存')
    assert.equal(reconciled.some((element) => (
      element.type === 'button' && elementText(element.children).includes('用原请求重试')
    )), false, '核对完成后不再保留待确认入口')
  } finally {
    stub.restore()
  }
})

test('候选：决定已保存但队列读取失败时，分别说明已保存与跳转未确认', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  const rows = [candidateRow('A', '000001'), candidateRow('B', '000002'), candidateRow('C', '000006')]
  let queueReads = 0
  const stub = stubFetch(async (url, init) => {
    if (url.includes('/candidates')) {
      queueReads += 1
      if (queueReads > 1) throw new Error('队列读取失败（注入）')
      return candidateQueue(rows, { position: 1, revision: 0, viewedIds: ['A'] })
    }
    if (url.includes('/receipt')) {
      return {
        receipt: { requestId: 'saved' },
        result: candidateActionOutcome(
          rows[0]!, candidateQueue(rows, { position: 2, revision: 1, viewedIds: ['A', 'B'] }),
        ),
      }
    }
    if (url.endsWith('/execute')) {
      throw new Error('连接在应答前断开')
    }
    throw new Error(`未预期的请求：${url}`)
  })
  const render = () => collectElements(runtime.render(
    workspace.CandidateWorkspace,
    { active: true, surface: 'main', onGoImport: () => undefined },
  ))
  try {
    render()
    await tick()
    await tick()
    const card = render().find((element) => element.type === workspace.CandidateDetailCard)?.props as
      CandidateCardProps | undefined
    ;(card?.onAction as (action: string) => void)('later')
    await tick()
    await tick()
    clickButton(render(), '用原请求重试')
    await tick()
    await tick()
    await tick()
    const elements = render()
    assert.ok(elements.some((element) => (
      element.props?.role === 'status' && elementText(element.children).includes('已保存')
    )), '业务结果明确为已保存')
    assert.ok(elements.some((element) => (
      element.props?.role === 'alert' && elementText(element.children).includes('读取最新候选队列失败')
    )), '跳转回读失败单独说明，不把已保存说成失败')
  } finally {
    stub.restore()
  }
})

test('候选侧栏：换股取代慢翻页后解除加载，连续点选按最新位置版本处理最后一只', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const rows = Array.from({ length: 101 }, (_, i) => candidateRow(String(i), String(i).padStart(6, '0')))
  const tick = () => new Promise(resolve => setImmediate(resolve))
  let releasePage!: () => void
  let releasePick!: () => void
  const page = new Promise<void>(resolve => { releasePage = resolve })
  const pick = new Promise<void>(resolve => { releasePick = resolve })
  const commands: Array<[string, number]> = []
  const stub = stubFetch(async (url, init) => {
    if (url.includes('/candidates')) {
      if (url.includes('offset=100')) await page
      return candidateQueue(rows, { position: 1, revision: 0 })
    }
    const { command } = JSON.parse(String(init?.body))
    const id = command.input.candidateId ?? '1'
    commands.push([id, command.input.expectedRevision])
    if (id === '2') await pick
    return { status: 'committed', result: candidateQueue(rows, {
      position: Number(id) + 1, revision: commands.length, viewedIds: [id],
    }) }
  })
  const render = () => collectElements(runtime.render(workspace.CandidateWorkspace, { active: true, surface: 'main' }))
  const side = () => render().find(node => node.props?.pendingId !== undefined && node.props?.onOpen)?.props
  const open = (id: string) => (side()?.onOpen as (id: string) => void)(id)
  try {
    render()
    await tick()
    assert.ok(clickButton(render(), '候选下一页'))
    assert.equal(side()?.disabled, true)
    const card = render().find(node => node.type === workspace.CandidateDetailCard)
    ;(card?.props?.onNext as () => void)()
    await tick()
    releasePage()
    await tick()
    assert.equal(side()?.disabled, false)
    assert.equal(side()?.currentId, '1')
    open('2')
    assert.equal(side()?.disabled, false)
    open('3')
    open('4')
    assert.equal(side()?.pendingId, '4')
    assert.deepEqual(commands, [['1', 0], ['2', 1]])
    releasePick()
    await tick()
    assert.deepEqual(commands, [['1', 0], ['2', 1], ['4', 2]])
    assert.equal(side()?.currentId, '4')
    assert.equal(side()?.pendingId, null)
  } finally {
    releasePage()
    releasePick()
    stub.restore()
  }
})

test('候选：回执未知待核对时，其它导航与决定入口都不能绕过写锁或抹掉核对入口', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  const rows = [candidateRow('A', '000001'), candidateRow('B', '000002'), candidateRow('C', '000006')]
  const executes: string[] = []
  let queueReads = 0
  const stub = stubFetch(async (url, init) => {
    if (url.includes('/candidates')) {
      queueReads += 1
      return candidateQueue(rows, { position: 2, revision: 0, viewedIds: ['A', 'B'] })
    }
    if (url.endsWith('/execute')) {
      const { command } = JSON.parse(String(init?.body)) as { command: { name: string } }
      executes.push(command.name)
      // 模拟结果未知：服务端可能已经推进，但回执没有回到页面。
      throw new Error('连接在应答前断开')
    }
    throw new Error(`未预期的请求：${url}`)
  })
  const render = () => collectElements(runtime.render(
    workspace.CandidateWorkspace,
    { active: true, surface: 'main', onGoImport: () => undefined },
  ))
  const card = (nodes: readonly ElementLike[]): CandidateCardProps | undefined => nodes.find(
    (element) => element.type === workspace.CandidateDetailCard,
  )?.props as CandidateCardProps | undefined
  try {
    render()
    await tick()
    await tick()
    ;(card(render())?.onNext as () => void)()
    await tick()
    await tick()
    const pending = render()
    assert.deepEqual(executes, ['candidate.navigate'], '只发出首次导航')
    assert.ok(pending.some((element) => (element.props?.role === 'alert') &&
      elementText(element.children).includes('没有拿到确定结果')), '显示结果未知与核对入口')
    assert.equal(card(pending)?.busy, true, '待核对命令让整张卡片进入禁用态')
    assert.equal(card(pending)?.navigationBusy, false, '导航指令的等待态不再以整页 navigationBusy 提交')

    // 即使从其它入口调用处理器，也不得开新命令或覆盖当前待核对命令。
    ;(card(pending)?.onNext as () => void)()
    ;(card(pending)?.onPrevious as () => void)()
    ;(card(pending)?.onAction as (action: string) => void)('later')
    await tick()
    await tick()
    assert.deepEqual(executes, ['candidate.navigate'], '二次导航、回退与交错决定都没有发出新写入')
    const kept = render()
    assert.ok(kept.some((element) => (element.props?.role === 'alert') &&
      elementText(element.children).includes('没有拿到确定结果')), '待核对入口保持到用户核对或重试')
    assert.equal(executes.length, 1)
  } finally {
    stub.restore()
  }
})

test('观察：右栏调整观察关系直接显示工作表的全部组，不等待重复请求', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const groups = ['默认观察组', '其他组'].map((name, i) => ({ groupId: String(i), name, revision: 2, memberCount: 1 }))
  const stock = { securityId: '000001.SZ', name: '平安银行', groupIds: ['0'] }
  const stub = stubFetch(url => {
    if (url.includes('/observation/security?')) return { ...stock, groups: [groups[0]], exchange: 'SZ', notes: [] }
    if (url.includes('/observation/groups?')) return { groups, total: groups.length }
    return {
      groups, groupTotal: groups.length, total: 1, filteredTotal: 1, stocks: [stock], offset: 0, limit: 50,
      state: { groupId: null, sort: 'joined', currentSecurityId: stock.securityId }, navigationRevision: 1,
    }
  })
  try {
    const render = () => runtime.render(workspace.ObservationWorkspace, { active: true })
    render()
    await new Promise(resolve => setImmediate(resolve))
    const card = collectElements(render()).find(node => node.type === workspace.SecurityDetailCard)!
    runtime.reset()
    const editor = collectElements(runtime.render(workspace.SecurityDetailCard, card.props!))
      .find(node => node.type === workspace.ObservationGroupEditor)!
    runtime.reset()
    const open = () => collectElements(runtime.render(workspace.ObservationGroupEditor, editor.props!))
    ;(open().find(node => node.type === 'button')!.props!.onClick as Function)({ currentTarget: {} })
    const picker = open().find(node => node.type === workspace.GroupPickerDialog)!
    runtime.reset()
    const tree = runtime.render(workspace.GroupPickerDialog, picker.props!)
    assert.equal(stub.calls.filter(call => call.url.includes('/observation/groups?')).length, 0)
    assert.match(elementText(tree), /其他组/)
    assert.deepEqual(collectElements(tree).filter(node => node.props?.type === 'checkbox').map(node => node.props?.checked), [true, false])

    // 详情已有工作表快照未收录的组，必须重新读取，不能隐藏已勾选的归属。
    runtime.reset()
    const stale = runtime.render(workspace.GroupPickerDialog, { ...picker.props, availableGroups: groups.slice(1) })
    assert.match(elementText(stale), /正在读取观察组/)
    assert.equal(stub.calls.filter(call => call.url.includes('/observation/groups?')).length, 1)
  } finally {
    stub.restore()
  }
})

test('观察：先点股再切组时等焦点写入落定，用最新版本提交切组', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  const a = { securityId: '000001.SZ', name: '平安银行', groupIds: ['default', 'other'] }
  const b = { securityId: '600000.SH', name: '浦发银行', groupIds: ['default', 'other'] }
  const frame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = () => 0
  let revision = 0
  let scope: string | null = null
  let current = a.securityId
  let releaseFocus!: () => void
  const focusGate = new Promise<void>((resolve) => { releaseFocus = resolve })
  const writes: Array<{ name: string; input: Record<string, unknown> }> = []
  const stub = stubFetch(async (url, init) => {
    if (url.endsWith('/execute')) {
      const { command } = JSON.parse(String(init?.body)) as {
        command: { name: string; input: Record<string, unknown> }
      }
      writes.push({ name: command.name, input: command.input })
      if (command.name === 'observation.focus') {
        // 服务端先提交（版本已推进），但回执较慢才回到页面。
        revision += 1
        current = String(command.input.securityId)
        const committedRevision = revision
        await focusGate
        return {
          result: {
            state: { groupId: scope, sort: 'joined', currentSecurityId: current },
            navigationRevision: committedRevision,
            focusedSecurityId: current,
          },
        }
      }
      if (command.name === 'observation.update') {
        assert.equal(command.input.expectedRevision, revision, '切组必须使用焦点写入后的最新版本')
        revision += 1
        scope = (command.input.groupId as string | null) ?? null
        return {
          result: {
            state: { groupId: scope, sort: 'joined', currentSecurityId: current },
            navigationRevision: revision,
          },
        }
      }
      throw new Error(`未预期的命令：${command.name}`)
    }
    if (url.includes('/observation/security?')) {
      const securityId = new URL(url, 'http://test').searchParams.get('securityId')!
      const stock = [a, b].find((entry) => entry.securityId === securityId)!
      return { ...stock, exchange: 'SZ', notes: [] }
    }
    return {
      groups: [
        { groupId: 'default', name: '默认观察组', memberCount: 2, revision: 0 },
        { groupId: 'other', name: '其他组', memberCount: 2, revision: 0 },
      ],
      total: 2, filteredTotal: 2, stocks: [a, b], offset: 0, limit: 50,
      state: { groupId: scope, sort: 'joined', currentSecurityId: current },
      navigationRevision: revision,
      groupTotal: 2,
    }
  })
  const render = () => collectElements(runtime.render(
    workspace.ObservationWorkspace,
    { active: true, onOpenMonitoringReview: () => undefined },
  ))
  const members = (nodes: readonly ElementLike[]) => nodes.find(
    (node) => Array.isArray(node.props?.stocks) && typeof node.props?.onStock === 'function',
  )?.props
  try {
    render()
    await tick()
    await tick()
    ;(members(render())?.onStock as (securityId: string) => void)(b.securityId)
    await tick()
    // 焦点回执仍被延迟，此时点击切组。
    const chip = render().find((element) => element.props?.className === 'ds-observation-group-select' &&
      elementText(element.children).includes('其他组'))
    assert.ok(chip?.props?.onClick !== undefined)
    ;(chip?.props?.onClick as () => void)()
    await tick()
    await tick()
    assert.deepEqual(writes.map(write => write.name), ['observation.focus'], '焦点未落定前不发切组写入')
    releaseFocus()
    await tick()
    await tick()
    await tick()
    assert.deepEqual(writes.map(write => write.name), ['observation.focus', 'observation.update'], '焦点落定后只提交一次切组')
    assert.equal(writes[1]?.input.groupId, 'other')
    assert.equal(writes[1]?.input.expectedRevision, 1)
    const final = render()
    const selected = final.filter((element) => element.props?.className === 'ds-observation-group-select' &&
      element.props?.['aria-current'] === true)
    assert.equal(elementText(selected[0]?.children ?? []).includes('其他组'), true, '最终选中用户点击的组')
    assert.equal(final.some((element) => (element.props?.role === 'alert') &&
      elementText(element.children).includes('观察浏览位置已变化')), false, '不出现版本过期错误')
  } finally {
    releaseFocus()
    stub.restore()
    globalThis.requestAnimationFrame = frame
  }
})

test('观察：迟到的列表读取不把当前证券换回旧目标', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  const a = { securityId: '000001.SZ', name: '平安银行', groupIds: ['default'] }
  const b = { securityId: '600000.SH', name: '浦发银行', groupIds: ['default'] }
  let revision = 0
  let current = a.securityId
  let releaseStale!: () => void
  const stale = new Promise<void>((resolve) => { releaseStale = resolve })
  let viewReads = 0
  // 返回列表会安排一次滚动恢复；Node 里没有 requestAnimationFrame，直接执行回调。
  const frame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    callback(0)
    return 0
  }) as typeof requestAnimationFrame
  const stub = stubFetch(async (url, init) => {
    if (url.endsWith('/execute')) {
      const { command } = JSON.parse(String(init?.body)) as {
        command: { name: string; input: { securityId?: string; groupId?: string | null } }
      }
      if (command.name === 'observation.focus') {
        current = command.input.securityId!
        revision += 1
        return {
          result: {
            state: { groupId: null, sort: 'joined', currentSecurityId: current },
            navigationRevision: revision,
            focusedSecurityId: current,
          },
        }
      }
      revision += 1
      return {
        result: {
          state: { groupId: command.input.groupId ?? null, sort: 'joined', currentSecurityId: current },
          navigationRevision: revision,
        },
      }
    }
    if (url.includes('/observation/security?')) {
      const securityId = new URL(url, 'http://test').searchParams.get('securityId')
      const stock = [a, b].find((entry) => entry.securityId === securityId)!
      return { ...stock, exchange: 'SZ', notes: [] }
    }
    viewReads += 1
    // 第二读取是迟到的旧视图：点选 B 期间返回，证券与版本都停留在 A。
    if (viewReads > 1) await stale
    return {
      groups: [{ groupId: 'default', name: '默认观察组', memberCount: 2 }],
      total: 2, filteredTotal: 2, stocks: [a, b], offset: 0, limit: 50,
      state: {
        groupId: null, sort: 'joined',
        currentSecurityId: viewReads > 1 ? a.securityId : current,
      },
      navigationRevision: viewReads > 1 ? 1 : revision,
      groupTotal: 1,
    }
  })
  const render = () => {
    const nodes = collectElements(runtime.render(
      workspace.ObservationWorkspace,
      { active: true, onOpenMonitoringReview: () => undefined },
    ))
    return {
      members: nodes.find((node) => Array.isArray(node.props?.stocks) && typeof node.props?.onStock === 'function')?.props,
      detail: nodes.find((node) => node.props?.candidate)?.props as ObservationDetailProps | undefined,
      candidate: (nodes.find((node) => node.props?.candidate)?.props as ObservationDetailProps | undefined)?.candidate,
    }
  }
  try {
    render()
    await tick()
    await tick()
    assert.equal(render().members?.selectedId, a.securityId, '首次进入定位记住的证券')
    // 窄栏先点开 A 的详情，再发起一次回读并让它停在响应前。
    ;(render().members?.onStock as (securityId: string) => void)(a.securityId)
    await tick()
    await tick()
    assert.equal(render().candidate?.securityId, a.securityId, '详情先展示 A')
    void (render().detail?.onReload as () => void)()
    await tick()
    // 返回列表（窄栏列表与详情互斥）再点选 B；旧读取仍在途。
    ;(render().detail?.onBack as () => void)()
    ;(render().members?.onStock as (securityId: string) => void)(b.securityId)
    await tick()
    await tick()
    releaseStale()
    await tick()
    await tick()
    const final = render()
    assert.equal(final.candidate?.securityId, b.securityId, '迟到响应不把当前证券换回 A')
  } finally {
    stub.restore()
    globalThis.requestAnimationFrame = frame
  }
})

test('观察：另一入口切换范围后，焦点回执触发整体回读而不是旧列表配新范围', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  const a = { securityId: '000001.SZ', name: '平安银行', groupIds: ['default', 'other'] }
  const b = { securityId: '600000.SH', name: '浦发银行', groupIds: ['default', 'other'] }
  const frame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = () => 0
  let release!: () => void
  const delayed = new Promise<void>((resolve) => { release = resolve })
  const clicks: string[] = []
  let revision = 0
  let scope: string | null = null
  let viewReads = 0
  const stub = stubFetch(async (url, init) => {
    if (url.endsWith('/execute')) {
      // 另一入口已经切到「其他组」；本入口点选时的回执带回该范围与位置。
      clicks.push(JSON.parse(String(init?.body)).command.input.securityId)
      revision += 1
      scope = 'other'
      return {
        result: {
          state: { groupId: 'other', sort: 'joined', currentSecurityId: clicks.at(-1) },
          navigationRevision: revision,
        },
      }
    }
    if (url.includes('/observation/security?')) {
      const securityId = new URL(url, 'http://test').searchParams.get('securityId')!
      const stock = [a, b].find((entry) => entry.securityId === securityId)!
      return { ...stock, exchange: 'SZ', notes: [] }
    }
    viewReads += 1
    const snapshot = clicks.at(-1) ?? a.securityId
    const version = revision
    if (viewReads === 2) await delayed
    return {
      groups: [
        { groupId: 'default', name: '默认观察组', memberCount: 2 },
        { groupId: 'other', name: '其他组', memberCount: 2 },
      ],
      total: 2, filteredTotal: 2, stocks: [a, b], offset: 0, limit: 50,
      state: {
        groupId: scope, sort: 'joined',
        currentSecurityId: snapshot,
      },
      navigationRevision: version,
      groupTotal: 2,
    }
  })
  const render = () => collectElements(runtime.render(
    workspace.ObservationWorkspace,
    { active: true, onOpenMonitoringReview: () => undefined },
  ))
  const members = () => render().find(
    (node) => Array.isArray(node.props?.stocks) && typeof node.props?.onStock === 'function',
  )?.props
  try {
    render()
    await tick()
    await tick()
    ;(members()?.onStock as (securityId: string) => void)(b.securityId)
    await tick()
    await tick()
    await tick()
    assert.equal(viewReads, 2, '范围不一致时整体回读一次，而不是把新 state 合进旧列表')
    const card = render().find((node) => node.props?.candidate)?.props as ObservationDetailProps
    card.onBack!()
    ;(members()?.onStock as (securityId: string) => void)(a.securityId)
    await tick()
    release()
    await tick()
    await tick()
    assert.deepEqual(clicks, [b.securityId, a.securityId], '跨组回读期间再次点选也要保存')
    const elements = render()
    const chips = elements.filter((element) => element.props?.className === 'ds-observation-group-select')
    const other = chips.find((chip) => elementText(chip.children).includes('其他组'))
    assert.equal(other?.props?.['aria-current'], true, '回读后选中服务端的当前范围')
    const detail = elements.find((element) => element.props?.candidate)?.props?.candidate as
      { securityId?: string } | undefined
    assert.equal(detail?.securityId, a.securityId, '详情与最终选择一致')
  } finally {
    release()
    globalThis.requestAnimationFrame = frame
    stub.restore()
  }
})

test('观察：点选立即发起详情读取，不等待详情组件挂载', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  const a = { securityId: '000001.SZ', name: '平安银行', groupIds: ['default'] }
  const b = { securityId: '600000.SH', name: '浦发银行', groupIds: ['default'] }
  let revision = 0
  const detailReads: string[] = []
  const stub = stubFetch(async (url, init) => {
    if (url.endsWith('/execute')) {
      const { command } = JSON.parse(String(init?.body)) as { command: { input: { securityId?: string } } }
      revision += 1
      return {
        result: {
          state: { groupId: null, sort: 'joined', currentSecurityId: command.input.securityId },
          navigationRevision: revision,
        },
      }
    }
    if (url.includes('/observation/security?')) {
      const securityId = new URL(url, 'http://test').searchParams.get('securityId')!
      detailReads.push(securityId)
      const stock = [a, b].find((entry) => entry.securityId === securityId)!
      return { ...stock, exchange: 'SZ', notes: [] }
    }
    return {
      groups: [{ groupId: 'default', name: '默认观察组', memberCount: 2 }],
      total: 2, filteredTotal: 2, stocks: [a, b], offset: 0, limit: 50,
      state: { groupId: null, sort: 'joined', currentSecurityId: a.securityId },
      navigationRevision: revision,
      groupTotal: 1,
    }
  })
  const render = () => {
    const nodes = collectElements(runtime.render(
      workspace.ObservationWorkspace,
      { active: true, onOpenMonitoringReview: () => undefined },
    ))
    return nodes.find((node) => Array.isArray(node.props?.stocks) && typeof node.props?.onStock === 'function')?.props
  }
  try {
    render()
    await tick()
    await tick()
    detailReads.length = 0
    const click = render()?.onStock as (securityId: string) => void
    click(b.securityId)
    // 不等待任何帧：点选同步发起详情读取与位置保存。
    assert.deepEqual(detailReads, [b.securityId], '点选后立即读取详情，不依赖组件挂载')
    // 同一只证券在途时再点一次：合并到同一次详情读取。
    click(b.securityId)
    assert.deepEqual(detailReads, [b.securityId], '同一证券的在途详情读取被合并')
  } finally {
    stub.restore()
  }
})

test('观察：点选同步发起行情首屏读取，同一请求在途时合并', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  const a = { securityId: '000001.SZ', name: '平安银行', groupIds: ['default'] }
  const b = { securityId: '600000.SH', name: '浦发银行', groupIds: ['default'] }
  let revision = 0
  const seriesReads: string[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const pages = new workspace.ChartPages(async (id: string) => {
    seriesReads.push(id)
    await gate
    return {
      securityId: id, period: 'day', adjust: 'qfq', available: true, bars: [{ date: '2026-11-12' }],
      seriesVersion: 1, firstDate: '2026-11-10', latestDate: '2026-11-13',
    }
  })
  workspace.ChartScope._current = pages
  const stub = stubFetch(async (url, init) => {
    if (url.endsWith('/execute')) {
      const { command } = JSON.parse(String(init?.body)) as { command: { input: { securityId?: string } } }
      revision += 1
      return {
        result: {
          state: { groupId: null, sort: 'joined', currentSecurityId: command.input.securityId },
          navigationRevision: revision,
        },
      }
    }
    if (url.includes('/observation/security?')) {
      const securityId = new URL(url, 'http://test').searchParams.get('securityId')!
      const stock = [a, b].find((entry) => entry.securityId === securityId)!
      return { ...stock, exchange: 'SZ', notes: [] }
    }
    return {
      groups: [{ groupId: 'default', name: '默认观察组', memberCount: 2 }],
      total: 2, filteredTotal: 2, stocks: [a, b], offset: 0, limit: 50,
      state: { groupId: null, sort: 'joined', currentSecurityId: a.securityId },
      navigationRevision: revision,
      groupTotal: 1,
    }
  })
  const render = () => collectElements(runtime.render(
    workspace.ObservationWorkspace,
    { active: true, onOpenMonitoringReview: () => undefined },
  ))
  const members = () => render().find(
    (node) => Array.isArray(node.props?.stocks) && typeof node.props?.onStock === 'function',
  )?.props
  try {
    render()
    await tick()
    await tick()
    seriesReads.length = 0
    const click = members()?.onStock as (securityId: string) => void
    click(b.securityId)
    assert.deepEqual(seriesReads, [b.securityId], '点选同步读取行情首屏，不等待详情组件挂载')
    // 首屏仍在途时再点同一只：复用同一在途请求，不重复读取。
    click(b.securityId)
    assert.deepEqual(seriesReads, [b.securityId], '同一证券的在途首屏读取被合并')
    release()
    await tick()
    await tick()
  } finally {
    stub.restore()
    workspace.ChartScope._current = undefined
  }
})

test('观察：详情读取失败时不展示详情卡，不留下孤立行情', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  const a = { securityId: '000001.SZ', name: '平安银行', groupIds: ['default'] }
  const b = { securityId: '600000.SH', name: '浦发银行', groupIds: ['default'] }
  let revision = 0
  const stub = stubFetch(async (url, init) => {
    if (url.endsWith('/execute')) {
      const { command } = JSON.parse(String(init?.body)) as { command: { input: { securityId?: string } } }
      revision += 1
      return {
        result: {
          state: { groupId: null, sort: 'joined', currentSecurityId: command.input.securityId },
          navigationRevision: revision,
        },
      }
    }
    if (url.includes('/observation/security?')) {
      const securityId = new URL(url, 'http://test').searchParams.get('securityId')!
      if (securityId === b.securityId) throw new Error('详情读取失败（注入）')
      return { ...a, exchange: 'SZ', notes: [] }
    }
    return {
      groups: [{ groupId: 'default', name: '默认观察组', memberCount: 2 }],
      total: 2, filteredTotal: 2, stocks: [a, b], offset: 0, limit: 50,
      state: { groupId: null, sort: 'joined', currentSecurityId: a.securityId },
      navigationRevision: revision,
      groupTotal: 1,
    }
  })
  const render = () => collectElements(runtime.render(
    workspace.ObservationWorkspace,
    { active: true, onOpenMonitoringReview: () => undefined },
  ))
  const members = () => render().find(
    (node) => Array.isArray(node.props?.stocks) && typeof node.props?.onStock === 'function',
  )?.props
  try {
    render()
    await tick()
    await tick()
    ;(members()?.onStock as (securityId: string) => void)(b.securityId)
    await tick()
    await tick()
    const elements = render()
    assert.equal(
      elements.some((element) => element.type === workspace.SecurityDetailCard),
      false,
      '详情失败时不渲染详情卡（行情图只随详情卡出现）',
    )
    assert.ok(elements.some((element) => (
      element.props?.role === 'alert' && elementText(element.children).includes('详情读取失败')
    )), '明确说明详情读取失败')
  } finally {
    stub.restore()
  }
})

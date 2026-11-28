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
  BusinessStats: (props: Record<string, unknown>) => unknown
  HitRow: (props: Record<string, unknown>) => unknown
  CandidateWorkspace: (props: Record<string, unknown>) => unknown
  ObservationWorkspace: (props: Record<string, unknown>) => unknown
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
function createHookRuntime(): HookRuntime {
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
    useEffect: (effect: () => unknown) => {
      effects.push(effect)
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
    "export { MonitoringWorkspace, HitRow } from './src/client/monitoring-workspace.tsx'",
    "export { BusinessStats } from './src/client/business-stats.tsx'",
    "export { CandidateWorkspace } from './src/client/candidate-workspace.tsx'",
    "export { ObservationWorkspace } from './src/client/observation-workspace.tsx'",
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

  const navTexts = elements
    .filter((element) => element.type === 'button')
    .map((element) => elementText(element.children).trim())
  assert.ok(navTexts.includes('监控'), '监控入口仍在')
  assert.ok(!navTexts.includes('成果'), 'Research 退役后没有「成果」页签')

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

/** 记录一次 HTTP 调用；只实现 api.ts 需要的 `ok`/`json`。 */
function stubFetch(
  handler: (url: string, init?: RequestInit) => unknown,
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
    return jsonResponse(handler(url, init))
  }) as typeof fetch
  return {
    calls,
    restore() {
      globalThis.fetch = original
    },
  }
}

test('监控只读打开候选：按 candidate.detail 加载临时详情，不发 candidate.view', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const fetchStub = stubFetch((url) => {
    if (url.includes('/candidate?')) return CANDIDATE_DETAIL
    if (url.includes('/candidates?')) return EMPTY_QUEUE
    return {}
  })
  try {
    runtime.render(workspace.CandidateWorkspace, {
      active: true,
      surface: 'main',
      openSecurityId: '600000.SH',
      openNonce: 1,
      onGoImport: () => undefined,
    })
    await new Promise((resolve) => setTimeout(resolve, 30))

    assert.ok(
      fetchStub.calls.some((call) => call.url.includes('/candidate?') && call.url.includes('candidateId=600000.SH')),
      '外部只读定位应读取 candidate.detail',
    )
    assert.equal(
      fetchStub.calls.filter((call) => call.url.endsWith('/execute')).length,
      0,
      '只读定位不应发任何命令（包括 candidate.view）',
    )
    assert.equal(
      fetchStub.calls.some((call) => call.body?.includes('candidate.view')),
      false,
      '只读定位的请求体不应出现 candidate.view',
    )
  } finally {
    fetchStub.restore()
  }
})

test('工作台把监控「打开候选」接成只读定位：只切页并传定位身份，不发写命令', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const fetchStub = stubFetch(() => ({}))
  try {
    const props = { surface: 'main', host: {}, turnSignal: 0 }
    let tree = runtime.render(workspace.Workbench, props, { runEffects: false })
    const monitoring = collectElements(tree).find((element) => element.type === workspace.MonitoringWorkspace)
    assert.ok(monitoring !== undefined, '工作台应挂载监控页')
    const open = monitoring.props?.onOpenCandidate as ((securityId: string) => void) | undefined
    assert.equal(typeof open, 'function')

    open?.('600000.SH')
    tree = runtime.render(workspace.Workbench, props, { runEffects: false })
    const candidate = collectElements(tree).find((element) => element.type === workspace.CandidateWorkspace)
    assert.ok(candidate !== undefined, '工作台应挂载候选页')
    assert.equal(candidate.props?.openSecurityId, '600000.SH', '打开候选只给出只读定位身份')
    assert.equal(candidate.props?.openNonce, 1, '每次打开递增 nonce，便于失败重试')
    assert.equal(fetchStub.calls.length, 0, '只读定位本身不调用任何接口，更不会写 candidate.view')
  } finally {
    fetchStub.restore()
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

test('监控页显示排队轮次（status.queued 为数字）', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const fetchStub = stubFetch((url) => {
    if (url.includes('/monitoring/status')) {
      return {
        latestTargetDate: '2026-09-30',
        latestEvaluatedDate: '2026-09-30',
        evaluatedDates: ['2026-09-30'],
        rules: [],
        lastRun: {
          runId: 'run-1',
          trigger: 'manual',
          status: 'success',
          targetDates: ['2026-09-30'],
          message: null,
          startedAt: '2026-11-26T10:00:00.000Z',
          finishedAt: '2026-11-26T10:00:05.000Z',
        },
        running: null,
        queued: 2,
        pendingDates: [],
        marketSignature: 'sig',
        checkedAt: '2026-11-26T10:01:00.000Z',
        nextStep: '',
      }
    }
    if (url.includes('/monitoring/rules')) return { rules: [], nextStep: '' }
    if (url.includes('/monitoring/hits')) {
      return {
        date: '2026-09-30',
        dates: ['2026-09-30'],
        hits: [],
        total: 0,
        offset: 0,
        limit: 50,
        totals: { subjects: 0, rules: [] },
        emptyReason: 'no-hits',
        nextStep: '',
      }
    }
    return {}
  })
  try {
    const props = { active: true, factsToken: 0, onOpenCandidate: () => undefined }
    runtime.render(workspace.MonitoringWorkspace, props)
    await new Promise((resolve) => setTimeout(resolve, 30))
    const tree = runtime.render(workspace.MonitoringWorkspace, props, { runEffects: false })
    const text = collectElements(tree).map((element) => elementText(element.children)).join('\n')
    assert.match(text, /排队 2 轮/, 'status.queued 是数字时显示排队轮次')
  } finally {
    fetchStub.restore()
  }
})

test('提示行：isNew 为未读，newRuleKeys 为新增原因/方向（复盘读回不显示未读）', async () => {
  const workspace = await buildWorkbenchModule()
  const hit = {
    targetDate: '2026-09-30',
    subjectKind: 'security',
    subjectId: '600000.SH',
    securityId: '600000.SH',
    groupId: null,
    code: '600000',
    exchange: 'SH',
    name: '贵州茅台',
    direction: 'up',
    ruleKeys: ['R1'],
    newRuleKeys: ['R1'],
    viewedAt: null,
    isNew: true,
    evidence: [{
      resultId: 'monresult-1',
      ruleKey: 'R1',
      ruleVersion: 1,
      evaluationId: 'moneval-1',
      direction: 'up',
      measurements: {},
      thresholds: {},
      coverage: {},
      reasons: ['放量上涨'],
      dataStatus: 'evaluated',
    }],
  }

  const tree = workspace.HitRow({ hit, showStatus: true })
  const text = elementText(tree)
  assert.match(text, /未读/, 'isNew 的徽标含义仍是未读')
  assert.match(text, /新增原因\/方向/, 'newRuleKeys 非空时显示新增原因/方向')
  assert.match(text, /R1 · 入选后走得稳/, '规则标签照常显示')

  // 留存的复盘结果用 showStatus=false：不把历史结果读成今天的未读。
  const reviewTree = workspace.HitRow({ hit, showStatus: false })
  const reviewText = elementText(reviewTree)
  assert.equal(reviewText.includes('未读'), false)
  assert.match(reviewText, /新增原因\/方向/, '复盘读回仍保留当时的新增原因标记')
})

/** 业务统计的固定响应：两条自然日分桶，三类数字与期末状态都可核对。 */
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
    assert.equal(metric('按日入选')?.props?.value, 5, '按日入选按记录计数')
    assert.equal(metric('首次入选')?.props?.value, 3, '首次入选单独统计')
    assert.equal(metric('跨日再次入选')?.props?.value, 2, '跨日再次入选单独统计')
    assert.equal(metric('区间内多次入选')?.props?.value, 2, '区间内多次入选按证券去重')
    assert.equal(metric('批次内重复行')?.props?.value, 1, '批次内重复行可核对')

    const batches = metric('发布批次')
    assert.equal(typeof batches?.props?.onClick, 'function', '发布批次数字可点开构成')
    ;(batches?.props?.onClick as () => void)()
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.ok(
      fetchStub.calls.some((call) => call.url.includes('/stats/import/items') && call.url.includes('metric=batches')),
      '点发布批次读取构成明细',
    )

    // 点柱状图的系列按「该周期 + 该指标」打开明细，不再一律打开按日入选。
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
      '点「按日入选」柱打开该周期的按日入选明细',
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

test('业务统计：长范围按所选期末补查观察组饼图', async () => {
  const runtime = createHookRuntime()
  const { BusinessStats } = await buildWorkbenchModule(runtime.react)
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
    const dateInput = collectElements(tree).find((element) => (
      element.type === 'input' && element.props?.type === 'date'
    ))
    assert.ok(dateInput !== undefined, '统计范围有日期输入')
    ;(dateInput?.props?.onChange as (event: { target: { value: string } }) => void)({
      target: { value: '2026-11-15' },
    })
    const duringChange = collectElements(runtime.render(
      workspace.BusinessStats,
      { active: true, factsToken: 0, prefill: prefilled },
      { runEffects: false },
    ))
    assert.ok(!duringChange.some((element) => element.props?.label === '发布批次'),
      '新日期未加载时旧汇总已不可点击')
    staleResolve()
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(
      collectElements(runtime.render(
        workspace.BusinessStats,
        { active: true, factsToken: 0, prefill: prefilled },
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

test('监控页把业务统计与周期复盘接在同一页，统计可返回复盘', async () => {
  const runtime = createHookRuntime()
  const workspace = await buildWorkbenchModule(runtime.react)
  const fetchStub = stubFetch(() => ({}))
  try {
    const props = { active: true, factsToken: 0, onOpenCandidate: () => undefined }
    const tree = runtime.render(workspace.MonitoringWorkspace, props)
    const elements = collectElements(tree)
    const stats = elements.find((element) => element.type === workspace.BusinessStats)
    assert.ok(stats !== undefined, '监控页挂载业务统计组件')
    assert.equal(stats.props?.active, false, '默认在提示页签时不读取统计')
    assert.equal(typeof stats.props?.onBackToReview, 'function', '业务统计可以返回周期复盘')
    assert.ok(
      elements.some((element) => element.type === 'button'
        && elementText(element.children).trim() === '业务统计'),
      '监控页有业务统计页签',
    )
    ;(stats.props?.onBackToReview as () => void)()
    const next = runtime.render(workspace.MonitoringWorkspace, props, { runEffects: false })
    const text = collectElements(next).map((element) => elementText(element.children)).join('\n')
    assert.match(text, /周期复盘/, '返回后停在周期复盘区域')
  } finally {
    fetchStub.restore()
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
      canPrefillDraft: () => false,
    })
    const elements = collectElements(tree)
    const root = elements.find((element) => element.props !== null && 'data-wencai-workspace' in element.props)
    assert.ok(root !== undefined, '问财面板应渲染')
    assert.equal(root.props?.['data-wencai-mode'], 'desktop', '有桌面桥时走 Desktop 分支')
    assert.equal((root.props?.style as React.CSSProperties | undefined)?.padding, '8px 10px', '桌面面板收紧内边距')
    const toolbar = elements.find((element) => element.props !== null && 'data-wencai-toolbar' in element.props)
    assert.ok(toolbar !== undefined, '桌面分支应把状态与读取操作放在同一行')
    const read = collectElements(toolbar).find((element) => element.props !== null && 'data-wencai-read' in element.props)
    assert.ok(read !== undefined, '读取按钮在工具栏内')
    assert.equal((read.props?.style as React.CSSProperties | undefined)?.fontSize, 14, '桌面工具栏按钮使用 14px 字号')
    const pin = collectElements(toolbar).find((element) => element.props !== null && 'data-wencai-pin' in element.props)
    assert.ok(pin !== undefined, '桌面工具栏提供临时固定开关')
    assert.equal(pin.props?.['aria-pressed'], false, '临时固定默认关闭')
    assert.equal(elementText(pin.children).trim(), '临时固定')
    assert.ok(
      elements.some((element) => element.props?.className === 'ds-wencai-intro'),
      '未连接时仍保留用途说明',
    )
  } finally {
    delete host.window
  }
})

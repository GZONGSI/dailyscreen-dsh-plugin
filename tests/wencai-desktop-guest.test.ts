/**
 * Desktop 问财 guest 的租约、注入与释放契约。
 *
 * 用假 bridge + 假 webview 元素验证，不引入 jsdom：这里要证明的是调用顺序
 * （acquire → append → dom-ready → loadURL）、属性取值（name/partition/src）、
 * 导航后的重注入、以及失败/销毁/释放都只交还一次租约且移除元素与监听。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { WencaiReadProgress, WencaiReadResult } from '../src/contracts/wencai.ts'
import {
  DesktopWencaiGuest,
  desktopBrowser,
  type DesktopBrowserBridgeLike,
  type DesktopWencaiGuestState,
} from '../src/client/wencai-desktop-guest.ts'

const RESULT_URL = 'https://www.iwencai.com/screener/result?querytype=stock&w=test'
const EXTRACT_SOURCE = 'globalThis.__dailyscreenWencai = { probe() { return null }, startRead() { return Promise.resolve() } }'

const RESULTS_PROBE = {
  state: 'results',
  href: RESULT_URL,
  title: '问财结果',
  query: 'test',
  declaredTotal: 3,
  message: null,
}

const READ_RESULT: WencaiReadResult = {
  query: 'test',
  declaredTotal: 3,
  codes: ['000001', '600000', '300750'],
  pagesRead: 1,
  complete: true,
  reason: null,
  loginRequired: false,
  restoredPage: 1,
  readAt: '2026-11-20T00:00:00.000Z',
}

const tick = (): Promise<void> => new Promise<void>((resolve) => { setImmediate(resolve) })

/** 让 acquire/mount 的微任务链跑完（假 bridge 是异步的）。 */
async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await tick()
}

type Listener = (event: unknown) => void

/** 假 webview：只实现 guest 用到的标签 API，并记录调用顺序。 */
class FakeWebview {
  readonly attributes = new Map<string, string>()
  readonly listeners = new Map<string, Set<Listener>>()
  readonly loadUrls: string[] = []
  readonly scripts: string[] = []
  removed = false
  url: string | undefined
  title = ''
  loadURLImpl: (url: string) => Promise<void> = async () => {}
  executeJavaScriptImpl: (code: string) => Promise<unknown> = async () => null

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  addEventListener(name: string, listener: Listener): void {
    let group = this.listeners.get(name)
    if (group === undefined) {
      group = new Set()
      this.listeners.set(name, group)
    }
    group.add(listener)
  }

  removeEventListener(name: string, listener: Listener): void {
    this.listeners.get(name)?.delete(listener)
  }

  emit(name: string, event: unknown = {}): void {
    for (const listener of [...(this.listeners.get(name) ?? [])]) listener(event)
  }

  listenerCount(): number {
    let total = 0
    for (const group of this.listeners.values()) total += group.size
    return total
  }

  async loadURL(url: string): Promise<void> {
    this.loadUrls.push(url)
    await this.loadURLImpl(url)
  }

  async executeJavaScript(code: string): Promise<unknown> {
    this.scripts.push(code)
    return this.executeJavaScriptImpl(code)
  }

  getURL(): string {
    return this.url ?? 'about:blank'
  }

  getTitle(): string {
    return this.title
  }

  remove(): void {
    this.removed = true
  }
}

interface FakeDocument {
  document: Document
  created: FakeWebview[]
}

function fakeDocument(): FakeDocument {
  const created: FakeWebview[] = []
  const stub = {
    createElement(tag: string): FakeWebview {
      assert.equal(tag, 'webview')
      const element = new FakeWebview()
      created.push(element)
      return element
    },
  }
  return { document: stub as unknown as Document, created }
}

class FakeContainer {
  readonly children: FakeWebview[] = []

  append(element: FakeWebview): void {
    this.children.push(element)
  }
}

interface FakeBridge {
  acquireCalls: string[]
  releaseCalls: string[]
  bridge: DesktopBrowserBridgeLike
}

function fakeBridge(leases: readonly string[] = ['lease-1', 'lease-2', 'lease-3']): FakeBridge {
  const acquireCalls: string[] = []
  const releaseCalls: string[] = []
  let cursor = 0
  const bridge: DesktopBrowserBridgeLike = {
    async acquire(workspace: string) {
      acquireCalls.push(workspace)
      const lease = leases[cursor]
      cursor += 1
      if (lease === undefined) throw new Error('测试租约已用完')
      return { lease, partition: `partition-${lease}` }
    },
    async release(lease: string) {
      releaseCalls.push(lease)
    },
  }
  return { acquireCalls, releaseCalls, bridge }
}

/** 在假 webview 上装一套提取器：源码、probe、startRead、job 轮询都按真实协议应答。 */
function installExtractor(element: FakeWebview, job: (poll: number) => string): { polls: () => number } {
  let polls = 0
  let requestId: string | undefined
  element.executeJavaScriptImpl = async (code: string) => {
    if (code === EXTRACT_SOURCE) return undefined
    const start = code.match(/\.startRead\(undefined, undefined, "([^"]+)"\);$/)
    if (start !== null) {
      requestId = start[1]
      return undefined
    }
    if (code.includes('__dailyscreenWencaiJob')) {
      polls += 1
      const payload = JSON.parse(job(polls))
      return payload === null ? 'null' : JSON.stringify({ requestId, ...payload })
    }
    if (code.includes('.probe()')) return RESULTS_PROBE
    throw new Error(`测试未预期的注入脚本：${code.slice(0, 60)}`)
  }
  return { polls: () => polls }
}

interface MountedGuest {
  guest: DesktopWencaiGuest
  element: FakeWebview
  container: HTMLElement
  doc: FakeDocument
  bridge: FakeBridge
  states: DesktopWencaiGuestState[]
}

/** 走到 dom-ready 之后、初始导航完成的状态。 */
async function mountedGuest(workspace?: string): Promise<MountedGuest> {
  const doc = fakeDocument()
  const bridge = fakeBridge()
  const container = new FakeContainer()
  const states: DesktopWencaiGuestState[] = []
  const guest = new DesktopWencaiGuest({
    bridge: bridge.bridge,
    ...(workspace === undefined ? {} : { workspace }),
    loadExtractSource: async () => EXTRACT_SOURCE,
    document: doc.document,
    onState: (state) => { states.push(state) },
  })
  await guest.load(RESULT_URL)
  const attaching = guest.attach(container as unknown as HTMLElement)
  await flush()
  const element = doc.created[0]
  assert.ok(element !== undefined, 'attach 之后必须创建 webview 元素')
  element.url = 'about:blank#lease-1'
  element.emit('dom-ready')
  await attaching
  return { guest, element, container: container as unknown as HTMLElement, doc, bridge, states }
}

test('attach 先 acquire 再 append，dom-ready 之前不调用 loadURL', async () => {
  const doc = fakeDocument()
  const bridge = fakeBridge()
  const container = new FakeContainer()
  const states: DesktopWencaiGuestState[] = []
  const guest = new DesktopWencaiGuest({
    bridge: bridge.bridge,
    loadExtractSource: async () => EXTRACT_SOURCE,
    document: doc.document,
    onState: (state) => { states.push(state) },
  })

  // 先记录目标地址，再挂载：初始 url 由 load() 记录。
  await guest.load(RESULT_URL)
  assert.equal(guest.state.url, RESULT_URL)

  let finished = false
  const attaching = guest.attach(container as unknown as HTMLElement).then(() => { finished = true })
  await flush()

  assert.deepEqual(bridge.acquireCalls, ['dailyscreen-wencai'])
  const element = doc.created[0]
  assert.ok(element !== undefined)
  assert.equal(element.getAttribute('name'), 'lease-1')
  assert.equal(element.getAttribute('partition'), 'partition-lease-1')
  assert.equal(element.getAttribute('src'), 'about:blank#lease-1')
  assert.equal(element.getAttribute('allowpopups'), null, '不要 allowpopups')
  assert.deepEqual(container.children, [element], 'webview 必须挂进容器')
  assert.deepEqual(element.loadUrls, [], 'dom-ready 之前不得 loadURL')
  assert.equal(finished, false, 'dom-ready 之前 attach 不应结束')
  assert.deepEqual(states[0], { phase: 'idle', message: null, url: RESULT_URL, title: null })
  assert.deepEqual(states.map((state) => state.phase).slice(1), ['acquiring', 'loading'])

  element.url = 'about:blank#lease-1'
  element.emit('dom-ready')
  await attaching

  assert.deepEqual(element.loadUrls, [RESULT_URL])
  assert.equal(guest.state.phase, 'ready')
  assert.equal(guest.state.url, RESULT_URL)
  assert.deepEqual(states.map((state) => state.phase).slice(1), ['acquiring', 'loading', 'ready', 'loading', 'ready'])
  await guest.release()
})

test('probe 先注入提取器，导航后再次操作会重新注入', async () => {
  const mounted = await mountedGuest()
  const extractor = installExtractor(mounted.element, () => 'null')

  const first = await mounted.guest.probe()
  assert.deepEqual(first, RESULTS_PROBE)
  assert.equal(mounted.element.scripts[0], EXTRACT_SOURCE, '第一次 probe 前必须注入提取器源码')
  assert.ok(mounted.element.scripts[1]?.includes('__dailyscreenWencai'), 'probe 调用必须走全局提取器')

  mounted.element.scripts.length = 0
  mounted.element.emit('did-navigate')
  const second = await mounted.guest.probe()
  assert.deepEqual(second, RESULTS_PROBE)
  assert.equal(mounted.element.scripts[0], EXTRACT_SOURCE, '导航后必须重新注入，不能沿用旧 document 的全局')
  assert.equal(extractor.polls(), 0)
  await mounted.guest.release()
})

test('read 轮询提取器 job，回调进度并返回结果', async () => {
  const mounted = await mountedGuest()
  const progress: WencaiReadProgress[] = []
  const extractor = installExtractor(mounted.element, (poll) => {
    if (poll === 1) return JSON.stringify({ requestId: 'previous', state: 'done', result: READ_RESULT })
    if (poll <= 3) {
      return JSON.stringify({
        state: 'running',
        progress: { phase: 'reading', page: poll - 1, totalPages: 3, codes: poll - 1, declaredTotal: 3, message: null },
      })
    }
    return JSON.stringify({
      state: 'done',
      progress: { phase: 'done', page: 3, totalPages: 3, codes: 3, declaredTotal: 3, message: null },
      result: READ_RESULT,
    })
  })

  const result = await mounted.guest.read((item) => { progress.push(item) })

  assert.deepEqual(result, READ_RESULT)
  assert.deepEqual(progress.map((item) => item.phase), ['reading', 'reading', 'done'])
  assert.equal(progress[1]?.page, 2)
  assert.ok(extractor.polls() >= 4)
  const startScript = mounted.element.scripts.find((code) => code.includes('__dailyscreenWencai.startRead('))
  assert.ok(startScript !== undefined, 'read 必须调用 startRead')
  assert.ok(startScript?.startsWith(EXTRACT_SOURCE), '启动脚本必须先注入提取器源码')
  assert.match(startScript, /;__dailyscreenWencai\.startRead\(undefined, undefined, "[^"]+"\);$/)
  await mounted.guest.release()
})

test('离开主区停止轮询，返回后原页可以再次读取', async () => {
  const mounted = await mountedGuest()
  const extractor = installExtractor(mounted.element, () => JSON.stringify({ state: 'running' }))
  const reading = mounted.guest.read(() => {})
  await flush()
  assert.equal(extractor.polls(), 1)
  mounted.guest.cancelRead()
  await assert.rejects(reading, /已停止读取/)
  assert.equal(mounted.element.removed, false)
  installExtractor(mounted.element, () => JSON.stringify({ state: 'done', result: READ_RESULT }))
  assert.deepEqual(await mounted.guest.read(() => {}), READ_RESULT)
  await mounted.guest.release()
})

test('job 报告 error 时 read 抛出带原因的异常', async () => {
  const mounted = await mountedGuest()
  installExtractor(mounted.element, () => JSON.stringify({
    state: 'error',
    progress: { phase: 'failed', page: 0, totalPages: null, codes: 0, declaredTotal: null, message: '没有结果' },
    error: '页面没有可读取的结果行',
  }))

  const reading = mounted.guest.read(() => {})
  const expectation = assert.rejects(reading, /页面没有可读取的结果行/)
  await expectation
  await mounted.guest.release()
})

test('提取器不是结果页时 read 立刻给出可解释错误', async () => {
  const mounted = await mountedGuest()
  mounted.element.executeJavaScriptImpl = async (code: string) => {
    if (code === EXTRACT_SOURCE) return undefined
    if (code.includes('.probe()')) {
      return { state: 'login', href: 'https://www.iwencai.com/user/login', title: '登录', query: null, declaredTotal: null, message: '需要登录' }
    }
    throw new Error(`测试未预期的注入脚本：${code.slice(0, 60)}`)
  }

  await assert.rejects(mounted.guest.read(() => {}), /问财要求登录/)
  await mounted.guest.release()
})

test('executeJavaScript 拒绝时 read 抛出明确错误，且仍可释放', async () => {
  const mounted = await mountedGuest()
  mounted.element.executeJavaScriptImpl = async () => {
    throw new Error('webview 已被销毁')
  }

  const reading = mounted.guest.read(() => {})
  await assert.rejects(reading, /无法执行脚本|提取器启动失败/)

  await mounted.guest.release()
  assert.deepEqual(mounted.bridge.releaseCalls, ['lease-1'])
  assert.equal(mounted.element.removed, true)
  assert.equal(mounted.element.listenerCount(), 0)
})

test('release 移除元素、解绑监听且只释放一次；重新 attach 会重新 acquire', async () => {
  const mounted = await mountedGuest()
  assert.ok(mounted.element.listenerCount() > 0, '挂载后必须有页面事件监听')

  await mounted.guest.release()
  assert.equal(mounted.element.removed, true)
  assert.equal(mounted.element.listenerCount(), 0)
  assert.deepEqual(mounted.bridge.releaseCalls, ['lease-1'])
  assert.equal(mounted.guest.state.phase, 'released')

  await mounted.guest.release()
  assert.deepEqual(mounted.bridge.releaseCalls, ['lease-1'], '重复 release 不得重复释放租约')

  await mounted.guest.load(RESULT_URL)
  const attaching = mounted.guest.attach(mounted.container)
  await flush()
  const second = mounted.doc.created[1]
  assert.ok(second !== undefined)
  assert.equal(second.getAttribute('name'), 'lease-2')
  assert.equal(second.getAttribute('partition'), 'partition-lease-2')
  assert.equal(second.getAttribute('src'), 'about:blank#lease-2')
  assert.deepEqual(second.loadUrls, [], 'dom-ready 之前不得 loadURL')
  second.url = 'about:blank#lease-2'
  second.emit('dom-ready')
  await attaching
  assert.deepEqual(second.loadUrls, [RESULT_URL], '重新挂载后仍会加载记录的结果页')
  assert.deepEqual(mounted.bridge.acquireCalls, ['dailyscreen-wencai', 'dailyscreen-wencai'])
  await mounted.guest.release()
})

test('guest 被销毁时复位状态并尝试释放租约，之后再 release 不重复释放', async () => {
  const mounted = await mountedGuest()

  mounted.element.emit('destroyed')
  await flush()

  assert.equal(mounted.guest.state.phase, 'failed')
  assert.match(mounted.guest.state.message ?? '', /销毁/)
  assert.deepEqual(mounted.bridge.releaseCalls, ['lease-1'])
  assert.equal(mounted.element.removed, true)
  assert.equal(mounted.element.listenerCount(), 0)

  await mounted.guest.release()
  assert.deepEqual(mounted.bridge.releaseCalls, ['lease-1'])
  assert.equal(mounted.guest.state.phase, 'released')
})

test('release 会取消进行中的 read，不再触碰 guest', async () => {
  const mounted = await mountedGuest()
  installExtractor(mounted.element, () => JSON.stringify({
    state: 'running',
    progress: { phase: 'reading', page: 1, totalPages: 3, codes: 1, declaredTotal: 3, message: null },
  }))

  const reading = mounted.guest.read(() => {})
  const expectation = assert.rejects(reading, /已取消/)
  await flush()
  await mounted.guest.release()
  await expectation

  const evaluated = mounted.element.scripts.length
  await mounted.guest.release()
  assert.equal(mounted.element.scripts.length, evaluated, '释放后不得再执行脚本')
})

test('dom-ready 之前 did-fail-load 会让 attach 失败并交还租约', async () => {
  const doc = fakeDocument()
  const bridge = fakeBridge()
  const container = new FakeContainer()
  const guest = new DesktopWencaiGuest({
    bridge: bridge.bridge,
    loadExtractSource: async () => EXTRACT_SOURCE,
    document: doc.document,
  })

  const attaching = guest.attach(container as unknown as HTMLElement)
  const expectation = assert.rejects(attaching, /加载失败/)
  await flush()
  const element = doc.created[0]
  assert.ok(element !== undefined)
  element.emit('did-fail-load', { isMainFrame: true, errorCode: -105, errorDescription: 'NAME_NOT_RESOLVED' })

  await expectation
  assert.deepEqual(bridge.releaseCalls, ['lease-1'])
  assert.equal(element.removed, true)
  assert.equal(element.listenerCount(), 0)
  assert.equal(guest.state.phase, 'failed')
  assert.match(guest.state.message ?? '', /NAME_NOT_RESOLVED/)
})

test('导航被 ERR_ABORTED 取代时不报失败', async () => {
  const doc = fakeDocument()
  const bridge = fakeBridge()
  const container = new FakeContainer()
  const guest = new DesktopWencaiGuest({
    bridge: bridge.bridge,
    loadExtractSource: async () => EXTRACT_SOURCE,
    document: doc.document,
  })
  const attaching = guest.attach(container as unknown as HTMLElement)
  await flush()
  const element = doc.created[0]
  assert.ok(element !== undefined)
  element.emit('dom-ready')
  await attaching

  // 页面自己发起了新导航（例如跳登录页）：loadURL 以 ERR_ABORTED 结束，不算失败。
  element.loadURLImpl = async () => {
    throw Object.assign(new Error('ERR_ABORTED'), { code: 'ERR_ABORTED' })
  }
  await guest.load(RESULT_URL)
  assert.equal(guest.state.phase, 'ready')
  assert.equal(guest.state.message, null)
  await guest.release()
})

test('workspace 作为稳定存储身份传给 acquire', async () => {
  const doc = fakeDocument()
  const bridge = fakeBridge()
  const container = new FakeContainer()
  const guest = new DesktopWencaiGuest({
    bridge: bridge.bridge,
    workspace: 'dailyscreen-wencai-test',
    loadExtractSource: async () => EXTRACT_SOURCE,
    document: doc.document,
  })
  const attaching = guest.attach(container as unknown as HTMLElement)
  await flush()
  assert.deepEqual(bridge.acquireCalls, ['dailyscreen-wencai-test'])
  const element = doc.created[0]
  assert.ok(element !== undefined)
  element.emit('dom-ready')
  await attaching
  await guest.release()
})

test('attach 之后、dom-ready 之前的 load 会等就绪再导航', async () => {
  const doc = fakeDocument()
  const bridge = fakeBridge()
  const container = new FakeContainer()
  const guest = new DesktopWencaiGuest({
    bridge: bridge.bridge,
    loadExtractSource: async () => EXTRACT_SOURCE,
    document: doc.document,
  })

  const attaching = guest.attach(container as unknown as HTMLElement)
  await flush()
  const element = doc.created[0]
  assert.ok(element !== undefined)

  const loading = guest.load(RESULT_URL)
  await flush()
  assert.deepEqual(element.loadUrls, [], 'dom-ready 之前 load 不能导航')

  element.url = 'about:blank#lease-1'
  element.emit('dom-ready')
  await loading
  await attaching
  assert.deepEqual(element.loadUrls, [RESULT_URL], '就绪后只导航一次')
  await guest.release()
})

test('acquire 期间 release 会立即交还刚拿到的租约，不创建 webview', async () => {
  const doc = fakeDocument()
  const releaseCalls: string[] = []
  let resolveAcquire: (value: { lease: string; partition: string }) => void = () => {}
  const bridge: DesktopBrowserBridgeLike = {
    acquire: () => new Promise((resolve) => { resolveAcquire = resolve }),
    release: async (lease) => { releaseCalls.push(lease) },
  }
  const guest = new DesktopWencaiGuest({
    bridge,
    loadExtractSource: async () => EXTRACT_SOURCE,
    document: doc.document,
  })

  const attaching = guest.attach(new FakeContainer() as unknown as HTMLElement)
  await flush()
  assert.equal(guest.state.phase, 'acquiring')

  const releasing = guest.release()
  resolveAcquire({ lease: 'lease-late', partition: 'partition-late' })
  await releasing
  await attaching

  assert.deepEqual(releaseCalls, ['lease-late'], 'release 期间拿到的租约必须立即交还')
  assert.equal(doc.created.length, 0, '被取消的挂载不创建 webview')
  assert.equal(guest.state.phase, 'released')
})

test('并发 attach 到同一容器只 acquire 一次', async () => {
  const doc = fakeDocument()
  const bridge = fakeBridge()
  const container = new FakeContainer()
  const guest = new DesktopWencaiGuest({
    bridge: bridge.bridge,
    loadExtractSource: async () => EXTRACT_SOURCE,
    document: doc.document,
  })

  const first = guest.attach(container as unknown as HTMLElement)
  const second = guest.attach(container as unknown as HTMLElement)
  await flush()

  assert.deepEqual(bridge.acquireCalls, ['dailyscreen-wencai'])
  assert.equal(doc.created.length, 1)
  const element = doc.created[0]
  assert.ok(element !== undefined)
  element.emit('dom-ready')
  await Promise.all([first, second])
  await guest.release()
  assert.deepEqual(bridge.releaseCalls, ['lease-1'])
})

test('desktopBrowser 只接受 protocolVersion 1 且带 browser 的 dshDesktop', () => {
  const bridge = fakeBridge().bridge
  assert.equal(withWindow(undefined, () => desktopBrowser()), null)
  assert.deepEqual(withWindow({ dshDesktop: { protocolVersion: 1, browser: bridge } }, () => desktopBrowser()), { bridge })
  assert.equal(withWindow({ dshDesktop: { protocolVersion: 2, browser: bridge } }, () => desktopBrowser()), null)
  assert.equal(withWindow({ dshDesktop: { protocolVersion: 1 } }, () => desktopBrowser()), null)
  assert.equal(withWindow({ dshDesktop: { protocolVersion: 1, browser: { acquire: () => undefined } } }, () => desktopBrowser()), null)
  assert.equal(withWindow({}, () => desktopBrowser()), null)
})

/** 临时替换 window，验证 Desktop 判定且不影响其它测试。 */
function withWindow<T>(value: unknown, body: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { value, configurable: true, writable: true })
  try {
    return body()
  } finally {
    if (descriptor === undefined) Reflect.deleteProperty(globalThis, 'window')
    else Object.defineProperty(globalThis, 'window', descriptor)
  }
}

/**
 * Web 端问财页面承载测试：用假浏览器窗口跑通 打开 → 报到 → 读取 → 释放 的消息流程。
 * 不启动真实浏览器；跨域窗口只按协议收发消息。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

import {
  WENCAI_ASSISTANT_KIND,
  WENCAI_ASSISTANT_PROTOCOL,
  WENCAI_ORIGIN,
  type WencaiAssistantOutbound,
  type WencaiReadProgress,
} from '../src/contracts/wencai.ts'
import { WebWencaiCarrier } from '../src/client/wencai-assistant.ts'

interface Posted {
  message: unknown
  targetOrigin: string
}

class FakeTarget {
  closed = false
  url = ''
  readonly posted: Posted[] = []
  postMessage(message: unknown, targetOrigin: string): void {
    this.posted.push({ message, targetOrigin })
  }
  close(): void {
    this.closed = true
  }
}

class FakeBrowser {
  readonly listeners = new Set<(event: MessageEvent) => void>()
  readonly targets: FakeTarget[] = []
  readonly named = new Map<string, FakeTarget>()
  openedUrl: string | null = null

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    if (type === 'message' && typeof listener === 'function') this.listeners.add(listener as (event: MessageEvent) => void)
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    if (type === 'message' && typeof listener === 'function') this.listeners.delete(listener as (event: MessageEvent) => void)
  }

  open(url: string, name?: string): FakeTarget {
    this.openedUrl = url
    const existing = name === undefined ? undefined : this.named.get(name)
    if (existing !== undefined) {
      existing.url = url
      return existing
    }
    const target = new FakeTarget()
    target.url = url
    this.targets.push(target)
    if (name !== undefined) this.named.set(name, target)
    return target
  }

  dispatch(data: unknown, source: FakeTarget, origin = WENCAI_ORIGIN): void {
    for (const listener of [...this.listeners]) {
      listener({ data, source, origin, isTrusted: true } as unknown as MessageEvent)
    }
  }
}

const probe = {
  state: 'results' as const,
  href: `${WENCAI_ORIGIN}/screener/result?w=x`,
  title: '同花顺问财',
  query: '创新高',
  declaredTotal: 2,
  message: null,
}

const hello: WencaiAssistantOutbound = {
  kind: WENCAI_ASSISTANT_KIND,
  type: 'hello',
  protocol: WENCAI_ASSISTANT_PROTOCOL,
  version: '1.0.0',
  probe,
}

const readResult = {
  query: '创新高',
  declaredTotal: 2,
  codes: ['000001', '600519'],
  pagesRead: 1,
  complete: true,
  reason: null,
  loginRequired: false,
  restoredPage: 1,
  readAt: '2026-11-20T00:00:00.000Z',
}

function carrierFor(browser: FakeBrowser) {
  const states: string[] = []
  const probes: unknown[] = []
  const carrier = new WebWencaiCarrier({
    browser: browser as unknown as Window & typeof globalThis,
    onState: (state) => states.push(state),
    onProbe: (next) => probes.push(next),
  })
  return { carrier, states, probes }
}

test('Web 承载：打开问财窗口并接受页面助手报到', async () => {
  const browser = new FakeBrowser()
  const { carrier, probes } = carrierFor(browser)
  await carrier.open('创新高 / 测试')
  assert.equal(browser.openedUrl, 'https://www.iwencai.com/screener/result?querytype=stock&w=%E5%88%9B%E6%96%B0%E9%AB%98%20%2F%20%E6%B5%8B%E8%AF%95')
  assert.equal(carrier.state, 'waiting')

  browser.dispatch(hello, browser.targets[0]!)
  assert.equal(carrier.state, 'connected')
  assert.equal(carrier.assistantVersion, '1.0.0')
  assert.deepEqual(probes.at(-1), probe)
  assert.equal(carrier.windowOpen, true)
  await carrier.release()
  assert.equal(carrier.state, 'idle')
  assert.equal(browser.listeners.size, 0)
  assert.equal(browser.targets[0]!.closed, false, '释放连接不关闭用户正在看的问财标签页')
})

test('Web 承载：记录最近导航地址，关闭窗口后不再视为打开', async () => {
  const browser = new FakeBrowser()
  const { carrier } = carrierFor(browser)
  const url = 'https://www.iwencai.com/screener/result?querytype=stock&w=%E4%BB%8A%E6%97%A5%E6%B6%A8%E5%81%9C'
  await carrier.open('今日涨停')
  assert.equal(carrier.currentUrl, url)
  await carrier.open('今日涨停')
  assert.equal(browser.targets.length, 1, '同一地址只复用已打开的窗口')
  assert.equal(carrier.currentUrl, url)
  browser.targets[0]!.closed = true
  assert.equal(carrier.windowOpen, false)
  assert.equal(carrier.currentUrl, url, '窗口关闭后地址仍保留，供重新打开时比较是否发生了新导航')
})

test('Web 承载：读取进度与结果按 requestId 关联', async () => {
  const browser = new FakeBrowser()
  const { carrier } = carrierFor(browser)
  await carrier.open('')
  const target = browser.targets[0]!
  browser.dispatch(hello, target)

  const progress: WencaiReadProgress[] = []
  const reading = carrier.read((next) => progress.push(next))
  const request = target.posted.at(-1)!
  assert.equal((request.message as { type: string }).type, 'read')
  assert.equal(request.targetOrigin, WENCAI_ORIGIN)
  const requestId = (request.message as { requestId: string }).requestId
  assert.match(requestId, /^[0-9a-f-]{36}$/)

  browser.dispatch({
    kind: WENCAI_ASSISTANT_KIND,
    type: 'progress',
    protocol: WENCAI_ASSISTANT_PROTOCOL,
    requestId,
    progress: { phase: 'reading', page: 1, totalPages: 2, codes: 50, declaredTotal: 100, message: null },
  }, target)
  browser.dispatch({
    kind: WENCAI_ASSISTANT_KIND,
    type: 'result',
    protocol: WENCAI_ASSISTANT_PROTOCOL,
    requestId,
    result: readResult,
  }, target)
  assert.deepEqual(await reading, readResult)
  assert.equal(progress.length, 1)
  assert.equal(progress[0]!.codes, 50)
  assert.equal(carrier.state, 'done')
  await carrier.release()
})

test('Web 承载：同一个窗口换问句时导航而不新开标签', async () => {
  const browser = new FakeBrowser()
  const { carrier } = carrierFor(browser)
  await carrier.open('创120日新高')
  const target = browser.targets[0]!
  browser.dispatch(hello, target)
  await carrier.open('换手率>1%')
  assert.equal(browser.targets.length, 1, '复用已打开的命名窗口')
  assert.match(target.url, /%E6%8D%A2%E6%89%8B%E7%8E%87/)
  assert.equal(carrier.state, 'waiting')
  browser.dispatch(hello, target)
  assert.equal(carrier.state, 'connected')
  await carrier.release()
})

test('Web 承载：释放后 probe 会重新挂监听并重新握手', async () => {
  const browser = new FakeBrowser()
  const { carrier } = carrierFor(browser)
  await carrier.open('')
  const target = browser.targets[0]!
  browser.dispatch(hello, target)
  await carrier.release()
  assert.equal(browser.listeners.size, 0)

  const probing = carrier.probe()
  assert.equal(browser.listeners.size, 1, 'probe 会重新挂上消息监听')
  const ping = target.posted.at(-1)!.message as { type: string }
  assert.equal(ping.type, 'ping')
  browser.dispatch({ ...hello, type: 'pong' }, target)
  assert.deepEqual(await probing, hello.probe)
  await carrier.release()
})

test('Web 承载：拒绝其他来源或非问财 origin 的消息', async () => {
  const browser = new FakeBrowser()
  const { carrier, probes } = carrierFor(browser)
  await carrier.open('')
  const target = browser.targets[0]!
  const other = new FakeTarget()
  browser.dispatch(hello, other)
  assert.equal(carrier.state, 'waiting')
  browser.dispatch(hello, target, 'https://evil.example.com')
  assert.equal(carrier.state, 'waiting')
  assert.equal(carrier.assistantVersion, null)
  assert.equal(probes.length, 0)
  browser.dispatch(hello, target)
  assert.equal(carrier.state, 'connected')
  await carrier.release()
})

test('Web 承载：释放会让未完成的读取明确失败，重复释放安全', async () => {
  const browser = new FakeBrowser()
  const { carrier } = carrierFor(browser)
  await carrier.open('')
  const target = browser.targets[0]!
  browser.dispatch(hello, target)
  // 先挂上拒绝处理器再释放，避免测试里出现未处理拒绝。
  const guarded = carrier.read(() => undefined).catch((error: unknown) => error)
  const request = target.posted.at(-1)?.message as { requestId: string }
  await carrier.release()
  assert.deepEqual(target.posted.at(-1), {
    targetOrigin: WENCAI_ORIGIN,
    message: { kind: WENCAI_ASSISTANT_KIND, protocol: WENCAI_ASSISTANT_PROTOCOL, type: 'cancel', requestId: request.requestId },
  })
  assert.match(String(await guarded), /连接被释放/)
  await carrier.release()
  assert.equal(carrier.state, 'idle')
  assert.equal(browser.listeners.size, 0)
})

test('Web 承载：关闭窗口后读取会被拒绝，关闭动作复用窗口状态', async () => {
  const browser = new FakeBrowser()
  const { carrier } = carrierFor(browser)
  await carrier.open('')
  const target = browser.targets[0]!
  browser.dispatch(hello, target)
  carrier.closeWindow()
  assert.equal(target.closed, true)
  assert.equal(carrier.state, 'idle')
  await assert.rejects(carrier.read(() => undefined), /已经关闭/)
  await carrier.release()
})

test('通用页面助手经用户确认后保存来源，可取消读取并重新配对', async () => {
  const trustedOrigin = 'http://localhost:3010'
  const newOrigin = 'http://localhost:3011'
  const source = readFileSync(new URL('../resources/page-assistant/content.js', import.meta.url), 'utf8')
  const opener = new FakeTarget()
  let handleMessage: (event: unknown) => void = () => assert.fail('助手没有注册监听')
  type ExtensionSender = { id?: string; url?: string }
  type ExtensionListener = (message: unknown, sender: ExtensionSender, respond: (response: unknown) => void) => boolean | undefined
  const extensionId = 'test-only-extension'
  const getURL = (filename: string) => `chrome-extension://${extensionId}/${filename}`
  const extensionSender = { id: extensionId, url: getURL('connect.html') }
  let handleExtensionMessage: ExtensionListener = () => assert.fail('助手没有注册扩展监听')
  let saved: { workbenchOrigin?: string } = {}
  const reads: AbortSignal[] = []
  runInNewContext(source, {
    AbortController,
    URL,
    chrome: {
      runtime: {
        id: extensionId, getURL, getManifest: () => ({ version: '1.2.0' }),
        onMessage: { addListener: (listener: ExtensionListener) => { handleExtensionMessage = listener } },
      },
      storage: {
        onChanged: { addListener: () => undefined },
        local: {
          get: async () => saved,
          set: async (value: typeof saved) => { saved = value },
        },
      },
    },
    window: {
      opener,
      addEventListener: (_type: string, listener: typeof handleMessage) => { handleMessage = listener },
    },
    __dailyscreenWencai: {
      probe: () => probe,
      startRead: (_onProgress: unknown, signal: AbortSignal) => {
        reads.push(signal)
        if (reads.length > 1) return Promise.resolve(readResult)
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      },
    },
  })
  const send = (type: string, requestId: string, options = {}) => handleMessage({
    isTrusted: true, origin: trustedOrigin, source: opener,
    data: { type, requestId, kind: WENCAI_ASSISTANT_KIND, protocol: WENCAI_ASSISTANT_PROTOCOL },
    ...options,
  })
  const popup = (type: string, origin?: string, sender = extensionSender) => new Promise((resolve) => {
    if (handleExtensionMessage({ type, origin }, sender, (response) => resolve(structuredClone(response))) !== true) {
      resolve(undefined)
    }
  })
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

  send('read', 'unapproved')
  send('connect', '', { origin: 'http://plain-http.example' })
  send('connect', '', { source: new FakeTarget() })
  send('connect', '', { isTrusted: false })
  await flush()
  assert.equal(opener.posted.length, 0)
  assert.equal(reads.length, 0)

  send('connect', '')
  await flush()
  assert.deepEqual(structuredClone(opener.posted), [{
    targetOrigin: trustedOrigin,
    message: { kind: WENCAI_ASSISTANT_KIND, protocol: WENCAI_ASSISTANT_PROTOCOL, type: 'approval-required' },
  }])
  assert.deepEqual(await popup('pending-workbench'), { origin: trustedOrigin })
  assert.equal(await popup('approve-workbench', trustedOrigin, { ...extensionSender, url: 'https://example.test' }), undefined)
  assert.equal(saved.workbenchOrigin, undefined)
  assert.deepEqual(await popup('approve-workbench', trustedOrigin), { ok: true })
  assert.equal(saved.workbenchOrigin, trustedOrigin)
  assert.deepEqual(structuredClone(opener.posted.at(-1)?.message), { ...hello, version: '1.2.0' })

  send('read', 'wrong-origin', { origin: newOrigin })
  send('read', 'wrong-window', { source: new FakeTarget() })
  send('read', 'synthetic', { isTrusted: false })
  await flush()
  assert.equal(reads.length, 0)
  assert.deepEqual(opener.posted.map(({ targetOrigin }) => targetOrigin), [trustedOrigin, trustedOrigin])
  send('read', 'released')
  await flush()
  assert.equal(reads.length, 1)
  send('cancel', 'released')
  send('read', 'current')
  await flush()
  assert.equal(reads[0]?.aborted, true)
  assert.equal(reads.length, 2)
  assert.equal(opener.posted.at(-1)?.targetOrigin, trustedOrigin)
  assert.equal((opener.posted.at(-1)?.message as { requestId: string }).requestId, 'current')

  send('connect', '', { origin: newOrigin })
  await flush()
  assert.deepEqual(await popup('approve-workbench', trustedOrigin), { ok: false })
  assert.deepEqual(await popup('approve-workbench', newOrigin), { ok: true })
  assert.equal(saved.workbenchOrigin, newOrigin)
  send('read', 'old-origin')
  send('read', 'new-origin', { origin: newOrigin })
  await flush()
  assert.equal(reads.length, 3)
  assert.equal(opener.posted.at(-1)?.targetOrigin, newOrigin)
  assert.equal((opener.posted.at(-1)?.message as { requestId: string }).requestId, 'new-origin')
})

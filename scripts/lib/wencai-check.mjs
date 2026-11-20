/**
 * 工单 04 的离线 Web 回归。隔离宿主与浏览器运行实际助手包，问财请求由本地夹具应答。
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'

import { requestJson, wait, waitFor } from './isolation.mjs'

const BROWSER_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
]

export const SINGLE_QUERY = '单页夹具'
export const MULTI_QUERY = '多页夹具'

const WENCAI_ORIGIN = 'https://www.iwencai.com'
const fixtureHtml = readFileSync(new URL('../../tests/fixtures/wencai-result-fixture.html', import.meta.url), 'utf8')

function findBrowser() {
  const found = BROWSER_CANDIDATES.find((candidate) => existsSync(candidate))
  if (found === undefined) throw new Error('找不到 Edge/Chrome，无法做问财页面核对')
  return found
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('没有拿到空闲端口'))))
    })
  })
}

class Cdp {
  constructor(socket) {
    this.socket = socket
    this.nextId = 0
    this.pending = new Map()
    this.listeners = new Map()
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)
      if (message.id !== undefined) {
        const settle = this.pending.get(message.id)
        if (settle !== undefined) {
          this.pending.delete(message.id)
          settle(message)
        }
      } else {
        this.listeners.get(message.method)?.(message.params, message.sessionId)
      }
    })
  }

  on(method, listener) {
    this.listeners.set(method, listener)
  }

  send(method, params = {}, sessionId) {
    const id = ++this.nextId
    const payload = { id, method, params }
    if (sessionId !== undefined) payload.sessionId = sessionId
    this.socket.send(JSON.stringify(payload))
    return new Promise((resolve) => this.pending.set(id, resolve))
  }

  close() {
    try {
      this.socket.close()
    } catch {
      // 已关闭。
    }
  }
}

async function connectBrowser(port) {
  const version = await pollValue(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`)
      return response.ok ? await response.json() : null
    } catch {
      return null
    }
  }, 30_000)
  if (version === null) throw new Error('浏览器调试端口没有就绪')
  const socket = new WebSocket(version.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')), { once: true })
  })
  return new Cdp(socket)
}

/** 轮询到 predicate 返回真值；超时返回 null。 */
async function pollValue(predicate, timeoutMs, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value !== null && value !== undefined && value !== false && value !== '') return value
    await wait(intervalMs)
  }
  return null
}

/** 浏览器里的一页：附加、求值、按文字点击与等待。 */
class Page {
  constructor(cdp, sessionId, targetId) {
    this.cdp = cdp
    this.sessionId = sessionId
    this.targetId = targetId
  }

  async evaluate(expression, userGesture = false) {
    const reply = await this.cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture,
    }, this.sessionId)
    if (reply.result?.exceptionDetails !== undefined) {
      throw new Error(`页面表达式失败：${JSON.stringify(reply.result.exceptionDetails).slice(0, 400)}`)
    }
    return reply.result?.result?.value
  }

  async text() {
    return await this.evaluate('document.body ? document.body.innerText : ""')
  }

  async waitText(needle, timeoutMs = 30_000) {
    return await waitFor(async () => (await this.text()).includes(needle), timeoutMs)
  }

  async waitExpression(expression, timeoutMs = 30_000) {
    return await waitFor(async () => await this.evaluate(expression) === true, timeoutMs)
  }

  async clickButton(text, { exact = true, userGesture = true, timeoutMs = 20_000 } = {}) {
    const clicked = await pollValue(async () => {
      const result = await this.evaluate(`(() => {
        const target = ${JSON.stringify(text)};
        const button = [...document.querySelectorAll('button')].find((element) => {
          const label = (element.innerText ?? '').trim();
          return ${exact ? 'label === target' : 'label.includes(target)'};
        });
        if (!button) return 'missing';
        if (button.disabled) return 'disabled';
        button.click();
        return 'clicked';
      })()`, userGesture)
      return result === 'clicked' ? result : null
    }, timeoutMs)
    return clicked === 'clicked'
  }

  async setInput(ariaLabel, value) {
    const result = await this.evaluate(`(() => {
      const element = document.querySelector('input[aria-label=' + ${JSON.stringify(JSON.stringify(ariaLabel))} + ']');
      if (!element) return 'missing';
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set;
      setter.call(element, ${JSON.stringify(value)});
      element.dispatchEvent(new Event('input', { bubbles: true }));
      return element.value;
    })()`)
    return result === value
  }

  async close() {
    await this.cdp.send('Target.closeTarget', { targetId: this.targetId }).catch(() => undefined)
  }
}

async function attachPage(cdp, targetId) {
  const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
  const sessionId = attached.result?.sessionId
  if (typeof sessionId !== 'string') throw new Error('页面会话建立失败')
  await cdp.send('Runtime.enable', {}, sessionId)
  await cdp.send('Page.enable', {}, sessionId)
  return new Page(cdp, sessionId, targetId)
}

/** 打开一个目标并等页面完成加载。 */
async function openTarget(cdp, url, { waitForReady = true } = {}) {
  const target = await cdp.send('Target.createTarget', { url })
  const targetId = target.result?.targetId
  if (typeof targetId !== 'string') throw new Error(`浏览器没有打开 ${url}`)
  const page = await attachPage(cdp, targetId)
  if (waitForReady) {
    await pollValue(
      () => page.evaluate("document.readyState === 'complete' && document.body !== null && document.body.innerText.length > 20"),
      60_000,
    )
  }
  return page
}

/** 关掉入场弹窗并打开 DailyScreen 工作台。 */
async function openWorkbench(page, reporter, label) {
  const { assert } = reporter
  await pollValue(
    () => page.evaluate("document.readyState === 'complete' && document.body !== null && document.body.innerText.length > 50"),
    60_000,
  )
  await page.evaluate(`(() => {
    const closer = [...document.querySelectorAll('button')].find((el) => (el.getAttribute('aria-label') ?? '') === '关闭');
    if (closer !== undefined) closer.click();
  })()`)
  const entry = await page.evaluate(`(() => {
    const all = [...document.querySelectorAll('*')];
    const button = all.find((el) => (el.getAttribute('aria-label') ?? '') === 'DailyScreen' || (el.getAttribute('title') ?? '') === 'DailyScreen');
    if (button === undefined) return 'missing';
    button.click();
    return 'clicked';
  })()`)
  assert(entry === 'clicked', `${label}：侧栏出现 DailyScreen 条目并可点击（${entry}）`)
  assert(await page.waitExpression("document.querySelector('.dailyscreen-workbench') !== null", 30_000), `${label}：DailyScreen 工作台已打开`)
  assert(await page.clickButton('问财'), `${label}：工作台可以切到「问财」页签`)
  assert(await page.waitText('问财代码交接', 20_000), `${label}：问财工作区出现代码交接入口`)
}

/** 启动一个独立 headless 浏览器（可带页面助手扩展）。 */
async function launchBrowser({ devRoot, extensionDir, label, reporter }) {
  const profileDir = mkdtempSync(path.join(devRoot, extensionDir === null ? 'wencai-browser-noext-' : 'wencai-browser-'))
  const port = await freePort()
  const args = [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    // 问财结果页会自己在后台翻页；关掉后台节流，避免 20s 单页超时被误判成结构变化。
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-popup-blocking',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    // 即使夹具安装失败，测试浏览器也无法访问实际的问财域名。
    '--no-proxy-server',
    '--host-resolver-rules=MAP *.iwencai.com ~NOTFOUND, MAP iwencai.com ~NOTFOUND',
    '--lang=zh-CN',
    'about:blank',
  ]
  if (extensionDir !== null) {
    args.splice(4, 0, `--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`)
  }
  const browser = spawn(findBrowser(), args, { stdio: 'ignore', windowsHide: true })
  const cdp = await connectBrowser(port)
  const fixtureQueries = await installFixture(cdp)
  reporter.ok(`${label}：独立 headless 浏览器已启动（profile ${path.basename(profileDir)}，${extensionDir === null ? '未加载页面助手' : '已加载页面助手'}）`)
  return { browser, cdp, profileDir, fixtureQueries }
}

async function stopBrowser({ browser, cdp, profileDir }) {
  await cdp.send('Browser.close').catch(() => undefined)
  cdp.close()
  await waitFor(() => browser.exitCode !== null, 15_000)
  spawnSync('taskkill', ['/pid', String(browser.pid), '/T', '/F'], { stdio: 'ignore' })
  rmSync(profileDir, { recursive: true, force: true })
}

/** 在独立浏览器的各个页面请求发出前装好问财夹具。 */
async function installFixture(cdp) {
  const queries = []
  cdp.on('Target.attachedToTarget', ({ sessionId, targetInfo }) => {
    void (async () => {
      try {
        if (targetInfo.type === 'page') {
          await cdp.send('Fetch.enable', { patterns: [{ urlPattern: `${WENCAI_ORIGIN}/*` }] }, sessionId)
        }
      } finally {
        await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId)
      }
    })()
  })
  cdp.on('Fetch.requestPaused', ({ requestId, request, resourceType }, sessionId) => {
    if (resourceType !== 'Document') {
      void cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId)
      return
    }
    const query = new URL(request.url).searchParams.get('w')
    const options = query === SINGLE_QUERY ? { total: 7 } : { total: 123, pageSize: 50 }
    queries.push(query)
    const html = fixtureHtml.replace('<script>', `<script>window.__fixture = ${JSON.stringify(options)}</script>
<script>`)
    void cdp.send('Fetch.fulfillRequest', {
      requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
      body: Buffer.from(html).toString('base64'),
    }, sessionId)
  })
  const attached = await cdp.send('Target.setAutoAttach', {
    autoAttach: true, waitForDebuggerOnStart: true, flatten: true,
    filter: [{ type: 'page' }, { exclude: true }],
  })
  if (attached.error) throw new Error('无法为测试页面安装问财夹具')
  return queries
}

/** 打开实际扩展的确认页。自动化把有待确认请求的测试标签页视为当前标签页。 */
async function approveWorkbench(cdp, extensionDir, origin, reporter, label) {
  const { key } = JSON.parse(readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'))
  // Chromium 取公钥 SHA-256 的前 16 字节，把十六进制位映射到 a–p。
  const id = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32)
    .replace(/./g, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)))
  const approval = await openTarget(cdp, 'about:blank', { waitForReady: false })
  try {
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        if (location.protocol !== 'chrome-extension:') return;
        const query = chrome.tabs.query.bind(chrome.tabs);
        chrome.tabs.query = async (options) => {
          if (!options.active) return query(options);
          for (const tab of await query({})) {
            const reply = await chrome.tabs.sendMessage(tab.id, {type:'pending-workbench'}).catch(() => null);
            if (reply?.origin === ${JSON.stringify(origin)}) return [tab];
          }
          return [];
        };
      })()`,
    }, approval.sessionId)
    await cdp.send('Page.navigate', { url: `chrome-extension://${id}/connect.html` }, approval.sessionId)
    reporter.require(await approval.waitText(origin, 15_000), `${label}：扩展确认页显示准确的工作台来源`)
    reporter.require(await approval.clickButton('允许连接'), `${label}：在实际扩展页面确认来源`)
    reporter.require(await approval.waitText('已连接，可以回到', 15_000), `${label}：扩展保存来源并反馈成功`)
  } finally {
    await approval.close()
  }
}

async function openResults(page, query, reporter, label, firstConnection) {
  const { require } = reporter
  require(await page.setInput('问财问句', query), `${label}：填写夹具问句「${query}」`)
  const action = firstConnection ? '连接' : '打开问财结果页'
  require(await page.clickButton(action), `${label}：点「${action}」`)
  if (firstConnection) {
    require(await page.waitText('等待确认连接', 15_000), `${label}：新来源等待浏览器助手确认`)
    require(!(await page.text()).includes('结果页 · 声明'), `${label}：确认前工作台没有收到结果页信息`)
    await firstConnection()
  }
  return waitResults(page, query, reporter, label)
}

async function waitResults(page, query, reporter, label) {
  const declared = await pollValue(async () => {
    const text = await page.text()
    if (!text.includes('页面助手已连接') || !text.includes(`问句「${query}」`)) return null
    const match = text.match(/结果页 · 声明 (\d+) 只/)
    return match === null ? null : Number(match[1])
  }, 20_000)
  reporter.require(declared !== null && declared > 0, `${label}：已连接并读到「${query}」总数（${declared ?? '未出现'}）`)
  return declared
}

/** 点读取并采样进度，返回 UI 上的结果摘要。 */
async function readComplete(page, reporter, label) {
  const { assert } = reporter
  assert(await page.clickButton('读取当前完整结果'), `${label}：点「读取当前完整结果」`)
  let maxPage = 0
  let totalPages = null
  let sawProgress = false
  const summary = await pollValue(async () => {
    const snapshot = await page.evaluate(`(() => {
      const card = document.querySelector('[data-wencai-result]');
      const text = document.body.innerText;
      const progress = text.match(/第 (\\d+) \\/ (\\d+) 页/);
      return {
        state: card?.dataset.wencaiResult ?? null,
        cardText: card?.innerText ?? '',
        page: progress ? Number(progress[1]) : null,
        totalPages: progress ? Number(progress[2]) : null,
      };
    })()`)
    if (snapshot.page !== null) {
      sawProgress = true
      maxPage = Math.max(maxPage, snapshot.page)
      totalPages = snapshot.totalPages
    }
    if (snapshot.state === null) return null
    return { ...snapshot, maxPage, totalPages, sawProgress }
  }, 300_000)
  assert(summary !== null, `${label}：读取返回并在界面显示结果`)
  if (summary === null) return null
  assert(summary.state === 'complete', `${label}：读取被判定为完整（${summary.state}）`)
  if (summary.state !== 'complete') {
    reporter.bad(`${label}：${summary.cardText}`)
    return null
  }
  const codes = Number((summary.cardText.match(/(\d+) 个代码/) ?? [])[1] ?? 0)
  const declared = Number((summary.cardText.match(/声明总数 (\d+)/) ?? [])[1] ?? 0)
  const pagesRead = Number((summary.cardText.match(/读 (\d+) 页/) ?? [])[1] ?? 0)
  assert(codes > 0 && codes === declared, `${label}：界面显示 ${codes} 个代码与声明总数 ${declared} 一致`)
  const progressText = summary.sawProgress ? `读到第 ${summary.maxPage}/${summary.totalPages ?? '?'} 页` : `结果卡记录 ${pagesRead} 页`
  reporter.ok(`${label}：${progressText}；结果 ${codes} 个代码（声明 ${declared}）`)
  return { codes, declared, pagesRead, maxPage: summary.maxPage, totalPages: summary.totalPages, sawProgress: summary.sawProgress }
}

async function candidateTotal(origin, cookie) {
  const response = await requestJson(origin, '/dailyscreen/api/candidates?limit=1', undefined, cookie)
  return response.body?.total ?? null
}

async function draftState(origin, cookie) {
  const response = await requestJson(origin, '/dailyscreen/api/import/draft', undefined, cookie)
  return response.body ?? null
}

/** 等下载目录里出现 txt 并读回内容。 */
async function waitDownloadedTxt(downloadDir, timeoutMs = 60_000) {
  const file = await pollValue(() => {
    if (!existsSync(downloadDir)) return null
    const found = readdirSync(downloadDir).filter((name) => name.toLowerCase().endsWith('.txt'))
    return found.length === 0 ? null : found.sort().at(-1)
  }, timeoutMs)
  if (file === null) return null
  const full = path.join(downloadDir, file)
  let previous = -1
  for (let index = 0; index < 40; index += 1) {
    const size = existsSync(full) ? readFileSync(full).length : 0
    if (size > 0 && size === previous) break
    previous = size
    await wait(250)
  }
  return { name: file, body: readFileSync(full, 'utf8') }
}

/** 未安装页面助手时的连接状态：明确说明下一步且仍能下载助手包。 */
async function verifyMissingAssistant({ origin, token, devRoot, reporter, label }) {
  const { assert } = reporter
  const launched = await launchBrowser({ devRoot, extensionDir: null, label: `${label}（未安装助手）`, reporter })
  let page = null
  try {
    page = await openTarget(launched.cdp, `${origin}/?token=${encodeURIComponent(token)}`)
    await openWorkbench(page, reporter, `${label}（未安装助手）`)
    assert(await page.setInput('问财问句', SINGLE_QUERY), `${label}：未安装助手时仍可填入问句`)
    assert(await page.clickButton('连接'), `${label}：未安装助手时仍可发起连接`)
    const missing = await page.waitText('没有检测到页面助手', 20_000)
    assert(missing, `${label}：未连接时明确显示「没有检测到页面助手」`)
    const nextStep = await page.text()
    assert(nextStep.includes('下载页面助手（ZIP）'), `${label}：未连接时给出下载页面助手的入口`)
    assert(nextStep.includes('安装或更新助手后'), `${label}：未连接时给出具体的下一步`)
    return { missing: true }
  } finally {
    if (page !== null) await page.close().catch(() => undefined)
    await stopBrowser(launched)
  }
}

/**
 * 主核对。
 * @returns 实际观察到的结果，供工单证据记录。
 */
export async function verifyWencaiWeb({ origin, token, cookie, label, reporter, devRoot }) {
  const { assert, require } = reporter
  const facts = { fixture: 'wencai-result-fixture.html', single: null, multi: null, handoff: null, txt: null, missingAssistant: null }
  const downloadDir = mkdtempSync(path.join(devRoot, 'wencai-downloads-'))
  let launched
  let workbench = null
  try {
    const assistant = await fetch(`${origin}/dailyscreen/api/wencai/assistant.zip`, {
      headers: { cookie },
    })
    require(assistant.ok, `${label}：下载通用页面助手（HTTP ${assistant.status}）`)
    const zipPath = path.join(downloadDir, 'assistant.zip')
    writeFileSync(zipPath, Buffer.from(await assistant.arrayBuffer()))
    const extracted = spawnSync('tar', ['-xf', zipPath, '-C', downloadDir], { windowsHide: true })
    const extensionDir = path.join(downloadDir, 'dailyscreen-wencai-assistant')
    require(extracted.status === 0 && existsSync(path.join(extensionDir, 'manifest.json')), `${label}：解压页面助手`)
    launched = await launchBrowser({ devRoot, extensionDir, label, reporter })
    const { cdp } = launched
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir, eventsEnabled: true })

    workbench = await openTarget(cdp, `${origin}/?token=${encodeURIComponent(token)}`)
    await openWorkbench(workbench, reporter, label)
    await workbench.evaluate("document.querySelector('#root [data-wencai-connection] details').open = true")
    assert(await workbench.clickButton('下载页面助手（ZIP）'), `${label}：从当前工作台下载页面助手`)
    assert(await waitFor(() => existsSync(path.join(downloadDir, 'dailyscreen-wencai-assistant.zip')), 15_000),
      `${label}：浏览器收到通用 ZIP`)
    const candidatesBefore = await candidateTotal(origin, cookie)
    assert(typeof candidatesBefore === 'number', `${label}：读取前可访问候选队列（total ${candidatesBefore}）`)

    // 3) 单页查询：读取、交接、草稿、TXT 完整链路。
    const singleDeclared = await openResults(workbench, SINGLE_QUERY, reporter, label,
      () => approveWorkbench(cdp, extensionDir, origin, reporter, label))
    const singleRead = await readComplete(workbench, reporter, label)
    facts.single = singleRead === null ? null : { declared: singleDeclared, ...singleRead }
    if (singleRead === null) return facts
    // 结果卡的代码预览（最多 24 个）。单页验收查询只有几个代码，预览就是完整集合。
    const previewCodes = await workbench.evaluate(`(() => {
      const card = document.querySelector('[data-wencai-result]');
      return card === null ? [] : [...card.querySelectorAll('.ds-wencai-codes span')]
        .map((element) => (element.textContent ?? '').trim())
        .filter((text) => /^\\d{6}$/.test(text));
    })()`)
    const afterReadCandidates = await candidateTotal(origin, cookie)
    assert(afterReadCandidates === candidatesBefore, `${label}：仅读取不发布候选（${candidatesBefore} → ${afterReadCandidates}）`)

    // 草稿是用户正在编辑的对象，测试库里可能已有内容：追加只补草稿里还没有的代码。
    const draftBefore = await draftState(origin, cookie)
    const existingLines = (draftBefore?.draft?.body ?? '').split('\n').filter((line) => line.trim() !== '')
    assert(await workbench.clickButton('传入导入页'), `${label}：点「传入导入页」`)
    assert(await workbench.waitExpression("document.querySelector('[data-ds-page=\"import\"]:not([hidden])') !== null", 20_000),
      `${label}：交接后切到导入工作区`)
    const prefills = existingLines.length === 0
    if (!prefills) {
      assert(await workbench.waitText('新交接', 20_000), `${label}：已有草稿时，草稿卡显示一次新交接`)
      const handoff = (await draftState(origin, cookie))?.handoff
      assert(handoff?.codeCount === singleRead.declared, `${label}：待处理交接包含 ${singleRead.declared} 个代码`)
      assert(await workbench.waitText('预填：', 20_000), `${label}：草稿卡显示待处理代码预览`)
    }
    const afterHandoffCandidates = await candidateTotal(origin, cookie)
    assert(afterHandoffCandidates === candidatesBefore, `${label}：登记交接不发布候选（${candidatesBefore} → ${afterHandoffCandidates}）`)

    if (!prefills) assert(await workbench.clickButton('追加到草稿'), `${label}：用户选择「追加到草稿」`)
    const expectedDraft = [...existingLines]
    for (const code of previewCodes) if (!expectedDraft.includes(code)) expectedDraft.push(code)
    const revisionBefore = draftBefore?.draft?.revision ?? 0
    const draft = await pollValue(async () => {
      const state = await draftState(origin, cookie)
      const lines = (state?.draft?.body ?? '').split('\n').filter((line) => line.trim() !== '')
      if ((state?.draft?.revision ?? 0) <= revisionBefore || state?.handoff !== null) return null
      if (previewCodes.length === singleRead.declared) {
        return JSON.stringify(lines) === JSON.stringify(expectedDraft) ? state : null
      }
      return existingLines.every((line) => lines.includes(line)) ? state : null
    }, 30_000)
    assert(draft !== null, `${label}：${prefills ? '空草稿一键预填' : '追加后草稿保存完整'}（修订 ${revisionBefore} → ${draft?.draft?.revision ?? '未变'}）`)
    const draftCodes = (draft?.draft?.body ?? '').split('\n').filter((line) => line.trim() !== '')
    assert(existingLines.every((line) => draftCodes.includes(line)), `${label}：追加保留草稿里已有的 ${existingLines.length} 个代码`)
    if (previewCodes.length === singleRead.declared) {
      assert(JSON.stringify(draftCodes) === JSON.stringify(expectedDraft), `${label}：追加后草稿 = 原有内容 + 新交接代码（${draftCodes.length} 行）`)
    }
    assert(draftCodes.every((code) => /^\d{6}$/.test(code)), `${label}：草稿保留 6 位代码（含前导零）`)
    facts.handoff = {
      count: singleRead.declared,
      existingDraftLines: existingLines.length,
      draftLinesAfter: draftCodes.length,
      firstCodes: draftCodes.slice(0, 5),
    }
    const afterDraftCandidates = await candidateTotal(origin, cookie)
    assert(afterDraftCandidates === candidatesBefore, `${label}：保存草稿仍不发布候选（${candidatesBefore} → ${afterDraftCandidates}）`)

    // 4) TXT：使用宿主公共文件保存能力（Web 走浏览器下载），内容和这次读取是同一集合。
    assert(await workbench.clickButton('问财'), `${label}：切回问财工作区`)
    assert(await workbench.waitText('读取结果', 20_000), `${label}：切回后仍显示上一次读取结果`)
    assert(await workbench.clickButton('下载 TXT', { exact: false }), `${label}：点「下载 TXT」`)
    const downloaded = await waitDownloadedTxt(downloadDir)
    assert(downloaded !== null, `${label}：浏览器下载得到 TXT（${downloaded?.name ?? '没有文件'}）`)
    if (downloaded !== null) {
      const txtCodes = downloaded.body.split('\n').filter((line) => line.trim() !== '')
      assert(txtCodes.length === singleRead.declared, `${label}：TXT 行数与读取结果一致（${txtCodes.length}/${singleRead.declared}）`)
      if (previewCodes.length === singleRead.declared) {
        assert(JSON.stringify([...txtCodes].sort()) === JSON.stringify([...previewCodes].sort()), `${label}：TXT 与读取结果是同一代码集合`)
      }
      facts.txt = { file: downloaded.name, lines: txtCodes.length, bytes: downloaded.body.length }
      assert(await workbench.waitText('已交给浏览器下载', 10_000), `${label}：宿主公共文件服务已接收 TXT 下载`)
    }

    // 5) 同一连接导航到多页夹具并核对完整性。
    require(await workbench.clickButton('连接'), `${label}：切回后只需点「连接」`)
    await waitResults(workbench, SINGLE_QUERY, reporter, label)
    assert(launched.fixtureQueries.length === 1, `${label}：复用已确认连接且无需重新打开结果页`)
    const multiDeclared = await openResults(workbench, MULTI_QUERY, reporter, label)
    const multiRead = await readComplete(workbench, reporter, label)
    if (multiRead !== null) {
      facts.multi = { declared: multiDeclared, ...multiRead }
      if (multiDeclared !== null && multiDeclared > 50) {
        assert(multiRead.pagesRead >= 2, `${label}：多页查询实际读了至少 2 页（${multiRead.pagesRead}）`)
        if (multiRead.totalPages !== null) {
          assert(multiRead.pagesRead === multiRead.totalPages, `${label}：结果卡页数与进度总页数一致（${multiRead.pagesRead}/${multiRead.totalPages}）`)
        }
      }
      assert(await workbench.clickButton('传入导入页'), `${label}：多页结果交接到已有草稿`)
      assert(await workbench.waitText('新交接', 20_000), `${label}：已有草稿时等待用户选择`)
      const pending = await draftState(origin, cookie)
      assert(pending?.handoff?.codeCount === multiRead.codes && pending?.draft?.body === draft?.draft?.body,
        `${label}：交接保留原草稿及全部待处理代码`)
      assert(await workbench.clickButton('保留当前编辑'), `${label}：可保留现有草稿`)
      const kept = await pollValue(async () => {
        const state = await draftState(origin, cookie)
        return state?.handoff === null ? state : null
      }, 20_000)
      assert(kept?.draft?.body === draft?.draft?.body, `${label}：保留当前编辑后正文不变`)
    }
    facts.fixtureNavigations = launched.fixtureQueries
    assert(JSON.stringify(launched.fixtureQueries) === JSON.stringify([SINGLE_QUERY, MULTI_QUERY]),
      `${label}：仅回放两个结果页夹具`)
  } finally {
    if (workbench !== null) await workbench.close().catch(() => undefined)
    if (launched) await stopBrowser(launched)
    rmSync(downloadDir, { recursive: true, force: true })
  }

  try {
    facts.missingAssistant = await verifyMissingAssistant({ origin, token, devRoot, reporter, label })
  } catch (error) {
    reporter.bad(`${label}：未安装页面助手的连接状态核对失败：${error instanceof Error ? error.message : String(error)}`)
  }
  return facts
}

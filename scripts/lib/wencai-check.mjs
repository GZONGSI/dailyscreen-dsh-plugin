/**
 * 工单 04 的离线 Web 回归。隔离宿主与浏览器运行实际助手包，问财请求由本地夹具应答。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import {
  closeHeadlessBrowser,
  connectBrowser,
  freePort,
  launchHeadlessBrowser,
  pollValue,
} from './headless-browser.mjs'
import { requestJson, wait, waitFor, hostPageUrl } from './isolation.mjs'

export const SINGLE_QUERY = '单页夹具'
export const MULTI_QUERY = '多页夹具'
export const INCOMPLETE_QUERY = '不完整夹具'
export const CHIP_QUERY = '多条件夹具'
export const EMPTY_QUERY = '空结果夹具'
export const LOGIN_QUERY = '登录夹具'

const INTRO_TEXT = '读出问财结果中的股票代码，加入导入页的待提交列表或下载 TXT。'
/** 主区 380px 窄布局可能把侧栏改成覆盖层；截图前把工作台移出这个宽度。 */
const NARROW_SIDEBAR_PX = 285
const MAIN_WORKBENCH = '.dailyscreen-workbench[data-dailyscreen-surface="main"]'
const FORBIDDEN_PANEL_TEXT = [
  'Web · 页面助手',
  'Desktop · 受管页面',
  '页面状态：',
  '当前地址：',
  '声明总数',
  '读 1 页',
  '受管页面：',
  '第 1 次创建',
  'iwencai.com',
]
const WENCAI_ORIGIN = 'https://www.iwencai.com'
const fixtureHtml = readFileSync(new URL('../../tests/fixtures/wencai-result-fixture.html', import.meta.url), 'utf8')

/** 夹具按当前问句回放的结果形状；所有查询都走本地拦截，不会访问真实问财。 */
function fixtureOptions(query) {
  if (query === MULTI_QUERY) return { total: 123, pageSize: 50 }
  if (query === INCOMPLETE_QUERY) return { total: 7, declared: 9 }
  // 真实页面「120日新高，非北交所，非新股」：条件标签 104 个，结果标题 103 个。
  if (query === CHIP_QUERY) return { total: 103, pageSize: 50, chip: 104 }
  if (query === EMPTY_QUERY) return { total: 0 }
  if (query === LOGIN_QUERY) return { login: true }
  return { total: 7 }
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
          const accessible = (element.getAttribute('aria-label') ?? '').trim();
          return ${exact ? 'label === target || accessible === target' : 'label.includes(target) || accessible.includes(target)'};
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
      element.focus();
      return element.value;
    })()`)
    return result === value
  }

  /** 在真实键盘事件下提交表单，用于核对「问句输入按 Enter 提交」。 */
  async pressEnter() {
    await this.pressKey('Enter', 'Enter', 13, true)
  }

  async pressTab() {
    await this.pressKey('Tab', 'Tab', 9, false)
  }

  async pressKey(key, code, keyCode, withText) {
    const base = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }
    await this.cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown', ...base, ...(withText ? { text: '\r', unmodifiedText: '\r' } : {}),
    }, this.sessionId)
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, this.sessionId)
  }

  async setViewport(width, height) {
    await this.cdp.send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: false,
    }, this.sessionId)
  }

  async screenshot(filePath) {
    mkdirSync(path.dirname(filePath), { recursive: true })
    const reply = await this.cdp.send('Page.captureScreenshot', { format: 'png' }, this.sessionId)
    const data = reply.result?.data
    if (typeof data !== 'string') throw new Error('页面截图失败')
    writeFileSync(filePath, Buffer.from(data, 'base64'))
    return filePath
  }

  /** 截取承载问财面板的那个工作台；避免命中同时挂载的其它工作台实例。 */
  async screenshotWorkbench(filePath) {
    const rect = await this.evaluate(`(() => {
      const workbench = document.querySelector('[data-wencai-narrow="true"]')
        ?? document.querySelector(${JSON.stringify(MAIN_WORKBENCH)})
        ?? document.querySelector('.dailyscreen-workbench');
      if (!workbench) return null;
      const bounds = workbench.getBoundingClientRect();
      return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    })()`)
    if (rect === null) throw new Error('截图工作台不存在')
    mkdirSync(path.dirname(filePath), { recursive: true })
    const reply = await this.cdp.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 },
    }, this.sessionId)
    const data = reply.result?.data
    if (typeof data !== 'string') throw new Error('工作台截图失败')
    writeFileSync(filePath, Buffer.from(data, 'base64'))
    return filePath
  }

  /** 当前问财面板的可核对状态；只读取 data 属性和可见行为。 */
  async panel() {
    return await this.evaluate(`(() => {
      const panel = document.querySelector('#root [data-wencai-workspace]');
      if (!panel) return null;
      const result = panel.querySelector('[data-wencai-result]');
      const install = panel.querySelector('[data-wencai-install]');
      const read = panel.querySelector('[data-wencai-read]');
      const toolbar = panel.querySelector('[data-wencai-toolbar]');
      return {
        desktopToolbar: panel.dataset.wencaiMode === 'desktop' ? {
          width: toolbar?.clientWidth ?? 0,
          height: toolbar?.clientHeight ?? 0,
          shared: !!toolbar && toolbar.contains(read) && toolbar.contains(result?.querySelector('summary') ?? null)
            && toolbar.contains(result?.querySelector('[data-wencai-primary]') ?? null),
        } : null,
        text: panel.innerText,
        connection: panel.getAttribute('data-wencai-connection'),
        pageState: panel.getAttribute('data-wencai-page-state'),
        declaredTotal: panel.getAttribute('data-wencai-declared-total'),
        query: panel.getAttribute('data-wencai-query'),
        resultState: result ? result.getAttribute('data-wencai-result') : null,
        resultCodes: result ? result.getAttribute('data-wencai-result-codes') : null,
        resultDeclared: result ? result.getAttribute('data-wencai-result-declared') : null,
        resultPages: result ? result.getAttribute('data-wencai-result-pages') : null,
        resultText: result ? result.innerText : '',
        resultCount: panel.querySelectorAll('[data-wencai-result]').length,
        resultActions: result ? [...result.querySelectorAll('button')].map((el) => (el.innerText ?? '').trim()) : [],
        resultDetails: result ? [...result.querySelectorAll('details')].map((el) => ({
          label: (el.querySelector('summary')?.innerText ?? '').trim(),
          open: el.open,
        })) : [],
        readDisabled: read ? read.disabled : null,
        primaryEnabled: [...panel.querySelectorAll('[data-wencai-primary]')]
          .filter((el) => !el.disabled && el.offsetParent !== null).length,
        install: install ? { open: install.open, text: install.innerText } : null,
        installCount: panel.querySelectorAll('[data-wencai-install]').length,
        pending: panel.querySelector('[data-wencai-pending-handoff]') !== null,
        buttons: [...panel.querySelectorAll('button')].map((el) => (el.innerText ?? '').trim()).filter(Boolean),
      };
    })()`)
  }

  /** 展开首次安装说明；关闭状态返回 false。 */
  async openInstall() {
    return await this.evaluate(`(() => {
      const details = document.querySelector('#root [data-wencai-install]');
      if (!details) return false;
      if (!details.open) details.querySelector('summary')?.click();
      return details.open;
    })()`)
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
  assert(await page.clickButton('问财选股'), `${label}：工作台可以切到「问财」页签`)
  assert(await page.waitExpression("document.querySelector('#root [data-wencai-workspace]') !== null", 20_000),
    `${label}：问财工作区已打开`)
  assert(await page.waitText('读出问财结果中的股票代码，加入导入页的待提交列表或下载 TXT。', 20_000),
    `${label}：问财面板用一句话说明用途`)
}

/** 关掉 DSH 首次使用的欢迎层，避免它盖在受限宽度的问财面板上。 */
async function dismissWelcome(page) {
  await page.evaluate(`(() => {
    const closer = [...document.querySelectorAll('button')].find((el) => (el.getAttribute('aria-label') ?? '') === '关闭');
    if (closer !== undefined) closer.click();
  })()`)
  await page.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
  await new Promise((resolve) => setTimeout(resolve, 300))
}

/** 启动一个独立 headless 浏览器（可带页面助手扩展）。 */
async function launchBrowser({ devRoot, extensionDir, label, reporter }) {
  const profileDir = mkdtempSync(path.join(devRoot, extensionDir === null ? 'wencai-browser-noext-' : 'wencai-browser-'))
  const port = await freePort()
  const extraArgs = [
    // 问财结果页会自己在后台翻页；关掉后台节流，避免 20s 单页超时被误判成结构变化。
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-popup-blocking',
    // 即使夹具安装失败，测试浏览器也无法访问实际的问财域名。
    '--no-proxy-server',
    '--host-resolver-rules=MAP *.iwencai.com ~NOTFOUND, MAP iwencai.com ~NOTFOUND',
    '--lang=zh-CN',
  ]
  if (extensionDir !== null) {
    extraArgs.push(`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`)
  }
  const browser = launchHeadlessBrowser({ port, profileDir, extraArgs })
  let cdp = null
  try {
    cdp = await connectBrowser(port)
    const fixtureQueries = await installFixture(cdp)
    reporter.ok(`${label}：独立 headless 浏览器已启动（profile ${path.basename(profileDir)}，${extensionDir === null ? '未加载页面助手' : '已加载页面助手'}）`)
    return { browser, cdp, profileDir, fixtureQueries, devRoot }
  } catch (cause) {
    // 连接或夹具安装失败时还没有调用方拿得到句柄；在这里关浏览器、删 Profile。
    await closeHeadlessBrowser({ browser, cdp, profileDir, rootDir: devRoot }).catch(() => undefined)
    throw cause
  }
}

async function stopBrowser({ browser, cdp, profileDir, devRoot }) {
  await closeHeadlessBrowser({ browser, cdp, profileDir, rootDir: devRoot })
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
    const options = fixtureOptions(query)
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

/** 保证工作台停留在问财页签；交接后测试会落在导入页。 */
async function ensureWencaiPage(page, reporter, label) {
  const active = await page.evaluate("document.querySelector('#root [data-ds-page=\"wencai\"]:not([hidden])') !== null")
  if (active) return
  reporter.require(await page.clickButton('问财选股'), `${label}：切到问财页签`)
  reporter.require(await page.waitExpression("document.querySelector('#root [data-ds-page=\"wencai\"]:not([hidden])') !== null", 10_000),
    `${label}：问财页签已显示`)
}

/** 在问句输入里按 Enter 提交，覆盖表单键盘路径。 */
async function submitQuery(page, query, reporter, label) {
  const { require } = reporter
  await ensureWencaiPage(page, reporter, label)
  require(await page.setInput('问财问句', query), `${label}：填写夹具问句「${query}」`)
  require(await page.evaluate(`(() => {
    const input = document.querySelector('input[aria-label="问财问句"]');
    if (!input) return false;
    input.focus();
    return document.activeElement === input;
  })()`), `${label}：问句输入可获得焦点`)
  await page.pressEnter()
}

async function openResults(page, query, reporter, label, firstConnection) {
  const { require } = reporter
  if (firstConnection) {
    require(await page.setInput('问财问句', query), `${label}：填写夹具问句「${query}」`)
    require(await page.clickButton('连接'), `${label}：点「连接」`)
    const before = await pollValue(async () => {
      const snapshot = await page.panel()
      return snapshot?.connection === 'approval' ? snapshot : null
    }, 15_000)
    require(before !== null, `${label}：新来源等待浏览器助手确认`)
    require(before.resultCount === 0, `${label}：确认前不显示读取结果`)
    require(before.pageState !== 'results', `${label}：确认前工作台没有收到结果页状态`)
    // 等待确认时再按 Enter 不应让正在握手的问财标签页转到新地址；确认后仍应回到原查询。
    await submitQuery(page, MULTI_QUERY, reporter, label)
    await wait(500)
    const duringApproval = await page.panel()
    require(duringApproval?.connection === 'approval', `${label}：等待确认时再次提交仍停在确认步骤`)
    require(await page.setInput('问财问句', SINGLE_QUERY), `${label}：确认前恢复待审批问句`)
    await firstConnection()
  } else {
    await submitQuery(page, query, reporter, label)
  }
  return waitResults(page, query, reporter, label)
}

async function waitResults(page, query, reporter, label) {
  const snapshot = await pollValue(async () => {
    const current = await page.panel()
    if (current === null) return null
    if (current.connection !== 'connected' && current.connection !== 'done') return null
    if (current.pageState !== 'results') return null
    if (current.query !== query) return null
    const total = Number(current.declaredTotal)
    return Number.isInteger(total) ? current : null
  }, 20_000)
  reporter.require(snapshot !== null, `${label}：已连接并读到「${query}」结果页（${snapshot?.declaredTotal ?? '未出现'}）`)
  if (snapshot === null) return null
  const total = Number(snapshot.declaredTotal)
  reporter.require(total > 0, `${label}：结果页声明总数大于零（${total}）`)
  return total
}

async function waitZeroResults(page, query, reporter, label) {
  const snapshot = await pollValue(async () => {
    const current = await page.panel()
    if (current === null || current.query !== query) return null
    return current.declaredTotal === '0' ? current : null
  }, 20_000)
  reporter.require(snapshot !== null, `${label}：读到「${query}」零结果页面（${snapshot?.declaredTotal ?? '未出现'}）`)
  return snapshot
}

async function waitLogin(page, reporter, label) {
  const snapshot = await pollValue(async () => {
    const current = await page.panel()
    // 登录页的提取器有意把 query 置为 null；这里只按页面状态等待。
    return current?.pageState === 'login' ? current : null
  }, 20_000)
  reporter.require(snapshot !== null, `${label}：探测到登录页（${snapshot?.pageState ?? '未出现'}）`)
  return snapshot
}

/** 面板只能出现用户任务信息；技术状态通过 data 属性核对，不显示。 */
async function assertCleanPanel(page, label, reporter) {
  const snapshot = await page.panel()
  reporter.assert(snapshot !== null, `${label}：问财面板存在`)
  if (snapshot === null) return null
  for (const forbidden of FORBIDDEN_PANEL_TEXT) {
    reporter.assert(!snapshot.text.includes(forbidden), `${label}：面板不显示「${forbidden}」`)
  }
  reporter.assert(snapshot.primaryEnabled <= 1,
    `${label}：每个阶段最多一个可用的主操作（${snapshot.primaryEnabled}）`)
  reporter.assert(snapshot.resultCount <= 1, `${label}：最多只有一个读取结果区（${snapshot.resultCount}）`)
  return snapshot
}

/** 约 380px 会话右栏不横向滚动；按钮和代码区可换行。 */
async function assertNoHorizontalOverflow(page, label, reporter) {
  const widths = await page.evaluate(`(() => {
    const narrow = document.querySelector('[data-wencai-narrow="true"]');
    const workbench = narrow ?? document.querySelector(${JSON.stringify(MAIN_WORKBENCH)});
    const panel = (workbench ?? document).querySelector('[data-wencai-workspace]');
    const pageEl = panel?.closest('.ds-page') ?? null;
    return {
      workbench: workbench ? Math.round(workbench.getBoundingClientRect().width) : null,
      panel: panel ? { client: panel.clientWidth, scroll: panel.scrollWidth } : null,
      page: pageEl ? { client: pageEl.clientWidth, scroll: pageEl.scrollWidth } : null,
    };
  })()`)
  reporter.assert(widths.panel !== null && widths.panel.scroll <= widths.panel.client + 1,
    `${label}：问财面板在 ${widths.workbench}px 工作台下没有横向溢出（${widths.panel?.scroll}/${widths.panel?.client}）`)
  reporter.assert(widths.page !== null && widths.page.scroll <= widths.page.client + 1,
    `${label}：问财页容器在 ${widths.workbench}px 工作台下没有横向溢出（${widths.page?.scroll}/${widths.page?.client}）`)
}

/** 保持宿主窗口不变，把工作台限制为会话右栏的 380px 宽；截图裁到工作台本身。 */
async function narrowWorkbench(page, reporter, label) {
  reporter.require(await waitFor(() => page.evaluate(`(() => {
    const workbench = document.querySelector(${JSON.stringify(MAIN_WORKBENCH)})
      ?? document.querySelector('.dailyscreen-workbench');
    if (!workbench) return false;
    workbench.dataset.wencaiNarrow = 'true';
    workbench.dataset.wencaiOriginalSurface = workbench.getAttribute('data-dailyscreen-surface') ?? '';
    workbench.setAttribute('data-dailyscreen-surface', 'session');
    workbench.style.width = '380px';
    workbench.style.maxWidth = '380px';
    workbench.style.height = '100vh';
    workbench.style.minHeight = '100vh';
    // 主区在窄布局下可能把侧栏改成覆盖层；把工作台移出侧栏，截图才能只看面板。
    if (workbench.getBoundingClientRect().x < 10) {
      workbench.style.marginInlineStart = '${NARROW_SIDEBAR_PX}px'
    }
    return true;
  })()`), 5_000), `${label}：可切换到 380px 工作台`)
  reporter.require(await waitFor(async () => {
    const width = await page.evaluate("document.querySelector('[data-wencai-narrow=\"true\"]')?.getBoundingClientRect().width ?? 0")
    return width >= 370 && width <= 390
  }, 5_000), `${label}：工作台实际宽度约为 380px`)
}

async function restoreWorkbench(page, reporter, label) {
  reporter.require(await page.evaluate(`(() => {
    const workbench = document.querySelector('[data-wencai-narrow="true"]')
      ?? document.querySelector(${JSON.stringify(MAIN_WORKBENCH)});
    if (!workbench) return false;
    workbench.style.width = '';
    workbench.style.maxWidth = '';
    workbench.style.height = '';
    workbench.style.minHeight = '';
    workbench.style.marginInlineStart = '';
    const original = workbench.dataset.wencaiOriginalSurface;
    if (original) workbench.setAttribute('data-dailyscreen-surface', original);
    delete workbench.dataset.wencaiOriginalSurface;
    delete workbench.dataset.wencaiNarrow;
    return true;
  })()`), `${label}：可恢复工作台宽度`)
  await waitFor(async () => {
    const width = await page.evaluate("document.querySelector('.dailyscreen-workbench[data-dailyscreen-surface=\"main\"]')?.getBoundingClientRect().width ?? 0")
    return width > 700
  }, 5_000)
}

/** 点读取并采样进度，返回 UI 上的结果摘要。 */
async function readComplete(page, reporter, label) {
  const { assert } = reporter
  assert(await page.clickButton('读取结果'), `${label}：点「读取结果」`)
  let maxPage = 0
  let totalPages = null
  let sawProgress = false
  const summary = await pollValue(async () => {
    const snapshot = await page.panel()
    if (snapshot === null) return null
    const progress = snapshot.text.match(/第 (\d+) \/ (\d+) 页/)
    if (progress) {
      sawProgress = true
      maxPage = Math.max(maxPage, Number(progress[1]))
      totalPages = Number(progress[2])
    }
    if (snapshot.resultState === null) return null
    return { ...snapshot, maxPage, totalPages, sawProgress }
  }, 300_000)
  assert(summary !== null, `${label}：读取返回并在界面显示结果`)
  if (summary === null) return null
  assert(summary.resultState === 'complete', `${label}：读取被判定为完整（${summary.resultState}）`)
  if (summary.resultState !== 'complete') {
    reporter.bad(`${label}：${summary.resultText}`)
    return null
  }
  const codes = Number(summary.resultCodes)
  const declared = Number(summary.resultDeclared)
  const pagesRead = Number(summary.resultPages)
  assert(codes > 0 && codes === declared, `${label}：界面显示 ${codes} 个代码与声明总数 ${declared} 一致`)
  assert(summary.resultCount === 1, `${label}：只出现一处读取结果区（${summary.resultCount}）`)
  const occurrences = (summary.text.match(/已读取 /g) ?? []).length
  assert(occurrences === 1, `${label}：只给一处读取摘要（${occurrences}）`)
  assert(!summary.text.includes(INTRO_TEXT), `${label}：结果出现后收起首屏简介`)
  const codeDetails = summary.resultDetails.find((detail) => detail.label.startsWith('查看代码'))
  assert(codeDetails !== undefined && codeDetails.open === false, `${label}：「查看代码」默认折叠`)
  if (summary.desktopToolbar) {
    const { shared, width, height } = summary.desktopToolbar
    assert(shared, `${label}：桌面读取、预览和交接共用工具栏`)
    if (width >= 800) assert(height <= 40, `${label}：宽屏读取成功后工具栏保持单行（${height}px）`)
  }
  assert(summary.resultActions.includes('传入导入页') && summary.resultActions.includes('下载 TXT'),
    `${label}：完整结果提供交接与 TXT 操作`)
  const progressText = summary.sawProgress ? `读到第 ${summary.maxPage}/${summary.totalPages ?? '?'} 页` : `结果区记录 ${pagesRead} 页`
  reporter.ok(`${label}：${progressText}；结果 ${codes} 个代码（声明 ${declared}）`)
  return { codes, declared, pagesRead, maxPage: summary.maxPage, totalPages: summary.totalPages, sawProgress: summary.sawProgress }
}

/** 不完整结果只解释一次，且不开放交接、下载和代码预览。 */
async function readIncomplete(page, reporter, label) {
  const { assert } = reporter
  assert(await page.clickButton('读取结果'), `${label}：点「读取结果」`)
  const snapshot = await pollValue(async () => {
    const current = await page.panel()
    return current?.resultState === 'incomplete' ? current : null
  }, 300_000)
  assert(snapshot !== null, `${label}：读取返回不完整结果`)
  if (snapshot === null) return null
  assert(snapshot.resultActions.length === 0, `${label}：不完整结果不显示交接/下载（${snapshot.resultActions.join('、')}）`)
  assert(!snapshot.resultDetails.some((detail) => detail.label.startsWith('查看代码')),
    `${label}：不完整结果不显示代码预览`)
  assert(snapshot.text.includes('读取不完整'), `${label}：显示「读取不完整」`)
  assert(snapshot.readDisabled === false, `${label}：可按当前页面状态重读`)
  return snapshot
}

async function assertZeroResult(page, reporter, label) {
  const { assert } = reporter
  const snapshot = await page.panel()
  assert(snapshot !== null, `${label}：零结果面板存在`)
  if (snapshot === null) return null
  assert(snapshot.declaredTotal === '0', `${label}：读到零结果总数（${snapshot.declaredTotal}）`)
  assert(snapshot.resultCount === 0, `${label}：零结果不显示读取结果`)
  assert(snapshot.readDisabled === true, `${label}：零结果禁用读取`)
  assert(snapshot.text.includes('换一个问句'), `${label}：零结果提示换一个问句`)
  return snapshot
}

async function assertLogin(page, reporter, label) {
  const { assert } = reporter
  const snapshot = await page.panel()
  assert(snapshot !== null, `${label}：登录状态面板存在`)
  if (snapshot === null) return null
  assert(snapshot.pageState === 'login', `${label}：页面状态为登录（${snapshot.pageState}）`)
  assert(snapshot.resultCount === 0, `${label}：登录提示替代结果区`)
  assert(snapshot.readDisabled === true, `${label}：登录页禁用读取`)
  assert(snapshot.text.includes('登录') && snapshot.text.includes('重新检查连接'),
    `${label}：登录提示与重新检查入口`)
  return snapshot
}

async function candidateTotal(origin, cookie) {
  const response = await requestJson(origin, '/dailyscreen/api/candidates?limit=1', undefined, cookie)
  return response.body?.total ?? null
}

async function pendingHandoffs(origin, cookie) {
  const response = await requestJson(origin, '/dailyscreen/api/import/handoffs', undefined, cookie)
  return response.body?.sources ?? []
}

async function waitForNewHandoff(origin, cookie, previous, codeCount) {
  const ids = new Set(previous.map((source) => source.stagingId))
  return await pollValue(async () => {
    const sources = (await pendingHandoffs(origin, cookie)).filter((source) => !ids.has(source.stagingId))
    return sources.length === 1 && sources[0].codeCount === codeCount ? sources[0] : null
  }, 20_000)
}

/** 读取结果卡预览里的完整代码集合（单页夹具的预览即完整集合）。 */
async function readResultCodes(page) {
  return await page.evaluate(`(() => {
    const card = document.querySelector('[data-wencai-result="complete"] .ds-wencai-code-list');
    return card === null ? [] : [...card.querySelectorAll('span')]
      .map((element) => (element.textContent ?? '').trim())
      .filter((text) => /^\\d{6}$/.test(text));
  })()`)
}

/**
 * 在页面里记录交接请求。`before-commit` 在请求发出前断开，`after-commit` 等服务端提交后
 * 丢掉响应，用于分别覆盖“没有提交”和“已提交但结果未知”两条恢复路径。
 */
async function patchHandoffFetch(page) {
  return await page.evaluate(`(() => {
    if (window.__wencaiHandoffPatched) return true;
    window.__wencaiHandoffPatched = true;
    window.__wencaiHandoffLog = [];
    window.__wencaiHandoffMode = null;
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const body = typeof init?.body === 'string' ? init.body : '';
      if (url.includes('/dailyscreen/api/execute') && body.includes('import.handoff.receive')) {
        let request = null;
        try { request = JSON.parse(body); } catch (error) {}
        window.__wencaiHandoffLog.push({
          kind: 'execute',
          requestId: request?.requestId ?? null,
          name: request?.command?.name ?? null,
          codes: Array.isArray(request?.command?.input?.codes) ? request.command.input.codes : null,
        });
        if (window.__wencaiHandoffMode === 'before-commit') {
          window.__wencaiHandoffMode = null;
          throw new TypeError('模拟交接请求未送达');
        }
        if (window.__wencaiHandoffMode === 'after-commit') {
          window.__wencaiHandoffMode = null;
          const response = await original(input, init);
          await response.clone().arrayBuffer().catch(() => undefined);
          throw new TypeError('模拟交接响应丢失（服务端已提交）');
        }
      } else if (url.includes('/dailyscreen/api/receipt')) {
        const parsed = new URL(url, location.href);
        window.__wencaiHandoffLog.push({
          kind: 'receipt',
          requestId: parsed.searchParams.get('requestId'),
        });
      }
      return original(input, init);
    };
    return true;
  })()`)
}

async function setHandoffFailure(page, mode) {
  return await page.evaluate(`(() => {
    window.__wencaiHandoffMode = ${JSON.stringify(mode)};
    return window.__wencaiHandoffMode === ${JSON.stringify(mode)};
  })()`)
}

async function handoffLog(page) {
  return await page.evaluate('window.__wencaiHandoffLog || []')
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
async function verifyMissingAssistant({ origin, token, devRoot, reporter, label, evidenceDir }) {
  const { assert } = reporter
  const launched = await launchBrowser({ devRoot, extensionDir: null, label: `${label}（未安装助手）`, reporter })
  let page = null
  try {
    page = await openTarget(launched.cdp, await hostPageUrl(launched.cdp, origin, token))
    await openWorkbench(page, reporter, `${label}（未安装助手）`)
    await page.setViewport(1400, 900)
    await narrowWorkbench(page, reporter, `${label}（未安装助手）`)
    assert(await page.setInput('问财问句', SINGLE_QUERY), `${label}：未安装助手时仍可填入问句`)
    assert(await page.clickButton('连接'), `${label}：未安装助手时仍可发起连接`)
    const missing = await page.waitText('没有检测到页面助手', 20_000)
    assert(missing, `${label}：未连接时明确显示「没有检测到页面助手」`)
    const snapshot = await assertCleanPanel(page, `${label}（未安装助手）`, reporter)
    assert(snapshot?.installCount === 1 && snapshot.install?.open === true,
      `${label}：检测到助手缺失时重新显示并展开安装说明`)
    assert(snapshot.text.includes('下载页面助手（ZIP）'), `${label}：未连接时给出下载页面助手的入口`)
    assert(snapshot.text.includes('安装或更新助手后'), `${label}：未连接时给出具体的下一步`)
    assert(snapshot.readDisabled === true, `${label}：未连接时禁用读取`)
    await assertNoHorizontalOverflow(page, `${label}（未安装助手）`, reporter)
    await dismissWelcome(page)
    const shot = await page.screenshot(path.join(evidenceDir, 'wencai-missing-assistant.png'))
    return { missing: true, installOpen: snapshot.install.open, screenshot: shot }
  } finally {
    if (page !== null) await page.close().catch(() => undefined)
    await stopBrowser(launched)
  }
}

/**
 * 主核对。
 * @returns 实际观察到的结果，供工单证据记录。
 */
export async function verifyWencaiWeb({ origin, token, cookie, label, reporter, devRoot, evidenceDir, handoffOnly = false }) {
  const { assert, require } = reporter
  const facts = {
    fixture: 'wencai-result-fixture.html',
    single: null,
    multi: null,
    zero: null,
    incomplete: null,
    login: null,
    handoff: null,
    pendingHandoff: null,
    txt: null,
    missingAssistant: null,
    narrow: { ready: false, complete: false },
    keyboard: false,
    screenshots: {},
  }
  mkdirSync(evidenceDir, { recursive: true })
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

    workbench = await openTarget(cdp, await hostPageUrl(cdp, origin, token))
    await openWorkbench(workbench, reporter, label)
    await workbench.setViewport(1400, 900)

    // 首次使用：一句话说明，安装入口默认折叠，读取不可用。
    const idle = await assertCleanPanel(workbench, `${label}（首次使用）`, reporter)
    assert(idle?.text.includes(INTRO_TEXT), `${label}：首屏一句话说明用途`)
    assert(idle?.installCount === 1 && idle.install?.open === false, `${label}：「首次安装页面助手」默认折叠`)
    assert(idle?.buttons.includes('连接'), `${label}：未连接时主操作为「连接」`)
    assert(idle?.readDisabled === true, `${label}：未连接时禁用读取`)
    await narrowWorkbench(workbench, reporter, `${label}（窄栏首次使用）`)
    await assertNoHorizontalOverflow(workbench, `${label}（窄栏首次使用）`, reporter)
    await restoreWorkbench(workbench, reporter, `${label}（窄栏首次使用）`)

    assert(await workbench.openInstall(), `${label}：可展开首次安装说明`)
    assert(await workbench.clickButton('下载页面助手（ZIP）'), `${label}：从当前工作台下载页面助手`)
    assert(await waitFor(() => existsSync(path.join(downloadDir, 'dailyscreen-wencai-assistant.zip')), 15_000),
      `${label}：浏览器收到通用 ZIP`)
    const candidatesBefore = await candidateTotal(origin, cookie)
    assert(typeof candidatesBefore === 'number', `${label}：读取前可访问候选队列（total ${candidatesBefore}）`)

    // 单页：连接、确认、就绪、读取、待提交、TXT。
    const singleDeclared = await openResults(workbench, SINGLE_QUERY, reporter, label,
      () => approveWorkbench(cdp, extensionDir, origin, reporter, label))
    const ready = await assertCleanPanel(workbench, `${label}（就绪）`, reporter)
    assert(ready?.text.includes(`页面共 ${singleDeclared} 只`), `${label}：就绪时显示可读数量`)
    assert(ready?.text.includes('50次免费选股'), `${label}：状态行显示 50 次免费选股`)
    assert(ready?.installCount === 0, `${label}：首次成功连接后收起安装入口`)
    assert(ready?.readDisabled === false, `${label}：结果页启用读取`)
    assert(ready?.buttons.includes('打开问财结果页'), `${label}：已连接时提供新问句入口`)
    facts.screenshots.ready = await workbench.screenshot(path.join(evidenceDir, 'wencai-ready.png'))

    // 已连接时点顶栏「刷新」：只重跑一次现有页面探测，不新开/重导航问财页面。
    const navigationsBeforeRefresh = launched.fixtureQueries.length
    const targetsBeforeRefresh = await launched.cdp.send('Target.getTargets')
    const wencaiInfo = targetsBeforeRefresh.result?.targetInfos?.find(
      (info) => info.type === 'page' && info.url.startsWith(WENCAI_ORIGIN),
    )
    assert(wencaiInfo !== undefined, `${label}：刷新前找得到已打开的问财结果页`)
    const attached = await launched.cdp.send('Target.attachToTarget', { targetId: wencaiInfo?.targetId, flatten: true })
    const probeSession = attached.result?.sessionId
    assert(typeof probeSession === 'string', `${label}：可读取问财结果页收到的探测消息`)
    if (typeof probeSession === 'string') {
      await launched.cdp.send('Runtime.enable', {}, probeSession)
      await launched.cdp.send('Runtime.evaluate', {
        expression: `(() => {
          window.__wencaiPingCalls = 0;
          window.addEventListener('message', (event) => {
            const data = event.data;
            if (data && data.kind === 'dailyscreen-wencai' && data.type === 'ping') window.__wencaiPingCalls += 1;
          });
          return true;
        })()`,
        returnByValue: true,
      }, probeSession)
    }
    const probeCallsInPage = async () => {
      const reply = await launched.cdp.send('Runtime.evaluate', {
        expression: 'window.__wencaiPingCalls',
        returnByValue: true,
      }, probeSession)
      return reply.result?.result?.value
    }
    assert(await workbench.clickButton('刷新'), `${label}：已连接时可点顶栏「刷新」`)
    const probeOnce = await pollValue(async () => (await probeCallsInPage()) === 1 ? 1 : null, 10_000)
    assert(probeOnce === 1, `${label}：顶栏刷新只发起一次页面探测`)
    await wait(600)
    const probeCalls = await probeCallsInPage()
    assert(probeCalls === 1, `${label}：顶栏刷新不重复探测（${probeCalls} 次）`)
    assert(launched.fixtureQueries.length === navigationsBeforeRefresh,
      `${label}：顶栏刷新不重新导航问财页面（${navigationsBeforeRefresh} → ${launched.fixtureQueries.length}）`)
    const afterRefresh = await assertCleanPanel(workbench, `${label}（刷新后）`, reporter)
    assert(afterRefresh?.connection === ready?.connection, `${label}：刷新后保持原有连接状态`)
    facts.refreshProbe = { calls: probeCalls, navigations: 0 }
    if (typeof probeSession === 'string') {
      await launched.cdp.send('Target.detachFromTarget', { sessionId: probeSession }).catch(() => undefined)
    }
    await narrowWorkbench(workbench, reporter, `${label}（窄栏就绪）`)
    await assertNoHorizontalOverflow(workbench, `${label}（窄栏就绪）`, reporter)
    facts.narrow.ready = true
    await restoreWorkbench(workbench, reporter, `${label}（窄栏就绪）`)

    // 键盘：输入可获得焦点，Tab 进入主按钮并有可见焦点。
    const focus = await workbench.evaluate(`(() => {
      const panel = document.querySelector('#root [data-wencai-workspace]');
      const input = panel?.querySelector('input[aria-label="问财问句"]');
      if (!input) return { ok: false };
      input.focus();
      return { ok: document.activeElement === input };
    })()`)
    assert(focus?.ok === true, `${label}：问句输入可获得键盘焦点`)
    await workbench.pressTab()
    const afterTab = await workbench.evaluate(`(() => {
      const element = document.activeElement;
      const style = element ? getComputedStyle(element) : null;
      return {
        tag: element?.tagName ?? '',
        label: (element?.innerText ?? element?.getAttribute?.('aria-label') ?? '').trim(),
        outline: style?.outlineStyle ?? '',
        outlineWidth: style?.outlineWidth ?? '',
      };
    })()`)
    assert(afterTab?.tag === 'BUTTON', `${label}：Tab 从问句输入进入按钮（${afterTab?.tag ?? '无'}）`)
    assert(afterTab?.outline !== 'none' && afterTab?.outlineWidth !== '0px', `${label}：键盘焦点有可见轮廓`)
    facts.keyboard = true
    await workbench.evaluate('document.activeElement instanceof HTMLElement ? document.activeElement.blur() : true')

    const singleRead = await readComplete(workbench, reporter, label)
    facts.single = singleRead === null ? null : { declared: singleDeclared, ...singleRead }
    if (singleRead === null) return facts
    const resultPanel = await assertCleanPanel(workbench, `${label}（完整结果）`, reporter)
    assert(resultPanel?.text.includes(`已读取 ${singleRead.codes} 个代码`), `${label}：结果摘要只显示代码数`)
    facts.screenshots.result = await workbench.screenshot(path.join(evidenceDir, 'wencai-result.png'))
    await narrowWorkbench(workbench, reporter, `${label}（窄栏完整结果）`)
    await assertNoHorizontalOverflow(workbench, `${label}（窄栏完整结果）`, reporter)
    facts.narrow.complete = true
    facts.screenshots.narrowResult = await workbench.screenshotWorkbench(
      path.join(evidenceDir, 'wencai-narrow-result.png'),
    )
    await restoreWorkbench(workbench, reporter, `${label}（窄栏完整结果）`)

    // 结果卡的代码预览（最多 24 个）。单页验收查询只有几个代码，预览就是完整集合。
    const previewCodes = await workbench.evaluate(`(() => {
      const card = document.querySelector('[data-wencai-result]');
      return card === null ? [] : [...card.querySelectorAll('.ds-wencai-codes span')]
        .map((element) => (element.textContent ?? '').trim())
        .filter((text) => /^\\d{6}$/.test(text));
    })()`)
    const afterReadCandidates = await candidateTotal(origin, cookie)
    assert(afterReadCandidates === candidatesBefore, `${label}：仅读取不发布候选（${candidatesBefore} → ${afterReadCandidates}）`)

    const beforeSingle = await pendingHandoffs(origin, cookie)
    assert(await workbench.clickButton('传入导入页'), `${label}：点「传入导入页」`)
    assert(await workbench.waitExpression("document.querySelector('[data-ds-page=\"import\"]:not([hidden])') !== null", 20_000),
      `${label}：交接后切到导入工作区`)
    assert(await workbench.waitExpression(`(() => {
      const banner = document.querySelector('.dailyscreen-workbench .ds-feedback-banner')
      return banner?.innerText.includes('已加入待提交') && getComputedStyle(banner).position === 'absolute' &&
        getComputedStyle(banner).pointerEvents === 'none'
    })()`, 3000), `${label}：交接提示在导入页悬浮显示，不参与布局或拦截点击`)
    const singleHandoff = await waitForNewHandoff(origin, cookie, beforeSingle, singleRead.declared)
    assert(singleHandoff !== null &&
      await workbench.waitExpression("Boolean(document.querySelector('.ds-import-pending li'))", 20_000),
      `${label}：待提交列表显示问财结果，含 ${singleRead.declared} 个代码`)
    assert(await candidateTotal(origin, cookie) === candidatesBefore, `${label}：登记交接时候选数量不变`)
    facts.handoff = { count: singleHandoff?.codeCount ?? null, stagingId: singleHandoff?.stagingId ?? null }

    // TXT：使用宿主公共文件保存能力（Web 走浏览器下载），内容和这次读取是同一集合。
    assert(await workbench.clickButton('问财选股'), `${label}：切回问财工作区`)
    assert(await waitFor(async () => (await workbench.panel())?.resultState === 'complete', 20_000),
      `${label}：切回后仍显示上一次读取结果`)
    const backToWencai = await assertCleanPanel(workbench, `${label}（切回问财）`, reporter)
    assert(backToWencai?.primaryEnabled === 1,
      `${label}：切回问财后仍只有一个可用主操作（${backToWencai?.primaryEnabled ?? '无'}）`)
    assert(backToWencai?.buttons.includes('传入导入页') && backToWencai?.buttons.includes('连接'),
      `${label}：切回问财后同时保留交接和重新连接入口`)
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
      assert(await workbench.waitExpression(`document.querySelector('.ds-feedback-banner')?.innerText.includes('已交给浏览器下载') &&
        document.querySelectorAll('.ds-feedback-banner').length === 1`, 3000), `${label}：TXT 下载成功只显示一条横幅`)
      assert(await workbench.waitExpression("!document.querySelector('.ds-feedback-banner')", 6000),
        `${label}：普通横幅自动消失`)
    }

    if (handoffOnly) {
      const beforeSecond = await pendingHandoffs(origin, cookie)
      require(await workbench.clickButton('传入导入页'), `${label}：第二次通过问财工作台交接`)
      const second = await waitForNewHandoff(origin, cookie, beforeSecond, singleRead.declared)
      const listed = await pendingHandoffs(origin, cookie)
      assert(second !== null && listed.some((source) => source.stagingId === singleHandoff?.stagingId),
        `${label}：两次明确交接各自入队`)
      assert(await candidateTotal(origin, cookie) === candidatesBefore, `${label}：第二次登记仍未发布候选`)
      return facts
    }

    // 同一连接导航到多页夹具，用 Enter 提交新问句并核对完整性。
    require(await workbench.clickButton('连接'), `${label}：切回后只需点「连接」`)
    await waitResults(workbench, SINGLE_QUERY, reporter, label)
    assert((await workbench.panel())?.resultState === 'complete', `${label}：复用同一结果页时不丢弃上次快照`)
    assert(launched.fixtureQueries.length === 1, `${label}：复用已确认连接且无需重新打开结果页`)

    // 关闭外部问财标签后用同一句话重开：会真的发起新导航，上一轮快照必须消失，
    // 不能因为问句文字相同就继续提供「传入导入页」。
    const targets = await launched.cdp.send('Target.getTargets')
    const wencaiTarget = targets.result?.targetInfos?.find((info) => info.type === 'page' && info.url.startsWith(WENCAI_ORIGIN))
    assert(wencaiTarget !== undefined, `${label}：找到当前打开的问财标签页`)
    if (wencaiTarget !== undefined) {
      await launched.cdp.send('Target.closeTarget', { targetId: wencaiTarget.targetId })
    }
    const idleAfterClose = await pollValue(async () => {
      const current = await workbench.panel()
      return current?.connection === 'idle' ? current : null
    }, 10_000)
    assert(idleAfterClose !== null, `${label}：关闭问财标签后连接回到未连接`)
    assert(idleAfterClose?.resultState === 'complete', `${label}：连接断开后仍保留上次读取快照`)
    require(await workbench.setInput('问财问句', SINGLE_QUERY), `${label}：重开前问句仍是同一句话`)
    assert(await workbench.clickButton('连接'), `${label}：用同一句话重新打开问财结果页`)
    const clearedOnReopen = await pollValue(async () => {
      const current = await workbench.panel()
      return current !== null && current.resultCount === 0 ? current : null
    }, 10_000)
    assert(clearedOnReopen !== null, `${label}：关闭标签后用同一句话重开会丢弃上一轮快照`)
    await waitResults(workbench, SINGLE_QUERY, reporter, label)
    const freshAfterReopen = await workbench.panel()
    assert(freshAfterReopen?.resultState === null, `${label}：新打开的页面还没有新的读取结果`)

    const multiDeclared = await openResults(workbench, MULTI_QUERY, reporter, label)
    const multiRead = await readComplete(workbench, reporter, label)
    if (multiRead !== null) {
      facts.multi = { declared: multiDeclared, ...multiRead }
      if (multiDeclared !== null && multiDeclared > 50) {
        assert(multiRead.pagesRead >= 2, `${label}：多页查询实际读了至少 2 页（${multiRead.pagesRead}）`)
        if (multiRead.totalPages !== null) {
          assert(multiRead.pagesRead === multiRead.totalPages, `${label}：结果区页数与进度总页数一致（${multiRead.pagesRead}/${multiRead.totalPages}）`)
        }
      }
      const beforeMulti = await pendingHandoffs(origin, cookie)
      assert(await workbench.clickButton('传入导入页'), `${label}：多页结果也能加入待提交`)
      const multiHandoff = await waitForNewHandoff(origin, cookie, beforeMulti, multiRead.codes)
      const listed = await pendingHandoffs(origin, cookie)
      assert(multiHandoff !== null && listed.some((source) => source.stagingId === singleHandoff?.stagingId),
        `${label}：单页和多页的完整结果各自保留`)
    }

    // 不完整结果：只有原因和重读，不开放交接、下载或代码预览。
    await submitQuery(workbench, INCOMPLETE_QUERY, reporter, label)
    const incompleteDeclared = await waitResults(workbench, INCOMPLETE_QUERY, reporter, label)
    const incomplete = await readIncomplete(workbench, reporter, `${label}（不完整）`)
    facts.incomplete = incomplete === null ? null : {
      declared: incompleteDeclared,
      codes: Number(incomplete.resultCodes),
      pages: Number(incomplete.resultPages),
    }
    await assertCleanPanel(workbench, `${label}（不完整）`, reporter)

    // 已选条件的命中数大于结果数：「选出A股」上的 103 才是结果总数，条件标签的 104 不是。
    await submitQuery(workbench, CHIP_QUERY, reporter, label)
    const chipDeclared = await waitResults(workbench, CHIP_QUERY, reporter, label)
    const chipRead = await readComplete(workbench, reporter, `${label}（多条件）`)
    assert(chipDeclared === 103, `${label}：多条件页按结果标题读到总数 103（${chipDeclared}）`)
    assert(chipRead !== null && chipRead.codes === 103 && chipRead.pagesRead === 3,
      `${label}：多条件页读全 3 页 103 个代码（${chipRead?.codes ?? '无'}/${chipRead?.pagesRead ?? '无'}）`)
    facts.chip = chipRead === null ? null : { declared: chipDeclared, ...chipRead }
    await assertCleanPanel(workbench, `${label}（多条件）`, reporter)

    // 零结果：探测仍可能报加载中，但页面已显示零条时禁用读取并提示换问句。
    await submitQuery(workbench, EMPTY_QUERY, reporter, label)
    await waitZeroResults(workbench, EMPTY_QUERY, reporter, label)
    const zero = await assertZeroResult(workbench, reporter, `${label}（零结果）`)
    facts.zero = zero === null ? null : { declared: zero.declaredTotal, readDisabled: zero.readDisabled }
    await assertCleanPanel(workbench, `${label}（零结果）`, reporter)

    // 登录页：告诉用户在哪登录，读取保持禁用。
    await submitQuery(workbench, LOGIN_QUERY, reporter, label)
    await waitLogin(workbench, reporter, label)
    const login = await assertLogin(workbench, reporter, `${label}（登录）`)
    facts.login = login === null ? null : { pageState: login.pageState, readDisabled: login.readDisabled }

    // 待核对交接：先模拟请求未送达；重试必须沿用同一身份和完整代码集合。
    await patchHandoffFetch(workbench)
    await submitQuery(workbench, SINGLE_QUERY, reporter, label)
    const pendingDeclared = await waitResults(workbench, SINGLE_QUERY, reporter, label)
    const pendingRead = await readComplete(workbench, reporter, `${label}（待核对准备）`)
    assert(pendingRead !== null, `${label}：待核对前读取完整结果`)
    const pendingCodes = await readResultCodes(workbench)
    assert(pendingCodes.length === (pendingRead?.codes ?? -1),
      `${label}：待核对读取的代码预览与读取数量一致（${pendingCodes.length}/${pendingRead?.codes ?? '无'}）`)
    const pendingCandidates = await candidateTotal(origin, cookie)
    const beforeFailedRequest = await pendingHandoffs(origin, cookie)
    await setHandoffFailure(workbench, 'before-commit')
    assert(await workbench.clickButton('传入导入页'), `${label}：模拟一次交接请求未送达`)
    const pending = await pollValue(async () => {
      const current = await workbench.panel()
      return current?.pending ? current : null
    }, 20_000)
    assert(pending !== null, `${label}：交接结果未知时显示待核对入口`)
    assert(pending?.text.includes('核对回执并重试交接'), `${label}：待核对入口使用原请求重试`)
    assert(await candidateTotal(origin, cookie) === pendingCandidates, `${label}：未知交接不发布候选`)
    const beforeCommitState = await pendingHandoffs(origin, cookie)
    assert(beforeCommitState.length === beforeFailedRequest.length, `${label}：请求未送达时没有新增交接记录`)
    const firstLog = await handoffLog(workbench)
    const firstExecutions = firstLog.filter((entry) => entry.kind === 'execute')
    assert(firstExecutions.length === 1, `${label}：未送达的交接只发出一次请求（${firstExecutions.length}）`)
    const originalRequest = firstExecutions[0]
    assert(originalRequest?.name === 'import.handoff.receive', `${label}：记录到交接命令名`)
    assert(typeof originalRequest?.requestId === 'string' && originalRequest.requestId !== '',
      `${label}：原交接带 requestId`)
    assert(JSON.stringify(originalRequest?.codes) === JSON.stringify(pendingCodes),
      `${label}：原交接请求包含完整代码集合（${pendingCodes.length} 个）`)

    await submitQuery(workbench, MULTI_QUERY, reporter, label)
    const afterNewQuery = await pollValue(async () => {
      const current = await workbench.panel()
      return current && current.resultCount === 0 && current.pending ? current : null
    }, 20_000)
    assert(afterNewQuery !== null, `${label}：新查询清除旧结果并保留待核对交接`)
    await waitFor(() => launched.fixtureQueries.includes(MULTI_QUERY), 10_000)
    assert(await workbench.clickButton('核对回执并重试交接'), `${label}：按原请求重试交接`)
    assert(await workbench.waitExpression("document.querySelector('[data-ds-page=\"import\"]:not([hidden])') !== null", 20_000),
      `${label}：重试交接成功后切到导入工作区`)
    const retried = await waitForNewHandoff(origin, cookie, beforeCommitState, pendingCodes.length)
    assert(retried !== null, `${label}：重试沿用原代码完成交接`)
    assert(await candidateTotal(origin, cookie) === pendingCandidates, `${label}：重试交接仍不发布候选`)
    const retryLog = await handoffLog(workbench)
    const retriedExecutions = retryLog.filter((entry) => entry.kind === 'execute')
    assert(retriedExecutions.length === 2, `${label}：未送达的交接重试只再发一次请求（${retriedExecutions.length}）`)
    assert(retriedExecutions[1]?.requestId === originalRequest?.requestId,
      `${label}：重试请求沿用原 requestId`)
    assert(JSON.stringify(retriedExecutions[1]?.codes) === JSON.stringify(originalRequest?.codes),
      `${label}：重试请求沿用完整代码集合`)
    assert(retryLog.some((entry) => entry.kind === 'receipt' && entry.requestId === originalRequest?.requestId),
      `${label}：重试前按原 requestId 读回执`)
    facts.pendingHandoff = {
      declared: pendingDeclared,
      codes: pendingRead?.codes ?? null,
      candidateTotal: pendingCandidates,
      requestId: originalRequest?.requestId ?? null,
      retried: retried?.codeCount ?? null,
    }

    // 已提交但响应丢失：重试先读回执，不能重复登记，也不能换一组代码。
    await submitQuery(workbench, SINGLE_QUERY, reporter, label)
    const committedDeclared = await waitResults(workbench, SINGLE_QUERY, reporter, label)
    const committedRead = await readComplete(workbench, reporter, `${label}（已提交断链准备）`)
    assert(committedRead !== null, `${label}：已提交断链前读取完整结果`)
    const committedCodes = await readResultCodes(workbench)
    assert(committedCodes.length === (committedRead?.codes ?? -1),
      `${label}：已提交断链读取的代码预览与读取数量一致（${committedCodes.length}/${committedRead?.codes ?? '无'}）`)
    const committedCandidates = await candidateTotal(origin, cookie)
    const beforeCommittedRequest = await pendingHandoffs(origin, cookie)
    await setHandoffFailure(workbench, 'after-commit')
    assert(await workbench.clickButton('传入导入页'), `${label}：模拟服务端已提交但响应丢失`)
    const committedPending = await pollValue(async () => {
      const current = await workbench.panel()
      return current?.pending ? current : null
    }, 20_000)
    assert(committedPending !== null, `${label}：响应丢失后仍显示待核对入口`)
    const committedHandoff = await waitForNewHandoff(origin, cookie, beforeCommittedRequest, committedCodes.length)
    assert(committedHandoff !== null, `${label}：响应丢失前服务端已保存完整交接（${committedCodes.length} 个）`)
    const committedHandoffId = committedHandoff?.stagingId ?? null
    const committedRequest = (await handoffLog(workbench))
      .filter((entry) => entry.kind === 'execute').at(-1)
    assert(committedRequest?.requestId !== originalRequest?.requestId, `${label}：已提交交接使用新的 requestId`)
    assert(JSON.stringify(committedRequest?.codes) === JSON.stringify(committedCodes),
      `${label}：已提交交接请求包含完整代码集合（${committedCodes.length} 个）`)
    assert(await candidateTotal(origin, cookie) === committedCandidates, `${label}：已提交交接不发布候选`)
    assert(await workbench.clickButton('核对回执并重试交接'), `${label}：按原请求核对已提交交接`)
    assert(await workbench.waitExpression("document.querySelector('[data-ds-page=\"import\"]:not([hidden])') !== null", 20_000),
      `${label}：核对已提交交接后切到导入工作区`)
    const recovered = await waitForNewHandoff(origin, cookie, beforeCommittedRequest, committedCodes.length)
    assert(recovered !== null && recovered.stagingId === committedHandoffId, `${label}：核对后仍只登记同一份交接`)
    const finalLog = await handoffLog(workbench)
    assert(finalLog.filter((entry) => entry.kind === 'execute' && entry.requestId === committedRequest?.requestId).length === 1,
      `${label}：已提交的交接重试不重复发送请求`)
    assert(finalLog.some((entry) => entry.kind === 'receipt' && entry.requestId === committedRequest?.requestId),
      `${label}：已提交交接重试先读回执`)
    assert(await candidateTotal(origin, cookie) === committedCandidates, `${label}：核对已提交交接仍不发布候选`)
    facts.committedHandoff = {
      declared: committedDeclared,
      codes: committedRead?.codes ?? null,
      candidateTotal: committedCandidates,
      requestId: committedRequest?.requestId ?? null,
      handoffId: committedHandoffId,
      recovered: recovered?.codeCount ?? null,
    }

    facts.fixtureNavigations = launched.fixtureQueries
    assert(JSON.stringify(launched.fixtureQueries) === JSON.stringify([
      SINGLE_QUERY, SINGLE_QUERY, MULTI_QUERY, INCOMPLETE_QUERY, CHIP_QUERY, EMPTY_QUERY, LOGIN_QUERY, SINGLE_QUERY, MULTI_QUERY, SINGLE_QUERY,
    ]), `${label}：仅回放已知的本地夹具查询`)
  } finally {
    if (workbench !== null) await workbench.close().catch(() => undefined)
    if (launched) await stopBrowser(launched)
    rmSync(downloadDir, { recursive: true, force: true })
  }

  try {
    facts.missingAssistant = await verifyMissingAssistant({
      origin, token, devRoot, reporter, label, evidenceDir,
    })
  } catch (error) {
    reporter.bad(`${label}：未安装页面助手的连接状态核对失败：${error instanceof Error ? error.message : String(error)}`)
  }
  return facts
}

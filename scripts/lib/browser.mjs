/**
 * 真实浏览器核对：用 headless Edge/Chrome（独立资料目录）+ CDP 打开隔离宿主页面，
 * 点侧栏的 DailyScreen 条目，点面板上的调用按钮，核对页面上真的出现了结果。
 *
 * 这一步独立于 HTTP 断言：面板没渲染、按钮没接线、注册 id 不一致，这里都会失败。
 * 浏览器资料目录放在隔离根里，不碰日用浏览器配置。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'

import { requestBytes, requestJson, waitFor } from './isolation.mjs'
import {
  SAMPLE_LINK,
  SAMPLE_POOL,
  SAMPLE_WATCHLIST,
  SAMPLE_XLSX_FORMULA,
  SAMPLE_XLSX_REAL,
  SAMPLE_XLSX_SHEETS,
} from './import-check.mjs'

/** 轮询到第一个真值并把它返回（`isolation.mjs` 的 `waitFor` 只回布尔）。 */
async function poll(predicate, timeoutMs, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value !== null && value !== undefined && value !== false && value !== '') return value
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return null
}

/** 侧栏条目与主面板共用的 id（与 src/client/index.tsx 的 PANEL_ID 一致）。 */
const PANEL_LABEL = 'DailyScreen'

/** 面板上的调用按钮文案（与 src/client/index.tsx 一致）。 */
const CALL_BUTTON = '执行一次测试调用'

const BROWSER_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
]

function findBrowser() {
  const found = BROWSER_CANDIDATES.find((candidate) => existsSync(candidate))
  if (found === undefined) {
    throw new Error(`找不到 Edge/Chrome（试过 ${BROWSER_CANDIDATES.join('、')}）：真实面板核对需要有浏览器`)
  }
  return found
}

/** 让操作系统挑一个空闲端口（Chromium 的调试端口不接受 0）。 */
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

/** 极简 CDP 会话：只做本核对需要的几件事。 */
class CdpSession {
  constructor(socket) {
    this.socket = socket
    this.nextId = 0
    this.pending = new Map()
    this.exceptions = []
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)
      if (message.id !== undefined) {
        const settle = this.pending.get(message.id)
        if (settle !== undefined) {
          this.pending.delete(message.id)
          settle(message)
        }
        return
      }
      if (message.method === 'Runtime.exceptionThrown') {
        const details = message.params.exceptionDetails
        this.exceptions.push(details.exception?.description ?? details.text)
      }
    })
  }

  send(method, params = {}, sessionId) {
    const id = ++this.nextId
    const payload = { id, method, params }
    if (sessionId !== undefined) payload.sessionId = sessionId
    this.socket.send(JSON.stringify(payload))
    return new Promise((resolve) => this.pending.set(id, resolve))
  }

  close() {
    this.socket.close()
  }
}

/**
 * 在真实浏览器里核对面板与调用链路。
 * @param {{ origin: string, token: string, cookie: string, devRoot: string, label: string, reporter: { assert(condition: boolean, message: string): boolean } }} options
 */
export async function verifyWorkbench({ origin, token, cookie, devRoot, label, reporter }) {
  const { assert } = reporter
  const port = await freePort()
  const browserPath = findBrowser()
  const browserRoot = realpathSync(devRoot)
  const profileDir = mkdtempSync(path.join(browserRoot, 'browser-profile-'))

  const browser = spawn(
    browserPath,
    [
      '--headless=new',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      'about:blank',
    ],
    { stdio: 'ignore', windowsHide: true },
  )

  let session = null
  try {
    const version = await poll(async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/version`)
        return response.ok ? await response.json() : null
      } catch {
        return null
      }
    }, 30_000)
    assert(version !== null, `${label}：浏览器调试端口就绪（${path.basename(browserPath)}，端口 ${port}）`)
    if (version === null) return

    const socket = new WebSocket(version.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true })
      socket.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')), { once: true })
    })
    session = new CdpSession(socket)

    const target = await session.send('Target.createTarget', { url: `${origin}/?token=${token}` })
    const targetId = target.result?.targetId
    assert(typeof targetId === 'string', `${label}：浏览器打开了隔离宿主的页面`)
    if (typeof targetId !== 'string') return

    const attached = await session.send('Target.attachToTarget', { targetId, flatten: true })
    const sessionId = attached.result?.sessionId
    assert(typeof sessionId === 'string', `${label}：页面会话已建立`)
    if (typeof sessionId !== 'string') return

    await session.send('Runtime.enable', {}, sessionId)
    await session.send('Page.enable', {}, sessionId)

    const evaluate = async (expression) => {
      const reply = await session.send(
        'Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true, sessionId },
        sessionId,
      )
      if (reply.result?.exceptionDetails !== undefined) {
        throw new Error(`页面表达式失败：${JSON.stringify(reply.result.exceptionDetails).slice(0, 300)}`)
      }
      return reply.result?.result?.value
    }

    /** 求值但不转值：拿元素句柄（给 DOM.setFileInputFiles 用）。 */
    const evaluateHandle = async (expression) => {
      const reply = await session.send(
        'Runtime.evaluate',
        { expression, returnByValue: false, sessionId },
        sessionId,
      )
      if (reply.result?.exceptionDetails !== undefined) {
        throw new Error(`页面表达式失败：${JSON.stringify(reply.result.exceptionDetails).slice(0, 300)}`)
      }
      return reply.result?.result?.objectId ?? null
    }

    const ready = await poll(
      () => evaluate("document.readyState === 'complete' && document.body !== null && document.body.innerText.length > 50"),
      60_000,
    )
    assert(ready === true, `${label}：页面加载完成（带一次性 token 换的 cookie）`)
    if (ready !== true) return

    // 入场弹窗（预览说明 / 登录提示）会挡住点击，能关就关掉。
    await evaluate(`(() => {
      const closer = [...document.querySelectorAll('button')].find((el) => (el.getAttribute('aria-label') ?? '') === '关闭')
      if (closer !== undefined) closer.click()
      return closer !== undefined
    })()`)

    const entry = await evaluate(`(() => {
      const all = [...document.querySelectorAll('*')]
      const button = all.find((el) => {
        const label = el.getAttribute('aria-label') ?? ''
        const title = el.getAttribute('title') ?? ''
        return label === ${JSON.stringify(PANEL_LABEL)} || title === ${JSON.stringify(PANEL_LABEL)}
      })
      if (button === undefined) return 'missing'
      button.click()
      return 'clicked'
    })()`)
    assert(entry === 'clicked', `${label}：侧栏出现 DailyScreen 条目并可点击（${entry}）`)

    const panel = await poll(() => evaluate(`document.body.innerText.includes(${JSON.stringify(CALL_BUTTON)})`), 30_000)
    assert(panel === true, `${label}：点开侧栏条目后主区域出现 DailyScreen 面板`)
    if (panel !== true) return

    const clicked = await evaluate(`(() => {
      const button = [...document.querySelectorAll('button')].find((el) => (el.innerText ?? '').trim() === ${JSON.stringify(CALL_BUTTON)})
      if (button === undefined) return 'missing'
      button.click()
      return 'clicked'
    })()`)
    assert(clicked === 'clicked', `${label}：面板上的调用按钮可点击（${clicked}）`)

    const outcome = await poll(
      () => evaluate(`(() => {
        const line = (document.body.innerText.match(/上次调用[^\\n]*/) ?? [])[0]
        if (line === undefined) return null
        return (line.includes('committed') || line.includes('replayed')) ? line : null
      })()`),
      90_000,
    )
    assert(typeof outcome === 'string', `${label}：面板显示了一次真实调用的结果（${outcome ?? '未出现'}）`)
    if (typeof outcome === 'string') {
      assert(outcome.includes('回显「'), `${label}：结果里带着 Python Core 的回显`)
      const requestId = /requestId ([0-9a-f-]{8,})/.exec(outcome)
      assert(requestId !== null, `${label}：结果里带着请求身份（${requestId?.[1] ?? '未出现'}）`)
    }

    // 真实导入：先造一条可区分的历史批次，再选文件 → 移除误选 → 重新选 → 提交 → 点开历史批次 → 开始归类。
    // 历史批次用唯一的文件名与只属于它的两只证券，后面在界面上点开它，核对的一定是它自己的明细。
    const historyName = `history-${Date.now()}.csv`
    const historyBytes = Buffer.from('代码,名称\n600519,贵州茅台\n688981,中芯国际\n', 'utf8')
    const historyStaged = await requestBytes(
      origin,
      `/dailyscreen/api/staging?name=${encodeURIComponent(historyName)}`,
      historyBytes,
      cookie,
    )
    assert(historyStaged.status === 200, `${label}：历史批次的来源已上传到暂存（HTTP ${historyStaged.status}）`)
    const historySubmit = await requestJson(
      origin,
      '/dailyscreen/api/execute',
      {
        method: 'POST',
        body: JSON.stringify({
          requestId: `history-${Date.now()}`,
          command: {
            name: 'import.submit',
            input: { sources: [{ kind: 'csv', name: historyName, stagingId: historyStaged.body?.stagingId }] },
          },
        }),
      },
      cookie,
    )
    const historyStatus = historySubmit.body?.result?.sources?.[0]?.status
    assert(historyStatus === 'published', `${label}：历史批次已发布（${historyStatus ?? '未提交'}）`)

    await session.send('DOM.enable', {}, sessionId)
    const waitForText = (needle, timeoutMs = 30_000) =>
      poll(() => evaluate(`document.body.innerText.includes(${JSON.stringify(needle)})`), timeoutMs)
    // 待提交数量只出现在「提交导入（N 个来源）」上：用它判断选择/移除真的生效，
    // 不受历史批次列表里同名文件的影响。
    const waitForPendingCount = (count) => waitForText(`提交导入（${count} 个来源）`, 30_000)

    const pickFile = async (...files) => {
      const objectId = await evaluateHandle(`document.querySelector('input[type=file]')`)
      assert(objectId !== null, `${label}：面板上有文件选择入口`)
      if (objectId === null) return false
      await session.send('DOM.setFileInputFiles', { files, objectId }, sessionId)
      return true
    }

    const watchlistName = path.basename(SAMPLE_WATCHLIST)
    const poolName = path.basename(SAMPLE_POOL)
    const onePicked = await pickFile(SAMPLE_WATCHLIST)
    assert(onePicked && (await waitForPendingCount(1)), `${label}：选择 ${watchlistName} 后进入待提交列表`)
    // 暂停一份真实上传，在上一份已就绪、这份仍在途时检查选择与提交的门禁。
    await evaluate(`(() => {
      const fetchOriginal = window.fetch
      let release
      const gate = new Promise((resolve) => { release = resolve })
      window.fetch = async (...args) => {
        if (String(args[0]).startsWith('/dailyscreen/api/staging?name=')) await gate
        return fetchOriginal.apply(window, args)
      }
      window.releaseImportUpload = () => {
        window.fetch = fetchOriginal
        delete window.releaseImportUpload
        release()
      }
    })()`)
    let twoPicked
    try {
      twoPicked = await pickFile(SAMPLE_POOL)
      assert(await waitForText('正在上传 1/1'), `${label}：第二份文件还在上传`)
      const actionsLocked = await evaluate(`(() => {
        const buttons = [...document.querySelectorAll('button')]
        return buttons.find((el) => el.innerText.trim() === '选择文件')?.disabled === true &&
          buttons.find((el) => el.innerText.trim().startsWith('提交导入'))?.disabled === true
      })()`)
      assert(actionsLocked === true, `${label}：上传结束前选择和提交均不可用`)
      await pickFile(SAMPLE_WATCHLIST)
      assert(await waitForText('请等当前文件上传完成'), `${label}：连续选择不会启动重叠的上传`)
    } finally {
      await evaluate('window.releaseImportUpload?.()')
    }
    assert(twoPicked && (await waitForPendingCount(2)), `${label}：再选择 ${poolName}，两份来源都在待提交列表`)

    const removeFirst = await evaluate(`(() => {
      const buttons = [...document.querySelectorAll('button')].filter((el) => (el.innerText ?? '').trim() === '移除')
      if (buttons.length === 0) return 'missing'
      buttons[0].click()
      return 'clicked'
    })()`)
    assert(removeFirst === 'clicked', `${label}：待提交来源可以逐项移除（${removeFirst}）`)
    assert(await waitForPendingCount(1), `${label}：移除误选后待提交列表只剩 1 个来源`)

    const repicked = await pickFile(SAMPLE_WATCHLIST)
    assert(repicked && (await waitForPendingCount(2)), `${label}：重新选择 ${watchlistName}`)

    const submitClicked = await evaluate(`(() => {
      const button = [...document.querySelectorAll('button')].find((el) => (el.innerText ?? '').trim().startsWith('提交导入'))
      if (button === undefined) return 'missing'
      if (button.disabled) return 'disabled'
      button.click()
      return 'clicked'
    })()`)
    assert(submitClicked === 'clicked', `${label}：明确提交按钮可点击（${submitClicked}）`)
    const submitted = await waitForText('本次提交结果', 60_000)
    assert(submitted === true, `${label}：提交后停在结果页`)
    const published = await waitForText('已发布', 30_000)
    assert(published === true, `${label}：结果页显示真实的发布状态（已发布）`)
    // 本次提交后自动选中的是本次提交的第一个来源。脚本先选了 watchlist 再移除它、
    // 又选了 pool、最后重新选 watchlist，因此待提交列表里的第一个来源是 pool。
    const firstSourceName = poolName
    const readDetailTitle = () =>
      evaluate(`(() => {
        const cards = [...document.querySelectorAll('section')].filter((el) => el.innerText.includes('读取方式'))
        if (cards.length === 0) return null
        const title = cards[cards.length - 1].querySelector('span')
        return title === null ? '' : title.innerText.trim()
      })()`)
    let seenTitle = null
    const autoTitle = await poll(async () => {
      seenTitle = await readDetailTitle()
      return seenTitle === firstSourceName ? seenTitle : null
    }, 30_000)
    assert(
      autoTitle === firstSourceName,
      `${label}：提交后自动选中本次提交的第一个来源（期望 ${firstSourceName}，实际 ${seenTitle ?? '没有找到明细卡片'}）`,
    )
    const rows = await waitForText('平安银行', 30_000)
    assert(rows === true, `${label}：逐股明细显示权威证券名称（平安银行）`)
    const importDateShown = await evaluate(`/导入日 \\d{4}-\\d{2}-\\d{2}/.test(document.body.innerText)`)
    assert(importDateShown === true, `${label}：批次结果里显示北京时间导入日`)

    // 从「最近导入批次」里点开那条历史批次：标题要换成它，明细要是它自己的证券。
    const reopened = await evaluate(`(() => {
      const row = [...document.querySelectorAll('button')].find((el) => (el.innerText ?? '').includes(${JSON.stringify(historyName)}))
      if (row === undefined) return 'missing'
      row.click()
      return 'clicked'
    })()`)
    assert(reopened === 'clicked', `${label}：最近批次里能点开历史批次（${reopened}）`)
    let switchedTo = null
    const switched = await poll(async () => {
      switchedTo = await readDetailTitle()
      return switchedTo === historyName ? switchedTo : null
    }, 30_000)
    assert(
      switched === historyName,
      `${label}：选中批次切到了历史批次（期望 ${historyName}，实际 ${switchedTo ?? '没有找到明细卡片'}）`,
    )
    const historyRows = await waitForText('贵州茅台', 30_000)
    assert(historyRows === true, `${label}：历史批次的逐股明细显示它自己的证券（贵州茅台）`)
    const historyDate = await evaluate(`/导入日 \\d{4}-\\d{2}-\\d{2}/.test(document.body.innerText)`)
    assert(historyDate === true, `${label}：历史批次也显示北京时间导入日`)
    const historyAction = await waitForText('开始归类', 30_000)
    assert(historyAction === true, `${label}：历史批次结果里有「开始归类」入口`)

    // 最近批次翻页：先经正式入口补足到 21 个批次，再在界面上点「下一页」。
    const listedBatches = await requestJson(origin, '/dailyscreen/api/import/batches?limit=1', undefined, cookie)
    const existingBatches = listedBatches.body?.total ?? 0
    const fillerNeeded = Math.max(0, 21 - existingBatches)
    let fillerFailed = 0
    for (let index = 0; index < fillerNeeded; index += 1) {
      const fillerName = `paged-${Date.now()}-${index}.csv`
      const fillerBytes = Buffer.from('代码\n600519\n', 'utf8')
      const stagedFiller = await requestBytes(
        origin,
        `/dailyscreen/api/staging?name=${encodeURIComponent(fillerName)}`,
        fillerBytes,
        cookie,
      )
      const fillerSubmit = await requestJson(
        origin,
        '/dailyscreen/api/execute',
        {
          method: 'POST',
          body: JSON.stringify({
            requestId: `paged-${Date.now()}-${index}`,
            command: {
              name: 'import.submit',
              input: { sources: [{ kind: 'csv', name: fillerName, stagingId: stagedFiller.body?.stagingId }] },
            },
          }),
        },
        cookie,
      )
      if (fillerSubmit.body?.result?.sources?.[0]?.status !== 'published') fillerFailed += 1
    }
    if (fillerNeeded > 0) {
      assert(
        fillerFailed === 0,
        `${label}：经正式入口把批次补到 21 个（新增 ${fillerNeeded} 个，失败 ${fillerFailed} 个）`,
      )
    }
    // 面板在提交后刷新过列表；补足批次后需要再刷新才能看到分页控件（「刷新结果」在结果卡片上）。
    const refreshed = await evaluate(`(() => {
      const button = [...document.querySelectorAll('button')].find((el) => (el.innerText ?? '').trim() === '刷新结果')
      if (button === undefined) return 'missing'
      button.click()
      return 'clicked'
    })()`)
    assert(refreshed === 'clicked', `${label}：刷新最近批次列表（${refreshed}）`)

    const pagerLine = () =>
      evaluate(`(() => {
        const cards = [...document.querySelectorAll('section')].filter((el) => el.innerText.includes('最近导入批次'))
        const card = cards[cards.length - 1]
        if (card === undefined) return null
        const line = (card.innerText.match(/第 \\d+–\\d+ 个 \\/ 共 \\d+ 个/) ?? [])[0]
        return line === undefined ? null : line
      })()`)
    /** `第 1–20 个 / 共 24 个` → { start, end, total }；不是这个形状就返回 null。 */
    const parsePager = (line) => {
      const match = /第 (\d+)–(\d+) 个 \/ 共 (\d+) 个/.exec(line ?? '')
      return match === null
        ? null
        : { start: Number(match[1]), end: Number(match[2]), total: Number(match[3]) }
    }
    let pagerSeen = null
    const firstPage = await poll(async () => {
      pagerSeen = parsePager(await pagerLine())
      return pagerSeen !== null && pagerSeen.start === 1 && pagerSeen.end === Math.min(20, pagerSeen.total)
        ? pagerSeen
        : null
    }, 30_000)
    assert(
      firstPage !== null,
      `${label}：最近批次显示第一页（${pagerSeen === null ? '没有分页控件' : JSON.stringify(pagerSeen)}，核对前有 ${existingBatches} 个批次）`,
    )
    const spilled = await evaluate(`(() => {
      const cards = [...document.querySelectorAll('section')].filter((el) => el.innerText.includes('最近导入批次'))
      const card = cards[cards.length - 1]
      if (card === undefined) return 'missing'
      const next = [...card.querySelectorAll('button')].find((el) => (el.innerText ?? '').trim() === '下一页')
      if (next === undefined) return 'missing'
      if (next.disabled) return 'disabled'
      next.click()
      return 'clicked'
    })()`)
    assert(spilled === 'clicked', `${label}：最近批次可以点「下一页」（${spilled}）`)
    let nextPageSeen = null
    const nextPage = await poll(async () => {
      nextPageSeen = parsePager(await pagerLine())
      return nextPageSeen !== null &&
        nextPageSeen.start === 21 &&
        nextPageSeen.end === Math.min(40, nextPageSeen.total) &&
        nextPageSeen.total >= 21
        ? nextPageSeen
        : null
    }, 30_000)
    assert(
      nextPage !== null,
      `${label}：翻页后显示第二页（${nextPageSeen === null ? '没有变化' : JSON.stringify(nextPageSeen)}）`,
    )
    // 翻回第一页：两次翻页都走界面按钮，页码与起止行按实际批次总数变化。
    const pagedBack = await evaluate(`(() => {
      const cards = [...document.querySelectorAll('section')].filter((el) => el.innerText.includes('最近导入批次'))
      const card = cards[cards.length - 1]
      if (card === undefined) return 'missing'
      const previous = [...card.querySelectorAll('button')].find((el) => (el.innerText ?? '').trim() === '上一页')
      if (previous === undefined) return 'missing'
      if (previous.disabled) return 'disabled'
      previous.click()
      return 'clicked'
    })()`)
    assert(pagedBack === 'clicked', `${label}：最近批次可以点「上一页」（${pagedBack}）`)
    let backSeen = null
    const backPage = await poll(async () => {
      backSeen = parsePager(await pagerLine())
      return backSeen !== null && backSeen.start === 1 && backSeen.end === Math.min(20, backSeen.total)
        ? backSeen
        : null
    }, 30_000)
    assert(
      backPage !== null,
      `${label}：翻回第一页（${backSeen === null ? '没有变化' : JSON.stringify(backSeen)}）`,
    )

    const startClassification = await evaluate(`(() => {
      const button = [...document.querySelectorAll('button')].find((el) => (el.innerText ?? '').trim() === '开始归类')
      if (button === undefined) return 'missing'
      button.click()
      return 'clicked'
    })()`)
    assert(startClassification === 'clicked', `${label}：「开始归类」可点击（${startClassification}）`)
    const queueShown = await waitForText('候选队列', 30_000)
    assert(queueShown === true, `${label}：点「开始归类」后打开候选队列`)
    const queueRow = await poll(
      () =>
        evaluate(`(() => {
          const text = document.body.innerText
          return text.includes('平安银行') && text.includes('000001')
        })()`),
      30_000,
    )
    assert(queueRow === true, `${label}：候选队列里能看到本次导入的证券（000001 平安银行）`)

    // —— 批次内确认与代码草稿（真实点击） ——
    const backToImport = await evaluate(`(() => {
      const tab = [...document.querySelectorAll('button')].find((el) => (el.innerText ?? '').trim() === '导入')
      if (tab === undefined) return 'missing'
      tab.click()
      return 'clicked'
    })()`)
    assert(backToImport === 'clicked', `${label}：可以切回导入工作区（${backToImport}）`)

    const setTextArea = (selector, value) =>
      evaluate(`(() => {
        const element = document.querySelector(${JSON.stringify(selector)})
        if (element === null) return 'missing'
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
        setter.call(element, ${JSON.stringify(value)})
        element.dispatchEvent(new Event('input', { bubbles: true }))
        return element.value
      })()`)
    const textAreaValue = (selector) =>
      evaluate(`(() => {
        const element = document.querySelector(${JSON.stringify(selector)})
        return element === null ? null : element.value
      })()`)
    const clickButton = (text) =>
      evaluate(`(() => {
        const target = ${JSON.stringify(text)}
        const buttons = [...document.querySelectorAll('button')]
        const button = buttons.find((el) => (el.innerText ?? '').trim().includes(target))
        if (button === undefined) {
          const labels = buttons.map((el) => (el.innerText ?? '').trim().slice(0, 40)).filter((line) => line !== '')
          return 'missing: ' + labels.slice(0, 16).join(' | ') + ' ## ' + document.body.innerText.slice(0, 400)
        }
        if (button.disabled) return 'disabled: ' + (button.innerText ?? '').trim().slice(0, 40)
        button.click()
        return 'clicked'
      })()`)
    const detailText = () =>
      evaluate(`(() => {
        const cards = [...document.querySelectorAll('section')].filter((el) => el.innerText.includes('读取方式'))
        return cards.length === 0 ? null : cards[cards.length - 1].innerText
      })()`)
    const dropCommittedResponse = (commandName) =>
      evaluate(`(() => {
        const fetchOriginal = window.fetch
        window.__dailyscreenDroppedResponse = null
        window.fetch = async (...args) => {
          const response = await fetchOriginal.apply(window, args)
          if (String(args[0]) === '/dailyscreen/api/execute' && response.ok &&
              JSON.parse(args[1].body).command.name === ${JSON.stringify(commandName)}) {
            const result = await response.clone().json()
            if (result.status === 'committed') {
              window.fetch = fetchOriginal
              window.__dailyscreenDroppedResponse = result
              throw new TypeError('测试：丢弃已提交响应')
            }
          }
          return response
        }
      })()`)

    // 三个来源方式各自的输入：粘贴文本与链接都能加入待提交，再逐项移除。
    const textTab = await clickButton('粘贴文本')
    assert(textTab === 'clicked', `${label}：可以切到「粘贴文本」方式（${textTab}）`)
    const pasted = await setTextArea('textarea[aria-label="粘贴文本"]', '000001\n600519')
    assert(pasted === '000001\n600519', `${label}：粘贴文本的编辑区可输入（${pasted}）`)
    const addedText = await clickButton('加入待提交')
    assert(addedText === 'clicked', `${label}：粘贴文本可以加入待提交（${addedText}）`)
    const textPending = await poll(
      () => evaluate(`document.body.innerText.includes('提交导入（1 个来源）')`),
      30_000,
    )
    assert(textPending === true, `${label}：粘贴文本作为文本来源进入待提交列表`)
    const removedText = await clickButton('移除')
    assert(removedText === 'clicked', `${label}：可以移除刚加入的文本来源（${removedText}）`)
    const textCleared = await poll(
      () => evaluate(`document.body.innerText.includes('提交导入（0 个来源）')`),
      30_000,
    )
    assert(textCleared === true, `${label}：移除后待提交列表为空`)
    await setTextArea('textarea[aria-label="粘贴文本"]', '000001\n600519')
    const readdedText = await clickButton('加入待提交')
    assert(readdedText === 'clicked' && (await waitForPendingCount(1)), `${label}：重新把粘贴代码留在待提交列表`)

    const linkTab = await clickButton('链接')
    assert(linkTab === 'clicked', `${label}：可以切到「链接」方式（${linkTab}）`)
    const linkTyped = await evaluate(`(() => {
      const input = document.querySelector('input[aria-label="链接地址"]')
      if (input === null) return 'missing'
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(input, ${JSON.stringify(SAMPLE_LINK)})
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return input.value
    })()`)
    assert(linkTyped === SAMPLE_LINK, `${label}：链接方式的地址框可输入（${String(linkTyped).slice(0, 48)}…）`)
    const addedLink = await clickButton('加入待提交')
    assert(addedLink === 'clicked', `${label}：链接可以加入待提交（${addedLink}）`)
    const linkPending = await poll(
      () => evaluate(`document.body.innerText.includes('问财链接') && document.body.innerText.includes('提交导入（2 个来源）')`),
      30_000,
    )
    assert(linkPending === true, `${label}：链接作为链接来源进入待提交列表`)
    const fileTab = await clickButton('文件')
    assert(fileTab === 'clicked', `${label}：可以切回「文件」方式（${fileTab}）`)

    // 真实选择 XLSX 文件，与已经加入的文本和链接一起通过面板提交。
    const chainName = path.basename(SAMPLE_XLSX_SHEETS)
    const formulaName = path.basename(SAMPLE_XLSX_FORMULA)
    const selectedWorkbooks = await pickFile(SAMPLE_XLSX_REAL, SAMPLE_XLSX_SHEETS, SAMPLE_XLSX_FORMULA)
    assert(selectedWorkbooks && (await waitForPendingCount(5)), `${label}：从面板选择三份 XLSX 后共有五个待提交来源`)
    await dropCommittedResponse('import.submit')
    const confirmSubmit = await clickButton('提交导入（5 个来源）')
    assert(confirmSubmit === 'clicked', `${label}：通过面板一次提交文本、链接和三份 XLSX`)
    const unknown = await waitForText('用原 requestId 重试（5 个来源）')
    assert(unknown === true, `${label}：服务已提交但响应丢失时显示原请求重试`)
    const retriedImport = await clickButton('用原 requestId 重试（5 个来源）')
    assert(retriedImport === 'clicked' && (await waitForPendingCount(0)), `${label}：原回执核对成功后清空这次提交并解锁`)
    const captured = await evaluate('window.__dailyscreenDroppedResponse')
    const recovered = await requestJson(origin, `/dailyscreen/api/receipt?requestId=${captured?.requestId}`, undefined, cookie)
    const confirmSources = recovered.body?.result?.sources ?? []
    assert(confirmSources.length === 5, `${label}：原回执保留五个批次（${confirmSources.length}）`)
    const confirmByName = new Map(confirmSources.map((source) => [source.name, source]))
    assert(
      confirmByName.get(path.basename(SAMPLE_XLSX_REAL))?.counts?.recognized === 100,
      `${label}：文件入口上传的真实问财工作簿识别出 100 只证券`,
    )
    const chainBatch = confirmByName.get(chainName)
    const linkBatch = confirmByName.get('问财链接')
    const formulaBatch = confirmByName.get(formulaName)
    assert(
      [chainBatch?.status, linkBatch?.status, formulaBatch?.status].join(',') ===
        'awaiting_selection,awaiting_confirmation,rejected',
      `${label}：确认用的来源分别停在待选择/待确认/被拒绝（${[chainBatch?.status, linkBatch?.status, formulaBatch?.status].join(' / ')}）`,
    )

    const refreshBatches = await clickButton('刷新结果')
    assert(refreshBatches === 'clicked', `${label}：刷新最近批次列表（${refreshBatches}）`)
    const openBatchById = async (batchId, name) => {
      // 按批次 id 点开：同名文件可能有多个批次，按名字找会点到旧的；列表刷新是异步的，先等它出现。
      const present = await poll(
        () => evaluate(`document.querySelector('[data-batch-id="${batchId}"]') !== null`),
        30_000,
      )
      assert(present === true, `${label}：刷新后最近批次里有 ${name}（${batchId.slice(0, 8)}…）`)
      const result = await evaluate(`(() => {
        const row = document.querySelector('[data-batch-id="${batchId}"]')
        if (row === null) return 'missing'
        row.click()
        return 'clicked'
      })()`)
      assert(result === 'clicked', `${label}：最近批次里能点开 ${name}（${result}）`)
      let title = null
      const matched = await poll(async () => {
        title = await readDetailTitle()
        return title === name ? title : null
      }, 30_000)
      assert(matched === name, `${label}：选中的批次是 ${name}（实际 ${title ?? '没有明细卡片'}）`)
    }

    // 多工作表：先看到选项与最小预览；「稍后处理」不改批次状态，回来还能继续。
    await openBatchById(chainBatch.batchId, chainName)
    const sheetOffered = await poll(() => evaluate(`document.body.innerText.includes('工作表「候选」')`), 30_000)
    assert(sheetOffered === true, `${label}：待选择批次里列出了工作表选项（工作簿有多个非空工作表）`)
    const previewShown = await poll(
      () =>
        evaluate(`(() => {
          const tables = [...document.querySelectorAll('table')]
          return tables.some((table) => table.innerText.includes('候选在第二个工作表'))
        })()`),
      30_000,
    )
    assert(previewShown === true, `${label}：待选择批次用表格展示了来源的最小预览`)
    const dismissed = await clickButton('稍后处理')
    assert(dismissed === 'clicked', `${label}：待选择批次可以「稍后处理」（${dismissed}）`)
    const dismissedShown = await poll(() => evaluate(`document.body.innerText.includes('已稍后处理')`), 30_000)
    assert(dismissedShown === true, `${label}：稍后处理后说明批次仍待确认、可以从最近批次回来继续`)
    const stillAwaiting = await evaluate(`document.body.innerText.includes('待选择')`)
    assert(stillAwaiting === true, `${label}：稍后处理不改动批次状态（仍是待选择）`)
    const resumed = await clickButton('继续选择')
    assert(resumed === 'clicked', `${label}：可以回到这个批次继续选择（${resumed}）`)
    const sheetClicked = await clickButton('工作表「候选」')
    assert(sheetClicked === 'clicked', `${label}：可以点选工作表「候选」（${sheetClicked}）`)
    const columnOffered = await poll(() => evaluate(`document.body.innerText.includes('代码列「股票代码」')`), 30_000)
    assert(columnOffered === true, `${label}：选了工作表后要求选代码列`)
    const columnClicked = await clickButton('代码列「股票代码」')
    assert(columnClicked === 'clicked', `${label}：可以点选代码列「股票代码」（${columnClicked}）`)
    let chainText = null
    const chainPublished = await poll(async () => {
      chainText = await detailText()
      return chainText !== null && chainText.includes('已发布') && chainText.includes('贵州茅台') ? chainText : null
    }, 30_000)
    assert(
      chainPublished !== null,
      `${label}：选完后在原批次发布并显示选中的股票（${String(chainText ?? '没有明细').slice(0, 500).replace(/\n/g, ' ⏎ ')}）`,
    )
    assert(
      typeof chainText === 'string' && chainText.includes('工作表「候选」') && chainText.includes('代码列「股票代码」'),
      `${label}：结果页写明这次实际选的工作表与代码列`,
    )
    const chainDate = await evaluate(`/导入日 \\d{4}-\\d{2}-\\d{2}/.test(document.body.innerText)`)
    assert(chainDate === true, `${label}：确认沿用原导入日`)

    // 链接来源：在原批次里补录代码后才发布。
    await openBatchById(linkBatch.batchId, '问财链接')
    const supplementOffered = await poll(
      () => evaluate(`document.querySelector('textarea[aria-label="补录代码"]') !== null`),
      30_000,
    )
    assert(supplementOffered === true, `${label}：链接批次提供补录代码的输入框`)
    const supplemented = await setTextArea('textarea[aria-label="补录代码"]', '000001\n600000\n600519')
    assert(supplemented === '000001\n600000\n600519', `${label}：可以在批次里补录链接代码（${supplemented}）`)
    const supplementClicked = await clickButton('补录并发布')
    assert(supplementClicked === 'clicked', `${label}：补录后可以明确发布（${supplementClicked}）`)
    let linkText = null
    const linkPublished = await poll(async () => {
      linkText = await detailText()
      return linkText !== null && linkText.includes('已发布') && linkText.includes('补录代码') ? linkText : null
    }, 30_000)
    assert(linkPublished !== null, `${label}：补录链接代码后发布，读法里写明补录（${linkText === null ? '没有明细' : '见明细'}）`)

    // 公式无缓存的 XLSX：说明原因与下一步；解析失败是确定性的，不提供"从原件重试"。
    await openBatchById(formulaBatch.batchId, formulaName)
    const formulaReason = await poll(
      () =>
        evaluate(`(() => {
          const text = document.body.innerText
          const retry = [...document.querySelectorAll('button')].some((el) => (el.innerText ?? '').trim() === '从原件重试')
          return text.includes('公式') && text.includes('修正来源后用新的请求重新选择文件提交') && !retry
        })()`),
      30_000,
    )
    assert(
      formulaReason === true,
      `${label}：确定性的解析失败说明原因与下一步，而且不提供"从原件重试"（重试只会得到同一结论）`,
    )

    // 代码草稿：保存、接收交接（由用户决定）、明确提交后才发布。
    const draftTyped = await setTextArea('textarea[aria-label="代码草稿正文"]', '000001\n600519')
    assert(draftTyped === '000001\n600519', `${label}：可以在草稿里编辑代码（${draftTyped}）`)
    const leftDraft = await clickButton('候选归类')
    const returnedToDraft = await clickButton('导入')
    assert(leftDraft === 'clicked' && returnedToDraft === 'clicked', `${label}：切到候选再返回草稿`)
    const refreshedDraft = await clickButton('刷新草稿')
    assert(refreshedDraft === 'clicked', `${label}：编辑时可以刷新草稿与交接`)
    await dropCommittedResponse('import.draft.write')
    const draftSaved = await clickButton('保存草稿')
    assert(draftSaved === 'clicked', `${label}：草稿可以保存（${draftSaved}）`)
    const draftWriteUnknown = await waitForText('写入结果未知')
    assert(draftWriteUnknown === true, `${label}：保存后的响应丢失时保留草稿写入身份`)
    const preservedDraft = await textAreaValue('textarea[aria-label="代码草稿正文"]')
    assert(preservedDraft === draftTyped, `${label}：切回及刷新均保留未保存的编辑`)
    const draftRecovered = await clickButton('核对回执并重试')
    assert(draftRecovered === 'clicked', `${label}：可以按原身份核对保存回执`)
    const savedShown = await poll(() => evaluate(`document.body.innerText.includes('草稿已保存')`), 30_000)
    assert(savedShown === true, `${label}：保存后显示草稿修订号与保存结果`)
    const revisionShown = await evaluate(`/修订 \\d+/.test(document.body.innerText)`)
    assert(revisionShown === true, `${label}：草稿卡片显示当前修订号`)

    const handoff = await requestJson(
      origin,
      '/dailyscreen/api/execute',
      {
        method: 'POST',
        body: JSON.stringify({
          requestId: `browser-handoff-${Date.now()}`,
          command: { name: 'import.draft.handoff', input: { codes: ['600000', '688981'], source: '问财结果' } },
        }),
      },
      cookie,
    )
    assert(handoff.body?.status === 'committed', `${label}：交接已经登记（${handoff.body?.error?.code ?? handoff.body?.status}）`)
    const draftRefreshed = await clickButton('刷新草稿')
    assert(draftRefreshed === 'clicked', `${label}：可以刷新草稿与交接（${draftRefreshed}）`)
    const handoffShown = await poll(() => evaluate(`document.body.innerText.includes('新交接')`), 30_000)
    assert(handoffShown === true, `${label}：新交接到达后由用户决定怎么处理`)
    const appended = await clickButton('追加到草稿')
    assert(appended === 'clicked', `${label}：可以选「追加到草稿」（${appended}）`)
    let draftAfter = null
    const draftMerged = await poll(async () => {
      draftAfter = await textAreaValue('textarea[aria-label="代码草稿正文"]')
      return typeof draftAfter === 'string' && draftAfter.includes('688981') && draftAfter.split('\n').filter((line) => line.trim() === '000001').length === 1
        ? draftAfter
        : null
    }, 30_000)
    assert(draftMerged !== null, `${label}：追加后草稿包含交接的代码且没有重复行（${JSON.stringify(draftAfter)}）`)
    const queueBeforeDraft = await requestJson(origin, '/dailyscreen/api/candidates?limit=200', undefined, cookie)
    const pinganBefore = (queueBeforeDraft.body?.items ?? []).find((item) => item.code === '000001')
    await clickButton('粘贴文本')
    await setTextArea('textarea[aria-label="粘贴文本"]', '600000')
    const addedUnrelated = await clickButton('加入待提交')
    assert(addedUnrelated === 'clicked' && (await waitForPendingCount(1)), `${label}：先留一份独立来源待提交`)
    await dropCommittedResponse('import.submit')
    const draftSubmitted = await clickButton('提交草稿')
    assert(draftSubmitted === 'clicked', `${label}：可以明确提交草稿（${draftSubmitted}）`)
    const draftImportUnknown = await waitForText('用原 requestId 重试（1 个来源）')
    assert(draftImportUnknown === true, `${label}：草稿提交丢失响应后锁定原请求`)
    const draftRetry = await clickButton('用原 requestId 重试（1 个来源）')
    assert(draftRetry === 'clicked' && (await waitForPendingCount(1)), `${label}：找回草稿回执并保留独立待提交来源`)
    const queueAfterDraft = await requestJson(origin, '/dailyscreen/api/candidates?limit=200', undefined, cookie)
    const pinganAfter = (queueAfterDraft.body?.items ?? []).find((item) => item.code === '000001')
    assert(
      (pinganAfter?.sourceCount ?? 0) > (pinganBefore?.sourceCount ?? 0),
      `${label}：只有明确提交草稿才给 000001 追加来源证据（${pinganBefore?.sourceCount} → ${pinganAfter?.sourceCount}）`,
    )

    assert(session.exceptions.length === 0, `${label}：页面没有未捕获异常（${session.exceptions.join(' | ') || '无'}）`)
  } finally {
    await session?.send('Browser.close').catch(() => undefined)
    session?.close()
    const closed = await waitFor(() => browser.exitCode !== null || browser.signalCode !== null, 15_000)
    if (closed !== true) spawnSync('taskkill', ['/pid', String(browser.pid), '/T', '/F'], { stdio: 'ignore' })
    await waitFor(() => browser.exitCode !== null || browser.signalCode !== null, 15_000)
    if (path.dirname(realpathSync(profileDir)) !== browserRoot) {
      throw new Error(`浏览器资料目录不在本次隔离根内：${profileDir}`)
    }
    // Windows 上浏览器退出后，文件句柄可能还需要一点时间释放。
    await rm(profileDir, { recursive: true, maxRetries: 8, retryDelay: 250 })
  }
}

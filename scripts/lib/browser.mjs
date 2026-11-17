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
  SAMPLE_WENCAI_API,
  SAMPLE_WATCHLIST,
  SAMPLE_XLSX_FORMULA,
  SAMPLE_XLSX_REAL,
  SAMPLE_XLSX_SHEETS,
  resetClassificationFilters,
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
 * @param {{ origin: string, token: string, cookie: string, devRoot: string, label: string, reporter: { assert(condition: boolean, message: string): boolean }, classification?: { picks: { securityId: string, code: string, name: string }[] } | null }} options
 */
export async function verifyWorkbench({ origin, token, cookie, devRoot, label, reporter, classification = null }) {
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
    const queueShown = await poll(
      () => evaluate("document.querySelector('input[aria-label=\"按名称或代码查找\"]') !== null"),
      30_000,
    )
    assert(queueShown === true, `${label}：点「开始归类」后打开候选归类工作台`)
    const queueRow = await waitForText('000001', 30_000)
    assert(queueRow === true, `${label}：候选列表里能看到本次导入的证券（000001）`)

    // —— 候选归类：筛选、逐股处理与回看、批量、过期动作、重开恢复（真实点击） ——
    const picks = classification?.picks ?? []
    assert(picks.length >= 5, `${label}：候选归类样本足够核对工作台（${picks.length}）`)
    if (picks.length >= 5) {
      // 无头浏览器默认窗口很窄，会走进列表/详情切换模式；批量勾选需要列表与详情同时可见。
      await session.send(
        'Emulation.setDeviceMetricsOverride',
        { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false },
        sessionId,
      )
      const wideList = await poll(
        () => evaluate("document.querySelector('[data-candidate-list]') !== null"),
        15_000,
      )
      assert(wideList === true, `${label}：宽面板同时显示候选列表（批量操作用）`)
      const [first, second, third, fourth, fifth] = picks
      const setInputValue = (selector, value) =>
        evaluate(`(() => {
          const element = document.querySelector(${JSON.stringify(selector)})
          if (element === null) return 'missing'
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
          setter.call(element, ${JSON.stringify(value)})
          element.dispatchEvent(new Event('input', { bubbles: true }))
          return element.value
        })()`)
      const clickExact = (text) =>
        evaluate(`(() => {
          const target = ${JSON.stringify(text)}
          const button = [...document.querySelectorAll('button')].find((el) => (el.innerText ?? '').trim() === target)
          if (button === undefined) return 'missing'
          if (button.disabled) return 'disabled'
          button.click()
          return 'clicked'
        })()`)
      const clickContains = (text) =>
        evaluate(`(() => {
          const target = ${JSON.stringify(text)}
          const button = [...document.querySelectorAll('button')].find((el) => (el.innerText ?? '').includes(target))
          if (button === undefined) return 'missing'
          if (button.disabled) return 'disabled'
          button.click()
          return 'clicked'
        })()`)
      const currentCard = () =>
        evaluate(`(() => {
          const card = document.querySelector('section[aria-label="当前候选"]')
          return card === null ? null : card.innerText
        })()`)
      const currentActionReady = (text) => evaluate(`[...document.querySelectorAll('section[aria-label="当前候选"] button')]
        .some((element) => element.innerText.trim() === ${JSON.stringify(text)} && !element.disabled)`)
      const clickRow = (securityId) =>
        evaluate(`(() => {
          const row = document.querySelector(${JSON.stringify('[data-candidate-id="' + securityId + '"]')})
          if (row === null) return 'missing'
          row.click()
          return 'clicked'
        })()`)
      const toggleRow = (securityId, shift) =>
        evaluate(`(() => {
          const row = document.querySelector(${JSON.stringify('[data-candidate-id="' + securityId + '"]')})
          if (row === null) return 'missing'
          const box = row.querySelector('input[type=checkbox]')
          if (box === null) return 'missing'
          box.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: ${shift ? 'true' : 'false'} }))
          return 'clicked'
        })()`)
      /** 等「清除查找」按钮消失：说明清空搜索的响应已经应用，随后再输入新条件。 */
      const waitSearchCleared = () =>
        poll(
          () =>
            evaluate(`![...document.querySelectorAll('button')].some((el) => (el.innerText ?? '').trim() === '清除查找')`),
          30_000,
        )
      /** 等「清除查找」按钮出现：说明新搜索条件已经生效。 */
      const waitSearchApplied = () =>
        poll(
          () =>
            evaluate(`[...document.querySelectorAll('button')].some((el) => (el.innerText ?? '').trim() === '清除查找')`),
          30_000,
        )
      const httpCandidate = async (pick) =>
        (await requestJson(origin, `/dailyscreen/api/candidate?candidateId=${encodeURIComponent(pick.securityId)}`, undefined, cookie)).body
      const httpAct = async (action, pick, revision, suffix) =>
        requestJson(
          origin,
          '/dailyscreen/api/execute',
          {
            method: 'POST',
            body: JSON.stringify({
              requestId: `browser-classify-${suffix}-${Date.now()}`,
              command: { name: 'candidate.act', input: { action, items: [{ candidateId: pick.securityId, expectedRevision: revision }] } },
            }),
          },
          cookie,
        )

      // 1) 按代码查找并打开候选；稍后处理后自动前进，再回看仍显示真实状态。
      assert(
        (await setInputValue('input[aria-label="按名称或代码查找"]', first.code)) === first.code,
        `${label}：在查找框里输入 ${first.code}`,
      )
      assert((await clickExact('查找')) === 'clicked', `${label}：点「查找」应用搜索`)
      const foundRow = await poll(
        () => evaluate(`document.querySelector(${JSON.stringify('[data-candidate-id="' + first.securityId + '"]')}) !== null`),
        30_000,
      )
      assert(foundRow === true, `${label}：按代码查找到 ${first.name}（${first.code}）`)
      assert((await clickRow(first.securityId)) === 'clicked', `${label}：点选候选打开详情`)
      const firstCard = await poll(async () => {
        const text = await currentCard()
        return typeof text === 'string' && text.includes(first.code) ? text : null
      }, 30_000)
      assert(firstCard !== null, `${label}：详情显示当前候选 ${first.name}`)
      await poll(() => currentActionReady('稍后处理'), 30_000)
      assert(
        (await clickExact('稍后处理')) === 'clicked',
        `${label}：候选详情上的「稍后处理」可点击`,
      )
      const savedNotice = await waitForText('稍后处理已保存', 30_000)
      assert(savedNotice === true, `${label}：动作保存后显示真实回执文案`)
      const advanced = await poll(async () => {
        const text = await currentCard()
        if (typeof text === 'string' && !text.includes(first.code)) return text
        const ended = await evaluate("document.body.innerText.includes('本轮结束')")
        return ended === true ? '本轮结束' : null
      }, 30_000)
      assert(advanced !== null, `${label}：完成后自动沿本轮路径前进到下一只（或本轮结束）`)
      assert((await clickExact('上一个')) === 'clicked', `${label}：可以点「上一个」回看`)
      const reviewed = await poll(async () => {
        const text = await currentCard()
        return typeof text === 'string' && text.includes(first.code) ? text : null
      }, 30_000)
      assert(reviewed !== null, `${label}：回看回到刚才处理的候选`)
      const reviewedState = await evaluate("document.querySelector('section[aria-label=\"当前候选\"] span')?.parentElement?.innerText.includes('稍后处理') ?? false")
      assert(reviewedState === true, `${label}：回看显示当前业务事实（稍后处理）`)

      // 导航成功落库后让队列读取失败，重试只读回原导航并刷新。
      await evaluate(`(() => {
        const original = window.fetch
        let committed = false
        window.fetch = async (...args) => {
          const [url, init] = args
          if (committed && String(url).startsWith('/dailyscreen/api/candidates?')) {
            window.fetch = original
            throw new Error('导航已提交，列表读取失败')
          }
          if (String(url).includes('/dailyscreen/api/execute') && init?.body !== undefined &&
              String(init.body).includes('candidate.navigate')) {
            const response = await original.apply(window, args)
            committed = response.ok
            return response
          }
          return original.apply(window, args)
        }
      })()`)
      assert((await clickExact('下一个')) === 'clicked', `${label}：切换失败前可以点「下一个」`)
      const navFailed = await waitForText('切换失败，请重试。', 30_000)
      assert(navFailed === true, `${label}：导航失败单独显示重试入口`)
      assert((await clickExact('重试切换')) === 'clicked', `${label}：可以单独重试导航`)
      const navRetried = await waitForText('本轮结束', 30_000)
      assert(navRetried === true, `${label}：重试导航后进入本轮结束，没有重复归类`)

      // 2) Shift 连选两只并批量稍后处理；确认框列出证券，结果留在列表。
      await clickContains('清除查找')
      assert((await waitSearchCleared()) === true, `${label}：清空查找条件已生效`)
      await setInputValue('input[aria-label="按名称或代码查找"]', classification.searchPrefix)
      await clickExact('查找')
      assert((await waitSearchApplied()) === true, `${label}：共同代码前缀搜索已生效`)
      const bothRows = await poll(
        () =>
          evaluate(
            `document.querySelector(${JSON.stringify('[data-candidate-id="' + first.securityId + '"]')}) !== null &&
             document.querySelector(${JSON.stringify('[data-candidate-id="' + fourth.securityId + '"]')}) !== null`,
          ),
        30_000,
      )
      assert(bothRows === true, `${label}：按共同代码前缀筛出两只批量目标（${classification.searchPrefix}：${first.code}/${fourth.code}）`)
      const rowCount = await evaluate(`document.querySelectorAll('[data-candidate-id]').length`)
      const selectAllClicked = await evaluate(`(() => {
        const box = document.querySelector('input[aria-label="全选当前筛选结果"]')
        if (box === null) return 'missing'
        box.click()
        return 'clicked'
      })()`)
      assert(selectAllClicked === 'clicked', `${label}：表头「全选当前筛选结果」可点击`)
      const allSelected = await poll(
        () =>
          evaluate(
            `document.body.innerText.includes(${JSON.stringify(`已选 ${rowCount} 只`)})`,
          ),
        30_000,
      )
      assert(allSelected === true, `${label}：全选后批量操作条显示当前筛选的 ${rowCount} 只`)
      assert((await clickExact('清除选择')) === 'clicked', `${label}：清除全选`)
      // 把 A 的请求留在浏览器，等 B 写入后再送给 Core。
      await evaluate(`(() => {
        const original = window.fetch
        let release
        const gate = new Promise((resolve) => { release = resolve })
        window.__releaseOlderCandidateView = release
        window.__olderCandidateStatus = null
        window.fetch = async (...args) => {
          if (String(args[0]) === '/dailyscreen/api/execute' && args[1]?.body) {
            const command = JSON.parse(args[1].body).command
            if (command.name === 'candidate.view' && command.input.candidateId === ${JSON.stringify(first.securityId)}) {
              window.fetch = original
              await gate
              const response = await original.apply(window, args)
              window.__olderCandidateStatus = response.status
              return response
            }
          }
          return original.apply(window, args)
        }
      })()`)
      await clickRow(first.securityId)
      await clickRow(fourth.securityId)
      const latestSelection = await poll(async () => {
        const text = await currentCard()
        if (typeof text !== 'string') return null
        return text.includes(fourth.code) && !text.includes(first.code) ? text : null
      }, 30_000)
      assert(latestSelection !== null, `${label}：快速切换 A→B 时以较新的选择为准（${fourth.code}）`)
      await evaluate('window.__releaseOlderCandidateView()')
      assert((await poll(() => evaluate('window.__olderCandidateStatus === 409'), 30_000)) === true,
        `${label}：Core 拒绝在 B 之后到达的 A`)
      const persistedSelection = await requestJson(origin, '/dailyscreen/api/candidates?limit=1', undefined, cookie)
      assert(persistedSelection.body?.current?.candidateId === fourth.securityId,
        `${label}：正式读取仍恢复较新的选择 B`)
      await evaluate(`(() => {
        const original = window.fetch
        window.fetch = async (...args) => {
          const response = await original.apply(window, args)
          if (String(args[0]) === '/dailyscreen/api/execute' && args[1]?.body &&
              JSON.parse(args[1].body).command.name === 'candidate.view' && response.ok) {
            window.fetch = original
            throw new Error('选股已落库，响应丢失')
          }
          return response
        }
      })()`)
      assert((await clickRow(first.securityId)) === 'clicked' && (await waitForText('核对选股回执', 30_000)) === true,
        `${label}：点选落库但响应丢失时保留选股回执入口`)
      const externalView = await requestJson(origin, '/dailyscreen/api/execute', {
        method: 'POST',
        body: JSON.stringify({
          requestId: `browser-later-view-${Date.now()}`,
          command: { name: 'candidate.view', input: { candidateId: fourth.securityId } },
        }),
      }, cookie)
      assert(externalView.body?.result?.current?.candidateId === fourth.securityId, `${label}：另一入口已改变当前证券`)
      await clickRow(first.securityId)
      assert((await poll(async () => {
        const status = await evaluate(`[...document.querySelectorAll('button')]
          .some((button) => button.innerText.trim() === '核对选股回执')`)
        return !status && (await currentCard())?.includes(fourth.code) && await currentActionReady('稍后处理')
      }, 30_000)) === true,
        `${label}：再次点同一行按原身份核对`)
      const latestView = await requestJson(origin, '/dailyscreen/api/candidates?limit=1', undefined, cookie)
      assert(latestView.body?.current?.candidateId === fourth.securityId, `${label}：读回选股回执不覆盖后来建立的位置`)
      // 重复运行也只用当前待归类的候选，避免批量状态门受此前记录影响。
      await clickContains('待归类（')
      const visibleIds = await poll(async () => {
        const page = await requestJson(origin, '/dailyscreen/api/candidates?limit=100', undefined, cookie)
        if (page.body?.filters?.scopes?.join() !== 'unprocessed') return null
        const ids = await evaluate(
          `[...document.querySelectorAll('[data-candidate-id]')].map((el) => el.dataset.candidateId)`,
        )
        const expected = page.body.items.map((item) => item.candidateId)
        return ids.length >= 2 && JSON.stringify(ids) === JSON.stringify(expected) ? ids : null
      }, 30_000) ?? []
      assert(
        Array.isArray(visibleIds) && visibleIds.length >= 2,
        `${label}：筛选结果里至少有两只候选可供勾选（${Array.isArray(visibleIds) ? visibleIds.length : 0}）`,
      )
      // 保留 Shift 产生的选区，直接交给批量确认。
      assert((await toggleRow(visibleIds[0], false)) === 'clicked', `${label}：勾选锚点候选`)
      assert((await toggleRow(visibleIds[1], true)) === 'clicked', `${label}：按住 Shift 连选下一只`)
      const shiftRange = await poll(() => evaluate("document.body.innerText.includes('已选 2 只')"), 30_000)
      assert(shiftRange === true, `${label}：Shift 连选一次选中范围内的两只`)
      const batchTargets = visibleIds.slice(0, 2).map((id) => id.split('.')[0])
      const batchBar = await poll(() => evaluate("document.body.innerText.includes('已选 2 只')"), 30_000)
      assert(batchBar === true, `${label}：Shift 连选后批量操作条显示已选 2 只`)
      assert((await clickExact('批量稍后处理')) === 'clicked', `${label}：打开批量确认`)
      const dialogText = await poll(
        () =>
          evaluate(`(() => {
            const dialog = document.querySelector('[role=dialog]')
            return dialog === null ? null : dialog.innerText
          })()`),
        30_000,
      )
      assert(
        typeof dialogText === 'string' && batchTargets.every((code) => dialogText.includes(code)),
        `${label}：确认框列出 Shift 选区的两只证券（${batchTargets.join('/')}）`,
      )
      assert((await clickExact('确认稍后处理')) === 'clicked', `${label}：确认批量处理`)
      const batchDone = await poll(() => evaluate("document.body.innerText.includes('成功 2')"), 30_000)
      assert(batchDone === true, `${label}：批量结果逐股回报成功 2`)

      // 3) 另一只先被正式入口改过：批量里逐项报冲突，刷新后可只重试失败项。
      const staleTarget = fifth
      const staleDetail = await httpCandidate(staleTarget)
      const staleAct = await httpAct('later', staleTarget, staleDetail?.revision ?? 0, 'stale')
      assert(
        staleAct.status === 200 && staleAct.body?.result?.succeeded === 1,
        `${label}：浏览器保留旧版本时，正式入口先改了一只候选（${staleAct.body?.result?.succeeded}）`,
      )
      const staleRows = await poll(
        () =>
          evaluate(
            `document.querySelector(${JSON.stringify('[data-candidate-id="' + second.securityId + '"]')}) !== null &&
             document.querySelector(${JSON.stringify('[data-candidate-id="' + staleTarget.securityId + '"]')}) !== null`,
          ),
        30_000,
      )
      assert(staleRows === true, `${label}：批量结果刷新后两只目标仍在同一筛选里`)
      assert((await toggleRow(second.securityId, false)) === 'clicked', `${label}：勾选未处理候选`)
      assert((await toggleRow(staleTarget.securityId, false)) === 'clicked', `${label}：勾选已被别处改过的候选`)
      const staleCount = await poll(() => evaluate("document.body.innerText.includes('已选 2 只')"), 30_000)
      assert(staleCount === true, `${label}：过期批量只勾选两只目标（没有上次选择的残留）`)
      await clickExact('批量稍后处理')
      await clickExact('确认稍后处理')
      const partial = await poll(
        () =>
          evaluate(`(() => {
            const panel = document.querySelector('section[aria-label="批量处理结果"]')
            return panel === null ? null : panel.innerText
          })()`),
        30_000,
      )
      assert(
        typeof partial === 'string' && partial.includes('成功 1') && partial.includes('失败 1'),
        `${label}：批量里一只成功、一只按过期版本拒绝（${partial?.slice(0, 80) ?? '未出现'}）`,
      )
      const partialReceipt = /回执 ([0-9a-f-]{8,})/.exec(partial ?? '')?.[1] ?? null
      // 批量结果先于队列刷新渲染，按钮在刷新结束前是禁用的；等它真正可点再重试。
      const retryReady = await poll(
        () =>
          evaluate(`(() => {
            const button = [...document.querySelectorAll('button')].find((el) => (el.innerText ?? '').trim() === '重试失败项')
            return button === undefined ? null : !button.disabled
          })()`),
        30_000,
      )
      assert(retryReady === true, `${label}：批量结果刷新后「重试失败项」恢复可点`)
      assert((await clickExact('重试失败项')) === 'clicked', `${label}：可以只重试失败项`)
      const retried = await poll(
        () =>
          evaluate(`(() => {
            const panel = document.querySelector('section[aria-label="批量处理结果"]')
            if (panel === null) return null
            const text = panel.innerText
            const isNew = ${partialReceipt === null ? 'true' : `!text.includes(${JSON.stringify(partialReceipt)})`}
            return text.includes('成功 1') && !text.includes('失败') && isNew ? text : null
          })()`),
        30_000,
      )
      assert(
        typeof retried === 'string',
        `${label}：刷新版本后重试失败项成功（${retried?.slice(0, 60) ?? '未出现'}）`,
      )
      const actionIdle = await poll(
        () =>
          evaluate(`(() => {
            const button = [...document.querySelectorAll('button')].find((el) => (el.innerText ?? '').trim() === '刷新')
            return button === undefined ? null : !button.disabled
          })()`),
        30_000,
      )
      assert(actionIdle === true, `${label}：重试结果应用后工作台恢复可操作`)

      // 4) 过期动作：详情里的旧版本提交被 Core 拒绝，并提示刷新。
      await clickContains('清除查找')
      assert((await waitSearchCleared()) === true, `${label}：清空查找条件已生效（过期动作前）`)
      await setInputValue('input[aria-label="按名称或代码查找"]', first.code)
      await clickExact('查找')
      assert((await waitSearchApplied()) === true, `${label}：精确代码查找已生效`)
      await poll(
        () => evaluate(`document.querySelector(${JSON.stringify('[data-candidate-id="' + first.securityId + '"]')}) !== null`),
        30_000,
      )
      await clickRow(first.securityId)
      await poll(async () => {
        const text = await currentCard()
        return typeof text === 'string' && text.includes(first.code) ? text : null
      }, 30_000)
      const currentDetail = await httpCandidate(first)
      const staleSingle = await httpAct('later', first, currentDetail?.revision ?? 0, 'single')
      assert(
        staleSingle.status === 200 && staleSingle.body?.result?.succeeded === 1,
        `${label}：正式入口先把当前候选改成新版本（${staleSingle.body?.result?.succeeded}）`,
      )
      assert((await clickExact('稍后处理')) === 'clicked', `${label}：用界面提交旧版本的动作可点击`)
      const staleRejected = await waitForText('候选状态已变化', 30_000)
      assert(staleRejected === true, `${label}：界面提交旧版本时 Core 拒绝并提示刷新`)
      const refreshed = await poll(async () => {
        const text = await currentCard()
        return typeof text === 'string' && text.includes('稍后处理') ? text : null
      }, 30_000)
      assert(refreshed !== null, `${label}：被拒绝后卡片刷新为真实状态`)

      // 5) 重开页面：筛选、当前候选与浏览路径由 Core 恢复。
      await clickContains('清除查找')
      assert((await waitSearchCleared()) === true, `${label}：重开前清空查找条件已生效`)
      await setInputValue('input[aria-label="按名称或代码查找"]', second.code)
      await clickExact('查找')
      assert((await waitSearchApplied()) === true, `${label}：重开前的精确代码查找已生效`)
      await poll(
        () => evaluate(`document.querySelector(${JSON.stringify('[data-candidate-id="' + second.securityId + '"]')}) !== null`),
        30_000,
      )
      await clickRow(second.securityId)
      await poll(async () => {
        const text = await currentCard()
        return typeof text === 'string' && text.includes(second.code) ? text : null
      }, 30_000)
      await session.send('Page.reload', {}, sessionId)
      const reloaded = await poll(
        () => evaluate("document.readyState === 'complete' && document.body !== null && document.body.innerText.length > 50"),
        60_000,
      )
      assert(reloaded === true, `${label}：候选工作台所在页面重新加载`)
      await evaluate(`(() => {
        const closer = [...document.querySelectorAll('button')].find((el) => (el.getAttribute('aria-label') ?? '') === '关闭')
        if (closer !== undefined) closer.click()
        return closer !== undefined
      })()`)
      await evaluate(`(() => {
        const button = [...document.querySelectorAll('*')].find((el) => (el.getAttribute('aria-label') ?? '') === ${JSON.stringify(PANEL_LABEL)})
        if (button !== undefined) button.click()
        return button !== undefined
      })()`)
      await waitForText(CALL_BUTTON, 30_000)
      await clickExact('候选归类')
      const restoredSearch = await poll(
        () =>
          evaluate(
            `(() => {
              const input = document.querySelector('input[aria-label="按名称或代码查找"]')
              return input === null ? null : input.value
            })()`,
          ),
        30_000,
      )
      assert(
        restoredSearch === second.code,
        `${label}：重开后恢复已应用的搜索条件（${restoredSearch ?? '未出现'}）`,
      )
      const restoredCard = await poll(async () => {
        const text = await currentCard()
        return typeof text === 'string' && text.includes(second.code) ? text : null
      }, 30_000)
      assert(restoredCard !== null, `${label}：重开后恢复当前候选与浏览路径`)

      // 6) 窄面板：列表与详情往返后回到列表，并恢复原滚动位置。
      await clickContains('清除查找')
      assert((await waitSearchCleared()) === true, `${label}：窄面板核对前清空查找条件`)
      await session.send(
        'Emulation.setDeviceMetricsOverride',
        { width: 620, height: 900, deviceScaleFactor: 1, mobile: false },
        sessionId,
      )
      const narrowApplied = await poll(
        () => evaluate("document.querySelector('section[aria-label=\"当前候选\"]') === null"),
        15_000,
      )
      assert(narrowApplied === true, `${label}：窄面板先显示列表（当前候选卡收起）`)
      // 面板内缩短列表视口，保证少量候选时也能验证非零滚动位置。
      const scrolledTo = await evaluate(`(() => {
        const list = document.querySelector('[data-candidate-list]')
        if (list === null) return null
        const style = document.createElement('style')
        style.id = 'dailyscreen-test-list-viewport'
        style.textContent = '[data-candidate-list] { max-height: 80px !important; }'
        document.head.append(style)
        list.scrollTop = 40
        return list.scrollTop
      })()`)
      assert(scrolledTo === 40, `${label}：窄面板列表滚动到 40 像素（${scrolledTo}）`)
      const narrowRowId = await evaluate("document.querySelector('[data-candidate-id]')?.dataset.candidateId")
      const narrowRowClicked = await clickRow(narrowRowId)
      assert(narrowRowClicked === 'clicked', `${label}：窄面板里点列表行打开详情`)
      const backVisible = await poll(() => evaluate("document.body.innerText.includes('返回列表')"), 30_000)
      assert(backVisible === true, `${label}：窄面板详情提供「返回列表」`)
      assert((await clickExact('返回列表')) === 'clicked', `${label}：从详情返回列表`)
      const listBack = await poll(
        () => evaluate("document.querySelector('[data-candidate-list]') !== null"),
        30_000,
      )
      assert(listBack === true, `${label}：返回后列表重新显示`)
      const restoredScroll = await poll(
        () =>
          evaluate(`(() => {
            const list = document.querySelector('[data-candidate-list]')
            return list === null ? null : list.scrollTop === ${scrolledTo}
          })()`),
        5_000,
      )
      assert(restoredScroll === true, `${label}：返回列表后恢复原来的滚动位置`)
      await evaluate("document.getElementById('dailyscreen-test-list-viewport')?.remove()")
      await session.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId)

      // 在隔离运行日期上原样导入 Lite 的留存 CSV，用真实选区提交归类。
      const evidenceStamp = Date.now()
      await clickExact('全部')
      await poll(async () => {
        const page = await requestJson(origin, '/dailyscreen/api/candidates?limit=1', undefined, cookie)
        const ready = await evaluate(`[...document.querySelectorAll('button')]
          .some((button) => button.innerText.trim() === '查找' && !button.disabled)`)
        return ready && page.body?.filters?.scopes?.length === 2
      }, 30_000)
      const realName = path.basename(SAMPLE_WENCAI_API)
      const realStage = await requestBytes(origin, `/dailyscreen/api/staging?name=${encodeURIComponent(realName)}`,
        readFileSync(SAMPLE_WENCAI_API), cookie)
      const realSubmit = await requestJson(origin, '/dailyscreen/api/execute', {
        method: 'POST',
        body: JSON.stringify({
          requestId: `browser-retained-csv-${evidenceStamp}`,
          command: { name: 'import.submit', input: { sources: [{ kind: 'csv', name: realName, stagingId: realStage.body?.stagingId }] } },
        }),
      }, cookie)
      const sampleBatch = realSubmit.body?.result?.sources?.[0]
      assert(sampleBatch?.counts?.recognized === 41, `${label}：Lite 留存 CSV 原样导入，识别 41 只`)
      await setInputValue('input[aria-label="按名称或代码查找"]', '6001')
      assert((await clickExact('查找')) === 'clicked', `${label}：查找留存 CSV 中的证券`)
      const sampleTargets = ['600108.SH', '600121.SH', '600177.SH'].map((securityId) => ({ securityId }))
      const sampleRows = await poll(() => evaluate(`(() => {
        const ids = [...document.querySelectorAll('[data-candidate-id]')].map((row) => row.dataset.candidateId)
        return ids.filter((id) => ${JSON.stringify(sampleTargets.map(({ securityId }) => securityId))}.includes(id)).length === 3
      })()`), 30_000)
      assert(sampleRows === true, `${label}：实际队列可见导出中的三只证券`)
      const sampleFirst = sampleTargets[0]
      const sampleNext = sampleTargets[1]
      const nextBefore = await httpCandidate(sampleNext)
      if (!['pending', 'later'].includes(nextBefore.state)) {
        const nextReady = await httpAct('reclassify', sampleNext, nextBefore.revision, 'real-prepare')
        assert(nextReady.body?.result?.succeeded === 1, `${label}：为重复回放重新归类真实候选`)
      }
      await clickRow(sampleNext.securityId)
      await clickRow(sampleFirst.securityId)
      assert((await poll(async () => {
        const card = await currentCard()
        return card?.includes(realName) && card.includes('600108')
      }, 30_000)) === true,
        `${label}：在真实导入候选卡读回原件来源`)
      const initialSample = await httpCandidate(sampleFirst)
      if (!['pending', 'later'].includes(initialSample.state)) {
        await poll(() => currentActionReady('重新归类'), 30_000)
        assert((await clickExact('重新归类')) === 'clicked', `${label}：将上次已处理的真实候选重新归类`)
        assert((await poll(async () => {
          const card = await currentCard()
          return card?.includes('600108') && card.includes('暂不关注') && (await httpCandidate(sampleFirst)).state === 'pending'
        }, 30_000)) === true,
          `${label}：真实候选回到待归类`)
      }
      await poll(() => currentActionReady('暂不关注'), 30_000)
      assert((await clickExact('暂不关注')) === 'clicked', `${label}：逐股处理真实 CSV 候选`)
      assert((await poll(async () => {
        const card = await currentCard()
        const ended = await evaluate("document.querySelector('section[aria-label=\"本轮结束\"]') !== null")
        return (card !== null && !card.includes('600108')) || ended
      }, 30_000)) === true,
        `${label}：归类提交后前进到下一只`)
      await poll(() => evaluate(`[...document.querySelectorAll('button')]
        .some((button) => button.innerText.trim() === '上一个' && !button.disabled && button.offsetParent !== null)`), 30_000)
      assert((await clickExact('上一个')) === 'clicked', `${label}：回看刚才处理的真实候选`)
      assert((await poll(async () => (await currentCard())?.includes('600108') &&
        (await httpCandidate(sampleFirst)).state === 'dismissed', 30_000)) === true,
        `${label}：回看的候选在 SQLite 与详情里仍为暂不关注`)
      const orderedSample = await evaluate(`[...document.querySelectorAll('[data-candidate-id]')]
        .map((row) => row.dataset.candidateId)
        .filter((id) => ${JSON.stringify(sampleTargets.map(({ securityId }) => securityId))}.includes(id))`)
      const firstSampleIndex = await evaluate(`[...document.querySelectorAll('[data-candidate-id]')]
        .findIndex((row) => row.dataset.candidateId === ${JSON.stringify(orderedSample[0])})`)
      const lastSampleIndex = await evaluate(`[...document.querySelectorAll('[data-candidate-id]')]
        .findIndex((row) => row.dataset.candidateId === ${JSON.stringify(orderedSample.at(-1))})`)
      const allSample = await evaluate(`[...document.querySelectorAll('[data-candidate-id]')]
        .slice(${firstSampleIndex}, ${lastSampleIndex + 1}).map((row) => row.dataset.candidateId)`)
      assert((await toggleRow(allSample[0], false)) === 'clicked' && (await toggleRow(allSample.at(-1), true)) === 'clicked',
        `${label}：在真实候选间按 Shift 连选`)
      assert((await clickExact('批量重新归类')) === 'clicked', `${label}：用 Shift 选区打开批量确认`)
      const sampleDialog = await evaluate("document.querySelector('[role=dialog]')?.innerText")
      assert(typeof sampleDialog === 'string' && sampleTargets.every(({ securityId }) => sampleDialog.includes(securityId.split('.')[0])),
        `${label}：确认显示三只真实导出候选`)
      await clickExact('确认重新归类')
      assert((await poll(async () => evaluate("document.querySelector('section[aria-label=\"批量处理结果\"]')?.innerText.includes('600108') ?? false"), 30_000)) === true,
        `${label}：同一 Shift 选区提交逐股批量并留在列表`)
      const sampleAfter = await httpCandidate(sampleFirst)
      assert(sampleAfter.state === 'pending' && sampleAfter.history[0]?.action === 'reclassified' &&
        sampleAfter.sources.some((source) => source.batchId === sampleBatch?.batchId),
        `${label}：归类状态、动作记录与真实 CSV 来源在正式详情一致`)
      assert((await poll(() => evaluate(`document.querySelector('[data-candidate-list]') !== null &&
        document.querySelector('[data-candidate-id="600108.SH"]') !== null`), 30_000)) === true,
        `${label}：批量提交后保留真实候选所在列表`)
      const reopenedWorker = await requestJson(origin, '/dailyscreen/api/retry', { method: 'POST' }, cookie)
      assert(reopenedWorker.status === 200, `${label}：真实 CSV 归类后重开 worker`)
      await clickExact('刷新')
      const restoredReal = await requestJson(origin, '/dailyscreen/api/candidates?limit=100', undefined, cookie)
      assert(restoredReal.body?.search === '6001' && restoredReal.body?.current?.candidateId === sampleFirst.securityId &&
        restoredReal.body?.items?.some((item) => item.candidateId === sampleFirst.securityId && item.state === 'pending'),
        `${label}：重开后恢复真实筛选、原列表与当前证券`)
      assert((await poll(async () => {
        const card = await currentCard()
        return card?.includes(realName) && card.includes('重新归类')
      }, 30_000)) === true, `${label}：重开后详情仍可读回原件与最新处理记录`)

      // 7) 清理待归类池：确认后列表如实变空。
      await clickContains('清除查找')
      assert((await waitSearchCleared()) === true, `${label}：清理前清空查找条件已生效`)
      await clickContains('待归类')
      const unprocessedScope = await poll(
        () =>
          evaluate(`(() => {
            const list = document.querySelector('[data-candidate-list]')
            if (list === null) return false
            const text = list.innerText
            return text.length > 0 && !text.includes('已清理') && !text.includes('暂不关注') && !text.includes('已观察')
          })()`),
        30_000,
      )
      assert(unprocessedScope === true, `${label}：切到「待归类」后列表只含未处理候选`)
      assert((await clickExact('清理待归类池')) === 'clicked', `${label}：点「清理待归类池」`)
      await evaluate(`(() => {
        const original = window.fetch
        window.__cleanupRequest = null
        window.fetch = async (...args) => {
          const response = await original.apply(window, args)
          if (String(args[0]) === '/dailyscreen/api/execute' &&
              args[1]?.body && JSON.parse(args[1].body).command.name === 'candidate.cleanup' && response.ok) {
            window.fetch = original
            window.__cleanupRequest = (await response.clone().json()).requestId
            throw new Error('清理已提交，响应丢失')
          }
          return response
        }
      })()`)
      assert((await clickExact('确认清理')) === 'clicked', `${label}：确认清理`)
      assert((await waitForText('清理结果未知', 30_000)) === true, `${label}：清理响应丢失后界面提供原回执入口`)
      const lateCandidate = await httpCandidate(sampleNext)
      const reclassified = await httpAct('reclassify', sampleNext, lateCandidate.revision, 'cleanup-after')
      assert(reclassified.body?.result?.succeeded === 1, `${label}：响应丢失后另一次操作产生新的待归类项`)
      const cleanupRequestId = await evaluate('window.__cleanupRequest')
      assert((await clickExact('核对清理回执')) === 'clicked', `${label}：按原 requestId 核对清理回执`)
      assert((await waitForText(`回执 ${cleanupRequestId}`, 30_000)) === true, `${label}：界面读回原清理回执`)
      assert((await httpCandidate(sampleNext)).state === 'pending', `${label}：恢复回执保留后来进入池中的候选`)
      assert((await clickExact('清理待归类池')) === 'clicked', `${label}：新一轮清理需要重新确认`)
      assert((await clickExact('确认清理')) === 'clicked', `${label}：清理剩余的一只候选`)
      const cleared = await poll(() => evaluate("document.body.innerText.includes('已清理')"), 30_000)
      assert(cleared === true, `${label}：清理后显示真实结果`)
      const empty = await poll(
        () =>
          evaluate(`(() => {
            const list = document.querySelector('[data-candidate-list]')
            return list === null ? null : list.innerText.includes('没有符合筛选条件的股票。')
          })()`),
        30_000,
      )
      assert(empty === true, `${label}：清理后待归类列表为空`)
      const afterCleanup = await requestJson(origin, '/dailyscreen/api/candidates?limit=1000', undefined, cookie)
      assert(
        (afterCleanup.body?.counts?.unprocessed ?? -1) === 0,
        `${label}：清理后待归类计数为 0（${afterCleanup.body?.counts?.unprocessed}）`,
      )
      // 后面的草稿核对要看全部候选：恢复默认条件，避免停在「待归类」空列表上。
      await resetClassificationFilters({ origin, cookie })
    }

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

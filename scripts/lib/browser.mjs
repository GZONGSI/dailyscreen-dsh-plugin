/**
 * 真实浏览器核对：用 headless Edge/Chrome（独立资料目录）+ CDP 打开隔离宿主页面，
 * 点侧栏的 DailyScreen 条目，点面板上的调用按钮，核对页面上真的出现了结果。
 *
 * 这一步独立于 HTTP 断言：面板没渲染、按钮没接线、注册 id 不一致，这里都会失败。
 * 浏览器资料目录放在隔离根里，不碰日用浏览器配置。
 */
import { pickMonitoringDates } from './monitoring-calendar.mjs'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import {
  closeHeadlessBrowser,
  connectBrowser,
  findBrowser,
  freePort,
  launchHeadlessBrowser,
  pollValue as poll,
} from './headless-browser.mjs'
import { requestBytes, requestJson, hostPageUrl } from './isolation.mjs'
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

/** 侧栏条目与主面板共用的 id（与 src/client/index.tsx 的 PANEL_ID 一致）。 */
const PANEL_LABEL = 'DailyScreen'

/** 面板上的调用按钮文案（与 src/client/index.tsx 一致）。 */
const CALL_BUTTON = '执行一次测试调用'

async function verifyGlobalProgress({ evaluate, setViewport, assert, label }) {
  // 固定轮次状态，覆盖快任务与异常，避免在验收时触发真实行情采集。
  await setViewport(1440, 900)
  const positions = () => evaluate(`[...document.querySelectorAll('.ds-nav button')].map(b => b.getBoundingClientRect().x).join(',')`)
  await poll(() => evaluate(`!!document.querySelector('.ds-run-percent')`), 3000)
  const start = await positions()
  const outsideTab = () => evaluate(`(() => {
    const tab = document.querySelector('.ds-data-tab')
    const percent = tab?.querySelector('.ds-run-percent')
    if (!percent) return false
    const bounds = tab.getBoundingClientRect()
    const value = percent.getBoundingClientRect()
    return value.left > bounds.right && value.right <= tab.closest('.ds-nav').getBoundingClientRect().right + 1
  })()`)
  assert(await outsideTab(), label + '：空闲时数字占位在数据后台按钮外')
  await evaluate(`(() => {
    const original = window.fetch
    window.__progressFetch = original
    window.fetch = async (url, options) => {
      const response = await original(url, options)
      if (!String(url).includes('/market/status') || !window.__progressRun) return response
      return Response.json({ ...await response.json(), lastRun: window.__progressRun })
    }
  })()`)
  const show = async (status, total, state) => {
    await evaluate(`(() => {
      window.__progressRun = {runId: 'progress-' + ${total}, status: '${status}', total: ${total},
        phase: 'quotes', done: ${status === 'success' ? total : 67}, failed: ${status === 'partial' ? 2 : 0},
        currentSecurityName: '测试证券', currentSecurity: '000001.SZ'}
      window.dispatchEvent(new Event('dailyscreen:market-requested'))
    })()`)
    return poll(() => evaluate(`document.querySelector('.ds-run-line')?.dataset.state === '${state}'`), 3500)
  }
  try {
    assert(await show('queued', 0, 'preparing'), label + '：未知总数显示准备线')
    assert(await show('running', 100, 'running') && await evaluate(`document.querySelector('.ds-run-percent').dataset.value === '67%' &&
      document.querySelector('.ds-data-tab').title.includes('测试证券')`), label + '：宽屏显示进度和当前证券')
    assert(await outsideTab() && start === await positions(), label + '：进度数字在按钮外且不改变页签位置')
    await setViewport(380, 900)
    assert(await poll(() => evaluate(`!!document.querySelector('.ds-run-line') && !document.querySelector('.ds-run-percent')`), 3000),
      label + '：窄栏只显示细线')
    await setViewport(1440, 900)
    assert(await poll(() => evaluate(`!!document.querySelector('.ds-run-percent')`), 3000), label + '：恢复宽屏后页签仍可见')
    assert(await show('success', 100, 'success') && await poll(() => evaluate(`!document.querySelector('.ds-run-line')`), 5000),
      label + '：完成后自动收起')
    assert(await show('partial', 101, 'warning'), label + '：部分失败保留提示')
  } finally {
    await evaluate(`window.fetch = window.__progressFetch; delete window.__progressFetch; delete window.__progressRun`)
  }
  await evaluate(`document.querySelector('.ds-data-tab').click()`)
  assert(await poll(() => evaluate(`!document.querySelector('.ds-run-line')`), 3000), label + '：进入数据后台清除异常提示')
}

async function verifyImportActions({ origin, cookie, label, assert, evaluate, evaluateHandle, clickButton, setViewport, session, sessionId }) {
  const output = process.env.DAILYSCREEN_VERIFY_IMPORT_DATA_EVIDENCE
  const capture = async (name) => {
    if (!output) return
    mkdirSync(output, { recursive: true })
    const screenshot = await session.send('Page.captureScreenshot', { format: 'png' }, sessionId)
    if (screenshot.result?.data) writeFileSync(path.join(output, name + '.png'), Buffer.from(screenshot.result.data, 'base64'))
  }
  const wait = (text) => poll(() => evaluate('document.body.innerText.includes(' + JSON.stringify(text) + ')'), 7000, 100)
  const pending = (count) => wait('提交导入（' + count + ' 个来源）')
  const setInput = (value) => evaluate(
    '(() => { const input = document.querySelector(".ds-import-source-box textarea");' +
    'Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, ' + JSON.stringify(value) +
    '); input.dispatchEvent(new Event("input", {bubbles: true})); })()',
  )
  const getInput = () => evaluate('document.querySelector(".ds-import-source-box textarea").value')
  for (const width of [1440, 380]) {
    await setViewport(width, 900)
    assert(await wait('还没有导入记录。') && await wait('先选择来源'), label + '：空记录与空来源各有提示')
    const appearance = await evaluate(`(() => {
      const entry = document.querySelector('.ds-import-entry')
      const box = entry?.querySelector('.ds-import-source-box')
      const result = document.querySelector('.ds-import-result-empty')
      const metrics = [...(result?.querySelectorAll('dd') ?? [])]
      return Boolean(box) && getComputedStyle(box).backgroundColor === getComputedStyle(entry).backgroundColor &&
        getComputedStyle(box).userSelect === 'none' && document.querySelector('.ds-import-layout .ds-work-area-title') === null &&
        metrics.length === 9 && metrics.every((item) => item.textContent === '—')
    })()`)
    assert(appearance === true, label + '：' + width + ' 像素空态保留九项结果占位，输入框与卡片同底色')
    await dismissHostPrompt(evaluate)
    await capture('import-empty-' + width)
  }
  await setViewport(1440, 900)

  const unadded = '000001\n600519\n' + SAMPLE_LINK
  await setInput(unadded)
  await session.send('DOM.enable', {}, sessionId)
  const objectId = await evaluateHandle('document.querySelector(".ds-import-source-box input[type=file]")')
  const selection = await session.send('DOM.setFileInputFiles', { files: [SAMPLE_WATCHLIST, SAMPLE_XLSX_SHEETS], objectId }, sessionId)
  assert(selection.error === undefined && await pending(2), label + '：文件选择器多选导入两份真实原件')
  assert(await getInput() === unadded, label + '：文件选择保留未加入的输入')

  await evaluate('(() => {' +
    'const transfer = new DataTransfer(); transfer.items.add(new File(["600000"], "drop-06.txt"));' +
    'const target = document.querySelector(".ds-import-source-box textarea");' +
    'target.dispatchEvent(new DragEvent("drop", {dataTransfer: transfer, bubbles: true, cancelable: true}));' +
    '})()')
  assert(await pending(3), label + '：文件拖到统一输入区后进入同一列表')
  assert(await clickButton('加入待提交') === 'clicked' && await pending(5),
    label + '：连续代码成一块，独占一行的问财链接单独登记')
  assert(await clickButton('移除') === 'clicked' && await pending(4), label + '：待提交来源可逐项移除')

  await evaluate('(() => {' +
    'const fetchOriginal = window.fetch;' +
    'window.fetch = async (...args) => {' +
    'if (String(args[0]) === "/dailyscreen/api/execute" && JSON.parse(args[1].body).command.name === "import.submit") {' +
    'window.fetch = fetchOriginal; return Response.json({error:{code:"invalid-input",message:"验收夹具明确拒绝"}}, {status:400}); }' +
    'return fetchOriginal(...args); }; })()')
  assert(await clickButton('提交导入（4 个来源）') === 'clicked' && await wait('本次提交未受理'),
    label + '：明确拒绝时给出原因')
  assert(await evaluate('!document.querySelector(".ds-import-source-box textarea").disabled') && await pending(4),
    label + '：明确拒绝后来源仍可编辑')
  await capture('import-rejected')

  await evaluate('(() => { const original = window.fetch; let release;' +
    'const gate = new Promise((resolve) => { release = resolve }); window.__releaseImport = release;' +
    'window.fetch = async (...args) => {' +
    'if (String(args[0]) !== "/dailyscreen/api/execute" || JSON.parse(args[1].body).command.name !== "import.submit") return original(...args);' +
    'await gate; const response = await original(...args); window.fetch = original;' +
    'window.__committedImport = await response.clone().json(); throw new TypeError("验收夹具丢弃应答"); }; })()')
  try {
    assert(await clickButton('提交导入（4 个来源）') === 'clicked' && await wait('正在提交导入'),
      label + '：提交在途时显示真实操作状态')
    assert(await evaluate('document.querySelector(".ds-import-source-box textarea").disabled'), label + '：提交中锁定输入')
    await capture('import-submitting')
  } finally {
    await evaluate('window.__releaseImport?.()')
  }
  assert(await wait('核对本次提交') && await evaluate('document.querySelector(".ds-import-source-box textarea").disabled'),
    label + '：已提交而应答丢失时锁定原来源')
  await capture('import-unknown')
  assert(await clickButton('核对本次提交') === 'clicked' && await wait('本次提交结果'),
    label + '：按原请求找回回执')
  const committed = await evaluate('window.__committedImport')
  const receipt = await requestJson(origin, '/dailyscreen/api/receipt?requestId=' + encodeURIComponent(committed?.requestId), undefined, cookie)
  const batches = receipt.body?.result?.sources ?? []
  assert(batches.map((batch) => batch.kind).join(',') === 'xlsx,text,text,link', label + '：回执保留来源类型和顺序')
  assert(await wait('已发布'), label + '：按批次显示真实发布状态')
  await capture('import-published')

  const history = (id) => evaluate('document.querySelector(\'[aria-label="导入历史"] [data-batch-id="' +
    id + '"]\')?.click()')
  const priorResult = await evaluate('document.querySelector("[data-import-batch-name]")?.textContent')
  await setInput('000001')
  assert(await clickButton('加入待提交') === 'clicked' && await pending(1), label + '：新来源可等待下一次提交')
  await setInput(unadded)
  const workbook = batches.find((row) => row.status === 'awaiting_selection')
  const published = batches.find((row) => row.status === 'published')
  if (published && workbook) {
    for (const batch of [published, workbook]) {
      await history(batch.batchId)
      const title = await poll(() => evaluate('document.querySelector("[data-import-batch-name]")?.textContent === ' +
        JSON.stringify(batch.name)), 7000, 100)
      assert(title && await wait('历史批次') && await pending(1) && await getInput() === unadded,
        label + '：历史批次独立查看并保留来源与输入')
    }
    assert(await clickButton('工作表「候选」') === 'clicked' && await wait('代码列「股票代码」'),
      label + '：在原历史批次选择工作表')
    assert(await clickButton('代码列「股票代码」') === 'clicked' && await wait('已导入'),
      label + '：继续确认代码列并发布')
    const batchRead = await requestJson(origin, '/dailyscreen/api/import/batch?batchId=' + encodeURIComponent(workbook.batchId), undefined, cookie)
    assert(batchRead.body?.batchId === workbook.batchId && batchRead.body?.importDate === workbook.importDate && batchRead.body?.status === 'published',
      label + '：历史确认维持原批次和导入日')
    assert(await clickButton('返回本次结果') === 'clicked' && await pending(1) && await getInput() === unadded &&
      await poll(() => evaluate('document.querySelector("[data-import-batch-name]")?.textContent === ' + JSON.stringify(priorResult)), 7000, 100),
    label + '：返回本次结果保持原选中批次和待提交内容')
  }
  await evaluate(`(() => {
    const original = window.fetch;
    window.__importRecovery = [];
    window.fetch = async (...args) => {
      const url = String(args[0]);
      if (url.includes('/api/receipt?requestId=')) {
        const response = await original(...args);
        window.__importRecovery.push(['receipt', response.status]);
        return response;
      }
      if (url === '/dailyscreen/api/execute' && JSON.parse(args[1].body).command.name === 'import.submit') {
        const id = JSON.parse(args[1].body).requestId;
        window.__importRecovery.push(['submit', id]);
        if (window.__importRecovery.length === 1) throw new TypeError('验收夹具丢弃首次请求');
        window.fetch = original;
      }
      return original(...args);
    };
  })()`)
  assert(await clickButton('提交导入（1 个来源）') === 'clicked' && await wait('核对本次提交'),
    label + '：首次请求未送达同样保留原身份')
  assert(await clickButton('核对本次提交') === 'clicked' && await wait('先选择来源'),
    label + '：查不到回执后续跑成功')
  const recovery = await evaluate('window.__importRecovery')
  assert(recovery?.length === 3 && recovery[1][0] === 'receipt' && recovery[1][1] === 404 &&
    recovery[0][1] === recovery[2][1], label + '：先查回执再用同一请求身份续跑')
}

async function verifyPendingHandoffs({ origin, cookie, label, assert, evaluate, clickButton }) {
  const api = (route, init) => requestJson(origin, '/dailyscreen/api/' + route, init, cookie)
  const candidates = async () => (await api('candidates?limit=1')).body?.total
  const batchTotal = async () => (await api('import/batches?limit=1')).body?.total
  const pending = (count) => poll(() => evaluate(
    `document.querySelectorAll('.ds-import-pending li').length === ${count}`,
  ), 10_000, 100)
  const stamp = Date.now()
  const receive = async (suffix, code) => {
    const response = await api('execute', { method: 'POST', body: JSON.stringify({
      requestId: `browser-handoff-${stamp}-${suffix}`,
      command: { name: 'import.handoff.receive', input: { codes: [code], source: `问财结果 ${suffix}` } },
    }) })
    assert(response.body?.status === 'committed', `${label}：问财结果 ${suffix} 已登记`)
  }
  const setInput = (value) => evaluate(`(() => {
    const input = document.querySelector('.ds-import-source-box textarea')
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, ${JSON.stringify(value)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  const before = await candidates()
  const beforeBatches = await batchTotal()
  await setInput('600000\n' + SAMPLE_LINK)
  assert(await clickButton('加入待提交') === 'clicked' && await pending(2), `${label}：先留下链接和文本来源`)
  await evaluate(`(() => {
    const transfer = new DataTransfer()
    transfer.items.add(new File(['600000'], 'handoff-sample.txt'))
    document.querySelector('.ds-import-source-box textarea').dispatchEvent(
      new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }),
    )
  })()`)
  assert(await pending(3), `${label}：文件也加入待提交`)
  await setInput('000001')
  await clickButton('问财选股')
  await receive('A', '000001')
  await receive('B', '600519')
  assert(await clickButton('导入股票') === 'clicked' && await pending(5), `${label}：两份问财结果与文件、链接、文本并列`)
  assert(await evaluate(`document.querySelector('.ds-import-source-box textarea').value === '000001' &&
    !document.querySelector('[aria-label="代码草稿正文"]')`), `${label}：保留未加入的输入，页面已移除草稿编辑`)
  assert(await candidates() === before && await batchTotal() === beforeBatches, `${label}：登记期间候选与导入批次不变`)
  await clickButton('刷新')
  assert(await pending(5), `${label}：刷新保留两份问财结果和本地来源`)
  await evaluate(`[...document.querySelectorAll('.ds-import-pending li')].find((row) =>
    row.textContent.includes('问财结果 B'))?.querySelector('button').click()`)
  assert(await pending(4), `${label}：可以单独移除一份问财结果`)
  assert(await clickButton('提交导入（4 个来源）') === 'clicked' && await pending(0) &&
    await poll(async () => await batchTotal() === beforeBatches + 4, 10_000, 150),
    `${label}：统一提交问财、文件、链接和文本，各生成一个正式批次`)
  await receive('C', '000001')
  await receive('D', '600519')
  await clickButton('刷新')
  assert(await pending(2) && await clickButton('清空') === 'clicked' && await pending(0),
    `${label}：可以一次清空已登记的问财结果`)
  await clickButton('刷新')
  const remaining = await api('import/handoffs')
  assert(remaining.status === 200 && remaining.body?.sources?.length === 0 && await pending(0),
    `${label}：移除、清空和已提交条目都不会重新排队`)
}

async function verifyImportAndDataLayout({ origin, cookie, label, assert, evaluate, clickButton, setViewport, session, sessionId }) {
  const output = process.env.DAILYSCREEN_VERIFY_IMPORT_DATA_EVIDENCE
  const facts = []
  const sampleName = '异常分页样本.txt'
  const staged = await requestBytes(origin,
    `/dailyscreen/api/staging?kind=text&name=${encodeURIComponent(sampleName)}`,
    Buffer.from('000063\n000858\n000333\n002415\n002594\n601318\n600036\n600030'), cookie)
  const imported = await requestJson(origin, '/dailyscreen/api/execute', {
    method: 'POST',
    body: JSON.stringify({ requestId: `data-exceptions-${Date.now()}`, command: {
      name: 'import.submit',
      input: { sources: [{ kind: 'text', name: sampleName, stagingId: staged.body?.stagingId }] },
    } }),
  }, cookie)
  assert(imported.body?.status === 'committed', `${label}：用独立样本准备超过一页的异常`)
  const market = await requestJson(origin, '/dailyscreen/api/market/status', undefined, cookie)
  assert(market.status === 200 && market.body?.coverageCounts !== undefined, `${label}：真实市场接口提供全范围覆盖计数`)
  for (const width of [1440, 380]) {
    await setViewport(width, 900)
    for (const [tab, page, main] of [
      ['导入股票', 'import', '.ds-submit-row'],
      ['数据后台', 'data', '.ds-market-actions'],
    ]) {
      await evaluate(`(() => {
        const buttons = [...document.querySelectorAll('.ds-nav button')]
        buttons.find((button) => (button.getAttribute('aria-label') ?? button.textContent.trim()) === ${JSON.stringify(tab)})?.click()
      })()`)
      await dismissHostPrompt(evaluate)
      const key = `[data-ds-page="${page}"]:not([hidden])`
      const ready = await poll(() => evaluate(`(() => {
        const page = document.querySelector(${JSON.stringify(key)})
        return page?.querySelector(${JSON.stringify(main + ' button')})?.offsetParent ? true : null
      })()`), 15_000)
      assert(ready === true, `${label}：${page} 的主操作出现在 ${width} 像素工作台`)
      const measured = await evaluate(`(() => {
        const page = document.querySelector(${JSON.stringify(key)})
        if (page === null) return null
        const visibleButtons = [...page.querySelectorAll(${JSON.stringify(main + ' button')})].filter((button) => button.offsetParent)
        return { width: page.clientWidth, overflow: page.scrollWidth - page.clientWidth,
          actionRows: new Set(visibleButtons.map((button) => Math.round(button.getBoundingClientRect().y))).size }
      })()`)
      assert(measured !== null && measured.overflow === 0 && measured.actionRows <= 2,
        `${label}：${page} 在 ${width} 像素无横向溢出，主操作最多两行（${JSON.stringify(measured)}）`)
      facts.push({ width, page, ...measured })
      if (page === 'data') {
        const overview = await evaluate(`(() => {
          const market = document.querySelector('.ds-market-workspace')
          const text = market.innerText
          const header = market.querySelector('header')
          const footer = market.querySelector('footer')
          return market.querySelector('[aria-label="分项覆盖与时效"]') !== null &&
            market.querySelector('.ds-market-exception-stock') !== null &&
            !header.innerText.split('\\n').some((line) => line.trim() === '数据中心') &&
            !header.querySelector('[aria-label="自动补取"], .ds-market-run-summary') &&
            footer.innerText.includes('自动补取已关闭') && footer.innerText.includes('北京时间') && text.includes('暂无行情') &&
            !/逐股结果|更新记录|tdx\\.raw|sina\\.qfq-factor|tencent\\.turnover|szse\\.monthList|eastmoney\\.stock_tfp|项来源/.test(text)
        })()`)
        assert(overview === true, `${label}：保留异常与分项覆盖，移除页首小标题，自动补取安排放在页脚`)
      } else {
        const single = await evaluate(`(() => {
          const app = document.querySelector('.dailyscreen-workbench')
          return [...app.querySelectorAll('button')].filter((button) => button.offsetParent &&
            button.getAttribute('aria-label') === '刷新').length === 1 &&
            app.querySelectorAll('.ds-import-source-box textarea').length === 1
        })()`)
        assert(single === true, `${label}：导入使用一个共用输入框和一个刷新按钮`)
      }
      if (output) {
        mkdirSync(output, { recursive: true })
        const screenshot = await session.send('Page.captureScreenshot', { format: 'png' }, sessionId)
        if (screenshot.result?.data) writeFileSync(path.join(output, `${page}-${width}.png`), Buffer.from(screenshot.result.data, 'base64'))
      }
      if (page === 'data' && width === 1440) {
        const group = await evaluate(`(() => {
          const button = document.querySelector('.ds-market-exception button[aria-label^="下一页"]')
          const group = button?.closest('[data-coverage]')?.dataset.coverage
          button?.click()
          return group ?? null
        })()`)
        const activePage = group === null ? null : `.ds-market-exception[data-coverage="${group}"] [aria-label^="上一页"]`
        assert(activePage !== null && await poll(() => evaluate(`!!document.querySelector(${JSON.stringify(activePage)})`), 8000),
          label + '：在当前异常组翻到下一页')
        assert(await clickButton('刷新') === 'clicked' && await evaluate(`!!document.querySelector(${JSON.stringify(activePage)})`),
          label + '：顶栏刷新保留异常组和页码')
        await evaluate(`document.querySelector(${JSON.stringify(activePage)})?.click()`)
        assert(await clickButton('更新数据') === 'clicked', label + '：可发起更新')
        const finished = await poll(() => evaluate(`/本轮(更新完成|更新失败|更新结束|已处理)/.test(
          document.querySelector('footer .ds-market-run-summary')?.textContent ?? '')`), 35_000)
        assert(finished === true, label + '：结算后页脚显示本轮实际结果')
      }
    }
  }
  if (output) writeFileSync(path.join(output, 'layout.json'), JSON.stringify(facts, null, 2) + '\n')
  await setViewport(1440, 900)
  await clickButton('导入股票')
}

/** 独立浏览器初次进入宿主时，关闭可能挡住真实点击的引导弹窗。 */
const dismissHostPrompt = (evaluate) => poll(() => evaluate(`(() => {
  const heading = [...document.querySelectorAll('h1, h2, [role="heading"]')]
    .find((element) => ['预览版说明', '开始使用'].includes(element.textContent.trim()))
  if (!heading) return true
  const container = heading.closest('[role="dialog"]') ?? heading.parentElement
  const buttons = [...container.querySelectorAll('button')]
  const close = buttons.find((button) => {
    const label = button.getAttribute('aria-label') ?? button.textContent.trim()
    return /关闭|知道|了解|明白|继续|确定|好的|同意|使用/.test(label)
  }) ?? (heading.textContent.trim() === '预览版说明' && buttons.length === 1 ? buttons[0] : undefined)
  if (close && !close.disabled) close.click()
  return false
})()`), 5_000)

async function verifyMonitoringAndStats({ origin, cookie, label, assert, evaluate, clickButton, session, sessionId }) {
  // 先用固定行情样本提交一轮行情；监控评估只读已提交行情，不能靠导入或页面状态代替。
  const refreshId = `verify-market-${Date.now()}`
  await requestJson(origin, '/dailyscreen/api/execute', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: refreshId, command: { name: 'market.refresh', input: { mode: 'manual' } } }),
  }, cookie)
  const marketReady = await poll(async () => {
    const probe = await requestJson(origin, '/dailyscreen/api/market/status?stockLimit=1000', undefined, cookie).catch(() => null)
    const stocks = probe?.body?.stocks ?? []
    return stocks.some((stock) => typeof stock.latestDate === 'string' && stock.latestDate >= '2026-09-24')
      ? probe.body
      : null
  }, 120_000)
  assert(marketReady !== null, `${label}：固定行情已提交到监控评估所需日期`)

  const before = await requestJson(origin, '/dailyscreen/api/monitoring/status', undefined, cookie)
  const known = new Set((before.body?.recentRuns ?? []).map((run) => run.runId))
  const opened = await evaluate(`(() => {
    const tab = [...document.querySelectorAll('.ds-nav button')].find((button) =>
      /统计监控|监控统计|^监控$|Stats & Monitoring/.test(button.getAttribute('aria-label') ?? button.innerText.trim()))
    if (!tab) return false
    tab.click()
    return true
  })()`)
  assert(opened === true, `${label}：监控页签可点击`)
  const started = await poll(() => evaluate(`(() => {
    const panel = document.querySelector('[aria-label="监控工作区"]')
    const buttons = [...(panel?.querySelectorAll('button') ?? [])]
    const redo = buttons.find((item) => item.textContent.trim() === '重评所选日期')
    const immediate = buttons.find((item) => item.textContent.trim() === '立即评估')
    const button = redo !== undefined && !redo.disabled ? redo : immediate
    if (button === undefined || button.disabled) return false
    if (button === redo) redo.closest('details').open = true
    button.click()
    return true
  })()`), 30_000)
  assert(started === true, `${label}：从监控页提交所选日期的评估`)
  if (started === true) {
    const settled = await poll(() => evaluate(`(() => {
      const receipt = document.querySelector('[aria-label="本次评估回执"]')
      return receipt !== null && ['已评估项', '新发布', '读回已有', '规则命中']
        .every((label) => receipt.textContent.includes(label))
    })()`), 65_000)
    assert(settled === true, `${label}：监控页轮询后显示评估完成和结果`)
    const after = await requestJson(origin, '/dailyscreen/api/monitoring/status', undefined, cookie)
    const run = (after.body?.recentRuns ?? []).find((row) => row.trigger === 'manual' && !known.has(row.runId))
    assert(run?.finishedAt != null && ['success', 'up-to-date'].includes(run.status),
      `${label}：监控状态读回新结算的手工轮次（${run?.runId ?? '未找到'} / ${run?.status ?? '—'}）`)
  }

  // 工单 09：监控提示的星标区只读当前观察关系（observation.memberships），不组装候选详情。
  await evaluate(`(() => {
    performance.setResourceTimingBufferSize(10000)
    performance.clearResourceTimings()
    return true
  })()`)
  const hitDate = await requestJson(origin, '/dailyscreen/api/monitoring/hits?date=2026-09-24&limit=100', undefined, cookie)
  if (hitDate.body?.hits?.some((hit) => hit.securityId)) {
    await pickMonitoringDates(evaluate, '2026-09-24')
  }
  const securityHit = await poll(() => evaluate(`(() => {
    const row = [...document.querySelectorAll('[aria-label="当日榜单"] .ds-monitor-subject')]
      .find((item) => /^\\d{6}$/.test(item.querySelector('small')?.textContent.trim() ?? ''))
    if (row === undefined) return null
    row.click()
    return 'clicked'
  })()`), 30_000)
  assert(securityHit === 'clicked', `${label}：提示列表有可打开的证券命中`)
  const starRead = await poll(() => evaluate(`(() => {
    const detail = document.querySelector('.ds-monitor-detail[aria-label$="的评估依据"]')
    if (detail === null) return null
    const paths = performance.getEntriesByType('resource').map((entry) => new URL(entry.name).pathname)
    if (!paths.some((path) => path.endsWith('/observation/memberships'))) return null
    return {
      memberships: paths.some((path) => path.endsWith('/observation/memberships')),
      candidate: paths.some((path) => path.endsWith('/candidate')),
    }
  })()`), 30_000)
  assert(starRead?.memberships === true && starRead?.candidate === false,
    `${label}：监控星标只读观察关系，不组装候选详情（${JSON.stringify(starRead)}）`)

  // 工单 04：业务统计在真实页面读取、切换日周月、点数字打开明细，并确认三类图表真的画出来。
  const statsOpened = await evaluate(`(() => {
    const tab = [...document.querySelectorAll('[aria-label="监控工作区"] nav button')]
      .find((button) => button.innerText.trim() === '业务统计')
    if (!tab) return 'missing'
    tab.click()
    return 'clicked'
  })()`)
  assert(statsOpened === 'clicked', `${label}：监控页「业务统计」页签可点击`)
  // 监控样本是历史行情，导入与观察动作则在本轮发生；明确选中本轮的业务日期。
  const reviewAnchor = await evaluate(`document.querySelector('.ds-monitor-date').dataset.end`)
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())
  const startDay = new Date(Date.parse(today) - 29 * 86400000).toISOString().slice(0, 10)
  const applied = await pickMonitoringDates(evaluate, startDay, today)
  assert(applied?.[0] === startDay && applied[1] === today, `${label}：业务统计通过共享日历选择最近 30 天`)
  const statsReady = await poll(() => evaluate(`(() => {
    const panel = document.querySelector('[aria-label="业务统计"]')
    if (panel === null) return false
    const text = panel.innerText
    return text.includes('发布批次') && text.includes('统计口径与覆盖') && !text.includes('正在读取业务统计')
  })()`), 30_000)
  assert(statsReady === true, `${label}：业务统计读取汇总、覆盖与导入数字`)
  const charts = await poll(() => evaluate(`(() => {
    const panel = document.querySelector('[aria-label="业务统计"]')
    const section = [...panel.querySelectorAll('summary')].find((item) => item.innerText.trim() === '各期活动量')
    if (!section?.offsetParent) return null
    section.parentElement.open = true
    return [...panel.querySelectorAll('.ds-stats-charts canvas')].filter((canvas) => canvas.offsetWidth > 0).length >= 2
  })()`), 15_000)
  assert(charts === true, `${label}：主折线与展开后的柱状图均完成可见渲染`)
  const weekly = await evaluate(`(() => {
    const panel = document.querySelector('[aria-label="业务统计"]')
    const button = [...(panel?.querySelectorAll('button') ?? [])].find((el) => el.innerText.trim() === '周')
    if (button === undefined) return 'missing'
    button.click()
    return 'clicked'
  })()`)
  assert(weekly === 'clicked', `${label}：业务统计可切换到周`)
  const weekShown = await poll(() => evaluate(`(() => {
    const panel = document.querySelector('[aria-label="业务统计"]')
    const coverage = panel?.querySelector('[aria-label="统计范围"] details')
    if (!coverage) return false
    coverage.open = true
    return /分桶：\\d+ 个/.test(coverage.innerText) && /当前范围包含 \\d+ 个部分周期/.test(coverage.innerText)
  })()`), 30_000)
  assert(weekShown === true, `${label}：按周统计并注明范围只覆盖部分周`)
  const metric = await evaluate(`(() => {
    const panel = document.querySelector('[aria-label="业务统计"]')
    const button = [...(panel?.querySelectorAll('button') ?? [])]
      .find((el) => (el.innerText ?? '').includes('发布批次'))
    if (button === undefined) return 'missing'
    button.click()
    return 'clicked'
  })()`)
  assert(metric === 'clicked', `${label}：导入汇总数字可点开构成`)
  const detailShown = await poll(() => evaluate(`(() => {
    const panel = document.querySelector('[aria-label="统计明细"]')
    return panel !== null && panel.innerText.includes('导入日') && panel.innerText.includes('批次')
  })()`), 30_000)
  assert(detailShown === true, `${label}：点数字按同一范围打开批次明细`)
  const observationDomain = await evaluate(`(() => {
    const panel = document.querySelector('[aria-label="业务统计"]')
    const button = [...(panel?.querySelectorAll('button') ?? [])].find((el) => el.innerText.trim() === '观察组')
    if (button === undefined) return 'missing'
    button.click()
    return 'clicked'
  })()`)
  assert(observationDomain === 'clicked', `${label}：业务统计可切换到观察组`)
  const pieShown = await poll(() => evaluate(`(() => {
    const panel = document.querySelector('[aria-label="业务统计"]')
    const pie = [...(panel?.querySelectorAll('summary') ?? [])].find((item) => item.innerText.trim() === '各组期末占比')
    if (!pie?.offsetParent) return false
    pie.parentElement.open = true
    return panel !== null && panel.innerText.includes('各组期末与动作')
      && panel.innerText.includes('期末观察证券（去重）')
      && panel.querySelector('[data-ds-stats-chart="pie"] canvas') !== null
  })()`), 30_000)
  assert(pieShown === true, `${label}：观察组期末占比饼图与期末数量在真实页面渲染`)
  const memberMetric = await evaluate(`(() => {
    const panel = document.querySelector('[aria-label="业务统计"]')
    const button = [...(panel?.querySelectorAll('button') ?? [])]
      .find((el) => (el.innerText ?? '').includes('期末观察证券（去重）'))
    if (button === undefined) return 'missing'
    button.click()
    return 'clicked'
  })()`)
  assert(memberMetric === 'clicked', `${label}：观察组期末人数可点开证券清单`)
  const memberDetail = await poll(() => evaluate(`(() => {
    const panel = document.querySelector('[aria-label="统计明细"]')
    return panel !== null && panel.innerText.includes('所在观察组')
      && panel.innerText.includes('加入时间')
  })()`), 30_000)
  assert(memberDetail === true, `${label}：期末人数按同一范围打开实际证券明细`)
  await clickButton('关闭明细')
  await dismissHostPrompt(evaluate)
  const slicePoint = await evaluate(`(async () => {
    const chart = document.querySelector('[aria-label="业务统计"] [data-ds-stats-chart="pie"]')
    if (chart === null) return null
    chart.scrollIntoView({ block: 'center', behavior: 'instant' })
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const rect = chart.getBoundingClientRect()
    const radius = Math.min(rect.width, rect.height) * 0.29
    // 图例在右侧，从左侧扇区取点击位置。
    const x = rect.left + rect.width * 0.36 - radius * 0.8
    const y = rect.top + rect.height * 0.5 + radius * 0.6
    const hit = document.elementFromPoint(x, y)
    return {
      x, y, onChart: chart.contains(hit),
      interceptedBy: hit?.getAttribute('aria-label') ?? hit?.className ?? null,
    }
  })()`)
  assert(slicePoint?.onChart === true, `${label}：定位真实饼图扇区（${JSON.stringify(slicePoint)}）`)
  if (slicePoint?.onChart === true) {
    for (const event of [
      { type: 'mouseMoved' },
      { type: 'mousePressed', button: 'left', clickCount: 1 },
      { type: 'mouseReleased', button: 'left', clickCount: 1 },
    ]) {
      const reply = await session.send('Input.dispatchMouseEvent', { ...event, x: slicePoint.x, y: slicePoint.y }, sessionId)
      if (reply.error !== undefined) throw new Error(reply.error.message)
    }
  }
  const sliceDetail = await poll(() => evaluate(`(() => {
    const panel = document.querySelector('[aria-label="统计明细"]')
    return panel !== null && panel.innerText.includes('所在观察组')
      && [...panel.querySelectorAll('tbody tr')].length > 0
  })()`), 30_000)
  assert(sliceDetail === true, `${label}：真实浏览器点观察饼图扇区可读回该组期末证券`)
  await clickButton('关闭明细')
  if (await clickButton('行情概览') === 'clicked') {
    const market = await poll(() => evaluate(`(() => {
      const panel = document.querySelector('[aria-label="组内行情概览"]')
      if (!panel?.offsetParent) return null
      const detail = panel.querySelector('details')
      detail.open = true
      return /可比较 [0-9]+ \\/ [0-9]+ 只/.test(panel.innerText) && panel.innerText.includes('成员时点')
        && panel.innerText.includes('组内最近行情') && detail.querySelectorAll('li').length > 0
    })()`), 15_000)
    assert(market === true, `${label}：组内行情覆盖可下钻到实际成员与所存行情`)
  } else {
    assert(false, `${label}：可打开观察组行情概览`)
  }

  // 切回历史评估样本，再从复盘打开同期业务。
  await pickMonitoringDates(evaluate, reviewAnchor)
  const reviewOpened = await evaluate(`(() => {
    const panel = document.querySelector('[aria-label="监控工作区"]')
    const board = [...(panel?.querySelectorAll('nav button') ?? [])]
      .find((el) => el.innerText.trim() === '规则榜单')
    board?.click()
    return board !== undefined
  })()`) && await evaluate(`(() => {
    const panel = document.querySelector('[aria-label="监控工作区"]')
    const button = [...(panel?.querySelectorAll('[aria-label="汇总周期"] button') ?? [])]
      .find((el) => el.textContent.trim() === '自定义')
    if (button === undefined) return 'missing'
    button.click()
    return 'clicked'
  })()`)
  assert(reviewOpened === 'clicked', `${label}：可以切到自定义区间榜单`)
  const originalReviewRange = await poll(() => evaluate(`(() => {
    const button = document.querySelector('.ds-monitor-date')
    return button?.dataset.start ? { start: button.dataset.start, end: button.dataset.end } : null
  })()`), 30_000)
  assert(originalReviewRange !== null, `${label}：周期复盘有可带入的日期范围`)
  if (process.env.DAILYSCREEN_VERIFY_STATS_ONLY === '1' && originalReviewRange !== null) {
    const saveReady = await poll(() => evaluate(`Boolean(document.querySelector('[aria-label="区间榜单"] .ds-monitor-subject'))`), 15_000)
    assert(saveReady === true, `${label}：区间榜实际命中可留存`)
    if (saveReady) {
      await clickButton('留存区间复盘')
      await evaluate(`(() => {
        const original = window.fetch
        window.__reviewRequests = []
        window.fetch = async (...args) => {
          const response = await original.apply(window, args)
          if (String(args[0]).endsWith('/monitoring/review/save') && response.ok) {
            window.__reviewRequests.push(args[1].body)
            if (window.__reviewRequests.length === 1) throw new Error('复盘已留存，响应丢失')
            window.fetch = original
          }
          return response
        }
      })()`)
      await clickButton('留存本次复盘')
      const retry = await poll(() => evaluate(`(() => {
        const buttons = [...document.querySelectorAll('.ds-monitor-savebar button')]
          .filter((button) => button.innerText.includes('原请求'))
        if (buttons.length !== 1 || buttons[0].disabled) return false
        buttons[0].click()
        return true
      })()`), 10_000)
      assert(retry && await poll(() => evaluate(`window.__reviewRequests.length === 2 &&
        window.__reviewRequests[0] === window.__reviewRequests[1]`), 10_000),
      `${label}：复盘响应丢失只有一个核对入口，沿用原请求与留存范围`)
      const openedSaved = await poll(() => evaluate(`(() => {
        const button = document.querySelector('[aria-label="已留存复盘"] .ds-monitor-saved-open')
        button?.click()
        return Boolean(button)
      })()`), 10_000)
      const saved = openedSaved && await poll(() => evaluate(`(() => {
        const section = document.querySelector('[aria-label="已留存复盘读回"]')
        const hit = section?.querySelector('.ds-monitor-readback-list details')
        if (!hit) return false
        hit.open = true
        return hit.textContent.includes('实测') && hit.textContent.includes('条件')
      })()`), 10_000)
      assert(saved === true, `${label}：重新打开已留存复盘可读回当时的测量值和阈值`)
      if (saved) await clickButton('关闭读回')
    }
  }
  const reviewRange = originalReviewRange && {
    start: new Date(Date.parse(originalReviewRange.end) - 9 * 86400000).toISOString().slice(0, 10),
    end: originalReviewRange.end,
  }
  if (reviewRange) await pickMonitoringDates(evaluate, reviewRange.start, reviewRange.end)
  const prefilled = await evaluate(`(() => {
    const panel = document.querySelector('[aria-label="监控工作区"]')
    const button = [...(panel?.querySelectorAll('button') ?? [])]
      .find((el) => (el.innerText ?? '').trim() === '查看业务统计')
    if (button === undefined) return 'missing'
    button.click()
    return 'clicked'
  })()`)
  assert(prefilled === 'clicked', `${label}：复盘页可查看同期业务统计`)
  const statsRange = reviewRange === null ? null : await poll(() => evaluate(`(() => {
    const panel = document.querySelector('[aria-label="业务统计"]')
    const { start, end } = document.querySelector('.ds-monitor-date').dataset
    if (start !== ${JSON.stringify(reviewRange.start)} || end !== ${JSON.stringify(reviewRange.end)}) return null
    const loaded = performance.getEntriesByType('resource').some(({ name }) => {
      const url = new URL(name)
      return url.pathname.endsWith('/stats/business')
        && url.searchParams.get('start') === start
        && url.searchParams.get('end') === end
    })
    if (!loaded || !panel.innerText.includes('统计口径与覆盖')) return null
    return { start: start, end: end }
  })()`), 30_000)
  assert(
    statsRange !== null && reviewRange !== null
      && statsRange.start === reviewRange.start && statsRange.end === reviewRange.end,
    `${label}：业务统计带入复盘同一日期范围（${JSON.stringify(reviewRange)} → ${JSON.stringify(statsRange)}）`,
  )
}

async function verifyMonitoringSurfaces({ origin, cookie, label, assert, evaluate, setViewport, session, sessionId }) {
  const endpoint = '/dailyscreen/api/monitoring/hits'
  const latest = (await requestJson(origin, `${endpoint}?limit=1`, undefined, cookie)).body
  const nearby = await Promise.all((latest.dates ?? []).slice(0, 8).map(async (date) => (
    (await requestJson(origin, `${endpoint}?date=${encodeURIComponent(date)}&limit=1`, undefined, cookie)).body
  )))
  const sample = [latest, ...nearby].reduce((best, day) => day.total > best.total ? day : best)
  const openBoard = async (surface) => {
    await evaluate(`(() => {
    const workbench = document.querySelector('.dailyscreen-workbench[data-dailyscreen-surface="${surface}"]')
    const tab = [...(workbench?.querySelectorAll('.ds-nav button') ?? [])]
      .find((button) => /统计监控|Stats & Monitoring/.test(button.getAttribute('aria-label') ?? button.innerText))
    tab?.click()
    return Boolean(tab)
    })()`)
    const root = `[data-dailyscreen-surface="${surface}"]`
    await poll(() => evaluate(`(() => {
      const tab = document.querySelector('${root} [aria-label="监控统计页面"] button')
      if (!tab?.offsetParent) return false
      if (tab.getAttribute('aria-current') !== 'page') tab.click()
      return true
    })()`), 8_000)
    await poll(() => evaluate(`(() => {
      const page = document.querySelector('${root} [aria-label="监控工作区"]')
      const targets = ['展示方式', '规则范围', '汇总周期'].map((name) => page?.querySelector('[aria-label="' + name + '"] button'))
      if (targets.some((target) => !target?.offsetParent)) return false
      for (const target of targets) if (target.getAttribute('aria-pressed') !== 'true') target.click()
      return true
    })()`), 8_000)
  }
  const checkTabPositions = async (surface) => {
    const positions = await evaluate(`(async () => {
      const root = document.querySelector('[data-dailyscreen-surface="${surface}"] .ds-monitor-topbar')
      const tabs = [...root.querySelectorAll('.ds-monitor-primary button')]
      const results = []
      for (const tab of [...tabs, tabs[0]]) {
        tab.click()
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        results.push([...tabs, root.querySelector('.ds-monitor-date')].flatMap(el => {
          const { x, y } = el.getBoundingClientRect()
          return [x, y]
        }))
      }
      return results
    })()`)
    assert(positions.length === 5 && positions.every(row => row.every((v, i) => Math.abs(v - positions[0][i]) < 0.5)),
      `${label}：${surface} 切换四个页签时页签与日期位置固定（${JSON.stringify(positions)}）`)
  }
  const capture = async (surface) => {
    const directory = process.env.DAILYSCREEN_MONITORING_EVIDENCE_DIR
    if (!directory) return
    const screenshot = await session.send('Page.captureScreenshot', { format: 'png' }, sessionId)
    writeFileSync(path.join(directory, `${label}-监控-${surface}.png`), Buffer.from(screenshot.result.data, 'base64'))
    const colorScheme = await evaluate(`(() => {
      const root = document.documentElement
      const previous = root.style.colorScheme
      root.style.colorScheme = 'dark'
      return previous
    })()`)
    try {
      const dark = await session.send('Page.captureScreenshot', { format: 'png' }, sessionId)
      writeFileSync(path.join(directory, `${label}-监控-${surface}-暗色.png`), Buffer.from(dark.result.data, 'base64'))
    } finally {
      await evaluate(`document.documentElement.style.colorScheme = ${JSON.stringify(colorScheme)}`)
    }
  }
  const openSample = (surface, date = sample.date) => poll(async () =>
    (await pickMonitoringDates(evaluate, date, date, surface))?.[0] === date, 8_000)
  const measure = (surface) => evaluate(`(() => {
    const workspace = document.querySelector('.dailyscreen-workbench[data-dailyscreen-surface="${surface}"]')
    const board = workspace?.querySelector('[aria-label="当日榜单"]')
    const page = board?.closest('.ds-page')
    if (!page?.offsetParent || !board.offsetParent) return null
    const topbar = workspace.querySelector('.ds-topbar').getBoundingClientRect()
    const hits = [...board.querySelectorAll('.ds-monitor-ranked tbody tr:not(.ds-monitor-inline)')]
    const date = workspace.querySelector('.ds-monitor-date')?.dataset.start
    if (date !== ${JSON.stringify(sample.date)} || hits.length === 0) return null
    const boardTabs = workspace.querySelector('[aria-label="规则范围"]')
    const pageRect = page.getBoundingClientRect()
    const primary = [...workspace.querySelectorAll('.ds-monitor-primary-action:enabled')].filter((button) => button.offsetParent).length
    const table = board.querySelector('.ds-monitor-table-wrap')
    return { width: Math.round(workspace.getBoundingClientRect().width), overflow: page.scrollWidth - page.clientWidth,
      topbar: Math.round(topbar.height), firstHit: Math.round(hits[0].getBoundingClientRect().top - pageRect.top),
      visibleHits: hits.filter((hit) => hit.getBoundingClientRect().bottom <= pageRect.bottom).length,
      ruleTabsOverflow: boardTabs.scrollWidth - boardTabs.clientWidth, tableOverflow: table.scrollWidth - table.clientWidth, primary }
  })()`)
  await setViewport(1440, 900)
  await openBoard('main')
  await openSample('main')
  const main = await poll(() => measure('main'), 8_000)
  assert(main !== null && main.overflow <= 1 && main.ruleTabsOverflow <= 1 && main.primary === 1
    && main.firstHit < 300 && main.visibleHits >= 2, `${label}：主区监控首屏密度（${JSON.stringify(main)}）`)
  if (main) {
    await checkTabPositions('main')
    await setViewport(1000, 900)
    await checkTabPositions('main')
    await setViewport(1440, 900)
    await capture('主区')
    await evaluate(`document.querySelector('[data-dailyscreen-surface="main"] .ds-monitor-subject')?.click()`)
    if (await poll(() => evaluate(`Boolean(document.querySelector('[data-dailyscreen-surface="main"] [aria-label="前次同规则"]')?.offsetParent)`), 8_000)) {
      await capture('命中详情')
    }
    const current = [latest, ...nearby].filter((day) => day.total > 0)
      .sort((left, right) => right.date.localeCompare(left.date))[0] ?? sample
    await openSample('main', current.date)
    await evaluate(`document.querySelector('[data-dailyscreen-surface="main"] [aria-label="展示方式"] button:last-child')?.click()`)
    const counts = await poll(() => evaluate(`(() => {
      const panel = document.querySelector('[data-dailyscreen-surface="main"] .ds-monitor-stats')
      const actors = panel?.querySelector('.ds-monitor-kpi strong')?.textContent
      if (!actors || actors === '—') return null
      return { actors: Number(actors), dates: panel.querySelectorAll('.ds-monitor-bars button').length }
    })()`), 15_000)
    assert(counts?.actors === current.total && counts.dates > 1,
      `${label}：单日汇总与所选日命中主体数一致，近期走势独立（${JSON.stringify(counts)}）`)
    if (counts) await capture('单日统计')
    await evaluate(`document.querySelector('[data-dailyscreen-surface="main"] [aria-label="展示方式"] button:nth-child(2)')?.click()`)
    const grid = '[data-dailyscreen-surface="main"] [aria-label="评估矩阵"]'
    const anyCell = await poll(() => evaluate(`Boolean(document.querySelector('${grid} .ds-monitor-cell:is(.is-hit,.is-insufficient,.is-miss)'))`), 10_000)
    assert(anyCell === true, `${label}：矩阵读取逐主体逐规则的评估事实`)
    if (anyCell) await capture('单日矩阵')
    await evaluate(`(() => {
      const workspace = document.querySelector('[data-dailyscreen-surface="main"] [aria-label="监控工作区"]')
      const week = workspace?.querySelector('[aria-label="汇总周期"] button:nth-child(2)')
      week?.click()
    })()`)
    const foundRepeat = await poll(() => evaluate(`(() => {
      const repeat = [...document.querySelectorAll('${grid} .ds-monitor-cell.is-hit')].find((button) => /^[2-9] 日命中/.test(button.textContent))
      if (!repeat) return false
      repeat.click()
      return true
    })()`), 10_000)
    const changed = foundRepeat && await poll(() => evaluate(`(() => {
      const picker = document.querySelector('[data-dailyscreen-surface="main"] .ds-monitor-detail-date select')
      if (!picker || picker.options.length < 2) return null
      const target = picker.options[picker.options.length - 1].value
      if (picker.value === target) return document.querySelector('[data-dailyscreen-surface="main"] .ds-monitor-detail-meta')?.textContent.includes(target)
      picker.value = target
      picker.dispatchEvent(new Event('change', { bubbles: true }))
      return null
    })()`), 10_000)
    assert(changed === true, `${label}：区间矩阵可从同一主体规则的格子切换回查多个命中日`)
    if (changed) await capture('区间矩阵依据')
    const clickPage = (pageLabel) => evaluate(`(() => {
      const button = [...document.querySelectorAll('[data-dailyscreen-surface="main"] [aria-label="监控统计页面"] button')]
        .find((el) => el.textContent.trim() === ${JSON.stringify(pageLabel)})
      button?.click()
      return Boolean(button)
    })()`)
    assert(await clickPage('规则分析'), `${label}：从规则榜单可切到规则分析`)
    if (await poll(() => evaluate(`Boolean(document.querySelector('[data-dailyscreen-surface="main"] .ds-monitor-analysis-callout')?.offsetParent)`), 8_000)) {
      await capture('规则分析')
    }
    assert(await clickPage('业务统计'), `${label}：从规则分析可切到业务统计`)
    await evaluate(`document.querySelector('[data-dailyscreen-surface="main"] [aria-label="业务统计分类切换"] button:first-child')?.click()`)
    if (await poll(() => evaluate(`Boolean(document.querySelector('[data-dailyscreen-surface="main"] [aria-label="导入统计"] .ds-monitor-kpis')?.offsetParent)`), 8_000)) {
      await capture('业务统计')
    }
    const rangeKey = () => evaluate(`document.querySelector('[data-dailyscreen-surface="main"] .ds-monitor-date').textContent`)
    const statsDates = await rangeKey()
    assert(await clickPage('研究成果'), `${label}：从业务统计可打开研究成果`)
    assert(await rangeKey() === statsDates, `${label}：研究成果沿用业务统计的日期选择`)
    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())
    await pickMonitoringDates(evaluate, today)
    const researchReady = await poll(() => evaluate(`!!document.querySelector('.ds-research-meta')`), 5000)
    assert(researchReady, `${label}：无会话时显示本地成果目录`)
    if (researchReady) {
      if (process.env.DAILYSCREEN_VERIFY_RESEARCH_REOPEN === '1') {
        assert(await evaluate(`document.querySelector('.ds-research-list')?.innerText.includes('候选走势复核')`),
          `${label}：重新启动后可读回上轮本地成果`)
      }
      await evaluate(`(() => {
        const input = document.querySelector('.ds-research input[type=file]')
        const transfer = new DataTransfer()
        transfer.items.add(new File(['# 候选走势复核 · 隔离样本\\n\\n样本仅用于核对本地归档与正文预览。'], 'review.md'))
        input.files = transfer.files
        input.dispatchEvent(new Event('change', { bubbles: true }))
      })()`)
      const uploaded = await poll(() => evaluate(`document.querySelector('.ds-research-list')?.innerText.includes('候选走势复核')`), 5000)
      assert(uploaded, `${label}：导入文件后主区显示本地成果`)
      if (uploaded) {
        await poll(() => evaluate(`document.querySelector('.ds-research [role=status]')?.innerText.includes('已收录')`), 5000)
        await evaluate(`document.querySelector('.ds-research-actions button').click()`)
        const preview = await poll(() => evaluate(`document.querySelector('.ds-research-preview')?.innerText.includes('正文预览')`), 5000)
        assert(preview, `${label}：本地正文无需原会话即可阅读`)
        assert(await evaluate(`fetch(document.querySelector('.ds-research-actions a').href).then(r => r.text()).then(text => text.startsWith('# 候选走势复核'))`), `${label}：下载原件成功`)
        await capture('研究成果')
      }
    }
    await evaluate(`document.querySelectorAll('.ds-research-toolbar button')[1].click()`)
    const methodReady = await poll(() => evaluate(`document.querySelector('.ds-research-list')?.innerText.includes('dailyscreen-method-range-review')`), 5000)
    assert(methodReady, `${label}：主区可直接访问内置研究方法`)
    if (methodReady) {
      await evaluate(`(() => {
        const input = document.querySelector('.ds-research input[type=file]')
        const transfer = new DataTransfer()
        transfer.items.add(new File(['---\\nname: daily-review-sample\\ndescription: 复盘方法隔离样本\\n---\\n# 样本步骤\\n先核对日期。'], 'SKILL.md'))
        input.files = transfer.files
        input.dispatchEvent(new Event('change', { bubbles: true }))
      })()`)
      const imported = await poll(() => evaluate(`document.querySelector('.ds-research-list')?.innerText.includes('复盘方法隔离样本')`), 5000)
      assert(imported, `${label}：导入本地方法后解析名称和说明`)
      if (imported) {
        await evaluate(`document.querySelector('.ds-research-row .ds-research-actions button').click()`)
        assert(await poll(() => evaluate(`document.querySelector('.ds-research-preview')?.innerText.includes('先核对日期')`), 3000),
          `${label}：本地方法支持页内阅读`)
        await evaluate(`document.querySelector('.ds-research-row .ds-research-actions button:nth-child(2)').click()`)
        const menu = '[aria-label="在应用中打开"]:popover-open'
        const opened = await poll(() => evaluate(`!!document.querySelector('${menu}')`), 8000)
        const apps = await evaluate(`document.querySelector('${menu}')?.innerText ?? document.querySelector('.ds-research-row [role=alert]')?.innerText`)
        assert(opened, `${label}：在应用中打开显示宿主应用 ${JSON.stringify(apps)}`)
        if (opened) {
          await capture('本地研究方法')
          // 只拦截启动动作，避免在验收机打开编辑器或终端。
          const result = await evaluate(`(async () => {
            const original = window.fetch
            let payload
            window.fetch = (url, options) => {
              if (url !== 'open-in-app/open') return original(url, options)
              payload = JSON.parse(options.body)
              return Promise.resolve(Response.json({ok: true}))
            }
            try { document.querySelector('${menu} button').click() }
            finally { window.fetch = original }
            return payload
          })()`)
          assert(result?.app && result.path.includes('research-methods') && result.path.endsWith('.md'),
            `${label}：应用启动请求指向选中方法的本地目录`)
        }
      }
    }
    await evaluate(`document.querySelector('.ds-research [aria-label="成果来源"] button:last-child')?.click()`)
    const receipt = await poll(() => evaluate(`(() => {
      const row = document.querySelector('.ds-research-row:has(details)')
      if (!row) return false
      const details = row.querySelector('details')
      return !details.open && details.querySelector('summary').innerText === '技术详情' &&
        /\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} · 已提交/.test(row.innerText) && !row.innerText.includes('回执 ')
    })()`), 8_000)
    assert(receipt, `${label}：业务操作显示北京时间到分钟，原始回执默认折叠`)
    if (receipt) await capture('业务回执')
  }
  const newConversation = await evaluate(`(() => {
    const button = [...document.querySelectorAll('button[aria-label]')]
      .find((item) => ['新建会话', '新会话'].includes(item.getAttribute('aria-label')) && item.offsetParent)
    button?.click()
    return Boolean(button)
  })()`)
  if (newConversation && await poll(() => evaluate("Boolean(document.querySelector('[data-conversation-session]'))"), 10_000)) {
    await evaluate(`document.querySelector('button[aria-label="打开右侧边栏"]')?.click()`)
    const guide = '[data-sidebar-right-guide-entry="dailyscreen"]'
    const shown = await poll(() => evaluate(`Boolean(document.querySelector('${guide}')?.offsetParent)`), 8_000)
    if (shown) await evaluate(`document.querySelector('${guide}').click()`)
  }
  await setViewport(846, 900)
  await openBoard('session')
  await openSample('session')
  const rail = await poll(() => measure('session'), 8_000)
  assert(rail?.width >= 370 && rail.width <= 400 && rail.overflow <= 1 && rail.ruleTabsOverflow <= 1 && rail.tableOverflow <= 1
    && rail.primary === 1 && rail.firstHit < 340 && rail.visibleHits >= 2,
    `${label}：真实会话右栏监控首屏密度（${JSON.stringify(rail)}）`)
  if (rail) {
    await checkTabPositions('session')
    const railRoot = '[data-dailyscreen-surface="session"]'
    await evaluate(`document.querySelector('${railRoot} .ds-monitor-primary button:last-child').click()`)
    for (const [index, title] of ['成果文件', '研究方法', '业务操作'].entries()) {
      await evaluate(`document.querySelectorAll('${railRoot} .ds-research-toolbar button')[${index}].click()`)
      const ready = await poll(() => evaluate(`(() => {
        const panel = document.querySelector('${railRoot} .ds-research')
        return !!panel?.querySelector('.ds-research-meta') && !!panel.querySelector('input[type=search]') &&
          panel.scrollWidth <= panel.clientWidth + 1 && !panel.querySelector('[role=status]')
      })()`), 5000)
      assert(ready, `${label}：右栏${title}显示搜索与数量，无横向溢出`)
      if (ready) await capture('右栏' + title)
      if (ready && index === 0) {
        await evaluate(`document.querySelector('${railRoot} .ds-research-toolbar > button').click()`)
        assert(await poll(() => evaluate(`document.querySelector('${railRoot} .ds-research-meta')?.innerText.includes('本地')`), 5000),
          `${label}：会话右栏可以切到本地成果`)
        await evaluate(`document.querySelector('${railRoot} .ds-research-toolbar > button').click()`)
      }
    }
    await evaluate(`document.querySelector('${railRoot} .ds-monitor-primary button').click()`)
    await capture('真实右栏')
    const dateTrigger = '[data-dailyscreen-surface="session"] .ds-monitor-date'
    await evaluate(`document.querySelector('${dateTrigger}').click()`)
    const fits = await evaluate(`(() => {
      const root = document.querySelector('${dateTrigger}').closest('.dailyscreen-workbench')
      const box = root.getBoundingClientRect()
      const panel = root.querySelector('[aria-label="统计日期"]')?.getBoundingClientRect()
      return panel && panel.left >= box.left && panel.right <= box.right && panel.bottom <= innerHeight
    })()`)
    assert(fits, `${label}：统计日历完整显示在真实右栏内`)
    await capture('右栏日历')
    await evaluate(`document.querySelector('${dateTrigger}').click()`)
    const subject = '[data-dailyscreen-surface="session"] .ds-monitor-ranked .ds-monitor-subject'
    await evaluate(`document.querySelector('${subject}')?.focus()`)
    await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, sessionId)
    await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, sessionId)
    const inline = await poll(() => evaluate(`Boolean(document.querySelector('[data-dailyscreen-surface="session"] .ds-monitor-inline [aria-label="前次同规则"]')?.offsetParent)`), 8_000)
    assert(inline === true, `${label}：真实窄栏通过键盘在榜单原位展开依据`)
    if (inline) {
      await capture('真实右栏-依据')
      await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId)
      await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId)
      const restored = await poll(() => evaluate(`!document.querySelector('[data-dailyscreen-surface="session"] .ds-monitor-inline') && document.activeElement.matches('${subject}')`), 5_000)
      assert(restored === true, `${label}：关闭依据后焦点回到原榜单行`)
    }
  }
}

async function verifyObservationAverages({ origin, cookie, assert, evaluate, clickButton, label, session, sessionId }) {
  const securityId = '000001.SZ'
  const otherSecurityId = '600000.SH'
  const api = (route, init) => requestJson(origin, '/dailyscreen/api/' + route, init, cookie)
  const execute = async (name, input) => {
    const response = await api('execute', {
      method: 'POST',
      body: JSON.stringify({ requestId: crypto.randomUUID(), command: { name, input } }),
    })
    if (response.status !== 200 || !response.body?.ok) throw new Error(`均线样本 ${name} 失败（HTTP ${response.status}）`)
    return response.body.result
  }
  const details = await Promise.all([securityId, otherSecurityId].map(async id => (await api(`candidate?candidateId=${id}`)).body))
  if (details.some(detail => !detail?.candidateId)) {
    assert(false, `${label}：有可复用的 000001、600000 真实证券和固定行情样本`)
    return
  }
  const initial = (await api('observation')).body?.state
  const sampleGroupIds = []
  for (const detail of details.filter(item => item.groupIds.length === 0)) {
    const { group } = await execute('observation.group.create', { name: `行情图验收-${detail.candidateId}-${Date.now()}` })
    sampleGroupIds.push(group.groupId)
    await execute('observation.membership.save', {
      securityId: detail.candidateId, groupIds: [group.groupId],
      expectedGroups: [{ groupId: group.groupId, revision: group.revision }],
    })
  }
  await execute('observation.update', { groupId: null, currentSecurityId: securityId })
  // 主区和会话右栏可能各挂一份工作台：导航、详情与刷新都限定在当前可见的那一份。
  const activeWorkbench = `(() => {
    const page = [...document.querySelectorAll('.ds-page:not([hidden])')].find((el) => el.offsetParent !== null)
    return page?.closest('.dailyscreen-workbench') ?? null
  })()`
  const clickVisibleNav = (text) => evaluate(`(() => {
    const workbench = ${activeWorkbench}
    const button = [...(workbench?.querySelectorAll('.ds-nav button') ?? [])]
      .find((el) => (el.innerText ?? '').trim() === ${JSON.stringify(text)})
    if (button === undefined) return 'missing'
    if (button.disabled) return 'disabled'
    button.click()
    return 'clicked'
  })()`)
  assert(await clickVisibleNav('自选观察') === 'clicked', `${label}：打开有行情的观察证券`)
  // 工单 09：观察详情按证券读取（`security.detail`），候选详情契约只服务候选与 Agent。
  const readObservationDetail = () => poll(() => evaluate(`(() => {
    const workbench = ${activeWorkbench}
    const detail = workbench?.querySelector('.ds-observation-security')
    if (detail === null || detail === undefined) return null
    const paths = performance.getEntriesByType('resource').map((entry) => new URL(entry.name).pathname)
    return {
      security: paths.some((path) => path.endsWith('/observation/security')),
      candidate: paths.some((path) => path.endsWith('/candidate')),
    }
  })()`), 20_000)
  let observationRead = await readObservationDetail()
  let refresh = 'not-needed'
  if (observationRead?.security !== true) {
    // 详情可能已在更早的步骤中加载。点当前证券所在行会重新读取该证券的观察详情，
    // 比依赖「刷新/切页」更确定；清空计时后再点，只保留这次读取。
    refresh = await evaluate(`(() => {
      const workbench = ${activeWorkbench}
      const button = workbench?.querySelector('.ds-observation-members [data-security-id="${securityId}"]')
      if (button === null || button === undefined) return 'missing-row'
      performance.setResourceTimingBufferSize(10000)
      performance.clearResourceTimings()
      button.click()
      return 'clicked-row'
    })()`)
    observationRead = await readObservationDetail()
  }
  if (observationRead?.security !== true) {
    // 兜底：点同一份工作台的顶栏「刷新」。
    refresh = await evaluate(`(() => {
      const workbench = ${activeWorkbench}
      const button = workbench?.querySelector('.ds-refresh')
      if (button === null || button === undefined) return 'missing'
      if (button.disabled) return 'disabled'
      performance.setResourceTimingBufferSize(10000)
      performance.clearResourceTimings()
      button.click()
      return 'clicked'
    })()`)
    observationRead = await readObservationDetail()
  }
  if (observationRead?.security !== true) {
    // 仍无请求时，切走再切回强制观察页重新装配；等候选页稳定后清空计时再切回，
    // 避免候选页自己的请求混进「观察不复用候选详情」的断言。
    const away = await clickVisibleNav('候选归类')
    if (away === 'clicked') {
      await poll(() => evaluate(`(() => {
        const workbench = ${activeWorkbench}
        return Boolean(workbench?.querySelector('[data-candidate-list], section[aria-label="当前候选"]'))
      })()`), 15_000)
      await new Promise((resolve) => setTimeout(resolve, 400))
      const back = await evaluate(`(() => {
        const workbench = ${activeWorkbench}
        const button = [...(workbench?.querySelectorAll('.ds-nav button') ?? [])]
          .find((el) => (el.innerText ?? '').trim() === '自选观察')
        if (button === undefined) return 'missing'
        performance.setResourceTimingBufferSize(10000)
        performance.clearResourceTimings()
        button.click()
        return 'clicked'
      })()`)
      observationRead = await readObservationDetail()
      refresh = `switch:${away}/${back}`
    }
  }
  const observationOk = observationRead?.security === true && observationRead?.candidate === false
  const observationDebug = observationOk ? '' : `，${JSON.stringify(await evaluate(`(() => {
    const workbenches = [...document.querySelectorAll('.dailyscreen-workbench')]
    const visible = workbenches.filter((el) => el.offsetParent !== null)
    const workbench = visible[0] ?? null
    const nav = [...(workbench?.querySelectorAll('.ds-nav button') ?? [])].map((el) => (el.getAttribute('aria-current') ? '[' + el.innerText.trim() + ']' : el.innerText.trim()))
    const paths = performance.getEntriesByType('resource').map((entry) => new URL(entry.name).pathname).filter((path) => path.includes('/observation') || path.endsWith('/candidate'))
    return { workbenches: workbenches.length, visible: visible.length, nav, paths }
  })()`))}`
  assert(observationOk, `${label}：观察详情按证券读取，不复用候选详情（${JSON.stringify(observationRead)}，refresh=${refresh}${observationDebug}）`)
  const clickChart = (text) => evaluate(`(() => {
    const chart = ${activeWorkbench}?.querySelector('.ds-observation-security section[aria-label$="行情图"]')
    const button = [...(chart?.querySelectorAll('button') ?? [])].find((item) => item.textContent.trim() === ${JSON.stringify(text)})
    if (!button || button.disabled || !button.offsetWidth) return false
    button.click()
    return true
  })()`)
  const moveAway = () => session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 }, sessionId)
  assert(await poll(() => evaluate(`(() => {
    const detail = ${activeWorkbench}?.querySelector('.ds-observation-security')
    const menu = detail?.querySelector('.ds-stock-detail-menu')
    if (!menu) return false
    if (!menu.open) menu.querySelector('summary').click()
    const button = [...menu.querySelectorAll('button')].find(item => item.textContent.trim() === 'K 线设置')
    if (!button) return false
    button.click()
    return Boolean(detail.querySelector('.ds-chart-settings[open]'))
  })()`), 10_000), `${label}：股票操作菜单打开 K 线设置`)
  assert(await evaluate(`(() => {
    const dialog = ${activeWorkbench}?.querySelector('.ds-chart-settings[open]')
    const ma = [...(dialog?.querySelectorAll('select') ?? [])].find(select => select.querySelector('option[value=ma]'))
    if (!ma) return false
    ma.value = 'ma'
    ma.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`), `${label}：可选择 MA 主图指标`)
  assert(await evaluate(`(() => {
    const apply = ${activeWorkbench}?.querySelector('.ds-chart-settings[open] button[type=submit]')
    apply?.click()
    return Boolean(apply)
  })()`), `${label}：应用主图设置`)
  assert(await poll(() => evaluate(`(() => {
    const chart = ${activeWorkbench}?.querySelector('[data-ds-market-chart="${securityId}"]')
    const toggles = [...(chart?.parentElement.querySelectorAll('button[aria-pressed=false]') ?? [])]
    return chart?.offsetHeight > 0 && ['MA10','MA20','MA60'].every((text) =>
      toggles.some((item) => item.textContent.trim() === text && !item.disabled))
  })()`), 20_000), `${label}：有行情时三条均线默认关闭`)
  assert(await poll(() => evaluate(`(() => {
    const chart = ${activeWorkbench}?.querySelector('[data-ds-market-chart="${securityId}"]')
    if (!chart?.clientWidth) return false
    const plots = [...chart.querySelectorAll('tr')].flatMap((row) => {
      const plot = [...row.querySelectorAll('canvas')].find((canvas) =>
        canvas.clientWidth > chart.clientWidth / 2 && canvas.clientHeight > 30)
      return plot ? [plot.getBoundingClientRect()] : []
    })
    return plots.length === 2 && plots[0].bottom <= plots[1].top &&
      plots[0].left === plots[1].left && plots[0].width === plots[1].width
  })()`), 5_000), `${label}：K 线和成交量绘图区分开并共用时间轴`)
  const visibleRange = () => evaluate(`(() => {
    const chart = ${activeWorkbench}?.querySelector('[data-ds-market-chart="${securityId}"]')
    return chart?.parentElement.innerText.match(/当前显示 [0-9-]+ — [0-9-]+/)?.[0] ?? null
  })()`)
  const beforeToggle = await poll(visibleRange, 5_000)
  for (const window of [10, 20, 60]) {
    assert(await poll(() => clickChart('MA' + window), 5_000), `${label}：可以独立开启 MA${window}`)
  }
  const afterToggle = await visibleRange()
  assert(beforeToggle !== null && afterToggle === beforeToggle,
    `${label}：开启均线保持原可见范围（${beforeToggle} → ${afterToggle}）`)
  // 回归：详情卡首次排版前容器宽度是 0，图表按 1px 创建，默认窗口会被库吞掉，
  // 首屏退回「适配全部行情」（0.9.0-core.75 之前：时间轴从最早一根开始）。
  // 重新加载后直接进观察页，首帧必须只显示最后一页窗口（约 120 根），且右端贴着最新一根。
  const daySeries = (await api(`market/series?securityId=${securityId}&period=day&limit=400`)).body
  const dayBars = daySeries?.bars ?? []
  if (dayBars.length > 130) {
    await session.send('Page.reload', {}, sessionId)
    const reloaded = await poll(
      () => evaluate("document.readyState === 'complete' && document.body !== null && document.body.innerText.length > 50"),
      60_000,
    )
    assert(reloaded === true, `${label}：回归核对前页面重新加载`)
    await dismissHostPrompt(evaluate)
    await evaluate(`(() => {
      const button = [...document.querySelectorAll('*')]
        .find((el) => (el.getAttribute('aria-label') ?? '') === 'DailyScreen' || (el.getAttribute('title') ?? '') === 'DailyScreen')
      if (button !== undefined) button.click()
      return button !== undefined
    })()`)
    await poll(() => evaluate(`Boolean(${activeWorkbench})`), 30_000)
    assert(await clickVisibleNav('自选观察') === 'clicked', `${label}：重开后切到自选观察`)
    await poll(() => evaluate(`(() => {
      const row = ${activeWorkbench}?.querySelector('.ds-observation-members [data-security-id="${securityId}"]')
      if (row === null || row === undefined) return false
      row.click()
      return true
    })()`), 20_000)
    const window = await poll(async () => {
      const text = await visibleRange()
      const match = text === null ? null : text.match(/当前显示 ([0-9-]+) — ([0-9-]+)/)
      if (match === null) return null
      const fromIndex = dayBars.findIndex((bar) => bar.date >= match[1])
      const toIndex = dayBars.findLastIndex((bar) => bar.date <= match[2])
      if (fromIndex < 0 || toIndex < 0) return null
      return { text, fromIndex, toIndex, span: toIndex - fromIndex + 1 }
    }, 20_000)
    assert(window !== null && window.fromIndex >= dayBars.length - 130 && window.toIndex === dayBars.length - 1,
      `${label}：首屏行情图只显示最后一页窗口并贴住最新一根（共 ${dayBars.length} 根；实际「${window?.text ?? '未读到'}」起始第 ${window?.fromIndex ?? '?'} 根、共 ${window?.span ?? '?'} 根）`)
  }
  const expectedAt = (bars, index) => [10, 20, 60].map((window) => {
    const value = index + 1 < window ? '—'
      : (bars.slice(index + 1 - window, index + 1).reduce((sum, bar) => sum + bar.close, 0) / window).toFixed(2)
    return `MA${window} ${value}`
  })
  const readoutText = () => evaluate(`(() => {
    const readout = ${activeWorkbench}?.querySelector('.ds-observation-security [aria-label="行情读数"]')
    return readout?.offsetWidth ? readout.innerText : ''
  })()`)
  const matchesAverages = (text, expected) => expected.every((value) => {
    const [name, price] = value.split(' ')
    if (price === '—') return text.includes(value)
    const actual = text.match(new RegExp(name + ' ([0-9.]+)'))
    // 滚动和与独立求和的浮点运算顺序不同，半分边界允许两种末位舍入。
    return actual && Math.abs(Number(actual[1]) - Number(price)) <= .010001
  })
  for (const [period, caption] of [['day', '日线'], ['week', '周线'], ['month', '月线']]) {
    const series = (await api(`market/series?securityId=${securityId}&period=${period}&limit=400`)).body
    const bars = series?.bars ?? []
    if (bars.length === 0) {
      assert(false, `${label}：可读取 ${caption} 固定行情序列`)
      continue
    }
    await clickChart(caption)
    await moveAway()
    const expected = expectedAt(bars, bars.length - 1)
    let lastReadout = ''
    const aligned = await poll(async () => {
      lastReadout = await readoutText()
      return lastReadout.includes(bars.at(-1).date) && matchesAverages(lastReadout, expected)
    }, 10_000)
    assert(aligned, `${label}：${caption}均线与当前周期收盘价吻合（期望 ${expected.join(' / ')}；末根 ${bars.at(-1).date}；实际「${lastReadout.replace(/\s+/g, ' ').slice(0, 200)}」）`)
    assert(await poll(async () => (await visibleRange())?.endsWith(` — ${bars.at(-1).date}`), 5_000),
      `${label}：切到${caption}后最新 K 线实际可见（${await visibleRange()}）`)
    if (period !== 'day') continue
    await dismissHostPrompt(evaluate)
    const pointers = await poll(() => evaluate(`(() => {
      const chart = ${activeWorkbench}?.querySelector('[data-ds-market-chart="${securityId}"]')
      if (!chart) return null
      chart.scrollIntoView({ block: 'center' })
      const box = chart.getBoundingClientRect()
      const y = Math.round(box.top + box.height * 0.45)
      const points = [0.73, 0.58, 0.83].map((fraction) => ({ x: Math.round(box.left + box.width * fraction), y }))
        .filter(({ x }) => chart.contains(document.elementFromPoint(x, y)))
      return points.length ? points : null
    })()`), 5_000) ?? []
    let hovered = false
    let hoveredText = ''
    for (const pointer of pointers) {
      await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pointer }, sessionId)
      hovered = await poll(async () => {
        hoveredText = await readoutText()
        const date = hoveredText.match(/\d{4}-\d{2}-\d{2}/)?.[0]
        const index = bars.findIndex((bar) => bar.date === date)
        return index >= 59 && index < bars.length - 1 && matchesAverages(hoveredText, expectedAt(bars, index))
      }, 2_000)
      if (hovered) break
    }
    assert(hovered, `${label}：十字光标显示对应历史日期的三条均线数值（${hoveredText.replace(/\s+/g, ' ')}）`)
  }
  const pickTab = (name) => evaluate(`[...(${activeWorkbench}?.querySelectorAll('.ds-observation-security [role=tab]') ?? [])]
    .find((tab) => tab.textContent === ${JSON.stringify(name)})?.click()`)
  await pickTab('观察与笔记')
  assert(await poll(() => evaluate(`${activeWorkbench}?.querySelector('.ds-observation-security [role=tab][aria-selected=true]')
    ?.textContent === '观察与笔记'`), 5_000), `${label}：可切到观察与笔记`)
  await pickTab('来源与记录')
  assert(await poll(() => evaluate(`${activeWorkbench}?.querySelector('.ds-observation-security [role=tab][aria-selected=true]')
    ?.textContent === '来源与记录'`), 5_000), `${label}：可切到来源与记录`)
  await pickTab('行情')
  assert(await evaluate(`[...(${activeWorkbench}?.querySelectorAll('.ds-observation-security button[aria-pressed=true]') ?? [])]
    .filter((item) => item.offsetWidth > 0 && /^MA/.test(item.textContent.trim())).length === 3`), `${label}：详情页签往返保留均线开关`)
  await clickChart('日线')
  await moveAway()
  const latestDay = dayBars.at(-1)?.date
  const latestVisible = async () => Boolean(latestDay && (await visibleRange())?.endsWith(` — ${latestDay}`))
  const pickSecurity = (id) => evaluate(`(() => {
    const row = ${activeWorkbench}?.querySelector('.ds-observation-members [data-security-id="${id}"]')
    if (!row?.offsetWidth) return false
    row.click()
    return true
  })()`)
  const dayAverages = expectedAt(dayBars, dayBars.length - 1)
  assert(await poll(async () => await latestVisible() && matchesAverages(await readoutText(), dayAverages), 5_000),
    `${label}：切回日线后末根可见（${await visibleRange()}）`)
  const openedOther = await pickSecurity(otherSecurityId) && await poll(() => evaluate(`
    Boolean(${activeWorkbench}?.querySelector('[data-ds-market-chart="${otherSecurityId}"]'))
  `), 10_000)
  assert(openedOther, `${label}：选择另一只证券并卸载原行情图`)
  // 按帧采样实际画出的价格主图。首帧范围还没恢复时，图注可能尚未更新。
  const candleFrames = openedOther ? await evaluate(`new Promise(resolve => {
    const workbench = ${activeWorkbench}
    const row = workbench?.querySelector('.ds-observation-members [data-security-id="${securityId}"]')
    if (!row?.offsetWidth) return resolve([])
    const probe = document.createElement('span')
    workbench.append(probe)
    const [[r, g, b], [fallR, fallG, fallB]] = ['--ds-rise', '--ds-fall'].map(token => {
      probe.style.color = 'var(' + token + ')'
      return getComputedStyle(probe).color.match(/\\d+/g).map(Number)
    })
    probe.remove()
    const frames = []
    const deadline = performance.now() + 5_000
    let settledFrames = 0
    function sample() {
      const chart = workbench.querySelector('[data-ds-market-chart="${securityId}"]')
      const canvas = chart?.querySelector('tr td:nth-child(2) canvas')
      if (canvas?.width > 1 && canvas.height > 1 && canvas.clientWidth > 1 &&
          getComputedStyle(canvas).visibility === 'visible') {
        const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
        const occupied = new Uint8Array(canvas.width)
        for (let i = 0; i < pixels.length; i += 4) {
          if ((pixels[i] === r && pixels[i + 1] === g && pixels[i + 2] === b) ||
              (pixels[i] === fallR && pixels[i + 1] === fallG && pixels[i + 2] === fallB)) {
            occupied[(i / 4) % canvas.width] = 1
          }
        }
        const columns = occupied.reduce((sum, value) => sum + value, 0)
        if (columns > 0) frames.push({ columns, occupied: occupied.join('') })
        if (columns > 0 && chart.parentElement.querySelector('.ds-market-visible')?.textContent.endsWith(${JSON.stringify(` — ${latestDay}`)})) {
          settledFrames++
        }
      }
      if (settledFrames >= 3 || performance.now() >= deadline) return resolve(frames)
      requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
    row.click()
  })`) : []
  assert(openedOther && await poll(latestVisible, 5_000),
    `${label}：切回原证券后，恢复的可见范围包含最新 K 线（期望 ${latestDay}，实际 ${await visibleRange()}）`)
  assert(candleFrames.length >= 3 && candleFrames.every(frame => frame.occupied === candleFrames.at(-1).occupied),
    `${label}：切回原证券后，首帧 K 线与稳定后覆盖同一时间范围（各帧着色列数 ${candleFrames.map(frame => frame.columns).join(' → ')}）`)
  const directory = process.env.DAILYSCREEN_OBSERVATION_EVIDENCE_DIR
  if (directory) {
    await dismissHostPrompt(evaluate)
    const screenshot = await session.send('Page.captureScreenshot', { format: 'png' }, sessionId)
    writeFileSync(path.join(directory, label + '-观察均线.png'), Buffer.from(screenshot.result.data, 'base64'))
  }
  await clickButton('监控')
  for (const sampleGroupId of sampleGroupIds) {
    const result = await api('observation/groups')
    const group = result.body?.groups?.find((item) => item.groupId === sampleGroupId)
    await execute('observation.group.delete', { groupId: sampleGroupId, expectedRevision: group.revision })
  }
  if (initial) {
    await execute('observation.update', initial)
    if (initial.currentSecurityId != null) await execute('observation.focus', { securityId: initial.currentSecurityId })
  }
}

async function prepareStatsObservation(origin, cookie, candidateId) {
  const execute = async (name, input) => {
    const reply = await requestJson(origin, '/dailyscreen/api/execute', {
      method: 'POST',
      body: JSON.stringify({ requestId: crypto.randomUUID(), command: { name, input } }),
    }, cookie)
    if (reply.status !== 200 || !reply.body?.ok) throw new Error(`统计样本 ${name} 失败（HTTP ${reply.status}）`)
    return reply.body.result
  }
  const candidate = (await requestJson(
    origin, `/dailyscreen/api/candidate?candidateId=${encodeURIComponent(candidateId)}`, undefined, cookie,
  )).body
  const { group } = await execute('observation.group.create', { name: `统计验收组-${Date.now()}` })
  await execute('observation.observe', {
    candidateId,
    groupIds: [group.groupId],
    expectedRevision: candidate.revision,
    expectedGroups: [{ groupId: group.groupId, revision: group.revision }],
  })
}

/**
 * 在真实浏览器里核对面板与调用链路。
 * @param {{ origin: string, token: string, cookie: string, devRoot: string, label: string, reporter: { assert(condition: boolean, message: string): boolean }, classification?: { picks: { securityId: string, code: string, name: string }[] } | null, observation?: { pick: { securityId: string, code: string, name: string }, groupId: string, noteId: string } | null }} options
 */
export async function verifyWorkbench({ origin, token, cookie, devRoot, label, reporter, classification = null, observation = null }) {
  const { assert } = reporter
  // 观察组列表按 200 个一组分页；任何按组名找修订号的地方都必须读完全部页。
  const allObservationGroups = async () => {
    const groups = []
    let total = 0
    for (let offset = 0; ;) {
      const page = (await requestJson(origin, `/dailyscreen/api/observation/groups?offset=${offset}`, undefined, cookie)).body
      const items = page?.groups ?? []
      if (items.length === 0) break
      groups.push(...items)
      total = page?.total ?? groups.length
      offset = groups.length
      if (groups.length >= total) break
    }
    return groups
  }
  const port = await freePort()
  const browserPath = findBrowser()
  const browserRoot = realpathSync(devRoot)
  const profileDir = mkdtempSync(path.join(browserRoot, 'browser-profile-'))

  const browser = launchHeadlessBrowser({ port, profileDir, extraArgs: ['--disable-extensions'] })

  let session = null
  try {
    try {
      session = await connectBrowser(port)
    } catch (cause) {
      assert(false, `${label}：浏览器调试端口就绪（${path.basename(browserPath)}，端口 ${port}）：${cause instanceof Error ? cause.message : String(cause)}`)
      return
    }
    assert(true, `${label}：浏览器调试端口就绪（${path.basename(browserPath)}，端口 ${port}）`)

    const target = await session.send('Target.createTarget', { url: await hostPageUrl(session, origin, token) })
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

    /**
     * 切换视口并等宿主完成重排：宿主在主区/覆盖层之间切换时可能重挂工作台，
     * 立即操作会落在即将被卸载的节点上。等待后再量测或打开浮层。
     */
    const setViewport = async (width, height) => {
      await session.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, sessionId)
      await new Promise((resolve) => setTimeout(resolve, 900))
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
    assert(ready === true, `${label}：页面加载完成（使用本轮宿主会话）`)
    if (ready !== true) return

    assert(await dismissHostPrompt(evaluate), `${label}：宿主入场说明已收起`)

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

    const panel = await poll(() => evaluate(`document.querySelector('.dailyscreen-workbench .ds-nav [aria-current="page"]') !== null`), 30_000)
    assert(panel === true, `${label}：点开侧栏条目后主区域出现 DailyScreen 面板`)
    if (panel !== true) return
    if (process.env.DAILYSCREEN_VERIFY_CHART) {
      const { checkCharts } = await import('./chart-check.mjs')
      return await checkCharts({ evaluate, setViewport, label, assert, session, sessionId })
    }
    const retiredTab = await evaluate(`(() => {
      const labels = [...document.querySelectorAll('.dailyscreen-workbench .ds-nav button')]
        .map((el) => (el.innerText ?? '').trim())
      return labels.includes('成果') ? labels.join('|') : false
    })()`)
    assert(retiredTab === false, `${label}：Research 退役后工作台不再有「成果」页签（${retiredTab}）`)
    const clickButton = (text) =>
      evaluate(`(() => {
        const target = ${JSON.stringify(text)}
        const buttons = [...document.querySelectorAll('button')]
        const button = buttons.find((el) => el.getAttribute('aria-label') === target || (el.innerText ?? '').trim().includes(target))
        if (button === undefined) {
          const labels = buttons.map((el) => (el.innerText ?? '').trim().slice(0, 40)).filter((line) => line !== '')
          return 'missing: ' + labels.slice(0, 16).join(' | ') + ' ## ' + document.body.innerText.slice(0, 400)
        }
        if (button.disabled) return 'disabled: ' + (button.innerText ?? '').trim().slice(0, 40)
        button.click()
        return 'clicked'
      })()`)

    const shell = await evaluate(`(() => {
      const app = document.querySelector('.dailyscreen-workbench')
      const page = app.querySelector('.ds-page:not([hidden])')
      const topbar = app.querySelector('.ds-topbar')
      return page.querySelector('h1').innerText === '导入' && app.querySelector('.ds-brand').innerText.trim() === 'DailyScreen Lite' &&
        getComputedStyle(page).overflowY === 'auto' && !page.contains(topbar) &&
        topbar.getBoundingClientRect().bottom <= page.getBoundingClientRect().top &&
        !document.body.innerText.includes(${JSON.stringify(CALL_BUTTON)})
    })()`)
    assert(shell === true, `${label}：导入是独立滚动的业务页，诊断信息默认不占用页面`)

    const copyEvidence = process.env.DAILYSCREEN_COPY_EVIDENCE
    if (copyEvidence && label !== '重新启用') {
      mkdirSync(copyEvidence, { recursive: true })
      for (const width of [1440, 380]) {
        await setViewport(width, 900)
        await dismissHostPrompt(evaluate)
        for (const page of ['wencai', 'queue', 'observation', 'monitoring', 'data', 'import']) {
          const index = ['wencai', 'import', 'queue', 'observation', 'monitoring', 'data'].indexOf(page)
          const active = await poll(() => evaluate(`(() => {
            const tab = document.querySelectorAll('.dailyscreen-workbench .ds-nav button')[${index}]
            if (!tab) return false
            if (tab.getAttribute('aria-current') !== 'page') tab.click()
            return Boolean(document.querySelector('[data-ds-page="${page}"]:not([hidden])'))
          })()`), 10_000)
          assert(active, `${label}：${width} ${page} 页签已打开`)
          if (!active) continue
          await new Promise((resolve) => setTimeout(resolve, 500))
          await dismissHostPrompt(evaluate)
          const visible = await evaluate(`(() => {
            const page = document.querySelector('.ds-page:not([hidden])')
            return { page: page.dataset.dsPage, text: page.innerText, overflow: page.scrollWidth - page.clientWidth }
          })()`)
          assert(visible.overflow <= 1, `${label}：${width} ${visible.page} 页面无横向溢出`)
          const file = path.join(copyEvidence, `${label}-${width}-${visible.page}`)
          const shot = await session.send('Page.captureScreenshot', { format: 'png' }, sessionId)
          writeFileSync(file + '.png', Buffer.from(shot.result.data, 'base64'))
          writeFileSync(file + '.txt', visible.text)
          assert(!/requestId|monev-|runId|lowClose|。。|\d{4}\/\d{1,2}\/|\d{2}T\d{2}:\d{2}/.test(visible.text),
            `${label}：${width} ${visible.page} 默认文本没有内部键、重复句号或原始时间戳`)
        }
      }
      await setViewport(1440, 900)
    }

    if (process.env.DAILYSCREEN_VERIFY_IMPORT_DATA_ONLY === '1') {
      await verifyImportActions({ origin, cookie, label, assert, evaluate, evaluateHandle, clickButton, setViewport, session, sessionId })
      await verifyPendingHandoffs({ origin, cookie, label, assert, evaluate, clickButton })
      await verifyImportAndDataLayout({ origin, cookie, label, assert, evaluate, clickButton, setViewport, session, sessionId })
      const latest = (await requestJson(origin, '/dailyscreen/api/import/batches?limit=1', undefined, cookie)).body.batches[0]
      await session.send('Page.reload', {}, sessionId)
      await poll(() => evaluate("document.readyState === 'complete' && document.body?.innerText.length > 50"), 30_000)
      await dismissHostPrompt(evaluate)
      await poll(() => evaluate(`(() => {
        if (document.querySelector('.dailyscreen-workbench')) return true
        document.querySelector('[aria-label="DailyScreen"],[title="DailyScreen"]')?.click()
        return false
      })()`), 15_000)
      await clickButton('导入股票')
      const latestVisible = () => evaluate(`(() => {
        const card = document.querySelector('[data-ds-page="import"]:not([hidden]) .ds-import-result')
        return card?.dataset.resultId === ${JSON.stringify(latest.batchId)} &&
          card.querySelector('.ds-import-heading').innerText === '最新批次' &&
          card.querySelector('[data-import-batch-name]').textContent === ${JSON.stringify(latest.name)}
      })()`)
      assert(await poll(latestVisible, 8000), label + '：重开导入页自动显示最新批次和对应明细')
      await evaluate(`document.querySelectorAll('[aria-label="导入历史"] [data-batch-id]')[1]?.click()`)
      assert(await poll(() => evaluate(`document.querySelector('.ds-import-result .ds-import-heading')?.innerText === '历史批次'`), 5000),
        label + '：可独立切换历史批次')
      await clickButton('返回最新批次')
      assert(await poll(latestVisible, 5000), label + '：从历史返回最新批次')
      for (const width of [1440, 380]) {
        await setViewport(width, 900)
        const layout = await evaluate(`(() => {
          const history = document.querySelector('[aria-label="导入历史"]').getBoundingClientRect()
          const result = document.querySelector('.ds-import-result')
          const card = result.getBoundingClientRect()
          const header = result.querySelector('.ds-import-result-header').getBoundingClientRect()
          const action = result.querySelector('.ds-import-classify:enabled')?.getBoundingClientRect()
          return {
            ordered: ${width} === 1440 ? history.right <= card.left : card.bottom <= history.top,
            prominent: !!action && action.top >= header.bottom && action.height >= 44 &&
              Math.abs(action.width - header.width) < 1,
          }
        })()`)
        assert(layout.ordered && layout.prominent, label + '：' + width + ' 像素下记录与批次位置正确，开始归类独占一行')
      }
      await verifyGlobalProgress({ evaluate, setViewport, assert, label })
      assert(session.exceptions.length === 0, label + '：导入和数据中心没有未捕获异常')
      return
    }

    if (process.env.DAILYSCREEN_VERIFY_STATS_ONLY === '1') {
      const candidateId = observation?.pick?.securityId
      if (candidateId === undefined) throw new Error('缺少统计验收所需的观察候选')
      await prepareStatsObservation(origin, cookie, candidateId)
      await setViewport(1440, 900)
      await verifyMonitoringAndStats({ origin, cookie, label, assert, evaluate, clickButton, session, sessionId })
      await verifyMonitoringSurfaces({ origin, cookie, label, assert, evaluate, setViewport, session, sessionId })
      assert(session.exceptions.length === 0, `${label}：统计页没有未捕获异常`)
      return
    }

    // 诊断入口收在顶栏「⋯」菜单里（工单 02）：先开菜单，再点「运行与诊断」。
    await evaluate(`document.querySelector('.dailyscreen-workbench .ds-more-trigger')?.click()`)
    const menuOpened = await poll(
      () => evaluate(`document.querySelector('.ds-more-menu [role="menuitem"]') !== null`),
      5_000,
    )
    assert(menuOpened === true, `${label}：顶栏「⋯」菜单可打开`)
    const diagnosticsClicked = await evaluate(`(() => {
      const item = [...document.querySelectorAll('.ds-more-menu [role="menuitem"]')]
        .find((el) => (el.innerText ?? '').trim() === '运行与诊断')
      if (item === undefined) return 'missing'
      item.click()
      return 'clicked'
    })()`)
    assert(diagnosticsClicked === 'clicked', `${label}：菜单里的「运行与诊断」可点击（${diagnosticsClicked}）`)
    const dialogOpen = await poll(
      () => evaluate(`document.querySelector('.ds-diagnostics[open]') !== null`),
      5_000,
    )
    assert(dialogOpen === true, `${label}：诊断对话框已打开`)
    // 调用按钮在默认折叠的技术详情里；先展开再点，和用户实际路径一致。
    const clicked = await evaluate(`(() => {
      const dialog = document.querySelector('.ds-diagnostics[open]')
      const details = dialog?.querySelector('details.ds-diagnostics-detail')
      if (details !== null && details !== undefined && !details.open) details.querySelector('summary')?.click()
      const button = [...(dialog?.querySelectorAll('button') ?? [])].find((el) => (el.innerText ?? '').trim() === ${JSON.stringify(CALL_BUTTON)})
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
    assert((await evaluate(`(() => {
      const dialog = document.querySelector('.ds-diagnostics[open]')
      const close = [...(dialog?.querySelectorAll('button') ?? [])].find((el) => el.innerText.trim() === '关闭诊断')
      close?.click()
      return dialog !== null && !dialog.open
    })()`)) === true, `${label}：关闭诊断后返回业务页`)
    await session.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] }, sessionId)
    assert((await evaluate(`(() => {
      const root = document.documentElement
      const previous = root.style.colorScheme
      const panel = document.querySelector('.dailyscreen-workbench')
      if (panel === null) return false
      try {
        root.style.colorScheme = 'light'
        const light = getComputedStyle(panel).backgroundColor
        root.style.colorScheme = 'dark'
        return light === 'rgb(244, 248, 255)' && getComputedStyle(panel).backgroundColor === 'rgb(15, 23, 42)'
      } finally {
        root.style.colorScheme = previous
      }
    })()`)) === true, `${label}：系统浅色时工作台仍随宿主切到深色`)
    await session.send('Emulation.setEmulatedMedia', { features: [] }, sessionId)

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
    const waitForPendingCount = (count) => waitForText(count === 0 ? '先选择来源' : `提交导入（${count} 个来源）`, 30_000)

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
        return buttons.find((el) => el.innerText.trim() === '添加文件')?.disabled === true &&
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
      evaluate(`document.querySelector('[data-import-batch-name]')?.innerText.trim() ?? null`)
    let seenTitle = null
    const autoTitle = await poll(async () => {
      seenTitle = await readDetailTitle()
      return seenTitle === firstSourceName ? seenTitle : null
    }, 30_000)
    assert(
      autoTitle === firstSourceName,
      `${label}：提交后自动选中本次提交的第一个来源（期望 ${firstSourceName}，实际 ${seenTitle ?? '没有找到明细卡片'}）`,
    )
    const expandImportDetails = () => evaluate("document.querySelectorAll('.ds-import-result details').forEach((section) => { section.open = true })")
    await expandImportDetails()
    const rows = await waitForText('平安银行', 30_000)
    assert(rows === true, `${label}：逐股明细显示权威证券名称（平安银行）`)
    const importDateShown = await evaluate(`[...document.querySelectorAll('.ds-import-metrics dt')].some((label) =>
      label.innerText === '导入日' && /^\\d{4}-\\d{2}-\\d{2}$/.test(label.nextElementSibling?.innerText ?? ''))`)
    assert(importDateShown === true, `${label}：批次结果里显示北京时间导入日`)

    // 从「最近导入记录」里点开那条历史批次：标题要换成它，明细要是它自己的证券。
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
    await expandImportDetails()
    const historyRows = await waitForText('贵州茅台', 30_000)
    assert(historyRows === true, `${label}：历史批次的逐股明细显示它自己的证券（贵州茅台）`)
    const historyDate = await evaluate(`[...document.querySelectorAll('.ds-import-metrics dt')].some((label) =>
      label.innerText === '导入日' && /^\\d{4}-\\d{2}-\\d{2}$/.test(label.nextElementSibling?.innerText ?? ''))`)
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
    // 面板在提交后刷新过列表；补足批次后点顶栏「刷新」重读，才会出现分页控件。
    const refreshed = await evaluate(`(() => {
      const button = document.querySelector('.dailyscreen-workbench .ds-refresh')
      if (button === null) return 'missing'
      button.click()
      return 'clicked'
    })()`)
    assert(refreshed === 'clicked', `${label}：刷新最近批次列表（${refreshed}）`)

    const pagerLine = () =>
      evaluate(`(() => {
        const card = document.querySelector('[aria-label="导入历史"]')
        if (card === null) return null
        const line = (card.innerText.match(/第 \\d+–\\d+ 个 \\/ 共 \\d+ 个/) ?? [])[0]
        return line === undefined ? null : line
      })()`)
    const recentPagerButton = (caption, click = false) => evaluate(`(() => {
      const button = [...document.querySelectorAll('[aria-label="导入历史"] button')]
        .find((el) => el.innerText.trim() === ${JSON.stringify(caption)})
      if (button === undefined) return 'missing'
      if (button.disabled) return 'disabled'
      if (!${click}) return 'ready'
      button.click()
      return 'clicked'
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
    const nextReady = await poll(async () => await recentPagerButton('下一页') === 'ready', 15_000)
    assert(nextReady === true, `${label}：最近批次的「下一页」恢复可点`)
    const spilled = await recentPagerButton('下一页', true)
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
    const previousReady = await poll(async () => await recentPagerButton('上一页') === 'ready', 15_000)
    assert(previousReady === true, `${label}：最近批次的「上一页」恢复可点`)
    const pagedBack = await recentPagerButton('上一页', true)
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
      () => evaluate("document.querySelector('[data-candidate-tool=search]:enabled') !== null"),
      30_000,
    )
    assert(queueShown === true, `${label}：点「开始归类」后打开候选归类工作台`)
    // —— 候选归类：筛选、逐股处理与回看、批量、过期动作、重开恢复（真实点击） ——
    const picks = classification?.picks ?? []
    assert(picks.length >= 5, `${label}：候选归类样本足够核对工作台（${picks.length}）`)
    if (picks.length >= 5) {
      // 给卡片模式足够空间显示队列；窄面板在后面单独核对。
      await setViewport(1600, 900)
      const defaultCard = await poll(
        () => evaluate("document.querySelector('[aria-label=\"候选队列\"]') !== null && document.querySelector('[data-candidate-list]') === null"),
        15_000,
      )
      assert(defaultCard === true, `${label}：候选默认使用卡片，宽面板显示简明队列`)
      // 重启复用相同数据时，上一轮处理过的 000001 可能已离开待归类队列。
      const queueRow = await poll(() => evaluate(`[...document.querySelectorAll('[aria-label="候选队列"] [data-candidate-id]')]
        .some((item) => ${JSON.stringify(picks.map((item) => item.securityId))}.includes(item.dataset.candidateId))`), 30_000)
      assert(queueRow === true, `${label}：候选队列里能看到本轮可归类的证券`)
      const [first, second, third, fourth, fifth] = picks
      const openCandidateTool = async (tool) => {
        const selector = '[data-candidate-tool="' + tool + '"]'
        const trigger = await poll(() => evaluate(`(() => {
          const button = document.querySelector(${JSON.stringify(selector)})
          if (!button || button.disabled || button.offsetParent === null) return false
          if (button.getAttribute('aria-expanded') !== 'true') button.click()
          return true
        })()`), 15_000)
        return trigger === true && await poll(() => evaluate(
          `document.querySelector('.ds-candidate-popover[data-panel="${tool}"]') !== null`,
        ), 5_000) === true
      }
      const reopenFromManage = async () => {
        if (!await openCandidateTool('manage')) return false
        return evaluate(`(() => {
          const button = [...document.querySelectorAll('[data-panel=manage] button')].find((el) => el.textContent.trim() === '重新归类')
          if (!button || button.disabled) return false
          button.click()
          return true
        })()`)
      }
      const setCandidateSearch = async (value) => {
        if (!await openCandidateTool('search')) return 'missing'
        return evaluate(`(() => {
          const element = document.querySelector('.ds-candidate-search input')
          if (element === null) return 'missing'
          const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set
          setter.call(element, ${JSON.stringify(value)})
          element.dispatchEvent(new Event('input', { bubbles: true }))
          return element.value
        })()`)
      }
      const submitCandidateSearch = () => evaluate(`(() => {
        const button = document.querySelector('.ds-candidate-search button[type=submit]')
        if (!button || button.disabled) return 'missing'
        button.click()
        return 'clicked'
      })()`)
      const clickExact = (text) =>
        evaluate(`(() => {
          const target = ${JSON.stringify(text)}
          const button = [...document.querySelectorAll('button')].find((el) => ((el.innerText ?? '').trim() === target || (el.getAttribute('aria-label') ?? '').trim() === target))
          if (button === undefined) return 'missing'
          if (button.disabled) return 'disabled'
          button.click()
          return 'clicked'
        })()`)
      const clearCandidateSearch = async () => {
        if (!await evaluate("Boolean(document.querySelector('[data-candidate-tool=search][data-active]'))")) return
        if (await openCandidateTool('search')) await clickExact('清除查找')
      }
      const applyCandidateScope = async (scope) => {
        if (!await openCandidateTool('filters')) return false
        const changed = await evaluate(`(() => {
          const panel = document.querySelector('.ds-candidate-popover')
          const options = [...(panel?.querySelectorAll('.ds-candidate-states input') ?? [])]
          if (options.length !== 5) return false
          for (const option of options) {
            const selected = ${JSON.stringify(scope)} === '全部' || ['待决定', '稍后处理'].includes(option.parentElement.innerText.trim())
            if (option.checked !== selected) option.click()
          }
          return true
        })()`)
        return changed && (await clickExact('应用')) === 'clicked'
      }
      const changeCandidateMode = (mode) => evaluate(`(() => {
        const target = ${JSON.stringify(mode)}
        const group = [...document.querySelectorAll('.ds-candidate-tools')]
          .find((tools) => tools.getClientRects().length > 0)
        const wide = [...(group?.querySelectorAll('.ds-candidate-view button') ?? [])]
          .find((button) => button.innerText.trim() === target && button.offsetParent !== null)
        const compact = group?.querySelector('.ds-candidate-view-compact')
        const button = wide ?? compact
        if (!button || button.offsetParent === null) return 'missing'
        if (wide || button.getAttribute('aria-label').startsWith('切换到' + target)) button.click()
        return 'clicked'
      })()`)
      /** 当前可见的业务页所属工作台（主区或会话右栏）。 */
      const ACTIVE_WORKBENCH = `(() => {
        const page = [...document.querySelectorAll('.ds-page:not([hidden])')]
          .find((el) => el.offsetParent !== null)
        return page?.closest('.dailyscreen-workbench') ?? null
      })()`
      /** 窄栏查找收成图标 + 浮层：先展开，再等可见输入框出现。 */
      const openWorkbenchSearch = async () => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const state = await evaluate(`(() => {
            const wb = ${ACTIVE_WORKBENCH}
            if (wb === null) return 'no-workbench'
            const input = [...wb.querySelectorAll('input[aria-label="查找已导入证券"]')]
              .find((el) => el.offsetParent !== null)
            if (input !== undefined) return 'ready'
            const trigger = wb.querySelector('.ds-search-trigger')
            if (trigger === null) return 'no-trigger'
            trigger.click()
            return 'clicked'
          })()`)
          if (state === 'ready') return true
          if (state === 'no-workbench' || state === 'no-trigger') return false
          const ready = await poll(() => evaluate(`(() => {
            const wb = ${ACTIVE_WORKBENCH}
            if (wb === null) return false
            return [...wb.querySelectorAll('input[aria-label="查找已导入证券"]')]
              .some((el) => el.offsetParent !== null)
          })()`), 6_000)
          if (ready === true) return true
        }
        return false
      }
      /** 在当前可见的顶栏查找框里输入（走真实文本输入，React 才能收到新值）。 */
      const typeWorkbenchSearch = async (value) => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (attempt > 0 && !(await openWorkbenchSearch())) return false
          const focused = await evaluate(`(() => {
            const wb = ${ACTIVE_WORKBENCH}
            if (wb === null) return false
            const input = [...wb.querySelectorAll('input[aria-label="查找已导入证券"]')]
              .find((el) => el.offsetParent !== null)
            if (input === undefined) return false
            input.focus()
            input.select()
            return document.activeElement === input
          })()`)
          if (focused !== true) continue
          await session.send('Input.insertText', { text: value }, sessionId)
          const typed = await evaluate(`(() => {
            const wb = ${ACTIVE_WORKBENCH}
            if (wb === null) return null
            const input = [...wb.querySelectorAll('input[aria-label="查找已导入证券"]')]
              .find((el) => el.offsetParent !== null)
            return input?.value ?? null
          })()`)
          if (typed === value) return true
        }
        return false
      }
      /** 提交当前可见的顶栏查找表单：聚焦输入框按 Enter，宽窄两种布局都走表单提交。 */
      const submitWorkbenchSearch = async () => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (attempt > 0 && !(await openWorkbenchSearch())) return false
          const focused = await evaluate(`(() => {
            const wb = ${ACTIVE_WORKBENCH}
            if (wb === null) return false
            const input = [...wb.querySelectorAll('input[aria-label="查找已导入证券"]')]
              .find((el) => el.offsetParent !== null)
            if (input === undefined) return false
            input.focus()
            return document.activeElement === input
          })()`)
          if (focused !== true) continue
          await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, sessionId)
          await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, sessionId)
          return true
        }
        return false
      }
      const currentCard = () =>
        evaluate(`(() => {
          const card = document.querySelector('section[aria-label="当前候选"]')
          return card === null ? null : card.innerText
        })()`)
      const currentEvidence = async () => {
        const shown = await evaluate(`(() => {
          const card = document.querySelector('section[aria-label="当前候选"]')
          const trigger = card?.querySelector('button[aria-haspopup="dialog"]')
          if (!trigger || card.querySelector('dialog[open]')) return null
          trigger.click()
          return card.querySelector('dialog[open]')?.innerText ?? null
        })()`)
        if (shown !== null) await clickExact('关闭记录')
        return shown
      }
      const currentActionReady = (text) => evaluate(`[...document.querySelectorAll('section[aria-label="当前候选"] button')]
        .some((element) => element.innerText.trim() === ${JSON.stringify(text)} && !element.disabled)`)
      const clickRow = (securityId) =>
        evaluate(`(() => {
          const row = document.querySelector(${JSON.stringify('[data-candidate-id="' + securityId + '"]')})
          if (row === null) return 'missing'
          const target = row.querySelector('[data-open-candidate]') ?? row
          if (target.disabled) return 'disabled'
          target.click()
          return 'clicked'
        })()`)
      /** 当前卡或临时查看卡的正文；浏览详情和持久位置都可能显示在这里。 */
      const shownCard = () => evaluate(`(() => {
        const card = document.querySelector('section[aria-label="当前候选"], section[aria-label="临时查看候选"]')
        return card === null ? null : card.innerText
      })()`)
      /**
       * 显式选择一只候选：点行后若进入「临时查看」，再点「从这里继续归类」保存业务游标。
       * 工单 01 起，点行只浏览详情，不再隐式写 `candidate.view`；回归流程需要选择时走这里。
       */
      const selectRow = async (securityId) => {
        const clicked = await clickRow(securityId)
        if (clicked !== 'clicked') return clicked
        const code = String(securityId).split('.')[0] ?? ''
        const continued = await poll(() => evaluate(`(() => {
          const code = ${JSON.stringify(code)}
          const current = document.querySelector('section[aria-label="当前候选"]')
          if (current?.offsetParent && current.innerText.includes(code)) return 'already-current'
          const preview = document.querySelector('section[aria-label="临时查看候选"]')
          if (!preview?.offsetParent || !preview.innerText.includes(code)) return null
          const button = [...preview.querySelectorAll('button')]
            .find((element) => element.innerText.trim() === '从这里继续归类' && !element.disabled && element.offsetParent)
          if (button === undefined) return null
          button.click()
          return 'clicked'
        })()`), 30_000)
        if (continued === 'already-current') return 'clicked'
        if (continued !== 'clicked') return 'missing'
        await poll(async () => {
          const text = await currentCard()
          if (typeof text === 'string' && text.includes(code)) return text
          // 响应丢失时界面会保留「核对选股回执」入口：继续流程同样算已发起选择。
          const body = await evaluate('document.body.innerText')
          return typeof body === 'string' && body.includes('核对选股回执') ? 'pending' : null
        }, 30_000)
        return 'clicked'
      }
      /**
       * 与 selectRow 相同，但点击继续后立即返回，不等待 selection 完成。
       * 用于复现「A 的选股请求在途时改选 B，最新选择生效」的并发场景。
       */
      const continueRow = async (securityId, label = '从这里继续归类') => {
        const clicked = await clickRow(securityId)
        if (clicked !== 'clicked') return clicked
        const code = String(securityId).split('.')[0] ?? ''
        await poll(async () => {
          const text = await shownCard()
          return typeof text === 'string' && text.includes(code) ? text : null
        }, 30_000)
        return evaluate(`(() => {
          const button = [...document.querySelectorAll('button')]
            .find((element) => element.innerText.trim() === ${JSON.stringify(label)} && !element.disabled)
          if (button === undefined) return 'missing'
          button.click()
          return 'clicked'
        })()`)
      }
      const clickRowAction = (candidateId, caption, context = false) => evaluate(`(async () => {
          const row = document.querySelector(${JSON.stringify(`[data-candidate-id="${candidateId}"]`)})
          const trigger = row?.querySelector('[data-candidate-actions]')
          if (!trigger || trigger.disabled) return false
          if (${context}) row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
          else trigger.click()
          await new Promise(requestAnimationFrame)
          const menu = document.querySelector('[data-candidate-menu]:popover-open')
          const action = [...(menu?.querySelectorAll('button') ?? [])].find((el) => el.innerText.trim() === ${JSON.stringify(caption)})
          if (!action || action.disabled) return false
          action.click()
          return true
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
      const waitSearchState = (active) => poll(() => evaluate(`(() => {
        const search = document.querySelector('[data-candidate-tool=search]:enabled')
        return search !== null && search.hasAttribute('data-active') === ${active}
          && search.getAttribute('aria-expanded') === 'false'
      })()`), 30_000)
      const waitSearchCleared = () => waitSearchState(false)
      const waitSearchApplied = () => waitSearchState(true)
      const candidateToolbarFits = (compact) => evaluate(`(() => {
        const toolbar = document.querySelector('.ds-candidate-tools')
        const items = [...(toolbar?.children ?? [])].filter((element) => element.getClientRects().length)
        const bounds = items.map((element) => element.getBoundingClientRect())
        return items.length === 5 && bounds.every((box) => box.y < bounds[0].bottom && box.bottom > bounds[0].y)
          && bounds.at(-1).right <= toolbar.getBoundingClientRect().right
          && (${compact} ? items.every((element) => element.querySelector('svg') && !element.innerText.trim())
            : Boolean(items[0].querySelector('.ds-filter-switch button') ?? items[0].querySelector('button')))
      })()`)
      const captureCandidate = async (name) => {
        const directory = process.env.DAILYSCREEN_CANDIDATE_EVIDENCE_DIR
        if (directory === undefined) return
        const screenshot = await session.send('Page.captureScreenshot', { format: 'png' }, sessionId)
        writeFileSync(path.join(directory, label + '-' + name + '.png'), Buffer.from(screenshot.result.data, 'base64'))
      }
      assert(await candidateToolbarFits(false), `${label}：主区候选五个入口在一行且样式已生效`)
      await captureCandidate('候选主区')
      const queueLayout = () => evaluate(`(() => {
        const toggle = document.querySelector('.ds-candidate-queue-toggle')
        const body = toggle?.parentElement?.parentElement
        const detail = body?.lastElementChild?.getBoundingClientRect()
        if (!detail) return null
        return { top: detail.top, left: toggle.getBoundingClientRect().left - body.getBoundingClientRect().left }
      })()`)
      const expandedQueue = await queueLayout()
      await clickExact('收起队列')
      const collapsedQueue = await queueLayout()
      assert(expandedQueue?.left > 100 && collapsedQueue?.left < 10 && expandedQueue.top === collapsedQueue.top,
        `${label}：队列收起后图标移到左侧，详情顶部不跳动`)
      await clickExact('展开队列')
      assert((await queueLayout())?.top === expandedQueue?.top, `${label}：队列重新展开后详情位置稳定`)
      if (await evaluate("Array.from(document.querySelectorAll('.ds-candidate-queue button')).some((button) => button.innerText.trim() === '候选下一页' && !button.disabled)")) {
        assert(await dismissHostPrompt(evaluate), `${label}：宿主引导已收起，表格可直接用鼠标操作`)
        await changeCandidateMode('列表')
        const listLayout = await poll(() => evaluate(`(() => {
          const list = document.querySelector('[data-candidate-list]')
          if (!list?.querySelector('tbody tr')) return null
          const pane = list.closest('.ds-candidate-list-pane')
          const page = list.closest('.ds-page')
          const ordinary = list.querySelector('tbody tr:not([data-current]):not([data-batch-selected])')
          const active = list.querySelector('tbody tr[data-current]')
          const head = [...list.querySelectorAll('th[data-column]')]
          const actionsFit = [...list.querySelectorAll('td[data-column=actions]')].every(cell => {
            const buttons = [...cell.querySelectorAll('button')]
            return buttons.every((button, index) => button.scrollWidth <= button.clientWidth + 1 &&
              (index === 0 || button.getBoundingClientRect().left >= buttons[index - 1].getBoundingClientRect().right + 4))
          })
          const checkboxCentered = (cell) => {
            const box = cell.querySelector('input').getBoundingClientRect()
            const c = cell.getBoundingClientRect()
            return Math.abs(c.left + c.width / 2 - box.left - box.width / 2) <= 1
              && Math.abs(c.top + c.height / 2 - box.top - box.height / 2) <= 1
          }
          return {
            columns: head.slice(1).map((th) => th.innerText.trim().replace(/ [↑↓]$/, '')),
            centered: getComputedStyle(ordinary.cells[1]).verticalAlign === 'middle',
            checkCentered: checkboxCentered(head[0]) && checkboxCentered(ordinary.cells[0]),
            actionsFit: actionsFit && head[1].offsetWidth + head[2].offsetWidth < head.at(-1).offsetWidth,
            centeredText: head.slice(1).every((cell) => getComputedStyle(cell).textAlign === 'center')
              && [...ordinary.cells].slice(1).every((cell) => getComputedStyle(cell).textAlign === 'center'),
            bold: Number(getComputedStyle(ordinary.querySelector('[data-open-candidate]')).fontWeight) >= 600,
            white: getComputedStyle(ordinary).backgroundColor === 'rgb(255, 255, 255)',
            highlight: active && getComputedStyle(active).backgroundColor !== getComputedStyle(ordinary).backgroundColor,
            bottomGap: Math.round(page.getBoundingClientRect().bottom - pane.getBoundingClientRect().bottom),
          }
        })()`), 10_000)
        assert(listLayout?.columns.join('/') === '证券/代码/最近入选日期/收盘价/涨跌幅/处理状态/已观察/导入次数/操作'
          && listLayout.centered && listLayout.checkCentered && listLayout.actionsFit && listLayout.centeredText
          && listLayout.bold && listLayout.white && listLayout.highlight
          && listLayout.bottomGap >= 0 && listLayout.bottomGap <= 24,
        `${label}：主区列表显示完整列、白底、整行高亮与填满布局（${JSON.stringify(listLayout)}）`)
        await captureCandidate('候选主区列表')
        const listTarget = await evaluate(`(() => {
          const row = document.querySelector('[data-candidate-list] tbody tr:not([data-current]):has([data-row-action="observe"]:enabled)')
          if (!row) return null
          const cell = row.querySelector('[data-column=code]').getBoundingClientRect()
          return {
            id: row.dataset.candidateId, x: cell.left + cell.width / 2, y: cell.top + cell.height / 2,
            actions: [...row.querySelectorAll('[data-row-action]')].map((button) => button.textContent.trim()),
          }
        })()`)
        assert(['加入观察/暂不关注/稍后处理', '保留观察/移出观察/稍后处理'].includes(listTarget?.actions.join('/')),
          `${label}：候选列表直接显示三项行内操作`)
        if (listTarget) {
          for (const selector of ['[data-open-candidate]', '[data-row-action="later"]']) {
            const point = await evaluate(`(() => {
              const button = document.querySelector('[data-candidate-id=${JSON.stringify(listTarget.id)}] ${selector}')
              const r = button?.getBoundingClientRect()
              return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null
            })()`)
            if (!point) throw new Error('列表按钮缺失')
            await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point }, sessionId)
            assert(await evaluate(`(() => {
              const button = document.querySelector('[data-candidate-id=${JSON.stringify(listTarget.id)}] ${selector}')
              return button.matches(':hover') && getComputedStyle(button).borderTopColor !== 'rgba(0, 0, 0, 0)'
            })()`), `${label}：真实悬停时股票名称和行内按钮显示边框（${selector}）`)
          }
          for (const button of ['left', 'right']) {
            for (const type of ['mousePressed', 'mouseReleased']) {
              await session.send('Input.dispatchMouseEvent', { type, button, clickCount: 1, x: listTarget.x, y: listTarget.y }, sessionId)
            }
            if (button === 'left') {
              assert(await poll(() => evaluate(`(() => {
                const row = document.querySelector('[data-candidate-id=${JSON.stringify(listTarget.id)}][data-current]')
                return row && getComputedStyle(row.cells[0]).boxShadow !== 'none' && !document.querySelector('.ds-security-detail')
              })()`), 8_000), `${label}：点击数据单元格仅移动左侧当前证券标记`)
            }
          }
          const rightClickActions = await poll(() => evaluate(`(() => {
            const menu = document.querySelector('[data-candidate-menu]:popover-open')
            return menu ? [...menu.querySelectorAll('[role=menuitem]')].map((item) => item.textContent.trim()) : null
          })()`), 8_000)
          assert(rightClickActions?.join('/') === '查看证券卡/加入观察/跳过/稍后处理/新增笔记/查看全部笔记/单股更新/复制代码/复制名称',
            `${label}：真实右键打开该股票操作（${rightClickActions}）`)
          await captureCandidate('候选主区右键')
          assert(await evaluate(`(() => {
            document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
            return !document.querySelector('[data-candidate-menu]:popover-open')
          })()`), `${label}：Escape 关闭右键菜单`)
        }
        await clickExact('候选下一页')
        const originId = await poll(() => evaluate(`(() => {
          const list = document.querySelector('[data-candidate-list]')
          if (!list?.parentElement.innerText.includes('101–')) return null
          return list.querySelector('[data-candidate-id]')?.dataset.candidateId ?? null
        })()`), 10_000)
        assert(originId && await clickRow(originId) === 'clicked', `${label}：从候选列表第二页进入详情`)
        await poll(shownCard, 10_000)
        await clickExact('候选上一页')
        await poll(() => evaluate("document.querySelector('.ds-candidate-queue')?.innerText.includes('1–100')"), 10_000)
        await clickExact('返回列表')
        assert(await poll(() => evaluate(`document.activeElement?.closest('[data-candidate-id]')?.dataset.candidateId === ${JSON.stringify(originId)}`), 10_000),
          `${label}：从卡片返回时恢复原列表页码和股票名称焦点`)
        await clickExact('候选上一页')
        await poll(() => evaluate("document.querySelector('[data-candidate-list]')?.parentElement.innerText.includes('1–100')"), 10_000)
        await changeCandidateMode('卡片')
      }
      await setViewport(380, 900)
      assert(await candidateToolbarFits(true), `${label}：380px 下五个单图标同行`)
      await captureCandidate('候选380')
      const weekDraft = await poll(async () => {
        if (!await openCandidateTool('date') || (await clickExact('本周')) !== 'clicked') return false
        return evaluate(`(() => {
          const trigger = document.querySelector('[data-candidate-tool=date]')
          const range = document.querySelector('[data-panel=date] [aria-label="日期选择方式"] button[aria-pressed=true]')
          return Boolean(trigger && !trigger.hasAttribute('data-active') && range?.innerText.trim() === '区间')
        })()`)
      }, 15_000)
      assert(weekDraft, `${label}：窄栏打开日期日历后，「本周」先改变日期草稿`)
      await captureCandidate('候选380日期')
      await clickExact('应用')
      const weekApplied = await poll(async () => {
        const page = (await requestJson(origin, '/dailyscreen/api/candidates?limit=1', undefined, cookie)).body
        return page?.filters?.importDateEnd ? page.filters : null
      }, 15_000)
      assert(weekApplied !== null, `${label}：本周应用后按多日区间读取候选`)
      await openCandidateTool('manage')
      assert(await evaluate("Array.from(document.querySelectorAll('.ds-candidate-manage button')).some((button) => button.innerText.trim() === '清理待归类池' && button.disabled)"),
        `${label}：多日区间不能发起清理`)
      await applyCandidateScope('待归类')
      assert(await poll(() => evaluate("Boolean(document.querySelector('[data-candidate-tool=filters][data-active]'))"), 15_000),
        `${label}：应用其他筛选后对应入口高亮`)
      await openCandidateTool('date')
      await clickExact('重置')
      assert(await evaluate("Boolean(document.querySelector('[data-candidate-tool=date][data-active]'))"),
        `${label}：日期重置应用前，已生效日期仍保留`)
      await clickExact('应用')
      assert(await poll(() => evaluate("Boolean(document.querySelector('[data-candidate-tool=filters][data-active]')) && !document.querySelector('[data-candidate-tool=date][data-active]')"), 15_000),
        `${label}：应用日期重置保留其他筛选`)
      await openCandidateTool('filters')
      await captureCandidate('候选380筛选')
      await clickExact('重置')
      await clickExact('应用')
      assert(await poll(() => evaluate("Boolean(document.querySelector('[data-candidate-tool=filters]:enabled:not([data-active])'))"), 15_000),
        `${label}：其他筛选可恢复默认值`)
      await setViewport(1600, 900)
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
        (await setCandidateSearch(first.code)) === first.code,
        `${label}：在查找框里输入 ${first.code}`,
      )
      assert((await submitCandidateSearch()) === 'clicked', `${label}：点「查找」应用搜索`)
      const foundRow = await poll(
        () => evaluate(`document.querySelector(${JSON.stringify('[data-candidate-id="' + first.securityId + '"]')}) !== null`),
        30_000,
      )
      assert(foundRow === true, `${label}：按代码查找到 ${first.name}（${first.code}）`)
      assert((await poll(async () => (await selectRow(first.securityId)) === 'clicked', 15_000)) === true, `${label}：点选候选打开详情`)
      const firstCard = await poll(async () => {
        const text = await currentCard()
        return typeof text === 'string' && text.includes(first.code) ? text : null
      }, 30_000)
      assert(firstCard !== null, `${label}：详情显示当前候选 ${first.name}`)
      assert((await changeCandidateMode('列表')) === 'clicked', `${label}：可以从详情切回列表`)
      assert(
        (await poll(() => clickRowAction(first.securityId, '稍后处理'), 15_000)) === true,
        `${label}：候选行菜单可以稍后处理`,
      )
      const savedNotice = await waitForText('稍后处理已保存', 30_000)
      assert(savedNotice === true, `${label}：动作保存后显示真实回执文案`)
      assert((await changeCandidateMode('卡片')) === 'clicked', `${label}：行菜单处理后可切回卡片核对浏览位置`)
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
      const reviewedState = await evaluate("document.querySelector('section[aria-label=\"当前候选\"] header')?.innerText.includes('稍后处理') ?? false")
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
      const navRetried = await poll(async () => {
        const ended = await evaluate("document.body.innerText.includes('本轮结束')")
        if (ended) return true
        const card = await currentCard()
        return card !== null && !card.includes(first.code) ? true : null
      }, 30_000)
      assert(navRetried === true, `${label}：重试导航后前进或进入本轮结束，没有重复归类`)

      // 2) Shift 连选两只并批量稍后处理；确认框列出证券，结果留在列表。
      assert((await changeCandidateMode('列表')) === 'clicked', `${label}：宽面板可切换全宽候选列表`)
      await clearCandidateSearch()
      assert((await waitSearchCleared()) === true, `${label}：清空查找条件已生效`)
      await setCandidateSearch(classification.searchPrefix)
      await submitCandidateSearch()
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
      await changeCandidateMode('卡片')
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
      await continueRow(first.securityId)
      await selectRow(fourth.securityId)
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
      assert((await selectRow(first.securityId)) === 'clicked' && (await waitForText('核对选股回执', 30_000)) === true,
        `${label}：点选落库但响应丢失时保留选股回执入口`)
      const externalView = await requestJson(origin, '/dailyscreen/api/execute', {
        method: 'POST',
        body: JSON.stringify({
          requestId: `browser-later-view-${Date.now()}`,
          command: { name: 'candidate.view', input: { candidateId: fourth.securityId } },
        }),
      }, cookie)
      assert(externalView.body?.result?.current?.candidateId === fourth.securityId, `${label}：另一入口已改变当前证券`)
      // 首次选择已进入卡片视图，列表行此时没有挂载。从实际核对入口读回原回执。
      assert((await clickExact('核对选股回执')) === 'clicked', `${label}：从卡片核对原选股回执`)
      assert((await poll(async () => {
        const status = await evaluate(`[...document.querySelectorAll('button')]
          .some((button) => button.innerText.trim() === '核对选股回执')`)
        return !status && (await currentCard())?.includes(fourth.code) && await currentActionReady('稍后处理')
      }, 30_000)) === true,
        `${label}：按原身份核对后展示后来保存的位置`)
      const latestView = await requestJson(origin, '/dailyscreen/api/candidates?limit=1', undefined, cookie)
      assert(latestView.body?.current?.candidateId === fourth.securityId, `${label}：读回选股回执不覆盖后来建立的位置`)
      await changeCandidateMode('列表')
      // 重复运行也只用当前待归类的候选，避免批量状态门受此前记录影响。
      await applyCandidateScope('待归类')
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
      await changeCandidateMode('卡片')
      await changeCandidateMode('列表')
      const batchTargets = visibleIds.slice(0, 2).map((id) => id.split('.')[0])
      const batchBar = await poll(() => evaluate("document.body.innerText.includes('已选 2 只')"), 30_000)
      assert(batchBar === true, `${label}：Shift 连选后批量操作条显示已选 2 只`)
      assert(await clickRowAction(visibleIds[0], '批量稍后处理', true), `${label}：从已勾选行的右键菜单打开批量确认`)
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
      const partialReceipt = await evaluate(`document.querySelector('section[aria-label="批量处理结果"] details')?.textContent`)
      assert(partialReceipt?.includes('回执 ') && !partial.includes('回执 '), `${label}：批量回执仅在技术详情内显示`)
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
            const isNew = panel.querySelector('details')?.textContent !== ${JSON.stringify(partialReceipt)}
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
            const button = document.querySelector('.dailyscreen-workbench .ds-refresh')
            return button === null ? null : !button.disabled
          })()`),
        30_000,
      )
      assert(actionIdle === true, `${label}：重试结果应用后工作台恢复可操作`)

      // 4) 过期动作：详情里的旧版本提交被 Core 拒绝，并提示刷新。
      await clearCandidateSearch()
      assert((await waitSearchCleared()) === true, `${label}：清空查找条件已生效（过期动作前）`)
      await setCandidateSearch(first.code)
      await submitCandidateSearch()
      assert((await waitSearchApplied()) === true, `${label}：精确代码查找已生效`)
      await poll(
        () => evaluate(`document.querySelector(${JSON.stringify('[data-candidate-id="' + first.securityId + '"]')}) !== null`),
        30_000,
      )
      await selectRow(first.securityId)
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
      await clearCandidateSearch()
      assert((await waitSearchCleared()) === true, `${label}：重开前清空查找条件已生效`)
      await setCandidateSearch(second.code)
      await submitCandidateSearch()
      assert((await waitSearchApplied()) === true, `${label}：重开前的精确代码查找已生效`)
      await poll(
        () => evaluate(`document.querySelector(${JSON.stringify('[data-candidate-id="' + second.securityId + '"]')}) !== null`),
        30_000,
      )
      await selectRow(second.securityId)
      await poll(async () => {
        const text = await currentCard()
        return typeof text === 'string' && text.includes(second.code) ? text : null
      }, 30_000)
      await changeCandidateMode('卡片')
      await session.send('Page.reload', {}, sessionId)
      const reloaded = await poll(
        () => evaluate("document.readyState === 'complete' && document.body !== null && document.body.innerText.length > 50"),
        60_000,
      )
      assert(reloaded === true, `${label}：候选工作台所在页面重新加载`)
      assert(await dismissHostPrompt(evaluate), `${label}：重新加载后的宿主入场说明已收起`)
      await evaluate(`(() => {
        const button = [...document.querySelectorAll('*')].find((el) => (el.getAttribute('aria-label') ?? '') === ${JSON.stringify(PANEL_LABEL)})
        if (button !== undefined) button.click()
        return button !== undefined
      })()`)
      await poll(() => evaluate(`document.querySelector('.dailyscreen-workbench .ds-nav [aria-current="page"]') !== null`), 30_000)
      assert((await poll(() => evaluate(`document.querySelector('[aria-label="候选视图"] button[aria-pressed="true"]')?.innerText === '卡片' &&
        [...document.querySelectorAll('button[aria-pressed="true"]')].some((button) => button.innerText === '候选归类')`), 30_000)) === true,
        `${label}：重开直接恢复候选页签和已选择的卡片视图`)
      await openCandidateTool('search')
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
      await clearCandidateSearch()
      assert((await waitSearchCleared()) === true, `${label}：窄面板核对前清空查找条件`)
      await setViewport(620, 900)
      await changeCandidateMode('列表')
      const narrowApplied = await poll(
        () => evaluate(`(() => {
          const workspace = ${ACTIVE_WORKBENCH}
          const list = workspace?.querySelector('[data-candidate-list]')
          return Boolean(list?.getClientRects().length && !workspace.querySelector('section[aria-label="当前候选"]'))
        })()`),
        15_000,
      )
      assert(narrowApplied === true, `${label}：窄面板先显示列表（当前候选卡收起）`)
      // 桌面内置宿主在视口切换后可能短暂重挂工作台：列表出现、滚动与行定位都按同一列表重试，
      // 避免把一次重挂记成「列表消失」的回归。
      const scrollNarrowList = async () => {
        await changeCandidateMode('列表')
        return evaluate(`(() => {
          const workspace = ${ACTIVE_WORKBENCH}
          const list = workspace?.querySelector('[data-candidate-list]')
          if (list === null) return null
          let style = document.getElementById('dailyscreen-test-list-viewport')
          if (style === null) {
            style = document.createElement('style')
            style.id = 'dailyscreen-test-list-viewport'
            style.textContent = '[data-candidate-list] { max-height: 80px !important; }'
            document.head.append(style)
          }
          list.scrollTop = 40
          return list.scrollTop
        })()`)
      }
      const scrolledTo = await poll(scrollNarrowList, 20_000)
      assert(scrolledTo === 40, `${label}：窄面板列表滚动到 40 像素（${scrolledTo}）`)
      const narrowRowId = await poll(
        () => evaluate(`(() => {
          const workspace = ${ACTIVE_WORKBENCH}
          return workspace?.querySelector('[data-candidate-id]')?.dataset.candidateId ?? null
        })()`),
        20_000,
      )
      assert(narrowRowId !== null, `${label}：窄面板列表有可点击的候选行`)
      const narrowRowClicked = await clickRow(narrowRowId)
      assert(narrowRowClicked === 'clicked', `${label}：窄面板里点股票名称打开详情`)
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
      // 从顶部查找直接打开详情也要保存隐藏前的列表位置。
      const candidateBeforeSearch = (await requestJson(origin, '/dailyscreen/api/candidates?limit=1', undefined, cookie)).body
      const candidateSearchScroll = await evaluate(`(() => {
        const list = document.querySelector('[data-candidate-list]')
        if (list === null) return null
        list.scrollTop = 20
        return list.scrollTop
      })()`)
      assert(candidateSearchScroll === 20, `${label}：顶部查找前改用不同的滚动位置`)
      assert(await openWorkbenchSearch(), `${label}：窄面板打开顶部查找`)
      assert(await typeWorkbenchSearch(first.code),
        `${label}：窄面板通过顶部查找定位候选`)
      assert(await submitWorkbenchSearch(), `${label}：执行窄面板顶部查找`)
      assert((await poll(() => evaluate("document.querySelector('section[aria-label=\\\"证券查找结果\\\"]') !== null"), 30_000)) === true,
        `${label}：窄面板查找结果显示目标候选`)
      assert((await clickExact('打开候选')) === 'clicked', `${label}：从查找结果直接打开候选详情`)
      assert((await poll(async () => {
        const text = await currentCard()
        return typeof text === 'string' && text.includes(first.code)
      }, 30_000)) === true, `${label}：查找打开的是目标候选`)
      assert((await clickExact('返回列表')) === 'clicked', `${label}：从查找打开的候选详情返回列表`)
      assert((await poll(() => evaluate("document.querySelector('[data-candidate-list]') !== null"), 30_000)) === true,
        `${label}：返回后重新显示候选列表`)
      await evaluate(`(() => {
        const button = [...document.querySelectorAll('button')]
          .find((el) => el.offsetParent !== null && (el.innerText ?? '').trim() === '关闭查找')
        if (button !== undefined) button.click()
        return true
      })()`)
      // 关闭查找结果只收起结果；窄栏浮层还要再点一次搜索图标才收起。
      await evaluate(`(() => {
        const trigger = [...document.querySelectorAll('.dailyscreen-workbench .ds-search-trigger')]
          .find((el) => el.offsetParent !== null)
        if (trigger !== undefined && trigger.getAttribute('aria-expanded') === 'true') trigger.click()
        return true
      })()`)
      assert((await poll(() => evaluate(`(() => {
        const input = [...document.querySelectorAll('input[aria-label="查找已导入证券"]')]
          .find((el) => el.offsetParent !== null)
        return input === undefined
      })()`), 5_000)) === true, `${label}：关闭窄面板查找浮层`)
      assert((await poll(() => evaluate(`document.querySelector('[data-candidate-list]')?.scrollTop === 20`), 5_000)) === true,
        `${label}：从查找打开候选详情后返回仍恢复非零滚动位置`)
      const candidateAfterSearch = (await requestJson(origin, '/dailyscreen/api/candidates?limit=1', undefined, cookie)).body
      assert(candidateAfterSearch?.current?.candidateId === first.securityId &&
        candidateAfterSearch?.sort?.column === candidateBeforeSearch?.sort?.column &&
        candidateAfterSearch?.sort?.direction === candidateBeforeSearch?.sort?.direction,
      `${label}：查找打开候选往返保持当前证券与排序`)
      await evaluate("document.getElementById('dailyscreen-test-list-viewport')?.remove()")
      await setViewport(1600, 900)

      // 在隔离运行日期上原样导入 Lite 的留存 CSV，用真实选区提交归类。
      const evidenceStamp = Date.now()
      await applyCandidateScope('全部')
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
      await setCandidateSearch('6001')
      assert((await submitCandidateSearch()) === 'clicked', `${label}：查找留存 CSV 中的证券`)
      const sampleTargets = ['600108.SH', '600121.SH', '600177.SH'].map((securityId) => ({ securityId }))
      const sampleRows = await poll(() => evaluate(`(() => {
        const ids = [...document.querySelectorAll('[data-candidate-id]')].map((row) => row.dataset.candidateId)
        return ids.filter((id) => ${JSON.stringify(sampleTargets.map(({ securityId }) => securityId))}.includes(id)).length === 3
      })()`), 30_000)
      assert(sampleRows === true, `${label}：实际队列可见导出中的三只证券`)
      const sampleFirst = sampleTargets[0]
      const sampleFirstCode = sampleFirst.securityId.split('.')[0]
      const sampleNext = sampleTargets[1]
      const nextBefore = await httpCandidate(sampleNext)
      if (!['pending', 'later'].includes(nextBefore.state)) {
        const nextReady = await httpAct('reclassify', sampleNext, nextBefore.revision, 'real-prepare')
        assert(nextReady.body?.result?.succeeded === 1, `${label}：为重复回放重新归类真实候选`)
      }
      await selectRow(sampleNext.securityId)
      let sampleFirstOpened = false
      for (let attempt = 0; attempt < 6 && !sampleFirstOpened; attempt += 1) {
        await selectRow(sampleFirst.securityId)
        sampleFirstOpened = (await poll(async () => {
          const card = await currentCard()
          return typeof card === 'string' && card.includes('600108') ? true : null
        }, 3_000)) === true
      }
      assert(sampleFirstOpened, `${label}：点选真实导入候选 ${sampleFirstCode} 打开详情`)
      assert((await poll(async () => {
        const evidence = await currentEvidence()
        return evidence?.includes(realName) && evidence.includes('入选日期') && evidence.includes('处理记录')
      }, 30_000)) === true,
        `${label}：真实候选卡的记录默认关闭，打开后读回入选日期和原件来源`)
      const sampleBefore = await httpCandidate(sampleFirst)
      if ((sampleBefore.groupIds ?? []).length > 0) {
        const allGroups = await allObservationGroups()
        const expectedGroups = sampleBefore.groupIds.map((groupId) => ({
          groupId,
          revision: allGroups.find((group) => group.groupId === groupId)?.revision ?? 0,
        }))
        const cleared = await requestJson(origin, '/dailyscreen/api/execute', {
          method: 'POST',
          body: JSON.stringify({
            requestId: `browser-clear-sample-groups-${Date.now()}`,
            command: {
              name: 'observation.membership.save',
              input: { securityId: sampleFirst.securityId, groupIds: [], expectedGroups },
            },
          }),
        }, cookie)
        assert(cleared.status === 200 && cleared.body?.result?.groupIds?.length === 0,
          `${label}：重复运行前清掉真实候选的旧观察关系，恢复可逐股处理`)
        assert((await evaluate(`(() => {
          const button = document.querySelector('.dailyscreen-workbench .ds-refresh')
          if (button === null) return 'missing'
          if (button.disabled) return 'disabled'
          button.click()
          return 'clicked'
        })()`)) === 'clicked', `${label}：清掉旧观察关系后刷新候选卡`)
        assert((await poll(async () => {
          const text = await currentCard()
          return typeof text === 'string' && text.includes(sampleFirstCode) && !text.includes('观察组：')
        }, 30_000)) === true, `${label}：候选卡不再显示旧观察组`)
      }
      const initialSample = await httpCandidate(sampleFirst)
      if (!['pending', 'later'].includes(initialSample.state)) {
        assert(await poll(reopenFromManage, 30_000), `${label}：从管理将上次已处理的真实候选重新归类`)
        assert((await poll(async () => {
          const card = await currentCard()
          return card?.includes('600108') && card.includes('跳过') && (await httpCandidate(sampleFirst)).state === 'pending'
        }, 30_000)) === true,
          `${label}：真实候选回到待归类`)
      }
      await poll(() => currentActionReady('跳过'), 30_000)
      assert((await clickExact('跳过')) === 'clicked', `${label}：逐股跳过尚未观察的真实 CSV 候选`)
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
      await changeCandidateMode('列表')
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
      assert(await reopenFromManage(), `${label}：由管理对 Shift 选区打开批量重新归类`)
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
      await evaluate(`document.querySelector('.dailyscreen-workbench .ds-refresh')?.click()`) // 顶栏唯一「刷新」
      const restoredReal = await requestJson(origin, '/dailyscreen/api/candidates?limit=100', undefined, cookie)
      assert(restoredReal.body?.search === '6001' && restoredReal.body?.current?.candidateId === sampleFirst.securityId &&
        restoredReal.body?.items?.some((item) => item.candidateId === sampleFirst.securityId && item.state === 'pending'),
        `${label}：重开后恢复真实筛选、原列表与当前证券`)
      await changeCandidateMode('卡片')
      assert((await poll(async () => {
        const evidence = await currentEvidence()
        return evidence?.includes(realName) && evidence.includes('重新归类')
      }, 30_000)) === true, `${label}：重开后详情仍可读回原件与最新处理记录`)

      // —— 观察组、个股笔记、跨工作区查找与位置恢复（真实点击） ——
      const obsStamp = Date.now()
      const observationGroup = `浏览器观察组-${obsStamp}`
      const renamedGroup = `浏览器核心组-${obsStamp}`
      const secondGroup = `浏览器第二组-${obsStamp}`
      const noteBody = `浏览器笔记 ${obsStamp}\n第二行`
      const editedNote = `浏览器笔记 ${obsStamp}\n已编辑`
      const dropCommittedResponse = (name, hold = false) => evaluate(`(() => {
        const original = window.fetch
        window.__dailyscreenDroppedRequestId = null
        window.__dailyscreenOtherSelections = 0
        window.fetch = async (...args) => {
          const command = String(args[0]) === '/dailyscreen/api/execute' && args[1]?.body
            ? JSON.parse(args[1].body) : null
          if (command?.command.name === 'candidate.view') window.__dailyscreenOtherSelections++
          const response = await original.apply(window, args)
          if (command?.command.name === ${JSON.stringify(name)} && response.ok) {
            window.__dailyscreenDroppedRequestId = command.requestId
            if (${hold}) await new Promise((resolve) => { window.__releaseObservation = resolve })
            window.fetch = original
            throw new Error('已提交，响应丢失')
          }
          return response
        }
      })()`)
      const recoverObservation = async (message, retryLabel = '核对观察结果') => {
        assert((await waitForText(retryLabel, 30_000)) === true, `${label}：工作台保留待核对动作`)
        const requestId = await evaluate('window.__dailyscreenDroppedRequestId')
        assert(typeof requestId === 'string' && requestId !== '', `${label}：记录首次提交的请求身份`)
        const refreshed = await poll(() => evaluate(`(() => {
          const card = document.querySelector('section[aria-label="当前候选"]')
          const button = document.querySelector('.dailyscreen-workbench .ds-refresh')
          if (card === null || button === null || button.disabled || !button.offsetWidth) return false
          card.dataset.beforeObservationRefresh = 'true'
          button.click()
          return true
        })()`), 15_000)
        assert(refreshed === true &&
          (await poll(() => evaluate(`(() => {
            const card = document.querySelector('section[aria-label="当前候选"]')
            return card !== null && !card.hasAttribute('data-before-observation-refresh')
          })()`), 15_000)) === true, `${label}：刷新已按提交后的修订重建详情`)
        await evaluate(`(() => {
          const original = window.fetch
          window.__dailyscreenObservationRecovery = { receipts: [], commands: [] }
          window.__stopObservationTrace = () => { window.fetch = original }
          window.fetch = async (...args) => {
            const url = new URL(String(args[0]), location.origin)
            if (url.pathname === '/dailyscreen/api/receipt') {
              window.__dailyscreenObservationRecovery.receipts.push(url.searchParams.get('requestId'))
            }
            if (url.pathname === '/dailyscreen/api/execute' && args[1]?.body) {
              window.__dailyscreenObservationRecovery.commands.push(JSON.parse(args[1].body).command.name)
            }
            return original.apply(window, args)
          }
        })()`)
        try {
          const clicked = await evaluate(`(() => {
            const retryButtons = [...document.querySelectorAll('button')].filter((button) =>
              button.textContent.trim() === ${JSON.stringify(retryLabel)})
            if (retryButtons.length !== 1 || retryButtons[0].disabled) return false
            retryButtons[0].click()
            retryButtons[0].click()
            return true
          })()`)
          assert(clicked === true, `${label}：唯一核对入口可点击`)
          if (message) assert(await waitForText(message, 30_000), `${label}：显示原回执的完成提示`)
          assert((await poll(() => evaluate(`(() => {
            const refresh = document.querySelector('.dailyscreen-workbench .ds-refresh')
            return refresh !== null && !!refresh.offsetWidth && !refresh.disabled && !document.body.innerText.includes('核对观察结果')
          })()`), 15_000)) === true, `${label}：一次核对完成后工作台解锁`)
          const trace = await evaluate('window.__dailyscreenObservationRecovery')
          assert(trace?.receipts?.length === 1 && trace.receipts[0] === requestId &&
            trace.commands.length === 1 && trace.commands[0] === 'candidate.navigate',
          `${label}：页面只按原身份读回执并发送一次导航（${JSON.stringify(trace)}）`)
        } finally {
          await evaluate('window.__stopObservationTrace()')
        }
      }
      const setObsInput = (selector, value) =>
        evaluate(`(() => {
          const element = [...document.querySelectorAll(${JSON.stringify(selector)})]
            .find((el) => el.offsetParent !== null)
          if (element === undefined) return 'missing'
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
          setter.call(element, ${JSON.stringify(value)})
          element.dispatchEvent(new Event('input', { bubbles: true }))
          return element.value
        })()`)
      const clickObs = (text) =>
        evaluate(`(() => {
          const section = document.querySelector('section[aria-label="观察详情"]')
          if (section === null) return 'missing-section'
          const action = ${JSON.stringify(text)}
          if (['新增笔记', '查看全部笔记', '调整观察关系'].includes(action)) {
            [...section.querySelectorAll('[role=tab]')].find((el) => el.textContent === '观察与笔记')?.click()
          }
          if (action === '重新归类') {
            const menu = section.querySelector('.ds-stock-detail-menu')
            if (menu && !menu.open) menu.querySelector('summary')?.click()
          }
          const button = [...section.querySelectorAll('button')].find((el) => (el.innerText ?? '').trim() === ${JSON.stringify(text)})
          if (button === undefined) return 'missing'
          if (button.disabled) return 'disabled'
          button.click()
          return 'clicked'
        })()`)
      const clickObsWorkspace = (text, contains = false) =>
        evaluate(`(() => {
          const section = document.querySelector('[aria-label="观察工作区"]')
          if (section === null) return 'missing-section'
          const target = ${JSON.stringify(text)}
          const button = [...section.querySelectorAll('button')].find((el) => {
            const label = (el.innerText ?? '').trim()
            return ${contains ? 'label.includes(target)' : 'label === target'}
          })
          if (button === undefined) return 'missing'
          if (button.disabled) return 'disabled'
          button.click()
          return 'clicked'
        })()`)
      const clickObservationGroupAction = (name) => evaluate(`(() => {
        const button = [...document.querySelectorAll('.ds-observation-groups button')].find((el) =>
          el.getAttribute('aria-label') === ${JSON.stringify(`观察组操作 ${name}`)})
        if (!button || button.disabled) return false
        const before = document.querySelector('.ds-observation-grid').getBoundingClientRect().top
        button.click()
        window.__observationGroupPopoverTop = before
        return true
      })()`)
      const captureObservation = async (name) => {
        const directory = process.env.DAILYSCREEN_OBSERVATION_EVIDENCE_DIR
        if (!directory) return
        await dismissHostPrompt(evaluate)
        const screenshot = await session.send('Page.captureScreenshot', { format: 'png' }, sessionId)
        writeFileSync(path.join(directory, label + '-' + name + '.png'), Buffer.from(screenshot.result.data, 'base64'))
      }
      /** 顶栏唯一的「刷新」：回读当前可见页事实，观察页不再有自己的刷新按钮。 */
      const clickWorkbenchRefresh = () =>
        evaluate(`(() => {
          const button = document.querySelector('.dailyscreen-workbench .ds-refresh')
          if (button === null) return 'missing'
          if (button.disabled) return 'disabled'
          button.click()
          return 'clicked'
        })()`)
      /**
       * 工单 01：观察列表行点击只打开临时详情，不写观察游标；需要持久定位时
       * 显式点「定位观察对象」。返回 clicked 表示 `观察详情` 已出现。
       */
      const locateObservation = async () => {
        for (let attempt = 0; attempt < 30; attempt += 1) {
          const state = await evaluate(`(() => {
            if (document.querySelector('section[aria-label="观察详情"]') !== null) return 'ready'
            const preview = document.querySelector('section[aria-label="临时查看观察对象"]')
            if (preview === null) return 'no-preview'
            const button = [...preview.querySelectorAll('button')].find((el) => (el.innerText ?? '').trim() === '定位观察对象')
            if (button === undefined) return 'no-button'
            if (button.disabled) return 'disabled'
            button.click()
            return 'clicked'
          })()`)
          if (state === 'ready') return 'clicked'
          if (state === 'clicked') {
            const shown = await poll(() => evaluate(`document.querySelector('section[aria-label="观察详情"]') !== null`), 5_000)
            if (shown === true) return 'clicked'
            continue
          }
          if (state === 'no-preview') {
            const shown = await poll(() => evaluate(`
              document.querySelector('section[aria-label="观察详情"], section[aria-label="临时查看观察对象"]') !== null
            `), 3_000)
            if (shown === true) continue
            if (attempt < 3 && await observationRow() === 'clicked') continue
            return 'no-preview'
          }
          await new Promise((resolve) => setTimeout(resolve, 300))
        }
        return 'timeout'
      }
      const clickObsRetry = async (text) => {
        let result = 'missing'
        for (let attempt = 0; attempt < 20; attempt += 1) {
          result = await clickObs(text)
          if (result === 'clicked') return result
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
        return result
      }
      const workspaceVisible = (label) =>
        evaluate(`(() => {
          const element = document.querySelector(${JSON.stringify(`[aria-label="${label}"]`)})
          return element !== null && element.offsetParent !== null
        })()`)
      const setObsTextArea = (selector, value) =>
        evaluate(`(() => {
          const element = document.querySelector(${JSON.stringify(selector)})
          if (element === null) return 'missing'
          const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
          setter.call(element, ${JSON.stringify(value)})
          element.dispatchEvent(new Event('input', { bubbles: true }))
          return element.value
        })()`)
      const setGroupInDialog = (name, checked) =>
        evaluate(`(() => {
          const dialog = document.querySelector('[role=dialog]')
          if (dialog === null) return 'missing-dialog'
          const label = [...dialog.querySelectorAll('label')].find((el) => (el.innerText ?? '').includes(${JSON.stringify(name)}))
          if (label === undefined) return 'missing-group'
          const box = label.querySelector('input[type=checkbox]')
          if (box === null) return 'missing-box'
          if (box.checked !== ${checked ? 'true' : 'false'}) box.click()
          return 'set'
        })()`)
      const closeTopDialog = () =>
        evaluate(`(() => {
          const labels = ['新增笔记', '全部笔记', '放弃未保存的修改', '删除笔记', '加入观察', '移出观察', '调整观察关系', '确认批量处理', '删除观察组']
          const dialog = [...document.querySelectorAll('[role=dialog]')].filter((el) => labels.includes(el.getAttribute('aria-label'))).at(-1)
          if (dialog === undefined) return 'missing'
          const button = [...dialog.querySelectorAll('button')].find((el) => (el.getAttribute('aria-label') ?? '') === '关闭笔记' || (el.innerText ?? '').trim() === '关闭')
          if (button === undefined) return 'missing-button'
          if (button.disabled) return 'disabled'
          button.click()
          return 'clicked'
        })()`)
      const closeTopDialogRetry = async () => {
        for (let attempt = 0; attempt < 20; attempt += 1) {
          const result = await closeTopDialog()
          if (result === 'clicked') {
            const gone = await poll(() => evaluate(`(() => {
              const labels = ['新增笔记', '全部笔记', '放弃未保存的修改', '删除笔记', '加入观察', '移出观察', '调整观察关系', '确认批量处理', '删除观察组']
              return ![...document.querySelectorAll('[role=dialog]')].some((el) => labels.includes(el.getAttribute('aria-label')))
            })()`), 1_000)
            if (gone) return true
          }
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
        return false
      }
      const clickDialog = (text) =>
        evaluate(`(() => {
          const labels = ['新增笔记', '全部笔记', '放弃未保存的修改', '删除笔记', '加入观察', '移出观察', '调整观察关系', '确认批量处理', '删除观察组']
          const dialog = [...document.querySelectorAll('[role=dialog]')].filter((el) => labels.includes(el.getAttribute('aria-label'))).at(-1)
          if (dialog === undefined) return 'missing-dialog'
          const button = [...dialog.querySelectorAll('button')].find((el) => (el.innerText ?? '').trim() === ${JSON.stringify(text)})
          if (button === undefined) return 'missing'
          if (button.disabled) return 'disabled'
          button.click()
          return 'clicked'
        })()`)

      assert((await clickExact('自选观察')) === 'clicked', `${label}：切到观察工作区`)
      assert((await poll(() => evaluate("document.querySelector('section[aria-label=\\\"观察工作区\\\"]') !== null || document.querySelector('div[aria-label=\\\"观察工作区\\\"]') !== null"), 30_000)) === true,
        `${label}：观察工作区加载`)
      assert((await poll(async () => (await clickObsWorkspace('新建观察组')) === 'clicked', 15_000)) === true, `${label}：展开新建观察组`)
      assert((await setObsInput('input[aria-label="新观察组名称"]', observationGroup)) === observationGroup,
        `${label}：可以输入新观察组名称`)
      assert((await clickObsWorkspace('创建')) === 'clicked', `${label}：创建观察组`)
      assert((await poll(() => evaluate(`document.body.innerText.includes(${JSON.stringify(observationGroup)})`), 30_000)) === true,
        `${label}：新观察组出现在组列表`)
      assert((await poll(async () => (await clickObsWorkspace('新建观察组')) === 'clicked', 15_000)) === true, `${label}：展开第二个观察组的新建表单`)
      assert((await setObsInput('input[aria-label="新观察组名称"]', secondGroup)) === secondGroup,
        `${label}：可以输入第二个观察组名称`)
      assert((await clickObsWorkspace('创建')) === 'clicked' && (await poll(() => evaluate(`document.body.innerText.includes(${JSON.stringify(secondGroup)})`), 30_000)) === true,
        `${label}：第二个观察组出现在组列表`)
      assert((await poll(() => clickObservationGroupAction(observationGroup), 15_000)) === true, `${label}：展开观察组操作`)
      assert((await poll(() => evaluate(`document.querySelector('.ds-observation-group-actions:popover-open') !== null
        && document.querySelector('.ds-observation-grid').getBoundingClientRect().top === window.__observationGroupPopoverTop`), 5_000)) === true,
      `${label}：观察组浮层开启时成员表与详情位置不变`)
      await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId)
      await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId)
      assert(await poll(() => evaluate(`document.querySelector('.ds-observation-group-actions:popover-open') === null
        && document.activeElement?.getAttribute('aria-label') === ${JSON.stringify(`观察组操作 ${observationGroup}`)}`), 5_000),
      `${label}：Esc 关闭组浮层并把焦点还给组操作按钮`)
      await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, sessionId)
      await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, sessionId)
      const menuReopened = await poll(() => evaluate("document.querySelector('.ds-observation-group-actions:popover-open') !== null"), 5_000)
      assert(menuReopened, `${label}：键盘可以重新打开组浮层`)
      if (!menuReopened) await clickObservationGroupAction(observationGroup)
      assert((await evaluate(`(() => {
        const button = [...document.querySelectorAll('button')].find((el) => (el.getAttribute('aria-label') ?? '') === ${JSON.stringify(`重命名 ${observationGroup}`)})
        if (button === undefined) return 'missing'
        button.click()
        return 'clicked'
      })()`)) === 'clicked', `${label}：观察组可以进入改名`)
      assert((await poll(() => evaluate(`document.querySelector(${JSON.stringify(`input[aria-label="重命名观察组 ${observationGroup}"]`)}) !== null`), 30_000)) === true,
        `${label}：改名输入框出现`)
      assert((await setObsInput(`input[aria-label="重命名观察组 ${observationGroup}"]`, renamedGroup)) === renamedGroup,
        `${label}：改名输入框可编辑`)
      assert((await clickExact('保存组名')) === 'clicked', `${label}：保存观察组名称`)
      assert((await poll(() => evaluate(`document.body.innerText.includes(${JSON.stringify(renamedGroup)})`), 30_000)) === true,
        `${label}：组列表读回新名称`)

      assert((await clickExact('候选归类')) === 'clicked', `${label}：从观察切回候选归类`)
      await setCandidateSearch('6001')
      assert((await submitCandidateSearch()) === 'clicked', `${label}：观察前按代码查找候选`)
      assert((await poll(() => evaluate(`document.querySelector(${JSON.stringify('[data-candidate-id="' + sampleFirst.securityId + '"]')}) !== null`), 30_000)) === true,
        `${label}：观察前候选 ${sampleFirstCode} 出现在列表（${String(await evaluate('document.body.innerText')).slice(0, 400)}）`)
      await selectRow(sampleFirst.securityId)
      assert((await poll(async () => (await currentCard())?.includes(sampleFirstCode) ?? false, 30_000)) === true,
        `${label}：观察前候选卡显示 ${sampleFirstCode}（${await currentCard()}）`)
      assert((await poll(() => currentActionReady('加入观察'), 30_000)) === true,
        `${label}：未处理候选显示「加入观察」（${await currentCard()}）`)
      const addObservation = await clickExact('加入观察')
      assert(addObservation === 'clicked', `${label}：候选详情可以打开加入观察（${addObservation}）`)
      assert((await poll(() => evaluate("document.querySelector('[role=dialog][aria-label=\\\"加入观察\\\"]') !== null"), 30_000)) === true,
        `${label}：加入观察对话框打开`)
      assert((await poll(() => evaluate(`document.querySelector('[role=dialog][aria-label="加入观察"]')?.innerText.includes(${JSON.stringify(renamedGroup)}) ?? false`), 30_000)) === true,
        `${label}：加入观察对话框读到可用观察组`)
      const cancelObservation = await evaluate(`(() => {
        const dialog = document.querySelector('[role=dialog][aria-label="加入观察"]')
        if (dialog === null) return 'missing'
        const button = [...dialog.querySelectorAll('button')].find((el) => (el.innerText ?? '').trim() === '取消')
        if (button === undefined) return 'no-cancel'
        if (button.disabled) return 'disabled'
        button.click()
        return 'clicked'
      })()`)
      assert(cancelObservation === 'clicked', `${label}：加入观察对话框可取消（${cancelObservation}）`)
      assert((await poll(() => evaluate("document.querySelector('.dailyscreen-workbench .ds-nav') !== null && document.body.innerText.includes('候选归类')"), 15_000)) === true,
        `${label}：取消加入观察后工作台仍在`)
      assert((await clickExact('加入观察')) === 'clicked', `${label}：取消后可再次打开加入观察`)
      assert((await poll(() => evaluate(`document.querySelector('[role=dialog][aria-label="加入观察"]')?.innerText.includes(${JSON.stringify(renamedGroup)}) ?? false`), 30_000)) === true,
        `${label}：再次打开后仍读到可用观察组`)
      assert((await setGroupInDialog('默认观察组', false)) === 'set', `${label}：不把候选加入默认组`)
      assert((await setGroupInDialog(renamedGroup, true)) === 'set', `${label}：勾选观察组 ${renamedGroup}`)
      const observationStart = (await requestJson(origin, '/dailyscreen/api/candidates?limit=1', undefined, cookie)).body
      await dropCommittedResponse('observation.observe')
      assert((await clickExact('确认并完成归类')) === 'clicked', `${label}：确认加入观察并完成归类`)
      assert((await poll(async () => (await httpCandidate(sampleFirst)).state === 'observed', 30_000)) === true,
        `${label}：正式详情读回 observed 与观察组`)
      await recoverObservation('已加入或保留观察')
      const observeNotice = '.ds-candidate-feedback[data-tone="info"] [role="status"]'
      assert(await evaluate(`document.querySelector('${observeNotice}')?.innerText.includes('已加入或保留观察')`),
        `${label}：加入观察后显示普通提示`)
      assert(await poll(() => evaluate(`!document.querySelector('${observeNotice}')`), 6_000),
        `${label}：加入观察提示自动消失`)
      assert((await poll(async () => {
        const current = (await requestJson(origin, '/dailyscreen/api/candidates?limit=1', undefined, cookie)).body
        return current.navigationRevision === observationStart.navigationRevision + 1 &&
          (current.ended || current.current?.candidateId !== sampleFirst.securityId)
      }, 30_000)) === true, `${label}：按原回执完成观察归类后只前进一步`)

      await setObsInput('input[aria-label="查找已导入证券"]', sampleFirstCode)
      await evaluate("document.querySelector('button[aria-label=\"查找证券\"]')?.click()")
      assert((await poll(async () => (await clickExact('打开候选')) === 'clicked', 15_000)) === true &&
        (await poll(() => currentActionReady('移出观察'), 15_000)) === true,
      `${label}：已观察候选无需重新归类即可打开移出观察`)

      // 跳过已提交但响应丢失：刷新会按新修订重建详情，待核对的原请求必须留在工作台。
      assert(await reopenFromManage(), `${label}：跳过前从管理把已观察候选重新归类`)
      assert((await poll(async () => (await httpCandidate(sampleFirst)).state === 'pending', 30_000)) === true,
        `${label}：候选回到待归类且保留观察关系`)
      assert((await poll(() => currentActionReady('跳过'), 15_000)) === true, `${label}：待归类候选可跳过`)
      const keptGroups = (await httpCandidate(sampleFirst)).groupIds
      await dropCommittedResponse('candidate.act', true)
      assert((await clickExact('跳过')) === 'clicked', `${label}：提交跳过并丢弃已提交响应`)
      assert((await poll(async () => {
        const detail = await httpCandidate(sampleFirst)
        return detail.state === 'observed' && JSON.stringify(detail.groupIds) === JSON.stringify(keptGroups)
      }, 30_000)) === true, `${label}：跳过已观察股票按保留观察完成归类`)
      try {
        assert((await poll(() => evaluate("typeof window.__releaseObservation === 'function'"), 15_000)) === true,
          `${label}：已提交的跳过响应仍在等待返回`)
        assert((await clickRow(sampleNext.securityId)) === 'disabled' &&
          (await evaluate('window.__dailyscreenOtherSelections')) === 0 &&
          (await currentCard())?.includes(sampleFirstCode),
        `${label}：在途观察动作阻止另一只证券发出选股命令`)
      } finally {
        await evaluate('window.__releaseObservation()')
      }
      await recoverObservation('跳过已保存', '用原请求重试')

      await selectRow(sampleFirst.securityId)
      assert((await poll(() => currentActionReady('移出观察'), 15_000)) === true,
        `${label}：重新点选已跳过的观察候选`)
      assert((await clickExact('移出观察')) === 'clicked', `${label}：打开移出观察确认`)
      const cancelledLeave = await poll(async () => (await clickDialog('取消')) === 'clicked', 5_000)
      const afterCancel = await httpCandidate(sampleFirst)
      assert(cancelledLeave && afterCancel.state === 'observed' && keptGroups.length > 0 &&
        JSON.stringify(afterCancel.groupIds) === JSON.stringify(keptGroups),
        `${label}：取消移出后仍在原观察组（${cancelledLeave}，${afterCancel.state}）`)
      assert((await clickExact('移出观察')) === 'clicked', `${label}：取消后可再次移出观察`)
      await dropCommittedResponse('observation.leave')
      assert((await poll(async () => (await clickDialog('确认移出')) === 'clicked', 15_000)) === true &&
        (await poll(async () => (await httpCandidate(sampleFirst)).state === 'dismissed', 30_000)) === true,
      `${label}：移出已落库且丢弃响应`)
      await recoverObservation('已移出全部观察组')
      // 恢复成后续观察/笔记核对需要的已观察状态；这是测试准备，不是新的界面断言。
      let restoredSkip = await httpCandidate(sampleFirst)
      if (!['pending', 'later'].includes(restoredSkip.state)) {
        const reopen = await httpAct('reclassify', sampleFirst, restoredSkip.revision, 'skip-restore')
        assert(reopen.body?.result?.succeeded === 1, `${label}：跳过核对后把候选重新归类，供后续观察流程使用`)
        restoredSkip = await httpCandidate(sampleFirst)
      }
      const restoreGroup = (await allObservationGroups()).find((group) => group.name === renamedGroup)
      const reobserved = await requestJson(origin, '/dailyscreen/api/execute', {
        method: 'POST',
        body: JSON.stringify({
          requestId: `browser-skip-restore-${Date.now()}`,
          command: {
            name: 'observation.observe',
            input: {
              candidateId: sampleFirst.securityId,
              groupIds: [restoreGroup.groupId],
              expectedRevision: restoredSkip.revision,
              expectedGroups: [{ groupId: restoreGroup.groupId, revision: restoreGroup.revision }],
            },
          },
        }),
      }, cookie)
      assert(reobserved.status === 200 && reobserved.body?.result?.state === 'observed',
        `${label}：跳过核对后恢复已观察状态，供后续流程使用`)

      assert((await clickExact('自选观察')) === 'clicked', `${label}：处理完成后切到观察工作区`)
      assert((await poll(() => evaluate(`document.querySelector(${JSON.stringify('[data-security-id="' + sampleFirst.securityId + '"]')}) !== null`), 30_000)) === true,
        `${label}：按证券去重的观察列表包含 ${sampleFirstCode}`)
      const observationRow = () => evaluate(`(() => {
        const row = document.querySelector(${JSON.stringify('[data-security-id="' + sampleFirst.securityId + '"]')})
        if (row === null) return 'missing'
        row.click()
        return 'clicked'
      })()`)
      /**
       * 点观察行直到出现任一种详情（临时或当前）。工作区在写入/刷新期间会忽略
       * 行点击，就地重试比假设一次成功可靠。
       */
      const openObservationRow = async () => {
        for (let attempt = 0; attempt < 20; attempt += 1) {
          const clicked = await observationRow()
          if (clicked !== 'clicked') return clicked
          const shown = await poll(() => evaluate(`document.querySelector('section[aria-label="临时查看观察对象"]') !== null || document.querySelector('section[aria-label="观察详情"]') !== null`), 3_000)
          if (shown === true) return 'clicked'
          await new Promise((resolve) => setTimeout(resolve, 300))
        }
        return 'no-detail'
      }
      const observationPositionBefore = (await requestJson(origin, '/dailyscreen/api/observation', undefined, cookie)).body?.state?.currentSecurityId ?? null
      assert((await openObservationRow()) === 'clicked', `${label}：点选观察股票打开详情`)
      const previewShown = await evaluate("document.querySelector('section[aria-label=\\\"临时查看观察对象\\\"]') !== null")
      if (observationPositionBefore === sampleFirst.securityId) {
        assert(previewShown !== true, `${label}：已定位证券直接显示当前详情（不进入临时态）`)
      } else {
        assert(previewShown === true, `${label}：观察列表打开临时详情（不写观察游标）`)
      }
      assert((await requestJson(origin, '/dailyscreen/api/observation', undefined, cookie)).body?.state?.currentSecurityId === observationPositionBefore,
        `${label}：临时查看没有改变 Core 保存的观察位置`)
      const located = await locateObservation()
      assert(located === 'clicked', `${label}：显式定位观察对象后显示观察详情（${located}）`)
      if (located !== 'clicked') throw new Error('观察详情未就绪，后续笔记核对缺少入口')
      assert((await clickObs('新增笔记')) === 'clicked', `${label}：观察详情可以快捷新增笔记`)
      assert((await poll(() => evaluate("document.querySelector('[role=dialog][aria-label=\\\"新增笔记\\\"]') !== null"), 30_000)) === true,
        `${label}：新增笔记对话框打开`)
      assert((await setObsTextArea('textarea[aria-label="笔记内容"]', noteBody)) === noteBody,
        `${label}：笔记正文可输入多行`)
      const beforeNoteSave = await httpCandidate(sampleFirst)
      await dropCommittedResponse('note.create')
      await evaluate(`(() => {
        const area = document.querySelector('textarea[aria-label="笔记内容"]')
        area?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))
      })()`)
      assert((await poll(async () => (await httpCandidate(sampleFirst)).notes?.[0]?.body === noteBody, 30_000)) === true,
        `${label}：Ctrl+Enter 保存后候选详情读回同一条笔记`)
      assert((await waitForText('用原请求核对保存结果', 30_000)) === true &&
        (await clickDialog('保存笔记')) === 'disabled' &&
        (await clickDialog('用原请求核对保存结果')) === 'clicked',
      `${label}：笔记响应丢失后保留原请求并禁用再次保存`)
      assert((await poll(() => evaluate("document.querySelector('[role=dialog][aria-label=\\\"新增笔记\\\"]') === null"), 30_000)) === true,
        `${label}：保存后新增笔记对话框关闭`)
      assert((await httpCandidate(sampleFirst)).noteTotal === beforeNoteSave.noteTotal + 1,
        `${label}：核对原回执后只新增一条笔记`)
      assert((await poll(() => evaluate("document.querySelector('section[aria-label=\\\"观察详情\\\"]') !== null"), 30_000)) === true,
        `${label}：保存后观察详情完成刷新`)
      assert((await clickObsRetry('查看全部笔记')) === 'clicked', `${label}：可以打开全部笔记`)
      assert((await poll(() => evaluate("document.querySelector('[role=dialog][aria-label=\\\"全部笔记\\\"]') !== null"), 30_000)) === true,
        `${label}：全部笔记面板打开`)
      assert((await clickDialog('编辑这条笔记')) === 'clicked', `${label}：可以编辑已有笔记`)
      assert((await setObsTextArea('textarea[aria-label="笔记内容"]', editedNote)) === editedNote,
        `${label}：编辑区保留原正文并可修改`)
      assert((await clickDialog('保存修改')) === 'clicked', `${label}：保存笔记修改`)
      assert((await poll(async () => (await httpCandidate(sampleFirst)).notes?.[0]?.body === editedNote, 30_000)) === true,
        `${label}：编辑后的正文由正式详情读回`)
      assert((await poll(() => evaluate("document.querySelector('[role=dialog][aria-label=\\\"全部笔记\\\"]') !== null"), 30_000)) === true,
        `${label}：保存修改后全部笔记面板仍打开`)
      assert((await closeTopDialogRetry()) === true, `${label}：关闭全部笔记面板`)

      // 关闭未保存编辑：继续编辑保留草稿，放弃才关闭。
      assert((await clickObs('新增笔记')) === 'clicked', `${label}：再次打开新增笔记`)
      assert((await poll(() => evaluate("document.querySelector('[role=dialog][aria-label=\\\"新增笔记\\\"]') !== null"), 30_000)) === true,
        `${label}：新增笔记对话框再次打开`)
      await setObsTextArea('textarea[aria-label="笔记内容"]', '尚未保存的草稿')
      assert((await clickDialog('关闭')) === 'clicked', `${label}：关闭未保存的编辑`)
      assert((await waitForText('放弃未保存的修改？', 30_000)) === true, `${label}：关闭未保存编辑时要求确认`)
      assert((await clickDialog('继续编辑')) === 'clicked', `${label}：选择继续编辑`)
      assert((await evaluate("document.querySelector('textarea[aria-label=\\\"笔记内容\\\"]')?.value")) === '尚未保存的草稿',
        `${label}：继续编辑保留未保存草稿`)
      assert((await clickDialog('关闭')) === 'clicked', `${label}：再次关闭未保存的编辑`)
      assert((await waitForText('放弃未保存的修改？', 30_000)) === true, `${label}：再次要求确认`)
      assert((await clickDialog('放弃草稿')) === 'clicked', `${label}：放弃草稿后关闭编辑器`)
      assert((await poll(() => evaluate("document.querySelector('textarea[aria-label=\\\"笔记内容\\\"]') === null"), 30_000)) === true,
        `${label}：放弃后编辑器关闭`)

      // 编辑冲突：另一入口先改正文，旧版本保存被拒绝且输入仍保留。
      assert((await clickObs('查看全部笔记')) === 'clicked', `${label}：重新打开全部笔记以制造编辑冲突`)
      assert((await poll(() => evaluate("document.querySelector('[role=dialog][aria-label=\\\"全部笔记\\\"]') !== null"), 30_000)) === true,
        `${label}：全部笔记面板再次打开`)
      await clickDialog('编辑这条笔记')
      await setObsTextArea('textarea[aria-label="笔记内容"]', '冲突前的本地草稿')
      const beforeConflict = await httpCandidate(sampleFirst)
      const externalNote = await requestJson(origin, '/dailyscreen/api/execute', {
        method: 'POST',
        body: JSON.stringify({
          requestId: `browser-note-conflict-${Date.now()}`,
          command: {
            name: 'note.update',
            input: {
              noteId: beforeConflict.notes[0].noteId,
              body: '另一入口写入的正文',
              expectedRevision: beforeConflict.notes[0].revision,
            },
          },
        }),
      }, cookie)
      assert(externalNote.status === 200, `${label}：另一入口先修改同一条笔记`)
      assert((await clickDialog('保存修改')) === 'clicked', `${label}：用旧版本保存编辑`)
      assert((await waitForText('笔记已在其他入口修改', 30_000)) === true, `${label}：过期笔记版本被 Core 拒绝`)
      assert((await evaluate("document.querySelector('textarea[aria-label=\\\"笔记内容\\\"]')?.value")) === '冲突前的本地草稿',
        `${label}：冲突后本地输入仍保留`)
      await clickDialog('取消编辑')
      if ((await evaluate("document.body.innerText.includes('放弃未保存的修改？')"))) await clickDialog('放弃草稿')
      assert((await closeTopDialogRetry()) === true, `${label}：冲突处理后关闭全部笔记面板`)

      // 展开个股后从顶部切到空组，再从全局查找跨组打开该股。
      await setViewport(1000, 900)
      assert((await clickObsRetry('展开详情')) === 'clicked', `${label}：中宽工作台可展开观察详情`)
      const emptyGroupId = (await allObservationGroups())?.find((group) => group.name === secondGroup)?.groupId
      assert(typeof emptyGroupId === 'string', `${label}：展开时工具栏保留空组入口`)
      assert((await clickObsWorkspace(secondGroup, true)) === 'clicked', `${label}：展开后切到不包含目标股票的观察组`)
      const crossGroupView = await poll(async () => {
        const view = (await requestJson(origin, '/dailyscreen/api/observation', undefined, cookie)).body
        return view?.state?.groupId === emptyGroupId && view.state.currentSecurityId === null && view.filteredTotal === 0 ? view : null
      }, 15_000)
      assert(crossGroupView !== null, `${label}：工作区已保存空组筛选`)
      assert((await poll(() => evaluate(`document.querySelector('[data-observation-list]')?.innerText.includes('这个组还没有证券')`), 15_000)) === true,
        `${label}：展开时切到空组后自动回到股票表`)
      // 跨组查找：先等窄面板重排稳定，再在浮层里查找并打开。
      await setViewport(620, 900)
      assert(await openWorkbenchSearch(), `${label}：工作台提供按名称或代码查找入口`)
      assert(await typeWorkbenchSearch(sampleFirstCode),
        `${label}：工作台查找框可输入代码`)
      assert(await submitWorkbenchSearch(), `${label}：执行工作台级查找`)
      assert((await poll(() => evaluate("document.querySelector('section[aria-label=\\\"证券查找结果\\\"]') !== null"), 30_000)) === true,
        `${label}：查找结果显示已导入证券`)
      assert((await clickExact('打开观察')) === 'clicked', `${label}：从查找结果打开观察详情`)
      assert((await poll(() => evaluate(`document.querySelector('section[aria-label="观察详情"]')?.innerText.includes(${JSON.stringify(sampleFirstCode)}) &&
        document.body.innerText.includes('返回观察列表')`), 30_000)) === true,
        `${label}：窄面板从查找直接定位观察详情`)
      const crossGroupResult = (await requestJson(origin, '/dailyscreen/api/observation', undefined, cookie)).body
      assert(crossGroupResult.state.groupId === crossGroupView?.state.groupId &&
        crossGroupResult.state.sort === crossGroupView?.state.sort && !crossGroupResult.inFilter &&
        crossGroupResult.state.currentSecurityId === sampleFirst.securityId,
      `${label}：跨组定位保留筛选与排序`)
      await setViewport(1600, 900)
      assert((await poll(() => evaluate("document.querySelector('[data-observation-list]') !== null"), 15_000)) === true,
        `${label}：恢复宽面板列表`)
      assert((await clickObsWorkspace('全部观察证券', true)) === 'clicked', `${label}：恢复汇总视图`)

      const editGroups = await clickObsRetry('调整观察关系')
      assert(editGroups === 'clicked', `${label}：观察详情可以调整多组归属（${editGroups}）`)
      if (editGroups !== 'clicked') throw new Error(`${label}：观察详情尚未恢复可操作`)
      assert((await poll(() => evaluate("document.querySelector('[role=dialog][aria-label=\\\"调整观察关系\\\"]') !== null"), 30_000)) === true,
        `${label}：调整观察关系对话框打开`)
      assert((await poll(() => evaluate(`document.querySelector('[role=dialog][aria-label="调整观察关系"]')?.innerText.includes(${JSON.stringify(secondGroup)}) ?? false`), 30_000)) === true,
        `${label}：调整观察关系对话框读到第二个组`)
      assert((await setGroupInDialog('默认观察组', false)) === 'set', `${label}：调整关系时不保留默认组`)
      assert((await setGroupInDialog(secondGroup, true)) === 'set', `${label}：勾选第二个组`)
      const saveRelationReady = await poll(() => evaluate(`(() => {
        const labels = ['调整观察关系']
        const dialog = [...document.querySelectorAll('[role=dialog]')].filter((el) => labels.includes(el.getAttribute('aria-label'))).at(-1)
        const button = dialog === undefined ? undefined : [...dialog.querySelectorAll('button')].find((el) => (el.innerText ?? '').trim() === '保存观察关系')
        return button !== undefined && !button.disabled
      })()`), 15_000)
      assert(saveRelationReady === true, `${label}：保存观察关系恢复可点`)
      assert((await clickExact('保存观察关系')) === 'clicked', `${label}：保存多组归属`)
      assert((await poll(async () => ((await httpCandidate(sampleFirst)).groupIds ?? []).length === 2, 30_000)) === true,
        `${label}：正式详情读回两个观察组`)
      assert((await poll(async () => (await httpCandidate(sampleFirst)).state === 'observed', 30_000)) === true,
        `${label}：调整观察关系没有改变候选处理状态`)

      await setViewport(1600, 900)
      const memberSelector = JSON.stringify(`[data-security-id="${sampleFirst.securityId}"]`)
      const targetGroupTag = `(() => {
        const row = document.querySelector(${memberSelector})?.closest('tr')
        return [...(row?.querySelectorAll('.ds-observation-tags button:enabled') ?? [])]
          .find((button) => button.offsetWidth > 0 && button.textContent.trim() === ${JSON.stringify(secondGroup)})
      })()`
      assert(await poll(() => evaluate(`${targetGroupTag} !== undefined`), 15_000), `${label}：成员表显示可点选的组标签`)
      await dropCommittedResponse('observation.update')
      await evaluate(`${targetGroupTag}?.click()`)
      assert(await waitForText('核对观察位置回执', 30_000), `${label}：点击组标签提交后可核对丢失的回执`)
      assert((await clickObsWorkspace('核对观察位置回执')) === 'clicked', `${label}：恢复标签跳转`)
      assert(await poll(() => evaluate(`document.querySelector('.ds-observation-groups button[aria-current=true]')
        ?.textContent.includes(${JSON.stringify(secondGroup)}) && document.querySelector(${memberSelector})?.getAttribute('aria-current') === 'true'`),
      15_000), `${label}：组标签跳转后选中该组及对应股票`)
      assert(await evaluate(`(() => {
        const basis = document.querySelector(${memberSelector})?.closest('tr')?.querySelector('.ds-member-performance')
        basis?.click()
        return basis !== undefined && basis !== null
      })()`), `${label}：可点开观察至今表现的依据`)
      assert(await poll(() => evaluate(`(() => {
        const dialog = document.querySelector('dialog.ds-observation-dialog[open]')
        return ['加入观察日', '起算收盘价', '最新收盘价', '累计涨跌幅'].every((item) => dialog?.innerText.includes(item))
      })()`), 5_000), `${label}：显示加入观察日与两端收盘价依据`)
      assert((await clickExact('关闭')) === 'clicked', `${label}：可关闭计算依据`)

      // 同名入口对已处理股票提交重新归类，对待归类股票直接定位。
      await dropCommittedResponse('candidate.act')
      assert((await clickObs('重新归类')) === 'clicked', `${label}：观察详情可以重新归类`)
      assert((await poll(async () => (await httpCandidate(sampleFirst)).state === 'pending', 30_000)) === true,
        `${label}：重新归类把候选送回待归类并保留观察组`)
      assert((await waitForText('用原请求核对归类结果', 30_000)) === true, `${label}：重新归类已提交但响应丢失`)
      const clearObservation = await requestJson(origin, '/dailyscreen/api/execute', {
        method: 'POST',
        body: JSON.stringify({
          requestId: `browser-observation-other-${obsStamp}`,
          command: { name: 'observation.update', input: { currentSecurityId: null } },
        }),
      }, cookie)
      assert(clearObservation.status === 200 && (await clickWorkbenchRefresh()) === 'clicked' &&
        (await poll(() => evaluate("document.querySelector('section[aria-label=\"没有观察详情\"]') !== null"), 15_000)) === true,
      `${label}：核对前刷新到其他入口保存的空位置`)
      assert((await clickObsWorkspace('用原请求核对归类结果')) === 'clicked', `${label}：按原身份核对重新归类`)
      assert((await poll(() => workspaceVisible('候选工具栏'), 30_000)) === true,
        `${label}：重新归类后切到候选工作区`)
      assert((await poll(async () => (await currentCard())?.includes(sampleFirstCode), 30_000)) === true,
        `${label}：原请求核对后打开原证券`)
      assert((await clickExact('自选观察')) === 'clicked', `${label}：再次切到观察工作区`)
      assert((await poll(() => workspaceVisible('观察工作区'), 30_000)) === true,
        `${label}：观察工作区成为可见页签`)
      assert((await openObservationRow()) === 'clicked', `${label}：重新选中观察股票`)
      const locatedAgain = await locateObservation()
      assert(locatedAgain === 'clicked', `${label}：显式定位后观察详情显示在观察页（${locatedAgain}）`)
      assert((await clickObs('重新归类')) === 'clicked', `${label}：从待归类股票的观察详情直接进入候选归类`)
      assert((await poll(() => workspaceVisible('候选工具栏'), 30_000)) === true,
        `${label}：重新归类入口显式定位待归类证券`)

      // 删除一个组：其他组、笔记、来源与处理记录仍可读回。
      assert((await clickExact('自选观察')) === 'clicked', `${label}：删除组前回到观察工作区`)
      assert((await poll(() => clickObservationGroupAction(secondGroup), 15_000)) === true, `${label}：从顶部展开待删除组的操作`)
      const deleteReady = await poll(() => evaluate(`(() => {
        const button = [...document.querySelectorAll('button')].find((el) => (el.getAttribute('aria-label') ?? '') === ${JSON.stringify(`删除 ${secondGroup}`)})
        return button !== undefined && !button.disabled
      })()`), 30_000)
      assert(deleteReady === true, `${label}：观察组删除入口恢复可点`)
      const deleteSecond = () => evaluate(`(() => {
        const button = [...document.querySelectorAll('button')].find((el) => (el.getAttribute('aria-label') ?? '') === ${JSON.stringify(`删除 ${secondGroup}`)})
        if (button === undefined) return 'missing'
        if (button.disabled) return 'disabled'
        button.click()
        return 'clicked'
      })()`)
      assert((await deleteSecond()) === 'clicked', `${label}：删除第二个观察组`)
      assert((await waitForText('将移除此组的 1 条成员关系', 30_000)) === true, `${label}：删除确认显示将移除的成员关系数`)
      assert((await clickExact('取消')) === 'clicked' && (await httpCandidate(sampleFirst)).groupIds.length === 2,
        `${label}：取消删除后两个组的关系仍可读回`)
      assert(await poll(() => clickObservationGroupAction(secondGroup), 5_000) && (await deleteSecond()) === 'clicked',
        `${label}：取消后可重新打开删除确认`)
      assert((await clickExact('删除这个组')) === 'clicked', `${label}：确认删除观察组`)
      assert((await poll(async () => ((await httpCandidate(sampleFirst)).groupIds ?? []).length === 1, 30_000)) === true,
        `${label}：删除组后仅移除该组关系`)
      const afterDeleteNote = await httpCandidate(sampleFirst)
      assert(
        afterDeleteNote.state === 'pending' && (afterDeleteNote.notes?.length ?? 0) >= 1 &&
          afterDeleteNote.sources?.length > 0 && afterDeleteNote.history?.length > 0,
        `${label}：删除组后其他关系、笔记、来源与处理记录仍可读回`,
      )

      // 观察组、排序与当前证券由显式操作保存，worker 重开后恢复。
      const groupReady = await poll(() => evaluate(`(() => {
        const section = document.querySelector('[aria-label="观察工作区"]')
        const button = section === null ? undefined : [...section.querySelectorAll('button')].find((el) => (el.innerText ?? '').includes(${JSON.stringify(renamedGroup)}))
        return button !== undefined && !button.disabled
      })()`), 15_000)
      assert(groupReady === true, `${label}：单组视图入口恢复可点`)
      assert((await clickObsWorkspace(renamedGroup, true)) === 'clicked', `${label}：切到单组视图`)
      const observationSplit = () => evaluate(`(() => {
        const groups = document.querySelector('.ds-observation-groups')
        const grid = document.querySelector('[data-observation-layout="split"]')
        const activeGroup = groups?.querySelector('button[aria-current="true"]')
        const list = grid?.querySelector('[data-observation-list]')
        if (!activeGroup?.innerText.includes(${JSON.stringify(renamedGroup)}) || grid?.children.length !== 2 || !list) return false
        const [stocks, detail] = [...grid.children].map((panel) => panel.getBoundingClientRect())
        const top = groups.getBoundingClientRect()
        return top.bottom <= stocks.top && top.bottom <= detail.top && top.right >= detail.right - 1
          && stocks.top === detail.top && stocks.right <= detail.left
          && Math.abs(stocks.width / (stocks.width + detail.width) - .5) < .015
          && list.scrollWidth <= list.clientWidth + 1
      })()`)
      await setViewport(1440, 900)
      assert((await poll(observationSplit, 15_000)) === true, `${label}：宽屏顶部观察组横栏，下方股票与详情并排`)
      await captureObservation('观察双栏-1440')
      // 1:1 双栏还需给成员栏留出宽表所需的容器宽度，宿主侧栏也占一部分视口。
      await setViewport(1920, 900)
      assert((await poll(() => evaluate(`(() => {
        const table = document.querySelector('.ds-observation-members')
        const headers = [...(table?.querySelectorAll('th') ?? [])].filter((th) => th.offsetWidth > 0)
        const detail = document.querySelector('[aria-label="证券详情栏"]')
        return headers.length === 6 && !table.innerText.includes('行情日') &&
          detail.querySelectorAll('[role=tab]').length === 3 &&
          detail.querySelector('[role=tab][aria-selected=true]')?.textContent === '行情'
      })()`), 15_000)) === true, `${label}：宽屏显示六列成员表和默认行情页签`)
      await captureObservation('观察宽表-1920')
      await setViewport(1000, 900)
      assert((await poll(observationSplit, 15_000)) === true, `${label}：中宽工作台保留顶部横栏和双栏，股票列表无横向滚动`)
      await setViewport(1600, 900)
      assert((await poll(async () => (await requestJson(origin, '/dailyscreen/api/observation', undefined, cookie)).body?.state?.groupId !== null, 30_000)) === true,
        `${label}：单组视图已保存`)
      assert((await poll(() => evaluate('document.querySelector(\'button[aria-label="观察证券排序"]:enabled\') !== null'), 15_000)) === true,
        `${label}：观察排序入口恢复可点`)
      const previousSort = await evaluate(`document.querySelector('button[aria-label="观察证券排序"]').value`)
      const nextSort = previousSort === 'name' ? 'name_desc' : 'name'
      await dropCommittedResponse('observation.update')
      await evaluate(`document.querySelector('button[aria-label="观察证券排序"]').click()`)
      if (process.env.DAILYSCREEN_MONITORING_EVIDENCE_DIR) {
        const shot = await session.send('Page.captureScreenshot', { format: 'png' }, sessionId)
        writeFileSync(path.join(process.env.DAILYSCREEN_MONITORING_EVIDENCE_DIR, `${label}-观察排序.png`), Buffer.from(shot.result.data, 'base64'))
      }
      assert((await clickObsWorkspace(nextSort === 'name' ? '名称 · 升序' : '名称 · 降序')) === 'clicked', `${label}：通过排序菜单按名称排序`)
      const sortedView = await poll(async () => {
        const body = (await requestJson(origin, '/dailyscreen/api/observation', undefined, cookie)).body
        return body?.state?.sort === nextSort ? body : null
      }, 30_000)
      assert(sortedView !== null, `${label}：排序由服务端保存`)
      if (sortedView === null) throw new Error(`${label}：观察排序没有保存，无法继续核对恢复`)
      assert((await waitForText('核对观察位置回执', 30_000)) === true &&
        (await clickWorkbenchRefresh()) === 'clicked' &&
        (await poll(() => evaluate(`document.querySelector('button[aria-label="观察证券排序"]')?.value === ${JSON.stringify(sortedView.state.sort)}`), 15_000)) === true,
      `${label}：断链后刷新读回已提交的观察修订`)
      assert((await clickObsWorkspace('核对观察位置回执')) === 'clicked' &&
        (await poll(() => evaluate(`(() => {
          const panel = document.querySelector('[aria-label="观察筛选"]')
          return panel !== null && !panel.innerText.includes('核对观察位置回执') &&
            panel.querySelector('[role="alert"]') === null
        })()`), 15_000)) === true,
      `${label}：刷新后仍能核对原观察位置回执`)
      assert((await requestJson(origin, '/dailyscreen/api/observation', undefined, cookie)).body?.navigationRevision === sortedView.navigationRevision,
        `${label}：核对观察位置没有重复写入`)
      await requestJson(origin, '/dailyscreen/api/retry', { method: 'POST' }, cookie)
      assert((await clickWorkbenchRefresh()) === 'clicked', `${label}：重开 worker 后刷新观察工作区`)
      const restoredObservation = await poll(async () => {
        const body = (await requestJson(origin, '/dailyscreen/api/observation', undefined, cookie)).body
        return body?.state?.groupId === sortedView.state.groupId &&
          body?.state?.sort === sortedView.state.sort && body?.state?.currentSecurityId === sampleFirst.securityId
          ? body : null
      }, 30_000)
      assert(restoredObservation !== null, `${label}：重开后恢复观察组、排序与当前证券`)

      // 窄面板需要多行观察列表：把同一轮的其他真实候选加入当前组，验证列表滚动恢复。
      for (const extra of picks.slice(1, 4)) {
        let extraDetail = await httpCandidate(extra)
        if (!['pending', 'later'].includes(extraDetail.state)) {
          const prepared = await httpAct('reclassify', extra, extraDetail.revision, 'observation-extra')
          assert(prepared.body?.result?.succeeded === 1, `${label}：窄面板核对前把 ${extra.code} 重新归类`)
          extraDetail = await httpCandidate(extra)
        }
        const groupNow = (await allObservationGroups())
          ?.find((group) => group.name === renamedGroup)
        const added = await requestJson(origin, '/dailyscreen/api/execute', {
          method: 'POST',
          body: JSON.stringify({
            requestId: `browser-observe-extra-${extra.code}-${Date.now()}`,
            command: {
              name: 'observation.observe',
              input: {
                candidateId: extra.securityId,
                groupIds: [groupNow.groupId],
                expectedRevision: extraDetail.revision,
                expectedGroups: [{ groupId: groupNow.groupId, revision: groupNow.revision }],
              },
            },
          }),
        }, cookie)
        assert(added.status === 200 && added.body?.result?.state === 'observed', `${label}：把 ${extra.code} 加入同一观察组`)
      }
      assert((await clickWorkbenchRefresh()) === 'clicked', `${label}：刷新观察列表以显示新增成员`)
      assert((await poll(() => evaluate("document.querySelectorAll('[data-security-id]').length >= 4"), 30_000)) === true,
        `${label}：当前观察组至少有四行供窄面板滚动核对`)

      // 窄面板：列表与详情往返并恢复列表滚动位置。
      await setViewport(380, 900)
      await dismissHostPrompt(evaluate)
      const mounted = await poll(() => evaluate("Boolean(document.querySelector('.dailyscreen-workbench .ds-nav'))"), 4_000)
      if (!mounted) {
        await evaluate(`document.querySelector('[aria-label="DailyScreen"],[title="DailyScreen"]')?.click()`)
        await poll(() => evaluate("Boolean(document.querySelector('.dailyscreen-workbench .ds-nav'))"), 5_000)
      }
      await evaluate(`document.querySelector('.ds-nav button[aria-label="自选观察"]:not([aria-current])')?.click()`)
      assert((await poll(() => evaluate("document.querySelector('section[aria-label=\\\"观察详情\\\"]') === null"), 15_000)) === true,
        `${label}：窄面板先显示观察列表`)
      assert((await poll(() => evaluate(`(() => {
        const workspace = document.querySelector('.ds-observation-workspace')
        const list = workspace?.querySelector('[data-observation-list]')
        return list && workspace.querySelector('.ds-observation-groups')?.offsetHeight > 0
          && list.scrollWidth <= list.clientWidth + 1 && workspace.scrollWidth <= workspace.clientWidth + 1
      })()`), 15_000)) === true, `${label}：380px 下观察组与股票列表无横向溢出`)
      await captureObservation('观察列表-380')
      const obsScrolled = await evaluate(`(() => {
        const list = document.querySelector('[data-observation-list]')
        if (list === null) return null
        const style = document.createElement('style')
        style.id = 'dailyscreen-test-observation-list'
        style.textContent = '[data-observation-list] { max-height: 80px !important; }'
        document.head.append(style)
        list.scrollTop = 40
        return list.scrollTop
      })()`)
      assert(obsScrolled === 40, `${label}：窄面板观察列表滚动到 40 像素（${obsScrolled}）`)
      const obsNarrowRow = evaluate(`(() => {
        const row = document.querySelector(${JSON.stringify('[data-security-id="' + sampleFirst.securityId + '"]')})
        if (row === null) return 'missing'
        row.click()
        return 'clicked'
      })()`)
      assert((await obsNarrowRow) === 'clicked', `${label}：窄面板点观察股票打开详情`)
      assert((await poll(() => evaluate("document.body.innerText.includes('返回观察列表')"), 30_000)) === true,
        `${label}：窄面板观察详情提供返回入口`)
      await captureObservation('观察详情-380')
      assert((await clickExact('返回观察列表')) === 'clicked', `${label}：从观察详情返回列表`)
      assert((await poll(() => evaluate("document.querySelector('[data-observation-list]') !== null"), 30_000)) === true,
        `${label}：返回后观察列表重新显示`)
      assert((await poll(() => evaluate(`document.querySelector('[data-observation-list]')?.scrollTop === 40`), 5_000)) === true,
        `${label}：返回观察列表后恢复滚动位置`)
      assert((await poll(() => evaluate(`document.activeElement?.dataset.securityId === ${JSON.stringify(sampleFirst.securityId)}`), 5_000)) === true,
        `${label}：返回观察列表后恢复原股票焦点`)
      await evaluate("document.getElementById('dailyscreen-test-observation-list')?.remove()")
      await setViewport(1440, 900)
      await clickExact('候选归类')
      await changeCandidateMode('列表')

      // 7) 清理待归类池：确认后列表如实变空。
      await clearCandidateSearch()
      assert((await waitSearchCleared()) === true, `${label}：清理前清空查找条件已生效`)
      await applyCandidateScope('待归类')
      const unprocessedScope = await poll(
        () =>
          evaluate(`(() => {
            const list = document.querySelector('[data-candidate-list]')
            if (list === null) return false
            const states = [...list.querySelectorAll('tbody [data-column=state]')].map((cell) => cell.innerText.trim())
            return states.length > 0 && states.every((state) => ['未查看', '已查看', '稍后处理'].includes(state))
          })()`),
        30_000,
      )
      assert(unprocessedScope === true, `${label}：切到「待归类」后列表只含未处理候选`)
      assert(await openCandidateTool('manage'), `${label}：打开候选管理`)
      assert((await clickExact('清理待归类池')) === 'clicked', `${label}：点「清理待归类池」`)
      const pendingCount = async () => (await requestJson(origin, '/dailyscreen/api/candidates?limit=1', undefined, cookie)).body.counts.unprocessed
      const beforeCleanup = await pendingCount()
      assert((await clickExact('取消')) === 'clicked' && beforeCleanup > 0 && await pendingCount() === beforeCleanup,
        `${label}：取消清理后待归类数量未变化`)
      assert(await openCandidateTool('manage') && (await clickExact('清理待归类池')) === 'clicked',
        `${label}：取消后可再次打开清理确认`)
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
      await evaluate(`(() => {
        const original = window.fetch
        window.fetch = async (...args) => {
          const response = await original.apply(window, args)
          if (String(args[0]).includes('/api/receipt?requestId=' + window.__cleanupRequest) && response.ok) {
            window.fetch = original
            window.__cleanupRead = true
          }
          return response
        }
      })()`)
      assert((await clickExact('核对清理回执')) === 'clicked', `${label}：按原 requestId 核对清理回执`)
      assert(await poll(() => evaluate(`window.__cleanupRead === true && !document.body.innerText.includes('核对清理回执')
        && !document.body.innerText.includes(window.__cleanupRequest)`), 30_000), `${label}：界面读回原清理回执`)
      assert((await httpCandidate(sampleNext)).state === 'pending', `${label}：恢复回执保留后来进入池中的候选`)
      await openCandidateTool('manage')
      assert((await clickExact('清理待归类池')) === 'clicked', `${label}：新一轮清理需要重新确认`)
      assert((await clickExact('确认清理')) === 'clicked', `${label}：清理剩余的一只候选`)
      const cleared = await poll(() => evaluate("document.body.innerText.includes('已清理')"), 30_000)
      assert(cleared === true, `${label}：清理后显示真实结果`)
      const empty = await poll(
        () =>
          evaluate(`(() => {
            const list = document.querySelector('[data-candidate-list]')
            return list === null ? null : list.innerText.includes('没有符合筛选条件的证券。')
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

    // —— 批次内确认与问财交接（真实点击） ——
    const backToImport = await evaluate(`(() => {
      const tab = [...document.querySelectorAll('button')].find((el) => (el.innerText ?? '').trim() === '导入股票')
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

    const detailText = async () => {
      await expandImportDetails()
      return evaluate(`(() => {
        const cards = [...document.querySelectorAll('section')].filter((el) => el.innerText.includes('读取方式'))
        return cards.length === 0 ? null : cards[cards.length - 1].innerText
      })()`)
    }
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

    const sourceBox = ".ds-import-source-box textarea"
    const pasted = await setTextArea(sourceBox, "000001\n600519\n" + SAMPLE_LINK)
    assert(pasted.endsWith(SAMPLE_LINK), label + "：统一来源框可以一次粘贴代码和链接")
    assert(await clickButton("加入待提交") === "clicked" && await waitForPendingCount(2),
      label + "：一份名单保持一个文本块，链接独立登记")
    assert(await evaluate(`document.querySelector('.ds-import-pending')?.textContent.includes(${JSON.stringify(SAMPLE_LINK)})`),
      label + '：待提交列表显示实际链接')
    const draftInput = "600000\nhttps://example.test/retained"
    await setTextArea(sourceBox, draftInput)

    // 真实选择 XLSX 文件，与已经加入的文本和链接一起通过面板提交。
    const chainName = path.basename(SAMPLE_XLSX_SHEETS)
    const formulaName = path.basename(SAMPLE_XLSX_FORMULA)
    const selectedWorkbooks = await pickFile(SAMPLE_XLSX_REAL, SAMPLE_XLSX_SHEETS, SAMPLE_XLSX_FORMULA)
    assert(selectedWorkbooks && (await waitForPendingCount(5)), `${label}：从面板选择三份 XLSX 后共有五个待提交来源`)
    assert(await textAreaValue(sourceBox) === draftInput, label + '：选择文件保留未加入的输入')
    await dropCommittedResponse('import.submit')
    const confirmSubmit = await clickButton('提交导入（5 个来源）')
    assert(confirmSubmit === 'clicked', `${label}：通过面板一次提交文本、链接和三份 XLSX`)
    const unknown = await waitForText('核对本次提交')
    assert(unknown === true, `${label}：服务已提交但响应丢失时显示原请求重试`)
    const retriedImport = await clickButton('核对本次提交')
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

    const refreshBatches = await clickButton('刷新')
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
    assert(await textAreaValue(sourceBox) === draftInput, label + '：打开历史工作表保留本次未加入输入')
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
    const chainDate = await evaluate("Array.from(document.querySelectorAll('.ds-import-result dt')).some((label) => label.textContent === '导入日' && label.nextElementSibling?.textContent.length === 10)")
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

    await verifyPendingHandoffs({ origin, cookie, label, assert, evaluate, clickButton })

    await verifyMonitoringAndStats({ origin, cookie, label, assert, evaluate, clickButton, session, sessionId })
    await verifyObservationAverages({ origin, cookie, label, assert, evaluate, clickButton, session, sessionId })

    if (classification !== null) {
      await setViewport(1440, 900)
      const started = await evaluate(`(() => {
        const buttons = [...document.querySelectorAll('button[aria-label]')]
        const next = buttons.find((button) => ['新建会话', '新会话'].includes(button.getAttribute('aria-label')) && button.offsetParent)
        if (!next) return false
        next.click()
        return true
      })()`)
      assert(started && await poll(() => evaluate("Boolean(document.querySelector('[data-conversation-session]'))"), 15_000),
        `${label}：可从宿主新建空会话以打开真实右栏`)
      await evaluate(`(() => {
        const expand = document.querySelector('button[aria-label="打开右侧边栏"]')
        if (expand?.offsetParent) expand.click()
      })()`)
      const guide = '[data-sidebar-right-guide-entry="dailyscreen"]'
      const sidebar = '.dailyscreen-workbench[data-dailyscreen-surface="session"]'
      const rightGuide = await poll(() => evaluate(`Boolean(document.querySelector('${guide}')?.offsetParent)`), 15_000)
      assert(rightGuide, `${label}：右栏「开始」可见 DailyScreen 入口`)
      if (rightGuide) {
        // 模拟旧客户端留下的同一个样式节点，右栏挂载时应就地替换。
        await evaluate(`(() => {
          const style = document.querySelector('style[data-dailyscreen-workbench-style]')
          if (style) style.textContent += '\\n/* old-candidate-tool-layout */'
          document.querySelector('${guide}').click()
        })()`)
        const rail = await poll(() => evaluate(`Boolean(document.querySelector('${sidebar}')?.offsetParent)`), 15_000)
        assert(rail, `${label}：已挂载宿主真实会话右栏`)
        assert(await evaluate("!document.querySelector('style[data-dailyscreen-workbench-style]')?.textContent.includes('old-candidate-tool-layout')"),
          `${label}：新工作台挂载替换了页面残留的旧样式`)
        // 锁定的宿主给默认右栏 45% 的视口宽度。改变外层窗口，量实际会话栏，不注入 CSS 改面板尺寸。
        await setViewport(846, 900)
        await evaluate(`[...document.querySelectorAll('${sidebar} .ds-nav button')].find((button) => button.getAttribute('aria-label') === '候选归类' || button.innerText === '候选归类')?.click()`)
        const railFacts = await poll(() => evaluate(`(() => {
          const workspace = document.querySelector('${sidebar}')
          const toolbar = workspace?.querySelector('[aria-label="候选工具栏"]')
          if (!toolbar?.offsetParent || !toolbar.querySelector('[data-candidate-tool=date]:enabled')) return null
          const buttons = [...toolbar.querySelectorAll('button')].filter((button) => button.offsetParent)
          const page = toolbar.closest('.ds-page')
          const bounds = buttons.map((button) => button.getBoundingClientRect())
          return {
            width: Math.round(workspace.getBoundingClientRect().width),
            oneRow: bounds.every((box) => box.top === bounds[0]?.top),
            icons: buttons.length === 5 && buttons.every((button) => button.querySelector('svg') && !button.innerText.trim()),
            overflow: page.scrollWidth - page.clientWidth,
          }
        })()`), 15_000)
        assert(railFacts?.width >= 370 && railFacts.width <= 390 && railFacts.icons && railFacts.oneRow && railFacts.overflow <= 1,
          `${label}：真实会话右栏候选工具栏为五个同行图标（${JSON.stringify(railFacts)}）`)
        const directory = process.env.DAILYSCREEN_CANDIDATE_EVIDENCE_DIR
        if (directory && railFacts) {
          const screenshot = await session.send('Page.captureScreenshot', { format: 'png' }, sessionId)
          writeFileSync(path.join(directory, label + '-候选真实右栏.png'), Buffer.from(screenshot.result.data, 'base64'))
        }
        await evaluate(`document.querySelector('${sidebar} [data-candidate-tool=date]')?.click()`)
        const dateInRail = await poll(() => evaluate(`(() => {
          const workspace = document.querySelector('${sidebar}')?.getBoundingClientRect()
          const calendar = document.querySelector('${sidebar} [data-panel=date]')?.getBoundingClientRect()
          return Boolean(workspace && calendar && calendar.left >= workspace.left && calendar.right <= workspace.right)
        })()`), 5_000)
        assert(dateInRail, `${label}：真实右栏的日期弹层在工作台宽度内`)
        if (directory && dateInRail) {
          const screenshot = await session.send('Page.captureScreenshot', { format: 'png' }, sessionId)
          writeFileSync(path.join(directory, label + '-候选真实右栏日期.png'), Buffer.from(screenshot.result.data, 'base64'))
        }
        await evaluate(`(() => {
          const root = document.querySelector('${sidebar}')
          root?.querySelector('[data-candidate-tool=date][aria-expanded="true"]')?.click()
          root?.querySelector('.ds-candidate-view-compact[aria-label^="切换到列表"]')?.click()
        })()`)
        const narrowList = await poll(() => evaluate(`(() => {
          const list = document.querySelector('${sidebar} [data-candidate-list]')
          const row = list?.querySelector('tbody tr')
          if (!row) return false
          const singleLine = (cell) => {
            const range = document.createRange()
            range.selectNodeContents(cell)
            return range.getClientRects().length === 1
          }
          const page = list.closest('.ds-page')
          if (page.scrollWidth > page.clientWidth + 1 || !singleLine(row.cells[2]) || !singleLine(row.cells[3])) return false
          const name = row.cells[1].getBoundingClientRect()
          list.scrollLeft = list.scrollWidth
          const pinnedName = row.cells[1].getBoundingClientRect()
          const imports = row.querySelector('[data-column=sourceCount]').getBoundingClientRect()
          const actions = row.querySelector('[data-column=actions]').getBoundingClientRect()
          const reachable = [...list.querySelectorAll('[data-row-action]')].every(button => button.scrollWidth <= button.clientWidth + 1)
            && list.scrollLeft > 0 && imports.right <= actions.left + 1
            && actions.right <= list.getBoundingClientRect().right + 1 && actions.left >= pinnedName.right - 1
            && Math.abs(name.left - pinnedName.left) < 1
          list.scrollLeft = 0
          return reachable
        })()`), 5_000)
        assert(narrowList, `${label}：真实窄栏列表内横向滚动可看到所有行内操作，股票名称保持可见`)
        if (directory && narrowList) {
          const screenshot = await session.send('Page.captureScreenshot', { format: 'png' }, sessionId)
          writeFileSync(path.join(directory, label + '-候选真实右栏列表.png'), Buffer.from(screenshot.result.data, 'base64'))
          await evaluate(`(() => {
            const list = document.querySelector('${sidebar} [data-candidate-list]')
            if (list) list.scrollLeft = list.scrollWidth
          })()`)
          const actions = await session.send('Page.captureScreenshot', { format: 'png' }, sessionId)
          writeFileSync(path.join(directory, label + '-候选真实右栏操作.png'), Buffer.from(actions.result.data, 'base64'))
          await evaluate(`(() => {
            const list = document.querySelector('${sidebar} [data-candidate-list]')
            if (list) list.scrollLeft = 0
          })()`)
        }
        const candidateName = await evaluate(`(() => {
          const button = document.querySelector('${sidebar} [data-open-candidate]:enabled')
          if (!button) return null
          const name = button.textContent.trim()
          button.click()
          return name
        })()`)
        assert(candidateName && await poll(() => evaluate(`(() => {
          const detail = document.querySelector('${sidebar} .ds-security-detail')
          return detail?.querySelector('h3')?.textContent.trim() === ${JSON.stringify(candidateName)}
            && Boolean(detail.querySelector('[aria-label="附上引用"]:enabled'))
        })()`), 15_000), `${label}：真实右栏从股票名称进入详情并保留原生引用入口`)
      }
    }

    assert(session.exceptions.length === 0, `${label}：页面没有未捕获异常（${session.exceptions.join(' | ') || '无'}）`)
  } finally {
    await closeHeadlessBrowser({ browser, cdp: session, profileDir, rootDir: browserRoot })
  }
}

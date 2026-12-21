import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const size = process.env.DAILYSCREEN_CHART_SIZE ?? '2000'
const days = process.env.DAILYSCREEN_CHART_DAYS ?? '2500'
export function seedChartSample(python, directory) {
  execFileSync(python, [fileURLToPath(new URL('../chart-sample.py', import.meta.url)), directory, size, days])
}

// 仅在隔离浏览器运行。用可见画布的蜡烛绘制、证券身份和读数共同判定。
async function measure(surface, count, wait, mode) {
  const find = selector => document.querySelector('[data-dailyscreen-surface="' + surface + '"] ' + selector)
  const buttons = () => [...find('.ds-nav').closest('.dailyscreen-workbench').querySelectorAll('button')]
  const button = text => buttons().find(b => b.offsetParent && !b.disabled && (b.innerText.trim() === text || b.getAttribute('aria-label') === text))
  const frame = () => new Promise(requestAnimationFrame)
  const until = async fn => {
    const start = performance.now()
    while (!fn()) {
      if (performance.now() - start > 6000) throw Error('timeout '+surface+' '+output.length+' '+id()+' '+find('.ds-nav').closest('.dailyscreen-workbench').innerText.slice(-240)+' '+events.slice(-4).map(e=>e.path))
      await frame()
    }
    return fn()
  }
  const chart = () => [...find('.ds-nav').closest('.dailyscreen-workbench').querySelectorAll('[data-ds-market-chart]')].find(c=>c.offsetWidth)
  const id = () => chart()?.dataset.dsMarketChart
  const output = []
  const closes = new Map()
  const directions = new Map()
  // 样本同股全为同方向蜡烛，直接核对主图像素，排除仅画坐标轴或成交量的帧。
  const inspect = () => {
    const node = chart()
    if (!node || !node.querySelector('canvas') || getComputedStyle(node.querySelector('canvas')).visibility !== 'visible') return
    const key = node.dataset.dsMarketChart
    const root = node.closest('.ds-security-detail,.ds-observation-security')
    const title = root.querySelector('.ds-security-identity,.ds-observation-identity').innerText
    const readout = node.parentElement.querySelector('.ds-market-readout')?.innerText
    if (!title.includes(key.split('.')[0]) || !readout?.includes('收 ' + closes.get(key)?.toFixed(2))) throw Error('标题或价格不符 '+key+' '+title)
    const canvas = node.querySelector('canvas')
    const data = canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data
    let red = 0, green = 0
    for (let i=0; i<data.length; i+=4) {
      if (data[i] - data[i+1] > 60) red++
      if (data[i+1] - data[i] > 60) green++
    }
    if (Math.max(red,green) < 20 || (red > green) !== directions.get(key)) throw Error('蜡烛不符 '+key+' '+red+'/'+green)
    return {key,red,green}
  }
  const frames = new Set()
  const events = []
  const original = window.fetch
  const rect = CanvasRenderingContext2D.prototype.fillRect
  const painted = new WeakMap()
  CanvasRenderingContext2D.prototype.fillRect = function(x,y,w,h) {
    const result = rect.call(this,x,y,w,h)
    if (w > 0 && w < 32 && h > 1 && this.canvas.closest('[data-ds-market-chart]')) {
      painted.set(this.canvas, performance.now())
    }
    return result
  }
  window.fetch = async (...args) => {
    const url = new URL(args[0].url ?? args[0], location.href)
    const entry = { path: url.pathname.split('/').at(-1), id: url.searchParams.get('securityId'), start: performance.now() }
    if (url.pathname.includes('/dailyscreen/')) events.push(entry)
    if (entry.path === 'execute') entry.command = JSON.parse(args[1].body).command?.name
    const response = await original(...args)
    if (entry.path === 'series') {
      const series = await response.clone().json()
      entry.close = series.bars.at(-1)?.close
      entry.version = series.seriesVersion
      closes.set(entry.id, entry.close)
      directions.set(entry.id, entry.close > series.bars.at(-1)?.open)
    }
    entry.end = performance.now()
    return response
  }
  try {
    {
      const queue = mode === '候选归类'
      ;(await until(() => button(mode))).click()
      if (queue) {
        await until(() => button('卡片') || id())
        button('卡片')?.click()
        await until(() => id() && button('稍后处理'))
      } else await until(() => find('button[data-security-id]'))
      for (let i = 0; i < count + 5; i++) {
        await new Promise(resolve => setTimeout(resolve, wait))
        if (!queue) button('返回观察列表')?.click()
        const target = queue ? await until(() => button('稍后处理')) :
          await until(() => find('.ds-observation-workspace')?.querySelectorAll('button[data-security-id]')[i+1])
        const previous = id()
        const start = performance.now()
        target.click()
        let pixels
        let checked = 0
        await until(() => {
          pixels = inspect()
          if (pixels) checked++
          return pixels && pixels.key !== previous && (queue || pixels.key === target.dataset.securityId) &&
            [...chart().querySelectorAll('canvas')].some(c => c.offsetWidth && painted.get(c) >= start)
        })
        await frame()
        pixels = inspect()
        if (!pixels) throw Error('已画出的蜡烛消失')
        frames.add(chart().querySelector('canvas'))
        const request = events.findLast(e=>e.path==='series' && e.id===id())
        const source = !request || request.end <= start ? 'hit' : request.start < start ? 'merged' : 'miss'
        output.push({ mode, source, pixels, checked, i: i-5, start, id: id(), ms: Math.round(performance.now()-start), readout: chart().parentElement.querySelector('.ds-market-readout').innerText.slice(0,65) })
      }
    }
    return {output,events,canvases:frames.size}
  } finally {
    window.fetch = original
    CanvasRenderingContext2D.prototype.fillRect = rect
  }
}

// 定向检查独立于计时。只在隔离页面延迟或修改读取响应，不写行情数据。
async function exerciseChart() {
  const root = document.querySelector('[data-dailyscreen-surface="main"] .ds-observation-workspace')
  const card = () => root.querySelector('.ds-observation-security')
  const chart = () => card()?.querySelector('[data-ds-market-chart]')
  const buttons = () => [...root.querySelectorAll('button[data-security-id]')]
  const click = text => [...card().querySelectorAll('button')].find(b => b.innerText.trim() === text || b.ariaLabel === text).click()
  const frame = () => new Promise(requestAnimationFrame)
  const until = async (label, ready) => {
    const start = performance.now()
    while (!ready()) {
      if (performance.now() - start > 5000) throw Error(label + ' ' + card()?.innerText.slice(-130))
      await frame()
    }
    await frame()
  }
  const ready = id => chart()?.dataset.dsMarketChart === id && chart().offsetWidth &&
    getComputedStyle(chart().querySelector('canvas')).visibility === 'visible' &&
    card().querySelector('.ds-observation-identity').innerText.includes(id.split('.')[0])
  const range = () => card()?.querySelector('.ds-market-visible')?.innerText
  const canvas = chart().querySelector('canvas')
  const a = chart().dataset.dsMarketChart
  const b = buttons().at(-2).dataset.securityId
  const select = id => buttons().find(row => row.dataset.securityId === id).click()
  const events = []
  let stage = 'history'
  let releaseHistory
  const historyGate = new Promise(done => { releaseHistory = done })
  let releaseLate
  const late = new Promise(done => { releaseLate = done })
  const c = buttons().at(-5).dataset.securityId
  const facts = async () => {
    const results = await Promise.all(['candidates?limit=100&offset=0','observation','observation/security?securityId='+b]
      .map(async path => (await original('/dailyscreen/api/'+path)).json()))
    if (!results[0].counts || !results[1].state || results[2].securityId !== b) throw Error('预读前后事实缺失')
    return JSON.stringify(results)
  }
  let release
  const gate = new Promise(done => { release = done })
  const original = window.fetch
  window.fetch = async (...args) => {
    const url = new URL(args[0].url ?? args[0], location.href)
    if (!url.pathname.endsWith('/market/series')) return original(...args)
    const id = url.searchParams.get('securityId')
    const event = { stage, id, before:url.searchParams.get('before'), period:url.searchParams.get('period'), start:performance.now() }
    events.push(event)
    const response = await original(...args)
    if (event.before && event.stage === 'history') return Response.json({message:'历史页读取失败'}, {status:503})
    if (event.before && event.stage === 'historyRetry') await historyGate
    if (event.stage === 'hover' && id === b) await gate
    if (event.stage === 'rapid' && id === c) await late
    event.end = performance.now()
    if (id === a && event.period === 'month') {
      if (event.stage === 'empty') return Response.json({...await response.json(), available:false, bars:[], reason:'样本无行情'})
      if (event.stage === 'failure') return Response.json({message:'样本读取失败'}, {status:503})
    }
    if (event.stage === 'refresh' && id === a && !event.before) {
      const body = await response.json()
      body.bars.at(-1).turnoverPct = 12.34
      body.seriesVersion++
      return Response.json(body)
    }
    return response
  }
  try {
    await until('首屏范围',range)
    const latest = range()
    if (events.some(e => e.before)) throw Error('首屏提前读取历史页')
    for (let i=0; i<8 && !events.some(e => e.before); i++) { click('缩小图表'); await frame(); await frame() }
    await until('历史页失败后可重试', () => card().innerText.includes('重试加载更早行情'))
    if (!ready(a) || events.filter(e => e.before).length !== 1) throw Error('历史页失败时丢图或重复读取')
    stage = 'historyRetry'
    click('重试加载更早行情')
    await until('等待历史页', () => events.some(e => e.stage === stage && e.before))
    click('放大图表')
    await frame(); await frame()
    const beforeDrag = range()
    const rect = canvas.getBoundingClientRect()
    const y = rect.top + rect.height / 2
    const x = rect.left + rect.width / 3
    const target = document.elementFromPoint(x, y)
    const mouse = (type, dx) => target.dispatchEvent(new MouseEvent(type, {
      bubbles:true, clientX:x+dx, clientY:y, buttons:type === 'mouseup' ? 0 : 1,
    }))
    mouse('mousedown', 0)
    for (const dx of [10, 20, 40, 60, 60]) { mouse('mousemove', dx); await frame() }
    mouse('mouseup', 60)
    await frame(); await frame()
    const during = range()
    if (during === beforeDrag) throw Error('拖动画布后范围没有变化')
    releaseHistory()
    await until('历史页', () => events.some(e => e.before && e.end) && !card().innerText.includes('正在加载更早'))
    await frame(); await frame()
    if (range() !== during || !ready(a) || events.filter(e => e.before).length !== 2) throw Error('历史页返回时视口变化或重复读取 '+during+' '+range())
    for (let i=0; i<3; i++) { click('缩小图表'); await frame(); await frame() }
    const saved = range()
    if (saved === latest) throw Error('视口未变化')
    const before = await facts()
    stage = 'hover'
    buttons().at(-2).dispatchEvent(new MouseEvent('mouseover',{bubbles:true}))
    await until('悬停预读', () => events.some(e => e.id === b))
    if (await facts() !== before) throw Error('预读改变业务事实')
    const clicked = performance.now()
    select(b)
    await until('切换时隐藏旧股', () => !chart()?.offsetWidth)
    stage = 'merged'
    release()
    await until('合并读取', () => ready(b))
    if (events.filter(e => e.id === b).length !== 1) throw Error('在途重复读取')
    stage = 'restore'
    select(a)
    await until('历史视口恢复 ' + saved, () => ready(a) && range() === saved)
    if (!events.some(e=>e.stage==='restore' && e.id===a && e.before)) throw Error('恢复未补页')
    stage = 'period'
    click('周线')
    await until('周线', () => ready(a) && events.some(e=>e.id===a && e.period==='week' && e.end))
    select(b)
    await until('切换到 B', () => ready(b))
    select(a)
    await until('恢复 A 周线', () => ready(a) && card().querySelector('.ds-market-period [aria-pressed=true]')?.innerText === '周线')
    click('日线')
    await until('回到日线', () => ready(a) && card().querySelector('.ds-market-period [aria-pressed=true]')?.innerText === '日线')
    stage = 'refresh'
    root.closest('.dailyscreen-workbench').querySelector('.ds-refresh').click()
    await until('同日换手率修订', () => ready(a) && card().innerText.includes('12.34%'))
    stage = 'rapid'
    select(c)
    await until('延迟另一股', () => events.some(e => e.id === c && e.stage === 'rapid') && !chart()?.offsetWidth)
    select(a)
    await until('快速返回', () => ready(a))
    releaseLate()
    await until('迟到响应', () => events.some(e => e.id === c && e.end))
    for (let i=0; i<5; i++) {
      await frame()
      if (!ready(a) || !card().innerText.includes('12.34%')) throw Error('迟到响应覆盖当前股票')
    }
    stage = 'empty'
    click('月线')
    await until('空行情仍显示旧图', () => !chart() && card().innerText.includes('样本无行情'))
    stage = 'failure'
    click('周线')
    await until('切到周线', () => ready(a))
    click('月线')
    await until('失败后未提供重试', () => !chart() && card().innerText.includes('重新读取'))
    stage = 'retry'
    click('重新读取')
    await until('月线重试', () => ready(a))
    click('日线')
    await until('重试后切日线', () => ready(a) && card().querySelector('.ds-market-period [aria-pressed=true]')?.innerText === '日线')

    const settings = async (main, lower, hollow, adjust) => {
      card().querySelector('summary.ds-stock-menu-trigger').click()
      click('K 线设置')
      await frame()
      const dialog = card().querySelector('.ds-chart-settings[open]')
      const values = [adjust, main, lower, hollow]
      for (const [i, select] of [...dialog.querySelectorAll('select')].entries()) {
        select.value = values[i]
        select.dispatchEvent(new Event('change', { bubbles:true }))
        await frame()
      }
      const joins = dialog.querySelector('input[type=checkbox]')
      if (!joins.checked) joins.click()
      await frame()
      dialog.querySelector('button[type=submit]').click()
      await frame()
      await until('指标切换', () => ready(a))
    }
    stage = 'settings'
    await settings('ma', 'volume', 'solid', 'qfq')
    click('MA10')
    await until('均线读数', () => card().querySelector('.ds-market-average-value')?.innerText.includes('MA10'))
    await settings('boll', 'macd', 'hollow', 'raw')
    await until('指标和入组日', () => card().innerText.includes('BOLL') && card().innerText.includes('MACD') &&
      card().querySelector('.ds-chart-event-access') && card().innerText.includes('不复权'))
    const marker = card().querySelector('.ds-chart-event-access')
    if (!marker.ariaLabel.includes('2026-12-04')) throw Error('周日入组应标记上周五')
    marker.focus()
    await until('入组提示保留两个日期', () => {
      const text = card().querySelector('.ds-chart-event-tooltip')?.innerText
      return text?.includes('加入本组日期：2026-12-06') && text.includes('对应交易日：2026-12-04')
    })
    marker.blur()
    for (const [period, date] of [['周线', '2026-12-04'], ['月线', '2026-12-11'], ['日线', '2026-12-04']]) {
      click(period)
      await until(period + '入组标记', () => ready(a) &&
        card().querySelector('.ds-market-period [aria-pressed=true]')?.innerText === period &&
        card().querySelector('.ds-chart-event-access')?.ariaLabel.includes(date))
    }
    click('展开详情')
    await until('展开详情', () => card().querySelector('button[aria-label=恢复双栏]'))
    click('恢复双栏')
    await until('恢复双栏', () => card().querySelector('button[aria-label=展开详情]'))
    if (chart().querySelector('canvas') !== canvas) throw Error('切换时重建了画布')
    stage = 'oldest'
    for (let i=0; i<24 && !card().innerText.includes('已到已保存历史起点'); i++) {
      click('缩小图表')
      await frame(); await frame()
      await until('补充历史页', () => !card().innerText.includes('正在加载更早'))
    }
    await until('到达历史起点', () => card().innerText.includes('已到已保存历史起点'))
    const pages = () => events.filter(e => e.stage === 'oldest' && e.before).map(e => e.before)
    const cursors = pages()
    click('缩小图表')
    await frame(); await frame(); await frame()
    if (pages().length !== new Set(cursors).size) throw Error('重复请求历史页')
    return {a,b,c,latest,beforeDrag,during,saved,clicked,unchangedFacts:true,events}
  } finally {
    releaseHistory()
    release()
    releaseLate()
    window.fetch = original
  }
}

async function checkCandidateLayout(surface, panel) {
  const root = document.querySelector('[data-dailyscreen-surface="' + surface + '"] .ds-candidate-workspace')
  const find = selector => root.querySelector(selector)
  const frame = () => new Promise(requestAnimationFrame)
  const visible = element => {
    const r = element.getBoundingClientRect()
    return element.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
  }
  const errors = []
  const detail = find('.ds-security-detail')
  const queue = find('.ds-candidate-queue')
  if (surface === 'main' && panel === 'filters') {
    const toggle = find('.ds-candidate-queue-toggle')
    if (!queue || !toggle || !visible(toggle) || !visible(queue) ||
        queue.getBoundingClientRect().right > detail.getBoundingClientRect().left) errors.push('队列被遮挡')
    const actions = find('.ds-security-actions').querySelectorAll('button')
    if (!actions.length || ![...actions].every(visible)) errors.push('操作按钮不可见')
    const chart = find('.ds-market-chart')
    if (chart.scrollHeight > chart.clientHeight + 1) errors.push('行情内容溢出到笔记区')
    if (toggle) {
      toggle.click()
      await frame()
      if (queue.offsetWidth || !visible(toggle)) errors.push('无法收起队列')
      toggle.click()
      await frame()
      if (!visible(queue)) errors.push('无法展开队列')
    }
  }
  const trigger = find('[data-candidate-tool="' + panel + '"]')
  trigger.click()
  await frame()
  await frame()
  const popup = find('.ds-candidate-popover')
  if (popup.scrollWidth > popup.clientWidth) errors.push('横向溢出 ' + (popup.scrollWidth - popup.clientWidth) + 'px')
  for (const control of popup.querySelectorAll('button, input')) {
    if (!visible(control)) errors.push((control.textContent || control.parentElement.textContent) + ' 被遮挡')
  }
  if (panel === 'filters' && popup.querySelectorAll('input[type=checkbox]').length !== 5) errors.push('归类状态缺失')
  if (panel === 'summary' && popup.querySelectorAll('.ds-candidate-summary-entry').length !== 3) errors.push('积压入口缺失')
  return {errors, width: popup.clientWidth, position: getComputedStyle(detail).position}
}

export async function checkCharts({evaluate,setViewport,label,assert,session,sessionId}) {
  const status = await evaluate("fetch('/dailyscreen/api/status').then(r=>r.json()).then(s=>({plugin:s.plugin.version,core:s.worker.runVersion,instance:s.worker.instanceId,dataDir:s.isolation.dataDir}))")
  const tarball = path.resolve('.local/pkgs/dailyscreen-dsh-plugin-' + status.plugin + '.tgz')
  const sha256 = createHash('sha256').update(readFileSync(tarball)).digest('hex')
  assert(status.plugin === status.core && status.dataDir.includes('data-chart-'), label+' 隔离版本 '+JSON.stringify(status)+' '+sha256)
  const count = Number(process.env.DAILYSCREEN_CHART_COUNT ?? 30)
  const wait = Number(process.env.DAILYSCREEN_CHART_WAIT ?? 1000)
  const dir = path.resolve(process.env.DAILYSCREEN_VERIFY_CHART)
  mkdirSync(dir,{recursive:true})
  for (const surface of ['main','session']) {
    await setViewport(1536,872)
    if (surface === 'session') {
      await evaluate(`(async () => {
        const click = async selector => {
          for(let n=0;n<100;n++) {
            const node=document.querySelector(selector)
            if(node?.offsetParent){node.click();return}
            await new Promise(r=>setTimeout(r,100))
          }
          throw Error(selector)
        }
        await click('button[aria-label="新建会话"],button[aria-label="新会话"]')
        await new Promise(r=>setTimeout(r,500))
        document.querySelector('button[aria-label="打开右侧边栏"]')?.click()
        await click('[data-sidebar-right-guide-entry="dailyscreen"]')
      })()`)
      await setViewport(846,900)
    }
    const prefetch = await evaluate("localStorage.getItem('dailyscreen.chart.prefetch') !== 'off'")
    for (const mode of ['候选归类','自选观察']) {
      const result = await evaluate('(' + measure.toString() + ')(' + JSON.stringify(surface) + ',' + count + ',' + wait + ',' + JSON.stringify(mode) + ')')
      const prefix = path.join(dir, label+'-'+surface+'-'+mode)
      writeFileSync(prefix+'.json', JSON.stringify({size,days,wait,status,sha256,prefetch,...result},null,2))
      const shot = await session.send('Page.captureScreenshot', {format:'png'}, sessionId)
      writeFileSync(prefix+'.png',Buffer.from(shot.result.data,'base64'))
      assert(result.canvases===1, label+' '+surface+' '+mode+' 复用同一画布')
      if (mode === '候选归类') {
        const firstAction = result.events.findIndex(e => e.command === 'candidate.act')
        const writes = result.events.slice(firstAction).filter(e => e.command === 'candidate.view')
        assert(firstAction >= 0 && writes.length === 0, label+' '+surface+' 卡片归类前进后无需补写已查看')
        for (const panel of ['filters', 'summary']) {
          const layout = await evaluate('(' + checkCandidateLayout.toString() + ')(' + JSON.stringify(surface) + ',' + JSON.stringify(panel) + ')')
          assert(!layout.errors.length, label+' '+surface+' '+panel+' '+JSON.stringify(layout))
          const screenshot = await session.send('Page.captureScreenshot', {format:'png'}, sessionId)
          writeFileSync(prefix+'-'+panel+'.png',Buffer.from(screenshot.result.data,'base64'))
        }
        await evaluate(`document.querySelector('[data-dailyscreen-surface="${surface}"] [data-candidate-tool="summary"]').click()`)
      }
      const times = result.output.filter(s=>s.mode===mode && s.i>=0).map(s=>s.ms).sort((a,b)=>a-b)
      assert(times.length===count, label+' '+surface+' '+mode+' P50/P95/max ms '+[.5,.95,1].map(p=>times[Math.ceil(p*count)-1]))
    }
    if (surface === 'main' && prefetch && Number(days) > 400) {
      const probe = await evaluate('(' + exerciseChart.toString() + ')()')
      writeFileSync(path.join(dir,label+'-probe.json'), JSON.stringify({status,sha256,prefetch,...probe},null,2))
      const shot = await session.send('Page.captureScreenshot', {format:'png'}, sessionId)
      writeFileSync(path.join(dir,label+'-settings.png'),Buffer.from(shot.result.data,'base64'))
      assert(true,label+' 悬停合并、跨页视口、周期恢复、同日修订、空值、重试、指标与布局通过')
    }
  }
}

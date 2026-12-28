import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { pollValue as poll } from './headless-browser.mjs'
import { pickMonitoringDates } from './monitoring-calendar.mjs'
import { tradeDays } from './market-fixture.mjs'
import { checkOverlap, checkMisses, checkVersions } from './comparison-check.mjs'
import { useTwentyDays, verifyCustomPerformance } from './performance-check.mjs'

export function seedHubSample(python, dataDir) {
  if (
    !existsSync(
      new URL(
        '../../.scratch/2026-12-26-secondary-screening/prototypes/investment-hub.html',
        import.meta.url,
      ),
    )
  ) {
    console.log('没有本地 267 股原件，跳过 A9 逐股回放')
    return
  }
  const file = fileURLToPath(new URL('../hub-sample.py', import.meta.url))
  const earlier = tradeDays('2026-05-01', '2026-06-30')
  console.log(
    'A9 独立数据',
    execFileSync(python, [file, dataDir, JSON.stringify(earlier)], { encoding: 'utf8' }).trim(),
  )
  process.env.DAILYSCREEN_REPLAY_HUB = '1'
}

// 宿主和中枢的左栏都能改变可用宽度。只比开合前后的截图会漏掉动画中的反向跳动。
async function verifyHubSidebarMotion(evaluate, assert, label) {
  const result = await evaluate(`(async () => {
    const page = document.querySelector('[data-dailyscreen-surface="main"] .ds-monitor-page')
    const viewport = page.querySelector('.ih-viewport')
    const chart = page.querySelector('.ih-price-chart')
    const actions = page.querySelector('.ih-heading .ih-actions')
    const host = () => [...document.querySelectorAll('button[aria-label]')].find(b =>
      /^(打开|关闭|展开|收起|切换)侧边栏$/.test(b.ariaLabel) && b.offsetWidth)
    const positions = []
    const record = () => {
      const plot = chart.getBoundingClientRect()
      positions.push([actions.getBoundingClientRect().right, plot.right, plot.bottom])
    }
    record()
    const widths = [viewport.clientWidth]
    for (const toggle of [() => page.querySelector('.ih-toggle'), host]) {
      for (let i = 0; i < 2; i++) {
        toggle().click()
        const until = performance.now() + (toggle === host ? 500 : 120)
        do {
          await new Promise(resolve => setTimeout(resolve, 16))
          record()
        } while (performance.now() < until)
        widths.push(viewport.clientWidth)
      }
    }
    const ranges = [0, 1, 2].map(i => {
      const values = positions.map(row => row[i])
      return Math.round(Math.max(...values) - Math.min(...values))
    })
    return { widths, ranges }
  })()`)
  const [initial, folded, restored, toggled, final] = result.widths
  assert(folded > initial && toggled !== initial && restored === initial && final === initial,
    label + ' · 两侧栏均可独立开合并复原 ' + result.widths.join('/'))
  assert(result.ranges.every(px => px <= 1),
    label + ' · 操作区右缘、图表右缘与底边开合期间保持稳定（像素）' + result.ranges.join('/'))
}

/** 同一份原发布从主区和会话右栏逐级进入，用真实的列表、日历和返回按钮复核。 */
export async function verifyHub({ evaluate, assert, label, capture }, surface) {
  const root = '[data-dailyscreen-surface="' + surface + '"] .ds-monitor-page'
  const run = (code) =>
    evaluate(
      '(()=>{const page=document.querySelector(' +
        JSON.stringify(root) +
        '); if(!page?.offsetWidth)return false;' +
        'const buttons=[...page.querySelectorAll("button")].filter(b=>b.offsetWidth&&!b.matches(":disabled")&&!b.closest("details:not([open])"));' +
        'const text=page.innerText; const find=s=>page.querySelector(s);' +
        code +
        '})()',
    )
  const check = async (code, title, timeout = 12000) => {
    if (await poll(() => run(code), timeout, 150)) return assert(true, label + ' · ' + surface + ' · ' + title)
    const detail = await run(
      'return [text.slice(0,480),...[...page.querySelectorAll("[role=alert]")].filter(el=>el.offsetWidth).map(el=>el.innerText)]',
    )
    await capture('失败-' + surface)
    throw Error(surface + ' · ' + title + ' · ' + JSON.stringify(detail))
  }
  const checkList = async (name) => {
    const selector = '.ih-samples[aria-label="' + name + '"] .ih-sample'
    await check(`const row=find('${selector}')
      return row?.offsetWidth && !row.closest('[aria-description]') &&
        ['ArrowUp','ArrowDown','PageUp','PageDown','Home','End'].every(key=>
          row.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true})))`,
      name + '列表不接管方向键和键盘翻页')
    const noHint = await run(`const row=find('${selector}')
      row.dispatchEvent(new PointerEvent('pointerover',{pointerType:'mouse',bubbles:true}))
      return new Promise(resolve=>setTimeout(()=>{
        const hint=page.closest('.dailyscreen-workbench').querySelector('.ds-tooltip')
        row.dispatchEvent(new PointerEvent('pointerout',{pointerType:'mouse',bubbles:true}))
        resolve(!hint?.textContent.includes('Page Up'))
      },500))`)
    assert(noHint, label + ' · ' + surface + ' · ' + name + '悬停股票不显示键盘说明')
  }
  const click = async (name) => {
    const navigate = ['今日关注', '持续跟踪', '选股监控', '策略工坊', '统计复盘', '业务统计', '跟踪复盘', '方案表现', '研究方案库', '规则库', '指标库'].includes(name)
    if (navigate && await run('return !!find(".ih-drawer-trigger") && find(".ih-nav").hidden')) {
      await check('find(".ih-drawer-trigger").click();return true', '展开投研导航')
    }
    const group = { 今日关注: '选股监控', 持续跟踪: '选股监控', 研究方案库: '策略工坊', 规则库: '策略工坊', 指标库: '策略工坊',
      业务统计: '统计复盘', 跟踪复盘: '统计复盘', 方案表现: '统计复盘' }[name]
    if (group) await run(`find('.ih-area [aria-label="展开${group}"]')?.click();return true`)
    await check(
      'const b=buttons.find(b=>b.textContent.trim()===' +
        JSON.stringify(name) +
        '||b.getAttribute("aria-label")===' +
        JSON.stringify(name) +
        '); if(!b)return false; b.click();return true',
      '点击' + name,
    )
    if (navigate && await run('return !!find(".ih-drawer-trigger")')) {
      await check('const close=find(".ih-nav .ih-toggle");if(!close?.offsetWidth)return false;close.click();return true', '选中后手动关闭导航')
    }
  }
  const has = (s, title = s) => check('return text.includes(' + JSON.stringify(s) + ')', title)
  const fits = () => check('return page.scrollWidth<=page.clientWidth+1', '工作区没有横向溢出')
  const fill = async (selector, value) =>
    check(
      'const el=[...page.querySelectorAll(' +
        JSON.stringify(selector) +
        ')].find(e=>e.offsetWidth&&!e.matches(":disabled")&&!e.closest("details:not([open])")); if(!el)return false;' +
        'Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),"value").set.call(el,' +
        JSON.stringify(value) +
        ');' +
        'el.dispatchEvent(new Event(el.tagName==="SELECT"?"change":"input",{bubbles:true}));return true',
      '输入' + value,
    )
  await click('今日关注')
  await has('显示设置')
  if (process.env.DAILYSCREEN_REPLAY_HUB === '1') {
    await check(
      'return [...page.querySelectorAll(".ih-figures b")].filter(b=>b.offsetWidth).map(b=>b.textContent).join(",")==="36,30,8,2"',
      '12/23 方案信号 30、跟踪变化 8，合计 36 只，其中两只多重依据',
    )
    const displayTotal = n => check(`const panel=find('dialog.ih-display[open]')
      return panel?.querySelector('.ih-display-preview b')?.innerText===${JSON.stringify(n+' 只股票')}
        && panel.scrollWidth<=panel.clientWidth+1 && panel.querySelector('.ih-display-body').scrollWidth<=panel.querySelector('.ih-display-body').clientWidth+1`,
      '显示设置预览合并为 '+n+' 只，内容不横向溢出')
    await click('显示设置')
    await displayTotal(36)
    await check(`const modes=find('.ih-display [data-plan=volumeMove] .ih-display-options')
      if(modes?.children.length!==3 || modes.querySelector('[aria-pressed=true]')?.dataset.mode!=='changed')return false
      modes.querySelector('[data-mode="matched"]').click();return true`, '量价异动只提供三个互斥选项')
    await check(`return find('.ih-display [data-plan=volumeMove] [aria-pressed=true]')?.dataset.mode==='matched'`, '先预览全部符合')
    await capture('显示设置-' + surface)
    await click('取消')
    await click('显示设置')
    await displayTotal(36)
    await click('跟踪进展')
    await check(`const input=find('.ih-display-watch input')
      if(!input?.checked || !text.includes('失效条件触发'))return false
      input.click();return true`, '预览关闭批次显示')
    await displayTotal(30)
    await click('应用设置')
    await check(`return !find('dialog.ih-display[open]') && find('.ih-today .ih-heading b')?.innerText==='30 只股票'`, '关闭后只保留方案来源')
    await click('显示设置')
    await displayTotal(30)
    await click('跟踪进展')
    await click('恢复本页默认')
    await displayTotal(36)
    await click('应用设置')
    await check(`return !find('dialog.ih-display[open]') && find('.ih-today .ih-heading b')?.innerText==='36 只股票'`, '恢复跟踪进展并保留原有名单')
    await check(
      `const chart=find('.ih-quote[data-security="300695.SZ"] .ih-price-chart')
      return chart?.getAttribute('aria-label')?.includes('2026-12-23') && chart.querySelectorAll('rect').length>1
        && chart.querySelector('[data-marker="2026-12-17"][data-fixed=true]')!==null
        && chart.querySelector('[data-marker="2026-12-18"]')!==null && text.includes('67.87')`,
      '收盘和成交量图同时标出固定参照与滚动回踩起点',
    )
    await fits()
    await check(
      `const summary=find('.ih-today .ih-heading p').getBoundingClientRect()
      const actions=find('.ih-today .ih-heading .ih-actions').getBoundingClientRect()
      return summary.right<=actions.left || summary.bottom<=actions.top || actions.bottom<=summary.top`,
      '当日摘要和操作按钮互不遮挡',
    )
    if (surface === 'main') {
      await check(
        `const nav=find('.ih-nav')
        const positions=['.ih-area button','.ih-page-link','.ih-object strong'].map(q=>{
          const node=[...nav.querySelector(q).childNodes].find(n=>n.nodeType===3)
          const range=document.createRange()
          range.selectNodeContents(node)
          return range.getBoundingClientRect().left
        })
        return positions[1]-positions[0]===16 && positions[2]-positions[1]===16`,
        '工作区、页面和对象每级缩进 16 像素',
      )
      await verifyHubSidebarMotion(evaluate, assert, label)
    }
    await checkList('当日证券')
    await capture('关注-' + surface)
    await check(
      `const chart=find('.ih-price-chart')
      const bars=chart?.querySelectorAll('rect')
      if(!bars || bars.length<2 || !chart.getBoundingClientRect().width)return false
      const prev=bars[bars.length-2].getBoundingClientRect()
      chart.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,clientX:prev.left+prev.width/2}))
      return !chart.hasAttribute('aria-description') && !chart.hasAttribute('tabindex')`,
      '走势图支持指针查看且无键盘提示',
    )
    await check(
      'return find(".ih-price-chart")?.getAttribute("aria-label")?.includes("2026-12-22")',
      '查看前一日收盘，保留判定日',
    )
    await check('const chart=find(".ih-price-chart");if(!chart)return false;chart.dispatchEvent(new PointerEvent("pointerout",{bubbles:true}));return true','移出走势指针')
    await check('return find(".ih-price-chart")?.getAttribute("aria-label")?.includes("2026-12-23")', '回到判定日')
    await check(
      'find(".ih-today .ih-sample:nth-child(2)").click();return true',
      '点击第二只股票',
    )
    await check('return find(".ih-quote")?.dataset.security==="301446.SZ"', '切到福事特')
    await check('const list=find(".ih-today .ih-samples");list.scrollTop=36;return list.scrollTop===36', '滚动当日证券名单')
    await click('持续跟踪')
    await has('逐日依据')
    await click('今日关注')
    await check(
      'return find(".ih-quote")?.dataset.security==="301446.SZ" && find(".ih-today .ih-samples")?.scrollTop===36',
      '切页后恢复名单内部滚动位置和选中股票',
    )
    await click('下一页')
    await check(
      'return text.includes("2 / 3")&&find(".ih-quote")?.dataset.security==="002086.SZ"&&!find(".ih-samples").contains(document.activeElement)',
      '点击翻页切到下一页首只股票，不移动焦点到列表',
    )
    await click('上一页')
    await check(
      'return text.includes("1 / 3")&&find(".ih-quote")?.dataset.security==="300695.SZ"',
      '点击返回第一页首只股票',
    )
    const search = '[aria-label="查找当日证券"]'
    await fill(search, '兆丰')
    await fill('[aria-label="关注排序"]', 'name')
    const restore = () =>
      check(
        'return find(\'[aria-label="查找当日证券"]\')?.value==="兆丰" && find(\'[aria-label="关注排序"]\')?.value==="name" && text.includes("全部 2 条依据") && text.includes("兆丰股份") && text.includes("2026-12-23")',
        '保留排序、搜索、证券与两份相反依据',
      )
    await restore()
    await click('持续跟踪')
    await has('逐日依据')
    await click('今日关注')
    await restore()
    await capture('两条依据-' + surface)
    await click('当日方案名单')
    await check(
      'return text.includes("正在查看历史名单")&&[...page.querySelectorAll("[data-selected=true]")].some(el=>el.innerText.includes("兆丰股份"))',
      '原发布定位到兆丰股份',
    )
    await check(
      'return !find(".ds-monitor-head .ih-back, .ds-monitor-head .ih-origin-link") && !!find(".ih-content button.ih-origin-link")',
      '顶部没有通用返回，名单内保留业务来源',
    )
    await verifyCustomPerformance({ check, click, has, fill, fits, capture, surface })
    if (surface === 'main') {
      await check(`return !!find('.ds-monitor-date:disabled') && !find('.ds-monitor-head .ds-monitor-seg')`, '原发布锁定单日')
      await click('区间统计')
      await pickMonitoringDates(evaluate, '2026-12-21', '2026-12-23', surface)
      await check(`return find('.ds-monitor-head h2')?.textContent === '方案表现' &&
        find('.ds-monitor-date')?.dataset.start === '2026-12-21' && text.includes('回到方案看板')`,
        '从原发布进入周统计并保留来源')
      await click('回到方案看板')
      await check(`return text.includes('正在查看历史名单') && text.includes('回到今日关注') &&
        [...page.querySelectorAll('[data-selected=true]')].some(el => el.innerText.includes('兆丰股份'))`,
        '区间统计逐级返回原发布且保留选股')
      await click('区间统计')
      await pickMonitoringDates(evaluate, '2026-12-01', '2026-12-23', surface)
      await check(`return find('.ds-monitor-date')?.dataset.start==='2026-12-01'
        && find('.ds-monitor-date')?.dataset.end==='2026-12-23'&&!!find('.ps-main-kpis')`,
        'A1 所在月统计不越过原判定日')
      const custom = await pickMonitoringDates(evaluate, '2026-12-21', '2026-12-23', surface)
      assert(custom?.join('/')==='2026-12-21/2026-12-23', label+' · A1 自定义区间优先')
      await check(`return !!find('.ps-main-kpis') && text.includes('覆盖 2/3 日')`, 'A2 两日发布，一日无发布')
      await click('回到方案看板')
      await has('正在查看历史名单')
    }
    await click('走势墙')
    await check(
      'return find(\'button[aria-label="走势墙"]\')?.getAttribute("aria-pressed")==="true"',
      '切换同方案布局',
    )
    await check(`const box=find('.db-wall input[aria-label="选取兆丰股份"]')
      if(!box?.offsetWidth || box.checked)return false
      box.click();return true`, '在走势墙只勾选兆丰股份')
    for(const view of ['行情表','左右分栏','走势墙']){
      if (view==='左右分栏' && !await run('return !!find(\'button[aria-label="左右分栏"]:enabled\')?.offsetWidth')) continue
      await click(view)
      await check(`return find('button[aria-label="${view}"]')?.getAttribute('aria-pressed')==='true'
        && [...page.querySelectorAll('input[aria-label^="选取"]:checked')].filter(b=>b.offsetWidth).map(b=>b.ariaLabel).join()==='选取兆丰股份'`, view+'沿用同一勾选')
    }
    await run(`find('.db-wall input[aria-label="选取兆丰股份"]').click();return true`)
    await capture('回踩-' + surface)
    const picked = await run(`
      const card=[...page.querySelectorAll('.db-wall button')].find(el=>el.offsetWidth&&!el.innerText.includes('兆丰股份'))
      const name=card?.querySelector('.db-wall-name')?.textContent
      if(name)card.click()
      return name
    `)
    assert(!!picked, label + ' · ' + surface + ' · 在走势墙主动改选另一只股票')
    await check(
      `const s=find('dialog[open] .ih-drill summary');if(!s?.offsetWidth)return false;s.click();return true`,
      '展开逐日核对',
    )
    await check(
      `const drill=find('dialog[open] .ih-drill[open]')
      return drill?.innerText.includes('原发布')&&drill.innerText.includes('回踩量比')&&
        drill.innerText.includes('2026-12-23')&&drill.innerText.includes('判定原值')`,
      '查看原发布读数、起止日及未舍入数值',
    )
    await check(
      `const plot=find('dialog[open] .ih-drill svg')
      if (!plot?.getScreenCTM())return false
      const n=Number(plot.closest('[data-bars]').dataset.bars)
      const pt=new DOMPoint(156-152/(n-1),26).matrixTransform(plot.getScreenCTM())
      plot.dispatchEvent(new MouseEvent('click',{clientX:pt.x,clientY:pt.y,bubbles:true}))
      return n>2`,
      '点击图上前一交易日',
    )
    await check(
      `const drill=find('dialog[open] .ih-drill[open]')
      return drill?.querySelector('select')?.value==='2026-12-22'&&drill.innerText.includes('原版单股回算')
        &&drill.innerText.includes('进入等待缩量')&&drill.innerText.includes('2026-12-22')`,
      '原版单股回算与公开事件跟随日期',
    )
    const detailReady = `const heading=find('dialog[open] .ds-observation-security-heading')
      const ready=heading?.querySelector('[aria-label="刷新证券详情"]:enabled')
        && heading.innerText.includes('当前归类') && heading.innerText.includes('暂不关注')
        && find('dialog[open] .ih-drill[open] select')?.value==='2026-12-22'
      return ready && heading.innerText.includes`
    await check(detailReady + "('未加入观察组')", '详情分别显示当前归类和观察组')
    if (surface === 'main') {
      await click('调整观察关系')
      await click('保存观察关系')
      await check(detailReady + "('观察组 默认观察组')", '保存后立即显示组名，保留归类与核对日期')
      await click('刷新证券详情')
      await check(detailReady + "('观察组 默认观察组')", '手动刷新保留观察组与核对日期')
      await capture('观察关系-' + surface)
      await click('调整观察关系')
      await check(`const box=find('dialog.ds-group-popup[open] input:checked:enabled')
        if(!box)return false;box.click();return true`, '移出默认观察组')
      await click('保存观察关系')
      await check(detailReady + "('未加入观察组')", '移出后立即更新详情')
    }
    await click('关闭证券详情')
    await check(
      'return find(".db-wall [data-selected=true] .db-wall-name")?.textContent===' + JSON.stringify(picked),
      '关闭详情保留改选',
    )
    await click('查看原规则')
    await has(picked + ' · 发布依据', '工坊查看改选证券的原发布依据')
    await click('回到方案看板')
    await check(
      'return find(".db-wall [data-selected=true] .db-wall-name")?.textContent===' + JSON.stringify(picked),
      '工坊返回看板保留改选',
    )
    if (surface === 'main') {
      await click('左右分栏')
      await check(
        'return find(".db-split aside [aria-pressed=true]")?.innerText.includes(' +
          JSON.stringify(picked) +
          ')&&!!find(".db-split .db-detail")',
        '左右分栏共用所选证券与依据',
      )
      await click('走势墙')
    }
    if (await run('return !!find(".ds-monitor-date:disabled")')) await click('查看当前结果')
    const applied = await pickMonitoringDates(evaluate, '2026-12-22', undefined, surface)
    assert(applied?.[0] === '2026-12-22', label + ' · ' + surface + ' · 选取前一交易日')
    await click('按当前条件重新筛选')
    await check(
      `return text.includes('仅预览，不改变当日名单') && !find('.db-evaluate') &&
        !find('.db-root[aria-busy=true]') && !buttons.some(b=>b.innerText.includes('发起跟踪'))`,
      '历史日期只读重筛，不发布或发起跟踪',
    )
    await click('返回当日名单')
    await check(
      `const next=buttons.find(el=>el.closest('.db-near')&&el.textContent.trim()==='仅差缩量 12')
      if(!next)return false;next.click();return true`,
      '从零命中直接进入仅差缩量的 12 只证券',
    )
    await check(
      `return find('.db-slices')?.value==='near:shrink'&&text.includes('显示 12 只')`,
      '查看临界名单，保留原判定',
    )
    await click('行情表')
    await check(
      `return [...page.querySelectorAll('.db-quotes tbody tr')].filter(el=>el.innerText.includes('距门槛')).length===12`,
      '行情表逐股显示距离缩量门槛的差值',
    )
    await click('区间统计')
    await check(`return find('.ps [aria-label="观察截止日"]')?.value==='2026-12-22'
      &&find('[aria-label=仅差条件] tr[data-current=true]')?.innerText.includes('仅差缩量')`,
      'A3 历史仅差项定位到原日，默认不读后续行情')
    await click('延长至最新')
    await check(`return find('.ps-basis b')?.innerText.endsWith('2026-12-22')
      &&find('.ps-basis')?.innerText.includes('观察至 2026-12-23')`, 'A3 延长观察后判定终日不变')
    await click('回到方案看板')
    await check(`return find('.db-slices')?.value==='near:shrink'&&text.includes('显示 12 只')`,
      'A3 返回同日临界名单')
    await fits()
    await click('走势墙')
    await click('回到今日关注')
    await restore()
    await click('查看本轮依据')
    await has('逐日依据')
    await check(
      `const row=find('.ih-samples [aria-pressed=true]')
      const bounds=row?.parentElement.getBoundingClientRect(),box=row?.getBoundingClientRect()
      return row?.innerText.includes('兆丰股份')&&box.top>=bounds.top-1&&box.bottom<=bounds.bottom+1
        &&find('.ih-samples').querySelectorAll('button').length===12`,
      '同批成员可对照，选中的兆丰股份在名单可见范围内',
    )
    await check(
      'return text.includes("2026-12-22")&&text.includes("失效")&&text.includes("固定参照")',
      '固定批次发起日、失效与价格参照',
    )
    await fits()
    await checkList('逐股进度')
    await capture('跟踪-' + surface)
    await click('保存为研究方案')
    await has('新建研究方案')
    await check(
      'return text.includes("等量能")||!!page.querySelector(\'input[value="等量能"]\')',
      '阶段方法带回工坊',
    )
    await click('放弃编辑')
    await click('回到今日关注')
    await restore()
    await click('原规则 v1')
    await check(
      'return text.includes("只读")&&text.includes("原发布结果")&&text.includes("兆丰股份")&&!text.includes("确认保存")',
      '原规则只读，回放同一证券和原发布',
    )
    await fits()
    await capture('原规则-' + surface)
    await click('回到今日关注')
    await restore()
    await click('当日方案名单')
    await check(
      'return find(\'button[aria-label="走势墙"]\')?.getAttribute("aria-pressed")==="true"',
      '按方案保留布局',
    )
    await click('查看当前结果')
    await check(`return find('.ds-monitor-date')?.dataset.end==='2026-12-22'`,
      '退出原发布恢复看板原先选择，今日关注仍是 23 日')
    await click('时间状态 · 临时查看')
    await click('固定当前日期')
    await check(`const d=find('.ds-monitor-date')?.dataset
      return d?.timeState==='已固定' && d.end==='2026-12-22'`, '固定看板判定日')
    await check(`return !find('.db-root[aria-busy=true]') && text.includes('评估完成，当日没有符合条件的股票。')`,
      '22 日已发布零命中')
    await capture('固定判定日-' + surface)
    await pickMonitoringDates(evaluate, '2026-12-21', undefined, surface)
    await check(`return text.includes('2026-12-21 尚未发布') && !text.includes('评估完成，当日没有符合条件的股票。')`,
      '21 日未发布，不当作零命中')
    await capture('尚未发布-' + surface)
    await click('时间状态 · 临时查看')
    await click('回到已固定日期')
    await check(`return find('.ds-monitor-date')?.dataset.end==='2026-12-22'`, '临时查看后能回到固定日')
    await click('时间状态 · 已固定')
    await click('恢复跟随')
    await check(`return find('.ds-monitor-date')?.dataset.end==='2026-12-23' &&
      find('.ds-monitor-date')?.dataset.timeState==='跟随最新' &&
      !find('.db-root[aria-busy=true]') && text.includes('显示 8 只')`, '看板恢复跟随 23 日并读回 8 只证券')
    if (surface === 'main') {
      await check(
        `const nav=find('.ih-nav')
        const path=['.ih-area[data-current=true] > button','.ih-page-link[aria-current=page]','.ih-object[aria-pressed=true]']
          .map(q=>nav.querySelector(q))
        return path.every(el=>el?.offsetWidth) && new Set(path.map(el=>getComputedStyle(el).color)).size===3
          && !nav.querySelector('.ih-count-label, .db-counts')
          && [...nav.querySelectorAll('.ih-object')].every(b=>b.textContent===b.ariaLabel &&
            (!b.ariaDescription || b.ariaDescription===b.ariaLabel))`,
        '侧栏三级选中色不同，方案只显示名称，提示不含信号或符合计数',
      )
    }
    await click('条件与试调')
    await fill('[aria-label="缩量上限"]', '0.8')
    await click('试算变化')
    await has('符合 11', '试算符合数从 8 到 11')
    await check('return text.includes("新增 3")', '同日仅新增 3 只')
    await check(
      `const fields=find('.ih-tune-form .ih-fields')
      const edits=fields?.querySelectorAll('input[data-changed=true]')
      return edits?.length===1 && edits[0].getAttribute('aria-label')==='缩量上限'
        && edits[0].getAttribute('aria-description')==='原值 0.7倍'
        && (fields.clientWidth<850||new Set([...fields.querySelectorAll('input')].map(el=>el.offsetTop)).size===1)`,
      '仅标明改过的缩量上限和原值，宽屏同排查看七项参数',
    )
    if (surface === 'main') {
      await check(
        `const active=find('.ih-nav .ih-object[aria-pressed=true]')
        return active?.getAttribute('aria-label')==='候选池回踩' && !active.querySelector('.db-counts')`,
        '试调保留当前方案标记，不在侧栏添加计数',
      )
    }
    await fits()
    await capture('试调-' + surface)
    await click('新增 3')
    await check(
      `const rows=[...page.querySelectorAll('.ih-diff-members .ih-actions button')]
      return rows.length===3&&rows.some(b=>b.innerText.includes('光洋股份')&&b.innerText.includes('002708.SZ'))`,
      '试调差异同列证券简称和代码',
    )
    await click('新增 3')
    await click('关闭条件与试调')
    await click('带入试调看区间')
    await check(`return find('.ps-trial [aria-label=缩量上限]')?.value==='0.8' &&
      text.includes('缩量上限 0.7 → 0.8') && !!find('[aria-label=名单差异]')`,
      'A4 看板临时值带入同版区间试算', 60000)
    await click('关联跟踪')
    await check(`return text.includes('查看本轮') && text.includes('手动发起 · 候选池回踩 v1')`,
      'C2 临时试算只查看实际发起的原版跟踪')
    await click('回到方案表现')
    await check(`return text.includes('缩量上限 0.7 → 0.8') && !!find('[aria-label=名单差异]')`,
      'A5 关联跟踪返回后仍为本次临时试算', 60000)
    await click('回到方案看板')
    await check(`return text.includes('临时试调') && text.includes('退出试调')`,
      'A5 恢复看板临时试调')
    await click('看历史实际')
    await check(`return find('.ps [aria-label=统计依据]')?.value==='' && find('.ps-main-kpis') &&
      !text.includes('缩量上限 0.7 → 0.8')`, 'A4 查看历史实际不应用临时值')
    await click('回到方案看板')
    await click('条件与试调')
    await check(`return find('.ih-tune-form [aria-label=缩量上限]')?.value==='0.8' &&
      !text.includes('应用到当前方案')`, 'A5 返回继续编辑临时值，重新预览前不能应用')
    await click('恢复原值')
    await check(
      'return !find(".ih-tune-form") && (find(".db-common")?.innerText.includes("8") || [...page.querySelectorAll("option")].some(el=>el.textContent.includes("全部符合 · 8")))',
      '恢复原值和 8 只原名单',
    )
    await click('更多操作')
    await click('在工坊管理方案')
    await click('历史名单')
    await has('查看名单')
    await has('仅预览，不覆盖原结果')
    await check('return !find(".ih-history-list") && find(".ih-history-current")?.innerText.includes("符合 8 只")',
      '打开只展示当日名单')
    await click('查看变化')
    await check(`const rows=page.querySelectorAll('.ih-history-list > .ih-head')
      return rows.length===2 && rows[0].innerText.includes('新增 1') && rows[1].innerText.includes('首次名单')`,
      '连续同名单更正折叠，保留首次与实际新增')
    await check(`const el=find('.ih-history-list summary'); el?.click(); return !!el`, '展开新增股票')
    await check(`return !!find('.ih-history-list details[open] button')?.offsetWidth`, '可直接查看新增证券')
    await fits()
    await capture('历史名单-' + surface)
    await click('全部评估 · 6')
    await check(`return page.querySelectorAll('.ih-history-list > .ih-head').length===5`, '完整记录每页五条')
    await check(`const b=find('.ih-history-list [aria-label="下一页"]'); b?.click();return !!b`, '翻到历史末页')
    await check(`return find('.ih-history-list')?.innerText.includes('第 1 次')`, '按倒序回到首次评估')
    await pickMonitoringDates(evaluate, '2026-12-22', undefined, surface)
    await check(`return find('.ih-history-current')?.innerText.includes('2026-12-22') && !find('.ih-history-list')`,
      '顶部切换交易日同步历史名单，收起旧明细')
    await pickMonitoringDates(evaluate, '2026-12-23', undefined, surface)
    await check(`return find('.ih-history-current')?.innerText.includes('2026-12-23')`, '回到最新交易日')
    await click('按此版本试算')
    await has('正在查看指定版本试算 · 方案 v1')
    await click('更多操作')
    await click('在工坊管理方案')
    await click('历史名单')
    await click('查看名单')
    await has('正在查看历史名单 · 方案 v1')
    await click('查看当前结果')
    await click('统计复盘')
    await click('跟踪复盘')
    await check(`const r=find('.ds-monitor-date')?.dataset
      return r?.owner==='review' && Date.parse(r.end)-Date.parse(r.start)===89*86400000 &&
        find('[aria-label=跟踪观察截止日]')?.value===''`, '跟踪复盘默认近 90 个自然日发起，独立观察至最新')
    await check(
      'return text.includes("12 轮") && text.includes("确认率") && text.includes("已按条件结束 8 轮")',
      '跟踪以 12 个逐股轮次为分母分列结局',
    )
    await check(
      'return find(".ih-batch .ih-bar")?.getAttribute("aria-label")==="等待中 4 轮，已失效 8 轮"',
      '按发起批次对照等待与失效',
    )
    await capture('批次复盘-' + surface)
    await click('查看本轮')
    await has('逐日依据')
    await fill('[aria-label="证券、目标或发起日"]', '兆丰')
    await check(
      'return text.includes("逐股进度 1 轮") && text.includes("已按条件结束 1 轮") && find(".ih-quote")?.dataset.security==="300695.SZ"',
      '搜索限定复盘分母和价格依据',
    )
    await click('今日关注')
    await restore()
    await click('跟踪复盘')
    await check(
      `return find('[aria-label="证券、目标或发起日"]')?.value==='兆丰' && text.includes('逐股进度 1 轮')`,
      '侧栏切回后保留批次、筛选和返回来源',
    )
    await click('回到批次列表')
    await click('已失效 8 轮')
    await has('逐股进度 8 轮')
    await has('已按条件结束 8 轮')
    await click('回到批次列表')
    await has('查看本轮')
    await click('方案表现')
    await check(`const r=find('.ds-monitor-date')?.dataset
      return r?.owner==='performance' && !r.temporary && r.start==='2026-09-23' && r.end==='2026-12-23'`,
      '侧栏独立进入方案表现时不继承看板试看的日期和周期')
    await useTwentyDays({ click, fill, surface })
    if (surface === 'main') await run('find(\'.ih-node [aria-label="展开方案表现"]\')?.click();return true')
    if (surface === 'main') {
      await check(
        'return !!find(".ih-node[data-current=true] + .ih-objects .ih-object[aria-pressed=true]") && !find(".ih-nav .db-counts, .ih-nav .ih-count-label")',
        '方案表现侧栏保留当前方案选中标记，不展示计数',
      )
    }
    await click('按每日名额比较方案')
    await check(
      `const plans=[...page.querySelectorAll('.ih-comparison-plans input')];
      const keys=['volumeMove','steadyRise','drawdownRepair'];
      for (const c of plans) if(c.checked!==keys.includes(c.value))c.click();
      return plans.filter(c=>c.checked).length===3`,
      '以三份原始方案作相同名额对照',
    )
    // 侧栏会恢复前一步的试算基准，这里显式选择三方案的历史发布。
    await fill('[aria-label="比较依据"]', 'actual')
    await fill('[aria-label="每日名单"]', 'matched')
    await fill('[aria-label="后续交易日数"]', '1')
    await click('比较所选方案')
    await has('原发布 · 合计阅读')
    await check(
      'return text.includes("合计阅读 58 个证券日")&&[...page.querySelectorAll(".ih-comparison-row")].filter(e=>e.innerText.includes("已选 20")).length===3',
      '两个原发布日各取前十只，扣除两次重复后合计 58 个证券日',
    )
    const comparisonChecks = { check, click, fill, capture, fits, surface }
    await checkOverlap(comparisonChecks)
    if (surface === 'main') {
      await fill('[aria-label="比较依据"]', 'replay')
      // 极低门槛只为覆盖超出单帧的明细规模，所有具备后续行情的证券日都会进入对照。
      await fill('[aria-label="期末涨幅至少（%）"]', '-99')
      await click('比较所选方案')
      await click('取消比较')
      await click('比较所选方案')
      await has('统一回算 · 合计阅读 221 个证券日')
      await has('重复占用 10 个名额')
      await has('漏选 1413')
      await check(
        'return !!find(".ih-node[data-current=true] + .ih-objects .ih-board-tabs")&&!find(".ih-board-tabs [aria-pressed=true]")',
        '跨方案比较时侧栏不误选原先的单方案',
      )
      await capture('方案比较-' + surface)
      await checkMisses(comparisonChecks)
      await click('漏选 1413')
      await has('000039.SZ')
      await click('下一页')
      await check(
        'const b=find(".ih-comparison-sample");if(!b?.innerText.includes("002043.SZ"))return false; b.click();return true',
        '从超过单帧的漏选结果打开第二页的具体证券',
      )
      await has('正在查看指定版本试算 · 方案 v1')
      await has('002043.SZ')
      await click('回到比较结果')
      await check(
        'return find(".ih-comparison-sample")?.innerText.includes("002043.SZ")&&text.includes("2 / 71")',
        '回到原比较的第二页',
      )
      await click('跟踪复盘')
      await has('查看本轮')
      await click('方案表现')
      await check(
        'return find(".ih-comparison-sample")?.innerText.includes("002043.SZ")&&text.includes("2 / 71")',
        '侧栏切回后仍在同一份比较的第二页',
      )
    }
    await checkVersions(comparisonChecks)
    await click('返回单方案统计')
    await click('业务统计')
    await click('业务概览')
    if (surface === 'session') await check(`const range=find('.ds-monitor-date')?.dataset
      const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date())
      return range?.end===today && Date.parse(today)-Date.parse(range.start)===29*86400000 &&
        page.querySelectorAll('[aria-label=业务分期记录] tbody tr').length===30`,
      'C1 首次打开业务统计即按含今天的近 30 个自然日读取')
    const dates=await pickMonitoringDates(evaluate,'2026-12-19','2026-12-23',surface)
    assert(dates?.join('/')==='2026-12-19/2026-12-23',label+' · C2 周末开始的业务区间')
    await check(`const week=buttons.find(b=>b.closest('[aria-label=统计粒度]')&&b.textContent.trim()==='周')
      if(!week)return false;week.click();return true`,'C1 选择周分期')
    await check(`const tab=buttons.find(b=>b.closest('[aria-label=业务统计分类切换]')&&b.innerText==='归类')
      if(!tab || page.querySelectorAll('[aria-label=业务分期记录] tbody tr').length!==2)return false
      tab.click();return true`, 'C1 查看归类统计')
    await check(`const period=find('.bs-status select')
      const states=[...page.querySelectorAll('.bs-status .ds-monitor-kpis > *')]
      if (period?.options.length!==2 || states.length!==7 ||
        new Set(states.map(el=>el.offsetTop)).size>(find('.bs-status').clientWidth>680?1:2)) return false
      period.selectedIndex=0;period.dispatchEvent(new Event('change',{bubbles:true}));return true`,
      'C1 七项状态随栏宽排成一到两行，切换期末时点')
    await check(`return find('.bs-status select')?.selectedIndex===0 &&
      find('[aria-label=归类统计] .ds-review-count')?.innerText==='2026-12-20'`,
      'C1 状态分布与下方占比图共用该周末日期')
    await click('业务概览')
    await check(`const rows=page.querySelectorAll('[aria-label=业务分期记录] tbody tr')
      if(rows.length!==2||!rows[1].innerText.includes('12-21'))return false
      rows[0].querySelector('button').click();return true`,'C1 首尾周截到业务范围')
    await check(`return text.includes('该区间没有交易日') && find('.bs-period button')?.disabled`,
      'C2 周末没有判定日')
    await check(`const row=find('[aria-label=业务分期记录] tbody tr:nth-child(2) button')
      if(!row)return false;row.click();return true`,'选择 21 至 23 日')
    await check(`const el=find('[aria-label=同期方案]')
      const option=[...el.options].find(o=>o.text==='候选池回踩')
      if(!option||!text.includes('3 个交易日'))return false
      el.value=option.value;el.dispatchEvent(new Event('change',{bubbles:true}));return true`, 'C2 仅传承业务日期')
    await fits()
    await check(`const box=find('.ds-business-range')
      if (!box || box.scrollWidth>box.clientWidth+1) return false
      const y=s=>box.querySelector(s).getBoundingClientRect().top
      return Math.abs(y('.bs-toolbar nav')-y('.bs-refresh'))<5 &&
        (box.clientWidth<800 || (Math.abs(y('.bs-grain')-y('.bs-refresh'))<5 &&
          Math.abs(y('[aria-label=同期区间]')-y('.bs-period button'))<5 &&
          y('.bs-period button')>y('.bs-refresh')))`, 'C1 业务分类与刷新同行，宽栏分期和同期方案合计两行')
    await capture('业务分期-'+surface)
    await click('查看同期方案')
    await check(`return text.includes('候选池回踩') && text.includes('回到业务统计') && text.includes('覆盖 2/3 日')
      && find('[aria-label=观察截止日]')?.value==='2026-12-23' && find('[aria-label=判定日观察组]')?.value===''`,
      'C2 21 至 23 日查候选池回踩，范围不继承观察组')
    await click('全部符合')
    await check(`return find('.ps-main-kpis .db-link')?.innerText==='0 / 8'`, 'C2 同期名单为 8 只')
    await click('关联跟踪')
    await check(`return find('.ds-monitor-date')?.dataset.start==='2026-12-21' &&
      find('.ds-monitor-date')?.dataset.end==='2026-12-23' && find('[aria-label=跟踪观察截止日]')?.value==='2026-12-23' && text.includes('手动发起 · 候选池回踩 v1')`,'C3 关联真实发起版本')
    await fill('[aria-label=发起来源]','automatic')
    await has('没有对应的真实批次')
    await fill('[aria-label=发起来源]','manual')
    await check(`return text.includes('12 轮') && text.includes('已按条件结束 8 轮')`,'C3 手动关联方案不归为自动')
    await check(`const b=find('.ih-figures [data-status=invalidated]');if(!b)return false;b.click();return true`,'C3 筛选已失效')
    await check(`return text.includes('命中 8 / 12 轮') && text.includes('已按条件结束 8 轮') &&
      find('.ih-batch .ih-bar')?.ariaLabel.includes('等待中 4 轮')`,'C3 同批其他结局与确认率保留')
    await capture('关联批次-'+surface)
    await click('查看本轮')
    await check(`return text.includes('逐日依据') && text.includes('固定参照') && text.includes('原发起记录与首次结局')
      && !find('.ih-round-actions .ih-display-trigger') && !buttons.some(b=>b.innerText==='主动结束')`, 'C2 逐股核对只读依据')
    await click('回到批次列表')
    await check(`return text.includes('命中 8 / 12 轮')&&find('[aria-label=发起来源]')?.value==='manual'`, 'C2 返回原批次筛选')
    await click('回到方案表现')
    await check(`return find('.ps-main-kpis .db-link')?.innerText==='0 / 8' && text.includes('覆盖 2/3 日')`, 'C2 返回原方案与名单')
    await click('回到业务统计')
    await check(`return find('.bs-table tr[data-current=true]')?.innerText.includes('12-21') &&
      find('[aria-label=同期方案]')?.selectedOptions[0].text==='候选池回踩'`, 'C2 返回选中的原业务分期')
  }
  await click('策略工坊')
  await click('研究方案库')
  if (process.env.DAILYSCREEN_REPLAY_HUB === '1') {
    await check(
      `const list = [...page.querySelectorAll('.ih-library-links button')].find(b=>b.textContent.trim()==='查看全部方案')
       if (!list?.offsetWidth || !text.includes('方案详情 · 只读')) return false
       list.click(); return true`,
      '工坊恢复上次查阅发布记录的方案，从详情返回全部方案',
    )
  }
  await has('新建研究方案')
  await capture('研究方案库-' + surface)
  const follow = (selector, title) => check(
    `const b=find('${selector}');if(!b?.offsetWidth)return false;b.click();return true`, title)
  await follow('.ih-plan-menu > button', '展开方案操作')
  await has('派生方案')
  await capture('方案操作-' + surface)
  await follow('.ih-plan-menu > button', '收起方案操作')
  await follow('.ih-plans-row .ih-catalog-name button', '打开研究方案')
  await has('方案详情 · 只读')
  await has('试算结果')
  await capture('方案详情-' + surface)
  await follow('.ih-plan-basis button', '按方案引用版本联动规则')
  await check(`const a=[...page.querySelectorAll('.ih-library-links button')]
    if(!find('.ih-rule-desk')||a.length!==2||!a[0].innerText.startsWith('回到')||a[1].innerText.trim()!=='查看全部规则')return false
    return a[0].offsetHeight>0 && a[0].offsetHeight===a[1].offsetHeight &&
      ['color','backgroundColor','borderColor','fontWeight'].every(k=>getComputedStyle(a[0])[k]===getComputedStyle(a[1])[k])`,
    '返回来源方案和查看全部规则同等可见')
  await capture('联动规则-' + surface)
  await check(`const links=[...page.querySelectorAll('.ih-rule-metrics button')]
    return links.length===5 && links.some(b=>b.innerText.includes('收盘突破 v1')) &&
      [1,2].every(n=>links.some(b=>b.innerText.includes('两段均量与量比 v1')&&b.innerText.includes('近期窗口 '+n+'交易日')))`,
    '量价异动按单日、两日和突破窗口分别绑定指标')
  await follow('.ih-rule-metrics button', '从规则查阅指标')
  await check(`return find('.ih-metric-view [aria-label="观察周期"]')?.value==='1' &&
    find('.ih-metric-view .ih-evidence small')?.innerText.includes('观察周期 1交易日') &&
    buttons.some(b=>b.closest('.ih-metric-view')&&b.textContent.includes('量价异动 v1'))`,
    '联动档案使用单日窗口且反查到内置规则')
  await capture('指标引用-' + surface)
  await follow('.ih-library-links button:first-child', '回到原规则')
  await check('return !!find(".ih-rule-desk")', '恢复原规则')
  await follow('.ih-library-links button:first-child', '回到原方案')
  await has('方案详情 · 只读')
  await follow('.ih-library-links button:last-child', '回到研究方案库')
  await has('新建研究方案')
  await click('规则库')
  if (await run('return !!find(".ih-rule-desk")')) await click('查看全部规则')
  await has('新建规则')
  await follow('.ih-rules-row [aria-expanded]', '展开规则引用的方案')
  await check('return !!find(".ih-plan-links button")?.offsetWidth', '规则行列出实际引用方案')
  await capture('规则库-' + surface)
  await click('指标库')
  await has('创造指标')
  if (surface === 'main') {
    await check(`return ['plans','rules','metrics'].every(s=>find('.ih-page-link[data-section='+s+']')?.ariaExpanded===null)`,
      '三库为二级入口，资源留在内容区')
    const expanded = `['策略工坊','选股监控'].every(s=>find('.ih-area [aria-label="'+s+'"]')?.ariaExpanded==='true')`
    await click('选股监控')
    await check(`return ${expanded} && find('.ih-area [aria-label="选股监控"]').ariaCurrent==='true'`, '进入已展开的选股监控')
    await click('策略工坊')
    await check(`return ${expanded} && find('.ih-page-link[data-section=metrics]').ariaCurrent==='page'`, '进入已展开的策略工坊并恢复指标库')
    await click('策略工坊')
    await check(`return find('.ih-area [aria-label="策略工坊"]').ariaExpanded==="false"`, '单击当前工作区标题关闭目录')
    await click('策略工坊')
    await check('return ' + expanded, '再点标题恢复原有下级目录')
  }
  await fits()
  await capture('指标库-' + surface)
  if (surface === 'main') {
    await check(`const pane=find('.ih-metric-pane')
      return pane?.innerText.includes('稳步上升 v1') && pane.innerText.includes('直接引用 v1')`,
      '趋势拟合按固定版本反查稳步上升')
    await check('const el=find(".ih-metric-directory");el.scrollTop=30;return el.scrollTop>=29', '滚动指标库')
    if (process.env.DAILYSCREEN_REPLAY_HUB === '1') {
      await fill('.ih-metric-pane [aria-label=从引用方案查看读数分组]','0')
      await check(`return text.includes('来自趋势拟合') && find('[aria-label=分组字段]')?.value==='read:slopePct'`,
        'B2 从指标库查看稳步上升实际引用的日斜率',60000)
      await click('回到指标库')
      await check('return find(".ih-metric-directory").scrollTop>=29', 'B2 从分组回到原引用位置')
    }
    await click('研究方案库')
    await has('新建研究方案')
    await click('新建研究方案')
    await fill('[aria-label="方案名称"]', '临时方案')
    await click('规则库')
    await has('有尚未保存的修改')
    await click('继续编辑')
    await check('return find(\'[aria-label="方案名称"]\')?.value==="临时方案"', '继续编辑保留草稿')
    await click('放弃编辑')
    await click('放弃修改并离开')
    await has('新建研究方案')
    await click('指标库')
    await check('return find(".ih-metric-directory").scrollTop>=29', '切页后恢复指标库阅读位置')
    await run('find(".ih-metric-directory").scrollTop=0;return true')
  }
  await click('趋势稳不稳')
  await check(
    `const topics=find('.ih-questions'),input=find('[aria-label="查找指标"]')
    return input?.value===''&&topics.querySelector('[aria-pressed=true]')?.textContent==='趋势稳不稳'&&text.includes('趋势拟合')
      && (topics.parentElement.clientWidth<940
        ||new Set([...topics.querySelectorAll('button')].map(el=>el.offsetTop)).size===1)`,
    '按问题筛选指标，宽屏单行显示各个问题',
  )
  await click('趋势稳不稳')
  await check('return find(\'[aria-label="查找指标"]\')?.value===""', '再点已选问题恢复全部指标')
  if (process.env.DAILYSCREEN_REPLAY_HUB === '1') {
    await fill('[aria-label="查找指标"]', '趋势拟合')
    await check('const b=find(".ih-metric-pane .ih-inline-link");const target=b?.offsetWidth?b:find(".ih-metric-directory button");if(!target?.offsetWidth)return false;target.click();return true','进入指标档案')
    await check(
      'return text.includes("残差波动率")&&text.includes("窗口首尾涨幅")&&text.includes("最少 20 根")&&text.includes("中位")',
      '同一拟合多读数、有效分母和样本窗口',
    )
    await fill('[aria-label="观察周期"]', '30')
    await has('最少 30 根', '档案试调只影响当前分布和个股')
    await check(`return find('.ih-metric-view .ih-evidence small')?.innerText.includes('观察周期 30交易日') &&
      text.includes('默认 观察周期 20交易日')`, '公式跟随试调窗口，保留原默认值')
    await fits()
    await click('恢复默认')
    await has('最少 20 根')
    await fill('[aria-label="核对证券"]', '300695.SZ')
    await check(
      `return find('.ih-bin-label')?.textContent.includes('兆丰股份')
        && !!find('.ih-histogram [data-active=true]')`,
      '核对证券与分布区间同步切换',
    )
    if (surface === 'main') {
      await fill('[aria-label="观察周期"]', '30')
      await has('最少 30 根')
      await click('用此指标建规则')
      await click('读数')
      await has('可用读数 · 4', '引用趋势拟合全部四个读数')
      await click('放弃规则编辑')
      await check(`return find('[aria-label="核对证券"]')?.value==='300695.SZ' && text.includes('最少 30 根')`,
        '放弃建规则后仍在原指标试调状态')
      await verifyStudio({ check, checkList, fill, click, has, fits, capture })
    }
  }
  await click('选股监控')
  if (process.env.DAILYSCREEN_REPLAY_HUB === '1') {
    if (surface === 'main') await verifyExternal({ evaluate, click, check, has, capture })
    else await verifyManual({ check, click, has, fill, capture })
  }
}

async function verifyExternal({ evaluate, click, check, has, capture }) {
  const workbench = '[data-dailyscreen-surface="main"].dailyscreen-workbench'
  const at = (f) =>
    evaluate(
      '(()=>{const w=document.querySelector(' + JSON.stringify(workbench) + ');return (' + f + ')(w)})()',
    )
  const act = async (f, title) => {
    if (!(await poll(() => at(f), 10000, 120))) {
      await capture('失败-跟踪来源')
      throw Error(title + ' · ' + JSON.stringify(await at((w) => w.innerText.slice(0, 300))))
    }
  }
  const nav = (title) =>
    act(
      'w=>{const el=[...w.querySelectorAll(".ds-nav button")].find(b=>b.offsetWidth&&(b.getAttribute("aria-label")??b.textContent).trim()===' +
        JSON.stringify(title) +
        ');el?.click();return !!el}',
      title,
    )
  const external = () =>
    act((w) => {
      const el = [...w.querySelectorAll('button')].find(
        (b) =>
          b.offsetWidth && !b.disabled && b.innerText.trim() === '发起跟踪' && !b.closest('.ds-monitor-page'),
      )
      el?.click()
      return !!el
    }, '从当前工作区发起跟踪')
  const state = () =>
    evaluate(`(async()=>{
    const read=route=>fetch('/dailyscreen/api/'+route).then(r=>r.json())
    const q=await read('candidates?limit=1')
    const watch=await read('observation')
    return [q.current?.candidateId,q.position,q.navigationRevision,q.filters,q.sort,watch.state,watch.navigationRevision]
  })()`)
  const inspect = async (source, ids) => {
    await check(
      'return [...page.querySelectorAll("input")].some(el=>el.offsetWidth&&el.value.includes(' +
        JSON.stringify(source) +
        '))&&[...page.querySelectorAll("textarea")].some(el=>el.offsetWidth&&el.value.trim().split(/\\s+/).sort().join(" ")===' +
        JSON.stringify(ids.slice().sort().join(' ')) +
        ')',
      source + ' · 带入 ' + ids.length + ' 只原始成员',
    )
    await click('核对成员与参照')
    await has('发起前核对 · 2026-12-23 · ' + ids.length + ' 只')
    await click('取消')
    await has('显示设置')
  }
  await click('今日关注')
  await has('显示设置')
  const positions = await state()
  await act((w) => {
    const el = w.querySelector('.ds-monitor-page input[aria-label="查找当日证券"]')
    if (!el) return false
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '兆丰')
    el.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  }, '查找兆丰')
  await has('全部 2 条依据')
  await click('查看完整 K 线')
  await act(
    (w) => !!w.querySelector('dialog.ds-security-detail[open] .ds-market-chart[aria-label="兆丰股份 行情图"]'),
    '证券详情',
  )
  await external()
  await inspect('证券详情', ['300695.SZ'])
  if (JSON.stringify(await state()) !== JSON.stringify(positions)) throw Error('证券详情改变了业务位置')
  console.log('   ✓ 外部证券详情核对前后，候选、观察位置与导航版本不变')
  await nav('候选归类')
  await act((w) => {
    const group = w.querySelector('.ds-candidate-tools')
    const button = [...(group?.querySelectorAll('button') ?? [])].find(
      (b) =>
        b.offsetWidth &&
        (b.textContent.trim() === '列表' || b.getAttribute('aria-label')?.startsWith('切换到列表')),
    )
    if (w.querySelector('[data-candidate-list]')?.offsetWidth) return true
    button?.click()
    return !!button
  }, '显示候选列表')
  await act((w) => {
    const boxes = [...w.querySelectorAll('[data-candidate-list] tbody input[type=checkbox]:enabled')].filter(
      (e) => e.offsetWidth,
    )
    if (boxes.length < 2) return false
    if (!boxes[0].checked) boxes[0].click()
    return true
  }, '勾选第一只候选')
  await act((w) => {
    const b = w.querySelectorAll('[data-candidate-list] tbody input[type=checkbox]:enabled')[1]
    if (!b) return false
    if (!b.checked) b.click()
    return true
  }, '勾选第二只候选')
  const ids = await at((w) =>
    [...w.querySelectorAll('[data-candidate-list] tr:has(input:checked) [data-open-candidate]')].map(
      (e) => e.closest('tr').dataset.candidateId,
    ),
  )
  if (ids.length !== 2) throw Error('应勾选两只实际证券 ' + JSON.stringify(ids))
  await external()
  await inspect('候选列表', ids)
  await nav('自选观察')
  await act(
    (w) => !!w.querySelector('.ds-observation-stock-tools button[aria-label="添加到会话…"]:enabled, .ds-observation-stock-tools button[aria-label="添加到当前会话"]:enabled')?.offsetWidth,
    '观察列表',
  )
  const observed = await evaluate(
    `fetch('/dailyscreen/api/observation').then(r=>r.json()).then(r=>r.stocks.map(s=>s.securityId))`,
  )
  await external()
  await inspect('观察', observed)
}

async function verifyManual({ check, click, has, fill, capture }) {
  await click('今日关注')
  await fill('[aria-label="查找当日证券"]', '兆丰')
  await has('全部 2 条依据')
  await click('当日方案名单')
  await check(
    'const b=buttons.find(el=>el.innerText.trim()==="发起跟踪 · 8 只"); if(!b)return false;b.click();return true',
    '从原名单发起 8 只',
  )
  await click('核对成员与参照')
  await has('发起前核对 · 2026-12-23 · 8 只')
  await has('2026-12-18', '逐股锁定本次回踩的价格起点')
  await capture('手工跟踪')
  await check(
    'const el=find(\'[aria-label="处理重叠成员"]\'); if(el){el.value="separate";el.dispatchEvent(new Event("change",{bubbles:true}))}; return true',
    '核对重叠名单',
  )
  await click('确认发起跟踪')
  await check(
    'return text.includes("8 轮")&&text.includes("8 只证券")&&text.includes("逐日依据")&&text.includes("等待中")',
    '新批次独立保留 8 只，发起日不提前确认',
  )
  await click('全部批次')
  await has('20 轮', '原来的 12 轮与新开的 8 轮同时可查')
}

async function verifyStudio({ check, checkList, fill, click, has, fits, capture }) {
  const expand = (title) =>
    check(
      'const el=[...page.querySelectorAll("summary")].find(e=>e.offsetWidth&&e.innerText.startsWith(' +
        JSON.stringify(title) +
        ')); if(!el)return false; if(!el.parentElement.open)el.click(); return true',
      '展开' + title,
    )
  const count = (n) =>
    check(
      'return [...page.querySelectorAll(".ih-figures b")].filter(b=>b.offsetWidth)[1]?.innerText==="' +
        n +
        '"',
      '同日试算符合 ' + n + ' 只',
    )
  const trial = async (n) => {
    await click('试算并核对')
    await count(n)
  }
  await click('规则库')
  await fill('[aria-label="查找规则"]', '稳步上升')
  await check('const b=find(".ih-rules-row .ih-catalog-name button");if(!b?.offsetWidth)return false;b.click();return true','打开规则详情')
  await count(45)
  await checkList('试算证券')
  await click('派生规则')
  await expand('量缩')
  await fill('[aria-label="量缩用作入选条件"]', 'trend')
  await trial(7)
  await expand('稳步向上')
  await check(
    'const el=[...page.querySelectorAll("details[open]")].find(e=>e.offsetWidth&&e.querySelector("summary").innerText.startsWith("稳步向上"));const b=buttons.find(b=>el?.contains(b)&&b.innerText==="移除");if(!b)return false;b.click();return true',
    '移除原斜率门槛',
  )
  await trial(11)
  await check('return text.includes("新增 4")&&text.includes("移出 38")', '新增 4 只、移出 38 只')
  await fits()
  await capture('派生稳步上升')
  await click('移出 38')
  await check(
    `const panel=find('.ih-diff-members')
    if(!panel?.innerText.includes('1 / 5')||panel.querySelectorAll('.ih-actions b').length!==8)return false
    panel.querySelector('[aria-label=下一页]').click();return true`,
    '长差异名单按页展示证券名和代码',
  )
  await check('return find(".ih-diff-members")?.innerText.includes("2 / 5")', '单独翻阅移出名单')
  await click('新增 4')
  await check(
    'return find(".ih-diff-members")?.querySelectorAll(".ih-actions button").length===4',
    '换到新增名单时从第一只开始',
  )
  await click('新增 4')
  await click('参数联动')
  const period = async (n) => {
    await check(
      'const p=[...page.querySelectorAll(".ih-group")].find(p=>p.offsetWidth&&p.innerText.includes("回归窗口"));const s=p?.querySelector("summary");if(!s)return false;if(!s.parentElement.open)s.click();return true',
      '展开观察周期约束',
    )
    await fill('.ih-group details[open] input[type=number]', String(n))
  }
  await period(30)
  await has('4 处引用')
  await click('读数')
  await expand('前后半窗量比')
  await fill('details[open] [aria-label="观察周期（交易日） · 绑定参数"]', '')
  await click('参数联动')
  await period(22)
  await has('3 处引用')
  await click('读数')
  await check(
    'return [...page.querySelectorAll("summary")].filter(e=>e.offsetWidth&&e.innerText.includes("22")).length>=3&&[...page.querySelectorAll("summary")].some(e=>e.offsetWidth&&e.innerText.startsWith("前后半窗量比")&&e.innerText.includes("30"))',
    '三项联动到 22 日，解绑项保持 30 日',
  )
  await click('放弃规则编辑')
  await click('放弃修改并离开')
  await count(45)
  await fill('[aria-label="查找试算证券"]', '300')
  await verifyNested({ check, fill, click, has, fits, capture })
}

async function verifyNested({ check, fill, click, has, fits, capture }) {
  await click('研究方案库')
  await click('新建研究方案')
  await fill('[aria-label="方案名称"]', '重点组回踩 · 联调')
  await fill('[aria-label="研究范围"]', 'state')
  await click('从缩量回踩新建')
  await fill('[aria-label="规则名称"]', '回踩与临时读数')
  await click('读数')
  await click('新建临时指标')
  await fill('[aria-label="指标名称"]', '仅此规则的收盘')
  await click('仅在本规则试算')
  await has('临时使用，不进入指标库')
  await click('带回规则')
  await has('可用读数 · 6')
  await click('新建临时指标')
  await fill('[aria-label="指标名称"]', '本次放弃')
  await click('放弃指标编辑')
  await click('确认放弃')
  await has('可用读数 · 6')
  await click('试算并核对')
  await has('保存前核对 · 回踩与临时读数')
  await click('保存并带回')
  const original = () =>
    check(
      'return find(\'[aria-label="方案名称"]\')?.value==="重点组回踩 · 联调"&&find(\'[aria-label="研究范围"]\')?.value==="state"&&text.includes("缩量上限")',
      '保留上层方案名、范围与派生参数',
    )
  await original()
  await click('新建规则')
  await fill('[aria-label="规则名称"]', '放弃整条规则')
  await click('放弃规则编辑')
  await click('确认放弃')
  await original()
  await check(
    'const s=[...page.querySelectorAll("summary")].find(e=>e.offsetWidth&&e.innerText.startsWith("持续跟踪")); if(!s)return false;s.click();return true',
    '展开阶段设置',
  )
  await click('延续这次回踩')
  await fill('select:has(option[value="output.waiting"])', 'output.waiting')
  await has('由明确不成立转为成立时发起')
  await check(
    'return [...page.querySelectorAll("select")].some(e=>e.offsetWidth&&e.value==="enter")',
    '选择公开状态默认在进入时发起',
  )
  await click('添加下一段')
  await has('第 2 段')
  await fits()
  await capture('嵌套带回')
  await click('试算并核对')
  await has('保存后不运行')
  await click('确认保存方案')
  await has('方案详情 · 只读')
  await has('未启用')
  await click('指标库')
  await check(
    `return find('[aria-label="核对证券"]')?.value==='300695.SZ' && text.includes('最少 30 根')`,
    '回到指标档案保留核对证券和试调窗口',
  )
  await click('查看全部指标')
  await check(`return find('[aria-label="查找指标"]')?.value==='趋势拟合'`, '指标列表保留原搜索')
  await fill('[aria-label="查找指标"]', '仅此规则的收盘')
  await has('没有找到匹配的指标')
  await click('规则库')
  await check(`return find('[aria-label="查找试算证券"]')?.value==='300'`, '回到规则详情保留试算搜索')
  await click('查看全部规则')
  await check(`return find('[aria-label="查找规则"]')?.value==='稳步上升'`, '规则列表保留原搜索')
  await fill('[aria-label="查找规则"]', '放弃整条规则')
  await has('没有找到匹配的规则')
  await fill('[aria-label="查找规则"]', '回踩与临时读数')
  await check('const b=find(".ih-rules-row .ih-catalog-name button");if(!b?.offsetWidth)return false;b.click();return true','打开规则详情')
  await has('重点组回踩 · 联调')
  await has('试算结果')
  await click('读数')
  await has('可用读数 · 6')
  await fits()
  await click('编辑规则')
  await fill('[aria-label="规则名称"]', '回踩与临时读数 · 修订')
  await click('试算并核对')
  await has('保存前核对 · 回踩与临时读数 · 修订 v2')
  await has('现有方案保留原版本')
  await click('保存规则')
  await has('1 份方案仍引用旧版')
  await check(
    'const c=find(".ih-upgrade input[type=checkbox]"); if(!c||c.checked||!text.includes("已暂停"))return false;c.click();return true',
    '只选择暂停方案升级',
  )
  await click('升级所选方案 · 1')
  await has('即将升级 重点组回踩 · 联调')
  await check(
    'const b=page.closest(".dailyscreen-workbench")?.querySelector("button.ds-refresh"); if(!b?.offsetWidth)return false;b.click();return true',
    '确认前刷新当前工作台',
  )
  await capture('选择升级')
  await check(
    'return text.includes("即将升级 重点组回踩 · 联调")&&buttons.some(b=>b.innerText.trim()==="确认整批升级")',
    '同一份试算依据刷新后保留勾选和确认',
  )
  await click('确认整批升级')
  await has('已升级 重点组回踩 · 联调 v2，重评 0 份。', '升级保留暂停，不重评日常结果')
  await has('0 份方案仍引用旧版')
}

export async function useTwentyDays({ click, fill, surface }) {
  if (surface === 'main') await click('20日')
  else {
    await click('选择截止交易日')
    await fill('[aria-label="快捷区间"]', '20')
  }
}

/** 在同一份 267 股原发布上核对统计，不写入试调参数。 */
export async function verifyCustomPerformance({ check, click, has, fill, fits, capture, surface }) {
  // 重新聚焦会回读当前业务事实。回读期间不能打开旧样本，也不能丢失尚未应用的输入。
  const focusRefresh = async (selector, value, name) => {
    await check(
      `const field=find('${selector}'); if (!field || field.value!==${JSON.stringify(value)} || field.matches(':disabled'))return false;
       return new Promise(resolve=>{
         const form=field.closest('.ps-result')
         const observer=new MutationObserver(()=>{
           if(!form.matches('[aria-busy=true]') || !field.matches(':disabled')) return
           observer.disconnect();clearTimeout(timer);resolve(true)
         })
         const timer=setTimeout(()=>{observer.disconnect();resolve(false)},2000)
         observer.observe(form,{attributes:true});window.dispatchEvent(new Event('focus'))
       })`,
      name + '回读期间停用旧结果',
    )
    await check(
      `const field=find('${selector}'); return field?.value===${JSON.stringify(value)} && !field.matches(':disabled')`,
      name + '回读后保留尚未应用的输入',
      60000,
    )
  }
  await check(
    `const b=find('button.db-open-stats');return b?.offsetWidth && b.ariaLabel==='区间统计'
    && b.getAttribute('aria-description')==='区间统计' && find('.db-bar').scrollWidth<=find('.db-bar').clientWidth+1`,
    'A1 方案看板顶部入口可见、有同名提示且工具栏不溢出',
  )
  await click('区间统计')
  await check(
    `return find('.ps [aria-label="统计依据"]')?.value==='' &&
    find('.ps [aria-label="观察截止日"]')?.value==='2026-12-23' &&
    text.includes('回到方案看板') && text.includes('方案 v1 · 规则 v1') &&
    find('.ds-monitor-date')?.dataset.temporary==='true' && text.includes('覆盖 2/60 日') &&
    find('.ps-main-kpis') && !find('.db-evaluate')`,
    'A1 从原发布查看同一方案的历史表现',
  )
  await useTwentyDays({ click, fill, surface })
  await click('全部符合')
  await check(
    `return find('.ps-main-kpis .db-link')?.innerText==='0 / 8'
    && text.includes('未到期 8') && text.includes('覆盖 2/20 日 · 18 日未发布')
    && text.includes('样本判定后均未满 5 个交易日') && text.includes('全区间回算 v1')`,
    'A2 同日更正只计算生效的一份，已发布零命中与未发布分开',
  )
  await check(
    `const bar=find('.ps-controls')
     if (!bar || bar.scrollWidth>bar.clientWidth+1 || find('.db-tabs')?.offsetWidth) return false
     if (bar.clientWidth<780) {
       return find('.ps-toggle-filters')?.offsetWidth && !find('.ps-filters')?.offsetWidth &&
         find('.ih-board-title h3')?.innerText==='候选池回踩' && find('.ps-plan-switch')?.offsetWidth
     }
     const y=selector=>bar.querySelector(selector).getBoundingClientRect().top
     return find('.ps-filters')?.offsetWidth && Math.abs(y('.ps-tabs')-y('.ps-filters'))<5 &&
       Math.abs(y('.ps-source')-y('.ps-horizons'))<5`,
    'A1 方案表现宽栏筛选与页签同行、查询项同行，窄栏保留独立方案切换',
  )
  await capture('表现概览-' + surface)
  if (surface === 'session') {
    await click('切换方案')
    await check(
      `const choices=[...page.querySelectorAll('.db-tabs button')].filter(el=>el.offsetWidth)
       return choices.some(el=>el.innerText.includes('量价异动')) &&
         choices.some(el=>el.ariaPressed==='true'&&el.innerText.includes('候选池回踩'))`,
      'A1 展开快捷栏可读内置方案与当前自定义方案',
    )
    await click('切换方案')
    await click('筛选判定日样本')
    await fill('[aria-label=统计名称或代码]', '001306')
    await click('筛选判定日样本')
    await check(
      `const clear=find('.ps-applied button')
       if (!clear?.innerText.includes('001306') || find('.ps-filters').offsetWidth ||
         find('.ps-main-kpis .db-link')?.innerText!=='0 / 0') return false
       clear.click();return true`,
      'A2 收起筛选后仍可见当前条件，点击即可清除',
    )
    await check(
      `return !find('.ps-applied') && find('.ps-main-kpis .db-link')?.innerText==='0 / 8'`,
      'A2 清除条件后恢复八只名单',
    )
  }
  await click('按月')
  await check(
    `const table=find('[aria-label=分期趋势]')
    const rows=table?.querySelectorAll('tbody tr')
    const link=rows?.[1]?.querySelector('button.ps-trend')
    if(rows?.length!==2||link?.disabled||!link||!rows[1].innerText.includes('0 / 8'))return false
    link.click();return true`,
    'B1 两个自然月按判定日归期，打开 12 月趋势',
  )
  await check(
    `return page.querySelectorAll('.ps-dialog .db-sample').length===8 &&
    find('.ps-dialog').innerText.includes('未到期')`,
    'B1 分期明细保留未到期原因',
  )
  await click('返回统计')
  await click('排序验证')
  await check(
    `return !!find('[aria-label=排序对照读数]') && text.includes('默认按回踩量比')`,
    'D1 历史排序沿用当日实际读数',
  )
  await fill('[aria-label=排序对照读数]', 'read:ratio')
  await check(
    `return find('[aria-label=排序对照读数]')?.value==='read:ratio' &&
    find('[aria-label=对照排序方向]')?.value==='desc'`,
    'D1 对照量比降序',
  )
  await fill('[aria-label=排序每日名额]', '2')
  await click('应用名额')
  await check(
    `const row=find('[aria-label=逐日排名] tbody tr')
    return text.includes('默认前 2') && row?.innerText.includes('2026-12-23') &&
      [...row.cells].slice(1,4).map(c=>c.innerText).join('/')==='8/2/0' &&
      find('[aria-label=同额入选] tbody').innerText.includes('未到期 2')`,
    'D1 八个候选按日先各取二，未到期保留名额',
  )
  await capture('排序验证-' + surface)
  await click('默认排名')
  await check(
    `const rows=page.querySelectorAll('.ps-dialog .db-sample')
    return rows.length===8 && rows[0].innerText.includes('默认第 1 名（入选）') &&
      rows[0].innerText.includes('超出名额') && rows[2].innerText.includes('默认第 3 名（超出名额）')`,
    'D1 整日未到期，双边名次和超额原因仍可查',
  )
  await click('返回统计')
  await fill('[aria-label=排序每日名额]', '10')
  await focusRefresh('[aria-label=排序每日名额]', '10', 'D1 排序名额')
  await click('应用名额')
  await has('默认前 10')
  await click('条件分析')
  await check(
    `return text.includes('仅差缩量')&&!!find('[aria-label=试调缩量]') &&
    !find('.ps-trial input')`,
    'A4 历史实际先定位条件，未回算前不显示临时值',
  )
  await click('试调缩量')
  await check(
    `return find('.ps [aria-label="统计依据"]')?.value==='1' &&
    find('.ps-trial [aria-label=缩量上限]')?.value==='0.7' && text.includes('基准未改动')`,
    'A4 固定方案 v1 后用原参数回算',
    45000,
  )
  await fill('.ps-trial [aria-label=缩量上限]', '0.8')
  await focusRefresh('.ps-trial [aria-label=缩量上限]', '0.8', 'A4 临时上限')
  await click('试算区间')
  await click('取消统计')
  await has('统计已取消')
  await click('重新查询')
  await check(
    `return text.includes('缩量上限 0.7 → 0.8') && !!find('[aria-label=名单差异]')`,
    'A6 取消后带原条件重查',
    60000,
  )
  await check(
    `return page.querySelectorAll('[aria-label=分段名单]').length===2 &&
    /前段 .*7 日/.test(text) && /后段 .*8 日/.test(text)`,
    'B3 20 个判定日中 15 日到期，前 7 日与后 8 日分别核对',
  )
  await capture('仅差与试调-' + surface)
  await check(
    `const row=[...page.querySelectorAll('[aria-label=名单差异] tr')].find(r=>r.querySelector('th')?.innerText==='新增')
    const button=row?.querySelector('.db-link')
    if(!button||button.disabled)return false;button.click();return true`,
    'A4 进入试调的新增名单',
  )
  await fill('[aria-label=样本判定日]', '2026-12-23')
  await check(
    `const rows=[...page.querySelectorAll('.ps-dialog .db-sample')];
    if(rows.length!==3 || !rows.every(b=>b.innerText.includes('2026-12-23')))return false
    rows[0].click();return true`,
    'A3、A4 当日 8 只放宽后 11 只，试调新增 3 只',
  )
  await check(
    `const sides=[...page.querySelectorAll('.ps-proof')].map(el=>el.innerText)
    return sides.length===2&&sides[0].includes('不符合')&&sides[0].includes('< 0.7')&&
      sides[1].includes('临时试算 · 符合')&&sides[1].includes('< 0.8')`,
    'A4 同股两侧的量比、严格比较和结论可核对',
  )
  await check(
    `const buttonsBySide = [...page.querySelectorAll('.ps-proof')].map(el =>
      [...el.querySelectorAll('button')].some(b=>/添加到会话…|添加到当前会话/.test(b.innerText)))
    return buttonsBySide.length===2 && buttonsBySide.every(Boolean)`,
    'A4 基准与试调各自提供引用入口',
  )
  await capture('判定依据-' + surface)
  await check(
    `const b=find('.ps-dialog .ps-list:not([hidden]) .db-link')
    if(!b)return false;b.click();return true`,
    'A5 从证券名进入独立详情',
  )
  await click('关闭证券详情')
  await click('返回样本')
  await check(
    `return find('[aria-label=样本判定日]')?.value==='2026-12-23' &&
    page.querySelectorAll('.ps-dialog .db-sample').length===3`,
    'A5 详情返回保留样本和日期',
  )
  await click('返回统计')
  await click('恢复原值')
  await check(
    `return text.includes('基准未改动') && text.includes('新增 0 · 退出 0') &&
    find('.ps-trial [aria-label=缩量上限]')?.value==='0.7'`,
    'A5 恢复后差异为零',
    45000,
  )
  await click('逐步筛选')
  await check(
    `const rows=find('[aria-label=条件顺序]')?.querySelectorAll('tbody tr')
    return rows?.length===6 && rows[5].innerText.includes('缩量 · 剩余') &&
    !!rows[5].querySelector('button:enabled')`,
    'B1 单项通过与逐步剩余都能打开成员',
  )
  await fill('[aria-label=分组字段]', 'read:ratio')
  await check(
    `return find('[aria-label=回踩量比分组边界]')?.value==='0.7' &&
    find('[aria-label=交叉字段]')?.value==='read:prior'`,
    'B2 交叉表使用原始量比门槛',
    45000,
  )
  await fill('[aria-label=回踩量比分组边界]', '0.7, 0.8')
  await focusRefresh('[aria-label=回踩量比分组边界]', '0.7, 0.8', 'B2 自定义分组边界')
  await click('应用边界')
  await check(
    `const grid=find('[aria-label=读数交叉]');if(!grid?.innerText.includes('[0.7, 0.8)'))return false
    grid.scrollIntoView({block:'center'});return true`,
    'B2 边界调整后缺值单列',
    45000,
  )
  await capture('读数交叉-' + surface)
  await check(
    `const b=find('[aria-label=读数交叉] tbody tr:nth-child(2) button')
    if(!b?.offsetWidth)return false;b.click();return true`,
    'B2 点击量比与前期涨幅交叉格',
  )
  await check(
    `return !!find('.ps-dialog .db-sample') && find('.ps-dialog header').innerText.includes('[0.7, 0.8)')`,
    'B2 交叉明细带回所选边界',
  )
  await click('返回统计')
  await fits()
  await click('回到方案看板')
  await check(
    `return text.includes('正在查看历史名单') && text.includes('回到今日关注') &&
    [...page.querySelectorAll('[data-selected=true]')].some(el=>el.innerText.includes('兆丰股份'))`,
    'A1、A5 回到原发布、原证券与业务来源',
  )
}
